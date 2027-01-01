package com.shinian.app.data.local

import androidx.room.Entity
import androidx.room.Index
import androidx.room.PrimaryKey

/**
 * 念头表（严格对齐拾念服务端 captures 表字段与 revision 语义）。
 * syncPending 表示本地存在尚未同步至服务端的变更；baseRevision 记录上次与服务端对齐的版本。
 */
@Entity(
    tableName = "captures",
    indices = [
        Index(value = ["archivedAt", "createdAt"]),
        Index(value = ["kind"]),
    ],
)
data class CaptureEntity(
    @PrimaryKey val id: String,
    val rawText: String,
    val revision: Int = 1,
    val createdAt: Long,
    val updatedAt: Long,
    val archivedAt: Long? = null,
    val kind: String = "thought", // thought | experience
    val baseRevision: Int? = null,
    val syncPending: Boolean = false,
)

/**
 * 实践行动表（严格对齐拾念 attempts 五态：todo / in_progress / done / interrupted / cancelled）。
 * 结果必须由用户手动填写，绝不因超时自动标成失败。
 */
@Entity(
    tableName = "attempts",
    indices = [
        Index(value = ["captureId"]),
        Index(value = ["state", "updatedAt"]),
        Index(value = ["topicId"]),
    ],
)
data class AttemptEntity(
    @PrimaryKey val id: String,
    val captureId: String? = null,
    val step: String,
    val state: String = "todo", // todo | in_progress | done | interrupted | cancelled
    val resultText: String? = null,
    val outcome: String? = null, // success | failure | partial | undetermined
    val sourceUrl: String? = null,
    val observedAt: Long? = null,
    val revision: Int = 1,
    val createdAt: Long,
    val updatedAt: Long,
    val origin: String = "manual",
    val actionDescription: String? = null,
    val estimatedMinutes: Int? = null,
    val topicId: String? = null,
    val baseRevision: Int? = null,
    val syncPending: Boolean = false,
)

/**
 * 日程表（严格对齐拾念 schedule_blocks：支持独立日程与关联实践的日程、重复规则、分类与冲突检测）。
 */
@Entity(
    tableName = "schedule_blocks",
    indices = [
        Index(value = ["status", "startsAt", "endsAt"]),
        Index(value = ["attemptId"]),
    ],
)
data class ScheduleEntity(
    @PrimaryKey val id: String,
    val attemptId: String? = null,
    val title: String,
    val category: String = "personal", // course | exam | meeting | personal | study | practice | rest | other
    val allDay: Boolean = false,
    val location: String? = null,
    val source: String = "manual",
    val topicId: String? = null,
    val protectedBlock: Boolean = false,
    val recurrenceJson: String? = null, // {"freq":"daily|weekly","interval":1,"byWeekday":[1,3,5],"until":...}
    val startsAt: Long,
    val endsAt: Long,
    val timezone: String,
    val note: String? = null,
    val status: String = "active", // active | cancelled
    val revision: Int = 1,
    val createdAt: Long,
    val updatedAt: Long,
    val cancelledAt: Long? = null,
    val captureId: String? = null,
    val capturePreview: String? = null,
    val baseRevision: Int? = null,
    val syncPending: Boolean = false,
)

/**
 * 主题表（对齐 topics）。
 */
@Entity(
    tableName = "topics",
    indices = [Index(value = ["archivedAt", "updatedAt"])],
)
data class TopicEntity(
    @PrimaryKey val id: String,
    val title: String,
    val description: String? = null,
    val category: String? = null,
    val exploringQuestion: String? = null,
    val continueNote: String? = null,
    val revision: Int = 1,
    val archivedAt: Long? = null,
    val createdAt: Long,
    val updatedAt: Long,
    val baseRevision: Int? = null,
    val syncPending: Boolean = false,
)

/**
 * 主题成员关系表（对齐 topic_members）。
 */
@Entity(
    tableName = "topic_members",
    indices = [
        Index(value = ["topicId", "captureId"], unique = true),
        Index(value = ["captureId"]),
    ],
)
data class TopicMemberEntity(
    @PrimaryKey val id: String,
    val topicId: String,
    val captureId: String,
    val memberKind: String = "thought",
    val createdAt: Long,
    val syncPending: Boolean = false,
)

/**
 * 同步删除墓碑与待推送变更日志（只记录同步白名单实体，严禁写入本地专属表）。
 * 0.1.6 起保留逐条状态、错误原因、重试次数与原文快照，防止失败项静默丢失或阻塞其他记录。
 */
@Entity(
    tableName = "sync_outbox",
    indices = [
        Index(value = ["entityType", "entityId"], unique = true),
        Index(value = ["status", "seq"]),
    ],
)
data class SyncOutboxEntity(
    @PrimaryKey(autoGenerate = true) val seq: Long = 0L,
    val entityType: String, // capture | topic | topic_member | attempt | schedule
    val entityId: String,
    val op: String, // upsert | delete
    val baseRevision: Int? = null,
    val revision: Int = 1,
    val updatedAt: Long,
    val status: String = "pending", // pending | retryable | dependency_wait | rejected | conflict
    val failureCode: String? = null,
    val failureMessage: String? = null,
    val attemptCount: Int = 0,
    val lastAttemptAt: Long? = null,
    val payloadSnapshot: String? = null,
)

