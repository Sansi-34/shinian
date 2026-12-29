/**
 * desktop/coreRunner.ts —— 拾念 Core 进程编排（Electron `utilityProcess`）
 *
 * 职责（契约 §4.1 / §4.3 / §5.4）：
 *  1. `utilityProcess.fork()` 拉起 Core 子进程；
 *  2. **配置（含内存主密钥与桌面令牌）只经私有 Structured Clone 消息通道下发**，
 *     严禁通过 `argv`、环境变量、命令行参数、临时文件或日志传递；
 *  3. `ready` 握手（携带实际端口 `port` 与 `instanceId`）后才允许开窗口；20 秒超时视为失败并回收子进程；
 *  4. 退出/崩溃可观察；`ready` 之后异常退出**最多自动重启一次**并记录；
 *  5. 三层停机确认 + 5 秒兜底回收。
 *
 * DESKTOP-001BC 只增（契约 §4.4，**不改**上述任何既有语义/签名/消息协议）：
 *  - 内部持有 `CoreLifecycle` 状态机（`desktop/coreLifecycle.ts`），对外暴露只读
 *    `getLifecycleSnapshot()` / `canStartWriter()`；
 *  - 停机三层结果（`confirmed`）如实反映到生命周期：**未确认退出 → error（zombie）**，
 *    从而让 SHELL 能判定「不能确认旧 Core 停止时禁止启动新的 Vault 写入者」；
 *  - `CoreRunnerState` 字面量、`forkCore()` 签名、消息协议、密钥只走 init 消息的约束**均未改动**。
 *
 * 消息协议（Lead 批准的跨工作流协议，SHELL ↔ CORE 双方按此实现）：
 *  父→子 `{ type: 'shinian:core:init', payload: RuntimeConfig & { desktopToken, instanceId, keyMaterial } }`
 *       其中 `payload.keyMaterial = { masterKeyBase64, fingerprint }` 是主密钥**唯一**的传递路径：
 *       不写 argv、不写 env、不写日志、不写盘（与 CORE 侧 `src/core/desktopCoreEntry.ts` 逐字对齐）。
 *  父→子 `{ type: 'shinian:core:shutdown', reason?: string }`
 *  子→父 `{ type: 'shinian:core:ready', payload: { port, instanceId } }`
 *        `{ type: 'shinian:core:error', payload: { code, message } }`
 *        `{ type: 'shinian:core:stopped', payload?: { graceful: boolean } }`
 *
 * 状态：全部运行时行为 **UNVERIFIED — 本轮仅源码与静态检查**（本机无 electron 可执行文件，
 * 也不得安装）。尤其以下三点未经实测：
 *  - `utilityProcess` 的 Structured Clone 是否按预期搬运 `Uint8Array`；
 *  - `spawn` 之后立刻 `postMessage` 是否会被子进程丢失（本实现带 init 重发兜底）；
 *  - `UtilityProcess.kill()` 在 Windows 上是否等价终止信号并能让 `better-sqlite3` 正常收尾。
 */

import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { utilityProcess } from 'electron';
import type { UtilityProcess } from 'electron';
import { chooseReceipt, isCleanShutdown as computeCleanShutdown } from './stopReceipt.js';
import { CoreLifecycle, CoreLifecycleError } from './coreLifecycle.js';
import type { CoreLifecycleSnapshot, CoreRunnerStateName } from './coreLifecycle.js';

/** 私有消息协议版本：与 CORE 子进程入口约定，任何字段变更必须升版。 */
export const CORE_PROTOCOL_VERSION = 2 as const;

/*
 * 自动重启：**本轮关闭**（DESKTOP-BOOT-003C FIX-C03）。
 *
 * 旧实现「`ready` 之后异常退出最多自动重启一次」会让同一个 Main 在没有完整停机证据的情况下
 * 再次拉起写入者，且复用同一 `instanceId`，审计判定为「异常恢复能力无法证明安全」。
 * 因此本版本**不再有任何自动重启路径**：Core 异常退出 → 生命周期 `error` →
 * 由用户在满足安全条件后显式重新启动。`restartCount` 保留字段，恒为 0。
 */

/** 5 秒兜底回收上限（契约 §4.1 / 架构 §9.3-6）。 */
const SHUTDOWN_DEADLINE_MS = 5000;
/** 第一层（消息请求优雅停机）等待窗口。 */
const GRACEFUL_WAIT_MS = 2000;
/** 第二层（`kill()`）等待窗口。 */
const TERMINATE_WAIT_MS = 2000;

/** `ready` 超时（Lead 裁决：20s 视为失败并回收子进程）。 */
const DEFAULT_READY_TIMEOUT_MS = 20000;
/** `init` 重发：子进程入口可能在 `spawn` 之后才注册 `parentPort` 监听。 */
const INIT_RETRY_MS = 2500;
const INIT_MAX_ATTEMPTS = 3;

export type CoreRunnerState = 'idle' | 'forking' | 'ready' | 'stopping' | 'stopped' | 'crashed';

/**
 * DESKTOP-BOOT-004 · Core 子进程环境白名单（DS-BOOT-04）。
 *
 * `utilityProcess.fork` 默认继承主进程全部环境变量；而 Core 侧有 22 个
 * `process.env.SHINIAN_*` 读取点（含 `SHINIAN_TENANT_DB` / `SHINIAN_MASTER_KEY_FILE` /
 * `SHINIAN_ALLOW_MCP_*` / `SHINIAN_ALLOW_RESEARCH`）。REAUDIT-BOOT-003 §5 明确要求
 * 「下一候选应将批准的合成环境显式传给子进程」。
 *
 * 因此这里只放行运行系统必需项及 `SHINIAN_OFFLINE_ONLY`，其余一律不传；并把三道高风险外联/执行开关**硬置 0**：
 * 桌面端默认关闭第三方 MCP 执行与 L3 联网研究（仅允许用户显式配置的 L1/L2 BYOK 模型，未配置时纯离线），
 * 即使启动者 shell 里配了这些变量也不会被 Core 读到。
 */
const CORE_ENV_ALLOWLIST: readonly string[] = [
  'SystemRoot',
  'windir',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PATH',
  'TEMP',
  'TMP',
  'SHINIAN_OFFLINE_ONLY',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
];

function buildCoreEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of CORE_ENV_ALLOWLIST) {
    const value = process.env[name];
    if (typeof value === 'string' && value.length > 0) env[name] = value;
  }
  env['SHINIAN_ALLOW_MCP_EXECUTION'] = '0';
  env['SHINIAN_ALLOW_MCP_WRITE_EXECUTION'] = '0';
  return env;
}

/**
 * 编译期断言（DESKTOP-001BC 只增）：`CoreRunnerState` 的字面量必须与
 * `coreLifecycle.ts` 的 `CoreRunnerStateName` **完全一致**（双向 assignable）。
 *
 * 为什么保留两处声明：`CoreRunnerState` 的裸字面量是 001A 证据的一部分，契约 §4.3-6 明确
 * **不得改名**；而 `coreLifecycle.ts` 必须零 `electron` 依赖，不能反过来 import 本文件。
 * 任何一侧漂移（增/删/改名）都会在使用该别名的文件里直接编译报错。
 */
export type CoreRunnerStateBindsToLifecycle = CoreRunnerState extends CoreRunnerStateName
  ? CoreRunnerStateName extends CoreRunnerState
    ? true
    : never
  : never;

export interface CoreReady {
  readonly port: number;
  readonly instanceId: string;
  /** 本次 fork 的启动身份（DESKTOP-BOOT-003C FIX-C04：每次 fork 必须独立）。 */
  readonly coreStartId?: string;
}

/**
 * 每次 fork 的**独立启动身份**（DESKTOP-BOOT-003C FIX-C04 / FIX-C03）。
 *
 * 为什么需要它：`instanceId` 是「Vault + Main」层面的实例标识，崩溃重启/重新打开时可能复用；
 * 而 `coreStartId` 每次 fork 重新随机生成，用来判定「这条 ready / error / stopped / exit
 * 到底属于哪一次 fork」。旧实例的迟到消息因此不可能污染新实例状态。
 */
