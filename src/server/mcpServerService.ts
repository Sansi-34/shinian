/**
 * 拾念 SHINIAN · 内置 MCP Server 与 Personal Agent 外脑执行引擎（AGENT-MCP-001）
 *
 * 设计目标：
 *  - 让用户的 Personal Agent（Grok Bot / 魔改 Hob / Muse / Claude / Cursor / 任意自建 Agent）
 *    将「拾念」作为本地或云端的“个人成长与知识外脑”，安全、可控、可审计地对文章/念头/日记/主题/待办做增删改查。
 *  - 同一套业务内核同时驱动三种协议入口：
 *    1. MCP Streamable HTTP（POST /mcp，JSON-RPC 2.0，兼容 2025-06-18 / 2025-03-26 / 2024-11-05）
 *    2. MCP Stdio 零依赖桥接脚本（scripts/shinian-mcp-stdio.mjs）
 *    3. 标准 Bearer Token REST API（/api/agent/v1/* + /api/agent/v1/openapi.json）
 *  - 严格权限边界：
 *    - 强制按 Token 作用域（read / write / delete）校验；
 *    - 物理删除强制要求 delete 权限 + confirm: true，并完整执行级联清洗（FTS5/日记/主题/引用）；
 *    - 绝对隔离敏感表（ai_settings、sessions、accounts、agent_api_tokens、mcp_servers、主密钥）。
 */
import { randomUUID } from 'node:crypto';
import { sqlite } from '../db/db';
import { MAX_CAPTURE_CHARS } from './aiSettings';
import { invalidateAskSourcesForDeletedAttempts, invalidateAskSourcesForDeletedCapture } from './askData';
import { invalidateGenerationContextsForDeletedAttempts } from './aiExperience';
import {
  clearExperienceAttemptContexts,
  invalidateExperienceSourcesForDeletedAttempts,
  invalidateExperienceSourcesForDeletedCapture,
} from './experienceService';
import { commitDailyPlan } from './dailyPlannerService';
import { buildEveningDiaryDraft, buildMorningBrief } from './dailyBriefService';
import * as diaries from './diaryService';
import { FTS_ENTITY_TYPES, runFullTextSearch, type FtsEntityType } from './ftsSearchService';
import { invalidateStageReviewSourcesForDeletedAttempts, invalidateStageReviewSourcesForDeletedCapture } from './reviewData';
import { deleteSchedulesForAttemptIds } from './scheduleService';
import { getTodayOverview, type PlanPriority, type TimeBucket } from './todaySnapshotService';
import {
  addTopicMembers,
  cleanupTopicsForDeletedCapture,
  createTopic,
  listTopics,
  listTopicsForCapture,
  TopicHttpError,
} from './topicService';
import { searchWebNow } from './webAccessService';
import {
  hasAgentScope,
  recordAgentAudit,
  type AgentScope,
  type AuthenticatedAgentToken,
} from './agentTokenService';
import { notifySyncChange } from './syncEngineService';

export class AgentActionError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface AgentNoteItem {
  id: string;
  kind: 'thought' | 'experience';
  title: string;
  content: string;
  revision: number;
  archived: boolean;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
  topics?: Array<{ id: string; title: string }>;
}

interface CaptureSqlRow {
  id: string;
  raw_text: string;
  kind: string;
  revision: number;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  experience_title?: string | null;
}

