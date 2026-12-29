/**
 * SHINIAN-ARCH-001I.2 · 同步隔离分类、逐项回包核对与连续安全游标纯策略模块（core 层，零 DB 依赖）。
 *
 * 硬边界：
 *  1. 绝不根据版本号差值猜测中间态、伪造 `todo` 或放宽五态状态机；
 *  2. 严格区分「可恢复的离线折叠状态不兼容（仅限非终态 done → in_progress/interrupted/cancelled 且满足多步证据）」
 *     与「硬阻塞错误（终态 cancelled 复活、父归档、未知状态、单步非法直跳、格式/枚举非法、依赖未满足、无证据回包）」；
 *  3. Push 回包必须逐项核对发送快照与回包证据，禁止凭汇总计数推定每项成功；
 *  4. 双游标只允许越过连续已确认、确定无需应用或已持久化隔离的序号。
 */

import type { AttemptTransitionRejectionCode } from './attemptState';
import {
  buildConflictCopyDocument,
  isScrubbedAiDiaryRow,
  isUnconfirmedAiDiary,
  type EntityBaselineSnapshot,
  type SyncEntityKind,
} from './syncEchoPolicy';

export type SyncQuarantineDirection = 'push' | 'pull';
export type SyncQuarantineStatus = 'open' | 'resolved';
export type SyncQuarantineReasonCode = 'collapsed_attempt_transition';
export type SyncQuarantineAction =
  | 'preserve_copy'
  | 'apply_via_two_step'
  | 'adopt_remote'
  | 'keep_local_preserve_remote'
  | 'revalidate_retry';

export const COLLAPSED_DONE_TARGET_STATES = ['in_progress', 'interrupted', 'cancelled'] as const;
export type CollapsedDoneTargetState = (typeof COLLAPSED_DONE_TARGET_STATES)[number];

export function isCollapsedDoneTargetState(state: unknown): state is CollapsedDoneTargetState {
  return typeof state === 'string' && (COLLAPSED_DONE_TARGET_STATES as readonly string[]).includes(state);
}

export type SyncPushItemOutcomeStatus =
  | 'applied'
  | 'skipped_identical'
  | 'skipped_deleted'
  | 'skipped_dependency'
  | 'conflict'
  | 'rejected';

export interface SyncPushItemOutcome {
  readonly entityType: SyncEntityKind;
  readonly entityId: string;
  readonly status: SyncPushItemOutcomeStatus;
  readonly code?: string;
  readonly reason?: string;
  readonly remoteRevision?: number;
  readonly remoteState?: string;
}

export interface SyncPushRejectionDetail {
  readonly entityType: SyncEntityKind;
  readonly entityId: string;
  readonly code: string;
  readonly field?: string;
  readonly message: string;
  readonly transitionCode?: AttemptTransitionRejectionCode;
  readonly remoteState?: string;
  readonly remoteRevision?: number;
}

export interface SentPushSnapshotMeta {
  readonly entityType: SyncEntityKind;
  readonly entityId: string;
  readonly op: 'upsert' | 'delete';
  readonly revision: number;
  readonly hash: string | null;
  readonly windowSeq: number;
  readonly coveredSeq: number;
  readonly baseRevision: number;
  readonly baseHash: string | null;
  readonly dirtyLogCount: number;
  readonly localState: string | null;
}

export type TransitionFailureClassification =
  | {
      readonly kind: 'quarantine';
      readonly reasonCode: SyncQuarantineReasonCode;
      readonly remoteState: 'done';
      readonly remoteRevision: number;
      readonly reason: string;
    }
  | { readonly kind: 'block' };

/**
 * Pull 方向状态转换失败精确分类：
 *  - 严禁统一吞掉 `InvalidAttemptTransitionError`；
 *  - 终态（cancelled，如 S06）、父归档、未知状态、已删除及单步非法直跳（版本差 < 2）一律返回 `block`（整页回滚）；
 *  - 仅对 `from='done'`、`to ∈ {in_progress, interrupted, cancelled}` 且相对基线至少跨 2 版的折叠不兼容允许隔离。
 */
export function classifyPullTransitionFailure(params: {
  entityType: SyncEntityKind;
  transitionCode: AttemptTransitionRejectionCode;
  fromState: string;
  toState: string;
  localRevision: number;
  remoteRevision: number;
  baseRevision: number | null;
}): TransitionFailureClassification {
  if (params.entityType !== 'attempt') return { kind: 'block' };
  if (params.transitionCode !== 'attempt_state_transition_invalid') return { kind: 'block' };
  if (params.fromState !== 'done' || !isCollapsedDoneTargetState(params.toState)) return { kind: 'block' };

  const baselineRev = params.baseRevision !== null && params.baseRevision > 0
    ? Math.min(params.baseRevision, params.localRevision)
    : params.localRevision;
  if (params.remoteRevision < baselineRev + 2) return { kind: 'block' };

  return {
    kind: 'quarantine',
    reasonCode: 'collapsed_attempt_transition',
    remoteState: 'done',
    remoteRevision: params.remoteRevision,
    reason:
      `远端实践已从「已完成」经多步变更到达「${params.toState}」（v${params.remoteRevision}），`
      + `当前本机仍为「已完成」（v${params.localRevision}），因缺少连续中间状态历史无法自动跳过状态机直达；`
      + '已隔离本条等待人工确认恢复，其余无依赖记录继续同步。',
  };
}

