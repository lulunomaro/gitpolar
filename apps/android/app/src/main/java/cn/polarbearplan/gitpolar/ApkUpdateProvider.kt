package cn.polarbearplan.gitpolar

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

class ApkUpdateProvider : ContentProvider() {
    override fun onCreate(): Boolean = true

    override fun getType(uri: Uri): String = APK_MIME

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor? {
        val ctx = context ?: return null
        val name = extractSafeName(uri) ?: return null
        val file = File(getUpdatesDir(ctx), name)
        val cols = if (projection.isNullOrEmpty()) arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE) else projection
        val cursor = MatrixCursor(cols, 1)
        val row = arrayOfNulls<Any>(cols.size)
        for (i in cols.indices) {
            row[i] = when (cols[i]) {
                OpenableColumns.DISPLAY_NAME -> name
                OpenableColumns.SIZE -> if (file.exists()) file.length() else 0L
                else -> null
            }
        }
        cursor.addRow(row)
        return cursor
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw SecurityException("仅允许只读打开更新安装包")
        val name = extractSafeName(uri) ?: throw FileNotFoundException("未找到目标更新包")
        val ctx = context ?: throw FileNotFoundException("上下文不可用")
        val file = File(getUpdatesDir(ctx), name)
        if (!file.isFile) throw FileNotFoundException("更新包文件不存在")
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = throw UnsupportedOperationException()

    companion object {
        const val APK_MIME = "application/vnd.android.package-archive"
        const val AUTHORITY = "cn.polarbearplan.gitpolar.apkprovider"
        private val SAFE_APK_NAME = Regex("^gitpolar-android-v[0-9A-Za-z._-]{1,40}\\.apk$")

        fun normalizeApkName(versionOrName: String?): String {
            val cleaned = versionOrName.orEmpty().trim()
                .removePrefix("gitpolar-android-v")
                .removeSuffix(".apk")
                .replace(Regex("[^0-9A-Za-z._-]+"), "_")
                .trim('.', '_')
                .ifEmpty { "latest" }
            return "gitpolar-android-v${cleaned}.apk"
        }

        fun getUpdatesDir(context: Context): File = File(context.cacheDir, "updates").apply { if (!exists()) mkdirs() }

        fun getApkFile(context: Context, versionOrName: String?): File {
            val name = if (versionOrName != null && SAFE_APK_NAME.matches(versionOrName)) versionOrName else normalizeApkName(versionOrName)
            return File(getUpdatesDir(context), name)
        }

        fun getApkUri(versionOrName: String?): Uri {
            val name = if (versionOrName != null && SAFE_APK_NAME.matches(versionOrName)) versionOrName else normalizeApkName(versionOrName)
            return Uri.Builder().scheme("content").authority(AUTHORITY).appendPath(name).build()
        }

        private fun extractSafeName(uri: Uri?): String? {
            val path = uri?.path ?: return null
            if (!path.startsWith("/")) return null
            val name = path.substring(1)
            return name.takeIf { SAFE_APK_NAME.matches(it) }
        }
    }
}