export interface CoreStartIdentity {
  readonly coreStartId: string;
  readonly instanceId: string;
  /** 本次写入授权面向的 Vault（与锁记录一致，仅用于核验）。 */
  readonly vaultId: string;
  /** Vault 生命周期代次（与锁记录一致，仅用于核验）。 */
  readonly generation: number;
}

/**
 * 子进程回报的**停机回执**（DESKTOP-BOOT-003C FIX-C03）。
 *
 * 审计要求「分别记录实际进程退出、退出码、数据库关闭结果、WAL checkpoint 结果、锁释放结果」，
 * 且「不得把进程退出等同于数据库正常停机」。因此数据库侧结论必须由子进程自己回报：
 *  - `dbClose`：`ok` / `failed` / `skipped` / `not-initialized`；
 *  - `walCheckpoint`：`ok` / `failed` / `skipped`。
 * 这些字段**只作如实记录**；进程 `exit` 事件仍然是「写入者已停止」的唯一可信证据。
 */
export interface CoreCloseReceipt {
  readonly graceful: boolean;
  readonly dbClose: CoreCloseState;
  readonly walCheckpoint: CoreCloseState;
  readonly coreStartId: string | null;
}

export type CoreCloseState = 'ok' | 'failed' | 'skipped' | 'not-initialized' | 'unknown';

/**
 * 桌面侧 `database.*`（结构对齐 CORE `src/core/runtimeConfig.ts` 的
 * `DatabaseRuntimeOptions`；CORE 落地前本类型为**本地镜像**，UNVERIFIED）。
 */
export interface DesktopDatabaseRuntimeOptions {
  readonly controlDbPath: string;
  readonly tenantDbPath: string;
  readonly resourceDir: string;
  readonly backupDir: string;
  readonly migrationsDir: string;
  readonly controlMigrationsDir: string;
  readonly busyTimeoutMs?: number;
  /**
   * `<Vault>/.shinian/vault.json` 的绝对路径（DESKTOP-BOOT-003C FIX-C05）。
   *
   * Core 打开任何 SQLite 之前要用它校验 Vault 版本与密钥指纹（`src/db/openGuard.ts`）。
   * 不传时门禁会按 `dirname(controlDbPath)/vault.json` 推导。
   */
  readonly vaultJsonPath?: string;
  /**
   * 受控增量升级开关（默认 false）：仅在主进程完成升级前快照且确认无其它写入者时显式置 true。
   */
  readonly allowPendingMigrations?: boolean;
}

/**
 * 桌面侧 `RuntimeConfig`（结构对齐契约 §3.1；CORE 落地后应改成 import 其真实类型）。
 * 注意：`desktopToken` 属于敏感值，本进程内只允许出现在发给子进程的 init 消息里。
 */
export interface DesktopCoreRuntimeConfig {
  readonly runtimeMode: 'desktop';
  readonly host: string;
  readonly port: number;
  readonly clientDir: string | null;
  readonly offlineOnly: boolean;
  readonly instanceId: string;
  readonly desktopToken: string;
  readonly database: DesktopDatabaseRuntimeOptions;
}

/**
 * 主密钥材质：CORE 侧 `src/core/desktopCoreEntry.ts` 在子进程内重建 `KeyProvider` 所需的最小结构。
 *
 * 为什么是 base64 而不是「转移后的 ArrayBuffer」：结构化克隆无法搬运函数，握手双方最终都必须在
 * 子进程内**重建** `KeyProvider`；CORE 已按 `payload.keyMaterial.masterKeyBase64` 实现（Lead 批准）。
 * 已知局限（如实记录）：base64 字符串无法被原地清零，只能保证它只存在于 init 消息与本进程内存中，
 * 不写日志、不写盘、不进 argv/env。
 */
export interface CoreKeyMaterial {
  readonly masterKeyBase64: string;
  readonly fingerprint: string;
}

/** Lead 批准的 init payload：`RuntimeConfig & { desktopToken, instanceId }`（CORE 追加 `keyMaterial`）。 */
export type CoreInitPayload = DesktopCoreRuntimeConfig & {
  readonly desktopToken: string;
  readonly instanceId: string;
  readonly keyMaterial: CoreKeyMaterial;
  /** DESKTOP-BOOT-003C：本次 fork 的独立启动身份（子进程必须回显 `coreStartId`）。 */
  readonly startIdentity: CoreStartIdentity;
};

/** SHELL → Core。 */
export interface CoreInitMessage {
  readonly type: 'shinian:core:init';
  readonly protocolVersion: typeof CORE_PROTOCOL_VERSION;
  readonly restartAttempt: number;
  readonly payload: CoreInitPayload;
}

export interface CoreShutdownMessage {
  readonly type: 'shinian:core:shutdown';
  readonly reason?: string;
}

export type ShellToCoreMessage = CoreInitMessage | CoreShutdownMessage;

/** Core → SHELL。 */
export interface CoreReadyMessage {
  readonly type: 'shinian:core:ready';
  readonly payload: CoreReady;
}

export interface CoreErrorMessage {
  readonly type: 'shinian:core:error';
  readonly payload: {
    readonly code: string;
    readonly message: string;
    /** 该消息属于哪一次 fork（缺省 = 旧子进程，父端按不匹配处理）。 */
    readonly coreStartId?: string;
  };
}

export interface CoreStoppedMessage {
  readonly type: 'shinian:core:stopped';
  readonly payload?: {
    readonly graceful: boolean;
    readonly coreStartId?: string;
    readonly dbClose?: string;
    readonly walCheckpoint?: string;
  };
}

export type CoreToShellMessage = CoreReadyMessage | CoreErrorMessage | CoreStoppedMessage;

export type CoreStopLayer = 'graceful' | 'terminate' | 'forced' | 'zombie';

/**
 * 停机结论的**证据等级**（DESKTOP-BOOT-003B FIX-03）。
 *
 * 审计要求区分三种状态：A 已发送关闭请求 / B 已请求强制终止 / C 已收到与当前实例匹配的
 * **可信退出证据**。只有 C 才能解除 Vault 排他锁。因此返回结构必须把「凭什么说它退出了」
 * 写清楚，而不是只给一个布尔值：
 *  - `exit-event`：收到**本次尝试**（同 attempt、同 child 句柄）的 `exit` 事件 —— 唯一的 C；
 *  - `no-child-handle`：本 runner 从未持有子进程（或已由可信 exit 清空），没有写入者需要回收；
 *  - `already-stopped`：此前已确认停止且句柄为空，重复调用（幂等）；
 *  - `unconfirmed`：既无 exit 事件也无空句柄 —— 视为 zombie，**不得释放锁**。
 */
export type CoreStopEvidence = 'exit-event' | 'no-child-handle' | 'already-stopped' | 'unconfirmed';

/**
 * 该证据是否足以解除「写入者互斥」（即可释放 Vault 排他锁）。
 *
 * **只有** `unconfirmed` 不够。前三种都意味着「本 runner 已不持有任何存活子进程」：
 *  - `exit-event`：收到本次 attempt 的 exit（C，最强）；
 *  - `no-child-handle`：从未 fork 或已由可信 exit 清空；
 *  - `already-stopped`：此前已确认停止且句柄为空。
 * 注意 `kill()` 的返回值**永不**参与本判定。
 */
export function isTrustedStopEvidence(evidence: CoreStopEvidence): boolean {
  return evidence === 'exit-event' || evidence === 'no-child-handle' || evidence === 'already-stopped';
}

