/**
 * 空闲时间与冲突计算（确定性，不调用模型）。
 *
 * 全部时间以 UTC 毫秒参与计算；重复日程按**日程自身时区的本地墙钟时间**展开，
 * 因此夏令时切换后「每周三 09:00 的课」仍然是本地 09:00，而不是偏移后变成 08:00。
 *
 * 本模块不做任何写入，也没有模型调用：AI 只能通过 HTTP 拿到这里算出的候选时段。
 */
import { sqlite } from '../db/db';
import {
  addLocalDays, daysBetween, getZonedParts, parseLocalDate, resolveLocalDateTime,
  type Disambiguation, type LocalDate,
} from './timezone';

const MS_MINUTE = 60_000;
/** 单次查询最多展开的发生次数，防止超长重复规则把内存打满。 */
const MAX_OCCURRENCES = 2000;
/** 按天推进的硬上限（覆盖 62 天上限 + 提前 7 天与若干余量）。 */
const MAX_DAYS_SCAN = 400;

export type RecurrenceRule =
  | { freq: 'daily'; interval: number; until: number | null }
  | { freq: 'weekly'; interval: number; byWeekday: number[]; until: number | null };

export type Interval = { startsAt: number; endsAt: number };

export type Occurrence = {
  /** `${blockId}@${occurrenceStartAt}`，本次发生的稳定标识。 */
  occurrenceId: string;
  blockId: string;
  startsAt: number;
  endsAt: number;
  timezone: string;
  title: string | null;
  category: string;
  allDay: boolean;
  protectedBlock: boolean;
  attemptId: string | null;
  planId: string | null;
  planStepId: string | null;
  note: string | null;
  recurring: boolean;
  moved: boolean;
};

type BlockRow = {
  id: string; attemptId: string | null; title: string | null; category: string;
  allDay: number; location: string | null; source: string; topicId: string | null;
  planId: string | null; planStepId: string | null; protectedBlock: number;
  recurrenceJson: string | null; startsAt: number; endsAt: number; timezone: string;
  note: string | null; status: string; revision: number;
};

type ExceptionRow = {
  blockId: string; occurrenceStartAt: number; action: 'cancelled' | 'moved';
  overrideStartsAt: number | null; overrideEndsAt: number | null;
};

// ---- 重复规则 ---------------------------------------------------------------

function weekdayOf(date: LocalDate): number {
  const day = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  return day === 0 ? 7 : day;
}

export function parseRecurrence(raw: unknown): RecurrenceRule | null {
  if (raw === null || raw === undefined || raw === '') return null;
  let value: unknown = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const input = value as Record<string, unknown>;
  const freq = input.freq;
  const interval = input.interval ?? 1;
  const until = input.until ?? null;
  if (freq !== 'daily' && freq !== 'weekly') return null;
  if (typeof interval !== 'number' || !Number.isInteger(interval) || interval < 1 || interval > 52) return null;
  if (until !== null && (typeof until !== 'number' || !Number.isFinite(until))) return null;
  if (freq === 'daily') return { freq, interval, until: until as number | null };
  const byWeekday = input.byWeekday;
  if (!Array.isArray(byWeekday) || byWeekday.length === 0) return null;
  const days = [...new Set(byWeekday)];
  if (days.some((day) => typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 7)) return null;
  return { freq, interval, until: until as number | null, byWeekday: (days as number[]).sort((a, b) => a - b) };
}

// ---- 读取与展开 -------------------------------------------------------------

const selectBlocks = `
  SELECT id, attempt_id AS attemptId, title, category, all_day AS allDay, location, source,
         topic_id AS topicId, plan_id AS planId, plan_step_id AS planStepId,
         protected AS protectedBlock, recurrence_json AS recurrenceJson,
         starts_at AS startsAt, ends_at AS endsAt, timezone, note, status, revision
  FROM schedule_blocks`;

/** 读取与 [fromAt, toAt) 可能相交的全部有效日程（含重复系列的主行）。 */
export function loadActiveBlocks(fromAt: number, toAt: number): BlockRow[] {
  // 重复系列可能开始于很久以前，因此对带 recurrence 的行不按 starts_at 过滤。
  return sqlite
    .prepare(`${selectBlocks}
      WHERE status = 'active' AND (recurrence_json IS NOT NULL OR (starts_at < ? AND ends_at > ?))
      ORDER BY starts_at ASC, id ASC`)
    .all(toAt, fromAt) as BlockRow[];
}

