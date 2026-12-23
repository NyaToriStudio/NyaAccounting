package app.nya.accounting

import android.accessibilityservice.AccessibilityService
import android.graphics.Bitmap
import android.hardware.HardwareBuffer
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.widget.Toast
import android.view.Display
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.provider.Settings
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.Text
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.TextRecognizer
import com.google.mlkit.vision.text.chinese.ChineseTextRecognizerOptions
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.abs
import kotlin.math.max

class ScreenCaptureAccessibilityService : AccessibilityService() {
  @Volatile
  private var capturing = false
  @Volatile
  private var autoOcrInFlight = false
  @Volatile
  private var lastAutoOcrAtMs = 0L
  // Set per capture; only one capture runs at a time (see [capturing]).
  @Volatile
  private var openAppAfterCapture = false
  private val mainHandler = Handler(Looper.getMainLooper())
  private var pendingA11yScan: Runnable? = null
  private var pendingA11yPkg: String? = null
  private var pendingA11yClassName: String? = null
  @Volatile
  private var textRecognizer: TextRecognizer? = null
  // ScreenshotResult contains a hardware buffer and converting/compressing it
  // can take hundreds of milliseconds on a large display. Keep that work off
  // the accessibility service's main thread so Android does not treat a slow
  // capture as a hung service.
  private val captureExecutor: ExecutorService = Executors.newSingleThreadExecutor()

  override fun onServiceConnected() {
    super.onServiceConnected()
    instance = this
    // The system binds this service again after a reboot or a process
    // restart; bring back the notification the user had turned on.
    ScreenCaptureNotification.restoreIfEnabled(this)
  }

  override fun onDestroy() {
    pendingA11yScan?.let(mainHandler::removeCallbacks)
    pendingA11yScan = null
    pendingA11yPkg = null
    pendingA11yClassName = null
    mainHandler.removeCallbacksAndMessages(null)
    captureExecutor.shutdownNow()
    runCatching { textRecognizer?.close() }
    textRecognizer = null
    capturing = false
    autoOcrInFlight = false
    if (instance === this) {
      instance = null
    }
    super.onDestroy()
  }

  override fun onUnbind(intent: Intent?): Boolean {
    pendingA11yScan?.let(mainHandler::removeCallbacks)
    pendingA11yScan = null
    pendingA11yPkg = null
    pendingA11yClassName = null
    capturing = false
    autoOcrInFlight = false
    if (instance === this) {
      instance = null
    }
    return super.onUnbind(intent)
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    if (event == null) return
    val pkg = event.packageName?.toString() ?: return
    if (!SUPPORTED_A11Y_PACKAGES.contains(pkg)) return
    if (!NotificationCaptureStore.isEnabled(this)) return
    if (!NotificationCaptureStore.isAccessibilityAssistEnabled(this)) return
    if (!NotificationCaptureStore.isPackageAllowed(this, pkg)) return

    val className = event.className?.toString().orEmpty()
    val immediate = inspectActiveWindow(pkg, className, allowEmitDetailOrSuccess = false)
    if (immediate == WindowScanKind.CHECKOUT) {
      return
    }
    if (
      immediate == WindowScanKind.DETAIL ||
      immediate == WindowScanKind.PAYMENT_SUCCESS ||
      immediate == WindowScanKind.OCR_CANDIDATE
    ) {
      // Wait briefly for progressive layout/animations to settle so we capture complete
      // KV fields once instead of emitting 2-3 partial intermediate snapshots.
      pendingA11yScan?.let(mainHandler::removeCallbacks)
      pendingA11yPkg = pkg
      pendingA11yClassName = className
      val runnable = Runnable {
        if (instance !== this) return@Runnable
        val targetPkg = pendingA11yPkg ?: return@Runnable
        val targetClass = pendingA11yClassName.orEmpty()
        inspectActiveWindow(targetPkg, targetClass, allowEmitDetailOrSuccess = true)
      }
      pendingA11yScan = runnable
      mainHandler.postDelayed(runnable, A11Y_SETTLE_DELAY_MILLIS)
    }
  }

  private enum class WindowScanKind { NONE, CHECKOUT, DETAIL, PAYMENT_SUCCESS, OCR_CANDIDATE }

