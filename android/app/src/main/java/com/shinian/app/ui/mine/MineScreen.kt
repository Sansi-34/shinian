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
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.PersonOutline
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.BuildConfig
import com.shinian.app.core.preferences.AiEngineMode
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianDivider
import com.shinian.app.ui.components.ShinianPill
import com.shinian.app.ui.theme.ShinianTheme

@Composable
fun MineScreen(
    viewModel: MineViewModel,
    onOpenServerConfig: () -> Unit,
    onOpenAiConfig: () -> Unit,
    onOpenPersonaDiy: () -> Unit,
    onOpenCompanion: () -> Unit,
    onOpenPrivacyGeneral: () -> Unit,
) {
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val stats by viewModel.stats.collectAsStateWithLifecycle()
    val conflicts by viewModel.conflicts.collectAsStateWithLifecycle()
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = ShinianTheme.colors
    val persona = settings.persona

    val isLinked = settings.appMode == AppMode.LINKED && settings.isLoggedIn
    val aiReady = (settings.aiEngineMode == AiEngineMode.DIRECT_API && settings.isDirectAiConfigured) ||
        (settings.aiEngineMode == AiEngineMode.SERVER_PROXY && isLinked)

    val displayName = persona.nickname.trim()
        .ifBlank { settings.username.trim() }
        .ifBlank { "拾念探索者" }
    val avatarMark = persona.mbtiCode.take(2)
        .ifBlank { displayName.take(1) }
        .ifBlank { "念" }

    val accountAlertBadge: Triple<String, Color, Color>? = when {
        settings.syncPausedReason.isNotBlank() -> Triple("已暂停", colors.danger, colors.dangerSoft)
        conflicts.isNotEmpty() -> Triple("${conflicts.size} 冲突", colors.warning, colors.warningSoft)
        else -> null
    }
    val accountTrailingText = when {
        accountAlertBadge != null -> null
        settings.syncEnabled && stats.pendingSyncCount > 0 -> "待推 ${stats.pendingSyncCount}"
        settings.syncEnabled -> "双向同步"
        isLinked -> "已联动"
        else -> "仅本机"
    }
    val accountSubtitle = when {
        settings.syncPausedReason.isNotBlank() -> settings.syncPausedReason
        isLinked && settings.username.isNotBlank() -> "工作区：${settings.username} · 多端同步"
        else -> "工作区登录、配对与多端同步"
    }

    val personalizationTrailing = "${settings.themeMode.label} · ${persona.accentPreset.shortLabel}"

    val aiModelTrailing = settings.aiConfigName.ifBlank {
        if (settings.isDirectAiConfigured) settings.aiModelId.ifBlank { "已配置" } else "未配置"
    }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background)
            .windowInsetsPadding(WindowInsets.statusBars),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 122.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // 顶部简洁抬头
        item {
            Text(
                text = "我的",
                style = MaterialTheme.typography.displaySmall,
                color = colors.ink,
                modifier = Modifier.padding(horizontal = 4.dp),
            )
        }

        // 操作反馈条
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

        // 个人档案与成长概览卡（精简融合，零多余分割）
        item {
            ShinianCard(
                shape = RoundedCornerShape(24.dp),
                contentPadding = PaddingValues(horizontal = 18.dp, vertical = 16.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(13.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(46.dp)
                            .clip(CircleShape)
                            .background(colors.accent),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = avatarMark,
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.Bold,
                            color = colors.onAccent,
                        )
                    }
                    Column(modifier = Modifier.weight(1f)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = displayName,
                                style = MaterialTheme.typography.titleLarge,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            persona.mbti?.let { m ->
                                ShinianPill(
                                    text = m.code,
                                    textColor = colors.accent,
                                    backgroundColor = colors.accentSoft,
                                )
                            }
                        }
                        Spacer(Modifier.height(3.dp))
                        Text(
                            text = persona.displayMotto,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.inkTertiary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }

                Spacer(Modifier.height(14.dp))
                ShinianDivider()
                Spacer(Modifier.height(12.dp))

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    StatCell(value = "${stats.activeThoughts}", label = "念头", modifier = Modifier.weight(1f))
                    StatCell(value = "${stats.totalAttempts}", label = "实践", modifier = Modifier.weight(1f))
                    StatCell(value = "${stats.doneAttempts}", label = "已完成", modifier = Modifier.weight(1f))
                    StatCell(value = "${stats.activeSchedules}", label = "日程", modifier = Modifier.weight(1f))
                }
            }
        }

        // 分组 1：账户 & 个性化
        item {
            ShinianCard(
                shape = RoundedCornerShape(22.dp),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp),
            ) {
                MineMenuRow(
                    icon = Icons.Outlined.PersonOutline,
                    iconTint = if (accountAlertBadge != null) accountAlertBadge.second else if (isLinked) colors.success else colors.accent,
                    title = "账户",
                    subtitle = accountSubtitle,
                    trailingText = accountTrailingText,
                    badge = accountAlertBadge,
                    onClick = onOpenServerConfig,
                )
                ShinianDivider(modifier = Modifier.padding(start = 46.dp))
                MineMenuRow(
                    icon = Icons.Outlined.Palette,
                    iconTint = colors.toneAmber,
                    title = "个性化",
                    subtitle = "外观主题、液态玻璃、个性与习惯",
                    trailingText = personalizationTrailing,
                    onClick = onOpenPersonaDiy,
                )
            }
        }

        // 分组 2：AI 成长伙伴 & 模型语音
        item {
            ShinianCard(
                shape = RoundedCornerShape(22.dp),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp),
            ) {
                MineMenuRow(
                    icon = Icons.Outlined.AutoAwesome,
                    iconTint = colors.accent,
                    title = "AI 成长伙伴",
                    subtitle = if (aiReady) "${settings.aiSummaryLabel} · 多会话与规划" else "配置大模型后开启多会话、排程与记忆",
                    badge = if (aiReady) {
                        Triple("已就绪", colors.accent, colors.accentSoft)
                    } else {
                        Triple("去配置", colors.inkSecondary, colors.surfaceSecondary)
                    },
                    onClick = onOpenCompanion,
                )
                ShinianDivider(modifier = Modifier.padding(start = 46.dp))
                MineMenuRow(
                    icon = Icons.Outlined.Tune,
                    iconTint = colors.toneSlate,
                    title = "模型与语音",
                    subtitle = "大模型 API 接口与语音转写设置",
                    trailingText = aiModelTrailing,
                    onClick = onOpenAiConfig,
                )
            }
        }

        // 分组 3：隐私与通用
        item {
            ShinianCard(
                shape = RoundedCornerShape(22.dp),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 4.dp),
            ) {
                MineMenuRow(
                    icon = Icons.Outlined.Shield,
                    iconTint = colors.toneSage,
                    title = "隐私与通用",
                    subtitle = "隐私锁、日程提醒、桌面小组件与备份",
                    trailingText = if (settings.biometricLockEnabled) "隐私锁已开" else null,
                    onClick = onOpenPrivacyGeneral,
                )
            }
        }

        item {
            Text(
                text = "拾念 SHINIAN v${BuildConfig.VERSION_NAME} · Local-first",
                style = MaterialTheme.typography.labelSmall,
                color = colors.inkTertiary,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 6.dp, vertical = 2.dp),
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
            style = MaterialTheme.typography.titleLarge,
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
private fun MineMenuRow(
    icon: ImageVector,
    iconTint: Color,
    title: String,
    subtitle: String,
    trailingText: String? = null,
    badge: Triple<String, Color, Color>? = null,
    onClick: () -> Unit,
) {
    val colors = ShinianTheme.colors
    val haptic = LocalHapticFeedback.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                onClick()
            }
            .padding(vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(iconTint.copy(alpha = if (colors.isDark) 0.18f else 0.12f)),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = iconTint,
                modifier = Modifier.size(18.dp),
            )
        }
        Spacer(Modifier.width(12.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = title,
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
                color = colors.ink,
                maxLines = 1,
            )
            Spacer(Modifier.height(2.dp))
            Text(
                text = subtitle,
                style = MaterialTheme.typography.labelSmall,
                color = colors.inkTertiary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (badge != null) {
            Spacer(Modifier.width(8.dp))
            ShinianPill(
                text = badge.first,
                textColor = badge.second,
                backgroundColor = badge.third,
            )
        } else if (!trailingText.isNullOrBlank()) {
            Spacer(Modifier.width(8.dp))
            Text(
                text = trailingText,
                style = MaterialTheme.typography.labelMedium,
                color = colors.inkTertiary,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Spacer(Modifier.width(4.dp))
        Icon(
            imageVector = Icons.Outlined.ChevronRight,
            contentDescription = null,
            tint = colors.inkTertiary,
            modifier = Modifier.size(17.dp),
        )
    }
}
