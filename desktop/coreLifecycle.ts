/**
 * desktop/coreLifecycle.ts —— 拾念 Core 生命周期状态机（DESKTOP-001BC · CORE-LIFECYCLE 独占文件）
 *
 * 规格：`docs/DESKTOP-001BC-CONTRACT.md` §4（§4.1 状态 / §4.2 合法迁移表 / §4.3 六条硬约束 / §4.4 观测面）。
 * 契约修订 **R1**（Lead 2026-11-30 裁决）：§4.2 补入 `starting → stopping`——
 * 20s `ready` 超时、握手完成前切换/关闭工作空间都必须在 `starting` 期间发起停机；
 * 若绕行 `starting → error → reset() → idle`，SHELL 会观察到「启动中 → 报错 → 空闲」的伪故障序列。
 *
 * 设计原则
 *  1. **纯状态机**：本文件 **不 import `electron`**，也不触碰 `fs` / 进程 / 计时器以外的任何宿主能力。
 *     因此可被独立 `tsc` 校验，也可在普通 Node 进程里单测（本轮不写测试、不运行动态测试）。
 *  2. **判定逻辑纯函数化**：合法迁移表 `isLegalTransition()`、写入者互斥 `canStartWriterIn()`、
 *     runner 状态映射 `mapRunnerStateToLifecycle()`、停机结果映射 `stopOutcomeState()` 全部是无状态纯函数，
 *     状态机类只是这些判定的薄封装（迁移守卫 + 观察者通知）。
 *  3. **fail closed**：任何不在 §4.2 表内的迁移一律抛 `CoreLifecycleError('illegal_transition')`；
 *     `error` 状态**不得**自动回退（不得自动转 `ready`、不得自动换工作空间、不得自动换生产库），
 *     只能经调用方**显式** `reset()`（`error → idle`）后**再** `beginStart()`（`idle → starting`）。
 *     **有意为之的实现细节（Lead 已批准，勿误判为漏判迁移表）**：`error` 下调用 `beginStart()`
 *     抛的是更精确的 `CoreLifecycleError('core_error_requires_reset')`，**不是**泛化的
 *     `illegal_transition`——因为 `error → starting` 在 §4.2 表内是「带条件的合法迁移」，
 *     拒绝理由不是"表里没有这条边"，而是"必须先 `reset()`"。
 *     `illegal_transition` 只用于"表里根本没有这条边"的迁移（如 `idle → ready`、`ready → idle`）。
 *  4. **写入者互斥**（§4.3-2）：`canStartWriter` 仅在 `state ∈ {idle, stopped}` 时为 `true`。
 *     `stopping` 期间 `beginStart()` 必抛 `core_previous_not_stopped`——
 *     这就是「不能确认旧 Core 停止时禁止启动新的 Vault 写入者」在类型/API 层的落点。
 *  5. **不写敏感信息**：错误码受白名单正则约束，错误消息经 `sanitizeCoreErrorMessage()` 清洗
 *     （密钥/令牌样式的长串、`Bearer …`、绝对路径一律脱敏），并有长度上限。
 *
 * 状态：**UNVERIFIED** —— 本轮仅源码 + 静态类型检查，未运行任何动态测试（无单测执行、无 Electron）。
 * 尤其以下行为未经实测：迁移表的运行时通知时序、订阅者在迁移过程中抛错时的隔离效果、
 * `since` 时间戳在真实时钟下的单调性。
 */

/* ==========================================================================
 * 1. 状态与公共类型
 * ========================================================================== */

/** 生命周期状态（契约 §3.5 / §4.1，字面量**逐字**不得改名）。 */
export type CoreLifecycleState = 'idle' | 'starting' | 'ready' | 'stopping' | 'stopped' | 'error';

/** 全部合法状态（顺序即 §4.1 的主线顺序；用于遍历/断言，不代表迁移边）。 */
export const CORE_LIFECYCLE_STATES: readonly CoreLifecycleState[] = [
  'idle',
  'starting',
  'ready',
  'stopping',
  'stopped',
  'error',
];

