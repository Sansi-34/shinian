/**
 * SHINIAN-ARCH-001E · 轮次合并的**纯函数**。
 *
 * 为什么单独成文件：`HomeV2Page` 里的 `turns` 有两个来源——
 *   1. `conversationStore`（以 SQLite 为唯一可信源，属于**持久化会话状态**）；
 *   2. `extraTurns`（本页新建、尚未持久化的非 companion 轮次，属于**页面局部状态**）。
 *
 * 合并与拆分原本散落在 `setTurns` 的 updater 内部（同时夹着对外部 store 的写入），
 * 既不可测试，也违反了 React「更新器必须是纯函数」的约定。
 * 把这里抽成零依赖纯函数之后：
 *   - 可以单独验证「不丢消息」「不串 vault」「不覆盖快照」；
 *   - 组件只负责调用，副作用留在组件可见的位置。
 */

/** 轮次的最小结构约束（刻意只要求判别字段，不把 200 行联合类型拖进来）。 */
export interface TurnLike {
  readonly kind: string;
  readonly id: string;
}

/** companion 轮次的判别值（唯一由 conversationStore 持久化的轮次类型）。 */
export const COMPANION_KIND = 'companion' as const;

export interface PartitionedTurns<T extends TurnLike> {
  /** 需要写回 conversationStore 的轮次。 */
  readonly companions: T[];
  /** 仅存在于本页内存的轮次。 */
  readonly others: T[];
}

/**
 * 按「是否由 conversationStore 持久化」拆分轮次。
 *
 * 不变量：`partitionTurns(x)` 拼回去必须与 `x` **顺序完全一致**（顺序即消息顺序）。
 */
export function partitionTurns<T extends TurnLike>(all: readonly T[]): PartitionedTurns<T> {
  const companions: T[] = [];
  const others: T[] = [];
  for (const turn of all) {
    if (turn.kind === COMPANION_KIND) companions.push(turn);
    else others.push(turn);
  }
  return { companions, others };
}

/**
 * 合并持久化轮次与局部轮次。
 *
 * 顺序约定（与重构前完全一致）：**持久化在前，局部在后**。
 * 这条顺序决定了 UI 上消息的排列，任何改动都属于视觉变更，必须显式评审。
 */
export function mergeTurns<T extends TurnLike>(persisted: readonly T[], extra: readonly T[]): T[] {
  return [...persisted, ...extra];
}

/**
 * 计算一次 `setTurns` 之后的完整结果。
 *
 * @param persisted 来自 conversationStore 的**实时**快照轮次
 * @param extra 当前的局部轮次（调用方用 ref 镜像保证是最新值）
 * @param nextOrUpdater 新的全量轮次，或基于全量的更新函数
 *
 * 关键点：`updater` 收到的是「持久化 + 局部」的**完整**列表（与旧行为一致），
 * 因此所有既有 `setTurns(prev => ...)` 调用都无需改写。
 */
export function computeNextTurns<T extends TurnLike>(
  persisted: readonly T[],
  extra: readonly T[],
  nextOrUpdater: readonly T[] | ((prev: T[]) => T[]),
): PartitionedTurns<T> {
  const prevAll = mergeTurns(persisted, extra);
  const nextAll = typeof nextOrUpdater === 'function' ? nextOrUpdater(prevAll) : [...nextOrUpdater];
  return partitionTurns(nextAll);
}

/**
 * 判断一次写入是否会造成「消息丢失」。
 *
 * 用于运行时自检与测试：若旧列表里的某个 companion 轮次在新列表里消失，
 * 且它并没有被显式删除（不在 `allowRemoval` 里），那就是丢消息。
 *
 * 这是 requirement「多轮会话不能丢消息」的可执行断言。
 */
export function findLostTurns<T extends TurnLike>(
  before: readonly T[],
  after: readonly T[],
  allowRemoval: readonly string[] = [],
): string[] {
  const afterIds = new Set(after.map((turn) => turn.id));
  const allowed = new Set(allowRemoval);
  return before
    .filter((turn) => turn.kind === COMPANION_KIND)
    .filter((turn) => !afterIds.has(turn.id) && !allowed.has(turn.id))
    .map((turn) => turn.id);
}
