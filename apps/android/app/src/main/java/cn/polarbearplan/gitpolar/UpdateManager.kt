package cn.polarbearplan.gitpolar

import android.app.Activity
import android.app.AlertDialog
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import java.io.BufferedInputStream
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlin.coroutines.coroutineContext

object UpdateManager {
    private val allowedDownloadHosts = setOf(
        "work.polarbearplan.cn",
        "10.24.4.208",
        "gitpolar.10-24-4-208.sslip.io",
        "raw.githubusercontent.com",
    )

    private val downloading = AtomicBoolean(false)
    @Volatile var pendingInstallApkFile: File? = null

    fun isAllowedApkHost(urlString: String, currentBaseUrl: String): Boolean {
        val targetHost = runCatching { URL(urlString).host.lowercase(Locale.US) }.getOrNull().orEmpty()
        val baseHost = runCatching { URL(currentBaseUrl).host.lowercase(Locale.US) }.getOrNull().orEmpty()
        return targetHost.isNotEmpty() && (targetHost == baseHost || targetHost in allowedDownloadHosts)
    }

    suspend fun downloadAndInstall(
        context: Context,
        release: ReleaseInfo,
        currentBaseUrl: String = PushPrefs.getBaseUrl(context),
        cancelled: AtomicBoolean = AtomicBoolean(false),
        onProgress: (downloaded: Long, total: Long) -> Unit = { _, _ -> },
    ): File = withContext(Dispatchers.IO) {
        if (!isAllowedApkHost(release.apkUrl, currentBaseUrl)) {
            throw SecurityException("仅允许从 Gitpolar 受信地址下载更新包")
        }
        val folder = ApkUpdateProvider.getUpdatesDir(context)
        folder.listFiles()?.filter { it.isFile }?.forEach { it.delete() }
        val apkName = ApkUpdateProvider.normalizeApkName(release.versionName)
        val finalFile = ApkUpdateProvider.getApkFile(context, apkName)
        val tempFile = File(folder, "$apkName.tmp")

        val connection = openAllowedConnection(release.apkUrl, currentBaseUrl)
        try {
            if (connection.responseCode !in 200..299) {
                throw IllegalStateException("下载更新包失败（HTTP ${connection.responseCode}）")
            }
            val headerSha = connection.getHeaderField("X-Apk-SHA256")
            if (!UpdateChecker.isShaHeaderConsistent(release.sha256, headerSha)) {
                throw SecurityException("服务端版本摘要不一致，已中止安装")
            }
            val expectedSha = release.sha256.trim().lowercase(Locale.US).ifEmpty {
                headerSha?.trim()?.lowercase(Locale.US).orEmpty()
            }
            val total = connection.contentLengthLong.takeIf { it > 0L } ?: release.sizeBytes
            val digest = MessageDigest.getInstance("SHA-256")
            var downloaded = 0L
            BufferedInputStream(connection.inputStream).use { input ->
                tempFile.outputStream().buffered().use { output ->
                    val buffer = ByteArray(32 * 1024)
                    while (true) {
                        coroutineContext.ensureActive()
                        if (cancelled.get()) throw IllegalStateException("已取消下载")
                        val count = input.read(buffer)
                        if (count < 0) break
                        digest.update(buffer, 0, count)
                        output.write(buffer, 0, count)
                        downloaded += count
                        onProgress(downloaded, total)
                    }
                    output.flush()
                }
            }
            val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
            if (expectedSha.isNotEmpty() && actualSha != expectedSha) {
                tempFile.delete()
                throw SecurityException("安装包 SHA-256 校验失败，已拒绝安装")
            }
            if (finalFile.exists()) finalFile.delete()
            if (!tempFile.renameTo(finalFile)) {
                throw IllegalStateException("写入更新包缓存失败")
            }
        } catch (err: Throwable) {
            tempFile.delete()
            throw err
        } finally {
            connection.disconnect()
        }
        withContext(Dispatchers.Main) {
            if (!install(context, finalFile)) {
                pendingInstallApkFile = finalFile
            }
        }
        finalFile
    }

