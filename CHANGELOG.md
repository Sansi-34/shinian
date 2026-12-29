# 更新日志（CHANGELOG）

本文件记录「拾念 SHINIAN」从早期 Web 原型演进至本地优先桌面版的关键工程里程碑。

---

## [Unreleased]（v0.2.0 体验与检索重塑）

### 新增功能

- **AI 伙伴大脑升级与今日实况视野（`COMPANION-V2`）**
  - 解除强制严格 JSON 对话协议枷锁，改为自然流式 Markdown 正文 + 末尾可选 `<shinian_refs>` 来源提取，并原生剥离 DeepSeek / 推理模型的 `<think>...</think>` 思考过程标签，彻底消除“模型未按约定返回结果”丢回答问题。
  - 新增 `src/server/todaySnapshotService.ts` 与 `GET /api/today/overview`，为 AI 伙伴注入准确的当前日期/星期/时段与今日日程/待办实况（严守 `P0-01` 出站门禁与非记忆隔离），并将 `contextEngine` 检索接入本地 SQLite FTS5 全文索引。
  - 修复 `partnerMode` 暗中压缩规划场景主动性上限及长句「继续…」误截胡问题，增强日常需求拆解与时段规划参谋能力。
- **每日黄金闭环：需求拆解与按时段/优先级排清单（`DAILY-PLANNER-001`）**
  - 新增 `src/server/dailyPlannerService.ts`（显式 P0-01 授权 `dailyPlanner.propose`）、`POST /api/ai/daily-plan/propose`、`POST /api/daily-plan/commit` 与交互式规划卡 `DailyPlanCard.tsx`。
  - 聊完点击「提炼今日时段规划」即可产出可编辑的需求拆解与「上午必做 / 下午推进 / 晚上收尾 / 暂缓备选 + P0/P1/P2」行动清单；由用户勾选微调后一键事务幂等落盘为结构化规划念头、时段待办与可选避冲突日程（绝不覆盖已有日程）。
- **Notion 式超宽干净两栏沉浸画布 + `@` 实时引用笔记**
  - 首页默认收起右侧抽屉、拓宽居中阅读与对话画布至 `880px`（折叠导航 `980px`），新增极简画布顶栏与右上角「今日清单」一键抽屉（支持直接勾选完成今日待办）。
  - 主输入框支持输入 `@` 唤出 FTS5 实时检索浮层，选中念头/主题/经验/资料即以芯片形式精准带入本轮上下文；新增专项测试 `tests/companion002/companionAndDailyPlanner.test.ts`（9/9 通过）。
- **本地 SQLite FTS5 全文检索引擎（`SEARCH-FTS5-001`）**
  - 新增迁移 `drizzle/migrations/0029_fts5_search.sql`（FTS5 虚拟表 + 10 个 `AFTER DELETE` 防删残留触发器）与 `src/server/ftsSearchService.ts`，支持全 8 类资产中英文混合分词、BM25 标题加权与命令面板直达检索。

---

## [0.1.6] 开发中（多端同步保护与设备配对）

