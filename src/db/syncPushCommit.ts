/**
 * SHINIAN-ARCH-001I.1.1 / I.2 · Push 回包混合结果（成功 + 跳过 + 冲突 + 隔离 + 拒绝）的单事务双段协调器（db 层）。
 *
 * 职责：
 *  - 在外层单 SQLite 事务的 `guard = 1` 阶段：先统一快照当前实时本地行，再按依赖序
 *    （非删除父→子，`remote-deleted` 子→父）应用远端行/远端删除并防父删级联丢脏子实践（含已隔离实践）；
 *  - 在恢复 `guard = 0` 后的同一外层事务阶段：落盘 `[同步冲突副本]`（正常进入 `sync_changelog`）、
 *    登记 `sync_conflicts`、写入 `sync_quarantine_items` 隔离队列（绝不污染被隔离项的 `acked` 基线）、
 *    仅对有明确逐项证据的实体结算 `acked` 基线、推进连续安全的 `last_pushed_seq` 与同步状态。
 *  - 任一步失败均随 SQLite 事务整批回滚（0 孤立副本、0 孤立冲突、0 孤立隔离项、基线与游标不动、guard=0）。
 *  - 不反向依赖 `src/server/**`，不直接写入 `attempts` 表。
 */

import {
  hashSyncRow,
  isScrubbedAiDiaryRow,
  isUnconfirmedAiDiary,
  type SyncEntityKind,
} from '../core/syncEchoPolicy';
import {
  formatPushBlockError,
  type ReconciledPushBatch,
  type SyncPushRejectionDetail,
} from '../core/syncQuarantinePolicy';
import {
  clearPendingPush,
  findDirtyChildAttemptsForCapture,
  getLatestLocalSeqForEntity,
  persistSyncRunState,
  readDirtyLocalMap,
  recordAckedBaseline,
  saveConflictCopyRecord,
  settleAckedPushBaselinesInTx,
  type PendingPushEntry,
} from './syncBaselines';
import {
  countOpenQuarantineItems,
  markQuarantineResolvedByKeyInTx,
  readOpenQuarantineMaps,
  upsertQuarantineItemInTx,
} from './syncQuarantine';

export interface PushConflictItem {
  readonly entityType: SyncEntityKind;
  readonly entityId: string;
  readonly localRevision: number;
  readonly remoteRevision: number;
  readonly remoteData: Record<string, unknown> | null;
  readonly reason: string;
  readonly kind?: 'content' | 'business-key' | 'remote-deleted' | 'remote-missing';
}

export interface PushConflictGuardPlan {
  readonly conflictKeys: Set<string>;
  readonly afterActions: Array<() => void>;
  readonly batchConflicts: number;
}

export function formatSyncSummary(
  pulled: number,
  pushed: number,
  conflicts: number,
  openQuarantineCount = 0,
): { status: 'ok' | 'conflict' | 'attention'; message: string } {
  if (conflicts > 0 && openQuarantineCount > 0) {
    return {
      status: 'conflict',
      message:
        `同步完成（拉取 ${pulled} 条，推送 ${pushed} 条），检测到 ${conflicts} 处并发冲突并已另存副本，`
        + `另有 ${openQuarantineCount} 项状态变更已隔离待人工处理。`,
    };
  }
  if (conflicts > 0) {
    return {
      status: 'conflict',
      message: `同步完成（拉取 ${pulled} 条，推送 ${pushed} 条），检测到 ${conflicts} 处并发编辑并已自动另存冲突副本。`,
    };
  }
  if (openQuarantineCount > 0) {
    return {
      status: 'attention',
      message:
        `其余记录已同步（拉取 ${pulled} 条，推送 ${pushed} 条），`
        + `有 ${openQuarantineCount} 项实践状态变更已安全保全并隔离待人工处理。`,
    };
  }
  return {
    status: 'ok',
    message: `同步成功：拉取 ${pulled} 条，推送 ${pushed} 条。`,
  };
}

