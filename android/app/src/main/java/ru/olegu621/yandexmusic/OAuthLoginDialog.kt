package ru.olegu621.yandexmusic

import android.annotation.SuppressLint
import android.app.Dialog
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView

class OAuthLoginDialog(
    context: Context,
    private val onTokenCaptured: (String) -> Unit
) : Dialog(context, android.R.style.Theme_DeviceDefault_NoActionBar) {

    companion object {
        private const val OAUTH_URL =
            "https://oauth.yandex.ru/authorize?response_type=token&client_id=23cabbbdc6cd418abb4b39c32c41195d"
    }

    private var captured = false

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#08090C"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }

        val header = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(36, 48, 24, 24)
            setBackgroundColor(Color.parseColor("#11131A"))
        }

        val title = TextView(context).apply {
            text = "Вход через Яндекс ID"
            setTextColor(Color.WHITE)
            textSize = 17f
            layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
        }

        val closeBtn = Button(context).apply {
            text = "Закрыть"
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.TRANSPARENT)
            setOnClickListener { dismiss() }
        }

        header.addView(title)
        header.addView(closeBtn)
        root.addView(header)

        val webView = WebView(context).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            CookieManager.getInstance().setAcceptCookie(true)
            CookieManager.getInstance().setAcceptThirdPartyCookies(this, true)

            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView?,
                    request: WebResourceRequest?
                ): Boolean {
                    val url = request?.url?.toString() ?: return false
                    return checkForToken(url)
                }

                override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                    super.onPageStarted(view, url, favicon)
                    url?.let { checkForToken(it) }
                }

                override fun doUpdateVisitedHistory(view: WebView?, url: String?, isReload: Boolean) {
                    super.doUpdateVisitedHistory(view, url, isReload)
                    url?.let { checkForToken(it) }
                }
            }
            loadUrl(OAUTH_URL)
        }

        root.addView(webView)
        setContentView(root)
    }

    private fun checkForToken(url: String): Boolean {
        if (captured) return true
        val token = extractAccessToken(url)
        if (!token.isNullOrBlank()) {
            captured = true
            onTokenCaptured(token)
            dismiss()
            return true
        }
        return false
    }

    private fun extractAccessToken(url: String): String? {
        val idx = url.indexOf("access_token=")
        if (idx == -1) return null
        val rest = url.substring(idx + "access_token=".length)
        val end = rest.indexOfAny(charArrayOf('&', '#', ' '))
        val raw = if (end == -1) rest else rest.substring(0, end)
        return Uri.decode(raw).takeIf { it.length > 10 }
    }
}
