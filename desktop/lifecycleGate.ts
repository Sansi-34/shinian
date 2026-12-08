/**
 * 生命周期门闩的**纯判定函数**（DESKTOP-BOOT-003D FIX-01）。
 *
 * 为什么单独成文件：`desktop/main.ts` 依赖 `electron`，无法在纯逻辑测试里 import。
 * 把这些"只回答是/否"的判定抽成零依赖纯函数，就可以被单测直接覆盖，
 * 而主进程仍然使用**同一份**实现（不是测试里另写一份）。
 *
 * 本文件不 import 任何模块，不读时钟，不碰 I/O。
 */

/** 退出流程相位的判定结果。 */
export type BeforeQuitDecision = 'allow-exit' | 'block-and-start-shutdown' | 'block-and-keep-waiting';

/**
 * `app.on('before-quit')` 该怎么做（FIX-01）。
 *
 * 规则：**只要安全收尾还没完成，就必须继续阻止默认退出**。
 * 旧实现只在「尚未开始停机」时 `preventDefault()`，一旦 `shuttingDown === true`
 * 就让 Electron 直接退出 —— 锁释放与数据库关闭可能根本没跑完。
 */
export function decideBeforeQuit(input: {
  readonly quitAllowed: boolean;
  readonly shuttingDown: boolean;
}): BeforeQuitDecision {
  if (input.quitAllowed) return 'allow-exit';
  return input.shuttingDown ? 'block-and-keep-waiting' : 'block-and-start-shutdown';
}

/**
 * 停机收尾应当「排进串行链」还是「就地执行」（FIX-01）。
 *
 * 就地执行只用于一种情形：停机是由**链内**动作抛错触发的，此时排队会自锁。
 * 由于 `exitLatch` 已在等待前落位，就地执行也不会与其他编排动作并行。
 */
export function decideShutdownPath(input: { readonly insideWorkspaceOp: boolean }): 'queue' | 'direct' {
  return input.insideWorkspaceOp ? 'direct' : 'queue';
}

/** 是否必须拒绝新的 Vault 激活 / Core fork / init（FIX-01）。 */
export function mustRejectNewWriter(input: { readonly exitLatch: boolean }): boolean {
  return input.exitLatch === true;
}

/**
 * 运行中切换工作空间是否被允许。
 *
 * 已开放为 `true`：切换仍受 `runWorkspaceExclusive` 串行链、退出门闩 `exitLatch`、
 * 以及「确认旧 Core 退出并释放旧锁后再激活新目录」保护，确保单进程单写入者且不再强迫用户手动重启。
 */
export function isRuntimeVaultSwitchAllowed(): boolean {
  return true;
}

/** 稳定的拒绝码（保留导出供类型与兼容校验使用）。 */
export const VAULT_SWITCH_REQUIRES_RESTART = 'vault_switch_requires_restart' as const;

/* ==========================================================================
 * 「单 Main / 单 Vault」准入判定（DESKTOP-BOOT-003D FIX-01）
 * ==========================================================================
 *
 * 这两条与退出门闩同属**主进程准入规则**，而 `main.ts` 依赖 `electron` 无法被单测 import。
 * 因此判定本身留在本文件，`main()` / `activateInitialVault()` 调用**同一份**实现。
 */

/** 单实例准入结论。 */
export type SingleInstanceAdmission = 'continue-startup' | 'quit-secondary-instance';

/**
 * `app.requestSingleInstanceLock()` 的结论该怎么处理。
 *
 * - `continue-startup`：拿到单实例锁，本进程继续启动（唯一 Main）；
 * - `quit-secondary-instance`：已有实例持有锁，本进程**立刻退出**，不得建窗/取锁/启动 Core。
 */
export function decideSingleInstanceAdmission(input: {
  readonly gotInstanceLock: boolean;
}): SingleInstanceAdmission {
  return input.gotInstanceLock === true ? 'continue-startup' : 'quit-secondary-instance';
}

/** 首次装配（V0.1 唯一一次 Vault 激活）的准入结论。 */
export type InitialActivationDecision = 'allow' | 'reject-exiting' | 'reject-second-activation';

/**
 * 本次进程还能不能装配工作空间。
 *
 * 顺序固定：**退出优先**——正在安全退出时，即便尚未装配过，也必须拒绝
 * （否则停机与启动会交错）。其次才是「一个 Main 生命周期只装配一次」。
 */
export function decideInitialActivation(input: {
  readonly alreadyActivated: boolean;
  readonly exitLatch: boolean;
}): InitialActivationDecision {
  if (input.exitLatch === true) return 'reject-exiting';
  if (input.alreadyActivated === true) return 'reject-second-activation';
  return 'allow';
}
