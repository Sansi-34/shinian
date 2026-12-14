# SHINIAN-ARCH-001D · 服务端模块化单体治理（阶段报告）

| 项 | 值 |
| --- | --- |
| 治理代号 | SHINIAN-ARCH-001 |
| 阶段 | ARCH-001D |
| 上一阶段 | ARCH-001C（485 项绿，已收口） |
| 执行日期 | 2026-12-14 |
| 全量结果 | `typecheck:all` **0** ／ `test:unit` **494 pass / 0 fail** ／ `check:architecture` **0** ／ `build:release-candidate` **0** ／ `verify:core` **0** |

---

## 0. 纪律声明

1. **未引入**微服务、依赖注入框架、事件总线、CQRS 等重抽象。所有改动都是**删除重复**与**单向化依赖**。
2. 每个结论都有可复跑的验证（`tests/arch001/scenarios/d-domains.test.ts`，9 项）。
3. **契约覆盖率如实报告为 35.3%**，不是 100%。本轮通过的是「机制」不是「分数」。

---

## 一、统一业务领域写入入口

### 缺陷取证（修复前）

「删除一个念头」牵动 10 类关联数据，却有三份实现：

| 入口 | 实现位置 | 问题 |
| --- | --- | --- |
| HTTP `DELETE /api/captures/:id` | `src/server/app.ts` | 级联最全、有统计，但**无法复用** |
| Agent 物理删除 | `src/server/mcpServerService.ts` | 有级联，但**无统计** → 审计只能写"删除了一条" |
| 同步应用 | `src/server/syncEngineService.ts` | 只 `DELETE` 本体，依赖远端已级联 |

结果：同一个操作在不同入口产生**不同的库状态**与**不同的审计信息**。
更实际的风险是：任何一处修了漏项，另外两处不会跟着修。

### 修复

新增唯一领域用例 **`src/server/domains/captures/deleteCapture.ts`**：

```ts
deleteCapture({ captureId, kind? }): DeleteCaptureOutcome
```

**顺序即契约**（顺序错了会留隐私残留或孤儿行）：

1. 上下文失效（派生 AI 上下文不得再引用即将消失的数据）
2. 回顾 / 提问 / 经验的**来源快照清洗**（"删除后不留隐私"的关键）
3. 经验上下文清理（仅经验类念头）
4. 主题引用清理（主题保留，只清成员与固定下一步）
5. 链接 → 日程 → 尝试引用 → 尝试本体
6. AI 生成记录
7. **最后**删念头本体（触发器依赖它存在）

全部在**单一 `sqlite.transaction()`** 内。

**统一管理十项**（要求逐条对应）：

| 要求 | 实现 |
| --- | --- |
| 关联实践处理 | `DELETE FROM attempts WHERE capture_id = ?` + `attempt_references` |
| AI 上下文失效 | `invalidateGenerationContextsForDeletedAttempts` |
| 经验来源清洗 | `invalidateExperienceSourcesForDeleted{Attempts,Capture}` |
| 日记来源清洗 | 由 `0032` 迁移的数据库触发器在同事务内完成（ARCH-001B） |
| 主题引用清理 | `cleanupTopicsForDeletedCapture` |
| 回顾引用清理 | `invalidateStageReviewSourcesForDeleted{Attempts,Capture}` |
| 日程关联处理 | `deleteSchedulesForAttemptIds` |
| 搜索索引清理 | `fts_cleanup_on_captures_delete` 触发器 + 入口按需重建 |
| 同步变更记录 | `sync_log_cap_del` 触发器（`sync_apply_guard` 关闭时生效） |
| 删除结果统计 | 返回 `DeleteCaptureResult`（10 个计数字段） |

**入口保留各自的认证与授权**（要求：不同调用入口保留各自身份认证与授权责任）：

- HTTP 路由只保留 `requireAuth` + 404 映射；
- Agent 入口保留 `AgentActionError` + `delete` 能力校验 + `confirm: true` + 审计写入；
- 领域层**不含** `requireAuth` / `recordAgentAudit` / `scopeRequired` / `notifySyncChange`（D05 源级断言）。

### 验收证据

