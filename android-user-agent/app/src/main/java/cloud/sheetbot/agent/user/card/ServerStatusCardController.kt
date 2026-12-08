package cloud.sheetbot.agent.user.card

import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.view.View
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import cloud.sheetbot.agent.user.ApiClient
import cloud.sheetbot.agent.user.AppPreferences
import cloud.sheetbot.agent.user.FileToSheetClient
import cloud.sheetbot.agent.user.FtsSheetViewerActivity
import cloud.sheetbot.agent.user.R
import cloud.sheetbot.agent.user.TasksActivity
import cloud.sheetbot.agent.user.databinding.ActivityMainBinding
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * 🌐 통합 모바일 에이전트 & 서버 관제 상태 카드 전담 컨트롤러
 *
 * - sheetbot.cloud 백엔드 서버 실시간 통신 상태 점검 (30초 자동 주기 모니터링 루프)
 * - 관제 카드 상세 정보 아코디언 접기/펼치기 제어 (v2.1.54)
 * - 웹 대시보드(알림 관제 센터) 원터치 브라우저 열기
 * - 스마트 통합 할 일 허브(TasksActivity) 런처 및 미완료 과업 뱃지 실시간 갱신
 * - 연동/미연동 상태에 따른 카드 배경 및 컨트롤 가시성 동적 전환
 */
