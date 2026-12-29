package com.shinian.app.ui.explore

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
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
import androidx.compose.material.icons.automirrored.outlined.FactCheck
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.Book
import androidx.compose.material.icons.outlined.Clear
import androidx.compose.material.icons.outlined.EditNote
import androidx.compose.material.icons.outlined.FolderOpen
import androidx.compose.material.icons.outlined.Hub
import androidx.compose.material.icons.outlined.Lightbulb
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Restore
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material.icons.outlined.Shuffle
import androidx.compose.material.icons.outlined.TaskAlt
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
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
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.AttemptEntity
import com.shinian.app.data.local.CaptureEntity
import com.shinian.app.data.local.TopicEntity
import com.shinian.app.data.local.TopicMemberEntity
import com.shinian.app.ui.components.ShinianCard
import com.shinian.app.ui.components.ShinianCardHeader
import com.shinian.app.ui.components.ShinianDivider
import com.shinian.app.ui.components.ShinianEmptyState
import com.shinian.app.ui.components.ShinianPill
import com.shinian.app.ui.components.ShinianSectionHeader
import com.shinian.app.ui.components.ShinianSegmentedControl
import com.shinian.app.ui.theme.ShinianTheme
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.sin

private enum class StarKind { TOPIC, THOUGHT, EXPERIENCE }

private data class StarNode(
    val id: String,
    val title: String,
    val subtitle: String,
    val kind: StarKind,
    val normX: Float, // 0..1
    val normY: Float, // 0..1
    val radiusDp: Float,
    val isOrphan: Boolean = false,
)

private data class StarEdge(
    val fromId: String,
    val toId: String,
)

