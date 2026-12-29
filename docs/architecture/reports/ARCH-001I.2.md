# SHINIAN-ARCH-001I.2 · 离线多步实践状态变更双向同步阻塞修复与人工恢复交付报告

> 范围：针对 `ARCH-001I.1.1` 验收后进入的 `ARCH-001I.2` 阶段，解决实践记录离线经历多步合法状态转换（如 `done v1 → todo v2 → in_progress v3`）在同步日志折叠后引发的 Push/Pull 双向阻塞、超 `LIMIT 500/200` 队头阻塞、跨页错位与用户不可恢复问题。
>
> 硬边界：保留所有既有未提交成果（起点候选树 `54a4a531297dc461fc9183be9c42ad0048a543d5`，`HEAD 498d53e7f2a9de0d49d9e319a932e7871ba935bb`）；未执行 `git commit` / `push` / `reset` / `checkout` / `clean`；未触碰真实用户库、真实 Vault、真实密钥或真实暂存区；未修改任何已发布迁移（`0000`–`0036`）或 `docs/architecture/baseline/**`；未放宽五态状态机、未绕过 SQLite 守卫、未扩大 Push `500` / Pull `200` 上限、未修改 `tests/sync001/syncEngine.test.ts` 的 `S06` 断言；未执行 `pack:desktop`。
>
> **冻结原则**：本报告定稿落盘后即使用隔离临时索引冻结最终候选树；最终候选树号、全量门禁原始日志与两轮独立复测原始输出统一存放于树外目录 `output/arch-001i2/`（已加入 `.gitignore`，避免自引用循环）。

---

## 1. 三类同步状态口径（严格区分）

本实现与设置面板、API 响应、测试与报告均严格区分以下三类状态，**绝不把“其余普通记录已送达”混写成“问题记录已同步”**：

| 状态类别 | `lastSyncStatus` / 返回形态 | 准确语义 | 游标与基线行为 |
| --- | --- | --- | --- |
| **已同步** | `ok`（`quarantinedCount === 0` 且无新冲突） | 本轮拉取与推送的全部实体均获对端确认落盘或内容完全一致收敛。 | 双游标推进，有明确逐项证据的实体结算 `acked` 基线。 |
| **已保全待处理** | `attention`（有待处理隔离项）或 `conflict`（本轮有并发冲突） | 其余无依赖合法记录已正常同步送达；受影响的折叠多步状态变更已完整保全双端原状态并持久化写入 `sync_quarantine_items` 等待人类所有者决策（即便后续无新变更重复同步，只要隔离队列非空仍诚实维持 `attention`，绝不冲刷为 `ok`）。 | 双游标可安全越过已持久化且可恢复的隔离项以解除队头阻塞；**被隔离项绝不写入 `acked` 基线**，后续 Pull 仍视其为未确认本地修改。 |
| **失败未推进** | `error`（`runSyncNow().ok === false`） | 命中终态复活、父归档、非法格式/枚举、单步非法直跳、必填父依赖未满足、旧服务端无证据回包、或本地隔离/副本/冲突/游标写故障。 | 整页/整批事务回滚（0 孤立隔离/副本/冲突、`sync_apply_guard.active = 0`），**对应游标严禁越过故障或无证据实体**。 |

---

## 2. 改动文件清单（ARCH-001I.2 增量）

### 2.1 数据库迁移与权威清单链

| 路径 | 变更摘要 |
| --- | --- |
| `drizzle/migrations/0037_sync_quarantine.sql` | **新增**本机专属隔离队列元数据表 `sync_quarantine_items` 及 2 个索引（`UNIQUE(server_url, direction, entity_type, entity_id)`）。纯 LF，**0 新增触发器**（租户触发器总数精确保持 58），**绝不加入 `SYNC_ENTITY_TYPES` 白名单**，不修改 `src/db/schema.ts` 声明表数（保持 22）。 |
| `docs/architecture/approved-migrations.json` | 登记 `0037_sync_quarantine.sql` 的审核记录与 SHA-256 哈希（纯 LF）。 |
| `drizzle/expected-migration-resources.json` | 经 `node scripts/ci/write-expected-migration-resources.mjs` 自动派生更新（tenant=43，control=1）。 |
| `tests/arch001/migrationFidelity.test.ts` | 同步已审核迁移 SQL 计数（39 → 40）与未审核探针编号（`0037` → `0038`）。 |

