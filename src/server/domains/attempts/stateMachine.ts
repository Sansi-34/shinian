/**
 * SHINIAN · ARCH-001A P0-04 · Attempt（实践待办）状态机。
 *
 * 为什么需要这个模块：`agentToggleTodayTodo` 原先只校验 Token 作用域，随后直接
 * `UPDATE attempts SET state = ? …`，把 state 在 done/todo 之间硬翻转。于是：
 *   - 终态（`cancelled`）的实践能被 Agent「勾选完成」复活；
 *   - 父笔记已归档（用户已收起的今天清单）的待办仍可被改写；
 *   - 「哪些状态之间的变更合法」这条业务不变量只存在于每个人的脑子里，不在代码里。
 *
 * 取值来源（不是凭空猜的，也不是抄某一处常量）：
 *   - **数据库事实**：`drizzle/migrations/0016_practice.sql` 里是
 *     `state TEXT NOT NULL DEFAULT 'todo'`，且**没有任何 CHECK 约束** —— 实测连 'doing'/'skipped'
 *     都能落库，所以「真实取值集合」不能靠数据库自己回答，必须看写入点与应用层校验器；
 *   - **服务端权威枚举**：`src/server/app.ts` 的
 *     `const ATTEMPT_STATES = ['todo','in_progress','done','interrupted','cancelled'] as const;`
 *     （TASK-005：新增 interrupted「实践中断」，与 cancelled「不再继续」区分）；
 *   - **API 层校验器**：`src/server/practiceService.ts` 的
 *     `state: z.enum(['todo','in_progress','done','interrupted','cancelled'])` —— 已接受 interrupted；
 *   - 客户端标签表同样有 `interrupted: '已中断'`。
 *
 * ⚠️ 易错过的事实：`src/db/schema.ts` 的行注释、`nextActionService.NextActionState`、
 * `reviewTypes.ReviewAttemptState` 仍是 TASK-005 **之前**的四态（缺 interrupted），
 * 它们是历史遗留的窄类型，不能当作取值集合的真源。
 *
 * 依赖边界（必须保持）：**零依赖纯模块**——不 import db / electron / fastify，
 * 也不 import 任何服务层入口，保证领域规则可以独立测试、独立演进。
 */

/**
 * `attempts.state` 允许出现的全部取值（5 态），顺序与 `src/server/app.ts` 的权威常量一致。
 * 数据库列上没有 CHECK 约束，因此这份常量 + `checkAttemptTransition` 才是唯一的状态白名单。
 */
export const ATTEMPT_STATES = ['todo', 'in_progress', 'done', 'interrupted', 'cancelled'] as const;

export type AttemptState = (typeof ATTEMPT_STATES)[number];

/** `state` 列的数据库默认值。 */
export const DEFAULT_ATTEMPT_STATE: AttemptState = 'todo';

/**
 * 终态：一旦进入就不得再回到活动状态（也不得被再次变更）。
 *
 * 只有 `cancelled`（「不再继续」）是终态；`interrupted`（「实践中断」）**不是**终态——
 * 中断的实践必须能被恢复继续做，否则 TASK-005 引入的中断语义就变成了一次不可逆的软删除。
 */
export const TERMINAL_ATTEMPT_STATES = ['cancelled'] as const;

export type TerminalAttemptState = (typeof TERMINAL_ATTEMPT_STATES)[number];

/** 每个状态的中文名，只用于拼装可读的拒绝原因（供上层直接返回给 Agent / 用户）。 */
export const ATTEMPT_STATE_LABELS: Readonly<Record<AttemptState, string>> = {
  todo: '待办',
  in_progress: '进行中',
  done: '已完成',
  interrupted: '已中断',
  cancelled: '已取消',
};

/**
 * 变更上下文。
 *
 * Attempt 表本身没有 `archived_at` / `deleted_at`
 * （归档发生在父 `captures` 上的 `archived_at`，删除是级联物理删除），
 * 所以「已归档 / 已删除」必须由调用方把已知事实传进来，本模块不猜。
 */
export interface AttemptTransitionContext {
  /** 父笔记已归档（`captures.archived_at IS NOT NULL`）：不得再变更。 */
  readonly archived?: boolean;
  /** 记录已被删除（例如级联删除后仅剩的引用）：不得再变更。 */
  readonly deleted?: boolean;
}

export type AttemptTransitionRejectionCode =
  | 'attempt_state_unknown'
  | 'attempt_archived'
  | 'attempt_deleted'
  | 'attempt_state_terminal'
  | 'attempt_state_transition_invalid';

export type AttemptTransitionVerdict =
  | { readonly allowed: true; readonly from: AttemptState; readonly to: AttemptState }
  | {
      readonly allowed: false;
      readonly from: AttemptState | string;
      readonly to: AttemptState | string;
      readonly code: AttemptTransitionRejectionCode;
      /** 可直接返回给调用方的中文拒绝原因。 */
      readonly reason: string;
    };

