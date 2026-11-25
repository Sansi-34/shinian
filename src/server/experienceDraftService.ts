/**
 * 经验整理草案（持久化）。
 *
 * 既有实现里 AI 整理的草案是瞬时的：接口返回草案，用户确认后另发 POST /api/experiences。
 * 本轮把它落库，才能支持修改后接受、部分接受、拒绝、防重复确认与事后追溯。
 *
 * 三条硬约束：
 *  1. 草案与正式经验物理分离，只有 accept 会写入经验。
 *  2. 原始记录（attempt / capture）不被草案覆盖，也不因拒绝而改变。
 *  3. verification_status 不存在 "verified" 自动值：用户确认只代表"认可保存"。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sqlite } from '../db/db';
import { createExperience, ExperienceHttpError } from './experienceService';
import { getNode } from './knowledgeService';
import { summarizeRecord } from './workspaceAi';
import {
  assertRevision, fingerprint, operationId as operationIdSchema, page,
  readReceipt, required, resourceId, revision, WorkspaceError, writeReceipt,
} from './workspaceApi';

const text = (max: number) => z.string().trim().max(max);

export const draftContent = z.strictObject({
  title: z.string().trim().min(1).max(120),
  content: z.string().trim().min(1).max(2000),
  conditions: text(1000).optional(),
  limitations: text(1000).optional(),
});

const createInput = z.strictObject({
  attemptId: resourceId,
  operationId: operationIdSchema,
});

const patchInput = z.strictObject({
  revision,
  content: draftContent.optional(),
  verificationStatus: z.enum(['unverified', 'user_confirmed']).optional(),
}).refine((body) => body.content !== undefined || body.verificationStatus !== undefined);

const acceptInput = z.strictObject({
  revision,
  operationId: operationIdSchema,
  /** 用户提交的最终内容；缺省表示原样接受草案。 */
  content: draftContent.optional(),
  verificationStatus: z.enum(['unverified', 'user_confirmed']).optional(),
});

const rejectInput = z.strictObject({ revision, operationId: operationIdSchema });

type DraftRow = {
  id: string; originKind: 'attempt' | 'manual'; originAttemptId: string | null;
  contextCaptureId: string | null; title: string; content: string;
  conditionsText: string | null; limitationsText: string | null;
  modelBasis: 'observation' | 'inference' | null;
  factsJson: string | null; inferencesJson: string | null; openQuestionsJson: string | null;
  sourceKeysJson: string; verificationStatus: 'unverified' | 'user_confirmed' | 'disputed';
  status: 'pending' | 'accepted' | 'rejected';
  acceptedExperienceId: string | null; acceptedExperienceRevision: number | null;
  revision: number; createdAt: number; updatedAt: number;
};

const selectDraft = `
  SELECT id, origin_kind AS originKind, origin_attempt_id AS originAttemptId,
         context_capture_id AS contextCaptureId, title, content,
         conditions_text AS conditionsText, limitations_text AS limitationsText,
         model_basis AS modelBasis, facts_json AS factsJson, inferences_json AS inferencesJson,
         open_questions_json AS openQuestionsJson, source_keys_json AS sourceKeysJson,
         verification_status AS verificationStatus, status,
         accepted_experience_id AS acceptedExperienceId,
         accepted_experience_revision AS acceptedExperienceRevision,
         revision, created_at AS createdAt, updated_at AS updatedAt
  FROM experience_drafts`;

const parseList = (raw: string | null): string[] => {
  if (!raw) return [];
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
};

