# ARCH-001H　Git 迁移字节保真治理、单一事实源与发布一致性验收报告

2026-12-16 · Windows · Node v24.14.1 · npm 11.11.0 · Git 2.53.0.windows.2 · Python 3.12.10 · SQLite 3.54.1

---

## 0. 一句话结论及是否达到可提交状态

**一句话结论：** 本阶段已根治 Git 对象库与 `core.autocrlf` 导致的迁移资源字节漂移（38 份 SQL + 4 份历史 `meta/*.json` 在 `false`/`true`/`input` 三种配置及真实 `git clone` 下全部 0 失配），建成四层迁移单一事实源与自动化 CI 门禁，补齐 `verifyCoreBuild` 全量逐文件校验、独立站点脱离 `.env.standalone` 的一致性构建与白名单漂移，并完成 ARCH-001G 三项剩余风险的实证复审与静态守卫边界修复。

**是否达到可提交状态：** **已达到可提交状态（READY TO COMMIT）**——但需严格按第 12 节提交说明执行：用户未授权前，本轮未对真实 `.git/index` 或 `HEAD` 执行任何提交、推送或历史改写，所有 ARCH-001G 与 ARCH-001H 成果完整保留于当前工作区，并通过隔离 Git 对象层（`GIT_INDEX_FILE` + `GIT_OBJECT_DIRECTORY`）产出可审查补丁与三配置干净检出全量复验通过。

---

## 1. 接手时的真实 Git 与仓库状态

接手仓库 `D:\联动日程表` 时，通过只读命令独立核验得到以下真实状态（未直接复述 ARCH-001G 文档数字）：

- **Git 基准：** `HEAD` 为 `498d53e7f2a9de0d49d9e319a932e7871ba935bb`（`main...origin/main [ahead 19]`）；真实暂存区（`git diff --cached --name-status`）为空，全部 ARCH-001G 改动均处于未提交工作区状态（40 处修改/删除 + 18 处未跟踪文件/目录）。
- **宿主 Git 换行配置：** `C:/Program Files/Git/etc/gitconfig` 配置 `core.autocrlf=true`（Windows Git 安装默认值）。本阶段全程未修改任何全局或系统 Git 配置。
- **接手基线独立复跑实测：**
  - `npm run typecheck:all`：退出 0。
  - `npm run test:unit`：9 组共 `192 + 136 + 10 + 7 + 10 + 11 + 12 + 6 + 196 = 580` 项通过，0 失败，0 跳过。
  - `npm run check:architecture`：退出 0，6 条规则全绿（409 模块、1,494 条依赖边、跨层违规 0、领域违规 0、运行时循环 1）。
  - `npm run test:arch001:pending`：退出 0，pending 目录与红名单为空。
- **接手时的隐藏发布风险（本阶段实测检出）：**
  1. **Git 历史迁移 blob 漂移 + `meta/*.json` 污染：** `HEAD` 对象库中 4 份历史迁移（`0014`、`0015`、`0016`、`0018`）比冻结基线各少 1 个末尾 CR；在 `core.autocrlf=true` 下不仅 36/38 份 SQL 哈希失配，连带 `drizzle/migrations/meta/` 下 4 份被 `openGuard.ts` 逐字节校验的 JSON 也全部失配（总计 40/42 失配）。
  2. **迁移事实源分散且存在误覆写风险：** 哈希分别散落于 `docs/architecture/baseline/migrations.json`、`tests/arch001/safetyInvariants.test.ts` 硬编码对象与 `drizzle/expected-migration-resources.json`；`scripts/arch/migrationsBaseline.mjs` 与 `scripts/ci/write-expected-migration-resources.mjs` 直接运行可静默覆盖可信基线或自动接受未审核/被篡改 SQL。
  3. **CI 与构建工具一致性缺口：** `desktop/tools/verifyCoreBuild.mjs` CLI 只校验入口文件哈希而未校验其余 110 个非入口产物与多余文件；`ci/source-snapshot-whitelist.json` 遗漏 `.gitattributes` 与 `integrations/**`；无 `.env.standalone` 时 `npm run build:site` 未注入 `VITE_SHINIAN_STANDALONE=1`；`.github/workflows/ci.yml` 缺少 Git blob 字节门禁与 `build:site`，Windows job 漏跑 `test:arch001` 与 `check:architecture`。

---

## 2. Git 字节漂移的根因分析

### 2.1 精确字节级还原

全仓扫描 `HEAD`（`498d53e`）全部 697 个受跟踪对象（7 个二进制图片/图标 + 690 个文本文件）与磁盘字节，确认 `HEAD` 对象库中 **0 个文本文件包含 CRLF**，而磁盘存在 54 个仅因换行符与 `HEAD` 不同的文件。聚焦 42 份迁移资源（37 份租户 SQL + 1 份控制库 SQL + 4 份 `meta/*.json`）：

| 文件路径 | 磁盘字节 / 冻结字节 | HEAD blob 字节 | 磁盘 CRLF 位置 | 磁盘去除该 CRLF 后与 HEAD 比较 | 冻结 SHA-256（磁盘） | HEAD blob SHA-256 |
| --- | ---: | ---: | --- | :---: | --- | --- |
| `drizzle/migrations/0014_workspace_owner.sql` | 245 B | 244 B | offset 243（第 7 行末尾） | 逐字节相等 | `a605a6f747870b32…` | `a5a3cb3ffeb8d705…` |
| `drizzle/migrations/0015_planning.sql` | 1633 B | 1632 B | offset 1631（第 44 行末尾） | 逐字节相等 | `d12a17581da3f90d…` | `592fc4196043717f…` |
| `drizzle/migrations/0016_practice.sql` | 2684 B | 2683 B | offset 2682（第 54 行末尾） | 逐字节相等 | `bb28856e73ce9da9…` | `c02e18652d39cd07…` |
| `drizzle/migrations/0018_topic_metadata.sql` | 899 B | 898 B | offset 897（第 15 行末尾） | 逐字节相等 | `b6c313b62f1e512e…` | `a97e0f1569cc9897…` |

### 2.2 故障链路（双重叠加）

1. **历史入库清洗（`5294f1c`，2026-11-25）：** 提交 `0014–0018` 时，仓库无 `.gitattributes`，宿主 Windows 系统 `core.autocrlf=true`。这 4 份文件在工作区末尾各有 1 个 `\r\n`（其余行均为 `\n`），`git add` 将其归一化为纯 LF 写入 Git 对象库，但磁盘保留原始字节未被重新检出。
2. **基线锚定工作区磁盘字节（`abaf416`/`1667c62`）：** 随后建立 `docs/architecture/baseline/migrations.json`（SI-01）与 `drizzle/expected-migration-resources.json`（`openGuard.ts`）时，直接对开发者磁盘原始字节计算 SHA-256，从而冻结了包含那 1 个末尾 CRLF 的哈希。
3. **跨平台检出双重失效（本阶段隔离 Git 索引实测复现）：**
   - **现状（`.gitattributes` 仅含 `0034`/`0035`，不重写 4 个历史 blob）：**
     - `core.autocrlf=false` → **4/38 SQL 失配**，0/4 meta 失配（0014/0015/0016/0018 缺末尾 CR）；
     - `core.autocrlf=true` → **36/38 SQL 失配 + 4/4 meta 失配**（除 0034/0035 外全部被转为 CRLF）；
     - `core.autocrlf=input` → **4/38 SQL 失配**，0/4 meta 失配。
   - **仅增加 `-text` 但不重写 4 个历史 blob：** `false`/`true`/`input` 三种配置均稳定为 **4/38 SQL 失配**，0/4 meta 失配（证明仅改 `.gitattributes` 而不修正对象库里的 4 个错误 blob 无法修复问题）。
   - **正确配置 `-text -eol` 并将符合冻结 SHA-256 的原始字节经 Git 过滤器重新写入隔离索引后：** `false`/`true`/`input` 三种配置均为 **0/38 SQL 失配、0/4 meta 失配**。

### 2.3 全仓其他字节/换行契约盘点

除 42 份迁移资源外，全仓排查出以下字节或跨平台换行敏感文件并一并纳入 `.gitattributes` 保护：

- `ci/container/entrypoint.sh`（Linux 容器入口脚本，Windows `autocrlf=true` 检出 CRLF 会导致 `/bin/sh` 执行失败）→ `*.sh text eol=lf`；
- `src/contracts/*.json`（参与 Core 源码指纹与编译期内联）→ `text eol=lf`；
- `docs/architecture/baseline/*.json`、`docs/architecture/approved-migrations.json`、`drizzle/expected-migration-resources.json`、`ci/source-snapshot-whitelist.json`、`.gitattributes` → `text eol=lf`；
- 7 个二进制图标/图片资源（`*.png`/`*.ico`/`*.jpg`/`*.jpeg`/`*.webp`/`*.gif`）→ `binary`。
- **刻意克制边界：** 仓库有 50 份非迁移历史文件（如 `src/server/workspaceApi.ts`、旧 `docs/*.md`、`scripts/*.ps1` 等）在当前工作区带 CRLF 而 `HEAD` 为 LF；本阶段不强加全局 `* text=auto eol=lf`，避免污染用户现有未提交工作区，且在第 8 节精确量化了该差异对构建产物的影响。

### 2.4 `.gitattributes` 关键细节：为什么必须写 `-text -eol`

