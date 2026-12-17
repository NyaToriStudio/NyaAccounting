package app.nya.accounting

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.widget.Toast

class NotificationCaptureActionReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent?) {
    val action = intent?.action ?: return
    val txId = intent.getStringExtra(NotificationCaptureNotification.EXTRA_TRANSACTION_ID)
      ?.takeIf { it.isNotBlank() }
      ?: return
    val notificationId = intent.getIntExtra(
      NotificationCaptureNotification.EXTRA_NOTIFICATION_ID,
      -1,
    )
    if (notificationId >= 0) {
      NotificationCaptureNotification.cancel(context, notificationId)
    }

    when (action) {
      NotificationCaptureNotification.ACTION_UNDO -> {
        NotificationCaptureStore.addPendingUndo(context, txId)
        NotificationCaptureModule.emitEventsAvailable()
        runCatching {
          Toast.makeText(context, "已撤销该笔自动记账", Toast.LENGTH_SHORT).show()
        }
      }
      NotificationCaptureNotification.ACTION_EDIT -> {
        NotificationCaptureStore.setPendingEditTransactionId(context, txId)
        NotificationCaptureModule.emitEditRequested(txId)
        runCatching {
          context.startActivity(
            Intent(
              Intent.ACTION_VIEW,
              Uri.parse("nyaaccounting://transaction/${Uri.encode(txId)}"),
              context,
              MainActivity::class.java,
            ).addFlags(
              Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP,
            ),
          )
        }
      }
    }
  }
}
