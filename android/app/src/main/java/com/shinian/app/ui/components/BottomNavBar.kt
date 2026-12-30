package com.shinian.app.ui.components

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.Explore
import androidx.compose.material.icons.outlined.PersonOutline
import androidx.compose.material.icons.outlined.WbSunny
import androidx.compose.material.icons.rounded.CalendarMonth
import androidx.compose.material.icons.rounded.Explore
import androidx.compose.material.icons.rounded.Person
import androidx.compose.material.icons.rounded.WbSunny
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shinian.app.ui.theme.ShinianTheme
import kotlin.math.roundToInt

enum class MainTab(
    val route: String,
    val label: String,
    val icon: ImageVector,
    val selectedIcon: ImageVector,
) {
    TODAY("today", "今日", Icons.Outlined.WbSunny, Icons.Rounded.WbSunny),
    SCHEDULE("schedule", "日程", Icons.Outlined.CalendarMonth, Icons.Rounded.CalendarMonth),
    EXPLORE("explore", "探索", Icons.Outlined.Explore, Icons.Rounded.Explore),
    MINE("mine", "我的", Icons.Outlined.PersonOutline, Icons.Rounded.Person),
}

/**
 * Apple iOS 26 真·液态玻璃悬浮底栏：
 * - 左侧 62dp 高悬浮 4-Tab 液态玻璃胶囊（AGSL 实时采集并折射背后滚动内容 + 镜面高光刃）
 * - 内部采用严格同心圆角（外 31dp / 内边距 5dp → 滑块 26dp）的连续液态滑行水滴气泡，支持点按与手指左右拖曳切页
 * - 滑块移动联动全局光照偏移（lightShift），高光随指尖流动
 * - 右侧独立 62dp 圆形强调色液态玻璃「＋」快速记录钮，按压带物理弹簧微缩与高光绽放
 */
