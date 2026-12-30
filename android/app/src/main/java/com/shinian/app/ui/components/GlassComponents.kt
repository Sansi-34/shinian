package com.shinian.app.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChevronRight
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import com.shinian.app.ui.theme.ShinianTheme
import kotlin.math.roundToInt

/**
 * 拾念 Ink 大圆角无框卡片：24dp 连续圆角、18dp 呼吸内边距、零硬描边，纯靠背景与卡片明度拉开空间层次。
 */
@Composable
fun ShinianCard(
    modifier: Modifier = Modifier,
    shape: Shape = RoundedCornerShape(24.dp),
    containerColor: Color = ShinianTheme.colors.surface,
    borderColor: Color? = null,
    contentPadding: PaddingValues = PaddingValues(18.dp),
    onClick: (() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = ShinianTheme.colors
    val shadowElevation = if (colors.isDark) 0.dp else 1.dp
    val borderStroke = borderColor?.let { BorderStroke(0.5.dp, it) }
    val surfaceModifier = modifier
        .then(
            if (shadowElevation > 0.dp && borderStroke == null) {
                Modifier.shadow(
                    elevation = shadowElevation,
                    shape = shape,
                    ambientColor = Color(0x0D000000),
                    spotColor = Color(0x0D000000),
                )
            } else {
                Modifier
            }
        )

    if (onClick != null) {
        Surface(
            onClick = onClick,
            modifier = surfaceModifier,
            shape = shape,
            color = containerColor,
            border = borderStroke,
        ) {
            Column(modifier = Modifier.padding(contentPadding), content = content)
        }
    } else {
        Surface(
            modifier = surfaceModifier,
            shape = shape,
            color = containerColor,
            border = borderStroke,
        ) {
            Column(modifier = Modifier.padding(contentPadding), content = content)
        }
    }
}

/**
 * 卡片头部标准行（左侧小线性图标 + 标题 + 右侧淡色计数/箭头），致敬 Apple Health / Ink 卡片头风格。
 */
@Composable
fun ShinianCardHeader(
    icon: ImageVector,
    title: String,
    meta: String? = null,
    onClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = ShinianTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .then(
                if (onClick != null) {
                    Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable(onClick = onClick)
                } else Modifier
            ),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = colors.inkSecondary,
            modifier = Modifier.size(16.dp),
        )
        Spacer(Modifier.width(7.dp))
        Text(
            text = title,
            style = MaterialTheme.typography.titleMedium,
            color = colors.ink,
            modifier = Modifier.weight(1f),
        )
        if (!meta.isNullOrBlank()) {
            Text(
                text = meta,
                style = MaterialTheme.typography.labelMedium,
                color = colors.inkTertiary,
            )
        }
        if (onClick != null) {
            Spacer(Modifier.width(2.dp))
            Icon(
                imageVector = Icons.Outlined.ChevronRight,
                contentDescription = null,
                tint = colors.inkTertiary,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

/**
 * 顶部右上角合并双按钮液态玻璃胶囊（iOS 26 顶栏韵律，例如 [ AI 伙伴 | 同步/＋ ]）。
 * 当传入局部 [backdropState] 时启用真·实时 AGSL 折射玻璃；否则使用斜向镜面高光玻璃材质。
 */
@Composable
fun ShinianTopDualCapsule(
    leftIcon: ImageVector,
    leftContentDescription: String,
    onLeftClick: () -> Unit,
    rightIcon: ImageVector,
    rightContentDescription: String,
    onRightClick: () -> Unit,
    modifier: Modifier = Modifier,
    backdropState: LiquidBackdropState? = null,
) {
    val colors = ShinianTheme.colors
    val leftInteraction = remember { MutableInteractionSource() }
    val rightInteraction = remember { MutableInteractionSource() }
    val (leftScale, leftBoost) = rememberLiquidPressScale(leftInteraction, pressedScale = 0.88f)
    val (rightScale, rightBoost) = rememberLiquidPressScale(rightInteraction, pressedScale = 0.88f)
    val capsuleBoost = maxOf(leftBoost, rightBoost)
    val shadowColor = if (colors.isDark) Color(0xAA000000) else Color(0x1E000000)

    val glassModifier = if (backdropState != null) {
        Modifier.liquidGlassBackdrop(
            cornerRadius = 22.dp,
            backdropState = backdropState,
            lightShift = (rightBoost - leftBoost) * 0.6f,
            pressBoost = capsuleBoost,
        )
    } else {
        Modifier.liquidGlassSurface(
            cornerRadius = 22.dp,
            lightShift = (rightBoost - leftBoost) * 0.6f,
            pressBoost = capsuleBoost,
        )
    }

    Row(
        modifier = modifier
            .shadow(
                elevation = if (colors.isDark) 10.dp else 8.dp,
                shape = RoundedCornerShape(22.dp),
                ambientColor = shadowColor,
                spotColor = shadowColor,
            )
            .then(glassModifier)
            .padding(horizontal = 4.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            modifier = Modifier
                .size(38.dp)
                .liquidPressMotion(leftScale)
                .clip(CircleShape)
                .clickable(
                    interactionSource = leftInteraction,
                    indication = null,
                    onClick = onLeftClick,
                ),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = leftIcon,
                contentDescription = leftContentDescription,
                tint = colors.ink,
                modifier = Modifier.size(19.dp),
            )
        }
        Box(
            modifier = Modifier
                .width(0.6.dp)
                .height(16.dp)
                .background(if (colors.isDark) Color.White.copy(alpha = 0.16f) else Color.Black.copy(alpha = 0.10f)),
        )
        Box(
            modifier = Modifier
                .size(38.dp)
                .liquidPressMotion(rightScale)
                .clip(CircleShape)
                .clickable(
                    interactionSource = rightInteraction,
                    indication = null,
                    onClick = onRightClick,
                ),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = rightIcon,
                contentDescription = rightContentDescription,
                tint = colors.ink,
                modifier = Modifier.size(20.dp),
            )
        }
    }
}

/**
 * 液态光学镜面浮层容器（用于浮层提示条、徽章胶囊等控制层）。
 */
@Composable
fun ShinianGlassContainer(
    modifier: Modifier = Modifier,
    cornerRadius: Dp = 24.dp,
    content: @Composable () -> Unit,
) {
    Box(
        modifier = modifier.liquidGlassSurface(cornerRadius = cornerRadius),
    ) {
        content()
    }
}

/**
 * Apple iOS 26 风格液态玻璃分段控制器：
 * - 严格同心圆角（外槽 16dp / 内边距 4dp → 液态滑块 12dp）
 * - 单颗连续物理弹簧滑行的水晶滑块，带斜向镜面高光刃与柔和投影
 */
@Composable
fun <T> ShinianSegmentedControl(
    options: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
) {
    if (options.isEmpty()) return
    val colors = ShinianTheme.colors
    val haptic = LocalHapticFeedback.current
    val density = LocalDensity.current
    val selectedIndex = options.indexOfFirst { it.first == selected }.coerceAtLeast(0)
    val animatedIndex by animateFloatAsState(
        targetValue = selectedIndex.toFloat(),
        animationSpec = spring(dampingRatio = 0.72f, stiffness = 420f),
        label = "seg_liquid_slide",
    )
    val lightShift = if (options.size > 1) {
        (animatedIndex / (options.size - 1)) * 2f - 1f
    } else 0f

    val outerRadius = 16f
    val paddingDp = 4f
    val innerRadius = concentricInnerRadius(outerRadius, paddingDp)

    Box(
        modifier = modifier
            .height(44.dp)
            .clip(RoundedCornerShape(outerRadius.dp))
            .background(colors.surfaceSecondary)
            .border(
                width = 0.5.dp,
                color = if (colors.isDark) Color.White.copy(alpha = 0.08f) else Color.Black.copy(alpha = 0.06f),
                shape = RoundedCornerShape(outerRadius.dp),
            )
            .padding(paddingDp.dp),
    ) {
        BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
            val slotWidthDp = maxWidth / options.size
            val slotWidthPx = with(density) { slotWidthDp.toPx() }
            val thumbTint = if (colors.isDark) Color(0xFF2B2F36) else Color(0xFFFFFFFF)

            // 连续滑行的液态水晶滑块
            Box(
                modifier = Modifier
                    .offset { IntOffset((animatedIndex * slotWidthPx).roundToInt(), 0) }
                    .width(slotWidthDp)
                    .fillMaxHeight()
                    .shadow(
                        elevation = if (colors.isDark) 4.dp else 3.dp,
                        shape = RoundedCornerShape(innerRadius.dp),
                        ambientColor = if (colors.isDark) Color(0x66000000) else Color(0x18000000),
                        spotColor = if (colors.isDark) Color(0x88000000) else Color(0x1E000000),
                    )
                    .liquidGlassSurface(
                        cornerRadius = innerRadius.dp,
                        tintColor = thumbTint,
                        lightShift = lightShift,
                    ),
            )

            Row(modifier = Modifier.fillMaxSize()) {
                options.forEach { (value, label) ->
                    val isSelected = value == selected
                    val textColor by animateColorAsState(
                        targetValue = if (isSelected) colors.ink else colors.inkTertiary,
                        animationSpec = tween(160),
                        label = "seg_text",
                    )
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .fillMaxHeight()
                            .clip(RoundedCornerShape(innerRadius.dp))
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                            ) {
                                if (!isSelected) {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    onSelect(value)
                                }
                            }
                            .padding(horizontal = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = label,
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Normal,
                            color = textColor,
                            maxLines = 1,
                        )
                    }
                }
            }
        }
    }
}

