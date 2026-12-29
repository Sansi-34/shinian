# 贡献指南（CONTRIBUTING）· 拾念 SHINIAN

> 面向**第一次改这个仓库**的人。目标：30 分钟内能跑起来、知道改哪里、知道什么不能碰。
> 更细的专题见 `docs/architecture/`：`OVERVIEW.md`（总览）、`DATABASE.md`（库与迁移）、
> `RUNTIME.md`（运行模式与停机）、`AI-SECURITY.md`（安全红线）、`AGENT-INTEGRATION.md`（Agent 接入）、
> `SYNC.md`（同步设计）、`TESTING.md`（测试）、`decisions/`（为什么这样设计）。

## 0. 本文的可信度声明

- 本文里**每一条命令、每一个路径**都在当前工作副本中核对过（`2026-12-14`，核对方式见文末 §8）。
- **未能验证**的事项在文中显式标注「**未验证**」，并写明原因。
- `package.json` **没有** `engines` 字段（已核对）。本机实际运行环境：`node v24.14.1` / `npm 11.11.0`。
  这是**实测环境**，不是项目声明的最低版本要求 —— 其他 Node 版本是否可用**未验证**。

## 1. 项目整体目录（真实目录，非示意）

根目录（`Get-ChildItem` 核对）：

```
shinian/
├─ src/                 应用源码
│  ├─ core/             运行时内核（无子目录，平铺文件）
│  ├─ db/               SQLite 打开/迁移/不变量守卫（无子目录，平铺文件）
│  ├─ server/           Fastify 服务端：ai/ · domains/ · sync/ + 大量 *Service.ts
│  ├─ client/           React 19 前端：api/ assets/ competition/ components/ desktop/
│  │                    features/ pages/ standalone/ v2/
│  └─ (不存在 src/standalone/ —— 该目录在 src/client/standalone/)
├─ desktop/             Electron 主进程与桌面壳
│  ├─ main.ts           桌面主进程（巨型文件）
│  ├─ vaultManager.ts    Vault 目录契约 + vault.lock 排他锁
│  ├─ coreRunner.ts      utilityProcess.fork 拉起 Core 子进程
│  ├─ session/          写入资格状态机（vaultSessionController.ts）
│  ├─ recovery/         维护操作四态（maintenanceOutcome.ts）
│  ├─ window/           原生菜单（applicationMenu.ts）
│  ├─ ipc/              IPC 协议版本（protocolVersion.ts）
│  ├─ tools/            构建工具（cleanCoreOut / fixEsmSpecifiers / verifyCoreBuild …）
│  ├─ keyStore.ts · recoveryKey.ts · offlineBackup.ts · migrationGate.ts · ipcValidators.ts …
│  └─ dist/             桌面构建产物（构建生成，不要手改）
├─ drizzle/             唯一的数据库迁移目录
│  ├─ migrations/       业务库（tenant）迁移，当前 35 个 .sql
│  ├─ control-migrations/  控制库迁移，当前 1 个 .sql
│  └─ expected-migration-resources.json
├─ scripts/             构建 / CI / 架构检查 / 维护脚本
│  ├─ arch/             架构基线脚本（archGraph · dbBaseline · migrationsBaseline ·
│  │                    buildApiContractBaseline · runPendingRegression · checkArchitecture）
│  ├─ ci/ · lib/
│  └─ test_*.py · e2e_*.mjs · backup*.mjs · restore*.mjs · verify_main.py …
├─ tests/               测试（按治理阶段组织）：arch001/ sync001/ diary001/ agent001/
│                       boot003d/ memory001/ search001/ stage4/ companion002/
├─ docs/                文档（业务/契约/交接/架构）
│  └─ architecture/     架构文档 + baseline/（机器基线）+ reports/ + decisions/ + archive/
├─ integrations/        Hob 原生插件等外部集成
├─ build-resources/ · public/ · ci/ · release/ · output/ · db/ · backups/
└─ package.json · tsconfig.json · tsconfig.core.json · vite.config.ts · drizzle.config.ts
   electron-builder.yml · Dockerfile · docker-compose.yml · .env.example
```

