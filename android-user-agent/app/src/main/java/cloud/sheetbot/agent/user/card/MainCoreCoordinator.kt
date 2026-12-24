package cloud.sheetbot.agent.user.card

import android.Manifest
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.EditText
import android.widget.TextView
import com.google.android.gms.auth.api.signin.GoogleSignIn
import com.google.android.gms.auth.api.signin.GoogleSignInClient
import com.google.android.gms.auth.api.signin.GoogleSignInOptions
import kotlinx.coroutines.CoroutineScope
import cloud.sheetbot.agent.user.MainActivity
import cloud.sheetbot.agent.user.databinding.ActivityMainBinding
import cloud.sheetbot.agent.user.KeepAliveService
import cloud.sheetbot.agent.user.LocalLogManager
import cloud.sheetbot.agent.user.PreferencesManager
import cloud.sheetbot.agent.user.TtsManager
import cloud.sheetbot.agent.user.UpdateManager

/**
 * 🏛️ 메인 액티비티 코어 시스템 및 생명주기 총괄 코디네이터 (MainCoreCoordinator)
 *
 * 권한, 타겟 필터, 아코디언, AOD, 공유 인텐트, 로컬 로그, 앱 업데이트, SMS 감지 옵저버 등
 * 액티비티의 8대 핵심 시스템 컨트롤러를 일원화하여 MainActivity.kt의 초슬림 아키텍처를 완성합니다.
 */
