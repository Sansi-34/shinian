# 拾念 SHINIAN · 依赖规则（SHINIAN-ARCH-001A）

> 本文件是**规则本身**。规则的可执行实现只有一处：
> `scripts/arch/lib/archGraph.mjs` 的 `ARCH_LAYERS` / `LAYER_EDGE_EXCEPTIONS` / `DOMAIN_RULES` /
> `AI_SDK_ALLOWLIST`，以及 `scripts/arch/checkArchitecture.mjs` 的 AC-01…AC-06。
>
> 验证命令：`npm run check:architecture`（六条规则全绿才算通过）。

---

## 一、分层规则

```
desktop（Electron 外壳）
   ↓
server（Fastify 领域服务）
   ↓
db（SQLite / Drizzle 持久化）
   ↓
core（运行时基座：模式、网络策略、Core 入口）

client（React 渲染进程）：独立单向层，只能依赖自己
tests / scripts：不受限（它们不是产品运行时）
```

### 1.1 允许矩阵

| 层 | 路径 | 允许依赖 | 绝对红线 |
| --- | --- | --- | --- |
| `client` | `src/client/**` | client | **不得**依赖 server / db / desktop |
| `server` | `src/server/**` | server, db, core | **不得**依赖 client / desktop |
| `db` | `src/db/**` | db, core | **不得**依赖 server / client / desktop |
| `core` | `src/core/**` | core | **不得**依赖 db / server（唯一例外见 1.2） |
| `desktop` | `desktop/**` | desktop, core, db, server | — |
| `integration` | `integrations/**` | integration | — |
| `test` | `tests/**` | 任意 | — |
| `tool` | `scripts/**` | 任意 | — |

### 1.2 已登记的分层例外（只有 1 条）

| 来源 | 目标 | 理由 |
| --- | --- | --- |
| `src/core/desktopCoreEntry.ts` | `src/server/index.ts` | Core 子进程的组合根：它负责装配并启动 Fastify 服务端，是唯一允许把 core 与 server 拼在一起的入口；其余 core 文件不得依赖 server。 |

**例外制度**（AC-06 强制）：

1. 例外必须**精确匹配**来源与目标（不做通配），必须带 ≥20 字理由；
2. 例外必须同时登记在代码（`LAYER_EDGE_EXCEPTIONS`）与基线（`arch-ratchet.json`）；
3. 新增例外 = 放宽架构约束 → **检查直接失败**，需评审批准后刷新基线；
4. 例外在代码中消失（边已不存在）→ **也失败**，防止例外清单腐烂成「永久豁免」。

---

## 二、六条约束（`npm run check:architecture`）

### AC-01 client 不得直接依赖 server / db / Electron 主进程实现

**为什么**：渲染进程跑在 `sandbox: true` + `contextIsolation: true` 下，它**不应该**有能力
直接触碰数据库、文件系统或主进程模块。一旦允许，IPC 校验、Vault 排他锁、出站授权门禁
全部可以被绕过。

**判定**：任何 `src/client/**` → `src/server/**` / `src/db/**` / `desktop/**` 的边（含 type-only）。

**当前**：0 条 ✅

**出现违规时怎么修**：把逻辑放到服务端，通过既有 REST/MCP 接口调用；类型契约放
`src/contracts/`（见 AC-02）。

---

### AC-02 共享协议层不得引入数据库或 Electron 运行时依赖

**为什么**：`src/contracts/`（ARCH-001F 计划建立，用于解决 P0-07 的前后端契约漂移）必须是
**纯类型 + 纯函数**。如果它 import 了 `db` 或 `electron`，就会变成「第二个上帝模块」，
并且会把持久化细节拖进渲染进程（进而违反 AC-01）。

**判定**：
1. `src/contracts/` / `src/shared/` / `src/protocol/` → `src/db/` / `desktop/` / `src/server/` 一律禁止；
2. `src/db/schema.ts` 只能依赖 `src/db/` 自身，不得反向依赖上层。

**当前**：共享协议层**尚未建立**（规则已就位，等 ARCH-001F 落地时立即生效）；`schema.ts` 无反向依赖 ✅

---

### AC-03 禁止新增运行时循环依赖

**为什么**：ESM 下循环依赖不一定立刻报错，但会在**模块初始化顺序**上埋雷：谁先被求值取决于
入口，于是「A 顶层读了 B 的绑定」在某个入口下拿到 `undefined`。这类 bug 极难复现。

**判定**：
- **运行时环**（static / dynamic / require 边，排除 type-only）不得新增 → 直接失败；
- 仅含 type-only 边的环同样不得新增（单列提示），因为它会让类型推断退化。

**当前**：3 组循环，其中运行时 2 组（客户端 17 模块环、`toolAuthorization ⇄ toolExecutor`），
全部已登记进基线 ✅

**修复方向**：
- 客户端 17 模块环 → 让 `routePreloader` 不 import 页面，改为按需 `import()` 或由路由表声明路径字符串；
- `toolAuthorization ⇄ toolExecutor` → 把「工具目录」抽到 `toolCatalog.ts`，双方都依赖它。

---

### AC-04 限定 AI SDK 的正式调用入口

**为什么**：`aiProvider.callModel` / `streamModelText` 是全仓**唯一**经过 `outboundGuard`
的传输层。任何绕过它的 `generateText` / `fetch` 都等于绕过 P0-01 出站授权门禁，
记忆与个人来源会不受控地发出去。

**判定**：`ai` / `@ai-sdk/*` 的 import 点必须落在白名单内，且白名单不得过期。

| 文件 | 允许原因 |
| --- | --- |
| `src/server/aiProvider.ts` | 唯一正式调用入口（`generateText`/`streamText`/`createOpenAICompatible`），并强制 `assertOutboundGrant` |
| `src/server/aiSettings.ts` | 仅 import `APICallError` 做错误分类，不发起模型调用 |