/**
 * `desktop/coreRunner.ts` 既有 `CoreRunnerState` 的**结构镜像**（契约 §4.3-6）。
 *
 * 为什么在这里重复声明而不是从 `coreRunner.ts` import：
 *  - `coreRunner.ts` import 了 `electron`，本文件必须保持「零 electron 依赖」才能独立 `tsc` / 单测；
 *  - runner 侧 `CoreRunnerState` 的字面量**不得改名**（001A 证据兼容），两者靠
 *    `coreRunner.ts` 中的编译期互assignable 断言保持同步（漂移即类型错误）。
 */
export type CoreRunnerStateName = 'idle' | 'forking' | 'ready' | 'stopping' | 'stopped' | 'crashed';

/**
 * 生命周期错误信息（契约 §4.4 `DesktopErrorLike`）。
 *
 * 与 SHELL 的 `DesktopErrorState` 相比**没有** `recoveryPath`：本模块只描述 Core 自身，
 * 恢复路径属于 Shell 编排层（`main.ts`）的职责。
 */
export interface DesktopErrorLike {
  /** 机器可读错误码，匹配 `/^[a-z][a-z0-9_]{0,63}$/`，不含密钥/令牌/路径。 */
  readonly code: string;
  /** 用户可读消息，已脱敏、已截断。 */
  readonly message: string;
}

/**
 * 只读快照（契约 §4.4 要求的三字段 + DESKTOP-BOOT-003B 追加的实例标识）。
 *
 * `instanceId` / `generation` 是**追加字段**（可空）：让「这条状态属于哪个 Core 实例、
 * 哪个 Vault 代次」可判定，避免旧实例的迟到状态污染新实例（BOOT-003B FIX-03/FIX-05）。
 * 旧消费方只读前三字段，行为不变。
 */
export interface CoreLifecycleSnapshot {
  readonly state: CoreLifecycleState;
  /** 进入当前状态的时间（ISO 8601，UTC）。 */
  readonly since: string;
  readonly lastError: DesktopErrorLike | null;
  /** 本状态机当前服务的 Core 实例标识（未绑定为 `null`）。 */
  readonly instanceId: string | null;
  /** 本状态机当前服务的 Vault 代次（未绑定为 `null`）。 */
  readonly generation: number | null;
}

/** 状态变化订阅者。收到的是**快照副本**，不可回写状态机。 */
export type CoreLifecycleListener = (snapshot: CoreLifecycleSnapshot) => void;

/** 取消订阅。 */
export type CoreLifecycleUnsubscribe = () => void;

/** 状态机拒绝迁移的错误码。 */
export type CoreLifecycleErrorCode =
  /** §4.2 表内不允许的迁移。 */
  | 'illegal_transition'
  /** §4.3-2：上一个 Core 仍在 `stopping`，禁止启动新的写入者。 */
  | 'core_previous_not_stopped'
  /** §4.3-1：`error` 必须经显式 `reset()` 才能再次启动。 */
  | 'core_error_requires_reset'
  /** §4.3-3：未确认退出就试图进入 `stopped`。 */
  | 'core_stop_not_confirmed';

/** 状态机拒绝迁移时抛出。继承 `Error`，带 `from` / `to` 便于日志与断言。 */
export class CoreLifecycleError extends Error {
  readonly code: CoreLifecycleErrorCode;
  readonly from: CoreLifecycleState;
  readonly to: CoreLifecycleState | null;

  constructor(
    code: CoreLifecycleErrorCode,
    message: string,
    from: CoreLifecycleState,
    to: CoreLifecycleState | null = null,
  ) {
    super(message);
    this.name = 'CoreLifecycleError';
    this.code = code;
    this.from = from;
    this.to = to;
  }
}

/* ==========================================================================
 * 2. 纯判定函数（可单测，无副作用）
 * ========================================================================== */