@Composable
fun ExploreScreen(
    viewModel: ExploreViewModel,
    onOpenCaptureDetail: (String) -> Unit,
    onOpenQuickCapture: () -> Unit,
) {
    val uiState by viewModel.uiState.collectAsStateWithLifecycle()
    val data by viewModel.data.collectAsStateWithLifecycle()
    val colors = ShinianTheme.colors

    var showNewTopicDialog by remember { mutableStateOf(false) }
    var editingAttempt by remember { mutableStateOf<AttemptEntity?>(null) }
    var promotingAttempt by remember { mutableStateOf<AttemptEntity?>(null) }
    var quickConvertCapture by remember { mutableStateOf<CaptureEntity?>(null) }
    var linkingCapture by remember { mutableStateOf<CaptureEntity?>(null) }
    var showJournalDialog by remember { mutableStateOf(false) }
    var selectedStarId by remember { mutableStateOf<String?>(null) }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.background)
            .windowInsetsPadding(WindowInsets.statusBars),
        contentPadding = PaddingValues(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 122.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        // 顶部标题与右侧情境主按钮
        item {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 4.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column {
                    Text(
                        text = "探索",
                        style = MaterialTheme.typography.displaySmall,
                        color = colors.ink,
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = "念头 ${data.thoughts.size} · 实践 ${data.attempts.size} · 经验 ${data.experiences.size} · 主题 ${data.topics.size}",
                        style = MaterialTheme.typography.labelMedium,
                        color = colors.inkTertiary,
                    )
                }
                when (uiState.segment) {
                    ExploreSegment.CONSTELLATION -> {
                        Box(
                            modifier = Modifier
                                .size(40.dp)
                                .clip(CircleShape)
                                .background(colors.solid)
                                .clickable { showNewTopicDialog = true },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(Icons.Outlined.Add, contentDescription = "新建主题", tint = colors.onSolid, modifier = Modifier.size(20.dp))
                        }
                    }
                    ExploreSegment.JOURNAL -> {
                        Row(
                            modifier = Modifier
                                .clip(RoundedCornerShape(999.dp))
                                .background(colors.solid)
                                .clickable { showJournalDialog = true }
                                .padding(horizontal = 13.dp, vertical = 9.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Icon(Icons.Outlined.EditNote, contentDescription = null, tint = colors.onSolid, modifier = Modifier.size(16.dp))
                            Text("写日记", style = MaterialTheme.typography.labelMedium, color = colors.onSolid)
                        }
                    }
                    else -> Unit
                }
            }
        }

        // 全局搜索栏（柔和无硬边框胶囊）
        item {
            OutlinedTextField(
                value = uiState.searchQuery,
                onValueChange = { viewModel.updateQuery(it) },
                placeholder = { Text("检索念头、实践、经验或主题…", color = colors.inkTertiary) },
                leadingIcon = {
                    Icon(Icons.Outlined.Search, contentDescription = null, tint = colors.inkTertiary, modifier = Modifier.size(18.dp))
                },
                trailingIcon = {
                    if (uiState.searchQuery.isNotEmpty()) {
                        IconButton(onClick = { viewModel.updateQuery("") }) {
                            Icon(Icons.Outlined.Clear, contentDescription = "清除", tint = colors.inkTertiary, modifier = Modifier.size(16.dp))
                        }
                    }
                },
                singleLine = true,
                shape = RoundedCornerShape(18.dp),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = colors.surface,
                    unfocusedContainerColor = colors.surface,
                    focusedBorderColor = colors.accent.copy(alpha = 0.6f),
                    unfocusedBorderColor = Color.Transparent,
                ),
                modifier = Modifier.fillMaxWidth(),
            )
        }

        // 拾念四视角切换：脉络 / 星图 / 日记 / 沉淀
        item {
            ShinianSegmentedControl(
                options = ExploreSegment.entries.map { it to it.label },
                selected = uiState.segment,
                onSelect = { viewModel.selectSegment(it) },
                modifier = Modifier.fillMaxWidth(),
            )
        }

        if (!uiState.message.isNullOrBlank()) {
            item {
                ShinianCard(
                    shape = RoundedCornerShape(18.dp),
                    containerColor = colors.accentSoft,
                    borderColor = colors.accent.copy(alpha = 0.25f),
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 10.dp),
                    onClick = { viewModel.clearMessage() },
                ) {
                    Text(uiState.message.orEmpty(), style = MaterialTheme.typography.bodySmall, color = colors.accent)
                }
            }
        }

        when (uiState.segment) {
            // ==================== 视角 1：拾念演化脉络 ====================
            ExploreSegment.FLOW -> {
                // 独创：念头 → 实践 → 经验 → 主题 四阶演化漏斗卡
                item {
                    GrowthFlowPipelineCard(
                        thoughtCount = data.thoughts.size,
                        attemptCount = data.attempts.size,
                        experienceCount = data.experiences.size,
                        topicCount = data.topics.size,
                        onSelectStage = { seg -> viewModel.selectSegment(seg) },
                    )
                }

                // 独创：「拾起一条沉睡念头」唤醒轻推卡（让想法自然走向行动）
                if (data.dormantThoughts.isNotEmpty() && uiState.searchQuery.isBlank() && !uiState.showArchivedInFlow) {
                    item {
                        val dormant = data.dormantThoughts[uiState.dormantIndex % data.dormantThoughts.size]
                        DormantThoughtSparkCard(
                            thought = dormant,
                            dormantTotal = data.dormantThoughts.size,
                            onShuffle = { viewModel.nextDormantThought() },
                            onConvertAction = { quickConvertCapture = dormant },
                            onOpenDetail = { onOpenCaptureDetail(dormant.id) },
                        )
                    }
                }

                // 念头清单头（支持切换「活跃念头 / 归档箱」）
                item {
                    ShinianSectionHeader(
                        title = if (uiState.showArchivedInFlow) "归档箱" else "全部念头",
                        subtitle = if (uiState.showArchivedInFlow) "${data.archivedThoughts.size} 条" else "${data.thoughts.size} 条",
                        actionLabel = if (uiState.showArchivedInFlow) "返回活跃" else "归档箱 (${data.archivedThoughts.size})",
                        onActionClick = { viewModel.toggleShowArchived() },
                    )
                }

                val listToShow = if (uiState.showArchivedInFlow) data.archivedThoughts else data.thoughts
                if (listToShow.isEmpty()) {
                    item {
                        ShinianCard(contentPadding = PaddingValues(4.dp)) {
                            ShinianEmptyState(
                                icon = if (uiState.showArchivedInFlow) Icons.Outlined.Archive else Icons.Outlined.Lightbulb,
                                title = if (uiState.showArchivedInFlow) "归档箱是空的" else "还没有记录念头",
                                description = if (uiState.showArchivedInFlow) {
                                    "在念头详情页归档的记录会安静地收存在这里，随时可恢复。"
                                } else {
                                    "随时记下冒出来的微光，再通过实践与经验慢慢沉淀成你的认知网络。"
                                },
                                actionLabel = if (uiState.showArchivedInFlow) null else "记一条念头",
                                onAction = if (uiState.showArchivedInFlow) null else onOpenQuickCapture,
                            )
                        }
                    }
                } else {
                    items(listToShow, key = { it.id }) { item ->
                        val attCount = data.attemptCountByCapture[item.id] ?: 0
                        val topicNames = data.topicTitlesByCapture[item.id].orEmpty()
                        ShinianCard(
                            onClick = { onOpenCaptureDetail(item.id) },
                            contentPadding = PaddingValues(16.dp),
                        ) {
                            Text(
                                text = item.rawText,
                                style = MaterialTheme.typography.bodyMedium,
                                color = if (uiState.showArchivedInFlow) colors.inkSecondary else colors.ink,
                                maxLines = 4,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Spacer(Modifier.height(10.dp))
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Row(
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    modifier = Modifier.weight(1f),
                                ) {
                                    Text(
                                        text = DateTimeUtils.formatCnDateTime(item.createdAt),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = colors.inkTertiary,
                                    )
                                    if (attCount > 0) {
                                        ShinianPill(
                                            text = "已衍生 $attCount 行动",
                                            textColor = colors.toneSage,
                                            backgroundColor = colors.toneSage.copy(alpha = 0.14f),
                                        )
                                    }
                                    topicNames.take(1).forEach { tName ->
                                        ShinianPill(
                                            text = "# $tName",
                                            textColor = colors.accent,
                                            backgroundColor = colors.accentSoft,
                                        )
                                    }
                                }
                                if (uiState.showArchivedInFlow) {
                                    Row(
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(8.dp))
                                            .background(colors.accentSoft)
                                            .clickable { viewModel.restoreCapture(item.id) }
                                            .padding(horizontal = 10.dp, vertical = 5.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    ) {
                                        Icon(Icons.Outlined.Restore, contentDescription = null, tint = colors.accent, modifier = Modifier.size(14.dp))
                                        Text("恢复", style = MaterialTheme.typography.labelSmall, color = colors.accent)
                                    }
                                } else if (data.topics.isNotEmpty() && topicNames.isEmpty()) {
                                    Box(
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(8.dp))
                                            .background(colors.surfaceSecondary)
                                            .clickable { linkingCapture = item }
                                            .padding(horizontal = 9.dp, vertical = 4.dp),
                                    ) {
                                        Text("+ 连主题", style = MaterialTheme.typography.labelSmall, color = colors.inkSecondary)
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // ==================== 视角 2：原生交互式知识星图 ====================
            ExploreSegment.CONSTELLATION -> {
                item {
                    KnowledgeConstellationCard(
                        topics = data.topics,
                        thoughts = data.thoughts,
                        experiences = data.experiences,
                        members = data.topicMembers,
                        onlyOrphans = uiState.constellationOnlyOrphans,
                        selectedNodeId = selectedStarId,
                        onToggleOrphans = { viewModel.toggleConstellationOrphans(it) },
                        onSelectNode = { selectedStarId = it },
                        onOpenCaptureDetail = onOpenCaptureDetail,
                        onRequestLinkCapture = { cap -> linkingCapture = cap },
                    )
                }

                item {
                    ShinianSectionHeader(
                        title = "主题星群",
                        subtitle = "${data.topics.size} 个主题",
                        actionLabel = "+ 新建主题",
                        onActionClick = { showNewTopicDialog = true },
                    )
                }

                if (data.topics.isEmpty()) {
                    item {
                        ShinianCard(contentPadding = PaddingValues(4.dp)) {
                            ShinianEmptyState(
                                icon = Icons.Outlined.FolderOpen,
                                title = "创建第一个主题主星",
                                description = "主题可以把分散的念头、实践与经验串联成一张活的知识网络。",
                                actionLabel = "新建主题",
                                onAction = { showNewTopicDialog = true },
                            )
                        }
                    }
                } else {
                    items(data.topics, key = { it.id }) { topic ->
                        val memberCount = data.topicMembers.count { it.topicId == topic.id }
                        ShinianCard(
                            onClick = { selectedStarId = topic.id },
                            contentPadding = PaddingValues(16.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    modifier = Modifier.weight(1f),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(10.dp)
                                            .clip(CircleShape)
                                            .background(colors.accent),
                                    )
                                    Text(topic.title, style = MaterialTheme.typography.titleMedium, color = colors.ink)
                                }
                                ShinianPill(
                                    text = "$memberCount 条关联",
                                    textColor = colors.inkSecondary,
                                    backgroundColor = colors.surfaceSecondary,
                                )
                            }
                            if (!topic.description.isNullOrBlank()) {
                                Spacer(Modifier.height(6.dp))
                                Text(
                                    text = topic.description.orEmpty(),
                                    style = MaterialTheme.typography.bodySmall,
                                    color = colors.inkSecondary,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
            }

            // ==================== 视角 3：拾念成长时间河日记 ====================
            ExploreSegment.JOURNAL -> {
                item {
                    ShinianCard(
                        onClick = { showJournalDialog = true },
                        contentPadding = PaddingValues(16.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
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
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(colors.accentSoft),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(Icons.Outlined.Book, contentDescription = null, tint = colors.accent, modifier = Modifier.size(19.dp))
                                }
                                Column {
                                    Text("拾念成长时间河", style = MaterialTheme.typography.titleMedium, color = colors.ink)
                                    Text("按日汇聚真实念头、完成实践与日程轨迹", style = MaterialTheme.typography.labelSmall, color = colors.inkTertiary)
                                }
                            }
                            ShinianPill(text = "+ 补写今日", textColor = colors.accent, backgroundColor = colors.accentSoft)
                        }
                    }
                }

                if (data.journalDays.isEmpty()) {
                    item {
                        ShinianCard(contentPadding = PaddingValues(4.dp)) {
                            ShinianEmptyState(
                                icon = Icons.Outlined.Book,
                                title = "时间河正等待第一滴记录",
                                description = "当你记下念头、完成实践或安排日程时，成长日记会自动按日汇聚呈现。",
                                actionLabel = "写今日成长日记",
                                onAction = { showJournalDialog = true },
                            )
                        }
                    }
                } else {
                    items(data.journalDays, key = { it.date.toString() }) { day ->
                        DailyGrowthRiverCard(
                            entry = day,
                            onOpenCaptureDetail = onOpenCaptureDetail,
                        )
                    }
                }
            }

            // ==================== 视角 4：实践记录与经验沉淀 ====================
            ExploreSegment.EXPERIENCE -> {
                if (data.experiences.isNotEmpty()) {
                    item {
                        ShinianSectionHeader(
                            title = "已沉淀经验笔记",
                            subtitle = "${data.experiences.size} 篇",
                        )
                    }
                    items(data.experiences, key = { it.id }) { exp ->
                        ShinianCard(
                            onClick = { onOpenCaptureDetail(exp.id) },
                            contentPadding = PaddingValues(16.dp),
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                ShinianPill(
                                    text = "经验沉淀",
                                    icon = Icons.Outlined.AutoAwesome,
                                    textColor = colors.toneAmber,
                                    backgroundColor = colors.toneAmber.copy(alpha = 0.15f),
                                )
                                Text(
                                    text = DateTimeUtils.formatRelativeTime(exp.updatedAt),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = colors.inkTertiary,
                                )
                            }
                            Spacer(Modifier.height(8.dp))
                            Text(
                                text = exp.rawText,
                                style = MaterialTheme.typography.bodyMedium,
                                color = colors.ink,
                                maxLines = 4,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }

                item {
                    ShinianSectionHeader(
                        title = "实践行动与结果反馈",
                        subtitle = "${data.attempts.size} 项",
                        actionLabel = "+ 记一次实践",
                        onActionClick = onOpenQuickCapture,
                    )
                }

                if (data.attempts.isEmpty()) {
                    item {
                        ShinianCard(contentPadding = PaddingValues(4.dp)) {
                            ShinianEmptyState(
                                icon = Icons.AutoMirrored.Outlined.FactCheck,
                                title = "暂无实践行动记录",
                                description = "从念头拆出行动，完成并填写观察后，可一键沉淀为可复用的经验笔记。",
                                actionLabel = "新建实践",
                                onAction = onOpenQuickCapture,
                            )
                        }
                    }
                } else {
                    items(data.attempts, key = { it.id }) { attempt ->
                        AttemptCard(
                            attempt = attempt,
                            onEdit = { editingAttempt = attempt },
                            onPromoteToExperience = { promotingAttempt = attempt },
                        )
                    }
                }
            }
        }
    }

    // ---------- 弹窗区 ----------

    // 1. 新建主题
    if (showNewTopicDialog) {
        var title by remember { mutableStateOf("") }
        var desc by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { showNewTopicDialog = false },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("新建主题主星", color = colors.ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(
                        value = title,
                        onValueChange = { title = it },
                        label = { Text("主题名称") },
                        placeholder = { Text("例如：嵌入式开发 / 操作系统复习") },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                    )
                    OutlinedTextField(
                        value = desc,
                        onValueChange = { desc = it },
                        label = { Text("探索方向或简介（选填）") },
                        maxLines = 3,
                        shape = RoundedCornerShape(14.dp),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        if (title.isNotBlank()) {
                            viewModel.createTopic(title, desc)
                            showNewTopicDialog = false
                        }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) { Text("创建", color = colors.onAccent) }
            },
            dismissButton = {
                TextButton(onClick = { showNewTopicDialog = false }) { Text("取消", color = colors.inkSecondary) }
            },
        )
    }

    // 2. 沉睡念头快速拆一步行动
    quickConvertCapture?.let { cap ->
        var stepText by remember(cap) { mutableStateOf(cap.rawText.lineSequence().firstOrNull()?.take(70).orEmpty()) }
        AlertDialog(
            onDismissRequest = { quickConvertCapture = null },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("把念头唤醒为第一步行动", color = colors.ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "原念头：${cap.rawText.take(90)}",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkTertiary,
                    )
                    OutlinedTextField(
                        value = stepText,
                        onValueChange = { stepText = it },
                        label = { Text("最小可执行步骤") },
                        minLines = 2,
                        shape = RoundedCornerShape(14.dp),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        if (stepText.isNotBlank()) {
                            viewModel.convertCaptureToAttempt(cap.id, stepText) { _ ->
                                viewModel.nextDormantThought()
                            }
                            quickConvertCapture = null
                        }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) { Text("创建行动", color = colors.onAccent) }
            },
            dismissButton = {
                TextButton(onClick = { quickConvertCapture = null }) { Text("取消", color = colors.inkSecondary) }
            },
        )
    }

    // 3. 给念头关联主题（点亮星图连线）
    linkingCapture?.let { cap ->
        AlertDialog(
            onDismissRequest = { linkingCapture = null },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("连入主题星群", color = colors.ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = cap.rawText.take(80),
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (data.topics.isEmpty()) {
                        Text("暂无主题，请先在「星图」新建一个主题。", style = MaterialTheme.typography.bodySmall, color = colors.inkTertiary)
                    } else {
                        data.topics.forEach { topic ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(colors.surfaceSecondary)
                                    .clickable {
                                        viewModel.linkCaptureToTopic(topic.id, cap.id, topic.title)
                                        linkingCapture = null
                                    }
                                    .padding(horizontal = 14.dp, vertical = 11.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(Icons.Outlined.Link, contentDescription = null, tint = colors.accent, modifier = Modifier.size(16.dp))
                                Text(topic.title, style = MaterialTheme.typography.titleSmall, color = colors.ink)
                            }
                        }
                    }
                }
            },
            confirmButton = {},
            dismissButton = {
                TextButton(onClick = { linkingCapture = null }) { Text("关闭", color = colors.inkSecondary) }
            },
        )
    }

    // 4. 写今日成长日记
    if (showJournalDialog) {
        var journalText by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { showJournalDialog = false },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("记录今日成长日记", color = colors.ink) },
            text = {
                OutlinedTextField(
                    value = journalText,
                    onValueChange = { journalText = it },
                    placeholder = { Text("今天最有感触的突破、踩过的坑或明天想保持的节奏…") },
                    minLines = 4,
                    maxLines = 8,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                Button(
                    onClick = {
                        if (journalText.isNotBlank()) {
                            viewModel.writeTodayJournalEntry(journalText)
                            showJournalDialog = false
                        }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) { Text("存入时间河", color = colors.onAccent) }
            },
            dismissButton = {
                TextButton(onClick = { showJournalDialog = false }) { Text("取消", color = colors.inkSecondary) }
            },
        )
    }

    // 5. 实践一键沉淀为经验笔记
    promotingAttempt?.let { att ->
        var expTitle by remember(att) { mutableStateOf(att.step.take(50)) }
        var expSummary by remember(att) { mutableStateOf(att.resultText.orEmpty()) }
        AlertDialog(
            onDismissRequest = { promotingAttempt = null },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("沉淀为经验笔记", color = colors.ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(
                        text = "将这次真实实践与观察提炼成可复用的经验，未来遇到同类问题可快速检索。",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkSecondary,
                    )
                    OutlinedTextField(
                        value = expTitle,
                        onValueChange = { expTitle = it },
                        label = { Text("经验标题 / 适用场景") },
                        singleLine = true,
                        shape = RoundedCornerShape(14.dp),
                    )
                    OutlinedTextField(
                        value = expSummary,
                        onValueChange = { expSummary = it },
                        label = { Text("关键方法与结论") },
                        minLines = 3,
                        shape = RoundedCornerShape(14.dp),
                    )
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        viewModel.promoteAttemptToExperience(expTitle, expSummary, att.topicId)
                        promotingAttempt = null
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) { Text("确认沉淀", color = colors.onAccent) }
            },
            dismissButton = {
                TextButton(onClick = { promotingAttempt = null }) { Text("取消", color = colors.inkSecondary) }
            },
        )
    }

    // 6. 更新实践状态与结果反馈
    editingAttempt?.let { attempt ->
        var nextState by remember(attempt) { mutableStateOf(attempt.state) }
        var resultText by remember(attempt) { mutableStateOf(attempt.resultText.orEmpty()) }
        var outcome by remember(attempt) { mutableStateOf(attempt.outcome ?: "success") }

        AlertDialog(
            onDismissRequest = { editingAttempt = null },
            containerColor = colors.surface,
            shape = RoundedCornerShape(24.dp),
            title = { Text("更新实践状态与结果", color = colors.ink) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(attempt.step, style = MaterialTheme.typography.titleSmall, color = colors.ink)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("todo" to "待办", "in_progress" to "进行中", "done" to "已完成", "cancelled" to "放弃")
                            .forEach { (key, label) ->
                                Box(
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(8.dp))
                                        .background(if (nextState == key) colors.accent else colors.surfaceSecondary)
                                        .clickable { nextState = key }
                                        .padding(horizontal = 9.dp, vertical = 5.dp),
                                ) {
                                    Text(
                                        text = label,
                                        style = MaterialTheme.typography.labelSmall,
                                        color = if (nextState == key) colors.onAccent else colors.inkSecondary,
                                    )
                                }
                            }
                    }
                    OutlinedTextField(
                        value = resultText,
                        onValueChange = { resultText = it },
                        label = { Text("观察与结果反馈（选填）") },
                        minLines = 2,
                        maxLines = 4,
                        shape = RoundedCornerShape(14.dp),
                    )
                    if (resultText.isNotBlank() || nextState == "done") {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            listOf("success" to "成功", "partial" to "部分达成", "failure" to "失败", "undetermined" to "未判定")
                                .forEach { (key, label) ->
                                    Box(
                                        modifier = Modifier
                                            .clip(RoundedCornerShape(8.dp))
                                            .background(if (outcome == key) colors.accentSoft else colors.surfaceSecondary)
                                            .clickable { outcome = key }
                                            .padding(horizontal = 8.dp, vertical = 5.dp),
                                    ) {
                                        Text(
                                            text = label,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = if (outcome == key) colors.accent else colors.inkSecondary,
                                        )
                                    }
                                }
                        }
                    }
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        viewModel.updateAttemptOutcome(
                            attemptId = attempt.id,
                            state = nextState,
                            resultText = resultText.ifBlank { null },
                            outcome = if (resultText.isNotBlank() || nextState == "done") outcome else null,
                        )
                        editingAttempt = null
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
                ) { Text("保存", color = colors.onAccent) }
            },
            dismissButton = {
                TextButton(onClick = { editingAttempt = null }) { Text("取消", color = colors.inkSecondary) }
            },
        )
    }
}

