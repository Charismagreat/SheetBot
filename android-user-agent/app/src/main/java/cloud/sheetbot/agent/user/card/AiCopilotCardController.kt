package cloud.sheetbot.agent.user.card

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.provider.CalendarContract
import android.speech.RecognizerIntent
import android.text.Editable
import android.text.SpannableString
import android.text.Spanned
import android.text.TextPaint
import android.text.TextUtils
import android.text.TextWatcher
import android.text.method.LinkMovementMethod
import android.text.style.BackgroundColorSpan
import android.text.style.ClickableSpan
import android.text.style.ForegroundColorSpan
import android.text.style.StyleSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import cloud.sheetbot.agent.user.ApiClient
import cloud.sheetbot.agent.user.AppPreferences
import cloud.sheetbot.agent.user.CommandSuggestionItem
import cloud.sheetbot.agent.user.FileToSheetClient
import cloud.sheetbot.agent.user.FtsSearchMatchedRow
import cloud.sheetbot.agent.user.FtsSheetViewerActivity
import cloud.sheetbot.agent.user.SmsSenderUtil
import cloud.sheetbot.agent.user.TtsManager
import cloud.sheetbot.agent.user.databinding.ActivityMainBinding
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Locale
import java.util.TimeZone

/**
 * 🤖 자연어 음성/텍스트 AI 비서 & 파투(FileToSheet) 전 프로젝트·전 시트 통합 검색 컨트롤러 (v2.4.50)
 *
 * - 파투(FileToSheet) 내 모든 프로젝트(일반 프로젝트 + 시트봇 연동 장부) 및 하위 모든 시트에 대한 자연어 통합 검색
 * - 검색어 하이라이트, 출처 프로젝트·시트 필터 칩, 가독성 높은 미니 카드 리스트 렌더링
 * - 카드 터치 시 전체 컬럼 상세 보기, 원터치 승인/보류/반려 결재, 전화/문자(장문 MMS 자동 전환), 해당 시트 즉시 이동 지원
 * - 구글 시트 AI 명령 원격 전송, 할 일 등록, 문자 발송 및 Apps Script 실행 통합 지원
 */
