package cn.polarbearplan.gitpolar

import android.content.Context
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Shader
import android.graphics.drawable.Drawable
import android.os.Build
import android.view.View
import androidx.core.content.ContextCompat
import kotlin.math.roundToInt

class LiquidGlassDrawable(private val context: Context, private val radiusDp: Float = 26f) : Drawable() {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    override fun draw(canvas: android.graphics.Canvas) {
        val dark = (context.resources.configuration.uiMode and 0x30) == 0x20
        val top = if (dark) Color.argb(205, 29, 38, 58) else Color.argb(205, 255, 255, 255)
        val bottom = if (dark) Color.argb(150, 12, 17, 29) else Color.argb(145, 224, 239, 255)
        paint.shader = LinearGradient(0f, bounds.top.toFloat(), 0f, bounds.bottom.toFloat(), top, bottom, Shader.TileMode.CLAMP)
        canvas.drawRoundRect(bounds.left.toFloat(), bounds.top.toFloat(), bounds.right.toFloat(), bounds.bottom.toFloat(), dp(radiusDp), dp(radiusDp), paint)
        paint.shader = null
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = dp(1.25f)
        paint.color = if (dark) Color.argb(130, 209, 226, 255) else Color.argb(210, 255, 255, 255)
        canvas.drawRoundRect(bounds.left + dp(.65f), bounds.top + dp(.65f), bounds.right - dp(.65f), bounds.bottom - dp(.65f), dp(radiusDp), dp(radiusDp), paint)
        paint.style = Paint.Style.FILL
    }
    private fun dp(value: Float) = value * context.resources.displayMetrics.density
    override fun setAlpha(alpha: Int) { paint.alpha = alpha; invalidateSelf() }
    override fun setColorFilter(filter: android.graphics.ColorFilter?) { paint.colorFilter = filter; invalidateSelf() }
    @Deprecated("Drawable alpha") override fun getOpacity() = android.graphics.PixelFormat.TRANSLUCENT
}

object GlassSurface {
    fun apply(view: View, radiusDp: Float = 26f) { view.background = LiquidGlassDrawable(view.context, radiusDp) }
    fun blur(view: View, enabled: Boolean) {
        if (Build.VERSION.SDK_INT >= 31) {
            view.setRenderEffect(if (enabled) android.graphics.RenderEffect.createBlurEffect(28f, 28f, Shader.TileMode.CLAMP) else null)
        }
    }
}
