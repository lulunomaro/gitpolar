package cn.polarbearplan.gitpolar

import android.content.Context
import android.os.Build
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

data class ReleaseInfo(
    val versionCode: Int,
    val versionName: String,
    val apkUrl: String,
    val sha256: String,
    val sizeBytes: Long,
    val releaseNotes: String,
    val mandatory: Boolean,
)

object UpdateChecker {
    private const val publicBase = "https://work.polarbearplan.cn"
    private const val rawManifest = "https://raw.githubusercontent.com/lulunomaro/gitpolar/main/apps/android/releases/latest.json"

    fun installedVersionCode(context: Context): Int = runCatching {
        val pkg = context.packageManager.getPackageInfo(context.packageName, 0)
        if (Build.VERSION.SDK_INT >= 28) pkg.longVersionCode.toInt() else @Suppress("DEPRECATION") pkg.versionCode
    }.getOrDefault(BuildConfig.VERSION_CODE)

    fun installedVersionName(context: Context): String = runCatching {
        context.packageManager.getPackageInfo(context.packageName, 0).versionName ?: BuildConfig.VERSION_NAME
    }.getOrDefault(BuildConfig.VERSION_NAME)

    suspend fun latest(
        context: Context,
        currentCode: Int = installedVersionCode(context),
        baseUrl: String = publicBase,
    ): ReleaseInfo? = withContext(Dispatchers.IO) {
        val sources = listOf(baseUrl.trimEnd('/') + "/api/app/android/latest", rawManifest)
        selectLatest(sources.mapNotNull { source -> runCatching { parse(readManifestText(source), source) }.getOrNull() }, currentCode)
    }

    fun selectLatest(releases: List<ReleaseInfo>, currentCode: Int): ReleaseInfo? = releases
        .filter { it.versionCode > currentCode && it.sha256.matches(Regex("[a-fA-F0-9]{64}")) && it.apkUrl.startsWith("http") }
        .maxByOrNull { it.versionCode }

    fun parse(text: String, source: String): ReleaseInfo {
        val json = JSONObject(text)
        val rawSource = source.startsWith("https://raw.githubusercontent.com/", ignoreCase = true)
        fun field(name: String): String {
            val value = json.opt(name)
            if (value != null && value != JSONObject.NULL) return value.toString().trim()
            return Regex("\\\"${Regex.escape(name)}\\\"\\s*:\\s*\\\"([^\\\"]*)\\\"").find(text)?.groupValues?.getOrNull(1).orEmpty().trim()
        }
        val apkUrl = field("apkUrl")
        val apkFile = field("apkFile")
        val apkPath = field("apkPath")
        val absolute = when {
            apkUrl.startsWith("http://", true) || apkUrl.startsWith("https://", true) -> apkUrl
            apkFile.isNotBlank() -> URL(URL(source), apkFile).toString()
            rawSource && apkPath.startsWith("/") -> throw IllegalArgumentException("GitHub Raw 清单缺少 apkFile")
            apkPath.isNotBlank() -> URL(URL(source), apkPath).toString()
            else -> throw IllegalArgumentException("发布清单缺少 APK 地址")
        }
        val notes = json.optJSONArray("releaseNotes")?.toBulletNotes()
            ?.takeIf { it.isNotBlank() }
            ?: field("notes").takeIf { it.isNotBlank() }
            ?: Regex("\\\"releaseNotes\\\"\\s*:\\s*\\[([^]]*)]").find(text)?.groupValues?.getOrNull(1)
                ?.let { body -> Regex("\\\"([^\\\"]+)\\\"").findAll(body).map { it.groupValues[1] }.joinToString("\n") { "• $it" } }
            ?: field("releaseNotes")
        return ReleaseInfo(
            json.getInt("versionCode"),
            field("versionName"),
            absolute,
            field("sha256").lowercase(),
            json.optLong("sizeBytes"),
            notes,
            json.optBoolean("mandatory"),
        )
    }

    fun isShaHeaderConsistent(manifestSha: String, headerSha: String?): Boolean {
        val cleanHeader = headerSha?.trim()?.lowercase().orEmpty()
        if (cleanHeader.isEmpty()) return true
        val cleanManifest = manifestSha.trim().lowercase()
        return cleanManifest.isEmpty() || cleanManifest == cleanHeader
    }

    private fun JSONArray.toBulletNotes(): String = buildString {
        for (index in 0 until length()) {
            val item = optString(index).trim()
            if (item.isNotBlank()) {
                if (isNotEmpty()) append('\n')
                append("• ").append(item)
            }
        }
    }

    private fun readManifestText(urlString: String): String {
        val connection = URL(urlString).openConnection() as HttpURLConnection
        connection.connectTimeout = 5_000
        connection.readTimeout = 8_000
        connection.requestMethod = "GET"
        connection.instanceFollowRedirects = false
        return try {
            if (connection.responseCode !in 200..299) throw IllegalStateException("HTTP ${connection.responseCode}")
            connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        } finally {
            connection.disconnect()
        }
    }
}
