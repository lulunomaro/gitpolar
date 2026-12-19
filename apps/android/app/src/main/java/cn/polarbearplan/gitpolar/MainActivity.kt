package cn.polarbearplan.gitpolar

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.provider.MediaStore
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.browser.customtabs.CustomTabsIntent
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.dynamicanimation.animation.DynamicAnimation
import androidx.dynamicanimation.animation.SpringAnimation
import androidx.dynamicanimation.animation.SpringForce
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Locale
import android.util.Base64
import kotlin.math.min

class MainActivity : AppCompatActivity() {
    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var progressLine: View
    private lateinit var topGlass: View
    private lateinit var topDivider: View
    private lateinit var dock: FrameLayout
    private lateinit var dockThumb: View
    private lateinit var toastBanner: TextView
    private lateinit var palette: GlassPalette
    private var panel: View? = null
    private var updateDialog: View? = null
    private var offlineCard: View? = null
    private var updateBanner: View? = null
    private var uploadCallback: ValueCallback<Array<Uri>>? = null
    private var cameraOutput: Uri? = null
    private var lastUpdateCheck = 0L
    private var loadedWebBuild: String? = null
    private var pendingInstallApkFile: File? = null
    private var lastBack = 0L
    private var safeInsets = SafeInsets(0, 0, 0, 0)
    private var imeVisible = false
    private var toastToken = 0
    private var dockDestination = DockDestination.WORKBENCH
    private val scope = MainScope()
    private val prefs by lazy { getSharedPreferences("gitpolar", MODE_PRIVATE) }
    private val defaultUrl = "https://work.polarbearplan.cn/login/?returnTo=%2F%23%2Fworkbench"
    private val pendingVerifierKey = "pending_auth_verifier"
    private val pendingOriginKey = "pending_auth_origin"
    private val pendingExpiresKey = "pending_auth_expires"

