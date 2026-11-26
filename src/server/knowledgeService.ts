import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sqlite } from '../db/db';
import { getPlan } from './planService';
import { assertRevision, page, pageInput, required, resourceId, revision, timeMs, WorkspaceError } from './workspaceApi';

const nodeTypes = ['capture', 'experience', 'attempt', 'topic', 'plan', 'resource'] as const;
export const nodeRef = z.string().regex(/^(capture|experience|attempt|topic|plan|resource):[a-zA-Z0-9_-]{1,200}$/);
// TASK-006：新增 knowledge（有来源的知识结论）与 contextual_fact（有时效的上下文事实）。
export const memoryKind = z.enum([
  'preference', 'interest', 'goal', 'decision', 'progress',
  'experience', 'conclusion', 'knowledge', 'contextual_fact',
]);
export const memoryStatus = z.enum(['candidate', 'active', 'superseded', 'disabled', 'expired']);
const memoryScope = z.enum(['global', 'topic']);
const text = (max: number) => z.string().trim().min(1).max(max);
const memoryFields = z.strictObject({
  kind: memoryKind,
  content: text(2000),
  sourceRef: nodeRef,
  title: z.string().trim().max(160).optional(),
  scope: memoryScope.optional(),
  topicId: resourceId.optional(),
  /** 明显会过期的信息应带有效期；过期后自动视为 expired，不再注入上下文。 */
  validUntil: timeMs.optional(),
  /** 依据的其他来源（sourceRef 之外），用于一对多。 */
  extraSourceRefs: z.array(nodeRef).max(8).optional(),
});
export const memoryCreate = memoryFields;
export const memoryEdit = z.strictObject({
  kind: memoryKind.optional(),
  content: text(2000).optional(),
  title: z.string().trim().max(160).nullable().optional(),
  scope: memoryScope.optional(),
  topicId: resourceId.nullable().optional(),
  sourceRef: nodeRef.optional(),
  validUntil: timeMs.nullable().optional(),
  /** 兼容既有的开关写法：true↔active，false↔disabled。 */
  enabled: z.boolean().optional(),
}).extend({ revision })
  .refine((input) => Object.keys(input).length > 1);
export const memoryList = z.strictObject({
  ...pageInput, kind: memoryKind.optional(), q: text(200).optional(),
  enabled: z.enum(['true', 'false']).optional(),
  status: memoryStatus.optional(),
});

export const relationType = z.enum(['related', 'supports', 'contradicts', 'depends_on']);
const relationStatus = z.enum(['pending', 'confirmed', 'rejected']);
export const relationContent = z.strictObject({ type: relationType, basis: text(1000) });
const endpoints = { sourceRef: nodeRef, targetRef: nodeRef };
export const relationCreate = relationContent.extend(endpoints);
export const relationEdit = relationContent.partial().extend({
  revision, status: z.enum(['confirmed', 'rejected']).optional(),
}).refine((input) => Object.keys(input).length > 1);
export const relationList = z.strictObject({
  ...pageInput, node: nodeRef.optional(), topicId: resourceId.optional(),
  type: z.enum([...relationType.options, 'contains', 'references', 'evidence']).optional(),
  status: relationStatus.optional(),
  from: z.string().regex(/^\d+$/).transform(Number).pipe(timeMs).optional(),
  to: z.string().regex(/^\d+$/).transform(Number).pipe(timeMs).optional(),
}).refine(({ from, to }) => from === undefined || to === undefined || from <= to);
export const deleteRevision = z.strictObject({ revision });

type NodeType = typeof nodeTypes[number];
type NodeRow = { title: string; text: string; revision: number; modelBasis?: 'inference' | 'observation' | null };
export type Reference = {
  ref: string; title: string; href: string | null; revision: number; excerpt: string;
  basis: 'record' | 'model_inference' | 'model_observation' | 'user_confirmed' | 'external';
  sourceRef?: string;
};

