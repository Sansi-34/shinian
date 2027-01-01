/**
 * SHINIAN-ARCH-001I.1 · 同步基线表、实时脏集查询与冲突副本持久化（db 层）。
 *
 * 职责边界：
 *  1. 维护 `sync_entity_baselines` 表（仅存版本与单向 SHA-256 哈希，绝不存正文）；
 *  2. 在 SQLite 写事务内实时查询未推送的 `sync_changelog` 脏集与本地基准版本；
 *  3. 在 `sync_apply_guard = 0` 下幂等写入 `[同步冲突副本]` 与 `sync_conflicts`；
 *  4. 严格只读查询 `attempts`，绝不直接写入 `attempts`（所有实践写入统一经 `attemptWrites.ts`）。
 */

import { createHash } from 'node:crypto';
import { sqlite } from './db';
import {
  SYNC_ENTITY_KINDS,
  buildConflictCopyDocument,
  hashSyncRow,
  type ConflictCopyKind,
  type DirtyLocalSnapshot,
  type EntityBaselineSnapshot,
  type RemoteChangelogSummary,
  type SyncEntityKind,
} from '../core/syncEchoPolicy';
import type { SentPushSnapshotMeta } from '../core/syncQuarantinePolicy';
import {
  readOpenQuarantineMaps,
  type SyncQuarantineRecord,
} from './syncQuarantine';

export function hasBaselineTable(): boolean {
  const row = sqlite
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_entity_baselines' LIMIT 1")
    .get();
  return Boolean(row);
}

export function readEntityBaseline(
  serverUrl: string,
  entityType: SyncEntityKind,
  entityId: string,
): EntityBaselineSnapshot | null {
  if (!hasBaselineTable()) return null;
  const row = sqlite
    .prepare(
      `SELECT server_url, entity_type, entity_id,
              acked_op, acked_revision, acked_hash, acked_local_seq, acked_at,
              pending_push_op, pending_push_revision, pending_push_hash, pending_push_seq, pending_push_at
         FROM sync_entity_baselines
        WHERE server_url = ? AND entity_type = ? AND entity_id = ?
        LIMIT 1`,
    )
    .get(serverUrl, entityType, entityId) as
    | {
        server_url: string;
        entity_type: SyncEntityKind;
        entity_id: string;
        acked_op: 'upsert' | 'delete' | null;
        acked_revision: number | null;
        acked_hash: string | null;
        acked_local_seq: number | null;
        acked_at: number | null;
        pending_push_op: 'upsert' | 'delete' | null;
        pending_push_revision: number | null;
        pending_push_hash: string | null;
        pending_push_seq: number | null;
        pending_push_at: number | null;
      }
    | undefined;
  if (!row) return null;
  return {
    serverUrl: row.server_url,
    entityType: row.entity_type,
    entityId: row.entity_id,
    ackedOp: row.acked_op,
    ackedRevision: row.acked_revision,
    ackedHash: row.acked_hash,
    ackedLocalSeq: row.acked_local_seq,
    ackedAt: row.acked_at,
    pendingPushOp: row.pending_push_op,
    pendingPushRevision: row.pending_push_revision,
    pendingPushHash: row.pending_push_hash,
    pendingPushSeq: row.pending_push_seq,
    pendingPushAt: row.pending_push_at,
  };
}

export function recordAckedBaseline(params: {
  serverUrl: string;
  entityType: SyncEntityKind;
  entityId: string;
  op: 'upsert' | 'delete';
  revision: number;
  hash: string | null;
  localSeq: number;
  clearPending?: boolean;
}): void {
  if (!hasBaselineTable()) return;
  const now = Date.now();
  if (params.clearPending !== false) {
    sqlite
      .prepare(
        `INSERT INTO sync_entity_baselines (
           server_url, entity_type, entity_id,
           acked_op, acked_revision, acked_hash, acked_local_seq, acked_at,
           pending_push_op, pending_push_revision, pending_push_hash, pending_push_seq, pending_push_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL)
         ON CONFLICT(server_url, entity_type, entity_id) DO UPDATE SET
           acked_op = excluded.acked_op,
           acked_revision = excluded.acked_revision,
           acked_hash = excluded.acked_hash,
           acked_local_seq = excluded.acked_local_seq,
           acked_at = excluded.acked_at,
           pending_push_op = NULL,
           pending_push_revision = NULL,
           pending_push_hash = NULL,
           pending_push_seq = NULL,
           pending_push_at = NULL`,
      )
      .run(
        params.serverUrl,
        params.entityType,
        params.entityId,
        params.op,
        params.revision,
        params.hash,
        params.localSeq,
        now,
      );
    return;
  }

  sqlite
    .prepare(
      `INSERT INTO sync_entity_baselines (
         server_url, entity_type, entity_id,
         acked_op, acked_revision, acked_hash, acked_local_seq, acked_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(server_url, entity_type, entity_id) DO UPDATE SET
         acked_op = excluded.acked_op,
         acked_revision = excluded.acked_revision,
         acked_hash = excluded.acked_hash,
         acked_local_seq = excluded.acked_local_seq,
         acked_at = excluded.acked_at`,
    )
    .run(
      params.serverUrl,
      params.entityType,
      params.entityId,
      params.op,
      params.revision,
      params.hash,
      params.localSeq,
      now,
    );
}

