package com.shinian.app.data.sync

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.shinian.app.ShinianApp
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.data.local.AttemptEntity
import com.shinian.app.data.local.CaptureEntity
import com.shinian.app.data.local.ScheduleEntity
import com.shinian.app.data.local.ShinianDatabase
import com.shinian.app.data.local.SyncConflictEntity
import com.shinian.app.data.local.TopicEntity
import com.shinian.app.data.local.TopicMemberEntity
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.ShinianApiService
import com.shinian.app.data.remote.SyncChangeItemDto
import com.shinian.app.data.remote.SyncPushChangeDto
import com.shinian.app.data.remote.SyncPushRequest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.util.UUID
import java.util.concurrent.TimeUnit

data class SyncExecutionResult(
    val ok: Boolean,
    val pulled: Int = 0,
    val pushed: Int = 0,
    val conflicts: Int = 0,
    val message: String,
)

/**
 * 拾念 Android 端双向增量同步引擎。
 *
 * 严格遵守 docs/architecture/SYNC.md 边界：
 * 1. 仅使用具备 `sync` 权限的独立设备令牌（Bearer shn_...），与普通登录会话隔离；
 * 2. 用户未显式开启同步前，绝不自动上传任何本地数据；
 * 3. 仅处理白名单核心实体（capture / topic / topic_member / attempt / schedule），
 *    绝不同步本地专属表（plans / conversations / resources / ai_settings / tokens）；
 * 4. 并发冲突绝不静默覆盖：采用云端最新版，并将本机修改另存为 `[同步冲突副本]` 独立念头并登记 sync_conflicts。
 */