/**
 * 低饱和语义胶囊标签。
 */
@Composable
fun ShinianPill(
    text: String,
    textColor: Color = ShinianTheme.colors.inkSecondary,
    backgroundColor: Color = ShinianTheme.colors.surfaceSecondary,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
) {
    Row(
        modifier = modifier
            .clip(RoundedCornerShape(999.dp))
            .background(backgroundColor)
            .padding(horizontal = 9.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        if (icon != null) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = textColor,
                modifier = Modifier.size(12.dp),
            )
        }
        Text(
            text = text,
            style = MaterialTheme.typography.labelSmall,
            color = textColor,
            maxLines = 1,
        )
    }
}

/**
 * 区块标题栏。
 */
@Composable
fun ShinianSectionHeader(
    title: String,
    subtitle: String? = null,
    actionLabel: String? = null,
    onActionClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = ShinianTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = title,
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold,
                color = colors.inkSecondary,
            )
            if (subtitle != null) {
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.inkTertiary,
                )
            }
        }
        if (actionLabel != null && onActionClick != null) {
            Text(
                text = actionLabel,
                style = MaterialTheme.typography.labelLarge,
                color = colors.accent,
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(onClick = onActionClick)
                    .padding(horizontal = 6.dp, vertical = 3.dp),
            )
        }
    }
}

