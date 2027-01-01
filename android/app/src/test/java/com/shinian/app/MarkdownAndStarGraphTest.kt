package com.shinian.app

import com.shinian.app.data.local.AttemptEntity
import com.shinian.app.data.local.CaptureEntity
import com.shinian.app.data.local.KnowledgeLinkEntity
import com.shinian.app.data.local.ScheduleEntity
import com.shinian.app.data.local.TopicEntity
import com.shinian.app.data.local.TopicMemberEntity
import com.shinian.app.ui.components.MdBlock
import com.shinian.app.ui.components.cleanMarkdownFirstLine
import com.shinian.app.ui.components.cleanMarkdownPreview
import com.shinian.app.ui.components.parseMarkdownBlocks
import com.shinian.app.ui.explore.KnowledgeStarGraphEngine
import com.shinian.app.ui.explore.StarEdgeKind
import com.shinian.app.ui.schedule.ScheduleCurveRange
import com.shinian.app.ui.schedule.ScheduleViewModel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId

class MarkdownAndStarGraphTest {

    @Test
    fun cleanMarkdownPreviewStripsSyntaxForCleanReading() {
        val raw = """
            ### 今日 STM32 调试笔记
            > 关键观察：**OLED 黑屏** 是因为 `I2C` 上拉电阻虚焊。
            - [x] 检查 [数据手册](https://example.com/spec)
            - *重新焊接* 并验证 ~~旧驱动~~
        """.trimIndent()

        val cleaned = cleanMarkdownPreview(raw)
        assertFalse(cleaned.contains("###"))
        assertFalse(cleaned.contains("**"))
        assertFalse(cleaned.contains("`"))
        assertFalse(cleaned.contains("https://example.com/spec"))
        assertTrue(cleaned.contains("今日 STM32 调试笔记"))
        assertTrue(cleaned.contains("OLED 黑屏"))
        assertTrue(cleaned.contains("数据手册"))
        assertEquals("今日 STM32 调试笔记", cleanMarkdownFirstLine(raw, 40))
    }

    @Test
    fun parseMarkdownBlocksRecognizesHeadingsQuotesListsAndCode() {
        val md = """
            # 一级标题
            > 一段引文
            - [x] 完成任务
            - [ ] 待办项
            ```kotlin
            val ok = true
            ```
            ---
            普通段落文本
        """.trimIndent()

        val blocks = parseMarkdownBlocks(md)
        assertTrue(blocks[0] is MdBlock.Heading)
        assertTrue(blocks[1] is MdBlock.Quote)
        assertTrue(blocks[2] is MdBlock.BulletList)
        assertTrue(blocks[3] is MdBlock.CodeBlock)
        assertTrue(blocks[4] is MdBlock.Divider)
        assertTrue(blocks[5] is MdBlock.Paragraph)
        val list = blocks[2] as MdBlock.BulletList
        assertEquals(true, list.items[0].checked)
        assertEquals(false, list.items[1].checked)
    }

    @Test
    fun starGraphEngineConnectsManualTopicAndSemanticKeywordEdges() {
        val now = 1_760_000_000_000L
        val t1 = TopicEntity(id = "top1", title = "嵌入式", createdAt = now, updatedAt = now)
        val c1 = CaptureEntity(id = "c1", rawText = "### STM32 调试记录\n解决 OLED 驱动问题", createdAt = now, updatedAt = now)
        val c2 = CaptureEntity(id = "c2", rawText = "复盘 STM32 串口通信与中断优先级", createdAt = now, updatedAt = now)
        val c3 = CaptureEntity(id = "c3", rawText = "今天散步时想到的灵感", createdAt = now, updatedAt = now)

        val members = listOf(TopicMemberEntity(id = "tm1", topicId = "top1", captureId = "c1", createdAt = now))
        val manualLinks = listOf(KnowledgeLinkEntity(id = "kl1", sourceId = "c1", targetId = "c3", label = "手动连线", createdAt = now))

        val graph = KnowledgeStarGraphEngine.build(
            topics = listOf(t1),
            thoughts = listOf(c1, c2, c3),
            experiences = emptyList(),
            members = members,
            attempts = emptyList<AttemptEntity>(),
            manualLinks = manualLinks,
            onlyOrphans = false,
            showSemanticLinks = true,
        )

        assertEquals(4, graph.nodes.size)
        // 验证三种连线均真实存在：手动连线(c1-c3)、主题连线(top1-c1)、关键词共现(c1-c2 共享 stm32)
        assertTrue(graph.edges.any { it.kind == StarEdgeKind.MANUAL && setOf(it.fromId, it.toId) == setOf("c1", "c3") })
        assertTrue(graph.edges.any { it.kind == StarEdgeKind.TOPIC_MEMBER && setOf(it.fromId, it.toId) == setOf("top1", "c1") })
        assertTrue(graph.edges.any { it.kind == StarEdgeKind.SEMANTIC_KEYWORD && setOf(it.fromId, it.toId) == setOf("c1", "c2") })
        assertTrue(graph.nodes.all { it.normX in 0.08f..0.92f && it.normY in 0.10f..0.90f })
    }

    @Test
    fun scheduleUsageCurveCountsAutonomousDailyUsesCorrectly() {
        val zone = ZoneId.of("Asia/Shanghai")
        val today = LocalDate.of(2026, 12, 29)
        fun ms(d: LocalDate, h: Int): Long = LocalDateTime.of(d.year, d.month, d.dayOfMonth, h, 0).atZone(zone).toInstant().toEpochMilli()

        val schedules = listOf(
            ScheduleEntity(
                id = "s1", title = "红黑树复习", category = "study",
                startsAt = ms(today, 9), endsAt = ms(today, 10), timezone = zone.id,
                createdAt = ms(today, 8), updatedAt = ms(today, 8),
            ),
            ScheduleEntity(
                id = "s2", title = "STM32 实验", category = "practice",
                startsAt = ms(today, 14), endsAt = ms(today, 16), timezone = zone.id,
                createdAt = ms(today, 8), updatedAt = ms(today, 8),
            ),
            ScheduleEntity(
                id = "s3", title = "周日复盘", category = "personal",
                startsAt = ms(today.minusDays(2), 20), endsAt = ms(today.minusDays(2), 21), timezone = zone.id,
                createdAt = ms(today.minusDays(2), 10), updatedAt = ms(today.minusDays(2), 10),
            ),
        )

        val curve = ScheduleViewModel.buildUsageCurve(
            allActive = schedules,
            selectedDate = today,
            range = ScheduleCurveRange.DAYS_7,
            today = today,
            zone = zone,
        )

        assertEquals(7, curve.points.size)
        assertEquals(3, curve.totalCount)
        assertEquals(2, curve.activeDays)
        assertEquals(2, curve.peakCount)
        assertEquals(2, curve.selectedDateCount)
    }
}
