package com.shinian.app.ui.today

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.TrendingUp
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.CalendarToday
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.DarkMode
import androidx.compose.material.icons.outlined.Lightbulb
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.TaskAlt
import androidx.compose.material.icons.outlined.Timer
import androidx.compose.material.icons.outlined.WbTwilight
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.TodayModuleKey
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.repository.DayActivityBar
import com.shinian.app.data.repository.ScheduleCategory
import com.shinian.app.data.repository.ScheduleOccurrence
import com.shinian.app.data.repository.TodayFocusTask
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianCardHeader
import com.shinian.app.ui.components.ShinianDivider
import com.shinian.app.ui.components.ShinianMarkdownText
import com.shinian.app.ui.components.ShinianTopDualCapsule
import com.shinian.app.ui.components.cleanMarkdownPreview
import com.shinian.app.ui.components.liquidBackdropSource
import com.shinian.app.ui.components.rememberLiquidBackdropState
import com.shinian.app.ui.theme.ShinianTheme
import java.time.LocalTime

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TodayScreen(
    viewModel: TodayViewModel,
    onOpenCompanion: () -> Unit,
    onOpenScheduleTab: () -> Unit,
    onOpenExploreTab: () -> Unit,
    onOpenCaptureDetail: (String) -> Unit,
    onOpenServerConfig: () -> Unit,
    onOpenQuickCapture: () -> Unit,
    onOpenFocusTimer: (title: String, attemptId: String?) -> Unit = { _, _ -> },
) {
    val snapshot by viewModel.snapshot.collectAsStateWithLifecycle()
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = ShinianTheme.colors
    val haptic = LocalHapticFeedback.current
    val isLinked = settings.appMode == AppMode.LINKED && settings.isLoggedIn
    val persona = settings.persona
    val visibleModules = persona.visibleTodayModules()
    val todayBackdrop = rememberLiquidBackdropState()

    var showAllTasks by remember { mutableStateOf(false) }
    var showRhythmSheet by remember { mutableStateOf(false) }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background),
    ) {
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .liquidBackdropSource(todayBackdrop)
                .windowInsetsPadding(WindowInsets.statusBars),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 58.dp, bottom = 122.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // 1. 极简 Display 日期抬头
            item(key = "today_header") {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 4.dp, vertical = 2.dp),
                ) {
                    Text(
                        text = snapshot?.displayDate ?: DateTimeUtils.formatCnDate(DateTimeUtils.todayDate()),
                        style = MaterialTheme.typography.displaySmall,
                        color = colors.ink,
                    )
                    Spacer(Modifier.height(4.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        val nowHour = LocalTime.now(DateTimeUtils.systemZoneId()).hour
                        val displayName = persona.nickname.ifBlank { settings.username }
                        val subtitle = buildString {
                            append(snapshot?.weekday ?: DateTimeUtils.weekdayCn(DateTimeUtils.todayDate()))
                            append(" · ")
                            append(persona.personalizedGreeting(nowHour))
                            if (displayName.isNotBlank()) {
                                append("，")
                                append(displayName)
                            }
                        }
                        Text(
                            text = subtitle,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.inkSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Spacer(Modifier.width(10.dp))
                        Row(
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable(onClick = onOpenServerConfig)
                                .padding(horizontal = 4.dp, vertical = 2.dp),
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
            }

            // 2. 单行轻盈快捷胶囊条（心流专注 / 早报 / 晚间复盘 / 7 日节奏，按需浮层打开，绝不霸占首页）
            item(key = "today_quick_strip") {
                val weekDone = snapshot?.weekDoneCount ?: 0
                val focusCandidateTask = snapshot?.focusTasks?.firstOrNull { it.attempt.state != "done" }
                val defaultFocusTitle = snapshot?.nextSchedule?.schedule?.title
                    ?: focusCandidateTask?.cleanTitle
                    ?: "深度专注"
                val defaultAttemptId = if (snapshot?.nextSchedule == null) focusCandidateTask?.attempt?.id else null
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TodayQuickChip(
                        icon = Icons.Outlined.Timer,
                        label = "专注 ${persona.focusDurationMinutes}m",
                        tint = colors.accent,
                        highlighted = true,
                        onClick = { onOpenFocusTimer(defaultFocusTitle, defaultAttemptId) },
                    )
                    TodayQuickChip(
                        icon = Icons.Outlined.WbTwilight,
                        label = "每日早报",
                        tint = colors.toneAmber,
                        onClick = { viewModel.openMorningBriefing() },
                    )
                    TodayQuickChip(
                        icon = Icons.Outlined.DarkMode,
                        label = "晚间复盘",
                        tint = colors.toneSlate,
                        onClick = { viewModel.openEveningReview() },
                    )
                    TodayQuickChip(
                        icon = Icons.AutoMirrored.Outlined.TrendingUp,
                        label = "近 7 日 · $weekDone 项",
                        tint = colors.toneSage,
                        onClick = { showRhythmSheet = true },
                    )
                }
            }

            // 状态反馈微提示条
            if (!uiState.statusMessage.isNullOrBlank()) {
                item(key = "today_status_msg") {
                    ShinianCard(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(16.dp),
                        containerColor = colors.accentSoft,
                        borderColor = colors.accent.copy(alpha = 0.22f),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                        onClick = { viewModel.clearMessage() },
                    ) {
                        Text(
                            text = uiState.statusMessage.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.accent,
                        )
                    }
                }
            }

            // 3. 按「个性化」顺序直出纯净单层卡片（零双份重复、零卡片套卡片）
            if (visibleModules.isEmpty()) {
                item(key = "empty_diy_modules") {
                    ShinianCard(contentPadding = PaddingValues(18.dp)) {
                        Text("首页模块已全部隐藏", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = "你可以前往「我的 → 个性化」重新开启或排序想看的卡片。",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.inkTertiary,
                        )
                    }
                }
            } else {
                visibleModules.forEach { moduleKey ->
                    when (moduleKey) {
                        TodayModuleKey.HERO_NOW -> item(key = "mod_hero") {
                            TodayHeroCard(
                                nextSchedule = snapshot?.nextSchedule,
                                bucketLabel = snapshot?.currentBucketLabel ?: "今日聚焦",
                                onOpenSchedule = onOpenScheduleTab,
                                onOpenCompanion = onOpenCompanion,
                                onOpenQuickCapture = onOpenQuickCapture,
                            )
                        }

                        TodayModuleKey.FOCUS_ACTIONS -> item(key = "mod_actions") {
                            val tasks = snapshot?.focusTasks.orEmpty()
                            val done = snapshot?.completedTodayCount ?: 0
                            val total = snapshot?.totalTodayCount ?: tasks.size
                            ShinianCard(contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp)) {
                                ShinianCardHeader(
                                    icon = Icons.Outlined.TaskAlt,
                                    title = "今日行动",
                                    meta = if (total > 0) "$done / $total" else "空闲",
                                )
                                Spacer(Modifier.height(6.dp))
                                if (tasks.isEmpty()) {
                                    Text(
                                        text = "今天暂无待推进步骤，轻点下方拆出最小一步。",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.inkTertiary,
                                        modifier = Modifier.padding(vertical = 8.dp),
                                    )
                                } else {
                                    val visible = if (showAllTasks) tasks else tasks.take(4)
                                    visible.forEachIndexed { index, task ->
                                        TodayTaskRow(
                                            task = task,
                                            onToggle = {
                                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                viewModel.toggleTaskState(task.attempt.id, task.attempt.state)
                                            },
                                        )
                                        if (index < visible.lastIndex) {
                                            ShinianDivider()
                                        }
                                    }
                                }
                                Spacer(Modifier.height(4.dp))
                                ShinianDivider()
                                Spacer(Modifier.height(8.dp))
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(8.dp))
                                            .clickable(onClick = onOpenQuickCapture)
                                            .padding(vertical = 3.dp, horizontal = 2.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Outlined.Add,
                                            contentDescription = null,
                                            tint = colors.accent,
                                            modifier = Modifier.size(15.dp),
                                        )
                                        Text(
                                            text = "拆一小步行动",
                                            style = MaterialTheme.typography.labelLarge,
                                            color = colors.accent,
                                        )
                                    }
                                    if (tasks.size > 4) {
                                        Text(
                                            text = if (showAllTasks) "收起" else "展开全部 (${tasks.size})",
                                            style = MaterialTheme.typography.labelMedium,
                                            color = colors.inkSecondary,
                                            modifier = Modifier
                                                .clip(RoundedCornerShape(8.dp))
                                                .clickable { showAllTasks = !showAllTasks }
                                                .padding(horizontal = 6.dp, vertical = 3.dp),
                                        )
                                    }
                                }
                            }
                        }

                        TodayModuleKey.RECENT_THOUGHTS -> item(key = "mod_thoughts") {
                            val captures = snapshot?.recentCaptures.orEmpty()
                            val activeCount = snapshot?.activeThoughtCount ?: captures.size
                            ShinianCard(contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp)) {
                                ShinianCardHeader(
                                    icon = Icons.Outlined.Lightbulb,
                                    title = "最近念头",
                                    meta = "$activeCount 条",
                                    onClick = onOpenExploreTab,
                                )
                                Spacer(Modifier.height(6.dp))
                                if (captures.isEmpty()) {
                                    Text(
                                        text = "把脑海里的微光留下来，不需要完美，随时记下一句话。",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = colors.inkTertiary,
                                        modifier = Modifier.padding(vertical = 8.dp),
                                    )
                                } else {
                                    val visibleCaptures = captures.take(3)
                                    visibleCaptures.forEachIndexed { index, capture ->
                                        Column(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .clip(RoundedCornerShape(8.dp))
                                                .clickable { onOpenCaptureDetail(capture.id) }
                                                .padding(vertical = 8.dp),
                                        ) {
                                            Text(
                                                text = cleanMarkdownPreview(capture.rawText),
                                                style = MaterialTheme.typography.bodyMedium,
                                                color = colors.ink,
                                                maxLines = 2,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                            Spacer(Modifier.height(2.dp))
                                            Row(
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                            ) {
                                                Text(
                                                    text = DateTimeUtils.formatRelativeTime(capture.createdAt),
                                                    style = MaterialTheme.typography.labelSmall,
                                                    color = colors.inkTertiary,
                                                )
                                                if (capture.syncPending) {
                                                    Text(
                                                        text = "· 待同步",
                                                        style = MaterialTheme.typography.labelSmall,
                                                        color = colors.warning,
                                                    )
                                                }
                                            }
                                        }
                                        if (index < visibleCaptures.lastIndex) {
                                            ShinianDivider()
                                        }
                                    }
                                }
                                Spacer(Modifier.height(4.dp))
                                ShinianDivider()
                                Spacer(Modifier.height(8.dp))
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(8.dp))
                                            .clickable(onClick = onOpenQuickCapture)
                                            .padding(vertical = 3.dp, horizontal = 2.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Outlined.Add,
                                            contentDescription = null,
                                            tint = colors.accent,
                                            modifier = Modifier.size(15.dp),
                                        )
                                        Text(
                                            text = "记一条念头",
                                            style = MaterialTheme.typography.labelLarge,
                                            color = colors.accent,
                                        )
                                    }
                                    Text(
                                        text = "全部念头 →",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = colors.inkSecondary,
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(8.dp))
                                            .clickable(onClick = onOpenExploreTab)
                                            .padding(horizontal = 6.dp, vertical = 3.dp),
                                    )
                                }
                            }
                        }

                        TodayModuleKey.PAIR_METRICS -> item(key = "mod_pair") {
                            val total = snapshot?.totalTodayCount ?: 0
                            val done = snapshot?.completedTodayCount ?: 0
                            val scheduleCount = snapshot?.todaySchedules?.size ?: 0
                            val weekDone = snapshot?.weekDoneCount ?: 0
                            ShinianCard(
                                shape = RoundedCornerShape(22.dp),
                                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
                                onClick = { showRhythmSheet = true },
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    MetricPillCell(value = "$done/$total", label = "今日行动", modifier = Modifier.weight(1f))
                                    MetricPillCell(value = "$scheduleCount", label = "今日日程", modifier = Modifier.weight(1f))
                                    MetricPillCell(value = "$weekDone", label = "近 7 日完成", modifier = Modifier.weight(1f))
                                }
                            }
                        }
                    }
                }
            }
        }

        // iOS 26 顶部滚动边缘柔和渐隐 + 悬浮右对齐双按钮液态玻璃胶囊
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .align(Alignment.TopCenter)
                .background(
                    Brush.verticalGradient(
                        0.0f to colors.background.copy(alpha = if (colors.isDark) 0.72f else 0.68f),
                        0.55f to colors.background.copy(alpha = if (colors.isDark) 0.24f else 0.18f),
                        1.0f to Color.Transparent,
                    )
                )
                .windowInsetsPadding(WindowInsets.statusBars)
                .padding(horizontal = 16.dp, vertical = 8.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (uiState.isRefreshing) {
                    CircularProgressIndicator(
                        modifier = Modifier
                            .padding(end = 10.dp)
                            .size(15.dp),
                        strokeWidth = 1.6.dp,
                        color = colors.accent,
                    )
                }
                ShinianTopDualCapsule(
                    leftIcon = Icons.Outlined.AutoAwesome,
                    leftContentDescription = "AI 成长伙伴",
                    onLeftClick = onOpenCompanion,
                    rightIcon = if (isLinked) Icons.Outlined.Refresh else Icons.Outlined.Add,
                    rightContentDescription = if (isLinked) "刷新同步" else "快速记录",
                    onRightClick = {
                        if (isLinked) viewModel.refresh() else onOpenQuickCapture()
                    },
                    backdropState = todayBackdrop,
                )
            }
        }
    }

    // 7 日节奏与早晚复盘浮层 Sheet
    if (showRhythmSheet) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        val bars = snapshot?.last7DaysBars.orEmpty()
        val weekDone = snapshot?.weekDoneCount ?: 0
        val scheduleCount = snapshot?.todaySchedules?.size ?: 0
        val thoughtCount = snapshot?.activeThoughtCount ?: 0

        ModalBottomSheet(
            onDismissRequest = { showRhythmSheet = false },
            sheetState = sheetState,
            containerColor = colors.background,
            shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Column {
                    Text("近 7 日推进与复盘", style = MaterialTheme.typography.titleLarge, color = colors.ink)
                    Spacer(Modifier.height(3.dp))
                    Text(
                        text = "近 7 日完成 $weekDone 项行动 · 活跃念头 $thoughtCount 条 · 今日日程 $scheduleCount 项",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.inkTertiary,
                    )
                }

                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    MiniSevenDayBarChart(bars = bars)
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    CompactPairPillButton(
                        icon = Icons.Outlined.WbTwilight,
                        label = "打开每日早报",
                        onClick = {
                            showRhythmSheet = false
                            viewModel.openMorningBriefing()
                        },
                        modifier = Modifier.weight(1f),
                    )
                    CompactPairPillButton(
                        icon = Icons.Outlined.DarkMode,
                        label = "生成晚间复盘",
                        onClick = {
                            showRhythmSheet = false
                            viewModel.openEveningReview()
                        },
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }

    // 每日早报 / 晚间复盘弹窗
    uiState.briefingDialog?.let { brief ->
        AlertDialog(
            onDismissRequest = { viewModel.dismissBriefing() },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = {
                Column {
                    Text(brief.title, style = MaterialTheme.typography.titleLarge, color = colors.ink)
                    Spacer(Modifier.height(2.dp))
                    Text(brief.sourceLabel, style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
                }
            },
            text = {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState()),
                ) {
                    ShinianMarkdownText(
                        markdown = brief.markdownContent,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(onClick = { viewModel.saveBriefingAsCapture(brief) }) {
                    Text("存为念头", color = colors.accent)
                }
            },
            dismissButton = {
                TextButton(onClick = { viewModel.dismissBriefing() }) {
                    Text("关闭", color = colors.inkSecondary)
                }
            },
        )
    }
}

@Composable
private fun TodayQuickChip(
    icon: ImageVector,
    label: String,
    tint: Color,
    highlighted: Boolean = false,
    onClick: () -> Unit,
) {
    val colors = ShinianTheme.colors
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (highlighted) tint.copy(alpha = if (colors.isDark) 0.22f else 0.13f) else colors.surface)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Icon(imageVector = icon, contentDescription = null, tint = tint, modifier = Modifier.size(14.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = if (highlighted) FontWeight.SemiBold else FontWeight.Normal,
            color = if (highlighted) tint else colors.inkSecondary,
        )
    }
}