export function getNode(ref: string, limit = 1000): Reference {
  const [type, id] = nodeRef.parse(ref).split(':') as [NodeType, string];
  let row: NodeRow | undefined;
  let href: string | null = null;
  if (type === 'capture' || type === 'experience') {
    row = sqlite.prepare(`
      SELECT COALESCE(n.title, substr(c.raw_text, 1, 120)) AS title, c.raw_text AS text,
             c.revision, n.model_basis AS modelBasis
      FROM captures c LEFT JOIN experience_notes n ON c.id = n.capture_id
      WHERE c.id = ? AND c.kind = ?
    `).get(id, type === 'capture' ? 'thought' : 'experience') as NodeRow | undefined;
    href = `/${type}/${id}`;
  } else if (type === 'attempt') {
    row = sqlite.prepare(`
      SELECT step AS title, trim(coalesce(action_description, '') || char(10) || coalesce(result_text, '')
        || char(10) || coalesce(problems, '') || char(10) || coalesce(open_questions, '')
        || char(10) || coalesce(follow_up, '')) AS text, revision FROM attempts WHERE id = ?
    `).get(id) as NodeRow | undefined;
    href = `/attempt/${id}`;
  } else if (type === 'resource') {
    // 外部资料：正文来自解析分段。永远标 basis='external'——
    // 外部知识绝不能被当成用户自己的经历或已确认记忆。
    const resource = sqlite.prepare(`SELECT title, revision FROM resources WHERE id = ?`)
      .get(id) as { title: string; revision: number } | undefined;
    if (!resource) throw new WorkspaceError(404, 'resource_not_found');
    const body = sqlite.prepare(`SELECT group_concat(text, char(10) || char(10)) AS body
      FROM (SELECT text FROM resource_chunks WHERE resource_id = ? ORDER BY ordinal ASC LIMIT 40)`)
      .get(id) as { body: string | null } | undefined;
    return {
      ref: `resource:${id}`,
      title: resource.title,
      href: `/resource/${id}`,
      revision: resource.revision,
      excerpt: (body?.body ?? '').slice(0, limit),
      basis: 'external',
      sourceRef: `resource:${id}`,
    };
  } else if (type === 'topic') {
    row = sqlite.prepare(`
      SELECT title, trim(coalesce(exploring_question, '') || char(10) || coalesce(description, '')
        || char(10) || coalesce(continue_note, '')) AS text, revision FROM topics WHERE id = ?
    `).get(id) as NodeRow | undefined;
    href = `/topics/${id}`;
  } else {
    const plan = getPlan(id);
    row = {
      title: plan.content.title, revision: plan.revision,
      text: [plan.content.goal, ...plan.content.steps.map((step) => step.title)].join('\n'),
    };
  }
  const node = required(row, 'record_not_found');
  return {
    ref, title: node.title.slice(0, 160), revision: node.revision, href, excerpt: node.text.slice(0, limit),
    basis: node.modelBasis === 'inference' ? 'model_inference'
      : node.modelBasis === 'observation' ? 'model_observation' : 'record',
  };
}

type MemoryRow = {
  id: string; kind: z.infer<typeof memoryKind>; title: string | null; content: string;
  status: z.infer<typeof memoryStatus>; scope: 'global' | 'topic'; topicId: string | null;
  verificationStatus: 'unverified' | 'user_confirmed';
  sourceType: 'user' | 'ai_extracted' | 'business_record';
  sourceRef: string; validFrom: number | null; validUntil: number | null;
  supersedesId: string | null; enabled: number; revision: number;
  createdAt: number; updatedAt: number;
};

const selectMemory = `SELECT id, kind, title, content, status, scope, topic_id AS topicId,
  verification_status AS verificationStatus, source_type AS sourceType, source_ref AS sourceRef,
  valid_from AS validFrom, valid_until AS validUntil, supersedes_id AS supersedesId,
  enabled, revision, created_at AS createdAt, updated_at AS updatedAt FROM memories`;

