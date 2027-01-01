package com.shinian.app.ui.navigation

import android.net.Uri
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import com.shinian.app.AppContainer
import com.shinian.app.LaunchShortcutAction
import com.shinian.app.core.focus.FocusPhase
import com.shinian.app.core.focus.FocusTimerEngine
import com.shinian.app.ui.companion.CompanionScreen
import com.shinian.app.ui.companion.CompanionViewModel
import com.shinian.app.ui.companion.MemoriesScreen
import com.shinian.app.ui.components.FloatingFocusBanner
import com.shinian.app.ui.components.FocusTimerSheet
import com.shinian.app.ui.components.LocalLiquidBackdrop
import com.shinian.app.ui.components.MainTab
import com.shinian.app.ui.components.QuickCaptureSheet
import com.shinian.app.ui.components.ShinianBottomNavBar
import com.shinian.app.ui.components.liquidBackdropSource
import com.shinian.app.ui.components.rememberLiquidBackdropState
import com.shinian.app.ui.explore.CaptureDetailScreen
import com.shinian.app.ui.explore.ExploreScreen
import com.shinian.app.ui.explore.ExploreViewModel
import com.shinian.app.ui.mine.AiModelConfigScreen
import com.shinian.app.ui.mine.GeneralPrivacyScreen
import com.shinian.app.ui.mine.MineScreen
import com.shinian.app.ui.mine.MineViewModel
import com.shinian.app.ui.mine.PersonaDiyScreen
import com.shinian.app.ui.mine.ServerConfigScreen
import com.shinian.app.ui.schedule.ScheduleScreen
import com.shinian.app.ui.schedule.ScheduleViewModel
import com.shinian.app.ui.theme.ShinianTheme
import com.shinian.app.ui.today.TodayScreen
import com.shinian.app.ui.today.TodayViewModel
import kotlinx.coroutines.launch

object Routes {
    const val TODAY = "today"
    const val SCHEDULE = "schedule"
    const val EXPLORE = "explore"
    const val MINE = "mine"
    const val CAPTURE_DETAIL = "capture/{captureId}"
    const val SERVER_CONFIG = "server_config"
    const val AI_CONFIG = "ai_config"
    const val PERSONA_DIY = "persona_diy"
    const val PRIVACY_GENERAL = "privacy_general"
    const val COMPANION = "companion"
    const val MEMORIES = "memories"

    fun captureDetail(id: String) = "capture/$id"
}

