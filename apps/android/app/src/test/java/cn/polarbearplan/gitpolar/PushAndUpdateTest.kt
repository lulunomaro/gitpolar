package cn.polarbearplan.gitpolar

import org.junit.Test
import java.io.BufferedReader
import java.io.StringReader
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class PushAndUpdateTest {
    @Test fun parsesSseStreamEventsAndSkipsKeepaliveComments() {
        val raw = """
            : keepalive

            event: connected
            data: {"userId":1,"serverTimeMs":1700000001000}

            event: notification
            data: {"category":"task"}

            event: chat
            data: line1
            data: line2

        """.trimIndent() + "\n"
        val received = mutableListOf<Pair<String, String>>()
        NotificationStreamClient.parseSseStream(BufferedReader(StringReader(raw))) { event, data ->
            received.add(event to data)
        }
        assertEquals(3, received.size)
        assertEquals("connected", received[0].first)
        assertEquals("notification", received[1].first)
        assertEquals("chat" to "line1\nline2", received[2])
    }

    @Test fun resolvesRelativeAndAbsoluteNotificationLinks() {
        assertEquals("https://work.polarbearplan.cn/notifications/", PushPrefs.resolveFullUrl("https://work.polarbearplan.cn/", ""))
        assertEquals("https://work.polarbearplan.cn/issues/#12", PushPrefs.resolveFullUrl("https://work.polarbearplan.cn/", "/issues/#12"))
        assertEquals("http://10.24.4.208:4317/tasks/", PushPrefs.resolveFullUrl("http://10.24.4.208:4317", "tasks/"))
        assertEquals("https://other.example/x", PushPrefs.resolveFullUrl("https://work.polarbearplan.cn", "https://other.example/x"))
    }

    @Test fun crashCircuitOpensAfterFiveRestartsWithinWindow() {
        val now = 100_000L
        val r1 = PushPrefs.evaluateCrashWindow(listOf(now - 5_000, now - 4_000, now - 3_000), now)
        assertFalse(r1.second)
        val r2 = PushPrefs.evaluateCrashWindow(r1.first, now + 100)
        assertTrue(r2.second)
        val r3 = PushPrefs.evaluateCrashWindow(r2.first, now + 40_000)
        assertFalse(r3.second)
    }

    @Test fun validatesApkShaHeaderAndAllowedHosts() {
        val sha = "a".repeat(64)
        assertTrue(UpdateChecker.isShaHeaderConsistent(sha, sha.uppercase()))
        assertTrue(UpdateChecker.isShaHeaderConsistent(sha, null))
        assertFalse(UpdateChecker.isShaHeaderConsistent(sha, "b".repeat(64)))
        assertTrue(UpdateManager.isAllowedApkHost("https://work.polarbearplan.cn/api/app/android/download", "https://work.polarbearplan.cn"))
        assertTrue(UpdateManager.isAllowedApkHost("https://raw.githubusercontent.com/a/b.apk", "https://work.polarbearplan.cn"))
        assertFalse(UpdateManager.isAllowedApkHost("https://evil.example/a.apk", "https://work.polarbearplan.cn"))
    }

    @Test fun normalizesApkFilenameSafely() {
        assertEquals("gitpolar-android-v1.0.3.apk", ApkUpdateProvider.normalizeApkName("1.0.3"))
        assertEquals("gitpolar-android-v1.0.3.apk", ApkUpdateProvider.normalizeApkName("gitpolar-android-v1.0.3.apk"))
        assertEquals("gitpolar-android-v1.0.3_bad.apk", ApkUpdateProvider.normalizeApkName("../1.0.3/bad"))
    }

    @Test fun buildsDockPaddingScriptAndSettingsRoutes() {
        assertTrue(PushPrefs.webDockPaddingScript(true).contains("setProperty('padding-bottom','88px','important')"))
        assertTrue(PushPrefs.webDockPaddingScript(false).contains("removeProperty('padding-bottom')"))
        assertEquals("https://work.polarbearplan.cn/#/settings", PushPrefs.settingsUrl("https://work.polarbearplan.cn/"))
        assertEquals("http://10.24.4.208:4317/#/settings/app", PushPrefs.settingsUrl("http://10.24.4.208:4317", "app"))
    }
}
