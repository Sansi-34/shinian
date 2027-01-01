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
import com.shinian.app.data.local.SyncOutboxEntity
import com.shinian.app.data.local.SyncPendingRemoteEntity
import com.shinian.app.data.local.SyncRemoteExtraEntity
import com.shinian.app.data.local.TopicEntity
import com.shinian.app.data.local.TopicMemberEntity
import com.shinian.app.data.local.WorkspaceArchiveEntity
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.ShinianApiService
import com.shinian.app.data.remote.SyncChangeItemDto
import com.shinian.app.data.remote.SyncPushChangeDto
import com.shinian.app.data.remote.SyncPushConflictDto
import com.shinian.app.data.remote.SyncPushRequest
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.util.UUID
import java.util.concurrent.TimeUnit

data class SyncExecutionResult(
    val ok: Boolean,
    val pulled: Int = 0,
    val pushed: Int = 0,
    val conflicts: Int = 0,
    val rejected: Int = 0,
    val dependencyWaits: Int = 0,
    val unconfirmed: Int = 0,
    val pendingRemoteCount: Int = 0,
    val paused: Boolean = false,
    val busy: Boolean = false,
    val needsServerUpgrade: Boolean = false,
    val hasMorePullPending: Boolean = false,
    val message: String,
)

data class OfflineMergeScope(
    val captureCount: Int = 0,
    val topicCount: Int = 0,
    val topicMemberCount: Int = 0,
    val attemptCount: Int = 0,
    val scheduleCount: Int = 0,
    val pendingOutboxCount: Int = 0,
    val failedOutboxCount: Int = 0,
) {
    val totalRecords: Int
        get() = captureCount + topicCount + topicMemberCount + attemptCount + scheduleCount
}

@Serializable
private data class ArchivedWorkspacePayload(
    val archivedAt: Long,
    val reason: String,
    val serverUrl: String,
    val accountId: String,
    val workspaceId: String,
    val captures: List<ArchivedCapture> = emptyList(),
    val topics: List<ArchivedTopic> = emptyList(),
    val topicMembers: List<ArchivedTopicMember> = emptyList(),
    val attempts: List<ArchivedAttempt> = emptyList(),
    val schedules: List<ArchivedSchedule> = emptyList(),
    val pendingOutboxCount: Int = 0,
)

@Serializable
private data class ArchivedCapture(
    val id: String,
    val rawText: String,
    val revision: Int,
    val createdAt: Long,
    val updatedAt: Long,
    val archivedAt: Long? = null,
    val kind: String = "thought",
)

@Serializable
private data class ArchivedTopic(
    val id: String,
    val title: String,
    val description: String? = null,
    val category: String? = null,
    val exploringQuestion: String? = null,
    val continueNote: String? = null,
    val revision: Int,
    val archivedAt: Long? = null,
    val createdAt: Long,
    val updatedAt: Long,
)

@Serializable
private data class ArchivedTopicMember(
    val id: String,
    val topicId: String,
    val captureId: String,
    val memberKind: String = "thought",
    val createdAt: Long,
)

@Serializable
private data class ArchivedAttempt(
    val id: String,
    val captureId: String? = null,
    val step: String,
    val state: String,
    val resultText: String? = null,
    val outcome: String? = null,
    val sourceUrl: String? = null,
    val observedAt: Long? = null,
    val revision: Int,
    val createdAt: Long,
    val updatedAt: Long,
    val origin: String = "manual",
    val actionDescription: String? = null,
    val estimatedMinutes: Int? = null,
    val topicId: String? = null,
)

@Serializable
private data class ArchivedSchedule(
    val id: String,
    val attemptId: String? = null,
    val title: String,
    val category: String,
    val allDay: Boolean,
    val location: String? = null,
    val source: String = "manual",
    val topicId: String? = null,
    val protectedBlock: Boolean = false,
    val recurrenceJson: String? = null,
    val startsAt: Long,
    val endsAt: Long,
    val timezone: String,
    val note: String? = null,
    val status: String,
    val revision: Int,
    val createdAt: Long,
    val updatedAt: Long,
    val cancelledAt: Long? = null,
    val captureId: String? = null,
    val capturePreview: String? = null,
)

/**
 * 拾念 0.1.6 Android 双向增量同步引擎。
 *
 * 核心安全与可靠性保证：
 * 1. 进程内互斥锁（Mutex）：防止手动同步、后台 WorkManager 与工作空间切换并发串写；
 * 2. 工作空间强绑定：每次请求强制携带 `X-Shinian-Workspace-Id` 并校验响应头与 `bindingEpoch`；
 *    收到 401/403/409 或工作空间头缺失/不匹配立即暂停自动同步并保留本地全部记录与队列；
 * 3. Pull 分页（最高 50 页 × 200 条）：整页校验通过且事务提交后才持久化推进游标，
 *    缺父暂存 `sync_pending_remote` 等父到达自动补写，覆盖全部 5 类实体的冲突与远端删除保全；
 * 4. Push 多批依赖排序与未建模字段透传（`sync_remote_extras`），严格按 `itemResults[]` 逐条核对
 *    发送快照（`seq/op/revision`），彻底消除整批误清、在途再编辑丢字、旧服务无回执误报成功；
 * 5. 切换服务器/账号/工作空间时自动将旧草稿打包隔离至 `workspace_archives` 并支持一键取回。
 */
