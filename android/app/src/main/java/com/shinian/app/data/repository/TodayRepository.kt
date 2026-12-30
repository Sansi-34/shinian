package com.shinian.app.data.repository

import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.AttemptEntity
import com.shinian.app.data.local.CaptureEntity
import com.shinian.app.data.local.ScheduleEntity
import com.shinian.app.data.local.ShinianDatabase
import com.shinian.app.data.remote.EveningDraftRequest
import com.shinian.app.data.remote.ShinianApiService
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.combine
import java.time.LocalTime

data class DayActivityBar(
    val dayLabel: String,
    val count: Int,
    val isToday: Boolean,
)

data class TodayFocusTask(
    val attempt: AttemptEntity,
    val cleanTitle: String,
    val bucket: String,
    val priority: String,
    val scheduledRange: String?,
)

data class TodaySnapshot(
    val dateKey: String,
    val displayDate: String,
    val weekday: String,
    val greeting: String,
    val currentBucketLabel: String,
    val focusTasks: List<TodayFocusTask>,
    val nextSchedule: ScheduleOccurrence?,
    val todaySchedules: List<ScheduleOccurrence>,
    val recentCaptures: List<CaptureEntity>,
    val totalTodayCount: Int,
    val completedTodayCount: Int,
    val activeThoughtCount: Int,
    val last7DaysBars: List<DayActivityBar>,
    val weekDoneCount: Int,
)

data class DailyBriefingData(
    val title: String,
    val headline: String,
    val markdownContent: String,
    val sourceLabel: String,
)

