package com.shinian.app.ui.components

import android.Manifest
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.FactCheck
import androidx.compose.material.icons.outlined.AutoAwesome
import androidx.compose.material.icons.outlined.CameraAlt
import androidx.compose.material.icons.outlined.Check
import androidx.compose.material.icons.outlined.Close
import androidx.compose.material.icons.outlined.Event
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material.icons.outlined.Link
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.NoteAlt
import androidx.compose.material.icons.outlined.Stop
import androidx.compose.material.icons.outlined.Tag
import androidx.compose.material.icons.outlined.TaskAlt
import androidx.compose.material.icons.outlined.Tune
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.shinian.app.AppContainer
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.core.vision.VisionExtractMode
import com.shinian.app.core.voice.VoicePhase
import com.shinian.app.core.voice.VoiceUiState
import com.shinian.app.data.repository.RecurrenceType
import com.shinian.app.data.repository.ScheduleCategory
import com.shinian.app.data.repository.ScheduleConflictException
import com.shinian.app.ui.theme.ShinianTheme
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

enum class QuickCaptureMode(val label: String, val icon: ImageVector) {
    THOUGHT("文字速记", Icons.Outlined.NoteAlt),
    TASK("快速任务", Icons.Outlined.TaskAlt),
    SCHEDULE("快速日程", Icons.Outlined.Event),
    PRACTICE("实践结果", Icons.AutoMirrored.Outlined.FactCheck),
    LINK("保存链接", Icons.Outlined.Link),
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun QuickCaptureSheet(
    container: AppContainer,
    initialSharedText: String? = null,
    initialSharedImageUri: Uri? = null,
    autoStartVoice: Boolean = false,
    onDismiss: () -> Unit,
    onSaved: (String) -> Unit,
    onOpenVoiceSettings: () -> Unit = {},
) {
    val colors = ShinianTheme.colors
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val focusRequester = remember { FocusRequester() }
    val voiceEngine = container.voiceCaptureEngine
    val voiceState by voiceEngine.state.collectAsStateWithLifecycle()
    val topics by container.captureRepository.observeActiveTopics()
        .collectAsStateWithLifecycle(initialValue = emptyList())
    val settings by container.authRepository.settingsFlow
        .collectAsStateWithLifecycle(initialValue = com.shinian.app.core.preferences.UserSettings())

    DisposableEffect(Unit) {
        onDispose { voiceEngine.cancel() }
    }

    val initialIsLink = remember(initialSharedText) {
        val t = initialSharedText?.trim().orEmpty()
        t.startsWith("http://") || t.startsWith("https://")
    }

    val preferredMode = remember(settings.persona.defaultCaptureKey) {
        when (settings.persona.defaultCaptureKey) {
            "task" -> QuickCaptureMode.TASK
            "schedule" -> QuickCaptureMode.SCHEDULE
            "practice" -> QuickCaptureMode.PRACTICE
            "link" -> QuickCaptureMode.LINK
            else -> QuickCaptureMode.THOUGHT
        }
    }

    var mode by remember(initialSharedText, preferredMode) {
        mutableStateOf(if (initialIsLink) QuickCaptureMode.LINK else preferredMode)
    }
    var mainText by remember(initialSharedText) {
        mutableStateOf(if (initialIsLink) "" else initialSharedText.orEmpty())
    }
    var secondaryText by remember(initialSharedText) {
        mutableStateOf(if (initialIsLink) initialSharedText.orEmpty() else "")
    }
    var selectedTopicId by remember { mutableStateOf<String?>(null) }

    // 任务优先级与时段
    var taskPriority by remember { mutableStateOf("P1") }
    var taskBucket by remember { mutableStateOf("上午") }

    // 实践结果结论
    var outcome by remember { mutableStateOf("success") }

    // 快速日程字段
    var scheduleCategory by remember { mutableStateOf(ScheduleCategory.STUDY) }
    var scheduleDate by remember { mutableStateOf(DateTimeUtils.toDateKey(DateTimeUtils.todayDate())) }
    var startHm by remember { mutableStateOf("14:00") }
    var endHm by remember { mutableStateOf("15:00") }

    var isSubmitting by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var overlapWarning by remember { mutableStateOf<ScheduleConflictException?>(null) }

    // 2B 视觉速记：拍照 / 相册选图 / 系统分享图片状态
    var attachedBitmap by remember { mutableStateOf<Bitmap?>(null) }
    var isAnalyzingImage by remember { mutableStateOf(false) }
    var visionStatusHint by remember { mutableStateOf<String?>(null) }

    val cameraPreviewLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.TakePicturePreview()
    ) { bmp ->
        if (bmp != null) {
            attachedBitmap = bmp
            visionStatusHint = "已拍摄图片，点击下方按钮即可提炼为念头或识别日程"
            errorMsg = null
        }
    }

