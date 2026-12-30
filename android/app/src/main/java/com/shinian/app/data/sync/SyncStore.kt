package com.shinian.app.data.sync

import android.content.Context
import androidx.room.withTransaction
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

/**
 * 同步运行时配置快照（解耦 DataStore / Android Keystore，便于纯 JVM 全链路单测）。
 */
data class SyncRuntimeState(
    val appMode: AppMode = AppMode.OFFLINE,
    val serverUrl: String = "",
    val accountId: String = "",
    val syncEnabled: Boolean = false,
    val boundServerUrl: String = "",
    val boundWorkspaceId: String = "",
    val boundAccountId: String = "",
    val boundTokenId: String = "",
    val boundTokenName: String = "",
    val bindingEpoch: Long = 0L,
    val lastPulledSeq: Long = 0L,
    val syncFirstConfirmDone: Boolean = false,
    val syncPausedReason: String = "",
)

interface SyncRuntimePrefs {
    suspend fun getStateSnapshot(): SyncRuntimeState
    suspend fun getDecryptedSyncToken(): String?
    suspend fun ensureDeviceIdentity(): Pair<String, String>
    suspend fun updateSyncProgress(lastPulledSeq: Long? = null, status: String, message: String)
    suspend fun pauseSyncWithReason(reason: String, lastPulledSeq: Long? = null)
    suspend fun clearSyncPausedReason()
    suspend fun bindWorkspaceOnExistingToken(
        serverUrl: String,
        workspaceId: String,
        accountId: String,
        rawToken: String,
        tokenId: String,
        tokenName: String,
    )
}

class AppPreferencesSyncRuntime(
    private val context: Context,
    private val preferences: AppPreferences,
) : SyncRuntimePrefs {
    override suspend fun getStateSnapshot(): SyncRuntimeState {
        val s = preferences.getSettingsSnapshot()
        return SyncRuntimeState(
            appMode = s.appMode,
            serverUrl = s.serverUrl,
            accountId = s.accountId,
            syncEnabled = s.syncEnabled,
            boundServerUrl = s.boundServerUrl,
            boundWorkspaceId = s.boundWorkspaceId,
            boundAccountId = s.boundAccountId,
            boundTokenId = s.boundTokenId,
            boundTokenName = s.boundTokenName,
            bindingEpoch = s.bindingEpoch,
            lastPulledSeq = s.lastPulledSeq,
            syncFirstConfirmDone = s.syncFirstConfirmDone,
            syncPausedReason = s.syncPausedReason,
        )
    }

    override suspend fun getDecryptedSyncToken(): String? = preferences.getDecryptedSyncToken()

    override suspend fun ensureDeviceIdentity(): Pair<String, String> = preferences.ensureDeviceIdentity()

    override suspend fun updateSyncProgress(lastPulledSeq: Long?, status: String, message: String) {
        preferences.updateSyncProgress(lastPulledSeq = lastPulledSeq, status = status, message = message)
    }

    override suspend fun pauseSyncWithReason(reason: String, lastPulledSeq: Long?) {
        SyncEngine.schedulePeriodicSync(context, enabled = false)
        preferences.pauseSyncWithReason(reason = reason, lastPulledSeq = lastPulledSeq)
    }

    override suspend fun clearSyncPausedReason() {
        preferences.clearSyncPausedReason()
    }

    override suspend fun bindWorkspaceOnExistingToken(
        serverUrl: String,
        workspaceId: String,
        accountId: String,
        rawToken: String,
        tokenId: String,
        tokenName: String,
    ) {
        preferences.bindVerifiedSyncDevice(
            serverUrl = serverUrl,
            workspaceId = workspaceId,
            accountId = accountId,
            rawToken = rawToken,
            tokenId = tokenId,
            tokenName = tokenName,
            resetCursor = false,
        )
    }
}

/**
 * 同步本地存储接口：生产环境由 Room 事务实现，单元测试可挂严格对齐语义的内存事务存储实现全链路实测。
 */
interface SyncStore {
    suspend fun <T> withTransaction(block: suspend () -> T): T

    // Captures
    suspend fun getCapture(id: String): CaptureEntity?
    suspend fun getAllCaptures(): List<CaptureEntity>
    suspend fun upsertCapture(entity: CaptureEntity)
    suspend fun deleteCapture(id: String)

    // Topics & Topic Members
    suspend fun getTopic(id: String): TopicEntity?
    suspend fun getAllTopics(): List<TopicEntity>
    suspend fun upsertTopic(entity: TopicEntity)
    suspend fun deleteTopic(id: String)

