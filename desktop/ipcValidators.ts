/**
 * desktop/ipcValidators.ts —— `ipcMain.handle` 统一守卫包装器 + 桌面侧公共 IPC 类型
 *
 * 契约（本次唯一权威：`docs/DESKTOP-001BC-CONTRACT.md`）：
 *  §3.2 —— **11 个 invoke 通道**（001A 既有的 7 个 + 001BC 新增 4 个），通道字面量逐字冻结；
 *  §3.3 —— **1 个推事件通道** `shinian:vault:changed`（main → renderer，不在 invoke 集合内）；
 *  §3.5 —— `WorkspaceInitState` / `DesktopErrorState` / `DesktopState` / `WorkspaceChangedEvent`
 *          （SHELL-IPC 负责提供的编排状态类型，定义在本文件）；
 *  §3.6 —— 错误码**只增**：新增 `ipc_path_not_granted` / `ipc_generation_stale` /
 *          `ipc_vault_busy` / `ipc_unsupported_in_state`，既有 6 个一字不改；
 *  §3.7 —— 每次调用必须按固定顺序全过 7 道校验：
 *          ① `senderFrame` 主框架 → ② `senderFrame.url` 精确 origin 白名单 →
 *          ③ `webContentsId` 可信窗口白名单 → ④ Zod（strict，多余字段拒绝）→
 *          ⑤ 活跃 Vault 满足通道要求 → ⑥ **Vault 生命周期代次**一致 →
 *          ⑦ 授权范围（路径授予表 / 外链协议白名单；路径授予表本体在 `main.ts`，因为它是运行期内存态）。
 *
 * `IpcResult` 信封（SHELL 内部约定，`preload` 负责解包）：
 *  - 成功 `{ ok: true, value }`
 *  - 失败 `{ ok: false, error: { code, message, channel, detailCode? } }`
 * 其中 `detailCode` 是**加法可选字段**：把 Vault/Core 层的精确错误码（例如
 * `vault_locked` / `vault_format_unsupported` / `core_ready_timeout`）如实带给渲染进程，
 * 同时 `code` 仍严格保持契约 §3.6 的 IPC 错误码集合（不扩张、不改名）。
 * 这样主进程侧永远不会因入参/授权失败而抛未捕获 rejection，渲染进程也能拿到可判定的错误码。
 *
 * 安全纪律：拒绝日志只记录 `channel` 与 `code`，**绝不记录入参内容**（可能含用户路径）。
 *
 * 状态：**UNVERIFIED — 本轮仅源码与静态检查**（本机不得安装 electron，IPC 未实测）。
 */

import { ipcMain } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import type { CoreLifecycleState } from './coreLifecycle.js';
import type { RecentVaultEntry, VaultInfo } from './vaultTypes.js';

/* ==========================================================================
 * 通道（契约 §3.2：11 个 invoke；§3.3：1 个推事件）
 * ========================================================================== */

/**
 * 契约 §3.2 冻结的 **11 个 invoke 通道名**（唯一真值来源，`preload` 与 `main` 都从这里取）。
 * 前 7 个来自 DESKTOP-001A，**一字不得改**；后 4 个为 DESKTOP-001BC 新增。
 */
export const IPC_CHANNELS = {
  // —— 001A 既有 7 个（通道名与返回形状一字不得改）——
  vaultSelectDir: 'shinian:vault:select-dir',
  vaultSwitch: 'shinian:vault:switch',
  vaultInfo: 'shinian:vault:info',
  filePickPdf: 'shinian:file:pick-pdf',
  backupRunOffline: 'shinian:backup:run-offline',
  shellOpenExternal: 'shinian:shell:open-external',
  appMeta: 'shinian:app:meta',
  // —— 001BC 新增 4 个（契约 §3.2 #8..#11）——
  vaultCreate: 'shinian:vault:create',
  vaultOpen: 'shinian:vault:open',
  vaultRecent: 'shinian:vault:recent',
  desktopState: 'shinian:desktop:state',
  // —— 阶段三新增 4 个（打包态内置停机恢复与恢复密钥导出/导入）——
  backupList: 'shinian:backup:list',
  backupRestore: 'shinian:backup:restore',
  recoveryExport: 'shinian:recovery:export',
  recoveryImport: 'shinian:recovery:import',
} as const;

export type IpcChannel = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

/**
 * ARCH-001C：协议版本判定已抽到零依赖的 `desktop/ipc/protocolVersion.ts`，
 * 这里只做**再导出**，保持既有 import 路径可用。
 */
export {
  IPC_PROTOCOL_VERSION,
  IPC_PROTOCOL_MIN_ACCEPTED,
  checkIpcProtocolVersion,
} from './ipc/protocolVersion.js';
export type { IpcProtocolCheck, IpcProtocolCheckCode } from './ipc/protocolVersion.js';

/**
 * 契约 §3.3 推事件通道（main → renderer）。**不是** invoke 通道：
 * 不进 `ALL_IPC_CHANNELS`，也不允许被 `preload` 用于 `invoke`。
 */
export const IPC_EVENT_CHANNELS = {
  workspaceChanged: 'shinian:vault:changed',
} as const;

export type IpcEventChannel = (typeof IPC_EVENT_CHANNELS)[keyof typeof IPC_EVENT_CHANNELS];

