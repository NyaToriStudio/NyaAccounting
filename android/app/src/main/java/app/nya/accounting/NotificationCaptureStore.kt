package app.nya.accounting

import android.content.Context
import android.content.SharedPreferences
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * Single-writer-safe native persistence layer for auto-captured payment events.
 * Uses peek + ack semantics so events are never lost if JS is killed mid-parse.
 */
object NotificationCaptureStore {
  private const val PREFS = "nya_notification_capture"
  private const val KEY_ENABLED = "enabled"
  private const val KEY_ACCESSIBILITY_ASSIST = "accessibility_assist_enabled"
  private const val KEY_ALLOWED_PACKAGES = "allowed_packages"
  private const val KEY_PENDING_EVENTS = "pending_events"
  private const val KEY_PENDING_UNDOS = "pending_undo_ids"
  private const val KEY_PENDING_EDIT_TX_ID = "pending_edit_tx_id"
  private const val KEY_DEBUG_LOGS = "debug_logs"
  private const val KEY_RECENT_DEDUPE = "recent_dedupe"
  private const val KEY_LAST_A11Y_SIG = "last_a11y_sig"
  private const val KEY_LAST_A11Y_TIME = "last_a11y_time"
  private const val KEY_LAST_A11Y_LEN = "last_a11y_len"
  private const val KEY_CHECKOUT_CONTEXTS = "checkout_contexts"

  private const val MAX_PENDING_EVENTS = 500
  private const val MAX_DEBUG_LOGS = 50
  private const val MAX_RECENT_DEDUPE = 200
  private const val MAX_CHECKOUT_CONTEXTS = 12
  private const val SAME_KEY_REFRESH_WINDOW_MS = 1_500L
  private const val A11Y_DEBOUNCE_WINDOW_MS = 60_000L
  private const val CHECKOUT_CONTEXT_TTL_MS = 90_000L

  val DEFAULT_ALLOWED_PACKAGES: Set<String> = setOf(
    "com.tencent.mm",
    "com.eg.android.AlipayGphone",
    "cmb.pb",
    "com.cmbchina.ccd.pluto.cmbActivity",
    "com.icbc",
    "com.icbc.elife",
    "com.mybank.android.phone",
    "com.android.vending",
    "com.google.android.apps.messaging",
    "com.android.mms",
    "com.samsung.android.messaging",
    "com.miui.sms",
    "com.huawei.message",
    "com.coloros.mms",
    "com.vivo.message",
  )

  private fun prefs(context: Context): SharedPreferences =
    context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  @Synchronized
  fun syncConfig(
    context: Context,
    enabled: Boolean,
    accessibilityAssistEnabled: Boolean,
    allowedPackages: Set<String>,
  ) {
    prefs(context).edit()
      .putBoolean(KEY_ENABLED, enabled)
      .putBoolean(KEY_ACCESSIBILITY_ASSIST, accessibilityAssistEnabled)
      .putStringSet(KEY_ALLOWED_PACKAGES, allowedPackages)
      .apply()
  }

  @Synchronized
  fun isEnabled(context: Context): Boolean =
    prefs(context).getBoolean(KEY_ENABLED, false)

  @Synchronized
  fun isAccessibilityAssistEnabled(context: Context): Boolean =
    prefs(context).getBoolean(KEY_ACCESSIBILITY_ASSIST, true)

  @Synchronized
  fun isPackageAllowed(context: Context, packageName: String): Boolean {
    val allowed = prefs(context).getStringSet(KEY_ALLOWED_PACKAGES, null)
      ?: DEFAULT_ALLOWED_PACKAGES
    return allowed.contains(packageName)
  }

  @Synchronized
  fun isDuplicateNotification(
    context: Context,
    notificationKey: String,
    postTimeMs: Long,
    textHash: Int,
  ): Boolean {
    val p = prefs(context)
    val array = readJsonArray(p.getString(KEY_RECENT_DEDUPE, null))
    val now = System.currentTimeMillis()
    val kept = mutableListOf<JSONObject>()
    var duplicate = false

    for (i in 0 until array.length()) {
      val item = array.optJSONObject(i) ?: continue
      val key = item.optString("k")
      val pt = item.optLong("p", 0L)
      val th = item.optInt("h", 0)
      val seenAt = item.optLong("s", 0L)
      if (now - seenAt > 24 * 60 * 60 * 1000L) {
        continue
      }
      if (key == notificationKey && th == textHash) {
        if (pt == postTimeMs || kotlin.math.abs(postTimeMs - pt) <= SAME_KEY_REFRESH_WINDOW_MS) {
          duplicate = true
        }
      }
      kept.add(item)
    }

    if (!duplicate) {
      kept.add(
        JSONObject()
          .put("k", notificationKey)
          .put("p", postTimeMs)
          .put("h", textHash)
          .put("s", now),
      )
      val trimmed = if (kept.size > MAX_RECENT_DEDUPE) {
        kept.takeLast(MAX_RECENT_DEDUPE)
      } else {
        kept
      }
      val next = JSONArray()
      trimmed.forEach(next::put)
      p.edit().putString(KEY_RECENT_DEDUPE, next.toString()).apply()
    }

    return duplicate
  }