/**
 * 多端同步冲突审计记录（严禁静默覆盖，冲突发生时保留云端版并另存本地冲突副本，完整保留可回看差异）。
 */
@Entity(tableName = "sync_conflicts")
data class SyncConflictEntity(
    @PrimaryKey val id: String,
    val entityType: String,
    val entityId: String,
    val conflictCopyId: String? = null,
    val localRevision: Int? = null,
    val remoteRevision: Int? = null,
    val summary: String,
    val resolved: Boolean = false,
    val createdAt: Long,
    val conflictKind: String = "content", // content | remote-deleted | remote-missing | business-key | pull-conflict | pull-remote-delete
    val localSnapshot: String? = null,
    val remoteSnapshot: String? = null,
    val relatedInfo: String? = null,
)

/**
 * 远端未建模字段透传表（防止 Android 推送时把云端已有但手机尚未实现的字段用 null 覆盖）。
 */
@Entity(tableName = "sync_remote_extras")
data class SyncRemoteExtraEntity(
    @PrimaryKey val entityKey: String, // "$entityType:$entityId"
    val rawJson: String,
    val updatedAt: Long,
)

/**
 * 拉取分页暂缺必填父记录时的可靠待处理暂存表（父记录到达后自动重放，绝不丢弃数据或提前跳游标）。
 */
@Entity(
    tableName = "sync_pending_remote",
    indices = [Index(value = ["entityType", "seq"])],
)
data class SyncPendingRemoteEntity(
    @PrimaryKey val entityKey: String, // "$entityType:$entityId"
    val entityType: String,
    val entityId: String,
    val seq: Long,
    val op: String,
    val dataJson: String,
    val reason: String,
    val createdAt: Long,
)

/**
 * 工作空间切换隔离保全档案表（切换服务器、登录账号或工作空间时完整保存旧工作空间草稿与本地记录供用户取回）。
 */
@Entity(tableName = "workspace_archives")
data class WorkspaceArchiveEntity(
    @PrimaryKey val id: String,
    val workspaceKey: String,
    val serverUrl: String,
    val accountId: String,
    val workspaceId: String,
    val summary: String,
    val recordCount: Int,
    val payloadJson: String,
    val restored: Boolean = false,
    val archivedAt: Long,
)

/**
 * 知识星图显式点对点连线表（本地持久化，支持在星图中将任意两个念头/经验/主题自由连线）。
 */
@Entity(
    tableName = "knowledge_links",
    indices = [
        Index(value = ["sourceId", "targetId"], unique = true),
        Index(value = ["targetId"]),
    ],
)
data class KnowledgeLinkEntity(
    @PrimaryKey val id: String,
    val sourceId: String,
    val targetId: String,
    val label: String = "关联",
    val createdAt: Long,
)

/**
 * AI 成长伙伴持久化多会话表（本地专属持久化，不进入 0.1.6 sync_outbox 白名单）。
 * - source = "local"：手机直连 API / 离线创建的会话；
 * - source = "server"：已联动拾念服务端 `/api/conversations` 的会话镜像。
 */
@Entity(
    tableName = "companion_conversations",
    indices = [Index(value = ["updatedAt"])],
)
data class CompanionConversationEntity(
    @PrimaryKey val id: String,
    val title: String,
    val source: String = "local", // local | server
    val serverRevision: Int = 1,
    val modelLabel: String? = null,
    val messageCount: Int = 0,
    val lastMessagePreview: String = "",
    val createdAt: Long,
    val updatedAt: Long,
)

/**
 * AI 成长伙伴会话消息表（按 conversationId + seq 严格有序持久化）。
 */
@Entity(
    tableName = "companion_messages",
    indices = [Index(value = ["conversationId", "seq"])],
)
data class CompanionMessageEntity(
    @PrimaryKey val id: String,
    val conversationId: String,
    val seq: Int,
    val role: String, // user | assistant
    val content: String,
    val modelInfo: String? = null,
    val status: String = "complete", // streaming | complete | error | interrupted
    val createdAt: Long,
)

/**
 * 个人长期记忆本地表（支持离线独立维护与联动服务端 `/api/memories` 双向刷新，绝不静默写入）。
 * - status: candidate（待确认）| active（已启用）| disabled（已停用）
 */
@Entity(
    tableName = "personal_memories",
    indices = [
        Index(value = ["status", "updatedAt"]),
        Index(value = ["kind"]),
    ],
)
data class PersonalMemoryEntity(
    @PrimaryKey val id: String,
    val kind: String = "preference", // preference | interest | goal | decision | progress | experience | conclusion | knowledge
    val title: String? = null,
    val content: String,
    val status: String = "active", // candidate | active | disabled
    val source: String = "local", // local | server
    val sourceRef: String = "",
    val enabled: Boolean = true,
    val revision: Int = 1,
    val createdAt: Long,
    val updatedAt: Long,
)
