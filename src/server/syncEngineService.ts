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
import { findSameDayDiary, preserveDiaryBusinessKeyConflict, recordConflictOnly } from './syncDiaryConflict';
import {
  referenceRulesOf,
  type SyncReferenceDiagnostics,
} from './sync/entities/referencePolicy';
import {
  completePendingRefs,
  recordPendingRef,
  type PendingRefInput,
} from './sync/apply/pendingRefs';
import { assertSyncRow, toSyncRowRejection, type SyncRowRejection } from './sync/apply/assertSyncRow';
import {
  classifyPushUpsertAgainstMissingRemote,
  hasDiaryWriting,
  isGeneratedDiary,
  isRealPushContentConflict,
  isSameSyncRow,
} from '../core/syncEchoPolicy';
import { assertPullPage } from '../core/syncReceipts';
import type { SyncPushItemOutcome } from '../core/syncQuarantinePolicy';
import {
  clearBaselinesForServer,
  persistPulledCursor,
  persistSyncRunState,
  readRemoteEntityChangelogStatus,
  recordAckedBaseline,
  saveConflictCopyRecord,
} from '../db/syncBaselines';
import { applyPullPageInGuard } from '../db/syncPullApply';
import {
  countOpenQuarantineItems,
  listQuarantineRecords,
  markQuarantineResolvedByKeyInTx,
  toQuarantinePublicItem,
  upsertQuarantineItemInTx,
  type SyncQuarantinePublicItem,
} from '../db/syncQuarantine';
import { formatSyncSummary } from '../db/syncPushCommit';
import { runSyncPushPages } from '../db/syncPushRunner';
import { invalidateSyncBinding, withSyncBinding } from '../db/syncBinding';
import {
  runQuarantineRecoveryAction,
  type SyncQuarantineActionInput,
  type SyncQuarantineActionResponse,
} from '../db/syncQuarantineRecovery';
import os from 'node:os';
import { currentTenant, defaultTenant, runWithTenant, sqlite } from '../db/db';
import { InvalidAttemptTransitionError, upsertSyncedAttempt } from '../db/attemptWrites';
import { createGuardedFetch, decryptSecret, encryptSecret, redactSecrets } from './aiSettings';
import {
  currentSyncBindingId, existingWorkspaceId, getSyncWorkspaceId, pinnedWorkspace, pinWorkspace, rotateSyncBindingId,
} from '../db/syncWorkspace';
import {
  SyncAccessError, bindSyncFetch, checkedToken, requestSyncStatus, resolveCredentials, resolveTarget, type ConnectionDraft,
} from '../core/syncConnection';
import { invalidateAskSourcesForDeletedAttempts, invalidateAskSourcesForDeletedCapture } from './askData';
import { invalidateGenerationContextsForDeletedAttempts } from './aiExperience';
import {
  clearExperienceAttemptContexts,
  invalidateExperienceSourcesForDeletedAttempts,
  invalidateExperienceSourcesForDeletedCapture,
} from './experienceService';
import { refreshChangedFtsDocuments } from './ftsSearchService';
import {
  invalidateStageReviewSourcesForDeletedAttempts,
  invalidateStageReviewSourcesForDeletedCapture,
} from './reviewData';
import { deleteSchedulesForAttemptIds } from './scheduleService';
import { cleanupTopicsForDeletedCapture } from './topicService';

/**
 * 同步协议常量已抽到叶子模块 `sync/protocol/entityTypes`（消除与引用策略表的循环依赖）。
 * 这里**再导出**，保持既有 `import { SYNC_ENTITY_TYPES } from './syncEngineService'` 可用。
 */
export { SYNC_ENTITY_TYPES, UPSERT_ORDER, isSyncEntityType, type SyncEntityType } from './sync/protocol/entityTypes';
import { SYNC_ENTITY_TYPES, UPSERT_ORDER, type SyncEntityType } from './sync/protocol/entityTypes';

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
    /**
     * B2 安全投影：**不包含 `ai_draft_json`**。
     *
     * 理由：AI 草稿里带着 `sourceRefs[].excerptSnapshot`（来源摘录）。一旦跨设备同步，
     * 另一台设备上「已经被删除的来源摘录」会随草稿一起复活——正是 B2 要堵的隐私回流。
     * 草稿属于本地派生数据，重新生成成本很低；正文与手写反思（用户内容）照常同步。
     */
    columns: [
      'id', 'scope_type', 'period_key', 'timezone', 'topic_id', 'status', 'origin',
      'body_markdown', 'user_reflection', 'synced_capture_id',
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
  coveredSeq?: number;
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
  remoteData: Record<string, unknown> | null;
  reason: string;
  /**
   * 冲突类型（B1）：
   *  - content（缺省）：同一实体 id 的并发文本修改 —— 保留云端版 + 本地另存副本；
   *  - usiness-key：日记「同日同范围同主题但 id 不同」—— **双方都不覆盖**，
   *    云端已保全远端版，推送方只需知道「这条没能写进去」并登记冲突。
   *  - remote-deleted：服务端有确凿删除墓碑，拒绝复活原 id 并保全本地未推内容；
   *  - remote-missing：服务端缺失且无删除历史（证据不足），拒绝静默复活并保留本地版本。
   */
  kind?: 'content' | 'business-key' | 'remote-deleted' | 'remote-missing';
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
  bindingId: string;
  enabled: boolean;
  serverUrl: string | null;
  hasToken: boolean;
  workspaceId: string | null;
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
  quarantinedCount: number;
  quarantinedItems: SyncQuarantinePublicItem[];
}

