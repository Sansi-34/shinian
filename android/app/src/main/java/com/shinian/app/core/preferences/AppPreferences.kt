package com.shinian.app.core.preferences

import android.content.Context
import android.os.Build
import androidx.datastore.core.DataStore
import androidx.datastore.preferences.core.Preferences
import androidx.datastore.preferences.core.booleanPreferencesKey
import androidx.datastore.preferences.core.edit
import androidx.datastore.preferences.core.intPreferencesKey
import androidx.datastore.preferences.core.longPreferencesKey
import androidx.datastore.preferences.core.stringPreferencesKey
import androidx.datastore.preferences.preferencesDataStore
import com.shinian.app.core.security.KeystoreCrypto
import com.shinian.app.ui.theme.ThemeMode
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.UUID

private val Context.shinianDataStore: DataStore<Preferences> by preferencesDataStore(name = "shinian_prefs")

enum class AppMode(val key: String, val label: String) {
    OFFLINE("offline", "独立离线模式"),
    LINKED("linked", "联动模式");

    companion object {
        fun fromKey(raw: String?): AppMode = entries.firstOrNull { it.key == raw } ?: OFFLINE
    }
}

enum class AiEngineMode(val key: String, val label: String) {
    DIRECT_API("direct", "手机直连 API"),
    SERVER_PROXY("server", "拾念服务端 AI");

    companion object {
        fun fromKey(raw: String?): AiEngineMode = entries.firstOrNull { it.key == raw } ?: DIRECT_API
    }
}

enum class VoiceEngineMode(val key: String, val label: String) {
    AUTO("auto", "智能自动"),
    SYSTEM_SPEECH("system", "系统实时听写"),
    CLOUD_STT("cloud", "录音云端转写");

    companion object {
        fun fromKey(raw: String?): VoiceEngineMode = entries.firstOrNull { it.key == raw } ?: AUTO
    }
}

data class UserSettings(
    val themeMode: ThemeMode = ThemeMode.SYSTEM,
    val appMode: AppMode = AppMode.OFFLINE,
    val serverUrl: String = "",
    val username: String = "",
    val accountId: String = "",
    val isLoggedIn: Boolean = false,
    val syncEnabled: Boolean = false,
    val hasSyncToken: Boolean = false,
    val deviceId: String = "",
    val deviceName: String = "",
    val lastPulledSeq: Long = 0L,
    val lastSyncAt: Long = 0L,
    val lastSyncStatus: String = "idle",
    val lastSyncMessage: String = "",
    // 0.1.6 设备绑定与工作空间强隔离状态
    val boundServerUrl: String = "",
    val boundWorkspaceId: String = "",
    val boundAccountId: String = "",
    val boundTokenId: String = "",
    val boundTokenName: String = "",
    val bindingEpoch: Long = 0L,
    val syncFirstConfirmDone: Boolean = false,
    val syncPausedReason: String = "",
    val scheduleReminderEnabled: Boolean = true,
    // 手机端直连自定义大模型 API 配置（BYOK，Key 经 Android Keystore 加密存储）
    val aiEngineMode: AiEngineMode = AiEngineMode.DIRECT_API,
    val aiConfigName: String = "",
    val aiApiBaseUrl: String = "",
    val aiModelId: String = "",
    val hasAiApiKey: Boolean = false,
    val aiInjectLocalContext: Boolean = true,
    val longTermMemoryEnabled: Boolean = true,
    // 用户 MBTI 人格与个人习惯 DIY 画像
    val persona: PersonaProfile = PersonaProfile(),
    // 语音速记与转写（STT）引擎配置
    val voiceEngineMode: VoiceEngineMode = VoiceEngineMode.AUTO,
    val sttApiBaseUrl: String = "",
    val sttModelId: String = "FunAudioLLM/SenseVoiceSmall",
    val hasSttApiKey: Boolean = false,
    // 生物识别指纹 / 面容隐私锁与防窥配置
    val biometricLockEnabled: Boolean = false,
    val biometricLockTimeoutSeconds: Int = 60, // 0=立即, 60=1分钟, 300=5分钟
) {
    val isCloudSttReady: Boolean
        get() = (sttApiBaseUrl.isNotBlank() || aiApiBaseUrl.isNotBlank()) && sttModelId.isNotBlank() &&
            (hasSttApiKey || hasAiApiKey || effectiveSttBaseUrl.contains("192.168.") || effectiveSttBaseUrl.contains("127.0.0.1") || effectiveSttBaseUrl.contains("localhost"))

    val effectiveSttBaseUrl: String
        get() = sttApiBaseUrl.ifBlank { aiApiBaseUrl }
    val isDirectAiConfigured: Boolean
        get() = aiApiBaseUrl.isNotBlank() && aiModelId.isNotBlank()

    val aiSummaryLabel: String
        get() = when (aiEngineMode) {
            AiEngineMode.DIRECT_API -> {
                if (isDirectAiConfigured) {
                    val name = aiConfigName.ifBlank { "自定义 API" }
                    "$name · $aiModelId"
                } else {
                    "未配置 API 网址 · 点击设置"
                }
            }
            AiEngineMode.SERVER_PROXY -> {
                if (appMode == AppMode.LINKED && isLoggedIn) {
                    "拾念服务端模型"
                } else {
                    "需先连接拾念服务端"
                }
            }
        }
}