/**
 * 拾念独创：四阶成长演化漏斗卡（念头 → 实践 → 经验 → 主题）。
 */
@Composable
private fun GrowthFlowPipelineCard(
    thoughtCount: Int,
    attemptCount: Int,
    experienceCount: Int,
    topicCount: Int,
    onSelectStage: (ExploreSegment) -> Unit,
) {
    val colors = ShinianTheme.colors
    ShinianCard(contentPadding = PaddingValues(18.dp)) {
        ShinianCardHeader(
            icon = Icons.Outlined.Hub,
            title = "思考演化脉络",
            meta = "念头 → 实践 → 经验 → 主题",
        )
        Spacer(Modifier.height(14.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            PipelineStageCell("念头", thoughtCount, colors.accent, Modifier.weight(1f)) {
                onSelectStage(ExploreSegment.FLOW)
            }
            PipelineStageCell("实践", attemptCount, colors.toneSage, Modifier.weight(1f)) {
                onSelectStage(ExploreSegment.EXPERIENCE)
            }
            PipelineStageCell("经验", experienceCount, colors.toneAmber, Modifier.weight(1f)) {
                onSelectStage(ExploreSegment.EXPERIENCE)
            }
            PipelineStageCell("主题", topicCount, colors.toneSlate, Modifier.weight(1f)) {
                onSelectStage(ExploreSegment.CONSTELLATION)
            }
        }
    }
}

@Composable
private fun PipelineStageCell(
    label: String,
    count: Int,
    accent: Color,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val colors = ShinianTheme.colors
    Column(
        modifier = modifier
            .clip(RoundedCornerShape(16.dp))
            .background(colors.surfaceSecondary)
            .clickable(onClick = onClick)
            .padding(vertical = 11.dp, horizontal = 6.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Box(
            modifier = Modifier
                .width(18.dp)
                .height(3.dp)
                .clip(RoundedCornerShape(999.dp))
                .background(accent),
        )
        Spacer(Modifier.height(8.dp))
        Text(
            text = "$count",
            style = MaterialTheme.typography.titleLarge,
            fontWeight = FontWeight.Bold,
            color = colors.ink,
        )
        Spacer(Modifier.height(2.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = colors.inkTertiary,
        )
    }
}

/**
 * 拾念独创：「拾起一条沉睡念头」唤醒卡，让想法自然走向第一步行动。
 */
@Composable
private fun DormantThoughtSparkCard(
    thought: CaptureEntity,
    dormantTotal: Int,
    onShuffle: () -> Unit,
    onConvertAction: () -> Unit,
    onOpenDetail: () -> Unit,
) {
    val colors = ShinianTheme.colors
    ShinianCard(
        contentPadding = PaddingValues(18.dp),
        onClick = onOpenDetail,
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(colors.toneAmber),
                )
                Text(
                    text = "拾起一条沉睡念头 · 待迈出第一步 ($dormantTotal)",
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.inkSecondary,
                )
            }
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(colors.surfaceSecondary)
                    .clickable(onClick = onShuffle)
                    .padding(horizontal = 9.dp, vertical = 4.dp),
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(Icons.Outlined.Shuffle, contentDescription = "换一条", tint = colors.inkSecondary, modifier = Modifier.size(13.dp))
                    Text("换一条", style = MaterialTheme.typography.labelSmall, color = colors.inkSecondary)
                }
            }
        }
        Spacer(Modifier.height(10.dp))
        Text(
            text = thought.rawText,
            style = MaterialTheme.typography.bodyMedium,
            color = colors.ink,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
        )
        Spacer(Modifier.height(12.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = "记于 ${DateTimeUtils.formatRelativeTime(thought.createdAt)}",
                style = MaterialTheme.typography.labelSmall,
                color = colors.inkTertiary,
            )
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(999.dp))
                    .background(colors.solid)
                    .clickable(onClick = onConvertAction)
                    .padding(horizontal = 13.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                Icon(Icons.Outlined.TaskAlt, contentDescription = null, tint = colors.onSolid, modifier = Modifier.size(14.dp))
                Text("拆成行动", style = MaterialTheme.typography.labelMedium, color = colors.onSolid)
            }
        }
    }
}

