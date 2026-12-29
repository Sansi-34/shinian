package com.shinian.app.core.time

import java.time.DayOfWeek
import java.time.Instant
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle
import java.util.Locale

object DateTimeUtils {
    private val DATE_KEY_FMT = DateTimeFormatter.ofPattern("yyyy-MM-dd")
    private val HM_FMT = DateTimeFormatter.ofPattern("HH:mm")
    private val CN_DATE_FMT = DateTimeFormatter.ofPattern("M月d日")
    private val CN_DATETIME_FMT = DateTimeFormatter.ofPattern("MM-dd HH:mm")
    private val YEAR_MONTH_FMT = DateTimeFormatter.ofPattern("yyyy年M月")

    fun systemZoneId(): ZoneId = ZoneId.systemDefault()

    fun systemTimezoneId(): String = systemZoneId().id

    fun todayDate(zoneId: ZoneId = systemZoneId()): LocalDate = LocalDate.now(zoneId)

    fun toDateKey(date: LocalDate): String = date.format(DATE_KEY_FMT)

    fun parseDateKey(raw: String): LocalDate? = runCatching {
        LocalDate.parse(raw.trim(), DATE_KEY_FMT)
    }.getOrNull()

    fun formatCnDate(date: LocalDate): String = date.format(CN_DATE_FMT)

    fun formatYearMonth(date: LocalDate): String = date.format(YEAR_MONTH_FMT)

    fun formatHm(epochMs: Long, zoneId: ZoneId = systemZoneId()): String =
        Instant.ofEpochMilli(epochMs).atZone(zoneId).toLocalTime().format(HM_FMT)

    fun formatCnDateTime(epochMs: Long, zoneId: ZoneId = systemZoneId()): String =
        Instant.ofEpochMilli(epochMs).atZone(zoneId).format(CN_DATETIME_FMT)

    fun formatRelativeTime(epochMs: Long, nowMs: Long = System.currentTimeMillis()): String {
        val diffSec = (nowMs - epochMs) / 1000L
        return when {
            diffSec < 60 -> "刚刚"
            diffSec < 3600 -> "${diffSec / 60} 分钟前"
            diffSec < 86400 -> "${diffSec / 3600} 小时前"
            diffSec < 86400 * 7 -> "${diffSec / 86400} 天前"
            else -> formatCnDateTime(epochMs)
        }
    }

    fun weekdayCn(date: LocalDate): String = when (date.dayOfWeek) {
        DayOfWeek.MONDAY -> "周一"
        DayOfWeek.TUESDAY -> "周二"
        DayOfWeek.WEDNESDAY -> "周三"
        DayOfWeek.THURSDAY -> "周四"
        DayOfWeek.FRIDAY -> "周五"
        DayOfWeek.SATURDAY -> "周六"
        DayOfWeek.SUNDAY -> "周日"
    }

    fun shortWeekdayCn(dayOfWeek: DayOfWeek): String = when (dayOfWeek) {
        DayOfWeek.MONDAY -> "一"
        DayOfWeek.TUESDAY -> "二"
        DayOfWeek.WEDNESDAY -> "三"
        DayOfWeek.THURSDAY -> "四"
        DayOfWeek.FRIDAY -> "五"
        DayOfWeek.SATURDAY -> "六"
        DayOfWeek.SUNDAY -> "日"
    }

    fun greetingForHour(hour: Int): String = when {
        hour < 6 -> "夜深了"
        hour < 12 -> "早安"
        hour < 18 -> "午安"
        else -> "晚上好"
    }

    fun currentBucket(hour: Int): String = when {
        hour < 12 -> "morning"
        hour < 18 -> "afternoon"
        else -> "evening"
    }

    fun bucketLabel(bucket: String): String = when (bucket) {
        "morning" -> "上午必做"
        "afternoon" -> "下午推进"
        "evening" -> "晚上收尾"
        else -> "暂缓备选"
    }

    fun dayStartMs(date: LocalDate, zoneId: ZoneId = systemZoneId()): Long =
        date.atStartOfDay(zoneId).toInstant().toEpochMilli()

