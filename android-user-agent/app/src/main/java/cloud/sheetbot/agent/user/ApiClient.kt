package cloud.sheetbot.agent.user

import android.os.Build
import android.util.Log
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.asRequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

object ApiClient {
    private const val TAG = "SheetBotApiClient"
    private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()

    private fun nowKstStr(): String =
        java.text.SimpleDateFormat("yyyy-MM-dd HH:mm:ss", java.util.Locale.KOREA).format(java.util.Date())

    // 1차 메인 호스트: 공식 도메인 호스트 (mcp-server-fxkud1 직결)
    const val PRIMARY_HOST = "https://sheetbot.cloud"
    // 2차 백업 호스트: 이지데스크 운영 공식 터널 엔드포인트 (DNS/TLS 장애 시에만 폴백)
    const val SECONDARY_HOST = "https://tunneling-service.onrender.com/t/mcp-server-fxkud1/p/SheetBot"
    // 3차 호환 상수 (기존 참조 호환용)
    const val FALLBACK_HOST = "https://tunneling-service.onrender.com/t/mcp-server-fxkud1/p/SheetBot"

    // Passive 서버 생존 추적기: 어떤 정상 API든 성공하면 서버 생존 시각과 지연시간을 기록해 불필요한 중복 핑 생략
    @Volatile
    var lastServerSuccessAtMs: Long = 0L
        private set

    @Volatile
    var lastServerLatencyMs: Long = 0L
        private set

    @Volatile
    var lastConnectedHost: String = PRIMARY_HOST
        private set

    fun recordServerSuccess(latencyMs: Long, host: String = PRIMARY_HOST) {
        lastServerSuccessAtMs = System.currentTimeMillis()
        lastServerLatencyMs = latencyMs
        lastConnectedHost = host
    }

    fun hasRecentServerSuccess(withinMs: Long): Boolean {
        val last = lastServerSuccessAtMs
        return last > 0L && (System.currentTimeMillis() - last) <= withinMs
    }

    private fun isDnsOrTlsFailure(e: Exception): Boolean {
        return e is java.net.UnknownHostException ||
            e is javax.net.ssl.SSLException ||
            e.cause is java.net.UnknownHostException ||
            e.cause is javax.net.ssl.SSLException
    }

    // 모든 요청에 이용자 세션(visitorSessionId) 및 이메일 헤더를 자동 주입하고,
    // 서버 응답에 갱신된 x-visitor-session-id 헤더가 있으면 자동으로 Preferences에 동기화하는 인터셉터
    private val sessionInterceptor = okhttp3.Interceptor { chain ->
        val original = chain.request()
        val reqBuilder = original.newBuilder()
        try {
            val prefs = PreferencesManager(SheetBotApp.appContext)
            val sid = prefs.visitorSessionId
            if (!sid.isNullOrBlank()) {
                if (original.header("x-visitor-session-id") == null) {
                    reqBuilder.header("x-visitor-session-id", sid)
                }
                if (original.header("x-egdesk-visitor-session") == null) {
                    reqBuilder.header("x-egdesk-visitor-session", sid)
                }
            }
            val email = prefs.userEmail
            if (!email.isNullOrBlank() && original.header("x-sheetbot-user-email") == null) {
                reqBuilder.header("x-sheetbot-user-email", email)
            }
            val deviceId = prefs.deviceToken
            if (!deviceId.isNullOrBlank() && original.header("x-sheetbot-device-id") == null) {
                reqBuilder.header("x-sheetbot-device-id", deviceId)
            }
        } catch (_: Exception) {}

        val startMs = System.currentTimeMillis()
        val response = chain.proceed(reqBuilder.build())
        try {
            val hostStr = original.url.host
            if ((response.isSuccessful || response.code == 429) &&
                (hostStr.contains("sheetbot.cloud", ignoreCase = true) ||
                    original.url.toString().contains("/p/SheetBot", ignoreCase = true))
            ) {
                recordServerSuccess(System.currentTimeMillis() - startMs, original.url.scheme + "://" + hostStr)
            }
            val returnedSid = response.header("x-visitor-session-id")
                ?: response.header("x-egdesk-visitor-session")
            if (!returnedSid.isNullOrBlank()) {
                val prefs = PreferencesManager(SheetBotApp.appContext)
                if (prefs.visitorSessionId != returnedSid) {
                    prefs.visitorSessionId = returnedSid
                }
            }
        } catch (_: Exception) {}
        response
    }

    // ★ [Zero-Stale Connection] 터널 프록시의 유휴 커넥션 풀 재사용으로 인한 간헐적 HTTP 400 (0B) 원천 차단
    private val client = OkHttpClient.Builder()
        .connectionPool(okhttp3.ConnectionPool(0, 1, TimeUnit.MILLISECONDS))
        .addInterceptor(sessionInterceptor)
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(12, TimeUnit.SECONDS)
        .writeTimeout(6, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    // 파일 업로드, AI OCR/요약 및 구글 시트 연동을 위한 대기 타임아웃 클라이언트
    // ★ [Zero-Stale Connection] 터널 프록시의 소켓 반폐쇄/유휴 재사용 멈춤 현상(60초 타임아웃)을 원천 방지하기 위해 ConnectionPool을 0으로 설정하여 항상 깨끗한 직통 새 소켓 사용
    private val longTimeoutClient = client.newBuilder()
        .connectionPool(okhttp3.ConnectionPool(0, 1, TimeUnit.MILLISECONDS))
        .connectTimeout(4, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .writeTimeout(60, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    /**
     * QR코드 또는 핀코드로 시트봇 서버에 기기 페어링 요청
     * 1차: sheetbot.cloud -> 실패 시 2차: tunneling-service/p/SheetBot 자동 폴백
     */
    suspend fun pairDevice(
        userEmail: String,
        token: String? = null,
        pinCode: String? = null,
        visitorSessionId: String? = null
    ): PairResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "페어링 요청 실패"
        val effectiveSid = visitorSessionId?.takeIf { it.isNotBlank() }
            ?: try { PreferencesManager(SheetBotApp.appContext).visitorSessionId } catch (_: Exception) { null }

        for ((index, host) in hosts.withIndex()) {
            val endpoint = "$host/api/user/agent2/pair"
            Log.i(TAG, "[이용자 페어링 시도 ${index + 1}/${hosts.size}] 엔드포인트: $endpoint")

            try {
                val json = JSONObject().apply {
                    put("userEmail", userEmail)
                    if (!token.isNullOrBlank()) put("token", token)
                    if (!pinCode.isNullOrBlank()) put("pinCode", pinCode)
                    if (!effectiveSid.isNullOrBlank()) put("visitorSessionId", effectiveSid)
                    put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}")
                    put("appVersion", "1.0.0")
                }

                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder()
                    .url(endpoint)
                    .post(body)
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val resolvedSid = resJson.optString("visitorSessionId", "").takeIf { it.isNotBlank() }
                        ?: response.header("x-visitor-session-id")
                        ?: effectiveSid
                    if (!resolvedSid.isNullOrBlank()) {
                        try { PreferencesManager(SheetBotApp.appContext).visitorSessionId = resolvedSid } catch (_: Exception) {}
                    }
                    Log.i(TAG, "🎉 [페어링 성공] 호스트: $host (sid=${resolvedSid ?: "none"})")
                    return@withContext PairResult(
                        success = true,
                        userEmail = resJson.optString("userEmail", userEmail),
                        deviceToken = resJson.optString("deviceId", resJson.optString("deviceToken", "")),
                        visitorSessionId = resolvedSid,
                        requiresWorkspaceOAuth = resJson.optBoolean("requiresWorkspaceOAuth", false),
                        oauthStartUrl = resJson.optString("oauthStartUrl", "").takeIf { it.isNotBlank() },
                        webhookUrl = resJson.optString("webhookUrl", "$PRIMARY_HOST/api/user/agent2/inbound-sms"),
                        fallbackWebhookUrl = resJson.optString("fallbackWebhookUrl", "$FALLBACK_HOST/api/user/agent2/inbound-sms"),
                        heartbeatUrl = resJson.optString("heartbeatUrl", "$PRIMARY_HOST/api/user/agent2/heartbeat"),
                        fallbackHeartbeatUrl = resJson.optString("fallbackHeartbeatUrl", "$FALLBACK_HOST/api/user/agent2/heartbeat"),
                        message = resJson.optString("message", "구글 시트 연동 성공")
                    )
                } else {
                    val errMsg = resJson.optString("error", "HTTP ${response.code}")
                    lastError = "[$host] $errMsg"
                    Log.w(TAG, "페어링 실패 ($host): $errMsg, 다음 호스트 폴백 검토")
                }
            } catch (e: Exception) {
                lastError = "[$host] ${e.localizedMessage ?: "네트워크 연결 불가"}"
                Log.w(TAG, "페어링 예외 ($host): ${e.message}, 다음 호스트 폴백 시도")
            }
        }

        PairResult(success = false, error = lastError)
    }

    /**
     * Google 원클릭 로그인(Sign in with Google) 기반 0초 자동 페어링 (v1.8.0)
     */
    suspend fun pairWithGoogle(
        idToken: String?,
        userEmail: String?,
        deviceModel: String = "${Build.MANUFACTURER} ${Build.MODEL}",
        appVersion: String = "2.0.1",
        referralCode: String? = null,
        visitorSessionId: String? = null
    ): PairResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "구글 로그인 페어링 실패"
        val effectiveSid = visitorSessionId?.takeIf { it.isNotBlank() }
            ?: try { PreferencesManager(SheetBotApp.appContext).visitorSessionId } catch (_: Exception) { null }

