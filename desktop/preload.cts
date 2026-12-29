/**
 * desktop/preload.cts —— 沙箱预加载桥（`contextBridge`）
 *
 * 为什么是 `.cts` 而不是契约写的 `desktop/preload.ts`：
 *   根 `package.json` 为 `"type": "module"`，`desktop/tsconfig.json` 用 `module/moduleResolution: NodeNext`，
 *   因此 `preload.ts` 只能编译成 **ESM**；而 Electron 在 `sandbox: true` 下**要求 preload 必须是 CommonJS**
 *   （沙箱预加载不支持 ESM 导入）。为了同时保住 `sandbox: true` 安全基线与本契约的模块设置，
 *   预加载源文件落为 `desktop/preload.cts`，产物是 `desktop/dist/preload.cjs`（Lead 已批准）。
 *
 * 暴露面纪律（契约 §3.1 / §3.3，硬约束）：
 *  - 只通过 `contextBridge.exposeInMainWorld('shinianDesktop', ...)` 暴露
 *    **11 个 invoke 方法 + 1 个事件订阅**（`onWorkspaceChanged`），不得新增第 12 个 invoke 方法；
 *  - **不得**暴露 `ipcRenderer`、任何泛型 `invoke(channel, ...)`、`fs`、`child_process`、
 *    `process`、令牌或主密钥；
 *  - 通道名字面量必须与 `desktop/ipcValidators.ts` 的 `IPC_CHANNELS` / `IPC_EVENT_CHANNELS` 逐字一致
 *    （本文件用 `satisfies` 做编译期比对，静态自检可再逐字 grep 对比）。
 *
 * 为什么通道名在文件内重复写一遍：沙箱预加载**没有**通用 `require`/模块加载能力，
 * 只能 `require('electron')`，因此无法在运行时 import 本地模块；这里只保留 `import type`（编译期擦除），
 * 并用 `satisfies` 让「字面量 vs `IPC_CHANNELS`」的不一致在 tsc 阶段直接报错。
 *
 * 状态：**UNVERIFIED — 本轮仅源码与静态检查**（未安装 electron，桥是否真的可用未验证）。
 */

import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type {
  DesktopCoreExitStatus,
  DesktopCoreStopRecord,
  DesktopErrorState,
  DesktopLockOwnerView,
  DesktopState,
  DesktopWorkspaceRejection,
  IpcChannel,
  IpcErrorBody,
  IpcEventChannel,
  IpcResult,
  WorkspaceChangedEvent,
} from './ipcValidators.js';
import type { RecentVaultEntry, VaultInfo } from './vaultTypes.js';
import type { OfflineBackupSummaryItem } from './offlineBackup.js';

/** 冻结的 invoke 通道名白名单（前 7 个来自 001A，#8..#11 来自 001BC，#12..#15 来自阶段三停机恢复与恢复密钥）。 */
const CH = {
  vaultSelectDir: 'shinian:vault:select-dir',
  vaultSwitch: 'shinian:vault:switch',
  vaultInfo: 'shinian:vault:info',
  filePickPdf: 'shinian:file:pick-pdf',
  backupRunOffline: 'shinian:backup:run-offline',
  shellOpenExternal: 'shinian:shell:open-external',
  appMeta: 'shinian:app:meta',
  vaultCreate: 'shinian:vault:create',
  vaultOpen: 'shinian:vault:open',
  vaultRecent: 'shinian:vault:recent',
  desktopState: 'shinian:desktop:state',
  backupList: 'shinian:backup:list',
  backupRestore: 'shinian:backup:restore',
  recoveryExport: 'shinian:recovery:export',
  recoveryImport: 'shinian:recovery:import',
} as const satisfies Record<string, IpcChannel>;

/** 契约 §3.3：推事件通道名逐字冻结（main → renderer）。 */
const EVENT_CH = {
  workspaceChanged: 'shinian:vault:changed',
} as const satisfies Record<string, IpcEventChannel>;

