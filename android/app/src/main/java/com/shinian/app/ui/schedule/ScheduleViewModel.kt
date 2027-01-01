package com.shinian.app.ui.schedule

import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import com.shinian.app.AppContainer
import com.shinian.app.core.preferences.Chronotype
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.AttemptEntity
import com.shinian.app.data.local.ScheduleEntity
import com.shinian.app.data.repository.RecurrenceType
import com.shinian.app.data.repository.ScheduleCategory
import com.shinian.app.data.repository.ScheduleConflictException
import com.shinian.app.data.repository.ScheduleOccurrence
import com.shinian.app.data.repository.ScheduleRepository
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.util.UUID

enum class ScheduleViewMode(val label: String) {
    TIMELINE("时间轴"),
    WEEK("周视图"),
    MONTH("月视图"),
}

enum class ScheduleCurveRange(val days: Int, val label: String) {
    DAYS_7(7, "7天"),
    DAYS_14(14, "14天"),
    DAYS_30(30, "30天"),
}

data class DailyUsagePoint(
    val date: LocalDate,
    val shortLabel: String,
    val count: Int,
    val minutes: Int,
)

data class ScheduleUsageCurveData(
    val range: ScheduleCurveRange = ScheduleCurveRange.DAYS_14,
    val points: List<DailyUsagePoint> = emptyList(),
    val totalCount: Int = 0,
    val activeDays: Int = 0,
    val peakCount: Int = 0,
    val selectedDateCount: Int = 0,
)

data class ScheduleEditorPreset(
    val title: String = "",
    val category: ScheduleCategory = ScheduleCategory.STUDY,
    val startHm: String = "09:00",
    val endHm: String = "10:00",
    val note: String = "",
)

data class PendingScheduleConflict(
    val title: String,
    val category: ScheduleCategory,
    val date: LocalDate,
    val startHm: String,
    val endHm: String,
    val allDay: Boolean,
    val location: String,
    val note: String,
    val recurrence: RecurrenceType,
    val editingScheduleId: String? = null,
    val conflicts: List<ScheduleOccurrence>,
    val conflictToken: String? = null,
    val expectedConflictIds: List<String> = emptyList(),
    val operationId: String,
    val message: String,
)

data class ScheduleUiState(
    val viewMode: ScheduleViewMode = ScheduleViewMode.TIMELINE,
    val curveRange: ScheduleCurveRange = ScheduleCurveRange.DAYS_14,
    val selectedDate: LocalDate = DateTimeUtils.todayDate(),
    val displayedMonth: LocalDate = DateTimeUtils.todayDate().withDayOfMonth(1),
    val selectedCategory: ScheduleCategory? = null,
    val isRefreshing: Boolean = false,
    val message: String? = null,
    val showEditor: Boolean = false,
    val editingSchedule: ScheduleEntity? = null,
    val editorPreset: ScheduleEditorPreset? = null,
    val pendingConflict: PendingScheduleConflict? = null,
)

data class ScheduleScreenData(
    val selectedDayOccurrences: List<ScheduleOccurrence> = emptyList(),
    val datesWithEvents: Set<LocalDate> = emptySet(),
    val totalActiveCount: Int = 0,
    val unscheduledActions: List<AttemptEntity> = emptyList(),
    val suggestedSlot: Pair<String, String> = "14:00" to "15:00",
    val scheduledMinutes: Int = 0,
    val focusDurationMinutes: Int = 60,
    val chronotypeLabel: String = "均衡作息",
    val usageCurve: ScheduleUsageCurveData = ScheduleUsageCurveData(),
)

