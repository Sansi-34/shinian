# 数据库与迁移（DATABASE）

> 一句话：**SQLite 文件是本机唯一事实来源**；代码只通过 `src/db/**` 打开它；结构变更只通过
> `drizzle/` 的**前向迁移**；隐私清洗下沉到**触发器**，不依赖任何读路径。
>
> 本文所有路径、表数、触发器数、迁移数均在当前工作副本核对（`2026-12-14`）。
> 数据来源优先级：`npm run arch:db` 生成的 `docs/architecture/baseline/db-invariants.json`
> ＞ 源码 ＞ 阶段报告正文。凡两者冲突的地方，本文以**基线 JSON + 源码**为准并显式指出冲突。

---

## 1. 数据文件在哪里、各自干什么

### 1.1 Web / 开发模式（按 `src/db/dataPaths.ts#resolveDataPaths` 计算）

| 路径（默认） | 对应 env 覆盖 | 用途 |
| --- | --- | --- |
| `<仓库根>/db/shinian.sqlite` | `SHINIAN_TENANT_DB` 或 `DATABASE_URL` | **业务库**（tenant）：念头/尝试/主题/经验/日程/日记/记忆/资源… |
| `<仓库根>/db/control.sqlite` | `SHINIAN_CONTROL_DB` | **控制库**：账号、会话。与业务数据**物理分离** |
| `<仓库根>/db/resources` | `SHINIAN_RESOURCE_DIR` | 附件/资源目录 |
| `<仓库根>/db/master.key` | `SHINIAN_MASTER_KEY_FILE` | 主密钥文件（仅 Web/开发模式） |
| `<仓库根>/backups` | `SHINIAN_BACKUP_DIR` | 停机备份输出 |

### 1.2 桌面模式（Vault 目录契约，`desktop/vaultManager.ts#vaultPathsFor`）

```
<Vault>/.shinian/vault.json       身份/版本/主密钥指纹（不含密钥本身）
<Vault>/.shinian/control.sqlite   控制库
<Vault>/.shinian/tenant.sqlite    业务库
<Vault>/.shinian/attachments/     附件
<Vault>/.shinian/cache/           缓存
<Vault>/.shinian/backups/         停机备份
<Vault>/.shinian/locks/vault.lock 排他锁（写入授权，见 RUNTIME.md）
```

桌面模式下主密钥**不落明文**：由 Electron 主进程经私有 IPC 注入内存 `KeyProvider`
（`src/core/desktopCoreEntry.ts` 重建，`createApp()` 在 desktop 模式缺 KeyProvider 时**构造期 fail closed**）。

### 1.3 路径守卫（在任何副作用之前）

`resolveDataPaths()` 是**唯一一次**解析与校验：

- 非测试模式：按 env + 仓库根解析成确定绝对路径，并**回写** `process.env`（防止子进程读到未规范化值）；
- 测试模式（设了 `SHINIAN_TEST_ROOT`）：必须**显式**给出 control/tenant/resource/masterKey/backup 全部路径，
  且经 `realpath` 校验、不得指向仓库 `db/`、`backups/`、文件系统根 —— 否则抛 `TestIsolationError`；
- 拒绝 `:memory:` / `file:` 伪路径、含前后空白、控制字符、Windows 驱动器相对路径与设备前缀路径。

`db.ts` 的模块加载期**只做这件事**，"打开数据库"是惰性的（`initDatabase()` 或首次访问核心导出时）。

### 1.4 两个入口不得互相踩

`initDatabase()` 里有一条硬门禁：**非 desktop 运行时，若目标目录存在 `vault.json`，直接拒绝启动**
（`Web / CLI 模式不得直接写入受管桌面 Vault`）。反向也成立：desktop 模式在开库前跑
`assertOpenableBeforeWrite()`（`src/db/openGuard.ts`），资源不完整 / `vault.json` 版本不支持 /
迁移历史未知 / 有升级待应用 / 主密钥指纹不符 → **在任何 SQLite 写入之前**拒绝。

