/**
 * src/client/desktop/types.ts —— 桌面桥接（`window.shinianDesktop`）契约类型（renderer 侧唯一真源）
 *
 * 归属：`SHINIAN DESKTOP-001BC` · FRONTEND-CONTRACT
 * 权威来源：`docs/DESKTOP-001BC-CONTRACT.md` §3.1 / §3.3 / §3.5（逐字对齐，冲突以契约为准）
 * 状态：**UNVERIFIED —— 本轮只有源码与静态类型检查；未在真实 Electron 窗口里运行验证。**
 *
 * 为什么 renderer 侧独立声明一份，而不是 `import` `desktop/vaultTypes.ts`：
 *   1. `desktop/**` 是 Electron 主进程工程（`desktop/tsconfig.json`），`src/client/**` 属 Web 工程
 *      （根 `tsconfig.json` 显式 `exclude` 了 `desktop`）。renderer 依赖桌面侧模块会把两套工程绑死，
 *      还可能把主进程代码（`node:` / `electron` 依赖）拖进浏览器构建产物。
 *   2. 契约 §3.5 是本轮唯一权威形状；这里逐字复制一份，供 Antigravity 直接复用。
 *   3. renderer 只消费「结构化数据」（`VaultInfo` / `RecentVaultEntry` / `DesktopState` …），
 *      不消费 `desktop/**` 里的运行时函数、常量与错误类。
 *   因此与 `desktop/vaultTypes.ts` 的 `VaultInfo` 存在**形状重复**，这是刻意为之（见
 *   `docs/DESKTOP-001BC-FRONTEND-CONTRACT.md` §4）。任何一侧改动都必须先改契约。
 *
 * 纪律：
 *   - 只声明类型 / 无副作用常量；不 import 任何模块（含 `desktop/**`、`src/server/**`）；
 *   - 不做运行时形状校验（那是 `bridge.ts` 的职责）；不读环境、不读磁盘、不建定时器；
 *   - 不出现 `any` / `@ts-ignore` / mock 数据。
 */

// ---------------------------------------------------------------------------
// 0. 基础形状（`VaultInfo.syncFolderKind` 引用，与 `desktop/vaultTypes.ts` 逐字一致）
// ---------------------------------------------------------------------------

/** 同步盘类型（`unknown` 表示命中弱信号但无法判定具体产品）。 */
export type SyncFolderKind = 'onedrive' | 'icloud' | 'dropbox' | 'nutstore' | 'unknown';

// ---------------------------------------------------------------------------
// 1. 契约 §3.5 —— Vault / 工作空间关键类型（逐字一致）
// ---------------------------------------------------------------------------

/** Vault 元信息。`vaultPath` 是主进程校验后的确定绝对路径，不是用户原始输入字符串。 */
export interface VaultInfo {
  readonly vaultId: string;
  readonly vaultPath: string;
  readonly formatVersion: number;
  readonly schemaVersion: number;
  readonly masterKeyFingerprint: string; // 'mk1:' + 64 hex，仅指纹，非密钥
  readonly label?: string;
  readonly createdAt: string;
  readonly isSyncFolder: boolean;
  readonly syncFolderKind?: SyncFolderKind;
}

/** 最近工作空间条目（来自 `<userData>/app-config.json`，不含任何路径扫描）。 */
export interface RecentVaultEntry {
  readonly vaultId: string;
  readonly vaultPath: string;
  readonly label?: string;
  readonly lastOpenedAt: string;
  /** 该路径当前是否仍存在（仅 lstat 本层，不递归扫描）。 */
  readonly pathExists: boolean;
  /** 是否仍能识别为合法 Vault（存在 .shinian/vault.json）。 */
  readonly recognized: boolean;
  readonly isSyncFolder: boolean;
}

/** 目录探测分类（主进程 `probeVaultDirectory()` 的返回，本轮前端不直接调用）。 */
export type VaultDirectoryKind = 'absent' | 'empty' | 'existing-vault' | 'foreign-dir' | 'incompatible-newer';

/** 目录探测结果（主进程内部使用；前端仅在调试/提示文案时可能消费）。 */
export interface VaultDirectoryProbe {
  readonly kind: VaultDirectoryKind;
  readonly dirPath: string;
  readonly formatVersion: number | null;
  readonly reason: string;
}

