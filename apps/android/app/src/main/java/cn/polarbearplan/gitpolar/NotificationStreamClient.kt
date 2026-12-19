package cn.polarbearplan.gitpolar

import android.content.Context
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

class NotificationStreamClient(
    private val context: Context,
    private val listener: Listener,
) {
    interface Listener {
        fun onConnected()
        fun onEvent(eventName: String, data: String)
        fun onAuthRevoked()
        fun onDisconnected(reason: String)
    }

    private val running = AtomicBoolean(false)
    private val wakeLock = Object()
    @Volatile private var activeConn: HttpURLConnection? = null
    @Volatile private var thread: Thread? = null
    @Volatile private var reconnectNow = false

    fun start() {
        if (!running.compareAndSet(false, true)) {
            triggerReconnect()
            return
        }
        thread = Thread({ runLoop() }, "gitpolar-sse").apply {
            isDaemon = true
            start()
        }
    }

    fun stop() {
        running.set(false)
        runCatching { activeConn?.disconnect() }
        synchronized(wakeLock) { wakeLock.notifyAll() }
        thread?.interrupt()
        thread = null
    }

    fun triggerReconnect() {
        reconnectNow = true
        runCatching { activeConn?.disconnect() }
        synchronized(wakeLock) { wakeLock.notifyAll() }
    }

    private fun runLoop() {
        var attempt = 0
        val backoffs = longArrayOf(2_000L, 5_000L, 15_000L, 30_000L, 60_000L)
        while (running.get()) {
            reconnectNow = false
            val baseUrl = PushPrefs.getBaseUrl(context).trimEnd('/')
            val cookie = PushPrefs.getCookieHeader(context)
            if (!PushPrefs.isBackgroundPushEnabled(context) || !PushPrefs.isLoggedIn(context) || cookie.isBlank()) {
                listener.onDisconnected("等待登录")
                waitBeforeRetry(15_000L)
                continue
            }
            var conn: HttpURLConnection? = null
            try {
                val url = URL("$baseUrl/api/notifications/stream?client=android-bg")
                conn = (url.openConnection() as HttpURLConnection).apply {
                    connectTimeout = 10_000
                    readTimeout = 70_000
                    requestMethod = "GET"
                    instanceFollowRedirects = false
                    setRequestProperty("Accept", "text/event-stream")
                    setRequestProperty("Cache-Control", "no-cache")
                    setRequestProperty("Cookie", cookie)
                    setRequestProperty("User-Agent", "GitpolarAndroid/${BuildConfig.VERSION_NAME}")
                }
                activeConn = conn
                val code = conn.responseCode
                if (code == 401 || code == 403) {
                    listener.onAuthRevoked()
                    running.set(false)
                    return
                }
                if (code !in 200..299) {
                    throw IllegalStateException("HTTP $code")
                }
                attempt = 0
                listener.onConnected()
                BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                    parseSseStream(reader) { event, data ->
                        if (running.get()) listener.onEvent(event, data)
                    }
                }
                if (running.get()) listener.onDisconnected("连接已断开")
            } catch (err: Exception) {
                if (!running.get()) return
                listener.onDisconnected(err.message?.take(48) ?: "连接异常")
            } finally {
                runCatching { conn?.disconnect() }
                if (activeConn === conn) activeConn = null
            }
            if (!running.get()) return
            if (!reconnectNow) {
                val delayMs = backoffs[attempt.coerceAtMost(backoffs.lastIndex)]
                attempt += 1
                waitBeforeRetry(delayMs)
            }
        }
    }

    private fun waitBeforeRetry(ms: Long) {
        synchronized(wakeLock) {
            if (running.get() && !reconnectNow) {
                runCatching { wakeLock.wait(ms) }
            }
        }
    }

    companion object {
        fun parseSseStream(reader: BufferedReader, onEvent: (eventName: String, data: String) -> Unit) {
            var eventName = "message"
            val dataLines = StringBuilder()
            while (true) {
                val line = reader.readLine() ?: break
                when {
                    line.isEmpty() -> {
                        if (dataLines.isNotEmpty()) {
                            onEvent(eventName, dataLines.toString())
                        }
                        eventName = "message"
                        dataLines.setLength(0)
                    }
                    line.startsWith(":") -> {
                        // SSE keepalive comment
                    }
                    line.startsWith("event:") -> {
                        eventName = line.substring(6).trim().ifEmpty { "message" }
                    }
                    line.startsWith("data:") -> {
                        if (dataLines.isNotEmpty()) dataLines.append('\n')
                        dataLines.append(line.substring(5).trimStart())
                    }
                }
            }
        }
    }
}
