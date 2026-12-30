package com.shinian.app.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.shinian.app.ui.theme.ShinianTheme

/**
 * 拾念 SHINIAN · 原生轻量 Markdown 阅读排版与预览清洗引擎
 * - 彻底隐藏原始 `#`、`**`、`*`、`` ` ``、`>`、`[文字](url)` 等 Markdown 语法符号
 * - 保留原始数据库文本不被破坏，阅读态优雅富文本排版，列表预览干净清爽
 */

sealed interface MdBlock {
    data class Heading(val level: Int, val text: String) : MdBlock
    data class Paragraph(val text: String) : MdBlock
    data class Quote(val lines: List<String>) : MdBlock
    data class BulletList(val items: List<MdListItem>) : MdBlock
    data class OrderedList(val items: List<Pair<String, String>>) : MdBlock
    data class CodeBlock(val lang: String, val code: String) : MdBlock
    data class Table(val headers: List<String>, val rows: List<List<String>>) : MdBlock
    data object Divider : MdBlock
}

data class MdListItem(
    val text: String,
    val checked: Boolean? = null, // null=普通无序项, true=已完成任务, false=待办任务
)

private val HEADING_REGEX = Regex("^(#{1,6})\\s+(.+)$")
private val HR_REGEX = Regex("^(?:[-*_]\\s*){3,}$")
private val BULLET_REGEX = Regex("^[-*+•]\\s+(.+)$")
private val ORDERED_REGEX = Regex("^(\\d+)[.)]\\s+(.+)$")
private val TASK_DONE_REGEX = Regex("^\\[[xX]]\\s+(.*)$")
private val TASK_TODO_REGEX = Regex("^\\[\\s?]\\s+(.*)$")
private val TABLE_SEP_REGEX = Regex("^\\|?(?:\\s*:?-{2,}:?\\s*\\|)+\\s*:?-{2,}:?\\s*\\|?$")

private fun splitTableRow(line: String): List<String> {
    var s = line.trim()
    if (s.startsWith("|")) s = s.substring(1)
    if (s.endsWith("|")) s = s.dropLast(1)
    return s.split("|").map { it.trim() }
}

private fun isTableAt(lines: List<String>, index: Int): Boolean {
    if (index + 1 >= lines.size) return false
    val header = lines[index].trim()
    val sep = lines[index + 1].trim()
    return header.contains("|") && TABLE_SEP_REGEX.matches(sep)
}

private fun isBlockStarter(lines: List<String>, index: Int): Boolean {
    val t = lines[index].trim()
    if (t.isEmpty()) return true
    if (t.startsWith("```")) return true
    if (HEADING_REGEX.matches(t)) return true
    if (isTableAt(lines, index)) return true
    if (HR_REGEX.matches(t) && !BULLET_REGEX.matches(t)) return true
    if (t.startsWith(">")) return true
    if (BULLET_REGEX.matches(t)) return true
    if (ORDERED_REGEX.matches(t)) return true
    return false
}

/**
 * 将原始 Markdown 文本解析为结构化块列表（纯函数，易于单测）。
 */
