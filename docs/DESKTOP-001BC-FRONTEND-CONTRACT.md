# SHINIAN DESKTOP-001BC · 前端接入契约（给 Antigravity）

> 归属：`SHINIAN DESKTOP-001BC` · 工作流 **FRONTEND-CONTRACT**
> 权威上游：`docs/DESKTOP-001BC-CONTRACT.md` §3.1 / §3.3 / §3.5 / §3.6 / §7（**冲突以契约为准**）
> 上游基线：`output/desktop-001a/SHINIAN-DESKTOP-001A.md` §10.3 第 3 条
> 日期：2026-11-30 · Asia/Shanghai · 项目根：`D:\联动日程表`
>
> **状态：全部 `UNVERIFIED`。** 本轮只交付「类型 + 接口封装 + 文档 + 一个最小入口页」，并只做了
> 静态类型检查（`npm run typecheck` = exit 0）。**没有任何运行时证据**：没启动 Electron、没启动 Vite、
> 没联调、没渲染验证。本文所有"行为"都是**源码层承诺**，不是实测结果。

---

## 0. 本轮交付了什么（以及刻意没做什么）

### 0.1 新增文件（全部为新增，未改任何既有文件）

| 文件 | 行数 | 作用 | 对应契约 |
| --- | --- | --- | --- |
| `src/client/desktop/types.ts` | 243 | 渲染进程侧**唯一真源**类型，逐字对齐 §3.1/§3.5（含 R2 `keyProtection`、R4 `core.lastError`） | §7.1 第 1 项、§7.2-3 |
| `src/client/desktop/bridge.ts` | 291 | 运行模式探测、能力检测、错误归一化（两层码 `code`/`detailCode`）、错误码→文案 | §7.1 第 2 项、§7.2-1/2 |
| `src/client/desktop/workspace.ts` | 352 | 工作空间操作封装 + `useWorkspaceState()`（含 `keyProtection` / `coreLastError`） | §7.1 第 3 项 |
| `src/client/desktop/WorkspaceEntryPage.tsx` | 488 | 应用内工作空间入口 / 切换面板（ready/opening/error/no-vault + web/loading/unavailable + 密钥披露） | §7.1 第 4 项、§7.2-4/5 |
| `src/client/desktop/WorkspaceEntryPage.module.css` | 523 | 该页样式（只用既有 V2 token + 兜底值） | §7.1 第 5 项、§7.2-6（不改布局/色彩） |
| `docs/DESKTOP-001BC-FRONTEND-CONTRACT.md` | 717 | 本文件 | §7.1 第 6 项 |

### 0.2 刻意没做（边界声明）

- **没有改动任何既有文件**：`App.tsx` / `main.tsx` / `api.ts` / `pages/**` / `v2/**` / `desktop/**` / `src/server/**` 一行未动。
  需要改的那些点全部写成 §5.3 / §7 的**精确改动提案**，等 Lead 批准（本轮**刻意不落地**，理由见 §5.3 与 §8.4）。
- **没有接线**：`WorkspaceEntryPage` 目前**没有路由指向它**（提案见 §5.3 提案 B）。它是一份可立即被挂载的页面组件，不是已上线的界面。
- **它也不是首屏**（SHELL 确认的硬约束）：桌面窗口内容由 Core 的 HTTP 服务提供，**没有 Vault 就无法 `startCore()`**，
  所以「无工作空间」时没有任何可渲染界面；首次使用完全走**原生 Electron 对话框**。本页是**应用内的工作空间入口 / 切换面板**，
  `no-vault` 分支**在生产中大概率不可达**，保留只为状态机完整性与边界兜底 —— **不为了让它当首屏而编造 Web 兜底逻辑**
  （不引入 `file://`、不引入自定义协议）。
- **没有大规模修改既有页面布局 / 色彩 / 组件结构**：本轮只新增文件；入口页只消费 `tokens.css` 既有变量，且给每个 `var()` 写了兜底值。
- **没有引入任何 npm 依赖、没有引入状态库**（无 redux/zustand/jotai/React Query）。入口页只用 `useState/useEffect/useRef/useCallback`。
- **没有 polyfill 任何桌面能力、没有 mock 数据**：Web 模式下入口页如实说明"不可用"（§6）。
- `workspace.ts` 除契约 §7.1 点名的 7 个封装外，**多包了一个 `selectVaultDir()`**：它是 `createVault` /
  `openVault` 唯一合法的路径来源（契约 §3.4），不包它入口页就无法工作。它只是既有 IPC 方法（§2 第 1 条）的
  薄封装，**不是新增 IPC 能力**。
- 错误处理按**两层码**（`code` 归类 + `detailCode` 精确，见 §3）实现；主密钥保护强度按**修订 R2** 如实披露（见 §4.7）。

---

## 1. 运行模式区分与检测方式

### 1.1 两种模式

| 模式 | 判定 | 说明 |
| --- | --- | --- |
| `desktop` | `window.shinianDesktop` 存在**且形状正确** | Electron renderer，preload 通过 `contextBridge.exposeInMainWorld('shinianDesktop', …)` 注入 |
| `web` | 其它一切情况 | 浏览器 / 站点构建（`build:site`）/ SSR / 测试环境 |

### 1.2 检测入口（**唯一允许的读取点**）

`src/client/desktop/bridge.ts` 导出：

```ts
export type RuntimeMode = 'web' | 'desktop';

export interface DesktopCapabilityReport {
  readonly runtimeMode: RuntimeMode;
  readonly bridgePresent: boolean;      // 桥接对象存在且 001A 的 7 个方法都是函数
  readonly capabilityComplete: boolean; // 001BC 的 4 方法 + 1 事件订阅也齐全
  readonly missing: readonly string[];  // 缺失成员名（空数组 = 齐全）
}

export function probeDesktopCapabilities(): DesktopCapabilityReport;
export function isDesktopRuntime(): boolean;         // = report.bridgePresent
export function getRuntimeMode(): RuntimeMode;       // = report.runtimeMode
export function getDesktopBridge(): ShinianDesktopApi | null; // 仅当 capabilityComplete 时非 null
```

**为什么是"运行时形状探测"而不是 `'shinianDesktop' in window`**：

1. `in` 判断会被**残留的空对象**（旧版本 preload、被其它脚本写过的全局、构建期注入的空壳）骗过；
2. 只判断存在，就无法区分「不在桌面」和「在桌面但桥接被裁剪」——这两种情况的用户文案与恢复路径完全不同；
3. 因此逐个成员做 `typeof host[name] === 'function'`，并区分两级判据：
   - 身份判据 = 001A 的 7 个方法齐全 → 才承认"确实在桌面运行时"；
   - 能力判据 = 001BC 的 4 方法 + `onWorkspaceChanged` 也齐全 → `getDesktopBridge()` 才返回桥接。

四种状态的实际含义（**不要合并**）：

| `isDesktopRuntime()` | `getDesktopBridge()` | 含义 | 前端应做 |
| --- | --- | --- | --- |
| `false` | `null` | Web 模式 | 显示"桌面版才有此能力"，不提供任何替代实现 |
| `true` | `null` | 桌面里但桥接缺方法（版本不匹配） | 显示 `desktop_bridge_incomplete` + 缺失清单，提示更新桌面应用 |
| `true` | 非 `null` | 正常桌面 | 正常使用 |
| — | — | 任何情况下**都不要**假设调用会成功 | 见 §1.3 |