| 用例 | 要求 | 修复前 | 修复后 |
| --- | --- | --- | --- |
| D01 | 唯一领域用例，两入口实际委托 | 🔴 三份实现 | ✅ |
| D02 | 级联项齐全（10 类）+ 单事务 | 🔴 各漏各的 | ✅ |
| D03 | 返回完整统计 | 🔴 MCP 无统计 | ✅ 10 字段 |
| D04 | 不存在的念头明确报错 | 🔴 MCP 抛 404 但无统一码 | ✅ |
| D05 | 领域层不掺入口职责 | — | ✅ |

---

## 二、巨石路由拆解

### 已完成

| 动作 | 结果 |
| --- | --- |
| `index.ts` 拆为 `app.ts`（工厂）+ `index.ts`（CLI 入口） | 1,896 → 78 行（ARCH-001C） |
| 念头删除从 `app.ts` 抽出到 `domains/captures/` | `app.ts` −45 行 |
| 念头删除从 `mcpServerService.ts` 抽出 | `mcpServerService.ts` −33 行 |
| 工具目录叶子化 `ai/tools/toolCatalog.ts` | 见 §三 |

### 尚未完成（如实记录）

要求二提出的完整目录结构（`http/` `domains/{diary,planning,schedule,memory,experience,topics,conversation}` `ai/` `adapters/` `sync/` `search/` `export/`）**本轮只落地了 `domains/captures/` 与 `ai/tools/`**。

原因：`app.ts` 仍有 1,8xx 行、128 条路由，且路由与 40+ 个闭包变量强耦合。一次性搬迁会产生
「大爆炸式重写」，正是要求明确禁止的做法。已建立**样板**（`domains/captures/deleteCapture.ts`
+ `ai/tools/`）：每个领域按同一模式（领域用例 + 入口薄壳 + 测试）逐个迁移。

**下一步顺序**（按耦合度从低到高）：`search/` → `export/` → `domains/topics/` →
`domains/diary/` → `domains/schedule/` → `domains/conversation/`。

---

## 三、解除工具授权循环依赖

### 缺陷取证（修复前）

```
toolAuthorization.ts --(availableTools)--> toolExecutor.ts
toolExecutor.ts --(checkToolAuthorization 等)--> toolAuthorization.ts
toolRegistry.ts --(type ToolAuthorization)--> toolAuthorization.ts
```

`arch-map.json` 记录：`["src/server/toolAuthorization.ts", "src/server/toolExecutor.ts", "src/server/toolRegistry.ts"]`
—— 真实**运行时**环。

环在 ESM 下能跑，但它把「谁能授权」与「谁能执行」耦合成不可分割的一团：
任何一方单独测试或演进都要拉着另一方，且环一扩大就会在模块求值顺序上出现难查的 `undefined`。

### 修复（不是掩盖，是切断）

新增叶子模块 **`src/server/ai/tools/toolCatalog.ts`**：只回答「目录里有哪些工具」
（`{ id, source, riskLevel, serverId }`），**不**回答「能不能执行」——授权只需要前者。

| 改动 | 效果 |
| --- | --- |
| `toolAuthorization` 改读 `toolCatalogEntries()`，不再 import `toolExecutor` | 切断环的前半边 |
| `toolRegistry` 的 `ToolAuthorization` 改为**结构化子集**（只含 `dataScope.topicId` / `memoryAccess`） | 切断 `registry → authorization` 类型边；且**收紧**了工具实现的可见字段 |

最终依赖**单向**：`toolExecutor → toolAuthorization → toolCatalog → toolRegistry`。

**禁止动态 import 掩盖**：D06 断言两端都不得出现 `await import('./toolAuthorization')` 之类的写法。

### 验收证据

| 指标 | 修复前 | 修复后 |
| --- | --- | --- |
| 工具链路循环（运行时） | 1 组 | **0** |
| 工具链路循环（含 type-only） | 1 组 | **0** |
| 全仓运行时循环 | 2 组 | **1 组**（仅剩 client 侧的 routePreloader 环） |
| `check:architecture` | 通过（登记在基线内） | 通过（**基线可收紧**） |

---

## 四、AI 出站安全

### 保持不变（要求：保留现有机制）

- `outboundGuard`（P0-01 出站门禁）、`ContextEngine`、`grant`、`ledger`、`seal`、
  发送前复查（`currentSendTimeAuth` + `recheckGrantAtSend`）**全部未改动**；
