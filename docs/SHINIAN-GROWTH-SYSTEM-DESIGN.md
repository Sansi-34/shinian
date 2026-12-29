# 拾念（SHINIAN）成长系统与 Personal Agent 扩展设计

> 本文记录成长日记与 Personal Agent 的早期扩展设计。当前可用的接口见[外部工具接入指南](deploy-docker-mcp.md)，后续的跨应用协作见[产品愿景](SHINIAN-PRODUCT-VISION.md)。

- **文档编号**：`SHINIAN-GROWTH-SYSTEM-DESIGN`（对应任务 `SHINIAN ARCH-010B`）
- **关联文档**：
  - 产品愿景与边界：`docs/SHINIAN-PRODUCT-VISION.md`
  - 本地优先桌面架构评估：`docs/SHINIAN-LOCAL-FIRST-ARCHITECTURE.md`
- **阶段范围声明**：
  1. 本阶段**纯做领域模型评估与接口契约设计**，**不新增数据库表、不修改业务源码**。
  2. 本阶段**仅设计 Personal Agent 预留扩展契约**，不开发活动采集系统、常驻外部 Agent 服务或通用工具执行平台。
  3. 本设计严格遵守既有安全红线：`P0-01`（出站授权与防泄密）、`P0-02`（停机灾备一致性）、`P0-03`（正式范围内第三方工具执行关闭）。

---

## 一、成长日记的核心设计原则

在“个人知识大脑 + AI 成长伙伴 + 成长日记”三位一体产品架构中，**成长日记是个人知识大脑在时间维度的自然表达**，必须严格遵守五条设计原则：

1. **零负担沉淀，非打卡任务**：日记素材应从用户日常记念头、学资料、做实践、记结果、沉淀经验与 AI 讨论中自然产生；绝不以每日打卡、完成率或成长打分驱动用户写作。
2. **禁止建立第二套事实孤岛**：不得把已有 `captures`、`attempts`、`experience_notes`、`memories` 等业务正文再拷贝一份存入新“事件大表”作为独立权威源；内部事件默认通过**来源引用与实时派生投影**组装，修改或删除原始记录必须联动体现。
3. **四态信息严格分离**：在数据契约、UI 呈现与 AI 上下文注入中，必须明确区分 **客观事实（Fact）**、**用户主观感受与反思（User Reflection / Feeling）**、**AI 推测（AI Inference）** 与 **AI 建议（AI Suggestion）**，严禁混为一谈。
4. **严禁 AI 编造与越权确认**：AI 生成的任何每日日记草稿、周月回顾或演变总结必须附带可校验的来源清单与生成元信息；严禁编造未记录的活动、掌握度、情绪起伏或实践成果；只有经用户编辑确认后才成为正式个人日记版本。
5. **删除彻底、防隐私复活**：一旦用户删除某条原始记录，该记录对应的派生事件必须立即消失；已确认日记或回顾中引用该来源的摘录必须执行清洗（清空正文、标记 `source_deleted`），避免已删内容通过快照重新回流给外部 AI。

---

## 二、现有领域模块作为成长日记基础的源码级评估

基于对 `src/db/schema.ts`、`src/server/activity.ts`、`src/server/knowledgeService.ts`、`src/server/reviewData.ts`、`src/server/workspaceRoutes.ts` 与 `drizzle/migrations/0000–0026` 的只读源码审查，现将已有业务模块逐一评估如下：

### 2.1 现有模块复用评估矩阵

