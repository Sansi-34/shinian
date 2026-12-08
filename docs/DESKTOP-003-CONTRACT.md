# SHINIAN DESKTOP-003 · 前端接入契约（Antigravity）

> 状态：源码已实现，**运行时未验证**（本轮禁止启动服务/调用真实模型）。凡标注 UNVERIFIED 的能力都不得在 UI 上宣称已验证。
> TypeScript 类型的唯一权威在 `src/client/types.ts`，请求封装在 `src/client/api.ts`。本文只描述契约，不重复类型全文。

## 0. 三条不可违反的前端规则

1. **不得伪造 AI 回复**：`ai_not_configured` / `ai_disabled` / `model_unavailable` / `desktop_offline_remote_blocked` / `network_level_not_granted` 一律如实展示，不得插入假回答。
2. **不得把未发送的来源显示为已使用**：以服务端 `disclosure` 为准（`candidates[].status` + `sent` + `cited`）。
3. **不得把半截流式文本当完整回答**：只有 `status='complete'` 或 SSE `done` 才算完成；`interrupted` / `failed` 必须显示为未完成。

## 1. 会话（DESKTOP-003A）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/conversations` | 会话列表。query：`status=active\|archived`、`topicId`、`q`、`limit`、`offset` |
| POST | `/api/conversations` | 新建。body：`{title?, topicId?, partnerMode?, operationId?}`；返回 201 `{conversation}` |
| GET | `/api/conversations/:id` | 会话 + 消息页。query：`beforeSeq`、`limit`、`offset` |
| PATCH | `/api/conversations/:id` | 改名 / 关联主题 / 切模式 / 归档。body 必须带 `revision`（乐观锁，冲突返回 409 `revision_conflict` + `currentRevision`） |
| DELETE | `/api/conversations/:id` | 删除会话与消息（body `{revision}`）。连带删除「以该会话为主来源」的记忆（触发器） |
| GET | `/api/conversations/:id/messages` | 消息分页。query：`beforeSeq?`、`afterSeq?`、`limit`、`offset` |
| POST | `/api/conversations/:id/messages` | **发送一轮**：body 同 `CompanionChatInput`；用户消息与助手消息都由服务端落库 |
| POST | `/api/conversations/:id/messages/stream` | 同上但走 SSE（事件见 §4） |
| POST | `/api/conversations/:id/cancel` | 中断正在跑的一轮；返回 `{cancelled, messageId}` |
| POST | `/api/conversations/:id/context` | **只预览**：会发送什么上下文、预算怎么分（不调用模型） |

语义要点：

- `message.status` 状态机：`pending → streaming → complete | interrupted | failed`。前端按它渲染，而不是自己猜。
- `seq` 是会话内单调序号：翻页用 `beforeSeq` 游标，不要依赖时间戳。
- 会话与消息都在**租户库**里：一个 Vault 一个库，跨 Vault 不存在混用路径（切换 Vault 由桌面壳层重启 Core 实现）。
- `titleSource='auto'` 时标题由首条用户消息确定性截取（`deriveTitle`），不额外调用模型。

## 2. 伙伴模式（DESKTOP-003C）

- 枚举：`auto | tutor | practice | thinking | free`；`auto` = 由服务端按意图确定性推断。
- 用户可**主动指定或当场纠正**：请求体 `partnerMode`，或 `PATCH /api/conversations/:id {partnerMode}` 持久化。
- 响应回传 `partner: {mode, label, source:'user'|'auto', reason, description}`：`source='auto'` 时界面应显示「自动（可纠正）」。
- 模式只**收紧**行为，不授予写入权限；任何模式下 AI 都不能创建任务/改目标/写正式记忆。

## 3. 历史指代（DESKTOP-003A §03）

「继续昨天的实验」「上次那个问题」「我们接着学习」会触发服务端历史指代解析：

- 响应可能返回 `status='needs_confirmation'`，`candidates[]` 里带真实候选（`kind: 'conversation' | 'topic'`），`question` 是可展示的追问。**前端必须让用户选，不得自动选一个。**
- `historyReference: {status, question, chosen, evidence}`：`status` ∈ `none | resolved | needs_confirmation | abandoned_only`；`abandoned_only` 表示候选都已被归档/放弃，**不会自动恢复**。
- 找不到时返回 `status='none'`：AI 应明说「没有找到相关历史」，不得编造。

## 4. 流式事件（SSE）

`POST /api/conversations/:id/messages/stream`，`content-type: text/event-stream`：

| event | data |
|---|---|
| `status` | `{status, messageId, conversationId, seq}`（`pending` → `streaming` → `complete/interrupted/failed`） |
| `delta` | `{text}`：仅 `answer` 字段的可显示增量 |
| `done` | `{conversationId, userMessageId, assistantMessageId, status, answer, disclosure, degraded, modelId, outboundStatus}` |
| `error` | `{conversationId, error, status, message}`：真实错误码，例如 `ai_not_configured` |

前端建议：收到 `error` 后仍调用 `GET /api/conversations/:id/messages` 拿到落库的 `interrupted/failed` 消息，保持界面与服务端一致。

## 5. 上下文与预算（DESKTOP-003D）