export interface SyncRunSummary {
  ok: boolean;
  pulled: number;
  pushed: number;
  conflicts: number;
  quarantined?: number;
  lastPulledSeq: number;
  lastPushedSeq: number;
  elapsedMs: number;
  message: string;
}

/* ============================================================================
 *  SSE 进程内实时通知中心（供 /api/agent/v1/sync/events 使用）
 * ========================================================================== */

type SyncEventListener = (latestSeq: number) => void;
const syncEventListeners = new WeakMap<object, Set<SyncEventListener>>();

export function subscribeSyncEvents(listener: SyncEventListener): () => void {
  const tenant = currentTenant();
  const listeners = syncEventListeners.get(tenant) ?? new Set<SyncEventListener>();
  listeners.add(listener);
  syncEventListeners.set(tenant, listeners);
  return () => listeners.delete(listener);
}

export function notifySyncChange(latestSeq?: number): void {
  const seq = latestSeq ?? getLocalLatestSeq();
  for (const listener of syncEventListeners.get(currentTenant()) ?? []) {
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

/** 单 SQLite 写事务双段原子执行：guard=1 仅包远端业务表应用，guard=0 后同事务落盘副本、冲突、隔离、基线、游标与 FTS。 */
export function runAtomicSyncTransaction<TGuarded, TResult>(
  inGuard: () => TGuarded,
  afterGuard: (guarded: TGuarded) => TResult,
): TResult {
  const tx = sqlite.transaction(() => {
    sqlite.prepare('INSERT OR REPLACE INTO sync_apply_guard (id, active) VALUES (1, 1)').run();
    const guarded = inGuard();
    completePendingRefs(referenceRulesOf);
    sqlite.prepare('UPDATE sync_apply_guard SET active=0 WHERE id=1').run();
    const result = afterGuard(guarded);
    refreshChangedFtsDocuments();
    return result; // 任一阶段异常时 SQLite 整批回滚（原文完好、无孤立副本、无误确认、guard=0）。
  });
  return tx();
}

export function getSyncTableColumns(entityType: SyncEntityType): readonly string[] {
  return TABLE_SPECS[entityType].columns;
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
  // 对外的拉取结果、客户端推送快照、摘要及冲突回包共享同一投影。只修改当前查询结果。
  if (row && entityType === 'diary' && isGeneratedDiary(row)) row.body_markdown = '';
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

/**
 * 必填父缺失跳过该行，deferred 引用在写成功后登记等待补全。
 * 0034 起本地专属计划只有来源标识，不能清空或查询对端计划。
 */
function sanitizeForeignKeys(
  entityType: SyncEntityType,
  data: Record<string, unknown>,
  diagnostics?: SyncReferenceDiagnostics,
  pendingRefs: PendingRefInput[] = [],
): Record<string, unknown> | null {
  const out = { ...data };
  for (const rule of referenceRulesOf(entityType)) {
    const raw = out[rule.column];
    // 空值无需处理：既不是"未到达"，也不是"被清空"。
    if (raw === null || raw === undefined || raw === '') continue;
    const value = String(raw);

    /**
     * `local-only` 必须**最先**判定，且**不做任何存在性查询**。
     *
     * 理由：这类父实体根本不在同步范围内，本地可能连表都不存在
     * （例如 `plan_steps` 是 `plans` 内的 JSON 结构，并无独立表）。
     * 旧实现若在此处查询会直接抛 `no such table`，把一次正常同步变成硬失败。
     */
    if (rule.kind === 'local-only') {
      diagnostics?.localOnlyPreserved.push({ entityType, column: rule.column, value });
      continue;
    }

    if (rowExists(rule.targetTable, rule.targetColumn ?? 'id', value)) continue;

    if (rule.kind === 'required') {
      // 必填父缺失 → 整行跳过，绝不落孤儿行。
      diagnostics?.skipped.push({ entityType, column: rule.column, value, reason: rule.note });
      return null;
    }
    // 延迟引用短暂置空，保留原值以便父到达后回填。
    diagnostics?.deferred.push({ entityType, column: rule.column, value, reason: rule.note });
    pendingRefs.push({
      entityType,
      entityId: String(out[TABLE_SPECS[entityType].pk] ?? ''),
      column: rule.column,
      targetTable: rule.targetTable,
      targetColumn: rule.targetColumn ?? 'id',
      targetValue: value,
    });
    out[rule.column] = null;
  }

  // 经验来源提问记录：历史行为是强制置空（不含内容快照的跨端同步），
  // 已由 referencePolicy 的 local-only 规则接管，这里不再单独处理。
  return out;
}

function nonAttemptTable(table: string): string {
  if (table === 'attempts' || !/^[a-z_]+$/.test(table)) throw new Error('非法同步写入表');
  return table;
}

function upsertEntityRaw(
  entityType: SyncEntityType,
  data: Record<string, unknown>,
  entityId: string,
): boolean {
  const spec = TABLE_SPECS[entityType];
  if (data[spec.pk] !== entityId) throw new Error('同步记录与实体主键不一致');
  const pendingRefs: PendingRefInput[] = [];
  const safe = sanitizeForeignKeys(entityType, data, undefined, pendingRefs);
  if (!safe) return false;

  const pkVal = safe[spec.pk];
  if (typeof pkVal !== 'string' || !pkVal.trim()) return false;

  if (entityType === 'attempt') {
    upsertSyncedAttempt(safe, spec.columns);
    for (const ref of pendingRefs) recordPendingRef(ref);
    return true;
  }
  // 业务键冲突由调用方保全，不能覆盖本地日记。
  if (entityType === 'diary') {
    if (isGeneratedDiary(safe)) safe.body_markdown = '';
    const sameDay = findSameDayDiary(safe);
    if (sameDay !== null && sameDay.id !== pkVal) return false;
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
      `INSERT INTO ${nonAttemptTable(spec.table)} (${cols.join(', ')})
       VALUES (${placeholders})
       ON CONFLICT(${spec.pk}) DO UPDATE SET ${updateAssignments}`,
    )
    .run(...values);
  for (const ref of pendingRefs) recordPendingRef(ref);
  return true;
}

function deleteEntityRaw(entityType: SyncEntityType, entityId: string, preserveDiaryCopy = true): boolean {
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

  /**
   * B1：编辑 vs 删除冲突。远端墓碑会删除本地日记；如果本地这条包含
   * **用户已确认的正文或手写反思**，静默删除就等于用一次远端删除销毁用户的写作成果。
   * 因此删除前先把内容保全为冲突副本，再执行墓碑删除（墓碑语义本身不变，S04 依赖它）。
   */
  if (entityType === 'diary' && preserveDiaryCopy) {
    const row = readEntityRow('diary', entityId);
    if (row && hasDiaryWriting(row)) {
      saveConflictCopyRecord({
        entityType: 'diary',
        entityId,
        localData: row,
        localRevision: getRowRevision('diary', row),
        remoteRevision: 0,
        reason:
          `远端删除了这条成长日记，但本机版本包含用户已确认的正文或手写反思，`
          + `为避免「一次删除销毁写作成果」，已先另存为冲突副本。`,
      });
    }
  }

  const r = sqlite.prepare(`DELETE FROM ${spec.table} WHERE ${spec.pk} = ?`).run(entityId);
  return r.changes > 0;
}

export function readSyncEntityRow(entityType: SyncEntityType, entityId: string): Record<string, unknown> | null {
  return readEntityRow(entityType, entityId);
}

export function upsertSyncEntityRow(
  entityType: SyncEntityType,
  data: Record<string, unknown>,
  entityId: string,
): boolean {
  return upsertEntityRaw(entityType, data, entityId);
}

export function getSyncRowRevision(entityType: SyncEntityType, row: Record<string, unknown>): number {
  return getRowRevision(entityType, row);
}

function getRowRevision(entityType: SyncEntityType, row: Record<string, unknown>): number {
  const revCol = TABLE_SPECS[entityType].revCol;
  if (!revCol) return 1;
  return Number(row[revCol]) || 1;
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
    workspaceId: getSyncWorkspaceId(),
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

  return sqlite.transaction(() => {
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
    const latestByKey = new Map<string, (typeof rawRows)[number]>();
    for (const row of rawRows) {
      if (!(SYNC_ENTITY_TYPES as readonly string[]).includes(row.entity_type)) continue;
      latestByKey.set(`${row.entity_type}:${row.entity_id}`, row);
    }

    const latestEntityLogStmt = sqlite.prepare(
      `SELECT seq, op, entity_revision
         FROM sync_changelog
        WHERE entity_type = ? AND entity_id = ?
        ORDER BY seq DESC
        LIMIT 1`,
    );
    const changes: SyncChangeItem[] = [];
    for (const row of latestByKey.values()) {
      const entityType = row.entity_type as SyncEntityType;
      const latestLog = latestEntityLogStmt.get(entityType, row.entity_id) as
        | { seq: number; op: 'upsert' | 'delete'; entity_revision: number }
        | undefined;
      const coveredSeq = Math.max(row.seq, latestLog?.seq ?? row.seq);
      const live = row.op === 'delete' ? null : readEntityRow(entityType, row.entity_id);
      if (row.op === 'delete' || !live) {
        changes.push({
          seq: row.seq,
          coveredSeq,
          entityType,
          entityId: row.entity_id,
          op: 'delete',
          revision: latestLog?.entity_revision ?? row.entity_revision,
          updatedAt: row.updated_at,
          data: null,
        });
      } else {
        changes.push({
          seq: row.seq,
          coveredSeq,
          entityType,
          entityId: row.entity_id,
          op: 'upsert',
          revision: getRowRevision(entityType, live),
          updatedAt: Number(live[TABLE_SPECS[entityType].updatedCol]) || row.updated_at,
          data: live,
        });
      }
    }

    changes.sort((a, b) => {
      if (a.op !== b.op) return a.op === 'upsert' ? -1 : 1;
      return a.op === 'upsert'
        ? UPSERT_ORDER[a.entityType] - UPSERT_ORDER[b.entityType]
        : UPSERT_ORDER[b.entityType] - UPSERT_ORDER[a.entityType];
    });

    return { changes, nextCursor, latestSeq, hasMore: nextCursor < latestSeq };
  })();
}

export interface IncomingPushChange {
  entityType: SyncEntityType;
  entityId: string;
  op: 'upsert' | 'delete';
  baseRevision?: number | null;
  baseHash?: string | null;
  revision?: number;
  updatedAt?: number;
  data?: Record<string, unknown> | null;
}

export function applyClientPush(
  incomingChanges: IncomingPushChange[],
): {
  applied: number; skipped: number; conflicts: SyncPushConflict[];
  latestSeq: number;
  /** P0-05：被行校验拒绝并跳过的行明细（**新增**字段，上面 4 个既有字段含义不变）。 */
  rejected?: SyncRowRejection[];
  /** ARCH-001I.2：逐项结果明细（向后兼容新增字段，供客户端逐项核对确认证据）。 */
  itemResults?: SyncPushItemOutcome[];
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

  let applied = 0; let skipped = 0;
  const conflicts: SyncPushConflict[] = []; const rejected: SyncRowRejection[] = [];
  const itemResults: SyncPushItemOutcome[] = [];

  const tx = sqlite.transaction(() => {
    for (const change of valid) {
      const spec = TABLE_SPECS[change.entityType];
      const baseRev = change.baseRevision === undefined || change.baseRevision === null ? null : Number(change.baseRevision);
      const baseHash = typeof change.baseHash === 'string' && change.baseHash.trim() ? change.baseHash.trim() : null;

      if (change.op === 'delete') {
        const remoteExisting = readEntityRow(change.entityType, change.entityId);
        if (remoteExisting) {
          const delCheck = isRealPushContentConflict({
            entityType: change.entityType,
            columns: spec.columns,
            revCol: spec.revCol,
            remoteRow: remoteExisting,
            incomingOp: 'delete',
            incomingRow: null,
            incomingBaseRevision: baseRev,
            incomingBaseHash: baseHash,
          });
          if (delCheck.conflict) {
            conflicts.push({
              entityType: change.entityType,
              entityId: change.entityId,
              localRevision: Number(change.revision ?? 1) || 1,
              remoteRevision: getRowRevision(change.entityType, remoteExisting),
              remoteData: remoteExisting,
              reason: delCheck.reason ?? '云端记录已被其他设备更新，已保留远端新版。',
            });
            itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'conflict' });
            continue;
          }
        }
        const deleted = deleteEntityRaw(change.entityType, change.entityId);
        if (deleted) {
          applied += 1;
          itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'applied' });
        } else {
          skipped += 1;
          itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'skipped_deleted' });
        }
        continue;
      }

      if (!change.data || typeof change.data !== 'object') {
        rejected.push(toSyncRowRejection(change.entityType, change.entityId, {
          code: 'sync_row_not_object', message: '同步记录缺少正文对象。',
        }));
        skipped += 1;
        itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'rejected', code: 'sync_row_not_object' });
        continue;
      }

      const rowCheck = assertSyncRow(change.entityType, change.data);
      if (!rowCheck.ok) {
        rejected.push(toSyncRowRejection(change.entityType, change.entityId, rowCheck)); skipped += 1;
        itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'rejected', code: rowCheck.code, reason: rowCheck.message });
        continue;
      }
      const pk = spec.pk;
      if (change.data[pk] !== change.entityId) {
        rejected.push(toSyncRowRejection(change.entityType, change.entityId, {
          code: 'sync_row_invalid_primary_key', field: pk, message: '同步记录与实体主键不一致',
        }));
        itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'rejected', code: 'sync_row_invalid_primary_key' });
        skipped += 1;
        continue;
      }

      const remoteExisting = readEntityRow(change.entityType, change.entityId);
      if (remoteExisting) {
        if (isSameSyncRow(spec.columns, remoteExisting, change.data)) {
          skipped += 1;
          itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'skipped_identical' });
          continue;
        }
        const pushCheck = isRealPushContentConflict({
          entityType: change.entityType,
          columns: spec.columns,
          revCol: spec.revCol,
          remoteRow: remoteExisting,
          incomingOp: 'upsert',
          incomingRow: change.data,
          incomingBaseRevision: baseRev,
          incomingBaseHash: baseHash,
        });
        if (pushCheck.conflict) {
          conflicts.push({
            entityType: change.entityType,
            entityId: change.entityId,
            localRevision: Number(change.revision ?? getRowRevision(change.entityType, change.data)) || 1,
            remoteRevision: getRowRevision(change.entityType, remoteExisting),
            remoteData: remoteExisting,
            reason: pushCheck.reason ?? '云端记录已被其他设备更新，为防覆盖已返回云端最新版并请本机保留冲突副本。',
          });
          itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'conflict' });
          continue;
        }
      } else {
        const { latestLog, changelogCompacted } = readRemoteEntityChangelogStatus(change.entityType, change.entityId);
        const incomingRev = change.revision !== undefined ? Number(change.revision) : null;
        const missingDecision = classifyPushUpsertAgainstMissingRemote({
          latestLog,
          changelogCompacted,
          incomingBaseRevision: baseRev,
          incomingBaseHash: baseHash,
          incomingRevision: Number.isFinite(incomingRev) ? incomingRev : null,
        });
        if (missingDecision.kind !== 'allow-create') {
          conflicts.push({
            entityType: change.entityType,
            entityId: change.entityId,
            localRevision: Number(change.revision ?? getRowRevision(change.entityType, change.data)) || 1,
            remoteRevision: missingDecision.remoteRevision,
            remoteData: null,
            reason: missingDecision.reason,
            kind: missingDecision.kind === 'conflict-remote-deleted' ? 'remote-deleted' : 'remote-missing',
          });
          itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'conflict' });
          continue;
        }
      }

      if (change.entityType === 'diary') {
        const sameDay = findSameDayDiary(change.data);
        if (sameDay !== null && sameDay.id !== change.entityId) {
          const preserved = preserveDiaryBusinessKeyConflict(change.data, sameDay);
          conflicts.push({
            entityType: 'diary',
            entityId: change.entityId,
            localRevision: Number(change.data.lock_version ?? change.revision ?? 1) || 1,
            remoteRevision: sameDay.lock_version,
            remoteData: sameDay as unknown as Record<string, unknown>,
            reason:
              `同日（${String(change.data.period_key ?? '')}）已存在另一条日记（本机 ${sameDay.id}）。`
              + (preserved.copyId ? `本机版原样保留，远端版已另存为冲突副本 ${preserved.copyId}。` : '已保留本机版，未复制未确认的 AI 草稿。'),
            kind: 'business-key',
          });
          itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'conflict' });
          skipped += 1;
          continue;
        }
      }

      try {
        if (upsertEntityRaw(change.entityType, change.data, change.entityId)) {
          applied += 1;
          itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'applied' });
        } else {
          skipped += 1;
          itemResults.push({ entityType: change.entityType, entityId: change.entityId, status: 'skipped_dependency', reason: '必填父依赖未满足' });
        }
      } catch (error) {
        if (!(error instanceof InvalidAttemptTransitionError)) throw error;
        const remoteRev = remoteExisting ? getRowRevision(change.entityType, remoteExisting) : undefined;
        rejected.push(toSyncRowRejection(change.entityType, change.entityId, {
          code: 'sync_row_invalid_transition', field: 'state', message: error.message,
        }, { transitionCode: error.code, remoteState: error.fromState, remoteRevision: remoteRev }));
        itemResults.push({
          entityType: change.entityType,
          entityId: change.entityId,
          status: 'rejected',
          code: 'sync_row_invalid_transition',
          reason: error.message,
          remoteState: error.fromState,
          remoteRevision: remoteRev,
        });
        skipped += 1;
      }
    }

    completePendingRefs(referenceRulesOf);
    refreshChangedFtsDocuments();
  });
  tx();

  const latestSeq = getLocalLatestSeq();
  if (applied > 0) {
    notifySyncChange(latestSeq);
  }
  return { applied, skipped, conflicts, latestSeq, rejected, itemResults };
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

