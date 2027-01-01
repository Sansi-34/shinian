import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sqlite } from '../db/db';
import {
  assertRevision, fingerprint, operationId, page, pageInput, readReceipt, required,
  resourceId, revision, WorkspaceError, writeReceipt,
} from './workspaceApi';

export const planStatus = z.enum(['active', 'paused', 'completed', 'abandoned']);
const draftStatus = z.enum(['pending', 'deferred', 'accepted', 'rejected', 'expired']);
const optionalText = (max: number) => z.string().trim().max(max).optional();
const step = z.strictObject({
  id: resourceId,
  title: z.string().trim().min(1).max(160),
  description: optionalText(1200),
  estimatedMinutes: z.number().int().min(1).max(10080).optional(),
  dependsOn: z.array(resourceId).max(30).optional(),
  optional: z.boolean().optional(),
});

export const planContent = z.strictObject({
  title: z.string().trim().min(1).max(120),
  goal: z.string().trim().min(1).max(2000),
  analysis: optionalText(2000),
  steps: z.array(step).max(30),
  resources: z.array(z.string().trim().min(1).max(500)).max(12).optional(),
  adjustments: optionalText(1200),
  rationale: optionalText(1200),
  uncertainty: optionalText(1200),
}).superRefine(({ steps }, context) => {
  const byId = new Map(steps.map((item) => [item.id, item]));
  if (byId.size !== steps.length) context.addIssue({ code: 'custom', path: ['steps'], message: 'duplicate_step_id' });
  const resolved = new Set<string>();
  const resolving = new Set<string>();
  function valid(id: string): boolean {
    if (resolved.has(id)) return true;
    const item = byId.get(id);
    if (!item || resolving.has(id)) return false;
    resolving.add(id);
    const ok = (item.dependsOn ?? []).every(valid);
    resolving.delete(id);
    if (ok) resolved.add(id);
    return ok;
  }
  if (!steps.every((item) => valid(item.id))) {
    context.addIssue({ code: 'custom', path: ['steps'], message: 'invalid_step_dependencies' });
  }
});

export const planCreate = z.strictObject({ content: planContent, topicId: resourceId.nullable().optional(), operationId });
export const planEdit = planCreate.extend({ revision, content: planContent.optional() })
  .refine((body) => body.content !== undefined || body.topicId !== undefined);
export const planTransition = z.strictObject({
  status: planStatus, revision, operationId,
});
export const planList = z.strictObject({ ...pageInput, status: planStatus.optional(), topicId: resourceId.optional() });
export const historyList = z.strictObject(pageInput);
export const draftList = z.strictObject({ ...pageInput, status: draftStatus.optional(), targetPlanId: resourceId.optional() });
export const draftEdit = z.strictObject({ content: planContent, revision });
export const draftDecision = z.strictObject({ revision, operationId });
export const revisionOnly = z.strictObject({ revision });
export const draftAccept = draftDecision.extend({ content: planContent });
export const draftRequest = z.strictObject({
  prompt: z.string().trim().min(1).max(4000),
  topicId: resourceId.nullable().optional(),
  targetPlanId: resourceId.optional(),
  /** 可选：来自当前持久化会话时传入，由服务端安全读取非记忆派生对话作为上下文。 */
  conversationId: resourceId.optional(),
  operationId,
  /** 允许模型在信息不足时先反问，而不是硬凑一份计划。默认关闭，保持既有行为。 */
  allowClarify: z.boolean().optional(),
  /**
   * TASK-009C-01C §4：**自动回传的历史必须与当前用户输入分开传**。
   * 前端不得把助手回答 / 研究摘要 / 既有草案拼进 `prompt` 伪装成用户原始输入；
   * 条目可携带服务端签发的 `provenance` 令牌，服务端独立验签并按有效授权决定是否回传。
   */
  history: z.array(z.strictObject({
    role: z.enum(['user', 'assistant']),
    text: z.string().trim().min(1).max(8000),
    provenance: z.string().trim().max(4096).optional(),
  })).max(6).optional(),
  /**
   * 声明 `prompt` 的来源（TASK-009C-01D 缺陷 D）。
   *
   * `user` = 用户自己输入的指令；其余取值都表示 `prompt` 是由**自动生成内容**拼装的：
   * `discussion` 讨论中的助手回答、`research` 研究摘要、`draft` 既有草案正文、
   * `tool` 工具结果。
   *
   * 自动来源**必须**同时提供已验签的 `history[]`：服务端无法从自由文本里可靠区分
   * 「用户自己写的」与「助手自动生成的」，因此这类请求一律要求可信来源凭据，
   * 缺凭据直接拒绝（`history_source_not_authorized`），**绝不降级成普通用户输入**。
   */
  promptSource: z.enum(['user', 'discussion', 'research', 'draft', 'tool']).optional(),
});

