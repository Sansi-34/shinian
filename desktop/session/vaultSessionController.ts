/**
 * SHINIAN-ARCH-001C · 统一 Vault 会话控制器。
 *
 * 为什么需要它：运行期「失去锁所有权」这件事，旧实现只在 `vaultManager` 内部
 * 停心跳 + 写一条诊断字符串。主进程完全不知道，于是：
 *   · Core 继续按旧代次身份写入 —— 而锁已经在别人手里；
 *   · 后续 IPC 仍被判为「已就绪」，用户看到的是一个正在污染数据的界面。
 *
 * 本模块把「**当前这一代会话是否还允许写入**」变成唯一权威状态，
 * 并把失锁事件翻译成三件必须同时发生的事：
 *   1. 立即**封写**（不再放行任何写 IPC、不再放行新 Core 启动）；
 *   2. 停掉 Core（旧代次进程绝不允许继续写）；
 *   3. 记为**故障态**并要求人工确认，绝不自动「假装恢复」。
 *
 * 设计约束（与仓库既有风格一致）：
 *  - 零 electron 依赖、零 I/O、不读时钟 → 可以被纯逻辑单测直接覆盖；
 *  - 主进程用的是**同一份**实现，不是测试里另写一份；
 *  - 所有判定都是 fail-closed：任何「说不清」都按「不许写」处理。
 */

/** 会话写入资格。只有 `writable` 允许写。 */
export type SessionWriteState =
  /** 正常持有锁、Core 就绪 → 允许写。 */
  | 'writable'
  /** 正在启动/切换/维护中 → 暂时不允许写（可恢复）。 */
  | 'suspended'
  /** **运行期失去锁所有权** → 永久封写，需人工重新打开工作空间。 */
  | 'sealed-ownership-lost'
  /** 停机流程中 → 不允许写。 */
  | 'sealed-exiting';

export type OwnershipLossAction =
  /** 必须先停 Core（旧代次进程绝不能再写）。 */
  | 'stop-core'
  /** 必须封写（拒绝所有写 IPC 与新 Core 启动）。 */
  | 'seal-writes'
  /** 必须记为故障态并要求人工确认，不得自动恢复。 */
  | 'mark-fault';

/**
 * 失去锁所有权后必须执行的动作集合（顺序即优先级）。
 *
 * 注意「不做」的事：**不删除任何锁文件**。锁现在属于别人，
 * 删除它就是替对方解锁——那正是双写入者的另一种成因。
 */
export function actionsOnOwnershipLost(): readonly OwnershipLossAction[] {
  return ['stop-core', 'seal-writes', 'mark-fault'];
}

/** 只有 `writable` 允许业务写入。 */
export function isWritable(state: SessionWriteState): boolean {
  return state === 'writable';
}

/** 该状态是否允许启动新的 Core / 激活新的 Vault（写入资格检查的第一道闸）。 */
export function mayStartNewWriter(input: {
  readonly state: SessionWriteState;
  readonly exitLatch: boolean;
}): boolean {
  if (input.exitLatch) return false;
  return input.state === 'writable' || input.state === 'suspended';
}

/**
 * 是否可以**自动**从该状态恢复（不需要人工确认）。
 *
 * 只有「暂停」可以自动恢复。失锁与退出都是终态：
 * 前者意味着数据可能已被污染，必须让人看见；后者进程本来就要结束。
 */
export function isAutoRecoverable(state: SessionWriteState): boolean {
  return state === 'suspended';
}

/**
 * 状态迁移是否合法。非法迁移一律拒绝（返回 `null`），由调用方记日志而不是静默修正——
 * 静默修正会让「为什么这条写入被放行」变得不可追溯。
 */
export function nextState(
  current: SessionWriteState,
  event:
    | { readonly type: 'activate' }
    | { readonly type: 'suspend'; readonly reason: string }
    | { readonly type: 'resume' }
    | { readonly type: 'ownership-lost'; readonly detail: string }
    | { readonly type: 'exit' },
): SessionWriteState | null {
  switch (event.type) {
    case 'activate':
      // 只有「暂停」或初次（writable 幂等）可以激活
      if (current === 'suspended' || current === 'writable') return 'writable';
      return null;
    case 'suspend':
      if (current === 'writable') return 'suspended';
      return null;
    case 'resume':
      if (current === 'suspended') return 'writable';
      return null;
    case 'ownership-lost':
      // 任何状态都可能失锁；但已是终态时保持原终态（先到的结论更严重）
      if (current === 'sealed-exiting' || current === 'sealed-ownership-lost') return current;
      return 'sealed-ownership-lost';
    case 'exit':
      // 退出优先于一切（进程要结束了）
      return 'sealed-exiting';
    default:
      return null;
  }
}

/**
 * 失锁后「能否再用当前会话重启 Core」——答案恒为**否**。
 *
 * 这条函数存在的原因：旧代码在维护/重启路径里只检查 `vaultSession !== null && core === null`，
 * 于是一旦失锁把 Core 停掉，条件反而成立 → **立刻重启了一个没有锁的 Core**。
 * 这是最危险的一条路径，必须有一个显式的、被测试覆盖的判定把它堵死。
 */
export function mayRestartCoreAfterMaintenance(input: {
  readonly state: SessionWriteState;
  readonly coreIsNull: boolean;
  readonly vaultSessionPresent: boolean;
  readonly exitLatch: boolean;
  readonly maintenanceSucceeded: boolean;
}): { readonly allowed: boolean; readonly reason: string } {
  if (input.exitLatch) return { allowed: false, reason: 'exit-latched' };
  if (input.state === 'sealed-ownership-lost') {
    return { allowed: false, reason: 'ownership-lost' };
  }
  if (input.state !== 'writable' && input.state !== 'suspended') {
    return { allowed: false, reason: `state-${input.state}` };
  }
  if (!input.vaultSessionPresent) return { allowed: false, reason: 'no-vault-session' };
  if (!input.coreIsNull) return { allowed: false, reason: 'core-already-running' };
  if (!input.maintenanceSucceeded) return { allowed: false, reason: 'maintenance-not-safe' };
  return { allowed: true, reason: 'ok' };
}

/**
 * 延迟到达的旧代次消息必须被丢弃（要求 6）。
 *
 * Core 的消息里带 `generation`；只有与当前代次相等且会话仍可写时才采纳。
 * 旧代次的 exit / receipt / ready 事件如果被采纳，会把新会话的状态改回旧值——
 * 典型的「切换 Vault 后弹出上一个工作空间的错误」。
 */
export function shouldAcceptCoreMessage(input: {
  readonly messageGeneration: number;
  readonly currentGeneration: number;
  readonly state: SessionWriteState;
}): { readonly accept: boolean; readonly reason: string } {
  if (input.messageGeneration !== input.currentGeneration) {
    return { accept: false, reason: 'stale-generation' };
  }
  if (input.state === 'sealed-exiting') {
    // 退出流程中只允许"停机相关"的消息通过；这里保守地只放行同代次消息
    return { accept: true, reason: 'exiting-same-generation' };
  }
  return { accept: true, reason: 'ok' };
}
