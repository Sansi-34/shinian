package com.shinian.app

import com.shinian.app.core.focus.FocusPhase
import com.shinian.app.core.focus.FocusTimerState
import com.shinian.app.core.vision.VisionCaptureEngine
import com.shinian.app.data.repository.ScheduleCategory
import org.junit.Assert.assertEquals
import org.junit.Test

class FocusAndVisionTest {

    @Test
    fun focusTimerState_formatsDurationProgressAndElapsedMinutesAccurately() {
        assertEquals("00:00", FocusTimerState.formatDuration(-10))
        assertEquals("25:00", FocusTimerState.formatDuration(25 * 60))
        assertEquals("09:05", FocusTimerState.formatDuration(9 * 60 + 5))

        val mid = FocusTimerState(
            phase = FocusPhase.RUNNING,
            title = "专注写代码",
            totalSeconds = 60 * 60,
            remainingSeconds = 30 * 60,
            elapsedSeconds = 30 * 60,
        )
        assertEquals(0.5f, mid.progress, 0.001f)
        assertEquals("30:00", mid.formattedRemaining)
        assertEquals(30, mid.formattedElapsedMinutes)

        val shortSession = FocusTimerState(
            phase = FocusPhase.COMPLETED,
            totalSeconds = 25 * 60,
            remainingSeconds = 25 * 60 - 20,
            elapsedSeconds = 20,
        )
        assertEquals(1, shortSession.formattedElapsedMinutes)
    }

    @Test
    fun parseVisionScheduleJson_extractsFieldsAndAppliesFallbacks() {
        val raw = """
            ```json
            {
              "title": "数据结构实验验收",
              "date": "2027-01-03",
              "startTime": "14:30",
              "endTime": "16:00",
              "category": "course",
              "location": "信息楼 B302",
              "note": "带好实验报告与源码"
            }
            ```
        """.trimIndent()

        val extracted = VisionCaptureEngine.parseVisionScheduleJson(raw, defaultDateKey = "2027-01-01")
        assertEquals("数据结构实验验收", extracted.title)
        assertEquals("2027-01-03", extracted.dateKey)
        assertEquals("14:30", extracted.startHm)
        assertEquals("16:00", extracted.endHm)
        assertEquals(ScheduleCategory.COURSE, extracted.category)
        assertEquals("地点：信息楼 B302 · 带好实验报告与源码", extracted.note)
    }

    @Test
    fun parseVisionScheduleJson_handlesMissingDateAndEndTime() {
        val raw = """{"title":"团队周会","date":"明天","startTime":"10:15","category":"meeting"}"""
        val extracted = VisionCaptureEngine.parseVisionScheduleJson(raw, defaultDateKey = "2027-01-01")
        assertEquals("团队周会", extracted.title)
        assertEquals("2027-01-01", extracted.dateKey)
        assertEquals("10:15", extracted.startHm)
        assertEquals("11:15", extracted.endHm)
        assertEquals(ScheduleCategory.MEETING, extracted.category)
    }
}
