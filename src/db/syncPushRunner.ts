/**
 * SHINIAN-ARCH-001I.2 · 客户端 Push 分页与混合回包原子提交执行器（db 层）。
 *
 * 严格约束：
 *  - 单批严格遵守 LIMIT 500，绝不扩大协议上限；
 *  - 绝不跨 HTTP 持有 SQLite 写事务（先写 pending_push → HTTP → 单事务双段原子提交）；
 *  - 逐项核对发送快照与回包证据，绝不因 rejected 丢弃同批 conflicts，绝不无证据推进游标；
 *  - 仅依赖 src/db/** 与 src/core/**，不反向依赖 src/server/**。
 */

import { assertPushReceipt } from '../core/syncReceipts';
import { WORKSPACE_HEADER } from '../core/syncConnection';
import { sqlite } from './db';
import {
  collectPushBatch,
  persistSyncRunState,
  readEntityBaseline,
  recordPendingPushBatch,
} from './syncBaselines';
import { countOpenQuarantineItems } from './syncQuarantine';
import {
  applyPushConflictsInGuard,
  clearPendingForRejectedConflictItems,
  finalizePushCommitAfterGuard,
  formatSyncSummary,
  sortPushConflictsForApply,
  type PushConflictItem,
} from './syncPushCommit';
import {
  computeSafePushedCursor,
  reconcilePushBatchResponse,
  type SyncPushItemOutcome,
  type SyncPushRejectionDetail,
} from '../core/syncQuarantinePolicy';
import type { SyncEntityKind } from '../core/syncEchoPolicy';

export interface SyncPushRunnerParams {
  readonly binding: AbortSignal;
  readonly requireItemResults: boolean;
  readonly serverUrl: string;
  readonly token: string;
  readonly deviceId: string;
  readonly deviceName: string;
  readonly cursor: number;
  readonly initialLastPushedSeq: number;
  readonly pushTargetSeq: number;
  readonly initialTotalPulled: number;
  readonly initialTotalConflicts: number;
  readonly pulledResolvedSeq: ReadonlyMap<string, number>;
  readonly upsertOrder: Record<SyncEntityKind, number>;
  readonly columnsOf: (entityType: SyncEntityKind) => readonly string[];
  readonly updatedColOf: (entityType: SyncEntityKind) => string;
  readonly getRevision: (entityType: SyncEntityKind, row: Record<string, unknown>) => number;
  readonly readRow: (entityType: SyncEntityKind, entityId: string) => Record<string, unknown> | null;
  readonly upsertRow: (entityType: SyncEntityKind, data: Record<string, unknown>, entityId: string) => boolean;
  readonly deleteRow: (entityType: SyncEntityKind, entityId: string) => boolean;
  readonly recordConflictOnly: (input: {
    entityType: string;
    entityId: string;
    localRevision: number;
    remoteRevision: number;
    reason: string;
  }) => void;
  readonly refreshFts: () => void;
  readonly runAtomicTx: <TGuarded, TResult>(inGuard: () => TGuarded, afterGuard: (guarded: TGuarded) => TResult) => TResult;
  readonly guardedFetch: (url: string, init: RequestInit) => Promise<Response>;
  readonly makeSignal: () => AbortSignal;
}

export interface SyncPushRunnerResult {
  readonly pushedAnyWindow: boolean;
  readonly lastPushedSeq: number;
  readonly totalPushed: number;
  readonly totalConflicts: number;
  readonly totalQuarantined: number;
  readonly finalMessage: string;
  readonly blockingFailureMessage: string | null;
}