class AppPreferences(private val context: Context) {
    private object Keys {
        val THEME_MODE = stringPreferencesKey("theme_mode")
        val APP_MODE = stringPreferencesKey("app_mode")
        val SERVER_URL = stringPreferencesKey("server_url")
        val USERNAME = stringPreferencesKey("username")
        val ACCOUNT_ID = stringPreferencesKey("account_id")
        val SESSION_COOKIE_ENC = stringPreferencesKey("session_cookie_enc")
        val SYNC_TOKEN_ENC = stringPreferencesKey("sync_token_enc")
        val SYNC_ENABLED = booleanPreferencesKey("sync_enabled")
        val DEVICE_ID = stringPreferencesKey("device_id")
        val DEVICE_NAME = stringPreferencesKey("device_name")
        val LAST_PULLED_SEQ = longPreferencesKey("last_pulled_seq")
        val LAST_SYNC_AT = longPreferencesKey("last_sync_at")
        val LAST_SYNC_STATUS = stringPreferencesKey("last_sync_status")
        val LAST_SYNC_MESSAGE = stringPreferencesKey("last_sync_message")
        val BOUND_SERVER_URL = stringPreferencesKey("bound_server_url")
        val BOUND_WORKSPACE_ID = stringPreferencesKey("bound_workspace_id")
        val BOUND_ACCOUNT_ID = stringPreferencesKey("bound_account_id")
        val BOUND_TOKEN_ID = stringPreferencesKey("bound_token_id")
        val BOUND_TOKEN_NAME = stringPreferencesKey("bound_token_name")
        val BINDING_EPOCH = longPreferencesKey("binding_epoch")
        val SYNC_FIRST_CONFIRM_DONE = booleanPreferencesKey("sync_first_confirm_done")
        val SYNC_PAUSED_REASON = stringPreferencesKey("sync_paused_reason")
        val SCHEDULE_REMINDER = booleanPreferencesKey("schedule_reminder_enabled")
        // 大模型配置
        val AI_ENGINE_MODE = stringPreferencesKey("ai_engine_mode")
        val AI_CONFIG_NAME = stringPreferencesKey("ai_config_name")
        val AI_API_BASE_URL = stringPreferencesKey("ai_api_base_url")
        val AI_MODEL_ID = stringPreferencesKey("ai_model_id")
        val AI_API_KEY_ENC = stringPreferencesKey("ai_api_key_enc")
        val AI_INJECT_LOCAL_CONTEXT = booleanPreferencesKey("ai_inject_local_context")
        val LONG_TERM_MEMORY_ENABLED = booleanPreferencesKey("long_term_memory_enabled")
        // 个性化 DIY 画像
        val PERSONA_NICKNAME = stringPreferencesKey("persona_nickname")
        val PERSONA_MBTI = stringPreferencesKey("persona_mbti")
        val PERSONA_MOTTO = stringPreferencesKey("persona_motto")
        val PERSONA_BIO = stringPreferencesKey("persona_bio")
        val PERSONA_CHRONOTYPE = stringPreferencesKey("persona_chronotype")
        val PERSONA_FOCUS_MINUTES = intPreferencesKey("persona_focus_minutes")
        val PERSONA_TONE = stringPreferencesKey("persona_tone")
        val PERSONA_VERBOSITY = stringPreferencesKey("persona_verbosity")
        val PERSONA_CUSTOM_AI_RULE = stringPreferencesKey("persona_custom_ai_rule")
        val PERSONA_ACCENT = stringPreferencesKey("persona_accent")
        val PERSONA_LIQUID_GLASS = stringPreferencesKey("persona_liquid_glass")
        val PERSONA_TODAY_ORDER = stringPreferencesKey("persona_today_order")
        val PERSONA_TODAY_HIDDEN = stringPreferencesKey("persona_today_hidden")
        val PERSONA_DEFAULT_CAPTURE = stringPreferencesKey("persona_default_capture")
        val PERSONA_DEFAULT_EXPLORE = stringPreferencesKey("persona_default_explore")
        // 语音转写配置
        val VOICE_ENGINE_MODE = stringPreferencesKey("voice_engine_mode")
        val STT_API_BASE_URL = stringPreferencesKey("stt_api_base_url")
        val STT_MODEL_ID = stringPreferencesKey("stt_model_id")
        val STT_API_KEY_ENC = stringPreferencesKey("stt_api_key_enc")
        // 隐私锁配置
        val BIOMETRIC_LOCK_ENABLED = booleanPreferencesKey("biometric_lock_enabled")
        val BIOMETRIC_LOCK_TIMEOUT_SEC = intPreferencesKey("biometric_lock_timeout_sec")
    }

