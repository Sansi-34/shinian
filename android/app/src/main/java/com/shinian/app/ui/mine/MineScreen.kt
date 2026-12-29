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
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Fingerprint
import androidx.compose.material.icons.outlined.Insights
import androidx.compose.material.icons.outlined.NotificationsActive
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material.icons.outlined.Security
import androidx.compose.material.icons.outlined.Sync
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.outlined.Widgets
import androidx.fragment.app.FragmentActivity
import com.shinian.app.core.security.BiometricCapability
import com.shinian.app.core.security.BiometricLockHelper
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.BuildConfig
import com.shinian.app.core.preferences.AiEngineMode
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianCardHeader
import com.shinian.app.ui.components.ShinianDivider
import com.shinian.app.ui.components.ShinianPill
import com.shinian.app.ui.components.ShinianSegmentedControl
import com.shinian.app.ui.theme.ShinianTheme
import com.shinian.app.ui.theme.ThemeMode

@Composable
fun MineScreen(
    viewModel: MineViewModel,
    onOpenServerConfig: () -> Unit,
    onOpenAiConfig: () -> Unit,
    onOpenPersonaDiy: () -> Unit,
    onOpenCompanion: () -> Unit,
) {
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val stats by viewModel.stats.collectAsStateWithLifecycle()
    val conflicts by viewModel.conflicts.collectAsStateWithLifecycle()
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = ShinianTheme.colors
    val context = LocalContext.current
    val isLinked = settings.appMode == AppMode.LINKED && settings.isLoggedIn
    val aiReady = (settings.aiEngineMode == AiEngineMode.DIRECT_API && settings.isDirectAiConfigured) ||
        (settings.aiEngineMode == AiEngineMode.SERVER_PROXY && isLinked)

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background)
            .windowInsetsPadding(WindowInsets.statusBars),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 122.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // 顶部档案抬头
        item {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 4.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.Bottom,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("我的", style = MaterialTheme.typography.displaySmall, color = colors.ink)
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = if (settings.isLoggedIn && settings.username.isNotBlank()) {
                            "工作区：${settings.username}"
                        } else {
                            "拾念 SHINIAN · 随身成长伙伴"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkTertiary,
                    )
                }
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(onClick = onOpenServerConfig)
                        .padding(horizontal = 6.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(6.dp)
                            .clip(CircleShape)
                            .background(if (isLinked) colors.success else colors.inkTertiary),
                    )
                    Text(
                        text = if (isLinked) "已联动" else "仅本机",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.inkTertiary,
                    )
                }
            }
        }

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

        // ★ 核心焦点卡片 1：AI 成长伙伴与大模型 API 配置（首屏视觉主角）
        item {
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
                        Box(
                            modifier = Modifier
                                .size(42.dp)
                                .clip(RoundedCornerShape(14.dp))
                                .background(colors.accentSoft),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.AutoAwesome,
                                contentDescription = null,
                                tint = colors.accent,
                                modifier = Modifier.size(21.dp),
                            )
                        }
                        Column(modifier = Modifier.weight(1f)) {
                            Text("AI 成长伙伴", style = MaterialTheme.typography.titleLarge, color = colors.ink)
                            Spacer(Modifier.height(2.dp))
                            Text(
                                text = settings.aiSummaryLabel,
                                style = MaterialTheme.typography.labelMedium,
                                color = if (aiReady) colors.accent else colors.warning,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    ShinianPill(
                        text = if (aiReady) "已就绪" else "待配置",
                        textColor = if (aiReady) colors.success else colors.warning,
                        backgroundColor = if (aiReady) colors.successSoft else colors.warningSoft,
                    )
                }

                Spacer(Modifier.height(14.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .weight(1.1f)
                            .clip(RoundedCornerShape(14.dp))
                            .background(colors.solid)
                            .clickable(onClick = onOpenCompanion)
                            .padding(vertical = 12.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = "开始对话",
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.onSolid,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .clip(RoundedCornerShape(14.dp))
                            .background(colors.surfaceSecondary)
                            .clickable(onClick = onOpenAiConfig)
                            .padding(vertical = 12.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.Tune,
                                contentDescription = null,
                                tint = colors.ink,
                                modifier = Modifier.size(15.dp),
                            )
                            Text(
                                text = "配置模型 API",
                                style = MaterialTheme.typography.labelLarge,
                                color = colors.ink,
                            )
                        }
                    }
                }
            }
        }

        // ★ 核心焦点卡片 2：个性与习惯 DIY（MBTI / 专属配色 / 首页积木 / AI 性格）
        item {
            val p = settings.persona
            ShinianCard(
                onClick = onOpenPersonaDiy,
                contentPadding = PaddingValues(18.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        modifier = Modifier
                            .size(42.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(colors.accentSoft),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Psychology,
                            contentDescription = null,
                            tint = colors.accent,
                            modifier = Modifier.size(21.dp),
                        )
                    }
                    Spacer(Modifier.width(12.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text("个性与习惯 DIY", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                            ShinianPill(
                                text = p.mbti?.let { "${it.code} · ${it.title}" } ?: "自由定制",
                                textColor = colors.accent,
                                backgroundColor = colors.accentSoft,
                            )
                        }
                        Spacer(Modifier.height(3.dp))
                        Text(
                            text = "${p.chronotype.label} · ${p.focusDurationMinutes}m 专注块 · ${p.companionTone.label} · ${p.accentPreset.label}",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.inkSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Icon(
                        imageVector = Icons.Outlined.ChevronRight,
                        contentDescription = null,
                        tint = colors.inkTertiary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }

        // ★ 核心焦点卡片 3：电脑端联动与多端同步
        item {
            ShinianCard(
                onClick = onOpenServerConfig,
                contentPadding = PaddingValues(18.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        modifier = Modifier
                            .size(42.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(if (isLinked) colors.successSoft else colors.surfaceSecondary),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Sync,
                            contentDescription = null,
                            tint = if (isLinked) colors.success else colors.inkSecondary,
                            modifier = Modifier.size(21.dp),
                        )
                    }
                    Spacer(Modifier.width(12.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text("服务器连接与多端同步", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                            if (conflicts.isNotEmpty()) {
                                ShinianPill("${conflicts.size} 冲突", colors.warning, colors.warningSoft)
                            }
                        }
                        Spacer(Modifier.height(3.dp))
                        Text(
                            text = when {
                                settings.serverUrl.isBlank() -> "当前为独立离线模式 · 点此配置并诊断服务器连接"
                                settings.syncEnabled -> "已开启同步 · 待推 ${stats.pendingSyncCount} 条" +
                                    if (settings.lastSyncAt > 0L) " · ${DateTimeUtils.formatRelativeTime(settings.lastSyncAt)}" else ""
                                settings.isLoggedIn -> "已连接 ${settings.serverUrl} · 账号 ${settings.username}"
                                else -> "地址 ${settings.serverUrl} · 未登录（点此诊断与登录）"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.inkSecondary,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Icon(
                        imageVector = Icons.Outlined.ChevronRight,
                        contentDescription = null,
                        tint = colors.inkTertiary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }

        // 3. 个人成长统计（来自真实 Room 本地库）
        item {
            ShinianCard(contentPadding = PaddingValues(18.dp)) {
                ShinianCardHeader(
                    icon = Icons.Outlined.Insights,
                    title = "成长资产",
                    meta = "本地实时",
                )
                Spacer(Modifier.height(14.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    StatCell(value = "${stats.activeThoughts}", label = "念头", modifier = Modifier.weight(1f))
                    StatCell(value = "${stats.totalAttempts}", label = "实践", modifier = Modifier.weight(1f))
                    StatCell(value = "${stats.doneAttempts}", label = "已完成", modifier = Modifier.weight(1f))
                    StatCell(value = "${stats.activeSchedules}", label = "日程", modifier = Modifier.weight(1f))
                }
            }
        }

        // 4. Android 原生体验：生物识别隐私锁 + 桌面小组件一键添加 + 控制中心磁贴
        item {
            ShinianCard(contentPadding = PaddingValues(18.dp)) {
                ShinianCardHeader(
                    icon = Icons.Outlined.Widgets,
                    title = "隐私锁与原生快捷入口",
                    meta = if (settings.biometricLockEnabled) "隐私锁开启" else "桌面 / 通知栏",
                )
                Spacer(Modifier.height(12.dp))

                // 指纹 / 面容隐私锁开关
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
                                    "开启后需验证指纹、面容或锁屏密码才可查看记录"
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
                    Spacer(Modifier.height(10.dp))
                    ShinianSegmentedControl(
                        options = listOf(0 to "切出即锁", 60 to "1 分钟", 300 to "5 分钟"),
                        selected = settings.biometricLockTimeoutSeconds,
                        onSelect = { viewModel.setBiometricLockTimeout(it) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }

                Spacer(Modifier.height(14.dp))
                ShinianDivider()
                Spacer(Modifier.height(12.dp))

                Text("一键固定桌面小组件", style = MaterialTheme.typography.titleSmall, color = colors.ink)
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
                    text = "提示：手机顶部下拉控制中心 → 点「编辑」，还可拖出「拾念速记」磁贴；长按桌面图标支持一键文字或语音速记。",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.inkTertiary,
                )
            }
        }

        // 5. 外观、提醒与数据主权（精简合为一卡，层次分明不冗长）
        item {
            ShinianCard(contentPadding = PaddingValues(18.dp)) {
                Text("外观主题", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                Spacer(Modifier.height(10.dp))
                ShinianSegmentedControl(
                    options = ThemeMode.entries.map { it to it.label },
                    selected = settings.themeMode,
                    onSelect = { viewModel.setThemeMode(it) },
                    modifier = Modifier.fillMaxWidth(),
                )
                Spacer(Modifier.height(14.dp))
                ShinianDivider()
                Spacer(Modifier.height(12.dp))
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
                Spacer(Modifier.height(12.dp))
                ShinianDivider()
                Spacer(Modifier.height(4.dp))
                CompactSettingRow(
                    icon = Icons.Outlined.Download,
                    title = "导出本机 JSON 备份",
                    subtitle = "纯业务资产，不含任何密码、API Key 或同步令牌",
                    onClick = { viewModel.exportLocalDataAsShareIntent(context) },
                )
                ShinianDivider()
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Security,
                        contentDescription = null,
                        tint = colors.inkTertiary,
                        modifier = Modifier.size(16.dp),
                    )
                    Text(
                        text = "Local-first 加密保护 · API Key / 会话 / 同步令牌均由 Keystore AES-256 独立加密",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.inkTertiary,
                    )
                }
            }
        }

        item {
            Text(
                text = "拾念 SHINIAN Android v${BuildConfig.VERSION_NAME} · MIT Open Source",
                style = MaterialTheme.typography.labelSmall,
                color = colors.inkTertiary,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 4.dp),
            )
        }
    }
}

@Composable
private fun StatCell(
    value: String,
    label: String,
    modifier: Modifier = Modifier,
) {
    val colors = ShinianTheme.colors
    Column(
        modifier = modifier,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text(
            text = value,
            style = MaterialTheme.typography.headlineMedium,
            fontWeight = FontWeight.Bold,
            color = colors.ink,
        )
        Spacer(Modifier.height(2.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = colors.inkTertiary,
        )
    }
}

@Composable
private fun CompactSettingRow(
    icon: ImageVector,
    title: String,
    subtitle: String,
    onClick: () -> Unit,
) {
    val colors = ShinianTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(imageVector = icon, contentDescription = null, tint = colors.inkSecondary, modifier = Modifier.size(19.dp))
        Spacer(Modifier.width(10.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleSmall, color = colors.ink)
            Text(subtitle, style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
        }
        Icon(
            imageVector = Icons.Outlined.ChevronRight,
            contentDescription = null,
            tint = colors.inkTertiary,
            modifier = Modifier.size(17.dp),
        )
    }
}