| 现有模块与核心表 | 源码现状关键字段（已实测） | 对成长日记的支撑能力 | 现存缺口 / 待演进点 |
|---|---|---|---|
| **念头 `captures` (`kind='thought'`)** | `id`, `raw_text`, `revision`, `created_at`, `updated_at`, `archived_at` | 天然承载“想法产生、演变与归档”的原始事实，有稳定 `revision` 乐观锁。 | 无独立 `occurred_at`（默认等同 `created_at`）；未区分纯记录与主观感受标签。 |
| **经验 `captures` (`kind='experience'`) + `experience_notes` + `experience_sources`** | `title`, `understanding_origin` (`model_draft` / `user_edited`), `model_basis` (`observation` / `inference`), `conditions_text`, `limitations_text`, `needs_revision`, `experience_sources.deleted` | **极佳的工程范式基础**：已区分模型草案与用户改写、区分观察与推断，并已有来源删除清洗机制（`deleted=1` 且清空摘录）。 | 目前仅覆盖总结出的经验节点，未涵盖更轻量的日常日记反思。 |
| **主题 `topics` + `topic_members`** | `title`, `exploring_question`, `description`, `continue_note`, `next_attempt_id`, `revision`, `archived_at`；成员仅存稳定 ID 不复制正文 | 直接支撑**主题长期成长时间线**与**未解决探索问题**聚合；不复制正文的设计与日记原则完全一致。 | `topic_members` 仅关联 `captures`（含经验），对 `plans`/`resources`/`memories` 的归属分散在各表 `topic_id` 或 `knowledge_relations`，聚合时需统一视图。 |
| **实践与尝试 `attempts` + `attempt_references`** | `step`, `state`, `result_text`, `outcome` (`success` / `failure` / `undetermined`), **`observed_at`**, `action_description`, `problems`, `open_questions`, `follow_up`, `origin`, `topic_id`, `plan_id`, `schedule_id`, `revision` | **最丰富的真实行动证据源**：已有真实的 `observed_at`（发生时间）、成败结果、遇到的问题、未解决开放问题与后续跟进。 | `result_text` 混合了客观观察与主观体验；待在成长事件契约中与 `userReflection` 做好语义界定。 |
| **计划 `plans` + `plan_versions` + `plan_step_decisions` + `plan_drafts`** | 计划版本快照、步骤决定（`done`/`skipped`/`open` + `decision_note` + `decided_at`）、AI 草案采纳/拒绝/延后状态 | 直接承载“历史决策、可选规划演变与步骤推进节点”，有完整多版本历史与 `revision`。 | 未纳入当前 `activity.ts` 事件流。 |
| **日程 `schedule_blocks`** | `attempt_id`, **`starts_at`**, **`ends_at`**, `timezone`, `note`, `status` (`active`/`cancelled`), `revision` | 提供精确时间片与用户时区上下文，适合作为时间线锚点。 | 当前 `activity.ts` 仅读取了 `origin='review_next_action'` 的日程，普通实践日程未统一呈现。 |
| **长期记忆 `memories` + `memory_sources`** | `kind`（9 类含 `interest`/`goal`/`decision`/`experience`/`knowledge`/`contextual_fact`）, `status` (`candidate`/`active`/`superseded`/`disabled`/`expired`), `verification_status` (`unverified`/`user_confirmed`), `source_type`, `source_ref`, `valid_from`, `valid_until`, `supersedes_id` | 承载“理解变化（`supersedes_id` 取代链）、兴趣与偏好演变、历史决策”；已有完善的候选确认状态机与一对多来源追踪。 | 未纳入当前 `activity.ts`；记忆取代链尚未在时间轴上直观串接为“认知演变”。 |
| **阶段回顾 `stage_reviews`** | `range_from`, `range_to`, `timezone`, `range_preset` (`7d`/`30d`/`custom`), `stats_json`, `content_json`, `sources_json`, `saved_at`, **`content_invalidated_at`**, **`content_invalid_reason`** | **直接奠定周/月回顾基础**：已有时区范围解析、证据快照、保存区分以及**原始记录变更/删除后的失效清洗机制**。 | 面向只读回顾结果，尚不支持“每日成长日记”的轻量草稿编辑、多版本修订留痕与用户手写反思合并。 |
| **外部资料与研究 `resources` + `research_runs` + `record_queries`** | `resources`（学习资料原文与分块）、`research_runs`（调研问题与证据）、`record_queries`（历史问答） | 支撑“学习记录、知识摄入与探索问答轨迹”，且 `knowledgeService.ts` 强制标记外部资料 `basis='external'` 防止与个人经历混淆。 | 未纳入当前时间线聚合；与 AI 讨论（`HomeV2Page` 伴侣对话）目前主要存于短期 `sessionStorage`，缺乏经用户主动挑拣转为成长事件/日记素材的机制。 |
| **知识关联 `knowledge_relations` + `capture_links`** | 统一 `nodeRef`（`capture`/`experience`/`attempt`/`topic`/`plan`/`resource`）、关系类型（`related`/`supports`/`contradicts`/`depends_on`）、`origin`（`user`/`system`/`ai`）、`status`（`pending`/`confirmed`/`rejected`） | 支撑**发现知识矛盾（`contradicts`）、演进支撑（`supports`）与跨主题检索复用**。 | 节点引用集合尚未扩展包含 `memory`/`review`/`agent_event` 等时间维度引用。 |
| **活动时间线 `src/server/activity.ts`** | 显式声明“**从现有业务表派生最近动态，不新增事件表，也不复制用户正文；删除原记录后自然消失**” | 验证了“按需派生投影”在 SQLite 单机场景下的工程可行性。 | 覆盖面过窄（仅 5 类：念头、尝试、结果、引用、旧 AI 建议），缺少 `occurredAt`/`recordedAt` 分离、缺少 `topicRefs`、`epistemicKind`、`verificationStatus` 与分页/时间窗索引查询。 |

