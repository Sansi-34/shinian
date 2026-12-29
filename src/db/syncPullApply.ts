/**
 * SHINIAN-ARCH-001I.1.1 / I.2 · Pull 单页 guard=1 远端应用与折叠状态隔离协调器（db 层）。
 *
 * 职责边界：
 *  - 在外层单 SQLite 事务的 `sync_apply_guard = 1` 区间内应用本页远端变更；
 *  - 识别被本地 Push 隔离的未确认修改（即便 `last_pushed_seq` 已越过它），防旧回声或并发版静默覆盖；
 *  - 对可恢复的离线折叠状态不兼容精确分类并收集进 `deferredQuarantines`，允许同页无依赖合法项继续；
 *  - 终态复活（如 S06）、父归档、格式/枚举非法、单步非法直跳与必填父依赖未满足一律原样抛错整页回滚。
 */

import { InvalidAttemptTransitionError } from '../core/attemptState';
import {
  classifyDirtyPullUpsert,
  hashSyncRow,
  hasDiaryWriting,
  isScrubbedAiDiaryRow,
  isUnconfirmedAiDiary,
  type ConflictCopyKind,
  type DirtyLocalSnapshot,
  type EntityBaselineSnapshot,
  type SyncEntityKind,
} from '../core/syncEchoPolicy';
import { classifyPullTransitionFailure } from '../core/syncQuarantinePolicy';
import {
  findDirtyChildAttemptsForCapture,
  readDirtyLocalMap,
  readEntityBaseline,
  type DeferredBaselineWrite,
} from './syncBaselines';
import { readOpenQuarantineMaps, type UpsertQuarantineInput } from './syncQuarantine';

export interface PullPageApplyHooks<TChange> {
  readonly serverUrl: string;
  readonly lastPushedSeq: number;
  readonly changes: readonly TChange[];
  readonly columnsOf: (entityType: SyncEntityKind) => readonly string[];
  readonly getRevision: (entityType: SyncEntityKind, row: Record<string, unknown>) => number;
  readonly readRow: (entityType: SyncEntityKind, entityId: string) => Record<string, unknown> | null;
  readonly validateRow?: (
    entityType: SyncEntityKind,
    data: Record<string, unknown>,
    entityId: string,
  ) => { ok: true } | { ok: false; code: string; message: string };
  readonly upsertRow: (entityType: SyncEntityKind, data: Record<string, unknown>, entityId: string) => boolean;
  readonly deleteRow: (entityType: SyncEntityKind, entityId: string) => boolean;
  readonly findSameDayDiary: (
    data: Record<string, unknown>,
  ) => { id: string; lock_version: number; status: string; body_markdown: string; user_reflection: string } | null;
}

export interface DeferredQuarantineResolution {
  readonly serverUrl: string;
  readonly direction?: 'push' | 'pull';
  readonly entityType: SyncEntityKind;
  readonly entityId: string;
  readonly action: string;
  readonly result: string;
}

export interface PullPageApplyOutcome {
  readonly pulled: number;
  readonly deferredCopies: Array<{
    entityType: SyncEntityKind;
    entityId: string;
    localData: Record<string, unknown>;
    localRevision: number;
    remoteRevision: number;
    reason: string;
    conflictKind?: ConflictCopyKind;
  }>;
  readonly deferredConflictOnly: Array<{
    entityType: SyncEntityKind;
    entityId: string;
    localRevision: number;
    remoteRevision: number;
    reason: string;
  }>;
  readonly deferredDiaryBusinessKey: Array<{
    incoming: Record<string, unknown>;
    existing: { id: string; lock_version: number; status: string; body_markdown: string; user_reflection: string };
  }>;
  readonly deferredBaselines: DeferredBaselineWrite[];
  readonly deferredQuarantines: UpsertQuarantineInput[];
  readonly deferredResolvedQuarantines: DeferredQuarantineResolution[];
  readonly resolvedSeqEntries: Array<[string, number]>;
}

export function applyPullPageInGuard<
  TChange extends {
    seq: number;
    coveredSeq?: number;
    entityType: SyncEntityKind;
    entityId: string;
    op: 'upsert' | 'delete';
    revision: number;
    data: Record<string, unknown> | null;
  },
