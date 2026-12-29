# ARCH-001G　实践跨端引用、FTS5 增量维护与状态写入验收

2026-12-16 · Windows · Node 24.14.1 · npm 11.11.0 · better-sqlite3 13.1.1 · SQLite 3.54.1

## 1. 结论与交付边界

三项修复已在本地工作区通过下列门禁。`HEAD` 仍是 `498d53e7f2a9de0d49d9e319a932e7871ba935bb`。本次代码、测试、迁移和报告均未提交，也未推送。只检出该提交无法复现本次交付。评审应使用包含新增文件的源码快照或当前工作区。

| 执行命令 | 实测 |
| --- | --- |
| `npm run typecheck:all` | 退出 0 |
| `npm run test:unit` | 9 组共 580 项通过，比接手时多 32 项。失败、跳过、取消、待办全部为 0 |
| `npm run check:architecture` | 6 条规则通过。409 模块，1,494 条边，跨层违规 0，领域违规 0，运行时循环仍为 1 |
| `npm run test:arch001:pending` | 退出 0。目录与 `expectedFailures` 都为空，SC-04b 已进入常规回归 |
| `npm run build:release-candidate && npm run verify:core` | 退出 0。112 个源文件参与指纹，检查 111 个 ESM 文件，错误引用 0。Vite 仍提示部分压缩后分块超过 500 kB |

九组通过数依次为 `192 + 136 + 10 + 7 + 10 + 11 + 12 + 6 + 196 = 580`。候选构建的源码指纹为 `1b75df3705ad4fd2af78c4a383b97c5e4d8ad644501aea3fce33f79fc083005e`。`verify:core` 的 `packaged` 为 `false`。

**历史字节差异会影响复现。** 逐个读取 `docs/architecture/baseline/migrations.json` 的 35 份租户迁移及 1 份控制库迁移，当前磁盘原始 SHA-256 全部匹配。独立读取 `git show HEAD:<path>` 的原始字节，确认 `drizzle/migrations/` 下的 `0014_workspace_owner.sql`、`0015_planning.sql`、`0016_practice.sql`、`0018_topic_metadata.sql` 各有一个 CRLF 在 Git blob 中被规范成 LF。四份文件逐一仅替换该换行后与 Git 字节完全相等。用 Git blob 直接还原会与冻结 SHA-256 不符。工作区的历史迁移、冻结基线和 SI-01 校验均未改动。`.gitattributes` 只为新加的 0034、0035 指定 LF。分发时应保留已验证的源码原始字节，并在独立的发布治理工作中解决历史 Git 存储差异。

## 2. SC-04b 与迁移 0034

旧路径在真实的非空 `plan_id` 和 `plan_revision` 组合下复现 `SQLITE_CONSTRAINT_FOREIGNKEY`。常规回归 [s04-sync-foreign-key-order.test.ts](../../../tests/arch001/scenarios/s04-sync-foreign-key-order.test.ts) 保留原测试名及两项来源断言，增加版本号 3、无伪造计划、外键完整性断言。原 pending 文件迁入 `scenarios/`，红名单同步转入 `resolvedItems`。未提交状态下 Git 会把路径移动显示为旧路径删除和新路径未跟踪。

[0034_attempt_plan_reference.sql](../../../drizzle/migrations/0034_attempt_plan_reference.sql) 先移除两个依赖视图，显式复制 `rowid` 和 31 列，再换表并恢复索引、视图、触发器。只撤销指向本地 `plan_versions` 的复合外键，保留 `captures ON DELETE CASCADE` 和 `topics ON DELETE SET NULL`。`src/db/schema.ts` 只修正遗漏中断态的旧注释。没有把计划、计划版本或步骤加入同步协议。

`src/db/db.ts` 的 `runMigrations` 识别 `-- rebuild: true`，在事务外暂时关闭外键，使用 `.immediate()` 让复制、DDL、`foreign_key_check` 与迁移标记一起提交，最终恢复外键。0035 是独立的后续迁移。每份迁移单独原子提交。

### 旧库升级证据

[g-attempt-migration.test.ts](../../../tests/arch001/scenarios/g-attempt-migration.test.ts) 通过真实迁移执行器建立只到 0033 的隔离旧库。包含有效本地计划、悬空远端计划、全部五态、被删父念头的级联记录、主题与日程引用，以及空值、换行和 Unicode 文本。只在构造旧库异常数据时临时关闭外键。实测如下。