**当前**：3 处导入点，全部在白名单内 ✅

---

### AC-05 检测新增巨石文件与异常跨领域依赖

三个子规则：

**AC-05a 上帝文件棘轮**：≥1000 行的文件只允许变短，不允许变长；基线未登记的新增大文件也失败。

**当前**：59 个 ≥1000 行文件，全部未增长 ✅（存量最大的 14 个见 `ARCHITECTURE-BASELINE.md` §4）

**AC-05b 跨领域依赖棘轮**：同一层内「领域 A → 领域 B」的边只允许减少。
领域按文件名首词机械划分（`topicExportService` → `topic`，`aiProvider` → `ai`），
不做人工分类表——避免「分类表本身变成维护负担」。

**当前**：`server` 290 条、`client` 790 条，全部已登记 ✅

**AC-05c 领域方向禁令**（硬规则，不看基线）：

| 规则 | 禁止方向 | 理由 |
| --- | --- | --- |
| `DOM-01` | 领域服务（topic/experience/diary/schedule/next/review/plan/memory/resource/knowledge/graph/ask/research/capture/attempt/practice/link）→ `sync`/`mcp`/`tool`/`agent` | 领域服务不得反向依赖同步引擎 / MCP 协议层 / 工具执行层 / Agent 循环；否则同步与 Agent 无法独立演进，协议细节会漏进领域规则 |
| `DOM-02` | AI 基础设施（`ai`/`outbound`/`context`）→ 任何业务领域 | AI 传输层 / 出站门禁 / 上下文引擎必须对业务保持无知；一旦反向依赖，出站授权门禁就无法独立审计 |

**当前**：0 违反 ✅

---

### AC-06 检测已有兼容例外是否被扩大

检查五件事，任何一项成立即失败：

1. 新增分层例外未在基线登记；
2. 分层例外在代码中已不存在（例外腐烂）；
3. 新增领域禁令（会改变既有放行集合）；
4. 新增产品构建入口未登记（入口扩大 = 构建面与攻击面扩大）；
5. 新增「看起来是入口但无人声明」的文件（`main.*` / `index.*` / `entry.*` 且不可达）。

**当前**：分层例外 1 条、领域禁令 2 条、产品入口 5 个、未声明入口候选 1 个（存量），均未扩大 ✅

---

## 三、棘轮（ratchet）机制

规则不是「必须为零」，而是「**只允许变好**」。原因：本轮治理是渐进式的，存量债要在
ARCH-001B–001F 分阶段偿还。如果一开始就要求零违规，唯一的出路是放宽规则——那是自欺。

```
baseline/arch-ratchet.json   记录当前存量债（违规 / 循环 / 上帝文件行数 / 领域边 / 例外 / 入口）
        ↑ 只允许收紧
check:architecture           与基线比对，新增即失败
```

### 刷新基线的唯一正当流程

1. 确认本次改动**确实降低了**债务（检查输出会提示「已消除 N 条」）；
2. `npm run arch:map`；
3. 在阶段报告里说明基线变化原因；
4. 与代码同一个提交。

**禁止**为了让检查变绿而刷新基线。上帝文件因业务需要合法增长时，必须逐条解释再刷新。

---

## 四、红线（不可逾越）

1. 不修改历史已发布迁移 SQL 的内容、编号、文件名；改结构只能新增前向迁移（SI-01/02/03 强制）。
2. 不削弱 Electron sandbox / contextIsolation / IPC 来源与参数校验 / Vault 排他锁 /
   Core 停机确认 / P0-01 出站授权门禁 / AI 零正式写入权 / 用户撤权 / 隐私清洗触发器 /
   同步墓碑与防回声 / 主密钥保护与指纹校验 / 测试隔离门禁。
3. 不用放宽安全策略的方式让测试通过；不通过跳过或削弱断言制造通过。
4. 不把复杂度转移进 `utils` / `helpers` / `manager` 万能模块。
5. 不为目录整齐而批量移动文件，不为减少行数而做无意义拆分。
6. 新增敏感表 / 同步实体 / 导出字段必须显式评审（SI-08、SI-09 强制）。

---

## 五、常见问题

**Q：我确实需要 client 用服务端的一个类型，怎么办？**
A：不要 import 服务端文件。把类型提到 `src/contracts/`（AC-02 已为其预设规则），两侧 re-export。

**Q：我确实需要一个新的构建入口（比如另一个独立页面）？**
A：在 `index.html` / `vite.config.ts` / `package.json` 里**显式声明**，再 `npm run arch:map`。
   不声明的入口会被 AC-06 拦住——因为「悄悄多一个入口」意味着构建面与攻击面都扩大了。

**Q：检查失败说「新增跨领域依赖」，但我觉得这是合理的？**
A：先确认方向是否符合 DOM-01/DOM-02。如果合理，说明领域边界需要调整——那应该在
   阶段报告里论证，而不是直接刷新基线。

**Q：上帝文件涨了 5 行，也要解释吗？**
A：是。棘轮的意义就在于此。5 行的合法增长应当在报告里一句话说明，然后刷新基线。

---

## 六、与其它文档的关系

| 文档 | 作用 |
| --- | --- |
| `ARCHITECTURE-BASELINE.md` | 当前架构的**客观清单**（数字、矩阵、孤立模块、循环） |
| 本文件 | 架构的**规则与判定** |
| `reports/ARCH-001A.md` | 本阶段的**执行报告**（问题、修改、验证、回滚） |
| `baseline/*.json` | 机器可读基线（棘轮 / 图谱 / 迁移冻结 / 数据库结构） |
| `README.md` | 命令入口与刷新流程速查 |
