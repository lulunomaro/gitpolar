package cn.polarbearplan.gitpolar

import android.content.Context
import android.content.SharedPreferences

object PushPrefs {
    private const val PREF_NAME = "gitpolar_push_state"
    private const val KEY_BASE_URL = "base_url"
    private const val KEY_COOKIE = "session_cookie"
    private const val KEY_LOGGED_IN = "logged_in"
    private const val KEY_BG_PUSH_ENABLED = "bg_push_enabled"
    private const val KEY_DOCK_ENABLED = "dock_enabled"
    private const val KEY_NOTIF_ASKED = "notif_perm_asked"
    private const val KEY_BOOTSTRAPPED = "cursors_bootstrapped"
    private const val KEY_LAST_NOTIF_ID = "last_notif_id"
    private const val KEY_LAST_CHAT_ID = "last_chat_id"
    private const val KEY_UNREAD_COUNT = "unread_count"
    private const val KEY_CRASH_TIMESTAMPS = "restart_timestamps"

    const val DEFAULT_PUBLIC_BASE = "https://work.polarbearplan.cn"
    const val DEFAULT_LAN_BASE = "http://10.24.4.208:4317"

    private const val CRASH_WINDOW_MS = 30_000L
    private const val CRASH_THRESHOLD = 5
    private const val CRASH_MAX_RECORDS = 16
    private const val VALID_SERVER_TIME_FLOOR_MS = 1_700_000_000_000L

    @Volatile var isAppInForeground: Boolean = false
    @Volatile var serverTimeDiffMs: Long = 0L

