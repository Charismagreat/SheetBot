package cloud.sheetbot.agent.user

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.util.Log
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

/**
 * 스마트폰 사진 및 일반 문서 파일의 구글 드라이브 보관함 자동 업로드 & AI OCR 매니저
 * - 갤러리/파일 탐색기 '공유하기(Share)' 인텐트 및 앱 내 직접 파일/사진 선택 지원
 * - 구글 드라이브 지정 폴더에 자동 업로드 및 [SheetBot] 대장 시트 실시간 기록
 * - v1.5.0: 영수증(RECEIPT) 및 명함(BUSINESS_CARD) AI OCR 자동 장부화 지원
 * - v2.4.9: 파일투시트(FileToSheet) 카드별 전용 토큰 라우팅 및 ensure-sheet 온디맨드 자동 프로비저닝 연동
 */
object FileUploadManager {
    private const val TAG = "FileUploadManager"
    private const val NOTIFICATION_CHANNEL_ID = "sheetbot_file_upload_channel"

    /**
     * ⚡ 파일투시트(FileToSheet) 업로드 전 대상 카드의 전용 시트 토큰/엔드포인트 보장 헬퍼
     * - 휴대폰 번호 인증 사용자(`ftsPhoneNumber` 보유)인 경우 카드별 전용 토큰이 없으면
     *   즉시 `POST /api/inbox/ensure-sheet`를 호출하여 시트 및 스키마 헤더를 자동 프로비저닝.
     */
    suspend fun resolveOrEnsureFtsSheet(
        prefs: PreferencesManager,
        typeOrOcrType: String?,
        forceRefresh: Boolean = false
    ): Pair<String, String> {
        val canonicalId = FileToSheetClient.resolveCanonicalCardId(typeOrOcrType)
        val existingSpecificToken = prefs.getSpecificFtsTokenFor(canonicalId)
        val phone = prefs.ftsPhoneNumber

        if ((forceRefresh || existingSpecificToken.isNullOrBlank()) && !phone.isNullOrBlank()) {
            try {
                val ensureRes = FileToSheetClient.ensureSheet(
                    phoneNumber = phone,
                    cardId = canonicalId,
                    projectId = prefs.ftsProjectId
                )
                if (ensureRes.success && !ensureRes.token.isNullOrBlank()) {
                    prefs.saveFtsSheetBinding(
                        cardIdOrType = canonicalId,
                        token = ensureRes.token,
                        sheetName = ensureRes.sheetName,
                        webhookUrl = ensureRes.webhookUrl,
                        projectId = ensureRes.projectId
                    )
                    Log.i(TAG, "✅ [FTS 시트 자동 보장 완료] cardId=$canonicalId -> sheet=${ensureRes.sheetName} (${ensureRes.token})")
                }
            } catch (e: Exception) {
                Log.w(TAG, "⚠️ [FTS 시트 자동 보장 예외] cardId=$canonicalId: ${e.message}")
            }
        }

        // 🛡️ 휴대폰 번호 인증 사용자에게 카드 전용 토큰이 아직 확보되지 않았을 때
        // 대표 토큰(보통 영수증대장)으로 폴백하여 타 카드 데이터가 영수증대장에 오적재되는 것을 차단
        val specificToken = prefs.getSpecificFtsTokenFor(canonicalId)
        if (!phone.isNullOrBlank() && specificToken.isNullOrBlank()) {
            Log.w(TAG, "⚠️ [FTS 전용 토큰 미확보] cardId=$canonicalId -> 대표 토큰 폴백 오적재 차단")
            return Pair("", prefs.getFtsSheetNameFor(canonicalId) ?: "파일투시트")
        }

        val endpoint = prefs.getFtsEndpointFor(canonicalId)
        val sheetName = prefs.getFtsSheetNameFor(canonicalId) ?: "파일투시트"
        return Pair(endpoint, sheetName)
    }