/** 步骤的用户决定：完成 / 跳过 / 重开。AI 无权写入。 */
export const stepDecision = z.strictObject({
  decision: z.enum(['done', 'skipped', 'reopened']),
  revision,
  operationId,
  attemptId: resourceId.optional(),
  note: z.string().trim().max(1000).optional(),
});

export type DraftSource = {
  ref: string; title: string; excerpt: string; revision: number;
  href: string | null; basis: string; sourceRef?: string;
};

export type StepStatus = 'open' | 'done' | 'skipped';

type Content = z.infer<typeof planContent>;
type PlanStatus = z.infer<typeof planStatus>;
type PlanRow = {
  id: string; topicId: string | null; revision: number; status: PlanStatus;
  createdAt: number; updatedAt: number; contentJson: string;
};
type HistoryRow = { revision: number; status: PlanStatus; topicId: string | null; createdAt: number; contentJson: string };
type DraftRow = {
  id: string; targetPlanId: string | null; targetRevision: number | null; topicId: string | null;
  status: Exclude<z.infer<typeof draftStatus>, 'expired'>; contentJson: string;
  sourcesJson: string | null; revision: number;
  acceptedPlanId: string | null; acceptedPlanRevision: number | null;
  createdAt: number; updatedAt: number; expiresAt: number;
};

const selectPlan = `
  SELECT p.id, p.topic_id AS topicId, p.status, p.revision, p.created_at AS createdAt,
         p.updated_at AS updatedAt, v.content_json AS contentJson
  FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.revision = p.revision`;
const selectHistory = `
  SELECT status, revision, topic_id AS topicId, created_at AS createdAt,
         content_json AS contentJson FROM plan_versions`;
const selectDraft = `
  SELECT id, target_plan_id AS targetPlanId, target_revision AS targetRevision,
         topic_id AS topicId, status, revision, content_json AS contentJson,
         sources_json AS sourcesJson,
         accepted_plan_id AS acceptedPlanId, accepted_plan_revision AS acceptedPlanRevision,
         created_at AS createdAt, updated_at AS updatedAt, expires_at AS expiresAt
  FROM plan_drafts`;

function withContent<T extends { contentJson: string }>({ contentJson, ...row }: T) {
  return { ...row, content: JSON.parse(contentJson) as Content };
}
export function getPlan(id: string) {
  const row = sqlite.prepare(`${selectPlan} WHERE p.id = ?`).get(id) as PlanRow | undefined;
  return withContent(required(row, 'plan_not_found'));
}

export function listPlans({ status, topicId, limit = 20, offset = 0 }: z.infer<typeof planList>) {
  const rows = sqlite.prepare(`${selectPlan}
    WHERE (? IS NULL OR p.status = ?) AND (? IS NULL OR p.topic_id = ?)
    ORDER BY p.updated_at DESC, p.id DESC LIMIT ? OFFSET ?`)
    .all(status ?? null, status ?? null, topicId ?? null, topicId ?? null, limit + 1, offset) as PlanRow[];
  return page(rows.map(withContent), limit, offset);
}

export function listPlanHistory(id: string, { limit = 20, offset = 0 }: z.infer<typeof historyList>) {
  getPlan(id);
  const rows = sqlite.prepare(`${selectHistory} WHERE plan_id = ? ORDER BY revision DESC LIMIT ? OFFSET ?`)
    .all(id, limit + 1, offset) as HistoryRow[];
  return page(rows.map(withContent), limit, offset);
}

export function checkTopic(id: string | null): void {
  if (id) required(sqlite.prepare('SELECT 1 FROM topics WHERE id = ?').get(id), 'topic_not_found');
}

function saveVersion(id: string, rev: number, content: Content, status: PlanStatus, topicId: string | null, now: number) {
  sqlite.prepare(`INSERT INTO plan_versions (plan_id, revision, content_json, status, topic_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?)`).run(id, rev, JSON.stringify(content), status, topicId, now);
  return { id, revision: rev };
}