    val imagePickerLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.GetContent()
    ) { uri ->
        if (uri != null) {
            scope.launch {
                container.visionCaptureEngine.loadBitmapFromUri(uri)
                    .onSuccess { bmp ->
                        attachedBitmap = bmp
                        visionStatusHint = "已载入图片，可一键提炼文字要点或识别课表/活动日程"
                        errorMsg = null
                    }
                    .onFailure { err -> errorMsg = err.message ?: "读取图片失败" }
            }
        }
    }

    LaunchedEffect(initialSharedImageUri) {
        if (initialSharedImageUri != null) {
            container.visionCaptureEngine.loadBitmapFromUri(initialSharedImageUri)
                .onSuccess { bmp ->
                    attachedBitmap = bmp
                    visionStatusHint = "已接收系统分享图片，点击下方按钮即可识别"
                }
                .onFailure { err -> errorMsg = err.message ?: "读取分享图片失败" }
        }
    }

    fun runVisionExtract(extractMode: VisionExtractMode) {
        val bmp = attachedBitmap ?: return
        if (isAnalyzingImage) return
        scope.launch {
            isAnalyzingImage = true
            errorMsg = null
            visionStatusHint = if (extractMode == VisionExtractMode.SCHEDULE_EVENT) {
                "正在识别图片中的日程时间与地点…"
            } else {
                "正在提炼图片中的文字与核心要点…"
            }
            val res = container.visionCaptureEngine.extractFromBitmap(
                bitmap = bmp,
                mode = extractMode,
                extraHint = mainText,
            )
            isAnalyzingImage = false
            res.onSuccess { extracted ->
                val sch = extracted.schedule
                if (extractMode == VisionExtractMode.SCHEDULE_EVENT && sch != null) {
                    mode = QuickCaptureMode.SCHEDULE
                    mainText = sch.title
                    scheduleDate = sch.dateKey
                    startHm = sch.startHm
                    endHm = sch.endHm
                    scheduleCategory = sch.category
                    secondaryText = sch.note
                    visionStatusHint = "已识别日程并预填下方表单，核对无误即可保存"
                } else {
                    if (mode == QuickCaptureMode.SCHEDULE) mode = QuickCaptureMode.THOUGHT
                    mainText = if (mainText.isBlank()) extracted.summaryText else "$mainText\n\n${extracted.summaryText}"
                    visionStatusHint = "已提炼图片要点并填入正文，可编辑后保存"
                }
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            }.onFailure { err ->
                visionStatusHint = null
                errorMsg = err.message ?: "图片识别失败"
            }
        }
    }

    fun startVoiceFlow() {
        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
        voiceEngine.startListening { recognized ->
            if (recognized.isNotBlank()) {
                mainText = if (mainText.isBlank()) recognized else "$mainText\n$recognized"
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
            }
        }
    }

    // 动态申请麦克风权限，通过后自动立即开录（无需点两次）
    val micPermissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            startVoiceFlow()
        } else {
            errorMsg = "未授予麦克风权限，无法进行语音速记。请在系统设置中允许拾念访问麦克风。"
        }
    }

    fun triggerVoiceCapture() {
        if (voiceState.isActive) {
            voiceEngine.stopAndTranscribe()
            return
        }
        errorMsg = null
        voiceEngine.clearError()
        val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        if (granted) {
            startVoiceFlow()
        } else {
            micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
        }
    }

    // 打开面板后自动聚焦主输入框；若由桌面/图标「语音速记」直达则自动开麦听写
    LaunchedEffect(autoStartVoice) {
        delay(140)
        if (autoStartVoice) {
            triggerVoiceCapture()
        } else {
            runCatching { focusRequester.requestFocus() }
        }
    }

    fun submit(confirmOverlap: Boolean = false) {
        if (isSubmitting) return
        scope.launch {
            isSubmitting = true
            errorMsg = null
            val result: Result<String> = when (mode) {
                QuickCaptureMode.THOUGHT -> {
                    container.captureRepository.createCapture(mainText, topicId = selectedTopicId)
                        .map { "念头已记下" }
                }
                QuickCaptureMode.TASK -> {
                    val step = if (mainText.trim().startsWith("[") || mainText.trim().startsWith("【")) {
                        mainText.trim()
                    } else {
                        "[$taskBucket · $taskPriority] ${mainText.trim()}"
                    }
                    container.captureRepository.createAttempt(
                        step = step,
                        state = "todo",
                        topicId = selectedTopicId,
                    ).map { "行动任务已创建" }
                }
                QuickCaptureMode.SCHEDULE -> {
                    val date = DateTimeUtils.parseDateKey(scheduleDate)
                    if (date == null) {
                        Result.failure(IllegalArgumentException("日期格式应为 YYYY-MM-DD"))
                    } else {
                        container.scheduleRepository.createStandaloneSchedule(
                            title = mainText,
                            category = scheduleCategory,
                            date = date,
                            startHm = startHm,
                            endHm = endHm,
                            note = secondaryText.ifBlank { null },
                            recurrenceType = RecurrenceType.NONE,
                            confirmOverlap = confirmOverlap,
                        ).map { "快速日程已排入" }
                    }
                }
                QuickCaptureMode.PRACTICE -> {
                    container.captureRepository.createAttempt(
                        step = mainText,
                        state = "done",
                        resultText = secondaryText.ifBlank { null },
                        outcome = outcome,
                        topicId = selectedTopicId,
                    ).map { "实践结果已沉淀" }
                }
                QuickCaptureMode.LINK -> {
                    val url = secondaryText.trim()
                    if (!url.startsWith("http://") && !url.startsWith("https://")) {
                        Result.failure(IllegalArgumentException("请输入以 http:// 或 https:// 开头的网页链接"))
                    } else {
                        val content = buildString {
                            if (mainText.isNotBlank()) {
                                appendLine(mainText.trim())
                                appendLine()
                            }
                            append("链接：$url")
                        }
                        container.captureRepository.createCapture(content, topicId = selectedTopicId)
                            .map { "网页链接已收藏为念头" }
                    }
                }
            }
            isSubmitting = false
            result.onSuccess { msg ->
                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                overlapWarning = null
                onSaved(msg)
            }.onFailure { err ->
                if (err is ScheduleConflictException) {
                    overlapWarning = err
                } else {
                    errorMsg = err.message ?: "保存失败，请重试"
                }
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
        containerColor = colors.surface,
        shape = RoundedCornerShape(topStart = 32.dp, topEnd = 32.dp),
        dragHandle = {
            Box(
                modifier = Modifier
                    .padding(top = 12.dp, bottom = 6.dp)
                    .width(42.dp)
                    .height(5.dp)
                    .liquidGlassSurface(
                        cornerRadius = 999.dp,
                        tintColor = colors.inkTertiary.copy(alpha = 0.45f),
                    ),
            )
        },
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp)
                .padding(bottom = 26.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // 标题栏 + 语音按钮 + 关闭
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    text = "快速记录",
                    style = MaterialTheme.typography.titleLarge,
                    color = colors.ink,
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    // 拍照速记按钮
                    Box(
                        modifier = Modifier
                            .size(34.dp)
                            .clip(CircleShape)
                            .background(colors.surfaceSecondary)
                            .clickable(enabled = !isAnalyzingImage) { cameraPreviewLauncher.launch(null) },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.CameraAlt,
                            contentDescription = "拍照速记",
                            tint = colors.inkSecondary,
                            modifier = Modifier.size(17.dp),
                        )
                    }
                    // 相册选图识图按钮
                    Box(
                        modifier = Modifier
                            .size(34.dp)
                            .clip(CircleShape)
                            .background(colors.surfaceSecondary)
                            .clickable(enabled = !isAnalyzingImage) { imagePickerLauncher.launch("image/*") },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Image,
                            contentDescription = "选图识图",
                            tint = colors.inkSecondary,
                            modifier = Modifier.size(17.dp),
                        )
                    }
                    // 原生三层语音速记按钮（液态玻璃胶囊 + 录音中高亮切换为停止钮）
                    val voiceBtnInteraction = remember { MutableInteractionSource() }
                    val (voiceScale, voiceBoost) = rememberLiquidPressScale(voiceBtnInteraction, pressedScale = 0.92f)
                    Row(
                        modifier = Modifier
                            .liquidPressMotion(voiceScale)
                            .liquidGlassSurface(
                                cornerRadius = 999.dp,
                                tintColor = if (voiceState.isActive) colors.dangerSoft else colors.accentSoft,
                                pressBoost = voiceBoost,
                            )
                            .clickable(
                                interactionSource = voiceBtnInteraction,
                                indication = null,
                                onClick = { triggerVoiceCapture() },
                            )
                            .padding(horizontal = 13.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Icon(
                            imageVector = if (voiceState.isActive) Icons.Outlined.Stop else Icons.Outlined.Mic,
                            contentDescription = "语音速记",
                            tint = if (voiceState.isActive) colors.danger else colors.accent,
                            modifier = Modifier.size(16.dp),
                        )
                        Text(
                            text = if (voiceState.isActive) "停止转写" else "语音速记",
                            style = MaterialTheme.typography.labelMedium,
                            color = if (voiceState.isActive) colors.danger else colors.accent,
                        )
                    }
                    IconButton(onClick = onDismiss) {
                        Icon(
                            imageVector = Icons.Outlined.Close,
                            contentDescription = "关闭",
                            tint = colors.inkSecondary,
                        )
                    }
                }
            }

            // 原生实时录音 / 听写声波面板
            AnimatedVisibility(visible = voiceState.isActive || !voiceState.errorMessage.isNullOrBlank()) {
                VoiceCaptureBar(
                    voiceState = voiceState,
                    onStopAndFinish = { voiceEngine.stopAndTranscribe() },
                    onCancel = { voiceEngine.cancel() },
                    onOpenSettings = {
                        voiceEngine.cancel()
                        onDismiss()
                        onOpenVoiceSettings()
                    },
                )
            }

            // 视觉速记缩略图与一键识别区（拍照 / 选图 / 系统分享图片后出现）
            attachedBitmap?.let { bmp ->
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(16.dp))
                        .background(colors.surfaceSecondary)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Image(
                            bitmap = bmp.asImageBitmap(),
                            contentDescription = "待识别图片",
                            contentScale = ContentScale.Crop,
                            modifier = Modifier
                                .size(56.dp)
                                .clip(RoundedCornerShape(12.dp)),
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = "视觉速记图片",
                                style = MaterialTheme.typography.titleSmall,
                                color = colors.ink,
                            )
                            Text(
                                text = visionStatusHint ?: "支持白板、书页、PPT 或课表活动截图识别",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (isAnalyzingImage) colors.accent else colors.inkTertiary,
                                maxLines = 2,
                            )
                        }
                        IconButton(
                            onClick = {
                                attachedBitmap = null
                                visionStatusHint = null
                            },
                            enabled = !isAnalyzingImage,
                            modifier = Modifier.size(30.dp),
                        ) {
                            Icon(Icons.Outlined.Close, contentDescription = "移除图片", tint = colors.inkTertiary, modifier = Modifier.size(16.dp))
                        }
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.accentSoft)
                                .clickable(enabled = !isAnalyzingImage) {
                                    runVisionExtract(VisionExtractMode.THOUGHT_NOTES)
                                }
                                .padding(vertical = 9.dp, horizontal = 8.dp),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (isAnalyzingImage) {
                                CircularProgressIndicator(modifier = Modifier.size(13.dp), strokeWidth = 1.8.dp, color = colors.accent)
                            } else {
                                Icon(Icons.Outlined.AutoAwesome, contentDescription = null, tint = colors.accent, modifier = Modifier.size(14.dp))
                            }
                            Spacer(Modifier.width(5.dp))
                            Text("提炼为念头", style = MaterialTheme.typography.labelMedium, color = colors.accent)
                        }
                        Row(
                            modifier = Modifier
                                .weight(1f)
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.surface)
                                .clickable(enabled = !isAnalyzingImage) {
                                    runVisionExtract(VisionExtractMode.SCHEDULE_EVENT)
                                }
                                .padding(vertical = 9.dp, horizontal = 8.dp),
                            horizontalArrangement = Arrangement.Center,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Icon(Icons.Outlined.Event, contentDescription = null, tint = colors.toneSage, modifier = Modifier.size(14.dp))
                            Spacer(Modifier.width(5.dp))
                            Text("识别为日程", style = MaterialTheme.typography.labelMedium, color = colors.ink)
                        }
                    }
                }
            }

            // 模式切换胶囊条
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                QuickCaptureMode.entries.forEach { item ->
                    val selected = mode == item
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(999.dp))
                            .background(if (selected) colors.solid else colors.surfaceSecondary)
                            .clickable {
                                mode = item
                                errorMsg = null
                            }
                            .padding(horizontal = 13.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Icon(
                            imageVector = item.icon,
                            contentDescription = null,
                            tint = if (selected) colors.onSolid else colors.inkSecondary,
                            modifier = Modifier.size(15.dp),
                        )
                        Text(
                            text = item.label,
                            style = MaterialTheme.typography.labelMedium,
                            color = if (selected) colors.onSolid else colors.inkSecondary,
                        )
                    }
                }
            }

            // 主输入框（自动聚焦，柔和无重描边）
            OutlinedTextField(
                value = mainText,
                onValueChange = { mainText = it; errorMsg = null },
                modifier = Modifier
                    .fillMaxWidth()
                    .focusRequester(focusRequester),
                minLines = if (mode == QuickCaptureMode.THOUGHT) 3 else 1,
                maxLines = 6,
                shape = RoundedCornerShape(16.dp),
                colors = OutlinedTextFieldDefaults.colors(
                    focusedContainerColor = colors.surfaceSecondary,
                    unfocusedContainerColor = colors.surfaceSecondary,
                    focusedBorderColor = colors.accent.copy(alpha = 0.6f),
                    unfocusedBorderColor = Color.Transparent,
                ),
                placeholder = {
                    Text(
                        text = when (mode) {
                            QuickCaptureMode.THOUGHT -> "写下此刻的灵感、问题或真实观察…"
                            QuickCaptureMode.TASK -> "接下来最想完成的一小步行动…"
                            QuickCaptureMode.SCHEDULE -> "日程标题，例如：操作系统复习 / 实验室讨论"
                            QuickCaptureMode.PRACTICE -> "做了什么尝试？例如：调试 STM32 OLED 屏幕"
                            QuickCaptureMode.LINK -> "给这个网页写一句摘要或启发（选填）"
                        },
                        color = colors.inkTertiary,
                    )
                },
            )

            // 模式专属扩展区
            when (mode) {
                QuickCaptureMode.TASK -> {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf("上午", "下午", "晚上", "备选").forEach { b ->
                            SmallSelectChip(
                                label = b,
                                selected = taskBucket == b,
                                onClick = { taskBucket = b },
                            )
                        }
                        Spacer(Modifier.weight(1f))
                        listOf("P0", "P1", "P2").forEach { p ->
                            SmallSelectChip(
                                label = p,
                                selected = taskPriority == p,
                                onClick = { taskPriority = p },
                            )
                        }
                    }
                }
                QuickCaptureMode.SCHEDULE -> {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        listOf(
                            ScheduleCategory.COURSE,
                            ScheduleCategory.EXAM,
                            ScheduleCategory.STUDY,
                            ScheduleCategory.PERSONAL,
                        ).forEach { cat ->
                            SmallSelectChip(
                                label = cat.label,
                                selected = scheduleCategory == cat,
                                onClick = { scheduleCategory = cat },
                            )
                        }
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedTextField(
                            value = scheduleDate,
                            onValueChange = { scheduleDate = it },
                            label = { Text("日期") },
                            singleLine = true,
                            modifier = Modifier.weight(1.3f),
                            shape = RoundedCornerShape(12.dp),
                        )
                        OutlinedTextField(
                            value = startHm,
                            onValueChange = { startHm = it },
                            label = { Text("开始") },
                            singleLine = true,
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(12.dp),
                        )
                        OutlinedTextField(
                            value = endHm,
                            onValueChange = { endHm = it },
                            label = { Text("结束") },
                            singleLine = true,
                            modifier = Modifier.weight(1f),
                            shape = RoundedCornerShape(12.dp),
                        )
                    }
                }
                QuickCaptureMode.PRACTICE -> {
                    OutlinedTextField(
                        value = secondaryText,
                        onValueChange = { secondaryText = it },
                        label = { Text("真实观察与结果反馈") },
                        placeholder = { Text("记录发生了什么、哪里跑通或卡住了…") },
                        minLines = 2,
                        maxLines = 4,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(12.dp),
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        listOf(
                            "success" to "成功",
                            "partial" to "部分达成",
                            "failure" to "失败",
                            "undetermined" to "未判定",
                        ).forEach { (key, label) ->
                            SmallSelectChip(
                                label = label,
                                selected = outcome == key,
                                onClick = { outcome = key },
                            )
                        }
                    }
                }
                QuickCaptureMode.LINK -> {
                    OutlinedTextField(
                        value = secondaryText,
                        onValueChange = { secondaryText = it; errorMsg = null },
                        label = { Text("网页链接 URL") },
                        placeholder = { Text("https://...") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(12.dp),
                    )
                }
                QuickCaptureMode.THOUGHT -> Unit
            }

            // 关联已有主题（若有主题存在）
            if (topics.isNotEmpty() && mode != QuickCaptureMode.SCHEDULE) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Tag,
                        contentDescription = null,
                        tint = colors.inkTertiary,
                        modifier = Modifier.size(14.dp),
                    )
                    SmallSelectChip(
                        label = "不归类主题",
                        selected = selectedTopicId == null,
                        onClick = { selectedTopicId = null },
                    )
                    topics.take(8).forEach { topic ->
                        SmallSelectChip(
                            label = topic.title,
                            selected = selectedTopicId == topic.id,
                            onClick = { selectedTopicId = topic.id },
                        )
                    }
                }
            }

            if (errorMsg != null) {
                Text(
                    text = errorMsg.orEmpty(),
                    style = MaterialTheme.typography.bodySmall,
                    color = colors.danger,
                )
            }

            Button(
                onClick = { submit(confirmOverlap = false) },
                enabled = !isSubmitting,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(50.dp),
                shape = RoundedCornerShape(16.dp),
                colors = ButtonDefaults.buttonColors(containerColor = colors.accent),
            ) {
                Text(
                    text = if (isSubmitting) "正在保存…" else "保存${mode.label}",
                    color = colors.onAccent,
                    style = MaterialTheme.typography.titleSmall,
                )
            }
        }
    }

    overlapWarning?.let { conflict ->
        AlertDialog(
            onDismissRequest = { overlapWarning = null },
            containerColor = colors.surface,
            title = { Text("该时段已有日程冲突", color = colors.ink) },
            text = {
                Text(
                    text = buildString {
                        appendLine(conflict.message)
                        conflict.conflicts.take(3).forEach {
                            appendLine("• ${it.schedule.title} (${DateTimeUtils.formatHm(it.startsAt)}-${DateTimeUtils.formatHm(it.endsAt)})")
                        }
                    }.trim(),
                    color = colors.inkSecondary,
                )
            },
            confirmButton = {
                TextButton(onClick = { submit(confirmOverlap = true) }) {
                    Text("仍要重叠安排", color = colors.accent)
                }
            },
            dismissButton = {
                TextButton(onClick = { overlapWarning = null }) {
                    Text("返回修改", color = colors.inkSecondary)
                }
            },
        )
    }
}

