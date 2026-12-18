package cn.polarbearplan.gitpolar

import org.junit.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class UrlRouterTest {
    @Test fun keepsGitpolarAndFeishuInsideWebView() {
        assertTrue(UrlRouter.shouldStayInApp("https://work.polarbearplan.cn/warehouse/", "work.polarbearplan.cn"))
        assertTrue(UrlRouter.shouldStayInApp("https://open.feishu.cn/auth", "work.polarbearplan.cn"))
        assertFalse(UrlRouter.shouldStayInApp("https://item.jd.com/1.html", "work.polarbearplan.cn"))
    }
}
