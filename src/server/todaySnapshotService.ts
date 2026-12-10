/**
 * 今日实况快照服务（DAILY-PLANNER-001）
 *
 * 为两个核心场景提供一致、确定性的「今日视野」：
 *  1. 首页右上角「今日清单」抽屉（GET /api/today/overview）；
 *  2. AI 伙伴对话与今日时段规划（contextEngine / dailyPlannerService）。
 *
 * 纪律：
 *  - 纯本地只读查询 SQLite，绝不读取长期记忆表 `memories`（不混入记忆派生内容）；
 *  - 时区复用 timezone.ts 的 IANA 解析与 zonedDayStart，绝不硬编码偏移；
 *  - 为 AI 生成的 `aiBrief` 不包含未声明的内部 ref 字符串，确保与 outboundGuard 100% 自洽。
 */
import { sqlite } from '../db/db';
import { listSchedulesInRange, type ScheduleBlock } from './scheduleService';
import {
  DEFAULT_TIMEZONE,
  addLocalDays,
  getZonedParts,
  normalizeTimezone,
  zonedDayStart,
  type LocalDate,
} from './timezone';

export type TimeBucket = 'morning' | 'afternoon' | 'evening' | 'later';
export type PlanPriority = 'P0' | 'P1' | 'P2';

export const TIME_BUCKET_LABEL: Record<TimeBucket, string> = {
  morning: '上午必做',
  afternoon: '下午推进',
  evening: '晚上收尾',
  later: '暂缓备选',
};

export interface TodayScheduleItem {
  id: string;
  attemptId: string;
  title: string;
  startTime: string;
  endTime: string;
  startsAt: number;
  endsAt: number;
  bucket: TimeBucket;
  state: string;
  note: string | null;
}

export interface TodayTodoItem {
  id: string;
  captureId: string | null;
  step: string;
  cleanTitle: string;
  bucket: TimeBucket;
  priority: PlanPriority;
  state: string;
  completed: boolean;
  revision: number;
  scheduledStartTime: string | null;
  scheduledEndTime: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TodayDiarySummary {
  id: string;
  dateKey: string;
  title: string;
  status: string;
}

export interface TodayOverview {
  dateKey: string;
  weekday: string;
  localTime: string;
  currentBucket: Exclude<TimeBucket, 'later'>;
  timezone: string;
  schedules: TodayScheduleItem[];
  todos: TodayTodoItem[];
  buckets: Record<TimeBucket, TodayTodoItem[]>;
  recentDiaries: TodayDiarySummary[];
  counts: {
    schedules: number;
    todos: number;
    p0Todos: number;
    completedToday: number;
  };
}

/** 传给模型的精简今日实况（不含任何记忆或内部 ref 标识）。 */
export interface TodayBriefForAi {
  currentTimeLabel: string;
  dateKey: string;
  weekday: string;
  currentBucketLabel: string;
  timezone: string;
  todaySchedules: string[];
  openTodos: string[];
  hasPersonalData: boolean;
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function bucketOfHour(hour: number): Exclude<TimeBucket, 'later'> {
  if (hour < 12) return 'morning';
  if (hour < 18) return 'afternoon';
  return 'evening';
}

function formatHm(ms: number, timezone: string): { text: string; hour: number } {
  const parts = getZonedParts(ms, timezone);
  return { text: `${pad2(parts.hour)}:${pad2(parts.minute)}`, hour: parts.hour };
}

/**
 * 从待办标题前缀解析可选的时段与优先级标记，例如：
 * `[上午 · P0] 完成登录页报错修复` / `[下午·P1] 写周报` / `[暂缓] 调研主题配色`
 */
export function parseTodoBucketAndPriority(
  step: string,
  scheduledHour?: number | null,
): { bucket: TimeBucket; priority: PlanPriority; cleanTitle: string } {
  const trimmed = step.trim();
  const prefixMatch = trimmed.match(/^[\[【]\s*([^\]】]{1,24})\s*[\]】]\s*(.*)$/);
  let bucket: TimeBucket | null = null;
  let priority: PlanPriority = 'P1';
  let cleanTitle = trimmed;

