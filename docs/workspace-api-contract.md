# 拾念工作区 HTTP API

本文供 Antigravity、原生客户端和自部署维护者使用。服务端沿用 Fastify、SQLite、Drizzle 和 OpenAI 兼容模型接口。以 HTTP 响应为准，前端可以通过 `GET /api/openapi.json` 获取新增工作区接口、会话和 SSE 的 OpenAPI 3.1 契约。

## 会话与权限

部署者在首次升级时通过环境变量设置 `SHINIAN_OWNER_USERNAME` 和 `SHINIAN_OWNER_PASSWORD`。旧库须选择一个已有用户名。旧库的业务记录原先属于同一工作区，迁移会保留这些记录并撤销旧会话。新库由同一配置建立管理员。密码至少 12 个字符且至多 256 UTF-8 字节。

| 方法及路径 | 请求 | 成功响应 |
|---|---|---|
| `POST /api/session/create` | `{username,password}` | `{ok,accountId,username}` 和 `Set-Cookie` |
| `GET /api/session/check` | 会话 Cookie | `{ok,accountId,username}` |
| `POST /api/session/destroy` | 会话 Cookie | `{ok:true}`，撤销服务端会话 |

浏览器使用同源请求，原生 HTTP 客户端保存并发送 `shinian_sid` Cookie。会话期限为 30 天。API 从会话识别工作区管理员，输入的 `accountId` 无授权效力。所有业务 API、搜索、图谱、模型设置和导出均要求有效会话。跨站写入返回 `403`。TLS 反向代理保留原始 Host，将域名加入 `SHINIAN_ALLOWED_HOSTS`，并设置 `SHINIAN_SECURE_COOKIE=1`。

登录可能返回 `400 invalid_credentials_input`、`401 invalid_credentials`、`429 login_rate_limited` 或 `503 workspace_setup_required`。普通 API 在会话失效时统一返回 `401 unauthenticated`。登录失败达到每分钟 8 次时返回 `Retry-After`。

## 通用请求规则

- 使用 `application/json`。时间戳为 Unix 毫秒，ID 为区分大小写的字符串。
- 新工作区列表的 `limit` 默认为 20，最大为 100。`offset` 默认为 0。使用响应的 `nextOffset` 读下一页，`null` 表示结束。排序带稳定 ID，同期新增或更新可能改变后续页。
- `400 invalid_request` 带 `issues[].path` 和 `issues[].code`。资源缺失返回 `404`。版本过期返回 `409 revision_conflict` 和 `currentRevision`。
- 声明 `operationId` 的写入在整个工作区使用唯一键。为每次用户动作生成新 ID。重试时保留动作、请求和 ID。同一键绑定不同输入返回 `409 operation_id_conflict`。计划操作重放原修订，草案重放当前草案，确认操作重放此前接受的计划修订。已删除资源返回 `404`。
- Model Provider 共用现有 BYOK 配置、连接测试和模型列表。模型未配置或停用时返回 `409 ai_not_configured` 或 `409 ai_disabled`。网关、结构或引用校验失败返回 `502`，模型超时返回 `504 timeout`。

## 念头与主题

沿用 `POST /api/captures` 保存原文，`PATCH /api/captures/:id` 以 `{rawText,revision}` 显式保存编辑，现有归档及检索路径继续可用。

| 方法及路径 | 请求 | 成功响应 |
|---|---|---|
| `POST /api/captures/:id/organize-draft` | 路径中的普通念头 ID | `{draft:{title, organizedText, questions}, source}`，保留原记录 |
| `POST /api/captures/:id/topic` | `{title,operationId,description?,category?,exploringQuestion?,continueNote?}` | 现有主题详情和 `replayed`，含原念头成员 |
| `POST /api/topics`、`PATCH /api/topics/:id` | 现有字段，加可选 `description`、`category` | `topic` 包含简介及分类，清除时传 `null` |