    /**
     * 同步内存镜像：消除 DataStore 异步收集导致的“保存新服务器地址后立即登录仍发往旧地址”竞态问题。
     */
    @Volatile
    private var syncedServerUrl: String? = null

    val settingsFlow: Flow<UserSettings> = context.shinianDataStore.data.map { prefs ->
        val cookieEnc = prefs[Keys.SESSION_COOKIE_ENC].orEmpty()
        val syncTokenEnc = prefs[Keys.SYNC_TOKEN_ENC].orEmpty()
        val aiApiKeyEnc = prefs[Keys.AI_API_KEY_ENC].orEmpty()
        val serverUrl = prefs[Keys.SERVER_URL].orEmpty()
        syncedServerUrl = serverUrl
        UserSettings(
            themeMode = ThemeMode.fromKey(prefs[Keys.THEME_MODE]),
            appMode = AppMode.fromKey(prefs[Keys.APP_MODE]),
            serverUrl = serverUrl,
            username = prefs[Keys.USERNAME].orEmpty(),
            accountId = prefs[Keys.ACCOUNT_ID].orEmpty(),
            isLoggedIn = prefs[Keys.ACCOUNT_ID].orEmpty().isNotBlank() &&
                (cookieEnc.isNotBlank() || serverUrl.isNotBlank()),
            syncEnabled = prefs[Keys.SYNC_ENABLED] ?: false,
            hasSyncToken = syncTokenEnc.isNotBlank(),
            deviceId = prefs[Keys.DEVICE_ID].orEmpty(),
            deviceName = prefs[Keys.DEVICE_NAME].orEmpty().ifBlank { defaultDeviceName() },
            lastPulledSeq = prefs[Keys.LAST_PULLED_SEQ] ?: 0L,
            lastSyncAt = prefs[Keys.LAST_SYNC_AT] ?: 0L,
            lastSyncStatus = prefs[Keys.LAST_SYNC_STATUS] ?: "idle",
            lastSyncMessage = prefs[Keys.LAST_SYNC_MESSAGE].orEmpty(),
            boundServerUrl = prefs[Keys.BOUND_SERVER_URL].orEmpty(),
            boundWorkspaceId = prefs[Keys.BOUND_WORKSPACE_ID].orEmpty(),
            boundAccountId = prefs[Keys.BOUND_ACCOUNT_ID].orEmpty(),
            boundTokenId = prefs[Keys.BOUND_TOKEN_ID].orEmpty(),
            boundTokenName = prefs[Keys.BOUND_TOKEN_NAME].orEmpty(),
            bindingEpoch = prefs[Keys.BINDING_EPOCH] ?: 0L,
            syncFirstConfirmDone = prefs[Keys.SYNC_FIRST_CONFIRM_DONE] ?: false,
            syncPausedReason = prefs[Keys.SYNC_PAUSED_REASON].orEmpty(),
            scheduleReminderEnabled = prefs[Keys.SCHEDULE_REMINDER] ?: true,
            aiEngineMode = AiEngineMode.fromKey(prefs[Keys.AI_ENGINE_MODE]),
            aiConfigName = prefs[Keys.AI_CONFIG_NAME].orEmpty(),
            aiApiBaseUrl = prefs[Keys.AI_API_BASE_URL].orEmpty(),
            aiModelId = prefs[Keys.AI_MODEL_ID].orEmpty(),
            hasAiApiKey = aiApiKeyEnc.isNotBlank(),
            aiInjectLocalContext = prefs[Keys.AI_INJECT_LOCAL_CONTEXT] ?: true,
            longTermMemoryEnabled = prefs[Keys.LONG_TERM_MEMORY_ENABLED] ?: true,
            persona = PersonaProfile(
                nickname = prefs[Keys.PERSONA_NICKNAME].orEmpty(),
                mbtiCode = prefs[Keys.PERSONA_MBTI].orEmpty(),
                customMotto = prefs[Keys.PERSONA_MOTTO].orEmpty(),
                personalBio = prefs[Keys.PERSONA_BIO].orEmpty(),
                chronotype = Chronotype.fromKey(prefs[Keys.PERSONA_CHRONOTYPE]),
                focusDurationMinutes = (prefs[Keys.PERSONA_FOCUS_MINUTES] ?: 60).coerceIn(15, 180),
                companionTone = CompanionTone.fromKey(prefs[Keys.PERSONA_TONE]),
                replyVerbosity = ReplyVerbosity.fromKey(prefs[Keys.PERSONA_VERBOSITY]),
                customAiRule = prefs[Keys.PERSONA_CUSTOM_AI_RULE].orEmpty(),
                accentPreset = AccentColorPreset.fromKey(prefs[Keys.PERSONA_ACCENT]),
                liquidGlassStyle = LiquidGlassStyle.fromKey(prefs[Keys.PERSONA_LIQUID_GLASS]),
                todayModulesOrder = TodayModuleKey.decodeOrder(prefs[Keys.PERSONA_TODAY_ORDER]),
                hiddenTodayModules = TodayModuleKey.decodeHidden(prefs[Keys.PERSONA_TODAY_HIDDEN]),
                defaultCaptureKey = prefs[Keys.PERSONA_DEFAULT_CAPTURE].orEmpty().ifBlank { "thought" },
                defaultExploreKey = prefs[Keys.PERSONA_DEFAULT_EXPLORE].orEmpty().ifBlank { "flow" },
            ),
            voiceEngineMode = VoiceEngineMode.fromKey(prefs[Keys.VOICE_ENGINE_MODE]),
            sttApiBaseUrl = prefs[Keys.STT_API_BASE_URL].orEmpty(),
            sttModelId = prefs[Keys.STT_MODEL_ID].orEmpty().ifBlank { "FunAudioLLM/SenseVoiceSmall" },
            hasSttApiKey = prefs[Keys.STT_API_KEY_ENC].orEmpty().isNotBlank(),
            biometricLockEnabled = prefs[Keys.BIOMETRIC_LOCK_ENABLED] ?: false,
            biometricLockTimeoutSeconds = (prefs[Keys.BIOMETRIC_LOCK_TIMEOUT_SEC] ?: 60).coerceIn(0, 3600),
        )
    }