> 目录细节与"哪些是新抽出的模块"见 `docs/architecture/OVERVIEW.md` 与
> `docs/architecture/FINAL-AUDIT.md` §1（其中含"未按要求建立"的清单，请一并阅读）。

## 2. 三种运行模式的启动命令（命令均已核对存在）

| 模式 | 命令 | 实际做什么 | 端口 |
| --- | --- | --- | --- |
| 前端开发 | `npm run dev` | 执行 `vite`（热更新前端，不含后端） | Vite 默认（**未在仓库内固定**，以 Vite 输出为准） |
| Web（开发/自部署） | `npm run serve` | 执行 `tsx src/server/index.ts`，只跑 Fastify | 读 `PORT`（缺省 `3000`）、`HOST`（缺省 `127.0.0.1`） |
| Web（构建后） | `npm run start` | `npm run build && npm run serve` | 同上 |
| 桌面（开发运行） | `npm run dev:desktop` | `build:core` → `tsc -p desktop/tsconfig.json` → `electron .` | Core 子进程用**临时端口**（`port: 0`），由主进程握手取得 |
| 桌面（正式构建） | `npm run build:desktop` | 清理产物 → 前端 build → Core build → 桌面 tsc | — |
| 桌面（打安装包） | `npm run pack:desktop` | `build:desktop` → `electron-builder --win --x64` | — |

要点：

- **Web 模式不会、也不允许打开桌面 Vault**：`src/db/db.ts` 在非 desktop 运行时若发现目标目录有
  `vault.json`，直接拒绝启动（错误信息：`目标数据库属于一个受管桌面 Vault`）。
- `.env.local` **不会**被 `npm run serve` 自动读取（全仓无 dotenv / `--env-file`）。
  需要时显式带：`node --env-file=.env.local --import tsx src/server/index.ts`。
- 原生模块（`better-sqlite3`）升级 Electron 主版本前必须 `npm run rebuild:native`，并跑 `npm run test:boot003d`。

## 3. 数据存储在哪里

分两套，别搞混（都已在源码核对）：

**A. Web / 开发模式（默认，按 `src/db/dataPaths.ts` 计算）**

| 文件/目录 | 默认位置 | 内容 |
| --- | --- | --- |
| 业务库 | `<仓库根>/db/shinian.sqlite` | 念头/主题/尝试/经验/日程/日记/记忆… |
| 控制库 | `<仓库根>/db/control.sqlite` | 账号、会话（与业务数据物理分离） |
| 附件目录 | `<仓库根>/db/resources` | 资源与分片 |
| 主密钥文件 | `<仓库根>/db/master.key` | 仅 Web/开发模式；桌面模式用内存 KeyProvider |
| 停机备份 | `<仓库根>/backups` | 停机备份输出 |

可用 `SHINIAN_TENANT_DB`（或 `DATABASE_URL`）、`SHINIAN_CONTROL_DB`、`SHINIAN_RESOURCE_DIR`、
`SHINIAN_MASTER_KEY_FILE`、`SHINIAN_BACKUP_DIR` 覆盖。

**B. 桌面模式（Vault 目录，见 `desktop/vaultManager.ts` 的目录契约）**

```
<Vault>/.shinian/vault.json          身份与版本（formatVersion / schemaVersion / masterKeyFingerprint）
<Vault>/.shinian/control.sqlite      控制库
<Vault>/.shinian/tenant.sqlite       业务库
<Vault>/.shinian/attachments/        附件
<Vault>/.shinian/cache/              缓存
<Vault>/.shinian/backups/            停机备份
<Vault>/.shinian/locks/vault.lock    排他锁（写入授权）
```

默认 Vault 目录由 `desktop/appPaths.ts` 决定：打包态优先 `<安装目录>/data`（不可写则回退到系统
`userData/data`）；开发态用 `<userData>/data`。运行态（`app-config.json`、`keystore/`、`logs/`）
固定在 `<安装目录>/app-data` 或 `<userData>`，**与 Vault 互为兄弟目录，不嵌套**。

**业务代码访问数据的唯一合法方式**（见 `docs/architecture/DATABASE.md` §4）：

```ts
import { defaultTenant, runWithTenant } from './db/db';
runWithTenant(defaultTenant, () => { /* 这里才允许 sqlite.prepare(...) / db.select(...) */ });
```