fun parseMarkdownBlocks(source: String): List<MdBlock> {
    val lines = source.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    val blocks = mutableListOf<MdBlock>()
    var i = 0

    while (i < lines.size) {
        val raw = lines[i]
        val trimmed = raw.trim()

        if (trimmed.isEmpty()) {
            i++
            continue
        }

        // 1. 围栏代码块
        if (trimmed.startsWith("```")) {
            val lang = trimmed.removePrefix("```").trim()
            val buf = mutableListOf<String>()
            i++
            while (i < lines.size && !lines[i].trim().startsWith("```")) {
                buf.add(lines[i])
                i++
            }
            if (i < lines.size) i++
            blocks.add(MdBlock.CodeBlock(lang = lang, code = buf.joinToString("\n")))
            continue
        }

        // 2. 标题 # ~ ######
        val hMatch = HEADING_REGEX.matchEntire(trimmed)
        if (hMatch != null) {
            val level = hMatch.groupValues[1].length
            val text = hMatch.groupValues[2].trim().trimEnd('#').trim()
            blocks.add(MdBlock.Heading(level = level, text = text))
            i++
            continue
        }

        // 3. GFM 表格
        if (isTableAt(lines, i)) {
            val headers = splitTableRow(lines[i])
            i += 2
            val rows = mutableListOf<List<String>>()
            while (i < lines.size) {
                val cur = lines[i].trim()
                if (cur.isEmpty() || !cur.contains("|") || cur.startsWith("```") || HEADING_REGEX.matches(cur)) {
                    break
                }
                val cells = splitTableRow(cur)
                val normalized = List(headers.size) { idx -> cells.getOrElse(idx) { "" } }
                rows.add(normalized)
                i++
            }
            blocks.add(MdBlock.Table(headers = headers, rows = rows))
            continue
        }

        // 4. 分割线
        if (HR_REGEX.matches(trimmed) && !BULLET_REGEX.matches(trimmed)) {
            blocks.add(MdBlock.Divider)
            i++
            continue
        }

        // 5. 引用块
        if (trimmed.startsWith(">")) {
            val qLines = mutableListOf<String>()
            while (i < lines.size && lines[i].trim().startsWith(">")) {
                qLines.add(lines[i].trim().removePrefix(">").trimStart())
                i++
            }
            blocks.add(MdBlock.Quote(lines = qLines))
            continue
        }

        // 6. 无序列表 / 任务清单
        if (BULLET_REGEX.matches(trimmed)) {
            val items = mutableListOf<MdListItem>()
            while (i < lines.size) {
                val m = BULLET_REGEX.matchEntire(lines[i].trim()) ?: break
                val body = m.groupValues[1].trim()
                val doneMatch = TASK_DONE_REGEX.matchEntire(body)
                val todoMatch = TASK_TODO_REGEX.matchEntire(body)
                when {
                    doneMatch != null -> items.add(MdListItem(doneMatch.groupValues[1].trim(), checked = true))
                    todoMatch != null -> items.add(MdListItem(todoMatch.groupValues[1].trim(), checked = false))
                    else -> items.add(MdListItem(body, checked = null))
                }
                i++
            }
            blocks.add(MdBlock.BulletList(items))
            continue
        }

        // 7. 有序列表
        if (ORDERED_REGEX.matches(trimmed)) {
            val items = mutableListOf<Pair<String, String>>()
            while (i < lines.size) {
                val m = ORDERED_REGEX.matchEntire(lines[i].trim()) ?: break
                items.add(m.groupValues[1] to m.groupValues[2].trim())
                i++
            }
            blocks.add(MdBlock.OrderedList(items))
            continue
        }

        // 8. 普通段落（合并相邻正文行）
        val para = mutableListOf<String>()
        while (i < lines.size && !isBlockStarter(lines, i)) {
            para.add(lines[i].trim())
            i++
        }
        if (para.isNotEmpty()) {
            blocks.add(MdBlock.Paragraph(para.joinToString("\n")))
        } else {
            i++
        }
    }
    return blocks
}

/**
 * 清洗 Markdown 语法标记为干净自然的多行纯文本（用于念头/经验/日记卡片预览与桌面小组件）。
 */
fun cleanMarkdownPreview(source: String): String {
    if (source.isBlank()) return ""
    val lines = source.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    val out = mutableListOf<String>()
    var inFence = false

    for (raw in lines) {
        val t = raw.trim()
        if (t.startsWith("```")) {
            inFence = !inFence
            continue
        }
        if (t.isEmpty()) continue
        if (!inFence && (HR_REGEX.matches(t) && !BULLET_REGEX.matches(t))) continue
        if (!inFence && TABLE_SEP_REGEX.matches(t)) continue

        var cleaned = t
        if (!inFence) {
            // 去掉标题 #、引用 >、无序列表前缀
            cleaned = cleaned.replace(Regex("^#{1,6}\\s+"), "")
            cleaned = cleaned.replace(Regex("^>+\\s*"), "")
            cleaned = cleaned.replace(Regex("^[-*+]\\s+\\[[xX]]\\s+"), "✓ ")
            cleaned = cleaned.replace(Regex("^[-*+]\\s+\\[\\s?]\\s+"), "○ ")
            cleaned = cleaned.replace(Regex("^[-*+]\\s+"), "• ")
            // 表格行竖线转顿号/间隔点
            if (cleaned.contains("|") && (cleaned.startsWith("|") || cleaned.count { it == '|' } >= 2)) {
                cleaned = splitTableRow(cleaned).filter { it.isNotBlank() }.joinToString(" · ")
            }
        }
        cleaned = stripInlineMarkdown(cleaned)
        if (cleaned.isNotBlank()) {
            out.add(cleaned)
        }
    }
    return out.joinToString("\n").trim()
}

/**
 * 提取清洗后的首行短标题（用于星图节点名称、弹窗标题、桌面小组件摘要）。
 */
fun cleanMarkdownFirstLine(source: String, maxChars: Int = 60): String {
    val cleaned = cleanMarkdownPreview(source)
    val first = cleaned.lineSequence().firstOrNull { it.isNotBlank() }.orEmpty().trim()
    return if (first.length > maxChars) first.take(maxChars - 1) + "…" else first
}

