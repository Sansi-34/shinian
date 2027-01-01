# Agent 接入（AGENT-INTEGRATION）：MCP / REST / 令牌 / 审计 / 已知缺陷

> 一句话：外部 Agent 只能通过**两种传输**进来（`POST /mcp` 的 JSON-RPC 2.0，与 `/api/agent/v1/*` 的 REST），
> 身份是**独立 Bearer 令牌**（`shn_…`），能力分 4 个作用域（`read` / `write` / `delete` / `sync`），
> 其中 `sync` 是**设备复制能力**，与内容能力正交，必须由主人**显式配对**。
>
> 本文路径/端点/行号均在当前工作副本核对（`2026-12-14`）。**§8 有一个会变化的状态快照，接入前必读。**

---

## 1. 接入面总览

| 面 | 端点 | 文件 |
| --- | --- | --- |
| 人类主管理界面（设置/审计/配对） | `/api/settings/agent-tokens…`、`/api/settings/agent-audit` | `src/server/mcpServerRoutes.ts` |
| MCP 传输（Streamable HTTP，无状态） | `POST /mcp`（GET/DELETE 也注册了） | `mcpServerRoutes.ts:206-237` → `mcpServerService.ts#handleMcpJsonRpc` |
| REST | `/api/agent/v1/*` | `mcpServerRoutes.ts:239+` |
| OpenAPI 描述 | `GET /api/agent/v1/openapi.json` | `mcpServerService.ts#buildAgentOpenApiSpec` |
| 同步协议 | `/api/agent/v1/sync/{status,pull,push,events}` | `src/server/syncRoutes.ts` |

管理端点的身份是**人类会话**（`requireHumanOwner`）：

```ts
function requireHumanOwner(req, reply): boolean {
  if (req.agentToken || !req.session?.accountId) { /* 拒绝 */ }
  ...
}
```

即：**Agent 令牌不能管理令牌**（用 Agent 令牌调 `/api/settings/agent-tokens*` 会被拒）。

---

## 2. 令牌与能力域（`src/server/agentTokenService.ts`）

| 项 | 实现 |
| --- | --- |
| 令牌格式 | `shn_` + 32 随机字节 base64url（共 43 字符随机段）；长度校验 24–200 |
| 存储 | 库内只存 `sha256` 哈希（`hashAgentToken`）+ 展示用 `token_prefix`（前 12 字符 + `…`） |
| 鉴权 | 哈希查找 + **恒定时间比较**（`timingSafeEqual`），并校验 `enabled = 1` 且 `revoked_at IS NULL`；成功后更新 `last_used_at` |
| 作用域 | `AGENT_SCOPES = ['read','write','delete','sync']` |
| 内容能力 | `CONTENT_SCOPES = ['read','write','delete']` |
| 设备能力 | `SYNC_SCOPE = 'sync'` |
| 归一化 | `normalizeAgentScopes`：非法值丢弃；空集 → `['read']`；**`write`/`delete` 自动包含 `read`**（先读后改需要） |
| 吊销 | `revokeAgentToken` → `enabled = 0` + `revoked_at`（不可再启用，只能新签）；`deleteAgentTokenPermanently` 物理删除 |
| 审计表 | `agent_audit_logs`，滚动保留最近 **500** 条（`MAX_AUDIT_ROWS`） |

### 2.1 为什么 `sync` 必须单独开一个作用域

旧实现让同步端点复用 `write` ⇒ **"一个帮你记笔记的 Agent"天然等于"一台可复制整个工作空间的设备"**。
现在：

- 同步端点只认 `sync`（`syncRoutes.ts:64`）；缺它一律 `403 sync_scope_required`，并给出可执行的配对指引；
- **既有令牌绝不静默升级**：只有走到 `POST /api/settings/agent-tokens/:id/pair-sync`
  （`pairSyncDevice()`，幂等）才会新增 `sync`，且必须由主人调用；
- 方向由**内容能力**决定（`requireSyncAgent` 的第二道判定）：
  拉取需 `read`、推送需 `write` ⇒ 只读设备令牌可以拉、永远推不上去；普通写作 Agent 永远进不了同步通道。

验收：`tests/arch001/scenarios/b3-agent-sync-scope.test.ts`（B3-01…B3-08）、
`s05-agent-scope-isolation.test.ts`；`INDEPENDENT-AUDIT-001A-F.md` 审查项 3 判为"✅ 真实隔离"。

---

## 3. MCP 传输（`POST /mcp`，JSON-RPC 2.0）

- **无状态 Streamable HTTP**：`GET /mcp` 返回 `405` 并带 `Allow: POST, DELETE`（提示"请向 POST /mcp 发送
  JSON-RPC 2.0 请求"）；`DELETE /mcp` 也注册了。
