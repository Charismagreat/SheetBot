package cloud.sheetbot.agent.user.card

import android.content.Intent
import android.net.Uri
import android.view.View
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import cloud.sheetbot.agent.user.AppPreferences
import cloud.sheetbot.agent.user.FileToSheetClient
import cloud.sheetbot.agent.user.databinding.ActivityMainBinding
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import java.text.NumberFormat

/**
 * ⚡ 파투(FileToSheet) 전용 토큰 지갑 카드 제어 컨트롤러
 *
 * - FileToSheet(file2sheet.cloud) 휴대폰 계정 기준 user_wallets 잔액·플랜 실시간 조회
 * - 시트봇(sheetbot.cloud) 구글 계정 토큰 지갑과 명확히 분리하여 혼동 방지
 * - 파투 사이트 토큰 충전 및 이용 내역 페이지 바로가기 지원
 */
class FtsTokenWalletCardController(
    private val activity: AppCompatActivity,
    private val binding: ActivityMainBinding,
    private val prefs: AppPreferences,
    private val scope: CoroutineScope,
    private val updateCardCollapseState: (layout: View, button: View, isHidden: Boolean) -> Unit
) {

    fun setup() {
        binding.btnRefreshFtsWallet.setOnClickListener {
            val phone = prefs.ftsPhoneNumber
            if (!phone.isNullOrBlank()) {
                loadWalletBalance(phone, isManualRefresh = true)
            } else {
                updateUnlinkedState()
                Toast.makeText(activity, "먼저 파투(FileToSheet) 휴대폰 계정을 연동해 주세요.", Toast.LENGTH_SHORT).show()
            }
        }

        binding.btnOpenFtsWalletWeb.setOnClickListener {
            val targetUrl = "${FileToSheetClient.FTS_OFFICIAL_DOMAIN}/?openPricing=1"
            try {
                activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(targetUrl)))
            } catch (_: Exception) {
                Toast.makeText(activity, "웹 브라우저를 열 수 없습니다.", Toast.LENGTH_SHORT).show()
            }
        }

        binding.btnFtsWalletHistory.setOnClickListener {
            showWalletHistoryDialog()
        }
    }

    /**
     * 📋 파투(FileToSheet) 충전·입금 대기 통합 내역 조회 다이얼로그
     */
    fun showWalletHistoryDialog() {
        val phone = prefs.ftsPhoneNumber
        if (phone.isNullOrBlank()) {
            Toast.makeText(activity, "먼저 파투(FileToSheet) 휴대폰 계정을 연동해 주세요.", Toast.LENGTH_SHORT).show()
            return
        }

        Toast.makeText(activity, "파투 충전 내역을 조회하는 중...", Toast.LENGTH_SHORT).show()
        scope.launch {
            val res = FileToSheetClient.fetchWalletHistory(phone)
            if (!res.success) {
                Toast.makeText(activity, "파투 충전 내역 조회 실패: ${res.error}", Toast.LENGTH_LONG).show()
                return@launch
            }
            val nf = NumberFormat.getNumberInstance()
            val message = if (res.items.isEmpty()) {
                "아직 파투 토큰 충전 내역이 없습니다."
            } else {
                res.items.joinToString("\n\n") { item ->
                    val badge = when (item.status.uppercase()) {
                        "COMPLETED" -> "✅ 충전완료"
                        "PENDING" -> "⏳ 입금대기"
                        "CANCELLED" -> "❌ 취소"
                        else -> "• ${item.status}"
                    }
                    val dateStr = item.createdAt.replace("T", " ").take(16)
                    val tokenStr = if (item.tokens > 0) "+${nf.format(item.tokens)}T" else item.benefitsDesc
                    val amountStr = if (item.amountKrw > 0) "${nf.format(item.amountKrw)}원" else "무료/바우처"
                    "$badge | ${item.title}\n   $amountStr · $tokenStr\n   $dateStr"
                }
            }

            AlertDialog.Builder(activity)
                .setTitle("⚡ 파투 토큰 충전 내역 (${res.items.size}건)")
                .setMessage(message)
                .setPositiveButton("닫기", null)
                .setNeutralButton("웹에서 자세히 ↗") { _, _ ->
                    try {
                        val url = "${FileToSheetClient.FTS_OFFICIAL_DOMAIN}/?openBilling=1"
                        activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
                    } catch (_: Exception) {}
                }
                .show()
        }
    }

    fun refreshCollapseState() {
        updateCardCollapseState(
            binding.layoutFtsWalletDetails,
            binding.btnToggleFtsWalletDetails,
            prefs.isFtsWalletDetailsHidden
        )
    }

    fun toggleCollapse() {
        prefs.isFtsWalletDetailsHidden = !prefs.isFtsWalletDetailsHidden
        refreshCollapseState()
    }

    fun updateUnlinkedState() {
        binding.tvFtsWalletAccountInfo.text = "⚠️ 파투(file2sheet.cloud) 휴대폰 계정 미연동 — 휴대폰 로그인 후 확인 가능"
        binding.tvFtsWalletBalance.text = "0"
        binding.tvFtsWalletTier.text = "미연동"
        binding.tvFtsWalletSummary.text = "누적 충전 0T · 누적 사용 0T"
    }

    fun loadWalletBalance(phoneNumber: String, isManualRefresh: Boolean = false) {
        val cleanPhone = phoneNumber.replace("[^0-9]".toRegex(), "")
        if (cleanPhone.isBlank()) {
            updateUnlinkedState()
            return
        }

        val maskedPhone = formatMaskedPhone(cleanPhone)
        binding.tvFtsWalletAccountInfo.text = "⚡ FileToSheet(file2sheet.cloud) · $maskedPhone 전용"

        // 로컬 캐시가 있으면 네트워크 지연 없이 즉시 표시
        if (prefs.lastFtsBalanceTokens >= 0L) {
            val nf = NumberFormat.getNumberInstance()
            binding.tvFtsWalletBalance.text = nf.format(prefs.lastFtsBalanceTokens)
            binding.tvFtsWalletTier.text = prefs.lastFtsPlanTier.uppercase()
            binding.tvFtsWalletSummary.text =
                "누적 충전 ${nf.format(prefs.lastFtsPurchasedTokens)}T · 누적 사용 ${nf.format(prefs.lastFtsUsedTokens)}T"
        }
        if (isManualRefresh) {
            binding.tvFtsWalletBalance.text = "..."
        }

        scope.launch {
            val result = FileToSheetClient.fetchWalletBalance(cleanPhone)
            if (result.success) {
                val tierLabel = result.plan.uppercase()
                prefs.lastFtsBalanceTokens = result.balanceTokens
                prefs.lastFtsPurchasedTokens = result.totalPurchasedTokens
                prefs.lastFtsUsedTokens = result.totalUsedTokens
                prefs.lastFtsPlanTier = tierLabel

                val nf = NumberFormat.getNumberInstance()
                binding.tvFtsWalletBalance.text = nf.format(result.balanceTokens)
                binding.tvFtsWalletTier.text = tierLabel
                binding.tvFtsWalletSummary.text =
                    "누적 충전 ${nf.format(result.totalPurchasedTokens)}T · 누적 사용 ${nf.format(result.totalUsedTokens)}T"

                if (isManualRefresh) {
                    Toast.makeText(activity, "파투 토큰 잔액이 갱신되었습니다.", Toast.LENGTH_SHORT).show()
                }
            } else {
                if (prefs.lastFtsBalanceTokens >= 0L && isManualRefresh) {
                    binding.tvFtsWalletBalance.text = NumberFormat.getNumberInstance().format(prefs.lastFtsBalanceTokens)
                }
                if (isManualRefresh) {
                    Toast.makeText(activity, "파투 잔액 조회 실패: ${result.error}", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun formatMaskedPhone(cleanPhone: String): String {
        return when {
            cleanPhone.length == 11 -> "${cleanPhone.substring(0, 3)}-****-${cleanPhone.substring(7)}"
            cleanPhone.length == 10 -> "${cleanPhone.substring(0, 3)}-***-${cleanPhone.substring(6)}"
            else -> cleanPhone
        }
    }
}