### 2.2 领域评估结论

1. **基础高度扎实**：现有 11 个业务模块已经提供了成长日记所需的 **绝大部分真实事实来源（估算 80% 以上）**，且仓库内已经沉淀了三套极其契合的成熟机制：`activity.ts` 的零冗余派生事件思想、`knowledgeService.ts` 的 `nodeRef` + `Reference.basis` 来源模型、`experienceSources` / `stageReviews` 的来源删除清洗与失效标记范式。
2. **明确核心缺口（决定未来最小增量设计，本阶段暂不落表）**：
   - **缺口 1（统一事件投影范围不足）**：需将 `activity.ts` 升级演进为覆盖全领域实体的“统一成长事件读取层（Growth Event Projector）”，支持按日期范围、主题、事件类型分页查询。
   - **缺口 2（发生时间 vs 记录时间混淆）**：用户常在晚间或次日补记昨天的学习与感受，契约必须将 `occurredAt`（真实发生时间）与 `recordedAt`（系统落库时间）分离。
   - **缺口 3（主观反思与日记正文载体缺失）**：现有表多聚焦结构化念头/实践，尚缺“每日/阶段成长日记”的轻量草稿与用户确认版本载体（仅在未来实施成长日记阶段考虑最小新增表，**本阶段绝不建表**）。
   - **缺口 4（外部受控事件候选区缺失）**：未来若接外部 Personal Agent 提交的活动事件，需要一个与主业务表隔离的“外部候选事件待审区”，不污染已有业务表。

---

## 三、最小必要统一成长事件契约（Growth Event Contract）

### 3.1 核心架构原则：两类事件来源，一套统一读取契约

为避免“复制业务正文建立新事实孤岛”，统一成长事件契约在逻辑上聚合两类数据：
1. **内部派生事件（Derived Events，默认主体，零冗余存储）**：直接从现有业务表（`captures`、`attempts`、`experience_notes`、`topics`、`plans`、`plan_step_decisions`、`schedule_blocks`、`memories`、`resources`、`stage_reviews`、`knowledge_relations`）实时投影生成，**不复制正文到新表**；当源记录更新或删除时，派生事件自动同步或消失。
2. **独立外部/补录事件（Ingested Candidate Events，未来按需引入）**：仅用于无法直接归属现有业务表的两类轻量场景——① 经用户授权的外部 Personal Agent 提交的候选活动事件；② 用户主动在日记中附加的独立补充反思。它们自带严格来源标记与确认状态，默认与权威业务表物理分层。

### 3.2 统一成长事件字段契约（基于候选字段与源码实情定稿）

