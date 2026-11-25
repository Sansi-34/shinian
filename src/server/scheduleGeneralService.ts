/**
 * 通用日程（不属于任何实践）：课程、考试、会议、个人安排、休息。
 *
 * 与 scheduleService 的分工：本模块只处理 attempt_id 为空的日程；
 * 与实践绑定的排期仍走原有 POST /api/attempts/:id/schedules，行为不变。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sqlite } from '../db/db';
import { expandOccurrences, parseRecurrence } from './availabilityService';
import { fingerprint, operationId, readReceipt, resourceId, WorkspaceError, writeReceipt } from './workspaceApi';
import {
  isValidTimezone, isValidDisambiguation, parseLocalDate, parseLocalTime,
  resolveLocalDateTime, zonedDayStart, DEFAULT_TIMEZONE, type Disambiguation,
} from './timezone';

const MS_MINUTE = 60_000;
const MS_DAY = 86_400_000;
const MAX_SPAN_DAYS = 7;

export const scheduleCategory = z.enum([
  'course', 'exam', 'meeting', 'personal', 'study', 'practice', 'rest', 'other',
]);

const recurrenceInput = z.strictObject({
  freq: z.enum(['daily', 'weekly']),
  interval: z.number().int().min(1).max(52).optional(),
  /** 1=周一 .. 7=周日；weekly 时必填。 */
  byWeekday: z.array(z.number().int().min(1).max(7)).min(1).max(7).optional(),
  /** 重复结束时间（UTC ms），含。 */
  until: z.number().int().min(0).optional(),
});

export const standaloneScheduleCreate = z.strictObject({
  title: z.string().trim().min(1).max(160),
  category: scheduleCategory.optional(),
  allDay: z.boolean().optional(),
  date: z.string(),
  endDate: z.string().optional(),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  timezone: z.string().optional(),
  startDisambiguation: z.string().optional(),
  endDisambiguation: z.string().optional(),
  location: z.string().trim().max(200).optional(),
  topicId: resourceId.optional(),
  planId: resourceId.optional(),
  planStepId: resourceId.optional(),
  recurrence: recurrenceInput.optional(),
  note: z.string().trim().max(300).optional(),
  protected: z.boolean().optional(),
  operationId,
  confirmOverlap: z.boolean().optional(),
});

type BlockOut = {
  id: string; attemptId: null; title: string | null; description: null; category: string;
  allDay: boolean; location: string | null; source: string; topicId: string | null;
  planId: string | null; planStepId: string | null; protected: boolean; recurrence: unknown;
  startsAt: number; endsAt: number; timezone: string; note: string | null;
  status: string; revision: number; createdAt: number; updatedAt: number; cancelledAt: number | null;
};

type Row = {
  id: string; title: string | null; category: string; allDay: number; location: string | null;
  source: string; topicId: string | null; planId: string | null; planStepId: string | null;
  protectedBlock: number; recurrenceJson: string | null; startsAt: number; endsAt: number;
  timezone: string; note: string | null; status: string; revision: number;
  createdAt: number; updatedAt: number; cancelledAt: number | null; attemptId: string | null;
};

const selectBlock = `
  SELECT id, attempt_id AS attemptId, title, category, all_day AS allDay, location, source,
         topic_id AS topicId, plan_id AS planId, plan_step_id AS planStepId,
         protected AS protectedBlock, recurrence_json AS recurrenceJson,
         starts_at AS startsAt, ends_at AS endsAt, timezone, note, status, revision,
         created_at AS createdAt, updated_at AS updatedAt, cancelled_at AS cancelledAt
  FROM schedule_blocks`;

function view(row: Row): BlockOut {
  return {
    id: row.id,
    attemptId: null,
    title: row.title,
    description: null,
    category: row.category,
    allDay: row.allDay === 1,
    location: row.location,
    source: row.source,
    topicId: row.topicId,
    planId: row.planId,
    planStepId: row.planStepId,
    protected: row.protectedBlock === 1,
    recurrence: parseRecurrence(row.recurrenceJson),
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    timezone: row.timezone,
    note: row.note,
    status: row.status,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    cancelledAt: row.cancelledAt,
  };
}

export function getStandaloneSchedule(id: string): BlockOut | null {
  const row = sqlite.prepare(`${selectBlock} WHERE id = ? AND attempt_id IS NULL`).get(id) as Row | undefined;
  return row ? view(row) : null;
}

