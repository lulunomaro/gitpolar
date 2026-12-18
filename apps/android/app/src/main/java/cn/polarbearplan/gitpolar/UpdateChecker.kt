package cn.polarbearplan.gitpolar

import android.content.Context
import android.os.Build
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

data class ReleaseInfo(val versionCode: Int, val versionName: String, val apkUrl: String, val sha256: String, val sizeBytes: Long, val releaseNotes: String, val mandatory: Boolean)

object UpdateChecker {
    private val sources = listOf("https://work.polarbearplan.cn/api/app/android/latest", "https://raw.githubusercontent.com/lulunomaro/gitpolar/main/apps/android/releases/latest.json")
    suspend fun latest(context: Context, currentCode: Int = BuildConfig.VERSION_CODE): ReleaseInfo? = withContext(Dispatchers.IO) {
        selectLatest(sources.mapNotNull { source -> runCatching { parse(URL(source).readText(), source) }.getOrNull() }, currentCode)
    }
    fun selectLatest(releases: List<ReleaseInfo>, currentCode: Int): ReleaseInfo? = releases.filter { it.versionCode > currentCode && it.sha256.matches(Regex("[a-fA-F0-9]{64}")) }.maxByOrNull { it.versionCode }
    private fun parse(text: String, source: String): ReleaseInfo {
        val json = JSONObject(text)
        val url = json.optString("apkUrl").ifBlank { json.optString("apkPath") }
        val absolute = if (url.startsWith("http")) url else URL(URL(source), url).toString()
        return ReleaseInfo(json.getInt("versionCode"), json.getString("versionName"), absolute, json.getString("sha256"), json.optLong("sizeBytes"), json.optString("releaseNotes"), json.optBoolean("mandatory"))
    }
    private fun URL.readText(): String { val connection = openConnection() as HttpURLConnection; connection.connectTimeout = 8_000; connection.readTimeout = 12_000; connection.requestMethod = "GET"; return connection.inputStream.bufferedReader().use { it.readText() } }
}