/** 排序：非删除按父→子，remote-deleted 按子→父，避免先删父记录导致后读脏子实践为空。 */
export function sortPushConflictsForApply<T extends Pick<PushConflictItem, 'entityType' | 'kind'>>(
  conflicts: readonly T[],
  upsertOrder: Record<SyncEntityKind, number>,
): T[] {
  return [...conflicts].sort((a, b) => {
    const aDel = a.kind === 'remote-deleted' ? 1 : 0;
    const bDel = b.kind === 'remote-deleted' ? 1 : 0;
    if (aDel !== bDel) return aDel - bDel;
    return aDel
      ? upsertOrder[b.entityType] - upsertOrder[a.entityType]
      : upsertOrder[a.entityType] - upsertOrder[b.entityType];
  });
}

/**
 * 阶段 A（`sync_apply_guard = 1`）：在事务内重读实时本地行并执行远端业务表覆盖/删除，
 * 将副本、冲突记录、隔离清理与基线更新收集到 `afterActions`，留待 `guard = 0` 后在同一事务内提交。
 */
export function applyPushConflictsInGuard(params: {
  serverUrl: string;
  lastPushedSeq: number;
  nextPushedSeq: number;
  orderedConflicts: readonly PushConflictItem[];
  sentEntries: ReadonlyMap<string, PendingPushEntry>;
  columnsOf: (entityType: SyncEntityKind) => readonly string[];
  getRevision: (entityType: SyncEntityKind, row: Record<string, unknown>) => number;
  readRow: (entityType: SyncEntityKind, entityId: string) => Record<string, unknown> | null;
  upsertRow: (entityType: SyncEntityKind, data: Record<string, unknown>, entityId: string) => boolean;
  deleteRow: (entityType: SyncEntityKind, entityId: string) => boolean;
  recordConflictOnly: (input: {
    entityType: string;
    entityId: string;
    localRevision: number;
    remoteRevision: number;
    reason: string;
  }) => void;
}): PushConflictGuardPlan {
  const { serverUrl, lastPushedSeq, nextPushedSeq, orderedConflicts, sentEntries } = params;
  const conflictKeys = new Set<string>();
  const afterActions: Array<() => void> = [];
  let batchConflicts = 0;
  if (orderedConflicts.length === 0) return { conflictKeys, afterActions, batchConflicts };

  const dirtyMap = readDirtyLocalMap(lastPushedSeq);
  const { pushByKey: openPushQuarantines } = readOpenQuarantineMaps(serverUrl);
  const handledDeleteAttempts = new Set<string>();
  const liveSnaps = new Map<string, Record<string, unknown> | null>();
  const liveSeqs = new Map<string, number>();
  for (const conflict of orderedConflicts) {
    const cKey = `${conflict.entityType}:${conflict.entityId}`;
    liveSnaps.set(cKey, params.readRow(conflict.entityType, conflict.entityId));
    liveSeqs.set(cKey, getLatestLocalSeqForEntity(conflict.entityType, conflict.entityId));
  }

  for (const conflict of orderedConflicts) {
    const cKey = `${conflict.entityType}:${conflict.entityId}`;
    conflictKeys.add(cKey);
    const sent = sentEntries.get(cKey);
    const liveNow = liveSnaps.get(cKey) ?? null;
    const liveSeqNow = liveSeqs.get(cKey) ?? 0;

    if (conflict.kind === 'business-key') {
      batchConflicts += 1;
      afterActions.push(() => {
        clearPendingPush(serverUrl, conflict.entityType, conflict.entityId);
        params.recordConflictOnly({
          entityType: conflict.entityType,
          entityId: conflict.entityId,
          localRevision: conflict.localRevision,
          remoteRevision: conflict.remoteRevision,
          reason: conflict.reason,
        });
      });
      continue;
    }

    if (conflict.kind === 'remote-missing') {
      const snap = liveNow ?? sent?.snapshot ?? null;
      batchConflicts += 1;
      afterActions.push(() => {
        clearPendingPush(serverUrl, conflict.entityType, conflict.entityId);
        if (snap) {
          saveConflictCopyRecord({
            entityType: conflict.entityType,
            entityId: conflict.entityId,
            localData: snap,
            localRevision: params.getRevision(conflict.entityType, snap),
            remoteRevision: conflict.remoteRevision,
            reason: conflict.reason,
            conflictKind: 'remote-missing',
          });
        } else {
          params.recordConflictOnly({
            entityType: conflict.entityType,
            entityId: conflict.entityId,
            localRevision: conflict.localRevision,
            remoteRevision: conflict.remoteRevision,
            reason: conflict.reason,
          });
        }
      });
      continue;
    }

    if (conflict.kind === 'remote-deleted') {
      if (conflict.entityType === 'capture') {
        for (const child of findDirtyChildAttemptsForCapture(
          conflict.entityId,
          dirtyMap,
          handledDeleteAttempts,
          openPushQuarantines,
        )) {
          const childId = String(child.id ?? '');
          handledDeleteAttempts.add(childId);
          conflictKeys.add(`attempt:${childId}`);
          batchConflicts += 1;
          const childSeq = getLatestLocalSeqForEntity('attempt', childId);
          afterActions.push(() => {
            const saved = saveConflictCopyRecord({
              entityType: 'attempt',
              entityId: childId,
              localData: child,
              localRevision: params.getRevision('attempt', child),
              remoteRevision: conflict.remoteRevision,
              reason: '远端删除了所属父念头并级联删除该实践，但本机存在未推送的实践编辑，已先保全本地副本。',
              conflictKind: 'remote-deleted',
            });
            recordAckedBaseline({
              serverUrl,
              entityType: 'attempt',
              entityId: childId,
              op: 'delete',
              revision: conflict.remoteRevision,
              hash: null,
              localSeq: Math.max(nextPushedSeq, childSeq),
            });
            markQuarantineResolvedByKeyInTx({
              serverUrl,
              entityType: 'attempt',
              entityId: childId,
              action: 'auto_remote_parent_deleted',
              result: '远端删除所属父念头，已保全本地子实践副本并结束隔离。',
              preservedCopyId: saved.copyId,
            });
          });
        }
      }
      if (conflict.entityType === 'attempt') handledDeleteAttempts.add(conflict.entityId);
      params.deleteRow(conflict.entityType, conflict.entityId);
      const snap = liveNow ?? sent?.snapshot ?? null;
      batchConflicts += 1;
      afterActions.push(() => {
        let copyId: string | null = null;
        if (snap) {
          copyId = saveConflictCopyRecord({
            entityType: conflict.entityType,
            entityId: conflict.entityId,
            localData: snap,
            localRevision: params.getRevision(conflict.entityType, snap),
            remoteRevision: conflict.remoteRevision,
            reason: conflict.reason,
            conflictKind: 'remote-deleted',
          }).copyId;
        } else {
          params.recordConflictOnly({
            entityType: conflict.entityType,
            entityId: conflict.entityId,
            localRevision: conflict.localRevision,
            remoteRevision: conflict.remoteRevision,
            reason: conflict.reason,
          });
        }
        recordAckedBaseline({
          serverUrl,
          entityType: conflict.entityType,
          entityId: conflict.entityId,
          op: 'delete',
          revision: conflict.remoteRevision,
          hash: null,
          localSeq: Math.max(nextPushedSeq, liveSeqNow),
        });
        markQuarantineResolvedByKeyInTx({
          serverUrl,
          entityType: conflict.entityType,
          entityId: conflict.entityId,
          action: 'auto_remote_deleted',
          result: '远端已删除该记录，已保全本地副本并结束隔离。',
          preservedCopyId: copyId,
        });
      });
      continue;
    }

    const remoteData = conflict.remoteData;
    if (
      conflict.entityType === 'diary'
      && isScrubbedAiDiaryRow(liveNow)
      && isUnconfirmedAiDiary(remoteData)
    ) {
      batchConflicts += 1;
      afterActions.push(() => clearPendingPush(serverUrl, conflict.entityType, conflict.entityId));
      continue;
    }
    if (remoteData) {
      if (!params.upsertRow(conflict.entityType, remoteData, conflict.entityId)) {
        throw new Error('冲突记录缺少依赖或无法安全合并，原文和待上传进度已保留。');
      }
      const snap = liveNow ?? sent?.snapshot ?? null;
      const cols = params.columnsOf(conflict.entityType);
      batchConflicts += 1;
      afterActions.push(() => {
        let copyId: string | null = null;
        if (sent?.op === 'delete') {
          params.recordConflictOnly({
            entityType: conflict.entityType,
            entityId: conflict.entityId,
            localRevision: conflict.localRevision,
            remoteRevision: conflict.remoteRevision,
            reason: conflict.reason,
          });
        } else if (snap) {
          copyId = saveConflictCopyRecord({
            entityType: conflict.entityType,
            entityId: conflict.entityId,
            localData: snap,
            localRevision: params.getRevision(conflict.entityType, snap),
            remoteRevision: conflict.remoteRevision,
            reason: conflict.reason,
          }).copyId;
        }
        recordAckedBaseline({
          serverUrl,
          entityType: conflict.entityType,
          entityId: conflict.entityId,
          op: 'upsert',
          revision: conflict.remoteRevision,
          hash: hashSyncRow(cols, remoteData),
          localSeq: Math.max(nextPushedSeq, liveSeqNow),
        });
        markQuarantineResolvedByKeyInTx({
          serverUrl,
          entityType: conflict.entityType,
          entityId: conflict.entityId,
          action: 'auto_conflict_preserved',
          result: '远端存在并发新版，已保全本地副本并对齐远端版本。',
          preservedCopyId: copyId,
        });
      });
    }
  }

  return { conflictKeys, afterActions, batchConflicts };
}