    suspend fun getTopicMember(id: String): TopicMemberEntity?
    suspend fun getAllTopicMembers(): List<TopicMemberEntity>
    suspend fun upsertTopicMember(entity: TopicMemberEntity)
    suspend fun deleteTopicMember(id: String)

    // Attempts
    suspend fun getAttempt(id: String): AttemptEntity?
    suspend fun getAllAttempts(): List<AttemptEntity>
    suspend fun upsertAttempt(entity: AttemptEntity)
    suspend fun deleteAttempt(id: String)

    // Schedules
    suspend fun getSchedule(id: String): ScheduleEntity?
    suspend fun getAllSchedules(): List<ScheduleEntity>
    suspend fun upsertSchedule(entity: ScheduleEntity)
    suspend fun deleteSchedule(id: String)

    // Outbox
    suspend fun getActionableOutbox(limit: Int = 200): List<SyncOutboxEntity>
    suspend fun getAllOutbox(): List<SyncOutboxEntity>
    suspend fun getOutboxEntry(entityType: String, entityId: String): SyncOutboxEntity?
    suspend fun enqueueOutbox(item: SyncOutboxEntity)
    suspend fun removeOutbox(entityType: String, entityId: String)
    suspend fun removeOutboxIfSnapshotMatches(
        entityType: String,
        entityId: String,
        expectedSeq: Long,
        expectedOp: String,
        expectedRevision: Int,
    ): Int
    suspend fun markOutboxOutcomeIfSnapshotMatches(
        entityType: String,
        entityId: String,
        expectedSeq: Long,
        expectedOp: String,
        expectedRevision: Int,
        status: String,
        failureCode: String?,
        failureMessage: String?,
        attemptedAt: Long,
    ): Int
    suspend fun resetFailedOutboxForRetry(): Int

    // Conflicts
    suspend fun getAllConflicts(): List<SyncConflictEntity>
    suspend fun insertConflict(conflict: SyncConflictEntity)

    // Remote extras (透传未建模字段)
    suspend fun getRemoteExtra(entityKey: String): SyncRemoteExtraEntity?
    suspend fun upsertRemoteExtra(entity: SyncRemoteExtraEntity)
    suspend fun deleteRemoteExtra(entityKey: String)

    // Pending remote (Pull 缺父暂存)
    suspend fun getAllPendingRemote(): List<SyncPendingRemoteEntity>
    suspend fun upsertPendingRemote(entity: SyncPendingRemoteEntity)
    suspend fun deletePendingRemote(entityKey: String)

    // Workspace archives (工作空间切换草稿隔离)
    suspend fun insertWorkspaceArchive(archive: WorkspaceArchiveEntity)
    suspend fun getWorkspaceArchiveById(id: String): WorkspaceArchiveEntity?
    suspend fun getAllWorkspaceArchives(): List<WorkspaceArchiveEntity>
    suspend fun markWorkspaceArchiveRestored(id: String)

    // Clear active workspace business tables (保留 workspace_archives 与历史审计)
    suspend fun clearActiveWorkspaceTables()
}

