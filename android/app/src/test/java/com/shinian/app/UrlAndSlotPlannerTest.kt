package com.shinian.app

import com.shinian.app.core.preferences.AppPreferences
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.data.local.ScheduleEntity
import com.shinian.app.data.repository.ScheduleOccurrence
import com.shinian.app.ui.schedule.ScheduleViewModel
import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId

class UrlAndSlotPlannerTest {

    @Test
    fun normalizeServerUrl_cleansFullWidthAndFrontendPaths() {
        assertEquals(
            "http://192.168.1.10:3000",
            AppPreferences.normalizeServerUrl(" 192.168.1.10：3000/login "),
        )
        assertEquals(
            "https://notes.example.com/shinian",
            AppPreferences.normalizeServerUrl("https://notes.example.com/shinian/today#top"),
        )
        assertEquals(
            "http://10.0.2.2:3456",
            AppPreferences.normalizeServerUrl("http://10.0.2.2:3456/api/session/create"),
        )
    }

    @Test
    fun normalizeAiApiBaseUrl_stripsCompletionsSuffixAndSelectsScheme() {
        assertEquals(
            "https://api.deepseek.com/v1",
            AppPreferences.normalizeAiApiBaseUrl("api.deepseek.com/v1/chat/completions"),
        )
        assertEquals(
            "http://192.168.1.20:11434/v1",
            AppPreferences.normalizeAiApiBaseUrl("192.168.1.20：11434/v1/models"),
        )
    }

    @Test
    fun findNextFreeSlot_skipsConflictingScheduleBlocks() {
        val zone = ZoneId.of("Asia/Shanghai")
        val date = LocalDate.of(2026, 12, 30)
        val s1 = DateTimeUtils.combineLocalDateTimeMs(date, "09:00", zone)!!
        val e1 = DateTimeUtils.combineLocalDateTimeMs(date, "10:30", zone)!!
        val s2 = DateTimeUtils.combineLocalDateTimeMs(date, "10:30", zone)!!
        val e2 = DateTimeUtils.combineLocalDateTimeMs(date, "12:00", zone)!!
        val nowMs = DateTimeUtils.combineLocalDateTimeMs(date.minusDays(1), "20:00", zone)!!

        val dummy1 = ScheduleEntity(
            id = "sch-1", title = "高等数学", category = "course",
            startsAt = s1, endsAt = e1, timezone = zone.id, createdAt = 0L, updatedAt = 0L,
        )
        val dummy2 = ScheduleEntity(
            id = "sch-2", title = "操作系统实验", category = "study",
            startsAt = s2, endsAt = e2, timezone = zone.id, createdAt = 0L, updatedAt = 0L,
        )
        val occurrences = listOf(
            ScheduleOccurrence("o1", dummy1, s1, e1, false),
            ScheduleOccurrence("o2", dummy2, s2, e2, false),
        )

        val slot = ScheduleViewModel.findNextFreeSlot(
            date = date,
            dayOccurrences = occurrences,
            durationMinutes = 60,
            nowMs = nowMs,
            zone = zone,
        )
        assertEquals("12:00" to "13:00", slot)
    }
}