没有租户上下文时 `currentTenant()` 会抛 `缺少租户数据库上下文` —— 这是**故意**的。

## 4. 如何新增数据库迁移（纪律很硬）

`drizzle/` 是**唯一**迁移目录，由 `src/db/db.ts#runMigrations()` 顺序回放。
执行器行为（已读源码，见 `DATABASE.md` §3）：按文件名字典序执行 `*.sql`；
用库内 `_migrations(name TEXT PRIMARY KEY, applied_at)` 记录已执行；
用 `--> statement-breakpoint` 切分语句；每个文件**一个事务**（`.immediate()`）；
文件首行可写 `-- rebuild: true` 声明"会重建表"（执行期间临时 `foreign_keys = OFF` 并在结束时做
`foreign_key_check`）。

步骤：

1. **先确认没有改已发布迁移**：`npm run test:arch001` 里的 `SI-01/02/03` 会用
   `docs/architecture/baseline/migrations.json` 的 sha256 逐文件比对，并强制"新迁移只能用更大的编号"。
   已发布迁移的内容 / 编号 / 文件名**一律不得修改**。
2. **新增一个更高编号的文件**：`drizzle/migrations/00NN_<your_change>.sql`。
   当前最大编号是 `0033`（`0033_sync_pending_refs.sql`），所以下一个是 `0034_...`。
   ⚠️ `0009` 前缀被 `0009_ask.sql` 与 `0009_sessions.sql` 共用（历史遗留，见
   `migrations.json#knownDuplicatePrefixes`）——**不要**再产生重复前缀。
3. **只写前向增量**（`CREATE TABLE IF NOT EXISTS` / `ALTER TABLE ... ADD COLUMN` / `CREATE TRIGGER`）。
   回放是纯前向的：没有 down 迁移。
4. **刷新迁移冻结基线**：`npm run arch:migrations`（= `node scripts/arch/migrationsBaseline.mjs`）。
   它重算每个迁移的 sha256 写入 `docs/architecture/baseline/migrations.json`。
   仅在**确实新增**迁移后跑；为了让测试变绿而跑它是禁止的。
5. **刷新结构基线**：`npm run arch:db`（= `node --import tsx scripts/arch/dbBaseline.mjs`）。
   它在系统临时目录里新建**合成库**、回放全部迁移、导出表/列/索引/外键/触发器与 Drizzle 漂移，
   写入 `docs/architecture/baseline/db-invariants.json`。**绝不碰真实数据**。
6. **跑闸门**：`npm run test:arch001`（含 `SI-05` 隐私/FTS/同步触发器、`SI-06` 迁移记录一致、
   `SI-07` Drizzle 漂移不得扩大、`SI-08` 同步白名单不得扩大）。
7. 如果新库需要新代码读取字段，同步改 `src/db/schema.ts`（Drizzle 声明），否则 `arch:db` 会把
   该列记为"库有、声明无"的漂移。

> 现状提醒（务必如实告知评审）：`arch:db` 当前实测是 **60 表 / 58 触发器 / 35 迁移**，
> 而 Drizzle 只声明 **22 表**，`schedule_blocks` 少 11 列、`experience_notes` 少 1 列。
> 这不是你的迁移写错了 —— 是**已知结构漂移**（`FINAL-AUDIT.md` §6 登记为 F-FU-5）。详见 `DATABASE.md` §6。

## 5. 如何新增一个同步实体（要动的地方是固定的 5 处）

同步白名单是**显式白名单**，不是"表存在就同步"。按顺序改：

1. `src/server/sync/protocol/entityTypes.ts`
   —— 在 `SYNC_ENTITY_TYPES` 加类型名，在 `UPSERT_ORDER` 给它一个落库序号（父实体在前），
   在 `SYNC_ENTITY_TABLES` 加 `实体 → 物理表名`。这个文件是**叶子**（零依赖），保持零依赖。
2. `src/server/syncEngineService.ts` 的 `TABLE_SPECS`
   —— 列白名单 + 主键/修订列/更新时间列。**敏感列必须排除**（令牌哈希、密文、会话 id 等，
   规则参照 `docs/architecture/baseline/db-invariants.json#sensitive`）。