function insertPlan(content: Content, topicId: string | null) {
  checkTopic(topicId);
  const id = randomUUID();
  const now = Date.now();
  sqlite.prepare("INSERT INTO plans VALUES (?, ?, 1, 'active', ?, ?)").run(id, topicId, now, now);
  return saveVersion(id, 1, content, 'active', topicId, now);
}

const transitions: Record<PlanStatus, PlanStatus[]> = {
  active: ['paused', 'completed', 'abandoned'],
  paused: ['active', 'abandoned', 'completed'],
  completed: ['active'],
  abandoned: ['active'],
};

function updatePlan(
  current: ReturnType<typeof getPlan>, content: Content, topicId: string | null, status: PlanStatus,
) {
  checkTopic(topicId);
  if (status !== current.status && !transitions[current.status].includes(status)) {
    throw new WorkspaceError(409, 'invalid_plan_transition');
  }
  const now = Date.now();
  const rev = current.revision + 1;
  sqlite.prepare('UPDATE plans SET topic_id = ?, status = ?, revision = ?, updated_at = ? WHERE id = ?')
    .run(topicId, status, rev, now, current.id);
  return saveVersion(current.id, rev, content, status, topicId, now);
}

type PlanReceipt = { id: string; revision: number };
function planAt({ id, revision }: PlanReceipt) {
  const row = sqlite.prepare(`${selectHistory} WHERE plan_id = ? AND revision = ?`)
    .get(id, revision) as HistoryRow | undefined;
  const plan = getPlan(id);
  const { createdAt: updatedAt, ...version } = withContent(required(row, 'plan_version_not_found'));
  return { id, createdAt: plan.createdAt, updatedAt, ...version, topicId: revision === plan.revision ? plan.topicId : version.topicId };
}

function mutatePlan(key: string, payload: unknown, write: () => PlanReceipt) {
  const hash = fingerprint(payload);
  return sqlite.transaction(() => {
    const previous = readReceipt<PlanReceipt>(key, 'plan', hash);
    if (previous) return { plan: planAt(previous), replayed: true };
    const receipt = write();
    writeReceipt(key, 'plan', hash, receipt);
    return { plan: planAt(receipt), replayed: false };
  }).immediate();
}

export function createPlan(input: z.infer<typeof planCreate>) {
  return mutatePlan(input.operationId, { action: 'create', ...input },
    () => insertPlan(input.content, input.topicId ?? null));
}

export function editPlan(id: string, input: z.infer<typeof planEdit>) {
  return mutatePlan(input.operationId, { action: 'edit', id, ...input }, () => {
    const current = getPlan(id);
    assertRevision(current.revision, input.revision);
    return updatePlan(current, input.content ?? current.content, input.topicId === undefined ? current.topicId : input.topicId, current.status);
  });
}

export function transitionPlan(id: string, input: z.infer<typeof planTransition>) {
  return mutatePlan(input.operationId, { action: 'transition', id, ...input }, () => {
    const current = getPlan(id);
    assertRevision(current.revision, input.revision);
    if (!transitions[current.status].includes(input.status)) throw new WorkspaceError(409, 'invalid_plan_transition');
    return updatePlan(current, current.content, current.topicId, input.status);
  });
}

export function deletePlan(id: string, expected: number): void {
  sqlite.transaction(() => {
    assertRevision(getPlan(id).revision, expected);
    sqlite.prepare(`UPDATE attempts SET plan_id = NULL, plan_revision = NULL, plan_step_id = NULL,
      revision = revision + 1, updated_at = ? WHERE plan_id = ?`).run(Date.now(), id);
    sqlite.prepare('DELETE FROM plans WHERE id = ?').run(id);
  }).immediate();
}

export function deleteDraft(id: string, expected: number): void {
  sqlite.transaction(() => {
    assertRevision(getDraft(id).revision, expected);
    sqlite.prepare('DELETE FROM plan_drafts WHERE id = ?').run(id);
  }).immediate();
}