Git 按“后匹配覆盖先匹配”生效。先声明通用规则 `drizzle/migrations/*.sql text eol=lf`（自动约束 0036+ 未来迁移），再在下方对 36 份冻结历史 SQL 与 4 份历史 `meta/*.json` 声明属性时，本阶段实测发现若只写 `-text`，`git check-attr text eol` 会输出 `text: unset` 但残留 `eol: lf`。改为显式 `-text -eol` 后，`git check-attr` 彻底输出 `text: unset` 与 `eol: unset`，同时保留文本 diff 可读性（区别于 `binary`），在所有 Git 版本下零歧义。

---

## 3. 修改文件清单与逐项修改理由

> 注：仓库当前工作区同时包含上一阶段 ARCH-001G 未提交改动与本阶段 ARCH-001H 新增/修改。以下明确列出 **ARCH-001H 本阶段修改与新增的全部 15 个受管文件**（历史 36 份迁移原始字节与 `docs/architecture/baseline/**` 保持 **0 修改**）：

| 序号 | 文件路径 | 操作 | 修改理由 |
| ---: | --- | :---: | --- |
| 1 | `.gitattributes` | 修改 | 确立四层换行与字节保真策略：未来迁移通配 `text eol=lf`；跨平台 `.sh`/契约/基线 JSON 与 `.gitattributes` 自身 `text eol=lf`；二进制资源 `binary`；显式保留 0034/0035 `text eol=lf`；36 份冻结历史 SQL + 4 份历史 `meta/*.json` 显式 `-text -eol`。 |
| 2 | `docs/architecture/approved-migrations.json` | 新增 | 建立 B 层人工审核增量迁移登记表（登记 0034、0035 及其 LF 约束、阶段与审阅摘要，以及 4 份冻结历史 `meta/*.json` 锚点），不修改 `docs/architecture/baseline/**`。 |
| 3 | `scripts/arch/lib/migrationRegistry.mjs` | 新增 | 迁移单一事实源（A/B/C/D 四层）校验与 Git 字节保真核心库，提供 `loadAuthoritySpec`、`verifyMigrationSources`、`verifyDerivedManifest`、`verifyGitAttributes`、`verifyGitTreeBlobs`、`verifyIsolatedAutocrlfCheckouts`。 |
| 4 | `scripts/ci/check-migration-fidelity.mjs` | 新增 | 可独立运行及接入 CI 的迁移事实源与 Git 字节保真门禁 CLI（`npm run check:migrations`，支持 `--strict-git-blobs`、`--git-tree`、`--skip-git`、`--json`）。 |
| 5 | `scripts/ci/write-expected-migration-resources.mjs` | 修改 | 消除盲目扫盘覆盖清单的伪安全隐患：先经 A+B+磁盘严格验真后才确定性派生 `drizzle/expected-migration-resources.json`，新增 `--check` 只读校验模式，条目未变时保留原 `generatedAt`。 |
| 6 | `scripts/arch/migrationsBaseline.mjs` | 修改 | 加固防误覆盖安全锁：默认改为只读核验冻结历史基线，禁用无保护 `--write`；即使显式传入 `--allow-append-release`，也强制校验既有 36 份历史迁移零修改零删除后才允许前向归档。 |
| 7 | `tests/arch001/safetyInvariants.test.ts` | 修改 | 保留全部 SI-01..SI-10 断言零降级；`SI-06a` 接入权威 `approved-migrations.json` 消除分散硬编码；新增 `SI-06c` 交叉校验运行时 `expected-migration-resources.json` 与权威源一致。 |
| 8 | `tests/arch001/migrationFidelity.test.ts` | 新增 | 新增 MF-01..MF-05 自动化回归：四层事实源一致、`.gitattributes` 契约、隔离三配置过滤写入与检出、5 类负向破坏拦截（1 字节漂移/未审核 0036/缺 `-text`/坏 Git blob/篡改历史调用基线脚本）、CI 严格 HEAD blob 校验。 |
| 9 | `desktop/tools/verifyCoreBuild.mjs` | 修改 | 修复 CLI 只校验入口文件哈希的缺口，完全对齐 `desktop/coreBuildManifest.ts` FIX-C07 全量口径：规范入口检查、路径安全检查、全部 112 个产物逐文件 SHA-256 校验、禁止清单外多余文件与符号链接、ESM 自检与源码指纹新鲜度校验。 |
| 10 | `scripts/buildClient.mjs` | 修改 | 清理 `VITE_USER_NODE_ENV` 防止外部开发环境变量残留；在 `--mode standalone` 下无 `.env.standalone` 文件时自动兜底设置 `VITE_SHINIAN_STANDALONE='1'`，确保源码快照与工作区构建出逐字节一致的 `dist/site`。 |
| 11 | `tests/boot003d/migrationBuildPath.test.ts` | 修改 | 新增 `T10-12`（`verifyCoreBuild.mjs` CLI 拦截非入口篡改/多余文件/缺件/入口劫持）与 `T10-13`（无 `.env.standalone` 隔离目录下 `build:site` 仍启用 standalone 传输且免疫 `VITE_USER_NODE_ENV`）。 |
| 12 | `ci/source-snapshot-whitelist.json` | 修改 | 将 `.gitattributes` 加入 `INC-05-root-manifests`，新增 `INC-12-integrations`（`integrations/**`），消除快照白名单与 `archGraph` `SCAN_ROOTS` 及迁移契约的漂移；`denyGlobs` 零削弱。 |
| 13 | `.github/workflows/ci.yml` | 修改 | Linux 与 Windows 双平台接入 `npm run check:migrations -- --strict-git-blobs` 与 `npm run build:site`；Windows job 补齐 `test:arch001`、`test:arch001:pending`、`check:architecture`。 |
| 14 | `scripts/arch/lib/attemptWrites.mjs` 与 `tests/arch001/attemptWriteGuard.test.ts` | 修改 | 最小范围修复静态守卫边界：消除对 `new RegExp(...).exec`、`createHash(...).update`、本地自定义对象字面量 `insert`/`update` 与解构的 8 处误报；补全 `drizzle(...)` 等 DB 封装识别，堵住分离 `orm.update(dynamic)` 与 `orm.run(...)` 漏报；原有 66+6 拒绝样例零削弱。 |
| 15 | `tests/arch001/scenarios/h-risk-review.test.ts`、`scripts/ci/verify-arch001h-clean-checkout.mjs`、`package.json`、`docs/architecture/reports/ARCH-001H.md` | 新增/修改 | 新增 ARCH-001G 剩余风险实证套件（`R1-Push`/`R1-Pull`/`R2-FTS`/`R3-Guard`）、可独立运行的隔离 Git 干净检出复验脚本、`package.json` 的 `check:migrations` 脚本入口与本验收报告。 |

---

## 4. 先红后绿的验证证据

本阶段严格遵循每项修复“先红后绿”纪律，所有失败与转绿均由本阶段真实执行获得：

| 治理项 | 红灯复现命令与真实失败现象 | 修复动作 | 绿灯验证与实测结果 |
| --- | --- | --- | --- |
| **1. Git 字节保真与事实源** | 修改 `.gitattributes` 前执行 `node scripts/ci/check-migration-fidelity.mjs --strict-git-blobs` 与 `MF-01..MF-03`：**退出 1，共 109 项违规**——`MF-02` 报告 36 历史 SQL + 4 meta 缺 `-text -eol` 与未来通配缺 `eol=lf`；`MF-03` 报告 `false`/`input` 4/38 失配、`true` 36/38 SQL + 4/4 meta 失配；`HEAD` 对象库 4 份历史 blob 失配 + 2 份新增缺失。 | 完善 `.gitattributes`、新增 `approved-migrations.json` 与 `migrationRegistry.mjs`、加固派生/基线脚本、接入 `SI-06a`/`SI-06c`。 | `migrationFidelity.test.ts` 5/5 通过；`safetyInvariants.test.ts` 23/23 通过；`npm run check:migrations` 退出 0；隔离候选 Git tree 与三次真实 `git clone` 均 0/42 失配。 |
| **2. `verifyCoreBuild.mjs` CLI 漏检** | 修改前执行新增回归 `T10-12`：对被篡改的非入口文件 `core/helper.js` 与多余文件 `core/rogue.js`，旧 CLI 返回 `exit: 0, ok: true`（断言 `0 !== 1` 失败）。 | 对齐 `desktop/tools/verifyCoreBuild.mjs` 至 `coreBuildManifest.ts` 全部 6 道校验（规范入口、路径安全、112 文件逐一 SHA-256、禁止多余文件/链接、ESM、源码指纹）。 | `T10-12` 及 `tests/boot003d/migrationBuildPath.test.ts` 22/22 全通过；`npm run verify:core` 输出 `"verifiedFiles": 112`。 |
| **3. `build:site` 脱离 `.env.standalone` 漂移** | 修改前执行新增回归 `T10-13`：在无 `.env.standalone` 的临时目录执行 `scripts/buildClient.mjs --mode standalone`，产物中 `VITE_SHINIAN_STANDALONE === "1"` 为 `false`（退化为非 standalone 模式）。 | 在 `scripts/buildClient.mjs` 中清除 `VITE_USER_NODE_ENV`，并对 `--mode standalone` 兜底注入 `VITE_SHINIAN_STANDALONE='1'`。 | `T10-13` 转绿；工作区与隔离检出构建 `dist/site` 115/115 文件 100% 逐字节相等。 |
| **4. `attemptWrites.mjs` 误报与漏报** | 修改前执行新增边界回归：6 个普通非 DB 样例触发 **8 条误报**（`RegExp.exec`、`createHash.update`、本地字面量 `editor.insert`、解构 `actions`）；2 个 `drizzle(conn)` 封装绕过样例（`orm.update(t); q.set(...)` 与 `orm.run(...)`）返回 `[]`（**漏报**）。 | 新增保守 `isKnownNonDbReceiver`（仅识别 `RegExp`/Node `crypto` 工厂/本地字面量方法定义）与解构 `ownerOf`，并在 `isDbReceiver` 补齐 `drizzle`/`openTenant`/`new Database` 等封装识别。 | `tests/arch001/attemptWriteGuard.test.ts` 4/4 全通过（原 66+6 拒绝 + 11 允许 + 6 非 DB 安全 + 3 Drizzle 封装拦截 + 全量生产代码 0 报错）。 |
| **5. 破坏性门禁自证（隔离目录）** | 1) 在隔离 `checkout-true` 中将 `0014_workspace_owner.sql` 末尾 CRLF 改为 LF（245B→244B）：`check-migration-fidelity.mjs` 退出 1、`SI-01` 退出 1；2) 临时新增 `src/server/arch001hStateDirectWriteProbe.ts` 直写 `attempts.state`：`check:architecture` 退出 1 并精确报告 `[AC-05d]`。 | 恢复 0014 原始字节并删除探针文件。 | 两项门禁恢复后均重新退出 0（详见 `output/arch-001h/verification-logs/negative-probe-*.log`）。 |