  if (prefixMatch) {
    const tag = prefixMatch[1] ?? '';
    const rest = (prefixMatch[2] ?? '').trim();
    if (/上午|早上|早间|晨间|morning/i.test(tag)) bucket = 'morning';
    else if (/下午|午后|afternoon/i.test(tag)) bucket = 'afternoon';
    else if (/晚上|晚间|夜|收尾|evening/i.test(tag)) bucket = 'evening';
    else if (/暂缓|备选|有空|稍后|later/i.test(tag)) bucket = 'later';

    if (/P0|紧急|必做|高优/i.test(tag)) priority = 'P0';
    else if (/P2|低优|备选|有空/i.test(tag)) priority = 'P2';
    else if (/P1|中优/i.test(tag)) priority = 'P1';

    if (bucket !== null || /P[012]/i.test(tag)) {
      cleanTitle = rest || trimmed;
    }
  }

  if (!bucket) {
    if (typeof scheduledHour === 'number') {
      bucket = bucketOfHour(scheduledHour);
    } else {
      bucket = 'later';
    }
  }

  return { bucket, priority, cleanTitle };
}

export function formatTodoPrefix(bucket: TimeBucket, priority: PlanPriority): string {
  const bucketShort: Record<TimeBucket, string> = {
    morning: '上午',
    afternoon: '下午',
    evening: '晚上',
    later: '备选',
  };
  return `[${bucketShort[bucket]} · ${priority}]`;
}

export function getTodayOverview(options: { timezone?: string | null; nowMs?: number } = {}): TodayOverview {
  const timezone = normalizeTimezone(options.timezone) ?? DEFAULT_TIMEZONE;
  const nowMs = options.nowMs ?? Date.now();
  const parts = getZonedParts(nowMs, timezone);
  const localDate: LocalDate = {
    year: parts.year,
    month: parts.month,
    day: parts.day,
    text: `${String(parts.year).padStart(4, '0')}-${pad2(parts.month)}-${pad2(parts.day)}`,
  };
  const weekdayIdx = new Date(Date.UTC(parts.year, parts.month - 1, parts.day)).getUTCDay();
  const weekday = WEEKDAYS[weekdayIdx] ?? '今天';
  const localTime = `${pad2(parts.hour)}:${pad2(parts.minute)}`;
  const currentBucket = bucketOfHour(parts.hour);

  const dayStart = zonedDayStart(localDate, timezone);
  const dayEnd = zonedDayStart(addLocalDays(localDate, 1), timezone);

  let rawSchedules: ScheduleBlock[] = [];
  try {
    rawSchedules = listSchedulesInRange(dayStart, dayEnd);
  } catch {
    rawSchedules = [];
  }

  const scheduleByAttempt = new Map<string, { startTime: string; endTime: string; startHour: number }>();
  const schedules: TodayScheduleItem[] = rawSchedules.map((block) => {
    const start = formatHm(block.startsAt, timezone);
    const end = formatHm(block.endsAt, timezone);
    if (!scheduleByAttempt.has(block.attemptId)) {
      scheduleByAttempt.set(block.attemptId, {
        startTime: start.text,
        endTime: end.text,
        startHour: start.hour,
      });
    }
    const rawTitle = block.attempt?.step || block.capture?.rawText || block.note || '已安排事项';
    const parsed = parseTodoBucketAndPriority(rawTitle, start.hour);
    return {
      id: block.id,
      attemptId: block.attemptId,
      title: parsed.cleanTitle.slice(0, 120),
      startTime: start.text,
      endTime: end.text,
      startsAt: block.startsAt,
      endsAt: block.endsAt,
      bucket: bucketOfHour(start.hour),
      state: block.attempt?.state ?? 'todo',
      note: block.note,
    };
  });

  type AttemptTodoRow = {
    id: string;
    capture_id: string | null;
    step: string;
    state: string;
    revision: number;
    created_at: number;
    updated_at: number;
  };
  let attemptRows: AttemptTodoRow[] = [];
  try {
    attemptRows = sqlite
      .prepare(
        `SELECT a.id, a.capture_id, a.step, a.state, a.revision, a.created_at, a.updated_at
           FROM attempts a
           LEFT JOIN captures c ON c.id = a.capture_id
          WHERE (
                  a.state IN ('todo', 'in_progress')
                  OR (a.state = 'done' AND a.updated_at >= ? AND a.updated_at < ?)
                )
            AND (c.id IS NULL OR c.archived_at IS NULL)
          ORDER BY a.created_at DESC
          LIMIT 30`,
      )
      .all(dayStart, dayEnd) as AttemptTodoRow[];
  } catch {
    attemptRows = [];
  }

  const priorityRank: Record<PlanPriority, number> = { P0: 0, P1: 1, P2: 2 };
  const todos: TodayTodoItem[] = attemptRows.map((row) => {
    const sched = scheduleByAttempt.get(row.id) ?? null;
    const parsed = parseTodoBucketAndPriority(row.step, sched?.startHour ?? null);
    return {
      id: row.id,
      captureId: row.capture_id,
      step: row.step,
      cleanTitle: parsed.cleanTitle,
      bucket: parsed.bucket,
      priority: parsed.priority,
      state: row.state,
      completed: row.state === 'done',
      revision: row.revision ?? 1,
      scheduledStartTime: sched?.startTime ?? null,
      scheduledEndTime: sched?.endTime ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });

  const buckets: Record<TimeBucket, TodayTodoItem[]> = {
    morning: [],
    afternoon: [],
    evening: [],
    later: [],
  };
  for (const todo of todos) {
    buckets[todo.bucket].push(todo);
  }
  for (const key of Object.keys(buckets) as TimeBucket[]) {
    buckets[key].sort(
      (a, b) =>
        priorityRank[a.priority] - priorityRank[b.priority]
        || (a.scheduledStartTime ?? '99:99').localeCompare(b.scheduledStartTime ?? '99:99')
        || b.createdAt - a.createdAt,
    );
  }

  let recentDiaries: TodayDiarySummary[] = [];
  try {
    recentDiaries = sqlite
      .prepare(
        `SELECT id, date_key AS dateKey, title, status
           FROM growth_diaries
          WHERE status <> 'dismissed'
          ORDER BY date_key DESC, updated_at DESC
          LIMIT 3`,
      )
      .all() as TodayDiarySummary[];
  } catch {
    recentDiaries = [];
  }

  const openOnly = todos.filter((t) => !t.completed);
  const completedToday = todos.length - openOnly.length;

  return {
    dateKey: localDate.text,
    weekday,
    localTime,
    currentBucket,
    timezone,
    schedules,
    todos,
    buckets,
    recentDiaries,
    counts: {
      schedules: schedules.length,
      todos: openOnly.length,
      p0Todos: openOnly.filter((t) => t.priority === 'P0').length,
      completedToday,
    },
  };
}

/**
 * 组装给 AI 模型阅读的今日实况（纯时间信息 + 可选的今日业务安排与待办）。
 * 当 `includePersonal` 为 false 时只返回当前日期与时间（零个人数据）。
 */
export function buildTodayBriefForAi(options: {
  timezone?: string | null;
  includePersonal?: boolean;
  nowMs?: number;
} = {}): TodayBriefForAi {
  const overview = getTodayOverview({ timezone: options.timezone, nowMs: options.nowMs });
  const includePersonal = options.includePersonal !== false;
  const currentBucketLabel = TIME_BUCKET_LABEL[overview.currentBucket];
  const currentTimeLabel = `${overview.dateKey} ${overview.weekday} ${overview.localTime}（${currentBucketLabel} · ${overview.timezone}）`;

  if (!includePersonal) {
    return {
      currentTimeLabel,
      dateKey: overview.dateKey,
      weekday: overview.weekday,
      currentBucketLabel,
      timezone: overview.timezone,
      todaySchedules: [],
      openTodos: [],
      hasPersonalData: false,
    };
  }

  const todaySchedules = overview.schedules
    .slice(0, 8)
    .map((s) => `${s.startTime}-${s.endTime} ${s.title}${s.state === 'done' ? '（已完成）' : ''}`);

  const orderedTodos = [
    ...overview.buckets.morning,
    ...overview.buckets.afternoon,
    ...overview.buckets.evening,
    ...overview.buckets.later,
  ]
    .filter((t) => !t.completed)
    .slice(0, 10);

  const openTodos = orderedTodos.map(
    (t) => `${formatTodoPrefix(t.bucket, t.priority)} ${t.cleanTitle.slice(0, 80)}`,
  );

  return {
    currentTimeLabel,
    dateKey: overview.dateKey,
    weekday: overview.weekday,
    currentBucketLabel,
    timezone: overview.timezone,
    todaySchedules,
    openTodos,
    hasPersonalData: todaySchedules.length > 0 || openTodos.length > 0,
  };
}
