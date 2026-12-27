/**
 * desktop/main.ts —— 拾念 SHINIAN 桌面主进程入口
 *
 * 职责（契约 §4.1 / §4.2 / §5.4，架构 §9.3-1）：
 *  1. 单实例锁 `app.requestSingleInstanceLock()`；
 *  2. `app.whenReady()` 后按 §5.4 装配：
 *     `loadAppConfig` → `openVault` → `ensureVaultLayout` → `acquireVaultLock`
 *     → `loadVaultMasterKey` → 生成随机 `desktopToken` → `utilityProcess.fork` Core
 *     → 收 `ready{port,instanceId}` → 打开主窗口加载 `http://127.0.0.1:<port>`；
 *  3. 窗口安全基线：`contextIsolation/sandbox/webSecurity = true`、`nodeIntegration = false`；
 *     严格 CSP、`setWindowOpenHandler` 一律 deny、`will-navigate`/`will-redirect` 只放行本机 Core Origin；
 *  4. 桌面令牌按 `webContentsId` 随机生成、**只注入该会话请求头**，绝不写日志/磁盘/argv；
 *  5. 同步盘目录检测 + 风险警告（不阻塞打开）；
 *  6. 优雅停机：三层确认（见 `coreRunner`）+ 5 秒兜底，`before-quit` / `window-all-closed` 释放 vault 锁。
 *
 * 安全禁令（本文件必须永远满足）：
 *  - 主密钥与桌面令牌**不出现在**任何日志、磁盘文件、`argv`、环境变量或 IPC 返回值中；
 *  - 不向渲染进程暴露 `ipcRenderer`、Node API 或泛型 `invoke`；
 *  - 不使用 `nodeIntegration: true`、不关闭 `webSecurity`、不放宽 CSP 的 `unsafe-eval`。
 *
 * DESKTOP-001BC（SHELL-IPC 工作流）增量，口径全部来自 `docs/DESKTOP-001BC-CONTRACT.md` §3：
 *  7. IPC 通道 7 → **11 个 invoke + 1 个推事件**（`shinian:vault:changed`）；既有 7 个通道名与
 *     返回形状一字未改（§3.2 / §3.3）；
 *  8. **目录路径授予表** `approvedDirGrants`（§3.4）：`createVault` / `openVault` 的 `dirPath` 必须命中
 *     「原生对话框返回过的目录」或「`AppConfig.vaults` 已记录路径」，否则 `ipc_path_not_granted`；
 *     该表**仅内存**、不落盘、不入日志，`switchVault` 不改写它；
 *  9. **Vault 生命周期代次** `generation`（§3.5 / §3.7-6）：每次切换/重开递增，旧代次请求一律
 *     `ipc_generation_stale`，切换进行中一律 `ipc_vault_busy`；
 * 10. 工作空间状态机 `WorkspaceInitState` + `DesktopState` 组装 + `WorkspaceChangedEvent` 推送，
 *     事件**只** `webContents.send` 给已登记可信的 `webContentsId`（§3.3 / §3.5）；
 * 11. 最小原生菜单（应用/工作空间/帮助）+ 窗口大小与位置**写回**（`AppConfig.window`，
 *     越界用 `screen.getDisplayMatching` 纠正）。
 *
 * 状态：**UNVERIFIED — 本轮仅源码与静态检查**（本机无 electron 可执行文件，也不得安装）。
 * 因此以下运行时行为全部未经实测：窗口能否打开、IPC 能否通、CSP 是否生效、令牌注入是否生效、
 * 单实例锁行为、菜单是否渲染、事件推送是否到达渲染进程、打包产物能否产出、
 * Core 子进程能否 fork 与握手。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createLocalMcpDiscovery } from './localMcpDiscovery.js';
import { fileURLToPath } from 'node:url';
import { app, BrowserWindow, dialog, globalShortcut, Menu, nativeImage, nativeTheme, safeStorage, screen, session, shell, Tray } from 'electron';
import type {
  MessageBoxOptions,
  MessageBoxReturnValue,
  NativeImage,
  OpenDialogOptions,
  OpenDialogReturnValue,
  Rectangle,
  SaveDialogOptions,
  SaveDialogReturnValue,
} from 'electron';
import { forkCore, isTrustedStopEvidence } from './coreRunner.js';
import type {
  CoreHandle,
  CoreReady,
  CoreStopResult,
  DesktopCoreRuntimeConfig,
} from './coreRunner.js';
import { stopOutcomeState } from './coreLifecycle.js';
import {
  decideBeforeQuit,
  decideInitialActivation,
  decideShutdownPath,
  decideSingleInstanceAdmission,
  isRuntimeVaultSwitchAllowed,
  mustRejectNewWriter,
  VAULT_SWITCH_REQUIRES_RESTART,
} from './lifecycleGate.js';
import { decideExitCode } from './stopReceipt.js';
import {
  actionsOnOwnershipLost,
  isWritable,
  nextState as nextSessionState,
  shouldAcceptCoreMessage,
  type SessionWriteState,
} from './session/vaultSessionController.js';
import {
  classifyMaintenanceResult,
  isSafeOutcome as isSafeMaintenanceOutcome,
  mayEmitWorkspaceReady,
  mayRestartAfterMaintenance,
  type MaintenanceOutcome,
} from './recovery/maintenanceOutcome.js';
import { installApplicationMenu as installApplicationMenuImpl } from './window/applicationMenu.js';
// DESKTOP-BOOT-003B FIX-02：Core 构建清单校验（产物 ↔ 源码候选一致性）。
import { CORE_BUILD_MANIFEST_FILE, verifyCoreBuild } from './coreBuildManifest.js';
import type { CoreLifecycleState } from './coreLifecycle.js';
import { createIpcGuard, IPC_CHANNELS, IPC_EVENT_CHANNELS, IPC_INPUT_SCHEMAS, IPC_PROTOCOL_VERSION, IpcRejection } from './ipcValidators.js';
import type {
  DesktopCoreExitStatus,
  DesktopCoreStopRecord,
  DesktopErrorState,
  DesktopLockOwnerView,
  DesktopState,
  DesktopWorkspaceRejection,
  GuardedContext,
  IpcGuard,
  WorkspaceChangedEvent,
  WorkspaceInitState,
} from './ipcValidators.js';
import {
  computeFingerprint,
  getKeyProtectionStatus,
  getKeyStoreDiagnostic,
  getStorageBackend,
  loadVaultMasterKey,
  saveVaultMasterKey,
  setSafeStorage,
} from './keyStore.js';
import {
  createOfflineBackup,
  listOfflineBackups,
  restoreOfflineBackup,
} from './offlineBackup.js';
import type {
  OfflineBackupStopReceiptSummary,
  OfflineBackupSummaryItem,
} from './offlineBackup.js';
import {
  createRecoveryEnvelope,
  isRecoveryKeyError,
  unlockWithRecoveryKey,
} from './recoveryKey.js';
import {
  acquireVaultLock,
  createVault,
  detectDuplicateOpen,
  detectSyncFolder,
  ensureVaultLayout,
  findRecentVault,
  listRecentVaults,
  loadAppConfig,
  openVault,
  probeVaultDirectory,
  recheckLockOwnership,
  recordVaultOpened,
  saveAppConfig,
} from './vaultManager.js';
import {
  extractUserDataDirArg,
  resolveDesktopRuntimePaths,
} from './appPaths.js';
import type { DesktopRuntimePaths } from './appPaths.js';
import { confirmStartupVault, isKeyRecoveryErrorCode, planStartupVault, promptStartupFailure } from './startupVault.js';
import { canRecoverStartupKey, readRecoveryFile, RecoveryInputError } from './startupRecovery.js';
import { hasRecoveryPrompt, offerStartupRecovery } from './window/recoveryPrompt.js';
import { checkQuickCaptureBeforeReload, confirmQuickCaptureQuit } from './window/quickCaptureGuard.js';
import { evaluateMigrationGate } from './migrationGate.js';
import {
  DEFAULT_WINDOW_GEOMETRY,
  SHINIAN_DIR_NAME,
  VAULT_JSON_FILE_NAME,
  WINDOW_GEOMETRY_LIMITS,
  defaultAppConfig,
} from './vaultTypes.js';
import type {
  AppConfig,
  RecentVaultEntry,
  VaultDirectoryProbe,
  VaultInfo,
  VaultLockHandle,
  VaultLockReleaseResult,
  VaultPaths,
} from './vaultTypes.js';

/* ==========================================================================
 * 常量
 * ========================================================================== */

/** 主窗口专属 session 分区（令牌/权限/CSP 都绑在这里，避免污染 defaultSession）。 */
const SESSION_PARTITION = 'persist:shinian-main';

/** preload 编译产物（`.cts` → `.cjs`，原因见 `desktop/preload.cts` 头部注释）。 */
const PRELOAD_FILE_NAME = 'preload.cjs';

/** 桌面令牌字节数（32 字节 → 64 位 hex，满足 CORE 侧「≥32 hex」的校验）。 */
const DESKTOP_TOKEN_BYTES = 32;

/** 严格 CSP（契约 §4.2）：无 `unsafe-eval`、字体仅 `'self'`、`connect-src` 仅本机回环。 */
const CSP_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  // React 通过 style 属性写内联样式，必须允许 style 的 'unsafe-inline'；脚本侧仍严格禁止内联与 eval。
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' http://127.0.0.1:*",
  "media-src 'self'",
  "worker-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

/** 桌面令牌请求头名（与 CORE §3.3 的恒定时间比对一致）。 */
const DESKTOP_TOKEN_HEADER = 'X-Shinian-Desktop-Token';

/** 是否启用严格离线模式：默认 false（用户主动配置 AI 模型后可连接），设置 SHINIAN_OFFLINE_ONLY=1 可强制仅离线。 */
const DESKTOP_OFFLINE_ONLY = process.env['SHINIAN_OFFLINE_ONLY'] === '1';

/** 窗口几何写回防抖（契约任务「窗口大小与位置记忆」；避免拖拽/缩放期间频繁落盘）。 */
const WINDOW_GEOMETRY_SAVE_DEBOUNCE_MS = 800;

/* ==========================================================================
 * 进程内状态（全部只存在于主进程内存）
 * ========================================================================== */

/**
 * 当前活跃的 Vault 会话。
 *
 * DESKTOP-BOOT-003C FIX-C02：会话必须带上**写入授权身份**（`lockOwnerId` / `generation`），
 * 因为锁的心跳、释放、切换与异常清理全部按 `lockOwnerId` 判定，绝不按 PID。
 */
interface ActiveVaultSession {
  readonly info: VaultInfo;
  readonly paths: VaultPaths;
  readonly lock: VaultLockHandle;
  readonly masterKey: Buffer;
  /** 本次写入授权的所有者标识（不可预测，随机生成）。 */
  readonly lockOwnerId: string;
  /** 取锁时的 Vault 生命周期代次。 */
  readonly generation: number;
}

/**
 * Main 进程实例标识（FIX-C02）。
 *
 * 每次 Main 启动随机生成，跨 Vault 复用；写进锁记录的 `mainInstanceId`，
 * 让「同一次 Main 会话授权的写入」可被识别，而**不**依赖 PID（PID 会复用）。
 */
const MAIN_INSTANCE_ID = randomBytes(16).toString('hex');

let runtimePaths: DesktopRuntimePaths | null = null;
let userDataDir = '';
let keyStoreDir = '';
let logFilePath = '';

let appConfig: AppConfig | null = null;
let vaultSession: ActiveVaultSession | null = null;

let core: CoreHandle | null = null;
let corePort: number | null = null;

/**
 * AGENT-MCP-001：向用户主目录写入非敏感本地回环端口发现文件（绝不含任何 Token 或密钥），
 * 供 `scripts/shinian-mcp-stdio.mjs`（如 Hob / Muse 等本机 Personal Agent）在桌面版重启换端口后
 * 自动无感重连。退出或停机时自动清理。
 */
const syncLocalMcpDiscovery = createLocalMcpDiscovery(os.homedir());

/** 桌面令牌：只在内存，只注入主窗口会话的请求头。绝不打日志、绝不落盘。 */
let desktopToken: string | null = null;

let mainWindow: BrowserWindow | null = null;
let quickCaptureWindow: BrowserWindow | null = null;
let registeredQuickCaptureShortcuts: string[] = [];
let systemTray: Tray | null = null;
let explicitQuitRequested = false;
let trayNotifiedOnce = false;
let ipcGuard: IpcGuard | null = null;
let sessionConfigured = false;
/** 启动窗口尚未展示前收到第二次双击请求时置位，窗口就绪后立刻唤至前台。 */
let pendingFocusOnReady = false;
/** 正在优雅停机收尾期间若用户立刻再次双击图标，标记释锁完成后自动重新拉起新实例。 */
let relaunchAfterShutdown = false;

/**
 * DESKTOP-BOOT-002：真实 Electron 45 类型下暴露的两处 API 收紧。
 *
 * `dialog.showMessageBox(window, options)` / `dialog.showOpenDialog(window, options)`
 * 的 `window` 参数类型是 **`BaseWindow`（不接受 `null`）**；而本文件的 `mainWindow`
 * 在「首次使用流程」期间诚实地就是 `null`（那时还没有窗口）——语义上正是"无父窗口"。
 * 旧版手写替身把 window 声明成可空，掩盖了这个差异。
 *
 * 这里按「有窗口 → 带父窗口；无窗口 → 用无父窗口重载」分派：**运行行为与旧写法完全一致**
 * （Electron 一直以来把 null 当作"无父窗口"），只是把语义显式化，且不使用 any / ts-ignore。
 */
async function showMessageBoxToMain(options: MessageBoxOptions): Promise<MessageBoxReturnValue> {
  return mainWindow === null
    ? dialog.showMessageBox(options)
    : dialog.showMessageBox(mainWindow, options);
}

async function showOpenDialogToMain(options: OpenDialogOptions): Promise<OpenDialogReturnValue> {
  return mainWindow === null
    ? dialog.showOpenDialog(options)
    : dialog.showOpenDialog(mainWindow, options);
}

async function showSaveDialogToMain(options: SaveDialogOptions): Promise<SaveDialogReturnValue> {
  return mainWindow === null
    ? dialog.showSaveDialog(options)
    : dialog.showSaveDialog(mainWindow, options);
}

const trustedWebContents = new Set<number>();
/** webContentsId → 该会话应注入的桌面令牌（仅内存）。 */
const sessionTokens = new Map<number, string>();
/** 本次会话已提示过「同步盘风险」的 vaultId（只存内存，不落盘）。 */
const syncWarnedVaultIds = new Set<string>();

let shuttingDown = false;

/**
 * 退出门闩（DESKTOP-BOOT-003D FIX-01）。
 *
 * 一旦置位：**禁止**新的 Vault 激活、Core fork、Core init、Vault 切换。
 * 旧实现只防重入 `shutdown()`，但切换/启动仍可在同一时刻继续推进，
 * 于是「停机与启动/切换交错」可以同时发生。
 */
let exitLatch = false;

/** 是否允许 Electron 真正退出（只有停机收尾完成后才置位）。 */
let quitAllowed = false;

/** 当前是否有编排动作正在串行链内执行（用于避免 shutdown 自锁）。 */
let insideWorkspaceOp = false;

/** 退出门闩：任何新的写入授权动作都必须先过这道门。 */
function assertNotExiting(action: string): void {
  if (!mustRejectNewWriter({ exitLatch })) return;
  throw new Error(
    `exiting_in_progress：应用正在安全退出，拒绝新的${action}。`
      + '请等待退出完成后重新启动拾念（V0.1 不支持退出过程中的热切换）。',
  );
}

/* ==========================================================================
 * 工作空间编排状态（契约 §3.4 / §3.5 / §3.7）
 * ========================================================================== */

/**
 * 目录路径授予表（契约 §3.4）：**仅进程内内存**、不落盘、不入日志。
 * 只登记「原生对话框返回过的目录」（来源 A）；来源 B（`AppConfig.vaults` 已记录路径）在
 * 判定时即时比对，因此无需把历史配置复制进来 —— 这样配置变更后授予范围自动跟随。
 * 契约明文：`switchVault` **不改写**本表。
 */
const approvedDirGrants = new Set<string>();

/** 工作空间初始化状态（契约 §3.5）；`bootstrap` 前为 `no-vault`。 */
let workspaceInitState: WorkspaceInitState = 'no-vault';

/** 最近一次可读错误（不含密钥/令牌/凭据）；成功激活后清空。 */
let workspaceError: DesktopErrorState | null = null;

/** Vault 生命周期代次（契约 §3.5）：每次切换/重开 Vault 递增；旧代次 IPC 一律拒绝。 */
let vaultGeneration = 0;

/** true = 正在切换/重开 Vault（契约 §3.6 `ipc_vault_busy`）。 */
let vaultBusy = false;

/** Core 最近一次 confirmed `ready` 的时刻（`DesktopState.core.readyAt`）。 */
let coreReadyAt: string | null = null;

/**
 * DESKTOP-BOOT-004（关闭 REAUDIT-BOOT-003 D1）：`DesktopState.core.lastError`。
 *
 * **必须始终返回该字段**（错误时为脱敏快照，否则 null）。渲染层 `workspace.ts:342`
 * 直接读它并判 `!== null`；缺字段会让 `undefined !== null` 恒真 → 顶栏永久红字。
 * 规则：只有 Core 真的处于错误态（启动失败 / 崩溃 / 未确认停机）才置值，
 * 任何一次成功的 `ready` 都会把它清回 null（历史原因仍保留在日志与生命周期诊断里）。
 */
let coreLastError: DesktopErrorState | null = null;

/**
 * DESKTOP-BOOT-003B FIX-05：**已恢复的历史故障**（与"当前故障"严格分开）。
 *
 * 口径：
 *  - `coreLastError`      = **当前**故障（仅当 Core 真的处于错误态/未确认停机时非 null）；
 *  - `lastRecoveredCoreError` = **曾经发生、但已被一次成功 ready 取代**的历史故障，
 *    只用于诊断展示（"上次失败原因"），绝不参与"当前是否异常"的判定。
 * 两者都随代次/实例更新而复位，避免旧代次的故障被当成当前故障展示。
 */
let lastRecoveredCoreError: DesktopErrorState | null = null;

function setCoreLastError(code: string, message: string): void {
  coreLastError = { code, message, recoveryPath: logFilePath.length > 0 ? logFilePath : null };
}

/** 清空"当前故障"；若此前确实有一个当前故障，则把它降级为「已恢复的历史故障」。 */
function clearCoreLastError(): void {
  if (coreLastError !== null) lastRecoveredCoreError = coreLastError;
  coreLastError = null;
}

/** 代次切换（换 Vault / 重开）时清空两类故障：旧代次的问题不得污染新代次。 */
function resetCoreErrorState(): void {
  coreLastError = null;
  lastRecoveredCoreError = null;
}

/**
 * Core 当前实例标识（`DesktopState.core.instanceId`）。
 *
 * 未启动 / 已回收时为 null。只暴露随机 UUID（不含端口、路径或令牌），
 * 用于让渲染层与日志能对齐"同一次启动"（审计第 23 项：主进程此前未暴露该 ID）。
 */
function currentCoreInstanceId(): string | null {
  const handle = core;
  if (handle === null) return null;
  return handle.getLifecycleSnapshot().instanceId ?? handle.instanceId ?? null;
}

/** Core 生命周期状态的最近一次观测值（`coreLifecycle.ts` 落地前的兜底来源）。 */
let lastCoreLifecycle: CoreLifecycleState = 'idle';

/** 窗口几何写回定时器（防抖；仅内存）。 */
let geometrySaveTimer: ReturnType<typeof setTimeout> | null = null;

/** `app-config.json` 写盘串行链：几何写回与「最近打开」写回不得互相覆盖（最后写入者胜，但顺序确定）。 */
let appConfigWriteChain: Promise<void> = Promise.resolve();

/* ==========================================================================
 * DESKTOP-BOOT-003C FIX-C03：工作空间编排**串行化**
 * ==========================================================================
 *
 * 审计要求「统一串行化：Core 启动、Core 初始化、Vault 切换、Core 停机、Main 退出、锁释放」。
 * 这里用一个串行链实现：同一时刻只允许一个编排动作（启动装配 / 切换 / 重开 / 停机收尾）在跑，
 * 其余排队；每个动作在 `finally` 里释放队列，异常不会毒化后续动作。
 */
let workspaceChain: Promise<void> = Promise.resolve();
let workspaceChainLabel: string | null = null;

/** 在串行链上独占执行一次编排动作。 */
async function runWorkspaceExclusive<T>(label: string, action: () => Promise<T>): Promise<T> {
  const previous = workspaceChain;
  let releaseQueue: () => void = () => undefined;
  workspaceChain = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const previousLabel = workspaceChainLabel;
  workspaceChainLabel = label;
  try {
    // 前一个动作无论成功失败都不得阻断后续动作（错误已在各自调用点处理）。
    await previous.catch(() => undefined);
    insideWorkspaceOp = true;
    return await action();
  } finally {
    insideWorkspaceOp = false;
    workspaceChainLabel = previousLabel;
    releaseQueue();
  }
}

/*
 * DESKTOP-BOOT-003D FIX-01：原 `waitWorkspaceChainIdle(timeout)` 已删除。
 *
 * 它是「等 12 秒后放弃等待、并行停机和释锁」的实现，直接违反
 * 「不允许 shutdown 超时后脱离互斥区间并行清理」。现在停机要么排进串行链，
 * 要么（由链内异常触发时）在链内直接执行，二者都不会与启动/切换并行。
 */

/* ==========================================================================
 * DESKTOP-BOOT-003C FIX-C08：状态与错误契约的状态位
 * ========================================================================== */