    /**
     * 단일 URI 파일 업로드 (일반 파일 및 OCR 공용)
     */
    suspend fun uploadFromUri(
        context: Context,
        uri: Uri,
        customMemo: String? = null,
        ocrType: String? = null
    ): UploadGenericFileResult = withContext(Dispatchers.IO) {
        val prefs = PreferencesManager(context)
        val isBoth = prefs.isDestinationBoth
        val isFts = prefs.isDestinationFileToSheet
        val isGoogle = prefs.isDestinationGoogleSheet

        // 🛡️ 사전 연동 상태 검증
        if (isFts && !prefs.isFtsPaired && prefs.ftsPhoneNumber.isNullOrBlank()) {
            return@withContext UploadGenericFileResult(
                success = false,
                error = "파일투시트(FileToSheet)와 연동되어 있지 않습니다. 먼저 번호 인증 또는 QR코드를 스캔해 주세요."
            )
        }
        if (isGoogle && (!prefs.isPaired || prefs.userEmail.isNullOrBlank() || prefs.userEmail!!.endsWith("@filetosheet.cloud"))) {
            return@withContext UploadGenericFileResult(
                success = false,
                error = "시트봇 워크스페이스(sheetbot.cloud)와 구글 시트가 연동되어 있지 않습니다."
            )
        }

        val meta = resolveUriMetadata(context, uri)
        val tempFile = copyUriToTempFile(context, uri, meta.fileName)
        if (tempFile == null || !tempFile.exists()) {
            return@withContext UploadGenericFileResult(
                success = false,
                error = "파일을 읽어올 수 없습니다: ${meta.fileName}"
            )
        }

        var ftsResult: FtsUploadResult? = null
        var ftsTargetSheetName: String = "파일투시트"
        var googleResult: UploadGenericFileResult? = null
        val targetGoogleFolder = when (ocrType?.uppercase()) {
            "RECEIPT" -> "[SheetBot] 영수증 보관함"
            "BUSINESS_CARD" -> "[SheetBot] 명함 보관함"
            else -> prefs.fileUploadDriveFolder.takeIf { it.isNotBlank() } ?: "[SheetBot] 파일 보관함"
        }

        try {
            // 🌟 A. 파일투시트(FileToSheet) 직결 전송 수행
            if (isFts) {
                val effectiveOcrType = ocrType ?: "GENERIC"
                var (endpoint, sheetName) = resolveOrEnsureFtsSheet(prefs, effectiveOcrType)
                ftsTargetSheetName = sheetName
                val memo = customMemo ?: when (effectiveOcrType.uppercase()) {
                    "RECEIPT" -> "스마트폰 카메라 영수증 촬영 건"
                    "BUSINESS_CARD" -> "스마트폰 카메라 명함 촬영 건"
                    else -> "스마트폰 직결 파일 전송 건"
                }

                Log.i(TAG, "⚡ [파일투시트 직결 전송 시작] ${meta.fileName} -> $endpoint ($sheetName)")
                var attempt = if (endpoint.isNotBlank()) {
                    FileToSheetClient.uploadFile(
                        endpoint = endpoint,
                        file = tempFile,
                        mimeType = meta.mimeType,
                        memo = memo,
                        ocrType = effectiveOcrType,
                        deviceId = "${Build.MANUFACTURER} ${Build.MODEL}",
                        customFileName = meta.fileName
                    )
                } else {
                    FtsUploadResult(success = false, error = "파일투시트 전용 시트 토큰을 확보하지 못했습니다.")
                }
                val isTokenOrSheetExpired = attempt.httpStatusCode == 401 || attempt.httpStatusCode == 404
                if (!attempt.success && isTokenOrSheetExpired && !prefs.ftsPhoneNumber.isNullOrBlank()) {
                    val refreshed = resolveOrEnsureFtsSheet(prefs, effectiveOcrType, forceRefresh = true)
                    endpoint = refreshed.first
                    sheetName = refreshed.second
                    ftsTargetSheetName = sheetName
                    attempt = if (endpoint.isNotBlank()) {
                        FileToSheetClient.uploadFile(
                            endpoint = endpoint,
                            file = tempFile,
                            mimeType = meta.mimeType,
                            memo = memo,
                            ocrType = effectiveOcrType,
                            deviceId = "${Build.MANUFACTURER} ${Build.MODEL}",
                            customFileName = meta.fileName
                        )
                    } else {
                        FtsUploadResult(success = false, error = "파일투시트 전용 시트 연결에 실패했습니다. 네트워크 상태를 확인해 주세요.")
                    }
                }
                ftsResult = attempt
            }

            // 🌟 B. 구글 스프레드시트 / 드라이브 연동
            // - 파투 업로드 성공 시(BOTH 회원): 구글 드라이브 이중 업로드 생략, link_only로 파투 링크·OCR 결과만 시트에 경량 기록
            // - 비파투 회원(!isFts) 또는 파투 업로드 실패 시에만 구글 드라이브로 원본 파일 폴백 업로드
            if (isGoogle) {
                val userEmail = prefs.userEmail!!
                val memo = customMemo ?: when (ocrType?.uppercase()) {
                    "RECEIPT" -> "스마트폰 시트봇 에이전트 영수증 AI 장부화"
                    "BUSINESS_CARD" -> "스마트폰 시트봇 에이전트 명함 AI 인맥화"
                    else -> "스마트폰 시트봇 에이전트 업로드"
                }

                val ftsFileUrl = ftsResult?.takeIf { it.success }?.fileUrl
                if (ftsResult?.success == true && !ftsFileUrl.isNullOrBlank()) {
                    Log.i(TAG, "⚡ [구글 시트 link_only 경량 동기화] ${meta.fileName} -> $ftsFileUrl (구글 드라이브 중복 업로드 생략)")
                    googleResult = ApiClient.syncGenericFileLinkOnlyToSheetBot(
                        userEmail = userEmail,
                        fileName = meta.fileName,
                        ocrType = ocrType,
                        memo = memo,
                        externalFileUrl = ftsFileUrl,
                        ocrData = ftsResult?.data
                    )
                } else {
                    val autoRecordSheet = if (ocrType.equals("RECEIPT", ignoreCase = true) || ocrType.equals("BUSINESS_CARD", ignoreCase = true)) {
                        true
                    } else {
                        prefs.isFileUploadSheetEnabled
                    }
                    Log.i(TAG, "🚀 [구글 드라이브/시트 폴백 업로드 시작] ${meta.fileName} -> $targetGoogleFolder (ocr: $ocrType)")
                    googleResult = ApiClient.uploadGenericFile(
                        file = tempFile,
                        fileName = meta.fileName,
                        mimeType = meta.mimeType,
                        userEmail = userEmail,
                        folderName = targetGoogleFolder,
                        memo = memo,
                        autoRecordSheet = autoRecordSheet,
                        ocrType = ocrType
                    )
                }
            }
        } finally {
            try {
                if (tempFile.exists()) tempFile.delete()
            } catch (_: Exception) {}
        }

        // 🌟 1) [둘 다 동시 전송(BOTH)] 결과 종합 판정
        if (isBoth) {
            val ftsOk = ftsResult?.success == true
            val googleOk = googleResult?.success == true

            if (ftsOk && googleOk) {
                val combinedFolder = "[$ftsTargetSheetName] & 구글 드라이브"
                showUploadSuccessNotification(context, "🌟 [파일투시트 + 구글 시트 동시 전송 완료]", "${meta.fileName} 파일이 양쪽에 안전하게 전송 및 기록되었습니다.")
                if (prefs.isTtsEnabled) TtsManager.speak(context, "파일투시트와 구글 시트 양쪽에 전송되었습니다.")
                return@withContext UploadGenericFileResult(
                    success = true,
                    fileName = meta.fileName,
                    folderName = combinedFolder,
                    ocrData = ftsResult?.data ?: googleResult?.ocrData
                )
            } else if (ftsOk) {
                showUploadSuccessNotification(context, "⚡ [파일투시트 전송 성공 (구글 시트 실패)]", "파일투시트 적재 완료 (구글: ${googleResult?.error ?: "오류"})")
                return@withContext UploadGenericFileResult(
                    success = true,
                    fileName = meta.fileName,
                    folderName = ftsTargetSheetName,
                    ocrData = ftsResult?.data
                )
            } else if (googleOk) {
                showUploadSuccessNotification(context, "📊 [구글 시트 전송 성공 (파일투시트 실패)]", "구글 드라이브 업로드 완료 (FTS: ${ftsResult?.error ?: "오류"})")
                return@withContext UploadGenericFileResult(
                    success = true,
                    fileName = meta.fileName,
                    folderName = targetGoogleFolder,
                    ocrData = googleResult?.ocrData
                )
            } else {
                val err = "FTS: ${ftsResult?.error ?: "실패"}, Google: ${googleResult?.error ?: "실패"}"
                return@withContext UploadGenericFileResult(success = false, error = err)
            }
        }

        // 🌟 2) [파일투시트만 전송] 단독 처리
        if (isFts) {
            if (ftsResult?.success == true) {
                val targetSheet = ftsResult?.targetSheet?.takeIf { it.isNotBlank() } ?: ftsTargetSheetName
                if (ocrType.equals("RECEIPT", ignoreCase = true)) {
                    showOcrSuccessNotification(context, "🧾 [파일투시트 영수증 직결 전송 완료]", "[$targetSheet] 시트에 1건이 성공적으로 적재되었습니다.")
                    if (prefs.isTtsEnabled) {
                        TtsManager.speak(context, "$targetSheet 시트에 영수증이 전송되었습니다.")
                    }
                } else if (ocrType.equals("BUSINESS_CARD", ignoreCase = true)) {
                    val ocrData = ftsResult.data ?: org.json.JSONObject()
                    val cName = CardActionActivity.optFirstNonBlank(ocrData, "name", "성명", "이름", "성함", "대표자").ifBlank { "명함 고객" }
                    val rawComp = CardActionActivity.optFirstNonBlank(ocrData, "company", "회사명", "상호", "회사", "직장명")
                    val comp = if (rawComp.isNotBlank()) "($rawComp)" else ""
                    showBusinessCardActionNotification(context, cName, comp, ocrData)
                    if (prefs.isTtsEnabled) {
                        TtsManager.speak(context, "${cName}님의 명함이 분석되어 $targetSheet 시트에 등록되었습니다.")
                    }
                } else {
                    showUploadSuccessNotification(context, "⚡ [파일투시트 파일 직결 전송 완료]", "[$targetSheet] 시트에 파일이 안전하게 적재되었습니다.")
                    if (prefs.isTtsEnabled) {
                        TtsManager.speak(context, "$targetSheet 시트에 파일이 전송되었습니다.")
                    }
                }
                return@withContext UploadGenericFileResult(
                    success = true,
                    fileName = meta.fileName,
                    folderName = targetSheet,
                    ocrData = ftsResult.data
                )
            } else {
                val err = ftsResult?.error ?: ftsResult?.message ?: "파일투시트 전송 실패"
                return@withContext UploadGenericFileResult(success = false, error = err)
            }
        }

        // 🌟 3) [구글 시트만 전송] 단독 처리
        if (googleResult?.success == true) {
            val uploadedName = googleResult.fileName ?: meta.fileName
            val folderName = googleResult.folderName ?: targetGoogleFolder

            if (ocrType.equals("RECEIPT", ignoreCase = true)) {
                val ocrData = googleResult.ocrData
                val mName = ocrData?.optString("merchantName", "영수증") ?: "영수증"
                val amt = ocrData?.optString("amount")?.let { "${it}원" } ?: ""
                showOcrSuccessNotification(context, "🧾 [영수증 AI 자동 장부화 완료]", "$mName $amt 결제 내역이 경비 대장에 기록되었습니다.")
                if (prefs.isTtsEnabled) {
                    TtsManager.speak(context, "영수증이 분석되어 경비 대장에 자동 기록되었습니다.")
                }
            } else if (ocrType.equals("BUSINESS_CARD", ignoreCase = true)) {
                val ocrData = googleResult.ocrData ?: org.json.JSONObject()
                val cName = ocrData.optString("name", "명함 고객").ifBlank { "명함 고객" }
                val rawComp = ocrData.optString("company", "")
                val comp = if (rawComp.isNotBlank()) "($rawComp)" else ""
                showBusinessCardActionNotification(context, cName, comp, ocrData)
                if (prefs.isTtsEnabled) {
                    TtsManager.speak(context, "${cName}님의 명함이 분석되어 인맥 대장에 등록되었습니다.")
                }
            } else {
                showUploadSuccessNotification(context, uploadedName, folderName)
                if (prefs.isTtsEnabled) {
                    TtsManager.speak(context, "파일이 구글 드라이브 보관함에 안전하게 업로드되었습니다.")
                }
            }
            return@withContext googleResult
        } else {
            return@withContext UploadGenericFileResult(
                success = false,
                error = googleResult?.error ?: "구글 드라이브 업로드 실패"
            )
        }
    }