- 协议版本白名单：`['2025-11-25','2025-06-18','2025-03-26','2024-11-05']`；请求不匹配时回落到第一个。
- 已实现方法（`handleMcpJsonRpc` 的 switch）：`initialize`、`ping`、`tools/list`、`tools/call`、
  `resources/list`、`resources/read`；其余返回 `-32601 Method not found`。
- `serverInfo`：`shinian-personal-brain` / `拾念 SHINIAN 个人成长外脑 MCP Server` / `0.2.0`；
  capabilities：`tools.listChanged=false`、`resources.subscribe=false`。
- 资源 URI：`shinian://today/overview`、`shinian://today/morning-brief`、`shinian://notes/recent`、
  `shinian://topics`（其余 `-32002` 未找到）。

### 3.1 17 个工具（`MCP_TOOLS`，实测数量 17）

| 作用域 | 工具 |
| --- | --- |
| read | `shinian_search`、`shinian_list_notes`、`shinian_get_note`、`shinian_list_topics`、`shinian_list_diaries`、`shinian_get_today_overview`、`shinian_get_daily_brief`、`shinian_web_search`、`shinian_generate_evening_diary`（`saveDraft` 默认 true ⇒ 实际按 write 鉴权） |
| write | `shinian_create_note`、`shinian_update_note`、`shinian_archive_note`、`shinian_create_topic`、`shinian_upsert_diary`、`shinian_add_today_todo`、`shinian_toggle_today_todo` |
| delete | `shinian_delete_note`（需 `confirm`） |

`tools/list` 会**列出全部工具**，但对当前令牌没有作用域的工具，描述前缀会写成
`[当前 Token 未授权 X]`。**这些工具被调用时依然会被 `assertScope` 拒绝**（列出 ≠ 可用）。

---

## 4. REST（`/api/agent/v1/*`）

| 方法 | 路径 | 作用域 | 说明 |
| --- | --- | --- | --- |
| GET | `/whoami` | read | 当前令牌身份 |
| GET | `/openapi.json` | read | OpenAPI 描述（由 `buildAgentOpenApiSpec(origin)` 生成） |
| GET | `/search` | read | 全库检索 |
| GET/POST | `/notes` | read / write | 列表 / 新建 |
| GET/PATCH/DELETE | `/notes/:id` | read / write / delete | 读取 / 更新（乐观锁 revision）/ 永久删除 |
| POST | `/notes/:id/archive` | write | 归档（优先于永久删除） |
| GET/POST | `/topics` | read / write | 主题 |
| GET | `/diaries` | read | 日记列表 |
| PUT | `/diaries/:dateKey` | write | 写入（草稿或确认） |
| GET | `/today` | read | 今日实况 |
| POST | `/today/todos` | write | 新增今日待办 |
| POST | `/today/todos/:id/toggle` | write | 勾选/取消（**见 §8 P0-04**） |
| GET | `/today/morning-brief` | read | 早报 |
| POST | `/today/evening-diary-draft` | write（`saveDraft` 时） | 晚间日记素材/草稿 |
| POST | `/web-search` | read | 联网搜索（受联网 L3 授权约束，见 `AI-SECURITY.md` §3） |
| GET | `/sync/status` · `/sync/pull` · `/sync/events` | `sync` + read | 详见 `syncRoutes.ts` |
| POST | `/sync/push` | `sync` + write | 详见 `SYNC.md` |

所有 REST/MCP 动作共享同一套业务实现（`agent*` 函数），因此**权限、审计、错误码口径一致**。

---

## 5. 审计策略（准确说法，别夸大）

`recordAgentAudit()` 写入 `agent_audit_logs`：

| 字段 | 约束 |
| --- | --- |
| `transport` | `'mcp_http' \| 'rest_api'` |
| `action` | 动作名，截断 120 |
| `target_ref` | 目标引用（如 `capture:xxx`、`attempt:xxx`），截断 200 |
| `scope_required` | 判定所需作用域（`read/write/delete/sync`） |
| `status` | `ok` / `denied` / `error` |
| `summary` | 人类可读摘要，截断 300 |
| 保留 | 只保留最近 **500** 条（滚动删除） |
| 失败 | 审计写库异常**不阻断**主请求（`catch {}`）——这是一处刻意的可用性权衡，但也意味着"审计可能缺行" |

**关于"不记正文与标题"**（`FINAL-AUDIT.md` §8 表述为"删除审计不含正文标题 ✅"），实测更精确的口径是：