/**
 * 合法迁移表（契约 §4.2，含 Lead 修订 **R1**：补入 `starting → stopping`）。
 *
 * | from | 允许的 to |
 * | --- | --- |
 * | idle | starting, error |
 * | starting | ready, **stopping**（R1）, error |
 * | ready | stopping, error |
 * | stopping | stopped, error |
 * | stopped | starting, error |
 * | error | （仅 `reset()` → idle 后由调用方 `beginStart()`）, error 自身幂等 |
 *
 * `starting → stopping`（R1）存在的理由：`ready` 握手 20s 超时、握手完成前切换/关闭工作空间，
 * 都必须在 `starting` 期间发起停机；否则 SHELL 只能看到「启动中 → 报错 → 空闲」的伪故障序列。
 * 停机结果仍由 `settleStop()` 裁决：确认退出 → `stopped`，未确认 → `error`。
 *
 * 说明：`error` 行的 `starting` 在契约中带括号条件「仅经显式 `reset()` 后由调用方驱动」，
 * 因此本表把 `error` 的直接合法迁移记为 `['error']`（幂等），
 * `error → idle`（`reset()`）与 `idle → starting`（`beginStart()`）分别由专用方法把关。
 */
const LEGAL_TRANSITIONS: Readonly<Record<CoreLifecycleState, readonly CoreLifecycleState[]>> = {
  idle: ['starting', 'error'],
  starting: ['ready', 'stopping', 'error'],
  ready: ['stopping', 'error'],
  stopping: ['stopped', 'error'],
  stopped: ['starting', 'error'],
  error: ['error'],
};

/**
 * 纯函数：`from → to` 是否在 §4.2 表内。
 *
 * @remarks 只回答"迁移表允不允许"；`error → starting` 需要先 `reset()`，
 *          故返回 `false`（`beginStart()` 会给出更精确的 `core_error_requires_reset`）。
 */
export function isLegalTransition(from: CoreLifecycleState, to: CoreLifecycleState): boolean {
  const allowed = LEGAL_TRANSITIONS[from];
  return allowed.includes(to);
}

/**
 * 纯函数：该状态下**是否允许启动新的 Vault 写入者**（契约 §4.3-2）。
 *
 * 仅 `idle` / `stopped` 为 `true`。`stopping`（停机中）、`starting`（新 Core 尚未 ready）、
 * `ready`（已有活跃写入者）、`error`（状态未知/僵尸）一律 `false`。
 */
export function canStartWriterIn(state: CoreLifecycleState): boolean {
  return state === 'idle' || state === 'stopped';
}

/**
 * 纯函数：`CoreRunnerState` → `CoreLifecycleState`（契约 §4.3-6，逐条固定）。
 *
 * `idle→idle`、`forking→starting`、`ready→ready`、`stopping→stopping`、`stopped→stopped`、`crashed→error`。
 *
 * @remarks `coreRunner.ts` **不用**本函数驱动状态机（那会丢掉错误码与"是否确认退出"的语义），
 *          它只作为 SHELL 侧交叉校验与未来单测的**唯一**参考映射，避免各处自造映射。
 */
export function mapRunnerStateToLifecycle(state: CoreRunnerStateName): CoreLifecycleState {
  switch (state) {
    case 'idle':
      return 'idle';
    case 'forking':
      return 'starting';
    case 'ready':
      return 'ready';
    case 'stopping':
      return 'stopping';
    case 'stopped':
      return 'stopped';
    case 'crashed':
      return 'error';
  }
}

/**
 * 纯函数：停机确认结果 → 目标状态（契约 §4.3-3）。
 *
 * `confirmed === true` → `'stopped'`；`false` → `'error'`（zombie，`canStartWriter` 恒 `false`）。
 */
export function stopOutcomeState(confirmed: boolean): 'stopped' | 'error' {
  return confirmed ? 'stopped' : 'error';
}

/* ==========================================================================
 * 3. 错误信息清洗（错误码白名单 + 消息脱敏）
 * ========================================================================== */

