package app.nya.accounting

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build

object NotificationCaptureNotification {
  const val CHANNEL_ID = "auto_capture_feedback"
  const val QUEUED_NOTIFICATION_ID = 24100
  const val ACTION_UNDO = "app.nya.accounting.AUTO_CAPTURE_UNDO"
  const val ACTION_EDIT = "app.nya.accounting.AUTO_CAPTURE_EDIT"
  const val EXTRA_TRANSACTION_ID = "transaction_id"
  const val EXTRA_NOTIFICATION_ID = "notification_id"

  fun showCaptured(
    context: Context,
    transactionId: String,
    title: String,
    body: String,
  ): Boolean {
    if (!hasNotificationPermission(context)) {
      return false
    }
    ensureChannel(context)
    val notificationId = 25000 + (transactionId.hashCode() and 0x7fff) % 4000
    val undoIntent = PendingIntent.getBroadcast(
      context,
      notificationId * 2,
      Intent(context, NotificationCaptureActionReceiver::class.java)
        .setAction(ACTION_UNDO)
        .putExtra(EXTRA_TRANSACTION_ID, transactionId)
        .putExtra(EXTRA_NOTIFICATION_ID, notificationId),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val editIntent = PendingIntent.getBroadcast(
      context,
      notificationId * 2 + 1,
      Intent(context, NotificationCaptureActionReceiver::class.java)
        .setAction(ACTION_EDIT)
        .putExtra(EXTRA_TRANSACTION_ID, transactionId)
        .putExtra(EXTRA_NOTIFICATION_ID, notificationId),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )

    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(context, CHANNEL_ID)
    } else {
      Notification.Builder(context)
    }
    builder
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle(title)
      .setContentText(body)
      .setAutoCancel(true)
      .setContentIntent(editIntent)
      .setCategory(Notification.CATEGORY_STATUS)
      .addAction(Notification.Action.Builder(null, "撤销", undoIntent).build())
      .addAction(Notification.Action.Builder(null, "改分类", editIntent).build())

    context.getSystemService(NotificationManager::class.java)
      .notify(notificationId, builder.build())
    return true
  }

  fun showQueuedHint(context: Context, pendingCount: Int) {
    if (pendingCount <= 0 || !hasNotificationPermission(context)) {
      return
    }
    ensureChannel(context)
    val openIntent = PendingIntent.getActivity(
      context,
      QUEUED_NOTIFICATION_ID,
      Intent(context, MainActivity::class.java).apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_SINGLE_TOP or
            Intent.FLAG_ACTIVITY_CLEAR_TOP,
        )
      },
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
    )
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(context, CHANNEL_ID)
    } else {
      Notification.Builder(context)
    }
    builder
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentTitle("Nya 记账")
      .setContentText("已捕获 $pendingCount 笔消费，打开应用自动入账")
      .setAutoCancel(true)
      .setOnlyAlertOnce(true)
      .setContentIntent(openIntent)

    context.getSystemService(NotificationManager::class.java)
      .notify(QUEUED_NOTIFICATION_ID, builder.build())
  }

  fun cancelQueuedHint(context: Context) {
    context.getSystemService(NotificationManager::class.java)
      .cancel(QUEUED_NOTIFICATION_ID)
  }

  fun cancel(context: Context, notificationId: Int) {
    context.getSystemService(NotificationManager::class.java)
      .cancel(notificationId)
  }

  private fun ensureChannel(context: Context) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      context.getSystemService(NotificationManager::class.java)
        .createNotificationChannel(
          NotificationChannel(
            CHANNEL_ID,
            "自动记账提醒",
            NotificationManager.IMPORTANCE_LOW,
          ).apply {
            description = "自动入账后的轻量通知与一键撤销入口"
            setShowBadge(false)
          },
        )
    }
  }

  private fun hasNotificationPermission(context: Context): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
      context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
        PackageManager.PERMISSION_GRANTED
}
