import { insertAttempt } from '../db/attemptWrites';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { eq, and } from 'drizzle-orm';
import { db, sqlite } from '../db/db';
import { attempts } from '../db/schema';
import { checkTopic, getPlan } from './planService';
import { assertRevision, fingerprint, operationId, page, pageInput, readReceipt, required, resourceId, revision, timeMs, WorkspaceError, writeReceipt } from './workspaceApi';

const note = z.string().trim().max(4000).nullable().optional();
const evidenceLink = z.strictObject({
  url: z.url({ protocol: /^https?$/ }).max(2048).refine((url) => {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password;
  }),
  label: z.string().trim().min(1).max(160),
});
const detailFields = {
  actionDescription: note, problems: note, openQuestions: note, followUp: note,
  evidence: z.array(evidenceLink).max(12).optional(),
};
export const practiceCreate = z.strictObject({
  ...detailFields,
  operationId,
  captureId: resourceId.optional(),
  topicId: resourceId.optional(),
  /** 从某次日程主动记录实践（TASK-005）。日程被删除后保留不可读 ID。 */
  scheduleId: resourceId.optional(),
  planStep: z.strictObject({ planId: resourceId, stepId: resourceId, revision }).optional(),
  step: z.string().trim().min(1).max(500),
  state: z.enum(['todo', 'in_progress', 'done', 'interrupted', 'cancelled']).optional(),
  resultText: note,
  outcome: z.enum(['success', 'failure', 'partial', 'undetermined']).optional(),
  observedAt: timeMs.optional(),
}).refine((body) => (!body.outcome && body.observedAt === undefined) || Boolean(body.resultText));
export const practiceEdit = z.strictObject({ ...detailFields, revision })
  .refine((body) => Object.keys(body).length > 1);
export const practiceList = z.strictObject({ ...pageInput, topicId: resourceId.optional(), planId: resourceId.optional() });

export function practiceView({ evidenceJson, ...row }: typeof attempts.$inferSelect) {
  return { ...row, evidence: (evidenceJson ? JSON.parse(evidenceJson) : []) as z.infer<typeof evidenceLink>[] };
}

function getPractice(id: string) {
  return required(db.select().from(attempts).where(eq(attempts.id, id)).get(), 'attempt_not_found');
}

// 调用方持有事务，行动创建与各自业务的操作回执一起提交。
function insertPracticeRow(input: Omit<z.infer<typeof practiceCreate>, 'operationId'>) {
  checkTopic(input.topicId ?? null);
  if (input.captureId) {
    required(sqlite.prepare('SELECT 1 FROM captures WHERE id = ?').get(input.captureId), 'capture_not_found');
  }
  if (input.planStep) {
    const plan = getPlan(input.planStep.planId);
    assertRevision(plan.revision, input.planStep.revision);
    if (!plan.content.steps.some(({ id }) => id === input.planStep?.stepId)) {
      throw new WorkspaceError(404, 'plan_step_not_found');
    }
  }
  const id = randomUUID();
  const now = Date.now();
  if (input.scheduleId) {
    required(sqlite.prepare('SELECT 1 FROM schedule_blocks WHERE id = ?').get(input.scheduleId), 'schedule_not_found');
  }
  const row = insertAttempt({
    id, captureId: input.captureId, topicId: input.topicId,
    scheduleId: input.scheduleId,
    planId: input.planStep?.planId, planRevision: input.planStep?.revision, planStepId: input.planStep?.stepId,
    step: input.step, resultText: input.resultText, state: input.state, outcome: input.outcome,
    observedAt: input.resultText ? (input.observedAt ?? now) : null,
    actionDescription: input.actionDescription, problems: input.problems,
    openQuestions: input.openQuestions, followUp: input.followUp,
    evidenceJson: input.evidence ? JSON.stringify(input.evidence) : null, createdAt: now, updatedAt: now,
  });
  return row;
}

const scheduledPractice = z.strictObject({
  step: practiceCreate.shape.step,
  topicId: practiceCreate.shape.topicId,
  planStep: practiceCreate.shape.planStep,
  actionDescription: practiceCreate.shape.actionDescription,
});

/** 先校验表单。时间冲突解决后，在日程事务内校验计划版本并写入行动。 */
export function prepareScheduledPractice(raw: unknown) {
  const input = scheduledPractice.parse(raw);
  return { practiceFingerprint: fingerprint(input), insert: () => insertPracticeRow({ ...input, state: 'todo' }).id };
}

export function createPractice(input: z.infer<typeof practiceCreate>) {
  const hash = fingerprint(input);
  return sqlite.transaction(() => {
    const previous = readReceipt<{ id: string }>(input.operationId, 'practice', hash);
    if (previous) return { attempt: practiceView(getPractice(previous.id)), replayed: true };
    const row = insertPracticeRow(input);
    const id = row.id;
    writeReceipt(input.operationId, 'practice', hash, { id });
    return { attempt: practiceView(row), replayed: false };
  }).immediate();
}

export function listPractices({ planId, topicId, limit = 20, offset = 0 }: z.infer<typeof practiceList>) {
  const rows = sqlite.prepare(`
    SELECT a.id FROM attempts a
    WHERE (? IS NULL OR a.plan_id = ?)
      AND (? IS NULL OR EXISTS (SELECT 1 FROM workspace_node_topics t WHERE t.topic_id = ? AND t.ref = 'attempt:' || a.id))
    ORDER BY a.created_at DESC, a.id DESC LIMIT ? OFFSET ?
  `).all(planId ?? null, planId ?? null, topicId ?? null, topicId ?? null, limit + 1, offset) as { id: string }[];
  return page(rows.map(({ id }) => practiceView(getPractice(id))), limit, offset);
}

export function editPractice(id: string, { revision: expected, evidence, ...fields }: z.infer<typeof practiceEdit>) {
  return sqlite.transaction(() => {
    const current = getPractice(id);
    assertRevision(current.revision, expected);
    return practiceView(db.update(attempts).set({
      actionDescription: fields.actionDescription, problems: fields.problems,
      openQuestions: fields.openQuestions, followUp: fields.followUp, evidenceJson: evidence === undefined ? undefined : JSON.stringify(evidence),
      revision: expected + 1, updatedAt: Date.now(),
    }).where(and(eq(attempts.id, id), eq(attempts.revision, expected))).returning().get());
  }).immediate();
}
