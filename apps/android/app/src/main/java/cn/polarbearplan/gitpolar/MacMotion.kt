package cn.polarbearplan.gitpolar

import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.View
import androidx.dynamicanimation.animation.SpringAnimation
import androidx.dynamicanimation.animation.SpringForce

object MacMotion {
    fun press(view: View) {
        val restoreForce = SpringForce(1f).apply { dampingRatio = SpringForce.DAMPING_RATIO_MEDIUM_BOUNCY; stiffness = SpringForce.STIFFNESS_LOW }
        val spring = SpringAnimation(view, SpringAnimation.SCALE_X).apply { this.spring = restoreForce }
        view.setOnTouchListener { target, event ->
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> { target.animate().scaleX(.93f).scaleY(.93f).setDuration(90).start(); target.performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK); true }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> { spring.start(); SpringAnimation(target, SpringAnimation.SCALE_Y).setStartValue(target.scaleY).apply { this.spring = restoreForce }.start(); if (event.actionMasked == MotionEvent.ACTION_UP) target.performClick(); true }
                else -> true
            }
        }
    }
    fun springTo(view: View, x: Float, y: Float) {
        SpringAnimation(view, SpringAnimation.TRANSLATION_X).setStartValue(view.translationX).apply { spring = SpringForce(x).apply { dampingRatio = .78f; stiffness = 420f } }.start()
        SpringAnimation(view, SpringAnimation.TRANSLATION_Y).setStartValue(view.translationY).apply { spring = SpringForce(y).apply { dampingRatio = .78f; stiffness = 420f } }.start()
    }
}