### 1.3 调用纪律

- 页面**不得直接写 `window.shinianDesktop`**（本轮两个新文件里只有 `bridge.ts` 碰它，共 2 处）。
- 所有调用必须走 `workspace.ts` 的封装，返回值是显式联合 `DesktopResult<T>`：
  ```ts
  type DesktopResult<T> = { ok: true; value: T } | { ok: false; error: { code: string; message: string } };
  ```
  **不存在"第三种状态"**（没有 `undefined`/空数组冒充失败）。
- Web 模式下每个封装**立即**返回 `{ ok:false, error:{ code:'desktop_unavailable', … } }`，**不抛异常**。

---

## 2. `window.shinianDesktop`：11 个方法 + 1 个事件（逐条）

暴露面来自 `desktop/preload.cts`（沙箱 CommonJS，`sandbox: true`）。**不得新增第 12 个方法**，不得暴露泛型 `invoke`、`ipcRenderer`、`fs`、`child_process`、`process`、令牌、主密钥。
"活跃 Vault"列 = 主进程要求当前必须有打开的工作空间。

### 2.1 001A 既有 7 个方法（通道名与返回形状一字不得改）

#### 1) `selectVaultDir(): Promise<string | null>`

- 通道：`shinian:vault:select-dir` · 入参 `z.undefined()` · **不需要活跃 Vault**
- 语义：弹出系统原生目录选择框。返回 `null` = 用户取消；返回字符串 = 该目录**已进入主进程的路径授予表**。
- 这是 `createVault` / `openVault` 的**唯一合法路径来源**（契约 §3.4 来源 A）。
- 常见错误：`ipc_untrusted_sender` / `ipc_handler_failed`。

#### 2) `switchVault(vaultId: string): Promise<VaultInfo>`

- 通道：`shinian:vault:switch` · 入参 `{ vaultId: uuid }` · 不需要活跃 Vault
- 语义：切换到 app-config 里已登记的某个工作空间；**不改写路径授予表**。
- 常见错误：`ipc_invalid_input`（vaultId 不是 uuid）、`ipc_vault_busy`（切换进行中）、`vault_locked`、`vault_not_found`、`vault_format_unsupported`。

#### 3) `getVaultInfo(): Promise<VaultInfo | null>`

- 通道：`shinian:vault:info` · 入参 `z.undefined()` · 不需要活跃 Vault
- 语义：当前活跃 Vault 的元信息；**未打开任何工作空间时返回 `null`（不是错误）**。

#### 4) `pickPdfFile(): Promise<PdfFilePick | null>`

- 通道：`shinian:file:pick-pdf` · 入参 `z.undefined()` · **需要活跃 Vault**
- 返回：`{ path, name, size, sha256 }`（`sha256` 由主进程计算）。`null` = 用户取消。
- 语义：PDF 必须经主进程原生对话框选择，**renderer 不读文件、不碰 `fs`**。
- 常见错误：`ipc_vault_not_open`（没有活跃 Vault 时会直接拒绝）。

#### 5) `runOfflineBackup(): Promise<OfflineBackupResult>`

- 通道：`shinian:backup:run-offline` · 入参 `z.undefined()` · **需要活跃 Vault**
- 返回：`{ ok, bundlePath, manifestSha256, exitCode, stderrTail, mode? }`
- 语义：停机灾备（P0-02 范围）。`mode` 取值：
  - `'dev-cli'` = 源码态走 `scripts/backup-all.mjs --offline`；
  - `'packaged-unavailable'` = 打包版暂不具备该能力，**`ok === false` 且不伪装成功**。
- UI 纪律：`ok === false` 时**不得**展示成功样式；`stderrTail` 是技术尾巴，不要直接当用户文案。

#### 6) `openExternalUrl(url: string): Promise<{ ok: boolean; reason?: string }>`

- 通道：`shinian:shell:open-external` · 入参 `{ url: 1..2048 }` · 不需要活跃 Vault
- 语义：经主进程协议白名单打开外链。**Electron 里不要用 `window.open` 绕过白名单**。
- 返回 `ok:false` 时必须把 `reason` 展示给用户（不要静默失败）。

#### 7) `getAppMeta(): Promise<AppMeta>`

- 通道：`shinian:app:meta` · 入参 `z.undefined()` · 不需要活跃 Vault
- 返回：`{ appVersion, electronVersion, platform, runtimeMode:'desktop', offlineOnly, vaultId }`
- 用途：设置页 / 关于页 / 低调的版本角标。**不含端口、密钥、令牌**。

### 2.2 001BC 新增 4 个方法 + 1 个事件订阅

#### 8) `createVault(options: { dirPath: string; label?: string }): Promise<VaultInfo>`

- 通道：`shinian:vault:create` · 入参 `{ dirPath: 1..4096, label?: 1..120 }` · 不需要活跃 Vault
- 语义：在**用户已经通过原生对话框选择过的目录**上创建新 Vault（写入 `.shinian/vault.json`、建目录骨架、生成并托管主密钥）。
- **`dirPath` 必须来自** `selectVaultDir()` 的返回，或 app-config 里已记录的路径；其它来源一律 `ipc_path_not_granted`（契约 §3.4）。
- 常见错误：`ipc_path_not_granted`、`vault_already_exists`（目录里已有工作空间 → 应改用 `openVault`）、`vault_path_unsafe`（符号链接/Junction/歧义路径）、`vault_io_error`、`ipc_unsupported_in_state`。

#### 9) `openVault(options: { dirPath: string }): Promise<VaultInfo>`

- 通道：`shinian:vault:open` · 入参 `{ dirPath: 1..4096 }` · 不需要活跃 Vault
- 语义：打开既有 Vault。同一目录已被本应用打开 → 返回同一会话，**不重复启动第二个写入者**。
- 常见错误：`ipc_path_not_granted`、`vault_not_found`、`vault_locked`（另一进程持有排他锁）、`vault_format_unsupported`（更新版本的 Vault）、`vault_corrupt`、`vault_fingerprint_mismatch`、`vault_key_missing`、`ipc_vault_busy`。

#### 10) `getRecentVaults(): Promise<RecentVaultEntry[]>`

- 通道：`shinian:vault:recent` · 入参 `z.undefined()` · 不需要活跃 Vault
- 语义：最近工作空间列表（来自 `<userData>/app-config.json`，**不做任何路径扫描**），按 `lastOpenedAt` 降序，最多 `MAX_RECENT_VAULTS`（10）。
- 每条带 `pathExists`（仅 lstat 本层）与 `recognized`（是否存在 `.shinian/vault.json`）—— UI 应据此禁用"切换"，而不是让用户点了才失败。

#### 11) `getDesktopState(): Promise<DesktopState>`