function readQuarantineEntityTitle(entityType: SyncEntityType, entityId: string, remoteSnapshot: Record<string, unknown> | null): string {
  const local = readEntityRow(entityType, entityId);
  const src = local ?? remoteSnapshot;
  if (!src) return entityId;
  const candidate = src.step ?? src.title ?? src.raw_text ?? src.period_key ?? src.content;
  return typeof candidate === 'string' && candidate.trim() ? candidate.trim().split(/\r?\n/)[0]!.slice(0, 60) : entityId;
}

function autoSyncActive(row: RemoteStateRow, workspaceId: string | null) {
  return row.enabled === 1 && !!row.token_cipher && !!row.server_url && !!workspaceId;
}

export function getSyncRemoteConfigView(): SyncRemoteConfigView {
  const row = ensureRemoteStateRow();
  const localLatestSeq = getLocalLatestSeq();
  const pendingRow = sqlite
    .prepare("SELECT COUNT(DISTINCT entity_type || ':' || entity_id) AS c FROM sync_changelog WHERE seq > ?")
    .get(row.last_pushed_seq) as { c: number } | undefined;
  const quarantineRecords = listQuarantineRecords(row.server_url, false);
  const quarantinedItems = quarantineRecords.map((item) =>
    toQuarantinePublicItem(item, readQuarantineEntityTitle(item.entityType, item.entityId, item.remoteSnapshot)),
  );

  const workspaceId = pinnedWorkspace(row.server_url);
  return {
    bindingId: currentSyncBindingId(),
    enabled: autoSyncActive(row, workspaceId),
    serverUrl: row.server_url,
    hasToken: Boolean(row.token_cipher),
    workspaceId,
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
    quarantinedCount: countOpenQuarantineItems(row.server_url),
    quarantinedItems,
  };
}

