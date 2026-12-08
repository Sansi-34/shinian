# DESKTOP-001A · 共享设计契约（并行工作流唯一接口约定）

> 任务：`SHINIAN DESKTOP-001A`（Phase 1 第一批）— 本地核心引擎解耦 + Electron 桌面基座 + Vault 工作空间
> 依据：`docs/SHINIAN-LOCAL-FIRST-ARCHITECTURE.md` §6 / §9.2 / §9.3；`docs/SHINIAN-PRODUCT-VISION.md`
> 负责人：DeepSeek 核心开发工程师 · 并行工作流：CORE / SHELL / VAULT
> 日期：2026-11-30

## 0. 硬性纪律（违反即任务失败）

1. **产品负责人决定：当前不考虑任何远程基础设施。** 禁止新增/修改 Docker、VPS、GitHub Actions、云 CI/CD、远程测试或部署相关任何内容。**不得把远程基础设施作为源码开发的前置条件。**
2. **保留此前已完成的一切代码与安全修复**：`scripts/test_isolation.py`、`scripts/test_command_gate.py`、`scripts/lib/testIsolation.mjs`、`scripts/lib/testCommandGate.mjs`、四个灾备 CLI 的守卫、`scripts/test_whitelist.json` 的 `gateStatus` 等**不删除、不回退、不放宽**。
3. **只允许**：源码开发、静态分析、不触发业务运行的类型检查（`npm run typecheck`、`tsc --noEmit`、`node --check`）。
4. **禁止**：启动服务、连接数据库、运行动态业务测试、跑 E2E、操作真实 `db/`、`backups/`、`.env*`、`db/master.key`、解除任何安全门禁、`git add/reset/clean/push`。
5. **未验证的功能必须如实标记 `UNVERIFIED`**，不得声称"已验证/可运行/通过"。
6. 安全红线不变：`P0-01` 保持 OPEN、`P0-03` 第三方工具执行保持关闭。**桌面模式默认锁定离线**（见 §5）。
7. 所有文件 UTF-8 无 BOM；新增文件不得包含真实密钥、令牌或个人信息。

## 1. 目录与文件所有权（严格不重叠，禁止跨域修改）

| 工作流 | 独占文件范围 |
| --- | --- |
| **CORE** | `src/core/**`（新增）、`src/db/db.ts`、`src/db/dataPaths.ts`、`src/server/index.ts`、`src/server/auth.ts`、`src/server/aiSettings.ts`、`src/server/githubSettings.ts`、`src/server/mcpClient.ts`、`src/server/aiProvider.ts` |
| **SHELL** | `desktop/main.ts`、`desktop/preload.ts`、`desktop/ipcValidators.ts`、`desktop/coreRunner.ts`、`desktop/tsconfig.json`、`desktop/types/*.d.ts`、`electron-builder.yml`、`package.json`、`tsconfig.json`（根）、`index.html`、`.gitignore` |
| **VAULT** | `desktop/vaultManager.ts`、`desktop/vaultTypes.ts`、`desktop/keyStore.ts`、`docs/DESKTOP-001A-VAULT-CONTRACT.md` |
| **Lead** | 本契约、`output/desktop-001a/**`、全局静态检查与交付报告 |

`src/client/**`、`drizzle/**`、`scripts/**` 本轮**只读**（不修改）。若确实必需改动，先停下来向 Lead 报告，不得自行修改。

## 2. 核心原则

- **Web 模式 100% 兼容，零行为回归**：所有既有导入点（`import { db, sqlite, control, defaultTenant, ... } from '../db/db'`）**不得要求改动调用方**。改造方式必须是"内部惰性化 + 导出面只增不改语义"。
- **只做加法**：新增可选参数/新导出函数；既有函数签名保持向后兼容（可加可选参数，不得改必填参数或返回值形状）。
- **不搬迁文件、不重命名既有导出**。`src/server/index.ts` 继续是 Web 启动入口，`npm run serve` 行为不变。
- 每个新导出都必须有 JSDoc，注明"谁在用"和"UNVERIFIED"状态（见 §7）。

## 3. CORE 工作流契约

### 3.1 新增 `src/core/runtimeConfig.ts`（纯类型 + 纯函数，导入零副作用）