- 通道：`shinian:desktop:state` · 入参 `z.undefined()` · 不需要活跃 Vault
- 语义：**一次性拉取完整桌面状态**（初始化状态 + Vault + 最近列表 + Core + Core 最近错误 + 主密钥保护强度 + 代次）。
- 这是入口页/外壳的**唯一权威数据来源**；事件只负责"催一下重取"，不要在本地拼第二份状态机。
- 承载两个加法字段（均不改 IPC 面）：`keyProtection`（修订 R2，见 §4.7）与 `core.lastError`（修订 R4，见 §4.1）。

#### 12) `onWorkspaceChanged(listener: (event: WorkspaceChangedEvent) => void): () => void`

- 通道（主 → 渲染推送）：`shinian:vault:changed` · **不是 invoke**
- 语义：订阅工作空间 / Core 状态变化；返回值是**取消订阅函数**（preload 内部是 `ipcRenderer.removeListener` 的包装）。
- 纪律：
  - 取消订阅必须可靠（组件卸载 / hook cleanup），本仓库的 `subscribeWorkspaceChanged()` 返回幂等 `unsubscribe()`；
  - 事件载荷**只含非敏感状态**（无令牌、无端口、无主密钥）；
  - 旧代次（`generation` 不匹配）的事件应当被忽略，避免"上一轮 opening 的迟到事件"覆盖当前状态。

---

## 3. 错误码：两层码 + 三段来源（契约 §3.6 / §3.9）

错误以结构化形式到达 renderer。**两层码**（Lead 定案，SHELL 交付后确认）：

| 字段 | 语义 | 用途 |
| --- | --- | --- |
| `code` | **严格**是契约 §3.6 的 10 个 IPC 码之一（前端桥接层另有 3 个自身码） | **归类**文案 |
| `detailCode?` | 可选的**精确原因**，透传 `vault_locked` / `vault_format_unsupported` / `core_ready_timeout` 这类具体码 | **精确**文案 |

`DesktopIpcError` 与 `IpcErrorBody` 都带可选 `detailCode`。归一路径：
preload 抛 `DesktopIpcError` → `bridge.normalizeDesktopError()` 鸭子类型归一为
`{ code, message, detailCode? }`（**不 import `desktop/**`**）→ UI 用
`bridge.describeDesktopError(error)` 得到 `{ headline, category }`（`headline` 取 `detailCode` 精确文案，
`category` 取 `code` 归类文案；`detailCode` 缺失时 `headline` 用主进程 message，`category` 为 `null`）。

> **展示规则**：`detailCode` 优先给精确文案，`code` 给归类文案；**两者都缺失**才走
> 「未知错误（错误码原文）」兜底。**不得**吞掉码、不得显示为成功、不得把未知码 default 成"请重试"以外的东西。

### 3.1 第一段：契约 §3.6 的 IPC 层 10 个错误码（`code` 的合法取值）

| # | 错误码 | 触发条件 | 建议 UI 文案（已内置在 `describeDesktopErrorCode`） | 建议恢复动作 |
| --- | --- | --- | --- | --- |
| 1 | `ipc_untrusted_sender` | 请求来源未通过可信窗口校验 | 请求来源未通过桌面校验（不是可信窗口），已拒绝。 | 不提供重试；提示重启应用；连续出现属异常，上报 |
| 2 | `ipc_frame_origin_rejected` | 来源页面 origin 不在白名单 | 请求来自不被允许的页面地址，已拒绝。 | 同上；检查是否被注入 iframe/外站打开 |
| 3 | `ipc_invalid_input` | Zod 校验失败（含多余字段） | 请求参数不合法，操作未执行。 | 属代码缺陷：不要重试，记录 code 反馈 |
| 4 | `ipc_vault_not_open` | 通道要求活跃 Vault 但当前没有 | 当前没有打开的工作空间，请先创建或打开一个工作空间。 | 跳到工作空间入口页 |
| 5 | `ipc_vault_mismatch` | 请求的 Vault 与当前活跃不一致 | 请求的工作空间与当前打开的并不是同一个，已拒绝。 | 先刷新 `getDesktopState()` 再重试 |
| 6 | `ipc_handler_failed` | 主进程 handler 内部异常 | 桌面主进程处理该操作时失败，请稍后重试。 | 可重试一次；持续失败上报 |
| 7 | `ipc_path_not_granted` | `dirPath` 不在会话内路径授予表 | 该目录没有经过你用系统对话框授权，拾念不会访问它。 | **必须**改为经 `selectVaultDir()` 重新选择 |
| 8 | `ipc_generation_stale` | 请求携带的 Vault 代次已过期 | 工作空间刚刚切换过，这次请求已过期，请重试。 | **必须重新拉 `getDesktopState()`**；不要静默吞掉、不要并发补发（见 §7.2） |
| 9 | `ipc_vault_busy` | 切换进行中 | 工作空间正在切换中，请等切换结束后再试。 | 禁用按钮等待状态事件；同样要重拉状态，不要轮询轰炸 |
| 10 | `ipc_unsupported_in_state` | 当前生命周期不允许该操作（如 Core 未就绪时开备份） | 当前状态下不能执行这个操作。 | 按 `DesktopState.core.state` 呈现禁因 |

### 3.2 第二段：透传的具体原因码（通常出现在 `detailCode`，也可能直接作为 `code` 到达）

| 错误码 | 说明 | 文案要点 |
| --- | --- | --- |
| `ipc_malformed_response` | preload 的 fail-closed 码（001A 既有） | 响应无法识别，按失败处理（不要重试循环） |
| `desktop_unavailable` | **前端桥接层**：不在桌面运行时 | 桌面版才有本地工作空间 |
| `desktop_bridge_incomplete` | **前端桥接层**：在桌面但缺方法 | 列出缺失成员，提示更新应用 |
| `desktop_unexpected` | **前端桥接层**：未知错误兜底 | 操作未完成，原因未知 |
| `vault_locked` | 排他锁被存活进程持有 | 先关闭那个拾念窗口 |
| `vault_format_unsupported` | Vault 版本高于本应用 | **要求升级应用，不允许强行打开** |
| `vault_corrupt` | `vault.json` 损坏/字段非法 | 拒绝当作有效工作空间 |
| `vault_fingerprint_mismatch` | 主密钥与 Vault 记录指纹不一致 | 换机/密钥文件错配 |
| `vault_path_unsafe` | 符号链接 / Junction / 字面歧义 | 安全拒绝，不给"继续"按钮 |
| `vault_not_found` | 目录里没有 `vault.json` | 不是工作空间 |
| `vault_already_exists` | 目录里已有 `vault.json` | 改用"打开" |
| `vault_key_missing` | `<userData>/keystore/<vaultId>.key.enc` 不存在 | **不会自动生成新密钥覆盖旧数据** |
| `vault_key_unavailable` / `vault_key_corrupt` | 信封无法解开 | 检查系统安全存储可用性 |
| `vault_io_error` | I/O 失败 | 检查权限/磁盘 |
| `core_ready_timeout` | Core 握手超时 | 明确告知超时；不静默回退 |
| `core_fork_failed` / `core_entry_missing` | Core 进程起不来 / 入口文件缺失 | 提示安装可能不完整 |
| `core_stopped_unconfirmed` | 未在兜底窗口内确认退出（zombie） | 明确告知"不会启动新的写入者" |
| `core_previous_not_stopped` | 上一次 Core 未确认停止即请求启动 | 拒绝启动，不允许"强制启动第二个写入者" |
| `core_error_requires_reset` | Core 处于 error，需显式 `reset()` | 提示需重置，不提供"自动恢复" |
| `recovery_not_implemented` | 恢复密钥向导未实现（契约 §6.2） | 接口契约已定义，向导未开发 |

