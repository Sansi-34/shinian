package com.shinian.app.ui.schedule

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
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
import androidx.compose.material.icons.outlined.Bolt
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.CalendarToday
import androidx.compose.material.icons.outlined.ChevronLeft
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.EventBusy
import androidx.compose.material.icons.outlined.FilterList
import androidx.compose.material.icons.outlined.LocationOn
import androidx.compose.material.icons.outlined.Repeat
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Shield
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import com.shinian.app.data.local.AttemptEntity
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.ScheduleEntity
import com.shinian.app.data.repository.RecurrenceType
import com.shinian.app.data.repository.ScheduleCategory
import com.shinian.app.data.repository.ScheduleOccurrence
import com.shinian.app.ui.components.ShinianBentoTile
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianEmptyState
import com.shinian.app.ui.components.ShinianPill
import com.shinian.app.ui.components.ShinianSegmentedControl
import com.shinian.app.ui.theme.ShinianColors
import com.shinian.app.ui.theme.ShinianTheme
import java.time.DayOfWeek
import java.time.LocalDate

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ScheduleScreen(
    viewModel: ScheduleViewModel,
) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val data by viewModel.screenData.collectAsStateWithLifecycle()
    val colors = ShinianTheme.colors
    val today = remember { DateTimeUtils.todayDate() }
    val isViewingToday = uiState.selectedDate == today
    val nowMs = System.currentTimeMillis()

    // 轻浮层开关：主屏保持「周历条 + 轻量工具胶囊 + 当日时间轴」极简结构，辅助面板统一用 BottomSheet 按需唤出
    var showMonthSheet by remember { mutableStateOf(false) }
    var showActionPoolSheet by remember { mutableStateOf(false) }
    var showCurveSheet by remember { mutableStateOf(false) }
    var showFilterRow by remember { mutableStateOf(false) }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background)
            .windowInsetsPadding(WindowInsets.statusBars),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 122.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // 顶部紧凑大字月标题 + 右侧「今天」与高对比新建圆钮
        item {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 4.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column {
                    Text(
                        text = DateTimeUtils.formatYearMonth(uiState.displayedMonth),
                        style = MaterialTheme.typography.headlineMedium,
                        color = colors.ink,
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = "${DateTimeUtils.formatCnDate(uiState.selectedDate)} · ${DateTimeUtils.weekdayCn(uiState.selectedDate)}" +
                            if (data.selectedDayOccurrences.isNotEmpty()) " · ${data.selectedDayOccurrences.size} 项安排" else "",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.inkTertiary,
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    if (!isViewingToday) {
                        Box(
                            modifier = Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(colors.surface)
                                .clickable { viewModel.selectDate(today) }
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                        ) {
                            Text(
                                text = "回今天",
                                style = MaterialTheme.typography.labelLarge,
                                color = colors.accent,
                            )
                        }
                    }
                    Box(
                        modifier = Modifier
                            .size(40.dp)
                            .clip(CircleShape)
                            .background(colors.solid)
                            .clickable { viewModel.openNewEditor() },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Add,
                            contentDescription = "新建日程",
                            tint = colors.onSolid,
                            modifier = Modifier.size(20.dp),
                        )
                    }
                }
            }
        }

        // 1. 常驻轻盈周日历条：点选任意日期即刻切时间轴，无需展开抽屉
        item(key = "schedule_week_strip") {
            WeekStripCard(
                selectedDate = uiState.selectedDate,
                today = today,
                datesWithEvents = data.datesWithEvents,
                onSelectDate = { viewModel.selectDate(it) },
                onPrevWeek = { viewModel.shiftWeek(-1) },
                onNextWeek = { viewModel.shiftWeek(1) },
            )
        }

        // 2. 单行轻量工具胶囊条：月视图、待排行动池、动态曲线与分类筛选全部按需唤出，不把时间轴顶飞
        item(key = "schedule_tool_strip") {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                ScheduleToolChip(
                    icon = Icons.Outlined.CalendarMonth,
                    label = "月历与节奏",
                    tint = colors.accent,
                    highlighted = false,
                    onClick = { showMonthSheet = true },
                )
                ScheduleToolChip(
                    icon = Icons.Outlined.Bolt,
                    label = if (data.unscheduledActions.isNotEmpty()) {
                        "待排行动 (${data.unscheduledActions.size})"
                    } else "智能排槽",
                    tint = colors.toneAmber,
                    highlighted = data.unscheduledActions.isNotEmpty(),
                    onClick = {
                        if (data.unscheduledActions.isNotEmpty()) {
                            showActionPoolSheet = true
                        } else {
                            viewModel.openNewEditor()
                        }
                    },
                )
                ScheduleToolChip(
                    icon = Icons.AutoMirrored.Outlined.TrendingUp,
                    label = "动态曲线",
                    tint = colors.toneSlate,
                    highlighted = false,
                    onClick = { showCurveSheet = true },
                )
                ScheduleToolChip(
                    icon = Icons.Outlined.FilterList,
                    label = uiState.selectedCategory?.label ?: "筛选",
                    tint = uiState.selectedCategory?.let { categoryToneColor(it, colors) } ?: colors.inkSecondary,
                    highlighted = uiState.selectedCategory != null || showFilterRow,
                    onClick = { showFilterRow = !showFilterRow },
                )
            }
        }

        // 仅在点击「筛选」或存在激活分类时轻展一行分类标签
        if (showFilterRow || uiState.selectedCategory != null) {
            item(key = "schedule_category_filter_row") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    CategoryFilterChip(
                        label = "全部",
                        dotColor = null,
                        selected = uiState.selectedCategory == null,
                        onClick = {
                            viewModel.selectCategory(null)
                            showFilterRow = false
                        },
                    )
                    listOf(
                        ScheduleCategory.COURSE,
                        ScheduleCategory.EXAM,
                        ScheduleCategory.STUDY,
                        ScheduleCategory.PERSONAL,
                        ScheduleCategory.PRACTICE,
                    ).forEach { cat ->
                        CategoryFilterChip(
                            label = cat.label,
                            dotColor = categoryToneColor(cat, colors),
                            selected = uiState.selectedCategory == cat,
                            onClick = { viewModel.selectCategory(cat) },
                        )
                    }
                }
            }
        }

        if (!uiState.message.isNullOrBlank()) {
            item {
                ShinianCard(
                    shape = RoundedCornerShape(16.dp),
                    containerColor = colors.accentSoft,
                    borderColor = colors.accent.copy(alpha = 0.22f),
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                    onClick = { viewModel.clearMessage() },
                ) {
                    Text(
                        text = uiState.message.orEmpty(),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.accent,
                    )
                }
            }
        }

        // 3. 当日莫兰迪时间轴（主角位直出）
        val occurrences = data.selectedDayOccurrences
        if (occurrences.isEmpty()) {
            item {
                ShinianCard(contentPadding = PaddingValues(4.dp)) {
                    ShinianEmptyState(
                        icon = Icons.Outlined.CalendarToday,
                        title = "${DateTimeUtils.formatCnDate(uiState.selectedDate)} 暂无日程",
                        description = "日程仅由你主动安排，绝不静默打扰。点击右上角「＋」即可新增课程、考试或专注时段。",
                        actionLabel = "安排一段日程",
                        onAction = { viewModel.openNewEditor() },
                    )
                }
            }
        } else {
            val showTimelineRail = true
            val nowInsertIndex = if (isViewingToday && showTimelineRail) {
                val firstNotEnded = occurrences.indexOfFirst { it.endsAt > nowMs }
                if (firstNotEnded == -1) occurrences.size else firstNotEnded
            } else {
                -1
            }

            occurrences.forEachIndexed { index, occ ->
                if (index == nowInsertIndex) {
                    item(key = "now_indicator") {
                        TimelineNowIndicator(nowMs = nowMs)
                    }
                }
                item(key = occ.occurrenceId) {
                    val isPast = isViewingToday && !occ.schedule.allDay && occ.endsAt <= nowMs
                    val isOngoing = isViewingToday && !occ.schedule.allDay && nowMs in occ.startsAt..occ.endsAt
                    val isLast = index == occurrences.lastIndex
                    ScheduleTimelineCard(
                        occurrence = occ,
                        showTimelineRail = showTimelineRail,
                        isPast = isPast,
                        isOngoing = isOngoing,
                        isFirst = index == 0,
                        isLast = isLast,
                        onEdit = { viewModel.openEditEditor(occ.schedule) },
                        onCancel = { viewModel.cancelSchedule(occ.schedule.id) },
                    )
                }
            }

            if (nowInsertIndex == occurrences.size) {
                item(key = "now_indicator_end") {
                    TimelineNowIndicator(nowMs = nowMs)
                }
            }
        }
    }

    // 浮层 A：月历网格 + 全天时间节奏能量带
    if (showMonthSheet) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
            onDismissRequest = { showMonthSheet = false },
            sheetState = sheetState,
            containerColor = colors.background,
            shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("月历与时间节奏", style = MaterialTheme.typography.titleLarge, color = colors.ink)
                MonthGridCard(
                    displayedMonth = uiState.displayedMonth,
                    selectedDate = uiState.selectedDate,
                    today = today,
                    datesWithEvents = data.datesWithEvents,
                    onSelectDate = {
                        viewModel.selectDate(it)
                        showMonthSheet = false
                    },
                    onPrevMonth = { viewModel.shiftMonth(-1) },
                    onNextMonth = { viewModel.shiftMonth(1) },
                )
                DayRhythmEnergyStripCard(
                    selectedDate = uiState.selectedDate,
                    isToday = isViewingToday,
                    occurrences = data.selectedDayOccurrences,
                    scheduledMinutes = data.scheduledMinutes,
                    nowMs = nowMs,
                )
            }
        }
    }

    // 浮层 B：未排期行动池 · 智能找空一键排槽
    if (showActionPoolSheet) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
            onDismissRequest = { showActionPoolSheet = false },
            sheetState = sheetState,
            containerColor = colors.background,
            shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                UnscheduledActionsPoolCard(
                    actions = data.unscheduledActions,
                    suggestedSlot = data.suggestedSlot,
                    focusDurationMinutes = data.focusDurationMinutes,
                    onSmartSchedule = { action ->
                        showActionPoolSheet = false
                        viewModel.openSmartScheduleForAction(action)
                    },
                )
            }
        }
    }

    // 浮层 C：7 / 14 / 30 天自主动态使用曲线
    if (showCurveSheet) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
            onDismissRequest = { showCurveSheet = false },
            sheetState = sheetState,
            containerColor = colors.background,
            shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 28.dp),
            ) {
                ScheduleUsageCurveCard(
                    curve = data.usageCurve,
                    selectedDate = uiState.selectedDate,
                    expanded = true,
                    onToggleExpanded = { showCurveSheet = false },
                    onSelectRange = { viewModel.setCurveRange(it) },
                    onSelectDate = {
                        viewModel.selectDate(it)
                        showCurveSheet = false
                    },
                )
            }
        }
    }

    // 新建 / 编辑日程 BottomSheet
    if (uiState.showEditor) {
        ScheduleEditorSheet(
            initialDate = uiState.selectedDate,
            editing = uiState.editingSchedule,
            preset = uiState.editorPreset,
            onDismiss = { viewModel.closeEditor() },
            onSubmit = { title, cat, date, startHm, endHm, allDay, location, note, rec ->
                viewModel.submitSchedule(
                    title = title,
                    category = cat,
                    date = date,
                    startHm = startHm,
                    endHm = endHm,
                    allDay = allDay,
                    location = location,
                    note = note,
                    recurrence = rec,
                    editingScheduleId = uiState.editingSchedule?.id,
                )
            },
        )
    }

    // 真实日程冲突二次确认对话框
    uiState.pendingConflict?.let { conflict ->
        AlertDialog(
            onDismissRequest = { viewModel.dismissConflict() },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            icon = {
                Icon(
                    imageVector = Icons.Outlined.WarningAmber,
                    contentDescription = null,
                    tint = colors.warning,
                )
            },
            title = {
                Text("检测到日程时间冲突", style = MaterialTheme.typography.titleLarge, color = colors.ink)
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = conflict.message,
                        style = MaterialTheme.typography.bodyMedium,
                        color = colors.inkSecondary,
                    )
                    conflict.conflicts.take(4).forEach { occ ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.warningSoft)
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = occ.schedule.title,
                                style = MaterialTheme.typography.labelLarge,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            Spacer(Modifier.width(8.dp))
                            Text(
                                text = "${DateTimeUtils.formatHm(occ.startsAt)}-${DateTimeUtils.formatHm(occ.endsAt)}",
                                style = MaterialTheme.typography.labelMedium,
                                color = colors.warning,
                            )
                        }
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = { viewModel.confirmOverlapConflict() },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) {
                    Text("仍要重叠安排", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { viewModel.dismissConflict() }) {
                    Text("返回调整", color = colors.inkSecondary)
                }
            },
        )
    }
}