// ---------------------------------------------------------------------------
// 2. 契约 §3.5 —— Core 生命周期 / Shell 编排状态（逐字一致）
// ---------------------------------------------------------------------------

/** 本地 Core 子进程生命周期状态。 */
export type CoreLifecycleState = 'idle' | 'starting' | 'ready' | 'stopping' | 'stopped' | 'error';

/** 工作空间初始化状态机：`no-vault → opening → ready | error`。 */
export type WorkspaceInitState = 'no-vault' | 'opening' | 'ready' | 'error';

/**
 * 主密钥保护强度**真实状态**（修订 R2，契约 §3.5 / §6.1）。
 *
 * 来源：`desktop/keyStore.ts` 的 `getKeyProtectionStatus()`；只含非敏感技术事实，
 * **不返回任何密钥材料**。前端必须如实展示，不得用"正常/绿色"掩盖降级。
 *
 * 口径（契约 §6.3 末条，任何文案都不得违反）：
 *   - 本模块只保护第 [7] 层的**主密钥信封**；
 *   - **应用隐私锁 ≠ 数据库静态加密**：`control.sqlite` / `tenant.sqlite` 仍是明文 SQLite；
 *   - 因此**任何 UI 文案都不得宣称「数据库已加密」**。
 */
export interface KeyProtectionStatus {
  readonly backend: 'safeStorage' | 'passphrase' | 'none';
  /** 操作系统安全存储是否真正可用（Electron `safeStorage.isEncryptionAvailable()`）。 */
  readonly osSecureAvailable: boolean;
  /** true = 处于降级路径或不可用，UI 必须如实告知保护强度降低。 */
  readonly degraded: boolean;
  /** 纯技术原因，**不得含密钥/令牌**，可直接展示。 */
  readonly reason: string;
}

/**
 * 结构化错误状态：只包含错误码、用户可读说明、恢复路径与 VaultError 结构化诊断，**不含密钥/令牌**。
 *
 * DESKTOP-BOOT-003C 收敛：移除未经可靠退出证明支持的自动恢复倒计时字段，
 * 完整保留 `detail` / `causeCode` / `reason` / `retryable` 等脱敏结构化诊断字段。
 */
export interface DesktopErrorState {
  readonly code: string; // 例如 vault_format_unsupported / vault_locked / core_ready_timeout
  readonly message: string; // 用户可读，不含密钥/令牌
  readonly recoveryPath: string | null;
  /** 可选：VaultError / 主进程附加的结构化诊断明细行（只读，不含密钥/令牌）。 */
  readonly detail?: readonly string[] | null;
  /** 可选：VaultError 底层系统错误码（如 EACCES / EBUSY / ENOENT）。 */
  readonly causeCode?: string | null;
  /** 可选：主进程结构化原因标识（例如 owner_unknown / writer_unknown）。 */
  readonly reason?: string | null;
  /** 可选：主进程显式声明当前错误是否可重试（未提供时由前端保守分类）。 */
  readonly retryable?: boolean;
}

/* ---------------------------------------------------------------------------
 * 2.1 FIX-C08「类型与错误契约」—— Core 停机 / 锁所有权 / 工作空间拒绝（渲染层视图）
 *
 * 与 `desktop/ipcValidators.ts` 的**同名类型逐字对应**，唯一差别：这里**每个字段都可选**（`?`）。
 * 理由：渲染层必须能解析**旧 Main**（不下发这些字段）的状态，不得因缺字段报错或把它当成
 * "已确认无问题"；缺失一律由 `status.ts` / `workspace.ts` 归一为「未知」。
 *
 * 语义分工（不得合并，否则 UI 会把"未知"说成"正常"）：
 *   - 进程侧停机结论（`DesktopCoreExitStatus`）≠ 数据库侧停机结论（`DesktopCoreStopRecord`）；
 *   - `DesktopLockOwnerView.known:false` = 旧格式 / 不可解析 / **无法确认**，不是"没有锁"；
 *   - `DesktopWorkspaceRejection.retryable:false` = 当前版本没有任何自动恢复手段（需人工处理）。
 * --------------------------------------------------------------------------- */

