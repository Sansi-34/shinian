package com.shinian.app

import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.ScheduleEntity
import com.shinian.app.data.repository.ScheduleRepository
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId

class ScheduleRecurrenceTest {
    private val zone = ZoneId.of("Asia/Shanghai")

    @Test
    fun expandWeeklyRecurrence_emitsMatchingWeekdaysInWindow() {
        val monday = LocalDate.of(2026, 12, 21)
        val startMs = DateTimeUtils.combineLocalDateTimeMs(monday, "08:00", zone)!!
        val endMs = DateTimeUtils.combineLocalDateTimeMs(monday, "09:40", zone)!!

        val course = ScheduleEntity(
            id = "sch-course-1",
            title = "操作系统原理",
            category = "course",
            recurrenceJson = """{"freq":"weekly","interval":1,"byWeekday":[1,3]}""",
            startsAt = startMs,
            endsAt = endMs,
            timezone = "Asia/Shanghai",
            status = "active",
            revision = 1,
            createdAt = startMs,
            updatedAt = startMs,
        )

        val rangeStart = DateTimeUtils.dayStartMs(monday, zone)
        val rangeEnd = DateTimeUtils.dayEndMs(monday.plusDays(13), zone)
        val occurrences = ScheduleRepository.expandOccurrences(listOf(course), rangeStart, rangeEnd)

        // 两周内每周一、周三各一次 -> 共 4 次发生
        assertEquals(4, occurrences.size)
        assertTrue(occurrences.all { it.isRecurring && it.schedule.id == "sch-course-1" })
        assertEquals("08:00", DateTimeUtils.formatHm(occurrences[0].startsAt, zone))
        assertEquals("09:40", DateTimeUtils.formatHm(occurrences[0].endsAt, zone))
    }

    @Test
    fun cancelledSchedule_isExcludedFromOccurrences() {
        val today = LocalDate.of(2026, 12, 27)
        val startMs = DateTimeUtils.combineLocalDateTimeMs(today, "14:00", zone)!!
        val endMs = DateTimeUtils.combineLocalDateTimeMs(today, "15:00", zone)!!

        val cancelled = ScheduleEntity(
            id = "sch-cancel-1",
            title = "已取消会议",
            category = "meeting",
            startsAt = startMs,
            endsAt = endMs,
            timezone = "Asia/Shanghai",
            status = "cancelled",
            revision = 2,
            createdAt = startMs,
            updatedAt = startMs,
            cancelledAt = startMs,
        )

        val occurrences = ScheduleRepository.expandOccurrences(
            listOf(cancelled),
            DateTimeUtils.dayStartMs(today, zone),
            DateTimeUtils.dayEndMs(today, zone),
        )
        assertTrue(occurrences.isEmpty())
    }
}