    private fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREF_NAME, Context.MODE_PRIVATE)

    fun getBaseUrl(context: Context): String =
        prefs(context).getString(KEY_BASE_URL, DEFAULT_PUBLIC_BASE) ?: DEFAULT_PUBLIC_BASE

    fun setBaseUrl(context: Context, baseUrl: String) {
        prefs(context).edit().putString(KEY_BASE_URL, baseUrl.trimEnd('/')).apply()
    }

    fun getCookieHeader(context: Context): String =
        prefs(context).getString(KEY_COOKIE, "").orEmpty()

    fun setCookieHeader(context: Context, cookie: String) {
        prefs(context).edit().putString(KEY_COOKIE, cookie.trim()).apply()
    }

    fun isLoggedIn(context: Context): Boolean =
        prefs(context).getBoolean(KEY_LOGGED_IN, false)

    fun setLoggedIn(context: Context, loggedIn: Boolean) {
        prefs(context).edit().putBoolean(KEY_LOGGED_IN, loggedIn).apply()
    }

    fun clearSession(context: Context) {
        prefs(context).edit()
            .putBoolean(KEY_LOGGED_IN, false)
            .remove(KEY_COOKIE)
            .putBoolean(KEY_BOOTSTRAPPED, false)
            .putLong(KEY_LAST_NOTIF_ID, 0L)
            .putLong(KEY_LAST_CHAT_ID, 0L)
            .putInt(KEY_UNREAD_COUNT, 0)
            .apply()
    }

    fun isBootstrapped(context: Context): Boolean =
        prefs(context).getBoolean(KEY_BOOTSTRAPPED, false)

    fun setBootstrapped(context: Context, value: Boolean) {
        prefs(context).edit().putBoolean(KEY_BOOTSTRAPPED, value).apply()
    }

    fun isBackgroundPushEnabled(context: Context): Boolean =
        prefs(context).getBoolean(KEY_BG_PUSH_ENABLED, true)

    fun setBackgroundPushEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEY_BG_PUSH_ENABLED, enabled).apply()
    }

    fun isDockEnabled(context: Context): Boolean =
        prefs(context).getBoolean(KEY_DOCK_ENABLED, true)

    fun setDockEnabled(context: Context, enabled: Boolean) {
        prefs(context).edit().putBoolean(KEY_DOCK_ENABLED, enabled).apply()
    }

    fun webDockPaddingScript(dockEnabled: Boolean): String =
        if (dockEnabled) {
            "b.style.setProperty('padding-bottom','88px','important');"
        } else {
            "b.style.removeProperty('padding-bottom');"
        }

    fun settingsUrl(baseUrl: String, section: String = ""): String {
        val cleanBase = baseUrl.trimEnd('/')
        val cleanSection = section.trim('/')
        return if (cleanSection.isEmpty()) "$cleanBase/#/settings" else "$cleanBase/#/settings/$cleanSection"
    }

    fun hasAskedNotificationPermission(context: Context): Boolean =
        prefs(context).getBoolean(KEY_NOTIF_ASKED, false)

    fun markNotificationPermissionAsked(context: Context) {
        prefs(context).edit().putBoolean(KEY_NOTIF_ASKED, true).apply()
    }

    fun getLastNotifId(context: Context): Long =
        prefs(context).getLong(KEY_LAST_NOTIF_ID, 0L)

    fun setLastNotifId(context: Context, id: Long) {
        if (id > getLastNotifId(context)) {
            prefs(context).edit().putLong(KEY_LAST_NOTIF_ID, id).apply()
        }
    }

    fun getLastChatId(context: Context): Long =
        prefs(context).getLong(KEY_LAST_CHAT_ID, 0L)

    fun setLastChatId(context: Context, id: Long) {
        if (id > getLastChatId(context)) {
            prefs(context).edit().putLong(KEY_LAST_CHAT_ID, id).apply()
        }
    }

    fun resetCursors(context: Context) {
        prefs(context).edit()
            .putBoolean(KEY_BOOTSTRAPPED, false)
            .putLong(KEY_LAST_NOTIF_ID, 0L)
            .putLong(KEY_LAST_CHAT_ID, 0L)
            .apply()
    }

    fun getUnreadCount(context: Context): Int =
        prefs(context).getInt(KEY_UNREAD_COUNT, 0).coerceAtLeast(0)

    fun setUnreadCount(context: Context, count: Int) {
        prefs(context).edit().putInt(KEY_UNREAD_COUNT, count.coerceAtLeast(0)).apply()
    }

    fun updateServerTimeMillis(serverTimeMs: Long) {
        if (serverTimeMs > VALID_SERVER_TIME_FLOOR_MS) {
            serverTimeDiffMs = serverTimeMs - System.currentTimeMillis()
        }
    }

    fun checkAndRecordFrequentRestart(context: Context, nowMs: Long = System.currentTimeMillis()): Boolean {
        val raw = prefs(context).getString(KEY_CRASH_TIMESTAMPS, "").orEmpty()
        val parsed = raw.split(',').mapNotNull { it.trim().toLongOrNull() }
        val updated = evaluateCrashWindow(parsed, nowMs)
        prefs(context).edit().putString(KEY_CRASH_TIMESTAMPS, updated.first.joinToString(",")).apply()
        return updated.second
    }

    fun resetCrashControl(context: Context) {
        prefs(context).edit().remove(KEY_CRASH_TIMESTAMPS).apply()
    }

    fun evaluateCrashWindow(existing: List<Long>, nowMs: Long): Pair<List<Long>, Boolean> {
        val active = existing.filter { nowMs - it in 0L until CRASH_WINDOW_MS }.toMutableList()
        active.add(nowMs)
        while (active.size > CRASH_MAX_RECORDS) active.removeAt(0)
        return active to (active.size >= CRASH_THRESHOLD)
    }

    fun resolveFullUrl(baseUrl: String, rawLink: String?): String {
        val cleanBase = baseUrl.trimEnd('/')
        val link = rawLink.orEmpty().trim()
        return when {
            link.isEmpty() -> "$cleanBase/notifications/"
            link.startsWith("http://", true) || link.startsWith("https://", true) -> link
            link.startsWith("/") -> "$cleanBase$link"
            else -> "$cleanBase/$link"
        }
    }
}
