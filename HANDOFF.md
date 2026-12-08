# 拾念 SHINIAN — 前后端协作交接记录（HANDOFF）

> 更新时间：2026-11-28｜前端负责人：Antigravity｜后端负责人：DeepSeek / Codex

---

## 一、FRONTEND-003 已完成联调的真实接口清单

前端严格依据 [docs/workspace-api-contract.md](docs/workspace-api-contract.md) 与 `GET /api/openapi.json` 进行联调，**未猜测未定义字段、未修改任何后端业务逻辑或数据库结构**：

| 业务环节 | 前端调用方法（`src/client/api.ts`） | 实际后端端点 | 契约遵循要点 |
| --- | --- | --- | --- |
| 首页协同规划多轮讨论 | `api.aiRespond` | `POST /api/ai/respond` | `mode: 'discuss'` + 最多 6 条历史；普通讨论绝不写入数据库或自动生成正式计划 |
| 生成可编辑规划草案 | `api.generatePlanDraft` | `POST /api/ai/plan-drafts` | 携带幂等 `operationId`、支持 `topicId` / `targetPlanId` / `AbortSignal` 取消 |
| 草案列表 / 详情 / 编辑 | `api.listPlanDrafts` / `getPlanDraft` / `editPlanDraft` | `GET /api/plan-drafts`、`GET/PATCH /api/plan-drafts/:id` | 经 `sanitizePlanContent` 严格清理，匹配 `z.strictObject` 与无环依赖；409 `revision_conflict` 保留本地草稿并支持拉取最新版 |
| 暂存 / 拒绝草案 | `api.deferPlanDraft` / `rejectPlanDraft` | `POST /api/plan-drafts/:id/defer`、`/reject` | 携带 `revision` + `operationId`；拒绝采用 `HoldConfirm` 防误触 |
| 用户确认生成正式计划 | `api.acceptPlanDraft` | `POST /api/plan-drafts/:id/accept` | 仅提交用户勾选采纳的步骤（自动剔除未选步骤与悬空 `dependsOn`）；重试复用同一 `operationId` 幂等防重 |
| 手动新建 / 编辑 / 列表 / 详情 / 修订历史 / 删除 | `api.createPlan` / `editPlan` / `listPlans` / `getPlan` / `listPlanVersions` / `deletePlan` | `GET/POST /api/plans`、`GET/PATCH/DELETE /api/plans/:id`、`GET /api/plans/:id/versions` | 无 AI 配置时完整可用；保留步骤稳定 `id`；删除仅移除计划结构，不删实践与日程 |
| 计划生命周期流转 | `api.transitionPlan` | `POST /api/plans/:id/transition` | 支持 `active` / `paused` / `completed` / `abandoned` 合法状态转换 |
| 独立日程授权（严格默认不勾选） | `api.createPractice` + `api.createSchedule` | `POST /api/attempts` + `POST /api/attempts/:id/schedules` | 仅当用户显式开启日程开关并勾选具体步骤及时间后调用；支持 `409 schedule_conflict` 冲突决策 |
| 主题元数据扩展 | `api.createTopic` / `updateTopic` / `getTopic` | `POST /api/topics`、`GET/PATCH /api/topics/:id` | 同步支持 `category` 与 `description`（清空传 `null`） |

---

## 二、需与后端协调的契约观察与建议（3 项）

以下均已在前端现有契约内做了无冲突适配，但建议后续迭代中由后端评估补齐：

1. **规划草案的「用户实际限制」专用字段（`constraints`）**：
   - **现状**：`PlanContent`（`z.strictObject`）包含 `title`、`goal`、`analysis`、`steps`、`resources`、`adjustments`、`rationale`、`uncertainty`，暂无独立 `constraints` 字段。
   - **当前适配**：前端在草案组件中将「你的实际限制与调整边界」双向映射到契约合法字段 `adjustments`，并在生成草案时将多轮讨论中的实际限制写入 `prompt`。
   - **建议**：若后端希望结构化区分“用户实际限制”与“后续调整建议”，可在 `PlanContent` 中增加可选字段 `constraints?: string`（max 1200）。
2. **多轮讨论迭代同一份规划草案（`sourceDraftId`）**：
   - **现状**：`POST /api/ai/plan-drafts` 支持 `targetPlanId`（调整已有正式计划），尚不支持 `sourceDraftId`（就地修订同一份 `pending`/`deferred` 草案并递增其 `revision`）。
   - **当前适配**：在首页草案点「继续讨论」后，多轮讨论通过 `POST /api/ai/respond` 进行，再生成的新草案为一条新 `PlanDraft`；原草案保留在暂存/待审阅列表由用户决定。
   - **建议**：后续如增加 `sourceDraftId?: resourceId` 或草案版本链，前端可无缝原地刷新草案并高亮 diff。
3. **草案列表按主题服务端筛选（`GET /api/plan-drafts?topicId=...`）**：
   - **现状**：`GET /api/plan-drafts` 查询参数目前仅接收 `status`、`targetPlanId`、`limit`、`offset`（`z.strictObject`，传 `topicId` 会报 `400 invalid_request`）。
   - **当前适配**：主题工作空间（`TopicV2Page`）调用 `GET /api/plan-drafts?limit=50` 后在前端按 `draft.topicId === topicId` 精确筛选。
   - **建议**：后端可在 `draftList` 中开放可选 `topicId` 过滤参数，避免草案数量增多后分页漏读。

