package cn.polarbearplan.gitpolar

import android.graphics.Rect
import androidx.core.view.WindowInsetsCompat

data class SafeInsets(val left: Int, val top: Int, val right: Int, val bottom: Int) {
    companion object {
        fun from(insets: WindowInsetsCompat, imeBottom: Int = 0): SafeInsets {
            val safe = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            return SafeInsets(safe.left, safe.top, safe.right, maxOf(safe.bottom, imeBottom))
        }
    }

    fun applyTo(params: android.widget.FrameLayout.LayoutParams) {
        params.leftMargin = left
        params.topMargin = top
        params.rightMargin = right
        params.bottomMargin = bottom
    }
}

enum class DockDestination(val path: String) {
    WORKBENCH("/#/workbench"),
    PROCUREMENT("/procurement/"),
    WAREHOUSE("/warehouse/"),
    MORE("");

    companion object {
        fun fromUrl(url: String?): DockDestination {
            val value = url.orEmpty()
            return when {
                value.contains("/procurement", ignoreCase = true) -> PROCUREMENT
                value.contains("/warehouse", ignoreCase = true) -> WAREHOUSE
                value.contains("/#/workbench", ignoreCase = true) || value.contains("/workbench", ignoreCase = true) -> WORKBENCH
                else -> WORKBENCH
            }
        }
    }
}

fun formatFileSize(bytes: Long): String {
    if (bytes <= 0L) return "未知大小"
    return String.format(java.util.Locale.US, "%.1f MB", bytes / 1024f / 1024f)
}

fun insetRect(insets: SafeInsets, width: Int, height: Int): Rect = Rect(
    insets.left,
    insets.top,
    (width - insets.right).coerceAtLeast(insets.left),
    (height - insets.bottom).coerceAtLeast(insets.top)
)
