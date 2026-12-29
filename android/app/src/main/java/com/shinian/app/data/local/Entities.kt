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
 */
@Entity(
    tableName = "sync_outbox",
    indices = [Index(value = ["entityType", "entityId"], unique = true)],
)
data class SyncOutboxEntity(
    @PrimaryKey(autoGenerate = true) val seq: Long = 0L,
    val entityType: String, // capture | topic | topic_member | attempt | schedule
    val entityId: String,
    val op: String, // upsert | delete
    val baseRevision: Int? = null,
    val revision: Int = 1,
    val updatedAt: Long,
)

/**
 * 多端同步冲突审计记录（严禁静默覆盖，冲突发生时保留云端版并另存本地冲突副本）。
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
)
