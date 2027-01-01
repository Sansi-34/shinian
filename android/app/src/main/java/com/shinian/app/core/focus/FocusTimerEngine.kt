package com.shinian.app.core.focus

import android.content.Context
import android.content.Intent
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

enum class FocusPhase {
    IDLE,
    RUNNING,
    PAUSED,
    COMPLETED,
}

data class FocusTimerState(
    val phase: FocusPhase = FocusPhase.IDLE,
    val title: String = "深度专注",
    val linkedAttemptId: String? = null,
    val totalSeconds: Int = 45 * 60,
    val remainingSeconds: Int = 45 * 60,
    val elapsedSeconds: Int = 0,
    val startedAtMs: Long = 0L,
) {
    val isActive: Boolean
        get() = phase == FocusPhase.RUNNING || phase == FocusPhase.PAUSED

    val progress: Float
        get() = if (totalSeconds <= 0) 0f else ((totalSeconds - remainingSeconds).toFloat() / totalSeconds.toFloat()).coerceIn(0f, 1f)

    val formattedRemaining: String
        get() = formatDuration(remainingSeconds)

    val formattedElapsedMinutes: Int
        get() = ((elapsedSeconds + 30) / 60).coerceAtLeast(if (elapsedSeconds > 0) 1 else 0)

    companion object {
        fun formatDuration(totalSec: Int): String {
            val safe = totalSec.coerceAtLeast(0)
            val m = safe / 60
            val s = safe % 60
            return "%02d:%02d".format(m, s)
        }
    }
}

/**
 * 拾念原生专注心流计时引擎：
 * - 单例状态流，全 App 任何页面实时同步剩余时间与暂停/完成态；
 * - 联动 [FocusTimerService] 前台服务在锁屏与通知栏持续保活计时。
 */
object FocusTimerEngine {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private val _state = MutableStateFlow(FocusTimerState())
    val state: StateFlow<FocusTimerState> = _state.asStateFlow()

    private var tickerJob: Job? = null

    fun start(
        context: Context,
        title: String,
        durationMinutes: Int,
        linkedAttemptId: String? = null,
    ) {
        val safeMinutes = durationMinutes.coerceIn(1, 180)
        val totalSec = safeMinutes * 60
        val cleanTitle = title.trim().ifBlank { "深度专注" }
        tickerJob?.cancel()
        _state.value = FocusTimerState(
            phase = FocusPhase.RUNNING,
            title = cleanTitle,
            linkedAttemptId = linkedAttemptId,
            totalSeconds = totalSec,
            remainingSeconds = totalSec,
            elapsedSeconds = 0,
            startedAtMs = System.currentTimeMillis(),
        )
        startServiceAction(context, FocusTimerService.ACTION_START)
        launchTicker(context.applicationContext)
    }

    fun pause(context: Context) {
        if (_state.value.phase != FocusPhase.RUNNING) return
        tickerJob?.cancel()
        _state.update { it.copy(phase = FocusPhase.PAUSED) }
        startServiceAction(context, FocusTimerService.ACTION_SYNC)
    }

    fun resume(context: Context) {
        if (_state.value.phase != FocusPhase.PAUSED) return
        _state.update { it.copy(phase = FocusPhase.RUNNING) }
        startServiceAction(context, FocusTimerService.ACTION_SYNC)
        launchTicker(context.applicationContext)
    }

    /**
     * 提前结束并进入收尾轻复盘态，保留真实已专注时长。
     */
    fun finishEarly(context: Context) {
        val cur = _state.value
        if (cur.phase != FocusPhase.RUNNING && cur.phase != FocusPhase.PAUSED) return
        tickerJob?.cancel()
        _state.update { it.copy(phase = FocusPhase.COMPLETED) }
        startServiceAction(context, FocusTimerService.ACTION_STOP)
    }

    fun reset(context: Context? = null, defaultDurationMinutes: Int = 45) {
        tickerJob?.cancel()
        val sec = defaultDurationMinutes.coerceIn(1, 180) * 60
        _state.value = FocusTimerState(
            phase = FocusPhase.IDLE,
            totalSeconds = sec,
            remainingSeconds = sec,
        )
        context?.let { startServiceAction(it, FocusTimerService.ACTION_STOP) }
    }

    private fun launchTicker(appContext: Context) {
        tickerJob?.cancel()
        tickerJob = scope.launch {
            while (true) {
                delay(1000L)
                val cur = _state.value
                if (cur.phase != FocusPhase.RUNNING) break
                val nextRemaining = (cur.remainingSeconds - 1).coerceAtLeast(0)
                val nextElapsed = cur.elapsedSeconds + 1
                if (nextRemaining == 0) {
                    _state.value = cur.copy(
                        phase = FocusPhase.COMPLETED,
                        remainingSeconds = 0,
                        elapsedSeconds = nextElapsed,
                    )
                    FocusTimerService.notifyCompleted(appContext, cur.title, (nextElapsed / 60).coerceAtLeast(1))
                    startServiceAction(appContext, FocusTimerService.ACTION_STOP)
                    break
                } else {
                    _state.value = cur.copy(
                        remainingSeconds = nextRemaining,
                        elapsedSeconds = nextElapsed,
                    )
                    FocusTimerService.updateRunningNotification(appContext, _state.value)
                }
            }
        }
    }

    private fun startServiceAction(context: Context, action: String) {
        runCatching {
            val intent = Intent(context.applicationContext, FocusTimerService::class.java).apply {
                this.action = action
            }
            if (action == FocusTimerService.ACTION_START) {
                ContextCompat.startForegroundService(context.applicationContext, intent)
            } else {
                context.applicationContext.startService(intent)
            }
        }
    }
}
