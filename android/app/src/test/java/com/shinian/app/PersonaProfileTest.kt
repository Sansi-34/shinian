package com.shinian.app

import com.shinian.app.core.preferences.AccentColorPreset
import com.shinian.app.core.preferences.Chronotype
import com.shinian.app.core.preferences.MbtiType
import com.shinian.app.core.preferences.PersonaProfile
import com.shinian.app.core.preferences.TodayModuleKey
import com.shinian.app.core.time.DateTimeUtils
import com.shinian.app.ui.schedule.ScheduleViewModel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.ZoneId

class PersonaProfileTest {

    @Test
    fun applyMbtiPreset_preservesNicknameAndAppliesRecommendations() {
        val base = PersonaProfile(nickname = "阿明", personalBio = "热爱系统底层与开源")
        val applied = PersonaProfile.applyMbtiPreset(base, MbtiType.INTJ)

        assertEquals("阿明", applied.nickname)
        assertEquals("热爱系统底层与开源", applied.personalBio)
        assertEquals("INTJ", applied.mbtiCode)
        assertEquals(90, applied.focusDurationMinutes)
        assertEquals(AccentColorPreset.MIST_LAVENDER, applied.accentPreset)
        assertTrue(applied.buildAiSystemDirective().contains("INTJ"))
        assertTrue(applied.buildAiSystemDirective().contains("阿明"))
    }

    @Test
    fun todayModuleEncoding_preservesOrderAndRecoversMissingKeys() {
        val decoded = TodayModuleKey.decodeOrder("focus_actions,recent_thoughts")
        assertEquals(4, decoded.size)
        assertEquals(TodayModuleKey.FOCUS_ACTIONS, decoded[0])
        assertEquals(TodayModuleKey.RECENT_THOUGHTS, decoded[1])
    }

    @Test
    fun smartSlotPlanner_respectsNightOwlChronotypeAnd90mFocusBlock() {
        val zone = ZoneId.of("Asia/Shanghai")
        val targetDate = LocalDate.of(2026, 12, 31)
        val nowMs = DateTimeUtils.combineLocalDateTimeMs(targetDate.minusDays(1), "20:00", zone)!!

        val slot = ScheduleViewModel.findNextFreeSlot(
            date = targetDate,
            dayOccurrences = emptyList(),
            durationMinutes = 90,
            chronotype = Chronotype.NIGHT_OWL,
            nowMs = nowMs,
            zone = zone,
        )
        // 夜猫子首选起始时间 14:00，90 分钟心流块应推荐 14:00-15:30 而非 09:00
        assertEquals("14:00" to "15:30", slot)
    }
}
