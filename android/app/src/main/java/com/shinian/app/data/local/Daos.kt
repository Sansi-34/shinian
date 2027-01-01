package com.shinian.app.data.local

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import kotlinx.coroutines.flow.Flow

@Dao
interface CaptureDao {
    @Query("SELECT * FROM captures WHERE archivedAt IS NULL AND kind = 'thought' ORDER BY createdAt DESC")
    fun observeActiveThoughts(): Flow<List<CaptureEntity>>

    @Query("SELECT * FROM captures WHERE archivedAt IS NOT NULL AND kind = 'thought' ORDER BY updatedAt DESC")
    fun observeArchivedThoughts(): Flow<List<CaptureEntity>>

    @Query("SELECT * FROM captures WHERE kind = 'experience' AND archivedAt IS NULL ORDER BY updatedAt DESC")
    fun observeExperiences(): Flow<List<CaptureEntity>>

    @Query("SELECT * FROM captures WHERE archivedAt IS NULL AND kind = 'thought' ORDER BY createdAt DESC LIMIT :limit")
    fun observeRecentThoughts(limit: Int = 6): Flow<List<CaptureEntity>>

    @Query("SELECT * FROM captures WHERE id = :id LIMIT 1")
    fun observeById(id: String): Flow<CaptureEntity?>

    @Query("SELECT * FROM captures WHERE id = :id LIMIT 1")
    suspend fun getById(id: String): CaptureEntity?

    @Query("SELECT * FROM captures ORDER BY createdAt DESC")
    suspend fun getAllOnce(): List<CaptureEntity>

    @Query("SELECT * FROM captures WHERE rawText LIKE '%' || :query || '%' ORDER BY updatedAt DESC LIMIT 50")
    fun search(query: String): Flow<List<CaptureEntity>>

    @Query("SELECT COUNT(*) FROM captures WHERE archivedAt IS NULL AND kind = 'thought'")
    fun observeActiveCount(): Flow<Int>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entity: CaptureEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(entities: List<CaptureEntity>)

    @Query("DELETE FROM captures WHERE id = :id")
    suspend fun deleteById(id: String)

    @Query("DELETE FROM captures")
    suspend fun clearAll()
}

@Dao
interface AttemptDao {
    @Query("SELECT * FROM attempts ORDER BY CASE state WHEN 'in_progress' THEN 0 WHEN 'todo' THEN 1 ELSE 2 END, updatedAt DESC")
    fun observeAll(): Flow<List<AttemptEntity>>

    @Query("SELECT * FROM attempts WHERE captureId = :captureId ORDER BY createdAt DESC")
    fun observeByCaptureId(captureId: String): Flow<List<AttemptEntity>>

    @Query(
        """
        SELECT * FROM attempts
        WHERE state IN ('todo', 'in_progress')
           OR (state = 'done' AND updatedAt >= :dayStartMs AND updatedAt < :dayEndMs)
        ORDER BY CASE state WHEN 'in_progress' THEN 0 WHEN 'todo' THEN 1 ELSE 2 END, updatedAt DESC
        """
    )
    fun observeTodayTodos(dayStartMs: Long, dayEndMs: Long): Flow<List<AttemptEntity>>

    @Query("SELECT * FROM attempts WHERE id = :id LIMIT 1")
    suspend fun getById(id: String): AttemptEntity?

    @Query("SELECT * FROM attempts ORDER BY updatedAt DESC")
    suspend fun getAllOnce(): List<AttemptEntity>

    @Query("SELECT * FROM attempts WHERE step LIKE '%' || :query || '%' OR COALESCE(resultText, '') LIKE '%' || :query || '%' ORDER BY updatedAt DESC LIMIT 50")
    fun search(query: String): Flow<List<AttemptEntity>>

    @Query("SELECT COUNT(*) FROM attempts")
    fun observeTotalCount(): Flow<Int>

    @Query("SELECT COUNT(*) FROM attempts WHERE state = 'done'")
    fun observeDoneCount(): Flow<Int>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entity: AttemptEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(entities: List<AttemptEntity>)

    @Query("DELETE FROM attempts WHERE id = :id")
    suspend fun deleteById(id: String)

    @Query("DELETE FROM attempts WHERE captureId = :captureId")
    suspend fun deleteByCaptureId(captureId: String)

    @Query("DELETE FROM attempts")
    suspend fun clearAll()
}

@Dao
interface ScheduleDao {
    @Query("SELECT * FROM schedule_blocks WHERE status = 'active' ORDER BY startsAt ASC, id ASC")
    fun observeAllActive(): Flow<List<ScheduleEntity>>