export interface CoreStopResult {
  /** 是否在 5 秒兜底窗口内确认退出。false = 需要主进程强制退出（残留风险）。 */
  readonly confirmed: boolean;
  readonly layer: CoreStopLayer;
  readonly elapsedMs: number;
  readonly exitCode: number | null;
  /** 证据等级：只有 `exit-event` 属于「可信退出证据 C」（BOOT-003B FIX-03）。 */
  readonly evidence: CoreStopEvidence;
  /** 本次停机对应的 Core 实例标识（未 ready 过为 null）。 */
  readonly instanceId: string | null;
  /** 本次停机对应的 fork 尝试序号（用于区分迟到事件）。 */
  readonly attempt: number;
  /** 本次 fork 的启动身份（未 fork 时为 null）。 */
  readonly coreStartId: string | null;
  /**
   * 子进程自报的停机回执（DESKTOP-BOOT-003C FIX-C03）。
   *
   * `null` = 子进程没有回报回执（被杀/崩溃/从未 ready）——
   * 这时数据库是否已正常关闭**未知**，绝不假定为成功。
   */
  readonly receipt: CoreCloseReceipt | null;
  /**
   * **是否真的是"干净停机"**（DESKTOP-BOOT-003D FIX-04）。
   *
   * 口径：拿到可信 exit 证据 **且** 子进程回执确认 `graceful=true` **且** `dbClose='ok'`。
   * 旧实现把「第一等待窗内任意退出」直接标成 `layer='graceful'`，于是被 kill 的子进程
   * 也可能显示为优雅关闭。`cleanShutdown` 是唯一允许用于「正常关闭」措辞与「退出码 0」的判据。
   */
  readonly cleanShutdown: boolean;
}

export type CoreLogLevel = 'info' | 'warn' | 'error';
export type CoreLogger = (level: CoreLogLevel, message: string) => void;

export interface ForkCoreOptions {
  /**
   * Core 子进程入口的**绝对路径**。
   * 该入口由 CORE 工作流产出（`src/core/desktopCoreEntry.ts` → 编译为
   * `<repo>/dist/core/desktopCoreEntry.js`）。它必须：读 `shinian:core:init` → 调
   * `createApp(config)` → 回 `shinian:core:ready` → 收 `shinian:core:shutdown` 后优雅关闭并回
   * `shinian:core:stopped`。入口不存在时 `forkCore()` 立即抛 `CoreRunnerError('core_entry_missing')`
   * （fail closed，绝不静默降级到“假服务”）。
   */
  readonly coreEntryPath: string;
  readonly runtimeConfig: DesktopCoreRuntimeConfig;
  /**
   * 主密钥（32 字节）。本模块只做两件事：
   *  1. 构造时复制一份**独立副本**（`ownMasterKey`，DESKTOP-BOOT-003D FIX-02）；
   *  2. 只在停机/崩溃时清零**自己那份副本**，发送 init 时也只发送副本。
   *
   * 绝不写日志、不落盘、不进 argv/env。调用方 Buffer 归调用方所有，
   * 由 Vault 会话在自身释放时清零（旧实现曾在 `stop()` 里清零传入 Buffer，
   * 导致会话密钥被清成 32 个 0 字节 —— 见 FIX-02）。
   */
  readonly masterKey: Buffer;
  readonly masterKeyFingerprint: string;
  /**
   * 透传给 Node 子进程的 **Node 运行器选项**（不是业务参数、不是密钥通道）。
   * 仅 dev 模式使用 `['--import', 'tsx']`：让 `utilityProcess` 直接加载 TypeScript 入口
   * `src/core/desktopCoreEntry.ts`，从而绕开 `dist/core` 产物的 ESM 说明符问题。
   * 打包态**必须不传**（只用编译产物，不加 loader）。
   */
  readonly execArgv?: readonly string[];
  readonly readyTimeoutMs?: number;
  /**
   * 本次 fork 面向的 Vault 标识（DESKTOP-BOOT-003C FIX-C04：握手要能对应「哪个 Vault」）。
   * 只用于身份核验与诊断，不参与授权。
   */
  readonly vaultId?: string;
  /**
   * 「现在还能不能下发 init」的硬前置（DESKTOP-BOOT-003D FIX-03）。
   *
   * SHELL 必须提供：读锁文件复核 `lockOwnerId` 仍是自己。
   * 未提供 ⇒ 视为不可发送（fail closed），不会 fork 出一个无权写入的 Core。
   */
  readonly canSendInit?: () => boolean;
  /**
   * 失去写入授权时的回调（DESKTOP-BOOT-003D FIX-03）。
   *
   * Runner 只会用它通知 SHELL 去停机；**不会**据此放行任何新的写入者。
   */
  readonly onOwnershipLost?: (detail: string) => void;
  /**
   * 当前 Vault 生命周期代次（DESKTOP-BOOT-003B FIX-03/FIX-05）。
   *
   * 只用于**标识与判定**：写进生命周期快照，让「旧代次的迟到事件」可被识别；
   * 不参与任何授权或解密，缺省为 `null`（不伪造代次）。
   */
  readonly vaultGeneration?: number | null;
  /**
   * 每次 `ready` 握手成功后回调（**含崩溃自动重启后的第二次 ready**）。
   *
   * 为什么需要：`corePort` 只在主进程首次 `waitForReady()` 时赋值，崩溃重启后
   * Core 会拿到**新的动态端口**；若主进程不更新端口，CSP 的 `connect-src`、
   * 窗口加载地址、令牌注入的 `isCoreUrl()` 判定都会停留在旧端口 —— 重启等于无效。
   * 因此把「端口变了」这一事实通过回调同步给 SHELL 编排层。
   */
  readonly onReady?: (ready: CoreReady) => void;
  readonly logger?: CoreLogger;
}

export interface CoreHandle {
  readonly state: CoreRunnerState;
  readonly port: number | null;
  readonly instanceId: string | null;
  /** 子进程 PID（`utilityProcess.pid`；尚未 fork / 已回收为 `null`）。只用于绑定锁记录与诊断。 */
  readonly pid: number | null;
  /** 本次 fork 的独立启动身份（未 fork 为 `null`）。 */
  readonly coreStartId: string | null;
  /** 当前 fork 尝试序号（停机证据绑定用）。 */
  readonly attempt: number;
  /** 写入授权是否仍有效（失去锁所有权后为 false）。 */
  readonly ownershipValid: boolean;
  readonly restartCount: number;
  /**
   * 只读生命周期观测（DESKTOP-001BC 契约 §4.4 只增项）。
   *
   * 返回 `{ state: CoreLifecycleState; since: string; lastError: DesktopErrorLike | null }`，
   * 由内部 `CoreLifecycle` 状态机驱动（与 `state` 的 `CoreRunnerState` 并存，后者语义未改）。
   *
   * SHELL 判定口径：**`canStartWriter ⇔ snapshot.state ∈ {'idle','stopped'}`**。
   * 尤其：停机未确认（zombie）时 snapshot.state 必为 `'error'` —— 这就是
   * 「不能确认旧 Core 停止时禁止启动新的 Vault 写入者」的可判定依据。
   */
  getLifecycleSnapshot(): CoreLifecycleSnapshot;
  /** 与 `getLifecycleSnapshot().state ∈ {'idle','stopped'}` 等价的便捷判定（只读、无副作用）。 */
  canStartWriter(): boolean;
  waitForReady(): Promise<CoreReady>;
  /** 三层停机 + 5 秒兜底；幂等。 */
  stop(reason: string): Promise<CoreStopResult>;
}

export class CoreRunnerError extends Error {
  readonly code:
    | 'core_entry_missing'
    | 'core_entry_unreadable'
    | 'core_ready_timeout'
    | 'core_ready_rejected'
    | 'core_exited_before_ready'
    | 'core_fork_failed'
    /**
     * DESKTOP-001BC 只增：旧 Core 未被确认停止（`stopping`）或处于 `error`，
     * 因此拒绝拉起新的写入者（契约 §4.3-2 / §4.3-3）。
     */
    | 'core_writer_conflict';

  constructor(code: CoreRunnerError['code'], message: string) {
    super(message);
    this.name = 'CoreRunnerError';
    this.code = code;
  }
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: Error): void;
}

function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

/**
 * 校验 Core 回报的消息形状（fail closed：未知/畸形消息一律忽略并记录，不猜测）。
 * 日志只落 `type` 与 `code`，**不落** payload 内容（避免把路径之外的信息或密钥写进日志）。
 */
