package com.shinian.app.ui.companion

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.shinian.app.AppContainer
import com.shinian.app.core.preferences.UserSettings
import com.shinian.app.data.local.CompanionConversationEntity
import com.shinian.app.data.local.PersonalMemoryEntity
import com.shinian.app.data.remote.AssistDraftDto
import com.shinian.app.data.remote.DailyPlanProposalDto
import com.shinian.app.data.repository.CompanionStreamEvent
import com.shinian.app.data.repository.EditableDailyPlanItem
import com.shinian.app.data.repository.MemoryKind
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.flatMapLatest
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.util.UUID

data class ChatMessage(
    val id: String = UUID.randomUUID().toString(),
    val role: String, // user | assistant
    val text: String,
    val modelInfo: String? = null,
    val isStreaming: Boolean = false,
)

data class EditableDraftConfirmation(
    val captureText: String,
    val steps: List<String>,
)

data class MemoryDraftConfirmation(
    val content: String,
    val kind: MemoryKind = MemoryKind.PREFERENCE,
    val sourceRef: String = "mobile:companion",
)

private data class StreamingOverlay(
    val conversationId: String,
    val text: String,
    val modelInfo: String?,
)

data class CompanionUiState(
    val isStreaming: Boolean = false,
    val isRefreshingConversations: Boolean = false,
    val isProposingPlan: Boolean = false,
    val isCommittingPlan: Boolean = false,
    val isRefreshingMemories: Boolean = false,
    val error: String? = null,
    val errorNeedConfig: Boolean = false,
    val notice: String? = null,
    val pendingConfirmation: EditableDraftConfirmation? = null,
    val pendingDailyPlan: DailyPlanProposalDto? = null,
    val pendingMemoryDraft: MemoryDraftConfirmation? = null,
)

