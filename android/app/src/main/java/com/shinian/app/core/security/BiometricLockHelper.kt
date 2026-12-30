package com.shinian.app.core.security

import android.content.Context
import android.os.Build
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity

enum class BiometricCapability(val label: String) {
    AVAILABLE("可用（指纹 / 面容 / 锁屏密码）"),
    NONE_ENROLLED("尚未设置锁屏密码或录入指纹"),
    UNAVAILABLE("当前设备不支持生物识别认证"),
}

/**
 * 拾念原生生物识别隐私锁工具：
 * - 同时兼容强/弱生物识别与系统设备凭据（锁屏 PIN/图案/密码），确保绝不因传感器问题把用户锁死。
 */
object BiometricLockHelper {
    private val ALLOWED_AUTHENTICATORS: Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            BiometricManager.Authenticators.BIOMETRIC_STRONG or
                BiometricManager.Authenticators.BIOMETRIC_WEAK or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL
        } else {
            BiometricManager.Authenticators.BIOMETRIC_WEAK or
                BiometricManager.Authenticators.DEVICE_CREDENTIAL
        }

    fun checkCapability(context: Context): BiometricCapability {
        val manager = BiometricManager.from(context)
        return when (manager.canAuthenticate(ALLOWED_AUTHENTICATORS)) {
            BiometricManager.BIOMETRIC_SUCCESS -> BiometricCapability.AVAILABLE
            BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED -> BiometricCapability.NONE_ENROLLED
            else -> BiometricCapability.UNAVAILABLE
        }
    }

    fun authenticate(
        activity: FragmentActivity,
        title: String = "解锁拾念 SHINIAN",
        subtitle: String = "使用指纹、面容或锁屏密码验证身份",
        onSuccess: () -> Unit,
        onFailure: (String) -> Unit,
    ) {
        val executor = ContextCompat.getMainExecutor(activity)
        val prompt = BiometricPrompt(
            activity,
            executor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    super.onAuthenticationSucceeded(result)
                    onSuccess()
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    super.onAuthenticationError(errorCode, errString)
                    val msg = when (errorCode) {
                        BiometricPrompt.ERROR_USER_CANCELED,
                        BiometricPrompt.ERROR_NEGATIVE_BUTTON,
                        BiometricPrompt.ERROR_CANCELED -> "已取消验证，点击下方按钮可重新解锁"
                        BiometricPrompt.ERROR_LOCKOUT,
                        BiometricPrompt.ERROR_LOCKOUT_PERMANENT -> "失败次数过多，请稍候或使用锁屏密码解锁"
                        else -> errString.toString().ifBlank { "身份验证未通过，请重试" }
                    }
                    onFailure(msg)
                }

                override fun onAuthenticationFailed() {
                    super.onAuthenticationFailed()
                    onFailure("未匹配，请再试一次")
                }
            },
        )

        val promptInfo = BiometricPrompt.PromptInfo.Builder()
            .setTitle(title)
            .setSubtitle(subtitle)
            .setAllowedAuthenticators(ALLOWED_AUTHENTICATORS)
            .build()

        runCatching { prompt.authenticate(promptInfo) }
            .onFailure { e -> onFailure("无法唤起系统验证弹窗：${e.message ?: "请检查系统锁屏设置"}") }
    }

    /**
     * 判定 App 从后台返回前台时是否需要重新上锁（纯函数，覆盖单元测试）。
     */
    fun shouldRelock(
        lockEnabled: Boolean,
        lastBackgroundAtMs: Long,
        nowMs: Long,
        timeoutSeconds: Int,
    ): Boolean {
        if (!lockEnabled) return false
        if (lastBackgroundAtMs <= 0L) return true
        val elapsedMs = (nowMs - lastBackgroundAtMs).coerceAtLeast(0L)
        return elapsedMs >= timeoutSeconds.coerceAtLeast(0) * 1000L
    }
}
