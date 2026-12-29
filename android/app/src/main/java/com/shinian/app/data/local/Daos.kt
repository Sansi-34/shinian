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
}

@Dao
interface SyncDao {
    @Query("SELECT * FROM sync_outbox ORDER BY seq ASC LIMIT :limit")
    suspend fun getPendingOutbox(limit: Int = 200): List<SyncOutboxEntity>

    @Query("SELECT COUNT(*) FROM sync_outbox")
    fun observePendingOutboxCount(): Flow<Int>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun enqueueOutbox(item: SyncOutboxEntity)

    @Query("DELETE FROM sync_outbox WHERE entityType = :entityType AND entityId = :entityId")
    suspend fun removeOutbox(entityType: String, entityId: String)

    @Query("DELETE FROM sync_outbox")
    suspend fun clearOutbox()

    @Query("SELECT * FROM sync_conflicts WHERE resolved = 0 ORDER BY createdAt DESC")
    fun observeUnresolvedConflicts(): Flow<List<SyncConflictEntity>>

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun insertConflict(conflict: SyncConflictEntity)

    @Query("UPDATE sync_conflicts SET resolved = 1 WHERE id = :id")
    suspend fun resolveConflict(id: String)
}