/**
 * 拾念独创：纯原生 Jetpack Compose Canvas 交互式「知识星图」（100% 真实 Room 关联数据）。
 */
@Composable
private fun KnowledgeConstellationCard(
    topics: List<TopicEntity>,
    thoughts: List<CaptureEntity>,
    experiences: List<CaptureEntity>,
    members: List<TopicMemberEntity>,
    onlyOrphans: Boolean,
    selectedNodeId: String?,
    onToggleOrphans: (Boolean) -> Unit,
    onSelectNode: (String?) -> Unit,
    onOpenCaptureDetail: (String) -> Unit,
    onRequestLinkCapture: (CaptureEntity) -> Unit,
) {
    val colors = ShinianTheme.colors

    // 基于真实数据库实体计算星图节点与连线坐标（确定性几何布局，无随机闪烁）
    val linkedCaptureIds = remember(members) { members.map { it.captureId }.toSet() }
    val allCaptures = remember(thoughts, experiences) { (thoughts + experiences).take(18) }

    val (nodes, edges) = remember(topics, allCaptures, members, onlyOrphans) {
        val nodeList = mutableListOf<StarNode>()
        val edgeList = mutableListOf<StarEdge>()

        val visibleTopics = if (onlyOrphans) emptyList() else topics.take(6)
        val topicCenters = mutableMapOf<String, Pair<Float, Float>>()

        visibleTopics.forEachIndexed { idx, topic ->
            val angle = (2.0 * PI * idx / visibleTopics.size.coerceAtLeast(1)) - PI / 2
            val ringR = if (visibleTopics.size == 1) 0f else 0.23f
            val cx = (0.5f + ringR * cos(angle).toFloat()).coerceIn(0.18f, 0.82f)
            val cy = (0.48f + ringR * sin(angle).toFloat()).coerceIn(0.22f, 0.78f)
            topicCenters[topic.id] = cx to cy
            nodeList.add(
                StarNode(
                    id = topic.id,
                    title = topic.title,
                    subtitle = topic.description?.take(60) ?: "主题星群 · 点选查看关联念头",
                    kind = StarKind.TOPIC,
                    normX = cx,
                    normY = cy,
                    radiusDp = 12f,
                )
            )
        }

        val membersByCapture = members.groupBy { it.captureId }
        val filteredCaptures = if (onlyOrphans) {
            allCaptures.filter { it.id !in linkedCaptureIds }
        } else {
            allCaptures
        }

        var orphanIdx = 0
        filteredCaptures.forEachIndexed { i, cap ->
            val attachedTopicId = membersByCapture[cap.id]?.firstOrNull { it.topicId in topicCenters }?.topicId
            val isOrphan = cap.id !in linkedCaptureIds
            val (nx, ny) = if (attachedTopicId != null && !onlyOrphans) {
                val (tcx, tcy) = topicCenters[attachedTopicId]!!
                val a = (i * 1.45) + 0.4
                val r = 0.14f + (i % 2) * 0.045f
                (tcx + r * cos(a).toFloat()).coerceIn(0.09f, 0.91f) to
                    (tcy + r * sin(a).toFloat()).coerceIn(0.12f, 0.88f)
            } else {
                val count = filteredCaptures.size.coerceAtLeast(1)
                val a = (2.0 * PI * orphanIdx / count) + 0.35
                orphanIdx++
                val r = if (visibleTopics.isEmpty()) 0.30f else 0.39f
                (0.5f + r * cos(a).toFloat()).coerceIn(0.1f, 0.9f) to
                    (0.5f + r * sin(a).toFloat()).coerceIn(0.14f, 0.86f)
            }

            nodeList.add(
                StarNode(
                    id = cap.id,
                    title = cap.rawText.lineSequence().firstOrNull()?.take(28).orEmpty(),
                    subtitle = cap.rawText,
                    kind = if (cap.kind == "experience") StarKind.EXPERIENCE else StarKind.THOUGHT,
                    normX = nx,
                    normY = ny,
                    radiusDp = if (cap.kind == "experience") 8.5f else 7f,
                    isOrphan = isOrphan,
                )
            )
            if (attachedTopicId != null && !onlyOrphans) {
                edgeList.add(StarEdge(attachedTopicId, cap.id))
            }
        }
        nodeList to edgeList
    }

    val selectedNode = nodes.firstOrNull { it.id == selectedNodeId } ?: nodes.firstOrNull()
    val captureById = remember(allCaptures) { allCaptures.associateBy { it.id } }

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
                Icon(Icons.Outlined.Hub, contentDescription = null, tint = colors.accent, modifier = Modifier.size(16.dp))
                Text("知识星图", style = MaterialTheme.typography.titleMedium, color = colors.ink)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                StarFilterPill("全部星域", !onlyOrphans) { onToggleOrphans(false) }
                StarFilterPill("孤立念头", onlyOrphans) { onToggleOrphans(true) }
            }
        }
        Spacer(Modifier.height(10.dp))

        // 交互式星图画布
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(250.dp)
                .clip(RoundedCornerShape(18.dp))
                .background(if (colors.isDark) Color(0xFF07080A) else colors.backgroundElevated),
        ) {
            if (nodes.isEmpty()) {
                Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text(
                        text = if (onlyOrphans) "太棒了，所有念头都已连入主题星群" else "记录念头或创建主题后，星图将自动生长",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.inkTertiary,
                    )
                }
            } else {
                Canvas(
                    modifier = Modifier
                        .fillMaxSize()
                        .pointerInput(nodes) {
                            detectTapGestures { tapOffset ->
                                val w = size.width.toFloat().coerceAtLeast(1f)
                                val h = size.height.toFloat().coerceAtLeast(1f)
                                val hit = nodes.minByOrNull { n ->
                                    hypot(tapOffset.x - n.normX * w, tapOffset.y - n.normY * h)
                                }
                                if (hit != null) {
                                    val dist = hypot(tapOffset.x - hit.normX * w, tapOffset.y - hit.normY * h)
                                    if (dist <= 90f) {
                                        onSelectNode(hit.id)
                                    }
                                }
                            }
                        },
                ) {
                    val w = size.width
                    val h = size.height
                    val nodeMap = nodes.associateBy { it.id }

                    // 背景微弱同心星轨
                    val center = Offset(w * 0.5f, h * 0.5f)
                    listOf(0.22f, 0.39f).forEach { frac ->
                        drawCircle(
                            color = colors.border,
                            radius = minOf(w, h) * frac,
                            center = center,
                            style = Stroke(
                                width = 1f,
                                pathEffect = PathEffect.dashPathEffect(floatArrayOf(6f, 8f), 0f),
                            ),
                        )
                    }

                    // 真实关联连线
                    edges.forEach { e ->
                        val a = nodeMap[e.fromId] ?: return@forEach
                        val b = nodeMap[e.toId] ?: return@forEach
                        val highlighted = selectedNode?.id == e.fromId || selectedNode?.id == e.toId
                        drawLine(
                            color = if (highlighted) colors.accent.copy(alpha = 0.72f) else colors.borderStrong,
                            start = Offset(a.normX * w, a.normY * h),
                            end = Offset(b.normX * w, b.normY * h),
                            strokeWidth = if (highlighted) 2.5f else 1.2f,
                        )
                    }

                    // 绘制每个真实节点
                    nodes.forEach { node ->
                        val pos = Offset(node.normX * w, node.normY * h)
                        val isSelected = selectedNode?.id == node.id
                        val nodeColor = when (node.kind) {
                            StarKind.TOPIC -> colors.accent
                            StarKind.EXPERIENCE -> colors.toneAmber
                            StarKind.THOUGHT -> if (node.isOrphan) colors.inkSecondary else colors.toneSage
                        }
                        val baseR = node.radiusDp.dp.toPx()

                        if (isSelected || node.kind == StarKind.TOPIC) {
                            drawCircle(
                                color = nodeColor.copy(alpha = if (isSelected) 0.26f else 0.14f),
                                radius = baseR * if (isSelected) 2.1f else 1.65f,
                                center = pos,
                            )
                        }
                        drawCircle(
                            color = nodeColor,
                            radius = if (isSelected) baseR * 1.2f else baseR,
                            center = pos,
                        )
                        if (isSelected) {
                            drawCircle(
                                color = colors.onAccent.copy(alpha = 0.85f),
                                radius = baseR * 0.42f,
                                center = pos,
                            )
                        }
                    }
                }

                // 星图左下角极简图例
                Row(
                    modifier = Modifier
                        .align(Alignment.BottomStart)
                        .padding(10.dp),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    LegendDot("主题", colors.accent)
                    LegendDot("已关联", colors.toneSage)
                    LegendDot("经验", colors.toneAmber)
                    LegendDot("孤立", colors.inkSecondary)
                }
            }
        }

        // 选中星体节点的交互信息浮条
        if (selectedNode != null) {
            Spacer(Modifier.height(12.dp))
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(colors.surfaceSecondary)
                    .clickable {
                        if (selectedNode.kind != StarKind.TOPIC) {
                            onOpenCaptureDetail(selectedNode.id)
                        }
                    }
                    .padding(12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = when (selectedNode.kind) {
                            StarKind.TOPIC -> "主题主星 · ${selectedNode.title}"
                            StarKind.EXPERIENCE -> "经验星体 · ${selectedNode.title}"
                            StarKind.THOUGHT -> selectedNode.title
                        },
                        style = MaterialTheme.typography.titleSmall,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Spacer(Modifier.height(2.dp))
                    Text(
                        text = selectedNode.subtitle,
                        style = MaterialTheme.typography.labelSmall,
                        color = colors.inkTertiary,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                val capObj = captureById[selectedNode.id]
                if (capObj != null && topics.isNotEmpty() && selectedNode.isOrphan) {
                    Spacer(Modifier.width(8.dp))
                    Box(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(colors.accent)
                            .clickable { onRequestLinkCapture(capObj) }
                            .padding(horizontal = 10.dp, vertical = 6.dp),
                    ) {
                        Text("连主题", style = MaterialTheme.typography.labelSmall, color = colors.onAccent)
                    }
                }
            }
        }
    }
}

