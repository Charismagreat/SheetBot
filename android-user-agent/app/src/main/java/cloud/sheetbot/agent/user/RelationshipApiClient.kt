package cloud.sheetbot.agent.user

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

data class RelProfile(
    val id: String,
    val contactKey: String,
    val contactName: String,
    val contactPhone: String,
    val lockedLabels: List<String>,
    val autoLabels: List<String>,
    val closeness: Int,
    val favorability: Int,
    val interest: Int,
    val trustScore: Int,
    val riskScore: Int,
    val authenticity: Int = 75,
    val riskGrade: String,
    val trend: String = "유지",
    val signalCount: Int,
    val evidenceSummary: String,
    val updatedAt: String = ""
)

data class RelSignal(
    val sourceType: String,
    val sourceRef: String,
    val occurredAt: String,
    val evidenceText: String
)

data class RelTacticalCoach(
    val headline: String,
    val recommendedTone: String,
    val cautionTip: String
)

data class RelVerification(
    val uuid: String,
    val contactKey: String,
    val contactName: String,
    val triggerReason: String,
    val initialRisk: Int,
    val initialTrust: Int,
    val status: String,
    val factQuestions: List<String>,
    val testScripts: List<Pair<String, String>>
)

data class RelRepItem(
    val id: String,
    val category: String,
    val sourceTier: String,
    val sourceName: String,
    val publishedAt: String,
    val summary: String,
    val sourceUrl: String,
    val rawJson: JSONObject
)

data class RelListResponse(
    val success: Boolean,
    val vipBlocked: Boolean = false,
    val vipTier: String = "FREE",
    val vipMessage: String = "",
    val ownerName: String = "",
    val profiles: List<RelProfile> = emptyList(),
    val pendingVerifications: List<RelVerification> = emptyList(),
    val error: String? = null
)

data class RelDetailResponse(
    val success: Boolean,
    val profile: RelProfile? = null,
    val signals: List<RelSignal> = emptyList(),
    val tacticalCoach: RelTacticalCoach? = null,
    val verifications: List<RelVerification> = emptyList(),
    val error: String? = null
)

data class RelExcludedProfile(
    val contactKey: String,
    val contactName: String,
    val contactPhone: String,
    val deletedAt: String,
    val deletedBy: String,
    val isAutoFiltered: Boolean
)

data class RelExcludedListResponse(
    val success: Boolean,
    val excludedProfiles: List<RelExcludedProfile> = emptyList(),
    val error: String? = null
)

data class RelRejudgeChunkResponse(
    val success: Boolean,
    val updatedCount: Int = 0,
    val removedNoise: Int = 0,
    val mergedCount: Int = 0,
    val fixedCount: Int = 0,
    val total: Int = 0,
    val nextOffset: Int = 0,
    val hasMore: Boolean = false,
    val error: String? = null
)

data class RelActionResponse(
    val success: Boolean,
    val message: String = "",
    val error: String? = null,
    val profile: RelProfile? = null,
    val repItems: List<RelRepItem> = emptyList()
)

/**
 * 👑 관계 코파일럿 네이티브 전용 REST API 클라이언트 (파투 / 시트봇 모드 자동 분기)
 */
class RelationshipApiClient(context: Context, val isFtsMode: Boolean, rawFtsPhone: String = "") {

