/**
 * SHINIAN-ARCH-001I.2 · 隔离队列人工恢复动作执行器（db 层，零反向依赖 server）。
 *
 * 安全纪律：
 *  1. 只能由已授权的人类所有者经 `/api/settings/sync/quarantine/:id/action` 触发；
 *  2. 每次动作执行前均强制重验本地与远端双方版本，旧操作绝不抹掉并发新编辑；
 *  3. 严格遵守五态状态机（全部 `attempts.state` 变更经 `attemptWrites.ts` 与 SQLite 守卫完成），
 *     绝不伪造自动转换、绝不仅标 resolved、绝不直接覆写；
 *  4. 严守 B2 隐私清洗红线：禁止已清洗正文进入队列、副本、索引或跨端同步。
 */

import { createHash } from 'node:crypto';
import { sqlite } from './db';
import { WORKSPACE_HEADER } from '../core/syncConnection';
import { checkAttemptTransition, isAttemptState } from '../core/attemptState';
import { hashSyncRow, type SyncEntityKind } from '../core/syncEchoPolicy';
import {
  buildQuarantinePreservedCopy,
  isCollapsedDoneTargetState,
  isPrivacyRestrictedForQuarantine,
  type SyncPushItemOutcome,
  type SyncQuarantineAction,
} from '../core/syncQuarantinePolicy';
import { updateAttempt } from './attemptWrites';
import { getLatestLocalSeqForEntity, recordAckedBaseline } from './syncBaselines';
import { canRetryOverDestination, recoveryGuard, RecoveryDrift } from './syncRecoveryGuard';
import {
  getQuarantineItemById,
  markQuarantineResolvedByIdInTx,
  recordQuarantineProgressInTx,
  type SyncQuarantineRecord,
} from './syncQuarantine';

export interface SyncQuarantineActionInput {
  readonly action: SyncQuarantineAction;
  readonly expectedLocalRevision?: number | null;
  readonly expectedRemoteRevision?: number | null;
  readonly expectedLocalHash?: string | null;
  readonly expectedRemoteHash?: string | null;
}

export interface SyncQuarantineRecoveryHooks<TStatusView> {
  readonly binding: AbortSignal;
  readonly getServerUrl: () => string | null;
  readonly getReadyCredentials: () => {
    serverUrl: string;
    token: string;
    allowLocal: boolean;
    deviceId: string;
    deviceName: string;
  };
  readonly createGuardedFetch: (allowLocal: boolean) => (url: string, init: RequestInit) => Promise<Response>;
  readonly columnsOf: (entityType: SyncEntityKind) => readonly string[];
  readonly getRevision: (entityType: SyncEntityKind, row: Record<string, unknown>) => number;
  readonly readRow: (entityType: SyncEntityKind, entityId: string) => Record<string, unknown> | null;
  readonly upsertRow: (entityType: SyncEntityKind, data: Record<string, unknown>, entityId: string) => boolean;
  readonly runAtomicTx: <TGuarded, TResult>(inGuard: () => TGuarded, afterGuard: (guarded: TGuarded) => TResult) => TResult;
  readonly runSyncNow: (signal?: AbortSignal) => Promise<unknown>;
  readonly getStatusView: () => TStatusView;
}

export interface SyncQuarantineActionResponse<TStatusView> {
  readonly ok: boolean;
  readonly statusCode: number;
  readonly code: string;
  readonly message: string;
  readonly preservedCopyId?: string | null;
  readonly status: TStatusView;
}

interface RemoteEntityLiveState {
  readonly exists: boolean;
  readonly revision: number | null;
  readonly state: string | null;
  readonly hash: string | null;
  readonly data: Record<string, unknown> | null;
}

function makeTimeoutSignal(signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, AbortSignal.timeout(25_000)]) : AbortSignal.timeout(25_000);
}

