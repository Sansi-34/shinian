# ADR 0006 · `test:arch001:pending` 采用「双向严格」闸门

| 项 | 值 |
| --- | --- |
| 状态 | 已采纳（ARCH-001A） |
| 日期 | 2026-12-14 |
| 相关 | `scripts/arch/runPendingRegression.mjs`、`tests/arch001/pending/expected-failures.json`、`docs/architecture/TESTING.md` |

## 背景

项目最严重的历史问题不是"有缺陷"，而是**把未修复的缺陷写成已修复**：
`INDEPENDENT-AUDIT-001A-F.md` §三-4 记录 ARCH-001B 报告把 P0-04/05/06 列入本阶段范围却未交付、也未标注。

对"已确认但未修复"的缺陷，只有三种朴素做法，都有害：

1. **把复现用例混进 `npm run test:unit`**：测试必然红，唯一的出路就是把断言改弱或跳过 —— 正是铁律禁止的；
2. **干脆不跑这些用例**：缺陷被遗忘，下次没人知道它存在；
3. **删除用例**：等于隐藏缺陷（`TESTING.md` §6 明确列为"不可信的验证方式"）。

## 决策

把"当前到底有多少个已知失败、分别是哪几个"变成**可执行的事实**：

- 复现用例放在 `tests/arch001/pending/`，清单在 `expected-failures.json`（逐条登记缺陷、根因、修法、阶段、严重度）；
- `npm run test:arch001:pending` 跑这些用例，并用**双向严格**比对：
  - **出现未登记的新失败** → exit 1（禁止悄悄新增缺陷）；
  - **登记过的用例开始通过** → exit 1（强制把它移出 pending、升级为正式回归，并更新清单）；
  - **登记的用例既没通过也没失败**（被删/改名）→ exit 1；
  - 与清单完全一致 → exit 0。
- 闸门**只在集合层面通过**，不要求用例变绿 —— "红名单被如实承认"本身就是通过条件。

## 后果

**正面**

- 唯一能防住「把未修复的当已修复」的机械手段：修复必须伴随"移出 pending"这个**显式动作**；
- 新增缺陷不能悄悄混进来（未登记失败即 exit 1）；
- 该闸门已并入 `npm run test:unit` 的第 10 环，本地与 CI 都会跑。

**负面 / 代价**

- **`npm run test:unit` 不是"全绿"**：它包含一个"预期红"的闸门。
  新人第一次看到 `2 fail` 或"必须失败"会困惑 —— 所以 `TESTING.md` 与 `CONTRIBUTING.md` 都专门解释。
- 修复者必须同时改三处（移文件、改清单、可能改基线），漏一处就红。
- 清单本身可能**过期**：实测发现 `FINAL-AUDIT.md` §10 说"pending 红名单 2 项（SC-04b、SC-10）"，
  而 `expected-failures.json` 现在只有 **1** 项（SC-10 已在 ARCH-001F 修复并转正为
  `s10-standalone-schedule-export.test.ts`，见 `resolvedItems`）。**文档与清单会漂移，
  所以闸门读的是清单，不是文档。**
- 闸门依赖 `--test-reporter=tap` 的输出格式解析（`^not ok N - name`）：Node 测试报告器格式变化会让它误判，
  这是隐式耦合。

## 替代方案（均不采纳）

| 方案 | 为什么不选 |
| --- | --- |
| 只跑、不比对（"看看有几条红"） | 人工比对必然腐烂；没人会记得上一轮是 2 条还是 3 条 |
| 只禁止新增失败（单向） | 修好了却不移出 pending 就会静默腐烂（"永久红名单"） |
| 把缺陷写成 `test.todo` / `.skip` | 报告里显示"跳过"，看起来像没事；且审计明确禁止 |
| 用 issue 跟踪而未进仓库 | 仓库外的事实不参与 CI，克隆后即丢失 |

## 证据

- `scripts/arch/runPendingRegression.mjs`：文件头列出三种做法的问题与"第三种做法"；实现比对逻辑
  （`unregisteredFailures` / `unexpectedPasses` / `missing`）。
- `tests/arch001/pending/expected-failures.json`：`expectedFailures` 参与闸门，`resolvedItems` 仅历史说明。
- 本轮实跑输出（`2026-12-14 15:05`）：

```
[arch:pending] 执行 1 个用例文件：失败 1 / 通过 0 / 清单登记 1
[arch:pending] 通过：已知缺陷集合与清单完全一致，未扩大、未偷偷修复。
[arch:pending] 当前红名单：
  · [P1 → ARCH-001G（schema 手术）] SC-04b 尝试引用的计划不在同步白名单内时，plan_id 不得被静默清空
```

- `docs/architecture/TESTING.md` §3「pending 红名单的机制（重要）」。

