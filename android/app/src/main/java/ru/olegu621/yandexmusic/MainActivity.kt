package ru.olegu621.yandexmusic

import android.Manifest
import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.IBinder
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import java.io.File
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity(), AudioPlaybackService.PlaybackListener {

    private lateinit var webView: WebView
    private var audioService: AudioPlaybackService? = null
    private var isBound = false
    private var topInsetDp = 24
    private var bottomInsetDp = 16
    private val bootExecutor = Executors.newSingleThreadExecutor()

    private val serviceConnection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val local = binder as? AudioPlaybackService.LocalBinder ?: return
            audioService = local.service().also { it.setListener(this@MainActivity) }
            isBound = true
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            audioService = null
            isBound = false
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        WindowCompat.setDecorFitsSystemWindows(window, false)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                ActivityCompat.requestPermissions(
                    this,
                    arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                    1001
                )
            }
        }

        webView = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#06070A"))
            setLayerType(View.LAYER_TYPE_HARDWARE, null)
            overScrollMode = View.OVER_SCROLL_NEVER
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false

            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                mediaPlaybackRequiresUserGesture = false
                allowFileAccess = true
                mixedContentMode = WebSettings.MIXED_CONTENT_ALWAYS_ALLOW
                cacheMode = WebSettings.LOAD_DEFAULT
            }

            addJavascriptInterface(JsBridge(), "AndroidBridge")
            webChromeClient = WebChromeClient()
            webViewClient = object : WebViewClient() {
                override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    pushInsetsToJs()
                }
            }
        }

        setContentView(webView)

        ViewCompat.setOnApplyWindowInsetsListener(webView) { _, insets ->
            val sys = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            topInsetDp = (sys.top / density).toInt()
            bottomInsetDp = (sys.bottom / density).toInt()
            pushInsetsToJs()
            insets
        }

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                webView.evaluateJavascript("window.__onBackPressed ? window.__onBackPressed() : false") { res ->
                    if (res == "false" || res == "null") {
                        moveTaskToBack(true)
                    }
                }
            }
        })

        val svcIntent = Intent(this, AudioPlaybackService::class.java)
        startService(svcIntent)
        bindService(svcIntent, serviceConnection, Context.BIND_AUTO_CREATE)

        bootExecutor.execute {
            val dataDir = File(filesDir, "ym_rust_data").apply { mkdirs() }
            val musicDir = File(
                getExternalFilesDir(Environment.DIRECTORY_MUSIC) ?: filesDir,
                "YandexMusic"
            ).apply { mkdirs() }

            val port = RustBridge.nativeStartEngine(dataDir.absolutePath, musicDir.absolutePath)
            runOnUiThread {
                if (port > 0) {
                    webView.loadUrl("http://127.0.0.1:$port/")
                } else {
                    webView.loadData(
                        "<html><body style='background:#06070A;color:#fff;font-family:sans-serif;padding:40px'><h2>Rust Engine init error ($port)</h2></body></html>",
                        "text/html",
                        "utf-8"
                    )
                }
            }
        }
    }

    private fun pushInsetsToJs() {
        runOnUiThread {
            webView.evaluateJavascript(
                "window.__onInsets && window.__onInsets($topInsetDp, $bottomInsetDp);",
                null
            )
        }
    }

    override fun onStateChanged(playing: Boolean, positionMs: Long, durationMs: Long) {
        runOnUiThread {
            webView.evaluateJavascript(
                "window.__onNativeAudioState && window.__onNativeAudioState($playing, $positionMs, $durationMs);",
                null
            )
        }
    }

    override fun onTransportAction(action: String) {
        runOnUiThread {
            webView.evaluateJavascript(
                "window.__onNativeAction && window.__onNativeAction('$action');",
                null
            )
        }
    }

    inner class JsBridge {
        @JavascriptInterface
        fun playTrack(url: String, title: String, artist: String, coverUrl: String, durationMs: Long) {
            runOnUiThread {
                audioService?.playStream(url, title, artist, coverUrl, durationMs)
            }
        }

        @JavascriptInterface
        fun togglePlayPause() {
            runOnUiThread { audioService?.togglePlayPause() }
        }

        @JavascriptInterface
        fun seekTo(ms: Long) {
            runOnUiThread { audioService?.seekTo(ms) }
        }

        @JavascriptInterface
        fun setPlaybackSpeed(speed: Float) {
            runOnUiThread { audioService?.setPlaybackSpeed(speed) }
        }

        @JavascriptInterface
        fun setEqualizerBands(bandsJson: String) {
            try {
                val arr = JSONArray(bandsJson)
                val out = IntArray(arr.length()) { i -> arr.optInt(i, 0) }
                runOnUiThread { audioService?.setEqualizerBands(out) }
            } catch (_: Exception) {
            }
        }

        @JavascriptInterface
        fun openOAuthLogin() {
            runOnUiThread {
                OAuthLoginDialog(
                    context = this@MainActivity,
                    onTokenCaptured = { token ->
                        val safeTok = token.replace("\\", "\\\\").replace("'", "\\'")
                        webView.evaluateJavascript(
                            "window.__onOAuthComplete && window.__onOAuthComplete('$safeTok');",
                            null
                        )
                    },
                    onSwitchToDeviceCode = {
                        webView.evaluateJavascript(
                            "window.__openDeviceAuth && window.__openDeviceAuth();",
                            null
                        )
                    }
                ).show()
            }
        }

        @JavascriptInterface
        fun clearOAuthCookies() {
            runOnUiThread {
                OAuthLoginDialog.clearYandexCookies()
            }
        }

        @JavascriptInterface
        fun copyToClipboard(text: String) {
            runOnUiThread {
                try {
                    val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    cm?.setPrimaryClip(ClipData.newPlainText("YandexMusic", text))
                } catch (_: Throwable) {
                }
            }
        }

        @JavascriptInterface
        fun openExternalUrl(url: String) {
            if (url.startsWith("https://")) {
                runOnUiThread {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    } catch (_: Exception) {
                    }
                }
            }
        }
    }

    override fun onDestroy() {
        if (isBound) {
            audioService?.setListener(null)
            unbindService(serviceConnection)
            isBound = false
        }
        bootExecutor.shutdownNow()
        super.onDestroy()
    }
}