function loadExceptions(blockIds: string[]): Map<string, ExceptionRow> {
  const map = new Map<string, ExceptionRow>();
  if (blockIds.length === 0) return map;
  const placeholders = blockIds.map(() => '?').join(',');
  const rows = sqlite
    .prepare(`SELECT block_id AS blockId, occurrence_start_at AS occurrenceStartAt, action,
        override_starts_at AS overrideStartsAt, override_ends_at AS overrideEndsAt
      FROM schedule_occurrence_exceptions WHERE block_id IN (${placeholders})`)
    .all(...blockIds) as ExceptionRow[];
  for (const row of rows) map.set(`${row.blockId}@${row.occurrenceStartAt}`, row);
  return map;
}

const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number) =>
  aStart < bEnd && aEnd > bStart;

/** 本地时间解析：DST 不存在的时间回退一小时；歧义时间取较早者，两者都记录在 basis 中。 */
function resolveLocal(date: LocalDate, hour: number, minute: number, timezone: string):
  { utc: number; note: 'ok' | 'nonexistent_fallback' | 'ambiguous_earlier' } | null {
  const time = { hour, minute, text: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
  const result = resolveLocalDateTime(date, time, timezone, 'earlier' as Disambiguation);
  if (result.kind === 'ok') return { utc: result.utc, note: 'ok' };
  if (result.kind === 'ambiguous') return { utc: result.earlier, note: 'ambiguous_earlier' };
  // 夏令时跳过的本地时间：顺延一小时再解析，保证系列不中断。
  const shifted = resolveLocalDateTime(
    date,
    { hour: hour + 1, minute, text: `${String(hour + 1).padStart(2, '0')}:${String(minute).padStart(2, '0')}` },
    timezone,
    'earlier',
  );
  if (shifted.kind === 'ok') return { utc: shifted.utc, note: 'nonexistent_fallback' };
  if (shifted.kind === 'ambiguous') return { utc: shifted.earlier, note: 'ambiguous_earlier' };
  return null;
}

export type ExpandResult = {
  occurrences: Occurrence[];
  stats: { blocks: number; recurringSeries: number; expanded: number; skippedByException: number; truncated: boolean; dstNotes: string[] };
};

/** 把日程（含重复系列）展开成落在 [fromAt, toAt) 内的具体发生。 */
export function expandOccurrences(fromAt: number, toAt: number): ExpandResult {
  const blocks = loadActiveBlocks(fromAt, toAt);
  const exceptions = loadExceptions(blocks.map((block) => block.id));
  const occurrences: Occurrence[] = [];
  const dstNotes = new Set<string>();
  let recurringSeries = 0;
  let skippedByException = 0;
  let truncated = false;

  const push = (block: BlockRow, occurrenceStartAt: number, startsAt: number, endsAt: number, moved: boolean) => {
    if (occurrences.length >= MAX_OCCURRENCES) {
      truncated = true;
      return;
    }
    occurrences.push({
      occurrenceId: `${block.id}@${occurrenceStartAt}`,
      blockId: block.id,
      startsAt,
      endsAt,
      timezone: block.timezone,
      title: block.title,
      category: block.category,
      allDay: block.allDay === 1,
      protectedBlock: block.protectedBlock === 1,
      attemptId: block.attemptId,
      planId: block.planId,
      planStepId: block.planStepId,
      note: block.note,
      recurring: block.recurrenceJson !== null,
      moved,
    });
  };

  for (const block of blocks) {
    const rule = parseRecurrence(block.recurrenceJson);
    if (!rule) {
      if (!overlaps(block.startsAt, block.endsAt, fromAt, toAt)) continue;
      const exception = exceptions.get(`${block.id}@${block.startsAt}`);
      if (exception?.action === 'cancelled') {
        skippedByException += 1;
        continue;
      }
      if (exception?.action === 'moved' && exception.overrideStartsAt !== null && exception.overrideEndsAt !== null) {
        if (!overlaps(exception.overrideStartsAt, exception.overrideEndsAt, fromAt, toAt)) continue;
        push(block, block.startsAt, exception.overrideStartsAt, exception.overrideEndsAt, true);
        continue;
      }
      push(block, block.startsAt, block.startsAt, block.endsAt, false);
      continue;
    }

    recurringSeries += 1;
    // 保持墙钟时长，而不是墙钟结束时间：跨夏令时时长不变更可预测。
    const duration = block.endsAt - block.startsAt;
    const startParts = getZonedParts(block.startsAt, block.timezone);
    const masterDate: LocalDate = {
      year: startParts.year, month: startParts.month, day: startParts.day,
      text: `${String(startParts.year).padStart(4, '0')}-${String(startParts.month).padStart(2, '0')}-${String(startParts.day).padStart(2, '0')}`,
    };

    const fromParts = getZonedParts(fromAt, block.timezone);
    const fromDate = parseLocalDate(
      `${String(fromParts.year).padStart(4, '0')}-${String(fromParts.month).padStart(2, '0')}-${String(fromParts.day).padStart(2, '0')}`,
    );
    if (!fromDate) continue;

    // 从查询起点前 7 天开始按本地日推进，避免从很久以前一天天爬。
    let cursor = addLocalDays(fromDate, -7);
    const baseDays = daysBetween(masterDate, cursor);

    for (let step = 0; step < MAX_DAYS_SCAN; step += 1) {
      const n = baseDays + step;
      const matches = n >= 0 && (
        rule.freq === 'daily'
          ? n % rule.interval === 0
          : Math.floor(n / 7) % rule.interval === 0 && rule.byWeekday.includes(weekdayOf(cursor))
      );
      if (matches) {
        const resolved = resolveLocal(cursor, startParts.hour, startParts.minute, block.timezone);
        if (resolved) {
          if (resolved.note !== 'ok') dstNotes.add(`${block.id}:${resolved.note}`);
          const occurrenceStartAt = resolved.utc;
          if (rule.until !== null && occurrenceStartAt > rule.until) break;
          if (occurrenceStartAt >= block.startsAt && occurrenceStartAt <= toAt) {
            const exception = exceptions.get(`${block.id}@${occurrenceStartAt}`);
            if (exception?.action === 'cancelled') {
              skippedByException += 1;
            } else if (exception?.action === 'moved' && exception.overrideStartsAt !== null && exception.overrideEndsAt !== null) {
              if (overlaps(exception.overrideStartsAt, exception.overrideEndsAt, fromAt, toAt)) {
                push(block, occurrenceStartAt, exception.overrideStartsAt, exception.overrideEndsAt, true);
              }
            } else if (overlaps(occurrenceStartAt, occurrenceStartAt + duration, fromAt, toAt)) {
              push(block, occurrenceStartAt, occurrenceStartAt, occurrenceStartAt + duration, false);
            }
          }
        }
      }
      cursor = addLocalDays(cursor, 1);
      // 已经超过查询终点就停
      const cursorStart = resolveLocal(cursor, 0, 0, block.timezone);
      if (cursorStart && cursorStart.utc > toAt + 2 * 24 * 60 * MS_MINUTE) break;
    }
  }

  occurrences.sort((a, b) => a.startsAt - b.startsAt || a.occurrenceId.localeCompare(b.occurrenceId));
  return {
    occurrences,
    stats: {
      blocks: blocks.length,
      recurringSeries,
      expanded: occurrences.length,
      skippedByException,
      truncated,
      dstNotes: [...dstNotes],
    },
  };
}

// ---- 冲突 -------------------------------------------------------------------

export type ConflictPair = {
  a: Occurrence; b: Occurrence;
  startsAt: number; endsAt: number;
  minutes: number;
  involvesProtected: boolean;
  samePlanStep: boolean;
};

export function findConflicts(occurrences: Occurrence[]): ConflictPair[] {
  const pairs: ConflictPair[] = [];
  for (let i = 0; i < occurrences.length; i += 1) {
    for (let j = i + 1; j < occurrences.length; j += 1) {
      const a = occurrences[i];
      const b = occurrences[j];
      // 已按 startsAt 排序，b 更晚；b 开始晚于 a 结束即不可能再相交
      if (b.startsAt >= a.endsAt) break;
      if (!overlaps(a.startsAt, a.endsAt, b.startsAt, b.endsAt)) continue;
      const startsAt = Math.max(a.startsAt, b.startsAt);
      const endsAt = Math.min(a.endsAt, b.endsAt);
      pairs.push({
        a, b, startsAt, endsAt,
        minutes: Math.round((endsAt - startsAt) / MS_MINUTE),
        involvesProtected: a.protectedBlock || b.protectedBlock,
        samePlanStep: Boolean(a.planStepId) && a.planStepId === b.planStepId && a.planId === b.planId,
      });
    }
  }
  return pairs;
}

export function mergeBusy(occurrences: Occurrence[]): Interval[] {
  const sorted = [...occurrences].sort((a, b) => a.startsAt - b.startsAt);
  const merged: Interval[] = [];
  for (const item of sorted) {
    const last = merged[merged.length - 1];
    if (last && item.startsAt <= last.endsAt) {
      last.endsAt = Math.max(last.endsAt, item.endsAt);
    } else {
      merged.push({ startsAt: item.startsAt, endsAt: item.endsAt });
    }
  }
  return merged;
}

// ---- 空闲候选 ---------------------------------------------------------------

export type AvailabilityInput = {
  fromAt: number; toAt: number; timezone: string;
  /** 用户可用时段（本地分钟数），默认 08:00–22:00。 */
  dayStartMinute: number; dayEndMinute: number;
  weekdays: number[]; // 1=周一 .. 7=周日
  minMinutes: number;
  bufferMinutes: number;
  excludeCategories: string[];
};

export type Candidate = { startsAt: number; endsAt: number; minutes: number };

export function computeAvailability(input: AvailabilityInput) {
  const expand = expandOccurrences(input.fromAt, input.toAt);
  const considered = expand.occurrences.filter((item) => !input.excludeCategories.includes(item.category));
  const busy = mergeBusy(considered);

  const candidates: Candidate[] = [];
  const fromParts = getZonedParts(input.fromAt, input.timezone);
  const fromDate = parseLocalDate(
    `${String(fromParts.year).padStart(4, '0')}-${String(fromParts.month).padStart(2, '0')}-${String(fromParts.day).padStart(2, '0')}`,
  );
  const dstNotes = new Set(expand.stats.dstNotes);

  if (fromDate) {
    let cursor = fromDate;
    for (let day = 0; day < MAX_DAYS_SCAN; day += 1) {
      const dayStart = resolveLocal(cursor, Math.floor(input.dayStartMinute / 60), input.dayStartMinute % 60, input.timezone);
      const dayEnd = resolveLocal(cursor, Math.floor(input.dayEndMinute / 60), input.dayEndMinute % 60, input.timezone);
      if (dayStart && dayEnd) {
        if (dayStart.note !== 'ok') dstNotes.add(`window:${dayStart.note}`);
        // 只处理与查询区间相交的部分，并夹在 [fromAt, toAt) 内
        const winStart = Math.max(dayStart.utc, input.fromAt);
        const winEnd = Math.min(dayEnd.utc, input.toAt);
        if (winStart < winEnd && input.weekdays.includes(weekdayOf(cursor))) {
          let cursorAt = winStart;
          for (const block of busy) {
            if (block.endsAt <= cursorAt) continue;
            if (block.startsAt >= winEnd) break;
            const gapStart = cursorAt + (cursorAt === winStart ? 0 : input.bufferMinutes * MS_MINUTE);
            const gapEnd = block.startsAt - input.bufferMinutes * MS_MINUTE;
            if (gapEnd - gapStart >= input.minMinutes * MS_MINUTE) {
              candidates.push({
                startsAt: gapStart, endsAt: gapEnd,
                minutes: Math.round((gapEnd - gapStart) / MS_MINUTE),
              });
            }
            cursorAt = Math.max(cursorAt, block.endsAt);
          }
          if (winEnd - cursorAt >= input.minMinutes * MS_MINUTE) {
            candidates.push({
              startsAt: cursorAt, endsAt: winEnd,
              minutes: Math.round((winEnd - cursorAt) / MS_MINUTE),
            });
          }
        }
      }
      const nextDate = addLocalDays(cursor, 1);
      const nextStart = resolveLocal(nextDate, 0, 0, input.timezone);
      if (nextStart && nextStart.utc >= input.toAt) break;
      cursor = nextDate;
    }
  }

  return {
    candidates,
    busy,
    occurrences: expand.occurrences,
    conflicts: findConflicts(considered),
    stats: expand.stats,
    dstNotes: [...dstNotes],
  };
}
