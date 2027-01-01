package com.shinian.app

import android.app.Application
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import com.shinian.app.core.focus.FocusTimerService
import com.shinian.app.core.notification.ScheduleReminderScheduler
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.vision.VisionCaptureEngine
import com.shinian.app.core.voice.VoiceCaptureEngine
import com.shinian.app.data.local.ShinianDatabase
import com.shinian.app.data.remote.ApiClientFactory
import com.shinian.app.data.remote.PersistentSessionCookieJar
import com.shinian.app.data.remote.ShinianApiService
import com.shinian.app.data.repository.AuthRepository
import com.shinian.app.data.repository.CaptureRepository
import com.shinian.app.data.repository.CompanionRepository
import com.shinian.app.data.repository.MemoryRepository
import com.shinian.app.data.repository.ScheduleRepository
import com.shinian.app.data.repository.TodayRepository
import com.shinian.app.data.sync.SyncEngine
import com.shinian.app.widget.ShinianWidgetManager
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

class AppContainer(application: Application) {
    val preferences = AppPreferences(application)
    val database = ShinianDatabase.getInstance(application)
    val cookieJar = PersistentSessionCookieJar(preferences)

    /**
     * 拾念服务端专用 OkHttpClient：
     * - 实时读取 preferences.getLatestServerUrlSync()，彻底避免异步缓存竞态导致登录打错地址；
     * - 附带 Keystore 加密会话 CookieJar（仅用于普通业务接口，/api/agent/v1/ 自动隔离）。
     */
    val okHttpClient = ApiClientFactory.createOkHttpClient(
        serverUrlProvider = { preferences.getLatestServerUrlSync() },
        cookieJar = cookieJar,
    )

    /**
     * 手机端直连自定义大模型 API 专用 OkHttpClient：
     * - 完全独立，不携带任何拾念会话 Cookie 或同步设备令牌，严守认证隔离边界。
     */
    val directAiHttpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(90, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .build()

    val apiService: ShinianApiService = ApiClientFactory.createService(okHttpClient)

    val syncEngine = SyncEngine(
        context = application,
        database = database,
        preferences = preferences,
    )

    val authRepository = AuthRepository(
        context = application,
        preferences = preferences,
        api = apiService,
        cookieJar = cookieJar,
        syncEngine = syncEngine,
    )

    val captureRepository = CaptureRepository(
        database = database,
        preferences = preferences,
        api = apiService,
    )

    val scheduleRepository = ScheduleRepository(
        context = application,
        database = database,
        preferences = preferences,
        api = apiService,
    )

    val todayRepository = TodayRepository(
        database = database,
        preferences = preferences,
        api = apiService,
        captureRepository = captureRepository,
        scheduleRepository = scheduleRepository,
    )

    val memoryRepository = MemoryRepository(
        database = database,
        preferences = preferences,
        api = apiService,
    )

    val companionRepository = CompanionRepository(
        database = database,
        preferences = preferences,
        shinianHttpClient = okHttpClient,
        directAiHttpClient = directAiHttpClient,
        api = apiService,
    )

    val voiceCaptureEngine = VoiceCaptureEngine(
        context = application,
        preferences = preferences,
        directHttpClient = directAiHttpClient,
    )

    val visionCaptureEngine = VisionCaptureEngine(
        context = application,
        preferences = preferences,
        directAiHttpClient = directAiHttpClient,
    )
}

class ShinianApp : Application() {
    lateinit var container: AppContainer
        private set

    override fun onCreate() {
        super.onCreate()
        ShinianWidgetManager.init(this)
        container = AppContainer(this)
        ScheduleReminderScheduler.ensureChannel(this)
        FocusTimerService.ensureChannels(this)
        registerDynamicAppShortcuts()
    }

    /**
     * 注册桌面长按 App 图标的 3 枚原生系统快捷方式（动态适配 Debug/Release 包名，永不失效）。
     */
    private fun registerDynamicAppShortcuts() {
        runCatching {
            val quickCapture = ShortcutInfoCompat.Builder(this, "shortcut_quick_capture")
                .setShortLabel(getString(R.string.shortcut_quick_capture))
                .setLongLabel("3 秒记一条念头")
                .setIcon(IconCompat.createWithResource(this, R.drawable.ic_tile_capture))
                .setIntent(MainActivity.createShortcutIntent(this, MainActivity.ACTION_QUICK_CAPTURE))
                .build()

            val voiceCapture = ShortcutInfoCompat.Builder(this, "shortcut_voice_capture")
                .setShortLabel(getString(R.string.shortcut_voice_capture))
                .setLongLabel("立即开麦语音速记")
                .setIcon(IconCompat.createWithResource(this, R.drawable.ic_shortcut_mic))
                .setIntent(MainActivity.createShortcutIntent(this, MainActivity.ACTION_VOICE_CAPTURE))
                .build()

            val companion = ShortcutInfoCompat.Builder(this, "shortcut_ai_companion")
                .setShortLabel(getString(R.string.shortcut_ai_companion))
                .setLongLabel("与拾念 AI 成长伙伴聊聊")
                .setIcon(IconCompat.createWithResource(this, R.drawable.ic_shortcut_spark))
                .setIntent(MainActivity.createShortcutIntent(this, MainActivity.ACTION_OPEN_COMPANION))
                .build()

            ShortcutManagerCompat.setDynamicShortcuts(this, listOf(quickCapture, voiceCapture, companion))
        }
    }
}