/** 最近一次 Core 停机的「进程侧」结论（与数据库侧分开保存）。 */
const EMPTY_CORE_EXIT_STATUS: DesktopCoreExitStatus = {
  code: null,
  at: null,
  confirmed: false,
  evidence: null,
  layer: null,
};

/** 最近一次停机的完整记录（进程退出 / 退出码 / 数据库关闭 / WAL / 锁释放分开写）。 */
const EMPTY_CORE_STOP_RECORD: DesktopCoreStopRecord = {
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

let coreExitStatus: DesktopCoreExitStatus = { ...EMPTY_CORE_EXIT_STATUS };
let coreLastStop: DesktopCoreStopRecord = { ...EMPTY_CORE_STOP_RECORD };

/** 当前 Vault 锁的所有权视图（`known:false` 表示旧格式/不可解析/无法确认）。 */
let lockOwnerView: DesktopLockOwnerView = {
  known: false,
  lockOwnerId: null,
  mainInstanceId: null,
  generation: null,
  heartbeatAt: null,
};

/** 最近一次工作空间拒绝（结构化，含 VaultError 明细与是否可重试）。 */
let workspaceRejection: DesktopWorkspaceRejection | null = null;

/** 复位「停机记录」相关状态（新一次启动/切换开始时调用）。 */
function resetStopRecords(): void {
  coreExitStatus = { ...EMPTY_CORE_EXIT_STATUS };
  coreLastStop = { ...EMPTY_CORE_STOP_RECORD };
}

/**
 * 把一次 Core 停机如实登记到状态契约里（FIX-C03 / FIX-C08）。
 *
 * 纪律：**进程退出、退出码、数据库关闭结果、WAL checkpoint 结果、锁释放结果分开写**，
 * 不得把「进程退出」当成「数据库正常停机」，也不得把「kill() 返回成功」当成退出证据。
 */
function recordCoreStop(result: CoreStopResult, reason: string): void {
  const at = new Date().toISOString();
  const trusted = isTrustedStopEvidence(result.evidence);
  coreExitStatus = {
    code: result.exitCode,
    at: trusted ? at : null,
    confirmed: result.confirmed && trusted,
    evidence: result.evidence,
    layer: result.layer,
  };
  coreLastStop = {
    ...coreLastStop,
    at,
    reason,
    processExited: trusted,
    exitCode: result.exitCode,
    evidence: result.evidence,
    dbClose: result.receipt === null ? null : result.receipt.dbClose,
    walCheckpoint: result.receipt === null ? null : result.receipt.walCheckpoint,
    receiptGraceful: result.receipt === null ? null : result.receipt.graceful,
  };
}

/** 登记锁释放结论（与停机结论分开记录）。 */
function recordLockRelease(result: VaultLockReleaseResult | null, detail: string): void {
  coreLastStop = {
    ...coreLastStop,
    lockReleased: result !== null && result.released,
    lockReleaseDetail: result === null ? detail : result.detail,
  };
}

/* ==========================================================================
 * 日志（绝不写入密钥 / 令牌 / 正文）
 * ========================================================================== */

function logLine(level: 'info' | 'warn' | 'error', message: string): void {
  const line = `${new Date().toISOString()} [${level}] ${message}\n`;
  try {
    if (logFilePath !== '') {
      fs.mkdirSync(path.dirname(logFilePath), { recursive: true });
      fs.appendFileSync(logFilePath, line, 'utf8');
    }
  } catch {
    // 日志失败不影响主流程。
  }
  const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  sink(`[shinian-desktop] ${message}`);
}

/** 日志用 URL 投影：只留 scheme+host+path，去掉查询串与 userinfo。 */
function sanitizeUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    parsed.search = '';
    parsed.hash = '';
    parsed.username = '';
    parsed.password = '';
    const text = parsed.toString();
    return text.length > 200 ? `${text.slice(0, 200)}…` : text;
  } catch {
    return '<unparsable-url>';
  }
}

/* ==========================================================================
 * 工作空间状态：代次 / 忙碌 / 错误 / 事件推送（契约 §3.4 / §3.5 / §3.6 / §3.7）
 * ========================================================================== */

/**
 * ARCH-001C：**唯一的会话写入资格**。
 *
 * 旧实现没有这个状态：运行期失去锁所有权时，`vaultManager` 只停心跳写诊断，
 * 主进程仍然认为一切正常 —— Core 继续在别人的锁下写，IPC 继续放行写入。
 *
 * 现在所有「能不能写」的判定都必须问它（`isWritable`）。
 */
let sessionWriteState: SessionWriteState = 'suspended';

/** 迁移会话状态；非法迁移只记日志、不静默修正（便于追溯「这条写入为什么被放行」）。 */
function setSessionWriteState(
  event: Parameters<typeof nextSessionState>[1],
  reason: string,
): void {
  const next = nextSessionState(sessionWriteState, event);
  if (next === null) {
    logLine('warn', `会话状态迁移被拒绝：${sessionWriteState} --${event.type}--> (${reason})`);
    return;
  }
  const previous = sessionWriteState;
  sessionWriteState = next;
  if (previous !== next) logLine('info', `会话写入资格：${previous} → ${next}（${reason}）`);
}

/** 递增 Vault 生命周期代次：这是切换/重开的**第一步**，此后旧代次请求全部 `ipc_generation_stale`。 */
function bumpVaultGeneration(reason: string): number {
  vaultGeneration += 1;
  logLine('info', `Vault 生命周期代次 → ${vaultGeneration}（${reason}）`);
  return vaultGeneration;
}

/**
 * 授予表键：绝对路径 + Windows 大小写折叠。
 * 仅用于内存比较，**不写日志、不进 IPC 返回值**（契约 §3.4）。
 */
function dirGrantKey(dirPath: string): string | null {
  if (typeof dirPath !== 'string') return null;
  const trimmed = dirPath.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) return null;
  if (trimmed.includes('\u0000')) return null;
  if (!path.isAbsolute(trimmed)) return null;
  let resolved: string;
  try {
    resolved = path.resolve(trimmed);
  } catch {
    return null;
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** 来源 A：登记一个由**原生对话框**返回的目录（仅内存）。 */
function grantApprovedDir(dirPath: string): void {
  const key = dirGrantKey(dirPath);
  if (key !== null) approvedDirGrants.add(key);
}

/** 来源 B：该键是否已记录在 `AppConfig.vaults`（「最近工作空间」）。 */
function isConfiguredVaultPath(key: string): boolean {
  const cfg = appConfig;
  if (cfg === null) return false;
  return cfg.vaults.some((entry) => dirGrantKey(entry.vaultPath) === key);
}

/**
 * 契约 §3.4：`createVault` / `openVault` 的 `dirPath` 必须命中授予表，否则 `ipc_path_not_granted`。
 * 返回**规范化后的绝对路径**（而不是渲染进程传来的原始字符串）。
 */
function assertDirGranted(dirPath: string): string {
  const key = dirGrantKey(dirPath);
  if (key === null || (!approvedDirGrants.has(key) && !isConfiguredVaultPath(key))) {
    // 纪律：不把路径本身写进日志或错误文案（授予表不落日志、不回显任何探测结果）。
    logLine('warn', 'IPC 路径授予校验未通过（ipc_path_not_granted）');
    throw new IpcRejection(
      'ipc_path_not_granted',
      '该目录不在本次会话的授权范围内：请先用「选择工作空间目录」对话框选择它，或从「最近工作空间」中打开。',
    );
  }
  return path.resolve(dirPath.trim());
}

/** 从任意错误里取「精确错误码」（`VaultError.code` / `CoreRunnerError.code`）。 */
function nativeErrorCodeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(code) ? code : null;
}

/**
 * 构造可读的 `DesktopErrorState`（契约 §3.5）：不含密钥/令牌/凭据。
 *
 * DESKTOP-BOOT-003C FIX-C08：`VaultError` 的**结构化明细**（`detail`）与 `causeCode`
 * 必须保留下来 —— 旧实现只取 `message`，把「锁属于哪台机器 / 为什么不能回收 / 怎么处理」
 * 这些可操作信息全丢了，UI 只能显示一句无用的错误。
 */
function desktopErrorFrom(
  error: unknown,
  fallbackCode: string,
  recoveryPath: string | null = null,
): DesktopErrorState {
  const code = nativeErrorCodeOf(error) ?? fallbackCode;
  const rawMessage = error instanceof Error && error.message.length > 0 ? error.message : '未知错误';
  const detail = structuredDetailOf(error);
  const causeCode = causeCodeOf(error);
  const base: DesktopErrorState = { code, message: rawMessage.slice(0, 600), recoveryPath };
  if (detail === null && causeCode === null) return base;
  return {
    ...base,
    ...(detail === null ? {} : { detail }),
    ...(causeCode === null ? {} : { causeCode }),
  };
}

/** 取 `VaultError.detail`（只读诊断数组）；非 VaultError 返回 null。 */
function structuredDetailOf(error: unknown): readonly string[] | null {
  if (typeof error !== 'object' || error === null) return null;
  const detail = (error as { readonly detail?: unknown }).detail;
  if (!Array.isArray(detail)) return null;
  const safe = detail.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return safe.length === 0 ? null : safe.slice(0, 12);
}

/** 取 `VaultError.causeCode`；非法/缺失返回 null。 */
function causeCodeOf(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const causeCode = (error as { readonly causeCode?: unknown }).causeCode;
  return typeof causeCode === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(causeCode) ? causeCode : null;
}

/**
 * 把异常投影成**结构化工作空间拒绝**（FIX-C08）。
 *
 * `retryable` 的口径（V0.1）：
 *  - 锁被另一个受管实例持有时可重试（用户关掉对方后可再试）；
 *  - 锁所有者未知 / 旧格式 / 不可解析 / 指纹不一致 / 迁移门禁拒绝时**不可重试** ——
 *    这时没有任何自动恢复手段，必须人工处理（本版本不提供一键强制解锁）。
 */
function rejectionFromError(
  error: unknown,
  fallbackCode: string,
  options: { readonly retryable?: boolean } = {},
): DesktopWorkspaceRejection {
  const code = nativeErrorCodeOf(error) ?? fallbackCode;
  const message = error instanceof Error && error.message.length > 0 ? error.message : '未知错误';
  const defaultRetryable = code !== 'vault_lock_owner_unknown'
    && code !== 'vault_fingerprint_mismatch'
    && code !== 'vault_database_not_supported';
  return {
    code,
    message: message.slice(0, 600),
    detail: structuredDetailOf(error),
    causeCode: causeCodeOf(error),
    recoveryPath: logFilePath.length > 0 ? logFilePath : null,
    retryable: options.retryable ?? defaultRetryable,
  };
}

/** 记录并推送工作空间错误（`workspace:error`）。 */
function setWorkspaceError(error: DesktopErrorState): void {
  workspaceError = error;
  workspaceInitState = 'error';
  emitWorkspaceChanged({ type: 'workspace:error', generation: vaultGeneration, error });
}

/** 清空错误状态（成功激活后调用）。 */
function clearWorkspaceError(): void {
  workspaceError = null;
  workspaceRejection = null;
}

/** 运行期失锁的故障错误状态（单一来源，供 handler 与 DesktopState 复用）。 */
function ownershipLostError(detail: string): DesktopErrorState {
  return {
    code: 'vault_ownership_lost',
    message:
      '本机已失去对该工作空间的排他锁（锁被其他实例接管或被外部删除）。'
      + '为防止两个进程同时写入造成数据损坏，已立即停止本地核心并**封禁一切写入**。',
    recoveryPath: '请关闭其他拾念实例（或确认没有残留进程）后，在「工作空间」页重新打开该目录。',
    detail: [
      `触发原因：${detail}`,
      '已执行：停止本地核心 → 封禁业务写入 → 记录故障态。',
      '未执行（刻意）：**没有**删除任何 vault.lock —— 该锁现在属于其他所有者。',
      '注意：本会话不会自动恢复；必须重新打开工作空间以获得新的写入授权。',
    ],
  };
}

/**
 * ARCH-001C：运行期失锁的统一处理入口。
 *
 * 三件事必须**同时**发生（见 `actionsOnOwnershipLost()` 的契约）：
 *   1. `stop-core`    —— 旧代次 Core 绝不允许继续写；
 *   2. `seal-writes`  —— 封禁一切写 IPC 与新 Core 启动；
 *   3. `mark-fault`   —— 记为故障态，**不自动恢复**。
 *
 * 刻意不做：不删除锁文件（它属于别人）、不重启 Core、不发 `workspace:ready`。
 */
async function handleOwnershipLost(detail: string, generation: number): Promise<void> {
  // 迟到的旧代次通知直接丢弃：当前会话已经换了一代，与新会话无关。
  const acceptance = shouldAcceptCoreMessage({
    messageGeneration: generation,
    currentGeneration: vaultGeneration,
    state: sessionWriteState,
  });
  if (!acceptance.accept) {
    logLine('warn', `忽略旧代次的失锁通知（gen=${generation}，当前=${vaultGeneration}，${acceptance.reason}）`);
    return;
  }
  if (sessionWriteState === 'sealed-ownership-lost') return; // 幂等

  logLine('error', `检测到运行期失去 Vault 锁所有权：${detail}（gen=${generation}）`);
  for (const action of actionsOnOwnershipLost()) {
    if (action === 'seal-writes') {
      setSessionWriteState({ type: 'ownership-lost', detail }, 'ownership-lost');
      vaultBusy = true; // 复用既有 busy 闸门：除 allowedWhileBusy 通道外全部拒绝
    } else if (action === 'mark-fault') {
      setCoreLastError('vault_ownership_lost', '已失去工作空间排他锁，本地核心已停止且写入已封禁。');
      setWorkspaceError(ownershipLostError(detail));
    } else if (action === 'stop-core') {
      // 立即停 Core；即使停机本身失败也**不**回滚封禁（fail-closed）。
      const handle = core;
      if (handle !== null) {
        try {
          setCoreLifecycle('stopping');
          const stopResult = await handle.stop(`ownership-lost:${generation}`);
          recordCoreStop(stopResult, 'ownership-lost');
          lastCoreLifecycle = stopOutcomeState(stopResult.confirmed);
        } catch (error: unknown) {
          logLine('error', `失锁后停止核心异常：${error instanceof Error ? error.message : String(error)}`);
          lastCoreLifecycle = 'error';
        } finally {
          core = null;
          corePort = null;
          syncLocalMcpDiscovery(null);
          desktopToken = null;
        }
      }
    }
  }
  installApplicationMenu();
}

/**
 * 契约 §3.3：推事件只发给**已登记可信**的 `webContentsId`。
 * 载荷只含非敏感状态（不含令牌、端口、主密钥、凭据）。
 */
function emitWorkspaceChanged(event: WorkspaceChangedEvent): void {
  const windows = BrowserWindow.getAllWindows();
  let delivered = 0;
  for (const window of windows) {
    if (window.isDestroyed()) continue;
    const contents = window.webContents;
    if (!trustedWebContents.has(contents.id)) continue;
    try {
      contents.send(IPC_EVENT_CHANNELS.workspaceChanged, event);
      delivered += 1;
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : 'unknown';
      logLine('warn', `推送 ${event.type} 事件失败：${detail}`);
    }
  }
  if (delivered === 0) {
    logLine('info', `事件 ${event.type}（generation=${event.generation}）暂无已登记窗口可送达`);
  }
}

/**
 * 读取当前 Core 生命周期状态（纯读取，不推送事件）。
 *
 * 真源是 `desktop/coreLifecycle.ts`（CORE-LIFECYCLE 交付，契约 §4）：SHELL **不重复实现**
 * 状态机与 `mapRunnerStateToLifecycle` 映射表，只消费 `CoreHandle.getLifecycleSnapshot()`（§4.4）
 * 的只读快照。`core === null`（尚无句柄 / 已回收）时回落到最近一次观测值。
 */
function currentCoreLifecycleState(): CoreLifecycleState {
  const handle = core;
  if (handle === null) return lastCoreLifecycle;
  return handle.getLifecycleSnapshot().state;
}

/** 更新观测到的 Core 生命周期状态；变化时推送 `core:state`（契约 §3.5）。 */
function setCoreLifecycle(next: CoreLifecycleState): void {
  if (next === lastCoreLifecycle) return;
  lastCoreLifecycle = next;
  emitWorkspaceChanged({ type: 'core:state', generation: vaultGeneration, state: next });
}

/**
 * 最近工作空间列表（契约 §3.2 #10 / §5.2）：只读 `AppConfig.vaults`，**不做任何路径扫描**。
 * 真源是 VAULT-WORKSPACE 的 `listRecentVaults(appConfig)`，本文件不重复实现（契约 §2）。
 */
function recentVaultEntries(): readonly RecentVaultEntry[] {
  const cfg = appConfig;
  if (cfg === null) return [];
  try {
    return listRecentVaults(cfg);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'unknown';
    logLine('warn', `读取最近工作空间失败（返回空列表）：${detail}`);
    return [];
  }
}

/** 契约 §3.5：一次性组装完整桌面状态。 */
function buildDesktopState(): DesktopState {
  return {
    runtimeMode: 'desktop',
    offlineOnly: DESKTOP_OFFLINE_ONLY,
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron ?? 'unknown',
    platform: process.platform,
    // 契约修订 R2：如实暴露密钥保护强度（不新增 IPC 通道，直接并入桌面状态）。
    keyProtection: getKeyProtectionStatus(),
    workspace: {
      initState: workspaceInitState,
      vault: vaultSession?.info ?? null,
      recent: recentVaultEntries(),
      error: workspaceError,
      // FIX-C08：结构化拒绝原因（含 VaultError 明细）+ 是否允许原路径重试。
      rejection: workspaceRejection,
      canRetry: workspaceInitState === 'error' && (workspaceRejection?.retryable ?? true),
    },
    core: {
      state: currentCoreLifecycleState(),
      readyAt: coreReadyAt,
      // DESKTOP-BOOT-003B FIX-05：字段必须**始终存在**（null 而不是 undefined）。
      // 缺字段会让渲染层 `undefined !== null` 恒真 → 顶栏永久红字（D1 的真实成因）。
      lastError: coreLastError,
      lastRecoveredError: lastRecoveredCoreError,
      instanceId: currentCoreInstanceId(),
      // FIX-C08：当前代次、进程侧退出结论、最近一次停机五项记录、锁所有权视图。
      generation: vaultSession?.generation ?? null,
      exitStatus: coreExitStatus,
      lastStop: coreLastStop,
      lockOwner: lockOwnerView,
    },
    generation: vaultGeneration,
  };
}

/** `app-config.json` 串行写盘（几何写回与「最近打开」写回不得互相覆盖，顺序确定）。 */
function queueAppConfigSave(next: AppConfig): Promise<void> {
  const task = appConfigWriteChain.then(() => saveAppConfig(userDataDir, next));
  appConfigWriteChain = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

/* ==========================================================================
 * Origin / URL 白名单工具
 * ========================================================================== */

/** 仅认 `http://127.0.0.1:<port>`（无 userinfo、无其它主机名）。 */
function isCoreUrl(rawUrl: string, port: number | null): boolean {
  if (port === null) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:') return false;
  if (parsed.hostname !== '127.0.0.1') return false;
  if (parsed.port !== String(port)) return false;
  if (parsed.username !== '' || parsed.password !== '') return false;
  return true;
}

/** 外链策略：只允许 `http:`/`https:`，明确拒绝 `file:`/`javascript:`/`data:`/`blob:`/`about:` 等。 */
function parseExternalUrl(rawUrl: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  return parsed;
}

async function openExternalUrlSafely(rawUrl: string): Promise<{ ok: boolean; reason?: string }> {
  const parsed = parseExternalUrl(rawUrl);
  if (parsed === null) {
    return { ok: false, reason: 'protocol_not_allowed' };
  }
  try {
    await shell.openExternal(parsed.toString());
    logLine('info', `已交给系统浏览器打开外链：${sanitizeUrlForLog(parsed.toString())}`);
    return { ok: true };
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'unknown';
    logLine('warn', `外链打开失败：${detail}`);
    return { ok: false, reason: 'open_failed' };
  }
}

/* ==========================================================================
 * 会话加固：CSP + 令牌注入 + 权限拒绝
 * ========================================================================== */

function configureSession(): void {
  if (sessionConfigured) return;
  sessionConfigured = true;
  const ses = session.fromPartition(SESSION_PARTITION);

  // 1) 一切权限请求（摄像头/麦克风/通知/地理位置…）默认拒绝。
  ses.setPermissionRequestHandler((_webContents, permission, callback) => {
    logLine('warn', `已拒绝渲染进程权限请求：${permission}`);
    callback(false);
  });

  // 2) 仅对本机 Core Origin 注入严格 CSP。
  //    用 `<all_urls>` 过滤 + 内部精确判定，避免端口变化或通配式 pattern 的语义差异（UNVERIFIED）。
  ses.webRequest.onHeadersReceived({ urls: ['<all_urls>'] }, (details, callback) => {
    const headers: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(details.responseHeaders ?? {})) {
      headers[name] = [...value];
    }
    if (!isCoreUrl(details.url, corePort)) {
      callback({ responseHeaders: headers });
      return;
    }
    // 严格 CSP 只加在本机 Core 响应上；不覆盖服务端已有的同名头（仍以我们的策略为准）。
    headers['Content-Security-Policy'] = [CSP_POLICY];
    callback({ responseHeaders: headers });
  });

  // 3) 桌面令牌：只注入绑定到「该 webContentsId + 本机 Core Origin」的请求头。
  ses.webRequest.onBeforeSendHeaders({ urls: ['<all_urls>'] }, (details, callback) => {
    const requestHeaders: Record<string, string> = { ...(details.requestHeaders ?? {}) };
    const webContentsId = details.webContentsId;
    const token = typeof webContentsId === 'number' ? sessionTokens.get(webContentsId) : undefined;
    if (token !== undefined && isCoreUrl(details.url, corePort) && trustedWebContents.has(webContentsId ?? -1)) {
      requestHeaders[DESKTOP_TOKEN_HEADER] = token;
    } else {
      // 绝不把令牌带给非本机 Core 的目标。
      delete requestHeaders[DESKTOP_TOKEN_HEADER];
    }
    callback({ requestHeaders });
  });
}