@Composable
fun ShinianBottomNavBar(
    currentRoute: String?,
    onSelectTab: (MainTab) -> Unit,
    onQuickCaptureClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ShinianTheme.colors
    val haptic = LocalHapticFeedback.current
    val density = LocalDensity.current
    val tabs = MainTab.entries
    val selectedIndex = tabs.indexOfFirst { it.route == currentRoute }.coerceAtLeast(0)

    var isDragging by remember { mutableStateOf(false) }
    var dragFraction by remember { mutableFloatStateOf(selectedIndex.toFloat()) }

    val animatedIndex by animateFloatAsState(
        targetValue = if (isDragging) dragFraction else selectedIndex.toFloat(),
        animationSpec = spring(
            dampingRatio = if (isDragging) 0.88f else 0.66f,
            stiffness = if (isDragging) 920f else 360f,
        ),
        label = "liquid_tab_slide",
    )
    val pillMorphScaleX by animateFloatAsState(
        targetValue = if (isDragging) 1.07f else 1.0f,
        animationSpec = spring(dampingRatio = 0.62f, stiffness = 420f),
        label = "liquid_pill_stretch_x",
    )
    val pillMorphScaleY by animateFloatAsState(
        targetValue = if (isDragging) 1.05f else 1.0f,
        animationSpec = spring(dampingRatio = 0.62f, stiffness = 420f),
        label = "liquid_pill_stretch_y",
    )

    // 归一化滑块位置 [-1, +1]，驱动液态玻璃斜向镜面高光随选中项自然流转
    val dynamicLightShift = ((animatedIndex / (tabs.size - 1).coerceAtLeast(1)) * 2f - 1f).coerceIn(-1f, 1f)
    val shadowColor = if (colors.isDark) Color(0xCC000000) else Color(0x2A000000)

    val plusInteraction = remember { MutableInteractionSource() }
    val (plusScale, plusPressBoost) = rememberLiquidPressScale(plusInteraction, pressedScale = 0.90f)

    val outerRadiusDp = 31f
    val innerPaddingDp = 5f
    val innerRadiusDp = concentricInnerRadius(outerRadiusDp, innerPaddingDp)

    Box(
        modifier = modifier
            .fillMaxWidth()
            // 极轻盈底部空气过渡，不再盖死背后内容，让列表与莫兰迪色块真实穿过液态玻璃后方折射
            .background(
                Brush.verticalGradient(
                    0.0f to Color.Transparent,
                    0.55f to colors.background.copy(alpha = if (colors.isDark) 0.24f else 0.18f),
                    1.0f to colors.background.copy(alpha = if (colors.isDark) 0.56f else 0.44f),
                )
            )
            .windowInsetsPadding(WindowInsets.navigationBars)
            .padding(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(11.dp),
        ) {
            // 左侧：真·实时折射 4-Tab 液态玻璃胶囊
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(62.dp)
                    .shadow(
                        elevation = if (colors.isDark) 18.dp else 14.dp,
                        shape = RoundedCornerShape(outerRadiusDp.dp),
                        ambientColor = shadowColor,
                        spotColor = shadowColor,
                    )
                    .liquidGlassBackdrop(
                        cornerRadius = outerRadiusDp.dp,
                        lightShift = dynamicLightShift,
                        pressBoost = if (isDragging) 0.85f else 0f,
                    )
                    .padding(innerPaddingDp.dp),
            ) {
                BoxWithConstraints(
                    modifier = Modifier
                        .fillMaxSize()
                        .pointerInput(tabs.size, selectedIndex) {
                            var lastHapticIdx = selectedIndex
                            detectHorizontalDragGestures(
                                onDragStart = { startOffset ->
                                    isDragging = true
                                    val w = size.width.toFloat().coerceAtLeast(1f)
                                    val slotW = w / tabs.size
                                    dragFraction = ((startOffset.x - slotW * 0.5f) / slotW)
                                        .coerceIn(0f, (tabs.size - 1).toFloat())
                                    val idx = mapDragXToIndex(startOffset.x, w, tabs.size)
                                    lastHapticIdx = idx
                                    if (idx != selectedIndex) {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        onSelectTab(tabs[idx])
                                    }
                                },
                                onHorizontalDrag = { change, _ ->
                                    change.consume()
                                    val w = size.width.toFloat().coerceAtLeast(1f)
                                    val slotW = w / tabs.size
                                    dragFraction = ((change.position.x - slotW * 0.5f) / slotW)
                                        .coerceIn(0f, (tabs.size - 1).toFloat())
                                    val idx = mapDragXToIndex(change.position.x, w, tabs.size)
                                    if (idx != lastHapticIdx) {
                                        lastHapticIdx = idx
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        onSelectTab(tabs[idx])
                                    }
                                },
                                onDragEnd = {
                                    isDragging = false
                                    val targetIdx = dragFraction.roundToInt().coerceIn(0, tabs.size - 1)
                                    onSelectTab(tabs[targetIdx])
                                },
                                onDragCancel = {
                                    isDragging = false
                                },
                            )
                        },
                ) {
                    val slotWidthDp = maxWidth / tabs.size
                    val slotWidthPx = with(density) { slotWidthDp.toPx() }

                    // 连续滑行的液态水晶气泡（严格同心圆角 26dp：深色通透暗水晶 + 浅色晶白玻璃，确保文字高对比清晰）
                    val bubbleTint = if (colors.isDark) {
                        Color.White.copy(alpha = 0.16f)
                    } else {
                        Color.White.copy(alpha = 0.86f)
                    }
                    Box(
                        modifier = Modifier
                            .offset { IntOffset((animatedIndex * slotWidthPx).roundToInt(), 0) }
                            .width(slotWidthDp)
                            .fillMaxHeight()
                            .graphicsLayer {
                                scaleX = pillMorphScaleX
                                scaleY = pillMorphScaleY
                            }
                            .then(
                                if (!colors.isDark) {
                                    Modifier.shadow(
                                        elevation = 5.dp,
                                        shape = RoundedCornerShape(innerRadiusDp.dp),
                                        ambientColor = Color(0x1E000000),
                                        spotColor = Color(0x22000000),
                                    )
                                } else {
                                    Modifier
                                }
                            )
                            .liquidGlassSurface(
                                cornerRadius = innerRadiusDp.dp,
                                tintColor = bubbleTint,
                                emphasized = false,
                                lightShift = dynamicLightShift,
                                pressBoost = if (isDragging) 0.9f else 0.15f,
                            ),
                    )

                    // 4 个 Tab 图标与标签（贴合液态滑块上方）
                    Row(
                        modifier = Modifier.fillMaxSize(),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        tabs.forEachIndexed { idx, tab ->
                            val isSelected = idx == selectedIndex
                            FloatingLiquidTabItem(
                                tab = tab,
                                selected = isSelected,
                                onClick = {
                                    if (!isSelected) {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        onSelectTab(tab)
                                    }
                                },
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxHeight(),
                            )
                        }
                    }
                }
            }

            // 右侧：独立 62dp 圆形强调色液态玻璃「＋」按钮
            Box(
                modifier = Modifier
                    .size(62.dp)
                    .liquidPressMotion(plusScale)
                    .shadow(
                        elevation = if (colors.isDark) 18.dp else 14.dp,
                        shape = CircleShape,
                        ambientColor = colors.accent.copy(alpha = 0.50f),
                        spotColor = colors.accent.copy(alpha = 0.55f),
                    )
                    .liquidGlassBackdrop(
                        cornerRadius = outerRadiusDp.dp,
                        tintColor = colors.accent,
                        emphasized = true,
                        lightShift = 0.35f,
                        pressBoost = plusPressBoost,
                    )
                    .clickable(
                        interactionSource = plusInteraction,
                        indication = null,
                    ) {
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        onQuickCaptureClick()
                    },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Outlined.Add,
                    contentDescription = "快速记录",
                    tint = if (colors.isDark && colors.accent.red > 0.82f && colors.accent.green > 0.82f && colors.accent.blue > 0.82f) {
                        colors.onAccent
                    } else {
                        Color.White
                    },
                    modifier = Modifier.size(27.dp),
                )
            }
        }
    }
}

@Composable
private fun FloatingLiquidTabItem(
    tab: MainTab,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ShinianTheme.colors
    val contentTint by animateColorAsState(
        targetValue = if (selected) colors.accent else colors.ink.copy(alpha = if (colors.isDark) 0.68f else 0.62f),
        animationSpec = tween(180),
        label = "liquid_tab_tint",
    )
    val iconScale by animateFloatAsState(
        targetValue = if (selected) 1.07f else 0.98f,
        animationSpec = spring(dampingRatio = 0.64f, stiffness = 460f),
        label = "liquid_tab_scale",
    )

    Column(
        modifier = modifier
            .clip(RoundedCornerShape(26.dp))
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onClick,
            ),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        Icon(
            imageVector = if (selected) tab.selectedIcon else tab.icon,
            contentDescription = tab.label,
            tint = contentTint,
            modifier = Modifier
                .size(21.dp)
                .scale(iconScale),
        )
        Spacer(Modifier.height(2.dp))
        Text(
            text = tab.label,
            fontSize = 10.sp,
            lineHeight = 11.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium,
            color = contentTint,
            maxLines = 1,
        )
    }
}