/** 过了有效期的记忆按 expired 呈现，避免被当成当前事实。 */
function effectiveStatus(row: MemoryRow): z.infer<typeof memoryStatus> {
  if ((row.status === 'active' || row.status === 'candidate')
      && row.validUntil !== null && row.validUntil <= Date.now()) {
    return 'expired';
  }
  return row.status;
}

export type MemorySource = {
  sourceEntityType: string; sourceEntityId: string;
  sourceVersion: number | null; sourceExcerpt: string | null; createdAt: number;
};

function listSources(memoryId: string): MemorySource[] {
  return sqlite.prepare(`SELECT source_entity_type AS sourceEntityType,
      source_entity_id AS sourceEntityId, source_version AS sourceVersion,
      source_excerpt AS sourceExcerpt, created_at AS createdAt
    FROM memory_sources WHERE memory_id = ? ORDER BY created_at ASC, id ASC`)
    .all(memoryId) as MemorySource[];
}

const memoryView = (row: MemoryRow) => ({
  ...row,
  status: effectiveStatus(row),
  enabled: row.enabled === 1,
  sources: listSources(row.id),
});

function memoryRow(id: string): MemoryRow {
  return required(
    sqlite.prepare(`${selectMemory} WHERE id = ?`).get(id) as MemoryRow | undefined,
    'memory_not_found',
  );
}

export function getMemory(id: string) {
  return memoryView(memoryRow(id));
}

export function listMemories({
  kind, q, enabled, status, limit = 20, offset = 0,
}: z.infer<typeof memoryList>) {
  const enabledFlag = enabled === undefined ? null : Number(enabled === 'true');
  const rows = sqlite.prepare(`${selectMemory} WHERE (? IS NULL OR kind = ?)
    AND (? IS NULL OR instr(lower(content), lower(?)) > 0)
    AND (? IS NULL OR enabled = ?)
    AND (? IS NULL OR status = ?)
    ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(
      kind ?? null, kind ?? null, q ?? null, q ?? null,
      enabledFlag, enabledFlag, status ?? null, status ?? null,
      limit + 1, offset,
    ) as MemoryRow[];
  return page(rows.map(memoryView), limit, offset);
}

/** 归一化用于去重比较：去空白、去标点差异、小写。 */
const normalize = (value: string) => value.replace(/\s+/g, '').toLowerCase();

function writeSources(memoryId: string, refs: string[], now: number): void {
  const insert = sqlite.prepare(`INSERT OR IGNORE INTO memory_sources
    (id, memory_id, source_entity_type, source_entity_id, source_version, source_excerpt, created_at)
    VALUES (?, ?, ?, ?, ?, NULL, ?)`);
  for (const ref of refs) {
    const [type, entityId] = ref.split(':');
    const node = getNode(ref);
    insert.run(randomUUID(), memoryId, type, entityId, node.revision, now);
  }
}

function checkTopicScope(scope: 'global' | 'topic', topicId: string | null | undefined): void {
  if (scope === 'topic' && !topicId) throw new WorkspaceError(400, 'topic_scope_requires_topic');
  if (topicId) required(sqlite.prepare('SELECT 1 FROM topics WHERE id = ?').get(topicId), 'topic_not_found');
}

export function createMemory(input: z.infer<typeof memoryCreate>) {
  return sqlite.transaction(() => {
    getNode(input.sourceRef);
    checkTopicScope(input.scope ?? 'global', input.topicId ?? null);
    const refs = [...new Set([input.sourceRef, ...(input.extraSourceRefs ?? [])])];
    const id = randomUUID();
    const t = Date.now();
    // 用户手动创建 = 确定性确认，直接 active。
    sqlite.prepare(`INSERT INTO memories
      (id, kind, title, content, status, scope, topic_id, verification_status, source_type,
       source_ref, valid_from, valid_until, supersedes_id, enabled, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', ?, ?, 'user_confirmed', 'user', ?, ?, ?, NULL, 1, 1, ?, ?)`)
      .run(
        id, input.kind, input.title ?? null, input.content, input.scope ?? 'global',
        input.topicId ?? null, input.sourceRef, t, input.validUntil ?? null, t, t,
      );
    writeSources(id, refs, t);
    return getMemory(id);
  }).immediate();
}