---

## 三、原型与正式联调边界说明

- **正式业务页面（100% 真实服务端数据，零 Mock）**：`/`（首页统一输入工作台）、`/plans`（规划列表）、`/plans/:planId`（正式计划详情）、`/topics/:topicId`（通用主题工作空间）、`/schedule`（统一智能日程工作空间）。
- **独立交互原型（显式标注模拟数据）**：`/prototype/co-planning`（用于 `FRONTEND-002` 纯交互评审，顶栏明确声明模拟数据，绝不调用服务端写入接口，不污染数据库）。

---

## 四、FRONTEND-004 智能日程与计划协调对接状态（待后端 TASK-004 契约补充）

### 已真实对接的现有后端日程接口
- `GET /api/schedules?from=&to=&timezone=`（支撑周视图、日视图、月视图、今日安排与客观空隙计算）
- `POST /api/attempts` + `POST /api/attempts/:attemptId/schedules`（手动新增个人日程 / 关联计划步骤日程 / 确认虚线预览建议正式写入，完整支持 `operationId` 幂等与 `409 schedule_conflict`）
- `PATCH /api/schedules/:id` & `POST /api/schedules/:id/cancel`（日程动态调整前后对比确认、影响检查、`409 revision_conflict` 冲突保留草稿、取消占位）
- `POST /api/ai/respond`（`mode: 'discuss'`，结合真实本周日程与活跃计划进行自然语言时间协调分析）

### 待后端 TASK-004 补齐的 3 项专用契约（前端已诚实标注待接入，绝不用假数据掩盖）
1. **课程表存储与文件导入流**：建议提供 `GET /api/courses`、`POST /api/courses/import/preview`（解析文件并返回冲突与重复检测）、`POST /api/courses/import/confirm`（幂等确认入库）。
2. **持久化 AI 日程协调提案草案**：目前前端通过 `POST /api/ai/respond` + 真实周日程空隙计算提供虚线预览与本页暂存；如后端新增 `/api/ai/schedule-proposals`（支持跨设备暂存、拒绝与结构化时间建议），前端可直接无缝替换预览来源。
3. **AI 结构化动态改期提案**：目前前端已在 `ScheduleAdjustModal` 实现「原安排 vs 新安排 + 调整原因 + 影响检查 + 确认落库」完整交互并直连 `PATCH /api/schedules/:id`；待后端提供 AI 主动提出的批量改期提案接口后可直接复用该对比确认视图。

---

## 五、FRONTEND-005 实践记录与经验沉淀真实对接情况

全部 5 组核心交互均已 100% 对接服务端真实接口（零 Mock，未改动后端代码）：
- **快速实践记录与补充详情**：`POST /api/attempts`（支持无 `captureId` 独立实践、可选 `topicId`、可选 `planStep`）、`PATCH /api/attempts/:id/details`（补充 `problems` / `openQuestions` 等，含 `revision` 乐观锁），无 AI 时 100% 正常保存。
- **计划步骤联动**：`GET /api/plans/:id/steps`、`POST /api/plans/:id/steps/:stepId/decision`（记录实践与标记步骤完成彻底解耦，支持关联已有实践，不强制填写总结）。
- **AI 经验整理建议与确认保存**：`POST /api/attempts/:id/experience-draft` → 用户在对话内编辑、选择性保存/全部保存/忽略/重新整理 → `POST /api/experiences`（携带 `expectedSourceRevision`、`by: 'model'`、`modelBasis`）+ 可选 `POST /api/knowledge-relations`。
- **主题整合与经验详情**：`GET /api/attempts?topicId=...`、`GET /api/experiences/:id`、`GET /api/knowledge-relations?node=experience:<id>`，在主题中自然聚合相关念头、当前计划、历史实践、已沉淀经验与尚未解决的问题。

> 注：前端已同步观察到后端刚刚合入 `b752683`（TASK-004 通用日程模型与冲突空闲计算），后续如启动 `FRONTEND-004b` 可立即把 `/schedule` 与课程表导入升级对接至 `docs/schedule-handoff.md` 新契约。



---

## 六、FRONTEND-006：拾念记忆与上下文体验（已完整对接 TASK-006 `af9a7cd` & `f143e4b`）

### 1. 已真实对接的服务端接口清单（零本地缓存冒充长期记忆）
- **个人记忆完整状态机（`docs/memory-handoff.md`）**：
  - `GET /api/memories`（支持 `kind` / `q` / `enabled` / `status` 与分页，覆盖全部 9 种记忆类型、多来源 `sources[]` 及 `candidate / active / disabled / superseded / expired` 五态）
  - `GET /api/memories/:id`、`POST /api/memories`（手动保存直接生效 `active` + `user_confirmed`）
  - `PATCH /api/memories/:id`（行内编辑内容/类型/范围/有效期，带乐观锁 `revision`）
  - `DELETE /api/memories/:id`（乐观锁 `revision` 删除，不影响关联原始业务记录）
  - `POST /api/ai/memory-candidates`（候选真实落库为 `status=candidate`，支持 `duplicateOf` 等价防重与 `conflicts[]` 冲突提示且绝不静默覆盖旧记忆）
  - `POST /api/memories/:id/confirm`（支持勾选 `supersedes[]` 取代冲突旧记忆）、`POST /api/memories/:id/reject`（拒绝并移除候选）
  - `POST /api/memories/:id/disable`、`POST /api/memories/:id/enable`（服务端立即停用/恢复）