>(hooks: PullPageApplyHooks<TChange>): PullPageApplyOutcome {
  const dirtyMap = readDirtyLocalMap(hooks.lastPushedSeq);
  const { pushByKey: openPushQuarantines, pullByKey: openPullQuarantines } = readOpenQuarantineMaps(hooks.serverUrl);
  const capturedDeleteAttemptIds = new Set<string>();
  const deferredCopies: PullPageApplyOutcome['deferredCopies'] = [];
  const deferredConflictOnly: PullPageApplyOutcome['deferredConflictOnly'] = [];
  const deferredDiaryBusinessKey: PullPageApplyOutcome['deferredDiaryBusinessKey'] = [];
  const deferredBaselines: DeferredBaselineWrite[] = [];
  const deferredQuarantines: UpsertQuarantineInput[] = [];
  const deferredResolvedQuarantines: DeferredQuarantineResolution[] = [];
  const resolvedSeqEntries: Array<[string, number]> = [];
  let pagePulled = 0;

  const tryApplyUpsert = (
    item: TChange,
    localRow: Record<string, unknown> | null,
    localHash: string | null,
    remoteHash: string,
    baseline: EntityBaselineSnapshot | null,
  ): 'applied' | 'quarantined' => {
    try {
      const ok = hooks.upsertRow(item.entityType, item.data!, item.entityId);
      if (!ok) {
        throw new Error(
          `拉取 ${item.entityType}:${item.entityId} 失败：必填父依赖未满足，保留拉取游标等待依赖到达。`,
        );
      }
      return 'applied';
    } catch (error) {
      if (!(error instanceof InvalidAttemptTransitionError)) throw error;
      const localRev = localRow ? hooks.getRevision(item.entityType, localRow) : 0;
      const cls = classifyPullTransitionFailure({
        entityType: item.entityType,
        transitionCode: error.code,
        fromState: error.fromState,
        toState: error.toState,
        localRevision: localRev,
        remoteRevision: item.revision,
        baseRevision: baseline?.ackedOp === 'upsert' ? baseline.ackedRevision : null,
      });
      if (cls.kind !== 'quarantine') throw error;
      deferredQuarantines.push({
        serverUrl: hooks.serverUrl,
        direction: 'pull',
        entityType: item.entityType,
        entityId: item.entityId,
        reasonCode: cls.reasonCode,
        reason: cls.reason,
        localRevision: localRev > 0 ? localRev : null,
        localState: localRow && typeof localRow.state === 'string' ? localRow.state : null,
        localHash,
        remoteRevision: item.revision,
        remoteState: typeof item.data?.state === 'string' ? item.data.state : null,
        remoteHash,
        remoteSnapshot: item.data,
        baseRevision: baseline?.ackedOp === 'upsert' ? baseline.ackedRevision : (localRev > 0 ? localRev : null),
        baseHash: baseline?.ackedOp === 'upsert' ? baseline.ackedHash : localHash,
        windowSeq: item.seq,
        coveredSourceSeq: Math.max(item.seq, item.coveredSeq ?? item.seq),
      });
      return 'quarantined';
    }
  };

  for (const item of hooks.changes) {
    const key = `${item.entityType}:${item.entityId}`;
    const dirty = dirtyMap.get(key);
    const openPush = openPushQuarantines.get(key);
    const openPull = openPullQuarantines.get(key);

    if (item.op === 'delete') {
      const localRow = hooks.readRow(item.entityType, item.entityId);
      if (item.entityType === 'capture') {
        for (const child of findDirtyChildAttemptsForCapture(
          item.entityId,
          dirtyMap,
          capturedDeleteAttemptIds,
          openPushQuarantines,
        )) {
          const childId = String(child.id ?? '');
          capturedDeleteAttemptIds.add(childId);
          deferredCopies.push({
            entityType: 'attempt',
            entityId: childId,
            localData: child,
            localRevision: hooks.getRevision('attempt', child),
            remoteRevision: 0,
            reason: '远端删除了所属父念头并级联删除该实践，但本机存在未推送的实践编辑，已先保全本地副本。',
            conflictKind: 'remote-deleted',
          });
          const childDirty = dirtyMap.get(`attempt:${childId}`);
          if (childDirty) resolvedSeqEntries.push([`attempt:${childId}`, childDirty.maxSeq]);
          if (openPushQuarantines.has(`attempt:${childId}`) || openPullQuarantines.has(`attempt:${childId}`)) {
            deferredResolvedQuarantines.push({
              serverUrl: hooks.serverUrl,
              entityType: 'attempt',
              entityId: childId,
              action: 'auto_remote_parent_deleted',
              result: '远端删除了所属父念头，已先保全本地实践副本并结束隔离。',
            });
          }
        }
      }

      const hasQuarantinedLocalEdit = Boolean(openPush && localRow);
      if (localRow) {
        if (item.entityType === 'diary') {
          if (hasDiaryWriting(localRow)) {
            deferredCopies.push({
              entityType: 'diary',
              entityId: item.entityId,
              localData: localRow,
              localRevision: hooks.getRevision('diary', localRow),
              remoteRevision: 0,
              reason:
                '远端删除了这条成长日记，但本机版本包含用户已确认的正文或手写反思，'
                + '为避免「一次删除销毁写作成果」，已先另存为冲突副本。',
              conflictKind: 'remote-deleted',
            });
          }
        } else if (dirty?.latestOp === 'upsert' || hasQuarantinedLocalEdit) {
          if (item.entityType !== 'attempt' || !capturedDeleteAttemptIds.has(item.entityId)) {
            if (item.entityType === 'attempt') capturedDeleteAttemptIds.add(item.entityId);
            deferredCopies.push({
              entityType: item.entityType,
              entityId: item.entityId,
              localData: localRow,
              localRevision: hooks.getRevision(item.entityType, localRow),
              remoteRevision: 0,
              reason: '远端删除了该记录，但本机存在尚未推送的本地修改，已保全本地版本避免静默丢失。',
              conflictKind: 'remote-deleted',
            });
          }
        }
      }

      if (hooks.deleteRow(item.entityType, item.entityId)) pagePulled += 1;
      deferredBaselines.push({
        serverUrl: hooks.serverUrl,
        entityType: item.entityType,
        entityId: item.entityId,
        op: 'delete',
        revision: item.revision,
        hash: null,
        localSeq: dirty?.maxSeq ?? hooks.lastPushedSeq,
      });
      if (dirty) resolvedSeqEntries.push([key, dirty.maxSeq]);
      if (openPush || openPull) {
        deferredResolvedQuarantines.push({
          serverUrl: hooks.serverUrl,
          entityType: item.entityType,
          entityId: item.entityId,
          action: 'auto_remote_deleted',
          result: '远端已删除该记录，已按删除墓碑语义收敛并结束隔离。',
        });
      }
      continue;
    }

    if (!item.data) continue;
    if (hooks.validateRow) {
      const check = hooks.validateRow(item.entityType, item.data, item.entityId);
      if (!check.ok) {
        throw new Error(`拉取 ${item.entityType}:${item.entityId} 行校验失败 [${check.code}]：${check.message}`);
      }
    }

    const cols = hooks.columnsOf(item.entityType);
    const remoteHash = hashSyncRow(cols, item.data);
    const localRow = hooks.readRow(item.entityType, item.entityId);
    const localHash = localRow ? hashSyncRow(cols, localRow) : null;
    const baseline = readEntityBaseline(hooks.serverUrl, item.entityType, item.entityId);

    // 本地游标越过后，处于 open 的 Push 隔离记录依然属于“未确认本地修改”，后续 Pull 绝不能用旧回声或并发版静默覆盖。
    const effectiveDirty: DirtyLocalSnapshot | undefined = dirty ?? (
      openPush && localRow && (baseline?.ackedOp !== 'upsert' || baseline.ackedHash !== localHash)
        ? {
            entityType: item.entityType,
            entityId: item.entityId,
            latestOp: 'upsert',
            maxSeq: Math.max(openPush.coveredSourceSeq, hooks.lastPushedSeq),
            firstRevision: openPush.localRevision ?? hooks.getRevision(item.entityType, localRow),
            latestRevision: hooks.getRevision(item.entityType, localRow),
          }
        : undefined
    );

    if (effectiveDirty) {
      const decision = classifyDirtyPullUpsert({
        entityType: item.entityType,
        localRow,
        localHash,
        remoteData: item.data,
        remoteRevision: item.revision,
        remoteHash,
        dirty: effectiveDirty,
        baseline,
      });

      if (decision.kind === 'privacy-preserve-scrubbed') continue;
      if (decision.kind === 'converged') {
        deferredBaselines.push({
          serverUrl: hooks.serverUrl,
          entityType: item.entityType,
          entityId: item.entityId,
          op: 'upsert',
          revision: item.revision,
          hash: remoteHash,
          localSeq: effectiveDirty.maxSeq,
        });
        if (dirty) resolvedSeqEntries.push([key, dirty.maxSeq]);
        if (openPush || openPull) {
          deferredResolvedQuarantines.push({
            serverUrl: hooks.serverUrl,
            entityType: item.entityType,
            entityId: item.entityId,
            action: 'auto_converged',
            result: '双端内容与状态已完全一致，自动收敛并结束隔离。',
          });
        }
        continue;
      }
      if (decision.kind === 'self-echo') {
        if (decision.promotedFromPending) {
          deferredBaselines.push({
            serverUrl: hooks.serverUrl,
            entityType: item.entityType,
            entityId: item.entityId,
            op: 'upsert',
            revision: item.revision,
            hash: remoteHash,
            localSeq: baseline?.pendingPushSeq ?? hooks.lastPushedSeq,
          });
        }
        continue;
      }

      if (item.entityType === 'diary') {
        const sameDay = hooks.findSameDayDiary(item.data);
        if (sameDay !== null && sameDay.id !== item.entityId) {
          deferredDiaryBusinessKey.push({ incoming: item.data, existing: sameDay });
          if (dirty) resolvedSeqEntries.push([key, dirty.maxSeq]);
          continue;
        }
      }

      const appliedStatus = tryApplyUpsert(item, localRow, localHash, remoteHash, baseline);
      if (appliedStatus === 'applied') {
        pagePulled += 1;
        deferredBaselines.push({
          serverUrl: hooks.serverUrl,
          entityType: item.entityType,
          entityId: item.entityId,
          op: 'upsert',
          revision: item.revision,
          hash: remoteHash,
          localSeq: effectiveDirty.maxSeq,
        });
        if (decision.kind === 'remote-over-local-delete') {
          deferredConflictOnly.push({
            entityType: item.entityType,
            entityId: item.entityId,
            localRevision: effectiveDirty.latestRevision,
            remoteRevision: item.revision,
            reason: decision.reason,
          });
        } else if (localRow) {
          deferredCopies.push({
            entityType: item.entityType,
            entityId: item.entityId,
            localData: localRow,
            localRevision: hooks.getRevision(item.entityType, localRow),
            remoteRevision: item.revision,
            reason: decision.reason,
          });
        }
        if (dirty) resolvedSeqEntries.push([key, dirty.maxSeq]);
        if (openPush || openPull) {
          deferredResolvedQuarantines.push({
            serverUrl: hooks.serverUrl,
            entityType: item.entityType,
            entityId: item.entityId,
            action: 'auto_conflict_preserved',
            result: '拉取到远端并发新版，已保全本地版本为冲突副本并对齐远端版本。',
          });
        }
      }
      continue;
    }

    if (item.entityType === 'diary' && isScrubbedAiDiaryRow(localRow) && isUnconfirmedAiDiary(item.data)) {
      continue;
    }
    if (localRow !== null && localHash === remoteHash) {
      deferredBaselines.push({
        serverUrl: hooks.serverUrl,
        entityType: item.entityType,
        entityId: item.entityId,
        op: 'upsert',
        revision: item.revision,
        hash: remoteHash,
        localSeq: hooks.lastPushedSeq,
      });
      if (openPull || openPush) {
        deferredResolvedQuarantines.push({
          serverUrl: hooks.serverUrl,
          entityType: item.entityType,
          entityId: item.entityId,
          action: 'auto_converged',
          result: '拉取快照与本机已一致，自动结束隔离。',
        });
      }
      continue;
    }
    // 跨页去重（如 pull-200-201 第 2 页再次拉到已隔离的同一远端快照）：幂等跳过，绝不污染 acked 基线
    if (openPull && openPull.remoteHash === remoteHash && openPull.localHash === localHash) {
      deferredQuarantines.push({
        serverUrl: hooks.serverUrl,
        direction: 'pull',
        entityType: item.entityType,
        entityId: item.entityId,
        reasonCode: openPull.reasonCode,
        reason: openPull.reason,
        localRevision: openPull.localRevision,
        localState: openPull.localState,
        localHash: openPull.localHash,
        remoteRevision: openPull.remoteRevision,
        remoteState: openPull.remoteState,
        remoteHash: openPull.remoteHash,
        remoteSnapshot: item.data,
        baseRevision: openPull.baseRevision,
        baseHash: openPull.baseHash,
        windowSeq: item.seq,
        coveredSourceSeq: Math.max(openPull.coveredSourceSeq, item.seq, item.coveredSeq ?? item.seq),
      });
      continue;
    }
    if (item.entityType === 'diary') {
      const sameDay = hooks.findSameDayDiary(item.data);
      if (sameDay !== null && sameDay.id !== item.entityId) {
        deferredDiaryBusinessKey.push({ incoming: item.data, existing: sameDay });
        continue;
      }
    }
    const appliedStatus = tryApplyUpsert(item, localRow, localHash, remoteHash, baseline);
    if (appliedStatus === 'applied') {
      pagePulled += 1;
      deferredBaselines.push({
        serverUrl: hooks.serverUrl,
        entityType: item.entityType,
        entityId: item.entityId,
        op: 'upsert',
        revision: item.revision,
        hash: remoteHash,
        localSeq: hooks.lastPushedSeq,
      });
      if (openPull || openPush) {
        deferredResolvedQuarantines.push({
          serverUrl: hooks.serverUrl,
          entityType: item.entityType,
          entityId: item.entityId,
          action: 'auto_synced_remote_update',
          result: '远端已变更为可合法应用的新版本，同步落库并自动结束隔离。',
        });
      }
    }
  }

  return {
    pulled: pagePulled,
    deferredCopies,
    deferredConflictOnly,
    deferredDiaryBusinessKey,
    deferredBaselines,
    deferredQuarantines,
    deferredResolvedQuarantines,
    resolvedSeqEntries,
  };
}