// ---- 候选记忆（AI 提取，必须用户确认） ---------------------------------------

export const memoryCandidateCreate = z.strictObject({
  kind: memoryKind,
  content: text(2000),
  sourceRef: nodeRef,
  title: z.string().trim().max(160).optional(),
  scope: memoryScope.optional(),
  topicId: resourceId.optional(),
  validUntil: timeMs.optional(),
  extraSourceRefs: z.array(nodeRef).max(8).optional(),
  /** 提取依据：为什么认为这条值得记住。 */
  basis: z.string().trim().max(1000).optional(),
});

export type CandidateOutcome = {
  memory: ReturnType<typeof memoryView> | null;
  /** 已存在等价记忆时不新增，返回该记忆。 */
  duplicateOf: string | null;
  /** 与现有生效记忆冲突（同类、同范围、内容不同），需要用户决定。 */
  conflicts: Array<{ id: string; content: string; status: string }>;
};

export function createMemoryCandidate(input: z.infer<typeof memoryCandidateCreate>): CandidateOutcome {
  return sqlite.transaction(() => {
    getNode(input.sourceRef);
    const scope = input.scope ?? 'global';
    const topicId = input.topicId ?? null;
    checkTopicScope(scope, topicId);

    const target = normalize(input.content);
    const existing = sqlite.prepare(`${selectMemory}
      WHERE status IN ('candidate', 'active')
        AND kind = ?
        AND (? IS NULL OR topic_id = ?)
      ORDER BY updated_at DESC`).all(input.kind, topicId, topicId) as MemoryRow[];

    // 内容等价：不重复生成，直接返回已有记忆。
    const same = existing.find((row) => normalize(row.content) === target);
    if (same) {
      return { memory: memoryView(same), duplicateOf: same.id, conflicts: [] };
    }
    // 同类同范围但内容不同：记为冲突，交给用户判断，不自动覆盖。
    const conflicts = existing
      .filter((row) => row.status === 'active')
      .map((row) => ({ id: row.id, content: row.content, status: row.status }));

    const refs = [...new Set([input.sourceRef, ...(input.extraSourceRefs ?? [])])];
    const id = randomUUID();
    const t = Date.now();
    sqlite.prepare(`INSERT INTO memories
      (id, kind, title, content, status, scope, topic_id, verification_status, source_type,
       source_ref, valid_from, valid_until, supersedes_id, enabled, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'candidate', ?, ?, 'unverified', 'ai_extracted', ?, NULL, ?, NULL, 0, 1, ?, ?)`)
      .run(
        id, input.kind, input.title ?? null, input.content, scope, topicId,
        input.sourceRef, input.validUntil ?? null, t, t,
      );
    writeSources(id, refs, t);
    return { memory: getMemory(id), duplicateOf: null, conflicts };
  }).immediate();
}

/** 确认候选：转为 active 并标注用户已确认。可声明取代某几条旧记忆。 */
export function confirmMemory(id: string, input: { revision: number; supersedes?: string[] }) {
  return sqlite.transaction(() => {
    const current = memoryRow(id);
    assertRevision(current.revision, input.revision);
    if (current.status !== 'candidate') throw new WorkspaceError(409, 'memory_not_candidate');
    sqlite.prepare(`UPDATE memories SET status = 'active', enabled = 1,
        verification_status = 'user_confirmed', revision = revision + 1, updated_at = ?
      WHERE id = ?`).run(Date.now(), id);
    for (const oldId of input.supersedes ?? []) {
      if (oldId === id) continue;
      const old = memoryRow(oldId);
      if (old.status === 'superseded') continue;
      sqlite.prepare(`UPDATE memories SET status = 'superseded', enabled = 0, supersedes_id = ?,
          revision = revision + 1, updated_at = ? WHERE id = ?`).run(id, Date.now(), oldId);
    }
    return getMemory(id);
  }).immediate();
}