const SYNC_TOKEN_AAD = 'shinian:sync-remote-token:v1';

function syncFetch(allowLocal: boolean, workspaceId: string | null) {
  return bindSyncFetch(createGuardedFetch({ allowLocal, capability: 'remote-sync' }), workspaceId);
}

function credentials(row: RemoteStateRow, draft: ConnectionDraft = {}) {
  const resolved = resolveCredentials(row, draft, (cipher) => decryptSecret(cipher, SYNC_TOKEN_AAD));
  return { ...resolved, workspaceId: pinnedWorkspace(resolved.serverUrl) };
}

async function probeConnection(saved: RemoteStateRow, draft: ConnectionDraft, signal?: AbortSignal) {
  const started = Date.now();
  let secret = '';
  try {
    const { serverUrl, token, allowLocal, workspaceId } = credentials(saved, draft);
    secret = token;
    const data = await requestSyncStatus(syncFetch(allowLocal, workspaceId), serverUrl, token, workspaceId, signal);
    if (data.workspaceId && data.workspaceId === existingWorkspaceId()) {
      throw new Error('当前地址指向本工作空间。浏览器直接共享记录，请在独立桌面工作空间中设置同步。');
    }
    return { ok: true as const, serverUrl, ...data, elapsedMs: Date.now() - started };
  } catch (err) {
    return { ok: false as const, elapsedMs: Date.now() - started, error: redactSecrets(err, [secret]) };
  }
}