        for ((index, host) in hosts.withIndex()) {
            val endpoint = "$host/api/user/agent2/pair-google"
            Log.i(TAG, "[구글 로그인 페어링 시도 ${index + 1}/${hosts.size}] 엔드포인트: $endpoint")

            try {
                val json = JSONObject().apply {
                    if (!idToken.isNullOrBlank()) put("idToken", idToken)
                    if (!userEmail.isNullOrBlank()) put("userEmail", userEmail)
                    if (!effectiveSid.isNullOrBlank()) put("visitorSessionId", effectiveSid)
                    put("deviceModel", deviceModel)
                    put("appVersion", appVersion)
                    if (!referralCode.isNullOrBlank()) put("referralCode", referralCode.trim())
                }

                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder()
                    .url(endpoint)
                    .post(body)
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val finalEmail = resJson.optString("userEmail", userEmail ?: "")
                    val refMsg = resJson.optString("referralMessage", "")
                    val resolvedSid = resJson.optString("visitorSessionId", "").takeIf { it.isNotBlank() }
                        ?: response.header("x-visitor-session-id")
                        ?: effectiveSid
                    if (!resolvedSid.isNullOrBlank()) {
                        try { PreferencesManager(SheetBotApp.appContext).visitorSessionId = resolvedSid } catch (_: Exception) {}
                    }
                    Log.i(TAG, "🎉 [구글 로그인 페어링 성공] 이메일: $finalEmail ($host, sid=${resolvedSid ?: "none"})")
                    return@withContext PairResult(
                        success = true,
                        userEmail = finalEmail,
                        deviceToken = resJson.optString("deviceId", resJson.optString("deviceToken", resJson.optString("token", ""))),
                        visitorSessionId = resolvedSid,
                        requiresWorkspaceOAuth = resJson.optBoolean("requiresWorkspaceOAuth", false),
                        oauthStartUrl = resJson.optString("oauthStartUrl", "").takeIf { it.isNotBlank() },
                        webhookUrl = resJson.optString("webhookUrl", "$PRIMARY_HOST/api/user/agent2/inbound-sms"),
                        fallbackWebhookUrl = resJson.optString("fallbackWebhookUrl", "$FALLBACK_HOST/api/user/agent2/inbound-sms"),
                        heartbeatUrl = resJson.optString("heartbeatUrl", "$PRIMARY_HOST/api/user/agent2/heartbeat"),
                        fallbackHeartbeatUrl = resJson.optString("fallbackHeartbeatUrl", "$FALLBACK_HOST/api/user/agent2/heartbeat"),
                        message = if (refMsg.isNotBlank()) "$refMsg\n구글 계정 연동 성공" else resJson.optString("message", "구글 계정 연동 성공"),
                        referralMessage = if (refMsg.isNotBlank()) refMsg else null
                    )
                } else {
                    val errMsg = resJson.optString("error", "HTTP ${response.code}")
                    lastError = "[$host] $errMsg"
                    Log.w(TAG, "구글 페어링 실패 ($host): $errMsg")
                }
            } catch (e: Exception) {
                lastError = "[$host] ${e.localizedMessage ?: "네트워크 연결 불가"}"
                Log.w(TAG, "구글 페어링 예외 ($host): ${e.message}")
            }
        }

        PairResult(success = false, error = lastError)
    }

    /**
     * 입금 SMS 감지 시 시트봇 실시간 웹훅으로 암호화 전송
     * 1차 webhookUrl 실패 시 fallbackWebhookUrl로 자동 재전송
     */
    suspend fun sendBankWebhook(
        webhookUrl: String,
        fallbackWebhookUrl: String? = null,
        sender: String,
        smsText: String,
        userEmail: String
    ): WebhookResult = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        var ftsSuccess = false
        if (prefs?.isDestinationFileToSheet == true) {
            val rowData = JSONObject().apply {
                put("일시", nowKstStr())
                put("구분", if (smsText.contains("출금") || smsText.contains("승인") || smsText.contains("결제")) "결제/출금" else "입금")
                put("금융사/채널", sender.removePrefix("PUSH:"))
                put("계좌/카드번호", "-")
                put("고객/가맹점명", "-")
                put("금액", Regex("""([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+)\s*원""").find(smsText)?.groupValues?.getOrNull(1) ?: "-")
                put("거래내용", smsText)
                put("수신기기", "${Build.MANUFACTURER} ${Build.MODEL}")
            }
            val ftsRes = FileToSheetClient.syncCardRowToFts("payment_sms", rowData, memo = smsText)
            ftsSuccess = ftsRes.success
            if (!prefs.isDestinationGoogleSheet || !prefs.hasGoogleAccount) {
                return@withContext WebhookResult(
                    statusCode = if (ftsSuccess) 200 else 500,
                    success = ftsSuccess,
                    message = ftsRes.message ?: ftsRes.error ?: "파일투시트 기록 완료"
                )
            }
        }

        val targets = buildList {
            add(webhookUrl)
            if (!fallbackWebhookUrl.isNullOrBlank() && fallbackWebhookUrl != webhookUrl) {
                add(fallbackWebhookUrl)
            } else if (!webhookUrl.contains(FALLBACK_HOST)) {
                add("$FALLBACK_HOST/api/wallet/bank-webhook")
            }
        }

        var lastResult = WebhookResult(statusCode = 0, success = false, message = "웹훅 전송 실패")

        for ((index, targetUrl) in targets.withIndex()) {
            try {
                Log.i(TAG, "[웹훅 전송 ${index + 1}/${targets.size}] 전송 대상: $targetUrl")
                val json = JSONObject().apply {
                    put("sender", sender)
                    put("smsText", smsText)
                    put("message", smsText)
                    put("userEmail", userEmail)
                    put("source", "android_native_agent")
                    put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}")
                    put("timestamp", System.currentTimeMillis())
                }

                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder()
                    .url(targetUrl)
                    .post(body)
                    .build()

                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", true)) {
                    Log.i(TAG, "✅ [웹훅 전송 성공] 대상: $targetUrl")
                    val replySmsObj = resJson.optJSONObject("replySms")
                    val replyPhone = replySmsObj?.optString("recipientPhone")?.takeIf { it.isNotBlank() }
                    val replyText = replySmsObj?.optString("message")?.takeIf { it.isNotBlank() }
                    val ttsText = resJson.optString("ttsText").takeIf { it.isNotBlank() }
                    val depositorName = resJson.optString("depositorName").takeIf { it.isNotBlank() }
                    val amountKrw = resJson.optLong("amountKrw", 0L)

                    return@withContext WebhookResult(
                        statusCode = response.code,
                        success = true,
                        message = resJson.optString("message", "전송 완료 (HTTP ${response.code})"),
                        replySmsPhone = replyPhone,
                        replySmsText = replyText,
                        ttsText = ttsText,
                        depositorName = depositorName,
                        amountKrw = amountKrw
                    )
                } else {
                    val msg = resJson.optString("message", "HTTP ${response.code}")
                    Log.w(TAG, "웹훅 수신 오류 ($targetUrl): $msg")
                    lastResult = WebhookResult(statusCode = response.code, success = false, message = msg)
                }
            } catch (e: Exception) {
                Log.w(TAG, "웹훅 전송 예외 ($targetUrl): ${e.message}")
                lastResult = WebhookResult(statusCode = 0, success = false, message = e.localizedMessage ?: "통신 오류")
            }
        }

        lastResult
    }

    /**
     * 서버 생존 상태(Ping) 및 지연 시간(ms) 실시간 확인
     * - DB/GitHub/SSR을 전혀 건드리지 않는 초경량 GET /api/health 사용 (<2ms)
     * - 동일 터널(mcp-server-fxkud1) 3중 폭주 차단: DNS/TLS 오류 시에만 SECONDARY_HOST 폴백
     * - 터널 인바운드 레이트리밋(HTTP 429)은 서버 및 터널이 정상 가동 중임을 의미하므로 온라인으로 판정
     */
    suspend fun pingServer(): PingResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST)
        var lastError = "서버 및 터널 응답 없음"
        for ((idx, host) in hosts.withIndex()) {
            val endpoint = "$host/api/health"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .header("Cache-Control", "no-cache")
                    .header("Connection", "close")
                    .get()
                    .build()
                val startTime = System.currentTimeMillis()
                healthCheckClient.newCall(request).execute().use { response ->
                    val elapsed = System.currentTimeMillis() - startTime
                    if (response.isSuccessful || response.code == 429) {
                        recordServerSuccess(elapsed, host)
                        return@withContext PingResult(
                            isOnline = true,
                            latencyMs = elapsed,
                            connectedHost = host
                        )
                    }
                    lastError = "HTTP ${response.code}"
                    Log.w(TAG, "서버 핑 비정상 응답 HTTP ${response.code} ($endpoint)")
                }
                // HTTP 응답 자체가 수신되었다면 DNS/TLS는 정상이므로 동일 터널 중복 폴백 생략
                if (idx == 0) break
            } catch (e: Exception) {
                lastError = e.message ?: "연결 실패"
                Log.w(TAG, "서버 핑 확인 실패 ($host): ${e.message}")
                if (idx == 0 && !isDnsOrTlsFailure(e)) break
            }
        }
        PingResult(isOnline = false, error = lastError)
    }

    // 웹사이트 헬스체크 전용 클라이언트 (유휴 소켓 재사용으로 인한 HTTP 400 오탐 원천 차단)
    private val healthCheckClient = OkHttpClient.Builder()
        .connectionPool(okhttp3.ConnectionPool(0, 1, TimeUnit.MILLISECONDS))
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .writeTimeout(6, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    /**
     * 감시 대상 웹사이트(홈페이지/쇼핑몰) 실시간 헬스체크 (HEAD 또는 GET)
     * - sheetbot.cloud / file2sheet.cloud 루트 감시 시 전체 SSR HTML 대신 초경량 엔드포인트(/api/health, /favicon.ico) 우선 점검
     */
    suspend fun checkWebsiteHealth(targetUrl: String): WebsiteCheckResult = withContext(Dispatchers.IO) {
        val trimmed = targetUrl.trim()
        if (trimmed.isBlank()) {
            return@withContext WebsiteCheckResult(
                isOnline = false,
                statusCode = 0,
                responseTimeMs = 0L,
                errorMessage = "감시 대상 URL이 비어 있습니다."
            )
        }

        var normalizedUrl = trimmed
        if (!normalizedUrl.startsWith("http://", ignoreCase = true) && !normalizedUrl.startsWith("https://", ignoreCase = true)) {
            normalizedUrl = "https://$normalizedUrl"
        }

        // 자체 서비스(sheetbot.cloud 루트) 감시 시 무거운 SSR 대신 초경량 /api/health 직접 확인
        val lowerUrl = normalizedUrl.lowercase().trimEnd('/')
        if (lowerUrl == "https://sheetbot.cloud" || lowerUrl == "http://sheetbot.cloud" || lowerUrl == "https://www.sheetbot.cloud") {
            val ping = pingServer()
            return@withContext WebsiteCheckResult(
                isOnline = ping.isOnline,
                statusCode = if (ping.isOnline) 200 else 0,
                responseTimeMs = ping.latencyMs,
                errorMessage = if (ping.isOnline) null else (ping.error ?: "서버 응답 없음"),
                checkedUrl = normalizedUrl
            )
        }
        if (lowerUrl == "https://file2sheet.cloud" || lowerUrl == "http://file2sheet.cloud" || lowerUrl == "https://www.file2sheet.cloud") {
            val ping = FileToSheetClient.pingFtsServer(normalizedUrl)
            return@withContext WebsiteCheckResult(
                isOnline = ping.isOnline,
                statusCode = if (ping.isOnline) 200 else 0,
                responseTimeMs = ping.latencyMs,
                errorMessage = if (ping.isOnline) null else (ping.error ?: "서버 응답 없음"),
                checkedUrl = normalizedUrl
            )
        }

        val startTime = System.currentTimeMillis()
        try {
            // 1단계: 가벼운 HEAD 요청 시도 (유휴 소켓 재사용 방지 및 리소스 즉시 해제)
            val headRequest = Request.Builder()
                .url(normalizedUrl)
                .header("User-Agent", "Mozilla/5.0 (Linux; Android 10; K) SheetBotSentinel/1.0")
                .header("Cache-Control", "no-cache")
                .header("Connection", "close")
                .head()
                .build()

            var statusCode = 0
            var statusMsg = ""
            try {
                healthCheckClient.newCall(headRequest).execute().use { res ->
                    statusCode = res.code
                    statusMsg = res.message
                }
            } catch (_: Exception) {
                statusCode = 0
            }

            // HEAD가 실패하거나 2xx/3xx/429가 아닌 경우(HTTP 400, 403, 404, 405 등 프록시/터널의 HEAD 거부 포함) 즉시 GET으로 재검증
            if (statusCode !in 200..399 && statusCode != 429) {
                val getRequest = Request.Builder()
                    .url(normalizedUrl)
                    .header("User-Agent", "Mozilla/5.0 (Linux; Android 10; K) SheetBotSentinel/1.0")
                    .header("Cache-Control", "no-cache")
                    .header("Connection", "close")
                    .get()
                    .build()
                healthCheckClient.newCall(getRequest).execute().use { res ->
                    statusCode = res.code
                    statusMsg = res.message
                }
            }

            // sheetbot.cloud 하위 경로 감시 중 일시적 프록시 지연/400 발생 시 공식 /api/health로 한 번 더 교차 검증
            if (statusCode !in 200..399 && statusCode != 429 && normalizedUrl.contains("sheetbot.cloud", ignoreCase = true)) {
                val pingRes = pingServer()
                if (pingRes.isOnline) {
                    statusCode = 200
                    statusMsg = "OK"
                }
            }

            val elapsed = System.currentTimeMillis() - startTime
            val isOk = statusCode in 200..399 || statusCode == 429

            WebsiteCheckResult(
                isOnline = isOk,
                statusCode = statusCode,
                responseTimeMs = elapsed,
                errorMessage = if (!isOk) "HTTP $statusCode $statusMsg".trim() else null,
                checkedUrl = normalizedUrl
            )
        } catch (e: Exception) {
            val elapsed = System.currentTimeMillis() - startTime
            val err = e.localizedMessage ?: e.message ?: "연결 시간 초과 또는 네트워크 오류"
            WebsiteCheckResult(
                isOnline = false,
                statusCode = 0,
                responseTimeMs = elapsed,
                errorMessage = err,
                checkedUrl = normalizedUrl
            )
        }
    }

    /**
     * 휴대폰 자체의 외부 인터넷 정상 연결 여부 교차 검증 (False Alarm 오탐 방지)
     * ConnectivityManager + Google generate_204 확인 (자체 서버 순환 호출 제거)
     */
    suspend fun verifyInternetConnectivity(): Boolean = withContext(Dispatchers.IO) {
        try {
            val cm = SheetBotApp.appContext.getSystemService(android.content.Context.CONNECTIVITY_SERVICE)
                as? android.net.ConnectivityManager
            val activeNet = cm?.activeNetwork
            val caps = if (activeNet != null) cm.getNetworkCapabilities(activeNet) else null
            if (caps == null || !caps.hasCapability(android.net.NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
                return@withContext false
            }
        } catch (_: Exception) {}

        try {
            val request = Request.Builder()
                .url("https://www.google.com/generate_204")
                .header("User-Agent", "SheetBotSentinel/1.0")
                .header("Connection", "close")
                .get()
                .build()
            healthCheckClient.newCall(request).execute().use { response ->
                response.isSuccessful || response.code == 204
            }
        } catch (_: Exception) {
            false
        }
    }

    /**
     * 웹사이트 다운타임 감시 결과 및 장애/복구 이력을 구글 시트에 자동 기록
     */
    suspend fun logWebsiteMonitorStatus(
        userEmail: String,
        targetUrl: String,
        statusCode: Int,
        responseTimeMs: Long,
        statusMessage: String,
        isCrossCheckOk: Boolean = true
    ): Boolean = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        var ftsSuccess = false
        if (prefs?.isDestinationFileToSheet == true) {
            val rowData = JSONObject().apply {
                put("점검일시", nowKstStr())
                put("대상URL", targetUrl)
                put("상태코드", statusCode)
                put("응답시간", "${responseTimeMs}ms")
                put("장애여부", if (statusCode in 200..399) "정상" else "장애감지")
                put("비고", statusMessage)
            }
            val ftsRes = FileToSheetClient.syncCardRowToFts("website_monitor", rowData, memo = statusMessage)
            ftsSuccess = ftsRes.success
            if (!prefs.isDestinationGoogleSheet || !prefs.hasGoogleAccount) {
                return@withContext ftsSuccess
            }
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        for (host in hosts) {
            val endpoint = "$host/api/user/website-monitor/log"
            try {
                val json = JSONObject().apply {
                    put("userEmail", userEmail)
                    put("targetUrl", targetUrl)
                    put("statusCode", statusCode)
                    put("responseTimeMs", responseTimeMs)
                    put("statusMessage", statusMessage)
                    put("isCrossCheckOk", isCrossCheckOk)
                    put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}")
                }
                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder().url(endpoint).post(body).build()
                client.newCall(request).execute().use { response ->
                    if (response.isSuccessful || response.code == 429) {
                        return@withContext true
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "웹사이트 모니터링 시트 로깅 실패 ($host): ${e.message}")
            }
        }
        false
    }

    /**
     * 백그라운드 생존 신호(Heartbeat) 전송 (DNS/TLS 장애 시에만 2차 폴백)
     * - FileToSheet 전용 가상 계정(@filetosheet.cloud)은 SheetBot DB 하트비트 전송 생략
     */
    suspend fun sendHeartbeat(
        heartbeatUrl: String,
        fallbackHeartbeatUrl: String? = null,
        userEmail: String,
        batteryLevel: Int? = null,
        isCharging: Boolean? = null
    ): Boolean = withContext(Dispatchers.IO) {
        val cleanEmail = userEmail.trim().lowercase()
        if (cleanEmail.endsWith("@filetosheet.cloud") || cleanEmail.endsWith("@fts.local")) {
            return@withContext true
        }

        val targets = buildList {
            add(heartbeatUrl)
            if (!fallbackHeartbeatUrl.isNullOrBlank() && fallbackHeartbeatUrl != heartbeatUrl) {
                add(fallbackHeartbeatUrl)
            } else if (!heartbeatUrl.contains(SECONDARY_HOST)) {
                add("$SECONDARY_HOST/api/user/agent2/heartbeat")
            }
        }

        for ((idx, targetUrl) in targets.withIndex()) {
            try {
                val json = JSONObject().apply {
                    put("userEmail", userEmail)
                    put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}")
                    put("appVersion", BuildConfig.VERSION_NAME)
                    if (batteryLevel != null) put("batteryLevel", batteryLevel)
                    if (isCharging != null) put("isCharging", isCharging)
                }

                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder()
                    .url(targetUrl)
                    .header("Connection", "close")
                    .post(body)
                    .build()

                client.newCall(request).execute().use { response ->
                    if (response.isSuccessful || response.code == 429) {
                        return@withContext true
                    }
                }
                if (idx == 0) break
            } catch (e: Exception) {
                Log.w(TAG, "Heartbeat 실패 ($targetUrl): ${e.message}")
                if (idx == 0 && !isDnsOrTlsFailure(e)) break
            }
        }
        false
    }

    /**
     * 이용자 스마트폰에 수신된 고객 SMS를 시트봇 서버 대장으로 전송 및 스마트 주문 매칭 응답 파싱
     */
    suspend fun sendInboundSms(
        userEmail: String,
        sender: String,
        message: String,
        deviceId: String? = null
    ): SmsSyncResult = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        var ftsSuccess = false
        if (prefs?.isDestinationFileToSheet == true) {
            val rowData = JSONObject().apply {
                put("일시", nowKstStr())
                put("구분", "수신")
                put("상대방이름", "-")
                put("전화번호", sender)
                put("메시지내용", message)
                put("기기명", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL}")
            }
            val ftsRes = FileToSheetClient.syncCardRowToFts("sms_sync", rowData, memo = message)
            ftsSuccess = ftsRes.success
            if (!prefs.isDestinationGoogleSheet || !prefs.hasGoogleAccount) {
                return@withContext SmsSyncResult(success = ftsSuccess)
            }
        }

        if (userEmail.isBlank()) {
            return@withContext SmsSyncResult(success = ftsSuccess)
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("sender", sender)
            put("message", message)
            put("deviceId", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/agent2/inbound-sms"
            try {
                val request = Request.Builder().url(endpoint).post(body).build()
                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", true)) {
                    Log.i(TAG, "✅ [고객 문자 수신 동기화 성공] 호스트: $host ($sender)")
                    val replySmsObj = resJson.optJSONObject("replySms")
                    val replyPhone = replySmsObj?.optString("recipientPhone")?.takeIf { it.isNotBlank() }
                    val replyText = replySmsObj?.optString("message")?.takeIf { it.isNotBlank() }
                    val ttsText = resJson.optString("ttsText").takeIf { it.isNotBlank() }
                    val depositorName = resJson.optString("depositorName").takeIf { it.isNotBlank() }
                    val amountKrw = resJson.optLong("amountKrw", 0L)

                    return@withContext SmsSyncResult(
                        success = true,
                        replySmsPhone = replyPhone,
                        replySmsText = replyText,
                        depositorName = depositorName,
                        amountKrw = amountKrw,
                        ttsText = ttsText
                    )
                }
            } catch (e: Exception) {
                Log.w(TAG, "수신 문자 동기화 실패 ($host): ${e.message}")
            }
        }
        SmsSyncResult(success = false)
    }

    /**
     * 기기 연동 해제 신호 전송 (1차 실패 시 2차 폴백)
     */
    suspend fun unlinkDevice(
        userEmail: String,
        deviceModel: String? = null
    ): Boolean = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        for (host in hosts) {
            val endpoint = "$host/api/wallet/agent/unlink"
            try {
                val json = JSONObject().apply {
                    put("userEmail", userEmail)
                    put("deviceModel", deviceModel ?: "${Build.MANUFACTURER} ${Build.MODEL}")
                }
                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder().url(endpoint).post(body).build()
                val response = client.newCall(request).execute()
                if (response.isSuccessful) {
                    Log.i(TAG, "✅ [연동 해제 성공] 호스트: $host")
                    return@withContext true
                }
            } catch (e: Exception) {
                Log.w(TAG, "연동 해제 신호 전송 실패 ($host): ${e.message}")
            }
        }
        false
    }

    /**
     * 최신 앱 버전 및 원클릭 업데이트 정보 확인
     * 1순위: GitHub Releases 공식 API 실시간 직접 조회 (릴리즈 즉시 0초 반영)
     * 2순위: SheetBot 서버 /api/user/agent2/version 교차 검증
     */
    suspend fun fetchLatestVersion(): VersionInfo? = withContext(Dispatchers.IO) {
        var bestVersion: VersionInfo? = null

        // 1. GitHub Releases 공식 API 실시간 직접 조회 (가장 정확한 1순위 소스)
        try {
            val ghEndpoint = "https://api.github.com/repos/Charismagreat/SheetBot/releases/latest"
            val ghReq = Request.Builder()
                .url(ghEndpoint)
                .header("Accept", "application/vnd.github.v3+json")
                .header("User-Agent", "SheetBot-Agent-Android")
                .get()
                .build()
            val ghRes = client.newCall(ghReq).execute()
            val ghStr = ghRes.body?.string() ?: ""
            val ghJson = try { JSONObject(ghStr) } catch (_: Exception) { JSONObject() }
            val rawTag = ghJson.optString("tag_name", "")
            val cleanVersion = rawTag.replace(Regex("^(user-)?v?", RegexOption.IGNORE_CASE), "").trim()
            val body = ghJson.optString("body", "")
            val assets = ghJson.optJSONArray("assets")
            var downloadUrl = ""
            if (assets != null) {
                for (i in 0 until assets.length()) {
                    val asset = assets.getJSONObject(i)
                    val name = asset.optString("name", "")
                    if (name.contains("sheetbotagent", ignoreCase = true) && name.endsWith(".apk")) {
                        downloadUrl = asset.optString("browser_download_url", "")
                        break
                    }
                }
            }
            if (cleanVersion.isNotBlank()) {
                val calculatedCode = parseVersionToCode(cleanVersion)
                val finalUrl = if (downloadUrl.isNotBlank()) downloadUrl else "https://github.com/Charismagreat/SheetBot/releases/latest/download/SheetBotAgent.apk"
                bestVersion = VersionInfo(
                    latestVersionCode = calculatedCode,
                    latestVersionName = cleanVersion,
                    apkUrl = finalUrl,
                    fallbackApkUrl = "https://sheetbot.cloud/downloads/SheetBotAgent.apk",
                    releaseNotes = body
                )
                Log.i(TAG, "🎉 [GitHub 실시간 최신 버전 확인 성공] v$cleanVersion (URL: $finalUrl)")
            }
        } catch (e: Exception) {
            Log.w(TAG, "GitHub 릴리즈 직접 조회 경고: ${e.message}")
        }

        // 2. 서버 엔드포인트 교차 확인
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        for (host in hosts) {
            val endpoint = "$host/api/user/agent2/version"
            try {
                val request = Request.Builder().url(endpoint).get().build()
                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val sName = resJson.optString("latestVersionName", "1.0.0")
                    val sCode = resJson.optInt("latestVersionCode", 1)
                    val sApk = resJson.optString("apkUrl", "")
                    val sFallback = resJson.optString("fallbackApkUrl", "")
                    val sNotes = resJson.optString("releaseNotes", "")

                    if (bestVersion == null) {
                        bestVersion = VersionInfo(
                            latestVersionCode = sCode,
                            latestVersionName = sName,
                            apkUrl = sApk,
                            fallbackApkUrl = sFallback,
                            releaseNotes = sNotes
                        )
                    }
                    break
                }
            } catch (e: Exception) {
                Log.w(TAG, "서버 버전 확인 실패 ($host): ${e.message}")
            }
        }

        bestVersion
    }

    private fun parseVersionToCode(versionName: String): Int {
        return try {
            val clean = versionName.replace(Regex("^(user-)?v?", RegexOption.IGNORE_CASE), "").trim()
            val parts = clean.split(".")
            val major = parts.getOrNull(0)?.toIntOrNull() ?: 2
            val minor = parts.getOrNull(1)?.toIntOrNull() ?: 1
            val patch = parts.getOrNull(2)?.toIntOrNull() ?: 76
            if (major == 2 && minor == 1) {
                97 + (patch - 76)
            } else {
                major * 10000 + minor * 100 + patch
            }
        } catch (_: Exception) {
            97
        }
    }

    /**
     * 서버의 미발송 영수증 대기열(Outbox Queue) 조회
     * - 동일 터널 중복 재시도 제거 (DNS/TLS 장애 시에만 SECONDARY_HOST 폴백)
     */
    suspend fun fetchPendingReceipts(userEmail: String?): List<PendingReceipt> = withContext(Dispatchers.IO) {
        val cleanEmail = userEmail?.trim()
        if (cleanEmail.isNullOrBlank() || !cleanEmail.contains("@") ||
            cleanEmail.endsWith("@filetosheet.cloud", ignoreCase = true) ||
            cleanEmail.endsWith("@fts.local", ignoreCase = true)
        ) {
            return@withContext emptyList()
        }
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST)
        val enc = java.net.URLEncoder.encode(cleanEmail, "UTF-8")
        for ((idx, host) in hosts.withIndex()) {
            val endpoint = "$host/api/wallet/agent/pending-receipts?email=$enc"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .header("Connection", "close")
                    .get()
                    .build()
                client.newCall(request).execute().use { response ->
                    val resStr = response.body?.string() ?: ""
                    val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                    if (response.isSuccessful && resJson.optBoolean("success", false)) {
                        val array = resJson.optJSONArray("pendingReceipts") ?: return@withContext emptyList()
                        val list = mutableListOf<PendingReceipt>()
                        for (i in 0 until array.length()) {
                            val item = array.getJSONObject(i)
                            val itemLogId = item.optString("logId", "")
                            list.add(
                                PendingReceipt(
                                    id = item.optLong("id", 0L),
                                    logId = if (itemLogId.isNotBlank()) itemLogId else null,
                                    recipientPhone = item.optString("recipientPhone", ""),
                                    depositorName = item.optString("depositorName", ""),
                                    amountKrw = item.optInt("amountKrw", 0),
                                    tokensToCredit = item.optInt("tokensToCredit", 0),
                                    message = item.optString("message", "")
                                )
                            )
                        }
                        return@withContext list
                    }
                }
                if (idx == 0) break
            } catch (e: Exception) {
                Log.w(TAG, "미발송 영수증 대기열 조회 실패 ($host): ${e.message}")
                if (idx == 0 && !isDnsOrTlsFailure(e)) break
            }
        }
        emptyList()
    }

    /**
     * 영수증 SMS 발송 완료 상태를 서버에 보고
     */
    suspend fun markReceiptSent(id: Long, success: Boolean = true, logId: String? = null): Boolean = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        for (host in hosts) {
            val endpoint = "$host/api/wallet/agent/pending-receipts"
            try {
                val json = JSONObject().apply {
                    put("id", id)
                    if (!logId.isNullOrBlank()) {
                        put("logId", logId)
                    }
                    put("success", success)
                }
                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder().url(endpoint).post(body).build()
                val response = client.newCall(request).execute()
                if (response.isSuccessful) return@withContext true
            } catch (e: Exception) {
                Log.w(TAG, "영수증 발송 완료 마킹 실패 ($host): ${e.message}")
            }
        }
        false
    }

    /**
     * ⚡ 파투(FileToSheet) 1회 단일 업로드 후, 시트봇 구글 시트 대장에 파일 링크·메타만 경량 동기화 (통화/회의 녹음)
     */
    suspend fun syncRecordingLinkOnlyToSheetBot(
        userEmail: String,
        fileName: String,
        contactName: String,
        callTime: String,
        externalFileUrl: String,
        summary: String = "파투(FileToSheet) 단일 업로드 및 AI 분석 완료"
    ): Boolean = withContext(Dispatchers.IO) {
        if (userEmail.isBlank() || userEmail.endsWith("@filetosheet.cloud") || externalFileUrl.isBlank()) {
            return@withContext false
        }
        val json = JSONObject().apply {
            put("action", "link_only")
            put("skipBinary", true)
            put("userEmail", userEmail)
            put("fileName", fileName)
            put("contactName", contactName)
            put("callTime", callTime)
            put("externalFileUrl", externalFileUrl)
            put("summary", summary)
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
        for (host in listOf(PRIMARY_HOST, FALLBACK_HOST)) {
            try {
                val req = Request.Builder()
                    .url("$host/api/user/recordings/upload")
                    .post(body)
                    .header("x-sheetbot-user-email", userEmail)
                    .build()
                client.newCall(req).execute().use { res ->
                    if (res.isSuccessful) return@withContext true
                }
            } catch (e: Exception) {
                Log.w(TAG, "통화녹음 link_only 동기화 경고 ($host): ${e.message}")
            }
        }
        false
    }

    /**
     * ⚡ 파투(FileToSheet) 1회 단일 업로드 후, 시트봇 구글 시트 대장에 파일 링크·OCR 메타만 경량 동기화 (영수증/명함/일반파일)
     */
    suspend fun syncGenericFileLinkOnlyToSheetBot(
        userEmail: String,
        fileName: String,
        ocrType: String?,
        memo: String,
        externalFileUrl: String,
        ocrData: JSONObject? = null
    ): UploadGenericFileResult = withContext(Dispatchers.IO) {
        if (userEmail.isBlank() || userEmail.endsWith("@filetosheet.cloud") || externalFileUrl.isBlank()) {
            return@withContext UploadGenericFileResult(success = false, error = "구글 시트 동기화 정보 부족")
        }
        val json = JSONObject().apply {
            put("action", "link_only")
            put("skipBinary", true)
            put("userEmail", userEmail)
            put("fileName", fileName)
            put("ocrType", ocrType ?: "GENERIC")
            put("memo", memo)
            put("externalFileUrl", externalFileUrl)
            put("deviceId", "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
            if (ocrData != null) put("ocrData", ocrData)
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
        var lastErr = "link_only 동기화 실패"
        for (host in listOf(PRIMARY_HOST, FALLBACK_HOST)) {
            try {
                val req = Request.Builder()
                    .url("$host/api/user/files/upload")
                    .post(body)
                    .header("x-sheetbot-user-email", userEmail)
                    .build()
                client.newCall(req).execute().use { res ->
                    val resStr = res.body?.string() ?: ""
                    val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                    if (res.isSuccessful && resJson.optBoolean("success", false)) {
                        return@withContext UploadGenericFileResult(
                            success = true,
                            fileName = fileName,
                            webViewLink = externalFileUrl,
                            ocrData = ocrData
                        )
                    }
                    lastErr = resJson.optString("error", "HTTP ${res.code}")
                }
            } catch (e: Exception) {
                lastErr = e.message ?: "통신 예외"
            }
        }
        UploadGenericFileResult(success = false, error = lastErr)
    }

    /**
     * 통화 녹음 파일 업로드 (파투 회원 → 파투 1회 단일 업로드 + BOTH 시 구글 시트 link_only / 비파투 회원 → 구글 드라이브 폴백)
     */
    suspend fun uploadCallRecording(
        file: File,
        fileName: String,
        contactName: String,
        callTime: String,
        userEmail: String,
        folderName: String = "[SheetBot] 통화 녹음",
        autoRecordSheet: Boolean = true,
        channelCount: Int = 2
    ): UploadRecordingResult = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        val isFtsMember = prefs?.isDestinationFileToSheet == true &&
            (prefs.isFtsPaired || !prefs.ftsPhoneNumber.isNullOrBlank())
        val isGoogleEnabled = prefs?.isDestinationGoogleSheet == true && prefs.hasGoogleAccount

        // 🌟 [파투 단일 통합 업로드 정책]
        // 파투 회원은 원본 오디오를 파투 서버에만 1회 업로드 (3.5MB 초과는 자동으로 파투 청크 업로드).
        // 구글 시트도 함께 쓰는 BOTH 회원은 구글 드라이브 재업로드 없이 시트봇에 link_only로 파투 링크만 기록.
        if (isFtsMember) {
            val ftsRes = FileToSheetClient.syncCardFileToFts(
                cardIdOrType = "call_recording",
                file = file,
                mimeType = "audio/mp4",
                memo = "$contactName ($callTime)",
                ocrType = "CALL_RECORDING",
                customFileName = fileName,
                contactName = contactName,
                callTime = callTime
            )
            if (ftsRes.success) {
                val ftsFileUrl = ftsRes.fileUrl
                if (isGoogleEnabled && !ftsFileUrl.isNullOrBlank()) {
                    syncRecordingLinkOnlyToSheetBot(
                        userEmail = userEmail,
                        fileName = fileName,
                        contactName = contactName,
                        callTime = callTime,
                        externalFileUrl = ftsFileUrl
                    )
                }
                return@withContext UploadRecordingResult(
                    success = true,
                    fileId = ftsRes.fileId,
                    fileName = fileName,
                    webViewLink = ftsFileUrl
                )
            }
            // 파투 전용 회원이면 실패 반환 (구글 미연동)
            if (!isGoogleEnabled) {
                return@withContext UploadRecordingResult(
                    success = false,
                    fileName = fileName,
                    error = ftsRes.error
                )
            }
            Log.w(TAG, "⚠️ 파투 통화녹음 업로드 실패로 구글 드라이브 폴백 전환: ${ftsRes.error}")
        }

        // [비파투 회원 전용 / 파투 불가 시 폴백] 시트봇 → 구글 드라이브 청크 분할 업로드
        try {
            val chunkResult = ChunkedUploader.uploadCallRecordingChunked(
                file = file,
                fileName = fileName,
                userEmail = userEmail,
                contactName = contactName,
                callTime = callTime,
                folderName = folderName,
                autoRecordSheet = autoRecordSheet,
                channelCount = channelCount
            )
            if (chunkResult.success) {
                Log.i(TAG, "🎉 [구글 드라이브 통화 녹음 청크 업로드 성공] $fileName (channels=$channelCount) -> $folderName")
                return@withContext UploadRecordingResult(
                    success = true,
                    fileId = chunkResult.fileId,
                    fileName = chunkResult.fileName ?: fileName,
                    webViewLink = chunkResult.webViewLink,
                    spreadsheetUrl = chunkResult.spreadsheetUrl
                )
            } else {
                Log.w(TAG, "통화 녹음 청크 업로드 실패: ${chunkResult.error}")
            }
        } catch (e: Exception) {
            Log.w(TAG, "통화 녹음 청크 업로드 예외: ${e.message}")
        }

        // 2. [2순위 폴백] 기존 단일 Base64 업로드
        //    이지데스크 프록시가 요청 본문을 10MB까지만 보존하므로, base64(약 4/3배 팽창) 후 10MB를 넘는 파일은
        //    잘려서 서버 JSON 파싱이 실패합니다. → 7MB 이하 파일만 폴백 허용
        val maxSingleUploadBytes = 7L * 1024 * 1024
        if (file.length() > maxSingleUploadBytes) {
            return@withContext UploadRecordingResult(
                success = false,
                error = "청크 업로드 실패 (파일 ${file.length() / 1024 / 1024}MB는 단일 업로드 한도 7MB 초과). 네트워크 확인 후 재시도해 주세요."
            )
        }
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val fileBytes = file.readBytes()
        val base64Str = android.util.Base64.encodeToString(fileBytes, android.util.Base64.NO_WRAP)

        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("fileName", fileName)
            put("contactName", contactName)
            put("callTime", callTime)
            put("folderName", folderName)
            put("autoRecordSheet", autoRecordSheet)
            put("channelCount", channelCount)
            put("fileBase64", base64Str)
        }
        val requestBody = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        var lastErr = "구글 드라이브 업로드 실패"
        for (host in hosts) {
            val endpoint = "$host/api/user/recordings/upload"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .post(requestBody)
                    .build()
                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    Log.i(TAG, "🎉 [통화 녹음 업로드 성공] $fileName -> $folderName")
                    val resWebLink = resJson.optString("webViewLink").takeIf { it.isNotBlank() }
                    val resFileName = resJson.optString("fileName", fileName)
                    return@withContext UploadRecordingResult(
                        success = true,
                        fileId = resJson.optString("fileId").takeIf { it.isNotBlank() },
                        fileName = resFileName,
                        webViewLink = resWebLink,
                        spreadsheetUrl = resJson.optString("spreadsheetUrl").takeIf { it.isNotBlank() }
                    )
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    lastErr = "$host: $msg"
                    Log.w(TAG, "통화 녹음 업로드 실패 ($host): $msg")
                }
            } catch (e: Exception) {
                lastErr = "$host: ${e.message}"
                Log.w(TAG, "통화 녹음 업로드 통신 예외 ($host): ${e.message}")
            }
        }
        UploadRecordingResult(success = false, error = lastErr)
    }

    /**
     * 스마트폰 회의 녹음 파일 구글 드라이브 및 [SheetBot] 회의록 대장 자동 업로드
     */
    suspend fun uploadMeetingRecording(
        file: File,
        fileName: String,
        topic: String,
        meetingTime: String,
        userEmail: String,
        folderName: String = "[SheetBot] 회의 녹음"
    ): UploadRecordingResult = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        val isFtsMember = prefs?.isDestinationFileToSheet == true &&
            (prefs.isFtsPaired || !prefs.ftsPhoneNumber.isNullOrBlank())
        val isGoogleEnabled = prefs?.isDestinationGoogleSheet == true && prefs.hasGoogleAccount

        // 🌟 [파투 단일 통합 업로드 정책] 파투 회원은 파투에만 1회 업로드 (+ BOTH 시 구글 시트 link_only)
        if (isFtsMember) {
            val ftsRes = FileToSheetClient.syncCardFileToFts(
                cardIdOrType = "meeting_recording",
                file = file,
                mimeType = "audio/mp4",
                memo = "$topic ($meetingTime)",
                ocrType = "MEETING_RECORDING",
                customFileName = fileName,
                contactName = topic,
                callTime = meetingTime
            )
            if (ftsRes.success) {
                val ftsFileUrl = ftsRes.fileUrl
                if (isGoogleEnabled && !ftsFileUrl.isNullOrBlank()) {
                    syncRecordingLinkOnlyToSheetBot(
                        userEmail = userEmail,
                        fileName = fileName,
                        contactName = topic,
                        callTime = meetingTime,
                        externalFileUrl = ftsFileUrl,
                        summary = "파투(FileToSheet) 회의록 업로드 및 AI 분석 완료"
                    )
                }
                return@withContext UploadRecordingResult(
                    success = true,
                    fileId = ftsRes.fileId,
                    fileName = fileName,
                    webViewLink = ftsFileUrl
                )
            }
            if (!isGoogleEnabled) {
                return@withContext UploadRecordingResult(
                    success = false,
                    fileName = fileName,
                    error = ftsRes.error
                )
            }
            Log.w(TAG, "⚠️ 파투 회의녹음 업로드 실패로 구글 드라이브 폴백 전환: ${ftsRes.error}")
        }
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val fileBytes = file.readBytes()
        val base64Str = android.util.Base64.encodeToString(fileBytes, android.util.Base64.NO_WRAP)

        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("fileName", fileName)
            put("topic", topic)
            put("meetingTime", meetingTime)
            put("folderName", folderName)
            put("fileBase64", base64Str)
        }
        val requestBody = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        var lastErr = "회의 녹음 구글 드라이브 업로드 실패"
        for (host in hosts) {
            val endpoint = "$host/api/user/meetings/upload"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .post(requestBody)
                    .build()
                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    Log.i(TAG, "🎉 [회의 녹음 업로드 성공] $fileName -> $folderName")
                    val resWebLink = resJson.optString("webViewLink").takeIf { it.isNotBlank() }
                    val resFileName = resJson.optString("fileName", fileName)
                    return@withContext UploadRecordingResult(
                        success = true,
                        fileId = resJson.optString("fileId").takeIf { it.isNotBlank() },
                        fileName = resFileName,
                        webViewLink = resWebLink,
                        spreadsheetUrl = resJson.optString("spreadsheetUrl").takeIf { it.isNotBlank() }
                    )
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    lastErr = "$host: $msg"
                    Log.w(TAG, "회의 녹음 업로드 실패 ($host): $msg")
                }
            } catch (e: Exception) {
                lastErr = "$host: ${e.message}"
                Log.w(TAG, "회의 녹음 업로드 통신 예외 ($host): ${e.message}")
            }
        }
        UploadRecordingResult(success = false, error = lastErr)
    }

    data class CompanyResearchResult(
        val success: Boolean,
        val companyName: String = "",
        val domain: String = "",
        val businessNumber: String = "",
        val reportUuid: String = "",
        val shareUrl: String = "",
        val driveHtmlUrl: String = "",
        val docUrl: String = "",
        val sheetUrl: String = "",
        val taxStatus: String = "",
        val employeeCount: String = "",
        val avgSalary: String = "",
        val smppSummary: String = "",
        val contractSummary: String = "",
        val grantsSummary: String = "",
        val webTechSummary: String = "",
        val summary: String = "",
        val error: String? = null
    )

    /**
     * AI 멀티모달(텍스트/URL/이미지/PDF) 기업 심층 리서치 & HTML 보고서 생성 요청
     */
    suspend fun requestCompanyResearch(
        companyName: String,
        domain: String,
        userEmail: String,
        sourceText: String = "",
        sourceUrl: String = "",
        file: File? = null,
        fileName: String? = null,
        mimeType: String = "image/jpeg"
    ): CompanyResearchResult = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastErr = "기업 리서치 요청 실패"

        for (host in hosts) {
            val endpoint = "$host/api/user/company-research"
            try {
                val requestBuilder = Request.Builder().url(endpoint)
                prefs?.visitorSessionId?.takeIf { it.isNotBlank() }?.let {
                    requestBuilder.addHeader("x-visitor-session-id", it)
                }
                if (userEmail.isNotBlank()) {
                    requestBuilder.addHeader("x-sheetbot-user-email", userEmail)
                }

                val requestBody: RequestBody = if (file != null && file.exists()) {
                    val safeName = fileName?.takeIf { it.isNotBlank() } ?: file.name
                    val mediaType = mimeType.toMediaTypeOrNull() ?: "application/octet-stream".toMediaTypeOrNull()
                    MultipartBody.Builder()
                        .setType(MultipartBody.FORM)
                        .addFormDataPart("userEmail", userEmail)
                        .addFormDataPart("companyName", companyName)
                        .addFormDataPart("domain", domain)
                        .addFormDataPart("sourceText", sourceText)
                        .addFormDataPart("sourceUrl", sourceUrl)
                        .addFormDataPart("file", safeName, file.asRequestBody(mediaType))
                        .build()
                } else {
                    val json = JSONObject().apply {
                        put("userEmail", userEmail)
                        put("companyName", companyName)
                        put("domain", domain)
                        put("sourceText", sourceText)
                        put("sourceUrl", sourceUrl)
                    }
                    json.toString().toRequestBody(JSON_MEDIA_TYPE)
                }

                val request = requestBuilder.post(requestBody).build()
                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val shareUrl = resJson.optString("shareUrl", resJson.optString("docUrl", ""))
                    return@withContext CompanyResearchResult(
                        success = true,
                        companyName = resJson.optString("companyName", companyName),
                        domain = resJson.optString("domain", domain),
                        businessNumber = resJson.optString("businessNumber", ""),
                        reportUuid = resJson.optString("reportUuid", ""),
                        shareUrl = shareUrl,
                        driveHtmlUrl = resJson.optString("driveHtmlUrl", ""),
                        docUrl = resJson.optString("docUrl", shareUrl),
                        sheetUrl = resJson.optString("sheetUrl", ""),
                        taxStatus = resJson.optString("taxStatus", "-"),
                        employeeCount = resJson.optString("employeeCount", "-"),
                        avgSalary = resJson.optString("avgSalary", "-"),
                        smppSummary = resJson.optString("smppSummary", "-"),
                        contractSummary = resJson.optString("contractSummary", "-"),
                        grantsSummary = resJson.optString("grantsSummary", "-"),
                        webTechSummary = resJson.optString("webTechSummary", "-"),
                        summary = resJson.optString("summary", "")
                    )
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    lastErr = "$host: $msg"
                }
            } catch (e: Exception) {
                lastErr = "$host: ${e.message}"
            }
        }
        CompanyResearchResult(success = false, error = lastErr)
    }

    /**
     * AI 법률·계약 자문, 독소 조항 분석 및 심층 보고서 요청 (사진/파일 첨부 지원)
     */
    suspend fun requestLawAdvisory(
        query: String,
        userEmail: String,
        file: File? = null,
        fileName: String? = null,
        mimeType: String = "image/jpeg"
    ): LawAdvisoryResult = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        val isFts = prefs?.isDestinationFileToSheet == true
        val isGoogle = prefs?.isDestinationGoogleSheet == true && prefs.hasGoogleAccount
        val effectiveFileName = fileName?.takeIf { it.isNotBlank() } ?: file?.name ?: "법률자문질의"

        // 1. 시트봇 서버(/api/user/law-advisory) 법제처 법령 & 대법원 판례 분석 시도
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastErr = "법률 자문 요청 실패"
        var serverResult: LawAdvisoryResult? = null

        for (host in hosts) {
            val endpoint = "$host/api/user/law-advisory"
            try {
                val request = if (file != null && file.exists()) {
                    val actualMime = mimeType.toMediaTypeOrNull() ?: "application/octet-stream".toMediaTypeOrNull()!!
                    val fileBody = file.asRequestBody(actualMime)
                    val multipartBody = MultipartBody.Builder()
                        .setType(MultipartBody.FORM)
                        .addFormDataPart("userEmail", userEmail)
                        .addFormDataPart("query", query)
                        .addFormDataPart("file", effectiveFileName, fileBody)
                        .build()

                    Request.Builder()
                        .url(endpoint)
                        .post(multipartBody)
                        .build()
                } else {
                    val json = JSONObject().apply {
                        put("userEmail", userEmail)
                        put("query", query)
                    }
                    Request.Builder()
                        .url(endpoint)
                        .post(json.toString().toRequestBody(JSON_MEDIA_TYPE))
                        .build()
                }

                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    serverResult = LawAdvisoryResult(
                        success = true,
                        advisoryId = resJson.optString("advisoryId", ""),
                        executiveSummary = resJson.optString("executiveSummary", ""),
                        lawTitle = resJson.optString("lawTitle", ""),
                        lawLink = resJson.optString("lawLink", ""),
                        caseNumber = resJson.optString("caseNumber", ""),
                        rulingSummary = resJson.optString("rulingSummary", ""),
                        reportUrl = resJson.optString("reportUrl", ""),
                        sheetUrl = resJson.optString("sheetUrl", ""),
                        fileDriveUrl = resJson.optString("fileDriveUrl", ""),
                        documentSummary = resJson.optString("documentSummary", "")
                    )
                    break
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    lastErr = "$host: $msg"
                }
            } catch (e: Exception) {
                lastErr = "$host: ${e.message}"
            }
        }

        // 2. 파일투시트(FileToSheet) 연동 시 원본 서류 파일 및 법률 검토 결과 동시 업로드
        if (isFts) {
            val prebuiltRow = serverResult?.let { sr ->
                JSONObject().apply {
                    put("검토일시", nowKstStr())
                    put("문서/질의제목", query.ifBlank { effectiveFileName })
                    put("법률검토요약", sr.executiveSummary.ifBlank { sr.documentSummary })
                    put("리스크수준", if (sr.lawTitle.isNotBlank()) "법령: ${sr.lawTitle}" else "주의 🟡")
                    put("권고사항", sr.rulingSummary.ifBlank { "판례: ${sr.caseNumber}" })
                }
            }

            val ftsRes = if (file != null && file.exists()) {
                FileToSheetClient.syncCardFileToFts(
                    cardIdOrType = "law_advisory",
                    file = file,
                    mimeType = mimeType,
                    memo = query.ifBlank { effectiveFileName },
                    ocrType = "LAW_ADVISORY",
                    customFileName = effectiveFileName,
                    rowData = prebuiltRow
                )
            } else {
                val fallbackRow = prebuiltRow ?: JSONObject().apply {
                    put("검토일시", nowKstStr())
                    put("문서/질의제목", query)
                    put("법률검토요약", query)
                    put("리스크수준", "검토요청")
                    put("권고사항", "모바일 법률 질의 접수")
                }
                FileToSheetClient.syncCardRowToFts(
                    cardIdOrType = "law_advisory",
                    rowData = fallbackRow,
                    memo = query
                )
            }

            if (serverResult != null) {
                return@withContext serverResult
            }
            if (ftsRes.success) {
                val dataObj = ftsRes.data
                val summaryStr = dataObj?.optString("법률검토요약")?.takeIf { it.isNotBlank() }
                    ?: "첨부 서류 및 법률 질의가 파일투시트 [법률계약검토대장]에 적재되었습니다."
                val riskStr = dataObj?.optString("리스크수준")?.takeIf { it.isNotBlank() } ?: "AI 계약 검토"
                val recStr = dataObj?.optString("권고사항")?.takeIf { it.isNotBlank() } ?: "파일투시트 시트 참조"
                return@withContext LawAdvisoryResult(
                    success = true,
                    executiveSummary = "$summaryStr\n\n[권고사항] $recStr",
                    lawTitle = riskStr,
                    caseNumber = effectiveFileName,
                    rulingSummary = recStr
                )
            } else if (!isGoogle) {
                return@withContext LawAdvisoryResult(
                    success = false,
                    error = ftsRes.error ?: lastErr
                )
            }
        }

        serverResult ?: LawAdvisoryResult(success = false, error = lastErr)
    }

    /**
     * ✍️ AI 네이버 블로그 자동 포스팅 및 원고 집필 요청 (사진 복수 첨부 + 벤치마킹 URL 3개 스크래핑 분석)
     */
    suspend fun requestBlogAutomation(
        topic: String,
        keywords: String,
        refUrl1: String = "",
        refUrl2: String = "",
        refUrl3: String = "",
        naverBlogId: String = "",
        files: List<File> = emptyList(),
        userEmail: String
    ): BlogPostResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastErr = "블로그 포스팅 원고 작성 요청 실패"

        for (host in hosts) {
            val endpoint = "$host/api/user/blog/post"
            try {
                val multipartBuilder = MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart("userEmail", userEmail)
                    .addFormDataPart("topic", topic)
                    .addFormDataPart("keywords", keywords)
                    .addFormDataPart("refUrl1", refUrl1)
                    .addFormDataPart("refUrl2", refUrl2)
                    .addFormDataPart("refUrl3", refUrl3)
                    .addFormDataPart("naverBlogId", naverBlogId)

                for (f in files) {
                    if (f.exists()) {
                        val fileBody = f.asRequestBody("image/jpeg".toMediaTypeOrNull())
                        multipartBuilder.addFormDataPart("files", f.name, fileBody)
                    }
                }

                val request = Request.Builder()
                    .url(endpoint)
                    .post(multipartBuilder.build())
                    .build()

                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val tagsArray = resJson.optJSONArray("tags")
                    val tagsList = mutableListOf<String>()
                    if (tagsArray != null) {
                        for (i in 0 until tagsArray.length()) {
                            tagsList.add(tagsArray.optString(i))
                        }
                    }

                    return@withContext BlogPostResult(
                        success = true,
                        blogId = resJson.optString("blogId", ""),
                        title = resJson.optString("title", ""),
                        summary = resJson.optString("summary", ""),
                        charCount = resJson.optInt("charCount", 0),
                        imageCount = resJson.optInt("imageCount", 0),
                        reportUrl = resJson.optString("reportUrl", ""),
                        sheetUrl = resJson.optString("sheetUrl", ""),
                        naverPostUrl = resJson.optString("naverPostUrl", ""),
                        naverBlogId = resJson.optString("naverBlogId", naverBlogId),
                        naverBlogUrl = resJson.optString("naverBlogUrl", ""),
                        naverWriteUrl = resJson.optString("naverWriteUrl", ""),
                        driveFolderUrl = resJson.optString("driveFolderUrl", ""),
                        tags = tagsList
                    )
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    lastErr = "$host: $msg"
                }
            } catch (e: Exception) {
                lastErr = "$host: ${e.message}"
            }
        }
        BlogPostResult(success = false, error = lastErr)
    }

    /**
     * 📸 AI 인스타그램 피드 캡션 및 해시태그 생성 요청 (사진 복수 첨부 + 벤치마킹 링크 분석)
     */
    suspend fun requestInstagramAutomation(
        topic: String,
        keywords: String,
        tone: String = "감성 & 친근한 후기",
        refUrl1: String = "",
        refUrl2: String = "",
        refUrl3: String = "",
        instagramId: String = "",
        files: List<File> = emptyList(),
        userEmail: String
    ): InstagramPostResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastErr = "인스타그램 콘텐츠 생성 요청 실패"

        for (host in hosts) {
            val endpoint = "$host/api/user/instagram/post"
            try {
                val multipartBuilder = MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart("userEmail", userEmail)
                    .addFormDataPart("topic", topic)
                    .addFormDataPart("keywords", keywords)
                    .addFormDataPart("tone", tone)
                    .addFormDataPart("refUrl1", refUrl1)
                    .addFormDataPart("refUrl2", refUrl2)
                    .addFormDataPart("refUrl3", refUrl3)
                    .addFormDataPart("instagramId", instagramId)

                for (f in files) {
                    if (f.exists()) {
                        val fileBody = f.asRequestBody("image/jpeg".toMediaTypeOrNull())
                        multipartBuilder.addFormDataPart("files", f.name, fileBody)
                    }
                }

                val request = Request.Builder()
                    .url(endpoint)
                    .post(multipartBuilder.build())
                    .build()

                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    return@withContext InstagramPostResult(
                        success = true,
                        instagramId = resJson.optString("instagramId", ""),
                        hook = resJson.optString("hook", ""),
                        caption = resJson.optString("caption", ""),
                        hashtags = resJson.optString("hashtags", ""),
                        summary = resJson.optString("summary", ""),
                        imageCount = resJson.optInt("imageCount", 0),
                        reportUrl = resJson.optString("reportUrl", ""),
                        sheetUrl = resJson.optString("sheetUrl", ""),
                        instagramPostUrl = resJson.optString("instagramPostUrl", ""),
                        instagramHandle = resJson.optString("instagramHandle", instagramId),
                        instagramAccountUrl = resJson.optString("instagramAccountUrl", ""),
                        driveFolderUrl = resJson.optString("driveFolderUrl", "")
                    )
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    lastErr = "$host: $msg"
                }
            } catch (e: Exception) {
                lastErr = "$host: ${e.message}"
            }
        }
        InstagramPostResult(success = false, error = lastErr)
    }

    /**
     * 🎭 AI 전속 모델 홍보 대본 자동 추천 (Gemini)
     */
    suspend fun requestAiModelSuggestScript(
        topic: String,
        modelName: String = "",
        modelVoice: String = "",
        userEmail: String,
        phoneNumber: String = ""
    ): String = withContext(Dispatchers.IO) {
        if (userEmail.isBlank() && phoneNumber.isBlank()) {
            throw IllegalStateException("구글 계정 로그인 또는 파투(FileToSheet) 휴대폰 로그인이 필요합니다.")
        }
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val jsonPayload = JSONObject().apply {
            put("topic", topic)
            put("modelName", modelName)
            put("modelVoice", modelVoice)
            put("userEmail", userEmail)
            put("phoneNumber", phoneNumber)
        }.toString()

        val encTopic = java.net.URLEncoder.encode(topic, "UTF-8")
        val encModel = java.net.URLEncoder.encode(modelName, "UTF-8")
        val encVoice = java.net.URLEncoder.encode(modelVoice, "UTF-8")
        val encEmail = java.net.URLEncoder.encode(userEmail, "UTF-8")
        val encPhone = java.net.URLEncoder.encode(phoneNumber, "UTF-8")

        var serverError: String? = null
        for (host in hosts) {
            val endpoint = "$host/api/user/ai-model/script?topic=$encTopic&modelName=$encModel&modelVoice=$encVoice&userEmail=$encEmail&phone=$encPhone"
            try {
                val reqBuilder = Request.Builder()
                    .url(endpoint)
                    .post(jsonPayload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                    .header("x-sheetbot-topic", encTopic)
                    .header("x-sheetbot-model-name", encModel)
                    .header("x-sheetbot-model-voice", encVoice)
                if (userEmail.isNotBlank()) {
                    reqBuilder.header("x-sheetbot-user-email", userEmail)
                }
                if (phoneNumber.isNotBlank()) {
                    reqBuilder.header("x-filetosheet-phone", phoneNumber)
                }
                val response = longTimeoutClient.newCall(reqBuilder.build()).execute()
                val body = response.body?.string() ?: ""
                if (body.startsWith("{")) {
                    val resJson = JSONObject(body)
                    if (resJson.optBoolean("success", false)) {
                        val s = resJson.optString("script", "").trim()
                        if (s.isNotBlank()) return@withContext s
                    } else {
                        val err = resJson.optString("error", "")
                        if (err.isNotBlank()) {
                            serverError = err
                            Log.w(TAG, "대본 추천 API 에러 응답 ($host): $err")
                        }
                    }
                } else if (response.code == 401) {
                    throw IllegalStateException("구글 계정 로그인 또는 파투(FileToSheet) 휴대폰 로그인이 필요합니다.")
                }
            } catch (e: Exception) {
                if (e is IllegalStateException) throw e
                Log.w(TAG, "대본 추천 호스트 실패 ($host): ${e.message}")
            }
        }

        if (!serverError.isNullOrBlank()) {
            throw IllegalStateException(serverError)
        }

        // 로그인된 상태에서 일시적 네트워크 순단 시 페르소나 맞춤형 쇼츠 대본 보조
        val fallbackModel = if (modelName.isNotBlank()) modelName else "지아"
        """
        |[연기 지시: 카메라를 정면으로 바라보며 밝고 자신감 있는 미소로 시작]
        |잠깐 스크롤 멈추세요! 설마 아직도 불편하게 고민하고 계신가요?
        |
        |[연기 지시: 제품의 핵심을 또렷하게 짚으며 설득력 있는 톤으로]
        |드디어 압도적인 완성도로 찾아온 '${topic}'!
        |직접 사용해보니 디테일한 사용감부터 세련된 디자인까지 기대 이상이네요.
        |
        |[연기 지시: 활기차게 미소 지으며 아래 링크를 가리키듯]
        |놓치면 후회할 특별 혜택, 지금 바로 프로필 링크에서 가장 먼저 확인해 보세요!
        """.trimMargin()
    }

    /**
     * 🎬 AI 전속 모델 홍보 쇼츠 영상 생성 (Veo 3 + TTS + 이미지 합성)
     */
    suspend fun requestAiModelShortsVideo(
        topic: String,
        script: String,
        modelName: String = "",
        modelVoice: String = "",
        modelStyle: String = "",
        file: File? = null,
        userEmail: String,
        phoneNumber: String = ""
    ): AiModelShortsResult = withContext(Dispatchers.IO) {
        if (userEmail.isBlank() && phoneNumber.isBlank()) {
            return@withContext AiModelShortsResult(
                success = false,
                error = "구글 계정 로그인 또는 파투(FileToSheet) 휴대폰 로그인이 필요합니다."
            )
        }
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastErr = "AI 전속 모델 쇼츠 영상 생성 실패"

        for (host in hosts) {
            val endpoint = "$host/api/user/ai-model/generate-video"
            try {
                val multipartBuilder = MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart("userEmail", userEmail)
                    .addFormDataPart("phoneNumber", phoneNumber)
                    .addFormDataPart("topic", topic)
                    .addFormDataPart("script", script)
                    .addFormDataPart("modelName", modelName)
                    .addFormDataPart("modelVoice", modelVoice)
                    .addFormDataPart("modelStyle", modelStyle)

                file?.let { f ->
                    if (f.exists() && f.length() > 0) {
                        val mediaType = "image/jpeg".toMediaType()
                        multipartBuilder.addFormDataPart("file", f.name, f.asRequestBody(mediaType))
                    }
                }

                val req = Request.Builder()
                    .url(endpoint)
                    .post(multipartBuilder.build())
                    .build()

                val response = longTimeoutClient.newCall(req).execute()
                val body = response.body?.string() ?: ""
                val resJson = JSONObject(body)

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    return@withContext AiModelShortsResult(
                        success = true,
                        videoUrl = resJson.optString("videoUrl", ""),
                        thumbnailUrl = resJson.optString("thumbnailUrl", ""),
                        script = resJson.optString("script", script),
                        topic = resJson.optString("topic", topic),
                        sheetUrl = resJson.optString("sheetUrl", ""),
                        driveFolderUrl = resJson.optString("driveFolderUrl", ""),
                        durationSeconds = resJson.optInt("durationSeconds", 8)
                    )
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    lastErr = "$host: $msg"
                }
            } catch (e: Exception) {
                lastErr = "$host: ${e.message}"
            }
        }
        AiModelShortsResult(success = false, error = lastErr)
    }

    /**
     * 🌐 AI 모바일 홈페이지 생성 요청 (사진 복수 첨부 + AI 맞춤 카피/메뉴 구성)
     */
    suspend fun requestCreateMobileSite(
        title: String,
        category: String = "카페 / 베이커리",
        description: String = "",
        phone: String = "",
        address: String = "",
        businessHours: String = "매일 10:00 ~ 22:00",
        notice: String = "",
        themeColor: String = "emerald",
        files: List<File> = emptyList(),
        userEmail: String
    ): MobileSiteResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastErr = "모바일 홈페이지 생성 요청 실패"

        for (host in hosts) {
            val endpoint = "$host/api/user/site"
            try {
                val multipartBuilder = MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart("userEmail", userEmail)
                    .addFormDataPart("title", title)
                    .addFormDataPart("category", category)
                    .addFormDataPart("description", description)
                    .addFormDataPart("phone", phone)
                    .addFormDataPart("address", address)
                    .addFormDataPart("businessHours", businessHours)
                    .addFormDataPart("notice", notice)
                    .addFormDataPart("themeColor", themeColor)

                for (f in files) {
                    if (f.exists()) {
                        val fileBody = f.asRequestBody("image/jpeg".toMediaTypeOrNull())
                        multipartBuilder.addFormDataPart("files", f.name, fileBody)
                    }
                }

                val request = Request.Builder()
                    .url(endpoint)
                    .post(multipartBuilder.build())
                    .build()

                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    return@withContext MobileSiteResult(
                        success = true,
                        siteId = resJson.optString("siteId", ""),
                        title = resJson.optString("title", ""),
                        slogan = resJson.optString("slogan", ""),
                        description = resJson.optString("description", ""),
                        category = resJson.optString("category", ""),
                        siteUrl = resJson.optString("siteUrl", ""),
                        sheetUrl = resJson.optString("sheetUrl", ""),
                        notice = resJson.optString("notice", ""),
                        bannerCount = resJson.optInt("bannerCount", 0),
                        driveFolderUrl = resJson.optString("driveFolderUrl", "")
                    )
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    lastErr = "$host: $msg"
                }
            } catch (e: Exception) {
                lastErr = "$host: ${e.message}"
            }
        }
        MobileSiteResult(success = false, error = lastErr)
    }

    /**
     * 🌐 AI 모바일 홈페이지 정보 실시간 수정 (공지, 영업시간, 연락처 등)
     */
    suspend fun requestUpdateMobileSite(
        siteId: String,
        notice: String? = null,
        businessHours: String? = null,
        phone: String? = null,
        address: String? = null,
        slogan: String? = null
    ): Boolean = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("siteId", siteId)
            notice?.let { put("notice", it) }
            businessHours?.let { put("businessHours", it) }
            phone?.let { put("phone", it) }
            address?.let { put("address", it) }
            slogan?.let { put("slogan", it) }
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/site"
            try {
                val request = Request.Builder().url(endpoint).put(body).build()
                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    return@withContext true
                }
            } catch (e: Exception) {
                Log.w(TAG, "홈페이지 수정 실패 ($host): ${e.message}")
            }
        }
        false
    }

    /**
     * 사진 및 일반 파일 구글 드라이브 및 [SheetBot] 파일 업로드 대장 시트 업로드 (AI OCR 지원)
     */
    suspend fun uploadGenericFile(
        file: File,
        fileName: String,
        mimeType: String,
        userEmail: String,
        folderName: String = "[SheetBot] 파일 보관함",
        memo: String = "스마트폰 시트봇 에이전트 업로드",
        autoRecordSheet: Boolean = true,
        ocrType: String? = null
    ): UploadGenericFileResult = withContext(Dispatchers.IO) {
        // 1. [1순위] 터널 안심 청크 분할 업로드 (ChunkedUploader)
        try {
            val chunkResult = ChunkedUploader.uploadFileChunked(
                file = file,
                fileName = fileName,
                mimeType = mimeType,
                userEmail = userEmail,
                folderName = folderName,
                memo = memo,
                autoRecordSheet = autoRecordSheet,
                ocrType = ocrType
            )
            if (chunkResult.success) {
                Log.i(TAG, "🎉 [파일 청크 업로드 성공] $fileName -> $folderName (ocr: $ocrType)")
                val jobId = chunkResult.jobId
                val status = chunkResult.status

                if (ocrType.equals("BUSINESS_CARD", ignoreCase = true) && status == "PROCESSING" && jobId != null) {
                    Log.i(TAG, "⏳ [명함 비동기 수거 시작] jobId: $jobId -> 타임아웃 없는 안전 폴링 개시")
                    return@withContext pollBusinessCardStatus(jobId, fileName, folderName)
                }

                return@withContext UploadGenericFileResult(
                    success = true,
                    fileId = chunkResult.fileId,
                    fileName = chunkResult.fileName ?: fileName,
                    folderName = chunkResult.folderName ?: folderName,
                    webViewLink = chunkResult.webViewLink,
                    spreadsheetUrl = chunkResult.spreadsheetUrl,
                    message = chunkResult.message ?: "업로드 완료",
                    ocrType = chunkResult.ocrType ?: ocrType,
                    ocrData = chunkResult.ocrData,
                    jobId = jobId,
                    status = status
                )
            } else {
                Log.w(TAG, "파일 청크 업로드 실패, 기존 단일 업로드로 폴백: ${chunkResult.error}")
            }
        } catch (e: Exception) {
            Log.w(TAG, "파일 청크 업로드 예외, 단일 업로드 폴백: ${e.message}")
        }

        // 2. [2순위 폴백] 기존 단일 Base64 업로드
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val fileBytes = file.readBytes()
        val base64Str = android.util.Base64.encodeToString(fileBytes, android.util.Base64.NO_WRAP)

        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("fileName", fileName)
            put("folderName", folderName)
            put("memo", memo)
            put("autoRecordSheet", autoRecordSheet)
            put("deviceId", "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
            put("fileBase64", base64Str)
            put("mimeType", mimeType)
            if (!ocrType.isNullOrBlank()) {
                put("ocrType", ocrType)
            }
        }
        val requestBody = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        var lastError = "구글 드라이브 파일 업로드에 실패했습니다."

        for (host in hosts) {
            val endpoint = "$host/api/user/files/upload"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .header("Connection", "close")
                    .post(requestBody)
                    .build()
                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    Log.i(TAG, "🎉 [파일 업로드 성공] $fileName -> $folderName (ocr: $ocrType)")
                    val jobId = resJson.optString("jobId").takeIf { it.isNotBlank() }
                    val status = resJson.optString("status")

                    // 만약 명함이고 백그라운드 분석 중(PROCESSING)이면 비동기 폴링으로 안전 수거 (Zero-Timeout)
                    if (ocrType.equals("BUSINESS_CARD", ignoreCase = true) && status == "PROCESSING" && jobId != null) {
                        Log.i(TAG, "⏳ [명함 비동기 수거 시작] jobId: $jobId -> 타임아웃 없는 안전 폴링 개시")
                        return@withContext pollBusinessCardStatus(jobId, fileName, folderName)
                    }

                    return@withContext UploadGenericFileResult(
                        success = true,
                        fileId = resJson.optString("fileId").takeIf { it.isNotBlank() },
                        fileName = resJson.optString("fileName", fileName),
                        folderName = resJson.optString("folderName", folderName),
                        webViewLink = resJson.optString("webViewLink").takeIf { it.isNotBlank() },
                        spreadsheetUrl = resJson.optString("spreadsheetUrl").takeIf { it.isNotBlank() },
                        message = resJson.optString("message", "업로드 완료"),
                        ocrType = resJson.optString("ocrType").takeIf { it.isNotBlank() } ?: ocrType,
                        ocrData = resJson.optJSONObject("ocrData"),
                        jobId = jobId,
                        status = status
                    )
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    lastError = msg
                    Log.w(TAG, "파일 업로드 실패 ($host): $msg")
                }
            } catch (e: Exception) {
                lastError = e.message ?: "통신 오류"
                Log.w(TAG, "파일 업로드 통신 예외 ($host): ${e.message}")
                // 만약 SocketTimeoutException 등 서버 처리 중 발생한 소켓 타임아웃이라면,
                // 이미 서버에 데이터가 도달하여 백그라운드에서 처리 중일 가능성이 높으므로
                // 중복 업로드를 방지하기 위해 2차 호스트로 동일 파일 재전송을 중단합니다.
                if (e is java.net.SocketTimeoutException) {
                    Log.w(TAG, "⏳ 소켓 타임아웃 감지 -> 중복 업로드 방지를 위해 추가 호스트 재전송 중단")
                    break
                }
            }
        }
        UploadGenericFileResult(success = false, error = lastError)
    }

    /**
     * 명함 AI OCR 비동기 작업 수거 (Zero-Timeout 아키텍처)
     * 1.5초 간격으로 가볍게 확인하여 타임아웃 없이 100% 안전하게 결과를 회수합니다.
     */
    suspend fun pollBusinessCardStatus(
        jobId: String,
        fallbackFileName: String = "명함",
        fallbackFolderName: String = "[SheetBot] 명함 보관함"
    ): UploadGenericFileResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val maxAttempts = 60 // 1.5초 * 60회 = 최대 90초 대기 (일시적 구글 지연 시에도 타임아웃 오류 방지)

        for (attempt in 1..maxAttempts) {
            kotlinx.coroutines.delay(1500)

            for (host in hosts) {
                val endpoint = "$host/api/user/files/card-status?jobId=$jobId"
                try {
                    val request = Request.Builder().url(endpoint).get().build()
                    val response = client.newCall(request).execute()
                    val resStr = response.body?.string() ?: ""
                    val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                    if (response.isSuccessful && resJson.optBoolean("success", false)) {
                        val status = resJson.optString("status")
                        if (status == "COMPLETED") {
                            Log.i(TAG, "🎉 [명함 AI 분석 수거 완료] attempt: $attempt, jobId: $jobId")
                            return@withContext UploadGenericFileResult(
                                success = true,
                                fileName = resJson.optString("fileName", fallbackFileName),
                                folderName = resJson.optString("folderName", fallbackFolderName),
                                spreadsheetUrl = resJson.optString("spreadsheetUrl").takeIf { it.isNotBlank() },
                                message = resJson.optString("message", "명함 분석 완료"),
                                ocrType = "BUSINESS_CARD",
                                ocrData = resJson.optJSONObject("ocrData"),
                                jobId = jobId,
                                status = "COMPLETED"
                            )
                        } else if (status == "FAILED") {
                            val err = resJson.optString("error", "명함 분석 실패")
                            Log.w(TAG, "명함 분석 실패 판정: $err")
                            return@withContext UploadGenericFileResult(
                                success = false,
                                error = err,
                                jobId = jobId,
                                status = "FAILED"
                            )
                        }
                        // 아직 PROCESSING 중이면 다음 시도로 계속
                        break
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "명함 상태 폴링 통신 예외 ($host): ${e.message}")
                }
            }
        }

        UploadGenericFileResult(
            success = false,
            error = "AI 분석 대기 시간이 초과되었습니다.",
            jobId = jobId,
            status = "TIMEOUT"
        )
    }

    /**
     * 웹 링크 및 유튜브 영상 구글 시트 자동 스크랩 및 AI 요약
     */
    suspend fun bookmarkLink(
        userEmail: String,
        url: String,
        rawText: String? = null,
        memo: String = "스마트폰 공유하기(Share) 스크랩",
        deviceId: String? = null
    ): BookmarkResult = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        if (prefs?.isDestinationFileToSheet == true) {
            val categoryLabel = if (url.contains("youtube.com") || url.contains("youtu.be")) "🎬 유튜브" else "🌐 웹사이트"
            val rowData = JSONObject().apply {
                put("등록일시", nowKstStr())
                put("구분", categoryLabel)
                put("제목", rawText?.takeIf { it.isNotBlank() } ?: url)
                put("URL", url)
                put("출처", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL}")
                put("AI요약", rawText ?: "")
                put("메모", memo)
            }
            val ftsRes = FileToSheetClient.syncCardRowToFts("link_scrap", rowData, memo = memo)
            if (!prefs.isDestinationGoogleSheet || !prefs.hasGoogleAccount) {
                return@withContext BookmarkResult(
                    success = ftsRes.success,
                    category = categoryLabel,
                    title = rawText?.takeIf { it.isNotBlank() } ?: url,
                    url = url,
                    message = ftsRes.message ?: "파일투시트 스크랩 완료",
                    error = ftsRes.error
                )
            }
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("url", url)
            put("rawText", rawText ?: "")
            put("memo", memo)
            put("deviceId", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/links/bookmark"
            try {
                val request = Request.Builder().url(endpoint).post(body).build()
                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    Log.i(TAG, "🎉 [링크 스크랩 성공] $url (${resJson.optString("title")})")
                    return@withContext BookmarkResult(
                        success = true,
                        category = resJson.optString("category", "🌐 웹사이트"),
                        title = resJson.optString("title", url),
                        url = resJson.optString("url", url),
                        siteName = resJson.optString("siteName"),
                        aiSummary = resJson.optString("aiSummary"),
                        spreadsheetUrl = resJson.optString("spreadsheetUrl").takeIf { it.isNotBlank() },
                        message = resJson.optString("message", "스크랩 완료")
                    )
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    Log.w(TAG, "링크 스크랩 실패 ($host): $msg")
                }
            } catch (e: Exception) {
                Log.w(TAG, "링크 스크랩 통신 예외 ($host): ${e.message}")
            }
        }
        BookmarkResult(success = false, error = "링크 스크랩 처리에 실패했습니다.")
    }

    /**
     * 스마트폰 자연어(음성/텍스트) 명령으로 파투(FileToSheet) 시트 및 구글 시트 제어/질의/문자발송 구동 (v2.4.34)
     */
    suspend fun executeAiCommand(
        userEmail: String,
        command: String,
        spreadsheetId: String? = null,
        deviceId: String? = null,
        phoneNumber: String? = null,
        projectId: String? = null,
        token: String? = null,
        searchWithinPrevious: Boolean = false,
        previousCommand: String? = null,
        previousExplanation: String? = null,
        previousMatchedRows: List<FtsSearchMatchedRow>? = null
    ): AiCommandResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val cleanPhone = phoneNumber?.replace(Regex("[^0-9]"), "") ?: ""
        val json = JSONObject().apply {
            if (userEmail.isNotBlank()) put("userEmail", userEmail)
            if (cleanPhone.isNotBlank()) put("phoneNumber", cleanPhone)
            if (!projectId.isNullOrBlank()) put("projectId", projectId)
            if (!token.isNullOrBlank()) put("token", token)
            put("command", command)
            if (!spreadsheetId.isNullOrBlank()) put("spreadsheetId", spreadsheetId)
            put("deviceId", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
            if (searchWithinPrevious) {
                put("searchWithinPrevious", true)
                if (!previousCommand.isNullOrBlank()) put("previousCommand", previousCommand)
                if (!previousExplanation.isNullOrBlank()) put("previousExplanation", previousExplanation)
                if (!previousMatchedRows.isNullOrEmpty()) {
                    val prevArr = JSONArray()
                    previousMatchedRows.take(20).forEach { r ->
                        prevArr.put(JSONObject().apply {
                            put("projectId", r.projectId)
                            put("projectName", r.projectName)
                            put("sheetName", r.sheetName)
                            put("rowNumber", r.rowNumber)
                            put("rawRowIndex", r.rawRowIndex)
                            put("serialNumber", r.serialNumber)
                            put("approvalStatus", r.approvalStatus)
                            put("title", r.primaryTitle)
                            put("subtitle", r.primarySubtitle)
                            put("detail", r.matchedFields.joinToString(" | ") { "${it.first}: ${it.second}" })
                            put("amount", r.amountText)
                            put("phone", r.phoneNumber)
                            put("date", r.timestampText)
                            put("rawRow", r.rowJson)
                        })
                    }
                    put("previousMatchedRows", prevArr)
                }
            }
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/commands/execute"
            try {
                val reqBuilder = Request.Builder().url(endpoint).post(body)
                if (userEmail.isNotBlank()) reqBuilder.addHeader("x-sheetbot-user-email", userEmail)
                if (cleanPhone.isNotBlank()) reqBuilder.addHeader("x-user-phone", cleanPhone)
                if (!projectId.isNullOrBlank()) reqBuilder.addHeader("x-fts-project-id", projectId)
                val request = reqBuilder.build()
                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                val isSuccessOrHasContent = response.isSuccessful && (
                    resJson.optBoolean("success", false) ||
                    resJson.has("explanation") ||
                    resJson.has("driveFiles") ||
                    resJson.has("actionType")
                )
                if (isSuccessOrHasContent) {
                    Log.i(TAG, "🎉 [자연어 명령 실행 응답 수신] $command")
                    val detailsObj = resJson.optJSONObject("details")
                    val canPromote = resJson.optBoolean("canPromote", detailsObj?.optBoolean("canPromote", false) ?: false)
                    val suggestedTitle = resJson.optString("suggestedFunctionTitle", detailsObj?.optString("suggestedFunctionTitle", "") ?: "")
                    val targetSheetId = resJson.optString("spreadsheetId", detailsObj?.optString("spreadsheetId", "") ?: "")

                    val matchedRowsArr = resJson.optJSONArray("matchedRows")
                        ?: detailsObj?.optJSONObject("result")?.optJSONArray("matchedRows")
                        ?: detailsObj?.optJSONArray("matchedRows")
                    val parsedMatchedRows = mutableListOf<FtsSearchMatchedRow>()
                    if (matchedRowsArr != null) {
                        for (i in 0 until matchedRowsArr.length()) {
                            val mObj = matchedRowsArr.optJSONObject(i) ?: continue
                            val fieldsArr = mObj.optJSONArray("matchedFields")
                            val fieldsList = mutableListOf<Pair<String, String>>()
                            if (fieldsArr != null) {
                                for (fIdx in 0 until fieldsArr.length()) {
                                    val fObj = fieldsArr.optJSONObject(fIdx) ?: continue
                                    val fk = fObj.optString("key", "").trim()
                                    val fv = fObj.optString("value", "").trim()
                                    if (fk.isNotEmpty() && fv.isNotEmpty()) {
                                        fieldsList.add(fk to fv)
                                    }
                                }
                            }
                            val headersArr = mObj.optJSONArray("headers")
                            val headersList = mutableListOf<String>()
                            if (headersArr != null) {
                                for (hIdx in 0 until headersArr.length()) {
                                    val h = headersArr.optString(hIdx, "").trim()
                                    if (h.isNotEmpty()) headersList.add(h)
                                }
                            }
                            parsedMatchedRows.add(
                                FtsSearchMatchedRow(
                                    projectId = mObj.optString("projectId", ""),
                                    projectName = mObj.optString("projectName", "시트봇 연동 장부"),
                                    sheetName = mObj.optString("sheetName", ""),
                                    rowNumber = mObj.optInt("rowNumber", 1),
                                    rawRowIndex = mObj.optInt("rawRowIndex", 0),
                                    serialNumber = mObj.optString("serialNumber", ""),
                                    approvalStatus = mObj.optString("approvalStatus", "PENDING"),
                                    primaryTitle = mObj.optString("primaryTitle", ""),
                                    primarySubtitle = mObj.optString("primarySubtitle", ""),
                                    timestampText = mObj.optString("timestampText", ""),
                                    amountText = mObj.optString("amountText", ""),
                                    phoneNumber = mObj.optString("phoneNumber", ""),
                                    audioFileName = mObj.optString("audioFileName", ""),
                                    matchedFields = fieldsList,
                                    rowJson = mObj.optJSONObject("rowJson") ?: JSONObject(),
                                    headers = headersList
                                )
                            )
                        }
                    }

                    val kwArr = resJson.optJSONArray("queryKeywords") ?: detailsObj?.optJSONArray("queryKeywords")
                    val kwList = mutableListOf<String>()
                    if (kwArr != null) {
                        for (i in 0 until kwArr.length()) {
                            val k = kwArr.optString(i, "").trim()
                            if (k.isNotEmpty()) kwList.add(k)
                        }
                    }

                    val parsedDriveFiles = mutableListOf<DriveFileItem>()
                    val driveArr = resJson.optJSONArray("driveFiles") ?: detailsObj?.optJSONArray("driveFiles")
                    if (driveArr != null) {
                        for (i in 0 until driveArr.length()) {
                            val dObj = driveArr.optJSONObject(i) ?: continue
                            parsedDriveFiles.add(
                                DriveFileItem(
                                    id = dObj.optString("id", ""),
                                    name = dObj.optString("name", "문서"),
                                    mimeType = dObj.optString("mimeType", "application/octet-stream"),
                                    size = dObj.optLong("size", 0L),
                                    sizeFormatted = dObj.optString("sizeFormatted", ""),
                                    modifiedTime = dObj.optString("modifiedTime", ""),
                                    webViewLink = dObj.optString("webViewLink", ""),
                                    webContentLink = dObj.optString("webContentLink", ""),
                                    thumbnailLink = dObj.optString("thumbnailLink", "").takeIf { it.isNotBlank() },
                                    iconType = dObj.optString("iconType", "file"),
                                    summary = dObj.optString("summary", "").takeIf { it.isNotBlank() }
                                )
                            )
                        }
                    }

                    var primaryDriveFile: DriveFileItem? = null
                    val primaryDriveObj = resJson.optJSONObject("primaryDriveFile") ?: detailsObj?.optJSONObject("primaryDriveFile")
                    if (primaryDriveObj != null) {
                        primaryDriveFile = DriveFileItem(
                            id = primaryDriveObj.optString("id", ""),
                            name = primaryDriveObj.optString("name", "문서"),
                            mimeType = primaryDriveObj.optString("mimeType", "application/octet-stream"),
                            size = primaryDriveObj.optLong("size", 0L),
                            sizeFormatted = primaryDriveObj.optString("sizeFormatted", ""),
                            modifiedTime = primaryDriveObj.optString("modifiedTime", ""),
                            webViewLink = primaryDriveObj.optString("webViewLink", ""),
                            webContentLink = primaryDriveObj.optString("webContentLink", ""),
                            thumbnailLink = primaryDriveObj.optString("thumbnailLink", "").takeIf { it.isNotBlank() },
                            iconType = primaryDriveObj.optString("iconType", "file"),
                            summary = primaryDriveObj.optString("summary", "").takeIf { it.isNotBlank() }
                        )
                    } else if (parsedDriveFiles.isNotEmpty()) {
                        primaryDriveFile = parsedDriveFiles.first()
                    }

                    var emailDispatch: EmailDispatchInfo? = null
                    val emailObj = resJson.optJSONObject("emailDispatch") ?: detailsObj?.optJSONObject("emailDispatch")
                    if (emailObj != null) {
                        val rawWvLink = emailObj.optString("webViewLink", primaryDriveFile?.webViewLink ?: "")
                        val rawWcLink = emailObj.optString("webContentLink", primaryDriveFile?.webContentLink ?: "")
                        val rawFileId = emailObj.optString("fileId", primaryDriveFile?.id ?: "")
                        val extractedId = if (rawFileId.isNotBlank() && rawFileId != "learned_file") {
                            rawFileId
                        } else {
                            Regex("(?:\\/d\\/|id=)([a-zA-Z0-9_-]{10,})").find("$rawWvLink $rawWcLink")?.groupValues?.getOrNull(1) ?: ""
                        }
                        emailDispatch = EmailDispatchInfo(
                            recipientEmail = emailObj.optString("recipientEmail", ""),
                            fileId = extractedId,
                            fileName = emailObj.optString("fileName", primaryDriveFile?.name ?: "파일"),
                            mimeType = emailObj.optString("mimeType", primaryDriveFile?.mimeType ?: "application/octet-stream"),
                            fileSizeFormatted = emailObj.optString("fileSizeFormatted", ""),
                            subject = emailObj.optString("subject", ""),
                            body = emailObj.optString("body", ""),
                            webViewLink = rawWvLink,
                            webContentLink = rawWcLink
                        )
                    }

                    var kakaoDispatch: KakaoDispatchInfo? = null
                    val kakaoObj = resJson.optJSONObject("kakaoDispatch") ?: detailsObj?.optJSONObject("kakaoDispatch")
                    if (kakaoObj != null) {
                        val warnList = mutableListOf<String>()
                        val warnArr = kakaoObj.optJSONArray("safetyWarnings")
                        if (warnArr != null) {
                            for (i in 0 until warnArr.length()) {
                                val w = warnArr.optString(i, "").trim()
                                if (w.isNotBlank()) warnList.add(w)
                            }
                        }
                        kakaoDispatch = KakaoDispatchInfo(
                            chatRoomName = kakaoObj.optString("chatRoomName", ""),
                            recipientName = kakaoObj.optString("recipientName", ""),
                            lastInboundMessage = kakaoObj.optString("lastInboundMessage", ""),
                            lastInboundTime = kakaoObj.optString("lastInboundTime", ""),
                            suggestedReply = kakaoObj.optString("suggestedReply", ""),
                            safetyWarnings = warnList,
                            pcAgentOnline = kakaoObj.optBoolean("pcAgentOnline", false),
                            pcKakaoReady = kakaoObj.optBoolean("pcKakaoReady", false),
                            pcName = kakaoObj.optString("pcName", ""),
                            pairingCode = kakaoObj.optString("pairingCode", ""),
                            pcBridgeGuideUrl = kakaoObj.optString("pcBridgeGuideUrl", ""),
                            attachedFileName = kakaoObj.optString("attachedFileName", ""),
                            attachedFilePath = kakaoObj.optString("attachedFilePath", ""),
                            attachedFileUrl = kakaoObj.optString("attachedFileUrl", ""),
                            attachedFileRelDir = kakaoObj.optString("attachedFileRelDir", ""),
                            attachedFileReason = kakaoObj.optString("attachedFileReason", "")
                        )
                    }

                    return@withContext AiCommandResult(
                        success = true,
                        command = resJson.optString("command", command),
                        actionType = resJson.optString("actionType", "GENERAL_ASSIST"),
                        explanation = resJson.optString("explanation", "명령이 처리되었습니다."),
                        spokenResult = resJson.optString("spokenResult", "요청하신 시트 명령이 완료되었습니다."),
                        canPromote = canPromote,
                        suggestedFunctionTitle = suggestedTitle.takeIf { it.isNotBlank() },
                        spreadsheetId = targetSheetId.takeIf { it.isNotBlank() },
                        matchedProjectsCount = resJson.optInt("matchedProjectsCount", detailsObj?.optInt("matchedProjectsCount", 0) ?: 0),
                        matchedSheetsCount = resJson.optInt("matchedSheetsCount", detailsObj?.optInt("matchedSheetsCount", 0) ?: 0),
                        totalMatchedCount = resJson.optInt("totalMatchedCount", detailsObj?.optInt("totalMatchedCount", parsedMatchedRows.size) ?: parsedMatchedRows.size),
                        queryKeywords = kwList,
                        matchedRows = parsedMatchedRows,
                        driveFiles = parsedDriveFiles,
                        primaryDriveFile = primaryDriveFile,
                        emailDispatch = emailDispatch,
                        kakaoDispatch = kakaoDispatch,
                        details = detailsObj
                    )
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    Log.w(TAG, "자연어 명령 실행 실패 ($host): $msg")
                }
            } catch (e: Exception) {
                Log.w(TAG, "자연어 명령 실행 통신 예외 ($host): ${e.message}")
            }
        }
        AiCommandResult(success = false, error = "자연어 시트 명령 실행에 실패했습니다.")
    }

    /**
     * 구글 드라이브/PC 파일 공유 이메일 직접 발송 (방식 A: 시트봇으로 즉시 자동 발송 + 원본 파일 첨부)
     */
    suspend fun sendDirectEmail(
        userEmail: String,
        recipientEmail: String,
        fileId: String = "",
        fileName: String,
        mimeType: String = "",
        fileSizeFormatted: String = "",
        subject: String = "",
        body: String = "",
        webViewLink: String = "",
        webContentLink: String = "",
        mode: String = "DIRECT_SEND"
    ): DirectEmailSendResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("recipientEmail", recipientEmail)
            put("fileId", fileId)
            put("fileName", fileName)
            put("mimeType", mimeType)
            put("fileSizeFormatted", fileSizeFormatted)
            put("subject", subject)
            put("body", body)
            put("webViewLink", webViewLink)
            put("webContentLink", webContentLink)
            put("mode", mode)
        }
        val reqBody = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/messages/email/send"
            try {
                val reqBuilder = Request.Builder().url(endpoint).post(reqBody)
                if (userEmail.isNotBlank()) reqBuilder.addHeader("x-sheetbot-user-email", userEmail)
                val request = reqBuilder.build()
                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    return@withContext DirectEmailSendResult(
                        success = true,
                        message = resJson.optString("message", "이메일이 성공적으로 발송되었습니다.")
                    )
                } else {
                    val requireLocalApp = resJson.optBoolean("requireLocalApp", false)
                    val err = resJson.optString("error", "이메일 발송에 실패했습니다.")
                    return@withContext DirectEmailSendResult(
                        success = false,
                        requireLocalApp = requireLocalApp,
                        error = err
                    )
                }
            } catch (e: Exception) {
                Log.w(TAG, "이메일 직접 발송 통신 예외 ($host): ${e.message}")
            }
        }
        DirectEmailSendResult(
            success = false,
            requireLocalApp = true,
            error = "서버 통신에 실패했습니다. 스마트폰 기본 메일 앱을 이용해 주세요."
        )
    }

    /**
     * 💛 카카오톡 답장 초안 AI 생성 및 발송 (방식 A: PC 카톡 무포커스 브릿지 / 방식 B: 스마트폰 카톡 발송 기록)
     */
    suspend fun sendKakaoReplyViaServer(
        userEmail: String,
        phoneNumber: String = "",
        chatRoomName: String,
        recipientName: String = "",
        message: String,
        inboundContext: String = "",
        mode: String = "PC_BRIDGE", // "PC_BRIDGE" | "LOG_MOBILE_DIRECT" | "LOG_MOBILE_JUMP" | "SUGGEST_REPLY"
        filePath: String = "",
        fileUrl: String = "",
        fileName: String = ""
    ): KakaoSendResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("phoneNumber", phoneNumber)
            put("chatRoomName", chatRoomName)
            put("recipientName", recipientName.ifBlank { chatRoomName })
            put("message", message)
            put("inboundContext", inboundContext)
            put("mode", mode)
            if (filePath.isNotBlank()) put("filePath", filePath)
            if (fileUrl.isNotBlank()) put("fileUrl", fileUrl)
            if (fileName.isNotBlank()) put("fileName", fileName)
        }
        val reqBody = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/messages/kakao/send"
            try {
                val reqBuilder = Request.Builder().url(endpoint).post(reqBody)
                if (userEmail.isNotBlank()) reqBuilder.addHeader("x-sheetbot-user-email", userEmail)
                if (phoneNumber.isNotBlank()) reqBuilder.addHeader("x-filetosheet-phone", phoneNumber)
                val response = longTimeoutClient.newCall(reqBuilder.build()).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                val warnList = mutableListOf<String>()
                val warnArr = resJson.optJSONArray("safetyWarnings")
                if (warnArr != null) {
                    for (i in 0 until warnArr.length()) {
                        val w = warnArr.optString(i, "").trim()
                        if (w.isNotBlank()) warnList.add(w)
                    }
                }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val sentPcName = resJson.optString("pcName", "").takeIf { it.isNotBlank() }
                    val serverFtsSynced = resJson.optBoolean("ftsSynced", false)
                    // 서버에서 파투 카카오톡대화대장 적재를 이미 마친 경우 중복 적재하지 않고, 미적재 시에만 앱에서 폴백 적재
                    if (mode != "SUGGEST_REPLY" && !serverFtsSynced) {
                        try {
                            val prefs = PreferencesManager(SheetBotApp.appContext)
                            if (prefs.isDestinationFileToSheet) {
                                val nowStr = nowKstStr()
                                val methodTag = when (mode) {
                                    "LOG_MOBILE_DIRECT" -> "스마트폰 카톡 즉시답장"
                                    "LOG_MOBILE_JUMP" -> "스마트폰 카톡방 이동 발송"
                                    else -> "내 PC(${sentPcName ?: "Windows PC"}) 카톡 무포커스 자동발송"
                                }
                                val rowData = JSONObject().apply {
                                    put("수신일시", nowStr)
                                    put("채팅방/발신자", "📤 [나 ➔ $chatRoomName]")
                                    put("메시지내용", message)
                                    put("기기명", methodTag)
                                    put("동기화일시", nowStr)
                                }
                                FileToSheetClient.syncCardRowToFts("kakao_sync", rowData, memo = message)
                            }
                        } catch (_: Exception) {}
                    }
                    return@withContext KakaoSendResult(
                        success = true,
                        message = resJson.optString("message", "카카오톡 답장이 전송되었습니다."),
                        suggestedReply = resJson.optString("suggestedReply", "").takeIf { it.isNotBlank() },
                        safetyWarnings = warnList,
                        pcName = sentPcName
                    )
                } else {
                    return@withContext KakaoSendResult(
                        success = false,
                        requireMobileFallback = resJson.optBoolean("requireMobileFallback", true),
                        draftProtected = resJson.optBoolean("draftProtected", false),
                        pcAgentOnline = resJson.optBoolean("pcAgentOnline", false),
                        guideUrl = resJson.optString("guideUrl", "").takeIf { it.isNotBlank() },
                        pairingCode = resJson.optString("pairingCode", "").takeIf { it.isNotBlank() },
                        error = resJson.optString("error", "PC 카카오톡 발송에 실패했습니다.")
                    )
                }
            } catch (e: Exception) {
                Log.w(TAG, "카카오톡 발송 API 통신 예외 ($host): ${e.message}")
            }
        }
        KakaoSendResult(
            success = false,
            requireMobileFallback = true,
            error = "서버 통신에 실패했습니다. 스마트폰 카톡 발송을 이용해 주세요."
        )
    }

    /**
     * 스마트폰 메일 앱(방식 B) 발송 시 실제 첨부파일(Attachment)로 첨부하기 위해
     * 시트봇 백엔드 프록시(/api/user/files/drive-download)를 통해 원본 파일을 앱 캐시 폴더로 다운로드합니다.
     */
    suspend fun downloadDriveAttachmentToCache(
        context: android.content.Context,
        fileId: String,
        fileName: String,
        webContentLink: String = "",
        webViewLink: String = ""
    ): java.io.File? = withContext(Dispatchers.IO) {
        val resolvedId = if (fileId.isNotBlank() && fileId != "learned_file") {
            fileId.trim()
        } else {
            Regex("(?:\\/d\\/|id=)([a-zA-Z0-9_-]{10,})").find("$webViewLink $webContentLink")?.groupValues?.getOrNull(1) ?: ""
        }

        val safeName = fileName.replace(Regex("[\\\\/:*?\"<>|]"), "_").trim().ifBlank { "attachment.jpg" }
        val dir = java.io.File(context.cacheDir, "shared_attachments").apply { mkdirs() }
        val destFile = java.io.File(dir, safeName)

        if (destFile.exists() && destFile.length() > 100L) {
            return@withContext destFile
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        if (resolvedId.isNotBlank()) {
            val encId = java.net.URLEncoder.encode(resolvedId, "UTF-8")
            val encName = java.net.URLEncoder.encode(safeName, "UTF-8")
            for (host in hosts) {
                val url = "$host/api/user/files/drive-download?fileId=$encId&fileName=$encName"
                try {
                    val req = Request.Builder().url(url).get().build()
                    val res = longTimeoutClient.newCall(req).execute()
                    val contentType = res.header("Content-Type") ?: ""
                    if (res.isSuccessful && !contentType.contains("application/json") && !contentType.contains("text/html")) {
                        val bytes = res.body?.bytes()
                        if (bytes != null && bytes.isNotEmpty()) {
                            destFile.writeBytes(bytes)
                            Log.i(TAG, "✅ [첨부파일 캐시 다운로드 성공] ${destFile.name} (${bytes.size} bytes)")
                            return@withContext destFile
                        }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "첨부파일 프록시 다운로드 예외 ($host): ${e.message}")
                }
            }
        }

        // 폴백: 직접 다운로드 링크 시도
        val fallbackUrl = webContentLink.ifBlank {
            if (resolvedId.isNotBlank()) "https://drive.google.com/uc?id=$resolvedId&export=download" else ""
        }
        if (fallbackUrl.isNotBlank()) {
            try {
                val req = Request.Builder().url(fallbackUrl).get().build()
                val res = longTimeoutClient.newCall(req).execute()
                val contentType = res.header("Content-Type") ?: ""
                if (res.isSuccessful && !contentType.contains("text/html")) {
                    val bytes = res.body?.bytes()
                    if (bytes != null && bytes.size > 100) {
                        destFile.writeBytes(bytes)
                        return@withContext destFile
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "첨부파일 직접 다운로드 폴백 실패: ${e.message}")
            }
        }

        null
    }

    /**
     * 선체험 1회성 작업을 구글 시트 상단 메뉴 및 Apps Script 영구 함수로 승격(Promote) (v2.2.7)
     */
    suspend fun promoteCommandToScript(
        userEmail: String,
        command: String,
        spreadsheetId: String? = null,
        functionTitle: String? = null
    ): CommandPromoteResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("command", command)
            if (!spreadsheetId.isNullOrBlank()) put("spreadsheetId", spreadsheetId)
            if (!functionTitle.isNullOrBlank()) put("functionTitle", functionTitle)
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/commands/promote"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .post(body)
                    .build()

                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    Log.i(TAG, "🎉 [영구 스크립트 승격 성공] ${resJson.optString("functionTitle")}")
                    return@withContext CommandPromoteResult(
                        success = true,
                        functionName = resJson.optString("functionName"),
                        functionTitle = resJson.optString("functionTitle"),
                        message = resJson.optString("message", "구글 시트 메뉴에 영구 등록되었습니다!"),
                        spokenResult = resJson.optString("spokenResult")
                    )
                } else {
                    val msg = resJson.optString("error", "HTTP ${response.code}")
                    Log.w(TAG, "영구 스크립트 승격 실패 ($host): $msg")
                }
            } catch (e: Exception) {
                Log.w(TAG, "영구 스크립트 승격 통신 예외 ($host): ${e.message}")
            }
        }
        CommandPromoteResult(success = false, error = "영구 스크립트 등록에 실패했습니다.")
    }

    /**
     * 연동 대장 및 스크립트 기반 실행 가능 추천 명령(Capabilities) 조회 (v2.2.6)
     */
    suspend fun fetchCommandCapabilities(userEmail: String): CommandCapabilitiesResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val encodedEmail = java.net.URLEncoder.encode(userEmail, "UTF-8")

        for (host in hosts) {
            val endpoint = "$host/api/user/commands/capabilities?userEmail=$encodedEmail"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .get()
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val rawSuggestions = resJson.optJSONArray("suggestions") ?: JSONArray()
                    val suggestionsList = mutableListOf<CommandSuggestionItem>()

                    for (i in 0 until rawSuggestions.length()) {
                        val sObj = rawSuggestions.optJSONObject(i) ?: continue
                        suggestionsList.add(
                            CommandSuggestionItem(
                                id = sObj.optString("id", "s_$i"),
                                type = sObj.optString("type", "SHEET_QUERY"),
                                label = sObj.optString("label", ""),
                                command = sObj.optString("command", ""),
                                description = sObj.optString("description", ""),
                                functionName = sObj.optString("functionName").takeIf { it.isNotBlank() },
                                projectName = sObj.optString("projectName").takeIf { it.isNotBlank() }
                            )
                        )
                    }

                    return@withContext CommandCapabilitiesResult(
                        success = true,
                        suggestions = suggestionsList,
                        totalProjects = resJson.optInt("totalProjects", 0)
                    )
                }
            } catch (e: Exception) {
                Log.w(TAG, "추천 명령 조회 통신 예외 ($host): ${e.message}")
            }
        }
        CommandCapabilitiesResult(success = false, error = "추천 명령 목록 조회 실패")
    }

    /**
     * 문자(SMS/LMS) 송수신 내역 구글 시트 실시간 자동 기록
     */
    suspend fun sendSmsSync(
        userEmail: String,
        direction: String, // "INBOUND" 또는 "OUTBOUND"
        phoneNumber: String,
        contactName: String?,
        message: String,
        deviceId: String? = null,
        sheetTitle: String = "[SheetBot] 스마트폰 문자(SMS) 송수신 대장"
    ): SmsSyncResult = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        var ftsSuccess = false
        if (prefs?.isDestinationFileToSheet == true) {
            val dirLabel = if (direction.equals("OUTBOUND", ignoreCase = true)) "발신" else "수신"
            val rowData = JSONObject().apply {
                put("일시", nowKstStr())
                put("구분", dirLabel)
                put("상대방이름", contactName?.takeIf { it.isNotBlank() } ?: "미등록 연락처")
                put("전화번호", phoneNumber)
                put("메시지내용", message)
                put("기기명", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL}")
            }
            val ftsRes = FileToSheetClient.syncCardRowToFts("sms_sync", rowData, memo = message)
            ftsSuccess = ftsRes.success
            if (ftsSuccess) {
                Log.i(TAG, "✅ [FTS 문자($dirLabel) 대장 기록 성공] 상대방: $phoneNumber")
            }
            if (!prefs.isDestinationGoogleSheet || !prefs.hasGoogleAccount) {
                return@withContext SmsSyncResult(success = ftsSuccess)
            }
        }

        if (userEmail.isBlank()) {
            return@withContext SmsSyncResult(success = ftsSuccess)
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("direction", direction)
            put("phoneNumber", phoneNumber)
            put("contactName", contactName ?: "")
            put("message", message)
            put("deviceId", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
            put("sheetTitle", sheetTitle)
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/messages/sms"
            try {
                val request = Request.Builder().url(endpoint).post(body).build()
                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", true)) {
                    Log.i(TAG, "✅ [문자($direction) 시트 동기화 성공] 상대방: $phoneNumber, 호스트: $host")
                    val replySmsObj = resJson.optJSONObject("replySms")
                    val replyPhone = replySmsObj?.optString("recipientPhone")?.takeIf { it.isNotBlank() }
                    val replyText = replySmsObj?.optString("message")?.takeIf { it.isNotBlank() }
                    val ttsText = resJson.optString("ttsText").takeIf { it.isNotBlank() }
                    val depositorName = resJson.optString("depositorName").takeIf { it.isNotBlank() }
                    val amountKrw = resJson.optLong("amountKrw", 0L)

                    return@withContext SmsSyncResult(
                        success = true,
                        replySmsPhone = replyPhone,
                        replySmsText = replyText,
                        depositorName = depositorName,
                        amountKrw = amountKrw,
                        ttsText = ttsText
                    )
                }
            } catch (e: Exception) {
                Log.w(TAG, "문자($direction) 시트 동기화 예외 ($host): ${e.message}")
            }
        }
        SmsSyncResult(success = false)
    }

    /**
     * MMS 수발신 시 본문 + 첨부파일(이미지/PDF/문서 등)을 파투(FileToSheet) 및 구글시트(구글 드라이브 포함)로 동시 전송
     */
    suspend fun sendSmsSyncWithAttachments(
        userEmail: String,
        direction: String, // "INBOUND" 또는 "OUTBOUND"
        phoneNumber: String,
        contactName: String?,
        message: String,
        attachments: List<FtsAttachmentFile>,
        deviceId: String? = null,
        sheetTitle: String = "[SheetBot] 스마트폰 문자(SMS) 송수신 대장"
    ): SmsSyncResult = withContext(Dispatchers.IO) {
        if (attachments.isEmpty()) {
            return@withContext sendSmsSync(
                userEmail = userEmail,
                direction = direction,
                phoneNumber = phoneNumber,
                contactName = contactName,
                message = message,
                deviceId = deviceId,
                sheetTitle = sheetTitle
            )
        }

        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        val devId = deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL}"
        val effectiveMsg = message.trim().ifBlank {
            "[첨부파일: ${attachments.joinToString(", ") { it.fileName }}]"
        }

        var ftsSuccess = false
        if (prefs?.isDestinationFileToSheet == true) {
            val dirLabel = if (direction.equals("OUTBOUND", ignoreCase = true)) "발신" else "수신"
            val rowData = JSONObject().apply {
                put("일시", nowKstStr())
                put("구분", dirLabel)
                put("상대방이름", contactName?.takeIf { it.isNotBlank() } ?: "미등록 연락처")
                put("전화번호", phoneNumber)
                put("메시지내용", effectiveMsg)
                put("기기명", devId)
            }
            val ftsRes = FileToSheetClient.syncCardFilesToFts(
                cardIdOrType = "sms_sync",
                files = attachments,
                rowData = rowData,
                memo = effectiveMsg,
                ocrType = "MMS_ATTACHMENT"
            )
            ftsSuccess = ftsRes.success
            if (ftsSuccess) {
                Log.i(TAG, "✅ [FTS MMS($dirLabel) + 첨부 ${attachments.size}건 기록 성공] 상대방: $phoneNumber")
            }
            if (!prefs.isDestinationGoogleSheet || !prefs.hasGoogleAccount) {
                return@withContext SmsSyncResult(success = ftsSuccess)
            }
        }

        if (userEmail.isBlank()) {
            return@withContext SmsSyncResult(success = ftsSuccess)
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST)
        for (host in hosts) {
            val endpoint = "$host/api/user/messages/sms"
            try {
                val multipartBuilder = MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart("userEmail", userEmail)
                    .addFormDataPart("direction", direction)
                    .addFormDataPart("phoneNumber", phoneNumber)
                    .addFormDataPart("contactName", contactName ?: "")
                    .addFormDataPart("message", effectiveMsg)
                    .addFormDataPart("deviceId", devId)
                    .addFormDataPart("sheetTitle", sheetTitle)

                for (att in attachments) {
                    if (!att.file.exists() || att.file.length() <= 0L) continue
                    multipartBuilder.addFormDataPart(
                        "files",
                        att.fileName,
                        att.file.asRequestBody(att.mimeType.toMediaTypeOrNull())
                    )
                }

                val request = Request.Builder()
                    .url(endpoint)
                    .post(multipartBuilder.build())
                    .build()

                longTimeoutClient.newCall(request).execute().use { response ->
                    val resStr = response.body?.string() ?: ""
                    val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                    if (response.isSuccessful && resJson.optBoolean("success", true)) {
                        Log.i(TAG, "✅ [MMS($direction) + 첨부 ${attachments.size}건 구글시트 동기화 성공] 상대방: $phoneNumber")
                        return@withContext SmsSyncResult(success = true)
                    }
                }
            } catch (e: Exception) {
                Log.w(TAG, "MMS($direction) 첨부파일 시트 동기화 예외 ($host): ${e.message}")
            }
        }
        SmsSyncResult(success = ftsSuccess)
    }

    /**
     * 통화 종료 후 발송된 모바일 명함 구글 드라이브 [SheetBot] 모바일 명함 발송 대장 시트 실시간 기록
     */
    suspend fun sendBusinessCardSync(
        userEmail: String,
        recipientPhone: String,
        contactName: String?,
        sendMode: String = "스마트 웹 명함(0원)",
        cardContentOrUrl: String,
        status: String = "전송 완료",
        deviceId: String? = null,
        sheetTitle: String = "[SheetBot] 모바일 명함 발송 대장"
    ): Boolean = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        var ftsSuccess = false
        if (prefs?.isDestinationFileToSheet == true) {
            val rowData = JSONObject().apply {
                put("발송일시", nowKstStr())
                put("수신자명", contactName?.takeIf { it.isNotBlank() } ?: "미등록 연락처")
                put("전화번호", recipientPhone)
                put("발송문구", "[$sendMode] $cardContentOrUrl")
                put("상태", status)
            }
            val ftsRes = FileToSheetClient.syncCardRowToFts("call_ended_card", rowData, memo = cardContentOrUrl)
            ftsSuccess = ftsRes.success
            if (ftsSuccess) {
                Log.i(TAG, "✅ [FTS 모바일 명함 발송 대장 기록 성공] 상대방: $recipientPhone")
            }
            if (!prefs.isDestinationGoogleSheet || !prefs.hasGoogleAccount) {
                return@withContext ftsSuccess
            }
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("recipientPhone", recipientPhone)
            put("contactName", contactName ?: "미등록 연락처")
            put("sendMode", sendMode)
            put("cardContentOrUrl", cardContentOrUrl)
            put("status", status)
            put("deviceId", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
            put("sheetTitle", sheetTitle)
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/messages/business-card"
            try {
                val request = Request.Builder().url(endpoint).post(body).build()
                val response = client.newCall(request).execute()
                if (response.isSuccessful) {
                    Log.i(TAG, "✅ [모바일 명함 대장 시트 동기화 성공] 상대방: $recipientPhone, 호스트: $host")
                    return@withContext true
                }
            } catch (e: Exception) {
                Log.w(TAG, "모바일 명함 대장 시트 동기화 예외 ($host): ${e.message}")
            }
        }
        false
    }

    /**
     * 고객 영수증 문자 발송 내역 구글 드라이브 [SheetBot] 고객 영수증 문자 발송 대장 시트 실시간 기록
     */
    suspend fun sendReceiptSmsSync(
        userEmail: String,
        recipientPhone: String,
        customerName: String = "고객",
        amount: Long = 0L,
        receiptContent: String,
        status: String = "전송 완료",
        deviceId: String? = null,
        sheetTitle: String = "[SheetBot] 고객 영수증 문자 발송 대장"
    ): Boolean = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        var ftsSuccess = false
        if (prefs?.isDestinationFileToSheet == true) {
            val rowData = JSONObject().apply {
                put("발송일시", nowKstStr())
                put("고객명", customerName)
                put("전화번호", recipientPhone)
                put("결제금액", amount)
                put("발송문구", receiptContent)
                put("상태", status)
            }
            val ftsRes = FileToSheetClient.syncCardRowToFts("receipt_sms", rowData, memo = receiptContent, amount = amount)
            ftsSuccess = ftsRes.success
            if (ftsSuccess) {
                Log.i(TAG, "✅ [FTS 영수증 문자 발송 대장 기록 성공] 수신: $recipientPhone")
            }
            if (!prefs.isDestinationGoogleSheet || !prefs.hasGoogleAccount) {
                return@withContext ftsSuccess
            }
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("recipientPhone", recipientPhone)
            put("customerName", customerName)
            put("amount", amount)
            put("receiptContent", receiptContent)
            put("status", status)
            put("deviceId", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
            put("sheetTitle", sheetTitle)
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/messages/receipt-sms"
            try {
                val request = Request.Builder().url(endpoint).post(body).build()
                val response = longTimeoutClient.newCall(request).execute()
                if (response.isSuccessful) {
                    Log.i(TAG, "✅ [고객 영수증 문자 대장 시트 동기화 성공] 수신: $recipientPhone, 호스트: $host")
                    return@withContext true
                }
            } catch (e: Exception) {
                Log.w(TAG, "고객 영수증 문자 대장 시트 동기화 예외 ($host): ${e.message}")
            }
        }
        false
    }

    /**
     * 카카오톡 수신 메시지 구글 시트 실시간 자동 기록
     */
    suspend fun sendKakaoSync(
        userEmail: String,
        chatRoomName: String,
        sender: String,
        isGroupChat: Boolean,
        message: String,
        deviceId: String? = null,
        sheetTitle: String = "[SheetBot] 카카오톡 메시지 대장"
    ): Boolean = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        var ftsSuccess = false
        if (prefs?.isDestinationFileToSheet == true) {
            val nowStr = nowKstStr()
            val roomOrSender = if (isGroupChat && chatRoomName.isNotBlank()) "[$chatRoomName] $sender" else sender.ifBlank { chatRoomName }
            val rowData = JSONObject().apply {
                put("수신일시", nowStr)
                put("채팅방/발신자", roomOrSender)
                put("메시지내용", message)
                put("기기명", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL}")
                put("동기화일시", nowStr)
            }
            val ftsRes = FileToSheetClient.syncCardRowToFts("kakao_sync", rowData, memo = message)
            ftsSuccess = ftsRes.success
            if (ftsSuccess) {
                Log.i(TAG, "✅ [FTS 카카오톡 대화 대장 기록 성공] 방/발신자: $roomOrSender")
            }
            if (!prefs.isDestinationGoogleSheet || !prefs.hasGoogleAccount) {
                return@withContext ftsSuccess
            }
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("chatRoomName", chatRoomName)
            put("sender", sender)
            put("isGroupChat", isGroupChat)
            put("message", message)
            put("deviceId", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
            put("sheetTitle", sheetTitle)
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/messages/kakao"
            try {
                val request = Request.Builder().url(endpoint).post(body).build()
                val response = client.newCall(request).execute()
                if (response.isSuccessful) {
                    Log.i(TAG, "✅ [카카오톡 시트 동기화 성공] 방: $chatRoomName / 발신자: $sender, 호스트: $host")
                    return@withContext true
                }
            } catch (e: Exception) {
                Log.w(TAG, "카카오톡 시트 동기화 예외 ($host): ${e.message}")
            }
        }
        false
    }

    /**
     * 📧 수신 이메일(Gmail/네이버/다음/삼성/Outlook 등) 시트 기록 및 AI 할 일 자동 추출 동기화
     */
    suspend fun sendEmailSync(
        userEmail: String,
        mailApp: String,
        sender: String,
        senderEmail: String = "",
        subject: String,
        bodyPreview: String,
        deviceId: String? = null,
        sheetTitle: String = "[SheetBot] 이메일 수신 대장"
    ): Boolean = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        var ftsSuccess = false
        val senderDisplay = if (senderEmail.isNotBlank() && !sender.contains(senderEmail)) {
            "$sender <$senderEmail>"
        } else {
            sender.ifBlank { senderEmail.ifBlank { "발신자 미상" } }
        }

        if (prefs?.isDestinationFileToSheet == true) {
            val nowStr = nowKstStr()
            val rowData = JSONObject().apply {
                put("수신일시", nowStr)
                put("메일앱/계정", mailApp)
                put("발신자", senderDisplay)
                put("메일제목", subject.ifBlank { "(제목 없음)" })
                put("본문요약", bodyPreview.ifBlank { subject })
                put("기기명", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL}")
            }
            val ftsRes = FileToSheetClient.syncCardRowToFts(
                "email_sync",
                rowData,
                memo = "[제목] $subject\n$bodyPreview"
            )
            ftsSuccess = ftsRes.success
            if (ftsSuccess) {
                Log.i(TAG, "✅ [FTS 이메일수신대장 기록 성공] 앱: $mailApp / 발신자: $senderDisplay")
            }
        }

        val shouldRecordGoogleSheet = prefs?.isDestinationGoogleSheet == true && prefs.hasGoogleAccount
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("userPhone", prefs?.ftsPhoneNumber ?: "")
            put("ftsProjectId", prefs?.ftsProjectId ?: "")
            put("mailApp", mailApp)
            put("sender", sender)
            put("senderEmail", senderEmail)
            put("subject", subject)
            put("bodyPreview", bodyPreview)
            put("deviceId", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
            put("sheetTitle", sheetTitle)
            put("autoRecordSheet", shouldRecordGoogleSheet)
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/messages/email"
            try {
                val request = Request.Builder().url(endpoint).post(body).build()
                val response = client.newCall(request).execute()
                if (response.isSuccessful) {
                    Log.i(TAG, "✅ [이메일 동기화 및 AI 할 일 추출 요청 성공] 발신자: $senderDisplay, 호스트: $host")
                    return@withContext true
                }
            } catch (e: Exception) {
                Log.w(TAG, "이메일 시트/할일 동기화 예외 ($host): ${e.message}")
            }
        }
        ftsSuccess
    }

    /**
     * 카카오톡 대화 내용 내보내기(.txt) 파일 일괄 파싱 및 구글 시트 구간 덮어쓰기 (v2.1.11)
     */
    suspend fun importKakaoChat(
        userEmail: String,
        textContent: String,
        fileName: String = "KakaoTalkChats.txt",
        sheetTitle: String = "[SheetBot] 카카오톡 메시지 대장"
    ): KakaoImportResult = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        val isFts = prefs?.isDestinationFileToSheet == true
        val isGoogle = prefs?.isDestinationGoogleSheet == true && prefs.hasGoogleAccount
        var ftsImportResult: KakaoImportResult? = null

        // 🌟 파일투시트(FileToSheet) 연동 시 원본 .txt 파일 및 파싱된 대화 내역 일괄 업로드
        if (isFts) {
            val cleanName = fileName.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifBlank { "KakaoTalkChats.txt" }
            val tempTxtFile = File(SheetBotApp.appContext.cacheDir, cleanName)
            try {
                tempTxtFile.writeText(textContent, Charsets.UTF_8)
                val ftsRes = FileToSheetClient.syncCardFileToFts(
                    cardIdOrType = "kakao_sync",
                    file = tempTxtFile,
                    mimeType = "text/plain",
                    memo = "카카오톡 대화 파일 가져오기 ($cleanName)",
                    ocrType = "KAKAO_CHAT",
                    customFileName = cleanName
                )
                if (ftsRes.success) {
                    val count = if (ftsRes.insertedCount > 0) ftsRes.insertedCount else ftsRes.rowsCount
                    ftsImportResult = KakaoImportResult(
                        success = true,
                        chatRoomName = ftsRes.chatRoomName ?: cleanName.removeSuffix(".txt"),
                        totalCount = if (ftsRes.totalCount > 0) ftsRes.totalCount else count,
                        insertedCount = count,
                        startDate = ftsRes.startDate,
                        endDate = ftsRes.endDate,
                        message = ftsRes.message ?: "파일투시트 카카오톡대화대장 적재 완료",
                        ftsSuccess = true,
                        googleSuccess = null
                    )
                } else {
                    ftsImportResult = KakaoImportResult(
                        success = false,
                        error = ftsRes.error ?: "파일투시트 카카오톡 대화 파일 업로드 실패",
                        ftsSuccess = false,
                        googleSuccess = null
                    )
                }
            } catch (e: Exception) {
                Log.w(TAG, "파일투시트 카톡 대화 파일 업로드 예외: ${e.message}")
                ftsImportResult = KakaoImportResult(
                    success = false,
                    error = e.localizedMessage,
                    ftsSuccess = false,
                    googleSuccess = null
                )
            } finally {
                try {
                    if (tempTxtFile.exists()) tempTxtFile.delete()
                } catch (_: Exception) {}
            }

            if (!isGoogle && ftsImportResult != null) {
                return@withContext ftsImportResult
            }
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST)
        val safeFileName = fileName.replace(Regex("[\\\\/:*?\"<>|]"), "_").ifBlank { "KakaoTalkChats.txt" }
        val textBytes = textContent.toByteArray(Charsets.UTF_8)
        var lastGoogleError = "구글 시트 서버와의 통신에 실패했습니다. 네트워크를 확인해 주세요."

        for ((idx, host) in hosts.withIndex()) {
            val endpoint = "$host/api/user/messages/kakao/import"
            try {
                // 대용량 카톡 내보내기(.txt)도 JSON 이스케이프 팽창 없이 안전하게 전송하도록 multipart/form-data 사용
                val multipartBody = MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart(
                        "file",
                        safeFileName,
                        textBytes.toRequestBody("text/plain; charset=utf-8".toMediaTypeOrNull())
                    )
                    .addFormDataPart("userEmail", userEmail)
                    .addFormDataPart("sheetTitle", sheetTitle)
                    .build()

                val request = Request.Builder()
                    .url(endpoint)
                    .post(multipartBody)
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()
                val response = longTimeoutClient.newCall(request).execute()
                val resBody = response.body?.string() ?: ""
                val resJson = try {
                    if (resBody.isNotBlank()) JSONObject(resBody) else JSONObject()
                } catch (_: Exception) {
                    JSONObject()
                }

                if (response.isSuccessful && resBody.isNotBlank()) {
                    val isSuccess = resJson.optBoolean("success", false)
                    if (isSuccess) {
                        val totalCnt = resJson.optInt("totalCount", 0)
                        val insertedCnt = resJson.optInt("insertedCount", -1).let {
                            if (it >= 0) it else resJson.optInt("newRowsCount", totalCnt)
                        }
                        val startStr = resJson.optString("startDate", "").ifBlank {
                            resJson.optString("startTime", "")
                        }
                        val endStr = resJson.optString("endDate", "").ifBlank {
                            resJson.optString("endTime", "")
                        }
                        val urlStr = resJson.optString("sheetUrl", "").ifBlank {
                            resJson.optString("spreadsheetUrl", "")
                        }
                        return@withContext KakaoImportResult(
                            success = true,
                            chatRoomName = resJson.optString("chatRoomName", ""),
                            totalCount = totalCnt,
                            insertedCount = insertedCnt,
                            startDate = startStr.takeIf { it.isNotBlank() },
                            endDate = endStr.takeIf { it.isNotBlank() },
                            sheetUrl = urlStr.takeIf { it.isNotBlank() },
                            message = resJson.optString("message", ""),
                            ftsSuccess = if (isFts) ftsImportResult?.success else null,
                            googleSuccess = true,
                            googleError = null
                        )
                    } else {
                        val serverErr = resJson.optString("error", "구글 시트 동기화에 실패했습니다.")
                        Log.w(TAG, "⚠️ [구글 시트 카톡 가져오기 실패] $serverErr")
                        if (ftsImportResult?.success == true) {
                            return@withContext ftsImportResult.copy(
                                ftsSuccess = true,
                                googleSuccess = false,
                                googleError = serverErr
                            )
                        }
                        return@withContext KakaoImportResult(
                            success = false,
                            error = serverErr,
                            ftsSuccess = if (isFts) ftsImportResult?.success else null,
                            googleSuccess = false,
                            googleError = serverErr
                        )
                    }
                } else {
                    val serverErr = resJson.optString("error", "").ifBlank { "HTTP ${response.code}" }
                    Log.w(TAG, "⚠️ [구글 시트 카톡 가져오기 HTTP 오류] $endpoint -> $serverErr")
                    if (ftsImportResult?.success == true) {
                        return@withContext ftsImportResult.copy(
                            ftsSuccess = true,
                            googleSuccess = false,
                            googleError = serverErr
                        )
                    }
                    return@withContext KakaoImportResult(
                        success = false,
                        error = serverErr,
                        ftsSuccess = if (isFts) ftsImportResult?.success else null,
                        googleSuccess = false,
                        googleError = serverErr
                    )
                }
            } catch (e: Exception) {
                lastGoogleError = e.localizedMessage ?: "구글 시트 서버 연결 실패"
                Log.w(TAG, "카카오톡 대화 가져오기 예외 ($host): ${e.message}")
                if (idx == 0 && !isDnsOrTlsFailure(e)) break
            }
        }
        if (ftsImportResult?.success == true) {
            return@withContext ftsImportResult.copy(
                ftsSuccess = true,
                googleSuccess = false,
                googleError = lastGoogleError
            )
        }
        ftsImportResult ?: KakaoImportResult(
            success = false,
            error = lastGoogleError,
            ftsSuccess = if (isFts) false else null,
            googleSuccess = false,
            googleError = lastGoogleError
        )
    }

    /**
     * 부재중 전화(Missed Call) 감지 및 자동 회신 내역 구글 시트 실시간 자동 기록
     */
    suspend fun sendMissedCallSync(
        userEmail: String,
        callerPhone: String,
        contactName: String?,
        callTime: String,
        autoReplied: Boolean,
        replyMessage: String,
        deviceId: String? = null,
        sheetTitle: String = "[SheetBot] 부재중 전화 대장"
    ): Boolean = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        var ftsSuccess = false
        if (prefs?.isDestinationFileToSheet == true) {
            val statusLabel = if (autoReplied) "자동 회신 완료" else "기록 완료(미발송)"
            val rowData = JSONObject().apply {
                put("부재중일시", callTime)
                put("발신번호", callerPhone)
                put("연락처이름", contactName?.takeIf { it.isNotBlank() } ?: "미등록 연락처")
                put("자동회신내용", replyMessage)
                put("회신상태", statusLabel)
                put("기기명", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL}")
            }
            val ftsRes = FileToSheetClient.syncCardRowToFts("missed_call", rowData, memo = replyMessage)
            ftsSuccess = ftsRes.success
            if (ftsSuccess) {
                Log.i(TAG, "✅ [FTS 부재중 전화 대장 기록 성공] 발신: $callerPhone ($statusLabel)")
            }
            if (!prefs.isDestinationGoogleSheet || !prefs.hasGoogleAccount) {
                return@withContext ftsSuccess
            }
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("callerPhone", callerPhone)
            put("contactName", contactName ?: "")
            put("callTime", callTime)
            put("autoReplied", autoReplied)
            put("replyMessage", replyMessage)
            put("deviceId", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
            put("sheetTitle", sheetTitle)
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/calls/missed"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .post(body)
                    .header("x-sheetbot-user-email", userEmail)
                    .build()
                val response = client.newCall(request).execute()
                if (response.isSuccessful) {
                    Log.i(TAG, "✅ [부재중 전화 시트 동기화 성공] 발신: $callerPhone, 호스트: $host")
                    return@withContext true
                }
            } catch (e: Exception) {
                Log.w(TAG, "부재중 전화 시트 동기화 예외 ($host): ${e.message}")
            }
        }
        false
    }

    /**
     * 회원 토큰 지갑 잔액 및 등급 실시간 조회 (v1.9.0)
     * GET /api/wallet/balance?userEmail={email}
     */
    suspend fun fetchWalletBalance(userEmail: String): WalletBalanceResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "토큰 잔액 조회 실패"

        for ((index, host) in hosts.withIndex()) {
            val endpoint = "$host/api/wallet/balance?userEmail=${java.net.URLEncoder.encode(userEmail, "UTF-8")}"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .get()
                    .header("Cache-Control", "no-cache")
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val balance = resJson.optLong("balanceTokens", 0L)
                    val tier = resJson.optString("tier", "FREE")
                    Log.i(TAG, "💰 [토큰 잔액 조회 성공] $userEmail: ${balance}개 (Tier: $tier)")
                    return@withContext WalletBalanceResult(
                        success = true,
                        userEmail = userEmail,
                        balanceTokens = balance,
                        tier = tier
                    )
                } else {
                    val errMsg = resJson.optString("error", "HTTP ${response.code}")
                    lastError = "[$host] $errMsg"
                }
            } catch (e: Exception) {
                lastError = "[$host] ${e.localizedMessage ?: "네트워크 연결 불가"}"
            }
        }
        WalletBalanceResult(success = false, error = lastError)
    }

    data class WalletHistoryItem(
        val id: String,
        val title: String,
        val amountKrw: Long,
        val tokens: Long,
        val status: String,
        val paymentMethod: String,
        val createdAt: String
    )

    data class WalletHistoryResult(
        val success: Boolean,
        val items: List<WalletHistoryItem> = emptyList(),
        val error: String? = null
    )

    /**
     * 💰 시트봇 토큰 충전·입금 대기 내역 조회
     * GET /api/wallet/balance?userEmail={email}&includeHistory=1
     */
    suspend fun fetchWalletHistory(userEmail: String): WalletHistoryResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "충전 내역 조회 실패"

        for (host in hosts) {
            val endpoint = "$host/api/wallet/balance?userEmail=${java.net.URLEncoder.encode(userEmail, "UTF-8")}&includeHistory=1"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .get()
                    .header("Cache-Control", "no-cache")
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val arr = resJson.optJSONArray("history") ?: org.json.JSONArray()
                    val items = mutableListOf<WalletHistoryItem>()
                    for (i in 0 until arr.length()) {
                        val obj = arr.optJSONObject(i) ?: continue
                        items.add(
                            WalletHistoryItem(
                                id = obj.optString("id", ""),
                                title = obj.optString("title", "토큰 충전"),
                                amountKrw = obj.optLong("amountKrw", 0L),
                                tokens = obj.optLong("tokens", 0L),
                                status = obj.optString("status", "COMPLETED"),
                                paymentMethod = obj.optString("paymentMethod", ""),
                                createdAt = obj.optString("createdAt", "")
                            )
                        )
                    }
                    return@withContext WalletHistoryResult(success = true, items = items)
                } else {
                    lastError = "[$host] ${resJson.optString("error", "HTTP ${response.code}")}"
                }
            } catch (e: Exception) {
                lastError = "[$host] ${e.localizedMessage ?: "네트워크 연결 불가"}"
            }
        }
        WalletHistoryResult(success = false, error = lastError)
    }

    /**
     * 인앱 토큰 다이렉트 충전 세션 발급 요청 (v1.9.0)
     * POST /api/wallet/direct-deposit
     */
    suspend fun requestDirectDeposit(
        userEmail: String,
        userName: String,
        packageId: String,
        depositorName: String,
        phoneNumber: String? = null
    ): DepositSessionResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "충전 세션 발급 실패"

        for ((index, host) in hosts.withIndex()) {
            val endpoint = "$host/api/wallet/direct-deposit"
            try {
                val json = JSONObject().apply {
                    put("userEmail", userEmail)
                    put("userName", userName)
                    put("packageId", packageId)
                    put("depositorName", depositorName)
                    if (!phoneNumber.isNullOrBlank()) {
                        put("phoneNumber", phoneNumber)
                    }
                }

                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder()
                    .url(endpoint)
                    .post(body)
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val bankObj = resJson.optJSONObject("bank") ?: JSONObject()
                    val pkgObj = resJson.optJSONObject("package") ?: JSONObject()
                    Log.i(TAG, "💳 [충전 세션 발급 성공] 금액: ${resJson.optInt("amountKrw")}원, 입금자: $depositorName")

                    return@withContext DepositSessionResult(
                        success = true,
                        requestId = resJson.optString("requestId", ""),
                        depositCode = resJson.optString("depositCode", ""),
                        depositorName = resJson.optString("depositorName", depositorName),
                        amountKrw = resJson.optInt("amountKrw", 0),
                        originalAmountKrw = resJson.optInt("originalAmountKrw", 0),
                        discountKrw = resJson.optInt("discountKrw", 0),
                        tokensToCredit = pkgObj.optInt("totalTokens", 0),
                        bankName = bankObj.optString("bankName", "카카오뱅크"),
                        accountNumber = bankObj.optString("accountNumber", "3333-12-1695965"),
                        accountHolder = bankObj.optString("accountHolder", "차호석"),
                        tossUrl = resJson.optString("tossUrl", ""),
                        qrImageUrl = resJson.optString("qrImageUrl", ""),
                        expiresAt = resJson.optString("expiresAt", "")
                    )
                } else {
                    val errMsg = resJson.optString("error", "HTTP ${response.code}")
                    lastError = "[$host] $errMsg"
                }
            } catch (e: Exception) {
                lastError = "[$host] ${e.localizedMessage ?: "네트워크 연결 불가"}"
            }
        }
        DepositSessionResult(success = false, error = lastError)
    }

    /**
     * 회원 고유 추천 코드 및 친구 초대 실적 조회 (v2.0.0)
     * GET /api/wallet/referral?userEmail={email}
     */
    suspend fun fetchReferralInfo(userEmail: String): ReferralInfoResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "추천 정보 조회 실패"

        for ((index, host) in hosts.withIndex()) {
            val endpoint = "$host/api/wallet/referral?userEmail=${java.net.URLEncoder.encode(userEmail, "UTF-8")}"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .get()
                    .header("Cache-Control", "no-cache")
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    Log.i(TAG, "🎁 [추천 정보 조회 성공] ${resJson.optString("myCode")}")
                    return@withContext ReferralInfoResult(
                        success = true,
                        userEmail = userEmail,
                        myCode = resJson.optString("myCode", ""),
                        inviteUrl = resJson.optString("inviteUrl", ""),
                        apkInviteUrl = resJson.optString("apkInviteUrl", ""),
                        shareText = resJson.optString("shareText", ""),
                        inviteCount = resJson.optInt("inviteCount", 0),
                        earnedTokens = resJson.optInt("earnedTokens", 0),
                        hasClaimedReward = resJson.optBoolean("hasClaimedReward", false)
                    )
                } else {
                    val errMsg = resJson.optString("error", "HTTP ${response.code}")
                    lastError = "[$host] $errMsg"
                }
            } catch (e: Exception) {
                lastError = "[$host] ${e.localizedMessage ?: "네트워크 연결 불가"}"
            }
        }
        ReferralInfoResult(success = false, error = lastError)
    }

    /**
     * 친구 추천인 코드 등록 및 10,000 보너스 토큰 수령 (v2.0.0)
     * POST /api/wallet/referral/claim
     */
    suspend fun claimReferralReward(
        inviteeEmail: String,
        referralCode: String,
        deviceId: String = "${Build.MANUFACTURER} ${Build.MODEL}"
    ): ReferralClaimResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "초대 코드 등록 실패"

        for ((index, host) in hosts.withIndex()) {
            val endpoint = "$host/api/wallet/referral/claim"
            try {
                val json = JSONObject().apply {
                    put("inviteeEmail", inviteeEmail)
                    put("referralCode", referralCode.trim())
                    put("deviceId", deviceId)
                    put("channel", "MOBILE_AGENT")
                }

                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder()
                    .url(endpoint)
                    .post(body)
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    Log.i(TAG, "🎉 [추천 보너스 수령 성공] $inviteeEmail -> ${resJson.optString("message")}")
                    return@withContext ReferralClaimResult(
                        success = true,
                        message = resJson.optString("message", "100,000 토큰이 지급되었습니다!"),
                        rewardTokens = resJson.optInt("rewardTokens", 10000),
                        inviterEmail = resJson.optString("inviterEmail", "")
                    )
                } else {
                    val errMsg = resJson.optString("message", resJson.optString("error", "HTTP ${response.code}"))
                    lastError = errMsg
                }
            } catch (e: Exception) {
                lastError = "[$host] ${e.localizedMessage ?: "네트워크 연결 불가"}"
            }
        }
        ReferralClaimResult(success = false, error = lastError)
    }

    /**
     * 기능 스위치 ON 시 구글 스프레드시트 대장 및 헤더 선제 생성 (Eager Provisioning, v2.1.2)
     */
    suspend fun provisionSheet(
        userEmail: String,
        sheetType: String,
        sheetTitle: String? = null,
        folderName: String? = null
    ): ProvisionSheetResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "구글 시트 생성 요청 실패"

        for (host in hosts) {
            val endpoint = "$host/api/user/sheets/provision"
            try {
                val json = JSONObject().apply {
                    put("userEmail", userEmail)
                    put("sheetType", sheetType)
                    if (!sheetTitle.isNullOrBlank()) {
                        put("sheetTitle", sheetTitle)
                    }
                    if (!folderName.isNullOrBlank()) {
                        put("folderName", folderName)
                    }
                }
                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder()
                    .url(endpoint)
                    .post(body)
                    .build()

                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val isNew = resJson.optBoolean("isNew", false)
                    val spreadsheetUrl = resJson.optString("spreadsheetUrl", "")
                    val title = resJson.optString("title", sheetTitle ?: "")
                    Log.i(TAG, "📊 [시트 선제 생성 완료] $sheetType -> $title ($spreadsheetUrl, isNew=$isNew)")
                    return@withContext ProvisionSheetResult(
                        success = true,
                        isNew = isNew,
                        spreadsheetId = resJson.optString("spreadsheetId", "").takeIf { it.isNotBlank() },
                        spreadsheetUrl = spreadsheetUrl.takeIf { it.isNotBlank() },
                        folderId = resJson.optString("folderId", "").takeIf { it.isNotBlank() },
                        folderUrl = resJson.optString("folderUrl", "").takeIf { it.isNotBlank() },
                        folderName = resJson.optString("folderName", "").takeIf { it.isNotBlank() },
                        title = title,
                        message = resJson.optString("message", "구글 스프레드시트 대장이 준비되었습니다.")
                    )
                } else {
                    val errCode = resJson.optString("errorCode", "").takeIf { it.isNotBlank() }
                    val oauthUrl = resJson.optString("oauthUrl", "").takeIf { it.isNotBlank() }
                    lastError = resJson.optString("error", "HTTP ${response.code}")
                    if (errCode == "GOOGLE_OAUTH_REQUIRED" || response.code == 403) {
                        return@withContext ProvisionSheetResult(
                            success = false,
                            error = lastError,
                            errorCode = errCode ?: "GOOGLE_OAUTH_REQUIRED",
                            oauthUrl = oauthUrl
                        )
                    }
                }
            } catch (e: Exception) {
                lastError = "[$host] ${e.localizedMessage ?: "통신 오류"}"
            }
        }
        ProvisionSheetResult(success = false, error = lastError)
    }

    /**
     * 기존 구글 스프레드시트에 신규 탭(서식 포함) 추가 및 연동 바인딩
     */
    suspend fun addTabToSpreadsheet(
        userEmail: String,
        spreadsheetUrlOrId: String,
        tabName: String = "문자발송목록",
        sheetType: String = "SHEET_SMS_CHECKBOX"
    ): AddTabResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "기존 시트 탭 추가 요청 실패"

        for (host in hosts) {
            val endpoint = "$host/api/user/sheets/add-tab"
            try {
                val json = JSONObject().apply {
                    put("userEmail", userEmail)
                    put("spreadsheetUrlOrId", spreadsheetUrlOrId)
                    put("tabName", tabName)
                    put("sheetType", sheetType)
                }
                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder()
                    .url(endpoint)
                    .post(body)
                    .build()

                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val spreadsheetUrl = resJson.optString("spreadsheetUrl", "")
                    val sheetTitle = resJson.optString("sheetTitle", "")
                    val returnedTab = resJson.optString("tabName", tabName)
                    val isNewTab = resJson.optBoolean("isNewTab", false)
                    Log.i(TAG, "➕ [기존 시트 탭 추가 완료] $sheetTitle -> $returnedTab ($spreadsheetUrl)")
                    return@withContext AddTabResult(
                        success = true,
                        spreadsheetId = resJson.optString("spreadsheetId", "").takeIf { it.isNotBlank() },
                        spreadsheetUrl = spreadsheetUrl.takeIf { it.isNotBlank() },
                        sheetTitle = sheetTitle,
                        tabName = returnedTab,
                        isNewTab = isNewTab,
                        message = resJson.optString("message", "시트에 탭이 추가되었습니다.")
                    )
                } else {
                    lastError = resJson.optString("error", "HTTP ${response.code}")
                }
            } catch (e: Exception) {
                lastError = "[$host] ${e.localizedMessage ?: "통신 오류"}"
            }
        }
        AddTabResult(success = false, error = lastError)
    }

    /**
     * 사장님 상호명/프로필 조회 (type: "order" 또는 "estimate")
     */
    suspend fun getBusinessProfile(email: String, type: String = "order"): BusinessProfileResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "프로필 조회 실패"

        for (host in hosts) {
            val endpoint = "$host/api/user/quote/image?email=$email&type=$type"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .get()
                    .build()
                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    return@withContext BusinessProfileResult(
                        success = true,
                        businessName = resJson.optString("businessName", ""),
                        phone = resJson.optString("phone", ""),
                        imageUrl = resJson.optString("imageUrl", resJson.optString("quoteImageUrl", ""))
                    )
                } else {
                    lastError = resJson.optString("error", "HTTP ${response.code}")
                }
            } catch (e: Exception) {
                lastError = e.localizedMessage ?: "통신 오류"
            }
        }
        BusinessProfileResult(success = false, error = lastError)
    }

    /**
     * 사장님 상호명/프로필 실시간 업데이트
     */
    suspend fun updateBusinessProfile(email: String, businessName: String, phone: String = ""): Boolean = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val endpoints = listOf("/api/user/profile", "/api/user/quote/catalog")
        for (host in hosts) {
            for (path in endpoints) {
                val endpoint = "$host$path"
                try {
                    val json = JSONObject().apply {
                        put("email", email)
                        put("businessName", businessName)
                        if (phone.isNotBlank()) put("phone", phone)
                    }
                    val request = Request.Builder()
                        .url(endpoint)
                        .post(json.toString().toRequestBody(JSON_MEDIA_TYPE))
                        .build()
                    val response = client.newCall(request).execute()
                    val resStr = response.body?.string() ?: ""
                    val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                    if (response.isSuccessful && resJson.optBoolean("success", false)) {
                        Log.i(TAG, "🏢 [상호명 업데이트 성공] $businessName ($email via $path)")
                        return@withContext true
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "[$endpoint] 상호명 업데이트 예외: ${e.message}")
                }
            }
        }
        false
    }

    /**
     * 주문/견적 웹앱 및 카카오톡 미리보기용 대표 이미지 파일 업로드 (type: "order" 또는 "estimate")
     */
    suspend fun uploadQuoteImage(
        fileBytes: ByteArray,
        fileName: String,
        mimeType: String,
        userEmail: String,
        type: String = "order"
    ): UploadQuoteImageResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val base64Str = android.util.Base64.encodeToString(fileBytes, android.util.Base64.NO_WRAP)
        val json = JSONObject().apply {
            put("email", userEmail)
            put("userEmail", userEmail)
            put("fileName", fileName)
            put("type", type)
            put("imageBase64", "data:$mimeType;base64,$base64Str")
        }
        val requestBody = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        var lastError = "이미지 업로드 실패"
        for (host in hosts) {
            val endpoint = "$host/api/user/quote/image"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .post(requestBody)
                    .build()
                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val imageUrl = resJson.optString("imageUrl", "")
                    val bName = resJson.optString("businessName", "")
                    Log.i(TAG, "📷 [${if (type == "estimate") "견적" else "주문"} 대표 이미지 업로드 성공] $imageUrl")
                    return@withContext UploadQuoteImageResult(
                        success = true,
                        imageUrl = imageUrl,
                        businessName = bName,
                        message = resJson.optString("message", "대표 이미지가 등록되었습니다.")
                    )
                } else {
                    lastError = resJson.optString("error", "HTTP ${response.code}")
                }
            } catch (e: Exception) {
                lastError = e.localizedMessage ?: "네트워크 통신 오류"
                Log.w(TAG, "[$endpoint] 이미지 업로드 예외: ${e.message}")
            }
        }
        UploadQuoteImageResult(success = false, error = lastError)
    }

    /**
     * 스마트폰 연락처 목록 구글 시트 대장 동기화
     * POST /api/user/contacts/sync
     */
    suspend fun syncContacts(
        userEmail: String,
        contacts: List<ContactDto>,
        isFullSync: Boolean = true,
        deviceId: String? = null
    ): ContactSyncResult = withContext(Dispatchers.IO) {
        val prefs = try { PreferencesManager(SheetBotApp.appContext) } catch (_: Exception) { null }
        var ftsSuccess = false
        var ftsError: String? = null

        // ⚡ 1. 파일투시트(FileToSheet) '연락처대장' 고속 일괄 동기화 (중복 없이 전체 갱신)
        if (prefs?.isDestinationFileToSheet == true && (prefs.isFtsPaired || !prefs.ftsPhoneNumber.isNullOrBlank())) {
            val nowStr = nowKstStr()
            val ftsRows = contacts.map { c ->
                val phoneCombined = listOf(c.mobile.trim(), c.extraPhone.trim())
                    .filter { it.isNotBlank() }
                    .distinct()
                    .joinToString(", ")
                JSONObject().apply {
                    put("이름", c.name)
                    put("휴대전화", phoneCombined)
                    put("이메일", c.email)
                    put("회사/상호", c.company)
                    put("직함/부서", c.title)
                    put("메모", c.note)
                    put("주소", c.address)
                    put("갱신일시", c.updatedAt.ifBlank { nowStr })
                }
            }
            val ftsRes = FileToSheetClient.syncCardRowsToFts(
                cardIdOrType = "contacts_backup",
                rows = ftsRows,
                replaceAll = isFullSync,
                fileName = "스마트폰_연락처_동기화",
                memo = "총 ${contacts.size}건 연락처 동기화"
            )
            ftsSuccess = ftsRes.success
            ftsError = ftsRes.error
            if (ftsSuccess) {
                Log.i(TAG, "✅ [FTS 연락처대장 동기화 성공] 총 ${contacts.size}건")
            } else {
                Log.w(TAG, "⚠️ [FTS 연락처대장 동기화 실패] ${ftsRes.error}")
            }

            // 파투 단독 모드이거나 구글 계정이 미연동된 경우 구글 시트 호출 없이 결과 반환
            if (!prefs.isDestinationGoogleSheet || !prefs.hasGoogleAccount) {
                return@withContext ContactSyncResult(
                    success = ftsSuccess,
                    totalCount = if (ftsSuccess) contacts.size else 0,
                    insertedCount = if (ftsSuccess) contacts.size else 0,
                    message = if (ftsSuccess) "파일투시트 연락처대장 ${contacts.size}건 동기화 완료" else "",
                    error = if (ftsSuccess) null else (ftsError ?: "파일투시트 연락처 동기화 실패")
                )
            }
        }

        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "연락처 동기화 실패"

        val contactsArray = org.json.JSONArray()
        for (c in contacts) {
            val item = JSONObject().apply {
                put("id", c.id)
                put("name", c.name)
                put("mobile", c.mobile)
                put("extraPhone", c.extraPhone)
                put("email", c.email)
                put("company", c.company)
                put("title", c.title)
                put("note", c.note)
                put("address", c.address)
                put("updatedAt", c.updatedAt)
            }
            contactsArray.put(item)
        }

        val json = JSONObject().apply {
            put("userEmail", userEmail)
            put("deviceId", deviceId ?: "${Build.MANUFACTURER} ${Build.MODEL} (SheetBot Agent)")
            put("isFullSync", isFullSync)
            put("contacts", contactsArray)
        }
        val requestBody = json.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/contacts/sync"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .post(requestBody)
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()
                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val totalCount = resJson.optInt("totalCount", contacts.size)
                    val insertedCount = resJson.optInt("insertedCount", 0)
                    val updatedCount = resJson.optInt("updatedCount", 0)
                    val sheetUrl = resJson.optString("spreadsheetUrl", "")
                    Log.i(TAG, "📇 [연락처 구글 시트 동기화 성공] 총 ${totalCount}건 (추가: $insertedCount, 수정: $updatedCount)")
                    return@withContext ContactSyncResult(
                        success = true,
                        totalCount = totalCount,
                        insertedCount = insertedCount,
                        updatedCount = updatedCount,
                        spreadsheetUrl = sheetUrl,
                        message = resJson.optString("message", "연락처 동기화 완료")
                    )
                } else {
                    lastError = resJson.optString("error", "HTTP ${response.code}")
                }
            } catch (e: Exception) {
                lastError = e.localizedMessage ?: "네트워크 통신 오류"
                Log.w(TAG, "[$endpoint] 연락처 동기화 통신 예외: ${e.message}")
            }
        }
        if (ftsSuccess) {
            return@withContext ContactSyncResult(
                success = true,
                totalCount = contacts.size,
                insertedCount = contacts.size,
                message = "파일투시트 연락처대장 ${contacts.size}건 동기화 완료 (구글 시트 연동은 보류됨)"
            )
        }
        ContactSyncResult(success = false, error = lastError)
    }

    /**
     * 수신 전화 시 고객 시트 정보 및 직전 통화 AI 요약 조회 (In-Call Summary)
     * 1차: PRIMARY_HOST -> 2차: FALLBACK_HOST
     */
    suspend fun fetchCallSummary(
        userEmail: String,
        callerPhone: String
    ): CallSummaryResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "고객 정보 조회 실패"

        for (host in hosts) {
            val endpoint = "$host/api/user/calls/summary"
            try {
                val json = JSONObject().apply {
                    put("userEmail", userEmail)
                    put("callerPhone", callerPhone)
                }
                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val request = Request.Builder()
                    .url(endpoint)
                    .post(body)
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val tasksList = mutableListOf<TaskItemDto>()
                    val pArray = resJson.optJSONArray("pendingTasks")
                    if (pArray != null) {
                        for (i in 0 until pArray.length()) {
                            val tObj = pArray.optJSONObject(i) ?: continue
                            tasksList.add(
                                TaskItemDto(
                                    id = tObj.optLong("id", 0L),
                                    title = tObj.optString("title", ""),
                                    dueDate = tObj.optString("dueDate", null),
                                    priority = tObj.optString("priority", "NORMAL ⚪"),
                                    badgeText = tObj.optString("badgeText", null),
                                    sourceType = tObj.optString("sourceType", "SMS")
                                )
                            )
                        }
                    }

                    val relObj = resJson.optJSONObject("relationshipProfile")
                    val relLabels = mutableListOf<String>()
                    val relArr = relObj?.optJSONArray("labels")
                    if (relArr != null) {
                        for (i in 0 until relArr.length()) {
                            val lbl = relArr.optString(i, "").trim()
                            if (lbl.isNotBlank()) relLabels.add(lbl)
                        }
                    }

                    return@withContext CallSummaryResult(
                        success = true,
                        found = resJson.optBoolean("found", false),
                        phone = resJson.optString("phone", callerPhone),
                        cleanPhone = resJson.optString("cleanPhone", ""),
                        name = resJson.optString("name", "신규 연락처"),
                        company = resJson.optString("company", ""),
                        position = resJson.optString("position", ""),
                        memo = resJson.optString("memo", ""),
                        lastCallTime = resJson.optString("lastCallTime", ""),
                        lastCallSummary = resJson.optString("lastCallSummary", ""),
                        actionItems = resJson.optString("actionItems", ""),
                        pendingTasks = tasksList,
                        lastMissedCallTime = resJson.optString("lastMissedCallTime", ""),
                        relationshipLabels = relLabels,
                        riskGrade = relObj?.optString("riskGrade", "") ?: "",
                        riskScore = relObj?.optInt("riskScore", -1) ?: -1,
                        trustScore = relObj?.optInt("trustScore", -1) ?: -1,
                        favorability = relObj?.optInt("favorability", 0) ?: 0,
                        pendingVerificationCount = relObj?.optInt("pendingVerificationCount", 0) ?: 0,
                        tacticalTip = relObj?.optString("tacticalTip", "") ?: "",
                        tacticalHeadline = relObj?.optString("tacticalHeadline", "") ?: "",
                        rawJson = resStr
                    )
                } else {
                    lastError = resJson.optString("error", "HTTP ${response.code}")
                }
            } catch (e: Exception) {
                lastError = e.localizedMessage ?: "네트워크 연결 불가"
            }
        }
        CallSummaryResult(success = false, phone = callerPhone, error = lastError)
    }

    /**
     * 🧠 관계 코파일럿: 통화 종료 후 원터치 관계 태그 확정·잠금 (POST /api/user/relationship)
     */
    suspend fun lockRelationshipLabels(
        userEmail: String,
        contactKey: String,
        contactName: String,
        lockedLabels: List<String>
    ): Boolean = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        for (host in hosts) {
            try {
                val labelsArr = org.json.JSONArray()
                lockedLabels.forEach { labelsArr.put(it) }
                val json = JSONObject().apply {
                    put("action", "lock_labels")
                    put("userEmail", userEmail)
                    put("contactKey", contactKey)
                    put("contactName", contactName)
                    put("lockedLabels", labelsArr)
                }
                val request = Request.Builder()
                    .url("$host/api/user/relationship")
                    .post(json.toString().toRequestBody(JSON_MEDIA_TYPE))
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()
                val response = client.newCall(request).execute()
                val bodyStr = response.body?.string() ?: ""
                if (response.isSuccessful && bodyStr.contains("\"success\":true")) {
                    return@withContext true
                }
            } catch (_: Exception) {}
        }
        false
    }

    /**
     * 🛡️ 관계 코파일럿: AI 상대방 의심 검증 체크리스트 즉시 생성 요청 (POST /api/user/relationship)
     */
    suspend fun requestCounterpartyVerification(
        userEmail: String,
        contactName: String,
        phoneNumber: String,
        recentContextText: String = ""
    ): Boolean = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        for (host in hosts) {
            try {
                val json = JSONObject().apply {
                    put("action", "generate_verification")
                    put("userEmail", userEmail)
                    put("contactName", contactName)
                    put("phoneNumber", phoneNumber)
                    put("recentContextText", recentContextText)
                    put("persist", true)
                }
                val request = Request.Builder()
                    .url("$host/api/user/relationship")
                    .post(json.toString().toRequestBody(JSON_MEDIA_TYPE))
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()
                val response = client.newCall(request).execute()
                val bodyStr = response.body?.string() ?: ""
                if (response.isSuccessful && bodyStr.contains("\"success\":true")) {
                    return@withContext true
                }
            } catch (_: Exception) {}
        }
        false
    }

    /**
     * ✍️ 사전 발신 AI 코칭 (전화 걸기 전 · 문자 발송 전 · 이메일 작성 시)
     */
    data class PreOutboundCoachDto(
        val success: Boolean,
        val vipRequired: Boolean = false,
        val keyStrategy: String = "",
        val riskWarning: String = "",
        val soft: String = "",
        val firm: String = "",
        val concise: String = ""
    )

    suspend fun requestPreOutboundCoach(
        userEmail: String,
        channel: String,
        contactName: String,
        contactKey: String,
        draftText: String,
        goal: String = ""
    ): PreOutboundCoachDto = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        for (host in hosts) {
            try {
                val json = JSONObject().apply {
                    put("action", "pre_outbound_coach")
                    put("userEmail", userEmail)
                    put("channel", channel)
                    put("contactName", contactName.take(120))
                    put("contactKey", contactKey.take(80))
                    put("draftText", draftText.take(2000))
                    put("goal", goal.take(500))
                }
                val request = Request.Builder()
                    .url("$host/api/user/relationship")
                    .post(json.toString().toRequestBody(JSON_MEDIA_TYPE))
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()
                val response = client.newCall(request).execute()
                val bodyStr = response.body?.string() ?: ""
                if (response.code == 403 && bodyStr.contains("VIP_REQUIRED")) {
                    return@withContext PreOutboundCoachDto(success = false, vipRequired = true)
                }
                if (response.isSuccessful && bodyStr.isNotBlank()) {
                    val obj = JSONObject(bodyStr)
                    if (obj.optBoolean("success", false)) {
                        val coach = obj.optJSONObject("coach") ?: JSONObject()
                        val rw = coach.optJSONObject("rewriteOptions") ?: JSONObject()
                        val warns = coach.optJSONArray("riskWarnings")
                        val firstWarn = if (warns != null && warns.length() > 0) warns.optString(0, "") else ""
                        return@withContext PreOutboundCoachDto(
                            success = true,
                            keyStrategy = coach.optString("keyStrategy", ""),
                            riskWarning = firstWarn,
                            soft = rw.optString("soft", ""),
                            firm = rw.optString("firm", ""),
                            concise = rw.optString("concise", "")
                        )
                    }
                }
            } catch (_: Exception) {}
        }
        PreOutboundCoachDto(success = false)
    }

    /**
     * 스마트 통합 할 일 허브 목록 조회 (GET /api/user/tasks)
     */
    suspend fun fetchTasks(
        userEmail: String,
        status: String = "ALL",
        source: String = "ALL",
        phoneNumber: String? = null,
        projectId: String? = null,
        skipFts: Boolean = false
    ): TaskListResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "할 일 목록 조회 실패"
        val cleanPhone = phoneNumber?.replace("[^0-9]".toRegex(), "").orEmpty()

        for (host in hosts) {
            val query = buildString {
                append("status=").append(status)
                append("&source=").append(source)
                if (skipFts) append("&skipFts=1")
                if (cleanPhone.isNotBlank()) append("&phoneNumber=").append(cleanPhone)
                if (!projectId.isNullOrBlank()) append("&projectId=").append(java.net.URLEncoder.encode(projectId, "UTF-8"))
            }
            val endpoint = "$host/api/user/tasks?$query"
            try {
                val reqBuilder = Request.Builder()
                    .url(endpoint)
                    .get()
                if (userEmail.isNotBlank()) reqBuilder.addHeader("x-sheetbot-user-email", userEmail)
                if (cleanPhone.isNotBlank()) reqBuilder.addHeader("x-user-phone", cleanPhone)
                if (!projectId.isNullOrBlank()) reqBuilder.addHeader("x-fts-project-id", projectId)

                val response = client.newCall(reqBuilder.build()).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val taskList = mutableListOf<TaskItemDto>()
                    val tasksArr = resJson.optJSONArray("tasks")
                    if (tasksArr != null) {
                        fun JSONObject.optCleanNullable(key: String): String? {
                            if (isNull(key)) return null
                            val v = optString(key, "").trim()
                            return if (v.isEmpty() || v.equals("null", ignoreCase = true) || v.equals("undefined", ignoreCase = true)) null else v
                        }
                        for (i in 0 until tasksArr.length()) {
                            val obj = tasksArr.optJSONObject(i) ?: continue
                            val cleanTitle = obj.optCleanNullable("title") ?: continue
                            taskList.add(
                                TaskItemDto(
                                    id = obj.optLong("id", 0L),
                                    title = cleanTitle,
                                    description = obj.optCleanNullable("description"),
                                    contactName = obj.optCleanNullable("contact_name"),
                                    contactPhone = obj.optCleanNullable("contact_phone"),
                                    dueDate = obj.optCleanNullable("due_date"),
                                    priority = obj.optCleanNullable("priority") ?: "NORMAL ⚪",
                                    status = obj.optCleanNullable("status") ?: "PENDING",
                                    badgeText = obj.optCleanNullable("badge_text"),
                                    sourceType = obj.optCleanNullable("source_type") ?: "SMS",
                                    createdAt = obj.optCleanNullable("created_at") ?: "",
                                    deepLink = obj.optCleanNullable("deep_link")
                                )
                            )
                        }
                    }

                    val computedPending = taskList.count { it.status == "PENDING" }
                    val computedDone = taskList.count { it.status == "DONE" }
                    return@withContext TaskListResult(
                        success = true,
                        tasks = taskList,
                        totalCount = resJson.optInt("totalCount", taskList.size),
                        pendingCount = resJson.optInt("pendingCount", computedPending),
                        doneCount = resJson.optInt("doneCount", computedDone),
                        spreadsheetUrl = resJson.optString("spreadsheetUrl", null)
                    )
                } else {
                    lastError = resJson.optString("error", "HTTP ${response.code}")
                }
            } catch (e: Exception) {
                lastError = e.localizedMessage ?: "네트워크 연결 불가"
            }
        }

        TaskListResult(success = false, error = lastError)
    }

    /**
     * 할 일 완료 상태 토글 (PATCH /api/user/tasks)
     */
    suspend fun toggleTaskStatus(
        userEmail: String,
        taskId: Long,
        nextStatus: String,
        title: String? = null,
        phoneNumber: String? = null,
        projectId: String? = null
    ): Boolean = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val cleanPhone = phoneNumber?.replace("[^0-9]".toRegex(), "").orEmpty()
        for (host in hosts) {
            val endpoint = "$host/api/user/tasks"
            try {
                val json = JSONObject().apply {
                    put("taskId", taskId)
                    put("status", nextStatus)
                    if (!title.isNullOrBlank()) put("title", title)
                    if (cleanPhone.isNotBlank()) put("phoneNumber", cleanPhone)
                    if (!projectId.isNullOrBlank()) put("projectId", projectId)
                }
                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val reqBuilder = Request.Builder()
                    .url(endpoint)
                    .patch(body)
                if (userEmail.isNotBlank()) reqBuilder.addHeader("x-sheetbot-user-email", userEmail)
                if (cleanPhone.isNotBlank()) reqBuilder.addHeader("x-user-phone", cleanPhone)
                if (!projectId.isNullOrBlank()) reqBuilder.addHeader("x-fts-project-id", projectId)

                val response = client.newCall(reqBuilder.build()).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    return@withContext true
                }
            } catch (_: Exception) {}
        }
        false
    }

    /**
     * 신규 할 일 수동 등록 (POST /api/user/tasks)
     */
    suspend fun createTask(
        userEmail: String,
        title: String,
        contactName: String? = null,
        contactPhone: String? = null,
        dueDate: String? = null,
        priority: String = "HIGH 🟡",
        badgeText: String = "모바일 등록",
        phoneNumber: String? = null,
        projectId: String? = null
    ): Boolean = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val cleanPhone = phoneNumber?.replace("[^0-9]".toRegex(), "").orEmpty()
        for (host in hosts) {
            val endpoint = "$host/api/user/tasks"
            try {
                val json = JSONObject().apply {
                    put("title", title)
                    if (!contactName.isNullOrBlank()) put("contactName", contactName)
                    if (!contactPhone.isNullOrBlank()) put("contactPhone", contactPhone)
                    if (!dueDate.isNullOrBlank()) put("dueDate", dueDate)
                    put("priority", priority)
                    put("badgeText", badgeText)
                    if (cleanPhone.isNotBlank()) put("phoneNumber", cleanPhone)
                    if (!projectId.isNullOrBlank()) put("projectId", projectId)
                }
                val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
                val reqBuilder = Request.Builder()
                    .url(endpoint)
                    .post(body)
                if (userEmail.isNotBlank()) reqBuilder.addHeader("x-sheetbot-user-email", userEmail)
                if (cleanPhone.isNotBlank()) reqBuilder.addHeader("x-user-phone", cleanPhone)
                if (!projectId.isNullOrBlank()) reqBuilder.addHeader("x-fts-project-id", projectId)

                val response = client.newCall(reqBuilder.build()).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    return@withContext true
                }
            } catch (_: Exception) {}
        }
        false
    }

    data class TaskBriefingResult(
        val success: Boolean,
        val pendingCount: Int = 0,
        val staleCount: Int = 0,
        val briefingText: String = "",
        val top3Titles: List<String> = emptyList(),
        val aiGenerated: Boolean = false
    )

    /**
     * 🚫 특정 할 일을 "할일 아님"으로 AI 학습 및 제외 (POST /api/user/tasks/feedback)
     */
    suspend fun sendTaskNotATaskFeedback(
        userEmail: String,
        taskId: Long,
        title: String
    ): Boolean = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val json = JSONObject().apply {
            if (taskId > 0) put("taskId", taskId)
            put("title", title)
            put("feedbackType", "NOT_A_TASK")
        }
        val body = json.toString().toRequestBody(JSON_MEDIA_TYPE)
        for (host in hosts) {
            try {
                val reqBuilder = Request.Builder()
                    .url("$host/api/user/tasks/feedback")
                    .post(body)
                if (userEmail.isNotBlank()) reqBuilder.addHeader("x-sheetbot-user-email", userEmail)
                client.newCall(reqBuilder.build()).execute().use { res ->
                    val resStr = res.body?.string() ?: ""
                    val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                    if (res.isSuccessful && resJson.optBoolean("success", false)) {
                        return@withContext true
                    }
                }
            } catch (_: Exception) {}
        }
        false
    }

    /**
     * 🎯 관계 인텔리전스 연동 AI 모닝 브리핑 & 오늘의 핵심 Top 3 조회 (GET /api/user/tasks/briefing)
     */
    suspend fun fetchTaskBriefing(userEmail: String): TaskBriefingResult = withContext(Dispatchers.IO) {
        if (userEmail.isBlank()) return@withContext TaskBriefingResult(success = false)
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        for (host in hosts) {
            try {
                val req = Request.Builder()
                    .url("$host/api/user/tasks/briefing")
                    .get()
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()
                client.newCall(req).execute().use { res ->
                    val resStr = res.body?.string() ?: ""
                    val json = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                    if (res.isSuccessful && json.optBoolean("success", false)) {
                        val top3Arr = json.optJSONArray("top3")
                        val titles = mutableListOf<String>()
                        if (top3Arr != null) {
                            for (i in 0 until top3Arr.length()) {
                                val obj = top3Arr.optJSONObject(i)
                                val t = obj?.optString("title", "")?.trim().orEmpty()
                                if (t.isNotBlank()) titles.add(t)
                            }
                        }
                        return@withContext TaskBriefingResult(
                            success = true,
                            pendingCount = json.optInt("pendingCount", 0),
                            staleCount = json.optInt("staleCount", 0),
                            briefingText = json.optString("briefingText", "").trim(),
                            top3Titles = titles,
                            aiGenerated = json.optBoolean("aiGenerated", false)
                        )
                    }
                }
            } catch (_: Exception) {}
        }
        TaskBriefingResult(success = false)
    }

    /**
     * 🤖 할 일(과업) 맥락에 맞춘 AI 추천 답장 문구 3종 생성 (POST /api/user/tasks/suggest-reply)
     */
    suspend fun suggestTaskReplies(
        userEmail: String,
        title: String,
        description: String? = null,
        contactName: String? = null,
        sourceType: String = "SMS",
        phoneNumber: String? = null
    ): List<String> = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val cleanPhone = phoneNumber?.replace("[^0-9]".toRegex(), "").orEmpty()
        val payload = JSONObject().apply {
            put("title", title)
            if (!description.isNullOrBlank()) put("description", description)
            if (!contactName.isNullOrBlank()) put("contactName", contactName)
            put("sourceType", sourceType)
            if (cleanPhone.isNotBlank()) put("phoneNumber", cleanPhone)
        }
        val body = payload.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/tasks/suggest-reply"
            try {
                val reqBuilder = Request.Builder()
                    .url(endpoint)
                    .post(body)
                if (userEmail.isNotBlank()) reqBuilder.addHeader("x-sheetbot-user-email", userEmail)
                if (cleanPhone.isNotBlank()) reqBuilder.addHeader("x-user-phone", cleanPhone)

                client.newCall(reqBuilder.build()).execute().use { res ->
                    val resStr = res.body?.string() ?: ""
                    val json = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                    if (res.isSuccessful && json.optBoolean("success", false)) {
                        val arr = json.optJSONArray("suggestions")
                        if (arr != null && arr.length() > 0) {
                            val list = mutableListOf<String>()
                            for (i in 0 until arr.length()) {
                                val s = arr.optString(i, "").trim()
                                if (s.length >= 8 && !s.contains("suggestions\"") && !s.startsWith("{") && !s.startsWith("[")) {
                                    list.add(s)
                                }
                            }
                            if (list.isNotEmpty()) return@withContext list
                        }
                    }
                }
            } catch (_: Exception) {}
        }

        // 시트봇 서버 실패 시 파투 서버(/api/inbox/tasks/suggest-reply) 폴백
        for (ftsHost in listOf(FileToSheetClient.FTS_OFFICIAL_DOMAIN, FileToSheetClient.FTS_TUNNEL_BASE)) {
            try {
                val reqBuilder = Request.Builder()
                    .url("$ftsHost/api/inbox/tasks/suggest-reply")
                    .post(body)
                if (cleanPhone.isNotBlank()) reqBuilder.addHeader("x-user-phone", cleanPhone)
                client.newCall(reqBuilder.build()).execute().use { res ->
                    val resStr = res.body?.string() ?: ""
                    val json = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                    if (res.isSuccessful && json.optBoolean("success", false)) {
                        val arr = json.optJSONArray("suggestions")
                        if (arr != null && arr.length() > 0) {
                            val list = mutableListOf<String>()
                            for (i in 0 until arr.length()) {
                                val s = arr.optString(i, "").trim()
                                if (s.length >= 8 && !s.contains("suggestions\"") && !s.startsWith("{") && !s.startsWith("[")) {
                                    list.add(s)
                                }
                            }
                            if (list.isNotEmpty()) return@withContext list
                        }
                    }
                }
            } catch (_: Exception) {}
        }

        // 최종 로컬 지능형 생성 폴백 (네트워크 단절 시에도 즉시 과업 맞춤형 문구 생성)
        buildSmartLocalSuggestions(title, contactName, sourceType)
    }

    fun buildSmartLocalSuggestions(
        title: String,
        contactName: String?,
        sourceType: String
    ): List<String> {
        val cleanName = contactName
            ?.substringBefore("(")
            ?.replace(Regex("^(고객|상대방)\\s*:\\s*"), "")
            ?.trim()
            ?.takeIf { it.isNotBlank() && it != "미등록 연락처" && it != "미지정 연락처" }
        val namePrefix = if (cleanName != null) "${cleanName}님, " else ""

        // 제목에서 [고객명 (번호)] 및 "본인:", "상대방:" 접두어 제거 후 핵심 키워드 추출
        val strippedTitle = title
            .replace(Regex("^\\[[^\\]]+\\]\\s*"), "")
            .replace(Regex("^(본인|상대방)\\s*:\\s*"), "")
            .replace(Regex("^(상대방으로부터|상대방에게)\\s*"), "")
            .trim()

        return when {
            strippedTitle.contains("API") || strippedTitle.contains("키") -> listOf(
                "안녕하세요 ${namePrefix}말씀하신 API 키 전달해 주시면 확인 후 시스템에 바로 적용하겠습니다.",
                "${namePrefix}API 키 확인 및 적용 완료되는 대로 다시 안내드리겠습니다.",
                "API 키 보내주시면 확인 후 즉시 반영하겠습니다. 감사합니다."
            )
            strippedTitle.contains("견적") || strippedTitle.contains("발주") || strippedTitle.contains("주문") -> listOf(
                "안녕하세요 ${namePrefix}요청하신 주문/견적 내역 확인하여 빠르게 처리해 드리겠습니다.",
                "${namePrefix}말씀해주신 품목 확인 중입니다. 준비되는 대로 바로 안내드리겠습니다.",
                "요청하신 건 접수 완료되었습니다. 확인 후 곧 연락드리겠습니다."
            )
            strippedTitle.contains("결제") || strippedTitle.contains("입금") || strippedTitle.contains("계산서") || strippedTitle.contains("충전") -> listOf(
                "안녕하세요 ${namePrefix}결제/정산 관련 내용 확인 후 안내드리겠습니다.",
                "${namePrefix}말씀하신 결제 건 확인 중입니다. 처리 완료 후 말씀드리겠습니다.",
                "네, 결제 관련 사항 확인 후 바로 연락드리겠습니다."
            )
            strippedTitle.contains("출발") || strippedTitle.contains("도착") || strippedTitle.contains("방문") || strippedTitle.contains("미팅") -> listOf(
                "안녕하세요 ${namePrefix}말씀해주신 시간에 맞춰 미리 준비하고 있겠습니다. 조심히 오세요!",
                "${namePrefix}도착하실 때쯤 연락 주시면 바로 안내해 드리겠습니다.",
                "네, 확인했습니다. 뵙고 자세히 말씀 나누겠습니다!"
            )
            sourceType == "MISSED_CALL" -> listOf(
                "안녕하세요 ${namePrefix}전화를 받지 못해 죄송합니다. 확인 후 곧 연락드리겠습니다.",
                "${namePrefix}현재 통화가 어려워 문자 먼저 드립니다. 용건 남겨주시면 확인 후 전화드리겠습니다.",
                "잠시 후 바로 전화드리겠습니다. 감사합니다."
            )
            sourceType == "CALL_RECORDING" -> listOf(
                "안녕하세요 ${namePrefix}방금 통화 감사드립니다. 말씀 나눈 내용 확인하여 진행 후 연락드리겠습니다.",
                "${namePrefix}통화 중 말씀해주신 사항 꼼꼼히 챙겨서 회신드리겠습니다.",
                "말씀해주신 내용 확인 후 빠르게 처리해 드리겠습니다. 감사합니다."
            )
            else -> listOf(
                "안녕하세요 ${namePrefix}말씀해주신 내용 확인했습니다. 빠르게 처리 후 안내드리겠습니다.",
                "${namePrefix}요청하신 사항 확인 중입니다. 정리되는 대로 곧 회신드리겠습니다.",
                "네, 확인 감사합니다. 곧 다시 연락드리겠습니다."
            )
        }
    }

    /**
     * 🎙️ 내 목소리(화자 성문 프로필) 등록 여부 조회 (GET /api/user/voice-profile)
     */
    suspend fun fetchVoiceProfile(userEmail: String): VoiceProfileResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "성문 프로필 조회 실패"

        for (host in hosts) {
            val endpoint = "$host/api/user/voice-profile"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .get()
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val isEnrolled = resJson.optBoolean("isEnrolled", false)
                    val status = resJson.optString("status", if (isEnrolled) "COMPLETED" else "IDLE")
                    val speakerObj = resJson.optJSONObject("speaker")
                    val speakerName = speakerObj?.optString("name", "본인") ?: if (isEnrolled) "본인" else null
                    val jobErr = resJson.optString("error", "").takeIf { it.isNotBlank() && it != "null" }
                        ?: resJson.optJSONObject("jobState")?.optString("error", "")?.takeIf { it.isNotBlank() && it != "null" }
                    return@withContext VoiceProfileResult(
                        success = true,
                        isEnrolled = isEnrolled,
                        status = status,
                        speakerName = speakerName,
                        error = jobErr
                    )
                } else {
                    lastError = resJson.optString("error", "HTTP ${response.code}")
                }
            } catch (e: Exception) {
                lastError = e.localizedMessage ?: "네트워크 오류"
            }
        }
        VoiceProfileResult(success = false, error = lastError)
    }

    /**
     * 🎙️ 5초 내 목소리 녹음 샘플 성문 영구 등록 (POST /api/user/voice-profile)
     */
    suspend fun enrollVoiceProfile(
        userEmail: String,
        audioBase64: String,
        fileName: String = "voice_sample.m4a"
    ): VoiceProfileEnrollResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "성문 등록 실패"

        val bodyJson = JSONObject().apply {
            put("userEmail", userEmail)
            put("audioBase64", audioBase64)
            put("fileName", fileName)
            put("displayName", "본인")
        }
        val mediaType = "application/json; charset=utf-8".toMediaType()
        val requestBody = bodyJson.toString().toRequestBody(mediaType)

        for (host in hosts) {
            val endpoint = "$host/api/user/voice-profile"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .post(requestBody)
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()

                val response = longTimeoutClient.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val status = resJson.optString("status", "COMPLETED")
                    return@withContext VoiceProfileEnrollResult(
                        success = true,
                        status = status,
                        message = resJson.optString("message", "음성 샘플이 안전하게 접수되었습니다.")
                    )
                } else {
                    lastError = resJson.optString("error", "HTTP ${response.code}")
                }
            } catch (e: Exception) {
                lastError = e.localizedMessage ?: "네트워크 오류"
            }
        }
        VoiceProfileEnrollResult(success = false, error = lastError)
    }

    /**
     * 🎙️ 등록된 성문 프로필 삭제 (DELETE /api/user/voice-profile)
     */
    suspend fun deleteVoiceProfile(userEmail: String): Boolean = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        for (host in hosts) {
            val endpoint = "$host/api/user/voice-profile"
            try {
                val request = Request.Builder()
                    .url(endpoint)
                    .delete()
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }
                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    return@withContext true
                }
            } catch (_: Exception) {}
        }
        false
    }

    /**
     * 🛍️ 카드 마켓플레이스 카탈로그 조회 (v2.2.0)
     * - 전체 공개 카드 및 내 계정 전용(Private) 카드 목록 반환
     */
    suspend fun fetchCardCatalog(userEmail: String): MarketplaceCatalogResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "카탈로그 조회 실패"

        for (host in hosts) {
            try {
                val encodedEmail = java.net.URLEncoder.encode(userEmail, "UTF-8")
                val endpoint = "$host/api/user/cards/catalog?email=$encodedEmail"
                val request = Request.Builder()
                    .url(endpoint)
                    .get()
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val cardsArray = resJson.optJSONArray("cards") ?: org.json.JSONArray()
                    val cardsList = mutableListOf<MarketplaceCardItemDto>()
                    for (i in 0 until cardsArray.length()) {
                        val c = cardsArray.optJSONObject(i) ?: continue
                        val manifestStr = c.optJSONObject("manifest")?.toString()
                            ?: c.optString("manifestJson").takeIf { it.isNotBlank() }
                            ?: c.optString("manifest_json").takeIf { it.isNotBlank() }
                        cardsList.add(
                            MarketplaceCardItemDto(
                                key = c.optString("key"),
                                title = c.optString("title"),
                                icon = c.optString("icon"),
                                category = c.optString("category", "all"),
                                categoryName = c.optString("categoryName", "일반"),
                                description = c.optString("description"),
                                badge = c.optString("badge").takeIf { it.isNotBlank() },
                                author = c.optString("author", "시트봇 공식"),
                                isExclusive = c.optBoolean("isExclusive", false),
                                isInstalledByDefault = c.optBoolean("isInstalledByDefault", false),
                                version = c.optString("version", "1.0.0"),
                                manifestJson = manifestStr
                            )
                        )
                    }
                    return@withContext MarketplaceCatalogResult(
                        success = true,
                        totalCount = resJson.optInt("totalCount", cardsList.size),
                        cards = cardsList
                    )
                } else {
                    lastError = resJson.optString("error", "서버 응답 오류 (HTTP ${response.code})")
                }
            } catch (e: Exception) {
                lastError = e.message ?: "네트워크 오류"
                Log.w(TAG, "[카탈로그 조회 예외] host: $host, error: $lastError")
            }
        }
        MarketplaceCatalogResult(success = false, error = lastError)
    }

    /**
     * 💡 맞춤 기능 제작 의뢰 및 신규 카드 출시 알림 예약 서버 DB 전송 (2중 안전망)
     */
    suspend fun submitFeatureRequest(
        requestType: String = "FEATURE_CUSTOM",
        cardKey: String? = null,
        title: String,
        description: String,
        contact: String,
        userEmail: String
    ): FeatureRequestResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "요청 접수 실패"

        val bodyJson = JSONObject().apply {
            put("requestType", requestType)
            put("cardKey", cardKey ?: "")
            put("title", title)
            put("description", description)
            put("contact", contact)
            put("userEmail", userEmail)
        }
        val requestBody = bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            try {
                val endpoint = "$host/api/user/cards/request"
                val request = Request.Builder()
                    .url(endpoint)
                    .post(requestBody)
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    return@withContext FeatureRequestResult(
                        success = true,
                        message = resJson.optString("message", "요청이 성공적으로 접수되었습니다.")
                    )
                } else {
                    lastError = resJson.optString("error", "서버 응답 오류 (HTTP ${response.code})")
                }
            } catch (e: Exception) {
                lastError = e.message ?: "네트워크 연결 오류"
            }
        }
        FeatureRequestResult(success = false, error = lastError)
    }

    /**
     * 🛠️ 사용자 맞춤형 동적 카드 생성·등록 API (AI 자연어 설계 또는 안티그라비티 JSON 직접 등록)
     */
    suspend fun createCustomCard(
        userEmail: String,
        prompt: String? = null,
        title: String? = null,
        icon: String? = null,
        description: String? = null,
        manifestJson: String? = null
    ): CustomCardCreateResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "맞춤 카드 생성 실패"

        val bodyJson = JSONObject().apply {
            put("userEmail", userEmail)
            if (!prompt.isNullOrBlank()) put("prompt", prompt)
            if (!title.isNullOrBlank()) put("title", title)
            if (!icon.isNullOrBlank()) put("icon", icon)
            if (!description.isNullOrBlank()) put("description", description)
            if (!manifestJson.isNullOrBlank()) put("manifestJson", manifestJson)
        }
        val requestBody = bodyJson.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            try {
                val endpoint = "$host/api/user/cards/custom"
                val request = Request.Builder()
                    .url(endpoint)
                    .post(requestBody)
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    val c = resJson.optJSONObject("card")
                    val createdDto = if (c != null) {
                        val mStr = c.optJSONObject("manifest")?.toString()
                            ?: c.optString("manifestJson").takeIf { it.isNotBlank() }
                        MarketplaceCardItemDto(
                            key = c.optString("key"),
                            title = c.optString("title"),
                            icon = c.optString("icon", "⚡"),
                            category = c.optString("category", "exclusive"),
                            categoryName = c.optString("categoryName", "나만의 맞춤 카드"),
                            description = c.optString("description"),
                            badge = c.optString("badge", "맞춤"),
                            author = c.optString("author", "맞춤 제작"),
                            isExclusive = c.optBoolean("isExclusive", true),
                            isInstalledByDefault = false,
                            version = c.optString("version", "1.0.0"),
                            manifestJson = mStr
                        )
                    } else null

                    return@withContext CustomCardCreateResult(
                        success = true,
                        message = resJson.optString("message", "나만의 카드가 생성되었습니다."),
                        card = createdDto
                    )
                } else {
                    lastError = resJson.optString("error", "서버 응답 오류 (HTTP ${response.code})")
                }
            } catch (e: Exception) {
                lastError = e.message ?: "네트워크 연결 오류"
            }
        }
        CustomCardCreateResult(success = false, error = lastError)
    }

    /**
     * 🚀 동적 카드(Server-Driven Dynamic Card) 실행 API (파일 첨부 + 텍스트 필드 + AI 판독 + 시트 기록)
     */
    suspend fun executeDynamicCard(
        userEmail: String,
        cardKey: String,
        cardTitle: String,
        manifestJson: String?,
        fields: Map<String, String>,
        attachedFile: java.io.File? = null
    ): DynamicCardExecuteResult = withContext(Dispatchers.IO) {
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        var lastError = "동적 카드 실행 실패"

        val fieldsJsonObj = JSONObject()
        fields.forEach { (k, v) -> fieldsJsonObj.put(k, v) }

        for (host in hosts) {
            try {
                val endpoint = "$host/api/cards/dynamic/execute"
                val multipartBuilder = MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart("userEmail", userEmail)
                    .addFormDataPart("cardKey", cardKey)
                    .addFormDataPart("cardTitle", cardTitle)
                    .addFormDataPart("fieldsJson", fieldsJsonObj.toString())

                if (!manifestJson.isNullOrBlank()) {
                    multipartBuilder.addFormDataPart("manifestJson", manifestJson)
                }

                if (attachedFile != null && attachedFile.exists()) {
                    val mime = if (attachedFile.name.endsWith(".png", true)) "image/png" else "image/jpeg"
                    multipartBuilder.addFormDataPart(
                        "file",
                        attachedFile.name,
                        attachedFile.asRequestBody(mime.toMediaTypeOrNull())
                    )
                    multipartBuilder.addFormDataPart("fileName", attachedFile.name)
                }

                val request = Request.Builder()
                    .url(endpoint)
                    .post(multipartBuilder.build())
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()

                val response = client.newCall(request).execute()
                val resStr = response.body?.string() ?: ""
                val resJson = try { JSONObject(resStr) } catch (_: Exception) { JSONObject() }

                if (response.isSuccessful && resJson.optBoolean("success", false)) {
                    return@withContext DynamicCardExecuteResult(
                        success = true,
                        summary = resJson.optString("summary", "성공적으로 처리되었습니다."),
                        message = resJson.optString("message", "시트에 기록되었습니다."),
                        spreadsheetUrl = resJson.optString("spreadsheetUrl").takeIf { it.isNotBlank() },
                        driveFileUrl = resJson.optString("driveFileUrl").takeIf { it.isNotBlank() }
                    )
                } else {
                    lastError = resJson.optString("error", "서버 오류 (HTTP ${response.code})")
                }
            } catch (e: Exception) {
                lastError = e.message ?: "네트워크 오류"
            }
        }
        DynamicCardExecuteResult(success = false, error = lastError)
    }

    /**
     * 🔐 SaaS 휴대폰 인증번호(OTP) 발송 이력을 사용자의 구글 스프레드시트([SheetBot] SaaS 인증발송 대장)에 자동 기록
     */
    suspend fun logSaasOtpToGoogleSheet(
        userEmail: String,
        brandName: String,
        recipientPhone: String,
        purpose: String,
        maskedCode: String,
        status: String,
        elapsedMs: Long = 0L,
        verifiedStatus: String = "⏳ 미인증 (대기중)"
    ): Boolean = withContext(Dispatchers.IO) {
        if (userEmail.isBlank() || userEmail.endsWith("@filetosheet.cloud")) return@withContext false
        val hosts = listOf(PRIMARY_HOST, SECONDARY_HOST, FALLBACK_HOST)
        val payload = JSONObject().apply {
            put("userEmail", userEmail)
            put("brandName", brandName)
            put("recipientPhone", recipientPhone)
            put("purpose", purpose)
            put("maskedCode", maskedCode)
            put("status", status)
            put("elapsedMs", elapsedMs)
            put("verifiedStatus", verifiedStatus)
            put("deviceModel", "${Build.MANUFACTURER} ${Build.MODEL}")
        }
        val body = payload.toString().toRequestBody(JSON_MEDIA_TYPE)

        for (host in hosts) {
            val endpoint = "$host/api/user/saas-otp/log"
            try {
                val req = Request.Builder()
                    .url(endpoint)
                    .post(body)
                    .addHeader("x-sheetbot-user-email", userEmail)
                    .build()
                client.newCall(req).execute().use { res ->
                    if (res.isSuccessful) return@withContext true
                }
            } catch (_: Exception) {}
        }
        false
    }
}

