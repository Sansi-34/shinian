/**
 * 停机结论的**纯判定函数**（DESKTOP-BOOT-003D FIX-04）。
 *
 * 两个被审计点名的缺陷在这里收口，且都由 main/runner 实际调用（不是测试专用副本）：
 *  1. 「空实例回执」不得覆盖先前的真实关闭结论；
 *  2. 「干净停机」不能只凭"进程退出了"判定，必须同时有可信退出证据与数据库关闭成功。
 */

/** 数据库侧结论的取值域（与 `CoreCloseState` 一致）。 */
export type CloseState = 'ok' | 'failed' | 'skipped' | 'not-initialized' | 'unknown';

/** 子进程回执的最小形状。 */
export interface CloseReceiptLike {
  readonly graceful: boolean;
  readonly dbClose: CloseState;
  readonly walCheckpoint: CloseState;
  readonly coreStartId?: string | null;
}

/** 是否为「空实例」回执（没有装配过实例，没有任何数据库结论）。 */
export function isEmptyReceipt(receipt: CloseReceiptLike | null): boolean {
  if (receipt === null) return false;
  return receipt.dbClose === 'not-initialized' && receipt.walCheckpoint === 'not-initialized';
}

/**
 * 选择应当保留的回执。
 *
 * 规则：`previous` 已经是真实结论（非空实例）而 `next` 是空实例回执时，**保留 previous**。
 * 这正是审计 §4「重复停机回执覆盖真实关闭结果」的修复点。
 */
export function chooseReceipt(
  previous: CloseReceiptLike | null,
  next: CloseReceiptLike | null,
): { readonly receipt: CloseReceiptLike | null; readonly ignored: boolean } {
  if (next === null) return { receipt: previous, ignored: false };
  if (previous === null) return { receipt: next, ignored: false };
  const previousIsReal = !isEmptyReceipt(previous);
  if (previousIsReal && isEmptyReceipt(next)) {
    return { receipt: previous, ignored: true };
  }
  return { receipt: next, ignored: false };
}

/**
 * 是否算「干净停机」。
 *
 * 判据（缺一不可）：拿到可信 exit 证据 + 回执 `graceful` + `dbClose === 'ok'`。
 * 旧实现把"第一等待窗内任意退出"标为 graceful，于是被 kill 的子进程也会显示为正常关闭。
 */
export function isCleanShutdown(input: {
  readonly confirmed: boolean;
  readonly trustedEvidence: boolean;
  readonly receipt: CloseReceiptLike | null;
}): boolean {
  if (!input.confirmed || !input.trustedEvidence) return false;
  if (input.receipt === null) return false;
  return input.receipt.graceful === true && input.receipt.dbClose === 'ok';
}

/**
 * 进程退出码的判定（FIX-04：异常关闭/释锁失败不得以 0 退出）。
 */
export function decideExitCode(input: {
  readonly requestedCode: number;
  readonly cleanShutdown: boolean;
  readonly lockReleased: boolean;
}): number {
  if (input.cleanShutdown && input.lockReleased && input.requestedCode === 0) return 0;
  if (input.requestedCode === 0) return 1;
  return input.requestedCode;
}