```typescript
/**
 * 拾念统一成长事件契约（架构设计规范 v1 —— 仅契约定义，本阶段不修改源码或建表）
 */
export type GrowthEventType =
  // 内部业务派生类（零复制投影）
  | 'thought_captured'        // captures (kind='thought') 创建/重大更新
  | 'practice_started'        // attempts 创建
  | 'practice_outcome'        // attempts 记录结果/观察/遇阻/开放问题
  | 'experience_saved'        // experience_notes 保存或修订
  | 'topic_evolved'           // topics 创建、更新探索问题或固定下一步
  | 'plan_decided'            // plans 创建/状态切换、plan_step_decisions 步骤决定
  | 'schedule_planned'        // schedule_blocks 安排时间片（仅作时间锚点，不作打卡考核）
  | 'memory_confirmed'        // memories 确认生效或取代旧记忆（认知变化）
  | 'resource_ingested'       // resources 导入学习资料
  | 'review_saved'            // stage_reviews 保存阶段回顾
  | 'relation_confirmed'      // knowledge_relations 确认知识关联/矛盾
  // 外部受控提交类（仅进入候选态，需用户确认或显式采用）
  | 'agent_activity_submitted';

/** 四态信息属性：强制区分事实、用户感受、AI推测、AI建议 */
export type EpistemicKind =
  | 'fact'                    // 可核验的客观记录/发生事实
  | 'user_feeling'            // 用户主动表达的主观感受、反思与评价
  | 'ai_inference'            // AI 基于来源推断的理解或模式归因（非既定事实）
  | 'ai_suggestion';          // AI 给出的可选行动建议或整理草案

export type GrowthEventSourceType =
  | 'business_record'         // 拾念本地权威业务表（captures/attempts 等）
  | 'user_direct'             // 用户在日记视图直接手写补充
  | 'ai_derived'              // AI 基于真实记录派生的草稿/摘要
  | 'agent_submitted';        // 经授权外部 Personal Agent 提交的候选素材

/** 扩展既有 knowledgeService.ts 的 nodeRef 语法，保持 100% 向后兼容 */
export type GrowthSourceRef =
  `${'capture' | 'experience' | 'attempt' | 'topic' | 'plan' | 'resource' | 'memory' | 'schedule' | 'review' | 'relation' | 'agent_event'}:${string}`;

export type GrowthVerificationStatus =
  | 'user_confirmed'          // 用户亲自创建或显式确认
  | 'unverified'              // 候选态（如外部 Agent 提交或 AI 抽取，尚未经用户确认）
  | 'needs_review'            // 原始来源已变更（sourceRevision 漂移），建议用户核对
  | 'source_deleted';         // 原始来源已删除（正文摘录已清洗）

export type GrowthEventVisibility =
  | 'private_local'           // 仅本机可见，严禁作为上下文发往任何外部模型或 Agent
  | 'ai_context_allowed'      // 在用户开启对应授权时，允许按 P0-01 门禁作为 AI 伙伴上下文
  | 'exportable'              // 允许纳入开放格式 Markdown/JSON 导出
  | 'hidden';                 // 用户主动在日记时间线中折叠/忽略（不删原业务记录）

export interface GrowthEvent {
  /** 内部派生事件采用确定性 ID（如 evt:attempt_outcome:<id>）；独立事件采用 UUID */
  eventId: string;
  eventType: GrowthEventType;

  /** 真实发生时间（UTC 毫秒，如 attempts.observed_at / schedule_blocks.starts_at；无则回落 created_at） */
  occurredAt: number;
  /** 系统落库记录时间（UTC 毫秒，如 created_at），与 occurredAt 严格分离 */
  recordedAt: number;
  /** 发生时的 IANA 时区（如 Asia/Shanghai），用于跨时区准确归入“某一天”的日记 */
  timezone: string;

  sourceType: GrowthEventSourceType;
  /** 指向唯一权威来源的稳定引用，禁止孤立正文无引用 */
  sourceRef: GrowthSourceRef;
  /** 关联原始业务记录的乐观锁版本号，用于检测原记录是否已被修改 */
  sourceRevision: number | null;
  /** 关联主题引用列表（topic:<id>），派生自 topic_members / topic_id / knowledge_relations */
  topicRefs: Array<`topic:${string}`>;

  /** 四态信息属性（必填，防混淆） */
  epistemicKind: EpistemicKind;
  /** 客观事实摘要或实时投影文本（内部事件不落副本，由源表按需投影） */
  factContent: string;
  /** 用户主观感受与反思（与 factContent 物理隔离，严禁 AI 擅自捏造或代填情绪） */
  userReflection: string | null;

  /** 可选扩展来源溯源（仅 agent_submitted / ai_derived 时必填，用于审计与撤权） */
  provenance?: {
    actorType: 'user' | 'local_ai' | 'remote_ai' | 'external_agent';
    actorId: string;          // 如 modelId 或 agentId
    grantId?: string;         // 外部 Agent 授权凭据 ID
    basisRefs?: GrowthSourceRef[]; // AI 推断所依据的原始记录引用
  };

  verificationStatus: GrowthVerificationStatus;
  /** 可见性与出站控制集合（组合标签或位掩码语义） */
  visibility: GrowthEventVisibility[];
  /** 事件契约自身乐观锁版本（派生事件映射源表 revision） */
  revision: number;
}
```