data class FeatureRequestResult(
    val success: Boolean,
    val message: String = "",
    val error: String? = null
)

data class TaskItemDto(
    val id: Long,
    val title: String,
    val description: String? = null,
    val contactName: String? = null,
    val contactPhone: String? = null,
    val dueDate: String? = null,
    val priority: String = "NORMAL ⚪",
    val status: String = "PENDING",
    val badgeText: String? = null,
    val sourceType: String = "SMS",
    val createdAt: String = "",
    val deepLink: String? = null
)

data class TaskListResult(
    val success: Boolean,
    val tasks: List<TaskItemDto> = emptyList(),
    val totalCount: Int = 0,
    val pendingCount: Int = 0,
    val doneCount: Int = 0,
    val spreadsheetUrl: String? = null,
    val error: String? = null
)

data class VoiceProfileResult(
    val success: Boolean,
    val isEnrolled: Boolean = false,
    val status: String? = null,
    val speakerName: String? = null,
    val error: String? = null
)

data class VoiceProfileEnrollResult(
    val success: Boolean,
    val status: String? = null,
    val message: String? = null,
    val error: String? = null
)

data class CallSummaryResult(
    val success: Boolean,
    val found: Boolean = false,
    val phone: String = "",
    val cleanPhone: String = "",
    val name: String = "",
    val company: String = "",
    val position: String = "",
    val memo: String = "",
    val lastCallTime: String = "",
    val lastCallSummary: String = "",
    val actionItems: String = "",
    val pendingTasks: List<TaskItemDto> = emptyList(),
    val lastMissedCallTime: String = "",
    val relationshipLabels: List<String> = emptyList(),
    val riskGrade: String = "",
    val riskScore: Int = -1,
    val trustScore: Int = -1,
    val favorability: Int = 0,
    val pendingVerificationCount: Int = 0,
    val tacticalTip: String = "",
    val tacticalHeadline: String = "",
    val rawJson: String? = null,
    val error: String? = null
)

