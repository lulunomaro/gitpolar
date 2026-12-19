package cn.polarbearplan.gitpolar

import android.content.Context
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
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
            float edge = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
            float rim = 1.0 - smoothstep(0.0, 0.08, edge);
            float glow = exp(-distance(p, touch) * distance(p, touch) / 9000.0);
            half3 color = half3(0.18, 0.29, 0.52) + half3(0.13, 0.18, 0.34) * glow + half3(0.08, 0.14, 0.28) * rim;
            return half4(color, 0.16);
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
        val top = if (dark) Color.argb(226, 43, 58, 87) else Color.argb(238, 255, 255, 255)
        val middle = if (dark) Color.argb(188, 22, 34, 59) else Color.argb(198, 244, 249, 255)
        val bottom = if (dark) Color.argb(172, 9, 15, 29) else Color.argb(184, 220, 234, 250)
        paint.shader = LinearGradient(0f, rect.top, 0f, rect.bottom, intArrayOf(top, middle, bottom), floatArrayOf(0f, .46f, 1f), Shader.TileMode.CLAMP)
        paint.style = Paint.Style.FILL
        canvas.drawRoundRect(rect, radius, radius, paint)

        val sheenHeight = min(dp(42f), rect.height() * .34f)
        paint.shader = LinearGradient(0f, rect.top, 0f, rect.top + sheenHeight,
            if (dark) Color.argb(126, 229, 241, 255) else Color.argb(176, 255, 255, 255),
            Color.TRANSPARENT, Shader.TileMode.CLAMP)
        canvas.save()
        canvas.clipPath(android.graphics.Path().apply { addRoundRect(rect, radius, radius, android.graphics.Path.Direction.CW) })
        canvas.drawRect(rect.left, rect.top, rect.right, rect.top + sheenHeight, paint)
        if (highlightX >= 0f && highlightY >= 0f) {
            paint.shader = android.graphics.RadialGradient(highlightX, highlightY, dp(72f), Color.argb(if (dark) 110 else 145, 190, 220, 255), Color.TRANSPARENT, Shader.TileMode.CLAMP)
            canvas.drawCircle(highlightX, highlightY, dp(72f), paint)
        }
        canvas.restore()

        drawAgslHighlight(canvas, rect)

        val edgeTop = if (dark) Color.argb(226, 238, 247, 255) else Color.argb(238, 255, 255, 255)
        val edgeBottom = if (dark) Color.argb(84, 171, 199, 255) else Color.argb(92, 174, 207, 255)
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
        view.elevation = 12f * density
        view.outlineProvider = object : ViewOutlineProvider() {
            override fun getOutline(v: View, outline: android.graphics.Outline) {
                outline.setRoundRect(0, 0, v.width, v.height, radiusDp * density)
                outline.alpha = .92f
            }
        }
        view.clipToOutline = false
        if (Build.VERSION.SDK_INT >= 28) {
            view.outlineAmbientShadowColor = Color.argb(100, 30, 61, 120)
            view.outlineSpotShadowColor = Color.argb(150, 0, 8, 25)
        }
        view.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> view.invalidateOutline() }
    }

    fun blur(view: View, enabled: Boolean) {
        if (Build.VERSION.SDK_INT >= 31) {
            view.setRenderEffect(if (enabled) android.graphics.RenderEffect.createBlurEffect(30f, 30f, Shader.TileMode.CLAMP) else null)
        }
    }
}
