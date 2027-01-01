# ARCH-001H.1　Git 提交可复现性与迁移归档安全修正报告

2026-12-16 · 基线 `498d53e7f2a9de0d49d9e319a932e7871ba935bb` · Windows · Node v24.14.1 · npm 11.11.0 · Git 2.53.0.windows.2 · Python 3.12.10

> **关于唯一最终树号与外部证据的约定（杜绝树号自引用循环）：**
> 上一轮 ARCH-001H 补丁树号（`03df3637515e181ada9d1191cf22e3cad560ae0b`）与矩阵树号（`7edb6d892e0624b1594431a30e3616037995b80a`）因先跑矩阵再回写报告产生了分裂。本报告定稿后不再改动纳入候选树的任何源码文件；所有补丁导出、三配置检出、真实 `git clone`、拆分提交验证及全量隔离验收均针对**同一个唯一最终树号**一次性执行，最终树号、补丁 SHA-256 及基于该最终树号的全部命令退出码统一记录在外部证据文件 `output/arch-001h1/evidence.json`（及边车 `output/arch-001h1/evidence.json.sha256`）中，本报告严禁写死自身最终树号。

---

## 0. 一句话结论、可提交状态与发布阻断声明

- **一句话结论：** ARCH-001H.1 已先红后绿修复四项核心缺陷——（1）在复制真实 `.git/index` 的隔离环境中复现并修正普通 `git add` 因 stat-cache 跳过 `0014`/`0015`/`0016`/`0018` 历史 blob 的提交陷阱，改为按冻结清单全量核验 + 定向 `git add --renormalize -- <4 paths>`；（2）将 `output/arch-001h/` 与 `output/arch-001h1/` 精确加入 `.gitignore` 并以明确审核路径清单替代泛扫；（3）仅对四份冻结 CR 历史路径精确设置 `whitespace=trailing-space,space-before-tab,cr-at-eol`，消除 `git diff --check` 误报同时严格保留普通 `trailing-space` 检查；（4）彻底禁用 `scripts/arch/migrationsBaseline.mjs` 不完整的 `--allow-append-release` 写入口并补齐两项夹具回归，同时将 `check:migrations -- --git-tree <oid>` / `--strict-git-blobs` 升级为纯只读树级严检（绝不借工作区自修报绿）。
- **本地可提交状态：** **已达到经维护者按第 5 节明确路径与顺序提交的状态**。遵循红线，本轮未修改真实 `.git/index`、未提交、未推送、未改写历史、未重置工作区，完整保留了工作区内全部未提交 ARCH-001G/H/H.1 成果及 `output/arch-001h/` 原有证据包。
- **严正发布阻断声明（禁止宣布产品可公开发布）：**
  1. 本轮明确**未修改任何同步业务逻辑**；ARCH-001H 实证的两项同步发布阻断——**① 离线多步实践状态转换（`done → todo → in_progress`）导致的推送游标卡死、无限重试与超 500 条队头阻塞（及拉取事务回滚）**、**② 首次 Push 后未追平回声游标导致的拉取静默覆盖**——**均未解决**；
  2. 真实 Linux / Windows GitHub Actions 远端 CI、真实 Electron 打包产物（`pack:desktop` / `release/win-unpacked` / NSIS / Portable）及代码签名亦未在本轮验证；
  3. 因此，**当前版本不可宣布为可对外公开发布的桌面产品**。

---

## 1. 接手时的磁盘真实状态

- **Git 基线与保护边界：** 当前仓库 `D:\联动日程表` 仍位于 `HEAD = 498d53e7f2a9de0d49d9e319a932e7871ba935bb`，真实暂存区（`git diff --cached --name-status`）为空，工作区内完整保留 ARCH-001G/H 全部未提交改动以及 `output/arch-001h/` 证据包。
- **审查包文件说明：** 全仓检索确认当前工作区磁盘中不含外部独立文件 `REVIEW.md` 或根目录 `evidence.json`，全部核查、复现与修正均严格以当前磁盘实际源码、`docs/architecture/reports/ARCH-001H.md` 及本阶段任务要求为准。
- **历史基线与冻结字节守恒：** `docs/architecture/baseline/**` 全部文件与 36 份历史 SQL + 4 份历史 `meta/*.json` 磁盘原始字节自始至终保持 **0 字节改动**。