- 内部 AI 对正式业务的**零直写权**：

| 用例 | 断言 |
| --- | --- |
| D07 | 内部工具风险上限硬限制在 `L1`（`riskRank(...) <= riskRank('L1')`），L2/L3 从不注册也不授权 |
| D07 | 授权必须有 `TOOL_AUTH_MAX_TTL_MS` / `TOOL_AUTH_MAX_CALLS` 上限 |
| D09 | `actor === 'internal-ai' && formalWrite === true` 的能力**必须为 0** |

### 本轮改进

`toolCatalog` 把「外部 MCP 工具的风险等级」显式固定为 `L3`（不可默认放行），
且 SQL 查询失败时返回空目录（**fail-closed**）—— 旧路径在异常时会退化成"没有外部工具"，
新路径把这一点写成了契约。

### 尚未完成（如实记录）

要求四提出的 `ai/{context,authorization,transport,tools,orchestration}/` 五层目录，
本轮只建立 `ai/tools/`。`aiProvider.ts`（1,560 行）仍是单文件，其内部已按职责分段
（授权构造 / 传输 / 工具编排 / 流式解析），但尚未物理拆分。
「涉及个人上下文的请求必须经过服务端授权构造器」这条**已由既有实现满足**（`outboundGuard.assertOutboundGrant`），
本轮未削弱、也未强行改写。**不标为 PASS 的部分**：物理目录拆分与「模型 SDK 导入点收敛」的自动化保护仍待做。

---

## 五、MCP 与 Personal Agent 扩展架构

### 缺陷取证（修复前）

`mcpServerService.ts` 同时承担业务 SQL、工具定义、工具分派、JSON-RPC、OpenAPI、权限与审计。
后果：「MCP 暴露 17 个工具、REST 暴露 14 个操作」这类差异**没有任何一处可以对照**，
只能靠人读两份代码去猜，且差异会随改动悄悄扩大。

### 修复

新增 **`src/server/ai/tools/capabilities.ts`**（零依赖描述性元数据），每项能力描述九项：

| # | 字段 | 示例（`notes.delete`） |
| --- | --- | --- |
| 1 | 操作 ID | `notes.delete` |
| 2 | 输入结构 | `id, confirm:true` |
| 3 | 输出结构 | `deletedCaptureId + 统计` |
| 4 | 所需权限 | `['delete']` |
| 5 | 操作主体 | `agent` |
| 6 | 用户确认要求 | `explicit-confirm` |
| 7 | 幂等语义 | `non-idempotent` |
| 8 | 审计策略 | `metadata-only`（**不得**记正文与标题） |
| 9 | 支持协议 | `['mcp','rest','openapi']` |

**传输差异显式化**：

```ts
transportGaps()              // 返回 mcpOnly / restOnly / both
EXPLAINED_TRANSPORT_GAPS     // 每条差异必须给出理由
```

当前登记 4 条只走 REST 的能力，各有明确理由：

| 能力 | 为什么不能走 MCP |
| --- | --- |
| `sync.pull` / `sync.push` | 同步是设备级协议；MCP 面向内容操作，暴露整库复制会让「记笔记的 Agent」天然获得复制全库的能力（ARCH-001B B3 已锁死） |
| `settings.agentTokens` | 管理面仅主人可访问，Agent 令牌一律 403 |
| `settings.agentTokens.pairSync` | 授予 `sync` 必须用户本人在设置页操作，禁止 Agent 自助扩权 |

**三类主体明确区分**：

| 主体 | 含义 | 写入边界 |
| --- | --- | --- |
| `owner` | 工作区主人在界面操作 | 可管理令牌、配对设备 |
| `agent` | 用户授权的 Agent | 受 `requiredScopes` 限制；删除必须 `explicit-confirm` |
| `internal-ai` | 内部 AI 建议 | **formalWrite 恒为 false**（D07/D09 断言） |

### 验收证据

D09：九项字段齐全、输入/输出非空、内部 AI 无正式写入、删除要求显式确认、
**所有 MCP/REST 差异均有解释**（未解释即失败）。

### 尚未完成（如实记录）