data class ContactSyncResult(
    val success: Boolean,
    val totalCount: Int = 0,
    val insertedCount: Int = 0,
    val updatedCount: Int = 0,
    val spreadsheetUrl: String = "",
    val message: String = "",
    val error: String? = null
)


data class UploadQuoteImageResult(
    val success: Boolean,
    val imageUrl: String? = null,
    val businessName: String? = null,
    val message: String? = null,
    val error: String? = null
)

data class BusinessProfileResult(
    val success: Boolean,
    val businessName: String = "",
    val phone: String = "",
    val imageUrl: String = "",
    val error: String? = null
)


data class PairResult(
    val success: Boolean,
    val userEmail: String? = null,
    val deviceToken: String? = null,
    val visitorSessionId: String? = null,
    val requiresWorkspaceOAuth: Boolean = false,
    val oauthStartUrl: String? = null,
    val webhookUrl: String? = null,
    val fallbackWebhookUrl: String? = null,
    val heartbeatUrl: String? = null,
    val fallbackHeartbeatUrl: String? = null,
    val message: String? = null,
    val referralMessage: String? = null,
    val error: String? = null
)


data class WebhookResult(
    val statusCode: Int,
    val success: Boolean,
    val message: String,
    val replySmsPhone: String? = null,
    val replySmsText: String? = null,
    val ttsText: String? = null,
    val depositorName: String? = null,
    val amountKrw: Long = 0L
)

