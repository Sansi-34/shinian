/**
 * SHINIAN-ARCH-001C · 维护操作结果的四态模型。
 *
 * 为什么需要显式四态：`withStoppedCoreForMaintenance` 的 `finally` 块旧实现只要
 * 「有会话 + 没有 core」就重启 Core —— **完全不看维护任务是否成功**。
 * 于是「恢复失败 → 重启 Core → 前端收到 workspace:ready → 用户在半个错误数据库上继续写」。
 *
 * 四态定义（本次实现的核心语义）：
 *  1. `no-write`              未发生写入：任务安全失败，库与故障前完全一致 → 可重启 Core。
 *  2. `committed-verified`    已提交且校验成功：变更落盘并通过完整性校验 → 可重启 Core。
 *  3. `rolled-back-verified`  已回滚且校验成功：变更作废、回到安全点并校验通过 → 可重启 Core。
 *  4. `incomplete`            恢复未完成，需要人工恢复：**禁止重启 Core、禁止放行 ready 事件**。
 *
 * 只有 1/2/3 是「安全状态」；4 必须封写 + 保留故障态 + 保留恢复前安全备份。
 *
 * 本模块零依赖、零 I/O，可被纯逻辑单测直接覆盖；主进程使用同一份实现。
 */

import type { SessionWriteState } from '../session/vaultSessionController.js';

export type MaintenanceOutcome =
  /** 未发生写入（任务在动手前就安全失败）。 */
  | { readonly kind: 'no-write'; readonly detail: string }
  /** 已提交且校验成功。 */
  | { readonly kind: 'committed-verified'; readonly detail: string; readonly verifiedBy: string }
  /** 已回滚且校验成功。 */
  | { readonly kind: 'rolled-back-verified'; readonly detail: string; readonly verifiedBy: string }
  /** 恢复未完成，需要人工恢复。 */
  | {
    readonly kind: 'incomplete';
    readonly detail: string;
    /** 恢复前的安全备份路径（必须保留，供人工/受控恢复入口使用）。 */
    readonly safetyBackupPath: string | null;
    /** 建议用户执行的动作（用于 UI 与日志）。 */
    readonly recoveryHint: string;
  };

/** 只有这三种是安全状态。 */
export function isSafeOutcome(outcome: MaintenanceOutcome): boolean {
  return outcome.kind === 'no-write'
    || outcome.kind === 'committed-verified'
    || outcome.kind === 'rolled-back-verified';
}

/**
 * 维护结束后能否重启 Core。
 *
 * 这是 requirement 二 的核心判定，被单测直接覆盖，主进程不得绕过。
 */
export function mayRestartAfterMaintenance(input: {
  readonly outcome: MaintenanceOutcome;
  readonly sessionState: SessionWriteState;
  readonly exitLatch: boolean;
  readonly vaultSessionPresent: boolean;
  readonly coreIsNull: boolean;
}): { readonly allowed: boolean; readonly reason: string } {
  if (input.exitLatch) return { allowed: false, reason: 'exit-latched' };
  if (input.sessionState === 'sealed-ownership-lost') return { allowed: false, reason: 'ownership-lost' };
  if (input.sessionState === 'sealed-exiting') return { allowed: false, reason: 'sealed-exiting' };
  if (!isSafeOutcome(input.outcome)) return { allowed: false, reason: `unsafe-outcome-${input.outcome.kind}` };
  if (!input.vaultSessionPresent) return { allowed: false, reason: 'no-vault-session' };
  if (!input.coreIsNull) return { allowed: false, reason: 'core-already-running' };
  return { allowed: true, reason: 'ok' };
}

/**
 * 维护结束后能否发 `workspace:ready` 事件。
 *
 * 与「能否重启」分开判定：要求 6 明确「禁止错误发送 workspace ready 事件」。
 * 即使允许重启，也必须重启**成功之后**才发；本函数只回答"这一刻是否具备发布资格"。
 */
export function mayEmitWorkspaceReady(input: {
  readonly outcome: MaintenanceOutcome;
  readonly sessionState: SessionWriteState;
  readonly coreReady: boolean;
}): boolean {
  if (!isSafeOutcome(input.outcome)) return false;
  if (input.sessionState !== 'writable') return false;
  return input.coreReady;
}