/**
 * 剥离单行中的行内 Markdown 符号：**粗体**、__粗体__、*斜体*、~~删除线~~、`代码`、[文字](链接)、![图](url)。
 */
fun stripInlineMarkdown(line: String): String {
    var s = line
    // 图片 ![alt](url) -> alt
    s = s.replace(Regex("!\\[([^\\]]*)]\\([^)]+\\)")) { it.groupValues[1].ifBlank { "图片" } }
    // 链接 [label](url) -> label
    s = s.replace(Regex("\\[([^\\]]+)]\\([^)]+\\)")) { it.groupValues[1] }
    // 行内代码 `code` -> code
    s = s.replace(Regex("`([^`]+)`")) { it.groupValues[1] }
    // 加粗 **text** / __text__
    s = s.replace(Regex("\\*\\*(.+?)\\*\\*")) { it.groupValues[1] }
    s = s.replace(Regex("__(.+?)__")) { it.groupValues[1] }
    // 删除线 ~~text~~
    s = s.replace(Regex("~~(.+?)~~")) { it.groupValues[1] }
    // 斜体 *text*（避免误伤数学乘号或单星）
    s = s.replace(Regex("(?<!\\*)\\*([^*\\n]+?)\\*(?!\\*)")) { it.groupValues[1] }
    // 清理转义反斜杠
    s = s.replace(Regex("\\\\([*_`~#\\[\\]()>+-])")) { it.groupValues[1] }
    return s.trim()
}

/**
 * 将单行/多行文本中的行内 Markdown 解析为精美富文本 AnnotatedString。
 */
fun buildInlineMarkdownAnnotatedString(
    text: String,
    accentColor: Color,
    codeBgColor: Color,
    codeTextColor: Color,
): AnnotatedString = buildAnnotatedString {
    val tokenRegex = Regex(
        """`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|\[([^\]]+)]\((https?://[^)\s]+)\)|(?<!\*)\*([^*]+?)\*(?!\*)"""
    )
    var cursor = 0
    for (m in tokenRegex.findAll(text)) {
        if (m.range.first > cursor) {
            append(text.substring(cursor, m.range.first))
        }
        when {
            m.groups[1] != null -> {
                withStyle(
                    SpanStyle(
                        fontFamily = FontFamily.Monospace,
                        background = codeBgColor,
                        color = codeTextColor,
                        fontSize = 13.sp,
                    )
                ) {
                    append(" ${m.groupValues[1]} ")
                }
            }
            m.groups[2] != null -> {
                withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                    append(m.groupValues[2])
                }
            }
            m.groups[3] != null -> {
                withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                    append(m.groupValues[3])
                }
            }
            m.groups[4] != null -> {
                withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                    append(m.groupValues[4])
                }
            }
            m.groups[5] != null -> {
                withStyle(
                    SpanStyle(
                        color = accentColor,
                        textDecoration = TextDecoration.Underline,
                        fontWeight = FontWeight.Medium,
                    )
                ) {
                    append(m.groupValues[5])
                }
            }
            m.groups[7] != null -> {
                withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                    append(m.groupValues[7])
                }
            }
        }
        cursor = m.range.last + 1
    }
    if (cursor < text.length) {
        append(text.substring(cursor))
    }
}

/**
 * 拾念原生富文本 Markdown 阅读组件：
 * 适用于念头详情阅读态、经验笔记、AI 成长伙伴流式回复与早报/复盘弹窗。
 */
