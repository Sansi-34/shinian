# ADR 0002 · 日记「同日不同 UUID」冲突：双方保全 + 冲突登记，不做后写覆盖

| 项 | 值 |
| --- | --- |
| 状态 | 已采纳（ARCH-001B 修复，ARCH-001F 沿用） |
| 日期 | 2026-12-14 |
| 相关 | `src/server/syncDiaryConflict.ts`、`src/server/syncEngineService.ts`、表 `sync_conflicts` |

## 背景

成长日记有**自然业务键**：`(scope_type, period_key, COALESCE(topic_id,''))` —— 即"某天的日记只有一篇"。
但两台设备各自离线写同一天时，会生成两个**不同 UUID** 的 `growth_diaries.id`，业务键相同、主键不同。

旧实现按主键 UPSERT：远端那条插入时命中 UNIQUE 业务键约束，处理方式是"丢弃/覆盖"，
于是**本机当天写的那篇被静默删除**（缺陷 SC-01 / 原 P0-09）。用户看不到任何提示，
这正是"最坏的一种数据丢失"：没有报错、没有冲突记录、无法恢复。

## 决策

1. 落库前用 `findSameDayDiary()` 按**业务键**（不是主键）查是否已有同一天日记；
2. 若存在且主键不同 ⇒ **双方都保留**：
   - 本机那一行**原样不动**；
   - 远端的正文 + 反思另存为一条冲突副本（`id = cap-diary-conflict-<seed>`）；
   - 在 `sync_conflicts` 登记一条冲突（`conflict_copy_id`、双方 revision、摘要），等主人裁决；
3. 冲突 id 与副本 id 都由 `sha256(实体 + 业务键 + 双方版本)` **确定性派生** ⇒ 重复推送/断线重试
   只会命中同一条记录，不会越积越多（幂等）；
4. 编辑 vs 删除：删除前若含用户确认正文/手写反思，先保全副本再删。

## 后果

**正面**

- 数据丢失从"静默"变成"可恢复 + 可见"：用户能在界面上看到冲突并合并。
- 幂等派生 id 让"重复推送把冲突刷成 N 份"不会发生。
- 与"删除墓碑"语义分离：冲突不写墓碑，因此不会被当成"用户删了"。

**负面 / 代价**

- 会出现"多出来的副本行"（`cap-diary-conflict-*`），需要用户裁决或后续自动化合并；
  未裁决的冲突会一直留在库里（`resolved` 标记）。
- 需要额外的表（`sync_conflicts`）与 UI（`/api/settings/sync/conflicts/:id/resolve`）。
- 冲突模块必须独立成文件（`syncDiaryConflict.ts`），否则会加剧 `syncEngineService` 的巨石问题
  （该文件注释明确写了这一点）。

## 替代方案（均未采纳）

| 方案 | 为什么不选 |
| --- | --- |
| 后写覆盖（last-write-wins） | 直接删掉用户当天写的内容；不可能接受 |
| 先写覆盖（first-write-wins） | 同样是静默丢数据，只是丢的是另一台设备的 |
| 合并两份正文（自动拼接） | 自动改写用户正文，属于伪造内容；且无法判断哪句是"最终想说的" |
| 让主键变成业务键（UUID 换成日期） | 主键语义被历史数据锁死，迁移风险高；且主题维度的日记会撞键 |

## 证据

- `src/server/syncDiaryConflict.ts#preserveDiaryBusinessKeyConflict`（确定性 `conflictId`/`copyId`、幂等）。
- `docs/architecture/SYNC.md` §4 冲突策略表第 2 行。
- `tests/arch001/scenarios/s01-diary-sync-conflict.test.ts`（SC-01 已转正）、`b1-diary-sync-conflict.test.ts`（B1-01…06）。
- `tests/arch001/pending/expected-failures.json#resolvedItems`：`SC-01 … resolvedIn: ARCH-001B`。