/** 兼容旧版服务端（缺 transitionCode/remoteState 字段）时，仅接受精确匹配的非终态 done → target 拒绝文案。 */
function parseLegacyCollapsedDoneTransition(message: string): { fromState: 'done'; toState: CollapsedDoneTargetState } | null {
  if (/终态|归档|已删除|不在允许取值|cancelled\s*→/.test(message)) return null;
  const match = /（done\s*→\s*(in_progress|interrupted|cancelled)）|\(done\s*->\s*(in_progress|interrupted|cancelled)\)/.exec(
    message,
  );
  const to = match?.[1] ?? match?.[2];
  if (!to || !isCollapsedDoneTargetState(to)) return null;
  return { fromState: 'done', toState: to };
}

/**
 * Push 方向被拒项精确分类：
 *  - 仅在明确为非终态 `done → {in_progress, interrupted, cancelled}` 且本机确有 ≥2 次未确认变更记录与版本跨度时隔离；
 *  - 终态、归档、格式/枚举错误、单步非法直跳一律返回 `block`（禁止推进游标越过）。
 */
export function classifyPushRejection(params: {
  rejection: SyncPushRejectionDetail;
  entry: SentPushSnapshotMeta;
  baseline: EntityBaselineSnapshot | null;
}): TransitionFailureClassification {
  const { rejection, entry, baseline } = params;
  if (entry.entityType !== 'attempt' || entry.op !== 'upsert') return { kind: 'block' };
  if (rejection.code !== 'sync_row_invalid_transition') return { kind: 'block' };
  if (!isCollapsedDoneTargetState(entry.localState)) return { kind: 'block' };

  let remoteState: string | null = null;
  if (rejection.transitionCode !== undefined) {
    if (rejection.transitionCode !== 'attempt_state_transition_invalid') return { kind: 'block' };
    remoteState = rejection.remoteState ?? null;
  } else {
    const legacy = parseLegacyCollapsedDoneTransition(rejection.message);
    if (!legacy || legacy.toState !== entry.localState) return { kind: 'block' };
    remoteState = legacy.fromState;
  }

  if (remoteState !== 'done') return { kind: 'block' };

  const effectiveRemoteRev =
    typeof rejection.remoteRevision === 'number' && Number.isInteger(rejection.remoteRevision) && rejection.remoteRevision >= 1
      ? rejection.remoteRevision
      : (baseline?.ackedOp === 'upsert' && baseline.ackedRevision !== null ? baseline.ackedRevision : entry.baseRevision);
  if (effectiveRemoteRev < 1) return { kind: 'block' };
  if (entry.revision < effectiveRemoteRev + 2) return { kind: 'block' };
  if (entry.dirtyLogCount < 2) return { kind: 'block' };

  return {
    kind: 'quarantine',
    reasonCode: 'collapsed_attempt_transition',
    remoteState: 'done',
    remoteRevision: effectiveRemoteRev,
    reason:
      `本机实践离线经多步变更到达「${entry.localState}」（v${entry.revision}），`
      + `远端仍停留在「已完成」（v${effectiveRemoteRev}），因当前变更日志不含中间状态历史无法自动跨态直推；`
      + '已持久化隔离本条等待人工处理，其余合法记录继续同步。',
  };
}

export interface QuarantinablePushRejection {
  readonly key: string;
  readonly entry: SentPushSnapshotMeta;
  readonly rejection: SyncPushRejectionDetail;
  readonly classification: Extract<TransitionFailureClassification, { kind: 'quarantine' }>;
}

export interface ReconciledPushBatch {
  readonly ackedKeys: string[];
  readonly conflictKeys: Set<string>;
  readonly quarantined: QuarantinablePushRejection[];
  readonly blockingRejections: SyncPushRejectionDetail[];
  readonly unmetDependencyKeys: string[];
  readonly unconfirmedKeys: string[];
}

/**
 * 逐项核对 Push 发送快照与服务端回包。
 *  - 有 `itemResults`（新版服务端）时按实体键逐项核验，缺项、矛盾或依赖未满足绝不视为已确认；
 *  - 缺 `itemResults`（旧版服务端）时仅在数学上能证明每一项归属（如 `applied === remaining && effectiveSkipped === 0`，
 *    或全部剩余项均为已知幂等删除/在途重推）时确认，否则标记为 `unconfirmedKeys` 禁止推进游标。
 */