/** 错误码白名单：小写蛇形，不允许路径/空格/大写/中文，天然无法承载密钥。 */
const ERROR_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/** 兜底错误码：调用方给了非法错误码时使用（不抛错，保持 `markError` 幂等可用）。 */
export const FALLBACK_ERROR_CODE = 'core_error';

/** 消息长度上限（超出截断，避免把整段堆栈灌进 UI/日志）。 */
const MAX_ERROR_MESSAGE_LENGTH = 300;

/** 形似密钥/令牌的长串（base64 / hex / url-safe），≥32 字符即脱敏。 */
const LONG_TOKEN_PATTERN = /[A-Za-z0-9+\/=_-]{32,}/g;

/** `Bearer xxx`、`token: xxx`、`secret=xxx` 这类赋值式泄漏。 */
const SECRET_ASSIGNMENT_PATTERN =
  /\b(bearer|token|secret|password|passphrase|key|apikey|api_key|authorization)\b\s*[:=]?\s+[^\s,;]+/gi;

/** Windows 绝对路径（`C:\...`）。 */
const WINDOWS_PATH_PATTERN = /[A-Za-z]:\\[^\s"',;)]*/g;

/** POSIX 绝对路径（至少一层目录），保留 `http://host:port` 这类不含目录的形式。 */
const POSIX_PATH_PATTERN = /\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]*/g;

/** 控制字符（含 NUL/换行/制表），避免伪造多行日志。 */
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/g;

/**
 * 纯函数：把任意消息清洗成「可安全展示/落日志」的错误消息。
 *
 * 依次执行：控制字符折叠 → 密钥样式长串脱敏 → 赋值式凭据脱敏 →
 * 绝对路径脱敏 → 空白归一 → 截断到 `MAX_ERROR_MESSAGE_LENGTH`。
 *
 * @param message 原始消息（可能来自子进程、`Error.message` 或调用方拼接）。
 * @returns 脱敏后的消息；空消息返回固定占位说明。
 * @remarks **UNVERIFIED**：脱敏规则为启发式，无法穷尽所有密钥表示法；
 *          因此**任何密钥/令牌都不得经由错误消息传递**（这是调用方的硬约束）。
 */
