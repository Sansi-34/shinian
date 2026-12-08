# DESKTOP-001BC · 共享设计契约（并行工作流唯一接口约定）

> 任务：`SHINIAN DESKTOP-001BC` — Electron 桌面基座（001B）+ 本地 Vault 工作空间（001C）合并推进
> 前置：`output/desktop-001a/SHINIAN-DESKTOP-001A.md`（已完成，`desktop/*` 与 `src/core/*` 已存在）
> 依据：`docs/SHINIAN-LOCAL-FIRST-ARCHITECTURE.md` §6 / §9.2 / §9.3；`docs/DESKTOP-001A-CONTRACT.md`；`docs/DESKTOP-001A-VAULT-CONTRACT.md`
> 负责人：Lead · 并行工作流：SHELL-IPC / CORE-LIFECYCLE / VAULT-WORKSPACE / KEYSTORE / FRONTEND-CONTRACT
> 日期：2026-11-30 · Asia/Shanghai · 项目：`D:\联动日程表`

---

## 0. 硬性纪律（违反即任务失败）

1. **本轮只允许**：源码开发、静态分析、不触发业务运行的类型检查（`npm run typecheck`、`npx tsc -p desktop/tsconfig.json --noEmit`、`npx tsc -p tsconfig.core.json --noEmit`、`node --check`）、构建配置编写、接口文档编写。
2. **本轮禁止**：启动 Electron；启动 Fastify 服务；打开任何真实数据库；执行数据库迁移；运行 E2E / 动态业务测试；读取真实私人密钥（`db/master.key`）；调用真实模型；`npm install` / `npm ci` / 下载 electron；`git add` / `commit` / `push` / `reset` / `clean`；Docker / VPS / GitHub Actions / 远程测试。
3. **未运行验证的功能一律标 `UNVERIFIED`**。禁止把「源码完成」写成「桌面软件运行通过」。
4. **安全门禁不变**：`P0-01` 保持 **OPEN**；`P0-02` 仅停机灾备范围 CLOSED；`P0-03` 仅第三方工具执行关闭范围 CLOSED。桌面原型**强制禁止真实远程模型请求**与未经验证的本机模型代理出站。第三方 MCP 执行持续关闭。**不得借桌面化绕过任何既有安全要求。**
5. **`scripts/**`、`drizzle/**`、`db/**`、`backups/**`、`.env*` 本轮只读，禁止修改。**
6. **不改既有公共导出语义**：所有 `src/**` 既有导出面只增不改。`src/client/**` 既有页面布局/色彩/组件不得大改。
7. 所有文件 UTF-8 无 BOM。新增文件不得包含真实密钥、令牌或个人信息。
8. **编码纪律**：读写 `desktop/**`、`src/**`、`docs/**` 等 UTF-8 文件时，必须使用 `read` / `write` / `edit` 工具。**禁止用 PowerShell `Get-Content` / `Set-Content` / `Out-File` 读写这些文件**（会破坏中文注释编码）。PowerShell 只用于列目录、grep、跑 `tsc`/`node --check`。

---

## 1. 文件所有权（严格不重叠，禁止跨域修改）

| 工作流 | 独占文件范围 |
| --- | --- |
| **SHELL-IPC** | `desktop/main.ts`、`desktop/preload.cts`、`desktop/ipcValidators.ts` |
| **CORE-LIFECYCLE** | `desktop/coreRunner.ts`、`desktop/coreLifecycle.ts`（新增） |
| **VAULT-WORKSPACE** | `desktop/vaultManager.ts`、`desktop/vaultTypes.ts`、`desktop/migrationGate.ts`（新增） |
| **KEYSTORE** | `desktop/keyStore.ts`、`desktop/recoveryKey.ts`（新增） |
| **FRONTEND-CONTRACT** | `src/client/desktop/**`（新增）、`docs/DESKTOP-001BC-FRONTEND-CONTRACT.md` |
| **Lead** | 本契约、`electron-builder.yml`、`desktop/tsconfig.json`、`desktop/types/*.d.ts`、`package.json`、`output/desktop-001bc/**`、全局静态检查与交付报告 |