### 3.3 相比候选字段的源码级精调说明

本契约完整保留用户提出的全部 12 个候选字段（`eventId`、`eventType`、`occurredAt`、`recordedAt`、`sourceType`、`sourceRef`、`topicRefs`、`factContent`、`userReflection`、`verificationStatus`、`visibility`、`revision`），并基于实际源码增补了 4 个最小必要工程锚点：
1. **`epistemicKind`**：把“区分事实、用户感受、AI 推测、AI 建议”升级为一级强类型枚举，直接与 `knowledgeService.ts` 的 `Reference.basis` 及 `experience_notes.model_basis` 对齐。
2. **`sourceRevision`**：现有 `captures`/`attempts`/`topics`/`plans`/`memories`/`resources` 全部自带整数 `revision`；引入 `sourceRevision` 即可零成本实现“原记录被编辑后精准识别日记引用是否过期”。
3. **`timezone`**：现有 `stage_reviews` 与 `schedule_blocks` 均保存 IANA 时区，旅行或跨时区用户按“当天”汇总成长日记时不会发生日期错位。
4. **`provenance`（可选）**：专门承接 AI 模型与未来 Personal Agent 的来源追踪与撤权审计，普通用户手写记录无需冗余填写。

---

## 四、四态信息分离规范（防事实伪造与认知污染）

| 信息类型（`epistemicKind`） | 定义与合法来源 | UI 与导出呈现规范 | AI 上下文使用与禁止红线 |
|---|---|---|---|
| **1. 客观事实（`fact`）** | 用户记录的原始想法、实际执行过的实践步骤、观察结果、时间记录、保存的资料与确认的决策（`sourceType='business_record'` 或经用户确认的客观记录）。 | 默认常规正文样式，附原始时间戳与可点击溯源链接（`sourceRef`）。 | 可作为证据引用；AI 转述时**不得夸大程度或凭空补充细节**。 |
| **2. 用户感受（`user_feeling`）** | 用户主动写下的主观情绪、困惑、满意感、反思与价值判断（`userReflection`）。 | 独立“个人反思/感受”视觉区块，明确归属用户本人。 | **严禁 AI 在用户未表达情绪时自行推断并写入 `userReflection`**（例如不得因某天记录少就写“你今天略显疲惫/动力不足”）。 |
| **3. AI 推测（`ai_inference`）** | AI 根据多条真实记录归纳出的潜在联系、模式观察或理解演进假设（如“你在三次尝试中都遇到了环境配置阻塞”）。 | **强制带「AI 推测」标签 + 来源引用角标**，视觉上与事实/反思明确区隔；导出 Markdown 时必须保留 `[AI 推测 | 来源: ...]` 标注。 | 不得自动晋升为正式长期记忆或客观事实；用户点击确认并改写后方可转为自己的经验或记忆。 |
| **4. AI 建议（`ai_suggestion`）** | AI 提出的可选下一步、探索问题或整理草案（如日记草稿、计划建议）。 | **强制带「AI 建议/草稿」状态条**，提供「编辑采用 / 忽略 / 删除」操作；未被采纳的建议默认不进入正式成长档案。 | 严禁把未采纳的 AI 建议在后续对话或回顾中描述为“你计划了/你已经做了”。 |

---

## 五、成长日记视图、引用联动与版本状态机

### 5.1 成长日记的四类时间维度表达

| 日记/回顾视图 | 时间尺度 | 核心素材来源（经统一成长事件契约聚合） | 产出定位 |
|---|---|---|---|
| **1. 每日成长日记草稿** | 单日（按用户时区） | 当日 `occurredAt` 落入该日的所有业务派生事件 + 经用户审核通过的外部事件 + 可选用户手写反思 | 非强制；当天有真实记录时可一键预览事实流，按需让 AI 基于当日证据起草可读草稿（标注每段来源），无记录时不催促、不补造。 |
| **2. 周 / 月阶段回顾** | 7 天 / 30 天 / 自定义区间 | 复用并扩展 `stage_reviews`，聚合区间内主题投入、实践成败、新沉淀经验、未解决问题与被取代的旧记忆 | 客观回望阶段轨迹，严禁输出“本周成长得分 82 分”类评判。 |
| **3. 主题长期成长时间线** | 跨月 / 跨年（按 `topic:<id>`） | 该主题下的念头演化、关键研究、历次实践（含失败尝试）、经验修订史与关联知识变化 | 让用户清晰看见“半年来我对这个主题的理解是如何一步步变深的”。 |
| **4. 问题与兴趣演变视图** | 跨周期只读投影 | `attempts.open_questions`、`topics.exploring_question`、`memories(kind='interest'/'decision')` 及 `supersedes_id` 链、`knowledge_relations(type='contradicts')` | 聚焦“哪些问题仍悬而未决”“哪些兴趣淡出或重燃”“哪些旧认知被新实践推翻”。 |