/** 001A 既有 7 个方法的返回形状（一字不得改，含 Lead 批准的加法字段 `mode`）。 */
export interface PdfFilePick {
  path: string;
  name: string;
  size: number;
  sha256: string;
}

export interface OfflineBackupResult {
  ok: boolean;
  bundlePath: string | null;
  manifestSha256: string | null;
  exitCode: number;
  stderrTail: string;
  /** `builtin-offline` = 内置停机一致备份（开发态/打包态统一）；保留旧取值兼容。 */
  mode?: 'builtin-offline' | 'dev-cli' | 'packaged-unavailable';
  fileCount?: number;
  attachmentCount?: number;
  totalBytes?: number;
}

export interface OfflineRestoreResult {
  ok: boolean;
  restoredFrom: string | null;
  safetyBackupPath: string | null;
  restoredFiles: number;
  restoredAttachments: number;
  manifestSha256: string | null;
  code: string | null;
  message: string;
}

export interface RecoveryKeyExportResult {
  saved: boolean;
  canceled: boolean;
  filePath: string | null;
  vaultId: string | null;
  masterKeyFingerprint: string | null;
  createdAt: string | null;
  message: string;
}

export interface RecoveryKeyImportResult {
  imported: boolean;
  canceled: boolean;
  vaultId: string | null;
  masterKeyFingerprint: string | null;
  backend: 'safeStorage' | 'passphrase' | null;
  matchesActiveVault: boolean;
  message: string;
}

export interface AppMeta {
  appVersion: string;
  electronVersion: string;
  platform: string;
  runtimeMode: 'desktop';
  offlineOnly: boolean;
  vaultId: string | null;
}

/**
 * `window.shinianDesktop` 的完整暴露面（15 个具名 invoke 方法 + 1 个事件订阅，零泛型 invoke）。
 */
export interface ShinianDesktopApi {
  // —— 001A 既有 7 个（通道名与返回形状一字不得改）——
  selectVaultDir(): Promise<string | null>;
  switchVault(vaultId: string): Promise<VaultInfo>;
  getVaultInfo(): Promise<VaultInfo | null>;
  pickPdfFile(): Promise<PdfFilePick | null>;
  runOfflineBackup(): Promise<OfflineBackupResult>;
  openExternalUrl(url: string): Promise<{ ok: boolean; reason?: string }>;
  getAppMeta(): Promise<AppMeta>;
  // —— 001BC 新增 4 个（契约 §3.1）——
  /** 在「用户已经通过原生对话框选择过的目录」上创建新 Vault。 */
  createVault(options: { dirPath: string; label?: string }): Promise<VaultInfo>;
  /** 打开既有 Vault（同一目录已被本应用打开 → 返回同一会话，不重复启动写入者）。 */
  openVault(options: { dirPath: string }): Promise<VaultInfo>;
  /** 最近工作空间列表（来自 userData/app-config.json，不含任何路径扫描）。 */
  getRecentVaults(): Promise<RecentVaultEntry[]>;
  /** 一次性拉取完整桌面状态（初始化状态 + Vault + Core + 错误）。 */
  getDesktopState(): Promise<DesktopState>;
  // —— 阶段三新增 4 个（内置停机备份清单/恢复 + 恢复密钥导出/导入）——
  listOfflineBackups(): Promise<OfflineBackupSummaryItem[]>;
  restoreOfflineBackup(options: { bundlePath: string; expectedManifestSha256?: string }): Promise<OfflineRestoreResult>;
  exportRecoveryKey(options: { passphrase: string }): Promise<RecoveryKeyExportResult>;
  importRecoveryKey(options: { passphrase: string; allowOtherVault?: boolean }): Promise<RecoveryKeyImportResult>;
  // —— 001BC 新增 1 个事件订阅（契约 §3.3）——
  /** 订阅工作空间 / Core 状态变化；返回取消订阅函数。 */
  onWorkspaceChanged(listener: (event: WorkspaceChangedEvent) => void): () => void;
}

