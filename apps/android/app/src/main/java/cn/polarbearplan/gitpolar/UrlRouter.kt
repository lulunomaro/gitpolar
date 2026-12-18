package cn.polarbearplan.gitpolar

import android.content.Intent
import android.net.Uri

object UrlRouter {
    fun shouldStayInApp(uri: Uri, currentHost: String): Boolean {
        return shouldStayInApp(uri.toString(), currentHost)
    }
    fun shouldStayInApp(url: String, currentHost: String): Boolean {
        val host = runCatching { java.net.URI(url).host }.getOrNull().orEmpty().lowercase()
        return host == currentHost.lowercase() || host == "work.polarbearplan.cn" || host == "10.24.4.208" || host == "gitpolar.10-24-4-208.sslip.io" || host.endsWith(".feishu.cn") || host.endsWith(".larksuite.com") || host.endsWith(".larkoffice.com") || host.endsWith(".feishu-boe.cn")
    }
    fun externalIntent(uri: Uri): Intent = Intent(Intent.ACTION_VIEW, uri)
}
