package cn.polarbearplan.gitpolar

import android.content.Context
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Shader
import android.graphics.drawable.Drawable
import android.os.Build
import android.view.View
import android.view.ViewOutlineProvider
import kotlin.math.min

class LiquidGlassDrawable(private val context: Context, private val radiusDp: Float = 26f) : Drawable() {
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val rect = RectF()
    private var highlightX = -1f
    private var highlightY = -1f
    private val agsl = """
        uniform float2 resolution;
        uniform float2 touch;
        half4 main(float2 p) {
            float2 uv = p / resolution;
            float glow = exp(-distance(p, touch) * distance(p, touch) / 9000.0);
            half3 color = half3(0.12, 0.18, 0.28) + half3(0.08, 0.12, 0.20) * glow;
            return half4(color, 0.04);
        }
    """.trimIndent()

    fun setTouchHighlight(x: Float, y: Float) {
        highlightX = x
        highlightY = y
        invalidateSelf()
    }

    override fun draw(canvas: android.graphics.Canvas) {
        val dark = (context.resources.configuration.uiMode and 0x30) == 0x20
        val radius = dp(radiusDp)
        rect.set(bounds.left.toFloat(), bounds.top.toFloat(), bounds.right.toFloat(), bounds.bottom.toFloat())
        val top = if (dark) Color.argb(224, 42, 46, 54) else Color.argb(222, 255, 255, 255)
        val middle = if (dark) Color.argb(210, 30, 34, 41) else Color.argb(206, 252, 253, 255)
        val bottom = if (dark) Color.argb(198, 24, 27, 33) else Color.argb(198, 235, 238, 243)
        paint.shader = LinearGradient(0f, rect.top, 0f, rect.bottom, intArrayOf(top, middle, bottom), floatArrayOf(0f, .46f, 1f), Shader.TileMode.CLAMP)
        paint.style = Paint.Style.FILL
        canvas.drawRoundRect(rect, radius, radius, paint)

        val sheenHeight = min(dp(if (dark) 10f else 14f), rect.height() * .18f)
        paint.shader = LinearGradient(0f, rect.top, 0f, rect.top + sheenHeight,
            if (dark) Color.argb(28, 255, 255, 255) else Color.argb(60, 255, 255, 255),
            Color.TRANSPARENT, Shader.TileMode.CLAMP)
        canvas.save()
        canvas.clipPath(Path().apply { addRoundRect(rect, radius, radius, Path.Direction.CW) })
        canvas.drawRect(rect.left, rect.top, rect.right, rect.top + sheenHeight, paint)
        if (highlightX >= 0f && highlightY >= 0f) {
            paint.shader = android.graphics.RadialGradient(highlightX, highlightY, dp(72f), Color.argb(if (dark) 110 else 145, 190, 220, 255), Color.TRANSPARENT, Shader.TileMode.CLAMP)
            canvas.drawCircle(highlightX, highlightY, dp(72f), paint)
        }
        canvas.restore()

        drawAgslHighlight(canvas, rect)

        val edgeTop = if (dark) Color.argb(56, 255, 255, 255) else Color.argb(210, 255, 255, 255)
        val edgeBottom = if (dark) Color.argb(15, 255, 255, 255) else Color.argb(38, 16, 24, 40)
        paint.shader = LinearGradient(0f, rect.top, 0f, rect.bottom, edgeTop, edgeBottom, Shader.TileMode.CLAMP)
        paint.style = Paint.Style.STROKE
        paint.strokeWidth = dp(.8f)
        canvas.drawRoundRect(RectF(rect.left + dp(.5f), rect.top + dp(.5f), rect.right - dp(.5f), rect.bottom - dp(.5f)), radius, radius, paint)
        paint.shader = LinearGradient(0f, rect.top, 0f, rect.top + dp(2f), edgeTop, Color.TRANSPARENT, Shader.TileMode.CLAMP)
        paint.strokeWidth = dp(.8f)
        canvas.drawRoundRect(RectF(rect.left + dp(.75f), rect.top + dp(.75f), rect.right - dp(.75f), rect.bottom - dp(.75f)), radius, radius, paint)
        paint.shader = null
        paint.style = Paint.Style.FILL
    }

    private fun dp(value: Float) = value * context.resources.displayMetrics.density
    private fun drawAgslHighlight(canvas: android.graphics.Canvas, target: RectF) {
        if (android.os.Build.VERSION.SDK_INT < 33 || target.width() <= 0f || target.height() <= 0f) return
        runCatching {
            val type = Class.forName("android.graphics.RuntimeShader")
            val shader = type.getConstructor(String::class.java).newInstance(agsl)
            val setFloatUniform = type.getMethod("setFloatUniform", String::class.java, FloatArray::class.java)
            val touch = if (highlightX >= 0f) floatArrayOf(highlightX, highlightY) else floatArrayOf(target.width() * .5f, target.height() * .18f)
            setFloatUniform.invoke(shader, "resolution", floatArrayOf(target.width(), target.height()))
            setFloatUniform.invoke(shader, "touch", touch)
            paint.shader = shader as Shader
            canvas.save()
            canvas.translate(target.left, target.top)
            canvas.clipPath(Path().apply { addRoundRect(RectF(0f, 0f, target.width(), target.height()), dp(radiusDp), dp(radiusDp), Path.Direction.CW) })
            canvas.drawRect(0f, 0f, target.width(), target.height(), paint)
            canvas.restore()
        }
        paint.shader = null
    }
    override fun setAlpha(alpha: Int) { paint.alpha = alpha; invalidateSelf() }
    override fun setColorFilter(filter: android.graphics.ColorFilter?) { paint.colorFilter = filter; invalidateSelf() }
    @Deprecated("Drawable alpha") override fun getOpacity() = android.graphics.PixelFormat.TRANSLUCENT
}

object GlassSurface {
    fun apply(view: View, radiusDp: Float = 26f) {
        view.background = LiquidGlassDrawable(view.context, radiusDp)
        val density = view.resources.displayMetrics.density
        view.elevation = 10f * density
        view.outlineProvider = object : ViewOutlineProvider() {
            override fun getOutline(v: View, outline: android.graphics.Outline) {
                outline.setRoundRect(0, 0, v.width, v.height, radiusDp * density)
                outline.alpha = .92f
            }
        }
        view.clipToOutline = false
        if (Build.VERSION.SDK_INT >= 28) {
            view.outlineAmbientShadowColor = Color.argb(42, 16, 24, 40)
            view.outlineSpotShadowColor = Color.argb(70, 16, 24, 40)
        }
        view.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> view.invalidateOutline() }
    }

    fun applySubtle(view: View, radiusDp: Float = 18f) {
        val dark = (view.context.resources.configuration.uiMode and 0x30) == 0x20
        view.background = android.graphics.drawable.GradientDrawable().apply {
            cornerRadius = radiusDp * view.resources.displayMetrics.density
            setColor(if (dark) Color.argb(82, 48, 53, 63) else Color.argb(112, 255, 255, 255))
            setStroke((.75f * view.resources.displayMetrics.density).toInt().coerceAtLeast(1), if (dark) Color.argb(38, 255, 255, 255) else Color.argb(92, 255, 255, 255))
        }
        view.elevation = 0f
        view.outlineProvider = ViewOutlineProvider.BACKGROUND
        view.clipToOutline = true
    }

    fun blur(view: View, enabled: Boolean) {
        if (Build.VERSION.SDK_INT >= 31) {
            view.setRenderEffect(if (enabled) android.graphics.RenderEffect.createBlurEffect(30f, 30f, Shader.TileMode.CLAMP) else null)
        }
    }
}