| 检查对象 | 升级前 | 升级后 |
| --- | --- | --- |
| 已应用租户迁移 | 35 | 37 |
| `attempts` 行数 / 业务列数 | 5 / 31 | 5 / 31 |
| 每列及 `rowid` 的 SHA-256 | 32 项 | 32 项全部逐一相等 |
| `attempts` 持久触发器 / 索引 | 7 / 8 | 7 / 8 |
| `workspace_knowledge_relations` 查询 | 11 行 | 11 行，内容一致 |
| `workspace_node_topics` 查询 | 6 行 | 6 行，内容一致 |
| `foreign_key_check` | 1 条，父表 `plan_versions` | 0 条，外键重新开启 |
| 关联日程、主题、同步日志 | 升级前快照 | 逐行相等 |

按 `id` 排序，对每列的 `id`、`typeof` 和 `hex` 结果计算哈希，再对有序列哈希对象计算 SHA-256。升级前后汇总值都为 `5ad88491754286ebec54817ea192cccee7f9b951e88602b169a8b2015a1c84a2`。`integrity_check` 返回 `ok`。删除父念头后，实践及关联日程消失，主题的固定下一步被清空。

**DDL 防漂移** 读取升级前后的 `sqlite_schema`，只统一换行后逐项比较触发器、索引、视图的名字和 SQL，另比触发器创建顺序。8 个索引包含 7 个显式索引和主键自动索引。原有 SI-05f 仍执行并通过。SI-06a 严格匹配全部已发布迁移前缀、完整目录、精确的两个新增项及其独立 SHA-256。升级后租户库实测 62 张非系统表、58 个持久触发器。应用连接另有 32 个 TEMP 触发器，其中实践表上 3 个用于索引，2 个用于状态。连接关闭后 TEMP 触发器销毁。

**回滚边界** 隔离副本在 `DROP TABLE attempts` 后注入必失败 SQL，重开后数据、DDL、视图、子表、日志、35 个迁移标记全部恢复，换回正确迁移可重试。另造引用已删父念头的孤儿，证实提交前外键检查也会触发整份回滚。以上验证覆盖事务异常，未进行真实断电实验。0034 提交后产生的新远端引用可能无法满足旧外键，不提供强行恢复旧外键的逆向脚本。需要回退已成功的升级时，应停写并使用升级前已验证的备份，还原前保全新增数据。

**额外进程中断实测** 单独给 1,024 行合成旧库启动迁移子进程。在旧表已删除、新表已改名、触发器尚未重建、事务仍未提交时，父进程只终止该子进程。第二轮将子进程的测试缓存限制到 256 KiB，确保发生未提交的 WAL 写入。终止时 WAL 为 4,663,872 字节。重开后 35 条迁移标记、数据、DDL、视图计数、同步日志与原始快照一致。重试后 37 条标记、外键错误 0，三次记录内容哈希均为 `2bf49a594d2fe69accc3c8585ece2a8fd191c9edc3486d916e8ae9b32fdb5764`。可复验脚本 `ARCH-001G-crash-probe.mjs` 随证据文件另附。这项实验未计入 580 个单元测试。

## 3. FTS5 增量维护与失败处理

- [ftsDocuments.ts](../../../src/db/ftsDocuments.ts) 为增量和全量路径提供相同的八类来源、可见性与分词规则。念头和经验共用 `captures.id`，更改 `kind` 同时淘汰两类键。经验详情使用 `capture_id`。0029、0032 的实际日记键分别拼接 `'diary:' || OLD.id` 和 `'diary:' || NEW.id`，完整保留含冒号的 ID。
- [ftsIndex.ts](../../../src/db/ftsIndex.ts) 合并 `sync_changelog` 中 `(throughSeq, latestSeq]` 的实体键和本地 `search_fts_dirty`，去重、移除旧键、按当前来源重新投影。删除后的来源不再插入。索引、元数据、游标和队列清空在一个事务或保存点内提交。一次失败不会推进游标。`doc_key` 为 FTS5 的 `UNINDEXED` 列，批量删除仍可能扫描虚表，未声称恒定时间或实测加速。
- [0035_fts_projection.sql](../../../drizzle/migrations/0035_fts_projection.sql) 新增两个本地表，升级时一次性登记既有来源和两份旧索引中的键，补齐从未写入同步日志的正文并清理孤儿。[ftsTracking.ts](../../../src/db/ftsTracking.ts) 通过连接级触发器记录防回声拉取、旧主键和资料分块、会话消息等本地变化。持久队列只存实体类型和 ID。
- `src/server/syncEngineService.ts` 在客户端推送、受 guard 保护的拉取及额外保存冲突副本后都处理增量。即使 `applied = 0`，`cap-diary-conflict-*` 仍作为 capture 投影。拒绝非法拉取时，正文、索引、页游标和 guard 一起回滚。
- 保留 0029 删除清理及 0032 `fts_drop_on_diary_body_cleared` 即时摘除。日记正文和反思都为空时不会重新建文档。仍有用户反思时只投影允许保留的字段。AI 草稿 JSON、来源摘录、修订历史不作为搜索正文。

