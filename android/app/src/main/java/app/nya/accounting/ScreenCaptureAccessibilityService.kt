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
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

class ScreenCaptureAccessibilityService : AccessibilityService() {
  @Volatile
  private var capturing = false
  // Set per capture; only one capture runs at a time (see [capturing]).
  @Volatile
  private var openAppAfterCapture = false
  private val mainHandler = Handler(Looper.getMainLooper())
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
    mainHandler.removeCallbacksAndMessages(null)
    captureExecutor.shutdownNow()
    capturing = false
    if (instance === this) {
      instance = null
    }
    super.onDestroy()
  }

  override fun onUnbind(intent: Intent?): Boolean {
    capturing = false
    if (instance === this) {
      instance = null
    }
    return super.onUnbind(intent)
  }

  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    if (event == null) return
    val pkg = event.packageName?.toString() ?: return
    if (pkg != WECHAT_PACKAGE && pkg != ALIPAY_PACKAGE) return
    if (!NotificationCaptureStore.isEnabled(this)) return
    if (!NotificationCaptureStore.isAccessibilityAssistEnabled(this)) return
    if (!NotificationCaptureStore.isPackageAllowed(this, pkg)) return

    val root = rootInActiveWindow ?: return
    val snippets = mutableListOf<String>()
    try {
      collectNodeTexts(root, snippets, 0)
    } finally {
      @Suppress("DEPRECATION")
      root.recycle()
    }
    if (snippets.isEmpty()) return

    val head = snippets.take(10).joinToString("\n")
    // Reject main app home/tab screens where a lower message card can mention "支付成功".
    if (HOME_SCREEN_EXCLUSION_PATTERN.containsMatchIn(head)) return

    val joined = snippets.joinToString("\n")
    val amountMinor = extractAmountMinorFromSnippets(snippets) ?: return

    // 1. Bill detail page (enrichment-only: backfills real merchant/description on existing records).
    val isBillDetail =
      BILL_DETAIL_PATTERN.containsMatchIn(head) &&
        BILL_DETAIL_FIELD_PATTERN.containsMatchIn(joined)
    if (isBillDetail) {
      val body = snippets.take(36).joinToString("，").take(900)
      val signature = "$pkg|detail|$amountMinor"
      if (NotificationCaptureStore.shouldDebounceAccessibility(this, signature, body.length)) {
        return
      }
      val title = if (pkg == WECHAT_PACKAGE) "微信账单详情页" else "支付宝账单详情页"
      enqueueAccessibilityEvent(pkg, title, body, signature)
      return
    }

    // 2. Payment success page (require indicator near the top of the screen).
    if (PAYMENT_SUCCESS_PATTERN.containsMatchIn(head)) {
      val body = snippets.take(24).joinToString("，").take(600)
      val signature = "$pkg|success|$amountMinor"
      if (NotificationCaptureStore.shouldDebounceAccessibility(this, signature, body.length)) {
        return
      }
      val title = if (pkg == WECHAT_PACKAGE) "微信支付成功页" else "支付宝支付成功页"
      enqueueAccessibilityEvent(pkg, title, body, signature)
      return
    }

    // 3. Checkout sheet pre-capture (stored only in a 90s context cache; never creates a tx).
    if (CHECKOUT_PATTERN.containsMatchIn(joined)) {
      val (merchant, funding) = extractCheckoutHints(snippets)
      if (!merchant.isNullOrBlank()) {
        NotificationCaptureStore.saveCheckoutContext(
          context = this,
          packageName = pkg,
          amountMinor = amountMinor,
          merchant = merchant,
          fundingHint = funding,
        )
      }
    }
  }

  private fun enqueueAccessibilityEvent(
    pkg: String,
    title: String,
    body: String,
    signature: String,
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
      status = "queued",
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

  private fun extractCheckoutHints(snippets: List<String>): Pair<String?, String?> {
    var merchant: String? = null
    var funding: String? = null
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
    return CHECKOUT_NOISE_PATTERN.containsMatchIn(token)
  }

  private fun collectNodeTexts(
    node: AccessibilityNodeInfo?,
    output: MutableList<String>,
    depth: Int,
  ) {
    if (node == null || depth > MAX_A11Y_DEPTH || output.size >= MAX_A11Y_NODES) return
    val rawText = node.text?.toString()?.trim().takeUnless { it.isNullOrEmpty() }
      ?: node.contentDescription?.toString()?.trim().takeUnless { it.isNullOrEmpty() }
    rawText?.takeIf { it.length <= 80 }?.let { text ->
      if (output.lastOrNull() != text) {
        output.add(text)
      }
    }
    val count = node.childCount
    for (i in 0 until count) {
      if (output.size >= MAX_A11Y_NODES) break
      val child = node.getChild(i) ?: continue
      try {
        collectNodeTexts(child, output, depth + 1)
      } finally {
        @Suppress("DEPRECATION")
        child.recycle()
      }
    }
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
    private const val WECHAT_PACKAGE = "com.tencent.mm"
    private const val ALIPAY_PACKAGE = "com.eg.android.AlipayGphone"
    private const val MAX_A11Y_DEPTH = 20
    private const val MAX_A11Y_NODES = 80
    private val HOME_SCREEN_EXCLUSION_PATTERN = Regex("松开刷新|扫一扫|收付款|我的小程序|发现|通讯录")
    private val PAYMENT_SUCCESS_PATTERN = Regex("支付成功|付款成功")
    private val BILL_DETAIL_PATTERN = Regex("账单详情|交易详情")
    private val BILL_DETAIL_FIELD_PATTERN = Regex("商品说明|商户全称|付款方式|当前状态|创建时间|交易单号")
    private val CHECKOUT_PATTERN = Regex("立即付款|确认付款|确认支付|指纹支付|刷脸支付|面容支付|使用密码")
    private val CHECKOUT_NOISE_PATTERN =
      Regex("立即付款|确认付款|确认支付|指纹支付|刷脸支付|面容支付|使用密码|付款方式|支付方式|支付宝|微信支付|返回|关闭|取消|详情|收款方|商户|订单信息|商品|优惠|立减|红包|切换|更多|安全保障|请输入密码|请验证|翻译本页")
    private val FUNDING_HINT_PATTERN = Regex("储蓄卡|信用卡|借记卡|花呗|余额宝|余利宝|零钱通|零钱|网商银行|银行.*\\(\\d{4}\\)")
    private val AMOUNT_PATTERN = Regex("[¥￥]\\s*\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?|\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?\\s*元")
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
