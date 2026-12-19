package cn.polarbearplan.gitpolar

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.MediaStore
import android.util.Base64
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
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
import kotlin.math.min

class MainActivity : AppCompatActivity() {
    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var progressLine: View
    private lateinit var topBarFill: View
    private lateinit var topDivider: View
    private lateinit var dock: FrameLayout
    private lateinit var dockThumb: View
    private lateinit var dockBadgeDot: View
    private lateinit var toastBanner: TextView
    private var isWebDark: Boolean = false
    private var panel: View? = null
    private var updateDialog: AlertDialog? = null
    private var offlineCard: View? = null
    private var updateBanner: View? = null
    private var uploadCallback: ValueCallback<Array<Uri>>? = null
    private var cameraOutput: Uri? = null
    private var lastUpdateCheck = 0L
    private var loadedWebBuild: String? = null
    private var lastBack = 0L
    private var safeInsets = SafeInsets(0, 0, 0, 0)
    private var imeVisible = false
    private var toastToken = 0
    private var dockDestination = DockDestination.WORKBENCH
    private val scope = MainScope()
    private val prefs by lazy { getSharedPreferences("gitpolar", MODE_PRIVATE) }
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

    private val cameraPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        launchFileChooser(granted, true)
    }

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) {
            showToastBanner("已开启系统通知权限")
            GitpolarPushService.startIfAllowed(this)
        }
    }

    inner class AndroidBridge {
        private fun isAllowedOrigin(): Boolean {
            val host = runCatching { Uri.parse(currentUrl()).host.orEmpty() }.getOrDefault("")
            val baseHost = runCatching { Uri.parse(baseUrl()).host.orEmpty() }.getOrDefault("")
            return host.isNotEmpty() && (host.equals(baseHost, true) || host in setOf("work.polarbearplan.cn", "10.24.4.208", "gitpolar.10-24-4-208.sslip.io"))
        }

        @JavascriptInterface
        fun getInfo(): String {
            if (!isAllowedOrigin()) return "{}"
            val nm = getSystemService(android.app.NotificationManager::class.java)
            return JSONObject().apply {
                put("versionName", UpdateChecker.installedVersionName(this@MainActivity))
                put("versionCode", UpdateChecker.installedVersionCode(this@MainActivity))
                put("baseUrl", baseUrl())
                put("bgPushEnabled", PushPrefs.isBackgroundPushEnabled(this@MainActivity))
                put("notificationsEnabled", nm?.areNotificationsEnabled() == true)
                put("pushConnected", GitpolarPushService.streamConnected)
                put("pushStatus", GitpolarPushService.getDiagnosticSummary(this@MainActivity))
                put("unreadCount", PushPrefs.getUnreadCount(this@MainActivity))
            }.toString()
        }

        @JavascriptInterface
        fun checkUpdate() {
            if (!isAllowedOrigin()) return
            runOnUiThread { checkForUpdate(true) }
        }

        @JavascriptInterface
        fun setBgPushEnabled(enabled: Boolean) {
            if (!isAllowedOrigin()) return
            PushPrefs.setBackgroundPushEnabled(this@MainActivity, enabled)
            if (enabled) GitpolarPushService.startIfAllowed(this@MainActivity) else GitpolarPushService.stop(this@MainActivity)
        }

        @JavascriptInterface
        fun sendTestNotification() {
            if (!isAllowedOrigin()) return
            ensureNotificationPermissionIfNeeded(forcePrompt = true)
            GitpolarPushService.scheduleTestNotification(this@MainActivity, 3_000L)
        }

        @JavascriptInterface
        fun openNotificationSettings() {
            if (!isAllowedOrigin()) return
            runOnUiThread { OemKeepAliveHelper.openNotificationSettings(this@MainActivity) }
        }

        @JavascriptInterface
        fun openKeepAliveSettings() {
            if (!isAllowedOrigin()) return
            runOnUiThread { OemKeepAliveHelper.openAutoStartOrAppDetails(this@MainActivity) }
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
        isWebDark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        PushPrefs.setBaseUrl(this, baseUrl())
        GitpolarPushService.ensureChannels(this)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT

        root = FrameLayout(this)
        setContentView(root)
        topBarFill = View(this)
        root.addView(topBarFill, FrameLayout.LayoutParams(-1, 0))

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.databaseEnabled = true
            settings.allowFileAccess = true
            settings.allowContentAccess = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            settings.userAgentString += " GitpolarAndroid/${UpdateChecker.installedVersionName(this@MainActivity)}"
            addJavascriptInterface(AndroidBridge(), "GitpolarAndroid")
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = route(request.url)
                override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
                    hideOffline()
                    updateDockSelection(url)
                    checkWebUpdate()
                }
                override fun onPageFinished(view: WebView, url: String) {
                    CookieManager.getInstance().flush()
                    updateDockSelection(url)
                    syncPageThemeAndBottomInset(url)
                    syncAuthAndPushState(url)
                    checkWebUpdate()
                    hideOffline()
                }
                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                    if (request.isForMainFrame) showOffline()
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onProgressChanged(view: WebView, newProgress: Int) {
                    progressLine.scaleX = newProgress / 100f
                    progressLine.alpha = if (newProgress >= 100) 0f else 1f
                }
                override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                    uploadCallback?.onReceiveValue(null)
                    uploadCallback = callback
                    val image = params.acceptTypes.any { it.contains("image/", true) }
                    val needsCamera = params.isCaptureEnabled || image
                    if (needsCamera && ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                        cameraPermission.launch(Manifest.permission.CAMERA)
                    } else {
                        launchFileChooser(needsCamera, image)
                    }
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
            setBackgroundColor(Color.rgb(9, 105, 218))
            alpha = 0f
            pivotX = 0f
        }
        root.addView(progressLine, FrameLayout.LayoutParams(-1, dp(2f)))
        topDivider = View(this)
        root.addView(topDivider, FrameLayout.LayoutParams(-1, dp(0.75f)))

        addDock()
        addToastBanner()
        applyChromeTheme()

        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            safeInsets = SafeInsets.from(insets, ime.bottom)
            imeVisible = ime.bottom > 0
            applySafeInsets()
            insets
        }
        ViewCompat.requestApplyInsets(root)

        val openUrlExtra = intent?.getStringExtra(EXTRA_OPEN_URL)
        when {
            intent?.data?.let(UrlRouter::parseAppAuthCallback) != null -> handleAuthCallbackIntent(intent)
            !openUrlExtra.isNullOrBlank() -> webView.loadUrl(openUrlExtra)
            else -> webView.loadUrl(prefs.getString("url", homeUrl()) ?: homeUrl())
        }

        scheduleUpdateCheck()
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    panel != null -> closePanel()
                    webView.canGoBack() -> webView.goBack()
                    else -> {
                        showToastBanner("再按一次退出 Gitpolar")
                        if (lastBack + 2000 > System.currentTimeMillis()) finish() else lastBack = System.currentTimeMillis()
                    }
                }
            }
        })
    }

    private fun pageBgColor() = if (isWebDark) Color.rgb(13, 17, 23) else Color.WHITE
    private fun barBgColor() = if (isWebDark) Color.rgb(1, 4, 9) else Color.rgb(246, 248, 250)
    private fun surfaceColor() = if (isWebDark) Color.rgb(21, 27, 35) else Color.WHITE
    private fun borderColor() = if (isWebDark) Color.rgb(61, 68, 77) else Color.rgb(209, 217, 224)
    private fun primaryTextColor() = if (isWebDark) Color.rgb(240, 246, 252) else Color.rgb(31, 35, 40)
    private fun secondaryTextColor() = if (isWebDark) Color.rgb(145, 152, 161) else Color.rgb(89, 99, 110)
    private fun accentColor() = if (isWebDark) Color.rgb(68, 147, 248) else Color.rgb(9, 105, 218)

    private fun applyChromeTheme() {
        root.setBackgroundColor(pageBgColor())
        webView.setBackgroundColor(pageBgColor())
        topBarFill.setBackgroundColor(barBgColor())
        topDivider.setBackgroundColor(borderColor())
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = !isWebDark
        controller.isAppearanceLightNavigationBars = !isWebDark

        dock.background = GradientDrawable().apply {
            setColor(if (isWebDark) Color.argb(242, 21, 27, 35) else Color.argb(246, 246, 248, 250))
            cornerRadius = dp(999f).toFloat()
            setStroke(dp(1f), borderColor())
        }
        dockThumb.background = GradientDrawable().apply {
            setColor(if (isWebDark) Color.argb(55, 68, 147, 248) else Color.argb(30, 9, 105, 218))
            cornerRadius = dp(999f).toFloat()
        }
        for (i in 1 until dock.childCount) {
            val child = dock.getChildAt(i)
            if (child is ImageView) child.setColorFilter(primaryTextColor())
        }
        toastBanner.setTextColor(primaryTextColor())
        toastBanner.background = GradientDrawable().apply {
            setColor(surfaceColor())
            cornerRadius = dp(999f).toFloat()
            setStroke(dp(1f), borderColor())
        }
    }

    private fun applySafeInsets() {
        webView.layoutParams = (webView.layoutParams as FrameLayout.LayoutParams).apply {
            leftMargin = safeInsets.left
            topMargin = safeInsets.top
            rightMargin = safeInsets.right
            bottomMargin = safeInsets.bottom
        }
        topBarFill.layoutParams = FrameLayout.LayoutParams(-1, safeInsets.top)
        topDivider.layoutParams = FrameLayout.LayoutParams(-1, dp(0.75f)).apply {
            topMargin = (safeInsets.top - dp(0.75f)).coerceAtLeast(0)
        }
        progressLine.layoutParams = FrameLayout.LayoutParams(-1, dp(2f)).apply {
            leftMargin = safeInsets.left
            rightMargin = safeInsets.right
            topMargin = safeInsets.top
        }
        val availableWidth = (root.width - safeInsets.left - safeInsets.right).coerceAtLeast(0)
        dock.layoutParams = (dock.layoutParams as FrameLayout.LayoutParams).apply {
            width = min((availableWidth * 0.92f).toInt(), dp(420f))
            leftMargin = 0
            rightMargin = 0
            bottomMargin = safeInsets.bottom + dp(10f)
            height = dp(56f)
            gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
        }
        toastBanner.layoutParams = FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply {
            topMargin = safeInsets.top + dp(10f)
        }
        updateBanner?.let { view ->
            view.layoutParams = (view.layoutParams as FrameLayout.LayoutParams).apply {
                topMargin = safeInsets.top + dp(56f)
            }
        }
        dock.visibility = if (imeVisible) View.GONE else View.VISIBLE
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        isWebDark = (newConfig.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        applyChromeTheme()
    }

    private fun dp(value: Float) = (value * resources.displayMetrics.density).toInt()
    private fun currentUrl() = webView.url ?: PushPrefs.DEFAULT_PUBLIC_BASE + "/login/?returnTo=%2F%23%2Fworkbench"
    private fun baseUrl() = prefs.getString("baseUrl", PushPrefs.DEFAULT_PUBLIC_BASE) ?: PushPrefs.DEFAULT_PUBLIC_BASE
    private fun homeUrl() = baseUrl() + "/login/?returnTo=%2F%23%2Fworkbench"
    private fun destinationUrl(destination: DockDestination) = when (destination) {
        DockDestination.WORKBENCH -> baseUrl() + "/#/workbench"
        DockDestination.PROCUREMENT -> baseUrl() + "/procurement/"
        DockDestination.WAREHOUSE -> baseUrl() + "/warehouse/"
        DockDestination.MORE -> currentUrl()
    }

    private fun route(uri: Uri): Boolean {
        val currentHost = Uri.parse(currentUrl()).host.orEmpty()
        if (UrlRouter.isFeishuAuthStart(uri, currentHost)) {
            beginAppFeishuAuth(uri)
            return true
        }
        if (UrlRouter.parseAppAuthCallback(uri) != null) {
            handleAuthCallbackIntent(Intent(Intent.ACTION_VIEW, uri))
            return true
        }
        if (uri.scheme in listOf("feishu", "lark", "intent")) {
            runCatching { startActivity(UrlRouter.externalIntent(uri)) }
            return true
        }
        if (UrlRouter.shouldStayInApp(uri, currentHost)) return false
        runCatching { startActivity(UrlRouter.externalIntent(uri)) }
        return true
    }

    private fun encodeUrl(bytes: ByteArray) = Base64.encodeToString(bytes, Base64.URL_SAFE or Base64.NO_PADDING or Base64.NO_WRAP)

    private fun beginAppFeishuAuth(source: Uri) {
        val verifier = encodeUrl(ByteArray(32).also { SecureRandom().nextBytes(it) })
        val challenge = encodeUrl(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII)))
        val sourceOrigin = Uri.Builder().scheme(source.scheme).encodedAuthority(source.encodedAuthority).build().toString()
        prefs.edit()
            .putString(pendingVerifierKey, verifier)
            .putString(pendingOriginKey, sourceOrigin)
            .putLong(pendingExpiresKey, System.currentTimeMillis() + 5 * 60 * 1000)
            .commit()
        val authUri = Uri.parse(sourceOrigin).buildUpon().path("/auth/feishu").apply {
            source.getQueryParameter("returnTo")?.let { appendQueryParameter("returnTo", it) }
            appendQueryParameter("app", "android")
            appendQueryParameter("appChallenge", challenge)
        }.build()
        showToastBanner("正在通过飞书授权，完成后将自动返回")
        runCatching { CustomTabsIntent.Builder().build().launchUrl(this, authUri) }
            .getOrElse { startActivity(Intent(Intent.ACTION_VIEW, authUri)) }
    }

    private fun clearPendingAuth() {
        prefs.edit().remove(pendingVerifierKey).remove(pendingOriginKey).remove(pendingExpiresKey).commit()
    }

    private fun authErrorMessage(error: String?) = when (error) {
        "not-allowed" -> "该飞书账号尚未获准加入工作区"
        "identity-conflict" -> "该飞书身份已绑定其他账号"
        "cancelled" -> "已取消飞书授权"
        else -> "飞书登录未完成，请重试"
    }

    private fun handleAuthCallbackIntent(callbackIntent: Intent?) {
        val openUrlExtra = callbackIntent?.getStringExtra(EXTRA_OPEN_URL)
        if (!openUrlExtra.isNullOrBlank()) {
            webView.loadUrl(openUrlExtra)
            return
        }
        val callback = callbackIntent?.data?.let(UrlRouter::parseAppAuthCallback) ?: return
        if (!callback.ticket.isNullOrBlank()) {
            val verifier = prefs.getString(pendingVerifierKey, null)
            val origin = prefs.getString(pendingOriginKey, null)
            val expires = prefs.getLong(pendingExpiresKey, 0L)
            clearPendingAuth()
            if (verifier.isNullOrBlank() || origin.isNullOrBlank() || expires < System.currentTimeMillis()) {
                showToastBanner("飞书登录已超时，请重试")
                webView.loadUrl(homeUrl())
                return
            }
            webView.loadUrl(
                Uri.parse(origin.trimEnd('/') + "/auth/app-exchange").buildUpon()
                    .appendQueryParameter("ticket", callback.ticket)
                    .appendQueryParameter("verifier", verifier)
                    .build().toString()
            )
            return
        }
        if (!callback.error.isNullOrBlank()) {
            clearPendingAuth()
            showToastBanner(authErrorMessage(callback.error))
            webView.loadUrl(homeUrl())
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleAuthCallbackIntent(intent)
    }

    private fun switchBaseUrl() {
        val next = if (baseUrl().startsWith("https://")) PushPrefs.DEFAULT_LAN_BASE else PushPrefs.DEFAULT_PUBLIC_BASE
        prefs.edit().putString("baseUrl", next).putString("url", "$next/login/?returnTo=%2F%23%2Fworkbench").apply()
        PushPrefs.setBaseUrl(this, next)
        loadedWebBuild = null
        webView.loadUrl(homeUrl())
    }

    private fun launchFileChooser(withCamera: Boolean, image: Boolean) {
        val picker = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(if (image) "image/*" else "*/*")
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        if (!withCamera) {
            fileChooser.launch(picker)
            return
        }
        val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE).also {
            val file = File(cacheDir, "camera").apply { mkdirs() }.resolve("capture-${System.currentTimeMillis()}.jpg")
            cameraOutput = FileProvider.getUriForFile(this, "${packageName}.fileprovider", file)
            it.putExtra(MediaStore.EXTRA_OUTPUT, cameraOutput)
                .addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        fileChooser.launch(Intent.createChooser(picker, "选择图片").apply {
            putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(camera))
        })
    }

    private fun addDock() {
        dock = FrameLayout(this).apply { elevation = dp(6f).toFloat() }
        root.addView(dock, FrameLayout.LayoutParams(-1, dp(56f), Gravity.BOTTOM))
        dockThumb = View(this)
        dock.addView(dockThumb, FrameLayout.LayoutParams(0, dp(42f)).apply { topMargin = dp(7f) })
        val destinations = listOf(
            DockDestination.WORKBENCH to R.drawable.ic_nav_home,
            DockDestination.PROCUREMENT to R.drawable.ic_nav_box,
            DockDestination.WAREHOUSE to R.drawable.ic_nav_camera,
            DockDestination.MORE to R.drawable.ic_nav_grid,
        )
        destinations.forEach { (dest, iconRes) ->
            val button = ImageView(this).apply {
                setImageResource(iconRes)
                scaleType = ImageView.ScaleType.CENTER
                isClickable = true
                contentDescription = when (dest) {
                    DockDestination.WORKBENCH -> "工作台"
                    DockDestination.PROCUREMENT -> "采购"
                    DockDestination.WAREHOUSE -> "AI 入库"
                    DockDestination.MORE -> "更多与设置"
                }
                setOnClickListener {
                    performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK)
                    if (dest == DockDestination.MORE) togglePanel()
                    else {
                        webView.loadUrl(destinationUrl(dest))
                        updateDockSelection(dest)
                    }
                }
                MacMotion.press(this)
            }
            dock.addView(button, FrameLayout.LayoutParams(0, -1))
            button.post { resizeDockChildren() }
        }
        dockBadgeDot = View(this).apply {
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.rgb(207, 34, 46))
            }
            visibility = View.GONE
        }
        dock.addView(dockBadgeDot, FrameLayout.LayoutParams(dp(8f), dp(8f)))
        dock.post { resizeDockChildren() }
    }

    private fun resizeDockChildren() {
        if (dock.width <= 0) return
        val cell = dock.width / 4
        dockThumb.layoutParams = (dockThumb.layoutParams as FrameLayout.LayoutParams).apply { width = cell - dp(8f); leftMargin = dp(4f) }
        for (index in 1..4) {
            dock.getChildAt(index).layoutParams = (dock.getChildAt(index).layoutParams as FrameLayout.LayoutParams).apply {
                width = cell
                leftMargin = (index - 1) * cell
            }
        }
        dockBadgeDot.layoutParams = (dockBadgeDot.layoutParams as FrameLayout.LayoutParams).apply {
            leftMargin = cell * 3 + cell / 2 + dp(9f)
            topMargin = dp(12f)
        }
        moveDockThumb(dockDestination, false)
    }

    private fun updateDockBadge(unread: Int) {
        if (::dockBadgeDot.isInitialized) {
            dockBadgeDot.visibility = if (unread > 0) View.VISIBLE else View.GONE
        }
    }

    private fun updateDockSelection(url: String) = updateDockSelection(DockDestination.fromUrl(url))
    private fun updateDockSelection(destination: DockDestination) {
        dockDestination = destination
        moveDockThumb(destination, true)
    }

    private fun moveDockThumb(destination: DockDestination, animated: Boolean) {
        if (!::dockThumb.isInitialized || dock.width <= 0) return
        val index = when (destination) {
            DockDestination.WORKBENCH -> 0
            DockDestination.PROCUREMENT -> 1
            DockDestination.WAREHOUSE -> 2
            DockDestination.MORE -> 3
        }
        val target = (dock.width / 4f) * index
        if (!animated) dockThumb.translationX = target
        else SpringAnimation(dockThumb, DynamicAnimation.TRANSLATION_X).apply {
            spring = SpringForce(target).apply { stiffness = 650f; dampingRatio = 0.8f }
        }.start()
    }

    private fun addToastBanner() {
        toastBanner = TextView(this).apply {
            gravity = Gravity.CENTER
            textSize = 13f
            setPadding(dp(16f), dp(9f), dp(16f), dp(9f))
            alpha = 0f
            visibility = View.INVISIBLE
        }
        root.addView(toastBanner, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL))
    }

    private fun showToastBanner(message: String) {
        val token = ++toastToken
        toastBanner.text = message
        toastBanner.visibility = View.VISIBLE
        toastBanner.post { MacMotion.springSlideTopBanner(toastBanner, true) }
        scope.launch {
            delay(2400)
            if (token == toastToken) MacMotion.springSlideTopBanner(toastBanner, false)
        }
    }

    private fun cardBg(radiusDp: Float = 10f, fill: Int = surfaceColor()) = GradientDrawable().apply {
        setColor(fill)
        cornerRadius = dp(radiusDp).toFloat()
        setStroke(dp(1f), borderColor())
    }

    private fun togglePanel() { if (panel == null) openPanel() else closePanel() }

    private fun openPanel() {
        if (panel != null) return
        val scrim = View(this).apply {
            setBackgroundColor(Color.argb(110, 0, 0, 0))
            setOnClickListener { closePanel() }
        }
        root.addView(scrim, root.indexOfChild(dock), FrameLayout.LayoutParams(-1, -1))

        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(16f), dp(16f), dp(16f), dp(16f))
            background = cardBg(14f)
            elevation = dp(10f).toFloat()
        }
        val header = LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL }
        header.addView(ImageView(this).apply {
            setImageResource(R.drawable.ic_gitpolar)
            layoutParams = LinearLayout.LayoutParams(dp(34f), dp(34f))
        })
        header.addView(TextView(this).apply {
            text = "Gitpolar v${UpdateChecker.installedVersionName(this@MainActivity)}"
            textSize = 15f
            setTextColor(primaryTextColor())
            setPadding(dp(10f), 0, 0, 0)
            layoutParams = LinearLayout.LayoutParams(0, -2, 1f)
        })
        header.addView(TextView(this).apply {
            text = if (baseUrl().startsWith("https://")) "● 外网" else "● 内网"
            textSize = 12f
            setTextColor(if (baseUrl().startsWith("https://")) Color.rgb(31, 136, 61) else accentColor())
            setPadding(dp(8f), 0, dp(8f), 0)
        })
        header.addView(ImageView(this).apply {
            setImageResource(R.drawable.ic_nav_close)
            setColorFilter(secondaryTextColor())
            contentDescription = "关闭"
            scaleType = ImageView.ScaleType.CENTER
            setOnClickListener { closePanel() }
            layoutParams = LinearLayout.LayoutParams(dp(36f), dp(36f))
        })
        content.addView(header)

        val statusText = TextView(this).apply {
            text = "通知：${GitpolarPushService.getDiagnosticSummary(this@MainActivity)}"
            textSize = 12f
            setTextColor(secondaryTextColor())
            setPadding(0, dp(6f), 0, dp(10f))
        }
        content.addView(statusText)

        val tiles = listOf(
            Triple(R.drawable.ic_nav_bell, "通知中心", "查看提醒与消息") to { webView.loadUrl(baseUrl() + "/notifications/") },
            Triple(R.drawable.ic_nav_docs, "协作文档", "打开文档空间") to { webView.loadUrl(baseUrl() + "/collab-docs/") },
            Triple(R.drawable.ic_nav_home, "个人资料", "下载与 App 设置") to { webView.loadUrl(baseUrl() + "/#/profile") },
            Triple(R.drawable.ic_nav_globe, "网址导航", "常用站点目录") to { webView.loadUrl(baseUrl() + "/links/") },
        )
        tiles.chunked(2).forEach { pair ->
            val row = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
            pair.forEach { (meta, action) ->
                row.addView(quickTile(meta.first, meta.second, meta.third, action), LinearLayout.LayoutParams(0, dp(60f), 1f).apply {
                    setMargins(dp(3f), dp(3f), dp(3f), dp(3f))
                })
            }
            content.addView(row)
        }

        val notifyRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(8f), 0, dp(4f))
        }
        val pushEnabled = PushPrefs.isBackgroundPushEnabled(this)
        notifyRow.addView(actionButton(if (pushEnabled) "关闭后台通知" else "开启后台通知") {
            val next = !PushPrefs.isBackgroundPushEnabled(this)
            PushPrefs.setBackgroundPushEnabled(this, next)
            if (next) {
                ensureNotificationPermissionIfNeeded(forcePrompt = true)
                GitpolarPushService.startIfAllowed(this)
            } else {
                GitpolarPushService.stop(this)
            }
            showToastBanner(if (next) "已开启后台实时通知" else "已关闭后台实时通知")
            closePanel()
        }, LinearLayout.LayoutParams(0, dp(38f), 1f).apply { setMargins(dp(3f), 0, dp(3f), 0) })
        notifyRow.addView(actionButton("发送测试通知") {
            ensureNotificationPermissionIfNeeded(forcePrompt = true)
            GitpolarPushService.scheduleTestNotification(this, 3_000L)
            showToastBanner("3 秒后发送测试通知，可先锁屏")
            closePanel()
        }, LinearLayout.LayoutParams(0, dp(38f), 1f).apply { setMargins(dp(3f), 0, dp(3f), 0) })
        content.addView(notifyRow)

        val sysRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(4f), 0, dp(8f))
        }
        sysRow.addView(actionButton("通知与角标") {
            closePanel()
            OemKeepAliveHelper.openNotificationSettings(this)
        }, LinearLayout.LayoutParams(0, dp(36f), 1f).apply { setMargins(dp(3f), 0, dp(3f), 0) })
        sysRow.addView(actionButton("自启动与保活") {
            closePanel()
            OemKeepAliveHelper.openAutoStartOrAppDetails(this)
        }, LinearLayout.LayoutParams(0, dp(36f), 1f).apply { setMargins(dp(3f), 0, dp(3f), 0) })
        content.addView(sysRow)

        val navActions = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, 0, 0, dp(8f))
        }
        listOf(
            "后退" to { webView.goBack() },
            "前进" to { webView.goForward() },
            "切换出口" to { switchBaseUrl() },
            "清缓存" to { webView.clearCache(true); showToastBanner("缓存已清理") },
        ).forEach { (label, fn) ->
            navActions.addView(actionButton(label) { fn(); closePanel() }, LinearLayout.LayoutParams(0, dp(36f), 1f).apply {
                setMargins(dp(2f), 0, dp(2f), 0)
            })
        }
        content.addView(navActions)

        val updateButton = TextView(this).apply {
            text = "检查应用更新"
            gravity = Gravity.CENTER
            textSize = 14f
            setTextColor(Color.WHITE)
            background = GradientDrawable().apply {
                setColor(Color.rgb(31, 136, 61))
                cornerRadius = dp(6f).toFloat()
            }
            setPadding(0, dp(10f), 0, dp(10f))
            setOnClickListener {
                closePanel()
                checkForUpdate(true)
            }
        }
        content.addView(updateButton)

        content.tag = scrim
        content.setOnTouchListener(object : View.OnTouchListener {
            var downY = 0f
            var startY = 0f
            override fun onTouch(view: View, event: MotionEvent): Boolean = when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> { downY = event.rawY; startY = view.translationY; true }
                MotionEvent.ACTION_MOVE -> { view.translationY = (startY + event.rawY - downY).coerceAtLeast(0f) * 0.72f; true }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (view.translationY > dp(82f)) closePanel()
                    else SpringAnimation(view, DynamicAnimation.TRANSLATION_Y).apply {
                        spring = SpringForce(0f).apply { stiffness = 650f; dampingRatio = 0.8f }
                    }.start()
                    true
                }
                else -> true
            }
        })
        panel = content
        root.addView(content, FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * 0.94f).toInt(), -2, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL).apply {
            bottomMargin = safeInsets.bottom + dp(12f)
        })
        MacMotion.springShowPanel(content)
    }

    private fun actionButton(text: String, onClick: () -> Unit) = TextView(this).apply {
        this.text = text
        gravity = Gravity.CENTER
        textSize = 12f
        setTextColor(primaryTextColor())
        background = cardBg(6f, barBgColor())
        setOnClickListener { onClick() }
    }

    private fun quickTile(icon: Int, title: String, subtitle: String, action: () -> Unit) = LinearLayout(this).apply {
        orientation = LinearLayout.HORIZONTAL
        gravity = Gravity.CENTER_VERTICAL
        setPadding(dp(10f), dp(8f), dp(8f), dp(8f))
        background = cardBg(6f, barBgColor())
        addView(ImageView(context).apply {
            setImageResource(icon)
            setColorFilter(primaryTextColor())
            layoutParams = LinearLayout.LayoutParams(dp(22f), dp(22f))
        })
        addView(LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(8f), 0, 0, 0)
            addView(TextView(context).apply { this.text = title; textSize = 12f; setTextColor(primaryTextColor()) })
            addView(TextView(context).apply { this.text = subtitle; textSize = 10f; setTextColor(secondaryTextColor()) })
        }, LinearLayout.LayoutParams(0, -2, 1f))
        setOnClickListener { action(); closePanel() }
    }

    private fun closePanel() {
        val current = panel ?: return
        val scrim = current.tag as? View
        MacMotion.springHidePanel(current) {
            root.removeView(current)
            scrim?.let(root::removeView)
            panel = null
        }
    }

    private fun scheduleUpdateCheck() {
        scope.launch {
            delay(1500)
            checkForUpdate(false)
        }
    }

    // 仅读取网页当前主题并预留底部 Dock 防遮挡空白，不改写原网页样式、字体或配色。
    private fun syncPageThemeAndBottomInset(url: String) {
        if (Uri.parse(url).host.orEmpty() != Uri.parse(baseUrl()).host) return
        val script = """
            (function(){
              var b=document.body;
              if(b){b.style.setProperty('padding-bottom','76px','important');}
              var t=document.documentElement.getAttribute('data-theme');
              return t==='dark'?'dark':'light';
            })();
        """.trimIndent()
        webView.evaluateJavascript(script) { value ->
            val nextDark = value?.contains("dark") == true
            if (nextDark != isWebDark) {
                isWebDark = nextDark
                applyChromeTheme()
            }
        }
    }

    private fun syncAuthAndPushState(url: String) {
        val host = Uri.parse(url).host.orEmpty()
        val baseHost = Uri.parse(baseUrl()).host.orEmpty()
        if (!host.equals(baseHost, true)) return
        val cookie = CookieManager.getInstance().getCookie(baseUrl()).orEmpty()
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
                val code = conn.responseCode
                if (code == 401) {
                    PushPrefs.clearSession(this@MainActivity)
                    GitpolarPushService.stop(this@MainActivity)
                    withContext(Dispatchers.Main) { updateDockBadge(0) }
                } else if (code in 200..299) {
                    val body = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                    val total = runCatching { JSONObject(body).optInt("totalUnread", 0) }.getOrDefault(0)
                    PushPrefs.setLoggedIn(this@MainActivity, true)
                    PushPrefs.setUnreadCount(this@MainActivity, total)
                    withContext(Dispatchers.Main) {
                        updateDockBadge(total)
                        ensureNotificationPermissionIfNeeded(forcePrompt = false)
                        if (PushPrefs.isBackgroundPushEnabled(this@MainActivity)) {
                            GitpolarPushService.startIfAllowed(this@MainActivity)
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
        if (Build.VERSION.SDK_INT < 33) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        if (!forcePrompt && PushPrefs.hasAskedNotificationPermission(this)) return
        PushPrefs.markNotificationPermissionAsked(this)
        notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun checkWebUpdate() {
        scope.launch(Dispatchers.IO) {
            val conn = runCatching {
                (URL(baseUrl().trimEnd('/') + "/api/runtime").openConnection() as HttpURLConnection).apply {
                    connectTimeout = 5_000
                    readTimeout = 5_000
                    instanceFollowRedirects = false
                }
            }.getOrNull() ?: return@launch
            val remote = try {
                JSONObject(conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() })
            } catch (_: Exception) {
                null
            } finally {
                conn.disconnect()
            }
            remote ?: return@launch
            val build = remote.optString("build")
            val changed = (loadedWebBuild != null && build.isNotBlank() && build != loadedWebBuild) || remote.optBoolean("updateAvailable")
            if (loadedWebBuild == null) loadedWebBuild = build
            if (changed) withContext(Dispatchers.Main) { showWebUpdateBanner() }
        }
    }

    private fun showWebUpdateBanner() {
        if (updateBanner != null) return
        val banner = TextView(this).apply {
            text = "工作台已上线新版本 · 点此刷新"
            gravity = Gravity.CENTER
            textSize = 13f
            setTextColor(primaryTextColor())
            background = cardBg(999f)
            elevation = dp(6f).toFloat()
            setPadding(dp(16f), dp(9f), dp(16f), dp(9f))
            setOnClickListener {
                webView.clearCache(true)
                loadedWebBuild = null
                webView.reload()
                hideWebUpdateBanner()
            }
        }
        updateBanner = banner
        root.addView(banner, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply {
            topMargin = safeInsets.top + dp(56f)
        })
    }

    private fun hideWebUpdateBanner() {
        updateBanner?.let {
            root.removeView(it)
            updateBanner = null
        }
    }

    private fun checkForUpdate(force: Boolean) {
        lastUpdateCheck = System.currentTimeMillis()
        if (force) showToastBanner("正在检查线上新版本…")
        scope.launch {
            val installedCode = UpdateChecker.installedVersionCode(this@MainActivity)
            val release = runCatching { UpdateChecker.latest(this@MainActivity, installedCode, baseUrl()) }.getOrNull()
            if (release != null) showUpdate(release)
            else if (force) showToastBanner("当前已是最新版本 v${UpdateChecker.installedVersionName(this@MainActivity)}")
        }
    }

    private fun showUpdate(release: ReleaseInfo) {
        if (updateDialog?.isShowing == true || isFinishing || isDestroyed) return
        val installedName = UpdateChecker.installedVersionName(this)
        val installedCode = UpdateChecker.installedVersionCode(this)
        val message = buildString {
            append("当前版本：v$installedName ($installedCode)\n")
            append("最新版本：v${release.versionName} (${release.versionCode})")
            if (release.sizeBytes > 0L) append("\n安装包大小：${formatFileSize(release.sizeBytes)}")
            if (release.releaseNotes.isNotBlank()) append("\n\n更新说明：\n${release.releaseNotes}")
            append("\n\n更新后登录状态与通知设置会自动保留。")
        }
        val builder = AlertDialog.Builder(this)
            .setTitle("发现新版本 v${release.versionName}")
            .setMessage(message)
            .setCancelable(!release.mandatory)
            .setPositiveButton("立即线上更新") { _, _ ->
                UpdateManager.showDownloadDialog(this, release, baseUrl()) { cancelled, onProgress, onDone, onError ->
                    scope.launch {
                        runCatching {
                            UpdateManager.downloadAndInstall(this@MainActivity, release, baseUrl(), cancelled) { dl, total ->
                                val pct = if (total > 0L) ((dl * 100L) / total).toInt().coerceIn(0, 100) else 0
                                onProgress(pct, dl, total)
                            }
                        }.onSuccess(onDone).onFailure(onError)
                    }
                }
            }
        if (!release.mandatory) {
            builder.setNegativeButton("稍后再说", null)
        }
        updateDialog = builder.show()
    }

    private fun showOffline() {
        if (offlineCard != null) return
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(22f), dp(18f), dp(22f), dp(18f))
            background = cardBg(10f)
            elevation = dp(6f).toFloat()
        }
        card.addView(TextView(this).apply {
            text = "暂时无法连接工作台"
            textSize = 16f
            setTextColor(primaryTextColor())
        })
        val actions = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(14f), 0, 0)
        }
        actions.addView(actionButton("重新加载") { webView.reload(); hideOffline() }, LinearLayout.LayoutParams(0, dp(40f), 1f).apply { setMargins(0, 0, dp(4f), 0) })
        actions.addView(actionButton("切换出口") { switchBaseUrl(); hideOffline() }, LinearLayout.LayoutParams(0, dp(40f), 1f).apply { setMargins(dp(4f), 0, dp(4f), 0) })
        actions.addView(actionButton("检查更新") { checkForUpdate(true) }, LinearLayout.LayoutParams(0, dp(40f), 1f).apply { setMargins(dp(4f), 0, 0, 0) })
        card.addView(actions)
        offlineCard = card
        root.addView(card, FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * 0.88f).toInt(), -2, Gravity.CENTER))
    }

    private fun hideOffline() {
        offlineCard?.let {
            root.removeView(it)
            offlineCard = null
        }
    }

    override fun onPause() {
        PushPrefs.isAppInForeground = false
        CookieManager.getInstance().flush()
        super.onPause()
    }

    override fun onResume() {
        super.onResume()
        PushPrefs.isAppInForeground = true
        GitpolarPushService.clearUnreadNotifications(this)
        updateDockBadge(PushPrefs.getUnreadCount(this))
        UpdateManager.resumePendingInstallIfPermitted(this)
        checkWebUpdate()
        if (System.currentTimeMillis() - lastUpdateCheck > 15 * 60 * 1000) checkForUpdate(false)
    }

    override fun onDestroy() {
        scope.cancel()
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        const val EXTRA_OPEN_URL = "gitpolar_open_url"
    }
}