@Composable
fun ShinianMarkdownText(
    markdown: String,
    modifier: Modifier = Modifier,
    textColor: Color = ShinianTheme.colors.ink,
    secondaryColor: Color = ShinianTheme.colors.inkSecondary,
    accentColor: Color = ShinianTheme.colors.accent,
) {
    val colors = ShinianTheme.colors
    val blocks = remember(markdown) { parseMarkdownBlocks(markdown) }
    val codeBg = if (textColor == colors.onAccent) {
        colors.onAccent.copy(alpha = 0.16f)
    } else {
        colors.surfaceSecondary
    }
    val codeInk = if (textColor == colors.onAccent) colors.onAccent else colors.accent
    val linkColor = if (textColor == colors.onAccent) colors.onAccent else accentColor

    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        blocks.forEach { block ->
            when (block) {
                is MdBlock.Heading -> {
                    val style = when (block.level) {
                        1 -> MaterialTheme.typography.titleLarge.copy(fontWeight = FontWeight.Bold)
                        2 -> MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold)
                        else -> MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.SemiBold)
                    }
                    Text(
                        text = buildInlineMarkdownAnnotatedString(block.text, linkColor, codeBg, codeInk),
                        style = style,
                        color = textColor,
                        modifier = Modifier.padding(top = if (block.level <= 2) 4.dp else 2.dp),
                    )
                }

                is MdBlock.Paragraph -> {
                    Text(
                        text = buildInlineMarkdownAnnotatedString(block.text, linkColor, codeBg, codeInk),
                        style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 23.sp),
                        color = textColor,
                    )
                }

                is MdBlock.Quote -> {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(IntrinsicSize.Min)
                            .clip(RoundedCornerShape(10.dp))
                            .background(if (textColor == colors.onAccent) colors.onAccent.copy(alpha = 0.10f) else colors.surfaceSecondary.copy(alpha = 0.72f))
                            .padding(end = 12.dp, top = 8.dp, bottom = 8.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .width(3.dp)
                                .fillMaxHeight()
                                .clip(RoundedCornerShape(999.dp))
                                .background(linkColor),
                        )
                        Spacer(Modifier.width(10.dp))
                        Text(
                            text = buildInlineMarkdownAnnotatedString(
                                block.lines.joinToString("\n"),
                                linkColor,
                                codeBg,
                                codeInk,
                            ),
                            style = MaterialTheme.typography.bodySmall.copy(lineHeight = 21.sp),
                            color = secondaryColor,
                        )
                    }
                }

                is MdBlock.BulletList -> {
                    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                        block.items.forEach { item ->
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.Top,
                            ) {
                                val marker = when (item.checked) {
                                    true -> "☑"
                                    false -> "☐"
                                    null -> "•"
                                }
                                Text(
                                    text = marker,
                                    style = MaterialTheme.typography.bodyMedium,
                                    color = if (item.checked == true) colors.success else linkColor,
                                    modifier = Modifier.width(18.dp),
                                )
                                Text(
                                    text = buildInlineMarkdownAnnotatedString(item.text, linkColor, codeBg, codeInk),
                                    style = MaterialTheme.typography.bodyMedium.copy(
                                        lineHeight = 22.sp,
                                        textDecoration = if (item.checked == true) TextDecoration.LineThrough else TextDecoration.None,
                                    ),
                                    color = if (item.checked == true) secondaryColor else textColor,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }

                is MdBlock.OrderedList -> {
                    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
                        block.items.forEach { (num, itemText) ->
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.Top,
                            ) {
                                Text(
                                    text = "$num.",
                                    style = MaterialTheme.typography.labelLarge,
                                    color = linkColor,
                                    modifier = Modifier.width(22.dp),
                                )
                                Text(
                                    text = buildInlineMarkdownAnnotatedString(itemText, linkColor, codeBg, codeInk),
                                    style = MaterialTheme.typography.bodyMedium.copy(lineHeight = 22.sp),
                                    color = textColor,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }

                is MdBlock.CodeBlock -> {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(if (colors.isDark) Color(0xFF0A0B0E) else colors.surfaceSecondary)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (block.lang.isNotBlank()) {
                            Text(
                                text = block.lang,
                                style = MaterialTheme.typography.labelSmall,
                                color = colors.inkTertiary,
                            )
                        }
                        Text(
                            text = block.code,
                            style = MaterialTheme.typography.bodySmall.copy(
                                fontFamily = FontFamily.Monospace,
                                lineHeight = 19.sp,
                            ),
                            color = colors.ink,
                            modifier = Modifier.horizontalScroll(rememberScrollState()),
                        )
                    }
                }

                is MdBlock.Table -> {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(colors.surfaceSecondary.copy(alpha = 0.55f))
                            .padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(modifier = Modifier.fillMaxWidth()) {
                            block.headers.forEach { h ->
                                Text(
                                    text = stripInlineMarkdown(h),
                                    style = MaterialTheme.typography.labelMedium,
                                    fontWeight = FontWeight.SemiBold,
                                    color = textColor,
                                    modifier = Modifier.weight(1f).padding(end = 6.dp),
                                )
                            }
                        }
                        ShinianDivider()
                        block.rows.forEach { row ->
                            Row(modifier = Modifier.fillMaxWidth()) {
                                row.forEach { cell ->
                                    Text(
                                        text = stripInlineMarkdown(cell),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = secondaryColor,
                                        modifier = Modifier.weight(1f).padding(end = 6.dp),
                                    )
                                }
                            }
                        }
                    }
                }

                MdBlock.Divider -> {
                    ShinianDivider(modifier = Modifier.padding(vertical = 2.dp))
                }
            }
        }
    }
}
