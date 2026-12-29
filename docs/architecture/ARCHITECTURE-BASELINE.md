# 拾念 SHINIAN · 架构基线（SHINIAN-ARCH-001A）

> 本文件是**机器生成 + 人工解读**的架构清单。所有数字都可以用一条命令复现：
> `npm run check:architecture`（摘要）或 `node scripts/arch/lib/archGraph.mjs`（完整图谱见
> `docs/architecture/baseline/arch-map.json`）。
>
> 基线 commit：`1667c62`　｜　扫描器：`scripts/arch/lib/archGraph.mjs`（TypeScript AST）
> 　｜　图谱 schemaVersion：2

---

## 一、扫描范围与方法

### 1.1 覆盖范围

| 根目录 | 文件数 | 进入模块图 | 说明 |
| --- | ---: | :---: | --- |
| `desktop/` | 22 | ✅ 20 | Electron 主进程、preload、Vault 生命周期、构建工具 |
| `src/client/` | 219 | ✅ 150 | React 19 渲染进程（含 66 个 CSS，不建边） |
| `src/server/` | 84 | ✅ 84 | Fastify 5 领域服务与路由 |
| `src/db/` | 5 | ✅ 5 | 连接、迁移执行器、打开门禁、schema |
| `src/core/` | 4 | ✅ 4 | 运行时基座（模式、网络策略、Core 入口） |
| `integrations/` | 4 | ✅ 1 | Hob 原生插件桥接（其余为 json/svg 资产） |
| `scripts/` | 117 | ✅ 48 | 运维 / e2e / CI 工具（61 个 .py、5 个 .ps1 不建边） |
| `tests/` | 35 | ✅ 47 | Node 专项测试（含新增 arch001） |
| `drizzle/` | 39 | ⛔ 仅清单 | 34 个 .sql + 5 个 meta json；由 dbBaseline 解析 |
| `docs/` | 50 | ⛔ 仅清单 | 46 md + 4 json |
| `ci/` | 4 | ⛔ 仅清单 | Dockerfile.test、entrypoint.sh、白名单、README |

合计进入模块图 **359 个模块 / 199,975 行**。

### 1.2 为什么用 TypeScript AST 而不是正则

任务书要求区分「运行时静态依赖 / 动态导入 / 纯类型依赖」。正则做不到这一点，而且会犯两类错：

1. **字符串里的假 import**：`'http://x'` 中的 `//` 被当成行注释，把后面真实代码整行吞掉 → 漏边；
2. **默认导入被误判成类型导入**：`import GraphCanvas, { type GraphCanvasHandle } from './graph/GraphCanvas'`
   里具名绑定全是 type，但默认导入是**值绑定**。本仓库真有这种写法，v1 正则/半 AST 版本因此
   把 `GraphCanvas.tsx`（1700 行）误报成「孤立模块」，还把 25 条运行时边错记成类型边。
   本版已修复该判定（见 `isTypeOnlyImportClause`），并把这个坑写进注释。

因此本版用 `ts.createSourceFile` + 节点遍历，逐个 `ImportDeclaration` / `ExportDeclaration` /
`CallExpression(import|require)` / `ImportTypeNode` 判定性质。

### 1.3 四类依赖的判定口径

| 性质 | 判定 | 编译后 | 是否计入运行时环 |
| --- | --- | :---: | :---: |
| `static` | `import … from` / `export … from` / `import 'x'`（副作用） | 保留 | ✅ |
| `dynamic` | 表达式位置的 `import('x')` | 保留（拆包） | ✅ |
| `require` | `require('x')` / `import x = require('x')` | 保留 | ✅ |
| `type-only` | `import type` / `export type` / 具名绑定全为 type / 类型位置 `import('x').T` | **擦除** | ❌ |

---

## 二、总览

### 2.1 分层规模

| 层 | 行数 | 文件数 | 占比 |
| --- | ---: | ---: | ---: |
| `client`（渲染进程） | 87,417 | 150 | 43.7% |
| `server`（领域服务） | 55,856 | 84 | 27.9% |
| `tool`（scripts） | 25,280 | 48 | 12.6% |
| `desktop`（Electron 外壳） | 14,672 | 20 | 7.3% |
| `test`（tests） | 12,425 | 47 | 6.2% |
| `db`（持久化） | 3,138 | 5 | 1.6% |
| `core`（运行时基座） | 1,053 | 4 | 0.5% |
| `integration`（Hob 插件桥） | 134 | 1 | 0.1% |

### 2.2 依赖总量

```
依赖边 1363 条
  ├─ 唯一模块对 1315
  │    ├─ 运行时 1212
  │    ├─ 纯类型 151
  │    └─ 混合 48（同一对模块既有运行时边又有类型边）
  └─ 按性质：静态 1094 / 动态 118 / require 0 / type-only 151
```

