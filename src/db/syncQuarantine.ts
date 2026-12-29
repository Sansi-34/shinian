/**
 * SHINIAN-ARCH-001I.2 · 本机同步隔离与人工恢复队列持久化模块（db 层）。
 *
 * 职责边界：
 *  1. 维护本机专属 `sync_quarantine_items` 表（绝不加入 SYNC_ENTITY_TYPES 同步白名单）；
 *  2. 按 (server_url, direction, entity_type, entity_id) 严格去重，跨租户物理隔离、跨同步目标逻辑隔离；
 *  3. 仅作为单事务内的写原语被上层调用，任一步失败随外层 SQLite 事务整批回滚；
 *  4. 严守隐私红线：绝不写入未确认或已清洗纯 AI 日记草稿正文；绝不直接写 `attempts` 表。
 */

import { createHash } from 'node:crypto';
import { sqlite } from './db';
import type { SyncEntityKind } from '../core/syncEchoPolicy';
import {
  isPrivacyRestrictedForQuarantine,
  type SyncQuarantineAction,
  type SyncQuarantineDirection,
  type SyncQuarantineReasonCode,
  type SyncQuarantineStatus,
} from '../core/syncQuarantinePolicy';

export interface SyncQuarantineRecord {
  readonly id: string;
  readonly serverUrl: string;
  readonly direction: SyncQuarantineDirection;
  readonly entityType: SyncEntityKind;
  readonly entityId: string;
  readonly reasonCode: SyncQuarantineReasonCode | string;
  readonly reason: string;
  readonly status: SyncQuarantineStatus;
  readonly localRevision: number | null;
  readonly localState: string | null;
  readonly localHash: string | null;
  readonly remoteRevision: number | null;
  readonly remoteState: string | null;
  readonly remoteHash: string | null;
  readonly remoteSnapshot: Record<string, unknown> | null;
  readonly baseRevision: number | null;
  readonly baseHash: string | null;
  readonly windowSeq: number;
  readonly coveredSourceSeq: number;
  readonly preservedCopyId: string | null;
  readonly attemptCount: number;
  readonly lastAction: string | null;
  readonly lastResult: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly resolvedAt: number | null;
}

export interface SyncQuarantinePublicItem {
  readonly id: string;
  readonly direction: SyncQuarantineDirection;
  readonly entityType: string;
  readonly entityId: string;
  readonly title: string;
  readonly reasonCode: string;
  readonly reason: string;
  readonly status: SyncQuarantineStatus;
  readonly localRevision: number | null;
  readonly localState: string | null;
  readonly localHash: string | null;
  readonly remoteRevision: number | null;
  readonly remoteState: string | null;
  readonly remoteHash: string | null;
  readonly baseRevision: number | null;
  readonly windowSeq: number;
  readonly coveredSourceSeq: number;
  readonly preservedCopyId: string | null;
  readonly attemptCount: number;
  readonly lastAction: string | null;
  readonly lastResult: string | null;
  readonly availableActions: SyncQuarantineAction[];
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly resolvedAt: number | null;
}

type QuarantineRow = {
  id: string;
  server_url: string;
  direction: SyncQuarantineDirection;
  entity_type: SyncEntityKind;
  entity_id: string;
  reason_code: string;
  reason: string;
  status: SyncQuarantineStatus;
  local_revision: number | null;
  local_state: string | null;
  local_hash: string | null;
  remote_revision: number | null;
  remote_state: string | null;
  remote_hash: string | null;
  remote_snapshot_json: string | null;
  base_revision: number | null;
  base_hash: string | null;
  window_seq: number;
  covered_source_seq: number;
  preserved_copy_id: string | null;
  attempt_count: number;
  last_action: string | null;
  last_result: string | null;
  created_at: number;
  updated_at: number;
  resolved_at: number | null;
};