export function isCoreToShellMessage(value: unknown): value is CoreToShellMessage {
  const record = asRecord(value);
  if (record === null) return false;
  const type = record['type'];

  if (type === 'shinian:core:ready') {
    const payload = asRecord(record['payload']);
    if (payload === null) return false;
    const port = payload['port'];
    const instanceId = payload['instanceId'];
    const coreStartId = payload['coreStartId'];
    return (
      typeof port === 'number' &&
      Number.isInteger(port) &&
      port > 0 &&
      port <= 65535 &&
      typeof instanceId === 'string' &&
      instanceId.length > 0 &&
      instanceId.length <= 128 &&
      // DESKTOP-BOOT-003D FIX-04：协议 v2 起 ready **必须**带完整启动身份。
      typeof coreStartId === 'string' &&
      coreStartId.length > 0 &&
      coreStartId.length <= 128
    );
  }
  if (type === 'shinian:core:error') {
    const payload = asRecord(record['payload']);
    if (payload === null) return false;
    const coreStartId = payload['coreStartId'];
    return typeof payload['code'] === 'string'
      && typeof payload['message'] === 'string'
      && typeof coreStartId === 'string'
      && coreStartId.length > 0;
  }
  if (type === 'shinian:core:stopped') {
    const body = asRecord(record['payload']);
    if (body === null) return false;
    const coreStartId = body['coreStartId'];
    // FIX-04：停机回执同样必须带本次启动身份，否则无法归属到具体 Core。
    return typeof body['graceful'] === 'boolean'
      && typeof coreStartId === 'string'
      && coreStartId.length > 0;
  }
  return false;
}

class CoreRunner implements CoreHandle {
  private readonly options: ForkCoreOptions;
  private readonly readyTimeoutMs: number;
  private readonly logger: CoreLogger;

  private proc: UtilityProcess | null = null;
  private runnerState: CoreRunnerState = 'idle';
  /**
   * 生命周期状态机（DESKTOP-001BC 契约 §4）。只由本类的显式调用驱动，
   * **不 import electron**、无计时器、无 I/O —— 因此不会引入 timer 泄漏。
   */
  private readonly lifecycle = new CoreLifecycle();
  /**
   * 本次 `stop()` 是否发生在「启动未完成」（`starting`）阶段（R1）。
   * 只影响**未确认退出**时的错误码归因（`core_start_aborted` vs `core_stop_unconfirmed`）。
   */
  private stoppedDuringStartup = false;
  private readyDeferred: Deferred<CoreReady> = defer<CoreReady>();
  private exitSignal: Deferred<number | null> | null = null;
  private initTimer: NodeJS.Timeout | null = null;
  private initAttempts = 0;
  private restarts = 0;
  private lastExitCode: number | null = null;
  private readyInfo: CoreReady | null = null;
  /**
   * fork 尝试序号（BOOT-003B FIX-03/04）：每次 `start()` 自增。
   *
   * 所有子进程事件回调都绑定「proc 句柄 + attempt」双标识，只有二者都与当前值一致时才处理；
   * 旧实例的迟到 `exit` / `ready` / 错误回执一律丢弃，**不得**清空新句柄、置 ready 或释放锁。
   */
  private attemptValue = 0;
  /** 最近一次收到可信 exit 事件的 attempt（用于停机证据判定）。 */
  private exitedAttempt: number | null = null;
  /** 停机单飞：并发/重复 stop() 共享同一个 Promise（T06 重复关闭）。 */
  private stopPromise: Promise<CoreStopResult> | null = null;
  /**
   * 本次 fork 的独立启动身份（DESKTOP-BOOT-003C FIX-C04）。
   *
   * 每次 `start()` 重新随机生成；子进程必须在 ready/error/stopped 里回显它，
   * 父端据此丢弃「旧 fork 的迟到消息」——与 attempt/句柄双标识共同构成三重防线。
   */
  private coreStartIdValue: string | null = null;
  /** 当前这一轮 fork 收到的子进程停机回执（FIX-C03：与进程退出分别记录）。 */
  private receipt: CoreCloseReceipt | null = null;
  /**
   * Runner 独占的主密钥副本（DESKTOP-BOOT-003D FIX-02）。
   *
   * 所有权约定：这份 Buffer 由 Runner 拥有，只在 Runner 停机时清零；
   * 调用方（Vault 会话）的 Buffer 属于会话，由会话在自身释放时清零。两者互不影响。
   */
  private readonly ownMasterKey: Buffer;
  /** 是否已因失去锁所有权而被判为不可继续（FIX-03）。 */
  private ownershipLost = false;

  constructor(options: ForkCoreOptions) {
    this.options = options;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.logger = options.logger ?? (() => {});
    // FIX-02：立刻复制一份独立副本；调用方 Buffer 的生命周期从此与 Runner 无关。
    this.ownMasterKey = Buffer.from(options.masterKey);
  }

  get state(): CoreRunnerState {
    return this.runnerState;
  }

  get port(): number | null {
    return this.readyInfo?.port ?? null;
  }

  get instanceId(): string | null {
    return this.readyInfo?.instanceId ?? null;
  }

  get pid(): number | null {
    const proc = this.proc;
    if (proc === null) return null;
    const value = proc.pid;
    return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
  }

  get coreStartId(): string | null {
    return this.coreStartIdValue;
  }

  /** 当前 fork 尝试序号（DESKTOP-BOOT-003D FIX-01：停机证据必须能绑定到这一次 fork）。 */
  get attempt(): number {
    return this.attemptValue;
  }

  /** 写入授权是否仍然有效（FIX-03：失去所有权后 Shell 应立刻停机）。 */
  get ownershipValid(): boolean {
    return !this.ownershipLost;
  }

  get restartCount(): number {
    return this.restarts;
  }

  /* ---- DESKTOP-001BC 只增：生命周期观测（契约 §4.4）--------------------- */

  /** @see CoreHandle.getLifecycleSnapshot */
  getLifecycleSnapshot(): CoreLifecycleSnapshot {
    return this.lifecycle.getSnapshot();
  }

  /** @see CoreHandle.canStartWriter */
  canStartWriter(): boolean {
    return this.lifecycle.canStartWriter;
  }

  /**
   * 记录生命周期错误（不抛错：runner 的既有控制流不得因状态机而改变）。
   *
   * 消息由 `coreLifecycle.markError()` 统一脱敏（密钥/令牌/路径），本方法只负责"失败也不炸"。
   */
  private markLifecycleError(code: string, message: string): void {
    try {
      this.lifecycle.markError(code, message);
    } catch (error: unknown) {
      this.logLifecycleFailure(code, error);
    }
  }

  /** 显式 `reset()`（error → idle）。只允许在「已确认旧 Core 退出」或「一次性崩溃重启」处调用。 */
  private lifecycleExplicitReset(step: string): void {
    try {
      this.lifecycle.reset();
    } catch (error: unknown) {
      this.logLifecycleFailure(step, error);
    }
  }

  private logLifecycleFailure(step: string, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    this.logger('warn', `生命周期状态机在 ${step} 步骤拒绝迁移（已忽略，不影响 Core 进程）：${detail}`);
  }

  /**
   * 停机入口推进生命周期（契约 §4.2，含 Lead 修订 **R1**）：
   *
   *  - `ready → stopping`：标准路径；
   *  - `starting → stopping`（R1）：`fork` 之后 / `ready` 之前收到停机请求（`waitForReady()` 20s
   *    超时、握手完成前切换/关闭工作空间）**走正常停机**，不再绕行 `starting → error`，
   *    因此 SHELL 不会看到「启动中 → 报错 → 空闲」的伪故障序列；
   *    仅当后续**未能确认**旧进程退出时，才由 `reflectStopOutcome()` 记 `core_start_aborted`。
   *  - 其它状态（`idle`/`stopped`/`error`/`stopping`）不迁移：`stop()` 必须幂等，
   *    且不得因状态机拒绝而改变既有停机语义。
   */
  private enterLifecycleStopping(): void {
    const state = this.lifecycle.state;
    if (state !== 'ready' && state !== 'starting') return;
    if (state === 'starting') {
      // 标记本次停机发生在「启动未完成」阶段：仅在未确认退出时才用 `core_start_aborted` 归因。
      this.stoppedDuringStartup = true;
    }
    try {
      this.lifecycle.beginStop();
    } catch (error: unknown) {
      this.logLifecycleFailure('beginStop', error);
    }
  }