**动态导入 118 条**是一个值得注意的数字：它意味着有 118 处代码路径在运行时才决定加载什么
（`import('./standalone')`、`routePreloader` 的懒加载、`toolExecutor` 的外部 MCP 客户端等）。
这些边在打包时会拆包，因此「运行时可达」不等于「首屏加载」。

### 2.3 分层依赖矩阵（唯一模块对）

| from \ to | client | core | db | desktop | server | test | tool |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **client** | 755 | 0 | 0 | 0 | 0 | 0 | 0 |
| **core** | 0 | 4 | 0 | 0 | **1** | 0 | 0 |
| **db** | 0 | 3 | 3 | 0 | 0 | 0 | 0 |
| **desktop** | 0 | 0 | 0 | 30 | 0 | 0 | 0 |
| **server** | 0 | 8 | 64 | 0 | 287 | 0 | 0 |
| **test** | 1 | 11 | 16 | 28 | 48 | 17 | 1 |
| **tool** | 0 | 0 | 1 | 0 | 2 | 0 | 35 |

**读法**：横向是「谁被依赖」，纵向是「谁依赖谁」。

- `server → client`、`server → desktop`、`db → server/client/desktop`、`client → 任何其它层`
  全部为 **0**。分层方向本身是正确的。
- 唯一的跨层例外是 `core → server` 1 条：`src/core/desktopCoreEntry.ts → src/server/index.ts`，
  它是 Core 子进程的组合根，已在 `LAYER_EDGE_EXCEPTIONS` 中逐条登记理由。
- 真正的耦合压在各层**内部**：`client` 内部 755、`server` 内部 287。

### 2.4 入口点与可达性

| 类别 | 数量 | 清单 |
| --- | ---: | --- |
| 产品构建入口 | 5 | `desktop/main.ts`（package.json#main）、`desktop/preload.cts`（sandbox 要求 CJS）、`src/client/main.tsx`（index.html）、`src/core/desktopCoreEntry.ts`（build:core --entry）、`src/client/standalone/index.ts`（vite --mode standalone） |
| 工具入口 | 21 | npm scripts 里被 `node`/`tsx` 直接执行的 `scripts/*.mjs` 与 `desktop/tools/*.mjs` |
| 入口可达模块 | **236** | 从 5 个产品入口沿运行时边 BFS |
| 孤立模块 | **19** | 既不在产品入口、也不在工具入口的可达集合内（详见 2.5） |
| 未声明入口候选 | **1** | `src/client/competition/main.tsx`（见 2.5） |
| 未被 npm scripts 引用的脚本 | 27 | 由 `.ps1` / CI / 人工调用，静态分析看不到，仅供统计 |

### 2.5 孤立模块（19 个）—— 真实的死代码 / 未登记入口

| 文件 | 判断 |
| --- | --- |
| `src/client/competition/*`（6 个文件） | **未登记的独立构建入口**：由 `competition/build.mjs` 自行打包，vite 配置与 package.json 均未声明。规则 AC-06 会拦住「新增同类文件」 |
| `src/client/components/{CommandSearch,KnowledgePreview,TopicEvidencePanel,TopicMemberPicker,TopicNextStep}.tsx` | 全仓零 import（已逐个 grep 确认），v1 遗留组件 |
| `src/client/components/AskAnswer.tsx` | 仅被上述孤立组件引用，随之一并孤立 |
| `src/client/ThemeSwitcher.tsx` | 全仓零 import（`theme.ts` 仍在被使用，但切换器 UI 未挂载） |
| `src/client/desktop/WorkspaceEntryPage.tsx` | 整页零引用 |
| `src/client/v2/ui/StatusBar.tsx` | 零引用 |
| `src/client/desktop/types.ts`、`src/client/v2/diary/contracts.ts`、`src/client/v2/graph/types.ts` | 类型模块，零引用 |
| `integrations/hob-plugin/bridge.mjs` | 由插件宿主进程加载，不在本仓库构建图内（属正常） |

> 说明：`*.d.ts` 环境声明文件已从孤立统计中排除（它们本来就不被 import）。

---

## 三、循环依赖

全仓 **3 组**循环，其中 **2 组是运行时环**（编译后仍然存在，会带来初始化顺序陷阱）。

### 3.1 运行时环 ①：客户端 17 模块环（最严重）

```
14 个页面 (*V2Page.tsx)  →  V2Shell.tsx
V2Shell.tsx              →  ui/Rail.tsx
ui/Rail.tsx              →  routePreloader.ts
routePreloader.ts        →  14 个页面（全部）
```