type RemoteConfigPatch = ConnectionDraft & {
  enabled?: boolean;
  clearToken?: boolean;
  deviceName?: string;
  autoSyncIntervalSec?: number;
  resetCursors?: boolean;
  confirmWorkspaceId?: string;
};

/** HTTP 保存先验证候选凭据。等待远端时配置可能已被其他窗口修改。 */
export async function saveSyncRemoteConfig(patch: RemoteConfigPatch, signal?: AbortSignal) {
  return withSyncBinding(async (binding) => {
    const cur = ensureRemoteStateRow();
    const { changed } = resolveTarget(cur, patch);
    const supplied = Boolean(patch.token?.trim());
    if (patch.clearToken && supplied) throw new Error('清除和填写令牌不能同时进行。');
    if (changed && cur.token_cipher && !patch.clearToken && !supplied) {
      throw new Error('切换服务器需要新设备令牌，原连接已保留。');
    }
    if (patch.enabled && (patch.clearToken || changed || supplied || patch.resetCursors || !pinnedWorkspace(cur.server_url))) {
      throw new Error('请先保存连接并确认同步范围，再单独开启自动同步。');
    }
    const verify = supplied || (patch.enabled && cur.enabled !== 1) || patch.confirmWorkspaceId !== undefined;
    if (!verify) return updateSyncRemoteConfig(patch);
    const stop = signal ? AbortSignal.any([binding, signal]) : binding;
    const result = await probeConnection(cur, patch, stop);
    stop.throwIfAborted();
    if (!result.ok) throw new Error(result.error);
    if (!result.workspaceId || result.canPush === undefined) {
      throw new Error('云端暂不支持工作空间校验，请先升级云端到 0.1.6 或更新版本。');
    }
    if (!result.canPush) throw new Error('此设备只有读取权限，双向同步需要写入权限。');
    if (((changed && cur.server_url !== null) || patch.confirmWorkspaceId !== undefined)
        && result.workspaceId !== patch.confirmWorkspaceId) {
      throw new Error('请先测试连接，核对并确认新的云端工作空间。');
    }
    return updateSyncRemoteConfig(patch, result.workspaceId);
  });
}