```ts
export type RuntimeMode = 'web' | 'desktop';

/** 主密钥提供者：桌面模式由 Electron 主进程经私有 IPC 注入内存 Buffer；Web 模式为文件读取实现。 */
export interface KeyProvider {
  /** 返回 32 字节主密钥（调用方不得持久化、不得写日志）。 */
  getMasterKey(): Buffer;
  /** 'mk1:' + sha256(masterKey) 前 64 hex，仅用于非敏感比对。 */
  getMasterKeyFingerprint(): string;
}

export interface DatabaseRuntimeOptions {
  controlDbPath: string;
  tenantDbPath: string;
  resourceDir: string;
  backupDir: string;
  migrationsDir: string;
  controlMigrationsDir: string;
  busyTimeoutMs?: number;          // 缺省 5000
  keyProvider?: KeyProvider | null;
}

export interface RuntimeConfig {
  runtimeMode: RuntimeMode;
  host?: string;                   // 缺省 '127.0.0.1'
  port?: number;                   // 0 = 动态分配
  clientDir?: string | null;       // 静态站点目录；null = 不注册静态路由
  database: DatabaseRuntimeOptions;
  desktopToken?: string | null;    // runtimeMode==='desktop' 时必填（≥32 hex）
  offlineOnly?: boolean;           // 缺省：desktop=true / web=false
  instanceId?: string;
}

/** desktop 模式强制离线；web 模式仅在显式 SHINIAN_OFFLINE_ONLY=1 时离线。 */
export function resolveOfflineOnly(config: RuntimeConfig, env?: NodeJS.ProcessEnv): boolean;

/** 构造期校验：非法组合直接抛错（fail closed），不得推迟到请求期。 */
export function validateRuntimeConfig(config: RuntimeConfig): void;
```

`validateRuntimeConfig` 必须拒绝：
- `runtimeMode==='desktop'` 且 `desktopToken` 缺失或长度 < 32；
- `runtimeMode==='desktop'` 且 `offlineOnly` 被显式设为 `false` 而未提供 `SHINIAN_DESKTOP_ALLOW_REMOTE=1`（该变量存在时必须同时打印/记录"P0-01 未闭合，已强制离线"类说明，不得静默放行）；
- 任一 `database.*` 路径为空或含控制字符；
- `busyTimeoutMs` 非正整数。

### 3.2 `src/db/db.ts` 改造（关键：**不破坏任何既有导入点**）

新增导出（全部幂等、按需初始化）：

```ts
export function isDatabaseInitialized(): boolean;
/** 幂等。无参调用 == 现行为（按 env + REPO_ROOT 解析 DATA_PATHS）。 */
export function initDatabase(options?: Partial<DatabaseRuntimeOptions>): DatabaseRuntimeOptions;
/** 依次 PRAGMA wal_checkpoint(TRUNCATE) 并关闭所有连接（control + 所有 tenant）。幂等。 */
export function closeAllDatabases(): void;
/** 设置/读取主密钥提供者；null = 回落文件读取（Web 现行为）。 */
export function setKeyProvider(provider: KeyProvider | null): void;
export function getKeyProvider(): KeyProvider | null;
```

必须做到：
1. **删除模块顶层的立即开库副作用**（现 `db.ts` 在 import 期执行 `openDatabase(controlPath)` 与 `openTenant(tenantPath)`）。改为**惰性打开**：首次访问 `control` / `sqlite` / `db` / `defaultTenant` 时自动 `initDatabase()`（等价现行为）。
2. `DATA_PATHS`、`controlPath`、`tenantPath`、`resourceDir`、`masterKeyFile`、`backupDir`、`testRoot` 等既有导出**必须继续可导入且语义不变**（可用惰性 getter / Proxy 实现，但类型必须是原来的类型，不能变成 `() => T`）。
3. `openDatabase` / `openTenant` 内显式 `PRAGMA busy_timeout = 5000`（可由 `busyTimeoutMs` 覆盖）。
4. 既有测试隔离守卫语义**一字不改**：`resolveDataPaths` 的越界拒绝、仓库默认目录守卫、realpath 严格校验、测试模式 fail-closed 全部保留。
5. `src/db/dataPaths.ts`：允许新增可选入参（如 `vaultRoot`）以便桌面模式从 Vault 目录解析 `.shinian/control.sqlite` 等；**默认行为完全不变**。