### 2.2 核心策略、持久化与同步引擎（严守分层与架构门禁）

| 路径 | 变更摘要 |
| --- | --- |
| `src/core/syncQuarantinePolicy.ts` | **新增**零 DB 依赖纯策略模块：定义 Pull/Push 折叠状态转换精确分类（仅隔离可恢复的 `done → in_progress/interrupted` 且满足版本差 ≥ 2 与多步日志条件；终态 `cancelled`、父归档、枚举非法、单步非法直跳一律硬阻断）、Push 逐项核对 `reconcilePushBatchResponse`（含旧端缺 `itemResults` 严格数学证明与无证据拒绝）、连续安全推送游标 `computeSafePushedCursor`、B2 隐私清洗拒绝规则与保全副本构造器。 |
| `src/db/syncQuarantine.ts` | **新增** `sync_quarantine_items` 持久化仓储：按 `(server_url, direction, entity_type, entity_id)` 幂等 upsert/去重、进度更新、自动/人工收敛关闭、目标清理、公开视图映射及 B2 隐私红线硬拦截（拒绝写入已清洗或未确认纯 AI 日记草稿）。 |
| `src/db/syncBaselines.ts` | 升级 `collectPushBatch` 为单一致性 SQLite 事务快照：同步记录每项 `windowSeq`、`coveredSeq`、`dirtyLogCount` 并跳过同版本已隔离实体（新编辑/删除自动放行重评）；升级 `findDirtyChildAttemptsForCapture` 识别被隔离的未推脏子实践；拆出 `applyPullPageInGuard` 至 `src/db/syncPullApply.ts` 保持行数远低于 1000 行红线。 |
| `src/db/syncPullApply.ts` | **新增** Pull 单页 `guard=1` 协调器（从 `syncBaselines.ts` 抽离）：将 `open` 的 Push 隔离记录纳入 `effectiveDirty`（确保本地游标越过后 Pull 遇旧回声不覆盖、遇远端并发保全副本、遇远端删/父删级联子实践先保全副本）；对可恢复折叠转换精准隔离并去重（支持 200/201 跨页幂等）；对终态复活（保留 S06）、父归档、非法枚举、单步非法直跳与必填父依赖未满足原样抛错整页回滚。 |
| `src/db/syncPushCommit.ts` | 升级 Push 单事务双段原子提交：支持同批 `conflicts + acked + quarantined + blockingRejections` 统一落盘，绝不因 `rejected` 丢弃同批 `conflicts`；被隔离项仅清 `pending_push` 绝不写 `acked` 基线；同批有证据确认的新编辑或删除自动关闭旧隔离；统一 `formatSyncSummary` 严格输出 `ok` / `attention` / `conflict`。 |
| `src/db/syncPushRunner.ts` | **新增** Push 分页执行器（db 层，零反向依赖 server）：严格保持 `LIMIT 500`、按阶段二开始前拍定的 `pushTargetSeq` 分页、绝不跨 HTTP 持写事务、逐项核对回包后交由单事务原子提交并在本地写失败回滚时仅清理明确冲突/拒绝项的无效在途凭证。 |
| `src/db/syncQuarantineRecovery.ts` | **新增** 人工隔离恢复执行器（db 层，回调注入零反向依赖 server）：实现 `preserve_copy`、`revalidate_retry`、`apply_via_two_step`、`adopt_remote`、`keep_local_preserve_remote` 五类动作；执行前强制重验本地与远端双方实时版本与哈希（版本漂移一律 409 拒绝绝不抹掉并发新编辑）；全部 `attempts.state` 写入严守 `attemptWrites.ts` 与五态状态机（两步恢复经标准 `done → todo → targetState` 路径）。 |
| `src/server/sync/apply/assertSyncRow.ts` | 为 `SyncRowRejection` 扩展可选诊断字段 `transitionCode`、`remoteState`、`remoteRevision`（纯向后兼容增补）。 |
| `src/server/syncEngineService.ts` | `pullSyncChanges` 单事务快照附带每条变更实际覆盖源序号 `coveredSeq`；`applyClientPush` 返回逐项 `itemResults` 与拒绝诊断字段；`runSyncNow` 接入 Pull 隔离提交与 `runSyncPushPages`；`getSyncRemoteConfigView` 暴露 `quarantinedCount` 与 `quarantinedItems`；切换目标或 `resetCursors` 时按目标清理陈旧隔离元数据且绝不删保全副本；导出 `executeSyncQuarantineAction`（使用独立 `remote-sync` 出站能力）。 |
| `src/server/syncRoutes.ts` | 新增 `POST /api/settings/sync/quarantine/:id/action`（仅限 `requireHumanOwner`，Zod strict 校验动作及双方预期版本/哈希，拒绝未登录与 Agent Token 返回 401）。 |