**`src/server/**`、`src/db/**`、`src/core/**` 本轮只读**（001A 已完成，本轮不动）。若确实必需改动，先停下向 Lead 报告，不得自行修改。

---

## 2. DESKTOP-001A 已交付基线（本轮不再重复建设）

已存在且**必须复用、不得重写**：

| 能力 | 位置 | 本轮态度 |
| --- | --- | --- |
| `initDatabase()` / `closeAllDatabases()` / `isDatabaseInitialized()` | `src/db/db.ts` | 只读复用 |
| `createApp(config) → RunningCore` | `src/server/index.ts` | 只读复用 |
| `RuntimeConfig` / `KeyProvider` / `RuntimeMode` / `resolveOfflineOnly()` / `validateRuntimeConfig()` | `src/core/runtimeConfig.ts` | 只读复用 |
| 进程级模式、离线门禁、实例身份、回环判定 | `src/core/runtimeState.ts` | 只读复用 |
| `utilityProcess` 子进程唯一入口（init/ready/error/stopped 协议） | `src/core/desktopCoreEntry.ts` | 只读复用 |
| Vault 路径契约 `vaultPathsFor()` / `ensureVaultLayout()` / `assertNoLinkChain()` | `desktop/vaultManager.ts` | 复用 + 只增 |
| `createVault()` / `openVault()` / `acquireVaultLock()` / `detectSyncFolder()` | `desktop/vaultManager.ts` | 复用 + 只增 |
| `AppConfig` / `loadAppConfig()` / `saveAppConfig()` / `recordVaultOpened()` / `findRecentVault()` | `desktop/vaultManager.ts` | 复用 + 只增 |
| `safeStorage` + scrypt/AES-256-GCM 信封、`mk1:` 指纹 | `desktop/keyStore.ts` | 复用 + 只增 |
| `forkCore()` / 三层停机 / 20s 握手 / 崩溃重启一次 | `desktop/coreRunner.ts` | 复用 + 只增 |

**禁止**：新建第二套 Vault 管理器、第二套密钥存储、第二套 Core 启动器、第二套数据库初始化。

---

## 3. 最终 IPC 接口面（唯一权威，全部工作流必须逐字对齐）

### 3.1 渲染进程可见 API：`window.shinianDesktop`

共 **11 个 invoke 方法 + 1 个事件订阅**。**不得新增第 12 个方法**，不得暴露泛型 `invoke`、`ipcRenderer`、`fs`、`child_process`、`process`、令牌、主密钥。

```ts
/** 001A 既有 7 个（通道名与返回形状一字不得改） */
interface ShinianDesktopApiV1 {
  selectVaultDir(): Promise<string | null>;
  switchVault(vaultId: string): Promise<VaultInfo>;
  getVaultInfo(): Promise<VaultInfo | null>;
  pickPdfFile(): Promise<PdfFilePick | null>;
  runOfflineBackup(): Promise<OfflineBackupResult>;
  openExternalUrl(url: string): Promise<{ ok: boolean; reason?: string }>;
  getAppMeta(): Promise<AppMeta>;
}

/** 001BC 新增 4 个 + 1 个事件订阅 */
interface ShinianDesktopApiV2 extends ShinianDesktopApiV1 {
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

export type ShinianDesktopApi = ShinianDesktopApiV2;
```

### 3.2 通道名（invoke）

| # | 常量 | 通道字面量 | 入参 schema | 返回 | 需要活跃 Vault |
| --- | --- | --- | --- | --- | --- |
| 1 | `vaultSelectDir` | `shinian:vault:select-dir` | `z.undefined()` | `string \| null` | 否 |
| 2 | `vaultSwitch` | `shinian:vault:switch` | `{ vaultId: uuid }` | `VaultInfo` | 否 |
| 3 | `vaultInfo` | `shinian:vault:info` | `z.undefined()` | `VaultInfo \| null` | 否 |
| 4 | `filePickPdf` | `shinian:file:pick-pdf` | `z.undefined()` | `PdfFilePick \| null` | **是** |
| 5 | `backupRunOffline` | `shinian:backup:run-offline` | `z.undefined()` | `OfflineBackupResult` | **是** |
| 6 | `shellOpenExternal` | `shinian:shell:open-external` | `{ url: 1..2048 }` | `{ ok, reason? }` | 否 |
| 7 | `appMeta` | `shinian:app:meta` | `z.undefined()` | `AppMeta` | 否 |
| 8 | `vaultCreate` | `shinian:vault:create` | `{ dirPath: 1..4096, label?: 1..120 }` | `VaultInfo` | 否 |
| 9 | `vaultOpen` | `shinian:vault:open` | `{ dirPath: 1..4096 }` | `VaultInfo` | 否 |
| 10 | `vaultRecent` | `shinian:vault:recent` | `z.undefined()` | `RecentVaultEntry[]` | 否 |
| 11 | `desktopState` | `shinian:desktop:state` | `z.undefined()` | `DesktopState` | 否 |

