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
    val text = buildString {
      val body = if (bigText.length >= normalText.length) bigText else normalText
      if (body.isNotBlank()) append(body)
      if (subText.isNotBlank() && !body.contains(subText)) {
        if (isNotEmpty()) append(' ')
        append(subText)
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
    if (pkg == WECHAT_PACKAGE) {
      return WECHAT_PAYMENT_PATTERN.containsMatchIn(combined)
    }
    if (SMS_PACKAGES.contains(pkg)) {
      return SMS_BANK_PATTERN.containsMatchIn(combined)
    }
    return true
  }

  companion object {
    private const val WECHAT_PACKAGE = "com.tencent.mm"
    private val SMS_PACKAGES = setOf(
      "com.google.android.apps.messaging",
      "com.android.mms",
      "com.samsung.android.messaging",
      "com.miui.sms",
      "com.huawei.message",
      "com.coloros.mms",
      "com.vivo.message",
    )
    private val OTP_PATTERN = Regex("验证码|校验码|动态码|动态密码|OTP|请勿泄露|切勿告知他人", RegexOption.IGNORE_CASE)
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