/**
 * 克制优雅的空态视图。
 */
@Composable
fun ShinianEmptyState(
    icon: ImageVector,
    title: String,
    description: String,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = ShinianTheme.colors
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(vertical = 26.dp, horizontal = 18.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            modifier = Modifier
                .size(46.dp)
                .clip(RoundedCornerShape(14.dp))
                .background(colors.surfaceSecondary),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = colors.inkSecondary,
                modifier = Modifier.size(21.dp),
            )
        }
        Spacer(Modifier.height(12.dp))
        Text(
            text = title,
            style = MaterialTheme.typography.titleMedium,
            color = colors.ink,
            textAlign = TextAlign.Center,
        )
        Spacer(Modifier.height(5.dp))
        Text(
            text = description,
            style = MaterialTheme.typography.bodySmall,
            color = colors.inkTertiary,
            textAlign = TextAlign.Center,
        )
        if (actionLabel != null && onAction != null) {
            Spacer(Modifier.height(14.dp))
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(colors.surfaceSecondary)
                    .clickable(onClick = onAction)
                    .padding(horizontal = 16.dp, vertical = 8.dp),
            ) {
                Text(
                    text = actionLabel,
                    style = MaterialTheme.typography.labelLarge,
                    color = colors.ink,
                )
            }
        }
    }
}

/**
 * 0.5dp 极细分割线（Hairline）。
 */
@Composable
fun ShinianDivider(
    modifier: Modifier = Modifier,
    thickness: Dp = 0.5.dp,
) {
    Box(
        modifier = modifier
            .fillMaxWidth()
            .height(thickness)
            .background(ShinianTheme.colors.border),
    )
}

/**
 * 紧凑型圆角小方框速览瓷砖（Bento Tile）：
 * 用于将冗长的列表模块收纳为整齐的 2×2 小方框速览格，一眼掌握状态，点按即可展开对应抽屉或跳转。
 */