/** 不安全结果必须触发的后果（供主进程逐条执行，避免漏项）。 */
export type IncompleteConsequence =
  | 'block-business-writes'
  | 'persist-fault-state'
  | 'keep-safety-backup'
  | 'suppress-workspace-ready'
  | 'surface-controlled-recovery';

export function consequencesOfIncomplete(): readonly IncompleteConsequence[] {
  return [
    'block-business-writes',
    'persist-fault-state',
    'keep-safety-backup',
    'suppress-workspace-ready',
    'surface-controlled-recovery',
  ];
}

/**
 * 把「任务执行结果」归一成四态之一。
 *
 * 输入来自维护任务的真实返回值（备份/恢复引擎的 code），而不是调用方的猜测。
 */
export function classifyMaintenanceResult(input: {
  /** 任务是否抛错。 */
  readonly threw: boolean;
  /** 任务是否实际动过数据（备份类任务为 false，恢复类为 true）。 */
  readonly wroteData: boolean;
  /** 引擎返回的结果码（成功为 'ok'）。 */
  readonly code?: string | null;
  /** 引擎自报的完整性校验是否通过。 */
  readonly verified?: boolean;
  /** 是否检测到「已回滚」。 */
  readonly rolledBack?: boolean;
  readonly detail: string;
  readonly safetyBackupPath?: string | null;
  readonly recoveryHint?: string;
}): MaintenanceOutcome {
  // 抛错且未写入：安全失败
  if (input.threw && !input.wroteData) {
    return { kind: 'no-write', detail: input.detail };
  }
  const ok = input.code === 'ok' || input.code === undefined || input.code === null;
  if (!input.threw && ok && input.verified !== false) {
    return {
      kind: input.rolledBack === true ? 'rolled-back-verified' : 'committed-verified',
      detail: input.detail,
      verifiedBy: input.verified === true ? 'engine-integrity-check' : 'engine-ok-code',
    };
  }
  if (input.threw && input.rolledBack === true && input.verified === true) {
    return { kind: 'rolled-back-verified', detail: input.detail, verifiedBy: 'engine-integrity-check' };
  }
  return {
    kind: 'incomplete',
    detail: input.detail,
    safetyBackupPath: input.safetyBackupPath ?? null,
    recoveryHint: input.recoveryHint
      ?? '恢复未完成：已阻断业务写入并保留恢复前安全备份。请在工作空间页使用「受控恢复」重试，或联系支持并提供日志。',
  };
}

/** 只接收进程内备份、恢复引擎的回执，未收到明确成功的情况不能推断为提交。 */
export interface OfflineMaintenanceReceipt {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly safetyBackupPath?: string | null;
  readonly rejectedBeforeWrite?: true;
}

/**
 * 任务抛错也要先把决策交还主进程，再让异常向外传播。
 * 只有引擎明确在只读验包阶段拒绝恢复，才可沿用原数据库继续运行。
 */
export async function runOfflineMaintenance<T extends OfflineMaintenanceReceipt>(
  task: () => T | Promise<T>,
  mayReplaceData: boolean,
): Promise<
  | { returned: true; result: T; outcome: MaintenanceOutcome }
  | { returned: false; error: unknown; outcome: MaintenanceOutcome }
> {
  try {
    const result = await task();
    const detail = result.ok === true ? '维护任务返回成功。' : result.message ?? '维护任务未完成。';
    if (result.ok === false && result.rejectedBeforeWrite === true && result.safetyBackupPath == null) {
      return { returned: true, result, outcome: { kind: 'no-write', detail } };
    }
    return {
      returned: true,
      result,
      outcome: classifyMaintenanceResult({
        threw: false, wroteData: mayReplaceData, code: result.code ?? 'ok',
        verified: result.ok === true, detail, safetyBackupPath: result.safetyBackupPath ?? null,
      }),
    };
  } catch (error) {
    return {
      returned: false,
      error,
      outcome: classifyMaintenanceResult({
        threw: true, wroteData: mayReplaceData, detail: '维护任务意外中断，未收到完成回执。',
      }),
    };
  }
}
