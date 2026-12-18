package cn.polarbearplan.gitpolar

import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class UpdateCheckerTest {
    private val sha = "a".repeat(64)
    @Test fun selectsHighestValidVersionAndRejectsDowngrade() {
        val releases = listOf(ReleaseInfo(1, "1.0.0", "https://example/a.apk", sha, 1, "", false), ReleaseInfo(3, "1.2.0", "https://example/c.apk", sha, 1, "", false), ReleaseInfo(2, "1.1.0", "https://example/b.apk", "bad", 1, "", false))
        assertEquals(3, UpdateChecker.selectLatest(releases, 1)?.versionCode)
        assertNull(UpdateChecker.selectLatest(releases, 3))
    }

    @Test fun parsesRawGithubApkFileRelativeToManifestAndArrayNotes() {
        val release = UpdateChecker.parse("""
            {"versionCode":2,"versionName":"1.1.0","apkFile":"gitpolar-android-v1.1.0.apk","apkPath":"/api/app/android/download","sha256":"${"b".repeat(64)}","sizeBytes":42,"releaseNotes":["第一项","第二项"]}
        """.trimIndent(), "https://raw.githubusercontent.com/lulunomaro/gitpolar/main/apps/android/releases/latest.json")
        assertEquals("https://raw.githubusercontent.com/lulunomaro/gitpolar/main/apps/android/releases/gitpolar-android-v1.1.0.apk", release.apkUrl)
        assertEquals("• 第一项\n• 第二项", release.releaseNotes)
    }

    @Test fun prefersHigherVersionAndRejectsBadSha() {
        val good = ReleaseInfo(4, "1.3.0", "http://lan/a.apk", "c".repeat(64), 1, "", false)
        val lower = ReleaseInfo(3, "1.2.0", "https://public/b.apk", sha, 1, "", false)
        val bad = ReleaseInfo(8, "2.0.0", "https://public/c.apk", "bad", 1, "", false)
        assertEquals(good, UpdateChecker.selectLatest(listOf(lower, good, bad), 1))
        assertTrue(UpdateChecker.selectLatest(listOf(lower), 3) == null)
    }
}
