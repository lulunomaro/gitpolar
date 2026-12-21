package cn.polarbearplan.gitpolar

import android.app.Activity
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.LinearGradient
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.Shader
import android.opengl.EGL14
import android.opengl.EGLConfig
import android.opengl.EGLContext
import android.opengl.EGLDisplay
import android.opengl.EGLSurface
import android.opengl.GLES20
import android.opengl.GLUtils
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.Looper
import android.os.SystemClock
import android.view.PixelCopy
import android.view.View
import android.view.ViewOutlineProvider
import android.view.Window
import android.widget.FrameLayout
import java.lang.ref.WeakReference
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.PI
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

enum class GlassSamplingMode {
    /** Samples the unobstructed live WebView strip captured via PixelCopy strictly above the Dock. */
    DOCK_STRIP,
    /** Samples the full-viewport live WebView snapshot captured via PixelCopy when opening Control Center. */
    PANEL_FULL,
}

/**
 * Optical macOS 26 Liquid Glass parameters:
 * - Zero WebView.draw() / zero RenderNode(WebView) interference (100% hardware-safe on Android 8–16)
 * - Crystal-clear live-through Dock interior (low interiorOpacity) + refractive 7-band dispersive curved bevel
 * - Full-backdrop blurred + refracted optical glass for Control Center sheet
 * - Silky thin diagonal double-arc Fresnel specular rim
 */
data class LiquidGlassStyle(
    val cornerRadiusDp: Float = 28f,
    val refractionHeightDp: Float = 16f,
    val refractionAmountDp: Float = 32f,
    val depthEffect: Float = 0.85f,
    val chromaticAberration: Float = 0.62f,
    val vibrancy: Float = 1.42f,
    val brightnessBoost: Float = 0.055f,
    val rimCausticStrength: Float = 0.14f,
    val microBlurDp: Float = 0f,
    val tintColor: Int = Color.argb(26, 255, 255, 255),
    val highlightAngleDeg: Float = 45f,
    val highlightFalloff: Float = 2.4f,
    val highlightIntensity: Float = 0.68f,
    val rimBaseAlpha: Float = 0.24f,
    val highlightWidthDp: Float = 0.72f,
    val innerShadowAlpha: Float = 0.06f,
    val useBlurredBackdrop: Boolean = true,
    val elevationDp: Float = 8f,
    val samplingMode: GlassSamplingMode = GlassSamplingMode.PANEL_FULL,
    val interiorOpacity: Float = 1.0f,
    val bevelOpacity: Float = 1.0f,
)

/**
 * Hardware-safe backdrop coordinator for floating optical Liquid Glass views.
 *
 * CRITICAL INVARIANT:
 * - NEVER calls WebView.draw(Canvas) or View.draw(softwareCanvas) on a live hardware WebView
 * - NEVER records a WebView inside a detached RenderNode or replays it through AGSL RenderEffect
 * - Uses ONLY async PixelCopy.request(Window, ...) on a background HandlerThread, with strict
 *   non-overlapping source rectangles (zero feedback loop, zero UI thread blocking, zero flicker).
 */
class LiquidBackdropHost(context: Context) : FrameLayout(context) {
    private val listeners = mutableListOf<WeakReference<LiquidGlassView>>()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val dockCaptureInFlight = AtomicBoolean(false)
    private val panelCaptureInFlight = AtomicBoolean(false)

    @Volatile
    var dockBackdropVersion: Long = 0L
        private set

    @Volatile
    var panelBackdropVersion: Long = 0L
        private set

    @Volatile
    var panelBlurredReady: Boolean = false
        private set

    @Volatile
    var dockStripScale: Float = 0.5f
        private set

    @Volatile
    var dockStripOriginX: Int = 0
        private set

    @Volatile
    var dockRefTopWindowY: Int = 0
        private set

    @Volatile
    var panelScale: Float = 0.5f
        private set

    @Volatile
    var panelOriginX: Int = 0
        private set

    @Volatile
    var panelOriginY: Int = 0
        private set

    private var lastDockCaptureMs = 0L
    private var pendingDockCapture = false
    private var dockAnchorProvider: (() -> DockCaptureBounds?)? = null
    private var panelBoundsProvider: (() -> Rect?)? = null
    private var windowProvider: (() -> Window?)? = null

    data class DockCaptureBounds(
        val stripRect: Rect,
        val dockTopWindowY: Int,
    )

    private val dockCaptureRunnable = Runnable {
        pendingDockCapture = false
        captureDockStripAsync()
    }

    fun attachCaptureProviders(
        window: () -> Window?,
        dockBounds: () -> DockCaptureBounds?,
        panelBounds: () -> Rect?,
    ) {
        windowProvider = window
        dockAnchorProvider = dockBounds
        panelBoundsProvider = panelBounds
    }

    fun register(view: LiquidGlassView) {
        listeners.removeAll { it.get() == null || it.get() === view }
        listeners += WeakReference(view)
    }

    fun unregister(view: LiquidGlassView) {
        listeners.removeAll { it.get() == null || it.get() === view }
    }

    fun cancelPendingCaptures() {
        pendingDockCapture = false
        mainHandler.removeCallbacks(dockCaptureRunnable)
    }

    fun scheduleDockCapture(delayMs: Long = 220L) {
        if (pendingDockCapture) return
        val elapsed = SystemClock.uptimeMillis() - lastDockCaptureMs
        val wait = if (elapsed >= delayMs) 16L else (delayMs - elapsed)
        pendingDockCapture = true
        mainHandler.postDelayed(dockCaptureRunnable, wait)
    }