- **服务端 ContextEngine 与对话上下文透明化**：
  - `POST /api/ai/context`：进入或切换历史主题对话时，传递真实 `topicId` 与 `useMemory`，由服务端确定性恢复 `topicState`（真实计划步骤进度、最近实践、未解决问题、已确认决策记忆）与精选 `sources[]`，绝不在前端拼接固定提示词冒充长期上下文。
  - `POST /api/ai/respond`：透传真实 `topicId`、`refs` 与 `useMemory`；回答底部展示轻量的「参考了 N 条个人记忆、M 条个人记录」入口，点击展开服务端校验后的真实 `citations[]` 并支持一键跳转原始记录，不展示任何虚假 AI 推理过程。
  - **记忆使用控制**：提供全局长期记忆开关（`/settings/ai` 与 `/memories`）及单次会话开关（仅在走 ContextEngine 的 `discuss` / `plan` 模式展示，杜绝假开关），并明确说明「关闭长期记忆（`useMemory=false`）」与「不使用历史记录检索」的区别。

### 2. 未完成的服务端接口与已知边界标注
1. **全局长期记忆开关的服务端持久化端点（未提供）**：依据 `docs/memory-handoff.md` §7.5，`useMemory` 目前为逐请求参数、服务端未提供账户级设置持久化表；前端已将全局默认开关保存于当前浏览器偏好并逐次请求由服务端强制校验，已在设置页与记忆页诚实披露。
2. **记忆冲突关系的事后回溯持久化（未提供）**：`conflicts[]` 当前仅在 `POST /api/ai/memory-candidates` 响应中实时返回，未单独落表持久化；前端在个人记忆页对既有 `candidate` 额外结合实时 `active` 列表按同类型同范围做辅助对比提示。
3. **`POST /api/ai/respond` 带 `topicId` 时的内部自动组装细节**：当前 `workspaceAi.ts` 中当传入 `topicId` 时 `explicit` 非空，未自动触发内部 `buildContext`；前端已通过先调用真实 `POST /api/ai/context` 获取主题 `sources` 再传入 `POST /api/ai/respond` 打通完整链路。
4. **检索机制边界**：当前记忆与记录检索为 SQLite 字面/二元组匹配，尚未引入 FTS5 或向量语义索引。

---

## 七、FRONTEND-008A：个人资料与知识探索体验（已完整对接 TASK-008A）

### 1. 已真实对接的服务端接口清单（零假数据冒充解析成功）
- **轻量个人资料空间（`/resources`）与收藏导入**：
  - `GET /api/resources`：支持标题/描述搜索、6 种资料类型（`pdf / url / github / doc / paper / text`）与解析状态筛选。
  - `GET /api/resources/search`：分段级原文全文检索，返回真实 `page`（页码）、`ordinal`（段落序号）、`startOffset` 与命中摘录，点击直达对应页码与段落。
  - `POST /api/resources/upload`：读取本地 PDF 字节流上传并解析页码分段；扫描件/无文字层（`requires_ocr` / `no_text_layer`）与非 PDF 格式（`415 unsupported_content_type`）均诚实呈现原因，绝不伪造解析文本。
  - `POST /api/resources/import-url`：保存网页/GitHub 链接并提取正文；当受限于防爬或网络不可达（`502 fetch_failed`）时，提供一键降级「仅保存书签链接（`noFetch: true`，明确标记 `body_unavailable`）」。
  - `POST /api/resources`：保存论文资料、文档摘录与纯文本笔记（含 `duplicate` 内容哈希防重提示）。
- **文档阅读、AI 资料探索与跨模块联动（`/resource/:resourceId`、`/`、`/topics/:topicId`、`/graph`）**：
  - `GET /api/resources/:id`、`PATCH /api/resources/:id`、`DELETE /api/resources/:id`、`POST /api/resources/:id/retry-extraction`：完整支持 PDF 页码快速定位、页内词句筛选、行内编辑标题/备注、删除清理（删除后访问诚实呈现 `404` 来源已失效）。
  - `POST /api/resources/:id/analyze`：支持单份资料深度提问与勾选最多 3 份其他资料联合对比分析（`compareWith`），回答展开真实 `basis: 'external'` 原文引用并支持一键平滑定位左侧对应段落。
  - **首页对话与主题/知识网络联动**：首页对话输入栏支持选择多份已有资料或当场上传新资料后提问（透传 `refs: ['resource:...']` 至 `POST /api/ai/context` 与 `POST /api/ai/respond`）；支持由用户审阅确认将讨论结果保存为念头（`POST /api/captures`）或经验笔记（`POST /api/experiences`，诚实标注 `model_inference`），并通过 `POST / DELETE /api/knowledge-relations` 打通资料与主题、念头、经验及 `/graph` 知识网络的可视化关联。