### 2.3 客户端类型、API 与同步设置界面

| 路径 | 变更摘要 |
| --- | --- |
| `src/client/types.ts` | 新增 `SyncQuarantineAction`、`SyncQuarantineItem`、`SyncQuarantineActionResult`，扩展 `SyncRemoteConfigView`（含 `attention` 状态、`quarantinedCount`、`quarantinedItems`）。 |
| `src/client/api.ts` | 新增 `actOnSyncQuarantine(id, input)` 调用 `POST /api/settings/sync/quarantine/:id/action`。 |
| `src/client/v2/settings/SyncSettingsSection.tsx` | 区分显示 `ok` / `attention` / `conflict` / `error` 状态徽章；新增「待人工处理的同步隔离记录」卡片，展示待处理数、对象、方向、原因码与中文说明、本机与云端双方状态与版本、上次处理结果、保全副本跳转链接与安全动作按钮，每次请求透传双方预期版本与内容指纹。 |

### 2.4 自动化回归与树外证据隔离

| 路径 | 变更摘要 |
| --- | --- |
| `tests/arch001/scenarios/h-risk-review.test.ts` | 将 `R1-Push`、`R1-Pull` 从“固化游标卡死”升级为正向断言（保留原操作、原文与不非法直跳断言，新增隔离写失败不可越过、超 500 解除队头阻塞、同页兄弟与反向推送畅通及重开库保留断言）。 |
| `tests/arch001/scenarios/i1-sync-echo-protection.test.ts` | 将 `I1-03` 与 `I1-04`（`two-step` 分支）升级为正向断言（保留不追平/追平对照、防旧回声覆盖、单步对照与绝不非法直跳，新增隔离写失败不可越过、不污染 `acked` 基线与重开库保留断言）。 |
| `tests/arch001/scenarios/i2-offline-multistep-quarantine.test.ts` | **新增** `I2-01` ~ `I2-08`：完整覆盖 `repro-i2.mjs` 全部 8 个基线场景及隔离持久化、重开库、基线未污染与无非法直跳校验（先红后绿）。 |
| `tests/arch001/scenarios/i2-atomicity-compat-boundaries.test.ts` | **新增** `I2-09` ~ `I2-11`：同批 `applied + conflicts + rejected` 混合核对与丢包重推、四路混合第二副本/冲突表/游标写故障原子回滚（含独立只读连接核验与重开恢复）、FTS 失败可查与后续修复、旧端缺字段兼容与无证据回包拒绝。 |
| `tests/arch001/scenarios/i2-guards-crosspage-matrix.test.ts` | **新增** `I2-12` ~ `I2-13`：硬保护边界（终态 `cancelled` 复活、父归档、非法枚举、单步非法直跳、必填父依赖未满足）与跨页矩阵（Push 499/500/501、Pull 199/200/201、超 1000 条混合批、父子跨页更新、重复同步零重复）。 |
| `tests/arch001/scenarios/i2-recovery-http-lifecycle.test.ts` | **新增** `I2-14` ~ `I2-18`：游标越过后 Pull 保护（防旧回声/并发保全/远端删与父删级联子实践）、隔离生命周期去重与切换目标防串操作、B2 隐私清洗红线、真实 Fastify 设置 HTTP 接口鉴权与全链路“查看 → 保全 → 并发新编辑 409 保护 → 处理 → 重试 → 收敛”（核对另一条独立记录并发新编辑完好同步）及设置界面契约核验。 |
| `.gitignore` | 新增忽略 `output/arch-001i2/`，隔离候选树号与原始实测日志。 |

