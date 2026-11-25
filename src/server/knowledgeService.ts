import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sqlite } from '../db/db';
import { getPlan } from './planService';
import { assertRevision, page, pageInput, required, resourceId, revision, timeMs, WorkspaceError } from './workspaceApi';

const nodeTypes = ['capture', 'experience', 'attempt', 'topic', 'plan'] as const;
export const nodeRef = z.string().regex(/^(capture|experience|attempt|topic|plan):[a-zA-Z0-9_-]{1,200}$/);
const memoryKind = z.enum(['preference', 'interest', 'goal', 'decision', 'progress', 'experience', 'conclusion']);
const text = (max: number) => z.string().trim().min(1).max(max);
const memoryFields = z.strictObject({ kind: memoryKind, content: text(2000), sourceRef: nodeRef });
export const memoryCreate = memoryFields;
export const memoryEdit = memoryFields.partial().extend({ revision, enabled: z.boolean().optional() })
  .refine((input) => Object.keys(input).length > 1);
export const memoryList = z.strictObject({
  ...pageInput, kind: memoryKind.optional(), q: text(200).optional(), enabled: z.enum(['true', 'false']).optional(),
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
  basis: 'record' | 'model_inference' | 'model_observation' | 'user_confirmed';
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
  id: string; kind: z.infer<typeof memoryKind>; content: string; sourceRef: string;
  enabled: number; revision: number; createdAt: number; updatedAt: number;
};
const selectMemory = `SELECT id, kind, content, source_ref AS sourceRef, enabled, revision,
  created_at AS createdAt, updated_at AS updatedAt FROM memories`;
const memoryView = (row: MemoryRow) => ({ ...row, enabled: row.enabled === 1 });

export function getMemory(id: string) {
  return memoryView(required(sqlite.prepare(`${selectMemory} WHERE id = ?`).get(id) as MemoryRow | undefined, 'memory_not_found'));
}

export function listMemories({ kind, q, enabled, limit = 20, offset = 0 }: z.infer<typeof memoryList>) {
  const enabledFlag = enabled === undefined ? null : Number(enabled === 'true');
  const rows = sqlite.prepare(`${selectMemory} WHERE (? IS NULL OR kind = ?)
    AND (? IS NULL OR instr(lower(content), lower(?)) > 0)
    AND (? IS NULL OR enabled = ?) ORDER BY updated_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(kind ?? null, kind ?? null, q ?? null, q ?? null, enabledFlag, enabledFlag, limit + 1, offset) as MemoryRow[];
  return page(rows.map(memoryView), limit, offset);
}

export function createMemory(input: z.infer<typeof memoryCreate>) {
  return sqlite.transaction(() => {
    getNode(input.sourceRef);
    const id = randomUUID();
    const t = Date.now();
    sqlite.prepare(`INSERT INTO memories (id, kind, content, source_ref, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`).run(id, input.kind, input.content, input.sourceRef, t, t);
    return getMemory(id);
  }).immediate();
}

export function editMemory(id: string, input: z.infer<typeof memoryEdit>) {
  return sqlite.transaction(() => {
    const current = getMemory(id);
    assertRevision(current.revision, input.revision);
    const source = input.sourceRef ?? current.sourceRef;
    getNode(source);
    sqlite.prepare(`UPDATE memories SET kind = ?, content = ?, source_ref = ?, enabled = ?,
      revision = revision + 1, updated_at = ? WHERE id = ?`)
      .run(input.kind ?? current.kind, input.content ?? current.content, source,
        Number(input.enabled ?? current.enabled), Date.now(), id);
    return getMemory(id);
  }).immediate();
}

export function deleteMemory(id: string, expected: number): void {
  sqlite.transaction(() => {
    assertRevision(getMemory(id).revision, expected);
    sqlite.prepare('DELETE FROM memories WHERE id = ?').run(id);
  }).immediate();
}

export function memoryReference(id: string): Reference {
  const memory = getMemory(id);
  if (!memory.enabled) throw new WorkspaceError(409, 'memory_disabled');
  const source = getNode(memory.sourceRef);
  return {
    ref: `memory:${id}`, title: source.title, href: source.href, revision: memory.revision,
    excerpt: memory.content.slice(0, 1000), basis: 'user_confirmed', sourceRef: memory.sourceRef,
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
