package cn.polarbearplan.gitpolar

import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Paint
import android.graphics.RadialGradient
import android.graphics.Shader
import android.graphics.drawable.Drawable

class AuroraBackgroundDrawable(context: Context) : Drawable() {
    private val density = context.resources.displayMetrics.density
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val dark = (context.resources.configuration.uiMode and 0x30) == 0x20

    override fun draw(canvas: Canvas) {
        val w = bounds.width().toFloat()
        val h = bounds.height().toFloat()
        val base = if (dark) Color.rgb(9, 15, 29) else Color.rgb(235, 244, 255)
        paint.shader = LinearGradient(0f, 0f, w, h, if (dark) Color.rgb(16, 28, 55) else Color.rgb(248, 252, 255), base, Shader.TileMode.CLAMP)
        canvas.drawRect(bounds, paint)
        val glow = if (dark) Color.argb(70, 98, 135, 255) else Color.argb(95, 111, 159, 255)
        paint.shader = RadialGradient(w * .12f, h * .06f, w * .72f, glow, Color.TRANSPARENT, Shader.TileMode.CLAMP)
        canvas.drawRect(bounds, paint)
        val violet = if (dark) Color.argb(45, 190, 125, 255) else Color.argb(60, 160, 120, 255)
        paint.shader = RadialGradient(w * .92f, h * .78f, w * .62f, violet, Color.TRANSPARENT, Shader.TileMode.CLAMP)
        canvas.drawRect(bounds, paint)
        paint.shader = null
    }

    override fun setAlpha(alpha: Int) { paint.alpha = alpha; invalidateSelf() }
    override fun setColorFilter(filter: android.graphics.ColorFilter?) { paint.colorFilter = filter; invalidateSelf() }
    @Deprecated("Drawable alpha") override fun getOpacity() = android.graphics.PixelFormat.TRANSLUCENT
}