    fun captureDockStripAsync() {
        val win = validWindow() ?: return
        val bounds = dockAnchorProvider?.invoke() ?: return
        val src = clampRectToDecor(win, bounds.stripRect) ?: return
        if (!dockCaptureInFlight.compareAndSet(false, true)) return
        lastDockCaptureMs = SystemClock.uptimeMillis()

        val scale = 0.5f
        val bw = max(2, (src.width() * scale).roundToInt())
        val bh = max(2, (src.height() * scale).roundToInt())
        val bmp = try {
            Bitmap.createBitmap(bw, bh, Bitmap.Config.ARGB_8888)
        } catch (_: Throwable) {
            dockCaptureInFlight.set(false)
            return
        }

        try {
            PixelCopy.request(
                win,
                src,
                bmp,
                { result ->
                    if (result == PixelCopy.SUCCESS) {
                        GlLiquidGlassEngine.uploadDockStripAsync(bmp) {
                            dockStripScale = scale
                            dockStripOriginX = src.left
                            dockRefTopWindowY = bounds.dockTopWindowY
                            dockBackdropVersion++
                            dockCaptureInFlight.set(false)
                            mainHandler.post { notifyListeners(GlassSamplingMode.DOCK_STRIP) }
                        }
                    } else {
                        dockCaptureInFlight.set(false)
                    }
                },
                GlLiquidGlassEngine.workerHandler,
            )
        } catch (_: Throwable) {
            dockCaptureInFlight.set(false)
        }
    }

    /**
     * Captures the unobstructed live WebView area asynchronously via PixelCopy when opening
     * the Control Center sheet (after the Dock is hidden), and prepares the GPU micro-blur.
     */
    fun prepareControlCenterBackdrop(blurDp: Float = 2.6f, onReady: (() -> Unit)? = null) {
        val win = validWindow() ?: return
        val requested = panelBoundsProvider?.invoke() ?: Rect(0, 0, win.decorView.width, win.decorView.height)
        val src = clampRectToDecor(win, requested) ?: return
        if (!panelCaptureInFlight.compareAndSet(false, true)) return

        val scale = 0.5f
        val bw = max(2, (src.width() * scale).roundToInt())
        val bh = max(2, (src.height() * scale).roundToInt())
        val bmp = try {
            Bitmap.createBitmap(bw, bh, Bitmap.Config.ARGB_8888)
        } catch (_: Throwable) {
            panelCaptureInFlight.set(false)
            return
        }
        val blurPx = blurDp * resources.displayMetrics.density * scale

        try {
            PixelCopy.request(
                win,
                src,
                bmp,
                { result ->
                    if (result == PixelCopy.SUCCESS) {
                        GlLiquidGlassEngine.uploadPanelBackdropAsync(bmp, blurPx) {
                            panelScale = scale
                            panelOriginX = src.left
                            panelOriginY = src.top
                            panelBlurredReady = true
                            panelBackdropVersion++
                            panelCaptureInFlight.set(false)
                            mainHandler.post {
                                notifyListeners(GlassSamplingMode.PANEL_FULL)
                                onReady?.invoke()
                            }
                        }
                    } else {
                        panelCaptureInFlight.set(false)
                    }
                },
                GlLiquidGlassEngine.workerHandler,
            )
        } catch (_: Throwable) {
            panelCaptureInFlight.set(false)
        }
    }

    private fun validWindow(): Window? {
        val win = windowProvider?.invoke() ?: return null
        val act = context as? Activity
        if (act != null && (act.isFinishing || act.isDestroyed)) return null
        val decor = win.decorView
        if (!decor.isAttachedToWindow || decor.width <= 0 || decor.height <= 0) return null
        return win
    }

    private fun clampRectToDecor(win: Window, input: Rect): Rect? {
        val dw = win.decorView.width
        val dh = win.decorView.height
        val l = input.left.coerceIn(0, dw)
        val t = input.top.coerceIn(0, dh)
        val r = input.right.coerceIn(0, dw)
        val b = input.bottom.coerceIn(0, dh)
        if (r - l < 4 || b - t < 4) return null
        return Rect(l, t, r, b)
    }

    private fun notifyListeners(mode: GlassSamplingMode) {
        val iter = listeners.iterator()
        while (iter.hasNext()) {
            val v = iter.next().get()
            if (v == null) iter.remove()
            else if (v.style.samplingMode == mode) v.onBackdropUpdated()
        }
    }
}

/**
 * Hardware-safe optical macOS 26 Liquid Glass container view.
 * Renders completely asynchronously on GlLiquidGlassEngine's offscreen EGL thread so the
 * UI thread NEVER blocks and Chromium WebView NEVER experiences draw/RenderNode corruption.
 */