---

## 2. 四项失败问题的隔离红灯复现证据（先红）

全部复现均在系统临时目录中借助**逐字节复制的真实 `.git/index`**、隔离 `GIT_OBJECT_DIRECTORY` 及最小克隆夹具执行，零触碰真实索引与对象库：

### 2.1 失败 #1：复制真实 `.git/index` 后，普通 `git add` 因 stat-cache 跳过 `0014`/`0015`/`0016`/`0018`
- **现象：** 在复制真实 `.git/index` 的隔离环境中：
  - `git status --short -- drizzle/migrations/0014_workspace_owner.sql 0015_planning.sql 0016_practice.sql 0018_topic_metadata.sql` 输出**为空**（不显示 `M`）；
  - 按常见直觉先执行 `git add -- .gitattributes`，再执行普通 `git add -- <4 paths>`，经 `git write-tree` 生成 `ecdd920d245a559f3c05defb347a2c4851fb1b0e`；
  - 用 `git cat-file -p <tree>:<path>` 逐一对比冻结 SHA-256 与磁盘原始字节：

| 历史迁移文件 | 磁盘字节 = 冻结字节 | 普通 `git add` 后树内 blob 字节 | 普通 `git add` 后匹配冻结 SHA-256 | 定向 `--renormalize` 后树内 blob 字节 | 定向 `--renormalize` 后匹配冻结 SHA-256 |
| --- | ---: | ---: | :---: | ---: | :---: |
| `drizzle/migrations/0014_workspace_owner.sql` | 245 B（`a605a6f7…`） | 244 B（`a5a3cb3f…`） | **false（跳过）** | 245 B（`a605a6f7…`） | **true** |
| `drizzle/migrations/0015_planning.sql` | 1633 B（`d12a1758…`） | 1632 B（`592fc419…`） | **false（跳过）** | 1633 B（`d12a1758…`） | **true** |
| `drizzle/migrations/0016_practice.sql` | 2684 B（`bb28856e…`） | 2683 B（`c02e1865…`） | **false（跳过）** | 2684 B（`bb28856e…`） | **true** |
| `drizzle/migrations/0018_topic_metadata.sql` | 899 B（`b6c313b6…`） | 898 B（`a97e0f15…`） | **false（跳过）** | 899 B（`b6c313b6…`） | **true** |

- **结论：** 不能依赖 `git status` 显示 `M`，也不能假设普通 `git add` 会重算已跟踪文件的对象库 blob。必须在先纳入 `.gitattributes` 后，按冻结清单核对全部 40 份历史文件（磁盘不符冻结值直接拒绝，禁止改写历史 SQL 补救），再仅对 blob 漂移的 4 条精确路径执行 `git add --renormalize -- <4 paths>`。

### 2.2 失败 #2：`output/arch-001h/` 未纳入 `.gitignore`，全量暂存会误带证据包
- **红灯复现：** 修改前执行 `git check-ignore -v output/arch-001h/` 返回退出码 **`1`**（输出为空），`git status --short` 将 `?? output/arch-001h/` 暴露为未忽略目录。若维护者误用 `git add -A`，证据包会直接污染源码提交。

### 2.3 失败 #3：修复四份历史 CR 后 `git diff --cached --check` 报 4 条 `trailing whitespace`
- **红灯复现：** 在失败 #1 定向 `--renormalize` 写入冻结末尾 `\r\n` 后，运行 `git diff --cached --check` 返回退出码 **`2`**，输出：
  - `drizzle/migrations/0014_workspace_owner.sql:7: trailing whitespace.`
  - `drizzle/migrations/0015_planning.sql:44: trailing whitespace.`
  - `drizzle/migrations/0016_practice.sql:54: trailing whitespace.`
  - `drizzle/migrations/0018_topic_metadata.sql:15: trailing whitespace.`
