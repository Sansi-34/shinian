// 日程安排路由（docs/schedule-api-contract.md §5.1–5.5）。
// 注册入口由 src/server/index.ts 调用；认证与 Origin 校验复用 index.ts 的全局钩子。

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  ScheduleHttpError,
  attemptExists,
  cancelSchedule,
  createCaptureSchedule,
  createScheduleFor,
  type ScheduledPractice,
  createSchedule,
  listSchedulesForAttempt,
  listSchedulesInRange,
  updateSchedule,
} from './scheduleService';
import { parseScheduleRange, DEFAULT_TIMEZONE, isValidTimezone } from './timezone';
import {
  computeAvailability, expandOccurrences, findConflicts,
} from './availabilityService';
import {
  createStandaloneSchedule, listStandaloneSchedules, standaloneScheduleCreate,
} from './scheduleGeneralService';
import { WorkspaceError } from './workspaceApi';

function requireAuth(req: any, reply: any, done: any) {
  if (!req.session?.accountId) {
    return reply.code(401).send({ error: 'unauthenticated' });
  }
  done();
}

function sendScheduleError(req: any, reply: any, error: unknown) {
  if (error instanceof ScheduleHttpError) {
    return reply.code(error.status).send(error.body);
  }
  if (error instanceof WorkspaceError) {
    return reply.code(error.status).send({ error: error.error, ...error.details });
  }
  if (error instanceof z.ZodError) {
    return reply.code(400).send({
      error: 'invalid_request',
      issues: error.issues.map(({ path, code }) => ({ path, code })),
    });
  }
  req.log.error({ err: error }, 'schedule request failed');
  return reply.code(500).send({
    error: 'internal_error',
    message: '日程操作失败，请稍后重试。',
  });
}

