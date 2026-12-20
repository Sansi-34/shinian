import { handleLocalRequest, type LocalResponse } from '../standalone/handlers';
import { addLocalAttempt, ensureAccount, isAttemptState, loadDb, mutate, replayOperation, rememberOperation, uid } from '../standalone/store';
import { localExport } from '../standalone';
import { MEMORY_KIND_OPTIONS, type PersonalMemory, type PracticeAttempt, type WorkspaceAiReference } from '../types';
import { EXPERIENCE_ID, MEMORY_ENABLED_KEY, MEMORY_KEY, readLocal, SAMPLE_TOPIC, seedMemories, TOPIC_ID } from './data';

export { localExport };

type Input = Record<string, unknown>;
const ok = (body: unknown): LocalResponse => ({ status: 200, body });
const fail = (status: number, error: string, message: string): LocalResponse => ({ status, body: { error, message } });

let memoryCache = readLocal(MEMORY_KEY, seedMemories());
let memoryEnabled = readLocal(MEMORY_ENABLED_KEY, true);
const practiceDetails = new Map<string, Pick<PracticeAttempt, 'problems' | 'openQuestions' | 'followUp'>>();
const PRACTICE_DETAILS_KEY = 'shinian.qoder-competition.practice-details.v1';
for (const [id, details] of readLocal<Array<[string, Pick<PracticeAttempt, 'problems' | 'openQuestions' | 'followUp'>]>>(PRACTICE_DETAILS_KEY, [])) {
  practiceDetails.set(id, details);
}

function saveLocal(key: string, value: unknown) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* Keep this tab usable if storage is denied. */ }
}

function recordRef(ref: string): WorkspaceAiReference | null {
  const [kind, id] = ref.split(':');
  const db = loadDb();
  const capture = kind === 'capture' ? db.captures.find((item) => item.id === id) : null;
  if (capture) return { ref, title: capture.rawText, excerpt: capture.rawText, revision: capture.revision, href: `/capture/${id}`, basis: 'record' };
  const attempt = kind === 'attempt' ? db.attempts.find((item) => item.id === id) : null;
  if (attempt) return { ref, title: attempt.step, excerpt: attempt.resultText ?? attempt.step, revision: attempt.revision, href: `/attempt/${id}`, basis: 'record' };
  const experience = kind === 'experience' ? db.experiences.find((item) => item.id === id) : null;
  if (experience) return { ref, title: experience.title, excerpt: experience.understanding, revision: experience.revision, href: `/experience/${id}`, basis: 'record' };
  const topic = kind === 'topic' ? db.topics.find((item) => item.id === id) : null;
  if (topic) return { ref, title: topic.name, excerpt: topic.exploringQuestion ?? topic.name, revision: topic.revision, href: `/topics/${id}`, basis: 'record' };
  return null;
}

export function demoReply(input: string, topicId: string | null, useMemory: boolean, intent: string | null) {
  const db = loadDb();
  const topic = db.topics.find((item) => item.id === topicId);
  const campus = (topic?.id === TOPIC_ID || /河道|水质|雨后|东桥|复测/.test(input)) && db.experiences.some((item) => item.id === EXPERIENCE_ID);
  const captureIds = new Set(db.topicMembers.filter((item) => item.topicId === topicId).map((item) => item.captureId));
  const records = campus
    ? [recordRef(`experience:${EXPERIENCE_ID}`), ...db.attempts.filter((item) => captureIds.has(item.captureId) || item.id === 'campus-repeat').slice(-2).map((item) => recordRef(`attempt:${item.id}`))]
    : db.captures.filter((item) => !item.archivedAt && (captureIds.has(item.id) || (item.rawText.length >= 2 && input.includes(item.rawText))))
      .slice(-3).map((item) => recordRef(`capture:${item.id}`));
  const sources = records.filter((item): item is WorkspaceAiReference => item !== null);
  const memory = useMemory && memoryEnabled ? memoryCache.find((item) =>
    item.status === 'active' && item.enabled && (!item.validUntil || item.validUntil >= Date.now()) &&
    (item.scope === 'global' || item.topicId === (campus ? TOPIC_ID : topicId)) && recordRef(item.sourceRef),
  ) : null;
  const answer = campus
    ? '可以先在东桥固定机位和时段，保留天气、取景方向和观察时间，再比较两次照片。样例里两次观察的光照仍不同，关于水质需要另有检测依据。\n\n下次记录时，可以把「我看到了什么」和「我猜测原因是什么」分开写。'
    : sources.length
      ? '可以先回到下面的原始记录，挑出其中一个观察，再写下一个仍待验证的问题。把下一步缩小到一次可复查的实践，完成后回到主题记录结果。'
      : '可以先写清楚你想弄明白的一件事，再想一个今天能试的小步骤。如果这个想法还没有成形，也可以先用「直记念头」把原话留下。';
  if (memory) sources.push({
    ref: `memory:${memory.id}`, title: memory.title ?? memory.content, excerpt: memory.content,
    revision: memory.revision, href: '/memories', basis: 'user_confirmed',
  });
  return {
    answer: answer + (memory ? `\n\n本轮也参考了已确认的本地记忆「${memory.title ?? memory.content.slice(0, 28)}」。` : ''),
    sources, topicTitle: topic?.name ?? (campus ? SAMPLE_TOPIC : null),
    intent: intent ?? (campus || sources.length ? 'recall' : 'chat'),
  };
}

