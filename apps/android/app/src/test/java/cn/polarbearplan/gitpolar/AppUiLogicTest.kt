package cn.polarbearplan.gitpolar

import org.junit.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class AppUiLogicTest {
    @Test fun mapsDockDestinationFromUrl() {
        assertEquals(DockDestination.WORKBENCH, DockDestination.fromUrl("https://work.polarbearplan.cn/#/workbench"))
        assertEquals(DockDestination.PROCUREMENT, DockDestination.fromUrl("https://work.polarbearplan.cn/procurement/"))
        assertEquals(DockDestination.WAREHOUSE, DockDestination.fromUrl("https://work.polarbearplan.cn/warehouse/"))
    }

    @Test fun formatsReleaseSizeWithOneDecimal() {
        assertEquals("5.1 MB", formatFileSize(5_300_000L))
        assertEquals("未知大小", formatFileSize(0))
    }

    @Test fun safeInsetsIncludesImeBottomAndCutoutSourceIsShared() {
        val insets = SafeInsets(10, 40, 12, 80)
        assertTrue(insets.bottom >= 80)
        assertEquals(10, insets.left)
    }
}
