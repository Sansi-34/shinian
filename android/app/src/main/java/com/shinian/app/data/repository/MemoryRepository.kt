package com.shinian.app.data.repository

import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.data.local.PersonalMemoryEntity
import com.shinian.app.data.local.ShinianDatabase
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.ConfirmMemoryCandidateRequestDto
import com.shinian.app.data.remote.CreateMemoryCandidateRequestDto
import com.shinian.app.data.remote.CreateMemoryRequestDto
import com.shinian.app.data.remote.PersonalMemoryDto
import com.shinian.app.data.remote.RevisionBodyRequestDto
import com.shinian.app.data.remote.ShinianApiService
import com.shinian.app.data.remote.UpdateMemorySettingsRequestDto
import kotlinx.coroutines.flow.Flow
import java.util.UUID

enum class MemoryKind(val key: String, val label: String) {
    PREFERENCE("preference", "个人偏好"),
    GOAL("goal", "阶段目标"),
    INTEREST("interest", "长期兴趣"),
    EXPERIENCE("experience", "沉淀经验"),
    DECISION("decision", "已做决定"),
    PROGRESS("progress", "进展状态"),
    CONCLUSION("conclusion", "个人结论"),
    KNOWLEDGE("knowledge", "知识结论");

    companion object {
        fun fromKey(raw: String?): MemoryKind =
            entries.firstOrNull { it.key.equals(raw?.trim(), ignoreCase = true) } ?: PREFERENCE
    }
}

/**
 * 个人长期记忆与记忆总开关仓库：
 * - 离线 / 直连模式：全部保存在本机 Room `personal_memories` 与 DataStore 开关中；
 * - 联动登录模式：双向同步拾念服务端 `/api/memories*` 与 `/api/settings/memory`；
 * - 纪律：绝不静默写入长期记忆，待确认候选须由用户审阅「确认采用」后才进入已启用集合。
 */
