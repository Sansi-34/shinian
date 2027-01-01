package com.shinian.app.data.repository

import com.shinian.app.core.preferences.AiEngineMode
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.CompanionConversationEntity
import com.shinian.app.data.local.CompanionMessageEntity
import com.shinian.app.data.local.ShinianDatabase
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.AssistCaptureDoneDto
import com.shinian.app.data.remote.AssistCaptureRequest
import com.shinian.app.data.remote.AssistHistoryEntryDto
import com.shinian.app.data.remote.CommitDailyPlanItemDto
import com.shinian.app.data.remote.CommitDailyPlanRequestDto
import com.shinian.app.data.remote.CommitDailyPlanRequirementDto
import com.shinian.app.data.remote.CommitDailyPlanResultDto
import com.shinian.app.data.remote.CommitDailyPlanSkippedDto
import com.shinian.app.data.remote.ConversationDto
import com.shinian.app.data.remote.ConversationMessageDto
import com.shinian.app.data.remote.CreateConversationRequestDto
import com.shinian.app.data.remote.DailyPlanItemDto
import com.shinian.app.data.remote.DailyPlanProposalDto
import com.shinian.app.data.remote.DailyPlanRequirementDto
import com.shinian.app.data.remote.ProposeDailyPlanRequestDto
import com.shinian.app.data.remote.RevisionBodyRequestDto
import com.shinian.app.data.remote.SaveServerAiSettingsRequest
import com.shinian.app.data.remote.SendConversationMessageRequestDto
import com.shinian.app.data.remote.ServerAiSettingsResponse
import com.shinian.app.data.remote.ShinianApiService
import com.shinian.app.data.remote.UpdateConversationRequestDto
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.withContext
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.time.LocalDate
import java.util.UUID

data class AiProviderPreset(
    val id: String,
    val label: String,
    val baseUrl: String,
    val defaultModel: String,
    val apiKeyOptional: Boolean = false,
)

val AI_PROVIDER_PRESETS = listOf(
    AiProviderPreset("deepseek", "DeepSeek", "https://api.deepseek.com/v1", "deepseek-chat"),
    AiProviderPreset("openai", "OpenAI", "https://api.openai.com/v1", "gpt-4o-mini"),
    AiProviderPreset("qwen", "通义千问", "https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus"),
    AiProviderPreset("siliconflow", "硅基流动", "https://api.siliconflow.cn/v1", "Qwen/Qwen2.5-7B-Instruct"),
    AiProviderPreset("zhipu", "智谱 GLM", "https://open.bigmodel.cn/api/paas/v4", "glm-4-flash"),
    AiProviderPreset("ollama", "本地 Ollama", "http://192.168.1.10:11434/v1", "qwen2.5:7b", apiKeyOptional = true),
)

sealed class CompanionStreamEvent {
    data class Started(val modelId: String, val configName: String) : CompanionStreamEvent()
    data class Delta(val text: String) : CompanionStreamEvent()
    data class Done(val result: AssistCaptureDoneDto) : CompanionStreamEvent()
    data class Error(val message: String, val needConfig: Boolean = false) : CompanionStreamEvent()
}

data class EditableDailyPlanItem(
    val id: String = UUID.randomUUID().toString(),
    val title: String,
    val bucket: String = "morning",
    val priority: String = "P1",
    val estimatedMinutes: Int = 45,
    val why: String = "",
    val startTime: String = "",
    val endTime: String = "",
    val addToSchedule: Boolean = true,
)

/**
 * AI 成长伙伴引擎（双模式严格隔离 + 持久化多会话 + 自然语言排日程 + 长期记忆授权）：
 * 1. 手机直连自定义 API（OpenAI 兼容 `/chat/completions` 流式 SSE）：
 *    - 支持用户配置任意 API 网址、Key（Android Keystore AES-256-GCM 加密）与 Model ID；
 *    - 离线/独立手机模式同样完整支持多会话本地持久化、自然语言日程规划与长期记忆注入控制；
 * 2. 复用拾念服务端 AI（`/api/conversations*`、`/api/ai/daily-plan/propose`、`/api/daily-plan/commit`）：
 *    - 联机登录时复用电脑/服务端已配置模型、持久化连续对话与长期记忆。
 *
 * 无论哪种模式，涉及写入正式念头、行动、日程或长期记忆时，均须展示可编辑确认弹窗由用户审核后落盘。
 */