---

## 5. 三种 `core.autocrlf` 配置的哈希对照矩阵

### 5.1 修复前后汇总对比

| 阶段 / 方案 | `core.autocrlf=false` | `core.autocrlf=true` | `core.autocrlf=input` |
| --- | --- | --- | --- |
| **接手现状**（旧 `.gitattributes` 仅 0034/0035，不修历史 blob） | 4/38 SQL 失配，0/4 meta 失配 | **36/38 SQL 失配，4/4 meta 失配** | 4/38 SQL 失配，0/4 meta 失配 |
| **仅加 `-text`**（不重写 4 份历史 blob） | 4/38 SQL 失配，0/4 meta 失配 | 4/38 SQL 失配，0/4 meta 失配 | 4/38 SQL 失配，0/4 meta 失配 |
| **本阶段修复后**（`.gitattributes` + 经 `autocrlf=true` 过滤写入隔离候选 tree `7edb6d89…`） | **0/38 SQL 失配，0/4 meta 失配** | **0/38 SQL 失配，0/4 meta 失配** | **0/38 SQL 失配，0/4 meta 失配** |
| **真实 `git clone`**（独立临时裸仓库克隆 commit `8ef2067f…`） | **0/42 失配，工作树干净** | **0/42 失配，工作树干净** | **0/42 失配，工作树干净** |

### 5.2 全部 42 份迁移资源（38 份 SQL + 4 份历史 meta JSON）逐文件对照矩阵

（来源：`output/arch-001h/autocrlf-matrix.json`，三列均从同一候选 tree `7edb6d892e0624b1594431a30e3616037995b80a` 独立导出实测）

| 序号 | 资源路径 | 分类 | 字节 | 权威 SHA-256（前 16 位） | false | true | input | 检出换行（CRLF / LF） |
| ---: | --- | --- | ---: | --- | :---: | :---: | :---: | --- |
| 1 | `drizzle/control-migrations/0001_control.sql` | 历史冻结 SQL | 1333 | `40b27082c048ebc1…` | ✓ | ✓ | ✓ | 0 / 30 |
| 2 | `drizzle/migrations/0000_fancy_captain_cross.sql` | 历史冻结 SQL | 1760 | `fab312766e5465cb…` | ✓ | ✓ | ✓ | 0 / 43 |
| 3 | `drizzle/migrations/0001_plain_frog_thor.sql` | 历史冻结 SQL | 286 | `3f3ef11ba9d06d9e…` | ✓ | ✓ | ✓ | 0 / 6 |
| 4 | `drizzle/migrations/0002_acoustic_mandarin.sql` | 历史冻结 SQL | 352 | `2ea9a4058108ad5b…` | ✓ | ✓ | ✓ | 0 / 9 |
| 5 | `drizzle/migrations/0003_ai.sql` | 历史冻结 SQL | 1880 | `6841a0892c9a0ad5…` | ✓ | ✓ | ✓ | 0 / 57 |
| 6 | `drizzle/migrations/0004_experience.sql` | 历史冻结 SQL | 343 | `435520331a7551fe…` | ✓ | ✓ | ✓ | 0 / 7 |
| 7 | `drizzle/migrations/0005_review.sql` | 历史冻结 SQL | 1143 | `27a4b8e4a19993be…` | ✓ | ✓ | ✓ | 0 / 37 |
| 8 | `drizzle/migrations/0006_schedules.sql` | 历史冻结 SQL | 853 | `f2027af6303bbe57…` | ✓ | ✓ | ✓ | 0 / 20 |
| 9 | `drizzle/migrations/0007_next_actions.sql` | 历史冻结 SQL | 821 | `c76b1146fb7c1070…` | ✓ | ✓ | ✓ | 0 / 17 |
| 10 | `drizzle/migrations/0008_research.sql` | 历史冻结 SQL | 2887 | `4fb1c8d46cda87ad…` | ✓ | ✓ | ✓ | 0 / 86 |
| 11 | `drizzle/migrations/0009_ask.sql` | 历史冻结 SQL | 947 | `8dae67a323905f71…` | ✓ | ✓ | ✓ | 0 / 30 |
| 12 | `drizzle/migrations/0009_sessions.sql` | 历史冻结 SQL | 383 | `e3659e9f38708103…` | ✓ | ✓ | ✓ | 0 / 10 |
| 13 | `drizzle/migrations/0010_capture_links.sql` | 历史冻结 SQL | 1087 | `f8837588f2dfce4b…` | ✓ | ✓ | ✓ | 0 / 22 |
| 14 | `drizzle/migrations/0011_experience_notes.sql` | 历史冻结 SQL | 2526 | `1a6b27db4575d807…` | ✓ | ✓ | ✓ | 0 / 63 |
| 15 | `drizzle/migrations/0012_topics.sql` | 历史冻结 SQL | 1429 | `3f2e49f6ec6505fb…` | ✓ | ✓ | ✓ | 0 / 32 |
| 16 | `drizzle/migrations/0013_ai_assist_logs.sql` | 历史冻结 SQL | 363 | `930092dedcd7d4b6…` | ✓ | ✓ | ✓ | 0 / 11 |
| 17 | `drizzle/migrations/0014_workspace_owner.sql` | 历史冻结 SQL | 245 | `a605a6f747870b32…` | ✓ | ✓ | ✓ | **1 / 6** |
| 18 | `drizzle/migrations/0015_planning.sql` | 历史冻结 SQL | 1633 | `d12a17581da3f90d…` | ✓ | ✓ | ✓ | **1 / 43** |
| 19 | `drizzle/migrations/0016_practice.sql` | 历史冻结 SQL | 2684 | `bb28856e73ce9da9…` | ✓ | ✓ | ✓ | **1 / 53** |
| 20 | `drizzle/migrations/0017_memory_relations.sql` | 历史冻结 SQL | 6054 | `7eb36b472eae6ad1…` | ✓ | ✓ | ✓ | 0 / 102 |
| 21 | `drizzle/migrations/0018_topic_metadata.sql` | 历史冻结 SQL | 899 | `b6c313b62f1e512e…` | ✓ | ✓ | ✓ | **1 / 14** |
| 22 | `drizzle/migrations/0019_plan_provenance.sql` | 历史冻结 SQL | 1408 | `48fb82a62abdbd62…` | ✓ | ✓ | ✓ | 0 / 26 |
| 23 | `drizzle/migrations/0020_schedule_general.sql` | 历史冻结 SQL | 4172 | `3ae2724268b69d54…` | ✓ | ✓ | ✓ | 0 / 82 |
| 24 | `drizzle/migrations/0021_experience_drafts.sql` | 历史冻结 SQL | 2374 | `15778965df64aabd…` | ✓ | ✓ | ✓ | 0 / 48 |
| 25 | `drizzle/migrations/0022_memory_model.sql` | 历史冻结 SQL | 6692 | `1246b63d75d04228…` | ✓ | ✓ | ✓ | 0 / 130 |
| 26 | `drizzle/migrations/0023_resources.sql` | 历史冻结 SQL | 2508 | `edc9c3f372a674dd…` | ✓ | ✓ | ✓ | 0 / 57 |
| 27 | `drizzle/migrations/0024_research_explores.sql` | 历史冻结 SQL | 2024 | `f0a289f77a980818…` | ✓ | ✓ | ✓ | 0 / 41 |
| 28 | `drizzle/migrations/0025_mcp_tools.sql` | 历史冻结 SQL | 3072 | `de95e18e3dbdc1a2…` | ✓ | ✓ | ✓ | 0 / 73 |
| 29 | `drizzle/migrations/0026_workspace_settings.sql` | 历史冻结 SQL | 797 | `5ed715237bf7e6ce…` | ✓ | ✓ | ✓ | 0 / 14 |
| 30 | `drizzle/migrations/0027_conversations.sql` | 历史冻结 SQL | 9188 | `e380e01e7498c875…` | ✓ | ✓ | ✓ | 0 / 167 |
| 31 | `drizzle/migrations/0028_growth_diaries.sql` | 历史冻结 SQL | 8870 | `6bbb721c1a8cc0fa…` | ✓ | ✓ | ✓ | 0 / 195 |
| 32 | `drizzle/migrations/0029_fts5_search.sql` | 历史冻结 SQL | 4683 | `df0608df914ccc82…` | ✓ | ✓ | ✓ | 0 / 96 |
| 33 | `drizzle/migrations/0030_agent_tokens.sql` | 历史冻结 SQL | 1640 | `dfefa1fdd8243000…` | ✓ | ✓ | ✓ | 0 / 45 |
| 34 | `drizzle/migrations/0031_sync_engine.sql` | 历史冻结 SQL | 11399 | `cb4564ed62980d32…` | ✓ | ✓ | ✓ | 0 / 220 |
| 35 | `drizzle/migrations/0032_diary_derived_privacy_scrub.sql` | 历史冻结 SQL | 16352 | `5e73b820675ac62f…` | ✓ | ✓ | ✓ | 0 / 273 |
| 36 | `drizzle/migrations/0033_sync_pending_refs.sql` | 历史冻结 SQL | 1784 | `61354f990ed6f39e…` | ✓ | ✓ | ✓ | 0 / 37 |
| 37 | `drizzle/migrations/0034_attempt_plan_reference.sql` | 审核新增 SQL | 10980 | `1e6f0efcbfdcf2d7…` | ✓ | ✓ | ✓ | 0 / 199 |
| 38 | `drizzle/migrations/0035_fts_projection.sql` | 审核新增 SQL | 1343 | `a81106391f03b2b4…` | ✓ | ✓ | ✓ | 0 / 28 |
| 39 | `drizzle/migrations/meta/0000_snapshot.json` | 历史冻结 meta | 8322 | `e8dc18d86f15d1f5…` | ✓ | ✓ | ✓ | 0 / 312 |
| 40 | `drizzle/migrations/meta/0001_snapshot.json` | 历史冻结 meta | 9344 | `b1c69254667338b0…` | ✓ | ✓ | ✓ | 0 / 352 |
| 41 | `drizzle/migrations/meta/0002_snapshot.json` | 历史冻结 meta | 10188 | `df5a50c4a5de63d7…` | ✓ | ✓ | ✓ | 0 / 399 |
| 42 | `drizzle/migrations/meta/_journal.json` | 历史冻结 meta | 1176 | `c5d1831e499084d4…` | ✓ | ✓ | ✓ | 0 / 61 |