@Composable
fun ShinianRootScaffold(
    container: AppContainer,
    incomingSharedText: String?,
    onSharedTextConsumed: () -> Unit,
    incomingSharedImageUri: Uri? = null,
    onSharedImageConsumed: () -> Unit = {},
    pendingShortcut: LaunchShortcutAction? = null,
    onShortcutConsumed: () -> Unit = {},
) {
    val navController = rememberNavController()
    val backStackEntry by navController.currentBackStackEntryAsState()
    val currentRoute = backStackEntry?.destination?.route
    val snackbarHostState = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()

    var showQuickCapture by remember { mutableStateOf(false) }
    var quickCaptureInitialText by remember { mutableStateOf<String?>(null) }
    var quickCaptureInitialImageUri by remember { mutableStateOf<Uri?>(null) }
    var autoStartVoice by remember { mutableStateOf(false) }

    // 专注心流计时器浮层状态
    val focusState by FocusTimerEngine.state.collectAsStateWithLifecycle()
    val settings by container.authRepository.settingsFlow
        .collectAsStateWithLifecycle(initialValue = com.shinian.app.core.preferences.UserSettings())
    var showFocusSheet by remember { mutableStateOf(false) }
    var focusPresetTitle by remember { mutableStateOf("深度专注") }
    var focusPresetAttemptId by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(incomingSharedText) {
        if (!incomingSharedText.isNullOrBlank()) {
            quickCaptureInitialText = incomingSharedText
            quickCaptureInitialImageUri = null
            autoStartVoice = false
            showQuickCapture = true
            onSharedTextConsumed()
        }
    }

    LaunchedEffect(incomingSharedImageUri) {
        if (incomingSharedImageUri != null) {
            quickCaptureInitialImageUri = incomingSharedImageUri
            quickCaptureInitialText = null
            autoStartVoice = false
            showQuickCapture = true
            onSharedImageConsumed()
        }
    }

    LaunchedEffect(pendingShortcut) {
        when (pendingShortcut) {
            LaunchShortcutAction.QUICK_CAPTURE -> {
                quickCaptureInitialText = null
                autoStartVoice = false
                showQuickCapture = true
                onShortcutConsumed()
            }
            LaunchShortcutAction.VOICE_CAPTURE -> {
                quickCaptureInitialText = null
                autoStartVoice = true
                showQuickCapture = true
                onShortcutConsumed()
            }
            LaunchShortcutAction.OPEN_COMPANION -> {
                navController.navigate(Routes.COMPANION) {
                    launchSingleTop = true
                }
                onShortcutConsumed()
            }
            null -> Unit
        }
    }

    val todayVm: TodayViewModel = viewModel(factory = TodayViewModel.factory(container))
    val scheduleVm: ScheduleViewModel = viewModel(factory = ScheduleViewModel.factory(container))
    val exploreVm: ExploreViewModel = viewModel(factory = ExploreViewModel.factory(container))
    val mineVm: MineViewModel = viewModel(factory = MineViewModel.factory(container))
    val companionVm: CompanionViewModel = viewModel(factory = CompanionViewModel.factory(container))

    val showBottomBar = currentRoute in setOf(Routes.TODAY, Routes.SCHEDULE, Routes.EXPLORE, Routes.MINE)
    val rootBackdrop = rememberLiquidBackdropState()

    fun switchTab(tab: MainTab) {
        navController.navigate(tab.route) {
            popUpTo(navController.graph.findStartDestination().id) {
                saveState = true
            }
            launchSingleTop = true
            restoreState = true
        }
    }

    CompositionLocalProvider(LocalLiquidBackdrop provides rootBackdrop) {
        Box(modifier = Modifier.fillMaxSize()) {
            // 底层内容子树：由 liquidBackdropSource 实时采集，供悬浮液态玻璃底栏采样折射
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .liquidBackdropSource(rootBackdrop),
            ) {
                Scaffold(
                    containerColor = ShinianTheme.colors.background,
                    snackbarHost = {
                        SnackbarHost(
                            hostState = snackbarHostState,
                            modifier = Modifier.padding(bottom = if (showBottomBar) 90.dp else 12.dp),
                        )
                    },
                ) { _ ->
                    Box(modifier = Modifier.fillMaxSize()) {
                        NavHost(
                            navController = navController,
                            startDestination = Routes.TODAY,
                            enterTransition = { fadeIn(tween(180)) },
                            exitTransition = { fadeOut(tween(150)) },
                        ) {
                            composable(Routes.TODAY) {
                                TodayScreen(
                                    viewModel = todayVm,
                                    onOpenCompanion = { navController.navigate(Routes.COMPANION) },
                                    onOpenScheduleTab = { switchTab(MainTab.SCHEDULE) },
                                    onOpenExploreTab = { switchTab(MainTab.EXPLORE) },
                                    onOpenCaptureDetail = { id -> navController.navigate(Routes.captureDetail(id)) },
                                    onOpenServerConfig = { navController.navigate(Routes.SERVER_CONFIG) },
                                    onOpenQuickCapture = {
                                        quickCaptureInitialText = null
                                        quickCaptureInitialImageUri = null
                                        showQuickCapture = true
                                    },
                                    onOpenFocusTimer = { title, attemptId ->
                                        focusPresetTitle = title
                                        focusPresetAttemptId = attemptId
                                        showFocusSheet = true
                                    },
                                )
                            }

                            composable(Routes.SCHEDULE) {
                                ScheduleScreen(viewModel = scheduleVm)
                            }

                            composable(Routes.EXPLORE) {
                                ExploreScreen(
                                    viewModel = exploreVm,
                                    onOpenCaptureDetail = { id -> navController.navigate(Routes.captureDetail(id)) },
                                    onOpenQuickCapture = {
                                        quickCaptureInitialText = null
                                        showQuickCapture = true
                                    },
                                )
                            }

                            composable(Routes.MINE) {
                                MineScreen(
                                    viewModel = mineVm,
                                    onOpenServerConfig = { navController.navigate(Routes.SERVER_CONFIG) },
                                    onOpenAiConfig = { navController.navigate(Routes.AI_CONFIG) },
                                    onOpenPersonaDiy = { navController.navigate(Routes.PERSONA_DIY) },
                                    onOpenCompanion = { navController.navigate(Routes.COMPANION) },
                                    onOpenPrivacyGeneral = { navController.navigate(Routes.PRIVACY_GENERAL) },
                                )
                            }

                            composable(
                                route = Routes.CAPTURE_DETAIL,
                                arguments = listOf(navArgument("captureId") { type = NavType.StringType }),
                            ) { entry ->
                                val captureId = entry.arguments?.getString("captureId").orEmpty()
                                CaptureDetailScreen(
                                    captureId = captureId,
                                    viewModel = exploreVm,
                                    onBack = { navController.popBackStack() },
                                )
                            }

                            composable(Routes.SERVER_CONFIG) {
                                ServerConfigScreen(
                                    viewModel = mineVm,
                                    onBack = { navController.popBackStack() },
                                )
                            }

                            composable(Routes.AI_CONFIG) {
                                AiModelConfigScreen(
                                    viewModel = mineVm,
                                    onBack = { navController.popBackStack() },
                                    onOpenServerConfig = { navController.navigate(Routes.SERVER_CONFIG) },
                                )
                            }

                            composable(Routes.PERSONA_DIY) {
                                PersonaDiyScreen(
                                    viewModel = mineVm,
                                    onBack = { navController.popBackStack() },
                                )
                            }

                            composable(Routes.PRIVACY_GENERAL) {
                                GeneralPrivacyScreen(
                                    viewModel = mineVm,
                                    onBack = { navController.popBackStack() },
                                )
                            }

                            composable(Routes.COMPANION) {
                                CompanionScreen(
                                    viewModel = companionVm,
                                    onBack = { navController.popBackStack() },
                                    onOpenAiConfig = { navController.navigate(Routes.AI_CONFIG) },
                                    onOpenMemories = { navController.navigate(Routes.MEMORIES) },
                                )
                            }

                            composable(Routes.MEMORIES) {
                                MemoriesScreen(
                                    viewModel = companionVm,
                                    onBack = { navController.popBackStack() },
                                )
                            }
                        }
                    }
                }
            }

            // 顶部悬浮迷你专注胶囊（仅在计时运行/暂停/完成时优雅出现）
            if (focusState.phase != FocusPhase.IDLE && !showFocusSheet) {
                FloatingFocusBanner(
                    state = focusState,
                    onClick = { showFocusSheet = true },
                    modifier = Modifier
                        .align(androidx.compose.ui.Alignment.TopStart)
                        .windowInsetsPadding(WindowInsets.statusBars)
                        .padding(start = 16.dp, top = 10.dp),
                )
            }

            // iOS 26 真·悬浮液态玻璃底栏：独立于 backdropSource 之上，实时采样并折射背后滚动内容
            if (showBottomBar) {
                ShinianBottomNavBar(
                    currentRoute = currentRoute,
                    onSelectTab = { switchTab(it) },
                    onQuickCaptureClick = {
                        quickCaptureInitialText = null
                        quickCaptureInitialImageUri = null
                        showQuickCapture = true
                    },
                    modifier = Modifier.align(androidx.compose.ui.Alignment.BottomCenter),
                )
            }
        }
    }

    if (showFocusSheet) {
        FocusTimerSheet(
            container = container,
            initialTitle = focusPresetTitle,
            initialDurationMinutes = settings.persona.focusDurationMinutes,
            linkedAttemptId = focusPresetAttemptId,
            onDismiss = { showFocusSheet = false },
            onCompletedMessage = { msg ->
                scope.launch { snackbarHostState.showSnackbar(msg) }
            },
        )
    }

    if (showQuickCapture) {
        QuickCaptureSheet(
            container = container,
            initialSharedText = quickCaptureInitialText,
            initialSharedImageUri = quickCaptureInitialImageUri,
            autoStartVoice = autoStartVoice,
            onDismiss = {
                showQuickCapture = false
                quickCaptureInitialText = null
                quickCaptureInitialImageUri = null
                autoStartVoice = false
            },
            onSaved = { msg ->
                showQuickCapture = false
                quickCaptureInitialText = null
                quickCaptureInitialImageUri = null
                autoStartVoice = false
                scope.launch { snackbarHostState.showSnackbar(msg) }
            },
            onOpenVoiceSettings = {
                navController.navigate(Routes.AI_CONFIG)
            },
        )
    }
}