/* ==========================================================================
 * FIX-C08「类型与错误契约」：状态字段的**透传契约**（本文件不做字段裁剪）
 *
 * 事实（审计要求逐条确认，不是推测）：
 *  1. `getDesktopState()` 的实现是 `invoke<DesktopState>(CH.desktopState)` —— 参数与返回值
 *     **原样进出**，本文件里既没有字段枚举，也没有白名单 / 白名单式重建，因此
 *     `DesktopState.core` 的 `generation` / `exitStatus` / `lastStop` / `lockOwner` 与
 *     `DesktopState.workspace` 的 `rejection` / `canRetry` 会**原封不动**到达渲染层；
 *     `DesktopErrorState` 上的 `detail` / `causeCode` 同理（`invoke()` 不碰 `value` 内部）。
 *  2. `onWorkspaceChanged` 的载荷校验 `isWorkspaceChangedEvent()` 只判定"够不够格进入 listener"
 *     （`type` / `generation` 与各分支最小必填字段），**通过后把整个原始对象交给 listener**，
 *     同样不裁剪、不重建；因此事件里新增的任何结构化诊断字段（如 `error.detail`）都不会丢。
 *  3. 向后兼容：旧 Main 不下发新字段时，这里**不补默认值、不报错**，字段就是 `undefined`；
 *     渲染层 `src/client/desktop/types.ts` 把同一批字段声明为可选（`?`），并由
 *     `status.ts` / `workspace.ts` 的归一化函数容忍缺失 —— 这是刻意分工，透传层保持"哑"。
 *     （若在此处伪造默认值，渲染层就无法区分「旧 Main 未下发」与「Main 明确报告未知」。）
 *  4. 不新增任何 IPC 通道：新字段全部搭既有 `shinian:desktop:state` / `shinian:vault:changed` 传递。
 *
 * 下面的类型别名是**编译期自检**（零运行期开销、全部被擦除）：一旦 `desktop/ipcValidators.ts`
 * 的契约丢掉这些新字段或改掉其形状，`tsc -p desktop/tsconfig.json` 立即报错。
 * ========================================================================== */

/** 要求 `T` 具备这些键（缺一个即 tsc 报错）。 */
type RequiresKeys<T, K extends keyof T> = { readonly [P in K]-?: T[P] };

/** 断言 `A` 与 `B` 互相可赋值（形状逐字相同）。 */
type AssertSameShape<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

/** 只在断言为 `true` 时才成立；`false` 会在 tsc 阶段报错。 */
type ExpectTrue<T extends true> = T;

/** `DesktopState.core` 必须同时带上：既有生命周期字段 + FIX-C08 四个必填字段。 */
export type DesktopStateCoreTransparency = RequiresKeys<
  DesktopState['core'],
  'state' | 'readyAt' | 'lastError' | 'generation' | 'exitStatus' | 'lastStop' | 'lockOwner'
>;

/** `DesktopState.workspace` 必须同时带上：既有初始化字段 + FIX-C08 两个必填字段。 */
export type DesktopStateWorkspaceTransparency = RequiresKeys<
  DesktopState['workspace'],
  'initState' | 'vault' | 'recent' | 'error' | 'rejection' | 'canRetry'
>;

/** `DesktopErrorState` 必须保留结构化 `VaultError` 明细（`detail` / `causeCode`）。 */
export type DesktopErrorDetailTransparency = RequiresKeys<DesktopErrorState, 'detail' | 'causeCode'>;

/** 透传层看到的嵌套类型必须与主进程契约**逐字相同**（防止透传层私自改形状）。 */
export type DesktopExitStatusTransparency = ExpectTrue<
  AssertSameShape<DesktopState['core']['exitStatus'], DesktopCoreExitStatus>
>;
export type DesktopStopRecordTransparency = ExpectTrue<
  AssertSameShape<DesktopState['core']['lastStop'], DesktopCoreStopRecord>