---

## 6. 隔离 Git 候选源码的独立复验结果

### 6.1 五类复验口径严格区分（禁止互相冒充）

| 验证级别 | 本阶段状态 | 实测范围与边界说明 |
| --- | :---: | --- |
| **1. 当前工作区通过** | **PASS** | `D:\联动日程表` 实跑 `typecheck:all`、`check:migrations`、`test:unit`（593/593）、`check:architecture`、`test:arch001:pending`、`build:release-candidate`、`verify:core`、`build:site`、白名单生成与校验全部退出 0。 |
| **2. 源码快照自洽通过** | **PASS** | `scripts/ci/make_source_snapshot.py` 导出干净源码快照并经 `candidate_manifest.py` 逐文件 SHA-256 核验 `differences=0`、`forbiddenEntriesFound=[]`；不包含 `db/`、`backups/`、`.env*`、`node_modules/`、`dist/`。 |
| **3. 隔离 Git tree 独立导出通过** | **PASS** | 从同一隔离候选 tree `7edb6d892e0624b1594431a30e3616037995b80a` 分别按 `core.autocrlf=false`/`true`/`input` 导出至系统临时目录 3 个独立干净目录（零 `node_modules`/`dist`/`.env.local`/`db`/`backups`/符号链接），三目录各自独立 `npm ci` + 跑过 `SI-01`/`SI-05f`/`SI-06a`/`SI-06c`/0033→0035 旧库升级；`autocrlf=true` 目录完整跑通全部 8 条发布门禁。 |
| **4. 真实 `git clone` 通过** | **PASS（本机 Windows）** | 将隔离候选 commit `8ef2067fec5f634ab13c973fa4d7321e6631c2e5` 写入独立临时裸仓库，分别以 `git clone -c core.autocrlf=false`/`true`/`input` 执行 3 次真实克隆，均在克隆目录实测 `check-migration-fidelity.mjs --strict-git-blobs` 退出 0 且 `git status --short` 为空。 |
| **5. 真实 Linux CI 通过** | **未运行（UNVERIFIED）** | 本阶段无推送权限，未触发远端 GitHub Actions `ubuntu-latest` 与 `windows-latest` runner，须在提交并推送后以实际 CI run 结论为准。 |

### 6.2 隔离依赖安装与全量验收实测数据

- **依赖安装方式与缓存说明：** 在 `checkout-false`、`checkout-true`、`checkout-input` 三个独立目录均执行 `npm.cmd ci --ignore-scripts --no-audit --no-fund --offline`，命中本机 npm 缓存目录 `C:\Users\22917\AppData\Local\npm-cache`（完全离线、零外网请求、零共享原仓库 `node_modules`、零符号链接/目录联接）。三次安装耗时分别为 `23,352 ms`、`17,576 ms`、`16,128 ms`，均退出 0。
- **三套目录各自独立验证：**
  - `checkout-false`：`check:migrations --skip-git` 退出 0；`safetyInvariants.test.ts` + `migrationFidelity.test.ts` 28/28 通过；`g-attempt-migration.test.ts`（0033→0035 旧库升级）5/5 通过。
  - `checkout-true`：同上 28/28 + 5/5 通过。
  - `checkout-input`：同上 28/28 + 5/5 通过。
- **主干净目录（`checkout-true`，Windows 默认最严苛 `core.autocrlf=true`）全量发布门禁：**
  - `npm run typecheck:all`：退出 0（36.5 s）
  - `npm run test:unit`：退出 0（46.9 s），9 组共 `192 + 138 + 10 + 7 + 10 + 11 + 12 + 6 + 207 = 593` 项通过，0 失败，0 跳过
  - `npm run check:architecture`：退出 0（3.5 s），414 模块、1,504 条边、跨层违规 0、领域违规 0、运行时循环 1，六条规则全绿
  - `npm run test:arch001:pending`：退出 0（1.0 s），红名单清零
  - `npm run build:release-candidate`：退出 0（20.8 s）
  - `npm run verify:core`：退出 0（0.75 s），`fileCount: 112`, `verifiedFiles: 112`, `esm.checkedFiles: 111`, `esm.badSpecifiers: 0`
  - `npm run build:site`：退出 0（8.5 s）

> 注：以上 `7edb6d89…` 候选 tree 验证的是包含全部 ARCH-001G/H 代码、迁移、测试、脚本与配置但不含本纯文档报告 `ARCH-001H.md` 的代码树；在撰写完本报告后，已同步刷新交付包 `output/arch-001h/` 的最终候选补丁、完整源码快照与逐文件 SHA-256 清单，确保最终交付包含本报告且通过 `candidate_manifest.py --verify`。

---

## 7. 迁移资源事实源与新增迁移维护流程

### 7.1 四层单一事实源结构（消除多处手工重复与伪安全）

```text
[A 层：不可变历史基线] docs/architecture/baseline/migrations.json
    └─ 35 租户 + 1 控制库已发布 SQL（只读锚点，脚本默认只读校验，严禁篡改或静默刷新）
          │
          ├── + [B 层：人工审核增量] docs/architecture/approved-migrations.json
          │       └─ 0034 / 0035 审核哈希 + LF 声明 + 审阅摘要 + 4 份历史 meta 冻结锚点
          │
          ▼  (由 scripts/arch/lib/migrationRegistry.mjs 交叉验真 A + B == D 磁盘原始字节)
[C 层：确定性派生运行时清单] drizzle/expected-migration-resources.json
    └─ 供 src/db/openGuard.ts 运行时独立核对；write-expected-migration-resources.mjs 验真不通过即拒绝写入
          │
          ▼  (SI-01 / SI-02 / SI-03 / SI-06a / SI-06c + MF-01..MF-05 + CI --strict-git-blobs)
[D 层：磁盘 SQL / meta 文件 & Git 对象库 blob]
```

**已杜绝的伪安全设计：**
- 绝不在测试时现算磁盘哈希再跟自己比较（A 层与 B 层为独立可信审阅文件）；
- 绝不自动刷新历史基线（`migrationsBaseline.mjs` 禁用 `--write`，历史任何 1 字节变化立即拒绝退出 1）；
- 绝不自动接受未审核新 SQL（`write-expected-migration-resources.mjs` 遇未登记文件直接退出 1）；
- 保持逐文件 bytes + 64 位 SHA-256 严格相等与全目录精确文件集校验，不弱化为数量/文件名比对。

### 7.2 未来新增数据库迁移（如 `0036_xxx.sql`）标准维护流程