/* ==========================================================================
 * Vault 装配（§5.4）
 * ========================================================================== */

function vaultJsonPathOf(vaultPath: string): string {
  return path.join(vaultPath, SHINIAN_DIR_NAME, VAULT_JSON_FILE_NAME);
}

/** 目标目录已有 `vault.json` → `openVault`；否则 `createVault`（不做任何猜测性覆盖）。 */
async function openOrCreateVault(vaultPath: string): Promise<VaultInfo> {
  if (fs.existsSync(vaultJsonPathOf(vaultPath))) {
    return await openVault(vaultPath, { keyStoreDir });
  }
  return await createVault(vaultPath, { keyStoreDir, label: path.basename(vaultPath) });
}

/**
 * 激活一个**已解析**的 Vault：layout → 排他锁 → 内存主密钥 → 指纹一致性校验。
 *
 * DESKTOP-BOOT-003C FIX-C02：取锁在**打开任何业务数据库之前**完成，并带上写入授权身份
 * （`lockOwnerId` + `mainInstanceId` + `generation`）；锁的所有权从此按 `lockOwnerId` 判定，
 * 不再按 PID。锁冲突/所有者未知时，错误明细（`VaultError.detail`）必须原样带到 UI。
 */
async function activateResolvedVault(info: VaultInfo, generation: number): Promise<ActiveVaultSession> {
  // DESKTOP-BOOT-003D FIX-01：退出过程中禁止取新的写入授权。
  assertNotExiting('工作空间写入授权');
  const paths = await ensureVaultLayout(info);

  let lock: VaultLockHandle;
  try {
    lock = await acquireVaultLock(info, { mainInstanceId: MAIN_INSTANCE_ID, generation });
  } catch (error: unknown) {
    // 锁的判定结果要如实反映到状态契约：`vault_lock_owner_unknown` = 所有者未知（不可重试），
    // `vault_locked` = 明确由别的受管实例持有（也不可自动回收，但用户可关闭对方后重试）。
    const code = nativeErrorCodeOf(error);
    lockOwnerView = {
      known: code !== 'vault_lock_owner_unknown',
      lockOwnerId: null,
      mainInstanceId: null,
      generation,
      heartbeatAt: null,
    };
    workspaceRejection = rejectionFromError(error, 'vault_locked', {
      retryable: code === 'vault_locked',
    });
    throw error;
  }
  lockOwnerView = {
    known: true,
    lockOwnerId: lock.lockOwnerId,
    mainInstanceId: MAIN_INSTANCE_ID,
    generation,
    heartbeatAt: new Date().toISOString(),
  };

  /**
   * ARCH-001C：把「运行期失锁」接到停机 + 封写流程。
   *
   * 绑定到**本次取到的锁句柄**与**本次代次**：句柄一旦被替换（切换工作空间），
   * 旧句柄的事件会被 `shouldAcceptCoreMessage` 的代次检查判为陈旧并丢弃。
   */
  lock.onOwnershipLost((detail: string) => {
    void handleOwnershipLost(detail, generation).catch((error: unknown) => {
      logLine('error', `失锁处理链路异常：${error instanceof Error ? error.message : String(error)}`);
    });
  });
  setSessionWriteState({ type: 'suspend', reason: 'activating' }, `激活工作空间 gen=${generation}`);

  let masterKey: Buffer;
  try {
    masterKey = await loadVaultMasterKey(info.vaultId, keyStoreDir);
  } catch (error: unknown) {
    const released = await lock.release().catch(() => null);
    recordLockRelease(released, '主密钥加载失败后释放锁');
    throw error;
  }

  const fingerprint = computeFingerprint(masterKey);
  if (fingerprint !== info.masterKeyFingerprint) {
    masterKey.fill(0);
    const released = await lock.release().catch(() => null);
    recordLockRelease(released, '主密钥指纹不一致后释放锁');
    throw new Error(
      'vault_fingerprint_mismatch: 密钥信封与 vault.json 记录的主密钥指纹不一致，拒绝打开（fail closed）。',
    );
  }

  // 记录「最近打开」到本机配置（非敏感）。写失败不阻断启动，只记录。
  try {
    const base = appConfig ?? defaultAppConfig();
    const next = recordVaultOpened(base, info);
    appConfig = next;
    await queueAppConfigSave(next);
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'unknown';
    logLine('warn', `写入 app-config 失败（不影响本次启动）：${detail}`);
  }
  return { info, paths, lock, masterKey, lockOwnerId: lock.lockOwnerId, generation };
}

/** 001A 既有语义：目标目录已有 `vault.json` → 打开，否则创建（不做任何猜测性覆盖）。 */
async function activateVault(vaultPath: string, generation: number): Promise<ActiveVaultSession> {
  return await activateResolvedVault(await openOrCreateVault(vaultPath), generation);
}

/** 契约 §3.2 #8：**显式创建**（调用方必须已通过 `assertDirGranted()`）。 */
async function activateNewVault(
  dirPath: string,
  label: string | undefined,
  generation: number,
): Promise<ActiveVaultSession> {
  const info = await createVault(dirPath, label === undefined ? { keyStoreDir } : { keyStoreDir, label });
  return await activateResolvedVault(info, generation);
}

/** 契约 §3.2 #9：**显式打开**（调用方必须已通过 `assertDirGranted()`；不自动创建）。 */
async function activateExistingVault(dirPath: string, generation: number): Promise<ActiveVaultSession> {
  return await activateResolvedVault(await openVault(dirPath, { keyStoreDir }), generation);
}

/**
 * 释放当前 Vault 资源（锁 + 主密钥清零）。幂等。
 *
 * DESKTOP-BOOT-003C FIX-C02/C03：锁释放按 `lockOwnerId` 复核，并把**释放结论**
 * （是否真的删掉、是否仍属本所有者）如实登记，绝不假定成功。
 */
async function releaseVault(reason: string): Promise<VaultLockReleaseResult | null> {
  const current = vaultSession;
  vaultSession = null;
  if (current === null) return null;
  let result: VaultLockReleaseResult | null = null;
  try {
    result = await current.lock.release();
    logLine(
      result.released ? 'info' : 'error',
      `vault.lock 释放（${reason}）：released=${String(result.released)} ownerMatched=${String(result.ownerMatched)} — ${result.detail}`,
    );
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'unknown';
    logLine('error', `vault.lock 释放失败（${reason}）：${detail}`);
  }
  recordLockRelease(result, `释放失败（${reason}）`);
  lockOwnerView = { known: false, lockOwnerId: null, mainInstanceId: null, generation: null, heartbeatAt: null };
  try {
    current.masterKey.fill(0);
  } catch {
    // 冻结视图时忽略。
  }
  return result;
}

/**
 * 同步盘风险警告（契约 §5.3.4）：命中只警告，**不阻塞**打开。
 * 同一 vaultId 在本次会话内只提示一次（`AppConfig` 没有「已确认」字段，故不在磁盘留痕）。
 */
function warnIfSyncFolder(info: VaultInfo): void {
  let detection;
  try {
    detection = detectSyncFolder(info.vaultPath);
  } catch {
    return;
  }
  if (!detection.detected) return;
  if (syncWarnedVaultIds.has(info.vaultId)) return;
  syncWarnedVaultIds.add(info.vaultId);

  const kind = detection.kind ?? 'unknown';
  const detail = [
    `该目录看起来被网盘/云同步客户端同步（命中特征：${kind}）。`,
    '多台设备同时同步并写入活跃数据库，可能造成 SQLite 损坏或数据错乱。',
    '建议：把工作空间移到不参与同步的本地目录，或只在单台设备上打开拾念。',
    '拾念不会因此阻止你继续使用，但请自行评估风险。',
  ].join('\n');

  void showMessageBoxToMain({
      type: 'warning',
      title: '同步盘风险提示',
      message: `工作空间位于同步盘目录：${info.vaultPath}`,
      detail,
      buttons: ['我知道了'],
      noLink: true,
    })
    .catch(() => undefined);
}

/* ==========================================================================
 * Core 进程
 * ========================================================================== */

/**
 * Core 启动方案：dev 与打包走**完全不同的入口形态**（Lead 收口裁决）。
 *
 * - dev（`app.isPackaged === false`）：直接让 `utilityProcess` 经 `tsx` 加载 TypeScript 源
 *   `<repo>/src/core/desktopCoreEntry.ts`，`execArgv = ['--import', 'tsx']`。
 *   这样绕开「`dist/core` 产物里的相对导入没有 `.js` 后缀、Node ESM 无法解析」的阻塞
 *   （根工程是 `module: ESNext` + `moduleResolution: bundler`，tsc 不会补后缀）。
 * - packaged（`app.isPackaged === true`）：只认编译产物
 *   `<resources>/app.asar.unpacked/dist/core/desktopCoreEntry.js`（先试 unpacked，再试 asar 内）。
 *   该产物**当前不可用**，需 DESKTOP-001B 补打包步（NodeNext 或 esbuild bundle）。
 *
 * 两条路径都是 **fail closed**：入口不满足条件就抛错 → 主进程弹可读错误 + 写脱敏日志 +
 * 回收子进程 + 非 0 退出码，**绝不静默降级**到"假装没有 Core"。
 */
type CoreLaunchMode = 'dev-dist' | 'dev-tsx-debug' | 'packaged-dist';

interface CoreLaunchPlan {
  readonly mode: CoreLaunchMode;
  readonly entryPath: string;
  /** 仅 dev 传递；打包态不传（用产物自身，不加 loader）。 */
  readonly execArgv?: readonly string[];
}

/** 打包态缺入口时给出的可交接错误文案（DESKTOP-BOOT-003B 更新：构建步已存在，缺的是产物或清单）。 */
const PACKAGED_CORE_ENTRY_HINT = '打包态 Core 入口必须来自 `npm run build:core` 产出的 dist/core（含 core-build-manifest.json）';

function resolveCoreLaunchPlan(): CoreLaunchPlan {
  const appPath = app.getAppPath();
  // dev 态 appPath 就是仓库根；打包态无法重算源码（改为校验入口哈希 + 清单自洽）。
  const coreOutDir = path.join(appPath, 'dist', 'core');
  let devBuildFailure: { code: string; detail: string } | null = null;

  // DESKTOP-BOOT-003B FIX-02：**开发态也只认经过构建的 JS 产物**。
  //
  // 背景（REAUDIT-BOOT-003 §3.1）：`utilityProcess.fork('src/core/desktopCoreEntry.ts',
  // [], { execArgv: ['--import','tsx'] })` 在 Electron 45.5.0 / Node 24.22.3 下必然以
  // exit 1 崩溃（`ERR_MODULE_NOT_FOUND`）——Node 24 内置类型剥离把 `.ts` 当原生 ESM 解析，
  // 省略扩展名的相对导入不再被补齐。旧实现在产物缺失时会**自动回落**到这条不可靠路径，
  // 使"启动失败"看起来像随机故障，也让"用的是哪份代码"无从判定。
  //
  // 现在的口径：两条分支都必须通过 `verifyCoreBuild()`（构建清单 + 入口哈希 + 源码指纹 + ESM 自检）。
  // TS 源调试只保留显式开关 `SHINIAN_DESKTOP_ALLOW_TS_CORE=1`（非打包态），且日志按 error 级告警。
  if (!app.isPackaged) {
    // DESKTOP-BOOT-003B FIX-02：dev 也要「产物 ↔ 源码候选」一致才允许启动。
    // 判据不是"有没有同名 JS"，而是构建清单（入口哈希 + 源码指纹 + ESM 自检）。
    const verify = verifyCoreBuild({ outDir: coreOutDir, repoRoot: appPath, requireFreshSource: true });
    if (verify.ok) {
      const entryPath = path.join(coreOutDir, ...verify.manifest!.entryRelativePath.split('/'));
      logLine(
        'info',
        `Core 产物校验通过（dev）：entry=${path.relative(appPath, entryPath)} `
          + `sourceFingerprint=${verify.manifest!.sourceFingerprint.slice(0, 12)}… builtAt=${verify.manifest!.builtAt}`,
      );
      return { mode: 'dev-dist', entryPath };
    }
    // 不 ok 时不立即抛错：先看是否显式开了 tsx 调试开关（见下），否则在函数末尾统一 fail closed。
    devBuildFailure = {
      code: verify.code ?? 'core_manifest_invalid',
      detail: verify.detail ?? 'Core 产物校验未通过',
    };
  }

  if (!app.isPackaged) {
    // 显式调试开关（FIX-02）：只有产品负责人/开发者**主动**打开时才允许 tsx 跑 TS 源。
    // 默认永不回落到源码执行 —— 旧实现在缺产物时自动回落，正是审计指出的阻断项之一。
    if (process.env['SHINIAN_DESKTOP_ALLOW_TS_CORE'] === '1') {
      const entryPath = path.join(appPath, 'src', 'core', 'desktopCoreEntry.ts');
      if (!fs.existsSync(entryPath)) {
        throw new Error(`core_entry_missing（dev/tsx-debug）：找不到 Core 入口源文件 ${entryPath}`);
      }
      const tsxDir = path.join(appPath, 'node_modules', 'tsx');
      if (!fs.existsSync(tsxDir)) {
        throw new Error(
          'core_exec_arg_unsupported（dev/tsx-debug）：node_modules/tsx 不存在，无法用 tsx 运行 TS 源。',
        );
      }
      logLine(
        'error',
        '⚠ 显式调试开关 SHINIAN_DESKTOP_ALLOW_TS_CORE=1 生效：本次用 tsx 直接运行 TS 源。'
          + '该路径在 Node 24 上不可靠（ERR_MODULE_NOT_FOUND），**禁止用于验收或打包**。',
      );
      return { mode: 'dev-tsx-debug', entryPath, execArgv: ['--import', 'tsx'] };
    }
    const failure = devBuildFailure ?? { code: 'core_manifest_missing', detail: '未找到 Core 构建清单' };
    throw new Error(
      `core_build_invalid（dev，${failure.code}）：${failure.detail}。`
        + `请先执行 \`npm run build:core\`（产出 dist/core/${CORE_BUILD_MANIFEST_FILE}）。`
        + '禁止以「存在同名 JS 文件」作为可启动依据；确需用 TS 源调试时，'
        + '只能显式设置 SHINIAN_DESKTOP_ALLOW_TS_CORE=1（该模式不用于验收）。',
    );
  }

  const resourcesDir = path.dirname(appPath);
  void resourcesDir; // 保留给「打包态诊断信息」使用；FIX-02 后入口已收敛为唯一布局，不再用于候选枚举。
  // DESKTOP-BOOT-004（DS-BOOT-01）：**打包态收敛为唯一入口布局**。
  //
  // 决策依据（electron-builder.yml 现状 + BOOT-002 的 ASAR 结论）：
  //   `dist/core/**` **不再**解包，Core 产物留在 `app.asar` 内 —— 只有留在 asar 内，
  //   Node 才能沿 `dist/core/core/ → dist/core/ → dist/ → app.asar/` 正常解析到
  //   asar 内的 `node_modules/`（解包到 `app.asar.unpacked` 会让解析链断在 asar 外面，
  //   见 REAUDIT-BOOT-003 §6「UtilityProcess / Core」）。
  //
  // 因此打包态**只认** `<appPath>/dist/core/core/desktopCoreEntry.js`。
  // 原实现先查 `app.asar.unpacked/**` 再查 asar 内，存在"命中旧解包副本 → 静默用过期货"
  // 的路径；这里删除该回落，缺件即 `core_entry_missing`（fail closed，绝不静默降级）。
  const canonical = path.join(coreOutDir, 'core', 'desktopCoreEntry.js');
  // DESKTOP-BOOT-003B FIX-02：打包态不只判"文件在不在"，还要校验
  // 「入口哈希 = 清单记录」且清单自洽（ESM 自检通过），确保包内产物就是冻结候选里那份。
  const packagedVerify = verifyCoreBuild({ outDir: coreOutDir, repoRoot: null, requireFreshSource: false });
  if (!packagedVerify.ok) {
    throw new Error(
      `core_build_invalid（packaged，${String(packagedVerify.code)}）：${String(packagedVerify.detail)}。`
        + `唯一合法布局：${canonical}；构建清单：${path.join(coreOutDir, CORE_BUILD_MANIFEST_FILE)}。`
        + `${PACKAGED_CORE_ENTRY_HINT}；请在冻结候选上重新执行 \`npm run build:core\` 后再打包。`,
    );
  }
  const entryPath = path.join(coreOutDir, ...packagedVerify.manifest!.entryRelativePath.split('/'));
  logLine(
    'info',
    `Core 产物校验通过（packaged）：entry=${path.relative(appPath, entryPath)} `
      + `files=${packagedVerify.manifest!.fileCount} sourceFiles=${packagedVerify.manifest!.sourceFileCount} `
      + `sourceFingerprint=${packagedVerify.manifest!.sourceFingerprint.slice(0, 12)}… `
      + `builtAt=${packagedVerify.manifest!.builtAt}`,
  );
  return { mode: 'packaged-dist', entryPath };
}

/** 静态站点目录：打包/构建后为 `<appPath>/dist/client`；不存在则交给 CORE 不注册静态路由。 */
function resolveClientDir(): string | null {
  const candidate = path.join(app.getAppPath(), 'dist', 'client');
  // DESKTOP-BOOT-004（DS-BOOT-01）：**必须同时存在 index.html**。
  // 原实现只判目录存在；若目录在但 index 缺失（半成品构建/被清理），Core 仍会注册
  // 静态路由、装配照常开始，用户看到的是 404 空白页而没有任何诊断。这里改成缺 index 即拒绝。
  const indexPath = path.join(candidate, 'index.html');
  if (!fs.existsSync(candidate) || !fs.existsSync(indexPath)) {
    // shell-audit MAJOR M-6：保留 fail-safe 的 null 语义（不伪造目录），但必须留下可诊断的日志。
    logLine(
      'warn',
      `前端产物不完整：${fs.existsSync(candidate) ? `缺少 ${indexPath}` : `缺少目录 ${candidate}`}。`
        + 'Core 将不注册静态路由，窗口会显示空白页。请先执行 `npm run build`。',
    );
    return null;
  }
  return candidate;
}

/** 同上，但供启动编排做**硬阻断**：前端产物不完整时拒绝继续装配（缺件可诊断）。 */
function requireClientDir(): string {
  const dir = resolveClientDir();
  if (dir === null) {
    throw new Error(
      'client_assets_missing：找不到完整的前端产物（dist/client/index.html）。'
        + '桌面窗口必须加载真实构建产物，拒绝以空白页继续装配。请先执行 `npm run build`。',
    );
  }
  return dir;
}

function buildCoreRuntimeConfig(
  instanceId: string,
  token: string,
  allowPendingMigrations = false,
): DesktopCoreRuntimeConfig {
  const active = vaultSession;
  if (active === null) {
    throw new Error('vault_session_missing: 未激活任何 Vault，拒绝启动 Core。');
  }
  const appPath = app.getAppPath();
  return {
    runtimeMode: 'desktop',
    host: '127.0.0.1',
    port: 0, // 0 = Core 动态绑定浏览器可用的本机端口，经 ready 握手回报
    // DS-BOOT-01：前端产物不完整时**拒绝启动 Core**（缺 dist/client/index.html 即 fail closed）。
    clientDir: requireClientDir(),
    offlineOnly: DESKTOP_OFFLINE_ONLY,
    instanceId,
    desktopToken: token,
    database: {
      controlDbPath: active.paths.controlDb,
      tenantDbPath: active.paths.tenantDb,
      resourceDir: active.paths.attachmentsDir,
      backupDir: active.paths.backupsDir,
      migrationsDir: path.join(appPath, 'drizzle', 'migrations'),
      controlMigrationsDir: path.join(appPath, 'drizzle', 'control-migrations'),
      busyTimeoutMs: 5000,
      // DESKTOP-BOOT-003C FIX-C05：把 vault.json 路径交给 Core，供打开前门禁校验
      // Vault 版本 / schema 版本 / 主密钥指纹（门禁在打开任何 SQLite 之前执行）。
      vaultJsonPath: active.paths.vaultJson,
      ...(allowPendingMigrations ? { allowPendingMigrations: true } : {}),
    },
  };
}

/**
 * DESKTOP-BOOT-001 §09：**继承环境闸门**（prototype 首次启动的硬前置）。
 *
 * 事实依据：`coreRunner` 调 `utilityProcess.fork(entry, [], {...})` 时**没有**传 `env`，
 * 因此 Core 子进程默认继承主进程的全部环境变量；而 Core 侧有 22 个 `process.env.SHINIAN_*`
 * 读取点（含 `SHINIAN_TENANT_DB` / `SHINIAN_CONTROL_DB` / `SHINIAN_MASTER_KEY_FILE` /
 * `SHINIAN_BACKUP_DIR` / `SHINIAN_RESOURCE_DIR` / `SHINIAN_OWNER_PASSWORD` / `SHINIAN_TEST_ROOT`）。
 * 这意味着：如果开发者在一个"配好了生产环境"的 Shell 里启动桌面版，Core 可能读到指向
 * **真实数据库/真实主密钥**的环境变量 —— 与「首次启动只允许合成工作空间」直接冲突。
 *
 * 因此这里 fail closed：只要继承到这些变量就拒绝启动，要求显式清理后再运行。
 * 只影响桌面壳（Web 模式完全不经过本文件）。
 */
