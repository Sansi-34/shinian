package com.shinian.app.ui.mine

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.Insights
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.security.BiometricCapability
import com.shinian.app.core.security.BiometricLockHelper
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianDivider
import com.shinian.app.ui.components.ShinianSectionHeader
import com.shinian.app.ui.components.ShinianSegmentedControl
import com.shinian.app.ui.theme.ShinianTheme

@Composable
fun GeneralPrivacyScreen(
    viewModel: MineViewModel,
    onBack: () -> Unit,
) {
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = ShinianTheme.colors
    val context = LocalContext.current

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background)
            .windowInsetsPadding(WindowInsets.statusBars),
    ) {
        // 顶栏
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(38.dp)
                    .clip(CircleShape)
                    .background(colors.surface)
                    .clickable(onClick = onBack),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    Icons.AutoMirrored.Outlined.ArrowBack,
                    contentDescription = "返回",
                    tint = colors.ink,
                    modifier = Modifier.size(19.dp),
                )
            }
            Column {
                Text("隐私与通用", style = MaterialTheme.typography.titleLarge, color = colors.ink)
                Text("隐私锁 · 日程提醒 · 小组件 · 本地备份", style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
            }
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 56.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (!uiState.feedbackMessage.isNullOrBlank()) {
                item {
                    ShinianCard(
                        shape = RoundedCornerShape(18.dp),
                        containerColor = if (uiState.isErrorFeedback) colors.dangerSoft else colors.accentSoft,
                        borderColor = if (uiState.isErrorFeedback) colors.danger.copy(alpha = 0.25f) else colors.accent.copy(alpha = 0.25f),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                        onClick = { viewModel.clearFeedback() },
                    ) {
                        Text(
                            text = uiState.feedbackMessage.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = if (uiState.isErrorFeedback) colors.danger else colors.accent,
                        )
                    }
                }
            }

            // 1. 隐私锁
            item {
                ShinianSectionHeader(
                    title = "隐私安全",
                    subtitle = if (settings.biometricLockEnabled) "已开启" else "未开启",
                )
                Spacer(Modifier.height(8.dp))
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier.weight(1f),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.Fingerprint,
                                contentDescription = null,
                                tint = if (settings.biometricLockEnabled) colors.accent else colors.inkSecondary,
                                modifier = Modifier.size(20.dp),
                            )
                            Column {
                                Text("指纹 / 面容隐私锁", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                                Text(
                                    text = if (settings.biometricLockEnabled) {
                                        "已启用系统级解锁、多任务防窥与小组件脱敏"
                                    } else {
                                        "开启后需验证指纹、面容或锁屏密码才可查看"
                                    },
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.inkTertiary,
                                )
                            }
                        }
                        Switch(
                            checked = settings.biometricLockEnabled,
                            onCheckedChange = { targetEnabled ->
                                if (!targetEnabled) {
                                    viewModel.setBiometricLockEnabled(false)
                                } else {
                                    val cap = viewModel.checkBiometricCapability(context)
                                    val activity = context as? FragmentActivity
                                    if (cap != BiometricCapability.AVAILABLE || activity == null) {
                                        viewModel.postPrivacyNotice(
                                            "无法开启隐私锁：${cap.label}，请先在手机系统设置中设置锁屏密码或录入指纹。",
                                            isError = true,
                                        )
                                    } else {
                                        BiometricLockHelper.authenticate(
                                            activity = activity,
                                            title = "验证身份以开启隐私锁",
                                            subtitle = "验证通过后将自动保护拾念内容",
                                            onSuccess = { viewModel.setBiometricLockEnabled(true) },
                                            onFailure = { msg -> viewModel.postPrivacyNotice(msg, isError = true) },
                                        )
                                    }
                                }
                            },
                        )
                    }

                    if (settings.biometricLockEnabled) {
                        Spacer(Modifier.height(12.dp))
                        ShinianSegmentedControl(
                            options = listOf(0 to "切出即锁", 60 to "1 分钟", 300 to "5 分钟"),
                            selected = settings.biometricLockTimeoutSeconds,
                            onSelect = { viewModel.setBiometricLockTimeout(it) },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }

            // 2. 通知与桌面小组件
            item {
                ShinianSectionHeader(
                    title = "通知与桌面入口",
                    subtitle = if (settings.scheduleReminderEnabled) "提醒已开" else "提醒已关",
                )
                Spacer(Modifier.height(8.dp))
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier.weight(1f),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.NotificationsActive,
                                contentDescription = null,
                                tint = colors.inkSecondary,
                                modifier = Modifier.size(19.dp),
                            )
                            Column {
                                Text("日程通知提醒", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                                Text("开始前 10 分钟原生通知", style = MaterialTheme.typography.bodySmall, color = colors.inkTertiary)
                            }
                        }
                        Switch(
                            checked = settings.scheduleReminderEnabled,
                            onCheckedChange = { viewModel.setScheduleReminder(it) },
                        )
                    }

                    Spacer(Modifier.height(14.dp))
                    ShinianDivider()
                    Spacer(Modifier.height(14.dp))

                    Text("一键固定桌面小组件", style = MaterialTheme.typography.labelLarge, color = colors.inkSecondary)
                    Spacer(Modifier.height(8.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.surfaceSecondary)
                                .clickable { viewModel.pinTodayWidget(context) }
                                .padding(vertical = 10.dp, horizontal = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text("＋ 今日聚焦 4×2", style = MaterialTheme.typography.labelMedium, color = colors.ink)
                        }
                        Box(
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.surfaceSecondary)
                                .clickable { viewModel.pinQuickCaptureWidget(context) }
                                .padding(vertical = 10.dp, horizontal = 8.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text("＋ 3 秒速记 2×2", style = MaterialTheme.typography.labelMedium, color = colors.ink)
                        }
                    }
                    Spacer(Modifier.height(8.dp))
                    Text(
                        text = "手机顶部下拉控制中心 → 点「编辑」，还可拖出「拾念速记」磁贴；长按桌面图标支持一键文字或语音速记。",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.inkTertiary,
                    )
                }
            }

            // 3. 数据备份与数据主权
            item {
                ShinianSectionHeader(
                    title = "数据备份与主权",
                    subtitle = "Local-first",
                )
                Spacer(Modifier.height(8.dp))
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .clickable { viewModel.exportLocalDataAsShareIntent(context) }
                            .padding(vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Download,
                            contentDescription = null,
                            tint = colors.inkSecondary,
                            modifier = Modifier.size(19.dp),
                        )
                        Spacer(Modifier.width(10.dp))
                        Column(modifier = Modifier.weight(1f)) {
                            Text("导出本机 JSON 备份", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                            Text(
                                text = "纯业务资产，不含任何密码、API Key 或同步令牌",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkTertiary,
                            )
                        }
                        Icon(
                            imageVector = Icons.Outlined.ChevronRight,
                            contentDescription = null,
                            tint = colors.inkTertiary,
                            modifier = Modifier.size(17.dp),
                        )
                    }

                    Spacer(Modifier.height(12.dp))
                    ShinianDivider()
                    Spacer(Modifier.height(10.dp))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Insights,
                            contentDescription = null,
                            tint = colors.inkTertiary,
                            modifier = Modifier.size(15.dp),
                        )
                        Text(
                            text = "API Key / 登录会话 / 同步令牌均由 Android Keystore AES-256 独立加密",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.inkTertiary,
                        )
                    }
                }
            }
        }
    }
}