1. **编写迁移（人工）：** 在 `drizzle/migrations/` 下创建纯 LF 编码的 `0036_<name>.sql`（`.gitattributes` 通配规则自动赋予 `text eol=lf`，无需修改 `.gitattributes`）。
2. **人工审阅与登记 B 层（必须人工审核）：** 维护者独立评审 SQL 语义、事务原子性、触发器/外键/隐私影响，核对无 CRLF 后计算字节数与 SHA-256，手工追加一条记录（含 `name`/`bytes`/`sha256`/`eol: "lf"`/`stage`/`summary`）至 `docs/architecture/approved-migrations.json`。
3. **自动派生 C 层运行时清单（可自动化）：** 运行 `node scripts/ci/write-expected-migration-resources.mjs`，脚本自动核验 A+B+磁盘逐字节一致后更新 `drizzle/expected-migration-resources.json`（无需再手动改 `tests/arch001/safetyInvariants.test.ts`）。
4. **自动门禁验收（可自动化）：** 运行 `npm run check:migrations && npm run test:arch001 && npm run check:architecture`，提交后由 CI 的 `npm run check:migrations -- --strict-git-blobs` 直接校验 Git 对象库 blob。

---

## 8. CI 与构建产物一致性分析

### 8.1 CI 与正式构建检查结论

1. **Git 检出后直接校验迁移原始字节：** `.github/workflows/ci.yml` 的 `quality-gate-linux` 与 `desktop-gate-windows` 均已接入 `npm run check:migrations -- --strict-git-blobs`，直接在 CI 检出后核验 `HEAD` 对象库 blob、`.gitattributes` 规则、A+B+C+D 四层一致与三配置隔离检出。
2. **正式构建不含开发专属页面/原型路由：** 实测 `NODE_ENV=test`、`development`、`production` 三种环境下：
   - `dist/client`（113 文件）全目录树 SHA-256 均严格等于 `f648564aeb50375f69ff352659ac237dad7f123b4911a90a0be1534d497e3f45`，`KitPage` / `CoPlanningPrototypePage` / `co-planning` 命中数为 **0**；
   - `dist/site`（115 文件）全目录树 SHA-256 均严格等于 `f767d9cb4b465f92a1e885e1f16ac2050716a31472230bd2ed145d554aa2250e`，开发标记命中数为 **0**。
3. **Core 源码指纹与产物校验对齐：** `CORE_SOURCE_ROOTS`（`src/core`、`src/server`、`src/db`、`src/contracts`）完整覆盖 `tsconfig.core.json` 编译输入及 `src/contracts/*.json` 共享契约（共 112 个源文件，产出 112 个受控产物文件）；`verifyCoreBuild.mjs` 已补齐逐文件 112/112 校验与多余文件拦截。
4. **白名单与构建/测试依赖对齐：** `ci/source-snapshot-whitelist.json` 已补入 `.gitattributes` 与 `integrations/**`；工作区与隔离快照白名单生成与校验均返回 `VERIFY OK`（0 差异，0 禁止项）。同时记录一项既有配置漂移：`ci/Dockerfile.test` 基础镜像仍声明 `node:22-bookworm-slim`，与 `ci.yml` 及本地 Node 24 存在主版本差异，建议 ARCH-001I 在启用容器隔离前同步升级评估。

### 8.2 工作区 vs 隔离 Git 干净构建：四大产物目录逐文件 SHA-256 比对

（完整逐文件比对数据见 `output/arch-001h/artifact-diff-report.json`）

#### (a) 工作区构建 vs 隔离 `core.autocrlf=false` 构建（同为 LF 源码基线）

| 产物目录 | 工作区文件数 | 隔离构建文件数 | 逐字节一致 | 差异文件数 | 精确差异与字段级根因 |
| --- | ---: | ---: | ---: | ---: | --- |
| `dist/core/` | 113 | 113 | **112** | **1** | 仅 `core-build-manifest.json`（均 19,312 B）精确差异 2 字段：<br>1. `builtAt`：`2026-12-16T06:13:23.860Z` vs `2026-12-16T06:20:45.478Z`（合理构建时间戳）；<br>2. `sourceFingerprint`：`1b75df3705ad…` vs `b1d03969c1f4…`——**数学实证唯一根因**：`src/server/workspaceApi.ts` 在工作区磁盘末尾有 1 个历史 CRLF（3,317 B），而 `HEAD` blob 为纯 LF（3,316 B）；将工作区该文件 1 处 CRLF 替换为 LF 后重算指纹精确等于 `b1d03969c1f471f02088ac00682f10487e4383383542f1cbfb44e831f15077a4`（全部 111 个 `.js` 与 `attemptTransitions.json` 逐字节完全一致）。 |
| `dist/client/` | 113 | 113 | **113** | **0** | 100% 逐文件 SHA-256 完全一致。 |
| `dist/site/` | 115 | 115 | **115** | **0** | 100% 逐文件 SHA-256 完全一致（修复 `buildClient.mjs` 脱离 `.env.standalone` 后彻底消除了独立版构建漂移）。 |
| `desktop/dist/` | 19 | 19 | **19** | **0** | 100% 逐文件 SHA-256 完全一致。 |

#### (b) 隔离 `core.autocrlf=false` 构建 vs 隔离 `core.autocrlf=true` 构建（跨平台源码 CRLF 差异影响）

| 产物目录 | 文件数 | 逐字节一致 | 差异概况 | 精确根因 |
| --- | ---: | ---: | --- | --- |
| `dist/core/` | 113 | 55 | 57 个 `.js` + `core-build-manifest.json` | 本阶段未强制非迁移 `src/**/*.ts` 为 `eol=lf`；`autocrlf=true` 检出 CRLF 后，`tsc` 将 `.ts` 多行模板字符串字面量里的换行以 `\r\n` 编入 57 个 `.js` 文件（如 `db/attemptStateGuard.js` 1671B vs 1680B），连带 `sourceFingerprint` 变为 `dfe4765e216e…`。 |
| `desktop/dist/` | 19 | 18 | 仅 `main.js`（170,015B vs 170,044B） | `desktop/main.ts` 多行模板字符串内换行在 `autocrlf=true` 下增加 29 个 `\r`。 |
| `dist/client/` / `dist/site/` | 113 / 115 | 12 / 14 | 6 个静态文本（`index.html`/`sw.js`/`favicon.svg`/`guide.html`/`promo.html`/`manifest.webmanifest`）+ 95 个带 content-hash 的 `/assets/*` chunk 名 | `public/*` 与 `src/client/**` 在 `autocrlf=true` 下转为 CRLF，改变 Rollup 输入哈希与静态文件换行。功能与 593 项测试全部一致，但若追求跨 OS 二进制逐字节可重现构建，需在 ARCH-001I 独立执行全仓源码 LF 规范化。 |

---

## 9. ARCH-001G 剩余风险复审

本阶段不擅自扩大重构，针对三项剩余风险完成了独立代码审查与真实 SQLite/双端 HTTP 实证（自动化测试位于 `tests/arch001/scenarios/h-risk-review.test.ts` 与 `tests/arch001/attemptWriteGuard.test.ts`）。

### 9.1 风险一：同步状态机的离线中间态丢失（`done → todo → in_progress`）

**实证结论（真实双租户 SQLite + 本机 HTTP 同步链路，绝未放宽状态机）：**

| 验证问题 | 实测结论（`R1-Push` & `R1-Pull`） | 关键观测事实 |
| --- | --- | --- |
| **能否复现** | **100% 稳定复现（Push 与 Pull 双向均复现）** | 设备 A 在稳态同步后离线合法执行 `done → todo → in_progress`（rev 1→2→3）。因 `syncEngineService.ts` 按 `(entity_type, entity_id)` 折叠 `sync_changelog` 且仅传当前行快照，设备 B（`done`）收到 `done → in_progress` 并返回 `sync_row_invalid_transition`。 |
| **推送游标是否保留** | **是（游标冻结卡死）** | `runSyncNowInternal` 在 `pushResult.rejected.length > 0` 时抛错，`last_pushed_seq` 停留在离线前旧值不推进。 |
| **后续合法记录是否被永久阻塞** | **≤500 条内同批可写但游标永不前进；>500 条时彻底永久队头阻塞** | `R1-Push` 实测：待推 changelog ≤ 500 条时，新合法笔记 `cap-within-500` 虽在设备 B 落库，但设备 A 仍因旧 `att-r1` 报错且游标不动；写入 505 条记录跨过 `LIMIT 500` 后，后续合法笔记 `cap-beyond-500` **彻底无法被查询打包，永久阻塞在设备 A**。而在 **Pull 方向（`R1-Pull`）** 更严重：`withSyncApplyGuard` 整页事务因未捕获 `InvalidAttemptTransitionError` 而整页回滚，同页合法兄弟笔记 `cap-pull-sibling` 也立刻被阻塞。 |
| **是否造成无限重试** | **是** | 连续三次调用 `runSyncNow()` 均以相同错误失败且游标零推进；若开启后台定时同步（默认每 30 秒），将形成无限重试空转循环。 |
| **用户是否能感知冲突** | **无法感知具体受损记录** | `listSyncConflicts(true)` 为空数组 `[]`；UI 仅能看到 `lastSyncStatus='error'` 与不含任何实体 ID 的笼统文本 `同步端拒绝了 1 条记录，保留推送游标等待重试。`，既无定位线索也无修复按钮。 |
| **关联新发现（回声静默覆盖）** | **Push 后未二次拉平游标时存在静默覆盖风险** | 实验过程中发现：若设备 A 首次把 `done` 推送到设备 B 后尚未再次拉取更新 `last_pulled_seq`，随后离线做 `done → todo → in_progress`，下一次同步的阶段一 Pull 会拉回自己刚推上云的旧 `done` 回声；因 `in_progress → done` 合法且 `attempt` 无并发冲突检测，本地 `in_progress` 会被旧 `done` 静默覆盖。 |