class SyncEngine(
    private val database: ShinianDatabase,
    private val preferences: AppPreferences,
    private val api: ShinianApiService,
) {
    private val allowedEntities = setOf("capture", "topic", "topic_member", "attempt", "schedule")

    suspend fun testSyncToken(): Result<String> {
        val settings = preferences.getSettingsSnapshot()
        if (settings.serverUrl.isBlank()) {
            return Result.failure(IllegalStateException("请先填写拾念服务器地址"))
        }
        val token = preferences.getDecryptedSyncToken()
        if (token.isNullOrBlank()) {
            return Result.failure(IllegalStateException("请先填写具有 sync 权限的设备同步令牌（shn_...）"))
        }
        return runCatching {
            val res = api.getSyncStatus("Bearer $token")
            if (!res.isSuccessful) {
                val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                throw IllegalStateException(err?.message ?: "同步令牌校验失败（HTTP ${res.code()}）")
            }
            val body = res.body() ?: throw IllegalStateException("服务端未返回状态信息")
            "连接成功 · 协议 ${body.protocolVersion} · 云端序列 #${body.latestSeq}"
        }
    }

    suspend fun runIncrementalSync(requireEnabledFlag: Boolean = true): SyncExecutionResult {
        val settings = preferences.getSettingsSnapshot()
        if (requireEnabledFlag && (!settings.syncEnabled || settings.appMode != AppMode.LINKED)) {
            return SyncExecutionResult(ok = false, message = "多端同步尚未开启，未执行数据上传")
        }
        if (settings.serverUrl.isBlank()) {
            return SyncExecutionResult(ok = false, message = "请先配置服务器地址")
        }
        val token = preferences.getDecryptedSyncToken()
        if (token.isNullOrBlank()) {
            return SyncExecutionResult(ok = false, message = "未配置具有 sync 权限的设备同步令牌")
        }

        val authHeader = "Bearer $token"
        val (deviceId, deviceName) = preferences.ensureDeviceIdentity()
        var totalPulled = 0
        var totalPushed = 0
        var totalConflicts = 0
        var cursor = settings.lastPulledSeq

        return try {
            // 1. Pull 远端增量（分页拉取直至 hasMore = false）
            var pages = 0
            while (pages < 20) {
                pages += 1
                val pullRes = api.pullSyncChanges(authHeader, cursor = cursor, limit = 200)
                if (!pullRes.isSuccessful) {
                    val err = ApiClientFactory.parseErrorBody(pullRes.errorBody()?.string())
                    val msg = err?.message ?: "拉取失败（HTTP ${pullRes.code()}）"
                    preferences.updateSyncProgress(status = "error", message = msg)
                    return SyncExecutionResult(ok = false, message = msg)
                }
                val payload = pullRes.body() ?: break
                for (item in payload.changes) {
                    if (item.entityType !in allowedEntities) continue
                    val applied = applyRemoteChange(item)
                    if (applied) totalPulled += 1
                }
                cursor = payload.nextCursor
                if (!payload.hasMore || payload.changes.isEmpty()) break
            }

            // 2. Push 本地待同步队列（仅白名单实体）
            val pending = database.syncDao().getPendingOutbox(200)
                .filter { it.entityType in allowedEntities }

            if (pending.isNotEmpty()) {
                val pushItems = mutableListOf<SyncPushChangeDto>()
                for (entry in pending) {
                    if (entry.op == "delete") {
                        pushItems.add(
                            SyncPushChangeDto(
                                entityType = entry.entityType,
                                entityId = entry.entityId,
                                op = "delete",
                                baseRevision = entry.baseRevision,
                                revision = entry.revision,
                                updatedAt = entry.updatedAt,
                                data = null,
                            )
                        )
                    } else {
                        val rowJson = buildLocalRowJson(entry.entityType, entry.entityId)
                        if (rowJson != null) {
                            pushItems.add(
                                SyncPushChangeDto(
                                    entityType = entry.entityType,
                                    entityId = entry.entityId,
                                    op = "upsert",
                                    baseRevision = entry.baseRevision,
                                    revision = entry.revision,
                                    updatedAt = entry.updatedAt,
                                    data = rowJson,
                                )
                            )
                        } else {
                            database.syncDao().removeOutbox(entry.entityType, entry.entityId)
                        }
                    }
                }

                if (pushItems.isNotEmpty()) {
                    val pushRes = api.pushSyncChanges(
                        bearerAuth = authHeader,
                        body = SyncPushRequest(
                            deviceId = deviceId,
                            deviceName = deviceName,
                            changes = pushItems,
                        ),
                    )
                    if (!pushRes.isSuccessful) {
                        val err = ApiClientFactory.parseErrorBody(pushRes.errorBody()?.string())
                        val msg = err?.message ?: "推送失败（HTTP ${pushRes.code()}）"
                        preferences.updateSyncProgress(lastPulledSeq = cursor, status = "error", message = msg)
                        return SyncExecutionResult(ok = false, pulled = totalPulled, message = msg)
                    }
                    val pushBody = pushRes.body()
                    val conflictKeys = mutableSetOf<String>()
                    if (pushBody != null) {
                        totalPushed = pushBody.applied
                        for (conflict in pushBody.conflicts) {
                            conflictKeys.add("${conflict.entityType}:${conflict.entityId}")
                            totalConflicts += 1
                            handlePushConflict(conflict.entityType, conflict.entityId, conflict.localRevision, conflict.remoteRevision, conflict.remoteData, conflict.reason)
                        }
                    }
                    // 对成功或已处理的项清理 outbox 并刷新基线
                    for (item in pushItems) {
                        val key = "${item.entityType}:${item.entityId}"
                        if (key !in conflictKeys) {
                            markLocalSynced(item.entityType, item.entityId, item.revision ?: 1)
                            database.syncDao().removeOutbox(item.entityType, item.entityId)
                        } else {
                            database.syncDao().removeOutbox(item.entityType, item.entityId)
                        }
                    }
                }
            }

            val summaryMsg = buildString {
                append("同步完成：拉取 $totalPulled 条，推送 $totalPushed 条")
                if (totalConflicts > 0) append("，保留 $totalConflicts 条冲突副本")
            }
            preferences.updateSyncProgress(lastPulledSeq = cursor, status = "ok", message = summaryMsg)
            SyncExecutionResult(
                ok = true,
                pulled = totalPulled,
                pushed = totalPushed,
                conflicts = totalConflicts,
                message = summaryMsg,
            )
        } catch (e: Exception) {
            val msg = e.message ?: "同步发生网络异常"
            preferences.updateSyncProgress(lastPulledSeq = cursor, status = "error", message = msg)
            SyncExecutionResult(ok = false, pulled = totalPulled, pushed = totalPushed, conflicts = totalConflicts, message = msg)
        }
    }

    private suspend fun applyRemoteChange(item: SyncChangeItemDto): Boolean {
        if (item.op == "delete") {
            when (item.entityType) {
                "capture" -> database.captureDao().deleteById(item.entityId)
                "attempt" -> database.attemptDao().deleteById(item.entityId)
                "schedule" -> database.scheduleDao().deleteById(item.entityId)
                "topic" -> database.topicDao().deleteTopicById(item.entityId)
                "topic_member" -> database.topicDao().deleteMemberById(item.entityId)
            }
            database.syncDao().removeOutbox(item.entityType, item.entityId)
            return true
        }
        val data = item.data ?: return false
        return upsertFromRemoteJson(item.entityType, item.entityId, data)
    }

    private suspend fun upsertFromRemoteJson(entityType: String, entityId: String, data: JsonObject): Boolean {
        return when (entityType) {
            "capture" -> {
                val rawText = data.str("raw_text") ?: return false
                val rev = data.int("revision") ?: 1
                val existing = database.captureDao().getById(entityId)
                if (existing != null && existing.syncPending && existing.rawText != rawText) {
                    saveConflictCopy(
                        entityType = "capture",
                        entityId = entityId,
                        localTitle = existing.rawText.take(40),
                        localContent = existing.rawText,
                        localRev = existing.revision,
                        remoteRev = rev,
                        reason = "拉取云端更新时检测到本机有未同步修改，已保留云端版并另存本机副本。",
                    )
                }
                database.captureDao().upsert(
                    CaptureEntity(
                        id = entityId,
                        rawText = rawText,
                        revision = rev,
                        createdAt = data.long("created_at") ?: System.currentTimeMillis(),
                        updatedAt = data.long("updated_at") ?: System.currentTimeMillis(),
                        archivedAt = data.long("archived_at"),
                        kind = data.str("kind") ?: "thought",
                        baseRevision = rev,
                        syncPending = false,
                    )
                )
                true
            }
            "attempt" -> {
                val step = data.str("step") ?: return false
                val rev = data.int("revision") ?: 1
                database.attemptDao().upsert(
                    AttemptEntity(
                        id = entityId,
                        captureId = data.str("capture_id"),
                        step = step,
                        state = data.str("state") ?: "todo",
                        resultText = data.str("result_text"),
                        outcome = data.str("outcome"),
                        sourceUrl = data.str("source_url"),
                        observedAt = data.long("observed_at"),
                        revision = rev,
                        createdAt = data.long("created_at") ?: System.currentTimeMillis(),
                        updatedAt = data.long("updated_at") ?: System.currentTimeMillis(),
                        origin = data.str("origin") ?: "manual",
                        actionDescription = data.str("action_description"),
                        estimatedMinutes = data.int("estimated_minutes"),
                        topicId = data.str("topic_id"),
                        baseRevision = rev,
                        syncPending = false,
                    )
                )
                true
            }
            "schedule" -> {
                val startsAt = data.long("starts_at") ?: return false
                val endsAt = data.long("ends_at") ?: return false
                val rev = data.int("revision") ?: 1
                val attemptId = data.str("attempt_id")
                val fallbackTitle = if (attemptId != null) {
                    database.attemptDao().getById(attemptId)?.step
                } else null
                database.scheduleDao().upsert(
                    ScheduleEntity(
                        id = entityId,
                        attemptId = attemptId,
                        title = data.str("title") ?: fallbackTitle ?: data.str("note") ?: "已安排日程",
                        category = data.str("category") ?: if (attemptId != null) "practice" else "personal",
                        allDay = (data.int("all_day") ?: 0) == 1,
                        location = data.str("location"),
                        source = data.str("source") ?: "manual",
                        topicId = data.str("topic_id"),
                        protectedBlock = (data.int("protected") ?: 0) == 1,
                        recurrenceJson = data.str("recurrence_json"),
                        startsAt = startsAt,
                        endsAt = endsAt,
                        timezone = data.str("timezone") ?: "Asia/Shanghai",
                        note = data.str("note"),
                        status = data.str("status") ?: "active",
                        revision = rev,
                        createdAt = data.long("created_at") ?: System.currentTimeMillis(),
                        updatedAt = data.long("updated_at") ?: System.currentTimeMillis(),
                        cancelledAt = data.long("cancelled_at"),
                        baseRevision = rev,
                        syncPending = false,
                    )
                )
                true
            }
            "topic" -> {
                val title = data.str("title") ?: return false
                val rev = data.int("revision") ?: 1
                database.topicDao().upsertTopic(
                    TopicEntity(
                        id = entityId,
                        title = title,
                        description = data.str("description"),
                        category = data.str("category"),
                        exploringQuestion = data.str("exploring_question"),
                        continueNote = data.str("continue_note"),
                        revision = rev,
                        archivedAt = data.long("archived_at"),
                        createdAt = data.long("created_at") ?: System.currentTimeMillis(),
                        updatedAt = data.long("updated_at") ?: System.currentTimeMillis(),
                        baseRevision = rev,
                        syncPending = false,
                    )
                )
                true
            }
            "topic_member" -> {
                val topicId = data.str("topic_id") ?: return false
                val captureId = data.str("capture_id") ?: return false
                database.topicDao().upsertMember(
                    TopicMemberEntity(
                        id = entityId,
                        topicId = topicId,
                        captureId = captureId,
                        memberKind = data.str("member_kind") ?: "thought",
                        createdAt = data.long("created_at") ?: System.currentTimeMillis(),
                        syncPending = false,
                    )
                )
                true
            }
            else -> false
        }
    }

    private suspend fun buildLocalRowJson(entityType: String, entityId: String): JsonObject? {
        return when (entityType) {
            "capture" -> {
                val c = database.captureDao().getById(entityId) ?: return null
                buildJsonObject {
                    put("id", JsonPrimitive(c.id))
                    put("raw_text", JsonPrimitive(c.rawText))
                    put("revision", JsonPrimitive(c.revision))
                    put("created_at", JsonPrimitive(c.createdAt))
                    put("updated_at", JsonPrimitive(c.updatedAt))
                    put("archived_at", c.archivedAt?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("kind", JsonPrimitive(c.kind))
                }
            }
            "topic" -> {
                val t = database.topicDao().getById(entityId) ?: return null
                buildJsonObject {
                    put("id", JsonPrimitive(t.id))
                    put("title", JsonPrimitive(t.title))
                    put("exploring_question", t.exploringQuestion?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("continue_note", t.continueNote?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("next_attempt_id", JsonNull)
                    put("next_attempt_cleared_reason", JsonNull)
                    put("revision", JsonPrimitive(t.revision))
                    put("archived_at", t.archivedAt?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("created_at", JsonPrimitive(t.createdAt))
                    put("updated_at", JsonPrimitive(t.updatedAt))
                    put("description", t.description?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("category", t.category?.let { JsonPrimitive(it) } ?: JsonNull)
                }
            }
            "attempt" -> {
                val a = database.attemptDao().getById(entityId) ?: return null
                buildJsonObject {
                    put("id", JsonPrimitive(a.id))
                    put("capture_id", a.captureId?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("step", JsonPrimitive(a.step))
                    put("state", JsonPrimitive(a.state))
                    put("result_text", a.resultText?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("outcome", a.outcome?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("source_url", a.sourceUrl?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("observed_at", a.observedAt?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("revision", JsonPrimitive(a.revision))
                    put("created_at", JsonPrimitive(a.createdAt))
                    put("updated_at", JsonPrimitive(a.updatedAt))
                    put("origin", JsonPrimitive(a.origin))
                    put("action_description", a.actionDescription?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("estimated_minutes", a.estimatedMinutes?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("topic_id", a.topicId?.let { JsonPrimitive(it) } ?: JsonNull)
                }
            }
            "schedule" -> {
                val s = database.scheduleDao().getById(entityId) ?: return null
                buildJsonObject {
                    put("id", JsonPrimitive(s.id))
                    put("attempt_id", s.attemptId?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("title", JsonPrimitive(s.title))
                    put("description", JsonNull)
                    put("category", JsonPrimitive(s.category))
                    put("all_day", JsonPrimitive(if (s.allDay) 1 else 0))
                    put("location", s.location?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("source", JsonPrimitive(s.source))
                    put("topic_id", s.topicId?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("plan_id", JsonNull)
                    put("plan_step_id", JsonNull)
                    put("protected", JsonPrimitive(if (s.protectedBlock) 1 else 0))
                    put("recurrence_json", s.recurrenceJson?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("starts_at", JsonPrimitive(s.startsAt))
                    put("ends_at", JsonPrimitive(s.endsAt))
                    put("timezone", JsonPrimitive(s.timezone))
                    put("note", s.note?.let { JsonPrimitive(it) } ?: JsonNull)
                    put("status", JsonPrimitive(s.status))
                    put("revision", JsonPrimitive(s.revision))
                    put("created_at", JsonPrimitive(s.createdAt))
                    put("updated_at", JsonPrimitive(s.updatedAt))
                    put("cancelled_at", s.cancelledAt?.let { JsonPrimitive(it) } ?: JsonNull)
                }
            }
            else -> null
        }
    }

    private suspend fun handlePushConflict(
        entityType: String,
        entityId: String,
        localRev: Int,
        remoteRev: Int,
        remoteData: JsonObject?,
        reason: String,
    ) {
        val localText = when (entityType) {
            "capture" -> database.captureDao().getById(entityId)?.rawText
            "attempt" -> database.attemptDao().getById(entityId)?.let { "${it.step}\n${it.resultText.orEmpty()}" }
            "schedule" -> database.scheduleDao().getById(entityId)?.let { "${it.title} (${it.note.orEmpty()})" }
            else -> null
        }
        if (!localText.isNullOrBlank()) {
            saveConflictCopy(
                entityType = entityType,
                entityId = entityId,
                localTitle = localText.take(40),
                localContent = localText,
                localRev = localRev,
                remoteRev = remoteRev,
                reason = reason.ifBlank { "推送时云端已更新，已采用云端版并另存本机冲突副本" },
            )
        }
        if (remoteData != null) {
            upsertFromRemoteJson(entityType, entityId, remoteData)
        }
    }

    private suspend fun saveConflictCopy(
        entityType: String,
        entityId: String,
        localTitle: String,
        localContent: String,
        localRev: Int,
        remoteRev: Int,
        reason: String,
    ) {
        val now = System.currentTimeMillis()
        val copyId = "cap-conflict-${now}-${UUID.randomUUID().toString().take(6)}"
        val copyText = "[同步冲突副本 · $entityType]\n原记录 ID：$entityId\n说明：$reason\n\n$localContent"
        database.captureDao().upsert(
            CaptureEntity(
                id = copyId,
                rawText = copyText.take(4000),
                revision = 1,
                createdAt = now,
                updatedAt = now,
                kind = "thought",
                syncPending = false,
            )
        )
        database.syncDao().insertConflict(
            SyncConflictEntity(
                id = "conf-${UUID.randomUUID().toString().take(12)}",
                entityType = entityType,
                entityId = entityId,
                conflictCopyId = copyId,
                localRevision = localRev,
                remoteRevision = remoteRev,
                summary = "$localTitle — $reason",
                resolved = false,
                createdAt = now,
            )
        )
    }

    private suspend fun markLocalSynced(entityType: String, entityId: String, rev: Int) {
        when (entityType) {
            "capture" -> database.captureDao().getById(entityId)?.let {
                database.captureDao().upsert(it.copy(baseRevision = rev, syncPending = false))
            }
            "attempt" -> database.attemptDao().getById(entityId)?.let {
                database.attemptDao().upsert(it.copy(baseRevision = rev, syncPending = false))
            }
            "schedule" -> database.scheduleDao().getById(entityId)?.let {
                database.scheduleDao().upsert(it.copy(baseRevision = rev, syncPending = false))
            }
            "topic" -> database.topicDao().getById(entityId)?.let {
                database.topicDao().upsertTopic(it.copy(baseRevision = rev, syncPending = false))
            }
        }
    }

    private fun JsonObject.str(key: String): String? {
        val el = this[key] ?: return null
        if (el is JsonNull) return null
        return runCatching { el.jsonPrimitive.content }.getOrNull()
    }

    private fun JsonObject.int(key: String): Int? {
        val el = this[key] ?: return null
        if (el is JsonNull) return null
        return runCatching { el.jsonPrimitive.intOrNull }.getOrNull()
    }

    private fun JsonObject.long(key: String): Long? {
        val el = this[key] ?: return null
        if (el is JsonNull) return null
        return runCatching { el.jsonPrimitive.longOrNull }.getOrNull()
    }

    companion object {
        private const val PERIODIC_WORK_NAME = "shinian_periodic_incremental_sync"

        fun schedulePeriodicSync(context: Context, enabled: Boolean) {
            val wm = WorkManager.getInstance(context)
            if (!enabled) {
                wm.cancelUniqueWork(PERIODIC_WORK_NAME)
                return
            }
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val req = PeriodicWorkRequestBuilder<SyncWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()
            wm.enqueueUniquePeriodicWork(
                PERIODIC_WORK_NAME,
                ExistingPeriodicWorkPolicy.UPDATE,
                req,
            )
        }
    }
}

class SyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext as? ShinianApp ?: return Result.success()
        val settings = app.container.preferences.getSettingsSnapshot()
        if (!settings.syncEnabled || settings.appMode != AppMode.LINKED) {
            return Result.success()
        }
        val outcome = app.container.syncEngine.runIncrementalSync(requireEnabledFlag = true)
        return if (outcome.ok) Result.success() else Result.retry()
    }
}