class ScheduleViewModel(
    private val container: AppContainer,
) : ViewModel() {
    private val _uiState = MutableStateFlow(ScheduleUiState())
    val uiState: StateFlow<ScheduleUiState> = _uiState.asStateFlow()

    val screenData: StateFlow<ScheduleScreenData> = combine(
        container.scheduleRepository.observeAllActive(),
        container.captureRepository.observeAllAttempts(),
        container.authRepository.settingsFlow,
        _uiState,
    ) { allActive, allAttempts, settings, state ->
        val persona = settings.persona
        val zone = DateTimeUtils.systemZoneId()
        val dayStart = DateTimeUtils.dayStartMs(state.selectedDate, zone)
        val dayEnd = DateTimeUtils.dayEndMs(state.selectedDate, zone)
        val rawDayOccurrences = ScheduleRepository.expandOccurrences(allActive, dayStart, dayEnd)
        val dayOccurrences = rawDayOccurrences.filter { occ ->
            state.selectedCategory == null || occ.schedule.category == state.selectedCategory.key
        }

        val monthStart = DateTimeUtils.dayStartMs(state.displayedMonth.minusDays(7), zone)
        val monthEnd = DateTimeUtils.dayEndMs(state.displayedMonth.plusMonths(1).plusDays(7), zone)
        val monthOccurrences = ScheduleRepository.expandOccurrences(allActive, monthStart, monthEnd)
            .filter { occ ->
                state.selectedCategory == null || occ.schedule.category == state.selectedCategory.key
            }
        val datesWithEvents = monthOccurrences.map { DateTimeUtils.epochToLocalDate(it.startsAt, zone) }.toSet()

        val scheduledMinutes = rawDayOccurrences
            .filter { !it.schedule.allDay }
            .sumOf { occ ->
                val clippedStart = maxOf(occ.startsAt, dayStart)
                val clippedEnd = minOf(occ.endsAt, dayEnd)
                ((clippedEnd - clippedStart) / 60_000L).coerceAtLeast(0L).toInt()
            }

        val scheduledAttemptIds = allActive.mapNotNull { it.attemptId }.toSet()
        val unscheduledActions = allAttempts
            .filter { (it.state == "todo" || it.state == "in_progress") && it.id !in scheduledAttemptIds }
            .take(6)

        // 依据用户自定义的作息节律（晨型/均衡/夜猫子）与专注块时长（25/45/60/90m）智能找空排槽
        val suggestedSlot = findNextFreeSlot(
            date = state.selectedDate,
            dayOccurrences = rawDayOccurrences,
            durationMinutes = persona.focusDurationMinutes,
            chronotype = persona.chronotype,
            nowMs = System.currentTimeMillis(),
            zone = zone,
        )

        // 统计用户近期自主安排日程的真实动态使用曲线（绝不做强制每日打卡惩罚，直观记录用了多少次）
        val usageCurve = buildUsageCurve(
            allActive = allActive,
            selectedDate = state.selectedDate,
            range = state.curveRange,
            categoryFilter = state.selectedCategory,
            zone = zone,
        )

        ScheduleScreenData(
            selectedDayOccurrences = dayOccurrences,
            datesWithEvents = datesWithEvents,
            totalActiveCount = allActive.size,
            unscheduledActions = unscheduledActions,
            suggestedSlot = suggestedSlot,
            scheduledMinutes = scheduledMinutes,
            focusDurationMinutes = persona.focusDurationMinutes,
            chronotypeLabel = persona.chronotype.label,
            usageCurve = usageCurve,
        )
    }.stateIn(viewModelScope, SharingStarted.WhileSubscribed(5000), ScheduleScreenData())

    init {
        refreshVisibleRange()
    }

    fun setViewMode(mode: ScheduleViewMode) {
        _uiState.update { it.copy(viewMode = mode) }
    }

    fun setCurveRange(range: ScheduleCurveRange) {
        _uiState.update { it.copy(curveRange = range) }
    }

    fun selectDate(date: LocalDate) {
        _uiState.update {
            it.copy(
                selectedDate = date,
                displayedMonth = date.withDayOfMonth(1),
            )
        }
    }

    fun shiftWeek(weeks: Long) {
        selectDate(_uiState.value.selectedDate.plusWeeks(weeks))
    }

    fun shiftMonth(months: Long) {
        val nextMonth = _uiState.value.displayedMonth.plusMonths(months)
        _uiState.update { it.copy(displayedMonth = nextMonth, selectedDate = nextMonth) }
        refreshVisibleRange()
    }

    fun selectCategory(category: ScheduleCategory?) {
        _uiState.update { it.copy(selectedCategory = category) }
    }

    fun openNewEditor() {
        val slot = screenData.value.suggestedSlot
        _uiState.update {
            it.copy(
                showEditor = true,
                editingSchedule = null,
                editorPreset = ScheduleEditorPreset(startHm = slot.first, endHm = slot.second),
            )
        }
    }

    /**
     * 从「未排期行动池」一键拉起智能找空排期面板。
     */
    fun openSmartScheduleForAction(attempt: AttemptEntity) {
        val parsed = DateTimeUtils.parseTodoMeta(attempt.step)
        val slot = screenData.value.suggestedSlot
        _uiState.update {
            it.copy(
                showEditor = true,
                editingSchedule = null,
                editorPreset = ScheduleEditorPreset(
                    title = parsed.cleanTitle,
                    category = ScheduleCategory.PRACTICE,
                    startHm = slot.first,
                    endHm = slot.second,
                    note = "来自拾念未排期行动 · 已自动避开当日冲突",
                ),
            )
        }
    }

    fun openEditEditor(schedule: ScheduleEntity) {
        _uiState.update { it.copy(showEditor = true, editingSchedule = schedule, editorPreset = null) }
    }

    fun closeEditor() {
        _uiState.update { it.copy(showEditor = false, editingSchedule = null, editorPreset = null) }
    }

    fun refreshVisibleRange() {
        viewModelScope.launch {
            _uiState.update { it.copy(isRefreshing = true) }
            val anchor = _uiState.value.selectedDate
            container.scheduleRepository.refreshRangeFromRemote(
                fromDate = anchor.minusDays(14),
                toDate = anchor.plusDays(35),
            )
            _uiState.update { it.copy(isRefreshing = false) }
        }
    }

    fun submitSchedule(
        title: String,
        category: ScheduleCategory,
        date: LocalDate,
        startHm: String,
        endHm: String,
        allDay: Boolean,
        location: String,
        note: String,
        recurrence: RecurrenceType,
        editingScheduleId: String? = null,
    ) {
        val opId = "mob-sch-${UUID.randomUUID()}"
        viewModelScope.launch {
            val result = if (editingScheduleId != null) {
                container.scheduleRepository.updateScheduleTime(
                    id = editingScheduleId,
                    date = date,
                    startHm = startHm,
                    endHm = endHm,
                    note = note,
                    confirmOverlap = false,
                )
            } else {
                container.scheduleRepository.createStandaloneSchedule(
                    title = title,
                    category = category,
                    date = date,
                    startHm = startHm,
                    endHm = endHm,
                    allDay = allDay,
                    location = location,
                    note = note,
                    recurrenceType = recurrence,
                    confirmOverlap = false,
                    existingOperationId = opId,
                )
            }

            result.onSuccess {
                _uiState.update {
                    it.copy(
                        showEditor = false,
                        editingSchedule = null,
                        editorPreset = null,
                        selectedDate = date,
                        message = if (editingScheduleId != null) "已更新日程时间" else "日程已创建",
                    )
                }
            }.onFailure { error ->
                if (error is ScheduleConflictException) {
                    _uiState.update {
                        it.copy(
                            pendingConflict = PendingScheduleConflict(
                                title = title,
                                category = category,
                                date = date,
                                startHm = startHm,
                                endHm = endHm,
                                allDay = allDay,
                                location = location,
                                note = note,
                                recurrence = recurrence,
                                editingScheduleId = editingScheduleId,
                                conflicts = error.conflicts,
                                conflictToken = error.conflictToken,
                                expectedConflictIds = error.expectedConflictIds,
                                operationId = opId,
                                message = error.message,
                            )
                        )
                    }
                } else {
                    _uiState.update { it.copy(message = error.message ?: "日程操作失败") }
                }
            }
        }
    }

    fun confirmOverlapConflict() {
        val pending = _uiState.value.pendingConflict ?: return
        viewModelScope.launch {
            val result = if (pending.editingScheduleId != null) {
                container.scheduleRepository.updateScheduleTime(
                    id = pending.editingScheduleId,
                    date = pending.date,
                    startHm = pending.startHm,
                    endHm = pending.endHm,
                    note = pending.note,
                    confirmOverlap = true,
                    conflictToken = pending.conflictToken,
                    expectedConflictIds = pending.expectedConflictIds,
                )
            } else {
                container.scheduleRepository.createStandaloneSchedule(
                    title = pending.title,
                    category = pending.category,
                    date = pending.date,
                    startHm = pending.startHm,
                    endHm = pending.endHm,
                    allDay = pending.allDay,
                    location = pending.location,
                    note = pending.note,
                    recurrenceType = pending.recurrence,
                    confirmOverlap = true,
                )
            }

            result.onSuccess {
                _uiState.update {
                    it.copy(
                        pendingConflict = null,
                        showEditor = false,
                        editingSchedule = null,
                        editorPreset = null,
                        selectedDate = pending.date,
                        message = "已确认重叠并保存日程",
                    )
                }
            }.onFailure { e ->
                _uiState.update {
                    it.copy(
                        pendingConflict = null,
                        message = e.message ?: "保存失败",
                    )
                }
            }
        }
    }

    fun dismissConflict() {
        _uiState.update { it.copy(pendingConflict = null) }
    }

    fun cancelSchedule(scheduleId: String) {
        viewModelScope.launch {
            container.scheduleRepository.cancelSchedule(scheduleId)
                .onSuccess { _uiState.update { it.copy(message = "已取消该日程") } }
                .onFailure { e -> _uiState.update { it.copy(message = e.message) } }
        }
    }

    fun clearMessage() {
        _uiState.update { it.copy(message = null) }
    }

    companion object {
        /**
         * 构建「自主日程动态使用曲线」数据（基于真实日程与重复规则展开，直观统计用了多少次）。
         * 以选中日期和今日中较晚者为右端点，覆盖近期 7 / 14 / 30 天。
         */
        fun buildUsageCurve(
            allActive: List<ScheduleEntity>,
            selectedDate: LocalDate,
            range: ScheduleCurveRange,
            categoryFilter: ScheduleCategory? = null,
            today: LocalDate = DateTimeUtils.todayDate(),
            zone: ZoneId = DateTimeUtils.systemZoneId(),
        ): ScheduleUsageCurveData {
            val endDate = if (selectedDate.isAfter(today)) selectedDate else today
            val startDate = endDate.minusDays((range.days - 1).toLong())
            val fromMs = DateTimeUtils.dayStartMs(startDate, zone)
            val toMs = DateTimeUtils.dayEndMs(endDate, zone)

            val expanded = ScheduleRepository.expandOccurrences(allActive, fromMs, toMs)
                .filter { occ -> categoryFilter == null || occ.schedule.category == categoryFilter.key }

            val byDate = expanded.groupBy { DateTimeUtils.epochToLocalDate(it.startsAt, zone) }
            val points = (0 until range.days).map { offset ->
                val d = startDate.plusDays(offset.toLong())
                val list = byDate[d].orEmpty()
                val mins = list.filter { !it.schedule.allDay }.sumOf { occ ->
                    ((occ.endsAt - occ.startsAt) / 60_000L).coerceAtLeast(0L).toInt()
                }
                val label = if (d == today) "今" else "${d.monthValue}/${d.dayOfMonth}"
                DailyUsagePoint(
                    date = d,
                    shortLabel = label,
                    count = list.size,
                    minutes = mins,
                )
            }
            val totalCount = points.sumOf { it.count }
            val activeDays = points.count { it.count > 0 }
            val peakCount = points.maxOfOrNull { it.count } ?: 0
            val selectedCount = points.firstOrNull { it.date == selectedDate }?.count ?: 0

            return ScheduleUsageCurveData(
                range = range,
                points = points,
                totalCount = totalCount,
                activeDays = activeDays,
                peakCount = peakCount,
                selectedDateCount = selectedCount,
            )
        }

        /**
         * 依据用户作息节律（晨型/均衡/夜猫子/自由）与习惯专注块时长，智能扫描当日下一个无冲突空闲时间槽。
         */
        fun findNextFreeSlot(
            date: LocalDate,
            dayOccurrences: List<ScheduleOccurrence>,
            durationMinutes: Int = 60,
            chronotype: Chronotype = Chronotype.BALANCED,
            nowMs: Long = System.currentTimeMillis(),
            zone: ZoneId = DateTimeUtils.systemZoneId(),
        ): Pair<String, String> {
            val safeDuration = durationMinutes.coerceIn(15, 180)
            val prefStartMin = chronotype.preferredStartHour * 60
            val prefEndMin = (chronotype.preferredEndHour * 60).coerceAtMost(23 * 60 + 30)
            val today = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalDate()
            val minStartMinute = if (date == today) {
                val nowTime = Instant.ofEpochMilli(nowMs).atZone(zone).toLocalTime()
                val rawMins = nowTime.hour * 60 + nowTime.minute
                val rounded = ((rawMins + 29) / 30) * 30
                maxOf(rounded, prefStartMin).coerceAtMost((prefEndMin - safeDuration).coerceAtLeast(prefStartMin))
            } else {
                prefStartMin
            }

            val busyIntervals = dayOccurrences
                .filter { !it.schedule.allDay }
                .map { it.startsAt to it.endsAt }

            var candidateMin = minStartMinute
            while (candidateMin + safeDuration <= prefEndMin) {
                val startTime = LocalTime.of(candidateMin / 60, candidateMin % 60)
                val endMin = candidateMin + safeDuration
                val endTime = LocalTime.of(endMin / 60, endMin % 60)
                val candStartMs = LocalDateTime.of(date, startTime).atZone(zone).toInstant().toEpochMilli()
                val candEndMs = LocalDateTime.of(date, endTime).atZone(zone).toInstant().toEpochMilli()

                val overlaps = busyIntervals.any { (bStart, bEnd) -> candStartMs < bEnd && candEndMs > bStart }
                if (!overlaps) {
                    return formatMin(candidateMin) to formatMin(endMin)
                }
                candidateMin += 30
            }
            val fallbackStart = (prefEndMin - safeDuration).coerceAtLeast(8 * 60)
            return formatMin(fallbackStart) to formatMin(fallbackStart + safeDuration)
        }

        private fun formatMin(totalMinutes: Int): String {
            val h = totalMinutes / 60
            val m = totalMinutes % 60
            return "%02d:%02d".format(h, m)
        }

        fun factory(container: AppContainer) = object : ViewModelProvider.Factory {
            @Suppress("UNCHECKED_CAST")
            override fun <T : ViewModel> create(modelClass: Class<T>): T = ScheduleViewModel(container) as T
        }
    }
}