const INHERITED_ENV_DENYLIST: readonly string[] = [
  'SHINIAN_TENANT_DB',
  'SHINIAN_CONTROL_DB',
  'DATABASE_URL',
  'SHINIAN_MASTER_KEY_FILE',
  'SHINIAN_RESOURCE_DIR',
  'SHINIAN_BACKUP_DIR',
  'SHINIAN_OWNER_USERNAME',
  'SHINIAN_OWNER_PASSWORD',
  'SHINIAN_RESET_OWNER_PASSWORD',
  'SHINIAN_MULTI_TENANT',
  'SHINIAN_TEST_ROOT',
  'SHINIAN_TEST_INSTANCE_ID',
];

function assertNoInheritedProductionEnv(): void {
  const hit = INHERITED_ENV_DENYLIST.filter((name) => {
    const value = process.env[name];
    return typeof value === 'string' && value.length > 0;
  });
  if (hit.length === 0) return;
  throw new Error(
    `inherited_env_rejected：检测到继承的拾念配置环境变量（${hit.join(', ')}）。`
      + '桌面版启动前必须清空这些变量（它们会绕过 Vault 注入、指向真实数据库或主密钥）。'
      + ' 请在干净环境中启动：先 Remove-Item Env:SHINIAN_* 等，再运行 `npm run dev:desktop`。',
  );
}

/** 判断 Core 启动拒绝是否精确命中 `db_upgrade_not_supported`（既有库仅需前向增量迁移）。 */
function isDbUpgradeRequiredError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return text.includes('db_upgrade_not_supported');
}

/**
 * 启动 Core 并等到 `ready`（20 秒超时视为失败并回收子进程）。
 *
 * 默认 `allowPendingMigrations = false`（普通启动零快照开销）；若既有数据库仅因新版本
 * 新增前向 SQL 迁移而命中 `db_upgrade_not_supported`，则在确认试探子进程完全退出后，
 * 自动调用 `evaluateMigrationGate()` 留存升级前完整快照（含 SHA-256 与 manifest.json），
 * 随后以 `allowPendingMigrations = true` 重新启动 Core 完成受控增量升级。
 */
async function startCore(): Promise<number> {
  try {
    return await startCoreOnce(false);
  } catch (error: unknown) {
    if (!isDbUpgradeRequiredError(error) || core !== null || exitLatch) {
      throw error;
    }
    const active = vaultSession;
    if (active === null || !recheckLockOwnership(active.lock)) {
      throw new Error('vault_lock_ownership_lost：准备执行数据库升级前，本地锁所有权复核失败。');
    }
    logLine('info', '检测到新版本包含数据库增量迁移，开始执行升级前安全门禁与快照备份…');
    const decision = await evaluateMigrationGate({
      vault: active.info,
      writersConfirmedStopped: true,
      backupsDir: active.paths.backupsDir,
      migrationsRoot: path.join(app.getAppPath(), 'drizzle'),
      includeNonEmptyWalInSnapshot: true,
    });
    if (decision.action !== 'proceed' || !decision.snapshot.taken) {
      logLine(
        'error',
        `数据库升级前门禁阻止（code=${String(decision.code)}）：${decision.message}`,
      );
      throw new Error(
        `migration_gate_blocked（${String(decision.code ?? 'blocked')}）：${decision.message}`
          + (decision.recoveryPath ? `\n恢复指引：${decision.recoveryPath}` : ''),
      );
    }
    logLine(
      'info',
      `升级前快照已完成：path=${String(decision.snapshot.snapshotPath)} `
        + `sha256=${String(decision.snapshot.sha256).slice(0, 12)}…，正在应用数据库增量迁移…`,
    );
    resetCoreErrorState();
    resetStopRecords();
    setCoreLifecycle('stopped');
    return await startCoreOnce(true);
  }
}

async function startCoreOnce(allowPendingMigrations: boolean): Promise<number> {
  // DESKTOP-BOOT-003D FIX-01：退出过程中禁止再 fork 新的写入者。
  assertNotExiting('Core 启动');
  /**
   * ARCH-001C：失锁之后**永远**不允许再起 Core。
   *
   * 这里必须独立于 `recheckLockOwnership`：后者读的是磁盘锁文件，
   * 而「我们已经知道自己丢了锁」是更强的、不可被文件名欺骗的事实。
   */
  if (!isWritable(sessionWriteState) && sessionWriteState === 'sealed-ownership-lost') {
    throw new Error(
      'vault_ownership_lost_sealed：本会话已失去工作空间排他锁，禁止启动新的 Core 写入者；'
      + '请重新打开工作空间以获得新的写入授权。',
    );
  }
  assertNoInheritedProductionEnv();
  const active = vaultSession;
  if (active === null) {
    throw new Error('vault_session_missing: 未激活任何 Vault，拒绝启动 Core。');
  }
  // FIX-03：fork 之前必须复核「这份锁仍由本进程持有」。
  if (!recheckLockOwnership(active.lock)) {
    throw new Error('vault_lock_ownership_lost：本地锁所有权复核失败，拒绝启动 Core。');
  }
  const instanceId = randomUUID();
  const token = randomBytes(DESKTOP_TOKEN_BYTES).toString('hex');
  const plan = resolveCoreLaunchPlan();
  logLine(
    'info',
    `Core 启动方案：mode=${plan.mode} entry=${plan.entryPath} execArgv=${plan.execArgv === undefined ? '(none)' : plan.execArgv.join(' ')}`
      + (allowPendingMigrations ? ' allowPendingMigrations=true' : ''),
  );

  let handle: CoreHandle;
  try {
    handle = forkCore({
      coreEntryPath: plan.entryPath,
      ...(plan.execArgv === undefined ? {} : { execArgv: plan.execArgv }),
      runtimeConfig: buildCoreRuntimeConfig(instanceId, token, allowPendingMigrations),
      // DESKTOP-BOOT-003D FIX-02：**传独立副本**。Runner 只清零自己的副本，
      // Vault 会话的 Buffer 由会话在自身释放时清零；两者互不影响。
      masterKey: Buffer.from(active.masterKey),
      masterKeyFingerprint: active.info.masterKeyFingerprint,
      // DESKTOP-BOOT-003B FIX-03/FIX-05：把 Vault 代次写进 Core 生命周期快照，
      // 使「旧代次的迟到事件」与「当前实例的状态」可区分。
      vaultGeneration: active.generation,
      // DESKTOP-BOOT-003C FIX-C04：握手要能对应「哪个 Vault」。
      vaultId: active.info.vaultId,
      // DESKTOP-BOOT-003C FIX-C03：**已关闭自动重启**，因此这里不再承担「崩溃重启后端口变化」
      // 的补救职责；保留回调只用于「用户显式重启后端口变化」这一正常路径。
      onReady: (ready: CoreReady) => {
        if (corePort === ready.port) return;
        logLine('warn', `Core ready 端口变化：${String(corePort)} → ${ready.port}，重绑令牌并重载窗口`);
        corePort = ready.port;
        syncLocalMcpDiscovery(ready.port);
        destroyQuickCaptureWindow();
        const window = mainWindow;
        if (window !== null && !window.isDestroyed()) {
          bindDesktopTokenToWebContents(window);
          void window.loadURL(`http://127.0.0.1:${ready.port}/`).catch((error: unknown) => {
            const detail = error instanceof Error ? error.message : String(error);
            logLine('error', `重启后窗口重载失败：${detail}`);
          });
        }
      },
      // FIX-03：每次下发 init 前由 SHELL 复核锁所有权；失去所有权则不再发送 init。
      canSendInit: (): boolean => {
        const session = vaultSession;
        if (session === null) return false;
        if (exitLatch) return false;
        return session.lock.lockOwnerId === active.lockOwnerId && recheckLockOwnership(session.lock);
      },
      // FIX-03：失去写入授权时立刻停机（不自动恢复、不放行新的写入者）。
      onOwnershipLost: (detail: string): void => {
        logLine('error', `Core 写入授权失效：${detail}`);
        setCoreLastError('vault_lock_ownership_lost', detail);
        const handle = core;
        if (handle !== null) {
          void handle.stop('ownership-lost').then((result) => {
            recordCoreStop(result, 'ownership-lost');
            logLine(
              'error',
              `授权失效后的停机：confirmed=${String(result.confirmed)} evidence=${result.evidence} ` +
                `dbClose=${result.receipt?.dbClose ?? 'unknown'} walCheckpoint=${result.receipt?.walCheckpoint ?? 'unknown'}`,
            );
          }).catch((error: unknown) => {
            logLine('error', `授权失效后的停机失败：${error instanceof Error ? error.message : String(error)}`);
          });
        }
      },
      logger: logLine,
    });
  } catch (error: unknown) {
    // 入口缺失 / tsx 不可用 / execArgv 不被支持 —— 一律 fail closed（此处尚无子进程需要回收）。
    const detail = error instanceof Error ? error.message : String(error);
    logLine('error', `Core fork 失败（mode=${plan.mode}）：${detail}`);
    throw new Error(`core_fork_failed（mode=${plan.mode}）：${detail}`);
  }

  core = handle;
  // 令牌只保留在内存；`sessionTokens` 在窗口创建后按 webContentsId 绑定。
  desktopToken = token;

  // DESKTOP-BOOT-003C FIX-C02：fork 返回后立刻把 **Core 身份**补写进锁记录
  // （覆盖「fork 尚未返回 / Core 身份尚未持久化」这段时序缺口）。
  // 只写诊断字段，不改所有权；复核到锁已不属于本所有者时 `updateCoreBinding` 会拒绝写入。
  const corePid = handle.pid;
  active.lock.updateCoreBinding({ coreInstanceId: instanceId, corePid });

  try {
    const ready = await handle.waitForReady();
    corePort = ready.port;
    syncLocalMcpDiscovery(ready.port);
    coreExitStatus = { ...EMPTY_CORE_EXIT_STATUS };
    logLine('info', `Core 已就绪：port=${ready.port} instanceId=${ready.instanceId}`);
    return ready.port;
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'unknown';
    const upgradeProbe = !allowPendingMigrations && isDbUpgradeRequiredError(error);
    logLine(
      upgradeProbe ? 'info' : 'error',
      upgradeProbe
        ? `Core 探测到既有数据库需增量迁移（mode=${plan.mode}），即将回收探针子进程并执行升级前快照。`
        : `Core 启动失败（mode=${plan.mode}）：${detail}`,
    );
    if (!upgradeProbe) {
      setCoreLastError('core_ready_failed', `Core 未能在 ready 握手中就绪（mode=${plan.mode}）。`);
    }
    const result = await handle.stop(upgradeProbe ? 'upgrade-probe' : 'ready-failed');
    // FIX-C03：进程退出 / 退出码 / 数据库关闭 / WAL 分开登记。
    recordCoreStop(result, upgradeProbe ? 'upgrade-probe' : 'ready-failed');
    logLine(
      result.confirmed ? 'info' : 'error',
      `启动失败后停机：layer=${result.layer} evidence=${result.evidence} exitCode=${String(result.exitCode)} `
        + `dbClose=${result.receipt?.dbClose ?? 'unknown'} walCheckpoint=${result.receipt?.walCheckpoint ?? 'unknown'}`,
    );
    // DESKTOP-BOOT-003B FIX-03：**只有拿到可信退出证据才丢弃句柄**。
    // 旧实现在这里无条件 `core = null`，即使 `stop()` 返回未确认退出，SHELL 也再没有
    // 手段观察或再次回收那个僵尸子进程 —— Vault 锁随后会被错误释放。
    if (result.confirmed) {
      core = null;
      corePort = null;
      syncLocalMcpDiscovery(null);
    } else {
      logLine(
        'error',
        `启动失败后旧 Core 未确认退出（evidence=${result.evidence}，attempt=${result.attempt}）：`
          + '保留句柄与 Vault 锁，禁止启动新的写入者。',
      );
      setCoreLastError('core_stop_unconfirmed', 'Core 启动失败且未确认退出，已保留工作空间锁。');
      // 句柄保留在 `core`，`canStartWriter()` 恒 false；调用方据此进入阻断态。
      throw new Error(
        `core_ready_failed_unreclaimed（mode=${plan.mode}）：${detail}`
          + `（子进程回收确认=no，evidence=${result.evidence}）；`
          + '为避免双写，已保留工作空间锁并拒绝启动新的写入者，请按提示退出后重试。',
      );
    }
    throw new Error(
      `core_ready_failed（mode=${plan.mode}）：${detail}（子进程回收确认=yes，evidence=${result.evidence}）`,
    );
  }
}

/* ==========================================================================
 * 主窗口
 * ========================================================================== */

function preloadFilePath(): string {
  return fileURLToPath(new URL(`./${PRELOAD_FILE_NAME}`, import.meta.url));
}

/**
 * 解析窗口图标（兼容开发态与 asar 打包态；找不到或加载为空时静默回落，不阻塞窗口启动）。
 */
function resolveWindowIcon(): NativeImage | undefined {
  const appPath = app.getAppPath();
  const candidates = [
    path.join(appPath, 'dist', 'client', 'icon.png'),
    path.join(appPath, 'public', 'icon.png'),
    path.join(appPath, 'build-resources', 'icon.png'),
    path.join(appPath, 'build-resources', 'icon.ico'),
    path.join(appPath, 'build', 'icon.png'),
    path.join(appPath, 'build', 'icon.ico'),
  ];
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const img = nativeImage.createFromPath(candidate);
    if (!img.isEmpty()) return img;
  }
  return undefined;
}

/**
 * 越界纠正（任务要求：窗口大小与位置记忆）。
 *
 * 读到的几何可能来自「已拔掉的显示器」（x/y 落在任何 `workArea` 之外）或损坏配置。
 * 用 `screen.getDisplayMatching(bounds)` 找到最匹配的显示器（无匹配时 Electron 回落主显示器），
 * 把宽高夹到该显示器 `workArea` 与 `WINDOW_GEOMETRY_LIMITS` 的交集，并保证窗口至少有
 * 1/4 可见（标题栏可拖动），避免出现「窗口在屏外、用户看不到也点不到」。
 */
function clampGeometryToDisplays(bounds: Rectangle): Rectangle {
  const fallbackDisplay = screen.getPrimaryDisplay();
  const finite = (value: number): boolean => Number.isFinite(value);
  const safeBounds: Rectangle = finite(bounds.width) && finite(bounds.height) && finite(bounds.x) && finite(bounds.y)
    ? bounds
    : {
        ...DEFAULT_WINDOW_GEOMETRY,
        x: fallbackDisplay.workArea.x,
        y: fallbackDisplay.workArea.y,
      };

  let display = fallbackDisplay;
  try {
    display = screen.getDisplayMatching(safeBounds);
  } catch {
    display = fallbackDisplay;
  }
  const area = display.workArea;

  const width = Math.round(
    Math.min(
      Math.min(area.width, WINDOW_GEOMETRY_LIMITS.maxWidth),
      Math.max(Math.min(WINDOW_GEOMETRY_LIMITS.minWidth, area.width), safeBounds.width),
    ),
  );
  const height = Math.round(
    Math.min(
      Math.min(area.height, WINDOW_GEOMETRY_LIMITS.maxHeight),
      Math.max(Math.min(WINDOW_GEOMETRY_LIMITS.minHeight, area.height), safeBounds.height),
    ),
  );

  // 至少保留 1/4 窗口在 workArea 内（横向/纵向各自保证）。
  const quarterWidth = Math.round(width / 4);
  const quarterHeight = Math.round(height / 4);
  const minX = area.x - width + quarterWidth;
  const maxX = area.x + area.width - quarterWidth;
  const minY = area.y;
  const maxY = area.y + area.height - quarterHeight;

  const x = Math.round(Math.min(Math.max(safeBounds.x, minX), maxX));
  const y = Math.round(Math.min(Math.max(safeBounds.y, minY), maxY));
  return { x, y, width, height };
}

function resolveWindowGeometry(): { x?: number; y?: number; width: number; height: number } {
  const stored: { width: number; height: number; x?: number; y?: number } =
    appConfig?.window ?? DEFAULT_WINDOW_GEOMETRY;
  const width = Math.min(
    WINDOW_GEOMETRY_LIMITS.maxWidth,
    Math.max(WINDOW_GEOMETRY_LIMITS.minWidth, Math.round(stored.width)),
  );
  const height = Math.min(
    WINDOW_GEOMETRY_LIMITS.maxHeight,
    Math.max(WINDOW_GEOMETRY_LIMITS.minHeight, Math.round(stored.height)),
  );
  const withinOffset = (value: number | undefined): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= WINDOW_GEOMETRY_LIMITS.maxOffset
      ? Math.round(value)
      : undefined;
  const x = withinOffset(stored.x);
  const y = withinOffset(stored.y);
  if (x === undefined || y === undefined) {
    // 没有可信位置：交给系统居中（不伪造坐标）。
    return { width, height };
  }
  const corrected = clampGeometryToDisplays({ x, y, width, height });
  return { x: corrected.x, y: corrected.y, width: corrected.width, height: corrected.height };
}

/**
 * 把窗口当前几何写回 `AppConfig.window`（非敏感本机配置，契约 §5.1 第 [6] 层）。
 * 用 `getNormalBounds()`：最大化/全屏时拿到的是「还原后」的几何，正是下次普通窗口该用的尺寸。
 */
function persistWindowGeometry(window: BrowserWindow): void {
  if (window.isDestroyed()) return;
  try {
    const clamped = clampGeometryToDisplays(window.getNormalBounds());
    const base = appConfig ?? defaultAppConfig();
    const next: AppConfig = {
      ...base,
      window: { width: clamped.width, height: clamped.height, x: clamped.x, y: clamped.y },
    };
    appConfig = next;
    void queueAppConfigSave(next).catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : 'unknown';
      logLine('warn', `写回窗口几何失败（不影响运行）：${detail}`);
    });
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'unknown';
    logLine('warn', `读取窗口几何失败（不影响运行）：${detail}`);
  }
}

/** 防抖写回：拖拽/缩放期间不落盘，停手 800ms 后写一次。 */
function scheduleGeometryPersist(window: BrowserWindow): void {
  if (geometrySaveTimer !== null) {
    clearTimeout(geometrySaveTimer);
  }
  geometrySaveTimer = setTimeout(() => {
    geometrySaveTimer = null;
    persistWindowGeometry(window);
  }, WINDOW_GEOMETRY_SAVE_DEBOUNCE_MS);
}

/** 立即写回（窗口关闭 / 停机前，必须仍在 `close` 阶段调用，`closed` 之后取不到几何）。 */
function flushWindowGeometry(window: BrowserWindow | null): void {
  if (geometrySaveTimer !== null) {
    clearTimeout(geometrySaveTimer);
    geometrySaveTimer = null;
  }
  if (window !== null && !window.isDestroyed()) persistWindowGeometry(window);
}

function hardenWebContents(window: BrowserWindow): void {
  const wc = window.webContents;

  // 一律 deny：任何 window.open / target=_blank 都不会在应用内开新窗口；
  // 仅 `http:`/`https:` 经校验后交给系统浏览器。
  wc.setWindowOpenHandler((details) => {
    void openExternalUrlSafely(details.url);
    return { action: 'deny' };
  });

  wc.on('will-navigate', (event, url) => {
    if (!isCoreUrl(url, corePort)) {
      event.preventDefault();
      logLine('warn', `已拦截导航（非本机 Core Origin）：${sanitizeUrlForLog(url)}`);
    }
  });

  wc.on('will-redirect', (event, url) => {
    if (!isCoreUrl(url, corePort)) {
      event.preventDefault();
      logLine('warn', `已拦截重定向（非本机 Core Origin）：${sanitizeUrlForLog(url)}`);
    }
  });

  wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL) => {
    logLine('error', `页面加载失败 code=${errorCode} ${errorDescription} url=${sanitizeUrlForLog(validatedURL)}`);
  });

  wc.on('render-process-gone', (_event, details) => {
    logLine('error', `渲染进程已退出：reason=${details.reason}`);
  });
}

/** DESKTOP-BOOT-002：最小欢迎窗口的显式开关（**开发态 + 显式参数**双条件，缺一不成立）。 */
const BOOT_PROBE_ARG = '--boot-probe';
function isBootProbeMode(): boolean {
  return app.isPackaged === false && process.argv.includes(BOOT_PROBE_ARG);
}

/**
 * DESKTOP-BOOT-002 §09：**最小欢迎窗口（boot probe）**。
 *
 * 目的：在**不启动 Core、不打开任何数据库、不读取 app-config、不接触任何 Vault** 的前提下，
 * 验证「Electron 主进程 + 窗口 + 会话安全基线」这一层是真的能跑起来的。
 *
 * 为什么需要它：正常启动路径是 `planStartupVault()` → `activateInitialVault()` →
 * `startCore()` → `createMainWindow(port)`，**窗口依赖 Core 端口**；启动失败时也不建窗。
 * 因此"只开窗口、不起 Core"在现有实现里没有天然入口 —— 这个函数就是那个入口，且被三重封条限制：
 *   1. 仅在 `!app.isPackaged`（开发态）生效；
 *   2. 必须显式传 `--boot-probe` 参数；
 *   3. `bootstrap()` 里在 `loadAppConfig()` 之前就 return（不会读用户配置/最近工作空间）。
 *
 * 窗口侧同样按最严口径配置：内存 session（无 `persist:` 前缀，不落盘）、不加载 preload
 * （不暴露任何 IPC）、拒绝一切权限请求、拒绝窗口打开与站内导航、只渲染内联 data: 页面。
 */
