package cn.polarbearplan.gitpolar

import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView

class ControlCenterSheet(
    private val activity: MainActivity,
    private val backdropHost: LiquidBackdropHost,
    private val palette: GlassPalette,
    private val onClose: () -> Unit,
    private val onNavigate: (DockDestination) -> Unit,
    private val onBack: () -> Unit,
    private val onForward: () -> Unit,
    private val onRefresh: () -> Unit,
    private val onClear: () -> Unit,
    private val onSwitchNetwork: () -> Unit,
    private val onSettings: () -> Unit,
    private val onPushToggle: () -> Unit,
    private val onPushSettings: () -> Unit,
    private val onUpdate: () -> Unit,
) {
    val view: LiquidGlassView = build()

    fun refreshGlass() {
        view.invalidateGlass()
    }

    private fun build(): LiquidGlassView {
        val glassStyle = LiquidGlassStyle(
            cornerRadiusDp = 30f,
            refractionHeightDp = 20f,
            refractionAmountDp = 42f,
            depthEffect = 0.85f,
            chromaticAberration = 1.05f,
            vibrancy = 1.42f,
            brightnessBoost = if (palette.isDark) 0.02f else 0.01f,
            rimCausticStrength = 0.14f,
            microBlurDp = 0f,
            tintColor = if (palette.isDark) Color.argb(128, 22, 26, 36) else Color.argb(148, 248, 250, 254),
            highlightAngleDeg = 45f,
            highlightFalloff = 2.6f,
            highlightIntensity = 0.65f,
            rimBaseAlpha = 0.22f,
            highlightWidthDp = 0.68f,
            innerShadowAlpha = 0.06f,
            useBlurredBackdrop = true,
            elevationDp = 10f,
            samplingMode = GlassSamplingMode.PANEL_FULL,
            interiorOpacity = 1.0f,
            bevelOpacity = 1.0f,
        )
        val content = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16), dp(14), dp(16), dp(16))
            addView(header(), LinearLayout.LayoutParams(-1, dp(42)))
            addView(space(10))
            addView(tileGrid())
            addView(space(10))
            addView(pushRow())
            addView(space(10))
            addView(actionBar())
            addView(space(10))
            addView(networkSegment())
            addView(space(10))
            addView(updateRow())
        }
        return LiquidGlassView(activity, backdropHost, glassStyle).apply {
            addView(content, FrameLayout.LayoutParams(-1, -2))
        }
    }

    private fun header(): FrameLayout = FrameLayout(activity).apply {
        addView(GlassChrome.icon(activity, R.drawable.ic_nav_sliders, palette.accent, 36).apply {
            setPadding(dp(6), dp(6), dp(6), dp(6))
        }, FrameLayout.LayoutParams(dp(36), dp(36)))
        addView(LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(50), 0, dp(52), 0)
            addView(GlassChrome.label(activity, "Gitpolar", 17f, palette).apply { setTypeface(typeface, Typeface.BOLD) })
            val route = if (activity.currentBaseUrl().startsWith("https")) "外网出口" else "内网出口"
            addView(GlassChrome.label(activity, "v${BuildConfig.VERSION_NAME} · $route", 11.5f, palette, true))
        }, FrameLayout.LayoutParams(-1, -1))
        addView(ImageView(activity).apply {
            setImageResource(R.drawable.ic_nav_close)
            setColorFilter(palette.primaryText)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(dp(7), dp(7), dp(7), dp(7))
            background = GlassChrome.pill(activity, palette)
            contentDescription = "关闭控制中心"
            setOnClickListener { onClose() }
            MacMotion.press(this)
        }, FrameLayout.LayoutParams(dp(34), dp(34), Gravity.END or Gravity.CENTER_VERTICAL))
    }

    private fun tileGrid(): LinearLayout = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        val data = listOf(
            Triple(R.drawable.ic_nav_home, "工作台", "主览与待办") to { onNavigate(DockDestination.WORKBENCH) },
            Triple(R.drawable.ic_nav_camera, "AI 入库", "拍照识碳板") to { onNavigate(DockDestination.WAREHOUSE) },
            Triple(R.drawable.ic_nav_box, "采购单", "进度与审批") to { onNavigate(DockDestination.PROCUREMENT) },
            Triple(R.drawable.ic_nav_sliders, "设置", "外观、审批与 Dock") to { onSettings() },
        )
        data.chunked(2).forEachIndexed { rowIndex, rowData ->
            addView(LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                rowData.forEachIndexed { index, item ->
                    addView(tile(item.first.first, item.first.second, item.first.third, item.second), LinearLayout.LayoutParams(0, dp(74), 1f).apply {
                        setMargins(if (index == 0) 0 else dp(4), 0, if (index == rowData.lastIndex) 0 else dp(4), 0)
                    })
                }
            }, LinearLayout.LayoutParams(-1, dp(74)).apply { if (rowIndex == 0) bottomMargin = dp(8) })
        }
    }

    private fun tile(icon: Int, title: String, subtitle: String, action: () -> Unit) = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(10), 0, dp(8), 0)
        GlassSurface.applySubtle(this, 18f)
        addView(ImageView(activity).apply {
            setImageResource(icon)
            setColorFilter(palette.accent)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(dp(8), dp(8), dp(8), dp(8))
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(if (palette.isDark) Color.argb(61, 10, 132, 255) else Color.rgb(232, 241, 255))
            }
            layoutParams = LinearLayout.LayoutParams(dp(36), dp(36))
        })
        addView(LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(9), 0, 0, 0)
            addView(GlassChrome.label(activity, title, 14f, palette).apply {
                setTypeface(typeface, Typeface.BOLD)
                maxLines = 1
                isSingleLine = true
            })
            addView(GlassChrome.label(activity, subtitle, 11.5f, palette, true).apply {
                setPadding(0, dp(2), 0, 0)
                maxLines = 1
                isSingleLine = true
                ellipsize = TextUtils.TruncateAt.END
            })
        }, LinearLayout.LayoutParams(0, -2, 1f))
        setOnClickListener { action(); onClose() }
        MacMotion.press(this)
    }

    private fun actionBar() = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        setPadding(dp(4), 0, dp(4), 0)
        GlassSurface.applySubtle(this, 18f)
        listOf(
            Triple(R.drawable.ic_nav_back, "后退", onBack),
            Triple(R.drawable.ic_nav_forward, "前进", onForward),
            Triple(R.drawable.ic_nav_refresh, "刷新", onRefresh),
            Triple(R.drawable.ic_nav_trash, "清缓存", onClear),
        ).forEachIndexed { index, item ->
            if (index > 0) addView(View(activity).apply {
                setBackgroundColor(if (palette.isDark) Color.argb(32, 255, 255, 255) else Color.argb(32, 16, 24, 40))
            }, LinearLayout.LayoutParams(dp(1), dp(28)).apply { gravity = Gravity.CENTER_VERTICAL })
            addView(GlassChrome.iconLabel(activity, item.first, item.second, palette).apply {
                setOnClickListener { item.third(); onClose() }
                MacMotion.press(this)
            }, LinearLayout.LayoutParams(0, dp(58), 1f))
        }
    }

    private fun pushRow() = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(12), dp(9), dp(8), dp(9))
        minimumHeight = dp(58)
        GlassSurface.applySubtle(this, 16f)
        addView(ImageView(activity).apply {
            setImageResource(R.drawable.ic_nav_bell)
            setColorFilter(palette.accent)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(dp(7), dp(7), dp(7), dp(7))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(10).toFloat()
                setColor(if (palette.isDark) Color.argb(61, 10, 132, 255) else Color.rgb(232, 241, 255))
            }
            layoutParams = LinearLayout.LayoutParams(dp(34), dp(34))
        })
        addView(LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(9), 0, dp(8), 0)
            addView(GlassChrome.label(activity, "通知与保活", 14f, palette).apply {
                setTypeface(typeface, Typeface.BOLD)
                maxLines = 1
                isSingleLine = true
            })
            addView(GlassChrome.label(activity, GitpolarPushService.getDiagnosticSummary(activity), 11f, palette, true).apply {
                setPadding(0, dp(2), 0, 0)
                maxLines = 1
                isSingleLine = true
                ellipsize = TextUtils.TruncateAt.END
            })
        }, LinearLayout.LayoutParams(0, -2, 1f))
        val enabled = PushPrefs.isBackgroundPushEnabled(activity)
        addView(TextView(activity).apply {
            text = if (enabled) "关闭" else "开启"
            gravity = Gravity.CENTER
            textSize = 12f
            setTypeface(typeface, Typeface.BOLD)
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply { cornerRadius = 999f; setColor(palette.accent) }
            setOnClickListener { onPushToggle() }
            MacMotion.press(this)
        }, LinearLayout.LayoutParams(dp(52), dp(32)).apply { rightMargin = dp(5) })
        addView(TextView(activity).apply {
            text = "设置"
            gravity = Gravity.CENTER
            textSize = 12f
            setTypeface(typeface, Typeface.BOLD)
            setTextColor(palette.primaryText)
            background = GlassChrome.pill(activity, palette)
            setOnClickListener { onPushSettings() }
            MacMotion.press(this)
        }, LinearLayout.LayoutParams(dp(52), dp(32)))
    }

    private fun networkSegment() = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(4), dp(4), dp(4), dp(4))
        background = GlassChrome.pill(activity, palette, 999f)
        val external = activity.currentBaseUrl().startsWith("https")
        addView(networkOption("外网", "work.polarbearplan.cn", external) {
            if (!external) onSwitchNetwork()
            onClose()
        }, LinearLayout.LayoutParams(0, dp(46), 1f))
        addView(networkOption("内网", "10.24.4.208", !external) {
            if (external) onSwitchNetwork()
            onClose()
        }, LinearLayout.LayoutParams(0, dp(46), 1f))
    }

    private fun networkOption(title: String, subtitle: String, selected: Boolean, action: () -> Unit) = LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        gravity = Gravity.CENTER
        setPadding(dp(4), 0, dp(4), 0)
        if (selected) background = GradientDrawable().apply {
            cornerRadius = 999f
            setColor(if (palette.isDark) Color.rgb(58, 63, 75) else Color.WHITE)
        }
        addView(GlassChrome.label(activity, title, 12f, palette).apply {
            gravity = Gravity.CENTER
            setTextColor(if (selected) (if (palette.isDark) Color.rgb(245, 247, 250) else Color.rgb(17, 24, 39)) else palette.secondaryText)
            setTypeface(typeface, Typeface.BOLD)
            maxLines = 1
            isSingleLine = true
        })
        addView(GlassChrome.label(activity, subtitle, 9.5f, palette).apply {
            gravity = Gravity.CENTER
            setTextColor(if (selected) (if (palette.isDark) Color.rgb(245, 247, 250) else Color.rgb(17, 24, 39)) else palette.secondaryText)
            maxLines = 1
            isSingleLine = true
            ellipsize = TextUtils.TruncateAt.END
        })
        setOnClickListener { action() }
    }

    private fun updateRow() = LinearLayout(activity).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(12), dp(10), dp(10), dp(10))
        minimumHeight = dp(58)
        GlassSurface.applySubtle(this, 16f)
        addView(ImageView(activity).apply {
            setImageResource(R.drawable.ic_nav_download)
            setColorFilter(palette.accent)
            scaleType = ImageView.ScaleType.CENTER_INSIDE
            setPadding(dp(8), dp(8), dp(8), dp(8))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(10).toFloat()
                setColor(if (palette.isDark) Color.argb(61, 10, 132, 255) else Color.rgb(232, 241, 255))
            }
            layoutParams = LinearLayout.LayoutParams(dp(34), dp(34))
        })
        addView(LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(9), 0, 0, 0)
            addView(GlassChrome.label(activity, "检查应用更新", 14f, palette).apply {
                includeFontPadding = false
                maxLines = 1
                isSingleLine = true
            })
            addView(GlassChrome.label(activity, "当前 v${BuildConfig.VERSION_NAME}", 11f, palette, true).apply {
                includeFontPadding = false
                setPadding(0, dp(2), 0, 0)
                maxLines = 1
                isSingleLine = true
            })
        }, LinearLayout.LayoutParams(0, -2, 1f))
        addView(TextView(activity).apply {
            text = "检查"
            gravity = Gravity.CENTER
            textSize = 12.5f
            setTypeface(typeface, Typeface.BOLD)
            setTextColor(Color.WHITE)
            minWidth = dp(60)
            background = GradientDrawable().apply { cornerRadius = 999f; setColor(palette.accent) }
            setOnClickListener { onUpdate(); onClose() }
            MacMotion.press(this)
        }, LinearLayout.LayoutParams(dp(60), dp(32)))
    }

    private fun space(height: Int) = View(activity).apply { layoutParams = LinearLayout.LayoutParams(1, dp(height)) }
    private fun dp(value: Int) = (value * activity.resources.displayMetrics.density).toInt()
}
