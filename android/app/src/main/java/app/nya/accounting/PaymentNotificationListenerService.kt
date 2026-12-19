package app.nya.accounting

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.os.Bundle
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.RemoteViews
import android.widget.TextView

class PaymentNotificationListenerService : NotificationListenerService() {
  override fun onListenerConnected() {
    super.onListenerConnected()
    instance = this
  }

  override fun onListenerDisconnected() {
    if (instance === this) {
      instance = null
    }
    super.onListenerDisconnected()
  }

  override fun onDestroy() {
    if (instance === this) {
      instance = null
    }
    super.onDestroy()
  }

  override fun onNotificationPosted(sbn: StatusBarNotification?) {
    if (sbn == null) return
    val pkg = sbn.packageName ?: return
    if (pkg == packageName) return
    if (!NotificationCaptureStore.isEnabled(this)) return

    val notification = sbn.notification ?: return
    val flags = notification.flags
    if ((flags and Notification.FLAG_GROUP_SUMMARY) != 0) return
    if ((flags and Notification.FLAG_ONGOING_EVENT) != 0) return
    if (!NotificationCaptureStore.isPackageAllowed(this, pkg)) return

    val extras = notification.extras ?: return
    val title = (
      extras.getCharSequence(Notification.EXTRA_TITLE_BIG)?.toString()?.trim()?.takeIf(String::isNotEmpty)
        ?: extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
      )
    val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim().orEmpty()
    val normalText = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim().orEmpty()
    val subText = extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString()?.trim().orEmpty()
    val summaryText = extras.getCharSequence(Notification.EXTRA_SUMMARY_TEXT)?.toString()?.trim().orEmpty()
    val infoText = extras.getCharSequence(Notification.EXTRA_INFO_TEXT)?.toString()?.trim().orEmpty()
    val textLines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)
      ?.mapNotNull { it?.toString()?.trim()?.takeIf(String::isNotEmpty) }
      ?.distinct()
      .orEmpty()
    val messagingLines = extractMessagingStyleLines(extras)
    val ticker = notification.tickerText?.toString()?.trim().orEmpty()
    var text = buildString {
      val body = when {
        messagingLines.isNotEmpty() -> messagingLines.joinToString("\n")
        textLines.isNotEmpty() -> textLines.joinToString("\n")
        bigText.length >= normalText.length -> bigText
        else -> normalText
      }
      if (body.isNotBlank()) append(body)
      if ((textLines.isNotEmpty() || messagingLines.isNotEmpty()) && normalText.isNotBlank() && !body.contains(normalText)) {
        if (isNotEmpty()) append('\n')
        append(normalText)
      }
      if (subText.isNotBlank() && !body.contains(subText)) {
        if (isNotEmpty()) append(' ')
        append(subText)
      }
      if (summaryText.isNotBlank() && !body.contains(summaryText) && !subText.contains(summaryText)) {
        if (isNotEmpty()) append(' ')
        append(summaryText)
      }
      if (infoText.isNotBlank() && !body.contains(infoText) && !subText.contains(infoText)) {
        if (isNotEmpty()) append(' ')
        append(infoText)
      }
      if (isEmpty() && ticker.isNotBlank() && ticker != title) {
        append(ticker)
      }
    }.trim()

    // When a bank/payment push is truncated ("...") or omits the amount in standard extras,
    // recover any full text carried in custom RemoteViews or non-standard Bundle extras.
    if (looksTruncatedOrAmountless(text)) {
      val recovered = recoverFullNotificationText(pkg, notification, extras, title, text)
      if (recovered != null) {
        text = recovered
      }
    }

    val combined = "$title $text".trim()
    if (combined.isBlank()) return
    if (!passesFineFilter(pkg, combined)) return

    val postTimeMs = if (sbn.postTime > 0L) sbn.postTime else System.currentTimeMillis()
    val key = sbn.key ?: "$pkg:${sbn.id}"
    if (NotificationCaptureStore.isDuplicateNotification(this, key, postTimeMs, combined.hashCode())) {
      return
    }

    // Attach pre-captured checkout sheet context when a generic deduction arrives
    // without a concrete merchant name (e.g. Alipay "你有一笔XX元的支出").
    if (isGenericDeductionNotification(pkg, title, text)) {
      val amountMinor = extractAmountMinor(text)
      if (amountMinor != null) {
        val ctx = NotificationCaptureStore.consumeCheckoutContext(this, pkg, amountMinor)
        if (ctx != null) {
          val (merchant, funding) = ctx
          text = buildString {
            append(text)
            append("\n商户：")
            append(merchant)
            if (!funding.isNullOrBlank()) {
              append("\n付款方式：")
              append(funding)
            }
          }
        }
      }
    }

    NotificationCaptureStore.enqueueEvent(
      context = this,
      source = "notification",
      packageName = pkg,
      title = title,
      text = text,
      postTimeMs = postTimeMs,
      notificationKey = key,
    )
    NotificationCaptureStore.addDebugLog(
      context = this,
      source = "notification",
      packageName = pkg,
      title = title,
      text = text,
      status = "queued",
      postTimeMs = postTimeMs,
    )

