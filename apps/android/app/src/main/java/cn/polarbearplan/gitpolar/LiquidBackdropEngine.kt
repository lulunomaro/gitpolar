package cn.polarbearplan.gitpolar

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.Outline
import android.graphics.Paint
import android.graphics.Path
import android.graphics.Rect
import android.graphics.RectF
import android.graphics.RenderEffect
import android.graphics.RenderNode
import android.graphics.RuntimeShader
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
import android.os.SystemClock
import android.view.View
import android.view.ViewOutlineProvider
import android.widget.FrameLayout
import androidx.annotation.RequiresApi
import java.lang.ref.WeakReference
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.math.PI
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Optical macOS 26 Liquid Glass parameters:
 * - Crisp unblurred screen outside the glass; smooth optical diffusion inside glass
 * - Clean tight convex perimeter refraction with luminous edge caustic glow
 * - Refined subtle 7-band chromatic dispersion (jewel-like prism, never muddy)
 * - Silky thin macOS double-arc diagonal Fresnel specular rim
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
)

/**
 * Captures the live underlying content (Aurora + WebView) WITHOUT blurring the visible background,
 * while preparing a clean silky GPU-blurred backdrop texture strictly for floating macOS glass tiles.
 */
class LiquidBackdropHost(context: Context) : FrameLayout(context) {
    private val listeners = mutableListOf<WeakReference<LiquidGlassView>>()
    private var captureBitmap: Bitmap? = null
    private var captureCanvas: Canvas? = null
    private var backdropRenderNode: RenderNode? = if (Build.VERSION.SDK_INT >= 33) RenderNode("LiquidBackdropHost") else null

    @Volatile
    var backdropVersion: Long = 0L
        private set

    @Volatile
    var captureScale: Float = 0.75f
        private set

    @Volatile
    var blurredReady: Boolean = false
        private set

    private var lastCaptureMs = 0L
    private var pendingCapture = false
    private var isCapturing = false
    private var interiorBlurDp = 1.5f

    private val throttledCapture = Runnable {
        pendingCapture = false
        captureNow(prepareBlurred = false)
    }

    fun register(view: LiquidGlassView) {
        listeners.removeAll { it.get() == null || it.get() === view }
        listeners += WeakReference(view)
    }

    fun unregister(view: LiquidGlassView) {
        listeners.removeAll { it.get() == null || it.get() === view }
    }

    /**
     * macOS 26 style: keep the underlying screen 100% SHARP & unblurred outside the glass tiles,
     * and only prepare the smooth interior glass diffusion texture on the GPU.
     */
    fun prepareControlCenterBackdrop(blurDp: Float = 1.5f) {
        interiorBlurDp = blurDp
        if (Build.VERSION.SDK_INT >= 31) {
            setRenderEffect(null)
        }
        captureNow(prepareBlurred = true)
    }

    fun scheduleCapture(delayMs: Long = 16L) {
        if (pendingCapture) return
        val elapsed = SystemClock.uptimeMillis() - lastCaptureMs
        val wait = if (elapsed >= delayMs) 0L else (delayMs - elapsed)
        pendingCapture = true
        postDelayed(throttledCapture, wait)
    }

    fun captureNow(prepareBlurred: Boolean = true) {
        if (isCapturing || width <= 0 || height <= 0) return
        isCapturing = true
        lastCaptureMs = SystemClock.uptimeMillis()
        try {
            if (Build.VERSION.SDK_INT >= 33) {
                recordHardwareNode()
            }
            val scale = captureScale
            val bw = max(1, (width * scale).roundToInt())
            val bh = max(1, (height * scale).roundToInt())
            val bmp = captureBitmap?.takeIf { it.width == bw && it.height == bh && !it.isRecycled }
                ?: Bitmap.createBitmap(bw, bh, Bitmap.Config.ARGB_8888).also {
                    captureBitmap?.recycle()
                    captureBitmap = it
                    captureCanvas = Canvas(it)
                }
            val canvas = captureCanvas ?: Canvas(bmp).also { captureCanvas = it }
            canvas.save()
            canvas.scale(scale, scale)
            draw(canvas)
            canvas.restore()

            val blurPx = if (prepareBlurred) interiorBlurDp * resources.displayMetrics.density * scale else 0f
            GlLiquidGlassEngine.uploadBackdrop(bmp, prepareBlurred, blurPx, 0f)
            blurredReady = prepareBlurred
            backdropVersion++
            notifyListeners()
        } catch (_: Throwable) {
        } finally {
            isCapturing = false
        }
    }