function deriveNoteTitle(rawText: string, experienceTitle?: string | null): string {
  if (experienceTitle && experienceTitle.trim()) return experienceTitle.trim();
  const firstLine = (rawText.split(/\r?\n/u).find((line) => line.trim().length > 0) ?? '').trim();
  const cleaned = firstLine.replace(/^#+\s*/u, '').trim();
  if (!cleaned) return '无标题笔记';
  return cleaned.length > 80 ? `${cleaned.slice(0, 80)}…` : cleaned;
}

function toNoteItem(row: CaptureSqlRow, topics?: Array<{ id: string; title: string }>): AgentNoteItem {
  return {
    id: row.id,
    kind: row.kind === 'experience' ? 'experience' : 'thought',
    title: deriveNoteTitle(row.raw_text, row.experience_title),
    content: row.raw_text,
    revision: row.revision,
    archived: row.archived_at !== null,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(topics ? { topics } : {}),
  };
}

function assertScope(
  token: AuthenticatedAgentToken,
  required: AgentScope,
  transport: 'mcp_http' | 'rest_api',
  action: string,
  targetRef?: string | null,
): void {
  if (!hasAgentScope(token, required)) {
    recordAgentAudit({
      token,
      transport,
      action,
      targetRef: targetRef ?? null,
      scopeRequired: required,
      status: 'denied',
      summary: `Token 缺少 ${required} 权限（当前权限：${token.scopes.join(', ')}）`,
    });
    throw new AgentActionError(
      403,
      'insufficient_scope',
      `当前 Agent Token 缺少 "${required}" 权限（已授权：${token.scopes.join(', ')}）。请到「拾念 → 设置 → 联网与 Agent 接入」调整权限。`,
    );
  }
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number.parseInt(value, 10) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

/* ============================================================================
 *  核心 CRUD 操作实现（同时供 MCP Tools 与 REST /api/agent/v1/* 调用）
 * ========================================================================== */

export function agentSearchWorkspace(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  input: { query: string; types?: string[]; limit?: number },
) {
  assertScope(token, 'read', transport, 'shinian_search');
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!query) {
    throw new AgentActionError(400, 'query_required', '请提供搜索关键词 query。');
  }
  const allowedTypes = Array.isArray(input.types)
    ? input.types.filter((t): t is FtsEntityType => (FTS_ENTITY_TYPES as readonly string[]).includes(t))
    : undefined;
  const limit = clampInt(input.limit, 10, 1, 30);
  const result = runFullTextSearch(query, {
    types: allowedTypes && allowedTypes.length > 0 ? allowedTypes : undefined,
    limitPerType: Math.min(10, limit),
  });
  const flatHits = result.unified
    .slice(0, limit)
    .map((hit) => ({
      entityType: hit.entityType,
      id: hit.id,
      ref: `${hit.entityType}:${hit.id}`,
      title: hit.title,
      snippet: hit.snippet,
      updatedAt: hit.updatedAt,
    }));

  recordAgentAudit({
    token,
    transport,
    action: 'shinian_search',
    scopeRequired: 'read',
    status: 'ok',
    summary: `搜索「${query.slice(0, 40)}」命中 ${flatHits.length} 条`,
  });

  return {
    query,
    total: flatHits.length,
    hits: flatHits,
  };
}

export function agentListNotes(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  input: {
    kind?: 'thought' | 'experience' | 'all';
    archived?: boolean;
    topicId?: string;
    q?: string;
    limit?: number;
    offset?: number;
  } = {},
) {
  assertScope(token, 'read', transport, 'shinian_list_notes');
  const kind = input.kind === 'experience' || input.kind === 'all' ? input.kind : 'thought';
  const archived = input.archived === true;
  const limit = clampInt(input.limit, 20, 1, 100);
  const offset = clampInt(input.offset, 0, 0, 10_000);
  const q = typeof input.q === 'string' ? input.q.trim() : '';
  const topicId = typeof input.topicId === 'string' ? input.topicId.trim() : '';

  const joins: string[] = ['LEFT JOIN experience_notes e ON e.capture_id = c.id'];
  const where: string[] = [archived ? 'c.archived_at IS NOT NULL' : 'c.archived_at IS NULL'];
  const params: unknown[] = [];

  if (kind !== 'all') {
    where.push('c.kind = ?');
    params.push(kind);
  }
  if (topicId) {
    joins.push('INNER JOIN topic_members tm ON tm.capture_id = c.id');
    where.push('tm.topic_id = ?');
    params.push(topicId);
  }
  if (q) {
    where.push("(c.raw_text LIKE ? ESCAPE '\\' OR COALESCE(e.title, '') LIKE ? ESCAPE '\\')");
    const pat = `%${q.replace(/[\\%_]/g, '\\$&')}%`;
    params.push(pat, pat);
  }

  const joinSql = joins.join(' ');
  const whereSql = `WHERE ${where.join(' AND ')}`;
  const totalRow = sqlite
    .prepare(`SELECT COUNT(DISTINCT c.id) AS total FROM captures c ${joinSql} ${whereSql}`)
    .get(...params) as { total: number };
  const rows = sqlite
    .prepare(
      `SELECT DISTINCT c.id, c.raw_text, c.kind, c.revision, c.archived_at, c.created_at, c.updated_at,
              e.title AS experience_title
         FROM captures c
         ${joinSql}
         ${whereSql}
        ORDER BY c.updated_at DESC, c.created_at DESC
        LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as CaptureSqlRow[];

  recordAgentAudit({
    token,
    transport,
    action: 'shinian_list_notes',
    scopeRequired: 'read',
    status: 'ok',
    summary: `读取笔记列表（返回 ${rows.length}/${totalRow.total} 条）`,
  });

  return {
    total: totalRow.total,
    limit,
    offset,
    notes: rows.map((row) => toNoteItem(row)),
  };
}

export function agentGetNote(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  id: string,
) {
  const noteId = typeof id === 'string' ? id.trim() : '';
  assertScope(token, 'read', transport, 'shinian_get_note', noteId ? `capture:${noteId}` : null);
  if (!noteId) throw new AgentActionError(400, 'id_required', '请提供笔记 ID。');

  const row = sqlite
    .prepare(
      `SELECT c.id, c.raw_text, c.kind, c.revision, c.archived_at, c.created_at, c.updated_at,
              e.title AS experience_title
         FROM captures c
         LEFT JOIN experience_notes e ON e.capture_id = c.id
        WHERE c.id = ?
        LIMIT 1`,
    )
    .get(noteId) as CaptureSqlRow | undefined;
  if (!row) {
    throw new AgentActionError(404, 'note_not_found', `未找到 ID 为 ${noteId} 的笔记。`);
  }

  let topics: Array<{ id: string; title: string }> = [];
  try {
    const tInfo = listTopicsForCapture(noteId) as { topics?: Array<{ id: string; title: string }> };
    topics = Array.isArray(tInfo.topics)
      ? tInfo.topics.map((t) => ({ id: t.id, title: t.title }))
      : [];
  } catch {
    topics = [];
  }

  const attemptsRows = sqlite
    .prepare(
      `SELECT id, step, state, result_text AS resultText, outcome, updated_at AS updatedAt
         FROM attempts
        WHERE capture_id = ?
        ORDER BY created_at DESC
        LIMIT 20`,
    )
    .all(noteId) as Array<{
    id: string;
    step: string;
    state: string;
    resultText: string | null;
    outcome: string | null;
    updatedAt: number;
  }>;

  recordAgentAudit({
    token,
    transport,
    action: 'shinian_get_note',
    targetRef: `capture:${noteId}`,
    scopeRequired: 'read',
    status: 'ok',
    summary: `读取笔记「${deriveNoteTitle(row.raw_text, row.experience_title).slice(0, 40)}」`,
  });

  return {
    note: toNoteItem(row, topics),
    attempts: attemptsRows,
  };
}

export function agentCreateNote(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  input: { title?: string; content: string; topicIds?: string[] },
) {
  assertScope(token, 'write', transport, 'shinian_create_note');
  const rawContent = typeof input.content === 'string' ? input.content.trim() : '';
  const rawTitle = typeof input.title === 'string' ? input.title.trim() : '';
  const combined = rawTitle
    ? rawContent.startsWith(`# ${rawTitle}`)
      ? rawContent
      : `# ${rawTitle}\n\n${rawContent}`
    : rawContent;
  if (!combined) {
    throw new AgentActionError(400, 'content_required', '请提供笔记正文 content。');
  }
  if (combined.length > MAX_CAPTURE_CHARS) {
    throw new AgentActionError(
      400,
      'content_too_long',
      `笔记正文不能超过 ${MAX_CAPTURE_CHARS} 个字符。`,
    );
  }

  const now = Date.now();
  const id = `cap-${now}-${Math.random().toString(36).slice(2, 8)}`;
  sqlite
    .prepare(
      `INSERT INTO captures (id, raw_text, kind, revision, archived_at, created_at, updated_at)
       VALUES (?, ?, 'thought', 1, NULL, ?, ?)`,
    )
    .run(id, combined, now, now);

  const attachedTopics: string[] = [];
  if (Array.isArray(input.topicIds) && input.topicIds.length > 0) {
    for (const tid of input.topicIds.slice(0, 10)) {
      if (typeof tid !== 'string' || !tid.trim()) continue;
      try {
        addTopicMembers(tid.trim(), {
          captureIds: [id],
          operationId: `agent-link-${randomUUID()}`,
        });
        attachedTopics.push(tid.trim());
      } catch {
        /* 单个不存在的 topicId 不阻断笔记创建 */
      }
    }
  }

  const created = sqlite
    .prepare(
      `SELECT id, raw_text, kind, revision, archived_at, created_at, updated_at
         FROM captures WHERE id = ?`,
    )
    .get(id) as CaptureSqlRow;

  recordAgentAudit({
    token,
    transport,
    action: 'shinian_create_note',
    targetRef: `capture:${id}`,
    scopeRequired: 'write',
    status: 'ok',
    summary: `新建笔记「${deriveNoteTitle(combined).slice(0, 40)}」`,
  });
  notifySyncChange();

  return {
    note: toNoteItem(created),
    attachedTopicIds: attachedTopics,
  };
}

export function agentUpdateNote(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  id: string,
  input: { content: string; expectedRevision?: number },
) {
  const noteId = typeof id === 'string' ? id.trim() : '';
  assertScope(token, 'write', transport, 'shinian_update_note', noteId ? `capture:${noteId}` : null);
  if (!noteId) throw new AgentActionError(400, 'id_required', '请提供笔记 ID。');

  const content = typeof input.content === 'string' ? input.content.trim() : '';
  if (!content) throw new AgentActionError(400, 'content_required', '更新正文 content 不能为空。');
  if (content.length > MAX_CAPTURE_CHARS) {
    throw new AgentActionError(400, 'content_too_long', `笔记正文不能超过 ${MAX_CAPTURE_CHARS} 个字符。`);
  }

  const existing = sqlite
    .prepare(
      `SELECT id, raw_text, kind, revision, archived_at, created_at, updated_at
         FROM captures WHERE id = ? LIMIT 1`,
    )
    .get(noteId) as CaptureSqlRow | undefined;
  if (!existing) {
    throw new AgentActionError(404, 'note_not_found', `未找到 ID 为 ${noteId} 的笔记。`);
  }

  if (input.expectedRevision !== undefined && input.expectedRevision !== existing.revision) {
    throw new AgentActionError(
      409,
      'revision_conflict',
      `版本冲突：预期 revision=${input.expectedRevision}，当前最新为 revision=${existing.revision}，请先重新读取最新正文后再修改。`,
    );
  }

  const now = Date.now();
  const res = sqlite
    .prepare(
      `UPDATE captures
          SET raw_text = ?, revision = revision + 1, updated_at = ?
        WHERE id = ? AND revision = ?`,
    )
    .run(content, now, noteId, existing.revision);
  if (res.changes === 0) {
    throw new AgentActionError(409, 'revision_conflict', '并发版本冲突，请重新读取后重试。');
  }

  const updated = sqlite
    .prepare(
      `SELECT id, raw_text, kind, revision, archived_at, created_at, updated_at
         FROM captures WHERE id = ?`,
    )
    .get(noteId) as CaptureSqlRow;

  recordAgentAudit({
    token,
    transport,
    action: 'shinian_update_note',
    targetRef: `capture:${noteId}`,
    scopeRequired: 'write',
    status: 'ok',
    summary: `更新笔记至 v${updated.revision}「${deriveNoteTitle(content).slice(0, 40)}」`,
  });
  notifySyncChange();

  return { note: toNoteItem(updated) };
}

export function agentArchiveNote(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  id: string,
  archived = true,
) {
  const noteId = typeof id === 'string' ? id.trim() : '';
  assertScope(token, 'write', transport, 'shinian_archive_note', noteId ? `capture:${noteId}` : null);
  if (!noteId) throw new AgentActionError(400, 'id_required', '请提供笔记 ID。');

  const now = Date.now();
  const res = sqlite
    .prepare(`UPDATE captures SET archived_at = ?, updated_at = ? WHERE id = ?`)
    .run(archived ? now : null, now, noteId);
  if (res.changes === 0) {
    throw new AgentActionError(404, 'note_not_found', `未找到 ID 为 ${noteId} 的笔记。`);
  }

  const updated = sqlite
    .prepare(
      `SELECT id, raw_text, kind, revision, archived_at, created_at, updated_at
         FROM captures WHERE id = ?`,
    )
    .get(noteId) as CaptureSqlRow;

  recordAgentAudit({
    token,
    transport,
    action: 'shinian_archive_note',
    targetRef: `capture:${noteId}`,
    scopeRequired: 'write',
    status: 'ok',
    summary: archived ? `归档笔记 ${noteId}` : `恢复归档笔记 ${noteId}`,
  });

  return { note: toNoteItem(updated) };
}

export function agentDeleteNote(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  id: string,
  confirm?: boolean,
) {
  const noteId = typeof id === 'string' ? id.trim() : '';
  assertScope(token, 'delete', transport, 'shinian_delete_note', noteId ? `capture:${noteId}` : null);
  if (!noteId) throw new AgentActionError(400, 'id_required', '请提供笔记 ID。');
  if (confirm !== true) {
    recordAgentAudit({
      token,
      transport,
      action: 'shinian_delete_note',
      targetRef: `capture:${noteId}`,
      scopeRequired: 'delete',
      status: 'denied',
      summary: '未传 confirm=true，已阻断物理删除',
    });
    throw new AgentActionError(
      400,
      'delete_confirmation_required',
      '物理删除不可恢复：如仅需隐藏请改用 shinian_archive_note；确需永久删除请显式传 confirm: true。',
    );
  }

  const existing = sqlite
    .prepare(`SELECT id, raw_text, kind FROM captures WHERE id = ? LIMIT 1`)
    .get(noteId) as { id: string; raw_text: string; kind: string } | undefined;
  if (!existing) {
    throw new AgentActionError(404, 'note_not_found', `未找到 ID 为 ${noteId} 的笔记。`);
  }

  const attemptIds = (
    sqlite.prepare(`SELECT id FROM attempts WHERE capture_id = ?`).all(noteId) as Array<{ id: string }>
  ).map((r) => r.id);

  const summaryTitle = deriveNoteTitle(existing.raw_text).slice(0, 40);
  const tx = sqlite.transaction(() => {
    invalidateGenerationContextsForDeletedAttempts(attemptIds);
    invalidateStageReviewSourcesForDeletedAttempts(attemptIds);
    invalidateAskSourcesForDeletedAttempts(attemptIds);
    invalidateAskSourcesForDeletedCapture(noteId);
    invalidateExperienceSourcesForDeletedAttempts(attemptIds);
    invalidateExperienceSourcesForDeletedCapture(noteId);
    if (existing.kind === 'experience') {
      clearExperienceAttemptContexts(noteId);
    }
    cleanupTopicsForDeletedCapture(noteId);
    sqlite
      .prepare('DELETE FROM capture_links WHERE from_capture_id = ? OR to_capture_id = ?')
      .run(noteId, noteId);
    if (attemptIds.length > 0) {
      deleteSchedulesForAttemptIds(attemptIds);
      const placeholders = attemptIds.map(() => '?').join(',');
      sqlite
        .prepare(
          `DELETE FROM attempt_references WHERE from_attempt_id IN (${placeholders}) OR to_attempt_id IN (${placeholders})`,
        )
        .run(...attemptIds, ...attemptIds);
      sqlite.prepare(`DELETE FROM attempts WHERE capture_id = ?`).run(noteId);
    }
    sqlite.prepare(`DELETE FROM ai_generations WHERE capture_id = ?`).run(noteId);
    invalidateStageReviewSourcesForDeletedCapture(noteId);
    sqlite.prepare(`DELETE FROM captures WHERE id = ?`).run(noteId);
  });
  tx();

  recordAgentAudit({
    token,
    transport,
    action: 'shinian_delete_note',
    targetRef: `capture:${noteId}`,
    scopeRequired: 'delete',
    status: 'ok',
    summary: `永久删除笔记「${summaryTitle}」（联动清理 ${attemptIds.length} 条实践）`,
  });
  notifySyncChange();

  return {
    deleted: true,
    id: noteId,
    deletedAttempts: attemptIds.length,
  };
}

export function agentListTopics(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  input: { q?: string; archived?: boolean; limit?: number; offset?: number } = {},
) {
  assertScope(token, 'read', transport, 'shinian_list_topics');
  const res = listTopics({
    archived: input.archived ? '1' : '0',
    q: input.q,
    limit: clampInt(input.limit, 20, 1, 50),
    offset: clampInt(input.offset, 0, 0, 1000),
  });
  recordAgentAudit({
    token,
    transport,
    action: 'shinian_list_topics',
    scopeRequired: 'read',
    status: 'ok',
    summary: `读取主题列表（${res.topics.length}/${res.total}）`,
  });
  return res;
}

export function agentCreateTopic(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  input: {
    title: string;
    exploringQuestion?: string;
    description?: string;
    continueNote?: string;
    category?: string;
    captureIds?: string[];
  },
) {
  assertScope(token, 'write', transport, 'shinian_create_topic');
  try {
    const created = createTopic({
      title: input.title,
      exploringQuestion: input.exploringQuestion,
      description: input.description,
      continueNote: input.continueNote,
      category: input.category,
      captureIds: input.captureIds ?? [],
      operationId: `agent-topic-${randomUUID()}`,
    });
    const topicObj = (created.body as { topic?: { id?: string; title?: string } }).topic;
    recordAgentAudit({
      token,
      transport,
      action: 'shinian_create_topic',
      targetRef: topicObj?.id ? `topic:${topicObj.id}` : null,
      scopeRequired: 'write',
      status: 'ok',
      summary: `创建主题「${(topicObj?.title ?? input.title).slice(0, 40)}」`,
    });
    return created.body;
  } catch (err) {
    if (err instanceof TopicHttpError) {
      throw new AgentActionError(err.status, String(err.body.error ?? 'topic_error'), String(err.body.message ?? err.message));
    }
    throw err;
  }
}

export function agentListDiaries(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  input: { from?: string; to?: string; limit?: number; offset?: number } = {},
) {
  assertScope(token, 'read', transport, 'shinian_list_diaries');
  const query = diaries.diaryListQuery.parse({
    ...(input.from ? { from: input.from } : {}),
    ...(input.to ? { to: input.to } : {}),
    limit: String(clampInt(input.limit, 14, 1, 50)),
    offset: String(clampInt(input.offset, 0, 0, 1000)),
  });
  const res = diaries.listDiaries(query);
  recordAgentAudit({
    token,
    transport,
    action: 'shinian_list_diaries',
    scopeRequired: 'read',
    status: 'ok',
    summary: `读取成长日记（${res.items.length} 篇）`,
  });
  return res;
}

export function agentUpsertDiary(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  dateKey: string,
  input: {
    bodyMarkdown: string;
    userReflection?: string;
    timezone?: string;
    confirm?: boolean;
    note?: string;
  },
) {
  const parsedDate = diaries.dateKeySchema.safeParse(dateKey);
  if (!parsedDate.success) {
    throw new AgentActionError(400, 'invalid_date_key', '日期格式必须为 YYYY-MM-DD。');
  }
  assertScope(token, 'write', transport, 'shinian_upsert_diary', `diary:${parsedDate.data}`);

  const bodyMarkdown = typeof input.bodyMarkdown === 'string' ? input.bodyMarkdown : '';
  const userReflection = typeof input.userReflection === 'string' ? input.userReflection : undefined;
  const opId = `agent-diary-${randomUUID()}`;

  const result = input.confirm
    ? diaries.confirmDailyDiary(parsedDate.data, {
        bodyMarkdown,
        userReflection,
        timezone: input.timezone,
        origin: 'manual',
        note: input.note ?? `由 Agent(${token.name}) 写入确认`,
        operationId: opId,
      })
    : diaries.saveDailyDiaryDraft(parsedDate.data, {
        bodyMarkdown,
        userReflection,
        timezone: input.timezone,
        origin: 'manual',
        operationId: opId,
      });

  recordAgentAudit({
    token,
    transport,
    action: 'shinian_upsert_diary',
    targetRef: `diary:${parsedDate.data}`,
    scopeRequired: 'write',
    status: 'ok',
    summary: `${input.confirm ? '确认写入' : '保存草稿'}日记 ${parsedDate.data}`,
  });
  return result;
}

export function agentGetTodayOverview(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  input: { timezone?: string } = {},
) {
  assertScope(token, 'read', transport, 'shinian_get_today_overview');
  const overview = getTodayOverview({ timezone: input.timezone });
  recordAgentAudit({
    token,
    transport,
    action: 'shinian_get_today_overview',
    targetRef: `today:${overview.dateKey}`,
    scopeRequired: 'read',
    status: 'ok',
    summary: `读取今日实况（日程 ${overview.counts.schedules} / 待办 ${overview.counts.todos}）`,
  });
  return overview;
}

export function agentAddTodayTodo(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  input: {
    title: string;
    bucket?: TimeBucket;
    priority?: PlanPriority;
    estimatedMinutes?: number | null;
    why?: string;
    addToSchedule?: boolean;
    startTime?: string | null;
    endTime?: string | null;
    dateKey?: string;
    timezone?: string;
    topicId?: string | null;
  },
) {
  assertScope(token, 'write', transport, 'shinian_add_today_todo');
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) throw new AgentActionError(400, 'title_required', '请提供待办标题 title。');
  const today = getTodayOverview({ timezone: input.timezone });
  const dateKey = input.dateKey && /^\d{4}-\d{2}-\d{2}$/.test(input.dateKey) ? input.dateKey : today.dateKey;
  const bucket: TimeBucket =
    input.bucket === 'morning' || input.bucket === 'afternoon' || input.bucket === 'evening' || input.bucket === 'later'
      ? input.bucket
      : 'afternoon';
  const priority: PlanPriority =
    input.priority === 'P0' || input.priority === 'P1' || input.priority === 'P2'
      ? input.priority
      : 'P1';

  const result = commitDailyPlan({
    operationId: `agent-todo-${randomUUID()}`,
    dateKey,
    timezone: input.timezone,
    topicId: input.topicId ?? null,
    summary: `Agent(${token.name}) 写入：${title}`,
    requirements: [],
    items: [
      {
        title,
        bucket,
        priority,
        estimatedMinutes: input.estimatedMinutes ?? null,
        why: input.why ?? null,
        addToSchedule: input.addToSchedule === true,
        startTime: input.startTime ?? null,
        endTime: input.endTime ?? null,
      },
    ],
  });

  recordAgentAudit({
    token,
    transport,
    action: 'shinian_add_today_todo',
    targetRef: result.captureId ? `capture:${result.captureId}` : `today:${dateKey}`,
    scopeRequired: 'write',
    status: 'ok',
    summary: `新增今日待办 [${bucket}/${priority}]「${title.slice(0, 40)}」`,
  });

  return result;
}

export function agentGetDailyBrief(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  input: { timezone?: string } = {},
) {
  assertScope(token, 'read', transport, 'shinian_get_daily_brief');
  const brief = buildMorningBrief({ timezone: input.timezone });
  recordAgentAudit({
    token,
    transport,
    action: 'shinian_get_daily_brief',
    targetRef: `today:${brief.dateKey}`,
    scopeRequired: 'read',
    status: 'ok',
    summary: `读取每日早报（待推进 ${brief.counts.todos} / P0 ${brief.counts.p0Todos} / 新念头 ${brief.counts.recentCaptures}）`,
  });
  return brief;
}

export function agentToggleTodayTodo(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  todoId: string,
  input: { completed?: boolean } = {},
) {
  const cleanId = typeof todoId === 'string' ? todoId.trim() : '';
  if (!cleanId) {
    throw new AgentActionError(400, 'todo_id_required', '请提供今日待办 ID。');
  }
  assertScope(token, 'write', transport, 'shinian_toggle_today_todo', `attempt:${cleanId}`);

  const row = sqlite
    .prepare('SELECT id, step, state, revision FROM attempts WHERE id = ?')
    .get(cleanId) as { id: string; step: string; state: string; revision: number } | undefined;
  if (!row) {
    throw new AgentActionError(404, 'todo_not_found', `未找到 ID 为 ${cleanId} 的今日待办事项。`);
  }

  const nextCompleted =
    typeof input.completed === 'boolean' ? input.completed : row.state !== 'done';
  const nextState = nextCompleted ? 'done' : 'todo';
  const now = Date.now();
  const nextRevision = (row.revision ?? 1) + 1;

  sqlite
    .prepare('UPDATE attempts SET state = ?, revision = ?, updated_at = ? WHERE id = ?')
    .run(nextState, nextRevision, now, cleanId);
  notifySyncChange();

  recordAgentAudit({
    token,
    transport,
    action: 'shinian_toggle_today_todo',
    targetRef: `attempt:${cleanId}`,
    scopeRequired: 'write',
    status: 'ok',
    summary: `${nextCompleted ? '勾选划去完成' : '撤销恢复待办'}「${row.step.slice(0, 42)}」`,
  });

  return {
    id: cleanId,
    step: row.step,
    state: nextState,
    completed: nextCompleted,
    revision: nextRevision,
    updatedAt: now,
  };
}

export async function agentGenerateEveningDiary(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  input: {
    dateKey?: string;
    timezone?: string;
    agentNote?: string;
    saveDraft?: boolean;
  } = {},
  signal?: AbortSignal,
) {
  const shouldSave = input.saveDraft === true;
  assertScope(
    token,
    shouldSave ? 'write' : 'read',
    transport,
    'shinian_generate_evening_diary',
    input.dateKey ? `diary:${input.dateKey}` : null,
  );

  const draft = await buildEveningDiaryDraft({
    accountId: `agent:${token.id}`,
    dateKey: input.dateKey ?? null,
    timezone: input.timezone ?? null,
    useAi: false,
    useMemory: false,
    signal,
  });

  const cleanAgentNote = typeof input.agentNote === 'string' ? input.agentNote.trim() : '';
  const mergedMarkdown = cleanAgentNote
    ? `${draft.bodyMarkdown.trim()}\n\n### Personal Agent 晚间协同小结（${token.name}）\n\n> ${cleanAgentNote.replace(/\r?\n/gu, '\n> ')}\n`
    : draft.bodyMarkdown;

  let savedDiary: unknown = null;
  if (shouldSave) {
    savedDiary = diaries.saveDailyDiaryDraft(draft.dateKey, {
      bodyMarkdown: mergedMarkdown,
      timezone: draft.timezone,
      origin: 'manual',
      sources: draft.sources.map((s) => ({
        sourceRef: s.sourceRef,
        title: s.title,
        excerptSnapshot: s.excerptSnapshot,
        href: s.href,
        epistemicKind: s.epistemicKind,
      })),
      expectedLockVersion: draft.existingDiary?.lockVersion,
      operationId: `agent-evening-${randomUUID()}`,
    });
    notifySyncChange();
  }

  recordAgentAudit({
    token,
    transport,
    action: 'shinian_generate_evening_diary',
    targetRef: `diary:${draft.dateKey}`,
    scopeRequired: shouldSave ? 'write' : 'read',
    status: 'ok',
    summary: `${shouldSave ? '生成并存入晚间日记草稿' : '汇总晚间日记素材'} ${draft.dateKey}（素材 ${draft.counts.totalMaterials} 条）`,
  });

  return {
    ...draft,
    bodyMarkdown: mergedMarkdown,
    savedToDraft: shouldSave,
    savedDiary,
  };
}

export async function agentWebSearch(
  token: AuthenticatedAgentToken,
  transport: 'mcp_http' | 'rest_api',
  input: { query: string; limit?: number },
  signal?: AbortSignal,
) {
  assertScope(token, 'read', transport, 'shinian_web_search');
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  if (!query) throw new AgentActionError(400, 'query_required', '请提供搜索词 query。');
  try {
    const result = await searchWebNow(query, {
      limit: clampInt(input.limit, 5, 1, 8),
      signal,
    });
    recordAgentAudit({
      token,
      transport,
      action: 'shinian_web_search',
      scopeRequired: 'read',
      status: 'ok',
      summary: `联网搜索「${query.slice(0, 40)}」命中 ${result.items.length} 条（${result.engine}）`,
    });
    return result;
  } catch (err) {
    recordAgentAudit({
      token,
      transport,
      action: 'shinian_web_search',
      scopeRequired: 'read',
      status: 'error',
      summary: err instanceof Error ? err.message : String(err),
    });
    throw new AgentActionError(403, 'web_search_unavailable', err instanceof Error ? err.message : String(err));
  }
}

/* ============================================================================
 *  MCP Tool 清单 & JSON-RPC 2.0 协议分发
 * ========================================================================== */

interface McpToolDescriptor {
  name: string;
  description: string;
  scope: AgentScope;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
  inputSchema: Record<string, unknown>;
}

export const MCP_TOOLS: McpToolDescriptor[] = [
  {
    name: 'shinian_search',
    description: '在「拾念」本地知识库中执行 FTS5 全文搜索（覆盖念头文章、经验笔记、成长日记、主题、实践待办与记忆）。',
    scope: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: '搜索关键词（支持中文短语与英文前缀）' },
        types: {
          type: 'array',
          items: { type: 'string', enum: [...FTS_ENTITY_TYPES] },
          description: '可选：限定搜索实体类型',
        },
        limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 },
      },
    },
  },
  {
    name: 'shinian_list_notes',
    description: '列出「拾念」中的文章/念头/经验笔记，支持按主题、归档状态或关键词筛选。',
    scope: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['thought', 'experience', 'all'], default: 'thought' },
        archived: { type: 'boolean', default: false },
        topicId: { type: 'string', description: '可选：只看指定主题下的文章' },
        q: { type: 'string', description: '可选：正文模糊筛选词' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
    },
  },
  {
    name: 'shinian_get_note',
    description: '按 ID 获取单篇文章/念头的完整 Markdown 正文、当前 revision、所属主题及关联实践记录。',
    scope: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '文章/念头 ID（如 cap-...）' },
      },
    },
  },
  {
    name: 'shinian_create_note',
    description: '在「拾念」中创建一篇新文章/念头（支持 Markdown），可选关联到已有主题。',
    scope: 'write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['content'],
      properties: {
        title: { type: 'string', description: '可选：文章标题（将自动作为一级 Markdown 标题写入开头）' },
        content: { type: 'string', description: '文章正文（支持 Markdown）' },
        topicIds: { type: 'array', items: { type: 'string' }, description: '可选：同步挂入的主题 ID 列表' },
      },
    },
  },
  {
    name: 'shinian_update_note',
    description: '更新已有文章/念头的正文，支持传入 expectedRevision 乐观锁避免覆盖用户刚做的修改。',
    scope: 'write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['id', 'content'],
      properties: {
        id: { type: 'string', description: '文章/念头 ID' },
        content: { type: 'string', description: '更新后的完整正文（Markdown）' },
        expectedRevision: { type: 'integer', description: '推荐传入读取到的 revision 以防止并发覆盖' },
      },
    },
  },
  {
    name: 'shinian_archive_note',
    description: '归档（软删除）或恢复文章/念头。推荐优先使用此工具而不是永久物理删除。',
    scope: 'write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '文章/念头 ID' },
        archived: { type: 'boolean', default: true, description: 'true=归档，false=恢复' },
      },
    },
  },
  {
    name: 'shinian_delete_note',
    description: '永久物理删除一篇文章/念头及其关联实践记录（不可恢复，需要 Token 具备 delete 权限且传 confirm=true）。',
    scope: 'delete',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['id', 'confirm'],
      properties: {
        id: { type: 'string', description: '待删除文章/念头 ID' },
        confirm: { type: 'boolean', description: '必须显式传 true 确认永久删除' },
      },
    },
  },
  {
    name: 'shinian_list_topics',
    description: '列出「拾念」中的成长主题及其探索问题。',
    scope: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string' },
        archived: { type: 'boolean', default: false },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
    },
  },
  {
    name: 'shinian_create_topic',
    description: '创建一个新的成长主题，可选设置核心探索问题与初始收录笔记。',
    scope: 'write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string', description: '主题标题' },
        exploringQuestion: { type: 'string', description: '可选：当前正在探索的核心问题' },
        description: { type: 'string', description: '可选：主题说明' },
        captureIds: { type: 'array', items: { type: 'string' }, description: '可选：初始关联笔记 ID' },
      },
    },
  },
  {
    name: 'shinian_list_diaries',
    description: '列出指定日期范围内的成长日记。',
    scope: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: '起始日期 YYYY-MM-DD' },
        to: { type: 'string', description: '截止日期 YYYY-MM-DD' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 14 },
      },
    },
  },
  {
    name: 'shinian_upsert_diary',
    description: '写入或更新指定日期（YYYY-MM-DD）的成长日记内容（默认存为草稿，传 confirm=true 写入确认修订）。',
    scope: 'write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['dateKey', 'bodyMarkdown'],
      properties: {
        dateKey: { type: 'string', description: '日期 YYYY-MM-DD' },
        bodyMarkdown: { type: 'string', description: '日记 Markdown 正文' },
        userReflection: { type: 'string', description: '可选：自我反思摘录' },
        confirm: { type: 'boolean', default: false, description: 'true=直接确认归档为修订，false=保存草稿' },
      },
    },
  },
  {
    name: 'shinian_get_today_overview',
    description: '读取今日日程块、按上午/下午/晚上/暂缓与 P0/P1/P2 分组的待办清单及近期成长日记摘要。',
    scope: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        timezone: { type: 'string', description: '可选：IANA 时区，如 Asia/Shanghai' },
      },
    },
  },
  {
    name: 'shinian_add_today_todo',
    description: '向拾念的今日清单写入一条按时段（morning/afternoon/evening/later）与优先级（P0/P1/P2）标记的任务，可选排入具体日程时段。',
    scope: 'write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string', description: '任务名称' },
        bucket: { type: 'string', enum: ['morning', 'afternoon', 'evening', 'later'], default: 'afternoon' },
        priority: { type: 'string', enum: ['P0', 'P1', 'P2'], default: 'P1' },
        estimatedMinutes: { type: 'integer', minimum: 5, maximum: 480 },
        why: { type: 'string', description: '可选：为什么做这件事/完成标准' },
        addToSchedule: { type: 'boolean', default: false },
        startTime: { type: 'string', description: '可选：HH:MM，如 14:00' },
        endTime: { type: 'string', description: '可选：HH:MM，如 15:00' },
        dateKey: { type: 'string', description: '可选：YYYY-MM-DD，默认今天' },
      },
    },
  },
  {
    name: 'shinian_web_search',
    description: '借助「拾念」的 L3 联网搜索引擎检索最新公开网页（需用户已在拾念中开启 L3 联网开关）。',
    scope: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: '联网搜索词' },
        limit: { type: 'integer', minimum: 1, maximum: 8, default: 5 },
      },
    },
  },
  {
    name: 'shinian_get_daily_brief',
    description: '读取「拾念」每日早报：汇总今日聚焦导语、P0/P1 优先事项（含已划去完成状态）、今日日程、近 24 小时新念头与前期待续项，供 Personal Agent 晨间主动播报与协同规划。',
    scope: 'read',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        timezone: { type: 'string', description: '可选 IANA 时区，默认 Asia/Shanghai' },
      },
    },
  },
  {
    name: 'shinian_toggle_today_todo',
    description: '在「拾念」今日时段安排中勾选划去（标记完成）或撤销恢复某条待办事项，与桌面首页实时同步。',
    scope: 'write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '今日待办事项 ID（可从 shinian_get_today_overview 或 shinian_get_daily_brief 获取）' },
        completed: { type: 'boolean', description: 'true=勾选划去完成，false=撤销恢复为未完成；省略则自动翻转状态' },
      },
    },
  },
  {
    name: 'shinian_generate_evening_diary',
    description: '自动汇总当天所有真实念头、已划去完成的时段事项与日程，生成「晚间成长日记草稿」，可选附带 Personal Agent 协同复盘小结并存入草稿箱待主人确认。',
    scope: 'write',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        dateKey: { type: 'string', description: '可选日期 YYYY-MM-DD，默认今天' },
        timezone: { type: 'string', description: '可选 IANA 时区，默认 Asia/Shanghai' },
        agentNote: { type: 'string', description: '可选：Personal Agent 补充的晚间复盘洞察或明日建议（会清晰标注来源）' },
        saveDraft: { type: 'boolean', default: true, description: '是否直接保存为当日成长日记草稿（绝不跳过主人确认直接覆盖正式定稿）' },
      },
    },
  },
];

