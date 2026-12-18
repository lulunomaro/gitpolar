package cn.polarbearplan.gitpolar

import android.app.DownloadManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Environment
import androidx.core.content.FileProvider
import java.io.File
import java.security.MessageDigest
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

object UpdateManager {
    suspend fun downloadAndInstall(context: Context, release: ReleaseInfo): File? = withContext(Dispatchers.IO) {
        val folder = File(context.filesDir, "updates").apply { mkdirs(); listFiles()?.filter { it.isFile }?.forEach { it.delete() } }
        val file = File(folder, "gitpolar-${release.versionName}.apk")
        java.net.URL(release.apkUrl).openStream().use { input -> file.outputStream().use { output -> input.copyTo(output) } }
        val digest = MessageDigest.getInstance("SHA-256").digest(file.readBytes()).joinToString("") { "%02x".format(it) }
        if (!digest.equals(release.sha256, ignoreCase = true)) { file.delete(); throw IllegalStateException("APK SHA-256 校验失败") }
        withContext(Dispatchers.Main) { install(context, file) }
        file
    }
    private fun install(context: Context, file: File) {
        if (Build.VERSION.SDK_INT >= 26 && !context.packageManager.canRequestPackageInstalls()) {
            context.startActivity(Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); return
        }
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        context.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive").addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION))
    }
}