export function listStandaloneSchedules(fromAt: number, toAt: number): BlockOut[] {
  const rows = sqlite.prepare(`${selectBlock}
    WHERE attempt_id IS NULL AND status = 'active' AND (recurrence_json IS NOT NULL OR (starts_at < ? AND ends_at > ?))
    ORDER BY starts_at ASC, id ASC`).all(toAt, fromAt) as Row[];
  return rows.map(view);
}

type Parsed = {
  startsAt: number; endsAt: number; timezone: string; allDay: boolean;
  recurrenceJson: (string | null); protectedBlock: number; title: string; category: string;
};

function invalid(error: string, extra: Record<string, unknown> = {}): never {
  throw new WorkspaceError(400, error, extra);
}

export function parseStandaloneInput(raw: z.infer<typeof standaloneScheduleCreate>): Parsed {
  const timezone = raw.timezone?.trim() || DEFAULT_TIMEZONE;
  if (!isValidTimezone(timezone)) invalid('invalid_timezone', { timezone });

  const date = parseLocalDate(raw.date);
  if (!date) invalid('invalid_schedule_time', { field: 'date' });
  const endDate = raw.endDate === undefined ? date : parseLocalDate(raw.endDate);
  if (!endDate) invalid('invalid_schedule_time', { field: 'endDate' });

  const allDay = raw.allDay === true;
  let startsAt: number;
  let endsAt: number;

  if (allDay) {
    startsAt = zonedDayStart(date, timezone);
    endsAt = zonedDayStart(endDate, timezone);
    // 全天事件至少覆盖一天
    if (endsAt <= startsAt) endsAt = zonedDayStart({ ...date, text: date.text }, timezone) + MS_DAY;
  } else {
    if (!raw.startTime || !raw.endTime) invalid('invalid_schedule_time', { field: 'startTime' });
    const startTime = parseLocalTime(raw.startTime);
    const endTime = parseLocalTime(raw.endTime);
    if (!startTime) invalid('invalid_schedule_time', { field: 'startTime' });
    if (!endTime) invalid('invalid_schedule_time', { field: 'endTime' });
    const pick = (value: unknown): Disambiguation | undefined =>
      isValidDisambiguation(value) ? value : undefined;

    const startResolution = resolveLocalDateTime(date, startTime, timezone, pick(raw.startDisambiguation));
    if (startResolution.kind === 'nonexistent') {
      invalid('nonexistent_local_time', { zone: timezone, local: startResolution.local });
    }
    if (startResolution.kind === 'ambiguous' && !pick(raw.startDisambiguation)) {
      invalid('ambiguous_local_time', { zone: timezone, local: startResolution.local, choices: startResolution.choices, field: 'startDisambiguation' });
    }
    const endResolution = resolveLocalDateTime(endDate, endTime, timezone, pick(raw.endDisambiguation));
    if (endResolution.kind === 'nonexistent') {
      invalid('nonexistent_local_time', { zone: timezone, local: endResolution.local });
    }
    if (endResolution.kind === 'ambiguous' && !pick(raw.endDisambiguation)) {
      invalid('ambiguous_local_time', { zone: timezone, local: endResolution.local, choices: endResolution.choices, field: 'endDisambiguation' });
    }
    startsAt = startResolution.kind === 'ok' ? startResolution.utc
      : (startResolution.kind === 'ambiguous' ? startResolution.earlier : 0);
    endsAt = endResolution.kind === 'ok' ? endResolution.utc
      : (endResolution.kind === 'ambiguous' ? endResolution.earlier : 0);
  }

  if (endsAt <= startsAt) invalid('invalid_schedule_time', { field: 'endTime', message: '结束时间必须晚于开始时间。' });
  if (endsAt - startsAt > MAX_SPAN_DAYS * MS_DAY) {
    invalid('invalid_schedule_time', { message: `单次日程最长 ${MAX_SPAN_DAYS} 天。` });
  }

  let recurrenceJson: string | null = null;
  if (raw.recurrence) {
    const rule = { ...raw.recurrence };
    if (rule.freq === 'weekly' && !rule.byWeekday) {
      rule.byWeekday = [weekdayOf(date)];
    }
    if (rule.until !== undefined && rule.until <= startsAt) {
      invalid('invalid_recurrence', { message: '重复结束时间必须晚于首次开始时间。' });
    }
    if (parseRecurrence(rule) === null) invalid('invalid_recurrence');
    recurrenceJson = JSON.stringify(rule);
  }

  const category = raw.category ?? 'personal';
  const protectedBlock = raw.protected ?? (category === 'course' || category === 'exam');

  return {
    startsAt, endsAt, timezone, allDay, recurrenceJson,
    protectedBlock: protectedBlock ? 1 : 0,
    title: raw.title.trim(), category,
  };
}