- **属性实验验证：** 对精确路径配置 `whitespace=trailing-space,space-before-tab,cr-at-eol` 后，仅含冻结行尾 CR 的变更 `git diff --check` 返回 `0`，而在同文件 LF 行或 CRLF 行末尾引入真实空格（`'   '`）时均稳定返回 `2`（精确报 `trailing whitespace`），证明普通空白检查完全保留。

### 2.4 失败 #4：`migrationsBaseline.mjs --allow-append-release` 两项安全缺陷 + 旧 `--git-tree` 门禁漏洞
1. **缺陷 4a（正常审核集合归档后自毁 SSOT）：** 在包含 36 历史 + 已审核 `0034`/`0035` 的最小夹具上运行旧版 `migrationsBaseline.mjs --root <fix4a> --allow-append-release`，命令返回退出码 **`0`** 并覆写 `docs/architecture/baseline/migrations.json`（`tenant=37`），但未同步清理 `approved-migrations.json`，导致随即运行 `verifyMigrationSources` 从 `true` 跌落为 **`false`**（报 `0034` 与 `0035` 禁止重复登记）。
2. **缺陷 4b（未审核模拟 `0036` 绕过人工审核被吞入冻结基线）：** 在放入未审核 `0036_unapproved_mock.sql` 的最小夹具上运行旧版 `--allow-append-release`，命令返回退出码 **`0`** 并直接把 `0036_unapproved_mock.sql` 写入冻结基线（`tenant=38`，`absorbed0036: true`）。
3. **缺陷 4c（旧版 `--git-tree <oid>` 偷读工作区并重哈希掩盖坏树）：** 构造故意删掉 `.gitattributes` 且 `expected-migration-resources.json` 过期的坏树 `fa06fd6144195e087b60296c6a047ebbcb5114d1`，运行旧版 `check-migration-fidelity.mjs --git-tree fa06fd61…` 竟然返回退出码 **`0`**（`ok: true`）。

---

## 3. ARCH-001H.1 逐项最小修复与修改文件清单

本轮仅修改/新增以下 11 个治理与测试文件（零改动业务/同步源码、零改动 `docs/architecture/baseline/**`、零改动历史 SQL 原始字节、零改动 `output/arch-001h/`）：