    /**
     * 영수증 전용 AI OCR 장부화 업로드
     */
    suspend fun uploadOcrReceipt(context: Context, uri: Uri): UploadGenericFileResult {
        return uploadFromUri(context, uri, customMemo = "영수증 촬영/선택 AI OCR", ocrType = "RECEIPT")
    }

    /**
     * 명함 전용 AI OCR 인맥 등록 업로드
     */
    suspend fun uploadOcrBusinessCard(context: Context, uri: Uri): UploadGenericFileResult {
        return uploadFromUri(context, uri, customMemo = "명함 촬영/선택 AI OCR", ocrType = "BUSINESS_CARD")
    }

    /**
     * 복수 URI 파일 일괄 업로드
     */
    suspend fun uploadMultipleUris(
        context: Context,
        uris: List<Uri>,
        customMemo: String? = null
    ): List<UploadGenericFileResult> = withContext(Dispatchers.IO) {
        val results = mutableListOf<UploadGenericFileResult>()
        var successCount = 0
        val prefs = PreferencesManager(context)

        for (uri in uris) {
            val res = uploadFromUri(context, uri, customMemo)
            results.add(res)
            if (res.success) successCount++
        }

        if (uris.size > 1 && successCount > 0) {
            val targetFolder = prefs.fileUploadDriveFolder.takeIf { it.isNotBlank() } ?: "[SheetBot] 파일 보관함"
            showBatchSuccessNotification(context, successCount, targetFolder)
            if (prefs.isTtsEnabled) {
                TtsManager.speak(context, "총 ${successCount}개의 파일이 구글 드라이브에 안전하게 업로드되었습니다.")
            }
        }

        results
    }