    fun getLatestServerUrlSync(): String {
        syncedServerUrl?.let { return it }
        return runBlocking {
            val loaded = context.shinianDataStore.data.first()[Keys.SERVER_URL].orEmpty()
            syncedServerUrl = loaded
            loaded
        }
    }

    suspend fun getSettingsSnapshot(): UserSettings = settingsFlow.first()

    suspend fun ensureDeviceIdentity(): Pair<String, String> {
        val current = getSettingsSnapshot()
        if (current.deviceId.isNotBlank()) {
            return current.deviceId to current.deviceName
        }
        val newId = "android_${UUID.randomUUID().toString().replace("-", "").take(16)}"
        val newName = defaultDeviceName()
        context.shinianDataStore.edit { prefs ->
            prefs[Keys.DEVICE_ID] = newId
            prefs[Keys.DEVICE_NAME] = newName
        }
        return newId to newName
    }

    suspend fun setThemeMode(mode: ThemeMode) {
        context.shinianDataStore.edit { it[Keys.THEME_MODE] = mode.key }
    }

    suspend fun setLiquidGlassStyle(style: LiquidGlassStyle) {
        context.shinianDataStore.edit { it[Keys.PERSONA_LIQUID_GLASS] = style.key }
    }

    suspend fun setAppMode(mode: AppMode) {
        context.shinianDataStore.edit {
            it[Keys.APP_MODE] = mode.key
            if (mode == AppMode.OFFLINE) {
                it[Keys.SYNC_ENABLED] = false
            }
        }
    }

