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

    @Test fun recognizesAndroidFeishuAuthStart() {
        assertTrue(UrlRouter.isFeishuAuthStart("https://work.polarbearplan.cn/auth/feishu?returnTo=%2F%23%2Fworkbench", "work.polarbearplan.cn"))
        assertFalse(UrlRouter.isFeishuAuthStart("https://work.polarbearplan.cn/auth/feishu?link=1", "work.polarbearplan.cn"))
    }

    @Test fun parsesAppAuthCallback() {
        val callback = UrlRouter.parseAppAuthCallback("gitpolar://auth/callback?ticket=abc")
        assertTrue(callback?.ticket == "abc")
        assertTrue(UrlRouter.parseAppAuthCallback("https://work.polarbearplan.cn/auth/callback?ticket=abc") == null)
    }

    @Test fun acceptsNakedFeishuDomains() {
        assertTrue(UrlRouter.shouldStayInApp("https://feishu.cn/", "work.polarbearplan.cn"))
        assertTrue(UrlRouter.shouldStayInApp("https://larksuite.com/", "work.polarbearplan.cn"))
        assertTrue(UrlRouter.shouldStayInApp("https://larkoffice.com/", "work.polarbearplan.cn"))
    }
}
