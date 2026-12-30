package com.shinian.app.data.repository

import android.content.Context
import androidx.room.withTransaction
import com.shinian.app.core.notification.ScheduleReminderScheduler
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.ScheduleEntity
import com.shinian.app.data.local.ShinianDatabase
import com.shinian.app.data.local.SyncOutboxEntity
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.CancelScheduleRequest
import com.shinian.app.data.remote.CreateCaptureScheduleRequest
import com.shinian.app.data.remote.CreateStandaloneScheduleRequest
import com.shinian.app.data.remote.RecurrenceRuleDto
import com.shinian.app.data.remote.ScheduleBlockDto
import com.shinian.app.data.remote.ShinianApiService
import com.shinian.app.data.remote.UpdateScheduleRequest
import com.shinian.app.widget.ShinianWidgetManager
import kotlinx.coroutines.flow.Flow
import kotlinx.serialization.encodeToString
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.UUID

enum class ScheduleCategory(val key: String, val label: String) {
    COURSE("course", "课程"),
    EXAM("exam", "考试"),
    STUDY("study", "学习"),
    PERSONAL("personal", "个人事务"),
    PRACTICE("practice", "实践行动"),
    MEETING("meeting", "会议"),
    REST("rest", "休息");

    companion object {
        fun fromKey(raw: String?): ScheduleCategory =
            entries.firstOrNull { it.key == raw } ?: PERSONAL
    }
}

enum class RecurrenceType(val key: String, val label: String) {
    NONE("none", "不重复"),
    DAILY("daily", "每天重复"),
    WEEKLY("weekly", "每周重复"),
}

data class ScheduleOccurrence(
    val occurrenceId: String,
    val schedule: ScheduleEntity,
    val startsAt: Long,
    val endsAt: Long,
    val isRecurring: Boolean,
)

data class ScheduleConflictException(
    val conflicts: List<ScheduleOccurrence>,
    val conflictToken: String? = null,
    val expectedConflictIds: List<String> = emptyList(),
    override val message: String = "该时间段与已有日程存在冲突，确认重叠安排吗？",
) : Exception(message)