`description` 和 `category` 各不超过 1000 字。探索目标沿用 `exploringQuestion`。主题可以为空、归档、无截止时间。主题成员、主题问答和主题导出沿用既有接口约定。见 [主题 API](topic-api-contract.md) 和 [主题导出 API](topic-export-api-contract.md)。

## 计划与规划草案

`content` 必须包含 `title`、`goal` 和 `steps`。可包含 `analysis`、`resources`、`adjustments`、`rationale`、`uncertainty`。资源为用户可编辑的说明字符串。步骤必须含 `id`、`title`，可含 `description`、`estimatedMinutes`、`dependsOn`、`optional`。每份计划最多 30 步，稳定步骤 ID 用于保存实践关联，依赖须引用同一版本内的步骤且无环。保留某步骤时沿用其 ID。

| 方法及路径 | 请求 | 成功响应 |
|---|---|---|
| `GET /api/plans` | `status?`、`topicId?`、分页 | 计划分页 |
| `POST /api/plans` | `{content,topicId?,operationId}` | `201 {plan,replayed}` |
| `GET /api/plans/:id` | ID | `{plan}` |
| `PATCH /api/plans/:id` | `{content?,topicId?,revision,operationId}` | `{plan,replayed}` |
| `POST /api/plans/:id/transition` | `{status,revision,operationId}` | `{plan,replayed}` |
| `GET /api/plans/:id/versions` | 分页 | 修订分页，由新到旧 |
| `GET /api/plans/:id/steps` | ID | `{planId,revision,status,steps[]}`，含用户决定的进度 |
| `POST /api/plans/:id/steps/:stepId/decision` | `{decision,revision,operationId,attemptId?,note?}` | `{step,replayed}`，`decision` 为 `done`/`skipped`/`reopened` |
| `DELETE /api/plans/:id` | `{revision}` | `{ok:true}`，保留已有实践和日程 |
| `POST /api/ai/plan-drafts` | `{prompt,topicId?,targetPlanId?,refs?,allowClarify?,operationId}` | 首次 `201 {draft,questions:null,replayed:false}`，重放 `200`；`allowClarify:true` 且信息不足时 `200 {draft:null,questions[]}` |
| `GET /api/plan-drafts` | `status?`、`targetPlanId?`、分页 | 草案分页 |
| `GET /api/plan-drafts/:id` | ID | `{draft}` |
| `PATCH /api/plan-drafts/:id` | `{content,revision}` | `{draft}` |
| `POST /api/plan-drafts/:id/accept` | `{content,revision,operationId}` | `{draft,plan,replayed}` |
| `POST /api/plan-drafts/:id/defer`、`/save`、`/reject` | `{revision,operationId}` | `{draft,plan:null,replayed}`，`save` 与 `defer` 同义 |
| `DELETE /api/plan-drafts/:id` | `{revision}` | `{ok:true}`，保留已接受的计划 |

草案带 `sources[]`：生成时模型实际使用的真实记录快照（`{ref,title,excerpt,revision,href,basis}`），用于事后追溯"这条建议依据什么提出"。旧数据为空数组。

步骤正文保存在计划版本快照 `content_json` 内，**没有独立的 PlanStep 表**；`plan_step_decisions` 只记录用户对某步骤的明确决定（`done`/`skipped`/`reopened`），按 `(plan_id, step_id)` 唯一，步骤 ID 在修订间稳定沿用，因此改计划内容不会清空完成标记。AI 没有任何写入该表的路径。

新计划为 `active`。`active` 可暂停、完成或放弃。`paused` 可恢复、完成或放弃。`completed` 和 `abandoned` 可显式重新开始。`PATCH` 保存完整内容的新修订。`topicId:null` 解除主题关联。

草案可从 `pending` 转为 `deferred`、`accepted` 或 `rejected`，暂存后仍可编辑或决定。未决定草案七天后显示 `expired`。接受时提交**完整的最终认可内容**，包括用户希望保留的步骤与依赖。已有计划的修改建议绑定 `targetPlanId` 和 `targetRevision`，目标变更后须重建建议。已处理草案返回 `409 plan_draft_finalized`，过期为 `plan_draft_expired`，目标变更为 `plan_draft_stale`。重复生成进行中为 `generation_in_progress`。确认草案只提交计划修订，实践和日程各由其独立操作创建。