class MemoryRepository(
    private val database: ShinianDatabase,
    private val preferences: AppPreferences,
    private val api: ShinianApiService,
) {
    fun observeAll(): Flow<List<PersonalMemoryEntity>> = database.memoryDao().observeAll()

    fun observeCandidateCount(): Flow<Int> = database.memoryDao().observeCandidateCount()

    fun observeActiveEnabledCount(): Flow<Int> = database.memoryDao().observeActiveEnabledCount()

    suspend fun getActiveEnabledOnce(): List<PersonalMemoryEntity> = database.memoryDao().getActiveEnabledOnce()

    private suspend fun isServerLinked(): Boolean {
        val s = preferences.getSettingsSnapshot()
        return s.appMode == AppMode.LINKED && s.serverUrl.isNotBlank() && s.isLoggedIn
    }

    suspend fun refreshFromRemote(): Result<Unit> {
        if (!isServerLinked()) return Result.success(Unit)
        return runCatching {
            val settingsRes = runCatching { api.getMemorySettings() }.getOrNull()
            if (settingsRes?.isSuccessful == true) {
                settingsRes.body()?.let { dto ->
                    preferences.setLongTermMemoryEnabled(dto.longTermMemoryEnabled)
                }
            }
            val listRes = api.listMemories(limit = 100)
            if (!listRes.isSuccessful) {
                val err = ApiClientFactory.parseErrorBody(listRes.errorBody()?.string())
                throw IllegalStateException(err?.message ?: "拉取个人记忆失败（HTTP ${listRes.code()}）")
            }
            val items = listRes.body()?.items.orEmpty()
                .filter { it.status != "superseded" && it.status != "rejected" }
                .map { it.toEntity() }
            database.memoryDao().clearServerMemories()
            if (items.isNotEmpty()) {
                database.memoryDao().upsertAll(items)
            }
        }
    }

    suspend fun setLongTermMemoryEnabled(enabled: Boolean): Result<Unit> = runCatching {
        preferences.setLongTermMemoryEnabled(enabled)
        if (isServerLinked()) {
            val res = api.updateMemorySettings(UpdateMemorySettingsRequestDto(longTermMemoryEnabled = enabled))
            if (!res.isSuccessful) {
                val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                throw IllegalStateException(err?.message ?: "同步记忆总开关到服务端失败（HTTP ${res.code()}）")
            }
        }
    }

    suspend fun createMemory(
        kind: MemoryKind,
        content: String,
        title: String? = null,
        asCandidate: Boolean = false,
        sourceRef: String = "mobile:manual",
    ): Result<PersonalMemoryEntity> {
        val cleanContent = content.trim()
        if (cleanContent.isEmpty()) {
            return Result.failure(IllegalArgumentException("记忆内容不能为空"))
        }
        val cleanTitle = title?.trim()?.ifBlank { null }
        val now = System.currentTimeMillis()

        if (isServerLinked()) {
            val remoteResult = runCatching {
                if (asCandidate) {
                    val res = api.createMemoryCandidate(
                        CreateMemoryCandidateRequestDto(
                            kind = kind.key,
                            content = cleanContent,
                            sourceRef = sourceRef.ifBlank { "mobile:companion" },
                            title = cleanTitle,
                            userStated = true,
                        )
                    )
                    if (!res.isSuccessful) {
                        val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                        throw IllegalStateException(err?.message ?: "提交记忆候选失败（HTTP ${res.code()}）")
                    }
                    val dto = res.body()?.memory
                        ?: throw IllegalStateException("该记忆已存在，无需重复添加")
                    dto.toEntity()
                } else {
                    val res = api.createMemory(
                        CreateMemoryRequestDto(
                            kind = kind.key,
                            content = cleanContent,
                            sourceRef = sourceRef.ifBlank { "mobile:manual" },
                            title = cleanTitle,
                        )
                    )
                    if (!res.isSuccessful) {
                        val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                        throw IllegalStateException(err?.message ?: "保存个人记忆失败（HTTP ${res.code()}）")
                    }
                    val dto = res.body()?.memory ?: throw IllegalStateException("服务端返回为空")
                    dto.toEntity()
                }
            }
            if (remoteResult.isSuccess) {
                val entity = remoteResult.getOrThrow()
                database.memoryDao().upsert(entity)
                return Result.success(entity)
            }
        }

        val localEntity = PersonalMemoryEntity(
            id = "local_mem_${UUID.randomUUID().toString().replace("-", "").take(16)}",
            kind = kind.key,
            title = cleanTitle,
            content = cleanContent,
            status = if (asCandidate) "candidate" else "active",
            source = "local",
            sourceRef = sourceRef,
            enabled = !asCandidate,
            revision = 1,
            createdAt = now,
            updatedAt = now,
        )
        database.memoryDao().upsert(localEntity)
        return Result.success(localEntity)
    }

    suspend fun confirmCandidate(entity: PersonalMemoryEntity): Result<PersonalMemoryEntity> = runCatching {
        val now = System.currentTimeMillis()
        if (entity.source == "server" && isServerLinked()) {
            val res = api.confirmMemoryCandidate(
                id = entity.id,
                body = ConfirmMemoryCandidateRequestDto(revision = entity.revision),
            )
            if (!res.isSuccessful) {
                val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                throw IllegalStateException(err?.message ?: "确认记忆候选失败（HTTP ${res.code()}）")
            }
            val updated = res.body()?.memory?.toEntity()
                ?: entity.copy(status = "active", enabled = true, revision = entity.revision + 1, updatedAt = now)
            database.memoryDao().upsert(updated)
            updated
        } else {
            val updated = entity.copy(
                status = "active",
                enabled = true,
                revision = entity.revision + 1,
                updatedAt = now,
            )
            database.memoryDao().upsert(updated)
            updated
        }
    }

    suspend fun rejectCandidate(entity: PersonalMemoryEntity): Result<Unit> = runCatching {
        if (entity.source == "server" && isServerLinked()) {
            val res = api.rejectMemoryCandidate(
                id = entity.id,
                body = RevisionBodyRequestDto(revision = entity.revision),
            )
            if (!res.isSuccessful && res.code() != 404) {
                val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                throw IllegalStateException(err?.message ?: "拒绝记忆候选失败（HTTP ${res.code()}）")
            }
        }
        database.memoryDao().deleteById(entity.id)
    }

    suspend fun toggleEnabled(entity: PersonalMemoryEntity): Result<PersonalMemoryEntity> = runCatching {
        val targetEnable = !(entity.status == "active" && entity.enabled)
        val now = System.currentTimeMillis()
        if (entity.source == "server" && isServerLinked()) {
            val res = if (targetEnable) {
                api.enableMemory(entity.id, RevisionBodyRequestDto(entity.revision))
            } else {
                api.disableMemory(entity.id, RevisionBodyRequestDto(entity.revision))
            }
            if (!res.isSuccessful) {
                val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                throw IllegalStateException(err?.message ?: "切换记忆状态失败（HTTP ${res.code()}）")
            }
            val updated = res.body()?.memory?.toEntity()
                ?: entity.copy(
                    status = if (targetEnable) "active" else "disabled",
                    enabled = targetEnable,
                    revision = entity.revision + 1,
                    updatedAt = now,
                )
            database.memoryDao().upsert(updated)
            updated
        } else {
            val updated = entity.copy(
                status = if (targetEnable) "active" else "disabled",
                enabled = targetEnable,
                revision = entity.revision + 1,
                updatedAt = now,
            )
            database.memoryDao().upsert(updated)
            updated
        }
    }

    suspend fun deleteMemory(entity: PersonalMemoryEntity): Result<Unit> = runCatching {
        if (entity.source == "server" && isServerLinked()) {
            val res = api.deleteMemory(entity.id, RevisionBodyRequestDto(entity.revision))
            if (!res.isSuccessful && res.code() != 404) {
                val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                throw IllegalStateException(err?.message ?: "删除个人记忆失败（HTTP ${res.code()}）")
            }
        }
        database.memoryDao().deleteById(entity.id)
    }

    companion object {
        fun buildMemoryPromptBlock(memories: List<PersonalMemoryEntity>): String {
            val active = memories.filter { it.status == "active" && it.enabled && it.content.isNotBlank() }.take(12)
            if (active.isEmpty()) return ""
            return buildString {
                appendLine("【用户已确认启用的个人长期记忆（仅作参考，请勿擅自篡改）】")
                active.forEach { m ->
                    val label = MemoryKind.fromKey(m.kind).label
                    val prefix = if (!m.title.isNullOrBlank()) "[$label·${m.title}] " else "[$label] "
                    appendLine("- $prefix${m.content.take(180)}")
                }
            }.trim()
        }
    }
}

private fun PersonalMemoryDto.toEntity(): PersonalMemoryEntity {
    val normalizedStatus = when {
        status == "candidate" -> "candidate"
        status == "disabled" || !enabled -> "disabled"
        else -> "active"
    }
    val now = System.currentTimeMillis()
    return PersonalMemoryEntity(
        id = id,
        kind = kind.ifBlank { "preference" },
        title = title,
        content = content,
        status = normalizedStatus,
        source = "server",
        sourceRef = sourceRef,
        enabled = normalizedStatus == "active" && enabled,
        revision = revision,
        createdAt = if (createdAt > 0L) createdAt else now,
        updatedAt = if (updatedAt > 0L) updatedAt else now,
    )
}