@Composable
fun ShinianBentoTile(
    icon: ImageVector,
    title: String,
    value: String,
    subtitle: String,
    modifier: Modifier = Modifier,
    accentColor: Color = ShinianTheme.colors.accent,
    active: Boolean = false,
    badge: String? = null,
    onClick: () -> Unit,
) {
    val colors = ShinianTheme.colors
    val haptic = LocalHapticFeedback.current
    ShinianCard(
        modifier = modifier,
        shape = RoundedCornerShape(22.dp),
        containerColor = if (active) colors.surface else colors.surface,
        borderColor = if (active) accentColor.copy(alpha = 0.48f) else null,
        contentPadding = PaddingValues(14.dp),
        onClick = {
            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            onClick()
        },
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(
                modifier = Modifier
                    .size(34.dp)
                    .clip(RoundedCornerShape(11.dp))
                    .background(accentColor.copy(alpha = if (colors.isDark) 0.18f else 0.12f)),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = accentColor,
                    modifier = Modifier.size(18.dp),
                )
            }
            if (!badge.isNullOrBlank()) {
                ShinianPill(
                    text = badge,
                    textColor = if (active) accentColor else colors.inkSecondary,
                    backgroundColor = if (active) accentColor.copy(alpha = 0.14f) else colors.surfaceSecondary,
                )
            } else {
                Icon(
                    imageVector = if (active) Icons.Outlined.KeyboardArrowDown else Icons.Outlined.ChevronRight,
                    contentDescription = null,
                    tint = if (active) accentColor else colors.inkTertiary,
                    modifier = Modifier.size(16.dp),
                )
            }
        }
        Spacer(Modifier.height(10.dp))
        Text(
            text = value,
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.Bold,
            color = colors.ink,
            maxLines = 1,
        )
        Spacer(Modifier.height(2.dp))
        Text(
            text = title,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.Medium,
            color = colors.inkSecondary,
            maxLines = 1,
        )
        Spacer(Modifier.height(2.dp))
        Text(
            text = subtitle,
            style = MaterialTheme.typography.labelSmall,
            color = colors.inkTertiary,
            maxLines = 1,
        )
    }
}

/**
 * 可自由折叠/展开的小组件圆角卡：
 * 收起时仅占一行清爽圆框，大幅缩短手机端页面垂直滚动长度；点击标题行平滑展开完整内容。
 */
@Composable
fun ShinianCollapsibleWidget(
    icon: ImageVector,
    title: String,
    summary: String? = null,
    expanded: Boolean,
    onToggle: () -> Unit,
    modifier: Modifier = Modifier,
    iconTint: Color = ShinianTheme.colors.accent,
    trailingBadge: String? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = ShinianTheme.colors
    val haptic = LocalHapticFeedback.current
    val arrowRotation by animateFloatAsState(
        targetValue = if (expanded) 180f else 0f,
        animationSpec = spring(dampingRatio = 0.75f, stiffness = 420f),
        label = "collapsible_arrow",
    )

    ShinianCard(
        modifier = modifier.fillMaxWidth(),
        shape = RoundedCornerShape(22.dp),
        borderColor = if (expanded) colors.border else null,
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .clickable {
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    onToggle()
                },
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(34.dp)
                    .clip(CircleShape)
                    .background(iconTint.copy(alpha = if (colors.isDark) 0.18f else 0.12f)),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = icon,
                    contentDescription = null,
                    tint = iconTint,
                    modifier = Modifier.size(17.dp),
                )
            }
            Column(modifier = Modifier.weight(1f)) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = colors.ink,
                    maxLines = 1,
                )
                if (!summary.isNullOrBlank()) {
                    Text(
                        text = summary,
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.inkTertiary,
                        maxLines = 1,
                    )
                }
            }
            if (!trailingBadge.isNullOrBlank()) {
                ShinianPill(
                    text = trailingBadge,
                    textColor = colors.inkSecondary,
                    backgroundColor = colors.surfaceSecondary,
                )
            }
            Box(
                modifier = Modifier
                    .size(28.dp)
                    .clip(CircleShape)
                    .background(colors.surfaceSecondary),
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Outlined.KeyboardArrowDown,
                    contentDescription = if (expanded) "收起" else "展开",
                    tint = colors.inkSecondary,
                    modifier = Modifier
                        .size(17.dp)
                        .rotate(arrowRotation),
                )
            }
        }

        AnimatedVisibility(
            visible = expanded,
            enter = expandVertically(animationSpec = tween(220)) + fadeIn(animationSpec = tween(180)),
            exit = shrinkVertically(animationSpec = tween(180)) + fadeOut(animationSpec = tween(120)),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 12.dp),
                content = content,
            )
        }
    }
}