| 已鉴权接口 | 用途 |
| --- | --- |
| `GET /api/search/stats` | `maintenance.status` 返回 `ok / pending / failed`。另含处理游标、最新序号、失败时间、脱敏错误码和是否需全量修复 |
| `GET /api/search/stats?check=1` | 只读深检，比较来源版本、键、重复行和实际词项，返回 `ok / expected / missing / mismatched`。常规状态正常不等于深检通过 |
| `POST /api/search/rebuild` | 原子重建。失败保留旧索引和待处理键，`rebuildRequired` 只能由成功的全量修复清除 |

故障注入覆盖增量写失败、重启重试、签名兜底修复失败、全量失败以及同计数词项损坏。读路径补齐失败时，将这批缺口重新登记为待处理键。无法确定受影响键时要求全量修复。状态不持久化错误原文、正文或 SQL 参数。

**差分证据** [g-fts-incremental.test.ts](../../../tests/arch001/scenarios/g-fts-incremental.test.ts) 使用种子 `305441741, 3735928559, 912404, 78255, 10181`，每个 128 步，实测 20 类操作、8 类来源、640 次逐步比对，差异 0。每一步先读增量结果，在保存点内执行全量重建，再比较文档键、实体、标题和正文词项、来源时间和版本及样本 MATCH 命中，最后回滚参考重建，保证下一步仍累积在增量状态上。物理行号和建索引时刻不参与等价判断。另有未受影响文档时间戳哨兵和隐私断言，防止两条路径共享同一错误却相互通过。有限随机覆盖无法证明所有可能序列。

## 4. 状态写入与静态检查

[转换表](../../../src/contracts/attemptTransitions.json) 与 [纯状态机](../../../src/core/attemptState.ts) 供服务端、独立浏览器模式、编译后的 Core 和连接守卫共用。`src/server/domains/attempts/stateMachine.ts` 保留旧导入路径。原先 `p0-attempt-mcp.test.ts` 对 `app.ts` 和 `practiceService.ts` 枚举逐项同序的断言保持生效。补充校验 Zod、同步入站、OpenAPI 请求和响应、独立版及编译后产物。五态为 `todo / in_progress / done / interrupted / cancelled`。

| 路径 | 检查与行为 |
| --- | --- |
| `app.ts` 创建、实践服务、经验生成、下一步、每日规划、研究、用户采纳 AI 建议、样例导入 | 汇入 [insertAttempt](../../../src/db/attemptWrites.ts)。已知五态可作为初始记录，只给缺省值补 `todo`。样例重复导入不覆盖既有记录 |
| Owner PATCH 与 `mcpServerService.ts` | `updateAttempt` 在写事务中按实际 ID 重读状态和原父归档标记，限制写入列并校验 revision。非法转换不会留下版本递增或日程取消 |
| 推送与拉取 UPSERT | `upsertSyncedAttempt` 对真实目标和原、新父校验。插入与冲突更新绑定同一份受检行。推送拒绝非法行且不拖累合法行。延迟回填只接受声明的引用列 |
| `planService.ts` 及非状态元数据修改 | 实测计划清理 SQL 不写 `state`，不要求用状态变更接口处理计划字段 |
| 独立版与页面 | `src/client/standalone/store.ts` 集中新增和转换。`AttemptV2Page.tsx` 保留中断状态，编辑备注时避免重发未变的终态，区分转换拒绝和版本冲突 |
| 应用租户连接 | [attemptStateGuard.ts](../../../src/db/attemptStateGuard.ts) 在 0034 后注册 SQLite 函数与两个 TEMP 触发器。原生插入、状态更新、REPLACE 也会检查已知状态和合法转换 |

