package cn.polarbearplan.gitpolar

import android.content.Intent
import android.net.Uri
import java.util.Locale

object UrlRouter {
    private val PUBLIC_HTTPS_HOSTS = setOf(
        "work.polarbearplan.cn",
        "gitpolar.10-24-4-208.sslip.io",
    )
    private val LAN_DUAL_SCHEME_HOSTS = setOf(
        "10.24.4.208",
    )

    data class AppAuthCallback(val ticket: String?, val error: String?)

    private data class ParsedHttpOrigin(
        val scheme: String,
        val host: String,
        val port: Int,
    ) {
        val effectivePort: Int
            get() = if (port != -1) port else if (scheme == "https") 443 else 80
    }

    private fun parseHttpOrigin(rawUrl: String?): ParsedHttpOrigin? {
        if (rawUrl.isNullOrBlank() || rawUrl != rawUrl.trim()) return null
        if (rawUrl.any { it <= '\u001F' || it == '\u007F' }) return null
        val schemeEnd = rawUrl.indexOf("://")
        if (schemeEnd <= 0) return null
        val schemePrefix = rawUrl.substring(0, schemeEnd).lowercase(Locale.ROOT)
        if (schemePrefix != "http" && schemePrefix != "https") return null
        val authorityStart = schemeEnd + 3
        if (authorityStart >= rawUrl.length) return null
        var authorityEnd = rawUrl.length
        for (i in authorityStart until rawUrl.length) {
            when (rawUrl[i]) {
                '/', '?', '#' -> {
                    authorityEnd = i
                    break
                }
                '\\' -> return null
            }
        }
        val rawAuthority = rawUrl.substring(authorityStart, authorityEnd)
        if (rawAuthority.isBlank() || '@' in rawAuthority) return null
        val originUri = runCatching { java.net.URI("$schemePrefix://$rawAuthority") }.getOrNull() ?: return null
        if (originUri.isOpaque || originUri.rawUserInfo != null || originUri.userInfo != null) return null
        if (originUri.port != -1 && originUri.port !in 1..65535) return null
        val scheme = originUri.scheme?.lowercase(Locale.ROOT) ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = originUri.host?.lowercase(Locale.ROOT)?.takeIf { it.isNotBlank() } ?: return null
        return ParsedHttpOrigin(scheme = scheme, host = host, port = originUri.port)
    }

    /**
     * 统一判定目标 URL 是否属于可访问 GitpolarAndroid 桥接、注入样式及携带会话 Cookie 的受信任来源。
     * 纯 JVM `java.net.URI` 实现，不依赖 Android SDK `android.net.Uri`，便于本地 JUnit 单测完整覆盖。
     */
    fun isTrustedOrigin(url: String?, baseUrl: String): Boolean {
        val target = parseHttpOrigin(url) ?: return false
        if (target.host in PUBLIC_HTTPS_HOSTS) {
            return target.scheme == "https"
        }
        if (target.host in LAN_DUAL_SCHEME_HOSTS) {
            return true
        }
        val base = parseHttpOrigin(baseUrl.trim()) ?: return false
        if (target.host != base.host) return false
        return target.scheme == "https" ||
            (target.scheme == "http" && base.scheme == "http" && target.effectivePort == base.effectivePort)
    }

    fun isFeishuAuthStart(uri: Uri, currentHost: String): Boolean {
        return uri.scheme in listOf("http", "https") &&
            uri.host?.equals(currentHost, ignoreCase = true) == true &&
            uri.path == "/auth/feishu" && uri.getQueryParameter("link") != "1"
    }

    fun isFeishuAuthStart(url: String, currentHost: String): Boolean {
        val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return false
        return uri.scheme?.lowercase(Locale.ROOT) in listOf("http", "https") &&
            uri.host?.equals(currentHost, ignoreCase = true) == true &&
            uri.path == "/auth/feishu" && queryParameter(uri, "link") != "1"
    }

    fun parseAppAuthCallback(uri: Uri): AppAuthCallback? {
        if (uri.scheme != "gitpolar" || uri.host?.equals("auth", ignoreCase = true) != true || uri.path != "/callback") return null
        return AppAuthCallback(uri.getQueryParameter("ticket"), uri.getQueryParameter("error"))
    }

    fun parseAppAuthCallback(url: String): AppAuthCallback? {
        val uri = runCatching { java.net.URI(url) }.getOrNull() ?: return null
        if (uri.scheme?.equals("gitpolar", ignoreCase = true) != true || uri.host?.equals("auth", ignoreCase = true) != true || uri.path != "/callback") return null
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
        val host = runCatching { java.net.URI(url).host }.getOrNull().orEmpty().lowercase(Locale.ROOT)
        return host == currentHost.lowercase(Locale.ROOT) || host == "work.polarbearplan.cn" || host == "10.24.4.208" || host == "gitpolar.10-24-4-208.sslip.io" || host == "feishu.cn" || host.endsWith(".feishu.cn") || host == "larksuite.com" || host.endsWith(".larksuite.com") || host == "larkoffice.com" || host.endsWith(".larkoffice.com") || host.endsWith(".feishu-boe.cn")
    }
    fun externalIntent(uri: Uri): Intent = Intent(Intent.ACTION_VIEW, uri)
}
