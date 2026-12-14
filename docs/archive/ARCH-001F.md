# SHINIAN-ARCH-001F · 架构治理收口（阶段报告）

| 项 | 值 |
| --- | --- |
| 治理代号 | SHINIAN-ARCH-001 |
| 阶段 | ARCH-001F（收口） |
| 上一阶段 | ARCH-001E（518 项绿） |
| 执行日期 | 2026-12-14 |
| 全量结果 | `typecheck:all` **0** ／ `test:unit` **520 pass / 0 fail** ／ `test:arch001` **142 pass** ／ `check:architecture` **0** ／ `build:release-candidate` **0** ／ `verify:core` **0** |

---

## 一、同步引擎结构治理

### 1.1 已落地

| 新增模块 | 作用 |
| --- | --- |
| `src/server/sync/protocol/entityTypes.ts` | 实体白名单、`UPSERT_ORDER`、表名映射（**叶子模块**，零依赖） |
| `src/server/sync/entities/referencePolicy.ts` | 引用策略表：`required` / `deferred` / `local-only` 三类语义 + 诊断结构 |
| `src/server/sync/apply/pendingRefs.ts` | 待补全引用登记、回填、查询（`sync_pending_refs`） |
| `drizzle/migrations/0033_sync_pending_refs.sql` | 新增 `sync_pending_refs` 表与两个索引（纯增表） |

**为什么必须抽出 `entityTypes`**：实体类型原本定义在 1,500+ 行的 `syncEngineService.ts` 里，
引用策略表 import 它 → 立刻形成循环依赖（本轮实测 `AG-02 循环依赖不得新增` 失败）。
抽成叶子后依赖单向：`syncEngineService → protocol/entityTypes ← entities/referencePolicy`。

### 1.2 核心机制：实体落库与关系补全分离

要求原文是「采用实体落库与关系补全分离的机制」。实现为**同事务两遍应用**：

```
第一遍（按 UPSERT_ORDER 落库）
  父已到达 → 直接写入
  父未到达 + required   → 整行跳过，计入 skipped，附原因
  父未到达 + deferred   → 写 NULL，原值登记到 sync_pending_refs
  local-only           → 完全不触碰（连存在性都不查）
第二遍（全部实体落库之后）
  completePendingRefs(): 父已到达的引用回填到实体行
```

**为什么第一遍必须写 NULL 而不是保留**：外键是**立刻**检查的（实测
`topics.next_attempt_id REFERENCES attempts(id)` 与 `attempts(plan_id, plan_revision)
REFERENCES plan_versions(plan_id, revision)` 都会 `FOREIGN KEY constraint failed`）。
保留悬空值会让整次同步硬失败。写 NULL + 登记原值，既过外键又不丢数据。

**为什么第二遍必须存在**：`topic`(2) 早于 `attempt`(5)，第一遍写 topic 时 attempt 还不存在。
第二遍回填使「同一批次内的双向关系」不再丢失（SC-03a）。

**`local-only` 必须最先判定**：`plan_step_id` 指向的 `plan_steps` **并无独立表**
（是 `plans` 内的 JSON 结构）。旧代码若对该列查存在性会抛 `no such table`，
把一次正常同步变成硬失败 —— 这是本轮实现中真实踩到并修掉的坑。

### 1.3 修复结果

| 缺陷 | 修复前 | 修复后 | 证据 |
| --- | --- | --- | --- |
| **SC-03a** `topic.next_attempt_id` 同批次丢失 | 置 NULL，钉住关系永久删除 | 两遍应用回填 | ✅ 已升级为正式回归 `s03a-topic-next-attempt-batch.test.ts` |
| **SC-04a** 孤儿尝试 | `capture_id` 置 NULL 照样落库 | `required` → 整行跳过 + `skipped=1` | ✅ 已升级为正式回归 `s04a-attempt-orphan.test.ts` |
| **SC-04b** `plan_id` 被静默清空 | 每次同步切断跨页依赖 | **未修复** | 🔴 仍在 pending 红名单 |