    /**
     * 更新服务器地址，同步刷新内存镜像，返回是否发生了地址变更。
     * 注意：地址变化时递增 bindingEpoch 并清理旧会话与旧同步绑定元数据（调用方应先归档保全旧工作空间本地草稿）。
     */
    suspend fun setServerUrl(rawUrl: String): Pair<String, Boolean> {
        val normalized = normalizeServerUrl(rawUrl)
        var changed = false
        syncedServerUrl = normalized
        context.shinianDataStore.edit { prefs ->
            val oldUrl = prefs[Keys.SERVER_URL].orEmpty()
            changed = oldUrl != normalized
            prefs[Keys.SERVER_URL] = normalized
            if (changed) {
                prefs.remove(Keys.SESSION_COOKIE_ENC)
                prefs.remove(Keys.ACCOUNT_ID)
                prefs.remove(Keys.SYNC_TOKEN_ENC)
                prefs.remove(Keys.BOUND_SERVER_URL)
                prefs.remove(Keys.BOUND_WORKSPACE_ID)
                prefs.remove(Keys.BOUND_ACCOUNT_ID)
                prefs.remove(Keys.BOUND_TOKEN_ID)
                prefs.remove(Keys.BOUND_TOKEN_NAME)
                prefs[Keys.SYNC_ENABLED] = false
                prefs[Keys.SYNC_FIRST_CONFIRM_DONE] = false
                prefs[Keys.SYNC_PAUSED_REASON] = ""
                prefs[Keys.LAST_PULLED_SEQ] = 0L
                prefs[Keys.BINDING_EPOCH] = (prefs[Keys.BINDING_EPOCH] ?: 0L) + 1L
            }
        }
        return normalized to changed
    }

    /**
     * 仅记录已验证绑定好的同步设备令牌与工作空间信息（配对码与旧令牌核验通过后统一调用）。
     * 绝不自动打开 syncEnabled，首次同步开关与合并范围保持由用户显式确认。
     */
    suspend fun bindVerifiedSyncDevice(
        serverUrl: String,
        workspaceId: String,
        accountId: String,
        rawToken: String,
        tokenId: String,
        tokenName: String,
        resetCursor: Boolean,
    ) {
        val normalized = normalizeServerUrl(serverUrl)
        val encrypted = KeystoreCrypto.encrypt(rawToken.trim())
        syncedServerUrl = normalized
        context.shinianDataStore.edit { prefs ->
            prefs[Keys.SERVER_URL] = normalized
            prefs[Keys.APP_MODE] = AppMode.LINKED.key
            prefs[Keys.SYNC_TOKEN_ENC] = encrypted
            prefs[Keys.BOUND_SERVER_URL] = normalized
            prefs[Keys.BOUND_WORKSPACE_ID] = workspaceId.trim()
            prefs[Keys.BOUND_ACCOUNT_ID] = accountId.trim()
            prefs[Keys.BOUND_TOKEN_ID] = tokenId.trim()
            prefs[Keys.BOUND_TOKEN_NAME] = tokenName.trim()
            prefs[Keys.SYNC_PAUSED_REASON] = ""
            if (resetCursor) {
                prefs[Keys.LAST_PULLED_SEQ] = 0L
                prefs[Keys.SYNC_ENABLED] = false
                prefs[Keys.SYNC_FIRST_CONFIRM_DONE] = false
                prefs[Keys.BINDING_EPOCH] = (prefs[Keys.BINDING_EPOCH] ?: 0L) + 1L
            }
        }
    }

    suspend fun clearSyncBindingOnly() {
        context.shinianDataStore.edit { prefs ->
            prefs.remove(Keys.SYNC_TOKEN_ENC)
            prefs.remove(Keys.BOUND_SERVER_URL)
            prefs.remove(Keys.BOUND_WORKSPACE_ID)
            prefs.remove(Keys.BOUND_ACCOUNT_ID)
            prefs.remove(Keys.BOUND_TOKEN_ID)
            prefs.remove(Keys.BOUND_TOKEN_NAME)
            prefs[Keys.SYNC_ENABLED] = false
            prefs[Keys.SYNC_FIRST_CONFIRM_DONE] = false
            prefs[Keys.SYNC_PAUSED_REASON] = ""
            prefs[Keys.LAST_PULLED_SEQ] = 0L
            prefs[Keys.BINDING_EPOCH] = (prefs[Keys.BINDING_EPOCH] ?: 0L) + 1L
        }
    }

    suspend fun bumpBindingEpoch(): Long {
        var next = 1L
        context.shinianDataStore.edit { prefs ->
            next = (prefs[Keys.BINDING_EPOCH] ?: 0L) + 1L
            prefs[Keys.BINDING_EPOCH] = next
        }
        return next
    }