**不放宽状态机的演进方案取舍矩阵：**

| 方案 | 原理 | 优点 | 代价与风险 | 推荐优先级 |
| --- | --- | --- | --- | --- |
| **A. 显式状态变更事件日志 + 前置 revision（`sync-v2`）** | 新增 `attempt_state_events(event_id, attempt_id, from_state, to_state, base_revision, next_revision, seq)`，同步时按序重放未折叠状态转换链（`done→todo` 再 `todo→in_progress`），同时引入 `protocolVersion: 'shinian-sync-v2'` 协商。 | **从根源保真状态机语义**，零放宽、可审计每一步合法转换、彻底消除离线多步丢失；兼容 v1 客户端降级。 | 需新增数据库迁移与同步协议 v2 握手，复杂度中等。 | **P0 根本方案（推荐）** |
| **B. 可恢复的拒绝/冲突队列（Dead-Letter / Quarantine Queue）** | 当 `pushResult.rejected` 或 Pull 单条命中 `InvalidAttemptTransitionError` 时，将该实体隔离写入 `sync_conflicts`（带 `kind='state-transition'`、本地快照、远端快照、原因码）并记录到待处理队列，允许其余合法记录推进游标，同时在 UI 展示冲突实体与“保留远端 / 重新按两步提交”引导。 | **立刻打破队头阻塞与无限重试**，用户清晰感知冲突并具备自助恢复路径；不依赖协议破坏性升级。 | 并不能自动重放离线丢失的中间步，仍需人工确认一次（作为方案 A 的必备兜底）。 | **P0 必备兜底（与方案 A 组合）** |
| **C. 纯操作日志（全实体 Event Sourcing）** | 把全部 8 张表的快照同步改写为全字段操作日志。 | 理论上统一解决所有实体并发与中间态。 | 改动面极大、存储与历史兼容成本极高，违背当前渐进治理原则。 | 不推荐 |

**架构裁决建议：** 在下一阶段 ARCH-001I 采用 **“方案 B（可恢复冲突队列消除队头阻塞与静默失败）+ 方案 A（`shinian-sync-v2` 显式实践状态转换事件与前置 revision）”** 组合落地，并同步修复 `attempt` 回声游标推进问题。

### 9.2 风险二：FTS 增量追踪完整性复核

结合 `0029`、`0031`、`0032`、`0035`、`src/db/ftsTracking.ts`、`src/db/ftsIndex.ts`、`src/db/ftsDocuments.ts` 与 `R2-FTS` 实测，完整性保障分层如下：

| 变更路径 | 保障机制 | 保障级别 | 实测验证结论 |
| --- | --- | --- | --- |
| 6 张同步表常规应用写入（`sync_apply_guard=0`） | `0031` 持久 `sync_log_*` 触发器 → `sync_changelog` | **持久库级结构性保障** | `refreshChangedFtsDocuments()` 增量追平，重启保留。 |
| 6 张同步表防回声拉取（`sync_apply_guard=1`） | `ftsTracking.ts` 18 个 TEMP 触发器 → `search_fts_dirty` | **应用连接级结构性保障** | 不反写 `sync_changelog`，`search_fts_dirty` 随事务原子提交/回滚。 |
| 4 张本地表（`resources`/`resource_chunks`/`conversations`/`conversation_messages`）应用写入 | `ftsTracking.ts` 12 个 TEMP 触发器 → `search_fts_dirty` | **应用连接级结构性保障** | 应用连接内完整入队，进程重启后积压保留。 |
| 硬删除源表 & 隐私清洗触发器（`0029` + `0032`） | 10 个 `fts_cleanup_on_*` + `fts_drop_on_diary_body_cleared` 持久触发器 | **持久库级结构性保障** | 实测确认 SQLite 3.54.1 开启外键下直接 `DELETE FROM captures` 级联删除 `attempts` 时，**会触发** `fts_cleanup_on_attempts_delete` 原子清除索引，无残留。 |
| 进程重启 / 投影失败后的积压任务 | `search_fts_dirty` 与 `search_fts_progress`（`through_seq`/`failed_at`/`error_code`/`rebuild_required`）持久表 | **持久库级结构性保障** | 失败保留旧游标与脏键，不泄露错误原文，重启后自动可重试。 |
| **外部数据库连接写入 4 张本地表**（尤其原地更新 `resource_chunks.text` 且不改行数与父表 `updated_at`/`revision`） | 无持久触发器、无连接级 TEMP 触发器，且穿透 `computeTableSignature('resource')` | **仅依赖只读深检（`?check=1`）+ 全量重建** | `R2-FTS` 实测：`maintenance.status === 'ok'` 且 `ensureFtsSynced(['resource'])` 返回 `0`，唯独 `checkFtsConsistency()` 精准检出 `mismatched` 并由 `rebuildFtsIndex()` 修复。 |
| **外部数据库连接在 `guard=0` 下修改同步表主键 `id`** | `0031` 只记录 `NEW.id`，无 TEMP 触发器记录 `OLD.id` | **依赖读路径聚合签名兜底或只读深检** | `R2-FTS` 实测：仅增量刷新会残留旧 `doc_key`，需 `ensureFtsSynced` 签名兜底或深检清除。 |
| **外部数据库连接在 `foreign_keys=OFF` 下删父行或 `guard=1` 下写入** | 既不触发级联也不触发 `sync_log_*`，无 TEMP 触发器 | **仅依赖只读深检与全量重建** | 属外部绕过应用连接边界，建议在文档与诊断界面明确提示外部直改库后需运行 `?check=1` / `rebuild`。 |

### 9.3 风险三：状态写入静态守卫与运行时 TEMP 触发器边界

1. **误报复核与修复：** 原 `scripts/arch/lib/attemptWrites.mjs` 在 `checkEscapedMethod` 和 `visit` 中未区分明显非数据库对象，导致 `new RegExp(...).exec`、`crypto.createHash(...).update`、普通对象字面量 `editor.insert(...)` 及本地对象解构触发 8 处误报。已通过保守的 `isKnownNonDbReceiver` + `ownerOf` 最小修复，仅放行明确可证的 `RegExp` / Node `crypto` 工厂 / 本地字面量方法定义，不削弱任何未知对象的拦截。
2. **漏报复核与修复：** 原 `isDbReceiver` 仅靠变量名正则（`db|tx|trx|database`），导致通过 `const orm = drizzle(conn)` 构造的对象在分离调用 `const q = orm.update(dynamicTable); q.set(...)` 或 `orm.run(...)` 时出现漏报。已扩展 `isDbReceiver` 识别 `drizzle(...)` / `openTenant(...)` / `openDatabase(...)` / `currentTenant()` / `new Database(...)` 及 `sqlite`/`defaultTenant`/`control`/`controlDb`，现已全部拦截。
3. **跨模块常量边界：** 因编译器选项使用 `noResolve: true`，跨模块导入的 SQL 常量会被解析为 `«dynamic»` 而触发 fail-closed 拦截（安全侧保守，不漏报，但若业务代码把安全只读 SQL 放到其他文件导出再传给 `sqlite.prepare`，会出现保守误报，需内联或走 `prepareRead`）。
4. **允许写入模块自身约束：** `src/db/attemptWrites.ts` 同样接受静态检查，仅精确放行 `insertAttempt`、`updateAttempt`、`upsertSyncedAttempt` 三个绑定了状态机返回值的 Drizzle 尾列写入表达式（防止后续 spread 覆盖 `state`）；原生 SQL 直写在该模块内依然被拦截。
5. **运行时 TEMP 触发器边界（`src/db/attemptStateGuard.ts`）：** `R3-Guard` 实测确认，应用租户连接内非法原生 SQL `UPDATE attempts SET state='in_progress'`（自 `done`）立即抛出 `attempt_state_invalid`；但外部独立 SQLite 进程/CLI 直连数据库文件时不挂载 TEMP 触发器，故无法约束第三方工具直接改库。

---

## 10. 所有验收命令及真实输出摘要

### 10.1 逐项验收清单对照（19/19 全部通过）