export function updateSyncRemoteConfig(patch: RemoteConfigPatch, verifiedId?: string): SyncRemoteConfigView {
  const cur = ensureRemoteStateRow();
  const { serverUrl: nextServerUrl, changed: serverChanged, allowLocal } = resolveTarget(cur, patch);
  const newToken = patch.token?.trim();
  const nextTokenCipher = patch.clearToken ? null
    : newToken ? encryptSecret(checkedToken(newToken), SYNC_TOKEN_AAD) : serverChanged ? null : cur.token_cipher;
  const wasBound = Boolean(pinnedWorkspace(cur.server_url));
  const pause = serverChanged || !!newToken || patch.resetCursors || !nextServerUrl || !nextTokenCipher
    || (!wasBound && !patch.enabled);
  const nextEnabled = pause ? 0 : Number(patch.enabled ?? Boolean(cur.enabled));
  const nextAllowLocal = Number(allowLocal);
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
  sqlite.transaction(() => {
    if (verifiedId && nextServerUrl) pinWorkspace(nextServerUrl, verifiedId);
    rotateSyncBindingId();
    if (shouldReset) {
      if (nextServerUrl) clearBaselinesForServer(nextServerUrl);
      // 隔离记录按目标地址保留，切换后不展示旧目标的内容，也不删除待处理原文。
      sqlite.prepare(`UPDATE sync_remote_state SET last_sync_at = NULL, last_sync_message = NULL,
        last_sync_status = 'idle', last_pull_count = 0, last_push_count = 0 WHERE id = 'default'`).run();
    }
    sqlite.prepare(
      `UPDATE sync_remote_state
          SET enabled = ?, server_url = ?, token_cipher = ?, allow_local = ?,
              device_name = ?, auto_sync_interval_sec = ?,
              last_pulled_seq = ?, last_pushed_seq = ?, updated_at = ?
        WHERE id = 'default'`,
    ).run(
      nextEnabled, nextServerUrl, nextTokenCipher, nextAllowLocal, nextDeviceName, nextInterval,
      nextPulled, nextPushed, Date.now(),
    );
  })();
  invalidateSyncBinding();
  return getSyncRemoteConfigView();
}