class AiCopilotCardController(
    private val activity: AppCompatActivity,
    private val binding: ActivityMainBinding,
    private val prefs: AppPreferences,
    private val scope: CoroutineScope,
    private val launchSpeechRecognizer: (Intent) -> Unit,
    private val onOpenSheetChooser: (sheetType: String, defaultTitle: String) -> Unit,
    private val addLogItem: (title: String, detail: String, success: Boolean) -> Unit,
    private val updateCardCollapseState: (layout: View, button: View, isHidden: Boolean) -> Unit
) {

    companion object {
        private const val SHOW_SUGGESTION_CHIPS = true
    }

    // 파투 통합 자연어 검색 & AI 비서 추천 칩
    private val defaultSuggestions = listOf(
        CommandSuggestionItem("fts_today", "SHEET_QUERY", "🔍 오늘 들어온 내역", "오늘 새로 등록된 내역 전체 찾아줘"),
        CommandSuggestionItem("fts_kakao_reply", "KAKAO_DISPATCH", "💛 카톡 답장 보내기", "최근에 온 카톡 확인하고 알겠다고 답장 보내줘"),
        CommandSuggestionItem("fts_drive_file", "DRIVE_FILE_ACTION", "📁 PC/드라이브 파일 찾기", "내 PC 시트봇 폴더에서 최근 파일 찾아서 보여줘"),
        CommandSuggestionItem("fts_pending", "SHEET_QUERY", "⏳ 미결재(대기중) 조회", "파투에서 승인 대기중인 미결재 내역 찾아줘"),
        CommandSuggestionItem("fts_call_sms", "SHEET_QUERY", "📞 최근 통화·문자 검색", "통화녹음과 문자에서 최근 중요 내역 찾아줘"),
        CommandSuggestionItem("fts_receipt", "SHEET_QUERY", "🧾 이번 달 영수증 합계", "이번 달 영수증 지출 내역과 합계 금액 알려줘"),
        CommandSuggestionItem("fts_contact", "SHEET_QUERY", "🪪 연락처·명함 찾기", "명함관리와 연락처에서 최근 등록된 거래처 찾아줘"),
        CommandSuggestionItem("fts_task_add", "SHEET_WRITE", "➕ 할 일 빠른 등록", "내일 오후 3시 거래처 확인 할일 추가해줘")
    )

    private var currentMatchedRows: List<FtsSearchMatchedRow> = emptyList()
    private var currentSearchKeywords: List<String> = emptyList()
    private var selectedSheetFilterKey: String = "ALL" // "ALL" or "projectName::sheetName"
    private var lastExecutedCommand: String = ""
    private var lastAiExplanation: String = ""
    private var isFollowUpSearchEnabled: Boolean = false

    private enum class ActionEntityType { URL, EMAIL, PHONE, ADDRESS, CALENDAR }
    private data class DetectedActionEntity(
        val type: ActionEntityType,
        val value: String,
        val displayLabel: String,
        val eventTitle: String = "",
        val eventLocation: String = "",
        val startMillis: Long = 0L,
        val endMillis: Long = 0L,
        val allDay: Boolean = true
    )

    fun setup() {
        val chipsSection = binding.root.findViewWithTag<View>("copilotChipsSection")
        if (SHOW_SUGGESTION_CHIPS) {
            chipsSection?.visibility = View.VISIBLE
            renderSuggestionChips(defaultSuggestions)
            loadCapabilitiesFromServer()
        } else {
            chipsSection?.visibility = View.GONE
        }

        // 음성 및 텍스트 검색·실행 버튼 리스너
        binding.btnVoiceCommand.setOnClickListener {
            if (!prefs.isPaired) {
                Toast.makeText(activity, "먼저 파투(휴대폰 번호) 또는 구글 계정을 연동해 주세요.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            startVoiceRecognition()
        }

        binding.btnExecuteCommand.setOnClickListener {
            if (!prefs.isPaired) {
                Toast.makeText(activity, "먼저 파투(휴대폰 번호) 또는 구글 계정을 연동해 주세요.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            val cmd = binding.etAiCommand.text.toString().trim()
            if (cmd.isBlank()) {
                Toast.makeText(activity, "파투에서 검색할 내용이나 실행할 명령을 입력해 주세요.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            executeAiCommand(cmd)
        }

        // 📊 AI 비서 활동 대장 열기 버튼 리스너 (파투 시트 전용: AI비서활동대장 뷰어 직결)
        binding.root.findViewById<View>(cloud.sheetbot.agent.user.R.id.btnOpenCopilotSheet)?.setOnClickListener {
            val ftsPhone = prefs.ftsPhoneNumber?.trim().orEmpty()
            val ftsProjId = prefs.ftsProjectId?.trim().orEmpty()
            if (ftsPhone.isNotBlank() || ftsProjId.isNotBlank()) {
                try {
                    val intent = Intent(activity, FtsSheetViewerActivity::class.java).apply {
                        if (ftsProjId.isNotBlank()) putExtra(FtsSheetViewerActivity.EXTRA_PROJECT_ID, ftsProjId)
                        putExtra(FtsSheetViewerActivity.EXTRA_SHEET_NAME, "AI비서활동대장")
                        if (ftsPhone.isNotBlank()) putExtra(FtsSheetViewerActivity.EXTRA_PHONE_NUMBER, ftsPhone)
                    }
                    activity.startActivity(intent)
                } catch (e: Exception) {
                    Toast.makeText(activity, "파투 활동 대장을 열 수 없습니다: ${e.message}", Toast.LENGTH_SHORT).show()
                }
            } else {
                onOpenSheetChooser("AI_COPILOT_LOG", "[SheetBot] AI 비서 활동 및 업무 학습 대장")
            }
        }

        // 🕒 최근 검색어 & ⭐ 고정 즐겨찾기 히스토리 바 초기화
        setupRecentSearchHistoryBar()
    }

    /**
     * 최근 검색어 및 즐겨찾기(⭐ 고정) 버튼 이벤트 바인딩 및 초기 렌더링
     */
    private fun setupRecentSearchHistoryBar() {
        val btnPinCurrent = binding.root.findViewWithTag<TextView>("btnPinCurrentQuery")
        val btnClearRecent = binding.root.findViewWithTag<TextView>("btnClearRecentHistory")

        btnPinCurrent?.setOnClickListener {
            val currentInput = binding.etAiCommand.text?.toString()?.trim() ?: ""
            if (currentInput.isBlank()) {
                Toast.makeText(
                    activity,
                    "💡 먼저 입력창에 자주 쓰는 거래처명이나 검색어를 입력하거나, 아래 최근 검색 칩의 [☆] 아이콘을 터치해 고정해 보세요.",
                    Toast.LENGTH_SHORT
                ).show()
                return@setOnClickListener
            }
            val isNowPinned = prefs.togglePinCopilotSearchHistory(currentInput)
            renderRecentSearchHistory()
            val msg = if (isNowPinned) {
                "⭐ [$currentInput] 검색어가 즐겨찾기에 고정되었습니다!"
            } else {
                "[$currentInput] 즐겨찾기 고정이 해제되었습니다."
            }
            Toast.makeText(activity, msg, Toast.LENGTH_SHORT).show()
        }

        btnClearRecent?.setOnClickListener {
            prefs.clearUnpinnedCopilotSearchHistory()
            renderRecentSearchHistory()
            Toast.makeText(activity, "🕒 고정된(⭐) 항목을 제외한 최근 검색 기록을 정리했습니다.", Toast.LENGTH_SHORT).show()
        }

        renderRecentSearchHistory()
    }

    /**
     * 최근 검색어(🕒) 및 즐겨찾기 고정(⭐) 칩 리스트 렌더링
     * - [⭐/☆] 터치: 고정/해제 토글
     * - 검색어 텍스트 터치: 1초 즉시 재검색 실행
     * - [✕] 터치: 개별 항목 삭제
     */
    fun renderRecentSearchHistory() {
        val container = binding.root.findViewWithTag<LinearLayout>("copilotRecentHistoryContainer") ?: return
        val tvHeader = binding.root.findViewWithTag<TextView>("tvCopilotHistoryHeader")
        val btnClearRecent = binding.root.findViewWithTag<TextView>("btnClearRecentHistory")

        container.removeAllViews()
        val items = prefs.getCopilotSearchHistory()
        val pinnedCount = items.count { it.isPinned }
        val unpinnedCount = items.count { !it.isPinned }

        if (items.isEmpty()) {
            tvHeader?.text = "🕒 최근 검색 & ⭐ 고정 질문"
            btnClearRecent?.visibility = View.GONE

            val emptyTv = TextView(activity).apply {
                text = "💡 검색한 거래처명이나 질문이 자동 기록되며, [☆]를 누르면 상단에 고정됩니다."
                setTextColor(Color.parseColor("#64748B"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
                setPadding(dpToPx(4), dpToPx(2), dpToPx(4), dpToPx(2))
            }
            container.addView(emptyTv)
            return
        }

        tvHeader?.text = if (pinnedCount > 0) {
            "⭐ 고정 ${pinnedCount} · 🕒 최근 ${unpinnedCount} (터치 시 1초 재검색)"
        } else {
            "🕒 최근 검색 (${unpinnedCount}건 · ☆ 터치 시 상단 고정)"
        }
        btnClearRecent?.visibility = if (unpinnedCount > 0) View.VISIBLE else View.GONE

        for (item in items) {
            val isPinned = item.isPinned
            val bgColor = if (isPinned) Color.parseColor("#EEF2FF") else Color.parseColor("#FFFFFF")
            val strokeColor = if (isPinned) Color.parseColor("#F59E0B") else Color.parseColor("#E2E8F0")

            val chipLayout = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dpToPx(8), dpToPx(4), dpToPx(6), dpToPx(4))
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpToPx(14).toFloat()
                    setColor(bgColor)
                    setStroke(dpToPx(1), strokeColor)
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    marginEnd = dpToPx(6)
                }
            }

            // 1. [⭐ / ☆] 고정 토글 버튼
            val btnPinToggle = TextView(activity).apply {
                text = if (isPinned) "⭐" else "🕒 ☆"
                setTextColor(if (isPinned) Color.parseColor("#FACC15") else Color.parseColor("#475569"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                typeface = Typeface.DEFAULT_BOLD
                setPadding(dpToPx(2), dpToPx(2), dpToPx(6), dpToPx(2))
                setOnClickListener {
                    val nowPinned = prefs.togglePinCopilotSearchHistory(item.query)
                    renderRecentSearchHistory()
                    val toastMsg = if (nowPinned) {
                        "⭐ [${item.query}] 자주 쓰는 검색어로 고정되었습니다!"
                    } else {
                        "[${item.query}] 고정이 해제되었습니다."
                    }
                    Toast.makeText(activity, toastMsg, Toast.LENGTH_SHORT).show()
                }
            }

            // 2. 검색어 텍스트 (터치 시 즉시 검색 실행, 길게 누르면 고정 토글)
            val tvQuery = TextView(activity).apply {
                val displayQuery = if (item.query.length > 22) "${item.query.take(22)}…" else item.query
                text = displayQuery
                setTextColor(if (isPinned) Color.parseColor("#FEF08A") else Color.parseColor("#0F172A"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                typeface = if (isPinned) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
                setPadding(0, dpToPx(2), dpToPx(6), dpToPx(2))
                setOnClickListener {
                    binding.etAiCommand.setText(item.query)
                    binding.etAiCommand.setSelection(item.query.length)
                    if (!prefs.isPaired) {
                        Toast.makeText(activity, "먼저 파투(휴대폰 번호) 또는 구글 계정을 연동해 주세요.", Toast.LENGTH_SHORT).show()
                        return@setOnClickListener
                    }
                    executeAiCommand(item.query)
                }
                setOnLongClickListener {
                    val nowPinned = prefs.togglePinCopilotSearchHistory(item.query)
                    renderRecentSearchHistory()
                    val toastMsg = if (nowPinned) {
                        "⭐ [${item.query}] 자주 쓰는 검색어로 고정되었습니다!"
                    } else {
                        "[${item.query}] 고정이 해제되었습니다."
                    }
                    Toast.makeText(activity, toastMsg, Toast.LENGTH_SHORT).show()
                    true
                }
            }

            // 3. [✕] 개별 삭제 버튼
            val btnDelete = TextView(activity).apply {
                text = "✕"
                setTextColor(Color.parseColor("#64748B"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
                typeface = Typeface.DEFAULT_BOLD
                setPadding(dpToPx(4), dpToPx(2), dpToPx(2), dpToPx(2))
                setOnClickListener {
                    prefs.removeCopilotSearchHistory(item.query)
                    renderRecentSearchHistory()
                }
            }

            chipLayout.addView(btnPinToggle)
            chipLayout.addView(tvQuery)
            chipLayout.addView(btnDelete)
            container.addView(chipLayout)
        }
    }

    /**
     * 서버에서 실제 등록된 대장 및 스크립트 함수 기반 추천 명령 칩 동기화
     */
    private fun loadCapabilitiesFromServer() {
        if (!SHOW_SUGGESTION_CHIPS) return
        val userEmail = prefs.userEmail ?: return
        if (!prefs.isPaired) return

        scope.launch {
            try {
                val res = ApiClient.fetchCommandCapabilities(userEmail)
                if (res.success && res.suggestions.isNotEmpty()) {
                    val merged = (defaultSuggestions.take(4) + res.suggestions).distinctBy { it.label }
                    withContext(Dispatchers.Main) {
                        renderSuggestionChips(merged)
                    }
                }
            } catch (_: Exception) {
                // 통신 예외 시 기본 파투 검색 칩 유지
            }
        }
    }

    /**
     * 가로 스크롤 추천 검색·명령 칩 렌더링
     */
    private fun renderSuggestionChips(items: List<CommandSuggestionItem>) {
        val container = binding.root.findViewWithTag<LinearLayout>("copilotChipsContainer") ?: return
        container.removeAllViews()

        for (item in items) {
            val chip = TextView(activity).apply {
                text = item.label
                setTextColor(Color.parseColor("#1E293B"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                typeface = Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER

                val horizontalPadding = dpToPx(10)
                val verticalPadding = dpToPx(6)
                setPadding(horizontalPadding, verticalPadding, horizontalPadding, verticalPadding)

                val isScript = item.type == "APPS_SCRIPT"
                val bgColor = if (isScript) Color.parseColor("#EEF2FF") else Color.parseColor("#F1F5F9")
                val strokeColor = if (isScript) Color.parseColor("#6366F1") else Color.parseColor("#E2E8F0")

                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpToPx(14).toFloat()
                    setColor(bgColor)
                    setStroke(dpToPx(1), strokeColor)
                }

                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    marginEnd = dpToPx(6)
                }

                setOnClickListener {
                    binding.etAiCommand.setText(item.command)
                    binding.etAiCommand.setSelection(item.command.length)
                    if (item.type == "SHEET_QUERY" && prefs.isPaired) {
                        executeAiCommand(item.command)
                    } else {
                        Toast.makeText(
                            activity,
                            "💡 [${item.label}] 예시가 입력되었습니다.\n내용을 수정하거나 '🔍 AI 검색 · 실행'을 눌러주세요.",
                            Toast.LENGTH_SHORT
                        ).show()
                    }
                }
            }
            container.addView(chip)
        }
    }

    private fun dpToPx(dp: Int): Int {
        val density = activity.resources.displayMetrics.density
        return (dp * density).toInt()
    }

    fun refreshCollapseState() {
        updateCardCollapseState(
            binding.layoutCopilotDetails,
            binding.btnToggleCopilotDetails,
            prefs.isCopilotDetailsHidden
        )
    }

    fun toggleCollapse() {
        prefs.isCopilotDetailsHidden = !prefs.isCopilotDetailsHidden
        refreshCollapseState()
    }

    /**
     * 구글 음성 인식 다이얼로그 호출
     */
    fun startVoiceRecognition() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, "ko-KR")
            putExtra(
                RecognizerIntent.EXTRA_PROMPT,
                "파투 통합 검색어나 시트 명령을 말씀해 주세요...\n(예: 국민건강보험공단 내역 찾아줘, 이번 달 영수증 합계 알려줘)"
            )
        }
        try {
            launchSpeechRecognizer(intent)
        } catch (e: Exception) {
            Toast.makeText(activity, "음성 인식을 지원하지 않는 기기이거나 권한이 필요합니다.", Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * 자연어 질문/명령을 실행하여 파투(FileToSheet) 전체 프로젝트·시트 자연어 검색 및 AI 비서 작업 수행
     */
    fun executeAiCommand(command: String) {
        val userEmail = prefs.userEmail ?: ""
        val ftsPhone = prefs.ftsPhoneNumber ?: ""
        val ftsProjectId = prefs.ftsProjectId ?: ""
        val ftsToken = prefs.ftsToken ?: ""

        if (userEmail.isBlank() && ftsPhone.isBlank() && ftsProjectId.isBlank() && ftsToken.isBlank()) {
            Toast.makeText(activity, "⚠️ 연동된 계정(파투 휴대폰 번호 또는 구글 이메일)이 없습니다.", Toast.LENGTH_LONG).show()
            return
        }

        // 카드가 접혀있는 상태에서 검색 실행 시 자동으로 펼쳐서 결과를 보여줌
        if (prefs.isCopilotDetailsHidden) {
            prefs.isCopilotDetailsHidden = false
            refreshCollapseState()
        }

        // 최근 검색어 히스토리에 즉시 보존 및 칩 바 갱신
        prefs.addCopilotSearchHistory(command)
        renderRecentSearchHistory()

        // 결과 내 재검색 여부 결정: 토글 ON 또는 직전 결과를 가리키는 지시어 감지 시 활성화
        val hasPreviousContext = currentMatchedRows.isNotEmpty() || lastAiExplanation.isNotBlank()
        val hasFollowUpPronoun = Regex(
            "(이\\s*(문자|카톡|내용|결과|내역|파일|메시지|행)|방금|위\\s*(내용|결과|문자)|그\\s*(중|사람|업체|거래처|번호|주소|일정|문자)|여기서|저기서|거기|추가로|다시\\s*알려)"
        ).containsMatchIn(command)
        val useFollowUpMode = hasPreviousContext && (isFollowUpSearchEnabled || hasFollowUpPronoun)
        val prevRowsSnapshot = if (useFollowUpMode) currentMatchedRows.toList() else emptyList()
        val prevCommandSnapshot = if (useFollowUpMode) lastExecutedCommand else ""
        val prevExplanationSnapshot = if (useFollowUpMode) lastAiExplanation else ""

        binding.layoutAiCommandResult.visibility = View.GONE
        val searchContainer = binding.root.findViewWithTag<LinearLayout>("layoutAiSearchResultsContainer")
        searchContainer?.removeAllViews()
        searchContainer?.visibility = View.GONE

        CardInlineLoadingHelper.show(
            container = binding.layoutCopilotDetails,
            message = if (useFollowUpMode) "🔄 이전 검색 결과 내에서 추가 분석 중..." else "🔍 파투 전체 프로젝트·시트 검색 및 AI 분석 중...",
            triggerButton = binding.btnExecuteCommand,
            loadingButtonText = if (useFollowUpMode) "🔄 결과 내 분석 중..." else "⏳ AI 검색 중..."
        )

        scope.launch {
            try {
                // 드라이브 파일 찾기/이메일/카톡/문자 발송/할일 쓰기 명령은 로컬 시트 선표시 대상에서 제외
                val isActionOrDriveCmd = Regex(
                    "(드라이브|노트북|내\\s*pc|pc\\s*폴더|파일\\s*(찾|보여|보내|전송|열어|요약)|카톡.*(보내|답장|전송)|문자.*(보내|발송)|이메일.*(보내|발송)|메일.*(보내|발송)|추가해|등록해|수정해|변경해|[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,})",
                    RegexOption.IGNORE_CASE
                ).containsMatchIn(command)

                // 1. 서버 AI 비서 API와 로컬 파투 다이렉트 전체 프로젝트 스캔을 병렬 구동
                val serverDeferred = async {
                    ApiClient.executeAiCommand(
                        userEmail = userEmail,
                        command = command,
                        phoneNumber = ftsPhone.takeIf { it.isNotBlank() },
                        projectId = ftsProjectId.takeIf { it.isNotBlank() },
                        token = ftsToken.takeIf { it.isNotBlank() },
                        searchWithinPrevious = useFollowUpMode,
                        previousCommand = prevCommandSnapshot.takeIf { it.isNotBlank() },
                        previousExplanation = prevExplanationSnapshot.takeIf { it.isNotBlank() },
                        previousMatchedRows = prevRowsSnapshot.takeIf { it.isNotEmpty() }
                    )
                }
                val localSearchDeferred = async {
                    if (!useFollowUpMode && !isActionOrDriveCmd && (ftsPhone.isNotBlank() || ftsProjectId.isNotBlank())) {
                        FileToSheetClient.searchAcrossAllWorkspaceProjects(
                            phoneNumber = ftsPhone,
                            projectIdHint = ftsProjectId,
                            rawQuery = command
                        )
                    } else {
                        null
                    }
                }

                // ⚡ [Progressive Rendering] 로컬 파투 검색 결과가 먼저 도착하면(0.2~0.5초) 즉시 카드를 선표시하고
                //    상단 AI 요약만 "요약 중..."으로 안내하여 체감 대기 시간을 획기적으로 단축
                var localRes = localSearchDeferred.await()
                if (!useFollowUpMode && !isActionOrDriveCmd && localRes != null && localRes.matchedRows.isNotEmpty()) {
                    binding.layoutAiCommandResult.visibility = View.VISIBLE
                    binding.tvAiCommandExplanation.text =
                        "⚡ 파투에서 관련 내역 ${localRes.totalMatchedCount}건을 먼저 찾았습니다.\n🤖 AI가 핵심 내용을 요약 브리핑하고 있습니다..."
                    binding.tvAiCommandSpoken.text = "⏳ AI 요약 브리핑 생성 중..."
                    currentMatchedRows = localRes.matchedRows
                    currentSearchKeywords = localRes.keywords.ifEmpty { extractFallbackKeywords(command) }
                    selectedSheetFilterKey = "ALL"
                    renderMatchedSearchResults()
                }

                val res = serverDeferred.await()

                // 서버/로컬 모두 매칭 행이 없을 때만 서버 추출 정밀 키워드로 1회 보강 스캔 (불필요한 중복 스캔 제거)
                if (
                    !useFollowUpMode &&
                    !isActionOrDriveCmd &&
                    res.success &&
                    res.matchedRows.isEmpty() &&
                    (localRes == null || localRes.matchedRows.isEmpty()) &&
                    res.queryKeywords.isNotEmpty() &&
                    (ftsPhone.isNotBlank() || ftsProjectId.isNotBlank())
                ) {
                    val refinedLocal = FileToSheetClient.searchAcrossAllWorkspaceProjects(
                        phoneNumber = ftsPhone,
                        projectIdHint = ftsProjectId,
                        rawQuery = command,
                        serverKeywordsHint = res.queryKeywords
                    )
                    if (refinedLocal.success && refinedLocal.matchedRows.isNotEmpty()) {
                        localRes = refinedLocal
                    }
                }

                CardInlineLoadingHelper.hide(binding.layoutCopilotDetails, binding.btnExecuteCommand)

                // 쓰기/문자 발송 명령이 아닌 경우 매칭된 행 병합 (서버 결과 우선 + 로컬 전체 프로젝트 스캔 보완)
                val isSearchOrQuery = res.actionType == "SHEET_QUERY" || res.actionType == "GENERAL_ASSIST" || !res.success
                val mergedRows = when {
                    res.matchedRows.isNotEmpty() -> res.matchedRows
                    useFollowUpMode && prevRowsSnapshot.isNotEmpty() -> prevRowsSnapshot
                    isSearchOrQuery && localRes != null && localRes.matchedRows.isNotEmpty() -> localRes.matchedRows
                    else -> emptyList()
                }
                val mergedKeywords = when {
                    res.queryKeywords.isNotEmpty() -> res.queryKeywords
                    localRes != null && localRes.keywords.isNotEmpty() -> localRes.keywords
                    else -> extractFallbackKeywords(command)
                }

                if (res.success || mergedRows.isNotEmpty()) {
                    binding.layoutAiCommandResult.visibility = View.VISIBLE

                    val finalExplanation = when {
                        res.success && !res.explanation.isNullOrBlank() -> res.explanation
                        localRes != null && localRes.summaryText.isNotBlank() -> localRes.summaryText
                        else -> "파투 통합 검색을 완료했습니다."
                    }
                    val finalSpoken = when {
                        res.success && !res.spokenResult.isNullOrBlank() -> res.spokenResult
                        localRes != null && localRes.spokenText.isNotBlank() -> localRes.spokenText
                        else -> "검색이 완료되었습니다."
                    }

                    lastExecutedCommand = command
                    lastAiExplanation = finalExplanation

                    // 주소(구글지도) · 전화번호(전화걸기) · 이메일(지메일) · 웹주소(브라우저) 원터치 링크 자동 적용
                    val detectedActions = mutableListOf<DetectedActionEntity>()
                    binding.tvAiCommandExplanation.text = buildInteractiveResultSpannable("✅ $finalExplanation", detectedActions)
                    binding.tvAiCommandExplanation.movementMethod = LinkMovementMethod.getInstance()
                    binding.tvAiCommandExplanation.highlightColor = Color.TRANSPARENT

                    binding.tvAiCommandSpoken.text = buildInteractiveResultSpannable("🗣️ $finalSpoken", detectedActions)
                    binding.tvAiCommandSpoken.movementMethod = LinkMovementMethod.getInstance()
                    binding.tvAiCommandSpoken.highlightColor = Color.TRANSPARENT

                    // 감지된 항목 원터치 칩 바 + 결과 내 재검색 토글 바 렌더링
                    renderResultInteractiveToolbar(detectedActions, hasRows = mergedRows.isNotEmpty())

                    // 이메일 발송 대기(방식 A/B 선택) 또는 카카오톡 답장 대기인 경우
                    if (res.emailDispatch != null) {
                        currentMatchedRows = emptyList()
                        renderEmailDispatchCard(res.emailDispatch)
                    } else if (res.kakaoDispatch != null) {
                        currentMatchedRows = emptyList()
                        renderKakaoDispatchCard(res.kakaoDispatch)
                    } else if (res.driveFiles.isNotEmpty() || res.primaryDriveFile != null) {
                        // 구글 드라이브/PC 파일 전송 결과가 있으면 전용 파일 카드 렌더링
                        currentMatchedRows = emptyList()
                        renderDriveFileCards(res.driveFiles, res.primaryDriveFile)
                    } else {
                        // 매칭된 파투 행 데이터가 있으면 가독성 높은 카드 리스트 렌더링
                        currentMatchedRows = mergedRows
                        currentSearchKeywords = mergedKeywords
                        selectedSheetFilterKey = "ALL"
                        renderMatchedSearchResults()
                    }

                    // [파투 시트 전용화] 구글 시트 상단 메뉴 영구 저장(승격) 버튼 숨김 유지
                    val btnPromote = binding.root.findViewWithTag<Button>("btnPromoteCommand")
                    btnPromote?.visibility = View.GONE

                    addLogItem(
                        if (mergedRows.isNotEmpty()) "파투 AI 검색" else "AI 시트실행",
                        finalExplanation,
                        true
                    )

                    if (prefs.isTtsEnabled) {
                        TtsManager.speak(activity, finalSpoken)
                    }
                } else {
                    val err = res.error ?: "일치하는 내역을 찾지 못했거나 명령 실행에 실패했습니다."
                    Toast.makeText(activity, "⚠️ 안내: $err", Toast.LENGTH_LONG).show()
                    addLogItem("AI 검색/실행 실패", err, false)
                }
            } catch (e: Exception) {
                CardInlineLoadingHelper.hide(binding.layoutCopilotDetails, binding.btnExecuteCommand)
                Toast.makeText(activity, "검색/실행 중 오류: ${e.message}", Toast.LENGTH_SHORT).show()
            }
        }
    }

    /**
     * AI 응답 텍스트 내의 웹주소(URL), 이메일, 전화번호, 한국 도로명/지번 주소를 자동 감지하여
     * 원터치 클릭 가능한 SpannableString으로 변환하고, 하단 칩 바용 액션 목록을 수집합니다.
     */
    private fun buildInteractiveResultSpannable(
        rawText: String,
        collectedActions: MutableList<DetectedActionEntity>
    ): SpannableString {
        val spannable = SpannableString(rawText)
        val occupied = mutableListOf<IntRange>()

        fun isOverlapping(start: Int, end: Int): Boolean {
            return occupied.any { !(end <= it.first || start >= it.last + 1) }
        }

        fun applyLinkSpan(
            start: Int,
            end: Int,
            colorHex: String,
            entity: DetectedActionEntity
        ) {
            if (start < 0 || end > rawText.length || start >= end || isOverlapping(start, end)) return
            occupied.add(start until end)
            if (collectedActions.none { it.type == entity.type && it.value == entity.value }) {
                collectedActions.add(entity)
            }
            val linkColor = Color.parseColor(colorHex)
            spannable.setSpan(
                object : ClickableSpan() {
                    override fun onClick(widget: View) {
                        openDetectedEntity(entity)
                    }

                    override fun updateDrawState(ds: TextPaint) {
                        super.updateDrawState(ds)
                        ds.color = linkColor
                        ds.isUnderlineText = true
                        ds.isFakeBoldText = true
                    }
                },
                start,
                end,
                Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
            )
        }

        // 1. 웹주소 (https://..., http://..., www....)
        val urlRegex = Regex("""(https?://[^\s<>()\[\]"'가-힣]+|www\.[A-Za-z0-9.-]+\.[A-Za-z]{2,}[^\s<>()\[\]"'가-힣]*)""")
        for (m in urlRegex.findAll(rawText)) {
            val rawUrl = m.value.trimEnd('.', ',', ')', ']', ';', ':')
            val fullUrl = if (rawUrl.startsWith("http://") || rawUrl.startsWith("https://")) rawUrl else "https://$rawUrl"
            applyLinkSpan(
                m.range.first,
                m.range.first + rawUrl.length,
                "#38BDF8",
                DetectedActionEntity(ActionEntityType.URL, fullUrl, rawUrl.take(28))
            )
        }

        // 2. 이메일 주소 -> 지메일 작성
        val emailRegex = Regex("""[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}""")
        for (m in emailRegex.findAll(rawText)) {
            val email = m.value.trim()
            applyLinkSpan(
                m.range.first,
                m.range.last + 1,
                "#C4B5FD",
                DetectedActionEntity(ActionEntityType.EMAIL, email, email)
            )
        }

        // 3. 전화번호 (휴대폰 / 지역번호 / 대표번호) -> 전화 걸기
        val phoneRegex = Regex("""(?<!\d)(01[016789][-.\s]?\d{3,4}[-.\s]?\d{4}|02[-.\s]?\d{3,4}[-.\s]?\d{4}|0[3-9][0-9][-.\s]?\d{3,4}[-.\s]?\d{4}|1[568][0-9]{2}[-.\s]?\d{4})(?!\d)""")
        for (m in phoneRegex.findAll(rawText)) {
            val displayPhone = m.value.trim()
            val digits = displayPhone.replace(Regex("[^0-9]"), "")
            if (digits.length in 8..11) {
                applyLinkSpan(
                    m.range.first,
                    m.range.last + 1,
                    "#34D399",
                    DetectedActionEntity(ActionEntityType.PHONE, digits, displayPhone)
                )
            }
        }

        // 4. 한국 도로명 / 지번 주소 -> 구글 지도 열기
        val addressRegex = Regex(
            """(?:서울(?:특별시|시)?|부산(?:광역시|시)?|대구(?:광역시|시)?|인천(?:광역시|시)?|광주(?:광역시|시)?|대전(?:광역시|시)?|울산(?:광역시|시)?|세종(?:특별자치시|시)?|경기(?:도)?|강원(?:특별자치도|도)?|충북|충청북도|충남|충청남도|전북|전북특별자치도|전라북도|전남|전라남도|경북|경상북도|경남|경상남도|제주(?:특별자치도|도)?)\s+[가-힣0-9]+(?:시|군|구)(?:\s+[가-힣0-9]+(?:구|읍|면|동|가|로|길)){1,3}\s*\d+(?:-\d+)?"""
        )
        for (m in addressRegex.findAll(rawText)) {
            val addr = m.value.trim()
            applyLinkSpan(
                m.range.first,
                m.range.last + 1,
                "#FDE047",
                DetectedActionEntity(ActionEntityType.ADDRESS, addr, addr)
            )
        }

        // 5. 일정/날짜 표현 -> 구글 캘린더 일정 등록 (수신/발송/동기화 로그 타임스탬프는 자동 제외)
        val detectedAddress = collectedActions.firstOrNull { it.type == ActionEntityType.ADDRESS }?.value ?: ""
        val calRegex = Regex(
            """(?:(\d{4})\s*[년.\-/]\s*)?(\d{1,2})\s*[월.\-/]\s*(\d{1,2})\s*일?(?:\s*\([월화수목금토일]\))?(?:\s*(오전|오후)?\s*(\d{1,2})\s*(?:시|:)\s*(\d{1,2})?\s*분?)?(?:\s*(?:~|부터|-)\s*(?:(\d{4})\s*[년.\-/]\s*)?(?:(\d{1,2})\s*[월.\-/]\s*)?(\d{1,2})\s*일?(?:\s*\([월화수목금토일]\))?(?:\s*(?:까지))?)?"""
        )
        val nowCal = Calendar.getInstance()
        val currentYear = nowCal.get(Calendar.YEAR)

        for (m in calRegex.findAll(rawText)) {
            val matchedText = m.value.trim()
            // 연도(YYYY)나 '월' 표기가 전혀 없는 단순 '4-9', '1/2' 형태 오탐 차단
            if (matchedText.length < 4) continue
            if (m.groupValues[1].isBlank() && !matchedText.contains("월")) continue
            val lineStart = rawText.lastIndexOf('\n', m.range.first).let { if (it == -1) 0 else it + 1 }
            val linePrefix = rawText.substring(lineStart, m.range.first).trim()
            val afterIdx = m.range.last + 1
            val trailingText = if (afterIdx < rawText.length) rawText.substring(afterIdx, minOf(rawText.length, afterIdx + 4)) else ""
            // 단순 로그 타임스탬프(수신 일시 / 발송 일시 / 동기화 일시 / 등록 일시) 또는 초(:SS)가 붙은 로그 시각 제외
            if (Regex("""(수신\s*일시|발송\s*일시|동기화\s*일시|등록\s*일시|생성\s*일시|작성\s*일시)""").containsMatchIn(linePrefix)) {
                continue
            }
            if (trailingText.startsWith(":")) continue

            val sYear = m.groupValues[1].toIntOrNull() ?: currentYear
            val sMonth = m.groupValues[2].toIntOrNull() ?: continue
            val sDay = m.groupValues[3].toIntOrNull() ?: continue
            if (sMonth !in 1..12 || sDay !in 1..31) continue

            val amPm = m.groupValues[4]
            val rawHour = m.groupValues[5].toIntOrNull()
            val rawMin = m.groupValues[6].toIntOrNull() ?: 0
            val eYear = m.groupValues[7].toIntOrNull() ?: sYear
            val eMonth = m.groupValues[8].toIntOrNull() ?: sMonth
            val eDay = m.groupValues[9].toIntOrNull()

            val hasTime = rawHour != null
            val startCal = Calendar.getInstance().apply {
                set(Calendar.YEAR, sYear)
                set(Calendar.MONTH, sMonth - 1)
                set(Calendar.DAY_OF_MONTH, sDay)
                if (hasTime) {
                    var h = rawHour!!
                    if (amPm == "오후" && h in 1..11) h += 12
                    if (amPm == "오전" && h == 12) h = 0
                    set(Calendar.HOUR_OF_DAY, h.coerceIn(0, 23))
                    set(Calendar.MINUTE, rawMin.coerceIn(0, 59))
                    set(Calendar.SECOND, 0)
                    set(Calendar.MILLISECOND, 0)
                } else {
                    set(Calendar.HOUR_OF_DAY, 9)
                    set(Calendar.MINUTE, 0)
                    set(Calendar.SECOND, 0)
                    set(Calendar.MILLISECOND, 0)
                }
            }

            val endCal = (startCal.clone() as Calendar).apply {
                if (eDay != null && eDay in 1..31) {
                    set(Calendar.YEAR, eYear)
                    set(Calendar.MONTH, (eMonth - 1).coerceIn(0, 11))
                    set(Calendar.DAY_OF_MONTH, eDay)
                    if (!hasTime) {
                        // 종일 일정 종료일은 exclusive이므로 +1일
                        add(Calendar.DAY_OF_MONTH, 1)
                    } else {
                        add(Calendar.HOUR_OF_DAY, 1)
                    }
                } else if (hasTime) {
                    add(Calendar.HOUR_OF_DAY, 1)
                } else {
                    add(Calendar.DAY_OF_MONTH, 1)
                }
            }

            // 같은 줄의 콜론(:) 앞 라벨에서 일정 제목 추출 (예: "• 워크샵 일정:" -> "워크샵 일정")
            val lineLabel = linePrefix
                .replace(Regex("""^[•\-\*✅🗣️\s]+"""), "")
                .replace(Regex("""[:：]\s*$"""), "")
                .trim()
            val eventTitle = when {
                lineLabel.length in 2..24 -> lineLabel
                lastExecutedCommand.isNotBlank() -> lastExecutedCommand.take(24)
                else -> "시트봇 일정"
            }

            applyLinkSpan(
                m.range.first,
                m.range.last + 1,
                "#FB923C",
                DetectedActionEntity(
                    type = ActionEntityType.CALENDAR,
                    value = matchedText,
                    displayLabel = matchedText,
                    eventTitle = eventTitle,
                    eventLocation = detectedAddress,
                    startMillis = startCal.timeInMillis,
                    endMillis = endCal.timeInMillis,
                    allDay = !hasTime
                )
            )
        }

        return spannable
    }

    /**
     * 감지된 항목(주소/전화/이메일/URL/일정)을 클릭했을 때 해당 앱(구글지도/전화/Gmail/브라우저/구글캘린더)으로 즉시 연결
     */
    private fun openDetectedEntity(entity: DetectedActionEntity) {
        try {
            when (entity.type) {
                ActionEntityType.ADDRESS -> {
                    val encoded = Uri.encode(entity.value)
                    val gmapsIntent = Intent(Intent.ACTION_VIEW, Uri.parse("geo:0,0?q=$encoded")).apply {
                        setPackage("com.google.android.apps.maps")
                    }
                    if (gmapsIntent.resolveActivity(activity.packageManager) != null) {
                        activity.startActivity(gmapsIntent)
                    } else {
                        val webMapsIntent = Intent(
                            Intent.ACTION_VIEW,
                            Uri.parse("https://www.google.com/maps/search/?api=1&query=$encoded")
                        )
                        activity.startActivity(webMapsIntent)
                    }
                }
                ActionEntityType.PHONE -> {
                    val dialIntent = Intent(Intent.ACTION_DIAL, Uri.parse("tel:${entity.value}"))
                    activity.startActivity(dialIntent)
                }
                ActionEntityType.EMAIL -> {
                    val gmailIntent = Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:${entity.value}")).apply {
                        setPackage("com.google.android.gm")
                    }
                    if (gmailIntent.resolveActivity(activity.packageManager) != null) {
                        activity.startActivity(gmailIntent)
                    } else {
                        val mailIntent = Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:${entity.value}"))
                        activity.startActivity(Intent.createChooser(mailIntent, "이메일 작성 앱 선택"))
                    }
                }
                ActionEntityType.URL -> {
                    val webIntent = Intent(Intent.ACTION_VIEW, Uri.parse(entity.value))
                    activity.startActivity(webIntent)
                }
                ActionEntityType.CALENDAR -> {
                    val title = entity.eventTitle.ifBlank { "시트봇 일정" }
                    val desc = lastAiExplanation.take(500)
                    val gcalIntent = Intent(Intent.ACTION_INSERT).apply {
                        data = CalendarContract.Events.CONTENT_URI
                        putExtra(CalendarContract.Events.TITLE, title)
                        if (entity.eventLocation.isNotBlank()) {
                            putExtra(CalendarContract.Events.EVENT_LOCATION, entity.eventLocation)
                        }
                        if (desc.isNotBlank()) {
                            putExtra(CalendarContract.Events.DESCRIPTION, desc)
                        }
                        if (entity.startMillis > 0L) {
                            putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, entity.startMillis)
                        }
                        if (entity.endMillis > 0L) {
                            putExtra(CalendarContract.EXTRA_EVENT_END_TIME, entity.endMillis)
                        }
                        putExtra(CalendarContract.EXTRA_EVENT_ALL_DAY, entity.allDay)
                        setPackage("com.google.android.calendar")
                    }

                    if (gcalIntent.resolveActivity(activity.packageManager) != null) {
                        activity.startActivity(gcalIntent)
                    } else {
                        val fallbackCalIntent = Intent(gcalIntent).apply { setPackage(null) }
                        if (fallbackCalIntent.resolveActivity(activity.packageManager) != null) {
                            activity.startActivity(fallbackCalIntent)
                        } else {
                            // 웹 구글 캘린더 폴백
                            val fmt = if (entity.allDay) {
                                SimpleDateFormat("yyyyMMdd", Locale.US)
                            } else {
                                SimpleDateFormat("yyyyMMdd'T'HHmmss'Z'", Locale.US).apply {
                                    timeZone = TimeZone.getTimeZone("UTC")
                                }
                            }
                            val datesParam = if (entity.startMillis > 0L && entity.endMillis > 0L) {
                                "&dates=${fmt.format(entity.startMillis)}/${fmt.format(entity.endMillis)}"
                            } else {
                                ""
                            }
                            val webUrl = "https://calendar.google.com/calendar/render?action=TEMPLATE" +
                                "&text=${Uri.encode(title)}" +
                                datesParam +
                                (if (entity.eventLocation.isNotBlank()) "&location=${Uri.encode(entity.eventLocation)}" else "") +
                                (if (desc.isNotBlank()) "&details=${Uri.encode(desc)}" else "")
                            activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(webUrl)))
                        }
                    }
                }
            }
        } catch (e: Exception) {
            Toast.makeText(activity, "연결할 수 있는 앱을 찾지 못했습니다: ${e.message}", Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * 응답 결과 박스 하단에:
     * 1) 감지된 주소/전화/이메일/웹링크 원터치 액션 칩 바
     * 2) '🔄 결과 내 재검색 ON/OFF' 토글 바
     * 를 동적으로 렌더링합니다.
     */
    private fun renderResultInteractiveToolbar(
        detectedActions: List<DetectedActionEntity>,
        hasRows: Boolean
    ) {
        val parent = binding.layoutAiCommandResult as? LinearLayout ?: return
        val existing = parent.findViewWithTag<View>("layoutAiResultInteractiveToolbar")
        if (existing != null) {
            parent.removeView(existing)
        }

        val dp = activity.resources.displayMetrics.density
        val toolbar = LinearLayout(activity).apply {
            tag = "layoutAiResultInteractiveToolbar"
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = (10 * dp).toInt()
            }
        }

        // 1) 감지된 원터치 액션 칩 (구글지도 / 전화 / 지메일 / 웹링크)
        if (detectedActions.isNotEmpty()) {
            val hsv = HorizontalScrollView(activity).apply {
                isHorizontalScrollBarEnabled = false
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    bottomMargin = (8 * dp).toInt()
                }
            }
            val row = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
            }
            detectedActions.take(6).forEach { entity ->
                val (prefix, bgHex, borderHex, textHex) = when (entity.type) {
                    ActionEntityType.ADDRESS -> listOf("📍 지도", "#2A2411", "#FDE047", "#FEF08A")
                    ActionEntityType.PHONE -> listOf("📞 전화", "#0F2922", "#34D399", "#A7F3D0")
                    ActionEntityType.EMAIL -> listOf("✉️ Gmail", "#221A38", "#A78BFA", "#DDD6FE")
                    ActionEntityType.URL -> listOf("🌐 열기", "#0F2537", "#38BDF8", "#BAE6FD")
                    ActionEntityType.CALENDAR -> listOf("📅 캘린더", "#2E1A0B", "#FB923C", "#FED7AA")
                }
                val shortLabel = if (entity.displayLabel.length > 18) {
                    entity.displayLabel.take(18) + "…"
                } else {
                    entity.displayLabel
                }
                val chip = TextView(activity).apply {
                    text = "$prefix · $shortLabel"
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                    setTextColor(Color.parseColor(textHex))
                    setTypeface(null, Typeface.BOLD)
                    setPadding((10 * dp).toInt(), (6 * dp).toInt(), (10 * dp).toInt(), (6 * dp).toInt())
                    background = GradientDrawable().apply {
                        setColor(Color.parseColor(bgHex))
                        setStroke((1 * dp).toInt(), Color.parseColor(borderHex))
                        cornerRadius = 16 * dp
                    }
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply {
                        marginEnd = (6 * dp).toInt()
                    }
                    setOnClickListener { openDetectedEntity(entity) }
                }
                row.addView(chip)
            }
            hsv.addView(row)
            toolbar.addView(hsv)
        }

        // 2) 결과 내 추가 검색(이어 묻기) 토글 바
        if (hasRows || lastAiExplanation.isNotBlank()) {
            val toggleRow = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
            }
            val toggleChip = TextView(activity).apply {
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                setTypeface(null, Typeface.BOLD)
                setPadding((12 * dp).toInt(), (6 * dp).toInt(), (12 * dp).toInt(), (6 * dp).toInt())
                fun refreshStyle() {
                    text = if (isFollowUpSearchEnabled) {
                        "🔄 결과 내 추가 검색 ON (위 입력창에서 이어 묻기)"
                    } else {
                        "🔄 결과 내 추가 검색 OFF (누르면 현재 결과 내에서 재검색)"
                    }
                    setTextColor(Color.parseColor(if (isFollowUpSearchEnabled) "#E0F2FE" else "#94A3B8"))
                    background = GradientDrawable().apply {
                        setColor(Color.parseColor(if (isFollowUpSearchEnabled) "#0369A1" else "#1E293B"))
                        setStroke((1 * dp).toInt(), Color.parseColor(if (isFollowUpSearchEnabled) "#38BDF8" else "#475569"))
                        cornerRadius = 16 * dp
                    }
                }
                refreshStyle()
                setOnClickListener {
                    isFollowUpSearchEnabled = !isFollowUpSearchEnabled
                    refreshStyle()
                    if (isFollowUpSearchEnabled) {
                        binding.etAiCommand.hint = "현재 검색 결과 내에서 추가로 물어보세요..."
                        binding.etAiCommand.requestFocus()
                    } else {
                        binding.etAiCommand.hint = "무엇을 찾아드릴까요? (말로 입력 또는 타이핑)"
                    }
                }
            }
            toggleRow.addView(toggleChip)
            toolbar.addView(toggleRow)
        }

        parent.addView(toolbar)
    }

    private fun extractFallbackKeywords(rawQuery: String): List<String> {
        val stopWords = setOf(
            "파투", "파일투시트", "시트", "프로젝트", "대장", "장부", "내역", "목록", "리스트",
            "찾아줘", "보여줘", "알려줘", "검색해줘", "검색", "조회해줘", "조회", "확인해줘", "확인",
            "전체", "모두", "다", "관련", "최근", "최신", "오늘", "어제", "이번달", "이번", "달"
        )
        return rawQuery
            .replace(Regex("(찾아줘|보여줘|알려줘|검색해줘|조회해줘|확인해줘|에서|관련|내역|목록|시트|파투)"), " ")
            .split(Regex("[\\s,·/()]+"))
            .map { it.trim().replace(Regex("(은|는|이|가|을|를|의|에|로|으로|랑|하고)$"), "") }
            .filter { it.length >= 2 && it !in stopWords }
            .distinct()
    }

    /**
     * 검색 키워드를 노란색/하늘색으로 하이라이트 처리한 SpannableString 생성
     */
    private fun highlightKeywords(text: String, keywords: List<String>): CharSequence {
        if (text.isBlank() || keywords.isEmpty()) return text
        val spannable = SpannableString(text)
        val lowerText = text.lowercase()
        for (kw in keywords) {
            val cleanKw = kw.trim().lowercase()
            if (cleanKw.length < 2) continue
            var startIdx = lowerText.indexOf(cleanKw)
            while (startIdx >= 0) {
                val endIdx = (startIdx + cleanKw.length).coerceAtMost(text.length)
                spannable.setSpan(
                    ForegroundColorSpan(Color.parseColor("#A16207")),
                    startIdx,
                    endIdx,
                    Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
                )
                spannable.setSpan(
                    BackgroundColorSpan(Color.parseColor("#422006")),
                    startIdx,
                    endIdx,
                    Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
                )
                spannable.setSpan(
                    StyleSpan(Typeface.BOLD),
                    startIdx,
                    endIdx,
                    Spanned.SPAN_EXCLUSIVE_EXCLUSIVE
                )
                startIdx = lowerText.indexOf(cleanKw, endIdx)
            }
        }
        return spannable
    }

    /**
     * 📁 구글 드라이브 및 내 PC 동기화 폴더 파일 전송 카드 리스트 렌더링 (v2.4.71)
     */
    private fun renderDriveFileCards(
        files: List<cloud.sheetbot.agent.user.DriveFileItem>,
        primaryFile: cloud.sheetbot.agent.user.DriveFileItem?
    ) {
        val container = binding.root.findViewWithTag<LinearLayout>("layoutAiSearchResultsContainer") ?: return
        container.removeAllViews()

        val allFiles = when {
            files.isNotEmpty() -> files
            primaryFile != null -> listOf(primaryFile)
            else -> emptyList()
        }

        if (allFiles.isEmpty()) {
            container.visibility = View.GONE
            return
        }
        container.visibility = View.VISIBLE

        // 1. 상단 구분선
        val divider = View(activity).apply {
            setBackgroundColor(Color.parseColor("#FFFFFF"))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpToPx(1)
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }
        container.addView(divider)

        // 2. 헤더 바 (총 파일 수 + 닫기)
        val headerRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }

        val tvHeaderTitle = TextView(activity).apply {
            text = "📁 구글 드라이브 / PC 동기화 파일 (${allFiles.size}건)"
            setTextColor(Color.parseColor("#0284C7"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
            typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        headerRow.addView(tvHeaderTitle)

        val btnClear = TextView(activity).apply {
            text = "✕ 닫기"
            setTextColor(Color.parseColor("#475569"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setPadding(dpToPx(6), dpToPx(2), dpToPx(6), dpToPx(2))
            setBackgroundResource(android.R.drawable.list_selector_background)
            setOnClickListener {
                container.removeAllViews()
                container.visibility = View.GONE
            }
        }
        headerRow.addView(btnClear)
        container.addView(headerRow)

        // 3. 파일 카드 렌더링
        for (file in allFiles) {
            val cardView = LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    bottomMargin = dpToPx(10)
                }
                setPadding(dpToPx(12), dpToPx(12), dpToPx(12), dpToPx(12))

                background = GradientDrawable().apply {
                    setColor(Color.parseColor("#FFFFFF"))
                    cornerRadius = dpToPx(10).toFloat()
                    setStroke(dpToPx(1), Color.parseColor("#CBD5E1"))
                }
            }

            // 파일 정보 상단 행 (아이콘 뱃지 + 파일명)
            val titleRow = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                )
            }

            val (badgeText, badgeColor) = when (file.iconType) {
                "pdf" -> "PDF" to Color.parseColor("#EF4444")
                "sheet" -> "시트" to Color.parseColor("#10B981")
                "doc" -> "문서" to Color.parseColor("#3B82F6")
                "image" -> "사진" to Color.parseColor("#8B5CF6")
                else -> "파일" to Color.parseColor("#64748B")
            }

            val badgeView = TextView(activity).apply {
                text = badgeText
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
                typeface = Typeface.DEFAULT_BOLD
                setPadding(dpToPx(6), dpToPx(2), dpToPx(6), dpToPx(2))
                background = GradientDrawable().apply {
                    setColor(badgeColor)
                    cornerRadius = dpToPx(4).toFloat()
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    rightMargin = dpToPx(8)
                }
            }
            titleRow.addView(badgeView)

            val tvFileName = TextView(activity).apply {
                text = file.name
                setTextColor(Color.parseColor("#0F172A"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                typeface = Typeface.DEFAULT_BOLD
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            titleRow.addView(tvFileName)
            cardView.addView(titleRow)

            // 파일 부가 정보 (크기, 수정일)
            val metaParts = mutableListOf<String>()
            if (file.sizeFormatted.isNotBlank()) metaParts.add("용량: ${file.sizeFormatted}")
            if (file.modifiedTime.isNotBlank()) metaParts.add("수정: ${file.modifiedTime}")
            val metaText = if (metaParts.isNotEmpty()) metaParts.joinToString(" · ") else "구글 드라이브 동기화 파일"

            val tvMeta = TextView(activity).apply {
                text = metaText
                setTextColor(Color.parseColor("#475569"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                setPadding(0, dpToPx(4), 0, dpToPx(6))
            }
            cardView.addView(tvMeta)

            // AI 요약이 있을 경우 표시
            if (!file.summary.isNullOrBlank()) {
                val tvSummary = TextView(activity).apply {
                    text = file.summary
                    setTextColor(Color.parseColor("#A16207"))
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                    setPadding(dpToPx(8), dpToPx(6), dpToPx(8), dpToPx(6))
                    background = GradientDrawable().apply {
                        setColor(Color.parseColor("#422006"))
                        cornerRadius = dpToPx(6).toFloat()
                        setStroke(dpToPx(1), Color.parseColor("#CA8A04"))
                    }
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply {
                        bottomMargin = dpToPx(8)
                    }
                }
                cardView.addView(tvSummary)
            }

            // 액션 버튼 바
            val actionRow = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                )
            }

            val btnDownload = Button(activity).apply {
                text = "📱 폰으로 받기"
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                typeface = Typeface.DEFAULT_BOLD
                setPadding(dpToPx(8), 0, dpToPx(8), 0)
                background = GradientDrawable().apply {
                    setColor(Color.parseColor("#2563EB"))
                    cornerRadius = dpToPx(6).toFloat()
                }
                layoutParams = LinearLayout.LayoutParams(0, dpToPx(36), 1f).apply {
                    rightMargin = dpToPx(6)
                }
                setOnClickListener {
                    val dlUrl = file.webContentLink.ifBlank { file.webViewLink }
                    downloadFileToPhone(file.name, dlUrl)
                }
            }
            actionRow.addView(btnDownload)

            val btnOpen = Button(activity).apply {
                text = "🔍 바로 열기"
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                typeface = Typeface.DEFAULT_BOLD
                setPadding(dpToPx(8), 0, dpToPx(8), 0)
                background = GradientDrawable().apply {
                    setColor(Color.parseColor("#059669"))
                    cornerRadius = dpToPx(6).toFloat()
                }
                layoutParams = LinearLayout.LayoutParams(0, dpToPx(36), 1f).apply {
                    rightMargin = dpToPx(6)
                }
                setOnClickListener {
                    openFileInViewer(file.name, file.webViewLink)
                }
            }
            actionRow.addView(btnOpen)

            val btnCopy = Button(activity).apply {
                text = "🔗 링크"
                setTextColor(Color.parseColor("#334155"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                setPadding(dpToPx(6), 0, dpToPx(6), 0)
                background = GradientDrawable().apply {
                    setColor(Color.parseColor("#E2E8F0"))
                    cornerRadius = dpToPx(6).toFloat()
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    dpToPx(36)
                )
                setOnClickListener {
                    val linkToCopy = file.webViewLink.ifBlank { file.webContentLink }
                    val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    clipboard?.setPrimaryClip(ClipData.newPlainText("Drive Link", linkToCopy))
                    Toast.makeText(activity, "📋 파일 링크가 복사되었습니다.", Toast.LENGTH_SHORT).show()
                }
            }
            actionRow.addView(btnCopy)

            cardView.addView(actionRow)
            container.addView(cardView)
        }
    }

    /**
     * 스마트폰 Android DownloadManager를 통한 백그라운드 다운로드
     */
    private fun downloadFileToPhone(name: String, downloadUrl: String) {
        if (downloadUrl.isBlank()) {
            Toast.makeText(activity, "⚠️ 다운로드 링크가 유효하지 않습니다.", Toast.LENGTH_SHORT).show()
            return
        }
        try {
            val request = android.app.DownloadManager.Request(Uri.parse(downloadUrl)).apply {
                setTitle(name)
                setDescription("시트봇 드라이브 전송 파일")
                setNotificationVisibility(android.app.DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                setDestinationInExternalPublicDir(android.os.Environment.DIRECTORY_DOWNLOADS, "SheetBot/$name")
                setAllowedOverMetered(true)
                setAllowedOverRoaming(true)
            }
            val dm = activity.getSystemService(Context.DOWNLOAD_SERVICE) as? android.app.DownloadManager
            dm?.enqueue(request)
            Toast.makeText(activity, "📥 [$name] 스마트폰 다운로드를 시작했습니다. (상단 알림창 확인)", Toast.LENGTH_LONG).show()
        } catch (e: Exception) {
            try {
                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(downloadUrl))
                activity.startActivity(intent)
            } catch (e2: Exception) {
                Toast.makeText(activity, "다운로드 실패: ${e.message}", Toast.LENGTH_SHORT).show()
            }
        }
    }

    /**
     * 구글 드라이브 앱 또는 웹 브라우저를 통한 즉시 열람
     */
    private fun openFileInViewer(name: String, webViewLink: String) {
        val targetUrl = webViewLink.ifBlank { "https://drive.google.com" }
        try {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(targetUrl))
            activity.startActivity(intent)
        } catch (e: Exception) {
            Toast.makeText(activity, "파일 열기 실패: ${e.message}", Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * ✉️ 구글 드라이브 파일 이메일 전송 (방식 A: 시트봇 자동 발송 vs 방식 B: 스마트폰 메일 앱 발송) 선택 카드 렌더링
     */
    private fun renderEmailDispatchCard(dispatch: cloud.sheetbot.agent.user.EmailDispatchInfo) {
        val container = binding.root.findViewWithTag<LinearLayout>("layoutAiSearchResultsContainer") ?: return
        container.removeAllViews()
        container.visibility = View.VISIBLE

        // 1. 상단 구분선
        val divider = View(activity).apply {
            setBackgroundColor(Color.parseColor("#FFFFFF"))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpToPx(1)
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }
        container.addView(divider)

        // 2. 헤더 바
        val headerRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }

        val tvHeaderTitle = TextView(activity).apply {
            text = "✉️ 파일 이메일 전송 선택 (방식 A / B)"
            setTextColor(Color.parseColor("#0284C7"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        headerRow.addView(tvHeaderTitle)

        val btnClear = TextView(activity).apply {
            text = "✕ 닫기"
            setTextColor(Color.parseColor("#475569"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setPadding(dpToPx(6), dpToPx(2), dpToPx(6), dpToPx(2))
            setBackgroundResource(android.R.drawable.list_selector_background)
            setOnClickListener {
                container.removeAllViews()
                container.visibility = View.GONE
            }
        }
        headerRow.addView(btnClear)
        container.addView(headerRow)

        // 3. 메인 안내 카드
        val cardView = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(10)
            }
            setPadding(dpToPx(14), dpToPx(14), dpToPx(14), dpToPx(14))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#F1F5F9"))
                cornerRadius = dpToPx(12).toFloat()
                setStroke(dpToPx(1), Color.parseColor("#2563EB"))
            }
        }

        // 수신자 정보
        val tvRecipient = TextView(activity).apply {
            text = "📨 수신 대상: ${dispatch.recipientEmail}"
            setTextColor(Color.parseColor("#0284C7"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            typeface = Typeface.DEFAULT_BOLD
            setPadding(0, 0, 0, dpToPx(4))
        }
        cardView.addView(tvRecipient)

        // 첨부 파일 정보
        val tvFileInfo = TextView(activity).apply {
            val sizeStr = if (dispatch.fileSizeFormatted.isNotBlank()) " (${dispatch.fileSizeFormatted})" else ""
            text = "📁 첨부 파일: ${dispatch.fileName}$sizeStr"
            setTextColor(Color.parseColor("#0F172A"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setPadding(0, 0, 0, dpToPx(4))
        }
        cardView.addView(tvFileInfo)

        // 메일 제목
        val tvSubject = TextView(activity).apply {
            text = "📝 메일 제목: ${dispatch.subject}"
            setTextColor(Color.parseColor("#475569"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            setPadding(0, 0, 0, dpToPx(12))
        }
        cardView.addView(tvSubject)

        // 안내문
        val tvGuide = TextView(activity).apply {
            text = "원하시는 발송 방식을 선택해 주세요:"
            setTextColor(Color.parseColor("#A16207"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            setPadding(0, 0, 0, dpToPx(8))
        }
        cardView.addView(tvGuide)

        // 방식 A 버튼: 시트봇으로 즉시 자동 발송
        val btnMethodA = Button(activity).apply {
            text = "⚡ 방식 A: 시트봇으로 즉시 자동 발송"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#2563EB"))
                cornerRadius = dpToPx(8).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpToPx(42)
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }

        // 상태 메시지 뷰 (발송 결과 등)
        val tvStatus = TextView(activity).apply {
            visibility = View.GONE
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            setPadding(dpToPx(8), dpToPx(6), dpToPx(8), dpToPx(6))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }

        btnMethodA.setOnClickListener {
            btnMethodA.isEnabled = false
            btnMethodA.text = "⏳ 시트봇에서 이메일 발송 중..."
            tvStatus.visibility = View.VISIBLE
            tvStatus.text = "서버에서 [${dispatch.recipientEmail}] 앞으로 발송 요청을 처리하고 있습니다..."
            tvStatus.setTextColor(Color.parseColor("#0284C7"))

            val userEmail = prefs.userEmail ?: ""
            scope.launch {
                val sendRes = ApiClient.sendDirectEmail(
                    userEmail = userEmail,
                    recipientEmail = dispatch.recipientEmail,
                    fileId = dispatch.fileId,
                    fileName = dispatch.fileName,
                    mimeType = dispatch.mimeType,
                    fileSizeFormatted = dispatch.fileSizeFormatted,
                    subject = dispatch.subject,
                    body = dispatch.body,
                    webViewLink = dispatch.webViewLink,
                    webContentLink = dispatch.webContentLink
                )
                withContext(Dispatchers.Main) {
                    if (sendRes.success) {
                        btnMethodA.text = "✅ 시트봇 발송 완료"
                        btnMethodA.background = GradientDrawable().apply {
                            setColor(Color.parseColor("#059669"))
                            cornerRadius = dpToPx(8).toFloat()
                        }
                        tvStatus.text = sendRes.message ?: "이메일이 성공적으로 발송되었습니다."
                        tvStatus.setTextColor(Color.parseColor("#059669"))
                        Toast.makeText(activity, "✅ ${dispatch.recipientEmail} 메일 발송 완료!", Toast.LENGTH_SHORT).show()
                        addLogItem("이메일 발송 완료", "${dispatch.fileName} -> ${dispatch.recipientEmail}", true)
                    } else {
                        btnMethodA.isEnabled = true
                        btnMethodA.text = "⚡ 방식 A: 시트봇으로 즉시 자동 발송 (재시도)"
                        tvStatus.text = sendRes.error ?: "발송에 실패했습니다."
                        tvStatus.setTextColor(Color.parseColor("#F87171"))
                        if (sendRes.requireLocalApp) {
                            Toast.makeText(activity, "서버 직접 발송 불가. 방식 B(스마트폰 메일 앱)를 이용해 주세요.", Toast.LENGTH_LONG).show()
                        } else {
                            Toast.makeText(activity, "발송 실패: ${sendRes.error}", Toast.LENGTH_SHORT).show()
                        }
                    }
                }
            }
        }
        cardView.addView(btnMethodA)

        // 방식 B 버튼: 내 스마트폰 메일 앱에서 확인 후 발송 (원본 파일 직접 첨부)
        val btnMethodB = Button(activity).apply {
            text = "📱 방식 B: 내 메일 앱에서 확인 후 발송 (📎원본첨부)"
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#059669"))
                cornerRadius = dpToPx(8).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpToPx(42)
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }
        btnMethodB.setOnClickListener {
            sendViaLocalMailApp(dispatch, btnMethodB, tvStatus)
        }
        cardView.addView(btnMethodB)
        cardView.addView(tvStatus)

        // 보조 버튼들 (미리보기 / 링크 복사)
        val subActionRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        val btnOpenWeb = Button(activity).apply {
            text = "🔍 파일 미리보기"
            setTextColor(Color.parseColor("#334155"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#E2E8F0"))
                cornerRadius = dpToPx(6).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(0, dpToPx(34), 1f).apply {
                rightMargin = dpToPx(6)
            }
            setOnClickListener {
                openFileInViewer(dispatch.fileName, dispatch.webViewLink)
            }
        }
        subActionRow.addView(btnOpenWeb)

        val btnCopyLink = Button(activity).apply {
            text = "🔗 파일 링크 복사"
            setTextColor(Color.parseColor("#334155"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#E2E8F0"))
                cornerRadius = dpToPx(6).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(0, dpToPx(34), 1f)
            setOnClickListener {
                val linkToCopy = dispatch.webViewLink.ifBlank { dispatch.webContentLink }
                val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                clipboard?.setPrimaryClip(ClipData.newPlainText("Drive Link", linkToCopy))
                Toast.makeText(activity, "📋 파일 링크가 복사되었습니다.", Toast.LENGTH_SHORT).show()
            }
        }
        subActionRow.addView(btnCopyLink)

        cardView.addView(subActionRow)
        container.addView(cardView)
    }

    /**
     * 💛 카카오톡 답장 초안 확인·수정 및 발송 방식(방식 A: 스마트폰 카톡 즉시 답장 / 방식 B: 호스트 PC 카톡 무포커스 브릿지) 선택 카드 렌더링
     */
    private fun renderKakaoDispatchCard(dispatch: cloud.sheetbot.agent.user.KakaoDispatchInfo) {
        val container = binding.root.findViewWithTag<LinearLayout>("layoutAiSearchResultsContainer") ?: return
        container.removeAllViews()
        container.visibility = View.VISIBLE

        val activeNotiSession = cloud.sheetbot.agent.user.KakaoReplySessionCache.findSession(
            dispatch.chatRoomName,
            dispatch.recipientName
        )
        val hasDirectRemoteInput = activeNotiSession != null && activeNotiSession.canDirectReply

        // 1. 상단 구분선
        val divider = View(activity).apply {
            setBackgroundColor(Color.parseColor("#FFFFFF"))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpToPx(1)
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }
        container.addView(divider)

        // 2. 헤더 바
        val headerRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }

        val tvHeaderTitle = TextView(activity).apply {
            text = "💛 카카오톡 AI 맞춤 답장 발송"
            setTextColor(Color.parseColor("#A16207"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        headerRow.addView(tvHeaderTitle)

        val btnClear = TextView(activity).apply {
            text = "✕ 닫기"
            setTextColor(Color.parseColor("#475569"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setPadding(dpToPx(6), dpToPx(2), dpToPx(6), dpToPx(2))
            setBackgroundResource(android.R.drawable.list_selector_background)
            setOnClickListener {
                container.removeAllViews()
                container.visibility = View.GONE
            }
        }
        headerRow.addView(btnClear)
        container.addView(headerRow)

        // 3. 메인 카드 컨테이너
        val cardView = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(10)
            }
            setPadding(dpToPx(14), dpToPx(14), dpToPx(14), dpToPx(14))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#F1F5F9"))
                cornerRadius = dpToPx(12).toFloat()
                setStroke(dpToPx(1), Color.parseColor("#CA8A04"))
            }
        }

        // 수신 대상 및 상단바 알림 세션 상태 배지
        val tvRoomInfo = TextView(activity).apply {
            val statusTag = if (hasDirectRemoteInput) " (🟢 상단바 0초 직접답장 가능)" else " (🖥️ 과거 대화 · PC브릿지/앱연동)"
            text = "💬 대화방/상대: ${dispatch.chatRoomName}$statusTag"
            setTextColor(Color.parseColor("#A16207"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            typeface = Typeface.DEFAULT_BOLD
            setPadding(0, 0, 0, dpToPx(6))
        }
        cardView.addView(tvRoomInfo)

        // 직전 받은 카톡 메시지가 있는 경우 표시
        if (dispatch.lastInboundMessage.isNotBlank()) {
            val tvInbound = TextView(activity).apply {
                val timeTag = if (dispatch.lastInboundTime.isNotBlank()) " (${formatShortTimestamp(dispatch.lastInboundTime)})" else ""
                text = "📩 최근 받은 카톡$timeTag:\n\"${dispatch.lastInboundMessage}\""
                setTextColor(Color.parseColor("#1E293B"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                setPadding(dpToPx(10), dpToPx(8), dpToPx(10), dpToPx(8))
                background = GradientDrawable().apply {
                    setColor(Color.parseColor("#FFFFFF"))
                    cornerRadius = dpToPx(8).toFloat()
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    bottomMargin = dpToPx(8)
                }
            }
            cardView.addView(tvInbound)
        }

        // 안전 관문(Hold Gate) 주의 배지 표시 (금전·계좌·일정 확정 등)
        for (warn in dispatch.safetyWarnings) {
            val tvWarn = TextView(activity).apply {
                text = warn
                setTextColor(Color.parseColor("#B45309"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                typeface = Typeface.DEFAULT_BOLD
                setPadding(dpToPx(8), dpToPx(5), dpToPx(8), dpToPx(5))
                background = GradientDrawable().apply {
                    setColor(Color.parseColor("#422006"))
                    cornerRadius = dpToPx(6).toFloat()
                    setStroke(dpToPx(1), Color.parseColor("#D97706"))
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    bottomMargin = dpToPx(6)
                }
            }
            cardView.addView(tvWarn)
        }

        // 답장 초안 라벨 + AI 다시 생성 버튼 행
        val draftHeaderRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(4)
            }
        }

        val tvDraftLabel = TextView(activity).apply {
            text = "✏️ 보낼 카톡 답장 내용 (직접 수정 가능):"
            setTextColor(Color.parseColor("#475569"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        draftHeaderRow.addView(tvDraftLabel)

        val etReply = EditText(activity).apply {
            setText(dispatch.suggestedReply)
            hint = "전송할 카카오톡 답장 내용을 입력하세요"
            setHintTextColor(Color.parseColor("#64748B"))
            setTextColor(Color.parseColor("#0F172A"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            minLines = 2
            maxLines = 5
            gravity = Gravity.TOP or Gravity.START
            setPadding(dpToPx(10), dpToPx(8), dpToPx(10), dpToPx(8))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#FFFFFF"))
                cornerRadius = dpToPx(8).toFloat()
                setStroke(dpToPx(1), Color.parseColor("#CBD5E1"))
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(10)
            }
        }

        val btnRegenReply = TextView(activity).apply {
            text = "✨ AI 문구 다듬기"
            setTextColor(Color.parseColor("#0284C7"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            typeface = Typeface.DEFAULT_BOLD
            setPadding(dpToPx(8), dpToPx(3), dpToPx(8), dpToPx(3))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#F1F5F9"))
                cornerRadius = dpToPx(6).toFloat()
                setStroke(dpToPx(1), Color.parseColor("#0284C7"))
            }
            setOnClickListener {
                val curHint = etReply.text.toString().trim()
                val userEmail = prefs.userEmail ?: ""
                val ftsPhone = prefs.ftsPhoneNumber ?: ""
                Toast.makeText(activity, "🤖 AI가 상대방 맞춤 답장 문구를 다듬고 있습니다...", Toast.LENGTH_SHORT).show()
                scope.launch {
                    val res = ApiClient.sendKakaoReplyViaServer(
                        userEmail = userEmail,
                        phoneNumber = ftsPhone,
                        chatRoomName = dispatch.chatRoomName,
                        recipientName = dispatch.recipientName,
                        message = curHint,
                        inboundContext = dispatch.lastInboundMessage,
                        mode = "SUGGEST_REPLY"
                    )
                    withContext(Dispatchers.Main) {
                        if (res.success && !res.suggestedReply.isNullOrBlank()) {
                            etReply.setText(res.suggestedReply)
                            etReply.setSelection(res.suggestedReply.length)
                        }
                    }
                }
            }
        }
        draftHeaderRow.addView(btnRegenReply)
        cardView.addView(draftHeaderRow)
        cardView.addView(etReply)

        val tvStatus = TextView(activity).apply {
            visibility = View.GONE
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            setPadding(dpToPx(8), dpToPx(6), dpToPx(8), dpToPx(6))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }

        // 방식 A 버튼: 내 스마트폰 카톡으로 즉시 답장 (RemoteInput 0초 전송 또는 카톡방 점프)
        val btnMobileSend = Button(activity).apply {
            text = if (hasDirectRemoteInput) {
                "⚡ 방식 A: 내 폰 카톡 알림으로 0초 즉시 답장"
            } else {
                "📱 방식 A: 답장 복사 후 내 폰 카톡방 바로 열기"
            }
            setTextColor(Color.parseColor("#1E1B4B"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#FACC15"))
                cornerRadius = dpToPx(8).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpToPx(42)
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }

        btnMobileSend.setOnClickListener {
            val replyMsg = etReply.text.toString().trim()
            if (replyMsg.isBlank()) {
                Toast.makeText(activity, "보낼 카카오톡 답장 내용을 입력해 주세요.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            val userEmail = prefs.userEmail ?: ""
            val ftsPhone = prefs.ftsPhoneNumber ?: ""
            val latestSession = cloud.sheetbot.agent.user.KakaoReplySessionCache.findSession(
                dispatch.chatRoomName,
                dispatch.recipientName
            )

            if (latestSession != null && latestSession.canDirectReply) {
                val sent = cloud.sheetbot.agent.user.KakaoReplySessionCache.sendDirectReply(
                    activity,
                    latestSession,
                    replyMsg
                )
                if (sent) {
                    btnMobileSend.text = "✅ 스마트폰 카톡 즉시 답장 완료"
                    tvStatus.visibility = View.VISIBLE
                    tvStatus.text = "💛 [${dispatch.chatRoomName}] 대화방으로 카카오톡 답장을 즉시 전송했습니다!"
                    tvStatus.setTextColor(Color.parseColor("#059669"))
                    Toast.makeText(activity, "✅ [${dispatch.chatRoomName}] 카톡 답장 전송 완료!", Toast.LENGTH_SHORT).show()
                    addLogItem("카톡 즉시답장", "${dispatch.chatRoomName}: $replyMsg", true)

                    scope.launch {
                        ApiClient.sendKakaoReplyViaServer(
                            userEmail = userEmail,
                            phoneNumber = ftsPhone,
                            chatRoomName = dispatch.chatRoomName,
                            recipientName = dispatch.recipientName,
                            message = replyMsg,
                            inboundContext = dispatch.lastInboundMessage,
                            mode = "LOG_MOBILE_DIRECT"
                        )
                    }
                    return@setOnClickListener
                }
            }

            // 상단바 알림이 만료된 경우: 해당 카톡방/카톡 메인으로 이동한 뒤 답장 문구를 클립보드에 자동 복사
            cloud.sheetbot.agent.user.KakaoReplySessionCache.launchKakaoTalkOrRoom(
                context = activity,
                session = latestSession,
                targetName = dispatch.chatRoomName,
                taskTitle = dispatch.recipientName
            )
            val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText("카카오톡 답장", replyMsg))
            Toast.makeText(
                activity,
                "📋 답장 문구가 복사되었습니다! 열린 카카오톡 대화창에 붙여넣기(길게 눌러 붙여넣기) 해주세요.",
                Toast.LENGTH_LONG
            ).show()

            scope.launch {
                ApiClient.sendKakaoReplyViaServer(
                    userEmail = userEmail,
                    phoneNumber = ftsPhone,
                    chatRoomName = dispatch.chatRoomName,
                    recipientName = dispatch.recipientName,
                    message = replyMsg,
                    inboundContext = dispatch.lastInboundMessage,
                    mode = "LOG_MOBILE_JUMP"
                )
            }
        }

        val hasAttachedFile = dispatch.attachedFileName.isNotBlank() &&
            (dispatch.attachedFilePath.isNotBlank() || dispatch.attachedFileUrl.isNotBlank())

        if (hasAttachedFile) {
            // 파일 첨부 시 방식 A는 파일이 빠지므로 보조 문구로 명확히 구분
            btnMobileSend.text = "📱 방식 A: 문자만 내 폰으로 즉시 답장 (파일 제외)"
        }

        val attBadge: TextView? = if (hasAttachedFile) {
            TextView(activity).apply {
                val shortDir = dispatch.attachedFileRelDir
                    .replace("\\", "/")
                    .trimEnd('/')
                    .substringAfterLast('/', dispatch.attachedFileRelDir)
                val folderSuffix = if (shortDir.isNotBlank()) " · 📁 $shortDir" else ""
                val reasonSuffix = if (dispatch.attachedFileReason.isNotBlank()) "\n🤖 ${dispatch.attachedFileReason}" else ""
                text = "📎 ${dispatch.attachedFileName}$folderSuffix$reasonSuffix"
                setTextColor(Color.parseColor("#92400E"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                typeface = Typeface.DEFAULT_BOLD
                setLineSpacing(dpToPx(2).toFloat(), 1.0f)
                setPadding(dpToPx(10), dpToPx(8), dpToPx(10), dpToPx(8))
                background = GradientDrawable().apply {
                    setColor(Color.parseColor("#FEF3C7"))
                    cornerRadius = dpToPx(8).toFloat()
                    setStroke(dpToPx(1), Color.parseColor("#F59E0B"))
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    bottomMargin = dpToPx(8)
                }
            }
        } else null

        // 방식 B 버튼: 내 개인/사무실 PC 카카오톡 무포커스 브릿지(sheetbot_pc_kakao_agent.py)로 자동 발송
        val pcDisplayLabel = if (dispatch.pcAgentOnline && dispatch.pcName.isNotBlank()) {
            "내 PC(${dispatch.pcName})"
        } else {
            "내 PC"
        }
        val btnPcBridgeSend = Button(activity).apply {
            text = if (hasAttachedFile) {
                "📎 방식 B: $pcDisplayLabel 카톡으로\n파일 + 메시지 자동 발송"
            } else {
                "🖥️ 방식 B: $pcDisplayLabel 카톡으로 무포커스 자동 발송"
            }
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            typeface = Typeface.DEFAULT_BOLD
            isAllCaps = false
            setLineSpacing(dpToPx(2).toFloat(), 1.0f)
            minHeight = dpToPx(48)
            setPadding(dpToPx(12), dpToPx(10), dpToPx(12), dpToPx(10))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#2563EB"))
                cornerRadius = dpToPx(8).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }

        // 내 PC 카톡 브리지 연결 상태 및 원클릭 설치 가이드/링크 복사 버튼 (시트봇 구글 이메일 회원 + 파투 휴대폰 번호 회원 모두 지원)
        val rawEmailPref = (prefs.userEmail ?: "").trim()
        val rawFtsPhonePref = (prefs.ftsPhoneNumber ?: "").replace(Regex("[^0-9]"), "")
        val userEmailForGuide = when {
            rawEmailPref.isNotBlank() -> rawEmailPref
            rawFtsPhonePref.isNotBlank() -> "${rawFtsPhonePref}@fts.local"
            else -> ""
        }
        val defaultGuideUrl = dispatch.pcBridgeGuideUrl.ifBlank {
            "https://sheetbot.cloud/api/user/messages/kakao/pc-agent?guide=1&email=${Uri.encode(userEmailForGuide)}&phone=${Uri.encode(rawFtsPhonePref)}"
        }
        val btnPcBridgeGuide = TextView(activity).apply {
            val codeTag = if (dispatch.pairingCode.isNotBlank()) " (코드: SB-${dispatch.pairingCode})" else ""
            text = if (dispatch.pcAgentOnline) {
                "🟢 내 PC(${dispatch.pcName.ifBlank { "Windows PC" }}) 브리지 연결됨$codeTag · 설정 보기"
            } else {
                "🔗 내 PC 카톡 원격 연결 안내 및 원클릭 실행파일 받기$codeTag"
            }
            setTextColor(Color.parseColor(if (dispatch.pcAgentOnline) "#059669" else "#2563EB"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            typeface = Typeface.DEFAULT_BOLD
            gravity = Gravity.CENTER
            setLineSpacing(dpToPx(2).toFloat(), 1.0f)
            setPadding(dpToPx(10), dpToPx(10), dpToPx(10), dpToPx(10))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#FFFFFF"))
                cornerRadius = dpToPx(8).toFloat()
                setStroke(dpToPx(1), Color.parseColor(if (dispatch.pcAgentOnline) "#059669" else "#334155"))
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(6)
            }
            setOnClickListener {
                val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                cm?.setPrimaryClip(ClipData.newPlainText("SheetBot PC 카톡 브리지 연결 주소", defaultGuideUrl))
                Toast.makeText(
                    activity,
                    "📋 내 PC 카톡 연결 주소가 복사되었습니다! PC로 보내거나 아래 안내 페이지를 확인하세요.",
                    Toast.LENGTH_LONG
                ).show()
                try {
                    activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(defaultGuideUrl)))
                } catch (_: Exception) {}
            }
        }

        btnPcBridgeSend.setOnClickListener {
            val replyMsg = etReply.text.toString().trim()
            if (replyMsg.isBlank()) {
                Toast.makeText(activity, "보낼 카카오톡 답장 내용을 입력해 주세요.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            btnPcBridgeSend.isEnabled = false
            btnPcBridgeSend.text = "⏳ $pcDisplayLabel 카톡으로 전송 중..."
            tvStatus.visibility = View.VISIBLE
            tvStatus.text = "🖥️ $pcDisplayLabel 카카오톡에서 [${dispatch.chatRoomName}] 방을 열어 무포커스 전송 중입니다..."
            tvStatus.setTextColor(Color.parseColor("#0284C7"))

            val userEmail = prefs.userEmail ?: ""
            val ftsPhone = prefs.ftsPhoneNumber ?: ""

            scope.launch {
                val res = ApiClient.sendKakaoReplyViaServer(
                    userEmail = userEmail,
                    phoneNumber = ftsPhone,
                    chatRoomName = dispatch.chatRoomName,
                    recipientName = dispatch.recipientName,
                    message = replyMsg,
                    inboundContext = dispatch.lastInboundMessage,
                    mode = "PC_BRIDGE",
                    filePath = dispatch.attachedFilePath,
                    fileUrl = dispatch.attachedFileUrl,
                    fileName = dispatch.attachedFileName
                )
                withContext(Dispatchers.Main) {
                    if (res.success) {
                        val sentPcLabel = res.pcName?.takeIf { it.isNotBlank() }?.let { "내 PC($it)" } ?: pcDisplayLabel
                        btnPcBridgeSend.text = "✅ $sentPcLabel 카톡 자동 발송 완료"
                        btnPcBridgeSend.background = GradientDrawable().apply {
                            setColor(Color.parseColor("#059669"))
                            cornerRadius = dpToPx(8).toFloat()
                        }
                        tvStatus.text = res.message ?: "내 PC 카카오톡을 통해 성공적으로 전송되었습니다."
                        tvStatus.setTextColor(Color.parseColor("#059669"))
                        Toast.makeText(activity, "✅ $sentPcLabel 카톡 자동 발송 완료!", Toast.LENGTH_SHORT).show()
                        addLogItem("내 PC 카톡 자동발송", "${dispatch.chatRoomName}: $replyMsg", true)
                    } else {
                        btnPcBridgeSend.isEnabled = true
                        btnPcBridgeSend.text = if (hasAttachedFile) {
                            "📎 방식 B: $pcDisplayLabel 파일+메시지 재시도"
                        } else {
                            "🖥️ 방식 B: $pcDisplayLabel 카톡 자동 발송 (재시도)"
                        }
                        tvStatus.text = res.error ?: "내 PC 카카오톡 발송에 실패했습니다."
                        tvStatus.setTextColor(Color.parseColor("#F87171"))
                        Toast.makeText(activity, res.error ?: "내 PC 카톡 전송 불가. 연결 안내를 확인하거나 방식 A를 이용해 주세요.", Toast.LENGTH_LONG).show()
                    }
                }
            }
        }

        // 파일 첨부 시 방식 B(파일+메시지 발송)를 최상단 메인 버튼으로 배치하고 방식 A는 하단 보조로 이동
        if (hasAttachedFile) {
            if (attBadge != null) cardView.addView(attBadge)
            cardView.addView(btnPcBridgeSend)
            cardView.addView(btnMobileSend)
        } else {
            cardView.addView(btnMobileSend)
            cardView.addView(btnPcBridgeSend)
        }
        cardView.addView(btnPcBridgeGuide)
        cardView.addView(tvStatus)

        container.addView(cardView)
    }

    /**
     * 파일명 확장자 기반 정확한 MIME 타입 추론 헬퍼
     */
    private fun resolveAttachmentMimeType(fileName: String, rawMime: String): String {
        if (rawMime.isNotBlank() && rawMime != "application/octet-stream") return rawMime
        val ext = fileName.substringAfterLast('.', "").lowercase()
        return when (ext) {
            "jpg", "jpeg" -> "image/jpeg"
            "png" -> "image/png"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "pdf" -> "application/pdf"
            "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            "xls" -> "application/vnd.ms-excel"
            "csv" -> "text/csv"
            "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            "doc" -> "application/msword"
            "pptx" -> "application/vnd.openxmlformats-officedocument.presentationml.presentation"
            "zip" -> "application/zip"
            "mp3" -> "audio/mpeg"
            "m4a" -> "audio/mp4"
            "mp4" -> "video/mp4"
            "txt" -> "text/plain"
            else -> "*/*"
        }
    }

    /**
     * 📱 방식 B: 원본 파일을 시트봇 프록시에서 다운로드하여 FileProvider로 실제 첨부(EXTRA_STREAM)한 뒤
     * 스마트폰 기본 이메일 앱(Gmail, 삼성 메일, 네이버 메일 등) 호출 및 AI 학습 대장 비동기 기록
     */
    private fun sendViaLocalMailApp(
        dispatch: cloud.sheetbot.agent.user.EmailDispatchInfo,
        triggerBtn: Button? = null,
        statusView: TextView? = null
    ) {
        val userEmail = prefs.userEmail ?: ""
        triggerBtn?.isEnabled = false
        triggerBtn?.text = "⏳ 원본 첨부파일 준비 중..."
        statusView?.visibility = View.VISIBLE
        statusView?.text = "📎 '${dispatch.fileName}' 원본 파일을 다운로드하여 메일에 첨부하고 있습니다..."
        statusView?.setTextColor(Color.parseColor("#0284C7"))

        scope.launch {
            // 1. 백그라운드로 AI 학습 대장에 방식 B 선택 이력 기록
            launch {
                try {
                    ApiClient.sendDirectEmail(
                        userEmail = userEmail,
                        recipientEmail = dispatch.recipientEmail,
                        fileId = dispatch.fileId,
                        fileName = dispatch.fileName,
                        mimeType = dispatch.mimeType,
                        fileSizeFormatted = dispatch.fileSizeFormatted,
                        subject = dispatch.subject,
                        body = dispatch.body,
                        webViewLink = dispatch.webViewLink,
                        webContentLink = dispatch.webContentLink,
                        mode = "LOG_METHOD_B"
                    )
                } catch (_: Exception) {}
            }

            // 2. 시트봇 서버 프록시를 통해 실제 원본 파일을 앱 캐시 폴더로 다운로드
            val attachedFile = try {
                ApiClient.downloadDriveAttachmentToCache(
                    context = activity,
                    fileId = dispatch.fileId,
                    fileName = dispatch.fileName,
                    webContentLink = dispatch.webContentLink,
                    webViewLink = dispatch.webViewLink
                )
            } catch (_: Exception) {
                null
            }

            withContext(Dispatchers.Main) {
                triggerBtn?.isEnabled = true
                triggerBtn?.text = "📱 방식 B: 내 메일 앱에서 확인 후 발송 (📎원본첨부)"

                if (attachedFile != null && attachedFile.exists() && attachedFile.length() > 0L) {
                    statusView?.text = "✅ '${dispatch.fileName}' 원본 파일이 메일에 첨부되었습니다. 메일 앱에서 전송을 눌러주세요."
                    statusView?.setTextColor(Color.parseColor("#059669"))

                    try {
                        val authority = "${activity.packageName}.fileprovider"
                        val contentUri = androidx.core.content.FileProvider.getUriForFile(activity, authority, attachedFile)
                        val resolvedMime = resolveAttachmentMimeType(dispatch.fileName, dispatch.mimeType)

                        // 스마트폰에 설치된 이메일 전용 앱 패키지 목록 수집 (mailto: 인텐트 응답 앱 + 주요 메일 앱)
                        val mailPackages = linkedSetOf<String>()
                        try {
                            val mailtoProbe = Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:"))
                            val resolvedList = activity.packageManager.queryIntentActivities(mailtoProbe, 0)
                            for (info in resolvedList) {
                                val pkg = info.activityInfo?.packageName
                                if (!pkg.isNullOrBlank()) mailPackages.add(pkg)
                            }
                        } catch (_: Exception) {}

                        mailPackages.addAll(
                            listOf(
                                "com.google.android.gm",
                                "com.nhn.android.mail",
                                "com.samsung.android.email.provider",
                                "net.daum.android.mail",
                                "com.microsoft.office.outlook",
                                "com.worksmobile.android"
                            )
                        )

                        // 모든 메일 앱에 첨부파일 URI 읽기 권한 명시적 부여
                        for (pkg in mailPackages) {
                            try {
                                activity.grantUriPermission(pkg, contentUri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            } catch (_: Exception) {}
                        }

                        // 메일 앱 전용 ACTION_SEND 인텐트 구성 (수신자 + 제목 + 본문 + EXTRA_STREAM 원본 파일 첨부)
                        val targetedIntents = mutableListOf<Intent>()
                        for (pkg in mailPackages) {
                            try {
                                val pkgIntent = Intent(Intent.ACTION_SEND).apply {
                                    type = resolvedMime
                                    setPackage(pkg)
                                    putExtra(Intent.EXTRA_EMAIL, arrayOf(dispatch.recipientEmail))
                                    putExtra(Intent.EXTRA_SUBJECT, dispatch.subject)
                                    putExtra(Intent.EXTRA_TEXT, dispatch.body)
                                    putExtra(Intent.EXTRA_STREAM, contentUri)
                                    clipData = ClipData.newRawUri(dispatch.fileName, contentUri)
                                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                                }
                                if (pkgIntent.resolveActivity(activity.packageManager) != null) {
                                    targetedIntents.add(pkgIntent)
                                }
                            } catch (_: Exception) {}
                        }

                        val chooserIntent = if (targetedIntents.isNotEmpty()) {
                            val primary = targetedIntents.removeAt(0)
                            Intent.createChooser(primary, "📎 원본 파일이 첨부되었습니다. 메일 앱을 선택하세요").apply {
                                if (targetedIntents.isNotEmpty()) {
                                    putExtra(Intent.EXTRA_INITIAL_INTENTS, targetedIntents.toTypedArray())
                                }
                                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            }
                        } else {
                            val genericSend = Intent(Intent.ACTION_SEND).apply {
                                type = resolvedMime
                                putExtra(Intent.EXTRA_EMAIL, arrayOf(dispatch.recipientEmail))
                                putExtra(Intent.EXTRA_SUBJECT, dispatch.subject)
                                putExtra(Intent.EXTRA_TEXT, dispatch.body)
                                putExtra(Intent.EXTRA_STREAM, contentUri)
                                clipData = ClipData.newRawUri(dispatch.fileName, contentUri)
                                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                            }
                            Intent.createChooser(genericSend, "📎 원본 파일이 첨부되었습니다. 메일 앱을 선택하세요")
                        }

                        activity.startActivity(chooserIntent)
                        Toast.makeText(
                            activity,
                            "📎 [${dispatch.fileName}] 원본 파일이 첨부되었습니다! 메일 앱에서 전송을 눌러주세요.",
                            Toast.LENGTH_LONG
                        ).show()
                        addLogItem("메일 앱 호출 (원본첨부)", "${dispatch.fileName} -> ${dispatch.recipientEmail}", true)
                        return@withContext
                    } catch (attachErr: Exception) {
                        Toast.makeText(activity, "첨부 인텐트 호출 중 폴백 전환: ${attachErr.message}", Toast.LENGTH_SHORT).show()
                    }
                } else {
                    statusView?.text = "⚠️ 원본 파일 다운로드가 지연되어 드라이브 링크 포함 메일창을 엽니다."
                    statusView?.setTextColor(Color.parseColor("#B45309"))
                }

                // 폴백: 첨부파일 다운로드 불가 시 기존 mailto: 인텐트 실행
                try {
                    val mailUri = Uri.parse("mailto:${Uri.encode(dispatch.recipientEmail)}")
                    val intent = Intent(Intent.ACTION_SENDTO, mailUri).apply {
                        putExtra(Intent.EXTRA_SUBJECT, dispatch.subject)
                        putExtra(Intent.EXTRA_TEXT, dispatch.body)
                    }
                    activity.startActivity(Intent.createChooser(intent, "이메일 앱을 선택하세요"))
                    addLogItem("메일 앱 호출", "${dispatch.fileName} -> ${dispatch.recipientEmail}", true)
                } catch (e2: Exception) {
                    Toast.makeText(activity, "메일 앱을 실행할 수 없습니다: ${e2.message}", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    /**
     * 🔍 파투 전 프로젝트·전 시트 검색 결과를 가독성 높은 필터 칩 + 미니 카드 리스트로 렌더링합니다.
     */
    private fun renderMatchedSearchResults() {
        val container = binding.root.findViewWithTag<LinearLayout>("layoutAiSearchResultsContainer") ?: return
        container.removeAllViews()

        if (currentMatchedRows.isEmpty()) {
            container.visibility = View.GONE
            return
        }
        container.visibility = View.VISIBLE

        val sheetGroups = currentMatchedRows.groupBy { "${it.projectName}::${it.sheetName}" }
        val projCount = currentMatchedRows.map { it.projectId.ifBlank { it.projectName } }.distinct().size
        val sheetCount = sheetGroups.size

        // 1. 상단 구분선
        val divider = View(activity).apply {
            setBackgroundColor(Color.parseColor("#FFFFFF"))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dpToPx(1)
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }
        container.addView(divider)

        // 2. 검색 결과 헤더 바 (총 건수 + 결과 지우기 버튼)
        val headerRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(6)
            }
        }

        val tvHeaderTitle = TextView(activity).apply {
            text = "📊 검색된 파투 데이터 (${projCount}개 프로젝트 · ${sheetCount}개 시트 · ${currentMatchedRows.size}건)"
            setTextColor(Color.parseColor("#0284C7"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        headerRow.addView(tvHeaderTitle)

        val btnClearResults = TextView(activity).apply {
            text = "✕ 닫기"
            setTextColor(Color.parseColor("#475569"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            setPadding(dpToPx(8), dpToPx(3), dpToPx(8), dpToPx(3))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpToPx(8).toFloat()
                setColor(Color.parseColor("#FFFFFF"))
            }
            setOnClickListener {
                binding.layoutAiCommandResult.visibility = View.GONE
                currentMatchedRows = emptyList()
            }
        }
        headerRow.addView(btnClearResults)
        container.addView(headerRow)

        // 3. 프로젝트·시트별 필터 칩 가로 스크롤 바 (2개 이상 시트에서 검색된 경우 또는 항상 표시)
        val chipScroll = HorizontalScrollView(activity).apply {
            isHorizontalScrollBarEnabled = false
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(8)
            }
        }
        val chipRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
        }

        fun addFilterChip(key: String, label: String) {
            val isSelected = selectedSheetFilterKey == key
            val chip = TextView(activity).apply {
                text = label
                setTextColor(Color.parseColor(if (isSelected) "#FFFFFF" else "#CBD5E1"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                typeface = if (isSelected) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
                setPadding(dpToPx(10), dpToPx(5), dpToPx(10), dpToPx(5))
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpToPx(12).toFloat()
                    setColor(Color.parseColor(if (isSelected) "#2563EB" else "#1E293B"))
                    setStroke(dpToPx(1), Color.parseColor(if (isSelected) "#60A5FA" else "#334155"))
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    marginEnd = dpToPx(6)
                }
                setOnClickListener {
                    selectedSheetFilterKey = key
                    renderMatchedSearchResults()
                }
            }
            chipRow.addView(chip)
        }

        addFilterChip("ALL", "전체 (${currentMatchedRows.size})")
        for ((groupKey, list) in sheetGroups) {
            val first = list.first()
            val shortProj = if (first.projectName == "시트봇 연동 장부") "" else "${first.projectName} ▸ "
            addFilterChip(groupKey, "$shortProj${first.sheetName} (${list.size})")
        }
        chipScroll.addView(chipRow)
        container.addView(chipScroll)

        // 4. 선택된 시트 필터에 해당하는 매칭 행 미니 카드 리스트 렌더링
        val filteredList = if (selectedSheetFilterKey == "ALL") {
            currentMatchedRows
        } else {
            currentMatchedRows.filter { "${it.projectName}::${it.sheetName}" == selectedSheetFilterKey }
        }

        for (item in filteredList) {
            container.addView(buildMatchedRowCardView(item))
        }
    }

    /**
     * 개별 매칭 행 데이터를 가독성 높은 다크 슬레이트 미니 카드로 생성합니다.
     */
    private fun buildMatchedRowCardView(item: FtsSearchMatchedRow): View {
        val card = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dpToPx(12), dpToPx(10), dpToPx(12), dpToPx(10))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpToPx(10).toFloat()
                setColor(Color.parseColor("#FFFFFF"))
                setStroke(dpToPx(1), Color.parseColor("#CBD5E1"))
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(8)
            }
            isClickable = true
            isFocusable = true
            setOnClickListener {
                showMatchedRowDetailBottomSheet(item, focusSms = false)
            }
        }

        // [상단 바] 출처(프로젝트 ▸ 시트) 뱃지 + 결재 상태 뱃지 + 일시/행번호
        val topRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(6)
            }
        }

        val tvSourceBadge = TextView(activity).apply {
            val projPrefix = if (item.projectName.isNotBlank() && item.projectName != "시트봇 연동 장부") {
                "📁 ${item.projectName} ▸ "
            } else {
                "📊 "
            }
            text = "$projPrefix${item.sheetName}"
            setTextColor(Color.parseColor("#4338CA"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            typeface = Typeface.DEFAULT_BOLD
            setPadding(dpToPx(7), dpToPx(2), dpToPx(7), dpToPx(2))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpToPx(6).toFloat()
                setColor(Color.parseColor("#E0E7FF"))
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                marginEnd = dpToPx(6)
            }
        }
        topRow.addView(tvSourceBadge)

        val (statusLabel, statusBg, statusFg) = when (item.approvalStatus.uppercase()) {
            "APPROVED" -> Triple("승인", "#064E3B", "#34D399")
            "HELD" -> Triple("보류", "#78350F", "#FBBF24")
            "REJECTED" -> Triple("반려", "#881337", "#FB7185")
            else -> Triple("대기", "#334155", "#CBD5E1")
        }
        val tvStatusBadge = TextView(activity).apply {
            text = statusLabel
            setTextColor(Color.parseColor(statusFg))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
            typeface = Typeface.DEFAULT_BOLD
            setPadding(dpToPx(6), dpToPx(2), dpToPx(6), dpToPx(2))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpToPx(6).toFloat()
                setColor(Color.parseColor(statusBg))
            }
        }
        topRow.addView(tvStatusBadge)

        val tvRightMeta = TextView(activity).apply {
            val shortTs = formatShortTimestamp(item.timestampText)
            text = if (shortTs.isNotBlank()) "$shortTs · #${item.rowNumber}" else "#${item.rowNumber}"
            setTextColor(Color.parseColor("#475569"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
            gravity = Gravity.END
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        topRow.addView(tvRightMeta)
        card.addView(topRow)

        // [중단 1] 대표 제목 + 금액 뱃지
        val titleRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        val tvTitle = TextView(activity).apply {
            text = highlightKeywords(item.primaryTitle, currentSearchKeywords)
            setTextColor(Color.parseColor("#0F172A"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            typeface = Typeface.DEFAULT_BOLD
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        titleRow.addView(tvTitle)

        if (item.amountText.isNotBlank()) {
            val formattedAmt = if (item.amountText.endsWith("원")) item.amountText else "${item.amountText}원"
            val tvAmount = TextView(activity).apply {
                text = formattedAmt
                setTextColor(Color.parseColor("#059669"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12.5f)
                typeface = Typeface.DEFAULT_BOLD
                setPadding(dpToPx(8), dpToPx(2), dpToPx(8), dpToPx(2))
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpToPx(6).toFloat()
                    setColor(Color.parseColor("#ECFDF5"))
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    marginStart = dpToPx(6)
                }
            }
            titleRow.addView(tvAmount)
        }
        card.addView(titleRow)

        // [중단 2] 핵심 본문 요약 (primarySubtitle)
        if (item.primarySubtitle.isNotBlank()) {
            val tvSubtitle = TextView(activity).apply {
                text = highlightKeywords(item.primarySubtitle, currentSearchKeywords)
                setTextColor(Color.parseColor("#1E293B"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                setLineSpacing(dpToPx(2).toFloat(), 1f)
                maxLines = 3
                ellipsize = TextUtils.TruncateAt.END
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    topMargin = dpToPx(4)
                }
            }
            card.addView(tvSubtitle)
        }

        // [중단 3] 주요 필드 태그 (최대 3개 요약 표시)
        if (item.matchedFields.isNotEmpty()) {
            val fieldsSummary = item.matchedFields.take(3).joinToString("  ·  ") { "${it.first}: ${it.second}" }
            val tvFields = TextView(activity).apply {
                text = highlightKeywords(fieldsSummary, currentSearchKeywords)
                setTextColor(Color.parseColor("#475569"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    topMargin = dpToPx(4)
                }
            }
            card.addView(tvFields)
        }

        // [하단 바] 원터치 퀵 액션 버튼들 (🔍 상세/결재 | 📊 시트 열기 | 📞 전화 | 💬 문자)
        val actionRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = dpToPx(8)
            }
        }

        fun makeActionChip(label: String, bgHex: String, fgHex: String, onClick: () -> Unit): TextView {
            return TextView(activity).apply {
                text = label
                setTextColor(Color.parseColor(fgHex))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                typeface = Typeface.DEFAULT_BOLD
                gravity = Gravity.CENTER
                setPadding(dpToPx(9), dpToPx(5), dpToPx(9), dpToPx(5))
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpToPx(7).toFloat()
                    setColor(Color.parseColor(bgHex))
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    marginEnd = dpToPx(6)
                }
                setOnClickListener { onClick() }
            }
        }

        actionRow.addView(
            makeActionChip("🔍 상세·결재", "#334155", "#F8FAFC") {
                showMatchedRowDetailBottomSheet(item, focusSms = false)
            }
        )

        actionRow.addView(
            makeActionChip("📊 시트 이동", "#1E3A8A", "#93C5FD") {
                openFtsSheetViewer(item)
            }
        )

        if (item.phoneNumber.isNotBlank()) {
            actionRow.addView(
                makeActionChip("📞 전화", "#064E3B", "#6EE7B7") {
                    openDialer(item.phoneNumber)
                }
            )
            actionRow.addView(
                makeActionChip("💬 문자", "#312E81", "#C7D2FE") {
                    showMatchedRowDetailBottomSheet(item, focusSms = true)
                }
            )
        }

        // 카카오톡 대장 내역이거나 발신자/채팅방 정보가 있는 경우 [💛 카톡 답장] 원터치 칩 제공
        val isKakaoRow = item.sheetName.contains("카카오") || item.sheetName.contains("카톡")
        if (isKakaoRow || item.primaryTitle.isNotBlank()) {
            actionRow.addView(
                makeActionChip("💛 카톡 답장", "#422006", "#FDE047") {
                    val roomName = item.rowJson.optString("채팅방/상대방 이름", "")
                        .ifBlank { item.rowJson.optString("채팅방", "") }
                        .ifBlank { item.rowJson.optString("발신자", "") }
                        .ifBlank { item.primaryTitle }
                        .trim()
                    val senderName = item.rowJson.optString("발신자", roomName).trim()
                    val inboundMsg = item.rowJson.optString("메시지 내용", item.primarySubtitle).trim()
                    val defaultReply = if (inboundMsg.isNotBlank()) {
                        "네, ${senderName}님! 보내주신 내용 잘 확인했습니다. 감사합니다."
                    } else {
                        "안녕하세요 ${senderName}님, 관련하여 연락드립니다."
                    }
                    renderKakaoDispatchCard(
                        cloud.sheetbot.agent.user.KakaoDispatchInfo(
                            chatRoomName = roomName,
                            recipientName = senderName,
                            lastInboundMessage = inboundMsg,
                            lastInboundTime = item.timestampText,
                            suggestedReply = defaultReply
                        )
                    )
                }
            )
        }

        card.addView(actionRow)
        return card
    }

    private fun formatShortTimestamp(raw: String): String {
        val clean = raw.trim()
        if (clean.isEmpty()) return ""
        // 2026-11-11 15:46:12 -> 11/11 15:46
        val m = Regex("""\d{4}-(\d{2})-(\d{2})\s+(\d{2}:\d{2})""").find(clean)
        if (m != null) {
            return "${m.groupValues[1]}/${m.groupValues[2]} ${m.groupValues[3]}"
        }
        return if (clean.length > 16) clean.take(16) else clean
    }

    private fun openDialer(phone: String) {
        val clean = phone.replace(Regex("[^0-9+]"), "")
        if (clean.isBlank()) return
        try {
            activity.startActivity(Intent(Intent.ACTION_DIAL, Uri.parse("tel:$clean")))
        } catch (e: Exception) {
            Toast.makeText(activity, "전화 앱을 열 수 없습니다.", Toast.LENGTH_SHORT).show()
        }
    }

    private fun openFtsSheetViewer(item: FtsSearchMatchedRow) {
        try {
            val intent = Intent(activity, FtsSheetViewerActivity::class.java).apply {
                if (item.projectId.isNotBlank()) putExtra(FtsSheetViewerActivity.EXTRA_PROJECT_ID, item.projectId)
                if (item.sheetName.isNotBlank()) putExtra(FtsSheetViewerActivity.EXTRA_SHEET_NAME, item.sheetName)
                prefs.ftsPhoneNumber?.takeIf { it.isNotBlank() }?.let {
                    putExtra(FtsSheetViewerActivity.EXTRA_PHONE_NUMBER, it)
                }
                val kw = currentSearchKeywords.firstOrNull().orEmpty()
                if (kw.isNotBlank()) {
                    putExtra(FtsSheetViewerActivity.EXTRA_INITIAL_SEARCH_QUERY, kw)
                }
            }
            activity.startActivity(intent)
        } catch (e: Exception) {
            Toast.makeText(activity, "시트 뷰어를 열 수 없습니다: ${e.message}", Toast.LENGTH_SHORT).show()
        }
    }

    /**
     * 🔍 검색 결과 행을 터치했을 때 전체 컬럼 상세 보기 + 원터치 결재(승인/보류/반려) + 빠른 문자(SMS/MMS 자동전환) 발송 바텀시트
     */
    private fun showMatchedRowDetailBottomSheet(item: FtsSearchMatchedRow, focusSms: Boolean = false) {
        val dialog = BottomSheetDialog(activity)
        val rootScroll = ScrollView(activity).apply {
            setBackgroundColor(Color.parseColor("#F1F5F9"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        }

        val container = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dpToPx(16), dpToPx(16), dpToPx(16), dpToPx(24))
        }

        // 1. 상단 헤더 (프로젝트 ▸ 시트명 #행번호 + 시트 열기 버튼)
        val headerRow = LinearLayout(activity).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(10)
            }
        }

        val tvSheetTitle = TextView(activity).apply {
            text = "📁 ${item.projectName} ▸ 📊 ${item.sheetName} (#${item.rowNumber})"
            setTextColor(Color.parseColor("#0284C7"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            typeface = Typeface.DEFAULT_BOLD
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        headerRow.addView(tvSheetTitle)

        val btnJumpSheet = TextView(activity).apply {
            text = "📊 시트 열기 ↗"
            setTextColor(Color.parseColor("#1D4ED8"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
            typeface = Typeface.DEFAULT_BOLD
            setPadding(dpToPx(10), dpToPx(5), dpToPx(10), dpToPx(5))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpToPx(8).toFloat()
                setColor(Color.parseColor("#DBEAFE"))
            }
            setOnClickListener {
                dialog.dismiss()
                openFtsSheetViewer(item)
            }
        }
        headerRow.addView(btnJumpSheet)
        container.addView(headerRow)

        // 2. 원터치 결재(승인/보류/반려) 컨트롤 바
        if (item.projectId.isNotBlank() && item.sheetName.isNotBlank()) {
            val approvalRow = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dpToPx(10), dpToPx(8), dpToPx(10), dpToPx(8))
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpToPx(8).toFloat()
                    setColor(Color.parseColor("#FFFFFF"))
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    bottomMargin = dpToPx(12)
                }
            }

            val tvApprovalLabel = TextView(activity).apply {
                text = "결재 상태 변경:"
                setTextColor(Color.parseColor("#475569"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11.5f)
                typeface = Typeface.DEFAULT_BOLD
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            approvalRow.addView(tvApprovalLabel)

            fun addApprovalBtn(label: String, statusCode: String, bgHex: String) {
                val btn = TextView(activity).apply {
                    text = label
                    setTextColor(Color.WHITE)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                    typeface = Typeface.DEFAULT_BOLD
                    setPadding(dpToPx(10), dpToPx(5), dpToPx(10), dpToPx(5))
                    background = GradientDrawable().apply {
                        shape = GradientDrawable.RECTANGLE
                        cornerRadius = dpToPx(6).toFloat()
                        setColor(Color.parseColor(bgHex))
                    }
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT
                    ).apply {
                        marginStart = dpToPx(6)
                    }
                    setOnClickListener {
                        scope.launch {
                            val ok = FileToSheetClient.updateWorkspaceRowApproval(
                                projectId = item.projectId,
                                sheetName = item.sheetName,
                                rowIndices = listOf(item.rawRowIndex),
                                serialNumbers = listOfNotNull(item.serialNumber.takeIf { it.isNotBlank() }),
                                status = statusCode,
                                actorPhone = prefs.ftsPhoneNumber.orEmpty()
                            )
                            if (ok) {
                                Toast.makeText(activity, "✅ 결재 상태가 [$label](으)로 변경되었습니다.", Toast.LENGTH_SHORT).show()
                                currentMatchedRows = currentMatchedRows.map {
                                    if (it.projectId == item.projectId && it.sheetName == item.sheetName && it.rawRowIndex == item.rawRowIndex) {
                                        it.copy(approvalStatus = statusCode)
                                    } else {
                                        it
                                    }
                                }
                                renderMatchedSearchResults()
                                dialog.dismiss()
                            } else {
                                Toast.makeText(activity, "결재 상태 변경에 실패했습니다.", Toast.LENGTH_SHORT).show()
                            }
                        }
                    }
                }
                approvalRow.addView(btn)
            }

            addApprovalBtn("✅ 승인", "APPROVED", "#059669")
            addApprovalBtn("🟠 보류", "HELD", "#D97706")
            addApprovalBtn("🚫 반려", "REJECTED", "#E11D48")
            container.addView(approvalRow)
        }

        // 3. 전체 컬럼 Key-Value 상세 테이블 (터치 시 클립보드 복사)
        val fieldsBox = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dpToPx(12), dpToPx(10), dpToPx(12), dpToPx(10))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dpToPx(10).toFloat()
                setColor(Color.parseColor("#FFFFFF"))
                setStroke(dpToPx(1), Color.parseColor("#CBD5E1"))
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                bottomMargin = dpToPx(12)
            }
        }

        val orderedKeys = if (item.headers.isNotEmpty()) {
            item.headers
        } else {
            val list = mutableListOf<String>()
            val itKeys = item.rowJson.keys()
            while (itKeys.hasNext()) {
                val k = itKeys.next()
                if (!k.startsWith("_")) list.add(k)
            }
            list
        }

        for (colKey in orderedKeys) {
            if (colKey.startsWith("_")) continue
            val rawVal = item.rowJson.optString(colKey, "").trim()
            if (rawVal.isEmpty() || rawVal.equals("null", true)) continue

            val fieldItemLayout = LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(0, dpToPx(5), 0, dpToPx(5))
                isClickable = true
                setOnClickListener {
                    val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                    cm?.setPrimaryClip(ClipData.newPlainText(colKey, rawVal))
                    Toast.makeText(activity, "📋 [$colKey] 내용이 복사되었습니다.", Toast.LENGTH_SHORT).show()
                }
            }

            val tvKey = TextView(activity).apply {
                text = colKey
                setTextColor(Color.parseColor("#475569"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                typeface = Typeface.DEFAULT_BOLD
            }
            val tvVal = TextView(activity).apply {
                text = highlightKeywords(rawVal, currentSearchKeywords)
                setTextColor(Color.parseColor("#0F172A"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                setLineSpacing(dpToPx(2).toFloat(), 1f)
            }
            fieldItemLayout.addView(tvKey)
            fieldItemLayout.addView(tvVal)
            fieldsBox.addView(fieldItemLayout)
        }
        container.addView(fieldsBox)

        // 4. 전화번호가 있는 경우 빠른 전화/문자(SMS·MMS 장문 자동 전환) 발송 섹션
        var etSmsInputRef: EditText? = null
        if (item.phoneNumber.isNotBlank()) {
            val smsBox = LinearLayout(activity).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(dpToPx(12), dpToPx(12), dpToPx(12), dpToPx(12))
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpToPx(10).toFloat()
                    setColor(Color.parseColor("#EEF2FF"))
                    setStroke(dpToPx(1), Color.parseColor("#4F46E5"))
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                )
            }

            val smsHeaderRow = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    bottomMargin = dpToPx(6)
                }
            }

            val tvSmsTitle = TextView(activity).apply {
                text = "💬 빠른 문자 발송 (${item.phoneNumber})"
                setTextColor(Color.parseColor("#4338CA"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                typeface = Typeface.DEFAULT_BOLD
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val tvSmsByteCounter = TextView(activity).apply {
                text = "단문 SMS (0/80B)"
                setTextColor(Color.parseColor("#475569"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 10.5f)
                typeface = Typeface.DEFAULT_BOLD
            }
            smsHeaderRow.addView(tvSmsTitle)
            smsHeaderRow.addView(tvSmsByteCounter)
            smsBox.addView(smsHeaderRow)

            val etSms = EditText(activity).apply {
                hint = "발송할 문자 내용을 입력하세요 (80B 초과 시 MMS 장문 자동 전환)"
                setHintTextColor(Color.parseColor("#64748B"))
                setTextColor(Color.parseColor("#0F172A"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                minLines = 2
                maxLines = 5
                gravity = Gravity.TOP or Gravity.START
                setPadding(dpToPx(10), dpToPx(8), dpToPx(10), dpToPx(8))
                background = GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dpToPx(8).toFloat()
                    setColor(Color.parseColor("#F1F5F9"))
                }
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT
                ).apply {
                    bottomMargin = dpToPx(8)
                }
            }
            etSmsInputRef = etSms

            val btnSendSms = Button(activity).apply {
                text = "📨 문자 즉시 발송"
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                typeface = Typeface.DEFAULT_BOLD
                backgroundTintList = ColorStateList.valueOf(Color.parseColor("#4F46E5"))
                layoutParams = LinearLayout.LayoutParams(0, dpToPx(40), 1.3f).apply {
                    marginStart = dpToPx(4)
                }
            }

            etSms.addTextChangedListener(object : TextWatcher {
                override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {
                    val textStr = s?.toString() ?: ""
                    val euckrBytes = try {
                        textStr.toByteArray( java.nio.charset.Charset.forName("EUC-KR") ).size
                    } catch (_: Exception) {
                        textStr.toByteArray(Charsets.UTF_8).size
                    }
                    if (euckrBytes > 80) {
                        tvSmsByteCounter.text = "장문 MMS 자동전환 (${euckrBytes}B)"
                        tvSmsByteCounter.setTextColor(Color.parseColor("#0284C7"))
                        btnSendSms.text = "📨 MMS 장문 발송"
                    } else {
                        tvSmsByteCounter.text = "단문 SMS (${euckrBytes}/80B)"
                        tvSmsByteCounter.setTextColor(Color.parseColor("#475569"))
                        btnSendSms.text = "📨 문자 즉시 발송"
                    }
                }
                override fun afterTextChanged(s: Editable?) {}
            })
            smsBox.addView(etSms)

            val btnRow = LinearLayout(activity).apply {
                orientation = LinearLayout.HORIZONTAL
            }
            val btnCall = Button(activity).apply {
                text = "📞 전화 걸기"
                setTextColor(Color.WHITE)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
                typeface = Typeface.DEFAULT_BOLD
                backgroundTintList = ColorStateList.valueOf(Color.parseColor("#059669"))
                layoutParams = LinearLayout.LayoutParams(0, dpToPx(40), 1f).apply {
                    marginEnd = dpToPx(4)
                }
                setOnClickListener {
                    openDialer(item.phoneNumber)
                }
            }
            btnSendSms.setOnClickListener {
                val msg = etSms.text.toString().trim()
                if (msg.isBlank()) {
                    Toast.makeText(activity, "발송할 문자 내용을 입력해 주세요.", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                val cleanRecipient = item.phoneNumber.replace(Regex("[^0-9+]"), "")
                val (ok, _) = SmsSenderUtil.sendSmsDetailed(activity, cleanRecipient, msg)
                if (ok) {
                    val modeLabel = if (SmsSenderUtil.getSmsByteCount(msg) > 80) "장문(MMS/LMS)" else "단문(SMS)"
                    Toast.makeText(activity, "✅ ${item.phoneNumber} 번호로 $modeLabel 발송 완료!", Toast.LENGTH_SHORT).show()
                    etSms.setText("")
                } else {
                    Toast.makeText(activity, "문자 발송 실패: 휴대전화 번호(010 등)인지 및 SMS 권한을 확인해 주세요.", Toast.LENGTH_LONG).show()
                }
            }
            btnRow.addView(btnCall)
            btnRow.addView(btnSendSms)
            smsBox.addView(btnRow)
            container.addView(smsBox)
        }

        rootScroll.addView(container)
        dialog.setContentView(rootScroll)
        dialog.setOnShowListener {
            val bottomSheet = dialog.findViewById<View>(com.google.android.material.R.id.design_bottom_sheet)
            if (bottomSheet != null) {
                val behavior = BottomSheetBehavior.from(bottomSheet)
                behavior.state = BottomSheetBehavior.STATE_EXPANDED
                behavior.skipCollapsed = true
            }
            if (focusSms) {
                etSmsInputRef?.requestFocus()
            }
        }
        dialog.show()
    }

    /**
     * 1회성 작업을 구글 스프레드시트 상단 메뉴 및 Apps Script 영구 함수로 승격(Promote)
     */
    private fun promoteCommand(
        command: String,
        spreadsheetId: String?,
        functionTitle: String,
        button: Button
    ) {
        val userEmail = prefs.userEmail ?: return
        button.isEnabled = false
        button.text = "⏳ 구글 시트에 스크립트 주입 중..."
        Toast.makeText(activity, "🤖 AI가 영구 Apps Script 코드를 작성하여 시트에 원격 주입 중입니다...", Toast.LENGTH_SHORT).show()

        scope.launch {
            try {
                val pRes = ApiClient.promoteCommandToScript(
                    userEmail = userEmail,
                    command = command,
                    spreadsheetId = spreadsheetId,
                    functionTitle = functionTitle
                )
                if (pRes.success) {
                    button.text = "✓ 영구 등록 완료 ('🚀 SheetBot 메뉴'에 추가됨)"
                    button.setBackgroundColor(Color.parseColor("#D1FAE5"))
                    Toast.makeText(activity, pRes.message ?: "구글 시트 상단 메뉴에 영구 등록되었습니다!", Toast.LENGTH_LONG).show()
                    addLogItem("스크립트 영구등록", "${pRes.functionTitle}: 시트 메뉴에 등록 완료", true)

                    if (prefs.isTtsEnabled) {
                        TtsManager.speak(activity, pRes.spokenResult ?: "구글 시트 상단 메뉴에 영구 등록되었습니다.")
                    }
                    loadCapabilitiesFromServer()
                } else {
                    button.isEnabled = true
                    button.text = "💾 다시 시도: 시트 메뉴로 영구 저장"
                    val err = pRes.error ?: "등록 실패"
                    Toast.makeText(activity, "⚠️ 영구 등록 실패: $err", Toast.LENGTH_LONG).show()
                }
            } catch (e: Exception) {
                button.isEnabled = true
                button.text = "💾 다시 시도: 시트 메뉴로 영구 저장"
                Toast.makeText(activity, "영구 등록 예외: ${e.message}", Toast.LENGTH_SHORT).show()
            }
        }
    }
}
