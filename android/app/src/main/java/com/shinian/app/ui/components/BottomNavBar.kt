package com.shinian.app.ui.components

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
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
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shinian.app.ui.theme.ShinianTheme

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
 * iOS 26 悬浮液态毛玻璃底栏：
 * - 悬浮大圆角磨砂 4-Tab 胶囊（今日 / 日程 / 探索 / 我的，选中态带柔和胶囊高光底）
 * - 右侧独立 58dp 圆形拾念蓝快速记录「＋」按钮（单手大拇指极速触达 + 触觉反馈）
 * - 列表内容自然从悬浮栏下方穿过，营造通透的空间层次感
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
    val pillBg = if (colors.isDark) Color(0xF51A1A1A) else Color(0xF7FFFFFF)
    val pillBorder = if (colors.isDark) Color(0x24FFFFFF) else Color(0x16000000)
    val shadowColor = if (colors.isDark) Color(0xCC000000) else Color(0x22000000)

    Box(
        modifier = modifier
            .fillMaxWidth()
            .background(
                Brush.verticalGradient(
                    0.0f to Color.Transparent,
                    0.35f to colors.background.copy(alpha = 0.78f),
                    0.75f to colors.background.copy(alpha = 0.96f),
                    1.0f to colors.background,
                )
            )
            .windowInsetsPadding(WindowInsets.navigationBars)
            .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            // 左侧悬浮 4-Tab 液态玻璃胶囊
            Row(
                modifier = Modifier
                    .weight(1f)
                    .height(58.dp)
                    .shadow(
                        elevation = if (colors.isDark) 16.dp else 10.dp,
                        shape = RoundedCornerShape(30.dp),
                        ambientColor = shadowColor,
                        spotColor = shadowColor,
                    )
                    .clip(RoundedCornerShape(30.dp))
                    .background(pillBg)
                    .border(0.75.dp, pillBorder, RoundedCornerShape(30.dp))
                    .padding(5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                MainTab.entries.forEach { tab ->
                    FloatingPillTabItem(
                        tab = tab,
                        selected = currentRoute == tab.route,
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onSelectTab(tab)
                        },
                        modifier = Modifier.weight(1f),
                    )
                }
            }

            // 右侧独立 58dp 圆形悬浮快速记录「＋」按钮
            Box(
                modifier = Modifier
                    .size(58.dp)
                    .shadow(
                        elevation = if (colors.isDark) 14.dp else 10.dp,
                        shape = CircleShape,
                        ambientColor = colors.accent.copy(alpha = 0.45f),
                        spotColor = colors.accent.copy(alpha = 0.5f),
                    )
                    .clip(CircleShape)
                    .background(colors.accent)
                    .border(
                        width = 0.75.dp,
                        color = Color.White.copy(alpha = if (colors.isDark) 0.2f else 0.32f),
                        shape = CircleShape,
                    )
                    .clickable {
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        onQuickCaptureClick()
                    },
                contentAlignment = Alignment.Center,
            ) {
                Icon(
                    imageVector = Icons.Outlined.Add,
                    contentDescription = "快速记录",
                    tint = colors.onAccent,
                    modifier = Modifier.size(26.dp),
                )
            }
        }
    }
}

@Composable
private fun FloatingPillTabItem(
    tab: MainTab,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = ShinianTheme.colors
    val activeBg = if (colors.isDark) Color(0x1FFFFFFF) else Color(0x12000000)
    val bgColor by animateColorAsState(
        targetValue = if (selected) activeBg else Color.Transparent,
        animationSpec = tween(160),
        label = "tab_bg",
    )
    val contentTint by animateColorAsState(
        targetValue = if (selected) colors.ink else colors.inkTertiary,
        animationSpec = tween(160),
        label = "tab_tint",
    )
    val scale by animateFloatAsState(
        targetValue = if (selected) 1.04f else 1.0f,
        animationSpec = spring(dampingRatio = 0.72f, stiffness = 480f),
        label = "tab_scale",
    )

    Column(
        modifier = modifier
            .height(48.dp)
            .clip(RoundedCornerShape(24.dp))
            .background(bgColor)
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
                .size(20.dp)
                .scale(scale),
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