data class SmsSyncResult(
    val success: Boolean,
    val replySmsPhone: String? = null,
    val replySmsText: String? = null,
    val depositorName: String? = null,
    val amountKrw: Long = 0L,
    val ttsText: String? = null
)

data class VersionInfo(
    val latestVersionCode: Int,
    val latestVersionName: String,
    val apkUrl: String,
    val fallbackApkUrl: String,
    val releaseNotes: String
)

data class PendingReceipt(
    val id: Long,
    val logId: String? = null,
    val recipientPhone: String,
    val depositorName: String,
    val amountKrw: Int,
    val tokensToCredit: Int,
    val message: String
)

data class PingResult(
    val isOnline: Boolean,
    val latencyMs: Long = 0,
    val connectedHost: String = "",
    val error: String? = null
)

data class UploadRecordingResult(
    val success: Boolean,
    val fileId: String? = null,
    val fileName: String? = null,
    val webViewLink: String? = null,
    val spreadsheetUrl: String? = null,
    val error: String? = null
)

data class UploadGenericFileResult(
    val success: Boolean,
    val fileId: String? = null,
    val fileName: String? = null,
    val folderName: String? = null,
    val webViewLink: String? = null,
    val spreadsheetUrl: String? = null,
    val message: String? = null,
    val error: String? = null,
    val ocrType: String? = null,
    val ocrData: JSONObject? = null,
    val jobId: String? = null,
    val status: String? = null
)

