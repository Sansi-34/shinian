package com.shinian.app

import com.shinian.app.core.time.DateTimeUtils
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId

class DateTimeUtilsTest {
    @Test
    fun parseTodoMeta_extractsBucketPriorityAndTitle() {
        val parsed = DateTimeUtils.parseTodoMeta("[上午 · P0] 完成数据结构红黑树复习")
        assertEquals("morning", parsed.bucket)
        assertEquals("P0", parsed.priority)
        assertEquals("完成数据结构红黑树复习", parsed.cleanTitle)

        val cnBracket = DateTimeUtils.parseTodoMeta("【晚上 · P2】整理 OLED 调试笔记")
        assertEquals("evening", cnBracket.bucket)
        assertEquals("P2", cnBracket.priority)
        assertEquals("整理 OLED 调试笔记", cnBracket.cleanTitle)

        val fallback = DateTimeUtils.parseTodoMeta("阅读论文第三章", scheduledHour = 15)
        assertEquals("afternoon", fallback.bucket)
        assertEquals("P1", fallback.priority)
        assertEquals("阅读论文第三章", fallback.cleanTitle)
    }

    @Test
    fun dateKeyAndCombineTime_workDeterministically() {
        val zone = ZoneId.of("Asia/Shanghai")
        val date = DateTimeUtils.parseDateKey("2026-12-28")
        assertNotNull(date)
        assertEquals(LocalDate.of(2026, 12, 28), date)
        assertNull(DateTimeUtils.parseDateKey("2026-99-99"))

        val startMs = DateTimeUtils.combineLocalDateTimeMs(date!!, "09:30", zone)
        val endMs = DateTimeUtils.combineLocalDateTimeMs(date, "11:00", zone)
        assertNotNull(startMs)
        assertNotNull(endMs)
        assertEquals(90 * 60 * 1000L, endMs!! - startMs!!)
        assertEquals("09:30", DateTimeUtils.formatHm(startMs, zone))
    }

    @Test
    fun weekAndMonthCalendar_produceExpectedStructure() {
        val anchor = LocalDate.of(2026, 12, 27) // Sunday
        val week = DateTimeUtils.weekDaysOf(anchor)
        assertEquals(7, week.size)
        assertEquals(LocalDate.of(2026, 12, 21), week.first())
        assertEquals(LocalDate.of(2026, 12, 27), week.last())

        val monthCells = DateTimeUtils.monthCalendarCells(LocalDate.of(2026, 12, 1))
        assertEquals(0, monthCells.size % 7)
        assertEquals(31, monthCells.filterNotNull().size)
    }
}
