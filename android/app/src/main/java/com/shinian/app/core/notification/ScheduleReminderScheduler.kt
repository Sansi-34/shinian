package com.shinian.app.core.notification

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.shinian.app.MainActivity
import com.shinian.app.R
import java.util.concurrent.TimeUnit

object ScheduleReminderScheduler {
    const val CHANNEL_ID = "shinian_schedule_reminders"
    private const val LEAD_TIME_MS = 10 * 60 * 1000L // 提前 10 分钟提醒

    fun ensureChannel(context: Context) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val existing = manager.getNotificationChannel(CHANNEL_ID)
        if (existing != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "拾念日程提醒",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "在日程开始前提醒你准备进入行动"
        }
        manager.createNotificationChannel(channel)
    }

    fun scheduleReminder(
        context: Context,
        scheduleId: String,
        title: String,
        startsAtMs: Long,
        timeLabel: String,
    ) {
        val triggerAt = startsAtMs - LEAD_TIME_MS
        val delayMs = triggerAt - System.currentTimeMillis()
        if (delayMs <= 0L) return

        ensureChannel(context)
        val data = Data.Builder()
            .putString(ScheduleReminderWorker.KEY_ID, scheduleId)
            .putString(ScheduleReminderWorker.KEY_TITLE, title)
            .putString(ScheduleReminderWorker.KEY_TIME_LABEL, timeLabel)
            .build()

        val work = OneTimeWorkRequestBuilder<ScheduleReminderWorker>()
            .setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
            .setInputData(data)
            .addTag("schedule_reminder")
            .build()

        WorkManager.getInstance(context).enqueueUniqueWork(
            uniqueWorkName(scheduleId),
            ExistingWorkPolicy.REPLACE,
            work,
        )
    }

    fun cancelReminder(context: Context, scheduleId: String) {
        WorkManager.getInstance(context).cancelUniqueWork(uniqueWorkName(scheduleId))
    }

    private fun uniqueWorkName(scheduleId: String) = "shinian_reminder_$scheduleId"
}

class ScheduleReminderWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val id = inputData.getString(KEY_ID) ?: return Result.success()
        val title = inputData.getString(KEY_TITLE) ?: "即将开始的日程"
        val timeLabel = inputData.getString(KEY_TIME_LABEL).orEmpty()

        ScheduleReminderScheduler.ensureChannel(applicationContext)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(
                applicationContext,
                Manifest.permission.POST_NOTIFICATIONS,
            ) == PackageManager.PERMISSION_GRANTED
            if (!granted) return Result.success()
        }

        val intent = Intent(applicationContext, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            applicationContext,
            id.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val notification = NotificationCompat.Builder(applicationContext, ScheduleReminderScheduler.CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle("10 分钟后：$title")
            .setContentText(if (timeLabel.isNotBlank()) "时间：$timeLabel · 拾念日程提醒" else "准备开始你的下一段专注时间")
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        NotificationManagerCompat.from(applicationContext).notify(id.hashCode(), notification)
        return Result.success()
    }

    companion object {
        const val KEY_ID = "schedule_id"
        const val KEY_TITLE = "schedule_title"
        const val KEY_TIME_LABEL = "schedule_time_label"
    }
}
