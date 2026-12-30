package com.shinian.app.ui.schedule

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ShowChart
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.PathMeasure
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.ui.components.ShinianCollapsibleWidget
import com.shinian.app.ui.components.ShinianPill
import com.shinian.app.ui.theme.ShinianTheme
import java.time.LocalDate
import kotlin.math.roundToInt

/**
 * 拾念 · 自主日程动态使用曲线卡片（对齐桌面端温和无压迫感理念）
 * - 平滑三次贝塞尔曲线 + 强调色渐变压影 + 流动描线动画
 * - 直观呈现「近期用了多少次」与「自主留白天数」，不做强制打卡评判
 * - 支持手指点按或左右滑过曲线查看任意一天的精确次数并一键定位该日日程
 */
@Composable
fun ScheduleUsageCurveCard(
    curve: ScheduleUsageCurveData,
    selectedDate: LocalDate,
    expanded: Boolean,
    onToggleExpanded: () -> Unit,
    onSelectRange: (ScheduleCurveRange) -> Unit,
    onSelectDate: (LocalDate) -> Unit,
) {
    val colors = ShinianTheme.colors
    val haptic = LocalHapticFeedback.current
    val points = curve.points

    // 切换时间跨度或次数变化时触发流动描线动画
    val drawProgress = remember { Animatable(0f) }
    LaunchedEffect(curve.range, curve.totalCount, expanded) {
        if (expanded) {
            drawProgress.snapTo(0f)
            drawProgress.animateTo(
                targetValue = 1f,
                animationSpec = tween(durationMillis = 680, easing = FastOutSlowInEasing),
            )
        }
    }

    val defaultFocusIndex = remember(points, selectedDate) {
        val idx = points.indexOfFirst { it.date == selectedDate }
        if (idx >= 0) idx else (points.lastIndex).coerceAtLeast(0)
    }
    var focusedIndex by remember(points, selectedDate) { mutableIntStateOf(defaultFocusIndex) }
    val safeFocusIdx = focusedIndex.coerceIn(0, (points.size - 1).coerceAtLeast(0))
    val focusedPoint = points.getOrNull(safeFocusIdx)

    ShinianCollapsibleWidget(
        icon = Icons.AutoMirrored.Outlined.ShowChart,
        title = "日程动态曲线",
        summary = "近 ${curve.range.days} 天自主使用 ${curve.totalCount} 次 · 活跃 ${curve.activeDays} 天",
        trailingBadge = "${curve.totalCount} 次",
        expanded = expanded,
        onToggle = onToggleExpanded,
    ) {
        // 顶部：大字统计 + 7天/14天/30天切换小胶囊
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column {
                Row(
                    verticalAlignment = Alignment.Bottom,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        text = "${curve.totalCount}",
                        style = MaterialTheme.typography.headlineMedium,
                        fontWeight = FontWeight.Bold,
                        color = colors.ink,
                    )
                    Text(
                        text = "次自主安排",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.inkSecondary,
                        modifier = Modifier.padding(bottom = 4.dp),
                    )
                }
                Text(
                    text = if (curve.totalCount > 0) {
                        "分布在 ${curve.activeDays} 天 · 峰值单日 ${curve.peakCount} 次 · 其余自由留白"
                    } else {
                        "随心安排，无需每日打卡，记下第一条日程曲线即开始生长"
                    },
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.inkTertiary,
                )
            }
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(colors.surfaceSecondary)
                    .padding(3.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                ScheduleCurveRange.entries.forEach { range ->
                    val isSelected = range == curve.range
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(if (isSelected) colors.accent else Color.Transparent)
                            .clickable {
                                if (!isSelected) {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onSelectRange(range)
                                }
                            }
                            .padding(horizontal = 9.dp, vertical = 4.dp),
                    ) {
                        Text(
                            text = range.label,
                            style = MaterialTheme.typography.labelSmall,
                            fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                            color = if (isSelected) colors.onAccent else colors.inkSecondary,
                        )
                    }
                }
            }
        }

        Spacer(Modifier.height(10.dp))

        // 选中日期动态提示条（手指滑动或点击曲线实时更新）
        if (focusedPoint != null) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.surfaceSecondary.copy(alpha = 0.7f))
                    .clickable { onSelectDate(focusedPoint.date) }
                    .padding(horizontal = 12.dp, vertical = 7.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(if (focusedPoint.count > 0) colors.accent else colors.inkTertiary),
                    )
                    Text(
                        text = "${DateTimeUtils.formatCnDate(focusedPoint.date)} · ${DateTimeUtils.weekdayCn(focusedPoint.date)}",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.ink,
                    )
                }
                ShinianPill(
                    text = if (focusedPoint.count > 0) {
                        val hrs = focusedPoint.minutes / 60f
                        if (focusedPoint.minutes > 0) "${focusedPoint.count} 次 · ${"%.1f".format(hrs)}h" else "${focusedPoint.count} 次"
                    } else {
                        "自由留白"
                    },
                    textColor = if (focusedPoint.count > 0) colors.accent else colors.inkTertiary,
                    backgroundColor = if (focusedPoint.count > 0) colors.accentSoft else colors.surface,
                )
            }
        }

        Spacer(Modifier.height(10.dp))

        // 动态平滑贝塞尔曲线画布（支持点按与横向滑选任意日期）
        if (points.isNotEmpty()) {
            val accent = colors.accent
            val gridColor = colors.border
            val surfaceColor = colors.surface

            Canvas(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(132.dp)
                    .pointerInput(points) {
                        detectTapGestures { offset ->
                            val w = size.width.toFloat().coerceAtLeast(1f)
                            val padH = 14.dp.toPx()
                            val usableW = (w - padH * 2).coerceAtLeast(1f)
                            val ratio = ((offset.x - padH) / usableW).coerceIn(0f, 1f)
                            val idx = (ratio * (points.size - 1)).roundToInt().coerceIn(0, points.size - 1)
                            focusedIndex = idx
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onSelectDate(points[idx].date)
                        }
                    }
                    .pointerInput(points) {
                        detectHorizontalDragGestures { change, _ ->
                            change.consume()
                            val w = size.width.toFloat().coerceAtLeast(1f)
                            val padH = 14.dp.toPx()
                            val usableW = (w - padH * 2).coerceAtLeast(1f)
                            val ratio = ((change.position.x - padH) / usableW).coerceIn(0f, 1f)
                            val idx = (ratio * (points.size - 1)).roundToInt().coerceIn(0, points.size - 1)
                            if (idx != focusedIndex) {
                                focusedIndex = idx
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            }
                        }
                    },
            ) {
                val padH = 14.dp.toPx()
                val padTop = 16.dp.toPx()
                val padBottom = 14.dp.toPx()
                val chartW = (size.width - padH * 2).coerceAtLeast(1f)
                val chartH = (size.height - padTop - padBottom).coerceAtLeast(1f)
                val baselineY = padTop + chartH
                val maxY = maxOf(curve.peakCount, 2).toFloat()

                // 1. 极克制的 3 条横向参考虚线
                listOf(0f, 0.5f, 1f).forEach { frac ->
                    val y = baselineY - chartH * frac
                    drawLine(
                        color = gridColor,
                        start = Offset(padH, y),
                        end = Offset(size.width - padH, y),
                        strokeWidth = 0.8.dp.toPx(),
                        pathEffect = if (frac > 0f) PathEffect.dashPathEffect(floatArrayOf(6f, 6f), 0f) else null,
                    )
                }

                // 2. 计算所有数据点像素坐标
                val coords = points.mapIndexed { idx, pt ->
                    val x = if (points.size == 1) padH + chartW * 0.5f
                    else padH + chartW * idx / (points.size - 1).toFloat()
                    val y = baselineY - (pt.count / maxY) * chartH
                    Offset(x, y)
                }

                // 3. 构造单调平滑三次贝塞尔曲线（clamp 控制点纵坐标防止 0 值下凹穿底）
                val fullCurvePath = Path().apply {
                    moveTo(coords.first().x, coords.first().y)
                    for (i in 0 until coords.lastIndex) {
                        val p0 = coords[i]
                        val p1 = coords[i + 1]
                        val midX = (p0.x + p1.x) * 0.5f
                        cubicTo(
                            midX, p0.y,
                            midX, p1.y,
                            p1.x, p1.y,
                        )
                    }
                }

                // 4. 按当前动画进度截取流动曲线段
                val progress = drawProgress.value.coerceIn(0f, 1f)
                val measure = PathMeasure()
                measure.setPath(fullCurvePath, false)
                val partialPath = Path()
                val targetLen = measure.length * progress
                if (targetLen > 0f) {
                    measure.getSegment(0f, targetLen, partialPath, true)
                }

                // 5. 曲线下方柔和垂直渐变压影
                if (coords.size >= 2 && progress > 0.02f) {
                    val tipPos = measure.getPosition(targetLen)
                    val areaPath = Path().apply {
                        addPath(partialPath)
                        lineTo(tipPos.x, baselineY)
                        lineTo(coords.first().x, baselineY)
                        close()
                    }
                    drawPath(
                        path = areaPath,
                        brush = Brush.verticalGradient(
                            colors = listOf(
                                accent.copy(alpha = if (colors.isDark) 0.34f else 0.24f),
                                accent.copy(alpha = 0.02f),
                            ),
                            startY = padTop,
                            endY = baselineY,
                        ),
                    )
                }

                // 6. 主发光曲线（先绘柔和外光晕，再绘清晰主曲线）
                drawPath(
                    path = partialPath,
                    color = accent.copy(alpha = 0.24f),
                    style = Stroke(
                        width = 6.dp.toPx(),
                        cap = StrokeCap.Round,
                        join = StrokeJoin.Round,
                    ),
                )
                drawPath(
                    path = partialPath,
                    color = accent,
                    style = Stroke(
                        width = 2.4.dp.toPx(),
                        cap = StrokeCap.Round,
                        join = StrokeJoin.Round,
                    ),
                )

                // 7. 选中日期垂直准星线
                val focusCoord = coords.getOrNull(safeFocusIdx)
                if (focusCoord != null && progress > 0.4f) {
                    drawLine(
                        color = accent.copy(alpha = 0.40f),
                        start = Offset(focusCoord.x, padTop * 0.4f),
                        end = Offset(focusCoord.x, baselineY),
                        strokeWidth = 1.dp.toPx(),
                        pathEffect = PathEffect.dashPathEffect(floatArrayOf(5f, 5f), 0f),
                    )
                }

                // 8. 绘制节点圆点（仅凸显有安排次数的日期和当前选中点，画面干净不杂乱）
                val visibleMaxIdx = ((points.size - 1) * progress).roundToInt()
                coords.forEachIndexed { idx, pos ->
                    if (idx > visibleMaxIdx) return@forEachIndexed
                    val isFocus = idx == safeFocusIdx
                    val hasEvents = points[idx].count > 0
                    if (isFocus) {
                        drawCircle(
                            color = accent.copy(alpha = 0.24f),
                            radius = 10.dp.toPx(),
                            center = pos,
                        )
                        drawCircle(
                            color = accent,
                            radius = 5.dp.toPx(),
                            center = pos,
                        )
                        drawCircle(
                            color = surfaceColor,
                            radius = 2.2.dp.toPx(),
                            center = pos,
                        )
                    } else if (hasEvents) {
                        drawCircle(
                            color = accent,
                            radius = 3.4.dp.toPx(),
                            center = pos,
                        )
                        drawCircle(
                            color = surfaceColor,
                            radius = 1.4.dp.toPx(),
                            center = pos,
                        )
                    }
                }
            }

            // 底部精简日期刻度（首 / 中 / 尾 3~4 个标签，不拥挤）
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                val labelIndices = when {
                    points.size <= 7 -> listOf(0, points.size / 2, points.lastIndex)
                    else -> listOf(0, points.size / 3, (points.size * 2) / 3, points.lastIndex)
                }.distinct().filter { it in points.indices }
                labelIndices.forEach { idx ->
                    val pt = points[idx]
                    Text(
                        text = pt.shortLabel,
                        style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp),
                        color = if (idx == safeFocusIdx) colors.accent else colors.inkTertiary,
                        fontWeight = if (idx == safeFocusIdx) FontWeight.SemiBold else FontWeight.Normal,
                    )
                }
            }
        }
    }
}