private fun categoryToneColor(category: ScheduleCategory, colors: ShinianColors): Color = when (category) {
    ScheduleCategory.COURSE -> colors.toneSlate
    ScheduleCategory.EXAM -> colors.toneRose
    ScheduleCategory.STUDY -> colors.accent
    ScheduleCategory.PRACTICE -> colors.toneSage
    ScheduleCategory.PERSONAL, ScheduleCategory.MEETING -> colors.toneAmber
    ScheduleCategory.REST -> colors.toneSage
}

@Composable
private fun ScheduleToolChip(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    tint: Color,
    highlighted: Boolean,
    onClick: () -> Unit,
) {
    val colors = ShinianTheme.colors
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (highlighted) tint.copy(alpha = if (colors.isDark) 0.20f else 0.12f) else colors.surface)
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
private fun TimelineNowIndicator(nowMs: Long) {
    val colors = ShinianTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .clip(RoundedCornerShape(999.dp))
                .background(colors.solid)
                .padding(horizontal = 8.dp, vertical = 3.dp),
        ) {
            Text(
                text = "NOW ${DateTimeUtils.formatHm(nowMs)}",
                style = MaterialTheme.typography.labelSmall.copy(
                    fontSize = 10.sp,
                    fontWeight = FontWeight.SemiBold,
                ),
                color = colors.onSolid,
            )
        }
        Spacer(Modifier.width(8.dp))
        Box(
            modifier = Modifier
                .size(6.dp)
                .clip(CircleShape)
                .background(colors.accent),
        )
        Box(
            modifier = Modifier
                .weight(1f)
                .height(1.dp)
                .background(colors.accent.copy(alpha = 0.5f)),
        )
    }
}

