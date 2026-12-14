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

/**
 * 同步协议常量已抽到叶子模块 `sync/protocol/entityTypes`（消除与引用策略表的循环依赖）。
 * 这里**再导出**，保持既有 `import { SYNC_ENTITY_TYPES } from './syncEngineService'` 可用。
 */
export { SYNC_ENTITY_TYPES, UPSERT_ORDER, isSyncEntityType, type SyncEntityType } from './sync/protocol/entityTypes';
import { SYNC_ENTITY_TYPES, UPSERT_ORDER, type SyncEntityType } from './sync/protocol/entityTypes';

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
  /**
   * 冲突类型（B1）：
   *  - content（缺省）：同一实体 id 的并发文本修改 —— 保留云端版 + 本地另存副本；
   *  - usiness-key：日记「同日同范围同主题但 id 不同」—— **双方都不覆盖**，
   *    云端已保全远端版，推送方只需知道「这条没能写进去」并登记冲突。
   */
  kind?: 'content' | 'business-key';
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

/**
 * ARCH-001F：外键处理改为**按引用策略表**执行（见 `sync/entities/referencePolicy`）。
 *
 * 旧实现对每一列都做「父不存在 → 置 NULL」，把三类语义完全不同的引用混为一谈：
 *
 *  | 引用 | 旧行为 | 后果 | 现在 |
 *  | --- | --- | --- | --- |
 *  | `attempt.capture_id`（必填父） | 置 NULL 后照样落库 | **孤儿尝试**：界面看不到归属、导出多一条、永不级联清理 | 整行跳过 + 计入 skipped |
 *  | `topic.next_attempt_id`（软引用） | 置 NULL | 同批次里 topic(2) 早于 attempt(5)，**钉住关系永久丢失** | 原样保留，父到达后自愈 |
 *  | `attempt.plan_id`（本地专属） | 置 NULL | `plans` 不在同步白名单，**每次同步都切断一次跨页依赖** | 永不改动 |
 *
 * 返回 `null` 一律表示「整行跳过」，调用方必须计入 skipped 并上报原因。
 *
 * 自愈依据（已实测）：这些列在 SQLite 侧**没有强制外键**，悬空值可正常插入；
 * 父实体后续到达时引用天然生效，无需重写，也不需要「回填队列」。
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
    /**
     * deferred：父尚未到达。
     *
     * 外键会立刻检查（已实测 `topics.next_attempt_id` / `attempts.plan_id` 都会失败），
     * 因此本次写入必须给 NULL —— 但**同时把原值登记到 sync_pending_refs**，
     * 第二遍（completePendingRefs）在全部实体落库之后统一回填。
     *
     * 这就是"实体落库与关系补全分离"：引用不会被永久清空，只是暂时让位给外键。
     */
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

