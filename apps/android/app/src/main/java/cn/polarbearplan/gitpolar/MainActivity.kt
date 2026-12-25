package cn.polarbearplan.gitpolar

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Bundle
import android.provider.MediaStore
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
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
    private lateinit var backdropHost: LiquidBackdropHost
    private lateinit var webView: WebView
    private lateinit var progressLine: View
    private lateinit var topGlass: View
    private lateinit var topDivider: View
    private lateinit var dock: GlassDockView

    private lateinit var toastBanner: TextView
    private lateinit var palette: GlassPalette
    private var panel: View? = null
    private var panelController: ControlCenterSheet? = null
    private var updateDialog: View? = null
    private var offlineCard: View? = null
    private var updateBanner: View? = null
    private var uploadCallback: ValueCallback<Array<Uri>>? = null
    private var cameraOutput: Uri? = null
    private var lastUpdateCheck = 0L
    private var loadedWebBuild: String? = null
    private var pendingInstallApkFile: File? = null
    private var updateMandatory = false
    private var lastBack = 0L
    private var safeInsets = SafeInsets(0, 0, 0, 0)
    private var lastAppliedInsets: SafeInsets? = null
    private var lastAppliedIme: Boolean? = null
    private var lastAppliedWidth: Int = -1
    private var imeVisible = false
    private var toastToken = 0
    private var dockDestination = DockDestination.WORKBENCH
    @Volatile private var latestWebUrl: String = "https://work.polarbearplan.cn/login/?returnTo=%2F%23%2Fworkbench"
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
    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            showToastBanner("已开启系统通知权限")
            GitpolarPushService.startIfAllowed(this)
        }
    }
    private val unreadReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: android.content.Context?, intent: Intent?) {
            updateDockBadge(intent?.getIntExtra(GitpolarPushService.EXTRA_UNREAD_COUNT, 0) ?: 0)
        }
    }

    inner class AndroidBridge {
        // Must NEVER call webView.* directly here because @JavascriptInterface runs on 'JavaBridge' background thread!
        private fun isAllowedOrigin(): Boolean = UrlRouter.isTrustedOrigin(latestWebUrl, baseUrl())

        @JavascriptInterface
        fun getInfo(): String {
            if (!isAllowedOrigin()) return "{}"
            val appCtx = applicationContext
            return JSONObject().apply {
                put("versionName", UpdateChecker.installedVersionName(appCtx))
                put("versionCode", UpdateChecker.installedVersionCode(appCtx))
                put("baseUrl", baseUrl())
                put("dockEnabled", PushPrefs.isDockEnabled(appCtx))
                put("bgPushEnabled", PushPrefs.isBackgroundPushEnabled(appCtx))
                put("notificationsEnabled", OemKeepAliveHelper.areNotificationsFullyEnabled(appCtx))
                put("batteryUnrestricted", OemKeepAliveHelper.isIgnoringBatteryOptimizations(appCtx))
                put("oemBrand", OemKeepAliveHelper.detectBrandLabel())
                put("pushConnected", GitpolarPushService.streamConnected)
                put("pushStatus", GitpolarPushService.getDiagnosticSummary(appCtx))
                put("unreadCount", PushPrefs.getUnreadCount(appCtx))
            }.toString()
        }

        @JavascriptInterface
        fun checkUpdate() {
            if (isAllowedOrigin()) runOnUiThread { checkForUpdate(true) }
        }

        @JavascriptInterface
        fun setDockEnabled(enabled: Boolean) {
            if (!isAllowedOrigin()) return
            PushPrefs.setDockEnabled(this@MainActivity, enabled)
            runOnUiThread {
                applyDockVisibility(animated = true)
                syncWebDockPadding(currentUrl(), enabled)
                showToastBanner(if (enabled) "已显示底部 Dock 栏" else "已隐藏底部 Dock 栏")
            }
        }

        @JavascriptInterface
        fun setBgPushEnabled(enabled: Boolean) {
            if (!isAllowedOrigin()) return
            PushPrefs.setBackgroundPushEnabled(this@MainActivity, enabled)
            if (enabled) {
                ensureNotificationPermissionIfNeeded(true)
                GitpolarPushService.startIfAllowed(this@MainActivity)
            } else {
                GitpolarPushService.stop(this@MainActivity)
            }
        }

        @JavascriptInterface
        fun sendTestNotification() {
            if (!isAllowedOrigin()) return
            ensureNotificationPermissionIfNeeded(true)
            GitpolarPushService.scheduleTestNotification(this@MainActivity, 3_000L)
        }

        @JavascriptInterface
        fun openNotificationSettings() {
            if (isAllowedOrigin()) runOnUiThread { OemKeepAliveHelper.openNotificationSettings(this@MainActivity) }
        }

        @JavascriptInterface
        fun openKeepAliveSettings() {
            if (isAllowedOrigin()) runOnUiThread { OemKeepAliveHelper.openAutoStartOrAppDetails(this@MainActivity) }
        }

        @JavascriptInterface
        fun openBatterySettings() {
            if (isAllowedOrigin()) runOnUiThread { OemKeepAliveHelper.openBatteryManagementSettings(this@MainActivity) }
        }

        @JavascriptInterface
        fun onLogout() {
            if (!isAllowedOrigin()) return
            PushPrefs.clearSession(this@MainActivity)
            GitpolarPushService.stop(this@MainActivity)
            LauncherBadgeHelper.applyLauncherBadge(this@MainActivity, 0)
            runOnUiThread { updateDockBadge(0) }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        PushPrefs.setBaseUrl(this, baseUrl())
        GitpolarPushService.ensureChannels(this)
        val unreadFilter = IntentFilter(GitpolarPushService.ACTION_UNREAD_COUNT_CHANGED)
        if (android.os.Build.VERSION.SDK_INT >= 33) registerReceiver(unreadReceiver, unreadFilter, RECEIVER_NOT_EXPORTED)
        else @Suppress("DEPRECATION") registerReceiver(unreadReceiver, unreadFilter)
        palette = GlassPalette.of(this)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        applySystemBarAppearance()

        root = FrameLayout(this)
        setContentView(root)
        backdropHost = LiquidBackdropHost(this).apply { background = AuroraBackgroundDrawable(this@MainActivity) }
        root.addView(backdropHost, FrameLayout.LayoutParams(-1, -1))
        topGlass = View(this).apply { background = ColorDrawable(if (palette.isDark) Color.rgb(28, 32, 40) else Color.WHITE) }

        webView = WebView(this).apply {
            setBackgroundColor(if (palette.isDark) Color.rgb(13, 17, 23) else Color.WHITE)
            settings.javaScriptEnabled = true
            if (android.os.Build.VERSION.SDK_INT >= 29 && android.os.Build.VERSION.SDK_INT < 33) {
                @Suppress("DEPRECATION")
                settings.forceDark = WebSettings.FORCE_DARK_OFF
            }
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            val safeVersionName = UpdateChecker.installedVersionName(this@MainActivity)
                .replace(Regex("\\s+"), "")
                .ifBlank { "1.0.0" }
            settings.userAgentString += " GitpolarAndroid/$safeVersionName"
            addJavascriptInterface(AndroidBridge(), "GitpolarAndroid")
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = route(request.url)
                override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) { latestWebUrl = url; hideOffline(); updateDockSelection(url); checkWebUpdate() }
                override fun doUpdateVisitedHistory(view: WebView, url: String, isReload: Boolean) { latestWebUrl = url; super.doUpdateVisitedHistory(view, url, isReload); backdropHost.scheduleDockCapture(260L) }
                override fun onPageFinished(view: WebView, url: String) { latestWebUrl = url; CookieManager.getInstance().flush(); updateDockSelection(url); injectGlassCssIfAllowed(url); syncAuthAndPushState(url); checkWebUpdate(); hideOffline(); backdropHost.scheduleDockCapture(260L) }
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
                val downloadUri = runCatching { Uri.parse(url) }.getOrNull() ?: return@DownloadListener
                if (downloadUri.scheme?.lowercase(Locale.ROOT) !in setOf("http", "https")) return@DownloadListener
                val currentBase = baseUrl()
                val request = android.app.DownloadManager.Request(downloadUri).apply {
                    if (UrlRouter.isTrustedOrigin(url, currentBase)) {
                        val cookie = CookieManager.getInstance().getCookie(url).orEmpty()
                        if (cookie.isNotBlank()) {
                            addRequestHeader("Cookie", cookie)
                        }
                    }
                    if (!userAgent.isNullOrBlank()) {
                        addRequestHeader("User-Agent", userAgent)
                    }
                    setMimeType(mimeType)
                    setTitle(contentDisposition ?: "Gitpolar 下载")
                    setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                }
                (getSystemService(DOWNLOAD_SERVICE) as android.app.DownloadManager).enqueue(request)
            })
        }
        backdropHost.addView(webView, FrameLayout.LayoutParams(-1, -1))
        root.addView(topGlass, FrameLayout.LayoutParams(-1, 0))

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
        backdropHost.attachCaptureProviders(
            window = { window },
            dockBounds = {
                if (!::dock.isInitialized || dock.visibility != View.VISIBLE || dock.width <= 0 || dock.height <= 0) null
                else {
                    val dockLoc = IntArray(2)
                    dock.getLocationInWindow(dockLoc)
                    val stripBottom = (dockLoc[1] - dp(6f)).coerceAtLeast(safeInsets.top + dp(8f))
                    val stripTop = (stripBottom - maxOf(dock.height, dp(68f))).coerceAtLeast(safeInsets.top)
                    if (stripBottom - stripTop < dp(8f)) null
                    else LiquidBackdropHost.DockCaptureBounds(
                        stripRect = android.graphics.Rect(safeInsets.left, stripTop, (root.width - safeInsets.right).coerceAtLeast(safeInsets.left + 4), stripBottom),
                        dockTopWindowY = dockLoc[1],
                    )
                }
            },
            panelBounds = {
                val top = safeInsets.top
                val bottom = (root.height - safeInsets.bottom).coerceAtLeast(top + 4)
                val left = safeInsets.left
                val right = (root.width - safeInsets.right).coerceAtLeast(left + 4)
                android.graphics.Rect(left, top, right, bottom)
            },
        )
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            safeInsets = SafeInsets.from(insets, ime.bottom)
            imeVisible = ime.bottom > 0
            applySafeInsets()
            insets
        }
        root.addOnLayoutChangeListener { _, left, _, right, _, _, _, _, _ ->
            val w = right - left
            if (w > 0 && w != lastAppliedWidth) applySafeInsets()
        }
        ViewCompat.requestApplyInsets(root)
        showLaunchCurtain()
        latestWebUrl = homeUrl()
        val openUrlExtra = intent?.getStringExtra(EXTRA_OPEN_URL)
        when {
            intent?.data?.let(UrlRouter::parseAppAuthCallback) != null -> handleAuthCallbackIntent(intent)
            !openUrlExtra.isNullOrBlank() -> {
                val target = if (UrlRouter.isTrustedOrigin(openUrlExtra, baseUrl())) openUrlExtra else homeUrl()
                latestWebUrl = target
                webView.loadUrl(target)
            }
            else -> {
                val saved = prefs.getString("url", homeUrl()) ?: homeUrl()
                val initial = if (UrlRouter.isTrustedOrigin(saved, baseUrl())) saved else homeUrl()
                latestWebUrl = initial
                webView.loadUrl(initial)
            }
        }
        updateDockBadge(PushPrefs.getUnreadCount(this))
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
        val currentWidth = root.width
        val layoutChanged = lastAppliedInsets != safeInsets || lastAppliedIme != imeVisible || lastAppliedWidth != currentWidth
        if (layoutChanged) {
            lastAppliedInsets = safeInsets
            lastAppliedIme = imeVisible
            lastAppliedWidth = currentWidth
            webView.layoutParams = (webView.layoutParams as FrameLayout.LayoutParams).apply { leftMargin = safeInsets.left; topMargin = safeInsets.top; rightMargin = safeInsets.right; bottomMargin = safeInsets.bottom }
            topGlass.layoutParams = FrameLayout.LayoutParams(-1, safeInsets.top)
            topDivider.layoutParams = FrameLayout.LayoutParams(-1, dp(.75f)).apply { topMargin = (safeInsets.top - dp(.75f)).coerceAtLeast(0) }
            progressLine.layoutParams = FrameLayout.LayoutParams(-1, dp(2.5f)).apply { leftMargin = safeInsets.left; rightMargin = safeInsets.right; topMargin = safeInsets.top }
            val availableWidth = (currentWidth - safeInsets.left - safeInsets.right).coerceAtLeast(0)
            dock.layoutParams = (dock.layoutParams as FrameLayout.LayoutParams).apply { width = min((availableWidth * .92f).toInt(), dp(420f)); leftMargin = 0; rightMargin = 0; bottomMargin = safeInsets.bottom + dp(10f); height = dp(62f); gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL }
            toastBanner.layoutParams = FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = safeInsets.top + dp(10f) }
            updateBanner?.let { view -> view.layoutParams = (view.layoutParams as FrameLayout.LayoutParams).apply { topMargin = safeInsets.top + dp(62f) } }
        }
        if (!PushPrefs.isDockEnabled(this)) {
            dock.visibility = View.GONE
            dock.isClickable = false
        } else if (panel == null) {
            dock.visibility = View.VISIBLE
            dock.alpha = if (imeVisible) 0f else dock.alpha.coerceAtLeast(.82f)
            dock.isClickable = !imeVisible
        }
    }

    private fun applySystemBarAppearance() {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = !palette.isDark
        controller.isAppearanceLightNavigationBars = !palette.isDark
        @Suppress("DEPRECATION")
        run {
            window.statusBarColor = Color.TRANSPARENT
            window.navigationBarColor = Color.TRANSPARENT
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        palette = GlassPalette.of(this)
        applySystemBarAppearance()
        backdropHost.background = AuroraBackgroundDrawable(this)
        topGlass.background = ColorDrawable(if (palette.isDark) Color.rgb(28, 32, 40) else Color.WHITE)
        topDivider.setBackgroundColor(if (palette.isDark) Color.argb(110, 200, 220, 255) else Color.argb(140, 255, 255, 255))
        webView.setBackgroundColor(if (palette.isDark) Color.rgb(13, 17, 23) else Color.WHITE)
        dock.updatePalette(palette)
        injectGlassCssIfAllowed(currentUrl())
        backdropHost.scheduleDockCapture(280L)
        applyGlassTextToTree(root)
    }

    private fun applyGlassTextToTree(view: View) {
        if (view is TextView) view.setTextColor(palette.primaryText)
        if (view is android.view.ViewGroup) for (index in 0 until view.childCount) applyGlassTextToTree(view.getChildAt(index))
    }

    private fun dp(value: Float) = (value * resources.displayMetrics.density).toInt()
    private fun currentUrl() = webView.url ?: defaultUrl
    internal fun currentBaseUrl() = baseUrl()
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
        if (UrlRouter.isTrustedOrigin(uri.toString(), baseUrl()) && UrlRouter.isFeishuAuthStart(uri, currentHost)) { beginAppFeishuAuth(uri); return true }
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
        val openUrlExtra = callbackIntent?.getStringExtra(EXTRA_OPEN_URL)
        if (!openUrlExtra.isNullOrBlank()) {
            val target = if (UrlRouter.isTrustedOrigin(openUrlExtra, baseUrl())) openUrlExtra else homeUrl()
            latestWebUrl = target
            webView.loadUrl(target)
            return
        }
        val callback = callbackIntent?.data?.let(UrlRouter::parseAppAuthCallback) ?: return
        if (!callback.ticket.isNullOrBlank()) {
            val verifier = prefs.getString(pendingVerifierKey, null)
            val origin = prefs.getString(pendingOriginKey, null)
            val expires = prefs.getLong(pendingExpiresKey, 0L)
            clearPendingAuth()
            if (verifier.isNullOrBlank() || origin.isNullOrBlank() || expires < System.currentTimeMillis() || !UrlRouter.isTrustedOrigin(origin, baseUrl())) {
                showToastBanner("飞书登录已超时，请重试")
                val fallback = homeUrl()
                latestWebUrl = fallback
                webView.loadUrl(fallback)
                return
            }
            val exchangeUrl = Uri.parse(origin.trimEnd('/') + "/auth/app-exchange")
                .buildUpon()
                .appendQueryParameter("ticket", callback.ticket)
                .appendQueryParameter("verifier", verifier)
                .build()
                .toString()
            latestWebUrl = exchangeUrl
            webView.loadUrl(exchangeUrl)
            return
        }
        if (!callback.error.isNullOrBlank()) {
            clearPendingAuth()
            showToastBanner(authErrorMessage(callback.error))
            val fallback = homeUrl()
            latestWebUrl = fallback
            webView.loadUrl(fallback)
        }
    }
    override fun onNewIntent(intent: Intent) { super.onNewIntent(intent); setIntent(intent); handleAuthCallbackIntent(intent) }

    private fun switchBaseUrl() {
        val next = if (baseUrl().startsWith("https://")) "http://10.24.4.208:4317" else "https://work.polarbearplan.cn"
        val nextHome = next + "/login/?returnTo=%2F%23%2Fworkbench"
        prefs.edit().putString("baseUrl", next).putString("url", nextHome).apply()
        latestWebUrl = nextHome
        webView.loadUrl(nextHome)
    }
    private fun launchFileChooser(withCamera: Boolean, image: Boolean) {
        val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(if (image) "image/*" else "*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        if (!withCamera) { fileChooser.launch(picker); return }
        val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE).also { val file = File(cacheDir, "camera").apply { mkdirs() }.resolve("capture-${System.currentTimeMillis()}.jpg"); cameraOutput = FileProvider.getUriForFile(this, "${packageName}.fileprovider", file); it.putExtra(MediaStore.EXTRA_OUTPUT, cameraOutput).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION) }
        fileChooser.launch(Intent.createChooser(picker, "选择图片").apply { putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(camera)) })
    }

    private fun addDock() {
        dock = GlassDockView(this, backdropHost, palette, { destination -> webView.loadUrl(destinationUrl(destination)); updateDockSelection(destination) }, { togglePanel() })
        root.addView(dock, FrameLayout.LayoutParams(-1, dp(62f), Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL))
        applyDockVisibility(animated = false)
        webView.setOnScrollChangeListener { _, _, scrollY, _, oldScrollY ->
            backdropHost.scheduleDockCapture(220L)
            if (imeVisible || !PushPrefs.isDockEnabled(this) || panel != null) return@setOnScrollChangeListener
            if (scrollY > oldScrollY + dp(4f)) dock.animate().translationY(dp(5f).toFloat()).alpha(.92f).setDuration(180).start()
            else if (scrollY < oldScrollY || scrollY <= dp(4f)) dock.animate().translationY(0f).alpha(1f).setDuration(220).start()
        }
    }
    private fun applyDockVisibility(animated: Boolean = false) {
        if (!::dock.isInitialized) return
        val enabled = PushPrefs.isDockEnabled(this)
        dock.animate().cancel()
        if (!enabled) {
            dock.visibility = View.GONE
            dock.isClickable = false
            dock.translationY = 0f
            return
        }
        if (panel != null) {
            dock.visibility = View.INVISIBLE
            dock.alpha = 0f
            dock.isClickable = false
            return
        }
        dock.visibility = View.VISIBLE
        dock.translationY = 0f
        dock.isClickable = !imeVisible
        val targetAlpha = if (imeVisible) 0f else 1f
        if (animated) dock.animate().alpha(targetAlpha).setDuration(180).start()
        else dock.alpha = targetAlpha
    }
    private fun resizeDockChildren() { dock.select(dockDestination, false) }
    private fun updateDockSelection(url: String) { updateDockSelection(DockDestination.fromUrl(url)) }
    private fun updateDockSelection(destination: DockDestination) { dockDestination = destination; if (::dock.isInitialized) dock.select(destination, true) }
    private fun updateDockBadge(unread: Int) { if (::dock.isInitialized) dock.setUnreadCount(unread) }

    private fun addToastBanner() {
        toastBanner = TextView(this).apply { gravity = Gravity.CENTER; textSize = 13f; setPadding(dp(18f), dp(10f), dp(18f), dp(10f)); applyGlassText(palette); GlassSurface.apply(this, 999f); alpha = 0f; visibility = View.INVISIBLE }
        root.addView(toastBanner, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL))
    }
    private fun showToastBanner(message: String) {
        val token = ++toastToken; toastBanner.text = message; toastBanner.visibility = View.VISIBLE; toastBanner.post { MacMotion.springSlideTopBanner(toastBanner, true) }
        scope.launch { delay(2400); if (token == toastToken) MacMotion.springSlideTopBanner(toastBanner, false) }
    }

    private var openingPanel = false
    private fun togglePanel() { if (panel == null && !openingPanel) openPanel() else closePanel() }
    private fun openPanel() {
        if (panel != null || openingPanel) return
        openingPanel = true
        dock.animate().cancel()
        dock.visibility = View.INVISIBLE
        dock.alpha = 0f
        dock.isClickable = false

        var shown = false
        val showNow = Runnable {
            if (shown || isFinishing || isDestroyed) return@Runnable
            shown = true
            openingPanel = false
            val scrim = View(this).apply { setBackgroundColor(palette.scrim); setOnClickListener { closePanel() } }
            root.addView(scrim, FrameLayout.LayoutParams(-1, -1))
            val controller = ControlCenterSheet(
                this, backdropHost, palette, { closePanel() },
                { destination -> webView.loadUrl(destinationUrl(destination)); updateDockSelection(destination) },
                { if (webView.canGoBack()) webView.goBack() },
                { if (webView.canGoForward()) webView.goForward() },
                { webView.reload() },
                { webView.clearCache(true); showToastBanner("缓存已清理") },
                { switchBaseUrl() },
                { webView.loadUrl(PushPrefs.settingsUrl(baseUrl())) },
                {
                    val next = !PushPrefs.isBackgroundPushEnabled(this)
                    PushPrefs.setBackgroundPushEnabled(this, next)
                    if (next) {
                        ensureNotificationPermissionIfNeeded(true)
                        GitpolarPushService.startIfAllowed(this)
                    } else {
                        GitpolarPushService.stop(this)
                    }
                    showToastBanner(if (next) "已开启后台实时通知" else "已关闭后台实时通知")
                    closePanel()
                },
                { closePanel(); OemKeepAliveHelper.openNotificationSettings(this) },
                { checkForUpdate(true) }
            )
            val sheet = controller.view
            sheet.tag = scrim
            panel = sheet
            panelController = controller
            val width = min(dp(420f), (root.width - dp(28f)).coerceAtLeast(dp(280f)))
            root.addView(sheet, FrameLayout.LayoutParams(width, -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply { bottomMargin = safeInsets.bottom + dp(12f) })
            MacMotion.springShowPanel(sheet)
        }

        // Wait 1 frame so Dock is invisible in the composited surface, then PixelCopy the clean WebView before showing sheet.
        root.postDelayed(showNow, 90L)
        root.post {
            backdropHost.prepareControlCenterBackdrop(blurDp = 2.6f) {
                root.removeCallbacks(showNow)
                if (!shown) showNow.run()
                else panelController?.refreshGlass()
            }
        }
    }
    private fun closePanel() {
        openingPanel = false
        val current = panel ?: return
        val scrim = current.tag as? View
        MacMotion.springHidePanel(current) {
            root.removeView(current)
            scrim?.let(root::removeView)
            panel = null
            panelController = null
            applyDockVisibility(animated = true)
            backdropHost.scheduleDockCapture(200L)
        }
    }
    private fun showLaunchCurtain() {
        val curtain = FrameLayout(this).apply { setBackgroundColor(if (palette.isDark) Color.argb(160, 9, 15, 29) else Color.argb(150, 235, 244, 255)) }
        val card = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; setPadding(dp(34f), dp(28f), dp(34f), dp(28f)); GlassSurface.apply(this, 30f); addView(ImageView(context).apply { setImageResource(R.drawable.ic_gitpolar); layoutParams = LinearLayout.LayoutParams(dp(58f), dp(58f)) }); addView(TextView(context).apply { text = "Gitpolar"; gravity = Gravity.CENTER; textSize = 25f; applyGlassText(palette); setPadding(0, dp(10f), 0, 0) }) }
        curtain.addView(card, FrameLayout.LayoutParams(dp(220f), -2, Gravity.CENTER)); root.addView(curtain, FrameLayout.LayoutParams(-1, -1))
        card.postDelayed({ card.animate().scaleX(1.05f).scaleY(1.05f).alpha(0f).setDuration(420).withEndAction { root.removeView(curtain) }.start(); curtain.animate().alpha(0f).setDuration(420).start() }, 650)
    }
    private fun scheduleUpdateCheck() { scope.launch { delay(1500); checkForUpdate(false) } }
    private fun syncWebDockPadding(url: String, dockEnabled: Boolean = PushPrefs.isDockEnabled(this)) {
        if (!::webView.isInitialized || !UrlRouter.isTrustedOrigin(url, baseUrl())) return
        val paddingJs = PushPrefs.webDockPaddingScript(dockEnabled)
        webView.evaluateJavascript("(function(){var b=document.body;if(!b)return;$paddingJs})();", null)
    }

    private fun injectGlassCssIfAllowed(url: String) {
        if (!UrlRouter.isTrustedOrigin(url, baseUrl())) return
        val theme = if (palette.isDark) "dark" else "light"
        val paddingJs = PushPrefs.webDockPaddingScript(PushPrefs.isDockEnabled(this))
        webView.evaluateJavascript("(function(){var h=document.documentElement;if(!h)return;h.dataset.theme='$theme';try{localStorage.setItem('theme','$theme')}catch(e){}var b=document.body;if(!b)return;${paddingJs}b.style.setProperty('scroll-behavior','smooth');b.style.setProperty('overscroll-behavior-y','contain');})();", null)
    }

    private fun syncAuthAndPushState(url: String) {
        val currentBase = baseUrl()
        if (!UrlRouter.isTrustedOrigin(url, currentBase)) return
        val host = Uri.parse(url).host.orEmpty()
        val baseHost = Uri.parse(currentBase).host.orEmpty()
        if (!host.equals(baseHost, true)) return
        val cookie = CookieManager.getInstance().getCookie(currentBase).orEmpty()
        if (cookie.isBlank()) {
            PushPrefs.clearSession(this)
            GitpolarPushService.stop(this)
            updateDockBadge(0)
            return
        }
        PushPrefs.setBaseUrl(this, baseUrl())
        PushPrefs.setCookieHeader(this, cookie)
        scope.launch(Dispatchers.IO) {
            val conn = runCatching {
                (URL(baseUrl().trimEnd('/') + "/api/notifications/summary").openConnection() as HttpURLConnection).apply {
                    connectTimeout = 5_000
                    readTimeout = 5_000
                    requestMethod = "GET"
                    instanceFollowRedirects = false
                    setRequestProperty("Cookie", cookie)
                }
            }.getOrNull() ?: return@launch
            try {
                when (val code = conn.responseCode) {
                    401, 403 -> {
                        PushPrefs.clearSession(this@MainActivity)
                        GitpolarPushService.stop(this@MainActivity)
                        withContext(Dispatchers.Main) { updateDockBadge(0) }
                    }
                    in 200..299 -> {
                        val body = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                        val total = runCatching { JSONObject(body).optInt("totalUnread", 0) }.getOrDefault(0)
                        PushPrefs.setLoggedIn(this@MainActivity, true)
                        PushPrefs.setUnreadCount(this@MainActivity, total)
                        withContext(Dispatchers.Main) {
                            updateDockBadge(total)
                            ensureNotificationPermissionIfNeeded(false)
                            if (PushPrefs.isBackgroundPushEnabled(this@MainActivity)) GitpolarPushService.startIfAllowed(this@MainActivity)
                        }
                    }
                }
            } catch (_: Exception) {
            } finally {
                conn.disconnect()
            }
        }
    }

    private fun ensureNotificationPermissionIfNeeded(forcePrompt: Boolean) {
        if (android.os.Build.VERSION.SDK_INT < 33) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        if (!forcePrompt && PushPrefs.hasAskedNotificationPermission(this)) return
        PushPrefs.markNotificationPermissionAsked(this)
        notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }
    private fun checkWebUpdate() { scope.launch(Dispatchers.IO) { val connection = runCatching { (URL(baseUrl().trimEnd('/') + "/api/runtime").openConnection() as HttpURLConnection).apply { connectTimeout = 5000; readTimeout = 5000 } }.getOrNull() ?: return@launch; val remote = try { JSONObject(connection.inputStream.bufferedReader().use { it.readText() }) } catch (_: Exception) { null } finally { connection.disconnect() }; remote ?: return@launch; val build = remote.optString("build"); val changed = loadedWebBuild != null && build.isNotBlank() && build != loadedWebBuild || remote.optBoolean("updateAvailable"); if (loadedWebBuild == null) loadedWebBuild = build; if (changed) withContext(Dispatchers.Main) { showWebUpdateBanner() } } }
    private fun showWebUpdateBanner() { if (updateBanner != null) return; val banner = TextView(this).apply { text = "工作台已上线新版本 · 点此刷新"; gravity = Gravity.CENTER; textSize = 13f; applyGlassText(palette); GlassSurface.apply(this, 999f); setPadding(dp(18f), dp(10f), dp(18f), dp(10f)); setOnClickListener { webView.clearCache(true); loadedWebBuild = null; webView.reload(); hideWebUpdateBanner() } }; updateBanner = banner; root.addView(banner, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = safeInsets.top + dp(62f) }) }
    private fun hideWebUpdateBanner() { updateBanner?.let { root.removeView(it); updateBanner = null } }
    private fun checkForUpdate(force: Boolean) { lastUpdateCheck = System.currentTimeMillis(); scope.launch { val release = runCatching { UpdateChecker.latest(this@MainActivity, BuildConfig.VERSION_CODE, baseUrl()) }.getOrNull(); if (release != null) showUpdate(release) else if (force) showToastBanner("当前已是最新版本") } }


    private fun showUpdate(release: ReleaseInfo) {
        if (updateDialog != null) return
        updateMandatory = release.mandatory
        GlassSurface.blur(webView, true)
        val scrim = View(this).apply { setBackgroundColor(palette.scrim); setOnClickListener { if (!updateMandatory) closeUpdateDialog() } }; root.addView(scrim, 0, FrameLayout.LayoutParams(-1, -1))
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(24f), dp(24f), dp(24f), dp(24f)); GlassSurface.apply(this, 28f) }
        box.addView(TextView(this).apply { text = "应用更新"; textSize = 12f; applyGlassText(palette, true) })
        box.addView(TextView(this).apply { text = "v${BuildConfig.VERSION_NAME}  →  v${release.versionName}"; textSize = 20f; applyGlassText(palette); setPadding(0, dp(4f), 0, 0) })
        box.addView(TextView(this).apply { text = "${formatFileSize(release.sizeBytes)}\n${release.releaseNotes}"; textSize = 14f; applyGlassText(palette, true); setPadding(0, dp(12f), 0, dp(12f)) })
        val progressTrack = FrameLayout(this).apply { background = GradientDrawable().apply { setColor(if (palette.isDark) Color.argb(95, 255, 255, 255) else Color.argb(150, 210, 224, 246)); cornerRadius = dp(999f).toFloat() }; visibility = View.GONE }
        val progressFill = View(this).apply { background = GradientDrawable().apply { setColor(palette.accent); cornerRadius = dp(999f).toFloat() } }; progressTrack.addView(progressFill, FrameLayout.LayoutParams(0, dp(8f))); box.addView(progressTrack, LinearLayout.LayoutParams(-1, dp(8f)))
        val status = TextView(this).apply { applyGlassText(palette, true); setPadding(0, dp(8f), 0, dp(8f)) }; box.addView(status)
        val updateButton = TextView(this).apply {
            text = "立即更新"; gravity = Gravity.CENTER; textSize = 16f; setTypeface(typeface, android.graphics.Typeface.BOLD); setTextColor(Color.WHITE); background = GradientDrawable().apply { setColor(palette.accent); cornerRadius = dp(999f).toFloat() }; setPadding(0, dp(14f), 0, dp(14f)); MacMotion.press(this)
            setOnClickListener { progressTrack.visibility = View.VISIBLE; scope.launch { runCatching { UpdateManager.downloadAndInstall(this@MainActivity, release) { downloaded, total -> runOnUiThread { val fraction = if (total > 0) (downloaded.toFloat() / total).coerceIn(0f, 1f) else 0f; progressFill.layoutParams = (progressFill.layoutParams as FrameLayout.LayoutParams).apply { width = (progressTrack.width * fraction).toInt().coerceAtLeast(if (fraction > 0) dp(8f) else 0) }; progressFill.requestLayout(); status.text = "下载 ${String.format(Locale.US, "%.1f MB", downloaded / 1024f / 1024f)}" } } }.onSuccess { status.text = "✓ SHA-256 校验通过"; if (!UpdateManager.canInstall(this@MainActivity)) pendingInstallApkFile = it }.onFailure { status.text = it.message ?: "更新失败" } } }
        }
        box.addView(updateButton); if (!release.mandatory) box.addView(TextView(this).apply { text = "稍后再说"; gravity = Gravity.CENTER; applyGlassText(palette, true); setPadding(0, dp(14f), 0, 0); setOnClickListener { closeUpdateDialog() } })
        updateDialog = box; box.tag = scrim; root.addView(box, FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .86f).toInt(), -2, Gravity.CENTER));
        MacMotion.springShowPanel(box)
    }
    private fun closeUpdateDialog() {
        if (updateMandatory) return
        updateDialog?.let { view ->
            val scrim = view.tag as? View
            MacMotion.springHidePanel(view) { root.removeView(view); scrim?.let(root::removeView); updateDialog = null; updateMandatory = false; GlassSurface.blur(webView, false) }
        }
    }

    private fun showOffline() {
        if (offlineCard != null) return
        val card = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; setPadding(dp(24f), dp(20f), dp(24f), dp(20f)); GlassSurface.apply(this, 26f) }
        card.addView(TextView(this).apply { text = "暂时无法连接工作台"; textSize = 18f; applyGlassText(palette) })
        val actions = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setPadding(0, dp(14f), 0, 0) }
        val reload = TextView(this).apply { text = "重新加载"; gravity = Gravity.CENTER; textSize = 13f; setTextColor(Color.WHITE); background = GradientDrawable().apply { setColor(palette.accent); cornerRadius = dp(999f).toFloat() }; setOnClickListener { webView.reload(); hideOffline() }; MacMotion.press(this) }
        val switch = TextView(this).apply { text = "切换出口"; gravity = Gravity.CENTER; textSize = 13f; applyGlassText(palette); background = GlassChrome.pill(this@MainActivity, palette); setOnClickListener { switchBaseUrl(); hideOffline() }; MacMotion.press(this) }
        actions.addView(reload, LinearLayout.LayoutParams(0, dp(46f), 1f).apply { setMargins(0, 0, dp(5f), 0) }); actions.addView(switch, LinearLayout.LayoutParams(0, dp(46f), 1f).apply { setMargins(dp(5f), 0, 0, 0) }); card.addView(actions)
        offlineCard = card; root.addView(card, FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .82f).toInt(), -2, Gravity.CENTER)); MacMotion.springShowPanel(card)
    }
    private fun hideOffline() { offlineCard?.let { root.removeView(it); offlineCard = null } }
    override fun onPause() {
        PushPrefs.isAppInForeground = false
        if (::backdropHost.isInitialized) backdropHost.cancelPendingCaptures()
        CookieManager.getInstance().flush()
        super.onPause()
    }
    override fun onResume() {
        super.onResume()
        PushPrefs.isAppInForeground = true
        applyDockVisibility(animated = false)
        GitpolarPushService.clearUnreadNotifications(this)
        updateDockBadge(PushPrefs.getUnreadCount(this))
        UpdateManager.resumePendingInstallIfPermitted(this)
        if (::webView.isInitialized && UrlRouter.isTrustedOrigin(webView.url ?: latestWebUrl, baseUrl())) {
            webView.evaluateJavascript("window.dispatchEvent(new CustomEvent('gitpolar:android-resume'));", null)
        }
        backdropHost.scheduleDockCapture(260L)
        checkWebUpdate()
        if (System.currentTimeMillis() - lastUpdateCheck > 15 * 60 * 1000) checkForUpdate(false)
    }
    override fun onDestroy() {
        if (::backdropHost.isInitialized) backdropHost.cancelPendingCaptures()
        runCatching { unregisterReceiver(unreadReceiver) }
        scope.cancel()
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        const val EXTRA_OPEN_URL = "gitpolar_open_url"
    }
}


