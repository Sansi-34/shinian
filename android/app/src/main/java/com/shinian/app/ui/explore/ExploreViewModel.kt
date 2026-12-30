package com.shinian.app.ui.explore

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.shinian.app.AppContainer
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.AttemptEntity
import com.shinian.app.data.local.CaptureEntity
import com.shinian.app.data.local.KnowledgeLinkEntity
import com.shinian.app.data.local.ScheduleEntity
import com.shinian.app.data.local.TopicEntity
import com.shinian.app.data.local.TopicMemberEntity
import com.shinian.app.data.repository.ScheduleConflictException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.LocalDate
import java.util.UUID

enum class ExploreSegment(val label: String) {
    FLOW("脉络"),
    CONSTELLATION("星图"),
    JOURNAL("日记"),
    EXPERIENCE("沉淀"),
}

data class DailyGrowthEntry(
    val date: LocalDate,
    val dateLabel: String,
    val weekday: String,
    val thoughts: List<CaptureEntity>,
    val doneAttempts: List<AttemptEntity>,
    val schedules: List<ScheduleEntity>,
)

data class ExploreUiState(
    val segment: ExploreSegment = ExploreSegment.FLOW,
    val searchQuery: String = "",
    val showArchivedInFlow: Boolean = false,
    val dormantIndex: Int = 0,
    val constellationOnlyOrphans: Boolean = false,
    val showSemanticLinks: Boolean = true,
    val message: String? = null,
    val isRefreshing: Boolean = false,
)

data class ExploreData(
    val thoughts: List<CaptureEntity> = emptyList(),
    val archivedThoughts: List<CaptureEntity> = emptyList(),
    val experiences: List<CaptureEntity> = emptyList(),
    val attempts: List<AttemptEntity> = emptyList(),
    val topics: List<TopicEntity> = emptyList(),
    val topicMembers: List<TopicMemberEntity> = emptyList(),
    val knowledgeLinks: List<KnowledgeLinkEntity> = emptyList(),
    val dormantThoughts: List<CaptureEntity> = emptyList(),
    val attemptCountByCapture: Map<String, Int> = emptyMap(),
    val topicTitlesByCapture: Map<String, List<String>> = emptyMap(),
    val journalDays: List<DailyGrowthEntry> = emptyList(),
)

