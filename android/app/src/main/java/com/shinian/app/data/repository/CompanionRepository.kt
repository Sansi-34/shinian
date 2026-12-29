package com.shinian.app.data.repository

import com.shinian.app.core.preferences.AiEngineMode
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.ShinianDatabase
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.AssistCaptureDoneDto
import com.shinian.app.data.remote.AssistCaptureRequest
import com.shinian.app.data.remote.AssistHistoryEntryDto
import com.shinian.app.data.remote.SaveServerAiSettingsRequest
import com.shinian.app.data.remote.ServerAiSettingsResponse
import com.shinian.app.data.remote.ShinianApiService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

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

/**
 * AI 成长伙伴引擎（双模式严格隔离）：
 * 1. 手机直连自定义 API（OpenAI 兼容 `/chat/completions` 流式 SSE）：
 *    - 支持用户配置任意 API 网址、Key（Android Keystore AES-256-GCM 加密）与 Model ID；
 *    - 离线/独立手机模式同样可用，可选注入本机 Room 近期念头/行动/日程作为真实上下文；
 * 2. 复用拾念服务端 AI（`POST /api/ai/assist-capture/stream`）：
 *    - 联机登录时直接复用电脑/服务端已配置模型，并支持从手机端读写 `/api/settings/ai`。
 *
 * 无论哪种模式，涉及写入正式念头或行动时，均须展示可编辑确认弹窗由用户审核后落盘。
 */
class CompanionRepository(
    private val database: ShinianDatabase,
    private val preferences: AppPreferences,
    private val shinianHttpClient: OkHttpClient,
    private val directAiHttpClient: OkHttpClient,
    private val api: ShinianApiService,
) {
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

    /**
     * 向用户填写的 OpenAI 兼容 API 网址发起真实 `GET {baseUrl}/models` 获取可用模型列表。
     */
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

    /**
     * 真实测试自定义大模型 API 网址、密钥与模型是否连通，返回耗时与模型回复摘要。
     */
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

    /**
     * 统一流式对话入口：按用户所选引擎自动路由到「手机直连自定义 API」或「拾念服务端 AI」。
     */
    fun streamAssistCapture(
        message: String,
        history: List<AssistHistoryEntryDto>,
        useMemory: Boolean = false,
    ): Flow<CompanionStreamEvent> = flow {
        val settings = preferences.getSettingsSnapshot()
        if (settings.aiEngineMode == AiEngineMode.DIRECT_API) {
            streamViaDirectApi(
                configName = settings.aiConfigName,
                rawBaseUrl = settings.aiApiBaseUrl,
                modelId = settings.aiModelId,
                injectLocalContext = settings.aiInjectLocalContext,
                persona = settings.persona,
                message = message,
                history = history,
            ).collect { emit(it) }
        } else {
            streamViaShinianServer(settings, message, history, useMemory)
                .collect { emit(it) }
        }
    }.flowOn(Dispatchers.IO)

    private fun streamViaDirectApi(
        configName: String,
        rawBaseUrl: String,
        modelId: String,
        injectLocalContext: Boolean,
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
        val systemPrompt = buildDirectSystemPrompt(persona, injectLocalContext)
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
            // 兼容某些不返回 SSE 而是直接返回完整 JSON 的中转接口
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
     * 基于用户个性 DIY 画像（MBTI/风格/作息/自定义规则）与本机 Room 真实记录构建系统提示词。
     */
    private suspend fun buildDirectSystemPrompt(
        persona: com.shinian.app.core.preferences.PersonaProfile,
        injectLocalContext: Boolean,
    ): String {
        val personaDirective = persona.buildAiSystemDirective()
        val basePrompt = """
            你是「拾念 SHINIAN」的随身 AI 个人成长伙伴。
            核心理念：让想法自由生长，让行动自然发生，让成长有迹可循。
            严格边界：不要替用户编造未发生过的记录；你只提供思考整理与行动建议，所有正式写入都由用户确认完成。

            【用户专属个性化设定（请严格贴合以下风格与习惯服务用户）】
            $personaDirective
        """.trimIndent()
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
        fun buildEndpointUrl(normalizedBaseUrl: String, relativePath: String): String {
            val base = normalizedBaseUrl.removeSuffix("/")
            val rel = relativePath.removePrefix("/")
            return "$base/$rel"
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