class CompanionRepository(
    private val database: ShinianDatabase,
    private val preferences: AppPreferences,
    private val shinianHttpClient: OkHttpClient,
    private val directAiHttpClient: OkHttpClient,
    private val api: ShinianApiService,
) {
    // ==================== 持久化多会话管理 ====================

    fun observeConversations(): Flow<List<CompanionConversationEntity>> =
        database.companionDao().observeConversations()

    fun observeMessages(conversationId: String): Flow<List<CompanionMessageEntity>> =
        database.companionDao().observeMessages(conversationId)

    suspend fun getAllConversationsOnce(): List<CompanionConversationEntity> =
        database.companionDao().getAllConversationsOnce()

    suspend fun getMessagesOnce(conversationId: String): List<CompanionMessageEntity> =
        database.companionDao().getMessagesOnce(conversationId)

    private suspend fun isServerLinked(): Boolean {
        val s = preferences.getSettingsSnapshot()
        return s.appMode == AppMode.LINKED && s.serverUrl.isNotBlank() && s.isLoggedIn
    }

    /**
     * 刷新服务端持久化会话列表并合并至本地 Room（严格保留本地直连会话不被覆盖）。
     */
    suspend fun refreshConversationsFromRemote(): Result<Unit> {
        if (!isServerLinked()) return Result.success(Unit)
        return runCatching {
            val res = api.listConversations(status = "active", limit = 30)
            if (!res.isSuccessful) {
                val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                throw IllegalStateException(err?.message ?: "获取服务端历史对话失败（HTTP ${res.code()}）")
            }
            val remoteList = res.body()?.items.orEmpty()
            if (remoteList.isNotEmpty()) {
                val entities = remoteList.map { dto ->
                    val existing = database.companionDao().getConversationById(dto.id)
                    dto.toEntity(existing?.lastMessagePreview.orEmpty())
                }
                database.companionDao().upsertConversations(entities)
            }
        }
    }

    /**
     * 拉取单个服务端会话的完整历史消息并持久化到本地。
     */
    suspend fun syncConversationMessages(conversationId: String): Result<Unit> {
        val conv = database.companionDao().getConversationById(conversationId) ?: return Result.success(Unit)
        if (conv.source != "server" || !isServerLinked()) return Result.success(Unit)
        return runCatching {
            val res = api.getConversation(conversationId, limit = 60)
            if (!res.isSuccessful) return@runCatching
            val detail = res.body() ?: return@runCatching
            val msgs = detail.messages.items
                .filter { it.role == "user" || it.role == "assistant" }
                .map { it.toEntity(conversationId) }
            if (msgs.isNotEmpty()) {
                database.companionDao().upsertMessages(msgs)
                val preview = msgs.lastOrNull()?.content?.replace(Regex("\\s+"), " ")?.take(48).orEmpty()
                database.companionDao().upsertConversation(detail.conversation.toEntity(preview))
            }
        }
    }

    /**
     * 创建新持久化会话：在服务端 AI 且已登录模式下优先创建服务端会话，否则创建本地持久化会话。
     */
    suspend fun createConversation(initialTitle: String = "新对话"): CompanionConversationEntity {
        val settings = preferences.getSettingsSnapshot()
        val now = System.currentTimeMillis()
        val title = initialTitle.trim().ifBlank { "新对话" }.take(32)

        if (settings.aiEngineMode == AiEngineMode.SERVER_PROXY && isServerLinked()) {
            val remote = runCatching {
                val res = api.createConversation(
                    CreateConversationRequestDto(
                        title = if (title == "新对话") null else title,
                        setActive = true,
                        operationId = "m_conv_${UUID.randomUUID().toString().take(12)}",
                    )
                )
                if (res.isSuccessful) res.body()?.conversation?.toEntity("") else null
            }.getOrNull()
            if (remote != null) {
                database.companionDao().upsertConversation(remote)
                return remote
            }
        }

        val local = CompanionConversationEntity(
            id = "local_conv_${UUID.randomUUID().toString().replace("-", "").take(16)}",
            title = title,
            source = "local",
            serverRevision = 1,
            modelLabel = settings.aiModelId.ifBlank { null },
            messageCount = 0,
            lastMessagePreview = "",
            createdAt = now,
            updatedAt = now,
        )
        database.companionDao().upsertConversation(local)
        return local
    }

    suspend fun renameConversation(conversationId: String, rawTitle: String): Result<CompanionConversationEntity> {
        val newTitle = rawTitle.trim().take(48)
        if (newTitle.isEmpty()) return Result.failure(IllegalArgumentException("会话标题不能为空"))
        val existing = database.companionDao().getConversationById(conversationId)
            ?: return Result.failure(IllegalStateException("会话不存在"))
        val now = System.currentTimeMillis()
        return runCatching {
            if (existing.source == "server" && isServerLinked()) {
                val res = api.updateConversation(
                    id = conversationId,
                    body = UpdateConversationRequestDto(revision = existing.serverRevision, title = newTitle),
                )
                if (res.isSuccessful) {
                    val updated = res.body()?.conversation?.toEntity(existing.lastMessagePreview)
                        ?: existing.copy(title = newTitle, serverRevision = existing.serverRevision + 1, updatedAt = now)
                    database.companionDao().upsertConversation(updated)
                    return@runCatching updated
                }
            }
            val updated = existing.copy(title = newTitle, updatedAt = now)
            database.companionDao().upsertConversation(updated)
            updated
        }
    }

    suspend fun deleteConversation(conversationId: String): Result<Unit> = runCatching {
        val existing = database.companionDao().getConversationById(conversationId)
        if (existing != null && existing.source == "server" && isServerLinked()) {
            val res = api.deleteConversation(
                id = conversationId,
                body = RevisionBodyRequestDto(revision = existing.serverRevision),
            )
            if (!res.isSuccessful && res.code() != 404) {
                val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                throw IllegalStateException(err?.message ?: "删除服务端会话失败（HTTP ${res.code()}）")
            }
        }
        database.companionDao().deleteMessagesByConversation(conversationId)
        database.companionDao().deleteConversationById(conversationId)
    }

    /**
     * 持久化流式对话：
     * - 自动将用户消息与流式完成后的助手消息持久化到本地 Room；
     * - 若为服务端持久会话则走 `/api/conversations/{id}/messages/stream`，否则走直连或 `/api/ai/assist-capture/stream`。
     */
    fun streamConversationTurn(
        conversationId: String,
        message: String,
        useMemory: Boolean,
    ): Flow<CompanionStreamEvent> = flow {
        val cleanText = message.trim()
        val settings = preferences.getSettingsSnapshot()
        val effectiveUseMemory = settings.longTermMemoryEnabled && useMemory
        val now = System.currentTimeMillis()

        val conv = database.companionDao().getConversationById(conversationId)
            ?: CompanionConversationEntity(
                id = conversationId,
                title = buildAutoConversationTitle(cleanText),
                source = "local",
                createdAt = now,
                updatedAt = now,
            ).also { database.companionDao().upsertConversation(it) }

        val priorMessages = database.companionDao().getMessagesOnce(conversationId)
        val history = priorMessages
            .filter { it.status == "complete" && it.content.isNotBlank() }
            .takeLast(10)
            .map { AssistHistoryEntryDto(role = it.role, text = it.content) }

        val nextSeq = database.companionDao().getMaxSeq(conversationId) + 1
        val userMsg = CompanionMessageEntity(
            id = "m_u_${UUID.randomUUID().toString().replace("-", "").take(14)}",
            conversationId = conversationId,
            seq = nextSeq,
            role = "user",
            content = cleanText,
            status = "complete",
            createdAt = now,
        )
        val assistantMsgId = "m_a_${UUID.randomUUID().toString().replace("-", "").take(14)}"
        val assistantPlaceholder = CompanionMessageEntity(
            id = assistantMsgId,
            conversationId = conversationId,
            seq = nextSeq + 1,
            role = "assistant",
            content = "",
            status = "streaming",
            createdAt = now + 1,
        )

        val autoTitle = if (conv.messageCount == 0 && (conv.title == "新对话" || conv.title.isBlank())) {
            buildAutoConversationTitle(cleanText)
        } else {
            conv.title
        }
        database.companionDao().upsertMessage(userMsg)
        database.companionDao().upsertMessage(assistantPlaceholder)
        database.companionDao().upsertConversation(
            conv.copy(
                title = autoTitle,
                messageCount = priorMessages.size + 1,
                lastMessagePreview = cleanText.replace(Regex("\\s+"), " ").take(48),
                updatedAt = now,
            )
        )

        val streamSource: Flow<CompanionStreamEvent> = if (
            settings.aiEngineMode == AiEngineMode.SERVER_PROXY &&
            conv.source == "server" &&
            isServerLinked()
        ) {
            streamViaServerConversation(
                conversationId = conversationId,
                message = cleanText,
                useMemory = effectiveUseMemory,
                fallbackHistory = history,
                settings = settings,
            )
        } else if (settings.aiEngineMode == AiEngineMode.DIRECT_API) {
            streamViaDirectApi(
                configName = settings.aiConfigName,
                rawBaseUrl = settings.aiApiBaseUrl,
                modelId = settings.aiModelId,
                injectLocalContext = settings.aiInjectLocalContext,
                useMemory = effectiveUseMemory,
                persona = settings.persona,
                message = cleanText,
                history = history,
            )
        } else {
            streamViaShinianServer(settings, cleanText, history, effectiveUseMemory)
        }

        val acc = StringBuilder()
        var modelLabel: String? = null
        var lastFlushedMs = 0L

        streamSource.collect { event ->
            when (event) {
                is CompanionStreamEvent.Started -> {
                    modelLabel = listOf(event.configName, event.modelId).filter { it.isNotBlank() }.joinToString(" · ")
                    emit(event)
                }
                is CompanionStreamEvent.Delta -> {
                    acc.append(event.text)
                    val tick = System.currentTimeMillis()
                    if (tick - lastFlushedMs >= 160L) {
                        lastFlushedMs = tick
                        database.companionDao().upsertMessage(
                            assistantPlaceholder.copy(
                                content = acc.toString(),
                                modelInfo = modelLabel,
                                status = "streaming",
                            )
                        )
                    }
                    emit(event)
                }
                is CompanionStreamEvent.Done -> {
                    val finalReply = event.result.reply.ifBlank { acc.toString() }
                    val finalModel = listOf(event.result.configName, event.result.modelId)
                        .filter { it.isNotBlank() }
                        .joinToString(" · ")
                        .ifBlank { modelLabel.orEmpty() }
                        .ifBlank { null }
                    val doneAt = System.currentTimeMillis()
                    database.companionDao().upsertMessage(
                        assistantPlaceholder.copy(
                            content = finalReply,
                            modelInfo = finalModel,
                            status = "complete",
                        )
                    )
                    val latestConv = database.companionDao().getConversationById(conversationId) ?: conv
                    database.companionDao().upsertConversation(
                        latestConv.copy(
                            title = autoTitle,
                            modelLabel = finalModel ?: latestConv.modelLabel,
                            messageCount = database.companionDao().getMessagesOnce(conversationId).size,
                            lastMessagePreview = finalReply.replace(Regex("\\s+"), " ").take(48),
                            updatedAt = doneAt,
                        )
                    )
                    emit(event)
                }
                is CompanionStreamEvent.Error -> {
                    if (acc.isBlank()) {
                        database.companionDao().deleteMessageById(assistantMsgId)
                    } else {
                        database.companionDao().upsertMessage(
                            assistantPlaceholder.copy(
                                content = acc.toString(),
                                modelInfo = modelLabel,
                                status = "interrupted",
                            )
                        )
                    }
                    emit(event)
                }
            }
        }
    }.flowOn(Dispatchers.IO)

    // ==================== 自然语言日程规划确认流 ====================

    /**
     * 生成今日时段优先级规划草案（严格返回草案，绝不静默写入日程）：
     * - 服务端模式且已登录：直连 `POST /api/ai/daily-plan/propose`；
     * - 手机直连 API 模式：结合今日已有日程 + 未完成行动 + 个人作息专注时长 + 已启用长期记忆生成同构草案。
     */
    suspend fun proposeDailyPlan(
        conversationId: String?,
        promptText: String,
        assistantReply: String? = null,
        useMemory: Boolean = true,
    ): Result<DailyPlanProposalDto> = withContext(Dispatchers.IO) {
        val settings = preferences.getSettingsSnapshot()
        val effectiveUseMemory = settings.longTermMemoryEnabled && useMemory
        val zone = DateTimeUtils.systemZoneId()
        val today = DateTimeUtils.todayDate(zone)
        val dateKey = DateTimeUtils.toDateKey(today)
        val weekday = DateTimeUtils.weekdayCn(today)
        val tz = zone.id

        if (settings.aiEngineMode == AiEngineMode.SERVER_PROXY && isServerLinked()) {
            return@withContext runCatching {
                val conv = conversationId?.let { database.companionDao().getConversationById(it) }
                val res = api.proposeDailyPlan(
                    ProposeDailyPlanRequestDto(
                        conversationId = if (conv?.source == "server") conv.id else null,
                        text = promptText.trim().ifBlank { null },
                        userPrompt = promptText.trim().ifBlank { null },
                        assistantReply = assistantReply?.trim()?.ifBlank { null },
                        timezone = tz,
                        useMemory = effectiveUseMemory,
                    )
                )
                if (!res.isSuccessful) {
                    val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                    throw IllegalStateException(err?.message ?: "生成今日规划失败（HTTP ${res.code()}）")
                }
                res.body() ?: throw IllegalStateException("服务端规划响应为空")
            }
        }

        // 手机直连 API 模式
        runCatching {
            val base = AppPreferences.normalizeAiApiBaseUrl(settings.aiApiBaseUrl)
            val modelId = settings.aiModelId.trim()
            if (base.isBlank() || modelId.isBlank()) {
                throw IllegalStateException("请先在「模型与语音」中配置大模型 API 网址与模型名称，再使用智能排日程。")
            }
            val apiKey = preferences.getDecryptedAiApiKey()
            val dayStart = DateTimeUtils.dayStartMs(today, zone)
            val dayEnd = DateTimeUtils.dayEndMs(today, zone)
            val todaySchedules = ScheduleRepository.expandOccurrences(
                database.scheduleDao().getActiveInRangeOnce(dayStart, dayEnd),
                dayStart,
                dayEnd,
            )
            val activeAttempts = database.attemptDao().getAllOnce()
                .filter { it.state == "in_progress" || it.state == "todo" }
                .take(8)
            val memoryBlock = if (effectiveUseMemory) {
                MemoryRepository.buildMemoryPromptBlock(database.memoryDao().getActiveEnabledOnce())
            } else ""

            val systemPrompt = buildString {
                appendLine("你是拾念 SHINIAN 的今日时段规划助手。请严格输出一个合法 JSON 对象，不要包含额外解释文字。")
                appendLine("JSON 结构：")
                appendLine("""{"summary":"今日规划一句话摘要","requirements":[{"title":"核心目标","detail":"说明","priority":"P0"}],"items":[{"title":"具体行动标题","bucket":"morning|afternoon|evening|later","priority":"P0|P1|P2","estimatedMinutes":45,"why":"安排理由","suggestedStartTime":"09:30","suggestedEndTime":"10:15","scheduleByDefault":true}]}""")
                appendLine("规划规则：")
                appendLine("- 严格避开下方「今日已有日程」的时间段，绝不制造重叠冲突；")
                appendLine("- 参考用户作息（${settings.persona.chronotype.label}，${settings.persona.chronotype.subtitle}）与习惯专注块（${settings.persona.focusDurationMinutes} 分钟）；")
                appendLine("- 给出 2 到 5 条高杠杆、可执行、节奏克制的时段安排，时间格式严格用 HH:mm（24 小时制）。")
                if (memoryBlock.isNotBlank()) {
                    appendLine()
                    appendLine(memoryBlock)
                }
            }

            val userPrompt = buildString {
                appendLine("今天是 $dateKey（$weekday，时区 $tz）。")
                if (todaySchedules.isNotEmpty()) {
                    appendLine("今日已有日程（必须避开）：")
                    todaySchedules.forEach { occ ->
                        appendLine("- ${DateTimeUtils.formatHm(occ.startsAt)}-${DateTimeUtils.formatHm(occ.endsAt)} ${occ.schedule.title}")
                    }
                } else {
                    appendLine("今日暂无已排日程。")
                }
                if (activeAttempts.isNotEmpty()) {
                    appendLine("待推进行动池：")
                    activeAttempts.forEach { a -> appendLine("- [${a.state}] ${a.step}") }
                }
                if (promptText.isNotBlank()) {
                    appendLine("用户本轮规划需求：${promptText.trim()}")
                }
                if (!assistantReply.isNullOrBlank()) {
                    appendLine("刚才的对话建议参考：${assistantReply.trim().take(1200)}")
                }
            }

            val payload = buildJsonObject {
                put("model", modelId)
                put("stream", false)
                put("temperature", 0.3)
                put("messages", buildJsonArray {
                    add(buildJsonObject {
                        put("role", "system")
                        put("content", systemPrompt)
                    })
                    add(buildJsonObject {
                        put("role", "user")
                        put("content", userPrompt)
                    })
                })
            }.toString()

            val startMs = System.currentTimeMillis()
            val endpoint = buildEndpointUrl(base, "chat/completions")
            val reqBuilder = Request.Builder()
                .url(endpoint)
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .header("Accept", "application/json")
            if (!apiKey.isNullOrBlank()) {
                reqBuilder.header("Authorization", "Bearer $apiKey")
            }

            directAiHttpClient.newCall(reqBuilder.build()).execute().use { res ->
                val elapsed = System.currentTimeMillis() - startMs
                val bodyStr = res.body?.string().orEmpty()
                if (!res.isSuccessful) {
                    throw IllegalStateException(parseOpenAiError(bodyStr, res.code))
                }
                val content = ApiClientFactory.json.parseToJsonElement(bodyStr).jsonObject["choices"]
                    ?.jsonArray?.firstOrNull()?.jsonObject?.get("message")
                    ?.jsonObject?.get("content")?.jsonPrimitive?.content.orEmpty()
                parseDailyPlanProposalJson(
                    rawContent = content,
                    dateKey = dateKey,
                    weekday = weekday,
                    timezone = tz,
                    modelId = modelId,
                    durationMs = elapsed,
                    defaultFocusMinutes = settings.persona.focusDurationMinutes,
                )
            }
        }
    }

    /**
     * 仅在用户审核确认后落盘今日规划：
     * - 联动未开同步且走服务端 AI：调用 `/api/daily-plan/commit` 并刷新本地日程与念头；
     * - 其余模式（离线 / 直连 API / 开启多端增量同步）：通过 CaptureRepository + ScheduleRepository 统一落盘，确保走 0.1.6 安全队列与原生提醒。
     */
    suspend fun commitDailyPlan(
        proposal: DailyPlanProposalDto,
        items: List<EditableDailyPlanItem>,
        captureRepository: CaptureRepository,
        scheduleRepository: ScheduleRepository,
    ): Result<CommitDailyPlanResultDto> {
        val validItems = items.filter { it.title.trim().isNotEmpty() }
        if (validItems.isEmpty()) {
            return Result.failure(IllegalArgumentException("请至少保留一项规划安排"))
        }
        val settings = preferences.getSettingsSnapshot()
        val zone = DateTimeUtils.systemZoneId()
        val targetDate = runCatching { LocalDate.parse(proposal.dateKey) }.getOrElse { DateTimeUtils.todayDate(zone) }
        val dateKey = DateTimeUtils.toDateKey(targetDate)
        val opId = "m_dplan_${UUID.randomUUID().toString().replace("-", "").take(16)}"

        if (settings.aiEngineMode == AiEngineMode.SERVER_PROXY && isServerLinked() && !settings.syncEnabled) {
            val remoteRes = runCatching {
                val res = api.commitDailyPlan(
                    CommitDailyPlanRequestDto(
                        operationId = opId,
                        dateKey = dateKey,
                        timezone = proposal.timezone.ifBlank { zone.id },
                        summary = proposal.summary.ifBlank { null },
                        requirements = proposal.requirements.map {
                            CommitDailyPlanRequirementDto(it.title, it.detail.ifBlank { null }, it.priority)
                        },
                        items = validItems.map { item ->
                            CommitDailyPlanItemDto(
                                title = item.title.trim(),
                                bucket = item.bucket,
                                priority = item.priority,
                                estimatedMinutes = item.estimatedMinutes,
                                why = item.why.ifBlank { null },
                                addToSchedule = item.addToSchedule && isValidHm(item.startTime) && isValidHm(item.endTime),
                                startTime = item.startTime.trim().ifBlank { null },
                                endTime = item.endTime.trim().ifBlank { null },
                            )
                        },
                    )
                )
                if (!res.isSuccessful) {
                    val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
                    throw IllegalStateException(err?.message ?: "写入今日规划失败（HTTP ${res.code()}）")
                }
                res.body() ?: throw IllegalStateException("服务端规划提交返回为空")
            }
            if (remoteRes.isSuccess) {
                runCatching {
                    scheduleRepository.refreshRangeFromRemote(targetDate.minusDays(1), targetDate.plusDays(2))
                    captureRepository.refreshFromRemote()
                }
                return remoteRes
            }
        }

        return runCatching {
            val summaryText = buildString {
                appendLine("【今日时段规划 · $dateKey】")
                if (proposal.summary.isNotBlank()) appendLine(proposal.summary.trim())
                validItems.forEach { item ->
                    val slot = if (item.addToSchedule && isValidHm(item.startTime) && isValidHm(item.endTime)) {
                        " (${item.startTime}-${item.endTime})"
                    } else ""
                    appendLine("- [${item.priority}] ${item.title.trim()}$slot")
                }
            }.trim()

            val capture = captureRepository.createCapture(summaryText).getOrThrow()
            var scheduledCount = 0
            val skipped = mutableListOf<CommitDailyPlanSkippedDto>()

            validItems.forEach { item ->
                val cleanTitle = item.title.trim()
                captureRepository.createAttempt(
                    step = cleanTitle,
                    captureId = capture.id,
                    state = "todo",
                )
                if (item.addToSchedule) {
                    if (isValidHm(item.startTime) && isValidHm(item.endTime)) {
                        val schRes = scheduleRepository.createStandaloneSchedule(
                            title = cleanTitle,
                            category = ScheduleCategory.PRACTICE,
                            date = targetDate,
                            startHm = item.startTime.trim(),
                            endHm = item.endTime.trim(),
                            note = item.why.trim().ifBlank { null },
                            confirmOverlap = true,
                        )
                        if (schRes.isSuccess) {
                            scheduledCount++
                        } else {
                            skipped.add(
                                CommitDailyPlanSkippedDto(
                                    title = cleanTitle,
                                    reason = schRes.exceptionOrNull()?.message ?: "时间段无效",
                                )
                            )
                        }
                    } else {
                        skipped.add(CommitDailyPlanSkippedDto(title = cleanTitle, reason = "未填写有效起止时间"))
                    }
                }
            }

            CommitDailyPlanResultDto(
                captureId = capture.id,
                scheduledCount = scheduledCount,
                skippedSchedules = skipped,
            )
        }
    }

    // ==================== 模型配置与连接测试（保持向后兼容） ====================

    suspend fun saveAiConfig(
        engineMode: AiEngineMode,
        configName: String,
        rawBaseUrl: String,
        modelId: String,
        rawApiKey: String?,
        injectLocalContext: Boolean,
    ): Result<String> {
        val cleanBase = AppPreferences.normalizeAiApiBaseUrl(rawBaseUrl)
        if (engineMode == AiEngineMode.DIRECT_API) {
            if (cleanBase.isBlank() || cleanBase.toHttpUrlOrNull() == null) {
                return Result.failure(IllegalArgumentException("请输入有效的 API 网址，例如 https://api.deepseek.com/v1"))
            }
            if (modelId.isBlank()) {
                return Result.failure(IllegalArgumentException("请填写模型名称（Model ID），或先点击「获取模型」选取"))
            }
        }
        preferences.saveDirectAiConfig(
            engineMode = engineMode,
            configName = configName,
            rawBaseUrl = cleanBase,
            modelId = modelId,
            rawApiKey = rawApiKey,
            injectLocalContext = injectLocalContext,
        )
        return Result.success(
            if (engineMode == AiEngineMode.DIRECT_API) {
                "已保存直连模型配置（${modelId.trim()}），API Key 已通过 Android Keystore 加密存储"
            } else {
                "已切换为复用拾念服务端 AI 模式"
            }
        )
    }

    suspend fun discoverDirectModels(rawBaseUrl: String, rawApiKeyInput: String?): Result<List<String>> =
        withContext(Dispatchers.IO) {
            runCatching {
                val base = AppPreferences.normalizeAiApiBaseUrl(rawBaseUrl)
                if (base.isBlank() || base.toHttpUrlOrNull() == null) {
                    throw IllegalArgumentException("请先填写有效的 API 网址，例如 https://api.deepseek.com/v1")
                }
                val effectiveKey = resolveApiKey(rawApiKeyInput)
                val url = buildEndpointUrl(base, "models")
                val reqBuilder = Request.Builder()
                    .url(url)
                    .get()
                    .header("Accept", "application/json")
                if (!effectiveKey.isNullOrBlank()) {
                    reqBuilder.header("Authorization", "Bearer $effectiveKey")
                }

                directAiHttpClient.newCall(reqBuilder.build()).execute().use { res ->
                    val bodyStr = res.body?.string().orEmpty()
                    if (!res.isSuccessful) {
                        throw IllegalStateException(parseOpenAiError(bodyStr, res.code))
                    }
                    val root = ApiClientFactory.json.parseToJsonElement(bodyStr).jsonObject
                    val list = root["data"]?.jsonArray.orEmpty()
                        .mapNotNull { el -> el.jsonObject["id"]?.jsonPrimitive?.content?.trim() }
                        .filter { it.isNotEmpty() }
                        .distinct()
                        .sorted()
                    if (list.isEmpty()) {
                        throw IllegalStateException("接口返回成功，但未包含可用模型列表，请手动输入 Model ID。")
                    }
                    list
                }
            }
        }

    suspend fun testDirectConnection(
        rawBaseUrl: String,
        modelId: String,
        rawApiKeyInput: String?,
    ): Result<String> = withContext(Dispatchers.IO) {
        runCatching {
            val base = AppPreferences.normalizeAiApiBaseUrl(rawBaseUrl)
            if (base.isBlank() || base.toHttpUrlOrNull() == null) {
                throw IllegalArgumentException("请输入有效的 API 网址")
            }
            val cleanModel = modelId.trim()
            if (cleanModel.isEmpty()) {
                throw IllegalArgumentException("请先填写模型名称（Model ID）")
            }
            val effectiveKey = resolveApiKey(rawApiKeyInput)
            val endpoint = buildEndpointUrl(base, "chat/completions")
            val payload = buildJsonObject {
                put("model", cleanModel)
                put("stream", false)
                put("max_tokens", 24)
                put("messages", buildJsonArray {
                    add(buildJsonObject {
                        put("role", "user")
                        put("content", "请仅回复：连接正常")
                    })
                })
            }.toString()

            val startMs = System.currentTimeMillis()
            val reqBuilder = Request.Builder()
                .url(endpoint)
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .header("Accept", "application/json")
            if (!effectiveKey.isNullOrBlank()) {
                reqBuilder.header("Authorization", "Bearer $effectiveKey")
            }

            directAiHttpClient.newCall(reqBuilder.build()).execute().use { res ->
                val elapsed = System.currentTimeMillis() - startMs
                val bodyStr = res.body?.string().orEmpty()
                if (!res.isSuccessful) {
                    throw IllegalStateException(parseOpenAiError(bodyStr, res.code))
                }
                val root = runCatching { ApiClientFactory.json.parseToJsonElement(bodyStr).jsonObject }.getOrNull()
                val reply = root?.get("choices")?.jsonArray?.firstOrNull()
                    ?.jsonObject?.get("message")?.jsonObject?.get("content")?.jsonPrimitive?.content
                    ?.trim()?.take(40).orEmpty()
                "连接成功（${elapsed} ms）· 模型 $cleanModel 已就绪" +
                    if (reply.isNotBlank()) "：$reply" else ""
            }
        }
    }

    suspend fun fetchServerAiSettings(): Result<ServerAiSettingsResponse> = runCatching {
        val res = api.getServerAiSettings()
        if (!res.isSuccessful) {
            val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
            throw IllegalStateException(err?.message ?: "获取服务端 AI 配置失败（HTTP ${res.code()}）")
        }
        res.body() ?: throw IllegalStateException("服务端 AI 配置响应为空")
    }

    suspend fun pushConfigToServerAi(
        configName: String,
        rawBaseUrl: String,
        modelId: String,
        rawApiKey: String?,
    ): Result<ServerAiSettingsResponse> = runCatching {
        val base = AppPreferences.normalizeAiApiBaseUrl(rawBaseUrl)
        val allowLocal = base.contains("localhost", true) ||
            base.contains("127.0.0.1") ||
            base.contains("192.168.") ||
            base.contains("10.")
        val res = api.saveServerAiSettings(
            SaveServerAiSettingsRequest(
                name = configName.trim().ifBlank { "手机端配置" },
                baseUrl = base,
                modelId = modelId.trim(),
                apiKey = rawApiKey?.trim()?.ifBlank { null },
                enabled = true,
                allowLocal = allowLocal,
            )
        )
        if (!res.isSuccessful) {
            val err = ApiClientFactory.parseErrorBody(res.errorBody()?.string())
            throw IllegalStateException(err?.message ?: "同步保存至拾念服务端失败（HTTP ${res.code()}）")
        }
        res.body() ?: throw IllegalStateException("服务端响应为空")
    }

    fun streamAssistCapture(
        message: String,
        history: List<AssistHistoryEntryDto>,
        useMemory: Boolean = false,
    ): Flow<CompanionStreamEvent> = flow {
        val settings = preferences.getSettingsSnapshot()
        val effectiveUseMemory = settings.longTermMemoryEnabled && useMemory
        if (settings.aiEngineMode == AiEngineMode.DIRECT_API) {
            streamViaDirectApi(
                configName = settings.aiConfigName,
                rawBaseUrl = settings.aiApiBaseUrl,
                modelId = settings.aiModelId,
                injectLocalContext = settings.aiInjectLocalContext,
                useMemory = effectiveUseMemory,
                persona = settings.persona,
                message = message,
                history = history,
            ).collect { emit(it) }
        } else {
            streamViaShinianServer(settings, message, history, effectiveUseMemory)
                .collect { emit(it) }
        }
    }.flowOn(Dispatchers.IO)

    // ==================== 内部流式传输实现 ====================

    private fun streamViaServerConversation(
        conversationId: String,
        message: String,
        useMemory: Boolean,
        fallbackHistory: List<AssistHistoryEntryDto>,
        settings: com.shinian.app.core.preferences.UserSettings,
    ): Flow<CompanionStreamEvent> = flow {
        val reqBody = ApiClientFactory.json.encodeToString(
            SendConversationMessageRequestDto(
                input = message.trim(),
                useMemory = useMemory,
                timezone = DateTimeUtils.systemTimezoneId(),
                operationId = "m_turn_${UUID.randomUUID().toString().replace("-", "").take(14)}",
            )
        ).toRequestBody("application/json; charset=utf-8".toMediaType())

        val request = Request.Builder()
            .url("http://localhost/api/conversations/$conversationId/messages/stream")
            .post(reqBody)
            .header("Accept", "text/event-stream")
            .build()

        val response = try {
            shinianHttpClient.newCall(request).execute()
        } catch (e: Exception) {
            emit(CompanionStreamEvent.Error("无法连接到拾念服务端对话接口：${e.message ?: "网络异常"}"))
            return@flow
        }

        // 若旧版服务端尚未提供 /api/conversations/:id/messages/stream，平滑回退到 /api/ai/assist-capture/stream
        if (response.code == 404) {
            response.close()
            streamViaShinianServer(settings, message, fallbackHistory, useMemory).collect { emit(it) }
            return@flow
        }

        response.use { res ->
            if (!res.isSuccessful) {
                val errBody = ApiClientFactory.parseErrorBody(res.body?.string())
                val friendly = when (errBody?.error) {
                    "ai_not_configured" -> "拾念服务端尚未配置 AI 模型，可在右上角配置页直接填写，或切为「手机直连 API」。"
                    "ai_disabled" -> "拾念服务端的 AI 模型功能当前已停用。"
                    else -> errBody?.message ?: "AI 伙伴响应失败（HTTP ${res.code}）"
                }
                emit(CompanionStreamEvent.Error(friendly, needConfig = errBody?.error == "ai_not_configured"))
                return@flow
            }

            val source = res.body?.source()
            if (source == null) {
                emit(CompanionStreamEvent.Error("服务端返回空流"))
                return@flow
            }

            emit(CompanionStreamEvent.Started(modelId = "", configName = "拾念服务端"))
            var currentEvent = "message"
            val dataLines = mutableListOf<String>()
            val acc = StringBuilder()

            fun flushFrame(): CompanionStreamEvent? {
                if (dataLines.isEmpty()) return null
                val rawJson = dataLines.joinToString("\n")
                dataLines.clear()
                return when (currentEvent) {
                    "delta" -> {
                        val obj = runCatching { ApiClientFactory.json.parseToJsonElement(rawJson).jsonObject }.getOrNull()
                        val text = obj?.get("text")?.jsonPrimitive?.content.orEmpty()
                        if (text.isNotEmpty()) {
                            acc.append(text)
                            CompanionStreamEvent.Delta(text)
                        } else null
                    }
                    "done" -> {
                        val obj = runCatching { ApiClientFactory.json.parseToJsonElement(rawJson).jsonObject }.getOrNull()
                        val answer = obj?.get("answer")?.jsonPrimitive?.contentOrNull
                            ?.ifBlank { null }
                            ?: acc.toString()
                        val modelId = obj?.get("modelId")?.jsonPrimitive?.contentOrNull.orEmpty()
                        CompanionStreamEvent.Done(
                            AssistCaptureDoneDto(
                                reply = answer,
                                modelId = modelId,
                                configName = "拾念服务端",
                            )
                        )
                    }
                    "error" -> {
                        val err = ApiClientFactory.parseErrorBody(rawJson)
                        CompanionStreamEvent.Error(err?.message ?: err?.error ?: "流式生成出错")
                    }
                    else -> null
                }
            }

            while (!source.exhausted()) {
                val line = source.readUtf8Line() ?: break
                if (line.isBlank()) {
                    val event = flushFrame()
                    currentEvent = "message"
                    if (event != null) emit(event)
                } else if (line.startsWith("event:")) {
                    currentEvent = line.removePrefix("event:").trim()
                } else if (line.startsWith("data:")) {
                    dataLines.add(line.removePrefix("data:").trim())
                }
            }
            flushFrame()?.let { emit(it) }
        }
    }

    private fun streamViaDirectApi(
        configName: String,
        rawBaseUrl: String,
        modelId: String,
        injectLocalContext: Boolean,
        useMemory: Boolean,
        persona: com.shinian.app.core.preferences.PersonaProfile,
        message: String,
        history: List<AssistHistoryEntryDto>,
    ): Flow<CompanionStreamEvent> = flow {
        val base = AppPreferences.normalizeAiApiBaseUrl(rawBaseUrl)
        if (base.isBlank() || modelId.isBlank()) {
            emit(
                CompanionStreamEvent.Error(
                    message = "尚未配置大模型 API 网址或模型名称。请点右上角配置按钮，填写你的 API 网址（如 DeepSeek / OpenAI / 硅基流动 / 本地 Ollama）与 API Key。",
                    needConfig = true,
                )
            )
            return@flow
        }

        val apiKey = preferences.getDecryptedAiApiKey()
        val systemPrompt = buildDirectSystemPrompt(persona, injectLocalContext, useMemory)
        val messagesJson = buildJsonArray {
            add(buildJsonObject {
                put("role", "system")
                put("content", systemPrompt)
            })
            history.takeLast(10).forEach { entry ->
                add(buildJsonObject {
                    put("role", if (entry.role == "assistant") "assistant" else "user")
                    put("content", entry.text)
                })
            }
            add(buildJsonObject {
                put("role", "user")
                put("content", message.trim())
            })
        }

        val reqJson = buildJsonObject {
            put("model", modelId.trim())
            put("stream", true)
            put("messages", messagesJson)
        }.toString()

        val endpoint = buildEndpointUrl(base, "chat/completions")
        val reqBuilder = Request.Builder()
            .url(endpoint)
            .post(reqJson.toRequestBody("application/json; charset=utf-8".toMediaType()))
            .header("Accept", "text/event-stream")
        if (!apiKey.isNullOrBlank()) {
            reqBuilder.header("Authorization", "Bearer $apiKey")
        }

        val startMs = System.currentTimeMillis()
        val response = try {
            directAiHttpClient.newCall(reqBuilder.build()).execute()
        } catch (e: Exception) {
            emit(CompanionStreamEvent.Error("无法连接到大模型 API（$endpoint）：${e.message ?: "网络异常"}"))
            return@flow
        }

        response.use { res ->
            if (!res.isSuccessful) {
                val errBody = res.body?.string().orEmpty()
                emit(CompanionStreamEvent.Error(parseOpenAiError(errBody, res.code), needConfig = res.code == 401 || res.code == 404))
                return@flow
            }

            val labelName = configName.ifBlank { "直连 API" }
            emit(CompanionStreamEvent.Started(modelId = modelId.trim(), configName = labelName))

            val contentType = res.header("Content-Type").orEmpty()
            if (contentType.contains("application/json", ignoreCase = true)) {
                val bodyStr = res.body?.string().orEmpty()
                val reply = runCatching {
                    ApiClientFactory.json.parseToJsonElement(bodyStr).jsonObject["choices"]
                        ?.jsonArray?.firstOrNull()?.jsonObject?.get("message")
                        ?.jsonObject?.get("content")?.jsonPrimitive?.content.orEmpty()
                }.getOrDefault("")
                if (reply.isNotEmpty()) emit(CompanionStreamEvent.Delta(reply))
                emit(
                    CompanionStreamEvent.Done(
                        AssistCaptureDoneDto(
                            reply = reply,
                            modelId = modelId.trim(),
                            configName = labelName,
                            durationMs = System.currentTimeMillis() - startMs,
                        )
                    )
                )
                return@flow
            }

            val source = res.body?.source()
            if (source == null) {
                emit(CompanionStreamEvent.Error("大模型返回空响应流"))
                return@flow
            }

            val acc = StringBuilder()
            while (!source.exhausted()) {
                val line = source.readUtf8Line() ?: break
                val trimmed = line.trim()
                if (!trimmed.startsWith("data:")) continue
                val data = trimmed.removePrefix("data:").trim()
                if (data == "[DONE]") break
                if (data.isEmpty()) continue

                val deltaText = runCatching {
                    val obj = ApiClientFactory.json.parseToJsonElement(data).jsonObject
                    val choice = obj["choices"]?.jsonArray?.firstOrNull()?.jsonObject
                    val delta = choice?.get("delta")?.jsonObject
                    delta?.get("content")?.jsonPrimitive?.content
                        ?: delta?.get("reasoning_content")?.jsonPrimitive?.content?.let { "" }
                        ?: ""
                }.getOrDefault("")

                if (deltaText.isNotEmpty()) {
                    acc.append(deltaText)
                    emit(CompanionStreamEvent.Delta(deltaText))
                }
            }

            emit(
                CompanionStreamEvent.Done(
                    AssistCaptureDoneDto(
                        reply = acc.toString(),
                        modelId = modelId.trim(),
                        configName = labelName,
                        durationMs = System.currentTimeMillis() - startMs,
                    )
                )
            )
        }
    }

    private fun streamViaShinianServer(
        settings: com.shinian.app.core.preferences.UserSettings,
        message: String,
        history: List<AssistHistoryEntryDto>,
        useMemory: Boolean,
    ): Flow<CompanionStreamEvent> = flow {
        if (settings.appMode != AppMode.LINKED || settings.serverUrl.isBlank() || !settings.isLoggedIn) {
            emit(
                CompanionStreamEvent.Error(
                    message = "当前选择了「拾念服务端 AI」，但尚未连接登录拾念服务端。你可以在右上角切换为「手机直连 API」填写自己的模型网址，或先登录拾念服务端。",
                    needConfig = true,
                )
            )
            return@flow
        }

        val reqBody = ApiClientFactory.json.encodeToString(
            AssistCaptureRequest(message = message.trim(), history = history, useMemory = useMemory)
        ).toRequestBody("application/json; charset=utf-8".toMediaType())

        val request = Request.Builder()
            .url("http://localhost/api/ai/assist-capture/stream")
            .post(reqBody)
            .header("Accept", "text/event-stream")
            .build()

        val response = try {
            shinianHttpClient.newCall(request).execute()
        } catch (e: Exception) {
            emit(CompanionStreamEvent.Error("无法连接到拾念 AI 服务：${e.message ?: "网络异常"}"))
            return@flow
        }

        response.use { res ->
            if (!res.isSuccessful) {
                val errBody = ApiClientFactory.parseErrorBody(res.body?.string())
                val friendly = when (errBody?.error) {
                    "ai_not_configured" -> "拾念服务端尚未配置 AI 模型，可在右上角配置页直接填写并同步，或切为「手机直连 API」。"
                    "ai_disabled" -> "拾念服务端的 AI 模型功能当前已停用。"
                    else -> errBody?.message ?: "AI 伙伴响应失败（HTTP ${res.code}）"
                }
                emit(CompanionStreamEvent.Error(friendly, needConfig = errBody?.error == "ai_not_configured"))
                return@flow
            }

            val source = res.body?.source()
            if (source == null) {
                emit(CompanionStreamEvent.Error("服务端返回空流"))
                return@flow
            }

            var currentEvent = "message"
            val dataLines = mutableListOf<String>()

            fun flushFrame(): CompanionStreamEvent? {
                if (dataLines.isEmpty()) return null
                val rawJson = dataLines.joinToString("\n")
                dataLines.clear()
                return when (currentEvent) {
                    "start" -> {
                        val obj = runCatching { ApiClientFactory.json.parseToJsonElement(rawJson).jsonObject }.getOrNull()
                        CompanionStreamEvent.Started(
                            modelId = obj?.get("modelId")?.jsonPrimitive?.content.orEmpty(),
                            configName = obj?.get("configName")?.jsonPrimitive?.content.orEmpty(),
                        )
                    }
                    "delta" -> {
                        val obj = runCatching { ApiClientFactory.json.parseToJsonElement(rawJson).jsonObject }.getOrNull()
                        val text = obj?.get("text")?.jsonPrimitive?.content.orEmpty()
                        if (text.isNotEmpty()) CompanionStreamEvent.Delta(text) else null
                    }
                    "done" -> {
                        val dto = runCatching { ApiClientFactory.json.decodeFromString<AssistCaptureDoneDto>(rawJson) }.getOrNull()
                        if (dto != null) CompanionStreamEvent.Done(dto) else null
                    }
                    "error" -> {
                        val err = ApiClientFactory.parseErrorBody(rawJson)
                        CompanionStreamEvent.Error(err?.message ?: err?.error ?: "流式生成出错")
                    }
                    else -> null
                }
            }

            while (!source.exhausted()) {
                val line = source.readUtf8Line() ?: break
                if (line.isBlank()) {
                    val event = flushFrame()
                    currentEvent = "message"
                    if (event != null) emit(event)
                } else if (line.startsWith("event:")) {
                    currentEvent = line.removePrefix("event:").trim()
                } else if (line.startsWith("data:")) {
                    dataLines.add(line.removePrefix("data:").trim())
                }
            }
            flushFrame()?.let { emit(it) }
        }
    }

    /**
     * 基于用户个性 DIY 画像、已启用个人长期记忆（受总开关与单轮开关双控）与本机真实记录构建系统提示词。
     */
    private suspend fun buildDirectSystemPrompt(
        persona: com.shinian.app.core.preferences.PersonaProfile,
        injectLocalContext: Boolean,
        useMemory: Boolean,
    ): String {
        val personaDirective = persona.buildAiSystemDirective()
        val memoryBlock = if (useMemory) {
            MemoryRepository.buildMemoryPromptBlock(database.memoryDao().getActiveEnabledOnce())
        } else ""

        val basePrompt = buildString {
            appendLine("你是「拾念 SHINIAN」的随身 AI 个人成长伙伴。")
            appendLine("核心理念：让想法自由生长，让行动自然发生，让成长有迹可循。")
            appendLine("严格边界：不要替用户编造未发生过的记录；你只提供思考整理与行动建议，所有正式写入都由用户确认完成。")
            appendLine()
            appendLine("【用户专属个性化设定（请严格贴合以下风格与习惯服务用户）】")
            appendLine(personaDirective)
            if (memoryBlock.isNotBlank()) {
                appendLine()
                appendLine(memoryBlock)
            }
        }.trim()
        if (!injectLocalContext) return basePrompt

        val zone = DateTimeUtils.systemZoneId()
        val today = DateTimeUtils.todayDate(zone)
        val dayStart = DateTimeUtils.dayStartMs(today, zone)
        val dayEnd = DateTimeUtils.dayEndMs(today, zone)
        val recentThoughts = database.captureDao().getAllOnce()
            .filter { it.archivedAt == null }
            .take(6)
        val activeAttempts = database.attemptDao().getAllOnce()
            .filter { it.state == "in_progress" || it.state == "todo" }
            .take(6)
        val todaySchedules = ScheduleRepository.expandOccurrences(
            database.scheduleDao().getActiveInRangeOnce(dayStart, dayEnd),
            dayStart,
            dayEnd,
        )

        return buildString {
            appendLine(basePrompt)
            appendLine()
            appendLine("【用户本机真实参考上下文 · ${DateTimeUtils.toDateKey(today)}】")
            if (todaySchedules.isNotEmpty()) {
                appendLine("今日日程：")
                todaySchedules.take(5).forEach { occ ->
                    appendLine("- ${DateTimeUtils.formatHm(occ.startsAt)}-${DateTimeUtils.formatHm(occ.endsAt)} ${occ.schedule.title}")
                }
            }
            if (activeAttempts.isNotEmpty()) {
                appendLine("待推进行动：")
                activeAttempts.forEach { a ->
                    appendLine("- [${a.state}] ${a.step}")
                }
            }
            if (recentThoughts.isNotEmpty()) {
                appendLine("近期念头与经验：")
                recentThoughts.forEach { c ->
                    appendLine("- (${DateTimeUtils.formatCnDateTime(c.createdAt)}) ${c.rawText.take(120)}")
                }
            }
        }.trim()
    }

    private suspend fun resolveApiKey(rawInput: String?): String? {
        val trimmed = rawInput?.trim()
        if (!trimmed.isNullOrEmpty()) return trimmed
        return preferences.getDecryptedAiApiKey()
    }

    companion object {
        private val HM_REGEX = Regex("^([01]\\d|2[0-3]):[0-5]\\d$")

        fun isValidHm(raw: String?): Boolean = raw != null && HM_REGEX.matches(raw.trim())

        fun buildAutoConversationTitle(rawText: String): String {
            val cleaned = rawText
                .replace(Regex("\\s+"), " ")
                .replace(Regex("^[#>*\\-•\\s]+"), "")
                .trim()
            if (cleaned.isEmpty()) return "新对话"
            return if (cleaned.length <= 20) cleaned else cleaned.take(20) + "…"
        }

        fun buildEndpointUrl(normalizedBaseUrl: String, relativePath: String): String {
            val base = normalizedBaseUrl.removeSuffix("/")
            val rel = relativePath.removePrefix("/")
            return "$base/$rel"
        }

        /**
         * 容错解析大模型返回的今日规划 JSON（兼容 ```json 代码块包裹、多余前后缀说明与部分缺省字段）。
         */
        fun parseDailyPlanProposalJson(
            rawContent: String,
            dateKey: String,
            weekday: String,
            timezone: String,
            modelId: String,
            durationMs: Long,
            defaultFocusMinutes: Int = 45,
        ): DailyPlanProposalDto {
            val jsonCandidate = extractFirstJsonObject(rawContent)
                ?: throw IllegalStateException("模型未返回可解析的日程规划结构，请重试或换更清晰的指令。")
            val root = ApiClientFactory.json.parseToJsonElement(jsonCandidate).jsonObject
            val summary = root["summary"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()

            val requirements = (root["requirements"] as? JsonArray).orEmpty().mapIndexedNotNull { idx, el ->
                val obj = el as? JsonObject ?: return@mapIndexedNotNull null
                val title = obj["title"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                if (title.isEmpty()) return@mapIndexedNotNull null
                DailyPlanRequirementDto(
                    id = obj["id"]?.jsonPrimitive?.contentOrNull ?: "req_${idx + 1}",
                    title = title,
                    detail = obj["detail"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty(),
                    priority = normalizePriority(obj["priority"]?.jsonPrimitive?.contentOrNull),
                )
            }

            val items = (root["items"] as? JsonArray).orEmpty().mapIndexedNotNull { idx, el ->
                val obj = el as? JsonObject ?: return@mapIndexedNotNull null
                val title = obj["title"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                if (title.isEmpty()) return@mapIndexedNotNull null
                val start = obj["suggestedStartTime"]?.jsonPrimitive?.contentOrNull?.trim()
                    ?: obj["startTime"]?.jsonPrimitive?.contentOrNull?.trim()
                val end = obj["suggestedEndTime"]?.jsonPrimitive?.contentOrNull?.trim()
                    ?: obj["endTime"]?.jsonPrimitive?.contentOrNull?.trim()
                val hasValidSlot = isValidHm(start) && isValidHm(end)
                DailyPlanItemDto(
                    id = obj["id"]?.jsonPrimitive?.contentOrNull ?: "item_${idx + 1}",
                    title = title,
                    bucket = normalizeBucket(obj["bucket"]?.jsonPrimitive?.contentOrNull, start),
                    priority = normalizePriority(obj["priority"]?.jsonPrimitive?.contentOrNull),
                    estimatedMinutes = obj["estimatedMinutes"]?.jsonPrimitive?.intOrNull ?: defaultFocusMinutes,
                    why = obj["why"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty(),
                    suggestedStartTime = if (hasValidSlot) start else null,
                    suggestedEndTime = if (hasValidSlot) end else null,
                    scheduleByDefault = obj["scheduleByDefault"]?.jsonPrimitive?.booleanOrNull ?: hasValidSlot,
                )
            }

            if (items.isEmpty()) {
                throw IllegalStateException("规划结果中没有具体的时段安排条目，请补充你的今日任务后再试。")
            }

            return DailyPlanProposalDto(
                dateKey = dateKey,
                weekday = weekday,
                timezone = timezone,
                summary = summary.ifBlank { "已为你生成 ${items.size} 项今日时段建议，确认后写入日程" },
                requirements = requirements,
                items = items,
                modelId = modelId,
                durationMs = durationMs,
            )
        }

        private fun extractFirstJsonObject(raw: String): String? {
            val cleaned = raw.trim()
                .removePrefix("```json")
                .removePrefix("```JSON")
                .removePrefix("```")
                .removeSuffix("```")
                .trim()
            val start = cleaned.indexOf('{')
            val end = cleaned.lastIndexOf('}')
            if (start < 0 || end <= start) return null
            return cleaned.substring(start, end + 1)
        }

        private fun normalizePriority(raw: String?): String = when (raw?.trim()?.uppercase()) {
            "P0", "HIGH", "高" -> "P0"
            "P2", "LOW", "低" -> "P2"
            else -> "P1"
        }

        private fun normalizeBucket(raw: String?, startHm: String?): String {
            when (raw?.trim()?.lowercase()) {
                "morning", "上午" -> return "morning"
                "afternoon", "下午" -> return "afternoon"
                "evening", "晚上" -> return "evening"
                "later", "稍后" -> return "later"
            }
            val hour = startHm?.substringBefore(":")?.toIntOrNull() ?: return "morning"
            return when {
                hour < 12 -> "morning"
                hour < 18 -> "afternoon"
                else -> "evening"
            }
        }

        private fun parseOpenAiError(rawBody: String, httpCode: Int): String {
            val parsedMsg = runCatching {
                val root = ApiClientFactory.json.parseToJsonElement(rawBody).jsonObject
                val errObj = root["error"]
                when (errObj) {
                    is JsonObject -> errObj["message"]?.jsonPrimitive?.content
                    is JsonPrimitive -> errObj.content
                    else -> root["message"]?.jsonPrimitive?.content
                }
            }.getOrNull()
            return when {
                !parsedMsg.isNullOrBlank() -> "模型接口返回（HTTP $httpCode）：$parsedMsg"
                httpCode == 401 -> "API Key 鉴权失败（HTTP 401），请核对密钥是否正确或已过期。"
                httpCode == 404 -> "API 路径不存在（HTTP 404），请确认 API 网址是否需要以 /v1 结尾。"
                httpCode == 429 -> "模型接口触发频控或余额不足（HTTP 429）。"
                else -> "模型接口请求失败（HTTP $httpCode）"
            }
        }
    }
}

private fun ConversationDto.toEntity(preview: String): CompanionConversationEntity {
    val now = System.currentTimeMillis()
    return CompanionConversationEntity(
        id = id,
        title = title.ifBlank { "新对话" },
        source = "server",
        serverRevision = revision,
        modelLabel = modelId,
        messageCount = messageCount,
        lastMessagePreview = preview,
        createdAt = if (createdAt > 0L) createdAt else now,
        updatedAt = lastMessageAt ?: if (updatedAt > 0L) updatedAt else now,
    )
}

private fun ConversationMessageDto.toEntity(fallbackConvId: String): CompanionMessageEntity {
    val now = System.currentTimeMillis()
    return CompanionMessageEntity(
        id = id,
        conversationId = conversationId.ifBlank { fallbackConvId },
        seq = seq,
        role = if (role == "user") "user" else "assistant",
        content = content,
        modelInfo = modelId,
        status = status.ifBlank { "complete" },
        createdAt = if (createdAt > 0L) createdAt else now,
    )
}