async function runBootProbeWindow(): Promise<void> {
  const versions = {
    electron: process.versions.electron,
    node: process.versions.node,
    napi: process.versions.napi,
    modules: process.versions.modules,
    chrome: process.versions.chrome,
    arch: process.arch,
  };
  logLine('info', `boot-probe：启动最小窗口（${JSON.stringify(versions)}）`);
  logLine('info', `boot-probe：userData=${app.getPath('userData')} appPath=${app.getAppPath()}`);
  logLine('info', 'boot-probe：不启动 Core、不打开数据库、不读取 app-config、不接触任何 Vault');

  const windowIcon = resolveWindowIcon();
  const window = new BrowserWindow({
    width: 960,
    height: 640,
    show: false,
    backgroundColor: '#0b1220',
    title: '拾念 SHINIAN · BOOT-002 最小窗口',
    ...(windowIcon ? { icon: windowIcon } : {}),
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      // 内存会话：不带 `persist:` 前缀 → 不写入磁盘
      partition: 'boot-probe',
      // 刻意不挂 preload：本窗口不暴露任何 IPC 能力
    },
  });

  window.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (event) => {
    event.preventDefault();
  });
  window.webContents.on('render-process-gone', (_event, details) => {
    logLine('error', `boot-probe 渲染进程退出：${details.reason}`);
  });

  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>拾念 SHINIAN · BOOT-002</title>
<style>
  html,body{margin:0;height:100%;background:#0b1220;color:#e6edf6;
    font-family:"Segoe UI","Microsoft YaHei UI",system-ui,sans-serif}
  .wrap{height:100%;display:flex;flex-direction:column;justify-content:center;align-items:center;gap:14px;padding:0 40px}
  h1{margin:0;font-size:30px;letter-spacing:.06em}
  .sub{color:#8aa0bb;font-size:14px}
  .card{border:1px solid #24344d;background:#111c2e;border-radius:12px;padding:18px 22px;min-width:520px}
  table{border-collapse:collapse;font-size:13px;width:100%}
  td{padding:5px 0;border-bottom:1px dashed #1d2b41;color:#c9d6e6}
  td:first-child{color:#7f93ab;width:150px}
  .ok{color:#54d1a4;font-weight:600}
  .note{margin-top:10px;font-size:12px;color:#6f8299;line-height:1.7}
</style></head><body><div class="wrap">
  <h1>拾念 SHINIAN</h1>
  <div class="sub">BOOT-002 · 最小桌面窗口（未启动业务 Core）</div>
  <div class="card"><table>
    <tr><td>Electron</td><td>${versions.electron}</td></tr>
    <tr><td>Node.js</td><td>${versions.node}</td></tr>
    <tr><td>N-API</td><td>${versions.napi}</td></tr>
    <tr><td>ABI (modules)</td><td>${versions.modules}</td></tr>
    <tr><td>Chromium</td><td>${versions.chrome}</td></tr>
    <tr><td>架构</td><td>${versions.arch}</td></tr>
    <tr><td>窗口渲染</td><td class="ok">OK</td></tr>
  </table>
  <div class="note">本窗口：不启动 Core · 不打开数据库 · 不读取工作空间列表 · 无 preload / 无 IPC ·
  拒绝权限请求 · 拒绝导航与弹窗 · 使用内存会话（不落盘）。</div>
  </div>
</div></body></html>`;

  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
  window.show();
  logLine('info', 'boot-probe：窗口已显示（等待关闭）');

  // 证据固化：从渲染进程自身抓图（不依赖桌面截屏，RDP/无交互会话下同样有效）。
  // 存到 **userData**（本轮已被 --user-data-dir 指向隔离目录），绝不写进仓库。
  setTimeout(() => {
    void window.webContents
      .capturePage()
      .then(async (image) => {
        const shotPath = path.join(app.getPath('userData'), 'boot-probe-window.png');
        await fs.promises.writeFile(shotPath, image.toPNG());
        const size = image.getSize();
        logLine('info', `boot-probe：窗口截图已保存 ${shotPath}（${size.width}x${size.height}）`);
      })
      .catch((error: unknown) => {
        logLine('error', `boot-probe：窗口截图失败 ${String(error)}`);
      });
  }, 1200);

  window.once('closed', () => {
    logLine('info', 'boot-probe：窗口已关闭，退出主进程');
    app.quit();
  });
}

/**
 * 把「窗口的 webContentsId」与「当前桌面令牌」绑定（仅内存）。
 * 换 Vault 会轮换令牌，必须对既有窗口重新绑定，否则该窗口会因缺少令牌被 CORE 一律 401。
 */
function bindDesktopTokenToWebContents(window: BrowserWindow): void {
  const webContentsId = window.webContents.id;
  trustedWebContents.add(webContentsId);
  const token = desktopToken;
  if (token !== null) {
    sessionTokens.set(webContentsId, token);
  }
}

/** 销毁全局速记浮窗并清理其内存令牌绑定。 */
function destroyQuickCaptureWindow(): void {
  const win = quickCaptureWindow;
  quickCaptureWindow = null;
  if (!win || win.isDestroyed()) return;
  const wcId = win.webContents.id;
  trustedWebContents.delete(wcId);
  sessionTokens.delete(wcId);
  try {
    win.destroy();
  } catch {
    /* ignore */
  }
}

/** 将速记浮窗定位到当前鼠标所在显示器工作区水平居中偏上（Spotlight 黄金视觉位）。 */
function positionQuickCaptureWindow(win: BrowserWindow): void {
  try {
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    const area = display.workArea;
    const [w] = win.getSize();
    const x = Math.round(area.x + (area.width - w) / 2);
    const y = Math.round(area.y + Math.max(48, Math.min(180, area.height * 0.2)));
    win.setPosition(x, y, false);
  } catch {
    win.center();
  }
}

async function protectQuickCaptureBeforeReload(): Promise<void> {
  const message = await checkQuickCaptureBeforeReload(quickCaptureWindow, mainWindow, corePort);
  assertNotExiting('检查速记草稿');
  if (message) throw new IpcRejection('ipc_unsupported_in_state', message);
}

let checkingQuit = false;
async function requestUserQuit(): Promise<void> {
  if (checkingQuit || exitLatch || shuttingDown) return;
  checkingQuit = true;
  try {
    const accepted = await confirmQuickCaptureQuit(quickCaptureWindow, mainWindow, corePort,
      (owner, options) => owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options));
    if (!accepted) return;
    explicitQuitRequested = true;
    app.quit();
  } catch {
    logLine('warn', '未能确认速记草稿状态，已取消本次退出。');
  } finally {
    checkingQuit = false;
  }
}

/** 呼出或切换「系统级速记浮窗」（加载 /quick-capture，1 秒随手记念头/存链接）。 */
function toggleQuickCaptureWindow(forceShow = false): void {
  if (exitLatch || shuttingDown || insideWorkspaceOp || vaultBusy || checkingQuit) return;
  const port = corePort;
  if (port === null) {
    focusMainWindow();
    return;
  }

  if (quickCaptureWindow !== null && !quickCaptureWindow.isDestroyed()) {
    if (quickCaptureWindow.isVisible() && !forceShow) {
      quickCaptureWindow.hide();
      return;
    }
    bindDesktopTokenToWebContents(quickCaptureWindow);
    positionQuickCaptureWindow(quickCaptureWindow);
    quickCaptureWindow.show();
    quickCaptureWindow.focus();
    return;
  }

  const windowIcon = resolveWindowIcon();
  const win = new BrowserWindow({
    width: 580,
    height: 336,
    minWidth: 460,
    minHeight: 260,
    show: false,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: true,
    minimizable: false,
    maximizable: false,
    backgroundColor: resolveInitialWindowBg(),
    title: '拾念 · 速记',
    ...(windowIcon ? { icon: windowIcon } : {}),
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      preload: preloadFilePath(),
      partition: SESSION_PARTITION,
      devTools: !app.isPackaged,
      spellcheck: false,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
    },
  });

  quickCaptureWindow = win;
  const wcId = win.webContents.id;
  bindDesktopTokenToWebContents(win);
  hardenWebContents(win);

  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    positionQuickCaptureWindow(win);
    win.show();
    win.focus();
  });

  // 渲染页直接 window.close() 可能跳过 BrowserWindow 的 close 事件并销毁草稿。
  // 浮窗仅允许收起或回到已有的主窗口，拦下这两个同源导航，保留输入框和进行中的保存。
  const origin = `http://127.0.0.1:${port}`;
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (win !== quickCaptureWindow || exitLatch || shuttingDown || corePort !== port) return;
    if (url === `${origin}/quick-capture?dismiss=1`) {
      win.hide();
    } else if (url === `${origin}/`) {
      win.hide();
      focusMainWindow();
    }
  });

  // 系统关闭操作在正常使用时只隐藏浮窗，停机或主窗口已关时正常销毁。
  win.on('close', (event) => {
    if (!exitLatch && !shuttingDown && mainWindow !== null && !mainWindow.isDestroyed()) {
      event.preventDefault();
      win.hide();
    }
  });

  win.on('closed', () => {
    trustedWebContents.delete(wcId);
    sessionTokens.delete(wcId);
    if (quickCaptureWindow === win) quickCaptureWindow = null;
  });

  void win.loadURL(`${origin}/quick-capture?floating=1`).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : 'unknown';
    logLine('warn', `速记浮窗加载失败：${detail}`);
  });
}

/** 幂等注册系统级全局速记快捷键（Alt+Shift+N 与备用 CommandOrControl+Shift+Space）。 */
function registerQuickCaptureShortcuts(): void {
  if (registeredQuickCaptureShortcuts.length > 0 || exitLatch || shuttingDown) return;
  const candidates = ['Alt+Shift+N', 'CommandOrControl+Shift+Space'];
  const bound: string[] = [];
  for (const accelerator of candidates) {
    try {
      const ok = globalShortcut.register(accelerator, () => {
        toggleQuickCaptureWindow(false);
      });
      if (ok) bound.push(accelerator);
    } catch {
      /* 忽略被系统或其他应用占用的快捷键 */
    }
  }
  registeredQuickCaptureShortcuts = bound;
  if (bound.length > 0) {
    logLine('info', `系统级全局速记快捷键已注册：${bound.join(' / ')}`);
  } else {
    logLine('warn', '未能注册系统级全局速记快捷键（可能与其他应用冲突），仍可通过菜单「应用 → 速记浮窗」打开。');
  }
}

function unregisterQuickCaptureShortcuts(): void {
  if (registeredQuickCaptureShortcuts.length === 0) return;
  try {
    globalShortcut.unregisterAll();
  } catch {
    /* ignore */
  }
  registeredQuickCaptureShortcuts = [];
}

/** 根据当前系统明暗偏好决定窗口创建首帧底色，彻底消除浅色主题冷启动黑闪。 */
function resolveInitialWindowBg(): string {
  try {
    return nativeTheme.shouldUseDarkColors ? '#191a1e' : '#faf9f5';
  } catch {
    return '#faf9f5';
  }
}

/** 生成 32x32 圆角深海蓝矢量位图作为系统托盘兜底图标（零外部图片依赖，永不为空）。 */
function buildFallbackTrayIcon() {
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const idx = (y * size + x) * 4;
      const dx = Math.max(0, Math.abs(x - 15.5) - 9.5);
      const dy = Math.max(0, Math.abs(y - 15.5) - 9.5);
      const dist = Math.hypot(dx, dy);
      if (dist > 4.5) {
        buf[idx + 3] = 0;
        continue;
      }
      // 中心亮白印章点缀（简约「拾」横竖骨架）
      const isGlyph =
        (x >= 14 && x <= 17 && y >= 8 && y <= 23) ||
        (y >= 13 && y <= 16 && x >= 9 && x <= 22) ||
        (x >= 11 && x <= 20 && y >= 20 && y <= 22);
      if (isGlyph) {
        buf[idx] = 250;     // B
        buf[idx + 1] = 248; // G
        buf[idx + 2] = 245; // R
        buf[idx + 3] = 255; // A
      } else {
        buf[idx] = 132;     // B (#2B5B84)
        buf[idx + 1] = 91;  // G
        buf[idx + 2] = 43;  // R
        buf[idx + 3] = dist > 3.5 ? Math.round((4.5 - dist) * 255) : 255;
      }
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size });
}

/** 幂等挂载系统托盘常驻图标与右键快捷菜单。 */
function ensureSystemTray(): void {
  if (systemTray !== null || exitLatch || shuttingDown) return;
  try {
    const baseIcon = resolveWindowIcon();
    const trayIcon =
      baseIcon && !baseIcon.isEmpty()
        ? baseIcon.resize({ width: 16, height: 16 })
        : buildFallbackTrayIcon();
    const tray = new Tray(trayIcon);
    tray.setToolTip('拾念 SHINIAN · 按 Alt+Shift+N 随时速记');
    const contextMenu = Menu.buildFromTemplate([
      {
        label: '打开拾念主窗口',
        click: () => {
          focusMainWindow();
        },
      },
      {
        label: '速记浮窗 (Alt+Shift+N)',
        click: () => {
          toggleQuickCaptureWindow(true);
        },
      },
      { type: 'separator' },
      {
        label: '退出拾念',
        click: () => void requestUserQuit(),
      },
    ]);
    tray.setContextMenu(contextMenu);
    tray.on('click', () => {
      focusMainWindow();
    });
    tray.on('double-click', () => {
      focusMainWindow();
    });
    systemTray = tray;
    logLine('info', '系统托盘常驻已启用（点击主窗口关闭将退入托盘后台守护）。');
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'unknown';
    logLine('warn', `系统托盘初始化失败（关闭窗口时走退出检查）：${detail}`);
    systemTray = null;
  }
}

function destroySystemTray(): void {
  if (systemTray === null) return;
  try {
    systemTray.destroy();
  } catch {
    /* ignore */
  }
  systemTray = null;
}

function createMainWindow(port: number): BrowserWindow {
  const geometry = resolveWindowGeometry();
  const windowIcon = resolveWindowIcon();
  const options = {
    width: geometry.width,
    height: geometry.height,
    ...(geometry.x === undefined ? {} : { x: geometry.x }),
    ...(geometry.y === undefined ? {} : { y: geometry.y }),
    minWidth: WINDOW_GEOMETRY_LIMITS.minWidth,
    minHeight: WINDOW_GEOMETRY_LIMITS.minHeight,
    show: false,
    backgroundColor: resolveInitialWindowBg(),
    title: '拾念 SHINIAN',
    ...(windowIcon ? { icon: windowIcon } : {}),
    // 现代原生沉浸式外观：默认隐藏传统白灰菜单栏（按 Alt 键仍可随时呼出完整菜单）。
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      preload: preloadFilePath(),
      partition: SESSION_PARTITION,
      devTools: !app.isPackaged,
      spellcheck: false,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      webviewTag: false,
    },
  };

  const window = new BrowserWindow(options);
  window.setMenuBarVisibility(false);
  mainWindow = window;

  // 只信任主窗口的 webContents，并把桌面令牌绑定到它的 id（仅内存）。
  bindDesktopTokenToWebContents(window);
  // 关闭后 webContents 已销毁，先记下 id 供清理使用。
  const windowWebContentsId = window.webContents.id;

  hardenWebContents(window);

  window.once('ready-to-show', () => {
    window.show();
    if (pendingFocusOnReady) {
      pendingFocusOnReady = false;
      focusMainWindow();
    }
    const active = vaultSession;
    if (active !== null) warnIfSyncFolder(active.info);
  });

  // 窗口大小与位置记忆（任务要求）：移动/缩放/最大化切换都防抖写回 `AppConfig.window`。
  const persistGeometry = (): void => {
    scheduleGeometryPersist(window);
  };
  window.on('resize', persistGeometry);
  window.on('move', persistGeometry);
  window.on('maximize', persistGeometry);
  window.on('unmaximize', persistGeometry);
  window.on('enter-full-screen', persistGeometry);
  window.on('leave-full-screen', persistGeometry);
  // `close` 阶段窗口仍可取几何；`closed` 之后不行，所以在这里同步 flush。
  // 当系统托盘可用且非用户显式退出时，点击右上角 × 平滑退入托盘后台待命（随时 Alt+Shift+N 秒开速记）。
  window.on('close', (event) => {
    flushWindowGeometry(window);
    if (!explicitQuitRequested && !exitLatch && !shuttingDown) {
      event.preventDefault();
      if (systemTray === null) {
        void requestUserQuit();
        return;
      }
      window.hide();
      if (!trayNotifiedOnce) {
        trayNotifiedOnce = true;
        logLine('info', '主窗口已最小化至系统托盘常驻（按 Alt+Shift+N 可随时呼出速记浮窗；右键托盘可彻底退出）。');
      }
    }
  });

  window.on('closed', () => {
    trustedWebContents.delete(windowWebContentsId);
    sessionTokens.delete(windowWebContentsId);
    if (mainWindow === window) {
      mainWindow = null;
      // 主窗口真正销毁时同步销毁隐藏的速记浮窗，确保 window-all-closed 正常触发并优雅释锁
      destroyQuickCaptureWindow();
    }
  });

  ensureSystemTray();
  registerQuickCaptureShortcuts();

  void window.loadURL(`http://127.0.0.1:${port}/`).catch((error: unknown) => {
    const detail = error instanceof Error ? error.message : 'unknown';
    logLine('error', `主窗口加载失败：${detail}`);
  });

  return window;
}

