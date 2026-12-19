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
    val isDark: Boolean get() = primaryText == Color.rgb(245, 247, 250)

    companion object {
        fun of(context: Context): GlassPalette {
            val dark = (context.resources.configuration.uiMode and 0x30) == 0x20
            return if (dark) GlassPalette(
                Color.rgb(245, 247, 250), Color.rgb(161, 168, 179), Color.rgb(198, 205, 216),
                Color.rgb(10, 132, 255), Color.argb(218, 28, 32, 40), Color.argb(108, 0, 0, 0)
            ) else GlassPalette(
                Color.rgb(17, 24, 39), Color.rgb(75, 85, 99), Color.rgb(127, 136, 148),
                Color.rgb(0, 122, 255), Color.argb(224, 255, 255, 255), Color.argb(46, 15, 23, 42)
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