    val deliveredToJs = NotificationCaptureModule.emitEventsAvailable()
    if (!deliveredToJs) {
      NotificationCaptureNotification.showQueuedHint(
        this,
        NotificationCaptureStore.pendingEventCount(this),
      )
    }
  }

  private fun passesFineFilter(pkg: String, combined: String): Boolean {
    if (OTP_PATTERN.containsMatchIn(combined)) {
      return false
    }
    if (REDACTED_PATTERN.containsMatchIn(combined)) {
      return false
    }
    if (pkg == WECHAT_PACKAGE) {
      return WECHAT_PAYMENT_PATTERN.containsMatchIn(combined)
    }
    if (pkg == ALIPAY_PACKAGE) {
      if (ALIPAY_SPAM_PATTERN.containsMatchIn(combined)) {
        return false
      }
      if (!DIGIT_PATTERN.containsMatchIn(combined)) {
        return false
      }
      return ALIPAY_PAYMENT_PATTERN.containsMatchIn(combined)
    }
    if (SMS_PACKAGES.contains(pkg)) {
      return SMS_BANK_PATTERN.containsMatchIn(combined)
    }
    return true
  }

  private fun isGenericDeductionNotification(pkg: String, title: String, text: String): Boolean {
    if (pkg == ALIPAY_PACKAGE) {
      return title.contains("交易提醒") &&
        text.contains("你有一笔") &&
        !text.contains("商户") &&
        !text.contains("收款方")
    }
    if (pkg == WECHAT_PACKAGE) {
      return (title.contains("微信支付") || text.contains("微信支付")) &&
        !text.contains("收款方") &&
        !text.contains("商户")
    }
    return false
  }

  private fun extractMessagingStyleLines(extras: Bundle): List<String> {
    return runCatching {
      @Suppress("DEPRECATION")
      val rawMessages = extras.getParcelableArray(Notification.EXTRA_MESSAGES) ?: return emptyList()
      rawMessages.mapNotNull { parcelable ->
        val bundle = parcelable as? Bundle ?: return@mapNotNull null
        val msgText = bundle.getCharSequence("text")?.toString()?.trim().orEmpty()
        if (msgText.isBlank()) return@mapNotNull null
        val sender = bundle.getCharSequence("sender")?.toString()?.trim().orEmpty()
        if (sender.isNotBlank() && !msgText.contains(sender)) "$sender：$msgText" else msgText
      }.distinct()
    }.getOrDefault(emptyList())
  }

  private fun looksTruncatedOrAmountless(text: String): Boolean {
    if (text.isBlank()) return true
    if (text.endsWith("...") || text.endsWith("…")) return true
    return extractAmountMinor(text) == null && !FOREIGN_AMOUNT_HINT_PATTERN.containsMatchIn(text)
  }

  private fun recoverFullNotificationText(
    pkg: String,
    notification: Notification,
    extras: Bundle,
    title: String,
    currentText: String,
  ): String? {
    val candidates = mutableListOf<String>()

    // 1. Inspect non-standard string extras (some vendor/bank push SDKs attach full text there).
    runCatching {
      for (extraKey in extras.keySet()) {
        if (STANDARD_EXTRA_KEYS.contains(extraKey)) continue
        @Suppress("DEPRECATION")
        val value = extras.get(extraKey) as? CharSequence ?: continue
        val str = value.toString().trim()
        if (str.length in 6..500 && !str.startsWith("http") && !str.startsWith("{") && !str.contains("android.app.")) {
          candidates.add(str)
        }
      }
    }

    // 2. Inspect custom RemoteViews (bigContentView / contentView) when provided by bank apps.
    @Suppress("DEPRECATION")
    val views = listOfNotNull(notification.bigContentView, notification.contentView)
    for (remoteViews in views) {
      val extracted = extractTextFromRemoteViews(pkg, remoteViews)
      if (extracted.isNotBlank()) {
        candidates.add(extracted)
      }
    }

    val best = candidates
      .filter { it != title && it != currentText }
      .maxByOrNull { candidate ->
        val hasAmount = extractAmountMinor(candidate) != null || FOREIGN_AMOUNT_HINT_PATTERN.containsMatchIn(candidate)
        val overlap = currentText.length >= 6 && candidate.contains(currentText.trimEnd('.', '…').take(12))
        (if (hasAmount) 10_000 else 0) + (if (overlap) 1_000 else 0) + candidate.length
      } ?: return null

    val currentHasAmount = extractAmountMinor(currentText) != null || FOREIGN_AMOUNT_HINT_PATTERN.containsMatchIn(currentText)
    val bestHasAmount = extractAmountMinor(best) != null || FOREIGN_AMOUNT_HINT_PATTERN.containsMatchIn(best)
    if (bestHasAmount && !currentHasAmount) {
      return if (best.contains(currentText.trimEnd('.', '…').take(10))) best else "$currentText\n$best".trim()
    }
    if (currentText.endsWith("...") || currentText.endsWith("…")) {
      val prefix = currentText.trimEnd('.', '…')
      if (prefix.length >= 6 && best.contains(prefix) && best.length > currentText.length + 2) {
        return best
      }
    }
    return null
  }

  private fun extractTextFromRemoteViews(pkg: String, remoteViews: RemoteViews): String {
    return runCatching {
      val pkgContext = createPackageContext(pkg, Context.CONTEXT_IGNORE_SECURITY)
      val container = FrameLayout(pkgContext)
      val inflated = remoteViews.apply(pkgContext, container)
      val lines = mutableListOf<String>()
      collectViewTexts(inflated, lines, 0)
      lines.distinct().joinToString("\n").take(800)
    }.getOrDefault("")
  }

  private fun collectViewTexts(view: View?, output: MutableList<String>, depth: Int) {
    if (view == null || depth > 12 || output.size >= 30) return
    if (view is TextView) {
      val text = view.text?.toString()?.trim().orEmpty()
      if (text.isNotBlank() && text.length <= 300) {
        output.add(text)
      }
      return
    }
    if (view is ViewGroup) {
      for (i in 0 until view.childCount) {
        if (output.size >= 30) break
        collectViewTexts(view.getChildAt(i), output, depth + 1)
      }
    }
  }

  private fun extractAmountMinor(text: String): Long? {
    val match = AMOUNT_MINOR_PATTERN.find(text) ?: return null
    val raw = match.groupValues.drop(1).firstOrNull { it.isNotBlank() }?.replace(",", "")
      ?: return null
    val value = raw.toDoubleOrNull() ?: return null
    val minor = Math.round(value * 100.0)
    return if (minor > 0L) minor else null
  }

  companion object {
    private const val WECHAT_PACKAGE = "com.tencent.mm"
    private const val ALIPAY_PACKAGE = "com.eg.android.AlipayGphone"
    private val SMS_PACKAGES = setOf(
      "com.google.android.apps.messaging",
      "com.android.mms",
      "com.samsung.android.messaging",
      "com.miui.sms",
      "com.huawei.message",
      "com.coloros.mms",
      "com.vivo.message",
    )
    private val DIGIT_PATTERN = Regex("\\d")
    private val AMOUNT_MINOR_PATTERN =
      Regex("(?:[¥￥]|人民币|CNY|RMB)\\s*([0-9]+(?:,[0-9]{3})*(?:\\.[0-9]{1,2})?)|([0-9]+(?:,[0-9]{3})*(?:\\.[0-9]{1,2})?)\\s*元")
    private val OTP_PATTERN = Regex("验证码|校验码|动态码|动态密码|OTP|请勿泄露|切勿告知他人", RegexOption.IGNORE_CASE)
    private val REDACTED_PATTERN = Regex("已隐藏敏感通知内容|敏感通知内容已隐藏")
    private val ALIPAY_SPAM_PATTERN =
      Regex("能量快成熟|绿色能量|蚂蚁庄园|小鸡|芝麻粒|炼金|自选股|自选资金流向|农场|浇水|施肥|快来收我|总资产收益更新提醒|总资产理财收益已更新")
    private val ALIPAY_PAYMENT_PATTERN =
      Regex("交易提醒|网商银行|支出|支付|付款|扣款|消费|退款|退货|还款|基金|定投|申购|赎回|买入|理财|余额宝|余利宝|转账|转入|转出|花呗|借呗|账单|收款")
    private val STANDARD_EXTRA_KEYS = setOf(
      Notification.EXTRA_TITLE,
      Notification.EXTRA_TITLE_BIG,
      Notification.EXTRA_TEXT,
      Notification.EXTRA_BIG_TEXT,
      Notification.EXTRA_SUB_TEXT,
      Notification.EXTRA_SUMMARY_TEXT,
      Notification.EXTRA_INFO_TEXT,
      Notification.EXTRA_TEMPLATE,
    )
    private val FOREIGN_AMOUNT_HINT_PATTERN =
      Regex("(?:USD|HKD|JPY|EUR|GBP|SGD|TWD|KRW|US\\\$|HK\\\$|NT\\\$|JP¥|美元|港币|日元|欧元|英镑|[\\\$€£])\\s*\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?", RegexOption.IGNORE_CASE)
    private val WECHAT_PAYMENT_PATTERN =
      Regex("微信支付|微信收款|收付款|服务通知|银行|招商|工银|信用卡|支付凭证|扣费|扣款|退款|交易提醒|动账")
    private val SMS_BANK_PATTERN =
      Regex("银行|尾号|消费|支出|扣款|代扣|退款|退货|还款|人民币|美元|港币|日元|欧元|英镑|CNY|USD|HKD|JPY|EUR|GBP", RegexOption.IGNORE_CASE)

    @Volatile
    var instance: PaymentNotificationListenerService? = null

    fun isRunning(): Boolean = instance != null

    fun isEnabledInSettings(context: Context): Boolean {
      val component = ComponentName(context, PaymentNotificationListenerService::class.java)
      val enabled = Settings.Secure.getString(
        context.contentResolver,
        "enabled_notification_listeners",
      ) ?: return false
      return enabled.split(':').any {
        ComponentName.unflattenFromString(it.trim()) == component
      }
    }
  }
}
