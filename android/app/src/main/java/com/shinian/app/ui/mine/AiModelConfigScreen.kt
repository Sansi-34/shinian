package com.shinian.app.ui.mine

import androidx.compose.foundation.background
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
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.CloudUpload
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.preferences.AiEngineMode
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.preferences.VoiceEngineMode
import com.shinian.app.core.voice.STT_PROVIDER_PRESETS
import com.shinian.app.data.repository.AI_PROVIDER_PRESETS
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianPill
import com.shinian.app.ui.components.ShinianSectionHeader
import com.shinian.app.ui.components.ShinianSegmentedControl
import com.shinian.app.ui.theme.ShinianTheme

@Composable
fun AiModelConfigScreen(
    viewModel: MineViewModel,
    onBack: () -> Unit,
    onOpenServerConfig: () -> Unit,
) {
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = ShinianTheme.colors

    var engineMode by remember { mutableStateOf(AiEngineMode.DIRECT_API) }
    var configName by remember { mutableStateOf("") }
    var apiBaseUrl by remember { mutableStateOf("") }
    var modelId by remember { mutableStateOf("") }
    var apiKeyInput by remember { mutableStateOf("") }
    var showApiKey by remember { mutableStateOf(false) }
    var injectLocalContext by remember { mutableStateOf(true) }
    var voiceMode by remember { mutableStateOf(VoiceEngineMode.AUTO) }
    var sttBaseUrl by remember { mutableStateOf("") }
    var sttModelId by remember { mutableStateOf("FunAudioLLM/SenseVoiceSmall") }
    var sttApiKeyInput by remember { mutableStateOf("") }
    var showSttKey by remember { mutableStateOf(false) }
    var initialized by remember { mutableStateOf(false) }

    LaunchedEffect(settings.aiEngineMode, settings.aiApiBaseUrl, settings.aiModelId, settings.aiConfigName, settings.voiceEngineMode, settings.sttApiBaseUrl, settings.sttModelId) {
        if (!initialized) {
            engineMode = settings.aiEngineMode
            configName = settings.aiConfigName
            apiBaseUrl = settings.aiApiBaseUrl
            modelId = settings.aiModelId
            injectLocalContext = settings.aiInjectLocalContext
            voiceMode = settings.voiceEngineMode
            sttBaseUrl = settings.sttApiBaseUrl
            sttModelId = settings.sttModelId
            initialized = true
        }
    }

    val isLinkedServer = settings.appMode == AppMode.LINKED && settings.isLoggedIn
    LaunchedEffect(isLinkedServer) {
        if (isLinkedServer) {
            viewModel.loadServerAiSettings()
        }
    }

    val normalizedPreview = remember(apiBaseUrl) {
        AppPreferences.normalizeAiApiBaseUrl(apiBaseUrl)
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
                Text("AI 模型与 API 配置", style = MaterialTheme.typography.titleLarge, color = colors.ink)
                Text("支持自定义 OpenAI 兼容 API 网址 · Keystore 加密存储", style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
            }
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 56.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // 反馈提示条
            if (!uiState.aiFeedback.isNullOrBlank()) {
                item {
                    val fg = if (uiState.isAiError) colors.danger else colors.success
                    val bg = if (uiState.isAiError) colors.dangerSoft else colors.successSoft
                    ShinianCard(
                        shape = RoundedCornerShape(18.dp),
                        containerColor = bg,
                        borderColor = fg.copy(alpha = 0.25f),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 12.dp),
                        onClick = { viewModel.clearAiFeedback() },
                    ) {
                        Text(uiState.aiFeedback.orEmpty(), style = MaterialTheme.typography.bodySmall, color = fg)
                    }
                }
            }

            // 1. 选择 AI 调用方式：手机直连自定义 API / 复用拾念服务端 AI
            item {
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    Text("AI 引擎来源", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                    Spacer(Modifier.height(10.dp))
                    ShinianSegmentedControl(
                        options = AiEngineMode.entries.map { it to it.label },
                        selected = engineMode,
                        onSelect = { engineMode = it },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = if (engineMode == AiEngineMode.DIRECT_API) {
                            "手机直接连接你自己的大模型 API（DeepSeek、OpenAI、通义千问、硅基流动、OneAPI 中转或局域网 Ollama），无需电脑开机也能随时对话与复盘。"
                        } else {
                            "通过已连接的拾念服务端发起 AI 对话，统一复用电脑端已配置的模型与服务端长期记忆。"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                    )
                }
            }

            if (engineMode == AiEngineMode.DIRECT_API) {
                // 2. 常用厂商快捷预设
                item {
                    ShinianSectionHeader(title = "快速填入常用接口")
                    Spacer(Modifier.height(8.dp))
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        AI_PROVIDER_PRESETS.forEach { preset ->
                            val isSelected = apiBaseUrl.trim().equals(preset.baseUrl, ignoreCase = true)
                            Box(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(if (isSelected) colors.solid else colors.surface)
                                    .clickable {
                                        configName = preset.label
                                        apiBaseUrl = preset.baseUrl
                                        modelId = preset.defaultModel
                                    }
                                    .padding(horizontal = 14.dp, vertical = 8.dp),
                            ) {
                                Text(
                                    text = preset.label,
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                                    color = if (isSelected) colors.onSolid else colors.inkSecondary,
                                )
                            }
                        }
                    }
                }

                // 3. 自定义 API 网址、API Key 与 Model ID 表单
                item {
                    ShinianCard(contentPadding = PaddingValues(18.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("大模型接口参数", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                            if (settings.hasAiApiKey) {
                                ShinianPill(
                                    text = "密钥已加密保存",
                                    textColor = colors.success,
                                    backgroundColor = colors.successSoft,
                                )
                            }
                        }
                        Spacer(Modifier.height(12.dp))

                        OutlinedTextField(
                            value = configName,
                            onValueChange = { configName = it },
                            label = { Text("配置备注名（选填）") },
                            placeholder = { Text("例如：DeepSeek / 个人中转站") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                        )
                        Spacer(Modifier.height(10.dp))

                        OutlinedTextField(
                            value = apiBaseUrl,
                            onValueChange = { apiBaseUrl = it },
                            label = { Text("API 网址（Base URL）") },
                            placeholder = { Text("https://api.deepseek.com/v1") },
                            leadingIcon = { Icon(Icons.Outlined.Link, contentDescription = null, modifier = Modifier.size(18.dp)) },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                        )
                        if (normalizedPreview.isNotBlank()) {
                            Spacer(Modifier.height(4.dp))
                            Text(
                                text = "对话接口：${normalizedPreview}/chat/completions",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkTertiary,
                            )
                        }
                        Spacer(Modifier.height(10.dp))

                        OutlinedTextField(
                            value = apiKeyInput,
                            onValueChange = { apiKeyInput = it },
                            label = {
                                Text(
                                    if (settings.hasAiApiKey) "API Key（留空保持已加密密钥）" else "API Key（sk-...，本地 Ollama 可留空）"
                                )
                            },
                            placeholder = { Text("sk-...") },
                            leadingIcon = { Icon(Icons.Outlined.Key, contentDescription = null, modifier = Modifier.size(18.dp)) },
                            visualTransformation = if (showApiKey) VisualTransformation.None else PasswordVisualTransformation(),
                            trailingIcon = {
                                IconButton(onClick = { showApiKey = !showApiKey }) {
                                    Icon(
                                        imageVector = if (showApiKey) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                        contentDescription = if (showApiKey) "隐藏" else "显示",
                                        tint = colors.inkTertiary,
                                        modifier = Modifier.size(19.dp),
                                    )
                                }
                            },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                        )
                        Spacer(Modifier.height(10.dp))

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            OutlinedTextField(
                                value = modelId,
                                onValueChange = { modelId = it },
                                label = { Text("模型名称（Model ID）") },
                                placeholder = { Text("deepseek-chat / gpt-4o-mini") },
                                leadingIcon = { Icon(Icons.Outlined.Memory, contentDescription = null, modifier = Modifier.size(18.dp)) },
                                singleLine = true,
                                modifier = Modifier.weight(1f),
                                shape = RoundedCornerShape(14.dp),
                            )
                            OutlinedButton(
                                onClick = {
                                    viewModel.discoverAiModels(apiBaseUrl, apiKeyInput.ifBlank { null })
                                },
                                enabled = !uiState.isDiscoveringModels && apiBaseUrl.isNotBlank(),
                                shape = RoundedCornerShape(14.dp),
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 14.dp),
                            ) {
                                if (uiState.isDiscoveringModels) {
                                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                                } else {
                                    Icon(Icons.Outlined.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                                    Spacer(Modifier.width(4.dp))
                                    Text("拉取")
                                }
                            }
                        }

                        // 拉取到的真实模型快选芯片
                        if (uiState.discoveredModels.isNotEmpty()) {
                            Spacer(Modifier.height(10.dp))
                            Text(
                                text = "已发现模型（点击填入）：",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkTertiary,
                            )
                            Spacer(Modifier.height(6.dp))
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                uiState.discoveredModels.take(24).forEach { m ->
                                    val selected = modelId.trim() == m
                                    Box(
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(10.dp))
                                            .background(if (selected) colors.accent else colors.surfaceSecondary)
                                            .clickable { modelId = m }
                                            .padding(horizontal = 10.dp, vertical = 6.dp),
                                    ) {
                                        Text(
                                            text = m,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = if (selected) colors.onAccent else colors.ink,
                                        )
                                    }
                                }
                            }
                        }

                        Spacer(Modifier.height(14.dp))
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text("对话时携带本机成长上下文", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                                Text(
                                    text = "附带近期念头、待办与今日日程摘要，方便复盘与安排",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.inkTertiary,
                                )
                            }
                            Switch(checked = injectLocalContext, onCheckedChange = { injectLocalContext = it })
                        }

                        Spacer(Modifier.height(16.dp))
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            OutlinedButton(
                                onClick = {
                                    viewModel.testAiConnection(
                                        baseUrl = apiBaseUrl,
                                        modelId = modelId,
                                        apiKeyInput = apiKeyInput.ifBlank { null },
                                    )
                                },
                                enabled = !uiState.isTestingAi && apiBaseUrl.isNotBlank() && modelId.isNotBlank(),
                                modifier = Modifier
                                    .weight(1f)
                                    .height(48.dp),
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                if (uiState.isTestingAi) {
                                    CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp)
                                } else {
                                    Text("测试连接")
                                }
                            }
                            Button(
                                onClick = {
                                    viewModel.saveAiConfig(
                                        engineMode = AiEngineMode.DIRECT_API,
                                        configName = configName,
                                        baseUrl = apiBaseUrl,
                                        modelId = modelId,
                                        apiKeyInput = apiKeyInput.ifBlank { null },
                                        injectLocalContext = injectLocalContext,
                                        onSaved = { apiKeyInput = "" },
                                    )
                                },
                                enabled = !uiState.isTestingAi,
                                modifier = Modifier
                                    .weight(1.2f)
                                    .height(48.dp),
                                shape = RoundedCornerShape(14.dp),
                                colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                            ) {
                                Text("加密保存配置", color = colors.onAccent)
                            }
                        }

                        // 若已连接拾念服务端，额外支持一键同步保存到电脑端 /api/settings/ai
                        if (isLinkedServer && apiBaseUrl.isNotBlank() && modelId.isNotBlank()) {
                            Spacer(Modifier.height(10.dp))
                            OutlinedButton(
                                onClick = {
                                    viewModel.syncAiConfigToServer(
                                        configName = configName,
                                        baseUrl = apiBaseUrl,
                                        modelId = modelId,
                                        apiKeyInput = apiKeyInput.ifBlank { null },
                                    )
                                },
                                enabled = !uiState.isTestingAi,
                                modifier = Modifier.fillMaxWidth(),
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                Icon(Icons.Outlined.CloudUpload, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("同步此模型配置到拾念服务端")
                            }
                        }
                    }
                }
            } else {
                // 复用拾念服务端 AI 模式面板
                item {
                    ShinianCard(contentPadding = PaddingValues(18.dp)) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(Icons.Outlined.AutoAwesome, contentDescription = null, tint = colors.accent, modifier = Modifier.size(20.dp))
                            Text("拾念服务端 AI 状态", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                        }
                        Spacer(Modifier.height(10.dp))
                        if (!isLinkedServer) {
                            Text(
                                text = "你尚未登录拾念服务端。可以先前往「电脑联动与多端同步」完成登录，或切换回上方「手机直连 API」直接填写自己的大模型接口网址。",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.inkSecondary,
                            )
                            Spacer(Modifier.height(12.dp))
                            Button(
                                onClick = onOpenServerConfig,
                                modifier = Modifier.fillMaxWidth(),
                                shape = RoundedCornerShape(14.dp),
                                colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                            ) {
                                Text("去连接拾念服务端", color = colors.onAccent)
                            }
                        } else {
                            val srv = uiState.serverAiSettings
                            Text(
                                text = if (srv?.configured == true) {
                                    "服务端已配置模型：${srv.name.orEmpty()} (${srv.modelId.orEmpty()})\n接口：${srv.baseUrl.orEmpty()}"
                                } else {
                                    "已连接拾念服务端（${settings.serverUrl}），当前服务端尚未配置 AI 模型。你可切到「手机直连 API」填写后一键同步至服务端。"
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.inkSecondary,
                            )
                            Spacer(Modifier.height(14.dp))
                            Button(
                                onClick = {
                                    viewModel.saveAiConfig(
                                        engineMode = AiEngineMode.SERVER_PROXY,
                                        configName = configName,
                                        baseUrl = apiBaseUrl,
                                        modelId = modelId,
                                        apiKeyInput = null,
                                        injectLocalContext = injectLocalContext,
                                    )
                                },
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(48.dp),
                                shape = RoundedCornerShape(14.dp),
                                colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                            ) {
                                Text("确认使用拾念服务端 AI", color = colors.onAccent)
                            }
                        }
                    }
                }
            }

            // 语音速记与转写（STT）独立配置卡片 —— 解决无 Google 服务国产机无法语音输入的问题
            item {
                ShinianSectionHeader(
                    title = "语音速记与转写（STT）",
                    subtitle = if (settings.isCloudSttReady) "云端高精已就绪" else "智能自动",
                )
                Spacer(Modifier.height(8.dp))
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(Icons.Outlined.Mic, contentDescription = null, tint = colors.accent, modifier = Modifier.size(19.dp))
                        Text("语音识别引擎", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(
                        text = "若国产手机缺少 Google 系统语音组件，推荐配置「硅基流动 SenseVoice」或 OpenAI Whisper，即可直接用麦克风高精度录音转文字（带标点，无需系统语音服务）。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                    )
                    Spacer(Modifier.height(12.dp))
                    ShinianSegmentedControl(
                        options = VoiceEngineMode.entries.map { it to it.label },
                        selected = voiceMode,
                        onSelect = { voiceMode = it },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(12.dp))

                    // 语音转写快捷预设
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        STT_PROVIDER_PRESETS.forEach { preset ->
                            val selected = sttBaseUrl.trim().equals(preset.baseUrl, true) && sttModelId.trim() == preset.modelId
                            Box(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(if (selected) colors.solid else colors.surfaceSecondary)
                                    .clickable {
                                        sttBaseUrl = preset.baseUrl
                                        sttModelId = preset.modelId
                                        if (voiceMode == VoiceEngineMode.SYSTEM_SPEECH) {
                                            voiceMode = VoiceEngineMode.AUTO
                                        }
                                    }
                                    .padding(horizontal = 12.dp, vertical = 7.dp),
                            ) {
                                Text(
                                    text = preset.label,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (selected) colors.onSolid else colors.inkSecondary,
                                )
                            }
                        }
                    }

                    Spacer(Modifier.height(12.dp))
                    OutlinedTextField(
                        value = sttBaseUrl,
                        onValueChange = { sttBaseUrl = it },
                        label = { Text("语音转写 API 网址（留空则复用上方模型网址）") },
                        placeholder = { Text("https://api.siliconflow.cn/v1") },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = sttModelId,
                        onValueChange = { sttModelId = it },
                        label = { Text("语音转写模型（Model ID）") },
                        placeholder = { Text("FunAudioLLM/SenseVoiceSmall 或 whisper-1") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = sttApiKeyInput,
                        onValueChange = { sttApiKeyInput = it },
                        label = {
                            Text(
                                if (settings.hasSttApiKey) "语音 API Key（留空保持已加密密钥）"
                                else "语音 API Key（留空则自动复用上方对话 Key）"
                            )
                        },
                        placeholder = { Text("sk-...") },
                        visualTransformation = if (showSttKey) VisualTransformation.None else PasswordVisualTransformation(),
                        trailingIcon = {
                            IconButton(onClick = { showSttKey = !showSttKey }) {
                                Icon(
                                    imageVector = if (showSttKey) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                    contentDescription = if (showSttKey) "隐藏" else "显示",
                                    tint = colors.inkTertiary,
                                    modifier = Modifier.size(19.dp),
                                )
                            }
                        },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                    )
                    Spacer(Modifier.height(12.dp))
                    Button(
                        onClick = {
                            viewModel.saveVoiceSttConfig(
                                mode = voiceMode,
                                baseUrl = sttBaseUrl,
                                modelId = sttModelId,
                                apiKeyInput = sttApiKeyInput.ifBlank { null },
                                onSaved = { sttApiKeyInput = "" },
                            )
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(46.dp),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                    ) {
                        Text("保存语音速记配置", color = colors.onAccent)
                    }
                }
            }
        }
    }
}