class TodayRepository(
    private val database: ShinianDatabase,
    private val preferences: AppPreferences,
    private val api: ShinianApiService,
    private val captureRepository: CaptureRepository,
    private val scheduleRepository: ScheduleRepository,
) {
    fun observeTodaySnapshot(): Flow<TodaySnapshot> {
        val zone = DateTimeUtils.systemZoneId()
        val today = DateTimeUtils.todayDate(zone)
        val dayStart = DateTimeUtils.dayStartMs(today, zone)
        val dayEnd = DateTimeUtils.dayEndMs(today, zone)

        return combine(
            database.attemptDao().observeTodayTodos(dayStart, dayEnd),
            database.scheduleDao().observeActiveInRange(dayStart, dayEnd),
            database.captureDao().observeRecentThoughts(4),
            database.captureDao().observeActiveCount(),
            database.attemptDao().observeAll(),
        ) { todos, rawSchedules, recentCaptures, activeCount, allAttempts ->
            val nowMs = System.currentTimeMillis()
            val hour = LocalTime.now(zone).hour
            val occurrences = ScheduleRepository.expandOccurrences(rawSchedules, dayStart, dayEnd)
            val scheduleByAttempt = occurrences
                .filter { it.schedule.attemptId != null }
                .associateBy { it.schedule.attemptId!! }

            val focusTasks = todos.map { att ->
                val linked = scheduleByAttempt[att.id]
                val schedHour = linked?.let {
                    java.time.Instant.ofEpochMilli(it.startsAt).atZone(zone).hour
                }
                val parsed = DateTimeUtils.parseTodoMeta(att.step, schedHour)
                val range = linked?.let {
                    "${DateTimeUtils.formatHm(it.startsAt)}-${DateTimeUtils.formatHm(it.endsAt)}"
                }
                TodayFocusTask(
                    attempt = att,
                    cleanTitle = parsed.cleanTitle,
                    bucket = parsed.bucket,
                    priority = parsed.priority,
                    scheduledRange = range,
                )
            }.sortedWith(
                compareBy<TodayFocusTask> { it.attempt.state == "done" }
                    .thenBy { priorityOrder(it.priority) }
                    .thenBy { it.attempt.state != "in_progress" }
                    .thenByDescending { it.attempt.updatedAt }
            )

            val nextSchedule = occurrences.firstOrNull { it.endsAt > nowMs }
            val completedCount = todos.count { it.state == "done" }

            // 基于本地 Room 真实记录计算近 7 日每日完成行动数（零假数据）
            val last7Days = (6L downTo 0L).map { offset ->
                val day = today.minusDays(offset)
                val start = DateTimeUtils.dayStartMs(day, zone)
                val end = DateTimeUtils.dayEndMs(day, zone)
                val count = allAttempts.count { att ->
                    att.state == "done" && att.updatedAt in start until end
                }
                DayActivityBar(
                    dayLabel = DateTimeUtils.shortWeekdayCn(day.dayOfWeek),
                    count = count,
                    isToday = offset == 0L,
                )
            }
            val weekDoneCount = last7Days.sumOf { it.count }

            TodaySnapshot(
                dateKey = DateTimeUtils.toDateKey(today),
                displayDate = DateTimeUtils.formatCnDate(today),
                weekday = DateTimeUtils.weekdayCn(today),
                greeting = DateTimeUtils.greetingForHour(hour),
                currentBucketLabel = DateTimeUtils.bucketLabel(DateTimeUtils.currentBucket(hour)),
                focusTasks = focusTasks,
                nextSchedule = nextSchedule,
                todaySchedules = occurrences,
                recentCaptures = recentCaptures,
                totalTodayCount = todos.size,
                completedTodayCount = completedCount,
                activeThoughtCount = activeCount,
                last7DaysBars = last7Days,
                weekDoneCount = weekDoneCount,
            )
        }
    }

    suspend fun refreshFromRemote(): Result<Unit> {
        val settings = preferences.getSettingsSnapshot()
        if (settings.appMode != AppMode.LINKED || !settings.isLoggedIn || settings.serverUrl.isBlank()) {
            return Result.success(Unit)
        }
        val today = DateTimeUtils.todayDate()
        captureRepository.refreshFromRemote()
        scheduleRepository.refreshRangeFromRemote(today.minusDays(7), today.plusDays(21))
        return runCatching {
            api.getTodayOverview(DateTimeUtils.systemTimezoneId())
            Unit
        }
    }

    /**
     * 每日早报：联机时优先调用真实 /api/briefing/morning；离线时 100% 本地确定性生成（零虚构）。
     */
    suspend fun loadMorningBriefing(): DailyBriefingData {
        val settings = preferences.getSettingsSnapshot()
        val tz = DateTimeUtils.systemTimezoneId()
        if (settings.appMode == AppMode.LINKED && settings.isLoggedIn && settings.serverUrl.isNotBlank()) {
            val remote = runCatching { api.getMorningBrief(tz) }.getOrNull()
            if (remote != null && remote.isSuccessful) {
                val body = remote.body()
                if (body != null) {
                    val md = buildString {
                        appendLine(body.focusHeadline)
                        if (body.schedules.isNotEmpty()) {
                            appendLine()
                            appendLine("今日已排日程：")
                            body.schedules.forEach { s ->
                                appendLine("• ${s.startTime}-${s.endTime}  ${s.title}")
                            }
                        }
                        if (body.topPriorities.isNotEmpty()) {
                            appendLine()
                            appendLine("重点推进项：")
                            body.topPriorities.take(5).forEach { t ->
                                appendLine("• [${t.priority}] ${t.cleanTitle}")
                            }
                        }
                        if (body.recentCaptures.isNotEmpty()) {
                            appendLine()
                            appendLine("近 24 小时新记念头：")
                            body.recentCaptures.take(4).forEach { c ->
                                appendLine("• ${c.excerpt}")
                            }
                        }
                    }.trim()
                    return DailyBriefingData(
                        title = "${body.greeting} · ${body.dateKey} 每日早报",
                        headline = body.focusHeadline,
                        markdownContent = md,
                        sourceLabel = "来自拾念服务端实时汇总",
                    )
                }
            }
        }

        val zone = DateTimeUtils.systemZoneId()
        val today = DateTimeUtils.todayDate(zone)
        val dayStart = DateTimeUtils.dayStartMs(today, zone)
        val dayEnd = DateTimeUtils.dayEndMs(today, zone)
        val schedules = ScheduleRepository.expandOccurrences(
            database.scheduleDao().getActiveInRangeOnce(dayStart, dayEnd),
            dayStart,
            dayEnd,
        )
        val attempts = database.attemptDao().getAllOnce().filter { it.state == "todo" || it.state == "in_progress" }
        val recentCaps = database.captureDao().getAllOnce().filter { it.archivedAt == null }.take(5)
        val headline = if (schedules.isEmpty() && attempts.isEmpty()) {
            "今日清单很清爽，先记下今天最想推进的一两件事吧。"
        } else {
            "今日共 ${schedules.size} 项日程 · ${attempts.size} 项待推进行动 · ${recentCaps.size} 条近期念头。"
        }
        val md = buildString {
            appendLine(headline)
            if (schedules.isNotEmpty()) {
                appendLine()
                appendLine("今日日程安排：")
                schedules.forEach { occ ->
                    appendLine("• ${DateTimeUtils.formatHm(occ.startsAt)}-${DateTimeUtils.formatHm(occ.endsAt)}  ${occ.schedule.title}")
                }
            }
            if (attempts.isNotEmpty()) {
                appendLine()
                appendLine("待推进重点行动：")
                attempts.take(6).forEach { a ->
                    val status = if (a.state == "in_progress") "进行中" else "待办"
                    appendLine("• [$status] ${a.step}")
                }
            }
            if (recentCaps.isNotEmpty()) {
                appendLine()
                appendLine("近期记录的念头：")
                recentCaps.forEach { c ->
                    appendLine("• ${c.rawText.lineSequence().firstOrNull()?.take(60).orEmpty()}")
                }
            }
        }.trim()

        return DailyBriefingData(
            title = "${DateTimeUtils.toDateKey(today)} 每日早报",
            headline = headline,
            markdownContent = md,
            sourceLabel = "本地确定性汇总（离线可用）",
        )
    }

    /**
     * 晚间复盘草稿：联机时优先调用 /api/briefing/evening-draft；离线时本地基于当日真实记录生成复盘摘要。
     */
    suspend fun loadEveningReview(): DailyBriefingData {
        val settings = preferences.getSettingsSnapshot()
        val zone = DateTimeUtils.systemZoneId()
        val today = DateTimeUtils.todayDate(zone)
        val dateKey = DateTimeUtils.toDateKey(today)

        if (settings.appMode == AppMode.LINKED && settings.isLoggedIn && settings.serverUrl.isNotBlank()) {
            val remote = runCatching {
                api.generateEveningDraft(
                    EveningDraftRequest(dateKey = dateKey, timezone = zone.id, useAi = false, useMemory = false)
                )
            }.getOrNull()
            if (remote != null && remote.isSuccessful) {
                val body = remote.body()
                if (body != null && body.bodyMarkdown.isNotBlank()) {
                    return DailyBriefingData(
                        title = "$dateKey 晚间复盘草稿",
                        headline = "基于今日真实记录生成的复盘草稿，可继续补充个人感受。",
                        markdownContent = body.bodyMarkdown,
                        sourceLabel = if (body.generatedBy == "ai_assisted") "服务端 AI 辅助汇总" else "服务端真实记录汇总",
                    )
                }
            }
        }

        val dayStart = DateTimeUtils.dayStartMs(today, zone)
        val dayEnd = DateTimeUtils.dayEndMs(today, zone)
        val todayCaptures = database.captureDao().getAllOnce()
            .filter { it.archivedAt == null && it.createdAt in dayStart until dayEnd }
        val allAttempts = database.attemptDao().getAllOnce()
        val doneToday = allAttempts.filter { it.state == "done" && it.updatedAt in dayStart until dayEnd }
        val activeToday = allAttempts.filter { it.state == "in_progress" || it.state == "todo" }
        val todaySchedules = ScheduleRepository.expandOccurrences(
            database.scheduleDao().getActiveInRangeOnce(dayStart, dayEnd),
            dayStart,
            dayEnd,
        )

        val md = buildString {
            appendLine("# $dateKey 晚间复盘")
            appendLine()
            if (todayCaptures.isEmpty() && doneToday.isEmpty() && todaySchedules.isEmpty()) {
                appendLine("今天本地还没有新增念头、已完成行动或日程。可以花一分钟记下今天最有感触的一件事。")
            } else {
                if (doneToday.isNotEmpty()) {
                    appendLine("今日已完成行动（${doneToday.size} 项）：")
                    doneToday.forEach { a ->
                        val suffix = a.resultText?.takeIf { it.isNotBlank() }?.let { " — ${it.take(80)}" }.orEmpty()
                        appendLine("• [已完成] ${a.step}$suffix")
                    }
                    appendLine()
                }
                if (todaySchedules.isNotEmpty()) {
                    appendLine("今日日程回顾（${todaySchedules.size} 项）：")
                    todaySchedules.forEach { occ ->
                        appendLine("• ${DateTimeUtils.formatHm(occ.startsAt)}-${DateTimeUtils.formatHm(occ.endsAt)} ${occ.schedule.title}")
                    }
                    appendLine()
                }
                if (todayCaptures.isNotEmpty()) {
                    appendLine("今日新记念头（${todayCaptures.size} 条）：")
                    todayCaptures.forEach { c ->
                        appendLine("• ${c.rawText.lineSequence().firstOrNull()?.take(80).orEmpty()}")
                    }
                    appendLine()
                }
                if (activeToday.isNotEmpty()) {
                    appendLine("明日待续（${activeToday.size} 项）：")
                    activeToday.take(4).forEach { a ->
                        appendLine("• ${a.step}")
                    }
                }
            }
        }.trim()

        return DailyBriefingData(
            title = "$dateKey 晚间复盘",
            headline = "已完成 ${doneToday.size} 项行动 · 记下 ${todayCaptures.size} 条念头",
            markdownContent = md,
            sourceLabel = "本地真实记录确定性汇总",
        )
    }

    private fun priorityOrder(priority: String): Int = when (priority) {
        "P0" -> 0
        "P1" -> 1
        else -> 2
    }
}