    @RequiresApi(33)
    private fun recordHardwareNode() {
        val node = backdropRenderNode ?: return
        if (width <= 0 || height <= 0) return
        node.setPosition(0, 0, width, height)
        val rec = node.beginRecording(width, height)
        try {
            draw(rec)
        } finally {
            node.endRecording()
        }
    }

    @RequiresApi(33)
    internal fun getHardwareNode(): RenderNode? = backdropRenderNode

    private fun notifyListeners() {
        val iter = listeners.iterator()
        while (iter.hasNext()) {
            val v = iter.next().get()
            if (v == null) iter.remove() else v.onBackdropUpdated()
        }
    }

    override fun onLayout(changed: Boolean, left: Int, top: Int, right: Int, bottom: Int) {
        super.onLayout(changed, left, top, right, bottom)
        if (changed && width > 0 && height > 0) {
            post { captureNow(prepareBlurred = true) }
        }
    }
}

/**
 * Real optical macOS 26 Liquid Glass container view (AGSL RuntimeShader on API 33+,
 * 1:1 OpenGL ES 2.0/3.0 GPU fragment shader on API 26–32 including MuMu 12).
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
                lastRenderedVersion = -1L
                applyOutlineAndElevation()
                invalidate()
            }
        }

    private val bitmapPaint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private val hostLoc = IntArray(2)
    private val selfLoc = IntArray(2)
    private var cachedGlassBitmap: Bitmap? = null
    private var lastRenderedVersion = -1L
    private var lastOriginX = Int.MIN_VALUE
    private var lastOriginY = Int.MIN_VALUE
    private var lastW = -1
    private var lastH = -1

    private var agslNode: RenderNode? = if (Build.VERSION.SDK_INT >= 33) RenderNode("LiquidGlassTile") else null
    private var agslRefractionShader: RuntimeShader? = null
    private var agslHighlightShader: RuntimeShader? = null
    private val agslHighlightPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val clipPath = Path()
    private val rectF = RectF()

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
                outline.alpha = if (style.elevationDp > 0f) 0.24f else 0f
            }
        }
        clipToOutline = false
        if (Build.VERSION.SDK_INT >= 28) {
            outlineAmbientShadowColor = Color.argb(30, 8, 16, 32)
            outlineSpotShadowColor = Color.argb(54, 8, 16, 32)
        }
        invalidateOutline()
    }

    fun onBackdropUpdated() {
        lastRenderedVersion = -1L
        invalidate()
    }

    fun invalidateGlass() {
        lastRenderedVersion = -1L
        invalidate()
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        backdropHost.register(this)
        if (backdropHost.backdropVersion == 0L) {
            backdropHost.post { backdropHost.captureNow() }
        }
    }

    override fun onDetachedFromWindow() {
        backdropHost.unregister(this)
        cachedGlassBitmap?.recycle()
        cachedGlassBitmap = null
        super.onDetachedFromWindow()
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        super.onSizeChanged(w, h, oldw, oldh)
        lastRenderedVersion = -1L
        invalidateOutline()
    }

    override fun onDraw(canvas: Canvas) {
        if (width <= 0 || height <= 0) {
            super.onDraw(canvas)
            return
        }
        backdropHost.getLocationInWindow(hostLoc)
        getLocationInWindow(selfLoc)
        val relX = selfLoc[0] - hostLoc[0]
        val relY = selfLoc[1] - hostLoc[1]

        if (Build.VERSION.SDK_INT >= 33 && canvas.isHardwareAccelerated && drawNativeAgsl(canvas, relX.toFloat(), relY.toFloat())) {
            super.onDraw(canvas)
            return
        }

        drawGlGlass(canvas, relX, relY)
        super.onDraw(canvas)
    }

    private fun drawGlGlass(canvas: Canvas, relX: Int, relY: Int) {
        val ver = backdropHost.backdropVersion
        if (ver <= 0L) {
            backdropHost.scheduleCapture(0L)
            return
        }
        val needRender = cachedGlassBitmap == null ||
            cachedGlassBitmap?.isRecycled == true ||
            ver != lastRenderedVersion ||
            relX != lastOriginX ||
            relY != lastOriginY ||
            width != lastW ||
            height != lastH

        if (needRender) {
            val scale = backdropHost.captureScale
            val density = resources.displayMetrics.density
            val outW = max(1, (width * scale).roundToInt())
            val outH = max(1, (height * scale).roundToInt())
            val reuse = cachedGlassBitmap?.takeIf { it.width == outW && it.height == outH && !it.isRecycled }
            val rendered = GlLiquidGlassEngine.renderTile(
                reuseBitmap = reuse,
                outW = outW,
                outH = outH,
                originX = relX * scale,
                originY = relY * scale,
                style = style,
                densityScale = density * scale,
                useBlurred = style.useBlurredBackdrop && backdropHost.blurredReady,
            )
            if (rendered != null) {
                if (cachedGlassBitmap != null && cachedGlassBitmap !== rendered) {
                    cachedGlassBitmap?.recycle()
                }
                cachedGlassBitmap = rendered
                lastRenderedVersion = ver
                lastOriginX = relX
                lastOriginY = relY
                lastW = width
                lastH = height
            }
        }

        cachedGlassBitmap?.takeIf { !it.isRecycled }?.let { bmp ->
            canvas.drawBitmap(bmp, null, Rect(0, 0, width, height), bitmapPaint)
        }
    }

    @RequiresApi(33)
    private fun drawNativeAgsl(canvas: Canvas, relX: Float, relY: Float): Boolean {
        val hostNode = backdropHost.getHardwareNode() ?: return false
        val tileNode = agslNode ?: return false
        val density = resources.displayMetrics.density
        val w = width.toFloat()
        val h = height.toFloat()
        val r = min(style.cornerRadiusDp * density, min(w, h) * 0.5f)

        val shader = agslRefractionShader ?: RuntimeShader(AGSL_REFRACTION_DISPERSION).also {
            agslRefractionShader = it
        }
        shader.setFloatUniform("size", w, h)
        shader.setFloatUniform("cornerRadius", r)
        shader.setFloatUniform("refractionHeight", style.refractionHeightDp * density)
        shader.setFloatUniform("refractionAmount", -style.refractionAmountDp * density)
        shader.setFloatUniform("depthEffect", style.depthEffect)
        shader.setFloatUniform("chromaticAberration", style.chromaticAberration)
        shader.setFloatUniform("rimCaustic", style.rimCausticStrength)

        var effect: RenderEffect = RenderEffect.createRuntimeShaderEffect(shader, "content")

        val cm = ColorMatrix().apply { setSaturation(style.vibrancy) }
        val lift = style.brightnessBoost * 255f
        val liftMatrix = ColorMatrix(
            floatArrayOf(
                1f, 0f, 0f, 0f, lift,
                0f, 1f, 0f, 0f, lift,
                0f, 0f, 1f, 0f, lift,
                0f, 0f, 0f, 1f, 0f,
            )
        )
        cm.postConcat(liftMatrix)
        val vibrancyEffect = RenderEffect.createColorFilterEffect(ColorMatrixColorFilter(cm))
        effect = RenderEffect.createChainEffect(vibrancyEffect, effect)

        val blurDp = if (style.useBlurredBackdrop) 1.5f else style.microBlurDp
        if (blurDp > 0.1f) {
            val blurPx = blurDp * density
            val blurEffect = RenderEffect.createBlurEffect(blurPx, blurPx, Shader.TileMode.CLAMP)
            effect = RenderEffect.createChainEffect(effect, blurEffect)
        }

        tileNode.setPosition(0, 0, width, height)
        tileNode.setRenderEffect(effect)
        val rec = tileNode.beginRecording(width, height)
        try {
            rec.translate(-relX, -relY)
            rec.drawRenderNode(hostNode)
        } finally {
            tileNode.endRecording()
        }

        rectF.set(0f, 0f, w, h)
        clipPath.reset()
        clipPath.addRoundRect(rectF, r, r, Path.Direction.CW)

        canvas.save()
        canvas.clipPath(clipPath)
        canvas.drawRenderNode(tileNode)

        if (Color.alpha(style.tintColor) > 0) {
            canvas.drawColor(style.tintColor)
        }

        val hShader = agslHighlightShader ?: RuntimeShader(AGSL_HIGHLIGHT).also {
            agslHighlightShader = it
        }
        hShader.setFloatUniform("size", w, h)
        hShader.setFloatUniform("cornerRadius", r)
        hShader.setFloatUniform("angle", (style.highlightAngleDeg * PI / 180.0).toFloat())
        hShader.setFloatUniform("falloff", style.highlightFalloff)
        hShader.setFloatUniform("intensity", style.highlightIntensity)
        hShader.setFloatUniform("baseAlpha", style.rimBaseAlpha)
        agslHighlightPaint.shader = hShader
        agslHighlightPaint.strokeWidth = max(1.0f, style.highlightWidthDp * density * 1.6f)
        canvas.drawRoundRect(rectF, r, r, agslHighlightPaint)
        canvas.restore()
        return true
    }

    companion object {
        private const val AGSL_REFRACTION_DISPERSION = """
            uniform shader content;
            uniform float2 size;
            uniform float cornerRadius;
            uniform float refractionHeight;
            uniform float refractionAmount;
            uniform float depthEffect;
            uniform float chromaticAberration;
            uniform float rimCaustic;

            float sdRoundedRect(float2 p, float2 halfSize, float r) {
                float2 q = abs(p) - (halfSize - float2(r));
                return length(max(q, 0.0)) - r + min(max(q.x, q.y), 0.0);
            }

            float2 gradSdRoundedRect(float2 p, float2 halfSize, float r) {
                float2 q = abs(p) - (halfSize - float2(r));
                if (q.x >= 0.0 || q.y >= 0.0) {
                    return sign(p) * normalize(max(q, 0.0001));
                } else {
                    float gx = step(q.y, q.x);
                    return sign(p) * float2(gx, 1.0 - gx);
                }
            }

            float circleMap(float x) {
                float c = clamp(x, 0.0, 0.9999);
                return 1.0 - sqrt(1.0 - c * c);
            }

            half4 main(float2 coord) {
                float2 halfSize = size * 0.5;
                float2 centered = coord - halfSize;
                float sd = sdRoundedRect(centered, halfSize, cornerRadius);
                if (-sd >= refractionHeight || refractionHeight <= 0.5) {
                    return content.eval(coord);
                }
                float clampedSd = min(sd, 0.0);
                float rimT = clamp(1.0 - (-clampedSd) / refractionHeight, 0.0, 1.0);
                float d = circleMap(rimT) * refractionAmount;
                float gradRadius = min(cornerRadius * 1.5, min(halfSize.x, halfSize.y));
                float2 radial = length(centered) > 0.001 ? normalize(centered) : float2(0.0);
                float2 grad = normalize(gradSdRoundedRect(centered, halfSize, gradRadius) + depthEffect * radial);
                float2 refracted = coord + d * grad;

                half4 col;
                if (chromaticAberration <= 0.001) {
                    col = content.eval(refracted);
                } else {
                    float cornerTerm = (centered.x * centered.y) / max(halfSize.x * halfSize.y, 1.0);
                    float diagNorm = (centered.x + centered.y) / max(halfSize.x + halfSize.y, 1.0);
                    float smoothDir = smoothstep(-0.25, 0.25, diagNorm) * 2.0 - 1.0;
                    float dispMag = chromaticAberration * (0.55 * cornerTerm + 0.35 * rimT * rimT * smoothDir);
                    float2 disp = d * grad * dispMag;

                    half4 c = half4(0.0);
                    half4 red = content.eval(refracted + disp);
                    c.r += red.r / 3.5; c.a += red.a / 7.0;
                    half4 orange = content.eval(refracted + disp * (2.0 / 3.0));
                    c.r += orange.r / 3.5; c.g += orange.g / 7.0; c.a += orange.a / 7.0;
                    half4 yellow = content.eval(refracted + disp * (1.0 / 3.0));
                    c.r += yellow.r / 3.5; c.g += yellow.g / 3.5; c.a += yellow.a / 7.0;
                    half4 green = content.eval(refracted);
                    c.g += green.g / 3.5; c.a += green.a / 7.0;
                    half4 cyan = content.eval(refracted - disp * (1.0 / 3.0));
                    c.g += cyan.g / 3.5; c.b += cyan.b / 3.0; c.a += cyan.a / 7.0;
                    half4 blue = content.eval(refracted - disp * (2.0 / 3.0));
                    c.b += blue.b / 3.0; c.a += blue.a / 7.0;
                    half4 purple = content.eval(refracted - disp);
                    c.r += purple.r / 7.0; c.b += purple.b / 3.0; c.a += purple.a / 7.0;
                    col = c;
                }
                float caustic = pow(rimT, 2.2) * rimCaustic;
                col.rgb = clamp(col.rgb * (1.0 + caustic * 1.4) + half3(caustic * 0.22), 0.0, 1.0);
                return col;
            }
        """

        private const val AGSL_HIGHLIGHT = """
            uniform float2 size;
            uniform float cornerRadius;
            uniform float angle;
            uniform float falloff;
            uniform float intensity;
            uniform float baseAlpha;

            float2 gradSdRoundedRect(float2 p, float2 halfSize, float r) {
                float2 q = abs(p) - (halfSize - float2(r));
                if (q.x >= 0.0 || q.y >= 0.0) {
                    return sign(p) * normalize(max(q, 0.0001));
                } else {
                    float gx = step(q.y, q.x);
                    return sign(p) * float2(gx, 1.0 - gx);
                }
            }

            half4 main(float2 coord) {
                float2 halfSize = size * 0.5;
                float2 centered = coord - halfSize;
                float gradRadius = min(cornerRadius * 1.5, min(halfSize.x, halfSize.y));
                float2 grad = gradSdRoundedRect(centered, halfSize, gradRadius);
                float d = dot(grad, float2(cos(angle), sin(angle)));
                float a = clamp(baseAlpha + pow(abs(d), falloff) * intensity, 0.0, 1.0);
                return half4(1.0, 1.0, 1.0, a);
            }
        """
    }
}

/**
 * Shared offscreen OpenGL ES 2.0/3.0 GPU renderer implementing macOS 26 Liquid Glass:
 * sharp backdrop + silky blurred interior + tight luminous edge refraction +
 * refined 7-band chromatic dispersion + double-arc Fresnel specular bevel.
 */