    private val fileChooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val uris = if (result.resultCode == Activity.RESULT_OK) {
            val data = result.data
            buildList {
                data?.clipData?.let { clip -> for (index in 0 until clip.itemCount) add(clip.getItemAt(index).uri) }
                data?.data?.let { add(it) }
                cameraOutput?.let { output -> if (data?.data == null && data?.clipData == null) add(output) }
            }.distinct()
        } else emptyList()
        uploadCallback?.onReceiveValue(uris.takeIf { it.isNotEmpty() }?.toTypedArray())
        uploadCallback = null
        cameraOutput = null
    }

    private val cameraPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted -> launchFileChooser(granted, true) }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        palette = GlassPalette.of(this)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        applySystemBarAppearance()

        root = FrameLayout(this).apply { background = AuroraBackgroundDrawable(this@MainActivity) }
        setContentView(root)
        topGlass = View(this).apply { background = LiquidGlassDrawable(this@MainActivity, 0f) }
        root.addView(topGlass, FrameLayout.LayoutParams(-1, 0))

        webView = WebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = true
            settings.allowContentAccess = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            settings.userAgentString += " GitpolarAndroid/${BuildConfig.VERSION_NAME}"
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = route(request.url)
                override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) { hideOffline(); updateDockSelection(url); checkWebUpdate() }
                override fun onPageFinished(view: WebView, url: String) { CookieManager.getInstance().flush(); updateDockSelection(url); injectGlassCssIfAllowed(url); checkWebUpdate(); hideOffline() }
                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: android.webkit.WebResourceError) { if (request.isForMainFrame) showOffline() }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onProgressChanged(view: WebView, newProgress: Int) { progressLine.scaleX = newProgress / 100f; progressLine.alpha = if (newProgress >= 100) 0f else 1f }
                override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                    uploadCallback?.onReceiveValue(null)
                    uploadCallback = callback
                    val image = params.acceptTypes.any { it.contains("image/", true) }
                    val needsCamera = params.isCaptureEnabled || image
                    if (needsCamera && ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) cameraPermission.launch(Manifest.permission.CAMERA) else launchFileChooser(needsCamera, image)
                    return true
                }
            }
            setDownloadListener(DownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
                val request = android.app.DownloadManager.Request(Uri.parse(url)).apply {
                    addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url).orEmpty())
                    addRequestHeader("User-Agent", userAgent)
                    setMimeType(mimeType)
                    setTitle(contentDisposition ?: "Gitpolar 下载")
                    setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                }
                (getSystemService(DOWNLOAD_SERVICE) as android.app.DownloadManager).enqueue(request)
            })
        }
        root.addView(webView, FrameLayout.LayoutParams(-1, -1))

        progressLine = View(this).apply {
            background = GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(Color.rgb(70, 127, 255), Color.rgb(167, 100, 255)))
            alpha = 0f
            pivotX = 0f
        }
        root.addView(progressLine, FrameLayout.LayoutParams(-1, dp(2.5f)))
        topDivider = View(this).apply { setBackgroundColor(if (palette.isDark) Color.argb(110, 200, 220, 255) else Color.argb(140, 255, 255, 255)) }
        root.addView(topDivider, FrameLayout.LayoutParams(-1, dp(.75f)))

        addDock()
        addToastBanner()
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            safeInsets = SafeInsets.from(insets, ime.bottom)
            imeVisible = ime.bottom > 0
            applySafeInsets()
            insets
        }
        ViewCompat.requestApplyInsets(root)
        showLaunchCurtain()
        if (intent?.data?.let(UrlRouter::parseAppAuthCallback) != null) handleAuthCallbackIntent(intent) else webView.loadUrl(prefs.getString("url", homeUrl()) ?: homeUrl())
        scheduleUpdateCheck()
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    panel != null -> closePanel()
                    updateDialog != null -> closeUpdateDialog()
                    webView.canGoBack() -> webView.goBack()
                    else -> { showToastBanner("再按一次退出 Gitpolar"); if (lastBack + 2000 > System.currentTimeMillis()) finish() else lastBack = System.currentTimeMillis() }
                }
            }
        })
    }

    private fun applySafeInsets() {
        webView.layoutParams = (webView.layoutParams as FrameLayout.LayoutParams).apply { leftMargin = safeInsets.left; topMargin = safeInsets.top; rightMargin = safeInsets.right; bottomMargin = safeInsets.bottom }
        topGlass.layoutParams = FrameLayout.LayoutParams(-1, safeInsets.top)
        topDivider.layoutParams = FrameLayout.LayoutParams(-1, dp(.75f)).apply { topMargin = (safeInsets.top - dp(.75f)).coerceAtLeast(0) }
        progressLine.layoutParams = FrameLayout.LayoutParams(-1, dp(2.5f)).apply { leftMargin = safeInsets.left; rightMargin = safeInsets.right; topMargin = safeInsets.top }
        val availableWidth = (root.width - safeInsets.left - safeInsets.right).coerceAtLeast(0)
        dock.layoutParams = (dock.layoutParams as FrameLayout.LayoutParams).apply { width = min((availableWidth * .92f).toInt(), dp(420f)); leftMargin = 0; rightMargin = 0; bottomMargin = safeInsets.bottom + dp(10f); height = dp(62f); gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL }
        toastBanner.layoutParams = FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = safeInsets.top + dp(10f) }
        updateBanner?.let { view -> view.layoutParams = (view.layoutParams as FrameLayout.LayoutParams).apply { topMargin = safeInsets.top + dp(62f) } }
        dock.alpha = if (imeVisible) 0f else dock.alpha.coerceAtLeast(.82f)
        dock.isClickable = !imeVisible
    }

    private fun applySystemBarAppearance() {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = !palette.isDark
        controller.isAppearanceLightNavigationBars = !palette.isDark
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        palette = GlassPalette.of(this)
        applySystemBarAppearance()
        root.background = AuroraBackgroundDrawable(this)
        topGlass.background = LiquidGlassDrawable(this, 0f)
        topDivider.setBackgroundColor(if (palette.isDark) Color.argb(110, 200, 220, 255) else Color.argb(140, 255, 255, 255))
        dock.background = LiquidGlassDrawable(this, 999f)
        applyGlassTextToTree(root)
    }

    private fun applyGlassTextToTree(view: View) {
        if (view is TextView) view.setTextColor(palette.primaryText)
        if (view is android.view.ViewGroup) for (index in 0 until view.childCount) applyGlassTextToTree(view.getChildAt(index))
    }

    private fun dp(value: Float) = (value * resources.displayMetrics.density).toInt()
    private fun currentUrl() = webView.url ?: defaultUrl
    private fun baseUrl() = prefs.getString("baseUrl", "https://work.polarbearplan.cn") ?: "https://work.polarbearplan.cn"
    private fun homeUrl() = baseUrl() + "/login/?returnTo=%2F%23%2Fworkbench"
    private fun destinationUrl(destination: DockDestination) = when (destination) {
        DockDestination.WORKBENCH -> baseUrl() + "/#/workbench"
        DockDestination.PROCUREMENT -> baseUrl() + "/procurement/"
        DockDestination.WAREHOUSE -> baseUrl() + "/warehouse/"
        DockDestination.MORE -> currentUrl()
    }

    private fun route(uri: Uri): Boolean {
        val currentHost = Uri.parse(currentUrl()).host.orEmpty()
        if (UrlRouter.isFeishuAuthStart(uri, currentHost)) { beginAppFeishuAuth(uri); return true }
        if (UrlRouter.parseAppAuthCallback(uri) != null) { handleAuthCallbackIntent(Intent(Intent.ACTION_VIEW, uri)); return true }
        if (uri.scheme in listOf("feishu", "lark", "intent")) { runCatching { startActivity(UrlRouter.externalIntent(uri)) }; return true }
        if (UrlRouter.shouldStayInApp(uri, currentHost)) return false
        runCatching { startActivity(UrlRouter.externalIntent(uri)) }
        return true
    }

    private fun encodeUrl(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)
    private fun beginAppFeishuAuth(source: Uri) {
        val verifier = encodeUrl(ByteArray(32).also { SecureRandom().nextBytes(it) })
        val challenge = encodeUrl(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII)))
        val sourceOrigin = Uri.Builder().scheme(source.scheme).encodedAuthority(source.encodedAuthority).build().toString()
        prefs.edit().putString(pendingVerifierKey, verifier).putString(pendingOriginKey, sourceOrigin).putLong(pendingExpiresKey, System.currentTimeMillis() + 5 * 60 * 1000).commit()
        val authUri = Uri.parse(sourceOrigin).buildUpon().path("/auth/feishu").apply { source.getQueryParameter("returnTo")?.let { appendQueryParameter("returnTo", it) }; appendQueryParameter("app", "android"); appendQueryParameter("appChallenge", challenge) }.build()
        showToastBanner("正在通过飞书授权，完成后将自动返回")
        runCatching { CustomTabsIntent.Builder().build().launchUrl(this, authUri) }.getOrElse { startActivity(Intent(Intent.ACTION_VIEW, authUri)) }
    }
    private fun clearPendingAuth() { prefs.edit().remove(pendingVerifierKey).remove(pendingOriginKey).remove(pendingExpiresKey).commit() }
    private fun authErrorMessage(error: String?) = when (error) { "not-allowed" -> "该飞书账号尚未获准加入工作区"; "identity-conflict" -> "该飞书身份已绑定其他账号"; "cancelled" -> "已取消飞书授权"; else -> "飞书登录未完成，请重试" }
    private fun handleAuthCallbackIntent(callbackIntent: Intent?) {
        val callback = callbackIntent?.data?.let(UrlRouter::parseAppAuthCallback) ?: return
        if (!callback.ticket.isNullOrBlank()) {
            val verifier = prefs.getString(pendingVerifierKey, null); val origin = prefs.getString(pendingOriginKey, null); val expires = prefs.getLong(pendingExpiresKey, 0L); clearPendingAuth()
            if (verifier.isNullOrBlank() || origin.isNullOrBlank() || expires < System.currentTimeMillis()) { showToastBanner("飞书登录已超时，请重试"); webView.loadUrl(homeUrl()); return }
            webView.loadUrl(Uri.parse(origin.trimEnd('/') + "/auth/app-exchange").buildUpon().appendQueryParameter("ticket", callback.ticket).appendQueryParameter("verifier", verifier).build().toString()); return
        }
        if (!callback.error.isNullOrBlank()) { clearPendingAuth(); showToastBanner(authErrorMessage(callback.error)); webView.loadUrl(homeUrl()) }
    }
    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); setIntent(intent); handleAuthCallbackIntent(intent) }

    private fun switchBaseUrl() {
        val next = if (baseUrl().startsWith("https://")) "http://10.24.4.208:4317" else "https://work.polarbearplan.cn"
        prefs.edit().putString("baseUrl", next).putString("url", next + "/login/?returnTo=%2F%23%2Fworkbench").apply(); webView.loadUrl(homeUrl())
    }
    private fun launchFileChooser(withCamera: Boolean, image: Boolean) {
        val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(if (image) "image/*" else "*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        if (!withCamera) { fileChooser.launch(picker); return }
        val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE).also { val file = File(cacheDir, "camera").apply { mkdirs() }.resolve("capture-${System.currentTimeMillis()}.jpg"); cameraOutput = FileProvider.getUriForFile(this, "${packageName}.fileprovider", file); it.putExtra(MediaStore.EXTRA_OUTPUT, cameraOutput).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION) }
        fileChooser.launch(Intent.createChooser(picker, "选择图片").apply { putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(camera)) })
    }

    private fun addDock() {
        dock = FrameLayout(this).apply { background = LiquidGlassDrawable(this@MainActivity, 999f); elevation = dp(14f).toFloat(); clipChildren = false }
        root.addView(dock, FrameLayout.LayoutParams(-1, dp(62f), Gravity.BOTTOM))
        dockThumb = View(this).apply { background = GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(Color.argb(130, 130, 183, 255), Color.argb(118, 188, 135, 255))).apply { cornerRadius = dp(999f).toFloat() } }
        dock.addView(dockThumb, FrameLayout.LayoutParams(0, dp(48f)).apply { topMargin = dp(7f) })
        val destinations = listOf(DockDestination.WORKBENCH to R.drawable.ic_nav_home, DockDestination.PROCUREMENT to R.drawable.ic_nav_box, DockDestination.WAREHOUSE to R.drawable.ic_nav_camera, DockDestination.MORE to R.drawable.ic_nav_grid)
        destinations.forEach { pair ->
            val button = ImageView(this).apply {
                setImageResource(pair.second); setColorFilter(palette.primaryText); isClickable = true
                contentDescription = when (pair.first) { DockDestination.WORKBENCH -> "工作台"; DockDestination.PROCUREMENT -> "采购"; DockDestination.WAREHOUSE -> "AI 入库"; DockDestination.MORE -> "更多与控制中心" }
                setOnClickListener { performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK); if (pair.first == DockDestination.MORE) togglePanel() else { webView.loadUrl(destinationUrl(pair.first)); updateDockSelection(pair.first) } }
                MacMotion.press(this)
            }
            dock.addView(button, FrameLayout.LayoutParams(0, -1)); button.post { resizeDockChildren() }
        }
        dock.post { resizeDockChildren() }
        webView.setOnScrollChangeListener { _, _, scrollY, _, oldScrollY ->
            if (imeVisible) return@setOnScrollChangeListener
            if (scrollY > oldScrollY + dp(4f)) dock.animate().scaleX(.94f).scaleY(.94f).alpha(.82f).setDuration(180).start()
            else if (scrollY < oldScrollY || scrollY <= dp(4f)) dock.animate().scaleX(1f).scaleY(1f).alpha(1f).setDuration(220).start()
        }
    }
    private fun resizeDockChildren() {
        if (dock.width <= 0) return
        val cell = dock.width / 4
        dockThumb.layoutParams = (dockThumb.layoutParams as FrameLayout.LayoutParams).apply { width = cell }
        for (index in 1 until dock.childCount) dock.getChildAt(index).layoutParams = (dock.getChildAt(index).layoutParams as FrameLayout.LayoutParams).apply { width = cell; leftMargin = (index - 1) * cell }
        moveDockThumb(dockDestination, false)
    }
    private fun updateDockSelection(url: String) { updateDockSelection(DockDestination.fromUrl(url)) }
    private fun updateDockSelection(destination: DockDestination) { dockDestination = destination; moveDockThumb(destination, true) }
    private fun moveDockThumb(destination: DockDestination, animated: Boolean) {
        if (!::dockThumb.isInitialized || dock.width <= 0) return
        val index = when (destination) { DockDestination.WORKBENCH -> 0; DockDestination.PROCUREMENT -> 1; DockDestination.WAREHOUSE -> 2; DockDestination.MORE -> 3 }
        val target = (dock.width / 4f) * index
        if (!animated) dockThumb.translationX = target else SpringAnimation(dockThumb, DynamicAnimation.TRANSLATION_X).apply { spring = SpringForce(target).apply { stiffness = 650f; dampingRatio = .76f } }.start()
    }

    private fun addToastBanner() {
        toastBanner = TextView(this).apply { gravity = Gravity.CENTER; textSize = 13f; setPadding(dp(18f), dp(10f), dp(18f), dp(10f)); applyGlassText(palette); GlassSurface.apply(this, 999f); alpha = 0f; visibility = View.INVISIBLE }
        root.addView(toastBanner, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL))
    }
    private fun showToastBanner(message: String) {
        val token = ++toastToken; toastBanner.text = message; toastBanner.visibility = View.VISIBLE; toastBanner.post { MacMotion.springSlideTopBanner(toastBanner, true) }
        scope.launch { delay(2400); if (token == toastToken) MacMotion.springSlideTopBanner(toastBanner, false) }
    }

    private fun togglePanel() { if (panel == null) openPanel() else closePanel() }
    private fun openPanel() {
        if (panel != null) return
        GlassSurface.blur(webView, true)
        val scrim = View(this).apply { setBackgroundColor(palette.scrim); setOnClickListener { closePanel() } }
        root.addView(scrim, 0, FrameLayout.LayoutParams(-1, -1))
        val content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(18f), dp(18f), dp(18f), dp(18f)); GlassSurface.apply(this, 28f) }
        val header = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        header.addView(ImageView(this).apply { setImageResource(R.drawable.ic_gitpolar); layoutParams = LinearLayout.LayoutParams(dp(42f), dp(42f)) })
        header.addView(TextView(this).apply { text = "Gitpolar\nv${BuildConfig.VERSION_NAME}"; textSize = 17f; applyGlassText(palette); setPadding(dp(12f), 0, 0, 0); layoutParams = LinearLayout.LayoutParams(0, -2, 1f) })
        header.addView(TextView(this).apply { text = if (baseUrl().startsWith("https://")) "● 外网在线" else "● 内网在线"; textSize = 12f; setTextColor(if (baseUrl().startsWith("https://")) Color.rgb(45, 184, 126) else Color.rgb(64, 133, 235)); gravity = Gravity.CENTER; layoutParams = LinearLayout.LayoutParams(dp(72f), dp(36f)) })
        header.addView(iconButton(R.drawable.ic_nav_close, "关闭") { closePanel() }.apply { layoutParams = LinearLayout.LayoutParams(dp(44f), dp(44f)) })
        content.addView(header)
        val grid = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(12f), 0, dp(8f)) }
        val tiles = listOf(
            Triple(R.drawable.ic_nav_home, "工作台首页", "进入主工作台") to { webView.loadUrl(destinationUrl(DockDestination.WORKBENCH)) },
            Triple(R.drawable.ic_nav_camera, "AI 拍照入库", "打开智能入库") to { webView.loadUrl(destinationUrl(DockDestination.WAREHOUSE)) },
            Triple(R.drawable.ic_nav_box, "采购工作台", "查看采购流程") to { webView.loadUrl(destinationUrl(DockDestination.PROCUREMENT)) },
            Triple(R.drawable.ic_nav_docs, "协作文档", "打开文档空间") to { webView.loadUrl(baseUrl() + "/collab-docs/") }
        )
        tiles.chunked(2).forEach { rowItems -> val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }; rowItems.forEach { item -> row.addView(quickTile(item.first.first, item.first.second, item.first.third, item.second), LinearLayout.LayoutParams(0, dp(86f), 1f).apply { setMargins(dp(4f), dp(4f), dp(4f), dp(4f)) }) }; grid.addView(row) }
        content.addView(grid)
        val actions = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        listOf(Triple(R.drawable.ic_nav_back, "后退") { webView.goBack() }, Triple(R.drawable.ic_nav_forward, "前进") { webView.goForward() }, Triple(R.drawable.ic_nav_globe, "切换出口") { switchBaseUrl() }, Triple(R.drawable.ic_nav_trash, "清理缓存") { webView.clearCache(true); showToastBanner("缓存已清理") }).forEach { item -> actions.addView(iconTextPill(item.first, item.second) { item.third(); closePanel() }, LinearLayout.LayoutParams(0, dp(48f), 1f).apply { setMargins(dp(3f), 0, dp(3f), 0) }) }
        content.addView(actions)
        val segment = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(dp(4f), dp(12f), dp(4f), dp(10f)); GlassSurface.apply(this, 999f) }
        val publicButton = TextView(this).apply { text = "外网  work.polarbearplan.cn"; gravity = Gravity.CENTER; textSize = 11f; applyGlassText(palette) }
        val lanButton = TextView(this).apply { text = "内网  10.24.4.208"; gravity = Gravity.CENTER; textSize = 11f; applyGlassText(palette) }
        segment.addView(publicButton, LinearLayout.LayoutParams(0, dp(38f), 1f)); segment.addView(lanButton, LinearLayout.LayoutParams(0, dp(38f), 1f))
        publicButton.setOnClickListener { if (!baseUrl().startsWith("https://")) switchBaseUrl(); closePanel() }; lanButton.setOnClickListener { if (baseUrl().startsWith("https://")) switchBaseUrl(); closePanel() }; content.addView(segment)
        val updateButton = TextView(this).apply { text = "检查应用更新"; gravity = Gravity.CENTER; textSize = 15f; setTextColor(Color.WHITE); background = GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(Color.rgb(58, 104, 242), Color.rgb(138, 86, 239))).apply { cornerRadius = dp(999f).toFloat() }; setPadding(0, dp(14f), 0, dp(14f)); setOnClickListener { closePanel(); checkForUpdate(true) }; MacMotion.press(this) }
        content.addView(updateButton)
        content.tag = scrim
        content.setOnTouchListener(object : View.OnTouchListener {
            var downY = 0f
            var startTranslation = 0f
            override fun onTouch(view: View, event: MotionEvent): Boolean = when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> { downY = event.rawY; startTranslation = view.translationY; true }
                MotionEvent.ACTION_MOVE -> { view.translationY = (startTranslation + event.rawY - downY).coerceAtLeast(0f) * .72f; true }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> { if (view.translationY > dp(82f)) closePanel() else SpringAnimation(view, DynamicAnimation.TRANSLATION_Y).apply { spring = SpringForce(0f).apply { stiffness = 650f; dampingRatio = .78f } }.start(); true }
                else -> true
            }
        })
        panel = content
        root.addView(content, FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .92f).toInt(), -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply { bottomMargin = safeInsets.bottom + dp(16f) })
        MacMotion.springShowPanel(content)
    }

    private fun quickTile(icon: Int, title: String, subtitle: String, action: () -> Unit) = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL; setPadding(dp(10f), dp(8f), dp(8f), dp(8f)); GlassSurface.apply(this, 18f)
        addView(ImageView(context).apply { setImageResource(icon); setColorFilter(palette.primaryText); layoutParams = LinearLayout.LayoutParams(dp(30f), dp(30f)) })
        addView(LinearLayout(context).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(8f), 0, 0, 0); addView(TextView(context).apply { text = title; textSize = 12f; applyGlassText(palette) }); addView(TextView(context).apply { text = subtitle; textSize = 10f; applyGlassText(palette, true) }) }, LinearLayout.LayoutParams(0, -2, 1f))
        setOnClickListener { action(); closePanel() }; MacMotion.press(this)
    }
    private fun iconButton(icon: Int, description: String, action: () -> Unit) = ImageView(this).apply { setImageResource(icon); setColorFilter(palette.primaryText); contentDescription = description; scaleType = ImageView.ScaleType.CENTER; GlassSurface.apply(this, 999f); setOnClickListener { action() }; MacMotion.press(this) }
    private fun iconTextPill(icon: Int, label: String, action: () -> Unit) = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; GlassSurface.apply(this, 999f); addView(ImageView(context).apply { setImageResource(icon); setColorFilter(palette.primaryText); layoutParams = LinearLayout.LayoutParams(dp(20f), dp(20f)) }); addView(TextView(context).apply { text = label; textSize = 9f; applyGlassText(palette, true) }); setOnClickListener { action() }; MacMotion.press(this) }
    private fun closePanel() { val current = panel ?: return; val scrim = current.tag as? View; MacMotion.springHidePanel(current) { root.removeView(current); scrim?.let(root::removeView); panel = null; GlassSurface.blur(webView, false) } }

    private fun showLaunchCurtain() {
        val curtain = FrameLayout(this).apply { setBackgroundColor(if (palette.isDark) Color.argb(160, 9, 15, 29) else Color.argb(150, 235, 244, 255)) }
        val card = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; setPadding(dp(34f), dp(28f), dp(34f), dp(28f)); GlassSurface.apply(this, 30f); addView(ImageView(context).apply { setImageResource(R.drawable.ic_gitpolar); layoutParams = LinearLayout.LayoutParams(dp(58f), dp(58f)) }); addView(TextView(context).apply { text = "Gitpolar"; gravity = Gravity.CENTER; textSize = 25f; applyGlassText(palette); setPadding(0, dp(10f), 0, 0) }) }
        curtain.addView(card, FrameLayout.LayoutParams(dp(220f), -2, Gravity.CENTER)); root.addView(curtain, FrameLayout.LayoutParams(-1, -1))
        card.postDelayed({ card.animate().scaleX(1.05f).scaleY(1.05f).alpha(0f).setDuration(420).withEndAction { root.removeView(curtain) }.start(); curtain.animate().alpha(0f).setDuration(420).start() }, 650)
    }
    private fun scheduleUpdateCheck() { scope.launch { delay(1500); checkForUpdate(false) } }
    private fun injectGlassCssIfAllowed(url: String) { if (Uri.parse(url).host.orEmpty() != Uri.parse(baseUrl()).host) return; webView.evaluateJavascript("(function(){var b=document.body;if(!b)return;b.style.setProperty('padding-bottom','88px','important');b.style.setProperty('scroll-behavior','smooth');b.style.setProperty('overscroll-behavior-y','contain');})();", null) }
    private fun checkWebUpdate() { scope.launch(Dispatchers.IO) { val connection = runCatching { (URL(baseUrl().trimEnd('/') + "/api/runtime").openConnection() as HttpURLConnection).apply { connectTimeout = 5000; readTimeout = 5000 } }.getOrNull() ?: return@launch; val remote = try { JSONObject(connection.inputStream.bufferedReader().use { it.readText() }) } catch (_: Exception) { null } finally { connection.disconnect() }; remote ?: return@launch; val build = remote.optString("build"); val changed = loadedWebBuild != null && build.isNotBlank() && build != loadedWebBuild || remote.optBoolean("updateAvailable"); if (loadedWebBuild == null) loadedWebBuild = build; if (changed) withContext(Dispatchers.Main) { showWebUpdateBanner() } } }
    private fun showWebUpdateBanner() { if (updateBanner != null) return; val banner = TextView(this).apply { text = "工作台已上线新版本 · 点此刷新"; gravity = Gravity.CENTER; textSize = 13f; applyGlassText(palette); GlassSurface.apply(this, 999f); setPadding(dp(18f), dp(10f), dp(18f), dp(10f)); setOnClickListener { webView.clearCache(true); loadedWebBuild = null; webView.reload(); hideWebUpdateBanner() } }; updateBanner = banner; root.addView(banner, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = safeInsets.top + dp(62f) }) }
    private fun hideWebUpdateBanner() { updateBanner?.let { root.removeView(it); updateBanner = null } }
    private fun checkForUpdate(force: Boolean) { lastUpdateCheck = System.currentTimeMillis(); scope.launch { val release = runCatching { UpdateChecker.latest(this@MainActivity, BuildConfig.VERSION_CODE, baseUrl()) }.getOrNull(); if (release != null) showUpdate(release) else if (force) showToastBanner("当前已是最新版本") } }

    private fun showUpdate(release: ReleaseInfo) {
        if (updateDialog != null) return
        GlassSurface.blur(webView, true)
        val scrim = View(this).apply { setBackgroundColor(palette.scrim); setOnClickListener { closeUpdateDialog() } }; root.addView(scrim, 0, FrameLayout.LayoutParams(-1, -1))
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(24f), dp(24f), dp(24f), dp(24f)); GlassSurface.apply(this, 28f) }
        box.addView(TextView(this).apply { text = "应用更新"; textSize = 12f; applyGlassText(palette, true) })
        box.addView(TextView(this).apply { text = "v${BuildConfig.VERSION_NAME}  →  v${release.versionName}"; textSize = 20f; applyGlassText(palette); setPadding(0, dp(4f), 0, 0) })
        box.addView(TextView(this).apply { text = "${formatFileSize(release.sizeBytes)}\n${release.releaseNotes}"; textSize = 14f; applyGlassText(palette, true); setPadding(0, dp(12f), 0, dp(12f)) })
        val progressTrack = FrameLayout(this).apply { background = GradientDrawable().apply { setColor(if (palette.isDark) Color.argb(95, 255, 255, 255) else Color.argb(150, 210, 224, 246)); cornerRadius = dp(999f).toFloat() }; visibility = View.GONE }
        val progressFill = View(this).apply { background = GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(Color.rgb(67, 126, 255), Color.rgb(187, 104, 255))).apply { cornerRadius = dp(999f).toFloat() } }; progressTrack.addView(progressFill, FrameLayout.LayoutParams(0, dp(8f))); box.addView(progressTrack, LinearLayout.LayoutParams(-1, dp(8f)))
        val status = TextView(this).apply { applyGlassText(palette, true); setPadding(0, dp(8f), 0, dp(8f)) }; box.addView(status)
        val updateButton = TextView(this).apply {
            text = "立即更新"; gravity = Gravity.CENTER; textSize = 16f; setTextColor(Color.WHITE); background = GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(Color.rgb(58, 104, 242), Color.rgb(138, 86, 239))).apply { cornerRadius = dp(999f).toFloat() }; setPadding(0, dp(14f), 0, dp(14f)); MacMotion.press(this)
            setOnClickListener { progressTrack.visibility = View.VISIBLE; scope.launch { runCatching { UpdateManager.downloadAndInstall(this@MainActivity, release) { downloaded, total -> runOnUiThread { val fraction = if (total > 0) (downloaded.toFloat() / total).coerceIn(0f, 1f) else 0f; progressFill.layoutParams = (progressFill.layoutParams as FrameLayout.LayoutParams).apply { width = (progressTrack.width * fraction).toInt().coerceAtLeast(if (fraction > 0) dp(8f) else 0) }; progressFill.requestLayout(); status.text = "下载 ${String.format(Locale.US, "%.1f MB", downloaded / 1024f / 1024f)}" } } }.onSuccess { status.text = "✓ SHA-256 校验通过"; if (!UpdateManager.canInstall(this@MainActivity)) pendingInstallApkFile = it }.onFailure { status.text = it.message ?: "更新失败" } } }
        }
        box.addView(updateButton); if (!release.mandatory) box.addView(TextView(this).apply { text = "稍后再说"; gravity = Gravity.CENTER; applyGlassText(palette, true); setPadding(0, dp(14f), 0, 0); setOnClickListener { closeUpdateDialog() } })
        updateDialog = box; box.tag = scrim; root.addView(box, FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .86f).toInt(), -2, Gravity.CENTER)); MacMotion.springShowPanel(box)
    }
    private fun closeUpdateDialog() { updateDialog?.let { view -> val scrim = view.tag as? View; MacMotion.springHidePanel(view) { root.removeView(view); scrim?.let(root::removeView); updateDialog = null; GlassSurface.blur(webView, false) } } }

    private fun showOffline() {
        if (offlineCard != null) return
        val card = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; setPadding(dp(24f), dp(20f), dp(24f), dp(20f)); GlassSurface.apply(this, 26f) }
        card.addView(TextView(this).apply { text = "暂时无法连接工作台"; textSize = 18f; applyGlassText(palette) })
        val actions = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(14f), 0, 0) }
        val reload = TextView(this).apply { text = "重新加载"; gravity = Gravity.CENTER; applyGlassText(palette); GlassSurface.apply(this, 999f); setOnClickListener { webView.reload(); hideOffline() }; MacMotion.press(this) }
        val switch = TextView(this).apply { text = "切换出口"; gravity = Gravity.CENTER; applyGlassText(palette); GlassSurface.apply(this, 999f); setOnClickListener { switchBaseUrl(); hideOffline() }; MacMotion.press(this) }
        actions.addView(reload, LinearLayout.LayoutParams(0, dp(46f), 1f).apply { setMargins(0, 0, dp(5f), 0) }); actions.addView(switch, LinearLayout.LayoutParams(0, dp(46f), 1f).apply { setMargins(dp(5f), 0, 0, 0) }); card.addView(actions)
        offlineCard = card; root.addView(card, FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .82f).toInt(), -2, Gravity.CENTER)); MacMotion.springShowPanel(card)
    }
    private fun hideOffline() { offlineCard?.let { root.removeView(it); offlineCard = null } }
    override fun onPause() { CookieManager.getInstance().flush(); super.onPause() }
    override fun onResume() { super.onResume(); pendingInstallApkFile?.let { if (UpdateManager.canInstall(this)) { UpdateManager.install(this, it); pendingInstallApkFile = null } }; checkWebUpdate(); if (System.currentTimeMillis() - lastUpdateCheck > 15 * 60 * 1000) checkForUpdate(false) }
    override fun onDestroy() { scope.cancel(); webView.destroy(); super.onDestroy() }
}