/** 阶段 B（`sync_apply_guard = 0` 同事务内）：原子落盘副本、冲突、隔离队列、有证据确认基线与安全推送游标。 */
export function finalizePushCommitAfterGuard(params: {
  serverUrl: string;
  plan: PushConflictGuardPlan;
  sentEntries: ReadonlyMap<string, PendingPushEntry>;
  reconciled: ReconciledPushBatch;
  cursor: number;
  safeNextPushedSeq: number;
  totalPulled: number;
  nextTotalPushed: number;
  priorConflicts: number;
}): {
  batchConflicts: number;
  quarantinedCount: number;
  openQuarantineCount: number;
  blockingError: string | null;
  message: string;
} {
  const { serverUrl, plan, sentEntries, reconciled } = params;

  for (const runAction of plan.afterActions) runAction();

  // 1) 仅对有明确逐项证据的实体结算 acked 基线，并自动收敛旧隔离（如新编辑改回合法态或删除成功）
  settleAckedPushBaselinesInTx(serverUrl, sentEntries, reconciled.ackedKeys);
  for (const ackedKey of reconciled.ackedKeys) {
    const entry = sentEntries.get(ackedKey);
    if (!entry) continue;
    markQuarantineResolvedByKeyInTx({
      serverUrl,
      entityType: entry.entityType,
      entityId: entry.entityId,
      action: entry.op === 'delete' ? 'auto_local_deleted' : 'auto_synced_newer_edit',
      result: entry.op === 'delete' ? '本机删除已同步至远端，自动结束隔离。' : '更新后的合法修改已同步至远端，自动结束隔离。',
    });
  }

  // 2) 对可恢复折叠状态不兼容执行持久化隔离：绝不写 acked 基线，仅清无效 pending_push
  for (const q of reconciled.quarantined) {
    clearPendingPush(serverUrl, q.entry.entityType, q.entry.entityId);
    upsertQuarantineItemInTx({
      serverUrl,
      direction: 'push',
      entityType: q.entry.entityType,
      entityId: q.entry.entityId,
      reasonCode: q.classification.reasonCode,
      reason: q.classification.reason,
      localRevision: q.entry.revision,
      localState: q.entry.localState,
      localHash: q.entry.hash,
      remoteRevision: q.classification.remoteRevision,
      remoteState: q.classification.remoteState,
      remoteHash: q.entry.baseHash,
      remoteSnapshot: null,
      baseRevision: q.entry.baseRevision,
      baseHash: q.entry.baseHash,
      windowSeq: q.entry.windowSeq,
      coveredSourceSeq: q.entry.coveredSeq,
    });
  }

  // 3) 清理明确被拒或依赖未满足（确定未写入服务端）实体的 pending_push；保留 unconfirmed 的 pending_push
  for (const rej of reconciled.blockingRejections) {
    clearPendingPush(serverUrl, rej.entityType, rej.entityId);
  }
  for (const depKey of reconciled.unmetDependencyKeys) {
    const entry = sentEntries.get(depKey);
    if (entry) clearPendingPush(serverUrl, entry.entityType, entry.entityId);
  }

  const openQuarantineCount = countOpenQuarantineItems(serverUrl);
  const hasBlocking =
    reconciled.blockingRejections.length > 0
    || reconciled.unmetDependencyKeys.length > 0
    || reconciled.unconfirmedKeys.length > 0;

  if (hasBlocking) {
    const blockingError = formatPushBlockError({
      blockingRejections: reconciled.blockingRejections,
      unmetDependencyKeys: reconciled.unmetDependencyKeys,
      unconfirmedKeys: reconciled.unconfirmedKeys,
    });
    persistSyncRunState({
      lastPulledSeq: params.cursor,
      lastPushedSeq: params.safeNextPushedSeq,
      status: 'error',
      message: blockingError.slice(0, 300),
      pullCount: params.totalPulled,
      pushCount: params.nextTotalPushed,
    });
    return {
      batchConflicts: plan.batchConflicts,
      quarantinedCount: reconciled.quarantined.length,
      openQuarantineCount,
      blockingError,
      message: blockingError,
    };
  }

  const summary = formatSyncSummary(
    params.totalPulled,
    params.nextTotalPushed,
    params.priorConflicts + plan.batchConflicts,
    openQuarantineCount,
  );
  persistSyncRunState({
    lastPulledSeq: params.cursor,
    lastPushedSeq: params.safeNextPushedSeq,
    status: summary.status,
    message: summary.message,
    pullCount: params.totalPulled,
    pushCount: params.nextTotalPushed,
  });
  return {
    batchConflicts: plan.batchConflicts,
    quarantinedCount: reconciled.quarantined.length,
    openQuarantineCount,
    blockingError: null,
    message: summary.message,
  };
}

/** 若 Push 回包单事务因本机写入故障回滚，仅安全清理已被服务端明确回报冲突或拒绝（确定未写入）实体的无效在途凭证。 */
export function clearPendingForRejectedConflictItems(
  serverUrl: string,
  conflicts: readonly Pick<PushConflictItem, 'entityType' | 'entityId'>[],
  rejected: readonly Pick<SyncPushRejectionDetail, 'entityType' | 'entityId'>[] = [],
): void {
  if (conflicts.length === 0 && rejected.length === 0) return;
  try {
    for (const c of conflicts) clearPendingPush(serverUrl, c.entityType, c.entityId);
    for (const r of rejected) clearPendingPush(serverUrl, r.entityType, r.entityId);
  } catch {
    /* 不覆盖原始事务失败错误 */
  }
}
