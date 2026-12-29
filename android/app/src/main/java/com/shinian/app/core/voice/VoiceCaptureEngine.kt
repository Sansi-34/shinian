package com.shinian.app.core.voice

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Bundle
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.preferences.VoiceEngineMode
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.repository.CompanionRepository
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.io.ByteArrayOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.Locale
import kotlin.math.sqrt

data class SttProviderPreset(
    val id: String,
    val label: String,
    val baseUrl: String,
    val modelId: String,
    val hint: String,
)

val STT_PROVIDER_PRESETS = listOf(
    SttProviderPreset(
        id = "siliconflow",
        label = "硅基流动 SenseVoice",
        baseUrl = "https://api.siliconflow.cn/v1",
        modelId = "FunAudioLLM/SenseVoiceSmall",
        hint = "中文与中英混说极准，响应快",
    ),
    SttProviderPreset(
        id = "openai",
        label = "OpenAI Whisper",
        baseUrl = "https://api.openai.com/v1",
        modelId = "whisper-1",
        hint = "通用标准 OpenAI 语音转写",
    ),
    SttProviderPreset(
        id = "groq",
        label = "Groq Whisper v3",
        baseUrl = "https://api.groq.com/openai/v1",
        modelId = "whisper-large-v3-turbo",
        hint = "超高速多语种转写",
    ),
)

enum class VoicePhase {
    IDLE,
    LISTENING_SYSTEM, // 内置 SpeechRecognizer 实时听写中
    RECORDING_CLOUD,  // 原生 AudioRecord WAV 录音中
    TRANSCRIBING,     // 正在调用云端 /audio/transcriptions 转写
}

data class VoiceUiState(
    val phase: VoicePhase = VoicePhase.IDLE,
    val activeEngineLabel: String = "",
    val partialText: String = "",
    val amplitude: Float = 0f, // 0f..1f 真实麦克风音量
    val elapsedSeconds: Int = 0,
    val errorMessage: String? = null,
    val needSttSetupHint: Boolean = false,
) {
    val isActive: Boolean
        get() = phase != VoicePhase.IDLE
}

/**
 * 拾念原生三层语音速记引擎：
 * 1. 内置系统 `SpeechRecognizer` 实时中文听写（无需外部弹窗，边说边出字）；
 * 2. 原生 `AudioRecord` 16kHz PCM -> 标准 WAV 录制 + OpenAI 兼容 `/audio/transcriptions` 云端高精度转写；
 * 3. 当设备缺失系统语音组件时无缝切换至云端转写，或提供清晰一键配置引导。
 */
