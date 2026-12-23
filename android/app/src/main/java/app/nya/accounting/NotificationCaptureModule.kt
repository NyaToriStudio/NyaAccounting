package app.nya.accounting

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import java.io.File
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.Charset
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.modules.core.DeviceEventManagerModule

class NotificationCaptureModule(
  private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {
  init {
    activeContext = reactContext
  }

  override fun getName(): String = "NyaNotificationCapture"

  override fun invalidate() {
    if (activeContext === reactContext) {
      activeContext = null
    }
    super.invalidate()
  }

  /** "running" | "enabled_not_running" | "disabled" */
  @ReactMethod
  fun getListenerState(promise: Promise) {
    promise.resolve(
      when {
        PaymentNotificationListenerService.isRunning() -> "running"
        PaymentNotificationListenerService.isEnabledInSettings(reactContext) ->
          "enabled_not_running"
        else -> "disabled"
      },
    )
  }

  @ReactMethod
  fun getAndroidSdkInt(promise: Promise) {
    promise.resolve(Build.VERSION.SDK_INT)
  }

  @ReactMethod
  fun openListenerSettings(promise: Promise) {
    try {
      reactContext.startActivity(
        Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
      )
      promise.resolve(true)
    } catch (error: Exception) {
      promise.reject("listener_settings_unavailable", error.message, error)
    }
  }

  @ReactMethod
  fun openAppDetailsSettings(promise: Promise) {
    try {
      reactContext.startActivity(
        Intent(
          Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
          Uri.parse("package:${reactContext.packageName}"),
        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
      )
      promise.resolve(true)
    } catch (error: Exception) {
      promise.reject("app_settings_unavailable", error.message, error)
    }
  }

  @ReactMethod
  fun syncConfig(
    enabled: Boolean,
    accessibilityAssistEnabled: Boolean,
    allowedPackages: ReadableArray,
    promise: Promise,
  ) {
    val packages = linkedSetOf<String>()
    for (i in 0 until allowedPackages.size()) {
      allowedPackages.getString(i)?.trim()?.takeIf { it.isNotEmpty() }?.let(packages::add)
    }
    NotificationCaptureStore.syncConfig(
      reactContext,
      enabled,
      accessibilityAssistEnabled,
      packages,
    )
    promise.resolve(true)
  }

  @ReactMethod
  fun peekPendingEvents(promise: Promise) {
    promise.resolve(NotificationCaptureStore.peekPendingEvents(reactContext))
  }

  @ReactMethod
  fun ackPendingEvents(ids: ReadableArray, promise: Promise) {
    val set = linkedSetOf<String>()
    for (i in 0 until ids.size()) {
      ids.getString(i)?.trim()?.takeIf { it.isNotEmpty() }?.let(set::add)
    }
    NotificationCaptureStore.ackPendingEvents(reactContext, set)
    promise.resolve(true)
  }

  @ReactMethod
  fun peekPendingUndos(promise: Promise) {
    val result = Arguments.createArray()
    NotificationCaptureStore.peekPendingUndos(reactContext).forEach(result::pushString)
    promise.resolve(result)
  }

  @ReactMethod
  fun ackPendingUndos(ids: ReadableArray, promise: Promise) {
    val set = linkedSetOf<String>()
    for (i in 0 until ids.size()) {
      ids.getString(i)?.trim()?.takeIf { it.isNotEmpty() }?.let(set::add)
    }
    NotificationCaptureStore.ackPendingUndos(reactContext, set)
    promise.resolve(true)
  }

  @ReactMethod
  fun consumePendingEditTransactionId(promise: Promise) {
    promise.resolve(NotificationCaptureStore.consumePendingEditTransactionId(reactContext))
  }

  @ReactMethod
  fun showCapturedNotification(
    transactionId: String,
    title: String,
    body: String,
    promise: Promise,
  ) {
    try {
      promise.resolve(
        NotificationCaptureNotification.showCaptured(reactContext, transactionId, title, body),
      )
    } catch (error: Exception) {
      promise.reject("notification_error", error.message, error)
    }
  }

  @ReactMethod
  fun cancelQueuedHint(promise: Promise) {
    NotificationCaptureNotification.cancelQueuedHint(reactContext)
    promise.resolve(true)
  }

  @ReactMethod
  fun getDebugLogs(promise: Promise) {
    promise.resolve(NotificationCaptureStore.getDebugLogs(reactContext))
  }

  @ReactMethod
  fun clearDebugLogs(promise: Promise) {
    NotificationCaptureStore.clearDebugLogs(reactContext)
    promise.resolve(true)
  }

  /**
   * Reads a local file or content URI and decodes UTF-8 strictly first,
   * falling back to GB18030 (used by official Alipay CSV bill exports).
   */
  @ReactMethod
  fun readTextFileAutoEncoding(uriString: String, promise: Promise) {
    try {
      val uri = Uri.parse(uriString)
      val bytes = when (uri.scheme) {
        "file" -> File(uri.path ?: throw IllegalArgumentException("无效的文件路径。")).readBytes()
        else -> reactContext.contentResolver.openInputStream(uri)?.use { it.readBytes() }
          ?: throw IllegalStateException("无法打开所选文件。")
      }
      if (bytes.size > 20 * 1024 * 1024) {
        promise.reject("file_too_large", "账单文件过大，最大支持 20 MB。")
        return
      }
      val decoded = try {
        StandardCharsets.UTF_8.newDecoder()
          .onMalformedInput(CodingErrorAction.REPORT)
          .onUnmappableCharacter(CodingErrorAction.REPORT)
          .decode(ByteBuffer.wrap(bytes))
          .toString()
      } catch (_: CharacterCodingException) {
        Charset.forName("GB18030").decode(ByteBuffer.wrap(bytes)).toString()
      }
      promise.resolve(decoded)
    } catch (error: Exception) {
      promise.reject("read_text_failed", error.message ?: "读取账单文件失败。", error)
    }
  }

  @ReactMethod
  fun addListener(eventName: String) = Unit

  @ReactMethod
  fun removeListeners(count: Int) = Unit

  companion object {
    const val EVENT_PENDING_AVAILABLE = "NyaNotificationCapturePending"
    const val EVENT_EDIT_REQUESTED = "NyaNotificationCaptureEdit"

    @Volatile
    private var activeContext: ReactApplicationContext? = null

    fun emitEventsAvailable(): Boolean {
      val context = activeContext ?: return false
      if (!context.hasActiveReactInstance()) return false
      return runCatching {
        context
          .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit(EVENT_PENDING_AVAILABLE, null)
        true
      }.getOrDefault(false)
    }

    fun emitEditRequested(transactionId: String): Boolean {
      val context = activeContext ?: return false
      if (!context.hasActiveReactInstance()) return false
      return runCatching {
        context
          .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
          .emit(EVENT_EDIT_REQUESTED, transactionId)
        true
      }.getOrDefault(false)
    }
  }
}
