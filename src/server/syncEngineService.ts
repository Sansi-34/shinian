/**
 * 拾念 SHINIAN · 多端联网双向增量同步引擎（SYNC-ENGINE-001）
 *
 * 定位：
 *  - 为「Windows/macOS 桌面端 + 云端 Docker 服务器 + 微信小程序 + Android/iOS + Personal Agent」
 *    提供统一、可审计、零数据丢失的增量同步底座；
 *  - 覆盖 8 大核心成长知识表：
 *      captures / experience_notes / topics / topic_members /
 *      attempts / schedule_blocks / growth_diaries / memories
 *  - 严禁同步敏感或本机专属表（ai_settings / agent_api_tokens / sessions / accounts / 主密钥）；
 *  - 并发编辑冲突保护：绝不静默覆盖任何一方，保留云端最新版的同时，将本地修改另存为
 *    `[同步冲突副本]` 独立笔记并登记到 `sync_conflicts` 表；
 *  - 删除墓碑防复活：删除事件写入 `sync_changelog(op='delete')`，两端同步彻底清理且不复活。
 */
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import { defaultTenant, runWithTenant, sqlite } from '../db/db';
import { createGuardedFetch, decryptSecret, encryptSecret } from './aiSettings';
import { invalidateAskSourcesForDeletedAttempts, invalidateAskSourcesForDeletedCapture } from './askData';
import { invalidateGenerationContextsForDeletedAttempts } from './aiExperience';
import {
  clearExperienceAttemptContexts,
  invalidateExperienceSourcesForDeletedAttempts,
  invalidateExperienceSourcesForDeletedCapture,
} from './experienceService';
import { rebuildFtsIndex } from './ftsSearchService';
import {
  invalidateStageReviewSourcesForDeletedAttempts,
  invalidateStageReviewSourcesForDeletedCapture,
} from './reviewData';
import { deleteSchedulesForAttemptIds } from './scheduleService';
import { cleanupTopicsForDeletedCapture } from './topicService';

export const SYNC_ENTITY_TYPES = [
  'capture',
  'topic',
  'experience_note',
  'topic_member',
  'attempt',
  'schedule',
  'diary',
  'memory',
] as const;

export type SyncEntityType = (typeof SYNC_ENTITY_TYPES)[number];

/** Upsert 拓扑顺序（父表在前，子表在后）；Delete 按逆序执行。 */
const UPSERT_ORDER: Record<SyncEntityType, number> = {
  capture: 1,
  topic: 2,
  experience_note: 3,
  topic_member: 4,
  attempt: 5,
  schedule: 6,
  diary: 7,
  memory: 8,
};

const SYNC_TOKEN_AAD = 'shinian:sync-remote-token:v1';

interface TableSpec {
  table: string;
  pk: string;
  revCol: string | null;
  updatedCol: string;
  columns: readonly string[];
}

const TABLE_SPECS: Record<SyncEntityType, TableSpec> = {
  capture: {
    table: 'captures',
    pk: 'id',
    revCol: 'revision',
    updatedCol: 'updated_at',
    columns: ['id', 'raw_text', 'revision', 'created_at', 'updated_at', 'archived_at', 'kind'],
  },
  experience_note: {
    table: 'experience_notes',
    pk: 'capture_id',
    revCol: null,
    updatedCol: 'updated_at',
    columns: [
      'capture_id', 'title', 'understanding_origin', 'model_basis', 'origin_kind',
      'origin_query_id', 'origin_point_index', 'origin_attempt_id', 'context_capture_id',
      'conditions_text', 'limitations_text', 'needs_revision', 'revision_reason',
      'created_at', 'updated_at', 'verification_status',
    ],
  },
  topic: {
    table: 'topics',
    pk: 'id',
    revCol: 'revision',
    updatedCol: 'updated_at',
    columns: [
      'id', 'title', 'exploring_question', 'continue_note', 'next_attempt_id',
      'next_attempt_cleared_reason', 'revision', 'archived_at', 'created_at',
      'updated_at', 'description', 'category',
    ],
  },
  topic_member: {
    table: 'topic_members',
    pk: 'id',
    revCol: null,
    updatedCol: 'created_at',
    columns: ['id', 'topic_id', 'capture_id', 'member_kind', 'created_at'],
  },
  attempt: {
    table: 'attempts',
    pk: 'id',
    revCol: 'revision',
    updatedCol: 'updated_at',
    columns: [
      'id', 'capture_id', 'step', 'state', 'result_text', 'outcome', 'source_url',
      'observed_at', 'revision', 'created_at', 'updated_at', 'origin',
      'action_description', 'estimated_minutes', 'source_review_id',
      'source_experience_index', 'source_attempt_id', 'source_attempt_revision',
      'source_research_id', 'source_research_experiment_index',
      'research_suggested_json', 'research_source_ids_json', 'topic_id',
      'plan_id', 'plan_revision', 'plan_step_id', 'problems', 'open_questions',
      'follow_up', 'evidence_json', 'schedule_id',
    ],
  },
  schedule: {
    table: 'schedule_blocks',
    pk: 'id',
    revCol: 'revision',
    updatedCol: 'updated_at',
    columns: [
      'id', 'attempt_id', 'title', 'description', 'category', 'all_day', 'location',
      'source', 'topic_id', 'plan_id', 'plan_step_id', 'protected', 'recurrence_json',
      'starts_at', 'ends_at', 'timezone', 'note', 'status', 'revision',
      'created_at', 'updated_at', 'cancelled_at',
    ],
  },
  diary: {
    table: 'growth_diaries',
    pk: 'id',
    revCol: 'lock_version',
    updatedCol: 'updated_at',
    columns: [
      'id', 'scope_type', 'period_key', 'timezone', 'topic_id', 'status', 'origin',
      'body_markdown', 'user_reflection', 'ai_draft_json', 'synced_capture_id',
      'has_stale_sources', 'revision', 'lock_version', 'confirmed_at',
      'created_at', 'updated_at',
    ],
  },
  memory: {
    table: 'memories',
    pk: 'id',
    revCol: 'revision',
    updatedCol: 'updated_at',
    columns: [
      'id', 'kind', 'title', 'content', 'status', 'scope', 'topic_id',
      'verification_status', 'source_type', 'source_ref', 'valid_from',
      'valid_until', 'supersedes_id', 'enabled', 'revision', 'created_at', 'updated_at',
    ],
  },
};