## 实践与经验

| 方法及路径 | 请求 | 成功响应 |
|---|---|---|
| `GET /api/attempts` | `topicId?`、`planId?`、分页 | 实践分页 |
| `POST /api/attempts` | `{step,operationId,captureId?,topicId?,planStep?,state?,resultText?,outcome?,observedAt?,actionDescription?,problems?,openQuestions?,followUp?,evidence?}` | 首次 `201 {attempt,replayed:false}`，重放 `200` |
| `PATCH /api/attempts/:id/details` | `{revision,actionDescription?,problems?,openQuestions?,followUp?,evidence?}` | `{attempt}` |
| `POST /api/attempts/:id/experience-draft` | 有实际结果的实践 ID | `{draft,source,confirmation}` |

独立实践的 `captureId` 为 `null`。`planStep` 为 `{planId,stepId,revision}`，服务端验证计划修订和步骤，随后保存版本引用。计划状态不会触发实践结果变更。`evidence` 可放最多 12 条 `{label,url}`，接受 HTTP(S) URL，服务端保存链接文本而不读取文件内容。全量替换证据链接时传数组，清空时传 `[]`。已有详情、状态与结果更新仍用 `GET/PATCH /api/attempts/:id`。

使用确认页将 AI 经验草案与 `confirmation` 中的来源元数据提交至 `POST /api/experiences`，同时提供新的 `operationId`。允许修改标题、理解、条件和限制，保留来源 ID、`expectedSourceRevision` 和模型整理标记。实践变更后确认返回 `409 context_changed`，前端重新获取草案。草案接口本身只返回建议。用户也可使用现有手动经验入口和证据选择器。见 [经验 API](experience-note-api-contract.md) 和 [日程 API](schedule-api-contract.md)。

### 持久化经验草案（TASK-005）

AI 整理结果现在可以落库，从而支持修改后接受、部分接受、拒绝、防重复与事后追溯。旧的瞬时接口保持不变。

| 方法及路径 | 请求 | 成功响应 |
|---|---|---|
| `POST /api/ai/experience-drafts` | `{attemptId,operationId}` | `201 {draft}`，状态 `pending` |
| `GET /api/experience-drafts` | `status?`、分页 | 草案分页 |
| `GET /api/experience-drafts/:id` | ID | `{draft}` |
| `PATCH /api/experience-drafts/:id` | `{revision,content?,verificationStatus?}` | `{draft}`，仅 `pending` 可改 |
| `POST /api/experience-drafts/:id/accept` | `{revision,operationId,content?,verificationStatus?}` | `{draft,experienceId,replayed}` |
| `POST /api/experience-drafts/:id/reject` | `{revision,operationId}` | `{draft,replayed}`，不产生经验 |

草案把 `facts`（记录中的事实）、`inferences`（AI 推断）、`openQuestions`（未解决的问题）分开保存，并带 `sourceKeys` 来源快照。`verification_status` 只有 `unverified`/`user_confirmed`/`disputed`，**没有 verified 自动值**：用户确认只代表认可保存。实践状态新增 `interrupted`，`attempts.schedule_id` 支持从日程补录实践。见 [实践与经验交接](practice-experience-handoff.md)。

## 知识关系与个人记忆

知识节点引用格式为 `capture:<id>`、`experience:<id>`、`attempt:<id>`、`topic:<id>`、`plan:<id>`。节点来自当前可访问的真实记录。链接的 `basis` 保存依据，`origin` 为 `user`、`system` 或 `ai`。

