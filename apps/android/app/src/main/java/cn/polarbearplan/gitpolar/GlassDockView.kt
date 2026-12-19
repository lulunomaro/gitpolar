package cn.polarbearplan.gitpolar

import android.graphics.Color
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.dynamicanimation.animation.DynamicAnimation
import androidx.dynamicanimation.animation.SpringAnimation
import androidx.dynamicanimation.animation.SpringForce

class GlassDockView(
    context: android.content.Context,
    private val palette: GlassPalette,
    private val onDestination: (DockDestination) -> Unit,
    private val onControl: () -> Unit,
) : FrameLayout(context) {
    private val icons = mutableListOf<ImageView>()
    private val labels = mutableListOf<TextView>()
    private val thumb = FrameLayout(context).apply {
        background = android.graphics.drawable.GradientDrawable().apply {
            cornerRadius = 999f
            setColor(if (palette.isDark) Color.argb(46, 255, 255, 255) else Color.argb(215, 255, 255, 255))
            setStroke(dp(1), if (palette.isDark) Color.argb(88, 255, 255, 255) else Color.argb(150, 205, 220, 242))
        }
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

    init {
        setPadding(dp(5), dp(5), dp(5), dp(5))
        clipChildren = false
        GlassSurface.apply(this, 999f)
        addView(thumb, LayoutParams(0, -1))
        items.forEachIndexed { index, item ->
            val cell = LinearLayout(context).apply {
                gravity = Gravity.CENTER
                orientation = LinearLayout.VERTICAL
                val icon = GlassChrome.icon(context, item.second.first, palette.secondaryText, 20)
                val label = TextView(context).apply {
                    text = item.second.second
                    textSize = 10.5f
                    setTextColor(palette.secondaryText)
                    gravity = Gravity.CENTER
                    includeFontPadding = false
                    setPadding(0, dp(3), 0, 0)
                    maxLines = 1
                    isSingleLine = true
                }
                icons += icon
                labels += label
                addView(icon)
                addView(label)
                contentDescription = item.second.second
                setOnClickListener { if (index == 3) onControl() else onDestination(item.first) }
                MacMotion.press(this)
            }
            addView(cell, LayoutParams(0, -1))
        }
        addView(unreadDot, LayoutParams(dp(8), dp(8)))
        addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> layoutChildren(false) }
    }

    fun setUnreadCount(count: Int) {
        unreadDot.visibility = if (count > 0) View.VISIBLE else View.GONE
        unreadDot.contentDescription = if (count > 0) "${count} 条未读通知" else "无未读通知"
        unreadDot.bringToFront()
        requestLayout()
    }

    fun select(destination: DockDestination, animated: Boolean = true) {
        selected = when (destination) { DockDestination.WORKBENCH -> 0; DockDestination.PROCUREMENT -> 1; DockDestination.WAREHOUSE -> 2; DockDestination.MORE -> 3 }
        icons.forEachIndexed { index, icon -> icon.setColorFilter(if (index == selected) palette.accent else palette.secondaryText) }
        labels.forEachIndexed { index, label -> label.setTextColor(if (index == selected) palette.accent else palette.secondaryText) }
        layoutChildren(animated)
    }

    private fun layoutChildren(animated: Boolean) {
        if (width <= 0) return
        val cellWidth = (width - paddingLeft - paddingRight) / 4
        val innerH = (height - paddingTop - paddingBottom).coerceAtLeast(0)
        thumb.layoutParams = (thumb.layoutParams as LayoutParams).apply { width = cellWidth; leftMargin = paddingLeft; topMargin = paddingTop; height = innerH }
        for (i in 0 until 4) {
            val child = getChildAt(i + 1)
            child.layoutParams = (child.layoutParams as LayoutParams).apply { width = cellWidth; leftMargin = paddingLeft + cellWidth * i; topMargin = paddingTop; height = innerH }
        }
        unreadDot.layoutParams = (unreadDot.layoutParams as LayoutParams).apply {
            width = dp(8)
            height = dp(8)
            leftMargin = paddingLeft + cellWidth * 3 + cellWidth - dp(14)
            topMargin = paddingTop + dp(7)
        }
        val target = (cellWidth * selected).toFloat()
        if (animated) SpringAnimation(thumb, DynamicAnimation.TRANSLATION_X).apply { spring = SpringForce(target).apply { stiffness = 720f; dampingRatio = .82f } }.start()
        else thumb.translationX = target
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        select(DockDestination.WORKBENCH, false)
    }

    private fun dp(v: Int) = (v * resources.displayMetrics.density).toInt()
}