class ServerStatusCardController(
    private val activity: AppCompatActivity,
    private val binding: ActivityMainBinding,
    private val prefs: AppPreferences,
    private val scope: CoroutineScope
) {
    private var serverMonitorJob: Job? = null
    private var statusCheckJob: Job? = null
    private var consecutivePingFailures = 0

    fun setup() {
        // 1. 관제 상세 정보 접기/펼치기 토글
        updateStatusDetailsVisibility(prefs.isStatusDetailsHidden)
        val toggleStatusAction = {
            val nextState = !prefs.isStatusDetailsHidden
            prefs.isStatusDetailsHidden = nextState
            updateStatusDetailsVisibility(nextState)
        }
        binding.btnToggleStatusDetails.setOnClickListener { toggleStatusAction() }
        binding.layoutIntegratedHeader.setOnClickListener { toggleStatusAction() }

        // 2. 실시간 서버 통신 상태 재점검 버튼
        binding.btnRefreshServerStatus.setOnClickListener {
            checkServerAndQueueStatus(showToast = true)
        }

        // 3. 🌐 시트봇 웹 관제 센터 원터치 바로가기 (기본 브라우저로 0초 열기)
        binding.btnOpenWebDashboard.setOnClickListener {
            try {
                val dashboardUrl = "https://sheetbot.cloud/dashboard/notifications"
                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(dashboardUrl)).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                activity.startActivity(intent)
            } catch (e: Exception) {
                Toast.makeText(activity, "웹 브라우저를 열 수 없습니다: ${e.localizedMessage}", Toast.LENGTH_SHORT).show()
            }
        }

        // 4. 📋 스마트 통합 할 일 허브 전용 화면 열기 (옵션 B)
        val openTasksHub = {
            val intent = Intent(activity, TasksActivity::class.java)
            activity.startActivity(intent)
        }
        binding.btnOpenTasksHub.setOnClickListener { openTasksHub() }
        binding.cardTasksHub.setOnClickListener { openTasksHub() }

        // 4-1. 👑 초청 VIP 전용 관계 코파일럿 대시보드 인앱 실행 (외부 브라우저 이탈 방지 + 파투 인증 쿠키 자동 주입)
        binding.cardRelationshipCopilot.setOnClickListener {
            try {
                val isFtsMode = (prefs.isDestinationFileToSheet && prefs.isFtsPaired) ||
                    (!prefs.isPaired && !prefs.ftsPhoneNumber.isNullOrBlank())
                val ftsPhone = prefs.ftsPhoneNumber?.replace(Regex("[^0-9]"), "") ?: ""
                val intent = Intent(activity, cloud.sheetbot.agent.user.RelationshipCopilotActivity::class.java).apply {
                    putExtra(cloud.sheetbot.agent.user.RelationshipCopilotActivity.EXTRA_IS_FTS_MODE, isFtsMode)
                    putExtra(cloud.sheetbot.agent.user.RelationshipCopilotActivity.EXTRA_FTS_PHONE, ftsPhone)
                }
                activity.startActivity(intent)
            } catch (e: Exception) {
                Toast.makeText(activity, "관계 코파일럿 대시보드를 열 수 없습니다: ${e.localizedMessage}", Toast.LENGTH_SHORT).show()
            }
        }

        // 5. ⚡ 파일투시트(FileToSheet) 통합 워크스페이스 카드 (전체 프로젝트 · 결재 · 파일 적재)
        val openFtsWorkspace: (String, Boolean, String?) -> Unit = { launchMode, autoOpenIngest, initialFilter ->
            val intent = Intent(activity, FtsSheetViewerActivity::class.java).apply {
                // 전체 대장/결재 관리/파일 적재 진입 시 마지막 선택 사업장 또는 결재 대기 프로젝트로 자동 포커싱되도록 고정 projectId 미전달
                putExtra(FtsSheetViewerActivity.EXTRA_PHONE_NUMBER, prefs.ftsPhoneNumber ?: "")
                putExtra(FtsSheetViewerActivity.EXTRA_LAUNCH_MODE, launchMode)
                putExtra(FtsSheetViewerActivity.EXTRA_AUTO_OPEN_INGEST, autoOpenIngest)
                if (!initialFilter.isNullOrBlank()) {
                    putExtra(FtsSheetViewerActivity.EXTRA_INITIAL_APPROVAL_FILTER, initialFilter)
                }
            }
            activity.startActivity(intent)
        }
        binding.cardFtsWorkspace.findViewWithTag<View>("layoutFtsWorkspaceHeader")?.setOnClickListener {
            openFtsWorkspace(FtsSheetViewerActivity.MODE_ALL, false, null)
        }
        binding.cardFtsWorkspace.setOnClickListener {
            openFtsWorkspace(FtsSheetViewerActivity.MODE_ALL, false, null)
        }
        binding.cardFtsWorkspace.findViewWithTag<View>("btnOpenFtsWorkspaceAll")?.setOnClickListener {
            openFtsWorkspace(FtsSheetViewerActivity.MODE_ALL, false, "ALL")
        }
        binding.cardFtsWorkspace.findViewWithTag<View>("btnOpenFtsWorkspacePending")?.setOnClickListener {
            openFtsWorkspace(FtsSheetViewerActivity.MODE_APPROVAL, false, "PENDING")
        }
        binding.cardFtsWorkspace.findViewWithTag<View>("btnOpenFtsWorkspaceIngest")?.setOnClickListener {
            openFtsWorkspace(FtsSheetViewerActivity.MODE_INGEST, true, null)
        }
    }

    fun startServerMonitorLoop() {
        serverMonitorJob?.cancel()

        val email = prefs.userEmail ?: ""
        val isFts = prefs.isDestinationFileToSheet && prefs.isFtsPaired
        if ((prefs.isPaired && email.isNotBlank()) || isFts || !prefs.ftsPhoneNumber.isNullOrBlank()) {
            refreshTasksBadge(email)
            refreshFtsWorkspaceSummary()
        }

        serverMonitorJob = scope.launch {
            while (isActive) {
                // 🛍️ 관제 상태 카드가 보관함에 숨겨져 있는 동안에는 네트워크 핑을 생략하고, 꺼내면 즉시 재개
                if (!prefs.hiddenCardKeys.contains("cardStatus")) {
                    checkServerAndQueueStatus(showToast = false)
                }
                delay(45_000L) // 45초마다 초경량 점검 (최근 25초 내 정상 통신 시 패시브 재사용)
            }
        }
    }

    fun stopServerMonitorLoop() {
        try {
            serverMonitorJob?.cancel()
            serverMonitorJob = null
            statusCheckJob?.cancel()
            statusCheckJob = null
        } catch (_: Throwable) {}
    }

    fun checkServerAndQueueStatus(showToast: Boolean = false) {
        if (!showToast && prefs.hiddenCardKeys.contains("cardStatus")) return
        if (!showToast && statusCheckJob?.isActive == true) return

        val isFtsMode = prefs.isDestinationFileToSheet && prefs.isFtsPaired

        statusCheckJob?.cancel()
        if (isFtsMode) {
            val pName = prefs.ftsProjectName ?: "File to Sheet"
            val sName = prefs.ftsSheetName ?: "기본 시트"
            statusCheckJob = scope.launch {
                val ping = if (!showToast && FileToSheetClient.hasRecentFtsSuccess(25_000L)) {
                    cloud.sheetbot.agent.user.PingResult(
                        isOnline = true,
                        latencyMs = FileToSheetClient.lastFtsLatencyMs,
                        connectedHost = FileToSheetClient.lastFtsConnectedHost
                    )
                } else {
                    withContext(Dispatchers.IO) { FileToSheetClient.pingFtsServer(prefs.ftsEndpoint) }
                }
                if (activity.isFinishing || activity.isDestroyed) return@launch

                if (ping.isOnline) {
                    consecutivePingFailures = 0
                    binding.cardStatus.setBackgroundResource(R.drawable.bg_card_connected)
                    binding.tvStatusTitle.text = "🟢 [File to Sheet] 정상 작동 중"
                    binding.tvConnectedAccount.text = "연결 대상: [$pName - $sName]"
                    binding.tvServerStatus.text = "🌐 서버 통신: 🟢 정상 (file2sheet.cloud · ${ping.latencyMs}ms)"
                    if (showToast) {
                        Toast.makeText(activity, "✅ file2sheet.cloud 연결 정상 (${ping.latencyMs}ms)", Toast.LENGTH_SHORT).show()
                    }
                } else {
                    val hasNet = withContext(Dispatchers.IO) { ApiClient.verifyInternetConnectivity() }
                    if (activity.isFinishing || activity.isDestroyed) return@launch
                    if (!hasNet) {
                        binding.cardStatus.setBackgroundResource(R.drawable.bg_card_unpaired)
                        binding.tvStatusTitle.text = "🟡 스마트폰 네트워크 대기 중"
                        binding.tvConnectedAccount.text = "연결 대상: [$pName - $sName]"
                        binding.tvServerStatus.text = "🌐 서버 통신: 🟡 기기 인터넷 연결 확인 중"
                        if (showToast) {
                            Toast.makeText(activity, "⚠️ 스마트폰 인터넷 연결을 확인해 주세요.", Toast.LENGTH_SHORT).show()
                        }
                        return@launch
                    }

                    consecutivePingFailures++
                    if (consecutivePingFailures < 2 && !showToast) {
                        binding.tvServerStatus.text = "🌐 서버 통신: 🟡 연결 재확인 중 (file2sheet.cloud)"
                        delay(10_000L)
                        val recheck = withContext(Dispatchers.IO) { FileToSheetClient.pingFtsServer(prefs.ftsEndpoint) }
                        if (activity.isFinishing || activity.isDestroyed) return@launch
                        if (recheck.isOnline) {
                            consecutivePingFailures = 0
                            binding.cardStatus.setBackgroundResource(R.drawable.bg_card_connected)
                            binding.tvStatusTitle.text = "🟢 [File to Sheet] 정상 작동 중"
                            binding.tvConnectedAccount.text = "연결 대상: [$pName - $sName]"
                            binding.tvServerStatus.text = "🌐 서버 통신: 🟢 정상 (file2sheet.cloud · ${recheck.latencyMs}ms)"
                            return@launch
                        }
                        consecutivePingFailures++
                    }

                    binding.cardStatus.setBackgroundResource(R.drawable.bg_card_unpaired)
                    binding.tvStatusTitle.text = "🔴 [File to Sheet] 서버 응답 없음"
                    binding.tvConnectedAccount.text = "연결 대상: [$pName - $sName]"
                    binding.tvServerStatus.text = "🌐 서버 통신: 🔴 연결 실패 (서버 응답 없음)"
                    if (showToast) {
                        Toast.makeText(activity, "❌ file2sheet.cloud 서버 응답이 없습니다.", Toast.LENGTH_SHORT).show()
                    }
                }
            }
            return
        }

        statusCheckJob = scope.launch {
            val ping = if (!showToast && ApiClient.hasRecentServerSuccess(25_000L)) {
                cloud.sheetbot.agent.user.PingResult(
                    isOnline = true,
                    latencyMs = ApiClient.lastServerLatencyMs,
                    connectedHost = ApiClient.lastConnectedHost
                )
            } else {
                withContext(Dispatchers.IO) { ApiClient.pingServer() }
            }
            if (activity.isFinishing || activity.isDestroyed) return@launch
            val email = prefs.userEmail ?: ""
            val paired = prefs.isPaired && email.isNotBlank()

            if (ping.isOnline) {
                consecutivePingFailures = 0
                if (paired) {
                    binding.cardStatus.setBackgroundResource(R.drawable.bg_card_connected)
                    binding.tvStatusTitle.text = "🟢 시트봇 정상 작동 중"
                    binding.tvConnectedAccount.text = "연결된 계정: $email"
                } else {
                    binding.cardStatus.setBackgroundResource(R.drawable.bg_card_unpaired)
                    binding.tvStatusTitle.text = "⚠️ 미연동 상태 (서버 정상)"
                    binding.tvConnectedAccount.text = "연결된 계정: 미연동 (휴대폰 번호 또는 구글/QR 인증 필요)"
                }
                binding.tvServerStatus.text = "🌐 서버 통신: 🟢 정상 (${ping.latencyMs}ms)"

                if (showToast) {
                    Toast.makeText(activity, "✅ sheetbot.cloud 서버 통신 정상 (${ping.latencyMs}ms)", Toast.LENGTH_SHORT).show()
                }
            } else {
                val hasNet = withContext(Dispatchers.IO) { ApiClient.verifyInternetConnectivity() }
                if (activity.isFinishing || activity.isDestroyed) return@launch
                if (!hasNet) {
                    binding.cardStatus.setBackgroundResource(R.drawable.bg_card_unpaired)
                    binding.tvStatusTitle.text = "🟡 스마트폰 네트워크 대기 중"
                    binding.tvConnectedAccount.text = if (paired) "연결된 계정: $email" else "연결된 계정: 미연동"
                    binding.tvServerStatus.text = "🌐 서버 통신: 🟡 기기 인터넷 연결 확인 중"
                    if (showToast) {
                        Toast.makeText(activity, "⚠️ 스마트폰 인터넷 연결을 확인해 주세요.", Toast.LENGTH_SHORT).show()
                    }
                    return@launch
                }

                consecutivePingFailures++
                if (consecutivePingFailures < 2 && !showToast) {
                    binding.tvServerStatus.text = "🌐 서버 통신: 🟡 연결 재확인 중 (sheetbot.cloud)"
                    delay(10_000L)
                    val recheck = withContext(Dispatchers.IO) { ApiClient.pingServer() }
                    if (activity.isFinishing || activity.isDestroyed) return@launch
                    if (recheck.isOnline) {
                        consecutivePingFailures = 0
                        if (paired) {
                            binding.cardStatus.setBackgroundResource(R.drawable.bg_card_connected)
                            binding.tvStatusTitle.text = "🟢 시트봇 정상 작동 중"
                            binding.tvConnectedAccount.text = "연결된 계정: $email"
                        } else {
                            binding.cardStatus.setBackgroundResource(R.drawable.bg_card_unpaired)
                            binding.tvStatusTitle.text = "⚠️ 미연동 상태 (서버 정상)"
                            binding.tvConnectedAccount.text = "연결된 계정: 미연동 (휴대폰 번호 또는 구글/QR 인증 필요)"
                        }
                        binding.tvServerStatus.text = "🌐 서버 통신: 🟢 정상 (${recheck.latencyMs}ms)"
                        return@launch
                    }
                    consecutivePingFailures++
                }

                binding.cardStatus.setBackgroundResource(R.drawable.bg_card_unpaired)
                binding.tvStatusTitle.text = "🔴 시트봇 서버 응답 없음 (연결 끊김)"
                binding.tvConnectedAccount.text = if (paired) "연결된 계정: $email" else "연결된 계정: 미연동"
                binding.tvServerStatus.text = "🌐 서버 통신: 🔴 연결 실패 (서버 응답 없음 · 자동 재시도)"

                if (showToast) {
                    Toast.makeText(activity, "❌ sheetbot.cloud 서버 응답이 없습니다.", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    fun updateStatusDetailsVisibility(hidden: Boolean) {
        binding.layoutStatusDetails.visibility = if (hidden) View.GONE else View.VISIBLE
        binding.btnToggleStatusDetails.text = if (hidden) "▼" else "▲"
    }

    /**
     * 📋 스마트 통합 할 일 허브 실시간 미완료 과업 뱃지 갱신 (시트봇 + 파일투시트 통합, TasksActivity와 100% 동일 기준)
     * - 반드시 status="ALL"로 조회하여 한쪽(파투/시트봇)에서 이미 DONE 처리된 항목을 PENDING에서 정확히 제외합니다.
     */
    fun refreshTasksBadge(userEmail: String) {
        // 1. 직전 TasksActivity가 계산한 정확한 건수가 있으면 0.01초 즉시 UI 선반영
        val cachePrefs = activity.getSharedPreferences("sheetbot_tasks_cache", android.content.Context.MODE_PRIVATE)
        if (cachePrefs.contains("last_exact_pending_count")) {
            val cachedCount = cachePrefs.getInt("last_exact_pending_count", 0)
            applyTasksBadgeUi(cachedCount)
        }

        scope.launch(Dispatchers.IO) {
            val ftsPhone = prefs.ftsPhoneNumber
            val ftsProjectId = prefs.ftsProjectId
            val hasFts = prefs.isFtsPaired || !ftsPhone.isNullOrBlank() || !ftsProjectId.isNullOrBlank()

            val sbResult = if (userEmail.isNotBlank() || !ftsPhone.isNullOrBlank()) {
                ApiClient.fetchTasks(
                    userEmail = userEmail,
                    status = "ALL",
                    phoneNumber = ftsPhone,
                    projectId = ftsProjectId,
                    skipFts = hasFts
                )
            } else {
                null
            }
            val ftsResult = if (hasFts) {
                FileToSheetClient.fetchFtsTasks(prefs, "ALL")
            } else {
                null
            }

            val anySuccess = (sbResult?.success == true) || (ftsResult?.success == true)
            val dismissedKeys = cachePrefs.getStringSet("dismissed_task_keys", emptySet()) ?: emptySet()
            val localDoneKeys = cachePrefs.getStringSet("done_task_keys", emptySet()) ?: emptySet()

            fun normalizeKey(title: String): String =
                title.replace("\uFFFD", "")
                    .replace(Regex("^\\[[^\\]]+\\]\\s*"), "")
                    .replace(Regex("[^가-힣a-zA-Z0-9]"), "")
                    .lowercase()

            val allCandidates = (sbResult?.tasks ?: emptyList()) + (ftsResult?.tasks ?: emptyList())
            val serverDoneKeys = mutableSetOf<String>()
            for (t in allCandidates) {
                if (t.status == "DONE" && t.title.isNotBlank()) {
                    val key = normalizeKey(t.title)
                    if (key.isNotEmpty()) serverDoneKeys.add(key)
                }
            }

            val mergedPendingKeys = mutableSetOf<String>()
            for (t in allCandidates) {
                if (t.status != "PENDING" || t.title.isBlank()) continue
                val key = normalizeKey(t.title)
                if (key.isEmpty()) continue
                if (dismissedKeys.contains(key) || localDoneKeys.contains(key) || serverDoneKeys.contains(key)) continue
                mergedPendingKeys.add(key)
            }

            val count = mergedPendingKeys.size
            if (anySuccess) {
                cachePrefs.edit().putInt("last_exact_pending_count", count).apply()
            }

            withContext(Dispatchers.Main) {
                if (!activity.isFinishing && !activity.isDestroyed && anySuccess) {
                    applyTasksBadgeUi(count)
                }
            }
        }
    }

    private fun applyTasksBadgeUi(count: Int) {
        if (count > 0) {
            binding.tvTasksHubBadge.text = "대기 ${count}건 ›"
            binding.tvTasksHubBadge.backgroundTintList =
                android.content.res.ColorStateList.valueOf(Color.parseColor("#B45309")) // Amber
            binding.tvTasksHubSubtitle.text = "현재 진행해야 할 후속 과업이 ${count}건 있습니다."
        } else {
            binding.tvTasksHubBadge.text = "완료됨 ✓"
            binding.tvTasksHubBadge.backgroundTintList =
                android.content.res.ColorStateList.valueOf(Color.parseColor("#047857")) // Emerald
            binding.tvTasksHubSubtitle.text = "모든 후속 조치 및 할 일이 완료되었습니다."
        }
    }

    /**
     * ⚡ 파일투시트 통합 워크스페이스 카드 실시간 요약 뱃지 갱신 (전체 프로젝트 · 시트 · 결재 대기 수)
     */
    fun refreshFtsWorkspaceSummary() {
        val phone = prefs.ftsPhoneNumber?.replace("[^0-9]".toRegex(), "").orEmpty()
        if (phone.length < 10 && !prefs.isFtsPaired) return

        scope.launch(Dispatchers.IO) {
            try {
                val res = FileToSheetClient.fetchAllWorkspaceProjects(
                    phoneNumber = phone,
                    targetProjectId = prefs.ftsProjectId,
                    targetSheetName = null
                )
                if (!res.success || res.projects.isEmpty()) return@launch

                val projCount = res.projects.size
                val sheetCount = res.projects.sumOf { it.sheets.size }
                val totalRows = res.projects.sumOf { it.totalRows }
                val pendingApprovals = res.projects.sumOf { p -> p.sheets.sumOf { s -> s.pendingCount } }

                withContext(Dispatchers.Main) {
                    if (!activity.isFinishing && !activity.isDestroyed) {
                        binding.cardFtsWorkspace.findViewWithTag<android.widget.TextView>("tvFtsWorkspaceSubtitle")?.text =
                            "전체 프로젝트 ${projCount}개 · 시트 ${sheetCount}개 (총 ${totalRows}건) · 결재 대기 ${pendingApprovals}건"
                        binding.cardFtsWorkspace.findViewWithTag<android.widget.TextView>("tvFtsWorkspaceBadge")?.text =
                            "프로젝트 ${projCount}개 ›"
                    }
                }
            } catch (_: Exception) {
            }
        }
    }

    /**
     * 연동/미연동 상태에 따른 상태 카드 및 관련 뷰 가시성/스타일 갱신
     */
    fun updateCardStatus(isPaired: Boolean, email: String?) {
        updateStatusDetailsVisibility(prefs.isStatusDetailsHidden)

        val isFts = prefs.isDestinationFileToSheet && prefs.isFtsPaired

        if (isFts) {
            val pName = prefs.ftsProjectName ?: "File to Sheet"
            val sName = prefs.ftsSheetName ?: "기본 시트"
            binding.tvStatusTitle.text = "🟡 [File to Sheet] 연결 확인 중..."
            binding.tvConnectedAccount.text = "연결 대상: [$pName - $sName]"
            binding.tvServerStatus.text = "🌐 서버 통신: 🟡 확인 중 (file2sheet.cloud)"
            binding.btnRefreshServerStatus.visibility = View.VISIBLE
            binding.btnToggleStatusDetails.visibility = View.VISIBLE
            binding.cardTasksHub.visibility = if (prefs.hiddenCardKeys.contains("cardTasksHub")) View.GONE else View.VISIBLE
            binding.cardFtsWorkspace.visibility = if (prefs.hiddenCardKeys.contains("cardFtsWorkspace")) View.GONE else View.VISIBLE
            checkServerAndQueueStatus(showToast = false)
            refreshTasksBadge(email ?: "")
            refreshFtsWorkspaceSummary()
        } else if (isPaired && !email.isNullOrBlank()) {
            binding.tvStatusTitle.text = "🟡 시트봇 서버 연결 확인 중..."
            binding.tvConnectedAccount.text = "연결된 계정: $email"
            binding.tvServerStatus.text = "🌐 서버 통신: 🟡 확인 중 (sheetbot.cloud)"
            binding.btnRefreshServerStatus.visibility = View.VISIBLE
            binding.btnToggleStatusDetails.visibility = View.VISIBLE
            binding.cardTasksHub.visibility = if (prefs.hiddenCardKeys.contains("cardTasksHub")) View.GONE else View.VISIBLE
            binding.cardFtsWorkspace.visibility = if (prefs.hiddenCardKeys.contains("cardFtsWorkspace")) View.GONE else View.VISIBLE
            checkServerAndQueueStatus(showToast = false)
            refreshTasksBadge(email)
            refreshFtsWorkspaceSummary()
        } else {
            binding.cardStatus.setBackgroundResource(R.drawable.bg_card_unpaired)
            binding.tvStatusTitle.text = "⚠️ 미연동 상태"
            binding.tvConnectedAccount.text = "연결된 계정: 미연동 (휴대폰 번호 또는 구글/QR 인증 필요)"
            binding.tvServerStatus.text = "🌐 서버 통신: 🟡 확인 중..."
            binding.btnRefreshServerStatus.visibility = View.VISIBLE
            binding.btnToggleStatusDetails.visibility = View.VISIBLE
            binding.cardTasksHub.visibility = if (prefs.hiddenCardKeys.contains("cardTasksHub")) View.GONE else View.VISIBLE
            binding.cardFtsWorkspace.visibility = if (prefs.hiddenCardKeys.contains("cardFtsWorkspace")) View.GONE else View.VISIBLE
            checkServerAndQueueStatus(showToast = false)
        }

        // 🛍️ 시트봇 스토어 보관 상태 존중 (보관 시 홈 화면에서 안전하게 숨김)
        if (prefs.hiddenCardKeys.contains("cardStatus")) {
            binding.cardStatus.visibility = View.GONE
        }
    }
}
