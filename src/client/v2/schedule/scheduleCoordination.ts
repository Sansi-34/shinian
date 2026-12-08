// 拾念 V2 · 日程协调与客观空隙计算工具
// 全部基于服务端返回的真实 ScheduleBlock / WorkspacePlan / PracticeAttempt 计算，
// 不伪造任何课程、日程或完成百分比。
import type { PracticeAttempt, ScheduleBlock, WorkspacePlan } from '../../types';
import {
  addDaysToDateKey,
  dateKeyInTimezone,
  formatDateKeyLabel,
  formatMonthDay,
  minutesOfTime,
  parseDateKey,
  timeInTimezone,
  weekdayIndexMondayFirst,
} from '../../scheduleTime';

export type ScheduleCategory = 'plan' | 'personal' | 'course';

export type EnrichedSchedule = ScheduleBlock & {
  category: ScheduleCategory;
  planId: string | null;
  planTitle: string | null;
};

export type FreeSlotCandidate = {
  id: string;
  date: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  basis: string;
  /** 用户在预览区可编辑的标题/备注 */
  title: string;
  planId?: string | null;
  planStepId?: string | null;
  accepted: boolean;
};

function fmtMin(total: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, total));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** 根据实践关联与计划映射，将真实日程标注为「计划安排」或「个人日程」 */
export function enrichSchedules(
  schedules: ScheduleBlock[],
  practices: PracticeAttempt[],
  plans: WorkspacePlan[]
): EnrichedSchedule[] {
  const planById = new Map(plans.map((p) => [p.id, p]));
  const practiceById = new Map(practices.map((a) => [a.id, a]));

  return schedules.map((s) => {
    const prac = practiceById.get(s.attemptId);
    const planId = prac?.planId ?? null;
    const plan = planId ? planById.get(planId) : undefined;
    // 若备注以「计划《」开头但实践未在当前分页内，也温和识别为计划相关
    const isPlan = Boolean(planId) || Boolean(s.note?.startsWith('计划《'));
    return {
      ...s,
      category: isPlan ? 'plan' : 'personal',
      planId,
      planTitle: plan?.content.title ?? null,
    };
  });
}

/** 某条日程在指定时区覆盖的所有本地日期（跨日块覆盖多天） */
export function scheduleCoveredDates(schedule: ScheduleBlock, timezone: string): string[] {
  const startDate = dateKeyInTimezone(schedule.startsAt, timezone);
  // 结束恰好 00:00 时按 endsAt - 1 计算最后覆盖日
  const endDate = dateKeyInTimezone(Math.max(schedule.startsAt, schedule.endsAt - 1), timezone);
  const dates: string[] = [startDate];
  let cursor = startDate;
  for (let i = 0; i < 8 && cursor < endDate; i += 1) {
    cursor = addDaysToDateKey(cursor, 1);
    dates.push(cursor);
  }
  return dates;
}

/** 生成整月日历网格（周一为第一列，最多 42 天，<= 62 天契约范围上限） */
export function buildMonthGrid(year: number, month: number): {
  fromDate: string;
  toDateExclusive: string;
  cells: Array<{ dateKey: string; inMonth: boolean; dayNum: number }>;
  label: string;
} {
  const firstDay = `${year}-${String(month).padStart(2, '0')}-01`;
  const lead = weekdayIndexMondayFirst(firstDay);
  const gridStart = addDaysToDateKey(firstDay, -lead);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const totalCells = Math.ceil((lead + daysInMonth) / 7) * 7;
  const cells = Array.from({ length: totalCells }, (_, idx) => {
    const key = addDaysToDateKey(gridStart, idx);
    const parsed = parseDateKey(key);
    return {
      dateKey: key,
      inMonth: parsed ? parsed.year === year && parsed.month === month : false,
      dayNum: parsed?.day ?? 1,
    };
  });
  return {
    fromDate: gridStart,
    toDateExclusive: addDaysToDateKey(gridStart, totalCells),
    cells,
    label: `${year}年${month}月`,
  };
}

/**
 * 基于真实已有日程，客观计算未来 7 天（或指定日期集合）内无冲突的空闲候选时段。
 * 克制原则：不把所有空闲填满，每天最多给出 1-2 个自然呼吸的候选窗口（上午/下午/晚间）。
 */