  private fun inspectActiveWindow(
    pkg: String,
    className: String,
    allowEmitDetailOrSuccess: Boolean,
  ): WindowScanKind {
    val root = rootInActiveWindow ?: return WindowScanKind.NONE
    val rootPkg = root.packageName?.toString()
    if (!rootPkg.isNullOrBlank() && rootPkg != pkg) {
      @Suppress("DEPRECATION")
      root.recycle()
      return WindowScanKind.NONE
    }

    val snippets = mutableListOf<String>()
    val structuredPairs = linkedMapOf<String, String>()
    try {
      collectStructuredNodeTexts(root, snippets, structuredPairs, 0)
    } finally {
      @Suppress("DEPRECATION")
      root.recycle()
    }

    val head = snippets.take(15).joinToString("\n")
    // Reject main app home/tab screens where a lower message card can mention "支付成功".
    if (HOME_SCREEN_EXCLUSION_PATTERN.containsMatchIn(head)) return WindowScanKind.NONE

    val joined = snippets.joinToString("\n")
    val isWalletApp = pkg == WECHAT_PACKAGE || pkg == ALIPAY_PACKAGE
    val amountMinor = extractAmountMinorFromSnippets(snippets)

    val looksLikePaymentClass = PAYMENT_CLASS_HINT_PATTERN.containsMatchIn(className)
    val looksLikeSuccessText = isWalletApp && PAYMENT_SUCCESS_PATTERN.containsMatchIn(snippets.take(20).joinToString("\n"))
    val looksLikeDetailText = if (isWalletApp) {
      BILL_DETAIL_PATTERN.containsMatchIn(head) || BILL_DETAIL_PATTERN.containsMatchIn(snippets.takeLast(8).joinToString("\n"))
    } else {
      BANK_BILL_DETAIL_PATTERN.containsMatchIn(joined)
    }

    if (amountMinor == null) {
      // Accessibility nodes hid the amount (e.g. WeChat Canvas/WebView payment page).
      // Trigger on-device OCR fallback when the screen looks like a payment/bill page.
      val shouldOcr = looksLikeSuccessText ||
        looksLikeDetailText ||
        (snippets.size <= 6 && looksLikePaymentClass)
      if (shouldOcr) {
        if (allowEmitDetailOrSuccess) {
          val kindHint = if (looksLikeDetailText) WindowScanKind.DETAIL else WindowScanKind.PAYMENT_SUCCESS
          triggerSilentOcrFallback(pkg, kindHint, structuredPairs)
        }
        return WindowScanKind.OCR_CANDIDATE
      }
      return WindowScanKind.NONE
    }

    // 1. Bill detail page (enrichment-only for wallets; also recovers truncated bank pushes).
    val isBillDetail = if (isWalletApp) {
      looksLikeDetailText && BILL_DETAIL_FIELD_PATTERN.containsMatchIn(joined)
    } else {
      looksLikeDetailText && BANK_BILL_DETAIL_FIELD_PATTERN.containsMatchIn(joined)
    }
    if (isBillDetail) {
      if (allowEmitDetailOrSuccess) {
        val body = formatStructuredBody(snippets, structuredPairs, maxSummaryTokens = 8, maxLen = 1100)
        val occurredStamp = structuredPairs.entries
          .firstOrNull { TIME_KEY_PATTERN.matches(it.key) }
          ?.value
          .orEmpty()
        val signature = "$pkg|detail|$amountMinor|$occurredStamp"
        if (!NotificationCaptureStore.shouldDebounceAccessibility(this, signature, body.length)) {
          val title = billDetailTitleForPackage(pkg)
          enqueueAccessibilityEvent(pkg, title, body, signature)
        }
        if (needsOcrMerchantEnrichment(snippets, structuredPairs)) {
          triggerSilentOcrFallback(pkg, WindowScanKind.DETAIL, structuredPairs)
        }
      }
      return WindowScanKind.DETAIL
    }

    // 2. Payment success page (wallets only; check top 20 tokens so banners don't push it out).
    if (looksLikeSuccessText) {
      if (allowEmitDetailOrSuccess) {
        val body = formatStructuredBody(snippets, structuredPairs, maxSummaryTokens = 12, maxLen = 800)
        val signature = "$pkg|success|$amountMinor"
        if (!NotificationCaptureStore.shouldDebounceAccessibility(this, signature, body.length)) {
          val title = if (pkg == WECHAT_PACKAGE) "微信支付成功页" else "支付宝支付成功页"
          enqueueAccessibilityEvent(pkg, title, body, signature)
        }
        if (needsOcrMerchantEnrichment(snippets, structuredPairs)) {
          triggerSilentOcrFallback(pkg, WindowScanKind.PAYMENT_SUCCESS, structuredPairs)
        }
      }
      return WindowScanKind.PAYMENT_SUCCESS
    }

    // 3. Checkout sheet pre-capture (stored immediately in 90s context cache; never creates a tx).
    if (isWalletApp && CHECKOUT_PATTERN.containsMatchIn(joined)) {
      val (merchant, funding) = extractCheckoutHints(snippets, structuredPairs)
      if (!merchant.isNullOrBlank()) {
        NotificationCaptureStore.saveCheckoutContext(
          context = this,
          packageName = pkg,
          amountMinor = amountMinor,
          merchant = merchant,
          fundingHint = funding,
        )
      }
      return WindowScanKind.CHECKOUT
    }

    return WindowScanKind.NONE
  }