@Composable
private fun VoiceCaptureBar(
    voiceState: VoiceUiState,
    onStopAndFinish: () -> Unit,
    onCancel: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val colors = ShinianTheme.colors
    if (!voiceState.errorMessage.isNullOrBlank() && !voiceState.isActive) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(16.dp))
                .background(colors.dangerSoft)
                .padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = voiceState.errorMessage,
                style = MaterialTheme.typography.bodySmall,
                color = colors.danger,
            )
            if (voiceState.needSttSetupHint) {
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(999.dp))
                        .background(colors.accent)
                        .clickable(onClick = onOpenSettings)
                        .padding(horizontal = 13.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Icon(Icons.Outlined.Tune, contentDescription = null, tint = colors.onAccent, modifier = Modifier.size(14.dp))
                    Text("去配置云端语音转写（全机型可用）", style = MaterialTheme.typography.labelSmall, color = colors.onAccent)
                }
            }
        }
        return
    }

    val mins = voiceState.elapsedSeconds / 60
    val secs = voiceState.elapsedSeconds % 60
    val timeStr = "%02d:%02d".format(mins, secs)

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(colors.surfaceSecondary)
            .padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(7.dp),
            ) {
                if (voiceState.phase == VoicePhase.TRANSCRIBING) {
                    CircularProgressIndicator(modifier = Modifier.size(14.dp), strokeWidth = 2.dp, color = colors.accent)
                } else {
                    Box(
                        modifier = Modifier
                            .size(8.dp)
                            .clip(CircleShape)
                            .background(colors.danger),
                    )
                }
                Text(
                    text = voiceState.activeEngineLabel.ifBlank { "正在聆听…" },
                    style = MaterialTheme.typography.labelLarge,
                    color = colors.ink,
                )
            }
            if (voiceState.phase != VoicePhase.TRANSCRIBING) {
                Text(
                    text = timeStr,
                    style = MaterialTheme.typography.labelMedium,
                    color = colors.accent,
                )
            }
        }

        // 12 根由真实麦克风 RMS 电平驱动的动态声波柱
        if (voiceState.phase != VoicePhase.TRANSCRIBING) {
            val weights = remember { listOf(0.42f, 0.68f, 0.92f, 0.60f, 1.0f, 0.80f, 0.95f, 0.55f, 0.85f, 0.72f, 0.50f, 0.36f) }
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(30.dp),
                horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                weights.forEachIndexed { idx, w ->
                    val targetH by animateDpAsState(
                        targetValue = (6 + 22 * (voiceState.amplitude * w).coerceIn(0.08f, 1f)).dp,
                        animationSpec = tween(durationMillis = 90),
                        label = "wave_$idx",
                    )
                    Box(
                        modifier = Modifier
                            .width(4.dp)
                            .height(targetH)
                            .clip(RoundedCornerShape(999.dp))
                            .background(colors.accent),
                    )
                }
            }
        }

        if (voiceState.partialText.isNotBlank()) {
            Text(
                text = voiceState.partialText,
                style = MaterialTheme.typography.bodySmall,
                color = colors.inkSecondary,
            )
        }

        if (voiceState.phase != VoicePhase.TRANSCRIBING) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.surface)
                        .clickable(onClick = onCancel)
                        .padding(vertical = 9.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text("取消", style = MaterialTheme.typography.labelLarge, color = colors.inkSecondary)
                }
                Row(
                    modifier = Modifier
                        .weight(1.4f)
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.accent)
                        .clickable(onClick = onStopAndFinish)
                        .padding(vertical = 9.dp),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Icon(Icons.Outlined.Check, contentDescription = null, tint = colors.onAccent, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(5.dp))
                    Text("完成并填入", style = MaterialTheme.typography.labelLarge, color = colors.onAccent)
                }
            }
        }
    }
}

@Composable
private fun SmallSelectChip(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = ShinianTheme.colors
    Box(
        modifier = Modifier
            .clip(RoundedCornerShape(9.dp))
            .background(if (selected) colors.accent else colors.surfaceSecondary)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 5.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = if (selected) colors.onAccent else colors.inkSecondary,
        )
    }
}