    private fun openAllowedConnection(urlString: String, currentBaseUrl: String): HttpURLConnection {
        var currentUrl = urlString
        repeat(3) {
            if (!isAllowedApkHost(currentUrl, currentBaseUrl)) {
                throw SecurityException("已拦截跨站重定向下载")
            }
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                connectTimeout = 10_000
                readTimeout = 60_000
                requestMethod = "GET"
                instanceFollowRedirects = false
                setRequestProperty("User-Agent", "GitpolarAndroid/${BuildConfig.VERSION_NAME}")
            }
            val code = conn.responseCode
            if (code in listOf(301, 302, 303, 307, 308)) {
                val loc = conn.getHeaderField("Location")
                conn.disconnect()
                if (loc.isNullOrBlank()) throw IllegalStateException("下载重定向地址为空")
                currentUrl = URL(URL(currentUrl), loc).toString()
            } else {
                return conn
            }
        }
        throw IllegalStateException("下载重定向次数过多")
    }

    fun showDownloadDialog(
        activity: Activity,
        release: ReleaseInfo,
        currentBaseUrl: String,
        launchWork: (cancelled: AtomicBoolean, onProgress: (Int, Long, Long) -> Unit, onDone: (File) -> Unit, onError: (Throwable) -> Unit) -> Unit,
    ) {
        if (!downloading.compareAndSet(false, true)) {
            Toast.makeText(activity, "正在下载更新包，请稍候…", Toast.LENGTH_SHORT).show()
            return
        }
        val cancelled = AtomicBoolean(false)
        val density = activity.resources.displayMetrics.density
        val pad = (20 * density).toInt()
        val layout = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad / 2)
        }
        val label = TextView(activity).apply {
            text = "正在下载 Gitpolar v${release.versionName}…"
            textSize = 14f
        }
        val bar = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
        }
        val progressText = TextView(activity).apply {
            text = "0%"
            textSize = 12f
            gravity = android.view.Gravity.END
        }
        layout.addView(label)
        layout.addView(bar, LinearLayout.LayoutParams(-1, -2).apply { topMargin = pad / 2 })
        layout.addView(progressText)

        val dialogBuilder = AlertDialog.Builder(activity)
            .setTitle("线上更新 Gitpolar")
            .setView(layout)
            .setCancelable(false)
        if (!release.mandatory) {
            dialogBuilder.setNegativeButton("取消") { _, _ -> cancelled.set(true) }
        }
        val dialog = dialogBuilder.create()
        dialog.show()

        var lastPct = -1
        launchWork(
            cancelled,
            { pct, downloaded, total ->
                if (pct != lastPct) {
                    lastPct = pct
                    activity.runOnUiThread {
                        bar.progress = pct
                        val dl = formatFileSize(downloaded)
                        val tot = if (total > 0L) formatFileSize(total) else "未知大小"
                        progressText.text = "$pct% ($dl / $tot)"
                    }
                }
            },
            {
                downloading.set(false)
                activity.runOnUiThread {
                    runCatching { dialog.dismiss() }
                }
            },
            { err ->
                downloading.set(false)
                activity.runOnUiThread {
                    runCatching { dialog.dismiss() }
                    if (!cancelled.get()) {
                        Toast.makeText(activity, "更新失败：${err.message ?: "请稍后重试"}", Toast.LENGTH_LONG).show()
                    }
                }
            },
        )
    }

    fun canInstall(context: Context): Boolean =
        Build.VERSION.SDK_INT < 26 || context.packageManager.canRequestPackageInstalls()

    fun install(context: Context, file: File): Boolean {
        if (!file.isFile) {
            Toast.makeText(context, "未找到已下载的安装包，请重试", Toast.LENGTH_SHORT).show()
            return false
        }
        if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
            pendingInstallApkFile = file
            val openPerm = {
                runCatching {
                    context.startActivity(
                        Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    )
                }.onFailure {
                    Toast.makeText(context, "请在系统设置中允许 Gitpolar 安装未知来源应用", Toast.LENGTH_LONG).show()
                }
                Unit
            }
            if (context is Activity && !context.isFinishing && !context.isDestroyed) {
                AlertDialog.Builder(context)
                    .setTitle("需要允许应用内安装")
                    .setMessage("首次线上更新需要在系统设置中开启「允许来自此来源的应用」，开启后返回即可自动继续安装。")
                    .setPositiveButton("前往开启") { _, _ -> openPerm() }
                    .setNegativeButton("取消") { _, _ -> pendingInstallApkFile = null }
                    .show()
            } else {
                openPerm()
            }
            return false
        }
        pendingInstallApkFile = null
        val uri = ApkUpdateProvider.getApkUri(file.name)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, ApkUpdateProvider.APK_MIME)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        return runCatching {
            context.startActivity(intent)
            true
        }.onFailure { err ->
            Toast.makeText(context, "调起系统安装器失败：${err.message}", Toast.LENGTH_LONG).show()
        }.getOrDefault(false)
    }

    fun resumePendingInstallIfPermitted(activity: Activity) {
        val file = pendingInstallApkFile ?: return
        if (canInstall(activity)) {
            install(activity, file)
        }
    }
}