### 3.3 推事件通道（main → renderer）

| 常量 | 通道字面量 | 载荷 |
| --- | --- | --- |
| `workspaceChanged` | `shinian:vault:changed` | `WorkspaceChangedEvent`（见 §3.5） |

- 只 `webContents.send` 给**已登记可信**的 `webContentsId`；订阅由 preload 的 `onWorkspaceChanged` 内部 `ipcRenderer.on` 实现，**listener 不得直传 renderer 对象以外的能力**，取消订阅必须 `removeListener`。
- 事件载荷**只含非敏感状态**，不含令牌、端口、主密钥、绝对路径以外的凭据。

### 3.4 目录路径授予（新增硬安全要求）

- `createVault` / `openVault` 的 `dirPath` **必须命中主进程的会话内路径授予表** `approvedDirGrants`：
  - 来源 A：`vaultSelectDir` / 原生 `dialog.showOpenDialog` 返回的目录；
  - 来源 B：`AppConfig.vaults` 中已记录的最近工作空间路径；
  - 其它来源一律 `ipc_path_not_granted` 拒绝。
- 目的：渲染进程**无法**用任意路径探测文件系统（禁止任意文件系统访问）。
- 授予表为**当前进程内**内存集合，不落盘、不入日志；`switchVault` 不改写授予表。

### 3.5 关键类型（`desktop/vaultTypes.ts` + `desktop/coreLifecycle.ts` + `desktop/main.ts` 共同遵守）