@OptIn(ExperimentalCoroutinesApi::class)
class CompanionViewModel(
    private val container: AppContainer,
) : ViewModel() {
    val settings: StateFlow<UserSettings> = container.authRepository.settingsFlow
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), UserSettings())

    val conversations: StateFlow<List<CompanionConversationEntity>> =
        container.companionRepository.observeConversations()
            .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), emptyList())

    val memories: StateFlow<List<PersonalMemoryEntity>> =
        container.memoryRepository.observeAll()
            .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), emptyList())

    val candidateMemoryCount: StateFlow<Int> =
        container.memoryRepository.observeCandidateCount()
            .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), 0)

    val activeMemoryCount: StateFlow<Int> =
        container.memoryRepository.observeActiveEnabledCount()
            .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), 0)

    private val _activeConversationId = MutableStateFlow<String?>(null)
    val activeConversationId: StateFlow<String?> = _activeConversationId.asStateFlow()

    private val _streamingOverlay = MutableStateFlow<StreamingOverlay?>(null)

    val activeConversation: StateFlow<CompanionConversationEntity?> = combine(
        conversations,
        _activeConversationId,
    ) { list, activeId ->
        if (activeId == null) null else list.firstOrNull { it.id == activeId }
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), null)

    val messages: StateFlow<List<ChatMessage>> = _activeConversationId
        .flatMapLatest { convId ->
            if (convId == null) {
                flowOf(emptyList())
            } else {
                combine(
                    container.companionRepository.observeMessages(convId),
                    _streamingOverlay,
                ) { dbMessages, overlay ->
                    dbMessages.map { entity ->
                        val isActiveStreaming = entity.status == "streaming" &&
                            overlay != null &&
                            overlay.conversationId == convId
                        ChatMessage(
                            id = entity.id,
                            role = entity.role,
                            text = if (isActiveStreaming) overlay!!.text else entity.content,
                            modelInfo = if (isActiveStreaming) (overlay!!.modelInfo ?: entity.modelInfo) else entity.modelInfo,
                            isStreaming = entity.status == "streaming",
                        )
                    }
                }
            }
        }
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), emptyList())

    private val _uiState = MutableStateFlow(CompanionUiState())
    val uiState: StateFlow<CompanionUiState> = _uiState.asStateFlow()

    private var streamJob: Job? = null

    init {
        viewModelScope.launch {
            val existing = container.companionRepository.getAllConversationsOnce()
            if (existing.isNotEmpty() && _activeConversationId.value == null) {
                _activeConversationId.value = existing.first().id
            }
            refreshRemoteStateSilently()
        }
    }

    fun refreshRemoteStateSilently() {
        viewModelScope.launch {
            _uiState.update { it.copy(isRefreshingConversations = true) }
            container.companionRepository.refreshConversationsFromRemote()
            container.memoryRepository.refreshFromRemote()
            val all = container.companionRepository.getAllConversationsOnce()
            if (_activeConversationId.value == null && all.isNotEmpty()) {
                _activeConversationId.value = all.first().id
            }
            _activeConversationId.value?.let { id ->
                container.companionRepository.syncConversationMessages(id)
            }
            _uiState.update { it.copy(isRefreshingConversations = false) }
        }
    }

    fun startNewConversation() {
        streamJob?.cancel()
        _streamingOverlay.value = null
        _activeConversationId.value = null
        _uiState.update {
            it.copy(
                isStreaming = false,
                error = null,
                errorNeedConfig = false,
                notice = null,
            )
        }
    }

    fun selectConversation(conversationId: String) {
        if (_activeConversationId.value == conversationId) return
        streamJob?.cancel()
        _streamingOverlay.value = null
        _activeConversationId.value = conversationId
        _uiState.update { it.copy(isStreaming = false, error = null, errorNeedConfig = false) }
        viewModelScope.launch {
            container.companionRepository.syncConversationMessages(conversationId)
        }
    }

    fun renameConversation(conversationId: String, newTitle: String) {
        viewModelScope.launch {
            container.companionRepository.renameConversation(conversationId, newTitle)
                .onSuccess { _uiState.update { it.copy(notice = "已重命名对话") } }
                .onFailure { e -> _uiState.update { it.copy(error = e.message) } }
        }
    }

    fun deleteConversation(conversationId: String) {
        viewModelScope.launch {
            if (_activeConversationId.value == conversationId) {
                streamJob?.cancel()
                _streamingOverlay.value = null
            }
            container.companionRepository.deleteConversation(conversationId)
                .onSuccess {
                    if (_activeConversationId.value == conversationId) {
                        val remaining = container.companionRepository.getAllConversationsOnce()
                        _activeConversationId.value = remaining.firstOrNull()?.id
                    }
                    _uiState.update { it.copy(notice = "已删除该对话", isStreaming = false) }
                }
                .onFailure { e ->
                    _uiState.update { it.copy(error = e.message) }
                }
        }
    }

    fun sendMessage(raw: String) {
        val text = raw.trim()
        if (text.isEmpty() || _uiState.value.isStreaming) return

        streamJob?.cancel()
        _uiState.update {
            it.copy(
                isStreaming = true,
                error = null,
                errorNeedConfig = false,
                notice = null,
            )
        }

        streamJob = viewModelScope.launch {
            val convId = _activeConversationId.value
                ?: container.companionRepository.createConversation().id.also {
                    _activeConversationId.value = it
                }

            val acc = StringBuilder()
            var modelLabel: String? = null
            _streamingOverlay.value = StreamingOverlay(convId, "", null)

            container.companionRepository.streamConversationTurn(
                conversationId = convId,
                message = text,
                useMemory = settings.value.longTermMemoryEnabled,
            ).collect { event ->
                when (event) {
                    is CompanionStreamEvent.Started -> {
                        modelLabel = listOf(event.configName, event.modelId)
                            .filter { it.isNotBlank() }
                            .joinToString(" · ")
                        _streamingOverlay.value = StreamingOverlay(convId, acc.toString(), modelLabel)
                    }
                    is CompanionStreamEvent.Delta -> {
                        acc.append(event.text)
                        _streamingOverlay.value = StreamingOverlay(convId, acc.toString(), modelLabel)
                    }
                    is CompanionStreamEvent.Done -> {
                        _streamingOverlay.value = null
                        val draft: AssistDraftDto? = event.result.draft
                        val confirmation = if (draft != null && draft.captureText.isNotBlank()) {
                            EditableDraftConfirmation(
                                captureText = draft.captureText,
                                steps = draft.attempts.map { it.step }.filter { it.isNotBlank() },
                            )
                        } else null
                        _uiState.update {
                            it.copy(
                                isStreaming = false,
                                pendingConfirmation = confirmation,
                            )
                        }
                    }
                    is CompanionStreamEvent.Error -> {
                        _streamingOverlay.value = null
                        _uiState.update {
                            it.copy(
                                isStreaming = false,
                                error = event.message,
                                errorNeedConfig = event.needConfig,
                            )
                        }
                    }
                }
            }
            _streamingOverlay.value = null
            _uiState.update { it.copy(isStreaming = false) }
        }
    }

    // ==================== 自然语言日程规划确认流 ====================

    fun proposeDailyPlan(promptText: String, assistantReply: String? = null) {
        if (_uiState.value.isProposingPlan) return
        viewModelScope.launch {
            _uiState.update { it.copy(isProposingPlan = true, error = null, notice = null) }
            val result = container.companionRepository.proposeDailyPlan(
                conversationId = _activeConversationId.value,
                promptText = promptText,
                assistantReply = assistantReply,
                useMemory = settings.value.longTermMemoryEnabled,
            )
            result.onSuccess { proposal ->
                _uiState.update {
                    it.copy(
                        isProposingPlan = false,
                        pendingDailyPlan = proposal,
                    )
                }
            }.onFailure { e ->
                _uiState.update {
                    it.copy(
                        isProposingPlan = false,
                        error = e.message ?: "生成今日规划失败",
                    )
                }
            }
        }
    }

    fun commitDailyPlan(proposal: DailyPlanProposalDto, editedItems: List<EditableDailyPlanItem>) {
        if (_uiState.value.isCommittingPlan) return
        viewModelScope.launch {
            _uiState.update { it.copy(isCommittingPlan = true, error = null) }
            val res = container.companionRepository.commitDailyPlan(
                proposal = proposal,
                items = editedItems,
                captureRepository = container.captureRepository,
                scheduleRepository = container.scheduleRepository,
            )
            res.onSuccess { outcome ->
                val skippedTip = if (outcome.skippedSchedules.isNotEmpty()) {
                    "，另有 ${outcome.skippedSchedules.size} 项未排时间仅存为待办"
                } else ""
                _uiState.update {
                    it.copy(
                        isCommittingPlan = false,
                        pendingDailyPlan = null,
                        notice = "已确认写入今日规划：排入 ${outcome.scheduledCount} 项日程并同步保存念头与行动$skippedTip",
                    )
                }
            }.onFailure { e ->
                _uiState.update {
                    it.copy(
                        isCommittingPlan = false,
                        error = e.message ?: "写入今日规划失败",
                    )
                }
            }
        }
    }

    fun dismissDailyPlan() {
        _uiState.update { it.copy(pendingDailyPlan = null) }
    }

    // ==================== 念头/行动确认流 ====================

    fun openDraftFromReply(replyText: String) {
        val cleaned = replyText.trim()
        if (cleaned.isEmpty()) return
        val extractedSteps = cleaned.lines()
            .map { it.trim() }
            .filter { it.startsWith("- ") || it.startsWith("• ") || Regex("^\\d+[.、)]\\s+").containsMatchIn(it) }
            .map { it.replace(Regex("^([-•]|\\d+[.、)])\\s*"), "").trim() }
            .filter { it.length in 2..120 }
            .take(5)
        _uiState.update {
            it.copy(
                pendingConfirmation = EditableDraftConfirmation(
                    captureText = cleaned.take(2000),
                    steps = extractedSteps,
                )
            )
        }
    }

    fun confirmAndSaveDraft(editedCaptureText: String, editedSteps: List<String>) {
        viewModelScope.launch {
            val capRes = container.captureRepository.createCapture(editedCaptureText)
            capRes.onSuccess { cap ->
                editedSteps.filter { it.isNotBlank() }.forEach { step ->
                    container.captureRepository.createAttempt(step = step, captureId = cap.id, state = "todo")
                }
                _uiState.update {
                    it.copy(
                        pendingConfirmation = null,
                        notice = "已根据你的确认保存 1 条念头" +
                            if (editedSteps.isNotEmpty()) "及 ${editedSteps.size} 项行动" else "",
                    )
                }
            }.onFailure { e ->
                _uiState.update { it.copy(error = e.message) }
            }
        }
    }

    fun dismissConfirmation() {
        _uiState.update { it.copy(pendingConfirmation = null) }
    }

    // ==================== 个人长期记忆与候选审阅 ====================

    fun openMemoryDraftFromReply(replyText: String) {
        val snippet = replyText
            .replace(Regex("[#*`>]+"), "")
            .replace(Regex("\\s+"), " ")
            .trim()
            .take(180)
        val convRef = _activeConversationId.value?.let { "conversation:$it" } ?: "mobile:companion"
        _uiState.update {
            it.copy(
                pendingMemoryDraft = MemoryDraftConfirmation(
                    content = snippet,
                    kind = MemoryKind.PREFERENCE,
                    sourceRef = convRef,
                )
            )
        }
    }

    fun dismissMemoryDraft() {
        _uiState.update { it.copy(pendingMemoryDraft = null) }
    }

    fun saveMemoryFromDraft(kind: MemoryKind, content: String, asCandidate: Boolean) {
        val sourceRef = _uiState.value.pendingMemoryDraft?.sourceRef ?: "mobile:companion"
        viewModelScope.launch {
            container.memoryRepository.createMemory(
                kind = kind,
                content = content,
                asCandidate = asCandidate,
                sourceRef = sourceRef,
            ).onSuccess {
                _uiState.update {
                    it.copy(
                        pendingMemoryDraft = null,
                        notice = if (asCandidate) "已提交为待确认记忆候选，可在「个人记忆」中审阅" else "已保存到个人长期记忆并启用",
                    )
                }
            }.onFailure { e ->
                _uiState.update { it.copy(error = e.message ?: "保存个人记忆失败") }
            }
        }
    }

    fun refreshMemories() {
        viewModelScope.launch {
            _uiState.update { it.copy(isRefreshingMemories = true, error = null) }
            container.memoryRepository.refreshFromRemote()
                .onFailure { e -> _uiState.update { it.copy(error = e.message) } }
            _uiState.update { it.copy(isRefreshingMemories = false) }
        }
    }

    fun setLongTermMemoryEnabled(enabled: Boolean) {
        viewModelScope.launch {
            container.memoryRepository.setLongTermMemoryEnabled(enabled)
                .onSuccess {
                    _uiState.update {
                        it.copy(
                            notice = if (enabled) "已开启长期记忆，AI 对话与排程可参考已启用记忆" else "已关闭长期记忆，对话将不再携带任何个人记忆",
                        )
                    }
                }
                .onFailure { e ->
                    _uiState.update { it.copy(error = e.message) }
                }
        }
    }

    fun addManualMemory(kind: MemoryKind, title: String, content: String) {
        viewModelScope.launch {
            container.memoryRepository.createMemory(
                kind = kind,
                content = content,
                title = title,
                asCandidate = false,
                sourceRef = "mobile:manual",
            ).onSuccess {
                _uiState.update { it.copy(notice = "已新增个人记忆") }
            }.onFailure { e ->
                _uiState.update { it.copy(error = e.message) }
            }
        }
    }

    fun confirmMemoryCandidate(entity: PersonalMemoryEntity) {
        viewModelScope.launch {
            container.memoryRepository.confirmCandidate(entity)
                .onSuccess { _uiState.update { it.copy(notice = "已确认采用该条长期记忆") } }
                .onFailure { e -> _uiState.update { it.copy(error = e.message) } }
        }
    }

    fun rejectMemoryCandidate(entity: PersonalMemoryEntity) {
        viewModelScope.launch {
            container.memoryRepository.rejectCandidate(entity)
                .onSuccess { _uiState.update { it.copy(notice = "已拒绝并移除该记忆候选") } }
                .onFailure { e -> _uiState.update { it.copy(error = e.message) } }
        }
    }

    fun toggleMemoryItemEnabled(entity: PersonalMemoryEntity) {
        viewModelScope.launch {
            container.memoryRepository.toggleEnabled(entity)
                .onSuccess { updated ->
                    _uiState.update {
                        it.copy(notice = if (updated.enabled) "已重新启用该条记忆" else "已停用该条记忆")
                    }
                }
                .onFailure { e -> _uiState.update { it.copy(error = e.message) } }
        }
    }

    fun deleteMemory(entity: PersonalMemoryEntity) {
        viewModelScope.launch {
            container.memoryRepository.deleteMemory(entity)
                .onSuccess { _uiState.update { it.copy(notice = "已删除该条记忆") } }
                .onFailure { e -> _uiState.update { it.copy(error = e.message) } }
        }
    }

    fun clearNoticeAndError() {
        _uiState.update { it.copy(notice = null, error = null) }
    }

    fun saveTextDirectlyAsCapture(text: String) {
        viewModelScope.launch {
            container.captureRepository.createCapture(text)
                .onSuccess { _uiState.update { it.copy(notice = "已存入本地念头") } }
                .onFailure { e -> _uiState.update { it.copy(error = e.message) } }
        }
    }

    companion object {
        fun factory(container: AppContainer) = object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T = CompanionViewModel(container) as T
        }
    }
}