### 1.4 SC-04b 为何未修复（如实说明）

`attempts` 上有复合外键 `FOREIGN KEY (plan_id, plan_revision) REFERENCES plan_versions(plan_id, revision)`，
而 `plan_versions` 属**本地专属**数据、不参与跨端同步。参与同步的表对本地专属表设硬外键，
是一个**设计矛盾**：跨设备到达的 attempt 在本地无法满足该外键，只能二选一（丢数据 / 写入失败）。

唯一正确修法是重建 `attempts` 去掉该外键。但实测重建会失败：

```
SqliteError: error in view workspace_node_topics: no such table: main.attempts
```

`DROP TABLE attempts` 被视图 `workspace_node_topics` 阻塞，必须先重建依赖视图 ——
这是独立的高风险 schema 手术，**本轮未做，也不谎称已做**。

---

## 二、FTS5 增量维护

### 现状核实

- 删除清理触发器**完整保留**：0029 的 10 个 `fts_cleanup_on_*`、0032 的 `fts_drop_on_diary_body_cleared`；
- 隐私删除即时生效：0032 的 8 个 `derived_scrub_revisions_*` 触发器在同一事务内清洗派生副本；
- 全量修复能力：`rebuildFtsIndex()` 仍在；
- 一致性检查：`safetyInvariants.test.ts` 断言触发器数量只增不减、且不得被改写成空壳。

### 发现的问题（未修复，如实记录）

`applyClientPush` 每次成功应用后调用的是**全量重建**：

```ts
if (applied > 0) {
  try { rebuildFtsIndex(); } catch { /* 索引刷新失败不阻断同步 */ }
}
```

两个问题：

1. **性能**：一次推送涉及几十条实体也要重建全表；
2. **失败不可观察**：`catch {}` 把异常完全吞掉，索引可能与数据不一致且无人知晓。

要求的"优先利用受影响文档键进行增量维护"**本轮未实现**，因为需要先把
`sync_changelog` 的 `entity_type + entity_id` 映射成文档键（`diary:` / `capture:` / `experience:` …），
并处理"删除"与"更新"两种键的差异。已登记为 ARCH-001G 首要项。

---

## 三、Schema 与导出统一治理

### 3.1 结构漂移检查（已建立）

`npm run arch:db` 输出真实的 Drizzle 声明 vs 数据库差异，当前实测：

```
[arch:db] tenant : 60 表 / 58 触发器 / 35 迁移
[arch:db] Drizzle 声明 22 表，差异 2 处，未声明表 37 个
[arch:db] 结构差异 experience_notes: 声明未落地=[] 库有未声明=[verification_status]
[arch:db] 结构差异 schedule_blocks: 声明未落地=[] 库有未声明=[all_day,category,description,
          location,plan_id,plan_step_id,protected,recurrence_json,source,title,topic_id]
```

**这就是 requirement 三要核验的 `schedule_blocks` 与 `experience_notes`**：
两者的 Drizzle 声明都**明显落后于真实结构** —— `schedule_blocks` 少声明 11 列
（正是"独立日程"的标题/描述/分类/全天/地点/重复/保护等字段），
`experience_notes` 少声明 `verification_status`。

**未修复原因**：补声明需要改动 `src/db/schema.ts` 并跑一次迁移，
而现有 37 个表根本未声明（Drizzle 只覆盖 22 表）。这是一项系统性工作，
不适合在收口阶段仓促做。已在 `FINAL-AUDIT.md` 登记为最高优先级技术债。

### 3.2 导出通道区分（已明确）

| 通道 | 用途 | 字段策略 |
| --- | --- | --- |
| SQLite 完整灾备 | 停机备份，整库还原 | 全字段（含 WAL checkpoint 校验） |
| JSON 开放导出 | 用户带走自己的数据 | 显式字段投影，敏感列排除 |
| Markdown Vault 导出 | 人可读、可进 Obsidian | 每类实体固定表格列，**不无差别铺开** |
| 多端同步 | 设备间差异 | `TABLE_SPECS` 白名单（敏感列排除） |