  @Synchronized
  fun shouldDebounceAccessibility(
    context: Context,
    signature: String,
    detailLength: Int = 0,
  ): Boolean {
    val p = prefs(context)
    val now = System.currentTimeMillis()
    val lastSig = p.getString(KEY_LAST_A11Y_SIG, null)
    val lastTime = p.getLong(KEY_LAST_A11Y_TIME, 0L)
    val lastLen = p.getInt(KEY_LAST_A11Y_LEN, 0)
    if (lastSig == signature && now - lastTime <= A11Y_DEBOUNCE_WINDOW_MS) {
      // Allow one follow-up emission when a progressive render reveals richer fields
      // (e.g. payment method/card last4 finishing layout 1-2s after the initial amount).
      if (detailLength <= lastLen + 10) {
        return true
      }
    }
    p.edit()
      .putString(KEY_LAST_A11Y_SIG, signature)
      .putLong(KEY_LAST_A11Y_TIME, now)
      .putInt(KEY_LAST_A11Y_LEN, detailLength)
      .apply()
    return false
  }

  /**
   * Stores short-lived checkout sheet context (never enqueued as a transaction)
   * so a redacted notification arriving seconds later can inherit the real merchant.
   */
  @Synchronized
  fun saveCheckoutContext(
    context: Context,
    packageName: String,
    amountMinor: Long,
    merchant: String,
    fundingHint: String? = null,
  ) {
    if (amountMinor <= 0L || merchant.isBlank()) return
    val p = prefs(context)
    val now = System.currentTimeMillis()
    val existing = readJsonArray(p.getString(KEY_CHECKOUT_CONTEXTS, null))
    val kept = mutableListOf<JSONObject>()
    for (i in 0 until existing.length()) {
      val item = existing.optJSONObject(i) ?: continue
      val updatedAt = item.optLong("t", 0L)
      if (now - updatedAt > CHECKOUT_CONTEXT_TTL_MS) continue
      if (item.optString("p") == packageName && item.optLong("a", -1L) == amountMinor) {
        continue
      }
      kept.add(item)
    }
    val entry = JSONObject()
      .put("p", packageName)
      .put("a", amountMinor)
      .put("m", merchant.take(80))
      .put("t", now)
    if (!fundingHint.isNullOrBlank()) {
      entry.put("f", fundingHint.take(60))
    }
    kept.add(entry)
    val trimmed = if (kept.size > MAX_CHECKOUT_CONTEXTS) {
      kept.takeLast(MAX_CHECKOUT_CONTEXTS)
    } else {
      kept
    }
    val next = JSONArray()
    trimmed.forEach(next::put)
    p.edit().putString(KEY_CHECKOUT_CONTEXTS, next.toString()).apply()
  }

  /**
   * Peeks and consumes a recent checkout context matching [packageName] and [amountMinor].
   */
  @Synchronized
  fun consumeCheckoutContext(
    context: Context,
    packageName: String,
    amountMinor: Long,
  ): Pair<String, String?>? {
    if (amountMinor <= 0L) return null
    val p = prefs(context)
    val now = System.currentTimeMillis()
    val existing = readJsonArray(p.getString(KEY_CHECKOUT_CONTEXTS, null))
    val kept = mutableListOf<JSONObject>()
    var matched: Pair<String, String?>? = null
    for (i in 0 until existing.length()) {
      val item = existing.optJSONObject(i) ?: continue
      val updatedAt = item.optLong("t", 0L)
      if (now - updatedAt > CHECKOUT_CONTEXT_TTL_MS) continue
      if (matched == null && item.optString("p") == packageName && item.optLong("a", -1L) == amountMinor) {
        val merchant = item.optString("m").trim()
        val funding = item.optString("f").trim().takeIf { it.isNotEmpty() }
        if (merchant.isNotEmpty()) {
          matched = merchant to funding
          continue
        }
      }
      kept.add(item)
    }
    if (matched != null || kept.size != existing.length()) {
      val next = JSONArray()
      kept.forEach(next::put)
      p.edit().putString(KEY_CHECKOUT_CONTEXTS, next.toString()).apply()
    }
    return matched
  }