/** 解析本地「HH:MM」为当天的分钟数；非法返回 null。 */
function minuteOfDay(raw: unknown, fallback: number): number | null {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'string') return null;
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(raw.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function intIn(raw: unknown, fallback: number, min: number, max: number): number | null {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= min && value <= max ? value : null;
}

function weekdayList(raw: unknown): number[] | null {
  if (raw === undefined) return [1, 2, 3, 4, 5, 6, 7];
  if (typeof raw !== 'string') return null;
  const parts = raw.split(',').map((item) => Number(item.trim()));
  if (parts.length === 0) return null;
  if (parts.some((day) => !Number.isInteger(day) || day < 1 || day > 7)) return null;
  return [...new Set(parts)].sort((a, b) => a - b);
}

export function registerScheduleRoutes(
  fastify: FastifyInstance,
  preparePractice: (raw: unknown) => ScheduledPractice,
): void {
  // GET /api/schedules?from=YYYY-MM-DD&to=YYYY-MM-DD&timezone=Asia/Shanghai
  fastify.get('/api/schedules', { preHandler: requireAuth }, async (req, reply) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    const parsed = parseScheduleRange(query);
    if (!parsed.ok) {
      return reply.code(parsed.status).send({
        error: parsed.error,
        ...(parsed.field ? { field: parsed.field } : {}),
        message: parsed.message,
      });
    }
    try {
      const schedules = listSchedulesInRange(parsed.value.fromAt, parsed.value.toAt);
      const expand = String((query as Record<string, unknown>).expand ?? '') === '1'
        || String((query as Record<string, unknown>).expand ?? '') === 'true';
      // 增量字段：独立日程（课程/考试/会议等，不属于任何实践）。
      const standalone = listStandaloneSchedules(parsed.value.fromAt, parsed.value.toAt);
      const payload: Record<string, unknown> = {
        range: parsed.value,
        schedules,
        standalone,
        generatedAt: Date.now(),
      };
      if (expand) {
        // 需要时按重复规则展开成具体发生，供日历视图直接渲染。
        const expanded = expandOccurrences(parsed.value.fromAt, parsed.value.toAt);
        payload.occurrences = expanded.occurrences;
        payload.expansionStats = expanded.stats;
      }
      return payload;
    } catch (error) {
      return sendScheduleError(req, reply, error);
    }
  });

  // GET /api/attempts/:attemptId/schedules —— 含 cancelled 的完整历史
  fastify.get(
    '/api/attempts/:attemptId/schedules',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { attemptId } = req.params as { attemptId: string };
      try {
        if (!attemptExists(attemptId)) {
          return reply.code(404).send({ error: 'attempt_not_found', message: '尝试不存在。' });
        }
        return { schedules: listSchedulesForAttempt(attemptId), serverNow: Date.now() };
      } catch (error) {
        return sendScheduleError(req, reply, error);
      }
    }
  );

  // POST /api/attempts/:attemptId/schedules —— operationId 幂等 + 重叠确认
  fastify.post(
    '/api/attempts/:attemptId/schedules',
    { preHandler: requireAuth },
    async (req, reply) => {
      const { attemptId } = req.params as { attemptId: string };
      const body = (req.body ?? {}) as Record<string, unknown>;
      try {
        const outcome = createSchedule(attemptId, body);
        return reply.code(outcome.status).send(outcome.body);
      } catch (error) {
        return sendScheduleError(req, reply, error);
      }
    }
  );

  // 手动新增个人/计划日程。取消冲突确认时不留下单独的行动。
  fastify.post('/api/schedules/with-practice', { preHandler: requireAuth }, async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      const result = createScheduleFor(preparePractice(body.practice), body);
      return reply.code(result.status).send(result.body);
    } catch (error) {
      return sendScheduleError(req, reply, error);
    }
  });

  // 念头详情直接排期。行动、日程和回执共同提交，冲突或失败不留下待办。
  fastify.post('/api/captures/:captureId/schedules', { preHandler: requireAuth }, async (req, reply) => {
    const { captureId } = req.params as { captureId: string };
    try {
      const result = createCaptureSchedule(captureId, (req.body ?? {}) as Record<string, unknown>);
      return reply.code(result.status).send(result.body);
    } catch (error) {
      return sendScheduleError(req, reply, error);
    }
  });

  // PATCH /api/schedules/:id —— revision CAS + 重叠确认
  fastify.patch('/api/schedules/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      return { schedule: updateSchedule(id, body) };
    } catch (error) {
      return sendScheduleError(req, reply, error);
    }
  });

  // POST /api/schedules/:id/cancel —— 只取消安排，不修改 Attempt
  fastify.post('/api/schedules/:id/cancel', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      return { schedule: cancelSchedule(id, body) };
    } catch (error) {
      return sendScheduleError(req, reply, error);
    }
  });

  // ---------- 通用日程（课程 / 考试 / 会议 / 个人安排） ----------

  // POST /api/schedules —— 创建不属于任何实践的独立日程
  fastify.post('/api/schedules', { preHandler: requireAuth }, async (req, reply) => {
    try {
      const input = standaloneScheduleCreate.parse(req.body ?? {});
      const result = createStandaloneSchedule(input);
      return reply.code(result.replayed ? 200 : 201).send(result);
    } catch (error) {
      return sendScheduleError(req, reply, error);
    }
  });

  // GET /api/schedules/conflicts —— 范围内已存在的冲突对
  fastify.get('/api/schedules/conflicts', { preHandler: requireAuth }, async (req, reply) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    const parsed = parseScheduleRange(query);
    if (!parsed.ok) {
      return reply.code(parsed.status).send({
        error: parsed.error,
        ...(parsed.field ? { field: parsed.field } : {}),
        message: parsed.message,
      });
    }
    try {
      const expand = expandOccurrences(parsed.value.fromAt, parsed.value.toAt);
      const pairs = findConflicts(expand.occurrences);
      return {
        range: parsed.value,
        conflicts: pairs.map((pair) => ({
          startsAt: pair.startsAt,
          endsAt: pair.endsAt,
          minutes: pair.minutes,
          involvesProtected: pair.involvesProtected,
          samePlanStep: pair.samePlanStep,
          items: [pair.a, pair.b].map((item) => ({
            blockId: item.blockId, occurrenceId: item.occurrenceId, title: item.title,
            category: item.category, startsAt: item.startsAt, endsAt: item.endsAt,
            protectedBlock: item.protectedBlock, attemptId: item.attemptId, planId: item.planId,
          })),
        })),
        expansionStats: expand.stats,
        generatedAt: Date.now(),
      };
    } catch (error) {
      return sendScheduleError(req, reply, error);
    }
  });

  // GET /api/schedules/availability —— 候选可用时段（确定性计算，不调模型）
  fastify.get('/api/schedules/availability', { preHandler: requireAuth }, async (req, reply) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    const parsed = parseScheduleRange(query);
    if (!parsed.ok) {
      return reply.code(parsed.status).send({
        error: parsed.error,
        ...(parsed.field ? { field: parsed.field } : {}),
        message: parsed.message,
      });
    }
    const minMinutes = intIn(query.minMinutes, 30, 5, 1440);
    const bufferMinutes = intIn(query.bufferMinutes, 0, 0, 120);
    const dayStartMinute = minuteOfDay(query.dayStart, 8 * 60);
    const dayEndMinute = minuteOfDay(query.dayEnd, 22 * 60);
    const weekdays = weekdayList(query.weekdays);
    const excludeRaw = typeof query.excludeCategories === 'string'
      ? query.excludeCategories.split(',').map((item) => item.trim()).filter(Boolean)
      : [];
    const timezone = typeof query.timezone === 'string' && isValidTimezone(query.timezone)
      ? query.timezone
      : DEFAULT_TIMEZONE;

    if (minMinutes === null) {
      return reply.code(400).send({ error: 'invalid_request', field: 'minMinutes', message: 'minMinutes 需为 5–1440 的整数。' });
    }
    if (bufferMinutes === null) {
      return reply.code(400).send({ error: 'invalid_request', field: 'bufferMinutes', message: 'bufferMinutes 需为 0–120 的整数。' });
    }
    if (dayStartMinute === null || dayEndMinute === null || dayStartMinute >= dayEndMinute) {
      return reply.code(400).send({ error: 'invalid_request', field: 'dayStart', message: '可用时段需为 HH:MM 且开始早于结束。' });
    }
    if (weekdays === null) {
      return reply.code(400).send({ error: 'invalid_request', field: 'weekdays', message: 'weekdays 需为 1–7 的逗号分隔列表。' });
    }

    try {
      const result = computeAvailability({
        fromAt: parsed.value.fromAt,
        toAt: parsed.value.toAt,
        timezone,
        dayStartMinute,
        dayEndMinute,
        weekdays,
        minMinutes,
        bufferMinutes,
        excludeCategories: excludeRaw,
      });
      return {
        range: parsed.value,
        timezone,
        preferences: {
          dayStart: `${String(Math.floor(dayStartMinute / 60)).padStart(2, '0')}:${String(dayStartMinute % 60).padStart(2, '0')}`,
          dayEnd: `${String(Math.floor(dayEndMinute / 60)).padStart(2, '0')}:${String(dayEndMinute % 60).padStart(2, '0')}`,
          weekdays,
          minMinutes,
          bufferMinutes,
          excludeCategories: excludeRaw,
        },
        candidates: result.candidates,
        busy: result.busy,
        conflicts: result.conflicts.map((pair) => ({
          startsAt: pair.startsAt, endsAt: pair.endsAt, minutes: pair.minutes,
          involvesProtected: pair.involvesProtected, samePlanStep: pair.samePlanStep,
        })),
        basis: {
          consideredOccurrences: result.occurrences.length,
          recurringSeries: result.stats.recurringSeries,
          truncated: result.stats.truncated,
          dstNotes: result.dstNotes,
          // 明确声明：没有被日程占用的时段只是"候选"，不等于用户确定有空。
          assumptions: [
            '候选时段仅依据已记录的日程与上述偏好计算。',
            '未被任何日程占用的时间不代表用户确定有空，需由用户确认。',
            '重复日程按自身时区的本地墙钟时间展开，夏令时切换后本地时间不变。',
          ],
        },
        dataCompleteness: {
          hasPreferences: query.dayStart !== undefined || query.dayEnd !== undefined || query.weekdays !== undefined,
          fullCoverage: false,
          note: '未记录任何日程的日子会被当作整段候选，而不是"已确认空闲"。',
        },
        generatedAt: Date.now(),
      };
    } catch (error) {
      return sendScheduleError(req, reply, error);
    }
  });
}