```ts
// —— Vault（vaultTypes.ts，VAULT-WORKSPACE 负责人提供）——
export interface VaultInfo {
  readonly vaultId: string;
  readonly vaultPath: string;
  readonly formatVersion: number;
  readonly schemaVersion: number;
  readonly masterKeyFingerprint: string;   // 'mk1:' + 64 hex，仅指纹，非密钥
  readonly label?: string;
  readonly createdAt: string;
  readonly isSyncFolder: boolean;
  readonly syncFolderKind?: SyncFolderKind;
}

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

export type VaultDirectoryKind = 'absent' | 'empty' | 'existing-vault' | 'foreign-dir' | 'incompatible-newer';

export interface VaultDirectoryProbe {
  readonly kind: VaultDirectoryKind;
  readonly dirPath: string;
  readonly formatVersion: number | null;
  readonly reason: string;
}

// —— Core 生命周期（coreLifecycle.ts，CORE-LIFECYCLE 负责人提供）——
export type CoreLifecycleState = 'idle' | 'starting' | 'ready' | 'stopping' | 'stopped' | 'error';

// —— Shell 编排状态（main.ts，SHELL-IPC 负责人提供，类型定义放 ipcValidators.ts 或 main.ts）——
export type WorkspaceInitState = 'no-vault' | 'opening' | 'ready' | 'error';

export interface DesktopErrorState {
  readonly code: string;          // 例如 vault_format_unsupported / vault_locked / core_ready_timeout
  readonly message: string;       // 用户可读，不含密钥/令牌
  readonly recoveryPath: string | null;
}

export interface DesktopState {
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
  };
  readonly core: {
    readonly state: CoreLifecycleState;
    readonly readyAt: string | null;
    /**
     * 修订 R4（Lead，2026-11-30）：Core 最近一次错误。原设计只在 `core:error` 事件里携带，
     * 窗口重载/重连后原因会丢失，用户只能看到「出错」而看不到「为什么」。
     * 这是**加字段**，不新增 IPC 方法。
     */
    readonly lastError: DesktopErrorState | null;
  };
  /**
   * 主密钥保护强度**真实状态**（来自 `desktop/keyStore.ts` 的 `getKeyProtectionStatus()`）。
   *
   * 修订 R2（Lead，2026-11-30）：契约 §3.1 规定「不得新增第 12 个 IPC 方法」，而 §6.1 又要求
   * 把保护强度如实展示给用户。解法是**只加字段、不加方法**：把它并入 `getDesktopState()` 返回体，
   * 由 FRONTEND-CONTRACT 在启动入口/设置页渲染。这样既满足「不扩 IPC 面」，又让 R7
   *（"可能以为加密其实未加密"）有真实的 UI 暴露点。
   */
  readonly keyProtection: {
    readonly backend: 'safeStorage' | 'passphrase' | 'none';
    readonly osSecureAvailable: boolean;
    /** true = 处于降级/不可用路径，UI 必须如实告知保护强度降低。 */
    readonly degraded: boolean;
    /** 纯技术原因，**不得含任何密钥材料**。 */
    readonly reason: string;
  };
  /** Vault 生命周期代次：每次切换/重开 Vault 递增；旧代次的 IPC 请求一律拒绝。 */
  readonly generation: number;
}

export type WorkspaceChangedEvent =
  | { readonly type: 'workspace:opening'; readonly generation: number; readonly vaultPath: string }
  | { readonly type: 'workspace:ready'; readonly generation: number; readonly vault: VaultInfo }
  | { readonly type: 'workspace:error'; readonly generation: number; readonly error: DesktopErrorState }
  | { readonly type: 'core:state'; readonly generation: number; readonly state: CoreLifecycleState }
  | { readonly type: 'core:error'; readonly generation: number; readonly error: DesktopErrorState };
```

### 3.6 IPC 错误码（`ipcValidators.ts`，只增）

既有：`ipc_untrusted_sender` / `ipc_frame_origin_rejected` / `ipc_invalid_input` / `ipc_vault_not_open` / `ipc_vault_mismatch` / `ipc_handler_failed`。

新增：
`ipc_path_not_granted`（路径不在授予表）、`ipc_generation_stale`（请求代次已过期）、
`ipc_vault_busy`（切换进行中）、`ipc_unsupported_in_state`（当前生命周期状态不允许该操作）。

### 3.7 IPC 校验链（每次调用必须全过，顺序固定）

1. `senderFrame` 为主框架（非子框架、非 iframe）；
2. `senderFrame.url` 的**精确 origin** 命中白名单（仅 `http://127.0.0.1:<当前端口>`）；
3. `webContentsId` 在**可信窗口白名单**内；
4. 入参 Zod Schema 校验（`strict`，多余字段拒绝）；
5. **当前活跃 Vault** 满足通道要求（`requiresActiveVault`）；
6. **Vault 生命周期代次**与调用时快照一致，否则 `ipc_generation_stale`；
7. **当前授权范围**（路径授予表 / 外链协议白名单）满足。

**未授权请求默认拒绝**，不得降级为「忽略校验」。

### 3.8 渲染进程如何访问 Core：**同源相对路径，不暴露端口/baseUrl**（修订 R5）

这个问题被 FRONTEND-CONTRACT 正确地提了出来（「renderer 拿不到 Core base URL」），答案是**根本不需要 baseUrl**：

- 主窗口是 `window.loadURL('http://127.0.0.1:<port>/')` —— **渲染进程自身的 origin 就是 Core 的 origin**；
- 因此 `api.ts` 的所有请求必须是**同源相对路径**（`fetch('/api/...')`），而不是绝对 URL 拼接；
- 桌面令牌由主进程经 `session.webRequest.onBeforeSendHeaders` **按 webContentsId 精确注入**，
  只有发往 `http://127.0.0.1:<当前端口>` 的请求才会被注入；相对路径天然命中该 origin；