### 5.2 原始记录修改与删除后的联动规则

借鉴并强化仓库已有的 `stage_reviews.content_invalidated_at` 与 `experience_sources.deleted` 机制，制定确定性联动契约：

| 原始记录动作 | 对“纯派生时间线事件”的影响 | 对“未确认的 AI 日记草稿”的影响 | 对“用户已确认的正式日记版本”的影响 |
|---|---|---|---|
| **原始记录被修改**（`revision` 递增） | 实时读取源表最新正文，自动呈现最新内容，零同步延迟。 | 检测到关联来源 `sourceRevision` 变化，自动标记 `needs_review`，提供一键基于最新记录重新生成草稿。 | **绝不静默覆盖用户已手写/确认的日记正文**；仅在关联来源清单上标注「源记录已更新（v1 → v2）」，用户可查看差异并自主选择「保持历史版本」或「刷新引用摘录并保存新修订」。 |
| **原始记录被删除** | 派生事件即刻从事件流中彻底消失（无残留）。 | 立即移除该来源对应的引用段或失效整个草稿，并清理缓存摘录。 | **执行强制来源清洗**：将日记来源关联表中的该条 `sourceExcerpt` 置空、标记 `sourceStatus = 'deleted'`（仅保留不可读定位符用于解释引用空缺），并提示用户核查日记正文中是否还保留了希望一并删去的手动摘抄。**已清洗来源严禁再次发往任何 AI 模型**。 |
| **原始记录设为 `private_local`** | 仅在本地日记视图可见。 | 禁止被选入发往远程模型的草稿生成上下文（遵循 `P0-01`）。 | 自动将其所在日记的默认 AI 上下文出站权限收紧，防止借日记间接绕过 `P0-01` 泄露私密记录。 |

### 5.3 日记正文与草稿的版本及确认状态机

```mermaid
stateDiagram-v2
    [*] --> EmptyDay: 无记录或仅浏览原生事实流
    EmptyDay --> DraftGenerated: 用户按需触发 AI 生成草稿 (须附完整 sourceRefs + modelId)
    EmptyDay --> UserEditing: 用户直接手写日记 (纯手动，无 AI)

    DraftGenerated --> UserEditing: 用户进入编辑修改
    DraftGenerated --> UserConfirmed: 用户核对来源后直接确认
    DraftGenerated --> Dismissed: 用户忽略此草稿 (保留事实流，不污染正式档案)
    DraftGenerated --> Deleted: 用户彻底删除草稿

    UserEditing --> UserConfirmed: 保存并确认 (生成不可变 revision 快照)
    UserEditing --> Deleted: 放弃并删除

    UserConfirmed --> UserConfirmed: 再次编辑确认 (revision + 1，保留历史版本留痕)
    UserConfirmed --> StaleSourceFlagged: 关联原始记录被修改或删除 (触发来源核验/删除清洗)
    StaleSourceFlagged --> UserConfirmed: 用户选择保留历史或刷新摘录后确认
    UserConfirmed --> Deleted: 用户删除该篇日记 (不影响原始业务记录)

    Dismissed --> DraftGenerated: 用户后续重新按需生成
```

### 5.4 未来实施阶段的数据落表边界预案（本阶段不执行迁移）