---

## 2. 控制库 vs 业务库

| | 控制库 | 业务库（租户库） |
| --- | --- | --- |
| 文件 | `control.sqlite` | `tenant.sqlite` / `shinian.sqlite` |
| 迁移目录 | `drizzle/control-migrations/`（当前 **1** 个 .sql） | `drizzle/migrations/`（当前 **35** 个 .sql） |
| 迁移记录 | 自己的 `_migrations` 表 | 自己的 `_migrations` 表 |
| 内容 | 账号、会话 | 全部业务实体 |
| 导出/同步 | **绝不**导出/同步（`sessions.id` 即会话令牌明文，见 `db-invariants.json#sensitive`） | 按白名单同步（见 `SYNC.md`） |

两个库共用同一个迁移执行器（`runMigrations()`），但各自持有独立的 `_migrations`。

---

## 3. 迁移怎么新增、怎么回放

### 3.1 执行器行为（`src/db/db.ts#runMigrations`，逐条）

1. 目录不存在 → **静默返回**（因此 `initDatabase()` 会先显式校验两个迁移目录存在，否则 fail closed，
   避免"以 0 迁移建库"）。
2. `CREATE TABLE IF NOT EXISTS _migrations(name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)`。
3. 取目录下 `*.sql`，**按文件名字典序**排序（不是按语义版本）。
4. 桌面模式额外闸门：`getRuntimeMode() === 'desktop' && !allowPendingMigrations` 时，若库已有迁移记录
   且存在未应用文件 → **拒绝启动**。即桌面**禁止无停机快照的静默升级**；只有桌面壳完成升级前快照并
   显式下发 `allowPendingMigrations: true` 才允许。全新库（appliedCount === 0）不受影响。
5. 每个文件按 `--> statement-breakpoint` 切分语句；若首行声明 `-- rebuild: true`
   （或文件名是历史写法 `0016_practice.sql`），执行期间 `foreign_keys = OFF`，结束后 `foreign_key_check`，
   非空则整文件失败。
6. 每个文件在**一个事务**里执行（`transaction(...).immediate()`），成功后写 `_migrations`。
   中途失败 → 整个文件回滚，不会留下"半应用"状态。

### 3.2 新增迁移的纪律

- **只前向追加**，编号必须更大（当前最大 `0033`）。
- **不得修改/删除/重编号已发布迁移**：`tests/arch001/safetyInvariants.test.ts` 的 `SI-01/02/03` 用
  `docs/architecture/baseline/migrations.json` 里的 sha256 逐文件比对。
- `0009` 前缀被 `0009_ask.sql` 与 `0009_sessions.sql` 共用 —— 已在
  `migrations.json#knownDuplicatePrefixes` 中登记为冻结的历史事实（执行器字典序仍确定），
  **禁止再新增同前缀迁移**。

### 3.3 三个架构命令分别干什么（都用合成库/合成数据，不碰真实数据）

| 命令 | 脚本 | 作用 | 产物 |
| --- | --- | --- | --- |
| `npm run arch:db` | `scripts/arch/dbBaseline.mjs`（`node --import tsx`） | 在系统临时目录新建控制库+业务库，**回放全部迁移**，冻结表/列/索引/外键/触发器、`_migrations` 真实记录、Drizzle 声明漂移、同步白名单、导出面、敏感列排除规则 | `docs/architecture/baseline/db-invariants.json` |
| `npm run arch:migrations` | `scripts/arch/migrationsBaseline.mjs` | 把当前已发布迁移的**内容**冻结成 sha256 清单，并记录生成时 commit | `docs/architecture/baseline/migrations.json` |
| `npm run arch:contract` | `scripts/arch/buildApiContractBaseline.mjs` | **真装配**枚举已注册的 `/api/*` 操作（非手抄），统计 typed / legacy-untyped | `docs/architecture/baseline/api-contract.json` |