    @Query("SELECT * FROM schedule_blocks WHERE status = 'active' AND (recurrenceJson IS NOT NULL OR (startsAt < :toMs AND endsAt > :fromMs)) ORDER BY startsAt ASC, id ASC")
    fun observeActiveInRange(fromMs: Long, toMs: Long): Flow<List<ScheduleEntity>>

    @Query("SELECT * FROM schedule_blocks WHERE status = 'active' AND (recurrenceJson IS NOT NULL OR (startsAt < :toMs AND endsAt > :fromMs)) ORDER BY startsAt ASC, id ASC")
    suspend fun getActiveInRangeOnce(fromMs: Long, toMs: Long): List<ScheduleEntity>

    @Query("SELECT * FROM schedule_blocks WHERE id = :id LIMIT 1")
    suspend fun getById(id: String): ScheduleEntity?

    @Query("SELECT * FROM schedule_blocks ORDER BY startsAt DESC")
    suspend fun getAllOnce(): List<ScheduleEntity>

    @Query("SELECT COUNT(*) FROM schedule_blocks WHERE status = 'active'")
    fun observeActiveCount(): Flow<Int>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entity: ScheduleEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(entities: List<ScheduleEntity>)

    @Query("DELETE FROM schedule_blocks WHERE id = :id")
    suspend fun deleteById(id: String)

    @Query("DELETE FROM schedule_blocks WHERE attemptId IN (SELECT id FROM attempts WHERE captureId = :captureId)")
    suspend fun deleteByCaptureId(captureId: String)

    @Query("DELETE FROM schedule_blocks")
    suspend fun clearAll()
}

@Dao
interface TopicDao {
    @Query("SELECT * FROM topics WHERE archivedAt IS NULL ORDER BY updatedAt DESC")
    fun observeActiveTopics(): Flow<List<TopicEntity>>

    @Query("SELECT * FROM topics WHERE id = :id LIMIT 1")
    suspend fun getById(id: String): TopicEntity?

    @Query("SELECT * FROM topics ORDER BY updatedAt DESC")
    suspend fun getAllOnce(): List<TopicEntity>

    @Query("SELECT * FROM topic_members WHERE topicId = :topicId")
    fun observeMembersOfTopic(topicId: String): Flow<List<TopicMemberEntity>>

    @Query("SELECT * FROM topic_members WHERE captureId = :captureId")
    fun observeMembershipsOfCapture(captureId: String): Flow<List<TopicMemberEntity>>

    @Query("SELECT * FROM topic_members")
    fun observeAllMembers(): Flow<List<TopicMemberEntity>>

    @Query("SELECT * FROM topic_members WHERE id = :id LIMIT 1")
    suspend fun getMemberById(id: String): TopicMemberEntity?