等到 `DESKTOP-001` 桌面基座与 `P0-01` 安全门禁闭合后，进入成长日记专项实施时，**预计仅需最小化引入 2–3 张高内聚表**（不复制业务主表正文）：
1. **`growth_diaries`**（日记主档与当前确认态）：`id`、`scope_type`（`daily` / `weekly` / `monthly` / `topic_milestone`）、`period_key`（如 `2026-11-30`）、`timezone`、`topic_id`、`status`（`draft_generated` / `user_editing` / `user_confirmed` / `dismissed`）、`body_markdown`、`user_reflection`、`origin`（`manual` / `ai_draft` / `ai_draft_user_edited`）、`model_meta_json`、`has_stale_sources`、`revision`、`confirmed_at`、`created_at`、`updated_at`。
2. **`growth_diary_sources`**（日记与权威来源的多对多引用及失效清洗表）：`id`、`diary_id`、`source_ref`、`source_revision`、`epistemic_kind`、`excerpt_snapshot`（来源删除时立刻置空）、`source_status`（`active` / `updated` / `deleted`）。
3. **`growth_diary_revisions`**（轻量不可变修订历史）：仅在用户确认保存新版本时记录 `diary_id`、`revision`、`body_markdown`、`user_reflection`、`confirmed_at`，保障用户回溯自己的写作与认知演变。

---

## 六、为未来 Personal Agent 预留的受控接入层设计

### 6.1 总体定位与非绑定架构

```mermaid
flowchart LR
    subgraph Agents["外部 Personal Agent (可自由替换，不绑定特定框架)"]
        A1["本地研究 / 浏览整理 Agent"]
        A2["IDE / 编码实践记录 Agent"]
        A3["个人工作流 / 日程辅助 Agent"]
    end

    subgraph Gateway["拾念受控本地接入网关 (未来阶段实现，本阶段仅定契约)"]
        AuthN["1. Agent 身份与短期授权凭据验证 (agentId + grantId)"]
        Scope["2. 最小权限与数据范围裁剪 (按 topic/类型/时间窗过滤，默认拒读全库)"]
        WriteGuard["3. 写入分级隔离 (仅允许写入候选区/待审事件，严禁直改正式记忆与已确认日记)"]
        Audit["4. 全量本地审计日志 + 一键实时撤权"]
    end

    subgraph Vault["拾念本地 Vault (唯一长期资产持有者)"]
        Staging["待审候选区 (记忆候选 / 外部活动事件 / 日记素材)"]
        Authoritative["权威个人知识大脑 (用户确认的记忆、日记、主题、经验)"]
    end

    Agents -->|"受控本地 API / IPC / 未来受控 MCP 适配"| AuthN
    AuthN --> Scope
    Scope --> WriteGuard
    WriteGuard --> Audit
    Scope -.->|"经明确授权的受限只读视图"| Authoritative
    WriteGuard -->|"仅写入 unverified / candidate"| Staging
    Staging -->|"必须经用户显式审阅确认"| Authoritative
```

- **协议解耦**：核心能力边界定义在“拾念能力授权层”，上层传输协议可按未来生态演进适配（受保护本地 API、受控 IPC 或未来经安全审计后的受控 MCP Server 适配器），不把拾念锁定在任何单一 Agent 框架。
- **主权不变**：无论用户今天用 A Agent、明天换 B Agent 或完全停用 Agent，所有沉淀的知识、记忆、成长事件与日记永远保存在拾念本地 Vault 中。

### 6.2 七项候选开放能力契约表

