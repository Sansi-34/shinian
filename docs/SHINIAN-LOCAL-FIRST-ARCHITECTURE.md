# 拾念（SHINIAN）Local-first 桌面架构迁移评估报告（修订确认版）

> 本文保留桌面架构迁移时的评估与取舍。当前的手机、电脑和自托管云端如何互联，见[产品愿景](SHINIAN-PRODUCT-VISION.md)与[多端互联说明](deploy-docker-mcp.md#多端互联)。

- **任务编号**：`SHINIAN ARCH-010` / `SHINIAN ARCH-010B`
- **评估性质**：纯只读源码审查与架构设计确认（未修改任何业务源码、未启动动态测试、未触碰真实部署数据、未安装远程服务器组件、未推送仓库）
- **关联三件套文档**：
  - 产品愿景、哲学与边界：`docs/SHINIAN-PRODUCT-VISION.md`
  - 成长日记与 Personal Agent 扩展设计：`docs/SHINIAN-GROWTH-SYSTEM-DESIGN.md`
  - 桌面迁移架构评估与实施路线（本文档）：`docs/SHINIAN-LOCAL-FIRST-ARCHITECTURE.md`
- **基线范围**：工作区只读源码盘点（`src/db`、`src/server`、`src/client`、`drizzle`、`scripts`、`package.json`、`vite.config.ts`、`index.html`）及最新独立安全审计基线（`SHINIAN-REAUDIT-009C-01C.md`、`SHINIAN-INFRA-001.md`、`docs/backup-restore.md`）

---

## 一、拟定实施架构决策总览（ARCH-010B 确认）

基于初版架构评估，以下 **12 项架构路线作为拟定实施决策**（具体发行平台最终范围及商业代码签名证书采购仍需产品负责人最终确认）：

| 编号 | 拟定架构决策 | 边界与说明 |
|---:|---|---|
| **D1** | 采用 **Electron**，复用现有 React、Node.js、Fastify、SQLite、Drizzle、AI SDK 及业务 Core | 估算复用现有绝大部分业务代码（具体复用比例属工程估算，非已实测结论）。 |
| **D2** | 采用 **`Main + Preload + UtilityProcess + BrowserWindow`** 多进程隔离架构 | 渲染层强制 `contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`。 |
| **D3** | 初期采用**受保护的动态回环通信**，后续经**专项技术原型验证**再决定是否切换零端口自定义协议 | 不预设零端口必然替换，须实测验证 SSE、取消传播、错误语义与二进制导出。 |
| **D4** | **SQLite 作为唯一权威事务数据源** | 禁止将活跃 SQLite 直接作为多设备文件同步协议；保留双库（控制库 + 业务库）与附件架构。 |
| **D5** | 支持用户自主选择与切换本地 **Vault** | 严格区分 9 类数据层次，业务资产与本机配置、独立安全密钥物理分离。 |
| **D6** | 支持 **Markdown、JSON、原始附件开放导出** | 与停机完整灾备双轨并行，保障用户随时带走可读个人资产、无厂商锁定。 |
| **D7** | 模型密钥通过 **OS 安全存储（按 Electron 版本选型并检测不安全降级）+ 恢复密钥机制** 保护 | 严禁明文主密钥随 Vault 暴露；明确应用隐私锁不等于数据库静态加密。 |
| **D8** | 默认**本机单用户免注册使用** | 消除首次启动配置环境变量和 12 位口令门槛；可选本地隐私锁；不强制在线账号。 |
| **D9** | **保留现有 Web 自部署代码，但不再作为主要产品开发方向** | 保持源码兼容以复用测试资产与少量自部署场景，**但不承诺零维护成本**。 |
| **D10** | **Windows x64 为建议首发目标**，macOS / Linux 后续扩展 | 发行平台最终范围与商业签名证书采购待产品负责人确认。 |
| **D11** | **所有动态开发测试及桌面安装包验证均在远程隔离环境或远程 CI 执行** | **不在开发者 Windows 电脑运行动态业务测试**；绝不同步真实 Vault、密钥与私人附件。 |
| **D12** | **最终用户免 Docker、免 Node.js、免 VPS** | 下载桌面安装包即可离线使用基础能力，不得做成访问远程网站的空壳。 |

---

## 二、当前架构与目标 Local-first 桌面架构对照

### 2.1 架构全景对照图

```mermaid
flowchart LR
    subgraph Current["当前架构：单实例单用户自部署 Web 应用"]
        direction TB
        C_Browser["用户浏览器 (BrowserRouter + Cookie shinian_sid + Google Fonts 外链)"]
        C_Fastify["Node.js 单进程 (tsx src/server/index.ts 固定端口 127.0.0.1:3000)"]
        C_Auth["强制口令登录 (SHINIAN_OWNER_USERNAME/PASSWORD 环境变量)"]
        C_DB["仓库内静态目录 db/ (control.sqlite + tenant.sqlite + resources/ + 明文 master.key)"]
        C_CLI["运维脚本命令行 (手动停服运行 backup-all.mjs / restore-backup.mjs)"]
        C_Net["外部模型 / GitHub / Crossref / 网页抓取 (无全局离线总闸)"]

        C_Browser -->|"同源 HTTP / SSE / Base64 JSON 上传"| C_Fastify
        C_Fastify --> C_Auth
        C_Fastify --> C_DB
        C_Fastify --> C_Net
        C_CLI -.->|"人工命令行停机操作"| C_DB
    end

    subgraph Target["目标架构：拾念 Local-first 开源桌面软件 (Electron)"]
        direction TB
        T_Win["Electron BrowserWindow (sandbox=true, contextIsolation=true, 离线本地字体)"]
        T_Preload["最小白名单 Preload IPC (校验 senderFrame、参数、当前 vaultId、授权范围)"]
        T_Main["Electron Main 主进程 (单实例锁、Vault 管理、OS 安全存储、停机确认与灾备、生命周期守护)"]
        T_Core["Electron UtilityProcess：共享拾念 Core (个人知识大脑 + AI 成长伙伴 + 成长日记投影 + P0 安全门禁)"]
        T_Vault["用户自选本地 Vault (权威库 / 原始资料 / 成长事件与日记 / 可重建索引 / 灾备 / 导出)"]
        T_UserData["OS 标准 userData (本机配置 app-config.json + OS 安全存储主密钥信封)"]
        T_Net["分级受控出站边界 (L0 纯离线 / L1 本机服务地址 / L2 远程 BYOK+P0-01 / L3 授权联网研究)"]

        T_Win -->|"初期：可信窗口限定动态回环+256位令牌 / 后续 PoC：app:// 零端口"| T_Core
        T_Win -->|"受控原生系统 IPC"| T_Preload
        T_Preload --> T_Main
        T_Main -->|"生命周期托管 / 内存注入解封密钥与 Vault 路径"| T_Core
        T_Main --> T_UserData
        T_Main -->|"三层停机确认后执行 P0-02 灾备/升级快照"| T_Vault
        T_Core --> T_Vault
        T_Core --> T_Net
    end
```

### 2.2 与产品三大核心能力及成长系统的承接关系

拾念的正式产品定位是**帮助用户理解自己人生的本地优先、开源 AI 个人成长软件**（详述见 `docs/SHINIAN-PRODUCT-VISION.md`）。桌面架构直接承载其三大能力与未来扩展：
- **个人知识大脑**：由共享 Core + Vault 本地 SQLite 权威库与原始资料区承载，离线 100% 可检索、可关联、可沉淀。
- **AI 成长伙伴**：保留现有上下文引擎、来源三态披露与 BYOK/本机模型能力，严格受 `P0-01` 出站门禁和全局离线总闸约束。
- **成长日记**：基于现有业务记录通过统一成长事件契约实时派生时间线，严禁建立第二套事实孤岛，后续演进最小日记确认版本层（详述见 `docs/SHINIAN-GROWTH-SYSTEM-DESIGN.md`）。
- **未来 Personal Agent 预留接入层**：不在当前桌面原型实施，预留受控本地授权网关与候选区写入边界，保证 Agent 可更换而用户资产始终留在拾念 Vault。

---

## 三、现有源码盘点、模块复用矩阵与延期清单

### 3.1 全仓源码规模实测盘点（只读事实）

| 代码层级 | 目录 | 文件数 | 代码行数（LOC） | 核心技术栈与外部依赖（已实测） |
|---|---|---:|---:|---|
| **数据与路径层** | `src/db/` | 3 | 1,288 | `better-sqlite3`（运行时唯一原生 `.node` 模块）、`drizzle-orm`、`AsyncLocalStorage` |
| **后端业务与安全层** | `src/server/` | 64 | 37,015 | Fastify 5、`@fastify/cookie`、`@fastify/static`、Zod 4、Vercel AI SDK（`ai` + `@ai-sdk/openai-compatible`）、纯 `node:crypto/fs/path/zlib/dns` |
| **前端应用层** | `src/client/` | 149 | 80,895 | React 19、React Router 7（`BrowserRouter`）、Vite 6、Cytoscape 3（含 `v2/` 99 文件 45,019L、`standalone/` 4 文件 3,372L） |
| **数据库迁移层** | `drizzle/` | 29 | 1,202 | `control-migrations/` 1 份（2 张表）+ `migrations/0000–0026` 28 份（43 张业务表，其中 `schema.ts` 声明 22 张） |
| **灾备与隔离脚本** | `scripts/backup-all.mjs`、`restore-backup.mjs`、`lib/testIsolation.mjs` | 3 | ~2,950 | `better-sqlite3`、纯 `node:fs/crypto/path`（已完成 P0-02 与 INFRA-001 应用层防穿越加固） |
| **业务源码合计** | `src/` + `drizzle/` | **245** | **120,400** | 后端累计注册 **约 200 条路由**（直接注册 145 条 + `workspaceRoutes.ts` `bind()` 56 条，含 ~196 条 `/api/*`）；前端 `fetch` 仅集中在 `src/client/api.ts` **4 处**，`EventSource`/`WebSocket`/`document.cookie`/`window.open`/`indexedDB` 均为 **0 处** |

### 3.2 现有功能复用、适配与延期总清单

> **边界声明**：下表中的“预计复用比例”与工作量分级均基于当前只读源码静态审查的**工程估算**，并非实测完成指标，具体改造成本以 `DESKTOP-001` 原型与远程 CI 验证结果为准。

| 分类 | 模块 / 能力范围 | 典型源码位置 | 处理策略与改造说明 | 落地阶段 |
|---|---|---|---|---|
| **一、直接复用（零或极少改动）** | 念头、主题、计划、实践、经验、记忆、日程、回顾、问我的记录、知识关联、图谱、PDF 文字层解析、ZIP 打包、单主题 MD 导出 | `topicService.ts`、`planService.ts`、`practiceService.ts`、`experienceService.ts`、`knowledgeService.ts`、`scheduleService.ts`、`reviewData.ts`、`contextEngine.ts`、`companion.ts`、`pdfText.ts`、`zip.ts`、`topicExportService.ts`、`src/client/v2/**` | 核心业务规则与界面交互直接复用，**不删减任何既有业务功能**；`pdfText.ts` / `zip.ts` 为纯 `node:zlib` 实现，无外部二进制依赖。 | `DESKTOP-001` 起直接继承 |
| **二、轻量桌面适配（必须改动）** | 启动与数据路径解耦 | `src/db/db.ts`、`src/db/dataPaths.ts`、`src/server/index.ts` | 消除模块顶层立即开库与相对路径 `../../drizzle/migrations`、`../../dist/client` 硬编码；抽出 `initDatabase(opts)` / `closeAllDatabases()` / `createApp(opts)`；显式配置 `PRAGMA busy_timeout`、`wal_checkpoint(TRUNCATE)`、优雅退出与 `bodyLimit` 修复。 | Phase 0 / `DESKTOP-001` |
| **二、轻量桌面适配（必须改动）** | 鉴权与单用户桌面会话 | `src/server/auth.ts`、`src/server/index.ts:195-240`、`LoginPage.tsx`、`Rail.tsx` | 增加 `SHINIAN_RUNTIME_MODE=desktop` 分支：默认本机自动解锁单用户 + 可信窗口回环令牌校验；保留 `web` 模式原口令认证。 | `DESKTOP-001` |
| **二、轻量桌面适配（必须改动）** | 密钥注入与安全存储 | `aiSettings.ts`、`githubSettings.ts`、`mcpClient.ts`、`aiProvider.ts` | 将直读 `masterKeyFile` 抽象为可注入 `KeyProvider`（桌面从主进程经 OS 安全存储解封注入内存，Web 保持文件读取）。 | `DESKTOP-001` |
| **二、轻量桌面适配（必须改动）** | 前端通信、离线净化与桌面文案 | `index.html:8-13`、`src/client/api.ts`、`SettingsAiPage.tsx`、`ToolsMcpSettingsSection.tsx`、`MemoriesV2Page.tsx`、`ResourceQuickImportPanel.tsx`、`TopicExportPanel.tsx` | 移除 `index.html` Google Fonts 外链；在 `api.ts` 4 处 `fetch` 下抽象传输层；按运行模式切换自部署/CLI 文案；原生文件选择导入 PDF 与原生保存对话框导出；外链统一经主进程白名单放行。 | `DESKTOP-001`（核心）+ Phase 2（全量文案与导出增强） |
| **二、轻量桌面适配（必须改动）** | 停机灾备模块化 | `scripts/backup-all.mjs`、`scripts/restore-backup.mjs` | 将核心函数拆出供桌面主进程在三层停机确认后调用，原 CLI 入口完整保留。 | Phase 0 / `DESKTOP-001` |
| **二、轻量桌面适配（必须改动）** | 联网总闸与搜索收口 | `searchProviders.ts`、`workspaceSettings.ts`、`aiSettings.ts` | 统一 `githubProvider` 读取 DB 加密 Token；新增全局离线/网络授权开关；收口 `allowLocal` 防自反 SSRF 与局域网隔离。 | Phase 0 / Phase 2 |
| **三、明确延期功能（不阻塞原型）** | 全库 Markdown Vault 开放导出、升级前自动停机快照与回滚向导、可选本地隐私锁、恢复密钥导入导出向导 | 新增模块（依赖 Vault 稳定与灾备模块化） | 桌面完整体验核心，但不作为 `DESKTOP-001` 最小原型阻塞项。 | Phase 2（桌面 Beta） |
| **三、明确延期功能（不阻塞原型）** | 成长日记完整功能（统一成长事件投影升级、每日日记草稿、版本确认与来源联动清洗） | 基于 `SHINIAN-GROWTH-SYSTEM-DESIGN.md` 契约实施 | 需在桌面基座与 `P0-01` 门禁稳定后落地，**本阶段不新增表**。 | Phase 2 后期 / 独立成长专项 |
| **三、明确延期功能（不阻塞原型）** | 零端口自定义协议（`app://shinian` + `fastify.inject()`）技术验证与切换决策 | `desktop/` 通信网关 PoC | 必须通过专项技术原型实测（SSE、取消、错误、二进制流导出）后再决定是否正式替换受保护动态回环。 | Phase 2–3（PoC 决策点） |
| **三、明确延期功能（不阻塞原型）** | macOS / Linux 多端签名公证发行、自动更新（`electron-updater`） | CI/CD 打包与签发流水线 | Windows x64 首发验证完成后，按产品负责人确认的平台与证书采购计划推进。 | Phase 3（正式发行） |
| **三、明确延期功能（不阻塞原型）** | 可选 E2EE 云同步、原生 iOS 客户端、Personal Agent 受控本地接入网关 | 独立立项与安全评审 | 严禁提前开发活动采集系统、常驻外部 Agent 或通用工具执行平台；同步与 iOS 共享领域数据契约而非复用 Node.js 代码。 | Phase 4（远期） |
| **四、保持兼容但降级方向** | Web 自部署模式与 `dist/site` 独立体验站 | `src/server/index.ts`、`src/client/standalone/**` | 保留源码兼容性供后端自动化测试、少数自部署用户及官网试用；**不再作为主要产品开发方向，且明确需要持续承担一定的兼容适配与 CI 验证成本（不承诺零维护成本）**。 | 持续兼容维护 |

---

## 四、Electron 与 Tauri 选型复核结论

经对全仓依赖与代码规模的只读审查，对比 **Electron（路线 A）**、**Tauri + Rust 重写后端（路线 B1）**、**Tauri + 独立 Node Sidecar（路线 B2）**：

| 评估维度 | 路线 A：Electron（拟定采用） | 路线 B1：Tauri + Rust 重写 | 路线 B2：Tauri + Node Sidecar |
|---|---|---|---|
| **后端 38,303 行 TS 与 P0 安全代码复用** | 估算可复用绝大部分现有 Node/TS 业务与 P0 安全逻辑（待原型实测验证） | 0% 复用，需全量重写并导致既有安全审计资产全部作废 | 估算可复用大部分业务，但须额外维护 Rust 进程代理与跨语言桥接 |
| **前端 80,895 行 React + Cytoscape 一致性** | 三端统一 Chromium 内核，CSS/字体/Canvas/流式行为一致 | 面对 Win WebView2 / macOS WKWebView / Linux WebKitGTK 三端异构差异 | 同 B1，仍承担三端异构系统 WebView 兼容矩阵成本 |
| **唯一原生模块 `better-sqlite3` 打包** | 成熟 `@electron/rebuild` + `asarUnpack` 链路 | 换用 `rusqlite` 免 Node 原生依赖，但须重写 43 表访问层 | 须多平台捆绑完整独立 `node` 二进制 + `.node` + `node_modules`，macOS 公证与跨进程管理最复杂 |
| **安装包体积与常驻内存（设计目标/估算，未经实测）** | 估算安装包约 95–135 MB，设计预算目标控制常驻内存 ≤250 MB、冷启 ≤5s（待远程 Windows 打包实测） | 估算安装包约 15–30 MB，内存最低 | 内嵌完整 Node 运行时后估算安装包约 70–110 MB，基本抵消体积优势 |
| **OS 安全存储与 AI SDK 生态** | 内置 `safeStorage` + 直接使用官方 TS AI SDK | 需引入 Rust `keyring` 且缺少等价成熟多模型兼容 SDK | 跨 Rust ↔ Node 传递密钥与流式 `AbortSignal` 链路长 |

**结论**：选定 **Electron** 作为拟定实施路线，是在不重写 12 万行代码、不丢弃三轮 P0 安全审计基线、不让最终用户依赖 Docker/Node.js 的前提下，风险最低且最稳妥的工程路径。

---

## 五、关键工程边界修正与核心技术设计（落实 ARCH-010B 全部 10 项修正）

### 5.1 工程边界修正核对总表

| # | 原报告隐患 | 本修订版确立的严格工程边界 |
|---:|---|---|
| **1** | 复用率、包体积、内存、启动时间表述偏绝对 | 全文统一标注为**工程估算或设计预算目标**；真实数值须待 `DESKTOP-001` 打包并在远程 Windows 环境实测后方可写入验收报告。 |
| **2** | `safeStorage` 仅提 `isEncryptionAvailable()` | **必须根据实际锁定的 Electron 主版本选择安全存储 API**（如在支持版本上同时检查 `safeStorage.getSelectedStorageBackend()`），**显式拦截 Linux 下的 `basic_text` 明文回退后端**；检测到不安全后端或不可用时强制走口令派生 KEK（`scrypt`）降级向导，绝不静默明文落盘。 |
| **3** | 易将“应用隐私锁”误解为本地数据加密 | **显式澄清：应用隐私锁（启动口令/生物识别遮罩）≠ 数据库静态加密**。隐私锁仅防止他人在同一已解锁桌面会话中直接打开拾念界面，无法阻止本机拥有文件读权限的进程读取明文 `tenant.sqlite`。需要磁盘静态加密时应依赖 OS 级全盘加密（BitLocker / FileVault / LUKS），或未来另行立项评估 SQLCipher（并重评与 `better-sqlite3` 及 P0-02 灾备工具的兼容性）。 |
| **4** | 将本机模型直接表述为“数据绝对不出本机” | **显式修正**：不能仅因目标 URL 为 `localhost` / `127.0.0.1` / `::1` 就宣称该服务不会进一步联网（如本机运行的反向代理、LiteLLM/OneAPI 路由网关或带联网工具的推理引擎仍可能对外发包）。UI 与出站账本必须客观标注为**「发送至本机服务地址（是否进一步联网取决于该本机服务自身配置）」**；同时依然强制黑名单排除拾念自身监听端口（防自反 SSRF）与局域网私网段。 |
| **5** | Preload IPC 仅提最小白名单，缺少调用校验细节 | **所有 `ipcMain.handle` 必须执行四重纵深校验**：① 校验 `event.senderFrame` 属于受信任主窗口且 Origin 匹配允许源；② 使用 Zod 对全部入参做严格 Schema 与类型/长度校验（禁止任意路径、任意 Shell 参数或通配代理）；③ 校验操作绑定的 `vaultId` 与当前活跃 Vault 一致（防切换竞态）；④ 校验该能力在当前运行模式与用户授权范围内。 |
| **6** | 回环令牌全局按 URL 注入存在跨内容误注风险 | `webRequest.onBeforeSendHeaders` 注入 `X-Shinian-Desktop-Token` 时，**必须同时限定**：① 专属隔离 `session`；② 受信任主窗口 `details.webContentsId === mainWindow.webContents.id`；③ 精确目标前缀 `http://127.0.0.1:<ephemeralPort>/api/`；④ 主窗口严格 CSP 且禁止加载任何远程/第三方网页或不可信 iframe。令牌绝不暴露给渲染进程 JS、命令行参数或日志。 |
| **7** | 将零端口自定义协议预判为 Phase 3 直接落地 | 调整为**独立技术验证决策门（PoC Gate）**：在 Phase 2–3 搭建专项 PoC，实测验证 `protocol.handle` + `fastify.inject()`（及流式通道）对 ① `POST /api/ai/assist-capture/stream` SSE 长流、② 客户端主动取消 `AbortSignal` 传播至服务端中断模型调用、③ 完整 HTTP 错误状态与自定义头透传、④ 大体积 JSON/ZIP 二进制流导出与内存占用。全部验证通过后才决定正式切换，否则保留强化后的受保护动态回环或评估本地 UDS/Named Pipe。 |
| **8** | 仅假设停止自身 Core 即可达成停机一致 | **Vault 切换、升级迁移前快照与一键完整灾备均须执行“三层停机确认”**：① 优雅停止当前 Core（`fastify.close()` → 中止在途写入与 AI 流 → `PRAGMA wal_checkpoint(TRUNCATE)` → 关闭 `tenant` 与 `control` SQLite 连接并确认子进程退出）；② 持有并核验 `vault.lock` 排他锁；③ 调用 `backup-all.mjs --offline` 既有的 `PRAGMA data_version` + `-wal` 增长证伪探针——若探针发现存在外部未知写入者（例如外部 CLI 正在写入），立即中止并退出（退出码 2），绝不谎报停机一致。 |
| **9** | 将保留 Web 自部署描述为“零冗余维护成本” | 修正为：**保留 Web 自部署源码兼容，但不再作为主要产品开发方向，且明确不承诺零维护成本**（需投入持续成本维护启动分支、Web 冒烟测试与文档区分，并由产品负责人按阶段评估投入产出比）。 |
| **10** | 将 P0-03 描述为“默认双闸门关闭” | 严格对齐独立审计口径：**P0-03 在正式支持范围内维持第三方工具/MCP 执行关闭（而不仅是“默认关闭”）**。任何实验态开放均超出正式支持范围，且必须另行安全立项、修复 `toolExecutor.ts:709-711` 校验漏洞并通过独立复审，桌面版同样严禁未沙箱化的本地 `stdio` MCP 执行。 |

### 5.2 关键专项技术补充（SQLite、单用户、附件、升级与生命周期）

1. **SQLite 原生依赖打包**：唯一运行时原生 `.node` 模块为 `better-sqlite3`。CI 按目标平台原生执行 `@electron/rebuild`，`asarUnpack` 强制解包 `**/*.node` 与 `drizzle/**`；通过主进程基于 `process.resourcesPath` 显式注入 `migrationsDir` 与 `clientDir`，消除 `db.ts:15-16` 与 `index.ts:1406` 的相对路径硬编码；初始化显式配置 `PRAGMA busy_timeout = 5000`。
2. **单用户模式与本地隐私锁**：默认免注册自动解锁单用户（自动初始化本地默认账户记录并签发主进程托管桌面会话）；可选开启本地隐私锁（仅保护屏幕交互访问，沿用 `auth.ts` 的 `scrypt` 校验与限流，并明确告知用户不等同于数据库静态加密）。
3. **本地文件与附件管理**：使用主进程 `dialog.showOpenDialog` 或拖拽选择本地文件，流式校验 `%PDF-` 魔数与 `SHA-256` 去重后落入受管原始资料区（同时为 Web 兼容把 Fastify `bodyLimit` 调至 `16 MiB` 修复原 1 MiB 截断隐患，并补齐 `resourceService.ts:366-384` 的 `retryExtraction` 真实读盘能力）。所有附件读写/删除引入 `INFRA-001` 验证的防符号链接/Junction 逃逸校验；外链统一经主进程 `setWindowOpenHandler` 做 `https:/http:` 白名单校验后交 `shell.openExternal`。
4. **应用升级与数据库迁移**：打开 Vault 前先检查 `vault.json` 与 `__shinian_migrations`——**拒绝旧版本软件打开新版本 Vault**；检测到待执行迁移前，必须先经三层停机确认生成自动升级前停机快照（`backups/auto-pre-upgrade-*`），再在独立事务中执行迁移；迁移失败立即终止并提供一键回滚至升级前快照。
5. **桌面进程生命周期**：`app.requestSingleInstanceLock()` 单实例锁 + `<Vault>/.shinian/locks/vault.lock` 排他锁 + `UtilityProcess` 心跳与限频自愈 + `powerMonitor` 休眠/唤醒流式中断处理 + 确定性优雅停机序列（关 HTTP → 停 AI → `wal_checkpoint(TRUNCATE)` → 关双库 → 删锁退出）。
6. **四层网络授权边界**：
   - `L0 纯离线本地核心`：先彻底清除 `index.html:8-13` Google Fonts 外链，保障基础业务 0 外网请求；
   - `L1 本机模型服务地址`：允许用户配置的 loopback 模型，强制黑名单排除拾念自身端口（防自反 SSRF）与局域网私网段，客观标注“发往本机地址，不保证该服务自身不二次联网”；
   - `L2 远程 BYOK 模型`：受全局离线总闸 + HTTPS + `P0-01` 全套出站门禁保护；
   - `L3 联网研究与网页导入`：受全局「允许联网研究」总闸控制，统一收口 `searchProviders.ts` 使用 DB 加密 Token，离线时优雅降级为本地 `resourcesProvider` 检索。

---

## 六、更新后的 Vault 九层数据架构（兼顾成长系统、同步与原生 iOS）

保持现有**双数据库（`control.sqlite` + `tenant.sqlite`）及附件方案**不变，将本地数据严格划分为 **9 类逻辑与物理边界**，确保权威数据、派生索引、本机配置与安全密钥互不污染：

| 层次编号 | 数据类别 | 存放位置与物理载体 | 归属与生命周期原则 |
|---:|---|---|---|
| **1** | **权威业务数据** | `<Vault>/.shinian/control.sqlite` + `tenant.sqlite`（念头、主题、计划、实践、经验、正式长期记忆、日程、知识关联、回顾等核心表） | 唯一权威事务数据源；支持乐观锁 `revision` 与 ACID；正常停机后无 `-wal`/`-shm` 残留。 |
| **2** | **原始资料** | `<Vault>/.shinian/attachments/`（受管 PDF 及未来其他原始附件，与 `resources.content_hash` SHA-256 严格对齐） | 受管复制入 Vault，确保离线可用与停机灾备逐文件哈希闭环；严禁符号链接逃逸。 |
| **3** | **成长事件及来源关系** | 内部事件按需从第 1–2 层实时投影（零复制）；未来若引入外部 Agent 候选事件，落入独立待审候选区（详见 `SHINIAN-GROWTH-SYSTEM-DESIGN.md`） | 绝不复制已有业务正文建立第二事实孤岛；原记录删除时派生事件立即消失。 |
| **4** | **成长日记及用户确认版本** | 未来实施阶段在 `tenant.sqlite` 最小增设日记主档、来源关联清洗表与不可变修订历史（**本阶段不建表**） | 严格区分 AI 草稿与用户确认版本；原始记录删除后执行来源摘录清洗。 |
| **5** | **可重建索引** | `<Vault>/.shinian/cache/`（如未来 FTS/向量缓存、摘要投影缓存、临时解析缓存） | **纯派生、随时可清空重建**；不进灾备权威主集、不进同步协议，避免膨胀与脏状态。 |
| **6** | **用户本机配置** | OS 标准 `userData/app-config.json`（最近 Vault 列表、窗口几何、主题/时区等非敏感本机偏好）与脱敏日志 `userData/logs/` | 绑定本机桌面环境，**不随 Vault 迁移**，也不因动态端口变更而丢失。 |
| **7** | **独立安全密钥** | OS 安全存储托管的信封密文 `userData/keystore/<vaultId>.key.enc`（Linux 不安全后端降级为口令派生 KEK 文件），Vault 内仅存非敏感指纹 `mk1:...` | **永不以明文存入 Vault 目录**；提供显式「恢复密钥」导出/导入兼容跨机恢复。 |
| **8** | **开放格式导出** | `<Vault>/exports/` 或用户任选外部目录（单主题 MD ZIP、全库 Markdown Vault 文件夹+Frontmatter+原始附件副本、全量结构化 JSON） | 给人类可读与跨工具迁移（Obsidian/Logseq 等）；**默认不含加密凭据与主密钥**。 |
| **9** | **完整灾备** | `<Vault>/.shinian/backups/`（含 `auto-pre-upgrade-*` 与 `manual-*`）或用户指定的外部移动硬盘路径 | 严格遵循 `P0-02` `manifestFormat=2`，仅在三层停机确认后产出，含逐文件 SHA-256、附件对齐与密钥指纹校验。 |

### Vault 目录布局示意

```text
<OS userData>/                           # [6] 本机配置 & [7] 独立安全密钥（不随 Vault 同步）
├── app-config.json
├── keystore/<vaultId>.key.enc           # 经 OS 安全存储加密的 32B 主密钥信封（0600）
└── logs/desktop-main.log                # 脱敏日志（严禁记录正文、密钥、令牌）

<UserSelectedVault>/                     # 用户自主选择的本地工作空间
├── .shinian/
│   ├── vault.json                       # formatVersion, vaultId, schemaVersion, masterKeyFingerprint
│   ├── control.sqlite                   # [1] 控制库
│   ├── tenant.sqlite                    # [1] 权威业务库 + 未来 [3]/[4] 成长日记与候选扩展
│   ├── attachments/                     # [2] 原始资料原件（SHA-256 与库对齐）
│   ├── cache/                           # [5] 可重建索引与临时缓存（随时可安全删除重建）
│   ├── backups/                         # [9] P0-02 停机灾备包与升级前自动快照
│   └── locks/vault.lock                 # 进程排他锁（含 PID 与心跳，优雅退出自动清理）
└── exports/                             # [8] 开放格式 Markdown / JSON / 附件导出默认目录（可任选外部路径）
```

### 多设备同步与未来原生 iOS 客户端边界约束

1. **严禁将活跃 SQLite 数据库直接作为多设备同步协议**：UI 首次创建或打开 Vault 时如检测到常见文件同步盘目录（OneDrive / iCloud Drive / Dropbox / 坚果云），必须弹出明确风险警告——多端同时写活跃 `.sqlite`/`-wal` 将导致数据库损坏。
2. **原生 iOS 客户端共享契约而非复用 Node.js 代码**：iOS 客户端（如 SwiftUI + SQLite/GRDB）**不假设、也不依赖复用任何 Node.js/Electron 业务代码**。未来跨端协同建立在**共享领域数据契约（实体字段、UUID、乐观锁 `revision`、附件 `SHA-256`、四态信息属性与成长事件契约）+ 独立端到端加密（E2EE）增量同步协议**之上，而非打包 Node 运行时进 iOS。

---

## 七、既有安全门禁依赖与远程隔离测试/CI 验证方案

### 7.1 既有独立审计安全门禁（完整保留，严禁借转型绕过）

| 安全专项 | 最新独立审计状态 | 架构转型中的强制执行口径 |
|---|---|---|
| **INFRA 外部测试隔离** | **`FAIL`** | **不在开发者 Windows 电脑运行动态业务测试**；远程隔离环境未通过独立验收前，**严禁启动全量业务回归**；绝不将真实 Vault、主密钥、`.env` 或私人附件同步至任何远程测试环境。 |
| **P0-01：AI 出站授权与防泄密** | **`OPEN`** | 仍有 7 项缺口未闭环。`DESKTOP-001` 原型可在**严格离线 / 禁用远程云端模型**条件下并行开发验证；**任何启用远程 BYOK 模型的桌面 Beta 或公开发行，必须以 P0-01 全部闭合且通过独立复审 PASS 为硬前置门禁**。 |
| **P0-02：全量一致性灾备** | **`CLOSED`（仅停机灾备）** | 完整继承 `manifestFormat=2` 与 `--offline` 停机校验口径，并通过桌面主进程三层停机确认内化为应用内一键灾备与升级前自动快照。 |
| **P0-03：工具与 MCP 最小权限** | **`CLOSED`（仅第三方执行关闭的正式范围）** | **在正式支持范围内持续维持第三方工具/MCP 执行关闭**；严禁以桌面化便利为由开放未沙箱化的本地 `stdio` MCP 或放开通用工具执行。 |

### 7.2 远程 Linux 测试（含 2核 2GB / 40GB VPS 评估）与远程 Windows CI 方案

严格遵守**“未经授权，不安装服务器组件、不推送仓库、不上传私人数据”**前提，现对两类远程基础设施做出客观适用性评估与分工建议：

| 基础设施选项 | 硬件与隔离特性评估 | 推荐职责边界 | 风险与前置操作要求（需产品负责人授权） |
|---|---|---|---|
| **已有远程 Linux VPS（2核 / 2GB RAM / 40GB 磁盘）** | **优点**：独立于开发机 Windows，天然具备 Linux 低权限 UID / 容器隔离条件。<br>**关键限制**：① **2GB 内存对前端 Vite 构建 + Electron 打包极易 OOM**；② 若该 VPS 当前承载已有正式拾念服务，**绝对优先保障不影响现有正式服务**（严禁共享用户、目录、端口、环境变量或挤占其内存/磁盘）。 | **仅限作为轻量远程 Linux 后端/安全隔离验收环境（候选）**：在确认与正式服务彻底隔离且有 ≥1 GB 安全可用内存及 ≥10 GB 可用磁盘时，以独立低权限账号或无网容器跑白名单后端单测、P0-01/02/03 断言及 `INFRA-001` 外部拒绝验证（使用纯合成替身，严禁同步任何真实数据）。**不建议在此 VPS 上跑 Electron 客户端编译打包。** | 需产品负责人确认：① 该 VPS 当前是否运行正式服务及真实可用余量；② 是否授权在其上建立隔离测试账户/容器（或改为完全交由云端 CI 执行，彻底实现与正式 VPS 的物理零接触）。 |
| **云端 CI：远程 Linux Runner（如 GitHub Actions `ubuntu-latest`）** | 每次任务全新销毁的临时虚拟机（典型 4 核 / 7–16 GB RAM），**天然零接触开发者本机与正式 VPS**，支持只读源码签出与测试期断网验证。 | **首选后端全量回归、安全门禁与 `INFRA-001` 外部隔离验收环境**：在断网隔离步骤中跑 `INFRA-001` 10 项外部访问拒绝验收、P0-01/02/03 安全回归、契约测试与 Web 兼容冒烟。 | 需产品负责人授权仓库推送及 Workflow 启用；CI 中禁止存入任何真实个人数据与私人密钥（所有测试仅用合成替身与本地模拟模型桩）。 |
| **云端 CI：远程 Windows Runner（`windows-latest`，后续扩展 `macos`）** | 原生 Windows 环境（无需在 Linux 上伪交叉编译），内存与磁盘充裕，构建结束即自动销毁。 | **桌面安装包构建与端到端冒烟主战场**：执行 `npm ci` → 前端与 Core 构建 → `@electron/rebuild` 编译 `better-sqlite3` → `electron-builder --win` 生成 NSIS/Portable → 在全新隔离临时目录（含中文/空格路径）拉起 `.exe` 执行 `DESKTOP-001` 离线冒烟与停机灾备验证。 | 需产品负责人确认远程 CI 托管平台、以及公开发行阶段是否采购 Windows 代码签名证书（未采购前的 Beta 仅在 CI 产出未签名测试产物 + `SHA256SUMS`）。 |

---

## 八、更新后的分阶段桌面开发路线

```mermaid
flowchart LR
    P0["Phase 0: 远程隔离闭环 + Core 解耦 + P0-01 收口"] --> D001["Phase 1: DESKTOP-001 最小离线桌面原型 (Windows x64 首发)"]
    D001 --> GateA{"Gate A: INFRA 隔离 PASS + P0-01 独立复审 PASS"}
    GateA --> P2["Phase 2: 完整桌面 Beta (Vault 增强 / 恢复密钥 / 开放导出 / 升级快照 / 成长日记专项)"]
    P2 --> PoC{"PoC Gate: app:// 零端口 + fastify.inject 技术验证"}
    PoC --> P3["Phase 3: 正式发行版 (Windows x64 首发 -> macOS / Linux 扩展 + 签名与更新)"]
    P3 --> P4["Phase 4: 远期可选 E2EE 云同步 / 原生 iOS / 受控 Personal Agent 网关"]
```

- **Phase 0（前置安全与 Core 解耦）**：先在获批的远程 Linux CI/隔离环境闭合 `INFRA-001` 外部隔离并通过独立验收；在远程隔离环境中收口 `P0-01` 7 项缺口；同步完成 Core 启动参数解耦（`db.ts`/`index.ts`/`backup-all.mjs`）与去除 `index.html` 外链字体。
- **Phase 1（`DESKTOP-001` 最小离线桌面原型）**：在禁用远程云端模型条件下，完成 Windows x64 Electron 最小可安装离线原型并在远程 Windows CI 完成打包与启动冒烟（详细实施清单见第九章）。
- **Phase 2（完整桌面 Beta，受 Gate A 门禁保护）**：待 `P0-01` 独立复审 PASS 后，开放受完整门禁保护的远程 BYOK 模型；落地全库 Markdown Vault 开放导出、图形化灾备恢复向导、升级迁移前自动停机快照、可选本地隐私锁、恢复密钥管理、全部 Web 自部署文案替换；并按 `SHINIAN-GROWTH-SYSTEM-DESIGN.md` 启动成长日记专项。
- **Phase 3（技术验证与正式发行）**：完成 `app://` 零端口 `fastify.inject()` 专项 PoC 并做切换决策；按产品负责人确认的平台优先级（建议 Windows x64 首发，后续扩展 macOS/Linux）与签名证书配置完成正式打包、自动更新（手动确认）及桌面安全独立复审。
- **Phase 4（远期生态演进）**：独立立项可选 E2EE 云同步、原生 iOS 客户端与 Personal Agent 受控本地接入网关。

---

## 九、`DESKTOP-001` 最小桌面原型具体实施清单

> 本清单为后续获批实施后的可执行工单蓝图（**当前阶段仅规划，不修改代码、不运行动态测试**）。

### 9.1 前置门禁检查（开工前必核）
- [ ] 产品负责人已确认架构决策 D1–D12 及 `DESKTOP-001` 范围；
- [ ] 明确远程 CI / 远程隔离测试环境执行方案，确认不在开发者 Windows 本机跑动态业务测试；
- [ ] 锁定拟采用的 Electron 稳定版本（确定对应 Node ABI 与 `safeStorage.getSelectedStorageBackend()` 支持情况）。

### 9.2 Core 层最小解耦任务（`src/` 与 `scripts/`，保持 Web 模式 100% 兼容）
1. **数据层入口重构（`src/db/db.ts`、`src/db/dataPaths.ts`）**：
   - 将模块顶层立即开库改为幂等 `initDatabase({ controlDbPath, tenantDbPath, resourceDir, migrationsDir, controlMigrationsDir, keyProvider })`；保留无参 Web 默认启动路径兼容。
   - 显式设置 `PRAGMA busy_timeout = 5000`，新增并导出 `closeAllDatabases()`（依次执行 `PRAGMA wal_checkpoint(TRUNCATE)` 与关闭连接）。
2. **密钥提供者注入（`src/server/aiSettings.ts`、`githubSettings.ts`、`mcpClient.ts`、`aiProvider.ts`）**：
   - 抽取 `KeyProvider` 接口（`getMasterKey(): Buffer`、`getMasterKeyFingerprint(): string`），桌面模式消费主进程经私有通道注入的内存 `Buffer`，Web 模式沿用文件读取。
3. **服务端工厂与桌面鉴权模式（`src/server/index.ts`、`src/server/auth.ts`）**：
   - 导出 `createApp(runtimeConfig)` 支持 `runtimeMode: 'desktop' | 'web'`、`port: 0` 动态绑定、`clientDir` 外部注入及 `gracefulClose()`。
   - `desktop` 模式下：`onRequest` 强制恒定时间校验 `X-Shinian-Desktop-Token`，自动初始化并绑定本地默认单用户，无需环境变量密码。
   - 同步修复 `Fastify()` 默认 `bodyLimit`（提升至 `16 MiB` 以覆盖 10 MiB PDF Base64，同时桌面端优先走流式导入）。
   - `DESKTOP-001` 原型期硬性增加开关：若 `P0-01` 门禁未放行，构建配置默认锁定为**离线/本机合成桩验证模式**，禁止未通过复审前向公网发送真实个人数据。
4. **灾备核心模块化（`scripts/backup-all.mjs`、`scripts/restore-backup.mjs`）**：
   - 拆分导出 `runOfflineBackup(options)` 与 `verifyAndRestoreBackup(options)` 纯函数接口，保留原有 CLI 启动分支与测试隔离断言不变。
5. **前端最小离线与桌面适配（`index.html`、`src/client/api.ts`、`src/client/App.tsx`、`Rail.tsx`、`ResourceQuickImportPanel.tsx`）**：
   - 移除 `index.html:8-13` 的 Google Fonts 外部链接，配置本地字体回退栈；
   - 抽离桌面能力检测 `window.shinianDesktop`（不存在时平滑回落 Web 行为）；
   - 桌面模式下默认跳过 `/login` 强制登录，在 `Rail` 提供「切换工作空间」与「停机备份」入口，并在 PDF 导入与外链点击时走 Preload 安全通道；
   - 修复 `resourceService.ts:366-384` `retryExtraction` 占位问题并补充 `file_ref` 路径防链接逃逸校验。

### 9.3 Electron 桌面壳层新建清单（新增 `desktop/` 目录）
1. **`desktop/main.ts`**：应用入口、`app.requestSingleInstanceLock()` 单实例锁、创建主窗口（`contextIsolation: true`、`sandbox: true`、`nodeIntegration: false`）、严格 CSP 响应头、屏蔽 `window.open` / 外部导航并白名单放行 `https:/http:` 至 `shell.openExternal`、配置专属 `session` + `webContentsId` 限定的 `X-Shinian-Desktop-Token` 注入、托管优雅停机序列。
2. **`desktop/preload.ts`**：仅通过 `contextBridge.exposeInMainWorld('shinianDesktop', ...)` 暴露极简具名方法（`selectVaultDir`、`switchVault`、`getVaultInfo`、`pickPdfFile`、`runOfflineBackup`、`openExternalUrl`、`getAppMeta`），严禁暴露通用 `ipcRenderer` 或 Node API。
3. **`desktop/ipcValidators.ts`**：统一的 `ipcMain.handle` 包装器——强制校验 `event.senderFrame` 窗口/Origin、Zod 入参校验、当前活跃 `vaultId` 绑定与授权范围检查。
4. **`desktop/vaultManager.ts`**：管理 `userData/app-config.json`、`vault.json` 读写与版本向前兼容校验、`vault.lock` 排他锁创建/心跳/清理、防符号链接与同步盘目录路径提示。
5. **`desktop/keyStore.ts`**：按锁定 Electron 版本调用 `safeStorage` 封装/解封 `<vaultId>.key.enc`；显式检测 Linux 不安全存储后端（`basic_text` 或不可用）并强制切入 `scrypt` 口令派生 KEK 降级路径；计算与校验 `mk1:` 指纹。
6. **`desktop/coreRunner.ts`**：基于 `utilityProcess.fork()` 启动/监控/优雅停止拾念 Core；通过私有 IPC 通道传递 Vault 路径、内存主密钥与随机桌面令牌（严禁通过 `argv` 传递敏感值）；接收 `ready`（含实际端口与 `instanceId`）；实现三层停机确认与 5 秒兜底回收。
7. **构建与打包配置（`electron-builder.yml`、`desktop/tsconfig.json`、`package.json` 桌面脚本）**：配置 `asarUnpack` 解包 `better_sqlite3.node` 与 `drizzle/**`、排除 `dist/site` 与测试目录、配置 Windows x64 NSIS（每用户安装免管理员）与 Portable 产物。

### 9.4 `DESKTOP-001` 远程 CI 验收清单（全部 PASS 方可结项）
- [ ] **远程 Windows CI 构建与 ABI 验收**：干净 Runner 上 `npm ci` → 构建 → `@electron/rebuild` → 产出 Windows x64 安装包与 Portable 包，0 错误。
- [ ] **离线纯净与基础业务冒烟**：在断网环境 + 含中文/空格的全新临时 Vault 路径下启动 `.exe`，验证念头、主题、计划、实践、经验、记忆、图谱、搜索、导入 5 MB 合成 PDF 全部正常，Network 面板 **0 外网请求**。
- [ ] **安全边界实测**：
  1. 未带令牌或从非主窗口访问 `127.0.0.1:<port>/api/captures` → 必返 `401`；伪造 `Host`/`Origin` → 必返 `403`；
  2. IPC 传入非法路径、符号链接逃逸路径或错配 `vaultId` → 必被 `ipcValidators` 拒绝；
  3. 尝试导航 `file://` 或点击非 `http/https` 协议外链 → 必被主进程拦截。
- [ ] **三层停机确认与一键灾备实测**：应用内触发「停机完整备份」，产出的备份包通过 `scripts/restore-backup.mjs --verify-only` 验证且 `consistency.status === 'stop-the-world-verified'`；模拟外部未知连接并发写入时，探针正确识别并拒绝给出停机承诺（退出码 2）。
- [ ] **生命周期与干净退出实测**：关闭应用后，Windows 进程表 **0 残留 Core 子进程**，Vault 内 **0 残留 `.sqlite-wal`/`.sqlite-shm`/`vault.lock`**，记录实测安装包体积、冷启耗时与空载内存写入验收报告（替代估算值）。
- [ ] **Web 兼容无回归**：远程 Linux CI 运行既有白名单契约与安全测试，确认零破坏。

---

## 十、主要技术风险与缓解策略矩阵

| 风险编号 | 风险描述 | 严重度 | 缓解与控制机制 |
|---|---|---|---|
| **R1** | `P0-01` 未闭合或 `INFRA` 隔离未验收前急于开放云端模型或全量回归 | **极高** | 严格执行 Gate A：`DESKTOP-001` 仅限离线/本地桩验证；远程隔离与 `P0-01` 独立复审双 PASS 后方允许进入 Phase 2 远程 BYOK 模型。 |
| **R2** | `better-sqlite3` 在 Windows 中文/空格路径或 Electron ABI 下加载失败 | **高** | 远程 Windows 原生 Runner 执行 `@electron/rebuild` + `asarUnpack` + 每次构建在含中文/空格路径真实拉起 `.exe` 冒烟。 |
| **R3** | 用户误将活跃 Vault 放入网盘同步盘或误认为应用隐私锁等于静态加密 | **高** | 建库/打开时自动检测同步盘路径弹窗警示；设置页明示隐私锁非磁盘静态加密；提供三层停机确认一键灾备与升级前自动快照。 |
| **R4** | 动态回环令牌泄露给不可信内容或 IPC 被绕过 | **高** | 令牌绑定专属 `session` + 主窗口 `webContentsId` + 精确 `/api/` 目标；主窗禁载外域内容；所有 IPC 执行四重纵深校验；后续经 PoC 评估切换零端口协议。 |
| **R5** | 本机代理模型静默二次外发数据被用户误以为绝对离线 | **中** | 文案与账本严格客观标注“发往本机地址，不保证该服务自身不进一步联网”；强制封禁拾念自身监听端口防自反 SSRF。 |
| **R6** | 已有 2核 2GB VPS 跑构建或测试干扰现有正式服务 | **高** | 不在承载正式服务的 2GB VPS 上做 Electron 构建；优先使用云端临时 CI Runner 做全量隔离回归与 Windows 打包，确保正式服务零干扰、真实私人数据零上传。 |
| **R7** | Web 兼容维护成本逐步膨胀或 `src/` 混入 Electron 强耦合 | **中** | CI 静态规则严禁 `src/db/**` 与 `src/server/**` 导入 `electron`；明确 Web 仅保兼容不做主线开发，按阶段复盘投入产出比。 |

---

## 十一、待产品负责人最终确认事项

当前文档设计已完成，尚未修改任何源码、未启动动态测试。恳请产品负责人确认以下 4 项后，即可按 Phase 0 / `DESKTOP-001` 清单有序推进：

1. **三份设计文档签收**：确认 [SHINIAN-PRODUCT-VISION.md](file:///d:/联动日程表/docs/SHINIAN-PRODUCT-VISION.md)、[SHINIAN-GROWTH-SYSTEM-DESIGN.md](file:///d:/联动日程表/docs/SHINIAN-GROWTH-SYSTEM-DESIGN.md) 与本文档的架构边界、工程修正与 `DESKTOP-001` 清单是否满足预期。
2. **远程测试环境选型拍板**：优先采用 **云端 CI（GitHub Actions Linux + Windows Runner）** 承担 `INFRA-001` 外部隔离验收、后端回归与桌面构建，还是授权对现有 2核 2GB VPS 做隔离评估（如该 VPS 跑有正式服务，强烈建议采用云端 CI 实现物理隔离）。
3. **首发平台与代码签名预算**：确认是否以 **Windows x64** 为首发目标，以及公开发行阶段 Windows 代码签名（如 Azure Trusted Signing）与后续 macOS Apple Developer ID 的采购节奏。
4. **开工次序确认**：是否按 **“Phase 0（远程隔离环境建置 + P0-01 7 项缺口收口 + Core 解耦）→ Phase 1（`DESKTOP-001` 离线原型）”** 的顺序推进，还是授权在远程隔离搭建期间同步启动纯代码层的 Core 启动解耦与 `DESKTOP-001` 离线壳层开发。
