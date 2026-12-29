package com.shinian.app.ui.companion

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.shinian.app.AppContainer
import com.shinian.app.core.preferences.UserSettings
import com.shinian.app.data.remote.AssistDraftDto
import com.shinian.app.data.remote.AssistHistoryEntryDto
import com.shinian.app.data.repository.CompanionStreamEvent
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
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

data class CompanionUiState(
    val messages: List<ChatMessage> = emptyList(),
    val isStreaming: Boolean = false,
    val error: String? = null,
    val errorNeedConfig: Boolean = false,
    val notice: String? = null,
    val pendingConfirmation: EditableDraftConfirmation? = null,
)

class CompanionViewModel(
    private val container: AppContainer,
) : ViewModel() {
    val settings: StateFlow<UserSettings> = container.authRepository.settingsFlow
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), UserSettings())

    private val _uiState = MutableStateFlow(CompanionUiState())
    val uiState: StateFlow<CompanionUiState> = _uiState.asStateFlow()

    private var streamJob: Job? = null

    fun sendMessage(raw: String) {
        val text = raw.trim()
        if (text.isEmpty() || _uiState.value.isStreaming) return

        val history = _uiState.value.messages
            .takeLast(8)
            .map { AssistHistoryEntryDto(role = it.role, text = it.text) }

        val userMsg = ChatMessage(role = "user", text = text)
        val assistantMsgId = UUID.randomUUID().toString()
        val assistantPlaceholder = ChatMessage(
            id = assistantMsgId,
            role = "assistant",
            text = "",
            isStreaming = true,
        )

        _uiState.update {
            it.copy(
                messages = it.messages + userMsg + assistantPlaceholder,
                isStreaming = true,
                error = null,
                errorNeedConfig = false,
                notice = null,
            )
        }

        streamJob?.cancel()
        streamJob = viewModelScope.launch {
            val acc = StringBuilder()
            var modelLabel: String? = null
            container.companionRepository.streamAssistCapture(
                message = text,
                history = history,
                useMemory = false,
            ).collect { event ->
                when (event) {
                    is CompanionStreamEvent.Started -> {
                        modelLabel = listOf(event.configName, event.modelId).filter { it.isNotBlank() }.joinToString(" · ")
                    }
                    is CompanionStreamEvent.Delta -> {
                        acc.append(event.text)
                        val partial = acc.toString()
                        _uiState.update { state ->
                            state.copy(
                                messages = state.messages.map { m ->
                                    if (m.id == assistantMsgId) m.copy(text = partial, modelInfo = modelLabel) else m
                                }
                            )
                        }
                    }
                    is CompanionStreamEvent.Done -> {
                        val finalReply = event.result.reply.ifBlank { acc.toString() }
                        val draft: AssistDraftDto? = event.result.draft
                        val confirmation = if (draft != null && draft.captureText.isNotBlank()) {
                            EditableDraftConfirmation(
                                captureText = draft.captureText,
                                steps = draft.attempts.map { it.step }.filter { it.isNotBlank() },
                            )
                        } else null

                        _uiState.update { state ->
                            state.copy(
                                isStreaming = false,
                                messages = state.messages.map { m ->
                                    if (m.id == assistantMsgId) {
                                        m.copy(text = finalReply, isStreaming = false, modelInfo = modelLabel)
                                    } else m
                                },
                                pendingConfirmation = confirmation,
                            )
                        }
                    }
                    is CompanionStreamEvent.Error -> {
                        _uiState.update { state ->
                            state.copy(
                                isStreaming = false,
                                error = event.message,
                                errorNeedConfig = event.needConfig,
                                messages = state.messages.filterNot { it.id == assistantMsgId && it.text.isBlank() }
                                    .map { m -> if (m.id == assistantMsgId) m.copy(isStreaming = false) else m },
                            )
                        }
                    }
                }
            }
            _uiState.update { it.copy(isStreaming = false) }
        }
    }

    /**
     * 允许用户主动把任意一条 AI 回复整理进可编辑确认框，再确认落盘为念头/行动。
     */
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

    fun clearConversation() {
        streamJob?.cancel()
        _uiState.update { CompanionUiState() }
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
