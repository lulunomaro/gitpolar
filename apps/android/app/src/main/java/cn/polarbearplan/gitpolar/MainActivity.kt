package cn.polarbearplan.gitpolar

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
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
import android.widget.ProgressBar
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
import androidx.core.view.updatePadding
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
import android.util.Base64

class MainActivity : AppCompatActivity() {
    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var capsule: TextView
    private lateinit var progressLine: View
    private lateinit var palette: GlassPalette
    private var panel: View? = null
    private var updateDialog: View? = null
    private var offlineCard: View? = null
    private var updateBanner: View? = null
    private var uploadCallback: ValueCallback<Array<Uri>>? = null
    private var cameraOutput: Uri? = null
    private var capsuleDownX = 0f
    private var capsuleDownY = 0f
    private var capsuleMoved = false
    private var lastUpdateCheck = 0L
    private var loadedWebBuild: String? = null
    private var pendingInstallApkFile: File? = null
    private var lastBack = 0L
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
        uploadCallback = null; cameraOutput = null
    }

    private val cameraPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted -> launchFileChooser(granted, true) }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        palette = GlassPalette.of(this)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT; window.navigationBarColor = Color.TRANSPARENT
        applySystemBarAppearance()
        root = FrameLayout(this); setContentView(root)
        webView = WebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            settings.javaScriptEnabled = true; settings.domStorageEnabled = true; settings.databaseEnabled = true
            settings.allowFileAccess = true; settings.allowContentAccess = true; settings.mediaPlaybackRequiresUserGesture = false
            settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
            settings.userAgentString += " GitpolarAndroid/${BuildConfig.VERSION_NAME}"
            CookieManager.getInstance().setAcceptCookie(true); CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = route(request.url)
                override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) { hideOffline(); checkWebUpdate() }
                override fun onPageFinished(view: WebView, url: String) { CookieManager.getInstance().flush(); checkWebUpdate(); hideOffline() }
                override fun onReceivedError(view: WebView, request: WebResourceRequest, error: android.webkit.WebResourceError) { if (request.isForMainFrame) showOffline() }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onProgressChanged(view: WebView, newProgress: Int) { progressLine.scaleX = newProgress / 100f; progressLine.alpha = if (newProgress >= 100) 0f else 1f }
                override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                    uploadCallback?.onReceiveValue(null); uploadCallback = callback
                    val image = params.acceptTypes.any { it.contains("image/", true) }
                    val needsCamera = params.isCaptureEnabled || image
                    if (needsCamera && ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) cameraPermission.launch(Manifest.permission.CAMERA) else launchFileChooser(needsCamera, image)
                    return true
                }
            }
            setDownloadListener(DownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
                val request = android.app.DownloadManager.Request(Uri.parse(url)).apply {
                    addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url).orEmpty()); addRequestHeader("User-Agent", userAgent)
                    setMimeType(mimeType); setTitle(contentDisposition ?: "Gitpolar 下载"); setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                }
                (getSystemService(DOWNLOAD_SERVICE) as android.app.DownloadManager).enqueue(request)
            })
        }
        root.addView(webView, FrameLayout.LayoutParams(-1, -1))
        progressLine = View(this).apply { background = GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(Color.rgb(70, 127, 255), Color.rgb(167, 100, 255))); alpha = 0f; pivotX = 0f }
        root.addView(progressLine, FrameLayout.LayoutParams(-1, dp(2.5f)))
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            webView.updatePadding(top = bars.top, bottom = maxOf(bars.bottom, ime.bottom))
            progressLine.translationY = bars.top.toFloat()
            insets
        }
        showLaunchCurtain(); addCapsule()
        if (intent?.data?.let(UrlRouter::parseAppAuthCallback) != null) handleAuthCallbackIntent(intent)
        else webView.loadUrl(prefs.getString("url", homeUrl()) ?: homeUrl())
        scheduleUpdateCheck()
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) { override fun handleOnBackPressed() { if (panel != null) closePanel() else if (webView.canGoBack()) webView.goBack() else { showHint("再按一次退出 Gitpolar"); if (lastBack + 2000 > System.currentTimeMillis()) finish() else lastBack = System.currentTimeMillis() } } })
    }

    private fun applySystemBarAppearance() { WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightStatusBars = !palette.isDark }
    private fun dp(value: Float) = (value * resources.displayMetrics.density).toInt()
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
        val returnTo = source.getQueryParameter("returnTo")
        prefs.edit().putString(pendingVerifierKey, verifier).putString(pendingOriginKey, sourceOrigin).putLong(pendingExpiresKey, System.currentTimeMillis() + 5 * 60 * 1000).commit()
        val authUri = Uri.parse(sourceOrigin).buildUpon().path("/auth/feishu").apply {
            returnTo?.let { appendQueryParameter("returnTo", it) }
            appendQueryParameter("app", "android")
            appendQueryParameter("appChallenge", challenge)
        }.build()
        showHint("正在通过飞书授权，完成后将自动返回…")
        runCatching { CustomTabsIntent.Builder().build().launchUrl(this, authUri) }.getOrElse { startActivity(Intent(Intent.ACTION_VIEW, authUri)) }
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
        val callback = callbackIntent?.data?.let(UrlRouter::parseAppAuthCallback) ?: return
        if (!callback.ticket.isNullOrBlank()) {
            val verifier = prefs.getString(pendingVerifierKey, null)
            val origin = prefs.getString(pendingOriginKey, null)
            val expires = prefs.getLong(pendingExpiresKey, 0L)
            clearPendingAuth()
            if (verifier.isNullOrBlank() || origin.isNullOrBlank() || expires < System.currentTimeMillis()) { showHint("飞书登录已超时，请重试"); webView.loadUrl(homeUrl()); return }
            val exchange = Uri.parse(origin.trimEnd('/') + "/auth/app-exchange").buildUpon().appendQueryParameter("ticket", callback.ticket).appendQueryParameter("verifier", verifier).build()
            webView.loadUrl(exchange.toString())
            return
        }
        if (!callback.error.isNullOrBlank()) { clearPendingAuth(); showHint(authErrorMessage(callback.error)); webView.loadUrl(homeUrl()) }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleAuthCallbackIntent(intent)
    }
    private fun currentUrl() = webView.url ?: defaultUrl
    private fun homeUrl() = baseUrl() + "/login/?returnTo=%2F%23%2Fworkbench"
    private fun switchBaseUrl() { val next = if (baseUrl().startsWith("https://")) "http://10.24.4.208:4317" else "https://work.polarbearplan.cn"; prefs.edit().putString("baseUrl", next).putString("url", next + "/login/?returnTo=%2F%23%2Fworkbench").apply(); webView.loadUrl(homeUrl()) }

    private fun launchFileChooser(withCamera: Boolean, image: Boolean) {
        val picker = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(if (image) "image/*" else "*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
        if (!withCamera) { fileChooser.launch(picker); return }
        val camera = Intent(MediaStore.ACTION_IMAGE_CAPTURE).also {
            val file = File(cacheDir, "camera").apply { mkdirs() }.resolve("capture-${System.currentTimeMillis()}.jpg")
            cameraOutput = FileProvider.getUriForFile(this, "${packageName}.fileprovider", file)
            it.putExtra(MediaStore.EXTRA_OUTPUT, cameraOutput).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        fileChooser.launch(Intent.createChooser(picker, "选择图片").apply { putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(camera)) })
    }

    private fun addCapsule() {
        capsule = TextView(this).apply {
            text = "✦"; textSize = 18f; gravity = Gravity.CENTER; applyGlassText(palette); setPadding(dp(17f), dp(9f), dp(17f), dp(9f)); GlassSurface.apply(this, 999f)
            setOnTouchListener { target, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> { capsuleDownX = event.rawX; capsuleDownY = event.rawY; capsuleMoved = false; target.alpha = 1f; true }
                    MotionEvent.ACTION_MOVE -> { val dx = event.rawX - capsuleDownX; val dy = event.rawY - capsuleDownY; if (kotlin.math.abs(dx) + kotlin.math.abs(dy) > dp(8f)) capsuleMoved = true; target.translationX += dx; target.translationY += dy; capsuleDownX = event.rawX; capsuleDownY = event.rawY; true }
                    MotionEvent.ACTION_UP -> { if (!capsuleMoved) togglePanel() else { val edge = if (target.x + target.width / 2f < root.width / 2f) dp(12f).toFloat() else (root.width - target.width - dp(12f)).toFloat(); MacMotion.springTo(target, edge - target.left, target.translationY.coerceIn(dp(42f).toFloat(), (root.height - target.height - dp(42f)).toFloat())) }; true }
                    else -> true
                }
            }
        }
        root.addView(capsule, FrameLayout.LayoutParams(-2, -2, Gravity.END or Gravity.CENTER_VERTICAL).apply { marginEnd = dp(12f) })
        webView.setOnScrollChangeListener { _, _, scrollY, _, _ -> if (scrollY != 0) capsule.alpha = .72f else capsule.alpha = 1f }
    }

    private fun togglePanel() { if (panel == null) openPanel() else closePanel() }
    private fun openPanel() {
        GlassSurface.blur(webView, true)
        val scrim = View(this).apply { setBackgroundColor(palette.scrim); setOnClickListener { closePanel() } }
        val content = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(20f), dp(20f), dp(20f), dp(20f)); GlassSurface.apply(this, 26f) }
        content.addView(LinearLayout(this).apply { gravity = Gravity.CENTER_VERTICAL; addView(ImageView(context).apply { setImageResource(R.drawable.ic_gitpolar); layoutParams = LinearLayout.LayoutParams(dp(42f), dp(42f)) }); addView(TextView(context).apply { text = "Gitpolar\nv${BuildConfig.VERSION_NAME}"; textSize = 18f; applyGlassText(palette); setPadding(dp(12f), 0, 0, 0); layoutParams = LinearLayout.LayoutParams(0, -2, 1f) }); addView(TextView(context).apply { text = "×"; textSize = 28f; gravity = Gravity.CENTER; applyGlassText(palette); GlassSurface.apply(this, 999f); setOnClickListener { closePanel() }; layoutParams = LinearLayout.LayoutParams(dp(48f), dp(48f)) }) })
        val grid = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, dp(14f), 0, dp(8f)) }
        listOf("工作台首页" to { webView.loadUrl(homeUrl()) }, "AI 拍照入库" to { webView.loadUrl(baseUrl() + "/warehouse/") }, "采购工作台" to { webView.loadUrl(baseUrl() + "/procurement/") }, "刷新页面" to { webView.reload() }).chunked(2).forEach { rowItems -> grid.addView(LinearLayout(this).apply { for ((label, action) in rowItems) addView(TextView(context).apply { text = label; gravity = Gravity.CENTER; applyGlassText(palette); GlassSurface.apply(this, 18f); MacMotion.press(this); setOnClickListener { action(); closePanel() }; layoutParams = LinearLayout.LayoutParams(0, dp(62f), 1f).apply { setMargins(dp(4f), dp(4f), dp(4f), dp(4f)) } }) }) }
        content.addView(grid)
        content.addView(LinearLayout(this).apply {
            listOf("后退" to { webView.goBack() }, "前进" to { webView.goForward() }, (if (baseUrl().startsWith("https")) "切内网" else "切外网") to { switchBaseUrl() }, "清理缓存" to { webView.clearCache(true) }).forEach { (label, action) -> addView(TextView(context).apply { text = label; gravity = Gravity.CENTER; textSize = 12f; applyGlassText(palette, true); GlassSurface.apply(this, 999f); MacMotion.press(this); setOnClickListener { action(); closePanel() }; layoutParams = LinearLayout.LayoutParams(0, dp(42f), 1f).apply { setMargins(dp(3f), dp(3f), dp(3f), dp(3f)) } }) }
        })
        content.addView(TextView(this).apply { text = "检查应用更新"; gravity = Gravity.CENTER; textSize = 16f; setTextColor(Color.WHITE); background = GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(Color.rgb(58, 104, 242), Color.rgb(138, 86, 239))).apply { cornerRadius = dp(999f).toFloat() }; setPadding(0, dp(14f), 0, dp(14f)); setOnClickListener { closePanel(); checkForUpdate(true) } })
        val params = FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .86).toInt(), -2, Gravity.END or Gravity.CENTER_VERTICAL).apply { marginEnd = dp(14f) }
        panel = content; root.addView(content, params); content.tag = scrim; MacMotion.springShowPanel(content)
    }
    private fun closePanel() { val current = panel ?: return; val scrim = current.tag as? View; MacMotion.springHidePanel(current) { root.removeView(current); scrim?.let(root::removeView); panel = null; GlassSurface.blur(webView, false) } }
    private fun baseUrl() = prefs.getString("baseUrl", "https://work.polarbearplan.cn") ?: "https://work.polarbearplan.cn"

    private fun showLaunchCurtain() { val curtain = LinearLayout(this).apply { gravity = Gravity.CENTER; orientation = LinearLayout.VERTICAL; setPadding(dp(40f), dp(40f), dp(40f), dp(40f)); GlassSurface.apply(this, 30f); addView(TextView(context).apply { text = "✦\nGitpolar"; gravity = Gravity.CENTER; textSize = 28f; applyGlassText(palette) }) }; root.addView(curtain, FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .72).toInt(), -2, Gravity.CENTER)); curtain.postDelayed({ MacMotion.springHidePanel(curtain) { root.removeView(curtain) } }, 450) }
    private fun showHint(message: String) { capsule.text = message; capsule.postDelayed({ capsule.text = "✦" }, 2200) }
    private fun scheduleUpdateCheck() { scope.launch { delay(1500); checkForUpdate(false) } }

    private fun checkWebUpdate() { scope.launch(Dispatchers.IO) { val connection = runCatching { (URL(baseUrl().trimEnd('/') + "/api/runtime").openConnection() as HttpURLConnection).apply { connectTimeout = 5000; readTimeout = 5000 } }.getOrNull() ?: return@launch; val remote = try { JSONObject(connection.inputStream.bufferedReader().use { it.readText() }) } catch (_: Exception) { null } finally { connection.disconnect() }; remote ?: return@launch; val build = remote.optString("build"); val changed = loadedWebBuild != null && build.isNotBlank() && build != loadedWebBuild || remote.optBoolean("updateAvailable"); if (loadedWebBuild == null) loadedWebBuild = build; if (changed) withContext(Dispatchers.Main) { showWebUpdateBanner() } } }
    private fun showWebUpdateBanner() { if (updateBanner != null) return; val banner = TextView(this).apply { text = "工作台已上线新版本 · 点此刷新   ×"; gravity = Gravity.CENTER; textSize = 14f; applyGlassText(palette); GlassSurface.apply(this, 999f); setPadding(dp(18f), dp(11f), dp(18f), dp(11f)); setOnClickListener { webView.clearCache(true); loadedWebBuild = null; webView.reload(); hideWebUpdateBanner() } }; updateBanner = banner; root.addView(banner, FrameLayout.LayoutParams(-2, -2, Gravity.TOP or Gravity.CENTER_HORIZONTAL).apply { topMargin = dp(42f) }) }
    private fun hideWebUpdateBanner() { updateBanner?.let { root.removeView(it); updateBanner = null } }

    private fun checkForUpdate(force: Boolean) { lastUpdateCheck = System.currentTimeMillis(); scope.launch { val release = runCatching { UpdateChecker.latest(this@MainActivity, BuildConfig.VERSION_CODE, baseUrl()) }.getOrNull(); if (release != null) showUpdate(release) else if (force) showHint("当前已是最新版本") } }
    private fun showUpdate(release: ReleaseInfo) {
        if (updateDialog != null) return
        GlassSurface.blur(webView, true); val scrim = View(this).apply { setBackgroundColor(palette.scrim) }; root.addView(scrim, 0, FrameLayout.LayoutParams(-1, -1))
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(dp(24f), dp(24f), dp(24f), dp(24f)); GlassSurface.apply(this, 26f) }
        box.addView(TextView(this).apply { text = "v${BuildConfig.VERSION_NAME}  →  v${release.versionName}"; textSize = 19f; applyGlassText(palette) })
        box.addView(TextView(this).apply { text = "${release.sizeBytes / 1024f / 1024f} MB\n${release.releaseNotes}"; textSize = 15f; applyGlassText(palette, true); setPadding(0, dp(12f), 0, dp(12f)) })
        val progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply { max = 100; progress = 0; visibility = View.GONE }; box.addView(progress, LinearLayout.LayoutParams(-1, dp(8f)))
        val status = TextView(this).apply { applyGlassText(palette, true); setPadding(0, dp(8f), 0, dp(8f)) }; box.addView(status)
        box.addView(TextView(this).apply { text = "立即更新"; gravity = Gravity.CENTER; textSize = 16f; setTextColor(Color.WHITE); background = GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, intArrayOf(Color.rgb(58, 104, 242), Color.rgb(138, 86, 239))).apply { cornerRadius = dp(999f).toFloat() }; setPadding(0, dp(14f), 0, dp(14f)); MacMotion.press(this); setOnClickListener { progress.visibility = View.VISIBLE; scope.launch { runCatching { UpdateManager.downloadAndInstall(this@MainActivity, release) { downloaded, total -> runOnUiThread { progress.progress = if (total > 0) (downloaded * 100 / total).toInt() else 0; status.text = "下载 ${downloaded / 1048576f} / ${if (total > 0) total / 1048576f else 0f} MB" } } }.onSuccess { status.text = "SHA-256 校验通过"; if (!UpdateManager.canInstall(this@MainActivity)) pendingInstallApkFile = it }.onFailure { status.text = it.message ?: "更新失败" } } } })
        if (!release.mandatory) box.addView(TextView(this).apply { text = "稍后再说"; gravity = Gravity.CENTER; applyGlassText(palette, true); setPadding(0, dp(14f), 0, 0); setOnClickListener { closeUpdateDialog() } })
        updateDialog = box; box.tag = scrim; root.addView(box, FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .84).toInt(), -2, Gravity.CENTER)); MacMotion.springShowPanel(box)
    }
    private fun closeUpdateDialog() { updateDialog?.let { view -> val scrim = view.tag as? View; MacMotion.springHidePanel(view) { root.removeView(view); scrim?.let(root::removeView); updateDialog = null; GlassSurface.blur(webView, false) } } }

    private fun showOffline() { if (offlineCard != null) return; val card = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; gravity = Gravity.CENTER; setPadding(dp(24f), dp(20f), dp(24f), dp(20f)); GlassSurface.apply(this, 26f); addView(TextView(context).apply { text = "暂时无法连接工作台"; textSize = 18f; applyGlassText(palette) }); addView(TextView(context).apply { text = "重新加载    ·    切换出口"; applyGlassText(palette, true); setPadding(0, dp(14f), 0, 0); setOnClickListener { webView.reload() } }) }; offlineCard = card; root.addView(card, FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .82).toInt(), -2, Gravity.CENTER)); MacMotion.springShowPanel(card) }
    private fun hideOffline() { offlineCard?.let { root.removeView(it); offlineCard = null } }
    override fun onPause() { CookieManager.getInstance().flush(); super.onPause() }
    override fun onResume() { super.onResume(); pendingInstallApkFile?.let { if (UpdateManager.canInstall(this)) { UpdateManager.install(this, it); pendingInstallApkFile = null } }; checkWebUpdate(); if (System.currentTimeMillis() - lastUpdateCheck > 15 * 60 * 1000) checkForUpdate(false) }
    override fun onDestroy() { scope.cancel(); webView.destroy(); super.onDestroy() }
}