### 3.3 `src/server/index.ts` 改造

新增导出（原文件既有的 `main()`/直接运行分支保留）：

```ts
export interface RunningCore {
  port: number;             // 实际监听端口（port=0 时由 OS 分配）
  instanceId: string;
  close(): Promise<void>;   // 幂等优雅关闭：停止接收、可选 wal_checkpoint、关闭 Fastify
}
export async function createApp(config: RuntimeConfig): Promise<RunningCore>;
```

必须做到：
1. `createApp()` **不监听固定端口**（`port:0` 必须能解析出实际端口），不读 `process.env` 的端口/路径（全部来自 `config`），不注册静态目录当 `clientDir` 为 null。
2. **Web 启动路径保持不变**：现有"直接运行即 `listen(PORT)`"的入口行为、日志输出、退出码不变。
3. `bodyLimit` 提升到 `16 * 1024 * 1024`（覆盖 10 MiB PDF Base64），并在注释里注明原因。
4. desktop 模式：在 `onRequest` 钩子用 **恒定时间比较** 校验 `X-Shinian-Desktop-Token`（缺失/不匹配 → 401；`Host`/`Origin` 不合法 → 403）；并自动初始化并绑定本地默认单用户（**不得**要求环境变量密码）。web 模式鉴权逻辑**完全不变**。
5. 导出 `getCoreInstanceId()`（若既有代码已有 instance 概念则复用，不要新造第二套身份）。

### 3.4 密钥注入（`aiSettings.ts` / `githubSettings.ts` / `mcpClient.ts` / `aiProvider.ts`）

- 新增/改用一个内部取值点：`getMasterKeyBuffer(): Buffer`（优先 `getKeyProvider()`，否则读 `masterKeyFile`）。
- **Web 行为不变**：无 provider 时行为与今天逐字节一致。
- **不得**把密钥写入日志、错误信息、API 响应；不得新增任何持久化明文路径。
- `aiProvider.ts` 中若存在"按 baseURL 判断是否远程"的位置，接入 §3.1 的 `offlineOnly`：桌面模式非回环地址 → 拒绝并返回结构化错误码 `desktop_offline_remote_blocked`（新增错误码不得替换既有错误码）。

## 4. SHELL 工作流契约（Electron 基座）

### 4.1 文件与职责

| 文件 | 职责（对应 §9.3） |
| --- | --- |
| `desktop/main.ts` | 应用入口、单实例锁、主窗口、严格 CSP、外链白名单、桌面令牌注入、优雅停机编排 |
| `desktop/preload.ts` | `contextBridge.exposeInMainWorld('shinianDesktop', ...)`，仅 7 个具名方法 |
| `desktop/ipcValidators.ts` | `ipcMain.handle` 统一包装：`senderFrame` 校验 + Zod 入参校验 + `vaultId` 绑定检查 |
| `desktop/coreRunner.ts` | `utilityProcess.fork()` 拉起 Core、私有通道传配置（**严禁 argv 传密钥**）、`ready` 握手、三层停机 |
| `desktop/tsconfig.json` | 桌面侧独立 typecheck 工程 |
| `desktop/types/` | Electron 最小环境声明（shim），使 `tsc` 在**未安装 electron** 时可编译 |
| `electron-builder.yml` | `asarUnpack` 解包 `better_sqlite3.node` 与 `drizzle/**`，排除 `dist/site` 与测试目录，Windows x64 NSIS（每用户免管理员）+ Portable |
| `package.json` | 新增脚本与 devDependencies（见 §4.4） |
| `index.html` | 移除 Google Fonts 外链（`index.html:8-13`），本地字体回退栈 |
| 根 `tsconfig.json` | 确保 `desktop/**` **不进入** Web 侧 `npm run typecheck` |

### 4.2 窗口安全基线（必须逐条落地）