> 以上码表**不追求穷尽**（契约 §3.9 明确允许未知码继续出现）。未收录的码由
> `describeDesktopErrorCode()` 输出「操作未完成（错误码：xxx）。」并**保留原始 code** —— 这是第三段的兜底。

### 3.3 第三段：未知码兜底（硬要求）

- **原样展示码**（`<code>{code}</code>`，有 `detailCode` 时一并展示）+ **通用可读说明**；
- 不得吞掉、不得显示为成功、不得静默 `default`；
- 入口页的 `ErrorLine` 已按此实现：精确文案 → 归类文案 → 两个码都展示。

> **文案纪律**：错误码永远展示（`<code>`），但**不得**把 `stderrTail` / 绝对路径以外的技术细节当主文案；
> 不得把 `vault_format_unsupported` 说成"稍后重试就好"，也不得把 `desktop_unavailable` 说成"加载中"。

---

## 4. 数据结构

### 4.1 `DesktopState`（`getDesktopState()` / `shinian:desktop:state`）

```ts
interface DesktopState {
  readonly runtimeMode: 'desktop';
  readonly offlineOnly: boolean;
  readonly appVersion: string;
  readonly electronVersion: string;
  readonly platform: string;
  readonly workspace: {
    readonly initState: 'no-vault' | 'opening' | 'ready' | 'error';
    readonly vault: VaultInfo | null;
    readonly recent: readonly RecentVaultEntry[];
    readonly error: DesktopErrorState | null;
  };
  readonly core: {
    readonly state: 'idle' | 'starting' | 'ready' | 'stopping' | 'stopped' | 'error';
    readonly readyAt: string | null;
    /** 修订 R4：Core 最近一次错误。窗口重载/重连后仍存在；入口页 error 态优先展示它。 */
    readonly lastError: DesktopErrorState | null;
  };
  /** 修订 R2：主密钥保护强度真实状态（等价于 `KeyProtectionStatus`，见 §4.7）。 */
  readonly keyProtection: KeyProtectionStatus;
  /** Vault 生命周期代次：每次切换/重开递增；旧代次的 IPC 请求一律被拒绝。 */
  readonly generation: number;
}
```

> **修订 R2（`keyProtection`）**：契约 §3.1 规定「不得新增第 12 个 IPC 方法」，而 §6.1 又要求把
> 主密钥保护强度如实展示给用户 —— 解法是**只加字段、不加方法**，并入 `getDesktopState()` 返回体。
> **修订 R4（`core.lastError`）**：Core 错误原本只在 `core:error` 事件里携带，窗口重载后原因丢失；
> 加字段后 `error` 态即使刷新窗口也能说清"为什么"。
> 两个修订都只是**加法字段**，不扩 IPC 面；`types.ts` 已同步。

### 4.2 `VaultInfo`

```ts
interface VaultInfo {
  readonly vaultId: string;
  readonly vaultPath: string;        // 主进程校验后的确定绝对路径，不是用户原始输入
  readonly formatVersion: number;    // 1 = 当前唯一支持
  readonly schemaVersion: number;
  readonly masterKeyFingerprint: string; // 'mk1:' + 64 hex，仅指纹，非密钥
  readonly label?: string;
  readonly createdAt: string;        // ISO8601
  readonly isSyncFolder: boolean;    // 位于常见同步盘 → 多端同写会损坏库
  readonly syncFolderKind?: 'onedrive' | 'icloud' | 'dropbox' | 'nutstore' | 'unknown';
}
```

UI 纪律：`masterKeyFingerprint` 是**单向摘要**，可以展示（建议截断），**不得**把它当密钥或用于派生任何东西。

### 4.3 `RecentVaultEntry`

```ts
interface RecentVaultEntry {
  readonly vaultId: string;
  readonly vaultPath: string;
  readonly label?: string;
  readonly lastOpenedAt: string;
  readonly pathExists: boolean;  // 仅 lstat 本层，不递归扫描
  readonly recognized: boolean;  // 是否存在 .shinian/vault.json
  readonly isSyncFolder: boolean;
}
```

UI 纪律：`!pathExists` 或 `!recognized` 时**禁用**"切换"按钮并给出原因徽标（入口页已如此实现）。

### 4.4 错误形状：`DesktopErrorState` 与前端 `DesktopErrorLike`

主进程/事件给的（契约 §3.5）：

```ts
interface DesktopErrorState {
  readonly code: string;            // 例如 vault_format_unsupported / core_ready_timeout
  readonly message: string;         // 用户可读，不含密钥/令牌
  readonly recoveryPath: string | null; // 恢复路径或说明（例如快照目录），无则 null
}
```

renderer 侧统一形状（`bridge.ts`，IPC 错误归一后的结果）：

```ts
interface DesktopErrorLike {
  readonly code: string;        // §3.6 的 10 个 IPC 码之一，或前端桥接层自身码
  readonly message: string;     // 主进程/桥接给的可读说明
  readonly detailCode?: string; // 可选：精确原因码（vault_locked / core_ready_timeout …）
}
```

两层码的用法见 §3：`detailCode` 出精确文案、`code` 出归类文案；两者都缺失才走未知兜底。
`DesktopErrorState.code` 既可能是 IPC 归类码，也可能是透传的具体码（契约 §3.9），两者都必须可展示。

### 4.5 `WorkspaceChangedEvent`（`onWorkspaceChanged` 载荷，5 个变体）

```ts
type WorkspaceChangedEvent =
  | { type: 'workspace:opening'; generation: number; vaultPath: string }
  | { type: 'workspace:ready';   generation: number; vault: VaultInfo }
  | { type: 'workspace:error';   generation: number; error: DesktopErrorState }
  | { type: 'core:state';        generation: number; state: CoreLifecycleState }
  | { type: 'core:error';        generation: number; error: DesktopErrorState };
```

### 4.6 为什么 renderer 侧独立声明一份（不 import `desktop/vaultTypes.ts`）

1. `desktop/**` 是 Electron 主进程工程（`desktop/tsconfig.json`，`NodeNext`）；`src/client/**` 是 Web 工程
   （根 `tsconfig.json` 显式 `exclude: ["desktop"]`）。跨工程 import 会把两套编译设置绑死。
2. 主进程模块依赖 `node:` / `electron`，一旦被 renderer 引用，可能被 Vite 打进浏览器产物或直接编译失败。
3. 契约 §3.5 是唯一权威形状；`src/client/desktop/types.ts` 与它**逐字对齐**，与 `desktop/vaultTypes.ts` 的
   `VaultInfo` 存在**刻意的形状重复**——两侧任何改动都必须先改契约，再同步两份声明。
4. 本轮为方便接入，`types.ts` 额外收了 `PdfFilePick` / `OfflineBackupResult` / `AppMeta` / `OpenExternalResult`
   / `SyncFolderKind` / `VaultDirectoryKind` / `VaultDirectoryProbe` / `KeyProtectionStatus`（形状取自
   `desktop/preload.cts`、契约 §3.5 与 §6.1，**字段一字不改**；不是新契约）。

