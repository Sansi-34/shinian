package com.shinian.app.ui.components

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Pause
import androidx.compose.material.icons.outlined.PlayArrow
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material.icons.outlined.Timer
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.AppContainer
import com.shinian.app.core.focus.FocusPhase
import com.shinian.app.core.focus.FocusTimerEngine
import com.shinian.app.core.focus.FocusTimerState
import com.shinian.app.ui.theme.ShinianTheme
import kotlinx.coroutines.launch

/**
 * 顶部悬浮迷你专注胶囊（仅在计时器运行/暂停/刚完成时出现，不侵占页面主体布局）。
 */
@Composable
fun FloatingFocusBanner(
    state: FocusTimerState,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ShinianTheme.colors
    val accent = when (state.phase) {
        FocusPhase.COMPLETED -> colors.success
        FocusPhase.PAUSED -> colors.warning
        else -> colors.accent
    }
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(999.dp))
            .liquidGlassSurface(
                cornerRadius = 999.dp,
                tintColor = colors.surfaceGlass,
            )
            .clickable(onClick = onClick)
            .padding(horizontal = 13.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Box(
            modifier = Modifier
                .size(7.dp)
                .clip(CircleShape)
                .background(accent),
        )
        Text(
            text = when (state.phase) {
                FocusPhase.COMPLETED -> "专注完成 · 点此轻复盘"
                FocusPhase.PAUSED -> "已暂停 ${state.formattedRemaining}"
                else -> "${state.formattedRemaining} · ${state.title}"
            },
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.SemiBold,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * 原生专注心流计时与结束轻复盘面板：
 * - 自动读取用户在「个性化」里设置的默认专注块时长（25/45/60/90m）；
 * - 结束后支持一键记录实践观察，并在有关联行动时顺手标记为「已完成」。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FocusTimerSheet(
    container: AppContainer,
    initialTitle: String,
    initialDurationMinutes: Int,
    linkedAttemptId: String? = null,
    onDismiss: () -> Unit,
    onCompletedMessage: (String) -> Unit,
) {
    val colors = ShinianTheme.colors
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val timerState by FocusTimerEngine.state.collectAsStateWithLifecycle()

    var titleInput by remember(initialTitle, timerState.phase) {
        mutableStateOf(
            if (timerState.phase == FocusPhase.IDLE) initialTitle.ifBlank { "深度专注" }
            else timerState.title
        )
    }
    var selectedMinutes by remember(initialDurationMinutes) {
        mutableIntStateOf(initialDurationMinutes.coerceIn(15, 180))
    }

    // 结束收尾轻复盘字段
    var reflectionNote by remember { mutableStateOf("") }
    var saveAsCapture by remember { mutableStateOf(true) }
    var markAttemptDone by remember(timerState.linkedAttemptId) {
        mutableStateOf(!timerState.linkedAttemptId.isNullOrBlank())
    }
    var savingReflection by remember { mutableStateOf(false) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.surface,
        shape = RoundedCornerShape(topStart = 30.dp, topEnd = 30.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 28.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    Icon(Icons.Outlined.Timer, contentDescription = null, tint = colors.accent, modifier = Modifier.size(19.dp))
                    Text(
                        text = when (timerState.phase) {
                            FocusPhase.COMPLETED -> "专注收尾复盘"
                            FocusPhase.IDLE -> "开启心流专注"
                            else -> "心流专注中"
                        },
                        style = MaterialTheme.typography.titleLarge,
                        color = colors.ink,
                    )
                }
                if (timerState.isActive) {
                    ShinianPill(
                        text = "通知栏保活中",
                        textColor = colors.accent,
                        backgroundColor = colors.accentSoft,
                    )
                }
            }

            when (timerState.phase) {
                FocusPhase.IDLE -> {
                    OutlinedTextField(
                        value = titleInput,
                        onValueChange = { titleInput = it },
                        label = { Text("这一段专注想推进什么？") },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf(25 to "25m 番茄", 45 to "45m 标准", 60 to "60m 深度", 90 to "90m 心流").forEach { (mins, label) ->
                            val selected = selectedMinutes == mins
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(if (selected) colors.solid else colors.surfaceSecondary)
                                    .clickable { selectedMinutes = mins }
                                    .padding(vertical = 10.dp),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = label,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    color = if (selected) colors.onSolid else colors.inkSecondary,
                                )
                            }
                        }
                    }

                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = FocusTimerState.formatDuration(selectedMinutes * 60),
                        style = MaterialTheme.typography.displayMedium.copy(
                            fontSize = 44.sp,
                            fontWeight = FontWeight.Bold,
                        ),
                        color = colors.ink,
                    )
                    Text(
                        text = "锁屏或切换应用后，通知栏将继续保活计时并温柔提醒结束",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.inkTertiary,
                    )

                    Button(
                        onClick = {
                            FocusTimerEngine.start(
                                context = context,
                                title = titleInput,
                                durationMinutes = selectedMinutes,
                                linkedAttemptId = linkedAttemptId,
                            )
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(50.dp),
                        shape = RoundedCornerShape(16.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                    ) {
                        Icon(Icons.Outlined.PlayArrow, contentDescription = null, tint = colors.onAccent, modifier = Modifier.size(20.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("开始 $selectedMinutes 分钟专注", color = colors.onAccent)
                    }
                }

                FocusPhase.RUNNING, FocusPhase.PAUSED -> {
                    val trackColor = colors.surfaceSecondary
                    val ringColor = if (timerState.phase == FocusPhase.PAUSED) colors.warning else colors.accent
                    Box(
                        modifier = Modifier
                            .padding(vertical = 6.dp)
                            .size(210.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Canvas(modifier = Modifier.size(210.dp)) {
                            val stroke = Stroke(width = 10.dp.toPx(), cap = StrokeCap.Round)
                            drawArc(
                                color = trackColor,
                                startAngle = 0f,
                                sweepAngle = 360f,
                                useCenter = false,
                                style = stroke,
                            )
                            drawArc(
                                color = ringColor,
                                startAngle = -90f,
                                sweepAngle = 360f * timerState.progress.coerceAtLeast(0.01f),
                                useCenter = false,
                                style = stroke,
                            )
                        }
                        Column(horizontalAlignment = Alignment.CenterHorizontally) {
                            Text(
                                text = timerState.formattedRemaining,
                                style = MaterialTheme.typography.displaySmall.copy(
                                    fontSize = 38.sp,
                                    fontWeight = FontWeight.Bold,
                                ),
                                color = colors.ink,
                            )
                            Spacer(Modifier.height(4.dp))
                            Text(
                                text = if (timerState.phase == FocusPhase.PAUSED) "已暂停" else "心流进行中",
                                style = MaterialTheme.typography.labelSmall,
                                color = ringColor,
                            )
                        }
                    }

                    Text(
                        text = timerState.title,
                        style = MaterialTheme.typography.titleMedium,
                        color = colors.ink,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        OutlinedButton(
                            onClick = { FocusTimerEngine.finishEarly(context) },
                            modifier = Modifier
                                .weight(1f)
                                .height(48.dp),
                            shape = RoundedCornerShape(14.dp),
                        ) {
                            Icon(Icons.Outlined.Stop, contentDescription = null, modifier = Modifier.size(17.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("结束并复盘")
                        }
                        Button(
                            onClick = {
                                if (timerState.phase == FocusPhase.PAUSED) {
                                    FocusTimerEngine.resume(context)
                                } else {
                                    FocusTimerEngine.pause(context)
                                }
                            },
                            modifier = Modifier
                                .weight(1.2f)
                                .height(48.dp),
                            shape = RoundedCornerShape(14.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                        ) {
                            Icon(
                                imageVector = if (timerState.phase == FocusPhase.PAUSED) Icons.Outlined.PlayArrow else Icons.Outlined.Pause,
                                contentDescription = null,
                                tint = colors.onAccent,
                                modifier = Modifier.size(18.dp),
                            )
                            Spacer(Modifier.width(5.dp))
                            Text(
                                text = if (timerState.phase == FocusPhase.PAUSED) "继续专注" else "暂停",
                                color = colors.onAccent,
                            )
                        }
                    }

                    TextButton(onClick = onDismiss) {
                        Text("收起到后台继续计时", color = colors.inkSecondary)
                    }
                }

                FocusPhase.COMPLETED -> {
                    val mins = timerState.formattedElapsedMinutes
                    Box(
                        modifier = Modifier
                            .size(54.dp)
                            .clip(CircleShape)
                            .background(colors.successSoft),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(Icons.Outlined.CheckCircle, contentDescription = null, tint = colors.success, modifier = Modifier.size(28.dp))
                    }
                    Text(
                        text = "已完成 $mins 分钟专注",
                        style = MaterialTheme.typography.titleLarge,
                        color = colors.ink,
                    )
                    Text(
                        text = "主题：${timerState.title}",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                    )

                    OutlinedTextField(
                        value = reflectionNote,
                        onValueChange = { reflectionNote = it },
                        label = { Text("记一句本次推进观察（选填）") },
                        placeholder = { Text("完成了什么？下次从哪里继续最顺手？") },
                        minLines = 2,
                        maxLines = 4,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Checkbox(checked = saveAsCapture, onCheckedChange = { saveAsCapture = it })
                        Text("将本次专注与观察沉淀为一条念头", style = MaterialTheme.typography.bodySmall, color = colors.ink)
                    }

                    if (!timerState.linkedAttemptId.isNullOrBlank()) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Checkbox(checked = markAttemptDone, onCheckedChange = { markAttemptDone = it })
                            Text("同时将关联行动标记为「已完成」", style = MaterialTheme.typography.bodySmall, color = colors.ink)
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        OutlinedButton(
                            onClick = {
                                FocusTimerEngine.reset(context, initialDurationMinutes)
                                onDismiss()
                            },
                            enabled = !savingReflection,
                            modifier = Modifier
                                .weight(1f)
                                .height(48.dp),
                            shape = RoundedCornerShape(14.dp),
                        ) {
                            Text("直接关闭")
                        }
                        Button(
                            onClick = {
                                if (savingReflection) return@Button
                                savingReflection = true
                                scope.launch {
                                    if (saveAsCapture) {
                                        val noteBody = buildString {
                                            append("【专注记录 · ${mins}m】${timerState.title}")
                                            if (reflectionNote.isNotBlank()) {
                                                appendLine()
                                                append(reflectionNote.trim())
                                            }
                                        }
                                        container.captureRepository.createCapture(noteBody)
                                    }
                                    val attemptId = timerState.linkedAttemptId
                                    if (markAttemptDone && !attemptId.isNullOrBlank()) {
                                        container.captureRepository.updateAttempt(
                                            id = attemptId,
                                            state = "done",
                                            resultText = reflectionNote.trim().ifBlank { "专注完成 ${mins} 分钟" },
                                            outcome = "success",
                                        )
                                    }
                                    FocusTimerEngine.reset(context, initialDurationMinutes)
                                    savingReflection = false
                                    onDismiss()
                                    onCompletedMessage("已记录本次 $mins 分钟专注成果")
                                }
                            },
                            enabled = !savingReflection,
                            modifier = Modifier
                                .weight(1.4f)
                                .height(48.dp),
                            shape = RoundedCornerShape(14.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                        ) {
                            Text(if (savingReflection) "保存中…" else "保存专注记录", color = colors.onAccent)
                        }
                    }
                }
            }
        }
    }
}