**Owner 与 Agent** 对已有实践的状态变化执行同一张转换表。终态、归档和版本冲突不因调用者不同而消失，Agent 的工具范围与授权仍单独限制。Owner 可以补录历史、给取消项补记而不更改状态。重复复制同一已知状态只更新元数据。`interrupted → in_progress` 和 `done → todo` 可用，`cancelled → done` 和直接 `done → in_progress` 拒绝。后者仍需明确撤销勾选再开始。

**静态检查** [AC-05d](../../../scripts/arch/lib/attemptWrites.mjs) 接入已有 `check:architecture` 和单元套件，`.github/workflows/ci.yml` 已运行两者。扫描生产模块与租户迁移，用 TypeScript AST 与局部符号解析检查 SQL、变量、模板、Drizzle 表和赋值，拒绝未能确定安全性的写表或写列、执行方法逃逸和未绑定校验结果的写入。对动态报表另做 SQLite `readonly` 校验。写入模块本身也被检查。

[静态检查回归](../../../tests/arch001/attemptWriteGuard.test.ts) 实测 66 个拒绝样例、6 个专项样例、11 个允许样例均符合预期。额外在生产扫描目录临时加入以下 `src/server/archAttemptBypassProbe.ts`，运行 `npm run check:architecture` 后移除。

```ts
import { sqlite } from '../db/db';
export function probe() {
  const text = 'UPDATE attempts SET state = ? WHERE id = ?';
  const alias = text;
  return sqlite.prepare(alias);
}
```

实测退出 1，命中 `[AC-05d] src/server/archAttemptBypassProbe.ts:5 原生 SQL 改写 attempts.state`。移除后重新执行退出 0。另用内存库实测 `@where`、`:limit`、`$returning` 都是合法 SQL 参数，检查器已覆盖这些容易误当子句边界的写法。

**兼容性检查** 直接加载构建产物 `dist/core/core/attemptState.js`，25 对显式转换与契约逐项相符，17 对允许，8 对拒绝。同步和独立版另对 25 对组合验证，包括未变化快照的例外。Playwright 使用本地合成数据操作独立版并重读持久化结果，观察到中断恢复为进行中、完成取消勾选回待办、已取消项补记后仍为已取消，三条 revision 都变为 2。没有动用真实用户库。

**构建连带修复** `desktop/tools/fixEsmSpecifiers.mjs` 支持受限的 JSON 契约内联，对缺件、非法 JSON、越出 contracts 目录的路径拒绝构建。`desktop/coreBuildManifest.ts` 和构建、校验工具把契约纳入源码指纹。T10-9、T10-10 覆盖契约变更和错误输入。

**构建环境复现** 对比工作区和独立安装的候选构建，发现原入口受本地 `NODE_ENV=development` 或 CI 的 `NODE_ENV=test` 影响，打入 `KitPage` 和 `CoPlanningPrototypePage`。T10-11 用合成项目分别复现本地开发配置、CI 和独立版继承开发环境三种情况。`scripts/buildClient.mjs` 在加载 Vite 之前只将当前构建进程设为 production，保留原 CLI 参数和 standalone 模式。开发服务器及个人环境文件均未修改。

## 5. 先红后绿的可定位证据

| 原先观察到的失败 | 修复后可复跑位置 |
| --- | --- |
| SC-04b 触发外键失败，非空旧库仍报 `plan_versions` | `s04-sync-foreign-key-order.test.ts`、`g-attempt-migration.test.ts`、`tests/sync001/syncEngine.test.ts` 的 S06 |
| 推送重建未变文档，冲突副本缺失，换键留下旧文档，读路径失败却返回 `ok` | `g-fts-incremental.test.ts`，包含写入失败、重开、差分和完整性深检 |
| Owner 非法转换被接受，回填列可指向状态，浏览器中断显示错误 | `tests/agent001/webAndMcpServer.test.ts`、`g-attempt-state.test.ts` 及独立版浏览器实测 |
| 扫描器漏掉预绑定执行方法和命名参数，新增 7 例只识别原 59 例 | `attemptWriteGuard.test.ts` 的 66 项集合严格相等，另有临时文件实测 |
| Core 构建无法解析 JSON 契约，指纹未随契约变化而失效 | `tests/boot003d/migrationBuildPath.test.ts` 以及候选构建和显式 `verify:core` |