object GlLiquidGlassEngine {
    private val glThread = HandlerThread("LiquidGlassGL").apply { start() }
    private val glHandler = Handler(glThread.looper)

    private var initialized = false
    private var initFailed = false
    private var eglDisplay: EGLDisplay = EGL14.EGL_NO_DISPLAY
    private var eglContext: EGLContext = EGL14.EGL_NO_CONTEXT
    private var eglSurface: EGLSurface = EGL14.EGL_NO_SURFACE

    private var glassProgram = 0
    private var blurProgram = 0
    private var quadBuffer: FloatBuffer? = null

    private var sharpTex = 0
    private var blurTempTex = 0
    private var blurredTex = 0
    private var blurFbo = 0
    private var backdropW = 0
    private var backdropH = 0
    private var blurredAllocW = 0
    private var blurredAllocH = 0

    private var tileFbo = 0
    private var tileTex = 0
    private var tileAllocW = 0
    private var tileAllocH = 0
    private var readBuf: ByteBuffer? = null

    fun uploadBackdrop(bitmap: Bitmap, prepareBlurred: Boolean, blurPx: Float, dimAlpha: Float) {
        if (initFailed) return
        val latch = CountDownLatch(1)
        glHandler.post {
            try {
                ensureInit()
                if (initialized && !bitmap.isRecycled) {
                    uploadBackdropOnGl(bitmap, prepareBlurred, blurPx, dimAlpha)
                }
            } catch (_: Throwable) {
            } finally {
                latch.countDown()
            }
        }
        latch.await(120, TimeUnit.MILLISECONDS)
    }