### 2. 需与后端同步的契约细节与未完成事项标注
1. **原始 PDF 二进制预览流端点（未提供）**：当前后端仅保存文件并输出结构化分页原文 `chunks[]`，未暴露 `GET /api/resources/:id/file` 二进制文件流端点；前端已优先基于真实 `chunks` 与 `page` 实现清爽的页码导航与原文定位阅读器（未做复杂 PDF 渲染编辑器）。
2. **`POST /api/resources/:id/retry-extraction` 重新提取限制**：当前后端 `resourceService.ts` 重试接口固定返回 `409 retry_requires_file_reupload`；前端已真实对接该状态并引导用户重新选择本地文件上传。
3. **`GET /api/resources?topicId=...` 过滤前缀小偏差**：当前后端 `listResources` 子查询将无前缀 `resources.id` 与带前缀 `'resource:' || id` 的 `source_ref` 直接 `IN` 比较；前端在主题详情页与资料详情页已统一通过 `GET /api/knowledge-relations?node=topic:<id>` 精确聚合关联资料，功能 100% 正常可用。

---

## 八、FRONTEND-008B：拾念外部探索与研究体验（已完整对接 TASK-008B）

### 1. 已真实对接的服务端接口清单（零模拟搜索结果、零虚假进度条、零私有推理泄露）
- **统一外部探索执行、列表、快照详情与主动取消（`src/server/researchRoutes.ts`）**：
  - `POST /api/research/explore`：透传自然语言 `question`、轻量研究模式 `mode`（`general / github / academic / personalized`）、个人上下文控制 `usePersonalContext`、可选 `topicId` 与幂等 `operationId`；当用户关闭个人记忆开关时，前端自动将 `personalized` 降级为 `general` 并传 `usePersonalContext: false`，严格符合后端 `researchEngine.ts:202` 的确定性规则。
  - `GET /api/research/explore?limit=&offset=`：在研究空间（`/research`）与首页左栏展示历史外部探索笔记快照及真实状态徽章（`completed / partial / failed / cancelled / running`）。
  - `GET /api/research/explore/:id`：支撑独立 Notion 文档式研究笔记详情页（`/research/explore/:exploreId`），完整处理 `404 explore_not_found` 与运行中轻量轮询。
  - `POST /api/research/explore/:id/cancel`：支持用户在研究运行中主动取消，同时中止客户端连接并将服务端数据库状态真实更新为 `'cancelled'`。
- **个人上下文类别透明展示与结果落地闭环**：
  - `POST /api/ai/context`：当开启个人记忆时，以零模型开销按需提取本次涉及的个人信息类别标签（如「个人长期记忆」「当前主题状态」「已收藏个人资料」），默认折叠不铺开复杂用户画像，绝不编造匹配度百分比；个人记忆仅在本机参与排序和适用性说明，绝不拼入发往外部搜索接口的查询词。
  - **7 项用户主导结果操作（研究结果绝不自动成为正式计划或个人经验）**：
    1. 收藏单条外部结果 → `POST /api/resources`（携带原始链接、GitHub 许可证/Stars 或论文 DOI/仅公开摘要声明）；
    2. 保存整篇研究报告 → `POST /api/resources`（整理为结构化个人研究笔记文档）；
    3. 关联已有主题 → `POST /api/knowledge-relations`（建立 `resource:<id>` 与 `topic:<id>` 的确认关联）；
    4. 记录新的念头 → `POST /api/captures`（可选同步归入当前主题 `POST /api/topics/:id/members`）；
    5. 继续向 AI 提问 → 切入首页 `discuss` 模式并自动挂载已保存的研究报告资料参与原文级追问；
    6. 请求生成规划草案 → `POST /api/ai/plan-drafts`（仅创建 `status=pending` 可编辑草案供用户审阅确认，绝不越权自动建正式计划）；
    7. 忽略结果 → 折叠为单行提示并支持恢复查看，不产生任何服务端副作用。

### 2. 真实外部检索边界与未完成事项标注
1. **外部通用网页搜索依赖部署环境变量（`SHINIAN_WEB_SEARCH_URL`）**：未配置该环境变量时，后端 `web` 提供方确定性返回 `ok: false, errorCode: 'search_unavailable'`；前端在检索渠道栏与说明区诚实展示「外部网页检索（未配置）」与 `partial`（已获得部分结果）状态，绝不使用模拟网页结果冒充联网能力。
2. **学术论文检索深度边界（Crossref 公开接口）**：后端 `academic` 提供方接入公开 Crossref API，仅返回文献题录、DOI 外链与公开摘要（固定标记 `abstractOnly: true, fullTextRead: false`），不包含付费墙或 PDF 全文；前端已在每条论文来源显式标注「仅基于公开摘要/题录（未读全文）」，与本地资料库「已解析全文段落」严格区分。
3. **GitHub 公开 API 匿名速率限制与中文分词转换**：未配置 `SHINIAN_GITHUB_TOKEN` 时受 GitHub 公开搜索每分钟匿名配额限制（触发 `403/429` 时前端如实展示「访问受限」）；纯中文长句由后端 `extractTerms` 抽取关键词查询，建议技术探索问题包含核心英文项目/协议词以获得更精准的仓库命中。
4. **运行中细粒度流式事件（后端当前为同步单请求返回）**：当前 `POST /api/research/explore` 在单次 HTTP 请求内并发执行检索与单次模型综合后返回 `201`，暂未拆分 SSE 子阶段推送；前端已严格展示真实阶段文案（正在检索资料 / 正在获取来源 / 正在分析）且无任何虚假百分比进度条，并通过并发查询运行中快照 ID 打通真实服务端 `POST /api/research/explore/:id/cancel`。

---

## 九、FRONTEND-009A：拾念统一 AI 伙伴交互体验（已完整对接 TASK-009A & TASK-008C）