---

## 3. 故障分类矩阵与核心设计策略

### 3.1 可隔离 vs 必须硬阻断矩阵

| 失败类型 | 方向 | 处理方式 | 游标与事务行为 | 依据与边界 |
| --- | --- | --- | --- | --- |
| 离线多步折叠状态不兼容（`done → in_progress` 或 `done → interrupted`，且满足 `attempt_state_transition_invalid` + 版本差 ≥ 2 + Push 端 `dirtyLogCount ≥ 2`） | Push & Pull | **持久化隔离**（`collapsed_attempt_transition`），等待人类所有者显式决策 | 同页/同批合法项与冲突正常落盘，双游标安全推进，**绝不写入 `acked` 基线**，状态标为 `attention`/`conflict` | 严禁根据版本差猜中间态或自动伪造 `todo`；保留双端真实状态待人工恢复。 |
| 终态复活（`cancelled → todo/in_progress/done/interrupted`，`attempt_state_terminal`） | Push & Pull | **硬拒绝**（绝不隔离） | Pull 整页回滚（完全保留 `S06` 全部原断言）；Push 阻断并保留推送游标，状态 `error` | 不可逆终态红线，严禁捕获全部 `InvalidAttemptTransitionError` 跳过。 |
| 父念头已归档（`attempt_archived`） / 已删（`attempt_deleted`） | Push & Pull | **硬拒绝**（绝不隔离） | 回滚/阻断，游标不推进 | 防止写穿归档锁。 |
| 字段格式/枚举/主键非法（`sync_row_invalid_*`） | Push & Pull | **硬拒绝**（绝不隔离） | 回滚/阻断，游标不推进 | 防止坏数据污染。 |
| 单步非法直跳（如 `done v1 → in_progress v2`，版本差 < 2 或 `dirtyLogCount < 2`） | Push & Pull | **硬拒绝**（绝不隔离） | 回滚/阻断，游标不推进 | 防止把真正的单步状态机违规误归为多步离线折叠。 |
| 必填父依赖未满足（Push `skipped_dependency` / Pull `upsertRow` 返回 `false`） | Push & Pull | **硬阻断等待依赖**（绝不隔离） | 保留游标不越过，不标 `acked` | 避免孤儿记录永久丢失。 |
| 旧服务端无逐项证据回包（缺 `itemResults` 且汇总计数缺口、含归属不明 `skipped > 0` 或缺 `rejected` 字段） | Push | **硬阻断**（`unconfirmedKeys`） | 保留游标不越过，不标 `acked`，保留在途凭证 | 防止将未落盘或因缺依赖跳过的记录误判为已确认。 |
| 本机存储故障（隔离表/冲突副本/冲突登记/游标写入失败） | Push & Pull | **整页/整批原子回滚** | 0 孤立隔离/副本/冲突、基线与游标不动、`guard=0`，状态 `error` | 延续 I.1.1 原子性不变量；FTS 投影走内层 SAVEPOINT，失败记 `search_fts_progress.status='failed'` 且不泄露正文。 |
| 已清洗或未确认纯 AI 日记草稿（B2） | Push & Pull & 恢复 | **隐私硬拦截** | 绝不进入隔离队列、保全副本、冲突副本、FTS 或跨端同步 | `upsertQuarantineItemInTx` 硬抛错，`buildQuarantinePreservedCopy` 返回 `copyBody: null`。 |

### 3.2 旧端兼容与跨页错位策略