  @Synchronized
  fun enqueueEvent(
    context: Context,
    source: String,
    packageName: String,
    title: String,
    text: String,
    postTimeMs: Long,
    notificationKey: String? = null,
  ): JSONObject {
    val p = prefs(context)
    val id = "evt_${UUID.randomUUID()}"
    val event = JSONObject()
      .put("id", id)
      .put("source", source)
      .put("packageName", packageName)
      .put("title", title.take(300))
      .put("text", text.take(1_500))
      .put("postTimeMs", postTimeMs)
    if (!notificationKey.isNullOrBlank()) {
      event.put("notificationKey", notificationKey.take(300))
    }

    val existing = readJsonArray(p.getString(KEY_PENDING_EVENTS, null))
    val items = mutableListOf<JSONObject>()
    for (i in 0 until existing.length()) {
      existing.optJSONObject(i)?.let(items::add)
    }
    if (items.size >= MAX_PENDING_EVENTS) {
      items.subList(0, items.size - MAX_PENDING_EVENTS + 1).clear()
    }
    items.add(event)

    val next = JSONArray()
    items.forEach(next::put)
    // Use commit() so captured events survive an immediate OS process kill.
    p.edit().putString(KEY_PENDING_EVENTS, next.toString()).commit()
    return event
  }

  @Synchronized
  fun peekPendingEvents(context: Context): String =
    prefs(context).getString(KEY_PENDING_EVENTS, "[]") ?: "[]"

  @Synchronized
  fun pendingEventCount(context: Context): Int =
    readJsonArray(prefs(context).getString(KEY_PENDING_EVENTS, null)).length()

  @Synchronized
  fun ackPendingEvents(context: Context, ids: Set<String>) {
    if (ids.isEmpty()) return
    val p = prefs(context)
    val existing = readJsonArray(p.getString(KEY_PENDING_EVENTS, null))
    val next = JSONArray()
    for (i in 0 until existing.length()) {
      val item = existing.optJSONObject(i) ?: continue
      if (!ids.contains(item.optString("id"))) {
        next.put(item)
      }
    }
    p.edit().putString(KEY_PENDING_EVENTS, next.toString()).commit()
  }

  @Synchronized
  fun addPendingUndo(context: Context, transactionId: String) {
    if (transactionId.isBlank()) return
    val p = prefs(context)
    val existing = readJsonArray(p.getString(KEY_PENDING_UNDOS, null))
    val set = linkedSetOf<String>()
    for (i in 0 until existing.length()) {
      existing.optString(i).takeIf { it.isNotBlank() }?.let(set::add)
    }
    set.add(transactionId)
    val next = JSONArray()
    set.forEach(next::put)
    p.edit().putString(KEY_PENDING_UNDOS, next.toString()).commit()
  }

  @Synchronized
  fun peekPendingUndos(context: Context): List<String> {
    val existing = readJsonArray(prefs(context).getString(KEY_PENDING_UNDOS, null))
    return buildList(existing.length()) {
      for (i in 0 until existing.length()) {
        existing.optString(i).takeIf { it.isNotBlank() }?.let(::add)
      }
    }
  }

  @Synchronized
  fun ackPendingUndos(context: Context, ids: Set<String>) {
    if (ids.isEmpty()) return
    val p = prefs(context)
    val remaining = peekPendingUndos(context).filterNot(ids::contains)
    val next = JSONArray()
    remaining.forEach(next::put)
    p.edit().putString(KEY_PENDING_UNDOS, next.toString()).commit()
  }

  @Synchronized
  fun setPendingEditTransactionId(context: Context, transactionId: String) {
    prefs(context).edit().putString(KEY_PENDING_EDIT_TX_ID, transactionId).commit()
  }

  @Synchronized
  fun consumePendingEditTransactionId(context: Context): String? {
    val p = prefs(context)
    val value = p.getString(KEY_PENDING_EDIT_TX_ID, null)
    if (value != null) {
      p.edit().remove(KEY_PENDING_EDIT_TX_ID).apply()
    }
    return value
  }

  @Synchronized
  fun addDebugLog(
    context: Context,
    source: String,
    packageName: String,
    title: String,
    text: String,
    status: String,
    postTimeMs: Long,
  ) {
    val p = prefs(context)
    val entry = JSONObject()
      .put("id", "log_${UUID.randomUUID()}")
      .put("source", source)
      .put("packageName", packageName)
      .put("title", title.take(200))
      .put("text", text.take(600))
      .put("status", status)
      .put("postTimeMs", postTimeMs)

    val existing = readJsonArray(p.getString(KEY_DEBUG_LOGS, null))
    val next = JSONArray()
    next.put(entry)
    val limit = kotlin.math.min(existing.length(), MAX_DEBUG_LOGS - 1)
    for (i in 0 until limit) {
      existing.optJSONObject(i)?.let(next::put)
    }
    p.edit().putString(KEY_DEBUG_LOGS, next.toString()).apply()
  }

  @Synchronized
  fun getDebugLogs(context: Context): String =
    prefs(context).getString(KEY_DEBUG_LOGS, "[]") ?: "[]"

  @Synchronized
  fun clearDebugLogs(context: Context) {
    prefs(context).edit().remove(KEY_DEBUG_LOGS).apply()
  }

  private fun readJsonArray(raw: String?): JSONArray {
    if (raw.isNullOrBlank()) return JSONArray()
    return runCatching { JSONArray(raw) }.getOrDefault(JSONArray())
  }
}