  /**
   * 把**停机确认结果**如实反映到生命周期（契约 §4.3-3 / §4.4，任务 B.3）。
   *
   *  - `confirmed === true` 且此前经历过 `stopping` → `stopped`（唯一正常落点，R1 下含启动阶段停机）；
   *  - `confirmed === false`（zombie）→ `error`，`canStartWriter` 恒 `false`；
   *    若本次停机发生在启动未完成阶段，错误码归因为 `core_start_aborted`（Lead 裁决保留该码）；
   *  - `confirmed === true` 但本次停机没走 `stopping`（异常旁路）→ 先记 `error` 再**显式**
   *    `reset()` 回 `idle`：旧 Core 已确认退出，不保留 error 封锁；但绝不静默回到 `ready`。
   */
  private reflectStopOutcome(outcome: CoreStopResult): void {
    if (!outcome.confirmed) {
      const detail = `Core 未在兜底窗口内确认退出（layer=${outcome.layer}，elapsedMs=${outcome.elapsedMs}）：禁止启动新的 Vault 写入者。`;
      if (this.stoppedDuringStartup) {
        this.markLifecycleError('core_start_aborted', `启动阶段停机未能确认退出。${detail}`);
      } else {
        this.markLifecycleError('core_stop_unconfirmed', detail);
      }
      return;
    }
    const state = this.lifecycle.state;
    if (state === 'stopping') {
      try {
        this.lifecycle.settleStop({ confirmed: true });
      } catch (error: unknown) {
        this.logLifecycleFailure('settleStop', error);
      }
      return;
    }
    if (state === 'stopped') return; // 已经是可启动写入者的状态，无需迁移。
    if (state === 'idle') {
      // 从未 fork（或入口校验前失败）且当前无子进程：保持 idle 即可。
      if (this.proc === null) return;
      this.markLifecycleError(
        'core_stop_unconfirmed',
        '子进程句柄仍存在，无法确认 Core 已退出；保持 error（禁止启动新的 Vault 写入者）。',
      );
      return;
    }
    if (this.proc !== null) {
      // 关键防线：上一次停机若为 zombie，runnerState 已被置为 crashed（既有语义，不改），
      // 第二次 stop() 会走 idle/crashed 分支并返回 confirmed:true；
      // 但子进程句柄仍在 ⇒ 事实上**未确认退出**，绝不能凭此解除 error 封锁，
      // 否则会放行新的 Vault 写入者并破坏「写入者互斥」。
      this.markLifecycleError(
        'core_stop_unconfirmed',
        '子进程句柄仍存在，无法确认 Core 已退出；保持 error（禁止启动新的 Vault 写入者）。',
      );
      return;
    }
    this.markLifecycleError(
      'core_stop_confirmed_out_of_band',
      'Core 在未进入 stopping 的情况下确认退出（旁路停机）。',
    );
    this.lifecycleExplicitReset('reset(out-of-band-stop)');
  }

  start(): void {
    if (this.runnerState === 'forking' || this.runnerState === 'ready') {
      throw new CoreRunnerError('core_fork_failed', 'Core 已在运行，禁止重复 fork。');
    }
    const entry = this.options.coreEntryPath;
    if (!fs.existsSync(entry)) {
      throw new CoreRunnerError('core_entry_missing', `Core 子进程入口不存在：${entry}`);
    }
    const stat = fs.statSync(entry);
    if (!stat.isFile()) {
      throw new CoreRunnerError('core_entry_unreadable', `Core 子进程入口不是文件：${entry}`);
    }
    // DESKTOP-001BC（契约 §4.3-2 / §4.3-3）：**不能确认旧 Core 停止时禁止启动新的 Vault 写入者**。
    // 由生命周期状态机做唯一裁决：`stopping` → core_previous_not_stopped；`error` → 必须先显式 reset()。
    // 正常路径（新句柄 idle / 一次性崩溃重启前已 reset）不受影响。
    try {
      this.lifecycle.beginStart();
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      const reason = error instanceof CoreLifecycleError ? error.code : 'lifecycle_refused';
      throw new CoreRunnerError(
        'core_writer_conflict',
        `拒绝启动新的 Core 写入者（${reason}）：${detail}`,
      );
    }

    this.runnerState = 'forking';
    this.readyInfo = null;
    this.readyDeferred = defer<CoreReady>();
    this.exitSignal = defer<number | null>();
    this.initAttempts = 0;
    // DESKTOP-BOOT-003C FIX-C04：每次 fork 使用**独立启动身份**（随机、不可预测）。
    // 子进程必须在 ready/error/stopped 里回显它；本轮的迟到消息一律被丢弃。
    this.coreStartIdValue = randomBytes(16).toString('hex');
    // FIX-C03：停机回执按「本轮 fork」重置，避免上一轮的数据库关闭结论被当成本轮的。
    this.receipt = null;
    // BOOT-003B：每次 fork 建立独立 attempt 标识，并把「本实例属于哪个 instanceId / 代次」
    // 记录到生命周期快照里（迟到事件与旧代次状态由此可判定）。
    this.attemptValue += 1;
    const attempt = this.attemptValue;
    this.exitedAttempt = null;
    this.lifecycle.setIdentity({
      instanceId: this.options.runtimeConfig.instanceId,
      generation: this.options.vaultGeneration ?? null,
    });

    let proc: UtilityProcess;
    try {
      // 注意：**不传业务 argv**。任何敏感值都不得经由 argv。
      // `execArgv` 只承载 Node 运行器开关（dev 下的 `--import tsx`），与配置/密钥无关。
      // DESKTOP-BOOT-004（DS-BOOT-04）：**显式传递环境白名单**，不再继承主进程全量 env。
      // 理由：REAUDIT-BOOT-003 §5 指出「UtilityProcess 无显式 env 允许列表，MCP/研究开关
      // 及 Node 运行时环境仍在拒绝清单之外」。这里把可继承面收敛到 13 个运行必需项，
      // 并把第三方工具执行/联网研究三道开关**硬置为 0**（桌面端 offlineOnly 恒 true，
      // 发行策略本来就是关闭；这样即使外部 shell 配了这些变量也不会被 Core 读到）。
      const execArgv = this.options.execArgv;
      const spawnOptions = {
        stdio: 'inherit' as const,
        serviceName: 'shinian-core',
        env: buildCoreEnv(),
        ...(execArgv === undefined ? {} : { execArgv: [...execArgv] }),
      };
      proc = utilityProcess.fork(entry, [], spawnOptions);
    } catch (error: unknown) {
      this.runnerState = 'crashed';
      const reason = error instanceof Error ? error.message : String(error);
      this.markLifecycleError('core_fork_failed', `utilityProcess.fork 失败：${reason}`);
      throw new CoreRunnerError(
        'core_fork_failed',
        `utilityProcess.fork 失败${this.options.execArgv === undefined ? '' : `（execArgv=${this.options.execArgv.join(' ')}）`}：${reason}`,
      );
    }
    this.proc = proc;
    this.logger(
      'info',
      `Core 子进程已 fork（pid=${String(proc.pid ?? '')}，restartAttempt=${this.restarts}，execArgv=${this.options.execArgv === undefined ? '(none)' : this.options.execArgv.join(' ')}）`,
    );

    // BOOT-003B FIX-03/04：事件回调绑定「child 句柄 + attempt」双标识。
    // 旧实例的迟到事件（exit / ready / 错误回执）在这里被确定性丢弃，
    // 因此不可能清空新句柄、把新实例置 ready，或让 `stop()` 误判为已退出。
    proc.on('spawn', () => {
      if (!this.isCurrentAttempt(proc, attempt)) {
        this.logger('warn', `忽略过期 spawn 事件（attempt=${attempt}，当前 attempt=${this.attempt}）`);
        return;
      }
      this.logger('info', 'Core 子进程 spawn 事件已确认');
      this.sendInit();
    });
    proc.on('message', (message: unknown) => {
      this.onMessage(message, { source: proc, attempt });
    });
    proc.on('exit', (code: number) => {
      this.onExit(code, { source: proc, attempt });
    });
  }

  /** 该事件是否来自「当前这一轮 fork」的子进程（句柄与 attempt 都必须一致）。 */
  private isCurrentAttempt(source: UtilityProcess, attempt: number): boolean {
    return this.proc === source && this.attemptValue === attempt;
  }

  /** 当前是否仍可下发 init（SHELL 注入的锁所有权复核；未注入时按「不可发送」处理，fail closed）。 */
  private canSendInitNow(): boolean {
    if (this.ownershipLost) return false;
    const check = this.options.canSendInit;
    if (check === undefined) return false;
    try {
      return check() === true;
    } catch {
      return false;
    }
  }