### 1. 已真实对接的服务端接口清单（零假数据、零私有推理泄露、零虚假理解度百分比）
- **统一 AI 伙伴路由、编排与上下文透明化（`src/server/companion.ts` & `intentRouter.ts`）**：
  - `POST /api/ai/intent`：毫秒级确定性意图识别（零模型调用），支撑能力阶段真实状态提示（正在读取主题 / 正在查询历史记录 / 正在分析可用时间）与多主题歧义先询问确认（`needsConfirmation: true` + `candidates[]`）。
  - `POST /api/ai/chat`：统一 AI 伙伴对话主入口，严格按 `z.strictObject` 传递 `input`、可选显式 `intent`、`page`、`topicId`、`planId`、`refs`、`useMemory`、`useMcp`（绝不传 `null` 字段）。
  - `POST /api/ai/context`：支持新增强场景枚举 `scene`（`discussion / topic_continue / planning / scheduling / review / knowledge_explore / recall`），获取服务端 ContextEngine 筛选的候选记录与 `topicState`；前端在 `ContextSourcesPanel` 中将 `CompanionResponse.citations`（**实际引用**）与其余上下文条目（**检索候选 · 未直接引用**）明确区分展示。
- **能力调用透明化与受控工具 / 外部 MCP 管理（`TASK-008C`）**：
  - `GET /api/tools`、`GET /api/tool-executions`：在对话内默认折叠展示本轮真实工具步骤（`CompanionToolStatus`），并在 `/settings/ai` 展示受控内置工具清单与最近执行审计记录。
  - `GET / POST / PATCH / DELETE /api/mcp/servers`、`POST /api/mcp/servers/:id/test`、`PATCH /api/mcp/servers/:id/tools/:toolName`：在设置页完整支持外部 HTTP MCP Server 接入、连接测试与工具自动发现、单服务与单工具独立启停。
  - **正式写入硬边界**：所有正式业务变更均不开放给模型直接执行，统一经用户明确确认后调用对应正式接口（`POST /api/plan-drafts/:id/accept`、`POST /api/attempts/:id/schedules`、`POST /api/memories/:id/confirm`、`POST /api/experiences`、`POST /api/knowledge-relations`），服务端返回成功后才显示已完成。

### 2. 现有组件复用清单
- 规划草案与确认：直接复用 `PlanDraftEditor`、`PlanConfirmSheet`；
- 实践经验整理：直接复用 `PracticeExperienceDraftCard`；
- 记忆候选与冲突消解：直接复用 `MemorySuggestionBanner`；
- 上下文来源透明面板：原位升级复用 `ContextSourcesPanel`；
- 外部研究报告：直接复用 `ExploreReportView`（当统一对话识别为 `research` 时无缝内联呈现）；
- 外部资料挂载与结果沉淀：直接复用 `ChatResourcePickerModal`、`SaveDiscussionOutcomeModal`。

### 3. 契约协同细节与未完成事项标注
1. **工具步骤状态枚举对齐**：后端 `toolExecutor.ts` 的 `executionStatus` 为 `'ok' | 'error' | 'timeout' | 'blocked'`、`permissionStatus` 含 `'approval_required'`；前端 `CompanionToolStatus` 已同时兼容 `'ok' / 'succeeded'` 与 `'approval_required' / 'requires_confirmation'`。
2. **工具编排路径（`agentLoop`）的 `citations` 结构说明**：当意图走 `agentLoop`（如 `recall` / `practice`）时，后端 `CompanionResponse.citations` 当前返回空数组 `[]`，真实工具查询结果记录在 `steps` 与 `tool_executions` 中；前端结合 `previewAiContext` 诚实展示检索到的相关个人记录并标注候选状态，绝不伪造模型 `citations`。
3. **统一对话流式推送（`POST /api/ai/chat` 当前为同步 JSON 返回）**：当前后端 `companion.ts` 为结构化 JSON 校验后一次性返回完整对象（非 SSE token 流）；前端已通过 `AbortController` 支持随时取消请求，后续若后端扩展 `/api/ai/chat/stream` 可直接平滑接入。
4. **真实公网模型质量验证**：本机验收环境未配置真实商业大模型 API Key，端到端测试采用本地受控 OpenAI 协议桩验证完整前后端契约与数据库状态流转；真实公网模型的长对话措辞质量标记为 `NOT VERIFIED`。

---

## 十、FRONTEND-009C-01：发布阻断问题前端配合修复（对齐 SHINIAN-AUDIT-009B & 后端 P0-01 / P0-02 / P0-03）

### 1. 已真实对接的最新服务端契约（零假状态、零本地伪装权限）
- **P0-01 记忆授权与来源三态透明化**：
  - `POST /api/ai/chat`：完整对接最新权威字段 `disclosure: ContextDisclosure | null`（并向下兼容 `sent[]`），在 `ContextSourcesPanel` 中严格分离展示三态——① **回答实际引用（`citations`）**、② **实际发送给模型但未直接引用（`disclosure.sent` 剔除 `citations`）**、③ **检索候选（`disclosure.dropped` 与未进入 `sent` 的预览候选）**；绝不将预览候选伪装成「实际发送」。
  - `POST /api/ai/respond`：同步对接 `sources: ContextDisclosure` 与 `outbound` 摘要，在上下文对话与共同规划讨论中完整呈现三态与服务端 `withheld[]` 扣留说明。
  - **5 类信息范围显式区分**：在首页来源透明面板（`ai-context-auth-matrix`）、输入框操作区、`SettingsAiPage` 与 `MemoriesV2Page` 统一清晰区分：**长期记忆（`memory:*` 及主题已确认决定）**、**当前会话上下文**、**当前主题信息（业务状态）**、**历史记录检索**、**用户主动选中的资料**；关闭长期记忆后不再展示误导性的「仅使用所选资料与相关历史记录」文案，而是逐类如实显示授权与实际发送数及服务端扣留原因。
  - **显式资料与自动检索解耦**：首页发送对话时仅把用户主动选中的资料传入 `refs`，不再把 `previewAiContext` 的自动检索结果混入 `refs`，避免绕过服务端按场景配额控制。
  - **主题续聊意图修复**：修正了选定候选主题（`skipAmbiguity = true`）或带着关联主题/选中资料讨论时前端错误覆盖 `intent` 为 `'chat'` 导致落入 `general` 场景的问题。
