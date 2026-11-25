# 规划系统前后端交接（TASK-003）

面向 Antigravity。所有内容以真实实现为准，接口均已通过 `npm run test:planning` 验证。

## 1. 权限与通用规则

- 除 `POST /api/session/create` 外，所有接口都需要会话 Cookie `shinian_sid`；未登录返回 `401 {"error":"unauthenticated"}`。
- **归属取自会话**，客户端传 `accountId` / `ownerId` 没有授权效力。
- 写操作普遍要求 `operationId`（幂等键）与 `revision`（乐观并发控制）。

### 幂等规则

同一个 `operationId` + 同一个请求体重复提交，返回首次结果的副本并带 `"replayed": true`；请求体不同则 `409 operation_id_conflict`。

### 版本冲突

携带过期的 `revision` 提交会得到 `409 revision_conflict`，响应体带 `currentRevision`。前端应重新拉取后让用户确认再重试。

## 2. 状态枚举

| 实体 | 状态 | 说明 |
|---|---|---|
| 草案 `PlanDraft.status` | `pending` / `deferred` / `accepted` / `rejected` / `expired` | `deferred` = 暂存；`expired` 是**读取时计算**的虚拟态（7 天未决定），不落库 |
| 计划 `Plan.status` | `active` / `paused` / `completed` / `abandoned` | — |
| 步骤 `PlanStep.status` | `open` / `done` / `skipped` | 由用户决定派生，AI 无法写入 |

## 3. 状态转换规则

### 草案

```
pending  --accept--> accepted   （生成或更新正式计划）
pending  --defer|save--> deferred
pending  --reject--> rejected
deferred --accept--> accepted
deferred --reject--> rejected
accepted / rejected        不可再变（409 plan_draft_finalized）
expired                    不可再变（409 plan_draft_expired）
```

草案在 `accept` 时必须提交**完整最终内容**，服务端以提交内容为准、不做合并。改步骤再接受 = 先 `PATCH` 草案再 `accept`。

### 计划

```
active    -> paused | completed | abandoned
paused    -> active | completed | abandoned
completed -> active            （重新开始）
abandoned -> active            （重新开始）
```
其余组合返回 `409 invalid_plan_transition`。无法用单一 `/transition` 表达的语义（例如"只改内容不改状态"）请用 `PATCH`。

## 4. 接口清单

| 方法 | 路径 | 用途 | 幂等键 |
|---|---|---|---|
| POST | `/api/ai/plan-drafts` | 生成草案（或反问） | `operationId` |
| GET | `/api/plan-drafts` | 草案列表（`status`、`targetPlanId`、分页） | — |
| GET | `/api/plan-drafts/:id` | 草案详情 | — |
| PATCH | `/api/plan-drafts/:id` | 改草案内容 | `revision` |
| POST | `/api/plan-drafts/:id/accept` | 接受 | `revision` + `operationId` |
| POST | `/api/plan-drafts/:id/defer` | 暂存 | `revision` + `operationId` |
| POST | `/api/plan-drafts/:id/save` | 暂存（与 defer 同义） | `revision` + `operationId` |
| POST | `/api/plan-drafts/:id/reject` | 拒绝 | `revision` + `operationId` |
| GET | `/api/plans` | 计划列表（`status`、`topicId`、分页） | — |
| POST | `/api/plans` | 手动建计划（不要求 AI） | `operationId` |
| GET | `/api/plans/:id` | 计划详情 | — |
| PATCH | `/api/plans/:id` | 保存新修订 | `revision` + `operationId` |
| POST | `/api/plans/:id/transition` | 暂停/恢复/完成/放弃 | `revision` + `operationId` |
| GET | `/api/plans/:id/versions` | 修订历史（新→旧） | — |
| DELETE | `/api/plans/:id` | 删除计划（保留实践与日程） | `revision` |
| **GET** | **`/api/plans/:id/steps`** | **步骤 + 用户决定的进度** | — |
| **POST** | **`/api/plans/:id/steps/:stepId/decision`** | **标记完成 / 跳过 / 重开** | `revision` + `operationId` |

加粗为本轮新增。**没有**为暂停/恢复/完成/放弃各开一个接口——统一走 `/transition`，避免一个动作两条路径。

## 5. TypeScript DTO

```ts
export type PlanStatus = 'active' | 'paused' | 'completed' | 'abandoned';
export type PlanDraftStatus = 'pending' | 'deferred' | 'accepted' | 'rejected' | 'expired';
export type PlanStepStatus = 'open' | 'done' | 'skipped';

export interface PlanStepContent {
  id: string;
  title: string;
  description?: string;
  estimatedMinutes?: number;
  dependsOn?: string[];
  optional?: boolean;
}

export interface PlanContent {
  title: string;          // ≤120
  goal: string;           // ≤2000
  steps: PlanStepContent[]; // ≤30
  analysis?: string;
  resources?: string[];   // ≤12
  adjustments?: string;
  rationale?: string;
  uncertainty?: string;
}

/** 草案依据的真实记录快照；旧库数据为 []。 */
export interface DraftSource {
  ref: string;            // 形如 topic:<id> / capture:<id>
  title: string;
  excerpt: string;
  revision: number;
  href: string | null;
  basis: 'record' | 'model_inference' | 'model_observation' | 'user_confirmed';
  sourceRef?: string | null;
}

export interface PlanDraft {
  id: string;
  targetPlanId: string | null;
  targetRevision: number | null;
  topicId: string | null;
  status: PlanDraftStatus;
  revision: number;
  content: PlanContent;
  sources: DraftSource[];
  acceptedPlanId: string | null;
  acceptedPlanRevision: number | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
}

export interface Plan {
  id: string;
  topicId: string | null;
  status: PlanStatus;
  revision: number;
  content: PlanContent;
  createdAt: number;
  updatedAt: number;
}

export interface PlanStepView extends PlanStepContent {
  description: string | null;
  estimatedMinutes: number | null;
  dependsOn: string[];
  optional: boolean;
  position: number;            // 1 起
  status: PlanStepStatus;
  decidedAt: number | null;
  decidedRevision: number | null;
  decisionNote: string | null;
  linkedAttemptId: string | null;
  attempts: Array<{
    id: string; stepId: string; state: string;
    resultText: string | null; createdAt: number;
  }>;
}
```