@Composable
private fun MetricPillCell(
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
            style = MaterialTheme.typography.titleMedium,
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
private fun TodayHeroCard(
    nextSchedule: ScheduleOccurrence?,
    bucketLabel: String,
    onOpenSchedule: () -> Unit,
    onOpenCompanion: () -> Unit,
    onOpenQuickCapture: () -> Unit,
) {
    val colors = ShinianTheme.colors
    val nowMs = System.currentTimeMillis()

    ShinianCard(
        modifier = Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
        onClick = if (nextSchedule != null) onOpenSchedule else onOpenCompanion,
    ) {
        ShinianCardHeader(
            icon = Icons.Outlined.Schedule,
            title = "此刻",
            meta = bucketLabel,
            onClick = onOpenSchedule,
        )
        Spacer(Modifier.height(10.dp))

        if (nextSchedule != null) {
            val cat = ScheduleCategory.fromKey(nextSchedule.schedule.category)
            val isOngoing = nowMs in nextSchedule.startsAt..nextSchedule.endsAt
            val dotColor = when (cat) {
                ScheduleCategory.COURSE -> colors.toneSlate
                ScheduleCategory.EXAM -> colors.toneRose
                ScheduleCategory.PRACTICE -> colors.toneSage
                ScheduleCategory.PERSONAL, ScheduleCategory.MEETING -> colors.toneAmber
                else -> colors.accent
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(dotColor),
                        )
                        Text(
                            text = buildString {
                                append(if (isOngoing) "正在进行" else "即将开始")
                                append(" · ")
                                append(
                                    if (nextSchedule.schedule.allDay) "全天"
                                    else "${DateTimeUtils.formatHm(nextSchedule.startsAt)}–${DateTimeUtils.formatHm(nextSchedule.endsAt)}"
                                )
                            },
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.inkSecondary,
                            maxLines = 1,
                        )
                    }
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = nextSchedule.schedule.title,
                        style = MaterialTheme.typography.titleMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Spacer(Modifier.width(10.dp))
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(colors.surfaceSecondary)
                            .clickable(onClick = onOpenSchedule),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.CalendarToday,
                            contentDescription = "查看日程",
                            tint = colors.inkSecondary,
                            modifier = Modifier.size(17.dp),
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(38.dp)
                            .clip(CircleShape)
                            .background(colors.solid)
                            .clickable(onClick = onOpenCompanion),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.AutoAwesome,
                            contentDescription = "AI 伙伴",
                            tint = colors.onSolid,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        } else {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = "此刻空闲 · 自由专注时段",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.inkTertiary,
                    )
                    Spacer(Modifier.height(3.dp))
                    Text(
                        text = "梳理想法、拆分行动或让 AI 排今日",
                        style = MaterialTheme.typography.titleSmall,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                Spacer(Modifier.width(10.dp))
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(colors.surfaceSecondary)
                            .clickable(onClick = onOpenQuickCapture),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Add,
                            contentDescription = "快速记录",
                            tint = colors.inkSecondary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(38.dp)
                            .clip(CircleShape)
                            .background(colors.solid)
                            .clickable(onClick = onOpenCompanion),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.AutoAwesome,
                            contentDescription = "AI 伙伴",
                            tint = colors.onSolid,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MiniSevenDayBarChart(bars: List<DayActivityBar>) {
    val colors = ShinianTheme.colors
    val safeBars = if (bars.size == 7) {
        bars
    } else {
        listOf("一", "二", "三", "四", "五", "六", "日").mapIndexed { idx, label ->
            DayActivityBar(dayLabel = label, count = 0, isToday = idx == 6)
        }
    }
    val maxCount = (safeBars.maxOfOrNull { it.count } ?: 0).coerceAtLeast(1)

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.Bottom,
    ) {
        safeBars.forEach { bar ->
            val ratio = if (bar.count == 0) 0f else (bar.count.toFloat() / maxCount.toFloat()).coerceIn(0.24f, 1f)
            val barHeight = if (bar.count == 0) 4.dp else (10 + (26 * ratio)).dp
            val barColor = when {
                bar.isToday && bar.count > 0 -> colors.accent
                bar.isToday -> colors.accent.copy(alpha = 0.55f)
                bar.count > 0 -> colors.inkSecondary.copy(alpha = 0.78f)
                else -> colors.surfaceSunk
            }
            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                modifier = Modifier.weight(1f),
            ) {
                Box(
                    modifier = Modifier.height(38.dp),
                    contentAlignment = Alignment.BottomCenter,
                ) {
                    Box(
                        modifier = Modifier
                            .width(7.dp)
                            .height(barHeight)
                            .clip(RoundedCornerShape(999.dp))
                            .background(barColor),
                    )
                }
                Spacer(Modifier.height(6.dp))
                Text(
                    text = bar.dayLabel,
                    style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
                    color = if (bar.isToday) colors.ink else colors.inkTertiary,
                )
            }
        }
    }
}

@Composable
private fun CompactPairPillButton(
    icon: ImageVector,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ShinianTheme.colors
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(14.dp))
            .background(colors.surface)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 12.dp),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = colors.accent,
            modifier = Modifier.size(16.dp),
        )
        Spacer(Modifier.width(6.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.labelLarge,
            color = colors.ink,
            maxLines = 1,
        )
    }
}

