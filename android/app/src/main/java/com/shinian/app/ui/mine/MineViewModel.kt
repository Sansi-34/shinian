package com.shinian.app.ui.mine

import android.content.Context
import android.content.Intent
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.shinian.app.AppContainer
import com.shinian.app.core.preferences.AiEngineMode
import com.shinian.app.core.preferences.LiquidGlassStyle
import com.shinian.app.core.preferences.MbtiType
import com.shinian.app.core.preferences.PersonaProfile
import com.shinian.app.core.preferences.UserSettings
import com.shinian.app.core.preferences.VoiceEngineMode
import com.shinian.app.core.security.BiometricCapability
import com.shinian.app.core.security.BiometricLockHelper
import com.shinian.app.data.local.SyncConflictEntity
import com.shinian.app.data.local.SyncOutboxEntity
import com.shinian.app.data.local.WorkspaceArchiveEntity
import com.shinian.app.data.sync.OfflineMergeScope
import com.shinian.app.widget.ShinianQuickCaptureWidgetProvider
import com.shinian.app.widget.ShinianTodayWidgetProvider
import com.shinian.app.widget.ShinianWidgetManager
import com.shinian.app.data.remote.ServerAiSettingsResponse
import com.shinian.app.data.repository.ServerDiagnostic
import com.shinian.app.ui.theme.ThemeMode
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

data class PersonalGrowthStats(
    val activeThoughts: Int = 0,
    val totalAttempts: Int = 0,
    val doneAttempts: Int = 0,
    val activeSchedules: Int = 0,
    val pendingSyncCount: Int = 0,
)

enum class FirstSyncAction {
    ENABLE_AUTO_SYNC,
    RUN_SYNC_NOW,
}

data class MineUiState(
    val isBusy: Boolean = false,
    val feedbackMessage: String? = null,
    val isErrorFeedback: Boolean = false,
    val serverDiagnostic: ServerDiagnostic? = null,
    val pendingFirstSyncAction: FirstSyncAction? = null,
    val offlineMergeScope: OfflineMergeScope? = null,
    // 大模型 API 配置状态
    val discoveredModels: List<String> = emptyList(),
    val isTestingAi: Boolean = false,
    val isDiscoveringModels: Boolean = false,
    val aiFeedback: String? = null,
    val isAiError: Boolean = false,
    val serverAiSettings: ServerAiSettingsResponse? = null,
)

@Serializable
private data class ExportPayload(
    val exportedAt: Long,
    val app: String = "SHINIAN Android",
    val note: String = "不含任何密码、登录会话、AI 密钥或同步令牌",
    val captureCount: Int,
    val attemptCount: Int,
    val scheduleCount: Int,
    val topicCount: Int,
    val captures: List<ExportCapture>,
    val attempts: List<ExportAttempt>,
    val schedules: List<ExportSchedule>,
    val topics: List<ExportTopic>,
)

@Serializable
private data class ExportCapture(val id: String, val rawText: String, val revision: Int, val createdAt: Long, val archivedAt: Long?)

@Serializable
private data class ExportAttempt(val id: String, val captureId: String?, val step: String, val state: String, val resultText: String?, val outcome: String?, val updatedAt: Long)

@Serializable
private data class ExportSchedule(val id: String, val title: String, val category: String, val startsAt: Long, val endsAt: Long, val status: String, val note: String?)

@Serializable
private data class ExportTopic(val id: String, val title: String, val description: String?, val updatedAt: Long)