- 涉及：`Ask/Experiences/Graph/GrowthDiary/Home/Memories/Plans/Research/Resources/Schedule/Search/Settings/Topics/Workspace` 14 个 `*V2Page.tsx` + `V2Shell` + `ui/Rail` + `routePreloader`。
- 根因：导航栏要「预加载路由」，预加载表又 import 全部页面，页面又 import 外壳。
- 后果：`Rail` 一旦被加载，14 个页面的模块全部进入模块图，**路由级代码分割实际失效**；
  同时任何页面改动都可能通过外壳回环影响其它页面。

### 3.2 运行时环 ②：`toolAuthorization ⇄ toolExecutor`

```
src/server/toolAuthorization.ts  →  src/server/toolExecutor.ts
src/server/toolExecutor.ts       →  src/server/toolAuthorization.ts
```

代码自己承认了这个取舍（`toolAuthorization.ts:42-45`：「两个模块的顶层代码都不读取对方的绑定，
只在函数内调用，因此这个环在 ESM 下是安全的；这是刻意取舍」）。
当前安全，但安全性由「没人往顶层加调用」这条纪律维持，属 ARCH-001F 应收口项。
（`toolRegistry` 侧是 `import type`，编译期擦除，**不构成**运行时环——本版扫描器已正确区分。）

### 3.3 含类型边的环 ③：`client/desktop/status.ts ⇄ workspace.ts`

两个文件互相 import，其中一部分是类型引用。运行时环里不含它，但类型层仍然成环，
会让类型推断在某些路径上退化为 `any` 或报循环引用。

---

## 四、重点文件核实

任务书点名的 14 个文件，逐个给出实测指标（`出度` = 它 import 了多少模块；`入度` = 多少模块 import 它）：

| 文件 | 行数 | 出度 | 入度 | 静态 | 动态 | 纯类型 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `src/client/v2/HomeV2Page.tsx` | 8,035 | 30 | 0 | 29 | 0 | 2 |
| `src/client/v2/MemoriesV2Page.tsx` | 2,509 | 12 | 0 | 12 | 0 | 1 |
| `src/client/v2/home/conversationStore.ts` | 1,630 | 4 | 0 | 2 | 0 | 3 |
| `src/client/api.ts` | 3,792 | 2 | **71** | 0 | 1 | 1 |
| `src/client/types.ts` | 4,700 | **0** | **87** | 0 | 0 | 0 |
| `src/server/index.ts` | 1,896 | **40** | 0 | 40 | 0 | 0 |
| `src/server/workspaceRoutes.ts` | 1,382 | 21 | 0 | 21 | 0 | 0 |
| `src/server/aiProvider.ts` | 1,557 | 5 | 15 | 5 | 0 | 1 |
| `src/server/toolExecutor.ts` | 1,124 | 6 | 0 | 6 | 0 | 0 |
| `src/server/toolAuthorization.ts` | 608 | 5 | 0 | 4 | 0 | 1 |
| `src/server/mcpServerService.ts` | 1,813 | 16 | 0 | 16 | 0 | 0 |
| `src/server/syncEngineService.ts` | 1,373 | 9 | 0 | 9 | 0 | 0 |
| `desktop/main.ts` | 3,867 | 13 | 0 | 13 | 0 | 6 |
| `desktop/vaultManager.ts` | 2,499 | 2 | 0 | 2 | 0 | 0 |

**解读**：

- `types.ts` 出度 0、入度 87 —— 它是全仓最大**叶子节点**：只被依赖，不依赖任何人。
  这既是优点（无耦合），也是风险（它成了事实上的「契约层替身」，却与真正契约无关，见 P0-07）。
- `api.ts` 入度 71 —— 71 个模块直接依赖这个 3,792 行的门面，任何签名改动都会波及全前端。
- `index.ts` 出度 40 —— 全仓最高，是耦合中心（装配根 + 业务模块 + 运维脚本三合一）。
- `vaultManager.ts` 出度仅 2 —— 结构上很干净（只依赖 `vaultTypes` 与 `keyStore`），
  问题不在依赖关系而在 2,499 行的职责密度。
- `HomeV2Page.tsx` 出度 30、入度 0 —— 它是页面的终点：30 个依赖说明它一个人干了整条链路。

---

## 五、领域级依赖（层内耦合）

层间方向是干净的，风险全在层内。按文件名首词机械划分领域后统计**跨领域边**：

| 作用域 | 跨领域边 | 说明 |
| --- | ---: | --- |
| `server` | 290 | 领域服务互相调用（`topic → experience`、`next → schedule` 等） |
| `client` | 790 | 页面 / store / ui 互相引用（含 17 模块环） |

方向性禁令（`DOMAIN_RULES`）当前**零违反**：