/**
 * 允许的状态迁移表（fail-closed：未列出的组合一律拒绝）。
 *
 *   todo        → todo（幂等）/ in_progress（开始做）/ done（勾选划去）/ interrupted（中断）/ cancelled（取消）
 *   in_progress → in_progress / todo（放回待办）/ done（完成）/ interrupted（中断）/ cancelled
 *   interrupted → interrupted（幂等）/ todo（恢复待办）/ in_progress（恢复继续做）/ done（中断后仍完成）/ cancelled
 *   done        → done / todo（取消勾选，用户后悔）
 *   cancelled   → 什么都不允许（终态）
 *
 * `done → in_progress` 刻意不允许：勾选是一种「结论」，倒回进行中意味着结论被推翻，
 * 那属于「取消勾选（→todo）后再开始做」，必须留下两步的语义痕迹。
 *
 * `done → interrupted`、`cancelled → interrupted` 同样不允许：
 * 已经得出结论（done）或已明确放弃（cancelled）的实践，不能再被标成「中断」——
 * 那等于用中断覆盖掉一个已有的结论，是状态语义倒退。
 */
const ALLOWED_TRANSITIONS: Readonly<Record<AttemptState, readonly AttemptState[]>> = {
  todo: ['todo', 'in_progress', 'done', 'interrupted', 'cancelled'],
  in_progress: ['in_progress', 'todo', 'done', 'interrupted', 'cancelled'],
  interrupted: ['interrupted', 'todo', 'in_progress', 'done', 'cancelled'],
  done: ['done', 'todo'],
  cancelled: [],
};

/** 类型守卫：把数据库里的 `text` 收窄成 `AttemptState`。 */
export function isAttemptState(value: unknown): value is AttemptState {
  return typeof value === 'string' && (ATTEMPT_STATES as readonly string[]).includes(value);
}

function labelOf(state: unknown): string {
  return isAttemptState(state) ? ATTEMPT_STATE_LABELS[state] : String(state);
}

/**
 * 判定一次状态变更是否合法，并给出**可读的中文拒绝原因**。
 * 不抛错：调用方可以据此决定是返回 400、审计 denied，还是静默跳过。
 */
export function checkAttemptTransition(
  from: unknown,
  to: unknown,
  ctx: AttemptTransitionContext = {},
): AttemptTransitionVerdict {
  if (ctx.deleted === true) {
    return {
      allowed: false,
      from: isAttemptState(from) ? from : String(from),
      to: isAttemptState(to) ? to : String(to),
      code: 'attempt_deleted',
      reason: '该实践记录已被删除，状态不可再变更。',
    };
  }
  if (ctx.archived === true) {
    return {
      allowed: false,
      from: isAttemptState(from) ? from : String(from),
      to: isAttemptState(to) ? to : String(to),
      code: 'attempt_archived',
      reason: '该待办所属的笔记已归档，状态不可再变更（请先恢复笔记）。',
    };
  }
  if (!isAttemptState(from)) {
    return {
      allowed: false,
      from: String(from),
      to: isAttemptState(to) ? to : String(to),
      code: 'attempt_state_unknown',
      reason: `数据库中的待办状态「${String(from)}」不在允许取值（${ATTEMPT_STATES.join(' / ')}）内，为避免误改已拒绝变更。`,
    };
  }
  if (!isAttemptState(to)) {
    return {
      allowed: false,
      from,
      to: String(to),
      code: 'attempt_state_unknown',
      reason: `目标状态「${String(to)}」不在允许取值（${ATTEMPT_STATES.join(' / ')}）内，已拒绝变更。`,
    };
  }
  if ((TERMINAL_ATTEMPT_STATES as readonly string[]).includes(from)) {
    return {
      allowed: false,
      from,
      to,
      code: 'attempt_state_terminal',
      reason: `待办处于终态「${labelOf(from)}」，不得回退或再次变更（当前状态：${from} → 期望：${to}）。`,
    };
  }
  if (!ALLOWED_TRANSITIONS[from].includes(to)) {
    return {
      allowed: false,
      from,
      to,
      code: 'attempt_state_transition_invalid',
      reason: `不允许的状态变更：${labelOf(from)} → ${labelOf(to)}（${from} → ${to}）。`,
    };
  }
  return { allowed: true, from, to };
}

/** 布尔判定：适合「只想知道能不能改」的调用点。 */
export function canTransition(from: unknown, to: unknown, ctx: AttemptTransitionContext = {}): boolean {
  return checkAttemptTransition(from, to, ctx).allowed;
}

/** 非法的状态变更（携带明确错误码与中文原因，供上层映射成 400）。 */
export class InvalidAttemptTransitionError extends Error {
  readonly code: AttemptTransitionRejectionCode;
  readonly fromState: string;
  readonly toState: string;

  constructor(verdict: Extract<AttemptTransitionVerdict, { allowed: false }>) {
    super(verdict.reason);
    this.name = 'InvalidAttemptTransitionError';
    this.code = verdict.code;
    this.fromState = String(verdict.from);
    this.toState = String(verdict.to);
  }
}

/**
 * 断言式入口：非法变更直接抛 {@link InvalidAttemptTransitionError}。
 *
 * 上层（MCP / REST）只应把它翻译成 `AgentActionError(400, 'attempt_state_transition_invalid', reason)`，
 * 不应在本模块里塞 HTTP 语义——那样状态机就无法被其它入口（同步、批处理）复用。
 */
export function assertAttemptTransition(
  from: unknown,
  to: unknown,
  ctx: AttemptTransitionContext = {},
): void {
  const verdict = checkAttemptTransition(from, to, ctx);
  if (!verdict.allowed) throw new InvalidAttemptTransitionError(verdict);
}