export function sanitizeCoreErrorMessage(message: string): string {
  const raw = typeof message === 'string' ? message : '';
  const withoutControl = raw.replace(CONTROL_CHARS_PATTERN, ' ');
  const withoutTokens = withoutControl
    .replace(LONG_TOKEN_PATTERN, '[REDACTED]')
    .replace(SECRET_ASSIGNMENT_PATTERN, '[REDACTED]')
    .replace(WINDOWS_PATH_PATTERN, '[path]')
    .replace(POSIX_PATH_PATTERN, '[path]');
  const normalized = withoutTokens.replace(/\s+/g, ' ').trim();
  if (normalized.length === 0) return '未提供错误详情。';
  if (normalized.length <= MAX_ERROR_MESSAGE_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_ERROR_MESSAGE_LENGTH)}…`;
}

/**
 * 纯函数：错误码规范化。非法码一律替换为 `FALLBACK_ERROR_CODE`（fail closed 且不抛错，
 * 保证 `markError()` 的幂等性不会被"错误码格式不对"这种次要问题打断）。
 */
export function normalizeErrorCode(code: string): string {
  return typeof code === 'string' && ERROR_CODE_PATTERN.test(code) ? code : FALLBACK_ERROR_CODE;
}

/* ==========================================================================
 * 4. 状态机
 * ========================================================================== */

/** 构造选项。 */
export interface CoreLifecycleOptions {
  /** 起始状态，缺省 `idle`。仅供测试/恢复场景使用，宿主装配一律用缺省值。 */
  readonly initialState?: CoreLifecycleState;
  /** 时钟注入（毫秒时间戳），缺省 `Date.now`。用于单测固定 `since`。 */
  readonly now?: () => number;
}

/** 停机确认结果（由 `coreRunner.stop()` 的三层停机结论传入）。 */
export interface CoreStopOutcome {
  /**
   * 是否在 5 秒兜底窗口内**确认**子进程已退出。
   * `false` = 僵尸，必须落到 `error` 且禁止新的写入者。
   */
  readonly confirmed: boolean;
  /** 附加诊断信息（会被脱敏）。 */
  readonly detail?: string;
}

/**
 * Core 生命周期状态机（契约 §4.1 / §4.2 / §4.3）。
 *
 * 迁移只能经下列显式方法发生，其它入口一律抛 `CoreLifecycleError`：
 *  - `beginStart()`    ：`idle`/`stopped` → `starting`；`stopping` → `core_previous_not_stopped`；`error` → `core_error_requires_reset`
 *  - `markReady()`     ：`starting` → `ready`（唯一入口；`idle`/`stopped`/`error` 直接 ready 一律非法）
 *  - `beginStop()`     ：`ready`/`starting`（R1）→ `stopping`（`stopping` 自迁移幂等）
 *  - `settleStop()`    ：`stopping` + `confirmed:true` → `stopped`；`confirmed:false` → `error`（zombie）
 *  - `abortStartup()`  ：`starting` → `error`（**不走停机**的启动中止，例如尚未 fork 就要放弃）；
 *                        正常停机请用 `beginStop()` + `settleStop()`
 *  - `markError()`     ：任意状态 → `error`，幂等
 *  - `reset()`         ：`error` → `idle`（**唯一**离开 `error` 的路径，调用方显式驱动；
 *                        reset 后必须再 `beginStart()` 才能进入 `starting`）
 *
 * @remarks **UNVERIFIED**：本轮仅静态检查，未运行动态测试。
 */
export class CoreLifecycle {
  private stateValue: CoreLifecycleState;
  private sinceMs: number;
  private lastErrorValue: DesktopErrorLike | null = null;
  private readonly listeners = new Set<CoreLifecycleListener>();
  private readonly now: () => number;
  private instanceIdValue: string | null = null;
  private generationValue: number | null = null;

  constructor(options: CoreLifecycleOptions = {}) {
    this.now = options.now ?? ((): number => Date.now());
    this.stateValue = options.initialState ?? 'idle';
    this.sinceMs = this.now();
  }

  /** 当前状态（只读）。 */
  get state(): CoreLifecycleState {
    return this.stateValue;
  }

  /** 是否允许启动新的 Vault 写入者（§4.3-2：仅 `idle`/`stopped`）。 */
  get canStartWriter(): boolean {
    return canStartWriterIn(this.stateValue);
  }

  /**
   * 绑定「本状态机当前服务的实例与代次」（BOOT-003B FIX-03：实例标识必须可判定）。
   *
   * 只记录事实、不迁移状态；实例变化即通知，让订阅者能区分「同一实例的状态变化」
   * 与「换了实例」。旧实例的迟到事件由 `coreRunner` 在入口处丢弃，不依赖本方法。
   */
  setIdentity(identity: { instanceId: string | null; generation: number | null }): void {
    if (this.instanceIdValue === identity.instanceId && this.generationValue === identity.generation) return;
    this.instanceIdValue = identity.instanceId;
    this.generationValue = identity.generation;
    this.notify();
  }

  /** 只读快照（契约 §4.4：`{ state, since, lastError }` + 实例标识，不可变副本）。 */
  getSnapshot(): CoreLifecycleSnapshot {
    return {
      state: this.stateValue,
      since: new Date(this.sinceMs).toISOString(),
      lastError: this.lastErrorValue,
      instanceId: this.instanceIdValue,
      generation: this.generationValue,
    };
  }

  /**
   * 订阅状态变化；**返回取消订阅函数**（幂等，可重复调用）。
   * 订阅者抛出的异常被隔离，不影响状态机与其它订阅者。
   */
  subscribe(listener: CoreLifecycleListener): CoreLifecycleUnsubscribe {
    this.listeners.add(listener);
    return (): void => {
      this.listeners.delete(listener);
    };
  }

  /**
   * 请求启动（`idle`/`stopped` → `starting`）。
   *
   * @throws CoreLifecycleError `core_previous_not_stopped`（当前 `stopping`，§4.3-2）、
   *         `core_error_requires_reset`（当前 `error`，§4.3-1）、
   *         `illegal_transition`（`starting`/`ready`）。
   */
  beginStart(): void {
    const from = this.stateValue;
    if (from === 'stopping') {
      throw new CoreLifecycleError(
        'core_previous_not_stopped',
        '上一个 Core 仍在 stopping：未确认旧 Core 退出前禁止启动新的 Vault 写入者（契约 §4.3-2）。',
        from,
        'starting',
      );
    }
    if (from === 'error') {
      throw new CoreLifecycleError(
        'core_error_requires_reset',
        'Core 处于 error：必须先显式 reset()（error → idle）才能再次 beginStart()，禁止静默回退（契约 §4.3-1）。',
        from,
        'starting',
      );
    }
    this.transitionTo('starting');
  }

  /**
   * `ready` 握手成功（`starting` → `ready`）。
   *
   * @throws CoreLifecycleError `illegal_transition`（非 `starting`，含 `error`/`stopped`）。
   */
  markReady(): void {
    this.transitionTo('ready');
  }

  /**
   * 请求停机（`ready`/`starting` → `stopping`，R1）。
   *
   * `stopping → stopping` 视为幂等（重复停机请求不抛错、不通知）；
   * `idle`/`stopped`/`error` 抛 `illegal_transition`（这些状态本就没有活跃 Core 需要停）。
   *
   * @remarks R1 起 `starting`（`ready` 握手未完成）**允许**直接进入 `stopping`：
   *          20s `ready` 超时、握手完成前切换/关闭工作空间都要在此阶段发起停机。
   *          停机结果仍由 `settleStop()` 裁决：确认退出 → `stopped`，未确认 → `error`。
   */
  beginStop(): void {
    if (this.stateValue === 'stopping') return;
    this.transitionTo('stopping');
  }

  /**
   * 落定停机结果（契约 §4.3-3）。
   *
   * - `confirmed === true`  → `stopping → stopped`；
   * - `confirmed === false` → `error`（zombie），`canStartWriter` 恒 `false`。
   *
   * @throws CoreLifecycleError `illegal_transition`（`confirmed:true` 但当前不是 `stopping`）。
   */
  settleStop(outcome: CoreStopOutcome): CoreLifecycleState {
    if (!outcome.confirmed) {
      this.markError(
        'core_stop_unconfirmed',
        outcome.detail === undefined
          ? '未在兜底窗口内确认 Core 退出（zombie）：禁止启动新的 Vault 写入者。'
          : outcome.detail,
      );
      return this.stateValue;
    }
    if (this.stateValue !== 'stopping') {
      throw new CoreLifecycleError(
        'illegal_transition',
        `只有 stopping 才能确认迁移到 stopped（当前 ${this.stateValue}）；未进入停机流程的旁路必须经 reset()。`,
        this.stateValue,
        'stopped',
      );
    }
    this.transitionTo('stopped');
    return this.stateValue;
  }

  /**
   * 启动阶段被中止（`starting` → `error`；`error` 下幂等）——**不走停机流程**的放弃路径。
   *
   * 用途：R1 之后，「启动期间要停机」应走 `beginStop()` + `settleStop()`（`starting → stopping →
   * stopped/error`）。本方法保留给**没有子进程需要停止**就放弃启动的情形（例如 fork 前的校验失败、
   * 或调用方明确不关心进程退出确认），此时 `starting → error` 是唯一合法落点。
   *
   * @throws CoreLifecycleError `illegal_transition`（`idle`/`ready`/`stopping`/`stopped`）。
   */
  abortStartup(code: string, message: string): DesktopErrorLike {
    const from = this.stateValue;
    if (from !== 'starting' && from !== 'error') {
      throw new CoreLifecycleError(
        'illegal_transition',
        `abortStartup() 只允许在 starting/error 下调用（当前 ${from}）。`,
        from,
        'error',
      );
    }
    return this.markError(code, message);
  }

  /**
   * 记录错误（任意状态 → `error`），**幂等**。
   *
   * 幂等语义（契约 §4.3-4）：
   *  - 已处于 `error`：不抛错、不重复迁移、`since` 不变；仅当错误码**不同**时更新 `lastError`
   *    并通知（用于记录"崩溃 → 僵尸"这类严重度升级），相同错误码重复调用为纯 no-op；
   *  - 其它状态（含 `idle`/`stopped`）：迁移到 `error` 并通知一次。
   *
   * 错误码经 `normalizeErrorCode()` 白名单化，消息经 `sanitizeCoreErrorMessage()` 脱敏，
   * 保证不含密钥/令牌/路径凭据。
   */
  markError(code: string, message: string): DesktopErrorLike {
    const info: DesktopErrorLike = {
      code: normalizeErrorCode(code),
      message: sanitizeCoreErrorMessage(message),
    };
    const current = this.lastErrorValue;
    if (this.stateValue === 'error') {
      if (current === null || current.code !== info.code) {
        this.lastErrorValue = info;
        this.notify();
      }
      return this.lastErrorValue ?? info;
    }
    this.stateValue = 'error';
    this.sinceMs = this.now();
    this.lastErrorValue = info;
    this.notify();
    return info;
  }

  /**
   * 显式复位（`error` → `idle`）。**唯一**离开 `error` 的路径，由调用方驱动。
   *
   * 保留 `lastError`（供 UI/日志诊断），因为 `lastError` 不是状态、不会让 `canStartWriter` 变 `true`。
   *
   * **BOOT-003B 修复（D-RESET）**：原实现把 `error → idle` 交给 `transitionTo()`，
   * 而 `LEGAL_TRANSITIONS.error = ['error']`（契约 §4.2 表里 `error` 行确实只允许幂等），
   * 于是 `reset()` **必然抛 `illegal_transition`**：崩溃自动重启、旁路停机后的复位
   * 全部静默失效，状态永久卡在 `error`，`canStartWriter` 恒 false。
   * 现按契约文档语义（「`reset()` 是唯一离开 `error` 的路径」）把它实现为**显式例外**：
   * 仍只允许从 `error` 出发，仍然只落到 `idle`，仍然是唯一入口 —— 只是不再受迁移表那一行约束。
   *
   * @throws CoreLifecycleError `illegal_transition`（非 `error`）。
   */
  reset(): void {
    if (this.stateValue !== 'error') {
      throw new CoreLifecycleError(
        'illegal_transition',
        `reset() 只允许从 error 复位（当前 ${this.stateValue}）。`,
        this.stateValue,
        'idle',
      );
    }
    // 显式例外：不从迁移表推导（表内 error 行只表达「error 自身幂等」）。
    this.stateValue = 'idle';
    this.sinceMs = this.now();
    this.notify();
  }

  /** 迁移守卫 + 落状态 + 通知。 */
  private transitionTo(to: CoreLifecycleState): void {
    const from = this.stateValue;
    if (!isLegalTransition(from, to)) {
      throw new CoreLifecycleError(
        'illegal_transition',
        `非法迁移 ${from} → ${to}（契约 §4.2 迁移表）。`,
        from,
        to,
      );
    }
    if (from === to) return; // 仅 error → error 可命中；由 markError() 直接处理，此处防御性短路。
    this.stateValue = to;
    this.sinceMs = this.now();
    this.notify();
  }

  /** 通知全部订阅者（快照副本；单个订阅者异常被隔离）。 */
  private notify(): void {
    if (this.listeners.size === 0) return;
    const snapshot = this.getSnapshot();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {
        // 订阅者异常不得影响状态机自身的确定性；这里**不写日志**，避免把宿主信息带出本模块。
      }
    }
  }
}

/** 便捷构造（宿主装配用；与 `new CoreLifecycle()` 等价）。 */
export function createCoreLifecycle(options: CoreLifecycleOptions = {}): CoreLifecycle {
  return new CoreLifecycle(options);
}