- 所以 `DesktopState` / `AppMeta` 里**不出现** `port` / `baseUrl`，**也不允许**为了「方便」把它加进去 ——
  那等于把令牌注入的判定点暴露给页面侧拼接，且会让「禁止加载任意远程页面」的边界变模糊。

Web 模式下相对路径同样成立（同源由部署决定）。因此 `api.ts` 的传输层抽象**不需要**按模式切换 base URL，
只需要：① 保持相对路径；② 在桌面模式下不做「未登录 → 跳登录页」的强制重定向。

结论（给 Antigravity）：**不要**新增 baseUrl 能力，**不要**新增第 12 个 IPC 方法。

### 3.9 错误码集合的边界（回应 G2）

§3.6 只定义 **IPC 层**的 10 个码。渲染进程还**可能**收到以下**透传**码，它们不属于 IPC 层、但必须能被显示：

- Vault 层（`VAULT_ERROR_CODES`）：`vault_path_unsafe` / `vault_already_exists` / `vault_locked` /
  `vault_format_unsupported` / `vault_key_missing` / `vault_key_corrupt` / `vault_fingerprint_mismatch` /
  `vault_corrupt` 等；
- Core 层：`core_ready_timeout` / `core_fork_failed` / `core_entry_missing` / `core_stopped_unconfirmed` /
  `core_previous_not_stopped` / `core_error_requires_reset` 等。

**处理规则（硬要求）**：前端对未知码必须走「原样展示错误码 + 通用可读说明」的兜底，**不得**吞掉、
不得显示为成功、不得用 `switch` 的 `default` 静默处理成「未知错误，请重试」以外的行为。

---

## 4. Core 生命周期状态机契约（CORE-LIFECYCLE 交付）

`desktop/coreLifecycle.ts` 新建，纯状态机（**不 import electron**，可独立 `tsc` 校验）。

### 4.1 状态

`idle → starting → ready → stopping → stopped`，任意非终态可进入 `error`。

### 4.2 合法迁移表（其余一律 `illegal_transition` 抛错）

| from | 允许的 to |
| --- | --- |
| `idle` | `starting`, `error` |
| `starting` | `ready`, `stopping`, `error` |
| `ready` | `stopping`, `error` |
| `stopping` | `stopped`, `error` |
| `stopped` | `starting`, `error` |
| `error` | `idle`（**仅**经显式 `reset()`），`error` 自身幂等 |

> **修订 R1（Lead，2026-11-30）**：原表缺 `starting → stopping`。真实运行时存在这条边 ——
> `waitForReady()` 20s 超时、或用户在握手完成前切换/关闭工作空间，都需要在 `starting`
> 期间发起停机。若强行绕行（`starting → error → reset() → idle`），shell 侧会观察到
> 「启动中 → 报错 → 空闲」的伪错误序列，向用户呈现一次并不存在的故障。
> 因此补入 `starting → stopping`。语义不变：`stopping → stopped` 仍只允许在**确认退出**后发生。
> 同时明确 `error` 的唯一出路是显式 `reset()` → `idle`（不是直接 `error → starting`），
> 且 `reset()` 后必须重新经 `beginStart()` 才能进入 `starting`。

### 4.3 硬约束

1. **禁止静默回退**：`error` 不得自动转 `ready`，不得自动切换到其它工作空间或生产数据库。
2. **写入者互斥**：`canStartWriter` 仅在 `state ∈ {idle, stopped}` 时为 `true`。`stopping` 期间 `beginStart()` 必须抛 `core_previous_not_stopped`（**不能确认旧 Core 停止时禁止启动新的 Vault 写入者**）。
3. `stopping → stopped` 只允许在**确认退出**后发生；未在兜底窗口内确认 → `error`（zombie），并置 `canStartWriter = false`。
4. `markError(code, message)` 幂等；错误码不含密钥/令牌/路径凭据。
5. 提供 `subscribe(listener)` 返回取消订阅；状态变化时必须通知。
6. 提供 `mapRunnerStateToLifecycle(s)`：`idle→idle`、`forking→starting`、`ready→ready`、`stopping→stopping`、`stopped→stopped`、`crashed→error`。
   **`coreRunner.ts` 既有 `CoreRunnerState` 字面量不得改名**（001A 证据与契约兼容）。