class SyncEngine(
    private val store: SyncStore,
    private val runtime: SyncRuntimePrefs,
    private val syncApiFactory: (String) -> ShinianApiService = { url -> ApiClientFactory.createIsolatedService(url) },
) {
    constructor(
        context: Context,
        database: ShinianDatabase,
        preferences: AppPreferences,
    ) : this(
        store = RoomSyncStore(database),
        runtime = AppPreferencesSyncRuntime(context, preferences),
    )

    private val syncMutex = Mutex()
    private val allowedEntities = SyncProtocolPolicy.ALLOWED_ENTITIES

    /**
     * 校验当前已绑定设备令牌状态（独立无 Cookie 客户端，严格核对工作空间头/体与写入权限）。
     */
    suspend fun testSyncToken(): Result<String> {
        val state = runtime.getStateSnapshot()
        val targetUrl = state.boundServerUrl.ifBlank { state.serverUrl }
        if (targetUrl.isBlank()) {
            return Result.failure(IllegalStateException("请先填写拾念服务器地址"))
        }
        val token = runtime.getDecryptedSyncToken()
        if (token.isNullOrBlank()) {
            return Result.failure(IllegalStateException("请先配对设备或保存具有 sync 权限的设备同步令牌（shn_...）"))
        }
        val expectedWs = state.boundWorkspaceId.ifBlank { null }
        val api = syncApiFactory(targetUrl)
        return runCatching {
            val res = api.getSyncStatus(
                bearerAuth = "Bearer $token",
                workspaceId = expectedWs,
            )
            val err = if (!res.isSuccessful) ApiClientFactory.parseErrorBody(res.errorBody()?.string()) else null
            val validated = SyncProtocolPolicy.validateSyncStatusResponse(
                httpCode = res.code(),
                body = res.body(),
                headerWorkspaceId = res.headers()[SyncProtocolPolicy.WORKSPACE_HEADER],
                expectedWorkspaceId = expectedWs,
                requireCanPush = true,
                errorMessage = err?.message ?: err?.error,
            ).getOrElse { ex ->
                if (ex is SyncAuthPausedException || ex is SyncWorkspaceMismatchException) {
                    runtime.pauseSyncWithReason(ex.message ?: "同步鉴权或工作空间校验失败")
                }
                throw ex
            }

            if (expectedWs == null) {
                runtime.bindWorkspaceOnExistingToken(
                    serverUrl = targetUrl,
                    workspaceId = validated.workspaceId,
                    accountId = state.accountId,
                    rawToken = token,
                    tokenId = state.boundTokenId,
                    tokenName = state.boundTokenName.ifBlank { runtime.ensureDeviceIdentity().second },
                )
            } else {
                runtime.clearSyncPausedReason()
            }
            "校验通过 · 工作空间 ${validated.workspaceId} · 协议 ${validated.protocolVersion} · 云端序列 #${validated.latestSeq}"
        }
    }

    /**
     * 统计当前本地离线/未合并数据规模（供首次同步范围确认对话框展示）。
     */
    suspend fun inspectOfflineMergeScope(): OfflineMergeScope {
        val captures = store.getAllCaptures()
        val topics = store.getAllTopics()
        val members = store.getAllTopicMembers()
        val attempts = store.getAllAttempts()
        val schedules = store.getAllSchedules()
        val outbox = store.getAllOutbox()
        val failed = outbox.count { it.status == "rejected" || it.status == "dependency_wait" || it.status == "retryable" }
        return OfflineMergeScope(
            captureCount = captures.size,
            topicCount = topics.size,
            topicMemberCount = members.size,
            attemptCount = attempts.size,
            scheduleCount = schedules.size,
            pendingOutboxCount = outbox.size,
            failedOutboxCount = failed,
        )
    }

    /**
     * 将失败/拒绝/缺依赖的待同步记录重置为待推送并立即重新发起一轮同步。
     */
    suspend fun retryFailedOutboxAndSync(): SyncExecutionResult {
        val resetCount = syncMutex.withLock { store.resetFailedOutboxForRetry() }
        val result = runIncrementalSync(requireEnabledFlag = false)
        return if (resetCount > 0 && result.ok) {
            result.copy(message = "已重试 $resetCount 条失败记录 · ${result.message}")
        } else {
            result
        }
    }

    /**
     * 切换服务器、账号或工作空间前调用：在互斥锁与事务保护下，把旧工作空间所有记录及未上传草稿
     * 完整打包保存至 `workspace_archives`，随后清空当前活跃工作空间表，避免跨工作空间串写或丢稿。
     */
    suspend fun archiveAndResetWorkspaceIfNeeded(
        oldServerUrl: String,
        oldAccountId: String,
        oldWorkspaceId: String,
        reason: String,
    ): WorkspaceArchiveEntity? = syncMutex.withLock {
        store.withTransaction {
            val captures = store.getAllCaptures()
            val topics = store.getAllTopics()
            val members = store.getAllTopicMembers()
            val attempts = store.getAllAttempts()
            val schedules = store.getAllSchedules()
            val outbox = store.getAllOutbox()
            val total = captures.size + topics.size + members.size + attempts.size + schedules.size

            var createdArchive: WorkspaceArchiveEntity? = null
            if (total > 0 || outbox.isNotEmpty()) {
                val now = System.currentTimeMillis()
                val payload = ArchivedWorkspacePayload(
                    archivedAt = now,
                    reason = reason,
                    serverUrl = oldServerUrl,
                    accountId = oldAccountId,
                    workspaceId = oldWorkspaceId,
                    captures = captures.map {
                        ArchivedCapture(it.id, it.rawText, it.revision, it.createdAt, it.updatedAt, it.archivedAt, it.kind)
                    },
                    topics = topics.map {
                        ArchivedTopic(it.id, it.title, it.description, it.category, it.exploringQuestion, it.continueNote, it.revision, it.archivedAt, it.createdAt, it.updatedAt)
                    },
                    topicMembers = members.map {
                        ArchivedTopicMember(it.id, it.topicId, it.captureId, it.memberKind, it.createdAt)
                    },
                    attempts = attempts.map {
                        ArchivedAttempt(it.id, it.captureId, it.step, it.state, it.resultText, it.outcome, it.sourceUrl, it.observedAt, it.revision, it.createdAt, it.updatedAt, it.origin, it.actionDescription, it.estimatedMinutes, it.topicId)
                    },
                    schedules = schedules.map {
                        ArchivedSchedule(it.id, it.attemptId, it.title, it.category, it.allDay, it.location, it.source, it.topicId, it.protectedBlock, it.recurrenceJson, it.startsAt, it.endsAt, it.timezone, it.note, it.status, it.revision, it.createdAt, it.updatedAt, it.cancelledAt, it.captureId, it.capturePreview)
                    },
                    pendingOutboxCount = outbox.size,
                )
                val wsKey = listOf(oldServerUrl.ifBlank { "offline" }, oldWorkspaceId.ifBlank { oldAccountId.ifBlank { "local" } })
                    .joinToString("::")
                val summary = buildString {
                    append(reason)
                    append("：")
                    append("${captures.size} 念头 · ${topics.size} 主题 · ${attempts.size} 行动 · ${schedules.size} 日程")
                    if (outbox.isNotEmpty()) append("（含 ${outbox.size} 条未同步草稿）")
                }
                createdArchive = WorkspaceArchiveEntity(
                    id = "wsarc-$now-${UUID.randomUUID().toString().replace("-", "").take(6)}",
                    workspaceKey = wsKey,
                    serverUrl = oldServerUrl,
                    accountId = oldAccountId,
                    workspaceId = oldWorkspaceId,
                    summary = summary,
                    recordCount = total,
                    payloadJson = ApiClientFactory.json.encodeToString(payload),
                    restored = false,
                    archivedAt = now,
                )
                store.insertWorkspaceArchive(createdArchive)
            }
            store.clearActiveWorkspaceTables()
            createdArchive
        }
    }

    /**
     * 将已隔离的旧工作空间草稿档案安全取回到当前本地库（防 ID 冲突重映射并全部入队待同步）。
     */
    suspend fun restoreWorkspaceArchive(archiveId: String): Result<Int> = syncMutex.withLock {
        runCatching {
            val archive = store.getWorkspaceArchiveById(archiveId)
                ?: throw IllegalStateException("未找到对应的工作空间归档记录")
            val payload = ApiClientFactory.json.decodeFromString<ArchivedWorkspacePayload>(archive.payloadJson)
            val now = System.currentTimeMillis()
            var restoredCount = 0

            store.withTransaction {
                val topicIdMap = mutableMapOf<String, String>()
                val captureIdMap = mutableMapOf<String, String>()
                val attemptIdMap = mutableMapOf<String, String>()

                for (t in payload.topics) {
                    val newId = if (store.getTopic(t.id) == null) t.id else "top-rst-$now-${UUID.randomUUID().toString().take(6)}"
                    topicIdMap[t.id] = newId
                    store.upsertTopic(
                        TopicEntity(
                            id = newId,
                            title = t.title,
                            description = t.description,
                            category = t.category,
                            exploringQuestion = t.exploringQuestion,
                            continueNote = t.continueNote,
                            revision = 1,
                            archivedAt = t.archivedAt,
                            createdAt = t.createdAt,
                            updatedAt = now,
                            baseRevision = null,
                            syncPending = true,
                        )
                    )
                    store.enqueueOutbox(
                        SyncOutboxEntity(
                            entityType = "topic",
                            entityId = newId,
                            op = "upsert",
                            baseRevision = null,
                            revision = 1,
                            updatedAt = now,
                            status = "pending",
                            payloadSnapshot = t.title.take(120),
                        )
                    )
                    restoredCount += 1
                }

                for (c in payload.captures) {
                    val newId = if (store.getCapture(c.id) == null) c.id else "cap-rst-$now-${UUID.randomUUID().toString().take(6)}"
                    captureIdMap[c.id] = newId
                    store.upsertCapture(
                        CaptureEntity(
                            id = newId,
                            rawText = c.rawText,
                            revision = 1,
                            createdAt = c.createdAt,
                            updatedAt = now,
                            archivedAt = c.archivedAt,
                            kind = c.kind,
                            baseRevision = null,
                            syncPending = true,
                        )
                    )
                    store.enqueueOutbox(
                        SyncOutboxEntity(
                            entityType = "capture",
                            entityId = newId,
                            op = "upsert",
                            baseRevision = null,
                            revision = 1,
                            updatedAt = now,
                            status = "pending",
                            payloadSnapshot = c.rawText.take(200),
                        )
                    )
                    restoredCount += 1
                }

                for (m in payload.topicMembers) {
                    val mappedTopic = topicIdMap[m.topicId] ?: m.topicId
                    val mappedCapture = captureIdMap[m.captureId] ?: m.captureId
                    if (store.getTopic(mappedTopic) == null || store.getCapture(mappedCapture) == null) continue
                    val newId = if (store.getTopicMember(m.id) == null) m.id else "tm-rst-$now-${UUID.randomUUID().toString().take(6)}"
                    store.upsertTopicMember(
                        TopicMemberEntity(
                            id = newId,
                            topicId = mappedTopic,
                            captureId = mappedCapture,
                            memberKind = m.memberKind,
                            createdAt = m.createdAt,
                            syncPending = true,
                        )
                    )
                    store.enqueueOutbox(
                        SyncOutboxEntity(
                            entityType = "topic_member",
                            entityId = newId,
                            op = "upsert",
                            baseRevision = null,
                            revision = 1,
                            updatedAt = now,
                            status = "pending",
                            payloadSnapshot = "$mappedTopic->$mappedCapture",
                        )
                    )
                    restoredCount += 1
                }

                for (a in payload.attempts) {
                    val newId = if (store.getAttempt(a.id) == null) a.id else "att-rst-$now-${UUID.randomUUID().toString().take(6)}"
                    attemptIdMap[a.id] = newId
                    val mappedCapture = a.captureId?.let { captureIdMap[it] ?: it }
                    val mappedTopic = a.topicId?.let { topicIdMap[it] ?: it }
                    store.upsertAttempt(
                        AttemptEntity(
                            id = newId,
                            captureId = mappedCapture,
                            step = a.step,
                            state = a.state,
                            resultText = a.resultText,
                            outcome = a.outcome,
                            sourceUrl = a.sourceUrl,
                            observedAt = a.observedAt,
                            revision = 1,
                            createdAt = a.createdAt,
                            updatedAt = now,
                            origin = a.origin,
                            actionDescription = a.actionDescription,
                            estimatedMinutes = a.estimatedMinutes,
                            topicId = mappedTopic,
                            baseRevision = null,
                            syncPending = true,
                        )
                    )
                    store.enqueueOutbox(
                        SyncOutboxEntity(
                            entityType = "attempt",
                            entityId = newId,
                            op = "upsert",
                            baseRevision = null,
                            revision = 1,
                            updatedAt = now,
                            status = "pending",
                            payloadSnapshot = a.step.take(200),
                        )
                    )
                    restoredCount += 1
                }

                for (s in payload.schedules) {
                    val newId = if (store.getSchedule(s.id) == null) s.id else "sch-rst-$now-${UUID.randomUUID().toString().take(6)}"
                    val mappedAttempt = s.attemptId?.let { attemptIdMap[it] ?: it }
                    val mappedTopic = s.topicId?.let { topicIdMap[it] ?: it }
                    val mappedCapture = s.captureId?.let { captureIdMap[it] ?: it }
                    store.upsertSchedule(
                        ScheduleEntity(
                            id = newId,
                            attemptId = mappedAttempt,
                            title = s.title,
                            category = s.category,
                            allDay = s.allDay,
                            location = s.location,
                            source = s.source,
                            topicId = mappedTopic,
                            protectedBlock = s.protectedBlock,
                            recurrenceJson = s.recurrenceJson,
                            startsAt = s.startsAt,
                            endsAt = s.endsAt,
                            timezone = s.timezone,
                            note = s.note,
                            status = s.status,
                            revision = 1,
                            createdAt = s.createdAt,
                            updatedAt = now,
                            cancelledAt = s.cancelledAt,
                            captureId = mappedCapture,
                            capturePreview = s.capturePreview,
                            baseRevision = null,
                            syncPending = true,
                        )
                    )
                    store.enqueueOutbox(
                        SyncOutboxEntity(
                            entityType = "schedule",
                            entityId = newId,
                            op = "upsert",
                            baseRevision = null,
                            revision = 1,
                            updatedAt = now,
                            status = "pending",
                            payloadSnapshot = s.title.take(200),
                        )
                    )
                    restoredCount += 1
                }

                store.markWorkspaceArchiveRestored(archiveId)
            }
            restoredCount
        }
    }

    /**
     * 执行一轮完整的 0.1.6 双向增量同步。
     */
    suspend fun runIncrementalSync(requireEnabledFlag: Boolean = true): SyncExecutionResult {
        if (!syncMutex.tryLock()) {
            return SyncExecutionResult(
                ok = false,
                busy = true,
                message = "同步正在进行中，请稍候完成后再试",
            )
        }
        try {
            return runIncrementalSyncLocked(requireEnabledFlag)
        } finally {
            syncMutex.unlock()
        }
    }

    private suspend fun runIncrementalSyncLocked(requireEnabledFlag: Boolean): SyncExecutionResult {
        var state = runtime.getStateSnapshot()
        if (requireEnabledFlag && (!state.syncEnabled || state.appMode != AppMode.LINKED)) {
            return SyncExecutionResult(ok = false, message = "多端同步尚未开启，未执行任何上传")
        }
        if (requireEnabledFlag && state.syncPausedReason.isNotBlank()) {
            return SyncExecutionResult(ok = false, paused = true, message = state.syncPausedReason)
        }

        val boundUrl = state.boundServerUrl.ifBlank { state.serverUrl }
        if (boundUrl.isBlank()) {
            return SyncExecutionResult(ok = false, message = "请先配置并确认拾念服务器地址")
        }
        if (state.boundServerUrl.isNotBlank() && state.serverUrl.isNotBlank() && state.boundServerUrl != state.serverUrl) {
            val msg = "当前服务器地址与已绑定同步目标不一致，已拒绝同步以防跨实例串写。"
            runtime.pauseSyncWithReason(msg, lastPulledSeq = state.lastPulledSeq)
            return SyncExecutionResult(ok = false, paused = true, message = msg)
        }

        val token = runtime.getDecryptedSyncToken()
        if (token.isNullOrBlank()) {
            return SyncExecutionResult(ok = false, message = "未配置具有 sync 权限的设备同步令牌")
        }

        val startEpoch = state.bindingEpoch
        val authHeader = "Bearer $token"
        val api = syncApiFactory(boundUrl)
        val (deviceId, deviceName) = runtime.ensureDeviceIdentity()

        // 若是旧版本升级上来的令牌、尚未记录 boundWorkspaceId，先严格核验一次 /api/agent/v1/sync/status
        var workspaceId = state.boundWorkspaceId.trim()
        if (workspaceId.isEmpty()) {
            val statusRes = try {
                api.getSyncStatus(bearerAuth = authHeader, workspaceId = null)
            } catch (e: Exception) {
                val msg = e.message ?: "校验工作空间状态时发生网络异常"
                runtime.updateSyncProgress(lastPulledSeq = state.lastPulledSeq, status = "error", message = msg)
                return SyncExecutionResult(ok = false, message = msg)
            }
            if (isBindingStale(startEpoch, boundUrl, expectedWs = null)) {
                return SyncExecutionResult(ok = false, message = "同步期间工作空间已切换，已安全丢弃旧连接响应")
            }
            val err = if (!statusRes.isSuccessful) ApiClientFactory.parseErrorBody(statusRes.errorBody()?.string()) else null
            val validated = SyncProtocolPolicy.validateSyncStatusResponse(
                httpCode = statusRes.code(),
                body = statusRes.body(),
                headerWorkspaceId = statusRes.headers()[SyncProtocolPolicy.WORKSPACE_HEADER],
                expectedWorkspaceId = null,
                requireCanPush = true,
                errorMessage = err?.message ?: err?.error,
            ).getOrElse { ex ->
                val msg = ex.message ?: "工作空间绑定校验失败"
                return handleTerminalSyncError(ex, msg, state.lastPulledSeq)
            }
            workspaceId = validated.workspaceId
            runtime.bindWorkspaceOnExistingToken(
                serverUrl = boundUrl,
                workspaceId = workspaceId,
                accountId = state.accountId,
                rawToken = token,
                tokenId = state.boundTokenId,
                tokenName = state.boundTokenName.ifBlank { deviceName },
            )
            state = runtime.getStateSnapshot()
        }

        var committedCursor = state.lastPulledSeq
        var totalPulled = 0
        var totalPushed = 0
        var totalConflicts = 0
        var totalRejected = 0
        var totalDepWaits = 0
        var totalUnconfirmed = 0
        var hasMorePullPending = false
        var protocolWarning: String? = null

        return try {
            // ==================== 阶段 1：Pull 远端增量（最高 50 页 × 200 条） ====================
            var pages = 0
            while (pages < SyncProtocolPolicy.MAX_PULL_PAGES_PER_RUN) {
                pages += 1
                val pullRes = api.pullSyncChanges(
                    bearerAuth = authHeader,
                    cursor = committedCursor,
                    limit = SyncProtocolPolicy.MAX_PULL_PAGE_SIZE,
                    workspaceId = workspaceId,
                )
                val pullErr = if (!pullRes.isSuccessful) ApiClientFactory.parseErrorBody(pullRes.errorBody()?.string()) else null
                SyncProtocolPolicy.validateBoundSyncHttpResponse(
                    httpCode = pullRes.code(),
                    headerWorkspaceId = pullRes.headers()[SyncProtocolPolicy.WORKSPACE_HEADER],
                    expectedWorkspaceId = workspaceId,
                    errorMessage = pullErr?.message ?: pullErr?.error,
                ).getOrElse { ex ->
                    return handleTerminalSyncError(ex, ex.message ?: "拉取失败", committedCursor, totalPulled, totalPushed, totalConflicts)
                }

                if (isBindingStale(startEpoch, boundUrl, workspaceId)) {
                    return SyncExecutionResult(
                        ok = false,
                        pulled = totalPulled,
                        message = "同步期间工作空间已切换，已中止旧响应落库",
                    )
                }

                val validatedPage = SyncProtocolPolicy.validatePullPage(pullRes.body(), committedCursor)
                    .getOrElse { ex ->
                        val msg = ex.message ?: "拉取分页校验未通过"
                        runtime.updateSyncProgress(lastPulledSeq = committedCursor, status = "error", message = msg)
                        return SyncExecutionResult(
                            ok = false,
                            pulled = totalPulled,
                            conflicts = totalConflicts,
                            needsServerUpgrade = true,
                            message = msg,
                        )
                    }

                // 整页在单个事务内原子应用；任一步失败整体回滚，绝不推进游标
                var pageApplied = 0
                var pageConflicts = 0
                store.withTransaction {
                    val orderedChanges = validatedPage.changes
                        .filter { it.entityType in allowedEntities }
                        .sortedWith(
                            compareBy<SyncChangeItemDto> { if (it.op == "upsert") 0 else 1 }
                                .thenBy {
                                    if (it.op == "upsert") {
                                        SyncProtocolPolicy.UPSERT_ORDER[it.entityType] ?: 99
                                    } else {
                                        99 - (SyncProtocolPolicy.UPSERT_ORDER[it.entityType] ?: 0)
                                    }
                                }
                                .thenBy { it.seq }
                        )

                    for (item in orderedChanges) {
                        val outcome = applyRemoteChangeLocked(item)
                        if (outcome.applied) pageApplied += 1
                        if (outcome.conflictRecorded) pageConflicts += 1
                    }

                    // 尝试重放此前缺父暂存的远端记录
                    val replayOutcome = replayPendingRemoteLocked()
                    pageApplied += replayOutcome.first
                    pageConflicts += replayOutcome.second
                }

                totalPulled += pageApplied
                totalConflicts += pageConflicts
                committedCursor = validatedPage.nextCursor
                // 每提交一页立即落盘游标，实现断网断点续传
                runtime.updateSyncProgress(
                    lastPulledSeq = committedCursor,
                    status = "syncing",
                    message = "已拉取 $totalPulled 条（游标 #$committedCursor）",
                )

                if (!validatedPage.hasMore || validatedPage.changes.isEmpty()) {
                    break
                }
                if (pages >= SyncProtocolPolicy.MAX_PULL_PAGES_PER_RUN) {
                    hasMorePullPending = true
                }
            }

            if (hasMorePullPending) {
                val pendingRemote = store.getAllPendingRemote().size
                val msg = "云端增量较多，已安全拉取前 ${SyncProtocolPolicy.MAX_PULL_PAGES_PER_RUN} 页（$totalPulled 条，游标 #$committedCursor），暂缓本次推送，请再次同步继续拉取。"
                runtime.updateSyncProgress(lastPulledSeq = committedCursor, status = "ok", message = msg)
                return SyncExecutionResult(
                    ok = true,
                    pulled = totalPulled,
                    conflicts = totalConflicts,
                    pendingRemoteCount = pendingRemote,
                    hasMorePullPending = true,
                    message = msg,
                )
            }

            // ==================== 阶段 2：Push 本地待同步队列（多批、依赖拓扑排序、逐条核对） ====================
            val attemptedKeysInRun = HashSet<String>()
            var pushBatches = 0
            while (pushBatches < 25) {
                pushBatches += 1
                val actionable = store.getActionableOutbox(SyncProtocolPolicy.MAX_PUSH_BATCH_SIZE)
                    .filter { it.entityType in allowedEntities }
                    .filter { SyncProtocolPolicy.entityKey(it.entityType, it.entityId) !in attemptedKeysInRun }

                if (actionable.isEmpty()) break

                val orderedBatch = actionable.sortedWith(
                    compareBy<SyncOutboxEntity> { if (it.op == "upsert") 0 else 1 }
                        .thenBy {
                            if (it.op == "upsert") {
                                SyncProtocolPolicy.UPSERT_ORDER[it.entityType] ?: 99
                            } else {
                                99 - (SyncProtocolPolicy.UPSERT_ORDER[it.entityType] ?: 0)
                            }
                        }
                        .thenBy { it.seq }
                )

                val pushItems = mutableListOf<SyncPushChangeDto>()
                val sentSnapshots = mutableListOf<SentPushSnapshot>()
                for (entry in orderedBatch) {
                    val key = SyncProtocolPolicy.entityKey(entry.entityType, entry.entityId)
                    attemptedKeysInRun.add(key)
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
                        sentSnapshots.add(
                            SentPushSnapshot(
                                seq = entry.seq,
                                entityType = entry.entityType,
                                entityId = entry.entityId,
                                op = entry.op,
                                revision = entry.revision,
                                baseRevision = entry.baseRevision,
                                updatedAt = entry.updatedAt,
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
                            sentSnapshots.add(
                                SentPushSnapshot(
                                    seq = entry.seq,
                                    entityType = entry.entityType,
                                    entityId = entry.entityId,
                                    op = entry.op,
                                    revision = entry.revision,
                                    baseRevision = entry.baseRevision,
                                    updatedAt = entry.updatedAt,
                                )
                            )
                        } else {
                            // 本地实体已不存在且没有删除记录，按发送快照精确清理过期排队项
                            store.removeOutboxIfSnapshotMatches(
                                entityType = entry.entityType,
                                entityId = entry.entityId,
                                expectedSeq = entry.seq,
                                expectedOp = entry.op,
                                expectedRevision = entry.revision,
                            )
                        }
                    }
                }

                if (pushItems.isEmpty()) continue

                val pushRes = api.pushSyncChanges(
                    bearerAuth = authHeader,
                    body = SyncPushRequest(
                        deviceId = deviceId,
                        deviceName = deviceName,
                        changes = pushItems,
                    ),
                    workspaceId = workspaceId,
                )
                val pushErr = if (!pushRes.isSuccessful) ApiClientFactory.parseErrorBody(pushRes.errorBody()?.string()) else null
                SyncProtocolPolicy.validateBoundSyncHttpResponse(
                    httpCode = pushRes.code(),
                    headerWorkspaceId = pushRes.headers()[SyncProtocolPolicy.WORKSPACE_HEADER],
                    expectedWorkspaceId = workspaceId,
                    errorMessage = pushErr?.message ?: pushErr?.error,
                ).getOrElse { ex ->
                    return handleTerminalSyncError(ex, ex.message ?: "推送失败", committedCursor, totalPulled, totalPushed, totalConflicts)
                }

                if (isBindingStale(startEpoch, boundUrl, workspaceId)) {
                    return SyncExecutionResult(
                        ok = false,
                        pulled = totalPulled,
                        pushed = totalPushed,
                        conflicts = totalConflicts,
                        message = "同步期间工作空间已切换，已安全丢弃旧工作空间推送回执",
                    )
                }

                val reconciliation = SyncProtocolPolicy.reconcilePushResponse(sentSnapshots, pushRes.body())
                if (reconciliation.protocolWarning != null) {
                    protocolWarning = reconciliation.protocolWarning
                }
                val attemptNow = System.currentTimeMillis()

                store.withTransaction {
                    // 1. 逐条确认项：仅当本地队列 seq/op/revision 仍与发送快照一致时才清除，彻底保护在途再编辑！
                    for (item in reconciliation.confirmed) {
                        val snap = item.snapshot
                        val removed = store.removeOutboxIfSnapshotMatches(
                            entityType = snap.entityType,
                            entityId = snap.entityId,
                            expectedSeq = snap.seq,
                            expectedOp = snap.op,
                            expectedRevision = snap.revision,
                        )
                        if (removed > 0) {
                            if (snap.op == "upsert") {
                                markLocalSyncedLocked(snap.entityType, snap.entityId, snap.revision)
                            }
                            totalPushed += 1
                        }
                    }

                    // 2. 冲突项：保全本地原文、云端快照与关联信息；仅当在途未再编辑时应用云端版并清理旧 outbox
                    for (item in reconciliation.conflicts) {
                        val snap = item.snapshot
                        handlePushConflictLocked(snap, item.conflict)
                        totalConflicts += 1
                    }

                    // 3. 缺父依赖项：保留原文与队列，标记状态与原因，绝不清除且不阻塞其他合法记录
                    for (item in reconciliation.dependencyWaits) {
                        val snap = item.snapshot
                        store.markOutboxOutcomeIfSnapshotMatches(
                            entityType = snap.entityType,
                            entityId = snap.entityId,
                            expectedSeq = snap.seq,
                            expectedOp = snap.op,
                            expectedRevision = snap.revision,
                            status = "dependency_wait",
                            failureCode = "skipped_dependency",
                            failureMessage = item.reason,
                            attemptedAt = attemptNow,
                        )
                        totalDepWaits += 1
                    }

                    // 4. 服务端显式拒绝项：保留原文与错误码，不再阻塞后续合法批次
                    for (item in reconciliation.rejections) {
                        val snap = item.snapshot
                        store.markOutboxOutcomeIfSnapshotMatches(
                            entityType = snap.entityType,
                            entityId = snap.entityId,
                            expectedSeq = snap.seq,
                            expectedOp = snap.op,
                            expectedRevision = snap.revision,
                            status = "rejected",
                            failureCode = item.code,
                            failureMessage = item.message,
                            attemptedAt = attemptNow,
                        )
                        totalRejected += 1
                    }

                    // 5. 未确认/缺项/重复/未知状态/旧服务无 itemResults[]：绝不清队，保留待重试
                    for (item in reconciliation.unconfirmed) {
                        val snap = item.snapshot
                        store.markOutboxOutcomeIfSnapshotMatches(
                            entityType = snap.entityType,
                            entityId = snap.entityId,
                            expectedSeq = snap.seq,
                            expectedOp = snap.op,
                            expectedRevision = snap.revision,
                            status = "retryable",
                            failureCode = if (reconciliation.legacyServerMissingItemResults) {
                                "legacy_server_no_receipts"
                            } else {
                                "unconfirmed_receipt"
                            },
                            failureMessage = item.reason,
                            attemptedAt = attemptNow,
                        )
                        totalUnconfirmed += 1
                    }
                }

                if (reconciliation.legacyServerMissingItemResults) {
                    val msg = reconciliation.protocolWarning ?: "检测到旧版服务端缺少逐条同步回执（itemResults[]），已保留全部待上传数据，请升级服务端至 0.1.6+。"
                    runtime.updateSyncProgress(lastPulledSeq = committedCursor, status = "error", message = msg)
                    return SyncExecutionResult(
                        ok = false,
                        pulled = totalPulled,
                        pushed = totalPushed,
                        conflicts = totalConflicts,
                        rejected = totalRejected,
                        dependencyWaits = totalDepWaits,
                        unconfirmed = totalUnconfirmed,
                        needsServerUpgrade = true,
                        message = msg,
                    )
                }
            }

            val pendingRemoteCount = store.getAllPendingRemote().size
            val allClean = totalUnconfirmed == 0 && protocolWarning == null
            val summaryMsg = buildString {
                append(if (allClean) "同步完成" else "同步部分完成（已保留未确认项）")
                append("：拉取 $totalPulled 条，确认推送 $totalPushed 条")
                if (totalConflicts > 0) append("，保全冲突 $totalConflicts 条")
                if (totalDepWaits > 0) append("，待依赖 $totalDepWaits 条")
                if (totalRejected > 0) append("，被拒绝保留 $totalRejected 条")
                if (totalUnconfirmed > 0) append("，未确认保留 $totalUnconfirmed 条")
                if (pendingRemoteCount > 0) append("，远端待父补写 $pendingRemoteCount 条")
            }
            runtime.clearSyncPausedReason()
            runtime.updateSyncProgress(
                lastPulledSeq = committedCursor,
                status = if (allClean && totalRejected == 0 && totalDepWaits == 0) "ok" else "partial",
                message = summaryMsg,
            )
            SyncExecutionResult(
                ok = allClean,
                pulled = totalPulled,
                pushed = totalPushed,
                conflicts = totalConflicts,
                rejected = totalRejected,
                dependencyWaits = totalDepWaits,
                unconfirmed = totalUnconfirmed,
                pendingRemoteCount = pendingRemoteCount,
                message = summaryMsg,
            )
        } catch (e: Exception) {
            val msg = e.message ?: "同步发生网络异常，本地数据与已提交游标已完整保留"
            runtime.updateSyncProgress(lastPulledSeq = committedCursor, status = "error", message = msg)
            SyncExecutionResult(
                ok = false,
                pulled = totalPulled,
                pushed = totalPushed,
                conflicts = totalConflicts,
                rejected = totalRejected,
                dependencyWaits = totalDepWaits,
                unconfirmed = totalUnconfirmed,
                message = msg,
            )
        }
    }

    private suspend fun isBindingStale(startEpoch: Long, boundUrl: String, expectedWs: String?): Boolean {
        val current = runtime.getStateSnapshot()
        if (current.bindingEpoch != startEpoch) return true
        val currentUrl = current.boundServerUrl.ifBlank { current.serverUrl }
        if (currentUrl != boundUrl) return true
        if (expectedWs != null && current.boundWorkspaceId.isNotBlank() && current.boundWorkspaceId != expectedWs) {
            return true
        }
        return false
    }

    private suspend fun handleTerminalSyncError(
        ex: Throwable,
        message: String,
        committedCursor: Long,
        pulled: Int = 0,
        pushed: Int = 0,
        conflicts: Int = 0,
    ): SyncExecutionResult {
        return when (ex) {
            is SyncAuthPausedException, is SyncWorkspaceMismatchException -> {
                runtime.pauseSyncWithReason(message, lastPulledSeq = committedCursor)
                SyncExecutionResult(
                    ok = false,
                    pulled = pulled,
                    pushed = pushed,
                    conflicts = conflicts,
                    paused = true,
                    message = message,
                )
            }
            is SyncProtocolUpgradeException -> {
                runtime.updateSyncProgress(lastPulledSeq = committedCursor, status = "error", message = message)
                SyncExecutionResult(
                    ok = false,
                    pulled = pulled,
                    pushed = pushed,
                    conflicts = conflicts,
                    needsServerUpgrade = true,
                    message = message,
                )
            }
            else -> {
                runtime.updateSyncProgress(lastPulledSeq = committedCursor, status = "error", message = message)
                SyncExecutionResult(
                    ok = false,
                    pulled = pulled,
                    pushed = pushed,
                    conflicts = conflicts,
                    message = message,
                )
            }
        }
    }

    private data class RemoteApplyOutcome(
        val applied: Boolean,
        val conflictRecorded: Boolean = false,
        val deferredPendingParent: Boolean = false,
    )

    private suspend fun applyRemoteChangeLocked(item: SyncChangeItemDto): RemoteApplyOutcome {
        val key = SyncProtocolPolicy.entityKey(item.entityType, item.entityId)
        if (item.op == "delete") {
            store.deletePendingRemote(key)
            store.deleteRemoteExtra(key)
            val conflictRecorded = preserveConflictBeforeRemoteDeleteLocked(item.entityType, item.entityId, item.revision)
            deleteLocalEntityLocked(item.entityType, item.entityId)
            store.removeOutbox(item.entityType, item.entityId)
            return RemoteApplyOutcome(applied = true, conflictRecorded = conflictRecorded)
        }

        val data = item.data ?: return RemoteApplyOutcome(applied = false)
        val missingParentReason = checkMissingRequiredParentLocked(item.entityType, data)
        if (missingParentReason != null) {
            store.upsertPendingRemote(
                SyncPendingRemoteEntity(
                    entityKey = key,
                    entityType = item.entityType,
                    entityId = item.entityId,
                    seq = item.seq,
                    op = item.op,
                    dataJson = data.toString(),
                    reason = missingParentReason,
                    createdAt = System.currentTimeMillis(),
                )
            )
            return RemoteApplyOutcome(applied = false, deferredPendingParent = true)
        }

        store.deletePendingRemote(key)
        return upsertFromRemoteJsonLocked(item.entityType, item.entityId, data)
    }

    private suspend fun replayPendingRemoteLocked(): Pair<Int, Int> {
        var appliedCount = 0
        var conflictCount = 0
        repeat(5) {
            val pending = store.getAllPendingRemote()
                .sortedWith(
                    compareBy<SyncPendingRemoteEntity> { SyncProtocolPolicy.UPSERT_ORDER[it.entityType] ?: 99 }
                        .thenBy { it.seq }
                )
            if (pending.isEmpty()) return appliedCount to conflictCount
            var progressed = false
            for (row in pending) {
                val parsed = runCatching {
                    ApiClientFactory.json.parseToJsonElement(row.dataJson).jsonObject
                }.getOrNull() ?: continue
                if (checkMissingRequiredParentLocked(row.entityType, parsed) != null) continue
                val res = upsertFromRemoteJsonLocked(row.entityType, row.entityId, parsed)
                if (res.applied) {
                    store.deletePendingRemote(row.entityKey)
                    appliedCount += 1
                    if (res.conflictRecorded) conflictCount += 1
                    progressed = true
                }
            }
            if (!progressed) return appliedCount to conflictCount
        }
        return appliedCount to conflictCount
    }

    private suspend fun checkMissingRequiredParentLocked(entityType: String, data: JsonObject): String? {
        return when (entityType) {
            "topic_member" -> {
                val topicId = data.str("topic_id")
                val captureId = data.str("capture_id")
                when {
                    topicId.isNullOrBlank() || store.getTopic(topicId) == null -> "缺少父主题（$topicId）"
                    captureId.isNullOrBlank() || store.getCapture(captureId) == null -> "缺少关联念头（$captureId）"
                    else -> null
                }
            }
            "attempt" -> {
                val captureId = data.str("capture_id")
                val topicId = data.str("topic_id")
                when {
                    !captureId.isNullOrBlank() && store.getCapture(captureId) == null -> "缺少父念头（$captureId）"
                    !topicId.isNullOrBlank() && store.getTopic(topicId) == null -> "缺少关联主题（$topicId）"
                    else -> null
                }
            }
            "schedule" -> {
                val attemptId = data.str("attempt_id")
                val topicId = data.str("topic_id")
                when {
                    !attemptId.isNullOrBlank() && store.getAttempt(attemptId) == null -> "缺少关联实践（$attemptId）"
                    !topicId.isNullOrBlank() && store.getTopic(topicId) == null -> "缺少关联主题（$topicId）"
                    else -> null
                }
            }
            else -> null
        }
    }

    private suspend fun preserveConflictBeforeRemoteDeleteLocked(
        entityType: String,
        entityId: String,
        remoteRev: Int,
    ): Boolean {
        val outbox = store.getOutboxEntry(entityType, entityId)
        val localInfo = inspectLocalEntityForConflictLocked(entityType, entityId) ?: return false
        val hasLocalUnsynced = localInfo.syncPending || (outbox != null && outbox.op == "upsert")
        if (!hasLocalUnsynced) return false

        preserveConflictLocked(
            entityType = entityType,
            entityId = entityId,
            conflictKind = "pull-remote-delete",
            localTitle = localInfo.title,
            localSnapshot = localInfo.snapshotText,
            remoteSnapshot = "（云端已删除该记录）",
            relatedInfo = localInfo.relatedInfo,
            localRev = localInfo.revision,
            remoteRev = remoteRev,
            reason = "云端已删除该记录，但本机仍有未同步修改，已完整保全本地原文副本。",
        )
        return true
    }

    private suspend fun upsertFromRemoteJsonLocked(
        entityType: String,
        entityId: String,
        data: JsonObject,
        skipConflictCheck: Boolean = false,
    ): RemoteApplyOutcome {
        val now = System.currentTimeMillis()
        val key = SyncProtocolPolicy.entityKey(entityType, entityId)
        val outbox = store.getOutboxEntry(entityType, entityId)
        var conflictRecorded = false

        val applied = when (entityType) {
            "capture" -> {
                val rawText = data.str("raw_text") ?: return RemoteApplyOutcome(false)
                val rev = data.int("revision") ?: 1
                val kind = data.str("kind") ?: "thought"
                val archivedAt = data.long("archived_at")
                val existing = store.getCapture(entityId)
                if (!skipConflictCheck && existing != null && (existing.syncPending || outbox != null)) {
                    val differs = existing.rawText != rawText || existing.archivedAt != archivedAt || existing.kind != kind
                    if (differs) {
                        preserveConflictLocked(
                            entityType = "capture",
                            entityId = entityId,
                            conflictKind = "pull-conflict",
                            localTitle = existing.rawText.take(40),
                            localSnapshot = existing.rawText,
                            remoteSnapshot = rawText,
                            relatedInfo = "类型：${existing.kind}；归档：${if (existing.archivedAt != null) "已归档" else "活跃"}",
                            localRev = existing.revision,
                            remoteRev = rev,
                            reason = "拉取云端更新时检测到本机有未同步修改，已采用云端版并完整保全本机副本。",
                        )
                        conflictRecorded = true
                    }
                }
                store.upsertCapture(
                    CaptureEntity(
                        id = entityId,
                        rawText = rawText,
                        revision = rev,
                        createdAt = data.long("created_at") ?: now,
                        updatedAt = data.long("updated_at") ?: now,
                        archivedAt = archivedAt,
                        kind = kind,
                        baseRevision = rev,
                        syncPending = false,
                    )
                )
                true
            }
            "topic" -> {
                val title = data.str("title") ?: return RemoteApplyOutcome(false)
                val rev = data.int("revision") ?: 1
                val desc = data.str("description")
                val exploring = data.str("exploring_question")
                val continueNote = data.str("continue_note")
                val archivedAt = data.long("archived_at")
                val existing = store.getTopic(entityId)
                if (!skipConflictCheck && existing != null && (existing.syncPending || outbox != null)) {
                    val differs = existing.title != title || existing.description != desc ||
                        existing.exploringQuestion != exploring || existing.continueNote != continueNote ||
                        existing.archivedAt != archivedAt
                    if (differs) {
                        preserveConflictLocked(
                            entityType = "topic",
                            entityId = entityId,
                            conflictKind = "pull-conflict",
                            localTitle = existing.title.take(40),
                            localSnapshot = formatTopicSnapshot(existing.title, existing.description, existing.exploringQuestion, existing.continueNote),
                            remoteSnapshot = formatTopicSnapshot(title, desc, exploring, continueNote),
                            relatedInfo = "主题分类：${existing.category ?: "未分类"}",
                            localRev = existing.revision,
                            remoteRev = rev,
                            reason = "拉取云端主题更新时检测到本机有未同步修改，已采用云端版并保全本机内容。",
                        )
                        conflictRecorded = true
                    }
                }
                store.upsertTopic(
                    TopicEntity(
                        id = entityId,
                        title = title,
                        description = desc,
                        category = data.str("category"),
                        exploringQuestion = exploring,
                        continueNote = continueNote,
                        revision = rev,
                        archivedAt = archivedAt,
                        createdAt = data.long("created_at") ?: now,
                        updatedAt = data.long("updated_at") ?: now,
                        baseRevision = rev,
                        syncPending = false,
                    )
                )
                true
            }
            "topic_member" -> {
                val topicId = data.str("topic_id") ?: return RemoteApplyOutcome(false)
                val captureId = data.str("capture_id") ?: return RemoteApplyOutcome(false)
                val memberKind = data.str("member_kind") ?: "thought"
                val existing = store.getTopicMember(entityId)
                if (!skipConflictCheck && existing != null && (existing.syncPending || outbox != null)) {
                    val differs = existing.topicId != topicId || existing.captureId != captureId || existing.memberKind != memberKind
                    if (differs) {
                        preserveConflictLocked(
                            entityType = "topic_member",
                            entityId = entityId,
                            conflictKind = "pull-conflict",
                            localTitle = "主题关联 ${existing.topicId}",
                            localSnapshot = "主题 ${existing.topicId} <-> 念头 ${existing.captureId} (${existing.memberKind})",
                            remoteSnapshot = "主题 $topicId <-> 念头 $captureId ($memberKind)",
                            relatedInfo = "成员关系 ID：$entityId",
                            localRev = 1,
                            remoteRev = 1,
                            reason = "拉取云端主题关联时与本机未同步关联不一致，已保留对比记录。",
                        )
                        conflictRecorded = true
                    }
                }
                store.upsertTopicMember(
                    TopicMemberEntity(
                        id = entityId,
                        topicId = topicId,
                        captureId = captureId,
                        memberKind = memberKind,
                        createdAt = data.long("created_at") ?: now,
                        syncPending = false,
                    )
                )
                true
            }
            "attempt" -> {
                val step = data.str("step") ?: return RemoteApplyOutcome(false)
                val rev = data.int("revision") ?: 1
                val state = data.str("state") ?: "todo"
                val resultText = data.str("result_text")
                val outcome = data.str("outcome")
                val existing = store.getAttempt(entityId)
                if (!skipConflictCheck && existing != null && (existing.syncPending || outbox != null)) {
                    val differs = existing.step != step || existing.state != state ||
                        existing.resultText != resultText || existing.outcome != outcome
                    if (differs) {
                        preserveConflictLocked(
                            entityType = "attempt",
                            entityId = entityId,
                            conflictKind = "pull-conflict",
                            localTitle = existing.step.take(40),
                            localSnapshot = formatAttemptSnapshot(existing.step, existing.state, existing.resultText, existing.outcome),
                            remoteSnapshot = formatAttemptSnapshot(step, state, resultText, outcome),
                            relatedInfo = "关联念头：${existing.captureId ?: "无"}；主题：${existing.topicId ?: "无"}",
                            localRev = existing.revision,
                            remoteRev = rev,
                            reason = "拉取云端行动更新时检测到本机有未同步修改，已采用云端版并完整保全本机内容。",
                        )
                        conflictRecorded = true
                    }
                }
                store.upsertAttempt(
                    AttemptEntity(
                        id = entityId,
                        captureId = data.str("capture_id"),
                        step = step,
                        state = state,
                        resultText = resultText,
                        outcome = outcome,
                        sourceUrl = data.str("source_url"),
                        observedAt = data.long("observed_at"),
                        revision = rev,
                        createdAt = data.long("created_at") ?: now,
                        updatedAt = data.long("updated_at") ?: now,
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
                val startsAt = data.long("starts_at") ?: return RemoteApplyOutcome(false)
                val endsAt = data.long("ends_at") ?: return RemoteApplyOutcome(false)
                val rev = data.int("revision") ?: 1
                val attemptId = data.str("attempt_id")
                val fallbackTitle = if (attemptId != null) store.getAttempt(attemptId)?.step else null
                val title = data.str("title") ?: fallbackTitle ?: data.str("note") ?: "已安排日程"
                val status = data.str("status") ?: "active"
                val note = data.str("note")
                val location = data.str("location")
                val existing = store.getSchedule(entityId)
                if (!skipConflictCheck && existing != null && (existing.syncPending || outbox != null)) {
                    val differs = existing.title != title || existing.startsAt != startsAt ||
                        existing.endsAt != endsAt || existing.status != status ||
                        existing.note != note || existing.location != location
                    if (differs) {
                        preserveConflictLocked(
                            entityType = "schedule",
                            entityId = entityId,
                            conflictKind = "pull-conflict",
                            localTitle = existing.title.take(40),
                            localSnapshot = formatScheduleSnapshot(existing.title, existing.startsAt, existing.endsAt, existing.status, existing.location, existing.note),
                            remoteSnapshot = formatScheduleSnapshot(title, startsAt, endsAt, status, location, note),
                            relatedInfo = "关联实践：${existing.attemptId ?: "独立日程"}；分类：${existing.category}",
                            localRev = existing.revision,
                            remoteRev = rev,
                            reason = "拉取云端日程更新时检测到本机有未同步修改，已采用云端版并保全本机修改副本。",
                        )
                        conflictRecorded = true
                    }
                }
                store.upsertSchedule(
                    ScheduleEntity(
                        id = entityId,
                        attemptId = attemptId,
                        title = title,
                        category = data.str("category") ?: if (attemptId != null) "practice" else "personal",
                        allDay = (data.int("all_day") ?: 0) == 1,
                        location = location,
                        source = data.str("source") ?: "manual",
                        topicId = data.str("topic_id"),
                        protectedBlock = (data.int("protected") ?: 0) == 1,
                        recurrenceJson = data.str("recurrence_json"),
                        startsAt = startsAt,
                        endsAt = endsAt,
                        timezone = data.str("timezone") ?: "Asia/Shanghai",
                        note = note,
                        status = status,
                        revision = rev,
                        createdAt = data.long("created_at") ?: now,
                        updatedAt = data.long("updated_at") ?: now,
                        cancelledAt = data.long("cancelled_at"),
                        baseRevision = rev,
                        syncPending = false,
                    )
                )
                true
            }
            else -> false
        }

        if (applied) {
            // 持久化完整云端 JSON，用于后续 Push 时透传 Android 尚未建模的字段，防止用 null 覆盖云端
            store.upsertRemoteExtra(
                SyncRemoteExtraEntity(
                    entityKey = key,
                    rawJson = data.toString(),
                    updatedAt = now,
                )
            )
            if (!skipConflictCheck) {
                store.removeOutbox(entityType, entityId)
            }
        }
        return RemoteApplyOutcome(applied = applied, conflictRecorded = conflictRecorded)
    }

    /**
     * 构建推送行 JSON：若曾从云端拉取过该实体，先加载 `sync_remote_extras` 原 JSON 作为底板，
     * 仅覆写 Android 管理的字段，避免把未建模字段（如 topic.next_attempt_id、schedule.plan_id 等）覆写为 null。
     */
    private suspend fun buildLocalRowJson(entityType: String, entityId: String): JsonObject? {
        val key = SyncProtocolPolicy.entityKey(entityType, entityId)
        val merged = loadRemoteExtraBaseMap(key)

        fun putStr(k: String, v: String?) {
            merged[k] = v?.let { JsonPrimitive(it) } ?: JsonNull
        }

        fun putInt(k: String, v: Int?) {
            merged[k] = v?.let { JsonPrimitive(it) } ?: JsonNull
        }

        fun putLong(k: String, v: Long?) {
            merged[k] = v?.let { JsonPrimitive(it) } ?: JsonNull
        }

        return when (entityType) {
            "capture" -> {
                val c = store.getCapture(entityId) ?: return null
                putStr("id", c.id)
                putStr("raw_text", c.rawText)
                putInt("revision", c.revision)
                putLong("created_at", c.createdAt)
                putLong("updated_at", c.updatedAt)
                putLong("archived_at", c.archivedAt)
                putStr("kind", c.kind)
                JsonObject(merged)
            }
            "topic" -> {
                val t = store.getTopic(entityId) ?: return null
                putStr("id", t.id)
                putStr("title", t.title)
                putStr("exploring_question", t.exploringQuestion)
                putStr("continue_note", t.continueNote)
                putInt("revision", t.revision)
                putLong("archived_at", t.archivedAt)
                putLong("created_at", t.createdAt)
                putLong("updated_at", t.updatedAt)
                putStr("description", t.description)
                putStr("category", t.category)
                JsonObject(merged)
            }
            "topic_member" -> {
                val m = store.getTopicMember(entityId) ?: return null
                putStr("id", m.id)
                putStr("topic_id", m.topicId)
                putStr("capture_id", m.captureId)
                putStr("member_kind", m.memberKind)
                putLong("created_at", m.createdAt)
                JsonObject(merged)
            }
            "attempt" -> {
                val a = store.getAttempt(entityId) ?: return null
                putStr("id", a.id)
                putStr("capture_id", a.captureId)
                putStr("step", a.step)
                putStr("state", a.state)
                putStr("result_text", a.resultText)
                putStr("outcome", a.outcome)
                putStr("source_url", a.sourceUrl)
                putLong("observed_at", a.observedAt)
                putInt("revision", a.revision)
                putLong("created_at", a.createdAt)
                putLong("updated_at", a.updatedAt)
                putStr("origin", a.origin)
                putStr("action_description", a.actionDescription)
                putInt("estimated_minutes", a.estimatedMinutes)
                putStr("topic_id", a.topicId)
                JsonObject(merged)
            }
            "schedule" -> {
                val s = store.getSchedule(entityId) ?: return null
                putStr("id", s.id)
                putStr("attempt_id", s.attemptId)
                putStr("title", s.title)
                putStr("category", s.category)
                putInt("all_day", if (s.allDay) 1 else 0)
                putStr("location", s.location)
                putStr("source", s.source)
                putStr("topic_id", s.topicId)
                putInt("protected", if (s.protectedBlock) 1 else 0)
                putStr("recurrence_json", s.recurrenceJson)
                putLong("starts_at", s.startsAt)
                putLong("ends_at", s.endsAt)
                putStr("timezone", s.timezone)
                putStr("note", s.note)
                putStr("status", s.status)
                putInt("revision", s.revision)
                putLong("created_at", s.createdAt)
                putLong("updated_at", s.updatedAt)
                putLong("cancelled_at", s.cancelledAt)
                JsonObject(merged)
            }
            else -> null
        }
    }

    private suspend fun loadRemoteExtraBaseMap(entityKey: String): MutableMap<String, JsonElement> {
        val raw = store.getRemoteExtra(entityKey)?.rawJson ?: return linkedMapOf()
        val parsed = runCatching { ApiClientFactory.json.parseToJsonElement(raw).jsonObject }.getOrNull()
            ?: return linkedMapOf()
        return parsed.toMutableMap()
    }

    private suspend fun handlePushConflictLocked(
        snap: SentPushSnapshot,
        conflict: SyncPushConflictDto,
    ) {
        val kind = conflict.kind?.takeIf { it.isNotBlank() } ?: "content"
        val localInfo = inspectLocalEntityForConflictLocked(snap.entityType, snap.entityId)
        val remoteText = formatRemoteConflictSnapshot(snap.entityType, kind, conflict.remoteData)
        val reason = conflict.reason.ifBlank {
            when (kind) {
                "remote-deleted" -> "推送时云端已删除该记录，已完整保全本地未上传原文。"
                "remote-missing" -> "推送目标在云端不存在，已完整保全本地未上传原文。"
                "business-key" -> "推送内容与云端业务键冲突，已保留双方差异供核对。"
                else -> "推送时云端已更新至新版本，已采用云端版并完整保全本机冲突副本。"
            }
        }

        preserveConflictLocked(
            entityType = snap.entityType,
            entityId = snap.entityId,
            conflictKind = kind,
            localTitle = localInfo?.title ?: "${snap.entityType}:${snap.entityId}",
            localSnapshot = localInfo?.snapshotText ?: "（本机变更操作：${snap.op}）",
            remoteSnapshot = remoteText,
            relatedInfo = localInfo?.relatedInfo,
            localRev = conflict.localRevision,
            remoteRev = conflict.remoteRevision,
            reason = reason,
        )

        val removed = store.removeOutboxIfSnapshotMatches(
            entityType = snap.entityType,
            entityId = snap.entityId,
            expectedSeq = snap.seq,
            expectedOp = snap.op,
            expectedRevision = snap.revision,
        )

        // 仅当在途没有用户二次新编辑（removed > 0）时，才按冲突类型对齐本地状态
        if (removed > 0) {
            when (kind) {
                "remote-deleted", "remote-missing" -> {
                    deleteLocalEntityLocked(snap.entityType, snap.entityId)
                    store.deleteRemoteExtra(snap.key)
                }
                else -> {
                    if (conflict.remoteData != null) {
                        upsertFromRemoteJsonLocked(
                            entityType = snap.entityType,
                            entityId = snap.entityId,
                            data = conflict.remoteData,
                            skipConflictCheck = true,
                        )
                    }
                }
            }
        }
    }

    private data class LocalEntityConflictInfo(
        val title: String,
        val snapshotText: String,
        val relatedInfo: String?,
        val revision: Int,
        val syncPending: Boolean,
    )

    private suspend fun inspectLocalEntityForConflictLocked(
        entityType: String,
        entityId: String,
    ): LocalEntityConflictInfo? {
        return when (entityType) {
            "capture" -> store.getCapture(entityId)?.let {
                LocalEntityConflictInfo(
                    title = it.rawText.lineSequence().firstOrNull()?.take(40).orEmpty().ifBlank { "念头 $entityId" },
                    snapshotText = it.rawText,
                    relatedInfo = "类型：${it.kind}；修订：v${it.revision}",
                    revision = it.revision,
                    syncPending = it.syncPending,
                )
            }
            "topic" -> store.getTopic(entityId)?.let {
                LocalEntityConflictInfo(
                    title = it.title.take(40),
                    snapshotText = formatTopicSnapshot(it.title, it.description, it.exploringQuestion, it.continueNote),
                    relatedInfo = "分类：${it.category ?: "未分类"}；修订：v${it.revision}",
                    revision = it.revision,
                    syncPending = it.syncPending,
                )
            }
            "topic_member" -> store.getTopicMember(entityId)?.let {
                LocalEntityConflictInfo(
                    title = "主题关联 ${it.topicId}",
                    snapshotText = "主题 ${it.topicId} <-> 念头 ${it.captureId}（${it.memberKind}）",
                    relatedInfo = "关联 ID：$entityId",
                    revision = 1,
                    syncPending = it.syncPending,
                )
            }
            "attempt" -> store.getAttempt(entityId)?.let {
                LocalEntityConflictInfo(
                    title = it.step.take(40),
                    snapshotText = formatAttemptSnapshot(it.step, it.state, it.resultText, it.outcome),
                    relatedInfo = "关联念头：${it.captureId ?: "独立实践"}；主题：${it.topicId ?: "无"}",
                    revision = it.revision,
                    syncPending = it.syncPending,
                )
            }
            "schedule" -> store.getSchedule(entityId)?.let {
                LocalEntityConflictInfo(
                    title = it.title.take(40),
                    snapshotText = formatScheduleSnapshot(it.title, it.startsAt, it.endsAt, it.status, it.location, it.note),
                    relatedInfo = "关联实践：${it.attemptId ?: "独立日程"}；分类：${it.category}",
                    revision = it.revision,
                    syncPending = it.syncPending,
                )
            }
            else -> null
        }
    }

    /**
     * 幂等保全冲突副本与对比快照：同一 `(entityType, entityId, conflictKind, localRev, remoteRev)`
     * 重复触发同步时不会反复生成多条重复 `[同步冲突副本]`。
     */
    private suspend fun preserveConflictLocked(
        entityType: String,
        entityId: String,
        conflictKind: String,
        localTitle: String,
        localSnapshot: String,
        remoteSnapshot: String?,
        relatedInfo: String?,
        localRev: Int,
        remoteRev: Int,
        reason: String,
    ) {
        val deterministicId = "conf-$entityType-$entityId-$conflictKind-l$localRev-r$remoteRev"
        val existingConflict = store.getAllConflicts().firstOrNull { it.id == deterministicId }
        if (existingConflict != null) return

        val now = System.currentTimeMillis()
        val copyId = "cap-conflict-$entityType-${entityId.take(24)}-l$localRev-r$remoteRev"
        val copyText = buildString {
            appendLine("[同步冲突副本 · $entityType · $conflictKind]")
            appendLine("原记录 ID：$entityId")
            if (!relatedInfo.isNullOrBlank()) appendLine("关联信息：$relatedInfo")
            appendLine("冲突说明：$reason")
            appendLine()
            appendLine("【本机未上传原文】")
            appendLine(localSnapshot)
            if (!remoteSnapshot.isNullOrBlank()) {
                appendLine()
                appendLine("【云端内容对照】")
                appendLine(remoteSnapshot)
            }
        }.trim().take(4000)

        store.upsertCapture(
            CaptureEntity(
                id = copyId,
                rawText = copyText,
                revision = 1,
                createdAt = now,
                updatedAt = now,
                kind = "thought",
                baseRevision = null,
                syncPending = false, // 冲突副本仅本地保全供审阅，绝不反向入队制造循环冲突
            )
        )
        store.insertConflict(
            SyncConflictEntity(
                id = deterministicId,
                entityType = entityType,
                entityId = entityId,
                conflictCopyId = copyId,
                localRevision = localRev,
                remoteRevision = remoteRev,
                summary = "$localTitle — $reason",
                resolved = false,
                createdAt = now,
                conflictKind = conflictKind,
                localSnapshot = localSnapshot,
                remoteSnapshot = remoteSnapshot,
                relatedInfo = relatedInfo,
            )
        )
    }

    private suspend fun deleteLocalEntityLocked(entityType: String, entityId: String) {
        when (entityType) {
            "capture" -> store.deleteCapture(entityId)
            "attempt" -> store.deleteAttempt(entityId)
            "schedule" -> store.deleteSchedule(entityId)
            "topic" -> store.deleteTopic(entityId)
            "topic_member" -> store.deleteTopicMember(entityId)
        }
    }

    private suspend fun markLocalSyncedLocked(entityType: String, entityId: String, rev: Int) {
        when (entityType) {
            "capture" -> store.getCapture(entityId)?.let {
                store.upsertCapture(it.copy(baseRevision = rev, syncPending = false))
            }
            "attempt" -> store.getAttempt(entityId)?.let {
                store.upsertAttempt(it.copy(baseRevision = rev, syncPending = false))
            }
            "schedule" -> store.getSchedule(entityId)?.let {
                store.upsertSchedule(it.copy(baseRevision = rev, syncPending = false))
            }
            "topic" -> store.getTopic(entityId)?.let {
                store.upsertTopic(it.copy(baseRevision = rev, syncPending = false))
            }
            "topic_member" -> store.getTopicMember(entityId)?.let {
                store.upsertTopicMember(it.copy(syncPending = false))
            }
        }
    }

    private fun formatTopicSnapshot(
        title: String,
        description: String?,
        exploringQuestion: String?,
        continueNote: String?,
    ): String = buildString {
        append(title)
        if (!description.isNullOrBlank()) append("\n简介：$description")
        if (!exploringQuestion.isNullOrBlank()) append("\n探索问题：$exploringQuestion")
        if (!continueNote.isNullOrBlank()) append("\n续写备注：$continueNote")
    }

    private fun formatAttemptSnapshot(
        step: String,
        state: String,
        resultText: String?,
        outcome: String?,
    ): String = buildString {
        append("[$state] $step")
        if (!outcome.isNullOrBlank()) append("\n结果判断：$outcome")
        if (!resultText.isNullOrBlank()) append("\n实践反馈：$resultText")
    }

    private fun formatScheduleSnapshot(
        title: String,
        startsAt: Long,
        endsAt: Long,
        status: String,
        location: String?,
        note: String?,
    ): String = buildString {
        append("[$status] $title ($startsAt ~ $endsAt)")
        if (!location.isNullOrBlank()) append("\n地点：$location")
        if (!note.isNullOrBlank()) append("\n备注：$note")
    }

    private fun formatRemoteConflictSnapshot(
        entityType: String,
        kind: String,
        remoteData: JsonObject?,
    ): String {
        if (kind == "remote-deleted") return "（云端已删除该记录）"
        if (kind == "remote-missing") return "（云端未找到该记录）"
        if (remoteData == null) return "（云端未返回快照）"
        return when (entityType) {
            "capture" -> remoteData.str("raw_text") ?: remoteData.toString()
            "topic" -> formatTopicSnapshot(
                remoteData.str("title").orEmpty(),
                remoteData.str("description"),
                remoteData.str("exploring_question"),
                remoteData.str("continue_note"),
            )
            "attempt" -> formatAttemptSnapshot(
                remoteData.str("step").orEmpty(),
                remoteData.str("state") ?: "todo",
                remoteData.str("result_text"),
                remoteData.str("outcome"),
            )
            "schedule" -> formatScheduleSnapshot(
                remoteData.str("title") ?: remoteData.str("note") ?: "日程",
                remoteData.long("starts_at") ?: 0L,
                remoteData.long("ends_at") ?: 0L,
                remoteData.str("status") ?: "active",
                remoteData.str("location"),
                remoteData.str("note"),
            )
            else -> remoteData.toString()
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
        if (!settings.syncEnabled || settings.appMode != AppMode.LINKED || settings.syncPausedReason.isNotBlank()) {
            return Result.success()
        }
        val outcome = app.container.syncEngine.runIncrementalSync(requireEnabledFlag = true)
        return when {
            outcome.ok -> Result.success()
            outcome.paused || outcome.needsServerUpgrade || outcome.busy -> Result.success()
            else -> Result.retry()
        }
    }
}
