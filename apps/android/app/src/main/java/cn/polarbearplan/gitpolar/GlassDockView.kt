package cn.polarbearplan.gitpolar

import android.annotation.SuppressLint
import android.graphics.Color
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.dynamicanimation.animation.DynamicAnimation
import androidx.dynamicanimation.animation.SpringAnimation
import androidx.dynamicanimation.animation.SpringForce
import kotlin.math.abs
import kotlin.math.roundToInt

class GlassDockView(
    context: android.content.Context,
    private val backdropHost: LiquidBackdropHost,
    private var palette: GlassPalette,
    private val onDestination: (DockDestination) -> Unit,
    private val onControl: () -> Unit,
) : LiquidGlassView(context, backdropHost, outerStyle(palette)) {

    private val icons = mutableListOf<ImageView>()
    private val labels = mutableListOf<TextView>()

    // Real crystal-clear convex water-droplet magnifying lens with 7-band chromatic dispersion!
    private val thumb = LiquidGlassView(context, backdropHost, thumbStyle(palette)).apply {
        isClickable = false
        isFocusable = false
    }

    private val unreadDot = View(context).apply {
        background = android.graphics.drawable.GradientDrawable().apply {
            shape = android.graphics.drawable.GradientDrawable.OVAL
            setColor(Color.rgb(255, 59, 48))
        }
        visibility = View.GONE
        isClickable = false
    }

    private val items = listOf(
        DockDestination.WORKBENCH to Pair(R.drawable.ic_nav_home, "工作台"),
        DockDestination.PROCUREMENT to Pair(R.drawable.ic_nav_box, "采购"),
        DockDestination.WAREHOUSE to Pair(R.drawable.ic_nav_camera, "AI 入库"),
        DockDestination.MORE to Pair(R.drawable.ic_nav_grid, "控制")
    )

    private var selected = 0
    private var lastUnreadCount = -1
    private var lastCellW = -1
    private var lastInnerH = -1
    private var springAnim: SpringAnimation? = null
    private var dragStartX = 0f
    private var thumbStartX = 0f
    private var isDragging = false

    init {
        setPadding(dp(5), dp(5), dp(5), dp(5))
        clipChildren = false
        clipToPadding = false
        addView(thumb, LayoutParams(0, -1))
        items.forEachIndexed { index, item ->
            val cell = LinearLayout(context).apply {
                gravity = Gravity.CENTER
                orientation = LinearLayout.VERTICAL
                val icon = GlassChrome.icon(context, item.second.first, inactiveColor(), 20)
                val label = TextView(context).apply {
                    text = item.second.second
                    textSize = 10.5f
                    setTextColor(inactiveColor())
                    gravity = Gravity.CENTER
                    includeFontPadding = false
                    setPadding(0, dp(3), 0, 0)
                    maxLines = 1
                    isSingleLine = true
                    setShadowLayer(
                        dp(2).toFloat(), 0f, dp(1).toFloat(),
                        if (palette.isDark) Color.argb(140, 0, 0, 0) else Color.argb(110, 255, 255, 255)
                    )
                }
                icons += icon
                labels += label
                addView(icon)
                addView(label)
                contentDescription = item.second.second
                setOnClickListener {
                    if (index == 3) onControl() else onDestination(item.first)
                }
                MacMotion.press(this)
            }
            addView(cell, LayoutParams(0, -1))
        }
        addView(unreadDot, LayoutParams(dp(8), dp(8)))
        addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> layoutChildren(false) }
    }

    fun updatePalette(newPalette: GlassPalette) {
        palette = newPalette
        style = outerStyle(newPalette)
        thumb.style = thumbStyle(newPalette)
        applyTabTint()
    }

    private fun inactiveColor(): Int =
        if (palette.isDark) Color.argb(235, 236, 242, 252) else Color.argb(232, 22, 30, 44)

    private fun activeColor(): Int =
        if (palette.isDark) Color.rgb(30, 152, 255) else Color.rgb(0, 122, 255)

    private fun applyTabTint() {
        val active = activeColor()
        val inactive = inactiveColor()
        val shadow = if (palette.isDark) Color.argb(150, 0, 0, 0) else Color.argb(130, 255, 255, 255)
        icons.forEachIndexed { index, icon -> icon.setColorFilter(if (index == selected) active else inactive) }
        labels.forEachIndexed { index, label ->
            label.setTextColor(if (index == selected) active else inactive)
            label.setShadowLayer(dp(2).toFloat(), 0f, dp(1).toFloat(), shadow)
        }
    }

    fun setUnreadCount(count: Int) {
        if (count == lastUnreadCount) return
        lastUnreadCount = count
        unreadDot.visibility = if (count > 0) View.VISIBLE else View.GONE
        unreadDot.contentDescription = if (count > 0) "${count} 条未读通知" else "无未读通知"
        unreadDot.bringToFront()
    }

    fun select(destination: DockDestination, animated: Boolean = true) {
        selected = when (destination) {
            DockDestination.WORKBENCH -> 0
            DockDestination.PROCUREMENT -> 1
            DockDestination.WAREHOUSE -> 2
            DockDestination.MORE -> 3
        }
        applyTabTint()
        layoutChildren(animated)
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onInterceptTouchEvent(ev: MotionEvent): Boolean {
        when (ev.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                dragStartX = ev.rawX
                thumbStartX = thumb.translationX
                isDragging = false
            }
            MotionEvent.ACTION_MOVE -> {
                if (abs(ev.rawX - dragStartX) > dp(12)) {
                    isDragging = true
                    return true
                }
            }
        }
        return super.onInterceptTouchEvent(ev)
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        if (!isDragging && event.actionMasked != MotionEvent.ACTION_MOVE) return super.onTouchEvent(event)
        val cellWidth = ((width - paddingLeft - paddingRight) / 4f).coerceAtLeast(1f)
        val maxX = cellWidth * 3f
        when (event.actionMasked) {
            MotionEvent.ACTION_MOVE -> {
                springAnim?.cancel()
                val next = (thumbStartX + (event.rawX - dragStartX)).coerceIn(0f, maxX)
                thumb.translationX = next
                thumb.scaleX = 1.07f
                thumb.scaleY = 1.09f
                thumb.invalidateGlass()
                return true
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                isDragging = false
                thumb.animate().scaleX(1f).scaleY(1f).setDuration(180).start()
                val targetIndex = (thumb.translationX / cellWidth).roundToInt().coerceIn(0, 3)
                val dest = items[targetIndex].first
                select(dest, true)
                if (event.actionMasked == MotionEvent.ACTION_UP) {
                    if (targetIndex == 3) onControl() else onDestination(dest)
                }
                return true
            }
        }
        return super.onTouchEvent(event)
    }

    private fun layoutChildren(animated: Boolean) {
        if (width <= 0) return
        val cellWidth = (width - paddingLeft - paddingRight) / 4
        val innerH = (height - paddingTop - paddingBottom).coerceAtLeast(0)
        if (cellWidth != lastCellW || innerH != lastInnerH) {
            lastCellW = cellWidth
            lastInnerH = innerH
            thumb.layoutParams = (thumb.layoutParams as LayoutParams).apply {
                width = cellWidth + dp(4)
                leftMargin = paddingLeft - dp(2)
                topMargin = paddingTop - dp(1)
                height = innerH + dp(2)
            }
            for (i in 0 until 4) {
                val child = getChildAt(i + 1)
                child.layoutParams = (child.layoutParams as LayoutParams).apply {
                    width = cellWidth
                    leftMargin = paddingLeft + cellWidth * i
                    topMargin = paddingTop
                    height = innerH
                }
            }
            unreadDot.layoutParams = (unreadDot.layoutParams as LayoutParams).apply {
                width = dp(8)
                height = dp(8)
                leftMargin = paddingLeft + cellWidth * 3 + cellWidth - dp(14)
                topMargin = paddingTop + dp(7)
            }
        }
        val target = (cellWidth * selected).toFloat()
        springAnim?.cancel()
        if (animated) {
            springAnim = SpringAnimation(thumb, DynamicAnimation.TRANSLATION_X).apply {
                spring = SpringForce(target).apply {
                    stiffness = 620f
                    dampingRatio = 0.78f
                }
                addUpdateListener { _, _, _ -> thumb.invalidateGlass() }
                addEndListener { _, _, _, _ -> thumb.invalidateGlass() }
                start()
            }
        } else {
            thumb.translationX = target
            thumb.post { thumb.invalidateGlass() }
        }
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        applyTabTint()
        select(items[selected].first, false)
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()

    companion object {
        fun outerStyle(palette: GlassPalette) = LiquidGlassStyle(
            cornerRadiusDp = 999f,
            refractionHeightDp = 17f,
            refractionAmountDp = 40f,
            depthEffect = 0.88f,
            chromaticAberration = 1.15f,
            vibrancy = 1.48f,
            brightnessBoost = 0.02f,
            rimCausticStrength = 0.16f,
            microBlurDp = 0f,
            tintColor = if (palette.isDark) Color.argb(46, 26, 34, 48) else Color.argb(54, 255, 255, 255),
            highlightAngleDeg = 45f,
            highlightFalloff = 2.6f,
            highlightIntensity = 0.65f,
            rimBaseAlpha = 0.24f,
            highlightWidthDp = 0.65f,
            innerShadowAlpha = 0.05f,
            useBlurredBackdrop = false,
            elevationDp = 6f,
            samplingMode = GlassSamplingMode.DOCK_STRIP,
            interiorOpacity = if (palette.isDark) 0.20f else 0.18f,
            bevelOpacity = 0.88f,
        )

        fun thumbStyle(palette: GlassPalette) = LiquidGlassStyle(
            cornerRadiusDp = 999f,
            refractionHeightDp = 15f,
            refractionAmountDp = 48f,
            depthEffect = 1.0f,
            chromaticAberration = 1.45f,
            vibrancy = 1.56f,
            brightnessBoost = 0.06f,
            rimCausticStrength = 0.22f,
            microBlurDp = 0f,
            tintColor = if (palette.isDark) Color.argb(44, 255, 255, 255) else Color.argb(66, 255, 255, 255),
            highlightAngleDeg = 42f,
            highlightFalloff = 2.3f,
            highlightIntensity = 0.72f,
            rimBaseAlpha = 0.28f,
            highlightWidthDp = 0.68f,
            innerShadowAlpha = 0.06f,
            useBlurredBackdrop = false,
            elevationDp = 0f,
            samplingMode = GlassSamplingMode.DOCK_STRIP,
            interiorOpacity = if (palette.isDark) 0.24f else 0.22f,
            bevelOpacity = 0.92f,
        )
    }
}
