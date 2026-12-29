# ADR 0005 · 隐私清洗下沉到数据库触发器，而不是读路径

| 项 | 值 |
| --- | --- |
| 状态 | 已采纳（ARCH-001B B2） |
| 日期 | 2026-12-14 |
| 相关 | `drizzle/migrations/0028_growth_diaries.sql`、`0029_fts5_search.sql`、`0032_diary_derived_privacy_scrub.sql`、`src/server/diaryService.ts` |

## 背景

"删掉来源后，摘录不得残留"这条要求，最初实现是在**读路径**上：用户再次打开日记时，
`diaryService` 重算并把来源摘录清掉。

实测发现它**漏掉了三类派生副本**：

1. `growth_diary_sources`（来源行本身）—— 0028 的 `scrub_diary_sources_on_*` 覆盖了；
2. `growth_diaries.ai_draft_json` 里的 `sourceRefs[].excerptSnapshot`（AI 草稿快照）—— **没覆盖**；
3. `growth_diary_revisions.sources_json`（每一版不可变修订的来源快照）—— **没覆盖**。

于是出现了最糟糕的情况：**删除来源后只要不再打开那篇日记，摘录就一直留在库里，
并随导出与同步扩散。** 读路径清洗的语义缺陷是本质性的 —— 它把"不留残留"这条**数据不变量**
实现成了"某些访问路径上的副作用"。

## 决策

在**同一个事务里**、由数据库触发器完成清洗，不依赖任何读路径：

- `0032` 新增 8 个 `derived_scrub_revisions_on_*`（captures / experience_notes / attempts / topics /
  resources / memories / schedule_blocks / stage_reviews）：把匹配条目的 `excerptSnapshot` 置 NULL、
  `title` 改为「原始来源已删除」、`href` 置 NULL、`sourceStatus` 置 `deleted`；
- 同时把 `ai_draft_json` 的摘要/要点/不确定项清空并置 `invalidated: true` + 原因；
- 新增 1 个 `fts_drop_on_diary_body_cleared`：正文从非空变空时摘除 FTS 行（否则"已清空"的内容仍能被搜出来）；
- **只清未确认正文**：`origin = 'ai_draft' AND status = 'draft_generated'`；
  **绝不改动**用户已确认正文与手写反思（`user_reflection`）；
- 只新增触发器，**不修改已发布迁移**（0028/0029 原样保留）；触发器统一 `derived_` 前缀，不覆盖既有命名空间。

## 后果

**正面**

- "不留残留"变成**结构保证**：删除事务提交即清洗完成，与用户是否打开日记无关；
- 导出与同步天然拿不到已删内容（它们读的就是被清洗后的值）；
- 对**升级前的遗留数据**同样生效（触发器在升级后即挂在表上）——
  `INDEPENDENT-AUDIT-001A-F.md` 补-2 实测：来源摘录置空 `true`、`source_status=deleted`、
  草稿/修订仍含秘文 `false`、用户确认正文与手写反思保留 `true`。

**负面 / 代价**

- **触发器是"看不见的逻辑"**：逻辑藏在 SQL 里，评审与排障难度高于 TS；
  调试只能靠"删一行看哪些表变了"。
- 三条 UPDATE 语句 × 8 张源表 = 大量重复 SQL（每张表一份），维护成本高；
- 触发器数量成为需要护栏的资产：当前 tenant 库共 **58** 个触发器，`SI-05` 守护"不得回退、不得改成空壳"；
- 护栏曾经被削弱过一次，后来又收紧：审计（`INDEPENDENT-AUDIT-001A-F.md` §三-2）记录
  `safetyInvariants.test.ts` 把精确数量断言改成 `>= 49`，而基线 JSON 可由 `arch:db` 重生成
  ⇒ "删触发器 + 重生成基线"不会被拦（NEW-P0-2）。**当前工作副本（2026-12-14 15:06）**已改为
  精确相等 `EXPECTED_TENANT_TRIGGER_COUNT = 58` + 逐名比对，但**未提交、未跑闸门验证**
  —— 所以这条代价仍然存在：**"触发器数量"是需要人守的资产，改动必须显式改常量并说明理由。**
- 只清"派生副本"意味着：如果有人新增了第四类派生副本而忘了加触发器，问题会以同样形式重现。

## 替代方案（均不采纳）

| 方案 | 为什么不选 |
| --- | --- |
| 继续在读路径清洗，但补齐所有入口 | "所有入口"不可枚举；漏一个就是静默残留（已发生过） |
| 定时任务扫描孤儿摘录 | 窗口期内仍会残留，且导出/同步可能先发生；还需要调度、租约、断点 |
| 干脆不存摘录快照（只存 ref） | 会破坏"历史版本可回看当时素材"的产品语义；且 AI 草稿需要快照才能解释来源 |
| 加密存储 + 按需解密 | 复杂度高，且"删了却在密文里"仍是合规问题 |

## 证据

- `drizzle/migrations/0032_diary_derived_privacy_scrub.sql`：文件头列出三类派生副本与四条设计约束；
  8 个 `derived_scrub_*` + 1 个 `fts_drop_on_diary_body_cleared`。
- `docs/architecture/baseline/db-invariants.json#tenant.triggers`：实测 58 个触发器（含上述 9 个）。
- 回归：`tests/arch001/scenarios/b2-deleted-source-privacy.test.ts`、`s02-source-deletion-residue.test.ts`、
  `tests/diary001`。
- 升级路径实测：`INDEPENDENT-AUDIT-001A-F.md` 补-2。
- 官方表述：`FINAL-AUDIT.md` §8「封条/账本/发送前复查 … 隐私清洗触发器」。
