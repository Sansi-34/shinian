/**
 * SHINIAN-ARCH-001E · 会话轮次状态（`features/home/state`）。
 *
 * 本 hook 修掉两个被点名的缺陷，其余行为一一保持。
 *
 * ── 缺陷 1：React 状态更新器内反写外部会话存储 ──────────────────────────
 *
 * 重构前：
 * ```ts
 * const setTurns = useCallback((nextOrUpdater) => {
 *   const currentSnap = getVaultConversationSnapshot(vaultId);   // ① 提前抓快照
 *   setExtraTurns((prevExtra) => {
 *     const prevAll = [...currentSnap.turns, ...prevExtra];      // ② 用旧快照
 *     const nextAll = typeof nextOrUpdater === 'function' ? nextOrUpdater(prevAll) : nextOrUpdater;
 *     replaceVaultTurns(vaultId, () => nextCompanions);          // ③ 更新器内写外部 store
 *     return nextOthers;
 *   });
 * }, [vaultId]);
 * ```
 *
 * 三个问题：
 *   · **React 19 StrictMode 会双调用更新器** → 外部 store 被写两次；
 *   · 更新器不再是纯函数 → 在并发渲染（transition / Suspense 重放）下可能产生额外写入，
 *     且 React 官方明确要求更新器可被丢弃后重放；
 *   · ①③ 之间若有 store 变更（另一处 `patchVaultTurn`、流式落库），②拿到的是**过期快照**，
 *     结果就是「刚收到的消息被旧快照覆盖」——这正是缺陷 2。
 *
 * 重构后：更新器是纯的（只调 `computeNextTurns`），外部写入发生在更新器**之外**，
 * 且每次进入 `setTurns` 都重新读取**实时**快照。
 *
 * ── 缺陷 2：局部轮次与持久化会话合并的快照覆盖 ──────────────────────────
 *
 * 用 `extraTurnsRef` 镜像局部轮次的当前值：
 *   · 不再需要在 updater 闭包里读 `prevExtra`（从而不必把副作用塞进 updater）；
 *   · 读取的是 `getVaultConversationSnapshot(vaultId)` 的**当前**值，而不是渲染时的旧值。
 *
 * 幂等性依据：`replaceVaultTurns(vaultId, () => next)` 是**绝对赋值**（不是追加），
 * 因此即使同一逻辑状态被计算两次，写两次 store 的结果也完全一致。
 *
 * ── 保持不动的行为 ───────────────────────────────────────────────────
 *  - `turns` = 持久化轮次 + 局部轮次（顺序不变）；
 *  - 页面切换不中断生成：本 hook 只订阅/取消订阅 UI 通知，**绝不**中止在途任务；
 *  - 切换 Vault：所有读写都带 `vaultId`，store 按 vault 隔离，不会串数据；
 *  - `hydrateVaultConversations` 的调用时机与参数保持原样。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getVaultConversationSnapshot,
  hydrateVaultConversations,
  replaceVaultTurns,
  subscribeVaultConversations,
  type VaultConversationSnapshot,
} from '../../../v2/home/conversationStore';
import { computeNextTurns, mergeTurns, type TurnLike } from './turnsPartition';

export interface UseConversationTurnsOptions {
  /** 当前 Vault（null 表示尚未打开）：所有 store 读写都按它隔离。 */
  readonly vaultId: string | null;
  /** URL 上请求打开的会话 id（首屏恢复用）。 */
  readonly requestedConversationId?: string | null;
}

export interface UseConversationTurnsResult<T extends TurnLike> {
  /** 持久化会话快照（组件里原名 `convSnap`，字段名保持完全一致）。 */
  readonly convSnap: VaultConversationSnapshot;
  /** 合并后的完整轮次列表（持久化在前，局部在后）。 */
  readonly turns: T[];
  /**
   * 与重构前**同名同签名**的 setter：接受完整列表或基于完整列表的更新函数。
   * 所有既有 `setTurns(prev => ...)` 调用无需改写。
   */
  readonly setTurns: (nextOrUpdater: T[] | ((prev: T[]) => T[])) => void;
  /** 只存在于本页内存的轮次（诊断/测试用）。 */
  readonly extraTurns: readonly T[];
  /**
   * 清空**局部**轮次（不触碰持久化会话）。
   *
   * 对应重构前的 `setExtraTurns([])`：新建会话 / 切换会话时丢弃本页临时轮次。
   * 刻意不写 store —— 持久化轮次由 `selectVaultConversation` / `startNewBlankConversation` 负责。
   */
  readonly clearExtraTurns: () => void;
}

export function useConversationTurns<T extends TurnLike>(
  options: UseConversationTurnsOptions,
): UseConversationTurnsResult<T> {
  const { vaultId, requestedConversationId = null } = options;

  const [convSnap, setConvSnap] = useState<VaultConversationSnapshot>(() =>
    getVaultConversationSnapshot(vaultId),
  );
  const [extraTurns, setExtraTurns] = useState<T[]>([]);

  /**
   * 局部轮次的**实时镜像**。
   *
   * 存在的唯一目的：让 `setTurns` 能在不进入 React 更新器的前提下读到最新局部轮次，
   * 从而把外部 store 的写入搬到更新器之外。
   */
  const extraTurnsRef = useRef<T[]>(extraTurns);

  // 订阅 store：只刷新快照，不触碰任何在途任务。
  useEffect(() => {
    const unsubscribe = subscribeVaultConversations(vaultId, () => {
      setConvSnap(getVaultConversationSnapshot(vaultId));
    });
    void hydrateVaultConversations(vaultId, {
      requestedConversationId: requestedConversationId ?? undefined,
    });
    return unsubscribe;
  }, [vaultId, requestedConversationId]);

  // 启动时同步一次（store 可能已在别处 hydrate 过）。
  useEffect(() => {
    setConvSnap(getVaultConversationSnapshot(vaultId));
    setExtraTurns([]);
    extraTurnsRef.current = [];
  }, [vaultId]);

  const turns = useMemo<T[]>(
    () => mergeTurns<T>(convSnap.turns as unknown as T[], extraTurns),
    [convSnap.turns, extraTurns],
  );

  const setTurns = useCallback(
    (nextOrUpdater: T[] | ((prev: T[]) => T[])) => {
      // ① 实时快照：不使用渲染期的旧值（修缺陷 2）。
      const live = getVaultConversationSnapshot(vaultId);
      // ② 纯计算：不在这里做任何外部写入（修缺陷 1）。
      const { companions, others } = computeNextTurns<T>(
        live.turns as unknown as T[],
        extraTurnsRef.current,
        nextOrUpdater,
      );
      // ③ 副作用在更新器之外：绝对赋值，天然幂等。
      replaceVaultTurns(vaultId, () => companions as never);
      // ④ 同步镜像，供下一次调用读取（避免读到渲染期的旧 extraTurns）。
      extraTurnsRef.current = others;
      setExtraTurns(others);
    },
    [vaultId],
  );

  const clearExtraTurns = useCallback(() => {
    extraTurnsRef.current = [];
    setExtraTurns([]);
  }, []);

  return { convSnap, turns, setTurns, extraTurns, clearExtraTurns };
}