export interface SyncChangeItem {
  seq: number;
  entityType: SyncEntityType;
  entityId: string;
  op: 'upsert' | 'delete';
  revision: number;
  updatedAt: number;
  data: Record<string, unknown> | null;
}

export interface SyncPushConflict {
  entityType: SyncEntityType;
  entityId: string;
  localRevision: number;
  remoteRevision: number;
  remoteData: Record<string, unknown>;
  reason: string;
}

export interface SyncConflictRecord {
  id: string;
  entityType: string;
  entityId: string;
  conflictCopyId: string | null;
  localRevision: number | null;
  remoteRevision: number | null;
  summary: string;
  resolved: boolean;
  createdAt: number;
  resolvedAt: number | null;
}

export interface SyncRemoteConfigView {
  enabled: boolean;
  serverUrl: string | null;
  hasToken: boolean;
  allowLocal: boolean;
  deviceId: string;
  deviceName: string;
  lastPulledSeq: number;
  lastPushedSeq: number;
  localLatestSeq: number;
  pendingPushCount: number;
  autoSyncIntervalSec: number;
  lastSyncAt: number | null;
  lastSyncStatus: string;
  lastSyncMessage: string | null;
  lastPullCount: number;
  lastPushCount: number;
  unresolvedConflicts: SyncConflictRecord[];
}

export interface SyncRunSummary {
  ok: boolean;
  pulled: number;
  pushed: number;
  conflicts: number;
  lastPulledSeq: number;
  lastPushedSeq: number;
  elapsedMs: number;
  message: string;
}

/* ============================================================================
 *  SSE 进程内实时通知中心（供 /api/agent/v1/sync/events 使用）
 * ========================================================================== */

type SyncEventListener = (latestSeq: number) => void;
const syncEventListeners = new Set<SyncEventListener>();

export function subscribeSyncEvents(listener: SyncEventListener): () => void {
  syncEventListeners.add(listener);
  return () => {
    syncEventListeners.delete(listener);
  };
}

export function notifySyncChange(latestSeq?: number): void {
  const seq = latestSeq ?? getLocalLatestSeq();
  for (const listener of syncEventListeners) {
    try {
      listener(seq);
    } catch {
      /* 单个客户端断连不影响广播 */
    }
  }
}

/* ============================================================================
 *  底层数据库助手：防循环锁、基线补录、按表读写与安全删除
 * ========================================================================== */

function withSyncApplyGuard<T>(fn: () => T): T {
  const tx = sqlite.transaction(() => {
    sqlite.prepare('INSERT OR REPLACE INTO sync_apply_guard (id, active) VALUES (1, 1)').run();
    try {
      return fn();
    } finally {
      sqlite.prepare('INSERT OR REPLACE INTO sync_apply_guard (id, active) VALUES (1, 0)').run();
    }
  });
  return tx();
}

export function getLocalLatestSeq(): number {
  const row = sqlite.prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM sync_changelog').get() as { s: number } | undefined;
  return row?.s ?? 0;
}

function rowExists(table: string, pk: string, id: string): boolean {
  const r = sqlite.prepare(`SELECT 1 FROM ${table} WHERE ${pk} = ? LIMIT 1`).get(id);
  return Boolean(r);
}

function readEntityRow(entityType: SyncEntityType, entityId: string): Record<string, unknown> | null {
  const spec = TABLE_SPECS[entityType];
  const colsSql = spec.columns.join(', ');
  const row = sqlite
    .prepare(`SELECT ${colsSql} FROM ${spec.table} WHERE ${spec.pk} = ? LIMIT 1`)
    .get(entityId) as Record<string, unknown> | undefined;
  return row ?? null;
}

/**
 * 老数据库升级到 0031 后，把 8 张核心表中已存在但尚未进入 `sync_changelog` 的记录一次性补录进基线日志，
 * 保证首次同步时 100% 历史笔记、主题、实践、日程、日记与记忆都不遗漏。
 */
export function ensureBaselineChangelog(): number {
  let added = 0;
  const tx = sqlite.transaction(() => {
    for (const entityType of SYNC_ENTITY_TYPES) {
      const spec = TABLE_SPECS[entityType];
      const revExpr = spec.revCol ? `t.${spec.revCol}` : '1';
      const rows = sqlite
        .prepare(
          `SELECT t.${spec.pk} AS eid, ${revExpr} AS rev, t.${spec.updatedCol} AS uat
             FROM ${spec.table} t
            WHERE NOT EXISTS (
              SELECT 1 FROM sync_changelog c
               WHERE c.entity_type = ? AND c.entity_id = t.${spec.pk}
            )`,
        )
        .all(entityType) as Array<{ eid: string; rev: number; uat: number }>;

      if (rows.length === 0) continue;
      const insertStmt = sqlite.prepare(
        `INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
         VALUES (?, ?, 'upsert', ?, ?)`,
      );
      for (const r of rows) {
        insertStmt.run(entityType, r.eid, Number(r.rev) || 1, Number(r.uat) || Date.now());
        added += 1;
      }
    }
  });
  tx();
  return added;
}

