package com.shinian.app.data.repository

import androidx.room.withTransaction
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.data.local.AttemptEntity
import com.shinian.app.data.local.CaptureEntity
import com.shinian.app.data.local.KnowledgeLinkEntity
import com.shinian.app.data.local.ShinianDatabase
import com.shinian.app.data.local.SyncOutboxEntity
import com.shinian.app.data.local.TopicEntity
import com.shinian.app.data.local.TopicMemberEntity
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.CaptureDto
import com.shinian.app.data.remote.CreateCaptureAttemptRequest
import com.shinian.app.data.remote.CreateCaptureRequest
import com.shinian.app.data.remote.CreateStandalonePracticeRequest
import com.shinian.app.data.remote.CreateTopicRequest
import com.shinian.app.data.remote.ShinianApiService
import com.shinian.app.data.remote.UpdateAttemptRequest
import com.shinian.app.data.remote.UpdateCaptureRequest
import com.shinian.app.widget.ShinianWidgetManager
import kotlinx.coroutines.flow.Flow
import java.util.UUID

class CaptureRepository(
    private val database: ShinianDatabase,
    private val preferences: AppPreferences,
    private val api: ShinianApiService,
) {
    fun observeActiveThoughts(): Flow<List<CaptureEntity>> = database.captureDao().observeActiveThoughts()

    fun observeArchivedThoughts(): Flow<List<CaptureEntity>> = database.captureDao().observeArchivedThoughts()

    fun observeExperiences(): Flow<List<CaptureEntity>> = database.captureDao().observeExperiences()

    fun observeRecentThoughts(limit: Int = 5): Flow<List<CaptureEntity>> = database.captureDao().observeRecentThoughts(limit)

    fun observeCapture(id: String): Flow<CaptureEntity?> = database.captureDao().observeById(id)

    fun observeAttemptsForCapture(captureId: String): Flow<List<AttemptEntity>> =
        database.attemptDao().observeByCaptureId(captureId)

    fun observeAllAttempts(): Flow<List<AttemptEntity>> = database.attemptDao().observeAll()

    fun observeActiveTopics(): Flow<List<TopicEntity>> = database.topicDao().observeActiveTopics()

    fun observeAllTopicMembers(): Flow<List<TopicMemberEntity>> = database.topicDao().observeAllMembers()

    fun observeAllKnowledgeLinks(): Flow<List<KnowledgeLinkEntity>> = database.knowledgeLinkDao().observeAll()

    fun searchCaptures(query: String): Flow<List<CaptureEntity>> = database.captureDao().search(query)

    fun searchAttempts(query: String): Flow<List<AttemptEntity>> = database.attemptDao().search(query)

    /**
     * 显式区分「在线业务直写」与「设备增量同步」：
     * - 仅当处于联动模式、已登录有效主人会话，且未开启独立设备增量同步（syncEnabled=false）时走普通在线业务直写；
     * - 开启设备同步后，全部写操作统一走本地 Room + sync_outbox 原子事务，交由带工作空间绑定与逐条回执的 SyncEngine 交换。
     */
    private suspend fun canUseOnlineBusinessWrite(): Boolean {
        val s = preferences.getSettingsSnapshot()
        return s.appMode == AppMode.LINKED && s.serverUrl.isNotBlank() && s.isLoggedIn && !s.syncEnabled
    }

    private suspend fun canUseSessionRead(): Boolean {
        val s = preferences.getSettingsSnapshot()
        return s.appMode == AppMode.LINKED && s.serverUrl.isNotBlank() && s.isLoggedIn
    }

    /**
     * 从拾念服务端拉取最新念头与实践列表并写入本地 Room（普通会话刷新绝不覆盖本地待同步修改！）。
     */
    suspend fun refreshFromRemote(): Result<Unit> {
        if (!canUseSessionRead()) return Result.success(Unit)
        return runCatching {
            val activeRes = api.listCaptures(archived = null)
            val activeDtos = if (activeRes.isSuccessful) activeRes.body()?.captures.orEmpty() else emptyList()
            val archivedRes = api.listCaptures(archived = "1")
            val archivedDtos = if (archivedRes.isSuccessful) archivedRes.body()?.captures.orEmpty() else emptyList()
            val attemptsRes = api.listAttempts(limit = 80)
            val attemptDtos = if (attemptsRes.isSuccessful) attemptsRes.body()?.items.orEmpty() else emptyList()
            val topicsRes = api.listTopics()
            val topicDtos = if (topicsRes.isSuccessful) topicsRes.body()?.topics.orEmpty() else emptyList()

            database.withTransaction {
                val pendingKeys = database.syncDao().getAllOutboxOnce()
                    .map { "${it.entityType}:${it.entityId}" }
                    .toSet()

                val safeCaptures = (activeDtos + archivedDtos).map { it.toEntity() }.filter { incoming ->
                    val existing = database.captureDao().getById(incoming.id)
                    val isLocalDirty = existing?.syncPending == true || "capture:${incoming.id}" in pendingKeys
                    !isLocalDirty
                }
                if (safeCaptures.isNotEmpty()) database.captureDao().upsertAll(safeCaptures)

                val safeAttempts = attemptDtos.map { dto ->
                    AttemptEntity(
                        id = dto.id,
                        captureId = dto.captureId,
                        step = dto.step,
                        state = dto.state,
                        resultText = dto.resultText,
                        outcome = dto.outcome,
                        sourceUrl = dto.sourceUrl,
                        observedAt = dto.observedAt,
                        revision = dto.revision,
                        createdAt = dto.createdAt,
                        updatedAt = dto.updatedAt,
                        origin = dto.origin,
                        actionDescription = dto.actionDescription,
                        estimatedMinutes = dto.estimatedMinutes,
                        topicId = dto.topicId,
                        baseRevision = dto.revision,
                        syncPending = false,
                    )
                }.filter { incoming ->
                    val existing = database.attemptDao().getById(incoming.id)
                    val isLocalDirty = existing?.syncPending == true || "attempt:${incoming.id}" in pendingKeys
                    !isLocalDirty
                }
                if (safeAttempts.isNotEmpty()) database.attemptDao().upsertAll(safeAttempts)

                val safeTopics = topicDtos.map { dto ->
                    TopicEntity(
                        id = dto.id,
                        title = dto.title ?: dto.name ?: "未命名主题",
                        description = dto.description,
                        category = dto.category,
                        exploringQuestion = dto.exploringQuestion,
                        continueNote = dto.continueNote,
                        revision = dto.revision,
                        archivedAt = dto.archivedAt,
                        createdAt = dto.createdAt,
                        updatedAt = dto.updatedAt,
                        baseRevision = dto.revision,
                        syncPending = false,
                    )
                }.filter { incoming ->
                    val existing = database.topicDao().getById(incoming.id)
                    val isLocalDirty = existing?.syncPending == true || "topic:${incoming.id}" in pendingKeys
                    !isLocalDirty
                }
                if (safeTopics.isNotEmpty()) database.topicDao().upsertTopics(safeTopics)
            }
        }
    }

    /**
     * 新建念头（支持附带主题关联；本地写入与待同步队列严格处于同一 Room 事务）。
     */
    suspend fun createCapture(rawText: String, topicId: String? = null): Result<CaptureEntity> {
        val text = rawText.trim()
        if (text.isEmpty()) return Result.failure(IllegalArgumentException("念头内容不能为空"))
        if (text.length > 4000) return Result.failure(IllegalArgumentException("念头正文不能超过 4000 字"))

        val now = System.currentTimeMillis()
        if (canUseOnlineBusinessWrite()) {
            val remote = runCatching { api.createCapture(CreateCaptureRequest(text)) }.getOrNull()
            if (remote != null && remote.isSuccessful) {
                val dto = remote.body()?.capture
                if (dto != null) {
                    val entity = dto.toEntity()
                    database.withTransaction {
                        database.captureDao().upsert(entity)
                        if (!topicId.isNullOrBlank()) {
                            linkCaptureToTopicLocal(topicId, entity.id, now)
                        }
                    }
                    ShinianWidgetManager.refreshAll()
                    return Result.success(entity)
                }
            }
        }

        val id = "cap-$now-${UUID.randomUUID().toString().replace("-", "").take(6)}"
        val local = CaptureEntity(
            id = id,
            rawText = text,
            revision = 1,
            createdAt = now,
            updatedAt = now,
            kind = "thought",
            baseRevision = null,
            syncPending = true,
        )
        database.withTransaction {
            database.captureDao().upsert(local)
            enqueueOutbox("capture", local.id, "upsert", null, 1, now, payloadSnapshot = text.take(200))
            if (!topicId.isNullOrBlank()) {
                linkCaptureToTopicLocal(topicId, local.id, now)
            }
        }
        ShinianWidgetManager.refreshAll()
        return Result.success(local)
    }

    suspend fun updateCapture(id: String, newRawText: String): Result<CaptureEntity> {
        val text = newRawText.trim()
        if (text.isEmpty()) return Result.failure(IllegalArgumentException("念头内容不能为空"))
        if (text.length > 4000) return Result.failure(IllegalArgumentException("念头正文不能超过 4000 字"))

        val current = database.captureDao().getById(id)
            ?: return Result.failure(IllegalStateException("念头不存在"))
        val now = System.currentTimeMillis()

        if (canUseOnlineBusinessWrite()) {
            val res = runCatching {
                api.updateCapture(id, UpdateCaptureRequest(rawText = text, revision = current.revision))
            }.getOrNull()
            if (res != null) {
                if (res.isSuccessful) {
                    val dto = res.body()?.capture
                    if (dto != null) {
                        val updated = dto.toEntity()
                        database.withTransaction {
                            database.captureDao().upsert(updated)
                            database.syncDao().removeOutbox("capture", id)
                        }
                        return Result.success(updated)
                    }
                } else if (res.code() == 409) {
                    val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                    return Result.failure(
                        IllegalStateException(
                            "版本冲突：服务端已更新至修订版 v${err?.currentRevision ?: current.revision + 1}，请先刷新后再保存。"
                        )
                    )
                }
            }
        }

        val updated = current.copy(
            rawText = text,
            revision = current.revision + 1,
            updatedAt = now,
            syncPending = true,
        )
        database.withTransaction {
            database.captureDao().upsert(updated)
            enqueueOutbox("capture", updated.id, "upsert", current.baseRevision, updated.revision, now, payloadSnapshot = text.take(200))
        }
        return Result.success(updated)
    }

    suspend fun setCaptureArchived(id: String, archived: Boolean): Result<CaptureEntity> {
        val current = database.captureDao().getById(id)
            ?: return Result.failure(IllegalStateException("念头不存在"))
        val now = System.currentTimeMillis()

        if (canUseOnlineBusinessWrite()) {
            val res = runCatching {
                if (archived) api.archiveCapture(id) else api.restoreCapture(id)
            }.getOrNull()
            if (res != null && res.isSuccessful) {
                val dto = res.body()?.capture
                if (dto != null) {
                    val updated = dto.toEntity()
                    database.withTransaction {
                        database.captureDao().upsert(updated)
                        database.syncDao().removeOutbox("capture", id)
                    }
                    return Result.success(updated)
                }
            }
        }

        val updated = current.copy(
            archivedAt = if (archived) now else null,
            revision = current.revision + 1,
            updatedAt = now,
            syncPending = true,
        )
        database.withTransaction {
            database.captureDao().upsert(updated)
            enqueueOutbox("capture", updated.id, "upsert", current.baseRevision, updated.revision, now, payloadSnapshot = current.rawText.take(200))
        }
        return Result.success(updated)
    }

    suspend fun deleteCapture(id: String): Result<Unit> {
        val current = database.captureDao().getById(id) ?: return Result.success(Unit)
        val now = System.currentTimeMillis()

        if (canUseOnlineBusinessWrite()) {
            val res = runCatching { api.deleteCapture(id) }.getOrNull()
            if (res != null && (res.isSuccessful || res.code() == 404)) {
                database.withTransaction {
                    database.scheduleDao().deleteByCaptureId(id)
                    database.attemptDao().deleteByCaptureId(id)
                    database.topicDao().deleteMembersByCaptureId(id)
                    database.captureDao().deleteById(id)
                    database.syncDao().removeOutbox("capture", id)
                    database.syncDao().deleteRemoteExtra("capture:$id")
                }
                return Result.success(Unit)
            }
        }

        database.withTransaction {
            val childAttempts = database.attemptDao().getAllOnce().filter { it.captureId == id }
            val childMembers = database.topicDao().getAllMembersOnce().filter { it.captureId == id }
            database.scheduleDao().deleteByCaptureId(id)
            database.attemptDao().deleteByCaptureId(id)
            database.topicDao().deleteMembersByCaptureId(id)
            database.captureDao().deleteById(id)
            childAttempts.forEach { database.syncDao().removeOutbox("attempt", it.id) }
            childMembers.forEach { database.syncDao().removeOutbox("topic_member", it.id) }
            if (current.baseRevision != null) {
                enqueueOutbox(
                    "capture",
                    id,
                    "delete",
                    current.baseRevision,
                    current.revision,
                    now,
                    payloadSnapshot = current.rawText.take(200),
                )
            } else {
                database.syncDao().removeOutbox("capture", id)
            }
        }
        return Result.success(Unit)
    }

    /**
     * 创建行动/实践任务（支持独立任务、绑定念头的行动、以及记录实践结果）。
     */
    suspend fun createAttempt(
        step: String,
        captureId: String? = null,
        state: String = "todo",
        resultText: String? = null,
        outcome: String? = null,
        sourceUrl: String? = null,
        topicId: String? = null,
    ): Result<AttemptEntity> {
        val cleanStep = step.trim()
        if (cleanStep.isEmpty()) return Result.failure(IllegalArgumentException("行动内容不能为空"))
        val cleanResult = resultText?.trim()?.ifBlank { null }
        val cleanUrl = sourceUrl?.trim()?.ifBlank { null }
        val opId = "mob-att-${UUID.randomUUID()}"
        val now = System.currentTimeMillis()

        if (canUseOnlineBusinessWrite()) {
            val res = runCatching {
                if (!captureId.isNullOrBlank()) {
                    api.createCaptureAttempt(
                        captureId = captureId,
                        body = CreateCaptureAttemptRequest(
                            step = cleanStep,
                            state = state,
                            resultText = cleanResult,
                            outcome = outcome,
                            sourceUrl = cleanUrl,
                            operationId = opId,
                        ),
                    )
                } else {
                    api.createStandaloneAttempt(
                        body = CreateStandalonePracticeRequest(
                            step = cleanStep,
                            state = state,
                            resultText = cleanResult,
                            outcome = outcome,
                            topicId = topicId,
                            operationId = opId,
                        ),
                    )
                }
            }.getOrNull()

            if (res != null && res.isSuccessful) {
                val dto = res.body()?.attempt
                if (dto != null) {
                    val entity = AttemptEntity(
                        id = dto.id,
                        captureId = dto.captureId,
                        step = dto.step,
                        state = dto.state,
                        resultText = dto.resultText,
                        outcome = dto.outcome,
                        sourceUrl = dto.sourceUrl,
                        observedAt = dto.observedAt,
                        revision = dto.revision,
                        createdAt = dto.createdAt,
                        updatedAt = dto.updatedAt,
                        origin = dto.origin,
                        actionDescription = dto.actionDescription,
                        estimatedMinutes = dto.estimatedMinutes,
                        topicId = dto.topicId,
                        baseRevision = dto.revision,
                        syncPending = false,
                    )
                    database.attemptDao().upsert(entity)
                    return Result.success(entity)
                }
            }
        }

        val id = "att-$now-${UUID.randomUUID().toString().replace("-", "").take(6)}"
        val local = AttemptEntity(
            id = id,
            captureId = captureId,
            step = cleanStep,
            state = state,
            resultText = cleanResult,
            outcome = outcome,
            sourceUrl = cleanUrl,
            observedAt = if (cleanResult != null) now else null,
            revision = 1,
            createdAt = now,
            updatedAt = now,
            topicId = topicId,
            baseRevision = null,
            syncPending = true,
        )
        database.withTransaction {
            database.attemptDao().upsert(local)
            enqueueOutbox("attempt", local.id, "upsert", null, 1, now, payloadSnapshot = cleanStep.take(200))
        }
        ShinianWidgetManager.refreshAll()
        return Result.success(local)
    }

    suspend fun updateAttempt(
        id: String,
        state: String? = null,
        resultText: String? = null,
        outcome: String? = null,
    ): Result<AttemptEntity> {
        val current = database.attemptDao().getById(id)
            ?: return Result.failure(IllegalStateException("行动记录不存在"))
        val now = System.currentTimeMillis()
        val nextState = state ?: current.state
        val nextResult = resultText ?: current.resultText
        val nextOutcome = outcome ?: current.outcome

        if (canUseOnlineBusinessWrite()) {
            val res = runCatching {
                api.updateAttempt(
                    id = id,
                    body = UpdateAttemptRequest(
                        state = nextState,
                        resultText = nextResult,
                        outcome = nextOutcome,
                        revision = current.revision,
                    ),
                )
            }.getOrNull()
            if (res != null && res.isSuccessful) {
                val dto = res.body()?.attempt
                if (dto != null) {
                    val entity = AttemptEntity(
                        id = dto.id,
                        captureId = dto.captureId,
                        step = dto.step,
                        state = dto.state,
                        resultText = dto.resultText,
                        outcome = dto.outcome,
                        sourceUrl = dto.sourceUrl,
                        observedAt = dto.observedAt,
                        revision = dto.revision,
                        createdAt = dto.createdAt,
                        updatedAt = dto.updatedAt,
                        origin = dto.origin,
                        actionDescription = dto.actionDescription,
                        estimatedMinutes = dto.estimatedMinutes,
                        topicId = dto.topicId,
                        baseRevision = dto.revision,
                        syncPending = false,
                    )
                    database.attemptDao().upsert(entity)
                    return Result.success(entity)
                }
            }
        }

        val updated = current.copy(
            state = nextState,
            resultText = nextResult,
            outcome = nextOutcome,
            observedAt = if (!nextResult.isNullOrBlank()) current.observedAt ?: now else current.observedAt,
            revision = current.revision + 1,
            updatedAt = now,
            syncPending = true,
        )
        database.withTransaction {
            database.attemptDao().upsert(updated)
            enqueueOutbox("attempt", updated.id, "upsert", current.baseRevision, updated.revision, now, payloadSnapshot = updated.step.take(200))
        }
        ShinianWidgetManager.refreshAll()
        return Result.success(updated)
    }

    suspend fun createTopic(title: String, description: String? = null): Result<TopicEntity> {
        val clean = title.trim()
        if (clean.isEmpty()) return Result.failure(IllegalArgumentException("主题名称不能为空"))
        val now = System.currentTimeMillis()
        val opId = "mob-top-${UUID.randomUUID()}"

        if (canUseOnlineBusinessWrite()) {
            val res = runCatching {
                api.createTopic(CreateTopicRequest(clean, description?.trim()?.ifBlank { null }, null, opId))
            }.getOrNull()
            if (res != null && res.isSuccessful) {
                val dto = res.body()?.topic
                if (dto != null) {
                    val entity = TopicEntity(
                        id = dto.id,
                        title = dto.title ?: dto.name ?: clean,
                        description = dto.description,
                        category = dto.category,
                        exploringQuestion = dto.exploringQuestion,
                        continueNote = dto.continueNote,
                        revision = dto.revision,
                        archivedAt = dto.archivedAt,
                        createdAt = dto.createdAt,
                        updatedAt = dto.updatedAt,
                        baseRevision = dto.revision,
                        syncPending = false,
                    )
                    database.topicDao().upsertTopic(entity)
                    return Result.success(entity)
                }
            }
        }

        val id = "top-$now-${UUID.randomUUID().toString().replace("-", "").take(6)}"
        val local = TopicEntity(
            id = id,
            title = clean,
            description = description?.trim()?.ifBlank { null },
            revision = 1,
            createdAt = now,
            updatedAt = now,
            syncPending = true,
        )
        database.withTransaction {
            database.topicDao().upsertTopic(local)
            enqueueOutbox("topic", local.id, "upsert", null, 1, now, payloadSnapshot = clean.take(120))
        }
        return Result.success(local)
    }

    /**
     * 将实践观察或思考结晶沉淀为正式「经验笔记」（kind = "experience"），与普通念头区分呈现。
     */
    suspend fun createExperienceNote(
        title: String,
        summary: String,
        topicId: String? = null,
    ): Result<CaptureEntity> {
        val cleanTitle = title.trim()
        val cleanSummary = summary.trim()
        val fullText = buildString {
            if (cleanTitle.isNotBlank()) append("【经验】$cleanTitle")
            if (cleanSummary.isNotBlank()) {
                if (isNotEmpty()) append("\n")
                append(cleanSummary)
            }
        }.trim()
        if (fullText.isEmpty()) return Result.failure(IllegalArgumentException("经验内容不能为空"))
        val now = System.currentTimeMillis()
        val id = "exp-$now-${UUID.randomUUID().toString().replace("-", "").take(6)}"
        val entity = CaptureEntity(
            id = id,
            rawText = fullText,
            revision = 1,
            createdAt = now,
            updatedAt = now,
            kind = "experience",
            baseRevision = null,
            syncPending = true,
        )
        database.withTransaction {
            database.captureDao().upsert(entity)
            enqueueOutbox("capture", entity.id, "upsert", null, 1, now, payloadSnapshot = fullText.take(200))
            if (!topicId.isNullOrBlank()) {
                linkCaptureToTopicLocal(topicId, entity.id, now)
            }
        }
        return Result.success(entity)
    }

    /**
     * 将念头或经验关联至某个主题，并在同一 Room 事务内写入 topic_member 待同步队列（绝不静默丢弃主题关联）。
     */
    suspend fun linkCaptureToTopic(topicId: String, captureId: String): Result<Unit> {
        val existing = database.topicDao().getAllMembersOnce()
            .firstOrNull { it.topicId == topicId && it.captureId == captureId }
        if (existing != null) return Result.success(Unit)
        val now = System.currentTimeMillis()
        database.withTransaction {
            linkCaptureToTopicLocal(topicId, captureId, now)
        }
        return Result.success(Unit)
    }

    /**
     * 在知识星图中手动建立任意两颗星体之间的持久化关联连线（规范化方向去重）。
     */
    suspend fun createKnowledgeLink(
        nodeAId: String,
        nodeBId: String,
        label: String = "关联",
    ): Result<KnowledgeLinkEntity> {
        val a = nodeAId.trim()
        val b = nodeBId.trim()
        if (a.isEmpty() || b.isEmpty() || a == b) {
            return Result.failure(IllegalArgumentException("请选择两个不同的星体节点"))
        }
        val (src, dst) = if (a < b) a to b else b to a
        val existing = database.knowledgeLinkDao().getAllOnce()
            .firstOrNull { (it.sourceId == src && it.targetId == dst) || (it.sourceId == dst && it.targetId == src) }
        if (existing != null) return Result.success(existing)

        val now = System.currentTimeMillis()
        val entity = KnowledgeLinkEntity(
            id = "kl-$now-${UUID.randomUUID().toString().replace("-", "").take(6)}",
            sourceId = src,
            targetId = dst,
            label = label.trim().ifBlank { "关联" },
            createdAt = now,
        )
        database.knowledgeLinkDao().upsert(entity)
        return Result.success(entity)
    }

    suspend fun deleteKnowledgeLink(linkId: String): Result<Unit> {
        database.knowledgeLinkDao().deleteById(linkId)
        return Result.success(Unit)
    }

    private suspend fun linkCaptureToTopicLocal(topicId: String, captureId: String, now: Long) {
        val capture = database.captureDao().getById(captureId)
        val memberKind = if (capture?.kind == "experience") "experience" else "thought"
        val id = "tm-$now-${UUID.randomUUID().toString().replace("-", "").take(6)}"
        database.topicDao().upsertMember(
            TopicMemberEntity(
                id = id,
                topicId = topicId,
                captureId = captureId,
                memberKind = memberKind,
                createdAt = now,
                syncPending = true,
            )
        )
        enqueueOutbox(
            entityType = "topic_member",
            entityId = id,
            op = "upsert",
            baseRevision = null,
            revision = 1,
            updatedAt = now,
            payloadSnapshot = "$topicId->$captureId",
        )
    }

    private suspend fun enqueueOutbox(
        entityType: String,
        entityId: String,
        op: String,
        baseRevision: Int?,
        revision: Int,
        updatedAt: Long,
        payloadSnapshot: String? = null,
    ) {
        database.syncDao().enqueueOutbox(
            SyncOutboxEntity(
                entityType = entityType,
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

    private fun CaptureDto.toEntity() = CaptureEntity(
        id = id,
        rawText = rawText,
        revision = revision,
        createdAt = createdAt,
        updatedAt = updatedAt,
        archivedAt = archivedAt,
        kind = kind,
        baseRevision = revision,
        syncPending = false,
    )
}