- `DOM-01`：领域服务不得反向依赖 `sync` / `mcp` / `tool` / `agent` —— 0 违反。
  说明同步与 Agent 层确实是「只编排、不被编排」，可以独立演进。
- `DOM-02`：AI 传输层 / 出站门禁 / 上下文引擎不得依赖任何业务领域 —— 0 违反。
  这是 P0-01 出站授权门禁能被独立审计的结构前提，必须守住。

---

## 六、AI SDK 调用入口

全仓只有 **2 个文件** import `ai` / `@ai-sdk/*`，共 3 处：

| 文件 | 行 | 导入 | 性质 | 白名单 |
| --- | ---: | --- | --- | :---: |
| `src/server/aiProvider.ts` | 2 | `@ai-sdk/openai-compatible` | static | ✅ 唯一正式调用入口 |
| `src/server/aiProvider.ts` | 3 | `ai`（`generateText`/`streamText`） | static | ✅ |
| `src/server/aiSettings.ts` | 5 | `ai`（`APICallError`） | static | ✅ 仅用于错误分类，不发起调用 |

`callModel` / `streamModelText` 是全仓唯一经过 `outboundGuard` 的传输层。
规则 AC-04 会拦住任何新的 import 点——因为一旦绕过它，P0-01 出站授权门禁就形同虚设。

---

## 七、非代码资产

| 目录 | 文件 | 用途 |
| --- | ---: | --- |
| `drizzle/migrations` | 33 个 `.sql` + meta | 业务库迁移（含 49 个触发器） |
| `drizzle/control-migrations` | 1 个 `.sql` | 控制库迁移 |
| `docs/` | 46 md + 4 json | 契约、设计、交接文档 |
| `ci/` | 4 | Dockerfile.test、entrypoint.sh、快照白名单、README |

数据库侧的结构基线见 `docs/architecture/baseline/db-invariants.json`（由 `npm run arch:db` 在
合成 Vault 上回放全部迁移后生成），摘要见本报告附录 A。

---

## 附录 A：数据结构基线摘要

| 项 | 值 |
| --- | --- |
| 控制库 | 3 张表（`_migrations`/`accounts`/`sessions`）、0 触发器、1 个迁移 |
| 业务库 | **59 张表**、**49 个触发器**、**33 个迁移**、7 张 FTS5 相关表 |
| 同步引擎表 | `sync_changelog` / `sync_remote_state` / `sync_apply_guard` / `sync_conflicts` |
| 同步实体白名单 | **8 个**：`capture` `experience_note` `topic` `topic_member` `attempt` `schedule` `diary` `memory` |
| Drizzle 声明 | 22 张表（**只覆盖 59 张中的 22 张**，不是结构真源） |
| Drizzle 漂移 | 2 处：`experience_notes.verification_status`、`schedule_blocks` 11 列（`title`/`description`/`location`/`category`/`all_day`/`protected`/`source`/`recurrence_json`/`plan_id`/`plan_step_id`/`topic_id`） |
| 导出面 | JSON 覆盖 9 个数据集；Markdown 覆盖 8 张表；**JSON 缺 6 张核心表** |
| 敏感数据排除 | 7 条规则（sessions / accounts / ai_settings / github_settings / agent_api_tokens / sync_remote_state / mutation_receipts） |

49 个触发器按职责分为 6 类：

| 前缀 | 数量 | 职责 |
| --- | ---: | --- |
| `cleanup_workspace_sources_` | 5 | 删除源数据后清理工作空间来源引用（防孤儿） |
| `scrub_diary_sources_` | 8 | 删除源数据后清洗成长日记来源快照（防隐私残留） |
| `fts_cleanup_on_` | 10 | 删除源数据后同步清理 FTS5 索引行（防检索复活） |
| `sync_log_` | 24 | 写同步变更日志（墓碑与增量同步的真源） |
| `cleanup_resource_relations` | 1 | 删除资料后清理知识关系 |
| `detach_plans_from_deleted_topic` | 1 | 删除主题前解除计划归属（防级联误删） |
| 合计 | **49** | 每个触发器的职责文本都已写入基线，缺失即失败（SI-05d） |

---

## 附录 B：如何复现本文所有数字

```powershell
npm run check:architecture          # 摘要 + 六条规则判定
node scripts/arch/lib/archGraph.mjs # 完整图谱（JSON 见 baseline/arch-map.json）
npm run arch:db                     # 在合成 Vault 上回放迁移并重算结构基线
npm run arch:migrations             # 重算已发布迁移的 sha256 冻结清单
npm run test:arch001                # 架构守卫 + 安全不变量 + 场景回归（全绿）
npm run test:arch001:pending        # 已知缺陷红名单（必须与清单完全一致）
```
