# 客户端样式层叠分析（ARCH-001E · 要求五前置调查）

> 结论先行：**当前 CSS 层叠关系是"靠导入顺序维持"的强耦合结构，任何重排都会立刻改变整个界面。**
> 因此本阶段**只做分析、不做替换**。下面的清单是后续拆分的安全前提。

## 1. 真实导入顺序（= 层叠优先级，后者覆盖前者）

| 序 | 文件 | 导入位置 | 体量 |
| --- | --- | --- | --- |
| 1 | `src/client/gz-tokens.css` | `main.tsx:4` | 25.8 KB |
| 2 | `src/client/styles.css` | `main.tsx:5` | **181.3 KB** |
| 3 | `src/client/gz-pages.css` | `main.tsx:6` | 92.9 KB |
| 4 | `src/client/experience-notes.css` | `main.tsx:7` | 7.5 KB |
| 5 | `src/client/home-first-screen.css` | `main.tsx:8` | 23.4 KB |
| 6 | `src/client/ui-motion.css` | `main.tsx:11` | 5.8 KB |
| 7 | `src/client/graph-motion.css` | `main.tsx:12` | 1.8 KB |
| 8 | `src/client/v2/tokens.css` | `App.tsx:15` | 14.5 KB |
| 9 | `src/client/v2/legacy-cosmos.css` | `App.tsx:16` | 19.3 KB |

另有 60+ 个 CSS Modules，按组件作用域生效，不参与全局层叠竞争。

## 2. 关键风险：44 个变量在两个 tokens 文件里被**重复定义且取值不同**

`gz-tokens.css` 定义 139 个变量，`v2/tokens.css` 定义 140 个，**其中 44 个同名但取值不同**：

| 变量 | gz-tokens（浅色体系） | v2/tokens（深色体系） |
| --- | --- | --- |
| `--paper` | `#f6f4ef` | `#191a1e` |
| `--paper-card` | `#ffffff` | `#212328` |
| `--ink` | `#18181b` | `var(--site-fg, #f2f2f5)` |
| `--accent` | `#18181b` | `var(--site-accent, #3898ff)` |
| `--sp-1` | `2px` | `4px` |
| `--sp-4` | `12px` | `calc(16px * var(--site-space, 1))` |
| `--fs-body` | `0.95rem` | `calc(13.5px * var(--site-type, 1) * …)` |
| `--shadow-card` | 浅色柔和阴影 | `0 6px 22px rgba(0,0,0,.25)` |

因为 `v2/tokens.css` **后导入**，实际生效的是它的值 —— 这正是 V2 界面呈现深色的原因。

**这意味着：**
- ❌ 不能合并两个 tokens 文件（会丢失一整套配色）；
- ❌ 不能调整导入顺序（会退回浅色体系，全站视觉崩坏）；
- ❌ 不能"去重"同名变量（等于删除浅色或深色体系）；
- ✅ 只能按"新增独立命名空间"的方式逐步收敛（例如新变量加 `--v3-` 前缀）。

`:root` 块数量：`gz-tokens.css` 3 个、`v2/tokens.css` 14 个（含主题/密度/窄屏等条件块）。
这进一步说明**变量作用域不是单一的**，不能用"一个文件一个 :root"的直觉去重构。

## 3. 目标结构的映射方案（分步、可回滚）

用户建议的目标结构 `styles/{reset,tokens,base,legacy,motion}.css`，在不改变视觉的前提下只能这样达成：

| 目标文件 | 现有来源 | 可行性 | 约束 |
| --- | --- | --- | --- |
| `reset.css` | `styles.css` 开头的 reset 段 | 中 | 必须先证明 reset 段与后续规则无顺序依赖 |
| `tokens.css` | `gz-tokens.css` + `v2/tokens.css` | **低** | 44 个同名变量冲突；须先建立命名空间隔离 |
| `base.css` | `styles.css` 的通用排版段 | 低 | 与具体类名高度交织 |
| `legacy.css` | `legacy-cosmos.css` | 高 | 已是独立文件，仅需移动位置 |
| `motion.css` | `ui-motion.css` + `graph-motion.css` | **高** | 两者互不依赖，可先合并 |

**建议执行顺序**（风险从低到高）：`motion.css` → `legacy.css` → `reset.css` → `base.css` → `tokens.css`。

`tokens.css` 必须**最后**做，且需要先产出"当前生效值快照"（逐变量记录 computed value），
否则无法证明合并没有改变任何取值。

## 4. 本阶段实际改动：零

- 未新增、未删除、未移动任何 `.css` 文件；
- 未修改任何变量取值、选择器、`!important`、动效参数、尺寸与滚动行为；
- 由 `tests/arch001/scenarios/e-api-css.test.ts` 的 **E23/E24** 锁定：
  - 五个关键全局样式文件必须仍存在；
  - `v2/tokens.css` 必须仍定义 `:root` 且仍含颜色变量；
  - 全仓 `!important` 总数必须 > 0 且 < 400（批删或暴涨都会失败）。