/** 全部 invoke 通道名的只读清单（供注册/注销与静态自检使用）。 */
export const ALL_IPC_CHANNELS: readonly IpcChannel[] = [
  IPC_CHANNELS.vaultSelectDir,
  IPC_CHANNELS.vaultSwitch,
  IPC_CHANNELS.vaultInfo,
  IPC_CHANNELS.filePickPdf,
  IPC_CHANNELS.backupRunOffline,
  IPC_CHANNELS.shellOpenExternal,
  IPC_CHANNELS.appMeta,
  IPC_CHANNELS.vaultCreate,
  IPC_CHANNELS.vaultOpen,
  IPC_CHANNELS.vaultRecent,
  IPC_CHANNELS.desktopState,
  IPC_CHANNELS.backupList,
  IPC_CHANNELS.backupRestore,
  IPC_CHANNELS.recoveryExport,
  IPC_CHANNELS.recoveryImport,
];

/* ==========================================================================
 * 错误码与信封（契约 §3.6）
 * ========================================================================== */

export type IpcErrorCode =
  // —— 001A 既有 6 个 ——
  | 'ipc_untrusted_sender'
  | 'ipc_frame_origin_rejected'
  | 'ipc_invalid_input'
  | 'ipc_vault_not_open'
  | 'ipc_vault_mismatch'
  | 'ipc_handler_failed'
  // —— 001BC 新增 4 个（契约 §3.6，只增不改）——
  | 'ipc_path_not_granted'
  | 'ipc_generation_stale'
  | 'ipc_vault_busy'
  /** DESKTOP-BOOT-003D FIX-01：V0.1 取消运行中 Vault 切换，必须重启应用。 */
  | 'vault_switch_requires_restart'
  | 'ipc_unsupported_in_state';

export interface IpcErrorBody {
  readonly code: IpcErrorCode;
  readonly message: string;
  readonly channel: string;
  /** 加法可选字段：底层（Vault/Core）精确错误码，例如 `vault_locked`。不含任何密钥/令牌。 */
  readonly detailCode?: string;
}

export type IpcResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: IpcErrorBody };

/** 结构化拒绝：不携带任何密钥/令牌/正文，只带错误码与可读说明。 */
export class IpcRejection extends Error {
  readonly code: IpcErrorCode;

  constructor(code: IpcErrorCode, message: string) {
    super(message);
    this.name = 'IpcRejection';
    this.code = code;
  }
}

/* ==========================================================================
 * 入参 Schema（契约 §3.2 / §3.7-4：strict，多余字段一律拒绝）
 * ========================================================================== */

/** uuid v4 形状（不依赖 zod 版本差异的正则式写法）。 */
const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** 目录路径入参上限（契约 §3.2：`1..4096`）。 */
const DIR_PATH_MAX = 4096;
/** Vault 显示名上限（契约 §3.2：`1..120`）。 */
const VAULT_LABEL_MAX = 120;

/**
 * 各通道入参 schema。无入参通道用 `z.undefined()`：`preload` 不带参数调用 `invoke(channel)`，
 * 于是 `args[0] === undefined`，校验必然通过；任何多余入参都会被判为非法（fail closed）。
 *
 * 说明：001A 的`vaultSwitch` / `shellOpenExternal` 由宽松 `z.object` 收紧为 `z.strictObject`
 * —— 这是**收紧**（多余字段从"被静默剥离"改为"直接拒绝"），符合 §3.7-4，不放松任何门禁。
 * 其余通道名、入参字段与返回形状一字未改。
 */
export const IPC_INPUT_SCHEMAS = {
  // —— 001A 既有 7 个 ——
  vaultSelectDir: z.undefined(),
  vaultSwitch: z.strictObject({ vaultId: z.string().regex(UUID_V4_PATTERN) }),
  vaultInfo: z.undefined(),
  filePickPdf: z.undefined(),
  backupRunOffline: z.undefined(),
  shellOpenExternal: z.strictObject({ url: z.string().min(1).max(2048) }),
  appMeta: z.undefined(),
  // —— 001BC 新增 4 个（契约 §3.2 #8..#11）——
  vaultCreate: z.strictObject({
    dirPath: z.string().min(1).max(DIR_PATH_MAX),
    label: z.string().min(1).max(VAULT_LABEL_MAX).optional(),
  }),
  vaultOpen: z.strictObject({
    dirPath: z.string().min(1).max(DIR_PATH_MAX),
  }),
  vaultRecent: z.undefined(),
  desktopState: z.undefined(),
  // —— 阶段三新增 4 个（停机恢复与恢复密钥导出/导入，strict 拒绝多余字段）——
  backupList: z.undefined(),
  backupRestore: z.strictObject({
    bundlePath: z.string().min(1).max(DIR_PATH_MAX),
    expectedManifestSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  }),
  recoveryExport: z.strictObject({
    passphrase: z.string().min(10).max(256),
  }),
  recoveryImport: z.strictObject({
    passphrase: z.string().min(1).max(256),
    allowOtherVault: z.boolean().optional(),
  }),
} as const;

export type IpcInputMap = {
  readonly [K in keyof typeof IPC_INPUT_SCHEMAS]: z.infer<(typeof IPC_INPUT_SCHEMAS)[K]>;
};

