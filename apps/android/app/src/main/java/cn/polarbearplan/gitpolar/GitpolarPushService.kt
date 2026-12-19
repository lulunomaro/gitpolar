package cn.polarbearplan.gitpolar

import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.BitmapFactory
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.ArrayDeque

class GitpolarPushService : Service() {
    private var streamClient: NotificationStreamClient? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onCreate() {
        super.onCreate()
        serviceRunning = true
        streamConnected = false
        lastStatusText = "正在建立实时通知连接…"
        ensureChannels(this)
        PushKeepAliveJobService.schedulePeriodic(this)
        promoteForeground("正在连接 Gitpolar 实时通知…")
        registerNetworkWatcher()
        streamClient = NotificationStreamClient(this, object : NotificationStreamClient.Listener {
            override fun onConnected() {
                streamConnected = true
                PushPrefs.resetCrashControl(this@GitpolarPushService)
                lastStatusText = "实时通知连接在线"
                updateForegroundText("实时通知通道在线")
                Thread({ pollChangesOnce(this@GitpolarPushService) }, "gitpolar-catchup").apply {
                    isDaemon = true
                    start()
                }
            }

            override fun onEvent(eventName: String, data: String) {
                runCatching {
                    val json = JSONObject(data)
                    val serverTimeMs = json.optLong("serverTimeMs", 0L)
                    if (serverTimeMs > 0L) PushPrefs.updateServerTimeMillis(serverTimeMs)
                }
                if (eventName == "notification" || eventName == "chat" || eventName == "summary") {
                    Thread({ pollChangesOnce(this@GitpolarPushService) }, "gitpolar-event-sync").apply {
                        isDaemon = true
                        start()
                    }
                }
            }

            override fun onAuthRevoked() {
                streamConnected = false
                lastStatusText = "登录状态已失效，请重新登录"
                PushPrefs.clearSession(this@GitpolarPushService)
                PushKeepAliveJobService.cancelAll(this@GitpolarPushService)
                LauncherBadgeHelper.applyLauncherBadge(this@GitpolarPushService, 0)
                stopSelf()
            }

            override fun onDisconnected(reason: String) {
                streamConnected = false
                lastStatusText = "自动重连中：$reason"
                updateForegroundText("网络波动，自动重连中…")
            }
        }).also { it.start() }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_CLEAR_UNREAD) {
            clearUnreadNotifications(this)
            return START_STICKY
        }
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (PushPrefs.checkAndRecordFrequentRestart(this)) {
            streamConnected = false
            lastStatusText = "频繁重启已熔断（稍后自动恢复）"
            updateForegroundText("后台推送已暂时休眠，稍后恢复")
            PushKeepAliveJobService.scheduleFastRecovery(this, 30_000L)
            stopSelf()
            return START_NOT_STICKY
        }
        if (!PushPrefs.isBackgroundPushEnabled(this) || !PushPrefs.isLoggedIn(this) || PushPrefs.getCookieHeader(this).isBlank()) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (!streamConnected) streamClient?.triggerReconnect()
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        scheduleSelfHealingWakeup(this)
        super.onTaskRemoved(rootIntent)
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        scheduleSelfHealingWakeup(this)
        stopSelf()
    }

    override fun onDestroy() {
        val shouldRecover = PushPrefs.isBackgroundPushEnabled(this)
            && PushPrefs.isLoggedIn(this)
            && PushPrefs.getCookieHeader(this).isNotBlank()
        serviceRunning = false
        streamConnected = false
        lastStatusText = if (shouldRecover) "系统守护待机中" else "已停止"
        unregisterNetworkWatcher()
        streamClient?.stop()
        streamClient = null
        if (shouldRecover) scheduleSelfHealingWakeup(this)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun registerNetworkWatcher() {
        runCatching {
            val cm = getSystemService(ConnectivityManager::class.java) ?: return
            val callback = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    streamClient?.triggerReconnect()
                }
            }
            networkCallback = callback
            cm.registerDefaultNetworkCallback(callback)
        }
    }

    private fun unregisterNetworkWatcher() {
        val cb = networkCallback ?: return
        runCatching {
            getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb)
        }
        networkCallback = null
    }

    private fun buildForegroundNotification(text: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(this, 0, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        return NotificationCompat.Builder(this, CHANNEL_SERVICE)
            .setSmallIcon(R.drawable.ic_notify)
            .setContentTitle("Gitpolar 实时通知")
            .setContentText(text)
            .setOngoing(true)
            .setLocalOnly(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(pi)
            .build()
    }

    private fun promoteForeground(text: String) {
        val notification = buildForegroundNotification(text)
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(FG_NOTIFY_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(FG_NOTIFY_ID, notification)
        }
    }

    private fun updateForegroundText(text: String) {
        runCatching {
            getSystemService(NotificationManager::class.java)?.notify(FG_NOTIFY_ID, buildForegroundNotification(text))
        }
    }

    companion object {
        const val CHANNEL_SERVICE = "gitpolar_bg_keepalive"
        const val CHANNEL_MESSAGE = "gitpolar_notify_v1"
        const val ACTION_CLEAR_UNREAD = "cn.polarbearplan.gitpolar.ACTION_CLEAR_UNREAD"
        const val ACTION_UNREAD_COUNT_CHANGED = "cn.polarbearplan.gitpolar.ACTION_UNREAD_COUNT_CHANGED"
        const val EXTRA_UNREAD_COUNT = "unreadCount"
        const val ACTION_STOP = "cn.polarbearplan.gitpolar.ACTION_STOP"
        private const val FG_NOTIFY_ID = 2001
        private const val CHILD_BASE_ID = 2200
        private const val CHILD_RING_SIZE = 24
        private const val MAX_DEDUPE_IDS = 64
        private const val GROUP_KEY = "cn.polarbearplan.gitpolar.NOTIFICATIONS"

        @Volatile var serviceRunning: Boolean = false
        @Volatile var streamConnected: Boolean = false
        @Volatile var lastStatusText: String = "未启动"

        private val lock = Any()
        private val seenNotifIds = ArrayDeque<Long>()
        private val seenChatIds = ArrayDeque<Long>()
        private var nextChildSlot = 0
        private val pollLock = Any()

        fun ensureChannels(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java) ?: return
            val serviceChannel = NotificationChannel(
                CHANNEL_SERVICE,
                "Gitpolar 实时连接保活",
                NotificationManager.IMPORTANCE_MIN,
            ).apply {
                description = "维持工作台后台实时通知通道（静默不打扰、不占角标）"
                setShowBadge(false)
            }
            val msgChannel = NotificationChannel(
                CHANNEL_MESSAGE,
                "Gitpolar 通知与消息",
                NotificationManager.IMPORTANCE_HIGH,
            ).apply {
                description = "任务、仓库、Issue、采购审批与群聊私信提醒（支持横幅、角标与震动）"
                setShowBadge(true)
                enableVibration(true)
                vibrationPattern = longArrayOf(0L, 180L, 100L, 180L)
                enableLights(true)
                lightColor = 0xFF0969DA.toInt()
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            nm.createNotificationChannel(serviceChannel)
            nm.createNotificationChannel(msgChannel)
        }

        fun startIfAllowed(context: Context) {
            val appCtx = context.applicationContext
            if (!PushPrefs.isBackgroundPushEnabled(appCtx) || !PushPrefs.isLoggedIn(appCtx) || PushPrefs.getCookieHeader(appCtx).isBlank()) {
                PushKeepAliveJobService.cancelAll(appCtx)
                return
            }
            ensureChannels(appCtx)
            PushKeepAliveJobService.schedulePeriodic(appCtx)
            val intent = Intent(appCtx, GitpolarPushService::class.java)
            runCatching {
                ContextCompat.startForegroundService(appCtx, intent)
            }.onFailure {
                lastStatusText = "后台守护待机（由系统任务保活）"
                PushKeepAliveJobService.scheduleFastRecovery(appCtx, 5_000L)
            }
        }

        fun stop(context: Context) {
            val appCtx = context.applicationContext
            PushKeepAliveJobService.cancelAll(appCtx)
            runCatching { appCtx.stopService(Intent(appCtx, GitpolarPushService::class.java)) }
            serviceRunning = false
            streamConnected = false
            lastStatusText = "已停止"
        }

        fun clearUnreadNotifications(context: Context) {
            val appCtx = context.applicationContext
            val nm = NotificationManagerCompat.from(appCtx)
            for (i in 0 until CHILD_RING_SIZE) {
                nm.cancel(CHILD_BASE_ID + i)
            }
            LauncherBadgeHelper.applyLauncherBadge(appCtx, 0)
            broadcastUnreadCount(appCtx, PushPrefs.getUnreadCount(appCtx))
        }

        private fun broadcastUnreadCount(context: Context, count: Int) {
            context.sendBroadcast(
                Intent(ACTION_UNREAD_COUNT_CHANGED)
                    .setPackage(context.packageName)
                    .putExtra(EXTRA_UNREAD_COUNT, count.coerceAtLeast(0))
            )
        }

        fun scheduleSelfHealingWakeup(context: Context) {
            val appCtx = context.applicationContext
            if (!PushPrefs.isBackgroundPushEnabled(appCtx) || !PushPrefs.isLoggedIn(appCtx) || PushPrefs.getCookieHeader(appCtx).isBlank()) {
                return
            }
            PushKeepAliveJobService.schedulePeriodic(appCtx)
            PushKeepAliveJobService.scheduleFastRecovery(appCtx, 3_000L)
            runCatching {
                val alarm = appCtx.getSystemService(AlarmManager::class.java) ?: return
                val intent = Intent(appCtx, PushBootReceiver::class.java).apply { action = PushBootReceiver.ACTION_KEEPALIVE_PULSE }
                val pi = PendingIntent.getBroadcast(appCtx, 2100, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
                alarm.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + 3_000L, pi)
            }
        }

        fun scheduleTestNotification(context: Context, delayMs: Long = 3_000L) {
            val appCtx = context.applicationContext
            ensureChannels(appCtx)
            Thread({
                if (delayMs > 0L) runCatching { Thread.sleep(delayMs) }
                postAlertNotification(
                    context = appCtx,
                    title = "Gitpolar 测试通知",
                    body = "通知通道、状态栏横幅与桌面角标已就绪（点此打开通知中心）。",
                    linkUrl = PushPrefs.resolveFullUrl(PushPrefs.getBaseUrl(appCtx), "/notifications/"),
                    badgeCount = PushPrefs.getUnreadCount(appCtx).coerceAtLeast(1),
                )
            }, "gitpolar-test-notify").apply {
                isDaemon = true
                start()
            }
        }

        fun getDiagnosticSummary(context: Context): String {
            val nm = context.getSystemService(NotificationManager::class.java)
            val enabled = nm?.areNotificationsEnabled() == true
            val channel = nm?.getNotificationChannel(CHANNEL_MESSAGE)
            val suffix = when {
                channel != null && channel.importance == NotificationManager.IMPORTANCE_NONE -> "（通知渠道已关闭）"
                channel != null && !channel.canShowBadge() -> "（桌面角标开关未开）"
                else -> ""
            }
            return when {
                !enabled -> "系统通知权限未开启$suffix"
                !PushPrefs.isBackgroundPushEnabled(context) -> "后台实时通知已关闭"
                streamConnected -> "实时通知通道在线$suffix"
                else -> "$lastStatusText$suffix"
            }
        }

        fun pollChangesOnce(context: Context) {
            val appCtx = context.applicationContext
            val cookie = PushPrefs.getCookieHeader(appCtx)
            if (!PushPrefs.isLoggedIn(appCtx) || cookie.isBlank()) return
            synchronized(pollLock) {
                val baseUrl = PushPrefs.getBaseUrl(appCtx).trimEnd('/')
                val sinceNotifId = PushPrefs.getLastNotifId(appCtx)
                val sinceChatId = PushPrefs.getLastChatId(appCtx)
                val query = if (!PushPrefs.isBootstrapped(appCtx)) {
                    "bootstrap=1"
                } else {
                    "sinceNotifId=$sinceNotifId&sinceChatId=$sinceChatId"
                }
                var conn: HttpURLConnection? = null
                try {
                    conn = (URL("$baseUrl/api/notifications/changes?$query").openConnection() as HttpURLConnection).apply {
                        connectTimeout = 8_000
                        readTimeout = 10_000
                        requestMethod = "GET"
                        instanceFollowRedirects = false
                        setRequestProperty("Cookie", cookie)
                        setRequestProperty("User-Agent", "GitpolarAndroid/${BuildConfig.VERSION_NAME}")
                    }
                    val code = conn.responseCode
                    if (code == 401 || code == 403) {
                        PushPrefs.clearSession(appCtx)
                        PushKeepAliveJobService.cancelAll(appCtx)
                        LauncherBadgeHelper.applyLauncherBadge(appCtx, 0)
                        return
                    }
                    if (code !in 200..299) return
                    val body = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                    val json = JSONObject(body)
                    val serverTimeMs = json.optLong("serverTimeMs", 0L)
                    if (serverTimeMs > 0L) PushPrefs.updateServerTimeMillis(serverTimeMs)
                    val totalUnread = json.optInt("totalUnread", 0)
                    PushPrefs.setUnreadCount(appCtx, totalUnread)
                    LauncherBadgeHelper.applyLauncherBadge(appCtx, totalUnread)
                    broadcastUnreadCount(appCtx, totalUnread)
                    val latestNotifId = json.optLong("latestNotifId", 0L)
                    val latestChatId = json.optLong("latestChatId", 0L)
                    val isBootstrap = json.optBoolean("bootstrap", false)
                    if (isBootstrap) {
                        if (latestNotifId > 0L) PushPrefs.setLastNotifId(appCtx, latestNotifId)
                        if (latestChatId > 0L) PushPrefs.setLastChatId(appCtx, latestChatId)
                        PushPrefs.setBootstrapped(appCtx, true)
                        return
                    }
                    val notifs = json.optJSONArray("notifications")
                    if (notifs != null && PushPrefs.isBackgroundPushEnabled(appCtx)) {
                        for (i in 0 until notifs.length()) {
                            val item = notifs.optJSONObject(i) ?: continue
                            val id = item.optLong("id", 0L)
                            if (id <= 0L || !markSeen(seenNotifIds, id)) continue
                            PushPrefs.setLastNotifId(appCtx, id)
                            if (!PushPrefs.isAppInForeground) {
                                postAlertNotification(
                                    context = appCtx,
                                    title = item.optString("title", "新通知"),
                                    body = item.optString("body", "").ifBlank { item.optString("actorName", "查看详情") },
                                    linkUrl = PushPrefs.resolveFullUrl(baseUrl, item.optString("linkUrl", "/notifications/")),
                                    badgeCount = totalUnread.coerceAtLeast(1),
                                )
                            }
                        }
                    }
                    val msgs = json.optJSONArray("messages")
                    if (msgs != null && PushPrefs.isBackgroundPushEnabled(appCtx)) {
                        for (i in 0 until msgs.length()) {
                            val item = msgs.optJSONObject(i) ?: continue
                            val id = item.optLong("id", 0L)
                            if (id <= 0L || !markSeen(seenChatIds, id)) continue
                            PushPrefs.setLastChatId(appCtx, id)
                            if (!PushPrefs.isAppInForeground) {
                                postAlertNotification(
                                    context = appCtx,
                                    title = item.optString("title", "新消息"),
                                    body = item.optString("body", "发来了一条新消息"),
                                    linkUrl = PushPrefs.resolveFullUrl(baseUrl, item.optString("linkUrl", "/notifications/")),
                                    badgeCount = totalUnread.coerceAtLeast(1),
                                )
                            }
                        }
                    }
                    if (latestNotifId > 0L) PushPrefs.setLastNotifId(appCtx, latestNotifId)
                    if (latestChatId > 0L) PushPrefs.setLastChatId(appCtx, latestChatId)
                } catch (_: Exception) {
                } finally {
                    runCatching { conn?.disconnect() }
                }
            }
        }

        private fun markSeen(deque: ArrayDeque<Long>, id: Long): Boolean = synchronized(lock) {
            if (deque.contains(id)) return@synchronized false
            deque.addLast(id)
            while (deque.size > MAX_DEDUPE_IDS) deque.removeFirst()
            true
        }

        fun postAlertNotification(
            context: Context,
            title: String,
            body: String,
            linkUrl: String,
            badgeCount: Int,
        ) {
            val appCtx = context.applicationContext
            val pm = appCtx.getSystemService(PowerManager::class.java)
            val wl = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "gitpolar:notify")
            try {
                wl?.acquire(5_000L)
                ensureChannels(appCtx)
                val mgr = NotificationManagerCompat.from(appCtx)
                if (!mgr.areNotificationsEnabled()) return
                val notifyId = synchronized(lock) {
                    val slot = nextChildSlot
                    nextChildSlot = (nextChildSlot + 1) % CHILD_RING_SIZE
                    CHILD_BASE_ID + slot
                }
                val openIntent = Intent(appCtx, MainActivity::class.java).apply {
                    action = Intent.ACTION_VIEW
                    putExtra(MainActivity.EXTRA_OPEN_URL, linkUrl)
                    flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                }
                val openPi = PendingIntent.getActivity(
                    appCtx,
                    notifyId,
                    openIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                val clearIntent = Intent(appCtx, GitpolarPushService::class.java).apply { action = ACTION_CLEAR_UNREAD }
                val clearPi = PendingIntent.getService(
                    appCtx,
                    2099,
                    clearIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                val largeIcon = runCatching { BitmapFactory.decodeResource(appCtx.resources, R.drawable.gitpolar_logo) }.getOrNull()
                val safeCount = badgeCount.coerceAtLeast(1)
                val builder = NotificationCompat.Builder(appCtx, CHANNEL_MESSAGE)
                    .setSmallIcon(R.drawable.ic_notify)
                    .setColor(0xFF0969DA.toInt())
                    .setContentTitle(title)
                    .setContentText(body)
                    .setStyle(NotificationCompat.BigTextStyle().setBigContentTitle(title).bigText(body))
                    .setGroup(GROUP_KEY)
                    .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setDefaults(NotificationCompat.DEFAULT_ALL)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .setAutoCancel(true)
                    .setShowWhen(true)
                    .setWhen(System.currentTimeMillis())
                    .setNumber(safeCount)
                    .setContentIntent(openPi)
                    .setDeleteIntent(clearPi)
                if (largeIcon != null) builder.setLargeIcon(largeIcon)
                if (safeCount > 1) builder.setSubText("${safeCount} 条未读")
                val notification = builder.build()
                LauncherBadgeHelper.applyNotificationMiuiBadge(notification, safeCount)
                try {
                    mgr.notify(notifyId, notification)
                } catch (_: SecurityException) {
                }
                LauncherBadgeHelper.applyLauncherBadge(appCtx, safeCount)
            } finally {
                if (wl?.isHeld == true) runCatching { wl.release() }
            }
        }
    }
}