## 6. 五个架构决策

1. **本次不加永久 CHECK。** 旧库可能已有 `doing` 等文本，迁移必须逐列保真。加白名单会让旧库复制失败或迫使迁移改写用户数据。已实测旧值原样保留，应用连接拒绝非法新值及把未知旧值静默转成已知状态。未来要在离线工具层也强制限制，先独立盘点、确定可审计的修复策略和兼容窗口，再单独迁移。仅校验取值的 CHECK 也无法表达所有前后态规则。
2. **保留计划的本地定位。** 跨端传递计划 ID、版本和步骤作为来源线索，本机无计划时允许无法解析。扩大白名单还需要同步计划内容、版本历史、权限、删除与冲突语义。本次不改变产品的数据边界。
3. **同步日志无法单独证明索引完整。** 防回声拉取、本地资料和会话、主键替换、级联清洗都需补充追踪。冲突副本即使已经写日志也可能遇到 `applied = 0`。数据库触发器承担即时隐私删除，增量队列负责追平，独立深检和全量修复处理历史漂移。
4. **目前保留单一转换策略。** 将来允许直接重开时，优先为复制操作增加策略版本、前态与前置 revision，先部署兼容读取和拒绝提示，再开放写入。保持旧事件原意，不对既有 `done` 行批量改值。当前同步可能只送达最终快照，合法的离线 `done → todo → in_progress` 若丢失中间步，会被接收端按直接转换拒绝。当前选择报告同步错误并保留原游标等待处理，不伪造撤销动作。多版本真机互操作尚未验证。
5. **只靠测试的不变量应限定证据范围。** 明确写入面、拒绝样例、可复现的失败、事务回滚和生产故障可观测性，再评估剩余绕行路径。这里的静态检查覆盖仓库生产代码和约定的 SQL、Drizzle 写法，应用连接另有运行时兜底。任意 JS 反射、进程外直接开 SQLite 以及外部工具关闭保护均不在静态完备性证明范围。临时触发器也不会自动安装到第三方连接。

## 7. 复现

使用保留原始字节的源码，在隔离目录内按锁文件安装依赖。下列 PowerShell 7 命令覆盖本次要求。使用干净依赖缓存时，可将第一行的 `--offline` 去掉以便下载缺少的包。

```powershell
npm.cmd ci --offline --ignore-scripts --no-audit --no-fund
npm.cmd run typecheck:all
npm.cmd run test:unit
npm.cmd run check:architecture
npm.cmd run test:arch001:pending
npm.cmd run build:release-candidate && npm.cmd run verify:core
```

单独复核非空迁移、差分、静态检查与状态矩阵时可执行下列命令。日志中的 `[0034]`、`[0034-schema]` 和 `[fts-diff]` 由测试直接输出。

```powershell
node --import tsx --test tests/arch001/scenarios/g-attempt-migration.test.ts tests/arch001/scenarios/s04-sync-foreign-key-order.test.ts
node --import tsx --test tests/arch001/scenarios/g-fts-incremental.test.ts tests/sync001/syncEngine.test.ts
node --import tsx --test tests/arch001/attemptWriteGuard.test.ts tests/arch001/scenarios/g-attempt-state.test.ts tests/agent001/webAndMcpServer.test.ts
```

源码包不携带任何 `.env*`，也不带数据库、密钥、依赖或构建产物。另测独立版时在单独的 PowerShell 进程中设置 `$env:VITE_SHINIAN_STANDALONE = "1"` 后执行 `npm.cmd run build:site`。从解压目录复核进程中断时，请将随附脚本放在解压目录的上级目录，执行 `Get-Content -Raw -Encoding utf8 ../ARCH-001G-crash-probe.mjs | node --import tsx --input-type=module`。脚本使用仓库的测试隔离底座，在系统临时目录内创建合成租户库。

本次没有执行已安装 Electron 真包升级、真实多设备跨版本同步、物理断电、真实用户库迁移、Linux 远端 CI 或性能压测。门禁实测范围为本机 Windows、合成租户库、测试 HTTP/同步链路和候选构建。
