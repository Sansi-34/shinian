package com.shinian.app.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.view.View
import android.widget.RemoteViews
import com.shinian.app.MainActivity
import com.shinian.app.R
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.ShinianDatabase
import com.shinian.app.data.repository.ScheduleRepository
import com.shinian.app.ui.components.cleanMarkdownFirstLine
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * 拾念 · 今日聚焦 4×2 桌面小组件（实时读取本地 Room 数据库，零静态假数据）。
 */
class ShinianTodayWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        val pendingResult = goAsync()
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try {
                updateWidgets(context, appWidgetManager, appWidgetIds)
            } finally {
                pendingResult.finish()
            }
        }
    }

    companion object {
        suspend fun updateWidgets(
            context: Context,
            appWidgetManager: AppWidgetManager,
            appWidgetIds: IntArray,
        ) {
            val db = ShinianDatabase.getInstance(context)
            val prefs = AppPreferences(context)
            val settings = prefs.getSettingsSnapshot()
            val zone = DateTimeUtils.systemZoneId()
            val today = DateTimeUtils.todayDate(zone)
            val dayStart = DateTimeUtils.dayStartMs(today, zone)
            val dayEnd = DateTimeUtils.dayEndMs(today, zone)
            val nowMs = System.currentTimeMillis()

            val schedules = ScheduleRepository.expandOccurrences(
                db.scheduleDao().getActiveInRangeOnce(dayStart, dayEnd),
                dayStart,
                dayEnd,
            )
            val nextSchedule = schedules.firstOrNull { it.endsAt > nowMs }
            val activeAttempts = db.attemptDao().getAllOnce()
                .filter { it.state == "in_progress" || it.state == "todo" }
                .take(2)
            val recentThoughts = db.captureDao().getAllOnce()
                .filter { it.archivedAt == null && it.kind == "thought" }
                .take(2)

            val dateTitle = "${DateTimeUtils.formatCnDate(today)} · ${DateTimeUtils.weekdayCn(today)}"
            val metaText = buildString {
                if (settings.persona.mbtiCode.isNotBlank()) {
                    append(settings.persona.mbtiCode)
                    append(" · ")
                }
                append("拾念 · 待推进 ${activeAttempts.size} 项")
            }

            val scheduleTime = when {
                nextSchedule == null -> "此刻"
                nextSchedule.schedule.allDay -> "全天"
                else -> "${DateTimeUtils.formatHm(nextSchedule.startsAt)}–${DateTimeUtils.formatHm(nextSchedule.endsAt)}"
            }
            val scheduleTitle = when {
                settings.biometricLockEnabled -> "已开启隐私锁 · 点击解锁查看详情"
                nextSchedule != null -> nextSchedule.schedule.title
                else -> settings.persona.displayMotto
            }

            val lines = if (settings.biometricLockEnabled) {
                listOf("• 隐私保护已开启，桌面不展示明文记录", "")
            } else if (activeAttempts.isNotEmpty()) {
                activeAttempts.map { att ->
                    val prefix = if (att.state == "in_progress") "● " else "○ "
                    prefix + DateTimeUtils.parseTodoMeta(att.step).cleanTitle
                }
            } else if (recentThoughts.isNotEmpty()) {
                recentThoughts.map { "• ${cleanMarkdownFirstLine(it.rawText, maxChars = 42)}" }
            } else {
                listOf("• 轻点右上角「＋」在 3 秒内记录念头", "")
            }

            val line1 = lines.getOrNull(0).orEmpty()
            val line2 = lines.getOrNull(1).orEmpty()

            appWidgetIds.forEach { widgetId ->
                val views = RemoteViews(context.packageName, R.layout.widget_today_focus)
                views.setTextViewText(R.id.tv_widget_date, dateTitle)
                views.setTextViewText(R.id.tv_widget_meta, metaText)
                views.setTextViewText(R.id.tv_widget_schedule_time, scheduleTime)
                views.setTextViewText(R.id.tv_widget_schedule_title, scheduleTitle)
                views.setTextViewText(R.id.tv_widget_line1, line1)
                if (line2.isNotBlank()) {
                    views.setViewVisibility(R.id.tv_widget_line2, View.VISIBLE)
                    views.setTextViewText(R.id.tv_widget_line2, line2)
                } else {
                    views.setViewVisibility(R.id.tv_widget_line2, View.GONE)
                }

                // 绑定点击事件：头部/卡片进首页，「＋」直达文字速记，「语音」直达开麦听写
                val openApp = ShinianWidgetManager.buildMainPendingIntent(context, 4001)
                val openQuick = ShinianWidgetManager.buildShortcutPendingIntent(
                    context, MainActivity.ACTION_QUICK_CAPTURE, 4002
                )
                val openVoice = ShinianWidgetManager.buildShortcutPendingIntent(
                    context, MainActivity.ACTION_VOICE_CAPTURE, 4003
                )
                views.setOnClickPendingIntent(R.id.widget_root, openApp)
                views.setOnClickPendingIntent(R.id.widget_header_area, openApp)
                views.setOnClickPendingIntent(R.id.btn_widget_add, openQuick)
                views.setOnClickPendingIntent(R.id.btn_widget_voice, openVoice)

                appWidgetManager.updateAppWidget(widgetId, views)
            }
        }
    }
}
