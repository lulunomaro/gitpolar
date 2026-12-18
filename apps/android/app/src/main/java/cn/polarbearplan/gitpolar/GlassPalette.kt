package cn.polarbearplan.gitpolar

import android.content.Context
import android.graphics.Color
import android.view.View
import android.widget.TextView

data class GlassPalette(
    val primaryText: Int,
    val secondaryText: Int,
    val tertiaryText: Int,
    val accent: Int,
    val statusBar: Int,
    val scrim: Int,
) {
    val isDark: Boolean get() = primaryText == Color.rgb(242, 246, 255)

    companion object {
        fun of(context: Context): GlassPalette {
            val dark = (context.resources.configuration.uiMode and 0x30) == 0x20
            return if (dark) GlassPalette(
                Color.rgb(242, 246, 255), Color.rgb(155, 170, 194), Color.rgb(193, 204, 222),
                Color.rgb(119, 157, 255), Color.argb(150, 12, 18, 32), Color.argb(92, 4, 10, 22)
            ) else GlassPalette(
                Color.rgb(20, 36, 58), Color.rgb(91, 110, 135), Color.rgb(83, 103, 130),
                Color.rgb(48, 105, 235), Color.argb(145, 235, 243, 255), Color.argb(78, 36, 58, 92)
            )
        }
    }
}

fun TextView.applyGlassText(palette: GlassPalette, secondary: Boolean = false) {
    setTextColor(if (secondary) palette.secondaryText else palette.primaryText)
}

fun View.applyGlassPalette(palette: GlassPalette) {
    alpha = if (palette.isDark) 1f else 0.98f
}