@Composable
private fun CategoryFilterChip(
    label: String,
    dotColor: Color?,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = ShinianTheme.colors
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (selected) colors.solid else colors.surface)
            .clickable(onClick = onClick)
            .padding(horizontal = 13.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (dotColor != null && !selected) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(dotColor),
            )
        }
        Text(
            text = label,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            color = if (selected) colors.onSolid else colors.inkSecondary,
        )
    }
}

@Composable
private fun WeekStripCard(
    selectedDate: LocalDate,
    today: LocalDate,
    datesWithEvents: Set<LocalDate>,
    onSelectDate: (LocalDate) -> Unit,
    onPrevWeek: () -> Unit,
    onNextWeek: () -> Unit,
) {
    val colors = ShinianTheme.colors
    val days = remember(selectedDate) { DateTimeUtils.weekDaysOf(selectedDate) }

    ShinianCard(contentPadding = PaddingValues(horizontal = 8.dp, vertical = 12.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            IconButton(onClick = onPrevWeek, modifier = Modifier.size(30.dp)) {
                Icon(Icons.Outlined.ChevronLeft, contentDescription = "上一周", tint = colors.inkTertiary)
            }
            Row(
                modifier = Modifier.weight(1f),
                horizontalArrangement = Arrangement.SpaceAround,
            ) {
                days.forEach { day ->
                    val isSelected = day == selectedDate
                    val isToday = day == today
                    val hasEvent = day in datesWithEvents
                    Column(
                        modifier = Modifier
                            .clip(RoundedCornerShape(14.dp))
                            .background(if (isSelected) colors.solid else Color.Transparent)
                            .clickable { onSelectDate(day) }
                            .padding(horizontal = 9.dp, vertical = 7.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(
                            text = DateTimeUtils.shortWeekdayCn(day.dayOfWeek),
                            style = MaterialTheme.typography.labelSmall,
                            color = if (isSelected) colors.onSolid.copy(alpha = 0.78f) else colors.inkTertiary,
                        )
                        Spacer(Modifier.height(5.dp))
                        Text(
                            text = day.dayOfMonth.toString(),
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = if (isSelected || isToday) FontWeight.Bold else FontWeight.Medium,
                            color = when {
                                isSelected -> colors.onSolid
                                isToday -> colors.accent
                                else -> colors.ink
                            },
                        )
                        Spacer(Modifier.height(5.dp))
                        Box(
                            modifier = Modifier
                                .size(4.dp)
                                .clip(CircleShape)
                                .background(
                                    when {
                                        !hasEvent -> Color.Transparent
                                        isSelected -> colors.onSolid
                                        else -> colors.accent
                                    }
                                ),
                        )
                    }
                }
            }
            IconButton(onClick = onNextWeek, modifier = Modifier.size(30.dp)) {
                Icon(Icons.Outlined.ChevronRight, contentDescription = "下一周", tint = colors.inkTertiary)
            }
        }
    }
}

@Composable
private fun MonthGridCard(
    displayedMonth: LocalDate,
    selectedDate: LocalDate,
    today: LocalDate,
    datesWithEvents: Set<LocalDate>,
    onSelectDate: (LocalDate) -> Unit,
    onPrevMonth: () -> Unit,
    onNextMonth: () -> Unit,
) {
    val colors = ShinianTheme.colors
    val cells = remember(displayedMonth) { DateTimeUtils.monthCalendarCells(displayedMonth) }

    ShinianCard(contentPadding = PaddingValues(14.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            IconButton(onClick = onPrevMonth, modifier = Modifier.size(32.dp)) {
                Icon(Icons.Outlined.ChevronLeft, contentDescription = "上月", tint = colors.inkSecondary)
            }
            Text(
                text = DateTimeUtils.formatYearMonth(displayedMonth),
                style = MaterialTheme.typography.titleMedium,
                color = colors.ink,
            )
            IconButton(onClick = onNextMonth, modifier = Modifier.size(32.dp)) {
                Icon(Icons.Outlined.ChevronRight, contentDescription = "下月", tint = colors.inkSecondary)
            }
        }
        Spacer(Modifier.height(8.dp))
        Row(modifier = Modifier.fillMaxWidth()) {
            DayOfWeek.entries.forEach { dow ->
                Text(
                    text = DateTimeUtils.shortWeekdayCn(dow),
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.inkTertiary,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.weight(1f),
                )
            }
        }
        Spacer(Modifier.height(6.dp))
        cells.chunked(7).forEach { week ->
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 2.dp),
            ) {
                week.forEach { day ->
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .height(40.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        if (day != null) {
                            val isSelected = day == selectedDate
                            val isToday = day == today
                            val hasEvent = day in datesWithEvents
                            Column(
                                modifier = Modifier
                                    .size(36.dp)
                                    .clip(RoundedCornerShape(11.dp))
                                    .background(if (isSelected) colors.solid else Color.Transparent)
                                    .clickable { onSelectDate(day) },
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.Center,
                            ) {
                                Text(
                                    text = day.dayOfMonth.toString(),
                                    style = MaterialTheme.typography.bodySmall,
                                    fontWeight = if (isSelected || isToday) FontWeight.Bold else FontWeight.Normal,
                                    color = when {
                                        isSelected -> colors.onSolid
                                        isToday -> colors.accent
                                        else -> colors.ink
                                    },
                                )
                                Box(
                                    modifier = Modifier
                                        .size(3.5.dp)
                                        .clip(CircleShape)
                                        .background(
                                            when {
                                                !hasEvent -> Color.Transparent
                                                isSelected -> colors.onSolid
                                                else -> colors.accent
                                            }
                                        ),
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ScheduleTimelineCard(
    occurrence: ScheduleOccurrence,
    showTimelineRail: Boolean,
    isPast: Boolean,
    isOngoing: Boolean,
    isFirst: Boolean,
    isLast: Boolean,
    onEdit: () -> Unit,
    onCancel: () -> Unit,
) {
    val colors = ShinianTheme.colors
    val sch = occurrence.schedule
    val category = ScheduleCategory.fromKey(sch.category)
    val toneColor = categoryToneColor(category, colors)

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(IntrinsicSize.Min)
            .alpha(if (isPast) 0.56f else 1f),
        verticalAlignment = Alignment.Top,
    ) {
        if (showTimelineRail) {
            // 左侧等宽数字时间列
            Column(
                modifier = Modifier
                    .width(44.dp)
                    .padding(top = 12.dp),
                horizontalAlignment = Alignment.End,
            ) {
                Text(
                    text = if (sch.allDay) "全天" else DateTimeUtils.formatHm(occurrence.startsAt),
                    style = MaterialTheme.typography.labelLarge,
                    fontWeight = if (isOngoing) FontWeight.Bold else FontWeight.Medium,
                    color = if (isOngoing) colors.accent else colors.ink,
                )
                if (!sch.allDay) {
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = DateTimeUtils.formatHm(occurrence.endsAt),
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.inkTertiary,
                    )
                }
            }

            // 中间连续垂直时间细轴 + 节点
            Box(
                modifier = Modifier
                    .width(22.dp)
                    .fillMaxHeight(),
                contentAlignment = Alignment.TopCenter,
            ) {
                // 上段轴线
                if (!isFirst) {
                    Box(
                        modifier = Modifier
                            .width(1.dp)
                            .height(16.dp)
                            .background(colors.borderStrong),
                    )
                }
                // 下段轴线
                if (!isLast) {
                    Box(
                        modifier = Modifier
                            .padding(top = 24.dp)
                            .width(1.dp)
                            .fillMaxHeight()
                            .background(colors.borderStrong),
                    )
                }
                // 节点圆点
                Box(
                    modifier = Modifier
                        .padding(top = 16.dp)
                        .size(if (isOngoing) 10.dp else 8.dp)
                        .clip(CircleShape)
                        .background(
                            when {
                                isOngoing -> colors.accent
                                isPast -> colors.background
                                else -> toneColor
                            }
                        )
                        .then(
                            if (isPast) {
                                Modifier.border(1.5.dp, colors.inkTertiary, CircleShape)
                            } else if (isOngoing) {
                                Modifier.border(2.dp, colors.accentSoft, CircleShape)
                            } else {
                                Modifier
                            }
                        ),
                )
            }
        }

        // 右侧无框 20dp 莫兰迪卡片
        ShinianCard(
            modifier = Modifier.weight(1f),
            shape = RoundedCornerShape(20.dp),
            contentPadding = PaddingValues(14.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(IntrinsicSize.Min),
                verticalAlignment = Alignment.Top,
            ) {
                Box(
                    modifier = Modifier
                        .width(3.dp)
                        .fillMaxHeight()
                        .padding(vertical = 2.dp)
                        .clip(RoundedCornerShape(999.dp))
                        .background(toneColor),
                )
                Spacer(Modifier.width(12.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ShinianPill(
                                text = category.label,
                                textColor = toneColor,
                                backgroundColor = toneColor.copy(alpha = 0.14f),
                            )
                            if (isOngoing) {
                                ShinianPill(
                                    text = "进行中",
                                    textColor = colors.accent,
                                    backgroundColor = colors.accentSoft,
                                )
                            }
                            if (occurrence.isRecurring) {
                                ShinianPill(
                                    text = "重复",
                                    icon = Icons.Outlined.Repeat,
                                    textColor = colors.inkSecondary,
                                    backgroundColor = colors.surfaceSecondary,
                                )
                            }
                            if (sch.protectedBlock) {
                                ShinianPill(
                                    text = "固定",
                                    icon = Icons.Outlined.Shield,
                                    textColor = colors.toneAmber,
                                    backgroundColor = colors.toneAmber.copy(alpha = 0.14f),
                                )
                            }
                        }
                        Row {
                            IconButton(onClick = onEdit, modifier = Modifier.size(28.dp)) {
                                Icon(
                                    imageVector = Icons.Outlined.Edit,
                                    contentDescription = "编辑日程",
                                    tint = colors.inkTertiary,
                                    modifier = Modifier.size(15.dp),
                                )
                            }
                            IconButton(onClick = onCancel, modifier = Modifier.size(28.dp)) {
                                Icon(
                                    imageVector = Icons.Outlined.EventBusy,
                                    contentDescription = "取消日程",
                                    tint = colors.inkTertiary,
                                    modifier = Modifier.size(15.dp),
                                )
                            }
                        }
                    }
                    Spacer(Modifier.height(5.dp))
                    Text(
                        text = sch.title,
                        style = MaterialTheme.typography.titleMedium,
                        color = colors.ink,
                    )
                    if (!showTimelineRail) {
                        Spacer(Modifier.height(3.dp))
                        Text(
                            text = if (sch.allDay) {
                                "全天"
                            } else {
                                "${DateTimeUtils.formatHm(occurrence.startsAt)} – ${DateTimeUtils.formatHm(occurrence.endsAt)}"
                            },
                            style = MaterialTheme.typography.labelMedium,
                            color = toneColor,
                        )
                    }
                    if (!sch.location.isNullOrBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.LocationOn,
                                contentDescription = null,
                                tint = colors.inkTertiary,
                                modifier = Modifier.size(13.dp),
                            )
                            Text(
                                text = sch.location.orEmpty(),
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.inkSecondary,
                            )
                        }
                    }
                    if (!sch.note.isNullOrBlank()) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = sch.note.orEmpty(),
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.inkTertiary,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun DayRhythmEnergyStripCard(
    selectedDate: LocalDate,
    isToday: Boolean,
    occurrences: List<ScheduleOccurrence>,
    scheduledMinutes: Int,
    nowMs: Long,
) {
    val colors = ShinianTheme.colors
    val zone = DateTimeUtils.systemZoneId()
    val windowStartMin = 6 * 60 // 06:00
    val windowTotalMin = 18 * 60f // 06:00 - 24:00 共 1080 分钟
    val scheduledHours = scheduledMinutes / 60f
    val freeHours = ((14 * 60 - scheduledMinutes).coerceAtLeast(0)) / 60f

    ShinianCard(contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(Icons.Outlined.Schedule, contentDescription = null, tint = colors.inkSecondary, modifier = Modifier.size(15.dp))
                Text("时间节奏", style = MaterialTheme.typography.titleSmall, color = colors.ink)
            }
            Text(
                text = "已排 %.1fh · 留白 %.1fh".format(scheduledHours, freeHours),
                style = MaterialTheme.typography.labelMedium,
                color = colors.inkTertiary,
            )
        }
        Spacer(Modifier.height(10.dp))
        Canvas(
            modifier = Modifier
                .fillMaxWidth()
                .height(12.dp)
                .clip(RoundedCornerShape(999.dp)),
        ) {
            val w = size.width
            val h = size.height
            drawRoundRect(
                color = colors.surfaceSecondary,
                cornerRadius = CornerRadius(h / 2f, h / 2f),
                size = Size(w, h),
            )
            occurrences.filter { !it.schedule.allDay }.forEach { occ ->
                val sTime = java.time.Instant.ofEpochMilli(occ.startsAt).atZone(zone).toLocalTime()
                val eTime = java.time.Instant.ofEpochMilli(occ.endsAt).atZone(zone).toLocalTime()
                val sMin = (sTime.hour * 60 + sTime.minute - windowStartMin).coerceIn(0, 18 * 60)
                val eMin = (eTime.hour * 60 + eTime.minute - windowStartMin).coerceIn(0, 18 * 60)
                if (eMin > sMin) {
                    val left = (sMin / windowTotalMin) * w
                    val blockW = (((eMin - sMin) / windowTotalMin) * w).coerceAtLeast(8f)
                    val tone = categoryToneColor(ScheduleCategory.fromKey(occ.schedule.category), colors)
                    drawRoundRect(
                        color = tone,
                        topLeft = Offset(left, 0f),
                        size = Size(blockW, h),
                        cornerRadius = CornerRadius(h / 2f, h / 2f),
                    )
                }
            }
            if (isToday) {
                val nowTime = java.time.Instant.ofEpochMilli(nowMs).atZone(zone).toLocalTime()
                val nowMin = nowTime.hour * 60 + nowTime.minute - windowStartMin
                if (nowMin in 0..(18 * 60)) {
                    val nx = (nowMin / windowTotalMin) * w
                    drawLine(
                        color = colors.ink,
                        start = Offset(nx, 0f),
                        end = Offset(nx, h),
                        strokeWidth = 3f,
                    )
                }
            }
        }
        Spacer(Modifier.height(6.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            listOf("06:00", "12:00", "18:00", "24:00").forEach { tick ->
                Text(tick, style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp), color = colors.inkTertiary)
            }
        }
    }
}

@Composable
private fun UnscheduledActionsPoolCard(
    actions: List<AttemptEntity>,
    suggestedSlot: Pair<String, String>,
    focusDurationMinutes: Int,
    onSmartSchedule: (AttemptEntity) -> Unit,
) {
    val colors = ShinianTheme.colors
    ShinianCard(contentPadding = PaddingValues(16.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(Icons.Outlined.Bolt, contentDescription = null, tint = colors.accent, modifier = Modifier.size(15.dp))
                Text("未排期行动池", style = MaterialTheme.typography.titleSmall, color = colors.ink)
            }
            Text(
                text = "${focusDurationMinutes}m 空档 ${suggestedSlot.first}-${suggestedSlot.second}",
                style = MaterialTheme.typography.labelSmall,
                color = colors.accent,
            )
        }
        Spacer(Modifier.height(10.dp))
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            actions.forEach { act ->
                val cleanTitle = DateTimeUtils.parseTodoMeta(act.step).cleanTitle
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.surfaceSecondary)
                        .clickable { onSmartSchedule(act) }
                        .padding(horizontal = 12.dp, vertical = 9.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = cleanTitle,
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.width(140.dp),
                    )
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(colors.accentSoft)
                            .padding(horizontal = 8.dp, vertical = 3.dp),
                    ) {
                        Text(
                            text = "排入 ${suggestedSlot.first}",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.accent,
                        )
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ScheduleEditorSheet(
    initialDate: LocalDate,
    editing: ScheduleEntity?,
    preset: ScheduleEditorPreset?,
    onDismiss: () -> Unit,
    onSubmit: (
        title: String,
        category: ScheduleCategory,
        date: LocalDate,
        startHm: String,
        endHm: String,
        allDay: Boolean,
        location: String,
        note: String,
        recurrence: RecurrenceType,
    ) -> Unit,
) {
    val colors = ShinianTheme.colors
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val isEditing = editing != null

    var title by remember(editing, preset) { mutableStateOf(editing?.title ?: preset?.title.orEmpty()) }
    var category by remember(editing, preset) {
        mutableStateOf(
            editing?.let { ScheduleCategory.fromKey(it.category) } ?: preset?.category ?: ScheduleCategory.STUDY
        )
    }
    var dateText by remember(editing, initialDate) {
        mutableStateOf(
            DateTimeUtils.toDateKey(
                editing?.let { DateTimeUtils.epochToLocalDate(it.startsAt) } ?: initialDate
            )
        )
    }
    var startHm by remember(editing, preset) {
        mutableStateOf(editing?.let { DateTimeUtils.formatHm(it.startsAt) } ?: preset?.startHm ?: "09:00")
    }
    var endHm by remember(editing, preset) {
        mutableStateOf(editing?.let { DateTimeUtils.formatHm(it.endsAt) } ?: preset?.endHm ?: "10:00")
    }
    var allDay by remember(editing) { mutableStateOf(editing?.allDay ?: false) }
    var location by remember(editing) { mutableStateOf(editing?.location.orEmpty()) }
    var note by remember(editing, preset) { mutableStateOf(editing?.note ?: preset?.note.orEmpty()) }
    var recurrence by remember(editing) {
        mutableStateOf(
            when {
                editing?.recurrenceJson?.contains("daily") == true -> RecurrenceType.DAILY
                editing?.recurrenceJson?.contains("weekly") == true -> RecurrenceType.WEEKLY
                else -> RecurrenceType.NONE
            }
        )
    }
    var localError by remember { mutableStateOf<String?>(null) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.surface,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = if (isEditing) "调整日程时间" else "新建日程",
                    style = MaterialTheme.typography.titleLarge,
                    color = colors.ink,
                )
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Outlined.Close, contentDescription = "关闭", tint = colors.inkSecondary)
                }
            }

            if (!isEditing) {
                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it; localError = null },
                    label = { Text("日程标题") },
                    placeholder = { Text("例如：数据结构复习 / 高等数学课") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                )

                Text("分类", style = MaterialTheme.typography.labelMedium, color = colors.inkSecondary)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    listOf(
                        ScheduleCategory.COURSE,
                        ScheduleCategory.EXAM,
                        ScheduleCategory.STUDY,
                        ScheduleCategory.PERSONAL,
                        ScheduleCategory.MEETING,
                        ScheduleCategory.REST,
                    ).forEach { cat ->
                        CategoryFilterChip(
                            label = cat.label,
                            dotColor = categoryToneColor(cat, colors),
                            selected = category == cat,
                            onClick = { category = cat },
                        )
                    }
                }
            } else {
                Text(
                    text = editing?.title.orEmpty(),
                    style = MaterialTheme.typography.titleMedium,
                    color = colors.ink,
                )
            }

            // 快捷日期选择
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                val baseToday = DateTimeUtils.todayDate()
                listOf("今天" to baseToday, "明天" to baseToday.plusDays(1), "后天" to baseToday.plusDays(2))
                    .forEach { (label, d) ->
                        val key = DateTimeUtils.toDateKey(d)
                        CategoryFilterChip(
                            label = label,
                            dotColor = null,
                            selected = dateText == key,
                            onClick = { dateText = key },
                        )
                    }
            }

            OutlinedTextField(
                value = dateText,
                onValueChange = { dateText = it; localError = null },
                label = { Text("日期 (YYYY-MM-DD)") },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
            )

            if (!isEditing) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("全天日程", style = MaterialTheme.typography.bodyMedium, color = colors.ink)
                    Switch(checked = allDay, onCheckedChange = { allDay = it })
                }
            }

            if (!allDay) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedTextField(
                        value = startHm,
                        onValueChange = { startHm = it; localError = null },
                        label = { Text("开始 (HH:mm)") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                        shape = RoundedCornerShape(14.dp),
                    )
                    OutlinedTextField(
                        value = endHm,
                        onValueChange = { endHm = it; localError = null },
                        label = { Text("结束 (HH:mm)") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                        shape = RoundedCornerShape(14.dp),
                    )
                }
            }

            if (!isEditing) {
                Text("重复规则", style = MaterialTheme.typography.labelMedium, color = colors.inkSecondary)
                ShinianSegmentedControl(
                    options = RecurrenceType.entries.map { it to it.label },
                    selected = recurrence,
                    onSelect = { recurrence = it },
                    modifier = Modifier.fillMaxWidth(),
                )

                OutlinedTextField(
                    value = location,
                    onValueChange = { location = it },
                    label = { Text("地点（选填）") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                )
            }

            OutlinedTextField(
                value = note,
                onValueChange = { note = it },
                label = { Text("备注（选填）") },
                maxLines = 3,
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
            )

            if (localError != null) {
                Text(
                    text = localError.orEmpty(),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.danger,
                )
            }

            Button(
                onClick = {
                    val parsedDate = DateTimeUtils.parseDateKey(dateText)
                    if (parsedDate == null) {
                        localError = "请输入有效的 YYYY-MM-DD 日期"
                        return@Button
                    }
                    if (!isEditing && title.isBlank()) {
                        localError = "请填写日程标题"
                        return@Button
                    }
                    onSubmit(title, category, parsedDate, startHm, endHm, allDay, location, note, recurrence)
                },
                modifier = Modifier
                    .fillMaxWidth()
                    .height(50.dp),
                shape = RoundedCornerShape(16.dp),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
            ) {
                Text(
                    text = if (isEditing) "保存时间调整" else "保存日程",
                    color = colors.onAccent,
                    style = MaterialTheme.typography.titleSmall,
                )
            }
        }
    }
}