1. **新版与旧版服务端兼容**：
   - 新版 `applyClientPush` 返回逐项 `itemResults` 与可选诊断字段（`transitionCode` / `remoteState` / `remoteRevision`），客户端逐实体核验每条结果。
   - 面对不返回 `itemResults` 与扩展诊断字段的旧服务端，客户端仅在数学上能证明全部剩余项归属（`applied === remaining && effectiveSkipped === 0`，或剩余项均为幂等 `delete` / 已有远端 `acked` 同哈希基线）时确认；对旧端 `sync_row_invalid_transition` 文本结合本地快照、`baseRevision` 与 `dirtyLogCount` 精确分类；**绝不将本轮刚写入的 `pendingPush` 当成未知 `skipped` 的确认依据**。
   - 人工两步恢复在 Push 方向向远端分两次发送标准 `/api/agent/v1/sync/push` 请求（`done → todo`、`todo → targetState`），100% 兼容旧版服务端状态机与协议，无需双端同时升级或全量历史回填。
2. **跨页覆盖序号（解决 Push 500/501 与 Pull 200/201 错位）**：
   - Push `collectPushBatch` 与 Pull `pullSyncChanges` 均在单 SQLite 一致性事务中读取日志页与实时行快照，显式记录每个快照实际覆盖的最大源序号 `coveredSeq`（`MAX(windowSeq, entityMaxSeq)`）。
   - 若第 500/200 条日志对应 `v2` 而实时行已演进至页外 `v3`，实体在首次遇到时基于真实 `v3` 快照被精准评估与隔离，记录 `coveredSourceSeq = seq(v3)`；后续页再次扫到该实体同内容哈希且序号 ≤ `coveredSourceSeq` 时幂等去重，**绝不把未确认版本标为 `acked`**，也不扩大 `LIMIT 500` / `LIMIT 200` 或将游标强置为 `latestSeq`。
3. **本地游标越过后 Pull 识别被隔离本地修改**：
   - 当 Push 游标安全越过被隔离实体后，`applyPullPageInGuard` 将当前目标 `status='open'` 且 `direction='push'` 的隔离记录合成为 `effectiveDirty`（并在父删级联子实践扫描中纳入）。因此后续 Pull 遇到旧远端 `done v1` 回声识别为 `self-echo` 不覆盖本地修改，遇到远端真实并发新版或远端删除/父删级联时均先保全本地副本再收敛关闭隔离。

---

## 4. 场景修复前后实测对比

### 4.1 独立基线 `repro-i2.mjs` 8 个核心场景修复前后对照

> 修复前数据引自 `I2-BASELINE.md`（旧候选树 `54a4a531297dc461fc9183be9c42ad0048a543d5` 两次实测一致，6 项失败退出码 1）；修复后数据来自当前候选树实测（两轮原样独立执行原始日志详见树外 `output/arch-001i2/`）。

| 场景 | 修复前送达与表现 | 修复后送达 | 修复后第 5 轮双游标（推/拉） | 修复后两端 `a` 内容（源端 / 目标端） | 目标端状态跃迁观测 | 摘要与队列状态 |
| --- | --- | ---: | --- | --- | --- | --- |
| `push-one-step` | 505/505（PASS，单步对照） | **505 / 505** | `508 / 508` | `todo v2 "undo"` / `todo v2 "undo"` | `done → todo`（合法单步） | `ok`（已同步），隔离 0 |
| `pull-one-step` | 205/205（PASS，单步对照） | **205 / 205** | `208 / 209` | `todo v2 "undo"` / `todo v2 "undo"` | `done → todo`（合法单步） | `ok`（已同步），隔离 0 |
| `push-first-echo` | 498/505（FAIL，推游标停在 2） | **505 / 505** | `509 / 507` | `in_progress v3 "offline-final"` / `done v1 "original"` | `[]`（0 非法直跳） | `attention`（其余已同步，`a` 已保全待处理，隔离 1，不污染 `acked`） |
| `push-steady` | 498/1005（FAIL，推游标停在 2，超 500 队头阻塞） | **1005 / 1005** | `1009 / 1007` | `in_progress v3 "offline-final"` / `done v1 "original"` | `[]`（0 非法直跳） | `attention`（其余 1005 条已同步，`a` 已保全待处理，隔离 1） |
| `push-500-501` | 499/505（FAIL，500/501 跨页卡死） | **505 / 505** | `509 / 507` | `in_progress v3 "offline-final"` / `done v1 "original"` | `[]`（0 非法直跳） | `attention`（跨页去重，隔离 1，覆盖源序号准确） |
| `pull-steady` | 0/405（FAIL，拉取整页回滚且反向写停滞） | **405 / 405** | `408 / 410` | `in_progress v3 "offline-final"` / `done v1 "original"` | `[]`（0 非法直跳） | `attention`（同页/后续页 405 条及反向写全部到达，`a` 已保全待处理） |
| `pull-200-201` | 0/205（FAIL，200/201 跨页回滚且反向写停滞） | **205 / 205** | `208 / 210` | `in_progress v3 "offline-final"` / `done v1 "original"` | `[]`（0 非法直跳） | `attention`（跨页幂等隔离 1，其余 205 条及反向写到达） |
| `push-mixed` | 497/505（FAIL，`b` 冲突虽在但 `a` 阻塞后续） | **505 / 505** | `512 / 510` | `a`: `in_progress v3` / `done v1`；`b`: 双端 `done v2 "remote-mixed"` + 1 冲突副本 | `[]`（0 非法直跳） | 首轮 `conflict`、后续 `attention`；`b` 未解决冲突与副本完好，`a` 隔离 1，505 条全部送达 |