基线是**可执行断言的输入**，不是文档：`arch:db` / `arch:contract` 的差异会被 `test:arch001`
（`SI-05`…`SI-09`、`AG-*`）直接判红。**禁止为了让测试变绿而刷新基线**；
荆棘规则见 `docs/architecture/README.md` §四。

---

## 4. 租户上下文规则（不可绕过）

```ts
import { runWithTenant, defaultTenant, currentTenant, enterTenant } from './db/db';
```

| API | 语义 |
| --- | --- |
| `runWithTenant(conn, fn)` | 在指定租户库的 `AsyncLocalStorage` 上下文里**同步**执行（启动期任务、脚本、停机清理用） |
| `enterTenant(conn)` | 把**当前**异步上下文绑定到租户库（Fastify 请求钩子用） |
| `currentTenant()` | 取当前上下文；**没有就抛** `缺少租户数据库上下文：业务数据访问必须发生在已认证的请求内。` |
| `defaultTenant` | 默认（唯一）租户库的惰性代理连接 |

关键机制：

- `sqlite` / `db` 是 **Proxy + 惰性**：真正取连接/建 drizzle 实例发生在**首次访问**，
  且一定作用在 `currentTenant()` 上。所以"忘了包 `runWithTenant`"不会静默落到别的库，
  而是**立刻抛错**。
- 打开前的路径解析与校验在模块加载期完成（无副作用），开库是惰性的 —— 这样 Core 可以
  "先拿配置、再开库"，也能在桌面退出时干净回收。
- `closeAllDatabases()` 之后进入**封印态**（`sealed = true`）：任何惰性访问、`openTenant()` 都抛错，
  必须显式 `initDatabase(带路径的 options)` 才能重开。目的：堵死
  "关掉了 Vault 却悄悄打开仓库默认库"这条 P0 级路径。
- 若已初始化且传入**不同**路径 → 抛错，必须先 `closeAllDatabases()`，避免同进程同时写两份数据。

**结论（写进代码评审标准）**：业务数据访问必须在 `runWithTenant(defaultTenant, fn)` 内；
新增的 service 不要自己"临时开一个连接"。

---

## 5. WAL 与停机 checkpoint

- 打开连接（`openDatabase()`）固定三件事：`foreign_keys = ON`、`journal_mode = WAL`、
  `busy_timeout = 5000`（可由 `busyTimeoutMs` 覆盖；缺省 0 会让备份/停机检查点与写事务相撞时
  立刻 `SQLITE_BUSY`）。
- 停机时必须**先 `PRAGMA wal_checkpoint(TRUNCATE)` 再 `close()`**，且**检查返回值**：
  `src/db/walCheckpoint.ts#judgeWalCheckpointResult` 只在 `busy === 0` 时判 `ok`；
  `busy !== 0`、返回值缺失/无法解析一律 `failed`（原因码 `wal_busy` / `wal_result_missing` /
  `wal_result_unparsed` / `wal_row_unparsed` / `wal_busy_unparsed`）。
- `closeAllDatabases()` 返回 `DatabaseCloseReport`：逐库 `{ label, walCheckpoint, close, error }`
  + 汇总 `dbClose` / `walCheckpoint`。**任何库 checkpoint 失败都不会被 close 成功掩盖**。
  没有已打开库时两者都是 `not-initialized`（不是 `ok`）。
- 该报告会出现在桌面 Core 的 `shinian:core:stopped` 回执里（`graceful` 只在 `dbClose === 'ok'` 时为 true）。
  这条链路是"不得把进程退出等同于数据库正常停机"的实现（见 `RUNTIME.md` §4）。

---

## 6. 隐私清洗触发器家族（当前 **58** 个触发器）

`db-invariants.json#tenant.triggers` 实测 58 个，按职责分 8 族：

