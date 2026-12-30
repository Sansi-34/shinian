package com.shinian.app.ui.today

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.shinian.app.AppContainer
import com.shinian.app.core.preferences.UserSettings
import com.shinian.app.data.repository.DailyBriefingData
import com.shinian.app.data.repository.TodaySnapshot
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

data class TodayUiState(
    val isRefreshing: Boolean = false,
    val statusMessage: String? = null,
    val briefingDialog: DailyBriefingData? = null,
    val isLoadingBriefing: Boolean = false,
)

class TodayViewModel(
    private val container: AppContainer,
) : ViewModel() {
    val snapshot: StateFlow<TodaySnapshot?> = container.todayRepository
        .observeTodaySnapshot()
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), null)

    val settings: StateFlow<UserSettings> = container.authRepository.settingsFlow
        .stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), UserSettings())

    private val _uiState = MutableStateFlow(TodayUiState())
    val uiState: StateFlow<TodayUiState> = _uiState.asStateFlow()

    init {
        refresh()
    }

    fun refresh() {
        viewModelScope.launch {
            _uiState.update { it.copy(isRefreshing = true) }
            val result = container.todayRepository.refreshFromRemote()
            _uiState.update {
                it.copy(
                    isRefreshing = false,
                    statusMessage = result.exceptionOrNull()?.message,
                )
            }
        }
    }

    fun toggleTaskState(attemptId: String, currentState: String) {
        val nextState = when (currentState) {
            "todo" -> "in_progress"
            "in_progress" -> "done"
            "done" -> "todo"
            else -> "todo"
        }
        viewModelScope.launch {
            container.captureRepository.updateAttempt(id = attemptId, state = nextState)
                .onFailure { e -> _uiState.update { it.copy(statusMessage = e.message) } }
        }
    }

    fun markTaskDone(attemptId: String, resultText: String?, outcome: String?) {
        viewModelScope.launch {
            container.captureRepository.updateAttempt(
                id = attemptId,
                state = "done",
                resultText = resultText,
                outcome = outcome,
            ).onSuccess {
                _uiState.update { it.copy(statusMessage = "已记录行动结果") }
            }.onFailure { e ->
                _uiState.update { it.copy(statusMessage = e.message) }
            }
        }
    }

    fun openMorningBriefing() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingBriefing = true) }
            val brief = container.todayRepository.loadMorningBriefing()
            _uiState.update { it.copy(isLoadingBriefing = false, briefingDialog = brief) }
        }
    }

    fun openEveningReview() {
        viewModelScope.launch {
            _uiState.update { it.copy(isLoadingBriefing = true) }
            val review = container.todayRepository.loadEveningReview()
            _uiState.update { it.copy(isLoadingBriefing = false, briefingDialog = review) }
        }
    }

    fun saveBriefingAsCapture(brief: DailyBriefingData) {
        viewModelScope.launch {
            val content = "${brief.title}\n\n${brief.markdownContent}"
            container.captureRepository.createCapture(content)
                .onSuccess {
                    _uiState.update { it.copy(briefingDialog = null, statusMessage = "已保存为一条新念头") }
                }
                .onFailure { e ->
                    _uiState.update { it.copy(statusMessage = e.message) }
                }
        }
    }

    fun dismissBriefing() {
        _uiState.update { it.copy(briefingDialog = null) }
    }

    fun clearMessage() {
        _uiState.update { it.copy(statusMessage = null) }
    }

    companion object {
        fun factory(container: AppContainer) = object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T = TodayViewModel(container) as T
        }
    }
}