### 4.2 既有旧阻塞用例升级与新增扩展回归覆盖

| 测试编号 / 套件 | 验证核心内容与实测结论 |
| --- | --- |
| `R1-Push` / `R1-Pull`（`h-risk-review.test.ts`） | 保留原操作、原文与绝不非法直跳；实测注入隔离表写故障时游标绝不推进/整页回滚；解除故障后精确隔离、状态 `attention`、超 500 条全部到达、同页兄弟与反向推送畅通、重开独立 SQLite 连接后隔离完好且不重复推送。 |
| `I1-03` / `I1-04`（`i1-sync-echo-protection.test.ts`） | 保留不追平与先追平对照、单步备注/撤销收敛、防旧回声覆盖与绝不非法直跳；新增隔离写故障不可越过、不污染 `acked`（仍为 v1）与重开库后仍不被旧回声抹掉的验证。 |
| `S06`（`tests/sync001/syncEngine.test.ts`） | **原封未动全部通过**：本地 `cancelled` 遇远端 `done` 仍严格整页回滚（正文、FTS、游标与 `guard=0`）。 |
| `I2-09` ~ `I2-11`（`i2-atomicity-compat-boundaries.test.ts`） | 单批 `applied + conflicts + rejected` 同批核对不丢冲突；混合批丢包重推幂等零假冲突；Push/Pull 隔离表/冲突表/四路混合第二冲突副本/游标写故障全量原子回滚（独立只读连接核验 + 重开恢复收敛）；FTS 失败记 `status='failed'` 且错误码不泄露正文、后续增量修复恢复一致；旧服务端缺 `itemResults`/诊断字段兼容正常，且缺件/未知 `skipped`/缺 `rejected` 字段无证据回包绝不推进游标或标 `acked`。 |
| `I2-12` ~ `I2-13`（`i2-guards-crosspage-matrix.test.ts`） | Push/Pull 终态 `cancelled` 复活、父归档、非法枚举、单步非法直跳（v1→v2）、Push `skipped_dependency` 与 Pull 缺必填父均硬拒绝且 0 隔离；Push 499/500/501、Pull 199/200/201、超 1000 条混合批（实测请求批大小严格 ≤ 500 / ≤ 200）、父子跨页更新与重复同步零重复全部通过。 |
| `I2-14` ~ `I2-18`（`i2-recovery-http-lifecycle.test.ts`） | 本地游标越过后 Pull 遇旧回声不覆盖本地隔离编辑、遇远端并发与远端删/父删级联子实践先保全副本后关闭隔离；同实体二次不兼容编辑原地刷新去重、改回合法态 `todo` 或本地删除后自动收敛；切换 `serverUrl` 与 `resetCursors` 不串库、不删已有保全副本、且旧目标隔离 ID 跨目标调用被 404/409 拒绝；B2 隐私清洗与未确认纯 AI 日记草稿严禁入隔离队列/副本/FTS/跨端同步；真实 Fastify 路由验证未登录与 Agent Token 调恢复接口返回 401，人类所有者完整走通 Push & Pull 方向「查看 → `preserve_copy`（保持 open）→ 并发新编辑 409 拒绝旧请求 → 刷新版本 → `apply_via_two_step` → `POST /api/settings/sync/now` → 收敛（`quarantinedCount=0`、`lastSyncStatus='ok'`）」并核对另一条独立记录并发新编辑完好同步到对端；同步验证 `adopt_remote`、`keep_local_preserve_remote`、`revalidate_retry` 及 `SyncSettingsSection.tsx` / `api.ts` 契约。 |