class ExploreViewModel(
    private val container: AppContainer,
) : ViewModel() {
    private val _uiState = MutableStateFlow(ExploreUiState())
    val uiState: StateFlow<ExploreUiState> = _uiState.asStateFlow()

    init {
        viewModelScope.launch {
            val defaultKey = container.preferences.getSettingsSnapshot().persona.defaultExploreKey
            val defaultSeg = when (defaultKey) {
                "constellation" -> ExploreSegment.CONSTELLATION
                "journal" -> ExploreSegment.JOURNAL
                "experience" -> ExploreSegment.EXPERIENCE
                else -> ExploreSegment.FLOW
            }
            _uiState.update { it.copy(segment = defaultSeg) }
        }
    }

    private val baseDataFlow = combine(
        container.captureRepository.observeActiveThoughts(),
        container.captureRepository.observeArchivedThoughts(),
        container.captureRepository.observeExperiences(),
        container.captureRepository.observeAllAttempts(),
        container.captureRepository.observeActiveTopics(),
    ) { thoughts, archived, experiences, attempts, topics ->
        FiveBundle(thoughts, archived, experiences, attempts, topics)
    }

    val data: StateFlow<ExploreData> = combine(
        baseDataFlow,
        container.captureRepository.observeAllTopicMembers(),
        container.captureRepository.observeAllKnowledgeLinks(),
        container.scheduleRepository.observeAllActive(),
        _uiState,
    ) { bundle, members, knowledgeLinks, schedules, state ->
        val q = state.searchQuery.trim()
        val thoughts = if (q.isEmpty()) bundle.thoughts else bundle.thoughts.filter { it.rawText.contains(q, true) }
        val archived = if (q.isEmpty()) bundle.archived else bundle.archived.filter { it.rawText.contains(q, true) }
        val experiences = if (q.isEmpty()) bundle.experiences else bundle.experiences.filter { it.rawText.contains(q, true) }
        val attempts = if (q.isEmpty()) bundle.attempts else bundle.attempts.filter {
            it.step.contains(q, true) || it.resultText.orEmpty().contains(q, true)
        }
        val topics = if (q.isEmpty()) bundle.topics else bundle.topics.filter {
            it.title.contains(q, true) || it.description.orEmpty().contains(q, true)
        }

        val attemptCountMap = bundle.attempts
            .filter { !it.captureId.isNullOrBlank() }
            .groupingBy { it.captureId!! }
            .eachCount()

        val topicNameMap = bundle.topics.associateBy({ it.id }, { it.title })
        val topicTitlesByCapture = members
            .groupBy { it.captureId }
            .mapValues { (_, list) -> list.mapNotNull { topicNameMap[it.topicId] }.distinct() }

        // 尚未迈出实践第一步的「沉睡念头」，按更新时间优先露出较早记下但未转化的念头
        val dormantThoughts = bundle.thoughts
            .filter { (attemptCountMap[it.id] ?: 0) == 0 }
            .sortedBy { it.createdAt }

        val journalDays = buildGrowthJournalDays(thoughts + experiences, attempts, schedules)

        ExploreData(
            thoughts = thoughts,
            archivedThoughts = archived,
            experiences = experiences,
            attempts = attempts,
            topics = topics,
            topicMembers = members,
            knowledgeLinks = knowledgeLinks,
            dormantThoughts = dormantThoughts,
            attemptCountByCapture = attemptCountMap,
            topicTitlesByCapture = topicTitlesByCapture,
            journalDays = journalDays,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), ExploreData())

    private fun buildGrowthJournalDays(
        allCaptures: List<CaptureEntity>,
        allAttempts: List<AttemptEntity>,
        allSchedules: List<ScheduleEntity>,
    ): List<DailyGrowthEntry> {
        val zone = DateTimeUtils.systemZoneId()
        val capturesByDay = allCaptures.groupBy { DateTimeUtils.epochToLocalDate(it.createdAt, zone) }
        val doneByDay = allAttempts
            .filter { it.state == "done" }
            .groupBy { DateTimeUtils.epochToLocalDate(it.updatedAt, zone) }
        val schedulesByDay = allSchedules.groupBy { DateTimeUtils.epochToLocalDate(it.startsAt, zone) }

        val allDates = (capturesByDay.keys + doneByDay.keys + schedulesByDay.keys)
            .distinct()
            .sortedDescending()
            .take(14)

        return allDates.map { date ->
            DailyGrowthEntry(
                date = date,
                dateLabel = DateTimeUtils.formatCnDate(date),
                weekday = DateTimeUtils.weekdayCn(date),
                thoughts = capturesByDay[date].orEmpty().sortedByDescending { it.createdAt },
                doneAttempts = doneByDay[date].orEmpty().sortedByDescending { it.updatedAt },
                schedules = schedulesByDay[date].orEmpty().sortedBy { it.startsAt },
            )
        }
    }

    fun selectSegment(segment: ExploreSegment) {
        _uiState.update { it.copy(segment = segment) }
    }

    fun updateQuery(query: String) {
        _uiState.update { it.copy(searchQuery = query) }
    }

    fun toggleShowArchived() {
        _uiState.update { it.copy(showArchivedInFlow = !it.showArchivedInFlow) }
    }

    fun nextDormantThought() {
        _uiState.update { it.copy(dormantIndex = it.dormantIndex + 1) }
    }

    fun toggleConstellationOrphans(onlyOrphans: Boolean) {
        _uiState.update { it.copy(constellationOnlyOrphans = onlyOrphans) }
    }

    fun toggleSemanticLinks(enabled: Boolean) {
        _uiState.update { it.copy(showSemanticLinks = enabled) }
    }

    fun linkNodesManually(nodeAId: String, nodeBId: String, targetTitle: String) {
        viewModelScope.launch {
            container.captureRepository.createKnowledgeLink(nodeAId, nodeBId, "手动连线")
                .onSuccess { _uiState.update { it.copy(message = "已点亮星图连线 →「$targetTitle」") } }
                .onFailure { e -> _uiState.update { it.copy(message = e.message) } }
        }
    }

    fun removeManualLink(linkId: String) {
        viewModelScope.launch {
            container.captureRepository.deleteKnowledgeLink(linkId)
                .onSuccess { _uiState.update { it.copy(message = "已解除该条星图连线") } }
        }
    }

    fun refresh() {
        viewModelScope.launch {
            _uiState.update { it.copy(isRefreshing = true) }
            container.captureRepository.refreshFromRemote()
            _uiState.update { it.copy(isRefreshing = false) }
        }
    }

    fun createTopic(title: String, description: String) {
        viewModelScope.launch {
            container.captureRepository.createTopic(title, description)
                .onSuccess { topic -> _uiState.update { it.copy(message = "已创建主题「${topic.title}」，知识星图已点亮新主星") } }
                .onFailure { e -> _uiState.update { it.copy(message = e.message) } }
        }
    }

    fun linkCaptureToTopic(topicId: String, captureId: String, topicTitle: String) {
        viewModelScope.launch {
            container.captureRepository.linkCaptureToTopic(topicId, captureId)
                .onSuccess { _uiState.update { it.copy(message = "已将该念头连入主题「$topicTitle」") } }
                .onFailure { e -> _uiState.update { it.copy(message = e.message) } }
        }
    }

    fun promoteAttemptToExperience(title: String, summary: String, topicId: String?) {
        viewModelScope.launch {
            container.captureRepository.createExperienceNote(title, summary, topicId)
                .onSuccess { _uiState.update { it.copy(message = "已沉淀为正式经验笔记，已纳入知识脉络") } }
                .onFailure { e -> _uiState.update { it.copy(message = e.message) } }
        }
    }

    fun writeTodayJournalEntry(content: String) {
        val trimmed = content.trim()
        if (trimmed.isEmpty()) return
        val dateKey = DateTimeUtils.toDateKey(DateTimeUtils.todayDate())
        viewModelScope.launch {
            container.captureRepository.createCapture("【成长日记 · $dateKey】\n$trimmed")
                .onSuccess { _uiState.update { it.copy(message = "今日成长日记已记录") } }
                .onFailure { e -> _uiState.update { it.copy(message = e.message) } }
        }
    }

    fun updateAttemptOutcome(attemptId: String, state: String, resultText: String?, outcome: String?) {
        viewModelScope.launch {
            container.captureRepository.updateAttempt(
                id = attemptId,
                state = state,
                resultText = resultText,
                outcome = outcome,
            ).onSuccess {
                _uiState.update { it.copy(message = "已更新实践记录") }
            }.onFailure { e ->
                _uiState.update { it.copy(message = e.message) }
            }
        }
    }

    fun restoreCapture(id: String) {
        viewModelScope.launch {
            container.captureRepository.setCaptureArchived(id, archived = false)
                .onSuccess { _uiState.update { it.copy(message = "已恢复念头") } }
        }
    }

    fun clearMessage() {
        _uiState.update { it.copy(message = null) }
    }

    // ---------- 念头详情页操作 ----------

    fun observeCapture(id: String) = container.captureRepository.observeCapture(id)

    fun observeAttemptsOfCapture(id: String) = container.captureRepository.observeAttemptsForCapture(id)

    fun saveCaptureEdit(id: String, rawText: String, onDone: (String?) -> Unit) {
        viewModelScope.launch {
            container.captureRepository.updateCapture(id, rawText)
                .onSuccess { onDone(null) }
                .onFailure { onDone(it.message) }
        }
    }

    fun toggleArchiveCapture(id: String, archive: Boolean, onDone: () -> Unit) {
        viewModelScope.launch {
            container.captureRepository.setCaptureArchived(id, archive)
            onDone()
        }
    }

    fun deleteCapture(id: String, onDone: () -> Unit) {
        viewModelScope.launch {
            container.captureRepository.deleteCapture(id)
            onDone()
        }
    }

    fun convertCaptureToAttempt(captureId: String, step: String, onResult: (String) -> Unit) {
        viewModelScope.launch {
            container.captureRepository.createAttempt(step = step, captureId = captureId, state = "todo")
                .onSuccess { onResult("已转化为行动任务") }
                .onFailure { onResult(it.message ?: "转化失败") }
        }
    }

    fun convertCaptureToSchedule(
        captureId: String,
        step: String,
        date: LocalDate,
        startHm: String,
        endHm: String,
        confirmOverlap: Boolean,
        conflictToken: String?,
        expectedConflictIds: List<String>,
        operationId: String,
        onSuccess: () -> Unit,
        onConflict: (ScheduleConflictException, String) -> Unit,
        onError: (String) -> Unit,
    ) {
        viewModelScope.launch {
            container.scheduleRepository.createScheduleFromCapture(
                captureId = captureId,
                step = step,
                date = date,
                startHm = startHm,
                endHm = endHm,
                confirmOverlap = confirmOverlap,
                conflictToken = conflictToken,
                expectedConflictIds = expectedConflictIds,
                existingOperationId = operationId,
            ).onSuccess {
                onSuccess()
            }.onFailure { err ->
                if (err is ScheduleConflictException) {
                    onConflict(err, operationId)
                } else {
                    onError(err.message ?: "排期失败")
                }
            }
        }
    }

    fun newOperationId(): String = "mob-capsch-${UUID.randomUUID()}"

    private data class FiveBundle(
        val thoughts: List<CaptureEntity>,
        val archived: List<CaptureEntity>,
        val experiences: List<CaptureEntity>,
        val attempts: List<AttemptEntity>,
        val topics: List<TopicEntity>,
    )

    companion object {
        fun factory(container: AppContainer) = object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T = ExploreViewModel(container) as T
        }
    }
}
