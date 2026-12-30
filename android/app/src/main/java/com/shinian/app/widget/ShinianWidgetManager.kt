package com.shinian.app.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import com.shinian.app.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * 拾念桌面小组件统一管理器：
 * - 数据变动后静默异步刷新所有已添加到桌面的小组件；
 * - 支持 Android 8.0+ 原生「一键固定到桌面」（AppWidgetManager.requestPinAppWidget）。
 */
object ShinianWidgetManager {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    @Volatile
    private var appContext: Context? = null

    fun init(context: Context) {
        appContext = context.applicationContext
    }

    fun refreshAll(context: Context? = appContext) {
        val ctx = context?.applicationContext ?: return
        scope.launch {
            runCatching {
                val manager = AppWidgetManager.getInstance(ctx)
                val todayIds = manager.getAppWidgetIds(ComponentName(ctx, ShinianTodayWidgetProvider::class.java))
                if (todayIds.isNotEmpty()) {
                    ShinianTodayWidgetProvider.updateWidgets(ctx, manager, todayIds)
                }
                val quickIds = manager.getAppWidgetIds(ComponentName(ctx, ShinianQuickCaptureWidgetProvider::class.java))
                if (quickIds.isNotEmpty()) {
                    ShinianQuickCaptureWidgetProvider.updateWidgets(ctx, manager, quickIds)
                }
            }
        }
    }

    fun requestPinWidget(
        context: Context,
        providerClass: Class<out AppWidgetProvider>,
    ): Result<String> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return Result.failure(IllegalStateException("请在桌面长按空白处，手动添加拾念小组件"))
        }
        val manager = AppWidgetManager.getInstance(context)
        if (!manager.isRequestPinAppWidgetSupported) {
            return Result.failure(IllegalStateException("当前桌面启动器不支持一键添加，请在桌面长按空白处手动选择「拾念」小组件"))
        }
        val provider = ComponentName(context, providerClass)
        val ok = manager.requestPinAppWidget(provider, null, null)
        return if (ok) {
            Result.success("已向桌面发起添加请求，请在系统弹窗中确认放置")
        } else {
            Result.failure(IllegalStateException("无法调起桌面添加窗口，请长按手机桌面空白处手动添加"))
        }
    }

    fun buildMainPendingIntent(context: Context, requestCode: Int): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        }
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    fun buildShortcutPendingIntent(context: Context, action: String, requestCode: Int): PendingIntent {
        val intent = MainActivity.createShortcutIntent(context, action)
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}