function view(row: DraftRow) {
  return {
    id: row.id,
    originKind: row.originKind,
    originAttemptId: row.originAttemptId,
    contextCaptureId: row.contextCaptureId,
    title: row.title,
    content: row.content,
    conditions: row.conditionsText,
    limitations: row.limitationsText,
    modelBasis: row.modelBasis,
    // 明确区分：记录中的事实 / AI 推断 / 尚未解决的问题
    facts: parseList(row.factsJson),
    inferences: parseList(row.inferencesJson),
    openQuestions: parseList(row.openQuestionsJson),
    sourceKeys: parseList(row.sourceKeysJson),
    verificationStatus: row.verificationStatus,
    status: row.status,
    acceptedExperienceId: row.acceptedExperienceId,
    acceptedExperienceRevision: row.acceptedExperienceRevision,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function readDraft(id: string): DraftRow {
  return required(
    sqlite.prepare(`${selectDraft} WHERE id = ?`).get(id) as DraftRow | undefined,
    'experience_draft_not_found',
  );
}

export function getDraft(id: string) {
  return view(readDraft(id));
}

export function listDrafts({ status, limit = 20, offset = 0 }: { status?: string; limit?: number; offset?: number }) {
  const rows = sqlite.prepare(`${selectDraft}
    WHERE (? IS NULL OR status = ?) ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(status ?? null, status ?? null, limit + 1, offset) as DraftRow[];
  return page(rows, limit, offset).items.length === 0 && rows.length === 0
    ? { items: [], limit, offset, nextOffset: null }
    : page(rows.map(view), limit, offset);
}

// ---- AI 生成并落库 ----------------------------------------------------------

const aiOutput = z.strictObject({
  title: z.string().trim().min(1).max(120),
  understanding: z.string().trim().min(1).max(2000),
  conditions: z.string().trim().max(1000),
  limitations: z.string().trim().max(1000),
  modelBasis: z.enum(['observation', 'inference']),
  facts: z.array(z.string().trim().min(1).max(300)).max(12).optional(),
  inferences: z.array(z.string().trim().min(1).max(300)).max(12).optional(),
  openQuestions: z.array(z.string().trim().min(1).max(300)).max(12).optional(),
});

const INSTRUCTION = [
  '根据这次真实实践与记录到的结果总结经验。',
  '输出 title、understanding、conditions、limitations、modelBasis（observation 或 inference）。',
  '可选输出 facts（记录中确凿发生的事）、inferences（你的推断）、openQuestions（尚未解决的问题）。',
  '只使用提供的记录，不得补充用户没有提供的实验结果、学习进度或实践细节；',
  '记录里没有的内容一律不要编造，放进 openQuestions 或省略。',
].join('');

export async function generateDraft(
  accountId: string, input: z.infer<typeof createInput>, signal: AbortSignal,
) {
  const attempt = required(
    sqlite.prepare('SELECT id, capture_id AS captureId FROM attempts WHERE id = ?')
      .get(input.attemptId) as { id: string; captureId: string | null } | undefined,
    'attempt_not_found',
  );

  const source = getNode(`attempt:${attempt.id}`);
  const output = await summarizeRecord(accountId, source, aiOutput, INSTRUCTION, signal);

  const id = randomUUID();
  const now = Date.now();
  sqlite.prepare(`INSERT INTO experience_drafts
    (id, origin_kind, origin_attempt_id, context_capture_id, title, content,
     conditions_text, limitations_text, model_basis, facts_json, inferences_json,
     open_questions_json, source_keys_json, verification_status, status, revision,
     created_at, updated_at)
    VALUES (?, 'attempt', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unverified', 'pending', 1, ?, ?)`)
    .run(
      id, attempt.id, attempt.captureId, output.title, output.understanding,
      output.conditions || null, output.limitations || null, output.modelBasis,
      output.facts ? JSON.stringify(output.facts) : null,
      output.inferences ? JSON.stringify(output.inferences) : null,
      output.openQuestions ? JSON.stringify(output.openQuestions) : null,
      JSON.stringify([source.ref]), now, now,
    );
  return { draft: getDraft(id) };
}

// ---- 编辑 / 接受 / 拒绝 -----------------------------------------------------

function pendingDraft(id: string, expected: number): DraftRow {
  const draft = readDraft(id);
  if (draft.status !== 'pending') throw new WorkspaceError(409, 'experience_draft_finalized');
  assertRevision(draft.revision, expected);
  return draft;
}

export function editDraft(id: string, input: z.infer<typeof patchInput>) {
  return sqlite.transaction(() => {
    pendingDraft(id, input.revision);
    const patch = input.content;
    sqlite.prepare(`UPDATE experience_drafts SET
        title = ?, content = ?, conditions_text = ?, limitations_text = ?,
        verification_status = ?, revision = revision + 1, updated_at = ?
      WHERE id = ?`)
      .run(
        patch?.title ?? readDraft(id).title,
        patch?.content ?? readDraft(id).content,
        patch?.conditions ?? readDraft(id).conditionsText,
        patch?.limitations ?? readDraft(id).limitationsText,
        input.verificationStatus ?? readDraft(id).verificationStatus,
        Date.now(), id,
      );
    return { draft: getDraft(id) };
  }).immediate();
}

export function acceptDraft(id: string, input: z.infer<typeof acceptInput>) {
  // 1) 同一 operationId 已处理过 → 幂等重放，不再写任何东西。
  const receiptKey = `${input.operationId}:accept`;
  const hash = fingerprint({ id, ...input });
  const replayed = readReceipt<{ experienceId: string }>(receiptKey, 'experience_draft_accept', hash);
  if (replayed) {
    return { draft: getDraft(id), experienceId: replayed.experienceId, replayed: true };
  }

  // 2) 已处理过的草案用新 operationId 再接受 → 与 plan_drafts 一致，返回 409。
  const draft = readDraft(id);
  if (draft.status !== 'pending') throw new WorkspaceError(409, 'experience_draft_finalized');
  assertRevision(draft.revision, input.revision);

  const sourceKeys = parseList(draft.sourceKeysJson);
  if (sourceKeys.length === 0) throw new WorkspaceError(409, 'experience_draft_has_no_source');

  const final = input.content ?? {
    title: draft.title,
    content: draft.content,
    conditions: draft.conditionsText ?? undefined,
    limitations: draft.limitationsText ?? undefined,
  };
  const unchanged = final.title === draft.title && final.content === draft.content;

  let outcome;
  try {
    outcome = createExperience({
      title: final.title,
      understanding: final.content,
      conditions: final.conditions,
      limitations: final.limitations,
      // 内容被用户改过就记为 user，避免把用户的话写成"模型整理"。
      by: unchanged && draft.modelBasis ? 'model' : 'user',
      modelBasis: draft.modelBasis,
      originKind: draft.originKind,
      originAttemptId: draft.originAttemptId,
      contextCaptureId: draft.contextCaptureId,
      sourceKeys,
      operationId: `${input.operationId}:experience`,
    });
  } catch (error) {
    if (error instanceof ExperienceHttpError) {
      throw new WorkspaceError(error.status, String((error.body as any).error), error.body as any);
    }
    throw error;
  }

  const experience = outcome.body.experience as { id: string; revision: number };
  sqlite.transaction(() => {
    const current = readDraft(id);
    if (current.status !== 'pending') return; // 并发下另一请求已完成
    sqlite.prepare(`UPDATE experience_drafts SET status = 'accepted',
        accepted_experience_id = ?, accepted_experience_revision = ?,
        verification_status = ?, revision = revision + 1, updated_at = ?
      WHERE id = ? AND status = 'pending'`)
      .run(
        experience.id, experience.revision,
        input.verificationStatus ?? 'user_confirmed', Date.now(), id,
      );
    writeReceipt(receiptKey, 'experience_draft_accept', hash, { experienceId: experience.id });
  }).immediate();

  return { draft: getDraft(id), experienceId: experience.id, replayed: outcome.body.replayed === true };
}

export function rejectDraft(id: string, input: z.infer<typeof rejectInput>) {
  return sqlite.transaction(() => {
    const draft = pendingDraft(id, input.revision);
    const hash = fingerprint(input);
    const previous = readReceipt<{ id: string }>(input.operationId, 'experience_draft_reject', hash);
    if (previous) return { draft: getDraft(previous.id), replayed: true };
    sqlite.prepare(`UPDATE experience_drafts SET status = 'rejected', revision = revision + 1,
        updated_at = ? WHERE id = ?`).run(Date.now(), draft.id);
    writeReceipt(input.operationId, 'experience_draft_reject', hash, { id });
    // 拒绝不触碰原始记录，也不产生任何经验。
    return { draft: getDraft(id), replayed: false };
  }).immediate();
}

// ---- 路由 -------------------------------------------------------------------

function responseSignal(reply: FastifyReply): AbortSignal {
  const controller = new AbortController();
  const response = reply.raw;
  if (response.destroyed) controller.abort();
  else response.once('close', () => {
    if (!response.writableEnded) controller.abort();
  });
  return controller.signal;
}

export function registerExperienceDraftRoutes(app: FastifyInstance) {
  const requireAuth = (req: any, reply: any, done: any) => {
    if (!req.session?.accountId) return reply.code(401).send({ error: 'unauthenticated' });
    done();
  };
  const idOf = (req: FastifyRequest) => String((req.params as { id: string }).id);

  const handle = (fn: (req: FastifyRequest, reply: FastifyReply) => unknown) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      try {
        return await fn(req, reply);
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.code(400).send({
            error: 'invalid_request',
            issues: error.issues.map(({ path, code }) => ({ path, code })),
          });
        }
        if (error instanceof WorkspaceError) {
          return reply.code(error.status).send({ error: error.error, ...error.details });
        }
        req.log.error({ route: req.url }, 'experience draft request failed');
        return reply.code(500).send({ error: 'internal_error' });
      }
    };

  app.post('/api/ai/experience-drafts', { preHandler: requireAuth }, handle(async (req, reply) => {
    const result = await generateDraft(
      req.session.accountId!, createInput.parse(req.body), responseSignal(reply),
    );
    return reply.code(201).send(result);
  }));

  app.get('/api/experience-drafts', { preHandler: requireAuth }, handle((req) => {
    const query = (req.query ?? {}) as Record<string, unknown>;
    const limit = Math.min(100, Math.max(1, Number(query.limit ?? 20) || 20));
    const offset = Math.max(0, Number(query.offset ?? 0) || 0);
    const status = typeof query.status === 'string' ? query.status : undefined;
    return listDrafts({ status, limit, offset });
  }));

  app.get('/api/experience-drafts/:id', { preHandler: requireAuth }, handle((req) => ({
    draft: getDraft(idOf(req)),
  })));

  app.patch('/api/experience-drafts/:id', { preHandler: requireAuth }, handle((req) =>
    editDraft(idOf(req), patchInput.parse(req.body))));

  app.post('/api/experience-drafts/:id/accept', { preHandler: requireAuth }, handle((req) =>
    acceptDraft(idOf(req), acceptInput.parse(req.body))));

  app.post('/api/experience-drafts/:id/reject', { preHandler: requireAuth }, handle((req) =>
    rejectDraft(idOf(req), rejectInput.parse(req.body))));
}