### 4.4 `desktop/coreRunner.ts` 只增要求

- 不得改变 `forkCore()` 签名、消息协议、三层停机语义。
- 新增只读观测：`getLifecycleSnapshot(): { state: CoreLifecycleState; since: string; lastError: DesktopErrorLike | null }`（由内部状态机驱动）。
- 保持「密钥只走 init 消息、不进 argv/env/日志」不变。

---

## 5. Vault 工作空间契约（VAULT-WORKSPACE 交付）

### 5.1 目录规范（**不得增删层级**，与 001A 一致）

```text
<UserVault>/
  .shinian/
    vault.json            # vaultId, formatVersion, schemaVersion, createdAt, masterKeyFingerprint
    control.sqlite
    tenant.sqlite
    attachments/
    cache/
    backups/
    locks/vault.lock
  exports/
```

本机配置与密钥独立于 Vault：`<userData>/app-config.json`、`<userData>/keystore/<vaultId>.key.enc`、`<userData>/logs/`。

### 5.2 只增 API（`vaultManager.ts`）

```ts
/** 分类探测目标目录，供 create/open 前置判断；只 lstat 本层，不递归、不扫描父目录。 */
export function probeVaultDirectory(dirPath: string): VaultDirectoryProbe;

/** 最近工作空间列表（app-config.json 的 vaults，按 lastOpenedAt 降序，最多 MAX_RECENT_VAULTS）。 */
export function listRecentVaults(config: AppConfig): RecentVaultEntry[];

/** 重复打开识别：同一 vaultId 已在本进程打开 → 返回描述；否则 null。 */
export function detectDuplicateOpen(vaultId: string, activeVaultId: string | null): {
  readonly duplicate: boolean;
  readonly reason: 'already-active' | 'locked-by-self' | null;
} | null;

/** 崩溃后残留锁的安全识别与回收（**绝不未经验证直接删除锁文件**）。 */
export async function recoverAfterCrash(info: VaultInfo): Promise<{
  readonly recovered: boolean;
  /**
   * 修订 R3（Lead，2026-11-30）：原 4 值无法让 SHELL 区分「等一会可重试」与「别的实例/别的机器正持有」，
   * 而这两种情形给用户的提示和后续动作完全不同，靠字符串 `detail` 判断不可接受。故扩为 6 值：
   *  - `no-lock`             无锁文件
   *  - `stale-reclaimed`     已确认陈旧并回收（唯一会删除锁的情形）
   *  - `live-owner`          持有者确认存活（**仅限同机**：本机 PID 存活且已登记）
   *  - `retained-in-grace`   PID 已死但仍在宽限窗口内 → **保留**，稍后可重试
   *  - `other-owner`         锁属于**另一个 Vault** 或**另一台主机**（hostname 不匹配）→ **保留**，禁止回收
   *  - `unparsable-retained` 锁不可解析/不可读 → **保留**
   */
  readonly action:
    | 'no-lock'
    | 'stale-reclaimed'
    | 'live-owner'
    | 'retained-in-grace'
    | 'other-owner'
    | 'unparsable-retained';
  readonly detail: string;
}>;
```

### 5.3 硬约束（逐条必须落实并可静态举证）

1. 路径规范化 + 防目录穿越（拒绝 `..`、UNC、保留设备名、尾部空格/点）。
2. 防符号链接与 Windows Junction 逃逸（复用 `assertNoLinkChain()`，**禁止回退字面路径**）。
3. 防不同 Vault 数据混用（`vaultId` 绑定 + 代次校验）。
4. 防重复打开同一 Vault（进程内 `activeLocks` + 跨进程 PID 锁）。
5. Vault 排他锁 + 心跳（复用既有实现，不改语义）。
6. 崩溃后残留锁**安全识别**：PID 存活 → 拒绝；PID 已死且超过 `LOCK_UNPARSABLE_GRACE_MS` → 才可回收；**不可解析锁在宽限期内保留并报 `unparsable-retained`**。
7. 拒绝旧版本软件打开不兼容的新版本 Vault（`formatVersion >` 支持版本 → `vault_format_unsupported`）。
8. 禁止将活跃 SQLite 作为多设备同步协议；不开发云同步。
9. **不得未经用户选择就扫描私人目录**：所有路径来自原生对话框或 app-config，无任何 `readdir` 扫描用户主目录逻辑。