open class LiquidGlassView(
    context: Context,
    private val backdropHost: LiquidBackdropHost,
    initialStyle: LiquidGlassStyle = LiquidGlassStyle(),
) : FrameLayout(context) {

    var style: LiquidGlassStyle = initialStyle
        set(value) {
            if (field != value) {
                field = value
                lastRenderedKey = ""
                applyOutlineAndElevation()
                invalidate()
            }
        }

    private val bitmapPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private val fallbackFillPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val fallbackRimPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val fallbackRect = RectF()
    private val dstRect = Rect()
    private val selfLoc = IntArray(2)

    private var displayBitmap: Bitmap? = null
    private var lastRenderedKey = ""
    private var renderInFlight = false
    private val renderGeneration = AtomicLong(0L)

    init {
        setWillNotDraw(false)
        applyOutlineAndElevation()
    }

    private fun applyOutlineAndElevation() {
        val density = resources.displayMetrics.density
        elevation = style.elevationDp * density
        outlineProvider = object : ViewOutlineProvider() {
            override fun getOutline(v: View, outline: Outline) {
                if (v.width <= 0 || v.height <= 0) return
                val r = min(style.cornerRadiusDp * density, min(v.width, v.height) * 0.5f)
                outline.setRoundRect(0, 0, v.width, v.height, r)
                outline.alpha = if (style.elevationDp > 0f) 0.20f else 0f
            }
        }
        clipToOutline = false
        if (Build.VERSION.SDK_INT >= 28) {
            outlineAmbientShadowColor = Color.argb(28, 8, 16, 32)
            outlineSpotShadowColor = Color.argb(48, 8, 16, 32)
        }
        invalidateOutline()
    }

    fun onBackdropUpdated() {
        lastRenderedKey = ""
        invalidate()
    }

    fun invalidateGlass() {
        lastRenderedKey = ""
        invalidate()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        backdropHost.register(this)
        if (style.samplingMode == GlassSamplingMode.DOCK_STRIP && backdropHost.dockBackdropVersion == 0L) {
            backdropHost.scheduleDockCapture(180L)
        }
    }

    override fun onDetachedFromWindow() {
        backdropHost.unregister(this)
        renderGeneration.incrementAndGet()
        renderInFlight = false
        displayBitmap = null
        lastRenderedKey = ""
        super.onDetachedFromWindow()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        lastRenderedKey = ""
        invalidateOutline()
    }

    override fun onDraw(canvas: Canvas) {
        if (width <= 0 || height <= 0) {
            super.onDraw(canvas)
            return
        }

        val currentStyle = style
        val isDock = currentStyle.samplingMode == GlassSamplingMode.DOCK_STRIP
        val ver = if (isDock) backdropHost.dockBackdropVersion else backdropHost.panelBackdropVersion

        if (ver > 0L) {
            getLocationInWindow(selfLoc)
            val scale = if (isDock) backdropHost.dockStripScale else backdropHost.panelScale
            val originX = if (isDock) {
                (selfLoc[0] - backdropHost.dockStripOriginX) * scale
            } else {
                (selfLoc[0] - backdropHost.panelOriginX) * scale
            }
            val originY = if (isDock) {
                max(0, selfLoc[1] - backdropHost.dockRefTopWindowY) * scale
            } else {
                (selfLoc[1] - backdropHost.panelOriginY) * scale
            }
            val key = "$ver:${originX.roundToInt()}:${originY.roundToInt()}:$width:$height:${currentStyle.hashCode()}"
            if (key != lastRenderedKey && !renderInFlight) {
                triggerAsyncRender(
                    key = key,
                    originX = originX,
                    originY = originY,
                    scale = scale,
                    styleSnapshot = currentStyle,
                    useBlurred = !isDock && currentStyle.useBlurredBackdrop && backdropHost.panelBlurredReady,
                )
            }
        } else if (isDock) {
            backdropHost.scheduleDockCapture(160L)
        }

        val bmp = displayBitmap
        if (bmp != null && !bmp.isRecycled) {
            dstRect.set(0, 0, width, height)
            canvas.drawBitmap(bmp, null, dstRect, bitmapPaint)
        } else {
            drawCrystalFallback(canvas, currentStyle)
        }
        super.onDraw(canvas)
    }

    private fun triggerAsyncRender(
        key: String,
        originX: Float,
        originY: Float,
        scale: Float,
        styleSnapshot: LiquidGlassStyle,
        useBlurred: Boolean,
    ) {
        renderInFlight = true
        val gen = renderGeneration.incrementAndGet()
        val density = resources.displayMetrics.density
        val outW = max(2, (width * scale).roundToInt())
        val outH = max(2, (height * scale).roundToInt())

        GlLiquidGlassEngine.renderTileAsync(
            samplingMode = styleSnapshot.samplingMode,
            outW = outW,
            outH = outH,
            originX = originX,
            originY = originY,
            style = styleSnapshot,
            densityScale = density * scale,
            useBlurred = useBlurred,
        ) { rendered ->
            post {
                renderInFlight = false
                if (!isAttachedToWindow || gen != renderGeneration.get()) return@post
                if (rendered != null) {
                    displayBitmap = rendered
                    lastRenderedKey = key
                    invalidate()
                }
            }
        }
    }

    /**
     * Ultra-clean lightweight crystal glass fallback painted during the first ~8ms while the
     * async PixelCopy + GPU shader tile finishes rendering (or if PixelCopy is unavailable).
     */
    private fun drawCrystalFallback(canvas: Canvas, s: LiquidGlassStyle) {
        val density = resources.displayMetrics.density
        val w = width.toFloat()
        val h = height.toFloat()
        val r = min(s.cornerRadiusDp * density, min(w, h) * 0.5f)
        fallbackRect.set(0f, 0f, w, h)

        val dark = (context.resources.configuration.uiMode and 0x30) == 0x20
        val fillColor = if (s.samplingMode == GlassSamplingMode.PANEL_FULL) {
            if (dark) Color.argb(214, 24, 29, 39) else Color.argb(226, 246, 249, 255)
        } else {
            if (dark) Color.argb(82, 28, 36, 52) else Color.argb(96, 245, 249, 255)
        }
        fallbackFillPaint.shader = null
        fallbackFillPaint.color = fillColor
        canvas.drawRoundRect(fallbackRect, r, r, fallbackFillPaint)

        val strokeW = max(1f, s.highlightWidthDp * density * 1.4f)
        fallbackRect.inset(strokeW * 0.5f, strokeW * 0.5f)
        fallbackRimPaint.strokeWidth = strokeW
        fallbackRimPaint.shader = LinearGradient(
            0f, 0f, w, h,
            intArrayOf(
                Color.argb(if (dark) 185 else 235, 255, 255, 255),
                Color.argb(if (dark) 48 else 82, 255, 255, 255),
                Color.argb(if (dark) 155 else 205, 255, 255, 255),
            ),
            floatArrayOf(0f, 0.5f, 1f),
            Shader.TileMode.CLAMP,
        )
        canvas.drawRoundRect(fallbackRect, max(0f, r - strokeW * 0.5f), max(0f, r - strokeW * 0.5f), fallbackRimPaint)
    }
}