>;
export type DesktopLockOwnerTransparency = ExpectTrue<
  AssertSameShape<DesktopState['core']['lockOwner'], DesktopLockOwnerView>
>;
export type DesktopRejectionTransparency = ExpectTrue<
  AssertSameShape<DesktopState['workspace']['rejection'], DesktopWorkspaceRejection | null>
>;

/**
 * 渲染进程可观察的结构化错误：只带错误码与可读说明，不含任何密钥/令牌。
 * 注意：这不是 Node API，只是一个 `Error` 子类；渲染进程可以直接 `catch`。
 */
export class DesktopIpcError extends Error {
  readonly code: string;
  /** 加法字段：底层（Vault/Core）精确错误码，例如 `vault_locked` / `core_ready_timeout`。 */
  readonly detailCode: string | undefined;

  constructor(code: string, message: string, detailCode?: string) {
    super(message);
    this.name = 'DesktopIpcError';
    this.code = code;
    this.detailCode = detailCode;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isErrorBody(value: unknown): value is IpcErrorBody {
  return (
    isRecord(value) &&
    typeof value['code'] === 'string' &&
    typeof value['message'] === 'string' &&
    typeof value['channel'] === 'string'
  );
}

function isIpcResult<T>(value: unknown): value is IpcResult<T> {
  if (!isRecord(value)) return false;
  if (value['ok'] === true) return 'value' in value;
  if (value['ok'] === false) return isErrorBody(value['error']);
  return false;
}

function isDesktopErrorStateLike(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value['code'] === 'string' &&
    typeof value['message'] === 'string' &&
    (value['recoveryPath'] === null || typeof value['recoveryPath'] === 'string')
  );
}

/**
 * 事件载荷形状校验（fail closed）：只把符合契约 §3.5 的载荷交给 listener，
 * 畸形/未知 `type` 一律静默丢弃（不向渲染进程抛异常，也不猜测字段语义）。
 */
function isWorkspaceChangedEvent(value: unknown): value is WorkspaceChangedEvent {
  if (!isRecord(value)) return false;
  const generation = value['generation'];
  if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 0) return false;
  switch (value['type']) {
    case 'workspace:opening':
      return typeof value['vaultPath'] === 'string';
    case 'workspace:ready':
      return isRecord(value['vault']) && typeof value['vault']['vaultId'] === 'string';
    case 'workspace:error':
    case 'core:error':
      return isDesktopErrorStateLike(value['error']);
    case 'core:state':
      return typeof value['state'] === 'string';
    default:
      return false;
  }
}

/**
 * 唯一的 IPC 出口：**不导出**、不挂在 window 上，只在闭包内为 11 个具名方法服务。
 * 主进程返回畸形的响应也按 fail closed 处理（抛 `ipc_malformed_response`）。
 */
async function invoke<T>(channel: IpcChannel, payload?: unknown): Promise<T> {
  const raw: unknown =
    payload === undefined ? await ipcRenderer.invoke(channel) : await ipcRenderer.invoke(channel, payload);
  if (!isIpcResult<T>(raw)) {
    throw new DesktopIpcError('ipc_malformed_response', '主进程返回了无法识别的 IPC 响应（fail closed）。');
  }
  if (raw.ok) return raw.value;
  const detailCode = (raw.error as { readonly detailCode?: unknown }).detailCode;
  throw new DesktopIpcError(
    raw.error.code,
    raw.error.message,
    typeof detailCode === 'string' ? detailCode : undefined,
  );
}

