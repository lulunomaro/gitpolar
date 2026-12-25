package cn.polarbearplan.gitpolar

import org.junit.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class UrlRouterTest {
    private val publicBase = "https://work.polarbearplan.cn"
    private val lanBase = "http://10.24.4.208:4317"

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

    @Test fun trustsPublicHttpsOriginsAndBlocksHttpDowngrade() {
        assertTrue(UrlRouter.isTrustedOrigin("https://work.polarbearplan.cn", publicBase))
        assertTrue(UrlRouter.isTrustedOrigin("https://work.polarbearplan.cn/login/?returnTo=%2F%23%2Fworkbench", publicBase))
        assertTrue(UrlRouter.isTrustedOrigin("HTTPS://WORK.POLARBEARPLAN.CN/#/settings/app", publicBase))
        assertTrue(UrlRouter.isTrustedOrigin("https://gitpolar.10-24-4-208.sslip.io/serial/", publicBase))
        assertTrue(UrlRouter.isTrustedOrigin("https://gitpolar.10-24-4-208.sslip.io/serial/", lanBase))
        assertTrue(UrlRouter.isTrustedOrigin("https://work.polarbearplan.cn/api/files/[2026]采购单.xlsx", publicBase))

        // Public domains MUST enforce HTTPS even if baseUrl were tampered to http
        assertFalse(UrlRouter.isTrustedOrigin("http://work.polarbearplan.cn", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("http://work.polarbearplan.cn/warehouse/", "http://work.polarbearplan.cn"))
        assertFalse(UrlRouter.isTrustedOrigin("http://gitpolar.10-24-4-208.sslip.io/serial/", lanBase))
    }

    @Test fun trustsLanIpAcrossHttpAndHttps() {
        assertTrue(UrlRouter.isTrustedOrigin("http://10.24.4.208:4317", lanBase))
        assertTrue(UrlRouter.isTrustedOrigin("http://10.24.4.208:4317/login/?returnTo=%2F%23%2Fworkbench", publicBase))
        assertTrue(UrlRouter.isTrustedOrigin("https://10.24.4.208/serial/", lanBase))
        assertTrue(UrlRouter.isTrustedOrigin("https://10.24.4.208:8443/serial/", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("ftp://10.24.4.208/file.bin", lanBase))
    }

    @Test fun rejectsDangerousSchemesAndMalformedUrls() {
        assertFalse(UrlRouter.isTrustedOrigin(null, publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("   ", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("file:///android_asset/index.html", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("file:///data/data/cn.polarbearplan.gitpolar/shared_prefs/gitpolar.xml", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("file://work.polarbearplan.cn/sdcard/payload.html", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("content://cn.polarbearplan.gitpolar.fileprovider/cache/capture.jpg", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("content://work.polarbearplan.cn/open", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("javascript:alert(window.GitpolarAndroid.getInfo())", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("javascript://work.polarbearplan.cn/%0aalert(1)", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("data:text/html,<script>alert(1)</script>", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("about:blank", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("blob:https://work.polarbearplan.cn/550e8400-e29b-41d4-a716-446655440000", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("gitpolar://auth/callback?ticket=abc", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https:work.polarbearplan.cn", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https:/work.polarbearplan.cn", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https:///work.polarbearplan.cn", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin(" https://work.polarbearplan.cn/", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://work.polarbearplan.cn\t.evil.com/", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://work.polarbearplan.cn:99999/", publicBase))
    }

    @Test fun rejectsUserInfoSpoofingAndThirdPartyOrigins() {
        assertFalse(UrlRouter.isTrustedOrigin("https://work.polarbearplan.cn@evil.com/", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://work.polarbearplan.cn:443@evil.com/", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://evil.com@work.polarbearplan.cn/", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://@work.polarbearplan.cn/", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("http://admin:123456@10.24.4.208:4317/", lanBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://work.polarbearplan.cn\\@evil.com/", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://work.polarbearplan.cn.evil.com/", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://evil-work.polarbearplan.cn/", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://sub.work.polarbearplan.cn/", publicBase))

        // Feishu OAuth pages stay in WebView for login but MUST NOT get JS Bridge or Gitpolar Cookies
        assertFalse(UrlRouter.isTrustedOrigin("https://open.feishu.cn/auth", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://feishu.cn/", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://item.jd.com/1.html", publicBase))
        assertFalse(UrlRouter.isTrustedOrigin("https://raw.githubusercontent.com/lulunomaro/gitpolar/main/apps/android/releases/latest.json", publicBase))
    }

    @Test fun validatesCustomBaseUrlSchemeAndPortRules() {
        val customHttpsBase = "https://gitpolar.lab.internal"
        assertTrue(UrlRouter.isTrustedOrigin("https://gitpolar.lab.internal/tasks/", customHttpsBase))
        assertFalse(UrlRouter.isTrustedOrigin("http://gitpolar.lab.internal/tasks/", customHttpsBase))

        val customHttpBase = "http://192.168.31.88:4317"
        assertTrue(UrlRouter.isTrustedOrigin("http://192.168.31.88:4317/warehouse/", customHttpBase))
        assertTrue(UrlRouter.isTrustedOrigin("https://192.168.31.88/serial/", customHttpBase))
        assertFalse(UrlRouter.isTrustedOrigin("http://192.168.31.88:8080/warehouse/", customHttpBase))
        assertFalse(UrlRouter.isTrustedOrigin("http://192.168.31.88/warehouse/", customHttpBase))

        val defaultPortHttpBase = "http://dev.gitpolar.local"
        assertTrue(UrlRouter.isTrustedOrigin("http://dev.gitpolar.local:80/login/", defaultPortHttpBase))
        assertFalse(UrlRouter.isTrustedOrigin("http://other.gitpolar.local/", defaultPortHttpBase))
    }
}
