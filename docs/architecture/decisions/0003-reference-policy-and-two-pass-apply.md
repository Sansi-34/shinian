# ADR 0003 · 同步引入「引用策略表 + 待补全引用两遍应用」

| 项 | 值 |
| --- | --- |
| 状态 | 已采纳（ARCH-001F） |
| 日期 | 2026-12-14 |
| 相关 | `src/server/sync/protocol/entityTypes.ts`、`src/server/sync/entities/referencePolicy.ts`、`src/server/sync/apply/pendingRefs.ts`、迁移 `0033_sync_pending_refs.sql` |

## 背景

同步是**乱序**到达的，而 SQLite 外键是**立刻**检查的。仓里真实存在两条约束：

```
topics.next_attempt_id TEXT REFERENCES attempts(id)
attempts(plan_id, plan_revision) REFERENCES plan_versions(plan_id, revision)
```

同一批次里 `topic`（UPSERT_ORDER=2）早于 `attempt`（=5），所以写 topic 时 attempt 还不存在。
旧实现在 `sanitizeForeignKeys` 里对**每个外键列做同一件事**：父不存在 → 置 NULL。

这把三种完全不同的语义混成一种：

- **必填父**（`attempt.capture_id`、`topic_member.*`）：置 NULL 会落孤儿行（SC-04a，界面上看不到归属却会出现在导出里）；
- **软引用**（`topic.next_attempt_id`、`attempt.topic_id`、`diary.topic_id`）：置 NULL 是
  **永久丢掉一条用户数据的归属关系**，不报错、不留记录（SC-03a）；
- **本地专属引用**（`attempt.plan_id/plan_step_id/plan_revision`）：父实体根本不在同步范围内，
  置 NULL 等于"每次跨设备同步都切断一次计划→尝试的跨页依赖"（SC-04b）。

## 决策

1. **引用策略表**（`referencePolicy.ts`）：每个跨实体引用列必须显式归类为
   `required`（父缺失 → 整行跳过 + 计 `skipped` + 原因）、`deferred`（父缺失 → 写 NULL 并登记，
   父到达后自愈）、`local-only`（**永不触碰**，连存在性都不查）。
   未登记的列默认按 `deferred`（宁可不破坏数据）。
2. **两遍应用**（同一事务内）：
   - 第一遍：按 `UPSERT_ORDER` 落库；`deferred` 引用写 NULL，原值登记到 `sync_pending_refs`；
   - 第二遍：全部实体落库后 `completePendingRefs()` 回填父已到达的引用。
3. **协议常量抽成叶子**（`protocol/entityTypes.ts`）：`SYNC_ENTITY_TYPES` / `UPSERT_ORDER` /
   `SYNC_ENTITY_TABLES`，零依赖，供策略表、诊断、导出、测试共用。
4. **待补全引用与删除墓碑用两套语义、两处存储**：`sync_pending_refs`（"还没到"）与
   `sync_changelog` 里 `op='delete'` 的删除记录（"用户删了"，由 0031 的 `sync_log_*_del` 触发器写入）绝不混用。
   > 注：文档与 0033 的注释里出现过 `sync_tombstones` 这个名字，但**仓内没有这张表**
   > （`db-invariants.json#syncTables` 只有 `sync_apply_guard` / `sync_changelog` /
   > `sync_remote_state` / `sync_conflicts`）。墓碑是"行"，不是"表"。

## 后果

**正面**

- 两个静默数据丢失缺陷被真实修复（SC-03a、SC-04a），并有先红后绿的回归用例；
- 乱序/跨页/断线重试都能自愈；重复推送幂等（`sync_pending_refs` 主键冲突即更新）；
- 同步结果可**如实回报**（`skipped` / `deferred` / `localOnlyPreserved` 三类诊断），
  测试可以断言"确实保留了"，而不是"碰巧没触发"。

**负面 / 代价**

- 多一张表（0033 迁移）、多一遍扫描（性能成本随批次大小线性增长）；
- 策略表是"必须维护的知识"：新增同步实体时**必须**登记每个引用列，否则默认 `deferred` 可能不是最优；
- 不能修掉 `SC-04b`：它来自**硬外键设计矛盾**（参与同步的表指向本地专属表），
  策略表只能让数据不被静默清空的最保守选择是 `local-only`，而硬外键仍会让"保留"失败 ——
  所以 SC-04b 至今在 pending 红名单，修法必须是 schema 手术（重建 `attempts`，先处理视图
  `workspace_node_topics`）。
- `syncEngineService` 因此净增长（`FINAL-AUDIT.md` §2：+157 行，其中约 70 行是解释"为什么不能留悬空引用"）。

## 替代方案（均未采纳）

| 方案 | 为什么不选 |
| --- | --- |
| 关掉 SQLite 外键（`PRAGMA foreign_keys = OFF`）做整批同步 | 全局削弱完整性保证；一个 bug 就能写入孤儿，且此后无人能发现 |
| 先按依赖拓扑排序，父先落库 | 真实数据里有**环**（`topic ↔ attempt` 互指），拓扑排序无解 |
| 只写 NULL + 不做第二遍 | 就是旧实现，SC-03a 会重现 |
| 对 `local-only` 列也查存在性 | `plan_steps` 根本没有独立表（是 `plans` 内 JSON），查了会抛 `no such table`，把正常同步变硬失败（真实踩过的坑） |

## 证据

- `src/server/sync/entities/referencePolicy.ts` 文件头的三语义表 + `ENTITY_REFERENCE_RULES`。
- `src/server/sync/apply/pendingRefs.ts` 文件头"为什么必须两遍"与"与删除墓碑的区别"。
- `drizzle/migrations/0033_sync_pending_refs.sql`（新表 + 索引）。
- 回归：`s03a-topic-next-attempt-batch.test.ts`、`s04a-attempt-orphan.test.ts`、`s03b-*`、`tests/sync001`。
- `docs/architecture/SYNC.md` §2/§3/§6；`tests/arch001/pending/expected-failures.json` 的 `SC-04b` 条目（未修）。
