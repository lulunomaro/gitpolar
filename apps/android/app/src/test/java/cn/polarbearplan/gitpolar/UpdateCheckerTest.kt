package cn.polarbearplan.gitpolar

import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class UpdateCheckerTest {
    private val sha = "a".repeat(64)
    @Test fun selectsHighestValidVersionAndRejectsDowngrade() {
        val releases = listOf(ReleaseInfo(1, "1.0.0", "https://example/a.apk", sha, 1, "", false), ReleaseInfo(3, "1.2.0", "https://example/c.apk", sha, 1, "", false), ReleaseInfo(2, "1.1.0", "https://example/b.apk", "bad", 1, "", false))
        assertEquals(3, UpdateChecker.selectLatest(releases, 1)?.versionCode)
        assertNull(UpdateChecker.selectLatest(releases, 3))
    }
}