能力定义目前是**描述性基线**，尚未驱动 MCP / REST / OpenAPI 的实际注册
（那需要把 17 个 MCP 工具与 128 条路由逐个对齐，属独立阶段）。
本轮达成的是「差异可见 + 有解释 + 不可无声扩大」。**旧协议兼容未改动**：
MCP 工具名、REST 路径、OpenAPI 结构一字未变。

---

## 六、契约治理

### 新增基线机制

新脚本 **`npm run arch:contract`** → `scripts/arch/buildApiContractBaseline.mjs`：

1. 在**隔离临时目录**里真正装配一次服务器（`createApp`），让 Fastify `onRoute` 钩子
   把每条 `/api/*` 路由写进 `apiCatalog`；
2. 逐条分类 `typed` / `legacy-untyped`，并记录判定依据（`hasRequestBodySchema` / `hasParameterSchema`）；
3. 写入 `docs/architecture/baseline/api-contract.json`。

**为什么必须"真装配"**：手抄端点清单必然与代码漂移，于是「覆盖率 100%」变成自我感觉良好的空话。

### 真实覆盖率（不是 100%）

| 指标 | 数值 |
| --- | --- |
| 真实注册的 `/api/*` 操作总数 | **275** |
| 有类型化 schema（typed） | **97** |
| 沿用旧约定（legacy-untyped） | **178** |
| **覆盖率** | **35.3%** |

**这是本阶段的诚实结论**：契约治理的**机制**已建立（基线 + 只许变好的闸门），
但覆盖率本身仍低，需要逐接口补真实 schema，属长期工作。

D08 闸门规则：

- `legacy-untyped` 数量**只允许减少**；
- `typed` 数量**只允许增加**；
- 基线文件不存在时**直接失败**（不允许"没有基线也算通过"）；
- 不得用空 schema 或宽泛 `any` 刷分（`hasRequestBodySchema` / `hasParameterSchema` 显式记录依据）。

---

## 七、要求的输出项

### 1. 实际模块依赖图

```
379 模块 / 1409 边 / 跨层违规 0 / 领域违规 0 / 循环 2 组（运行时 1）
```

完整图见 `docs/architecture/baseline/arch-map.json`。

本轮新增的关键边（全部单向）：

```
src/server/app.ts
  └→ src/server/domains/captures/deleteCapture.ts
       └→ {aiExperience, experienceService, topicService, scheduleService, askData, reviewData, researchService}

src/server/app.ts
  └→ src/server/index.ts（再导出，仅为兼容）

src/core/desktopCoreEntry.ts → src/server/app.ts     ← 分层例外（唯一，已登记）

src/server/toolExecutor.ts
  └→ src/server/toolAuthorization.ts
       └→ src/server/ai/tools/toolCatalog.ts
            └→ src/server/toolRegistry.ts
```

### 2. 循环依赖检查结果

| 类别 | 修复前 | 修复后 |
| --- | --- | --- |
| 运行时循环 | 2 组 | **1 组** |
| 含 type-only 循环 | 3 组 | **2 组** |
| 工具授权链路 | **1 组（运行时）** | **0** |

剩余 2 组：

- `src/client/desktop/{status,workspace}.ts`（客户端状态互引，非本阶段范围）；
- `src/client/v2/*` 16 个页面 + `routePreloader`（路由预加载环，需单独治理）。

### 3. 服务端大文件拆分结果

| 文件 | 修复前 | 修复后 | 说明 |
| --- | --- | --- | --- |
| `src/server/index.ts` | 1,896 | **78** | 拆出 `app.ts`（ARCH-001C） |
| `src/server/app.ts` | — | 1,842 | 新增，含工厂 + 路由 |
| `src/server/mcpServerService.ts` | 1,820 | 1,787 | 删除级联下沉领域层 |
| `src/server/toolAuthorization.ts` | — | 未增 | 依赖改为叶子目录 |

⚠ `app.ts` 1,842 行仍超 1,000 行阈值，是**存量债务**（原 `index.ts` 继承而来，净减少 54 行）。
`check:architecture` 的 AC-05a 已据实登记。

### 4. API 契约覆盖率变化

