package cloud.sheetbot.agent.user

import android.app.AlertDialog
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.Typeface
import android.media.MediaPlayer
import android.net.Uri
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.ItemTouchHelper
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import cloud.sheetbot.agent.user.card.CardInlineLoadingHelper
import cloud.sheetbot.agent.user.databinding.ActivityTasksBinding
import com.google.android.material.bottomsheet.BottomSheetBehavior
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.snackbar.Snackbar
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * 📋 스마트 통합 할 일 허브(Task Hub) 모바일 전용 액티비티
 * - 통화 녹음, 부재중 전화, 간편 주문 지연 등 AI가 추출한 비즈니스 후속 과업을 모바일 앱에서 직접 관리
 */
class TasksActivity : AppCompatActivity() {

    private lateinit var binding: ActivityTasksBinding
    private lateinit var adapter: TaskAdapter
    private lateinit var prefs: PreferencesManager
    private var allTasks = listOf<TaskItemDto>()
    private var currentFilter = "PENDING" // PENDING, URGENT, DONE, ALL
    private var currentSortMode = "LATEST" // LATEST (최신순), PRIORITY (긴급도순), CUSTOMER (고객명순)
    private var userEmail: String = ""
    private var loadTasksJob: Job? = null
    private var activeMediaPlayer: MediaPlayer? = null
    private var audioProgressJob: Job? = null
    private val aiReplyCache = mutableMapOf<String, List<String>>()

    override fun onDestroy() {
        stopAndReleaseAudioPlayer()
        super.onDestroy()
    }

    private fun stopAndReleaseAudioPlayer() {
        audioProgressJob?.cancel()
        audioProgressJob = null
        try {
            activeMediaPlayer?.let { mp ->
                if (mp.isPlaying) {
                    mp.stop()
                }
                mp.release()
            }
        } catch (_: Exception) {
        } finally {
            activeMediaPlayer = null
        }
    }

    private fun formatDurationMs(ms: Int): String {
        val totalSec = (ms.coerceAtLeast(0)) / 1000
        val min = totalSec / 60
        val sec = totalSec % 60
        return String.format("%02d:%02d", min, sec)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityTasksBinding.inflate(layoutInflater)
        setContentView(binding.root)

        prefs = PreferencesManager(this)
        userEmail = prefs.userEmail ?: ""
        currentSortMode = getSharedPreferences("task_hub_ui_prefs", MODE_PRIVATE)
            .getString("sort_mode", "LATEST") ?: "LATEST"
        BankNotificationListener.refreshKakaoSessionCacheNow()
        val hasFtsConnection = prefs.isFtsPaired || !prefs.ftsPhoneNumber.isNullOrBlank() || !prefs.ftsProjectId.isNullOrBlank()

        setupToolbar()
        setupRecyclerView()
        setupFilters()

        if (userEmail.isBlank() && !hasFtsConnection) {
            Toast.makeText(this, "시트봇 또는 파일투시트 계정 연동이 필요합니다.", Toast.LENGTH_SHORT).show()
            finish()
            return
        }

        loadTasks()
    }

    private fun setupToolbar() {
        binding.btnBack.setOnClickListener { finish() }

        binding.btnRefreshTasks.setOnClickListener {
            loadTasks()
        }

        binding.btnOpenWebTasks.setOnClickListener {
            val targetUrl = if (prefs.isDestinationFileToSheet && prefs.isFtsPaired) {
                "https://file2sheet.cloud"
            } else {
                "https://sheetbot.cloud/tasks"
            }
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(targetUrl))
            startActivity(intent)
        }

