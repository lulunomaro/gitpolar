package cn.polarbearplan.gitpolar

import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

object GlassChrome {
    fun label(context: android.content.Context, text: String, size: Float, palette: GlassPalette, secondary: Boolean = false): TextView =
        TextView(context).apply {
            this.text = text
            textSize = size
            setTextColor(if (secondary) palette.secondaryText else palette.primaryText)
            includeFontPadding = false
        }

    fun icon(context: android.content.Context, res: Int, tint: Int, size: Int = 24): ImageView =
        ImageView(context).apply {
            setImageResource(res)
            setColorFilter(tint)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            layoutParams = LinearLayout.LayoutParams(size.dp(context), size.dp(context))
        }

    fun pill(context: android.content.Context, palette: GlassPalette, radius: Float = 999f): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = radius.dp(context).toFloat()
            setColor(if (palette.isDark) Color.argb(48, 255, 255, 255) else Color.argb(176, 255, 255, 255))
            setStroke(1.dp(context), if (palette.isDark) Color.argb(38, 255, 255, 255) else Color.argb(135, 255, 255, 255))
        }

    fun iconLabel(context: android.content.Context, iconRes: Int, label: String, palette: GlassPalette): LinearLayout =
        LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(0, 2.dp(context), 0, 2.dp(context))
            addView(icon(context, iconRes, palette.primaryText, 20))
            addView(label(context, label, 11f, palette).apply { gravity = Gravity.CENTER; setPadding(0, 2.dp(context), 0, 0); maxLines = 1; isSingleLine = true })
        }
}

private fun Int.dp(context: android.content.Context): Int = (this * context.resources.displayMetrics.density).toInt()
private fun Float.dp(context: android.content.Context): Int = (this * context.resources.displayMetrics.density).toInt()