function focusMainWindow(): void {
  if (mainWindow === null || mainWindow.isDestroyed()) {
    pendingFocusOnReady = true;
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  if (typeof mainWindow.moveTop === 'function') mainWindow.moveTop();
  // Windows 前台窗口防抢焦点保护：短暂置顶再立刻恢复，确保双击已运行程序时可靠浮到最前。
  if (process.platform === 'win32' && !mainWindow.isAlwaysOnTop()) {
    mainWindow.setAlwaysOnTop(true);
    mainWindow.setAlwaysOnTop(false);
  }
  mainWindow.focus();
}

/* ==========================================================================
 * 原生菜单（任务要求 §9）
 * ==========================================================================
 * 纪律：菜单动作**只复用本文件已实现的能力**（原生目录对话框 / 工作空间切换编排 /
 * 停机离线备份 / 只读状态），不引入新的渲染能力、不做远程导航、不申请系统权限。
 * 未加「文档外链」菜单项：项目目前没有权威外部文档 URL，凭空编一个地址属于越界，
 * 相关事项已在交付汇报登记（由 Lead 决定是否提供正式文档地址）。
 */

/** 菜单触发的「切换/打开工作空间」：与 IPC 路径共用同一套编排、代次与安全校验。 */
async function menuOpenWorkspace(vaultPath: string, mode: VaultOpenMode): Promise<void> {
  if (vaultBusy) {
    logLine('warn', '菜单操作被忽略：工作空间正在切换。');
    return;
  }
  try {
    await switchVaultToPath(vaultPath, { mode });
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'unknown';
    logLine('error', `菜单操作切换工作空间失败：${detail}`);
  }
}

async function showAboutDialog(): Promise<void> {
  const state = buildDesktopState();
  const vault = state.workspace.vault;
  const installModeLabel = runtimePaths?.mode === 'portable-install-dir'
    ? `一体式安装目录（${runtimePaths.installRoot}）`
    : runtimePaths?.mode === 'fallback-user-data'
      ? `系统数据目录回退（${userDataDir}）`
      : `用户数据目录（${userDataDir}）`;
  await showMessageBoxToMain({
    type: 'info',
    title: '关于拾念 SHINIAN',
    message: `拾念 SHINIAN ${state.appVersion}`,
    detail: [
      `Electron：${state.electronVersion}`,
      `平台：${state.platform}`,
      `运行模式：${state.runtimeMode}（离线优先：${state.offlineOnly ? '是' : '否'}）`,
      `目录模式：${installModeLabel}`,
      `数据目录：${vault === null ? '未打开' : vault.vaultPath}`,
      `Vault 生命周期代次：${state.generation}`,
      `日志：${logFilePath}`,
    ].join('\n'),
    buttons: ['关闭'],
    noLink: true,
  });
}

async function showOfflineNotice(): Promise<void> {
  await showMessageBoxToMain({
    type: 'info',
    title: '离线与隐私说明',
    message: DESKTOP_OFFLINE_ONLY ? '拾念桌面版当前处于强制离线模式' : '拾念桌面版默认本地优先运行',
    detail: [
      DESKTOP_OFFLINE_ONLY
        ? '· 当前已启用 SHINIAN_OFFLINE_ONLY=1，禁止访问任何远程模型或外部服务。'
        : '· 未配置 AI 模型时，拾念完全在本地离线运行，不向任何外部服务发送数据；配置模型后仅在你主动触发时向你配置的模型地址发起请求。',
      '· 主密钥只存在于主进程内存与系统密钥信封中：不进入渲染进程、不写日志、不进命令行参数。',
      '· 数据默认保存在安装目录内的 data 文件夹中；请勿让多台设备通过同步盘同时写入同一数据库。',
    ].join('\n'),
    buttons: ['我知道了'],
    noLink: true,
  });
}

async function showLogLocation(): Promise<void> {
  await showMessageBoxToMain({
    type: 'info',
    title: '日志位置',
    message: '桌面主进程日志（已脱敏，不含密钥与令牌）',
    detail: logFilePath,
    buttons: ['关闭'],
    noLink: true,
  });
}

/** 菜单里的停机备份：复用 `runOfflineBackup()`，把结构化结果如实展示（绝不假装成功）。 */
async function runOfflineBackupFromMenu(): Promise<void> {
  let message: string;
  let detail: string;
  try {
    const result = await runOfflineBackup();
    const lines = [
      `退出码：${result.exitCode}`,
      `备份包：${result.bundlePath === null ? '无' : result.bundlePath}`,
      `manifest SHA-256：${result.manifestSha256 ?? '无'}`,
    ];
    if (result.mode !== undefined) lines.push(`模式：${result.mode}`);
    if (result.stderrTail.length > 0) lines.push(`错误输出（尾部）：\n${result.stderrTail}`);
    message = result.ok ? '停机备份已完成' : '停机备份未完成';
    detail = lines.join('\n');
  } catch (error: unknown) {
    message = '停机备份未执行';
    detail = error instanceof Error ? error.message : 'unknown';
  }
  await showMessageBoxToMain({
    type: 'info',
    title: '停机离线备份',
    message,
    detail,
    buttons: ['关闭'],
    noLink: true,
  });
}

/** 在系统文件管理器中打开本地文件夹（仅用于用户已打开的数据目录或安装目录）。 */
async function openLocalDirectory(dirPath: string, label: string): Promise<void> {
  try {
    const errText = await shell.openPath(dirPath);
    if (errText.length > 0) {
      logLine('warn', `打开${label}失败：${errText}`);
    }
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : 'unknown';
    logLine('warn', `打开${label}失败：${detail}`);
  }
}

/**
 * 菜单选择目录时的友好预处理：
 * 若用户选择了一个非空普通文件夹（既非空目录也非已有 Vault），提供「自动在此新建 ShinianData 子文件夹」
 * 的一步确认，免去手工去资源管理器里新建空文件夹的麻烦。
 */
async function resolveChosenWorkspaceTarget(chosen: string): Promise<{ path: string; mode: VaultOpenMode } | null> {
  let probe: VaultDirectoryProbe;
  try {
    probe = probeVaultDirectory(chosen);
  } catch {
    return { path: chosen, mode: 'auto' };
  }
  if (probe.kind === 'existing-vault') return { path: chosen, mode: 'open' };
  if (probe.kind === 'absent' || probe.kind === 'empty') return { path: chosen, mode: 'create' };
  if (probe.kind === 'incompatible-newer') {
    await warnIncompatibleNewer(chosen, probe);
    return null;
  }

  // foreign-dir：非空目录，引导自动创建子文件夹 `ShinianData`
  const subDir = path.join(chosen, 'ShinianData');
  const answer = await showMessageBoxToMain({
    type: 'question',
    title: '在所选目录中新建数据文件夹',
    message: '所选目录中已有其他文件',
    detail: [
      `所选目录：${chosen}`,
      '',
      `为避免与现有文件混淆，可以在其中自动建立子文件夹：`,
      subDir,
      '',
      '是否在该子文件夹中初始化并切换过去？',
    ].join('\n'),
    buttons: ['建立 ShinianData 并使用', '取消'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (answer.response !== 0) return null;
  grantApprovedDir(subDir);
  return { path: subDir, mode: 'auto' };
}

/** 安装最小原生菜单：应用 / 工作空间 / 帮助（动作全部复用既有能力）。 */
function installApplicationMenu(): void {
  // ARCH-001C：菜单构建已抽到 desktop/window/applicationMenu.ts（纯模板 + deps 注入）。
  installApplicationMenuImpl({
    shuttingDown,
    vaultBusy,
    vaultSession,
    runtimePaths,
    recentVaultEntries,
    menuOpenWorkspace,
    openLocalDirectory,
    showLogLocation,
    promptVaultDirectory,
    resolveChosenWorkspaceTarget,
    runOfflineBackupFromMenu,
    showOfflineNotice,
    toggleQuickCaptureWindow,
    showAboutDialog,
    logLine,
    requestQuit: () => void requestUserQuit(),
  });
}

/* ==========================================================================
 * IPC（11 个 invoke 通道 + 1 个推事件，全部经守卫包装）
 * ========================================================================== */

async function promptVaultDirectory(): Promise<string | null> {
  const result = await showOpenDialogToMain({
    title: '选择工作空间目录（可在其中新建空文件夹）',
    buttonLabel: '使用此目录',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const chosen = path.resolve(result.filePaths[0]);
  // 契约 §3.4 来源 A：原生对话框返回过的目录 → 登记进授予表（仅内存，不落盘、不入日志）。
  grantApprovedDir(chosen);
  return chosen;
}

async function hashFileSha256(filePath: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => {
      hash.update(chunk);
    });
    stream.on('error', (error) => {
      reject(error);
    });
    stream.on('end', () => {
      resolve(hash.digest('hex'));
    });
  });
}

async function pickPdfFile(): Promise<{ path: string; name: string; size: number; sha256: string } | null> {
  const result = await showOpenDialogToMain({
    title: '选择要导入的 PDF',
    properties: ['openFile'],
    filters: [{ name: 'PDF', extensions: ['pdf'] }],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const filePath = path.resolve(result.filePaths[0]);
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile()) return null;
  const sha256 = await hashFileSha256(filePath);
  return { path: filePath, name: path.basename(filePath), size: stat.size, sha256 };
}

interface OfflineBackupResult {
  readonly ok: boolean;
  readonly bundlePath: string | null;
  readonly manifestSha256: string | null;
  readonly exitCode: number;
  readonly stderrTail: string;
  readonly mode?: 'builtin-offline' | 'dev-cli' | 'packaged-unavailable';
  readonly fileCount?: number;
  readonly attachmentCount?: number;
  readonly totalBytes?: number;
}

interface OfflineRestoreResult {
  readonly ok: boolean;
  readonly restoredFrom: string | null;
  readonly safetyBackupPath: string | null;
  readonly restoredFiles: number;
  readonly restoredAttachments: number;
  readonly manifestSha256: string | null;
  readonly code: string | null;
  readonly message: string;
}

interface RecoveryKeyExportResult {
  readonly saved: boolean;
  readonly canceled: boolean;
  readonly filePath: string | null;
  readonly vaultId: string | null;
  readonly masterKeyFingerprint: string | null;
  readonly createdAt: string | null;
  readonly message: string;
}

interface RecoveryKeyImportResult {
  readonly imported: boolean;
  readonly canceled: boolean;
  readonly vaultId: string | null;
  readonly masterKeyFingerprint: string | null;
  readonly backend: 'safeStorage' | 'passphrase' | null;
  readonly matchesActiveVault: boolean;
  readonly message: string;
}

/**
 * 停机维护窗口编排（停机备份 / 停机恢复共用）：
 *  1. 串行互斥并置位 `vaultBusy`；
 *  2. 复核 Vault 排他锁所有权（维护期间**绝不释放锁**，防止外部进程趁机写入）；
 *  3. 停止 Core 子进程并等待可信退出回执（未确认退出绝不继续执行）；
 *  4. 执行停机任务；
 *  5. 无论成功与否，均在 `finally` 中安全重启 Core 并重绑令牌；若端口变更或要求强制刷新，
 *     延迟 180ms（确保当前 IPC 响应已抵达渲染进程）后平滑重载窗口到新端口并保留当前路由。
 */
async function withStoppedCoreForMaintenance<T>(
  reason: string,
  options: {
    readonly forceReloadAfter?: boolean;
    /**
     * 本次维护是否**动过数据库内容**（备份为 false，恢复为 true）。
     * 用于把任务结果归一成四态：未写入的失败是安全失败，写入后的失败才可能不可回滚。
     */
    readonly wroteData?: boolean;
  },
  task: (active: ActiveVaultSession, stopReceipt: OfflineBackupStopReceiptSummary | null) => Promise<T> | T,
): Promise<T> {
  return await runWorkspaceExclusive(reason, async () => {
    assertNotExiting(reason);
    await protectQuickCaptureBeforeReload();
    const active = vaultSession;
    if (active === null) {
      throw new IpcRejection('ipc_vault_not_open', '尚未打开工作空间，无法执行停机维护操作。');
    }
    if (!recheckLockOwnership(active.lock)) {
      throw new IpcRejection('ipc_unsupported_in_state', '本地工作空间排他锁所有权复核失败，已拒绝执行停机维护。');
    }

    const previousPort = corePort;
    let stopReceiptSummary: OfflineBackupStopReceiptSummary | null = null;
    /**
     * ARCH-001C：维护结果必须是**四态之一**，不能只有「成功 / 抛错」。
     * 初值 `no-write` 表示「还没动手」——任何在动手前抛错的路径都天然安全。
     */
    let outcome: MaintenanceOutcome = {
      kind: 'no-write',
      detail: '维护任务尚未开始写入，进程状态未被改动。',
    };
    vaultBusy = true;
    installApplicationMenu();

    try {
      const handle = core;
      if (handle !== null) {
        setCoreLifecycle('stopping');
        const stopResult = await handle.stop(reason);
        recordCoreStop(stopResult, reason);
        const trusted = stopResult.confirmed && isTrustedStopEvidence(stopResult.evidence);
        lastCoreLifecycle = stopOutcomeState(stopResult.confirmed);
        if (!trusted) {
          setCoreLastError('core_stop_unconfirmed', '停机维护前旧 Core 未在安全窗口内确认退出，已中止操作以保护数据。');
          throw new Error(
            `core_stop_unconfirmed：本地核心未能在安全窗口内确认退出（evidence=${stopResult.evidence}），拒绝执行停机操作。`,
          );
        }
        stopReceiptSummary = {
          confirmed: true,
          evidence: stopResult.evidence,
          dbClose: stopResult.receipt?.dbClose ?? 'unknown',
          walCheckpoint: stopResult.receipt?.walCheckpoint ?? 'unknown',
        };
        core = null;
        corePort = null;
        syncLocalMcpDiscovery(null);
        desktopToken = null;
        setCoreLifecycle('stopped');
      }
      const result = await task(active, stopReceiptSummary);
      // 任务正常返回即视为「已提交」；`ok === false` 时降级为 incomplete（绝不乐观）。
      outcome = classifyMaintenanceResult({
        threw: false,
        wroteData: options.wroteData === true,
        code: (result as { code?: string } | null)?.code ?? 'ok',
        verified: (result as { ok?: boolean } | null)?.ok !== false,
        detail: '维护任务返回成功。',
        safetyBackupPath: (result as { bundlePath?: string } | null)?.bundlePath ?? null,
      });
      return result;
    } finally {
      let nextPort: number | null = null;
      /**
       * 旧实现：`!exitLatch && vaultSession !== null && core === null` → 重启 Core。
       * 该条件**完全不看维护是否成功**，于是「恢复失败 → 重启 Core →
       * 前端收到 workspace:ready → 用户在半个错误数据库上继续写」。
       *
       * 现在由纯函数 `mayRestartAfterMaintenance` 判定（单测 C04/C07 覆盖）。
       */
      const restart = mayRestartAfterMaintenance({
        outcome,
        sessionState: sessionWriteState,
        exitLatch,
        vaultSessionPresent: vaultSession !== null,
        coreIsNull: core === null,
      });
      if (restart.allowed) {
        try {
          resetCoreErrorState();
          nextPort = await startCore();
          coreReadyAt = new Date().toISOString();
          clearCoreLastError();
          setCoreLifecycle('ready');
          setSessionWriteState({ type: 'activate' }, '维护后重启 Core 成功');
          if (mainWindow !== null && !mainWindow.isDestroyed()) {
            bindDesktopTokenToWebContents(mainWindow);
          }
          // 要求 6：只有「安全结果 + 可写 + Core 真就绪」才允许宣布 ready。
          if (vaultSession !== null && mayEmitWorkspaceReady({
            outcome,
            sessionState: sessionWriteState,
            coreReady: true,
          })) {
            emitWorkspaceChanged({ type: 'workspace:ready', generation: vaultGeneration, vault: vaultSession.info });
          } else {
            logLine('warn', '维护后未发送 workspace:ready（结果或会话状态不满足发布条件）。');
          }
        } catch (restartError: unknown) {
          const detail = restartError instanceof Error ? restartError.message : String(restartError);
          logLine('error', `停机维护（${reason}）后重启 Core 失败：${detail}`);
          setCoreLastError('core_ready_failed', `停机维护后未能重新启动本地核心：${detail}`);
          lastCoreLifecycle = 'error';
        }
      } else if (!isSafeMaintenanceOutcome(outcome)) {
        /**
         * 恢复未完成（incomplete）：逐条执行五项后果 ——
         * 阻断写入 / 保存故障态 / 保留安全备份 / 抑制 ready / 提供受控恢复入口。
         * **刻意不做**：不重启 Core、不发 workspace:ready。
         */
        const unsafe = outcome as Extract<MaintenanceOutcome, { kind: 'incomplete' }>;
        setSessionWriteState({ type: 'suspend', reason: 'maintenance-incomplete' }, '维护未完成，封禁写入');
        setCoreLastError('recovery_incomplete', unsafe.recoveryHint);
        setWorkspaceError({
          code: 'recovery_incomplete',
          message: '上一次恢复未完成，已阻断业务写入。为避免在未完成恢复的数据库上继续写入，本地核心保持停止状态。',
          recoveryPath: unsafe.recoveryHint,
          detail: [
            `结果：${unsafe.detail}`,
            unsafe.safetyBackupPath === null
              ? '恢复前安全备份：未知（请立即查看日志并联系支持）'
              : `恢复前安全备份已保留：${unsafe.safetyBackupPath}`,
            '本次**没有**重启本地核心，也没有发送 workspace:ready。',
          ],
        });
        logLine('error', `维护结果不安全（${unsafe.kind}，reason=${reason}）：${unsafe.detail}`);
      } else {
        logLine('warn', `维护后未重启核心：${restart.reason}`);
      }
      vaultBusy = false;
      installApplicationMenu();

      // 若端口变更或恢复后需重置前端内存态，待 IPC 响应落地后平滑切到新端口并保留当前页路径
      if (
        nextPort !== null
        && (options.forceReloadAfter === true || nextPort !== previousPort)
        && mainWindow !== null
        && !mainWindow.isDestroyed()
      ) {
        const targetPort = nextPort;
        const win = mainWindow;
        setTimeout(() => {
          if (win.isDestroyed()) return;
          let routeSuffix = '/';
          try {
            const current = new URL(win.webContents.getURL());
            routeSuffix = `${current.pathname}${current.search}${current.hash}`;
          } catch {
            routeSuffix = '/';
          }
          void win.loadURL(`http://127.0.0.1:${targetPort}${routeSuffix}`).catch((loadErr: unknown) => {
            logLine('warn', `停机维护后重载窗口失败：${loadErr instanceof Error ? loadErr.message : String(loadErr)}`);
          });
        }, 180);
      }
    }
  });
}

/**
 * 停机离线备份入口（开发态与打包态统一走内置纯 Node 停机灾备引擎）。
 * 严格执行：停 Core 确认退出（保留 Vault 锁）→ 逐文件流式备份与 SHA-256 清单 → 重启 Core。
 */
async function runOfflineBackup(): Promise<OfflineBackupResult> {
  if (vaultSession === null) {
    throw new IpcRejection('ipc_vault_not_open', '尚未打开工作空间，无法执行停机备份。');
  }

  try {
    const outcome = await withStoppedCoreForMaintenance(
      'offline-backup',
      { forceReloadAfter: false },
      (active, stopReceipt) =>
        createOfflineBackup({
          vault: active.info,
          paths: active.paths,
          backupsDir: active.paths.backupsDir,
          appVersion: app.getVersion(),
          writersConfirmedStopped: true,
          kind: 'offline-backup',
          stopReceipt,
        }),
    );

    if (!outcome.ok) {
      logLine('warn', `内置停机备份未完成：code=${outcome.code} msg=${outcome.message}`);
      return {
        ok: false,
        bundlePath: null,
        manifestSha256: null,
        exitCode: outcome.code === 'backup_requires_quiescence' || outcome.code === 'backup_unclean_wal' ? 2 : 1,
        stderrTail: `${outcome.code}: ${outcome.message}`,
        mode: 'builtin-offline',
      };
    }

    logLine(
      'info',
      `内置停机备份完成：bundle=${outcome.bundleName} files=${outcome.fileCount} attachments=${outcome.attachmentCount} bytes=${outcome.totalBytes}`,
    );
    return {
      ok: true,
      bundlePath: outcome.bundlePath,
      manifestSha256: outcome.manifestSha256,
      exitCode: 0,
      stderrTail: '',
      mode: 'builtin-offline',
      fileCount: outcome.fileCount,
      attachmentCount: outcome.attachmentCount,
      totalBytes: outcome.totalBytes,
    };
  } catch (error: unknown) {
    if (error instanceof IpcRejection) throw error;
    const message = error instanceof Error ? error.message : String(error);
    logLine('error', `停机备份编排异常：${message}`);
    return {
      ok: false,
      bundlePath: null,
      manifestSha256: null,
      exitCode: 1,
      stderrTail: message,
      mode: 'builtin-offline',
    };
  }
}

/** 列出当前活跃 Vault 备份目录下的全部备份包（只读）。 */
function handleListOfflineBackups(): OfflineBackupSummaryItem[] {
  const active = vaultSession;
  if (active === null) {
    throw new IpcRejection('ipc_vault_not_open', '尚未打开工作空间，无法查看备份列表。');
  }
  return [...listOfflineBackups(active.paths.backupsDir)];
}

/** 校验目标备份目录确实位于当前 Vault 的 backupsDir 直接一级子目录下（拒绝路径穿越）。 */
function assertBundleInsideActiveBackupsDir(bundlePath: string, backupsDir: string): string {
  const resolvedBackups = path.resolve(backupsDir);
  const resolvedBundle = path.resolve(bundlePath);
  const parent = path.dirname(resolvedBundle);
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (norm(parent) !== norm(resolvedBackups)) {
    throw new IpcRejection('ipc_path_not_granted', '仅允许从当前工作空间 backups/ 目录下的受信任备份包执行恢复。');
  }
  return resolvedBundle;
}

/**
 * 停机恢复入口：先核验路径位于 backupsDir 内 → 停 Core 确认退出 → 逐文件 SHA-256 验包 →
 * 留存 pre-restore 安全回滚点 → 原子替换库与附件 → 重启 Core 并刷新窗口。
 */
async function handleRestoreOfflineBackup(bundlePath: string): Promise<OfflineRestoreResult> {
  const current = vaultSession;
  if (current === null) {
    throw new IpcRejection('ipc_vault_not_open', '尚未打开工作空间，无法执行停机恢复。');
  }
  const safeBundlePath = assertBundleInsideActiveBackupsDir(bundlePath, current.paths.backupsDir);

  let succeeded = false;
    const outcome = await withStoppedCoreForMaintenance(
      'offline-restore',
      // 恢复**会改动数据库内容**：失败时可能处于不可自动回滚的状态。
      { forceReloadAfter: true, wroteData: true },
    (active, stopReceipt) => {
      const res = restoreOfflineBackup({
        bundlePath: safeBundlePath,
        vault: active.info,
        paths: active.paths,
        backupsDir: active.paths.backupsDir,
        appVersion: app.getVersion(),
        writersConfirmedStopped: true,
        stopReceipt,
      });
      succeeded = res.ok;
      return res;
    },
  );

  if (!outcome.ok) {
    logLine('warn', `停机恢复未完成：code=${outcome.code} msg=${outcome.message}`);
    return {
      ok: false,
      restoredFrom: safeBundlePath,
      safetyBackupPath: outcome.safetyBackupPath ?? null,
      restoredFiles: 0,
      restoredAttachments: 0,
      manifestSha256: null,
      code: outcome.code,
      message: outcome.message,
    };
  }

  logLine(
    'info',
    `停机恢复完成：from=${path.basename(safeBundlePath)} safety=${path.basename(outcome.safetyBackupPath)} files=${outcome.restoredFiles} succeeded=${String(succeeded)}`,
  );
  return {
    ok: true,
    restoredFrom: outcome.restoredFrom,
    safetyBackupPath: outcome.safetyBackupPath,
    restoredFiles: outcome.restoredFiles,
    restoredAttachments: outcome.restoredAttachments,
    manifestSha256: outcome.manifestSha256,
    code: null,
    message: '已通过逐文件 SHA-256 校验并完成停机恢复，恢复前数据已自动留存于安全回滚点。',
  };
}

/**
 * 导出恢复密钥信封（仅保存 scrypt + AES-256-GCM 密文 JSON，绝不向渲染进程暴露主密钥明文）。
 */
async function handleExportRecoveryKey(passphrase: string): Promise<RecoveryKeyExportResult> {
  const active = vaultSession;
  if (active === null) {
    throw new IpcRejection('ipc_vault_not_open', '尚未打开工作空间，无法导出恢复密钥。');
  }

  const defaultName = `shinian-recovery-${active.info.vaultId.slice(0, 8)}.json`;
  const saveResult = await showSaveDialogToMain({
    title: '保存拾念恢复密钥信封文件',
    defaultPath: path.join(app.getPath('documents'), defaultName),
    filters: [{ name: '拾念恢复密钥文件 (JSON)', extensions: ['json'] }],
    properties: ['showOverwriteConfirmation'],
  });
  if (saveResult.canceled || !saveResult.filePath) {
    return {
      saved: false,
      canceled: true,
      filePath: null,
      vaultId: active.info.vaultId,
      masterKeyFingerprint: active.info.masterKeyFingerprint,
      createdAt: null,
      message: '已取消导出恢复密钥。',
    };
  }

  const keyCopy = Buffer.from(active.masterKey);
  try {
    const envelope = await createRecoveryEnvelope(active.info.vaultId, keyCopy, passphrase);
    const outPath = path.resolve(saveResult.filePath);
    const tmpPath = `${outPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    const payload = `${JSON.stringify(envelope, null, 2)}\n`;
    fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      fs.renameSync(tmpPath, outPath);
    } catch {
      if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
      fs.renameSync(tmpPath, outPath);
    }
    logLine('info', `已导出恢复密钥信封：vaultId=${envelope.vaultId} file=${path.basename(outPath)}`);
    return {
      saved: true,
      canceled: false,
      filePath: outPath,
      vaultId: envelope.vaultId,
      masterKeyFingerprint: envelope.masterKeyFingerprint,
      createdAt: envelope.createdAt,
      message: '恢复密钥信封已加密导出。请将信封文件与恢复口令分开妥善保管。',
    };
  } catch (error: unknown) {
    if (isRecoveryKeyError(error)) {
      throw new IpcRejection('ipc_invalid_input', error.message);
    }
    throw error;
  } finally {
    keyCopy.fill(0);
  }
}

/**
 * 导入恢复密钥信封并重封写入当前机器的 OS 安全存储（支持本机重封验证及换机导入旧 Vault 密钥）。
 */
async function handleImportRecoveryKey(
  passphrase: string,
  allowOtherVault = false,
): Promise<RecoveryKeyImportResult> {
  const openResult = await showOpenDialogToMain({
    title: '选择拾念恢复密钥信封文件（.json）',
    properties: ['openFile'],
    filters: [{ name: '拾念恢复密钥文件 (JSON)', extensions: ['json'] }],
  });
  if (openResult.canceled || openResult.filePaths.length === 0) {
    return {
      imported: false,
      canceled: true,
      vaultId: null,
      masterKeyFingerprint: null,
      backend: null,
      matchesActiveVault: false,
      message: '已取消导入恢复密钥。',
    };
  }

  let envelope;
  try {
    envelope = readRecoveryFile(openResult.filePaths[0]);
  } catch (error) {
    throw new IpcRejection('ipc_invalid_input', error instanceof RecoveryInputError ? error.message : '无法安全读取所选恢复密钥文件。');
  }
  const active = vaultSession;
  const matchesActiveVault =
    active !== null && active.info.vaultId.toLowerCase() === envelope.vaultId.toLowerCase();

  if (active !== null && !matchesActiveVault && !allowOtherVault) {
    throw new IpcRejection(
      'ipc_vault_mismatch',
      '该恢复密钥属于另一个工作空间（vaultId 不匹配）。若您正在换机迁移，请勾选「允许导入其他工作空间的恢复密钥（换机模式）」后再重试。',
    );
  }
  if (matchesActiveVault && active !== null && active.info.masterKeyFingerprint !== envelope.masterKeyFingerprint) {
    throw new IpcRejection('ipc_invalid_input', '该恢复密钥信封的指纹与当前工作空间记录不一致，已拒绝覆盖。');
  }

  let unlocked: Buffer | null = null;
  try {
    unlocked = await unlockWithRecoveryKey(envelope, passphrase);
    const saved = await saveVaultMasterKey(envelope.vaultId, keyStoreDir, unlocked);
    logLine(
      'info',
      `已通过恢复密钥重封主密钥：vaultId=${envelope.vaultId} backend=${saved.backend} matchesActive=${String(matchesActiveVault)}`,
    );
    return {
      imported: true,
      canceled: false,
      vaultId: envelope.vaultId,
      masterKeyFingerprint: envelope.masterKeyFingerprint,
      backend: saved.backend,
      matchesActiveVault,
      message: matchesActiveVault
        ? `已校验并重新封装当前工作空间的主密钥（后端：${saved.backend}）。`
        : `已为工作空间 ${envelope.vaultId.slice(0, 8)}… 解封并写入本机密钥托管（后端：${saved.backend}）。现在可通过顶部菜单「文件 → 打开既有数据目录」直接打开从旧设备复制过来的工作空间。`,
    };
  } catch (error: unknown) {
    if (isRecoveryKeyError(error)) {
      throw new IpcRejection('ipc_invalid_input', error.message);
    }
    throw error;
  } finally {
    if (unlocked !== null) unlocked.fill(0);
  }
}

/**
 * 注册全部 **11 个 invoke 通道**（契约 §3.2）。守卫统一做 sender/origin/Zod/代次/忙碌校验，
 * 每个 handler 在产生副作用前再自证「路径授予（§3.4）」与「代次（§3.7-6）」。
 */
function registerIpcHandlers(): void {
  if (ipcGuard !== null) return;
  const guard = createIpcGuard({
    // Origin 白名单随 Core 实际端口动态变化，切换工作空间后自动匹配新端口。
    allowedOrigins: corePort === null ? [] : [`http://127.0.0.1:${corePort}`],
    getAllowedOrigins: () => (corePort === null ? [] : [`http://127.0.0.1:${corePort}`]),
    isTrustedWebContents: (webContentsId: number) => trustedWebContents.has(webContentsId),
    getActiveVaultId: () => vaultSession?.info.vaultId ?? null,
    // 契约 §3.7-6：Vault 生命周期代次（不匹配 → ipc_generation_stale）
    getVaultGeneration: () => vaultGeneration,
    // 契约 §3.6：切换/重开进行中（→ ipc_vault_busy）
    isVaultBusy: () => vaultBusy,
    log: logLine,
  });
  ipcGuard = guard;

  /* --- #1 001A：选择工作空间目录 ------------------------------------------------
   * **行为变更**（Lead 2026-11-30 批准，交付汇报单列）：本通道只「登记授予 + 返回绝对路径」，
   * **不再自动切换 Vault**。原因：契约 §3.1 的 `createVault` 语义是「在用户已用原生对话框选过的
   * 目录上创建」；若此处仍自动切换（auto 模式会先建/开 Vault），随后的 `createVault` 必然
   * `vault_already_exists`，组合语义断裂。
   * 该通道现在**不触碰** vault.lock / Core / `AppConfig.activeVaultPath`，只往内存授予表加一条。
   * 通道名与返回形状（`string | null`）一字未改。
   */
  guard.register(
    { channel: IPC_CHANNELS.vaultSelectDir, input: IPC_INPUT_SCHEMAS.vaultSelectDir },
    async (): Promise<string | null> => await promptVaultDirectory(),
  );

  /* --- #2 001A：按 vaultId 切换（既有语义不变）--------------------------------- */
  guard.register(
    { channel: IPC_CHANNELS.vaultSwitch, input: IPC_INPUT_SCHEMAS.vaultSwitch },
    async (input: { vaultId: string }, ctx: GuardedContext): Promise<VaultInfo> => {
      const current = vaultSession?.info ?? null;
      if (current !== null && current.vaultId === input.vaultId) return current;
      const cfg = appConfig;
      const entry = cfg === null ? null : findRecentVault(cfg, input.vaultId);
      if (entry === null) {
        throw new IpcRejection('ipc_vault_mismatch', '该 vaultId 不在「最近打开」列表中，拒绝切换。');
      }
      // 契约 §3.4：switchVault **不改写**授予表（路径来自 AppConfig，即来源 B）。
      ctx.assertGenerationCurrent();
      return await switchVaultToPath(entry.vaultPath, { mode: 'auto' });
    },
  );

  /* --- #3 001A：当前 Vault 元信息 ---------------------------------------------- */
  guard.register(
    { channel: IPC_CHANNELS.vaultInfo, input: IPC_INPUT_SCHEMAS.vaultInfo, requiresActiveVault: true },
    (): VaultInfo | null => vaultSession?.info ?? null,
  );

  /* --- #4 001A：选择 PDF ------------------------------------------------------ */
  guard.register(
    { channel: IPC_CHANNELS.filePickPdf, input: IPC_INPUT_SCHEMAS.filePickPdf, requiresActiveVault: true },
    async (): Promise<{ path: string; name: string; size: number; sha256: string } | null> => await pickPdfFile(),
  );

  /* --- #5 001A：停机离线备份 -------------------------------------------------- */
  guard.register(
    { channel: IPC_CHANNELS.backupRunOffline, input: IPC_INPUT_SCHEMAS.backupRunOffline, requiresActiveVault: true },
    async (): Promise<OfflineBackupResult> => await runOfflineBackup(),
  );

  /* --- #6 001A：外链（协议白名单在 openExternalUrlSafely 内，§3.7-7）---------- */
  guard.register(
    {
      channel: IPC_CHANNELS.shellOpenExternal,
      input: IPC_INPUT_SCHEMAS.shellOpenExternal,
      allowedWhileBusy: true,
    },
    async (input: { url: string }): Promise<{ ok: boolean; reason?: string }> => await openExternalUrlSafely(input.url),
  );

  /* --- #7 001A：应用元信息 ---------------------------------------------------- */
  guard.register(
    { channel: IPC_CHANNELS.appMeta, input: IPC_INPUT_SCHEMAS.appMeta, allowedWhileBusy: true },
    (): {
      appVersion: string;
      electronVersion: string;
      platform: string;
      runtimeMode: 'desktop';
      offlineOnly: boolean;
      vaultId: string | null;
      ipcProtocolVersion: number;
      sessionWriteState: string;
    } => ({
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron ?? 'unknown',
      platform: process.platform,
      runtimeMode: 'desktop',
      offlineOnly: DESKTOP_OFFLINE_ONLY,
      vaultId: vaultSession?.info.vaultId ?? null,
      // ARCH-001C：让 preload/渲染层能自检协议版本与写入资格，不必靠猜。
      ipcProtocolVersion: IPC_PROTOCOL_VERSION,
      sessionWriteState,
    }),
  );

  /* --- #8 001BC：在已授予目录上创建 Vault（契约 §3.2 / §3.4）------------------ */
  guard.register(
    { channel: IPC_CHANNELS.vaultCreate, input: IPC_INPUT_SCHEMAS.vaultCreate },
    async (input: { dirPath: string; label?: string }, ctx: GuardedContext): Promise<VaultInfo> => {
      // §3.4：路径必须命中授予表（来源 A：对话框；来源 B：AppConfig.vaults）。
      const dirPath = assertDirGranted(input.dirPath);
      // §3.7-6：长耗时前先确认代次未变。
      ctx.assertGenerationCurrent();
      const current = vaultSession?.info ?? null;
      if (current !== null && dirGrantKey(current.vaultPath) === dirGrantKey(dirPath)) {
        throw new IpcRejection('ipc_unsupported_in_state', '该目录已经是当前正在使用的工作空间，无需重复创建。');
      }
      return await switchVaultToPath(
        dirPath,
        input.label === undefined ? { mode: 'create' } : { mode: 'create', label: input.label },
      );
    },
  );

  /* --- #9 001BC：打开既有 Vault（契约 §3.2 / §3.4）---------------------------- */
  guard.register(
    { channel: IPC_CHANNELS.vaultOpen, input: IPC_INPUT_SCHEMAS.vaultOpen },
    async (input: { dirPath: string }, ctx: GuardedContext): Promise<VaultInfo> => {
      const dirPath = assertDirGranted(input.dirPath);
      ctx.assertGenerationCurrent();
      const current = vaultSession?.info ?? null;
      // 重复打开识别（契约 §5.2 `detectDuplicateOpen`）：
      //  1. 同一目录已在用 → 直接返回同一会话，不重复启动写入者（'already-active'）；
      //  2. 本进程仍持有该 vaultId 的排他锁但不是当前活跃会话（'locked-by-self'，例如上次切换异常）
      //     → 拒绝，绝不制造第二个写入者；
      //  3. 其它进程持有锁 → 由 `acquireVaultLock()` 的 PID 锁兜底（`vault_locked`）。
      if (current !== null && dirGrantKey(current.vaultPath) === dirGrantKey(dirPath)) return current;

      const cfg = appConfig;
      const known = cfg === null
        ? undefined
        : cfg.vaults.find((entry) => dirGrantKey(entry.vaultPath) === dirGrantKey(dirPath));
      if (known !== undefined) {
        const duplicate = detectDuplicateOpen(known.vaultId, current?.vaultId ?? null);
        if (duplicate !== null && duplicate.duplicate) {
          if (duplicate.reason === 'already-active' && current !== null) return current;
          throw new IpcRejection(
            'ipc_unsupported_in_state',
            '该工作空间已被本进程以另一会话占用，拒绝重复打开（避免出现两个写入者）。',
          );
        }
      }
      return await switchVaultToPath(dirPath, { mode: 'open' });
    },
  );

  /* --- #10 001BC：最近工作空间（只读，切换中也允许）--------------------------- */
  guard.register(
    { channel: IPC_CHANNELS.vaultRecent, input: IPC_INPUT_SCHEMAS.vaultRecent, allowedWhileBusy: true },
    (): RecentVaultEntry[] => [...recentVaultEntries()],
  );

  /* --- #11 001BC：完整桌面状态（只读，切换中也允许）--------------------------- */
  guard.register(
    { channel: IPC_CHANNELS.desktopState, input: IPC_INPUT_SCHEMAS.desktopState, allowedWhileBusy: true },
    (): DesktopState => buildDesktopState(),
  );

  /* --- #12 阶段三：列出备份包清单（只读）-------------------------------------- */
  guard.register(
    { channel: IPC_CHANNELS.backupList, input: IPC_INPUT_SCHEMAS.backupList, requiresActiveVault: true },
    (): OfflineBackupSummaryItem[] => handleListOfflineBackups(),
  );

  /* --- #13 阶段三：停机恢复指定备份包（停 Core → 验哈希 → 安全点 → 恢复 → 重启）*/
  guard.register(
    { channel: IPC_CHANNELS.backupRestore, input: IPC_INPUT_SCHEMAS.backupRestore, requiresActiveVault: true },
    async (input: { bundlePath: string }, ctx: GuardedContext): Promise<OfflineRestoreResult> => {
      ctx.assertGenerationCurrent();
      return await handleRestoreOfflineBackup(input.bundlePath);
    },
  );

  /* --- #14 阶段三：加密导出恢复密钥信封 --------------------------------------- */
  guard.register(
    { channel: IPC_CHANNELS.recoveryExport, input: IPC_INPUT_SCHEMAS.recoveryExport, requiresActiveVault: true },
    async (input: { passphrase: string }, ctx: GuardedContext): Promise<RecoveryKeyExportResult> => {
      ctx.assertGenerationCurrent();
      return await handleExportRecoveryKey(input.passphrase);
    },
  );

  /* --- #15 阶段三：导入恢复密钥信封并重封本机 OS 安全存储 ---------------------- */
  guard.register(
    { channel: IPC_CHANNELS.recoveryImport, input: IPC_INPUT_SCHEMAS.recoveryImport },
    async (
      input: { passphrase: string; allowOtherVault?: boolean },
      ctx: GuardedContext,
    ): Promise<RecoveryKeyImportResult> => {
      ctx.assertGenerationCurrent();
      return await handleImportRecoveryKey(input.passphrase, input.allowOtherVault === true);
    },
  );

  logLine('info', `已登记 ${guard.registeredChannels().length} 个 IPC 通道（含停机灾备与恢复密钥闭环）`);
}

/* ==========================================================================
 * 热切换 Vault（切换前必须先停 Core，因为库路径在 fork 时绑定）
 * ========================================================================== */

type VaultOpenMode = 'auto' | 'create' | 'open';

interface SwitchVaultOptions {
  readonly mode?: VaultOpenMode;
  readonly label?: string;
}

/**
 * 停掉当前运行中的 Core 并释放当前 Vault 锁（供热切换复用，必须在串行链内调用）。
 * 只有拿到可信退出证据才继续释放锁与丢弃句柄，绝不制造双写入者。
 */
async function stopCurrentCoreAndReleaseVault(reason: string): Promise<void> {
  const handle = core;
  if (handle !== null) {
    setCoreLifecycle('stopping');
    const result = await handle.stop(reason);
    recordCoreStop(result, reason);
    const trusted = result.confirmed && isTrustedStopEvidence(result.evidence);
    lastCoreLifecycle = stopOutcomeState(result.confirmed);
    if (!trusted) {
      setCoreLastError('core_stop_unconfirmed', '旧 Core 未在安全窗口内确认退出，已中止切换以保护数据。');
      throw new Error(
        `core_stop_unconfirmed：旧本地核心未能在安全窗口内确认退出（evidence=${result.evidence}），已取消切换。`,
      );
    }
    core = null;
    corePort = null;
    syncLocalMcpDiscovery(null);
    desktopToken = null;
    setCoreLifecycle('stopped');
  }

  if (vaultSession !== null) {
    const released = await releaseVault(reason);
    if (released !== null && !released.released) {
      throw new Error(`vault_lock_release_failed：旧工作空间锁未能释放（${released.detail}），已取消切换。`);
    }
  }
}

/**
 * 安全切换 / 重新打开工作空间（串行化：停旧 Core 确认退出 → 释旧锁 → 激活新目录 → 启新 Core → 重载窗口）。
 *
 * 失败回滚：若目标目录打开失败且原目录仍可用，自动尝试恢复原目录，避免界面停在不可用状态。
 */
async function switchVaultToPath(nextVaultPath: string, options: SwitchVaultOptions = {}): Promise<VaultInfo> {
  if (!isRuntimeVaultSwitchAllowed()) {
    const rejection: DesktopWorkspaceRejection = {
      code: VAULT_SWITCH_REQUIRES_RESTART,
      message: '当前配置禁止运行中切换工作空间，请关闭应用后重新启动。',
      detail: [`目标目录：${path.basename(nextVaultPath)}`],
      causeCode: null,
      recoveryPath: logFilePath.length > 0 ? logFilePath : null,
      retryable: false,
    };
    workspaceRejection = rejection;
    setWorkspaceError({
      code: rejection.code,
      message: rejection.message,
      recoveryPath: rejection.recoveryPath,
      detail: rejection.detail,
    });
    throw new IpcRejection(VAULT_SWITCH_REQUIRES_RESTART, rejection.message);
  }

  const mode: VaultOpenMode = options.mode ?? 'auto';
  const targetPath = path.resolve(nextVaultPath);

  return await runWorkspaceExclusive('switch-vault', async () => {
    assertNotExiting('切换工作空间');

    const previousVaultPath = vaultSession?.info.vaultPath ?? null;
    const sameAsCurrent = previousVaultPath !== null && dirGrantKey(previousVaultPath) === dirGrantKey(targetPath);
    if (sameAsCurrent && mode === 'create') {
      throw new IpcRejection('ipc_unsupported_in_state', '该目录已经是当前正在使用的数据目录，无需重复创建。');
    }

    await protectQuickCaptureBeforeReload();
    const generation = bumpVaultGeneration(`切换工作空间(${mode})`);
    vaultBusy = true;
    workspaceInitState = 'opening';
    setSessionWriteState({ type: 'suspend', reason: 'vault-switch' }, `切换工作空间(${mode})`);
    clearWorkspaceError();
    resetCoreErrorState();
    resetStopRecords();
    emitWorkspaceChanged({ type: 'workspace:opening', generation, vaultPath: targetPath });
    installApplicationMenu();

    try {
      await stopCurrentCoreAndReleaseVault('vault-switch');

      const activated = mode === 'create'
        ? await activateNewVault(targetPath, options.label, generation)
        : mode === 'open'
          ? await activateExistingVault(targetPath, generation)
          : await activateVault(targetPath, generation);
      vaultSession = activated;
      logLine('info', `已切换到工作空间：vaultId=${activated.info.vaultId} vaultPath=${activated.info.vaultPath}`);

      const port = await startCore();
      coreReadyAt = new Date().toISOString();
      clearCoreLastError();
      setCoreLifecycle('ready');
      registerIpcHandlers();
      workspaceInitState = 'ready';
      setSessionWriteState({ type: 'activate' }, `切换工作空间完成 gen=${generation}`);

      if (mainWindow === null || mainWindow.isDestroyed()) {
        createMainWindow(port);
      } else {
        bindDesktopTokenToWebContents(mainWindow);
        await mainWindow.loadURL(`http://127.0.0.1:${port}/`);
      }

      emitWorkspaceChanged({ type: 'workspace:ready', generation, vault: activated.info });
      installApplicationMenu();
      warnIfSyncFolder(activated.info);
      logLine('info', `工作空间切换完成（generation=${generation}）`);
      return activated.info;
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      logLine('error', `切换工作空间失败（target=${targetPath}）：${detail}`);

      // 若本次切换已拿到新锁但 Core 启动失败，先释放未就绪的半成品会话。
      if (core === null && vaultSession !== null) {
        await releaseVault('switch-failed-cleanup');
      }

      // 尝试回滚恢复原先的工作空间，保证应用保持可用。
      if (previousVaultPath !== null && !sameAsCurrent && !exitLatch && core === null && fs.existsSync(previousVaultPath)) {
        try {
          const rollbackGen = bumpVaultGeneration('切换失败自动回滚');
          const restored = await activateExistingVault(previousVaultPath, rollbackGen);
          vaultSession = restored;
          const restoredPort = await startCore();
          coreReadyAt = new Date().toISOString();
          clearCoreLastError();
          setCoreLifecycle('ready');
          registerIpcHandlers();
          workspaceInitState = 'ready';
          if (mainWindow !== null && !mainWindow.isDestroyed()) {
            bindDesktopTokenToWebContents(mainWindow);
            await mainWindow.loadURL(`http://127.0.0.1:${restoredPort}/`);
          }
          emitWorkspaceChanged({ type: 'workspace:ready', generation: rollbackGen, vault: restored.info });
          logLine('info', `已自动回滚至原工作空间：${previousVaultPath}`);
        } catch (rollbackError: unknown) {
          const rollbackDetail = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
          logLine('error', `切换失败后回滚原工作空间失败：${rollbackDetail}`);
          workspaceRejection = rejectionFromError(error, 'workspace_switch_failed');
          setWorkspaceError(desktopErrorFrom(error, 'workspace_switch_failed', logFilePath || null));
        }
      } else {
        workspaceRejection = rejectionFromError(error, 'workspace_switch_failed');
        setWorkspaceError(desktopErrorFrom(error, 'workspace_switch_failed', logFilePath || null));
      }

      installApplicationMenu();
      throw error;
    } finally {
      vaultBusy = false;
      installApplicationMenu();
    }
  });
}

/**
 * 首次装配：启动阶段激活默认/上次工作空间并启动本地 Core。
 */
async function activateInitialVault(vaultPath: string, mode: VaultOpenMode): Promise<VaultInfo> {
  const admission = decideInitialActivation({ alreadyActivated: vaultSession !== null, exitLatch });
  if (admission === 'reject-exiting') {
    throw new Error(
      'exiting_in_progress：应用正在安全退出，拒绝新的工作空间激活。请等待退出完成后重新启动拾念。',
    );
  }
  if (admission === 'reject-second-activation') {
    throw new Error('lifecycle_violation：启动装配已完成，请使用工作空间切换入口更换目录。');
  }
  const generation = bumpVaultGeneration('启动装配');
  vaultBusy = true;
  workspaceInitState = 'opening';
  clearWorkspaceError();
  resetCoreErrorState();
  resetStopRecords();
  try {
    const activated = mode === 'create'
      ? await activateNewVault(vaultPath, undefined, generation)
      : mode === 'open'
        ? await activateExistingVault(vaultPath, generation)
        : await activateVault(vaultPath, generation);
    vaultSession = activated;
    logLine('info', `工作空间已激活：vaultId=${activated.info.vaultId} vaultPath=${activated.info.vaultPath}`);

    const port = await startCore();
    coreReadyAt = new Date().toISOString();
    clearCoreLastError();
    setCoreLifecycle('ready');
    registerIpcHandlers();
    workspaceInitState = 'ready';
    if (mainWindow === null) {
      createMainWindow(port);
    } else {
      bindDesktopTokenToWebContents(mainWindow);
      await mainWindow.loadURL(`http://127.0.0.1:${port}/`);
    }
    installApplicationMenu();
    logLine('info', `启动装配完成（generation=${generation}）`);
    return activated.info;
  } catch (error: unknown) {
    // 清理未启动成功的半成品锁与会话，确保用户可重试或更换目录而不会留下锁残留。
    if (core === null && vaultSession !== null) {
      await releaseVault('startup-failed-cleanup');
    }
    workspaceRejection = rejectionFromError(error, 'startup_failed');
    workspaceError = desktopErrorFrom(error, 'startup_failed', null);
    workspaceInitState = 'error';
    throw error;
  } finally {
    vaultBusy = false;
  }
}

/**
 * 停机编排（DESKTOP-BOOT-003D FIX-01 / FIX-04 重写）。
 *
 * 与旧实现的四个关键差别：
 *  1. **先落门闩，后等待**：\`exitLatch\` 在等待任何东西之前置位，此后新的激活/fork/init 一律被拒；
 *  2. **不再有「等 12 秒后脱离互斥区间并行清理」**：停机要么在串行链里排队，要么（当它由
 *     链内异常触发时）直接执行；两种情况都不会与启动/切换并行；
 *  3. **停机证据绑定本次 Core**：必须同时满足「本次 attempt 的 exit 事件」「\`coreStartId\` 一致」
 *     「锁句柄 \`lockOwnerId\` 与当前会话一致」，任一不符即不释放锁；
 *  4. **异常关闭不显示为正常关闭**：只有 \`cleanShutdown\`（可信 exit + 回执 graceful + dbClose=ok）
 *     才允许「正常关闭」措辞与退出码 0；释锁失败同样以非 0 退出。
 */
async function shutdown(reason: string, exitCode: number): Promise<void> {
  if (shuttingDown) {
    // 重复退出请求：保持阻止默认退出（由 before-quit 统一处理），不重复编排。
    logLine('info', `重复停机请求已忽略（reason=${reason}）；停机仍在进行中。`);
    return;
  }
  shuttingDown = true;
  // ① 先落门闩：此后任何新的激活 / fork / init 都被拒绝。
  exitLatch = true;
  logLine('info', `开始停机：${reason}（退出门闩已置位）`);

  // ② 把整个收尾放进串行链，保证与启动/切换互斥。
  //    若本函数已经是链内动作（例如链内抛出未捕获异常触发停机），直接执行以免自锁；
  //    门闩已保证不会有新的编排动作入队。
  const runCleanup = async (): Promise<void> => {
    explicitQuitRequested = true;
    unregisterQuickCaptureShortcuts();
    destroyQuickCaptureWindow();
    destroySystemTray();
    flushWindowGeometry(mainWindow);
    try {
      await appConfigWriteChain;
    } catch {
      // 写盘失败不阻断停机。
    }

    ipcGuard?.dispose();
    ipcGuard = null;

    // ③ 停 Core：结论必须带证据，且证据要在丢弃句柄之前拿到。
    let stopConfirmed = true;
    let stopEvidence = 'no-child-handle';
    let cleanShutdown = true;
    const handle = core;
    const boundSession = vaultSession;
    if (handle !== null) {
      const expectedAttempt = handle.attempt;
      const expectedStartId = handle.coreStartId;
      try {
        const result = await handle.stop(reason);
        recordCoreStop(result, reason);
        // 证据与本次 Core 的身份必须一致（FIX-01：不操作身份不匹配的全局会话）。
        const identityMatched = result.attempt === expectedAttempt
          && (expectedStartId === null || result.coreStartId === expectedStartId);
        stopConfirmed = result.confirmed && isTrustedStopEvidence(result.evidence) && identityMatched;
        stopEvidence = identityMatched ? result.evidence : 'identity_mismatch';
        cleanShutdown = result.cleanShutdown;
        if (!identityMatched) {
          logLine(
            'error',
            `停机证据与当前 Core 身份不符（attempt=${result.attempt}/${expectedAttempt}，`
              + `coreStartId=${String(result.coreStartId)}/${String(expectedStartId)}）：保留锁。`,
          );
          setCoreLastError('core_stop_identity_mismatch', '停机证据与当前 Core 身份不符，已保留工作空间锁。');
        } else if (!result.confirmed) {
          logLine(
            'error',
            `Core 未在兜底窗口内确认退出（layer=${result.layer}，evidence=${result.evidence}，attempt=${result.attempt}）：`
              + '强制退出应用并**保留 Vault 锁**（存在残留子进程风险）。',
          );
          setCoreLastError('core_stop_unconfirmed', 'Core 未在兜底窗口内确认退出，存在残留子进程风险。');
        } else {
          logLine(
            cleanShutdown ? 'info' : 'warn',
            `Core 停机：layer=${result.layer} evidence=${result.evidence} elapsedMs=${result.elapsedMs} `
              + `exitCode=${String(result.exitCode)} dbClose=${result.receipt?.dbClose ?? 'unknown'} `
              + `walCheckpoint=${result.receipt?.walCheckpoint ?? 'unknown'} cleanShutdown=${String(result.cleanShutdown)}`,
          );
          if (!cleanShutdown) {
            setCoreLastError('core_shutdown_not_clean', '数据库未能确认干净关闭（详见停机五项记录）。');
          }
        }
        lastCoreLifecycle = stopOutcomeState(result.confirmed);
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : 'unknown';
        logLine('error', `Core 停机编排异常：${detail}`);
        stopConfirmed = false;
        stopEvidence = 'stop_threw';
        cleanShutdown = false;
        setCoreLastError('core_stop_failed', 'Core 停机编排异常，已按失败处理。');
        lastCoreLifecycle = 'error';
      }
      if (stopConfirmed) core = null;
    }
    syncLocalMcpDiscovery(null);

    // ④ 释放锁的三重前置：可信退出 + 会话与句柄 owner 一致 + 磁盘上仍是我们持有。
    /**
     * ARCH-001C：释放锁的第四重前置 —— **数据库必须已干净关闭**。
     *
     * 旧实现缺这一项：`coreRunner` 第 2/3 层 `proc.kill()` 成功后返回的
     * `evidence` 仍是 `'exit-event'`，于是「子进程被强杀、WAL 未 checkpoint、
     * 停机回执为 null」也被判为「已确认停机」，锁被释放，
     * 下一个写入者直接落在未 checkpoint 的库上，且备份会被 `backup_unclean_wal` 拒绝。
     *
     * `cleanShutdown` = 可信退出 + 回执 graceful + `dbClose === 'ok'`（见 stopReceipt.ts）。
     */
    const lockSafeToRelease = stopConfirmed
      && cleanShutdown
      && (stopEvidence === 'exit-event' || stopEvidence === 'no-child-handle' || stopEvidence === 'already-stopped')
      && (boundSession === null || (boundSession.lock.lockOwnerId === boundSession.lockOwnerId
        && recheckLockOwnership(boundSession.lock)));
    if (lockSafeToRelease) {
      const released = await releaseVault(`停机：${reason}`);
      workspaceInitState = 'no-vault';
      const releaseOk = released === null || (released.released && released.ownerMatched);
      if (!releaseOk) {
        cleanShutdown = false;
        logLine(
          'error',
          `vault.lock 释放失败（released=${String(released?.released)}，ownerMatched=${String(released?.ownerMatched)}）：`
            + '按未安全停机处理，退出码非 0。',
        );
      }
    } else {
      logLine(
        'error',
        `拒绝释放 vault.lock：Core 停机未确认（lifecycle=${String(lastCoreLifecycle)}，evidence=${stopEvidence}）。`
          + '保留锁以阻止后续写入者接管；请确认无残留 shinian-core 进程后再打开该工作空间。',
      );
      recordLockRelease(null, '停机未确认：保留锁（未释放）');
      cleanShutdown = false;
      workspaceInitState = 'error';
      try {
        dialog.showErrorBox(
          '拾念 SHINIAN 退出时本地核心响应超时',
          '为避免数据库写入中断，本次退出暂时保留了锁定标记。\n\n'
            + `证据：${stopEvidence}；状态：${String(lastCoreLifecycle)}\n`
            + `数据库关闭：${coreLastStop.dbClose ?? '未知'}；WAL checkpoint：${coreLastStop.walCheckpoint ?? '未知'}\n\n`
            + '提示：\n'
            + '1. 若任务管理器中仍有残留的「拾念 / shinian-core」进程，可先结束它；\n'
            + '2. 下次重新打开拾念时，若旧进程已完全退出，软件会自动安全清理残留锁并正常打开。\n\n'
            + `日志：${logFilePath}`,
        );
      } catch {
        // 无 GUI 时忽略（日志里已有同义记录）。
      }
    }

    desktopToken = null;
    sessionTokens.clear();
    trustedWebContents.clear();

    // ⑤ 退出码：只有「干净停机 + 锁已释放」才允许沿用调用方退出码。
    const finalCode = decideExitCode({
      requestedCode: exitCode,
      cleanShutdown,
      lockReleased: lockSafeToRelease,
    });
    logLine(
      finalCode === 0 ? 'info' : 'error',
      `停机收尾：cleanShutdown=${String(cleanShutdown)} lockReleased=${String(lockSafeToRelease)} exitCode=${finalCode}`,
    );
    if (relaunchAfterShutdown && finalCode === 0) {
      logLine('info', '检测到停机收尾期间的新启动请求，正在自动重新打开拾念。');
      try {
        app.relaunch();
      } catch (error: unknown) {
        const detail = error instanceof Error ? error.message : 'unknown';
        logLine('warn', `自动重新启动失败：${detail}`);
      }
    }
    quitAllowed = true;
    app.exit(finalCode);
  };

  if (decideShutdownPath({ insideWorkspaceOp }) === 'direct') {
    logLine('warn', '停机请求发生在编排动作内部：直接收尾（门闩已阻止新的编排动作）。');
    await runCleanup();
    return;
  }
  await runWorkspaceExclusive('shutdown', runCleanup);
}


/* ==========================================================================
 * 启动编排（§5.4）
 * ========================================================================== */

/**
 * 在主进程 `app.requestSingleInstanceLock()` 之前解析运行目录（方案 B：一体式文件夹）。
 *
 * 必须在取单实例锁前调用 `app.setPath('userData', ...)`，确保单实例锁与配置、日志、密钥信封
 * 全部收纳在 `<安装目录>\app-data\` 中，随安装文件夹独立存在。
 */
function initRuntimePathsBeforeSingleInstanceLock(): DesktopRuntimePaths {
  const resolved = resolveDesktopRuntimePaths({
    isPackaged: app.isPackaged,
    exePath: app.getPath('exe'),
    get fallbackUserDataDir() { return app.getPath('userData'); },
    portableExecutableDir: process.env['PORTABLE_EXECUTABLE_DIR'] ?? null,
    explicitUserDataDir: extractUserDataDirArg(process.argv),
    explicitInstallRoot: process.env['SHINIAN_INSTALL_ROOT'] ?? null,
  });
  if (resolved.shouldOverrideElectronUserData) {
    app.setPath('userData', resolved.userDataDir);
  }
  runtimePaths = resolved;
  userDataDir = resolved.userDataDir;
  keyStoreDir = resolved.keyStoreDir;
  logFilePath = resolved.logFilePath;
  return resolved;
}

/** 「该工作空间由更新版本写入」的统一拒绝文案（供菜单手动切换目录使用）。 */
async function warnIncompatibleNewer(dirPath: string, probe: VaultDirectoryProbe): Promise<void> {
  await showMessageBoxToMain({
    type: 'error',
    title: '该工作空间版本过新',
    message: '该目录里的工作空间由更新版本的拾念写入',
    detail: [
      `目录：${dirPath}`,
      `工作空间格式版本：${probe.formatVersion === null ? '未知' : String(probe.formatVersion)}`,
      '',
      '旧版本软件打开新版本工作空间会静默损坏数据，已拒绝打开。',
      '请升级拾念桌面版后重试。',
    ].join('\n'),
    buttons: ['知道了'],
    noLink: true,
  });
}

async function bootstrap(): Promise<void> {
  await app.whenReady();

  const paths = runtimePaths ?? initRuntimePathsBeforeSingleInstanceLock();
  logLine(
    'info',
    `运行目录初始化：mode=${paths.mode} userData=${paths.userDataDir} defaultData=${paths.defaultVaultDir}`,
  );
  if (paths.fallbackReason !== null) {
    logLine('warn', paths.fallbackReason);
  }

  // keyStore 通过注入获得 safeStorage（VAULT 侧不 import electron）。
  setSafeStorage(safeStorage);
  const backend = getStorageBackend();
  logLine('info', `主密钥托管后端：${backend.backend}（${backend.reason}）`);
  const diagnostic = getKeyStoreDiagnostic();
  if (diagnostic !== null) logLine('info', `密钥托管诊断：${diagnostic}`);

  // 会话加固（CSP / 令牌注入 / 一律拒绝权限）必须在任何窗口创建之前完成；函数内部幂等。
  configureSession();

  // DESKTOP-BOOT-002 §09：最小欢迎窗口（开发态 + 显式 --boot-probe）。
  if (isBootProbeMode()) {
    await runBootProbeWindow();
    return;
  }

  const loaded = await loadAppConfig(userDataDir);
  appConfig = loaded.config;
  if (loaded.recovered) {
    logLine('warn', `app-config 已回落默认值：${loaded.reason ?? '原因未提供'}`);
  }
  logLine('info', `已载入 app-config（已知工作空间 ${loaded.config.vaults.length} 个）`);

  const pickExistingVaultDirectory = async (): Promise<string | null> => {
    const pick = await showOpenDialogToMain({
      title: '选择已有的拾念工作空间', buttonLabel: '打开工作空间', properties: ['openDirectory'],
    });
    if (pick.canceled || !pick.filePaths[0]) return null;
    grantApprovedDir(pick.filePaths[0]);
    return pick.filePaths[0];
  };

  const target = await confirmStartupVault(
    planStartupVault(paths, loaded),
    async (detail, buttons) => (await showMessageBoxToMain({
      type: 'warning', title: '拾念 SHINIAN', message: '请核对启动时使用的工作空间',
      detail, buttons, defaultId: 0, cancelId: 0, noLink: true,
    })).response,
    pickExistingVaultDirectory,
  );
  if (target === null) return shutdown('startup-cancelled', 0);
  let vaultPath = target.vaultPath;
  let mode = target.mode;
  for (;;) {
    try {
      await runWorkspaceExclusive('bootstrap', async () => {
        await activateInitialVault(vaultPath, mode);
      });
      return;
    } catch (error: unknown) {
      const detail = error instanceof Error ? error.message : String(error);
      logLine('error', `启动默认数据目录失败（${vaultPath}）：${detail}`);
      const rejection = workspaceRejection;
      const canReselect = !exitLatch && core === null && vaultSession === null;
      const canRetry = canReselect && (rejection === null || rejection.retryable);
      const recover = canReselect && canRecoverStartupKey(mode, nativeErrorCodeOf(error))
        ? () => offerStartupRecovery(vaultPath, keyStoreDir, () => !exitLatch && core === null && vaultSession === null)
        : undefined;
      let action: Awaited<ReturnType<typeof promptStartupFailure>> = { kind: 'exit' };
      try {
        action = await promptStartupFailure({
          canRetry,
          canReselect,
          recover,
          ask: async (buttons, cancelId) => exitLatch ? cancelId : (await showMessageBoxToMain({
            type: 'error',
            title: '拾念 SHINIAN 启动失败',
            message: rejection?.message ?? detail,
            detail: [
              `数据目录：${vaultPath}`,
              ...(recover ? ['若有该工作空间导出的恢复密钥文件和口令，可直接导入后重试。']
                : isKeyRecoveryErrorCode(nativeErrorCodeOf(error)) ? ['请先核对工作空间和原密钥。不会覆盖现有的可解密密钥。'] : []),
              ...(rejection?.detail ?? []),
              '',
              `日志：${logFilePath}`,
            ].join('\n'),
            buttons,
            defaultId: recover ? cancelId : 0,
            cancelId,
            noLink: true,
          })).response,
          choose: pickExistingVaultDirectory,
        });
      } catch {
        action = { kind: 'exit' };
      }
      if (action.kind === 'retry') {
        // 若本次初始化已落盘但 Core 启动失败，重试只能打开，不能再创建一把新钥匙。
        if (mode === 'create' && fs.existsSync(vaultJsonPathOf(vaultPath))) mode = 'open';
        continue;
      }
      if (action.kind === 'reselect') {
        vaultPath = action.vaultPath;
        mode = 'open';
        continue;
      }
      await shutdown('startup-failed', 1);
      return;
    }
  }
}

function fatal(error: unknown): void {
  const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  logLine('error', `致命错误：${detail}`);
  try {
    dialog.showErrorBox('拾念 SHINIAN 无法启动', `${detail}\n\n日志：${logFilePath}`);
  } catch {
    // 无 GUI 时忽略。
  }
  void shutdown('startup-failed', 1);
}

/* ==========================================================================
 * 入口
 * ========================================================================== */

function main(): void {
  // 在目录探测、日志、单实例锁和密钥初始化之前拒绝继承的数据库或密钥配置。
  try {
    assertNoInheritedProductionEnv();
    // 先确定一体式配置目录再请求单实例锁，系统漫游路径仅在确需回退时读取。
    initRuntimePathsBeforeSingleInstanceLock();
  } catch (error) {
    dialog.showErrorBox('拾念 SHINIAN 无法启动', error instanceof Error && error.message.startsWith('inherited_env_rejected') ?
      error.message : '无法访问启动所需的配置目录。请检查当前账户的应用数据目录和安装目录的写入权限。');
    app.exit(1);
    return;
  }

  // DESKTOP-BOOT-003D FIX-01：单实例准入同样是纯判定（lifecycleGate），单测覆盖同一份实现。
  if (decideSingleInstanceAdmission({ gotInstanceLock: app.requestSingleInstanceLock() }) === 'quit-secondary-instance') {
    console.error('[shinian-desktop] 检测到已有实例在运行，已唤起现有窗口，本进程退出（单实例模式）。');
    app.quit();
    return;
  }

  app.on('second-instance', () => {
    if (shuttingDown) {
      // 用户刚关闭窗口、旧进程尚在安全释锁时立即再次双击图标：等待收尾完成后自动重开。
      relaunchAfterShutdown = true;
      logLine('info', '停机收尾期间收到新启动请求：将在安全释锁完成后自动重新打开拾念。');
      return;
    }
    logLine('info', '检测到第二个实例启动请求，唤起并聚焦已有窗口。');
    focusMainWindow();
  });

  app.on('window-all-closed', () => {
    if (hasRecoveryPrompt()) return;
    void shutdown('window-all-closed', 0);
  });

  app.on('before-quit', (event) => {
    explicitQuitRequested = true;
    // DESKTOP-BOOT-003D FIX-01：**只要还没完成安全收尾，就继续阻止默认退出**。
    // 旧实现在 `shuttingDown === true` 时不再 preventDefault，Electron 会在停机编排
    // 还没结束时就退出进程 —— 锁释放与数据库关闭因此可能根本没跑完。
    const decision = decideBeforeQuit({ quitAllowed, shuttingDown });
    if (decision === 'allow-exit') return;
    event.preventDefault();
    if (decision === 'block-and-start-shutdown') void shutdown('before-quit', 0);
    else logLine('info', '重复 before-quit：安全收尾仍在进行，继续阻止默认退出。');
  });

  // 崩溃兜底（shell-audit MAJOR M-1）：Node/Electron 默认的未捕获异常处理会直接终止
  // 进程而不经过停机编排 —— Core utilityProcess 子进程残留、vault.lock 不释放、
  // 主内存主密钥 Buffer 不清零，与架构 §9.4「0 残留」冲突。统一转成 shutdown()。
  process.on('uncaughtException', (error: unknown) => {
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    logLine('error', `未捕获异常：${detail}`);
    void shutdown('uncaught-exception', 1);
  });
  process.on('unhandledRejection', (reason: unknown) => {
    const detail = reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason);
    logLine('error', `未处理的 Promise 拒绝：${detail}`);
    void shutdown('unhandled-rejection', 1);
  });

  void app.whenReady().then(bootstrap).catch(fatal);
}

main();
