package cn.polarbearplan.gitpolar

import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import androidx.dynamicanimation.animation.DynamicAnimation
import androidx.dynamicanimation.animation.SpringAnimation
import androidx.dynamicanimation.animation.SpringForce

object MacMotion {
    private fun spring(finalPosition: Float, stiffness: Float = SpringForce.STIFFNESS_MEDIUM, damping: Float = SpringForce.DAMPING_RATIO_NO_BOUNCY) = SpringForce(finalPosition).apply {
        this.stiffness = stiffness
        this.dampingRatio = damping
    }

    fun press(view: View) {
        val scaleX = SpringAnimation(view, DynamicAnimation.SCALE_X).apply { spring = spring(1f, SpringForce.STIFFNESS_LOW, SpringForce.DAMPING_RATIO_MEDIUM_BOUNCY) }
        val scaleY = SpringAnimation(view, DynamicAnimation.SCALE_Y).apply { spring = spring(1f, SpringForce.STIFFNESS_LOW, SpringForce.DAMPING_RATIO_MEDIUM_BOUNCY) }
        view.setOnTouchListener { target, event ->
            val glass = target.background as? LiquidGlassDrawable
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    glass?.setTouchHighlight(event.x, event.y)
                    scaleX.cancel(); scaleY.cancel()
                    scaleX.spring = spring(.93f, SpringForce.STIFFNESS_MEDIUM, SpringForce.DAMPING_RATIO_NO_BOUNCY)
                    scaleY.spring = spring(.93f, SpringForce.STIFFNESS_MEDIUM, SpringForce.DAMPING_RATIO_NO_BOUNCY)
                    scaleX.start(); scaleY.start()
                    target.performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
                    true
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    glass?.setTouchHighlight(-1f, -1f)
                    scaleX.cancel(); scaleY.cancel()
                    scaleX.spring = spring(1f, SpringForce.STIFFNESS_LOW, SpringForce.DAMPING_RATIO_MEDIUM_BOUNCY)
                    scaleY.spring = spring(1f, SpringForce.STIFFNESS_LOW, SpringForce.DAMPING_RATIO_MEDIUM_BOUNCY)
                    scaleX.start(); scaleY.start()
                    if (event.actionMasked == MotionEvent.ACTION_UP) target.performClick()
                    true
                }
                else -> true
            }
        }
    }

    fun springTo(view: View, x: Float, y: Float) {
        SpringAnimation(view, DynamicAnimation.TRANSLATION_X).apply { spring = spring(x, 420f, .78f) }.start()
        SpringAnimation(view, DynamicAnimation.TRANSLATION_Y).apply { spring = spring(y, 420f, .78f) }.start()
    }

    fun springShowPanel(view: View) {
        view.visibility = View.VISIBLE
        view.alpha = 0f; view.scaleX = .9f; view.scaleY = .9f; view.translationY = 24f
        SpringAnimation(view, DynamicAnimation.ALPHA).apply { spring = spring(1f, 620f, .82f) }.start()
        SpringAnimation(view, DynamicAnimation.SCALE_X).apply { spring = spring(1f, 520f, .78f) }.start()
        SpringAnimation(view, DynamicAnimation.SCALE_Y).apply { spring = spring(1f, 520f, .78f) }.start()
        SpringAnimation(view, DynamicAnimation.TRANSLATION_Y).apply { spring = spring(0f, 520f, .8f) }.start()
    }

    fun springHidePanel(view: View, onEnd: () -> Unit) {
        val alpha = SpringAnimation(view, DynamicAnimation.ALPHA).apply { spring = spring(0f, 620f, .86f) }
        SpringAnimation(view, DynamicAnimation.SCALE_X).apply { spring = spring(.92f, 520f, .86f) }.start()
        SpringAnimation(view, DynamicAnimation.SCALE_Y).apply { spring = spring(.92f, 520f, .86f) }.start()
        SpringAnimation(view, DynamicAnimation.TRANSLATION_Y).apply { spring = spring(18f, 520f, .86f) }.start()
        alpha.addEndListener { _, _, _, _ -> onEnd() }
        alpha.start()
    }

    fun springSlideTopBanner(view: View, shown: Boolean) {
        view.visibility = View.VISIBLE
        val target = if (shown) 0f else -view.height.coerceAtLeast(1).toFloat()
        SpringAnimation(view, DynamicAnimation.TRANSLATION_Y).apply { spring = spring(target, 520f, .82f) }.start()
        SpringAnimation(view, DynamicAnimation.ALPHA).apply { spring = spring(if (shown) 1f else 0f, 620f, .86f) }.start()
    }
}