function practiceOf(id: string): PracticeAttempt | null {
  const db = loadDb();
  const row = db.attempts.find((item) => item.id === id);
  if (!row) return null;
  return {
    ...row, topicId: db.topicMembers.find((item) => item.captureId === row.captureId)?.topicId ?? null,
    planId: null, planStepId: null, planRevision: null, problems: null, openQuestions: null, followUp: null,
    evidence: [], ...practiceDetails.get(id),
  };
}

function createPractice(body: Input): LocalResponse {
  const db = loadDb();
  const op = typeof body.operationId === 'string' ? body.operationId : undefined;
  const replay = replayOperation<{ attempt: PracticeAttempt }>(db, op);
  if (replay) return ok({ ...replay, replayed: true });
  const step = typeof body.step === 'string' ? body.step.trim() : '';
  if (!step || step.length > 500) return fail(400, 'invalid_attempt', '请写下 500 字以内的实践步骤。');
  const captureId = typeof body.captureId === 'string' ? body.captureId : uid();
  if (body.captureId && !db.captures.some((item) => item.id === captureId)) return fail(404, 'not_found', '关联的念头已删除。');
  const topicId = typeof body.topicId === 'string' ? body.topicId : null;
  if (topicId && !db.topics.some((item) => item.id === topicId)) return fail(404, 'not_found', '关联的主题已删除。');
  const now = Date.now();
  const resultText = typeof body.resultText === 'string' ? body.resultText.trim() || null : null;
  const id = uid();
  const state = body.state === undefined ? 'todo' : body.state;
  if (!isAttemptState(state)) return fail(400, 'invalid_attempt', '尝试状态无效');
  const outcome = body.outcome === 'success' || body.outcome === 'failure' || body.outcome === 'undetermined' ? body.outcome : null;
  return mutate((draft) => {
    if (!body.captureId) draft.captures.push({ id: captureId, rawText: step, kind: 'thought', revision: 1, createdAt: now, updatedAt: now, archivedAt: null });
    if (topicId && !draft.topicMembers.some((item) => item.topicId === topicId && item.captureId === captureId)) {
      draft.topicMembers.push({ topicId, captureId, addedAt: now });
    }
    addLocalAttempt(draft, {
      id, captureId, step, state, resultText, outcome, observedAt: resultText ? now : null,
      sourceUrl: null, revision: 1, createdAt: now, updatedAt: now, origin: 'manual',
      actionDescription: null, estimatedMinutes: null, sourceExperienceId: null, sourceReviewId: null,
      sourceAttemptId: null, sourceAttemptRevision: null,
    });
    const result = { attempt: practiceOf(id)! };
    rememberOperation(draft, op, result);
    return ok({ ...result, replayed: false });
  });
}

function listPage<T>(items: T[], query: URLSearchParams) {
  const offset = Math.max(0, Number(query.get('offset')) || 0);
  const limit = Math.min(200, Math.max(1, Number(query.get('limit')) || 50));
  return { items: items.slice(offset, offset + limit), total: items.length, limit, offset };
}