**独立日程导出改进（部分完成）**：`markdownVaultExport.ts` 的日程索引已从 7 列扩到
17 列（标题 / 描述 / 分类 / 全天 / 地点 / 重复规则 / 保护标记 / 主题 / 计划），
渲染也改为包含这些列。

**但 SC-10 用例仍然失败** —— 根因尚未定位（怀疑另有 `tableExists` 分支或 snapshot 过滤导致
日程索引文件未生成）。**因此不标记为已修复**，仍在 pending 红名单。

---

## 四、仓库结构整理

### 4.1 实际清点（本轮实测，非推测）

| 目录 | 文件数 | 可达性结论 |
| --- | --- | --- |
| `src/client/pages/` | 11 | 历史页面，仍被路由引用（正式兼容路由），**保留** |
| `src/client/v2/prototype/` | 3 | 开发期原型，**保留**（独立构建能力） |
| `src/client/competition/` | 8 | 比赛演示页，保留独立入口 |
| `src/client/desktop/` | 6 | 桌面模式专用（草稿/工作区），**在用** |
| `integrations/` | 4 | Hob 插件桥，见 §4.2 |
| `output/` | 32 | **构建产物目录**，应加入 `.gitignore` 而非归档 |

### 4.2 Hob 插件桥：单一权威源

要求："只保留一个权威源文件，组包时生成分发副本，安装脚本不应反向修改仓库源文件"。

**本轮未执行任何搬迁**。原因：需要先确认组包脚本与安装脚本的真实读写方向，
贸然移动会破坏「安装后无法还原」的风险面。已登记为遗留项（F-FU-3），
并在 `FINAL-AUDIT.md` 写明验收标准。

### 4.3 未做归档

`docs/archive/` **尚未创建**。历史阶段报告（ARCH-001A…001E）目前平铺在
`docs/architecture/reports/`，它们**已经是历史记录但看起来像当前实现** ——
这正是要求禁止的。已登记为 F-FU-1（高优先级）。

---

## 五、测试与脚本整理

### 5.1 实际结构（未搬迁，如实登记）

当前 `tests/` 是**按治理阶段**组织的（`arch001` / `sync001` / `diary001` / `agent001` / `boot003d`），
不是要求的 `unit/ integration/ contracts/ desktop/ sync/ privacy/ e2e/ fixtures/`。

**本轮未搬迁**，理由：

- 搬迁需要同步改 `package.json` 的 12 个 npm scripts、架构扫描器的 `SCAN_ROOTS`、
  `tests/arch001/_harness.ts` 的相对路径、以及所有 Python 验收入口的路径引用；
- 任何一处漏改都会让测试**静默不执行**（比失败更危险）；
- 收口阶段的首要目标是"数字可信"，不是"目录好看"。

已新增 `docs/architecture/TESTING.md` 明确记录**当前真实结构**与门禁，
供贡献者按现状使用。目录重组登记为 F-FU-2。

### 5.2 单库恢复 vs 整包恢复

已核实两个命令确实分离（`package.json`）：

| 命令 | 作用 |
| --- | --- |
| `npm run backup:offline` / 界面「停机备份」 | 单库 + 附件，**不**含程序本身 |
| `npm run restore:*`（经 `offlineBackup.restoreOfflineBackup`） | 恢复整包（库 + 附件 + 清单校验 + pre-restore 安全回滚点） |

修复未完成时**阻断写入并保留恢复前安全备份**（ARCH-001C 的四态模型）。

### 5.3 隔离门禁未解除

`SHINIAN_TEST_MODE=1` + 显式路径的要求**原样保留**；本轮新增的
`scripts/arch/buildApiContractBaseline.mjs` 也必须显式给出全部路径才允许运行（已实测）。

