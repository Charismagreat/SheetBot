package cloud.sheetbot.agent.user

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.Dialog
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.provider.ContactsContract
import android.text.Editable
import android.text.TextWatcher
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.CheckBox
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.launch

/**
 * 👑 초청 VIP 전용 관계 코파일럿 네이티브 전용 화면 (하이브리드 v2.4.99)
 *
 * - 핵심 90% 기능(목록 · 초성 검색 · 필터 · 다중 제외 · 소급 분석 · 시트 동기화 · 인물 상세 ·
 *   전화/문자 바로가기 · 12종 태그 원터치 잠금 · 공개 평판 스캔 · 의심 검증 취소/생성)을
 *   100% 네이티브 UI로 0.2초 초고속 렌더링합니다.
 * - 시각적 인터랙티브 [🗺️ 전체 관계도]만 상단 버튼으로 풀스크린 WebView 모달로 제공합니다.
 */
class RelationshipCopilotActivity : AppCompatActivity() {

    companion object {
        const val EXTRA_TARGET_URL = "extra_target_url"
        const val EXTRA_FTS_PHONE = "extra_fts_phone"
        const val EXTRA_IS_FTS_MODE = "extra_is_fts_mode"

        private val ALL_TAGS = listOf(
            "가족", "지인", "잠재고객", "기존고객", "VIP",
            "거래처·공급사", "물류·기사", "파트너", "채권자", "채무자", "투자자", "전문가"
        )
        private val CHOSUNG = charArrayOf(
            'ㄱ', 'ㄲ', 'ㄴ', 'ㄷ', 'ㄸ', 'ㄹ', 'ㅁ', 'ㅂ', 'ㅃ',
            'ㅅ', 'ㅆ', 'ㅇ', 'ㅈ', 'ㅉ', 'ㅊ', 'ㅋ', 'ㅌ', 'ㅍ', 'ㅎ'
        )
    }

    private lateinit var api: RelationshipApiClient
    private var isFtsMode: Boolean = true
    private var ftsPhone: String = ""

    private var allProfiles: List<RelProfile> = emptyList()
    private var excludedProfiles: List<RelExcludedProfile> = emptyList()
    private var excludedLoaded: Boolean = false
    private var pendingVerifications: List<RelVerification> = emptyList()
    private var filterMode: String = "ALL" // ALL | VIP | RISK | PENDING | EXCLUDED
    private var searchQuery: String = ""
    private var multiSelectMode: Boolean = false
    private val selectedKeys = mutableSetOf<String>()

    private lateinit var loadingBar: ProgressBar
    private lateinit var statusBanner: LinearLayout
    private lateinit var tvStatusBanner: TextView
    private lateinit var btnRejudgeAll: TextView
    private var isRejudgingAll = false
    private lateinit var contentContainer: LinearLayout
    private lateinit var listContainer: LinearLayout
    private lateinit var batchBar: LinearLayout
    private lateinit var tvBatchCount: TextView
    private lateinit var btnBatchAction: TextView
    private lateinit var btnMultiToggle: TextView
    private lateinit var kpiTotalVal: TextView
    private lateinit var kpiRiskVal: TextView
    private lateinit var kpiPendingVal: TextView
    private lateinit var pendingBanner: LinearLayout
    private lateinit var vipLockContainer: LinearLayout
    private lateinit var mainContentScroll: ScrollView
    private lateinit var tvVipMsg: TextView
    private lateinit var tvVipMeta: TextView
    private val filterChips = mutableMapOf<String, TextView>()
    private var phoneToNameCache: Map<String, String> = emptyMap()
    private var contactCacheLoaded = false