function draftView(row: DraftRow) {
  const { contentJson, sourcesJson, ...rest } = row;
  const expired = ['pending', 'deferred'].includes(row.status) && row.expiresAt <= Date.now();
  return {
    ...rest,
    content: JSON.parse(contentJson) as Content,
    // 草案依据的真实记录快照；旧数据为空数组。
    sources: (sourcesJson ? JSON.parse(sourcesJson) : []) as DraftSource[],
    status: expired ? ('expired' as const) : row.status,
  };
}

export function getDraft(id: string) {
  const row = sqlite.prepare(`${selectDraft} WHERE id = ?`).get(id) as DraftRow | undefined;
  return draftView(required(row, 'plan_draft_not_found'));
}

export function listDrafts({ status, targetPlanId, limit = 20, offset = 0 }: z.infer<typeof draftList>) {
  const t = Date.now();
  const rows = sqlite.prepare(`${selectDraft}
    WHERE (? IS NULL OR target_plan_id = ?)
      AND (? IS NULL OR CASE WHEN status IN ('pending', 'deferred') AND expires_at <= ?
        THEN 'expired' ELSE status END = ?)
    ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(targetPlanId ?? null, targetPlanId ?? null, status ?? null, t, status ?? null, limit + 1, offset) as DraftRow[];
  return page(rows.map(draftView), limit, offset);
}

export function insertDraft(
  content: Content,
  topicId: string | null,
  target: { id: string; revision: number } | null,
  sources: DraftSource[] = [],
) {
  checkTopic(topicId);
  if (target) assertRevision(getPlan(target.id).revision, target.revision);
  const id = randomUUID();
  const now = Date.now();
  sqlite.prepare(`INSERT INTO plan_drafts
    (id, target_plan_id, target_revision, topic_id, content_json, sources_json, status, revision, created_at, updated_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', 1, ?, ?, ?)`)
    .run(
      id, target?.id ?? null, target?.revision ?? null, topicId,
      JSON.stringify(content), sources.length > 0 ? JSON.stringify(sources) : null,
      now, now, now + 7 * 86_400_000,
    );
  return id;
}

function editableDraft(id: string, expectedRevision: number) {
  const draft = getDraft(id);
  if (draft.status === 'expired') throw new WorkspaceError(409, 'plan_draft_expired');
  if (draft.status !== 'pending' && draft.status !== 'deferred') throw new WorkspaceError(409, 'plan_draft_finalized');
  assertRevision(draft.revision, expectedRevision);
  return draft;
}

export function editDraft(id: string, input: z.infer<typeof draftEdit>) {
  return sqlite.transaction(() => {
    editableDraft(id, input.revision);
    sqlite.prepare('UPDATE plan_drafts SET content_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(input.content), Date.now(), id);
    return getDraft(id);
  }).immediate();
}

export function decideDraft(
  id: string, decision: 'deferred' | 'rejected' | 'accepted',
  input: z.infer<typeof draftDecision> & { content?: Content },
) {
  const hash = fingerprint({ id, decision, ...input });
  return sqlite.transaction(() => {
    const previous = readReceipt<{ plan: PlanReceipt | null }>(input.operationId, 'draft_decision', hash);
    if (previous) return { draft: getDraft(id), plan: previous.plan ? planAt(previous.plan) : null, replayed: true };
    const draft = editableDraft(id, input.revision);
    let plan: PlanReceipt | null = null;
    if (decision === 'accepted') {
      const content = planContent.parse(input.content);
      if (draft.targetPlanId) {
        const current = getPlan(draft.targetPlanId);
        if (current.revision !== draft.targetRevision) {
          throw new WorkspaceError(409, 'plan_draft_stale', { currentRevision: current.revision });
        }
        plan = updatePlan(current, content, draft.topicId, current.status);
      } else {
        plan = insertPlan(content, draft.topicId);
      }
    }
    sqlite.prepare(`UPDATE plan_drafts SET status = ?, accepted_plan_id = ?, accepted_plan_revision = ?,
      revision = revision + 1, updated_at = ? WHERE id = ?`)
      .run(decision, plan?.id ?? null, plan?.revision ?? null, Date.now(), id);
    writeReceipt(input.operationId, 'draft_decision', hash, { plan });
    return { draft: getDraft(id), plan: plan ? planAt(plan) : null, replayed: false };
  }).immediate();
}

// ---- 步骤的用户决定 ---------------------------------------------------------
// 步骤正文仍在 plan_versions.content_json；本段只读写“用户对这个步骤做了什么决定”。
// AI 没有任何写入路径：只有本文件的 decideStep 会写 plan_step_decisions，
// 且它只被需要会话的 HTTP 路由调用。

type DecisionRow = {
  stepId: string; decision: 'done' | 'skipped' | 'reopened';
  decidedRevision: number; attemptId: string | null; note: string | null; updatedAt: number;
};
type LinkedAttemptRow = {
  id: string; stepId: string; state: string; resultText: string | null; createdAt: number;
};

function viewStep(
  step: Content['steps'][number], index: number,
  decision: DecisionRow | undefined, attempts: LinkedAttemptRow[],
) {
  const status: StepStatus = decision?.decision === 'done'
    ? 'done'
    : decision?.decision === 'skipped' ? 'skipped' : 'open';
  const decided = decision && decision.decision !== 'reopened' ? decision : undefined;
  return {
    id: step.id,
    title: step.title,
    description: step.description ?? null,
    estimatedMinutes: step.estimatedMinutes ?? null,
    dependsOn: step.dependsOn ?? [],
    optional: step.optional ?? false,
    position: index + 1,
    status,
    decidedAt: decided?.updatedAt ?? null,
    decidedRevision: decided?.decidedRevision ?? null,
    decisionNote: decided?.note ?? null,
    linkedAttemptId: decided?.attemptId ?? null,
    attempts: attempts.filter((attempt) => attempt.stepId === step.id),
  };
}

export function planSteps(planId: string) {
  const plan = getPlan(planId);
  const decisions = sqlite.prepare(`SELECT step_id AS stepId, decision,
      decided_revision AS decidedRevision, attempt_id AS attemptId, note, updated_at AS updatedAt
    FROM plan_step_decisions WHERE plan_id = ?`).all(planId) as DecisionRow[];
  const byStep = new Map(decisions.map((row) => [row.stepId, row]));
  const attempts = sqlite.prepare(`SELECT id, plan_step_id AS stepId, state, result_text AS resultText,
      created_at AS createdAt FROM attempts
    WHERE plan_id = ? AND plan_step_id IS NOT NULL ORDER BY created_at DESC, id DESC`)
    .all(planId) as LinkedAttemptRow[];
  return {
    planId,
    revision: plan.revision,
    status: plan.status,
    steps: plan.content.steps.map((step, index) =>
      viewStep(step, index, byStep.get(step.id), attempts)),
  };
}

function oneStep(planId: string, stepId: string) {
  const view = planSteps(planId).steps.find((step) => step.id === stepId);
  return required(view, 'plan_step_not_found');
}

export function decideStep(planId: string, stepId: string, input: z.infer<typeof stepDecision>) {
  const hash = fingerprint({ planId, stepId, ...input });
  return sqlite.transaction(() => {
    const previous = readReceipt<{ step: unknown }>(input.operationId, 'plan_step_decision', hash);
    if (previous) return { step: previous.step, replayed: true };
    const plan = getPlan(planId);
    // 用计划修订做 CAS：并发改内容时拒绝，避免对已变的步骤顺序做决定。
    assertRevision(plan.revision, input.revision);
    if (!plan.content.steps.some((step) => step.id === stepId)) {
      throw new WorkspaceError(404, 'plan_step_not_found');
    }
    if (input.attemptId) {
      const found = required(
        sqlite.prepare('SELECT id, plan_id AS planId FROM attempts WHERE id = ?')
          .get(input.attemptId) as { id: string; planId: string | null } | undefined,
        'attempt_not_found',
      );
      if (found.planId && found.planId !== planId) {
        throw new WorkspaceError(409, 'attempt_belongs_to_other_plan');
      }
    }
    const now = Date.now();
    sqlite.prepare(`INSERT INTO plan_step_decisions
      (id, plan_id, step_id, decision, decided_revision, attempt_id, note, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(plan_id, step_id) DO UPDATE SET
        decision = excluded.decision, decided_revision = excluded.decided_revision,
        attempt_id = excluded.attempt_id, note = excluded.note, updated_at = excluded.updated_at`)
      .run(
        randomUUID(), planId, stepId, input.decision, plan.revision,
        input.attemptId ?? null, input.note ?? null, now, now,
      );
    const step = oneStep(planId, stepId);
    writeReceipt(input.operationId, 'plan_step_decision', hash, { step });
    return { step, replayed: false };
  }).immediate();
}