  /**
   * 记录「失去写入授权」并停止推进（FIX-03）。
   *
   * 一旦所有权丢失：不再发送 init、不再重发、标记生命周期 error，并回调 SHELL 去停机。
   * 这不是自动恢复路径 —— 它只会让写入者更快停下，绝不会放行新的写入者。
   */
  private markOwnershipLost(detail: string): void {
    if (this.ownershipLost) return;
    this.ownershipLost = true;
    this.clearInitTimer();
    this.logger('error', `Core 写入授权已失效：${detail}`);
    this.markLifecycleError('vault_lock_ownership_lost', detail);
    const notify = this.options.onOwnershipLost;
    if (notify !== undefined) {
      try {
        notify(detail);
      } catch {
        // 回调异常不得影响 runner 自身状态收敛。
      }
    }
    // 握手阶段直接拒绝 ready，避免带着「已无权写入」的身份进入可用态。
    if (this.runnerState === 'forking') {
      this.runnerState = 'crashed';
      this.readyDeferred.reject(
        new CoreRunnerError('core_writer_conflict', `写入授权失效：${detail}`),
      );
    }
  }

  /** 供 Shell 主动触发「所有权已丢失」（例如心跳复核失败）。 */
  notifyOwnershipLost(detail: string): void {
    this.markOwnershipLost(detail);
  }

  /**
   * 下发 init（含 RuntimeConfig + 主密钥副本 + 桌面令牌）。
   * 重发策略：`spawn` 后 2.5s 未收到 ready 则重发，最多 3 次；
   * 只影响握手可靠性，不改变“敏感值只走消息通道”的约束。
   */
  private sendInit(): void {
    const proc = this.proc;
    if (proc === null) return;
    if (this.runnerState !== 'forking') return;
    // DESKTOP-BOOT-003D FIX-03：**失去锁所有权后不得再下发 init**。
    //
    // 旧实现里 `updateCoreBinding()` 发现所有权丢失只停心跳并返回，握手重发仍会继续，
    // 于是一个已经无权写入的 Main 仍能把 Core 拉起来开库。现在把「能否发送 init」
    // 变成每次发送前的**硬前置**：`canSendInit()` 由 SHELL 提供（读锁文件复核 lockOwnerId）。
    if (!this.canSendInitNow()) {
      this.markOwnershipLost('发送 init 前复核锁所有权失败：本进程已不再是该工作空间的写入者。');
      return;
    }
    this.initAttempts += 1;

    const config = this.options.runtimeConfig;
    const message: CoreInitMessage = {
      type: 'shinian:core:init',
      protocolVersion: CORE_PROTOCOL_VERSION,
      restartAttempt: this.restarts,
      payload: {
        ...config,
        desktopToken: config.desktopToken,
        instanceId: config.instanceId,
        // DESKTOP-BOOT-003C FIX-C04：握手/ready/error/stopped 都要能对应「本次 fork + 本 Vault + 本代次」。
        startIdentity: {
          coreStartId: this.coreStartIdValue ?? 'missing-core-start-id',
          instanceId: config.instanceId,
          vaultId: this.options.vaultId ?? '',
          generation: this.options.vaultGeneration ?? 0,
        },
        // 主密钥只经这条消息进入子进程；子进程内据此重建 KeyProvider，本进程 Buffer 停机时清零。
        // 纪律：base64 只作为「瞬时构造表达式」出现在 message 里，不额外落成局部变量，
        // 也不进入任何日志/错误信息；sendInit 返回后对它的唯一引用即失效（GC 可控范围内）。
        keyMaterial: {
          // 只发送 Runner 自己的副本（FIX-02）；且发送前已由 `canSendInit()` 核验锁所有权。
          masterKeyBase64: this.ownMasterKey.toString('base64'),
          fingerprint: this.options.masterKeyFingerprint,
        },
      },
    };

    try {
      proc.postMessage(message);
      this.logger(
        'info',
        `Core init 已通过私有消息通道下发（第 ${this.initAttempts} 次，protocolVersion=${CORE_PROTOCOL_VERSION}）`,
      );
    } catch (error: unknown) {
      const reason = error instanceof Error ? error.message : String(error);
      this.logger('error', `Core init 下发失败：${reason}`);
    }

    if (this.initAttempts < INIT_MAX_ATTEMPTS) {
      this.clearInitTimer();
      this.initTimer = setTimeout(() => {
        this.initTimer = null;
        if (this.runnerState === 'forking') this.sendInit();
      }, INIT_RETRY_MS);
      // 只作为握手兜底，不阻止主进程退出。
      this.initTimer.unref();
    }
  }

  private clearInitTimer(): void {
    if (this.initTimer !== null) {
      clearTimeout(this.initTimer);
      this.initTimer = null;
    }
  }

