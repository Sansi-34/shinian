package com.shinian.app.core.vision

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.repository.CompanionRepository
import com.shinian.app.data.repository.ScheduleCategory
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayOutputStream
import kotlin.math.max
import kotlin.math.roundToInt

enum class VisionExtractMode {
    THOUGHT_NOTES,
    SCHEDULE_EVENT,
}

data class VisionScheduleExtraction(
    val title: String,
    val dateKey: String,
    val startHm: String,
    val endHm: String,
    val category: ScheduleCategory = ScheduleCategory.PERSONAL,
    val location: String = "",
    val note: String = "",
)

data class VisionExtractResult(
    val summaryText: String,
    val schedule: VisionScheduleExtraction? = null,
)

/**
 * 拾念原生视觉速记引擎（零三方图片依赖）：
 * - 支持拍照预览 Bitmap、相册选图 Uri 与 Android 系统图片分享；
 * - 本地等比缩放至最长边 ≤ 1280px 并压缩为 JPEG Base64 Data URL，通过用户配置的多模态 OpenAI 兼容接口提炼文字或识别日程；
 * - 严格使用独立 directAiHttpClient，绝不附带拾念会话 Cookie 或同步令牌；识别结果仅回填表单，由用户核对后保存。
 */
class VisionCaptureEngine(
    private val context: Context,
    private val preferences: AppPreferences,
    private val directAiHttpClient: OkHttpClient,
) {
    suspend fun loadBitmapFromUri(uri: Uri): Result<Bitmap> = withContext(Dispatchers.IO) {
        runCatching {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            context.contentResolver.openInputStream(uri)?.use { stream ->
                BitmapFactory.decodeStream(stream, null, bounds)
            } ?: throw IllegalStateException("无法读取所选图片文件")

            val maxDim = max(bounds.outWidth, bounds.outHeight).coerceAtLeast(1)
            var sampleSize = 1
            while (maxDim / sampleSize > MAX_EDGE_PX * 2) {
                sampleSize *= 2
            }

            val opts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
            val decoded = context.contentResolver.openInputStream(uri)?.use { stream ->
                BitmapFactory.decodeStream(stream, null, opts)
            } ?: throw IllegalStateException("图片解码失败，请更换标准 JPG/PNG 图片")

            scaleDownIfNeeded(decoded)
        }
    }

    suspend fun extractFromBitmap(
        bitmap: Bitmap,
        mode: VisionExtractMode,
        extraHint: String = "",
    ): Result<VisionExtractResult> = withContext(Dispatchers.IO) {
        runCatching {
            val settings = preferences.getSettingsSnapshot()
            val base = AppPreferences.normalizeAiApiBaseUrl(settings.aiApiBaseUrl)
            val modelId = settings.aiModelId.trim()
            if (base.isBlank() || modelId.isBlank()) {
                throw IllegalStateException("请先在「我的 → 模型与语音」配置支持视觉的多模态大模型 API（如 GPT-4o-mini / Gemini / Qwen-VL / 智谱 GLM-4V）。")
            }
            val apiKey = preferences.getDecryptedAiApiKey()
            val dataUrl = encodeBitmapToDataUrl(scaleDownIfNeeded(bitmap))
            val todayKey = DateTimeUtils.toDateKey(DateTimeUtils.todayDate())

            val prompt = when (mode) {
                VisionExtractMode.THOUGHT_NOTES -> buildString {
                    appendLine("请准确识别图片中的文字与核心信息（白板、书页、PPT、聊天或笔记截图），整理成简洁清晰、可直接保存为「拾念」笔记的中文摘要。")
                    appendLine("要求：保留关键结论、数字与待办动作，避免多余寒暄，不要编造图片中不存在的内容。")
                    if (extraHint.isNotBlank()) {
                        appendLine("用户补充说明：${extraHint.trim()}")
                    }
                }
                VisionExtractMode.SCHEDULE_EVENT -> buildString {
                    appendLine("今天日期是 $todayKey。请识别图片中的日程/课表/会议/活动时间信息，并严格仅输出一个合法 JSON 对象，不要附加解释文字：")
                    appendLine("""{"title":"日程标题","date":"YYYY-MM-DD","startTime":"HH:mm","endTime":"HH:mm","category":"course|exam|study|meeting|personal|practice","location":"地点选填","note":"补充要点选填"}""")
                    appendLine("若图片只写明“明天/本周五”等相对日期，请基于 $todayKey 推算准确 YYYY-MM-DD；若缺结束时间，默认顺延 60 分钟。")
                    if (extraHint.isNotBlank()) {
                        appendLine("用户补充说明：${extraHint.trim()}")
                    }
                }
            }

            val payload = buildJsonObject {
                put("model", modelId)
                put("stream", false)
                put("temperature", 0.2)
                put("messages", buildJsonArray {
                    add(buildJsonObject {
                        put("role", "user")
                        put("content", buildJsonArray {
                            add(buildJsonObject {
                                put("type", "text")
                                put("text", prompt)
                            })
                            add(buildJsonObject {
                                put("type", "image_url")
                                put("image_url", buildJsonObject {
                                    put("url", dataUrl)
                                })
                            })
                        })
                    })
                })
            }.toString()

            val endpoint = CompanionRepository.buildEndpointUrl(base, "chat/completions")
            val reqBuilder = Request.Builder()
                .url(endpoint)
                .post(payload.toRequestBody("application/json; charset=utf-8".toMediaType()))
                .header("Accept", "application/json")
            if (!apiKey.isNullOrBlank()) {
                reqBuilder.header("Authorization", "Bearer $apiKey")
            }

            directAiHttpClient.newCall(reqBuilder.build()).execute().use { res ->
                val bodyStr = res.body?.string().orEmpty()
                if (!res.isSuccessful) {
                    val errDetail = parseVisionApiError(bodyStr, res.code)
                    throw IllegalStateException(errDetail)
                }
                val content = ApiClientFactory.json.parseToJsonElement(bodyStr).jsonObject["choices"]
                    ?.jsonArray?.firstOrNull()?.jsonObject?.get("message")
                    ?.jsonObject?.get("content")?.jsonPrimitive?.content?.trim().orEmpty()
                if (content.isBlank()) {
                    throw IllegalStateException("视觉模型未返回识别结果，请确认当前模型支持图片输入。")
                }
                if (mode == VisionExtractMode.SCHEDULE_EVENT) {
                    val extracted = parseVisionScheduleJson(content, defaultDateKey = todayKey)
                    VisionExtractResult(
                        summaryText = extracted.title,
                        schedule = extracted,
                    )
                } else {
                    VisionExtractResult(summaryText = content)
                }
            }
        }
    }

    private fun scaleDownIfNeeded(src: Bitmap): Bitmap {
        val maxSide = max(src.width, src.height)
        if (maxSide <= MAX_EDGE_PX) return src
        val ratio = MAX_EDGE_PX.toFloat() / maxSide.toFloat()
        val w = (src.width * ratio).roundToInt().coerceAtLeast(1)
        val h = (src.height * ratio).roundToInt().coerceAtLeast(1)
        return Bitmap.createScaledBitmap(src, w, h, true)
    }

    private fun encodeBitmapToDataUrl(bitmap: Bitmap): String {
        val out = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
        val b64 = Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
        return "data:image/jpeg;base64,$b64"
    }

    companion object {
        private const val MAX_EDGE_PX = 1280
        private const val JPEG_QUALITY = 82
        private val DATE_REGEX = Regex("^\\d{4}-\\d{2}-\\d{2}$")

        fun parseVisionScheduleJson(
            rawContent: String,
            defaultDateKey: String,
        ): VisionScheduleExtraction {
            val cleaned = rawContent.trim()
                .removePrefix("```json")
                .removePrefix("```JSON")
                .removePrefix("```")
                .removeSuffix("```")
                .trim()
            val start = cleaned.indexOf('{')
            val end = cleaned.lastIndexOf('}')
            if (start < 0 || end <= start) {
                throw IllegalStateException("未能从图片中识别出明确的日程结构，可改点「提炼文字」保存为念头。")
            }
            val obj = ApiClientFactory.json.parseToJsonElement(cleaned.substring(start, end + 1)).jsonObject
            val title = obj["title"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                .ifBlank { "图片识别日程" }
            val rawDate = obj["date"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val dateKey = if (DATE_REGEX.matches(rawDate)) rawDate else defaultDateKey

            val rawStart = obj["startTime"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val rawEnd = obj["endTime"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val startHm = if (CompanionRepository.isValidHm(rawStart)) rawStart else "14:00"
            val endHm = if (CompanionRepository.isValidHm(rawEnd)) rawEnd else addMinutesHm(startHm, 60)

            val cat = ScheduleCategory.fromKey(obj["category"]?.jsonPrimitive?.contentOrNull)
            val location = obj["location"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val noteRaw = obj["note"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val combinedNote = buildString {
                if (location.isNotBlank()) append("地点：$location")
                if (noteRaw.isNotBlank()) {
                    if (isNotEmpty()) append(" · ")
                    append(noteRaw)
                }
            }
            return VisionScheduleExtraction(
                title = title,
                dateKey = dateKey,
                startHm = startHm,
                endHm = endHm,
                category = cat,
                location = location,
                note = combinedNote,
            )
        }

        private fun addMinutesHm(hm: String, addMinutes: Int): String {
            val parts = hm.split(":")
            val h = parts.getOrNull(0)?.toIntOrNull() ?: 14
            val m = parts.getOrNull(1)?.toIntOrNull() ?: 0
            val total = (h * 60 + m + addMinutes).coerceAtMost(23 * 60 + 55)
            return "%02d:%02d".format(total / 60, total % 60)
        }

        private fun parseVisionApiError(rawBody: String, httpCode: Int): String {
            val msg = runCatching {
                val root = ApiClientFactory.json.parseToJsonElement(rawBody).jsonObject
                when (val err = root["error"]) {
                    is JsonObject -> err["message"]?.jsonPrimitive?.content
                    is JsonPrimitive -> err.content
                    else -> root["message"]?.jsonPrimitive?.content
                }
            }.getOrNull()
            return when {
                !msg.isNullOrBlank() && (msg.contains("image", true) || msg.contains("vision", true) || msg.contains("multimodal", true)) ->
                    "当前配置的模型暂不支持图片识别（$msg），请在「模型与语音」切换多模态模型（如 GPT-4o-mini / Gemini / Qwen-VL）。"
                !msg.isNullOrBlank() -> "识图请求失败（HTTP $httpCode）：$msg"
                httpCode == 400 || httpCode == 422 -> "当前模型可能不支持图片输入（HTTP $httpCode），请切换支持视觉的多模态模型。"
                else -> "识图请求失败（HTTP $httpCode）"
            }
        }
    }
}