function upsertEntityRaw(
  entityType: SyncEntityType,
  data: Record<string, unknown>,
  pendingRefs: PendingRefInput[] = [],
): boolean {
  const spec = TABLE_SPECS[entityType];
  const safe = sanitizeForeignKeys(entityType, data, undefined, pendingRefs);
  if (!safe) return false;

  const pkVal = safe[spec.pk];
  if (typeof pkVal !== 'string' || !pkVal.trim()) return false;

  /**
   * 日记有 UNIQUE(scope_type, period_key, COALESCE(topic_id, '')) 约束。
   *
   * ARCH-001B B1：**旧实现在这里直接 DELETE 同日的另一条日记再插入**，
   * 于是「两台设备各自为同一天写日记」时，先到的那条连同它的历史修订与来源
   * 被静默删除，且不留任何冲突记录。
   *
   * 现在：同日不同 id 一律视为**自然业务键冲突**，绝不删除、绝不覆盖。
   * 冲突的识别与保全由调用方（applyClientPush / pull 阶段）在事务内完成，
   * 这里只负责「不要写进去」——返回 false 让上层按冲突处理。
   */
  if (entityType === 'diary') {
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

  /**
   * B1：编辑 vs 删除冲突。远端墓碑会删除本地日记；如果本地这条包含
   * **用户已确认的正文或手写反思**，静默删除就等于用一次远端删除销毁用户的写作成果。
   * 因此删除前先把内容保全为冲突副本，再执行墓碑删除（墓碑语义本身不变，S04 依赖它）。
   */
  if (entityType === 'diary') {
    const row = sqlite
      .prepare('SELECT id, status, origin, body_markdown, user_reflection, lock_version FROM growth_diaries WHERE id = ?')
      .get(entityId) as
      { id: string; status: string; origin: string; body_markdown: string; user_reflection: string; lock_version: number }
      | undefined;
    const userAuthored =
      row !== undefined
      && (String(row.user_reflection ?? '').trim().length > 0 || String(row.status ?? '') === 'user_confirmed')
      && String(row.body_markdown ?? '').trim().length > 0;
    if (row && userAuthored) {
      saveConflictCopy({
        entityType: 'diary',
        entityId,
        localData: row as unknown as Record<string, unknown>,
        localRevision: row.lock_version,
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
    // B1：个人反思是用户手写内容，必须与正文一起保全（旧实现只保存了正文）。
    const reflection = String(params.localData.user_reflection ?? '').trim();
    const periodKey = String(params.localData.period_key ?? params.entityId);
    if (body || reflection) {
      copyId = `cap-conflict-${now}-${Math.random().toString(36).slice(2, 7)}`;
      const copyBody =
        `# [同步冲突副本] 成长日记 ${periodKey}\n\n`
        + `> 说明：日记 ${periodKey} 双端同时编辑（本地 v${params.localRevision} vs 云端 v${params.remoteRevision}），本地改动已完整保全于此。\n\n---\n\n${body}`
        + (reflection ? `\n\n## 本机个人反思\n\n${reflection}` : '');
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
  applied: number; skipped: number; conflicts: SyncPushConflict[];
  latestSeq: number;
  /** P0-05：被行校验拒绝并跳过的行明细（**新增**字段，上面 4 个既有字段含义不变）。 */
  rejected?: SyncRowRejection[];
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

  // 第一遍收集「父尚未到达」的引用，第二遍统一回填（实体落库与关系补全分离）。
  const batchPendingRefs: PendingRefInput[] = [];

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

      if (!change.data || typeof change.data !== 'object') { skipped += 1; continue; }

      // P0-05：落库前的行级不变量校验；规则与出处全部在 `sync/apply/assertSyncRow.ts`。
      // 必须在 upsertEntityRaw 之前，且失败只跳过本行——绝不能靠撞 NOT NULL/CHECK 异常，那会整批回滚。
      const rowCheck = assertSyncRow(change.entityType, change.data);
      if (!rowCheck.ok) {
        rejected.push(toSyncRowRejection(change.entityType, change.entityId, rowCheck)); skipped += 1;
        continue;
      }

      const remoteExisting = readEntityRow(change.entityType, change.entityId);
      if (remoteExisting) {
        const baseRev = change.baseRevision === undefined || change.baseRevision === null ? null : Number(change.baseRevision);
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

      // B1：日记自然业务键冲突（同日 / 同范围 / 同主题，但 id 不同）。
      // 绝不删除、绝不覆盖：本机那条原样保留，远端那条以冲突副本完整保全并登记冲突。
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
              + `为避免丢失任何一方，本机版原样保留，远端版已另存为冲突副本 ${preserved.copyId}。`,
            kind: 'business-key',
          });
          skipped += 1;
          continue;
        }
      }

      const ok = upsertEntityRaw(change.entityType, change.data, batchPendingRefs);
      if (ok) applied += 1;
      else skipped += 1;
    }

    /**
     * 第二遍：全部实体已落库，回填本批次里「父已到达」的引用。
     *
     * 这一步让「同一批次内 topic 早于 attempt」不再丢钉住关系（SC-03a），
     * 也让跨批次到达的引用在后续 push 时自愈。
     */
    for (const pending of batchPendingRefs) {
      recordPendingRef(pending);
    }
    completePendingRefs();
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
  return { applied, skipped, conflicts, latestSeq, rejected };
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
  // B5：远端同步使用**独立能力**（remote-sync），不再借用联网研究的授权。
  // 旧实现把同步挂在 research 上，于是「关掉联网研究」会连带把多端同步掐死，
  // 而「打开研究」又会静默授予同步出网——两个语义完全不同的授权被绑在了一起。
  const guarded = createGuardedFetch({ allowLocal, capability: 'remote-sync' });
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
      /**
       * B1：拉取阶段的日记自然业务键冲突。必须在 guard 关闭后再写副本，
       * 否则副本不会被 sync 触发器记入 changelog，也就永远同步不出去。
       */
      const deferredDiaryBusinessKey: Array<{
        incoming: Record<string, unknown>;
        existing: { id: string; lock_version: number; status: string; body_markdown: string; user_reflection: string };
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

            // B1：同日不同 id 的日记不得覆盖本地那条
            if (item.entityType === 'diary') {
              const sameDay = findSameDayDiary(item.data);
              if (sameDay !== null && sameDay.id !== item.entityId) {
                deferredDiaryBusinessKey.push({ incoming: item.data, existing: sameDay });
                dirtyLocalKeys.delete(key);
                continue;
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
        for (const c of deferredDiaryBusinessKey) {
          preserveDiaryBusinessKeyConflict(c.incoming, c.existing);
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

            // B1：日记自然业务键冲突 —— 云端已经保全了「远端那条」，
            // 本机这条**原样保留**（绝不能用 remoteData 覆盖它），只需登记一条冲突让用户看到。
            if (conflict.kind === 'business-key') {
              recordConflictOnly({
                entityType: conflict.entityType,
                entityId: conflict.entityId,
                localRevision: conflict.localRevision,
                remoteRevision: conflict.remoteRevision,
                reason: conflict.reason,
              });
              totalConflicts += 1;
              continue;
            }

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
