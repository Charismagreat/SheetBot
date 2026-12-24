package cloud.sheetbot.agent.user.card

import android.app.Activity
import android.content.Context
import android.content.ClipboardManager
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.view.View
import android.widget.EditText
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import com.google.android.gms.auth.api.signin.GoogleSignIn
import com.google.android.gms.auth.api.signin.GoogleSignInClient
import com.google.android.gms.common.api.ApiException
import cloud.sheetbot.agent.user.ApiClient
import cloud.sheetbot.agent.user.AppPreferences
import cloud.sheetbot.agent.user.FileToSheetClient
import cloud.sheetbot.agent.user.KeepAliveService
import cloud.sheetbot.agent.user.R
import cloud.sheetbot.agent.user.TtsManager
import cloud.sheetbot.agent.user.databinding.ActivityMainBinding
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject

/**
 * 🔗 시트봇 계정 연동 및 페어링 전담 컨트롤러
 *
 * - Google 원클릭 로그인 연동 및 SHA-1 불일치 자동 폴백
 * - 기기 시스템 구글 계정 선택기 연동 (AccountManager)
 * - 구글 이메일 직접 입력 1초 간편 연동 다이얼로그
 * - QR 코드 카메라 스캔 파싱 및 PIN 코드 수동 페어링
 * - 페어링 성공 시 KeepAlive 백그라운드 서비스 기동 및 UI 동기화
 */