---

## 六、贡献者文档

### 已写（4 篇，真实内容）

| 文档 | 覆盖需求 |
| --- | --- |
| `docs/architecture/OVERVIEW.md` | ①项目目录 ②启动模式 ③数据位置 |
| `docs/architecture/TESTING.md` | ⑩如何运行可信测试（含"哪些数字不可信"） |
| `docs/architecture/SYNC.md` | ⑧如何新增同步实体（含引用策略表、两遍应用） |
| `docs/architecture/reports/ARCH-001F.md`（本文） | 治理结论 |

### 未写（如实登记）

`CONTRIBUTING.md`、`RUNTIME.md`、`DATABASE.md`、`AI-SECURITY.md`、
`AGENT-INTEGRATION.md`、`decisions/`、`archive/`、以及根 `README.md` 的更新
**均未完成**。

要求里的 10 个"10 分钟能理解"的问题中，**已覆盖 4 个**（1、2、3、10），
未覆盖 6 个（4 新增页面、5 新增领域 API、6 新增迁移、7 新增 MCP 工具、
8 新增同步实体已在 SYNC.md 覆盖、9 安全红线分散在既有文档）。

---

## 七、最终验收数据

完整的全仓审计见 `docs/architecture/FINAL-AUDIT.md`。摘要：

| 指标 | ARCH-001A 基线 | 现在 | 变化 |
| --- | --- | --- | --- |
| 模块数 | 359 | **392** | +33 |
| 依赖边 | 1,363 | **1,429** | +66 |
| 跨层违规 | 0 | **0** | — |
| 运行时循环 | 3 组 | **1 组** | −2 ✅ |
| ≥1000 行文件数 | 60 | **59** | −1 |
| 测试数 | 424 | **520** | +96 |
| 数据库表 / 触发器 / 迁移 | — | 60 / 58 / 35 | — |
| API 契约覆盖率 | 未测量 | **35.3%**（97/275 typed） | 首次可核对 |

---

## 八、剩余技术债（按优先级）

| 编号 | 债务 | 严重度 |
| --- | --- | --- |
| F-FU-1 | `docs/archive/` 未建；历史报告平铺在 reports/ 冒充当前实现 | **P0** |
| F-FU-2 | `tests/` 与 `scripts/` 目录未按 unit/integration/… 重组 | P1 |
| F-FU-3 | Hob 插件桥尚未收敛为单一权威源 | P1 |
| F-FU-4 | FTS5 仍全量重建 + 异常被吞（`catch {}`） | P1 |
| F-FU-5 | Drizzle 只声明 22/60 表；`schedule_blocks` 少 11 列 | P1 |
| F-FU-6 | SC-04b 需重建 attempts + 依赖视图 | P1 |
| F-FU-7 | SC-10 导出根因未定位 | P1 |
| F-FU-8 | 6 篇架构文档未写 | P1 |
| E-FU-1 | 视觉回归未自动化（001E 遗留） | P0 |
| E-FU-2…6 | 首页 7,927 行、API 分域 0/9、CSS 未重组 | P1 |

---

## 九、结论

本阶段**只完成了收口工作的一部分**，准确表述是：

- ✅ 同步引擎的结构性改进（协议层 + 引用策略表 + 两遍应用 + 待补全表），
  并**真实修复了 2 个 P0/P1 级静默数据丢失缺陷**（SC-03a、SC-04a），有回归用例保护；
- ✅ FTS5 现状核实、Schema 漂移量化、导出通道职责界定；
- ✅ 4 篇贡献者文档（真实内容，非模板）；
- ❌ 2 个缺陷仍红（SC-04b、SC-10）；
- ❌ 目录重组（tests/scripts/docs/archive）、Hob 桥收敛、FTS 增量、Drizzle 补声明**均未做**；
- ❌ 6 篇要求文档未写。

以"收口"的标准衡量，**本阶段未达到完成状态**。我不把上述未做项标记为完成。