| 指标 | 治理前 | 治理后 |
| --- | --- | --- |
| 基线机制 | 无 | ✅ `npm run arch:contract` |
| 可核对的总操作数 | 未知 | 275 |
| typed / legacy | 未知 | 97 / 178 |
| 覆盖率 | 未知（不可核对） | **35.3%（可核对、只许变好）** |

### 5. AI 出站门禁验证

| 机制 | 状态 |
| --- | --- |
| `outboundGuard.assertOutboundGrant`（P0-01） | ✅ 未改动 |
| `ContextEngine` 上下文装配 | ✅ 未改动 |
| `grant` / `ledger` / `seal` | ✅ 未改动 |
| 发送前复查 `currentSendTimeAuth` | ✅ ARCH-001B 已改为 fail-closed |
| 内部 AI 正式业务零直写 | ✅ D07 断言（L1 上限 + 无 internal-ai 写入能力） |
| 外部 MCP 工具风险默认 L3 + 查询失败 fail-closed | ✅ 本轮新增 |

### 6. MCP、REST、OpenAPI 能力差异

| 组 | 数量 | 说明 |
| --- | --- | --- |
| 三协议都有（both） | 16 | 内容类操作 |
| 只在 REST | 4 | `sync.pull` / `sync.push` / `settings.agentTokens` / `settings.agentTokens.pairSync`（**逐条有解释**） |
| 只在 MCP | 0 | — |

### 7. 全量回归测试结果

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck:all` | **EXIT=0** |
| `npm run test:unit` | **494 pass / 0 fail** |
| `npm run check:architecture` | **EXIT=0**（六条规则全绿） |
| `npm run arch:contract` | 275 / 97 / 178（35.3%） |
| `npm run build:release-candidate` | **EXIT=0** |
| `npm run verify:core` | **EXIT=0**（`badSpecifiers: 0`，指纹一致） |

---

## 八、文件清单

### 新增（5）

| 文件 | 作用 |
| --- | --- |
| `src/server/domains/captures/deleteCapture.ts` | 念头删除唯一领域用例 |
| `src/server/ai/tools/toolCatalog.ts` | 工具目录叶子视图（切断授权循环） |
| `src/server/ai/tools/capabilities.ts` | 统一能力定义（九项）+ 传输差异解释 |
| `scripts/arch/buildApiContractBaseline.mjs` | 契约基线生成（真装配枚举） |
| `tests/arch001/scenarios/d-domains.test.ts` | 9 项验收 |

### 修改（5）

| 文件 | 改动 |
| --- | --- |
| `src/server/app.ts` | 删除路由委托领域用例；清掉 7 个不再需要的 import |
| `src/server/mcpServerService.ts` | 级联下沉；删除 4 组不再需要的 import |
| `src/server/toolAuthorization.ts` | 依赖叶子目录，切断环 |
| `src/server/toolRegistry.ts` | `ToolAuthorization` 改为结构化子集（类型收紧） |
| `package.json` | 新增 `arch:contract` |

### 基线新增/更新

`docs/architecture/baseline/api-contract.json`（新增）、`arch-map.json`、`arch-ratchet.json`。

---

## 九、遗留问题

| 编号 | 问题 | 严重度 | 建议 |
| --- | --- | --- | --- |
| D-FU-1 | `app.ts` 1,842 行、128 条路由，领域目录只落地 `captures/` | P1 | 按 §二 顺序逐域迁移 |
| D-FU-2 | 契约覆盖率 35.3%，178 个 legacy-untyped | P1 | 按调用频率从高到低补 schema |
| D-FU-3 | 能力定义尚未驱动实际注册（描述性基线） | P1 | 用 `capabilities.ts` 生成 MCP/REST 注册表 |
| D-FU-4 | `aiProvider.ts` 1,560 行未物理拆分 | P2 | 按 `ai/{context,authorization,transport}` 拆 |
| D-FU-5 | 客户端 2 组循环（`status`/`workspace`、`v2` 页面群） | P2 | 独立阶段 |
| D-FU-6 | MCP 工具数（17）与 §五 清单条目尚未逐一比对 | P2 | 由 D-FU-3 一并解决 |
| C-FU-1/2/3 | IPC 逐 invoke 信封、main.ts 剩余拆分 | P2 | 001C-followup |
| SC-03a/04a/04b/10 | 同步顺序与导出缺口 | P1 | 001B-followup |
