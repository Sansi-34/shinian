package com.shinian.app.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.widget.RemoteViews
import com.shinian.app.MainActivity
import com.shinian.app.R
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.data.local.ShinianDatabase
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * 拾念 · 3 秒速记 2×2 桌面小组件（一键文字速记 + 一键语音开麦听写）。
 */
class ShinianQuickCaptureWidgetProvider : AppWidgetProvider() {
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
            val settings = AppPreferences(context).getSettingsSnapshot()
            val activeThoughts = db.captureDao().getAllOnce()
                .filter { it.archivedAt == null && it.kind == "thought" }
            val latest = activeThoughts.firstOrNull()?.rawText?.lineSequence()?.firstOrNull().orEmpty()

            val previewText = when {
                settings.biometricLockEnabled -> "已开启隐私锁 · 点击快速记录"
                latest.isNotBlank() -> latest
                else -> "把脑海里的微光留下来"
            }

            appWidgetIds.forEach { widgetId ->
                val views = RemoteViews(context.packageName, R.layout.widget_quick_capture)
                views.setTextViewText(R.id.tv_quick_count, "${activeThoughts.size} 念头")
                views.setTextViewText(R.id.tv_quick_latest, previewText)

                val openApp = ShinianWidgetManager.buildMainPendingIntent(context, 4101)
                val openQuick = ShinianWidgetManager.buildShortcutPendingIntent(
                    context, MainActivity.ACTION_QUICK_CAPTURE, 4102
                )
                val openVoice = ShinianWidgetManager.buildShortcutPendingIntent(
                    context, MainActivity.ACTION_VOICE_CAPTURE, 4103
                )
                views.setOnClickPendingIntent(R.id.widget_quick_root, openApp)
                views.setOnClickPendingIntent(R.id.btn_quick_text, openQuick)
                views.setOnClickPendingIntent(R.id.btn_quick_voice, openVoice)

                appWidgetManager.updateAppWidget(widgetId, views)
            }
        }
    }
}