@Composable
private fun StarFilterPill(label: String, selected: Boolean, onClick: () -> Unit) {
    val colors = ShinianTheme.colors
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(999.dp))
            .background(if (selected) colors.solid else colors.surfaceSecondary)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 4.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = if (selected) colors.onSolid else colors.inkSecondary,
        )
    }
}

@Composable
private fun LegendDot(label: String, color: Color) {
    val colors = ShinianTheme.colors
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        Box(modifier = Modifier.size(6.dp).clip(CircleShape).background(color))
        Text(label, style = MaterialTheme.typography.labelSmall.copy(fontSize = 10.sp), color = colors.inkTertiary)
    }
}

@Composable
private fun DailyGrowthRiverCard(
    entry: DailyGrowthEntry,
    onOpenCaptureDetail: (String) -> Unit,
) {
    val colors = ShinianTheme.colors
    ShinianCard(contentPadding = PaddingValues(18.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(entry.dateLabel, style = MaterialTheme.typography.titleLarge, color = colors.ink)
                Text(entry.weekday, style = MaterialTheme.typography.labelMedium, color = colors.inkTertiary)
            }
            Text(
                text = listOfNotNull(
                    entry.thoughts.takeIf { it.isNotEmpty() }?.let { "${it.size} 念头" },
                    entry.doneAttempts.takeIf { it.isNotEmpty() }?.let { "${it.size} 完成" },
                    entry.schedules.takeIf { it.isNotEmpty() }?.let { "${it.size} 日程" },
                ).joinToString(" · "),
                style = MaterialTheme.typography.labelSmall,
                color = colors.accent,
            )
        }

        if (entry.doneAttempts.isNotEmpty()) {
            Spacer(Modifier.height(10.dp))
            entry.doneAttempts.take(3).forEach { att ->
                Row(
                    modifier = Modifier.padding(vertical = 3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    Box(modifier = Modifier.size(6.dp).clip(CircleShape).background(colors.success))
                    Text(
                        text = "已完成：${att.step}",
                        style = MaterialTheme.typography.bodySmall,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        if (entry.thoughts.isNotEmpty()) {
            Spacer(Modifier.height(8.dp))
            ShinianDivider()
            Spacer(Modifier.height(6.dp))
            entry.thoughts.take(3).forEachIndexed { idx, cap ->
                Text(
                    text = cap.rawText,
                    style = MaterialTheme.typography.bodyMedium,
                    color = colors.inkSecondary,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { onOpenCaptureDetail(cap.id) }
                        .padding(vertical = 5.dp),
                )
                if (idx < entry.thoughts.take(3).lastIndex) ShinianDivider()
            }
        }
    }
}

@Composable
private fun AttemptCard(
    attempt: AttemptEntity,
    onEdit: () -> Unit,
    onPromoteToExperience: () -> Unit,
) {
    val colors = ShinianTheme.colors
    val stateLabel = when (attempt.state) {
        "in_progress" -> "进行中"
        "done" -> "已完成"
        "interrupted" -> "已中断"
        "cancelled" -> "已放弃"
        else -> "待办"
    }
    val stateColor = when (attempt.state) {
        "done" -> colors.success
        "in_progress" -> colors.info
        "interrupted" -> colors.warning
        "cancelled" -> colors.inkTertiary
        else -> colors.accent
    }
    ShinianCard(onClick = onEdit, contentPadding = PaddingValues(16.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ShinianPill(
                text = stateLabel,
                textColor = stateColor,
                backgroundColor = stateColor.copy(alpha = 0.14f),
            )
            if (!attempt.outcome.isNullOrBlank()) {
                val outLabel = when (attempt.outcome) {
                    "success" -> "成功"
                    "partial" -> "部分达成"
                    "failure" -> "失败"
                    else -> "未判定"
                }
                ShinianPill(
                    text = outLabel,
                    textColor = colors.inkSecondary,
                    backgroundColor = colors.surfaceSecondary,
                )
            }
        }
        Spacer(Modifier.height(8.dp))
        Text(text = attempt.step, style = MaterialTheme.typography.titleSmall, color = colors.ink)
        if (!attempt.resultText.isNullOrBlank()) {
            Spacer(Modifier.height(6.dp))
            Text(
                text = attempt.resultText.orEmpty(),
                style = MaterialTheme.typography.bodySmall,
                color = colors.inkSecondary,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Spacer(Modifier.height(10.dp))
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = DateTimeUtils.formatRelativeTime(attempt.updatedAt),
                style = MaterialTheme.typography.labelSmall,
                color = colors.inkTertiary,
            )
            if (attempt.state == "done" || !attempt.resultText.isNullOrBlank()) {
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(colors.toneAmber.copy(alpha = 0.14f))
                        .clickable(onClick = onPromoteToExperience)
                        .padding(horizontal = 10.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(Icons.Outlined.AutoAwesome, contentDescription = null, tint = colors.toneAmber, modifier = Modifier.size(13.dp))
                    Text("沉淀为经验", style = MaterialTheme.typography.labelSmall, color = colors.toneAmber)
                }
            }
        }
    }
}