| 族 | 数量 | 做了什么 |
| --- | --- | --- |
| `sync_log_{table}_{ins,upd,del}` | 24（8 表 × 3） | 把 captures / topics / topic_members / experience_notes / attempts / schedule_blocks / growth_diaries / memories 的变更写入 `sync_changelog`（同步引擎的唯一变更源） |
| `fts_cleanup_on_*` | 10 | 删除实体时同步摘除 FTS 索引行（0029） |
| `fts_drop_on_diary_body_cleared` | 1 | **正文从非空变空**时摘除该日记的 FTS 行（0032）——否则已清空内容仍能被搜出来 |
| `derived_scrub_revisions_on_*` | 8 | 删除源实体时，清洗**派生副本**里的摘录快照（0032） |
| `scrub_diary_sources_on_*` | 8 | 删除源实体时，清洗 `growth_diary_sources` 的来源行（0028） |
| `cleanup_workspace_sources_*` | 5 | 删除工作空间节点时清理来源引用 |
| `cleanup_resource_relations` | 1 | 删除资源时清理关系 |
| `detach_plans_from_deleted_topic` | 1 | 主题删除时把计划与主题解绑 |

### 6.1 0032 为什么要下沉到触发器（关键设计）

背景（`drizzle/migrations/0032_diary_derived_privacy_scrub.sql` 文件头，实测）：

- 0028 的洗清只覆盖 `growth_diary_sources`（来源行本身）；
- 但日记还有**两类派生副本**保存了来源摘录：
  1. `growth_diaries.ai_draft_json` 里的 `sourceRefs[].excerptSnapshot`；
  2. `growth_diary_revisions.sources_json` 的每一版快照。
- 这两处的清洗此前只在"用户再次打开日记"时由 `diaryService` 重算触发 ⇒
  **删除来源后只要不再打开日记，摘录就会一直留在库里，并随导出/同步扩散**。

0032 的做法（8 个 `derived_scrub_*` 触发器，覆盖 captures / experience_notes / attempts / topics /
resources / memories / schedule_blocks / stage_reviews）：

1. 把匹配的 `sources_json` 条目的 `excerptSnapshot` 置空、`title` 改为「原始来源已删除」、
   `href` 置空、`sourceStatus` 置 `deleted`；
2. 把 `ai_draft_json` 的摘要/要点/不确定项清空并标记 `invalidated: true` + 原因；
3. 只清 `origin = 'ai_draft' AND status = 'draft_generated'` 的**未确认草稿正文**；
4. **绝不改动**用户已确认正文与手写反思（`user_reflection`）。

同一事务内完成 ⇒ 不依赖任何读路径，导出/同步也拿不到已删内容的残留。
回归：`tests/arch001/scenarios/b2-deleted-source-privacy.test.ts`；升级路径（对遗留数据也生效）
由 `INDEPENDENT-AUDIT-001A-F.md` 补-2 实测记录。

> ⚠️ 关于"触发器数量断言被弱化"这件事（状态会变，请自己核对）：
>
> - **审计结论（`INDEPENDENT-AUDIT-001A-F.md` §三-2 / 补-4，2026-12-14）**：
>   `safetyInvariants.test.ts` 曾把精确断言改成 `assert.ok(triggers.length >= 49)`，
>   而基线 JSON 可由 `npm run arch:db` 自动重生成 ⇒ "删几个触发器 + 重生成基线"不会被拦。
>   登记为 **NEW-P0-2（P0，已放宽未回退）**。
> - **当前工作副本实测（`2026-12-14 15:06`）**：该断言已被改成**更严**的形态 ——
>   `SI-05a` 断言 `dbBaseline.tenant.triggers.length === EXPECTED_TENANT_TRIGGER_COUNT`（精确 58）
>   且逐名比对基线/真实库、并把"真实库有而基线未登记"也判红；注释里明确写了
>   "不得把断言放宽回 `>=` 形式"。
> - **但**：这次收紧属于**未提交的工作区改动**，本轮**未运行** `npm run test:arch001` 验证它真能拦住，
>   也未经过独立审计。⇒ 本文既不说"仍是 `>=49`"，也不说"回退已完成"。
>
> 自证命令：`Select-String -Path tests/arch001/safetyInvariants.test.ts -Pattern 'EXPECTED_TENANT_TRIGGER_COUNT'`
> 与 `npm run test:arch001`。