function memoryRequest(method: string, path: string, query: URLSearchParams, body: Input): LocalResponse {
  if (path === '/memories' && method === 'GET') {
    const status = query.get('status');
    const kind = query.get('kind');
    const search = (query.get('q') ?? '').toLowerCase();
    const topic = query.get('topicId');
    const memories = memoryCache.map((item) => item.status === 'active' && item.validUntil && item.validUntil < Date.now()
      ? { ...item, status: 'expired', enabled: false } : item);
    return ok(listPage(memories.filter((item) => (!status || status === item.status) && (!kind || kind === item.kind) &&
      (!topic || topic === item.topicId) && `${item.title ?? ''} ${item.content}`.toLowerCase().includes(search)), query));
  }
  const [, , id, action] = path.split('/');
  const existing = memoryCache.find((item) => item.id === id);
  const creating = path === '/memories' && method === 'POST';
  if (!creating && !existing) return fail(404, 'not_found', '这条记忆已不存在。');
  if (method === 'GET') return ok({ memory: existing });
  if (existing && body.revision !== existing.revision) return fail(409, 'revision_conflict', '请刷新后再修改这条记忆。');
  if (existing && (method === 'DELETE' || action === 'reject')) {
    memoryCache = memoryCache.filter((item) => item.id !== id);
    saveLocal(MEMORY_KEY, memoryCache);
    return ok({ ok: true });
  }
  const now = Date.now();
  const scope = body.scope === undefined ? existing?.scope ?? 'global' : body.scope === 'topic' ? 'topic' : 'global';
  const topicId = scope === 'topic' ? String(body.topicId ?? existing?.topicId ?? '') : null;
  const content = typeof body.content === 'string' ? body.content.trim() : existing?.content ?? '';
  const sourceRef = typeof body.sourceRef === 'string' ? body.sourceRef : existing?.sourceRef ?? '';
  const source = recordRef(sourceRef);
  if (!source || !content || (scope === 'topic' && !loadDb().topics.some((item) => item.id === topicId))) {
    return fail(400, 'invalid_memory', '请检查记忆内容、主题和来源记录。');
  }
  const [sourceEntityType, sourceEntityId] = sourceRef.split(':');
  const status = action === 'disable' ? 'disabled' : action === 'enable' || action === 'confirm' ? 'active' : existing?.status ?? 'active';
  const memory: PersonalMemory = {
    id: existing?.id ?? uid(), kind: MEMORY_KIND_OPTIONS.find((item) => item.value === body.kind)?.value ?? existing?.kind ?? 'preference',
    title: typeof body.title === 'string' ? body.title : existing?.title ?? null,
    content, scope, topicId, status, sourceRef, verificationStatus: status === 'candidate' ? 'unverified' : 'user_confirmed',
    sourceType: existing?.sourceType ?? 'user', validFrom: null,
    validUntil: body.validUntil === undefined ? existing?.validUntil ?? null : typeof body.validUntil === 'number' ? body.validUntil : null,
    supersedesId: null, enabled: status === 'active', revision: (existing?.revision ?? 0) + 1,
    sources: [{ sourceEntityType, sourceEntityId, sourceVersion: source.revision, sourceExcerpt: source.excerpt, createdAt: now }],
    updatedAt: now, createdAt: existing?.createdAt ?? now,
  };
  memoryCache = [memory, ...memoryCache.filter((item) => item.id !== memory.id)];
  saveLocal(MEMORY_KEY, memoryCache);
  return ok({ memory });
}

export async function localRequest(pathWithQuery: string, options?: RequestInit): Promise<LocalResponse> {
  options?.signal?.throwIfAborted();
  ensureAccount();
  const [path, rawQuery = ''] = pathWithQuery.split('?');
  const query = new URLSearchParams(rawQuery);
  const method = (options?.method ?? 'GET').toUpperCase();
  const body: Input = typeof options?.body === 'string' ? JSON.parse(options.body) ?? {} : {};
  if (path === '/settings/memory') {
    if (method === 'PUT' && typeof body.longTermMemoryEnabled === 'boolean') {
      memoryEnabled = body.longTermMemoryEnabled;
      saveLocal(MEMORY_ENABLED_KEY, memoryEnabled);
    }
    return ok({ longTermMemoryEnabled: memoryEnabled, source: 'browser' });
  }
  if (path === '/memories' || path.startsWith('/memories/')) return memoryRequest(method, path, query, body);
  if (path === '/attempts' && method === 'POST') return createPractice(body);
  if (path === '/attempts' && method === 'GET') {
    const topicId = query.get('topicId');
    const items = loadDb().attempts.map((row) => practiceOf(row.id)!).filter((item) => !topicId || item.topicId === topicId);
    return ok(listPage(items.reverse(), query));
  }
  const details = /^\/attempts\/([^/]+)\/details$/.exec(path);
  if (details && method === 'PATCH') {
    const id = details[1];
    const current = practiceOf(id);
    if (!current) return fail(404, 'not_found', '找不到这次实践。');
    if (current.revision !== body.revision) return fail(409, 'revision_conflict', '请刷新后再编辑。');
    const text = (value: unknown, previous: string | null) => value === undefined ? previous : typeof value === 'string' ? value.trim() || null : null;
    practiceDetails.set(id, { problems: text(body.problems, current.problems), openQuestions: text(body.openQuestions, current.openQuestions), followUp: text(body.followUp, current.followUp) });
    saveLocal(PRACTICE_DETAILS_KEY, [...practiceDetails]);
    mutate((db) => { const row = db.attempts.find((item) => item.id === id)!; row.revision += 1; row.updatedAt = Date.now(); });
    return ok({ attempt: practiceOf(id) });
  }
  if (path === '/ai/context') return ok({ sources: [], dropped: [], notes: [], topicState: null });
  if (path === '/knowledge-relations' && method === 'GET') return ok({ ...listPage([], query), focus: null, nodes: [] });
  if (method === 'GET' && ['/plans', '/plan-drafts', '/research/explores', '/resources'].includes(path)) return ok(listPage([], query));
  const response = handleLocalRequest(method, pathWithQuery, body);
  if (response.body?.error === 'not_found' && response.status === 404) {
    return fail(404, 'competition_unavailable', '这个功能保留在正式产品范围，参赛版可体验浏览器内的记录、主题、图谱、记忆和成长日记。');
  }
  return response;
}