class VoiceCaptureEngine(
    private val context: Context,
    private val preferences: AppPreferences,
    private val directHttpClient: OkHttpClient,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)

    private val _state = MutableStateFlow(VoiceUiState())
    val state: StateFlow<VoiceUiState> = _state.asStateFlow()

    private var speechRecognizer: SpeechRecognizer? = null
    private var recordingJob: Job? = null
    private var timerJob: Job? = null
    private var audioRecord: AudioRecord? = null
    private val pcmBuffer = ByteArrayOutputStream()
    private var onFinalTextCallback: ((String) -> Unit)? = null

    fun isSystemSpeechAvailable(): Boolean =
        runCatching { SpeechRecognizer.isRecognitionAvailable(context) }.getOrDefault(false)

    fun clearError() {
        _state.update { it.copy(errorMessage = null, needSttSetupHint = false) }
    }

    /**
     * 按用户所选引擎策略启动语音输入（调用前须确保已获得 RECORD_AUDIO 权限）。
     * 若当前设备完全没有系统语音组件且也未配置云端 STT，返回 `false` 以便调用方尝试系统 Intent 或展示引导。
     */
    fun startListening(onResult: (String) -> Unit): Boolean {
        if (_state.value.isActive) return true
        onFinalTextCallback = onResult
        _state.update {
            VoiceUiState(errorMessage = null, needSttSetupHint = false)
        }

        scope.launch {
            val settings = preferences.getSettingsSnapshot()
            val hasSystem = isSystemSpeechAvailable()
            val hasCloud = settings.isCloudSttReady

            when (settings.voiceEngineMode) {
                VoiceEngineMode.CLOUD_STT -> {
                    if (hasCloud) {
                        startCloudWavRecording(settings.sttModelId)
                    } else {
                        _state.update {
                            it.copy(
                                errorMessage = "已设为「录音云端转写」，但尚未配置语音转写 API（推荐硅基流动 SenseVoice 或 OpenAI Whisper）。",
                                needSttSetupHint = true,
                            )
                        }
                    }
                }
                VoiceEngineMode.SYSTEM_SPEECH -> {
                    if (hasSystem) {
                        startSystemSpeechRecognizer(fallbackToCloud = false)
                    } else {
                        _state.update {
                            it.copy(
                                errorMessage = "当前手机系统未内置可调用的离线语音服务。你可以切到「录音云端转写」或直接使用输入法键盘上的语音键。",
                                needSttSetupHint = true,
                            )
                        }
                    }
                }
                VoiceEngineMode.AUTO -> {
                    // 智能自动策略：若已配云端高精转写优先用它（国产机 100% 稳定且标点准确）；否则优先系统内置实时听写
                    when {
                        hasCloud -> startCloudWavRecording(settings.sttModelId)
                        hasSystem -> startSystemSpeechRecognizer(fallbackToCloud = false)
                        else -> {
                            _state.update {
                                it.copy(
                                    errorMessage = "当前手机未检测到系统语音识别服务（常见于未安装 Google 服务的国产系统）。请配置免费/高精云端语音转写（如硅基流动 SenseVoice），或直接点击输入法键盘上的麦克风键。",
                                    needSttSetupHint = true,
                                )
                            }
                        }
                    }
                }
            }
        }
        return true
    }

    /**
     * 用户点击「完成录音 / 停止并填入」。
     */
    fun stopAndTranscribe() {
        when (_state.value.phase) {
            VoicePhase.LISTENING_SYSTEM -> {
                val partial = _state.value.partialText.trim()
                runCatching { speechRecognizer?.stopListening() }
                // 若部分机型 stopListening 不再回调 onResults，兜底提交已有局部字幕
                scope.launch {
                    delay(1200)
                    if (_state.value.phase == VoicePhase.LISTENING_SYSTEM) {
                        cleanupInternal()
                        if (partial.isNotEmpty()) {
                            onFinalTextCallback?.invoke(partial)
                        }
                        _state.update { VoiceUiState() }
                    }
                }
            }
            VoicePhase.RECORDING_CLOUD -> {
                stopCloudRecordingAndUpload()
            }
            else -> cancel()
        }
    }

    /**
     * 取消本次语音输入，释放全部麦克风资源且不写入任何内容。
     */
    fun cancel() {
        cleanupInternal()
        _state.update { VoiceUiState() }
    }

    private fun startSystemSpeechRecognizer(fallbackToCloud: Boolean) {
        try {
            speechRecognizer?.destroy()
            val recognizer = SpeechRecognizer.createSpeechRecognizer(context)
            speechRecognizer = recognizer

            recognizer.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {
                    _state.update {
                        it.copy(
                            phase = VoicePhase.LISTENING_SYSTEM,
                            activeEngineLabel = "系统实时听写 · 请说话",
                            errorMessage = null,
                        )
                    }
                    startTimer()
                }

                override fun onBeginningOfSpeech() = Unit

                override fun onRmsChanged(rmsdB: Float) {
                    val normalized = ((rmsdB + 2f) / 12f).coerceIn(0.08f, 1f)
                    _state.update { it.copy(amplitude = normalized) }
                }

                override fun onBufferReceived(buffer: ByteArray?) = Unit

                override fun onEndOfSpeech() {
                    _state.update { it.copy(activeEngineLabel = "正在整理文字…", amplitude = 0.15f) }
                }

                override fun onError(error: Int) {
                    val partial = _state.value.partialText.trim()
                    cleanupInternal()
                    if (partial.isNotEmpty() && (error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT || error == SpeechRecognizer.ERROR_NO_MATCH)) {
                        onFinalTextCallback?.invoke(partial)
                        _state.update { VoiceUiState() }
                        return
                    }
                    if (fallbackToCloud) {
                        scope.launch {
                            val s = preferences.getSettingsSnapshot()
                            if (s.isCloudSttReady) {
                                startCloudWavRecording(s.sttModelId)
                                return@launch
                            }
                            reportSystemSpeechError(error)
                        }
                    } else {
                        reportSystemSpeechError(error)
                    }
                }

                override fun onResults(results: Bundle?) {
                    val best = results
                        ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()
                        ?.trim()
                        .orEmpty()
                    val finalStr = best.ifBlank { _state.value.partialText.trim() }
                    cleanupInternal()
                    _state.update { VoiceUiState() }
                    if (finalStr.isNotEmpty()) {
                        onFinalTextCallback?.invoke(finalStr)
                    }
                }

                override fun onPartialResults(partialResults: Bundle?) {
                    val partial = partialResults
                        ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                        ?.firstOrNull()
                        ?.trim()
                        .orEmpty()
                    if (partial.isNotEmpty()) {
                        _state.update { it.copy(partialText = partial) }
                    }
                }

                override fun onEvent(eventType: Int, params: Bundle?) = Unit
            })

            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.CHINA.toLanguageTag())
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, "zh-CN")
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            }
            _state.update {
                VoiceUiState(
                    phase = VoicePhase.LISTENING_SYSTEM,
                    activeEngineLabel = "正在启动麦克风…",
                )
            }
            recognizer.startListening(intent)
        } catch (e: Exception) {
            cleanupInternal()
            _state.update {
                VoiceUiState(
                    errorMessage = "系统语音服务启动失败（${e.message ?: "设备不支持"}）。建议配置云端语音转写以在任意手机稳定使用。",
                    needSttSetupHint = true,
                )
            }
        }
    }

    private fun reportSystemSpeechError(error: Int) {
        val (msg, suggestCloud) = when (error) {
            SpeechRecognizer.ERROR_NO_MATCH -> "没有听清刚才说的话，请靠近麦克风重试。" to false
            SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "未检测到说话声音，已自动停止。" to false
            SpeechRecognizer.ERROR_AUDIO -> "麦克风音频采集异常，请检查是否被其他应用占用。" to false
            SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "缺少录音权限，请在系统设置中允许拾念使用麦克风。" to false
            SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT ->
                "系统内置语音需要联网但无法访问其服务器（常见于 Google 语音服务受限）。建议改用国内可用的「录音云端转写」。" to true
            else ->
                "当前系统语音组件不可用（错误码 $error）。可配置云端语音转写（如硅基流动 SenseVoice）实现全机型稳定语音速记。" to true
        }
        _state.update {
            VoiceUiState(
                errorMessage = msg,
                needSttSetupHint = suggestCloud,
            )
        }
    }

    @SuppressLint("MissingPermission")
    private fun startCloudWavRecording(modelLabel: String) {
        cleanupInternal()
        pcmBuffer.reset()

        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuf <= 0) {
            _state.update {
                VoiceUiState(errorMessage = "当前设备无法初始化 16kHz 麦克风录音器。")
            }
            return
        }

        val recorder = try {
            AudioRecord(
                MediaRecorder.AudioSource.MIC,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                maxOf(minBuf * 2, 4096),
            )
        } catch (e: Exception) {
            _state.update { VoiceUiState(errorMessage = "无法打开麦克风：${e.message}") }
            return
        }

        if (recorder.state != AudioRecord.STATE_INITIALIZED) {
            recorder.release()
            _state.update { VoiceUiState(errorMessage = "麦克风初始化失败，请确认已授予录音权限。") }
            return
        }

        audioRecord = recorder
        val shortName = modelLabel.substringAfterLast('/').ifBlank { "云端语音" }
        _state.update {
            VoiceUiState(
                phase = VoicePhase.RECORDING_CLOUD,
                activeEngineLabel = "正在录音 · $shortName",
            )
        }
        startTimer()

        recordingJob = scope.launch(Dispatchers.IO) {
            try {
                recorder.startRecording()
                val readShorts = ShortArray(1024)
                val maxBytes = SAMPLE_RATE * 2 * MAX_RECORD_SECONDS // 120s 上限
                while (isActive && _state.value.phase == VoicePhase.RECORDING_CLOUD) {
                    val count = recorder.read(readShorts, 0, readShorts.size)
                    if (count > 0) {
                        val amp = computeNormalizedRms(readShorts, count)
                        _state.update { it.copy(amplitude = amp) }

                        synchronized(pcmBuffer) {
                            if (pcmBuffer.size() < maxBytes) {
                                val bytes = ByteArray(count * 2)
                                for (i in 0 until count) {
                                    val v = readShorts[i].toInt()
                                    bytes[i * 2] = (v and 0xFF).toByte()
                                    bytes[i * 2 + 1] = ((v shr 8) and 0xFF).toByte()
                                }
                                pcmBuffer.write(bytes)
                            } else {
                                // 到达 120 秒自动停止并转写
                                scope.launch(Dispatchers.Main.immediate) { stopCloudRecordingAndUpload() }
                            }
                        }
                    }
                }
            } catch (e: Exception) {
                scope.launch(Dispatchers.Main.immediate) {
                    cleanupInternal()
                    _state.update { VoiceUiState(errorMessage = "录音中断：${e.message}") }
                }
            }
        }
    }

    private fun stopCloudRecordingAndUpload() {
        val rawPcm: ByteArray
        timerJob?.cancel()
        recordingJob?.cancel()
        runCatching { audioRecord?.stop() }
        runCatching { audioRecord?.release() }
        audioRecord = null

        synchronized(pcmBuffer) {
            rawPcm = pcmBuffer.toByteArray()
            pcmBuffer.reset()
        }

        if (rawPcm.size < SAMPLE_RATE / 2) { // 少于 0.25 秒
            _state.update { VoiceUiState(errorMessage = "录音时间太短，请按住或点击后多说几个字。") }
            return
        }

        _state.update {
            it.copy(
                phase = VoicePhase.TRANSCRIBING,
                activeEngineLabel = "正在云端精准转写文字…",
                amplitude = 0.2f,
            )
        }

        scope.launch {
            val result = transcribeWavBytes(rawPcm)
            result.onSuccess { text ->
                _state.update { VoiceUiState() }
                if (text.isNotBlank()) {
                    onFinalTextCallback?.invoke(text)
                } else {
                    _state.update { VoiceUiState(errorMessage = "未识别出有效语音内容，请重试。") }
                }
            }.onFailure { err ->
                _state.update {
                    VoiceUiState(
                        errorMessage = err.message ?: "语音转写失败",
                        needSttSetupHint = true,
                    )
                }
            }
        }
    }

    private suspend fun transcribeWavBytes(pcmBytes: ByteArray): Result<String> = withContext(Dispatchers.IO) {
        runCatching {
            val settings = preferences.getSettingsSnapshot()
            val baseUrl = AppPreferences.normalizeAiApiBaseUrl(settings.effectiveSttBaseUrl)
            if (baseUrl.isBlank()) {
                throw IllegalStateException("尚未配置语音转写 API 网址")
            }
            val modelId = settings.sttModelId.trim().ifBlank { "FunAudioLLM/SenseVoiceSmall" }
            val apiKey = preferences.getDecryptedSttApiKey()
            val wavBytes = encodePcmToWav(pcmBytes, SAMPLE_RATE, channels = 1, bitsPerSample = 16)
            val endpoint = CompanionRepository.buildEndpointUrl(baseUrl, "audio/transcriptions")

            val multipart = MultipartBody.Builder()
                .setType(MultipartBody.FORM)
                .addFormDataPart(
                    "file",
                    "shinian_voice.wav",
                    wavBytes.toRequestBody("audio/wav".toMediaType()),
                )
                .addFormDataPart("model", modelId)
                .addFormDataPart("language", "zh")
                .addFormDataPart("response_format", "json")
                .build()

            val reqBuilder = Request.Builder()
                .url(endpoint)
                .post(multipart)
                .header("Accept", "application/json")
            if (!apiKey.isNullOrBlank()) {
                reqBuilder.header("Authorization", "Bearer $apiKey")
            }

            directHttpClient.newCall(reqBuilder.build()).execute().use { res ->
                val bodyStr = res.body?.string().orEmpty()
                if (!res.isSuccessful) {
                    val errMsg = runCatching {
                        val root = ApiClientFactory.json.parseToJsonElement(bodyStr).jsonObject
                        when (val err = root["error"]) {
                            is JsonObject -> err["message"]?.jsonPrimitive?.content
                            is JsonPrimitive -> err.content
                            else -> root["message"]?.jsonPrimitive?.content
                        }
                    }.getOrNull()
                    val friendly = when {
                        !errMsg.isNullOrBlank() -> "语音转写接口返回（HTTP ${res.code}）：$errMsg"
                        res.code == 401 -> "语音转写 API Key 无效或未配置（HTTP 401）"
                        res.code == 404 -> "当前 API 网址不支持 /audio/transcriptions（例如 DeepSeek 仅支持文本，请在设置中为语音转写选用硅基流动 SenseVoice 或 OpenAI Whisper）"
                        else -> "语音转写失败（HTTP ${res.code}）"
                    }
                    throw IllegalStateException(friendly)
                }
                parseTranscriptionResponse(bodyStr)
            }
        }
    }

    private fun startTimer() {
        timerJob?.cancel()
        timerJob = scope.launch {
            var sec = 0
            while (isActive && (_state.value.phase == VoicePhase.LISTENING_SYSTEM || _state.value.phase == VoicePhase.RECORDING_CLOUD)) {
                _state.update { it.copy(elapsedSeconds = sec) }
                delay(1000)
                sec++
            }
        }
    }

    private fun cleanupInternal() {
        timerJob?.cancel()
        timerJob = null
        recordingJob?.cancel()
        recordingJob = null
        runCatching { audioRecord?.stop() }
        runCatching { audioRecord?.release() }
        audioRecord = null
        runCatching { speechRecognizer?.cancel() }
        runCatching { speechRecognizer?.destroy() }
        speechRecognizer = null
    }

    companion object {
        const val SAMPLE_RATE = 16_000
        const val MAX_RECORD_SECONDS = 120

        /**
         * 计算 PCM 16-bit 样本帧的归一化音量振幅（0.08f..1.0f），驱动真实声波动画。
         */
        fun computeNormalizedRms(samples: ShortArray, length: Int): Float {
            if (length <= 0) return 0.08f
            var sumSq = 0.0
            for (i in 0 until length) {
                val s = samples[i].toDouble()
                sumSq += s * s
            }
            val rms = sqrt(sumSq / length)
            // 正常人声 RMS 通常在 500..12000 区间
            return (rms / 7500.0).toFloat().coerceIn(0.08f, 1.0f)
        }

        /**
         * 将原始小端 PCM 字节流封装为标准 44 字节头 RIFF WAV 文件字节数组。
         */
        fun encodePcmToWav(
            pcmData: ByteArray,
            sampleRate: Int = SAMPLE_RATE,
            channels: Int = 1,
            bitsPerSample: Int = 16,
        ): ByteArray {
            val byteRate = sampleRate * channels * bitsPerSample / 8
            val blockAlign = (channels * bitsPerSample / 8).toShort()
            val dataSize = pcmData.size
            val totalDataLen = 36 + dataSize

            val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN).apply {
                put("RIFF".toByteArray(Charsets.US_ASCII))
                putInt(totalDataLen)
                put("WAVE".toByteArray(Charsets.US_ASCII))
                put("fmt ".toByteArray(Charsets.US_ASCII))
                putInt(16) // PCM chunk size
                putShort(1) // AudioFormat = 1 (PCM)
                putShort(channels.toShort())
                putInt(sampleRate)
                putInt(byteRate)
                putShort(blockAlign)
                putShort(bitsPerSample.toShort())
                put("data".toByteArray(Charsets.US_ASCII))
                putInt(dataSize)
            }.array()

            val out = ByteArray(44 + dataSize)
            System.arraycopy(header, 0, out, 0, 44)
            System.arraycopy(pcmData, 0, out, 44, dataSize)
            return out
        }

        /**
         * 解析 OpenAI / 硅基流动 / Faster-Whisper 转写响应，并清理 SenseVoice 情绪标签前缀（如 <|zh|><|NEUTRAL|>）。
         */
        fun parseTranscriptionResponse(rawBody: String): String {
            val trimmed = rawBody.trim()
            val rawText = if (trimmed.startsWith("{")) {
                runCatching {
                    ApiClientFactory.json.parseToJsonElement(trimmed).jsonObject["text"]?.jsonPrimitive?.content.orEmpty()
                }.getOrDefault(trimmed)
            } else {
                trimmed
            }
            return rawText
                .replace(Regex("<\\|[^|>]+\\|>"), "")
                .trim()
        }
    }
}