### 4.7 主密钥保护强度披露（修订 R2，**安全告知要求**）

```ts
interface KeyProtectionStatus {
  readonly backend: 'safeStorage' | 'passphrase' | 'none';
  readonly osSecureAvailable: boolean;   // Electron safeStorage.isEncryptionAvailable()
  readonly degraded: boolean;            // true = 降级/不可用，UI 必须如实告知
  readonly reason: string;               // 纯技术原因，不含密钥/令牌
}
```

来源：`desktop/keyStore.ts` 的 `getKeyProtectionStatus()`，经 `DesktopState.keyProtection` 到达 renderer
（**只加字段、不加 IPC 方法**）。

前端硬要求（不是可选装饰）：

1. `degraded === true` **或** `backend === 'none'` 时**必须**显示明确提示 —— 入口页在 `no-vault`、`opening`、
   `ready`、`error` 各态都会渲染同一个披露块（`WorkspaceEntryPage` 的 `KeyProtectionDisclosure`）。
2. **不得静默略过**，**不得**用绿色/正常态样式把降级"糊过去"：降级用偏黄（`--st-partial`），
   `backend === 'none'` 用偏红（`--st-fail`），并明确写出"无法安全保存主密钥"。
3. 正常态（`degraded === false` 且 `backend !== 'none'`）**不渲染**提示 —— 宁可不说话，也不给"一切安全"的错觉。
4. `reason` 只展示，不解释成原因之外的推断；不得把 `reason` 里的技术串拼成"看起来很安全"的文案。
5. 设置页 / 关于页同样应展示（Antigravity 待办，见 §7.6）。

**口径（任何 UI 文案都不得违反，契约 §6.3 末条）**：

- 本模块只保护**第 [7] 层主密钥信封**（`<userData>/keystore/<vaultId>.key.enc`）。
- **应用隐私锁 ≠ 数据库静态加密**：`control.sqlite` / `tenant.sqlite` 仍然是**明文 SQLite**。
- 因此**任何 UI 文案都不得宣称「数据库已加密」**；入口页的披露块固定带一句
  "应用隐私锁 ≠ 数据库静态加密 … 这不是加密数据库"。
- `backend: 'none'` 的语义是"没有任何可用后端"：按契约 §6 应当**抛错、无明文兜底**，
  所以 UI 必须说"创建或打开工作空间会失败"，不能说"已降级但可用"。

---

## 5. 工作空间初始化状态机 + 桌面模式不强制 Web 登录页

### 5.1 `WorkspaceInitState` 状态机

```
             ┌────────────── selectVaultDir + createVault / openVault / switchVault
             ▼
  no-vault ──► opening ──► ready      （ready 后应进入主界面）
                  │
                  └──────► error ──► (用户显式动作) ──► opening / no-vault
```

- **禁止静默回退**（与契约 §4.3 同源纪律）：`error` 不得自动转 `ready`，不得自动切换其它工作空间，
  不得回退到任何"生产数据库"或别处目录。恢复只能由用户显式点击触发（入口页的「重试 / 重新选择 / 创建工作空间」）。
- `no-vault → opening` 之间必须有一次**成功**的 `selectVaultDir()`；用户取消 = 什么都没发生（不报错）。
- 进入 `opening` 后按钮全部禁用（`busy`），避免并发 `createVault`/`openVault` 触发 `ipc_vault_busy`。

> **可达性限制（SHELL 确认的硬约束，务必读）**：桌面窗口内容由 Core 的 HTTP 服务提供，
> 而**没有 Vault 就无法 `startCore()`** —— 所以「无工作空间」时**没有任何可渲染界面**。
> 首次使用**完全走原生 Electron 对话框**（欢迎框 → 目录选择 → 创建/打开 → 启动 Core → 开窗），
> 本轮不引入 `file://`、不引入自定义协议。
> 因此 `WorkspaceEntryPage` **不是首屏**，它的 `no-vault` 分支**在生产中大概率不可达**，
> 保留只为状态机完整性与边界兜底。**不要**为了让它当首屏而编造 Web 兜底逻辑。

### 5.1.1 `CoreLifecycleState` 语义（修订 R1 —— 前端表述必须与契约 §4.2 一致）

```
  idle ──beginStart()──► starting ──┬──────────────────► ready ──► stopping ──(确认退出)──► stopped
                                    ├──► stopping   （握手未完成/20s 超时即切换或关闭工作空间）
                                    └──► error
  error ──reset()──► idle          （error 的唯一出路；之后必须重新 beginStart() 才能再进 starting）
  stopped ──beginStart()──► starting
```

| 迁移 | 允许? | 前端要传达的含义 |
| --- | --- | --- |
| `starting → ready` | ✅ | 正常启动完成 |
| `starting → stopping` | ✅（**R1 补入**） | 握手未完成时用户切换/关闭工作空间 —— 这是**正常停机**，不是故障 |
| `starting → error` | ✅ | 启动失败（如 `core_ready_timeout` / `core_fork_failed`） |
| `stopping → stopped` | ✅ **仅当确认旧 Core 已退出** | 可以安全启动新的写入者 |
| `stopping → error` | ✅ | 未在兜底窗口内确认退出（zombie）→ `canStartWriter = false` |
| `error → idle` | ✅ **仅经显式 `reset()`** | 用户/外壳做了回收动作 |
| `error → ready` / `error → starting` / 任何"自动恢复" | ❌ | **不得静默回退**，不得自动转 `ready` |

- 补入 `starting → stopping` 的原因：若强行绕行 `starting → error → reset() → idle`，用户会看到一次
  「启动中 → 报错 → 空闲」的**伪故障序列**。前端呈现 `starting` 期间的切换必须显示"正在停止上一次启动"，不是"出错"。
- `stopping → stopped` 只允许在**确认旧 Core 已退出**后发生；未确认 → `error`，此时
  **禁止启动新的写入者**（`canStartWriter = false`）。
- `error` 的唯一出路是 `reset() → idle`（不是直接回 `ready`，也不是直接 `starting`）。
- `DesktopState.core.state` 与 `workspace.initState` 是**两条正交状态**：`ready` 的工作空间里 Core 仍可能
  是 `starting`/`stopping`/`stopped`/`error`。UI 必须分开呈现（备份、解析、切换等动作依赖 Core 就绪）。
- **前端配套硬要求**：桌面模式下，**不得**在旧 Core 未确认停止时继续用「切换工作空间」按钮发请求 ——
  切换期间旧代次请求会被 `ipc_generation_stale` / `ipc_vault_busy` 拒绝。UI 必须：
  ① 切换期间禁用入口（`busy`）；② 收到这两个码时不静默吞掉，而是**重新拉一遍 `getDesktopState()`** 后如实展示；
  ③ 不自动重试、不并发补发。详见 §7.2。

### 5.2 `useWorkspaceState()`（`src/client/desktop/workspace.ts`）

