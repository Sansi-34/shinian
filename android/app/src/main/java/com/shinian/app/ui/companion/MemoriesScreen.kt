package com.shinian.app.ui.companion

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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.ArrowBack
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.DeleteOutline
import androidx.compose.material.icons.outlined.Psychology
import androidx.compose.material.icons.outlined.Refresh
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
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.PersonalMemoryEntity
import com.shinian.app.data.repository.MemoryKind
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianEmptyState
import com.shinian.app.ui.components.ShinianPill
import com.shinian.app.ui.components.ShinianSegmentedControl
import com.shinian.app.ui.theme.ShinianTheme

private enum class MemoryFilter(val label: String) {
    ALL("全部"),
    CANDIDATE("待确认"),
    ACTIVE("已启用"),
    DISABLED("已停用"),
}

@Composable
fun MemoriesScreen(
    viewModel: CompanionViewModel,
    onBack: () -> Unit,
) {
    val settings by viewModel.settings.collectAsStateWithLifecycle()
    val memories by viewModel.memories.collectAsStateWithLifecycle()
    val candidateCount by viewModel.candidateMemoryCount.collectAsStateWithLifecycle()
    val activeCount by viewModel.activeMemoryCount.collectAsStateWithLifecycle()
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val colors = ShinianTheme.colors

    var filter by remember { mutableStateOf(MemoryFilter.ALL) }
    var showCreateDialog by remember { mutableStateOf(false) }
    var deletingMemory by remember { mutableStateOf<PersonalMemoryEntity?>(null) }

    LaunchedEffect(Unit) {
        viewModel.refreshMemories()
    }

    val filtered = remember(memories, filter) {
        when (filter) {
            MemoryFilter.ALL -> memories
            MemoryFilter.CANDIDATE -> memories.filter { it.status == "candidate" }
            MemoryFilter.ACTIVE -> memories.filter { it.status == "active" && it.enabled }
            MemoryFilter.DISABLED -> memories.filter { it.status == "disabled" || (it.status == "active" && !it.enabled) }
        }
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
                Column {
                    Text("个人长期记忆", style = MaterialTheme.typography.titleLarge, color = colors.ink)
                    Text(
                        text = "已启用 $activeCount 条 · 待确认 $candidateCount 条",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.inkTertiary,
                    )
                }
            }

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Box(
                    modifier = Modifier
                        .size(38.dp)
                        .clip(CircleShape)
                        .background(colors.surface)
                        .clickable(enabled = !uiState.isRefreshingMemories) { viewModel.refreshMemories() },
                    contentAlignment = Alignment.Center,
                ) {
                    if (uiState.isRefreshingMemories) {
                        CircularProgressIndicator(modifier = Modifier.size(16.dp), strokeWidth = 2.dp, color = colors.accent)
                    } else {
                        Icon(Icons.Outlined.Refresh, contentDescription = "刷新", tint = colors.inkSecondary, modifier = Modifier.size(18.dp))
                    }
                }
                Box(
                    modifier = Modifier
                        .size(38.dp)
                        .clip(CircleShape)
                        .background(colors.accent)
                        .clickable { showCreateDialog = true },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(Icons.Outlined.Add, contentDescription = "新增记忆", tint = colors.onAccent, modifier = Modifier.size(20.dp))
                }
            }
        }

        LazyColumn(
            modifier = Modifier.fillMaxSize(),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 4.dp, bottom = 56.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // 反馈条
            if (!uiState.notice.isNullOrBlank() || !uiState.error.isNullOrBlank()) {
                item {
                    val isErr = !uiState.error.isNullOrBlank()
                    val msg = uiState.error ?: uiState.notice.orEmpty()
                    ShinianCard(
                        shape = RoundedCornerShape(18.dp),
                        containerColor = if (isErr) colors.dangerSoft else colors.accentSoft,
                        borderColor = (if (isErr) colors.danger else colors.accent).copy(alpha = 0.25f),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                        onClick = { viewModel.clearNoticeAndError() },
                    ) {
                        Text(msg, style = MaterialTheme.typography.bodySmall, color = if (isErr) colors.danger else colors.accent)
                    }
                }
            }

            // 总开关卡
            item {
                ShinianCard(contentPadding = PaddingValues(18.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text("启用长期记忆", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                            Spacer(Modifier.height(3.dp))
                            Text(
                                text = if (settings.longTermMemoryEnabled) {
                                    "开启后，AI 对话与智能日程规划将参考下方「已启用」的个人记忆；待确认候选不会参与生成。"
                                } else {
                                    "已关闭总开关：AI 对话与规划严格不携带任何个人长期记忆。"
                                },
                                style = MaterialTheme.typography.bodySmall,
                                color = colors.inkSecondary,
                            )
                        }
                        Spacer(Modifier.width(12.dp))
                        Switch(
                            checked = settings.longTermMemoryEnabled,
                            onCheckedChange = { viewModel.setLongTermMemoryEnabled(it) },
                        )
                    }
                }
            }

            // 分段筛选
            item {
                ShinianSegmentedControl(
                    options = listOf(
                        MemoryFilter.ALL to "全部",
                        MemoryFilter.CANDIDATE to if (candidateCount > 0) "待确认 $candidateCount" else "待确认",
                        MemoryFilter.ACTIVE to "已启用",
                        MemoryFilter.DISABLED to "已停用",
                    ),
                    selected = filter,
                    onSelect = { filter = it },
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            if (filtered.isEmpty()) {
                item {
                    ShinianCard(contentPadding = PaddingValues(12.dp)) {
                        ShinianEmptyState(
                            icon = Icons.Outlined.Psychology,
                            title = when (filter) {
                                MemoryFilter.CANDIDATE -> "暂无待确认记忆候选"
                                MemoryFilter.ACTIVE -> "还没有已启用的长期记忆"
                                MemoryFilter.DISABLED -> "暂无已停用的记忆"
                                MemoryFilter.ALL -> "你的长期记忆还是空的"
                            },
                            description = "可以点右上角「＋」手动写下长期偏好、阶段目标或原则，或在 AI 对话回复下方点击「记为记忆」提交审阅。",
                            actionLabel = if (filter == MemoryFilter.ALL || filter == MemoryFilter.ACTIVE) "新增一条记忆" else null,
                            onAction = if (filter == MemoryFilter.ALL || filter == MemoryFilter.ACTIVE) {
                                { showCreateDialog = true }
                            } else null,
                        )
                    }
                }
            }

            items(filtered, key = { it.id }) { mem ->
                val isCandidate = mem.status == "candidate"
                val isActive = mem.status == "active" && mem.enabled
                val kindLabel = MemoryKind.fromKey(mem.kind).label

                ShinianCard(
                    contentPadding = PaddingValues(16.dp),
                    borderColor = if (isCandidate) colors.warning.copy(alpha = 0.35f) else null,
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Row(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ShinianPill(
                                text = kindLabel,
                                textColor = colors.accent,
                                backgroundColor = colors.accentSoft,
                            )
                            if (isCandidate) {
                                ShinianPill(
                                    text = "待确认",
                                    textColor = colors.warning,
                                    backgroundColor = colors.warningSoft,
                                )
                            } else if (!isActive) {
                                ShinianPill(
                                    text = "已停用",
                                    textColor = colors.inkTertiary,
                                    backgroundColor = colors.surfaceSecondary,
                                )
                            }
                            if (mem.source == "server") {
                                ShinianPill(
                                    text = "云端同步",
                                    textColor = colors.inkSecondary,
                                    backgroundColor = colors.surfaceSecondary,
                                )
                            }
                        }

                        if (!isCandidate) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Switch(
                                    checked = isActive,
                                    onCheckedChange = { viewModel.toggleMemoryItemEnabled(mem) },
                                )
                                IconButton(
                                    onClick = { deletingMemory = mem },
                                    modifier = Modifier.size(34.dp),
                                ) {
                                    Icon(
                                        imageVector = Icons.Outlined.DeleteOutline,
                                        contentDescription = "删除",
                                        tint = colors.inkTertiary,
                                        modifier = Modifier.size(18.dp),
                                    )
                                }
                            }
                        }
                    }

                    if (!mem.title.isNullOrBlank()) {
                        Spacer(Modifier.height(8.dp))
                        Text(
                            text = mem.title,
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                            color = colors.ink,
                        )
                    }

                    Spacer(Modifier.height(6.dp))
                    Text(
                        text = mem.content,
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (isActive || isCandidate) colors.ink else colors.inkTertiary,
                    )

                    Spacer(Modifier.height(8.dp))
                    Text(
                        text = "更新于 ${DateTimeUtils.formatCnDateTime(mem.updatedAt)}",
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.inkTertiary,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )

                    if (isCandidate) {
                        Spacer(Modifier.height(12.dp))
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            OutlinedButton(
                                onClick = { viewModel.rejectMemoryCandidate(mem) },
                                modifier = Modifier.weight(1f),
                                shape = RoundedCornerShape(12.dp),
                            ) {
                                Icon(Icons.Outlined.Close, contentDescription = null, modifier = Modifier.size(15.dp), tint = colors.danger)
                                Spacer(Modifier.width(4.dp))
                                Text("拒绝", color = colors.danger)
                            }
                            Button(
                                onClick = { viewModel.confirmMemoryCandidate(mem) },
                                modifier = Modifier.weight(1.2f),
                                shape = RoundedCornerShape(12.dp),
                                colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                            ) {
                                Icon(Icons.Outlined.Check, contentDescription = null, modifier = Modifier.size(15.dp), tint = colors.onAccent)
                                Spacer(Modifier.width(4.dp))
                                Text("确认采用", color = colors.onAccent)
                            }
                        }
                    }
                }
            }
        }
    }

    // 新增长期记忆弹窗
    if (showCreateDialog) {
        var selectedKind by remember { mutableStateOf(MemoryKind.PREFERENCE) }
        var titleInput by remember { mutableStateOf("") }
        var contentInput by remember { mutableStateOf("") }

        AlertDialog(
            onDismissRequest = { showCreateDialog = false },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("新增个人长期记忆", color = colors.ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text("选择记忆分类", style = MaterialTheme.typography.labelMedium, color = colors.inkSecondary)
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
                                    .padding(horizontal = 11.dp, vertical = 6.dp),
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
                        value = titleInput,
                        onValueChange = { titleInput = it },
                        label = { Text("简短标题（选填）") },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    OutlinedTextField(
                        value = contentInput,
                        onValueChange = { contentInput = it },
                        label = { Text("记忆内容") },
                        placeholder = { Text("例如：上午 9 点到 11 点适合安排深度编码，不排琐碎会议") },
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
                        viewModel.addManualMemory(selectedKind, titleInput, contentInput)
                        showCreateDialog = false
                    },
                    enabled = contentInput.isNotBlank(),
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) {
                    Text("保存并启用", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { showCreateDialog = false }) {
                    Text("取消", color = colors.inkSecondary)
                }
            },
        )
    }

    // 删除确认弹窗
    deletingMemory?.let { target ->
        AlertDialog(
            onDismissRequest = { deletingMemory = null },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("删除这条记忆？", color = colors.ink) },
            text = {
                Text(
                    text = "删除后将无法恢复：「${target.content.take(80)}」",
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.inkSecondary,
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        viewModel.deleteMemory(target)
                        deletingMemory = null
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.danger),
                ) {
                    Text("确认删除", color = colors.onAccent)
                }
            },
            dismissButton = {
                TextButton(onClick = { deletingMemory = null }) {
                    Text("取消", color = colors.inkSecondary)
                }
            },
        )
    }
}