        binding.btnAddNewTask.setOnClickListener {
            showAddTaskDialog()
        }
    }

    private fun setupRecyclerView() {
        adapter = TaskAdapter(
            onToggleStatus = { task ->
                val nextStatus = if (task.status == "DONE") "PENDING" else "DONE"
                toggleTask(task, nextStatus)
            },
            onCallClick = { phone ->
                openDialer(phone)
            },
            onItemClick = { task, resolvedName, resolvedPhone ->
                showTaskActionBottomSheet(task, resolvedName, resolvedPhone)
            }
        )
        binding.rvTasksList.layoutManager = LinearLayoutManager(this)
        binding.rvTasksList.adapter = adapter

        // 👉 우측 스와이프: 즉시 완료 처리(또는 미완료 복원) + 하단 [실행 취소] 스낵바
        // 👈 좌측 스와이프: 상세 정보 및 빠른 답장 바텀시트 열기
        val swipeCallback = object : ItemTouchHelper.SimpleCallback(
            0,
            ItemTouchHelper.LEFT or ItemTouchHelper.RIGHT
        ) {
            private val bgPaint = Paint(Paint.ANTI_ALIAS_FLAG)
            private val textPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                color = Color.WHITE
                typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
                textSize = 13.5f * resources.displayMetrics.scaledDensity
            }

            override fun getSwipeThreshold(viewHolder: RecyclerView.ViewHolder): Float = 0.32f

            override fun onMove(
                recyclerView: RecyclerView,
                viewHolder: RecyclerView.ViewHolder,
                target: RecyclerView.ViewHolder
            ): Boolean = false

            override fun onSwiped(viewHolder: RecyclerView.ViewHolder, direction: Int) {
                val pos = viewHolder.adapterPosition
                if (pos == RecyclerView.NO_POSITION) return

                val item = adapter.getItemAt(pos)
                if (item == null) {
                    adapter.notifyItemChanged(pos)
                    return
                }

                if (direction == ItemTouchHelper.RIGHT) {
                    val prevStatus = item.status
                    val nextStatus = if (prevStatus == "DONE") "PENDING" else "DONE"
                    toggleTask(item, nextStatus)

                    val snackMsg = if (nextStatus == "DONE") {
                        "✅ 완료 처리되었습니다."
                    } else {
                        "↩️ 미완료 상태로 되돌렸습니다."
                    }
                    Snackbar.make(binding.root, snackMsg, Snackbar.LENGTH_LONG)
                        .setAction("실행 취소") {
                            toggleTask(item.copy(status = nextStatus), prevStatus)
                        }
                        .setActionTextColor(Color.parseColor("#0284C7"))
                        .show()
                } else if (direction == ItemTouchHelper.LEFT) {
                    // 카드를 원래 위치로 복귀시킨 뒤 상세/빠른 답장 시트 오픈
                    adapter.notifyItemChanged(pos)
                    (viewHolder as? TaskAdapter.ViewHolder)?.openDetailSheet()
                }
            }

            override fun onChildDraw(
                c: Canvas,
                recyclerView: RecyclerView,
                viewHolder: RecyclerView.ViewHolder,
                dX: Float,
                dY: Float,
                actionState: Int,
                isCurrentlyActive: Boolean
            ) {
                if (actionState == ItemTouchHelper.ACTION_STATE_SWIPE && dX != 0f) {
                    val itemView = viewHolder.itemView
                    val pos = viewHolder.adapterPosition
                    val task = if (pos != RecyclerView.NO_POSITION) adapter.getItemAt(pos) else null
                    val isDone = task?.status == "DONE"
                    val cornerRadius = 12f * resources.displayMetrics.density
                    val horizontalPad = 18f * resources.displayMetrics.density

                    val rect = RectF(
                        itemView.left.toFloat(),
                        itemView.top.toFloat(),
                        itemView.right.toFloat(),
                        itemView.bottom.toFloat()
                    )

                    if (dX > 0f) {
                        // 우측 스와이프: 완료 처리(초록) / 미완료 복원(앰버)
                        bgPaint.color = if (isDone) Color.parseColor("#D97706") else Color.parseColor("#059669")
                        c.drawRoundRect(rect, cornerRadius, cornerRadius, bgPaint)

                        val label = if (isDone) "↩️ 미완료 복원 ➔" else "✅ 완료 처리 ➔"
                        textPaint.textAlign = Paint.Align.LEFT
                        val textY = rect.centerY() - (textPaint.descent() + textPaint.ascent()) / 2f
                        c.drawText(label, rect.left + horizontalPad, textY, textPaint)
                    } else {
                        // 좌측 스와이프: 상세 · 빠른 답장 열기(블루)
                        bgPaint.color = Color.parseColor("#2563EB")
                        c.drawRoundRect(rect, cornerRadius, cornerRadius, bgPaint)

                        val label = "⬅ 💬 상세 · 빠른 답장"
                        textPaint.textAlign = Paint.Align.RIGHT
                        val textY = rect.centerY() - (textPaint.descent() + textPaint.ascent()) / 2f
                        c.drawText(label, rect.right - horizontalPad, textY, textPaint)
                    }
                }
                super.onChildDraw(c, recyclerView, viewHolder, dX, dY, actionState, isCurrentlyActive)
            }
        }
        ItemTouchHelper(swipeCallback).attachToRecyclerView(binding.rvTasksList)
    }

    private fun openDialer(phone: String) {
        val clean = phone.trim()
        if (clean.isBlank()) {
            Toast.makeText(this, "연결된 전화번호가 없습니다.", Toast.LENGTH_SHORT).show()
            return
        }
        try {
            val dialIntent = Intent(Intent.ACTION_DIAL, Uri.parse("tel:$clean"))
            startActivity(dialIntent)
        } catch (e: Exception) {
            Toast.makeText(this, "전화 앱을 열 수 없습니다.", Toast.LENGTH_SHORT).show()
        }
    }

    private fun openSmsConversation(phone: String, prefillBody: String? = null) {
        val clean = phone.trim()
        if (clean.isBlank()) {
            Toast.makeText(this, "문자 대화창을 열 전화번호가 없습니다.", Toast.LENGTH_SHORT).show()
            return
        }
        try {
            val smsIntent = Intent(Intent.ACTION_SENDTO, Uri.parse("smsto:$clean")).apply {
                if (!prefillBody.isNullOrBlank()) {
                    putExtra("sms_body", prefillBody)
                }
            }
            startActivity(smsIntent)
        } catch (e: Exception) {
            try {
                val viewIntent = Intent(Intent.ACTION_VIEW, Uri.parse("sms:$clean")).apply {
                    if (!prefillBody.isNullOrBlank()) {
                        putExtra("sms_body", prefillBody)
                    }
                }
                startActivity(viewIntent)
            } catch (_: Exception) {
                Toast.makeText(this, "메시지 앱을 열 수 없습니다.", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun openKakaoTalkAppOrRoom(
        session: KakaoReplySessionCache.ReplySession?,
        targetName: String? = null,
        taskTitle: String? = null
    ) {
        KakaoReplySessionCache.launchKakaoTalkOrRoom(this, session, targetName, taskTitle)
    }

    private fun openEmailAppOrCompose(
        session: KakaoReplySessionCache.ReplySession?,
        targetEmail: String? = null,
        subject: String? = null,
        prefillBody: String? = null
    ) {
        if (prefillBody.isNullOrBlank() && session != null && session.canOpenChatRoom) {
            if (KakaoReplySessionCache.openChatRoom(session, this)) {
                return
            }
        }
        val cleanEmail = targetEmail?.trim()?.takeIf { it.contains("@") }
        if (!cleanEmail.isNullOrBlank() && !prefillBody.isNullOrBlank()) {
            try {
                val mailIntent = Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:$cleanEmail")).apply {
                    if (!subject.isNullOrBlank()) {
                        putExtra(Intent.EXTRA_SUBJECT, "Re: $subject")
                    }
                    putExtra(Intent.EXTRA_TEXT, prefillBody)
                }
                startActivity(mailIntent)
                return
            } catch (_: Exception) {}
        }

        // 캐싱된 메일 앱 패키지 또는 설치된 주요 메일 앱 실행
        val candidatePackages = buildList {
            if (!session?.packageName.isNullOrBlank() && session?.packageName != "com.kakao.talk") {
                add(session!!.packageName)
            }
            addAll(BankNotificationListener.SUPPORTED_EMAIL_PACKAGES.keys)
        }.distinct()

        for (pkg in candidatePackages) {
            try {
                val launchIntent = packageManager.getLaunchIntentForPackage(pkg)?.apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                }
                if (launchIntent != null) {
                    startActivity(launchIntent)
                    return
                }
            } catch (_: Exception) {}
        }

        if (!cleanEmail.isNullOrBlank()) {
            try {
                startActivity(Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:$cleanEmail")))
                return
            } catch (_: Exception) {}
        }
        Toast.makeText(this, "메일 앱을 열 수 없습니다.", Toast.LENGTH_SHORT).show()
    }

    private fun showTaskActionBottomSheet(
        task: TaskItemDto,
        initialName: String?,
        initialPhone: String?
    ) {
        try {
        val dialog = BottomSheetDialog(this)
        val view = LayoutInflater.from(this).inflate(R.layout.dialog_task_action_sheet, null)
        dialog.setContentView(view)

        val tvSourceBadge = view.findViewById<TextView>(R.id.tvSheetSourceBadge)
        val tvStateBadge = view.findViewById<TextView>(R.id.tvSheetStateBadge)
        val tvDueDate = view.findViewById<TextView>(R.id.tvSheetDueDate)
        val btnClose = view.findViewById<View>(R.id.btnCloseTaskSheet)
        val tvTitle = view.findViewById<TextView>(R.id.tvSheetTaskTitle)
        val layoutContactBox = view.findViewById<View>(R.id.layoutSheetContactBox)
        val tvContactName = view.findViewById<TextView>(R.id.tvSheetContactName)
        val tvContactPhone = view.findViewById<TextView>(R.id.tvSheetContactPhone)
        val scrollDesc = view.findViewById<View>(R.id.scrollSheetDescription)
        val tvDesc = view.findViewById<TextView>(R.id.tvSheetTaskDescription)

        val layoutAudioPlayerBox = view.findViewById<View>(R.id.layoutAudioPlayerBox)
        val tvAudioFileName = view.findViewById<TextView>(R.id.tvAudioFileName)
        val tvAudioTimeStatus = view.findViewById<TextView>(R.id.tvAudioTimeStatus)
        val btnPlayPauseAudio = view.findViewById<Button>(R.id.btnPlayPauseAudio)
        val seekBarAudio = view.findViewById<SeekBar>(R.id.seekBarAudio)

        val btnCallNow = view.findViewById<Button>(R.id.btnActionCallNow)
        val btnOpenSms = view.findViewById<Button>(R.id.btnActionOpenSmsApp)
        val btnOpenKakao = view.findViewById<Button>(R.id.btnActionOpenKakao)

        val layoutQuickReplyBox = view.findViewById<View>(R.id.layoutQuickReplyBox)
        val tvQuickReplyHeader = view.findViewById<TextView>(R.id.tvQuickReplyHeader)
        val btnAiSuggestReply = view.findViewById<TextView>(R.id.btnAiSuggestReply)
        val layoutTemplates = view.findViewById<LinearLayout>(R.id.layoutQuickReplyTemplates)
        val etReply = view.findViewById<EditText>(R.id.etQuickReplyMessage)
        val btnSendReply = view.findViewById<Button>(R.id.btnSendQuickReplyNow)
        val btnToggleDone = view.findViewById<Button>(R.id.btnActionToggleTaskDone)
        val btnAddCalendar = view.findViewById<Button>(R.id.btnActionAddCalendar)
        val btnNotATask = view.findViewById<Button>(R.id.btnActionNotATask)

        stopAndReleaseAudioPlayer()
        dialog.setOnDismissListener {
            stopAndReleaseAudioPlayer()
        }
        btnClose.setOnClickListener { dialog.dismiss() }

        // 1. 전화번호 및 고객명 정밀 보강 (운송장번호/계좌번호 오인 차단 + 대표번호 인식 + 주소록 역조회)
        var targetName = initialName?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", true) }
        var targetPhone = extractKoreanPhoneFromTexts(
            initialPhone,
            task.contactPhone,
            targetName,
            task.description,
            task.title
        )
        if (targetPhone == null && !targetName.isNullOrBlank()) {
            val lookupName = targetName.substringBefore("(").trim()
            targetPhone = ContactHelper.getPhoneNumberByName(this, lookupName)
        }
        if (targetName == null && !targetPhone.isNullOrBlank()) {
            targetName = ContactHelper.getContactName(this, targetPhone)
        }

        // 2. 상단 뱃지 및 제목/상세 내용 바인딩
        when (task.sourceType) {
            "CALL_RECORDING" -> {
                tvSourceBadge.text = "🎙️ 통화 녹음"
                tvSourceBadge.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#ECFDF5"))
            }
            "MEETING_RECORDING" -> {
                tvSourceBadge.text = "🎙️ 회의 녹음"
                tvSourceBadge.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#115E59"))
            }
            "MISSED_CALL" -> {
                tvSourceBadge.text = "📞 부재중 전화"
                tvSourceBadge.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#FEF3C7"))
            }
            "ORDER_DELAY", "ORDER" -> {
                tvSourceBadge.text = "📦 주문/견적"
                tvSourceBadge.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#DBEAFE"))
            }
            "KAKAO" -> {
                tvSourceBadge.text = "💬 카카오톡"
                tvSourceBadge.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#713F12"))
            }
            "EMAIL" -> {
                tvSourceBadge.text = "📧 이메일"
                tvSourceBadge.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#DBEAFE"))
            }
            "SMS" -> {
                tvSourceBadge.text = "📱 문자 메시지"
                tvSourceBadge.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#E0E7FF"))
            }
            else -> {
                tvSourceBadge.text = "📋 일반 업무"
                tvSourceBadge.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#E2E8F0"))
            }
        }

        val rawBadge = task.badgeText?.trim().orEmpty()
        val hasBrokenChars = rawBadge.contains("\uFFFD")
        val cleanBadge = rawBadge.replace("\uFFFD", "").trim().takeIf { it.isNotEmpty() && !it.equals("null", true) }
        val srcTextNorm = tvSourceBadge.text.toString().replace("\\s+".toRegex(), "")
        val badgeNorm = cleanBadge?.replace("\\s+".toRegex(), "").orEmpty()
        val isRedundantBadge = hasBrokenChars || badgeNorm.isEmpty() || srcTextNorm.contains(badgeNorm)
        if (cleanBadge != null && !isRedundantBadge) {
            tvStateBadge.text = cleanBadge
            tvStateBadge.visibility = View.VISIBLE
        } else {
            tvStateBadge.visibility = View.GONE
        }

        tvDueDate.text = task.dueDate?.takeIf { it.isNotBlank() && !it.equals("null", true) } ?: ""
        tvTitle.text = task.title

        if (targetName != null || targetPhone != null) {
            layoutContactBox.visibility = View.VISIBLE
            tvContactName.text = "👤 고객: ${targetName ?: "미등록 연락처"}"
            if (targetPhone != null) {
                tvContactPhone.text = "📞 $targetPhone"
                tvContactPhone.visibility = View.VISIBLE
                tvContactPhone.setOnClickListener {
                    dialog.dismiss()
                    openDialer(targetPhone)
                }
            } else {
                tvContactPhone.visibility = View.GONE
            }
        } else {
            layoutContactBox.visibility = View.GONE
        }

        val cleanDesc = task.description?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", true) }
        if (cleanDesc != null && cleanDesc != task.title.trim()) {
            scrollDesc.visibility = View.VISIBLE
            tvDesc.text = cleanDesc
        } else {
            scrollDesc.visibility = View.GONE
        }

        // 2-1. 🎙️ 통화 녹음 / 회의 녹음인 경우 인앱 미니 오디오 플레이어 설정
        if (task.sourceType == "CALL_RECORDING" || task.sourceType == "MEETING_RECORDING") {
            layoutAudioPlayerBox.visibility = View.VISIBLE
            tvAudioFileName.text = "🎧 통화 녹음 파일 탐색 중..."
            tvAudioTimeStatus.text = "스마트폰 내 녹음 폴더를 확인하고 있습니다..."
            btnPlayPauseAudio.isEnabled = false
            btnPlayPauseAudio.text = "탐색중"
            seekBarAudio.visibility = View.GONE

            val searchName = targetName
            val searchPhone = targetPhone
            val searchCreatedAt = task.createdAt

            lifecycleScope.launch {
                val matchedFile: File? = withContext(Dispatchers.IO) {
                    CallRecordingManager.findMatchingRecordingFile(
                        context = this@TasksActivity,
                        contactName = searchName,
                        contactPhone = searchPhone,
                        createdAt = searchCreatedAt
                    )
                }

                if (!dialog.isShowing) return@launch

                if (matchedFile != null && matchedFile.exists()) {
                    tvAudioFileName.text = "🎧 ${matchedFile.name}"
                    tvAudioTimeStatus.text = "내 스마트폰 녹음 파일 준비됨 • 재생 버튼을 누르세요"
                    btnPlayPauseAudio.isEnabled = true
                    btnPlayPauseAudio.text = "▶️ 듣기"
                    btnPlayPauseAudio.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#059669"))
                    seekBarAudio.visibility = View.VISIBLE
                    seekBarAudio.progress = 0

                    var isUserSeeking = false
                    seekBarAudio.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                        override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                            if (fromUser) {
                                val mp = activeMediaPlayer
                                val dur = try { mp?.duration ?: 0 } catch (_: Exception) { 0 }
                                if (dur > 0) {
                                    tvAudioTimeStatus.text = "${formatDurationMs(progress)} / ${formatDurationMs(dur)}"
                                }
                            }
                        }

                        override fun onStartTrackingTouch(sb: SeekBar?) {
                            isUserSeeking = true
                        }

                        override fun onStopTrackingTouch(sb: SeekBar?) {
                            val mp = activeMediaPlayer
                            if (mp != null && sb != null) {
                                try {
                                    mp.seekTo(sb.progress)
                                } catch (_: Exception) {
                                }
                            }
                            isUserSeeking = false
                        }
                    })

                    btnPlayPauseAudio.setOnClickListener {
                        try {
                            val currentMp = activeMediaPlayer
                            if (currentMp != null) {
                                if (currentMp.isPlaying) {
                                    currentMp.pause()
                                    btnPlayPauseAudio.text = "▶️ 계속"
                                    btnPlayPauseAudio.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#059669"))
                                    tvAudioTimeStatus.text = "일시정지됨 (${formatDurationMs(currentMp.currentPosition)} / ${formatDurationMs(currentMp.duration)})"
                                } else {
                                    currentMp.start()
                                    btnPlayPauseAudio.text = "⏸ 일시정지"
                                    btnPlayPauseAudio.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#D97706"))
                                }
                            } else {
                                stopAndReleaseAudioPlayer()
                                val mp = MediaPlayer().apply {
                                    setDataSource(matchedFile.absolutePath)
                                    prepare()
                                    start()
                                }
                                activeMediaPlayer = mp
                                val totalDur = mp.duration.coerceAtLeast(1)
                                seekBarAudio.max = totalDur
                                btnPlayPauseAudio.text = "⏸ 일시정지"
                                btnPlayPauseAudio.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#D97706"))

                                mp.setOnCompletionListener {
                                    audioProgressJob?.cancel()
                                    seekBarAudio.progress = 0
                                    btnPlayPauseAudio.text = "▶️ 다시 듣기"
                                    btnPlayPauseAudio.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#059669"))
                                    tvAudioTimeStatus.text = "재생 완료 (${formatDurationMs(totalDur)})"
                                }

                                audioProgressJob = lifecycleScope.launch {
                                    while (isActive && dialog.isShowing) {
                                        val player = activeMediaPlayer ?: break
                                        try {
                                            if (player.isPlaying && !isUserSeeking) {
                                                val pos = player.currentPosition
                                                val dur = player.duration.coerceAtLeast(1)
                                                seekBarAudio.max = dur
                                                seekBarAudio.progress = pos
                                                tvAudioTimeStatus.text = "재생 중 ${formatDurationMs(pos)} / ${formatDurationMs(dur)}"
                                            }
                                        } catch (_: Exception) {
                                            break
                                        }
                                        delay(250)
                                    }
                                }
                            }
                        } catch (e: Exception) {
                            Toast.makeText(this@TasksActivity, "녹음 파일을 재생할 수 없습니다: ${e.message}", Toast.LENGTH_SHORT).show()
                        }
                    }
                } else {
                    // 로컬 파일이 없는 경우 클라우드 링크 또는 웹 장부 열기 폴백 제공
                    val cloudUrl = task.deepLink?.takeIf { it.startsWith("http") }
                        ?: Regex("(https?://[^\\s)]+)").find(task.description.orEmpty())?.value
                    if (cloudUrl != null) {
                        tvAudioFileName.text = "☁️ 클라우드 보관 통화 녹음"
                        tvAudioTimeStatus.text = "스마트폰 로컬 파일 대신 클라우드 원본 링크로 열 수 있습니다"
                        btnPlayPauseAudio.isEnabled = true
                        btnPlayPauseAudio.text = "☁️ 열기"
                        btnPlayPauseAudio.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#0284C7"))
                        btnPlayPauseAudio.setOnClickListener {
                            dialog.dismiss()
                            try {
                                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(cloudUrl)))
                            } catch (_: Exception) {
                                Toast.makeText(this@TasksActivity, "링크를 열 수 없습니다.", Toast.LENGTH_SHORT).show()
                            }
                        }
                    } else {
                        tvAudioFileName.text = "🎙️ 스마트폰 내 일치하는 통화 녹음 파일 없음"
                        tvAudioTimeStatus.text = "다른 기기에서 녹음되었거나 파일이 이동되었습니다 (대장에서 확인 가능)"
                        btnPlayPauseAudio.isEnabled = true
                        btnPlayPauseAudio.text = "📊 대장 열기"
                        btnPlayPauseAudio.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#CBD5E1"))
                        btnPlayPauseAudio.setOnClickListener {
                            dialog.dismiss()
                            if (prefs.isFtsPaired || !prefs.ftsPhoneNumber.isNullOrBlank()) {
                                val viewerIntent = Intent(this@TasksActivity, FtsSheetViewerActivity::class.java).apply {
                                    putExtra(FtsSheetViewerActivity.EXTRA_SHEET_TYPE, "RECORDING")
                                    putExtra(FtsSheetViewerActivity.EXTRA_SHEET_NAME, "통화녹음대장")
                                    putExtra(FtsSheetViewerActivity.EXTRA_TOKEN, prefs.getFtsTokenFor("call_recording").orEmpty())
                                    putExtra(FtsSheetViewerActivity.EXTRA_PROJECT_ID, prefs.ftsProjectId.orEmpty())
                                    putExtra(FtsSheetViewerActivity.EXTRA_PHONE_NUMBER, prefs.ftsPhoneNumber.orEmpty())
                                }
                                startActivity(viewerIntent)
                            } else {
                                try {
                                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://sheetbot.cloud/tasks")))
                                } catch (_: Exception) {
                                }
                            }
                        }
                    }
                }
            }
        } else {
            layoutAudioPlayerBox.visibility = View.GONE
        }

        // 3. 카카오톡 / 이메일 세션 확인
        val kakaoSession = KakaoReplySessionCache.findSession(targetName, task.title)
        val isKakaoTask = task.sourceType == "KAKAO"
        val isEmailTask = task.sourceType == "EMAIL"
        val targetEmail = Regex("[a-zA-Z0-9._%+\\-]+@[a-zA-Z0-9.\\-]+\\.[a-zA-Z]{2,}")
            .find("${targetName.orEmpty()} ${task.description.orEmpty()} ${task.title}")
            ?.value

        // 4. 1차 주요 액션 버튼 구성 (전화걸기 / 문자 열기 / 카톡·메일 열기 — 한 줄 클리핑 방지 간결 라벨)
        val showSmsButton = targetPhone != null && (ContactHelper.isMobilePhoneNumber(targetPhone) || task.sourceType == "SMS")
        val showKakaoButton = isKakaoTask || isEmailTask || kakaoSession != null

        if (targetPhone != null) {
            btnCallNow.visibility = View.VISIBLE
            btnCallNow.text = if (!showSmsButton && !showKakaoButton) {
                "📞 바로 전화걸기"
            } else {
                "📞 전화걸기"
            }
            btnCallNow.setOnClickListener {
                dialog.dismiss()
                openDialer(targetPhone)
            }
        } else {
            btnCallNow.visibility = View.GONE
        }

        if (showSmsButton && targetPhone != null) {
            btnOpenSms.visibility = View.VISIBLE
            btnOpenSms.text = "💬 문자 열기"
            btnOpenSms.setOnClickListener {
                val draft = etReply.text?.toString()?.trim()
                dialog.dismiss()
                openSmsConversation(targetPhone, draft)
            }
        } else {
            btnOpenSms.visibility = View.GONE
        }

        if (isEmailTask) {
            btnOpenKakao.visibility = View.VISIBLE
            btnOpenKakao.text = "📧 메일 열기"
            btnOpenKakao.setTextColor(Color.WHITE)
            btnOpenKakao.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#1D4ED8"))
            btnOpenKakao.setOnClickListener {
                dialog.dismiss()
                openEmailAppOrCompose(kakaoSession, targetEmail, task.title, null)
            }
        } else if (showKakaoButton) {
            btnOpenKakao.visibility = View.VISIBLE
            btnOpenKakao.setTextColor(Color.parseColor("#1E293B"))
            btnOpenKakao.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#FACC15"))
            btnOpenKakao.text = if (kakaoSession?.canOpenChatRoom == true) {
                "💛 카톡방 열기"
            } else {
                "💛 카톡 열기"
            }
            btnOpenKakao.setOnClickListener {
                dialog.dismiss()
                openKakaoTalkAppOrRoom(kakaoSession, targetName, task.title)
            }
        } else {
            btnOpenKakao.visibility = View.GONE
        }

        // 5. 앱 내 빠른 답장 섹션 (SMS 즉시 발송 / 카카오톡 RemoteInput 답장 / 이메일 답장 작성 + ✨ AI 추천 문구 자동 작성)
        val canReplyViaKakao = isKakaoTask && kakaoSession?.canDirectReply == true
        val canReplyViaSms = targetPhone != null && ContactHelper.isMobilePhoneNumber(targetPhone)
        val canReplyViaEmail = isEmailTask && !targetEmail.isNullOrBlank()

        if (canReplyViaKakao || canReplyViaSms || canReplyViaEmail) {
            layoutQuickReplyBox.visibility = View.VISIBLE

            fun updateSmsMmsReplyUi(currentText: String) {
                if (!canReplyViaSms || canReplyViaKakao) return
                val byteCount = SmsSenderUtil.getSmsByteCount(currentText)
                if (byteCount > 80) {
                    tvQuickReplyHeader.text = "📨 장문(MMS) 자동 전환 ($targetPhone) · ${byteCount}B"
                    tvQuickReplyHeader.setTextColor(Color.parseColor("#B45309"))
                    btnSendReply.text = "MMS 전송"
                    btnSendReply.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#2563EB"))
                } else {
                    tvQuickReplyHeader.text = "⚡ 문자(SMS) 바로 답장 ($targetPhone) · ${byteCount}/80B"
                    tvQuickReplyHeader.setTextColor(Color.parseColor("#0284C7"))
                    btnSendReply.text = "문자 전송"
                    btnSendReply.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#059669"))
                }
            }

            if (canReplyViaKakao) {
                tvQuickReplyHeader.text = "💛 카카오톡 바로 답장 (${kakaoSession?.chatRoomName ?: targetName ?: "채팅방"})"
                etReply.hint = "카카오톡 답장 내용을 입력하세요..."
                btnSendReply.text = "카톡 전송"
            } else if (canReplyViaSms) {
                etReply.hint = "답장 문자 내용을 입력하세요 (80B 초과 시 MMS 자동 전환)..."
                updateSmsMmsReplyUi(etReply.text?.toString().orEmpty())
                etReply.addTextChangedListener(object : android.text.TextWatcher {
                    override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
                    override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
                    override fun afterTextChanged(s: android.text.Editable?) {
                        updateSmsMmsReplyUi(s?.toString()?.trim().orEmpty())
                    }
                })
            } else {
                tvQuickReplyHeader.text = "📧 이메일 바로 답장 ($targetEmail)"
                etReply.hint = "답장 메일 내용을 입력하세요..."
                btnSendReply.text = "메일 답장"
            }

            val cacheKey = "${task.id}_${task.title}_${targetName.orEmpty()}"
            var lastAutoFilledText: String? = null

            fun renderSuggestionChips(suggestions: List<String>, isAiGenerated: Boolean) {
                layoutTemplates.removeAllViews()
                for ((idx, tpl) in suggestions.withIndex()) {
                    val chip = TextView(this).apply {
                        text = if (isAiGenerated) "✨ $tpl" else tpl
                        setTextColor(Color.parseColor(if (isAiGenerated) "#E0E7FF" else "#E2E8F0"))
                        textSize = 11f
                        setBackgroundResource(R.drawable.bg_badge_version)
                        backgroundTintList = ColorStateList.valueOf(
                            Color.parseColor(if (isAiGenerated && idx == 0) "#3730A3" else "#334155")
                        )
                        setPadding(26, 14, 26, 14)
                        val lp = LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.WRAP_CONTENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT
                        ).apply {
                            marginEnd = 16
                        }
                        layoutParams = lp
                        setOnClickListener {
                            etReply.setText(tpl)
                            etReply.setSelection(tpl.length)
                            lastAutoFilledText = tpl
                        }
                    }
                    layoutTemplates.addView(chip)
                }

                // 사용자가 아직 직접 수정하지 않았다면 1순위 추천 문구를 입력창에 자동 세팅
                val currentInput = etReply.text?.toString()?.trim().orEmpty()
                if (suggestions.isNotEmpty() && (currentInput.isEmpty() || currentInput == lastAutoFilledText)) {
                    val first = suggestions.first()
                    etReply.setText(first)
                    etReply.setSelection(first.length)
                    lastAutoFilledText = first
                }
            }

            fun requestAiReplySuggestions(forceRefresh: Boolean) {
                if (!forceRefresh) {
                    val cached = aiReplyCache[cacheKey]
                    if (!cached.isNullOrEmpty()) {
                        renderSuggestionChips(cached, isAiGenerated = true)
                        btnAiSuggestReply.text = "✨ AI 맞춤 문구 재생성"
                        btnAiSuggestReply.isEnabled = true
                        return
                    }
                } else {
                    aiReplyCache.remove(cacheKey)
                }

                btnAiSuggestReply.isEnabled = false
                btnAiSuggestReply.text = "⏳ AI 문구 작성 중..."

                val reqTitle = if (forceRefresh) {
                    "${task.title} (이전과 다른 새로운 표현으로 추천)"
                } else {
                    task.title
                }
                val reqDesc = task.description
                val reqContact = targetName
                val reqSource = task.sourceType
                val reqPhone = prefs.ftsPhoneNumber

                lifecycleScope.launch {
                    val aiList = ApiClient.suggestTaskReplies(
                        userEmail = userEmail,
                        title = reqTitle,
                        description = reqDesc,
                        contactName = reqContact,
                        sourceType = reqSource,
                        phoneNumber = reqPhone
                    )
                    if (!dialog.isShowing) return@launch
                    btnAiSuggestReply.isEnabled = true
                    btnAiSuggestReply.text = "✨ AI 맞춤 문구 재생성"
                    if (aiList.isNotEmpty()) {
                        aiReplyCache[cacheKey] = aiList
                        renderSuggestionChips(aiList, isAiGenerated = true)
                        if (forceRefresh) {
                            val top = aiList.first()
                            etReply.setText(top)
                            etReply.setSelection(top.length)
                            lastAutoFilledText = top
                            Toast.makeText(this@TasksActivity, "✨ AI가 할 일 맥락에 맞는 답장 문구를 작성했습니다.", Toast.LENGTH_SHORT).show()
                        }
                    }
                }
            }

            // 1차로 즉시 스마트 로컬 추천 문구 표시 후, 백그라운드로 AI 맞춤 문구 자동 요청
            val cachedInitial = aiReplyCache[cacheKey]
            if (!cachedInitial.isNullOrEmpty()) {
                renderSuggestionChips(cachedInitial, isAiGenerated = true)
            } else {
                val initialSmartList = ApiClient.buildSmartLocalSuggestions(task.title, targetName, task.sourceType)
                renderSuggestionChips(initialSmartList, isAiGenerated = false)
                requestAiReplySuggestions(forceRefresh = false)
            }

            btnAiSuggestReply.setOnClickListener {
                requestAiReplySuggestions(forceRefresh = true)
            }

            btnSendReply.setOnClickListener {
                val msgText = etReply.text?.toString()?.trim().orEmpty()
                if (msgText.isBlank()) {
                    Toast.makeText(this, "답장할 내용을 입력해 주세요.", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }

                if (canReplyViaKakao && kakaoSession != null) {
                    val sent = KakaoReplySessionCache.sendDirectReply(this, kakaoSession, msgText)
                    if (sent) {
                        Toast.makeText(this, "💛 카카오톡 답장을 전송하고 할 일을 완료 처리했습니다.", Toast.LENGTH_SHORT).show()
                        if (task.status != "DONE") {
                            toggleTask(task, "DONE")
                        }
                        dialog.dismiss()
                    } else {
                        dialog.dismiss()
                        openKakaoTalkAppOrRoom(kakaoSession, targetName, task.title)
                    }
                } else if (canReplyViaSms && targetPhone != null) {
                    val isMmsLength = SmsSenderUtil.getSmsByteCount(msgText) > 80
                    val (sent, _) = SmsSenderUtil.sendSmsDetailed(this, targetPhone, msgText)
                    if (sent) {
                        val toastMsg = if (isMmsLength) {
                            "📨 장문(MMS)으로 전환하여 답장 문자를 발송하고 할 일을 완료 처리했습니다."
                        } else {
                            "📲 답장 문자(SMS)를 발송하고 할 일을 완료 처리했습니다."
                        }
                        Toast.makeText(this, toastMsg, Toast.LENGTH_SHORT).show()
                        if (task.status != "DONE") {
                            toggleTask(task, "DONE")
                        }
                        dialog.dismiss()
                    } else {
                        // 권한 미허용 등으로 직접 발송 실패 시 기본 메시지 대화창으로 안전 폴백
                        dialog.dismiss()
                        openSmsConversation(targetPhone, msgText)
                    }
                } else if (canReplyViaEmail && !targetEmail.isNullOrBlank()) {
                    dialog.dismiss()
                    openEmailAppOrCompose(kakaoSession, targetEmail, task.title, msgText)
                }
            }
        } else if (targetPhone != null) {
            // 유선전화(02, 031 등)인 경우 문자 답장 박스 숨김
            layoutQuickReplyBox.visibility = View.GONE
        } else {
            layoutQuickReplyBox.visibility = View.GONE
        }

        // 6. 완료/미완료 토글 버튼
        val isDone = task.status == "DONE"
        if (isDone) {
            btnToggleDone.text = "↩️ 미완료 상태로 되돌리기"
            btnToggleDone.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#CBD5E1"))
        } else {
            btnToggleDone.text = "✅ 이 할 일 완료 처리하기"
            btnToggleDone.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#10B981"))
        }
        btnToggleDone.setOnClickListener {
            val nextStatus = if (isDone) "PENDING" else "DONE"
            toggleTask(task, nextStatus)
            dialog.dismiss()
        }

        // 7. 📅 일정/미팅 할일 원탭 구글 캘린더 등록 버튼
        val combinedForCal = "${task.title} ${task.description.orEmpty()}"
        if (Regex("미팅|회의|방문|약속|일정|세미나|인터뷰").containsMatchIn(combinedForCal)) {
            btnAddCalendar.visibility = View.VISIBLE
            btnAddCalendar.setOnClickListener {
                try {
                    val dateStr = if (!task.dueDate.isNullOrBlank() && Regex("^\\d{4}-\\d{2}-\\d{2}$").matches(task.dueDate)) {
                        task.dueDate.replace("-", "")
                    } else {
                        java.text.SimpleDateFormat("yyyyMMdd", java.util.Locale.KOREA).format(java.util.Date())
                    }
                    val titleEnc = java.net.URLEncoder.encode(task.title.take(60), "UTF-8")
                    val detailsEnc = java.net.URLEncoder.encode(
                        "고객: ${task.contactName ?: "-"}\n${task.description.orEmpty().take(200)}",
                        "UTF-8"
                    )
                    val calUrl = "https://calendar.google.com/calendar/render?action=TEMPLATE&text=$titleEnc&dates=${dateStr}T090000/${dateStr}T100000&details=$detailsEnc"
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(calUrl)))
                } catch (_: Exception) {
                    Toast.makeText(this, "캘린더 앱을 열 수 없습니다.", Toast.LENGTH_SHORT).show()
                }
                dialog.dismiss()
            }
        } else {
            btnAddCalendar.visibility = View.GONE
        }

        // 8. 🚫 할 일 아님 (AI 개인화 필터 학습 + 파투/시트봇 동시 삭제 + 로컬 영구 차단)
        btnNotATask.setOnClickListener {
            dialog.dismiss()
            addLocalDismissedTaskKey(task.title)
            allTasks = allTasks.filterNot {
                it.id == task.id || normalizeTitleKeyForLocal(it.title) == normalizeTitleKeyForLocal(task.title)
            }
            saveTasksToLocalCache(allTasks)
            applyFilter()
            Toast.makeText(this, "🚫 '할 일 아님'으로 AI에 학습하고 영구 제외했습니다.", Toast.LENGTH_SHORT).show()
            lifecycleScope.launch(Dispatchers.IO) {
                ApiClient.sendTaskNotATaskFeedback(userEmail, task.id, task.title)
                val ftsPhone = prefs.ftsPhoneNumber
                val ftsProjectId = prefs.ftsProjectId
                val hasFts = prefs.isFtsPaired || !ftsPhone.isNullOrBlank() || !ftsProjectId.isNullOrBlank()
                if (hasFts) {
                    FileToSheetClient.toggleFtsTaskStatus(prefs, task.id, task.title, "IGNORED")
                }
            }
        }

        dialog.behavior.apply {
            state = BottomSheetBehavior.STATE_EXPANDED
            skipCollapsed = true
        }
        dialog.setOnShowListener {
            dialog.behavior.state = BottomSheetBehavior.STATE_EXPANDED
            dialog.behavior.skipCollapsed = true
        }
        dialog.show()
        } catch (e: Exception) {
            android.util.Log.e("TasksActivity", "showTaskActionBottomSheet crash prevented", e)
            Toast.makeText(this, "상세 창을 여는 중 오류가 발생했습니다: ${e.localizedMessage ?: e.javaClass.simpleName}", Toast.LENGTH_LONG).show()
        }
    }

    private fun isUrgentTask(task: TaskItemDto): Boolean {
        return task.status == "PENDING" && (
            task.priority.contains("URGENT", ignoreCase = true) ||
            task.priority.contains("HIGH", ignoreCase = true) ||
            task.priority.contains("긴급") ||
            task.priority.contains("높음")
        )
    }

    private fun setupFilters() {
        binding.tabPending.setOnClickListener {
            currentFilter = "PENDING"
            applyFilter()
        }
        binding.tabDone.setOnClickListener {
            currentFilter = "DONE"
            applyFilter()
        }
        binding.tabAll.setOnClickListener {
            currentFilter = "ALL"
            applyFilter()
        }

        binding.cardFilterPending.setOnClickListener {
            currentFilter = "PENDING"
            applyFilter()
        }
        binding.cardFilterUrgent.setOnClickListener {
            currentFilter = if (currentFilter == "URGENT") "PENDING" else "URGENT"
            applyFilter()
        }
        binding.cardFilterDone.setOnClickListener {
            currentFilter = "DONE"
            applyFilter()
        }

        binding.btnSortTasks.setOnClickListener {
            currentSortMode = when (currentSortMode) {
                "LATEST" -> "PRIORITY"
                "PRIORITY" -> "CUSTOMER"
                else -> "LATEST"
            }
            saveSortModeAndApply(showToast = true)
        }

        binding.btnSortTasks.setOnLongClickListener {
            showSortModeSelectDialog()
            true
        }
    }

    private fun saveSortModeAndApply(showToast: Boolean) {
        getSharedPreferences("task_hub_ui_prefs", MODE_PRIVATE)
            .edit()
            .putString("sort_mode", currentSortMode)
            .apply()
        applyFilter()
        if (showToast) {
            val label = when (currentSortMode) {
                "PRIORITY" -> "🔥 긴급도 + 최신 발생순으로 정렬되었습니다."
                "CUSTOMER" -> "👤 고객명 가나다 + 최신 발생순으로 정렬되었습니다."
                else -> "🕒 실제 업무 발생일시(최신순)로 정렬되었습니다."
            }
            Toast.makeText(this, label, Toast.LENGTH_SHORT).show()
        }
    }

    private fun showSortModeSelectDialog() {
        val options = arrayOf(
            "🕒 최신순 (실제 업무 발생일시 최신순)",
            "🔥 긴급도순 (긴급 🔴 → 높음 🟡 → 일반 ⚪ + 최신순)",
            "👤 고객명순 (고객명 가나다순 + 최신순)"
        )
        val checkedIdx = when (currentSortMode) {
            "PRIORITY" -> 1
            "CUSTOMER" -> 2
            else -> 0
        }
        AlertDialog.Builder(this)
            .setTitle("정렬 기준 선택")
            .setSingleChoiceItems(options, checkedIdx) { dialog, which ->
                currentSortMode = when (which) {
                    1 -> "PRIORITY"
                    2 -> "CUSTOMER"
                    else -> "LATEST"
                }
                saveSortModeAndApply(showToast = true)
                dialog.dismiss()
            }
            .setNegativeButton("닫기", null)
            .show()
    }

    private fun styleFilterTab(tab: TextView, isSelected: Boolean, activeColorHex: String = "#059669") {
        val bgColor = if (isSelected) Color.parseColor(activeColorHex) else Color.parseColor("#FFFFFF")
        val txtColor = if (isSelected) Color.parseColor("#FFFFFF") else Color.parseColor("#475569")
        tab.backgroundTintList = ColorStateList.valueOf(bgColor)
        tab.setTextColor(txtColor)
        tab.setTypeface(null, if (isSelected) Typeface.BOLD else Typeface.NORMAL)
    }

    private fun updateFilterUi() {
        val isPendingOrUrgent = currentFilter == "PENDING" || currentFilter == "URGENT"
        val pendingTabColor = if (currentFilter == "URGENT") "#E11D48" else "#059669"

        styleFilterTab(binding.tabPending, isPendingOrUrgent, pendingTabColor)
        styleFilterTab(binding.tabDone, currentFilter == "DONE", "#059669")
        styleFilterTab(binding.tabAll, currentFilter == "ALL", "#059669")

        // 상단 요약 통계 카드 선택 강조 상태 동기화
        binding.cardFilterPending.alpha = if (currentFilter == "PENDING" || currentFilter == "ALL") 1.0f else 0.55f
        binding.cardFilterUrgent.alpha = if (currentFilter == "URGENT" || currentFilter == "ALL") 1.0f else 0.55f
        binding.cardFilterDone.alpha = if (currentFilter == "DONE" || currentFilter == "ALL") 1.0f else 0.55f

        // 우측 정렬 전환 버튼 텍스트 및 색상 동기화
        when (currentSortMode) {
            "PRIORITY" -> {
                binding.btnSortTasks.text = "🔥 긴급도순"
                binding.btnSortTasks.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#9F1239"))
            }
            "CUSTOMER" -> {
                binding.btnSortTasks.text = "👤 고객명순"
                binding.btnSortTasks.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#0369A1"))
            }
            else -> {
                binding.btnSortTasks.text = "⇅ 최신순"
                binding.btnSortTasks.backgroundTintList = ColorStateList.valueOf(Color.parseColor("#E2E8F0"))
            }
        }
    }

    private fun updateTaskCountsUi() {
        val pendingCount = allTasks.count { it.status == "PENDING" }
        val doneCount = allTasks.count { it.status == "DONE" }
        val urgentCount = allTasks.count { isUrgentTask(it) }
        val totalCount = allTasks.size

        binding.tvStatPendingCount.text = pendingCount.toString()
        binding.tvStatDoneCount.text = doneCount.toString()
        binding.tvStatUrgentCount.text = urgentCount.toString()

        binding.tabPending.text = if (currentFilter == "URGENT") {
            "긴급/높음 ($urgentCount)"
        } else {
            "미완료 ($pendingCount)"
        }
        binding.tabDone.text = "완료됨 ($doneCount)"
        binding.tabAll.text = "전체 ($totalCount)"
    }

    private fun formatKoreanPhoneNumber(digits: String): String {
        val d = digits.replace(Regex("[^0-9]"), "")
        return when {
            d.length == 8 && (d.startsWith("15") || d.startsWith("16") || d.startsWith("18")) ->
                "${d.substring(0, 4)}-${d.substring(4)}"
            d.length == 12 && d.startsWith("050") ->
                "${d.substring(0, 4)}-${d.substring(4, 8)}-${d.substring(8)}"
            d.length == 11 && d.startsWith("050") ->
                "${d.substring(0, 4)}-${d.substring(4, 7)}-${d.substring(7)}"
            d.length == 11 && d.startsWith("0") ->
                "${d.substring(0, 3)}-${d.substring(3, 7)}-${d.substring(7)}"
            d.length == 10 && d.startsWith("02") ->
                "${d.substring(0, 2)}-${d.substring(2, 6)}-${d.substring(6)}"
            d.length == 10 && d.startsWith("0") ->
                "${d.substring(0, 3)}-${d.substring(3, 6)}-${d.substring(6)}"
            d.length == 9 && d.startsWith("02") ->
                "${d.substring(0, 2)}-${d.substring(2, 5)}-${d.substring(5)}"
            else -> ""
        }
    }

    private fun extractKoreanPhoneFromTexts(vararg texts: String?): String? {
        // 앞뒤 숫자 경계((?<!\d) / (?!\d))를 강제하여 12자리 운송장번호(460384507343)나 계좌번호 중간이 전화번호로 잘리는 오인식을 원천 차단
        val phoneRegex = Regex(
            "(?<!\\d)(01[016789][-\\s]?\\d{3,4}[-\\s]?\\d{4}|02[-\\s]?\\d{3,4}[-\\s]?\\d{4}|0[3-6][1-5][-\\s]?\\d{3,4}[-\\s]?\\d{4}|0[78]0[-\\s]?\\d{3,4}[-\\s]?\\d{4}|050\\d[-\\s]?\\d{3,4}[-\\s]?\\d{4}|1[568]\\d{2}[-\\s]?\\d{4})(?!\\d)"
        )
        for (raw in texts) {
            if (raw.isNullOrBlank()) continue
            val m = phoneRegex.find(raw)
            if (m != null) {
                val formatted = formatKoreanPhoneNumber(m.value)
                if (formatted.isNotEmpty()) return formatted
            }
        }
        return null
    }

    private fun cleanCustomerDisplayName(raw: String?): String? {
        if (raw.isNullOrBlank()) return null
        var s = raw.replace("\uFFFD", "").trim()
        if (s.isEmpty() || s.equals("null", ignoreCase = true) || s.equals("undefined", ignoreCase = true)) return null
        s = s.replace(Regex("\\(\\d{4}-\\d{2}-\\d{2}[^)]*\\)"), "").trim()
        s = s.replace(Regex("\\(\\s*(01[016789][-\\s]?\\d{3,4}[-\\s]?\\d{4}|0\\d{1,2}[-\\s]?\\d{3,4}[-\\s]?\\d{4})\\s*\\)"), "").trim()
        s = s.replace(
            Regex("\\(([^()]*?)[,/]\\s*(01[016789][-\\s]?\\d{3,4}[-\\s]?\\d{4}|0\\d{1,2}[-\\s]?\\d{3,4}[-\\s]?\\d{4})\\s*\\)"),
            "($1)"
        ).trim()
        s = s.replace(Regex("\\(\\s*\\)"), "").replace(Regex("\\s+"), " ").trim()
        return s.ifEmpty { null }
    }

    private fun normalizeCustomerLookupKey(name: String?): String {
        val cleaned = cleanCustomerDisplayName(name) ?: return ""
        return cleaned.replace(Regex("[^가-힣a-zA-Z0-9]"), "").lowercase()
    }

    private fun normalizeTitleDedupeKey(title: String): String {
        return title
            .replace("\uFFFD", "")
            .replace(Regex("^\\[[^\\]]+\\]\\s*"), "")
            .replace(Regex("[^가-힣a-zA-Z0-9]"), "")
            .lowercase()
    }

    private fun mergeTasksList(lists: List<TaskItemDto>): List<TaskItemDto> {
        val customerPhoneMap = mutableMapOf<String, String>()
        for (t in lists) {
            val phone = extractKoreanPhoneFromTexts(t.contactPhone, t.contactName, t.description, t.title)
            val custKey = normalizeCustomerLookupKey(t.contactName)
            if (!phone.isNullOrEmpty() && custKey.length >= 2) {
                customerPhoneMap[custKey] = phone
            }
        }

        // 깨진 문자(\uFFFD)가 없는 정상 행 및 완료(DONE) 행을 우선 정렬하여 중복 병합 시 정상 텍스트 보존
        val sortedLists = lists.sortedWith(
            compareBy<TaskItemDto> { it.title.contains('\uFFFD') }
                .thenBy { it.status != "DONE" }
        )

        val dedupMap = linkedMapOf<String, TaskItemDto>()
        for (t in sortedLists) {
            val rawTitle = t.title.trim()
            if (rawTitle.isEmpty() || rawTitle.equals("null", ignoreCase = true)) continue
            if (rawTitle.contains("연탄맥 설정 환경 문제로 인한 개발 지연 해결 방안")) continue
            // 단순 택배 수거/집배송 안내 알림톡 및 문자 제외
            if (rawTitle.contains("딩동♬") || rawTitle.contains("집배송 안내") || rawTitle.contains("롯데택배로 수거")) continue

            if (rawTitle.contains('\uFFFD')) {
                val cleanParts = rawTitle
                    .replace(Regex("^\\[[^\\]]+\\]\\s*"), "")
                    .split(Regex("\\uFFFD+"))
                    .map { it.trim() }
                    .filter { it.length >= 4 }
                val dupExists = dedupMap.values.any { existing ->
                    cleanParts.isNotEmpty() && cleanParts.all { part -> existing.title.contains(part) }
                }
                if (dupExists) continue
            }

            val cleanTitle = rawTitle.replace(Regex("\\uFFFD+"), "").replace(Regex("\\s+"), " ").trim()
            val normKey = normalizeTitleDedupeKey(cleanTitle)
            if (normKey.isEmpty()) continue

            val cleanName = cleanCustomerDisplayName(t.contactName)
            var cleanPhone = extractKoreanPhoneFromTexts(t.contactPhone, t.contactName, t.description, cleanTitle)
            if (cleanPhone.isNullOrEmpty() && !cleanName.isNullOrEmpty()) {
                cleanPhone = customerPhoneMap[normalizeCustomerLookupKey(cleanName)]
            }

            val sanitizedItem = t.copy(
                title = cleanTitle,
                description = t.description?.replace(Regex("\\uFFFD+"), "")?.trim(),
                contactName = cleanName ?: t.contactName,
                contactPhone = cleanPhone ?: t.contactPhone
            )

            val existing = dedupMap[normKey]
            if (existing == null) {
                dedupMap[normKey] = sanitizedItem
            } else {
                var merged = existing
                if (sanitizedItem.status == "DONE" && merged.status != "DONE") {
                    merged = merged.copy(status = "DONE")
                }
                if (merged.contactPhone.isNullOrBlank() && !sanitizedItem.contactPhone.isNullOrBlank()) {
                    merged = merged.copy(contactPhone = sanitizedItem.contactPhone)
                }
                if (merged.contactName.isNullOrBlank() && !sanitizedItem.contactName.isNullOrBlank()) {
                    merged = merged.copy(contactName = sanitizedItem.contactName)
                }
                if (normalizeCreatedAtKey(sanitizedItem.createdAt) > normalizeCreatedAtKey(merged.createdAt)) {
                    merged = merged.copy(createdAt = sanitizedItem.createdAt)
                }
                dedupMap[normKey] = merged
            }
        }
        return dedupMap.values.toList()
    }

    /**
     * 긴급도 가중치 계산:
     * 0: URGENT / 긴급 🔴 (또는 기한에 '즉시', '지연', '오늘' 포함)
     * 1: HIGH / 높음 🟡
     * 2: NORMAL / 보통 ⚪
     */
    private fun priorityWeight(task: TaskItemDto): Int {
        val p = task.priority.uppercase()
        val d = task.dueDate.orEmpty()
        return when {
            p.contains("URGENT") || p.contains("긴급") || d.contains("즉시") || d.contains("지연") -> 0
            p.contains("HIGH") || p.contains("높음") || d.contains("오늘") -> 1
            else -> 2
        }
    }

    /**
     * 다양한 날짜 문자열("2026-11-11 15:46:36", "2026. 11. 11. 15:46")을
     * 14자리 숫자 문자열("20261111154636")로 정규화하여 정확한 최신순 비교 보장
     */
    private fun normalizeCreatedAtKey(raw: String?): String {
        if (raw.isNullOrBlank()) return "00000000000000"
        val m = Regex("(\\d{4})[-./\\s]+(\\d{1,2})[-./\\s]+(\\d{1,2})(?:[T\\s]+(\\d{1,2}):(\\d{1,2})(?::(\\d{1,2}))?)?")
            .find(raw.trim())
        if (m != null) {
            val yyyy = m.groupValues[1]
            val mm = m.groupValues[2].padStart(2, '0')
            val dd = m.groupValues[3].padStart(2, '0')
            val hh = m.groupValues[4].ifEmpty { "00" }.padStart(2, '0')
            val min = m.groupValues[5].ifEmpty { "00" }.padStart(2, '0')
            val ss = m.groupValues[6].ifEmpty { "00" }.padStart(2, '0')
            return "$yyyy$mm$dd$hh$min$ss"
        }
        val digits = raw.replace(Regex("[^0-9]"), "")
        return if (digits.length >= 8) digits.take(14).padEnd(14, '0') else "00000000000000"
    }

    private fun sortTasksList(tasks: List<TaskItemDto>): List<TaskItemDto> {
        val effectiveSort = if (currentFilter == "URGENT" && currentSortMode == "LATEST") {
            "PRIORITY"
        } else {
            currentSortMode
        }

        return when (effectiveSort) {
            "PRIORITY" -> {
                // 긴급도(긴급 🔴 → 높음 🟡 → 일반 ⚪) + 실제 업무 발생일시(createdAt 최신순) 복합 정렬
                tasks.sortedWith(
                    compareBy<TaskItemDto> { it.status == "DONE" }
                        .thenBy { priorityWeight(it) }
                        .thenByDescending { normalizeCreatedAtKey(it.createdAt) }
                        .thenByDescending { it.id }
                )
            }
            "CUSTOMER" -> {
                // 고객명 가나다순 (고객명 있는 항목 우선) + 동일 고객 내 실제 업무 발생일시 최신순 정렬
                tasks.sortedWith(
                    compareBy<TaskItemDto> { it.status == "DONE" }
                        .thenBy { cleanCustomerDisplayName(it.contactName).isNullOrEmpty() }
                        .thenBy { cleanCustomerDisplayName(it.contactName)?.lowercase().orEmpty() }
                        .thenByDescending { normalizeCreatedAtKey(it.createdAt) }
                        .thenBy { priorityWeight(it) }
                )
            }
            else -> {
                // 기본(LATEST): 실제 업무 발생일시(createdAt 최신순) 최우선 + 동일 시각 내 긴급도순 정렬
                tasks.sortedWith(
                    compareBy<TaskItemDto> { it.status == "DONE" }
                        .thenByDescending { normalizeCreatedAtKey(it.createdAt) }
                        .thenBy { priorityWeight(it) }
                        .thenByDescending { it.id }
                )
            }
        }
    }

    private fun loadTasks() {
        loadTasksJob?.cancel()
        binding.pbLoadingTasks.visibility = View.GONE
        binding.llEmptyTasks.visibility = View.GONE

        // ⚡ SWR(Stale-While-Revalidate): 로컬 캐시가 있으면 0.01초 만에 즉시 표시 후 백그라운드 동기화
        if (allTasks.isEmpty()) {
            val cached = applyLocalOverridesToTasks(loadTasksFromLocalCache())
            if (cached.isNotEmpty()) {
                allTasks = cached
                applyFilter()
            }
        }

        if (allTasks.isEmpty()) {
            CardInlineLoadingHelper.show(
                container = binding.layoutTasksInlineLoading,
                message = "⏳ 할 일 목록을 동기화하고 있습니다..."
            )
        }

        loadTasksJob = lifecycleScope.launch {
            try {
                val ftsPhone = prefs.ftsPhoneNumber
                val ftsProjectId = prefs.ftsProjectId
                val hasFts = prefs.isFtsPaired || !ftsPhone.isNullOrBlank() || !ftsProjectId.isNullOrBlank()

                val sbDeferred = if (userEmail.isNotBlank() || !ftsPhone.isNullOrBlank()) {
                    async(Dispatchers.IO) {
                        ApiClient.fetchTasks(
                            userEmail = userEmail,
                            status = "ALL",
                            phoneNumber = ftsPhone,
                            projectId = ftsProjectId,
                            skipFts = hasFts
                        )
                    }
                } else null

                val ftsDeferred = if (hasFts) {
                    async(Dispatchers.IO) {
                        FileToSheetClient.fetchFtsTasks(prefs, "ALL")
                    }
                } else null

                // 1차 응답이 먼저 도착하면 화면에 즉시 표시하여 대기 체감 시간을 0초로 단축
                val sbResult = sbDeferred?.await()
                if (sbResult?.success == true && sbResult.tasks.isNotEmpty() && ftsDeferred?.isCompleted == false) {
                    allTasks = applyLocalOverridesToTasks(mergeTasksList(sbResult.tasks))
                    applyFilter()
                }

                val ftsResult = ftsDeferred?.await()
                val anySuccess = (sbResult?.success == true) || (ftsResult?.success == true)
                val combinedTasks = mergeTasksList(
                    (sbResult?.tasks ?: emptyList()) + (ftsResult?.tasks ?: emptyList())
                )

                CardInlineLoadingHelper.hide(binding.layoutTasksInlineLoading)
                if (anySuccess) {
                    allTasks = applyLocalOverridesToTasks(combinedTasks)
                    saveTasksToLocalCache(allTasks)
                    applyFilter()
                    loadAiBriefingBanner()
                } else if (allTasks.isEmpty()) {
                    val errMsg = sbResult?.error ?: ftsResult?.error ?: "할 일 목록을 불러오지 못했습니다."
                    Toast.makeText(this@TasksActivity, errMsg, Toast.LENGTH_SHORT).show()
                }
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (e: Exception) {
                CardInlineLoadingHelper.hide(binding.layoutTasksInlineLoading)
            }
        }
    }

    private fun saveTasksToLocalCache(tasks: List<TaskItemDto>) {
        try {
            val arr = org.json.JSONArray()
            for (t in tasks.take(250)) {
                arr.put(org.json.JSONObject().apply {
                    put("id", t.id)
                    put("title", t.title)
                    if (t.description != null) put("description", t.description.take(400))
                    if (t.contactName != null) put("contactName", t.contactName)
                    if (t.contactPhone != null) put("contactPhone", t.contactPhone)
                    if (t.dueDate != null) put("dueDate", t.dueDate)
                    put("priority", t.priority)
                    put("status", t.status)
                    if (t.badgeText != null) put("badgeText", t.badgeText)
                    put("sourceType", t.sourceType)
                    put("createdAt", t.createdAt)
                    if (t.deepLink != null) put("deepLink", t.deepLink)
                })
            }
            getSharedPreferences("sheetbot_tasks_cache", MODE_PRIVATE)
                .edit()
                .putString("cached_tasks_v1", arr.toString())
                .apply()
        } catch (_: Exception) {}
    }

    private fun loadTasksFromLocalCache(): List<TaskItemDto> {
        return try {
            val raw = getSharedPreferences("sheetbot_tasks_cache", MODE_PRIVATE)
                .getString("cached_tasks_v1", null) ?: return emptyList()
            val arr = org.json.JSONArray(raw)
            val list = mutableListOf<TaskItemDto>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                list.add(
                    TaskItemDto(
                        id = o.optLong("id", 0L),
                        title = o.optString("title", ""),
                        description = if (o.has("description")) o.optString("description") else null,
                        contactName = if (o.has("contactName")) o.optString("contactName") else null,
                        contactPhone = if (o.has("contactPhone")) o.optString("contactPhone") else null,
                        dueDate = if (o.has("dueDate")) o.optString("dueDate") else null,
                        priority = o.optString("priority", "NORMAL ⚪"),
                        status = o.optString("status", "PENDING"),
                        badgeText = if (o.has("badgeText")) o.optString("badgeText") else null,
                        sourceType = o.optString("sourceType", "SMS"),
                        createdAt = o.optString("createdAt", ""),
                        deepLink = if (o.has("deepLink")) o.optString("deepLink") else null
                    )
                )
            }
            list
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun loadAiBriefingBanner() {
        val activePendingList = allTasks.filter { it.status == "PENDING" }
        if (userEmail.isBlank() || activePendingList.isEmpty()) {
            binding.cardAiTop3Briefing.visibility = View.GONE
            return
        }
        lifecycleScope.launch {
            try {
                val res = withContext(Dispatchers.IO) { ApiClient.fetchTaskBriefing(userEmail) }
                val latestPending = allTasks.filter { it.status == "PENDING" }
                if (latestPending.isEmpty()) {
                    binding.cardAiTop3Briefing.visibility = View.GONE
                    return@launch
                }

                val pendingKeySet = latestPending.map { normalizeTitleKeyForLocal(it.title) }.toSet()
                val validServerTop3 = res.top3Titles.filter { pendingKeySet.contains(normalizeTitleKeyForLocal(it)) }
                val serverMatchesLocal = res.success && res.pendingCount == latestPending.size && validServerTop3.isNotEmpty()

                val topItems = if (validServerTop3.isNotEmpty()) {
                    validServerTop3.take(3)
                } else {
                    sortTasksList(latestPending).take(3).map { it.title }
                }
                val displayTopCount = topItems.size.coerceIn(1, 3)

                binding.cardAiTop3Briefing.visibility = View.VISIBLE
                binding.tvAiBriefingTitle.text = "🎯 AI 선정 오늘의 핵심 Top $displayTopCount (미완료 ${latestPending.size}건)"
                binding.tvAiBriefingBody.text = if (serverMatchesLocal && res.briefingText.isNotBlank()) {
                    res.briefingText
                } else {
                    "현재 진행 중인 할 일 ${latestPending.size}건 중 우선 처리할 핵심 ${displayTopCount}건입니다.\n" +
                        topItems.mapIndexed { idx, t -> "${idx + 1}. $t" }.joinToString("\n")
                }
                binding.cardAiTop3Briefing.setOnClickListener {
                    val isVisible = binding.tvAiBriefingBody.visibility == View.VISIBLE
                    binding.tvAiBriefingBody.visibility = if (isVisible) View.GONE else View.VISIBLE
                    binding.tvAiBriefingToggle.text = if (isVisible) "펼치기 ▼" else "접기 ▲"
                }
            } catch (_: Exception) {
                binding.cardAiTop3Briefing.visibility = View.GONE
            }
        }
    }

    private fun applyFilter() {
        updateTaskCountsUi()
        updateFilterUi()

        val pendingCountNow = allTasks.count { it.status == "PENDING" }
        getSharedPreferences("sheetbot_tasks_cache", MODE_PRIVATE)
            .edit()
            .putInt("last_exact_pending_count", pendingCountNow)
            .apply()
        if (pendingCountNow == 0) {
            binding.cardAiTop3Briefing.visibility = View.GONE
        }

        val filtered = when (currentFilter) {
            "PENDING" -> allTasks.filter { it.status == "PENDING" }
            "URGENT" -> allTasks.filter { isUrgentTask(it) }
            "DONE" -> allTasks.filter { it.status == "DONE" }
            else -> allTasks
        }
        val sorted = sortTasksList(filtered)
        adapter.submitList(sorted)
        binding.llEmptyTasks.visibility = if (sorted.isEmpty()) View.VISIBLE else View.GONE
    }

    private fun normalizeTitleKeyForLocal(title: String): String {
        return title
            .replace("\uFFFD", "")
            .replace(Regex("^\\[[^\\]]+\\]\\s*"), "")
            .replace(Regex("[^가-힣a-zA-Z0-9]"), "")
            .lowercase()
    }

    private fun addLocalDismissedTaskKey(title: String) {
        try {
            val key = normalizeTitleKeyForLocal(title)
            if (key.length < 3) return
            val sp = getSharedPreferences("sheetbot_tasks_cache", MODE_PRIVATE)
            val set = (sp.getStringSet("dismissed_task_keys", emptySet()) ?: emptySet()).toMutableSet()
            set.add(key)
            sp.edit().putStringSet("dismissed_task_keys", set).apply()
        } catch (_: Exception) {}
    }

    private fun setLocalDoneTaskKey(title: String, isDone: Boolean) {
        try {
            val key = normalizeTitleKeyForLocal(title)
            if (key.length < 3) return
            val sp = getSharedPreferences("sheetbot_tasks_cache", MODE_PRIVATE)
            val set = (sp.getStringSet("done_task_keys", emptySet()) ?: emptySet()).toMutableSet()
            if (isDone) set.add(key) else set.remove(key)
            sp.edit().putStringSet("done_task_keys", set).apply()
        } catch (_: Exception) {}
    }

    private fun applyLocalOverridesToTasks(tasks: List<TaskItemDto>): List<TaskItemDto> {
        val sp = getSharedPreferences("sheetbot_tasks_cache", MODE_PRIVATE)
        val dismissed = sp.getStringSet("dismissed_task_keys", emptySet()) ?: emptySet()
        val localDone = sp.getStringSet("done_task_keys", emptySet()) ?: emptySet()
        return tasks.mapNotNull { t ->
            val key = normalizeTitleKeyForLocal(t.title)
            if (key.isNotEmpty() && dismissed.contains(key)) return@mapNotNull null
            if (key.isNotEmpty() && localDone.contains(key) && t.status != "DONE") {
                t.copy(status = "DONE")
            } else {
                t
            }
        }
    }

    private fun toggleTask(task: TaskItemDto, nextStatus: String) {
        val taskId = task.id
        val targetNorm = normalizeTitleKeyForLocal(task.title)
        setLocalDoneTaskKey(task.title, nextStatus == "DONE")
        // 낙관적 UI 업데이트 (통계 숫자 + 탭 건수 + 필터링 목록 + 로컬 캐시 동시 즉시 반영)
        allTasks = allTasks.map {
            if (it.id == taskId || normalizeTitleKeyForLocal(it.title) == targetNorm) it.copy(status = nextStatus) else it
        }
        saveTasksToLocalCache(allTasks)
        applyFilter()

        CoroutineScope(Dispatchers.IO).launch {
            val ftsPhone = prefs.ftsPhoneNumber
            val ftsProjectId = prefs.ftsProjectId
            val hasFts = prefs.isFtsPaired || !ftsPhone.isNullOrBlank() || !ftsProjectId.isNullOrBlank()

            val sbOk = if (userEmail.isNotBlank() || !ftsPhone.isNullOrBlank()) {
                ApiClient.toggleTaskStatus(
                    userEmail = userEmail,
                    taskId = taskId,
                    nextStatus = nextStatus,
                    title = task.title,
                    phoneNumber = ftsPhone,
                    projectId = ftsProjectId
                )
            } else false

            val ftsOk = if (hasFts) {
                FileToSheetClient.toggleFtsTaskStatus(prefs, taskId, task.title, nextStatus)
            } else false

            if (!sbOk && !ftsOk) {
                withContext(Dispatchers.Main) {
                    Toast.makeText(this@TasksActivity, "상태 변경 저장에 실패하여 다시 불러옵니다.", Toast.LENGTH_SHORT).show()
                    loadTasks()
                }
            }
        }
    }

    private fun showAddTaskDialog() {
        val builder = AlertDialog.Builder(this)
        builder.setTitle("새로운 할 일 등록")

        val input = EditText(this)
        input.hint = "할 일 내용을 입력하세요 (예: 견적서 수정본 송부)"
        input.setPadding(32, 24, 32, 24)
        builder.setView(input)

        builder.setPositiveButton("등록") { _, _ ->
            val text = input.text.toString().trim()
            if (text.isNotBlank()) {
                CardInlineLoadingHelper.show(
                    container = binding.layoutTasksInlineLoading,
                    message = "⏳ 새로운 할 일을 등록하고 있습니다...",
                    triggerButton = binding.btnAddNewTask,
                    loadingButtonText = "⏳ 등록 중"
                )
                lifecycleScope.launch(Dispatchers.IO) {
                    val ftsPhone = prefs.ftsPhoneNumber
                    val ftsProjectId = prefs.ftsProjectId
                    val hasFts = prefs.isFtsPaired || !ftsPhone.isNullOrBlank() || !ftsProjectId.isNullOrBlank()

                    val sbOk = if (userEmail.isNotBlank() || !ftsPhone.isNullOrBlank()) {
                        ApiClient.createTask(
                            userEmail = userEmail,
                            title = text,
                            badgeText = "모바일 등록",
                            phoneNumber = ftsPhone,
                            projectId = ftsProjectId
                        )
                    } else false

                    val ftsOk = if (hasFts) {
                        FileToSheetClient.createFtsTask(
                            prefs = prefs,
                            title = text,
                            badgeText = "모바일 등록"
                        )
                    } else false

                    withContext(Dispatchers.Main) {
                        CardInlineLoadingHelper.hide(binding.layoutTasksInlineLoading, binding.btnAddNewTask)
                        if (sbOk || ftsOk) {
                            Toast.makeText(this@TasksActivity, "할 일이 등록되었습니다.", Toast.LENGTH_SHORT).show()
                            loadTasks()
                        } else {
                            Toast.makeText(this@TasksActivity, "할 일 등록에 실패했습니다.", Toast.LENGTH_SHORT).show()
                        }
                    }
                }
            }
        }
        builder.setNegativeButton("취소", null)
        builder.show()
    }
}

/**
 * RecyclerView 어댑터
 */
class TaskAdapter(
    private val onToggleStatus: (TaskItemDto) -> Unit,
    private val onCallClick: (String) -> Unit,
    private val onItemClick: (TaskItemDto, String?, String?) -> Unit
) : RecyclerView.Adapter<TaskAdapter.ViewHolder>() {

    private var items = listOf<TaskItemDto>()

    fun submitList(newItems: List<TaskItemDto>) {
        items = newItems
        notifyDataSetChanged()
    }

    fun getItemAt(position: Int): TaskItemDto? = items.getOrNull(position)

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): ViewHolder {
        val view = LayoutInflater.from(parent.context).inflate(R.layout.item_task_row, parent, false)
        return ViewHolder(view)
    }

    override fun onBindViewHolder(holder: ViewHolder, position: Int) {
        holder.bind(items[position])
    }

    override fun getItemCount(): Int = items.size

    inner class ViewHolder(itemView: View) : RecyclerView.ViewHolder(itemView) {
        private val btnCheck: ImageView = itemView.findViewById(R.id.btnTaskCheck)
        private val tvTitle: TextView = itemView.findViewById(R.id.tvTaskTitle)
        private val tvSourceBadge: TextView = itemView.findViewById(R.id.tvTaskSourceBadge)
        private val tvStateBadge: TextView = itemView.findViewById(R.id.tvTaskStateBadge)
        private val tvDueDate: TextView = itemView.findViewById(R.id.tvTaskDueDate)
        private val tvCustomer: TextView = itemView.findViewById(R.id.tvTaskCustomer)
        private val btnCall: TextView = itemView.findViewById(R.id.btnCallCustomer)

        private var boundItem: TaskItemDto? = null
        private var boundCustomerName: String? = null
        private var boundCustomerPhone: String? = null

        fun openDetailSheet() {
            val currentItem = boundItem ?: return
            onItemClick(currentItem, boundCustomerName, boundCustomerPhone)
        }

        private fun cleanNullableText(raw: String?): String? {
            val v = raw?.replace("\uFFFD", "")?.trim() ?: return null
            return if (v.isEmpty() || v.equals("null", ignoreCase = true) || v.equals("undefined", ignoreCase = true)) null else v
        }

        private fun formatKoreanPhone(digits: String): String {
            return when {
                digits.length == 8 && (digits.startsWith("15") || digits.startsWith("16") || digits.startsWith("18")) ->
                    "${digits.substring(0, 4)}-${digits.substring(4)}"
                digits.length == 12 && digits.startsWith("050") ->
                    "${digits.substring(0, 4)}-${digits.substring(4, 8)}-${digits.substring(8)}"
                digits.length == 11 && digits.startsWith("050") ->
                    "${digits.substring(0, 4)}-${digits.substring(4, 7)}-${digits.substring(7)}"
                digits.length == 11 && digits.startsWith("0") ->
                    "${digits.substring(0, 3)}-${digits.substring(3, 7)}-${digits.substring(7)}"
                digits.length == 10 && digits.startsWith("02") ->
                    "${digits.substring(0, 2)}-${digits.substring(2, 6)}-${digits.substring(6)}"
                digits.length == 10 ->
                    "${digits.substring(0, 3)}-${digits.substring(3, 6)}-${digits.substring(6)}"
                digits.length == 9 && digits.startsWith("02") ->
                    "${digits.substring(0, 2)}-${digits.substring(2, 5)}-${digits.substring(5)}"
                else -> digits
            }
        }

        private fun extractPurePhone(vararg candidates: String?): String? {
            val phoneRegex = Regex(
                "(?<!\\d)(01[016789][-\\s]?\\d{3,4}[-\\s]?\\d{4}|02[-\\s]?\\d{3,4}[-\\s]?\\d{4}|0[3-6][1-5][-\\s]?\\d{3,4}[-\\s]?\\d{4}|0[78]0[-\\s]?\\d{3,4}[-\\s]?\\d{4}|050\\d[-\\s]?\\d{3,4}[-\\s]?\\d{4}|1[568]\\d{2}[-\\s]?\\d{4})(?!\\d)"
            )
            for (c in candidates) {
                if (c.isNullOrBlank()) continue
                val m = phoneRegex.find(c)
                if (m != null) {
                    val rawDigits = m.value.replace(Regex("[^0-9]"), "")
                    if (rawDigits.length in 8..12) {
                        return formatKoreanPhone(rawDigits)
                    }
                }
            }
            return null
        }

        private fun normalizeDisplayCustomerName(raw: String?): String? {
            var s = cleanNullableText(raw) ?: return null
            s = s.replace(Regex("\\(\\d{4}-\\d{2}-\\d{2}[^)]*\\)"), "").trim()
            s = s.replace(Regex("\\(\\s*(01[016789][-\\s]?\\d{3,4}[-\\s]?\\d{4}|0\\d{1,2}[-\\s]?\\d{3,4}[-\\s]?\\d{4})\\s*\\)"), "").trim()
            s = s.replace(
                Regex("\\(([^()]*?)[,/]\\s*(01[016789][-\\s]?\\d{3,4}[-\\s]?\\d{4}|0\\d{1,2}[-\\s]?\\d{3,4}[-\\s]?\\d{4})\\s*\\)"),
                "($1)"
            ).trim()
            s = s.replace(Regex("\\(\\s*\\)"), "").replace(Regex("\\s+"), " ").trim()
            return s.ifEmpty { null }
        }

        fun bind(item: TaskItemDto) {
            val isDone = item.status == "DONE"
            val cleanBadge = cleanNullableText(item.badgeText)
            val cleanDueDate = cleanNullableText(item.dueDate)
            val cleanCustomerName = normalizeDisplayCustomerName(item.contactName)
            val cleanCustomerPhone = extractPurePhone(item.contactPhone, item.contactName, item.description, item.title)

            boundItem = item
            boundCustomerName = cleanCustomerName
            boundCustomerPhone = cleanCustomerPhone
            btnCheck.visibility = View.GONE

            tvTitle.text = item.title.replace("\uFFFD", "").trim()
            if (isDone) {
                tvTitle.paintFlags = tvTitle.paintFlags or Paint.STRIKE_THRU_TEXT_FLAG
                tvTitle.setTextColor(Color.GRAY)
            } else {
                tvTitle.paintFlags = tvTitle.paintFlags and Paint.STRIKE_THRU_TEXT_FLAG.inv()
                tvTitle.setTextColor(Color.parseColor("#0F172A"))
            }

            // 출처 뱃지
            val sourceLabel: String
            when (item.sourceType) {
                "CALL_RECORDING" -> {
                    sourceLabel = "통화 녹음"
                    tvSourceBadge.text = "🎙️ 통화 녹음"
                    tvSourceBadge.setBackgroundColor(Color.parseColor("#ECFDF5"))
                }
                "MEETING_RECORDING" -> {
                    sourceLabel = "회의 녹음"
                    tvSourceBadge.text = "🎙️ 회의 녹음"
                    tvSourceBadge.setBackgroundColor(Color.parseColor("#115E59"))
                }
                "MISSED_CALL" -> {
                    sourceLabel = "부재중 전화"
                    tvSourceBadge.text = "📞 부재중 전화"
                    tvSourceBadge.setBackgroundColor(Color.parseColor("#FEF3C7"))
                }
                "ORDER_DELAY", "ORDER" -> {
                    sourceLabel = "주문 지연"
                    tvSourceBadge.text = "📦 주문 지연"
                    tvSourceBadge.setBackgroundColor(Color.parseColor("#DBEAFE"))
                }
                "KAKAO" -> {
                    sourceLabel = "카카오톡"
                    tvSourceBadge.text = "💬 카카오톡"
                    tvSourceBadge.setBackgroundColor(Color.parseColor("#713F12"))
                }
                "EMAIL" -> {
                    sourceLabel = "이메일"
                    tvSourceBadge.text = "📧 이메일"
                    tvSourceBadge.setBackgroundColor(Color.parseColor("#DBEAFE"))
                }
                "SMS" -> {
                    if (cleanBadge == "수동 등록" || cleanBadge == "모바일 등록") {
                        sourceLabel = "직접 등록"
                        tvSourceBadge.text = "📋 직접 등록"
                        tvSourceBadge.setBackgroundColor(Color.parseColor("#E2E8F0"))
                    } else {
                        sourceLabel = "문자 메시지"
                        tvSourceBadge.text = "📱 문자 메시지"
                        tvSourceBadge.setBackgroundColor(Color.parseColor("#E0E7FF"))
                    }
                }
                else -> {
                    sourceLabel = "일반 업무"
                    tvSourceBadge.text = "📋 일반 업무"
                    tvSourceBadge.setBackgroundColor(Color.parseColor("#E2E8F0"))
                }
            }

            // 상태 뱃지 (출처 뱃지와 동일한 중복 텍스트는 숨김 처리)
            val isDuplicateBadge = cleanBadge != null && (
                cleanBadge == sourceLabel ||
                cleanBadge == tvSourceBadge.text.toString() ||
                (sourceLabel == "직접 등록" && (cleanBadge == "수동 등록" || cleanBadge == "모바일 등록"))
            )
            if (cleanBadge != null && !isDuplicateBadge) {
                tvStateBadge.text = cleanBadge
                tvStateBadge.visibility = View.VISIBLE
                if (cleanBadge.contains("출고지연")) {
                    tvStateBadge.setBackgroundColor(Color.parseColor("#881337"))
                } else if (cleanBadge.contains("안내요망")) {
                    tvStateBadge.setBackgroundColor(Color.parseColor("#7C2D12"))
                } else {
                    tvStateBadge.setBackgroundColor(Color.parseColor("#0284C7"))
                }
            } else {
                tvStateBadge.visibility = View.GONE
            }

            // 발생일시(MM/dd HH:mm) 및 기한 표시
            val shortTime = Regex("\\d{4}-(\\d{2})-(\\d{2})\\s+(\\d{2}:\\d{2})")
                .find(item.createdAt.trim())
                ?.let { "${it.groupValues[1]}/${it.groupValues[2]} ${it.groupValues[3]}" }
            val dueDisplay = when {
                shortTime != null && cleanDueDate != null && cleanDueDate != "기한 미정" -> "$shortTime · $cleanDueDate"
                shortTime != null -> shortTime
                cleanDueDate != null -> cleanDueDate
                else -> null
            }
            if (dueDisplay != null) {
                tvDueDate.text = dueDisplay
                tvDueDate.visibility = View.VISIBLE
            } else {
                tvDueDate.visibility = View.GONE
            }

            // 고객명
            if (cleanCustomerName != null) {
                tvCustomer.text = "고객: $cleanCustomerName"
                tvCustomer.visibility = View.VISIBLE
            } else {
                tvCustomer.visibility = View.GONE
            }

            // 전화번호
            if (cleanCustomerPhone != null) {
                btnCall.text = "📞 $cleanCustomerPhone"
                btnCall.visibility = View.VISIBLE
                btnCall.setOnClickListener { onCallClick(cleanCustomerPhone) }
            } else {
                btnCall.visibility = View.GONE
            }

            // 카드 전체 클릭 시 통합 액션 바텀시트(방식 A) 오픈
            itemView.setOnClickListener {
                onItemClick(item, cleanCustomerName, cleanCustomerPhone)
            }
        }
    }
}