| 方法及路径 | 请求 | 成功响应 |
|---|---|---|
| `GET /api/knowledge-relations` | `node?`、`topicId?`、`type?`、`status?`、`from?`、`to?`、分页 | 关系分页、`focus` 及本页 `nodes` |
| `GET /api/knowledge-relations/:id` | 关系 ID | `{relation}` |
| `POST /api/knowledge-relations` | `{sourceRef,targetRef,type,basis}` | `201 {relation}`，状态 `confirmed` |
| `POST /api/ai/knowledge-relations` | `{sourceRef,targetRef}` | `{relation}`，若有建议为 `pending`，资料不足为 `null` |
| `PATCH /api/knowledge-relations/:id` | `{revision,type?,basis?,status?}` | `{relation}` |
| `DELETE /api/knowledge-relations/:id` | `{revision}` | `{ok:true}` |
| `GET /api/memories` | `kind?`、`q?`、`enabled?`、分页 | 记忆分页 |
| `GET /api/memories/:id` | ID | `{memory}` |
| `POST /api/memories` | `{kind,content,sourceRef}` | `201 {memory}` |
| `PATCH /api/memories/:id` | `{revision,kind?,content?,sourceRef?,enabled?}` | `{memory}` |
| `DELETE /api/memories/:id` | `{revision}` | `{ok:true}` |

关系列表默认只展示 `confirmed`，按创建时间毫秒筛选。`related`、`supports`、`contradicts`、`depends_on` 可手动输入或由模型提出。已有成员、引用和证据以 `contains`、`references`、`evidence` 投影，可通过原业务 API 编辑。用 `PATCH` 将待确认关系设为 `confirmed` 或 `rejected`。若存在同方向同类型的活动关系，返回 `409 knowledge_relation_exists`。

记忆仅通过用户提交写入。`kind` 可为 `preference`、`interest`、`goal`、`decision`、`progress`、`experience`、`conclusion`，另有 `knowledge`、`contextual_fact`。每条记忆必须绑定来源。禁用或删除会立即停止新的检索和发送，正在生成的引用型回答会在返回前重新校验。记忆型回答只在当前请求返回，无持久化生成副本或检索缓存。删除来源会在数据库事务内清除关联的记忆和语义关系。

### 记忆状态机与候选（TASK-006）

| 方法及路径 | 请求 | 成功响应 |
|---|---|---|
| `POST /api/ai/memory-candidates` | `{kind,content,sourceRef,basis?,scope?,topicId?,validUntil?,extraSourceRefs?}` | `201 {memory,duplicateOf,conflicts}`，状态 `candidate` |
| `POST /api/memories/:id/confirm` | `{revision,supersedes?}` | `{memory}`，转 `active` |
| `POST /api/memories/:id/reject` | `{revision}` | `{ok:true}`，候选被移除 |
| `POST /api/memories/:id/disable`、`/enable` | `{revision}` | `{memory}` |

记忆状态为 `candidate`/`active`/`superseded`/`disabled`/`expired`；`expired` 由 `validUntil` 在读取时计算。`verificationStatus` 只有 `unverified`/`user_confirmed`，**没有 verified 自动值**。手动创建的记忆直接 `active`；AI 提取的一律先落 `candidate`，用户确认后才参与检索。等价候选返回 `duplicateOf` 而不新增，冲突候选返回 `conflicts[]` 且不覆盖。`/api/ai/respond` 支持 `useMemory:false` 关闭记忆注入。见 [个人记忆与上下文交接](memory-handoff.md)。

## AI 意图、证据与流式输出

| 方法及路径 | 请求 | 成功响应 |
|---|---|---|
| `POST /api/ai/intent` | `{input,mode?}` | `{mode,requiresChoice}` |
| `GET /api/ai/recall` | `q`、`topicId?` | `{records:[Reference]}` 本机字面检索 |
| `POST /api/ai/respond` | `{mode,input,topicId?,planId?,refs?,history?}` | `{answer,citations,status}` |
| `POST /api/ai/assist-capture/stream` | `{message,history?}` | `text/event-stream` |