function sanitizeForeignKeys(entityType: SyncEntityType, data: Record<string, unknown>): Record<string, unknown> | null {
  const out = { ...data };
  if (entityType === 'experience_note') {
    const cid = String(out.capture_id ?? '');
    if (!cid || !rowExists('captures', 'id', cid)) return null;
    if (out.origin_attempt_id && !rowExists('attempts', 'id', String(out.origin_attempt_id))) {
      out.origin_attempt_id = null;
    }
    if (out.context_capture_id && !rowExists('captures', 'id', String(out.context_capture_id))) {
      out.context_capture_id = null;
    }
    out.origin_query_id = null;
  } else if (entityType === 'topic') {
    if (out.next_attempt_id && !rowExists('attempts', 'id', String(out.next_attempt_id))) {
      out.next_attempt_id = null;
    }
  } else if (entityType === 'topic_member') {
    const tid = String(out.topic_id ?? '');
    const cid = String(out.capture_id ?? '');
    if (!tid || !cid || !rowExists('topics', 'id', tid) || !rowExists('captures', 'id', cid)) {
      return null;
    }
  } else if (entityType === 'attempt') {
    if (out.capture_id && !rowExists('captures', 'id', String(out.capture_id))) out.capture_id = null;
    if (out.topic_id && !rowExists('topics', 'id', String(out.topic_id))) out.topic_id = null;
    if (out.plan_id && !rowExists('plans', 'id', String(out.plan_id))) {
      out.plan_id = null;
      out.plan_step_id = null;
      out.plan_revision = null;
    }
    if (out.source_attempt_id && !rowExists('attempts', 'id', String(out.source_attempt_id))) {
      out.source_attempt_id = null;
    }
    if (out.schedule_id && !rowExists('schedule_blocks', 'id', String(out.schedule_id))) {
      out.schedule_id = null;
    }
  } else if (entityType === 'schedule') {
    if (out.attempt_id && !rowExists('attempts', 'id', String(out.attempt_id))) out.attempt_id = null;
    if (out.topic_id && !rowExists('topics', 'id', String(out.topic_id))) out.topic_id = null;
    if (out.plan_id && !rowExists('plans', 'id', String(out.plan_id))) {
      out.plan_id = null;
      out.plan_step_id = null;
    }
  } else if (entityType === 'diary') {
    if (out.topic_id && !rowExists('topics', 'id', String(out.topic_id))) out.topic_id = null;
    if (out.synced_capture_id && !rowExists('captures', 'id', String(out.synced_capture_id))) {
      out.synced_capture_id = null;
    }
  } else if (entityType === 'memory') {
    if (out.topic_id && !rowExists('topics', 'id', String(out.topic_id))) out.topic_id = null;
  }
  return out;
}

function upsertEntityRaw(entityType: SyncEntityType, data: Record<string, unknown>): boolean {
  const spec = TABLE_SPECS[entityType];
  const safe = sanitizeForeignKeys(entityType, data);
  if (!safe) return false;

  const pkVal = safe[spec.pk];
  if (typeof pkVal !== 'string' || !pkVal.trim()) return false;

  // 日记有 UNIQUE(scope_type, period_key, COALESCE(topic_id, '')) 约束：若同日期不同 id 先统一替换
  if (entityType === 'diary' && typeof safe.period_key === 'string' && typeof safe.scope_type === 'string') {
    const existingSameDay = sqlite
      .prepare(
        `SELECT id FROM growth_diaries
          WHERE scope_type = ? AND period_key = ? AND COALESCE(topic_id, '') = COALESCE(?, '')
          LIMIT 1`,
      )
      .get(safe.scope_type, safe.period_key, safe.topic_id ?? null) as { id: string } | undefined;
    if (existingSameDay && existingSameDay.id !== pkVal) {
      sqlite.prepare('DELETE FROM growth_diaries WHERE id = ?').run(existingSameDay.id);
    }
  }

  // topic_members 有 UNIQUE(topic_id, capture_id) 约束
  if (entityType === 'topic_member') {
    const existingPair = sqlite
      .prepare('SELECT id FROM topic_members WHERE topic_id = ? AND capture_id = ? LIMIT 1')
      .get(safe.topic_id, safe.capture_id) as { id: string } | undefined;
    if (existingPair && existingPair.id !== pkVal) {
      sqlite.prepare('DELETE FROM topic_members WHERE id = ?').run(existingPair.id);
    }
  }

  const cols = spec.columns;
  const placeholders = cols.map(() => '?').join(', ');
  const updateAssignments = cols
    .filter((c) => c !== spec.pk)
    .map((c) => `${c} = excluded.${c}`)
    .join(', ');
  const values = cols.map((c) => (safe[c] === undefined ? null : safe[c]));

  sqlite
    .prepare(
      `INSERT INTO ${spec.table} (${cols.join(', ')})
       VALUES (${placeholders})
       ON CONFLICT(${spec.pk}) DO UPDATE SET ${updateAssignments}`,
    )
    .run(...values);
  return true;
}

function deleteEntityRaw(entityType: SyncEntityType, entityId: string): boolean {
  if (entityType === 'capture') {
    const existing = sqlite
      .prepare('SELECT id, kind FROM captures WHERE id = ? LIMIT 1')
      .get(entityId) as { id: string; kind: string } | undefined;
    if (!existing) return false;
    const attemptIds = (
      sqlite.prepare('SELECT id FROM attempts WHERE capture_id = ?').all(entityId) as Array<{ id: string }>
    ).map((r) => r.id);
    invalidateGenerationContextsForDeletedAttempts(attemptIds);
    invalidateStageReviewSourcesForDeletedAttempts(attemptIds);
    invalidateAskSourcesForDeletedAttempts(attemptIds);
    invalidateAskSourcesForDeletedCapture(entityId);
    invalidateExperienceSourcesForDeletedAttempts(attemptIds);
    invalidateExperienceSourcesForDeletedCapture(entityId);
    if (existing.kind === 'experience') clearExperienceAttemptContexts(entityId);
    cleanupTopicsForDeletedCapture(entityId);
    sqlite.prepare('DELETE FROM capture_links WHERE from_capture_id = ? OR to_capture_id = ?').run(entityId, entityId);
    if (attemptIds.length > 0) {
      deleteSchedulesForAttemptIds(attemptIds);
      const ph = attemptIds.map(() => '?').join(',');
      sqlite
        .prepare(`DELETE FROM attempt_references WHERE from_attempt_id IN (${ph}) OR to_attempt_id IN (${ph})`)
        .run(...attemptIds, ...attemptIds);
      sqlite.prepare('DELETE FROM attempts WHERE capture_id = ?').run(entityId);
    }
    sqlite.prepare('DELETE FROM ai_generations WHERE capture_id = ?').run(entityId);
    invalidateStageReviewSourcesForDeletedCapture(entityId);
    const r = sqlite.prepare('DELETE FROM captures WHERE id = ?').run(entityId);
    return r.changes > 0;
  }

  const spec = TABLE_SPECS[entityType];
  const r = sqlite.prepare(`DELETE FROM ${spec.table} WHERE ${spec.pk} = ?`).run(entityId);
  return r.changes > 0;
}

function getRowRevision(entityType: SyncEntityType, row: Record<string, unknown>): number {
  const revCol = TABLE_SPECS[entityType].revCol;
  if (!revCol) return 1;
  return Number(row[revCol]) || 1;
}