- 登录云端后，可在「设置 → 多端同步」生成 5 分钟有效的手机配对码、添加电脑、查看设备访问时间并撤销授权。手机端需要支持配对码的版本。
- 测试连接只核验候选地址和设备权限。更换地址不沿用旧凭据，已绑定的工作空间发生变化会阻止同步。旧版用户请先升级云端，再测试并保存连接，确认后重新开启自动同步。
- 桌面端逐项核对已绑定服务的推送结果，遇到不完整回执和异常分页会保留待处理记录。切换服务器或重置进度保留隔离原文，清除令牌后也可在原目标下另存本地副本。
- [连接与升级步骤](docs/deploy-docker-mcp.md#独立桌面工作空间与云端交换记录) · [0.1.6 协议与验收](docs/sync-0.1.6.md)

---

## [0.1.5] - 2026-12-28（Windows 桌面数据保护修订版）

- 旧版在磁盘只写入一部分内容时，可能把不完整的副本报告为成功。请保留旧备份，并在完全退出后把整个原安装目录和外部工作空间另存到独立位置。升级核对资料后，重新创建完整备份。
- 停机备份、升级前快照、恢复暂存与回滚文件都会回读比对大小和 SHA-256。磁盘停止写入、快照清单写入失败或复制期间检测到文件变动时停止操作。
- 备份列表会标出缺文件、大小异常或工作空间身份不匹配的备份。确认恢复时会复核所选清单和全部文件，防止同名备份调换。
- 数据库被占用时保留原件。中途出错时只回滚已替换的文件。若附件位置已被其他文件占用，保留两边的文件和安全副本，暂停写入并提示核对。
- 修复恢复中途异常退出后仍可能打开两份不同时间点数据库的问题。替换和回滚都要核对最终文件。发现未完成的恢复时，启动、备份和迁移会停止，用户可选择「另存安全副本」，在独立目录核对恢复前的记录和附件。
- 修复停机操作结束后重复刷新、回到首页或打开已停止端口的问题。备份与恢复页保留当前工作空间最近一次操作的结果，切换工作空间后清空。

## [0.1.4] - 2026-12-27（Windows 桌面联合候选版，已撤回，请使用 0.1.5）

- 在成长日记里可以先核对反思、主题和来源，再手动存为个人记忆。取消不会写入，提交失败会保留编辑内容。来源更新或删除后会重新核对。
- 速记保存期间继续输入，新草稿会留在浮窗里。资料重复或备注过长时保留原文。只保存链接、主题关联未确认等情况会明确提示。
- 用快捷键打开的浮窗按 Esc 只会收起，同一工作空间再次呼出时保留未保存的文字。从今日清单进入速记，保存后返回首页。
- 停机备份、恢复和切换工作空间前会检查速记。遇到未保存的草稿会暂停操作并返回速记。通过应用菜单或托盘退出前可以选择保留编辑或直接退出。
- 首页切换对话时隔离迟到的消息、分页和错误。停止只作用于当次回复。删除对话前展示影响范围，版本冲突时保留仍在生成的回答。
- 修正了多行流式回复、模型思考片段过滤和规划优先级识别。保留 0.1.3 的原目录升级、恢复密钥导入和已修改文件保护机制。

## [0.1.3] - 2026-12-26（Windows 安装和恢复修订版）

- 安装目录可写或已指定配置目录时，即使 Windows 漫游目录不可用，也可以使用原来的工作空间。
- 导入恢复密钥时，程序在同一文件句柄上核对文件身份、大小和修改时间。文件被替换或变大时停止读取，保留原有密钥。关闭口令窗口与按 Esc 一样会取消操作。
- 回滚时遇到短暂占用会重试读取文件清单。若回滚再次中断，下次运行会先还原已移走的程序，保留用户编辑并提示核对。

## [0.1.2] - 2026-12-25（Windows 启动恢复与原位修复候选版）

- 上次选中的外部工作空间与默认目录中的旧副本使用同一身份时，优先使用已确认的路径。发现未登记的副本或外盘离线时先请用户核对。
- 缺少本机密钥或原账户密钥无法解密时，可在启动失败窗口直接导入恢复密钥。验证工作空间和密钥指纹，确认能读回新密钥后再替换，保留旧密文。
- 安装和卸载中断后，未移动文件被占用或修改不会阻止还原已移走的程序。索引改用临时文件写入。同版本修复会再次检查运行中的主程序。
- 原位补装丢失的卸载程序时，额外核对旧版登记的主程序和资源包摘要。保留用户自定义、已删除及指向离线盘的快捷方式设置。
- 在初始化配置或密钥前拒绝继承的数据库配置。正常退出、失锁和停机维护时清理本进程写入的本机服务地址，保留其他实例和用户的文件。

## [0.1.1] - 2026-12-24（Windows 安装与数据保护候选版）

- 运行新版安装包可在原位置升级 0.1.0，升级过程跳过旧版卸载器。安装前请完成停机备份并导出恢复密钥。
- 安装前检查磁盘空间，替换前后校验文件。旧版程序文件和对应表会留在原安装目录。后续升级仅自动清理能确认归属、且已另有更新备份的原版文件。
- 检测到文件占用、目录联接、同名冲突、全用户安装、降级或安装记录不一致时停止操作。中断后可使用原安装包在原目录重试。卸载仅移除与清单相符的程序文件，保留工作空间、密钥及个人文件。
- 工作空间缺失、身份变化或需要改用系统目录时先提示。打开失败后可重新选择已有工作空间。
- 桌面服务自动选择浏览器可用的回环端口，遇到占用会重试。用户指定的端口保持原样。
- 详细步骤和限制见[安装、升级与数据恢复](docs/WINDOWS-UPGRADE.md)。

## [0.1.0] - 2026-12-08（桌面端 Local-first 发行候选）

### 新增功能

- **成长日记完整数据库闭环（`GROWTH-DIARY-001`）**
  - 新增租户库迁移 `drizzle/migrations/0028_growth_diaries.sql`，落地日记主表、不可变修订快照表、来源关联表及 8 个 `AFTER DELETE` 删除清洗触发器（原记录硬删除后即时置空所有历史与草稿摘录，防止隐私复活）。
  - 新增 `src/server/diaryService.ts` 与 10 条 `/api/diaries/*` 接口，支持行乐观锁、幂等重放、老 `localStorage` 日记无感幂等迁入、全量导出对接，以及带显式 P0-01 授权的每日 AI 草稿通道（绝不覆写正式正文）。
  - 新增专项测试 `tests/diary001/diaryService.test.ts`（10/10 通过，覆盖全部 9 类业务来源实时核验）。
- **打包态内置停机灾备与一键恢复引擎（`desktop/offlineBackup.ts`）**
  - 开发态与打包版共用内置纯 Node 停机灾备引擎，彻底移除打包态 `packaged-unavailable` 能力缺口。
  - 主进程新增 `withStoppedCoreForMaintenance()` 编排：串行互斥 → 保持 Vault 排他锁不释放 → 停止 Core 并核验可信退出回执 → 检查无非空 WAL → 流式备份 `vault.json`、`control.sqlite`、`tenant.sqlite` 与全量 `.shinian/attachments/**` 并生成逐文件 SHA-256 与聚合摘要清单 → 重启 Core 并自动重连窗口。
  - 停机恢复前强制全量逐文件 SHA-256 验包、强制生成 `pre-restore-*` 安全回滚点、失败自动回滚。
- **恢复密钥（Recovery Key）加密导出与换机导入向导（`desktop/recoveryKey.ts`）**
  - 以真实 `scrypt`（`N=32768, r=8, p=1`）+ `AES-256-GCM`（`vaultId` AAD 绑定）+ `mk1:` 指纹常量时间二次比对替换原显式桩，补齐 6×4 无歧义高熵口令生成器与弱口令/弱化 KDF 参数防御。
  - 打通 `shinian:backup:list`、`shinian:backup:restore`、`shinian:recovery:export`、`shinian:recovery:import` 4 条严格 Zod 校验 IPC 通道与「设置 → 备份与恢复」完整图形向导（含换机导入模式）。
  - 新增专项测试 `tests/boot003d/offlineBackupAndRecovery.test.ts`（15/15 通过）。
- **老 Vault 受控增量迁移与免向导开箱即用启动**
  - 在保持默认拒绝静默迁移（`allowPendingMigrations: false`）的前提下，桌面主进程检测到新版本前向 SQL 迁移时自动触发 `desktop/migrationGate.ts` 留存 `pre-migration-*` SHA-256 快照后再放行受控增量升级。
  - 移除首次启动强制工作空间选择向导，默认按一体式目录开箱即用；新增端到端测试 `tests/boot003d/controlledMigration.test.ts`（5/5 通过）。
- **全库 Markdown Vault 一键导出（ZIP）**
  - 新增 `src/server/markdownVaultExport.ts` 与 `GET /api/export/markdown-vault`，同步只读事务收集 9 大类用户纯文本资产（`01-念头/` 至 `09-伙伴对话/`），生成带 YAML frontmatter、相对双链、`README.md` 与逐文件 SHA-256 `manifest.json` 的标准 Markdown 目录树 ZIP（内建 5,000 文件 / 50 MiB 护栏）。
  - 严格排除主密钥、`ai_settings` 凭据密文与二进制附件，严格遵循成长日记与经验已删来源零复活原则；「设置 → 数据导入导出」同步接入一键下载。
- **新手首次进入引导 + 可一键彻底清除的体验样本闭环**
  - 新增 `src/server/sampleSeedService.ts` 与 `GET / POST / DELETE /api/workspace/sample-seed`；绝不静默向空库写入假数据，仅在用户主动触发后幂等安装隔离前缀 `sample_v1_*` 贯通全链路样本（长期记忆严格为未激活 `candidate` 态，日记自动避让已有日期）。
  - 新增首页空态引导组件 `OnboardingGuideCard.tsx` 与设置页工作空间快捷控制条，支持随时一键精确清除全部体验样本且绝不误删用户真实记录。
  - 新增阶段四专项测试 `tests/stage4/exportAndSample.test.ts`（7/7 通过）。

### 性能优化

- **前端路由级按需拆包与重依赖隔离**
  - `src/client/App.tsx` 30+ 路由页面全面切换为 `React.lazy` + `<Suspense>`；`vite.config.ts` 新增 `manualChunks` 将 `cytoscape` 知识图谱引擎拆入独立 `vendor-graph`（576.01 kB），React 核心生态拆入 `vendor-react`（470.59 kB）。
  - 主入口 `index.js` 由 `2,959.90 kB`（gzip `800.20 kB`）缩减至 `193.70 kB`（gzip `50.82 kB`，下降 **93.5%**）；首页首屏核心 JS 合计降至 `925.63 kB`（gzip `261.22 kB`，下降 **68.7%**）。

### 安全加固

- **彻底收口 `P0-01 / MEMORY-002` 统一出站安全门禁**
  - 为 `workspaceAi`（4 个非个人上下文子通道）、`askAi`、`reviewAi`、`researchService`、`researchEngine` 与 `askKeywordSuggestions` 共 9 个业务通道补齐显式 `grantForScene` + `ledgerFrom` + `declareOutbound`。
  - 清空并冻结 `GRANTLESS_DECLARATION_ALLOWLIST = Object.freeze({})`，全仓 `src/server/**` 零 `grant: null`。
  - 收紧 `outboundGuard.recheckGrantAtSend()`：未注入 `currentAuth` 或返回 `null` 时对含记忆载荷/声明或记忆授权请求执行 **fail-closed** 拒绝（`OUTBOUND_DENIED_MEMORY`）。
  - 升级 `tests/memory001/callSiteCoverage.test.ts` 与 `tests/memory001/outboundAuth.test.ts`（192/192 通过），以静态与单测双门禁防止无授权通道回流。

### 工程基线与修复

- **桌面打包与工程卫生整理**
  - 将桌面图标迁入受 Git 跟踪的 `build-resources/icon.ico` 与 `build-resources/icon.png`；打包配置剔除开发期 `tsx`/`esbuild` 依赖减小包体。
  - 在生产构建中用 `import.meta.env.DEV` 隔离内部组件预览路由 `/kit` 与 `/prototype/co-planning`。
  - 更新 `ci/source-snapshot-whitelist.json` 与 `scripts/ci/candidate_manifest.py`，纳入 `desktop/**`、`tests/**`、`build-resources/**`、`tsconfig.core.json`、`electron-builder.yml`、`CHANGELOG.md`、`LICENSE`，并严格排除 `desktop/dist/**` 与 `release/**`。
  - 补齐根目录标准 MIT `LICENSE` 与 GitHub Actions 自动质量门禁工作流 `.github/workflows/ci.yml`（Linux + Windows 双平台自动执行 `typecheck:all`、341 项 `test:unit`、`build:release-candidate` 与白名单自检），并新增 `package.json` 统一脚本 `npm run test:unit`。
  - 修复 `package.json` 历史描述乱码，并为含中文的 PowerShell 验收脚本补齐 UTF-8 BOM，全仓文本文件编码复扫 0 乱码。
  - 同步对齐 `docs/DESKTOP-003-CONTRACT.md`、`src/core/runtimeConfig.ts`、`src/core/networkPolicy.ts`、`desktop/coreRunner.ts`、`docs/RELEASE-SMOKE-CHECKLIST.md` 与 `README.md` 中的安全、导出与联网口径。