- **P0-03 第三方 MCP 默认禁止执行与 5 态区分**：
  - `GET /api/tools`：完整对接新增字段 `mcpExecutionEnabled`、`mcpWriteExecutionEnabled` 与 `tools[].executable`。
  - 在 `ToolsMcpSettingsSection` 顶部如实展示服务端执行总闸门状态；当任一服务端闸门关闭时，将对话 MCP 授权开关真实置为 `disabled` 且未勾选（杜绝假开关），并在首页 `runCompanionCall` 同步双重保护（仅当服务端闸门开启且用户启用时才发送 `useMcp: true`）。
  - 每个外部 MCP 服务卡片与每个工具均准确区分 **5 态**：`已配置`、`已连接 / 未连接 / 连接异常`、`已发现工具 (N)`、`允许执行`、`当前禁止执行`；连接测试提示明确告知「连接与发现成功不代表允许执行」。
  - `CompanionToolStatus` 与 `workspacePlanErrorText` 同步映射最新服务端拒绝码：`mcp_execution_disabled`、`mcp_external_write_unverified`、`tool_not_authorized`、`memory_access_denied`、`outbound_memory_denied`。
- **隐私告知、发布范围定位与 P0-02 备份边界**：
  - `LoginPage.tsx`：删除「数据完全保存在当前电脑本地，无云端泄露之忧」等夸大承诺，明确标注 **「单实例、单用户自部署 Beta」**（不支持多租户公共托管），真实告知数据主要保存在用户部署的拾念实例中，启用外部 AI 模型、外部研究服务或第三方工具时经授权的相关信息可能会被发送给对应服务，用户可随时管理权限。
  - `SettingsAiPage.tsx` & `CommandSearch.tsx`：同步更新单实例自部署 Beta 与外发告知；修正快捷命令提示，诚实披露浏览器 JSON 导出（`/api/export`）仅导出文本快照、**不包含 PDF 原始附件与主密钥，不是完整灾备**；说明完整灾备与恢复通过服务端 CLI（`scripts/backup-all.mjs` / `scripts/restore-backup.mjs`）执行并报告完整/部分/失败/缺少主密钥等真实状态，且须独立妥善保管 `db/master.key`（本轮按要求未新建大型备份管理 UI）。

### 2. 联调过程中发现的后端待跟进观察（已如实记录，未擅自改后端代码）
1. **`scene = 'general'` 且同时携带 `topicId`（主题下含 `plan`）时的出站声明冲突**：若外部调用方直接向 `POST /api/ai/chat` 传递 `intent: 'chat'`（落入 `scene='general'`，此时 `allowRecords = false`）并附带一个已含计划的 `topicId`，`topicState` 会将 `plan:<id>` 加入 `topic_state` 分区，而 `contextEngine.ts:contextDeclaration` 将 `plan:*` 归类为 `record` 导致 `outboundGuard` 报 `outbound_grant_violation: 声明了本次未授权的来源 record` 并降级。前端已保证从主题/资料进入讨论时正确传递 `'discuss'` 规避该路径，但建议后端在 `contextDeclaration` 中将 `section === 'topic_state'` 产出的 `plan:/attempt:` 归类为 `topic_state` 或在 `general` 场景下禁用 `topic_state`。
2. **`scripts/test_outbound_authorization.py` 抽检观察（A12 用例）**：本轮只读抽检运行该脚本时 29/30 通过，仅 `A12` 日志断言出现 1 处失败；`test_tool_authorization.py` 71/71 全量通过。
3. **浏览器侧全局长期记忆开关持久化边界**：服务端目前仍为逐请求 `useMemory` 校验、未提供账号级偏好落库接口，前端已继续在设置页与记忆页如实披露；单条记忆启停/删除与每次请求的出站拦截均由服务端数据库与 OutboundGuard 真实强制执行。

---

## 十一、FRONTEND-009C-01B：授权与来源透明化最终收尾（对齐 SHINIAN-REAUDIT-009C-01 & 后端 SHINIAN-FIX-009C-01B）

### 1. 本轮最终收尾对接的最新服务端契约（全部已实测验证，0 后端业务代码修改）
- **P0-01A 历史消息回传与 HMAC 来源令牌**：
  - `POST /api/ai/respond` 与 `POST /api/ai/assist-capture(/stream)`：完整对接 `history[].provenance`（服务端 HMAC-SHA256 签发 `hp1.` 令牌）、`historyProvenance: { format, userMessage, reply }`、`historyWithheld: number` 及 `assistCapture` 的 `useMemory` / `outbound` / `provenance`。
  - `HomeV2Page.tsx` 中的 `collectAssistHistory`、`collectPlanHistory`、讨论历史收集器完整保留用户界面可见历史（**绝不清空可见历史**），回传原样附带服务端签发的 `provenance` 令牌；对前端本地拼接的规划草案/研究摘要等不伪造任何安全标注，交由后端可信来源机制在 `useMemory=false` 时自动扣留。