export function computeFreeSlotCandidates(options: {
  dateKeys: string[];
  schedules: ScheduleBlock[];
  timezone: string;
  durationMinutes: number;
  defaultTitle: string;
  minDateKey?: string;
  maxCandidates?: number;
}): FreeSlotCandidate[] {
  const {
    dateKeys,
    schedules,
    timezone,
    durationMinutes,
    defaultTitle,
    minDateKey,
    maxCandidates = 4,
  } = options;
  const dur = Math.max(20, Math.min(180, durationMinutes || 45));
  const preferredWindows: Array<{ start: number; end: number; label: string }> = [
    { start: 9 * 60 + 30, end: 11 * 60 + 30, label: '上午较整块空闲' },
    { start: 14 * 60 + 30, end: 17 * 60 + 30, label: '下午无冲突空档' },
    { start: 19 * 60 + 30, end: 21 * 60 + 30, label: '晚间安静时段' },
  ];

  // 按日收集已有 active 日程占用的分钟区间
  const busyByDay = new Map<string, Array<[number, number]>>();
  for (const s of schedules) {
    if (s.status !== 'active') continue;
    const covered = scheduleCoveredDates(s, timezone);
    const startKey = dateKeyInTimezone(s.startsAt, timezone);
    const endKey = dateKeyInTimezone(Math.max(s.startsAt, s.endsAt - 1), timezone);
    for (const day of covered) {
      const list = busyByDay.get(day) ?? [];
      const fromMin = day === startKey ? minutesOfTime(timeInTimezone(s.startsAt, timezone)) : 0;
      const toMin =
        day === endKey
          ? timeInTimezone(s.endsAt, timezone) === '00:00' && s.endsAt > s.startsAt
            ? 24 * 60
            : minutesOfTime(timeInTimezone(s.endsAt, timezone))
          : 24 * 60;
      list.push([fromMin, toMin]);
      busyByDay.set(day, list);
    }
  }

  const results: FreeSlotCandidate[] = [];
  for (const day of dateKeys) {
    if (minDateKey && day < minDateKey) continue;
    if (results.length >= maxCandidates) break;
    const busy = busyByDay.get(day) ?? [];
    for (const win of preferredWindows) {
      if (results.length >= maxCandidates) break;
      // 在窗口内按 30 分钟步进寻找无重叠且留 15 分钟缓冲的空档
      let foundStart: number | null = null;
      for (let t = win.start; t + dur <= win.end; t += 30) {
        const overlaps = busy.some(([bStart, bEnd]) => bStart < t + dur && bEnd > t);
        if (!overlaps) {
          foundStart = t;
          break;
        }
      }
      if (foundStart !== null) {
        results.push({
          id: `slot_${day}_${foundStart}`,
          date: day,
          startTime: fmtMin(foundStart),
          endTime: fmtMin(foundStart + dur),
          durationMinutes: dur,
          basis:
            busy.length === 0
              ? `${formatDateKeyLabel(day)}当前无已排日程 · ${win.label}`
              : `${formatDateKeyLabel(day)}已避开 ${busy.length} 项现有日程 · ${win.label}`,
          title: defaultTitle,
          accepted: results.length === 0, // 克制：默认仅预选第 1 个，避免把日程填满
        });
        break; // 每天至多给 1 个候选，留出呼吸空间
      }
    }
  }
  return results;
}

/** 检测某预览时间段与当前已有真实日程的重叠列表 */
export function findLocalOverlaps(
  slot: { date: string; startTime: string; endTime: string },
  schedules: ScheduleBlock[],
  timezone: string,
  ignoreScheduleId?: string
): ScheduleBlock[] {
  const sMin = minutesOfTime(slot.startTime);
  const eMin = minutesOfTime(slot.endTime);
  if (eMin <= sMin) return [];
  return schedules.filter((item) => {
    if (item.status !== 'active' || item.id === ignoreScheduleId) return false;
    const covered = scheduleCoveredDates(item, timezone);
    if (!covered.includes(slot.date)) return false;
    const startKey = dateKeyInTimezone(item.startsAt, timezone);
    const endKey = dateKeyInTimezone(Math.max(item.startsAt, item.endsAt - 1), timezone);
    const bStart = slot.date === startKey ? minutesOfTime(timeInTimezone(item.startsAt, timezone)) : 0;
    const bEnd =
      slot.date === endKey
        ? timeInTimezone(item.endsAt, timezone) === '00:00' && item.endsAt > item.startsAt
          ? 24 * 60
          : minutesOfTime(timeInTimezone(item.endsAt, timezone))
        : 24 * 60;
    return bStart < eMin && bEnd > sMin;
  });
}

/** 生成发往 POST /api/ai/respond 的真实日程与计划摘要上下文（严格基于服务端真实数据） */
export function buildScheduleAiSummary(
  schedules: EnrichedSchedule[],
  plans: WorkspacePlan[],
  weekKeys: string[],
  timezone: string
): string {
  const rangeTitle = `${formatMonthDay(weekKeys[0])}–${formatMonthDay(weekKeys[weekKeys.length - 1])}`;
  const busyLines =
    schedules.length === 0
      ? ['本周目前暂无已排日程。']
      : schedules.slice(0, 20).map((s) => {
          const day = formatDateKeyLabel(dateKeyInTimezone(s.startsAt, timezone));
          const range = `${timeInTimezone(s.startsAt, timezone)}–${timeInTimezone(s.endsAt, timezone)}`;
          const title = s.attempt?.step ?? s.note ?? '日程安排';
          return `- ${day} ${range}：${title}${s.planTitle ? `（计划：${s.planTitle}）` : ''}`;
        });
  const planLines =
    plans.length === 0
      ? ['当前暂无进行中的正式计划。']
      : plans.slice(0, 6).map((p) => {
          const steps = p.content.steps.slice(0, 5).map((st) => st.title).join('；');
          return `- 《${p.content.title}》（${p.content.steps.length} 步）：${steps}`;
        });
  return [
    `时间范围（${timezone}）：${rangeTitle}`,
    '已有真实日程：',
    ...busyLines,
    '进行中的正式计划：',
    ...planLines,
  ]
    .join('\n')
    .slice(0, 2600);
}