function parseRemoteSnapshot(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function toRecord(row: QuarantineRow): SyncQuarantineRecord {
  return {
    id: row.id,
    serverUrl: row.server_url,
    direction: row.direction,
    entityType: row.entity_type,
    entityId: row.entity_id,
    reasonCode: row.reason_code,
    reason: row.reason,
    status: row.status,
    localRevision: row.local_revision,
    localState: row.local_state,
    localHash: row.local_hash,
    remoteRevision: row.remote_revision,
    remoteState: row.remote_state,
    remoteHash: row.remote_hash,
    remoteSnapshot: parseRemoteSnapshot(row.remote_snapshot_json),
    baseRevision: row.base_revision,
    baseHash: row.base_hash,
    windowSeq: row.window_seq,
    coveredSourceSeq: row.covered_source_seq,
    preservedCopyId: row.preserved_copy_id,
    attemptCount: row.attempt_count,
    lastAction: row.last_action,
    lastResult: row.last_result,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at,
  };
}

export function hasQuarantineTable(): boolean {
  const row = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_quarantine_items' LIMIT 1")
    .get();
  return Boolean(row);
}

export function makeQuarantineId(
  serverUrl: string,
  direction: SyncQuarantineDirection,
  entityType: SyncEntityKind,
  entityId: string,
): string {
  const digest = createHash('sha256')
    .update([serverUrl, direction, entityType, entityId].join('|'))
    .digest('hex')
    .slice(0, 18);
  return `qrn_${digest}`;
}

export interface UpsertQuarantineInput {
  readonly serverUrl: string;
  readonly direction: SyncQuarantineDirection;
  readonly entityType: SyncEntityKind;
  readonly entityId: string;
  readonly reasonCode: SyncQuarantineReasonCode | string;
  readonly reason: string;
  readonly localRevision: number | null;
  readonly localState: string | null;
  readonly localHash: string | null;
  readonly remoteRevision: number | null;
  readonly remoteState: string | null;
  readonly remoteHash: string | null;
  readonly remoteSnapshot?: Record<string, unknown> | null;
  readonly baseRevision: number | null;
  readonly baseHash: string | null;
  readonly windowSeq: number;
  readonly coveredSourceSeq: number;
  readonly preservedCopyId?: string | null;
}

export function upsertQuarantineItemInTx(input: UpsertQuarantineInput): { id: string; inserted: boolean } {
  if (!hasQuarantineTable()) {
    throw new Error('缺少 sync_quarantine_items 元数据表，无法持久化隔离记录。');
  }
  if (isPrivacyRestrictedForQuarantine(input.entityType, input.remoteSnapshot ?? null)) {
    throw new Error('隐私保护红线：禁止将已清洗或未确认纯 AI 日记草稿正文写入隔离队列。');
  }

  const now = Date.now();
  const id = makeQuarantineId(input.serverUrl, input.direction, input.entityType, input.entityId);
  const existing = sqlite
    .prepare(
      `SELECT id, status, local_hash, remote_hash, covered_source_seq, preserved_copy_id, attempt_count
         FROM sync_quarantine_items
        WHERE server_url = ? AND direction = ? AND entity_type = ? AND entity_id = ?
        LIMIT 1`,
    )
    .get(input.serverUrl, input.direction, input.entityType, input.entityId) as
    | {
        id: string;
        status: SyncQuarantineStatus;
        local_hash: string | null;
        remote_hash: string | null;
        covered_source_seq: number;
        preserved_copy_id: string | null;
        attempt_count: number;
      }
    | undefined;

  const remoteSnapshotJson = input.remoteSnapshot ? JSON.stringify(input.remoteSnapshot) : null;
  if (!existing) {
    sqlite
      .prepare(
        `INSERT INTO sync_quarantine_items (
           id, server_url, direction, entity_type, entity_id,
           reason_code, reason, status,
           local_revision, local_state, local_hash,
           remote_revision, remote_state, remote_hash, remote_snapshot_json,
           base_revision, base_hash, window_seq, covered_source_seq,
           preserved_copy_id, attempt_count, last_action, last_result,
           created_at, updated_at, resolved_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, NULL, NULL, ?, ?, NULL)`,
      )
      .run(
        id,
        input.serverUrl,
        input.direction,
        input.entityType,
        input.entityId,
        input.reasonCode,
        input.reason.slice(0, 400),
        input.localRevision,
        input.localState,
        input.localHash,
        input.remoteRevision,
        input.remoteState,
        input.remoteHash,
        remoteSnapshotJson,
        input.baseRevision,
        input.baseHash,
        input.windowSeq,
        input.coveredSourceSeq,
        input.preservedCopyId ?? null,
        now,
        now,
      );
    return { id, inserted: true };
  }

  const sameFingerprint =
    existing.status === 'open'
    && existing.local_hash === input.localHash
    && existing.remote_hash === input.remoteHash;
  const nextCovered = Math.max(existing.covered_source_seq, input.coveredSourceSeq);
  const nextCopyId = input.preservedCopyId ?? existing.preserved_copy_id;
  const nextAttemptCount = sameFingerprint ? existing.attempt_count : existing.attempt_count + 1;

  sqlite
    .prepare(
      `UPDATE sync_quarantine_items
          SET reason_code = ?,
              reason = ?,
              status = 'open',
              local_revision = ?,
              local_state = ?,
              local_hash = ?,
              remote_revision = ?,
              remote_state = ?,
              remote_hash = ?,
              remote_snapshot_json = COALESCE(?, remote_snapshot_json),
              base_revision = ?,
              base_hash = ?,
              window_seq = ?,
              covered_source_seq = ?,
              preserved_copy_id = ?,
              attempt_count = ?,
              updated_at = ?,
              resolved_at = NULL
        WHERE id = ?`,
    )
    .run(
      input.reasonCode,
      input.reason.slice(0, 400),
      input.localRevision,
      input.localState,
      input.localHash,
      input.remoteRevision,
      input.remoteState,
      input.remoteHash,
      remoteSnapshotJson,
      input.baseRevision,
      input.baseHash,
      input.windowSeq,
      nextCovered,
      nextCopyId,
      nextAttemptCount,
      now,
      existing.id,
    );
  return { id: existing.id, inserted: false };
}

export function readOpenQuarantineMaps(serverUrl: string | null): {
  pushByKey: Map<string, SyncQuarantineRecord>;
  pullByKey: Map<string, SyncQuarantineRecord>;
} {
  const pushByKey = new Map<string, SyncQuarantineRecord>();
  const pullByKey = new Map<string, SyncQuarantineRecord>();
  if (!serverUrl || !hasQuarantineTable()) return { pushByKey, pullByKey };

  const rows = sqlite
    .prepare(
      `SELECT *
         FROM sync_quarantine_items
        WHERE server_url = ? AND status = 'open'
        ORDER BY updated_at DESC`,
    )
    .all(serverUrl) as QuarantineRow[];

  for (const row of rows) {
    const rec = toRecord(row);
    const key = `${rec.entityType}:${rec.entityId}`;
    if (rec.direction === 'push') pushByKey.set(key, rec);
    else pullByKey.set(key, rec);
  }
  return { pushByKey, pullByKey };
}

export function countOpenQuarantineItems(serverUrl: string | null): number {
  if (!serverUrl || !hasQuarantineTable()) return 0;
  const row = sqlite
    .prepare("SELECT COUNT(*) AS c FROM sync_quarantine_items WHERE server_url = ? AND status = 'open'")
    .get(serverUrl) as { c: number } | undefined;
  return row?.c ?? 0;
}

export function listQuarantineRecords(serverUrl: string | null, includeResolved = false): SyncQuarantineRecord[] {
  if (!serverUrl || !hasQuarantineTable()) return [];
  const rows = sqlite
    .prepare(
      `SELECT *
         FROM sync_quarantine_items
        WHERE server_url = ?
          ${includeResolved ? '' : "AND status = 'open'"}
        ORDER BY CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, updated_at DESC
        LIMIT 100`,
    )
    .all(serverUrl) as QuarantineRow[];
  return rows.map(toRecord);
}

export function getQuarantineItemById(id: string): SyncQuarantineRecord | null {
  if (!hasQuarantineTable()) return null;
  const row = sqlite
    .prepare('SELECT * FROM sync_quarantine_items WHERE id = ? LIMIT 1')
    .get(id) as QuarantineRow | undefined;
  return row ? toRecord(row) : null;
}

export function markQuarantineResolvedByKeyInTx(params: {
  serverUrl: string;
  direction?: SyncQuarantineDirection;
  entityType: SyncEntityKind;
  entityId: string;
  action: string;
  result: string;
  preservedCopyId?: string | null;
}): number {
  if (!hasQuarantineTable()) return 0;
  const now = Date.now();
  if (params.direction) {
    const res = sqlite
      .prepare(
        `UPDATE sync_quarantine_items
            SET status = 'resolved',
                last_action = ?,
                last_result = ?,
                preserved_copy_id = COALESCE(?, preserved_copy_id),
                resolved_at = ?,
                updated_at = ?
          WHERE server_url = ? AND direction = ? AND entity_type = ? AND entity_id = ? AND status = 'open'`,
      )
      .run(
        params.action,
        params.result.slice(0, 300),
        params.preservedCopyId ?? null,
        now,
        now,
        params.serverUrl,
        params.direction,
        params.entityType,
        params.entityId,
      );
    return res.changes;
  }
  const res = sqlite
    .prepare(
      `UPDATE sync_quarantine_items
          SET status = 'resolved',
              last_action = ?,
              last_result = ?,
              preserved_copy_id = COALESCE(?, preserved_copy_id),
              resolved_at = ?,
              updated_at = ?
        WHERE server_url = ? AND entity_type = ? AND entity_id = ? AND status = 'open'`,
    )
    .run(
      params.action,
      params.result.slice(0, 300),
      params.preservedCopyId ?? null,
      now,
      now,
      params.serverUrl,
      params.entityType,
      params.entityId,
    );
  return res.changes;
}

export function markQuarantineResolvedByIdInTx(params: {
  id: string;
  action: string;
  result: string;
  preservedCopyId?: string | null;
}): boolean {
  if (!hasQuarantineTable()) return false;
  const now = Date.now();
  const res = sqlite
    .prepare(
      `UPDATE sync_quarantine_items
          SET status = 'resolved',
              last_action = ?,
              last_result = ?,
              preserved_copy_id = COALESCE(?, preserved_copy_id),
              resolved_at = ?,
              updated_at = ?
        WHERE id = ?`,
    )
    .run(params.action, params.result.slice(0, 300), params.preservedCopyId ?? null, now, now, params.id);
  return res.changes > 0;
}

export function recordQuarantineProgressInTx(params: {
  id: string;
  action: string;
  result: string;
  preservedCopyId?: string | null;
  localRevision?: number | null;
  localState?: string | null;
  localHash?: string | null;
  remoteRevision?: number | null;
  remoteState?: string | null;
  remoteHash?: string | null;
  remoteSnapshot?: Record<string, unknown> | null;
}): boolean {
  if (!hasQuarantineTable()) return false;
  const now = Date.now();
  const snapJson = params.remoteSnapshot ? JSON.stringify(params.remoteSnapshot) : null;
  const res = sqlite
    .prepare(
      `UPDATE sync_quarantine_items
          SET last_action = ?,
              last_result = ?,
              preserved_copy_id = COALESCE(?, preserved_copy_id),
              local_revision = COALESCE(?, local_revision),
              local_state = COALESCE(?, local_state),
              local_hash = COALESCE(?, local_hash),
              remote_revision = COALESCE(?, remote_revision),
              remote_state = COALESCE(?, remote_state),
              remote_hash = COALESCE(?, remote_hash),
              remote_snapshot_json = COALESCE(?, remote_snapshot_json),
              updated_at = ?
        WHERE id = ?`,
    )
    .run(
      params.action,
      params.result.slice(0, 300),
      params.preservedCopyId ?? null,
      params.localRevision ?? null,
      params.localState ?? null,
      params.localHash ?? null,
      params.remoteRevision ?? null,
      params.remoteState ?? null,
      params.remoteHash ?? null,
      snapJson,
      now,
      params.id,
    );
  return res.changes > 0;
}

export function clearQuarantineForServer(serverUrl: string | null): void {
  if (!hasQuarantineTable()) return;
  if (serverUrl) {
    sqlite.prepare('DELETE FROM sync_quarantine_items WHERE server_url = ?').run(serverUrl);
  } else {
    sqlite.prepare('DELETE FROM sync_quarantine_items').run();
  }
}

export function availableActionsForQuarantine(item: SyncQuarantineRecord): SyncQuarantineAction[] {
  if (item.status !== 'open') return [];
  if (item.direction === 'push') {
    return ['preserve_copy', 'apply_via_two_step', 'adopt_remote', 'revalidate_retry'];
  }
  return ['preserve_copy', 'apply_via_two_step', 'keep_local_preserve_remote', 'revalidate_retry'];
}

export function toQuarantinePublicItem(
  item: SyncQuarantineRecord,
  title: string,
): SyncQuarantinePublicItem {
  return {
    id: item.id,
    direction: item.direction,
    entityType: item.entityType,
    entityId: item.entityId,
    title,
    reasonCode: item.reasonCode,
    reason: item.reason,
    status: item.status,
    localRevision: item.localRevision,
    localState: item.localState,
    localHash: item.localHash,
    remoteRevision: item.remoteRevision,
    remoteState: item.remoteState,
    remoteHash: item.remoteHash,
    baseRevision: item.baseRevision,
    windowSeq: item.windowSeq,
    coveredSourceSeq: item.coveredSourceSeq,
    preservedCopyId: item.preservedCopyId,
    attemptCount: item.attemptCount,
    lastAction: item.lastAction,
    lastResult: item.lastResult,
    availableActions: availableActionsForQuarantine(item),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    resolvedAt: item.resolvedAt,
  };
}