  private fun billDetailTitleForPackage(pkg: String): String = when (pkg) {
    WECHAT_PACKAGE -> "微信账单详情页"
    ALIPAY_PACKAGE -> "支付宝账单详情页"
    "com.cmbchina.ccd.pluto.cmbActivity" -> "掌上生活账单详情页"
    "cmb.pb" -> "招商银行账单详情页"
    "com.icbc", "com.icbc.elife" -> "工商银行账单详情页"
    "com.mybank.android.phone" -> "网商银行账单详情页"
    else -> "银行账单详情页"
  }

  private fun formatStructuredBody(
    snippets: List<String>,
    structuredPairs: Map<String, String>,
    maxSummaryTokens: Int,
    maxLen: Int,
  ): String {
    val pairKeys = structuredPairs.keys
    val pairValues = structuredPairs.values.toSet()
    val summary = mutableListOf<String>()
    for (token in snippets) {
      if (summary.size >= maxSummaryTokens) break
      if (pairKeys.contains(token) || pairValues.contains(token)) continue
      if (A11Y_CHROME_TOKEN_PATTERN.matches(token)) continue
      if (!summary.contains(token)) {
        summary.add(token)
      }
    }
    val lines = mutableListOf<String>()
    if (summary.isNotEmpty()) {
      lines.add(summary.joinToString("，"))
    }
    for ((key, value) in structuredPairs) {
      lines.add("$key：$value")
    }
    if (lines.isEmpty()) {
      return snippets.take(24).joinToString("，").take(maxLen)
    }
    return lines.joinToString("\n").take(maxLen)
  }

  private fun needsOcrMerchantEnrichment(
    snippets: List<String>,
    structuredPairs: Map<String, String>,
  ): Boolean {
    if (structuredPairs.keys.any { CHECKOUT_MERCHANT_KEY_PATTERN.matches(it) }) {
      return false
    }
    val hasConcreteToken = snippets.any { token ->
      token.length in 2..40 &&
        !isCheckoutNoise(token) &&
        !A11Y_CHROME_TOKEN_PATTERN.matches(token) &&
        !PAYMENT_SUCCESS_PATTERN.containsMatchIn(token) &&
        !BILL_DETAIL_PATTERN.containsMatchIn(token) &&
        !FUNDING_HINT_PATTERN.containsMatchIn(token) &&
        !SIGNED_DECIMAL_AMOUNT_PATTERN.matches(token)
    }
    return !hasConcreteToken
  }

  private fun getOrCreateTextRecognizer(): TextRecognizer {
    textRecognizer?.let { return it }
    val created = TextRecognition.getClient(ChineseTextRecognizerOptions.Builder().build())
    textRecognizer = created
    return created
  }

  /**
   * Silent on-device Chinese OCR fallback when accessibility nodes hide amount or merchant
   * (e.g. WeChat Canvas/WebView payment success or bank bill detail screens).
   * Bitmap is processed in memory and recycled immediately; never saved to disk.
   */
  private fun triggerSilentOcrFallback(
    pkg: String,
    kindHint: WindowScanKind,
    existingPairs: Map<String, String>,
  ) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return
    if (capturing || autoOcrInFlight) return
    val now = System.currentTimeMillis()
    if (now - lastAutoOcrAtMs < AUTO_OCR_COOLDOWN_MILLIS) return

    autoOcrInFlight = true
    lastAutoOcrAtMs = now
    val seedPairs = LinkedHashMap(existingPairs)