```ts
type WorkspaceLifecycleView = 'web' | 'loading' | 'unavailable' | 'no-vault' | 'opening' | 'ready' | 'error';

interface WorkspaceView {
  readonly mode: 'web' | 'desktop';
  readonly lifecycle: WorkspaceLifecycleView;
  readonly vault: VaultInfo | null;
  readonly recent: readonly RecentVaultEntry[];
  readonly coreState: CoreLifecycleState | null;
  /** 修订 R4：Core 最近一次错误，窗口重载后仍在；入口页 error 态优先展示它。 */
  readonly coreLastError: DesktopErrorState | null;
  /** 修订 R2：主密钥保护强度真实状态；降级/不可用时入口页必须显示披露块。 */
  readonly keyProtection: KeyProtectionStatus | null;
  readonly error: { code: string; message: string; detailCode?: string } | null;
  readonly recoveryPath: string | null;
  readonly busy: boolean;
  readonly reload: () => void;
  readonly createNewVault: (label?: string) => void; // 选目录 → createVault
  readonly openExistingVault: () => void;            // 选目录 → openVault
  readonly switchToVault: (vaultId: string) => void; // 按 vaultId 切换
}
```

实现要点（源码层，`UNVERIFIED`）：

- **权威数据只有 `getDesktopState()`**；事件只做「立刻反映错误 + 触发一次重取」，**不用事件载荷直接拼状态**。
  （SHELL 也确认了同一条：事件可能早于订阅完成，唯一权威源必须是 `getDesktopState()`。）
- 卸载时调用 `subscription.unsubscribe()`（幂等），`mounted` ref 阻止卸载后的 `setState`。
- 所有失败都落到 `error`，**hook 不抛异常**。
- Web 模式不发起任何 IPC 调用，`lifecycle === 'web'`。

### 5.3 "桌面模式不强制 Web 登录页"——只读调查结论 + 精确改动提案

#### 调查结论（`src/client/App.tsx` / `main.tsx` / `pages/LoginPage.tsx`）

| 位置 | 内容 | 结论 |
| --- | --- | --- |
| `App.tsx` L61-66 | `Shell()` 持有 `username` / `checked` / `v2Theme` | 登录态是**组件内 state**，无全局 store |
| `App.tsx` L68-74 | `api.checkSession()` → `setUsername(res.username)` / `catch(setUsername(null))` / `finally(setChecked(true))` | 唯一的会话来源 |
| `App.tsx` L76-81 | `if (checked && !username && location.pathname !== '/login') navigate('/login', { replace: true })` | **唯一的强制登录守卫** |
| `App.tsx` L83-90 | `if (!checked) return <div className="app-loading">…` | 会话检查期间的加载态 |
| `App.tsx` L117 | `const isLogin = location.pathname === '/login';` | 仅用于隐藏外壳 |
| `App.tsx` L171 | `<Route path="/login" element={<LoginPage onLogin={setUsername} />} />` | 登录页是普通路由 |
| `LoginPage.tsx` L22-25 | `api.createAccount(...)` → `onLogin(res.username)` → `navigate('/')` | 桌面版没有 `/api/session/*` 通路时，这里必然失败 |
| `main.tsx` L14-15 | `createRoot(...).render(<App />)` | 没有任何模式分支 |

**结论**：登录守卫只有一处（`App.tsx` L77-81 的 effect），它是"未登录就跳 `/login`"的纯前端重定向；
`main.tsx` 无需改动；`LoginPage` 也无需改动（只要不再被送到它）。因此桌面模式跳过登录
**只需要在那一行条件上加一个守卫**——纯加法、≤2 行。

#### 提案 A（**推荐，2 行，纯加法**）——桌面模式不再强制跳登录页

文件 `src/client/App.tsx`：

```diff
  // 第 38 行已是 import api from './api';
+ // 第 39 行新增（紧邻 api import）：
+ import { isDesktopRuntime } from './desktop/bridge';

  // L77-81 的 effect 内，L78 原逻辑：
-     if (checked && !username && location.pathname !== '/login') {
+     if (checked && !username && location.pathname !== '/login' && !isDesktopRuntime()) {
        navigate('/login', { replace: true });
      }
```

- **改动行数**：+1 import 行，+1 条件；**无删除、无重构、无布局/色彩改动**。
- **为何安全**：
  1. Web 模式下 `isDesktopRuntime()` 恒为 `false`，条件与原来**逐位等价**（`x && true === x`），Web 行为零变化；
  2. `isDesktopRuntime()` 只做 `typeof === 'function'` 形状探测，**不抛异常、不发 IPC、不读磁盘**，可以安全放在 render 期间的 effect 里；
  3. 桌面模式下只是**不自动跳转**，并没有绕过任何服务端鉴权（服务端鉴权仍在 Core 一侧，本轮不改服务端）。
- **重要限制（必须同时讲清楚）**：提案 A 只解除"强制跳登录页"。桌面模式下 `api.checkSession()` 仍会请求
  `/api/session/check`，在本地 Core 的 transport 接通（§7.1）之前，请求会失败 → `username === null` →
  主界面会以"未登录"状态渲染并出现接口错误。**因此 A 必须和 §7.1 的传输层抽象一起落地**，否则只是把
  "登录页"换成"空壳主界面"。本轮**不宣称**桌面免登录已可用。

#### 提案 B（**可选，1 行，纯加法**）——给入口页一条最小路由

文件 `src/client/App.tsx`（需 Lead 批准，因为它改的是既有文件）：

```diff
+ import WorkspaceEntryPage from './desktop/WorkspaceEntryPage';
...
  // 紧邻 L170 的 /settings/ai 路由，新增一行：
+ <Route path="/workspace" element={<WorkspaceEntryPage />} />
```

- 纯加法：未命中不影响任何既有路径；`/workspace` 不在 `V2_EXACT` 里 → 走 legacy 外壳 + `Rail`，不改布局。
- 本轮**未执行**此改动（`App.tsx` 一行未动），入口页因此暂时没有路由指向它。

#### 提案 A / B 的本轮处置（Lead 裁决，**刻意不落地**）

- **本轮不落地 A、也不落地 B**。理由：
  1. A 单独落地 = 一个**已知不完整**的状态（未登录空壳主界面）交给用户；
  2. `App.tsx` 正被 Antigravity 主线改造，2 行改动会制造冲突；
  3. B 同理：入口页现在没有可用的桌面状态通路，挂上去只能显示 web 提示。
- **交付形态就是"逐行改动提案"**（文件 / 行号 / 原逻辑 / 改法 / 为何安全），供后续与 transport 一起落地、可审计。
- 与 §7.1 的关系：R5 已确认**不需要 baseUrl**，所以 A 与 transport 的耦合点只剩"桌面下不强制跳登录页"这一件事。
- 与可达性（§5.1 注）的关系：B 落地后 `/workspace` 也只是应用内入口/切换面板，**不是首屏**。

#### 提案 C（**本轮不做**，仅方案）——`vault === null` 时自动落到入口页

在 `Shell` 内用 `useWorkspaceState()`：`mode==='desktop' && lifecycle!=='ready'` 时把 `/`、`/search` 等
重定向到 `/workspace`，`ready` 后再放行主界面。**这需要一个稳定的桌面状态订阅 + transport 层**，
属于 Antigravity 主线的接入工作；本轮只登记，不改代码（避免动路由守卫的既有行为，契约 §7.2-5）。
注意：无 Vault 时窗口里本来就没有可渲染页面（§5.1 注），因此 C 的价值主要是"应用内切换失败时的落地页"。