/* ==========================================================================
 * 守卫接口
 * ========================================================================== */

export interface IpcGuardOptions {
  /**
   * 允许发起调用的 Origin 白名单（精确 origin，含端口，例如 `http://127.0.0.1:51234`）。
   * 不允许通配、不允许 `*`。
   */
  readonly allowedOrigins: readonly string[];
  /**
   * 可选的动态 Origin 白名单读取器：切换工作空间导致 Core 动态端口变化时，
   * 每次 IPC 校验实时读取最新端口的 Origin，无需重建 IPC handler。
   */
  getAllowedOrigins?(): readonly string[];
  /** 主窗口 `webContentsId` 白名单；只有被显式登记的窗口才能调用 IPC。 */
  isTrustedWebContents(webContentsId: number): boolean;
  /** 当前活跃 Vault id；`null` = 尚未打开任何 Vault。 */
  getActiveVaultId(): string | null;
  /**
   * 当前 Vault 生命周期代次（契约 §3.7-6）。每次切换/重开 Vault 由 `main.ts` 递增。
   * 不提供时跳过代次校验（仅供 001A 兼容的最小用法）；`main.ts` 必须提供。
   */
  getVaultGeneration?(): number;
  /**
   * Vault 是否正在切换/重开（契约 §3.6 `ipc_vault_busy`）。
   * 为 true 时，未声明 `allowedWhileBusy: true` 的通道一律拒绝。
   */
  isVaultBusy?(): boolean;
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

export interface GuardedContext {
  readonly channel: IpcChannel;
  readonly senderWebContentsId: number;
  readonly senderOrigin: string;
  /** 调用时刻的活跃 Vault id（`null` = 未打开）。 */
  readonly activeVaultId: string | null;
  /** 调用时刻的 Vault 生命周期代次快照（契约 §3.7-6）。 */
  readonly generation: number;
  /**
   * 校验传入 `vaultId` 与当前活跃 Vault 一致；不一致抛
   * `ipc_vault_mismatch`（不同 Vault）/ `ipc_vault_not_open`（尚未打开）。
   */
  assertActiveVault(vaultId: string): void;
  /**
   * 校验「调用时快照的代次」仍等于当前代次；期间发生过切换/重开 → `ipc_generation_stale`。
   * 长耗时 handler 在产生副作用前必须再调一次（避免把旧代次的结果写进新会话）。
   */
  assertGenerationCurrent(): void;
  /** 校验当前不处于 Vault 切换中；切换中 → `ipc_vault_busy`。 */
  assertNotBusy(): void;
}

export interface IpcHandlerDefinition<TSchema extends z.ZodType> {
  readonly channel: IpcChannel;
  readonly input: TSchema;
  /** true = 该通道要求“已有活跃 Vault”，否则直接拒绝（`ipc_vault_not_open`）。 */
  readonly requiresActiveVault?: boolean;
  /**
   * true = Vault 切换/重开进行中也允许执行（只读类通道：`desktopState` / `vaultRecent` 等）。
   * 默认 false：切换期间的旧请求一律 `ipc_vault_busy`（契约 §3.6 / 任务要求）。
   */
  readonly allowedWhileBusy?: boolean;
}

export type IpcHandler<TSchema extends z.ZodType, TResult> = (
  input: z.infer<TSchema>,
  ctx: GuardedContext,
) => Promise<TResult> | TResult;

export interface IpcGuard {
  register<TSchema extends z.ZodType, TResult>(
    definition: IpcHandlerDefinition<TSchema>,
    handler: IpcHandler<TSchema, TResult>,
  ): void;
  /** 注销本守卫登记的通道（停机/换 Vault 重启前调用，幂等）。 */
  dispose(): void;
  /** 已登记的通道名快照（只读）。 */
  registeredChannels(): readonly IpcChannel[];
}

/* ==========================================================================
 * 内部工具
 * ========================================================================== */

function safeHttpOrigin(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  // 带 userinfo 的 URL 一律拒绝（避免 http://127.0.0.1:X@evil 之类的伪装）。
  if (parsed.username !== '' || parsed.password !== '') return null;
  return parsed.origin;
}

function formatIssues(error: z.ZodError): string {
  return error.issues
    .slice(0, 5)
    .map((issue) => `${issue.path.map((segment) => String(segment)).join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
}

/** 从底层错误里取精确错误码（`VaultError.code` / `CoreRunnerError.code`），供 `detailCode` 使用。 */
function detailCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const code = (error as { readonly code?: unknown }).code;
  if (typeof code !== 'string') return undefined;
  if (code.length === 0 || code.length > 80) return undefined;
  // 只允许「字母数字下划线连字符」形状，避免把任意字符串（可能含路径）透给渲染进程。
  return /^[A-Za-z0-9_-]+$/.test(code) ? code : undefined;
}

function toErrorBody(error: unknown, channel: IpcChannel): IpcErrorBody {
  if (error instanceof IpcRejection) {
    return { code: error.code, message: error.message, channel };
  }
  if (error instanceof Error) {
    // 第三方错误（如 VaultError）只暴露 message + 精确错误码，不透传堆栈/内部字段。
    const detailCode = detailCodeOf(error);
    return {
      code: 'ipc_handler_failed',
      message: error.message,
      channel,
      ...(detailCode === undefined ? {} : { detailCode }),
    };
  }
  return { code: 'ipc_handler_failed', message: '未知错误', channel };
}

/* ==========================================================================
 * 守卫实现（契约 §3.7：固定顺序 7 道校验）
 * ========================================================================== */

/**
 * 创建 IPC 守卫。
 *
 * @param options 白名单、活跃 Vault、代次与忙碌状态的取值器（由 `main.ts` 注入，随运行期状态变化）。
 * @remarks 谁在用：`desktop/main.ts` 注册 11 个通道；`desktop/preload.cts` 只消费通道名与 `IpcResult` 类型。
 * @remarks **UNVERIFIED**：`event.senderFrame` 的 `parent === null` 语义、`webContentsId` 是否稳定，
 *          均需在真实 Electron 下实测（本轮未验证）。
 */
export function createIpcGuard(options: IpcGuardOptions): IpcGuard {
  const registered = new Set<IpcChannel>();
  const log = options.log ?? (() => {});

  function generationNow(): number {
    return options.getVaultGeneration?.() ?? 0;
  }

  function busyNow(): boolean {
    return options.isVaultBusy?.() ?? false;
  }

  function assertSender(event: IpcMainInvokeEvent, channel: IpcChannel): GuardedContext {
    // ① 主框架（非子框架、非 iframe）。
    const frame = event.senderFrame;
    if (frame === null) {
      throw new IpcRejection('ipc_untrusted_sender', 'senderFrame 不可用（框架已销毁或跨进程分离），拒绝执行。');
    }
    if (frame.parent !== null) {
      throw new IpcRejection('ipc_untrusted_sender', '仅接受主框架调用（子框架 parent !== null），拒绝执行。');
    }

    // ② senderFrame.url 的精确 origin 命中白名单。
    const origin = safeHttpOrigin(frame.url);
    if (origin === null) {
      throw new IpcRejection('ipc_frame_origin_rejected', `senderFrame.url 非 http(s) 或不可解析：${frame.url}`);
    }
    const allowedOrigins = options.getAllowedOrigins ? options.getAllowedOrigins() : options.allowedOrigins;
    if (!allowedOrigins.includes(origin)) {
      throw new IpcRejection('ipc_frame_origin_rejected', `Origin ${origin} 不在白名单内，拒绝执行。`);
    }

    // ③ webContentsId 在可信窗口白名单内。
    const webContentsId = event.sender.id;
    if (!options.isTrustedWebContents(webContentsId)) {
      throw new IpcRejection('ipc_untrusted_sender', `未登记的 webContentsId (${webContentsId})，拒绝执行。`);
    }

    const generation = generationNow();

    return {
      channel,
      senderWebContentsId: webContentsId,
      senderOrigin: origin,
      activeVaultId: options.getActiveVaultId(),
      generation,
      assertActiveVault(vaultId: string): void {
        const active = options.getActiveVaultId();
        if (active === null) {
          throw new IpcRejection('ipc_vault_not_open', '当前没有已打开的工作空间，拒绝执行。');
        }
        if (active !== vaultId) {
          throw new IpcRejection('ipc_vault_mismatch', '请求的 vaultId 与当前活跃工作空间不一致，拒绝执行。');
        }
      },
      assertGenerationCurrent(): void {
        if (generationNow() !== generation) {
          throw new IpcRejection(
            'ipc_generation_stale',
            '该请求属于已过期的 Vault 生命周期代次（期间发生过切换/重开），拒绝执行。',
          );
        }
      },
      assertNotBusy(): void {
        if (busyNow()) {
          throw new IpcRejection('ipc_vault_busy', '工作空间正在切换/重开，请稍后重试。');
        }
      },
    };
  }

  function register<TSchema extends z.ZodType, TResult>(
    definition: IpcHandlerDefinition<TSchema>,
    handler: IpcHandler<TSchema, TResult>,
  ): void {
    const channel = definition.channel;
    if (registered.has(channel)) {
      // 编程错误：重复注册会静默覆盖前一个 handler，必须立刻暴露。
      throw new Error(`[ipc-validators] 通道重复注册：${channel}`);
    }
    registered.add(channel);

    ipcMain.handle(channel, async (event: IpcMainInvokeEvent, ...args: unknown[]): Promise<IpcResult<TResult>> => {
      try {
        // ①②③
        const ctx = assertSender(event, channel);

        // ④ 入参 Zod（strict）
        const parsed = definition.input.safeParse(args.length > 0 ? args[0] : undefined);
        if (!parsed.success) {
          throw new IpcRejection('ipc_invalid_input', `入参校验失败：${formatIssues(parsed.error)}`);
        }

        // ⑤ 当前活跃 Vault 满足通道要求
        if (definition.requiresActiveVault === true && ctx.activeVaultId === null) {
          throw new IpcRejection('ipc_vault_not_open', '该操作要求已打开的工作空间，拒绝执行。');
        }

        // ⑥ Vault 生命周期代次（旧代次一律拒绝）
        ctx.assertGenerationCurrent();

        // ⑥b 切换期间拒绝（除非通道显式声明可读）
        if (definition.allowedWhileBusy !== true) {
          ctx.assertNotBusy();
        }

        // ⑦ 授权范围（路径授予表 / 外链协议白名单）由 handler 在副作用前自证；
        //    handler 内可再调 ctx.assertGenerationCurrent() / ctx.assertNotBusy() 做二次确认。
        const value = await handler(parsed.data as z.infer<TSchema>, ctx);
        return { ok: true, value };
      } catch (error: unknown) {
        const body = toErrorBody(error, channel);
        // 只记录错误码与通道名：不落入参内容（可能含用户路径）。
        log('warn', `IPC 拒绝/失败 channel=${channel} code=${body.code}`);
        return { ok: false, error: body };
      }
    });
  }

  return {
    register,
    dispose(): void {
      for (const channel of ALL_IPC_CHANNELS) {
        if (registered.has(channel)) {
          ipcMain.removeHandler(channel);
          registered.delete(channel);
        }
      }
    },
    registeredChannels(): readonly IpcChannel[] {
      return [...registered];
    },
  };
}

/* ==========================================================================
 * 桌面编排状态类型（契约 §3.5，SHELL-IPC 提供，前端 `src/client/desktop/types.ts` 逐字对齐）
 * ========================================================================== */

/** 工作空间初始化状态。 */
export type WorkspaceInitState = 'no-vault' | 'opening' | 'ready' | 'error';

/** 可读错误状态：`code` 不含密钥/令牌/凭据，`message` 用户可读。 */
export interface DesktopErrorState {
  readonly code: string;
  readonly message: string;
  readonly recoveryPath: string | null;
  /**
   * 加法可选字段（FIX-C08）：`VaultError.detail` 的**结构化明细行**（只读、已脱敏）。
   *
   * 审计问题：旧投影只取 `message`，把「锁属于哪台机器 / 为什么不能自动回收 / 用户该怎么处理」
   * 这些可操作信息全丢了。这里原样保留，**不允许**在 IPC 投影里被丢弃。
   * 缺省 / 不适用时为 `undefined`（旧 Main）或 `null`（显式声明无明细）。
   */
  readonly detail?: readonly string[] | null;
  /**
   * 加法可选字段（FIX-C08）：`VaultError.causeCode`（底层系统错误码，如 `EACCES` / `EBUSY` / `ENOENT`）。
   * 缺省 / 不适用时为 `undefined` 或 `null`。
   */
  readonly causeCode?: string | null;
}

/* --------------------------------------------------------------------------
 * FIX-C08 「类型与错误契约」新增类型（字段名/取值由 `desktop/main.ts` 逐字产出）
 *
 * 目的：给渲染层（Antigravity）一套**一致的状态接口**，把下列事实分开表达，绝不合并：
 *   - 当前 Core 实例（`instanceId`）与当前生命周期（`core.state`）——既有字段，语义不变；
 *   - 进程侧停机结论（`DesktopCoreExitStatus`）与数据库侧停机结论（`DesktopCoreStopRecord`）；
 *   - 锁所有权视图（`DesktopLockOwnerView`，`known:false` = 旧格式/不可解析/无法确认）；
 *   - 工作空间拒绝原因（`DesktopWorkspaceRejection`，含 `VaultError.detail` 与是否可重试）；
 *   - 是否允许用户在原路径重试（`DesktopState.workspace.canRetry`）。
 * 全部为**加法**：不改任何既有字段名与既有取值语义。
 * -------------------------------------------------------------------------- */

/** 一次 Core 停机的「进程侧」结论（与数据库侧分开记录）。 */
export interface DesktopCoreExitStatus {
  /** 退出码；未退出为 null。 */
  readonly code: number | null;
  /** ISO8601；未发生为 null。 */
  readonly at: string | null;
  /** 是否拿到可信退出证据（`kill()` 返回成功**不算**证据）。 */
  readonly confirmed: boolean;
  /** 证据来源：'exit-event' | 'no-child-handle' | 'already-stopped' | 'unconfirmed'；未知为 null。 */
  readonly evidence: string | null;
  /** 停机层级：'graceful' | 'terminate' | 'forced' | 'zombie'；未知为 null。 */
  readonly layer: string | null;
}

/** 最近一次停机的完整记录：进程退出 / 退出码 / 数据库关闭 / WAL checkpoint / 锁释放 分开写。 */
export interface DesktopCoreStopRecord {
  /** ISO8601；未发生为 null。 */
  readonly at: string | null;
  /** 停机原因（主进程内部标识，如 `app-quit`；不含路径/令牌）；未知为 null。 */
  readonly reason: string | null;
  /** 是否拿到可信的**进程退出**证据。 */
  readonly processExited: boolean;
  readonly exitCode: number | null;
  /** 与 `DesktopCoreExitStatus.evidence` 同源；未知为 null。 */
  readonly evidence: string | null;
  /** 数据库关闭结论：'ok' | 'failed' | 'skipped' | 'not-initialized' | 'unknown' | null。 */
  readonly dbClose: string | null;
  /** WAL checkpoint 结论：同上取值域；未回报为 null。 */
  readonly walCheckpoint: string | null;
  /** 子进程回报的 `graceful` 标记；未拿到回执为 null（**回执不等于进程已退出**）。 */
  readonly receiptGraceful: boolean | null;
  /** 排他锁是否已确认释放。 */
  readonly lockReleased: boolean;
  /** 锁释放的结构化说明（已脱敏，不含密钥/令牌）；未知为 null。 */
  readonly lockReleaseDetail: string | null;
}

/** 当前 Vault 锁的所有权视图（`known:false` = 旧格式/不可解析/无法确认）。 */
export interface DesktopLockOwnerView {
  readonly known: boolean;
  readonly lockOwnerId: string | null;
  readonly mainInstanceId: string | null;
  readonly generation: number | null;
  readonly heartbeatAt: string | null;
}

/** 工作空间拒绝原因（结构化，含 VaultError 明细与是否可重试）。 */
export interface DesktopWorkspaceRejection {
  readonly code: string;
  readonly message: string;
  /** `VaultError.detail` 原样保留，**不得丢弃**（只读、已脱敏；无明细时为 null）。 */
  readonly detail: readonly string[] | null;
  /** `VaultError.causeCode`（如 EACCES / EBUSY）；无则为 null。 */
  readonly causeCode: string | null;
  readonly recoveryPath: string | null;
  /** 是否允许用户在原路径重试（V0.1：锁所有者未知 → false）。 */
  readonly retryable: boolean;
}

/** 一次性拉取的完整桌面状态（契约 §3.5，逐字对齐；含修订 R2 的 `keyProtection`）。 */
export interface DesktopState {
  /** 本次工作空间会话的最近一次备份或恢复回执，端口切换后仍可读取。 */
  readonly lastMaintenance?: import('./recovery/maintenanceNavigation.js').MaintenanceReceipt | null;
  readonly runtimeMode: 'desktop';
  readonly offlineOnly: boolean;
  readonly appVersion: string;
  readonly electronVersion: string;
  readonly platform: string;
  /**
   * 修订 R2：密钥保护强度的**如实披露**（真源 `keyStore.getKeyProtectionStatus()`）。
   * 并入本状态是为了**不扩 IPC 面**（不新增通道、不改 `getAppMeta()`）；
   * `degraded === true` 时 UI 必须明确告知用户保护强度降低，不得弱化。
   */
  readonly keyProtection: {
    readonly backend: 'safeStorage' | 'passphrase' | 'none';
    readonly osSecureAvailable: boolean;
    readonly degraded: boolean;
    readonly reason: string;
  };
  readonly workspace: {
    readonly initState: WorkspaceInitState;
    readonly vault: VaultInfo | null;
    readonly recent: readonly RecentVaultEntry[];
    readonly error: DesktopErrorState | null;
    /**
     * FIX-C08（加法，必填字段）：**上一次工作空间拒绝的结构化原因**；无拒绝为 `null`。
     *
     * 与 `error` 的分工：`error` 是给 UI 直接展示的脱敏快照；本字段额外携带
     * `VaultError.detail[]` / `causeCode` / `retryable`，供 UI 判断「能不能重试、怎么处理」。
     */
    readonly rejection: DesktopWorkspaceRejection | null;
    /** FIX-C08（加法，必填字段）：是否允许用户**在原路径**重新尝试（V0.1：锁所有者未知 → false）。 */
    readonly canRetry: boolean;
  };
  readonly core: {
    readonly state: CoreLifecycleState;
    readonly readyAt: string | null;
    /**
     * DESKTOP-BOOT-004（关闭 REAUDIT-BOOT-003 的 D1）：**该字段必须永远存在**。
     * 渲染层 `workspace.ts:342` 直接读 `desktopState.core.lastError` 并判 `!== null`；
     * 主进程此前不返回该字段 → `undefined !== null` 恒真 → 顶栏/Rail 永久显示「本地核心异常」。
     * 语义：当前 Core 处于错误态时给出脱敏快照，其余时刻一律 `null`。
     */
    readonly lastError: DesktopErrorState | null;
    /**
     * DESKTOP-BOOT-003B FIX-05：**已恢复的历史故障**（可为 `null`，但字段必须存在）。
     *
     * 与 `lastError` 严格分工：`lastError` 只表示"此刻真的有问题"，本字段只用于诊断展示
     * （"上一次失败是什么"）。任何一次成功 ready 后，当前故障降级到本字段而不是被隐藏。
     */
    readonly lastRecoveredError?: DesktopErrorState | null;
    /**
     * 当前 Core 实例标识（随机 UUID；未启动/已回收为 `null`）。
     *
     * 审计第 23 项：主进程此前未暴露该 ID，导致"回报的实例"与"期望的实例"无法对账。
     * 只含 UUID，不含端口、路径或令牌。
     */
    readonly instanceId?: string | null;
    /**
     * FIX-C08（加法，必填字段）：Core 实例绑定/递增的**生命周期代次**；未建立实例为 `null`。
     *
     * 与顶层 `DesktopState.generation`（Vault 代次）区分：本字段描述 **Core 实例**这一代的编号，
     * 用于对账「当前 Core 实例 / 当前生命周期」是否与渲染层期望的一致。
     */
    readonly generation: number | null;
    /** FIX-C08（加法，必填字段）：**进程侧**停机结论（与数据库侧分开记录）。 */
    readonly exitStatus: DesktopCoreExitStatus;
    /** FIX-C08（加法，必填字段）：最近一次停机的完整记录（进程/退出码/数据库/WAL/锁 分开写）。 */
    readonly lastStop: DesktopCoreStopRecord;
    /** FIX-C08（加法，必填字段）：当前 Vault 锁的所有权视图（`known:false` = 无法确认）。 */
    readonly lockOwner: DesktopLockOwnerView;
  };
  /** Vault 生命周期代次：每次切换/重开 Vault 递增；旧代次的 IPC 请求一律拒绝。 */
  readonly generation: number;
}

/** 推事件载荷（契约 §3.5，逐字对齐）；**只含非敏感状态**。 */
export type WorkspaceChangedEvent =
  | { readonly type: 'workspace:opening'; readonly generation: number; readonly vaultPath: string }
  | { readonly type: 'workspace:ready'; readonly generation: number; readonly vault: VaultInfo }
  | { readonly type: 'workspace:error'; readonly generation: number; readonly error: DesktopErrorState }
  | { readonly type: 'core:state'; readonly generation: number; readonly state: CoreLifecycleState }
  | { readonly type: 'core:error'; readonly generation: number; readonly error: DesktopErrorState };

/* ==========================================================================
 * FIX-C08 新字段的严格形状归一（只做形状判定，不做任何业务编排）
 *
 * 纪律（与契约 §3.7-4 的 strict 精神一致，但**面向状态装配**）：
 *  - 形状**正确**的字段原样保留（不裁剪、不改写取值、不合并语义）；
 *  - 形状**不正确**的字段一律按「缺失」处理，回落到保守默认值（未知/未确认/不可重试）；
 *  - **绝不抛错**：一个畸形子对象不得中断整个 `DesktopState` 装配；
 *  - 不回读磁盘、不读环境、不写日志，纯函数。
 *
 * 谁在用：`desktop/main.ts` 在装配 `DesktopState` 时可选用这些归一器自证形状；
 * `desktop/preload.cts` 只做结构透传（沙箱预加载无本地模块加载能力，故不复用本文件的运行期函数）。
 * ========================================================================== */

/** 保守默认：从未观察到可信停机证据。 */
export const EMPTY_DESKTOP_CORE_EXIT_STATUS: DesktopCoreExitStatus = {
  code: null,
  at: null,
  confirmed: false,
  evidence: null,
  layer: null,
};

/** 保守默认：从未发生停机 / 一切结论未知。 */
export const EMPTY_DESKTOP_CORE_STOP_RECORD: DesktopCoreStopRecord = {
  at: null,
  reason: null,
  processExited: false,
  exitCode: null,
  evidence: null,
  dbClose: null,
  walCheckpoint: null,
  receiptGraceful: null,
  lockReleased: false,
  lockReleaseDetail: null,
};

/** 保守默认：锁所有权**无法确认**（`known:false` 是本类型的既定语义，不是"无锁"）。 */
export const EMPTY_DESKTOP_LOCK_OWNER_VIEW: DesktopLockOwnerView = {
  known: false,
  lockOwnerId: null,
  mainInstanceId: null,
  generation: null,
  heartbeatAt: null,
};

/** ISO8601（主进程一律用 `new Date().toISOString()` 产出：`...Z`；也接受显式偏移量写法）。 */
const ISO8601_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

/** 停机证据取值域（对齐 `desktop/coreRunner.ts` 的 `CoreStopEvidence`）。 */
const STOP_EVIDENCE_VALUES: ReadonlySet<string> = new Set([
  'exit-event',
  'no-child-handle',
  'already-stopped',
  'unconfirmed',
]);

/** 停机层级取值域（对齐 `desktop/coreRunner.ts` 的 `CoreStopLayer`）。 */
const STOP_LAYER_VALUES: ReadonlySet<string> = new Set(['graceful', 'terminate', 'forced', 'zombie']);

/** 数据库侧结论取值域（对齐 `desktop/coreRunner.ts` 的 `CoreCloseState`）。 */
const CLOSE_STATE_VALUES: ReadonlySet<string> = new Set([
  'ok',
  'failed',
  'skipped',
  'not-initialized',
  'unknown',
]);

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** 非空字符串 → 原值；其余（null/undefined/空串/非字符串）→ `null`。 */
function readStringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** ISO8601 字符串 → 原值；形状不对 → `null`（按"未发生"处理，不猜时间）。 */
function readIso8601OrNull(value: unknown): string | null {
  return typeof value === 'string' && ISO8601_PATTERN.test(value) ? value : null;
}

/** 有限整数 → 原值；其余 → `null`（退出码/代次不接受小数、NaN、Infinity）。 */
function readIntegerOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

/** 布尔 → 原值；其余 → `fallback`（保守默认由调用点决定）。 */
function readBooleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** 布尔 → 原值；其余 → `null`（"未回报"与"回报 false"必须可区分）。 */
function readBooleanOrNull(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

/** 取值域内字符串 → 原值；域外/非字符串 → `null`（未知枚举按"缺失"处理，不猜测语义）。 */
function readEnumOrNull(value: unknown, allowed: ReadonlySet<string>): string | null {
  return typeof value === 'string' && allowed.has(value) ? value : null;
}

/** 字符串数组 → 只保留非空字符串行（上限 32 行）；非数组/过滤后为空 → `null`。 */
function readStringLinesOrNull(value: unknown): readonly string[] | null {
  if (!Array.isArray(value)) return null;
  const lines = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return lines.length === 0 ? null : lines.slice(0, 32);
}

/** 结构化错误码形状（只允许字母数字下划线连字符，避免把任意字符串——可能含路径——透给渲染层）。 */
const STRUCTURED_CODE_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

function readStructuredCodeOrNull(value: unknown): string | null {
  return typeof value === 'string' && STRUCTURED_CODE_PATTERN.test(value) ? value : null;
}

/**
 * 归一 `DesktopCoreExitStatus`：形状不对的**字段**回落为保守默认，**不抛错**。
 *
 * @param raw 来自主进程状态装配的任意值（可能缺字段、可能是旧 Main 的 `undefined`）。
 */
export function normalizeDesktopCoreExitStatus(raw: unknown): DesktopCoreExitStatus {
  const record = asPlainRecord(raw);
  if (record === null) return { ...EMPTY_DESKTOP_CORE_EXIT_STATUS };
  return {
    code: readIntegerOrNull(record['code']),
    at: readIso8601OrNull(record['at']),
    confirmed: readBooleanOr(record['confirmed'], false),
    evidence: readEnumOrNull(record['evidence'], STOP_EVIDENCE_VALUES),
    layer: readEnumOrNull(record['layer'], STOP_LAYER_VALUES),
  };
}

/**
 * 归一 `DesktopCoreStopRecord`：进程退出 / 退出码 / 数据库关闭 / WAL checkpoint / 锁释放
 * **逐字段独立判定**，任一项形状不对只把该项按"未知"处理，绝不用另一项的结果顶替。
 */
export function normalizeDesktopCoreStopRecord(raw: unknown): DesktopCoreStopRecord {
  const record = asPlainRecord(raw);
  if (record === null) return { ...EMPTY_DESKTOP_CORE_STOP_RECORD };
  return {
    at: readIso8601OrNull(record['at']),
    reason: readStringOrNull(record['reason']),
    processExited: readBooleanOr(record['processExited'], false),
    exitCode: readIntegerOrNull(record['exitCode']),
    evidence: readEnumOrNull(record['evidence'], STOP_EVIDENCE_VALUES),
    dbClose: readEnumOrNull(record['dbClose'], CLOSE_STATE_VALUES),
    walCheckpoint: readEnumOrNull(record['walCheckpoint'], CLOSE_STATE_VALUES),
    receiptGraceful: readBooleanOrNull(record['receiptGraceful']),
    lockReleased: readBooleanOr(record['lockReleased'], false),
    lockReleaseDetail: readStringOrNull(record['lockReleaseDetail']),
  };
}

/**
 * 归一 `DesktopLockOwnerView`。
 *
 * 关键语义：`known` 不是布尔时回落为 `false`（= **无法确认**），绝不默认成"known:true"
 * ——即使 `lockOwnerId` 存在，也不拿"看起来有 ID"去代替主进程的显式判定。
 * 旧格式 / 不可解析 / 缺 `lockOwnerId` 的锁因此一律落到 `known:false`。
 */
export function normalizeDesktopLockOwnerView(raw: unknown): DesktopLockOwnerView {
  const record = asPlainRecord(raw);
  if (record === null) return { ...EMPTY_DESKTOP_LOCK_OWNER_VIEW };
  return {
    known: readBooleanOr(record['known'], false),
    lockOwnerId: readStringOrNull(record['lockOwnerId']),
    mainInstanceId: readStringOrNull(record['mainInstanceId']),
    generation: readIntegerOrNull(record['generation']),
    heartbeatAt: readIso8601OrNull(record['heartbeatAt']),
  };
}

/**
 * 归一 `DesktopWorkspaceRejection`：`detail`（`VaultError.detail`）与 `causeCode` 必须保留。
 *
 * 返回 `null` 只有一种情况：载荷根本不是对象、或 `code` 不是结构化错误码
 * （此时"拒绝原因"无法判定，按缺失处理，不得编造 code/message）。
 * `retryable` 非布尔 → 回落为 `false`（V0.1 口径：没有明确可重试声明就不宣称可重试）。
 */
export function normalizeDesktopWorkspaceRejection(raw: unknown): DesktopWorkspaceRejection | null {
  const record = asPlainRecord(raw);
  if (record === null) return null;
  const code = readStructuredCodeOrNull(record['code']);
  if (code === null) return null;
  const message = readStringOrNull(record['message']);
  return {
    code,
    message: message === null ? code : message.slice(0, 600),
    detail: readStringLinesOrNull(record['detail']),
    causeCode: readStructuredCodeOrNull(record['causeCode']),
    recoveryPath: readStringOrNull(record['recoveryPath']),
    retryable: readBooleanOr(record['retryable'], false),
  };
}

/**
 * 归一 `DesktopState.core.generation`（Core 实例代次）：非整数 → `null`（未知）。
 * 与顶层 `DesktopState.generation`（Vault 代次，恒为整数）语义不同，故独立成函数。
 */
export function normalizeCoreGeneration(raw: unknown): number | null {
  const generation = readIntegerOrNull(raw);
  return generation !== null && generation >= 0 ? generation : null;
}