| 编号 | 候选开放能力 | 方向 | 所需最小 Scope | 核心输入契约 | 输出与安全约束 |
|---|---|---|---|---|---|
| **C1** | **提交活动事件** (`events.submit`) | 写（候选区） | `events:submit_candidate` | `occurredAt`, `timezone`, `summary`, `topicHints[]`, `evidenceUrl?`, `idempotencyKey` | **仅写入 `sourceType='agent_submitted'`、`verificationStatus='unverified'` 待审事件区**；单次有大小与频次限流；严禁附带原始截屏或键盘流；需用户审阅采用才进正式时间线。 |
| **C2** | **查询指定主题** (`topics.get`) | 只读 | `topics:read:<topicId>` | `topicId`, `includeMembers?`, `limit` | **强制按授权白名单校验 `topicId`**；仅返回该主题下非 `private_local` 的公开元数据与允许范围记录；禁止枚举未授权主题列表。 |
| **C3** | **检索经授权的知识** (`knowledge.search`) | 只读 | `knowledge:search` + 显式范围过滤 | `query`, `topicIds[]`, `resourceTypes[]`, `limit` | 在进入检索前先由网关硬注入范围谓词（排除 `private_local`、排除未授权主题、排除加密配置与密钥）；返回带 `sourceRef` 的受限片段，单次上限 ≤10 条。 |
| **C4** | **查询实践经验** (`experiences.query`) | 只读 | `experiences:read` + 显式范围过滤 | `query?`, `topicId?`, `outcome?`, `limit` | 返回经授权范围内的 `experience_notes` 与 `attempts` 摘要，强制保留 `epistemicKind`（`fact` / `ai_inference`）与来源标识，防止 Agent 把失败/推断曲解为定论。 |
| **C5** | **提交长期记忆候选** (`memories.propose`) | 写（候选区） | `memories:propose_candidate` | `kind`, `content`, `sourceRef`, `topicId?`, `validUntil?`, `rationale` | **复用 `knowledgeService.ts` 既有的 `candidate` 状态机**，强制落盘为 `status='candidate'`、`verification_status='unverified'`、`source_type='agent_submitted'`；**严禁直接创建或修改 `status='active'` 的正式长期记忆**。 |
| **C6** | **提交成长日记素材** (`diary.submit_material`) | 写（候选区） | `diary:submit_material` | `dateKey`, `timezone`, `factContent`, `evidenceRefs[]`, `topicRefs[]` | 仅落入当日“待审外部素材抽屉”，清晰标注来自哪个 Agent；严禁覆写用户手写日记，严禁代填 `userReflection`。 |
| **C7** | **请求生成回顾草稿** (`reviews.draft`) | 只读 + 草稿 | `reviews:create_draft` + 范围限定 | `rangeFrom`, `rangeTo`, `timezone`, `topicIds[]` | 仅在用户明确允许的模型策略与数据范围内生成 `status='draft_generated'` 草稿（且不得绕过 `P0-01` 出站与全局离线总闸）；返回草稿引用供用户在拾念界面核阅，不可静默发布。 |

### 6.3 权限、身份、撤权与审计硬性模型

每条外部 Agent 请求在进入任何业务读取或候选写入前，必须同时满足以下 **六项安全不变式**：

1. **显式注册与双主体身份**：所有接入必须在拾念 UI 中由用户主动创建授权（`agentId` + 可读名称 + `grantId` + 过期时间 `expiresAt`），同时绑定当前 `vaultId` 与本地用户身份（`actorType='external_agent'`），杜绝匿名访问。
2. **默认拒绝（Default Deny）**：未配置授权时网关默认关闭；即使开启，也**默认拒绝读取完整 Vault**，任何 `read` 权限必须绑定显式范围（指定 `topicIds`、实体类型白名单、时间窗或标签白名单），且默认排除 `private_local` 记录、全部加密凭据表（`ai_settings` / `github_settings` / `mcp_servers`）、主密钥与附件原件。
3. **写隔离不可穿透**：外部 Agent 对权威层（正式 `memories`、已有 `captures`/`attempts`/`experiences`、已确认 `growth_diaries`、`workspace_settings`）一律无写权限，只允许向独立候选区提交带幂等键的待审条目。
4. **即时撤权（Instant Revocation）**：用户在拾念「设置 → 外部 Agent 授权」点击撤销后，`grantId` 立即失效（内存缓存同步吊销）；同时向用户提供可选操作：「仅停止后续访问」或「停止访问并批量删除该 Agent 尚未确认的全部候选素材」。
5. **不可篡改本地审计账本**：本地审计日志按追加方式记录每次 Agent 调用的 `timestamp`、`vaultId`、`agentId`、`grantId`、`capability`、`scopeMatched`、`resultStatus`（`allowed`/`denied`）、`returnedRefIds`（仅记 ID 与数量，不复制大段正文）及拒绝原因，用户可在界面随时回溯“某个 Agent 究竟看过什么、提交过什么”。
6. **反静默监控红线与安全门禁衔接**：
   - 拾念自身及官方推荐契约**绝不包含**屏幕截图捕获、键盘钩子记录、剪贴板后台轮询或静默应用切换追踪接口；如用户使用第三方活动记录 Agent，必须由用户在该工具端显式配置并主动推送脱敏摘要至 `C1`。
   - **与既有 P0 安全门禁关系**：本接入层属于远期受控扩展，**在 `P0-01` 完全闭合且通过独立复审、以及 `P0-03`（正式范围内第三方工具执行关闭）保持严格不退化的前提下，未来方可在单独安全立项与威胁建模评审后启动实施**；当前 `DESKTOP-001` 阶段不实现、不暴露任何外部 Agent 接口。
