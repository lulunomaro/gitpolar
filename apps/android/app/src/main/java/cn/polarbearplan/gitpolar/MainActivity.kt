package cn.polarbearplan.gitpolar

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.provider.MediaStore
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.Window
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.io.File

class MainActivity : AppCompatActivity() {
    private lateinit var root: FrameLayout
    private lateinit var webView: WebView
    private lateinit var capsule: TextView
    private var panel: LinearLayout? = null
    private var uploadCallback: ValueCallback<Array<Uri>>? = null
    private var cameraOutput: Uri? = null
    private var capsuleDownX = 0f
    private var capsuleDownY = 0f
    private var capsuleMoved = false
    private var lastUpdateCheck = 0L
    private val scope = MainScope()
    private val prefs by lazy { getSharedPreferences("gitpolar", MODE_PRIVATE) }
    private val defaultUrl = "https://work.polarbearplan.cn/login/?returnTo=%2F%23%2Fworkbench"
    private val fileChooser = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val uri = if (result.resultCode == Activity.RESULT_OK) result.data?.data ?: cameraOutput else null
        uploadCallback?.onReceiveValue(uri?.let { arrayOf(it) }); uploadCallback = null; cameraOutput = null
    }
    private val cameraPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted -> if (granted) launchFileChooser(true) else launchFileChooser(false) }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(state: Bundle?) {
        super.onCreate(state); WindowCompat.setDecorFitsSystemWindows(window, false); window.statusBarColor = Color.TRANSPARENT; window.navigationBarColor = Color.TRANSPARENT
        root = FrameLayout(this); setContentView(root)
        webView = WebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT); settings.javaScriptEnabled = true; settings.domStorageEnabled = true; settings.databaseEnabled = true; settings.allowFileAccess = true; settings.allowContentAccess = true; settings.mediaPlaybackRequiresUserGesture = false; settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE; settings.userAgentString += " GitpolarAndroid/${BuildConfig.VERSION_NAME}"
            CookieManager.getInstance().setAcceptCookie(true); CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = route(request.url)
                override fun onPageFinished(view: WebView, url: String) { CookieManager.getInstance().flush(); checkWebUpdate() }
            }
            webChromeClient = object : WebChromeClient() { override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean { uploadCallback?.onReceiveValue(null); uploadCallback = callback; val capture = params.isCaptureEnabled; if (capture && ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) cameraPermission.launch(Manifest.permission.CAMERA) else launchFileChooser(capture); return true } }
            setDownloadListener(DownloadListener { url, userAgent, contentDisposition, mimeType, _ -> val request = android.app.DownloadManager.Request(Uri.parse(url)); request.addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url).orEmpty()); request.addRequestHeader("User-Agent", userAgent); request.setMimeType(mimeType); request.setTitle(contentDisposition ?: "Gitpolar 下载"); request.setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED); (getSystemService(DOWNLOAD_SERVICE) as android.app.DownloadManager).enqueue(request) })
        }
        root.addView(webView, FrameLayout.LayoutParams(-1, -1)); ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets -> val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars()); webView.updatePadding(bottom = bars.bottom); insets }
        showLaunchCurtain(); webView.loadUrl(prefs.getString("url", defaultUrl) ?: defaultUrl); addCapsule(); scheduleUpdateCheck()
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) { override fun handleOnBackPressed() { if (panel != null) closePanel() else if (webView.canGoBack()) webView.goBack() else { showHint("再按一次退出 Gitpolar"); if (lastBack + 2000 > System.currentTimeMillis()) finish() else lastBack = System.currentTimeMillis() } } })
    }
    private var lastBack = 0L
    private fun route(uri: Uri): Boolean { if (uri.scheme in listOf("feishu", "lark", "intent")) { runCatching { startActivity(UrlRouter.externalIntent(uri)) }; return true }; if (UrlRouter.shouldStayInApp(uri, Uri.parse(currentUrl()).host.orEmpty())) return false; runCatching { startActivity(UrlRouter.externalIntent(uri)) }; return true }
    private fun currentUrl() = webView.url ?: defaultUrl
    private fun launchFileChooser(capture: Boolean) { if (capture) { val file = File(cacheDir, "camera").apply { mkdirs() }.resolve("capture-${System.currentTimeMillis()}.jpg"); cameraOutput = FileProvider.getUriForFile(this, "${packageName}.fileprovider", file); fileChooser.launch(Intent(MediaStore.ACTION_IMAGE_CAPTURE).putExtra(MediaStore.EXTRA_OUTPUT, cameraOutput).addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)) } else fileChooser.launch(Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)) }
    private fun addCapsule() {
        capsule = TextView(this).apply {
            text = "✦"; textSize = 18f; gravity = Gravity.CENTER; setTextColor(Color.WHITE); setPadding(18, 9, 18, 9); GlassSurface.apply(this, 999f)
            setOnTouchListener { target, event ->
                when (event.actionMasked) {
                    MotionEvent.ACTION_DOWN -> { capsuleDownX = event.rawX; capsuleDownY = event.rawY; capsuleMoved = false; target.performHapticFeedback(android.view.HapticFeedbackConstants.CONTEXT_CLICK); true }
                    MotionEvent.ACTION_MOVE -> { val dx = event.rawX - capsuleDownX; val dy = event.rawY - capsuleDownY; if (kotlin.math.abs(dx) + kotlin.math.abs(dy) > 8) capsuleMoved = true; target.translationX += dx; target.translationY += dy; capsuleDownX = event.rawX; capsuleDownY = event.rawY; true }
                    MotionEvent.ACTION_UP -> { if (!capsuleMoved) { target.performClick(); togglePanel() } else { val edge = if (target.x + target.width / 2f < root.width / 2f) 12f else (root.width - target.width - 12).toFloat(); MacMotion.springTo(target, edge - target.left, target.translationY.coerceIn(36f, (root.height - target.height - 36).toFloat())) }; true }
                    else -> true
                }
            }
            setOnClickListener { }
        }
        val params = FrameLayout.LayoutParams(-2, -2, Gravity.END or Gravity.CENTER_VERTICAL); params.marginEnd = 12; root.addView(capsule, params)
    }
    private fun togglePanel() { if (panel == null) openPanel() else closePanel() }
    private fun openPanel() { GlassSurface.blur(webView, true); panel = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(24, 24, 24, 24); GlassSurface.apply(this, 26f); addView(TextView(context).apply { text = "Gitpolar  ·  v${BuildConfig.VERSION_NAME}"; textSize = 20f; setTextColor(Color.WHITE) }); listOf("工作台首页", "AI 拍照入库", "采购管理", "检查应用更新", "清理缓存").forEach { label -> addView(Button(context).apply { text = label; MacMotion.press(this); setOnClickListener { when (label) { "工作台首页" -> webView.loadUrl(defaultUrl); "AI 拍照入库" -> webView.loadUrl(baseUrl() + "/warehouse/"); "采购管理" -> webView.loadUrl(baseUrl() + "/procurement/"); "检查应用更新" -> checkForUpdate(true); "清理缓存" -> webView.clearCache(true) }; closePanel() } }) } }; val params = FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .82).toInt(), -2, Gravity.END or Gravity.CENTER_VERTICAL); params.marginEnd = 16; root.addView(panel, params); panel?.scaleX = .88f; panel?.scaleY = .88f; panel?.alpha = 0f; panel?.animate()?.scaleX(1f)?.scaleY(1f)?.alpha(1f)?.setDuration(260)?.start() }
    private fun closePanel() { panel?.animate()?.alpha(0f)?.scaleX(.9f)?.scaleY(.9f)?.setDuration(170)?.withEndAction { panel?.let(root::removeView); panel = null; GlassSurface.blur(webView, false) }?.start() }
    private fun baseUrl() = prefs.getString("baseUrl", "https://work.polarbearplan.cn") ?: "https://work.polarbearplan.cn"
    private fun showLaunchCurtain() { val curtain = LinearLayout(this).apply { gravity = Gravity.CENTER; orientation = LinearLayout.VERTICAL; setPadding(40, 40, 40, 40); GlassSurface.apply(this, 30f); addView(TextView(context).apply { text = "✦\nGitpolar"; gravity = Gravity.CENTER; textSize = 28f; setTextColor(Color.WHITE) }) }; root.addView(curtain, FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .72).toInt(), -2, Gravity.CENTER)); curtain.animate().alpha(0f).scaleX(1.04f).scaleY(1.04f).setStartDelay(450).setDuration(520).withEndAction { root.removeView(curtain) }.start() }
    private fun showHint(message: String) { capsule.text = message; capsule.postDelayed({ capsule.text = "✦" }, 1800) }
    private fun scheduleUpdateCheck() { scope.launch { kotlinx.coroutines.delay(1500); checkForUpdate(false) } }
    private fun checkWebUpdate() { webView.postDelayed({ webView.evaluateJavascript("fetch('/api/runtime',{cache:'no-store'}).then(r=>r.json()).then(x=>String(Boolean(x.updateAvailable)))", ::handleWebUpdate) }, 400) }
    private fun handleWebUpdate(value: String?) { if (value?.contains("true") == true) showHint("工作台已发布新版本 · 轻点刷新") }
    private fun checkForUpdate(force: Boolean) { lastUpdateCheck = System.currentTimeMillis(); scope.launch { val release = runCatching { UpdateChecker.latest(this@MainActivity) }.getOrNull(); if (release != null) showUpdate(release) else if (force) showHint("当前已是最新版本") } }
    private fun showUpdate(release: ReleaseInfo) {
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(24, 24, 24, 24)
            GlassSurface.apply(this, 26f)
            addView(TextView(context).apply { text = "发现新版本  v${release.versionName}\n\n${release.releaseNotes}"; textSize = 18f; setTextColor(Color.WHITE) })
            addView(Button(context).apply {
                text = "立即更新"
                MacMotion.press(this)
                setOnClickListener { scope.launch { runCatching { UpdateManager.downloadAndInstall(this@MainActivity, release) }.onFailure { showHint(it.message ?: "更新失败") } } }
            })
        }
        val params = FrameLayout.LayoutParams((resources.displayMetrics.widthPixels * .84).toInt(), -2, Gravity.CENTER)
        root.addView(box, params)
    }
    override fun onPause() { CookieManager.getInstance().flush(); super.onPause() }
    override fun onResume() { super.onResume(); if (System.currentTimeMillis() - lastUpdateCheck > 15 * 60 * 1000) checkForUpdate(false) }
    override fun onDestroy() { scope.cancel(); webView.destroy(); super.onDestroy() }
}