`BrowserWindow` webPreferences：`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`、`webSecurity: true`、`preload` 指向编译后的 preload。
- `session.defaultSession.webRequest.onHeadersReceived` 注入严格 CSP（`default-src 'self'`；`connect-src` 仅 `'self' http://127.0.0.1:*`；无 `unsafe-eval`；字体仅 `'self'`）。
- `webContents.setWindowOpenHandler` 一律 `deny`，`http/https` 经校验后 `shell.openExternal`。
- `will-navigate` / `will-redirect` 拦截一切非 `http://127.0.0.1:<port>` 的导航。
- 只允许打开 `http:`/`https:`；拒绝 `file:`、`javascript:`、`data:`、`blob:`、`about:` 等。
- 桌面令牌：每个 `webContentsId` 随机生成、仅注入该会话请求头；**令牌不得写入日志/磁盘/`argv`**。

### 4.3 preload 暴露面（**只能是这 7 个**）

```ts
interface ShinianDesktopApi {
  selectVaultDir(): Promise<string | null>;
  switchVault(vaultId: string): Promise<VaultInfo>;
  getVaultInfo(): Promise<VaultInfo | null>;
  pickPdfFile(): Promise<{ path: string; name: string; size: number; sha256: string } | null>;
  runOfflineBackup(): Promise<{ ok: boolean; bundlePath: string | null; manifestSha256: string | null; exitCode: number; stderrTail: string }>;
  openExternalUrl(url: string): Promise<{ ok: boolean; reason?: string }>;
  getAppMeta(): Promise<{ appVersion: string; electronVersion: string; platform: string; runtimeMode: 'desktop'; offlineOnly: boolean; vaultId: string | null }>;
}
```

严禁暴露 `ipcRenderer`、`child_process`、`fs`、任意 `invoke(channel, ...)` 泛型入口。

IPC 通道名固定为（SHELL 与 VAULT 共用，不得改名）：
`shinian:vault:select-dir`、`shinian:vault:switch`、`shinian:vault:info`、`shinian:file:pick-pdf`、`shinian:backup:run-offline`、`shinian:shell:open-external`、`shinian:app:meta`。

### 4.4 `package.json` 变更

新增脚本（不得改动任何既有脚本）：
```json
"dev:desktop": "tsc -p desktop/tsconfig.json && electron .",
"build:desktop": "npm run build && tsc -p desktop/tsconfig.json",
"typecheck:desktop": "tsc -p desktop/tsconfig.json --noEmit",
"pack:desktop": "npm run build:desktop && electron-builder --win --x64"
```
新增 `devDependencies`（**只声明，不安装**；由产品负责人授权后执行 `npm install`）：
`electron`、`electron-builder`、`@electron/rebuild`、`zod`（若已存在则不重复添加）。
并在 `main` 字段**不改动**的前提下，于 `package.json` 顶层新增 `"desktopMain": "desktop/main.ts"` 之类的**自定义字段**供 electron-builder 引用（不得改 `main`，以免影响 Web）。

## 5. VAULT 工作流契约（Vault 工作空间）

### 5.1 目录结构（严格按架构文档 §6，不得增删层级）

```text
<Vault>/.shinian/vault.json
<Vault>/.shinian/control.sqlite
<Vault>/.shinian/tenant.sqlite
<Vault>/.shinian/attachments/
<Vault>/.shinian/cache/
<Vault>/.shinian/backups/
<Vault>/.shinian/locks/vault.lock
<Vault>/exports/
<userData>/app-config.json
<userData>/keystore/<vaultId>.key.enc
<userData>/logs/desktop-main.log
```

### 5.2 类型与 API