    /**
     * Content URI에서 파일명 및 MIME 타입 메타데이터 추출
     */
    internal fun resolveUriMetadata(context: Context, uri: Uri): UriFileMetadata {
        var fileName: String? = null
        var fileSize: Long = 0L

        try {
            context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
                val nameIndex = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIndex = cursor.getColumnIndex(OpenableColumns.SIZE)
                if (cursor.moveToFirst()) {
                    if (nameIndex != -1) fileName = cursor.getString(nameIndex)
                    if (sizeIndex != -1) fileSize = cursor.getLong(sizeIndex)
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "ContentResolver query error: ${e.message}")
        }

        val mimeType = context.contentResolver.getType(uri) ?: "application/octet-stream"

        if (fileName.isNullOrBlank()) {
            val extension = when {
                mimeType.contains("jpeg") || mimeType.contains("jpg") -> ".jpg"
                mimeType.contains("png") -> ".png"
                mimeType.contains("webp") -> ".webp"
                mimeType.contains("gif") -> ".gif"
                mimeType.contains("pdf") -> ".pdf"
                mimeType.contains("sheet") || mimeType.contains("excel") -> ".xlsx"
                mimeType.contains("word") -> ".docx"
                mimeType.contains("text") -> ".txt"
                else -> ""
            }
            val timeStamp = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.KOREA).format(Date())
            fileName = "스마트폰_업로드_${timeStamp}${extension}"
        }