data class BookmarkResult(
    val success: Boolean,
    val category: String = "🌐 웹사이트",
    val title: String? = null,
    val url: String? = null,
    val siteName: String? = null,
    val aiSummary: String? = null,
    val spreadsheetUrl: String? = null,
    val message: String? = null,
    val error: String? = null
)


data class WalletBalanceResult(
    val success: Boolean,
    val userEmail: String = "",
    val balanceTokens: Long = 0L,
    val tier: String = "FREE",
    val error: String? = null
)

data class DepositSessionResult(
    val success: Boolean,
    val requestId: String = "",
    val depositCode: String = "",
    val depositorName: String = "",
    val amountKrw: Int = 0,
    val originalAmountKrw: Int = 0,
    val discountKrw: Int = 0,
    val tokensToCredit: Int = 0,
    val bankName: String = "카카오뱅크",
    val accountNumber: String = "",
    val accountHolder: String = "",
    val tossUrl: String = "",
    val qrImageUrl: String = "",
    val expiresAt: String = "",
    val error: String? = null
)

data class FtsSearchMatchedRow(
    val projectId: String,
    val projectName: String,
    val sheetName: String,
    val rowNumber: Int,
    val rawRowIndex: Int,
    val serialNumber: String = "",
    val approvalStatus: String = "PENDING",
    val primaryTitle: String,
    val primarySubtitle: String = "",
    val timestampText: String = "",
    val amountText: String = "",
    val phoneNumber: String = "",
    val audioFileName: String = "",
    val matchedFields: List<Pair<String, String>> = emptyList(),
    val rowJson: JSONObject = JSONObject(),
    val headers: List<String> = emptyList()
)