---

## 5. 可复现验收命令

全部项目门禁与双轮独立复测均在同一最终冻结候选树上执行，最终候选树号与逐条原始日志归档于树外 `output/arch-001i2/`：

```powershell
# 1) 独立黑盒原样复测（每份脚本连跑 2 轮，均须全通过且退出码 0）
# 复核脚本在仓库外。请将 SHINIAN_REVIEW_DIR 指向本机复核脚本目录。
$review = $env:SHINIAN_REVIEW_DIR
if (-not $review) { throw '请指定复核脚本目录 SHINIAN_REVIEW_DIR' }
foreach ($file in @('repro-i2.mjs', 'repro-i1.mjs', 'independent-verify-i11.mjs')) {
  foreach ($round in 1..2) {
    Get-Content -Raw -Encoding utf8 -LiteralPath (Join-Path $review $file) | node --import tsx --input-type=module
    Write-Output "$file round=$round exit=$LASTEXITCODE"
  }
}

# 2) 全量项目门禁（旧 626 项单测零减少，当前合计 644 项全通过）
npm run typecheck:all
npm run test:unit
npm run check:architecture
npm run test:arch001:pending
npm run check:migrations -- --git-tree <树外记录的最终隔离候选树号>
npm run build:release-candidate
npm run verify:core
npm run build:site
git diff --check
```

---

## 6. 未验证项与显式边界

1. **真实 Electron 桌面壳窗口交互（未验证；Web 浏览器隔离实测已完成）**：前端设置界面 `src/client/v2/settings/SyncSettingsSection.tsx` 已通过 TypeScript 全量类型检查、Vite 生产构建（`build:release-candidate` 与 `build:site`）、后端真实 Fastify 路由全链路回归，以及隔离合成环境下的真实浏览器端到端点击实测（登录 → 查看待处理隔离卡片 → 保全原文副本 → 并发新编辑触发 HTTP 409 防覆盖 → 点击「重新校验并重试」一键刷新至最新版本 → 人工两步合法推送收敛至 `ok` 与 `0 项待处理` → 核验双端数据库终态，实测记录位于树外 `output/arch-001i2/ui-browser-verification.md`）；**未在真实打包后的 Electron 桌面壳窗口中做人工走查**。
2. **正式 Electron 安装包与原生分发（未验证）**：本轮按要求不做 `pack:desktop`（`verify:core` 为 `packaged: false` 路径），未验证 Windows 安装包签名、自动更新或冷启动桌面壳。
3. **真实用户库与公网多设备环境（未验证）**：全部测试严格在 `os.tmpdir()` 下合成租户 SQLite 库与 `127.0.0.1` 回环 HTTP 执行，未触碰真实用户 Vault、真实密钥、公网反向代理/弱网丢包或真实旧版远端 Docker 容器跨版本联调（旧端兼容通过拦截器模拟缺字段旧服务端回包验证）。
4. **操作系统级断电 / `kill -9`（未验证）**：原子性与崩溃后可见性通过 SQLite 事务内 `TEMP TRIGGER` 故障注入、独立只读连接核验与关闭重开库验证，未模拟宿主断电级磁盘落盘中断。
5. **远端 CI 与 Git 提交/发布（暂缓）**：按要求保留所有未提交变更，真实 `.git/index` 与 `HEAD` 未做任何修改。