/**
 * Shared 100%-async offscreen OpenGL ES 2.0 GPU renderer implementing macOS 26 Liquid Glass.
 * All GL calls execute strictly on [glThread]; the UI thread NEVER blocks waiting on GL.
 */
object GlLiquidGlassEngine {
    private val glThread = HandlerThread("LiquidGlassGL").apply { start() }
    internal val workerHandler = Handler(glThread.looper)

    private var initialized = false
    private var initFailed = false
    private var eglDisplay: EGLDisplay = EGL14.EGL_NO_DISPLAY
    private var eglContext: EGLContext = EGL14.EGL_NO_CONTEXT
    private var eglSurface: EGLSurface = EGL14.EGL_NO_SURFACE

    private var glassProgram = 0
    private var blurProgram = 0
    private var quadBuffer: FloatBuffer? = null

    private var dockStripTex = 0
    private var dockStripW = 0
    private var dockStripH = 0

    private var panelSharpTex = 0
    private var blurTempTex = 0
    private var panelBlurredTex = 0
    private var blurFbo = 0
    private var panelW = 0
    private var panelH = 0
    private var blurredAllocW = 0
    private var blurredAllocH = 0

    private var tileFbo = 0
    private var tileTex = 0
    private var tileAllocW = 0
    private var tileAllocH = 0
    private var readBuf: ByteBuffer? = null

