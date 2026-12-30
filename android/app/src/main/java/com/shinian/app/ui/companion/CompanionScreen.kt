package com.shinian.app.ui.companion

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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBars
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
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.BookmarkAdd
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.preferences.AiEngineMode
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianMarkdownText
import com.shinian.app.ui.theme.ShinianTheme

@Composable
fun CompanionScreen(
    viewModel: CompanionViewModel,
    onBack: () -> Unit,
    onOpenAiConfig: () -> Unit,
) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val colors = ShinianTheme.colors
    var inputText by remember { mutableStateOf("") }
    val persona = settings.persona
    val quickPrompts = persona.companionTone.quickPrompts

    val aiReady = (settings.aiEngineMode == AiEngineMode.DIRECT_API && settings.isDirectAiConfigured) ||
        (settings.aiEngineMode == AiEngineMode.SERVER_PROXY && settings.appMode == AppMode.LINKED && settings.isLoggedIn)

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background)
            .windowInsetsPadding(WindowInsets.statusBars)
            .imePadding(),
    ) {
        // 顶栏（圆形返回 + 右侧模型 API 配置胶囊）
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
                Column(modifier = Modifier.weight(1f)) {
                    Text("AI 成长伙伴", style = MaterialTheme.typography.titleLarge, color = colors.ink)
                    Text(
                        text = settings.aiSummaryLabel,
                        style = MaterialTheme.typography.labelSmall,
                        color = if (aiReady) colors.inkTertiary else colors.warning,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            Spacer(Modifier.width(8.dp))
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(if (aiReady) colors.surface else colors.accentSoft)
                    .clickable(onClick = onOpenAiConfig)
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.Tune,
                    contentDescription = "配置大模型 API",
                    tint = if (aiReady) colors.inkSecondary else colors.accent,
                    modifier = Modifier.size(16.dp),
                )
                Text(
                    text = if (aiReady) "模型配置" else "配置 API",
                    style = MaterialTheme.typography.labelMedium,
                    color = if (aiReady) colors.ink else colors.accent,
                )
            }
        }

        // 消息区
        LazyColumn(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (uiState.messages.isEmpty()) {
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
                            text = if (persona.nickname.isNotBlank()) "你好，${persona.nickname}" else "随时聊想法、拆行动、做复盘",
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
                                "已连接模型（${settings.aiSummaryLabel}）。涉及写入正式念头或行动时，会先弹出可编辑确认弹窗由你审核。"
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

            items(uiState.messages, key = { it.id }) { msg ->
                val isUser = msg.role == "user"
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
                ) {
                    ShinianCard(
                        shape = RoundedCornerShape(20.dp),
                        containerColor = if (isUser) colors.accent else colors.surface,
                        contentPadding = PaddingValues(14.dp),
                        modifier = Modifier.fillMaxWidth(0.86f),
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
                            Spacer(Modifier.height(10.dp))
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = msg.modelInfo.orEmpty(),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.inkTertiary,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                Row(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(8.dp))
                                        .background(colors.surfaceSecondary)
                                        .clickable { viewModel.openDraftFromReply(msg.text) }
                                        .padding(horizontal = 9.dp, vertical = 5.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Outlined.BookmarkAdd,
                                        contentDescription = null,
                                        tint = colors.accent,
                                        modifier = Modifier.size(13.dp),
                                    )
                                    Text("存为念头/行动", style = MaterialTheme.typography.labelSmall, color = colors.accent)
                                }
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
                            TextButton(onClick = onOpenAiConfig) {
                                Text("去配置大模型 API", color = colors.accent)
                            }
                            val lastUser = uiState.messages.lastOrNull { it.role == "user" }?.text
                            if (!lastUser.isNullOrBlank()) {
                                TextButton(onClick = { viewModel.saveTextDirectlyAsCapture(lastUser) }) {
                                    Text("先存为本地念头", color = colors.ink)
                                }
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

    // 可编辑业务写入确认弹窗（严禁 AI 未经确认静默落盘）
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
