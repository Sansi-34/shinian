package com.shinian.app.core.focus

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import com.shinian.app.MainActivity
import com.shinian.app.R

/**
 * 专注心流前台保活服务：
 * - 在锁屏与通知栏持续展示倒计时并提供「暂停/继续」「完成」快捷动作；
 * - 兼容 Android 14+ foregroundServiceType="specialUse"。
 */
class FocusTimerService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureChannels(this)
        when (intent?.action) {
            ACTION_START -> {
                val notification = buildRunningNotification(this, FocusTimerEngine.state.value)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    ServiceCompat.startForeground(
                        this,
                        RUNNING_NOTIFICATION_ID,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
                    )
                } else {
                    startForeground(RUNNING_NOTIFICATION_ID, notification)
                }
            }
            ACTION_PAUSE -> {
                FocusTimerEngine.pause(this)
                updateRunningNotification(this, FocusTimerEngine.state.value)
            }
            ACTION_RESUME -> {
                FocusTimerEngine.resume(this)
                updateRunningNotification(this, FocusTimerEngine.state.value)
            }
            ACTION_FINISH -> {
                FocusTimerEngine.finishEarly(this)
                stopSelf()
            }
            ACTION_SYNC -> {
                val st = FocusTimerEngine.state.value
                if (st.isActive) {
                    updateRunningNotification(this, st)
                } else {
                    stopSelf()
                }
            }
            ACTION_STOP -> {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
        return START_NOT_STICKY
    }

    companion object {
        const val CHANNEL_RUNNING = "shinian_focus_running"
        const val CHANNEL_DONE = "shinian_focus_done"
        const val RUNNING_NOTIFICATION_ID = 4201
        const val DONE_NOTIFICATION_ID = 4202

        const val ACTION_START = "com.shinian.app.focus.START"
        const val ACTION_PAUSE = "com.shinian.app.focus.PAUSE"
        const val ACTION_RESUME = "com.shinian.app.focus.RESUME"
        const val ACTION_FINISH = "com.shinian.app.focus.FINISH"
        const val ACTION_SYNC = "com.shinian.app.focus.SYNC"
        const val ACTION_STOP = "com.shinian.app.focus.STOP"

        fun ensureChannels(context: Context) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (manager.getNotificationChannel(CHANNEL_RUNNING) == null) {
                val running = NotificationChannel(
                    CHANNEL_RUNNING,
                    "拾念专注计时",
                    NotificationManager.IMPORTANCE_LOW,
                ).apply {
                    description = "专注心流倒计时期间的通知栏实时进度"
                    setShowBadge(false)
                }
                manager.createNotificationChannel(running)
            }
            if (manager.getNotificationChannel(CHANNEL_DONE) == null) {
                val done = NotificationChannel(
                    CHANNEL_DONE,
                    "拾念专注完成提醒",
                    NotificationManager.IMPORTANCE_HIGH,
                ).apply {
                    description = "单次专注块自然结束时的温柔提醒"
                }
                manager.createNotificationChannel(done)
            }
        }

        fun buildRunningNotification(context: Context, st: FocusTimerState): Notification {
            val openAppIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            val openPi = PendingIntent.getActivity(
                context,
                RUNNING_NOTIFICATION_ID,
                openAppIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            val toggleAction = if (st.phase == FocusPhase.PAUSED) ACTION_RESUME else ACTION_PAUSE
            val toggleLabel = if (st.phase == FocusPhase.PAUSED) "继续" else "暂停"
            val togglePi = PendingIntent.getService(
                context,
                4210,
                Intent(context, FocusTimerService::class.java).apply { action = toggleAction },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val finishPi = PendingIntent.getService(
                context,
                4211,
                Intent(context, FocusTimerService::class.java).apply { action = ACTION_FINISH },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )

            val statusPrefix = if (st.phase == FocusPhase.PAUSED) "已暂停" else "专注中"
            return NotificationCompat.Builder(context, CHANNEL_RUNNING)
                .setSmallIcon(R.drawable.ic_launcher_foreground)
                .setContentTitle("$statusPrefix · ${st.formattedRemaining}")
                .setContentText(st.title)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setProgress(st.totalSeconds.coerceAtLeast(1), st.elapsedSeconds.coerceAtMost(st.totalSeconds), false)
                .setContentIntent(openPi)
                .addAction(0, toggleLabel, togglePi)
                .addAction(0, "完成收尾", finishPi)
                .build()
        }

        fun updateRunningNotification(context: Context, st: FocusTimerState) {
            if (!canPostNotifications(context)) return
            ensureChannels(context)
            runCatching {
                NotificationManagerCompat.from(context).notify(
                    RUNNING_NOTIFICATION_ID,
                    buildRunningNotification(context, st),
                )
            }
        }

        fun notifyCompleted(context: Context, title: String, minutes: Int) {
            if (!canPostNotifications(context)) return
            ensureChannels(context)
            val openAppIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP
            }
            val openPi = PendingIntent.getActivity(
                context,
                DONE_NOTIFICATION_ID,
                openAppIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notification = NotificationCompat.Builder(context, CHANNEL_DONE)
                .setSmallIcon(R.drawable.ic_launcher_foreground)
                .setContentTitle("专注完成（$minutes 分钟）")
                .setContentText("「$title」已告一段落，回到拾念写一句真实观察吧")
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(openPi)
                .build()
            runCatching {
                NotificationManagerCompat.from(context).notify(DONE_NOTIFICATION_ID, notification)
            }
        }

        private fun canPostNotifications(context: Context): Boolean {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
            return ContextCompat.checkSelfPermission(
                context,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
        }
    }
}