/** 一次 Core 停机的「进程侧」结论（与数据库侧分开记录）。 */
export interface DesktopCoreExitStatus {
  /** 退出码；未退出为 null。 */
  readonly code?: number | null;
  /** ISO8601；未发生为 null。 */
  readonly at?: string | null;
  /** 是否拿到可信退出证据（`kill()` 返回成功**不算**证据）。 */
  readonly confirmed?: boolean;
  /** 'exit-event' | 'no-child-handle' | 'already-stopped' | 'unconfirmed' | null。 */
  readonly evidence?: string | null;
  /** 'graceful' | 'terminate' | 'forced' | 'zombie' | null。 */
  readonly layer?: string | null;
}

/** 最近一次停机的完整记录：进程退出 / 退出码 / 数据库关闭 / WAL checkpoint / 锁释放 分开写。 */
export interface DesktopCoreStopRecord {
  readonly at?: string | null;
  readonly reason?: string | null;
  readonly processExited?: boolean;
  readonly exitCode?: number | null;
  readonly evidence?: string | null;
  /** 'ok' | 'failed' | 'skipped' | 'not-initialized' | 'unknown' | null。 */
  readonly dbClose?: string | null;
  /** 同上取值域；未回报为 null。 */
  readonly walCheckpoint?: string | null;
  readonly receiptGraceful?: boolean | null;
  readonly lockReleased?: boolean;
  readonly lockReleaseDetail?: string | null;
}

/** 当前 Vault 锁的所有权视图（`known:false` = 旧格式/不可解析/无法确认）。 */
export interface DesktopLockOwnerView {
  readonly known?: boolean;
  readonly lockOwnerId?: string | null;
  readonly mainInstanceId?: string | null;
  readonly generation?: number | null;
  readonly heartbeatAt?: string | null;
}

/** 工作空间拒绝原因（结构化，含 VaultError 明细与是否可重试）。 */
export interface DesktopWorkspaceRejection {
  readonly code?: string;
  readonly message?: string;
  /** `VaultError.detail` 原样保留，**不得丢弃**；无明细为 null。 */
  readonly detail?: readonly string[] | null;
  /** `VaultError.causeCode`（如 EACCES / EBUSY）；无则为 null。 */
  readonly causeCode?: string | null;
  readonly recoveryPath?: string | null;
  /** 是否允许用户在原路径重试（V0.1：锁所有者未知 → false）。 */
  readonly retryable?: boolean;
}

/** 一次性拉取的完整桌面状态（`getDesktopState()` / `shinian:desktop:state`）。 */
export interface DesktopState {
  /** 只保留当前工作空间会话的最近一次结果。旧桌面主进程可能不提供此字段。 */
  readonly lastMaintenance?:
    | { readonly kind: 'backup'; readonly result: OfflineBackupResult }
    | { readonly kind: 'restore'; readonly result: OfflineRestoreResult }
    | null;
  readonly runtimeMode: 'desktop';
  readonly offlineOnly: boolean;
  readonly appVersion: string;
  readonly electronVersion: string;
  readonly platform: string;
  readonly workspace: {
    readonly initState: WorkspaceInitState;
    readonly vault: VaultInfo | null;
    readonly recent: readonly RecentVaultEntry[];
    readonly error: DesktopErrorState | null;
    /**
     * 上一次工作空间拒绝的结构化原因（FIX-C08 加法字段，可选：旧 Main 不下发）。
     *
     * 与 `error` 的分工：`error` 是可直接展示的脱敏快照；本字段额外带
     * `VaultError.detail[]` / `causeCode` / `retryable`，用于判断"能不能重试、该怎么处理"。
     * 缺失时按「未知」处理（`null`），**不得**推断为"没有拒绝"。
     */
    readonly rejection?: DesktopWorkspaceRejection | null;
    /** 是否允许用户**在原路径**重新尝试（FIX-C08 加法字段，可选；V0.1：锁所有者未知 → false）。 */
    readonly canRetry?: boolean;
  };
  readonly core: {
    readonly state: CoreLifecycleState;
    readonly readyAt: string | null;
    /**
     * Core 当前故障（修订 R4 / DESKTOP-BOOT-003B FIX-05）。
     *
     * Main 侧始终输出此字段：当前处于故障态时为脱敏快照，成功 ready 后清回 `null`。
     * 渲染层统一经 `normalizeDesktopErrorState()` 归一，兼容尚未下发此字段的旧主进程版本。
     */
    readonly lastError?: DesktopErrorState | null;
    /**
     * 已恢复的历史故障（DESKTOP-BOOT-003B FIX-05 加法字段，完全可选）。
     * 仅用于诊断参考，**绝不参与当前是否故障的判定**。
     */
    readonly lastRecoveredError?: DesktopErrorState | null;
    /**
     * 当前 Core 实例随机 UUID（DESKTOP-BOOT-003B FIX-05 加法字段，不含端口/路径/令牌）。
     */
    readonly instanceId?: string | null;
    /**
     * **Core 实例**的生命周期代次（FIX-C08 加法字段，可选；未建立实例为 `null`）。
     * 与顶层 `generation`（Vault 代次）**不是同一个东西**，不得混用。
     */
    readonly generation?: number | null;
    /** **进程侧**停机结论（FIX-C08 加法字段，可选；缺失 = 未知，不是"已确认退出"）。 */
    readonly exitStatus?: DesktopCoreExitStatus;
    /** 最近一次停机的完整记录（FIX-C08 加法字段，可选；进程/退出码/数据库/WAL/锁 分开写）。 */
    readonly lastStop?: DesktopCoreStopRecord;
    /** 当前 Vault 锁的所有权视图（FIX-C08 加法字段，可选；`known:false` = 无法确认）。 */
    readonly lockOwner?: DesktopLockOwnerView;
  };
  /**
   * 主密钥保护强度真实状态（修订 R2）。
   *
   * 契约 §3.5 以 inline 形式给出该字段；此处用等价的具名 `KeyProtectionStatus`
   * （形状逐字一致，与 §6.1 的 `getKeyProtectionStatus()` 返回值同源），避免同一形状两处漂移。
   * 前端在启动入口 / 设置页必须如实渲染：`degraded === true` 或 `backend === 'none'` 时给出明确提示。
   */
  readonly keyProtection: KeyProtectionStatus;
  /** Vault 生命周期代次：每次切换/重开 Vault 递增；旧代次的 IPC 请求一律拒绝。 */
  readonly generation: number;
}

