package com.shinian.app.ui.explore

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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.Event
import androidx.compose.material.icons.outlined.Restore
import androidx.compose.material.icons.outlined.Save
import androidx.compose.material.icons.outlined.TaskAlt
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.repository.ScheduleConflictException
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianMarkdownText
import com.shinian.app.ui.components.ShinianPill
import com.shinian.app.ui.components.ShinianSectionHeader
import com.shinian.app.ui.components.cleanMarkdownFirstLine
import com.shinian.app.ui.theme.ShinianTheme

@Composable
fun CaptureDetailScreen(
    captureId: String,
    viewModel: ExploreViewModel,
    onBack: () -> Unit,
) {
    val capture by viewModel.observeCapture(captureId).collectAsStateWithLifecycle(initialValue = null)
    val attempts by viewModel.observeAttemptsOfCapture(captureId).collectAsStateWithLifecycle(initialValue = emptyList())
    val colors = ShinianTheme.colors

    var draftText by remember(captureId) { mutableStateOf("") }
    var initialized by remember(captureId) { mutableStateOf(false) }
    var isEditing by remember(captureId) { mutableStateOf(false) }
    var statusTip by remember { mutableStateOf<String?>(null) }
    var showDeleteConfirm by remember { mutableStateOf(false) }
    var showConvertActionDialog by remember { mutableStateOf(false) }
    var showScheduleDialog by remember { mutableStateOf(false) }

    // 日程冲突状态
    var pendingConflict by remember { mutableStateOf<Pair<ScheduleConflictException, String>?>(null) }
    var scheduleStepDraft by remember { mutableStateOf("") }
    var scheduleDateDraft by remember { mutableStateOf(DateTimeUtils.toDateKey(DateTimeUtils.todayDate())) }
    var scheduleStartDraft by remember { mutableStateOf("15:00") }
    var scheduleEndDraft by remember { mutableStateOf("16:00") }

    LaunchedEffect(capture?.rawText) {
        val current = capture
        if (current != null && !initialized) {
            draftText = current.rawText
            scheduleStepDraft = cleanMarkdownFirstLine(current.rawText, maxChars = 60)
            initialized = true
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background)
            .windowInsetsPadding(WindowInsets.statusBars),
    ) {
        // 顶部圆形导航栏（iOS 26 质感）
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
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
                Text("念头详情", style = MaterialTheme.typography.titleLarge, color = colors.ink)
            }
            if (capture != null) {
                val isArchived = capture!!.archivedAt != null
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Box(
                        modifier = Modifier
                            .size(38.dp)
                            .clip(CircleShape)
                            .background(if (isEditing) colors.accentSoft else colors.surface)
                            .clickable { isEditing = !isEditing },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = if (isEditing) Icons.Outlined.Visibility else Icons.Outlined.Edit,
                            contentDescription = if (isEditing) "切换阅读视图" else "编辑正文",
                            tint = if (isEditing) colors.accent else colors.ink,
                            modifier = Modifier.size(19.dp),
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(38.dp)
                            .clip(CircleShape)
                            .background(colors.surface)
                            .clickable {
                                viewModel.toggleArchiveCapture(captureId, !isArchived) {
                                    statusTip = if (isArchived) "已恢复念头" else "已归档"
                                }
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = if (isArchived) Icons.Outlined.Restore else Icons.Outlined.Archive,
                            contentDescription = if (isArchived) "恢复" else "归档",
                            tint = colors.inkSecondary,
                            modifier = Modifier.size(19.dp),
                        )
                    }
                    Box(
                        modifier = Modifier
                            .size(38.dp)
                            .clip(CircleShape)
                            .background(colors.surface)
                            .clickable { showDeleteConfirm = true },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            Icons.Outlined.DeleteOutline,
                            contentDescription = "删除",
                            tint = colors.danger,
                            modifier = Modifier.size(19.dp),
                        )
                    }
                }
            }
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 56.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (capture == null) {
                item {
                    ShinianCard {
                        Text("未找到该念头记录，可能已被删除。", color = colors.inkSecondary)
                    }
                }
            } else {
                val item = capture!!

                if (!statusTip.isNullOrBlank()) {
                    item {
                        ShinianCard(
                            containerColor = colors.accentSoft,
                            borderColor = colors.accent.copy(alpha = 0.25f),
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                            onClick = { statusTip = null },
                        ) {
                            Text(statusTip.orEmpty(), style = MaterialTheme.typography.bodySmall, color = colors.accent)
                        }
                    }
                }

                // 正文阅读 / 编辑双态卡（默认纯净阅读排版，不暴露原始 Markdown 语法符号）
                item {
                    ShinianCard(contentPadding = PaddingValues(18.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = "记录于 ${DateTimeUtils.formatCnDateTime(item.createdAt)} · v${item.revision}",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkTertiary,
                            )
                            Row(
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                if (item.archivedAt != null) {
                                    ShinianPill(text = "已归档", textColor = colors.warning, backgroundColor = colors.warningSoft)
                                }
                                Box(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(if (isEditing) colors.accentSoft else colors.surfaceSecondary)
                                        .clickable { isEditing = !isEditing }
                                        .padding(horizontal = 10.dp, vertical = 4.dp),
                                ) {
                                    Text(
                                        text = if (isEditing) "完成阅读" else "编辑原文",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = if (isEditing) colors.accent else colors.inkSecondary,
                                    )
                                }
                            }
                        }
                        Spacer(Modifier.height(14.dp))
                        if (!isEditing) {
                            ShinianMarkdownText(
                                markdown = draftText.ifBlank { item.rawText },
                                modifier = Modifier.fillMaxWidth(),
                            )
                        } else {
                            OutlinedTextField(
                                value = draftText,
                                onValueChange = { draftText = it },
                                modifier = Modifier.fillMaxWidth(),
                                minLines = 5,
                                shape = RoundedCornerShape(14.dp),
                            )
                            Spacer(Modifier.height(12.dp))
                            Button(
                                onClick = {
                                    viewModel.saveCaptureEdit(captureId, draftText) { err ->
                                        statusTip = err ?: "已保存修改"
                                        if (err == null) isEditing = false
                                    }
                                },
                                enabled = draftText.trim() != item.rawText.trim() && draftText.isNotBlank(),
                                modifier = Modifier.fillMaxWidth(),
                                shape = RoundedCornerShape(12.dp),
                                colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                            ) {
                                Icon(Icons.Outlined.Save, contentDescription = null, modifier = Modifier.size(16.dp), tint = colors.onAccent)
                                Spacer(Modifier.width(6.dp))
                                Text("保存正文并返回阅读", color = colors.onAccent)
                            }
                        }
                    }
                }

                // 念头转化快捷操作：转化为行动 / 直接排进日程
                item {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        ShinianCard(
                            modifier = Modifier.weight(1f),
                            onClick = { showConvertActionDialog = true },
                            contentPadding = PaddingValues(14.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(Icons.Outlined.TaskAlt, contentDescription = null, tint = colors.accent, modifier = Modifier.size(18.dp))
                                Column {
                                    Text("转为行动", style = MaterialTheme.typography.labelLarge, color = colors.ink)
                                    Text("拆出下一步尝试", style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
                                }
                            }
                        }
                        ShinianCard(
                            modifier = Modifier.weight(1f),
                            onClick = { showScheduleDialog = true },
                            contentPadding = PaddingValues(14.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(Icons.Outlined.Event, contentDescription = null, tint = colors.accent, modifier = Modifier.size(18.dp))
                                Column {
                                    Text("排进日程", style = MaterialTheme.typography.labelLarge, color = colors.ink)
                                    Text("行动 + 专注时段", style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
                                }
                            }
                        }
                    }
                }

                // 关联实践列表
                item {
                    ShinianSectionHeader(
                        title = "由该念头衍生的实践",
                        subtitle = "${attempts.size} 项",
                    )
                }

                if (attempts.isEmpty()) {
                    item {
                        ShinianCard(contentPadding = PaddingValues(16.dp)) {
                            Text(
                                text = "暂未衍生实践行动。可点击上方「转为行动」或「排进日程」迈出第一步。",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.inkSecondary,
                            )
                        }
                    }
                } else {
                    items(attempts, key = { it.id }) { att ->
                        ShinianCard(contentPadding = PaddingValues(14.dp)) {
                            Text(att.step, style = MaterialTheme.typography.titleSmall, color = colors.ink)
                            if (!att.resultText.isNullOrBlank()) {
                                Spacer(Modifier.height(4.dp))
                                Text(att.resultText.orEmpty(), style = MaterialTheme.typography.bodySmall, color = colors.inkSecondary)
                            }
                            Spacer(Modifier.height(6.dp))
                            Text(
                                text = "状态：${att.state} · ${DateTimeUtils.formatRelativeTime(att.updatedAt)}",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkTertiary,
                            )
                        }
                    }
                }
            }
        }
    }

    // 永久删除确认弹窗
    if (showDeleteConfirm) {
        AlertDialog(
            onDismissRequest = { showDeleteConfirm = false },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("确认永久删除念头？", color = colors.ink) },
            text = {
                Text(
                    text = "该念头及其关联的 ${attempts.size} 条实践行动和日程将被一并清除，且无法恢复。若只是暂时收起，建议使用归档。",
                    color = colors.inkSecondary,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        showDeleteConfirm = false
                        viewModel.deleteCapture(captureId, onBack)
                    },
                ) {
                    Text("确认删除", color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { showDeleteConfirm = false }) {
                    Text("取消", color = colors.inkSecondary)
                }
            },
        )
    }

    // 转化为行动弹窗
    if (showConvertActionDialog) {
        var stepText by remember { mutableStateOf(cleanMarkdownFirstLine(draftText, maxChars = 80)) }
        AlertDialog(
            onDismissRequest = { showConvertActionDialog = false },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("将念头转化为行动", color = colors.ink) },
            text = {
                OutlinedTextField(
                    value = stepText,
                    onValueChange = { stepText = it },
                    label = { Text("具体可执行的一小步") },
                    minLines = 2,
                    shape = RoundedCornerShape(12.dp),
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        showConvertActionDialog = false
                        viewModel.convertCaptureToAttempt(captureId, stepText) { msg -> statusTip = msg }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) {
                    Text("创建行动", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { showConvertActionDialog = false }) {
                    Text("取消", color = colors.inkSecondary)
                }
            },
        )
    }

    // 念头直接排进日程弹窗
    if (showScheduleDialog) {
        AlertDialog(
            onDismissRequest = { showScheduleDialog = false },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("转为行动并排进日程", color = colors.ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = scheduleStepDraft,
                        onValueChange = { scheduleStepDraft = it },
                        label = { Text("行动步骤") },
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                    )
                    OutlinedTextField(
                        value = scheduleDateDraft,
                        onValueChange = { scheduleDateDraft = it },
                        label = { Text("日期 (YYYY-MM-DD)") },
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedTextField(
                            value = scheduleStartDraft,
                            onValueChange = { scheduleStartDraft = it },
                            label = { Text("开始") },
                            singleLine = true,
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(12.dp),
                        )
                        OutlinedTextField(
                            value = scheduleEndDraft,
                            onValueChange = { scheduleEndDraft = it },
                            label = { Text("结束") },
                            singleLine = true,
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(12.dp),
                        )
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        val date = DateTimeUtils.parseDateKey(scheduleDateDraft)
                        if (date == null) {
                            statusTip = "日期格式应为 YYYY-MM-DD"
                            return@Button
                        }
                        val opId = viewModel.newOperationId()
                        viewModel.convertCaptureToSchedule(
                            captureId = captureId,
                            step = scheduleStepDraft,
                            date = date,
                            startHm = scheduleStartDraft,
                            endHm = scheduleEndDraft,
                            confirmOverlap = false,
                            conflictToken = null,
                            expectedConflictIds = emptyList(),
                            operationId = opId,
                            onSuccess = {
                                showScheduleDialog = false
                                statusTip = "已成功转为行动并排入日程"
                            },
                            onConflict = { err, usedOpId ->
                                pendingConflict = err to usedOpId
                            },
                            onError = { msg -> statusTip = msg },
                        )
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) {
                    Text("确认排期", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { showScheduleDialog = false }) {
                    Text("取消", color = colors.inkSecondary)
                }
            },
        )
    }

    pendingConflict?.let { (conflict, opId) ->
        AlertDialog(
            onDismissRequest = { pendingConflict = null },
            containerColor = colors.surface,
            title = { Text("日程时间重叠确认", color = colors.ink) },
            text = { Text(conflict.message, color = colors.inkSecondary) },
            confirmButton = {
                TextButton(
                    onClick = {
                        val date = DateTimeUtils.parseDateKey(scheduleDateDraft) ?: DateTimeUtils.todayDate()
                        viewModel.convertCaptureToSchedule(
                            captureId = captureId,
                            step = scheduleStepDraft,
                            date = date,
                            startHm = scheduleStartDraft,
                            endHm = scheduleEndDraft,
                            confirmOverlap = true,
                            conflictToken = conflict.conflictToken,
                            expectedConflictIds = conflict.expectedConflictIds,
                            operationId = opId,
                            onSuccess = {
                                pendingConflict = null
                                showScheduleDialog = false
                                statusTip = "已确认重叠并排入日程"
                            },
                            onConflict = { next, sameOp -> pendingConflict = next to sameOp },
                            onError = { msg ->
                                pendingConflict = null
                                statusTip = msg
                            },
                        )
                    },
                ) {
                    Text("仍要安排", color = colors.accent)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingConflict = null }) {
                    Text("取消", color = colors.inkSecondary)
                }
            },
        )
    }
}
