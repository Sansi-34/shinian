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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Logout
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.ExpandLess
import androidx.compose.material.icons.outlined.ExpandMore
import androidx.compose.material.icons.outlined.History
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Lan
import androidx.compose.material.icons.outlined.PhonelinkLock
import androidx.compose.material.icons.outlined.Refresh
import androidx.compose.material.icons.outlined.Sync
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AlertDialog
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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianDivider
import com.shinian.app.ui.components.ShinianPill
import com.shinian.app.ui.components.ShinianSectionHeader
import com.shinian.app.ui.components.ShinianSegmentedControl
import com.shinian.app.ui.theme.ShinianTheme

@Composable
fun ServerConfigScreen(
    viewModel: MineViewModel,
    onBack: () -> Unit,
) {
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val stats by viewModel.stats.collectAsStateWithLifecycle()
    val conflicts by viewModel.conflicts.collectAsStateWithLifecycle()
    val outboxItems by viewModel.outboxItems.collectAsStateWithLifecycle()
    val failedOutboxCount by viewModel.failedOutboxCount.collectAsStateWithLifecycle()
    val workspaceArchives by viewModel.workspaceArchives.collectAsStateWithLifecycle()
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = ShinianTheme.colors

    var serverUrlInput by remember { mutableStateOf("") }
    var usernameInput by remember { mutableStateOf("") }
    var passwordInput by remember { mutableStateOf("") }
    var showPassword by remember { mutableStateOf(false) }

    // 0.1.6 一次性设备配对码输入（仅存于内存草稿，提交后立即清空，绝不落盘或打印日志）
    var pairingCodeInput by remember { mutableStateOf("") }
    var deviceNameInput by remember { mutableStateOf("") }

    // 保留旧版手动令牌入口（折叠态，向后兼容）
    var legacyTokenExpanded by remember { mutableStateOf(false) }
    var syncTokenInput by remember { mutableStateOf("") }
    var showSyncToken by remember { mutableStateOf(false) }
    var initialized by remember { mutableStateOf(false) }

    LaunchedEffect(settings.serverUrl, settings.username, settings.deviceName) {
        if (!initialized) {
            serverUrlInput = settings.serverUrl
            usernameInput = settings.username
            deviceNameInput = settings.deviceName.ifBlank { AppPreferences.defaultDeviceName() }
            initialized = true
        }
    }

    val previewNormalized = remember(serverUrlInput) {
        AppPreferences.normalizeServerUrl(serverUrlInput)
    }

    // 首次开启同步或首次手动同步范围确认对话框（明确告知合并存量与删除传播边界）
    if (uiState.pendingFirstSyncAction != null) {
        val scope = uiState.offlineMergeScope
        AlertDialog(
            onDismissRequest = { viewModel.dismissFirstSyncDialog() },
            title = { Text("确认首次同步与合并范围", style = MaterialTheme.typography.titleMedium) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "目标工作空间：${settings.boundWorkspaceId.ifBlank { "首次校验后绑定" }}\n目标服务：${settings.boundServerUrl.ifBlank { settings.serverUrl }}",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.accent,
                    )
                    if (scope != null) {
                        Text(
                            text = "本机当前存量：${scope.captureCount} 条念头 · ${scope.topicCount} 个主题 · ${scope.topicMemberCount} 条主题关联 · ${scope.attemptCount} 项行动 · ${scope.scheduleCount} 项日程（待推送队列 ${scope.pendingOutboxCount} 条）。",
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.ink,
                        )
                    }
                    Text(
                        text = "• 双向增量同步将仅交换白名单业务实体（念头、主题、主题关联、行动、日程），不会上传 AI 密钥、本地偏好或密码。\n• 同步包含双向删除传播；如本机未上传修改与云端冲突，将自动保留本机原文为冲突副本。\n• 若切换了错误工作空间，可随时关闭开关，原有记录不会静默丢失。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = { viewModel.confirmFirstSyncDialog() },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) {
                    Text("确认范围并继续", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { viewModel.dismissFirstSyncDialog() }) {
                    Text("暂不开启")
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
                Text("电脑联动与多端同步", style = MaterialTheme.typography.titleLarge, color = colors.ink)
                Text("0.1.6 工作空间隔离 · 逐条同步回执 · 一次性配对", style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
            }
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 56.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // 同步暂停告警条（401 撤销 / 403 权限不足 / 409 工作空间不匹配 / 响应头缺失）
            if (settings.syncPausedReason.isNotBlank()) {
                item {
                    ShinianCard(
                        shape = RoundedCornerShape(20.dp),
                        containerColor = colors.dangerSoft,
                        borderColor = colors.danger.copy(alpha = 0.35f),
                        contentPadding = PaddingValues(16.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.WarningAmber,
                                contentDescription = null,
                                tint = colors.danger,
                                modifier = Modifier.size(19.dp),
                            )
                            Text(
                                text = "自动同步已安全暂停",
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = colors.danger,
                            )
                        }
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = settings.syncPausedReason,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.ink,
                        )
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = "所有本机记录、待上传队列与上次成功提交游标（#${settings.lastPulledSeq}）均已完整保留，请在核对目标工作空间或重新配对后恢复同步。",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.inkSecondary,
                        )
                    }
                }
            }

            // 结构化连接诊断卡片
            uiState.serverDiagnostic?.let { diag ->
                item {
                    val accent = if (diag.ok) colors.success else colors.danger
                    val bg = if (diag.ok) colors.successSoft else colors.dangerSoft
                    ShinianCard(
                        shape = RoundedCornerShape(20.dp),
                        containerColor = bg,
                        borderColor = accent.copy(alpha = 0.28f),
                        contentPadding = PaddingValues(16.dp),
                        onClick = { viewModel.clearDiagnostic() },
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = if (diag.ok) Icons.Outlined.CheckCircle else Icons.Outlined.ErrorOutline,
                                contentDescription = null,
                                tint = accent,
                                modifier = Modifier.size(18.dp),
                            )
                            Text(
                                text = diag.title,
                                style = MaterialTheme.typography.titleSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = accent,
                            )
                        }
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = diag.detail,
                            style = MaterialTheme.typography.bodySmall,
                            color = colors.ink,
                        )
                        if (diag.resolvedUrl.isNotBlank()) {
                            Spacer(Modifier.height(4.dp))
                            Text(
                                text = "探测基址：${diag.resolvedUrl}",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkSecondary,
                            )
                        }
                        if (!diag.suggestion.isNullOrBlank()) {
                            Spacer(Modifier.height(8.dp))
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(colors.surface.copy(alpha = 0.72f))
                                    .padding(10.dp),
                            ) {
                                Text(
                                    text = "排查建议：${diag.suggestion}",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.ink,
                                )
                            }
                        }
                    }
                }
            }

            // 一般操作反馈条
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

            // 运行模式切换
            item {
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    Text("运行模式", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                    Spacer(Modifier.height(10.dp))
                    ShinianSegmentedControl(
                        options = AppMode.entries.map { it to it.label },
                        selected = settings.appMode,
                        onSelect = { mode ->
                            if (mode == AppMode.OFFLINE) {
                                viewModel.switchToOffline()
                            } else {
                                viewModel.switchToLinked()
                            }
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(10.dp))
                    Text(
                        text = if (settings.appMode == AppMode.OFFLINE) {
                            "独立离线模式：全部记录仅存于本机 Room 数据库，绝不发起联网上传。"
                        } else if (settings.syncEnabled) {
                            "联动 + 双向增量同步模式：写入先原子落本地队列，由独立设备通道按逐条回执与云端交换，在线业务通道与设备同步严格分离。"
                        } else {
                            "联动模式（未开启设备同步）：已登录普通会话可实时读写服务端；开启设备同步前绝不自动上传本机离线存量。"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                    )
                }
            }

            // 区块 1：拾念 Web 服务地址 & 主人会话登录
            item {
                ShinianSectionHeader(
                    title = "1. 拾念 Web 服务与主人会话登录",
                    subtitle = if (settings.isLoggedIn) "已登录" else "未登录",
                )
                Spacer(Modifier.height(8.dp))
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    OutlinedTextField(
                        value = serverUrlInput,
                        onValueChange = { serverUrlInput = it },
                        label = { Text("服务器地址") },
                        placeholder = { Text("http://192.168.1.10:3000 或 https://你的域名") },
                        leadingIcon = { Icon(Icons.Outlined.Lan, contentDescription = null, modifier = Modifier.size(18.dp)) },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                    )
                    if (previewNormalized.isNotBlank() && previewNormalized != serverUrlInput.trim()) {
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = "将自动规范为：$previewNormalized",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.accent,
                        )
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(
                        text = "「测试候选地址」全程使用无凭据临时通道，不会修改现有绑定，也不会向新地址发送旧 Cookie 或同步令牌。",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.inkTertiary,
                    )
                    Spacer(Modifier.height(8.dp))
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf(
                            "局域网示例" to "http://192.168.1.10:3000",
                            "模拟器宿主机" to "http://10.0.2.2:3000",
                            "公网 HTTPS" to "https://",
                        ).forEach { (label, preset) ->
                            Box(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(999.dp))
                                    .background(colors.surfaceSecondary)
                                    .clickable { serverUrlInput = preset }
                                    .padding(horizontal = 10.dp, vertical = 5.dp),
                            ) {
                                Text(label, style = MaterialTheme.typography.labelSmall, color = colors.inkSecondary)
                            }
                        }
                    }

                    Spacer(Modifier.height(10.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        OutlinedButton(
                            onClick = {
                                viewModel.testConnection(serverUrlInput) { resolved ->
                                    serverUrlInput = resolved
                                }
                            },
                            enabled = !uiState.isBusy,
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(14.dp),
                        ) {
                            Text("测试候选地址")
                        }
                        if (settings.isLoggedIn) {
                            OutlinedButton(
                                onClick = { viewModel.checkSession() },
                                enabled = !uiState.isBusy,
                                modifier = Modifier.weight(1f),
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                Text("检查当前会话")
                            }
                        }
                    }

                    Spacer(Modifier.height(14.dp))
                    if (settings.isLoggedIn) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(Icons.Outlined.CheckCircle, contentDescription = null, tint = colors.success, modifier = Modifier.size(18.dp))
                                Column {
                                    Text(
                                        text = "已登录账号：${settings.username}",
                                        style = MaterialTheme.typography.titleSmall,
                                        color = colors.ink,
                                    )
                                    Text(
                                        text = "当前服务：${settings.serverUrl}",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.inkTertiary,
                                    )
                                }
                            }
                            TextButton(onClick = { viewModel.logout() }) {
                                Icon(Icons.AutoMirrored.Outlined.Logout, contentDescription = null, tint = colors.danger, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("退出登录", color = colors.danger)
                            }
                        }
                    } else {
                        OutlinedTextField(
                            value = usernameInput,
                            onValueChange = { usernameInput = it },
                            label = { Text("工作区管理员用户名") },
                            placeholder = { Text("对应 SHINIAN_OWNER_USERNAME") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                        )
                        Spacer(Modifier.height(10.dp))
                        OutlinedTextField(
                            value = passwordInput,
                            onValueChange = { passwordInput = it },
                            label = { Text("工作区密码（至少 12 位）") },
                            placeholder = { Text("对应 SHINIAN_OWNER_PASSWORD") },
                            visualTransformation = if (showPassword) VisualTransformation.None else PasswordVisualTransformation(),
                            trailingIcon = {
                                IconButton(onClick = { showPassword = !showPassword }) {
                                    Icon(
                                        imageVector = if (showPassword) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                        contentDescription = if (showPassword) "隐藏密码" else "显示密码",
                                        tint = colors.inkTertiary,
                                        modifier = Modifier.size(19.dp),
                                    )
                                }
                            },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                        )
                        Spacer(Modifier.height(6.dp))
                        Text(
                            text = "切换不同服务器或账号时，旧工作空间本地记录与未上传草稿会自动隔离归档，绝不串写或丢稿。",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.inkTertiary,
                        )
                        Spacer(Modifier.height(12.dp))
                        Button(
                            onClick = {
                                viewModel.login(serverUrlInput, usernameInput, passwordInput) { resolved ->
                                    if (resolved.isNotBlank()) serverUrlInput = resolved
                                    passwordInput = ""
                                }
                            },
                            enabled = !uiState.isBusy,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(48.dp),
                            shape = RoundedCornerShape(14.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                        ) {
                            if (uiState.isBusy) {
                                CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp, color = colors.onAccent)
                            } else {
                                Text("登录并连接工作区", color = colors.onAccent)
                            }
                        }
                    }
                }
            }

            // 区块 2：0.1.6 一次性设备配对与多端增量同步
            item {
                ShinianSectionHeader(
                    title = "2. 一次性设备配对与双向同步",
                    subtitle = if (settings.boundWorkspaceId.isNotBlank()) "已绑定 ${settings.boundWorkspaceId}" else if (settings.hasSyncToken) "待核验工作空间" else "未绑定",
                )
                Spacer(Modifier.height(8.dp))
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    // 已绑定工作空间信息卡片
                    if (settings.hasSyncToken) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(14.dp))
                                .background(colors.surfaceSecondary)
                                .padding(12.dp),
                        ) {
                            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(
                                        text = "已绑定同步设备：${settings.boundTokenName.ifBlank { settings.deviceName }}",
                                        style = MaterialTheme.typography.labelLarge,
                                        color = colors.ink,
                                    )
                                    ShinianPill(
                                        text = "shinian-sync-v1",
                                        textColor = colors.accent,
                                        backgroundColor = colors.accentSoft,
                                    )
                                }
                                Text(
                                    text = "工作空间：${settings.boundWorkspaceId.ifBlank { "待核验（请点校验连接）" }}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.inkSecondary,
                                )
                                Text(
                                    text = "绑定服务：${settings.boundServerUrl.ifBlank { settings.serverUrl }}",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.inkTertiary,
                                )
                            }
                        }
                        Spacer(Modifier.height(14.dp))
                    }

                    // 主入口：一次性设备配对码
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(Icons.Outlined.PhonelinkLock, contentDescription = null, tint = colors.accent, modifier = Modifier.size(18.dp))
                        Text("一次性设备配对码（推荐）", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                    }
                    Spacer(Modifier.height(6.dp))
                    Text(
                        text = "在电脑端拾念「设置 → 联网与多端同步」生成一次性配对码（如 ABCD-EFGH-JKLM），由已登录管理员会话单次兑换并经独立无 Cookie 状态核验后加密绑定。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = deviceNameInput,
                        onValueChange = { deviceNameInput = it },
                        label = { Text("本机设备名称") },
                        placeholder = { Text("例如：我的安卓手机") },
                        leadingIcon = { Icon(Icons.Outlined.Devices, contentDescription = null, modifier = Modifier.size(18.dp)) },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                    )
                    Spacer(Modifier.height(8.dp))
                    OutlinedTextField(
                        value = pairingCodeInput,
                        onValueChange = { pairingCodeInput = it.uppercase() },
                        label = { Text("输入一次性配对码") },
                        placeholder = { Text("ABCD-EFGH-JKLM") },
                        leadingIcon = { Icon(Icons.Outlined.Key, contentDescription = null, modifier = Modifier.size(18.dp)) },
                        singleLine = true,
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters),
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                    )
                    Spacer(Modifier.height(10.dp))
                    Button(
                        onClick = {
                            viewModel.redeemPairingCode(pairingCodeInput, deviceNameInput) {
                                pairingCodeInput = ""
                            }
                        },
                        enabled = !uiState.isBusy && settings.isLoggedIn && pairingCodeInput.isNotBlank(),
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(46.dp),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                    ) {
                        Text(
                            text = if (settings.isLoggedIn) "兑换配对码并核验工作空间" else "请先在上方登录主人会话",
                            color = colors.onAccent,
                        )
                    }

                    Spacer(Modifier.height(14.dp))
                    ShinianDivider()
                    Spacer(Modifier.height(10.dp))

                    // 保留旧版手动令牌入口（可折叠，向后兼容）
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { legacyTokenExpanded = !legacyTokenExpanded }
                            .padding(vertical = 4.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("旧版手动设备令牌（shn_...）", style = MaterialTheme.typography.labelLarge, color = colors.inkSecondary)
                            Text("保留兼容入口，保存时同样强制核验工作空间与写入权限", style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
                        }
                        Icon(
                            imageVector = if (legacyTokenExpanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                            contentDescription = null,
                            tint = colors.inkTertiary,
                        )
                    }

                    if (legacyTokenExpanded) {
                        Spacer(Modifier.height(8.dp))
                        OutlinedTextField(
                            value = syncTokenInput,
                            onValueChange = { syncTokenInput = it },
                            label = { Text("输入 shn_... 设备同步令牌") },
                            placeholder = { Text("shn_...") },
                            leadingIcon = { Icon(Icons.Outlined.Key, contentDescription = null, modifier = Modifier.size(18.dp)) },
                            visualTransformation = if (showSyncToken) VisualTransformation.None else PasswordVisualTransformation(),
                            trailingIcon = {
                                IconButton(onClick = { showSyncToken = !showSyncToken }) {
                                    Icon(
                                        imageVector = if (showSyncToken) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                        contentDescription = if (showSyncToken) "隐藏" else "显示",
                                        tint = colors.inkTertiary,
                                        modifier = Modifier.size(19.dp),
                                    )
                                }
                            },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth(),
                            shape = RoundedCornerShape(14.dp),
                        )
                        Spacer(Modifier.height(8.dp))
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Button(
                                onClick = {
                                    viewModel.saveSyncToken(syncTokenInput)
                                    syncTokenInput = ""
                                },
                                enabled = !uiState.isBusy && syncTokenInput.isNotBlank(),
                                modifier = Modifier.weight(1f),
                                shape = RoundedCornerShape(14.dp),
                                colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                            ) {
                                Text("核验并加密保存", color = colors.onAccent)
                            }
                            if (settings.hasSyncToken) {
                                OutlinedButton(
                                    onClick = { viewModel.saveSyncToken("") },
                                    enabled = !uiState.isBusy,
                                    modifier = Modifier.weight(1f),
                                    shape = RoundedCornerShape(14.dp),
                                ) {
                                    Text("解除绑定", color = colors.danger)
                                }
                            }
                        }
                    }

                    Spacer(Modifier.height(14.dp))
                    ShinianDivider()
                    Spacer(Modifier.height(12.dp))

                    // 同步总开关与立即同步
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("开启双向增量同步", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                            Text(
                                text = "配对不会自动开启；首次开启需确认合并范围，仅同步白名单实体",
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.inkTertiary,
                            )
                        }
                        Switch(
                            checked = settings.syncEnabled,
                            onCheckedChange = { viewModel.setSyncEnabled(it) },
                        )
                    }

                    Spacer(Modifier.height(12.dp))
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = "本地队列：${stats.pendingSyncCount} 条（含异常待处理 $failedOutboxCount 条）· 游标 #${settings.lastPulledSeq}",
                            style = MaterialTheme.typography.labelMedium,
                            color = colors.inkSecondary,
                        )
                        if (settings.lastSyncAt > 0L) {
                            Text(
                                text = "上次同步：${DateTimeUtils.formatCnDateTime(settings.lastSyncAt)} · ${settings.lastSyncMessage}",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkTertiary,
                            )
                        }
                    }

                    Spacer(Modifier.height(10.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedButton(
                            onClick = { viewModel.testSyncToken() },
                            enabled = !uiState.isBusy && settings.hasSyncToken,
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(14.dp),
                        ) {
                            Text("校验绑定状态")
                        }
                        Button(
                            onClick = { viewModel.syncNow() },
                            enabled = !uiState.isBusy && settings.hasSyncToken && settings.serverUrl.isNotBlank(),
                            modifier = Modifier.weight(1.3f),
                            shape = RoundedCornerShape(14.dp),
                            colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                        ) {
                            Icon(Icons.Outlined.Sync, contentDescription = null, modifier = Modifier.size(16.dp), tint = colors.onAccent)
                            Spacer(Modifier.width(6.dp))
                            Text("立即增量同步", color = colors.onAccent)
                        }
                    }
                }
            }

            // 区块 3：待处理 / 失败同步队列（逐条透明展示状态与原文，失败项可一键重试）
            if (outboxItems.isNotEmpty()) {
                item {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        ShinianSectionHeader(
                            title = "待同步与失败记录（原文已保全）",
                            subtitle = "${outboxItems.size} 条",
                            modifier = Modifier.weight(1f),
                        )
                        if (failedOutboxCount > 0) {
                            TextButton(
                                onClick = { viewModel.retryFailedOutbox() },
                                enabled = !uiState.isBusy,
                            ) {
                                Icon(Icons.Outlined.Refresh, contentDescription = null, tint = colors.accent, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(4.dp))
                                Text("重试失败项 ($failedOutboxCount)", color = colors.accent)
                            }
                        }
                    }
                }
                items(outboxItems.take(20), key = { "${it.entityType}:${it.entityId}:${it.seq}" }) { entry ->
                    val (statusLabel, statusTint, statusBg) = when (entry.status) {
                        "rejected" -> Triple("服务端拒绝", colors.danger, colors.dangerSoft)
                        "dependency_wait" -> Triple("等待父依赖", colors.warning, colors.warningSoft)
                        "retryable" -> Triple("未确认待重试", colors.warning, colors.warningSoft)
                        else -> Triple("待推送", colors.accent, colors.accentSoft)
                    }
                    ShinianCard(contentPadding = PaddingValues(14.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                ShinianPill(text = entry.entityType, textColor = colors.inkSecondary, backgroundColor = colors.surfaceSecondary)
                                ShinianPill(text = statusLabel, textColor = statusTint, backgroundColor = statusBg)
                            }
                            Text(
                                text = "${entry.op} · v${entry.revision}",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkTertiary,
                            )
                        }
                        if (!entry.payloadSnapshot.isNullOrBlank()) {
                            Spacer(Modifier.height(6.dp))
                            Text(
                                text = entry.payloadSnapshot,
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.ink,
                                maxLines = 2,
                            )
                        }
                        if (!entry.failureMessage.isNullOrBlank()) {
                            Spacer(Modifier.height(4.dp))
                            val codePrefix = entry.failureCode?.takeIf { it.isNotBlank() }?.let { "[$it] " }.orEmpty()
                            Text(
                                text = "$codePrefix${entry.failureMessage}",
                                style = MaterialTheme.typography.labelSmall,
                                color = statusTint,
                            )
                        }
                    }
                }
            }

            // 区块 4：同步冲突记录（支持展开直观对比本地未上传原文 vs 云端内容）
            if (conflicts.isNotEmpty()) {
                item {
                    ShinianSectionHeader(
                        title = "同步冲突记录（已完整保全）",
                        subtitle = "${conflicts.size} 条",
                    )
                }
                items(conflicts, key = { it.id }) { item ->
                    var diffExpanded by remember(item.id) { mutableStateOf(false) }
                    ShinianCard(contentPadding = PaddingValues(16.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                ShinianPill(text = item.entityType, textColor = colors.warning, backgroundColor = colors.warningSoft)
                                ShinianPill(text = conflictKindLabel(item.conflictKind), textColor = colors.inkSecondary, backgroundColor = colors.surfaceSecondary)
                            }
                            TextButton(onClick = { viewModel.resolveConflict(item.id) }) {
                                Text("标记已处理", color = colors.accent)
                            }
                        }
                        Text(item.summary, style = MaterialTheme.typography.bodySmall, color = colors.ink)
                        if (!item.relatedInfo.isNullOrBlank()) {
                            Spacer(Modifier.height(4.dp))
                            Text("关联：${item.relatedInfo}", style = MaterialTheme.typography.labelSmall, color = colors.inkSecondary)
                        }
                        Spacer(Modifier.height(6.dp))
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { diffExpanded = !diffExpanded },
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                text = if (diffExpanded) "收起本地 / 云端原文对照" else "展开对比本地未上传原文与云端内容",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.accent,
                            )
                            Icon(
                                imageVector = if (diffExpanded) Icons.Outlined.ExpandLess else Icons.Outlined.ExpandMore,
                                contentDescription = null,
                                tint = colors.accent,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                        if (diffExpanded) {
                            Spacer(Modifier.height(8.dp))
                            if (!item.localSnapshot.isNullOrBlank()) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(colors.warningSoft.copy(alpha = 0.55f))
                                        .padding(10.dp),
                                ) {
                                    Column {
                                        Text("本机未上传原文（v${item.localRevision ?: "?"}）", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = colors.warning)
                                        Spacer(Modifier.height(3.dp))
                                        Text(item.localSnapshot, style = MaterialTheme.typography.bodySmall, color = colors.ink)
                                    }
                                }
                                Spacer(Modifier.height(6.dp))
                            }
                            if (!item.remoteSnapshot.isNullOrBlank()) {
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(colors.surfaceSecondary)
                                        .padding(10.dp),
                                ) {
                                    Column {
                                        Text("云端版本对照（v${item.remoteRevision ?: "?"}）", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = colors.inkSecondary)
                                        Spacer(Modifier.height(3.dp))
                                        Text(item.remoteSnapshot, style = MaterialTheme.typography.bodySmall, color = colors.ink)
                                    }
                                }
                            }
                        }
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = "同步冲突副本已保存为独立念头（ID：${item.conflictCopyId ?: "无"}），随时可查阅复用。",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.inkTertiary,
                        )
                    }
                }
            }

            // 区块 5：已隔离的旧工作空间草稿档案（切换服务器/账号/工作空间后 100% 可取回）
            if (workspaceArchives.isNotEmpty()) {
                item {
                    ShinianSectionHeader(
                        title = "已隔离的旧工作空间草稿",
                        subtitle = "${workspaceArchives.size} 份档案",
                    )
                }
                items(workspaceArchives, key = { it.id }) { archive ->
                    ShinianCard(contentPadding = PaddingValues(16.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                                Icon(Icons.Outlined.History, contentDescription = null, tint = colors.inkSecondary, modifier = Modifier.size(16.dp))
                                Text(
                                    text = DateTimeUtils.formatCnDateTime(archive.archivedAt),
                                    style = MaterialTheme.typography.labelMedium,
                                    color = colors.inkSecondary,
                                )
                            }
                            if (archive.restored) {
                                ShinianPill(text = "已取回", textColor = colors.success, backgroundColor = colors.successSoft)
                            }
                        }
                        Spacer(Modifier.height(6.dp))
                        Text(archive.summary, style = MaterialTheme.typography.bodySmall, color = colors.ink)
                        if (archive.workspaceId.isNotBlank() || archive.serverUrl.isNotBlank()) {
                            Spacer(Modifier.height(3.dp))
                            Text(
                                text = "来源：${archive.serverUrl.ifBlank { "本机离线" }} · ${archive.workspaceId.ifBlank { "未绑定工作空间" }}",
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkTertiary,
                            )
                        }
                        Spacer(Modifier.height(8.dp))
                        OutlinedButton(
                            onClick = { viewModel.restoreWorkspaceArchive(archive.id) },
                            enabled = !uiState.isBusy,
                            shape = RoundedCornerShape(12.dp),
                        ) {
                            Text(if (archive.restored) "再次取回到当前本地库" else "取回草稿到当前本地库")
                        }
                    }
                }
            }
        }
    }
}

private fun conflictKindLabel(kind: String): String = when (kind) {
    "remote-deleted", "pull-remote-delete" -> "云端已删除"
    "remote-missing" -> "云端缺失"
    "business-key" -> "业务键冲突"
    "pull-conflict" -> "拉取并发冲突"
    else -> "内容版本冲突"
}