    suspend fun markFirstSyncConfirmed() {
        context.shinianDataStore.edit { it[Keys.SYNC_FIRST_CONFIRM_DONE] = true }
    }

    suspend fun pauseSyncWithReason(reason: String, lastPulledSeq: Long? = null) {
        context.shinianDataStore.edit { prefs ->
            prefs[Keys.SYNC_ENABLED] = false
            prefs[Keys.SYNC_PAUSED_REASON] = reason
            if (lastPulledSeq != null) {
                prefs[Keys.LAST_PULLED_SEQ] = lastPulledSeq
            }
            prefs[Keys.LAST_SYNC_AT] = System.currentTimeMillis()
            prefs[Keys.LAST_SYNC_STATUS] = "paused"
            prefs[Keys.LAST_SYNC_MESSAGE] = reason
        }
    }

    suspend fun clearSyncPausedReason() {
        context.shinianDataStore.edit { it[Keys.SYNC_PAUSED_REASON] = "" }
    }

    suspend fun saveSession(accountId: String, username: String, rawSessionCookie: String?) {
        context.shinianDataStore.edit { prefs ->
            prefs[Keys.ACCOUNT_ID] = accountId
            prefs[Keys.USERNAME] = username
            prefs[Keys.APP_MODE] = AppMode.LINKED.key
            if (!rawSessionCookie.isNullOrBlank()) {
                prefs[Keys.SESSION_COOKIE_ENC] = KeystoreCrypto.encrypt(rawSessionCookie)
            }
        }
    }

    suspend fun saveRawSessionCookie(rawCookie: String) {
        val encrypted = KeystoreCrypto.encrypt(rawCookie)
        context.shinianDataStore.edit { it[Keys.SESSION_COOKIE_ENC] = encrypted }
    }

    suspend fun getDecryptedSessionCookie(): String? {
        val enc = context.shinianDataStore.data.first()[Keys.SESSION_COOKIE_ENC] ?: return null
        return KeystoreCrypto.decrypt(enc)
    }

    suspend fun clearSession() {
        context.shinianDataStore.edit { prefs ->
            prefs.remove(Keys.SESSION_COOKIE_ENC)
            prefs.remove(Keys.ACCOUNT_ID)
            prefs.remove(Keys.USERNAME)
        }
    }

    suspend fun saveSyncToken(rawToken: String) {
        val trimmed = rawToken.trim()
        val encrypted = if (trimmed.isEmpty()) "" else KeystoreCrypto.encrypt(trimmed)
        context.shinianDataStore.edit { prefs ->
            if (encrypted.isEmpty()) {
                prefs.remove(Keys.SYNC_TOKEN_ENC)
                prefs[Keys.SYNC_ENABLED] = false
            } else {
                prefs[Keys.SYNC_TOKEN_ENC] = encrypted
            }
        }
    }

    suspend fun getDecryptedSyncToken(): String? {
        val enc = context.shinianDataStore.data.first()[Keys.SYNC_TOKEN_ENC] ?: return null
        return KeystoreCrypto.decrypt(enc)
    }

    suspend fun setSyncEnabled(enabled: Boolean) {
        context.shinianDataStore.edit { prefs ->
            prefs[Keys.SYNC_ENABLED] = enabled
            if (enabled) {
                prefs[Keys.APP_MODE] = AppMode.LINKED.key
            }
        }
    }

    suspend fun updateSyncProgress(lastPulledSeq: Long? = null, status: String, message: String) {
        context.shinianDataStore.edit { prefs ->
            if (lastPulledSeq != null) {
                prefs[Keys.LAST_PULLED_SEQ] = lastPulledSeq
            }
            prefs[Keys.LAST_SYNC_AT] = System.currentTimeMillis()
            prefs[Keys.LAST_SYNC_STATUS] = status
            prefs[Keys.LAST_SYNC_MESSAGE] = message
        }
    }

    suspend fun setScheduleReminderEnabled(enabled: Boolean) {
        context.shinianDataStore.edit { it[Keys.SCHEDULE_REMINDER] = enabled }
    }

    // ---------- 手机端大模型 API 配置 ----------

