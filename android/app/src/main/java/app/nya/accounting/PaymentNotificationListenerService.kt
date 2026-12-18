package app.nya.accounting

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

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
    val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
    val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim().orEmpty()
    val normalText = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim().orEmpty()
    val subText = extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString()?.trim().orEmpty()
    val summaryText = extras.getCharSequence(Notification.EXTRA_SUMMARY_TEXT)?.toString()?.trim().orEmpty()
    val textLines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)
      ?.mapNotNull { it?.toString()?.trim()?.takeIf(String::isNotEmpty) }
      ?.distinct()
      .orEmpty()
    val ticker = notification.tickerText?.toString()?.trim().orEmpty()
    var text = buildString {
      val body = when {
        textLines.isNotEmpty() -> textLines.joinToString("\n")
        bigText.length >= normalText.length -> bigText
        else -> normalText
      }
      if (body.isNotBlank()) append(body)
      if (textLines.isNotEmpty() && normalText.isNotBlank() && !body.contains(normalText)) {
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
      if (isEmpty() && ticker.isNotBlank() && ticker != title) {
        append(ticker)
      }
    }.trim()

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
    private val WECHAT_PAYMENT_PATTERN =
      Regex("微信支付|微信收款|收付款|服务通知|银行|支付凭证|扣费|扣款|退款")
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