  private onMessage(message: unknown, origin: { source: UtilityProcess; attempt: number }): void {
    // 迟到消息防线（T05/T08）：非当前 child / 非当前 attempt 的消息一个字段都不采信。
    if (!this.isCurrentAttempt(origin.source, origin.attempt)) {
      this.logger(
        'warn',
        `忽略过期 Core 消息（origin attempt=${origin.attempt}，当前 attempt=${this.attempt}）`,
      );
      return;
    }
    if (!isCoreToShellMessage(message)) {
      const type = asRecord(message)?.['type'];
      this.logger('warn', `忽略形状非法的 Core 消息（type=${typeof type === 'string' ? type : 'unknown'}）`);
      return;
    }
    if (message.type === 'shinian:core:ready') {
      // 身份核验（FIX-04 + BOOT-003C FIX-C04）：ready 必须同时属于
      // **本次 init 声明的 instanceId** 与**本次 fork 的 coreStartId**。
      // 端口只接受合法正整数；否则一律按启动失败处理，绝不带着错误端口进入 ready。
      const expected = this.options.runtimeConfig.instanceId;
      const receivedInstance = message.payload.instanceId;
      const receivedStartId = message.payload.coreStartId;
      const portOk = Number.isInteger(message.payload.port) && message.payload.port > 0 && message.payload.port <= 65535;
      const startIdOk = typeof receivedStartId === 'string'
        && this.coreStartIdValue !== null
        && receivedStartId === this.coreStartIdValue;
      if (receivedInstance !== expected || !portOk || !startIdOk) {
        this.clearInitTimer();
        this.runnerState = 'crashed';
        const detail = receivedInstance !== expected
          ? `ready 的 instanceId（${receivedInstance}）与本次启动声明的实例不一致`
          : !portOk
            ? `ready 的 port 非法（${String(message.payload.port)}）`
            : 'ready 的 coreStartId 与本次 fork 的启动身份不一致（旧实例的迟到消息）';
        this.markLifecycleError('core_ready_identity_mismatch', `Core ready 身份核验失败：${detail}。`);
        this.logger('error', `Core ready 被拒绝：${detail}`);
        this.readyDeferred.reject(new CoreRunnerError('core_ready_rejected', `Core ready 被拒绝：${detail}`));
        return;
      }
      if (this.runnerState !== 'forking') {
        // 已在 ready/stopping/stopped 之后重复收到 ready：记录但不改状态（不覆盖端口与实例）。
        this.logger('warn', `忽略重复 ready（当前 state=${this.runnerState}，attempt=${origin.attempt}）`);
        return;
      }
      this.clearInitTimer();
      this.readyInfo = { port: message.payload.port, instanceId: receivedInstance };
      this.runnerState = 'ready';
      // 生命周期：starting → ready（唯一入口；不抛错以免改变既有握手控制流）。
      try {
        this.lifecycle.markReady();
      } catch (error: unknown) {
        this.logLifecycleFailure('markReady', error);
      }
      this.logger(
        'info',
        `Core ready 握手完成：port=${message.payload.port} instanceId=${message.payload.instanceId}`
          + `（attempt=${origin.attempt}，restartAttempt=${this.restarts}）`,
      );
      this.readyDeferred.resolve(this.readyInfo);
      // 通知 SHELL 编排层：端口/实例可能已变化（崩溃重启会分配新端口）。
      if (this.options.onReady !== undefined) {
        try {
          this.options.onReady(this.readyInfo);
        } catch (error: unknown) {
          const reason = error instanceof Error ? error.message : String(error);
          this.logger('error', `onReady 回调异常（已忽略，不影响 Core 运行）：${reason}`);
        }
      }
      return;
    }
    if (message.type === 'shinian:core:error') {
      // DESKTOP-BOOT-003 修复 + BOOT-003B FIX-04 收紧：
      // **只对「同一轮握手里由重发 init 引起的重复回执」降级为 info**。
      // 判定条件（缺一不可）：当前已 ready、已有 readyInfo、且本轮 init 确实重发过（attempts > 1）。
      // 其余情形（stopping/stopped/crashed/初次 init、或真正的初始化失败）一律按错误处理，
      // 绝不因为「不在 forking」就把真实故障吞成日志。
      // DESKTOP-BOOT-003D FIX-04：**`init_in_progress` 不是初始化失败**。
      //
      // 子进程在装配进行中收到重发 init 会回 `init_in_progress`；旧实现只对「已 ready 的
      // already_initialized」降级，于是 forking 阶段收到它就被当成启动失败并立刻发起停机，
      // 把「装配比 2.5 秒慢」变成随机启动失败。现在两种回执都在**同一轮握手**内降级，
      // 判定条件收紧为：本轮确实重发过 init（attempts > 1）、未退出、且回执带本次 coreStartId。
      const duplicateCode = message.payload.code;
      const isDuplicateInit = duplicateCode === 'already_initialized' || duplicateCode === 'init_in_progress';
      const echoId = message.payload.coreStartId;
      const identityMatches = echoId === undefined || this.coreStartIdValue === null || echoId === this.coreStartIdValue;
      const sameRoundDuplicate =
        isDuplicateInit
        && identityMatches
        && this.initAttempts > 1
        && this.exitedAttempt === null
        && (this.runnerState === 'forking' || (this.runnerState === 'ready' && this.readyInfo !== null));
      if (sameRoundDuplicate) {
        this.logger(
          'info',
          `Core 回报 ${duplicateCode}（同一轮握手第 ${this.initAttempts} 次 init 的重复回执，state=${this.runnerState}，忽略）`,
        );
        return;
      }
      this.logger('error', `Core 回报错误 code=${message.payload.code}：${message.payload.message}`);
      if (this.runnerState === 'forking') {
        this.runnerState = 'crashed';
        // 生命周期：starting → error（子进程自报启动失败；消息脱敏由 markError 负责）。
        this.markLifecycleError('core_ready_rejected', `Core 启动阶段报错：${message.payload.code}`);
        this.readyDeferred.reject(
          new CoreRunnerError(
            'core_ready_rejected',
            `Core 启动阶段报错：${message.payload.code} ${message.payload.message}`,
          ),
        );
        return;
      }
      // 非 forking 阶段的真实错误：如实落到生命周期 error（不静默、不伪装 ready）。
      this.markLifecycleError('core_reported_error', `Core 回报错误：${message.payload.code}`);
      return;
    }
    // DESKTOP-BOOT-003C FIX-C03：记录子进程自报的停机回执（`dbClose` / `walCheckpoint`）。
    // 纪律：回执只作如实记录，**不是**退出证据；进程 `exit` 事件仍然是唯一可信证据。
    const receiptPayload = message.payload;
    const closeState = (value: unknown): CoreCloseState => {
      const allowed: readonly CoreCloseState[] = ['ok', 'failed', 'skipped', 'not-initialized'];
      return typeof value === 'string' && (allowed as readonly string[]).includes(value)
        ? (value as CoreCloseState)
        : 'unknown';
    };
    const receiptStartId = typeof receiptPayload?.coreStartId === 'string' ? receiptPayload.coreStartId : null;
    // FIX-04：回执必须属于本次 fork（coreStartId 一致或缺省），否则丢弃。
    if (receiptStartId !== null && this.coreStartIdValue !== null && receiptStartId !== this.coreStartIdValue) {
      this.logger('warn', '忽略不属于本次 fork 的停机回执（coreStartId 不匹配）');
      return;
    }
    const nextReceipt: CoreCloseReceipt = {
      graceful: receiptPayload?.graceful === true,
      dbClose: closeState(receiptPayload?.dbClose),
      walCheckpoint: closeState(receiptPayload?.walCheckpoint),
      coreStartId: receiptStartId,
    };
    // FIX-04：**真实关闭结论不得被后续「空实例」回执覆盖**。
    // 子进程可能先回真实关闭结果（dbClose=ok/failed），随后在停机收尾时再回一份
    // dbClose=not-initialized；这里保留信息量更高的那一份，并把冲突如实记录。
    const chosen = chooseReceipt(this.receipt, nextReceipt);
    if (chosen.ignored) {
      this.logger(
        'warn',
        '停机回执冲突：后续空实例回执被忽略，保留先前的真实关闭结论（dbClose='
          + `${chosen.receipt?.dbClose ?? 'unknown'}，walCheckpoint=${chosen.receipt?.walCheckpoint ?? 'unknown'}）`,
      );
      return;
    }
    const kept = chosen.receipt;
    this.receipt = kept as CoreCloseReceipt | null;
    this.logger(
      'info',
      `Core 回报已停止（graceful=${String(kept?.graceful)}，dbClose=${kept?.dbClose ?? 'unknown'}，`
        + `walCheckpoint=${kept?.walCheckpoint ?? 'unknown'}；回执不等于进程已退出）`,
    );
  }

  private onExit(code: number, origin: { source: UtilityProcess; attempt: number }): void {
    // 迟到 exit 防线（T05）：旧实例的 exit **不得**清空新句柄、**不得**resolve 新的 exitSignal。
    if (!this.isCurrentAttempt(origin.source, origin.attempt)) {
      this.logger(
        'warn',
        `忽略过期 Core 退出事件（origin attempt=${origin.attempt}，当前 attempt=${this.attempt}）`,
      );
      return;
    }
    this.clearInitTimer();
    this.proc = null;
    this.lastExitCode = typeof code === 'number' ? code : null;
    this.exitedAttempt = origin.attempt;
    this.exitSignal?.resolve(this.lastExitCode);

    const previous = this.runnerState;
    if (previous === 'stopping') {
      this.runnerState = 'stopped';
      this.logger('info', `Core 子进程已退出（code=${String(this.lastExitCode)}），停机流程继续`);
      return;
    }

    this.logger('warn', `Core 子进程意外退出（code=${String(this.lastExitCode)}，state=${previous}）`);

    // DESKTOP-BOOT-003C FIX-C03：**关闭自动重启**。
    //
    // 旧实现在 ready 之后异常退出会自动重启一次，并复用同一 instanceId ——
    // 这等于在「没有旧 Core 完整停机证据」的情况下再拉起一个写入者，
    // 审计（REAUDIT-BOOT-003B §5）判定为不可证明安全。
    // 现在的口径：异常退出 → 生命周期 error → 由用户在满足安全条件（确认无残留进程、
    // 工作空间锁状态明确）后**显式**重新启动；这里不提供任何自动恢复倒计时。
    this.runnerState = 'crashed';
    if (previous === 'forking') {
      this.markLifecycleError('core_exited_before_ready', `Core 在 ready 之前退出（exitCode=${String(this.lastExitCode)}）。`);
      this.readyDeferred.reject(
        new CoreRunnerError(
          'core_exited_before_ready',
          `Core 在 ready 之前退出（code=${String(this.lastExitCode)}）`,
        ),
      );
      return;
    }
    // ready / idle / stopped 等异常退出：一律落到 error，不自动回退、不自动重启。
    this.markLifecycleError(
      'core_exited_unexpectedly',
      `Core 子进程意外退出（exitCode=${String(this.lastExitCode)}，state=${previous}）；`
        + '本版本不自动重启，请确认无残留进程后再重新打开工作空间。',
    );
  }

  async waitForReady(): Promise<CoreReady> {
    const outcome = await Promise.race([
      this.readyDeferred.promise.then((value) => ({ kind: 'ready' as const, value })),
      delay(this.readyTimeoutMs).then(() => ({ kind: 'timeout' as const })),
    ]);
    if (outcome.kind === 'timeout') {
      throw new CoreRunnerError(
        'core_ready_timeout',
        `Core 未在 ${this.readyTimeoutMs}ms 内回报 ready（state=${this.runnerState}）`,
      );
    }
    return outcome.value;
  }