        return UriFileMetadata(
            fileName = fileName!!,
            fileSize = fileSize,
            mimeType = mimeType
        )
    }

    /**
     * Content URI 내용을 앱 캐시 디렉터리의 임시 파일로 복사
     * 이미지인 경우 AI OCR에 최적화된 최대 1600px 리사이즈 및 JPEG 85 압축 적용 (10MB -> 300KB 초고속 전송 및 터널 413 방지)
     */
    internal fun copyUriToTempFile(context: Context, uri: Uri, originalName: String): File? {
        return try {
            val cleanName = originalName.replace(Regex("[\\\\/:*?\"<>|]"), "_")
            val mimeType = context.contentResolver.getType(uri) ?: ""
            val isImage = mimeType.startsWith("image/") ||
                cleanName.endsWith(".jpg", ignoreCase = true) ||
                cleanName.endsWith(".jpeg", ignoreCase = true) ||
                cleanName.endsWith(".png", ignoreCase = true) ||
                cleanName.endsWith(".webp", ignoreCase = true)

            val tempFile = File(context.cacheDir, "upload_${System.currentTimeMillis()}_$cleanName")

            if (isImage) {
                // 이미지 최적화: 1600px 리사이즈 및 JPEG 압축으로 OOM 및 터널 413 타임아웃 완전 방지
                val bitmap = decodeSampledBitmapFromUri(context, uri, 1600, 1600)
                if (bitmap != null) {
                    FileOutputStream(tempFile).use { output ->
                        bitmap.compress(Bitmap.CompressFormat.JPEG, 85, output)
                        output.flush()
                    }
                    bitmap.recycle()
                    Log.i(TAG, "📸 이미지 최적화 압축 완료: ${tempFile.length() / 1024} KB ($originalName)")
                    return tempFile
                }
            }

            // 일반 파일 또는 비트맵 디코딩 실패 시 원본 스트림 복사
            context.contentResolver.openInputStream(uri)?.use { input ->
                FileOutputStream(tempFile).use { output ->
                    input.copyTo(output)
                }
            }
            tempFile
        } catch (e: Exception) {
            Log.e(TAG, "Failed to copy URI to temp file: ${e.message}", e)
            null
        }
    }

    private fun decodeSampledBitmapFromUri(context: Context, uri: Uri, reqWidth: Int, reqHeight: Int): Bitmap? {
        try {
            // 1. inJustDecodeBounds로 이미지 원본 크기만 먼저 측정 (메모리 절약)
            val options = BitmapFactory.Options().apply {
                inJustDecodeBounds = true
            }
            context.contentResolver.openInputStream(uri)?.use { input ->
                BitmapFactory.decodeStream(input, null, options)
            }

            val origWidth = options.outWidth
            val origHeight = options.outHeight
            if (origWidth <= 0 || origHeight <= 0) return null

            // 2. 적정 sampleSize 계산
            var inSampleSize = 1
            if (origHeight > reqHeight || origWidth > reqWidth) {
                val halfHeight = origHeight / 2
                val halfWidth = origWidth / 2
                while ((halfHeight / inSampleSize) >= reqHeight && (halfWidth / inSampleSize) >= reqWidth) {
                    inSampleSize *= 2
                }
            }

            // 3. 실제 비트맵 디코딩 (RGB_565로 메모리 절반 절약)
            val decodeOptions = BitmapFactory.Options().apply {
                this.inSampleSize = inSampleSize
                inPreferredConfig = Bitmap.Config.RGB_565
            }
            val sampledBitmap = context.contentResolver.openInputStream(uri)?.use { input ->
                BitmapFactory.decodeStream(input, null, decodeOptions)
            } ?: return null

            // 4. 가로/세로 비율 유지하며 최대 reqWidth/reqHeight로 스케일링
            val scale = Math.min(
                reqWidth.toFloat() / sampledBitmap.width,
                reqHeight.toFloat() / sampledBitmap.height
            )
            return if (scale < 1.0f) {
                val targetW = (sampledBitmap.width * scale).toInt()
                val targetH = (sampledBitmap.height * scale).toInt()
                val scaled = Bitmap.createScaledBitmap(sampledBitmap, targetW, targetH, true)
                if (scaled != sampledBitmap) {
                    sampledBitmap.recycle()
                }
                scaled
            } else {
                sampledBitmap
            }
        } catch (e: Exception) {
            Log.w(TAG, "decodeSampledBitmapFromUri failed: ${e.message}")
            return null
        }
    }

    /**
     * 이미 앱 캐시로 복사된 명함 파일 업로드 및 AI 인맥 등록 (창 전환 권한 소멸 방어)
     */
    suspend fun uploadPreparedBusinessCard(
        context: Context,
        tempFile: File,
        meta: UriFileMetadata
    ): UploadGenericFileResult = withContext(Dispatchers.IO) {
        val prefs = PreferencesManager(context)
        val isFts = prefs.isDestinationFileToSheet

        if (isFts) {
            if (!prefs.isFtsPaired && prefs.ftsPhoneNumber.isNullOrBlank()) {
                return@withContext UploadGenericFileResult(
                    success = false,
                    error = "파일투시트(FileToSheet)와 연동되어 있지 않습니다. 먼저 번호 인증 또는 QR코드를 스캔해 주세요."
                )
            }
            var (endpoint, sheetName) = resolveOrEnsureFtsSheet(prefs, "business_card")
            val ftsResult = try {
                var attempt = if (endpoint.isNotBlank()) {
                    FileToSheetClient.uploadFile(
                        endpoint = endpoint,
                        file = tempFile,
                        mimeType = meta.mimeType,
                        memo = "스마트폰 카메라 명함 촬영 건",
                        ocrType = "BUSINESS_CARD",
                        deviceId = "${Build.MANUFACTURER} ${Build.MODEL}",
                        customFileName = meta.fileName
                    )
                } else {
                    FtsUploadResult(success = false, error = "파일투시트 명함 전용 시트 토큰을 확보하지 못했습니다.")
                }
                if (!attempt.success && !prefs.ftsPhoneNumber.isNullOrBlank()) {
                    val refreshed = resolveOrEnsureFtsSheet(prefs, "business_card", forceRefresh = true)
                    endpoint = refreshed.first
                    sheetName = refreshed.second
                    attempt = if (endpoint.isNotBlank()) {
                        FileToSheetClient.uploadFile(
                            endpoint = endpoint,
                            file = tempFile,
                            mimeType = meta.mimeType,
                            memo = "스마트폰 카메라 명함 촬영 건",
                            ocrType = "BUSINESS_CARD",
                            deviceId = "${Build.MANUFACTURER} ${Build.MODEL}",
                            customFileName = meta.fileName
                        )
                    } else {
                        FtsUploadResult(success = false, error = "파일투시트 명함 전용 시트 연결에 실패했습니다.")
                    }
                }
                attempt
            } finally {
                try {
                    if (tempFile.exists()) tempFile.delete()
                } catch (_: Exception) {}
            }

            if (ftsResult.success) {
                val targetSheet = ftsResult.targetSheet?.takeIf { it.isNotBlank() } ?: sheetName
                val ocrData = ftsResult.data ?: org.json.JSONObject()
                val cName = CardActionActivity.optFirstNonBlank(ocrData, "name", "성명", "이름", "성함", "대표자").ifBlank { "명함 고객" }
                val rawComp = CardActionActivity.optFirstNonBlank(ocrData, "company", "회사명", "상호", "회사", "직장명")
                val comp = if (rawComp.isNotBlank()) "($rawComp)" else ""

                // 파일투시트 단독 연결 상태에서도 상단 헤드업 알림 및 CardActionActivity 팝업 연동 보장
                showBusinessCardActionNotification(context, cName, comp, ocrData)
                if (prefs.isTtsEnabled) {
                    TtsManager.speak(context, "${cName}님의 명함이 분석되어 $targetSheet 시트에 등록되었습니다.")
                }
                return@withContext UploadGenericFileResult(
                    success = true,
                    fileName = meta.fileName,
                    folderName = targetSheet,
                    ocrData = ftsResult.data
                )
            } else {
                val err = ftsResult.error ?: ftsResult.message ?: "파일투시트 전송 실패"
                return@withContext UploadGenericFileResult(
                    success = false,
                    error = err
                )
            }
        }

        val userEmail = prefs.userEmail
        if (userEmail.isNullOrBlank()) {
            return@withContext UploadGenericFileResult(
                success = false,
                error = "연동된 계정 이메일이 없습니다."
            )
        }

        val targetFolder = "[SheetBot] 명함 보관함"
        val memo = "스마트폰 시트봇 에이전트 명함 AI 인맥화"

        val result = try {
            ApiClient.uploadGenericFile(
                file = tempFile,
                fileName = meta.fileName,
                mimeType = meta.mimeType,
                userEmail = userEmail,
                folderName = targetFolder,
                memo = memo,
                autoRecordSheet = true,
                ocrType = "BUSINESS_CARD"
            )
        } finally {
            try {
                if (tempFile.exists()) tempFile.delete()
            } catch (_: Exception) {}
        }

        if (result.success) {
            val ocrData = result.ocrData ?: org.json.JSONObject()
            val cName = ocrData.optString("name", "명함 고객").ifBlank { "명함 고객" }
            val rawComp = ocrData.optString("company", "")
            val comp = if (rawComp.isNotBlank()) "($rawComp)" else ""

            // 상단 헤드업 알림을 띄우고, 사용자가 알림을 터치했을 때 CardActionActivity 팝업이 열리도록 보장
            showBusinessCardActionNotification(context, cName, comp, ocrData)

            if (prefs.isTtsEnabled) {
                TtsManager.speak(context, "${cName}님의 명함이 분석되어 인맥 대장에 등록되었습니다.")
            }
        } else {
            showOcrSuccessNotification(context, "⚠️ [명함 AI 분석 실패]", result.error ?: "네트워크 또는 분석 오류가 발생했습니다.")
        }

        result
    }

    private fun showUploadSuccessNotification(context: Context, fileName: String, folderName: String) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                NOTIFICATION_CHANNEL_ID,
                "SheetBot 파일 업로드 알림",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "사진 및 파일이 구글 드라이브로 업로드되었을 때 알립니다."
            }
            manager.createNotificationChannel(channel)
        }

        val noti = NotificationCompat.Builder(context, NOTIFICATION_CHANNEL_ID)
            .setContentTitle("📁 [구글 드라이브 업로드 완료]")
            .setContentText("'$fileName' 파일이 '$folderName' 폴더에 보관되었습니다.")
            .setStyle(NotificationCompat.BigTextStyle().bigText("파일명: $fileName\n저장 위치: 구글 드라이브 > $folderName\n대장 시트 실시간 자동 기록 완료"))
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setAutoCancel(true)
            .build()

        manager.notify((System.currentTimeMillis() % 100000).toInt(), noti)
    }

    private fun showOcrSuccessNotification(context: Context, title: String, text: String) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                NOTIFICATION_CHANNEL_ID,
                "SheetBot 파일 업로드 알림",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "사진 및 파일이 구글 드라이브로 업로드되었을 때 알립니다."
            }
            manager.createNotificationChannel(channel)
        }

        val noti = NotificationCompat.Builder(context, NOTIFICATION_CHANNEL_ID)
            .setContentTitle(title)
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setAutoCancel(true)
            .build()

        manager.notify((System.currentTimeMillis() % 100000).toInt(), noti)
    }

    private fun showBatchSuccessNotification(context: Context, count: Int, folderName: String) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                NOTIFICATION_CHANNEL_ID,
                "SheetBot 파일 업로드 알림",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "사진 및 파일이 구글 드라이브로 업로드되었을 때 알립니다."
            }
            manager.createNotificationChannel(channel)
        }

        val noti = NotificationCompat.Builder(context, NOTIFICATION_CHANNEL_ID)
            .setContentTitle("📁 [구글 드라이브 일괄 업로드 완료]")
            .setContentText("총 ${count}건의 파일이 '$folderName' 폴더에 안전하게 보관되었습니다.")
            .setSmallIcon(android.R.drawable.stat_sys_upload_done)
            .setAutoCancel(true)
            .build()

        manager.notify((System.currentTimeMillis() % 100000).toInt(), noti)
    }

    const val CARD_NOTIFICATION_CHANNEL_ID = "sheetbot_card_action_channel_v4"

    fun showBusinessCardActionNotification(context: Context, name: String, company: String, cardJson: org.json.JSONObject) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        val soundUri = android.media.RingtoneManager.getDefaultUri(android.media.RingtoneManager.TYPE_NOTIFICATION)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val audioAttributes = android.media.AudioAttributes.Builder()
                .setContentType(android.media.AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .setUsage(android.media.AudioAttributes.USAGE_NOTIFICATION)
                .build()

            val channel = NotificationChannel(
                CARD_NOTIFICATION_CHANNEL_ID,
                "SheetBot 명함 인맥 등록 알림",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "명함 사진 AI 분석 완료 시 연락처 저장 및 모바일 명함 발송을 위해 화면 상단에 알립니다."
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 400, 200, 400)
                enableLights(true)
                setSound(soundUri, audioAttributes)
                lockscreenVisibility = android.app.Notification.VISIBILITY_PUBLIC
            }
            manager.createNotificationChannel(channel)
        }

        val intent = CardActionActivity.buildIntent(context, cardJson)
        val pendingIntent = PendingIntent.getActivity(
            context,
            CardActionActivity.NOTIFICATION_ID,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val noti = NotificationCompat.Builder(context, CARD_NOTIFICATION_CHANNEL_ID)
            .setContentTitle("🪪 [명함 AI 분석 완료] $name $company")
            .setContentText("터치하여 스마트폰 연락처에 추가하고 내 모바일 명함을 발송하세요.")
            .setStyle(NotificationCompat.BigTextStyle().bigText("🪪 $name $company AI 인맥 등록 완료\n• 터치 시 연락처 자동 저장 & 내 모바일 명함 발송 팝업이 열립니다."))
            .setSmallIcon(R.drawable.ic_launcher)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setSound(soundUri)
            .setVibrate(longArrayOf(0, 400, 200, 400))
            .setContentIntent(pendingIntent)
            .setAutoCancel(true)
            .addAction(android.R.drawable.ic_menu_send, "연락처 저장 & 명함 발송", pendingIntent)
            .build()

        manager.notify(CardActionActivity.NOTIFICATION_ID, noti)
    }
}

data class UriFileMetadata(
    val fileName: String,
    val fileSize: Long,
    val mimeType: String
)