    suspend fun saveDirectAiConfig(
        engineMode: AiEngineMode,
        configName: String,
        rawBaseUrl: String,
        modelId: String,
        rawApiKey: String?, // null 表示保持现有已加密 Key 不变；空串表示清空
        injectLocalContext: Boolean,
    ) {
        val normalizedBase = normalizeAiApiBaseUrl(rawBaseUrl)
        val encryptedKey = rawApiKey?.trim()?.let { key ->
            if (key.isEmpty()) "" else KeystoreCrypto.encrypt(key)
        }
        context.shinianDataStore.edit { prefs ->
            prefs[Keys.AI_ENGINE_MODE] = engineMode.key
            prefs[Keys.AI_CONFIG_NAME] = configName.trim()
            prefs[Keys.AI_API_BASE_URL] = normalizedBase
            prefs[Keys.AI_MODEL_ID] = modelId.trim()
            prefs[Keys.AI_INJECT_LOCAL_CONTEXT] = injectLocalContext
            if (encryptedKey != null) {
                if (encryptedKey.isEmpty()) {
                    prefs.remove(Keys.AI_API_KEY_ENC)
                } else {
                    prefs[Keys.AI_API_KEY_ENC] = encryptedKey
                }
            }
        }
    }

    suspend fun setAiEngineMode(mode: AiEngineMode) {
        context.shinianDataStore.edit { it[Keys.AI_ENGINE_MODE] = mode.key }
    }

    suspend fun setLongTermMemoryEnabled(enabled: Boolean) {
        context.shinianDataStore.edit { it[Keys.LONG_TERM_MEMORY_ENABLED] = enabled }
    }

    suspend fun getDecryptedAiApiKey(): String? {
        val enc = context.shinianDataStore.data.first()[Keys.AI_API_KEY_ENC] ?: return null
        return KeystoreCrypto.decrypt(enc)
    }

    suspend fun saveVoiceSttConfig(
        mode: VoiceEngineMode,
        rawBaseUrl: String,
        modelId: String,
        rawApiKey: String?, // null 表示保持现有已加密 Key 不变
    ) {
        val cleanBase = normalizeAiApiBaseUrl(rawBaseUrl)
        val encryptedKey = rawApiKey?.trim()?.let { key ->
            if (key.isEmpty()) "" else KeystoreCrypto.encrypt(key)
        }
        context.shinianDataStore.edit { prefs ->
            prefs[Keys.VOICE_ENGINE_MODE] = mode.key
            prefs[Keys.STT_API_BASE_URL] = cleanBase
            prefs[Keys.STT_MODEL_ID] = modelId.trim().ifBlank { "FunAudioLLM/SenseVoiceSmall" }
            if (encryptedKey != null) {
                if (encryptedKey.isEmpty()) prefs.remove(Keys.STT_API_KEY_ENC)
                else prefs[Keys.STT_API_KEY_ENC] = encryptedKey
            }
        }
    }

    suspend fun getDecryptedSttApiKey(): String? {
        val prefs = context.shinianDataStore.data.first()
        val own = prefs[Keys.STT_API_KEY_ENC]
        if (!own.isNullOrBlank()) return KeystoreCrypto.decrypt(own)
        val fallback = prefs[Keys.AI_API_KEY_ENC] ?: return null
        return KeystoreCrypto.decrypt(fallback)
    }

    suspend fun setBiometricLockEnabled(enabled: Boolean) {
        context.shinianDataStore.edit { it[Keys.BIOMETRIC_LOCK_ENABLED] = enabled }
    }

    suspend fun setBiometricLockTimeout(seconds: Int) {
        context.shinianDataStore.edit { it[Keys.BIOMETRIC_LOCK_TIMEOUT_SEC] = seconds.coerceIn(0, 3600) }
    }

    // ---------- 个性画像与习惯 DIY 持久化 ----------

    suspend fun savePersonaProfile(profile: PersonaProfile) {
        context.shinianDataStore.edit { prefs ->
            prefs[Keys.PERSONA_NICKNAME] = profile.nickname.trim()
            prefs[Keys.PERSONA_MBTI] = profile.mbtiCode.trim().uppercase()
            prefs[Keys.PERSONA_MOTTO] = profile.customMotto.trim()
            prefs[Keys.PERSONA_BIO] = profile.personalBio.trim()
            prefs[Keys.PERSONA_CHRONOTYPE] = profile.chronotype.key
            prefs[Keys.PERSONA_FOCUS_MINUTES] = profile.focusDurationMinutes.coerceIn(15, 180)
            prefs[Keys.PERSONA_TONE] = profile.companionTone.key
            prefs[Keys.PERSONA_VERBOSITY] = profile.replyVerbosity.key
            prefs[Keys.PERSONA_CUSTOM_AI_RULE] = profile.customAiRule.trim()
            prefs[Keys.PERSONA_ACCENT] = profile.accentPreset.key
            prefs[Keys.PERSONA_LIQUID_GLASS] = profile.liquidGlassStyle.key
            prefs[Keys.PERSONA_TODAY_ORDER] = TodayModuleKey.encodeOrder(profile.todayModulesOrder)
            prefs[Keys.PERSONA_TODAY_HIDDEN] = TodayModuleKey.encodeHidden(profile.hiddenTodayModules)
            prefs[Keys.PERSONA_DEFAULT_CAPTURE] = profile.defaultCaptureKey
            prefs[Keys.PERSONA_DEFAULT_EXPLORE] = profile.defaultExploreKey
        }
    }

