package com.shinian.app.ui.companion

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
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.BookmarkAdd
import androidx.compose.material.icons.outlined.CalendarMonth
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Edit
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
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
import com.shinian.app.core.preferences.AiEngineMode
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.CompanionConversationEntity
import com.shinian.app.data.remote.DailyPlanProposalDto
import com.shinian.app.data.repository.EditableDailyPlanItem
import com.shinian.app.data.repository.MemoryKind
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianDivider
import com.shinian.app.ui.components.ShinianEmptyState
import com.shinian.app.ui.components.ShinianMarkdownText
import com.shinian.app.ui.components.ShinianPill
import com.shinian.app.ui.theme.ShinianTheme

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CompanionScreen(
    viewModel: CompanionViewModel,
    onBack: () -> Unit,
    onOpenAiConfig: () -> Unit,
    onOpenMemories: () -> Unit,
) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val conversations by viewModel.conversations.collectAsStateWithLifecycle()
    val activeConversation by viewModel.activeConversation.collectAsStateWithLifecycle()
    val messages by viewModel.messages.collectAsStateWithLifecycle()
    val candidateMemoryCount by viewModel.candidateMemoryCount.collectAsStateWithLifecycle()
    val activeMemoryCount by viewModel.activeMemoryCount.collectAsStateWithLifecycle()

    val colors = ShinianTheme.colors
    var inputText by remember { mutableStateOf("") }
    var showHistorySheet by remember { mutableStateOf(false) }
    var showDailyPlanPromptDialog by remember { mutableStateOf(false) }
    var renamingConversation by remember { mutableStateOf<CompanionConversationEntity?>(null) }
    var deletingConversation by remember { mutableStateOf<CompanionConversationEntity?>(null) }

    val persona = settings.persona
    val quickPrompts = persona.companionTone.quickPrompts
    val listState = rememberLazyListState()

    val aiReady = (settings.aiEngineMode == AiEngineMode.DIRECT_API && settings.isDirectAiConfigured) ||
        (settings.aiEngineMode == AiEngineMode.SERVER_PROXY && settings.appMode == AppMode.LINKED && settings.isLoggedIn)

    LaunchedEffect(messages.size, messages.lastOrNull()?.text?.length) {
        if (messages.isNotEmpty()) {
            listState.animateScrollToItem(messages.size - 1)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background)
            .windowInsetsPadding(WindowInsets.statusBars)
            .imePadding(),
    ) {
        // 顶栏（返回 + 可点击会话切换器 + 新建 / 个人记忆 / 模型配置）
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.weight(1f),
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
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(10.dp))
                        .clickable { showHistorySheet = true }
                        .padding(horizontal = 4.dp, vertical = 2.dp),
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = activeConversation?.title ?: "AI 成长伙伴",
                            style = MaterialTheme.typography.titleMedium,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                        Icon(
                            imageVector = Icons.Outlined.KeyboardArrowDown,
                            contentDescription = "切换历史会话",
                            tint = colors.inkTertiary,
                            modifier = Modifier.size(17.dp),
                        )
                    }
                    Text(
                        text = if (conversations.isNotEmpty()) {
                            "${conversations.size} 段会话 · ${settings.aiSummaryLabel}"
                        } else {
                            settings.aiSummaryLabel
                        },
                        style = MaterialTheme.typography.labelSmall,
                        color = if (aiReady) colors.inkTertiary else colors.warning,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }

            Spacer(Modifier.width(6.dp))
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                // 新建对话
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(colors.surface)
                        .clickable { viewModel.startNewConversation() },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Add,
                        contentDescription = "开启新对话",
                        tint = colors.inkSecondary,
                        modifier = Modifier.size(19.dp),
                    )
                }

                // 个人长期记忆入口（若有待确认候选显示提醒红点）
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(if (candidateMemoryCount > 0) colors.warningSoft else colors.surface)
                        .clickable(onClick = onOpenMemories),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Psychology,
                        contentDescription = "个人长期记忆",
                        tint = if (candidateMemoryCount > 0) colors.warning else if (settings.longTermMemoryEnabled) colors.accent else colors.inkTertiary,
                        modifier = Modifier.size(18.dp),
                    )
                    if (candidateMemoryCount > 0) {
                        Box(
                            modifier = Modifier
                                .align(Alignment.TopEnd)
                                .padding(6.dp)
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(colors.warning),
                        )
                    }
                }

                // 模型配置入口
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(if (aiReady) colors.surface else colors.accentSoft)
                        .clickable(onClick = onOpenAiConfig),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Tune,
                        contentDescription = "配置大模型 API",
                        tint = if (aiReady) colors.inkSecondary else colors.accent,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }

        // 紧凑单行功能条：历史会话 / 记忆状态 / 智能排今日
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 2.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(colors.surface)
                    .clickable { showHistorySheet = true }
                    .padding(horizontal = 11.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Icon(Icons.Outlined.History, contentDescription = null, tint = colors.inkSecondary, modifier = Modifier.size(14.dp))
                Text(
                    text = if (conversations.isEmpty()) "历史对话" else "会话 (${conversations.size})",
                    style = MaterialTheme.typography.labelSmall,
                    color = colors.inkSecondary,
                )
            }

            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(if (settings.longTermMemoryEnabled) colors.surface else colors.surfaceSecondary)
                    .clickable(onClick = onOpenMemories)
                    .padding(horizontal = 11.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.Psychology,
                    contentDescription = null,
                    tint = if (settings.longTermMemoryEnabled) colors.accent else colors.inkTertiary,
                    modifier = Modifier.size(14.dp),
                )
                Text(
                    text = when {
                        candidateMemoryCount > 0 -> "记忆 · $candidateMemoryCount 待确认"
                        settings.longTermMemoryEnabled -> "记忆已开 · $activeMemoryCount 条"
                        else -> "记忆已关"
                    },
                    style = MaterialTheme.typography.labelSmall,
                    color = if (candidateMemoryCount > 0) colors.warning else if (settings.longTermMemoryEnabled) colors.ink else colors.inkTertiary,
                )
            }

            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(colors.accentSoft)
                    .clickable(enabled = !uiState.isProposingPlan) { showDailyPlanPromptDialog = true }
                    .padding(horizontal = 11.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                if (uiState.isProposingPlan) {
                    CircularProgressIndicator(modifier = Modifier.size(12.dp), strokeWidth = 1.8.dp, color = colors.accent)
                } else {
                    Icon(Icons.Outlined.CalendarMonth, contentDescription = null, tint = colors.accent, modifier = Modifier.size(14.dp))
                }
                Text(
                    text = if (uiState.isProposingPlan) "正在排今日…" else "智能排今日",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.Medium,
                    color = colors.accent,
                )
            }
        }

        // 消息区
        LazyColumn(
            state = listState,
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (messages.isEmpty()) {
                item {
                    ShinianCard(contentPadding = PaddingValues(18.dp)) {
                        Box(
                            modifier = Modifier
                                .size(42.dp)
                                .clip(RoundedCornerShape(13.dp))
                                .background(colors.accentSoft),
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(Icons.Outlined.AutoAwesome, contentDescription = null, tint = colors.accent)
                        }
                        Spacer(Modifier.height(12.dp))
                        val styleSummary = buildString {
                            if (persona.mbtiCode.isNotBlank()) append("${persona.mbtiCode} · ")
                            append("${persona.companionTone.label} · ${persona.replyVerbosity.label}")
                        }
                        Text(
                            text = if (persona.nickname.isNotBlank()) "你好，${persona.nickname}" else "随时聊想法、排日程、做复盘",
                            style = MaterialTheme.typography.titleMedium,
                            color = colors.ink,
                        )
                        Spacer(Modifier.height(3.dp))
                        Text(
                            text = "当前人格适配：$styleSummary",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.accent,
                        )
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = if (aiReady) {
                                "对话将自动持久保存并支持多会话切换。涉及写入念头、行动、日程或长期记忆时，都会先由你确认。"
                            } else {
                                "请先配置你的大模型 API 网址（支持 DeepSeek、OpenAI、通义千问、硅基流动、本地 Ollama 等任意 OpenAI 兼容接口）或连接拾念服务端。"
                            },
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.inkSecondary,
                        )
                        if (!aiReady) {
                            Spacer(Modifier.height(14.dp))
                            Button(
                                onClick = onOpenAiConfig,
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(46.dp),
                                shape = RoundedCornerShape(14.dp),
                                colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                            ) {
                                Icon(Icons.Outlined.Tune, contentDescription = null, tint = colors.onAccent, modifier = Modifier.size(17.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("立即配置大模型 API 网址", color = colors.onAccent)
                            }
                        }
                        Spacer(Modifier.height(14.dp))
                        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            quickPrompts.forEach { prompt ->
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(colors.surfaceSecondary)
                                        .clickable { viewModel.sendMessage(prompt) }
                                        .padding(horizontal = 13.dp, vertical = 10.dp),
                                ) {
                                    Text(prompt, style = MaterialTheme.typography.bodySmall, color = colors.ink)
                                }
                            }
                        }
                    }
                }
            }

            items(messages, key = { it.id }) { msg ->
                val isUser = msg.role == "user"
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
                ) {
                    ShinianCard(
                        shape = RoundedCornerShape(20.dp),
                        containerColor = if (isUser) colors.accent else colors.surface,
                        contentPadding = PaddingValues(14.dp),
                        modifier = Modifier.fillMaxWidth(0.88f),
                    ) {
                        if (msg.text.isBlank()) {
                            Text(
                                text = if (msg.isStreaming) "正在思考…" else "",
                                style = MaterialTheme.typography.bodyMedium,
                                color = if (isUser) colors.onAccent else colors.ink,
                            )
                        } else if (isUser) {
                            Text(
                                text = msg.text,
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.onAccent,
                            )
                        } else {
                            ShinianMarkdownText(
                                markdown = msg.text,
                                textColor = colors.ink,
                                secondaryColor = colors.inkSecondary,
                                accentColor = colors.accent,
                            )
                        }
                        if (!isUser && !msg.isStreaming && msg.text.isNotBlank()) {
                            if (!msg.modelInfo.isNullOrBlank()) {
                                Spacer(Modifier.height(8.dp))
                                Text(
                                    text = msg.modelInfo,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.inkTertiary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Spacer(Modifier.height(8.dp))
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                ReplyActionChip(
                                    icon = Icons.Outlined.BookmarkAdd,
                                    label = "存为念头",
                                    tint = colors.accent,
                                    onClick = { viewModel.openDraftFromReply(msg.text) },
                                )
                                ReplyActionChip(
                                    icon = Icons.Outlined.CalendarMonth,
                                    label = "排入日程",
                                    tint = colors.toneSage,
                                    onClick = {
                                        val lastUserPrompt = messages.lastOrNull { it.role == "user" }?.text.orEmpty()
                                        viewModel.proposeDailyPlan(
                                            promptText = lastUserPrompt,
                                            assistantReply = msg.text,
                                        )
                                    },
                                )
                                ReplyActionChip(
                                    icon = Icons.Outlined.Psychology,
                                    label = "记为记忆",
                                    tint = colors.toneAmber,
                                    onClick = { viewModel.openMemoryDraftFromReply(msg.text) },
                                )
                            }
                        }
                    }
                }
            }

            if (!uiState.error.isNullOrBlank()) {
                item {
                    ShinianCard(
                        shape = RoundedCornerShape(18.dp),
                        containerColor = colors.dangerSoft,
                        borderColor = colors.danger.copy(alpha = 0.25f),
                        contentPadding = PaddingValues(14.dp),
                    ) {
                        Text(uiState.error.orEmpty(), style = MaterialTheme.typography.bodySmall, color = colors.danger)
                        Spacer(Modifier.height(8.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                            if (uiState.errorNeedConfig) {
                                TextButton(onClick = onOpenAiConfig) {
                                    Text("去配置大模型 API", color = colors.accent)
                                }
                            }
                            val lastUser = messages.lastOrNull { it.role == "user" }?.text
                            if (!lastUser.isNullOrBlank()) {
                                TextButton(onClick = { viewModel.saveTextDirectlyAsCapture(lastUser) }) {
                                    Text("先存为本地念头", color = colors.ink)
                                }
                            }
                            TextButton(onClick = { viewModel.clearNoticeAndError() }) {
                                Text("关闭", color = colors.inkSecondary)
                            }
                        }
                    }
                }
            }

            if (!uiState.notice.isNullOrBlank()) {
                item {
                    ShinianCard(
                        shape = RoundedCornerShape(18.dp),
                        containerColor = colors.successSoft,
                        borderColor = colors.success.copy(alpha = 0.25f),
                        contentPadding = PaddingValues(12.dp),
                        onClick = { viewModel.clearNoticeAndError() },
                    ) {
                        Text(uiState.notice.orEmpty(), style = MaterialTheme.typography.bodySmall, color = colors.success)
                    }
                }
            }
        }

        // 底部通透胶囊输入栏
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.background)
                .padding(horizontal = 16.dp, vertical = 10.dp)
                .windowInsetsPadding(WindowInsets.navigationBars),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            OutlinedTextField(
                value = inputText,
                onValueChange = { inputText = it },
                placeholder = { Text("输入想法、复盘问题或安排需求…", color = colors.inkTertiary) },
                maxLines = 4,
                shape = RoundedCornerShape(24.dp),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = colors.surface,
                    unfocusedContainerColor = colors.surface,
                    focusedBorderColor = colors.accent.copy(alpha = 0.6f),
                    unfocusedBorderColor = Color.Transparent,
                ),
                modifier = Modifier.weight(1f),
            )
            Spacer(Modifier.width(8.dp))
            Box(
                modifier = Modifier
                    .size(46.dp)
                    .clip(CircleShape)
                    .background(if (inputText.isNotBlank() && !uiState.isStreaming) colors.accent else colors.surfaceSecondary)
                    .clickable(enabled = inputText.isNotBlank() && !uiState.isStreaming) {
                        val toSend = inputText
                        inputText = ""
                        viewModel.sendMessage(toSend)
                    },
                contentAlignment = Alignment.Center,
            ) {
                if (uiState.isStreaming) {
                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = colors.accent)
                } else {
                    Icon(
                        imageVector = Icons.AutoMirrored.Outlined.Send,
                        contentDescription = "发送",
                        tint = if (inputText.isNotBlank()) colors.onAccent else colors.inkTertiary,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
    }

    // 1. 历史会话底部抽屉（多会话切换 / 新建 / 重命名 / 删除）
    if (showHistorySheet) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
            onDismissRequest = { showHistorySheet = false },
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
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Column {
                        Text("历史会话", style = MaterialTheme.typography.titleLarge, color = colors.ink)
                        Text(
                            text = "本地持久保存 · 联机时同步服务端对话",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.inkTertiary,
                        )
                    }
                    Button(
                        onClick = {
                            viewModel.startNewConversation()
                            showHistorySheet = false
                        },
                        shape = RoundedCornerShape(999.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                    ) {
                        Icon(Icons.Outlined.Add, contentDescription = null, tint = colors.onAccent, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text("新对话", color = colors.onAccent, style = MaterialTheme.typography.labelLarge)
                    }
                }

                Spacer(Modifier.height(14.dp))

                if (conversations.isEmpty()) {
                    ShinianCard(contentPadding = PaddingValues(12.dp)) {
                        ShinianEmptyState(
                            icon = Icons.Outlined.History,
                            title = "还没有历史会话",
                            description = "发出第一条消息后，会话会自动持久保存，随时回来续聊。",
                        )
                    }
                } else {
                    LazyColumn(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 420.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        items(conversations, key = { it.id }) { conv ->
                            val isSelected = conv.id == activeConversation?.id
                            ShinianCard(
                                shape = RoundedCornerShape(18.dp),
                                borderColor = if (isSelected) colors.accent.copy(alpha = 0.55f) else null,
                                contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
                                onClick = {
                                    viewModel.selectConversation(conv.id)
                                    showHistorySheet = false
                                },
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Text(
                                                text = conv.title.ifBlank { "新对话" },
                                                style = MaterialTheme.typography.titleSmall,
                                                fontWeight = FontWeight.SemiBold,
                                                color = if (isSelected) colors.accent else colors.ink,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f, fill = false),
                                            )
                                            ShinianPill(
                                                text = if (conv.source == "server") "云端" else "本机",
                                                textColor = colors.inkSecondary,
                                                backgroundColor = colors.surfaceSecondary,
                                            )
                                        }
                                        if (conv.lastMessagePreview.isNotBlank()) {
                                            Spacer(Modifier.height(3.dp))
                                            Text(
                                                text = conv.lastMessagePreview,
                                                style = MaterialTheme.typography.labelSmall,
                                                color = colors.inkTertiary,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                        Spacer(Modifier.height(4.dp))
                                        Text(
                                            text = "${conv.messageCount} 条消息 · ${DateTimeUtils.formatCnDateTime(conv.updatedAt)}",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = colors.inkTertiary,
                                        )
                                    }
                                    IconButton(
                                        onClick = { renamingConversation = conv },
                                        modifier = Modifier.size(34.dp),
                                    ) {
                                        Icon(Icons.Outlined.Edit, contentDescription = "重命名", tint = colors.inkSecondary, modifier = Modifier.size(17.dp))
                                    }
                                    IconButton(
                                        onClick = { deletingConversation = conv },
                                        modifier = Modifier.size(34.dp),
                                    ) {
                                        Icon(Icons.Outlined.DeleteOutline, contentDescription = "删除", tint = colors.inkTertiary, modifier = Modifier.size(18.dp))
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // 2. 重命名会话弹窗
    renamingConversation?.let { target ->
        var titleInput by remember(target.id) { mutableStateOf(target.title) }
        AlertDialog(
            onDismissRequest = { renamingConversation = null },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("重命名会话", color = colors.ink) },
            text = {
                OutlinedTextField(
                    value = titleInput,
                    onValueChange = { titleInput = it },
                    label = { Text("会话标题") },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        viewModel.renameConversation(target.id, titleInput)
                        renamingConversation = null
                    },
                    enabled = titleInput.isNotBlank(),
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) {
                    Text("保存", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { renamingConversation = null }) {
                    Text("取消", color = colors.inkSecondary)
                }
            },
        )
    }

    // 3. 删除会话确认弹窗
    deletingConversation?.let { target ->
        AlertDialog(
            onDismissRequest = { deletingConversation = null },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("删除这段对话？", color = colors.ink) },
            text = {
                Text(
                    text = "将删除「${target.title}」及全部消息记录，此操作无法撤销。",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.inkSecondary,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        viewModel.deleteConversation(target.id)
                        deletingConversation = null
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.danger),
                ) {
                    Text("确认删除", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { deletingConversation = null }) {
                    Text("取消", color = colors.inkSecondary)
                }
            },
        )
    }

    // 4. 智能排今日需求输入弹窗
    if (showDailyPlanPromptDialog) {
        var planInput by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { showDailyPlanPromptDialog = false },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("自然语言规划今日日程", color = colors.ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "说出今天想推进的事和约束（可留空，直接按你当前的待办行动与空闲时段自动排程）：",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                    )
                    OutlinedTextField(
                        value = planInput,
                        onValueChange = { planInput = it },
                        placeholder = { Text("例如：下午 4 点前写完接口文档，晚上留 45 分钟跑步和复盘") },
                        minLines = 3,
                        maxLines = 5,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        showDailyPlanPromptDialog = false
                        viewModel.proposeDailyPlan(promptText = planInput)
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) {
                    Text("生成规划草案", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { showDailyPlanPromptDialog = false }) {
                    Text("取消", color = colors.inkSecondary)
                }
            },
        )
    }

    // 5. 自然语言日程规划可编辑确认面板（严禁未经用户审核静默写入日程）
    uiState.pendingDailyPlan?.let { proposal ->
        DailyPlanConfirmSheet(
            proposal = proposal,
            isCommitting = uiState.isCommittingPlan,
            onDismiss = { viewModel.dismissDailyPlan() },
            onConfirm = { editedItems -> viewModel.commitDailyPlan(proposal, editedItems) },
        )
    }

    // 6. 记入个人长期记忆确认弹窗
    uiState.pendingMemoryDraft?.let { memDraft ->
        var selectedKind by remember(memDraft) { mutableStateOf(memDraft.kind) }
        var editableContent by remember(memDraft) { mutableStateOf(memDraft.content) }
        var asCandidate by remember(memDraft) { mutableStateOf(true) }

        AlertDialog(
            onDismissRequest = { viewModel.dismissMemoryDraft() },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("记入个人长期记忆", color = colors.ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        MemoryKind.entries.forEach { k ->
                            val selected = selectedKind == k
                            Box(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(if (selected) colors.accent else colors.surfaceSecondary)
                                    .clickable { selectedKind = k }
                                    .padding(horizontal = 10.dp, vertical = 5.dp),
                            ) {
                                Text(
                                    text = k.label,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (selected) colors.onAccent else colors.inkSecondary,
                                )
                            }
                        }
                    }
                    OutlinedTextField(
                        value = editableContent,
                        onValueChange = { editableContent = it },
                        label = { Text("提炼后的记忆内容") },
                        minLines = 3,
                        maxLines = 5,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("先存为「待确认」候选", style = MaterialTheme.typography.labelLarge, color = colors.ink)
                            Text("关闭则立即启用并进入长期记忆库", style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
                        }
                        Switch(checked = asCandidate, onCheckedChange = { asCandidate = it })
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = { viewModel.saveMemoryFromDraft(selectedKind, editableContent, asCandidate) },
                    enabled = editableContent.isNotBlank(),
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) {
                    Text(if (asCandidate) "提交待确认" else "立即保存启用", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { viewModel.dismissMemoryDraft() }) {
                    Text("取消", color = colors.inkSecondary)
                }
            },
        )
    }

    // 7. 可编辑念头/行动写入确认弹窗
    uiState.pendingConfirmation?.let { draft ->
        var editableCapture by remember(draft) { mutableStateOf(draft.captureText) }
        var editableSteps by remember(draft) { mutableStateOf(draft.steps.joinToString("\n")) }
        AlertDialog(
            onDismissRequest = { viewModel.dismissConfirmation() },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("确认保存整理草案", color = colors.ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text = "AI 不会替你直接写入数据。请核对或编辑后确认保存：",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                    )
                    OutlinedTextField(
                        value = editableCapture,
                        onValueChange = { editableCapture = it },
                        label = { Text("念头正文") },
                        minLines = 3,
                        maxLines = 6,
                        shape = RoundedCornerShape(14.dp),
                    )
                    OutlinedTextField(
                        value = editableSteps,
                        onValueChange = { editableSteps = it },
                        label = { Text("拆分行动（每行一条，选填）") },
                        minLines = 2,
                        maxLines = 5,
                        shape = RoundedCornerShape(14.dp),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        val steps = editableSteps.lines().map { it.trim() }.filter { it.isNotEmpty() }
                        viewModel.confirmAndSaveDraft(editableCapture, steps)
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) {
                    Text("确认写入", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { viewModel.dismissConfirmation() }) {
                    Text("暂不保存", color = colors.inkSecondary)
                }
            },
        )
    }
}

@Composable
private fun ReplyActionChip(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    tint: Color,
    onClick: () -> Unit,
) {
    val colors = ShinianTheme.colors
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(8.dp))
            .background(colors.surfaceSecondary)
            .clickable(onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Icon(imageVector = icon, contentDescription = null, tint = tint, modifier = Modifier.size(13.dp))
        Text(label, style = MaterialTheme.typography.labelSmall, color = colors.inkSecondary)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DailyPlanConfirmSheet(
    proposal: DailyPlanProposalDto,
    isCommitting: Boolean,
    onDismiss: () -> Unit,
    onConfirm: (List<EditableDailyPlanItem>) -> Unit,
) {
    val colors = ShinianTheme.colors
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val editableItems = remember(proposal) {
        mutableStateListOf<EditableDailyPlanItem>().apply {
            proposal.items.forEach { dto ->
                add(
                    EditableDailyPlanItem(
                        id = dto.id.ifBlank { java.util.UUID.randomUUID().toString() },
                        title = dto.title,
                        bucket = dto.bucket,
                        priority = dto.priority,
                        estimatedMinutes = dto.estimatedMinutes ?: 45,
                        why = dto.why,
                        startTime = dto.suggestedStartTime.orEmpty(),
                        endTime = dto.suggestedEndTime.orEmpty(),
                        addToSchedule = dto.scheduleByDefault && !dto.suggestedStartTime.isNullOrBlank() && !dto.suggestedEndTime.isNullOrBlank(),
                    )
                )
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = { if (!isCommitting) onDismiss() },
        sheetState = sheetState,
        containerColor = colors.background,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp)
                .padding(bottom = 26.dp),
        ) {
            Text(
                text = "确认今日时段规划（${proposal.dateKey}）",
                style = MaterialTheme.typography.titleLarge,
                color = colors.ink,
            )
            if (proposal.summary.isNotBlank()) {
                Spacer(Modifier.height(4.dp))
                Text(
                    text = proposal.summary,
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.inkSecondary,
                )
            }
            Spacer(Modifier.height(12.dp))

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                editableItems.forEachIndexed { idx, item ->
                    ShinianCard(
                        shape = RoundedCornerShape(18.dp),
                        contentPadding = PaddingValues(14.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Checkbox(
                                    checked = item.addToSchedule,
                                    onCheckedChange = { checked ->
                                        editableItems[idx] = item.copy(addToSchedule = checked)
                                    },
                                )
                                ShinianPill(
                                    text = item.priority,
                                    textColor = if (item.priority == "P0") colors.danger else colors.accent,
                                    backgroundColor = if (item.priority == "P0") colors.dangerSoft else colors.accentSoft,
                                )
                                ShinianPill(
                                    text = bucketCnLabel(item.bucket),
                                    textColor = colors.inkSecondary,
                                    backgroundColor = colors.surfaceSecondary,
                                )
                            }
                            if (editableItems.size > 1) {
                                IconButton(
                                    onClick = { editableItems.removeAt(idx) },
                                    modifier = Modifier.size(30.dp),
                                ) {
                                    Icon(Icons.Outlined.DeleteOutline, contentDescription = "移除", tint = colors.inkTertiary, modifier = Modifier.size(17.dp))
                                }
                            }
                        }

                        OutlinedTextField(
                            value = item.title,
                            onValueChange = { editableItems[idx] = item.copy(title = it) },
                            label = { Text("行动 / 日程标题") },
                            singleLine = true,
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth(),
                        )

                        if (item.addToSchedule) {
                            Spacer(Modifier.height(8.dp))
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                OutlinedTextField(
                                    value = item.startTime,
                                    onValueChange = { editableItems[idx] = item.copy(startTime = it) },
                                    label = { Text("开始 HH:mm") },
                                    placeholder = { Text("09:30") },
                                    singleLine = true,
                                    shape = RoundedCornerShape(12.dp),
                                    modifier = Modifier.weight(1f),
                                )
                                OutlinedTextField(
                                    value = item.endTime,
                                    onValueChange = { editableItems[idx] = item.copy(endTime = it) },
                                    label = { Text("结束 HH:mm") },
                                    placeholder = { Text("10:15") },
                                    singleLine = true,
                                    shape = RoundedCornerShape(12.dp),
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }

                        if (item.why.isNotBlank()) {
                            Spacer(Modifier.height(6.dp))
                            Text(
                                text = item.why,
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkTertiary,
                            )
                        }
                    }
                }
            }

            Spacer(Modifier.height(14.dp))
            ShinianDivider()
            Spacer(Modifier.height(12.dp))

            val scheduledCount = editableItems.count { it.addToSchedule && it.title.isNotBlank() }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                OutlinedButton(
                    onClick = onDismiss,
                    enabled = !isCommitting,
                    modifier = Modifier
                        .weight(1f)
                        .height(48.dp),
                    shape = RoundedCornerShape(14.dp),
                ) {
                    Text("取消")
                }
                Button(
                    onClick = { onConfirm(editableItems.toList()) },
                    enabled = !isCommitting && editableItems.any { it.title.isNotBlank() },
                    modifier = Modifier
                        .weight(1.5f)
                        .height(48.dp),
                    shape = RoundedCornerShape(14.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) {
                    if (isCommitting) {
                        CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = colors.onAccent)
                    } else {
                        Text(
                            text = if (scheduledCount > 0) "确认写入（排入 $scheduledCount 项日程）" else "仅存为行动待办",
                            color = colors.onAccent,
                        )
                    }
                }
            }
        }
    }
}

private fun bucketCnLabel(bucket: String): String = when (bucket.lowercase()) {
    "morning" -> "上午"
    "afternoon" -> "下午"
    "evening" -> "晚上"
    else -> "稍后"
}
