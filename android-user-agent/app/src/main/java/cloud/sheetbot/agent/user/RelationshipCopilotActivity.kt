package cloud.sheetbot.agent.user

import android.annotation.SuppressLint
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity

/**
 * 👑 초청 VIP 전용 관계 코파일럿 인앱 대시보드 액티비티
 *
 * - 외부 브라우저로 이탈하지 않고 시트봇 앱 내부 WebView에서 관계 코파일럿 대장을 바로 표시합니다.
 * - 파투 모드 시 fts_user_phone 인증 쿠키를 CookieManager에 사전 주입해 별도 로그인 없이 1초 진입을 지원합니다.
 */
class RelationshipCopilotActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_TARGET_URL = "extra_target_url"
        const val EXTRA_FTS_PHONE = "extra_fts_phone"
        const val EXTRA_IS_FTS_MODE = "extra_is_fts_mode"
    }

    private lateinit var webView: WebView
    private lateinit var progressBar: ProgressBar
    private var initialUrl: String = "https://file2sheet.cloud/relationship-copilot"

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            resources.displayMetrics
        ).toInt()

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val prefs = PreferencesManager(this)
        val isFtsMode = intent.getBooleanExtra(
            EXTRA_IS_FTS_MODE,
            (prefs.isDestinationFileToSheet && prefs.isFtsPaired) ||
                (!prefs.isPaired && !prefs.ftsPhoneNumber.isNullOrBlank())
        )
        val ftsPhone = (intent.getStringExtra(EXTRA_FTS_PHONE) ?: prefs.ftsPhoneNumber ?: "")
            .replace(Regex("[^0-9]"), "")

        initialUrl = intent.getStringExtra(EXTRA_TARGET_URL)?.takeIf { it.isNotBlank() } ?: if (isFtsMode) {
            if (ftsPhone.length >= 10) {
                "https://file2sheet.cloud/relationship-copilot?ownerPhone=${Uri.encode(ftsPhone)}"
            } else {
                "https://file2sheet.cloud/relationship-copilot"
            }
        } else {
            "https://sheetbot.cloud/relationship-copilot"
        }

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(if (isFtsMode) Color.parseColor("#F8FAFC") else Color.parseColor("#020617"))
        }

        // 상단 네이티브 툴바
        val toolbar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(12), dp(10), dp(12), dp(10))
            setBackgroundColor(if (isFtsMode) Color.WHITE else Color.parseColor("#0F172A"))
            elevation = dp(2).toFloat()
        }

        val btnBack = TextView(this).apply {
            text = "← 닫기"
            setTextColor(if (isFtsMode) Color.parseColor("#334155") else Color.parseColor("#E2E8F0"))
            textSize = 13.5f
            setTypeface(null, Typeface.BOLD)
            setPadding(dp(8), dp(6), dp(10), dp(6))
            setOnClickListener { finish() }
        }

        val tvTitle = TextView(this).apply {
            text = if (isFtsMode) "👑 파투 관계 코파일럿" else "👑 시트봇 관계 코파일럿"
            setTextColor(if (isFtsMode) Color.parseColor("#0F172A") else Color.WHITE)
            textSize = 15f
            setTypeface(null, Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginStart = dp(6)
            }
        }

        val btnRefresh = TextView(this).apply {
            text = "🔄"
            textSize = 16f
            setPadding(dp(10), dp(6), dp(10), dp(6))
            setOnClickListener {
                if (::webView.isInitialized) webView.reload()
            }
        }

        val btnExternal = TextView(this).apply {
            text = "↗"
            setTextColor(if (isFtsMode) Color.parseColor("#4F46E5") else Color.parseColor("#38BDF8"))
            textSize = 17f
            setTypeface(null, Typeface.BOLD)
            setPadding(dp(10), dp(6), dp(8), dp(6))
            setOnClickListener {
                try {
                    val current = if (::webView.isInitialized && !webView.url.isNullOrBlank()) webView.url else initialUrl
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(current)))
                } catch (e: Exception) {
                    Toast.makeText(this@RelationshipCopilotActivity, "외부 브라우저를 열 수 없습니다.", Toast.LENGTH_SHORT).show()
                }
            }
        }

        toolbar.addView(btnBack)
        toolbar.addView(tvTitle)
        toolbar.addView(btnRefresh)
        toolbar.addView(btnExternal)
        root.addView(toolbar)

        // 상단 로딩 프로그레스 바
        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(3)
            )
            max = 100
            visibility = View.GONE
        }
        root.addView(progressBar)

        // 풀스크린 인앱 WebView
        webView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                databaseEnabled = true
                loadWithOverviewMode = true
                useWideViewPort = true
                setSupportZoom(true)
                builtInZoomControls = true
                displayZoomControls = false
                allowFileAccess = false
                mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            }
        }

        // 쿠키 세션 활성화 및 파투 휴대폰 인증 쿠키 사전 주입
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(webView, true)
        if (ftsPhone.length >= 10) {
            cookieManager.setCookie(
                "https://file2sheet.cloud",
                "fts_user_phone=$ftsPhone; Path=/; Max-Age=2592000; SameSite=Lax"
            )
            cookieManager.flush()
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                progressBar.visibility = if (newProgress in 1..99) View.VISIBLE else View.GONE
                progressBar.progress = newProgress
            }
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url ?: return false
                val host = (uri.host ?: "").lowercase()
                val isInternalHost =
                    host.endsWith("file2sheet.cloud") ||
                        host.endsWith("sheetbot.cloud") ||
                        host.endsWith("google.com") ||
                        host.endsWith("googleusercontent.com")
                if (isInternalHost) {
                    return false
                }
                // 공개 평판 기사 원문 등 외부 링크는 외부 브라우저로 열기
                return try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                    true
                } catch (_: Exception) {
                    false
                }
            }
        }

        root.addView(webView)
        setContentView(root)

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (::webView.isInitialized && webView.canGoBack()) {
                    webView.goBack()
                } else {
                    finish()
                }
            }
        })

        webView.loadUrl(initialUrl)
    }

    override fun onDestroy() {
        try {
            if (::webView.isInitialized) {
                webView.stopLoading()
                webView.destroy()
            }
        } catch (_: Throwable) {
        }
        super.onDestroy()
    }
}