class AccountPairingController(
    private val activity: AppCompatActivity,
    private val binding: ActivityMainBinding,
    private val prefs: AppPreferences,
    private val scope: CoroutineScope,
    private val googleSignInClient: GoogleSignInClient,
    private val launchGoogleSignIn: (Intent) -> Unit,
    private val launchAccountPicker: (Intent) -> Unit,
    private val launchQrScan: () -> Unit,
    private val onPairingSuccess: (email: String) -> Unit,
    private val onUnlinkSuccess: () -> Unit,
    private val addLogItem: (title: String, detail: String, success: Boolean) -> Unit
) {
    private var activeAuthDialog: AlertDialog? = null
    private var activeCodeInput: EditText? = null

    private fun dismissActiveAuthDialog() {
        try {
            activeAuthDialog?.takeIf { it.isShowing }?.dismiss()
        } catch (_: Throwable) {}
        activeAuthDialog = null
        activeCodeInput = null
    }

    /**
     * 🔄 다른 앱(문자 메시지, 이메일, 브라우저 등)으로 화면을 전환했다가 돌아왔을 때
     * 닫혔거나 재생성된 인증번호/핀코드 모달창을 입력값 그대로 즉시 복원하고 클립보드 6자리 인증번호를 자동 감지
     */
    fun onResume() {
        try {
            val modalType = prefs.pendingAuthModalType
            val savedTs = prefs.pendingAuthTimestamp
            val now = System.currentTimeMillis()

            // 10분(600초) 이내에 진행 중이던 인증 모달이 있으면 자동 복원
            if (!modalType.isNullOrBlank() && (now - savedTs) in 0..600_000L) {
                val isShowing = activeAuthDialog?.isShowing == true
                if (!isShowing) {
                    val savedTarget = prefs.pendingAuthPhoneOrEmail ?: ""
                    val savedCode = prefs.pendingAuthCode ?: ""
                    when (modalType) {
                        "PHONE_VERIFY" -> {
                            if (savedTarget.isNotBlank()) {
                                showVerifyCodeDialog(savedTarget, savedCode)
                            } else {
                                showPhoneAuthDialog()
                            }
                        }
                        "PHONE_REQUEST" -> showPhoneAuthDialog(savedTarget)
                        "MANUAL_PIN" -> showManualPinDialog(savedTarget, savedCode)
                    }
                }
                // 클립보드에 복사해 온 6자리 숫자가 있고 입력창이 비어있으면 자동 채움
                tryAutoFillCodeFromClipboard()
            } else if (!modalType.isNullOrBlank()) {
                prefs.clearPendingAuthModal()
            }
        } catch (e: Throwable) {
            android.util.Log.w("AccountPairing", "onResume auth modal restore guard: ${e.message}")
        }
    }

    private fun tryAutoFillCodeFromClipboard() {
        try {
            val targetInput = activeCodeInput ?: return
            if (targetInput.text?.toString()?.trim()?.length == 6) return
            val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
            val clip = clipboard.primaryClip ?: return
            if (clip.itemCount <= 0) return
            val clipText = clip.getItemAt(0).text?.toString()?.trim() ?: return
            val match = Regex("\\b(\\d{6})\\b").find(clipText)
            if (match != null) {
                val code = match.groupValues[1]
                targetInput.setText(code)
                targetInput.setSelection(code.length)
                prefs.pendingAuthCode = code
            }
        } catch (_: Throwable) {}
    }

    fun setup() {
        // 📱 휴대폰 번호로 1초 시작 (SMS 인증문자)
        binding.btnPhoneSignIn.setOnClickListener {
            showPhoneAuthDialog()
        }

        // Google 원클릭 로그인 버튼 (v1.8.0 / v2.0.1 무중단 연동 강화)
        binding.btnGoogleSignIn.setOnClickListener {
            startGoogleSignIn()
        }
        binding.btnGoogleSignIn.setOnLongClickListener {
            showManualEmailPairDialog()
            true
        }

        // 1. QR 코드 스캔 버튼
        binding.btnScanQr.setOnClickListener {
            launchQrScan()
        }

        // 2. 수동 6자리 핀코드 입력 버튼
        binding.btnManualPin.setOnClickListener {
            showManualPinDialog()
        }

        // 5. 계정 삭제 버튼 (화면 최하단 Danger Zone)
        binding.btnUnlink.setOnClickListener {
            showUnlinkConfirmDialog()
        }
    }

    fun showUnlinkConfirmDialog() {
        AlertDialog.Builder(activity)
            .setTitle("전체 기기 연동 초기화")
            .setMessage("연동된 시트봇(구글)과 파투(파일투시트) 계정을 모두 로그아웃하고 기기 연결을 초기화하시겠습니까?\n초기화 시 실시간 연동이 모두 중지됩니다.")
            .setPositiveButton("초기화") { _, _ ->
                val emailToUnlink = prefs.userEmail
                if (!emailToUnlink.isNullOrBlank() && !emailToUnlink.endsWith("@filetosheet.cloud")) {
                    scope.launch {
                        ApiClient.unlinkDevice(emailToUnlink, "${Build.MANUFACTURER} ${Build.MODEL}")
                    }
                }
                try { googleSignInClient.signOut() } catch (_: Throwable) {}
                prefs.clear()
                KeepAliveService.stop(activity)
                onUnlinkSuccess()
                Toast.makeText(activity, "전체 연동이 정상적으로 초기화되었습니다.", Toast.LENGTH_SHORT).show()
            }
            .setNegativeButton("취소", null)
            .show()
    }

    /**
     * 🚪 시트봇(구글 시트) 단독 로그아웃 다이얼로그 (파투 대장 연결 유지)
     */
    fun showGoogleLogoutConfirmDialog() {
        val currentEmail = prefs.userEmail?.takeIf { !it.endsWith("@filetosheet.cloud") } ?: ""
        val keepFtsMsg = if (prefs.isFtsPaired) {
            "\n파투(파일투시트) 대장 연결은 그대로 유지되며 파투 전용으로 전환됩니다."
        } else {
            "\n로그아웃 시 구글 시트 실시간 연동이 중지됩니다."
        }
        AlertDialog.Builder(activity)
            .setTitle("시트봇(구글) 로그아웃")
            .setMessage("구글 시트 대장 연동($currentEmail)을 로그아웃하시겠습니까?$keepFtsMsg")
            .setPositiveButton("로그아웃") { _, _ ->
                if (currentEmail.isNotBlank()) {
                    scope.launch {
                        ApiClient.unlinkDevice(currentEmail, "${Build.MANUFACTURER} ${Build.MODEL}")
                    }
                }
                try { googleSignInClient.signOut() } catch (_: Throwable) {}
                prefs.clearGoogleAccountPairing()
                if (!prefs.isFtsPaired) {
                    KeepAliveService.stop(activity)
                }
                onUnlinkSuccess()
                addLogItem("🚪 시트봇 로그아웃", "구글 시트 대장 연동이 해제되었습니다.", false)
                Toast.makeText(activity, "시트봇(구글) 로그아웃이 완료되었습니다.", Toast.LENGTH_SHORT).show()
            }
            .setNegativeButton("취소", null)
            .show()
    }

    /**
     * 🚪 파투(파일투시트) 단독 로그아웃 다이얼로그 (구글 시트 대장 연결 유지)
     */
    fun showFtsLogoutConfirmDialog() {
        val keepGoogleMsg = if (prefs.hasGoogleAccount) {
            "\n시트봇(구글 시트) 대장 연결은 그대로 유지됩니다."
        } else {
            "\n로그아웃 시 파투 실시간 연동이 중지됩니다."
        }
        AlertDialog.Builder(activity)
            .setTitle("파투(파일투시트) 로그아웃")
            .setMessage("파투 대장 연동을 로그아웃하시겠습니까?$keepGoogleMsg")
            .setPositiveButton("로그아웃") { _, _ ->
                prefs.clearFtsPairing()
                if (!prefs.hasGoogleAccount) {
                    KeepAliveService.stop(activity)
                }
                onUnlinkSuccess()
                addLogItem("🚪 파투 로그아웃", "파투(파일투시트) 연동이 해제되었습니다.", false)
                Toast.makeText(activity, "파투(파일투시트) 로그아웃이 완료되었습니다.", Toast.LENGTH_SHORT).show()
            }
            .setNegativeButton("취소", null)
            .show()
    }

    fun startGoogleSignIn() {
        try {
            val signInIntent = googleSignInClient.signInIntent
            launchGoogleSignIn(signInIntent)
        } catch (e: Exception) {
            launchAccountPickerOrManualDialog("기기 계정 선택창으로 즉시 전환합니다.")
        }
    }

    fun handleGoogleSignInResult(data: Intent?) {
        val task = GoogleSignIn.getSignedInAccountFromIntent(data)
        try {
            val account = task.getResult(ApiException::class.java)
            val email = account?.email
            val idToken = account?.idToken
            if (!email.isNullOrBlank()) {
                handleGoogleSignInSuccess(idToken, email)
            } else {
                launchAccountPickerOrManualDialog("구글 계정 이메일을 가져올 수 없어 기기 계정 선택창으로 전환합니다.")
            }
        } catch (e: ApiException) {
            android.util.Log.w("AccountPairing", "Google sign-in exception: statusCode=${e.statusCode}")
            if (e.statusCode == 12501) { // 사용자 단순 취소
                Toast.makeText(activity, "구글 로그인이 취소되었습니다.", Toast.LENGTH_SHORT).show()
            } else {
                launchAccountPickerOrManualDialog("스마트폰 구글 계정을 선택하거나 이메일을 확인해 주세요.")
            }
        }
    }

    fun handleAccountPickerResult(resultCode: Int, data: Intent?) {
        if (resultCode == Activity.RESULT_OK && data != null) {
            val email = data.getStringExtra(android.accounts.AccountManager.KEY_ACCOUNT_NAME)
            if (!email.isNullOrBlank()) {
                handleGoogleSignInSuccess(null, email)
                return
            }
        }
        showManualEmailPairDialog()
    }

    fun launchAccountPickerOrManualDialog(guideMsg: String? = null) {
        if (!guideMsg.isNullOrBlank()) {
            Toast.makeText(activity, guideMsg, Toast.LENGTH_LONG).show()
        }
        try {
            val intent = android.accounts.AccountManager.newChooseAccountIntent(
                null,
                null,
                arrayOf("com.google"),
                false,
                null,
                null,
                null,
                null
            )
            launchAccountPicker(intent)
        } catch (_: Exception) {
            showManualEmailPairDialog()
        }
    }

    /**
     * 구글 계정 이메일 직접 입력 간편 연동 다이얼로그 (v2.0.1)
     */
    fun showManualEmailPairDialog(initialEmail: String = "") {
        val input = EditText(activity).apply {
            hint = "example@gmail.com"
            setText(initialEmail)
            inputType = android.text.InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS or android.text.InputType.TYPE_CLASS_TEXT
            setPadding(50, 40, 50, 40)
        }
        AlertDialog.Builder(activity)
            .setTitle("구글 계정 이메일로 1초 연동")
            .setMessage("시트봇(SheetBot) 대시보드에서 사용하는 구글 이메일을 입력해 주세요.\n(SHA-1 지문 등록 없이도 1초 만에 즉시 연동됩니다)")
            .setView(input)
            .setPositiveButton("즉시 연동") { _, _ ->
                val email = input.text.toString().trim()
                if (email.contains("@")) {
                    handleGoogleSignInSuccess(null, email)
                } else {
                    Toast.makeText(activity, "올바른 구글 이메일 형식을 입력해 주세요.", Toast.LENGTH_SHORT).show()
                }
            }
            .setNegativeButton("취소", null)
            .show()
    }


    fun handleQrScanResult(contents: String) {
        val trimmed = contents.trim()

        // ⚡ 파일투시트(FileToSheet) 직결 QR코드인지 선제 판별
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
            try {
                val json = org.json.JSONObject(trimmed)
                val service = json.optString("service")
                if (service.equals("FileToSheet", ignoreCase = true)) {
                    handleFtsQrScan(json)
                    return
                }
            } catch (_: Exception) {}
        }

        val parsed = parseQrContents(contents)
        if (parsed != null) {
            val (email, token, pinCode) = parsed
            performPairing(email, token = token, pinCode = pinCode)
        } else {
            AlertDialog.Builder(activity)
                .setTitle("잘못된 QR코드")
                .setMessage("시트봇 또는 파일투시트 전용 QR코드가 아닙니다.\n화면의 QR코드를 다시 확인해 주세요.")
                .setPositiveButton("확인", null)
                .show()
        }
    }

    /**
     * ⚡ 파일투시트(FileToSheet) 모바일 직결 페어링 검증 및 저장
     */
    fun handleFtsQrScan(json: org.json.JSONObject) {
        val token = json.optString("token")
        val rawEndpoint = json.optString("endpoint")
        val endpoint = FileToSheetClient.normalizeEndpoint(rawEndpoint, token)
        val sheetName = json.optString("sheetName")
        val projectName = json.optString("projectName")
        val projectId = json.optString("projectId")

        if (token.isBlank() || endpoint.isBlank()) {
            Toast.makeText(activity, "유효하지 않은 파일투시트 QR코드 정보입니다.", Toast.LENGTH_LONG).show()
            return
        }

        CardInlineLoadingHelper.show(
            container = binding.layoutUnpairedControls,
            message = "⚡ 파일투시트 연결 상태를 검증하고 있습니다..."
        )

        scope.launch {
            val result = FileToSheetClient.verifyPairing(endpoint)
            withContext(Dispatchers.Main) {
                CardInlineLoadingHelper.hide(binding.layoutUnpairedControls)
                if (result.success && result.valid) {
                    val sName = result.sheetName.ifBlank { sheetName }
                    val pName = result.projectName.ifBlank { projectName }
                    val pId = result.projectId.ifBlank { projectId }
                    val effectiveEndpoint = result.endpoint.ifBlank { endpoint }

                    prefs.ftsToken = result.token.ifBlank { token }
                    prefs.ftsEndpoint = effectiveEndpoint
                    prefs.ftsSheetName = sName
                    prefs.ftsProjectName = pName
                    prefs.ftsProjectId = pId
                    prefs.uploadDestination = if (prefs.hasGoogleAccount) {
                        AppPreferences.DESTINATION_BOTH
                    } else {
                        AppPreferences.DESTINATION_FILE_TO_SHEET
                    }
                    prefs.isPaired = true
                    if (prefs.userEmail.isNullOrBlank()) {
                        prefs.userEmail = "fts_${pName.replace(' ', '_')}@filetosheet.cloud"
                    }

                    AlertDialog.Builder(activity)
                        .setTitle("🎉 파일투시트 연동 성공")
                        .setMessage("연결 프로젝트: [${pName}]\n대상 시트: [${sName}]\n\n모바일 에이전트와 파일투시트가 성공적으로 직결되었습니다!\n이제 촬영하는 영수증과 사진이 파일투시트 시트로 즉시 전송됩니다.")
                        .setPositiveButton("확인", null)
                        .show()

                    Toast.makeText(activity, "연결 성공: [$sName] 시트에 연결됨", Toast.LENGTH_LONG).show()
                    addLogItem("⚡ FTS 연동", "$sName ($pName)", true)
                    onPairingSuccess(sName)
                } else {
                    val err = result.error ?: "유효하지 않거나 만료된 토큰입니다."
                    AlertDialog.Builder(activity)
                        .setTitle("파일투시트 연동 실패")
                        .setMessage("파일투시트 서버와의 검증에 실패했습니다.\n오류: $err")
                        .setPositiveButton("확인", null)
                        .show()
                    addLogItem("⚡ FTS 실패", err, false)
                }
            }
        }
    }

    fun parseQrContents(contents: String): Triple<String, String?, String?>? {
        val trimmed = contents.trim()

        // 1. JSON 형태 (대시보드 SheetBot Agent2 규격)
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
            try {
                val json = org.json.JSONObject(trimmed)
                val email = json.optString("userEmail", json.optString("email", ""))
                val token = json.optString("token").takeIf { it.isNotBlank() }
                val pinCode = json.optString("pinCode").takeIf { it.isNotBlank() }
                val sid = json.optString("visitorSessionId", json.optString("sid", "")).takeIf { it.isNotBlank() }
                if (!sid.isNullOrBlank()) {
                    prefs.visitorSessionId = sid
                }
                if (email.isNotBlank()) {
                    return Triple(email, token, pinCode)
                }
            } catch (e: Exception) {
                android.util.Log.w("UserMainActivity", "QR JSON 파싱 오류: ${e.message}")
            }
        }

        // 2. URI 형태
        try {
            val uri = Uri.parse(trimmed)
            val scheme = uri.scheme
            val host = uri.host
            val sid = (uri.getQueryParameter("sid") ?: uri.getQueryParameter("visitorSessionId"))?.takeIf { it.isNotBlank() }
            if (!sid.isNullOrBlank()) {
                prefs.visitorSessionId = sid
            }

            if (scheme == "sheetbot" && host == "pair") {
                val email = uri.getQueryParameter("email") ?: return null
                val token = uri.getQueryParameter("token")
                val pin = uri.getQueryParameter("pin")
                return Triple(email, token, pin)
            }

            if (trimmed.contains("sheetbot.cloud") || trimmed.contains("/pair")) {
                val email = uri.getQueryParameter("email")
                val token = uri.getQueryParameter("token")
                val pin = uri.getQueryParameter("pin")
                if (!email.isNullOrBlank()) return Triple(email, token, pin)
            }
        } catch (_: Exception) {}

        return null
    }

    fun showManualPinDialog(initialEmail: String = "", initialPin: String = "") {
        dismissActiveAuthDialog()
        val dialogView = activity.layoutInflater.inflate(R.layout.dialog_manual_pin, null)
        val etEmail = dialogView.findViewById<EditText>(R.id.etDialogEmail)
        val etPin = dialogView.findViewById<EditText>(R.id.etDialogPin)

        val prefillEmail = initialEmail.ifBlank { prefs.pendingAuthPhoneOrEmail ?: (prefs.userEmail ?: "") }
        val prefillPin = initialPin.ifBlank { prefs.pendingAuthCode ?: "" }
        etEmail.setText(prefillEmail)
        etPin.setText(prefillPin)

        prefs.savePendingAuthModal("MANUAL_PIN", prefillEmail, prefillPin)

        val watcher = object : android.text.TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: android.text.Editable?) {
                prefs.savePendingAuthModal(
                    "MANUAL_PIN",
                    etEmail.text?.toString()?.trim() ?: "",
                    etPin.text?.toString()?.trim() ?: ""
                )
            }
        }
        etEmail.addTextChangedListener(watcher)
        etPin.addTextChangedListener(watcher)

        val dialog = AlertDialog.Builder(activity)
            .setTitle("6자리 핀코드로 연동")
            .setView(dialogView)
            .setCancelable(false)
            .setPositiveButton("연동하기", null)
            .setNegativeButton("취소") { d, _ ->
                prefs.clearPendingAuthModal()
                activeAuthDialog = null
                activeCodeInput = null
                d.dismiss()
            }
            .create()

        dialog.setCanceledOnTouchOutside(false)
        dialog.show()
        activeAuthDialog = dialog
        activeCodeInput = etPin

        dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
            val email = etEmail.text.toString().trim()
            val pin = etPin.text.toString().trim()
            if (email.isBlank() || pin.isBlank()) {
                Toast.makeText(activity, "이메일과 6자리 핀코드를 모두 입력해 주세요.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            prefs.savePendingAuthModal("MANUAL_PIN", email, pin)
            performPairing(email, pinCode = pin, onResultDialogClose = {
                prefs.clearPendingAuthModal()
                dismissActiveAuthDialog()
            })
        }
    }

    fun performPairing(
        email: String,
        token: String? = null,
        pinCode: String? = null,
        onResultDialogClose: (() -> Unit)? = null
    ) {
        CardInlineLoadingHelper.show(
            container = binding.layoutUnpairedControls,
            message = "🔐 시트봇 계정 페어링을 진행하고 있습니다..."
        )
        scope.launch {
            val result = withTimeoutOrNull(8000L) {
                ApiClient.pairDevice(email, token, pinCode)
            }
            CardInlineLoadingHelper.hide(binding.layoutUnpairedControls)

            if (result == null) {
                AlertDialog.Builder(activity)
                    .setTitle("통신 시간 초과")
                    .setMessage("서버 응답이 8초 이상 지연되었습니다.\n네트워크 연결을 확인하신 후 다시 시도해 주세요.")
                    .setPositiveButton("확인", null)
                    .show()
                return@launch
            }

            if (result.success) {
                onResultDialogClose?.invoke()
                prefs.clearPendingAuthModal()
                if (prefs.userEmail != email) {
                    prefs.clearSheetBindingsCache()
                }
                prefs.userEmail = email
                prefs.uploadDestination = if (prefs.isFtsPaired) {
                    AppPreferences.DESTINATION_BOTH
                } else {
                    AppPreferences.DESTINATION_GOOGLE_SHEETS
                }
                prefs.isPaired = true
                if (!result.visitorSessionId.isNullOrBlank()) prefs.visitorSessionId = result.visitorSessionId
                if (!result.webhookUrl.isNullOrBlank()) prefs.webhookUrl = result.webhookUrl
                if (!result.fallbackWebhookUrl.isNullOrBlank()) prefs.fallbackWebhookUrl = result.fallbackWebhookUrl
                if (!result.heartbeatUrl.isNullOrBlank()) prefs.heartbeatUrl = result.heartbeatUrl
                if (!result.fallbackHeartbeatUrl.isNullOrBlank()) prefs.fallbackHeartbeatUrl = result.fallbackHeartbeatUrl
                if (!result.deviceToken.isNullOrBlank()) prefs.deviceToken = result.deviceToken

                KeepAliveService.start(activity)
                onPairingSuccess(email)

                AlertDialog.Builder(activity)
                    .setTitle("🎉 시트봇 에이전트 연동 성공!")
                    .setMessage("${email} 계정과의 구글 시트 1:1 연동이 완료되었습니다.\n\n• 스마트폰으로 수신된 고객 문자가 구글 시트에 실시간 기록됩니다.\n• 구글 시트에서 0원 문자 일괄 발송이 가능합니다.")
                    .setPositiveButton("확인", null)
                    .show()
            } else {
                AlertDialog.Builder(activity)
                    .setTitle("연동 실패")
                    .setMessage(result.error ?: "서버와의 통신에 실패했습니다.")
                    .setPositiveButton("확인", null)
                    .show()
            }
        }
    }

    /**
     * Google 원클릭 로그인 완료 시 시트봇 서버와 0초 자동 페어링 처리 (v1.8.0)
     */
    fun handleGoogleSignInSuccess(idToken: String?, email: String) {
        CardInlineLoadingHelper.show(
            container = binding.layoutUnpairedControls,
            message = "🔐 구글 계정($email)으로 시트봇 연동 중입니다...",
            triggerButton = binding.btnGoogleSignIn,
            loadingButtonText = "⏳ 구글 계정 연동 중..."
        )

        var detectedRefCode: String? = null
        try {
            val clipboard = activity.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            val clip = clipboard.primaryClip
            if (clip != null && clip.itemCount > 0) {
                val clipText = clip.getItemAt(0).text?.toString()?.trim() ?: ""
                if (clipText.contains("ref=")) {
                    detectedRefCode = clipText.substringAfter("ref=").substringBefore("&").substringBefore(" ").trim()
                } else if (clipText.length in 4..12 && !clipText.contains(" ") && !clipText.contains("\n")) {
                    detectedRefCode = clipText
                }
            }
        } catch (_: Exception) {}

        scope.launch {
            val result = withTimeoutOrNull(10000L) {
                ApiClient.pairWithGoogle(idToken, email, referralCode = detectedRefCode)
            }
            CardInlineLoadingHelper.hide(binding.layoutUnpairedControls, binding.btnGoogleSignIn)

            if (result == null) {
                AlertDialog.Builder(activity)
                    .setTitle("연동 시간 초과")
                    .setMessage("서버 응답이 10초 이상 지연되었습니다.\n네트워크 상태를 확인하신 후 다시 시도해 주세요.")
                    .setPositiveButton("확인", null)
                    .show()
                return@launch
            }

            if (result.success) {
                val finalEmail = result.userEmail ?: email
                val needsOAuth = result.requiresWorkspaceOAuth ||
                    (result.visitorSessionId.isNullOrBlank() && !finalEmail.equals("chachogreat@gmail.com", ignoreCase = true))

                if (prefs.userEmail != finalEmail || needsOAuth) {
                    prefs.clearSheetBindingsCache()
                }
                prefs.userEmail = finalEmail
                prefs.uploadDestination = if (prefs.isFtsPaired) {
                    AppPreferences.DESTINATION_BOTH
                } else {
                    AppPreferences.DESTINATION_GOOGLE_SHEETS
                }
                prefs.isPaired = true
                if (!result.visitorSessionId.isNullOrBlank()) prefs.visitorSessionId = result.visitorSessionId
                if (!result.webhookUrl.isNullOrBlank()) prefs.webhookUrl = result.webhookUrl
                if (!result.fallbackWebhookUrl.isNullOrBlank()) prefs.fallbackWebhookUrl = result.fallbackWebhookUrl
                if (!result.heartbeatUrl.isNullOrBlank()) prefs.heartbeatUrl = result.heartbeatUrl
                if (!result.fallbackHeartbeatUrl.isNullOrBlank()) prefs.fallbackHeartbeatUrl = result.fallbackHeartbeatUrl
                if (!result.deviceToken.isNullOrBlank()) prefs.deviceToken = result.deviceToken

                KeepAliveService.start(activity)
                onPairingSuccess(finalEmail)

                addLogItem("구글로그인", "$finalEmail 계정 자동 연동 성공", true)

                if (prefs.isTtsEnabled) {
                    TtsManager.speak(activity, "구글 계정으로 성공적으로 연동되었습니다.")
                }

                if (needsOAuth) {
                    val oauthUrl = result.oauthStartUrl
                        ?: "https://sheetbot.cloud/api/user/agent2/google-oauth/start?email=${Uri.encode(finalEmail)}"
                    AlertDialog.Builder(activity)
                        .setTitle("🔐 내 구글 드라이브 시트 생성 권한 동의")
                        .setMessage("${finalEmail} 계정이 연결되었습니다!\n\n본인의 구글 드라이브에 전용 시트(영수증, 명함, 문자 대장 등)를 생성하고 기록하려면 Google 드라이브/스프레드시트 권한 동의(1회)가 필요합니다.\n\n아래 버튼을 눌러 권한 동의를 완료하면 자동으로 앱으로 돌아옵니다.")
                        .setPositiveButton("🔑 Google 권한 동의하기 (10초)") { _, _ ->
                            startMobileBrowserGoogleOAuth(finalEmail, detectedRefCode, oauthUrl)
                        }
                        .setNegativeButton("나중에 하기", null)
                        .show()
                } else {
                    AlertDialog.Builder(activity)
                        .setTitle("🎉 Google 원클릭 연동 완료!")
                        .setMessage("${finalEmail} 계정으로 시트봇 에이전트가 0초 만에 연동되었습니다.\n\nPC 화면의 QR 코드를 스캔할 필요 없이 스마트폰 단독으로 연동이 완료되었습니다.\n지금부터 문자/통화/사진/링크가 내 구글 시트와 실시간 동기화됩니다.")
                        .setPositiveButton("시작하기", null)
                        .show()
                }
            } else {
                AlertDialog.Builder(activity)
                    .setTitle("구글 연동 실패")
                    .setMessage(result.error ?: "구글 계정 연동 처리에 실패했습니다.")
                    .setPositiveButton("확인", null)
                    .show()
            }
        }
    }

    /**
     * 🌐 모바일 브라우저를 통해 실제 Google Drive/Sheets OAuth 동의 플로우 실행 후 sheetbot://pair로 복귀
     */
    fun startMobileBrowserGoogleOAuth(
        emailHint: String? = null,
        referralCode: String? = null,
        overrideUrl: String? = null
    ) {
        try {
            val targetUrl = overrideUrl?.takeIf { it.isNotBlank() } ?: buildString {
                append("https://sheetbot.cloud/api/user/agent2/google-oauth/start")
                val params = mutableListOf<String>()
                if (!emailHint.isNullOrBlank()) params.add("email=${Uri.encode(emailHint.trim())}")
                if (!referralCode.isNullOrBlank()) params.add("ref=${Uri.encode(referralCode.trim())}")
                if (params.isNotEmpty()) {
                    append("?")
                    append(params.joinToString("&"))
                }
            }
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(targetUrl))
            activity.startActivity(intent)
        } catch (e: Exception) {
            Toast.makeText(activity, "브라우저를 열 수 없습니다: ${e.message}", Toast.LENGTH_LONG).show()
        }
    }

    /**
     * 📲 sheetbot://pair 딥링크 수신 시 0초 원터치 자동 연동 (v2.3.0)
     */
    fun handleDeepLinkUri(uri: Uri) {
        val scheme = uri.scheme
        val host = uri.host
        if (scheme == "sheetbot" && host == "pair") {
            val email = uri.getQueryParameter("email")
            val token = uri.getQueryParameter("token")
            val pin = uri.getQueryParameter("pin")
            val sid = (uri.getQueryParameter("sid") ?: uri.getQueryParameter("visitorSessionId"))?.takeIf { it.isNotBlank() }
            if (!sid.isNullOrBlank()) {
                prefs.visitorSessionId = sid
                prefs.clearSheetBindingsCache()
            }
            if (!email.isNullOrBlank()) {
                Toast.makeText(activity, "딥링크 원터치 페어링 진행 중: $email", Toast.LENGTH_SHORT).show()
                performPairing(email, token = token, pinCode = pin)
            }
        }
    }

    /**
     * 📱 휴대폰 번호로 1초 시작: SMS 인증번호 요청 및 검증 다이얼로그
     * - 다른 앱(문자 앱 등) 전환 후 복귀 시에도 절대 닫히지 않도록 영속 상태 보존 및 바깥 터치 닫힘 차단
     */
    fun showPhoneAuthDialog(initialPhone: String? = null) {
        dismissActiveAuthDialog()
        val startPhone = initialPhone?.takeIf { it.isNotBlank() }
            ?: prefs.pendingAuthPhoneOrEmail?.takeIf { it.isNotBlank() }
            ?: (prefs.ftsPhoneNumber ?: "")

        val input = EditText(activity).apply {
            hint = "010-0000-0000"
            inputType = android.text.InputType.TYPE_CLASS_PHONE
            setPadding(40, 30, 40, 30)
            setText(startPhone)
            setSelection(text.length)
        }

        prefs.savePendingAuthModal("PHONE_REQUEST", startPhone, "")
        input.addTextChangedListener(object : android.text.TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: android.text.Editable?) {
                if (prefs.pendingAuthModalType == "PHONE_REQUEST") {
                    prefs.savePendingAuthModal("PHONE_REQUEST", s?.toString()?.trim() ?: "", "")
                }
            }
        })

        val dialog = AlertDialog.Builder(activity)
            .setTitle("📱 휴대폰 번호로 1초 시작")
            .setMessage("휴대폰 번호를 입력하시면 인증번호 문자가 발송되며, [File to Sheet]에 회원 가입 및 2대 핵심 시트(영수증대장, 명함관리)가 0.1초 만에 자동 생성됩니다.")
            .setView(input)
            .setCancelable(false)
            .setPositiveButton("인증문자 받기", null)
            .setNegativeButton("취소") { d, _ ->
                prefs.clearPendingAuthModal()
                activeAuthDialog = null
                activeCodeInput = null
                d.dismiss()
            }
            .create()

        dialog.setCanceledOnTouchOutside(false)
        dialog.show()
        activeAuthDialog = dialog
        activeCodeInput = null

        val btnPositive = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
        btnPositive.setOnClickListener {
            val phone = input.text.toString().trim()
            val cleanPhone = phone.replace("[^0-9]".toRegex(), "")
            if (cleanPhone.length < 10 || !cleanPhone.startsWith("010")) {
                Toast.makeText(activity, "올바른 010 휴대폰 번호를 입력해 주세요.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            // 🚀 발송 요청 즉시 '6자리 인증번호 입력(PHONE_VERIFY)' 대기 상태로 선제 저장하여,
            // 사용자가 즉시 문자 앱으로 화면을 전환하더라도 복귀 시 6자리 입력창이 100% 유지되도록 보장
            prefs.savePendingAuthModal("PHONE_VERIFY", cleanPhone, "")
            btnPositive.isEnabled = false
            btnPositive.text = "발송 중..."
            CardInlineLoadingHelper.show(
                container = binding.layoutUnpairedControls,
                message = "📱 [$cleanPhone] 번호로 인증문자를 발송하고 있습니다..."
            )

            scope.launch {
                val (success, msg) = FileToSheetClient.requestPhoneSmsCode(cleanPhone)
                withContext(Dispatchers.Main) {
                    CardInlineLoadingHelper.hide(binding.layoutUnpairedControls)
                    if (success) {
                        Toast.makeText(activity, msg, Toast.LENGTH_SHORT).show()
                        showVerifyCodeDialog(cleanPhone)
                    } else {
                        // 발송 실패 시 다시 번호 입력 상태 유지 (모달이 닫히지 않도록 보호)
                        prefs.savePendingAuthModal("PHONE_REQUEST", cleanPhone, "")
                        btnPositive.isEnabled = true
                        btnPositive.text = "인증문자 받기"
                        AlertDialog.Builder(activity)
                            .setTitle("인증문자 발송 실패")
                            .setMessage(msg)
                            .setPositiveButton("확인", null)
                            .show()
                    }
                }
            }
        }
    }

    /**
     * 💬 6자리 인증번호 입력 및 2대 시트(영수증, 명함) 자동 바인딩 다이얼로그
     * - 문자 메시지 앱으로 전환 후 돌아와도 절대 사라지지 않고 입력값과 함께 그대로 유지
     */
    fun showVerifyCodeDialog(phoneNumber: String, initialCode: String = "") {
        dismissActiveAuthDialog()
        val startCode = initialCode.ifBlank { prefs.pendingAuthCode ?: "" }

        val input = EditText(activity).apply {
            hint = "인증번호 6자리"
            inputType = android.text.InputType.TYPE_CLASS_NUMBER
            setPadding(40, 30, 40, 30)
            setText(startCode)
            setSelection(text.length)
        }

        prefs.savePendingAuthModal("PHONE_VERIFY", phoneNumber, startCode)
        input.addTextChangedListener(object : android.text.TextWatcher {
            override fun beforeTextChanged(s: CharSequence?, start: Int, count: Int, after: Int) {}
            override fun onTextChanged(s: CharSequence?, start: Int, before: Int, count: Int) {}
            override fun afterTextChanged(s: android.text.Editable?) {
                if (prefs.pendingAuthModalType == "PHONE_VERIFY") {
                    prefs.savePendingAuthModal("PHONE_VERIFY", phoneNumber, s?.toString()?.trim() ?: "")
                }
            }
        })

        val dialog = AlertDialog.Builder(activity)
            .setTitle("💬 인증번호 6자리 입력")
            .setMessage("[$phoneNumber]로 발송된 6자리 인증문자를 입력해 주세요.\n(문자 앱에서 번호를 확인하고 돌아와도 이 창은 닫히지 않고 그대로 유지됩니다)")
            .setView(input)
            .setCancelable(false)
            .setPositiveButton("인증 완료 및 시작", null)
            .setNeutralButton("번호 변경/재발송", null)
            .setNegativeButton("취소") { d, _ ->
                prefs.clearPendingAuthModal()
                activeAuthDialog = null
                activeCodeInput = null
                d.dismiss()
            }
            .create()

        dialog.setCanceledOnTouchOutside(false)
        dialog.show()
        activeAuthDialog = dialog
        activeCodeInput = input

        // 번호 변경 / 재발송 버튼
        dialog.getButton(AlertDialog.BUTTON_NEUTRAL).setOnClickListener {
            showPhoneAuthDialog(phoneNumber)
        }

        val btnPositive = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
        btnPositive.setOnClickListener {
            val code = input.text.toString().trim()
            if (code.length != 6) {
                Toast.makeText(activity, "6자리 인증번호를 정확히 입력해 주세요.", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }

            btnPositive.isEnabled = false
            btnPositive.text = "인증 확인 중..."
            CardInlineLoadingHelper.show(
                container = binding.layoutUnpairedControls,
                message = "⚡ 인증번호를 확인하고 핵심 시트를 준비하고 있습니다..."
            )

            scope.launch {
                val result = FileToSheetClient.verifyPhoneSmsCode(phoneNumber, code)
                withContext(Dispatchers.Main) {
                    CardInlineLoadingHelper.hide(binding.layoutUnpairedControls)
                    if (result.success) {
                        prefs.clearPendingAuthModal()
                        dismissActiveAuthDialog()

                        prefs.ftsPhoneNumber = phoneNumber
                        prefs.ftsProjectId = result.projectId
                        prefs.ftsProjectName = result.projectName ?: "내 비즈니스 장부"
                        prefs.ftsEndpoint = FileToSheetClient.FTS_OFFICIAL_DOMAIN
                        prefs.uploadDestination = if (prefs.hasGoogleAccount) {
                            AppPreferences.DESTINATION_BOTH
                        } else {
                            AppPreferences.DESTINATION_FILE_TO_SHEET
                        }
                        prefs.isPaired = true
                        if (prefs.userEmail.isNullOrBlank()) {
                            prefs.userEmail = "fts_${phoneNumber.takeLast(4)}@filetosheet.cloud"
                        }

                        // 2대 기본 시트 토큰 자동 바인딩
                        for (sheet in result.defaultSheets) {
                            prefs.saveFtsSheetBinding(
                                cardIdOrType = sheet.type,
                                token = sheet.token,
                                sheetName = sheet.sheetName,
                                webhookUrl = sheet.webhookUrl,
                                projectId = result.projectId
                            )
                        }

                        AlertDialog.Builder(activity)
                            .setTitle("🎉 [File to Sheet] 연결 성공")
                            .setMessage("환영합니다!\n\n• 연결 프로젝트: [${prefs.ftsProjectName}]\n\n각 기능 카드의 [시트 열기] 또는 데이터 전송 시 필요한 시트가 1:1 온디맨드로 깔끔하게 자동 생성됩니다.")
                            .setPositiveButton("시작하기") { _, _ ->
                                onPairingSuccess(prefs.ftsProjectName ?: "File to Sheet")
                            }
                            .show()

                        addLogItem("⚡ FTS 인증", "2대 핵심 시트 생성 및 연결 완료", true)
                    } else {
                        // 인증번호 오타/불일치 시에도 모달창이 닫히지 않고 즉시 다시 입력할 수 있도록 유지
                        btnPositive.isEnabled = true
                        btnPositive.text = "인증 완료 및 시작"
                        val errMsg = result.error ?: "인증번호가 일치하지 않습니다. 다시 확인해 주세요."
                        Toast.makeText(activity, errMsg, Toast.LENGTH_LONG).show()
                    }
                }
            }
        }
    }

}
