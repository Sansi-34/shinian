# 拾念 SHINIAN

> **让想法自由生长，让行动自然发生，让成长有迹可循。**
>
> 一款 **Local-first、开源** 的 AI 个人成长桌面软件（Electron 45 + React 19 + Fastify 5 + SQLite/Drizzle），同时完整保留自部署 Web 运行形态。

- [更新日志（CHANGELOG）](CHANGELOG.md) · [开源协议（MIT）](LICENSE)
- [真机冒烟验收清单](docs/RELEASE-SMOKE-CHECKLIST.md)
- [产品愿景](docs/SHINIAN-PRODUCT-VISION.md) · [Local-first 架构](docs/SHINIAN-LOCAL-FIRST-ARCHITECTURE.md) · [工作区 API 契约](docs/workspace-api-contract.md) · [灾备正式口径](docs/backup-restore.md)

---

## 核心定位与工作流

拾念不是替你做决定的“自动化管家”，而是帮你留住真实过程、理解自己人生脉络的本地个人成长工作台：

**记下念头 → 试一步并记录真实观察 → 沉淀可复用经验 → 串联主题、日程与成长日记 → 在严格可控的隐私边界下与 AI 伙伴共同复盘。**

---

## 核心能力与边界

| 模块 | 入口 | 核心能力与硬约束 |
|---|---|---|
| **念头与实践闭环** | `/`、`/capture/:id`、`/attempt/:id` | 念头纯文本 ≤4000 字；实践状态 `todo / in_progress / done / cancelled`；结果必须手动填写，绝不因超时自动标成失败 |
| **经验笔记与知识网络** | `/experiences`、`/graph` | 经验绑定 1–8 条可追溯来源并支持修订乐观锁；知识网络仅展示真实手动关联与引用反链，不做黑盒相似度推断 |
| **主题与规划** | `/topics`、`/plans` | 主题通过稳定 ID 集合组织记录（不复制正文），支持单主题 Markdown ZIP 导出；计划支持版本历史与 AI 草案确认 |
| **日程与行动** | `/schedule` | 仅手动创建或由复盘显式转入；单次查询 ≤62 天，跨日 ≤7 天；无外部日历静默同步 |
| **个人资料库与研究** | `/resources`、`/research` | 本地文本/PDF/网页资料导入与切片；GitHub 只读调研（候选 ≤10、深入 ≤3）；L3 联网研究默认开启，可在「设置 → 联网与 Agent 接入」一键关闭，严格离线模式下强制阻断 |
| **持久化 AI 伙伴对话** | `/companion` | 租户库持久化多会话与流式输出（SSE），支持伙伴模式切换与历史指代确认；任何模式下 AI 均不可越权直接写业务数据 |
| **个人长期记忆中心** | `/memories` | 完整生命周期：`candidate → active → superseded / disabled / expired → 硬删除`；拦截敏感推断；支持全局总开关一键熔断 |
| **成长日记（SQLite 闭环）** | `/diary` | 日记主表 + 不可变版本修订 + 来源绑定（迁移 `0028`）；删除原记录由 SQLite 触发器即时彻底清洗摘录（防隐私复活）；支持显式授权的每日 AI 草稿（绝不覆写正式正文） |
| **问我的记录与阶段回顾** | `/ask`、`/review` | 只读分析用户选定记录；强制校验引用来源属于本次真实发送集合，编造引用直接拒收 |
| **停机一致灾备与一键恢复** | 设置 → 备份与恢复 | **开发态与打包版统一内置**纯 Node 停机引擎：停 Core 确认退出（保留排他锁）→ 备份库/元数据/全量附件 + 逐文件 SHA-256 → 恢复前自动留存 `pre-restore-*` 安全点 + 失败自动回滚 |
| **恢复密钥（换机/重装）** | 设置 → 备份与恢复 | 基于 `scrypt`（`N=32768, r=8, p=1`）+ `AES-256-GCM` + `vaultId` AAD 加密导出主密钥信封，支持高熵口令生成、本机重封与换机导入 |
| **老 Vault 受控增量升级** | 桌面启动自动触发 | 普通启动默认拒绝未知迁移；检测到新版本前向 SQL 迁移时自动留存 `pre-migration-*` SHA-256 快照后再受控应用增量迁移 |
| **全库 Markdown Vault 导出** | 设置 → 数据导入导出 | 一键导出全部 9 类用户纯文本资产为标准 Markdown 文件夹树 ZIP（含 YAML frontmatter、相对双链与逐文件 SHA-256 `manifest.json`），零凭据泄露、已删来源零复活 |
| **新手引导与可清除体验样本** | 首页空态 / 设置 → 工作空间 | 绝不静默污染空库；用户按需一键加载贯通全链路的 `sample_v1_*` 体验样本（记忆严格未激活、日记避让已有日期），随时一键彻底清除且绝不误删用户记录 |
| **本地全文检索（SQLite FTS5）** | `/search`、`Ctrl+K` | 迁移 `0029` 落地纯本地 SQLite FTS5 索引 + CJK 双字/单字与拉丁混合分词 + 多词空格 AND + BM25 标题加权排序，覆盖 8 类资产（含资料正文切片与伙伴对话），挂载 10 个 `AFTER DELETE` 原子清理触发器（防已删内容残留复活），零向量黑盒、零联网 |
| **首屏按需拆包加速** | 全局路由 | 30+ 页面全面 `React.lazy` 按需加载并隔离 Cytoscape 图谱引擎（`vendor-graph`），主入口包体积下降 93.5%（`2.96 MB → 193.7 kB`） |