- **删除**类（`shinian_delete_note`）摘要**显式隐去**正文与标题，
  只留"永久删除一条 X（联动清理 N 条实践；按删除审计规范隐去正文与标题）"；
  B3-07 断言：摘要里**不得**出现被删内容标题/正文片段，且必须出现"隐去"字样；
- **其它动作**（新建/更新笔记、创建主题、新增/勾选待办、搜索、联网搜索）的 `summary` **会**包含
  标题或查询词的前 40–42 个字符。

⇒ 正确表述：**"删除路径不留正文/标题副本"成立；"所有审计都不记标题"不成立。**

---

## 6. 错误码（集成方最常遇到的）

| HTTP | `error` | 场景 |
| --- | --- | --- |
| 401 | `agent_token_required` | 没带 `Authorization: Bearer shn_…` |
| 403 | `insufficient_scope` | 缺 `read`/`write`/`delete`/`sync` |
| 403 | `sync_scope_required` | 走同步端点但没有 `sync`（需显式配对） |
| 400 | `todo_id_required` / `query_required` / `invalid_request` | 入参问题 |
| 404 | `todo_not_found` / `token_not_found` / `note_not_found` | 目标不存在 |
| 404 | `unknown_tool` | MCP `tools/call` 传了未知工具名 |
| 409 | `token_revoked` | 修改已吊销令牌 |
| JSON-RPC | `-32602 invalid params` | MCP 入参不合法（见 §8 P0-06） |
| JSON-RPC | `-32601 Method not found` / `-32002` 资源未找到 | 协议层 |

---

## 7. OpenAPI

`GET /api/agent/v1/openapi.json` 返回由 `buildAgentOpenApiSpec(resolveServerOrigin(req))` 生成的描述，
origin 由请求的 `x-forwarded-proto` / `host` 推导。**它是运行期生成的**，不是手抄的静态文件；
但仍需注意：它描述 REST 面，**不描述 MCP 工具**（MCP 的工具声明在 `MCP_TOOLS[].inputSchema`）。

---

## 8. 已知缺陷（**接入前必读**）

> ⚠️ **这是一张会变化的状态快照，请以你自己跑出的结果为准。**
>
> **审计基线（`docs/architecture/FINAL-AUDIT.md`、`docs/architecture/INDEPENDENT-AUDIT-001A-F.md`，
> 均为 2026-12-14）的结论是：P0-04 / P0-05 / P0-06 三项「服务端校验收口」全部未修复。**
>
> **但本工作副本在 `2026-12-14 15:07–15:16` 观察到针对这三项的修复正在落地（工作区未提交，仍在编辑）**：
>
> | 现象 | 证据（`git status --porcelain` + 文件 mtime） |
> | --- | --- |
> | 新增未跟踪文件 `src/server/ai/tools/toolArgs.ts` | 17 个工具的 zod 入参镜像 + `prepareMcpToolCall()` |
> | `executeMcpToolCall` 已改为先 `prepareMcpToolCall(name, rawArgs)` | `mcpServerService.ts` 内 `executeMcpToolCall` 的首行校验（文件 mtime `15:09:56`） |
> | 新增未跟踪文件 `src/server/sync/apply/assertSyncRow.ts` | 同步落库前的行校验层（P0-05） |
> | 新增未跟踪文件 `src/server/domains/attempts/stateMachine.ts` | `checkAttemptTransition()`，接在 `agentToggleTodayTodo`（P0-04） |
> | 新增未跟踪测试 | `tests/arch001/scenarios/p0-attempt-mcp.test.ts`、`p0-sync-row-validation.test.ts` |
> | 同时收紧的护栏 | `tests/agent001/webAndMcpServer.test.ts` 的工具数量断言已是 `tools.length === 17`（原 `>= 14`）；`tests/arch001/safetyInvariants.test.ts` 的触发器数量断言已是精确 58（原 `>= 49`） |
>
> **因此本文不宣称这三项"已修复"**：修复未经审计、未跑闸门、且仍在被编辑。
> 判定方法（自己跑，别信文档）：

```powershell
npm run test:agent:mcp          # Agent / MCP / REST / OpenAPI
npm run test:arch001            # 架构守卫 + 安全不变量 + 场景回归
npm run test:arch001:pending    # 红名单闸门（必须与 expected-failures.json 完全一致）
Select-String -Path src/server/mcpServerService.ts -Pattern 'prepareMcpToolCall|checkAttemptTransition'
Select-String -Path src/server/sync/apply/assertSyncRow.ts -Pattern 'export function'
```

### 8.1 P0-04：Agent 勾选待办曾可绕过 attempt 状态机（审计结论）

审计原文（`INDEPENDENT-AUDIT-001A-F.md` §二）：