/** 主进程推给 renderer 的工作空间 / Core 变化事件（`shinian:vault:changed`）。 */
export type WorkspaceChangedEvent =
  | { readonly type: 'workspace:opening'; readonly generation: number; readonly vaultPath: string }
  | { readonly type: 'workspace:ready'; readonly generation: number; readonly vault: VaultInfo }
  | { readonly type: 'workspace:error'; readonly generation: number; readonly error: DesktopErrorState }
  | { readonly type: 'core:state'; readonly generation: number; readonly state: CoreLifecycleState }
  | { readonly type: 'core:error'; readonly generation: number; readonly error: DesktopErrorState };

// ---------------------------------------------------------------------------
// 3. 契约 §3.1 —— 001A 既有 7 方法用到的返回类型
//    （契约正文只点名 `PdfFilePick` / `OfflineBackupResult` / `AppMeta`，形状取自
//     `desktop/preload.cts` 的 `ShinianDesktopApi` 定义，字段一字不改）
// ---------------------------------------------------------------------------

/** `pickPdfFile()` 的返回：用户经原生对话框选中的 PDF（含主进程算好的 sha256）。 */
export interface PdfFilePick {
  readonly path: string;
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

/**
 * `runOfflineBackup()` 的返回。
 *
 * `mode`：`builtin-offline` = 内置停机一致备份（开发态/打包态统一）；
 * 保留 `dev-cli` / `packaged-unavailable` 兼容旧主进程。
 */
export interface OfflineBackupResult {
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

export type BackupBundleKind = 'offline-backup' | 'pre-restore' | 'pre-migration';

export interface OfflineBackupSummaryItem {
  readonly bundleName: string;
  readonly bundlePath: string;
  readonly kind: BackupBundleKind;
  readonly createdAt: string;
  readonly appVersion: string | null;
  readonly vaultId: string | null;
  readonly vaultLabel: string | null;
  readonly masterKeyFingerprint: string | null;
  readonly fileCount: number;
  readonly attachmentCount: number;
  readonly totalBytes: number;
  readonly manifestSha256: string | null;
  readonly restorable: boolean;
  readonly note: string | null;
}

export interface OfflineRestoreResult {
  readonly ok: boolean;
  readonly restoredFrom: string | null;
  readonly safetyBackupPath: string | null;
  readonly restoredFiles: number;
  readonly restoredAttachments: number;
  readonly manifestSha256: string | null;
  readonly code: string | null;
  readonly message: string;
}

export interface RecoveryKeyExportResult {
  readonly saved: boolean;
  readonly canceled: boolean;
  readonly filePath: string | null;
  readonly vaultId: string | null;
  readonly masterKeyFingerprint: string | null;
  readonly createdAt: string | null;
  readonly message: string;
}

export interface RecoveryKeyImportResult {
  readonly imported: boolean;
  readonly canceled: boolean;
  readonly vaultId: string | null;
  readonly masterKeyFingerprint: string | null;
  readonly backend: 'safeStorage' | 'passphrase' | null;
  readonly matchesActiveVault: boolean;
  readonly message: string;
}

/** `getAppMeta()` 的返回：只含非敏感版本/平台信息与当前 vaultId。 */
export interface AppMeta {
  readonly appVersion: string;
  readonly electronVersion: string;
  readonly platform: string;
  readonly runtimeMode: 'desktop';
  readonly offlineOnly: boolean;
  readonly vaultId: string | null;
}

/** 外链打开的返回（`openExternalUrl()`）。 */
export interface OpenExternalResult {
  readonly ok: boolean;
  readonly reason?: string;
}

// ---------------------------------------------------------------------------
// 4. 契约 §3.1 —— 渲染进程可见 API 面（11 个 invoke 方法 + 1 个事件订阅）
//    不得新增第 12 个方法；不得暴露 invoke / ipcRenderer / fs / child_process / process。
// ---------------------------------------------------------------------------

/** 001A 既有 7 个方法（通道名与返回形状一字不得改）。 */
export interface ShinianDesktopApiV1 {
  selectVaultDir(): Promise<string | null>;
  switchVault(vaultId: string): Promise<VaultInfo>;
  getVaultInfo(): Promise<VaultInfo | null>;
  pickPdfFile(): Promise<PdfFilePick | null>;
  runOfflineBackup(): Promise<OfflineBackupResult>;
  openExternalUrl(url: string): Promise<OpenExternalResult>;
  getAppMeta(): Promise<AppMeta>;
}

/** 001BC 新增 4 个方法 + 1 个事件订阅。 */
export interface ShinianDesktopApiV2 extends ShinianDesktopApiV1 {
  /** 在「用户已经通过原生对话框选择过的目录」上创建新 Vault。 */
  createVault(options: { dirPath: string; label?: string }): Promise<VaultInfo>;
  /** 打开既有 Vault（同一目录已被本应用打开 → 返回同一会话，不重复启动写入者）。 */
  openVault(options: { dirPath: string }): Promise<VaultInfo>;
  /** 最近工作空间列表（来自 userData/app-config.json，不含任何路径扫描）。 */
  getRecentVaults(): Promise<RecentVaultEntry[]>;
  /** 一次性拉取完整桌面状态（初始化状态 + Vault + Core + 错误）。 */
  getDesktopState(): Promise<DesktopState>;
  /** 订阅工作空间 / Core 状态变化；返回取消订阅函数。 */
  onWorkspaceChanged(listener: (event: WorkspaceChangedEvent) => void): () => void;
}

/** 阶段三新增 4 个方法（内置停机备份列表/恢复 + 恢复密钥导出/导入）。 */
export interface ShinianDesktopApiV3 extends ShinianDesktopApiV2 {
  listOfflineBackups(): Promise<OfflineBackupSummaryItem[]>;
  restoreOfflineBackup(options: { bundlePath: string; expectedManifestSha256?: string }): Promise<OfflineRestoreResult>;
  exportRecoveryKey(options: { passphrase: string }): Promise<RecoveryKeyExportResult>;
  importRecoveryKey(options: { passphrase: string; allowOtherVault?: boolean }): Promise<RecoveryKeyImportResult>;
}

/** 最终对外类型。 */
export type ShinianDesktopApi = ShinianDesktopApiV3;

// ---------------------------------------------------------------------------
// 5. 全局声明
//    `window.shinianDesktop` **必须可选**：Web 模式下它根本不存在。
//    renderer 读取前一律先过 `bridge.ts` 的运行时形状探测，禁止直接解引用。
// ---------------------------------------------------------------------------

declare global {
  interface Window {
    /** Electron preload 通过 `contextBridge.exposeInMainWorld` 注入；Web 模式下为 `undefined`。 */
    shinianDesktop?: ShinianDesktopApi;
  }
}