data class DriveFileItem(
    val id: String,
    val name: String,
    val mimeType: String,
    val size: Long = 0L,
    val sizeFormatted: String = "",
    val modifiedTime: String = "",
    val webViewLink: String = "",
    val webContentLink: String = "",
    val thumbnailLink: String? = null,
    val iconType: String = "file",
    val summary: String? = null
)

data class EmailDispatchInfo(
    val recipientEmail: String,
    val fileId: String = "",
    val fileName: String = "파일",
    val mimeType: String = "application/octet-stream",
    val fileSizeFormatted: String = "",
    val subject: String = "",
    val body: String = "",
    val webViewLink: String = "",
    val webContentLink: String = ""
)

data class DirectEmailSendResult(
    val success: Boolean,
    val message: String? = null,
    val requireLocalApp: Boolean = false,
    val error: String? = null
)

data class KakaoDispatchInfo(
    val chatRoomName: String,
    val recipientName: String = "",
    val lastInboundMessage: String = "",
    val lastInboundTime: String = "",
    val suggestedReply: String = "",
    val safetyWarnings: List<String> = emptyList(),
    val pcAgentOnline: Boolean = false,
    val pcKakaoReady: Boolean = false,
    val pcName: String = "",
    val pairingCode: String = "",
    val pcBridgeGuideUrl: String = "",
    val attachedFileName: String = "",
    val attachedFilePath: String = "",
    val attachedFileUrl: String = "",
    val attachedFileRelDir: String = "",
    val attachedFileReason: String = ""
)