| 序号 | 文件路径 | 操作 | 最小修复说明 |
| ---: | --- | :---: | --- |
| 1 | `.gitignore` | 修改 | 末尾精确追加 `output/arch-001h/` 与 `output/arch-001h1/`，保留现有磁盘证据包，防止误入暂存区。 |
| 2 | `.gitattributes` | 修改 | 仅对 `0014_workspace_owner.sql`、`0015_planning.sql`、`0016_practice.sql`、`0018_topic_metadata.sql` 四条精确路径追加 `whitespace=trailing-space,space-before-tab,cr-at-eol`；其他路径保持默认空白检查，禁止全局放宽或自动修正。 |
| 3 | `scripts/arch/migrationsBaseline.mjs` | 修改 | 彻底禁用不完整的 `--allow-append-release`（与 `--write` 一并非零退出 1 并输出明确安全说明），完整保留默认只读基线核验。 |
| 4 | `scripts/arch/lib/migrationAuthority.mjs` | 新增 | 从原 `migrationRegistry.mjs` 拆出的底层无 Git 单职责模块（满足 `AC-05a` < 1000 行与 `AC-03` 零循环），提供纯内存 `parseAuthoritySpec` 与 `verifyDerivedManifestData` 供磁盘与树级核验共用。 |
| 5 | `scripts/arch/lib/migrationGitFidelity.mjs` | 新增 | 拆出的 Git 对象层只读核验模块：强化 `verifyGitAttributes` 校验精确 `whitespace` 规则；新增 `inspectHistoricalBlobDrift`（全量检查 40 份冻结历史文件，磁盘不符即拒绝）；新增核心纯只读树门禁 `verifyGitTreeStrict`（树内 A+B/C/42 blob/`.gitattributes` + 直接以目标树做 `false/true/input` 批量检出 + 磁盘交叉匹配，绝不自修报绿）。 |
| 6 | `scripts/arch/lib/migrationRegistry.mjs` | 修改 | 改为严格无环导出门面（`export * from './migrationAuthority.mjs'` + `'./migrationGitFidelity.mjs'`），保持全部外部调用方零破坏兼容。 |
| 7 | `scripts/ci/check-migration-fidelity.mjs` | 修改 | `--git-tree <oid>` 与 `--strict-git-blobs` 模式全面切换为调用 `verifyGitTreeStrict`（支持 `--tree-only` 供中间提交验证），彻底杜绝在目标树有问题时用工作区模拟检出蒙混报绿。 |
| 8 | `scripts/ci/arch001hCandidatePlan.mjs` | 新增 | 显式声明三笔可独立验证提交的 78 条经审核明确路径清单（`APPROVED_COMMIT_PLAN`）、禁止路径守卫与产物逐文件比对工具（保持单模块远低于 `AC-05a` 阈值）。 |
| 9 | `scripts/ci/verify-arch001h-clean-checkout.mjs` | 修改 | 改为从复制的真实 `.git/index` 起步、严格按 `APPROVED_COMMIT_PLAN` 明确路径分步暂存（先 `.gitattributes`，再仅对 4 份历史 SQL 定向 `--renormalize`，绝不 `git add -A`）、针对唯一最终树号输出 `output/arch-001h1/evidence.json`、补丁、三配置矩阵、真实 clone、补丁净套用检验、三项负向故障实验及可选拆分提交实测。 |
| 10 | `tests/arch001/migrationFidelity.test.ts` | 修改 | 保留 `MF-01`–`MF-04` 全部既有断言零弱化；强化 `MF-05` 使用 `verifyGitTreeStrict(REPO_ROOT, 'HEAD')`；新增 `MF-06`（两项 `--allow-append-release` 独立夹具回归 + 默认只读核验）、`MF-07`（精确 `cr-at-eol` 正例与 `0014`/`0034` 真实尾随空格反例）、`MF-08`（`--git-tree` 纯只读严检 5 项负向故障注入）。 |
| 11 | `docs/architecture/reports/ARCH-001H.1.md` | 新增 | 本阶段正式修正与验收报告（不写死最终树号，避免自引用循环）。 |

---

## 4. 真实候选只读门禁与反例验证设计

1. **提交前校验（实际暂存树）：**
   - 在真实或隔离索引暂存完成后运行 `git write-tree` 取得 `<treeOid>`，执行 `npm run check:migrations -- --git-tree <treeOid>`。
   - 门禁直接读取 `<treeOid>` 内部的 `docs/architecture/baseline/migrations.json`、`docs/architecture/approved-migrations.json`、`drizzle/expected-migration-resources.json`、`.gitattributes` 与全部 42 份迁移 blob，直接对该树做 `core.autocrlf=false/true/input` 检出，并交叉确认其与当前磁盘资源匹配；绝不重哈希磁盘自修。
2. **提交后与真实 CI 校验：**
   - 执行 `npm run check:migrations -- --strict-git-blobs`（默认针对 `HEAD` 树执行上述完整 6 道纯只读核验）。