- `ContextDisclosure`（`disclosure` 字段）新增：
  - `conversation?: {conversationId, includedTurns, withheldByMemory, droppedByBudget, usedChars}`
  - `budget?: ContextBudgetPlan`（`limitChars / reservedSystemChars / reservedToolSchemaChars / availableForSources / usedForSources / usedForConversation / sections / trimmed / notes`）
  - `toolResults?: Array<{toolId, title, chars}>`
- `POST /api/ai/context` 新增入参 `conversationId`；`POST /api/conversations/:id/context` 直接返回上述结构 + `dropped` + `withheld` + `scene`。
- 预算语义：总预算先扣**系统提示**与**工具描述**与**会话历史**，剩余才是来源额度；不足时 `budgetPlan.trimmed=true` 并逐条写 `dropped[].reason`（安全裁剪，绝不超支发送）。

## 6. 来源三态（沿用 DESKTOP-002 契约，不新增状态值）

`disclosure.candidates[].status` ∈ `sent | dropped | withheld | excluded`：

- `sent`：真实进入模型请求；
- `dropped`：检索到但被场景/预算裁掉（`reason` 说明是哪一种配额）；
- `withheld`：因**授权**扣留（关闭长期记忆、场景不允许，`reason` 说明原因）；
- `excluded`：不可引用（已停用/过期/已删除/无来源）。

`disclosure.sent` / `cited` / `rejectedCitations`：模型声称引用但**未实际发送**的 ref 一律进 `rejectedCitations`，界面不得显示为来源。

## 7. 记忆生命周期（DESKTOP-003B）

沿用既有接口，新增/变化如下：

| 能力 | 契约 |
|---|---|
| 候选来源绑定 | `POST /api/ai/memory-candidates` 的 `sourceRef` 支持 `conversation:<id>`（记忆来自哪一轮对话） |
| 敏感推断拦截 | 同一接口新增 `userStated?: boolean`；AI 从普通聊天推断的敏感类目（身份/联系方式/心理/健康/人格/亲密关系/信仰）→ **400 `memory_sensitive_inference_blocked`**，`categories[]` 给类目名 |
| 敏感标记 | `PersonalMemory.sensitivity = {sensitive, categories, labels}`：用户自己录入的敏感信息允许保存，界面据此提示 |
| 来源状态 | `PersonalMemory.sources[].status = 'live' \| 'missing'`：原始记录已删除时来源不可再核，记忆本身保留 |
| 旧记忆取代 | `PATCH /api/memories/:id` 或确认候选时带 `supersedes: string[]`：旧记忆变 `superseded`（不删除、不覆盖），`PersonalMemory.replacedBy` 反向可查 |
| 过期落库 | 到期记忆由服务端真正写成 `expired`（`enabled=0`）；`GET /api/memories?status=expired` 能查到 |
| 生命周期完整性 | 原始记录 → 候选(`candidate`) → 用户确认(`active`) → 取代(`superseded`) / 停用(`disabled`) / 过期(`expired`) → 删除（硬删） |

**「用户确认」≠「客观事实」**：`verificationStatus='user_confirmed'` 只表示用户认可，不等于被独立验证。

## 8. 授权与安全（沿用 DESKTOP-002，未解除任何门禁）

- 全局长期记忆开关：`GET/PUT /api/settings/memory`（服务端权威）。关闭后：不检索、不注入、**本会话历史中含记忆派生内容的回答也不回传**（`withheldByMemory` 计数）。
- 每次出站都要服务端授权（`outboundGuard`）；前端拿到的 `disclosure` 就是真实发送面。
- `P0-01 / MEMORY-002` 出站授权门禁已全量收口：所有业务出站通道强制携带服务端显式 `grant` 与 `ledger`，`GRANTLESS_DECLARATION_ALLOWLIST` 已清空，`recheckGrantAtSend()` 在无法获取当前授权时对记忆相关请求执行 fail-closed 拒绝。
- 联网分级与离线门禁：桌面默认允许 L1（本机回环模型）与 L2（用户主动配置的远程 BYOK 模型；未配置模型时不发外网），L3 联网研究与第三方 MCP 执行在桌面壳层默认关闭；若显式启用 `offlineOnly`（如 `SHINIAN_OFFLINE_ONLY=1`），则锁定仅本机回环（`desktop_offline_remote_blocked`）。前端不得提供任何绕过开关。
- **已发送不可撤回**：撤权/删除只影响后续请求与本地召回，不得向用户宣称「已从模型侧撤回」。

## 9. 错误码（本轮相关）

| 码 | HTTP | 含义 |
|---|---|---|
| `conversation_not_found` | 404 | 会话不存在（可能已被删除） |
| `revision_conflict` | 409 | 乐观锁冲突，body 带 `currentRevision` |
| `memory_sensitive_inference_blocked` | 400 | 敏感推断被拒（附 `categories`、`reason`） |
| `memory_expired` / `memory_disabled` | 409 | 引用已失效/停用记忆 |
| `ai_not_configured` / `ai_disabled` | 409 | 模型未配置/已停用（**show as-is**） |
| `model_unavailable` | 502 | 模型不可用 |
| `outbound_denied` | — | 出站被授权拒绝（本轮一个字节都没出站） |
| `cancelled` | — | 本轮被用户中断 |