class MainCoreCoordinator(
    private val activity: MainActivity,
    private val binding: ActivityMainBinding,
    private val prefs: PreferencesManager,
    private val logManager: LocalLogManager,
    private val scope: CoroutineScope,
    private val launchers: ActivityLauncherRegistry,
    private val getCardCoordinator: () -> CardSetupCoordinator?,
    private val onInitCardCoordinator: (GoogleSignInClient) -> Unit
) {
    lateinit var sheetActionController: SheetActionController
    lateinit var targetFilterController: TargetFilterController
    lateinit var permissionController: PermissionController
    lateinit var cardAccordionController: CardAccordionController
    lateinit var sharedIntentRouter: SharedIntentRouter
    lateinit var aodModeController: AodModeController
    lateinit var localLogViewController: LocalLogViewController
    lateinit var appUpdateController: AppUpdateController
    lateinit var smsObserverController: SmsObserverController
    lateinit var cardDrawerController: CardDrawerController
    lateinit var googleSignInClient: GoogleSignInClient

    val isTargetFilterInitialized get() = ::targetFilterController.isInitialized
    val isPermissionInitialized get() = ::permissionController.isInitialized

    fun onCreate(intent: Intent?) {
        // Google Sign-In 옵션 초기화
        val gso = GoogleSignInOptions.Builder(GoogleSignInOptions.DEFAULT_SIGN_IN)
            .requestEmail()
            .build()
        googleSignInClient = GoogleSignIn.getClient(activity, gso)

        TtsManager.init(activity)
        UpdateManager.checkForUpdates(activity, showToastIfLatest = false)

        sheetActionController = SheetActionController(
            activity = activity,
            prefs = prefs,
            scope = scope,
            addLogItem = { title, detail, success -> addLogItem(title, detail, success) },
            onRequestFtsLogin = {
                val card = getCardCoordinator()
                if (card != null && card.isAccountPairingInitialized) {
                    card.accountPairingController.showPhoneAuthDialog()
                }
            },
            onRequestGoogleLogin = {
                val card = getCardCoordinator()
                if (card != null && card.isAccountPairingInitialized) {
                    card.accountPairingController.startGoogleSignIn()
                }
            }
        )

        targetFilterController = TargetFilterController(
            activity = activity,
            binding = binding,
            launchContactPickerIntent = { it -> launchers.contactPickerLauncher.launch(it) },
            requestContactPermission = { launchers.contactPermissionLauncher.launch(Manifest.permission.READ_CONTACTS) },
            isSmsSyncControllerInitialized = {
                val card = getCardCoordinator()
                card != null && card.isSmsSyncInitialized
            },
            getSmsSyncController = { getCardCoordinator()!!.smsSyncCardController }
        )

        permissionController = PermissionController(
            activity = activity,
            binding = binding,
            launchPermissionRequest = { perms -> launchers.permissionLauncher.launch(perms) }
        )
        permissionController.setup()

        cardAccordionController = CardAccordionController(
            binding = binding,
            prefs = prefs,
            getTokenWallet = { getCardCoordinator()!!.tokenWalletCardController },
            getFtsTokenWallet = { getCardCoordinator()!!.ftsTokenWalletCardController },
            getAiCopilot = { getCardCoordinator()!!.aiCopilotCardController },
            getPaymentReceipt = { getCardCoordinator()!!.paymentReceiptCardController },
            getCallRecord = { getCardCoordinator()!!.callRecordCardController },
            getFileUpload = { getCardCoordinator()!!.fileUploadCardController },
            isSmsSyncInitialized = {
                val card = getCardCoordinator()
                card != null && card.isSmsSyncInitialized
            },
            getSmsSync = { getCardCoordinator()!!.smsSyncCardController },
            isQuoteInitialized = {
                val card = getCardCoordinator()
                card != null && card.isQuoteInitialized
            },
            getQuote = { getCardCoordinator()!!.quoteCardController },
            isEstimateInitialized = {
                val card = getCardCoordinator()
                card != null && card.isEstimateInitialized
            },
            getEstimate = { getCardCoordinator()!!.estimateCardController },
            isInCallSummaryInitialized = {
                val card = getCardCoordinator()
                card != null && card.isInCallSummaryInitialized
            },
            getInCallSummary = { getCardCoordinator()!!.inCallSummaryCardController }
        )

        sharedIntentRouter = SharedIntentRouter(
            context = activity,
            onBookmarkUrl = { url, rawText ->
                val card = getCardCoordinator()
                if (card != null && card.isLinkScrapInitialized) {
                    card.linkScrapCardController.bookmarkSharedUrl(url, rawText)
                }
            },
            onUploadFiles = { uris, sourceTag ->
                getCardCoordinator()?.fileUploadCardController?.uploadFiles(uris, sourceTag)
            },
            onClearIntent = {
                activity.setIntent(Intent())
            },
            onDeepLinkPair = { uri ->
                val card = getCardCoordinator()
                if (card != null && card.isAccountPairingInitialized) {
                    card.accountPairingController.handleDeepLinkUri(uri)
                }
            }
        )

        aodModeController = AodModeController(
            activity = activity,
            binding = binding,
            scope = scope
        )
        aodModeController.setup()

        localLogViewController = LocalLogViewController(
            activity = activity,
            binding = binding,
            logManager = logManager
        )
        localLogViewController.setup()

        appUpdateController = AppUpdateController(
            activity = activity,
            binding = binding
        )
        appUpdateController.setup()

        // 24종 카드 컨트롤러 초기화 콜백 트리거
        onInitCardCoordinator(googleSignInClient)

        // 📦 추가 기능 보관함 (Card Drawer) 및 사용자 맞춤 대시보드 가시성 제어 초기화
        try {
            cardDrawerController = CardDrawerController(
                activity = activity,
                prefs = prefs,
                onGoogleLogin = {
                    val card = getCardCoordinator()
                    if (card != null && card.isAccountPairingInitialized) {
                        card.accountPairingController.startGoogleSignIn()
                    }
                },
                onGoogleLogout = {
                    val card = getCardCoordinator()
                    if (card != null && card.isAccountPairingInitialized) {
                        card.accountPairingController.showGoogleLogoutConfirmDialog()
                    }
                },
                onFtsLogin = {
                    val card = getCardCoordinator()
                    if (card != null && card.isAccountPairingInitialized) {
                        card.accountPairingController.showPhoneAuthDialog()
                    }
                },
                onFtsLogout = {
                    val card = getCardCoordinator()
                    if (card != null && card.isAccountPairingInitialized) {
                        card.accountPairingController.showFtsLogoutConfirmDialog()
                    }
                }
            )
            cardDrawerController.setup()
        } catch (e: Throwable) {
            android.util.Log.e("MainCoreCoordinator", "cardDrawerController 초기화 실패 방어", e)
        }

        // 🔍 자연어·초성·숫자 다중 카드 빠른 검색 바텀시트 연동 (v2.1.99)
        try {
            binding.btnSearchCards.setOnClickListener {
                if (::cardDrawerController.isInitialized) {
                    CardSearchBottomSheetDialog(
                        activity = activity,
                        prefs = prefs,
                        cardDrawerController = cardDrawerController,
                        scrollView = binding.mainScrollView
                    ).show()
                }
            }
        } catch (e: Throwable) {
            android.util.Log.e("MainCoreCoordinator", "btnSearchCards 리스너 등록 실패 방어", e)
        }

        try { updateUiState() } catch (e: Throwable) { android.util.Log.e("MainCoreCoordinator", "updateUiState 실패 방어", e) }
        try { checkPermissions() } catch (e: Throwable) { android.util.Log.e("MainCoreCoordinator", "checkPermissions 실패 방어", e) }

        if (prefs.isPaired) {
            try { KeepAliveService.start(activity) } catch (_: Throwable) {}
        }

        // 외부 공유하기(Share) 인텐트 처리
        handleSharedIntent(intent)

        // 스마트폰 발신 문자 및 실시간 수신 SMS/입금 감지 Observer/Receiver 등록 (v2.1.99)
        smsObserverController = SmsObserverController(
            context = activity,
            onDepositOrSmsReceived = { sender, body, success ->
                addLogItem(sender, body, success)
                updateTargetBadges()
            }
        )
        smsObserverController.register()

        if (intent != null) {
            handleSharedIntent(intent)
        }
    }

    fun onResume() {
        try {
            if (::permissionController.isInitialized) {
                permissionController.checkNotificationListenerPermission()
                permissionController.checkAndRequestBatteryOptimization()
            }
        } catch (e: Throwable) {
            android.util.Log.w("MainCoreCoordinator", "권한 및 배터리 최적화 확인 방어: ${e.message}")
        }
        try {
            if (::sheetActionController.isInitialized) {
                sheetActionController.preloadActiveSheetUrls()
            }
        } catch (e: Throwable) {
            android.util.Log.w("MainCoreCoordinator", "preloadActiveSheetUrls 방어: ${e.message}")
        }
        try {
            if (::appUpdateController.isInitialized) {
                appUpdateController.updateVersionBadge()
            }
        } catch (e: Throwable) {
            android.util.Log.w("MainCoreCoordinator", "앱 버전 뱃지 실시간 갱신 방어: ${e.message}")
        }
    }

    fun onDestroy() {
        try { if (::aodModeController.isInitialized) aodModeController.destroy() } catch (_: Throwable) {}
        try {
            if (::smsObserverController.isInitialized) {
                smsObserverController.unregister()
            }
        } catch (_: Throwable) {}
    }

    fun onNewIntent(intent: Intent?) {
        handleSharedIntent(intent)
    }

    fun updateUiState() {
        val verName = getAppVersionName()
        binding.tvAppVersionBadge.text = "v$verName"

        val isPaired = prefs.isPaired
        val email = prefs.userEmail

        val card = getCardCoordinator()
        if (card != null) {
            if (card.isTokenWalletInitialized) {
                card.tokenWalletCardController.updateTokenNoticeVisibility(prefs.isTokenNoticeDismissed)
            }
            refreshAllCardsCollapseState()
            updateTargetBadges()

            if (card.isServerStatusInitialized) {
                card.serverStatusCardController.updateCardStatus(isPaired, email)
            }

            if (card.isFileUploadInitialized) {
                card.fileUploadCardController.refreshFtsUi()
            }

            val hasGoogle = prefs.hasGoogleAccount
            val hasFts = prefs.isFtsPaired
            val ftsPhone = prefs.ftsPhoneNumber
            if (isPaired) {
                // 계정 삭제(기기 연동 해제) 버튼은 홈 화면 오터치 방지를 위해 보관함 시트 최하단으로 이동
                binding.layoutUnlinkZone.visibility = View.GONE

                // 🌟 휴대폰 번호(FileToSheet)만 연동되어 있고 Google 계정이 아직 미연동된 경우,
                // 사용자가 언제든 Google 로그인 버튼을 보고 추가로 연결할 수 있도록 Google 연동 컨트롤만 노출 유지
                if (!hasGoogle) {
                    binding.layoutUnpairedControls.visibility = View.VISIBLE
                    binding.btnPhoneSignIn.visibility = if (hasFts) View.GONE else View.VISIBLE
                    binding.layoutLegacyPairingControls.visibility = View.VISIBLE
                } else {
                    binding.layoutUnpairedControls.visibility = View.GONE
                    binding.btnPhoneSignIn.visibility = View.VISIBLE
                    binding.layoutLegacyPairingControls.visibility = View.VISIBLE
                }

                // 💰 시트봇 토큰 지갑 갱신 (구글 계정 기준)
                if (card.isTokenWalletInitialized) {
                    if (!email.isNullOrBlank() && hasGoogle) {
                        card.tokenWalletCardController.loadWalletBalance(email)
                    } else {
                        card.tokenWalletCardController.updateUnlinkedState()
                    }
                }

                // ⚡ 파투(FileToSheet) 토큰 지갑 갱신 (휴대폰 번호 기준)
                if (card.isFtsTokenWalletInitialized) {
                    if (!ftsPhone.isNullOrBlank()) {
                        card.ftsTokenWalletCardController.loadWalletBalance(ftsPhone)
                    } else {
                        card.ftsTokenWalletCardController.updateUnlinkedState()
                    }
                }

                if (!email.isNullOrBlank() && hasGoogle) {
                    if (card.isCallRecordInitialized) {
                        card.callRecordCardController.refreshVoiceProfileStatus(email)
                    }
                }
            } else {
                binding.layoutUnlinkZone.visibility = View.GONE
                binding.layoutUnpairedControls.visibility = View.VISIBLE
                binding.btnPhoneSignIn.visibility = View.VISIBLE
                binding.layoutLegacyPairingControls.visibility = View.VISIBLE
                if (card.isTokenWalletInitialized) {
                    card.tokenWalletCardController.updateUnlinkedState()
                }
                if (card.isFtsTokenWalletInitialized) {
                    card.ftsTokenWalletCardController.updateUnlinkedState()
                }
            }
        }

        checkAppUpdateBadge()

        if (::cardDrawerController.isInitialized) {
            cardDrawerController.applyCardVisibilityAndOrder()
            cardDrawerController.refreshDrawerList()
        }
    }

    fun enterAodMode() = aodModeController.enterAodMode()
    fun exitAodMode() = aodModeController.exitAodMode()

    fun updateCardCollapseState(container: View, toggleBtn: View, isHidden: Boolean) =
        cardAccordionController.updateCardCollapseState(container, toggleBtn, isHidden)

    fun refreshAllCardsCollapseState() =
        cardAccordionController.refreshAllCardsCollapseState()

    fun setupCardCollapseExpandListeners() =
        cardAccordionController.setupCardCollapseExpandListeners()

    fun checkAppUpdateBadge() =
        appUpdateController.checkAppUpdateBadge()

    fun addLogItem(sender: String, body: String, success: Boolean) =
        localLogViewController.addLogItem(sender, body, success)

    fun updateLogCount() =
        localLogViewController.updateLogCount()

    fun checkPermissions() =
        permissionController.checkPermissions()

    fun handleSharedIntent(intent: Intent?) =
        sharedIntentRouter.handleSharedIntent(intent)

    fun preloadActiveSheetUrls(force: Boolean = false) {
        if (::sheetActionController.isInitialized) {
            sheetActionController.preloadActiveSheetUrls(force)
        }
    }

    fun showOpenSheetChooserDialog(sheetType: String, defaultTitle: String) =
        sheetActionController.showOpenSheetChooserDialog(sheetType, defaultTitle)

    fun provisionSheetAsync(sheetType: String, sheetTitle: String, folderName: String? = null) =
        sheetActionController.provisionSheetAsync(sheetType, sheetTitle, folderName)

    fun openExternalUrl(url: String) =
        sheetActionController.openExternalUrl(url)

    fun openDriveFolder(sheetType: String, defaultFolderName: String) =
        sheetActionController.openDriveFolder(sheetType, defaultFolderName)

    fun getAppVersionName(): String =
        appUpdateController.getAppVersionName()

    fun checkAndLaunchContactPicker(targetType: String) =
        targetFilterController.checkAndLaunchContactPicker(targetType)

    fun updateTargetBadges() =
        targetFilterController.updateTargetBadges()

    fun showTargetManageDialog(dialogTitle: String, editText: EditText, targetType: String) =
        targetFilterController.showTargetManageDialog(dialogTitle, editText, targetType)

    fun checkAndRequestAllFilesAccess(onGranted: (() -> Unit)? = null) =
        permissionController.checkAndRequestAllFilesAccess(onGranted)
}
