package cloud.sheetbot.agent.user.card

import android.view.View
import android.widget.TextView
import cloud.sheetbot.agent.user.AppPreferences
import cloud.sheetbot.agent.user.databinding.ActivityMainBinding

/**
 * 🪗 전체 카드 상시 접기/펼치기 아코디언 통합 관리 컨트롤러 (v2.1.54)
 *
 * - 20여 개 전체 개별 카드의 SharedPreferences 접힘 상태(isXxxDetailsHidden) 일괄 로드 및 UI 동기화
 * - 각 카드 헤더 영역 클릭 리스너 및 화살표 버튼(▲/▼) 토글 이벤트 일괄 등록
 * - 개별 카드 컨테이너 가시성(VISIBLE/GONE) 및 화살표 방향 전환 유틸리티
 */
class CardAccordionController(
    private val binding: ActivityMainBinding,
    private val prefs: AppPreferences,
    private val getTokenWallet: () -> TokenWalletCardController,
    private val getFtsTokenWallet: () -> FtsTokenWalletCardController,
    private val getAiCopilot: () -> AiCopilotCardController,
    private val getPaymentReceipt: () -> PaymentReceiptCardController,
    private val getCallRecord: () -> CallRecordCardController,
    private val getFileUpload: () -> FileUploadCardController,
    private val isSmsSyncInitialized: () -> Boolean,
    private val getSmsSync: () -> SmsSyncCardController,
    private val isQuoteInitialized: () -> Boolean,
    private val getQuote: () -> QuoteSyncCardController,
    private val isEstimateInitialized: () -> Boolean,
    private val getEstimate: () -> EstimateSyncCardController,
    private val isInCallSummaryInitialized: () -> Boolean,
    private val getInCallSummary: () -> InCallSummaryCardController
) {

    fun updateCardCollapseState(container: View, toggleBtn: View, isHidden: Boolean) {
        container.visibility = if (isHidden) View.GONE else View.VISIBLE
        if (toggleBtn is TextView) {
            toggleBtn.text = if (isHidden) "▼" else "▲"
        }
    }

    fun refreshAllCardsCollapseState() {
        try { getTokenWallet().refreshCollapseState() } catch (_: Throwable) {}
        try { getFtsTokenWallet().refreshCollapseState() } catch (_: Throwable) {}
        try { getAiCopilot().refreshCollapseState() } catch (_: Throwable) {}
        try { getPaymentReceipt().refreshCollapseState() } catch (_: Throwable) {}
        try { getCallRecord().refreshCollapseState() } catch (_: Throwable) {}
        try { getFileUpload().refreshCollapseState() } catch (_: Throwable) {}
        try { updateCardCollapseState(binding.layoutReceiptScannerDetails, binding.btnToggleReceiptScannerDetails, prefs.isReceiptDetailsHidden) } catch (_: Throwable) {}
        try { updateCardCollapseState(binding.layoutBusinessCardDetails, binding.btnToggleBusinessCardDetails, prefs.isBusinessCardDetailsHidden) } catch (_: Throwable) {}
        updateCardCollapseState(binding.layoutLinkScrapSettings, binding.btnToggleLinkScrapDetails, prefs.isLinkScrapDetailsHidden)
        if (isSmsSyncInitialized()) {
            getSmsSync().refreshCollapseState()
        } else {
            updateCardCollapseState(binding.layoutSmsSyncSettings, binding.btnToggleSmsSyncDetails, prefs.isSmsSyncDetailsHidden)
        }
        updateCardCollapseState(binding.layoutKakaoSyncSettings, binding.btnToggleKakaoSyncDetails, prefs.isKakaoSyncDetailsHidden)
        try {
            val emailSettings = binding.root.findViewById<View>(cloud.sheetbot.agent.user.R.id.layoutEmailSyncSettings)
            val emailToggle = binding.root.findViewById<View>(cloud.sheetbot.agent.user.R.id.btnToggleEmailSyncDetails)
            if (emailSettings != null && emailToggle != null) {
                updateCardCollapseState(emailSettings, emailToggle, prefs.isEmailSyncDetailsHidden)
            }
        } catch (_: Throwable) {}
        if (isQuoteInitialized()) {
            getQuote().refreshCollapseState()
        } else {
            updateCardCollapseState(binding.cardQuoteSync.layoutQuoteSyncSettings, binding.cardQuoteSync.btnToggleQuoteSyncDetails, prefs.isQuoteSyncDetailsHidden)
        }
        if (isEstimateInitialized()) {
            getEstimate().refreshCollapseState()
        } else {
            updateCardCollapseState(binding.layoutEstimateSyncSettings, binding.btnToggleEstimateSyncDetails, prefs.isEstimateSyncDetailsHidden)
        }
        if (isInCallSummaryInitialized()) {
            getInCallSummary().refreshCollapseState()
        } else {
            updateCardCollapseState(binding.layoutInCallSummarySettings, binding.btnToggleInCallSummaryDetails, prefs.isInCallSummaryDetailsHidden)
        }
        updateCardCollapseState(binding.layoutMissedCallSettings, binding.btnToggleMissedCallDetails, prefs.isMissedCallDetailsHidden)
        updateCardCollapseState(binding.cardCallEnded.layoutCallEndedCardSettings, binding.cardCallEnded.btnToggleCallEndedCardDetails, prefs.isCallEndedCardDetailsHidden)
        updateCardCollapseState(binding.layoutWebsiteMonitorSettings, binding.btnToggleWebsiteMonitorDetails, prefs.isWebsiteMonitorDetailsHidden)
        updateCardCollapseState(binding.layoutContactsDetails, binding.btnToggleContactsDetails, prefs.isContactsDetailsHidden)
    }

    fun setupCardCollapseExpandListeners() {
        refreshAllCardsCollapseState()

        // 1. 시트봇 토큰 지갑 카드
        binding.layoutWalletHeader.setOnClickListener { try { getTokenWallet().toggleCollapse() } catch (_: Throwable) {} }
        binding.btnToggleWalletDetails.setOnClickListener { try { getTokenWallet().toggleCollapse() } catch (_: Throwable) {} }

        // 1-2. 파투(FileToSheet) 전용 토큰 지갑 카드
        binding.layoutFtsWalletHeader.setOnClickListener { try { getFtsTokenWallet().toggleCollapse() } catch (_: Throwable) {} }
        binding.btnToggleFtsWalletDetails.setOnClickListener { try { getFtsTokenWallet().toggleCollapse() } catch (_: Throwable) {} }

        // 2. AI 비서 카드
        binding.layoutCopilotHeader.setOnClickListener { try { getAiCopilot().toggleCollapse() } catch (_: Throwable) {} }
        binding.btnToggleCopilotDetails.setOnClickListener { try { getAiCopilot().toggleCollapse() } catch (_: Throwable) {} }

        // 3. 매장 결제 & 영수증 카드
        binding.cardPaymentReceipt.layoutPaymentReceiptHeader.setOnClickListener { try { getPaymentReceipt().toggleCollapse() } catch (_: Throwable) {} }
        binding.cardPaymentReceipt.btnTogglePaymentReceiptDetails.setOnClickListener { try { getPaymentReceipt().toggleCollapse() } catch (_: Throwable) {} }

        // 4. 통화 녹음 카드
        binding.layoutCallRecordingHeader.setOnClickListener { try { getCallRecord().toggleCollapse() } catch (_: Throwable) {} }
        binding.btnToggleCallRecordingDetails.setOnClickListener { try { getCallRecord().toggleCollapse() } catch (_: Throwable) {} }

        // 5. 사진 & 문서 보관 카드
        binding.layoutFileUploadHeader.setOnClickListener { try { getFileUpload().toggleCollapse() } catch (_: Throwable) {} }
        binding.btnToggleFileUploadDetails.setOnClickListener { try { getFileUpload().toggleCollapse() } catch (_: Throwable) {} }

        // 6. 스마트 경비 영수증 카드
        val toggleReceipt = {
            val isHidden = !prefs.isReceiptDetailsHidden
            prefs.isReceiptDetailsHidden = isHidden
            updateCardCollapseState(binding.layoutReceiptScannerDetails, binding.btnToggleReceiptScannerDetails, isHidden)
        }
        binding.layoutReceiptScannerHeader.setOnClickListener { toggleReceipt() }
        binding.btnToggleReceiptScannerDetails.setOnClickListener { toggleReceipt() }

        // 7. 스마트 명함 관리 카드
        val toggleBiz = {
            val isHidden = !prefs.isBusinessCardDetailsHidden
            prefs.isBusinessCardDetailsHidden = isHidden
            updateCardCollapseState(binding.layoutBusinessCardDetails, binding.btnToggleBusinessCardDetails, isHidden)
        }
        binding.layoutBusinessCardHeader.setOnClickListener { toggleBiz() }
        binding.btnToggleBusinessCardDetails.setOnClickListener { toggleBiz() }
    }
}