    @Query("SELECT * FROM topic_members")
    suspend fun getAllMembersOnce(): List<TopicMemberEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertTopic(entity: TopicEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertTopics(entities: List<TopicEntity>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertMember(entity: TopicMemberEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertMembers(entities: List<TopicMemberEntity>)

    @Query("DELETE FROM topics WHERE id = :id")
    suspend fun deleteTopicById(id: String)

    @Query("DELETE FROM topic_members WHERE id = :id")
    suspend fun deleteMemberById(id: String)

    @Query("DELETE FROM topic_members WHERE captureId = :captureId")
    suspend fun deleteMembersByCaptureId(captureId: String)

    @Query("DELETE FROM topic_members")
    suspend fun clearAllMembers()

    @Query("DELETE FROM topics")
    suspend fun clearAllTopics()
}

@Dao
interface SyncDao {
    @Query("SELECT * FROM sync_outbox ORDER BY seq ASC LIMIT :limit")
    suspend fun getPendingOutbox(limit: Int = 200): List<SyncOutboxEntity>

    /**
     * 读取本轮可推送批次：默认跳过已硬拒绝（rejected）的记录，防止失败项堵住其他正常记录；
     * pending 优先于 retryable 与 dependency_wait。
     */
    @Query(
        """
        SELECT * FROM sync_outbox
        WHERE status IN ('pending', 'retryable', 'dependency_wait')
        ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'retryable' THEN 1 ELSE 2 END, seq ASC
        LIMIT :limit
        """
    )
    suspend fun getActionableOutbox(limit: Int = 200): List<SyncOutboxEntity>

    @Query("SELECT * FROM sync_outbox ORDER BY seq ASC")
    suspend fun getAllOutboxOnce(): List<SyncOutboxEntity>

    @Query("SELECT * FROM sync_outbox ORDER BY updatedAt DESC")
    fun observeAllOutbox(): Flow<List<SyncOutboxEntity>>

    @Query("SELECT * FROM sync_outbox WHERE entityType = :entityType AND entityId = :entityId LIMIT 1")
    suspend fun getOutboxEntry(entityType: String, entityId: String): SyncOutboxEntity?

    @Query("SELECT COUNT(*) FROM sync_outbox")
    fun observePendingOutboxCount(): Flow<Int>

    @Query("SELECT COUNT(*) FROM sync_outbox WHERE status IN ('rejected', 'dependency_wait', 'retryable')")
    fun observeFailedOutboxCount(): Flow<Int>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun enqueueOutbox(item: SyncOutboxEntity)

    @Query("DELETE FROM sync_outbox WHERE entityType = :entityType AND entityId = :entityId")
    suspend fun removeOutbox(entityType: String, entityId: String)

    /**
     * 原子条件清队：仅当本地队列仍是发送时的 seq、op 与 revision 时才清除，
     * 彻底避免请求在途期间用户再次编辑产生的新记录被误删。
     */
    @Query(
        """
        DELETE FROM sync_outbox
        WHERE entityType = :entityType
          AND entityId = :entityId
          AND seq = :expectedSeq
          AND op = :expectedOp
          AND revision = :expectedRevision
        """
    )
    suspend fun removeOutboxIfSnapshotMatches(
        entityType: String,
        entityId: String,
        expectedSeq: Long,
        expectedOp: String,
        expectedRevision: Int,
    ): Int

    /**
     * 原子条件更新失败/待重试/缺依赖状态（仅匹配发送快照时更新，不覆盖在途新编辑）。
     */
    @Query(
        """
        UPDATE sync_outbox
        SET status = :status,
            failureCode = :failureCode,
            failureMessage = :failureMessage,
            attemptCount = attemptCount + 1,
            lastAttemptAt = :attemptedAt
        WHERE entityType = :entityType
          AND entityId = :entityId
          AND seq = :expectedSeq
          AND op = :expectedOp
          AND revision = :expectedRevision
        """
    )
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

    @Query("UPDATE sync_outbox SET status = 'pending', failureCode = NULL, failureMessage = NULL WHERE status IN ('rejected', 'dependency_wait', 'retryable')")
    suspend fun resetFailedOutboxForRetry(): Int

    @Query("DELETE FROM sync_outbox")
    suspend fun clearOutbox()

    @Query("SELECT * FROM sync_conflicts WHERE resolved = 0 ORDER BY createdAt DESC")
    fun observeUnresolvedConflicts(): Flow<List<SyncConflictEntity>>

    @Query("SELECT * FROM sync_conflicts ORDER BY createdAt DESC")
    suspend fun getAllConflictsOnce(): List<SyncConflictEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertConflict(conflict: SyncConflictEntity)

    @Query("UPDATE sync_conflicts SET resolved = 1 WHERE id = :id")
    suspend fun resolveConflict(id: String)

    @Query("DELETE FROM sync_conflicts")
    suspend fun clearConflicts()

    // ---------- 远端未建模字段透传 ----------
    @Query("SELECT * FROM sync_remote_extras WHERE entityKey = :entityKey LIMIT 1")
    suspend fun getRemoteExtra(entityKey: String): SyncRemoteExtraEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertRemoteExtra(entity: SyncRemoteExtraEntity)

    @Query("DELETE FROM sync_remote_extras WHERE entityKey = :entityKey")
    suspend fun deleteRemoteExtra(entityKey: String)

    @Query("DELETE FROM sync_remote_extras")
    suspend fun clearAllRemoteExtras()

    // ---------- Pull 缺父暂存 ----------
    @Query("SELECT * FROM sync_pending_remote ORDER BY seq ASC")
    suspend fun getAllPendingRemote(): List<SyncPendingRemoteEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertPendingRemote(entity: SyncPendingRemoteEntity)

    @Query("DELETE FROM sync_pending_remote WHERE entityKey = :entityKey")
    suspend fun deletePendingRemote(entityKey: String)

    @Query("DELETE FROM sync_pending_remote")
    suspend fun clearPendingRemote()

    // ---------- 工作空间隔离草稿档案 ----------
    @Query("SELECT * FROM workspace_archives ORDER BY archivedAt DESC")
    fun observeWorkspaceArchives(): Flow<List<WorkspaceArchiveEntity>>

    @Query("SELECT * FROM workspace_archives ORDER BY archivedAt DESC")
    suspend fun getAllWorkspaceArchivesOnce(): List<WorkspaceArchiveEntity>

    @Query("SELECT * FROM workspace_archives WHERE id = :id LIMIT 1")
    suspend fun getWorkspaceArchiveById(id: String): WorkspaceArchiveEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertWorkspaceArchive(archive: WorkspaceArchiveEntity)

    @Query("UPDATE workspace_archives SET restored = 1 WHERE id = :id")
    suspend fun markWorkspaceArchiveRestored(id: String)
}

@Dao
interface KnowledgeLinkDao {
    @Query("SELECT * FROM knowledge_links ORDER BY createdAt DESC")
    fun observeAll(): Flow<List<KnowledgeLinkEntity>>

    @Query("SELECT * FROM knowledge_links")
    suspend fun getAllOnce(): List<KnowledgeLinkEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(link: KnowledgeLinkEntity)

    @Query("DELETE FROM knowledge_links WHERE id = :id")
    suspend fun deleteById(id: String)

    @Query("DELETE FROM knowledge_links WHERE sourceId = :nodeId OR targetId = :nodeId")
    suspend fun deleteByNodeId(nodeId: String)
}

@Dao
interface CompanionDao {
    @Query("SELECT * FROM companion_conversations ORDER BY updatedAt DESC")
    fun observeConversations(): Flow<List<CompanionConversationEntity>>

    @Query("SELECT * FROM companion_conversations ORDER BY updatedAt DESC")
    suspend fun getAllConversationsOnce(): List<CompanionConversationEntity>

    @Query("SELECT * FROM companion_conversations WHERE id = :id LIMIT 1")
    suspend fun getConversationById(id: String): CompanionConversationEntity?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertConversation(entity: CompanionConversationEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertConversations(entities: List<CompanionConversationEntity>)

    @Query("DELETE FROM companion_conversations WHERE id = :id")
    suspend fun deleteConversationById(id: String)

    @Query("SELECT * FROM companion_messages WHERE conversationId = :conversationId ORDER BY seq ASC, createdAt ASC")
    fun observeMessages(conversationId: String): Flow<List<CompanionMessageEntity>>

    @Query("SELECT * FROM companion_messages WHERE conversationId = :conversationId ORDER BY seq ASC, createdAt ASC")
    suspend fun getMessagesOnce(conversationId: String): List<CompanionMessageEntity>

    @Query("SELECT COALESCE(MAX(seq), 0) FROM companion_messages WHERE conversationId = :conversationId")
    suspend fun getMaxSeq(conversationId: String): Int

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertMessage(entity: CompanionMessageEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertMessages(entities: List<CompanionMessageEntity>)

    @Query("DELETE FROM companion_messages WHERE conversationId = :conversationId")
    suspend fun deleteMessagesByConversation(conversationId: String)

    @Query("DELETE FROM companion_messages WHERE id = :id")
    suspend fun deleteMessageById(id: String)
}

@Dao
interface MemoryDao {
    @Query("SELECT * FROM personal_memories ORDER BY CASE status WHEN 'candidate' THEN 0 WHEN 'active' THEN 1 ELSE 2 END, updatedAt DESC")
    fun observeAll(): Flow<List<PersonalMemoryEntity>>

    @Query("SELECT * FROM personal_memories WHERE status = 'active' AND enabled = 1 ORDER BY updatedAt DESC")
    suspend fun getActiveEnabledOnce(): List<PersonalMemoryEntity>

    @Query("SELECT COUNT(*) FROM personal_memories WHERE status = 'candidate'")
    fun observeCandidateCount(): Flow<Int>

    @Query("SELECT COUNT(*) FROM personal_memories WHERE status = 'active' AND enabled = 1")
    fun observeActiveEnabledCount(): Flow<Int>

    @Query("SELECT * FROM personal_memories WHERE id = :id LIMIT 1")
    suspend fun getById(id: String): PersonalMemoryEntity?

    @Query("SELECT * FROM personal_memories ORDER BY updatedAt DESC")
    suspend fun getAllOnce(): List<PersonalMemoryEntity>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(entity: PersonalMemoryEntity)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(entities: List<PersonalMemoryEntity>)

    @Query("DELETE FROM personal_memories WHERE id = :id")
    suspend fun deleteById(id: String)

    @Query("DELETE FROM personal_memories WHERE source = 'server'")
    suspend fun clearServerMemories()
}