data class KakaoSendResult(
    val success: Boolean,
    val message: String? = null,
    val suggestedReply: String? = null,
    val safetyWarnings: List<String> = emptyList(),
    val requireMobileFallback: Boolean = false,
    val draftProtected: Boolean = false,
    val pcAgentOnline: Boolean = false,
    val pcName: String? = null,
    val guideUrl: String? = null,
    val pairingCode: String? = null,
    val error: String? = null
)

data class AiCommandResult(
    val success: Boolean,
    val command: String? = null,
    val actionType: String = "GENERAL_ASSIST",
    val explanation: String? = null,
    val spokenResult: String? = null,
    val canPromote: Boolean = false,
    val suggestedFunctionTitle: String? = null,
    val spreadsheetId: String? = null,
    val matchedProjectsCount: Int = 0,
    val matchedSheetsCount: Int = 0,
    val totalMatchedCount: Int = 0,
    val queryKeywords: List<String> = emptyList(),
    val matchedRows: List<FtsSearchMatchedRow> = emptyList(),
    val driveFiles: List<DriveFileItem> = emptyList(),
    val primaryDriveFile: DriveFileItem? = null,
    val emailDispatch: EmailDispatchInfo? = null,
    val kakaoDispatch: KakaoDispatchInfo? = null,
    val details: JSONObject? = null,
    val error: String? = null
)

data class CommandPromoteResult(
    val success: Boolean,
    val functionName: String? = null,
    val functionTitle: String? = null,
    val message: String? = null,
    val spokenResult: String? = null,
    val error: String? = null
)

data class CommandSuggestionItem(
    val id: String,
    val type: String,
    val label: String,
    val command: String,
    val description: String = "",
    val functionName: String? = null,
    val projectName: String? = null
)

data class CommandCapabilitiesResult(
    val success: Boolean,
    val suggestions: List<CommandSuggestionItem> = emptyList(),
    val totalProjects: Int = 0,
    val error: String? = null
)

data class ReferralInfoResult(
    val success: Boolean,
    val userEmail: String = "",
    val myCode: String = "",
    val inviteUrl: String = "",
    val apkInviteUrl: String = "",
    val shareText: String = "",
    val inviteCount: Int = 0,
    val earnedTokens: Int = 0,
    val hasClaimedReward: Boolean = false,
    val error: String? = null
)

data class ReferralClaimResult(
    val success: Boolean,
    val message: String = "",
    val rewardTokens: Int = 10000,
    val inviterEmail: String = "",
    val error: String? = null
)

data class AddTabResult(
    val success: Boolean,
    val spreadsheetId: String? = null,
    val spreadsheetUrl: String? = null,
    val sheetTitle: String? = null,
    val tabName: String? = null,
    val isNewTab: Boolean = false,
    val message: String? = null,
    val error: String? = null
)

data class ProvisionSheetResult(
    val success: Boolean,
    val isNew: Boolean = false,
    val spreadsheetId: String? = null,
    val spreadsheetUrl: String? = null,
    val folderId: String? = null,
    val folderUrl: String? = null,
    val folderName: String? = null,
    val title: String? = null,
    val message: String? = null,
    val error: String? = null,
    val errorCode: String? = null,
    val oauthUrl: String? = null
)

data class WebsiteCheckResult(
    val isOnline: Boolean,
    val statusCode: Int,
    val responseTimeMs: Long,
    val errorMessage: String? = null,
    val checkedUrl: String = ""
)

data class KakaoImportResult(
    val success: Boolean,
    val chatRoomName: String? = null,
    val totalCount: Int = 0,
    val insertedCount: Int = 0,
    val startDate: String? = null,
    val endDate: String? = null,
    val sheetUrl: String? = null,
    val message: String? = null,
    val error: String? = null,
    val ftsSuccess: Boolean? = null,
    val googleSuccess: Boolean? = null,
    val googleError: String? = null
)

data class LawAdvisoryResult(
    val success: Boolean,
    val advisoryId: String = "",
    val executiveSummary: String = "",
    val lawTitle: String = "",
    val lawLink: String = "",
    val caseNumber: String = "",
    val rulingSummary: String = "",
    val reportUrl: String = "",
    val sheetUrl: String = "",
    val fileDriveUrl: String = "",
    val documentSummary: String = "",
    val error: String? = null
)

data class BlogPostResult(
    val success: Boolean,
    val blogId: String = "",
    val title: String = "",
    val summary: String = "",
    val charCount: Int = 0,
    val imageCount: Int = 0,
    val reportUrl: String = "",
    val sheetUrl: String = "",
    val naverPostUrl: String = "",
    val naverBlogId: String = "",
    val naverBlogUrl: String = "",
    val naverWriteUrl: String = "",
    val driveFolderUrl: String = "",
    val tags: List<String> = emptyList(),
    val error: String? = null
)

data class InstagramPostResult(
    val success: Boolean,
    val instagramId: String = "",
    val hook: String = "",
    val caption: String = "",
    val hashtags: String = "",
    val summary: String = "",
    val imageCount: Int = 0,
    val reportUrl: String = "",
    val sheetUrl: String = "",
    val instagramPostUrl: String = "",
    val instagramHandle: String = "",
    val instagramAccountUrl: String = "",
    val driveFolderUrl: String = "",
    val error: String? = null
)

data class AiModelShortsResult(
    val success: Boolean,
    val videoUrl: String = "",
    val thumbnailUrl: String = "",
    val script: String = "",
    val topic: String = "",
    val sheetUrl: String = "",
    val driveFolderUrl: String = "",
    val durationSeconds: Int = 8,
    val error: String? = null
)

data class MobileSiteResult(
    val success: Boolean,
    val siteId: String = "",
    val title: String = "",
    val slogan: String = "",
    val description: String = "",
    val category: String = "",
    val siteUrl: String = "",
    val sheetUrl: String = "",
    val notice: String = "",
    val bannerCount: Int = 0,
    val driveFolderUrl: String = "",
    val error: String? = null
)

data class MarketplaceCardItemDto(
    val key: String,
    val title: String,
    val icon: String,
    val category: String = "all",
    val categoryName: String = "일반",
    val description: String = "",
    val badge: String? = null,
    val author: String = "시트봇 공식",
    val isExclusive: Boolean = false,
    val isInstalledByDefault: Boolean = false,
    val version: String = "1.0.0",
    val manifestJson: String? = null
)

data class MarketplaceCatalogResult(
    val success: Boolean,
    val totalCount: Int = 0,
    val cards: List<MarketplaceCardItemDto> = emptyList(),
    val error: String? = null
)

data class CustomCardCreateResult(
    val success: Boolean,
    val message: String = "",
    val card: MarketplaceCardItemDto? = null,
    val error: String? = null
)

data class DynamicCardExecuteResult(
    val success: Boolean,
    val summary: String = "",
    val message: String = "",
    val spreadsheetUrl: String? = null,
    val driveFileUrl: String? = null,
    val error: String? = null
)