    private fun ensureDevicePhoneToNameCache() {
        if (contactCacheLoaded) return
        contactCacheLoaded = true
        if (ContextCompat.checkSelfPermission(this, android.Manifest.permission.READ_CONTACTS)
            != PackageManager.PERMISSION_GRANTED
        ) return
        val map = HashMap<String, String>()
        try {
            contentResolver.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                arrayOf(
                    ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                    ContactsContract.CommonDataKinds.Phone.NUMBER
                ),
                null,
                null,
                null
            )?.use { cursor ->
                val nameIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME)
                val numIdx = cursor.getColumnIndex(ContactsContract.CommonDataKinds.Phone.NUMBER)
                while (cursor.moveToNext()) {
                    val nm = if (nameIdx >= 0) cursor.getString(nameIdx)?.trim().orEmpty() else ""
                    val raw = if (numIdx >= 0) cursor.getString(numIdx)?.trim().orEmpty() else ""
                    val digits = raw.replace(Regex("\\D"), "")
                    if (nm.isNotBlank() && digits.length >= 8) {
                        map.putIfAbsent(digits, nm)
                        if (digits.startsWith("82") && digits.length >= 11) {
                            map.putIfAbsent("0" + digits.substring(2), nm)
                        }
                    }
                }
            }
        } catch (_: Throwable) {}
        phoneToNameCache = map
    }

    private fun resolveDisplayNameForCard(p: RelProfile): String {
        val raw = p.contactName.trim()
        val rawDigits = raw.replace(Regex("\\D"), "")
        val isPhoneOnlyName = rawDigits.length >= 8 && raw.replace(Regex("[\\d\\-\\s()+.]"), "").isEmpty()
        if (isPhoneOnlyName) {
            ensureDevicePhoneToNameCache()
            val phoneDigits = p.contactPhone.replace(Regex("\\D"), "").ifBlank { rawDigits }
            val matched = phoneToNameCache[phoneDigits] ?: phoneToNameCache[rawDigits]
            if (!matched.isNullOrBlank()) return matched
        }
        return raw
    }

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun roundBg(fillHex: String, strokeHex: String? = null, radiusDp: Int = 14, strokeDp: Int = 1): GradientDrawable =
        GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(radiusDp).toFloat()
            setColor(Color.parseColor(fillHex))
            if (strokeHex != null) setStroke(dp(strokeDp), Color.parseColor(strokeHex))
        }

    private fun toChosung(text: String): String {
        val sb = StringBuilder()
        for (ch in text) {
            val code = ch.code
            if (code in 0xAC00..0xD7A3) {
                sb.append(CHOSUNG[(code - 0xAC00) / 588])
            } else if (!ch.isWhitespace()) {
                sb.append(ch.lowercaseChar())
            }
        }
        return sb.toString()
    }

    private fun matchesQuery(p: RelProfile, rawQ: String): Boolean {
        val q = rawQ.trim().lowercase()
        if (q.isEmpty()) return true
        val qNoSpace = q.replace(" ", "")
        val tagsText = (p.lockedLabels + p.autoLabels).joinToString(" ").lowercase()
        if (p.contactName.lowercase().contains(q) ||
            p.contactName.lowercase().replace(" ", "").contains(qNoSpace) ||
            p.contactPhone.contains(qNoSpace) ||
            tagsText.contains(q)
        ) return true
        if (qNoSpace.all { it in 'ㄱ'..'ㅎ' }) {
            if (toChosung(p.contactName).contains(qNoSpace) || toChosung(tagsText).contains(qNoSpace)) {
                return true
            }
        }
        return false
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val prefs = PreferencesManager(this)
        isFtsMode = intent.getBooleanExtra(
            EXTRA_IS_FTS_MODE,
            (prefs.isDestinationFileToSheet && prefs.isFtsPaired) ||
                (!prefs.isPaired && !prefs.ftsPhoneNumber.isNullOrBlank())
        )
        ftsPhone = (intent.getStringExtra(EXTRA_FTS_PHONE) ?: prefs.ftsPhoneNumber ?: "")
            .replace(Regex("[^0-9]"), "")
        api = RelationshipApiClient(this, isFtsMode, ftsPhone)

        setContentView(buildRootView())
        loadData()
    }

    private fun buildRootView(): View {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(Color.parseColor("#F8FAFC"))
        }

        // 1. 상단 네이티브 툴바
        val toolbar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.WHITE)
            setPadding(dp(12), dp(12), dp(12), dp(12))
            elevation = dp(2).toFloat()
        }

        val btnClose = TextView(this).apply {
            text = "← 닫기"
            setTextColor(Color.parseColor("#334155"))
            textSize = 13.5f
            setTypeface(null, Typeface.BOLD)
            setPadding(dp(6), dp(6), dp(10), dp(6))
            setOnClickListener { finish() }
        }

        val tvTitle = TextView(this).apply {
            text = if (isFtsMode) "👑 파투 관계 코파일럿" else "👑 시트봇 관계 코파일럿"
            setTextColor(Color.parseColor("#0F172A"))
            textSize = 15.5f
            setTypeface(null, Typeface.BOLD)
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginStart = dp(4)
            }
        }

        val btnMap = TextView(this).apply {
            text = "🗺️ 관계도"
            setTextColor(Color.parseColor("#4338CA"))
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            background = roundBg("#EEF2FF", "#C7D2FE", 10)
            setPadding(dp(10), dp(6), dp(10), dp(6))
            setOnClickListener { openNetworkMapModal() }
        }

        val btnRefresh = TextView(this).apply {
            text = "🔄"
            textSize = 16f
            setPadding(dp(10), dp(6), dp(6), dp(6))
            setOnClickListener { loadData() }
        }

        toolbar.addView(btnClose)
        toolbar.addView(tvTitle)
        toolbar.addView(btnMap)
        toolbar.addView(btnRefresh)
        root.addView(toolbar)

        loadingBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            isIndeterminate = true
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(3))
            visibility = View.GONE
        }
        root.addView(loadingBar)

        // 1-2. 상단 로딩 / AI 분석중 상태 배너 (원형 스피너 + 상태 문구)
        statusBanner = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#EEF2FF"))
            setPadding(dp(14), dp(10), dp(14), dp(10))
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }
        statusBanner.addView(ProgressBar(this).apply {
            isIndeterminate = true
            layoutParams = LinearLayout.LayoutParams(dp(18), dp(18)).apply { marginEnd = dp(10) }
        })
        tvStatusBanner = TextView(this).apply {
            text = "🔄 데이터를 불러오는 중..."
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#3730A3"))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        statusBanner.addView(tvStatusBanner)
        root.addView(statusBanner)

        // 2. VIP 미승인 안내 영역
        vipLockContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            visibility = View.GONE
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                setMargins(dp(18), dp(36), dp(18), dp(24))
            }
            background = roundBg("#FFFBEB", "#FDE68A", 20)
            setPadding(dp(22), dp(28), dp(22), dp(28))
        }
        vipLockContainer.addView(TextView(this).apply {
            text = "👑"
            textSize = 36f
            gravity = Gravity.CENTER
        })
        vipLockContainer.addView(TextView(this).apply {
            text = "초청 VIP (CEO · 최고경영진) 전용\n관계 코파일럿"
            setTextColor(Color.parseColor("#0F172A"))
            textSize = 17f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPadding(0, dp(10), 0, dp(8))
        })
        tvVipMsg = TextView(this).apply {
            setTextColor(Color.parseColor("#92400E"))
            textSize = 13f
            gravity = Gravity.CENTER
        }
        vipLockContainer.addView(tvVipMsg)
        tvVipMeta = TextView(this).apply {
            setTextColor(Color.parseColor("#64748B"))
            textSize = 12f
            gravity = Gravity.CENTER
            setPadding(0, dp(8), 0, dp(18))
        }
        vipLockContainer.addView(tvVipMeta)
        vipLockContainer.addView(TextView(this).apply {
            text = "🔄 VIP 승인 상태 다시 확인"
            setTextColor(Color.WHITE)
            textSize = 13.5f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            background = roundBg("#4F46E5", null, 12)
            setPadding(dp(22), dp(12), dp(22), dp(12))
            setOnClickListener { loadData() }
        })
        root.addView(vipLockContainer)

        // 3. 메인 스크롤 콘텐츠
        mainContentScroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
        }
        contentContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), dp(14), dp(14), dp(28))
        }

        // 3-1. 상단 KPI 3칸
        val kpiRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(10) }
        }
        fun makeKpiCard(label: String, valueColor: String): Pair<LinearLayout, TextView> {
            val box = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                gravity = Gravity.CENTER
                background = roundBg("#FFFFFF", "#E2E8F0", 14)
                setPadding(dp(8), dp(10), dp(8), dp(10))
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    marginEnd = dp(6)
                }
            }
            box.addView(TextView(this).apply {
                text = label
                textSize = 11f
                setTextColor(Color.parseColor("#64748B"))
            })
            val tv = TextView(this).apply {
                text = "0"
                textSize = 17f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor(valueColor))
            }
            box.addView(tv)
            return box to tv
        }
        val (k1, v1) = makeKpiCard("전체 인맥", "#0F172A")
        val (k2, v2) = makeKpiCard("주의·고위험", "#E11D48")
        val (k3, v3) = makeKpiCard("검증 대기", "#D97706")
        (k3.layoutParams as LinearLayout.LayoutParams).marginEnd = 0
        kpiTotalVal = v1; kpiRiskVal = v2; kpiPendingVal = v3
        kpiRow.addView(k1); kpiRow.addView(k2); kpiRow.addView(k3)
        contentContainer.addView(kpiRow)

        // 3-2. 원클릭 액션 바 (소급 분석 · 시트 동기화 · + 의심 검증)
        val actionRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(10) }
        }
        fun makeActionBtn(label: String, bgHex: String, strokeHex: String, textHex: String, onClick: () -> Unit): TextView =
            TextView(this).apply {
                text = label
                textSize = 11.5f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor(textHex))
                gravity = Gravity.CENTER
                background = roundBg(bgHex, strokeHex, 11)
                setPadding(dp(6), dp(9), dp(6), dp(9))
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                    marginEnd = dp(6)
                }
                setOnClickListener { onClick() }
            }

        val btnBackfill = makeActionBtn("🔄 소급 분석", "#FFFBEB", "#FDE68A", "#92400E") { runBackfill() }
        val btnSync = makeActionBtn("📊 시트 동기화", "#ECFDF5", "#A7F3D0", "#065F46") { runSyncSheet() }
        val btnNewVerify = makeActionBtn("🛡️ + 의심 검증", "#EEF2FF", "#C7D2FE", "#3730A3") { openNewVerificationDialog() }
        (btnNewVerify.layoutParams as LinearLayout.LayoutParams).marginEnd = 0
        actionRow.addView(btnBackfill); actionRow.addView(btnSync); actionRow.addView(btnNewVerify)
        contentContainer.addView(actionRow)

        // 3-2b. 🧠 전체 AI 재판정 (오염 정리 · 중복 병합 포함) 원클릭 버튼
        btnRejudgeAll = TextView(this).apply {
            text = "🧠 전체 AI 재판정 (오염 정리 · 중복 병합 포함)"
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#4338CA"))
            gravity = Gravity.CENTER
            background = roundBg("#EEF2FF", "#A5B4FC", 11)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(10) }
            setOnClickListener { runRejudgeAllWithAi() }
        }
        contentContainer.addView(btnRejudgeAll)

        // 3-3. 자동 포착 검증 대기 경보 배너
        pendingBanner = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            visibility = View.GONE
            background = roundBg("#FFFBEB", "#F59E0B", 14)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(10) }
        }
        contentContainer.addView(pendingBanner)

        // 3-4. 초성 검색창
        val etSearch = EditText(this).apply {
            hint = "🔍 이름 · 초성(ㄱㅅㄹ) · 번호 · 태그 검색"
            setHintTextColor(Color.parseColor("#94A3B8"))
            setTextColor(Color.parseColor("#0F172A"))
            textSize = 13f
            isSingleLine = true
            background = roundBg("#FFFFFF", "#CBD5E1", 12)
            setPadding(dp(14), dp(10), dp(14), dp(10))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(8) }
            addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                    searchQuery = s?.toString() ?: ""
                    renderList()
                }
                override fun afterTextChanged(s: Editable?) {}
            })
        }
        contentContainer.addView(etSearch)

        // 3-5. 필터 칩 + 다중 선택 버튼
        val filterScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(8) }
        }
        val filterRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        listOf(
            "ALL" to "전체",
            "VIP" to "👑 가족·VIP",
            "RISK" to "🚨 주의·보통",
            "PENDING" to "🛡️ 검증대기",
            "EXCLUDED" to "🙈 제외됨"
        ).forEach { (code, label) ->
            val chip = TextView(this).apply {
                text = label
                textSize = 12f
                setTypeface(null, Typeface.BOLD)
                setPadding(dp(12), dp(6), dp(12), dp(6))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { marginEnd = dp(6) }
                setOnClickListener {
                    filterMode = code
                    multiSelectMode = false
                    selectedKeys.clear()
                    updateMultiUi()
                    updateFilterChipStyles()
                    if (code == "EXCLUDED") {
                        loadExcludedData()
                    } else {
                        renderList()
                    }
                }
            }
            filterChips[code] = chip
            filterRow.addView(chip)
        }
        btnMultiToggle = TextView(this).apply {
            text = "☑️ 다중 선택"
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#475569"))
            background = roundBg("#FFFFFF", "#CBD5E1", 20)
            setPadding(dp(12), dp(6), dp(12), dp(6))
            setOnClickListener {
                multiSelectMode = !multiSelectMode
                selectedKeys.clear()
                updateMultiUi()
                renderList()
            }
        }
        filterRow.addView(btnMultiToggle)
        filterScroll.addView(filterRow)
        contentContainer.addView(filterScroll)
        updateFilterChipStyles()

        // 3-6. 다중 선택 일괄 제외 액션 바
        batchBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            visibility = View.GONE
            background = roundBg("#EEF2FF", "#C7D2FE", 12)
            setPadding(dp(12), dp(8), dp(12), dp(8))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(10) }
        }
        tvBatchCount = TextView(this).apply {
            text = "0명 선택됨"
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#3730A3"))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        btnBatchAction = TextView(this).apply {
            text = "🙈 선택 분석 제외"
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.WHITE)
            background = roundBg("#E11D48", null, 10)
            setPadding(dp(12), dp(7), dp(12), dp(7))
            setOnClickListener {
                if (filterMode == "EXCLUDED") runBatchRestore() else runBatchExclude()
            }
        }
        val btnBatchCancel = TextView(this).apply {
            text = "취소"
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#475569"))
            background = roundBg("#FFFFFF", "#CBD5E1", 10)
            setPadding(dp(10), dp(7), dp(10), dp(7))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = dp(6) }
            setOnClickListener {
                multiSelectMode = false
                selectedKeys.clear()
                updateMultiUi()
                renderList()
            }
        }
        batchBar.addView(tvBatchCount)
        batchBar.addView(btnBatchAction)
        batchBar.addView(btnBatchCancel)
        contentContainer.addView(batchBar)

        // 3-7. 프로필 카드 리스트 컨테이너
        listContainer = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        contentContainer.addView(listContainer)

        mainContentScroll.addView(contentContainer)
        root.addView(mainContentScroll)
        return root
    }

    private fun updateFilterChipStyles() {
        filterChips.forEach { (code, chip) ->
            if (code == filterMode) {
                chip.background = roundBg("#4F46E5", null, 20)
                chip.setTextColor(Color.WHITE)
            } else {
                chip.background = roundBg("#FFFFFF", "#CBD5E1", 20)
                chip.setTextColor(Color.parseColor("#334155"))
            }
        }
    }

    private fun updateMultiUi() {
        btnMultiToggle.text = if (multiSelectMode) "선택 완료" else "☑️ 다중 선택"
        btnMultiToggle.background = if (multiSelectMode) roundBg("#EEF2FF", "#4F46E5", 20) else roundBg("#FFFFFF", "#CBD5E1", 20)
        btnMultiToggle.setTextColor(if (multiSelectMode) Color.parseColor("#4338CA") else Color.parseColor("#475569"))
        batchBar.visibility = if (multiSelectMode) View.VISIBLE else View.GONE
        tvBatchCount.text = "${selectedKeys.size}명 선택됨"
        if (filterMode == "EXCLUDED") {
            btnBatchAction.text = "♻️ 선택 복원"
            btnBatchAction.background = roundBg("#059669", null, 10)
        } else {
            btnBatchAction.text = "🙈 선택 분석 제외"
            btnBatchAction.background = roundBg("#E11D48", null, 10)
        }
    }

    private fun loadExcludedData() {
        setLoading(true, "🙈 제외된 인맥 목록을 불러오는 중...")
        lifecycleScope.launch {
            val res = api.fetchExcludedProfiles()
            setLoading(false)
            if (!res.success) {
                Toast.makeText(this@RelationshipCopilotActivity, res.error ?: "제외 목록 조회 실패", Toast.LENGTH_SHORT).show()
                return@launch
            }
            excludedProfiles = res.excludedProfiles
            excludedLoaded = true
            filterChips["EXCLUDED"]?.text = "🙈 제외됨 (${excludedProfiles.size})"
            renderList()
        }
    }

    private fun runBatchRestore(singleKeys: List<String>? = null) {
        val keys = singleKeys ?: selectedKeys.toList()
        if (keys.isEmpty()) {
            Toast.makeText(this, "복원할 인물을 1명 이상 선택해 주세요.", Toast.LENGTH_SHORT).show()
            return
        }
        setLoading(true, "♻️ 선택한 ${keys.size}명을 분석 대상으로 복원하는 중...")
        lifecycleScope.launch {
            val res = api.restoreProfiles(keys)
            setLoading(false)
            Toast.makeText(this@RelationshipCopilotActivity, res.message.ifBlank { res.error ?: "완료" }, Toast.LENGTH_SHORT).show()
            if (res.success) {
                multiSelectMode = false
                selectedKeys.clear()
                updateMultiUi()
                loadExcludedData()
                loadData()
            }
        }
    }

    private fun setLoading(busy: Boolean, message: String? = null, isAnalyzing: Boolean = false) {
        loadingBar.visibility = if (busy) View.VISIBLE else View.GONE
        if (busy && !message.isNullOrBlank()) {
            statusBanner.visibility = View.VISIBLE
            statusBanner.setBackgroundColor(Color.parseColor(if (isAnalyzing) "#FEF3C7" else "#EEF2FF"))
            tvStatusBanner.setTextColor(Color.parseColor(if (isAnalyzing) "#92400E" else "#3730A3"))
            tvStatusBanner.text = message
        } else if (!busy) {
            statusBanner.visibility = View.GONE
        }
    }

    private fun renderInitialLoadingCard() {
        listContainer.removeAllViews()
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            background = roundBg("#FFFFFF", "#E2E8F0", 14)
            setPadding(dp(20), dp(36), dp(20), dp(36))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }
        box.addView(ProgressBar(this).apply {
            isIndeterminate = true
            layoutParams = LinearLayout.LayoutParams(dp(34), dp(34)).apply { bottomMargin = dp(12) }
        })
        box.addView(TextView(this).apply {
            text = "관계 코파일럿 데이터를 불러오는 중..."
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#1E293B"))
            gravity = Gravity.CENTER
        })
        box.addView(TextView(this).apply {
            text = "잠시만 기다려 주세요."
            textSize = 12f
            setTextColor(Color.parseColor("#64748B"))
            gravity = Gravity.CENTER
            setPadding(0, dp(4), 0, 0)
        })
        listContainer.addView(box)
    }

    private fun loadData() {
        setLoading(true, "🔄 관계 코파일럿 데이터를 불러오는 중...")
        if (allProfiles.isEmpty()) {
            renderInitialLoadingCard()
        }
        lifecycleScope.launch {
            val res = api.fetchList()
            setLoading(false)
            if (res.vipBlocked) {
                mainContentScroll.visibility = View.GONE
                vipLockContainer.visibility = View.VISIBLE
                tvVipMsg.text = res.vipMessage
                tvVipMeta.text = "현재 요금제 등급: ${res.vipTier} · VIP 권한: 미승인\n※ 요금제와 무관하게 별도 초청·승인된 VIP 계정께만 제공됩니다."
                return@launch
            }
            if (!res.success) {
                Toast.makeText(this@RelationshipCopilotActivity, res.error ?: "데이터 조회 실패", Toast.LENGTH_SHORT).show()
                return@launch
            }
            vipLockContainer.visibility = View.GONE
            mainContentScroll.visibility = View.VISIBLE
            allProfiles = res.profiles
            pendingVerifications = res.pendingVerifications
            renderSummaryAndPending()
            renderList()
        }
    }

    private fun renderSummaryAndPending() {
        val riskCount = allProfiles.count { it.riskScore >= 40 || it.riskGrade.contains("주의") || it.riskGrade.contains("위험") }
        kpiTotalVal.text = "${allProfiles.size}명"
        kpiRiskVal.text = "${riskCount}명"
        kpiPendingVal.text = "${pendingVerifications.size}건"

        pendingBanner.removeAllViews()
        if (pendingVerifications.isEmpty()) {
            pendingBanner.visibility = View.GONE
        } else {
            pendingBanner.visibility = View.VISIBLE
            pendingBanner.addView(TextView(this).apply {
                text = "🚨 자동 포착된 의심 검증 대기 (${pendingVerifications.size}건)"
                textSize = 12.5f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor("#92400E"))
                setPadding(0, 0, 0, dp(6))
            })
            val row = HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false }
            val inner = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
            pendingVerifications.take(8).forEach { v ->
                inner.addView(TextView(this).apply {
                    text = "🛡️ ${v.contactName} (위험 ${v.initialRisk})"
                    textSize = 11.5f
                    setTypeface(null, Typeface.BOLD)
                    setTextColor(Color.parseColor("#92400E"))
                    background = roundBg("#FFFFFF", "#F59E0B", 10)
                    setPadding(dp(10), dp(6), dp(10), dp(6))
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply { marginEnd = dp(6) }
                    setOnClickListener { openProfileDetailDialog(v.contactKey, v.contactName) }
                })
            }
            row.addView(inner)
            pendingBanner.addView(row)
        }
    }

    private fun renderList() {
        listContainer.removeAllViews()
        if (filterMode == "EXCLUDED") {
            renderExcludedList()
            return
        }
        val pendingKeys = pendingVerifications.map { it.contactKey }.toSet()
        val filtered = allProfiles.filter { p ->
            if (!matchesQuery(p, searchQuery)) return@filter false
            when (filterMode) {
                "VIP" -> p.lockedLabels.contains("VIP") || p.lockedLabels.contains("가족") || p.autoLabels.contains("가족") || (p.trustScore >= 75 && p.riskScore < 40)
                "RISK" -> p.riskScore >= 22 || p.riskGrade.contains("주의") || p.riskGrade.contains("위험") || p.riskGrade.contains("보통")
                "PENDING" -> p.contactKey in pendingKeys
                else -> true
            }
        }

        if (filtered.isEmpty()) {
            listContainer.addView(TextView(this).apply {
                text = if (allProfiles.isEmpty()) {
                    "아직 등록된 관계 프로필이 없습니다.\n상단의 [🔄 소급 분석] 버튼을 눌러 기존 시트 이력을 불러와 보세요."
                } else {
                    "검색/필터 조건과 일치하는 프로필이 없습니다."
                }
                textSize = 13f
                setTextColor(Color.parseColor("#64748B"))
                gravity = Gravity.CENTER
                background = roundBg("#FFFFFF", "#E2E8F0", 14)
                setPadding(dp(20), dp(28), dp(20), dp(28))
            })
            return
        }

        // 주소록 번호->이름 치환 후 동일한 표시 이름으로 중복 노출되는 카드(예: 번호 카드 + 이름 카드) 자동 통합
        val dedupedByDisplay = LinkedHashMap<String, RelProfile>()
        for (p in filtered) {
            val dispKey = resolveDisplayNameForCard(p).lowercase().replace(Regex("\\s+"), "")
            val prev = dedupedByDisplay[dispKey]
            if (prev == null) {
                dedupedByDisplay[dispKey] = p
            } else {
                // 전화번호가 있는 카드 > 잠금 태그가 있는 카드 > 신뢰도가 높은 카드를 대표로 유지
                val prevScore = (if (prev.contactPhone.isNotBlank()) 4 else 0) +
                    (if (prev.lockedLabels.isNotEmpty()) 2 else 0)
                val currScore = (if (p.contactPhone.isNotBlank()) 4 else 0) +
                    (if (p.lockedLabels.isNotEmpty()) 2 else 0)
                if (currScore > prevScore) {
                    dedupedByDisplay[dispKey] = p
                }
            }
        }
        dedupedByDisplay.values.forEach { p ->
            listContainer.addView(buildProfileCard(p))
        }
    }

    private fun renderExcludedList() {
        val q = searchQuery.trim().lowercase()
        val qNoSpace = q.replace(" ", "")
        val filtered = excludedProfiles.filter { e ->
            if (q.isEmpty()) return@filter true
            val disp = resolveExcludedDisplayName(e)
            disp.lowercase().contains(q) ||
                toChosung(disp).contains(qNoSpace) ||
                e.contactPhone.contains(q)
        }
        if (filtered.isEmpty()) {
            listContainer.addView(TextView(this).apply {
                text = if (!excludedLoaded) {
                    "제외된 인맥 목록을 불러오는 중..."
                } else {
                    "분석에서 제외된 인맥이 없습니다.\n(인맥 카드를 1초간 길게 눌러 다중 선택 후 제외할 수 있습니다)"
                }
                textSize = 13f
                setTextColor(Color.parseColor("#64748B"))
                gravity = Gravity.CENTER
                background = roundBg("#FFFFFF", "#E2E8F0", 14)
                setPadding(dp(20), dp(28), dp(20), dp(28))
            })
            return
        }
        filtered.forEach { e ->
            listContainer.addView(buildExcludedCard(e))
        }
    }

    private fun resolveExcludedDisplayName(e: RelExcludedProfile): String {
        val raw = e.contactName.trim()
        val rawDigits = raw.replace(Regex("\\D"), "")
        val isPhoneOnly = rawDigits.length >= 8 && raw.replace(Regex("[\\d\\-\\s()+.]"), "").isEmpty()
        if (isPhoneOnly) {
            ensureDevicePhoneToNameCache()
            val pDigits = e.contactPhone.replace(Regex("\\D"), "").ifBlank { rawDigits }
            val matched = phoneToNameCache[pDigits] ?: phoneToNameCache[rawDigits]
            if (!matched.isNullOrBlank()) return matched
        }
        return raw
    }

    private fun buildExcludedCard(e: RelExcludedProfile): View {
        val isChecked = e.contactKey in selectedKeys
        val dispName = resolveExcludedDisplayName(e)
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = if (multiSelectMode && isChecked) {
                roundBg("#ECFDF5", "#10B981", 14)
            } else {
                roundBg("#FFFFFF", "#E2E8F0", 14)
            }
            setPadding(dp(14), dp(12), dp(14), dp(12))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(8) }
            setOnClickListener {
                if (multiSelectMode) {
                    if (e.contactKey in selectedKeys) selectedKeys.remove(e.contactKey) else selectedKeys.add(e.contactKey)
                    updateMultiUi()
                    renderList()
                }
            }
            setOnLongClickListener { view ->
                view.performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS)
                if (!multiSelectMode) {
                    multiSelectMode = true
                    selectedKeys.clear()
                }
                selectedKeys.add(e.contactKey)
                updateMultiUi()
                renderList()
                true
            }
        }

        if (multiSelectMode) {
            card.addView(CheckBox(this).apply {
                this.isChecked = isChecked
                setOnCheckedChangeListener { _, checked ->
                    if (checked) selectedKeys.add(e.contactKey) else selectedKeys.remove(e.contactKey)
                    updateMultiUi()
                }
            })
        }

        val body = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        val topRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        topRow.addView(TextView(this).apply {
            text = dispName
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#334155"))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        })
        topRow.addView(TextView(this).apply {
            text = if (e.isAutoFiltered) "자동 필터" else "직접 제외"
            textSize = 10.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor(if (e.isAutoFiltered) "#64748B" else "#BE123C"))
            background = roundBg(if (e.isAutoFiltered) "#F1F5F9" else "#FFF1F2", if (e.isAutoFiltered) "#CBD5E1" else "#FECDD3", 12)
            setPadding(dp(7), dp(2), dp(7), dp(2))
        })
        body.addView(topRow)

        val subText = buildString {
            if (e.contactPhone.isNotBlank() && e.contactPhone != dispName) {
                append(e.contactPhone)
                append(" · ")
            }
            append("제외일 ${e.deletedAt.take(16)}")
        }
        body.addView(TextView(this).apply {
            text = subText
            textSize = 11f
            setTextColor(Color.parseColor("#94A3B8"))
            setPadding(0, dp(3), 0, 0)
        })
        card.addView(body)

        if (!multiSelectMode) {
            card.addView(TextView(this).apply {
                text = "♻️ 복원"
                textSize = 11.5f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor("#047857"))
                background = roundBg("#ECFDF5", "#A7F3D0", 10)
                setPadding(dp(10), dp(7), dp(10), dp(7))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { marginStart = dp(8) }
                setOnClickListener { runBatchRestore(listOf(e.contactKey)) }
            })
        }
        return card
    }

    private fun buildProfileCard(p: RelProfile): View {
        val isChecked = p.contactKey in selectedKeys
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = if (multiSelectMode && isChecked) {
                roundBg("#FFF1F2", "#FB7185", 14)
            } else {
                roundBg("#FFFFFF", "#E2E8F0", 14)
            }
            setPadding(dp(14), dp(12), dp(14), dp(12))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(8) }
            setOnClickListener {
                if (multiSelectMode) {
                    if (p.contactKey in selectedKeys) selectedKeys.remove(p.contactKey) else selectedKeys.add(p.contactKey)
                    updateMultiUi()
                    renderList()
                } else {
                    openProfileDetailDialog(p.contactKey, p.contactName)
                }
            }
            // 1초 길게 누르기(롱프레스) -> 다중 선택 즉시 활성화 + 현재 카드 자동 선택
            setOnLongClickListener { view ->
                view.performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS)
                if (!multiSelectMode) {
                    multiSelectMode = true
                    selectedKeys.clear()
                }
                selectedKeys.add(p.contactKey)
                updateMultiUi()
                renderList()
                true
            }
        }

        if (multiSelectMode) {
            card.addView(CheckBox(this).apply {
                this.isChecked = isChecked
                setOnCheckedChangeListener { _, checked ->
                    if (checked) selectedKeys.add(p.contactKey) else selectedKeys.remove(p.contactKey)
                    updateMultiUi()
                }
            })
        }

        val body = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }

        val resolvedName = resolveDisplayNameForCard(p)
        val topRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        topRow.addView(TextView(this).apply {
            text = resolvedName
            textSize = 14.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#0F172A"))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        })

        val (badgeBg, badgeBorder, badgeText) = when {
            p.riskScore >= 65 || p.riskGrade.contains("고위험") -> Triple("#FFE4E6", "#FDA4AF", "#BE123C")
            p.riskScore >= 40 || p.riskGrade.contains("주의") -> Triple("#FEF3C7", "#FCD34D", "#B45309")
            p.riskScore >= 22 || p.riskGrade.contains("보통") -> Triple("#EFF6FF", "#BFDBFE", "#1D4ED8")
            else -> Triple("#ECFDF5", "#A7F3D0", "#047857")
        }
        topRow.addView(TextView(this).apply {
            text = "${p.riskGrade} (위험 ${p.riskScore})"
            textSize = 11f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor(badgeText))
            background = roundBg(badgeBg, badgeBorder, 20)
            setPadding(dp(8), dp(3), dp(8), dp(3))
        })
        body.addView(topRow)

        val favText = if (p.favorability > 0) "+${p.favorability}" else "${p.favorability}"
        val nameDigits = resolvedName.replace(Regex("\\D"), "")
        val phoneDigits = p.contactPhone.replace(Regex("\\D"), "")
        val showPhoneSub = p.contactPhone.isNotBlank() && (nameDigits.isBlank() || nameDigits != phoneDigits)
        body.addView(TextView(this).apply {
            text = "신뢰 ${p.trustScore} · 우호 $favText · 관심 ${p.interest}" +
                if (showPhoneSub) " · ${p.contactPhone}" else ""
            textSize = 11.5f
            setTextColor(Color.parseColor("#64748B"))
            setPadding(0, dp(4), 0, 0)
        })

        if (p.lockedLabels.isNotEmpty() || p.autoLabels.isNotEmpty()) {
            val tagRow = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                setPadding(0, dp(6), 0, 0)
            }
            p.lockedLabels.take(4).forEach { tag ->
                tagRow.addView(TextView(this).apply {
                    text = "🔒 $tag"
                    textSize = 10.5f
                    setTypeface(null, Typeface.BOLD)
                    setTextColor(Color.WHITE)
                    background = roundBg("#4F46E5", null, 20)
                    setPadding(dp(8), dp(2), dp(8), dp(2))
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply { marginEnd = dp(4) }
                })
            }
            p.autoLabels.take(2).forEach { tag ->
                tagRow.addView(TextView(this).apply {
                    text = "#$tag"
                    textSize = 10.5f
                    setTextColor(Color.parseColor("#475569"))
                    background = roundBg("#F1F5F9", null, 20)
                    setPadding(dp(8), dp(2), dp(8), dp(2))
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply { marginEnd = dp(4) }
                })
            }
            body.addView(tagRow)
        }

        card.addView(body)
        return card
    }

    private fun runBackfill() {
        setLoading(true, "🔄 기존 시트 데이터를 소급 분석하는 중...", isAnalyzing = true)
        lifecycleScope.launch {
            val res = api.backfillHistorical()
            setLoading(false)
            Toast.makeText(this@RelationshipCopilotActivity, res.message.ifBlank { res.error ?: "완료" }, Toast.LENGTH_LONG).show()
            if (res.success) loadData()
        }
    }

    private fun runRejudgeAllWithAi() {
        if (isRejudgingAll) return
        AlertDialog.Builder(this)
            .setTitle("🧠 전체 AI 재판정")
            .setMessage("기존 프로필의 오염 데이터(가짜 번호·날짜 이름·SaaS/공지)를 정리하고 중복 인물을 병합한 뒤, 최신 100% AI 맥락 엔진으로 5명씩 안전하게 일괄 재판정합니다.")
            .setPositiveButton("실행") { _, _ ->
                isRejudgingAll = true
                btnRejudgeAll.isEnabled = false
                btnRejudgeAll.text = "⏳ 분석중... (오염 정리 · 중복 병합 중)"
                btnRejudgeAll.setTextColor(Color.parseColor("#92400E"))
                btnRejudgeAll.background = roundBg("#FEF3C7", "#F59E0B", 11)
                setLoading(
                    true,
                    "🧠 분석중... 오염 정리·중복 병합 및 AI 재판정을 시작합니다.",
                    isAnalyzing = true
                )
                lifecycleScope.launch {
                    var offset = 0
                    var totalUpdated = 0
                    var totalRemoved = 0
                    var totalMerged = 0
                    var totalFixed = 0
                    var totalCount = 0
                    var errorMsg: String? = null

                    while (true) {
                        if (offset > 0 && totalCount > 0) {
                            val done = offset.coerceAtMost(totalCount)
                            btnRejudgeAll.text = "⏳ 분석중... ($done / ${totalCount}명 완료)"
                            setLoading(
                                true,
                                "🧠 분석중... ($done / ${totalCount}명 AI 재판정 완료)",
                                isAnalyzing = true
                            )
                        }
                        val chunk = api.rejudgeAllChunk(offset = offset, batchSize = 5)
                        if (!chunk.success) {
                            errorMsg = chunk.error ?: "전체 AI 재판정 중 오류 발생"
                            break
                        }
                        totalUpdated += chunk.updatedCount
                        totalRemoved += chunk.removedNoise
                        totalMerged += chunk.mergedCount
                        totalFixed += chunk.fixedCount
                        if (chunk.total > 0) totalCount = chunk.total
                        if (!chunk.hasMore || chunk.nextOffset <= offset) {
                            break
                        }
                        offset = chunk.nextOffset
                    }

                    isRejudgingAll = false
                    btnRejudgeAll.isEnabled = true
                    btnRejudgeAll.text = "🧠 전체 AI 재판정 (오염 정리 · 중복 병합 포함)"
                    btnRejudgeAll.setTextColor(Color.parseColor("#4338CA"))
                    btnRejudgeAll.background = roundBg("#EEF2FF", "#A5B4FC", 11)
                    setLoading(false)

                    val toastMsg = if (errorMsg != null) {
                        "⚠️ 일부 중단 (${totalUpdated}명 완료): $errorMsg"
                    } else {
                        "✅ 전체 AI 재판정 완료! ${totalUpdated}명 재평가 · 노이즈 ${totalRemoved}건 정리" +
                            (if (totalMerged > 0) " · 중복 ${totalMerged}건 병합" else "") +
                            (if (totalFixed > 0) " · 표기 ${totalFixed}건 교정" else "")
                    }
                    Toast.makeText(this@RelationshipCopilotActivity, toastMsg, Toast.LENGTH_LONG).show()
                    loadData()
                }
            }
            .setNegativeButton("취소", null)
            .show()
    }

    private fun runSyncSheet() {
        setLoading(true, "📊 파투 시트 탭과 동기화하는 중...")
        lifecycleScope.launch {
            val res = api.syncSheet()
            setLoading(false)
            Toast.makeText(this@RelationshipCopilotActivity, res.message.ifBlank { res.error ?: "완료" }, Toast.LENGTH_LONG).show()
        }
    }

    private fun runBatchExclude() {
        if (selectedKeys.isEmpty()) {
            Toast.makeText(this, "제외할 인물을 1명 이상 선택해 주세요.", Toast.LENGTH_SHORT).show()
            return
        }
        AlertDialog.Builder(this)
            .setTitle("프로필 일괄 제외")
            .setMessage("선택한 ${selectedKeys.size}명을 목록·관계도에서 영구 제외하시겠습니까?")
            .setPositiveButton("제외") { _, _ ->
                setLoading(true)
                val keys = selectedKeys.toList()
                lifecycleScope.launch {
                    val res = api.excludeProfiles(keys)
                    setLoading(false)
                    Toast.makeText(this@RelationshipCopilotActivity, res.message.ifBlank { res.error ?: "완료" }, Toast.LENGTH_SHORT).show()
                    if (res.success) {
                        multiSelectMode = false
                        selectedKeys.clear()
                        updateMultiUi()
                        loadData()
                    }
                }
            }
            .setNegativeButton("취소", null)
            .show()
    }

    private fun openNewVerificationDialog() {
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(18), dp(12), dp(18), dp(4))
        }
        val etName = EditText(this).apply { hint = "상대방 이름 (예: 김성호 대표)" }
        val etPhone = EditText(this).apply { hint = "상대방 전화번호 (선택)" }
        val etCtx = EditText(this).apply {
            hint = "의심 정황 입력 (예: 선입금 압박, 개인 계좌 요구)"
            minLines = 3
        }
        box.addView(etName); box.addView(etPhone); box.addView(etCtx)

        AlertDialog.Builder(this)
            .setTitle("🛡️ AI 맞춤 의심 검증 생성")
            .setView(box)
            .setPositiveButton("생성") { _, _ ->
                val name = etName.text.toString().trim()
                if (name.isEmpty()) {
                    Toast.makeText(this, "상대방 이름을 입력해 주세요.", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                setLoading(true)
                lifecycleScope.launch {
                    val res = api.generateVerification(name, etPhone.text.toString().trim(), etCtx.text.toString().trim())
                    setLoading(false)
                    Toast.makeText(this@RelationshipCopilotActivity, res.message.ifBlank { res.error ?: "완료" }, Toast.LENGTH_LONG).show()
                    if (res.success) loadData()
                }
            }
            .setNegativeButton("취소", null)
            .show()
    }

    /** 서버 프로필에 번호가 비어 있을 때 스마트폰 주소록에서 이름으로 실제 번호 자동 조회 */
    private fun resolvePhoneFromDeviceContacts(contactName: String): String {
        val cleanName = contactName.trim()
        if (cleanName.isEmpty()) return ""
        if (ContextCompat.checkSelfPermission(this, android.Manifest.permission.READ_CONTACTS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            return ""
        }
        return try {
            val projection = arrayOf(
                ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                ContactsContract.CommonDataKinds.Phone.NUMBER
            )
            // 1차: 정확 일치 조회
            contentResolver.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                projection,
                "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} = ?",
                arrayOf(cleanName),
                null
            )?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val num = cursor.getString(1)?.trim() ?: ""
                    if (num.replace(Regex("[^0-9]"), "").length >= 8) return num
                }
            }
            // 2차: 부분 일치(공백 무시) 조회
            val normTarget = cleanName.replace(" ", "").lowercase()
            contentResolver.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                projection,
                "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} LIKE ?",
                arrayOf("%$cleanName%"),
                null
            )?.use { cursor ->
                while (cursor.moveToNext()) {
                    val disp = (cursor.getString(0) ?: "").replace(" ", "").lowercase()
                    val num = cursor.getString(1)?.trim() ?: ""
                    if (disp == normTarget && num.replace(Regex("[^0-9]"), "").length >= 8) {
                        return num
                    }
                }
            }
            ""
        } catch (_: Exception) {
            ""
        }
    }

    private fun openProfileDetailDialog(contactKey: String, fallbackName: String) {
        setLoading(true)
        lifecycleScope.launch {
            val detail = api.fetchDetail(contactKey)
            setLoading(false)
            val profile = detail.profile ?: allProfiles.find { it.contactKey == contactKey }
            if (profile == null) {
                Toast.makeText(this@RelationshipCopilotActivity, detail.error ?: "상세 정보를 불러올 수 없습니다.", Toast.LENGTH_SHORT).show()
                return@launch
            }
            showNativeDetailModal(profile, detail.signals, detail.tacticalCoach, detail.verifications)
        }
    }

    private fun showNativeDetailModal(
        initialProfile: RelProfile,
        initialSignals: List<RelSignal>,
        initialCoach: RelTacticalCoach?,
        initialVerifications: List<RelVerification>
    ) {
        var currentProfile = initialProfile
        var currentVerifications = initialVerifications
        val resolvedDisplayName = resolveDisplayNameForCard(currentProfile)
        val resolvedDisplayPhone = currentProfile.contactPhone.ifBlank {
            resolvePhoneFromDeviceContacts(resolvedDisplayName)
        }
        val dialog = Dialog(this, android.R.style.Theme_Material_Light_NoActionBar)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#F8FAFC"))
        }

        // 상단 헤더 (주소록 치환 이름 + 전화번호 서브라인)
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.WHITE)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            elevation = dp(2).toFloat()
        }
        header.addView(TextView(this).apply {
            text = "← 목록"
            textSize = 13.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#334155"))
            setPadding(dp(6), dp(6), dp(10), dp(6))
            setOnClickListener { dialog.dismiss() }
        })
        val headerTitleBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        headerTitleBox.addView(TextView(this).apply {
            text = resolvedDisplayName
            textSize = 15.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#0F172A"))
        })
        val nameDigits = resolvedDisplayName.replace(Regex("\\D"), "")
        val phoneDigits = resolvedDisplayPhone.replace(Regex("\\D"), "")
        if (resolvedDisplayPhone.isNotBlank() && (nameDigits.isBlank() || nameDigits != phoneDigits)) {
            headerTitleBox.addView(TextView(this).apply {
                text = resolvedDisplayPhone
                textSize = 11f
                setTextColor(Color.parseColor("#64748B"))
            })
        }
        header.addView(headerTitleBox)
        header.addView(TextView(this).apply {
            text = "🙈 본인/제외"
            textSize = 11.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#BE123C"))
            background = roundBg("#FFF1F2", "#FECDD3", 10)
            setPadding(dp(10), dp(6), dp(10), dp(6))
            setOnClickListener {
                AlertDialog.Builder(this@RelationshipCopilotActivity)
                    .setTitle("프로필 제외")
                    .setMessage("'$resolvedDisplayName' 프로필을 목록에서 영구 제외하시겠습니까?")
                    .setPositiveButton("제외") { _, _ ->
                        lifecycleScope.launch {
                            val r = api.excludeProfiles(listOf(currentProfile.contactKey))
                            Toast.makeText(this@RelationshipCopilotActivity, r.message.ifBlank { r.error ?: "" }, Toast.LENGTH_SHORT).show()
                            if (r.success) {
                                dialog.dismiss()
                                loadData()
                            }
                        }
                    }
                    .setNegativeButton("취소", null)
                    .show()
            }
        })
        root.addView(header)

        val scroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
        }
        val body = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), dp(14), dp(14), dp(28))
        }

        // 1. 🧠 AI 최종 판단 상태 리포트 카드 (추세 · 6대 지표 게이지 · 누적 요약 · 5초 코칭 · 근거 타임라인 · AI 즉시 재판정)
        val infoCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = roundBg("#FFFFFF", "#E2E8F0", 16)
            setPadding(dp(14), dp(14), dp(14), dp(14))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(12) }
        }

        val statusReportBox = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        var showTimeline = false

        fun renderStatusReport() {
            statusReportBox.removeAllViews()
            val topHeader = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            topHeader.addView(TextView(this).apply {
                text = "🧠 AI 최종 판단: ${currentProfile.riskGrade} (${currentProfile.trend})"
                textSize = 13.5f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor("#312E81"))
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            })
            topHeader.addView(TextView(this).apply {
                text = "🧠 AI 재판정"
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor("#4338CA"))
                background = roundBg("#EEF2FF", "#C7D2FE", 8)
                setPadding(dp(9), dp(5), dp(9), dp(5))
                setOnClickListener {
                    Toast.makeText(this@RelationshipCopilotActivity, "🧠 최신 AI 맥락 재판정 중...", Toast.LENGTH_SHORT).show()
                    lifecycleScope.launch {
                        val r = api.rejudgeWithAi(currentProfile)
                        Toast.makeText(this@RelationshipCopilotActivity, r.message.ifBlank { r.error ?: "완료" }, Toast.LENGTH_LONG).show()
                        if (r.success && r.profile != null) {
                            currentProfile = r.profile
                            renderStatusReport()
                            loadData()
                        }
                    }
                }
            })
            statusReportBox.addView(topHeader)

            statusReportBox.addView(TextView(this).apply {
                val timelineHint = if (initialSignals.isNotEmpty() && initialSignals.size != currentProfile.signalCount) {
                    " (타임라인 ${initialSignals.size}건)"
                } else ""
                text = "누적 ${currentProfile.signalCount}건$timelineHint" +
                    if (currentProfile.updatedAt.isNotBlank()) " · 최종 판정 ${currentProfile.updatedAt}" else ""
                textSize = 10.5f
                setTextColor(Color.parseColor("#64748B"))
                setPadding(0, dp(3), 0, dp(8))
            })

            // 6대 지표 게이지 2행 x 3열 (위험도 등급별 색상 통일 + 우호도 부호·중립 기준선)
            val riskBarColor = when {
                currentProfile.riskScore >= 65 -> "#E11D48"
                currentProfile.riskScore >= 40 -> "#F59E0B"
                currentProfile.riskScore >= 22 -> "#2563EB"
                else -> "#10B981"
            }
            val metrics = listOf(
                Triple("신뢰도", currentProfile.trustScore, "#4F46E5"),
                Triple("위험도", currentProfile.riskScore, riskBarColor),
                Triple("친밀도", currentProfile.closeness, "#0EA5E9"),
                Triple("우호도", ((currentProfile.favorability + 100) / 2).coerceIn(0, 100), "#14B8A6"),
                Triple("관심도", currentProfile.interest, "#8B5CF6"),
                Triple("진정성", currentProfile.authenticity, "#F59E0B")
            )
            metrics.chunked(3).forEach { rowMetrics ->
                val mRow = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply { bottomMargin = dp(6) }
                }
                rowMetrics.forEachIndexed { idx, (label, pct, barColor) ->
                    val cell = LinearLayout(this).apply {
                        orientation = LinearLayout.VERTICAL
                        background = roundBg("#F8FAFC", "#E2E8F0", 10)
                        setPadding(dp(8), dp(6), dp(8), dp(6))
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                            if (idx < 2) marginEnd = dp(5)
                        }
                    }
                    val displayVal = if (label == "우호도") {
                        val fv = currentProfile.favorability
                        if (fv > 0) "+$fv" else "$fv"
                    } else "$pct"
                    cell.addView(TextView(this).apply {
                        text = if (label == "우호도") "$label $displayVal" else "$label  $displayVal"
                        textSize = 10.5f
                        setTypeface(null, Typeface.BOLD)
                        setTextColor(Color.parseColor("#334155"))
                    })
                    val trackWrap = android.widget.FrameLayout(this).apply {
                        layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(5)).apply {
                            topMargin = dp(4)
                        }
                    }
                    val track = LinearLayout(this).apply {
                        orientation = LinearLayout.HORIZONTAL
                        background = roundBg("#E2E8F0", null, 4)
                        layoutParams = android.widget.FrameLayout.LayoutParams(
                            android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                            android.widget.FrameLayout.LayoutParams.MATCH_PARENT
                        )
                    }
                    val w = pct.coerceIn(4, 100).toFloat()
                    track.addView(View(this).apply {
                        background = roundBg(barColor, null, 4)
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, w)
                    })
                    track.addView(View(this).apply {
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.MATCH_PARENT, (100f - w).coerceAtLeast(0f))
                    })
                    trackWrap.addView(track)
                    if (label == "우호도") {
                        // 중립(0) 중앙 50% 기준선
                        trackWrap.addView(View(this).apply {
                            setBackgroundColor(Color.parseColor("#94A3B8"))
                            layoutParams = android.widget.FrameLayout.LayoutParams(
                                dp(1),
                                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                                Gravity.CENTER_HORIZONTAL
                            )
                        })
                    }
                    cell.addView(trackWrap)
                    mRow.addView(cell)
                }
                statusReportBox.addView(mRow)
            }

            if (currentProfile.evidenceSummary.isNotBlank()) {
                statusReportBox.addView(TextView(this).apply {
                    text = "📌 AI 누적 종합 요약\n${currentProfile.evidenceSummary}"
                    textSize = 12f
                    setTextColor(Color.parseColor("#334155"))
                    background = roundBg("#F8FAFC", "#E2E8F0", 10)
                    setPadding(dp(10), dp(8), dp(10), dp(8))
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply { topMargin = dp(4) }
                })
            }

            if (initialCoach != null && (initialCoach.headline.isNotBlank() || initialCoach.recommendedTone.isNotBlank())) {
                val coachLines = buildString {
                    append("🎯 5초 대응 코칭")
                    if (initialCoach.headline.isNotBlank()) append(" · ${initialCoach.headline}")
                    if (initialCoach.recommendedTone.isNotBlank()) append("\n• 권장 태도: ${initialCoach.recommendedTone}")
                    if (initialCoach.cautionTip.isNotBlank()) append("\n• 주의: ${initialCoach.cautionTip}")
                }
                statusReportBox.addView(TextView(this).apply {
                    text = coachLines
                    textSize = 11.5f
                    setTextColor(Color.parseColor("#065F46"))
                    background = roundBg("#ECFDF5", "#A7F3D0", 10)
                    setPadding(dp(10), dp(8), dp(10), dp(8))
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply { topMargin = dp(6) }
                })
            }

            if (initialSignals.isNotEmpty()) {
                statusReportBox.addView(TextView(this).apply {
                    text = if (showTimeline) "▲ 최근 판단 근거 타임라인 접기" else "▼ 최근 판단 근거 타임라인 (${initialSignals.size}건)"
                    textSize = 11.5f
                    setTypeface(null, Typeface.BOLD)
                    setTextColor(Color.parseColor("#4F46E5"))
                    setPadding(0, dp(8), 0, dp(2))
                    setOnClickListener {
                        showTimeline = !showTimeline
                        renderStatusReport()
                    }
                })
                if (showTimeline) {
                    initialSignals.take(5).forEach { s ->
                        statusReportBox.addView(TextView(this).apply {
                            text = "[${s.sourceType}] ${s.occurredAt}\n${s.evidenceText.take(140)}"
                            textSize = 11f
                            setTextColor(Color.parseColor("#475569"))
                            background = roundBg("#F8FAFC", "#E2E8F0", 8)
                            setPadding(dp(8), dp(6), dp(8), dp(6))
                            layoutParams = LinearLayout.LayoutParams(
                                LinearLayout.LayoutParams.MATCH_PARENT,
                                LinearLayout.LayoutParams.WRAP_CONTENT
                            ).apply { topMargin = dp(4) }
                        })
                    }
                }
            }
        }
        renderStatusReport()
        infoCard.addView(statusReportBox)

        val cleanDialPhone = resolvedDisplayPhone.replace(Regex("[^0-9]"), "")
        if (cleanDialPhone.length >= 8) {
            val commRow = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                setPadding(0, dp(10), 0, 0)
            }
            commRow.addView(TextView(this).apply {
                text = "📞 전화 걸기"
                textSize = 12.5f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor("#065F46"))
                gravity = Gravity.CENTER
                background = roundBg("#ECFDF5", "#A7F3D0", 10)
                setPadding(dp(10), dp(10), dp(10), dp(10))
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }
                setOnClickListener {
                    startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:$cleanDialPhone")))
                }
            })
            commRow.addView(TextView(this).apply {
                text = "💬 문자 보내기"
                textSize = 12.5f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor("#3730A3"))
                gravity = Gravity.CENTER
                background = roundBg("#EEF2FF", "#C7D2FE", 10)
                setPadding(dp(10), dp(10), dp(10), dp(10))
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                setOnClickListener {
                    startActivity(Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:$cleanDialPhone")))
                }
            })
            infoCard.addView(commRow)
        }

        // 2. 12종 관계 태그 원터치 잠금 영역 (✨ AI 자동 분류 + 🔒 사용자 영구 고정 구분)
        infoCard.addView(TextView(this).apply {
            text = "🏷️ 관계 태그 잠금 (✨ AI 분류 · 클릭 시 🔒 영구 고정)"
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#334155"))
            setPadding(0, dp(12), 0, dp(6))
        })
        val tagsWrap = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        fun renderTags() {
            tagsWrap.removeAllViews()
            ALL_TAGS.chunked(4).forEach { rowTags ->
                val r = LinearLayout(this).apply {
                    orientation = LinearLayout.HORIZONTAL
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply { bottomMargin = dp(6) }
                }
                rowTags.forEach { tag ->
                    val locked = tag in currentProfile.lockedLabels
                    val aiAuto = !locked && tag in currentProfile.autoLabels
                    r.addView(TextView(this).apply {
                        text = when {
                            locked -> "🔒 $tag"
                            aiAuto -> "✨ $tag"
                            else -> tag
                        }
                        textSize = 11f
                        setTypeface(null, if (locked || aiAuto) Typeface.BOLD else Typeface.NORMAL)
                        setTextColor(
                            when {
                                locked -> Color.WHITE
                                aiAuto -> Color.parseColor("#4338CA")
                                else -> Color.parseColor("#475569")
                            }
                        )
                        gravity = Gravity.CENTER
                        background = when {
                            locked -> roundBg("#4F46E5", null, 20)
                            aiAuto -> roundBg("#EEF2FF", "#818CF8", 20)
                            else -> roundBg("#F8FAFC", "#CBD5E1", 20)
                        }
                        setPadding(dp(6), dp(6), dp(6), dp(6))
                        layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(4) }
                        setOnClickListener {
                            val next = if (locked) currentProfile.lockedLabels - tag else currentProfile.lockedLabels + tag
                            lifecycleScope.launch {
                                val res = api.lockLabels(currentProfile, next)
                                if (res.success) {
                                    currentProfile = res.profile ?: currentProfile.copy(lockedLabels = next)
                                    renderTags()
                                    loadData()
                                    Toast.makeText(this@RelationshipCopilotActivity, "🏷️ '$tag' 업데이트 완료", Toast.LENGTH_SHORT).show()
                                } else {
                                    Toast.makeText(this@RelationshipCopilotActivity, res.error ?: "태그 저장 실패", Toast.LENGTH_SHORT).show()
                                }
                            }
                        }
                    })
                }
                tagsWrap.addView(r)
            }
        }
        renderTags()
        infoCard.addView(tagsWrap)
        body.addView(infoCard)

        // 3. 🌐 공개 평판 스캔 카드
        val repCard = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            background = roundBg("#FFFFFF", "#E2E8F0", 16)
            setPadding(dp(14), dp(14), dp(14), dp(14))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(12) }
        }
        repCard.addView(TextView(this).apply {
            text = "🌐 언론 · 공공 · SNS 공개 평판 스캔"
            textSize = 13f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#4338CA"))
        })
        val repInputRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setPadding(0, dp(8), 0, 0)
        }
        val etAffil = EditText(this).apply {
            hint = "소속/회사명 입력 (동명이인 차단)"
            setHintTextColor(Color.parseColor("#94A3B8"))
            setTextColor(Color.parseColor("#0F172A"))
            textSize = 12f
            isSingleLine = true
            background = roundBg("#F8FAFC", "#CBD5E1", 10)
            setPadding(dp(10), dp(8), dp(10), dp(8))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply { marginEnd = dp(6) }
        }
        val repResultBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, dp(8), 0, 0)
        }
        val btnScan = TextView(this).apply {
            text = "🔍 스캔"
            textSize = 12f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.WHITE)
            background = roundBg("#4F46E5", null, 10)
            setPadding(dp(14), dp(9), dp(14), dp(9))
            setOnClickListener {
                repResultBox.removeAllViews()
                repResultBox.addView(TextView(this@RelationshipCopilotActivity).apply {
                    text = "🔍 공개 평판 스캔 중..."
                    textSize = 12f
                    setTextColor(Color.parseColor("#64748B"))
                })
                lifecycleScope.launch {
                    val scanTarget = currentProfile.copy(
                        contactName = resolvedDisplayName,
                        contactPhone = resolvedDisplayPhone
                    )
                    val r = api.scanPublicReputation(scanTarget, etAffil.text.toString().trim())
                    repResultBox.removeAllViews()
                    if (!r.success) {
                        repResultBox.addView(TextView(this@RelationshipCopilotActivity).apply {
                            text = r.error ?: "스캔 실패"
                            textSize = 12f
                            setTextColor(Color.parseColor("#E11D48"))
                        })
                        return@launch
                    }
                    if (r.repItems.isEmpty()) {
                        repResultBox.addView(TextView(this@RelationshipCopilotActivity).apply {
                            text = "발견된 공개 특이 이력이 없습니다."
                            textSize = 12f
                            setTextColor(Color.parseColor("#64748B"))
                        })
                    } else {
                        r.repItems.forEach { item ->
                            val itemView = LinearLayout(this@RelationshipCopilotActivity).apply {
                                orientation = LinearLayout.VERTICAL
                                background = roundBg("#F8FAFC", "#E2E8F0", 10)
                                setPadding(dp(10), dp(8), dp(10), dp(8))
                                layoutParams = LinearLayout.LayoutParams(
                                    LinearLayout.LayoutParams.MATCH_PARENT,
                                    LinearLayout.LayoutParams.WRAP_CONTENT
                                ).apply { bottomMargin = dp(6) }
                            }
                            itemView.addView(TextView(this@RelationshipCopilotActivity).apply {
                                text = "[${item.category}] ${item.sourceName} (${item.publishedAt})"
                                textSize = 11.5f
                                setTypeface(null, Typeface.BOLD)
                                setTextColor(Color.parseColor("#B45309"))
                            })
                            itemView.addView(TextView(this@RelationshipCopilotActivity).apply {
                                text = item.summary
                                textSize = 12f
                                setTextColor(Color.parseColor("#334155"))
                                setPadding(0, dp(4), 0, dp(6))
                            })
                            val btnRow = LinearLayout(this@RelationshipCopilotActivity).apply { orientation = LinearLayout.HORIZONTAL }
                            btnRow.addView(TextView(this@RelationshipCopilotActivity).apply {
                                text = "✅ 동일인 반영"
                                textSize = 11f
                                setTypeface(null, Typeface.BOLD)
                                setTextColor(Color.WHITE)
                                background = roundBg("#059669", null, 8)
                                setPadding(dp(10), dp(5), dp(10), dp(5))
                                layoutParams = LinearLayout.LayoutParams(
                                    LinearLayout.LayoutParams.WRAP_CONTENT,
                                    LinearLayout.LayoutParams.WRAP_CONTENT
                                ).apply { marginEnd = dp(6) }
                                setOnClickListener {
                                    lifecycleScope.launch {
                                        val cr = api.confirmPublicReputation(currentProfile, item)
                                        Toast.makeText(this@RelationshipCopilotActivity, cr.message.ifBlank { cr.error ?: "" }, Toast.LENGTH_SHORT).show()
                                        if (cr.success) loadData()
                                    }
                                }
                            })
                            if (item.sourceUrl.isNotBlank()) {
                                btnRow.addView(TextView(this@RelationshipCopilotActivity).apply {
                                    text = "원문 ↗"
                                    textSize = 11f
                                    setTypeface(null, Typeface.BOLD)
                                    setTextColor(Color.parseColor("#4F46E5"))
                                    setPadding(dp(8), dp(5), dp(8), dp(5))
                                    setOnClickListener {
                                        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(item.sourceUrl)))
                                    }
                                })
                            }
                            itemView.addView(btnRow)
                            repResultBox.addView(itemView)
                        }
                    }
                }
            }
        }
        repInputRow.addView(etAffil); repInputRow.addView(btnScan)
        repCard.addView(repInputRow)
        repCard.addView(repResultBox)
        body.addView(repCard)

        // 4. 🛡️ 의심 검증 체크리스트 카드 (있을 경우)
        val verifyContainer = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        fun renderVerificationBox() {
            verifyContainer.removeAllViews()
            val v = currentVerifications.firstOrNull() ?: return
            val vCard = LinearLayout(this).apply {
                orientation = LinearLayout.VERTICAL
                background = roundBg("#FFFFFF", "#FCD34D", 16)
                setPadding(dp(14), dp(14), dp(14), dp(14))
            }
            val vHead = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            vHead.addView(TextView(this).apply {
                text = "🛡️ 의심 검증 (위험 ${v.initialRisk})"
                textSize = 13.5f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor("#92400E"))
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            })
            vHead.addView(TextView(this).apply {
                text = "✕ 검증 취소 · 삭제"
                textSize = 11f
                setTypeface(null, Typeface.BOLD)
                setTextColor(Color.parseColor("#BE123C"))
                background = roundBg("#FFF1F2", "#FECDD3", 8)
                setPadding(dp(8), dp(4), dp(8), dp(4))
                setOnClickListener {
                    AlertDialog.Builder(this@RelationshipCopilotActivity)
                        .setTitle("검증 체크리스트 취소")
                        .setMessage("이 의심 검증 체크리스트를 취소하고 삭제하시겠습니까?")
                        .setPositiveButton("삭제") { _, _ ->
                            lifecycleScope.launch {
                                val r = api.dismissVerification(v.uuid)
                                Toast.makeText(this@RelationshipCopilotActivity, r.message.ifBlank { r.error ?: "" }, Toast.LENGTH_SHORT).show()
                                if (r.success) {
                                    currentVerifications = currentVerifications.filter { it.uuid != v.uuid }
                                    renderVerificationBox()
                                    loadData()
                                }
                            }
                        }
                        .setNegativeButton("취소", null)
                        .show()
                }
            })
            vCard.addView(vHead)

            if (v.triggerReason.isNotBlank()) {
                vCard.addView(TextView(this).apply {
                    text = v.triggerReason
                    textSize = 12f
                    setTextColor(Color.parseColor("#78350F"))
                    background = roundBg("#FFFBEB", null, 10)
                    setPadding(dp(10), dp(8), dp(10), dp(8))
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply { topMargin = dp(8) }
                })
            }

            if (v.factQuestions.isNotEmpty()) {
                vCard.addView(TextView(this).apply {
                    text = "① 팩트 체크 항목"
                    textSize = 12f
                    setTypeface(null, Typeface.BOLD)
                    setTextColor(Color.parseColor("#334155"))
                    setPadding(0, dp(10), 0, dp(4))
                })
                v.factQuestions.forEach { q ->
                    vCard.addView(TextView(this).apply {
                        text = "• $q"
                        textSize = 12f
                        setTextColor(Color.parseColor("#1E293B"))
                        setPadding(dp(4), dp(2), dp(4), dp(2))
                    })
                }
            }

            if (v.testScripts.isNotEmpty()) {
                vCard.addView(TextView(this).apply {
                    text = "② 실전 대화 테스트 멘트 (터치 시 복사)"
                    textSize = 12f
                    setTypeface(null, Typeface.BOLD)
                    setTextColor(Color.parseColor("#334155"))
                    setPadding(0, dp(10), 0, dp(4))
                })
                v.testScripts.forEach { (target, script) ->
                    vCard.addView(TextView(this).apply {
                        text = "[$target]\n“$script”"
                        textSize = 12f
                        setTextColor(Color.parseColor("#1E293B"))
                        background = roundBg("#F8FAFC", "#E2E8F0", 10)
                        setPadding(dp(10), dp(8), dp(10), dp(8))
                        layoutParams = LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.MATCH_PARENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT
                        ).apply { bottomMargin = dp(6) }
                        setOnClickListener {
                            val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                            cm.setPrimaryClip(ClipData.newPlainText("test_script", script))
                            Toast.makeText(this@RelationshipCopilotActivity, "📋 테스트 멘트가 복사되었습니다.", Toast.LENGTH_SHORT).show()
                        }
                    })
                }
            }

            verifyContainer.addView(vCard)
        }
        renderVerificationBox()
        body.addView(verifyContainer)

        scroll.addView(body)
        root.addView(scroll)
        dialog.setContentView(root)
        dialog.window?.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT)
        dialog.show()
    }

    /** 🗺️ 100% 네이티브 모바일 전용 인맥 관계도 & 4분면 매트릭스 모달 (0초 메모리 렌더링 + 주소록 치환 + 핀치줌) */
    private fun openNetworkMapModal() {
        if (allProfiles.isEmpty()) {
            Toast.makeText(this, "표시할 인맥 데이터가 아직 없습니다.", Toast.LENGTH_SHORT).show()
            return
        }

        // 주소록 이름 치환 + 표시 이름 중복 통합된 클린 데이터 준비
        val deduped = LinkedHashMap<String, Pair<RelProfile, String>>()
        for (p in allProfiles) {
            val disp = resolveDisplayNameForCard(p)
            val key = disp.lowercase().replace(Regex("\\s+"), "")
            val prev = deduped[key]
            if (prev == null) {
                deduped[key] = p to disp
            } else {
                val prevScore = (if (prev.first.contactPhone.isNotBlank()) 4 else 0) +
                    (if (prev.first.lockedLabels.isNotEmpty()) 2 else 0)
                val currScore = (if (p.contactPhone.isNotBlank()) 4 else 0) +
                    (if (p.lockedLabels.isNotEmpty()) 2 else 0)
                if (currScore > prevScore) deduped[key] = p to disp
            }
        }
        val baseItems = deduped.values.toList()

        val dialog = Dialog(this, android.R.style.Theme_Material_Light_NoActionBar)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#F8FAFC"))
        }

        // 1. 상단 헤더
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.WHITE)
            setPadding(dp(12), dp(10), dp(12), dp(10))
            elevation = dp(2).toFloat()
        }
        bar.addView(TextView(this).apply {
            text = "← 닫기"
            textSize = 13.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#334155"))
            setPadding(dp(6), dp(6), dp(10), dp(6))
            setOnClickListener { dialog.dismiss() }
        })
        bar.addView(TextView(this).apply {
            text = "🗺️ 전체 인맥 관계도 (${baseItems.size}명)"
            textSize = 15f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#0F172A"))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        })
        root.addView(bar)

        // 2. 상단 전환 탭 (1줄: 전체 관계도 | 4분면 매트릭스)
        var activeTab = "MAP" // MAP | MATRIX
        val tabRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            setBackgroundColor(Color.WHITE)
            setPadding(dp(12), dp(6), dp(12), dp(8))
        }
        val btnTabMap = TextView(this).apply {
            text = "🗺️ 전체 관계도"
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPadding(dp(10), dp(8), dp(10), dp(8))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(6)
            }
        }
        val btnTabMatrix = TextView(this).apply {
            text = "💎 관계 4분면 매트릭스"
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            gravity = Gravity.CENTER
            setPadding(dp(10), dp(8), dp(10), dp(8))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        tabRow.addView(btnTabMap)
        tabRow.addView(btnTabMatrix)
        root.addView(tabRow)

        // 3. 가로 스크롤 1줄 필터 칩 (세로 공간 최소화)
        var mapFilter = "ALL"
        var mapQuery = ""
        val filterScroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            setBackgroundColor(Color.WHITE)
            setPadding(dp(12), dp(2), dp(12), dp(8))
        }
        val filterRow = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        val availableTags = LinkedHashSet<String>()
        baseItems.forEach { (p, _) ->
            p.lockedLabels.forEach { availableTags.add(it) }
            p.autoLabels.forEach { availableTags.add(it) }
        }
        val filterDefs = mutableListOf(
            "ALL" to "전체 (${baseItems.size})",
            "CORE" to "💎 핵심신뢰",
            "RISK" to "🚨 주의·보통"
        )
        availableTags.take(8).forEach { tag ->
            filterDefs.add("TAG:$tag" to "#$tag")
        }
        val chipViews = mutableMapOf<String, TextView>()

        // 4. 콤팩트 검색 + 줌 바 (1줄)
        val toolRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.WHITE)
            setPadding(dp(12), dp(0), dp(12), dp(8))
        }
        val etMapSearch = EditText(this).apply {
            hint = "🔍 이름·초성 검색"
            setHintTextColor(Color.parseColor("#94A3B8"))
            setTextColor(Color.parseColor("#0F172A"))
            textSize = 12f
            isSingleLine = true
            background = roundBg("#F8FAFC", "#CBD5E1", 10)
            setPadding(dp(10), dp(6), dp(10), dp(6))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginEnd = dp(6)
            }
        }
        val tvZoomPct = TextView(this).apply {
            text = "100%"
            textSize = 11f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#334155"))
            gravity = Gravity.CENTER
            setPadding(dp(4), dp(6), dp(4), dp(6))
        }
        fun makeZoomBtn(label: String, onClick: () -> Unit): TextView = TextView(this).apply {
            text = label
            textSize = 12.5f
            setTypeface(null, Typeface.BOLD)
            setTextColor(Color.parseColor("#334155"))
            gravity = Gravity.CENTER
            background = roundBg("#F1F5F9", "#CBD5E1", 8)
            setPadding(dp(9), dp(5), dp(9), dp(5))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = dp(4) }
            setOnClickListener { onClick() }
        }

        // 5. 메인 영역 (FrameLayout: 관계도 캔버스 + 하단 프리뷰 / 4분면 매트릭스 스크롤)
        val stageFrame = android.widget.FrameLayout(this).apply {
            layoutParams = LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f)
        }
        val networkView = RelationshipNetworkView(this).apply {
            layoutParams = android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT
            )
            onZoomChanged = { pct -> tvZoomPct.text = "${pct}%" }
        }
        val previewCard = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            background = roundBg("#FFFFFF", "#4F46E5", 16, 2)
            elevation = dp(6).toFloat()
            setPadding(dp(14), dp(12), dp(14), dp(12))
            visibility = View.GONE
            layoutParams = android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM
            ).apply { setMargins(dp(12), dp(8), dp(12), dp(14)) }
        }
        val mapHintBanner = TextView(this).apply {
            text = "👆 두 손가락 확대·드래그 이동 · 노드 탭 시 상세 프리뷰"
            textSize = 10.5f
            setTextColor(Color.parseColor("#475569"))
            background = roundBg("#FFFFFF", "#E2E8F0", 20)
            setPadding(dp(10), dp(4), dp(10), dp(4))
            layoutParams = android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.WRAP_CONTENT,
                android.widget.FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.TOP or Gravity.CENTER_HORIZONTAL
            ).apply { topMargin = dp(8) }
        }
        stageFrame.addView(networkView)
        stageFrame.addView(mapHintBanner)
        stageFrame.addView(previewCard)

        val matrixScroll = ScrollView(this).apply {
            visibility = View.GONE
            layoutParams = android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT
            )
        }
        val matrixContainer = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(12), dp(10), dp(12), dp(24))
        }
        matrixScroll.addView(matrixContainer)
        stageFrame.addView(matrixScroll)

        // 노드 선택 시 하단 프리뷰 카드 표시 -> 클릭 시 네이티브 상세 모달 직결
        networkView.onNodeSelected = { node ->
            previewCard.removeAllViews()
            if (node == null) {
                previewCard.visibility = View.GONE
            } else {
                val p = node.profile
                val favStr = if (p.favorability > 0) "+${p.favorability}" else "${p.favorability}"
                val leftCol = LinearLayout(this).apply {
                    orientation = LinearLayout.VERTICAL
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                }
                leftCol.addView(TextView(this).apply {
                    text = node.displayName + if (node.primaryTag.isNotBlank()) "  #${node.primaryTag}" else ""
                    textSize = 14f
                    setTypeface(null, Typeface.BOLD)
                    setTextColor(Color.parseColor("#0F172A"))
                })
                leftCol.addView(TextView(this).apply {
                    text = "${p.riskGrade}(위험 ${p.riskScore}) · 신뢰 ${p.trustScore} · 우호 $favStr"
                    textSize = 11.5f
                    setTextColor(Color.parseColor("#475569"))
                    setPadding(0, dp(2), 0, 0)
                })
                val btnDetail = TextView(this).apply {
                    text = "상세 보기 ›"
                    textSize = 12f
                    setTypeface(null, Typeface.BOLD)
                    setTextColor(Color.WHITE)
                    background = roundBg("#4F46E5", null, 10)
                    setPadding(dp(12), dp(8), dp(12), dp(8))
                    setOnClickListener {
                        openProfileDetailDialog(p.contactKey, node.displayName)
                    }
                }
                previewCard.addView(leftCol)
                previewCard.addView(btnDetail)
                previewCard.visibility = View.VISIBLE
            }
        }

        fun getFilteredItems(): List<Pair<RelProfile, String>> {
            val q = mapQuery.trim().lowercase()
            val qNoSpace = q.replace(" ", "")
            return baseItems.filter { (p, disp) ->
                val tags = p.lockedLabels + p.autoLabels
                val passFilter = when {
                    mapFilter == "ALL" -> true
                    mapFilter == "CORE" -> p.trustScore >= 80 && p.riskScore < 22
                    mapFilter == "RISK" -> p.riskScore >= 22 || p.riskGrade.contains("주의") || p.riskGrade.contains("보통") || p.riskGrade.contains("위험")
                    mapFilter.startsWith("TAG:") -> {
                        val t = mapFilter.removePrefix("TAG:")
                        tags.any { it == t }
                    }
                    else -> true
                }
                if (!passFilter) return@filter false
                if (q.isEmpty()) return@filter true
                disp.lowercase().contains(q) ||
                    disp.lowercase().replace(" ", "").contains(qNoSpace) ||
                    toChosung(disp).contains(qNoSpace) ||
                    p.contactPhone.contains(q) ||
                    tags.any { it.lowercase().contains(q) }
            }
        }

        fun renderMatrix(items: List<Pair<RelProfile, String>>) {
            matrixContainer.removeAllViews()
            val qRisk = items.filter { it.first.riskScore >= 22 }
            val qCore = items.filter { (p, _) -> p.riskScore < 22 && (p.trustScore >= 80 || (p.lockedLabels + p.autoLabels).any { it == "가족" || it == "VIP" }) }
            val qBiz = items.filter { (p, _) -> p.riskScore < 22 && p !in qCore.map { it.first } && (p.lockedLabels + p.autoLabels).any { it.contains("거래처") || it.contains("공급사") } }
            val qNormal = items.filter { pair -> pair !in qRisk && pair !in qCore && pair !in qBiz }

            val quadrants = listOf(
                Triple("⚠️ 주의 · 관찰 필요 (${qRisk.size}명)", "#FFFBEB" to "#F59E0B", qRisk),
                Triple("💎 핵심 VIP · 고신뢰 인맥 (${qCore.size}명)", "#EEF2FF" to "#4F46E5", qCore),
                Triple("🤝 거래처 · 공급사 네트워크 (${qBiz.size}명)", "#ECFDF5" to "#10B981", qBiz),
                Triple("🌱 성장 · 일반 인맥 (${qNormal.size}명)", "#F8FAFC" to "#64748B", qNormal)
            )
            quadrants.forEach { (title, colors, list) ->
                val card = LinearLayout(this).apply {
                    orientation = LinearLayout.VERTICAL
                    background = roundBg("#FFFFFF", colors.second, 14)
                    setPadding(dp(12), dp(12), dp(12), dp(10))
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply { bottomMargin = dp(10) }
                }
                card.addView(TextView(this).apply {
                    text = title
                    textSize = 13.5f
                    setTypeface(null, Typeface.BOLD)
                    setTextColor(Color.parseColor("#0F172A"))
                    setPadding(0, 0, 0, dp(8))
                })
                if (list.isEmpty()) {
                    card.addView(TextView(this).apply {
                        text = "해당 인맥이 없습니다."
                        textSize = 11.5f
                        setTextColor(Color.parseColor("#94A3B8"))
                    })
                } else {
                    list.forEach { (p, disp) ->
                        val row = LinearLayout(this).apply {
                            orientation = LinearLayout.HORIZONTAL
                            gravity = Gravity.CENTER_VERTICAL
                            background = roundBg(colors.first, "#E2E8F0", 10)
                            setPadding(dp(10), dp(8), dp(10), dp(8))
                            layoutParams = LinearLayout.LayoutParams(
                                LinearLayout.LayoutParams.MATCH_PARENT,
                                LinearLayout.LayoutParams.WRAP_CONTENT
                            ).apply { bottomMargin = dp(5) }
                            setOnClickListener { openProfileDetailDialog(p.contactKey, disp) }
                        }
                        row.addView(TextView(this).apply {
                            text = disp
                            textSize = 13f
                            setTypeface(null, Typeface.BOLD)
                            setTextColor(Color.parseColor("#0F172A"))
                            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                        })
                        row.addView(TextView(this).apply {
                            text = "신뢰 ${p.trustScore} · 위험 ${p.riskScore} ›"
                            textSize = 11.5f
                            setTextColor(Color.parseColor("#475569"))
                        })
                        card.addView(row)
                    }
                }
                matrixContainer.addView(card)
            }
        }

        fun refreshView() {
            val filtered = getFilteredItems()
            previewCard.visibility = View.GONE
            if (activeTab == "MAP") {
                networkView.visibility = View.VISIBLE
                mapHintBanner.visibility = View.VISIBLE
                matrixScroll.visibility = View.GONE
                val ownerShort = if (ftsPhone.length >= 4) "나" else "나"
                networkView.setData(ownerShort, filtered)
            } else {
                networkView.visibility = View.GONE
                mapHintBanner.visibility = View.GONE
                matrixScroll.visibility = View.VISIBLE
                renderMatrix(filtered)
            }
        }

        fun updateTabUi() {
            val isMap = activeTab == "MAP"
            btnTabMap.background = if (isMap) roundBg("#4F46E5", null, 11) else roundBg("#F1F5F9", "#CBD5E1", 11)
            btnTabMap.setTextColor(if (isMap) Color.WHITE else Color.parseColor("#334155"))
            btnTabMatrix.background = if (!isMap) roundBg("#4F46E5", null, 11) else roundBg("#F1F5F9", "#CBD5E1", 11)
            btnTabMatrix.setTextColor(if (!isMap) Color.WHITE else Color.parseColor("#334155"))
            tvZoomPct.visibility = if (isMap) View.VISIBLE else View.GONE
        }

        fun updateChipsUi() {
            chipViews.forEach { (code, chip) ->
                if (code == mapFilter) {
                    chip.background = roundBg("#4F46E5", null, 18)
                    chip.setTextColor(Color.WHITE)
                } else {
                    chip.background = roundBg("#F8FAFC", "#CBD5E1", 18)
                    chip.setTextColor(Color.parseColor("#334155"))
                }
            }
        }

        filterDefs.forEach { (code, label) ->
            val chip = TextView(this).apply {
                text = label
                textSize = 11.5f
                setTypeface(null, Typeface.BOLD)
                setPadding(dp(11), dp(5), dp(11), dp(5))
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply { marginEnd = dp(6) }
                setOnClickListener {
                    mapFilter = code
                    updateChipsUi()
                    refreshView()
                }
            }
            chipViews[code] = chip
            filterRow.addView(chip)
        }
        filterScroll.addView(filterRow)
        root.addView(filterScroll)

        toolRow.addView(etMapSearch)
        toolRow.addView(makeZoomBtn("−") { networkView.zoomBy(0.82f) })
        toolRow.addView(tvZoomPct)
        toolRow.addView(makeZoomBtn("+") { networkView.zoomBy(1.22f) })
        toolRow.addView(makeZoomBtn("🎯") { networkView.resetView() })
        root.addView(toolRow)
        root.addView(stageFrame)

        btnTabMap.setOnClickListener {
            activeTab = "MAP"
            updateTabUi()
            refreshView()
        }
        btnTabMatrix.setOnClickListener {
            activeTab = "MATRIX"
            updateTabUi()
            refreshView()
        }
        etMapSearch.addTextChangedListener(object : TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                mapQuery = s?.toString() ?: ""
                refreshView()
            }
            override fun afterTextChanged(s: Editable?) {}
        })

        updateTabUi()
        updateChipsUi()
        refreshView()

        dialog.setContentView(root)
        dialog.window?.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT)
        dialog.show()
    }
}