- **§07 意图选择：彻底消除 `chat → discuss` 静默升级**：
  - 移除 `runCompanionCall` 中按 `topicId / selectedResources` 自动把普通聊天升级为 `discuss` 的逻辑；普通聊天即使携带含计划主题，前端保持 `intent: undefined`，`sceneForIntent('chat', ...)` 准确映射为 `'general'`，服务端仅发送主题基本信息（不含计划步骤、实践与已确认决定）。
  - 仅在用户显式于「+」菜单选择「上下文讨论」（`home-menu-intent-discuss`）、明确触发讨论词或确认续聊主题时才传递 `discuss`。
- **P0-01C 研究隐私控制独立化**：
  - `HomeV2Page.tsx` 与 `ResearchV2Page.tsx` 彻底移除选择 `personalized`（结合我的情况）时静默勾选个人上下文开关的逻辑，并增加明确独立隐私提示；`api.ts` 的 `createExplore` 原样传递 `{ mode: 'personalized', usePersonalContext: false }`，不做前端改写，最终授权严格以后端 `explore.usePersonalContext` 为准。
- **P0-01D 来源七态透明化与门禁拒发零出站展示**：
  - `ContextSourcesPanel.tsx` 升级为七态真实出站透明化面板，顶部直接呈现：**检索候选 / 允许发送 / 实际发送 / 回答引用 / 扣留 / 未发送 / 发送状态徽章**（`sent` / `denied_not_sent` / `uncertain_agent` / `uncertain_transport`）。
  - 门禁拒发（`degraded === 'outbound_denied'` 或 HTTP 500 `outbound_memory_denied` / `outbound_grant_violation` / `outbound_grant_missing`）时严格强制渲染「门禁拒发（未发送 · 0 字节出站）」「实际发送：0」，**绝不渲染已发送或已引用清单**。
  - Agent 多轮工具调用在后端暂未返回聚合来源账本（`disclosure: null`）时，诚实标为「发送状态不确定（Agent 多轮暂缺聚合账本）」，下方预览候选明确注明不代表实际发送清单。
- **§08 账户级全局长期记忆持久化与单向收紧迁移**：
  - `preferences.ts` 的 `useLongTermMemoryEnabled` 全面迁移对接 `GET / PUT /api/settings/memory`，实现跨标签页与跨浏览器实时同步；对升级前的旧 `localStorage['shinian.long-term-memory-enabled']` 执行**单向收紧安全迁移**（仅旧本地明确关闭且服务端仍为默认开启时自动 `PUT false` 并清理旧键，绝不静默扩大用户已有授权）。
- **§10 MCP 双闸门与 `executable` 精确状态区分**：
  - `ToolsMcpSettingsSection.tsx` 完整消费 `GET /api/tools` 的 `executable`、`executionEligible`、`executionGateOpen`、`writeGateOpen`、`unverifiedWrite`、`requiresRoundAuthorization`，清晰拆分「双闸门均关闭」「仅开执行闸门，写操作闸门关闭」「双闸门均开启」三种部署态，并实时展示两道闸门各自开合状态与每项工具的真实可执行性；任一闸门关闭时锁定对话 MCP 授权复选框，拒绝出现假开关。
- **§11 停机 / 写入冻结正式灾备口径**：
  - `SettingsAiPage.tsx` 严格对齐 `docs/backup-restore.md`：明确正式完整灾备必须先停止服务及所有后台写入（或采用等价全局写入冻结）再执行 `node scripts/backup-all.mjs --offline`；明确「文件完整性 ≠ 跨数据库一致性」，不将未冻结在线独立快照（`--online`）宣传为全局一致恢复点；同时保留「普通 JSON 导出 ≠ 完整灾备」及主密钥独立离线保管说明。

### 2. 仍需关注与待后续迭代的剩余项（诚实披露）
1. **后端 Agent 多轮工具调用的跨轮聚合 `disclosure` 暂缺（`SHINIAN-FIX-009C-01B.md` §5 标为 `PARTIAL`）**：当前 `POST /api/ai/chat` 走 `agentLoop` 多轮工具路径完成时仍返回 `disclosure: null` 与 `citations: []`；前端已按最高透明原则如实标注「发送状态不确定（Agent 多轮暂缺聚合账本）」，待后续后端补齐跨轮聚合账本后即可无缝切换为精确已发送清单。
2. **公网真实商业大模型与外部公网检索稳定性**：本轮 115 项浏览器 E2E 均采用受控本地 OpenAI 模型协议桩与受控 JSON-RPC MCP 协议桩完成逐包字节审计与零泄漏验证；公网真实商业大模型的回答文风质量标记为 `NOT VERIFIED`（场景 4 中真实联调了 GitHub 与 Crossref 公网 API 获取真实外部来源，本机未配置 `SHINIAN_WEB_SEARCH_URL` 故网页检索按预期诚实显示「未配置」）。
3. **本机独立复审就绪**：前端已停止新增改动，等待 **GPT 独立复审**。