function weekdayOf(date: ReturnType<typeof parseLocalDate> & object): number {
  const day = new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay();
  return day === 0 ? 7 : day;
}

export function createStandaloneSchedule(input: z.infer<typeof standaloneScheduleCreate>) {
  const hash = fingerprint(input);
  return sqlite.transaction(() => {
    const previous = readReceipt<{ id: string }>(input.operationId, 'schedule_standalone', hash);
    if (previous) return { schedule: getStandaloneSchedule(previous.id)!, replayed: true };

    if (input.topicId) {
      const exists = sqlite.prepare('SELECT 1 FROM topics WHERE id = ?').get(input.topicId);
      if (!exists) throw new WorkspaceError(404, 'topic_not_found');
    }
    if (input.planId) {
      const plan = sqlite.prepare('SELECT id, revision FROM plans WHERE id = ?')
        .get(input.planId) as { id: string; revision: number } | undefined;
      if (!plan) throw new WorkspaceError(404, 'plan_not_found');
      if (input.planStepId) {
        const version = sqlite.prepare('SELECT content_json FROM plan_versions WHERE plan_id = ? AND revision = ?')
          .get(input.planId, plan.revision) as { content_json: string } | undefined;
        const steps = version
          ? (JSON.parse(version.content_json) as { steps: { id: string }[] }).steps
          : [];
        if (!steps.some((step) => step.id === input.planStepId)) {
          throw new WorkspaceError(404, 'plan_step_not_found');
        }
      }
    }

    const parsed = parseStandaloneInput(input);

    // 写入前重新计算真实冲突：把**待创建的这个日程**与范围内已有发生逐个比对，
    // 而不是只看已有日程彼此是否冲突。客户端声称"没冲突"一概不采信。
    const clashes = expandOccurrences(parsed.startsAt, parsed.endsAt).occurrences
      .filter((item) => item.startsAt < parsed.endsAt && item.endsAt > parsed.startsAt);

    if (clashes.length > 0 && input.confirmOverlap !== true) {
      throw new WorkspaceError(409, 'schedule_conflict', {
        message: '与现有日程重叠',
        conflicts: clashes.map((item) => ({
          startsAt: Math.max(item.startsAt, parsed.startsAt),
          endsAt: Math.min(item.endsAt, parsed.endsAt),
          minutes: Math.round((Math.min(item.endsAt, parsed.endsAt) - Math.max(item.startsAt, parsed.startsAt)) / MS_MINUTE),
          involvesProtected: item.protectedBlock,
          items: [{
            blockId: item.blockId, occurrenceId: item.occurrenceId, title: item.title,
            category: item.category, startsAt: item.startsAt, endsAt: item.endsAt,
            protectedBlock: item.protectedBlock,
          }],
        })),
        requiresConfirmation: true,
      });
    }

    const id = randomUUID();
    const now = Date.now();
    sqlite.prepare(`INSERT INTO schedule_blocks
      (id, attempt_id, title, description, category, all_day, location, source,
       topic_id, plan_id, plan_step_id, protected, recurrence_json,
       starts_at, ends_at, timezone, note, status, revision, created_at, updated_at, cancelled_at)
      VALUES (?, NULL, ?, NULL, ?, ?, ?, 'manual', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?, NULL)`)
      .run(
        id, parsed.title, parsed.category, parsed.allDay ? 1 : 0, input.location ?? null,
        input.topicId ?? null, input.planId ?? null, input.planStepId ?? null,
        parsed.protectedBlock, parsed.recurrenceJson,
        parsed.startsAt, parsed.endsAt, parsed.timezone, input.note ?? null, now, now,
      );
    writeReceipt(input.operationId, 'schedule_standalone', hash, { id });
    return { schedule: getStandaloneSchedule(id)!, replayed: false };
  }).immediate();
}