export function reconcilePushBatchResponse(params: {
  sentEntries: ReadonlyMap<string, SentPushSnapshotMeta>;
  applied: number;
  skipped: number;
  conflicts: ReadonlyArray<{ entityType: SyncEntityKind; entityId: string; kind?: string }>;
  rejected: ReadonlyArray<SyncPushRejectionDetail> | undefined;
  itemResults?: ReadonlyArray<SyncPushItemOutcome>;
  baselineOf: (entityType: SyncEntityKind, entityId: string) => EntityBaselineSnapshot | null;
}): ReconciledPushBatch {
  const conflictKeys = new Set<string>();
  let businessKeyConflictCount = 0;
  for (const c of params.conflicts) {
    const k = `${c.entityType}:${c.entityId}`;
    if (!conflictKeys.has(k) && c.kind === 'business-key') businessKeyConflictCount += 1;
    conflictKeys.add(k);
  }

  const rejectedByKey = new Map<string, SyncPushRejectionDetail>();
  for (const rej of params.rejected ?? []) {
    const k = `${rej.entityType}:${rej.entityId}`;
    if (!rejectedByKey.has(k)) rejectedByKey.set(k, rej);
  }

  const ackedKeys: string[] = [];
  const quarantined: QuarantinablePushRejection[] = [];
  const blockingRejections: SyncPushRejectionDetail[] = [];
  const unmetDependencyKeys: string[] = [];
  const unconfirmedKeys: string[] = [];

  for (const [key, rej] of rejectedByKey.entries()) {
    const entry = params.sentEntries.get(key);
    if (!entry) {
      blockingRejections.push(rej);
      continue;
    }
    const cls = classifyPushRejection({
      rejection: rej,
      entry,
      baseline: params.baselineOf(entry.entityType, entry.entityId),
    });
    if (cls.kind === 'quarantine') {
      quarantined.push({ key, entry, rejection: rej, classification: cls });
    } else {
      blockingRejections.push(rej);
    }
  }

  const hasPerItemEvidence = Array.isArray(params.itemResults);
  if (hasPerItemEvidence) {
    const outcomeByKey = new Map<string, SyncPushItemOutcome>();
    const contradictoryKeys = new Set<string>();
    for (const item of params.itemResults!) {
      const key = `${item.entityType}:${item.entityId}`;
      const prev = outcomeByKey.get(key);
      if (!prev) {
        outcomeByKey.set(key, item);
        continue;
      }
      const conflictEvidence =
        prev.status !== item.status
        || (prev.code !== undefined && item.code !== undefined && prev.code !== item.code)
        || (prev.remoteRevision !== undefined && item.remoteRevision !== undefined && prev.remoteRevision !== item.remoteRevision)
        || (prev.remoteState !== undefined && item.remoteState !== undefined && prev.remoteState !== item.remoteState);
      if (conflictEvidence) {
        contradictoryKeys.add(key);
      }
    }

    for (const [key, entry] of params.sentEntries.entries()) {
      if (conflictKeys.has(key) || rejectedByKey.has(key)) continue;
      if (contradictoryKeys.has(key)) {
        unconfirmedKeys.push(key);
        continue;
      }
      const outcome = outcomeByKey.get(key);
      if (!outcome) {
        unconfirmedKeys.push(key);
        continue;
      }
      if (
        outcome.status === 'applied'
        || (outcome.status === 'skipped_identical' && entry.op === 'upsert')
        || (outcome.status === 'skipped_deleted' && entry.op === 'delete')
      ) {
        ackedKeys.push(key);
      } else if (outcome.status === 'skipped_dependency') {
        unmetDependencyKeys.push(key);
      } else {
        unconfirmedKeys.push(key);
      }
    }
    return { ackedKeys, conflictKeys, quarantined, blockingRejections, unmetDependencyKeys, unconfirmedKeys };
  }

  // 旧版服务端兼容路径（缺 itemResults）：严禁无证据推定成功
  const remaining: Array<[string, SentPushSnapshotMeta]> = [];
  for (const [key, entry] of params.sentEntries.entries()) {
    if (conflictKeys.has(key) || rejectedByKey.has(key)) continue;
    remaining.push([key, entry]);
  }
  if (remaining.length === 0) {
    return { ackedKeys, conflictKeys, quarantined, blockingRejections, unmetDependencyKeys, unconfirmedKeys };
  }

  const rawApplied = Number.isInteger(params.applied) ? params.applied : -1;
  const rawSkipped = Number.isInteger(params.skipped) ? params.skipped : -1;
  const effectiveSkipped = rawSkipped - (params.rejected?.length ?? 0) - businessKeyConflictCount;

  if (rawApplied === remaining.length && effectiveSkipped === 0) {
    for (const [key] of remaining) ackedKeys.push(key);
    return { ackedKeys, conflictKeys, quarantined, blockingRejections, unmetDependencyKeys, unconfirmedKeys };
  }

  const hasRejectedField = Array.isArray(params.rejected);
  if (
    hasRejectedField
    && rawApplied >= 0
    && effectiveSkipped > 0
    && rawApplied + effectiveSkipped === remaining.length
  ) {
    // 严格防线：旧服务端无 itemResults 时，无法区分 skipped_identical 与 skipped_dependency。
    // 本轮发包前写入的 pendingPush 绝不能证明服务端跳过是因为内容相同，仅当所有剩余项均为
    // 幂等 delete 或已有远端明确 acked 同哈希基线时才允许确认，其余一律归为 unconfirmed 禁止推进游标。
    const allSafeIdempotent = remaining.every(([, entry]) => {
      if (entry.op === 'delete') return true;
      const base = params.baselineOf(entry.entityType, entry.entityId);
      return base?.ackedOp === entry.op && base.ackedHash === entry.hash;
    });
    if (allSafeIdempotent) {
      for (const [key] of remaining) ackedKeys.push(key);
      return { ackedKeys, conflictKeys, quarantined, blockingRejections, unmetDependencyKeys, unconfirmedKeys };
    }
  }

  for (const [key] of remaining) unconfirmedKeys.push(key);
  return { ackedKeys, conflictKeys, quarantined, blockingRejections, unmetDependencyKeys, unconfirmedKeys };
}