    fun renderTile(
        reuseBitmap: Bitmap?,
        outW: Int,
        outH: Int,
        originX: Float,
        originY: Float,
        style: LiquidGlassStyle,
        densityScale: Float,
        useBlurred: Boolean,
    ): Bitmap? {
        if (initFailed || outW <= 0 || outH <= 0) return null
        var result: Bitmap? = null
        val latch = CountDownLatch(1)
        glHandler.post {
            try {
                ensureInit()
                if (initialized && backdropW > 0 && backdropH > 0) {
                    result = renderTileOnGl(reuseBitmap, outW, outH, originX, originY, style, densityScale, useBlurred)
                }
            } catch (_: Throwable) {
            } finally {
                latch.countDown()
            }
        }
        latch.await(100, TimeUnit.MILLISECONDS)
        return result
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
                intArrayOf(EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE), 0
            )
            eglSurface = EGL14.eglCreatePbufferSurface(
                eglDisplay, config,
                intArrayOf(EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE), 0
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

            val texIds = IntArray(4)
            GLES20.glGenTextures(4, texIds, 0)
            sharpTex = texIds[0]
            blurTempTex = texIds[1]
            blurredTex = texIds[2]
            tileTex = texIds[3]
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

    private fun uploadBackdropOnGl(bitmap: Bitmap, prepareBlurred: Boolean, blurPx: Float, dimAlpha: Float) {
        val w = bitmap.width
        val h = bitmap.height
        backdropW = w
        backdropH = h

        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, sharpTex)
        GLUtils.texImage2D(GLES20.GL_TEXTURE_2D, 0, bitmap, 0)

        if (!prepareBlurred) return

        if (w != blurredAllocW || h != blurredAllocH) {
            blurredAllocW = w
            blurredAllocH = h
            for (tex in intArrayOf(blurTempTex, blurredTex)) {
                GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, tex)
                GLES20.glTexImage2D(GLES20.GL_TEXTURE_2D, 0, GLES20.GL_RGBA, w, h, 0, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, null)
            }
        }