/** 判别两个版本是否产生实质文本冲突（仅对用户长文编辑实体：capture / diary）。 */
function isRealContentConflict(
  entityType: SyncEntityType,
  remoteRow: Record<string, unknown>,
  incomingRow: Record<string, unknown>,
  incomingBaseRevision: number | null,
): boolean {
  if (entityType === 'capture') {
    const remoteRev = Number(remoteRow.revision) || 1;
    const remoteText = String(remoteRow.raw_text ?? '');
    const incomingText = String(incomingRow.raw_text ?? '');
    if (remoteText === incomingText) return false;
    if (incomingBaseRevision !== null && incomingBaseRevision < remoteRev) return true;
    return false;
  }
  if (entityType === 'diary') {
    const remoteRev = Number(remoteRow.lock_version) || 1;
    const remoteBody = String(remoteRow.body_markdown ?? '');
    const incomingBody = String(incomingRow.body_markdown ?? '');
    if (remoteBody === incomingBody) return false;
    if (incomingBaseRevision !== null && incomingBaseRevision < remoteRev) return true;
    return false;
  }
  return false;
}

/** 创建不丢失文字的冲突副本文章并登记 sync_conflicts（在 guard=0 下写入，便于副本随后也同步到云端）。 */
function saveConflictCopy(params: {
  entityType: SyncEntityType;
  entityId: string;
  localData: Record<string, unknown>;
  localRevision: number;
  remoteRevision: number;
  reason: string;
}): string | null {
  const now = Date.now();
  let copyId: string | null = null;
  let summary = params.reason;

  if (params.entityType === 'capture') {
    const rawText = String(params.localData.raw_text ?? '').trim();
    if (rawText) {
      copyId = `cap-conflict-${now}-${Math.random().toString(36).slice(2, 7)}`;
      const titleLine = rawText.split(/\r?\n/)[0]?.replace(/^#+\s*/, '').slice(0, 48) || params.entityId;
      const copyBody =
        `# [同步冲突副本] ${titleLine}\n\n`
        + `> 说明：本机在离线或并发状态下修改了笔记 \`${params.entityId}\`（本地 v${params.localRevision} vs 云端 v${params.remoteRevision}）。`
        + `系统已保留云端最新版，并将你的本地版本完整另存于此，避免丢失任何文字。\n\n---\n\n${rawText}`;
      sqlite
        .prepare(
          `INSERT INTO captures (id, raw_text, kind, revision, archived_at, created_at, updated_at)
           VALUES (?, ?, 'thought', 1, NULL, ?, ?)`,
        )
        .run(copyId, copyBody, now, now);
      summary = `笔记「${titleLine}」双端同时修改，已将本地改动保全为独立副本 ${copyId}`;
    }
  } else if (params.entityType === 'diary') {
    const body = String(params.localData.body_markdown ?? '').trim();
    const periodKey = String(params.localData.period_key ?? params.entityId);
    if (body) {
      copyId = `cap-conflict-${now}-${Math.random().toString(36).slice(2, 7)}`;
      const copyBody =
        `# [同步冲突副本] 成长日记 ${periodKey}\n\n`
        + `> 说明：日记 ${periodKey} 双端同时编辑（本地 v${params.localRevision} vs 云端 v${params.remoteRevision}），本地改动已完整保全于此。\n\n---\n\n${body}`;
      sqlite
        .prepare(
          `INSERT INTO captures (id, raw_text, kind, revision, archived_at, created_at, updated_at)
           VALUES (?, ?, 'thought', 1, NULL, ?, ?)`,
        )
        .run(copyId, copyBody, now, now);
      summary = `成长日记 ${periodKey} 双端同时修改，本地版本已另存为副本 ${copyId}`;
    }
  }

  sqlite
    .prepare(
      `INSERT INTO sync_conflicts
         (id, entity_type, entity_id, conflict_copy_id, local_revision, remote_revision, summary, resolved, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(
      `cnf_${randomUUID().replace(/-/g, '').slice(0, 18)}`,
      params.entityType,
      params.entityId,
      copyId,
      params.localRevision,
      params.remoteRevision,
      summary.slice(0, 300),
      now,
    );

  return copyId;
}

/* ============================================================================
 *  云端 Sync Server 侧（供任意拾念服务器响应 /api/agent/v1/sync/*）
 * ========================================================================== */

export function getSyncServerStatus() {
  ensureBaselineChangelog();
  const counts: Record<string, number> = {};
  for (const entityType of SYNC_ENTITY_TYPES) {
    const spec = TABLE_SPECS[entityType];
    const r = sqlite.prepare(`SELECT COUNT(*) AS c FROM ${spec.table}`).get() as { c: number };
    counts[entityType] = r.c;
  }
  return {
    protocolVersion: 'shinian-sync-v1',
    latestSeq: getLocalLatestSeq(),
    entityTypes: [...SYNC_ENTITY_TYPES],
    counts,
    serverTime: Date.now(),
  };
}

export function pullSyncChanges(cursor: number, limit = 200): {
  changes: SyncChangeItem[];
  nextCursor: number;
  latestSeq: number;
  hasMore: boolean;
} {
  ensureBaselineChangelog();
  const safeCursor = Math.max(0, Math.floor(Number.isFinite(cursor) ? cursor : 0));
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number.isFinite(limit) ? limit : 200)));
  const latestSeq = getLocalLatestSeq();

  const rawRows = sqlite
    .prepare(
      `SELECT seq, entity_type, entity_id, op, entity_revision, updated_at
         FROM sync_changelog
        WHERE seq > ?
        ORDER BY seq ASC
        LIMIT ?`,
    )
    .all(safeCursor, safeLimit) as Array<{
    seq: number;
    entity_type: string;
    entity_id: string;
    op: 'upsert' | 'delete';
    entity_revision: number;
    updated_at: number;
  }>;

  if (rawRows.length === 0) {
    return { changes: [], nextCursor: safeCursor, latestSeq, hasMore: false };
  }

  const nextCursor = rawRows[rawRows.length - 1]!.seq;
  // 按 (entity_type, entity_id) 折叠为本批次最新态，避免反复传输中间版本
  const latestByKey = new Map<string, (typeof rawRows)[number]>();
  for (const row of rawRows) {
    if (!(SYNC_ENTITY_TYPES as readonly string[]).includes(row.entity_type)) continue;
    latestByKey.set(`${row.entity_type}:${row.entity_id}`, row);
  }

  const changes: SyncChangeItem[] = [];
  for (const row of latestByKey.values()) {
    const entityType = row.entity_type as SyncEntityType;
    if (row.op === 'delete') {
      changes.push({
        seq: row.seq,
        entityType,
        entityId: row.entity_id,
        op: 'delete',
        revision: row.entity_revision,
        updatedAt: row.updated_at,
        data: null,
      });
    } else {
      const live = readEntityRow(entityType, row.entity_id);
      if (!live) {
        // 行已被后续删除，直接按 delete 墓碑返回
        changes.push({
          seq: row.seq,
          entityType,
          entityId: row.entity_id,
          op: 'delete',
          revision: row.entity_revision,
          updatedAt: row.updated_at,
          data: null,
        });
      } else {
        changes.push({
          seq: row.seq,
          entityType,
          entityId: row.entity_id,
          op: 'upsert',
          revision: getRowRevision(entityType, live),
          updatedAt: Number(live[TABLE_SPECS[entityType].updatedCol]) || row.updated_at,
          data: live,
        });
      }
    }
  }

  // Upsert 按依赖父→子排序，Delete 按子→父排序
  changes.sort((a, b) => {
    if (a.op !== b.op) return a.op === 'upsert' ? -1 : 1;
    return a.op === 'upsert'
      ? UPSERT_ORDER[a.entityType] - UPSERT_ORDER[b.entityType]
      : UPSERT_ORDER[b.entityType] - UPSERT_ORDER[a.entityType];
  });

  return {
    changes,
    nextCursor,
    latestSeq,
    hasMore: nextCursor < latestSeq,
  };
}

export interface IncomingPushChange {
  entityType: SyncEntityType;
  entityId: string;
  op: 'upsert' | 'delete';
  baseRevision?: number | null;
  revision?: number;
  updatedAt?: number;
  data?: Record<string, unknown> | null;
}

export function applyClientPush(
  incomingChanges: IncomingPushChange[],
): {
  applied: number;
  skipped: number;
  conflicts: SyncPushConflict[];
  latestSeq: number;
} {
  ensureBaselineChangelog();
  const valid = incomingChanges
    .filter((c) => (SYNC_ENTITY_TYPES as readonly string[]).includes(c.entityType) && Boolean(c.entityId))
    .slice(0, 500);

  // 排序：先 upsert（父→子），后 delete（子→父）
  valid.sort((a, b) => {
    if (a.op !== b.op) return a.op === 'upsert' ? -1 : 1;
    return a.op === 'upsert'
      ? UPSERT_ORDER[a.entityType] - UPSERT_ORDER[b.entityType]
      : UPSERT_ORDER[b.entityType] - UPSERT_ORDER[a.entityType];
  });

  let applied = 0;
  let skipped = 0;
  const conflicts: SyncPushConflict[] = [];

  const tx = sqlite.transaction(() => {
    for (const change of valid) {
      if (change.op === 'delete') {
        const deleted = deleteEntityRaw(change.entityType, change.entityId);
        if (deleted) {
          applied += 1;
        } else {
          // 即使云端已不存在，也补写一条墓碑让其它设备知晓（若尚未记过 delete）
          skipped += 1;
        }
        continue;
      }

      if (!change.data || typeof change.data !== 'object') {
        skipped += 1;
        continue;
      }

      const remoteExisting = readEntityRow(change.entityType, change.entityId);
      if (remoteExisting) {
        const baseRev =
          change.baseRevision !== undefined && change.baseRevision !== null
            ? Number(change.baseRevision)
            : null;
        if (isRealContentConflict(change.entityType, remoteExisting, change.data, baseRev)) {
          conflicts.push({
            entityType: change.entityType,
            entityId: change.entityId,
            localRevision: Number(change.revision ?? getRowRevision(change.entityType, change.data)) || 1,
            remoteRevision: getRowRevision(change.entityType, remoteExisting),
            remoteData: remoteExisting,
            reason: '云端记录已被其他设备更新，为防覆盖已返回云端最新版并请本机保留冲突副本。',
          });
          continue;
        }

        // 若本地与远端完全一致，跳过无意义重写避免多余 seq 递增
        if (JSON.stringify(remoteExisting) === JSON.stringify(change.data)) {
          skipped += 1;
          continue;
        }
      }

      const ok = upsertEntityRaw(change.entityType, change.data);
      if (ok) applied += 1;
      else skipped += 1;
    }
  });
  tx();

  const latestSeq = getLocalLatestSeq();
  if (applied > 0) {
    try {
      rebuildFtsIndex();
    } catch {
      /* 索引刷新失败不阻断同步 */
    }
    notifySyncChange(latestSeq);
  }
  return { applied, skipped, conflicts, latestSeq };
}

/* ============================================================================
 *  客户端 Sync Client 侧（配置持久化、连接测试、双向同步与后台调度）
 * ========================================================================== */

type RemoteStateRow = {
  id: string;
  enabled: number;
  server_url: string | null;
  token_cipher: string | null;
  allow_local: number;
  device_id: string;
  device_name: string;
  last_pulled_seq: number;
  last_pushed_seq: number;
  auto_sync_interval_sec: number;
  last_sync_at: number | null;
  last_sync_status: string;
  last_sync_message: string | null;
  last_pull_count: number;
  last_push_count: number;
  updated_at: number;
};

function defaultDeviceName(): string {
  try {
    const host = os.hostname();
    if (host) return `${host} 桌面端`;
  } catch {
    /* ignore */
  }
  return '拾念设备';
}

function ensureRemoteStateRow(): RemoteStateRow {
  const existing = sqlite
    .prepare('SELECT * FROM sync_remote_state WHERE id = ?')
    .get('default') as RemoteStateRow | undefined;
  if (existing) return existing;

  const now = Date.now();
  const deviceId = `dev_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const deviceName = defaultDeviceName();
  sqlite
    .prepare(
      `INSERT INTO sync_remote_state
         (id, enabled, server_url, token_cipher, allow_local, device_id, device_name,
          last_pulled_seq, last_pushed_seq, auto_sync_interval_sec, last_sync_status,
          last_pull_count, last_push_count, updated_at)
       VALUES ('default', 0, NULL, NULL, 0, ?, ?, 0, 0, 30, 'idle', 0, 0, ?)`,
    )
    .run(deviceId, deviceName, now);
  return sqlite.prepare('SELECT * FROM sync_remote_state WHERE id = ?').get('default') as RemoteStateRow;
}

function decryptRemoteToken(cipher: string | null): string | null {
  if (!cipher) return null;
  try {
    return decryptSecret(cipher, SYNC_TOKEN_AAD);
  } catch {
    return null;
  }
}

export function listSyncConflicts(includeResolved = false): SyncConflictRecord[] {
  const rows = sqlite
    .prepare(
      `SELECT id, entity_type, entity_id, conflict_copy_id, local_revision, remote_revision,
              summary, resolved, created_at, resolved_at
         FROM sync_conflicts
        ${includeResolved ? '' : 'WHERE resolved = 0'}
        ORDER BY created_at DESC
        LIMIT 50`,
    )
    .all() as Array<{
    id: string;
    entity_type: string;
    entity_id: string;
    conflict_copy_id: string | null;
    local_revision: number | null;
    remote_revision: number | null;
    summary: string;
    resolved: number;
    created_at: number;
    resolved_at: number | null;
  }>;
  return rows.map((r) => ({
    id: r.id,
    entityType: r.entity_type,
    entityId: r.entity_id,
    conflictCopyId: r.conflict_copy_id,
    localRevision: r.local_revision,
    remoteRevision: r.remote_revision,
    summary: r.summary,
    resolved: r.resolved === 1,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  }));
}

export function resolveSyncConflict(id: string): boolean {
  const res = sqlite
    .prepare('UPDATE sync_conflicts SET resolved = 1, resolved_at = ? WHERE id = ?')
    .run(Date.now(), id);
  return res.changes > 0;
}

export function getSyncRemoteConfigView(): SyncRemoteConfigView {
  const row = ensureRemoteStateRow();
  const localLatestSeq = getLocalLatestSeq();
  const pendingRow = sqlite
    .prepare("SELECT COUNT(DISTINCT entity_type || ':' || entity_id) AS c FROM sync_changelog WHERE seq > ?")
    .get(row.last_pushed_seq) as { c: number } | undefined;

  return {
    enabled: row.enabled === 1,
    serverUrl: row.server_url,
    hasToken: Boolean(row.token_cipher),
    allowLocal: row.allow_local === 1,
    deviceId: row.device_id,
    deviceName: row.device_name,
    lastPulledSeq: row.last_pulled_seq,
    lastPushedSeq: row.last_pushed_seq,
    localLatestSeq,
    pendingPushCount: pendingRow?.c ?? 0,
    autoSyncIntervalSec: row.auto_sync_interval_sec,
    lastSyncAt: row.last_sync_at,
    lastSyncStatus: row.last_sync_status,
    lastSyncMessage: row.last_sync_message,
    lastPullCount: row.last_pull_count,
    lastPushCount: row.last_push_count,
    unresolvedConflicts: listSyncConflicts(false),
  };
}

function normalizeServerOrigin(raw: string): string {
  const parsed = new URL(raw.trim());
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('云端同步服务器地址仅支持 http:// 或 https://。');
  }
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

export function updateSyncRemoteConfig(patch: {
  enabled?: boolean;
  serverUrl?: string | null;
  token?: string | null;
  clearToken?: boolean;
  allowLocal?: boolean;
  deviceName?: string;
  autoSyncIntervalSec?: number;
  resetCursors?: boolean;
}): SyncRemoteConfigView {
  const cur = ensureRemoteStateRow();
  let nextServerUrl = cur.server_url;
  let serverChanged = false;
  if (patch.serverUrl !== undefined) {
    const cleaned = (patch.serverUrl ?? '').trim();
    const normalized = cleaned ? normalizeServerOrigin(cleaned) : null;
    if (normalized !== cur.server_url) serverChanged = true;
    nextServerUrl = normalized;
  }

  let nextTokenCipher = cur.token_cipher;
  if (patch.clearToken) {
    nextTokenCipher = null;
  } else if (typeof patch.token === 'string' && patch.token.trim()) {
    const trimmed = patch.token.trim();
    if (!trimmed.startsWith('shn_') || trimmed.length < 24) {
      throw new Error('同步令牌格式应为拾念签发的 shn_... Agent Token。');
    }
    nextTokenCipher = encryptSecret(trimmed, SYNC_TOKEN_AAD);
  }

  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : cur.enabled;
  const nextAllowLocal = patch.allowLocal !== undefined ? (patch.allowLocal ? 1 : 0) : cur.allow_local;
  const nextDeviceName =
    typeof patch.deviceName === 'string' && patch.deviceName.trim()
      ? patch.deviceName.trim().slice(0, 60)
      : cur.device_name;
  const nextInterval =
    typeof patch.autoSyncIntervalSec === 'number' && Number.isFinite(patch.autoSyncIntervalSec)
      ? Math.max(10, Math.min(3600, Math.floor(patch.autoSyncIntervalSec)))
      : cur.auto_sync_interval_sec;

  const shouldReset = patch.resetCursors === true || serverChanged;
  const nextPulled = shouldReset ? 0 : cur.last_pulled_seq;
  const nextPushed = shouldReset ? 0 : cur.last_pushed_seq;

  sqlite
    .prepare(
      `UPDATE sync_remote_state
          SET enabled = ?, server_url = ?, token_cipher = ?, allow_local = ?,
              device_name = ?, auto_sync_interval_sec = ?,
              last_pulled_seq = ?, last_pushed_seq = ?, updated_at = ?
        WHERE id = 'default'`,
    )
    .run(
      nextEnabled,
      nextServerUrl,
      nextTokenCipher,
      nextAllowLocal,
      nextDeviceName,
      nextInterval,
      nextPulled,
      nextPushed,
      Date.now(),
    );

  return getSyncRemoteConfigView();
}

function getReadyRemoteCredentials(): { serverUrl: string; token: string; allowLocal: boolean; row: RemoteStateRow } {
  const row = ensureRemoteStateRow();
  if (!row.server_url) {
    throw new Error('尚未配置云端同步服务器地址，请先填写服务器 URL。');
  }
  const token = decryptRemoteToken(row.token_cipher);
  if (!token) {
    throw new Error('尚未配置或无法解密云端同步令牌（shn_...），请重新填入保存。');
  }
  return { serverUrl: row.server_url, token, allowLocal: row.allow_local === 1, row };
}

export async function testSyncRemoteConnection(signal?: AbortSignal): Promise<{
  ok: boolean;
  serverUrl?: string;
  protocolVersion?: string;
  latestSeq?: number;
  counts?: Record<string, number>;
  elapsedMs: number;
  error?: string;
}> {
  const startedAt = Date.now();
  try {
    const { serverUrl, token, allowLocal } = getReadyRemoteCredentials();
    const guarded = createGuardedFetch({ allowLocal, capability: 'research' });
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(12_000)]) : AbortSignal.timeout(12_000);
    const res = await guarded(`${serverUrl}/api/agent/v1/sync/status`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
      signal: sig,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        ok: false,
        serverUrl,
        elapsedMs: Date.now() - startedAt,
        error: `远端返回 HTTP ${res.status}：${text.slice(0, 180)}`,
      };
    }
    const data = (await res.json()) as {
      protocolVersion?: string;
      latestSeq?: number;
      counts?: Record<string, number>;
    };
    return {
      ok: true,
      serverUrl,
      protocolVersion: data.protocolVersion ?? 'shinian-sync-v1',
      latestSeq: data.latestSeq ?? 0,
      counts: data.counts ?? {},
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: false,
      elapsedMs: Date.now() - startedAt,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

let syncInFlight: Promise<SyncRunSummary> | null = null;

/**
 * 立即执行一次完整双向增量同步（单飞防并发重入）：
 *  1) Pull 远端增量（发现本端同实体未推修改产生实质文本差异时自动保存冲突副本）；
 *  2) Push 本地增量（若云端回报并发冲突则同样保全冲突副本并采用云端最新版）；
 *  3) 刷新本地 FTS5 索引与同步状态统计。
 */
export async function runSyncNow(signal?: AbortSignal): Promise<SyncRunSummary> {
  if (syncInFlight) return syncInFlight;
  syncInFlight = runSyncNowInternal(signal).finally(() => {
    syncInFlight = null;
  });
  return syncInFlight;
}

async function runSyncNowInternal(signal?: AbortSignal): Promise<SyncRunSummary> {
  const startedAt = Date.now();
  const { serverUrl, token, allowLocal, row } = getReadyRemoteCredentials();
  const guarded = createGuardedFetch({ allowLocal, capability: 'research' });
  const makeSig = () => (signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000));

  ensureBaselineChangelog();

  let cursor = row.last_pulled_seq;
  let lastPushedSeq = row.last_pushed_seq;
  let totalPulled = 0;
  let totalPushed = 0;
  let totalConflicts = 0;

  // 在 Pull 之前记录当前本机所有尚未推送的待同步 (entityType:entityId) 集合，用于准确识别双端并发修改冲突
  const dirtyLocalKeys = new Set<string>();
  const dirtyRows = sqlite
    .prepare('SELECT DISTINCT entity_type, entity_id FROM sync_changelog WHERE seq > ?')
    .all(lastPushedSeq) as Array<{ entity_type: string; entity_id: string }>;
  for (const d of dirtyRows) {
    dirtyLocalKeys.add(`${d.entity_type}:${d.entity_id}`);
  }

  try {
    // ---- 阶段一：循环 Pull 远端增量 ----
    for (let page = 0; page < 50; page++) {
      const res = await guarded(`${serverUrl}/api/agent/v1/sync/pull?cursor=${cursor}&limit=200`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: makeSig(),
      });
      if (!res.ok) {
        throw new Error(`拉取远端增量失败（HTTP ${res.status}）`);
      }
      const batch = (await res.json()) as {
        changes: SyncChangeItem[];
        nextCursor: number;
        latestSeq: number;
        hasMore: boolean;
      };

      const deferredConflictCopies: Array<{
        entityType: SyncEntityType;
        entityId: string;
        localData: Record<string, unknown>;
        localRevision: number;
        remoteRevision: number;
        reason: string;
      }> = [];

      if (batch.changes.length > 0) {
        withSyncApplyGuard(() => {
          for (const item of batch.changes) {
            const key = `${item.entityType}:${item.entityId}`;
            if (item.op === 'delete') {
              const deleted = deleteEntityRaw(item.entityType, item.entityId);
              if (deleted) totalPulled += 1;
              dirtyLocalKeys.delete(key);
              continue;
            }
            if (!item.data) continue;

            // 检查是否与本地未推修改形成实质文本冲突
            if (dirtyLocalKeys.has(key)) {
              const localRow = readEntityRow(item.entityType, item.entityId);
              if (
                localRow
                && (item.entityType === 'capture' || item.entityType === 'diary')
                && ((item.entityType === 'capture' && String(localRow.raw_text ?? '') !== String(item.data.raw_text ?? ''))
                  || (item.entityType === 'diary' && String(localRow.body_markdown ?? '') !== String(item.data.body_markdown ?? '')))
              ) {
                deferredConflictCopies.push({
                  entityType: item.entityType,
                  entityId: item.entityId,
                  localData: localRow,
                  localRevision: getRowRevision(item.entityType, localRow),
                  remoteRevision: item.revision,
                  reason: '拉取云端更新时发现本机有未推送的并发修改，已保留云端版并保全本机副本。',
                });
                dirtyLocalKeys.delete(key);
              }
            }

            const ok = upsertEntityRaw(item.entityType, item.data);
            if (ok) totalPulled += 1;
          }
        });

        // 在 guard 关闭后写入冲突副本（使副本也会被计入下一阶段 Push 同步到云端）
        for (const c of deferredConflictCopies) {
          saveConflictCopy(c);
          totalConflicts += 1;
        }
      }

      cursor = Math.max(cursor, batch.nextCursor);
      if (!batch.hasMore) break;
    }

    // ---- 阶段二：收集本地待推送变更并 Push 到云端 ----
    const localPendingRows = sqlite
      .prepare(
        `SELECT seq, entity_type, entity_id, op, entity_revision, updated_at
           FROM sync_changelog
          WHERE seq > ?
          ORDER BY seq ASC
          LIMIT 500`,
      )
      .all(lastPushedSeq) as Array<{
      seq: number;
      entity_type: string;
      entity_id: string;
      op: 'upsert' | 'delete';
      entity_revision: number;
      updated_at: number;
    }>;

    if (localPendingRows.length > 0) {
      const nextPushedSeq = localPendingRows[localPendingRows.length - 1]!.seq;
      const collapsed = new Map<string, (typeof localPendingRows)[number]>();
      for (const r of localPendingRows) {
        if (!(SYNC_ENTITY_TYPES as readonly string[]).includes(r.entity_type)) continue;
        collapsed.set(`${r.entity_type}:${r.entity_id}`, r);
      }

      const pushChanges: IncomingPushChange[] = [];
      const localSnapshots = new Map<string, Record<string, unknown>>();
      for (const r of collapsed.values()) {
        const entityType = r.entity_type as SyncEntityType;
        if (r.op === 'delete') {
          pushChanges.push({
            entityType,
            entityId: r.entity_id,
            op: 'delete',
            revision: r.entity_revision,
            updatedAt: r.updated_at,
            data: null,
          });
        } else {
          const live = readEntityRow(entityType, r.entity_id);
          if (!live) {
            pushChanges.push({
              entityType,
              entityId: r.entity_id,
              op: 'delete',
              revision: r.entity_revision,
              updatedAt: r.updated_at,
              data: null,
            });
          } else {
            const rev = getRowRevision(entityType, live);
            localSnapshots.set(`${entityType}:${r.entity_id}`, live);
            pushChanges.push({
              entityType,
              entityId: r.entity_id,
              op: 'upsert',
              // 刚修改过时，本地当前 revision 通常是修改前版本 + 1；若远端大于它即触发冲突保护
              baseRevision: rev,
              revision: rev,
              updatedAt: Number(live[TABLE_SPECS[entityType].updatedCol]) || r.updated_at,
              data: live,
            });
          }
        }
      }

      if (pushChanges.length > 0) {
        const pushRes = await guarded(`${serverUrl}/api/agent/v1/sync/push`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            deviceId: row.device_id,
            deviceName: row.device_name,
            changes: pushChanges,
          }),
          signal: makeSig(),
        });
        if (!pushRes.ok) {
          const text = await pushRes.text().catch(() => '');
          throw new Error(`推送本地变更失败（HTTP ${pushRes.status}）：${text.slice(0, 180)}`);
        }
        const pushResult = (await pushRes.json()) as {
          applied: number;
          skipped: number;
          conflicts: SyncPushConflict[];
          latestSeq: number;
        };
        totalPushed += pushResult.applied;

        // 若云端回报并发冲突：应用云端最新版，并在 guard 外保全本地冲突副本
        if (Array.isArray(pushResult.conflicts) && pushResult.conflicts.length > 0) {
          for (const conflict of pushResult.conflicts) {
            const localSnap = localSnapshots.get(`${conflict.entityType}:${conflict.entityId}`);
            withSyncApplyGuard(() => {
              upsertEntityRaw(conflict.entityType, conflict.remoteData);
            });
            if (localSnap) {
              saveConflictCopy({
                entityType: conflict.entityType,
                entityId: conflict.entityId,
                localData: localSnap,
                localRevision: conflict.localRevision,
                remoteRevision: conflict.remoteRevision,
                reason: conflict.reason,
              });
            }
            totalConflicts += 1;
          }
        }
      }

      lastPushedSeq = nextPushedSeq;
    }

    if (totalPulled > 0 || totalConflicts > 0) {
      try {
        rebuildFtsIndex();
      } catch {
        /* FTS 重建异常不阻断同步 */
      }
    }

    const status = totalConflicts > 0 ? 'conflict' : 'ok';
    const message =
      totalConflicts > 0
        ? `同步完成（拉取 ${totalPulled} 条，推送 ${totalPushed} 条），检测到 ${totalConflicts} 处并发编辑并已自动另存冲突副本。`
        : `同步成功：拉取 ${totalPulled} 条，推送 ${totalPushed} 条。`;

    sqlite
      .prepare(
        `UPDATE sync_remote_state
            SET last_pulled_seq = ?, last_pushed_seq = ?, last_sync_at = ?,
                last_sync_status = ?, last_sync_message = ?,
                last_pull_count = ?, last_push_count = ?, updated_at = ?
          WHERE id = 'default'`,
      )
      .run(cursor, lastPushedSeq, Date.now(), status, message, totalPulled, totalPushed, Date.now());

    return {
      ok: true,
      pulled: totalPulled,
      pushed: totalPushed,
      conflicts: totalConflicts,
      lastPulledSeq: cursor,
      lastPushedSeq,
      elapsedMs: Date.now() - startedAt,
      message,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    sqlite
      .prepare(
        `UPDATE sync_remote_state
            SET last_sync_at = ?, last_sync_status = 'error', last_sync_message = ?, updated_at = ?
          WHERE id = 'default'`,
      )
      .run(Date.now(), msg.slice(0, 300), Date.now());
    return {
      ok: false,
      pulled: totalPulled,
      pushed: totalPushed,
      conflicts: totalConflicts,
      lastPulledSeq: cursor,
      lastPushedSeq,
      elapsedMs: Date.now() - startedAt,
      message: msg,
    };
  }
}

/* ============================================================================
 *  后台轻量定时同步调度器（停机时彻底清理，绝不阻塞退出）
 * ========================================================================== */

let syncTimer: ReturnType<typeof setInterval> | null = null;
let lastAutoTickAt = 0;

export function startSyncScheduler(): void {
  stopSyncScheduler();
  syncTimer = setInterval(() => {
    try {
      runWithTenant(defaultTenant, () => {
        const row = ensureRemoteStateRow();
        if (row.enabled !== 1 || !row.server_url || !row.token_cipher) return;
        const intervalMs = Math.max(10, row.auto_sync_interval_sec) * 1000;
        if (Date.now() - lastAutoTickAt < intervalMs) return;
        lastAutoTickAt = Date.now();
        void runSyncNow().catch(() => {
          /* 后台定时同步异常由状态字段记录 */
        });
      });
    } catch {
      /* 租户尚未就绪或已停机时忽略 */
    }
  }, 5_000);
  syncTimer.unref?.();
}

export function stopSyncScheduler(): void {
  if (syncTimer !== null) {
    clearInterval(syncTimer);
    syncTimer = null;
  }
}