function getReadyRemoteCredentials() {
  const row = ensureRemoteStateRow();
  return { ...credentials(row), row };
}

export function testSyncRemoteConnection(signal?: AbortSignal, draft: ConnectionDraft = {}) {
  return probeConnection(ensureRemoteStateRow(), draft, signal);
}

const syncInFlight = new WeakMap<AbortSignal, Promise<SyncRunSummary>>();

/**
 * 立即执行一次完整双向增量同步（单飞防并发重入）：
 *  1) Pull 远端增量（发现本端同实体未推修改产生实质文本差异时自动保存冲突副本）；
 *  2) Push 本地增量（若云端回报并发冲突则同样保全冲突副本并采用云端最新版）；
 *  3) 刷新本地 FTS5 索引与同步状态统计。
 */
export async function runSyncNow(signal?: AbortSignal): Promise<SyncRunSummary> {
  return withSyncBinding((binding) => {
    const existing = syncInFlight.get(binding);
    if (existing) return existing;
    const run = runSyncNowInternal(binding, signal).finally(() => syncInFlight.delete(binding));
    syncInFlight.set(binding, run);
    return run;
  });
}

async function runSyncNowInternal(binding: AbortSignal, signal?: AbortSignal): Promise<SyncRunSummary> {
  const startedAt = Date.now();
  const { serverUrl, token, allowLocal, workspaceId, row } = getReadyRemoteCredentials();
  const guarded = syncFetch(allowLocal, workspaceId);
  const stop = signal ? AbortSignal.any([binding, signal]) : binding;
  const makeSig = () => AbortSignal.any([stop, AbortSignal.timeout(25_000)]);

  ensureBaselineChangelog();

  let cursor = row.last_pulled_seq;
  let lastPushedSeq = row.last_pushed_seq;
  let totalPulled = 0;
  let totalPushed = 0;
  let totalConflicts = 0;
  let totalQuarantined = 0;
  const pulledResolvedSeq = new Map<string, number>();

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

      stop.throwIfAborted();
      assertPullPage(batch, cursor, SYNC_ENTITY_TYPES);
      const nextCursor = batch.nextCursor;
      if (batch.changes.length > 0) {
        const pageOutcome = runAtomicSyncTransaction(
          () =>
            applyPullPageInGuard({
              serverUrl,
              lastPushedSeq,
              changes: batch.changes,
              columnsOf: (t) => TABLE_SPECS[t].columns,
              getRevision: getRowRevision,
              readRow: readEntityRow,
              validateRow: (t, data, id) => {
                const check = assertSyncRow(t, data);
                if (!check.ok) return { ok: false, code: check.code, message: check.message };
                if (data[TABLE_SPECS[t].pk] !== id) {
                  return { ok: false, code: 'sync_row_invalid_primary_key', message: '同步记录与实体主键不一致' };
                }
                return { ok: true };
              },
              upsertRow: upsertEntityRaw,
              deleteRow: (t, id) => deleteEntityRaw(t, id, false),
              findSameDayDiary,
            }),
          (outcome) => {
            let pageConflicts = 0;
            for (const c of outcome.deferredCopies) {
              saveConflictCopyRecord(c);
              pageConflicts += 1;
            }
            for (const c of outcome.deferredConflictOnly) {
              recordConflictOnly(c);
              pageConflicts += 1;
            }
            for (const c of outcome.deferredDiaryBusinessKey) {
              preserveDiaryBusinessKeyConflict(c.incoming, c.existing);
              pageConflicts += 1;
            }
            for (const q of outcome.deferredQuarantines) {
              upsertQuarantineItemInTx(q);
            }
            for (const rq of outcome.deferredResolvedQuarantines) {
              markQuarantineResolvedByKeyInTx(rq);
            }
            for (const b of outcome.deferredBaselines) {
              recordAckedBaseline(b);
            }
            if (nextCursor > cursor) persistPulledCursor(nextCursor);
            return {
              pulled: outcome.pulled,
              conflicts: pageConflicts,
              quarantined: outcome.deferredQuarantines.length,
              resolvedSeqEntries: outcome.resolvedSeqEntries,
            };
          },
        );
        totalPulled += pageOutcome.pulled;
        totalConflicts += pageOutcome.conflicts;
        totalQuarantined += pageOutcome.quarantined;
        for (const [k, seq] of pageOutcome.resolvedSeqEntries) pulledResolvedSeq.set(k, seq);
        cursor = nextCursor;
      }
      if (!batch.hasMore) break;
      if (page === 49) throw new Error('本轮已保存 50 页增量，尚未拉取完毕。下次同步将从断点继续，暂缓上传。');
    }

    // ---- 阶段二：按初始水位分页收集本地待推送变更并逐批 Push（严格 LIMIT 500，绝不跨 HTTP 持事务） ----
    const pushOutcome = await runSyncPushPages({
      binding,
      serverUrl,
      token,
      deviceId: row.device_id,
      deviceName: row.device_name,
      cursor,
      requireItemResults: workspaceId !== null,
      initialLastPushedSeq: lastPushedSeq,
      pushTargetSeq: getLocalLatestSeq(),
      initialTotalPulled: totalPulled,
      initialTotalConflicts: totalConflicts,
      pulledResolvedSeq,
      upsertOrder: UPSERT_ORDER,
      columnsOf: (t) => TABLE_SPECS[t].columns,
      updatedColOf: (t) => TABLE_SPECS[t].updatedCol,
      getRevision: getRowRevision,
      readRow: readEntityRow,
      upsertRow: (t, data, id) => {
        const checked = assertSyncRow(t, data);
        if (!checked.ok) throw new Error('云端冲突记录不完整，已保留本机原文。');
        return upsertEntityRaw(t, data, id);
      },
      deleteRow: (t, id) => deleteEntityRaw(t, id, false),
      recordConflictOnly,
      refreshFts: () => {
        refreshChangedFtsDocuments();
      },
      runAtomicTx: runAtomicSyncTransaction,
      guardedFetch: guarded,
      makeSignal: makeSig,
    });

    binding.throwIfAborted();
    lastPushedSeq = pushOutcome.lastPushedSeq;
    totalPushed = pushOutcome.totalPushed;
    totalConflicts = pushOutcome.totalConflicts;
    totalQuarantined += pushOutcome.totalQuarantined;
    let finalMessage = pushOutcome.finalMessage;

    if (pushOutcome.blockingFailureMessage !== null) {
      return {
        ok: false,
        pulled: totalPulled,
        pushed: totalPushed,
        conflicts: totalConflicts,
        quarantined: totalQuarantined,
        lastPulledSeq: cursor,
        lastPushedSeq,
        elapsedMs: Date.now() - startedAt,
        message: pushOutcome.blockingFailureMessage,
      };
    }

    if (!pushOutcome.pushedAnyWindow) {
      sqlite.transaction(() => {
        const openQ = countOpenQuarantineItems(serverUrl);
        const summary = formatSyncSummary(totalPulled, totalPushed, totalConflicts, openQ);
        persistSyncRunState({
          lastPulledSeq: cursor,
          lastPushedSeq,
          status: summary.status,
          message: summary.message,
          pullCount: totalPulled,
          pushCount: totalPushed,
        });
        finalMessage = summary.message;
        refreshChangedFtsDocuments();
      })();
    }

    return {
      ok: true,
      pulled: totalPulled,
      pushed: totalPushed,
      conflicts: totalConflicts,
      quarantined: totalQuarantined,
      lastPulledSeq: cursor,
      lastPushedSeq,
      elapsedMs: Date.now() - startedAt,
      message: finalMessage,
    };
  } catch (err) {
    const msg = binding.aborted ? binding.reason.message : redactSecrets(err, [token]);
    try {
      if (!binding.aborted) sqlite
        .prepare(
          `UPDATE sync_remote_state
              SET last_sync_at = ?, last_sync_status = 'error', last_sync_message = ?, updated_at = ?,
                  enabled = CASE WHEN ? THEN 0 ELSE enabled END
            WHERE id = 'default'`,
        )
        .run(Date.now(), msg.slice(0, 300), Date.now(), Number(err instanceof SyncAccessError));
    } catch {
      /* 游标状态表不可写时仍保留原始错误并如实返回 ok:false */
    }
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

export async function executeSyncQuarantineAction(
  id: string,
  input: SyncQuarantineActionInput,
  signal?: AbortSignal,
): Promise<SyncQuarantineActionResponse<SyncRemoteConfigView>> {
  return withSyncBinding((binding) => runQuarantineRecoveryAction(
    id,
    input,
    {
      binding,
      getServerUrl: () => ensureRemoteStateRow().server_url,
      getReadyCredentials: () => {
        const creds = getReadyRemoteCredentials();
        return {
          serverUrl: creds.serverUrl,
          token: creds.token,
          allowLocal: creds.allowLocal,
          deviceId: creds.row.device_id,
          deviceName: creds.row.device_name,
        };
      },
      createGuardedFetch: (allowLocal) => syncFetch(allowLocal, pinnedWorkspace(ensureRemoteStateRow().server_url)),
      columnsOf: (t) => TABLE_SPECS[t].columns,
      getRevision: getRowRevision,
      readRow: readEntityRow,
      upsertRow: upsertEntityRaw,
      runAtomicTx: runAtomicSyncTransaction,
      runSyncNow,
      getStatusView: getSyncRemoteConfigView,
    },
    signal ? AbortSignal.any([binding, signal]) : binding,
  ));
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
        // 升级前的连接尚未核对工作空间，需先由主人测试并保存，再恢复自动同步。
        if (row.enabled !== 1 || !autoSyncActive(row, pinnedWorkspace(row.server_url))) return;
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