3. `src/server/sync/entities/referencePolicy.ts`
   —— 该实体的**每个跨实体引用列**必须归类为 `required` / `deferred` / `local-only`。
   未登记的列按 `deferred`（不破坏数据）处理，但仍应显式登记，否则没人知道你判断过。
4. `drizzle/migrations/` —— 若需要墓碑/变更日志支持，参照 `0031_sync_engine.sql`；
   待补全引用表参照 `0033_sync_pending_refs.sql`。没有新表就不用加迁移。
5. `tests/arch001/scenarios/` —— 补 4 类用例：乱序到达、重复推送、删除墓碑、冲突。
   `tests/sync001/` 也应在需要时补。

闸门：`SI-08`（同步实体白名单不得扩大、敏感表绝不允许进同步）会在 `npm run test:arch001` 里拦住
"顺手加一个表"的改动。同步语义详见 `docs/architecture/SYNC.md`。

## 6. 如何运行可信测试

完整说明见 `docs/architecture/TESTING.md`。最短可信三连：

```bash
npm run typecheck:all      # client / desktop / core 三套类型检查
npm run test:unit          # 全部 Node 测试（历史基线 520 项；以你本机输出为准）
npm run check:architecture # 六条架构规则 AC-01…AC-06
```

`npm run test:unit` 已经把 10 个套件串起来（`memory001 → boot003d → diary → stage4 → search:fts →
companion:v2 → agent:mcp → sync → arch001 → arch001:pending`）。

### pending 红名单机制（最容易被误解的一环）

`tests/arch001/pending/` 放的是**已确认但尚未修复**的缺陷复现用例，它们**必须失败**。
`npm run test:arch001:pending`（= `node --import tsx scripts/arch/runPendingRegression.mjs`）
用 `tests/arch001/pending/expected-failures.json` 做**双向严格**比对：

| 情况 | 结果 |
| --- | --- |
| 出现**未登记**的新失败 | exit 1（禁止悄悄引入缺陷） |
| 登记过的用例**开始通过** | exit 1（强制把它移出 pending、升级为正式回归并更新清单） |
| 登记的用例既没通过也没失败（被删/改名） | exit 1 |
| 与清单完全一致 | exit 0 |

当前实测（本轮亲自执行）：

```
[arch:pending] 执行 1 个用例文件：失败 1 / 通过 0 / 清单登记 1
[arch:pending] 通过：已知缺陷集合与清单完全一致，未扩大、未偷偷修复。
[arch:pending] 当前红名单：
  · [P1 → ARCH-001G（schema 手术）] SC-04b 尝试引用的计划不在同步白名单内时，plan_id 不得被静默清空
```

> 注意：`docs/architecture/FINAL-AUDIT.md` §10 写的是"pending 红名单 2 项（SC-04b、SC-10）"，
> 但 `expected-failures.json` 现在只有 **1** 项（`SC-10` 已在 ARCH-001F 修复并移入
> `tests/arch001/scenarios/s10-standalone-schedule-export.test.ts`，见该文件的 `resolvedItems`）。
> **以 `expected-failures.json` 与命令输出为准**；文档与清单不一致时，先查清单。

### 测试隔离（不可破坏）

`SHINIAN_TEST_MODE=1` 时必须显式给出全部数据路径（`SHINIAN_TEST_ROOT` 等），否则
`src/db/dataPaths.ts` 抛 `TestIsolationError` 拒绝启动。测试**绝不**写真实 Vault / `db/` / `backups/`。

## 7. 提交前检查清单

```bash
npm run typecheck:all
npm run test:unit
npm run check:architecture
npm run test:arch001
npm run test:arch001:pending          # 必须与红名单完全一致（不是"全绿"）
npm run build:release-candidate       # 候选构建（含 Core 指纹校验）
npm run verify:core                   # Core 产物与源指纹一致性（期望 badSpecifiers: 0）
```

按需追加：

- 改了迁移 → 另加 `npm run arch:migrations`、`npm run arch:db`，并把两个基线文件的 diff 看一遍；
- 改了 API 注册 → `npm run arch:contract`（重新枚举真实注册的 `/api/*`，写
  `docs/architecture/baseline/api-contract.json`）；**不要手抄契约**；