/** 拒绝候选：候选尚未进入长期记忆，直接移除；不影响任何原始记录。 */
export function rejectMemoryCandidate(id: string, expected: number): void {
  sqlite.transaction(() => {
    const current = memoryRow(id);
    assertRevision(current.revision, expected);
    if (current.status !== 'candidate') throw new WorkspaceError(409, 'memory_not_candidate');
    sqlite.prepare('DELETE FROM memories WHERE id = ?').run(id);
  }).immediate();
}

export function setMemoryStatus(id: string, expected: number, status: 'active' | 'disabled') {
  return sqlite.transaction(() => {
    assertRevision(memoryRow(id).revision, expected);
    sqlite.prepare(`UPDATE memories SET status = ?, enabled = ?, revision = revision + 1,
        updated_at = ? WHERE id = ?`)
      .run(status, status === 'active' ? 1 : 0, Date.now(), id);
    return getMemory(id);
  }).immediate();
}

export function editMemory(id: string, input: z.infer<typeof memoryEdit>) {
  return sqlite.transaction(() => {
    const current = memoryRow(id);
    assertRevision(current.revision, input.revision);
    const source = input.sourceRef ?? current.sourceRef;
    getNode(source);
    const scope = input.scope ?? current.scope;
    const topicId = input.topicId === undefined ? current.topicId : input.topicId;
    checkTopicScope(scope, topicId);
    // 兼容既有 enabled 开关：false → disabled；true 把 disabled 拉回 active。
    const nextStatus = input.enabled === undefined
      ? current.status
      : (input.enabled ? (current.status === 'disabled' ? 'active' : current.status) : 'disabled');
    const nextEnabled = input.enabled === undefined ? current.enabled : Number(input.enabled);
    sqlite.prepare(`UPDATE memories SET kind = ?, title = ?, content = ?, scope = ?, topic_id = ?,
        source_ref = ?, valid_until = ?, status = ?, enabled = ?,
        revision = revision + 1, updated_at = ? WHERE id = ?`)
      .run(
        input.kind ?? current.kind,
        input.title === undefined ? current.title : input.title,
        input.content ?? current.content,
        scope, topicId, source,
        input.validUntil === undefined ? current.validUntil : input.validUntil,
        nextStatus, nextEnabled,
        Date.now(), id,
      );
    if (input.sourceRef) writeSources(id, [input.sourceRef], Date.now());
    return getMemory(id);
  }).immediate();
}

export function deleteMemory(id: string, expected: number): void {
  sqlite.transaction(() => {
    assertRevision(memoryRow(id).revision, expected);
    sqlite.prepare('DELETE FROM memories WHERE id = ?').run(id);
  }).immediate();
}

export function memoryReference(id: string): Reference {
  const row = memoryRow(id);
  const status = effectiveStatus(row);
  if (status !== 'active' || row.enabled !== 1) {
    throw new WorkspaceError(409, status === 'expired' ? 'memory_expired' : 'memory_disabled');
  }
  const source = getNode(row.sourceRef);
  return {
    ref: `memory:${id}`, title: row.title ?? source.title, href: source.href, revision: row.revision,
    excerpt: row.content.slice(0, 1000),
    // 用户确认过的才标 user_confirmed；AI 候选未确认时不应进入上下文。
    basis: row.verificationStatus === 'user_confirmed' ? 'user_confirmed' : 'record',
    sourceRef: row.sourceRef,
  };
}

type RelationRow = {
  id: string; sourceRef: string; targetRef: string; type: string; origin: 'ai' | 'user' | 'system';
  basis: string; status: z.infer<typeof relationStatus>; revision: number; createdAt: number; updatedAt: number;
};
const selectRelation = `SELECT id, source_ref AS sourceRef, target_ref AS targetRef,
  relation_type AS type, origin, basis, status, revision, created_at AS createdAt,
  updated_at AS updatedAt FROM workspace_knowledge_relations`;