    runCatching {
      takeScreenshot(
        Display.DEFAULT_DISPLAY,
        captureExecutor,
        object : TakeScreenshotCallback {
          override fun onSuccess(screenshot: ScreenshotResult) {
            val hardwareBuffer: HardwareBuffer = screenshot.hardwareBuffer
            val hardwareBitmap = try {
              Bitmap.wrapHardwareBuffer(hardwareBuffer, screenshot.colorSpace)
            } finally {
              hardwareBuffer.close()
            }
            val bitmap = hardwareBitmap?.copy(Bitmap.Config.ARGB_8888, false)
            hardwareBitmap?.recycle()
            if (bitmap == null) {
              autoOcrInFlight = false
              return
            }

            val inputImage = InputImage.fromBitmap(bitmap, 0)
            getOrCreateTextRecognizer()
              .process(inputImage)
              .addOnSuccessListener { visionText ->
                processOcrResult(pkg, kindHint, visionText, seedPairs)
              }
              .addOnCompleteListener {
                bitmap.recycle()
                autoOcrInFlight = false
              }
          }

          override fun onFailure(errorCode: Int) {
            autoOcrInFlight = false
          }
        },
      )
    }.onFailure {
      autoOcrInFlight = false
    }
  }

  private fun processOcrResult(
    pkg: String,
    kindHint: WindowScanKind,
    visionText: Text,
    seedPairs: LinkedHashMap<String, String>,
  ) {
    val lines = visionText.textBlocks
      .flatMap { it.lines }
      .mapNotNull { line ->
        val text = line.text.trim()
        val box = line.boundingBox
        if (text.isBlank() || box == null || isTechnicalArtifact(text)) null else Triple(text, box.top, box)
      }
      .sortedWith(compareBy<Triple<String, Int, android.graphics.Rect>> { it.second }.thenBy { it.third.left })

    if (lines.isEmpty()) return

    // Group OCR lines into visual rows to pair two-column label/value entries.
    val rows = mutableListOf<MutableList<Pair<String, android.graphics.Rect>>>()
    for ((text, _, box) in lines) {
      val centerY = box.centerY()
      val existingRow = rows.lastOrNull()?.takeIf { row ->
        val refBox = row.first().second
        val tolerance = max(refBox.height(), box.height()) * 0.65f
        abs(centerY - refBox.centerY()) <= tolerance
      }
      if (existingRow != null) {
        existingRow.add(text to box)
      } else {
        rows.add(mutableListOf(text to box))
      }
    }

    val ocrSnippets = mutableListOf<String>()
    val mergedPairs = LinkedHashMap(seedPairs)
    for (row in rows) {
      val sortedRow = row.sortedBy { it.second.left }
      if (sortedRow.size == 2) {
        val left = sortedRow[0].first
        val right = sortedRow[1].first
        if (KNOWN_KV_LABEL_PATTERN.matches(left) && !A11Y_CHROME_TOKEN_PATTERN.matches(right)) {
          if (!mergedPairs.containsKey(left)) {
            mergedPairs[left] = right
          }
        }
      }
      for ((token, _) in sortedRow) {
        if (ocrSnippets.lastOrNull() != token) {
          ocrSnippets.add(token)
        }
      }
    }

    val head = ocrSnippets.take(15).joinToString("\n")
    if (HOME_SCREEN_EXCLUSION_PATTERN.containsMatchIn(head)) return

    val amountMinor = extractAmountMinorFromSnippets(ocrSnippets) ?: return
    val joined = ocrSnippets.joinToString("\n")
    val isWalletApp = pkg == WECHAT_PACKAGE || pkg == ALIPAY_PACKAGE

    val isDetail = kindHint == WindowScanKind.DETAIL ||
      BILL_DETAIL_PATTERN.containsMatchIn(head) ||
      (!isWalletApp && BANK_BILL_DETAIL_PATTERN.containsMatchIn(joined))
    val isSuccess = isWalletApp && (
      kindHint == WindowScanKind.PAYMENT_SUCCESS ||
        PAYMENT_SUCCESS_PATTERN.containsMatchIn(ocrSnippets.take(20).joinToString("\n"))
      )
    if (!isDetail && !isSuccess) return

    val body = formatStructuredBody(
      ocrSnippets,
      mergedPairs,
      maxSummaryTokens = if (isDetail) 8 else 12,
      maxLen = if (isDetail) 1100 else 800,
    )
    val occurredStamp = mergedPairs.entries
      .firstOrNull { TIME_KEY_PATTERN.matches(it.key) }
      ?.value
      .orEmpty()
    val signature = if (isDetail) {
      "$pkg|detail|$amountMinor|$occurredStamp"
    } else {
      "$pkg|success|$amountMinor"
    }
    if (!NotificationCaptureStore.shouldDebounceAccessibility(this, signature, body.length)) {
      val title = if (isDetail) {
        billDetailTitleForPackage(pkg)
      } else if (pkg == WECHAT_PACKAGE) {
        "微信支付成功页"
      } else {
        "支付宝支付成功页"
      }
      enqueueAccessibilityEvent(pkg, title, body, signature, logStatus = "queued_ocr")
    }
  }

  private fun enqueueAccessibilityEvent(
    pkg: String,
    title: String,
    body: String,
    signature: String,
    logStatus: String = "queued",
  ) {
    val now = System.currentTimeMillis()
    NotificationCaptureStore.enqueueEvent(
      context = this,
      source = "accessibility",
      packageName = pkg,
      title = title,
      text = body,
      postTimeMs = now,
      notificationKey = "a11y:$signature",
    )
    NotificationCaptureStore.addDebugLog(
      context = this,
      source = "accessibility",
      packageName = pkg,
      title = title,
      text = body,
      status = logStatus,
      postTimeMs = now,
    )
    NotificationCaptureModule.emitEventsAvailable()
  }

  private fun extractAmountMinorFromSnippets(snippets: List<String>): Long? {
    for (i in snippets.indices) {
      val token = snippets[i]
      val direct = AMOUNT_PATTERN.find(token)
      if (direct != null) {
        val parsed = parseAmountMinor(direct.value)
        if (parsed != null) return parsed
      }
      // Handle signed decimal amounts shown on Alipay/WeChat bill detail pages (e.g. "-13.00")
      if (SIGNED_DECIMAL_AMOUNT_PATTERN.matches(token)) {
        val parsed = parseAmountMinor(token)
        if (parsed != null) return parsed
      }
      // Handle split currency symbol and digits: e.g. "¥" followed by "24.00"
      if ((token == "¥" || token == "￥") && i + 1 < snippets.size) {
        val next = snippets[i + 1]
        if (BARE_AMOUNT_PATTERN.matches(next)) {
          val parsed = parseAmountMinor(next)
          if (parsed != null) return parsed
        }
      }
    }
    return null
  }

  private fun parseAmountMinor(raw: String): Long? {
    val digits = raw.replace(Regex("[^0-9.]"), "")
    val value = digits.toDoubleOrNull() ?: return null
    val minor = Math.round(value * 100.0)
    return if (minor > 0L) minor else null
  }

  private fun extractCheckoutHints(
    snippets: List<String>,
    structuredPairs: Map<String, String>,
  ): Pair<String?, String?> {
    var merchant: String? = null
    var funding: String? = null
    for ((key, value) in structuredPairs) {
      if (merchant == null && CHECKOUT_MERCHANT_KEY_PATTERN.matches(key) && !isCheckoutNoise(value)) {
        merchant = value
      }
      if (funding == null && FUNDING_KEY_PATTERN.matches(key) && value.length <= 40) {
        funding = value
      }
    }
    for (i in snippets.indices) {
      val token = snippets[i]
      if (funding == null && FUNDING_HINT_PATTERN.containsMatchIn(token) && token.length <= 40) {
        funding = token
        continue
      }
      if (merchant == null && (token == "收款方" || token == "商户" || token == "订单信息" || token == "商品")) {
        val next = snippets.getOrNull(i + 1)
        if (!next.isNullOrBlank() && !isCheckoutNoise(next)) {
          merchant = next
        }
      }
    }
    if (merchant == null) {
      // Fall back to the first concise non-noise token near the top of the checkout sheet.
      merchant = snippets.take(14).firstOrNull { token ->
        token.length in 2..40 && !isCheckoutNoise(token) && !FUNDING_HINT_PATTERN.containsMatchIn(token)
      }
    }
    return merchant to funding
  }

  private fun isCheckoutNoise(token: String): Boolean {
    if (token == "¥" || token == "￥" || BARE_AMOUNT_PATTERN.matches(token) || AMOUNT_PATTERN.matches(token)) {
      return true
    }
    if (isTechnicalArtifact(token)) return true
    return CHECKOUT_NOISE_PATTERN.containsMatchIn(token)
  }

  private fun isTechnicalArtifact(token: String): Boolean {
    if (token.isBlank()) return true
    if (TECHNICAL_ARTIFACT_PATTERN.containsMatchIn(token)) return true
    // Opaque token/hash IDs (e.g. A*BmLaTJYAY-cAAAAAAAAAAAAAAARQnAQ) with no CJK and no spaces.
    if (token.length >= 18 && !token.contains(' ') && !CJK_PATTERN.containsMatchIn(token) && OPAQUE_ID_PATTERN.matches(token)) {
      return true
    }
    return false
  }

  private fun collectStructuredNodeTexts(
    node: AccessibilityNodeInfo?,
    output: MutableList<String>,
    pairs: LinkedHashMap<String, String>,
    depth: Int,
  ) {
    if (node == null || depth > MAX_A11Y_DEPTH || output.size >= MAX_A11Y_NODES) return
    val rawText = node.text?.toString()?.trim().takeUnless { it.isNullOrEmpty() }
      ?: node.contentDescription?.toString()?.trim().takeUnless { it.isNullOrEmpty() }
    rawText?.takeIf { it.length <= 100 && !isTechnicalArtifact(it) }?.let { text ->
      if (output.lastOrNull() != text) {
        output.add(text)
      }
    }

    val count = node.childCount
    if (count in 2..3 && depth >= 2) {
      // Detect two-column label/value rows (e.g. "账单分类" | "投资理财", "创建时间" | "2026-12-19 09:37:41").
      val rowTokens = mutableListOf<String>()
      for (i in 0 until count) {
        val child = node.getChild(i) ?: continue
        try {
          val leaf = extractCompactSubtreeText(child, 0)
          if (!leaf.isNullOrBlank() && !isTechnicalArtifact(leaf)) {
            rowTokens.add(leaf)
          }
        } finally {
          @Suppress("DEPRECATION")
          child.recycle()
        }
      }
      if (rowTokens.size == 2) {
        val label = rowTokens[0]
        val value = rowTokens[1]
        if (KNOWN_KV_LABEL_PATTERN.matches(label) && !A11Y_CHROME_TOKEN_PATTERN.matches(value)) {
          if (!pairs.containsKey(label)) {
            pairs[label] = value
          }
        }
      }
    }

    for (i in 0 until count) {
      if (output.size >= MAX_A11Y_NODES) break
      val child = node.getChild(i) ?: continue
      try {
        collectStructuredNodeTexts(child, output, pairs, depth + 1)
      } finally {
        @Suppress("DEPRECATION")
        child.recycle()
      }
    }
  }

  private fun extractCompactSubtreeText(node: AccessibilityNodeInfo?, depth: Int): String? {
    if (node == null || depth > 4) return null
    val direct = node.text?.toString()?.trim().takeUnless { it.isNullOrEmpty() }
      ?: node.contentDescription?.toString()?.trim().takeUnless { it.isNullOrEmpty() }
    if (!direct.isNullOrBlank() && direct.length <= 100 && !isTechnicalArtifact(direct)) {
      return direct
    }
    val parts = mutableListOf<String>()
    val count = node.childCount
    for (i in 0 until count) {
      if (parts.size >= 3) break
      val child = node.getChild(i) ?: continue
      try {
        val sub = extractCompactSubtreeText(child, depth + 1)
        if (!sub.isNullOrBlank() && parts.lastOrNull() != sub) {
          parts.add(sub)
        }
      } finally {
        @Suppress("DEPRECATION")
        child.recycle()
      }
    }
    return parts.takeIf { it.isNotEmpty() }?.joinToString(" ")?.take(100)
  }

  override fun onInterrupt() = Unit

  /**
   * [openAppAfterCapture] opens Nya 记账 right after saving (notification
   * single shot); otherwise the screenshot only joins the pending queue
   * (floating bubble).
   */
  fun captureCurrentScreen(
    openAppAfterCapture: Boolean = false,
    onFinished: (() -> Unit)? = null,
  ): Boolean {
    if (capturing) {
      return false
    }
    this.openAppAfterCapture = openAppAfterCapture
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
      deliverError("当前 Android 版本不支持直接截取页面。")
      onFinished?.invoke()
      return false
    }

    capturing = true
    dismissNotificationShadeForAction()
    // The notification shade closes with an animation. Capture after it has
    // settled so the system panel is not included in the bitmap.
    mainHandler.postDelayed({ requestScreenshot(onFinished, 0) }, SCREENSHOT_DELAY_MILLIS)
    return true
  }

  private fun requestScreenshot(onFinished: (() -> Unit)?, attempt: Int) {
    if (!capturing || instance !== this) {
      onFinished?.invoke()
      return
    }
    try {
      takeScreenshot(
        Display.DEFAULT_DISPLAY,
        captureExecutor,
        object : TakeScreenshotCallback {
          override fun onSuccess(screenshot: ScreenshotResult) {
            try {
              saveScreenshot(screenshot)
            } catch (error: Exception) {
              deliverError(error.message ?: "无法保存当前页面截图。")
            } finally {
              capturing = false
              onFinished?.invoke()
            }
          }

          override fun onFailure(errorCode: Int) {
            if (attempt < MAX_SCREENSHOT_RETRIES && isRetryableScreenshotError(errorCode)) {
              mainHandler.postDelayed(
                { requestScreenshot(onFinished, attempt + 1) },
                RETRY_DELAY_MILLIS,
              )
              return
            }
            capturing = false
            deliverError("系统截图失败（错误码 $errorCode），请重试。")
            onFinished?.invoke()
          }
        },
      )
    } catch (error: Exception) {
      if (attempt < MAX_SCREENSHOT_RETRIES) {
        mainHandler.postDelayed(
          { requestScreenshot(onFinished, attempt + 1) },
          RETRY_DELAY_MILLIS,
        )
      } else {
        capturing = false
        deliverError(error.message ?: "系统截图暂时不可用，请重试。")
        onFinished?.invoke()
      }
    }
  }

  private fun isRetryableScreenshotError(errorCode: Int): Boolean =
    errorCode == ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR ||
      errorCode == ERROR_TAKE_SCREENSHOT_NO_ACCESSIBILITY_ACCESS ||
      errorCode == ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT

  fun dismissNotificationShadeForAction() {
    // This global action is available before Android 12 as well. Calling it
    // on Android 11 avoids falling back to the less reliable broadcast path.
    val dismissed = runCatching {
      performGlobalAction(GLOBAL_ACTION_DISMISS_NOTIFICATION_SHADE)
    }.getOrDefault(false)
    if (!dismissed) {
      runCatching {
        sendBroadcast(Intent(Intent.ACTION_CLOSE_SYSTEM_DIALOGS))
      }
    }
  }

  private fun saveScreenshot(screenshot: ScreenshotResult) {
    val hardwareBuffer: HardwareBuffer = screenshot.hardwareBuffer
    val hardwareBitmap = try {
      Bitmap.wrapHardwareBuffer(hardwareBuffer, screenshot.colorSpace)
    } finally {
      hardwareBuffer.close()
    }
    val bitmap = hardwareBitmap?.copy(Bitmap.Config.ARGB_8888, false)
      ?: throw IllegalStateException("系统没有返回有效截图。")
    hardwareBitmap.recycle()

    val captureDirectory = File(filesDir, "screen-captures").apply {
      if (!exists() && !mkdirs()) {
        throw IllegalStateException("无法创建截图存储目录。")
      }
    }
    val file = File(captureDirectory, "current-screen-${System.currentTimeMillis()}.png")
    try {
      FileOutputStream(file).use { output ->
        if (!bitmap.compress(Bitmap.CompressFormat.PNG, 100, output)) {
          throw IllegalStateException("截图压缩失败。")
        }
      }
    } finally {
      bitmap.recycle()
    }

    ScreenCaptureStore.savePendingUri(this, file.toURI().toString())
    if (openAppAfterCapture) {
      openApp()
    } else {
      showCaptureSuccessToast()
      ScreenCaptureNotification.refresh(this)
    }
  }

  private fun deliverError(message: String) {
    ScreenCaptureStore.savePendingError(this, message)
    if (openAppAfterCapture) {
      openApp()
    } else {
      ScreenCaptureNotification.refresh(this)
    }
  }

  private fun openApp() {
    // Accessibility services may start activities from the background, so
    // this works even though the capture finished outside the app.
    mainHandler.post {
      runCatching { ScreenCaptureNotification.openApp(this) }
        .onFailure { ScreenCaptureNotification.refresh(this) }
    }
  }

  private fun showCaptureSuccessToast() {
    mainHandler.post {
      Toast.makeText(this, "截图已完成", Toast.LENGTH_SHORT).show()
    }
  }

  companion object {
    private const val SCREENSHOT_DELAY_MILLIS = 650L
    private const val RETRY_DELAY_MILLIS = 400L
    private const val MAX_SCREENSHOT_RETRIES = 2
    private const val A11Y_SETTLE_DELAY_MILLIS = 450L
    private const val AUTO_OCR_COOLDOWN_MILLIS = 5_000L
    private const val WECHAT_PACKAGE = "com.tencent.mm"
    private const val ALIPAY_PACKAGE = "com.eg.android.AlipayGphone"
    private val PAYMENT_CLASS_HINT_PATTERN =
      Regex("Wallet|Pay|Bill|Remittance|Order|Cashier|Trade|Receipt", RegexOption.IGNORE_CASE)
    private val SUPPORTED_A11Y_PACKAGES = setOf(
      WECHAT_PACKAGE,
      ALIPAY_PACKAGE,
      "cmb.pb",
      "com.cmbchina.ccd.pluto.cmbActivity",
      "com.icbc",
      "com.icbc.elife",
      "com.mybank.android.phone",
    )
    private const val MAX_A11Y_DEPTH = 20
    private const val MAX_A11Y_NODES = 96
    private val HOME_SCREEN_EXCLUSION_PATTERN = Regex("松开刷新|扫一扫|收付款|我的小程序|发现|通讯录")
    private val PAYMENT_SUCCESS_PATTERN = Regex("支付成功|付款成功")
    private val BILL_DETAIL_PATTERN = Regex("账单详情|交易详情")
    private val BILL_DETAIL_FIELD_PATTERN = Regex("商品说明|商户全称|付款方式|当前状态|创建时间|交易单号|账单分类|交易时间")
    private val BANK_BILL_DETAIL_PATTERN = Regex("账单详情|交易详情|消费详情|刷卡详情|交易明细|入账金额|交易金额")
    private val BANK_BILL_DETAIL_FIELD_PATTERN = Regex("交易时间|消费时间|记账日|交易卡号|交易卡|交易商户|商户名称|入账金额|交易金额|交易币种")
    private val CHECKOUT_PATTERN = Regex("立即付款|确认付款|确认支付|指纹支付|刷脸支付|面容支付|使用密码")
    private val CHECKOUT_NOISE_PATTERN =
      Regex("立即付款|确认付款|确认支付|指纹支付|刷脸支付|面容支付|使用密码|付款方式|支付方式|支付宝|微信支付|返回|关闭|取消|详情|收款方|商户|订单信息|商品|优惠|立减|红包|切换|更多|安全保障|请输入密码|请验证|翻译本页")
    private val CHECKOUT_MERCHANT_KEY_PATTERN = Regex("收款方|商户全称|商户名称|交易商户|商户|商品说明|订单信息")
    private val FUNDING_KEY_PATTERN = Regex("付款方式|支付方式|交易卡号|交易卡|扣款账户")
    private val TIME_KEY_PATTERN = Regex("创建时间|交易时间|支付时间|消费时间|记账时间")
    private val KNOWN_KV_LABEL_PATTERN = Regex(
      "收款方|商户全称|商户名称|交易商户|对方户名|交易对方|商品说明|商品|订单信息|交易详情|付款方式|支付方式|交易卡号|交易卡|当前状态|交易状态|创建时间|交易时间|支付时间|消费时间|记账时间|记账日|账单分类|交易类型|交易币种|入账金额|交易金额|原币金额|折算金额",
    )
    private val A11Y_CHROME_TOKEN_PATTERN = Regex(
      "返回|关闭|更多|翻译本页|账单管理|我的消费图鉴|标签|请选择|开通记账本|自动生成标签统计报告|计入收支|开关|备注|添加|查看往来记录|对此订单有疑问|对订单有疑惑|全部账单|全部|订单号|交易单号|商户单号|详情",
    )
    private val TECHNICAL_ARTIFACT_PATTERN = Regex("_icon_|_img_|^ic_|^btn_|^iv_|drawable", RegexOption.IGNORE_CASE)
    private val CJK_PATTERN = Regex("[\\u4e00-\\u9fa5]")
    private val OPAQUE_ID_PATTERN = Regex("^[A-Za-z0-9*+/=_-]+$")
    private val FUNDING_HINT_PATTERN = Regex("储蓄卡|信用卡|借记卡|花呗|余额宝|余利宝|零钱通|零钱|网商银行|银行.*\\(\\d{4}\\)")
    private val AMOUNT_PATTERN = Regex("(?:US\\\$|HK\\\$|NT\\\$|JP¥|USD|HKD|JPY|EUR|GBP|CNY|RMB|[¥￥\$€£]|人民币|美元|港币|日元|欧元|英镑)\\s*\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?|\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?\\s*(?:元|美元|港币|日元|欧元|英镑|USD|HKD|JPY|EUR|GBP|CNY)", RegexOption.IGNORE_CASE)
    private val BARE_AMOUNT_PATTERN = Regex("\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?")
    private val SIGNED_DECIMAL_AMOUNT_PATTERN = Regex("[+-]\\d+(?:,\\d{3})*\\.\\d{2}")

    @Volatile
    var instance: ScreenCaptureAccessibilityService? = null

    fun isRunning(): Boolean = instance != null

    /**
     * True when the service is switched on in system settings. It can be on
     * while [isRunning] is false: after repeated crashes Android keeps it
     * enabled but stops binding it ("不工作" / "出现故障").
     */
    fun isEnabledInSettings(context: Context): Boolean {
      val component = ComponentName(context, ScreenCaptureAccessibilityService::class.java)
      return Settings.Secure.getString(
        context.contentResolver,
        Settings.Secure.ENABLED_ACCESSIBILITY_SERVICES,
      )
        ?.split(':')
        ?.any { ComponentName.unflattenFromString(it.trim()) == component }
        ?: false
    }
  }
}