- 改了依赖/新增模块 → `npm run arch:map`（仅在**确实**降债时刷新棘轮）；
- 改了桌面/锁/Core → 另加 `npm run test:boot003d`。

## 8. 禁止事项（会直接让闸门变红，或让仓库失去可信度）

1. **不得修改已发布迁移**的内容、编号、文件名（SI-01/02/03）。只能前向追加。
2. **不得削弱任何安全约束**：出站门禁 `assertOutboundGrant`、记忆授权 fail-closed、
   内部 AI 零正式写入权（L1 上限）、Vault 排他锁、Core 停机确认、隐私清洗触发器、
   同步墓碑与待补全引用的语义分离、主密钥保护与指纹校验、测试隔离门禁。
3. **不得删除或跳过 pending 用例**（`.skip` / `.only` / `test.todo`）、不得用
   `catch {}` 吞掉失败、不得写恒真断言（`assert.ok(true)`）。审计已实测这些当前均为 **0 处**，
   别做第一个。
4. **不得为了变绿而放宽断言**。审计记录过三处（`INDEPENDENT-AUDIT-001A-F.md` §三-2 / 补-4）：
   隐私触发器数量断言被放宽成 `>= 49`、工具数量断言是 `>= 14`、上帝文件棘轮被上调
   （棘轮里 `desktop/main.ts 3990`、`syncEngineService 1516` 至今仍是上调后的值）。
   其中前两处在当前工作副本已改成精确断言（`EXPECTED_TENANT_TRIGGER_COUNT` = 58、
   `tools.length === 17`），但**棘轮上调仍在**。别做第四个。
5. **不得为了让 `arch:db` 差异归零而改数据库**：正确方向是补 `src/db/schema.ts` 声明。
6. **不得提交 `output/` 之类的构建产物**，也不要把过程产物（`*.log`、`.home-states.json` 等）留在根目录。
7. **不得把未完成说成已完成**。本仓库最严重的历史问题就是这个（见 `FINAL-AUDIT.md` §13 与
   `INDEPENDENT-AUDIT-001A-F.md` §三-4）。写报告时，"未做/未验证"必须显式写出。

## 9. 命令核对结果（本轮亲自 `Select-String -Path package.json` 验证）

存在：`dev` `serve` `start` `build` `build:site` `dev:desktop` `build:desktop` `pack:desktop`
`build:core` `verify:core` `typecheck` `typecheck:desktop` `typecheck:core` `typecheck:all`
`test:unit` `test:arch001` `test:arch001:pending` `test:sync` `test:diary` `test:agent:mcp`
`test:boot003d` `test:memory001` `test:stage4` `test:search:fts` `test:companion:v2`
`check:architecture` `arch:map` `arch:check` `arch:db` `arch:migrations` `arch:contract`
`build:release-candidate` `rebuild:native` `seed` `backup` `backup:all` `restore` `verify`

**不存在**（容易误用，已核对）：

| 不存在的命令 | 说明 |
| --- | --- |
| `npm test` | 仓库没有默认 `test` 脚本，只有 `test:*` 系列 |
| `npm run lint` | 仓库没有 lint 脚本（也没有 ESLint 配置被发现） |
| `npm run backup:offline` | `ARCH-001F.md` §5.2 提到过它，但 `package.json` 里没有；实际是 `backup` / `backup:all` / `restore` |
| `npm run restore:full` | 不存在；恢复走 `npm run restore` |

## 10. 本文未验证的内容

| 项 | 原因 |
| --- | --- |
| 各 Node 主版本是否都能跑通 | `package.json` 无 `engines`；只在 `node v24.14.1` 上核对过命令与源码 |
| Vite dev server 的实际端口 | `vite.config.ts` 未在本轮逐字核对，未启动 dev server |
| 桌面端真实 Electron 启动 / 打包安装 | 无 Electron 运行环境（`FINAL-AUDIT.md` §9/§11 同样登记为未验证） |
| 视觉回归 | 仓库仅有 `puppeteer-core`，无自带浏览器 |
| 多设备真实同步 | 只有合成 harness，未跨真机 |