    companion object {
        private val KNOWN_APP_SUFFIXES = listOf(
            "/api/session/create",
            "/api/session/check",
            "/api",
            "/login",
            "/today",
            "/schedule",
            "/explore",
            "/settings",
            "/captures",
        )

        fun defaultDeviceName(): String {
            val brand = Build.MANUFACTURER?.replaceFirstChar { it.uppercase() }.orEmpty()
            val model = Build.MODEL.orEmpty()
            val combined = "$brand $model".trim()
            return if (combined.isNotBlank()) "$combined (拾念 Android)" else "拾念 Android 手机"
        }

        /**
         * 容错清洗拾念服务器地址：
         * - 替换中文全角冒号与全角斜杠、清除所有误贴空白字符；
         * - 剥离浏览器复制带来的 #hash、?query 以及常见前端页面路径尾巴（/login、/today 等）；
         * - 保留合法反向代理子路径（如 https://example.com/shinian）；
         * - 缺失协议头时自动补齐 http://（公网标准域名若用户输入 https:// 则原样保留）。
         */
        fun normalizeServerUrl(raw: String): String {
            var cleaned = raw
                .replace("：", ":")
                .replace("／", "/")
                .replace(Regex("\\s+"), "")
                .trim()
            if (cleaned.isEmpty()) return ""

            // 去除 #hash 和 ?query
            cleaned = cleaned.substringBefore("#").substringBefore("?")
            if (!cleaned.startsWith("http://", ignoreCase = true) &&
                !cleaned.startsWith("https://", ignoreCase = true)
            ) {
                cleaned = "http://$cleaned"
            }
            cleaned = cleaned.removeSuffix("/")

            // 校验合法 URL 并智能剥离常见前端路由尾巴
            val parsed = cleaned.toHttpUrlOrNull() ?: return cleaned
            var path = parsed.encodedPath.removeSuffix("/")
            for (suffix in KNOWN_APP_SUFFIXES) {
                if (path.equals(suffix, ignoreCase = true)) {
                    path = ""
                    break
                }
                if (path.endsWith(suffix, ignoreCase = true)) {
                    path = path.dropLast(suffix.length).removeSuffix("/")
                    break
                }
            }
            val portPart = if ((parsed.scheme == "http" && parsed.port == 80) ||
                (parsed.scheme == "https" && parsed.port == 443)
            ) "" else ":${parsed.port}"
            val hostPart = if (parsed.host.contains(":")) "[${parsed.host}]" else parsed.host
            return "${parsed.scheme}://$hostPart$portPart$path"
        }

        /**
         * 规范化 OpenAI 兼容大模型 API 网址（Base URL）：
         * - 自动去掉用户误填的 `/chat/completions` 或 `/models` 后缀；
         * - 自动修全角符号与空白；无协议头时对局域网/localhost 补 http://，其余补 https://。
         */
        fun normalizeAiApiBaseUrl(raw: String): String {
            var cleaned = raw
                .replace("：", ":")
                .replace("／", "/")
                .replace(Regex("\\s+"), "")
                .trim()
            if (cleaned.isEmpty()) return ""

            cleaned = cleaned.substringBefore("#").substringBefore("?")
            if (!cleaned.startsWith("http://", ignoreCase = true) &&
                !cleaned.startsWith("https://", ignoreCase = true)
            ) {
                val lower = cleaned.lowercase()
                val isLocal = lower.startsWith("localhost") ||
                    lower.startsWith("127.") ||
                    lower.startsWith("10.") ||
                    lower.startsWith("192.168.") ||
                    lower.startsWith("172.")
                cleaned = if (isLocal) "http://$cleaned" else "https://$cleaned"
            }
            cleaned = cleaned.removeSuffix("/")
            listOf("/chat/completions", "/completions", "/models").forEach { suffix ->
                if (cleaned.endsWith(suffix, ignoreCase = true)) {
                    cleaned = cleaned.dropLast(suffix.length).removeSuffix("/")
                }
            }
            return cleaned
        }
    }
}