---

## 7. FTS5 现状（不许当成"已完成"）

- 索引表：`search_fts_index`（FTS5 虚表）+ `search_fts_docs` + FTS5 内部表
  `search_fts_index_{config,content,data,docsize,idx}`（`db-invariants.json#ftsTables` 共 7 项）。
- 删除清理由 10 个 `fts_cleanup_on_*` + 1 个 `fts_drop_on_diary_body_cleared` 触发器保证。
- **缺陷（未修复）**：`applyClientPush()` 在成功应用后调用的是**全量重建**
  （`syncEngineService.ts` 中 `if (applied > 0) { try { rebuildFtsIndex(); } catch { /* 吞掉 */ } }`）。
  两个后果：① 一次推送几十条也要重建全表；② `catch {}` 把异常完全吞掉，索引可能与数据不一致
  且无人知晓。"按受影响文档键增量维护"**本轮未实现**（ARCH-001F 自述，FINAL-AUDIT 登记为 F-FU-4）。
- 大库 FTS 全量重建的**实际耗时未做基准测试**（`FINAL-AUDIT.md` §11 未验证项 5）。

---

## 8. 已知结构漂移（审计已确认的事实，如实写出）

`npm run arch:db` 实测（`db-invariants.json`，2026-12-14 基线）：

```
tenant : 60 表 / 58 触发器 / 35 迁移
Drizzle 声明 22 表；mismatches 2 处
```

### 8.1 Drizzle 只声明 22/60 表

`src/db/schema.ts` 里 `sqliteTable(...)` 共 **22** 个：
`accounts, sessions, captures, attempts, attempt_references, capture_links, mutation_receipts,
ai_settings, ai_generations, stage_reviews, record_queries, schedule_blocks, research_runs,
research_sources, github_settings, source_links, experience_notes, experience_sources,
experience_attempts, topics, topic_members, ai_assist_logs`

未声明表：`db-invariants.json#drizzleDiff.undeclaredTables` 列出 **38** 项，其中包含执行器自有的
`_migrations`；剔除它是 **37** 个业务/系统表 —— 与 `FINAL-AUDIT.md` §6 与 `ARCH-001F.md` §3.1 写的
"37 个"数量吻合。**两份报告原始的统计口径未验证**（是否也剔除了 `_migrations`，只能从数字反推）。

### 8.2 两处列级漂移

| 表 | 库里有、Drizzle 未声明 |
| --- | --- |
| `experience_notes` | `verification_status`（1 列） |
| `schedule_blocks` | `all_day, category, description, location, plan_id, plan_step_id, protected, recurrence_json, source, title, topic_id`（**11 列**） |

这 11 列正是"独立日程"的标题/描述/分类/全天/地点/重复/保护/主题/计划字段 —— 也就是说
**同步与导出的日程实体在 Drizzle 层是"残缺声明"的。** 后果：任何走 Drizzle 的查询都看不到这些列，
只能用原生 SQL。

**正确修法**：补 `src/db/schema.ts` 的声明（库结构已经是对的，所以**不需要**新迁移），
然后让 `npm run arch:db` 的差异归零。登记为 `F-FU-5`（P1），**尚未修复**。

### 8.3 设计矛盾：参与同步的表对本地专属表设硬外键（SC-04b，未修复）

```
attempts(plan_id, plan_revision) REFERENCES plan_versions(plan_id, revision)
```

- `plan_versions` **不参与跨端同步**（本地专属）；
- 跨设备到达的 `attempt` 在本地无法满足该外键 → 只能二选一：把 `plan_id` 置 NULL（静默丢归属）
  或写入失败；
- 唯一正确修法是重建 `attempts` 去掉该复合外键，但 `DROP TABLE attempts` 会被视图
  `workspace_node_topics` 阻塞（`error in view workspace_node_topics: no such table: main.attempts`），
  必须先重建依赖视图 —— 属于独立的高风险 schema 手术，**本轮未做**。