@Composable
private fun TodayTaskRow(
    task: TodayFocusTask,
    onToggle: () -> Unit,
) {
    val colors = ShinianTheme.colors
    val isDone = task.attempt.state == "done"
    val isInProgress = task.attempt.state == "in_progress"

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onToggle)
            .padding(vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .size(20.dp)
                .clip(CircleShape)
                .background(
                    when {
                        isDone -> colors.accent
                        isInProgress -> colors.accentSoft
                        else -> Color.Transparent
                    }
                )
                .border(
                    width = 1.5.dp,
                    color = when {
                        isDone -> colors.accent
                        isInProgress -> colors.accent
                        else -> colors.borderStrong
                    },
                    shape = CircleShape,
                ),
            contentAlignment = Alignment.Center,
        ) {
            if (isDone) {
                Icon(
                    imageVector = Icons.Outlined.Check,
                    contentDescription = "已完成",
                    tint = colors.onAccent,
                    modifier = Modifier.size(12.dp),
                )
            } else if (isInProgress) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(colors.accent),
                )
            }
        }
        Spacer(Modifier.width(12.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = task.cleanTitle,
                style = MaterialTheme.typography.bodyMedium,
                color = if (isDone) colors.inkTertiary else colors.ink,
                textDecoration = if (isDone) TextDecoration.LineThrough else TextDecoration.None,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            val metaParts = buildList {
                if (task.priority == "P0") add("P0 优先")
                when (task.attempt.state) {
                    "in_progress" -> add("进行中")
                    "done" -> add("已完成")
                }
                if (!task.scheduledRange.isNullOrBlank()) add(task.scheduledRange)
            }
            if (metaParts.isNotEmpty()) {
                Spacer(Modifier.height(2.dp))
                Text(
                    text = metaParts.joinToString(" · "),
                    style = MaterialTheme.typography.labelSmall,
                    color = when {
                        task.priority == "P0" && !isDone -> colors.danger
                        isInProgress -> colors.accent
                        else -> colors.inkTertiary
                    },
                )
            }
        }
    }
}
