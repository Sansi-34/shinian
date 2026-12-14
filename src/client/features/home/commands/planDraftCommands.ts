/**
 * SHINIAN-ARCH-001E · 计划草案命令（`features/home/commands`）。
 *
 * 为什么抽出来：`HomeV2Page` 里有 4 个几乎逐字重复的函数——
 * `reloadPlanTurnDraft` / `savePlanTurnDraft` / `deferPlanTurnDraft` / `rejectPlanTurnDraft`，
 * 每个都是同一套六步：
 *
 *   ① 标记 busy（含 `busyAction`）
 *   ② 调 API
 *   ③ 用结果 patch 该轮次
 *   ④ 刷新侧栏
 *   ⑤ 出错时把错误码翻成可读中文
 *   ⑥ 如果是 `revision_conflict`，置 `conflictReloadAvailable` 让 UI 显示「载入最新」
 *
 * 第 ⑤⑥ 步是**最容易漏**的部分：任何一个新命令忘了翻译错误码，用户就会看到英文 code。
 * 抽成 `runPlanTurnCommand` 之后，错误翻译与冲突标记只有一份实现，新命令自动获得。
 *
 * 行为等价性：这里只做「把重复的骨架参数化」，
 * 每个命令的**成功文案**、**busyAction 取值**、**是否刷新侧栏**、**API 调用参数**
 * 全部由调用方按原值传入，未做任何语义改动。
 */

import type { PlanContent, PlanDraft } from '../../../types';

/** 计划轮次中由命令修改的状态子集。 */
export interface PlanTurnStateLike {
  readonly id: string;
  readonly kind: string;
  readonly busy?: boolean;
  readonly busyAction?: string | null;
  readonly error?: string | null;
  readonly decisionNote?: string | null;
  readonly draft?: PlanDraft | null;
  readonly conflictReloadAvailable?: boolean;
}

/** 错误码 → 用户可读文案（与重构前 `workspacePlanErrorText` 的调用方式一致）。 */
export type PlanErrorTextResolver = (code: string, fallback: string) => string;

/** 网络错误 → 用户可读文案。 */
export type GenericErrorTextResolver = (error: unknown, fallback: string) => string;

/** 从异常里取后端错误码（非 ApiError 时返回空串）。 */
export type ErrorCodeExtractor = (error: unknown) => { code: string; message: string };

export interface PlanTurnCommandContext<T extends PlanTurnStateLike> {
  /** `setTurns`：接受基于完整轮次列表的更新函数（与页面内既有用法一致）。 */
  readonly setTurns: (updater: (prev: T[]) => T[]) => void;
  /** 成功/失败后刷新侧栏（部分命令不需要）。 */
  readonly refreshSidebar?: () => void;
  readonly planErrorText: PlanErrorTextResolver;
  readonly genericErrorText: GenericErrorTextResolver;
  readonly extractError: ErrorCodeExtractor;
}

export interface PlanTurnCommandSpec<T extends PlanTurnStateLike, R> {
  readonly turnId: string;
  /** 进入忙碌态时写入的 `busyAction`（沿用原有取值，避免 UI 文案变化）。 */
  readonly busyAction: string;
  /** 真正的 API 调用。抛错即走失败分支。 */
  readonly run: () => Promise<R>;
  /**
   * 把 API 结果合入该轮次。
   *
   * 返回的对象会被浅合并进目标轮次（`busy`/`busyAction`/`error` 由框架负责重置）。
   */
  readonly apply: (result: R) => Partial<T>;
  /** 是否在成功后刷新侧栏（默认 true，与重构前多数命令一致）。 */
  readonly refreshSidebarOnSuccess?: boolean;
  /** 自定义失败兜底文案（默认「操作失败，请重试。」）。 */
  readonly fallbackErrorText?: string;
  /**
   * 进入忙碌态时是否就清掉「载入最新」提示。
   *
   * 默认 `true`（save / defer / reject 的原有行为）。
   * `reload` 命令**原本不清**，因此显式传 `false` 以保持行为逐字一致——
   * 视觉上「载入最新」按钮在重新载入期间不会闪一下消失。
   */
  readonly resetConflictOnEntry?: boolean;
}

/**
 * 执行一条计划轮次命令：忙碌 → 调用 → 合入结果 →（可选）刷新侧栏；失败则翻译错误码。
 *
 * **不吞错**：失败后不向外抛（与重构前一致——UI 通过 `turn.error` 呈现），
 * 但返回 `{ ok: false }` 以便调用方与测试断言。
 */
export async function runPlanTurnCommand<T extends PlanTurnStateLike, R>(
  context: PlanTurnCommandContext<T>,
  spec: PlanTurnCommandSpec<T, R>,
): Promise<{ readonly ok: boolean; readonly code?: string }> {
  const patchTurn = (patch: Partial<T>): void => {
    context.setTurns((prev) =>
      prev.map((turn) =>
        turn.id === spec.turnId && turn.kind === 'plan' ? ({ ...turn, ...patch } as T) : turn,
      ),
    );
  };

  // ① 进入忙碌态
  patchTurn({
    busy: true,
    busyAction: spec.busyAction,
    error: null,
    ...(spec.resetConflictOnEntry === false ? {} : { conflictReloadAvailable: false }),
  } as Partial<T>);

  try {
    const result = await spec.run();
    // ③ 合入结果（重置忙碌态）
    patchTurn({
      ...spec.apply(result),
      busy: false,
      busyAction: null,
    } as Partial<T>);
    // ④ 刷新侧栏
    if (spec.refreshSidebarOnSuccess !== false) context.refreshSidebar?.();
    return { ok: true };
  } catch (error: unknown) {
    // ⑤ 错误码翻译
    const { code, message } = context.extractError(error);
    const fallback = spec.fallbackErrorText ?? '操作失败，请重试。';
    const text = code
      ? context.planErrorText(code, message || fallback)
      : context.genericErrorText(error, fallback);
    // ⑥ 冲突标记
    patchTurn({
      busy: false,
      busyAction: null,
      error: text,
      conflictReloadAvailable: code === 'revision_conflict',
    } as Partial<T>);
    return { ok: false, code };
  }
}

/** 计划草案的四类命令（与页面内既有函数一一对应，便于迁移时逐个替换）。 */
export type PlanDraftCommandKind = 'reload' | 'save' | 'defer' | 'reject';

/** 每个命令进入忙碌态时使用的 `busyAction`（沿用重构前取值）。 */
export const PLAN_BUSY_ACTION: Readonly<Record<PlanDraftCommandKind, string>> = {
  reload: 'save',
  save: 'save',
  defer: 'defer',
  reject: 'reject',
};

/** 「先保存再操作」是否需要：暂存时若内容有改动，必须先落一次编辑。 */
export function needsPreSave(dirty: boolean): boolean {
  return dirty === true;
}

/** 计划内容是否有实质改动（用于决定是否先保存）。 */
export function isPlanContentDirty(a: PlanContent | null | undefined, b: PlanContent | null | undefined): boolean {
  if (a === b) return false;
  try {
    return JSON.stringify(a) !== JSON.stringify(b);
  } catch {
    return true;
  }
}
