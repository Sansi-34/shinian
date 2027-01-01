package com.shinian.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.preferences.UserSettings
import com.shinian.app.core.security.BiometricLockHelper
import com.shinian.app.ui.components.BiometricLockOverlay
import com.shinian.app.ui.navigation.ShinianRootScaffold
import com.shinian.app.ui.theme.ShinianAppTheme
import kotlinx.coroutines.runBlocking

enum class LaunchShortcutAction {
    QUICK_CAPTURE,
    VOICE_CAPTURE,
    OPEN_COMPANION,
}

class MainActivity : FragmentActivity() {
    private var incomingSharedText by mutableStateOf<String?>(null)
    private var incomingSharedImageUri by mutableStateOf<Uri?>(null)
    private var pendingShortcut by mutableStateOf<LaunchShortcutAction?>(null)

    private var isLocked by mutableStateOf(false)
    private var lockError by mutableStateOf<String?>(null)
    private var lastBackgroundAtMs: Long = 0L
    private var lockEnabledSnapshot: Boolean = false
    private var lockTimeoutSecondsSnapshot: Int = 60
    private var authPromptInFlight: Boolean = false

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        handleIncomingIntent(intent)

        val container = (application as ShinianApp).container
        // 冷启动同步读取隐私锁开关，避免主界面在未解锁前闪现一帧
        val initialSettings = runBlocking { container.preferences.getSettingsSnapshot() }
        lockEnabledSnapshot = initialSettings.biometricLockEnabled
        lockTimeoutSecondsSnapshot = initialSettings.biometricLockTimeoutSeconds
        if (lockEnabledSnapshot) {
            isLocked = true
        }

        setContent {
            val settings by container.authRepository.settingsFlow
                .collectAsStateWithLifecycle(initialValue = initialSettings)

            LaunchedEffect(settings.biometricLockEnabled, settings.biometricLockTimeoutSeconds) {
                lockEnabledSnapshot = settings.biometricLockEnabled
                lockTimeoutSecondsSnapshot = settings.biometricLockTimeoutSeconds
                applySecureWindowFlag(settings.biometricLockEnabled)
                if (!settings.biometricLockEnabled) {
                    isLocked = false
                    lockError = null
                }
            }

            ShinianAppTheme(
                themeMode = settings.themeMode,
                accentPreset = settings.persona.accentPreset,
                liquidGlassStyle = settings.persona.liquidGlassStyle,
            ) {
                Box(modifier = Modifier.fillMaxSize()) {
                    ShinianRootScaffold(
                        container = container,
                        incomingSharedText = if (isLocked) null else incomingSharedText,
                        onSharedTextConsumed = { incomingSharedText = null },
                        incomingSharedImageUri = if (isLocked) null else incomingSharedImageUri,
                        onSharedImageConsumed = { incomingSharedImageUri = null },
                        pendingShortcut = if (isLocked) null else pendingShortcut,
                        onShortcutConsumed = { pendingShortcut = null },
                    )

                    if (isLocked && settings.biometricLockEnabled) {
                        BiometricLockOverlay(
                            errorText = lockError,
                            onRequestUnlock = { triggerBiometricUnlock() },
                        )
                    }
                }
            }
        }
    }

    override fun onStart() {
        super.onStart()
        if (lastBackgroundAtMs > 0L && BiometricLockHelper.shouldRelock(
                lockEnabled = lockEnabledSnapshot,
                lastBackgroundAtMs = lastBackgroundAtMs,
                nowMs = System.currentTimeMillis(),
                timeoutSeconds = lockTimeoutSecondsSnapshot,
            )
        ) {
            isLocked = true
            lockError = null
        }
    }

    override fun onStop() {
        super.onStop()
        if (lockEnabledSnapshot && !isChangingConfigurations) {
            lastBackgroundAtMs = System.currentTimeMillis()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIncomingIntent(intent)
    }

    private fun applySecureWindowFlag(enabled: Boolean) {
        if (enabled) {
            window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        }
    }

    private fun triggerBiometricUnlock() {
        if (authPromptInFlight) return
        authPromptInFlight = true
        lockError = null
        BiometricLockHelper.authenticate(
            activity = this,
            onSuccess = {
                authPromptInFlight = false
                isLocked = false
                lockError = null
                lastBackgroundAtMs = 0L
            },
            onFailure = { msg ->
                authPromptInFlight = false
                lockError = msg
            },
        )
    }

    private fun handleIncomingIntent(intent: Intent?) {
        if (intent == null) return
        if (intent.action == Intent.ACTION_SEND && intent.type == "text/plain") {
            val shared = intent.getStringExtra(Intent.EXTRA_TEXT)
            if (!shared.isNullOrBlank()) {
                incomingSharedText = shared.trim()
                return
            }
        }
        if (intent.action == Intent.ACTION_SEND && intent.type?.startsWith("image/") == true) {
            val uri = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(Intent.EXTRA_STREAM)
            }
            if (uri != null) {
                incomingSharedImageUri = uri
                return
            }
        }
        when (intent.getStringExtra(EXTRA_SHORTCUT_ACTION) ?: intent.action) {
            ACTION_QUICK_CAPTURE -> pendingShortcut = LaunchShortcutAction.QUICK_CAPTURE
            ACTION_VOICE_CAPTURE -> pendingShortcut = LaunchShortcutAction.VOICE_CAPTURE
            ACTION_OPEN_COMPANION -> pendingShortcut = LaunchShortcutAction.OPEN_COMPANION
        }
    }

    companion object {
        const val EXTRA_SHORTCUT_ACTION = "com.shinian.app.EXTRA_SHORTCUT_ACTION"
        const val ACTION_QUICK_CAPTURE = "com.shinian.app.action.QUICK_CAPTURE"
        const val ACTION_VOICE_CAPTURE = "com.shinian.app.action.VOICE_CAPTURE"
        const val ACTION_OPEN_COMPANION = "com.shinian.app.action.OPEN_COMPANION"

        fun createShortcutIntent(context: Context, action: String): Intent =
            Intent(context, MainActivity::class.java).apply {
                this.action = action
                putExtra(EXTRA_SHORTCUT_ACTION, action)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            }
    }
}