---

## 6. 桌面 / Web 行为差异表

| 维度 | Web 模式 | 桌面模式 | 备注 |
| --- | --- | --- | --- |
| 运行模式检测 | `isDesktopRuntime() === false` | `true` | 桥接形状探测，非 `in` 判断 |
| 数据通路 | `fetch('/api/…')` 同源相对路径 | **同样**是 `fetch('/api/…')` 同源相对路径（renderer origin = Core origin） | 修订 R5：**不需要** baseUrl/端口；令牌由主进程按 `webContentsId` 注入（§7.1） |
| 首次使用 / 首屏 | 浏览器直接打开登录页/主界面 | **原生 Electron 对话框**（欢迎框 → 选目录 → 创建/打开 → 启动 Core → 开窗） | 无 Vault 就没有 Core，也没有可渲染页面；入口页**不是**首屏 |
| 登录 | 强制 `/login`（`App.tsx` L77-81） | 建议不强制（提案 A，**本轮不落地**） | 提案 A 未落地前行为与 Web 相同 |
| 工作空间（Vault） | 不存在此概念 | `createVault` / `openVault` / `switchVault` / 最近列表 | 路径必须经原生对话框授权 |
| PDF 选择 | `<input type="file">` 上传 | `pickPdfFile()` 原生选择，主进程给 path/name/size/sha256 | renderer 不读文件 |
| 外链 | `window.open` / `<a target=_blank>` | `openExternalUrl()`，主进程协议白名单 | 桌面里不要用 `window.open` |
| 停机备份 | 无 | `runOfflineBackup()`；打包版可能 `packaged-unavailable` | `ok:false` 必须如实展示 |
| 错误形态 | `ApiError`（HTTP status + body） | `DesktopIpcError`（`code` + 可选 `detailCode` + 可读 message）→ 归一为 `{code, message, detailCode?}` | `detailCode` 给精确文案、`code` 给归类文案（§3） |
| 能力缺失 | 不适用 | `desktop_unavailable` / `desktop_bridge_incomplete` | 明确错误，绝不 polyfill |
| 状态同步 | 无（每次请求） | `getDesktopState()` + `onWorkspaceChanged()` 事件 | 事件带 `generation`，旧代次忽略；事件只触发重取 |
| 主密钥保护强度 | 服务端持有，前端不可见 | `DesktopState.keyProtection`（修订 R2） | 降级/不可用**必须**披露；**不得**宣称数据库已加密 |
| 密钥 | 服务端持有 | 主进程 `safeStorage`/DPAPI 信封，**不进 renderer** | renderer 只见 `mk1:` 指纹 |
| 离线 | 取决于部署 | `offlineOnly` 门禁（`DesktopState.offlineOnly`） | 不得绕过 |

---

## 7. Antigravity 待办清单

> 下面每一项都**未开始**。按建议顺序排列；P0 是"桌面版能不能用"的前置。

### 7.1 【P0】`src/client/api.ts` 传输层抽象（**已定案：不需要 baseUrl**）

- **结论（Lead 裁决 R5，契约 §3.8；不再开放讨论）**：主窗口是
  `window.loadURL('http://127.0.0.1:<port>/')`，**渲染进程自身的 origin 就是 Core 的 origin**，
  桌面令牌由主进程经 `session.webRequest.onBeforeSendHeaders` **按 `webContentsId` 精确注入**，
  只对发往 `http://127.0.0.1:<当前端口>` 的请求生效。因此：
  1. `api.ts` 的所有请求**保持同源相对路径**（`fetch('/api/...')`），**不要**拼绝对 URL；
  2. `DesktopState` / `AppMeta` **不出现、也不得新增** `port` / `baseUrl` —— 加了等于把令牌注入的判定点
     交给页面拼接，并模糊"禁止加载任意远程页面"的边界；
  3. **不要**新增第 12 个 IPC 方法。
- **那么传输层抽象还要做什么**：只需要 ① 把 `request<T>()`（L166-188）与 `STANDALONE_MODE`（L146、L167-172）
  收成同一入口的适配器（`webFetchTransport` / `standaloneTransport`，行为不变；桌面模式直接用 `webFetchTransport`
  即可，因为同源相对路径天然命中）；② 桌面模式下**不做**「未登录 → 跳登录页」的强制重定向（见 §7.4 / 提案 A）。
  `api.ts` 的 300+ 个方法签名**一律不动**。
- 原「(a) 反向代理 /(b) preload 注入 base /(c) 新增 IPC」三候选**全部不采用**（Lead 已裁决）。

### 7.2 【P0】`Rail` 的「切换工作空间 / 停机备份」入口

- 位置：`src/client/v2/ui/Rail.tsx`（既有组件，本轮未动）。
- 只在 `isDesktopRuntime()` 时渲染这两项，Web 模式不显示（不显示灰按钮，避免"看起来坏了"）。
- 切换：`getRecentVaults()` 渲染列表 → `switchVault(vaultId)`；`!pathExists || !recognized` 的条目录禁用 + 原因。
- 备份：`runOfflineBackup()`；`ok === false` 或 `mode === 'packaged-unavailable'` **必须如实提示**
  （001A §10.2：不伪装成功）。`stderrTail` 只作为"技术细节"折叠，不进主文案。
- 交互期间禁用按钮（`ipc_vault_busy` / 重复点击）。
- **【硬要求 · 修订 R1】切换期间不得"接着发请求"**：
  - 旧 Core 未确认停止时（`core.state ∈ {starting, stopping}` 或 `canStartWriter === false`，见 §5.1.1），
    **不得**让「切换工作空间」按钮继续派发新请求；切换期间按钮禁用（`busy`），且不并发补发。
  - 若仍收到 `ipc_generation_stale` 或 `ipc_vault_busy`：**不得静默吞掉**，也不得盲目自动重试 ——
    正确做法是**重新拉一遍 `getDesktopState()`**（权威源），把最新 `generation` / `core.state` / `error`
    如实呈现给用户，再由用户决定是否重试。
  - 理由：这两码正是"代次已换 / 正在切换"的信号；用旧上下文继续发请求只会重复失败并污染状态。
  - 参考实现：`workspace.ts` 的 `useWorkspaceState()` 已按此处理（失败即落 `error` + 由 `reload()` 重取，
    不自动重试、不拼接第二份状态）。`Rail` 若自行实现，必须复用同一 `settle` 语义。

### 7.3 【P1】PDF 原生选择与外链通道

- 资源上传：`isDesktopRuntime()` 时改走 `pickPdfFile()`，把 `{path,name,size,sha256}` 交给 Core；
  **不要**在 renderer 里 `FileReader` 后再拼路径——桌面版的正确链路是主进程给路径。
- `pickPdfFile()` **需要活跃 Vault**（§3.2 第 4 行），无 Vault 时会被 `ipc_vault_not_open` 拒绝 → 顺手引导到入口页。
- 外链：统一 `openExternalUrl(url)`；`ok:false` 展示 `reason`。禁止在 Electron 里 `window.open` 绕过白名单。

