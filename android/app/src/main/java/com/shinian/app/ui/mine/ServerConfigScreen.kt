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
import androidx.compose.material.icons.outlined.ErrorOutline
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Lan
import androidx.compose.material.icons.outlined.Sync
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
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.preferences.AppMode
import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.ui.components.ShinianCard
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
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = ShinianTheme.colors

    var serverUrlInput by remember { mutableStateOf("") }
    var usernameInput by remember { mutableStateOf("") }
    var passwordInput by remember { mutableStateOf("") }
    var showPassword by remember { mutableStateOf(false) }
    var syncTokenInput by remember { mutableStateOf("") }
    var showSyncToken by remember { mutableStateOf(false) }
    var initialized by remember { mutableStateOf(false) }

    LaunchedEffect(settings.serverUrl, settings.username) {
        if (!initialized) {
            serverUrlInput = settings.serverUrl
            usernameInput = settings.username
            initialized = true
        }
    }

    val previewNormalized = remember(serverUrlInput) {
        AppPreferences.normalizeServerUrl(serverUrlInput)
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
                Text("自动地址容错 · 实时分步诊断", style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
            }
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 56.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            // 结构化连接诊断卡片（成功绿 / 失败红，展示实际请求地址与解决步骤）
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
                                text = "实际请求基址：${diag.resolvedUrl}",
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

            // 模式切换：独立离线 / 联动模式（修复之前点联动会弹回离线的 Bug）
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
                            "独立离线模式：无需服务器，全部记录保存在本机数据库，绝不发起联网上传。"
                        } else {
                            "联动模式：连接你自部署或局域网中的拾念 Web 服务（普通登录会话与同步令牌严格隔离存储）。"
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                    )
                }
            }

            // 区块 1：拾念 Web 服务地址 & 普通会话登录
            item {
                ShinianSectionHeader(
                    title = "1. 拾念 Web 服务与会话登录",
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
                    Spacer(Modifier.height(8.dp))
                    // 常用地址模板胶囊，避免手动拼错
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
                            Text("测试并诊断")
                        }
                        if (settings.isLoggedIn) {
                            OutlinedButton(
                                onClick = { viewModel.checkSession() },
                                enabled = !uiState.isBusy,
                                modifier = Modifier.weight(1f),
                                shape = RoundedCornerShape(14.dp),
                            ) {
                                Text("检查会话")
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
                                Text(
                                    text = "已登录账号：${settings.username}",
                                    style = MaterialTheme.typography.titleSmall,
                                    color = colors.ink,
                                )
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
                            text = "登录失败不会清空密码，可点右侧眼睛核对字符。若电脑端开启了局域网访问，请确保已将当前 IP 加入 SHINIAN_ALLOWED_HOSTS。",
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

            // 区块 2：多端增量同步（独立 sync 设备令牌）
            item {
                ShinianSectionHeader(
                    title = "2. 多端增量同步（独立设备令牌）",
                    subtitle = if (settings.hasSyncToken) "已加密保存" else "未配置",
                )
                Spacer(Modifier.height(8.dp))
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    Text(
                        text = "同步通道严格独立于普通登录会话：请在电脑端拾念「设置 → 联网与 Agent 接入」中配对具有「设备复制（sync）+ 读写」权限的 shn_... 令牌。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                    )
                    Spacer(Modifier.height(10.dp))
                    OutlinedTextField(
                        value = syncTokenInput,
                        onValueChange = { syncTokenInput = it },
                        label = { Text(if (settings.hasSyncToken) "更新同步设备令牌（留空保持已加密令牌）" else "输入 shn_... 设备同步令牌") },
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
                    Spacer(Modifier.height(10.dp))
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
                            Text("加密保存", color = colors.onAccent)
                        }
                        OutlinedButton(
                            onClick = { viewModel.testSyncToken() },
                            enabled = !uiState.isBusy && settings.hasSyncToken,
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(14.dp),
                        ) {
                            Text("测试令牌")
                        }
                    }

                    Spacer(Modifier.height(14.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("开启双向增量同步", style = MaterialTheme.typography.titleSmall, color = colors.ink)
                            Text(
                                text = "未开启前绝不自动上传本地数据；仅同步白名单实体",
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
                    Column {
                        Text(
                            text = "本地待推送：${stats.pendingSyncCount} 条 · 游标 #${settings.lastPulledSeq}",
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
                    Button(
                        onClick = { viewModel.syncNow() },
                        enabled = !uiState.isBusy && settings.hasSyncToken && settings.serverUrl.isNotBlank(),
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(14.dp),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                    ) {
                        Icon(Icons.Outlined.Sync, contentDescription = null, modifier = Modifier.size(16.dp), tint = colors.onAccent)
                        Spacer(Modifier.width(6.dp))
                        Text("立即执行双向增量同步", color = colors.onAccent)
                    }
                }
            }

            // 未解决同步冲突列表
            if (conflicts.isNotEmpty()) {
                item {
                    ShinianSectionHeader(
                        title = "同步冲突记录（已保全副本）",
                        subtitle = "${conflicts.size} 条",
                    )
                }
                items(conflicts, key = { it.id }) { item ->
                    ShinianCard(contentPadding = PaddingValues(16.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ShinianPill(text = item.entityType, textColor = colors.warning, backgroundColor = colors.warningSoft)
                            TextButton(onClick = { viewModel.resolveConflict(item.id) }) {
                                Text("标记已处理", color = colors.accent)
                            }
                        }
                        Text(item.summary, style = MaterialTheme.typography.bodySmall, color = colors.ink)
                        Spacer(Modifier.height(4.dp))
                        Text(
                            text = "本地副本已保存为独立念头（ID：${item.conflictCopyId ?: "无"}），未丢失任何文字。",
                            style = MaterialTheme.typography.labelSmall,
                            color = colors.inkTertiary,
                        )
                    }
                }
            }
        }
    }
}