/**
 * 计算允许安全推进的连续推送游标：
 * 从 `rawWindowRows` 头部依次推进，一旦遇到任一未确认 / 阻塞拒绝 / 依赖未满足实体立即停止。
 */
export function computeSafePushedCursor(params: {
  lastPushedSeq: number;
  rawWindowRows: ReadonlyArray<{ seq: number; entityType: string; entityId: string }>;
  unsafeKeys: ReadonlySet<string>;
}): number {
  let safeSeq = params.lastPushedSeq;
  for (const row of params.rawWindowRows) {
    const key = `${row.entityType}:${row.entityId}`;
    if (params.unsafeKeys.has(key)) break;
    if (row.seq > safeSeq) safeSeq = row.seq;
  }
  return safeSeq;
}

/** 隐私红线：隔离队列严禁写入未确认或已清洗的纯 AI 日记草稿正文。 */
export function isPrivacyRestrictedForQuarantine(
  entityType: SyncEntityKind,
  row: Record<string, unknown> | null | undefined,
): boolean {
  if (entityType !== 'diary') return false;
  return isScrubbedAiDiaryRow(row) || isUnconfirmedAiDiary(row);
}

/** 为人工恢复构造保全副本正文（复用冲突副本格式，严守纯 AI 草稿零正文红线）。 */
export function buildQuarantinePreservedCopy(params: {
  entityType: SyncEntityKind;
  entityId: string;
  snapshot: Record<string, unknown>;
  localRevision: number;
  remoteRevision: number;
  reason: string;
}): { copyBody: string | null; summary: string } {
  if (isPrivacyRestrictedForQuarantine(params.entityType, params.snapshot)) {
    return { copyBody: null, summary: params.reason };
  }
  return buildConflictCopyDocument({
    entityType: params.entityType,
    entityId: params.entityId,
    localData: params.snapshot,
    localRevision: params.localRevision,
    remoteRevision: params.remoteRevision,
    reason: params.reason,
  });
}

export function formatPushBlockError(params: {
  blockingRejections: ReadonlyArray<SyncPushRejectionDetail>;
  unmetDependencyKeys: readonly string[];
  unconfirmedKeys: readonly string[];
}): string {
  const parts: string[] = [];
  if (params.blockingRejections.length > 0) {
    const diag = params.blockingRejections
      .slice(0, 3)
      .map((rej) => `${rej.entityType}:${rej.entityId} [${rej.code}] ${rej.message}`)
      .join('；');
    parts.push(`同步端拒绝了 ${params.blockingRejections.length} 条记录，保留推送游标等待重试（${diag}）`);
  }
  if (params.unmetDependencyKeys.length > 0) {
    parts.push(
      `${params.unmetDependencyKeys.length} 条记录因必填父依赖未满足未被远端落库（${params.unmetDependencyKeys.slice(0, 3).join('、')}）`,
    );
  }
  if (params.unconfirmedKeys.length > 0) {
    parts.push(
      `${params.unconfirmedKeys.length} 条记录缺少远端逐项确认证据，拒绝推进游标（${params.unconfirmedKeys.slice(0, 3).join('、')}）`,
    );
  }
  return parts.join('；') + '。';
}