- [x] Git `autocrlf=false` 下 38 份迁移哈希全部一致（38/38 SQL + 4/4 meta）
- [x] Git `autocrlf=true` 下 38 份迁移哈希全部一致（38/38 SQL + 4/4 meta）
- [x] Git `autocrlf=input` 下 38 份迁移哈希全部一致（38/38 SQL + 4/4 meta）
- [x] 36 份历史迁移冻结哈希完全一致（`SI-01` + `migrationsBaseline.mjs` + 三配置导出全部 36/36）
- [x] 历史迁移工作区原始字节零变化（`0014`/`0015`/`0016`/`0018` 与其余 32 份历史 SQL 磁盘字节 0 改动）
- [x] 架构 baseline 零变化（`git diff --stat docs/architecture/baseline/` 为空）
- [x] `npm run typecheck:all` 退出 0（工作区 + 隔离目录双通过）
- [x] `npm run test:unit` 全绿且不少于 580 项（实测 **593 项通过，0 失败，0 跳过**，工作区 + 隔离目录双通过）
- [x] `npm run check:architecture` 六条规则全绿（工作区 + 隔离目录双通过）
- [x] `npm run test:arch001:pending` 红名单保持清零（工作区 + 隔离目录双通过）
- [x] `npm run build:release-candidate` 退出 0（工作区 + 隔离目录双通过）
- [x] `npm run verify:core` 退出 0（工作区 + 隔离目录双通过，`verifiedFiles: 112`）
- [x] `npm run build:site` 退出 0（工作区 + 隔离目录双通过）
- [x] CI 白名单生成和验证通过（`candidate_manifest.py --write` / `--verify` 退出 0，0 差异）
- [x] 至少一份隔离 Git 候选源码独立复验通过（实测 `false`/`true`/`input` 三目录全部独立安装验过安全与升级，且 `true` 目录跑完全量 8 门禁 + 3 次真实 `git clone` 通过）
- [x] 构建产物差异全部可解释（360 文件中 `false` 对比 359/360 逐字节相同，唯一差异精确定位 2 字段；`true` 差异精确归因非迁移源码 CRLF 模板换行）
- [x] 故意制造一次迁移字节漂移，确认 CI 门禁真实失败（`check-migration-fidelity.mjs` 退出 1、`SI-01` 退出 1）
- [x] 故意制造一次状态直写，确认 AC-05d 真实失败（`check:architecture` 退出 1，精确命中 `[AC-05d]`）
- [x] 用户原有工作区成果完整保留（真实 `HEAD` 仍为 `498d53e`，真实暂存区为空，ARCH-001G 成果全部保留）

### 10.2 关键验收命令与真实输出摘要

| 命令 | 环境 | 退出码 | 真实输出摘要 |
| --- | --- | :---: | --- |
| `npm run typecheck:all` | 工作区 / 隔离 `true` | 0 / 0 | Client + Desktop + Core 三端零类型错误 |
| `npm run check:migrations` | 工作区 | 0 | SQL 38 + meta 4 = 42 通过；`.gitattributes` 53 路径通过；隔离 `false`/`true`/`input` 全 38/38 + 4/4 |
| `npm run test:unit` | 工作区 / 隔离 `true` | 0 / 0 | 9 组 `192+138+10+7+10+11+12+6+207 = 593` 通过，0 失败，0 跳过 |
| `npm run check:architecture` | 工作区 / 隔离 `true` | 0 / 0 | 414 模块 / 1,504 边 / 跨层 0 / 领域 0 / 运行时循环 1，AC-01..AC-06 全绿 |
| `npm run test:arch001:pending` | 工作区 / 隔离 `true` | 0 / 0 | `[arch:pending] pending 目录已清空` |
| `npm run build:release-candidate` | 工作区 / 隔离 `true` | 0 / 0 | 111 个 Core ESM 检查 0 坏说明符，Vite 生产构建 + Desktop tsc + Core 校验通过 |
| `npm run verify:core` | 工作区 / 隔离 `true` | 0 / 0 | `fileCount: 112`, `verifiedFiles: 112`, `esm.badSpecifiers: 0`, `ok: true` |
| `npm run build:site` | 工作区 / 隔离 `true` | 0 / 0 | 115 个独立站点产物文件构建成功，0 开发路由标记 |
| `node scripts/ci/write-expected-migration-resources.mjs --check` | 工作区 | 0 | `[expected-migration-resources] VERIFY OK: tenant=41 control=1` |
| `node scripts/arch/migrationsBaseline.mjs` | 工作区 | 0 | `[arch:migrations] 只读核验通过（tenant=35 control=1，未改动冻结基线）` |
| `node scripts/ci/verify-arch001h-clean-checkout.mjs --out output/arch-001h --offline` | 隔离临时目录 | 0 | 候选 tree `7edb6d89…` 三配置导出 + 三次真实 `git clone` + 独立离线安装 + 全量验收 + 产物比对 + 双负向探针全绿 |

---

## 11. 尚未解决的问题与未验证项目

以下项目尚未在本阶段解决或未执行真环境验证，绝不虚报：

1. **真实 Linux / Windows GitHub Actions 远端 CI 未运行：** 因禁止推送，`.github/workflows/ci.yml` 的新增步骤尚未在 GitHub 托管的 `ubuntu-latest` / `windows-latest` 上实际触发验证。
2. **离线多步状态同步协议（`done → todo → in_progress`）尚未改造代码：** 本阶段按要求仅做实证复现与架构决策，未引入 `shinian-sync-v2` 事件表或冲突隔离队列；该问题仍会在双端离线重开实践时触发推送游标卡死与超 500 条队头阻塞。
3. **非迁移源码的跨平台全仓 LF 规范化尚未执行：** 在 `core.autocrlf=true` 环境下，`src/**`、`desktop/**`、`public/**` 检出为 CRLF 会导致构建产物哈希与 LF 环境不同（虽功能与测试全部通过，但尚未达成跨 OS 逐字节一致构建）。
4. **真实 Electron 打包产物（`release/win-unpacked` / NSIS / Portable）冒烟与真实覆盖升级未运行：** `electron-builder` 打包后 `app.asar` 内 `dist/core` 解析 `node_modules`、`asarUnpack` 下的 `better-sqlite3` 与 `drizzle/**`、以及 Windows 代码签名均未在本阶段验证。
5. **物理断电、真实用户数据库升级、真实多设备跨版本互操作、长时并发压测未运行。**
6. **`ci/Dockerfile.test` 基础镜像版本（Node 22）与 `ci.yml`（Node 24）存在版本差：** 需在启用远程容器 CI 前同步对齐。
7. **Node v24.14.1 Windows 中文路径 `fs.cpSync` 原生崩溃现象：** 本阶段实测在 `D:\联动日程表` 中文路径下调用 `fs.cpSync(..., { recursive: true })` 会触发 `0xC0000409`；本阶段所有脚本与测试已改用逐字节递归复制规避，若后续仓库其他脚本使用 `fs.cpSync` 需同样规避。

---

## 12. 回滚方案及建议的 Git 提交拆分

### 12.1 安全回滚方案（禁止破坏性命令）

- **单步撤销 ARCH-001H 而不损 ARCH-001G：** 因尚未提交，若仅需撤销 ARCH-001H 治理改动，只需手工恢复本报告第 3 节中列出的修改文件并移除 ARCH-001H 新增文件（`docs/architecture/approved-migrations.json`、`scripts/arch/lib/migrationRegistry.mjs`、`scripts/ci/check-migration-fidelity.mjs`、`scripts/ci/verify-arch001h-clean-checkout.mjs`、`tests/arch001/migrationFidelity.test.ts`、`tests/arch001/scenarios/h-risk-review.test.ts`、`docs/architecture/reports/ARCH-001H.md`、`output/arch-001h/`），并把 `.gitattributes` 恢复为 ARCH-001G 原 3 行，严禁使用 `git reset --hard` 或 `git clean -fd`。
- **提交后回滚：** 采用 `git revert <commit-sha>` 按提交倒序回退，绝不强推或改写公共历史。

### 12.2 建议的原子 Git 提交拆分（经授权后按此顺序执行）

> **提交前特别提醒：** 当执行第 1 个提交暂存 `.gitattributes` 与历史迁移时，`git status` 会把 `0014_workspace_owner.sql`、`0015_planning.sql`、`0016_practice.sql`、`0018_topic_metadata.sql` 标记为 `M`（modified）。**这绝不代表工作区文件被改动**（磁盘原始字节与 `docs/architecture/baseline/migrations.json` 零变化），而是 `.gitattributes` 生效后 Git 识别出旧 `HEAD` 对象库缺失末尾 CR。将其 `git add` 并提交正是修复 Git 对象库历史错误 blob 的核心动作。

1. **Commit 1 — `fix(git,db): 修复历史迁移 Git 字节保真并建立 .gitattributes 契约`**
   - 包含：`.gitattributes` + `drizzle/migrations/0014_workspace_owner.sql` + `0015_planning.sql` + `0016_practice.sql` + `0018_topic_metadata.sql`（对象库 blob 精确修复为冻结字节，无任何 SQL 逻辑改动）。
2. **Commit 2 — `feat(db,sync): ARCH-001G SC-04b 0034 迁移、0035 FTS5 增量维护与实践五态统一状态机`**
   - 包含：ARCH-001G 全部业务源码、0034/0035 迁移、`src/contracts/attemptTransitions.json`、`src/core/attemptState.ts`、`src/db/attemptWrites.ts`、`src/db/attemptStateGuard.ts`、`src/db/fts*`、`scripts/arch/lib/attemptWrites.mjs`、`desktop/tools/fixEsmSpecifiers.mjs`、`desktop/coreBuildManifest.ts`、`desktop/tools/writeCoreBuildManifest.mjs`、`scripts/buildClient.mjs`、ARCH-001G 对应测试与 `docs/architecture/reports/ARCH-001G.md`。