export const MCP_RESOURCES = [
  {
    uri: 'shinian://today/overview',
    name: '今日日程与优先级清单',
    description: '今天的日程安排、按时段/优先级拆解的待办事项与近期成长日记概览。',
    mimeType: 'application/json',
  },
  {
    uri: 'shinian://today/morning-brief',
    name: '每日早报与今日聚焦',
    description: '纯本地实时汇总的今日聚焦导语、优先推进项、日程与近 24 小时新念头。',
    mimeType: 'application/json',
  },
  {
    uri: 'shinian://notes/recent',
    name: '最近活跃文章与念头',
    description: '最近更新的 20 篇未归档文章/念头列表。',
    mimeType: 'application/json',
  },
  {
    uri: 'shinian://topics',
    name: '当前成长主题列表',
    description: '所有活跃成长主题及其核心探索问题。',
    mimeType: 'application/json',
  },
] as const;

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;

async function executeMcpToolCall(
  name: string,
  args: Record<string, unknown>,
  token: AuthenticatedAgentToken,
  signal?: AbortSignal,
): Promise<unknown> {
  switch (name) {
    case 'shinian_search':
      return agentSearchWorkspace(token, 'mcp_http', {
        query: String(args.query ?? ''),
        types: Array.isArray(args.types) ? args.types.map(String) : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      });
    case 'shinian_list_notes':
      return agentListNotes(token, 'mcp_http', {
        kind: args.kind === 'experience' || args.kind === 'all' ? args.kind : 'thought',
        archived: args.archived === true,
        topicId: typeof args.topicId === 'string' ? args.topicId : undefined,
        q: typeof args.q === 'string' ? args.q : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
        offset: typeof args.offset === 'number' ? args.offset : undefined,
      });
    case 'shinian_get_note':
      return agentGetNote(token, 'mcp_http', String(args.id ?? ''));
    case 'shinian_create_note':
      return agentCreateNote(token, 'mcp_http', {
        title: typeof args.title === 'string' ? args.title : undefined,
        content: String(args.content ?? ''),
        topicIds: Array.isArray(args.topicIds) ? args.topicIds.map(String) : undefined,
      });
    case 'shinian_update_note':
      return agentUpdateNote(token, 'mcp_http', String(args.id ?? ''), {
        content: String(args.content ?? ''),
        expectedRevision: typeof args.expectedRevision === 'number' ? args.expectedRevision : undefined,
      });
    case 'shinian_archive_note':
      return agentArchiveNote(
        token,
        'mcp_http',
        String(args.id ?? ''),
        args.archived === undefined ? true : Boolean(args.archived),
      );
    case 'shinian_delete_note':
      return agentDeleteNote(token, 'mcp_http', String(args.id ?? ''), args.confirm === true);
    case 'shinian_list_topics':
      return agentListTopics(token, 'mcp_http', {
        q: typeof args.q === 'string' ? args.q : undefined,
        archived: args.archived === true,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      });
    case 'shinian_create_topic':
      return agentCreateTopic(token, 'mcp_http', {
        title: String(args.title ?? ''),
        exploringQuestion: typeof args.exploringQuestion === 'string' ? args.exploringQuestion : undefined,
        description: typeof args.description === 'string' ? args.description : undefined,
        captureIds: Array.isArray(args.captureIds) ? args.captureIds.map(String) : undefined,
      });
    case 'shinian_list_diaries':
      return agentListDiaries(token, 'mcp_http', {
        from: typeof args.from === 'string' ? args.from : undefined,
        to: typeof args.to === 'string' ? args.to : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      });
    case 'shinian_upsert_diary':
      return agentUpsertDiary(token, 'mcp_http', String(args.dateKey ?? ''), {
        bodyMarkdown: String(args.bodyMarkdown ?? ''),
        userReflection: typeof args.userReflection === 'string' ? args.userReflection : undefined,
        confirm: args.confirm === true,
      });
    case 'shinian_get_today_overview':
      return agentGetTodayOverview(token, 'mcp_http', {
        timezone: typeof args.timezone === 'string' ? args.timezone : undefined,
      });
    case 'shinian_add_today_todo':
      return agentAddTodayTodo(token, 'mcp_http', {
        title: String(args.title ?? ''),
        bucket: args.bucket as TimeBucket | undefined,
        priority: args.priority as PlanPriority | undefined,
        estimatedMinutes: typeof args.estimatedMinutes === 'number' ? args.estimatedMinutes : undefined,
        why: typeof args.why === 'string' ? args.why : undefined,
        addToSchedule: args.addToSchedule === true,
        startTime: typeof args.startTime === 'string' ? args.startTime : undefined,
        endTime: typeof args.endTime === 'string' ? args.endTime : undefined,
        dateKey: typeof args.dateKey === 'string' ? args.dateKey : undefined,
      });
    case 'shinian_web_search':
      return agentWebSearch(
        token,
        'mcp_http',
        {
          query: String(args.query ?? ''),
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        },
        signal,
      );
    case 'shinian_get_daily_brief':
      return agentGetDailyBrief(token, 'mcp_http', {
        timezone: typeof args.timezone === 'string' ? args.timezone : undefined,
      });
    case 'shinian_toggle_today_todo':
      return agentToggleTodayTodo(token, 'mcp_http', String(args.id ?? ''), {
        completed: typeof args.completed === 'boolean' ? args.completed : undefined,
      });
    case 'shinian_generate_evening_diary':
      return agentGenerateEveningDiary(
        token,
        'mcp_http',
        {
          dateKey: typeof args.dateKey === 'string' ? args.dateKey : undefined,
          timezone: typeof args.timezone === 'string' ? args.timezone : undefined,
          agentNote: typeof args.agentNote === 'string' ? args.agentNote : undefined,
          saveDraft: args.saveDraft === undefined ? true : Boolean(args.saveDraft),
        },
        signal,
      );
    default:
      throw new AgentActionError(404, 'unknown_tool', `未知工具：${name}`);
  }
}

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