export function recordPendingPushBatch(
  serverUrl: string,
  entries: ReadonlyArray<{
    entityType: SyncEntityKind;
    entityId: string;
    op: 'upsert' | 'delete';
    revision: number;
    hash: string | null;
    seq: number;
  }>,
): void {
  if (!hasBaselineTable() || entries.length === 0) return;
  const now = Date.now();
  const stmt = sqlite.prepare(
    `INSERT INTO sync_entity_baselines (
       server_url, entity_type, entity_id,
       pending_push_op, pending_push_revision, pending_push_hash, pending_push_seq, pending_push_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(server_url, entity_type, entity_id) DO UPDATE SET
       pending_push_op = excluded.pending_push_op,
       pending_push_revision = excluded.pending_push_revision,
       pending_push_hash = excluded.pending_push_hash,
       pending_push_seq = excluded.pending_push_seq,
       pending_push_at = excluded.pending_push_at`,
  );
  sqlite.transaction(() => {
    for (const e of entries) {
      stmt.run(serverUrl, e.entityType, e.entityId, e.op, e.revision, e.hash, e.seq, now);
    }
  })();
}

export function clearPendingPush(serverUrl: string, entityType: SyncEntityKind, entityId: string): void {
  if (!hasBaselineTable()) return;
  sqlite
    .prepare(
      `UPDATE sync_entity_baselines
          SET pending_push_op = NULL,
              pending_push_revision = NULL,
              pending_push_hash = NULL,
              pending_push_seq = NULL,
              pending_push_at = NULL
        WHERE server_url = ? AND entity_type = ? AND entity_id = ?`,
    )
    .run(serverUrl, entityType, entityId);
}

export function clearBaselinesForServer(serverUrl: string | null): void {
  if (!hasBaselineTable()) return;
  if (serverUrl) {
    sqlite.prepare('DELETE FROM sync_entity_baselines WHERE server_url = ?').run(serverUrl);
  } else {
    sqlite.prepare('DELETE FROM sync_entity_baselines').run();
  }
}

export function persistPulledCursor(cursor: number): void {
  sqlite
    .prepare("UPDATE sync_remote_state SET last_pulled_seq = ?, updated_at = ? WHERE id = 'default'")
    .run(cursor, Date.now());
}

export function persistSyncRunState(params: {
  lastPulledSeq: number;
  lastPushedSeq: number;
  status: string;
  message: string;
  pullCount: number;
  pushCount: number;
}): void {
  const now = Date.now();
  sqlite
    .prepare(
      `UPDATE sync_remote_state
          SET last_pulled_seq = ?, last_pushed_seq = ?, last_sync_at = ?,
              last_sync_status = ?, last_sync_message = ?,
              last_pull_count = ?, last_push_count = ?, updated_at = ?
        WHERE id = 'default'`,
    )
    .run(
      params.lastPulledSeq,
      params.lastPushedSeq,
      now,
      params.status,
      params.message,
      params.pullCount,
      params.pushCount,
      now,
    );
}