export async function runSyncPushPages(params: SyncPushRunnerParams): Promise<SyncPushRunnerResult> {
  const { serverUrl, token, cursor, pushTargetSeq } = params;
  let lastPushedSeq = params.initialLastPushedSeq;
  let totalPushed = 0;
  let totalConflicts = params.initialTotalConflicts;
  let totalQuarantined = 0;
  let finalMessage = '';
  let pushedAnyWindow = false;
  let blockingFailureMessage: string | null = null;

  for (let pushPage = 0; pushPage < 20; pushPage++) {
    params.binding.throwIfAborted();
    const pushBatch = collectPushBatch({
      serverUrl,
      lastPushedSeq,
      lastPulledSeq: cursor,
      pulledResolvedSeq: params.pulledResolvedSeq,
      columnsOf: params.columnsOf,
      updatedColOf: params.updatedColOf,
      getRevision: params.getRevision,
      readRow: params.readRow,
      makeChange: (c) => c,
    });
    if (!pushBatch) break;

    pushedAnyWindow = true;
    const prevPushedSeq = lastPushedSeq;
    if (pushBatch.pushChanges.length === 0) {
      const nextPushedSeq = pushBatch.nextPushedSeq;
      sqlite.transaction(() => {
        const openQ = countOpenQuarantineItems(serverUrl);
        const summary = formatSyncSummary(params.initialTotalPulled, totalPushed, totalConflicts, openQ);
        persistSyncRunState({
          lastPulledSeq: cursor,
          lastPushedSeq: nextPushedSeq,
          status: summary.status,
          message: summary.message,
          pullCount: params.initialTotalPulled,
          pushCount: totalPushed,
        });
        finalMessage = summary.message;
        params.refreshFts();
      })();
      lastPushedSeq = nextPushedSeq;
      if (lastPushedSeq <= prevPushedSeq || lastPushedSeq >= pushTargetSeq || pushBatch.rawRowCount < 500) break;
      continue;
    }

    const { pushChanges, sentEntries, rawWindowRows } = pushBatch;
    recordPendingPushBatch(serverUrl, [...sentEntries.values()]);

    const pushRes = await params.guardedFetch(`${serverUrl}/api/agent/v1/sync/push`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        deviceId: params.deviceId,
        deviceName: params.deviceName,
        changes: pushChanges,
      }),
      signal: params.makeSignal(),
    });
    if (!pushRes.ok) {
      await pushRes.body?.cancel();
      throw new Error(`推送本地变更失败（HTTP ${pushRes.status}）`);
    }

    const pushResult = (await pushRes.json()) as {
      applied: number;
      skipped: number;
      conflicts: PushConflictItem[];
      latestSeq: number;
      rejected?: SyncPushRejectionDetail[];
      itemResults?: SyncPushItemOutcome[];
    };

    // 配置切换后，旧请求即便已经被远端接收，也不能再结算到新目标。
    params.binding.throwIfAborted();
    if (params.requireItemResults || pushRes.headers.has(WORKSPACE_HEADER)) assertPushReceipt(sentEntries, pushResult);
    const rawConflicts = Array.isArray(pushResult.conflicts) ? pushResult.conflicts : [];
    const reconciled = reconcilePushBatchResponse({
      sentEntries,
      applied: pushResult.applied,
      skipped: pushResult.skipped,
      conflicts: rawConflicts,
      rejected: pushResult.rejected,
      itemResults: pushResult.itemResults,
      baselineOf: (t, id) => readEntityBaseline(serverUrl, t, id),
    });

    const unsafeKeys = new Set<string>([
      ...reconciled.blockingRejections.map((r) => `${r.entityType}:${r.entityId}`),
      ...reconciled.unmetDependencyKeys,
      ...reconciled.unconfirmedKeys,
    ]);
    const safeNextPushedSeq = computeSafePushedCursor({
      lastPushedSeq,
      rawWindowRows,
      unsafeKeys,
    });

    const nextTotalPushed =
      totalPushed + (Number.isInteger(pushResult.applied) && pushResult.applied > 0 ? pushResult.applied : 0);
    const orderedConflicts = sortPushConflictsForApply(rawConflicts, params.upsertOrder);

    let commitResult: ReturnType<typeof finalizePushCommitAfterGuard>;
    try {
      commitResult = params.runAtomicTx(
        () =>
          applyPushConflictsInGuard({
            serverUrl,
            lastPushedSeq,
            nextPushedSeq: safeNextPushedSeq,
            orderedConflicts,
            sentEntries,
            columnsOf: params.columnsOf,
            getRevision: params.getRevision,
            readRow: params.readRow,
            upsertRow: params.upsertRow,
            deleteRow: params.deleteRow,
            recordConflictOnly: params.recordConflictOnly,
          }),
        (plan) =>
          finalizePushCommitAfterGuard({
            serverUrl,
            plan,
            sentEntries,
            reconciled,
            cursor,
            safeNextPushedSeq,
            totalPulled: params.initialTotalPulled,
            nextTotalPushed,
            priorConflicts: totalConflicts,
          }),
      );
    } catch (err) {
      clearPendingForRejectedConflictItems(serverUrl, orderedConflicts, pushResult.rejected ?? []);
      throw err;
    }

    totalPushed = nextTotalPushed;
    totalConflicts += commitResult.batchConflicts;
    totalQuarantined += commitResult.quarantinedCount;
    lastPushedSeq = safeNextPushedSeq;
    finalMessage = commitResult.message;

    if (commitResult.blockingError !== null) {
      blockingFailureMessage = commitResult.blockingError;
      break;
    }
    if (safeNextPushedSeq <= prevPushedSeq || lastPushedSeq >= pushTargetSeq || pushBatch.rawRowCount < 500) {
      break;
    }
  }

  return {
    pushedAnyWindow,
    lastPushedSeq,
    totalPushed,
    totalConflicts,
    totalQuarantined,
    finalMessage,
    blockingFailureMessage,
  };
}
