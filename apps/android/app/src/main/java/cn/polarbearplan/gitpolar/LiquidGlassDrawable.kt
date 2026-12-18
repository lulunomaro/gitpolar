package cn.polarbearplan.gitpolar

import android.content.Context
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.drawable.Drawable
import android.view.View
import kotlin.math.min

class LiquidGlassDrawable(private val context: Context, private val radiusDp: Float = 26f) : Drawable() {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rect = RectF()

    override fun draw(canvas: android.graphics.Canvas) {
        val dark = (context.resources.configuration.uiMode and 0x30) == 0x20
        val radius = dp(radiusDp)
        rect.set(bounds.left.toFloat(), bounds.top.toFloat(), bounds.right.toFloat(), bounds.bottom.toFloat())
        val top = if (dark) Color.argb(222, 42, 54, 79) else Color.argb(236, 255, 255, 255)
        val middle = if (dark) Color.argb(188, 25, 35, 57) else Color.argb(194, 244, 249, 255)
        val bottom = if (dark) Color.argb(166, 10, 16, 30) else Color.argb(174, 222, 235, 250)
        paint.shader = LinearGradient(0f, rect.top, 0f, rect.bottom, intArrayOf(top, middle, bottom), floatArrayOf(0f, .46f, 1f), Shader.TileMode.CLAMP)
        paint.style = Paint.Style.FILL
        canvas.drawRoundRect(rect, radius, radius, paint)

        val sheenHeight = min(dp(42f), rect.height() * .34f)
        paint.shader = LinearGradient(0f, rect.top, 0f, rect.top + sheenHeight,
            if (dark) Color.argb(112, 229, 241, 255) else Color.argb(168, 255, 255, 255),
            Color.TRANSPARENT, Shader.TileMode.CLAMP)
        canvas.save()
        canvas.clipPath(android.graphics.Path().apply { addRoundRect(rect, radius, radius, android.graphics.Path.Direction.CW) })
        canvas.drawRect(rect.left, rect.top, rect.right, rect.top + sheenHeight, paint)
        canvas.restore()

        paint.shader = null
        paint.setShadowLayer(dp(12f), 0f, dp(6f), if (dark) Color.argb(100, 0, 0, 0) else Color.argb(60, 32, 59, 95))
        setLayerTypeIfNeeded(canvas)
        paint.color = Color.TRANSPARENT
        canvas.drawRoundRect(rect, radius, radius, paint)
        paint.clearShadowLayer()

        val edgeTop = if (dark) Color.argb(215, 238, 247, 255) else Color.argb(230, 255, 255, 255)
        val edgeBottom = if (dark) Color.argb(74, 171, 199, 255) else Color.argb(80, 174, 207, 255)
        paint.shader = LinearGradient(0f, rect.top, 0f, rect.bottom, edgeTop, edgeBottom, Shader.TileMode.CLAMP)
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = dp(1f)
        canvas.drawRoundRect(RectF(rect.left + dp(.5f), rect.top + dp(.5f), rect.right - dp(.5f), rect.bottom - dp(.5f)), radius, radius, paint)

        paint.shader = LinearGradient(0f, rect.top, 0f, rect.top + dp(2f), edgeTop, Color.TRANSPARENT, Shader.TileMode.CLAMP)
        paint.strokeWidth = dp(1.5f)
        canvas.drawRoundRect(RectF(rect.left + dp(.75f), rect.top + dp(.75f), rect.right - dp(.75f), rect.bottom - dp(.75f)), radius, radius, paint)
        paint.shader = null
        paint.style = Paint.Style.FILL
    }

    private fun setLayerTypeIfNeeded(canvas: android.graphics.Canvas) {
        if (canvas.isHardwareAccelerated) paint.setShadowLayer(dp(10f), 0f, dp(4f), Color.TRANSPARENT)
    }

    private fun dp(value: Float) = value * context.resources.displayMetrics.density
    override fun setAlpha(alpha: Int) { paint.alpha = alpha; invalidateSelf() }
    override fun setColorFilter(filter: android.graphics.ColorFilter?) { paint.colorFilter = filter; invalidateSelf() }
    @Deprecated("Drawable alpha") override fun getOpacity() = android.graphics.PixelFormat.TRANSLUCENT
}

object GlassSurface {
    fun apply(view: View, radiusDp: Float = 26f) { view.background = LiquidGlassDrawable(view.context, radiusDp) }
    fun blur(view: View, enabled: Boolean) {
        if (android.os.Build.VERSION.SDK_INT >= 31) {
            view.setRenderEffect(if (enabled) android.graphics.RenderEffect.createBlurEffect(28f, 28f, Shader.TileMode.CLAMP) else null)
        }
    }
}