这就是 pending 红名单里唯一一项（`tests/arch001/pending/scenarios/s04-sync-foreign-key-order.test.ts`，
`expected-failures.json` 的 `SC-04b`，严重度 P1，计划阶段 ARCH-001G）。

### 8.4 其它已量化但未修的结构事实

| 事实 | 影响 |
| --- | --- |
| `0009` 前缀重复（`0009_ask.sql` / `0009_sessions.sql`） | 执行顺序靠字典序确定；不得再新增同前缀 |
| `plan_steps` **没有独立表**（是 `plans` 内的 JSON 结构） | 任何"查 plan_steps 存在性"的代码会抛 `no such table`；`plan_step_id` 因此必须归 `local-only` |
| `attempts` 被视图 `workspace_node_topics` 依赖 | 表重建必须先处理视图（见 8.3） |
| `sync_pending_refs` 为 0033 新增 | 与"删除墓碑"语义分离：墓碑实际是 **`sync_changelog` 里 `op='delete'` 的行**（0031 的 `sync_log_*_del` 触发器写入），见 `SYNC.md` §5 |
| ⚠️ `sync_tombstones` **不是真实表** | 全仓检索只在 `0033_sync_pending_refs.sql` 的注释与 `SYNC.md` §5 出现；`0031` 实际建的是 `sync_apply_guard` / `sync_changelog` / `sync_remote_state` / `sync_conflicts`（`db-invariants.json#syncTables` 亦无 `sync_tombstones`）。读文档时不要去找这张表 |

### 8.5 敏感列排除（导出/同步的硬规则）

`db-invariants.json#sensitive` 记录"绝不出现载荷或导出里"的表/列，例如：

| 表 | 列 | 理由 |
| --- | --- | --- |
| `sessions` | `id` | 本身就是 Cookie 里的会话令牌（未加密未哈希） |
| `accounts` | `username` | 本地单用户身份，导出/同步都不需要 |
| `ai_settings` | `api_key_ciphertext` / `api_key_fingerprint` | 依赖主密钥，跨设备无意义 |
| `github_settings` | `token_ciphertext` / `token_fingerprint` | 同上 |
| `agent_api_tokens` | `token_hash` / `token_prefix` | 只用于鉴权与识别 |
| `sync_remote_state` | `token_cipher` | 设备本地状态 |

新增同步实体或导出字段时，`SI-08` / `SI-09` 会强制显式评审（白名单不得扩大、导出缺口不得扩大）。

---

## 9. 常用排查

```powershell
# 看当前业务库有哪些表/触发器（只读，勿对真实库跑破坏性命令）
Select-String -Path docs/architecture/baseline/db-invariants.json -Pattern 'schedule_blocks'

# 重新生成结构基线（合成库，安全）
npm run arch:db

# 已发布迁移是否被改动（sha256 比对，红=被改过）
npm run test:arch001
```

---

## 10. 本文未验证的内容

| 项 | 原因 |
| --- | --- |
| 真实用户库的**升级耗时**与磁盘占用 | 未在填充库上做基准；仅 `INDEPENDENT-AUDIT-001A-F.md` 补-1 记录了 0031→0033 升级后数据保留为 true |
| 大库 FTS 全量重建耗时 | 同上，`FINAL-AUDIT.md` §11 已列为未验证 |
| 37 / 38 两个"未声明表"口径的报告侧算法 | 只能从数字反推（差 1 = `_migrations`），报告原始统计脚本未核对 |
| 58 个触发器在**真实 Electron 打包产物**中的回放 | 无 Electron 运行环境；仅在合成库（`arch:db`）与测试 harness 中回放过 |
| `openGuard.ts`（991 行）每条拒绝分支的逐条覆盖 | 本轮只核对了它在 `initDatabase()` 中的调用点与失败语义，未逐分支验证 |