意图支持 `capture`、`discuss`、`explore`、`plan`、`recall`、`review`。意图路由是本地判断，无模型调用和写入。`requiresChoice:true` 时展示模式选择。选择记录时提交 `POST /api/captures`，选择规划时提交草案生成。其它模式可用 `/ai/respond`，或沿用专门的问答、回顾与研究流程。

先本地检索，用户选择本次发送的引用。选择主题或计划会发送一个有长度上限的摘要。每次最多发送 8 条去重来源、6 条对话历史，序列化输入上限 18,000 字符。引用对象包含 `ref,title,excerpt,revision,href,basis`，记忆引用另有 `sourceRef`。模型整理经验的 `basis` 标记为 `model_inference` 或 `model_observation`。没有引用依据时回忆回答返回 `status:no_evidence`，来源变化返回 `409 context_changed`。模型提供的 ID 必须在当次发送集合中，引用链接由服务端根据真实 ID 生成。

SSE 每条事件是 `event: <name>\ndata: <json>\n\n`。

| 事件 | JSON 数据 |
|---|---|
| `start` | `{modelId,configName}` |
| `delta` | `{text}`，追加回复片段 |
| `done` | `{reply,draft,modelId,configName,usage,durationMs}` |
| `error` | `{error,message}` |

收到 `done` 后才展示可用草案。HTTP 前置错误仍为 JSON。断流由客户端重试。`/ai/respond` 和结构化草案接口使用 JSON 响应。

相关既有契约见 [AI 设置](ai-api-contract.md)、[问答](ask-api-contract.md)、[阶段回顾](review-api-contract.md)、[研究](research-api-contract.md)。

## 数据迁移、导出与恢复

`GET /api/export` 返回版本 8 的 JSON。业务数据包括计划及修订、主题新增字段、实践详情、记忆及已确认知识关系。旧导出字段保留。未确认的模型草案留在 SQLite 备份中。会话、密码哈希、主密钥和模型凭据不进入 JSON 导出。工作区业务对象继续使用各自的删除入口，彻底退役整个工作区通过管理员离线处理数据库、密钥和各处备份完成。

升级前使用 `npm run backup` 生成一致性快照，将快照恢复到隔离路径后运行服务迁移。另行保管同一份 `db/master.key` 或 `SHINIAN_MASTER_KEY_FILE` 指定的密钥文件。恢复和检查命令见 [备份恢复](backup-notes.md)。单人部署使用单一数据库和管理员，多人部署应各自使用独立实例和独立数据目录。

当前计划中的扩展包括多账号工作区、二进制附件、持久化对话、MCP 工具和更多模型能力探测。工具注册接口已预留读、建议、写入与外部操作类别，写入及外部操作要求服务端验证具体操作的确认授权。当前 AI 入口只授权读取所选资料及生成建议。

## 机器可读接口契约（`GET /api/openapi.json`）

该端点返回 OpenAPI 3.1 文档，**覆盖服务端实际注册的每一个 `/api` 端点**，不是手工维护的子集。

- 来源：Fastify `onRoute` 钩子逐条收录真实注册的路由；本节列出的 35 个工作区接口另有完整 schema，优先级更高。
- 规模以响应内的 `x-catalog` 为准（撰写时为 154 个操作 / 117 个路径）。
- 每个操作都显式声明 `security`：除 `/api/session/create` 外均要求会话 Cookie。
- `x-implementation` 标记该端点的契约成熟度：
  - 无该字段（`typed`）：带完整请求体与响应 schema，可直接生成客户端类型。
  - `'legacy-untyped'`：既有实现，只声明方法、路径、安全要求与状态码集合；请求/响应约定参见本目录下对应的 `*-api-contract.md`。
- 端点本身也要求登录，未登录返回 `401 unauthenticated`。

`legacy-untyped` 不代表功能缺失，只表示尚未为它生成机器可读 schema。前端若需某条 legacy 端点的强类型，请先在该端点补齐 zod 契约，而不是在客户端手写类型。