```ts
// desktop/vaultTypes.ts
export interface VaultInfo {
  vaultId: string;            // uuid v4
  vaultPath: string;          // 绝对路径
  formatVersion: number;      // 1
  schemaVersion: number;      // 当前 1
  masterKeyFingerprint: string; // 'mk1:'+64hex
  label?: string;
  createdAt: string;          // ISO8601
  isSyncFolder: boolean;
}

export interface VaultPaths {
  vaultRoot: string; shinianDir: string; vaultJson: string;
  controlDb: string; tenantDb: string; attachmentsDir: string;
  cacheDir: string; backupsDir: string; locksDir: string; lockFile: string; exportsDir: string;
}

// desktop/vaultManager.ts —— 全部函数必须"校验后返回确定绝对路径"，禁止 realpath 回退字面路径
export function vaultPathsFor(vaultPath: string): VaultPaths;
export function detectSyncFolder(dir: string): { detected: boolean; kind?: 'onedrive' | 'icloud' | 'dropbox' | 'nutstore' | 'unknown' };
export async function loadAppConfig(userDataDir: string): Promise<AppConfig>;
export async function saveAppConfig(userDataDir: string, cfg: AppConfig): Promise<void>;
export async function createVault(vaultPath: string, opts: { label?: string; keyStoreDir: string }): Promise<VaultInfo>;
export async function openVault(vaultPath: string, opts: { keyStoreDir: string }): Promise<VaultInfo>;  // 版本向前兼容校验 + 指纹一致性校验
export async function ensureVaultLayout(info: VaultInfo): Promise<VaultPaths>;
export async function acquireVaultLock(info: VaultInfo): Promise<{ release(): Promise<void> }>;        // 排他 + 心跳 + 优雅清理
export async function readVaultLock(info: VaultInfo): Promise<{ pid: number; heartbeatAt: string } | null>;

// desktop/keyStore.ts —— 主密钥永不以明文落盘
export function computeFingerprint(key: Buffer): string;                 // 'mk1:'+sha256 hex
export function generateMasterKey(): Buffer;                            // 32 字节 CSPRNG
export async function saveVaultMasterKey(vaultId: string, keyStoreDir: string, key: Buffer): Promise<{ backend: 'safeStorage' | 'passphrase' }>;
export async function loadVaultMasterKey(vaultId: string, keyStoreDir: string): Promise<Buffer>;
export function getStorageBackend(): { backend: 'safeStorage' | 'passphrase'; reason: string };
```

### 5.3 安全与健壮性硬要求

1. **防符号链接/目录联接逃逸**：所有派生路径必须校验"已存在祖先链无链接、realpath 与字面一致"，失败即拒绝（不得 fallback）。复用 `scripts/lib/testIsolation.mjs` 中的思路但**不要 import 它**（那是测试底座）；在 `desktop/vaultManager.ts` 内独立实现 `assertNoLinkChain`。
2. `vault.json` 必须校验 `formatVersion`：> 当前支持版本 → 拒绝并提示升级应用；< → 向前兼容迁移钩子（本轮只留钩子，不实现迁移）。
3. `vault.lock`：创建用排他 `wx`；存在且 PID 存活 → 拒绝打开（返回明确错误码 `vault_locked`）；PID 已死 → 视为陈旧锁并清理（记录原因）；释放时删除。
4. 同步盘检测：按路径/`desktop.ini`/`.dropbox`/`iCloud` 特征判断，命中则 `isSyncFolder=true` 并由 SHELL 弹风险警告（**不阻塞**，只警告）。
5. `safeStorage` 不可用或后端为 Linux `basic_text` → 必须走 `scrypt` 口令派生 KEK 降级路径，并在 `getStorageBackend().reason` 里写明（**不得**静默降级为明文）。
6. 密钥文件权限尽可能收紧（POSIX `0600`；Windows 依赖 ACL，记录为 UNVERIFIED）。

### 5.4 Core ↔ Vault 装配（SHELL 负责编排，VAULT 只提供能力）

桌面启动流程（`coreRunner` + `main`）：`loadAppConfig` → `openVault` → `ensureVaultLayout` → `acquireVaultLock` → `loadVaultMasterKey` → 生成随机 `desktopToken` → `utilityProcess.fork` 并在私有消息里下发 `RuntimeConfig`（`database.*` 取自 `VaultPaths`，`keyProvider` 为内存 Buffer 派生的 provider）→ 收 `ready{port, instanceId}` → 打开 `BrowserWindow` 加载 `http://127.0.0.1:<port>`。

## 6. 类型检查与静态验证（本轮唯一允许的验证方式）

- `npm run typecheck`（根工程，Web 侧）**必须 exit 0**。任何人不得通过放宽 `tsconfig`（`strict`、`noUnusedLocals` 等）或加 `@ts-ignore`/`any` 兜底来"通过"。
- `npx tsc -p desktop/tsconfig.json --noEmit` **必须 exit 0**（依靠 `desktop/types` shim，不安装 electron）。
- `node --check` 适用于所有 `.mjs`/`.cjs`。
- **不得**运行 `npm run serve`、不得起服务、不得连库、不得跑任何测试。
- 若某处确实无法在缺少依赖时通过类型检查，必须在报告中如实列为 `UNVERIFIED`，不得用 `any` 掩盖。