/** 在服务端 Push 事务内查询某实体的最新变更日志，并检测 `sync_changelog` 是否曾被压缩清理。 */
export function readRemoteEntityChangelogStatus(
  entityType: SyncEntityKind,
  entityId: string,
): { latestLog: RemoteChangelogSummary | null; changelogCompacted: boolean } {
  const row = sqlite
    .prepare(
      `SELECT seq, op, entity_revision, updated_at
         FROM sync_changelog
        WHERE entity_type = ? AND entity_id = ?
        ORDER BY seq DESC
        LIMIT 1`,
    )
    .get(entityType, entityId) as
    | { seq: number; op: 'upsert' | 'delete'; entity_revision: number; updated_at: number }
    | undefined;
  if (row) {
    return {
      latestLog: {
        seq: row.seq,
        op: row.op,
        revision: Number(row.entity_revision) || 1,
        updatedAt: row.updated_at,
      },
      changelogCompacted: false,
    };
  }
  const hasSeqTable = Boolean(
    sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence' LIMIT 1").get(),
  );
  if (!hasSeqTable) return { latestLog: null, changelogCompacted: false };
  const seqRow = sqlite
    .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'sync_changelog' LIMIT 1")
    .get() as { seq: number } | undefined;
  const allocatedSeq = seqRow?.seq ?? 0;
  if (allocatedSeq <= 0) return { latestLog: null, changelogCompacted: false };
  const stats = sqlite
    .prepare('SELECT COUNT(*) AS cnt, MIN(seq) AS minSeq FROM sync_changelog')
    .get() as { cnt: number; minSeq: number | null };
  const compacted =
    stats.cnt === 0
    || (stats.minSeq !== null && stats.minSeq > 1)
    || stats.cnt < allocatedSeq;
  return { latestLog: null, changelogCompacted: compacted };
}

export function readDirtyLocalMap(afterSeq: number): Map<string, DirtyLocalSnapshot> {
  const rows = sqlite
    .prepare(
      `SELECT seq, entity_type, entity_id, op, entity_revision
         FROM sync_changelog
        WHERE seq > ?
        ORDER BY seq ASC`,
    )
    .all(afterSeq) as Array<{
    seq: number;
    entity_type: string;
    entity_id: string;
    op: 'upsert' | 'delete';
    entity_revision: number;
  }>;

  const dirty = new Map<string, DirtyLocalSnapshot>();
  for (const r of rows) {
    if (!(SYNC_ENTITY_KINDS as readonly string[]).includes(r.entity_type)) continue;
    const entityType = r.entity_type as SyncEntityKind;
    const key = `${entityType}:${r.entity_id}`;
    const prev = dirty.get(key);
    const rev = Number(r.entity_revision) || 1;
    dirty.set(key, {
      entityType,
      entityId: r.entity_id,
      latestOp: r.op,
      maxSeq: r.seq,
      firstRevision: prev ? prev.firstRevision : rev,
      latestRevision: rev,
    });
  }
  return dirty;
}

export function getLatestLocalSeqForEntity(entityType: SyncEntityKind, entityId: string): number {
  const row = sqlite
    .prepare('SELECT COALESCE(MAX(seq), 0) AS s FROM sync_changelog WHERE entity_type = ? AND entity_id = ?')
    .get(entityType, entityId) as { s: number } | undefined;
  return row?.s ?? 0;
}

export function resolveLocalBaseForPush(params: {
  serverUrl: string;
  entityType: SyncEntityKind;
  entityId: string;
  firstDirtyRevision: number;
  lastPushedSeq: number;
  lastPulledSeq: number;
}): { baseRevision: number; baseHash: string | null } {
  const baseline = readEntityBaseline(params.serverUrl, params.entityType, params.entityId);
  if (baseline?.ackedOp === 'upsert' && baseline.ackedRevision !== null) {
    return { baseRevision: baseline.ackedRevision, baseHash: baseline.ackedHash };
  }
  if (baseline?.ackedOp === 'delete') {
    return { baseRevision: 0, baseHash: null };
  }

  const prevPushed = sqlite
    .prepare(
      `SELECT op, entity_revision
         FROM sync_changelog
        WHERE entity_type = ? AND entity_id = ? AND seq <= ?
        ORDER BY seq DESC
        LIMIT 1`,
    )
    .get(params.entityType, params.entityId, params.lastPushedSeq) as
    | { op: 'upsert' | 'delete'; entity_revision: number }
    | undefined;
  if (prevPushed) {
    return prevPushed.op === 'delete'
      ? { baseRevision: 0, baseHash: null }
      : { baseRevision: Number(prevPushed.entity_revision) || 1, baseHash: null };
  }
  if (params.lastPulledSeq === 0 && params.lastPushedSeq === 0) {
    return { baseRevision: 0, baseHash: null };
  }
  return { baseRevision: Math.max(0, params.firstDirtyRevision - 1), baseHash: null };
}

