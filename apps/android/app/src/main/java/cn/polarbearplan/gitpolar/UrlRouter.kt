package cn.polarbearplan.gitpolar

import android.content.Intent
import android.net.Uri

object UrlRouter {
    data class AppAuthCallback(val ticket: String?, val error: String?)

    fun isFeishuAuthStart(uri: Uri, currentHost: String): Boolean {
        return uri.scheme in listOf("http", "https") &&
            uri.host?.equals(currentHost, ignoreCase = true) == true &&
            uri.path == "/auth/feishu" && uri.getQueryParameter("link") != "1"
    }

    fun isFeishuAuthStart(url: String, currentHost: String): Boolean {
        val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return false
        return uri.scheme.lowercase() in listOf("http", "https") &&
            uri.host.equals(currentHost, ignoreCase = true) &&
            uri.path == "/auth/feishu" && queryParameter(uri, "link") != "1"
    }

    fun parseAppAuthCallback(uri: Uri): AppAuthCallback? {
        if (uri.scheme != "gitpolar" || uri.host?.equals("auth", ignoreCase = true) != true || uri.path != "/callback") return null
        return AppAuthCallback(uri.getQueryParameter("ticket"), uri.getQueryParameter("error"))
    }

    fun parseAppAuthCallback(url: String): AppAuthCallback? {
        val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return null
        if (!uri.scheme.equals("gitpolar", ignoreCase = true) || !uri.host.equals("auth", ignoreCase = true) || uri.path != "/callback") return null
        return AppAuthCallback(queryParameter(uri, "ticket"), queryParameter(uri, "error"))
    }

    private fun queryParameter(uri: java.net.URI, name: String): String? {
        return uri.rawQuery.orEmpty().split('&').asSequence().map { it.split('=', limit = 2) }
            .firstOrNull { it.firstOrNull() == name }?.getOrNull(1)?.let { java.net.URLDecoder.decode(it, Charsets.UTF_8.name()) }
    }

    fun shouldStayInApp(uri: Uri, currentHost: String): Boolean {
        return shouldStayInApp(uri.toString(), currentHost)
    }
    fun shouldStayInApp(url: String, currentHost: String): Boolean {
        val host = runCatching { java.net.URI(url).host }.getOrNull().orEmpty().lowercase()
        return host == currentHost.lowercase() || host == "work.polarbearplan.cn" || host == "10.24.4.208" || host == "gitpolar.10-24-4-208.sslip.io" || host == "feishu.cn" || host.endsWith(".feishu.cn") || host == "larksuite.com" || host.endsWith(".larksuite.com") || host == "larkoffice.com" || host.endsWith(".larkoffice.com") || host.endsWith(".feishu-boe.cn")
    }
    fun externalIntent(uri: Uri): Intent = Intent(Intent.ACTION_VIEW, uri)
}
