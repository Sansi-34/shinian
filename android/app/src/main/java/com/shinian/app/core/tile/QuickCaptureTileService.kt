package com.shinian.app.core.tile

import android.app.PendingIntent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import com.shinian.app.MainActivity

/**
 * Android 原生控制中心 / 通知栏下拉快捷磁贴：「拾念速记」
 * - 支持在任意界面或锁屏下拉状态栏一键拉起拾念快速记录面板；
 * - 完整兼容 Android 14+ (API 34+) PendingIntent 签名与 Android 8.0-13 旧版签名。
 */
class QuickCaptureTileService : TileService() {

    override fun onStartListening() {
        super.onStartListening()
        qsTile?.apply {
            state = Tile.STATE_INACTIVE
            label = "拾念速记"
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                subtitle = "3 秒记念头"
            }
            updateTile()
        }
    }

    override fun onClick() {
        super.onClick()
        unlockAndRun {
            val intent = MainActivity.createShortcutIntent(this, MainActivity.ACTION_QUICK_CAPTURE)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                val pending = PendingIntent.getActivity(
                    this,
                    4201,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                )
                startActivityAndCollapse(pending)
            } else {
                @Suppress("DEPRECATION")
                startActivityAndCollapse(intent)
            }
        }
    }
}