    fun dayEndMs(date: LocalDate, zoneId: ZoneId = systemZoneId()): Long =
        date.plusDays(1).atStartOfDay(zoneId).toInstant().toEpochMilli()

    fun combineLocalDateTimeMs(
        date: LocalDate,
        hm: String,
        zoneId: ZoneId = systemZoneId(),
    ): Long? {
        val time = runCatching { LocalTime.parse(hm.trim(), HM_FMT) }.getOrNull() ?: return null
        return LocalDateTime.of(date, time).atZone(zoneId).toInstant().toEpochMilli()
    }

    fun epochToLocalDate(epochMs: Long, zoneId: ZoneId = systemZoneId()): LocalDate =
        Instant.ofEpochMilli(epochMs).atZone(zoneId).toLocalDate()

    fun weekDaysOf(anchor: LocalDate): List<LocalDate> {
        val monday = anchor.with(DayOfWeek.MONDAY)
        return (0L..6L).map { monday.plusDays(it) }
    }

    fun monthCalendarCells(yearMonthDate: LocalDate): List<LocalDate?> {
        val firstDay = yearMonthDate.withDayOfMonth(1)
        val leadingBlanks = firstDay.dayOfWeek.value - 1 // 周一为 0
        val daysInMonth = firstDay.lengthOfMonth()
        val cells = ArrayList<LocalDate?>(leadingBlanks + daysInMonth)
        repeat(leadingBlanks) { cells.add(null) }
        for (d in 1..daysInMonth) {
            cells.add(firstDay.withDayOfMonth(d))
        }
        while (cells.size % 7 != 0) {
            cells.add(null)
        }
        return cells
    }

    /**
     * 解析任务步骤中的时段与优先级标签，与拾念服务端 todaySnapshotService.ts 保持同一规则：
     * 例：`[上午 · P0] 完成数据结构复习`
     */
    data class ParsedTodoMeta(
        val bucket: String,
        val priority: String,
        val cleanTitle: String,
    )

    fun parseTodoMeta(step: String, scheduledHour: Int? = null): ParsedTodoMeta {
        val trimmed = step.trim()
        val match = Regex("^\\[([^\\]]{1,24})]\\s*(.*)$").find(trimmed)
            ?: Regex("^【([^】]{1,24})】\\s*(.*)$").find(trimmed)

        var bucket: String? = null
        var priority = "P1"
        var cleanTitle = trimmed

        if (match != null) {
            val tag = match.groupValues[1]
            val rest = match.groupValues[2].trim()
            bucket = when {
                Regex("上午|早上|早间|晨间|morning", RegexOption.IGNORE_CASE).containsMatchIn(tag) -> "morning"
                Regex("下午|午后|afternoon", RegexOption.IGNORE_CASE).containsMatchIn(tag) -> "afternoon"
                Regex("晚上|晚间|夜|收尾|evening", RegexOption.IGNORE_CASE).containsMatchIn(tag) -> "evening"
                Regex("暂缓|备选|有空|稍后|later", RegexOption.IGNORE_CASE).containsMatchIn(tag) -> "later"
                else -> null
            }
            priority = when {
                Regex("P0|紧急|必做|高优", RegexOption.IGNORE_CASE).containsMatchIn(tag) -> "P0"
                Regex("P2|低优|备选|有空", RegexOption.IGNORE_CASE).containsMatchIn(tag) -> "P2"
                else -> "P1"
            }
            if (bucket != null || Regex("P[012]", RegexOption.IGNORE_CASE).containsMatchIn(tag)) {
                cleanTitle = rest.ifEmpty { trimmed }
            }
        }

        val resolvedBucket = bucket ?: if (scheduledHour != null) currentBucket(scheduledHour) else "later"
        return ParsedTodoMeta(resolvedBucket, priority, cleanTitle)
    }

    fun formatTimezoneShort(zoneId: ZoneId = systemZoneId()): String =
        zoneId.getDisplayName(TextStyle.SHORT, Locale.CHINA)
}