  /**
   * 等待「**指定 attempt** 的可信 exit 事件」（BOOT-003B FIX-03）。
   *
   * 与旧 `waitExit()` 的差别：不再只看共享的 `exitSignal` 是否 resolve，
   * 而是要求 `exitedAttempt === attempt` —— 旧实例的迟到 exit 不会让新的停机流程误判为已退出。
   */
  private async waitExitFor(attempt: number, timeoutMs: number): Promise<boolean> {
    if (this.exitedAttempt === attempt) return true;
    const signal = this.exitSignal;
    if (signal === null) return this.exitedAttempt === attempt;
    const outcome = await Promise.race([
      signal.promise.then(() => 'exited' as const),
      delay(Math.max(0, timeoutMs)).then(() => 'timeout' as const),
    ]);
    return outcome === 'exited' && this.exitedAttempt === attempt;
  }

  /**
   * 三层停机（BOOT-003B FIX-03 重写）。
   *
   * **纪律**：`kill()` 返回成功不等于进程已退出；只有收到**本次 attempt** 的 `exit` 事件
   * 才算「可信退出证据 C」。没有 C 就返回 `confirmed:false` + `evidence:'unconfirmed'`，
   * 由 SHELL 决定保留锁并进入阻断态。
   *
   * 另外修掉一处**假确认旁路**：旧实现在 `runnerState ∈ {idle, crashed}` 时无条件返回
   * `confirmed:true`。zombie 之后正是 `crashed` 且子进程句柄仍在，于是第二次 `stop()`
   * 会报「已确认退出」——SHELL 据此释放锁并放行新写入者。现在这类情形必须走完整三层停机。
   *
   * 幂等/单飞：并发或重复调用共享同一个 Promise（T06）。
   */
  async stop(reason: string): Promise<CoreStopResult> {
    if (this.stopPromise !== null) return this.stopPromise;
    this.stopPromise = this.performStop(reason).finally(() => {
      this.stopPromise = null;
    });
    return this.stopPromise;
  }

  private async performStop(reason: string): Promise<CoreStopResult> {
    const startedAt = Date.now();
    this.stoppedDuringStartup = false;
    const attempt = this.attempt;
    const instanceId = this.readyInfo?.instanceId ?? null;

    const finish = (
      fields: Omit<CoreStopResult, 'elapsedMs' | 'instanceId' | 'attempt' | 'coreStartId' | 'receipt' | 'cleanShutdown'>,
    ): CoreStopResult => {
      const cleanShutdown = computeCleanShutdown({
        confirmed: fields.confirmed,
        trustedEvidence: isTrustedStopEvidence(fields.evidence),
        receipt: this.receipt,
      });
      const result: CoreStopResult = {
        ...fields,
        elapsedMs: Date.now() - startedAt,
        instanceId,
        attempt,
        cleanShutdown,
        // FIX-C03：启动身份与数据库停机回执按「本次 fork」如实带出，便于 SHELL/UI 分别记录
        // 「进程退出」「退出码」「数据库关闭」「WAL checkpoint」「锁释放」五项结论。
        coreStartId: this.coreStartIdValue,
        receipt: this.receipt,
      };
      this.reflectStopOutcome(result);
      return result;
    };

    const proc = this.proc;
    // 没有子进程句柄：本 runner 不持有写入者（从未 fork，或已由**可信 exit** 清空）。
    if (proc === null) {
      const alreadyStopped = this.runnerState === 'stopped';
      this.runnerState = 'stopped';
      this.zeroMasterKey();
      return finish({
        confirmed: true,
        layer: 'graceful',
        exitCode: this.lastExitCode,
        evidence: alreadyStopped ? 'already-stopped' : 'no-child-handle',
      });
    }

    this.runnerState = 'stopping';
    this.clearInitTimer();
    // 生命周期：ready → stopping；starting → stopping（契约 R1）也走正常停机，
    // 不产生「启动中 → 报错 → 空闲」的伪故障序列（见 enterLifecycleStopping 注释）。
    this.enterLifecycleStopping();

    // 第一层：优雅停机请求。
    try {
      const shutdown: CoreShutdownMessage = { type: 'shinian:core:shutdown', reason };
      proc.postMessage(shutdown);
      this.logger('info', `第 1 层停机：已下发 shutdown（reason=${reason}，attempt=${attempt}）`);
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger('warn', `第 1 层停机：shutdown 消息下发失败（${detail}），直接进入第 2 层`);
    }
    if (await this.waitExitFor(attempt, GRACEFUL_WAIT_MS)) {
      this.runnerState = 'stopped';
      this.zeroMasterKey();
      return finish({ confirmed: true, layer: 'graceful', exitCode: this.lastExitCode, evidence: 'exit-event' });
    }

    // 第二层：kill()。**kill 成功 ≠ 已退出**，必须等 exit 事件。
    this.logger('warn', `第 2 层停机：${GRACEFUL_WAIT_MS}ms 内未退出，调用 kill()`);
    try {
      proc.kill();
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger('warn', `第 2 层停机：kill() 抛出（${detail}）`);
    }
    if (await this.waitExitFor(attempt, TERMINATE_WAIT_MS)) {
      this.runnerState = 'stopped';
      this.zeroMasterKey();
      return finish({ confirmed: true, layer: 'terminate', exitCode: this.lastExitCode, evidence: 'exit-event' });
    }

    // 第三层：5 秒兜底窗口。
    const remaining = Math.max(0, SHUTDOWN_DEADLINE_MS - (Date.now() - startedAt));
    this.logger('warn', `第 3 层停机：等待剩余 ${remaining}ms 兜底回收`);
    if (await this.waitExitFor(attempt, remaining)) {
      this.runnerState = 'stopped';
      this.zeroMasterKey();
      return finish({ confirmed: true, layer: 'forced', exitCode: this.lastExitCode, evidence: 'exit-event' });
    }

    this.logger(
      'error',
      `第 3 层停机失败：Core 子进程未在 ${SHUTDOWN_DEADLINE_MS}ms 内退出（zombie，attempt=${attempt}）：`
        + '未确认退出，禁止启动新的 Vault 写入者，且不得释放 Vault 锁。',
    );
    this.runnerState = 'crashed';
    this.zeroMasterKey();
    // 未确认退出 → 生命周期 error，canStartWriter 恒 false（契约 §4.3-3）。
    return finish({ confirmed: false, layer: 'zombie', exitCode: null, evidence: 'unconfirmed' });
  }

  /**
   * 主密钥只在本进程内存中存活到停机；停机/崩溃后立即清零。
   *
   * DESKTOP-BOOT-003D FIX-02：只清零**Runner 自己的副本**（`ownMasterKey`），
   * 绝不清零调用方 Buffer —— 旧实现直接 `options.masterKey.fill(0)`，而 Main 传入的是
   * Vault 会话自己的 Buffer，于是「停旧 Core」会把仍然有效的会话密钥清成 32 个 0 字节，
   * 后续 init 从清零 Buffer 导出 base64，却仍附带原 Vault 指纹。
   */
  private zeroMasterKey(): void {
    try {
      this.ownMasterKey.fill(0);
    } catch {
      // 已冻结（如只读 Buffer 视图）时忽略：不是敏感值泄漏，只是无法原地清零。
    }
  }
}

/**
 * 拉起并托管 Core 子进程。
 *
 * @param options 见 `ForkCoreOptions`；`coreEntryPath` 必填且为绝对路径。
 * @returns 句柄：`waitForReady()` 等到 `ready{port,instanceId}`，`stop()` 走三层停机。
 * @remarks 谁在用：`desktop/main.ts` 的启动装配与 `switchVault` 换 Vault 重启路径。
 * @remarks **UNVERIFIED**：本轮无 electron 运行时，未实测 fork / 消息握手 / 三层停机。
 */
export function forkCore(options: ForkCoreOptions): CoreHandle {
  const runner = new CoreRunner(options);
  runner.start();
  return runner;
}