3. **定向负向故障拦截（自动化测试 `MF-06`/`MF-07`/`MF-08` + 隔离验收脚本三项探针）：**
   - 故意遗漏 1 份历史 blob（`0014` 保持旧 LF blob）→ `--git-tree` 真实失败；
   - 故意添加未审核模拟 SQL（`0036_unapproved_probe.sql`）→ `--git-tree` 真实失败；
   - 故意删掉树内 `.gitattributes` 或令树内清单过期（工作区仍健康）→ `--git-tree` 真实失败；
   - 故意在 `0014` 或 `0034` 引入真实尾随空格（`'   '`）→ `git diff --check` 真实失败；
   - 故意损坏历史迁移磁盘字节 → `inspectHistoricalBlobDrift` 硬拒绝退出，绝不改写历史 SQL 补救。

---

## 5. 经审核的三笔可独立验证原子提交拆分（合计 78 条明确路径）

> **操作铁律：** 严禁 `git add -A`；严禁全仓 `git add --renormalize .`；严禁在当前脏工作区直接套用整份补丁；任何一笔中间状态均必须可独立检出并跑通其适用测试，绝不把迁移清单、审核注册表或测试留到最后一笔导致中间状态爆红。

### Commit 1（6 路径）— `fix(git,db): 修复历史迁移 Git 字节保真、精确空白规则与证据忽略`
- **明确暂存顺序：**
  1. 先验证全部 40 份冻结历史迁移磁盘原始字节 100% 匹配冻结基线（`node scripts/arch/migrationsBaseline.mjs`）；
  2. `git add -- .gitattributes .gitignore`；
  3. 仅对 4 份 blob 漂移的历史 SQL 定向重归一化：
     `git add --renormalize -- drizzle/migrations/0014_workspace_owner.sql drizzle/migrations/0015_planning.sql drizzle/migrations/0016_practice.sql drizzle/migrations/0018_topic_metadata.sql`；
  4. `git diff --cached --check`（须退出 0）后提交。
- **中间状态适用验收：** 40 份既有冻结迁移资源（36 SQL + 4 meta）在 `false`/`true`/`input` 下 40/40 匹配；`npm run typecheck:all` 与历史基线版 `tests/arch001/safetyInvariants.test.ts` 均直接通过。

### Commit 2（64 路径）— `feat(db,sync,arch,build): 落地 ARCH-001G/H 迁移与单一事实源门禁、业务治理及构建一致性`
- **同单元闭环范围（63 新增/修改 + 1 删除）：**
  - 迁移与单一事实源闭环：`0034`、`0035`、`docs/architecture/approved-migrations.json`、`drizzle/expected-migration-resources.json`、`scripts/arch/lib/migrationAuthority.mjs`、`migrationGitFidelity.mjs`、`migrationRegistry.mjs`、`scripts/arch/migrationsBaseline.mjs`、`scripts/ci/check-migration-fidelity.mjs`、`write-expected-migration-resources.mjs`；
  - 业务、状态机、FTS 与构建闭环：`package.json`、`scripts/arch/checkArchitecture.mjs`、`scripts/arch/lib/attemptWrites.mjs`、`scripts/buildClient.mjs`、`desktop/coreBuildManifest.ts`、`desktop/tools/*`、34 个 `src/**` 源码与契约文件；
  - 对应全部回归测试：`tests/arch001/safetyInvariants.test.ts`、`migrationFidelity.test.ts`、`attemptWriteGuard.test.ts`、`pending/expected-failures.json`、删除旧 `pending/scenarios/s04-sync-foreign-key-order.test.ts`、新增正式 `scenarios/{g-*,s04-*}.test.ts`、`tests/boot003d/migrationBuildPath.test.ts`、`tests/sync001/syncEngine.test.ts`、`tests/agent001/webAndMcpServer.test.ts`。
- **中间状态适用验收：** 检出 Commit 2 后，`npm run check:migrations -- --strict-git-blobs`、`typecheck:all`、`check:architecture`、`test:unit`、`test:arch001:pending`、`build:release-candidate`、`verify:core`、`build:site` **全部独立通过**。