---

## 安全与隐私三层边界（如实披露）

拾念严格区分以下三层安全边界，绝不混同或夸大承诺：

1. **本地存储（明文 SQLite）**
   - 桌面版所有数据保存在本地工作空间 `.shinian/control.sqlite`、`.shinian/tenant.sqlite` 与 `.shinian/attachments/`，支持一体式安装目录（`<安装目录>\app-data\` 与 `<安装目录>\data\` 并列、免向导开箱即用）。
   - **应用隐私锁 ≠ 数据库静态加密**：业务数据库文件本身为明文 SQLite，全盘静态加密请开启操作系统磁盘加密（Windows BitLocker / macOS FileVault / Linux LUKS）。
2. **主密钥信封与恢复密钥**
   - 主密钥仅用于加密保存本机 AI / GitHub / MCP 凭据（不加密 SQLite 业务表），永不以明文落盘、不进仓库、不进 JSON 导出、不进停机备份包（备份包仅记录 `mk1:` 单向指纹）。
   - 桌面版优先使用操作系统安全存储（Windows DPAPI / `safeStorage`）封存主密钥信封，支持通过加密「恢复密钥信封（`.json`）」实现换机与重装系统后恢复。
3. **AI 出站授权门禁（P0-01 / MEMORY-002 已全量收口）**
   - 全部业务模型调用通道统一经由服务端 `outboundGuard` 强制核对显式 `grant + ledger + seal`（无授权白名单 `GRANTLESS_DECLARATION_ALLOWLIST` 已清空并冻结，全仓 `src/server/**` 零 `grant: null`）。
   - 真正发起网络请求前执行 `recheckGrantAtSend()` 发送时复检，无法获取当前授权时对记忆相关请求按 **fail-closed** 拒绝。
   - 每次 AI 回复严格区分并披露四态：`候选（candidates）` / `实际发送（sent）` / `模型引用（cited）` / `被扣留或裁剪（withheld / dropped）`，绝不把候选伪装成已发送。
- 未配置模型时全程零外网请求；桌面端与 Web 端一致地允许用户主动配置的 L1 本机模型（Ollama / LM Studio 等）、L2 远程 BYOK 模型与 L3 联网研究（默认开启，可在设置中关闭；网页访问与外部研究共用同一开关，多端同步使用独立授权）；第三方 MCP 执行在桌面壳层默认硬关闭；可通过 `SHINIAN_OFFLINE_ONLY=1` 锁定仅本机回环（离线优先级最高）。
   - **已发送不可撤回**：关闭记忆或删除记录只影响后续请求与本地召回，不会向用户宣称已从模型服务端撤回。

---

## 快速开始

### 方式一：Windows 桌面版（推荐）

- 安装版 `release/Shinian-0.1.5-win-x64-setup.exe` 支持当前用户安装和原目录升级，无需预装 Node.js。
- 便携版 `release/Shinian-0.1.5-win-x64-portable.exe` 可在独立的可写文件夹内运行，数据写入可执行文件同级目录。

换机或更换 Windows 账户后，若启动提示密钥缺失或打不开，可直接点「导入恢复密钥」，选择此前导出的 JSON 文件并输入恢复口令。原有的加密密钥文件会另存一份。

**从 0.1.0 至 0.1.4 升级时，请先做完整备份，另行导出恢复密钥，完全退出拾念后另存整个安装目录和外部工作空间，再运行 0.1.5 安装包，保留原路径。** 旧版在磁盘写入不完整时可能误报备份成功，0.1.4 候选版已撤回。升级后请核对记录和附件，重新生成完整备份。 0.1.0 卸载器可能清除 `data` 和 `app-data` 之外的自放文件，请勿先卸载旧版。详见[安装、升级与数据恢复](docs/WINDOWS-UPGRADE.md)。

> 说明：当前发行包尚未采购商业代码签名证书，Windows SmartScreen 首次运行可能出现未知发布者提示；请按 [真机冒烟验收清单](docs/RELEASE-SMOKE-CHECKLIST.md) 核验后使用。

### 方式二：从源码运行桌面端（开发 / 打包）

开发需要 Node.js 22+（或 24）和 npm。制作 Windows 安装包还需要 Windows x64 的 .NET Framework 4.x 编译器与 electron-builder 工具链（含内置 7-Zip）。

```powershell
npm install

# 1. 三端类型检查（Web/Server + Desktop + Core）
npm run typecheck:all

# 2. 桌面开发运行（自动编译 Core + Desktop 并拉起 Electron）
npm run build
npm run dev:desktop

# 3. 候选构建与 Core 产物完整性校验（verifyCoreBuild）
npm run build:release-candidate

# 4. 打包 Windows x64 安装包与便携版（产物输出到 release/）
npm run pack:desktop
```

### 方式三：自部署 Web 模式（兼容保留）

升级前请停机备份。默认监听 `127.0.0.1`，本机直接访问可免密使用。对外监听、配置外部域名或使用安全 Cookie 时需要登录。反向代理部署请显式设置 `SHINIAN_REQUIRE_LOGIN=1`，即使代理只转发到本机也需要设置。Docker Compose 必须设置 `SHINIAN_OWNER_PASSWORD`。升级后受保护实例需重新登录。

首次部署需登录的工作区时，设置管理员账号与至少 12 位密码

```powershell
npm install
npm run build
$env:SHINIAN_REQUIRE_LOGIN = '1'
$env:SHINIAN_OWNER_USERNAME = '你的用户名'
$env:SHINIAN_OWNER_PASSWORD = Read-Host '工作区密码，至少 12 字符' -MaskInput
npm run serve
```

默认监听 `http://127.0.0.1:3000`。使用命令行启动时，初始化后可以移除用户名与密码，保留登录开关。已用免密模式新建的默认账号为 `desktop-local`，转为受保护工作区时使用此账号并设置 `SHINIAN_RESET_OWNER_PASSWORD=1` 重设密码，重设后移除该变量。开发期可分别运行 `npm run dev` 与 `npm run serve`。

---

## 目录结构

```text
desktop/          Electron 桌面主进程、沙箱预加载桥（preload.cts）、Vault 生命周期、
                  受控迁移门禁（migrationGate.ts）、内置停机灾备恢复（offlineBackup.ts）、
                  恢复密钥加解封引擎（recoveryKey.ts）与构建校验工具
src/core/         桌面/Web 统一运行时配置、联网策略与 Core 子进程入口
src/client/       React 19 前端应用（桌面双模式壳层、AI 伙伴、成长日记、记忆中心、设置页）
src/server/       Fastify 5 路由与服务（统一出站授权 outboundGuard、日记/记忆/规划/伙伴服务）
src/db/           Drizzle Schema、数据库打开前门禁（openGuard）与迁移执行器
drizzle/          SQLite 迁移 SQL（0000..0029 + control-migrations）与预期资源摘要清单
tests/            Node 自动化单测套件（memory001 / boot003d / diary001 / stage4 / search001）
scripts/          Python/Node 验收脚本、Web CLI 灾备脚本与远程 CI 源码快照工具
build-resources/  受 Git 跟踪的桌面打包图标资源（icon.ico / icon.png）
.github/workflows/ 开源自动质量门禁（ci.yml）与隔离容器候选工作流（infra-002-isolation.yml）
ci/               远程隔离 CI Dockerfile 与候选源码快照白名单
docs/             产品愿景、架构文档、API 契约与发版冒烟清单
LICENSE           MIT 开源许可证
```

---

## 自动化测试与验证

```powershell
# 三端严格类型检查
npm run typecheck:all

# 运行 CI 中的全部单元、安全与架构回归套件
npm run test:unit

# 可单独运行的部分套件
npm run test:memory001  # P0-01 出站安全、调用点零豁免覆盖与记忆生命周期（192 项）
npm run test:boot003d   # 桌面核心生命周期、锁所有权、受控迁移、停机灾备与恢复密钥
npm run test:diary      # 成长日记 0028 迁移、删除清洗触发器、来源核验、保存个人记忆与 AI 草稿门禁
npm run test:companion:v2  # 多轮对话、今日规划、并发切换和速记资料保存
npm run test:stage4     # 全库 Markdown Vault 导出、防泄露/防复活与可清除体验样本（7 项）
npm run test:search:fts # 本地 SQLite FTS5 中英分词、BM25 排序、10 触发器防删残留与性能基准（10 项）

# 候选源码全量构建与 Core ESM/指纹自检
npm run build:release-candidate
```

桌面端的交互验证步骤见[真机冒烟验收清单](docs/RELEASE-SMOKE-CHECKLIST.md)。请使用空白临时工作区，保留当前安装目录和个人数据。

旧版接口和浏览器脚本受[测试入口清单](scripts/test_whitelist.json)约束。`test:all` 仍待独立复审，`test:security`、`check:v2`、`test:e2e:v2` 和新增的 `test:e2e:schedule` 尚未获准直接运行。入口检查会在启动服务或浏览器前拒绝执行，返回码为 4。常规 CI 回归由上面的 `test:unit` 执行。

---

## 备份与恢复（正式口径）

完整规范见 [docs/backup-restore.md](docs/backup-restore.md)。核心铁律：

- **正式支持范围：必须先停止写入者（停机冻结）后，才生成「停机一致」完整备份。** 未冻结的在线快照不承诺控制库与业务库落在同一恢复点。
- **桌面端内置停机闭环**：在「设置 → 备份与恢复」点击执行停机备份或恢复时，主进程会先串行停止 Core 子进程并校验可信退出回执（期间保持 Vault 排他锁不释放），校验无非空 WAL 后流式复制并逐文件计算 SHA-256；恢复前自动创建 `pre-restore-*` 安全回滚点，异常自动回滚，完成后自动重启 Core 并重连窗口。
- **Web 自部署 CLI 口径**：停止服务后执行 `node scripts/backup-all.mjs --offline …` 生成 `manifestFormat=2` 完整包，通过 `node scripts/restore-backup.mjs`（或 `npm run restore`）验签恢复；主密钥独立保管，不随备份包打包。

---

## 已知边界与不做的事

- **不做云同步与后台监控**：无云端账号、无静默同步、无屏幕/键盘监控型 Personal Agent。
- **单人单机模型**：桌面版通过单实例锁 + Vault 排他锁防双写；请勿把活跃 Vault 直接放入云盘自动双向同步目录。
- **检索机制**：已升级为本地 SQLite FTS5 全文检索（CJK 混合分词 + 多词 AND + BM25 标题加权排序 + 一跳真实关系扩展），纯确定性算法、零向量库/embedding 黑盒；千条规模稳态查询毫秒级响应。
- **开放导出边界**：支持全库 Markdown Vault（ZIP，9 大类目录树 + 相对双链 + 逐文件 SHA-256）与全量 JSON 两种纯文本导出（均清洗已删来源摘录、不含二进制原件与主密钥），满足随时“带着纯文本离开”；完整二进制附件与环境状态恢复请使用「停机一致灾备」。
- **代码签名**：当前安装包为未签名社区预览构建，首次在 Windows 运行可能需要手动确认 SmartScreen 提示。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源；引用的第三方微交互组件与素材归属见 [docs/ui-moments-credits.md](docs/ui-moments-credits.md)。