### 5.4 迁移门禁（`desktop/migrationGate.ts` 新建）

```ts
export type MigrationGateAction = 'proceed' | 'blocked';

export type MigrationGateBlockerCode =
  | 'writers_not_stopped'
  | 'snapshot_failed'
  | 'schema_unsupported'
  | 'pending_unknown'
  | 'not_a_vault';

export interface MigrationGateDecision {
  readonly action: MigrationGateAction;
  readonly code: MigrationGateBlockerCode | null;
  readonly message: string;
  /** 失败时给用户的恢复路径（备份目录 / 回滚说明），无则 null。 */
  readonly recoveryPath: string | null;
  readonly pendingMigrations: readonly string[];
  readonly snapshot: { readonly taken: boolean; readonly snapshotPath: string | null; readonly sha256: string | null };
}

export async function evaluateMigrationGate(input: {
  readonly vault: VaultInfo;
  /** 必须由 SHELL 依据 CoreLifecycleState === 'stopped' && !canStartWriter 提供，不得由本模块推断。 */
  readonly writersConfirmedStopped: boolean;
  readonly backupsDir: string;
}): Promise<MigrationGateDecision>;
```

**顺序硬约束**：① 判断版本 → ② 确认所有写入者已停止 → ③ 完成符合 P0-02 要求的升级前快照 → ④ 才允许 proceed。

- 任一前置不满足 → 立即 `blocked`，**不得继续**。
- 快照：只读复制 `control.sqlite` / `tenant.sqlite` / `vault.json` 到 `<backupsDir>/pre-migration-<ts>/`，输出 `manifest.json` + 逐文件 SHA-256；**不打开数据库**（不 `openDatabase`、不 `PRAGMA`），WAL/SHM 存在时说明一致性无法保证并 `blocked`（`snapshot_failed`）。
- **模块导入期零迁移**：不得在 import 时打开数据库或执行任何迁移；本模块只做判定与只读复制。
- 迁移失败时：停止并提供恢复路径（快照目录），**不回滚到其它工作空间、不回退到生产数据库**。

---

## 6. 密钥存储契约（KEYSTORE 交付）

复用 001A：`safeStorage` 信封（Windows DPAPI）优先，`scrypt` 口令派生 KEK + AES-256-GCM 信封为降级路径，两者皆不可用 → **抛错，无明文兜底**。

### 6.1 只增 API（`keyStore.ts`）

```ts
export interface KeyProtectionStatus {
  readonly backend: 'safeStorage' | 'passphrase' | 'none';
  /** 操作系统安全存储是否真正可用（Electron safeStorage.isEncryptionAvailable()）。 */
  readonly osSecureAvailable: boolean;
  /** true = 当前处于降级路径，UI 必须如实告知用户保护强度降低。 */
  readonly degraded: boolean;
  readonly reason: string;
}

/** 供设置页 / 启动提示如实展示；不得返回任何密钥材料。 */
export function getKeyProtectionStatus(): KeyProtectionStatus;
```

### 6.2 恢复密钥接口契约（`desktop/recoveryKey.ts` 新建，**只定契约，不做完整向导**）

```ts
export interface RecoveryKeyEnvelope {
  readonly formatVersion: 1;
  readonly vaultId: string;
  readonly kdf: 'scrypt';
  readonly saltB64: string;
  readonly scrypt: { readonly N: number; readonly r: number; readonly p: number };
  readonly cipher: 'aes-256-gcm';
  readonly ivB64: string;
  readonly wrappedKeyB64: string;
  readonly masterKeyFingerprint: string;
  readonly createdAt: string;
}

export interface RecoveryKeyApi {
  createRecoveryEnvelope(vaultId: string, masterKey: Buffer, passphrase: string): Promise<RecoveryKeyEnvelope>;
  verifyRecoveryEnvelope(envelope: RecoveryKeyEnvelope): { ok: boolean; reason: string };
  unlockWithRecoveryKey(envelope: RecoveryKeyEnvelope, passphrase: string): Promise<Buffer>;
}
```