---

## 十二、FRONTEND-009C-01C：可信历史传递与真实出站状态修复（对齐 SHINIAN-REAUDIT-009C-01B & SHINIAN-FIX-009C-01C）

### 1. 本轮最终收口实现（严格限定前端与前端测试，0 后端业务代码改动）
- **§1 / §2 规划草案与全入口可信历史分离（彻底消除前端拼接洗白）**：
  - `POST /api/ai/plan-drafts` 契约对接（`src/client/api.ts`、`src/client/types.ts`）：支持独立 `history[]`（保留未截断条目的服务端 HMAC `hp1.` 来源令牌）与 `promptSource: 'user' | 'discussion'`。
  - `HomeV2Page.tsx`：彻底删除 `buildCombinedPlanPrompt` 将此前助手回答、规划草案步骤拼装为普通用户 `prompt` 的行为；「基于讨论生成规划草案」与重试按钮均改为传纯净当前用户输入 `turn.userText`（`promptSource: 'user'`）+ 独立 `collectPlanHistory(turn.id, true)`（带 `hp1.` 令牌）；同步修复 `runPlanDiscussCall` 移除系统提示前缀，确保服务端签发的 `userMessage` HMAC 令牌与 `turn.userText` 逐字节一致，关闭记忆后普通合法历史 100% 通过验签继续可用，且界面可见历史始终完整保留。
  - 全仓同类拼接入口全部收口：`HomeV2Page.tsx` 的 `generatePlanDraftForCompanionTurn`、讨论卡片「转为规划草案」、`requestPlanDraftFromExplore` 以及 `ExploreV2DetailPage.tsx` 的 `handleRequestPlanDraft` 均停止将助手回答或 AI 研究综述/发现拼入用户 `prompt`，统一分离至独立 `history[]` 交由后端可信授权机制裁决。
- **§3 真实出站八态展示与彻底删除按单错误码推断 0 字节出站**：
  - `ContextSourcesPanel.tsx` & `CompanionTurnView.tsx` & `HomeV2Page.tsx`：全面复用后端 `outboundStatus`（`'sent' | 'denied' | 'uncertain' | 'upstream_error'`）、`disclosure.transport`（`'responded' | 'uncertain'`）、`assistFailureDisclosure.upstreamDelivery` 以及 `agentLoop` 错误体中的 `channel` / `round`。
  - 准确区分 8 个维度：**检索候选 / 已授权来源 / 实际发送来源 / 未发送 / 发送结果不确定 / 部分轮次已发送 / 已引用 / 已扣留**。
  - 连接失败（`ECONNREFUSED` / 超时 / 网络中断）诚实标为 `发送结果不确定（连接失败或传输中断）`、`实际发送：不确定`，既不谎报已发送也不宣称零外发。
  - Agent 首轮已发送、第 $k \ge 2$ 轮被出站门禁拒发（`channel === 'agentLoop.toolRound' && round >= 2`）准确展示 `部分轮次已发送（前 1 轮已发，第 2 轮被拒）`，彻底删除「凭单错误码断言整个请求 0 字节出站」的逻辑。
- **§4 研究有效授权真实展示**：
  - `ExploreReportView.tsx` & `ExploreV2DetailPage.tsx`：以服务端实际生效的 `explore.usePersonalContext`（`personalAllowed = usePersonal && longTermMemoryEnabled()`）为准展示「服务端实际生效授权：未结合个人记忆（纯客观外部检索 · 模式不覆盖关闭或全局禁令）」与侧栏「实际生效个人授权」，杜绝仅展示前端请求参数。
- **§5 MCP Schema 缺失 / 不支持与部署禁止状态展示**：
  - `ToolsMcpSettingsSection.tsx`：完整消费 `GET /api/tools` 的 `schemaStatus`（`'supported' | 'missing' | 'unsupported'`）、`schemaLegacy`、`schemaReason`、`executable`、`executionEligible`、`requiresRoundAuthorization`，在 V1.0 默认双关与受控双开场景下均准确呈现 `Schema 缺失 · 当前禁止执行`、`Schema 不支持 · 当前禁止执行`、`部署禁止执行` 与 `部署允许执行（需本轮授权）`；保持 V1.0 默认双闸门关闭与停机灾备/普通 JSON 导出边界。

### 2. 仍需诚实披露的剩余问题（前端范围外 / 后端 PARTIAL）
1. **后端 P0-01D 三项未闭合项（`SHINIAN-FIX-009C-01C.md` §6 标为 `PARTIAL`）**：① Agent 跨轮聚合来源清单暂缺（`/api/ai/chat` 走工具路径成功时仍返回 `disclosure: null`）；② `respond` 的 `sources.sent` 与 `outbound.sentRefs` 一致性断言尚未建立；③ `memorySent` 尚未统一涵盖「仅历史转发记忆派生」情形。前端已按最高透明口径在暂缺跨轮聚合账本时诚实标注「发送结果不确定」并在后续轮次被拒时标注「部分轮次已发送」。
2. **公网商业大模型质量与真实第三方 MCP 副作用**：仍标为 `NOT VERIFIED`（本轮验收均基于隔离本地 OpenAI 协议桩与本地 JSON-RPC MCP 桩完成逐包取证）。
3. **当前状态**：本轮前端收尾已完成全部 A–I + MCP Schema 实测并停止改动，等待固定候选版本独立复审。