const api = {
  // —— 001A 既有 7 个 ——
  selectVaultDir: (): Promise<string | null> => invoke<string | null>(CH.vaultSelectDir),
  switchVault: (vaultId: string): Promise<VaultInfo> => invoke<VaultInfo>(CH.vaultSwitch, { vaultId }),
  getVaultInfo: (): Promise<VaultInfo | null> => invoke<VaultInfo | null>(CH.vaultInfo),
  pickPdfFile: (): Promise<PdfFilePick | null> => invoke<PdfFilePick | null>(CH.filePickPdf),
  runOfflineBackup: (): Promise<OfflineBackupResult> => invoke(CH.backupRunOffline),
  openExternalUrl: (url: string): Promise<{ ok: boolean; reason?: string }> =>
    invoke<{ ok: boolean; reason?: string }>(CH.shellOpenExternal, { url }),
  getAppMeta: (): Promise<AppMeta> => invoke(CH.appMeta),
  // —— 001BC 新增 4 个 ——
  createVault: (options: { dirPath: string; label?: string }): Promise<VaultInfo> =>
    invoke<VaultInfo>(
      CH.vaultCreate,
      options.label === undefined
        ? { dirPath: options.dirPath }
        : { dirPath: options.dirPath, label: options.label },
    ),
  openVault: (options: { dirPath: string }): Promise<VaultInfo> =>
    invoke<VaultInfo>(CH.vaultOpen, { dirPath: options.dirPath }),
  getRecentVaults: (): Promise<RecentVaultEntry[]> => invoke<RecentVaultEntry[]>(CH.vaultRecent),
  // FIX-C08：整对象**原样透传**（不枚举字段、不裁剪、不补默认值）——`core.exitStatus` /
  // `core.lastStop` / `core.lockOwner` / `core.generation` / `workspace.rejection` /
  // `workspace.canRetry` 以及错误里的 `detail` / `causeCode` 都原封不动到达渲染层。
  getDesktopState: (): Promise<DesktopState> => invoke<DesktopState>(CH.desktopState),
  // —— 阶段三新增 4 个 ——
  listOfflineBackups: (): Promise<OfflineBackupSummaryItem[]> =>
    invoke<OfflineBackupSummaryItem[]>(CH.backupList),
  restoreOfflineBackup: (options: { bundlePath: string; expectedManifestSha256?: string }): Promise<OfflineRestoreResult> =>
    invoke<OfflineRestoreResult>(CH.backupRestore, { bundlePath: options.bundlePath, expectedManifestSha256: options.expectedManifestSha256 }),
  exportRecoveryKey: (options: { passphrase: string }): Promise<RecoveryKeyExportResult> =>
    invoke<RecoveryKeyExportResult>(CH.recoveryExport, { passphrase: options.passphrase }),
  importRecoveryKey: (options: { passphrase: string; allowOtherVault?: boolean }): Promise<RecoveryKeyImportResult> =>
    invoke<RecoveryKeyImportResult>(
      CH.recoveryImport,
      options.allowOtherVault === undefined
        ? { passphrase: options.passphrase }
        : { passphrase: options.passphrase, allowOtherVault: options.allowOtherVault },
    ),
  // —— 001BC 新增 1 个事件订阅（契约 §3.3）——
  onWorkspaceChanged(listener: (event: WorkspaceChangedEvent) => void): () => void {
    // 渲染进程传了非函数 → fail closed：不注册任何监听，返回空取消函数。
    if (typeof listener !== 'function') return () => {};
    // DESKTOP-BOOT-002：真实 Electron 45 不再导出 `IpcRendererListener` 别名，
    // 按官方签名显式声明（`(event: IpcRendererEvent, ...args: unknown[]) => void`），
    // 不使用 any，也不伪造类型。
    const wrapped = (_event: IpcRendererEvent, ...args: unknown[]): void => {
      const payload = args.length > 0 ? args[0] : undefined;
      if (!isWorkspaceChangedEvent(payload)) return;
      try {
        listener(payload);
      } catch {
        // 渲染侧监听抛错不得穿透到 IPC 通道。
      }
    };
    ipcRenderer.on(EVENT_CH.workspaceChanged, wrapped);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      ipcRenderer.removeListener(EVENT_CH.workspaceChanged, wrapped);
    };
  },
} satisfies ShinianDesktopApi;

// 唯一的世界暴露点：键名固定 `shinianDesktop`，值为上述 11 个方法 + 1 个事件订阅。
contextBridge.exposeInMainWorld('shinianDesktop', api);
