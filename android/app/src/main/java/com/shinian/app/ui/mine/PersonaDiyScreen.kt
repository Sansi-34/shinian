package com.shinian.app.ui.mine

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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.ArrowDownward
import androidx.compose.material.icons.outlined.ArrowUpward
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Palette
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material.icons.outlined.RestartAlt
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material.icons.outlined.ViewAgenda
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.preferences.AccentColorPreset
import com.shinian.app.core.preferences.Chronotype
import com.shinian.app.core.preferences.CompanionTone
import com.shinian.app.core.preferences.LiquidGlassStyle
import com.shinian.app.core.preferences.MbtiGroup
import com.shinian.app.core.preferences.MbtiType
import com.shinian.app.core.preferences.PersonaProfile
import com.shinian.app.core.preferences.ReplyVerbosity
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianCardHeader
import com.shinian.app.ui.components.ShinianDivider
import com.shinian.app.ui.components.ShinianPill
import com.shinian.app.ui.components.ShinianSectionHeader
import com.shinian.app.ui.components.ShinianSegmentedControl
import com.shinian.app.ui.theme.ShinianTheme
import com.shinian.app.ui.theme.ThemeMode

@Composable
fun PersonaDiyScreen(
    viewModel: MineViewModel,
    onBack: () -> Unit,
) {
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val persona = settings.persona
    val colors = ShinianTheme.colors

    var selectedGroup by remember(persona.mbti) {
        mutableStateOf(persona.mbti?.group ?: MbtiGroup.NT)
    }
    var nicknameDraft by remember { mutableStateOf("") }
    var mottoDraft by remember { mutableStateOf("") }
    var bioDraft by remember { mutableStateOf("") }
    var customRuleDraft by remember { mutableStateOf("") }
    var textInitialized by remember { mutableStateOf(false) }
    var showResetConfirm by remember { mutableStateOf(false) }

    LaunchedEffect(persona.nickname, persona.customMotto, persona.personalBio, persona.customAiRule) {
        if (!textInitialized) {
            nicknameDraft = persona.nickname
            mottoDraft = persona.customMotto
            bioDraft = persona.personalBio
            customRuleDraft = persona.customAiRule
            textInitialized = true
        }
    }

    fun saveWith(transform: (PersonaProfile) -> PersonaProfile, tip: String? = null) {
        val base = persona.copy(
            nickname = nicknameDraft,
            customMotto = mottoDraft,
            personalBio = bioDraft,
            customAiRule = customRuleDraft,
        )
        viewModel.updatePersona(transform(base), tip)
    }

    if (showResetConfirm) {
        AlertDialog(
            onDismissRequest = { showResetConfirm = false },
            title = { Text("恢复默认个性化设定？", style = MaterialTheme.typography.titleMedium) },
            text = {
                Text(
                    text = "将重置主题强调色、液态玻璃质感、MBTI 习惯、首页模块排序及自定义称呼与指令，你的记录数据不会受影响。",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.inkSecondary,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        showResetConfirm = false
                        viewModel.setThemeMode(ThemeMode.SYSTEM)
                        viewModel.resetPersonaProfile()
                        nicknameDraft = ""
                        mottoDraft = ""
                        bioDraft = ""
                        customRuleDraft = ""
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) {
                    Text("确认恢复", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { showResetConfirm = false }) {
                    Text("取消")
                }
            },
        )
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background)
            .windowInsetsPadding(WindowInsets.statusBars),
    ) {
        // 顶栏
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
                Column {
                    Text("个性化", style = MaterialTheme.typography.titleLarge, color = colors.ink)
                    Text("外观主题 · 液态玻璃 · 个性与习惯", style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
                }
            }
            Box(
                modifier = Modifier
                    .size(38.dp)
                    .clip(CircleShape)
                    .background(colors.surface)
                    .clickable { showResetConfirm = true },
                contentAlignment = Alignment.Center,
            ) {
                Icon(Icons.Outlined.RestartAlt, contentDescription = "恢复默认", tint = colors.inkSecondary, modifier = Modifier.size(19.dp))
            }
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 56.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // 反馈条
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

            // 0. 实时「我的拾念名片」预览卡（所改即所见）
            item {
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                            modifier = Modifier.weight(1f),
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(46.dp)
                                    .clip(CircleShape)
                                    .background(colors.accent),
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = (persona.mbtiCode.take(2).ifBlank { nicknameDraft.take(1).ifBlank { "念" } }),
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
                                        text = nicknameDraft.ifBlank { settings.username.ifBlank { "拾念探索者" } },
                                        style = MaterialTheme.typography.titleLarge,
                                        color = colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    persona.mbti?.let { m ->
                                        ShinianPill(
                                            text = "${m.code} · ${m.title}",
                                            textColor = colors.accent,
                                            backgroundColor = colors.accentSoft,
                                        )
                                    }
                                }
                                Spacer(Modifier.height(3.dp))
                                Text(
                                    text = mottoDraft.ifBlank { persona.displayMotto },
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.inkSecondary,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                    Spacer(Modifier.height(12.dp))
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        ShinianPill(settings.themeMode.label, colors.inkSecondary, colors.surfaceSecondary)
                        ShinianPill(persona.liquidGlassStyle.label, colors.inkSecondary, colors.surfaceSecondary)
                        ShinianPill(persona.accentPreset.label, colors.accent, colors.accentSoft)
                        ShinianPill(persona.chronotype.label, colors.inkSecondary, colors.surfaceSecondary)
                        ShinianPill("${persona.focusDurationMinutes}m 专注块", colors.inkSecondary, colors.surfaceSecondary)
                    }
                }
            }

            // 1. 外观与质感（外观主题 + 液态玻璃质感 + 专属主题强调色统一收口）
            item {
                ShinianSectionHeader(
                    title = "外观与主题",
                    subtitle = "${settings.themeMode.label} · ${persona.liquidGlassStyle.label}",
                )
                Spacer(Modifier.height(8.dp))
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    Text("外观主题", style = MaterialTheme.typography.labelLarge, color = colors.inkSecondary)
                    Spacer(Modifier.height(8.dp))
                    ShinianSegmentedControl(
                        options = ThemeMode.entries.map { it to it.label },
                        selected = settings.themeMode,
                        onSelect = { viewModel.setThemeMode(it) },
                        modifier = Modifier.fillMaxWidth(),
                    )

                    Spacer(Modifier.height(16.dp))
                    ShinianDivider()
                    Spacer(Modifier.height(14.dp))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("液态玻璃质感", style = MaterialTheme.typography.labelLarge, color = colors.inkSecondary)
                        Text(
                            text = persona.liquidGlassStyle.shortDesc,
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.inkTertiary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                    Spacer(Modifier.height(8.dp))
                    ShinianSegmentedControl(
                        options = LiquidGlassStyle.entries.map { it to it.label },
                        selected = persona.liquidGlassStyle,
                        onSelect = { viewModel.setLiquidGlassStyle(it) },
                        modifier = Modifier.fillMaxWidth(),
                    )

                    Spacer(Modifier.height(16.dp))
                    ShinianDivider()
                    Spacer(Modifier.height(14.dp))

                    ShinianCardHeader(
                        icon = Icons.Outlined.Palette,
                        title = "专属主题强调色",
                        meta = persona.accentPreset.label,
                    )
                    Spacer(Modifier.height(12.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        AccentColorPreset.entries.forEach { preset ->
                            val selected = persona.accentPreset == preset
                            val swatch = if (colors.isDark) preset.darkAccent else preset.lightAccent
                            val checkTint = if (colors.isDark) preset.darkOnAccent else preset.lightOnAccent
                            Column(
                                horizontalAlignment = Alignment.CenterHorizontally,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(12.dp))
                                    .clickable { saveWith({ it.copy(accentPreset = preset) }) }
                                    .padding(horizontal = 4.dp, vertical = 4.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(38.dp)
                                        .clip(CircleShape)
                                        .background(swatch)
                                        .then(
                                            if (selected) {
                                                Modifier.border(2.5.dp, colors.ink, CircleShape)
                                            } else Modifier
                                        ),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    if (selected) {
                                        Icon(Icons.Outlined.Check, contentDescription = null, tint = checkTint, modifier = Modifier.size(18.dp))
                                    }
                                }
                                Spacer(Modifier.height(5.dp))
                                Text(
                                    text = preset.shortLabel,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (selected) colors.ink else colors.inkTertiary,
                                )
                            }
                        }
                    }
                }
            }

            // 2. 个性与习惯（MBTI 人格速配矩阵）
            item {
                ShinianSectionHeader(
                    title = "个性与习惯",
                    subtitle = persona.mbti?.let { "${it.code} · ${it.title}" } ?: "自由定制",
                )
                Spacer(Modifier.height(8.dp))
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                        ) {
                            Icon(Icons.Outlined.Psychology, contentDescription = null, tint = colors.accent, modifier = Modifier.size(18.dp))
                            Text("MBTI 人格速配", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                        }
                        if (persona.mbtiCode.isNotBlank()) {
                            Text(
                                text = "清除标签",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkTertiary,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable { saveWith({ it.copy(mbtiCode = "") }, "已清除 MBTI 标签，完全按自由设定运行") }
                                    .padding(horizontal = 6.dp, vertical = 3.dp),
                            )
                        }
                    }
                    Spacer(Modifier.height(4.dp))
                    Text(
                        text = "MBTI 只是舒适起点而非限制：选定后可一键套用推荐方案，再在下方按个人习惯任意微调。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkTertiary,
                    )
                    Spacer(Modifier.height(12.dp))

                    // 4 大气质群切换
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        MbtiGroup.entries.forEach { group ->
                            val isSel = selectedGroup == group
                            Box(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(if (isSel) colors.solid else colors.surfaceSecondary)
                                    .clickable { selectedGroup = group }
                                    .padding(horizontal = 12.dp, vertical = 7.dp),
                            ) {
                                Text(
                                    text = group.label,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontWeight = if (isSel) FontWeight.SemiBold else FontWeight.Medium,
                                    color = if (isSel) colors.onSolid else colors.inkSecondary,
                                )
                            }
                        }
                    }

                    Spacer(Modifier.height(12.dp))
                    val groupItems = remember(selectedGroup) { MbtiType.entries.filter { it.group == selectedGroup } }
                    groupItems.chunked(2).forEach { pair ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(bottom = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            pair.forEach { type ->
                                val isCurrent = persona.mbti == type
                                Column(
                                    modifier = Modifier
                                        .weight(1f)
                                        .clip(RoundedCornerShape(16.dp))
                                        .background(if (isCurrent) colors.accentSoft else colors.surfaceSecondary)
                                        .border(
                                            width = if (isCurrent) 1.dp else 0.dp,
                                            color = if (isCurrent) colors.accent else Color.Transparent,
                                            shape = RoundedCornerShape(16.dp),
                                        )
                                        .clickable {
                                            saveWith({ it.copy(mbtiCode = type.code) })
                                        }
                                        .padding(12.dp),
                                ) {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(
                                            text = type.code,
                                            style = MaterialTheme.typography.titleMedium,
                                            fontWeight = FontWeight.Bold,
                                            color = if (isCurrent) colors.accent else colors.ink,
                                        )
                                        Text(
                                            text = type.title,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = colors.inkSecondary,
                                        )
                                    }
                                    Spacer(Modifier.height(4.dp))
                                    Text(
                                        text = type.traitHint,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.inkTertiary,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }

                    persona.mbti?.let { currentMbti ->
                        Spacer(Modifier.height(4.dp))
                        Button(
                            onClick = { viewModel.applyMbtiPreset(currentMbti) },
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(46.dp),
                            shape = RoundedCornerShape(14.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                        ) {
                            Icon(Icons.Outlined.AutoAwesome, contentDescription = null, tint = colors.onAccent, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text(
                                text = "一键套用 ${currentMbti.code} 推荐配色、首页布局与 AI 风格",
                                color = colors.onAccent,
                                style = MaterialTheme.typography.labelLarge,
                            )
                        }
                    }
                }
            }

            // 3. 作息节律与习惯专注时长（驱动日程智能排槽与问候语）
            item {
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    ShinianCardHeader(
                        icon = Icons.Outlined.Schedule,
                        title = "作息节律与专注习惯",
                        meta = "联动日程智能找空",
                    )
                    Spacer(Modifier.height(12.dp))
                    Chronotype.entries.chunked(2).forEach { pair ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(bottom = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            pair.forEach { chrono ->
                                val selected = persona.chronotype == chrono
                                Column(
                                    modifier = Modifier
                                        .weight(1f)
                                        .clip(RoundedCornerShape(14.dp))
                                        .background(if (selected) colors.accentSoft else colors.surfaceSecondary)
                                        .clickable { saveWith({ it.copy(chronotype = chrono) }) }
                                        .padding(12.dp),
                                ) {
                                    Text(
                                        text = chrono.label,
                                        style = MaterialTheme.typography.titleSmall,
                                        color = if (selected) colors.accent else colors.ink,
                                    )
                                    Spacer(Modifier.height(2.dp))
                                    Text(
                                        text = chrono.subtitle,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.inkTertiary,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }

                    Spacer(Modifier.height(8.dp))
                    Text("默认单次专注块时长", style = MaterialTheme.typography.labelMedium, color = colors.inkSecondary)
                    Spacer(Modifier.height(8.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf(25 to "25m 番茄", 45 to "45m 标准", 60 to "60m 深度", 90 to "90m 心流").forEach { (mins, label) ->
                            val selected = persona.focusDurationMinutes == mins
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(if (selected) colors.solid else colors.surfaceSecondary)
                                    .clickable { saveWith({ it.copy(focusDurationMinutes = mins) }) }
                                    .padding(vertical = 9.dp),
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
                }
            }

            // 4. AI 伙伴性格与详略度
            item {
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    ShinianCardHeader(
                        icon = Icons.Outlined.AutoAwesome,
                        title = "AI 伙伴性格与表达",
                        meta = persona.companionTone.label,
                    )
                    Spacer(Modifier.height(12.dp))
                    CompanionTone.entries.chunked(2).forEach { pair ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(bottom = 8.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            pair.forEach { tone ->
                                val selected = persona.companionTone == tone
                                Column(
                                    modifier = Modifier
                                        .weight(1f)
                                        .clip(RoundedCornerShape(14.dp))
                                        .background(if (selected) colors.accentSoft else colors.surfaceSecondary)
                                        .clickable { saveWith({ it.copy(companionTone = tone) }) }
                                        .padding(12.dp),
                                ) {
                                    Text(
                                        text = tone.label,
                                        style = MaterialTheme.typography.titleSmall,
                                        color = if (selected) colors.accent else colors.ink,
                                    )
                                    Spacer(Modifier.height(3.dp))
                                    Text(
                                        text = tone.shortDesc,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.inkTertiary,
                                        maxLines = 2,
                                    )
                                }
                            }
                        }
                    }

                    Spacer(Modifier.height(6.dp))
                    Text("回复详略度", style = MaterialTheme.typography.labelMedium, color = colors.inkSecondary)
                    Spacer(Modifier.height(8.dp))
                    ShinianSegmentedControl(
                        options = ReplyVerbosity.entries.map { it to it.label },
                        selected = persona.replyVerbosity,
                        onSelect = { v -> saveWith({ it.copy(replyVerbosity = v) }) },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }

            // 5. 首页卡片积木排序与开关 + 默认快记/探索入口
            item {
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    ShinianCardHeader(
                        icon = Icons.Outlined.ViewAgenda,
                        title = "首页模块积木与使用习惯",
                        meta = "自由排序与显隐",
                    )
                    Spacer(Modifier.height(10.dp))
                    val order = persona.todayModulesOrder
                    order.forEachIndexed { idx, mod ->
                        val isVisible = mod !in persona.hiddenTodayModules
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(mod.label, style = MaterialTheme.typography.titleSmall, color = if (isVisible) colors.ink else colors.inkTertiary)
                                Text(mod.desc, style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                            IconButton(
                                onClick = {
                                    if (idx > 0) {
                                        val next = order.toMutableList().apply {
                                            val tmp = this[idx - 1]
                                            this[idx - 1] = this[idx]
                                            this[idx] = tmp
                                        }
                                        saveWith({ it.copy(todayModulesOrder = next) })
                                    }
                                },
                                enabled = idx > 0,
                                modifier = Modifier.size(30.dp),
                            ) {
                                Icon(Icons.Outlined.ArrowUpward, contentDescription = "上移", tint = if (idx > 0) colors.inkSecondary else colors.borderStrong, modifier = Modifier.size(16.dp))
                            }
                            IconButton(
                                onClick = {
                                    if (idx < order.lastIndex) {
                                        val next = order.toMutableList().apply {
                                            val tmp = this[idx + 1]
                                            this[idx + 1] = this[idx]
                                            this[idx] = tmp
                                        }
                                        saveWith({ it.copy(todayModulesOrder = next) })
                                    }
                                },
                                enabled = idx < order.lastIndex,
                                modifier = Modifier.size(30.dp),
                            ) {
                                Icon(Icons.Outlined.ArrowDownward, contentDescription = "下移", tint = if (idx < order.lastIndex) colors.inkSecondary else colors.borderStrong, modifier = Modifier.size(16.dp))
                            }
                            Spacer(Modifier.width(4.dp))
                            Switch(
                                checked = isVisible,
                                onCheckedChange = { checked ->
                                    val nextHidden = persona.hiddenTodayModules.toMutableSet()
                                    if (checked) nextHidden.remove(mod) else nextHidden.add(mod)
                                    saveWith({ it.copy(hiddenTodayModules = nextHidden) })
                                },
                            )
                        }
                        if (idx < order.lastIndex) ShinianDivider()
                    }

                    Spacer(Modifier.height(14.dp))
                    Text("点击「＋」默认记录模式", style = MaterialTheme.typography.labelMedium, color = colors.inkSecondary)
                    Spacer(Modifier.height(8.dp))
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf("thought" to "文字速记", "task" to "快速任务", "schedule" to "快速日程", "practice" to "实践结果")
                            .forEach { (key, label) ->
                                val selected = persona.defaultCaptureKey == key
                                Box(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(if (selected) colors.solid else colors.surfaceSecondary)
                                        .clickable { saveWith({ it.copy(defaultCaptureKey = key) }) }
                                        .padding(horizontal = 12.dp, vertical = 7.dp),
                                ) {
                                    Text(label, style = MaterialTheme.typography.labelSmall, color = if (selected) colors.onSolid else colors.inkSecondary)
                                }
                            }
                    }

                    Spacer(Modifier.height(12.dp))
                    Text("进入「探索」默认视角", style = MaterialTheme.typography.labelMedium, color = colors.inkSecondary)
                    Spacer(Modifier.height(8.dp))
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf("flow" to "脉络", "constellation" to "知识星图", "journal" to "成长日记", "experience" to "实践沉淀")
                            .forEach { (key, label) ->
                                val selected = persona.defaultExploreKey == key
                                Box(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(999.dp))
                                        .background(if (selected) colors.solid else colors.surfaceSecondary)
                                        .clickable { saveWith({ it.copy(defaultExploreKey = key) }) }
                                        .padding(horizontal = 12.dp, vertical = 7.dp),
                                ) {
                                    Text(label, style = MaterialTheme.typography.labelSmall, color = if (selected) colors.onSolid else colors.inkSecondary)
                                }
                            }
                    }
                }
            }

            // 6. 自由手写个人设定与 AI 专属指令
            item {
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    ShinianCardHeader(
                        icon = Icons.Outlined.Tune,
                        title = "自由文字设定",
                        meta = "深度定制你与 AI 的默契",
                    )
                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = nicknameDraft,
                        onValueChange = { nicknameDraft = it },
                        label = { Text("希望拾念怎么称呼你") },
                        placeholder = { Text("例如：阿明 / 船长 / 你的昵称") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = mottoDraft,
                        onValueChange = { mottoDraft = it },
                        label = { Text("首页专属签名 / 提醒语（留空则随 MBTI 生成）") },
                        placeholder = { Text("例如：先完成最小一步，再追求优雅") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = bioDraft,
                        onValueChange = { bioDraft = it },
                        label = { Text("我的当前阶段与背景（同步给 AI 伙伴）") },
                        placeholder = { Text("例如：计算机专业，正在备战秋招和嵌入式项目，重视底层原理") },
                        minLines = 2,
                        maxLines = 4,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = customRuleDraft,
                        onValueChange = { customRuleDraft = it },
                        label = { Text("给 AI 伙伴的专属自定义指令") },
                        placeholder = { Text("例如：每次回答末尾用一句话帮我挑出最容易忽略的盲点") },
                        minLines = 2,
                        maxLines = 4,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                    )
                    Spacer(Modifier.height(14.dp))
                    Button(
                        onClick = {
                            saveWith({ it }, "个性化设定已保存，首页、日程与 AI 伙伴已同步生效")
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                    ) {
                        Text("保存个性化设定", color = colors.onAccent)
                    }
                }
            }
        }
    }
}