> `mcpServerService.ts:808-841`（审计当时的行号，现已漂移）`agentToggleTodayTodo` 仅 `assertScope('write')` 后直接
> `UPDATE attempts SET state=?, revision=?`，**无任何状态机/终态/依赖校验** → ❌ 未修复

风险（给集成方的实际含义）：Agent 可以把**已取消（终态）**的实践重新置为 `todo`，
或改写**父笔记已归档**的待办 —— 即绕过用户可见的状态机，产生"界面解释不了"的状态。

> 目前的修复尝试是在 `UPDATE` 之前插入 `checkAttemptTransition(row.state, nextState, { archived })`，
> 不允许时返回 `400 attempt_state_transition_invalid` 并记 `denied` 审计
> （检索 `mcpServerService.ts` 中的 `checkAttemptTransition`）。
> 是否生效**未验证**（见上方快照）。

### 8.2 P0-06：MCP `tools/call` 曾不按 `inputSchema` 校验（审计结论）

审计原文：

> `executeMcpToolCall` 仍为 `String(args.content ?? '')`、`Boolean(args.archived)` 等强转；
> `inputSchema` 仅作声明，**无 `safeParse`**（仅 diary 的 `dateKeySchema` 单点）→ ❌ 未修复

风险（实测语义，见 `toolArgs.ts` 文件头）：`{ content: 12345 }` 会被静默写成正文 `"12345"`；
`{ expectedRevision: "1" }` 会**静默丢弃**（乐观锁形同没传）；`{ confirm: "false" }` 因为
`Boolean("false") === true` 会变成**真删**。这是"类型错误被静默转成垃圾数据"的典型。

> 修复尝试：`src/server/ai/tools/toolArgs.ts` 提供 17 个工具的 zod 镜像与 `prepareMcpToolCall()`，
> 校验失败抛 `McpInvalidToolArgsError` → JSON-RPC `-32602 invalid params`
> （检索 `mcpServerService.ts` 中 `tools/call` 分支对该异常的捕获）。
> 是否全覆盖、是否与 `inputSchema` 逐字段一致，**未验证**（新文件仍在编辑中）。

### 8.3 P0-05（同步面，与"把本机当同步服务端"的集成方相关）

`applyClientPush` 旧实现只有「列白名单 + 引用策略」两件事，**没有任何领域校验**：
远端可以推进 `attempts.state = 'bogus'`、`step = ''`、`revision = 0`、主键 NULL 等非法行。
审计结论同样是"未修复"；修复尝试见 §8 快照中的 `assertSyncRow.ts`，生效性**未验证**。

### 8.4 其它已确认未修（与集成强相关）

| 项 | 影响 |
| --- | --- |
| `SC-04b`（pending 红名单唯一一项） | 跨设备同步会切断 `attempt.plan_id` 的跨页依赖（见 `DATABASE.md` §8.3） |
| FTS 全量重建 + `catch {}` | 同步后检索索引可能静默不更新（`AI-SECURITY.md` §7 / `DATABASE.md` §7） |

---

## 9. 给集成方的 6 条硬建议

1. **`sync` 令牌单独签发**，不要和"写笔记"的令牌复用；
2. 修改前先 `GET /api/agent/v1/notes/:id` 拿 `revision`，用 `expectedRevision` 做乐观锁
   （并在 P0-06 未确认修复前，**自己保证传的是数字类型**）；
3. 优先 `archive` 而不是 `delete`；`delete` 必须显式 `confirm: true`；
4. 不要依赖 `tools/list` 里列出的工具都可调用 —— 先看令牌作用域；
5. 每次动作后用 `/api/settings/agent-audit`（人类会话）核对审计，不要把审计当"完整日志"
   （只保留 500 条，且写审计失败不阻断请求）；
6. 同步方向：只读设备令牌可 `pull` 不可 `push`；`push` 需要 `sync` + `write` 双能力。

---

## 10. 本文未验证的内容

| 项 | 原因 |
| --- | --- |
| P0-04 / P0-05 / P0-06 的修复是否真的生效 | 修复正在他人工作区落地（未跟踪文件 + 改动），本轮**未运行** `test:agent:mcp` / `test:arch001`，且文件处于编辑中 |
| 与真实 MCP 客户端（Claude Desktop / Cursor 等）的互通 | 未做真机联调；只核对了协议实现与 405/JSON-RPC 行为源码 |
| `agent_audit_logs` 的 500 条滚动在长期运行下的行为 | 只核对源码 |
| OpenAPI 文档与实际端点的逐条一致性 | 未逐条比对生成结果（需要运行时装配） |
| 多设备真实同步（含 `sync` 配对流程的端到端） | 仅有合成 harness（`FINAL-AUDIT.md` §11 未验证项 4） |