class MineViewModel(
    private val container: AppContainer,
) : ViewModel() {
    val settings: StateFlow<UserSettings> = container.authRepository.settingsFlow
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), UserSettings())

    val stats: StateFlow<PersonalGrowthStats> = combine(
        container.database.captureDao().observeActiveCount(),
        container.database.attemptDao().observeTotalCount(),
        container.database.attemptDao().observeDoneCount(),
        container.database.scheduleDao().observeActiveCount(),
        container.database.syncDao().observePendingOutboxCount(),
    ) { thoughts, attempts, done, schedules, pending ->
        PersonalGrowthStats(thoughts, attempts, done, schedules, pending)
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), PersonalGrowthStats())

    val conflicts: StateFlow<List<SyncConflictEntity>> = container.database.syncDao()
        .observeUnresolvedConflicts()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), emptyList())

    val outboxItems: StateFlow<List<SyncOutboxEntity>> = container.database.syncDao()
        .observeAllOutbox()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), emptyList())

    val failedOutboxCount: StateFlow<Int> = container.database.syncDao()
        .observeFailedOutboxCount()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), 0)

    val workspaceArchives: StateFlow<List<WorkspaceArchiveEntity>> = container.database.syncDao()
        .observeWorkspaceArchives()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), emptyList())

    private val _uiState = MutableStateFlow(MineUiState())
    val uiState: StateFlow<MineUiState> = _uiState.asStateFlow()

    fun setThemeMode(mode: ThemeMode) {
        viewModelScope.launch { container.authRepository.setThemeMode(mode) }
    }

    fun setLiquidGlassStyle(style: LiquidGlassStyle) {
        viewModelScope.launch {
            container.preferences.setLiquidGlassStyle(style)
            postFeedback("液态玻璃质感已切换为：${style.label}")
        }
    }

    fun setScheduleReminder(enabled: Boolean) {
        viewModelScope.launch {
            container.authRepository.setScheduleReminderEnabled(enabled)
            postFeedback(if (enabled) "已开启日程提前 10 分钟通知提醒" else "已关闭日程提醒")
        }
    }

    fun setBiometricLockEnabled(enabled: Boolean) {
        viewModelScope.launch {
            container.preferences.setBiometricLockEnabled(enabled)
            ShinianWidgetManager.refreshAll()
            postFeedback(
                if (enabled) "已开启指纹 / 面容隐私锁，同时启用多任务防窥与桌面小组件脱敏"
                else "已关闭生物识别隐私锁"
            )
        }
    }

    fun setBiometricLockTimeout(seconds: Int) {
        viewModelScope.launch {
            container.preferences.setBiometricLockTimeout(seconds)
            val label = when (seconds) {
                0 -> "切出立即锁定"
                300 -> "离开 5 分钟后锁定"
                else -> "离开 1 分钟后锁定"
            }
            postFeedback("隐私锁延时已设为：$label")
        }
    }

    fun checkBiometricCapability(context: Context): BiometricCapability =
        BiometricLockHelper.checkCapability(context)

    fun postPrivacyNotice(message: String, isError: Boolean = false) {
        postFeedback(message, isError = isError)
    }

    fun pinTodayWidget(context: Context) {
        val res = ShinianWidgetManager.requestPinWidget(context, ShinianTodayWidgetProvider::class.java)
        res.onSuccess { postFeedback(it) }
            .onFailure { postFeedback(it.message ?: "请长按桌面手动添加小组件", isError = true) }
    }

    fun pinQuickCaptureWidget(context: Context) {
        val res = ShinianWidgetManager.requestPinWidget(context, ShinianQuickCaptureWidgetProvider::class.java)
        res.onSuccess { postFeedback(it) }
            .onFailure { postFeedback(it.message ?: "请长按桌面手动添加小组件", isError = true) }
    }

    // ---------- MBTI 与个人习惯 DIY ----------

    fun updatePersona(profile: PersonaProfile, feedback: String? = null) {
        viewModelScope.launch {
            container.preferences.savePersonaProfile(profile)
            ShinianWidgetManager.refreshAll()
            if (!feedback.isNullOrBlank()) {
                postFeedback(feedback)
            }
        }
    }

    fun applyMbtiPreset(mbti: MbtiType) {
        viewModelScope.launch {
            val current = settings.value.persona
            val updated = PersonaProfile.applyMbtiPreset(current, mbti)
            container.preferences.savePersonaProfile(updated)
            ShinianWidgetManager.refreshAll()
            postFeedback("已为你套用 ${mbti.code}（${mbti.title}）推荐习惯与配色，仍可继续自由微调")
        }
    }

    fun resetPersonaProfile() {
        viewModelScope.launch {
            container.preferences.savePersonaProfile(PersonaProfile())
            postFeedback("已恢复拾念默认个性与首页布局")
        }
    }

    fun switchToOffline() {
        viewModelScope.launch {
            container.authRepository.switchToOfflineMode()
            _uiState.update { it.copy(serverDiagnostic = null) }
            postFeedback("已切换为独立离线模式，所有数据仅保存在本机")
        }
    }

    fun switchToLinked() {
        viewModelScope.launch {
            container.authRepository.switchToLinkedMode()
        }
    }

    fun testConnection(serverUrl: String, onUrlNormalized: (String) -> Unit = {}) {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true, feedbackMessage = null) }
            val diag = container.authRepository.testServerConnection(serverUrl)
            if (diag.resolvedUrl.isNotBlank()) {
                onUrlNormalized(diag.resolvedUrl)
            }
            _uiState.update {
                it.copy(
                    isBusy = false,
                    serverDiagnostic = diag,
                )
            }
        }
    }

    fun login(
        serverUrl: String,
        username: String,
        password: String,
        onSuccess: (String) -> Unit = {},
    ) {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true, feedbackMessage = null) }
            val (result, diag) = container.authRepository.login(serverUrl, username, password)
            if (result.isSuccess) {
                container.todayRepository.refreshFromRemote()
                onSuccess(diag.resolvedUrl)
            }
            _uiState.update {
                it.copy(
                    isBusy = false,
                    serverDiagnostic = diag,
                )
            }
        }
    }

    fun checkSession() {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true) }
            val result = container.authRepository.checkSession()
            _uiState.update { it.copy(isBusy = false) }
            result.onSuccess { session ->
                postFeedback("会话有效：当前已登录 ${session.username}")
            }.onFailure { e ->
                postFeedback(e.message ?: "会话无效或已过期", isError = true)
            }
        }
    }

    fun logout() {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true) }
            container.authRepository.logout()
            _uiState.update { it.copy(isBusy = false, serverDiagnostic = null) }
            postFeedback("已安全退出当前服务端会话")
        }
    }

    fun redeemPairingCode(
        rawCode: String,
        deviceName: String,
        onRedeemed: () -> Unit = {},
    ) {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true, feedbackMessage = null) }
            val result = container.authRepository.redeemPairingCode(rawCode, deviceName)
            _uiState.update { it.copy(isBusy = false) }
            result.onSuccess { binding ->
                onRedeemed()
                postFeedback(
                    "配对绑定成功：工作空间 ${binding.workspaceId}（设备：${binding.tokenName}）。" +
                        "同步开关保持关闭，请确认首次合并范围后再开启。"
                )
            }.onFailure { e ->
                postFeedback(e.message ?: "一次性配对码兑换失败", isError = true)
            }
        }
    }

    fun saveSyncToken(rawToken: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true) }
            val result = container.authRepository.saveSyncToken(rawToken)
            _uiState.update { it.copy(isBusy = false) }
            result.onSuccess { msg ->
                postFeedback(msg)
            }.onFailure { e ->
                postFeedback(e.message ?: "保存令牌失败", isError = true)
            }
        }
    }

    fun testSyncToken() {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true) }
            val result = container.authRepository.testSyncToken()
            _uiState.update { it.copy(isBusy = false) }
            result.onSuccess { msg -> postFeedback(msg) }
                .onFailure { e -> postFeedback(e.message ?: "令牌验证失败", isError = true) }
        }
    }

    fun setSyncEnabled(enabled: Boolean) {
        viewModelScope.launch {
            if (enabled && !settings.value.syncFirstConfirmDone) {
                val scope = container.authRepository.inspectOfflineMergeScope()
                _uiState.update {
                    it.copy(
                        pendingFirstSyncAction = FirstSyncAction.ENABLE_AUTO_SYNC,
                        offlineMergeScope = scope,
                    )
                }
                return@launch
            }
            val result = container.authRepository.setSyncEnabled(enabled, confirmedFirstSync = settings.value.syncFirstConfirmDone)
            result.onSuccess {
                postFeedback(if (enabled) "已开启多端增量同步（支持后台周期同步）" else "已暂停多端增量同步，不会自动上传本地数据")
            }.onFailure { e ->
                postFeedback(e.message ?: "无法切换同步开关", isError = true)
            }
        }
    }

    fun syncNow() {
        viewModelScope.launch {
            if (!settings.value.syncFirstConfirmDone) {
                val scope = container.authRepository.inspectOfflineMergeScope()
                _uiState.update {
                    it.copy(
                        pendingFirstSyncAction = FirstSyncAction.RUN_SYNC_NOW,
                        offlineMergeScope = scope,
                    )
                }
                return@launch
            }
            _uiState.update { it.copy(isBusy = true) }
            val outcome = container.authRepository.runSyncNow(confirmedFirstSync = true)
            _uiState.update { it.copy(isBusy = false) }
            postFeedback(outcome.message, isError = !outcome.ok)
        }
    }

    fun confirmFirstSyncDialog() {
        val action = _uiState.value.pendingFirstSyncAction ?: return
        _uiState.update { it.copy(pendingFirstSyncAction = null, offlineMergeScope = null) }
        viewModelScope.launch {
            when (action) {
                FirstSyncAction.ENABLE_AUTO_SYNC -> {
                    val res = container.authRepository.setSyncEnabled(enabled = true, confirmedFirstSync = true)
                    res.onSuccess {
                        postFeedback("已确认首次同步范围并开启双向增量同步")
                    }.onFailure { e ->
                        postFeedback(e.message ?: "开启同步失败", isError = true)
                    }
                }
                FirstSyncAction.RUN_SYNC_NOW -> {
                    _uiState.update { it.copy(isBusy = true) }
                    val outcome = container.authRepository.runSyncNow(confirmedFirstSync = true)
                    _uiState.update { it.copy(isBusy = false) }
                    postFeedback(outcome.message, isError = !outcome.ok)
                }
            }
        }
    }

    fun dismissFirstSyncDialog() {
        _uiState.update { it.copy(pendingFirstSyncAction = null, offlineMergeScope = null) }
    }

    fun retryFailedOutbox() {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true) }
            val outcome = container.authRepository.retryFailedOutboxAndSync()
            _uiState.update { it.copy(isBusy = false) }
            postFeedback(outcome.message, isError = !outcome.ok)
        }
    }

    fun restoreWorkspaceArchive(archiveId: String) {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true) }
            val res = container.authRepository.restoreWorkspaceArchive(archiveId)
            _uiState.update { it.copy(isBusy = false) }
            res.onSuccess { count ->
                postFeedback("已安全取回旧工作空间草稿共 $count 条，已加入本机待同步队列")
            }.onFailure { e ->
                postFeedback(e.message ?: "取回草稿失败", isError = true)
            }
        }
    }

    fun resolveConflict(conflictId: String) {
        viewModelScope.launch {
            container.database.syncDao().resolveConflict(conflictId)
            postFeedback("已标记该同步冲突为已阅")
        }
    }

    // ---------- 手机端大模型 API 配置 ----------

    fun saveAiConfig(
        engineMode: AiEngineMode,
        configName: String,
        baseUrl: String,
        modelId: String,
        apiKeyInput: String?,
        injectLocalContext: Boolean,
        onSaved: () -> Unit = {},
    ) {
        viewModelScope.launch {
            _uiState.update { it.copy(isTestingAi = true, aiFeedback = null) }
            val result = container.companionRepository.saveAiConfig(
                engineMode = engineMode,
                configName = configName,
                rawBaseUrl = baseUrl,
                modelId = modelId,
                rawApiKey = apiKeyInput,
                injectLocalContext = injectLocalContext,
            )
            _uiState.update {
                it.copy(
                    isTestingAi = false,
                    aiFeedback = result.getOrElse { err -> err.message ?: "保存失败" },
                    isAiError = result.isFailure,
                )
            }
            if (result.isSuccess) onSaved()
        }
    }

    fun discoverAiModels(baseUrl: String, apiKeyInput: String?) {
        viewModelScope.launch {
            _uiState.update { it.copy(isDiscoveringModels = true, aiFeedback = null) }
            val res = container.companionRepository.discoverDirectModels(baseUrl, apiKeyInput)
            _uiState.update { state ->
                res.fold(
                    onSuccess = { models ->
                        state.copy(
                            isDiscoveringModels = false,
                            discoveredModels = models,
                            aiFeedback = "已拉取 ${models.size} 个可用模型，轻点下方芯片即可选用",
                            isAiError = false,
                        )
                    },
                    onFailure = { e ->
                        state.copy(
                            isDiscoveringModels = false,
                            aiFeedback = e.message ?: "拉取模型列表失败",
                            isAiError = true,
                        )
                    },
                )
            }
        }
    }

    fun testAiConnection(baseUrl: String, modelId: String, apiKeyInput: String?) {
        viewModelScope.launch {
            _uiState.update { it.copy(isTestingAi = true, aiFeedback = null) }
            val res = container.companionRepository.testDirectConnection(baseUrl, modelId, apiKeyInput)
            _uiState.update { state ->
                state.copy(
                    isTestingAi = false,
                    aiFeedback = res.getOrElse { e -> e.message ?: "测试连接失败" },
                    isAiError = res.isFailure,
                )
            }
        }
    }

    fun loadServerAiSettings() {
        viewModelScope.launch {
            val res = container.companionRepository.fetchServerAiSettings()
            res.onSuccess { serverCfg ->
                _uiState.update { it.copy(serverAiSettings = serverCfg) }
            }
        }
    }

    fun syncAiConfigToServer(configName: String, baseUrl: String, modelId: String, apiKeyInput: String?) {
        viewModelScope.launch {
            _uiState.update { it.copy(isTestingAi = true, aiFeedback = null) }
            val res = container.companionRepository.pushConfigToServerAi(configName, baseUrl, modelId, apiKeyInput)
            _uiState.update { state ->
                res.fold(
                    onSuccess = { cfg ->
                        state.copy(
                            isTestingAi = false,
                            serverAiSettings = cfg,
                            aiFeedback = "已同步保存到拾念服务端 AI 设置（${cfg.modelId.orEmpty()}）",
                            isAiError = false,
                        )
                    },
                    onFailure = { e ->
                        state.copy(
                            isTestingAi = false,
                            aiFeedback = e.message ?: "同步到服务端失败",
                            isAiError = true,
                        )
                    },
                )
            }
        }
    }

    fun clearAiFeedback() {
        _uiState.update { it.copy(aiFeedback = null) }
    }

    fun saveVoiceSttConfig(
        mode: VoiceEngineMode,
        baseUrl: String,
        modelId: String,
        apiKeyInput: String?,
        onSaved: () -> Unit = {},
    ) {
        viewModelScope.launch {
            container.preferences.saveVoiceSttConfig(
                mode = mode,
                rawBaseUrl = baseUrl,
                modelId = modelId,
                rawApiKey = apiKeyInput,
            )
            _uiState.update {
                it.copy(
                    aiFeedback = "语音速记配置已保存（${mode.label} · ${modelId.trim().ifBlank { "SenseVoiceSmall" }}）",
                    isAiError = false,
                )
            }
            onSaved()
        }
    }

    fun clearDiagnostic() {
        _uiState.update { it.copy(serverDiagnostic = null) }
    }

    fun exportLocalDataAsShareIntent(context: Context) {
        viewModelScope.launch {
            _uiState.update { it.copy(isBusy = true) }
            val result = runCatching {
                val captures = container.database.captureDao().getAllOnce()
                val attempts = container.database.attemptDao().getAllOnce()
                val schedules = container.database.scheduleDao().getAllOnce()
                val topics = container.database.topicDao().getAllOnce()
                val payload = ExportPayload(
                    exportedAt = System.currentTimeMillis(),
                    captureCount = captures.size,
                    attemptCount = attempts.size,
                    scheduleCount = schedules.size,
                    topicCount = topics.size,
                    captures = captures.map { ExportCapture(it.id, it.rawText, it.revision, it.createdAt, it.archivedAt) },
                    attempts = attempts.map { ExportAttempt(it.id, it.captureId, it.step, it.state, it.resultText, it.outcome, it.updatedAt) },
                    schedules = schedules.map { ExportSchedule(it.id, it.title, it.category, it.startsAt, it.endsAt, it.status, it.note) },
                    topics = topics.map { ExportTopic(it.id, it.title, it.description, it.updatedAt) },
                )
                val pretty = Json { prettyPrint = true; encodeDefaults = true }
                pretty.encodeToString(payload)
            }
            _uiState.update { it.copy(isBusy = false) }
            result.onSuccess { jsonText ->
                val shareIntent = Intent(Intent.ACTION_SEND).apply {
                    type = "application/json"
                    putExtra(Intent.EXTRA_SUBJECT, "拾念 SHINIAN 本地数据备份")
                    putExtra(Intent.EXTRA_TEXT, jsonText)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(Intent.createChooser(shareIntent, "导出拾念本地 JSON 数据"))
                postFeedback("已生成纯业务 JSON 备份（不含任何密码、AI 密钥或令牌）")
            }.onFailure { e ->
                postFeedback("导出失败：${e.message}", isError = true)
            }
        }
    }

    fun clearFeedback() {
        _uiState.update { it.copy(feedbackMessage = null) }
    }

    private fun postFeedback(msg: String, isError: Boolean = false) {
        _uiState.update { it.copy(feedbackMessage = msg, isErrorFeedback = isError) }
    }

    companion object {
        fun factory(container: AppContainer) = object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T = MineViewModel(container) as T
        }
    }
}