/** 在删除父 capture 前，只读扫描其下仍有未推送编辑（含已隔离未确认本地修改）的子实践，防止级联删除静默丢失备注。 */
export function findDirtyChildAttemptsForCapture(
  captureId: string,
  dirtyMap: ReadonlyMap<string, DirtyLocalSnapshot>,
  alreadyCapturedIds: ReadonlySet<string>,
  openPushQuarantines?: ReadonlyMap<string, SyncQuarantineRecord>,
): Record<string, unknown>[] {
  const children = sqlite
    .prepare('SELECT * FROM attempts WHERE capture_id = ?')
    .all(captureId) as Record<string, unknown>[];
  const out: Record<string, unknown>[] = [];
  for (const child of children) {
    const id = String(child.id ?? '');
    if (!id || alreadyCapturedIds.has(id)) continue;
    const key = `attempt:${id}`;
    const dirty = dirtyMap.get(key);
    if ((dirty && dirty.latestOp === 'upsert') || openPushQuarantines?.has(key)) out.push(child);
  }
  return out;
}

/** 幂等保存用户可追踪的冲突副本与 sync_conflicts 记录（在 sync_apply_guard = 0 下调用）。 */
export function saveConflictCopyRecord(params: {
  entityType: SyncEntityKind;
  entityId: string;
  localData: Record<string, unknown>;
  localRevision: number;
  remoteRevision: number;
  reason: string;
  skipCopy?: boolean;
  conflictKind?: ConflictCopyKind;
}): { conflictId: string; copyId: string | null; created: boolean } {
  const now = Date.now();
  const built = buildConflictCopyDocument(params);
  let summary = built.summary;

  const contentHash = createHash('sha256')
    .update(built.copyBody ?? `${params.reason}|${params.localRevision}|${params.remoteRevision}`)
    .digest('hex');
  const seed = createHash('sha256')
    .update([
      params.entityType,
      params.entityId,
      String(params.localRevision),
      String(params.remoteRevision),
      contentHash.slice(0, 24),
    ].join('|'))
    .digest('hex');
  const conflictId = `cnf_${seed.slice(0, 18)}`;
  const copyId = built.copyBody ? `cap-conflict-${seed.slice(0, 16)}` : null;

  const existing = sqlite
    .prepare('SELECT id, conflict_copy_id FROM sync_conflicts WHERE id = ? LIMIT 1')
    .get(conflictId) as { id: string; conflict_copy_id: string | null } | undefined;
  if (existing) return { conflictId, copyId: existing.conflict_copy_id, created: false };

  if (copyId && built.copyBody) {
    const copyExists = sqlite.prepare('SELECT 1 FROM captures WHERE id = ? LIMIT 1').get(copyId);
    if (!copyExists) {
      sqlite
        .prepare(
          `INSERT INTO captures (id, raw_text, kind, revision, archived_at, created_at, updated_at)
           VALUES (?, ?, 'thought', 1, NULL, ?, ?)`,
        )
        .run(copyId, built.copyBody, now, now);
    }
    summary = `${summary} ${copyId}`;
  }

  sqlite
    .prepare(
      `INSERT INTO sync_conflicts
         (id, entity_type, entity_id, conflict_copy_id, local_revision, remote_revision, summary, resolved, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    )
    .run(
      conflictId,
      params.entityType,
      params.entityId,
      copyId,
      params.localRevision,
      params.remoteRevision,
      summary.slice(0, 300),
      now,
    );

  return { conflictId, copyId, created: true };
}

export interface DeferredBaselineWrite {
  readonly serverUrl: string;
  readonly entityType: SyncEntityKind;
  readonly entityId: string;
  readonly op: 'upsert' | 'delete';
  readonly revision: number;
  readonly hash: string | null;
  readonly localSeq: number;
}

export interface PendingPushEntry extends SentPushSnapshotMeta {
  readonly seq: number;
  readonly snapshot: Record<string, unknown> | null;
}

export function settleRejectedPushBaselines(
  serverUrl: string,
  sentEntries: ReadonlyMap<string, PendingPushEntry>,
  rejectedKeys: ReadonlySet<string>,
  conflictKeys: ReadonlySet<string>,
): void {
  sqlite.transaction(() => {
    for (const [key, entry] of sentEntries.entries()) {
      if (rejectedKeys.has(key)) {
        clearPendingPush(serverUrl, entry.entityType, entry.entityId);
      } else if (!conflictKeys.has(key)) {
        recordAckedBaseline({
          serverUrl,
          entityType: entry.entityType,
          entityId: entry.entityId,
          op: entry.op,
          revision: entry.revision,
          hash: entry.hash,
          localSeq: entry.coveredSeq,
        });
      }
    }
  })();
}

export function settleAckedPushBaselinesInTx(
  serverUrl: string,
  sentEntries: ReadonlyMap<string, PendingPushEntry>,
  ackedKeys: Iterable<string>,
): void {
  for (const key of ackedKeys) {
    const entry = sentEntries.get(key);
    if (!entry) continue;
    recordAckedBaseline({
      serverUrl,
      entityType: entry.entityType,
      entityId: entry.entityId,
      op: entry.op,
      revision: entry.revision,
      hash: entry.hash,
      localSeq: entry.coveredSeq,
    });
  }
}

export function settleAckedPushBaselines(
  serverUrl: string,
  sentEntries: ReadonlyMap<string, PendingPushEntry>,
  conflictKeys: ReadonlySet<string>,
): void {
  const ackedKeys = [...sentEntries.keys()].filter((k) => !conflictKeys.has(k));
  sqlite.transaction(() => {
    settleAckedPushBaselinesInTx(serverUrl, sentEntries, ackedKeys);
  })();
}

export interface CollectedPushBatch<TChange> {
  readonly nextPushedSeq: number;
  readonly rawWindowRows: Array<{ seq: number; entityType: string; entityId: string }>;
  readonly rawRowCount: number;
  readonly pushChanges: TChange[];
  readonly sentEntries: Map<string, PendingPushEntry>;
}

export function collectPushBatch<TChange>(params: {
  serverUrl: string;
  lastPushedSeq: number;
  lastPulledSeq: number;
  pulledResolvedSeq: ReadonlyMap<string, number>;
  columnsOf: (entityType: SyncEntityKind) => readonly string[];
  updatedColOf: (entityType: SyncEntityKind) => string;
  getRevision: (entityType: SyncEntityKind, row: Record<string, unknown>) => number;
  readRow: (entityType: SyncEntityKind, entityId: string) => Record<string, unknown> | null;
  makeChange: (change: {
    entityType: SyncEntityKind;
    entityId: string;
    op: 'upsert' | 'delete';
    baseRevision: number;
    baseHash: string | null;
    revision: number;
    updatedAt: number;
    data: Record<string, unknown> | null;
  }) => TChange;
}): CollectedPushBatch<TChange> | null {
  // 单一致性快照事务：保证 500 条日志窗口、实时行快照与 coveredSeq/dirtyLogCount 来自同一时间点，杜绝跨页 TOCTOU 错位。
  const collectTx = sqlite.transaction((): CollectedPushBatch<TChange> | null => {
    const localPendingRows = sqlite
      .prepare(
        `SELECT seq, entity_type, entity_id, op, entity_revision, updated_at
           FROM sync_changelog
          WHERE seq > ?
          ORDER BY seq ASC
          LIMIT 500`,
      )
      .all(params.lastPushedSeq) as Array<{
      seq: number;
      entity_type: string;
      entity_id: string;
      op: 'upsert' | 'delete';
      entity_revision: number;
      updated_at: number;
    }>;
    if (localPendingRows.length === 0) return null;

    const nextPushedSeq = localPendingRows[localPendingRows.length - 1]!.seq;
    const rawWindowRows = localPendingRows.map((r) => ({
      seq: r.seq,
      entityType: r.entity_type,
      entityId: r.entity_id,
    }));
    const { pushByKey: openPushQuarantines } = readOpenQuarantineMaps(params.serverUrl);

    const collapsed = new Map<string, { row: (typeof localPendingRows)[number]; firstRevision: number }>();
    for (const r of localPendingRows) {
      if (!(SYNC_ENTITY_KINDS as readonly string[]).includes(r.entity_type)) continue;
      const key = `${r.entity_type}:${r.entity_id}`;
      const prev = collapsed.get(key);
      const rev = Number(r.entity_revision) || 1;
      collapsed.set(key, { row: r, firstRevision: prev ? prev.firstRevision : rev });
    }

    const pushChanges: TChange[] = [];
    const sentEntries = new Map<string, PendingPushEntry>();
    const countDirtyStmt = sqlite.prepare(
      'SELECT COUNT(*) AS cnt, COALESCE(MAX(seq), 0) AS maxSeq FROM sync_changelog WHERE entity_type = ? AND entity_id = ? AND seq > ?',
    );

    for (const [key, { row: r, firstRevision }] of collapsed.entries()) {
      const entityType = r.entity_type as SyncEntityKind;
      const entityMaxSeq = getLatestLocalSeqForEntity(entityType, r.entity_id);
      const coveredSeq = Math.max(r.seq, entityMaxSeq);

      const resolvedThrough = params.pulledResolvedSeq.get(key);
      if (resolvedThrough !== undefined && coveredSeq <= resolvedThrough) continue;

      const existingBaseline = readEntityBaseline(params.serverUrl, entityType, r.entity_id);
      const dirtyFloorSeq =
        existingBaseline?.ackedLocalSeq !== null && existingBaseline?.ackedLocalSeq !== undefined
          ? existingBaseline.ackedLocalSeq
          : params.lastPushedSeq;
      const dirtyStats = countDirtyStmt.get(entityType, r.entity_id, dirtyFloorSeq) as
        | { cnt: number; maxSeq: number }
        | undefined;
      const dirtyLogCount = dirtyStats?.cnt ?? 1;

      const base = resolveLocalBaseForPush({
        serverUrl: params.serverUrl,
        entityType,
        entityId: r.entity_id,
        firstDirtyRevision: firstRevision,
        lastPushedSeq: params.lastPushedSeq,
        lastPulledSeq: params.lastPulledSeq,
      });

      const live = r.op === 'delete' ? null : params.readRow(entityType, r.entity_id);
      if (r.op === 'delete' || !live) {
        if (
          existingBaseline?.ackedOp === 'delete'
          && existingBaseline.ackedLocalSeq !== null
          && existingBaseline.ackedLocalSeq >= coveredSeq
        ) {
          continue;
        }
        const rev = Number(r.entity_revision) || 1;
        sentEntries.set(key, {
          entityType,
          entityId: r.entity_id,
          op: 'delete',
          revision: rev,
          hash: null,
          seq: coveredSeq,
          windowSeq: r.seq,
          coveredSeq,
          baseRevision: base.baseRevision,
          baseHash: base.baseHash,
          dirtyLogCount,
          localState: null,
          snapshot: null,
        });
        pushChanges.push(params.makeChange({
          entityType,
          entityId: r.entity_id,
          op: 'delete',
          baseRevision: base.baseRevision,
          baseHash: base.baseHash,
          revision: rev,
          updatedAt: r.updated_at,
          data: null,
        }));
        continue;
      }

      const rev = params.getRevision(entityType, live);
      const liveHash = hashSyncRow(params.columnsOf(entityType), live);
      if (existingBaseline?.ackedOp === 'upsert' && existingBaseline.ackedHash === liveHash) continue;

      // 跨页及重复同步去重：若该实体当前版本已被持久化隔离且无更新修改，跳过不重复推送；
      // 一旦用户再次编辑或删除（liveHash 变化或 coveredSeq > coveredSourceSeq），自动放行重新评估。
      const openPush = openPushQuarantines.get(key);
      if (openPush && openPush.localHash === liveHash && coveredSeq <= openPush.coveredSourceSeq) {
        continue;
      }

      sentEntries.set(key, {
        entityType,
        entityId: r.entity_id,
        op: 'upsert',
        revision: rev,
        hash: liveHash,
        seq: coveredSeq,
        windowSeq: r.seq,
        coveredSeq,
        baseRevision: base.baseRevision,
        baseHash: base.baseHash,
        dirtyLogCount,
        localState: typeof live.state === 'string' ? live.state : null,
        snapshot: live,
      });
      pushChanges.push(params.makeChange({
        entityType,
        entityId: r.entity_id,
        op: 'upsert',
        baseRevision: base.baseRevision,
        baseHash: base.baseHash,
        revision: rev,
        updatedAt: Number(live[params.updatedColOf(entityType)]) || r.updated_at,
        data: live,
      }));
    }

    return {
      nextPushedSeq,
      rawWindowRows,
      rawRowCount: localPendingRows.length,
      pushChanges,
      sentEntries,
    };
  });

  return collectTx();
}