**本轮必须**：类型 + 校验函数（纯函数）+ **未实现即抛 `recovery_not_implemented` 的显式桩**（禁止静默假装可用），并文档标注「本轮建立接口契约，不开发完整恢复向导」。

### 6.3 红线

- 主密钥不得明文存入 Vault；不得进入 Renderer；不得通过 argv 传输；不得写日志/磁盘。
- **不得静默生成新密钥覆盖旧加密数据**（密钥缺失 → 明确失败）。
- 保留既有加密格式与 `mk1:` 指纹兼容。
- **应用隐私锁 ≠ 数据库静态加密**：文档必须明确写清，不得宣称「数据库已加密」。

---

## 7. 前端接入契约（FRONTEND-CONTRACT 交付）

### 7.1 新增文件（**本轮不得大改既有页面**）

```
src/client/desktop/types.ts        # 与 §3.5 逐字一致的公共类型（唯一真源，供 Antigravity 复用）
src/client/desktop/bridge.ts       # isDesktopRuntime() / getDesktopBridge() / 能力检测 / Web 模式安全降级
src/client/desktop/workspace.ts    # 工作空间操作封装（create/open/switch/recent/state/订阅）
src/client/desktop/WorkspaceEntryPage.tsx  # 最小启动/工作空间入口界面
src/client/desktop/WorkspaceEntryPage.module.css
docs/DESKTOP-001BC-FRONTEND-CONTRACT.md    # 给 Antigravity 的接入说明
```

### 7.2 硬约束

1. `bridge.ts` 必须能在 **Web 模式**安全运行：`window.shinianDesktop === undefined` 时 `isDesktopRuntime() === false`，所有封装返回明确 `desktop_unavailable`，**绝不抛未捕获异常、绝不 polyfill 假能力**。
2. 区分运行模式：`getRuntimeMode(): 'web' | 'desktop'`。
3. 类型必须与 §3.5 逐字一致；若发现不一致，**以本契约为准并向 Lead 报告**。
4. **桌面模式不强制使用 Web 登录页**：优先**只新增文件**实现；若必须改动既有 `src/client/**` 文件，改动须 ≤10 行、纯加法、由 `isDesktopRuntime()` 守卫，并在报告中逐行列出。**禁止改布局/色彩/组件结构。**
5. `WorkspaceEntryPage` 只在 `vault === null` 时使用；不得新增全局状态库、不得改路由守卫的既有行为（可用最小新增路由）。
6. 文档必须包含：`window.shinianDesktop` 全部 11 方法 + 1 事件的签名、错误码表、`DesktopState` 结构、桌面/Web 差异、Antigravity 待办清单。

---

## 8. 共享静态检查（每位负责人交付前必须自跑，结果贴进汇报）

```powershell
# 1) 桌面侧类型检查（硬门槛）
npx tsc -p desktop/tsconfig.json --noEmit

# 2) Core 构建工程类型检查（硬门槛，仅 CORE-LIFECYCLE 相关）
npx tsc -p tsconfig.core.json --noEmit

# 3) Web 侧类型检查（仅 FRONTEND-CONTRACT 必须跑，硬门槛）
npm run typecheck

# 4) 语法
node --check <改动的 .mjs/.cjs 文件>
```

**预期**：并行期间可能出现跨工作流暂时性类型错误（他人新增类型尚未落地）。若报错来自**他人文件**，如实记录并不擅自修改他人文件；若来自自己的文件，必须修到 0 错误。

---

## 9. 汇报格式（每位负责人交回 Lead 的内容）

1. 实际修改/新增文件清单（绝对相对路径 + 行数）。
2. 每个文件的关键实现点（对应本契约的哪一条）。
3. 自跑的静态检查命令与**真实输出**（含 exit code）。
4. `UNVERIFIED` 清单（逐条）。
5. 未做/被阻塞的事项与原因。
6. 发现的契约冲突或风险（不要擅自扩大范围）。

**禁止**：声称「已验证运行」「已测试通过」。本轮没有任何运行时证据。