## 7. 交付要求

每个工作流在 `output/desktop-001a/evidence/` 写自己的说明文件：

- `core-workstream.md` / `shell-workstream.md` / `vault-workstream.md`
- 内容必须含：改动文件清单（函数级）、与契约的对应关系、**UNVERIFIED 清单**（逐条列出"没验证什么、为什么"）、偏离契约的决定与理由、复跑命令。
- 原始自检输出写入 `*-selftest.txt`（未美化）。

`UNVERIFIED` 标记规范：凡涉及**运行时行为**（能否真正启动、窗口能否打开、IPC 能否通、DB 能否打开、备份能否产出）一律 `UNVERIFIED — 本轮仅源码与静态检查`。**不得**因为"代码看起来对"就写成已验证。

---

## 8. Lead 裁决记录（2026-11-30，三项接口缺口）

### R3 · Core 子进程入口归 CORE，消息协议定稿

`utilityProcess.fork()` 拉起的 Core 入口由 **CORE** 新建 `src/core/desktopCoreEntry.ts`（属 `src/core/**`）。SHELL **不得**新建任何 `src/` 文件，也不得新建 `desktop/coreChildEntry.ts`；SHELL 只负责 fork/握手/停机/崩溃观察。

协议（双方逐字实现）：

| 方向 | 消息 |
| --- | --- |
| 父→子 | `{ type: 'shinian:core:init', payload: RuntimeConfig & { desktopToken: string, instanceId: string } }`、`{ type: 'shinian:core:shutdown', reason?: string }` |
| 子→父 | `{ type: 'shinian:core:ready', payload: { port: number, instanceId: string } }`、`{ type: 'shinian:core:error', payload: { code: string, message: string } }`、`{ type: 'shinian:core:stopped', payload?: { graceful: boolean } }` |

约束：主密钥只经 `init` 消息以内存 Buffer 传入；禁止 argv / env / 日志 / 写盘；`ready` 超时 20s 视为失败并回收子进程；`desktopCoreEntry.ts` 导入零副作用（收到 `init` 才动作）。入口产物路径 `<repo>/dist/core/desktopCoreEntry.js`（dev）与 `<resources>/app/dist/core/desktopCoreEntry.js`（打包），**构建脚本本轮未落地 → UNVERIFIED 缺口**。

### R4 · `AppConfig` 字段定稿

由 `desktop/vaultTypes.ts` 唯一定义（SHELL 只 import，不重复声明）：

```ts
export interface AppConfigVaultRef {
  vaultId: string; vaultPath: string; label?: string; lastOpenedAt?: string;
}
export interface AppConfig {
  formatVersion: 1;
  activeVaultPath: string | null;
  vaults: AppConfigVaultRef[];
  window?: { width: number; height: number; x?: number; y?: number };
  theme?: string | null;
  timezone?: string | null;
  lastBackupAt?: string | null;
}
```

`AppConfig` 属第 6 层非敏感本机配置，**不得**出现主密钥/令牌；`loadAppConfig` 在缺失或结构非法时必须回落默认值且不崩溃。

### R5 · preload 采用 CommonJS（`.cts`）

`sandbox: true` 下 Electron 的 preload 必须是 CommonJS，而根 `package.json` 为 `"type":"module"`。因此：

- 源文件改为 `desktop/preload.cts`，编译产物 `desktop/dist/preload.cjs`；
- `BrowserWindow.webPreferences.preload` 必须指向 `dist/preload.cjs`；
- 契约 §4.2 的 `sandbox: true` 安全基线**不放宽**；§4.3 的暴露面仍严格为 7 个具名方法，通道名不变；
- **拒绝**"给 `desktop/` 整体加 `package.json`（`type: commonjs`）"的替代方案（会把 VAULT 的 ESM 文件编译打死）；
- 沙箱 CJS preload 的真实加载行为 `UNVERIFIED`（未安装 electron）。