### 7.4 【P1】`LoginPage` / 登录守卫的桌面跳过

- 直接采用 **§5.3 提案 A**（`App.tsx` +2 行），`LoginPage.tsx` 无需改动。
- 落地顺序：**先**做 §7.1 transport，**再**合入提案 A；否则桌面会呈现"未登录空壳主界面"。
- 若将来要在桌面保留本地口令，另立任务（契约 §6.2 只定义恢复密钥接口，未做向导）。

### 7.5 【P1】`src/server/resourceService.ts`：`retryExtraction` 占位与 `file_ref` 防逃逸

（`src/server/**` 本轮**只读**，以下只登记，不改。）

- `retryExtraction()`（**L366-384**）当前是占位实现：无条件抛 `retry_requires_file_reupload`，
  并把 `extraction_status` 写回 `failed`。其中 `const buffer = Buffer.from(''); void buffer;` 是明显的占位残渣。
  → UI 侧"重试解析"按钮**不要承诺能重试**；把 `retry_requires_file_reupload` 映射为"请重新上传原文件"。
- `file_ref` 防逃逸：写入侧 L301-302 固定 `${id}.pdf`；但读取/删除侧 L356-361 与 L370 直接
  `join(resourceDir, current.fileRef)`。若 `file_ref` 被篡改（导入/迁移/同步），`..` 会逃出 `resourceDir`。
  建议在两处读取点加与 Vault 同级的规范化 + 前缀校验（`resolve()` 后必须落在 `resourceDir` 之内），
  与契约 §5.3-1/2 的路径纪律保持一致。桌面化之后攻击面从"renderer 上传"变成"主进程路径授予"，这项校验更必要。

### 7.6 【P2】其它

- 路由接线：提案 B（1 行，**本轮刻意不落地**，见 §5.3）；提案 C（`vault === null` 自动落入口页）只登记。
- 外壳展示 `getAppMeta()` 的 `appVersion` / `offlineOnly`（设置页或关于面板）。
- **设置页 / 关于页也要展示 `keyProtection`**（修订 R2）：入口页只在"打开工作空间之后"才可见，
  设置页是用户主动去找这类信息的地方；降级/不可用时同样必须显示，且带同一句
  "应用隐私锁 ≠ 数据库静态加密"的口径声明。
- 桌面原生窗口主题与 `--v2-theme`（dark/paper）的一致性；入口页目前只消费既有 token 并带兜底值。
- 入口页真实窗口目视复核：对比度、焦点环、窄窗口换行、`prefers-reduced-motion`。
- **首屏 / 首次使用流程**（不在本轮前端范围）：欢迎框 → 目录选择 → 创建/打开 → 启动 Core → 开窗，
  全部由主进程原生对话框承担。前端**不要**为"无 Vault 时的首屏"补 web 兜底界面，
  也**不要**引入 `file://` 或自定义协议渲染入口页。

---

## 8. 本轮范围声明 + 已知缺口

### 8.1 范围

本轮**只**提供：类型定义（§4）、接口封装（§1/§2 的调用层）、接口文档（本文件）、一个应用内的工作空间入口 / 切换面板。
**未大规模修改既有页面布局 / 色彩 / 组件结构**；`api.ts` / `App.tsx` / `main.tsx` / `pages/**` / `v2/**` /
`desktop/**` / `src/server/**` **一行未改**。

### 8.2 自检（真实结果）

```powershell
cd 'D:\联动日程表'; npm run typecheck
# > shinian@0.1.0 typecheck
# > tsc --noEmit
# EXITCODE=0
```

附加静态自检（grep）：

- `src/client/desktop/**` 内 import 仅 `react` / `./types` / `./bridge` / `./workspace` / `./*.module.css`；
  **0 处** import `desktop/` 或 `src/server/`；
- **0 处** `any` / `@ts-ignore` / `@ts-expect-error`；
- **0 处** mock / 假数据（`window.shinianDesktop` 只在 `bridge.ts` 出现 2 处真实读取）；
- 未跑 `desktop/**` 与 `src/server/**` 的任何检查（不属于本轮交付面）。

### 8.3 `UNVERIFIED` 清单

1. `window.shinianDesktop` 的 11 方法 + 1 事件**是否真的按契约暴露**（未启动 Electron；preload 由 SHELL-IPC 负责）。
2. 桥接形状探测在真实 `contextBridge` 对象上的表现（跨桥接的函数包装是否都满足 `typeof === 'function'`）。
3. `onWorkspaceChanged` 的取消订阅是否真的 `removeListener`（依赖 SHELL-IPC 实现）。
4. `WorkspaceEntryPage` 的真实渲染：布局、对比度、焦点可达性、窄窗口换行、spinner 动画降级。
5. `useWorkspaceState()` 在真实事件流下的时序（opening → ready/error 的重取是否够及时、有无闪烁）。
6. 全部错误码到 UI 文案的映射是否与主进程实际返回一致（码集来自契约，非实测）；`detailCode` 是否真的按两层码下发未验证。
7. `DesktopState.keyProtection`（R2）与 `core.lastError`（R4）是否已在主进程侧真实填充未验证；
   披露块在真实降级环境（safeStorage 不可用）下的呈现未验证。
8. 提案 A / B 的改动未应用、未验证。
9. 打包态（`packaged-unavailable`）路径完全未涉及。
10. 入口页在真实桌面应用中的可达路径未验证（首屏为原生对话框，本页应由应用内入口加载）。

### 8.4 契约问题与裁决结论（已由 Lead 裁决）

| # | 事项 | 裁决 / 结论 | 状态 |
| --- | --- | --- | --- |
| G1 | renderer 是否需要 Core 的 `baseUrl` | **不需要**（修订 R5，契约 §3.8）：renderer 与 Core 同源，令牌由主进程按 `webContentsId` 注入；`DesktopState`/`AppMeta` 不出现也不得新增 `port`/`baseUrl`。`api.ts` 保持相对路径即可 | ✅ 已裁决 → §7.1 |
| G2 | §3.6 只有 10 个 IPC 码，而 Vault/Core 会透传 | **裁决**（契约 §3.9）：IPC 层 10 码 + 透传码 + **未知码兜底**三段处理；未知码必须原样展示，不得吞掉/不得显示成功 | ✅ 已裁决 → §3 |
| G3 | `DesktopState` 缺 Core 错误 | **已采纳**（修订 R4）：`core.lastError: DesktopErrorState \| null`；前端 error 态优先展示 | ✅ 已落地（types + 文档 + 入口页） |
| G4 | 提案 A 单独落地 = 未登录空壳主界面 | **本轮不落地 A/B**；逐行改动提案保留在本文件即交付形态（可审计）。A 必须与 §7.1 transport 一起落地 | ⏸ 刻意不落地 |
| G5 | 入口页暂无路由 | 同上（提案 B 待与 A 一起合入） | ⏸ 刻意不落地 |
| G6 | 「无 Vault 时没有可渲染界面」（SHELL 确认） | 首次使用走原生对话框；入口页**不是首屏**，`no-vault` 分支生产大概率不可达。**不得**为此编造 web 兜底逻辑，不引入 `file://`/自定义协议 | ✅ 已写入文档 §0.2/§5.1/§7.6 |