    private val prefs = PreferencesManager(context.applicationContext)
    private val ftsPhone = (rawFtsPhone.ifBlank { prefs.ftsPhoneNumber ?: "" }).replace(Regex("[^0-9]"), "")
    private val userEmail = (prefs.userEmail ?: "").trim().lowercase()
    private val jsonType = "application/json; charset=utf-8".toMediaType()

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(150, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .build()

    private fun baseUrl(): String =
        if (isFtsMode) "https://file2sheet.cloud/api/relationship"
        else "https://sheetbot.cloud/api/user/relationship"

    private fun applyAuthHeaders(builder: Request.Builder): Request.Builder {
        if (isFtsMode) {
            if (ftsPhone.isNotBlank()) {
                builder.header("x-fts-owner-phone", ftsPhone)
                builder.header("Cookie", "fts_user_phone=$ftsPhone")
            }
            val token = prefs.ftsToken
            if (!token.isNullOrBlank()) {
                builder.header("x-fts-inbox-token", token)
            }
        } else {
            if (userEmail.isNotBlank()) {
                builder.header("x-sheetbot-user-email", userEmail)
            }
            val deviceId = prefs.deviceToken
            if (!deviceId.isNullOrBlank()) {
                builder.header("x-sheetbot-device-id", deviceId)
            }
            val sid = prefs.visitorSessionId
            if (!sid.isNullOrBlank()) {
                builder.header("x-visitor-session-id", sid)
                builder.header("x-egdesk-visitor-session", sid)
            }
        }
        return builder
    }

    private fun parseStringList(raw: Any?): List<String> {
        if (raw == null) return emptyList()
        return try {
            val arr = when (raw) {
                is JSONArray -> raw
                is String -> if (raw.trim().startsWith("[")) JSONArray(raw) else return emptyList()
                else -> return emptyList()
            }
            (0 until arr.length()).mapNotNull { arr.optString(it)?.takeIf { s -> s.isNotBlank() } }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun optCleanString(obj: JSONObject, key: String, fallback: String = ""): String {
        if (!obj.has(key) || obj.isNull(key)) return fallback
        val v = obj.optString(key, "").trim()
        return if (v.isEmpty() || v.equals("null", ignoreCase = true) || v.equals("undefined", ignoreCase = true)) {
            fallback
        } else {
            v
        }
    }

    private fun parseProfile(obj: JSONObject): RelProfile {
        val locked = parseStringList(obj.opt("locked_labels_json"))
        val auto = parseStringList(obj.opt("multi_labels_json")).filter { it !in locked }
        val rawPhone = optCleanString(obj, "contact_phone").ifBlank { optCleanString(obj, "phone_number") }
        val digits = rawPhone.replace(Regex("[^0-9]"), "")
        val validPhone = if (digits.length >= 8) rawPhone else ""
        return RelProfile(
            id = optCleanString(obj, "id"),
            contactKey = optCleanString(obj, "contact_key"),
            contactName = optCleanString(obj, "contact_name", "이름 없음"),
            contactPhone = validPhone,
            lockedLabels = locked,
            autoLabels = auto,
            closeness = obj.optInt("closeness", 0),
            favorability = obj.optInt("favorability", 0),
            interest = obj.optInt("interest", 0),
            trustScore = obj.optInt("final_trust_score", 50),
            riskScore = obj.optInt("final_risk_score", 15),
            authenticity = obj.optInt("authenticity_consistency", 75),
            riskGrade = optCleanString(obj, "risk_grade", "안전"),
            trend = optCleanString(obj, "trend", "유지"),
            signalCount = obj.optInt("signal_count", 0),
            evidenceSummary = optCleanString(obj, "evidence_summary"),
            updatedAt = optCleanString(obj, "updated_at")
        )
    }

    private fun parseVerification(obj: JSONObject): RelVerification {
        val factList = mutableListOf<String>()
        try {
            val raw = obj.optString("fact_checklist_json", "")
            if (raw.trim().startsWith("[")) {
                val arr = JSONArray(raw)
                for (i in 0 until arr.length()) {
                    val q = arr.optJSONObject(i)?.optString("question", "") ?: ""
                    if (q.isNotBlank()) factList.add(q)
                }
            }
        } catch (_: Exception) {}

        val testList = mutableListOf<Pair<String, String>>()
        try {
            val raw = obj.optString("test_questions_json", "")
            if (raw.trim().startsWith("[")) {
                val arr = JSONArray(raw)
                for (i in 0 until arr.length()) {
                    val it = arr.optJSONObject(i) ?: continue
                    val target = it.optString("targetSuspicion", "검증 질문")
                    val script = it.optString("script", "")
                    if (script.isNotBlank()) testList.add(target to script)
                }
            }
        } catch (_: Exception) {}

        return RelVerification(
            uuid = obj.optString("uuid", ""),
            contactKey = obj.optString("contact_key", ""),
            contactName = obj.optString("contact_name", ""),
            triggerReason = obj.optString("trigger_reason", ""),
            initialRisk = obj.optInt("ai_initial_risk_score", 0),
            initialTrust = obj.optInt("ai_initial_trust_score", 0),
            status = obj.optString("status", "PENDING"),
            factQuestions = factList,
            testScripts = testList
        )
    }

    suspend fun fetchList(): RelListResponse = withContext(Dispatchers.IO) {
        try {
            val url = if (isFtsMode) {
                "${baseUrl()}?ownerPhone=${URLEncoder.encode(ftsPhone, "UTF-8")}"
            } else {
                baseUrl()
            }
            val req = applyAuthHeaders(Request.Builder().url(url).get()).build()
            client.newCall(req).execute().use { res ->
                val text = res.body?.string() ?: "{}"
                val json = JSONObject(text)
                if (res.code == 403 && json.optString("code") == "VIP_REQUIRED") {
                    return@withContext RelListResponse(
                        success = false,
                        vipBlocked = true,
                        vipTier = json.optString("currentTier", "FREE"),
                        vipMessage = json.optString("error", "초청·승인된 VIP 회원 전용 기능입니다.")
                    )
                }
                if (!res.isSuccessful || !json.optBoolean("success", false)) {
                    return@withContext RelListResponse(
                        success = false,
                        error = json.optString("error", "조회 실패 (HTTP ${res.code})")
                    )
                }
                val profArr = json.optJSONArray("profiles") ?: JSONArray()
                val profiles = (0 until profArr.length()).mapNotNull { i ->
                    profArr.optJSONObject(i)?.let { parseProfile(it) }
                }
                val verArr = json.optJSONArray("pendingVerifications") ?: JSONArray()
                val pending = (0 until verArr.length()).mapNotNull { i ->
                    verArr.optJSONObject(i)?.let { parseVerification(it) }
                }
                RelListResponse(
                    success = true,
                    ownerName = json.optString("ownerName", ""),
                    profiles = profiles,
                    pendingVerifications = pending
                )
            }
        } catch (e: Exception) {
            RelListResponse(success = false, error = e.localizedMessage ?: "네트워크 오류")
        }
    }

    suspend fun fetchDetail(contactKey: String): RelDetailResponse = withContext(Dispatchers.IO) {
        try {
            val encodedKey = URLEncoder.encode(contactKey, "UTF-8")
            val url = if (isFtsMode) {
                "${baseUrl()}?ownerPhone=${URLEncoder.encode(ftsPhone, "UTF-8")}&contactKey=$encodedKey"
            } else {
                "${baseUrl()}?contactKey=$encodedKey"
            }
            val req = applyAuthHeaders(Request.Builder().url(url).get()).build()
            client.newCall(req).execute().use { res ->
                val json = JSONObject(res.body?.string() ?: "{}")
                if (!res.isSuccessful || !json.optBoolean("success", false)) {
                    return@withContext RelDetailResponse(false, error = json.optString("error", "상세 조회 실패"))
                }
                val profObj = json.optJSONObject("profile")
                val sigArr = json.optJSONArray("signals") ?: JSONArray()
                val signals = (0 until sigArr.length()).mapNotNull { i ->
                    val o = sigArr.optJSONObject(i) ?: return@mapNotNull null
                    RelSignal(
                        sourceType = optCleanString(o, "source_type", "LOG"),
                        sourceRef = optCleanString(o, "source_ref"),
                        occurredAt = optCleanString(o, "occurred_at").ifBlank { optCleanString(o, "created_at") },
                        evidenceText = optCleanString(o, "evidence_text")
                    )
                }
                val coachObj = json.optJSONObject("tacticalCoach")
                val coach = coachObj?.let {
                    RelTacticalCoach(
                        headline = optCleanString(it, "headline"),
                        recommendedTone = optCleanString(it, "tacticalTip").ifBlank { optCleanString(it, "recommendedTone") },
                        cautionTip = optCleanString(it, "avoidAction").ifBlank { optCleanString(it, "cautionTip") }
                    )
                }
                val verArr = json.optJSONArray("verifications") ?: JSONArray()
                val verList = (0 until verArr.length()).mapNotNull { i ->
                    verArr.optJSONObject(i)?.let { parseVerification(it) }
                }
                RelDetailResponse(
                    success = true,
                    profile = profObj?.let { parseProfile(it) },
                    signals = signals,
                    tacticalCoach = coach,
                    verifications = verList
                )
            }
        } catch (e: Exception) {
            RelDetailResponse(false, error = e.localizedMessage ?: "상세 조회 오류")
        }
    }

    private suspend fun postAction(payload: JSONObject): JSONObject = withContext(Dispatchers.IO) {
        if (isFtsMode && !payload.has("ownerPhone")) {
            payload.put("ownerPhone", ftsPhone)
        }
        val req = applyAuthHeaders(
            Request.Builder()
                .url(baseUrl())
                .post(payload.toString().toRequestBody(jsonType))
        ).build()
        client.newCall(req).execute().use { res ->
            val raw = res.body?.string() ?: "{}"
            try {
                JSONObject(raw).apply { put("_httpCode", res.code) }
            } catch (_: Exception) {
                JSONObject().put("success", false).put("error", "HTTP ${res.code}")
            }
        }
    }

    suspend fun backfillHistorical(): RelActionResponse {
        return try {
            val json = postAction(JSONObject().put("action", "backfill_historical").put("maxContacts", 60))
            if (json.optBoolean("success", false)) {
                val s = json.optJSONObject("summary")
                val processed = s?.optInt("processedContacts", 0) ?: 0
                val skipped = s?.optInt("skippedContacts", 0) ?: 0
                RelActionResponse(true, "🔄 소급 분석 완료 (신규/갱신 ${processed}명 · 기존 스킵 ${skipped}명)")
            } else {
                RelActionResponse(false, error = json.optString("error", "소급 분석 실패"))
            }
        } catch (e: Exception) {
            RelActionResponse(false, error = e.localizedMessage)
        }
    }

    suspend fun syncSheet(): RelActionResponse {
        return try {
            val action = if (isFtsMode) "sync_project_sheet" else "sync_sheet"
            val json = postAction(JSONObject().put("action", action))
            if (json.optBoolean("success", false)) {
                val cnt = json.optInt("syncedCount", 0)
                RelActionResponse(true, "📊 시트 대장 동기화 완료 (${cnt}명 반영)")
            } else {
                RelActionResponse(false, error = json.optString("error", "시트 동기화 실패"))
            }
        } catch (e: Exception) {
            RelActionResponse(false, error = e.localizedMessage)
        }
    }

    suspend fun lockLabels(profile: RelProfile, nextLabels: List<String>): RelActionResponse {
        return try {
            val arr = JSONArray()
            nextLabels.forEach { arr.put(it) }
            val body = JSONObject()
                .put("action", "lock_labels")
                .put("contactKey", profile.contactKey)
                .put("contactName", profile.contactName)
                .put("contactPhone", profile.contactPhone)
                .put("lockedLabels", arr)
            val json = postAction(body)
            if (json.optBoolean("success", false)) {
                RelActionResponse(
                    success = true,
                    message = "🏷️ 태그가 저장되었습니다.",
                    profile = json.optJSONObject("profile")?.let { parseProfile(it) }
                )
            } else {
                RelActionResponse(false, error = json.optString("error", "태그 저장 실패"))
            }
        } catch (e: Exception) {
            RelActionResponse(false, error = e.localizedMessage)
        }
    }

    suspend fun fetchExcludedProfiles(): RelExcludedListResponse = withContext(Dispatchers.IO) {
        try {
            val url = if (isFtsMode) {
                "${baseUrl()}?ownerPhone=${URLEncoder.encode(ftsPhone, "UTF-8")}&view=excluded"
            } else {
                "${baseUrl()}?view=excluded"
            }
            val req = applyAuthHeaders(Request.Builder().url(url).get()).build()
            client.newCall(req).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                val json = JSONObject(raw.ifBlank { "{}" })
                if (!resp.isSuccessful || !json.optBoolean("success", false)) {
                    return@withContext RelExcludedListResponse(false, error = json.optString("error", "제외 목록 조회 실패"))
                }
                val arr = json.optJSONArray("excludedProfiles") ?: JSONArray()
                val list = (0 until arr.length()).mapNotNull { i ->
                    val o = arr.optJSONObject(i) ?: return@mapNotNull null
                    RelExcludedProfile(
                        contactKey = optCleanString(o, "contact_key"),
                        contactName = optCleanString(o, "contact_name").ifBlank { optCleanString(o, "contact_key") },
                        contactPhone = optCleanString(o, "contact_phone"),
                        deletedAt = optCleanString(o, "deleted_at"),
                        deletedBy = optCleanString(o, "deleted_by"),
                        isAutoFiltered = optCleanString(o, "exclude_type").equals("AUTO", ignoreCase = true)
                    )
                }
                RelExcludedListResponse(true, excludedProfiles = list)
            }
        } catch (e: Exception) {
            RelExcludedListResponse(false, error = e.localizedMessage ?: "네트워크 오류")
        }
    }

    suspend fun restoreProfiles(contactKeys: List<String>): RelActionResponse {
        return try {
            val arr = JSONArray()
            contactKeys.forEach { arr.put(it) }
            val json = postAction(
                JSONObject()
                    .put("action", "restore_profiles")
                    .put("contactKeys", arr)
            )
            if (json.optBoolean("success", false)) {
                val cnt = json.optInt("restoredCount", contactKeys.size)
                RelActionResponse(true, "♻️ ${cnt}명을 분석 대상으로 복원했습니다.")
            } else {
                RelActionResponse(false, error = json.optString("error", "프로필 복원 실패"))
            }
        } catch (e: Exception) {
            RelActionResponse(false, error = e.localizedMessage)
        }
    }

    suspend fun excludeProfiles(contactKeys: List<String>): RelActionResponse {
        return try {
            val arr = JSONArray()
            contactKeys.forEach { arr.put(it) }
            val json = postAction(
                JSONObject()
                    .put("action", "exclude_profiles_batch")
                    .put("contactKeys", arr)
            )
            if (json.optBoolean("success", false)) {
                val cnt = json.optInt("excludedCount", contactKeys.size)
                RelActionResponse(true, "🙈 ${cnt}명을 목록에서 영구 제외했습니다.")
            } else {
                RelActionResponse(false, error = json.optString("error", "제외 처리 실패"))
            }
        } catch (e: Exception) {
            RelActionResponse(false, error = e.localizedMessage)
        }
    }

    suspend fun dismissVerification(uuid: String): RelActionResponse {
        return try {
            val json = postAction(
                JSONObject()
                    .put("action", "dismiss_verification")
                    .put("verificationUuid", uuid)
            )
            if (json.optBoolean("success", false)) {
                RelActionResponse(true, "🗑️ 검증 체크리스트를 취소·삭제했습니다.")
            } else {
                RelActionResponse(false, error = json.optString("error", "검증 취소 실패"))
            }
        } catch (e: Exception) {
            RelActionResponse(false, error = e.localizedMessage)
        }
    }

    suspend fun rejudgeWithAi(profile: RelProfile): RelActionResponse {
        return try {
            val json = postAction(
                JSONObject()
                    .put("action", "rejudge_with_ai")
                    .put("contactKey", profile.contactKey)
                    .put("contactName", profile.contactName)
            )
            if (json.optBoolean("success", false)) {
                val updated = json.optJSONObject("profile")?.let { parseProfile(it) }
                val msg = if (updated != null) {
                    "🧠 AI 재판정 완료: ${updated.riskGrade} (신뢰 ${updated.trustScore} · 위험 ${updated.riskScore})"
                } else {
                    "🧠 AI 재판정이 완료되었습니다."
                }
                RelActionResponse(true, msg, profile = updated)
            } else {
                RelActionResponse(false, error = json.optString("error", "AI 재판정 실패"))
            }
        } catch (e: Exception) {
            RelActionResponse(false, error = e.localizedMessage)
        }
    }

    /** 🧠 전체 프로필 청크 단위(기본 5명 병렬) 오염 정리 · 중복 병합 · AI 일괄 재판정 (프록시 60초 타임아웃 원천 차단) */
    suspend fun rejudgeAllChunk(offset: Int = 0, batchSize: Int = 5): RelRejudgeChunkResponse {
        return try {
            val body = JSONObject()
                .put("action", "rejudge_all_with_ai")
                .put("offset", offset)
                .put("batchSize", batchSize)
            val json = postAction(body)
            if (json.optBoolean("success", false)) {
                val cleanup = json.optJSONObject("cleanup")
                val merged = cleanup?.optInt("mergedDuplicateCount", 0) ?: 0
                val fixed = (cleanup?.optInt("fixedPhoneCount", 0) ?: 0) + (cleanup?.optInt("fixedNameCount", 0) ?: 0)
                RelRejudgeChunkResponse(
                    success = true,
                    updatedCount = json.optInt("updatedCount", 0),
                    removedNoise = json.optInt("removedNoise", 0),
                    mergedCount = merged,
                    fixedCount = fixed,
                    total = json.optInt("total", 0),
                    nextOffset = json.optInt("nextOffset", offset + batchSize),
                    hasMore = json.optBoolean("hasMore", false)
                )
            } else {
                RelRejudgeChunkResponse(false, error = json.optString("error", "전체 AI 재판정 실패"))
            }
        } catch (e: Exception) {
            RelRejudgeChunkResponse(false, error = e.localizedMessage ?: "네트워크 연결 오류")
        }
    }

    suspend fun generateVerification(name: String, phone: String, contextText: String): RelActionResponse {
        return try {
            val body = JSONObject()
                .put("action", "generate_verification")
                .put("contactName", name)
                .put("contactPhone", phone)
                .put("phoneNumber", phone)
                .put("recentContextText", contextText)
                .put("persist", true)
            val json = postAction(body)
            if (json.optBoolean("success", false)) {
                RelActionResponse(true, "🛡️ AI 맞춤 검증 체크리스트가 생성되었습니다.")
            } else {
                RelActionResponse(false, error = json.optString("error", "검증 생성 실패"))
            }
        } catch (e: Exception) {
            RelActionResponse(false, error = e.localizedMessage)
        }
    }

    suspend fun scanPublicReputation(profile: RelProfile, affiliation: String): RelActionResponse {
        return try {
            val body = JSONObject()
                .put("action", "scan_public_reputation")
                .put("contactName", profile.contactName)
                .put("contactPhone", profile.contactPhone)
                .put("phoneNumber", profile.contactPhone)
                .put("affiliation", affiliation)
            val json = postAction(body)
            if (json.optBoolean("success", false)) {
                val itemsArr = json.optJSONObject("scan")?.optJSONArray("items") ?: JSONArray()
                val items = (0 until itemsArr.length()).mapNotNull { i ->
                    val o = itemsArr.optJSONObject(i) ?: return@mapNotNull null
                    RelRepItem(
                        id = o.optString("id", "$i"),
                        category = o.optString("category", "공개이력"),
                        sourceTier = o.optString("sourceTier", ""),
                        sourceName = o.optString("sourceName", ""),
                        publishedAt = o.optString("publishedAt", ""),
                        summary = o.optString("summary", ""),
                        sourceUrl = o.optString("sourceUrl", ""),
                        rawJson = o
                    )
                }
                RelActionResponse(true, "🌐 공개 평판 ${items.size}건 스캔 완료", repItems = items)
            } else {
                RelActionResponse(false, error = json.optString("error", "평판 스캔 실패"))
            }
        } catch (e: Exception) {
            RelActionResponse(false, error = e.localizedMessage)
        }
    }

    suspend fun confirmPublicReputation(profile: RelProfile, item: RelRepItem): RelActionResponse {
        return try {
            val body = JSONObject()
                .put("action", "confirm_public_reputation")
                .put("contactName", profile.contactName)
                .put("contactPhone", profile.contactPhone)
                .put("phoneNumber", profile.contactPhone)
                .put("item", item.rawJson)
            val json = postAction(body)
            if (json.optBoolean("success", false)) {
                RelActionResponse(true, "✅ 공개 평판이 관계 평가에 반영되었습니다.")
            } else {
                RelActionResponse(false, error = json.optString("error", "평판 반영 실패"))
            }
        } catch (e: Exception) {
            RelActionResponse(false, error = e.localizedMessage)
        }
    }
}