export function getRelation(id: string) {
  const row = sqlite.prepare(`${selectRelation} WHERE id = ?`).get(id) as RelationRow | undefined;
  return required(row, 'knowledge_relation_not_found');
}

export function listRelations({ node, topicId, type, status = 'confirmed', from, to, limit = 20, offset = 0 }: z.infer<typeof relationList>) {
  const focus = node ? getNode(node) : null;
  const rows = sqlite.prepare(`${selectRelation} AS r
    WHERE r.status = ? AND (? IS NULL OR r.source_ref = ? OR r.target_ref = ?)
      AND (? IS NULL OR r.relation_type = ?)
      AND r.created_at >= ? AND r.created_at <= ?
      AND (? IS NULL OR EXISTS (SELECT 1 FROM workspace_node_topics t
        WHERE t.topic_id = ? AND t.ref IN (r.source_ref, r.target_ref)))
    ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?`).all(
    status, node ?? null, node ?? null, node ?? null, type ?? null, type ?? null,
    from ?? 0, to ?? Number.MAX_SAFE_INTEGER, topicId ?? null, topicId ?? null, limit + 1, offset,
  ) as RelationRow[];
  const result = page(rows, limit, offset);
  const refs = new Set(result.items.flatMap((row) => [row.sourceRef, row.targetRef]));
  return { ...result, focus, nodes: [...refs].map((ref) => getNode(ref)) };
}

function uniqueRelation(input: z.infer<typeof relationCreate>, ignoreId = '') {
  const duplicate = sqlite.prepare(`${selectRelation}
    WHERE source_ref = ? AND target_ref = ? AND relation_type = ?
      AND status IN ('confirmed', 'pending') AND id <> ?`)
    .get(input.sourceRef, input.targetRef, input.type, ignoreId);
  if (duplicate) throw new WorkspaceError(409, 'knowledge_relation_exists');
}

export function createRelation(input: z.infer<typeof relationCreate>, origin: 'ai' | 'user') {
  if (input.sourceRef === input.targetRef) throw new WorkspaceError(400, 'same_relation_endpoint');
  return sqlite.transaction(() => {
    getNode(input.sourceRef);
    getNode(input.targetRef);
    uniqueRelation(input);
    const id = randomUUID();
    const t = Date.now();
    sqlite.prepare(`INSERT INTO knowledge_relations
      (id, source_ref, target_ref, relation_type, origin, basis, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, input.sourceRef, input.targetRef, input.type, origin, input.basis,
        origin === 'ai' ? 'pending' : 'confirmed', t, t);
    return getRelation(id);
  }).immediate();
}

function mutableRelation(id: string, expected: number) {
  const current = getRelation(id);
  // Projected relations are managed through their originating endpoints.
  if (id.includes(':')) throw new WorkspaceError(409, 'relation_managed_by_source');
  assertRevision(current.revision, expected);
  return current;
}

export function editRelation(id: string, input: z.infer<typeof relationEdit>) {
  return sqlite.transaction(() => {
    const current = mutableRelation(id, input.revision);
    if (current.status === 'rejected' || (input.status && current.status !== 'pending')) {
      throw new WorkspaceError(409, 'invalid_relation_transition');
    }
    const type = relationType.parse(input.type ?? current.type);
    const basis = input.basis ?? current.basis;
    if (input.status !== 'rejected') uniqueRelation({ ...current, type, basis }, id);
    sqlite.prepare(`UPDATE knowledge_relations SET relation_type = ?, basis = ?, status = ?,
      revision = revision + 1, updated_at = ? WHERE id = ?`)
      .run(type, basis, input.status ?? current.status, Date.now(), id);
    return getRelation(id);
  }).immediate();
}

export function deleteRelation(id: string, expected: number): void {
  sqlite.transaction(() => {
    mutableRelation(id, expected);
    sqlite.prepare('DELETE FROM knowledge_relations WHERE id = ?').run(id);
  }).immediate();
}