        // Ultra-light 1-pass separable micro-blur so glass interior stays crystal-clear & see-through!
        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, blurFbo)
        GLES20.glViewport(0, 0, w, h)
        GLES20.glUseProgram(blurProgram)
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
        GLES20.glUniform1i(GLES20.glGetUniformLocation(blurProgram, "uTex"), 0)

        val stepX = (blurPx / w.toFloat()) * 0.28f
        val stepY = (blurPx / h.toFloat()) * 0.28f

        GLES20.glFramebufferTexture2D(GLES20.GL_FRAMEBUFFER, GLES20.GL_COLOR_ATTACHMENT0, GLES20.GL_TEXTURE_2D, blurTempTex, 0)
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, sharpTex)
        GLES20.glUniform2f(GLES20.glGetUniformLocation(blurProgram, "uTexelStep"), stepX, 0f)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(blurProgram, "uDimAlpha"), 0f)
        drawQuad(blurProgram)

        GLES20.glFramebufferTexture2D(GLES20.GL_FRAMEBUFFER, GLES20.GL_COLOR_ATTACHMENT0, GLES20.GL_TEXTURE_2D, blurredTex, 0)
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, blurTempTex)
        GLES20.glUniform2f(GLES20.glGetUniformLocation(blurProgram, "uTexelStep"), 0f, stepY)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(blurProgram, "uDimAlpha"), dimAlpha)
        drawQuad(blurProgram)
    }

    private fun renderTileOnGl(
        reuseBitmap: Bitmap?,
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

        GLES20.glUseProgram(glassProgram)
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0)
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, if (useBlurred) blurredTex else sharpTex)
        GLES20.glUniform1i(GLES20.glGetUniformLocation(glassProgram, "uBackdrop"), 0)
        // Also bind sharpTex on unit 1 so the curved bevel edge catches razor-crisp refracted highlights like macOS 26!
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

        drawQuad(glassProgram)

        val needBytes = outW * outH * 4
        val buf = readBuf?.takeIf { it.capacity() >= needBytes }
            ?: ByteBuffer.allocateDirect(needBytes).order(ByteOrder.nativeOrder()).also { readBuf = it }
        buf.rewind()
        buf.limit(needBytes)
        GLES20.glReadPixels(0, 0, outW, outH, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, buf)
        buf.rewind()

        val bmp = reuseBitmap?.takeIf { it.width == outW && it.height == outH && !it.isRecycled }
            ?: Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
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
                // Pure crystal bevel: outer curved rim samples 100% razor-sharp unblurred backdrop for crisp liquid bending!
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

            // Luminous curved internal caustic glow hugging the glass bevel (signature macOS 26 orange/blue glowing rim!)
            if (uRimCaustic > 0.001 && rimT > 0.0) {
                float caustic = pow(rimT, 2.2) * uRimCaustic;
                color.rgb = clamp(color.rgb * (1.0 + caustic * 1.45) + vec3(caustic * 0.20), 0.0, 1.0);
            }

            // Whisper-soft translucent pearlescent glass veil
            color.rgb = mix(color.rgb, uTintColor.rgb, uTintColor.a);

            // Subtle inner glass depth shading
            if (uInnerShadowAlpha > 0.001 && -sd < uRefractionHeight * 0.35) {
                float sRim = 1.0 - clamp((-sd) / (uRefractionHeight * 0.35), 0.0, 1.0);
                color.rgb *= (1.0 - sRim * sRim * uInnerShadowAlpha);
            }

            // Authentic macOS 26 silky glass border: crisp thin continuous hairline + bright diagonal Fresnel double-arc!
            if (uHighlightIntensity > 0.001 && -sd <= uHighlightWidth * 2.2) {
                float rimMask = 1.0 - smoothstep(0.0, uHighlightWidth * 0.90, abs(sd + uHighlightWidth * 0.42));
                vec2 lightDir = vec2(cos(uHighlightAngle), sin(uHighlightAngle));
                float ndotl = dot(sdfGrad, lightDir);
                float spec = pow(abs(ndotl), uHighlightFalloff) * uHighlightIntensity;
                float rimGlow = (uRimBaseAlpha + spec) * rimMask;
                color.rgb = clamp(color.rgb + vec3(1.0) * rimGlow, 0.0, 1.0);
            }

            gl_FragColor = vec4(color.rgb * shapeMask, shapeMask);
        }
    """
}