class RoomSyncStore(
    private val database: ShinianDatabase,
) : SyncStore {
    override suspend fun <T> withTransaction(block: suspend () -> T): T = database.withTransaction(block)

    override suspend fun getCapture(id: String): CaptureEntity? = database.captureDao().getById(id)
    override suspend fun getAllCaptures(): List<CaptureEntity> = database.captureDao().getAllOnce()
    override suspend fun upsertCapture(entity: CaptureEntity) = database.captureDao().upsert(entity)
    override suspend fun deleteCapture(id: String) = database.captureDao().deleteById(id)

    override suspend fun getTopic(id: String): TopicEntity? = database.topicDao().getById(id)
    override suspend fun getAllTopics(): List<TopicEntity> = database.topicDao().getAllOnce()
    override suspend fun upsertTopic(entity: TopicEntity) = database.topicDao().upsertTopic(entity)
    override suspend fun deleteTopic(id: String) = database.topicDao().deleteTopicById(id)

    override suspend fun getTopicMember(id: String): TopicMemberEntity? = database.topicDao().getMemberById(id)
    override suspend fun getAllTopicMembers(): List<TopicMemberEntity> = database.topicDao().getAllMembersOnce()
    override suspend fun upsertTopicMember(entity: TopicMemberEntity) = database.topicDao().upsertMember(entity)
    override suspend fun deleteTopicMember(id: String) = database.topicDao().deleteMemberById(id)

    override suspend fun getAttempt(id: String): AttemptEntity? = database.attemptDao().getById(id)
    override suspend fun getAllAttempts(): List<AttemptEntity> = database.attemptDao().getAllOnce()
    override suspend fun upsertAttempt(entity: AttemptEntity) = database.attemptDao().upsert(entity)
    override suspend fun deleteAttempt(id: String) = database.attemptDao().deleteById(id)

    override suspend fun getSchedule(id: String): ScheduleEntity? = database.scheduleDao().getById(id)
    override suspend fun getAllSchedules(): List<ScheduleEntity> = database.scheduleDao().getAllOnce()
    override suspend fun upsertSchedule(entity: ScheduleEntity) = database.scheduleDao().upsert(entity)
    override suspend fun deleteSchedule(id: String) = database.scheduleDao().deleteById(id)

    override suspend fun getActionableOutbox(limit: Int): List<SyncOutboxEntity> =
        database.syncDao().getActionableOutbox(limit)
    override suspend fun getAllOutbox(): List<SyncOutboxEntity> = database.syncDao().getAllOutboxOnce()
    override suspend fun getOutboxEntry(entityType: String, entityId: String): SyncOutboxEntity? =
        database.syncDao().getOutboxEntry(entityType, entityId)
    override suspend fun enqueueOutbox(item: SyncOutboxEntity) = database.syncDao().enqueueOutbox(item)
    override suspend fun removeOutbox(entityType: String, entityId: String) =
        database.syncDao().removeOutbox(entityType, entityId)
    override suspend fun removeOutboxIfSnapshotMatches(
        entityType: String,
        entityId: String,
        expectedSeq: Long,
        expectedOp: String,
        expectedRevision: Int,
    ): Int = database.syncDao().removeOutboxIfSnapshotMatches(
        entityType = entityType,
        entityId = entityId,
        expectedSeq = expectedSeq,
        expectedOp = expectedOp,
        expectedRevision = expectedRevision,
    )

    override suspend fun markOutboxOutcomeIfSnapshotMatches(
        entityType: String,
        entityId: String,
        expectedSeq: Long,
        expectedOp: String,
        expectedRevision: Int,
        status: String,
        failureCode: String?,
        failureMessage: String?,
        attemptedAt: Long,
    ): Int = database.syncDao().markOutboxOutcomeIfSnapshotMatches(
        entityType = entityType,
        entityId = entityId,
        expectedSeq = expectedSeq,
        expectedOp = expectedOp,
        expectedRevision = expectedRevision,
        status = status,
        failureCode = failureCode,
        failureMessage = failureMessage,
        attemptedAt = attemptedAt,
    )

    override suspend fun resetFailedOutboxForRetry(): Int = database.syncDao().resetFailedOutboxForRetry()

    override suspend fun getAllConflicts(): List<SyncConflictEntity> = database.syncDao().getAllConflictsOnce()
    override suspend fun insertConflict(conflict: SyncConflictEntity) = database.syncDao().insertConflict(conflict)

    override suspend fun getRemoteExtra(entityKey: String): SyncRemoteExtraEntity? =
        database.syncDao().getRemoteExtra(entityKey)
    override suspend fun upsertRemoteExtra(entity: SyncRemoteExtraEntity) =
        database.syncDao().upsertRemoteExtra(entity)
    override suspend fun deleteRemoteExtra(entityKey: String) = database.syncDao().deleteRemoteExtra(entityKey)

    override suspend fun getAllPendingRemote(): List<SyncPendingRemoteEntity> =
        database.syncDao().getAllPendingRemote()
    override suspend fun upsertPendingRemote(entity: SyncPendingRemoteEntity) =
        database.syncDao().upsertPendingRemote(entity)
    override suspend fun deletePendingRemote(entityKey: String) = database.syncDao().deletePendingRemote(entityKey)

    override suspend fun insertWorkspaceArchive(archive: WorkspaceArchiveEntity) =
        database.syncDao().insertWorkspaceArchive(archive)
    override suspend fun getWorkspaceArchiveById(id: String): WorkspaceArchiveEntity? =
        database.syncDao().getWorkspaceArchiveById(id)
    override suspend fun getAllWorkspaceArchives(): List<WorkspaceArchiveEntity> =
        database.syncDao().getAllWorkspaceArchivesOnce()
    override suspend fun markWorkspaceArchiveRestored(id: String) =
        database.syncDao().markWorkspaceArchiveRestored(id)

    override suspend fun clearActiveWorkspaceTables() {
        database.scheduleDao().clearAll()
        database.attemptDao().clearAll()
        database.topicDao().clearAllMembers()
        database.topicDao().clearAllTopics()
        database.captureDao().clearAll()
        database.syncDao().clearOutbox()
        database.syncDao().clearAllRemoteExtras()
        database.syncDao().clearPendingRemote()
    }
}