async function fetchRemoteEntityLiveState(params: {
  serverUrl: string;
  token: string;
  guardedFetch: (url: string, init: RequestInit) => Promise<Response>;
  entityType: SyncEntityKind;
  entityId: string;
  columns: readonly string[];
  signal?: AbortSignal;
}): Promise<RemoteEntityLiveState> {
  let cursor = 0;
  let latestItem: {
    entityType: SyncEntityKind;
    entityId: string;
    op: 'upsert' | 'delete';
    revision: number;
    data: Record<string, unknown> | null;
  } | null = null;

  let completed = false;
  for (let page = 0; page < 100; page++) {
    const res = await params.guardedFetch(`${params.serverUrl}/api/agent/v1/sync/pull?cursor=${cursor}&limit=500`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${params.token}`, Accept: 'application/json' },
      signal: makeTimeoutSignal(params.signal),
    });
    if (!res.ok) {
      throw new Error(`重验远端实体状态失败（HTTP ${res.status}）`);
    }
    const batch = (await res.json()) as {
      changes: Array<{
        entityType: SyncEntityKind;
        entityId: string;
        op: 'upsert' | 'delete';
        revision: number;
        data: Record<string, unknown> | null;
      }>;
      nextCursor: number;
      latestSeq: number;
      hasMore: boolean;
    };
    for (const ch of batch.changes) {
      if (ch.entityType === params.entityType && ch.entityId === params.entityId) latestItem = ch;
    }
    const nextCursor = Math.max(cursor, batch.nextCursor);
    if (!batch.hasMore || nextCursor <= cursor) {
      completed = true;
      break;
    }
    cursor = nextCursor;
  }
  if (!completed) {
    throw new Error('远端变更数量超过单次重验分页上限，已中止重验以避免误判远端状态。');
  }

  if (!latestItem || latestItem.op === 'delete' || !latestItem.data) {
    return { exists: false, revision: latestItem?.revision ?? null, state: null, hash: null, data: null };
  }
  return {
    exists: true,
    revision: latestItem.revision,
    state: typeof latestItem.data.state === 'string' ? latestItem.data.state : null,
    hash: hashSyncRow(params.columns, latestItem.data),
    data: latestItem.data,
  };
}

function insertPreservedCopyInTx(params: {
  entityType: SyncEntityKind;
  entityId: string;
  snapshot: Record<string, unknown>;
  localRevision: number;
  remoteRevision: number;
  reason: string;
}): string | null {
  if (isPrivacyRestrictedForQuarantine(params.entityType, params.snapshot)) {
    throw new Error('隐私保护红线：禁止为已清洗或未确认纯 AI 日记草稿创建含正文副本。');
  }
  const built = buildQuarantinePreservedCopy(params);
  if (!built.copyBody) return null;
  const seed = createHash('sha256')
    .update([
      'quarantine-copy',
      params.entityType,
      params.entityId,
      String(params.localRevision),
      String(params.remoteRevision),
      built.copyBody,
    ].join('|'))
    .digest('hex');
  const copyId = `cap-quarantine-${seed.slice(0, 16)}`;
  const existing = sqlite.prepare('SELECT id FROM captures WHERE id = ? LIMIT 1').get(copyId);
  if (!existing) {
    const now = Date.now();
    sqlite
      .prepare(
        `INSERT INTO captures (id, raw_text, kind, revision, archived_at, created_at, updated_at)
         VALUES (?, ?, 'thought', 1, NULL, ?, ?)`,
      )
      .run(copyId, built.copyBody, now, now);
  }
  return copyId;
}

async function sendSinglePushChange(params: {
  serverUrl: string;
  token: string;
  guardedFetch: (url: string, init: RequestInit) => Promise<Response>;
  deviceId: string;
  deviceName: string;
  change: {
    entityType: SyncEntityKind;
    entityId: string;
    op: 'upsert' | 'delete';
    baseRevision: number;
    baseHash: string | null;
    revision: number;
    updatedAt: number;
    data: Record<string, unknown> | null;
  };
  signal?: AbortSignal;
}) {
  const failed = (networkError: boolean, httpError: string) => ({
    ok: false, networkError, applied: 0, skipped: 0,
    conflicts: [] as Array<{ reason?: string }>,
    rejected: [] as Array<{ message?: string }>,
    itemResults: undefined as SyncPushItemOutcome[] | undefined,
    httpError: httpError as string | undefined,
  });
  let res: Response;
  try {
    res = await params.guardedFetch(`${params.serverUrl}/api/agent/v1/sync/push`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${params.token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ deviceId: params.deviceId, deviceName: params.deviceName, changes: [params.change] }),
      signal: makeTimeoutSignal(params.signal),
    });
  } catch (err) {
    return failed(true, `网络中断或回包丢失：${(err instanceof Error ? err.message : String(err)).slice(0, 180)}`);
  }
  if (!res.ok) {
    await res.body?.cancel();
    return failed(false, `远端拒绝推送（HTTP ${res.status}）`);
  }
  let body: {
    applied: number; skipped: number;
    conflicts?: Array<{ reason?: string }>; rejected?: Array<{ message?: string }>;
    itemResults?: SyncPushItemOutcome[];
  };
  try {
    body = (await res.json()) as typeof body;
  } catch (err) {
    return failed(true, `网络中断或回包丢失：${(err instanceof Error ? err.message : String(err)).slice(0, 180)}`);
  }
  if (res.headers.has(WORKSPACE_HEADER)
      && (!body || !Array.isArray(body.itemResults) || !Array.isArray(body.conflicts) || !Array.isArray(body.rejected)
          || !Number.isSafeInteger(body.applied) || !Number.isSafeInteger(body.skipped))) {
    return failed(true, '远端缺少逐项回执，本机保留待处理记录。');
  }
  return {
    ok: true, networkError: false,
    applied: body.applied ?? 0, skipped: body.skipped ?? 0,
    conflicts: Array.isArray(body.conflicts) ? body.conflicts : [],
    rejected: Array.isArray(body.rejected) ? body.rejected : [],
    itemResults: Array.isArray(body.itemResults) ? body.itemResults : undefined,
    httpError: undefined as string | undefined,
  };
}

function isSinglePushConfirmed(
  res: Awaited<ReturnType<typeof sendSinglePushChange>>,
  entityType: SyncEntityKind,
  entityId: string,
): boolean {
  if (!res.ok || res.conflicts.length > 0 || res.rejected.length > 0) return false;
  if (res.itemResults) {
    const [item] = res.itemResults;
    if (res.itemResults.length !== 1 || item?.entityType !== entityType || item.entityId !== entityId) return false;
    // 隔离处置仅发送 upsert，删除回执绝不能确认它。
    return (item.status === 'applied' && res.applied === 1 && res.skipped === 0)
      || (item.status === 'skipped_identical' && res.skipped === 1 && res.applied === 0);
  }
  return res.applied === 1 && res.skipped === 0;
}

function checkExpectedVersions(
  input: SyncQuarantineActionInput,
  item: SyncQuarantineRecord,
  localRev: number | null,
  localHash: string | null,
): string | null {
  // revalidate_retry 的职责是重新读取并刷新双端最新真实状态（绝不拿旧快照覆盖），
  // 因此豁免旧页面预期版本校验，确保遇到 409 版本漂移后用户可直接一键重校验刷新。
  if (input.action === 'revalidate_retry') return null;

  if (input.expectedLocalRevision !== undefined && input.expectedLocalRevision !== localRev) {
    return `本机版本已变更为 v${localRev ?? '已删'}（提交预期 v${input.expectedLocalRevision ?? '空'}），已拒绝旧操作避免抹掉新编辑。`;
  }
  if (input.expectedLocalHash !== undefined && input.expectedLocalHash !== localHash) {
    return '本机内容已发生变化，已拒绝旧操作避免抹掉新编辑，请刷新后重新确认。';
  }
  if (input.expectedRemoteRevision !== undefined && input.expectedRemoteRevision !== item.remoteRevision) {
    return `远端版本记录已变更为 v${item.remoteRevision ?? '未知'}（提交预期 v${input.expectedRemoteRevision ?? '空'}），请刷新后重新确认。`;
  }
  if (input.expectedRemoteHash !== undefined && input.expectedRemoteHash !== item.remoteHash) {
    return '远端内容指纹已发生变化，请刷新后重新确认。';
  }
  if (item.localRevision !== null && localRev !== item.localRevision) {
    return `本机记录已更新至 v${localRev ?? '已删'}（隔离时为 v${item.localRevision}），已拒绝旧操作，请先重新校验。`;
  }
  if (item.localHash !== null && localHash !== item.localHash) {
    return '本机记录内容已更新，已拒绝旧操作避免覆盖新编辑，请先重新校验。';
  }
  return null;
}

function isAttemptParentArchived(attemptRow: Record<string, unknown>): boolean {
  const capId = attemptRow.capture_id;
  if (typeof capId !== 'string' || !capId) return false;
  return Boolean(sqlite.prepare('SELECT 1 FROM captures WHERE id = ? AND archived_at IS NOT NULL LIMIT 1').get(capId));
}

export async function runQuarantineRecoveryAction<TStatusView>(
  id: string,
  input: SyncQuarantineActionInput,
  hooks: SyncQuarantineRecoveryHooks<TStatusView>,
  signal?: AbortSignal,
): Promise<SyncQuarantineActionResponse<TStatusView>> {
  try {
    return await recoverCurrentItem(id, input, hooks, signal);
  } catch (err) {
    if (!(err instanceof RecoveryDrift)) throw err;
    return {
      ok: false, statusCode: 409, code: 'quarantine_version_changed',
      message: err.message, status: hooks.getStatusView(),
    };
  }
}

async function recoverCurrentItem<TStatusView>(
  id: string,
  input: SyncQuarantineActionInput,
  hooks: SyncQuarantineRecoveryHooks<TStatusView>,
  signal?: AbortSignal,
): Promise<SyncQuarantineActionResponse<TStatusView>> {
  const fail = (statusCode: number, code: string, message: string): SyncQuarantineActionResponse<TStatusView> => ({
    ok: false,
    statusCode,
    code,
    message,
    status: hooks.getStatusView(),
  });

  const item = getQuarantineItemById(id);
  if (!item) return fail(404, 'quarantine_not_found', '未找到对应的同步隔离记录。');
  if (item.status !== 'open') return fail(409, 'quarantine_already_resolved', '该隔离记录已处理完毕，无需重复执行。');

  if (hooks.getServerUrl() !== item.serverUrl) {
    return fail(409, 'quarantine_server_mismatch', '该隔离记录不属于当前绑定的同步服务器，已拒绝跨目标操作。');
  }

  const cols = hooks.columnsOf(item.entityType);
  const localRow = hooks.readRow(item.entityType, item.entityId);
  const localRev = localRow ? hooks.getRevision(item.entityType, localRow) : null;
  const localHash = localRow ? hashSyncRow(cols, localRow) : null;
  const localState = localRow && typeof localRow.state === 'string' ? localRow.state : null;

  const staleLocalErr = checkExpectedVersions(input, item, localRev, localHash);
  if (staleLocalErr) return fail(409, 'quarantine_version_changed', staleLocalErr);
  const assertCurrent = recoveryGuard(item, cols, localHash, hooks);
  const commit: typeof hooks.runAtomicTx = (apply, finish) => hooks.runAtomicTx(() => {
    assertCurrent();
    return apply();
  }, finish);

  // ---- 动作 1：仅安全保全原文副本（保持 open，绝不假装解决） ----
  if (input.action === 'preserve_copy') {
    const snapToPreserve = item.direction === 'push' ? localRow : item.remoteSnapshot;
    if (!snapToPreserve) {
      return fail(409, 'quarantine_snapshot_missing', '当前缺少可保全的快照内容，请先点击「重新校验并重试」。');
    }
    const copyId = commit(
      () => null,
      () => {
        const savedCopyId = insertPreservedCopyInTx({
          entityType: item.entityType,
          entityId: item.entityId,
          snapshot: snapToPreserve,
          localRevision: localRev ?? item.localRevision ?? 1,
          remoteRevision: item.remoteRevision ?? 1,
          reason:
            item.direction === 'push'
              ? '人工恢复前主动保全本机未推送版本原文（隔离记录仍保持待处理）。'
              : '人工恢复前主动保全远端未落库版本原文（隔离记录仍保持待处理）。',
        });
        recordQuarantineProgressInTx({
          id: item.id,
          action: 'preserve_copy',
          result: savedCopyId
            ? `已安全保全原文副本 ${savedCopyId}；主记录未改动，隔离仍待人工处理。`
            : '当前记录无正文可另存副本，隔离仍待处理。',
          preservedCopyId: savedCopyId,
        });
        return savedCopyId;
      },
    );
    return {
      ok: true,
      statusCode: 200,
      code: 'preserved',
      message: copyId ? `已安全保全原文为独立副本 ${copyId}（原隔离仍待人工决策）。` : '无可另存正文。',
      preservedCopyId: copyId,
      status: hooks.getStatusView(),
    };
  }

  // 已保存在本机的原文不依赖联网和令牌。只有涉及远端的处置才解密凭据。
  let creds: ReturnType<SyncQuarantineRecoveryHooks<TStatusView>['getReadyCredentials']>;
  try {
    creds = hooks.getReadyCredentials();
  } catch (err) {
    return fail(400, 'sync_not_configured', err instanceof Error ? err.message : String(err));
  }
  const guardedFetch = hooks.createGuardedFetch(creds.allowLocal);
  let remoteLive: RemoteEntityLiveState;
  try {
    remoteLive = await fetchRemoteEntityLiveState({
      serverUrl: creds.serverUrl,
      token: creds.token,
      guardedFetch,
      entityType: item.entityType,
      entityId: item.entityId,
      columns: cols,
      signal,
    });
  } catch (err) {
    assertCurrent();
    return fail(502, 'remote_revalidation_failed', err instanceof Error ? err.message : String(err));
  }
  assertCurrent();

  // ---- 动作 2：重新校验双方版本并重试同步 ----
  if (input.action === 'revalidate_retry') {
    if (!localRow && !remoteLive.exists) {
      commit(
        () => null,
        () => {
          recordAckedBaseline({
            serverUrl: creds.serverUrl,
            entityType: item.entityType,
            entityId: item.entityId,
            op: 'delete',
            revision: remoteLive.revision ?? item.remoteRevision ?? 1,
            hash: null,
            localSeq: getLatestLocalSeqForEntity(item.entityType, item.entityId),
          });
          markQuarantineResolvedByIdInTx({
            id: item.id,
            action: 'revalidate_retry',
            result: '重校验确认双端均已删除该记录，已收敛并结束隔离。',
          });
        },
      );
      await hooks.runSyncNow(signal);
      return { ok: true, statusCode: 200, code: 'converged', message: '双端均已删除，隔离已自动收敛。', status: hooks.getStatusView() };
    }

    if (localRow && remoteLive.exists && localHash === remoteLive.hash) {
      commit(
        () => null,
        () => {
          recordAckedBaseline({
            serverUrl: creds.serverUrl,
            entityType: item.entityType,
            entityId: item.entityId,
            op: 'upsert',
            revision: remoteLive.revision ?? localRev ?? 1,
            hash: localHash,
            localSeq: getLatestLocalSeqForEntity(item.entityType, item.entityId),
          });
          markQuarantineResolvedByIdInTx({
            id: item.id,
            action: 'revalidate_retry',
            result: '重校验确认双端内容与状态完全一致，已对齐基线并收敛。',
          });
        },
      );
      await hooks.runSyncNow(signal);
      return { ok: true, statusCode: 200, code: 'converged', message: '双端内容已完全一致，已对齐基线并收敛。', status: hooks.getStatusView() };
    }

    if (localRow && remoteLive.data && !canRetryOverDestination(
      item, cols, item.direction === 'push' ? remoteLive.data : localRow,
    )) {
      const message = '目标记录已偏离确认基线，已保留双端内容。请核对最新版本后手动选择保留哪一端。';
      sqlite.transaction(() => {
        assertCurrent();
        recordQuarantineProgressInTx({
          id, action: input.action, result: message, localRevision: localRev, localHash, localState,
          remoteRevision: remoteLive.revision, remoteHash: remoteLive.hash,
          remoteState: remoteLive.state, remoteSnapshot: remoteLive.data,
        });
      })();
      return fail(409, 'quarantine_version_changed', message);
    }

    if (item.direction === 'push' && localRow && remoteLive.exists && remoteLive.data && localState && remoteLive.state) {
      if (checkAttemptTransition(remoteLive.state, localState).allowed) {
        const pushRes = await sendSinglePushChange({
          serverUrl: creds.serverUrl,
          token: creds.token,
          guardedFetch,
          deviceId: creds.deviceId,
          deviceName: creds.deviceName,
          change: {
            entityType: item.entityType,
            entityId: item.entityId,
            op: 'upsert',
            baseRevision: remoteLive.revision ?? 1,
            baseHash: remoteLive.hash,
            revision: localRev ?? 1,
            updatedAt: Number(localRow.updated_at) || Date.now(),
            data: localRow,
          },
          signal,
        });
        assertCurrent();
        if (isSinglePushConfirmed(pushRes, item.entityType, item.entityId)) {
          commit(
            () => null,
            () => {
              recordAckedBaseline({
                serverUrl: creds.serverUrl,
                entityType: item.entityType,
                entityId: item.entityId,
                op: 'upsert',
                revision: localRev ?? 1,
                hash: localHash,
                localSeq: getLatestLocalSeqForEntity(item.entityType, item.entityId),
              });
              markQuarantineResolvedByIdInTx({
                id: item.id,
                action: 'revalidate_retry',
                result: '重校验确认当前状态转换已合法，重新推送成功并已收敛。',
              });
            },
          );
          await hooks.runSyncNow(signal);
          return { ok: true, statusCode: 200, code: 'retried_converged', message: '重校验后重试推送成功，双端已收敛。', status: hooks.getStatusView() };
        }
      }
    }

    if (item.direction === 'pull' && localRow && remoteLive.exists && remoteLive.data && localState && remoteLive.state) {
      if (checkAttemptTransition(localState, remoteLive.state, { archived: isAttemptParentArchived(localRow) }).allowed) {
        commit(
          () => {
            hooks.upsertRow(item.entityType, remoteLive.data!, item.entityId);
          },
          () => {
            recordAckedBaseline({
              serverUrl: creds.serverUrl,
              entityType: item.entityType,
              entityId: item.entityId,
              op: 'upsert',
              revision: remoteLive.revision ?? 1,
              hash: remoteLive.hash,
              localSeq: getLatestLocalSeqForEntity(item.entityType, item.entityId),
            });
            markQuarantineResolvedByIdInTx({
              id: item.id,
              action: 'revalidate_retry',
              result: '重校验确认远端新状态已可直接合法落库，同步收敛并结束隔离。',
            });
          },
        );
        await hooks.runSyncNow(signal);
        return { ok: true, statusCode: 200, code: 'retried_converged', message: '重校验后拉取应用成功，双端已收敛。', status: hooks.getStatusView() };
      }
    }

    sqlite.transaction(() => {
      assertCurrent();
      recordQuarantineProgressInTx({
        id: item.id,
        action: 'revalidate_retry',
        result: `重校验完成：当前本机（${localState ?? '已删'} v${localRev ?? '-'}）与远端（${remoteLive.state ?? '已删'} v${remoteLive.revision ?? '-'}）仍需人工决策。`,
        localRevision: localRev,
        localState,
        localHash,
        remoteRevision: remoteLive.revision,
        remoteState: remoteLive.state,
        remoteHash: remoteLive.hash,
        remoteSnapshot: remoteLive.data,
      });
    })();
    await hooks.runSyncNow(signal);
    return {
      ok: true,
      statusCode: 200,
      code: 'still_open',
      message: `重校验完成：双方状态仍不兼容（本机 ${localState ?? '已删'} v${localRev ?? '-'} vs 远端 ${remoteLive.state ?? '已删'} v${remoteLive.revision ?? '-'}），已刷新最新状态等待人工选择处理动作。`,
      status: hooks.getStatusView(),
    };
  }

  if (!remoteLive.exists || !remoteLive.data) {
    sqlite.transaction(() => {
      recordQuarantineProgressInTx({
        id: item.id,
        action: input.action,
        result: '远端记录已被删除，已中止旧操作，请先执行一次同步或「重新校验并重试」。',
        remoteRevision: remoteLive.revision,
        remoteState: null,
        remoteHash: null,
      });
    })();
    return fail(409, 'quarantine_remote_changed', '远端记录已不存在（可能已被删除），已中止操作避免误复活，请先重新校验。');
  }

  const remoteChanged =
    (item.remoteRevision !== null && remoteLive.revision !== item.remoteRevision)
    || (item.remoteHash !== null && remoteLive.hash !== item.remoteHash)
    || (item.remoteState !== null && remoteLive.state !== item.remoteState)
    || (input.expectedRemoteRevision !== undefined && input.expectedRemoteRevision !== remoteLive.revision)
    || (input.expectedRemoteHash !== undefined && input.expectedRemoteHash !== null && input.expectedRemoteHash !== remoteLive.hash);
  if (remoteChanged) {
    sqlite.transaction(() => {
      recordQuarantineProgressInTx({
        id: item.id,
        action: input.action,
        result: `检测到远端已变更为 ${remoteLive.state ?? '未知'} v${remoteLive.revision ?? '?'}，已拒绝旧操作并刷新快照，请重新核对。`,
        remoteRevision: remoteLive.revision,
        remoteState: remoteLive.state,
        remoteHash: remoteLive.hash,
        remoteSnapshot: remoteLive.data,
      });
    })();
    return fail(
      409,
      'quarantine_remote_changed',
      `远端记录已更新为 ${remoteLive.state ?? '未知'} v${remoteLive.revision ?? '?'}（原记录为 ${item.remoteState ?? '未知'} v${item.remoteRevision ?? '?'}），已拒绝旧操作避免覆盖远端新编辑，请重新核对。`,
    );
  }

  if (!localRow || item.entityType !== 'attempt') {
    return fail(409, 'quarantine_local_missing', '本机记录已不存在，请先点击「重新校验并重试」。');
  }
  if (isAttemptParentArchived(localRow)) {
    return fail(409, 'attempt_archived', '所属父笔记已归档，请先恢复笔记后再处理实践状态。');
  }

  // ---- 动作 3：人工确认按状态机两步恢复并同步收敛 ----
  if (input.action === 'apply_via_two_step') {
    if (item.direction === 'pull') {
      if (localState !== 'done' || !isCollapsedDoneTargetState(remoteLive.state)) {
        return fail(409, 'quarantine_state_incompatible', `当前状态组合（本机 ${localState} → 远端 ${remoteLive.state}）不适用两步恢复，请先重新校验。`);
      }
      const savedCopyId = commit(
        () => {
          hooks.upsertRow('attempt', { ...localRow, state: 'todo' }, item.entityId);
          hooks.upsertRow('attempt', remoteLive.data!, item.entityId);
        },
        () => {
          // Pull 方向主动保全的是远端快照，不能当作本机版本的副本。
          const copyId = insertPreservedCopyInTx({
            entityType: 'attempt',
            entityId: item.entityId,
            snapshot: localRow,
            localRevision: localRev ?? 1,
            remoteRevision: remoteLive.revision ?? 1,
            reason: `人工确认按两步状态机（done → todo → ${remoteLive.state}）应用远端版本前，已自动保全原本地版本。`,
          });
          recordAckedBaseline({
            serverUrl: creds.serverUrl,
            entityType: 'attempt',
            entityId: item.entityId,
            op: 'upsert',
            revision: remoteLive.revision ?? 1,
            hash: remoteLive.hash,
            localSeq: getLatestLocalSeqForEntity('attempt', item.entityId),
          });
          markQuarantineResolvedByIdInTx({
            id: item.id,
            action: 'apply_via_two_step',
            result: `已人工确认按两步（done → todo → ${remoteLive.state}）合法应用远端 v${remoteLive.revision} 并对齐基线。`,
            preservedCopyId: copyId,
          });
          return copyId;
        },
      );
      await hooks.runSyncNow(signal);
      return {
        ok: true,
        statusCode: 200,
        code: 'resolved_two_step_pull',
        message: `已按两步状态机（done → todo → ${remoteLive.state}）合法应用远端版本并完成同步收敛。`,
        preservedCopyId: savedCopyId,
        status: hooks.getStatusView(),
      };
    }

    if (remoteLive.state !== 'done' || !isCollapsedDoneTargetState(localState)) {
      return fail(409, 'quarantine_state_incompatible', `当前状态组合（远端 ${remoteLive.state} → 本机 ${localState}）不适用两步推送，请先重新校验。`);
    }
    const remoteRev = remoteLive.revision ?? 1;
    const step1Rev = remoteRev + 1;
    const finalLocalRow = localRow;
    const finalLocalRev = localRev ?? 1;
    const step2Rev = finalLocalRev <= step1Rev ? step1Rev + 1 : finalLocalRev;
    const existingLocalUpdatedAt = Number(finalLocalRow.updated_at);
    const step2UpdatedAt = step2Rev > finalLocalRev
      ? Math.max(existingLocalUpdatedAt || 0, Date.now())
      : (existingLocalUpdatedAt > 0 ? existingLocalUpdatedAt : Date.now());
    const step2Data: Record<string, unknown> = {
      ...finalLocalRow,
      revision: step2Rev,
      updated_at: step2UpdatedAt,
    };
    const step1Data: Record<string, unknown> = {
      ...remoteLive.data,
      state: 'todo',
      revision: step1Rev,
      updated_at: Math.max(Number(remoteLive.data.updated_at) || 0, Date.now()),
    };
    const step1Hash = hashSyncRow(cols, step1Data);
    const step1Res = await sendSinglePushChange({
      serverUrl: creds.serverUrl,
      token: creds.token,
      guardedFetch,
      deviceId: creds.deviceId,
      deviceName: creds.deviceName,
      change: {
        entityType: 'attempt',
        entityId: item.entityId,
        op: 'upsert',
        baseRevision: remoteRev,
        baseHash: remoteLive.hash,
        revision: step1Rev,
        updatedAt: Number(step1Data.updated_at),
        data: step1Data,
      },
      signal,
    });
    assertCurrent();
    if (!isSinglePushConfirmed(step1Res, 'attempt', item.entityId)) {
      if (step1Res.networkError) {
        const msg = '第一步网络中断或回包丢失，远端可能已生效，请点击重新校验并重试。';
        sqlite.transaction(() => recordQuarantineProgressInTx({ id: item.id, action: 'apply_via_two_step', result: msg }))();
        return fail(502, 'two_step_push_step1_network_error', step1Res.httpError ?? msg);
      }
      return fail(409, 'two_step_push_step1_failed', step1Res.httpError ?? step1Res.conflicts[0]?.reason ?? step1Res.rejected[0]?.message ?? '两步推送第一步（done → todo）未被远端确认，已中止。');
    }

    sqlite.transaction(() => {
      assertCurrent();
      recordAckedBaseline({
        serverUrl: creds.serverUrl, entityType: 'attempt', entityId: item.entityId, op: 'upsert',
        revision: step1Rev, hash: step1Hash, localSeq: getLatestLocalSeqForEntity('attempt', item.entityId),
      });
    })();

    const step2Res = await sendSinglePushChange({
      serverUrl: creds.serverUrl, token: creds.token, guardedFetch, deviceId: creds.deviceId, deviceName: creds.deviceName, signal,
      change: { entityType: 'attempt', entityId: item.entityId, op: 'upsert', baseRevision: step1Rev, baseHash: step1Hash, revision: step2Rev, updatedAt: step2UpdatedAt, data: step2Data },
    });
    assertCurrent();
    if (!isSinglePushConfirmed(step2Res, 'attempt', item.entityId)) {
      if (step2Res.networkError) {
        const msg = '第二步网络中断或回包丢失，远端可能已生效，请点击重新校验并重试。';
        sqlite.transaction(() => recordQuarantineProgressInTx({ id: item.id, action: 'apply_via_two_step', result: msg }))();
        return fail(502, 'two_step_push_step2_network_error', step2Res.httpError ?? msg);
      }
      sqlite.transaction(() => recordQuarantineProgressInTx({
        id: item.id, action: 'apply_via_two_step',
        result: '两步推送第一步（done → todo）已生效，但第二步遭遇远端冲突或拒绝；隔离保持待处理，请重新校验。',
        remoteRevision: step1Rev, remoteState: 'todo', remoteHash: step1Hash,
      }))();
      return fail(409, 'two_step_push_step2_failed', step2Res.httpError ?? step2Res.conflicts[0]?.reason ?? step2Res.rejected[0]?.message ?? '两步推送第二步未被远端确认，请重新校验。');
    }

    commit(
      () => {
        if (finalLocalRev >= step2Rev && existingLocalUpdatedAt !== step2UpdatedAt) {
          hooks.upsertRow('attempt', step2Data, item.entityId);
        }
      },
      () => {
        if (finalLocalRev < step2Rev) {
          for (let r = finalLocalRev; r < step2Rev; r++) {
            const upd = updateAttempt(item.entityId, r, undefined, step2UpdatedAt);
            if (upd.changes !== 1) {
              throw new Error(`本地实践版本在收尾期间发生变化（预期 v${r}），已回滚本地基线更新，请点击重新校验。`);
            }
          }
        }
        const syncedLocalRow = hooks.readRow('attempt', item.entityId) ?? step2Data;
        const syncedLocalRev = hooks.getRevision('attempt', syncedLocalRow);
        const syncedLocalHash = hashSyncRow(cols, syncedLocalRow);
        const finalLocalSeq = getLatestLocalSeqForEntity('attempt', item.entityId);
        recordAckedBaseline({
          serverUrl: creds.serverUrl,
          entityType: 'attempt',
          entityId: item.entityId,
          op: 'upsert',
          revision: syncedLocalRev,
          hash: syncedLocalHash,
          localSeq: finalLocalSeq,
        });
        markQuarantineResolvedByIdInTx({
          id: item.id,
          action: 'apply_via_two_step',
          result: `已人工确认分两步（done → todo → ${localState}）合法推送至远端并收敛。`,
        });
      },
    );
    await hooks.runSyncNow(signal);
    return {
      ok: true,
      statusCode: 200,
      code: 'resolved_two_step_push',
      message: `已人工确认分两步（done → todo → ${localState}）合法推送至远端并完成双向同步收敛。`,
      preservedCopyId: item.preservedCopyId,
      status: hooks.getStatusView(),
    };
  }

  // ---- 动作 4：Push 方向保全本地并采纳远端 ----
  if (input.action === 'adopt_remote') {
    if (!isAttemptState(localState) || !isAttemptState(remoteLive.state)) {
      return fail(409, 'quarantine_state_invalid', '本地或远端实践状态非法，无法直接采纳远端版本。');
    }
    const verdict = checkAttemptTransition(localState, remoteLive.state, { archived: isAttemptParentArchived(localRow) });
    if (!verdict.allowed) {
      return fail(409, 'quarantine_state_incompatible', `无法从本机状态「${localState}」直接转为远端状态「${remoteLive.state}」：${verdict.reason}`);
    }
    const savedCopyId = commit(
      () => {
        hooks.upsertRow('attempt', remoteLive.data!, item.entityId);
      },
      () => {
        const copyId = insertPreservedCopyInTx({
          entityType: 'attempt',
          entityId: item.entityId,
          snapshot: localRow,
          localRevision: localRev ?? 1,
          remoteRevision: remoteLive.revision ?? 1,
          reason: '人工选择采纳远端版本前，已完整保全本机未推送的实践状态与备注。',
        });
        recordAckedBaseline({
          serverUrl: creds.serverUrl,
          entityType: 'attempt',
          entityId: item.entityId,
          op: 'upsert',
          revision: remoteLive.revision ?? 1,
          hash: remoteLive.hash,
          localSeq: getLatestLocalSeqForEntity('attempt', item.entityId),
        });
        markQuarantineResolvedByIdInTx({
          id: item.id,
          action: 'adopt_remote',
          result: `已保全本地原文副本 ${copyId ?? ''} 并合法采纳远端 v${remoteLive.revision}。`,
          preservedCopyId: copyId,
        });
        return copyId;
      },
    );
    await hooks.runSyncNow(signal);
    return {
      ok: true,
      statusCode: 200,
      code: 'resolved_adopted_remote',
      message: `已保全本机原文副本 ${savedCopyId ?? ''}，采用远端版本并完成同步收敛。`,
      preservedCopyId: savedCopyId,
      status: hooks.getStatusView(),
    };
  }

  // ---- 动作 5：Pull 方向保全远端并保留本机 ----
  if (input.action === 'keep_local_preserve_remote') {
    if (!isAttemptState(localState) || !isAttemptState(remoteLive.state)) {
      return fail(409, 'quarantine_state_invalid', '本地或远端实践状态非法。');
    }
    const remoteToLocal = checkAttemptTransition(remoteLive.state, localState);
    if (!remoteToLocal.allowed) {
      return fail(409, 'quarantine_state_incompatible', `远端当前状态「${remoteLive.state}」不允许直接转为本机状态「${localState}」：${remoteToLocal.reason}`);
    }
    const currentLocalRev = localRev ?? 1;
    const targetRev = Math.max(currentLocalRev, remoteLive.revision ?? 1) + 1;
    const targetUpdatedAt = Math.max(Number(localRow.updated_at) || 0, Date.now());
    const pushData: Record<string, unknown> = {
      ...localRow,
      revision: targetRev,
      updated_at: targetUpdatedAt,
    };
    const pushRes = await sendSinglePushChange({
      serverUrl: creds.serverUrl,
      token: creds.token,
      guardedFetch,
      deviceId: creds.deviceId,
      deviceName: creds.deviceName,
      change: {
        entityType: 'attempt',
        entityId: item.entityId,
        op: 'upsert',
        baseRevision: remoteLive.revision ?? 1,
        baseHash: remoteLive.hash,
        revision: targetRev,
        updatedAt: targetUpdatedAt,
        data: pushData,
      },
      signal,
    });
    assertCurrent();
    if (!isSinglePushConfirmed(pushRes, 'attempt', item.entityId)) {
      if (pushRes.networkError) {
        const msg = '保留本地推送网络中断或回包丢失，远端可能已生效，请点击重新校验并重试。';
        sqlite.transaction(() => recordQuarantineProgressInTx({ id: item.id, action: 'keep_local_preserve_remote', result: msg }))();
        return fail(502, 'keep_local_push_network_error', pushRes.httpError ?? msg);
      }
      sqlite.transaction(() => recordQuarantineProgressInTx({
        id: item.id, action: 'keep_local_preserve_remote',
        result: '保留本地推送至远端未获确认；本机版本未改动且未落盘未确认副本，请重新校验。',
      }))();
      return fail(409, 'keep_local_push_failed', pushRes.httpError ?? pushRes.conflicts[0]?.reason ?? pushRes.rejected[0]?.message ?? '推送本机版本至远端未获确认，请重新校验。');
    }

    const savedCopyId = commit(
      () => null,
      () => {
        const copyId = insertPreservedCopyInTx({
          entityType: 'attempt',
          entityId: item.entityId,
          snapshot: remoteLive.data!,
          localRevision: currentLocalRev,
          remoteRevision: remoteLive.revision ?? 1,
          reason: '人工选择保留本机版本前，已完整保全远端未落库版本为独立副本。',
        });
        for (let r = currentLocalRev; r < targetRev; r++) {
          const upd = updateAttempt(item.entityId, r, undefined, targetUpdatedAt);
          if (upd.changes !== 1) {
            throw new Error(`本地实践版本在收尾期间发生变化（预期 v${r}），已回滚本地基线与副本写入，请点击重新校验。`);
          }
        }
        const bumpedLocal = hooks.readRow('attempt', item.entityId) ?? pushData;
        const bumpedRev = hooks.getRevision('attempt', bumpedLocal);
        const bumpedHash = hashSyncRow(cols, bumpedLocal);
        const bumpedLocalSeq = getLatestLocalSeqForEntity('attempt', item.entityId);
        recordAckedBaseline({
          serverUrl: creds.serverUrl,
          entityType: 'attempt',
          entityId: item.entityId,
          op: 'upsert',
          revision: bumpedRev,
          hash: bumpedHash,
          localSeq: bumpedLocalSeq,
        });
        markQuarantineResolvedByIdInTx({
          id: item.id,
          action: 'keep_local_preserve_remote',
          result: `已保全远端原文副本 ${copyId ?? ''}，保留本机状态并同步至远端收敛。`,
          preservedCopyId: copyId,
        });
        return copyId;
      },
    );
    await hooks.runSyncNow(signal);
    return {
      ok: true,
      statusCode: 200,
      code: 'resolved_kept_local',
      message: `已保全远端原文副本 ${savedCopyId ?? ''}，保留本机版本并完成双端同步收敛。`,
      preservedCopyId: savedCopyId,
      status: hooks.getStatusView(),
    };
  }

  return fail(400, 'invalid_quarantine_action', `不支持的处理动作：${String(input.action)}`);
}