3. **Commit 3 — `chore(arch,ci): ARCH-001H 迁移单一事实源、CI 字节门禁与构建一致性加固`**
   - 包含：`docs/architecture/approved-migrations.json`、`drizzle/expected-migration-resources.json`、`scripts/arch/lib/migrationRegistry.mjs`、`scripts/arch/migrationsBaseline.mjs`、`scripts/ci/write-expected-migration-resources.mjs`、`scripts/ci/check-migration-fidelity.mjs`、`scripts/ci/verify-arch001h-clean-checkout.mjs`、`desktop/tools/verifyCoreBuild.mjs`、`ci/source-snapshot-whitelist.json`、`.github/workflows/ci.yml`、`package.json`、`tests/arch001/safetyInvariants.test.ts`、`tests/arch001/migrationFidelity.test.ts`、`tests/boot003d/migrationBuildPath.test.ts`、`tests/arch001/attemptWriteGuard.test.ts`、`tests/arch001/scenarios/h-risk-review.test.ts`、`docs/architecture/reports/ARCH-001H.md`。
   - **不要提交** `output/arch-001h/`（属本地交付证据包，已在白名单 `denyGlobs` 中排除）。
4. **提交后即刻验证命令：** `npm run check:migrations -- --strict-git-blobs`（确认新 `HEAD` 对象库 42/42 零漂移）。

---

## 13. 下一阶段 ARCH-001I 的优先级建议

1. **P0 — 实跑并验证真实 Electron 打包产物（`pack:desktop` / `release/win-unpacked`）与旧 Vault 受控升级冒烟：** 验证 `app.asar` 内 `dist/core` 加载 `node_modules`、`asarUnpack` 内 `better-sqlite3` ABI 与 `drizzle/**` 校验、从 0033 老 Vault 备份→升级→启动→停机全闭环。
2. **P0 — 同步引擎状态机演进与抗队头阻塞：** 落地可恢复冲突队列（隔离被拒行至 `sync_conflicts`，阻断无限重试与超 500 条队头阻塞），升级 `shinian-sync-v2` 显式实践状态转换事件与前置 revision，并修复首次 Push 后未追平回声游标时的静默覆盖缺陷。
3. **P1 — 首次推送后实测双平台 GitHub Actions CI（Linux + Windows）：** 确认 `quality-gate-linux` 与 `desktop-gate-windows` 在真实远端 runner 均全绿，同步评估将 `ci/Dockerfile.test` 从 Node 22 升级至 Node 24。
4. **P1 — 独立规划全仓源码 LF 规范化提交：** 在业务树干净后通过独立提交引入源码文件 `text eol=lf` + `git add --renormalize .`，实现 Windows `autocrlf=true` 与 Linux 之间的逐字节确定性构建（消除 `dist/core` 57 处模板换行差异与 `dist/client` chunk 哈希漂移）。
5. **P2 — 导出面缺口闭环（SI-09a）：** 补齐 JSON 导出缺失的 6 张核心表（`captures`/`attempts`/`topics`/`experience_notes`/`schedule_blocks`/`resources`）并更新对应契约与回归测试。

---

## 额外交付物清单

全部交付产物位于 `output/arch-001h/`（以及仓库内可复用脚本 `scripts/ci/verify-arch001h-clean-checkout.mjs`）：

- **可审查 Git 候选补丁：** `output/arch-001h/arch-001h-candidate.patch`（`git diff --binary HEAD <candidate-tree>`，含 4 份历史迁移对象库修复与 ARCH-001G/H 全量变更）
- **完整源码快照：** `output/arch-001h/source-snapshot/`（通过 `make_source_snapshot.py` 按白名单导出，零真实数据/密钥/依赖/产物）
- **逐文件 SHA-256 清单：** `output/arch-001h/source-manifest.json` 及其边车 `output/arch-001h/source-manifest.json.sha256`
- **三配置哈希对照矩阵与验收汇总：** `output/arch-001h/autocrlf-matrix.json`
- **四大构建产物目录逐文件比对报告：** `output/arch-001h/artifact-diff-report.json`
- **关键验证日志目录：** `output/arch-001h/verification-logs/`
- **可独立运行复验脚本：** `scripts/ci/verify-arch001h-clean-checkout.mjs`（用法：`node scripts/ci/verify-arch001h-clean-checkout.mjs --out output/arch-001h --offline`）

---

## 对三个核心问题的明确回答

### 第一，现在将本轮成果提交后，其他开发者在全新 Windows 或 Linux 环境中检出，是否能够复现全部测试结果？

- **在全新 Windows 环境中：** **可以完整复现全部 593 项单元测试、迁移保真校验（`--strict-git-blobs`）、六条架构门禁、旧库 0033→0035 升级、`build:release-candidate`、`verify:core` 与 `build:site`**——前提是按第 12.2 节把 `.gitattributes` 与被 Git 标记为 `M` 的 4 份历史迁移 blob 一并提交，确保对象库内 42/42 份迁移资源字节与冻结基线完全一致。本阶段已在 Windows 上通过隔离 Git tree 导出（`core.autocrlf=false`/`true`/`input`）与三次真实 `git clone` 独立验证通过。
- **在全新 Linux 环境中：** **迁移字节保真、`.gitattributes` 规则与跨平台 `sh`/JSON 契约逻辑上完全一致且可复现，但尚未在真实 Linux 宿主机或 GitHub Actions `ubuntu-latest` runner 上实际运行验证**（因本阶段禁止推送且运行环境为 Windows，需在推送后以首次 Linux CI 实跑结果作为最终闭环证据）。另外需要注意：Linux 环境下由于 `core.autocrlf` 通常为 `false`/`input`，`dist/core`、`dist/client`、`dist/site`、`desktop/dist` 将与本机 `autocrlf=false` 一致，而与 Windows `autocrlf=true` 的非迁移源码模板换行产物哈希不同（功能与测试均一致）。

### 第二，未来新增数据库迁移时，哪些操作必须由维护者人工审核，哪些可以自动化？

- **必须由维护者人工审核的操作：**
  1. 编写并审阅新迁移 SQL（如 `0036_*.sql`）的业务语义、幂等性、回滚边界、外键/索引/视图/触发器保留完整性及隐私清洗影响（含是否需要 `-- rebuild: true`）；
  2. 人工核对新迁移的字节数、纯 LF 换行与 SHA-256，并在 `docs/architecture/approved-migrations.json` 中手动追加审核记录与审阅摘要（`stage` + `summary`），严禁任何脚本自动接受新 SQL 哈希；
  3. 若新增/变更持久安全触发器，必须人工同步评审并修改 `tests/arch001/safetyInvariants.test.ts` 中的 `EXPECTED_TENANT_TRIGGER_COUNT` 与 `TRIGGER_SEMANTICS`；
  4. 仅在正式发版归档时，经维护者评审决定是否使用 `--allow-append-release` 将已发布的新增迁移前向并入下一版 `docs/architecture/baseline/migrations.json`。
- **可以自动化的操作：**
  1. `.gitattributes` 换行与字节规则生效（通配 `drizzle/migrations/*.sql text eol=lf` 自动覆盖 0036+，无需手工改 `.gitattributes`）；
  2. 派生运行时清单（运行 `node scripts/ci/write-expected-migration-resources.mjs` 在校验 A+B+磁盘后自动更新 `drizzle/expected-migration-resources.json`）；
  3. 全链路一致性与防漂移验收（`npm run check:migrations -- --strict-git-blobs`、`npm run test:arch001`、旧库增量升级回归、`npm run check:architecture` 及双平台 CI 自动执行）。

### 第三，现阶段距离真正可以对外发布的开源桌面软件，仍有哪些 P0 阻断项？

1. **真实 Electron 打包体（`release/win-unpacked` / NSIS / Portable）端到端验证缺失：** 尚未实跑 `npm run pack:desktop` 后的安装、冷启动、`app.asar` 内 `dist/core` 模块解析、`better-sqlite3` 原生 ABI 兼容性、老版本 Vault 停机快照→迁移升级→干净停机闭环；
2. **真实 Linux + Windows 远端 GitHub Actions CI 尚未实跑通过：** 当前仅完成本机 Windows 与隔离干净检出验证，尚未经受公开仓库真实 CI runner 实跑检验；
3. **多端同步离线中间态丢失与超 500 条队头阻塞（已在本阶段 `R1-Push`/`R1-Pull` 实证）：** 启用同步的真实用户在离线重开已完成的实践（`done → todo → in_progress`）后会遭遇同步游标永久卡死、后台无限重试、超 500 条后后续全部新笔记无法同步、且冲突面板不可见的严重体验事故（另含首次 Push 未追平回声游标时的静默覆盖风险），对外开放多端同步前必须以 `sync_conflicts` 可恢复队列 + `shinian-sync-v2` 事件协议解决；
4. **桌面分发合规与信任链：** Windows 可执行程序与安装包尚未配置代码签名证书（SmartScreen 拦截风险），且尚未实现 macOS/Linux 桌面端打包验证与公开自动更新校验链；
5. **待提交状态本身：** 当前 ARCH-001G 与 ARCH-001H 全部修复仍停留在本地未提交工作区，`HEAD`（`498d53e`）对象库中仍残留 4 份历史迁移漂移 blob，须经维护者按第 12.2 节审核并正式提交后方才真正固化到版本库。