## 6. 请求 / 响应示例

### 生成草案（常规）

```http
POST /api/ai/plan-drafts
{ "prompt": "我想学 STM32，每周只有几个小时", "topicId": "t_123", "operationId": "gen-1" }
→ 201 { "draft": PlanDraft, "questions": null, "replayed": false }
```

### 生成草案（允许先反问）

```http
POST /api/ai/plan-drafts
{ "prompt": "我想学 STM32，每周只有几个小时", "allowClarify": true, "operationId": "gen-2" }
→ 200 { "draft": null, "questions": ["每周实际能投入几小时？"], "replayed": false }
```

`allowClarify` 缺省为 `false`，此时模型必须直接给出一份计划（保持既有行为）。
**`draft` 可能为 `null`**——只在 `allowClarify: true` 且模型反问时出现，前端必须判空。

### 接受（部分接受 = 先改草案再接受）

```http
PATCH /api/plan-drafts/d_1 { "revision": 1, "content": { ...只保留想要的步骤... } }
→ 200 { "draft": PlanDraft }

POST /api/plan-drafts/d_1/accept
{ "revision": 2, "content": { ...同一份最终内容... }, "operationId": "accept-1" }
→ 200 { "draft": ..., "plan": Plan, "replayed": false }
```

服务端在事务内创建计划与步骤；重复提交同一 `operationId` 只返回原计划，**不会产生第二个计划**。

### 步骤决定

```http
POST /api/plans/p_1/steps/env/decision
{ "decision": "done", "revision": 3, "operationId": "step-done-1",
  "attemptId": "a_9", "note": "工具链可用" }
→ 200 { "step": PlanStepView, "replayed": false }
```

- `decision`: `done` | `skipped` | `reopened`
- `attemptId` 可选，用于关联真实实践记录；指向其他计划的实践返回 `409 attempt_belongs_to_other_plan`
- `revision` 是**计划的**修订号，用于并发保护；做决定本身不会推进计划修订

## 7. 错误码

| HTTP | error | 含义 |
|---|---|---|
| 400 | `invalid_request` | 参数不合法，带 `issues[].path` / `issues[].code` |
| 401 | `unauthenticated` | 无会话 |
| 404 | `plan_not_found` / `plan_draft_not_found` / `plan_step_not_found` / `attempt_not_found` | 资源不存在 |
| 409 | `revision_conflict` | 版本过期，带 `currentRevision` |
| 409 | `operation_id_conflict` | 同一幂等键配了不同请求体 |
| 409 | `invalid_plan_transition` | 非法状态转换 |
| 409 | `plan_draft_finalized` | 草案已处理过 |
| 409 | `plan_draft_expired` | 草案已过期（>7 天未决定） |
| 409 | `plan_draft_stale` | 针对已有计划的建议已过期，带 `currentRevision` |
| 409 | `attempt_belongs_to_other_plan` | 关联的实践属于别的计划 |
| 409 | `generation_in_progress` / `generation_superseded` | 同一草案正在生成 / 已被新请求取代 |
| 409 | `ai_not_configured` / `ai_disabled` | 未配置或已停用模型 |
| 502 | `invalid_response` | 模型输出未通过 schema 校验（**不会落库**） |
| 504 | `timeout` | 模型超时 |

## 8. 边界（前端必须知道）

1. **接受计划不创建日程。** 日程只能由 `POST /api/attempts/:attemptId/schedules` 显式创建，需要用户填具体日期、时间与时区。计划与日程保持独立。
2. **AI 不能自动建计划、改计划、改日程。** 它只能产出 `plan_drafts`，用户 `accept` 后才生成 `plans`。
3. **步骤完成必须由用户点。** 没有任何基于时间的自动完成；未标记的步骤永远是 `open`。
4. **没有 `dueAt`、没有独立 PlanStep 表。** 步骤是计划版本快照的一部分；要改步骤内容走 `PATCH /api/plans/:id`（会推进修订），要改"完成/跳过"走 decision 接口（不推进修订）。
5. **改计划内容不会清空步骤的完成标记**——决定按 `(plan_id, step_id)` 保存，步骤 ID 在修订间稳定沿用。
6. 草案来源 `sources` 是生成时的快照；来源记录之后被删除，快照仍保留，前端应自行处理链接失效。