function rpcOk(id: string | number | null, result: unknown) {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: string | number | null, code: number, message: string, data?: unknown) {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

async function handleSingleRpc(
  req: JsonRpcRequest,
  token: AuthenticatedAgentToken,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | null> {
  if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
    return rpcError(null, -32600, 'Invalid JSON-RPC 2.0 Request');
  }
  const hasId = req.id !== undefined;
  const id = req.id ?? null;
  const params = req.params && typeof req.params === 'object' ? req.params : {};

  // JSON-RPC Notification（无 id）：按协议不返回正文
  if (!hasId && req.method.startsWith('notifications/')) {
    return null;
  }

  switch (req.method) {
    case 'initialize': {
      const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
        ? requestedVersion
        : SUPPORTED_PROTOCOL_VERSIONS[0];
      return rpcOk(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
          resources: { subscribe: false, listChanged: false },
        },
        serverInfo: {
          name: 'shinian-personal-brain',
          title: '拾念 SHINIAN 个人成长外脑 MCP Server',
          version: '0.2.0',
        },
        instructions:
          '你已连接到用户的「拾念 SHINIAN」个人知识与成长外脑。'
          + `当前令牌名称：${token.name}，已授权作用域：${token.scopes.join(', ')}。`
          + '修改已有笔记前建议先用 shinian_get_note 读取最新正文与 revision；除非用户明确确认永久删除，否则优先使用 shinian_archive_note 归档。',
      });
    }
    case 'ping':
      return rpcOk(id, {});
    case 'tools/list': {
      // 只向 Agent 列出该 Token 有权限或可感知的工具（附带 scope 说明）
      const tools = MCP_TOOLS.map((t) => ({
        name: t.name,
        description: hasAgentScope(token, t.scope)
          ? t.description
          : `[当前 Token 未授权 ${t.scope}] ${t.description}`,
        inputSchema: t.inputSchema,
        annotations: t.annotations,
      }));
      return rpcOk(id, { tools });
    }
    case 'tools/call': {
      const toolName = typeof params.name === 'string' ? params.name : '';
      const toolArgs = params.arguments && typeof params.arguments === 'object'
        ? (params.arguments as Record<string, unknown>)
        : {};
      if (!toolName) {
        return rpcError(id, -32602, 'tools/call 缺少 name 参数');
      }
      try {
        const data = await executeMcpToolCall(toolName, toolArgs, token, signal);
        return rpcOk(id, {
          content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          structuredContent: data,
          isError: false,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const code = err instanceof AgentActionError ? err.code : 'tool_execution_error';
        return rpcOk(id, {
          content: [{ type: 'text', text: JSON.stringify({ error: code, message }, null, 2) }],
          isError: true,
        });
      }
    }
    case 'resources/list':
      return rpcOk(id, { resources: MCP_RESOURCES });
    case 'resources/read': {
      const uri = typeof params.uri === 'string' ? params.uri : '';
      try {
        let payload: unknown;
        if (uri === 'shinian://today/overview') {
          payload = agentGetTodayOverview(token, 'mcp_http');
        } else if (uri === 'shinian://today/morning-brief') {
          payload = agentGetDailyBrief(token, 'mcp_http');
        } else if (uri === 'shinian://notes/recent') {
          payload = agentListNotes(token, 'mcp_http', { kind: 'all', limit: 20 });
        } else if (uri === 'shinian://topics') {
          payload = agentListTopics(token, 'mcp_http', { limit: 30 });
        } else {
          return rpcError(id, -32002, `未找到资源：${uri}`);
        }
        return rpcOk(id, {
          contents: [
            {
              uri,
              mimeType: 'application/json',
              text: JSON.stringify(payload, null, 2),
            },
          ],
        });
      } catch (err) {
        return rpcError(id, -32001, err instanceof Error ? err.message : String(err));
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${req.method}`);
  }
}

export async function handleMcpJsonRpc(
  body: unknown,
  token: AuthenticatedAgentToken,
  signal?: AbortSignal,
): Promise<{ statusCode: number; payload: unknown }> {
  if (Array.isArray(body)) {
    if (body.length === 0) {
      return { statusCode: 400, payload: rpcError(null, -32600, 'Empty JSON-RPC batch') };
    }
    const responses: Array<Record<string, unknown>> = [];
    for (const item of body.slice(0, 20)) {
      const out = await handleSingleRpc(item as JsonRpcRequest, token, signal);
      if (out !== null) responses.push(out);
    }
    if (responses.length === 0) return { statusCode: 202, payload: null };
    return { statusCode: 200, payload: responses };
  }
  const out = await handleSingleRpc(body as JsonRpcRequest, token, signal);
  if (out === null) return { statusCode: 202, payload: null };
  return { statusCode: 200, payload: out };
}

/* ============================================================================
 *  供 Personal Agent（Hob / Muse / Grok Bot 等）直接导入的 OpenAPI 3.1 Schema
 * ========================================================================== */

export function buildAgentOpenApiSpec(serverOrigin: string) {
  return {
    openapi: '3.1.0',
    info: {
      title: '拾念 SHINIAN · Personal Agent Brain API',
      version: '0.2.0',
      description:
        '供 Personal Agent（Grok Bot / Hob / Muse / 自定义 Agent）直接作为外部工具调用的 REST 接口。'
        + '请携带 Header: Authorization: Bearer shn_...（在「拾念 → 设置 → 联网与 Agent 接入」中生成）。'
        + '原生支持 MCP 的客户端可直接连接 POST /mcp（Streamable HTTP）。',
    },
    servers: [{ url: serverOrigin }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'shn_token',
        },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/api/agent/v1/search': {
        get: {
          operationId: 'shinian_search',
          summary: '全文检索个人知识库（FTS5）',
          parameters: [
            { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer', default: 10 } },
          ],
          responses: { '200': { description: '命中结果列表' } },
        },
      },
      '/api/agent/v1/notes': {
        get: {
          operationId: 'shinian_list_notes',
          summary: '列出文章与念头',
          parameters: [
            { name: 'kind', in: 'query', schema: { type: 'string', enum: ['thought', 'experience', 'all'] } },
            { name: 'archived', in: 'query', schema: { type: 'boolean' } },
            { name: 'topicId', in: 'query', schema: { type: 'string' } },
            { name: 'q', in: 'query', schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', default: 20 } },
          ],
          responses: { '200': { description: '文章列表' } },
        },
        post: {
          operationId: 'shinian_create_note',
          summary: '创建新文章/念头（需要 write 权限）',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['content'],
                  properties: {
                    title: { type: 'string' },
                    content: { type: 'string' },
                    topicIds: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
            },
          },
          responses: { '201': { description: '创建成功' } },
        },
      },
      '/api/agent/v1/notes/{id}': {
        get: {
          operationId: 'shinian_get_note',
          summary: '读取单篇文章完整内容与 revision',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: '文章详情' } },
        },
        patch: {
          operationId: 'shinian_update_note',
          summary: '更新文章内容（需要 write 权限）',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['content'],
                  properties: {
                    content: { type: 'string' },
                    expectedRevision: { type: 'integer' },
                  },
                },
              },
            },
          },
          responses: { '200': { description: '更新成功' } },
        },
        delete: {
          operationId: 'shinian_delete_note',
          summary: '永久删除文章（需要 delete 权限且 ?confirm=true）',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'confirm', in: 'query', required: true, schema: { type: 'boolean' } },
          ],
          responses: { '200': { description: '删除成功' } },
        },
      },
      '/api/agent/v1/notes/{id}/archive': {
        post: {
          operationId: 'shinian_archive_note',
          summary: '归档或恢复文章（推荐替代物理删除）',
          parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            content: {
              'application/json': {
                schema: { type: 'object', properties: { archived: { type: 'boolean', default: true } } },
              },
            },
          },
          responses: { '200': { description: '状态已更新' } },
        },
      },
      '/api/agent/v1/topics': {
        get: {
          operationId: 'shinian_list_topics',
          summary: '列出成长主题',
          responses: { '200': { description: '主题列表' } },
        },
        post: {
          operationId: 'shinian_create_topic',
          summary: '创建成长主题',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['title'],
                  properties: {
                    title: { type: 'string' },
                    exploringQuestion: { type: 'string' },
                    description: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { '201': { description: '主题已创建' } },
        },
      },
      '/api/agent/v1/diaries': {
        get: {
          operationId: 'shinian_list_diaries',
          summary: '列出成长日记',
          responses: { '200': { description: '日记列表' } },
        },
      },
      '/api/agent/v1/diaries/{dateKey}': {
        put: {
          operationId: 'shinian_upsert_diary',
          summary: '写入或更新指定日期成长日记',
          parameters: [{ name: 'dateKey', in: 'path', required: true, schema: { type: 'string' } }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['bodyMarkdown'],
                  properties: {
                    bodyMarkdown: { type: 'string' },
                    userReflection: { type: 'string' },
                    confirm: { type: 'boolean', default: false },
                  },
                },
              },
            },
          },
          responses: { '200': { description: '日记已写入' } },
        },
      },
      '/api/agent/v1/today': {
        get: {
          operationId: 'shinian_get_today_overview',
          summary: '获取今日日程、按时段/优先级拆分的待办清单与近期日记',
          responses: { '200': { description: '今日实况' } },
        },
      },
      '/api/agent/v1/today/todos': {
        post: {
          operationId: 'shinian_add_today_todo',
          summary: '新增今日按时段与优先级标记的待办',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['title'],
                  properties: {
                    title: { type: 'string' },
                    bucket: { type: 'string', enum: ['morning', 'afternoon', 'evening', 'later'] },
                    priority: { type: 'string', enum: ['P0', 'P1', 'P2'] },
                    estimatedMinutes: { type: 'integer' },
                    why: { type: 'string' },
                    addToSchedule: { type: 'boolean' },
                    startTime: { type: 'string' },
                    endTime: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: { '201': { description: '已落盘' } },
        },
      },
      '/api/agent/v1/web-search': {
        post: {
          operationId: 'shinian_web_search',
          summary: '使用拾念 L3 联网搜索引擎检索最新公开网页',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['query'],
                  properties: {
                    query: { type: 'string' },
                    limit: { type: 'integer', minimum: 1, maximum: 8 },
                  },
                },
              },
            },
          },
          responses: { '200': { description: '网页检索结果' } },
        },
      },
    },
  };
}