### Commit 3（8 路径）— `chore(ci,docs): 补齐双平台 CI 门禁、快照白名单、风险复审回归与治理报告`
- **明确路径：** `.github/workflows/ci.yml`、`ci/source-snapshot-whitelist.json`、`scripts/ci/arch001hCandidatePlan.mjs`、`scripts/ci/verify-arch001h-clean-checkout.mjs`、`tests/arch001/scenarios/h-risk-review.test.ts`、`docs/architecture/reports/ARCH-001G.md`、`docs/architecture/reports/ARCH-001H.md`、`docs/architecture/reports/ARCH-001H.1.md`。
- **最终状态验收：** 全套 8+ 项发布门禁（含 596 项单元测试与 `--strict-git-blobs`）100% 通过。

---

## 6. 验收口径与外部证据索引

### 6.1 当前工作区实测结果（本报告定稿前已执行通过）
- `npm run check:migrations`（`mode=workspace-precheck`）：退出 `0`（SQL 38 + meta 4 = 42 通过；`.gitattributes` 53 路径通过；模拟 `false/true/input` 全 38/38 + 4/4）
- `npm run typecheck:all`：退出 `0`
- `npm run check:architecture`：退出 `0`（417 模块、1,509 条边、跨层违规 0、领域违规 0、运行时循环 1，`AC-01`–`AC-06` 含 `AC-05a` 全绿）
- `npm run test:arch001:pending`：退出 `0`（pending 清零）
- `npm run test:unit`：退出 `0`（9 组共 `192 + 138 + 10 + 7 + 10 + 11 + 12 + 6 + 210 = 596` 项通过，0 失败，0 跳过）
- `npm run build:release-candidate` / `npm run verify:core` / `npm run build:site`：均退出 `0`

### 6.2 唯一最终候选树号隔离验收外部证据（`output/arch-001h1/`）
本报告定稿后，以命令：
```powershell
node scripts/ci/verify-arch001h-clean-checkout.mjs --out output/arch-001h1 --offline --verify-splits
```
针对**唯一最终树号**一次性生成以下可独立复核的外部证据（不回写本报告）：
- `output/arch-001h1/evidence.json`（及 `.sha256`）：唯一最终 `candidateTreeOid`、`candidateCommitOid`、全部 78 条差异路径逐条审查结果（0 禁止路径、0 未审路径）、三笔拆分树号与 Commit 1 / Commit 2 中间状态实测结果、`false`/`true`/`input` 三配置 42 份资源矩阵、三次真实 `git clone`（含 `--strict-git-blobs`）、主隔离安装全量 8+ 项验收命令退出码与单测统计、补丁净套用验证、三项负向故障探针结果；
- `output/arch-001h1/arch-001h1-candidate.patch`（及 `.sha256`）：从 `498d53e` 至唯一最终树号的二进制安全完整补丁；
- `output/arch-001h1/artifact-diff-report.json`、`output/arch-001h1/source-manifest.json`（及 `.sha256`）、`output/arch-001h1/snapshot-verification.json`、`output/arch-001h1/verification-logs/`。

---

## 7. 未验证范围与未解决发布阻断

1. **两项同步发布阻断尚未解决（本轮明确不改同步业务逻辑）：**
   - 离线多步实践状态转换（`done → todo → in_progress`）引发的同步推送游标卡死、无限重试、超 500 条队头阻塞以及拉取整页事务回滚；
   - 首次 Push 后未追平回声游标时阶段一 Pull 静默覆盖本地较新状态。
2. **未在真实远端 CI runner 上执行：** `.github/workflows/ci.yml` 尚未在 GitHub 托管 `ubuntu-latest` / `windows-latest` 上触发实跑（因未推送）。
3. **未验证真实桌面打包产物与分发签名：** `npm run pack:desktop`、`release/win-unpacked` / NSIS / Portable 安装启动、原生 ABI 打包运行、真实老 Vault 升级闭环与 Windows 代码签名均未在本轮验证。
4. **结论重申：** 在上述 P0 阻断（尤其是两项同步阻断、远端双平台 CI 与真包冒烟）关闭之前，**严禁宣布产品达到对外公开发布标准**。