class ScheduleRepository(
    private val context: Context,
    private val database: ShinianDatabase,
    private val preferences: AppPreferences,
    private val api: ShinianApiService,
) {
    fun observeAllActive(): Flow<List<ScheduleEntity>> = database.scheduleDao().observeAllActive()

    /**
     * 区分「普通在线直写」与「设备增量同步」：开启多端增量同步后，写入统一走本地 Room + outbox 原子事务。
     */
    private suspend fun canUseOnlineBusinessWrite(): Boolean {
        val s = preferences.getSettingsSnapshot()
        return s.appMode == AppMode.LINKED && s.serverUrl.isNotBlank() && s.isLoggedIn && !s.syncEnabled
    }

    private suspend fun canUseSessionRead(): Boolean {
        val s = preferences.getSettingsSnapshot()
        return s.appMode == AppMode.LINKED && s.serverUrl.isNotBlank() && s.isLoggedIn
    }

    suspend fun refreshRangeFromRemote(fromDate: LocalDate, toDate: LocalDate): Result<Unit> {
        if (!canUseSessionRead()) return Result.success(Unit)
        return runCatching {
            val tz = DateTimeUtils.systemTimezoneId()
            val res = api.listSchedules(
                from = DateTimeUtils.toDateKey(fromDate),
                to = DateTimeUtils.toDateKey(toDate),
                timezone = tz,
                expand = "1",
            )
            if (!res.isSuccessful) {
                val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                throw IllegalStateException(err?.message ?: "获取日程失败（HTTP ${res.code()}）")
            }
            val body = res.body() ?: return@runCatching
            val mergedById = LinkedHashMap<String, ScheduleEntity>()
            body.schedules.forEach { dto ->
                val e = dto.toEntity()
                mergedById[e.id] = e
            }
            body.standalone.forEach { dto ->
                // standalone 包含更完整的独立日程元信息（title/category/location/recurrence）
                val e = dto.toEntity()
                mergedById[e.id] = e
            }
            if (mergedById.isNotEmpty()) {
                val applied = mutableListOf<ScheduleEntity>()
                database.withTransaction {
                    val pendingKeys = database.syncDao().getAllOutboxOnce()
                        .map { "${it.entityType}:${it.entityId}" }
                        .toSet()
                    val safeSchedules = mergedById.values.filter { incoming ->
                        val existing = database.scheduleDao().getById(incoming.id)
                        val isLocalDirty = existing?.syncPending == true || "schedule:${incoming.id}" in pendingKeys
                        !isLocalDirty
                    }
                    if (safeSchedules.isNotEmpty()) {
                        database.scheduleDao().upsertAll(safeSchedules)
                        applied.addAll(safeSchedules)
                    }
                }
                if (applied.isNotEmpty()) {
                    scheduleRemindersIfEnabled(applied)
                }
            }
        }
    }

    suspend fun createStandaloneSchedule(
        title: String,
        category: ScheduleCategory,
        date: LocalDate,
        startHm: String,
        endHm: String,
        allDay: Boolean = false,
        location: String? = null,
        note: String? = null,
        recurrenceType: RecurrenceType = RecurrenceType.NONE,
        confirmOverlap: Boolean = false,
        existingOperationId: String? = null,
    ): Result<ScheduleEntity> {
        val cleanTitle = title.trim()
        if (cleanTitle.isEmpty()) return Result.failure(IllegalArgumentException("日程标题不能为空"))
        val zone = DateTimeUtils.systemZoneId()
        val timezone = zone.id

        val startsAt: Long
        val endsAt: Long
        if (allDay) {
            startsAt = DateTimeUtils.dayStartMs(date, zone)
            endsAt = DateTimeUtils.dayEndMs(date, zone)
        } else {
            startsAt = DateTimeUtils.combineLocalDateTimeMs(date, startHm, zone)
                ?: return Result.failure(IllegalArgumentException("开始时间格式应为 HH:mm"))
            endsAt = DateTimeUtils.combineLocalDateTimeMs(date, endHm, zone)
                ?: return Result.failure(IllegalArgumentException("结束时间格式应为 HH:mm"))
            if (endsAt <= startsAt) {
                return Result.failure(IllegalArgumentException("结束时间必须晚于开始时间"))
            }
        }

        val recurrenceDto = when (recurrenceType) {
            RecurrenceType.NONE -> null
            RecurrenceType.DAILY -> RecurrenceRuleDto(freq = "daily", interval = 1)
            RecurrenceType.WEEKLY -> RecurrenceRuleDto(
                freq = "weekly",
                interval = 1,
                byWeekday = listOf(date.dayOfWeek.value),
            )
        }
        val recurrenceJson = recurrenceDto?.let { ApiClientFactory.json.encodeToString(it) }

        // 1. 本地先进行冲突检测（即使离线也能即时预警，绝不漏检）
        if (!confirmOverlap) {
            val localConflicts = detectLocalConflicts(startsAt, endsAt, excludeScheduleId = null)
            if (localConflicts.isNotEmpty()) {
                return Result.failure(
                    ScheduleConflictException(
                        conflicts = localConflicts,
                        expectedConflictIds = localConflicts.map { it.schedule.id }.distinct(),
                    )
                )
            }
        }

        // 独立日程在确认重叠后，服务端按完整请求体做 fingerprint，因此 confirmOverlap=true 需用新的 operationId
        val opId = if (confirmOverlap) {
            "mob-sch-${UUID.randomUUID()}"
        } else {
            existingOperationId ?: "mob-sch-${UUID.randomUUID()}"
        }

        if (canUseOnlineBusinessWrite()) {
            val res = runCatching {
                api.createStandaloneSchedule(
                    CreateStandaloneScheduleRequest(
                        title = cleanTitle,
                        category = category.key,
                        allDay = allDay,
                        date = DateTimeUtils.toDateKey(date),
                        startTime = if (allDay) null else startHm,
                        endTime = if (allDay) null else endHm,
                        timezone = timezone,
                        location = location?.trim()?.ifBlank { null },
                        recurrence = recurrenceDto,
                        note = note?.trim()?.ifBlank { null },
                        isProtected = category == ScheduleCategory.COURSE || category == ScheduleCategory.EXAM,
                        operationId = opId,
                        confirmOverlap = confirmOverlap,
                    )
                )
            }.getOrNull()

            if (res != null) {
                if (res.isSuccessful) {
                    val dto = res.body()?.schedule
                    if (dto != null) {
                        val saved = dto.toEntity()
                        database.withTransaction {
                            database.scheduleDao().upsert(saved)
                            database.syncDao().removeOutbox("schedule", saved.id)
                        }
                        scheduleRemindersIfEnabled(listOf(saved))
                        ShinianWidgetManager.refreshAll(context)
                        return Result.success(saved)
                    }
                } else if (res.code() == 409) {
                    val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                    val localClashes = detectLocalConflicts(startsAt, endsAt, null)
                    return Result.failure(
                        ScheduleConflictException(
                            conflicts = localClashes,
                            conflictToken = err?.conflictToken,
                            message = err?.message ?: "与服务端已有日程重叠，确认继续安排吗？",
                        )
                    )
                }
            }
        }

        val now = System.currentTimeMillis()
        val id = "sch-$now-${UUID.randomUUID().toString().replace("-", "").take(6)}"
        val entity = ScheduleEntity(
            id = id,
            attemptId = null,
            title = cleanTitle,
            category = category.key,
            allDay = allDay,
            location = location?.trim()?.ifBlank { null },
            source = "manual",
            protectedBlock = category == ScheduleCategory.COURSE || category == ScheduleCategory.EXAM,
            recurrenceJson = recurrenceJson,
            startsAt = startsAt,
            endsAt = endsAt,
            timezone = timezone,
            note = note?.trim()?.ifBlank { null },
            status = "active",
            revision = 1,
            createdAt = now,
            updatedAt = now,
            baseRevision = null,
            syncPending = true,
        )
        database.withTransaction {
            database.scheduleDao().upsert(entity)
            enqueueOutbox(
                entityId = entity.id,
                op = "upsert",
                baseRevision = null,
                revision = 1,
                updatedAt = now,
                payloadSnapshot = scheduleSnapshotText(entity),
            )
        }
        scheduleRemindersIfEnabled(listOf(entity))
        ShinianWidgetManager.refreshAll(context)
        return Result.success(entity)
    }

    /**
     * 念头直接转化为行动并排入日程（对接真实接口 POST /api/captures/:captureId/schedules）。
     */
    suspend fun createScheduleFromCapture(
        captureId: String,
        step: String,
        date: LocalDate,
        startHm: String,
        endHm: String,
        note: String? = null,
        confirmOverlap: Boolean = false,
        conflictToken: String? = null,
        expectedConflictIds: List<String> = emptyList(),
        existingOperationId: String? = null,
    ): Result<ScheduleEntity> {
        val cleanStep = step.trim()
        if (cleanStep.isEmpty()) return Result.failure(IllegalArgumentException("请填写具体行动步骤"))
        val zone = DateTimeUtils.systemZoneId()
        val timezone = zone.id
        val startsAt = DateTimeUtils.combineLocalDateTimeMs(date, startHm, zone)
            ?: return Result.failure(IllegalArgumentException("开始时间格式应为 HH:mm"))
        val endsAt = DateTimeUtils.combineLocalDateTimeMs(date, endHm, zone)
            ?: return Result.failure(IllegalArgumentException("结束时间格式应为 HH:mm"))
        if (endsAt <= startsAt) return Result.failure(IllegalArgumentException("结束时间必须晚于开始时间"))

        if (!confirmOverlap) {
            val localClashes = detectLocalConflicts(startsAt, endsAt, null)
            if (localClashes.isNotEmpty()) {
                return Result.failure(
                    ScheduleConflictException(
                        conflicts = localClashes,
                        expectedConflictIds = localClashes.map { it.schedule.id }.distinct(),
                    )
                )
            }
        }

        // 注意：/api/captures/:captureId/schedules 的 conflictToken 绑定了 operationId，重试必须复用同一个 operationId
        val opId = existingOperationId ?: "mob-capsch-${UUID.randomUUID()}"

        if (canUseOnlineBusinessWrite()) {
            val res = runCatching {
                api.createCaptureSchedule(
                    captureId = captureId,
                    body = CreateCaptureScheduleRequest(
                        step = cleanStep,
                        date = DateTimeUtils.toDateKey(date),
                        startTime = startHm,
                        endTime = endHm,
                        timezone = timezone,
                        note = note?.trim()?.ifBlank { null },
                        operationId = opId,
                        confirmOverlap = if (confirmOverlap) true else null,
                        conflictToken = conflictToken,
                        expectedConflictIds = expectedConflictIds.takeIf { it.isNotEmpty() },
                    ),
                )
            }.getOrNull()

            if (res != null) {
                if (res.isSuccessful) {
                    val dto = res.body()?.schedule
                    if (dto != null) {
                        val entity = dto.toEntity().copy(title = cleanStep, category = ScheduleCategory.PRACTICE.key)
                        database.withTransaction {
                            database.scheduleDao().upsert(entity)
                            database.syncDao().removeOutbox("schedule", entity.id)
                        }
                        scheduleRemindersIfEnabled(listOf(entity))
                        return Result.success(entity)
                    }
                } else if (res.code() == 409) {
                    val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                    return Result.failure(
                        ScheduleConflictException(
                            conflicts = detectLocalConflicts(startsAt, endsAt, null),
                            conflictToken = err?.conflictToken,
                            message = err?.message ?: "与现有日程冲突，请确认后继续安排",
                        )
                    )
                }
            }
        }

        val now = System.currentTimeMillis()
        val attemptId = "att-$now-${UUID.randomUUID().toString().replace("-", "").take(6)}"
        val capture = database.captureDao().getById(captureId)
        val schId = "sch-$now-${UUID.randomUUID().toString().replace("-", "").take(6)}"
        val entity = ScheduleEntity(
            id = schId,
            attemptId = attemptId,
            title = cleanStep,
            category = ScheduleCategory.PRACTICE.key,
            startsAt = startsAt,
            endsAt = endsAt,
            timezone = timezone,
            note = note?.trim()?.ifBlank { null },
            status = "active",
            revision = 1,
            createdAt = now,
            updatedAt = now,
            captureId = captureId,
            capturePreview = capture?.rawText?.take(80),
            syncPending = true,
        )
        database.withTransaction {
            database.attemptDao().upsert(
                com.shinian.app.data.local.AttemptEntity(
                    id = attemptId,
                    captureId = captureId,
                    step = cleanStep,
                    state = "todo",
                    revision = 1,
                    createdAt = now,
                    updatedAt = now,
                    syncPending = true,
                )
            )
            database.syncDao().enqueueOutbox(
                SyncOutboxEntity(
                    entityType = "attempt",
                    entityId = attemptId,
                    op = "upsert",
                    baseRevision = null,
                    revision = 1,
                    updatedAt = now,
                    status = "pending",
                    payloadSnapshot = cleanStep.take(200),
                )
            )
            database.scheduleDao().upsert(entity)
            enqueueOutbox(
                entityId = entity.id,
                op = "upsert",
                baseRevision = null,
                revision = 1,
                updatedAt = now,
                payloadSnapshot = scheduleSnapshotText(entity),
            )
        }
        scheduleRemindersIfEnabled(listOf(entity))
        ShinianWidgetManager.refreshAll(context)
        return Result.success(entity)
    }

    suspend fun updateScheduleTime(
        id: String,
        date: LocalDate,
        startHm: String,
        endHm: String,
        note: String? = null,
        confirmOverlap: Boolean = false,
        conflictToken: String? = null,
        expectedConflictIds: List<String> = emptyList(),
    ): Result<ScheduleEntity> {
        val current = database.scheduleDao().getById(id)
            ?: return Result.failure(IllegalStateException("日程不存在"))
        val zone = DateTimeUtils.systemZoneId()
        val startsAt = DateTimeUtils.combineLocalDateTimeMs(date, startHm, zone)
            ?: return Result.failure(IllegalArgumentException("开始时间格式无效"))
        val endsAt = DateTimeUtils.combineLocalDateTimeMs(date, endHm, zone)
            ?: return Result.failure(IllegalArgumentException("结束时间格式无效"))
        if (endsAt <= startsAt) return Result.failure(IllegalArgumentException("结束时间必须晚于开始时间"))

        if (!confirmOverlap) {
            val clashes = detectLocalConflicts(startsAt, endsAt, excludeScheduleId = id)
            if (clashes.isNotEmpty()) {
                return Result.failure(
                    ScheduleConflictException(
                        conflicts = clashes,
                        expectedConflictIds = clashes.map { it.schedule.id }.distinct(),
                    )
                )
            }
        }

        if (canUseOnlineBusinessWrite()) {
            val res = runCatching {
                api.updateSchedule(
                    id = id,
                    body = UpdateScheduleRequest(
                        date = DateTimeUtils.toDateKey(date),
                        startTime = startHm,
                        endTime = endHm,
                        timezone = zone.id,
                        note = note?.trim()?.ifBlank { null },
                        revision = current.revision,
                        confirmOverlap = if (confirmOverlap) true else null,
                        conflictToken = conflictToken,
                        expectedConflictIds = expectedConflictIds.takeIf { it.isNotEmpty() },
                    ),
                )
            }.getOrNull()

            if (res != null) {
                if (res.isSuccessful) {
                    val dto = res.body()?.schedule
                    if (dto != null) {
                        val updated = current.copy(
                            startsAt = dto.startsAt,
                            endsAt = dto.endsAt,
                            timezone = dto.timezone,
                            note = dto.note,
                            revision = dto.revision,
                            updatedAt = dto.updatedAt,
                            baseRevision = dto.revision,
                            syncPending = false,
                        )
                        database.withTransaction {
                            database.scheduleDao().upsert(updated)
                            database.syncDao().removeOutbox("schedule", updated.id)
                        }
                        scheduleRemindersIfEnabled(listOf(updated))
                        return Result.success(updated)
                    }
                } else if (res.code() == 409) {
                    val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                    if (err?.error == "schedule_conflict" || err?.error == "schedule_conflict_changed") {
                        return Result.failure(
                            ScheduleConflictException(
                                conflicts = detectLocalConflicts(startsAt, endsAt, id),
                                conflictToken = err.conflictToken,
                                message = err.message ?: "时间与已有安排重叠",
                            )
                        )
                    }
                    return Result.failure(IllegalStateException(err?.message ?: "日程版本冲突，请先刷新"))
                }
            }
        }

        val now = System.currentTimeMillis()
        val updated = current.copy(
            startsAt = startsAt,
            endsAt = endsAt,
            timezone = zone.id,
            note = note?.trim()?.ifBlank { null },
            revision = current.revision + 1,
            updatedAt = now,
            syncPending = true,
        )
        database.withTransaction {
            database.scheduleDao().upsert(updated)
            enqueueOutbox(
                entityId = updated.id,
                op = "upsert",
                baseRevision = current.baseRevision,
                revision = updated.revision,
                updatedAt = now,
                payloadSnapshot = scheduleSnapshotText(updated),
            )
        }
        scheduleRemindersIfEnabled(listOf(updated))
        return Result.success(updated)
    }

    suspend fun cancelSchedule(id: String): Result<ScheduleEntity> {
        val current = database.scheduleDao().getById(id)
            ?: return Result.failure(IllegalStateException("日程不存在"))
        val now = System.currentTimeMillis()

        if (canUseOnlineBusinessWrite()) {
            val res = runCatching {
                api.cancelSchedule(id, CancelScheduleRequest(revision = current.revision))
            }.getOrNull()
            if (res != null && res.isSuccessful) {
                val dto = res.body()?.schedule
                if (dto != null) {
                    val cancelled = current.copy(
                        status = "cancelled",
                        revision = dto.revision,
                        cancelledAt = dto.cancelledAt ?: now,
                        updatedAt = dto.updatedAt,
                        baseRevision = dto.revision,
                        syncPending = false,
                    )
                    database.withTransaction {
                        database.scheduleDao().upsert(cancelled)
                        database.syncDao().removeOutbox("schedule", cancelled.id)
                    }
                    ScheduleReminderScheduler.cancelReminder(context, id)
                    return Result.success(cancelled)
                }
            }
        }

        val cancelled = current.copy(
            status = "cancelled",
            revision = current.revision + 1,
            cancelledAt = now,
            updatedAt = now,
            syncPending = true,
        )
        database.withTransaction {
            database.scheduleDao().upsert(cancelled)
            enqueueOutbox(
                entityId = cancelled.id,
                op = "upsert",
                baseRevision = current.baseRevision,
                revision = cancelled.revision,
                updatedAt = now,
                payloadSnapshot = "${cancelled.title}（已取消）",
            )
        }
        ScheduleReminderScheduler.cancelReminder(context, id)
        return Result.success(cancelled)
    }

    suspend fun detectLocalConflicts(
        startsAt: Long,
        endsAt: Long,
        excludeScheduleId: String?,
    ): List<ScheduleOccurrence> {
        val active = database.scheduleDao().getActiveInRangeOnce(startsAt, endsAt)
        val expanded = expandOccurrences(active, startsAt, endsAt)
        return expanded.filter { occ ->
            occ.schedule.id != excludeScheduleId && occ.startsAt < endsAt && occ.endsAt > startsAt
        }
    }

    private suspend fun scheduleRemindersIfEnabled(items: List<ScheduleEntity>) {
        if (!preferences.getSettingsSnapshot().scheduleReminderEnabled) return
        val now = System.currentTimeMillis()
        items.filter { it.status == "active" && it.startsAt > now && !it.allDay }.forEach { item ->
            val label = "${DateTimeUtils.formatHm(item.startsAt)} - ${DateTimeUtils.formatHm(item.endsAt)}"
            ScheduleReminderScheduler.scheduleReminder(
                context = context,
                scheduleId = item.id,
                title = item.title,
                startsAtMs = item.startsAt,
                timeLabel = label,
            )
        }
    }

    private fun scheduleSnapshotText(entity: ScheduleEntity): String {
        val range = if (entity.allDay) "全天" else "${DateTimeUtils.formatHm(entity.startsAt)}-${DateTimeUtils.formatHm(entity.endsAt)}"
        return "${entity.title} ($range)".take(200)
    }

    private suspend fun enqueueOutbox(
        entityId: String,
        op: String,
        baseRevision: Int?,
        revision: Int,
        updatedAt: Long,
        payloadSnapshot: String? = null,
    ) {
        database.syncDao().enqueueOutbox(
            SyncOutboxEntity(
                entityType = "schedule",
                entityId = entityId,
                op = op,
                baseRevision = baseRevision,
                revision = revision,
                updatedAt = updatedAt,
                status = "pending",
                failureCode = null,
                failureMessage = null,
                attemptCount = 0,
                lastAttemptAt = null,
                payloadSnapshot = payloadSnapshot,
            )
        )
    }

    private fun ScheduleBlockDto.toEntity(): ScheduleEntity {
        val resolvedTitle = title?.takeIf { it.isNotBlank() }
            ?: attempt?.step?.takeIf { it.isNotBlank() }
            ?: capture?.rawText?.lineSequence()?.firstOrNull()?.take(60)
            ?: note?.takeIf { it.isNotBlank() }
            ?: "已安排日程"
        val resolvedCategory = category?.takeIf { it.isNotBlank() }
            ?: if (attemptId != null) ScheduleCategory.PRACTICE.key else ScheduleCategory.PERSONAL.key
        return ScheduleEntity(
            id = id,
            attemptId = attemptId,
            title = resolvedTitle,
            category = resolvedCategory,
            allDay = allDay ?: false,
            location = location,
            source = source ?: "manual",
            topicId = topicId,
            protectedBlock = isProtected ?: false,
            recurrenceJson = recurrence?.let { ApiClientFactory.json.encodeToString(it) },
            startsAt = startsAt,
            endsAt = endsAt,
            timezone = timezone,
            note = note,
            status = status,
            revision = revision,
            createdAt = createdAt,
            updatedAt = updatedAt,
            cancelledAt = cancelledAt,
            captureId = capture?.id ?: attempt?.captureId,
            capturePreview = capture?.rawText?.take(80),
            baseRevision = revision,
            syncPending = false,
        )
    }

    companion object {
        /**
         * 确定性展开日程（含每日/每周重复规则），与拾念服务端 availabilityService.ts 保持一致语义。
         */
        fun expandOccurrences(
            blocks: List<ScheduleEntity>,
            rangeStartMs: Long,
            rangeEndMs: Long,
        ): List<ScheduleOccurrence> {
            val result = mutableListOf<ScheduleOccurrence>()
            for (block in blocks) {
                if (block.status != "active") continue
                val rule = block.recurrenceJson?.let { raw ->
                    runCatching { ApiClientFactory.json.decodeFromString<RecurrenceRuleDto>(raw) }.getOrNull()
                }
                if (rule == null) {
                    if (block.startsAt < rangeEndMs && block.endsAt > rangeStartMs) {
                        result.add(
                            ScheduleOccurrence(
                                occurrenceId = "${block.id}@${block.startsAt}",
                                schedule = block,
                                startsAt = block.startsAt,
                                endsAt = block.endsAt,
                                isRecurring = false,
                            )
                        )
                    }
                    continue
                }

                val zone = runCatching { ZoneId.of(block.timezone) }.getOrElse { DateTimeUtils.systemZoneId() }
                val originZoned = Instant.ofEpochMilli(block.startsAt).atZone(zone)
                val durationMs = (block.endsAt - block.startsAt).coerceAtLeast(60_000L)
                val originDate = originZoned.toLocalDate()
                val startTime = originZoned.toLocalTime()
                val rangeStartDate = Instant.ofEpochMilli(rangeStartMs).atZone(zone).toLocalDate().minusDays(1)
                val rangeEndDate = Instant.ofEpochMilli(rangeEndMs).atZone(zone).toLocalDate().plusDays(1)

                var cursor = if (originDate.isAfter(rangeStartDate)) originDate else rangeStartDate
                var emitted = 0
                while (!cursor.isAfter(rangeEndDate) && emitted < 180) {
                    val matches = when (rule.freq) {
                        "daily" -> {
                            val daysBetween = java.time.temporal.ChronoUnit.DAYS.between(originDate, cursor)
                            daysBetween >= 0 && daysBetween % rule.interval.coerceAtLeast(1) == 0L
                        }
                        "weekly" -> {
                            val weeksBetween = java.time.temporal.ChronoUnit.WEEKS.between(originDate, cursor)
                            val targetDays = rule.byWeekday?.takeIf { it.isNotEmpty() } ?: listOf(originDate.dayOfWeek.value)
                            !cursor.isBefore(originDate) &&
                                weeksBetween >= 0 &&
                                weeksBetween % rule.interval.coerceAtLeast(1) == 0L &&
                                cursor.dayOfWeek.value in targetDays
                        }
                        else -> false
                    }

                    if (matches) {
                        val occStart = LocalDateTime.of(cursor, startTime).atZone(zone).toInstant().toEpochMilli()
                        val occEnd = occStart + durationMs
                        val beforeUntil = rule.until == null || occStart <= rule.until
                        if (beforeUntil && occStart < rangeEndMs && occEnd > rangeStartMs) {
                            result.add(
                                ScheduleOccurrence(
                                    occurrenceId = "${block.id}@$occStart",
                                    schedule = block,
                                    startsAt = occStart,
                                    endsAt = occEnd,
                                    isRecurring = true,
                                )
                            )
                            emitted += 1
                        }
                    }
                    cursor = cursor.plusDays(1)
                }
            }
            return result.sortedWith(compareBy<ScheduleOccurrence> { it.startsAt }.thenBy { it.schedule.id })
        }
    }
}