    fun uploadDockStripAsync(bitmap: Bitmap, onDone: () -> Unit) {
        if (initFailed) {
            onDone()
            return
        }
        workerHandler.post {
            try {
                ensureInit()
                if (initialized && !bitmap.isRecycled) {
                    dockStripW = bitmap.width
                    dockStripH = bitmap.height
                    GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, dockStripTex)
                    GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, bitmap, 0)
                }
            } catch (_: Throwable) {
            } finally {
                onDone()
            }
        }
    }

    fun uploadPanelBackdropAsync(bitmap: Bitmap, blurPx: Float, onDone: () -> Unit) {
        if (initFailed) {
            onDone()
            return
        }
        workerHandler.post {
            try {
                ensureInit()
                if (initialized && !bitmap.isRecycled) {
                    uploadPanelBackdropOnGl(bitmap, blurPx)
                }
            } catch (_: Throwable) {
            } finally {
                onDone()
            }
        }
    }

    fun renderTileAsync(
        samplingMode: GlassSamplingMode,
        outW: Int,
        outH: Int,
        originX: Float,
        originY: Float,
        style: LiquidGlassStyle,
        densityScale: Float,
        useBlurred: Boolean,
        onRendered: (Bitmap?) -> Unit,
    ) {
        if (initFailed || outW <= 0 || outH <= 0) {
            onRendered(null)
            return
        }
        workerHandler.post {
            var result: Bitmap? = null
            try {
                ensureInit()
                if (initialized) {
                    val bw = if (samplingMode == GlassSamplingMode.DOCK_STRIP) dockStripW else panelW
                    val bh = if (samplingMode == GlassSamplingMode.DOCK_STRIP) dockStripH else panelH
                    if (bw > 0 && bh > 0) {
                        result = renderTileOnGl(samplingMode, bw, bh, outW, outH, originX, originY, style, densityScale, useBlurred)
                    }
                }
            } catch (_: Throwable) {
                result = null
            } finally {
                onRendered(result)
            }
        }
    }

    private fun ensureInit() {
        if (initialized || initFailed) return
        try {
            eglDisplay = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY)
            val version = IntArray(2)
            if (!EGL14.eglInitialize(eglDisplay, version, 0, version, 1)) {
                initFailed = true
                return
            }
            val attribList = intArrayOf(
                EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
                EGL14.EGL_SURFACE_TYPE, EGL14.EGL_PBUFFER_BIT,
                EGL14.EGL_RED_SIZE, 8,
                EGL14.EGL_GREEN_SIZE, 8,
                EGL14.EGL_BLUE_SIZE, 8,
                EGL14.EGL_ALPHA_SIZE, 8,
                EGL14.EGL_NONE
            )
            val configs = arrayOfNulls<EGLConfig>(1)
            val numConfigs = IntArray(1)
            EGL14.eglChooseConfig(eglDisplay, attribList, 0, configs, 0, 1, numConfigs, 0)
            val config = configs[0] ?: run { initFailed = true; return }
            eglContext = EGL14.eglCreateContext(
                eglDisplay, config, EGL14.EGL_NO_CONTEXT,
                intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE), 0,
            )
            eglSurface = EGL14.eglCreatePbufferSurface(
                eglDisplay, config,
                intArrayOf(EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE), 0,
            )
            if (!EGL14.eglMakeCurrent(eglDisplay, eglSurface, eglSurface, eglContext)) {
                initFailed = true
                return
            }

            val verts = floatArrayOf(
                -1f, -1f, 0f, 0f,
                 1f, -1f, 1f, 0f,
                -1f,  1f, 0f, 1f,
                 1f,  1f, 1f, 1f,
            )
            quadBuffer = ByteBuffer.allocateDirect(verts.size * 4).order(ByteOrder.nativeOrder()).asFloatBuffer().apply {
                put(verts)
                position(0)
            }

            glassProgram = buildProgram(VERTEX_SHADER, GLASS_FRAGMENT_SHADER)
            blurProgram = buildProgram(VERTEX_SHADER, BLUR_FRAGMENT_SHADER)
            if (glassProgram == 0 || blurProgram == 0) {
                initFailed = true
                return
            }

            val texIds = IntArray(5)
            GLES20.glGenTextures(5, texIds, 0)
            dockStripTex = texIds[0]
            panelSharpTex = texIds[1]
            blurTempTex = texIds[2]
            panelBlurredTex = texIds[3]
            tileTex = texIds[4]
            for (id in texIds) {
                GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, id)
                GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR)
                GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR)
                GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE)
                GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE)
            }
            val fbos = IntArray(2)
            GLES20.glGenFramebuffers(2, fbos, 0)
            blurFbo = fbos[0]
            tileFbo = fbos[1]
            initialized = true
        } catch (_: Throwable) {
            initFailed = true
        }
    }

    private fun uploadPanelBackdropOnGl(bitmap: Bitmap, blurPx: Float) {
        val w = bitmap.width
        val h = bitmap.height
        panelW = w
        panelH = h

        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, panelSharpTex)
        GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, bitmap, 0)

        if (w != blurredAllocW || h != blurredAllocH) {
            blurredAllocW = w
            blurredAllocH = h
            for (tex in intArrayOf(blurTempTex, panelBlurredTex)) {
                GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, tex)
                GLES20.glTexImage2D(GLES20.GL_TEXTURE_2D, 0, GLES20.GL_RGBA, w, h, 0, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, null)
            }
        }

        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, blurFbo)
        GLES20.glViewport(0, 0, w, h)
        GLES20.glUseProgram(blurProgram)
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
        GLES20.glUniform1i(GLES20.glGetUniformLocation(blurProgram, "uTex"), 0)

        val stepX = (blurPx / w.toFloat()) * 0.28f
        val stepY = (blurPx / h.toFloat()) * 0.28f

        GLES20.glFramebufferTexture2D(GLES20.GL_FRAMEBUFFER, GLES20.GL_COLOR_ATTACHMENT0, GLES20.GL_TEXTURE_2D, blurTempTex, 0)
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, panelSharpTex)
        GLES20.glUniform2f(GLES20.glGetUniformLocation(blurProgram, "uTexelStep"), stepX, 0f)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(blurProgram, "uDimAlpha"), 0f)
        drawQuad(blurProgram)

        GLES20.glFramebufferTexture2D(GLES20.GL_FRAMEBUFFER, GLES20.GL_COLOR_ATTACHMENT0, GLES20.GL_TEXTURE_2D, panelBlurredTex, 0)
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, blurTempTex)
        GLES20.glUniform2f(GLES20.glGetUniformLocation(blurProgram, "uTexelStep"), 0f, stepY)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(blurProgram, "uDimAlpha"), 0f)
        drawQuad(blurProgram)
    }

    private fun renderTileOnGl(
        samplingMode: GlassSamplingMode,
        backdropW: Int,
        backdropH: Int,
        outW: Int,
        outH: Int,
        originX: Float,
        originY: Float,
        style: LiquidGlassStyle,
        densityScale: Float,
        useBlurred: Boolean,
    ): Bitmap {
        if (outW > tileAllocW || outH > tileAllocH) {
            tileAllocW = max(outW, tileAllocW)
            tileAllocH = max(outH, tileAllocH)
            GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, tileTex)
            GLES20.glTexImage2D(GLES20.GL_TEXTURE_2D, 0, GLES20.GL_RGBA, tileAllocW, tileAllocH, 0, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, null)
        }

        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, tileFbo)
        GLES20.glFramebufferTexture2D(GLES20.GL_FRAMEBUFFER, GLES20.GL_COLOR_ATTACHMENT0, GLES20.GL_TEXTURE_2D, tileTex, 0)
        GLES20.glViewport(0, 0, outW, outH)
        GLES20.glClearColor(0f, 0f, 0f, 0f)
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT)

        val baseTex = when {
            samplingMode == GlassSamplingMode.DOCK_STRIP -> dockStripTex
            useBlurred -> panelBlurredTex
            else -> panelSharpTex
        }
        val sharpTex = if (samplingMode == GlassSamplingMode.DOCK_STRIP) dockStripTex else panelSharpTex

        GLES20.glUseProgram(glassProgram)
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, baseTex)
        GLES20.glUniform1i(GLES20.glGetUniformLocation(glassProgram, "uBackdrop"), 0)
        GLES20.glActiveTexture(GLES20.GL_TEXTURE1)
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, sharpTex)
        GLES20.glUniform1i(GLES20.glGetUniformLocation(glassProgram, "uSharpBackdrop"), 1)
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0)

        GLES20.glUniform2f(GLES20.glGetUniformLocation(glassProgram, "uBackdropSize"), backdropW.toFloat(), backdropH.toFloat())
        GLES20.glUniform2f(GLES20.glGetUniformLocation(glassProgram, "uTileOrigin"), originX, originY)
        GLES20.glUniform2f(GLES20.glGetUniformLocation(glassProgram, "uTileSize"), outW.toFloat(), outH.toFloat())
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uCornerRadius"), style.cornerRadiusDp * densityScale)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uRefractionHeight"), style.refractionHeightDp * densityScale)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uRefractionAmount"), style.refractionAmountDp * densityScale)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uDepthEffect"), style.depthEffect)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uChromaticAberration"), style.chromaticAberration)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uVibrancy"), style.vibrancy)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uBrightnessBoost"), style.brightnessBoost)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uRimCaustic"), style.rimCausticStrength)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uMicroBlur"), style.microBlurDp * densityScale)
        GLES20.glUniform4f(
            GLES20.glGetUniformLocation(glassProgram, "uTintColor"),
            Color.red(style.tintColor) / 255f,
            Color.green(style.tintColor) / 255f,
            Color.blue(style.tintColor) / 255f,
            Color.alpha(style.tintColor) / 255f,
        )
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uHighlightAngle"), (style.highlightAngleDeg * PI / 180.0).toFloat())
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uHighlightFalloff"), style.highlightFalloff)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uHighlightIntensity"), style.highlightIntensity)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uRimBaseAlpha"), style.rimBaseAlpha)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uHighlightWidth"), max(0.80f, style.highlightWidthDp * densityScale))
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uInnerShadowAlpha"), style.innerShadowAlpha)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uInteriorOpacity"), style.interiorOpacity.coerceIn(0f, 1f))
        GLES20.glUniform1f(GLES20.glGetUniformLocation(glassProgram, "uBevelOpacity"), style.bevelOpacity.coerceIn(0f, 1f))

        drawQuad(glassProgram)

        val needBytes = outW * outH * 4
        val buf = readBuf?.takeIf { it.capacity() >= needBytes }
            ?: ByteBuffer.allocateDirect(needBytes).order(ByteOrder.nativeOrder()).also { readBuf = it }
        buf.rewind()
        buf.limit(needBytes)
        GLES20.glReadPixels(0, 0, outW, outH, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, buf)
        buf.rewind()

        // Immutable fresh bitmap per async render so UI/RenderThread never races with GL thread.
        val bmp = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
        bmp.copyPixelsFromBuffer(buf)
        return bmp
    }

    private fun drawQuad(program: Int) {
        val buf = quadBuffer ?: return
        val posLoc = GLES20.glGetAttribLocation(program, "aPos")
        val uvLoc = GLES20.glGetAttribLocation(program, "aUv")
        buf.position(0)
        GLES20.glEnableVertexAttribArray(posLoc)
        GLES20.glVertexAttribPointer(posLoc, 2, GLES20.GL_FLOAT, false, 16, buf)
        buf.position(2)
        GLES20.glEnableVertexAttribArray(uvLoc)
        GLES20.glVertexAttribPointer(uvLoc, 2, GLES20.GL_FLOAT, false, 16, buf)
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
        GLES20.glDisableVertexAttribArray(posLoc)
        GLES20.glDisableVertexAttribArray(uvLoc)
    }

    private fun buildProgram(vsSrc: String, fsSrc: String): Int {
        val vs = compileShader(GLES20.GL_VERTEX_SHADER, vsSrc)
        val fs = compileShader(GLES20.GL_FRAGMENT_SHADER, fsSrc)
        if (vs == 0 || fs == 0) return 0
        val prog = GLES20.glCreateProgram()
        GLES20.glAttachShader(prog, vs)
        GLES20.glAttachShader(prog, fs)
        GLES20.glLinkProgram(prog)
        val status = IntArray(1)
        GLES20.glGetProgramiv(prog, GLES20.GL_LINK_STATUS, status, 0)
        GLES20.glDeleteShader(vs)
        GLES20.glDeleteShader(fs)
        if (status[0] == 0) {
            GLES20.glDeleteProgram(prog)
            return 0
        }
        return prog
    }

    private fun compileShader(type: Int, src: String): Int {
        val id = GLES20.glCreateShader(type)
        GLES20.glShaderSource(id, src)
        GLES20.glCompileShader(id)
        val status = IntArray(1)
        GLES20.glGetShaderiv(id, GLES20.GL_COMPILE_STATUS, status, 0)
        if (status[0] == 0) {
            GLES20.glDeleteShader(id)
            return 0
        }
        return id
    }

    private const val VERTEX_SHADER = """
        attribute vec2 aPos;
        attribute vec2 aUv;
        varying vec2 vUv;
        void main() {
            vUv = aUv;
            gl_Position = vec4(aPos, 0.0, 1.0);
        }
    """

    private const val BLUR_FRAGMENT_SHADER = """
        precision mediump float;
        uniform sampler2D uTex;
        uniform vec2 uTexelStep;
        uniform float uDimAlpha;
        varying vec2 vUv;
        void main() {
            vec4 c = texture2D(uTex, vUv) * 0.227027;
            c += texture2D(uTex, clamp(vUv + uTexelStep * 1.0, 0.001, 0.999)) * 0.1945946;
            c += texture2D(uTex, clamp(vUv - uTexelStep * 1.0, 0.001, 0.999)) * 0.1945946;
            c += texture2D(uTex, clamp(vUv + uTexelStep * 2.0, 0.001, 0.999)) * 0.1216216;
            c += texture2D(uTex, clamp(vUv - uTexelStep * 2.0, 0.001, 0.999)) * 0.1216216;
            c += texture2D(uTex, clamp(vUv + uTexelStep * 3.0, 0.001, 0.999)) * 0.054054;
            c += texture2D(uTex, clamp(vUv - uTexelStep * 3.0, 0.001, 0.999)) * 0.054054;
            c += texture2D(uTex, clamp(vUv + uTexelStep * 4.0, 0.001, 0.999)) * 0.016216;
            c += texture2D(uTex, clamp(vUv - uTexelStep * 4.0, 0.001, 0.999)) * 0.016216;
            c.rgb *= (1.0 - uDimAlpha);
            gl_FragColor = vec4(c.rgb, 1.0);
        }
    """

    private const val GLASS_FRAGMENT_SHADER = """
        precision highp float;
        uniform sampler2D uBackdrop;
        uniform sampler2D uSharpBackdrop;
        uniform vec2 uBackdropSize;
        uniform vec2 uTileOrigin;
        uniform vec2 uTileSize;
        uniform float uCornerRadius;
        uniform float uRefractionHeight;
        uniform float uRefractionAmount;
        uniform float uDepthEffect;
        uniform float uChromaticAberration;
        uniform float uVibrancy;
        uniform float uBrightnessBoost;
        uniform float uRimCaustic;
        uniform float uMicroBlur;
        uniform vec4 uTintColor;
        uniform float uHighlightAngle;
        uniform float uHighlightFalloff;
        uniform float uHighlightIntensity;
        uniform float uRimBaseAlpha;
        uniform float uHighlightWidth;
        uniform float uInnerShadowAlpha;
        uniform float uInteriorOpacity;
        uniform float uBevelOpacity;

        varying vec2 vUv;

        float sdRoundedRect(vec2 p, vec2 halfSize, float r) {
            vec2 q = abs(p) - (halfSize - vec2(r));
            float outside = length(max(q, 0.0)) - r;
            float inside = min(max(q.x, q.y), 0.0);
            return outside + inside;
        }

        vec2 gradSdRoundedRect(vec2 p, vec2 halfSize, float r) {
            vec2 q = abs(p) - (halfSize - vec2(r));
            vec2 s = vec2(p.x >= 0.0 ? 1.0 : -1.0, p.y >= 0.0 ? 1.0 : -1.0);
            if (q.x >= 0.0 || q.y >= 0.0) {
                vec2 m = max(q, 0.0);
                float len = max(length(m), 0.0001);
                return s * (m / len);
            } else {
                float gx = step(q.y, q.x);
                return s * vec2(gx, 1.0 - gx);
            }
        }

        float circleMap(float x) {
            float c = clamp(x, 0.0, 0.9999);
            return 1.0 - sqrt(1.0 - c * c);
        }

        vec4 sampleMixed(vec2 pxCoord, float sharpMix) {
            vec2 uv = clamp(pxCoord / uBackdropSize, vec2(0.001), vec2(0.999));
            vec4 baseCol;
            if (uMicroBlur <= 0.1) {
                baseCol = texture2D(uBackdrop, uv);
            } else {
                vec2 o = vec2(uMicroBlur) / uBackdropSize;
                vec4 sum = texture2D(uBackdrop, uv) * 0.28;
                sum += texture2D(uBackdrop, clamp(uv + vec2( o.x,  0.0), 0.001, 0.999)) * 0.11;
                sum += texture2D(uBackdrop, clamp(uv + vec2(-o.x,  0.0), 0.001, 0.999)) * 0.11;
                sum += texture2D(uBackdrop, clamp(uv + vec2( 0.0,  o.y), 0.001, 0.999)) * 0.11;
                sum += texture2D(uBackdrop, clamp(uv + vec2( 0.0, -o.y), 0.001, 0.999)) * 0.11;
                sum += texture2D(uBackdrop, clamp(uv + vec2( o.x,  o.y) * 0.707, 0.001, 0.999)) * 0.07;
                sum += texture2D(uBackdrop, clamp(uv + vec2(-o.x,  o.y) * 0.707, 0.001, 0.999)) * 0.07;
                sum += texture2D(uBackdrop, clamp(uv + vec2( o.x, -o.y) * 0.707, 0.001, 0.999)) * 0.07;
                sum += texture2D(uBackdrop, clamp(uv + vec2(-o.x, -o.y) * 0.707, 0.001, 0.999)) * 0.07;
                baseCol = sum;
            }
            if (sharpMix > 0.01) {
                vec4 crispCol = texture2D(uSharpBackdrop, uv);
                return mix(baseCol, crispCol, sharpMix);
            }
            return baseCol;
        }

        void main() {
            vec2 localCoord = vUv * uTileSize;
            vec2 halfSize = uTileSize * 0.5;
            vec2 centered = localCoord - halfSize;
            float r = min(uCornerRadius, min(halfSize.x, halfSize.y));

            float sd = sdRoundedRect(centered, halfSize, r);
            float shapeMask = smoothstep(0.75, -0.75, sd);
            if (shapeMask <= 0.001) {
                gl_FragColor = vec4(0.0);
                return;
            }

            vec2 screenCoord = uTileOrigin + localCoord;
            float gradRadius = min(r * 1.5, min(halfSize.x, halfSize.y));
            vec2 sdfGrad = gradSdRoundedRect(centered, halfSize, gradRadius);

            vec4 color;
            float rimT = 0.0;
            if (-sd >= uRefractionHeight || uRefractionHeight <= 0.5) {
                color = sampleMixed(screenCoord, 0.0);
            } else {
                float clampedSd = min(sd, 0.0);
                rimT = clamp(1.0 - (-clampedSd) / uRefractionHeight, 0.0, 1.0);
                float d = circleMap(rimT) * (-uRefractionAmount);
                vec2 radial = length(centered) > 0.001 ? normalize(centered) : vec2(0.0);
                vec2 grad = normalize(sdfGrad + uDepthEffect * radial);
                vec2 refracted = screenCoord + d * grad;
                float bevelCrisp = pow(rimT, 1.15) * 0.92;

                if (uChromaticAberration > 0.001) {
                    float cornerTerm = (centered.x * centered.y) / max(halfSize.x * halfSize.y, 1.0);
                    float diagNorm = (centered.x + centered.y) / max(halfSize.x + halfSize.y, 1.0);
                    float smoothDir = smoothstep(-0.25, 0.25, diagNorm) * 2.0 - 1.0;
                    float dispMag = uChromaticAberration * (0.55 * cornerTerm + 0.35 * rimT * rimT * smoothDir);
                    vec2 disp = d * grad * dispMag;

                    vec4 c = vec4(0.0);
                    vec4 red    = sampleMixed(refracted + disp, bevelCrisp);
                    c.r += red.r / 3.5; c.a += red.a / 7.0;
                    vec4 orange = sampleMixed(refracted + disp * (2.0 / 3.0), bevelCrisp);
                    c.r += orange.r / 3.5; c.g += orange.g / 7.0; c.a += orange.a / 7.0;
                    vec4 yellow = sampleMixed(refracted + disp * (1.0 / 3.0), bevelCrisp);
                    c.r += yellow.r / 3.5; c.g += yellow.g / 3.5; c.a += yellow.a / 7.0;
                    vec4 green  = sampleMixed(refracted, bevelCrisp);
                    c.g += green.g / 3.5; c.a += green.a / 7.0;
                    vec4 cyan   = sampleMixed(refracted - disp * (1.0 / 3.0), bevelCrisp);
                    c.g += cyan.g / 3.5; c.b += cyan.b / 3.0; c.a += cyan.a / 7.0;
                    vec4 blue   = sampleMixed(refracted - disp * (2.0 / 3.0), bevelCrisp);
                    c.b += blue.b / 3.0; c.a += blue.a / 7.0;
                    vec4 purple = sampleMixed(refracted - disp, bevelCrisp);
                    c.r += purple.r / 7.0; c.b += purple.b / 3.0; c.a += purple.a / 7.0;
                    color = c;
                } else {
                    color = sampleMixed(refracted, bevelCrisp);
                }
            }

            // macOS 26 vibrancy & luminous backlit crystal glass lift
            float luma = dot(color.rgb, vec3(0.213, 0.715, 0.072));
            color.rgb = clamp(mix(vec3(luma), color.rgb, uVibrancy) + vec3(uBrightnessBoost), 0.0, 1.0);

            if (uRimCaustic > 0.001 && rimT > 0.0) {
                float caustic = pow(rimT, 2.2) * uRimCaustic;
                color.rgb = clamp(color.rgb * (1.0 + caustic * 1.45) + vec3(caustic * 0.20), 0.0, 1.0);
            }

            color.rgb = mix(color.rgb, uTintColor.rgb, uTintColor.a);

            if (uInnerShadowAlpha > 0.001 && -sd < uRefractionHeight * 0.35) {
                float sRim = 1.0 - clamp((-sd) / (uRefractionHeight * 0.35), 0.0, 1.0);
                color.rgb *= (1.0 - sRim * sRim * uInnerShadowAlpha);
            }

            float rimGlow = 0.0;
            if (uHighlightIntensity > 0.001 && -sd <= uHighlightWidth * 2.2) {
                float rimMask = 1.0 - smoothstep(0.0, uHighlightWidth * 0.90, abs(sd + uHighlightWidth * 0.42));
                vec2 lightDir = vec2(cos(uHighlightAngle), sin(uHighlightAngle));
                float ndotl = dot(sdfGrad, lightDir);
                float spec = pow(abs(ndotl), uHighlightFalloff) * uHighlightIntensity;
                rimGlow = clamp((uRimBaseAlpha + spec) * rimMask, 0.0, 0.96);
            }

            // True crystal transparency in Dock interior + luminous refractive bevel + Porter-Duff premultiplied rim!
            float rimBlend = pow(rimT, 1.35);
            float baseAlpha = mix(uInteriorOpacity, uBevelOpacity, rimBlend);
            float outAlpha = clamp(rimGlow + baseAlpha * (1.0 - rimGlow), 0.0, 1.0) * shapeMask;
            vec3 premulRgb = (color.rgb * baseAlpha * (1.0 - rimGlow) + vec3(1.0) * rimGlow) * shapeMask;
            gl_FragColor = vec4(clamp(premulRgb, 0.0, outAlpha), outAlpha);
        }
    """
}
