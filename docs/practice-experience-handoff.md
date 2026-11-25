# 实践记录与经验沉淀交接（TASK-005）

面向 Antigravity。以真实实现为准，已由 `npm run test:practice` 验证。

## 1. 本轮最重要的变化：经验草案从「瞬时」变「持久」

改造前，AI 整理的结果**不落库**：接口直接返回草案，用户确认后再 POST 到 `/api/experiences`。
这意味着无法支持「改完再接受」「部分接受」「拒绝」「防重复」「事后追溯」。

本轮新增 `experience_drafts` 表与一组接口。**旧的瞬时接口保持不变**（仍可用），
新流程推荐走下面这组。

## 2. 实践（Attempt）状态枚举

| 值 | 含义 | 说明 |
|---|---|---|
| `todo` | 未开始 | 既有 |
| `in_progress` | 正在尝试 | 既有 |
| `done` | 用户确认实践结束 | 既有；**结束不代表目标成功**，成败另由 `outcome` 表达 |
| `interrupted` | 实践中断 | **本轮新增**：被外力打断，与「不再继续」区分 |
| `cancelled` | 放弃，不再继续 | 既有 |

`outcome` 独立于状态：`success` | `failure` | `partial` | `undetermined`。
失败、中断、未解决的问题都可以完整保存。

**新增字段**：`attempts.scheduleId`（可空）。用于「从某次日程主动补录实践」；日程删除后保留不可读 ID。

## 3. 经验（Experience）的验证状态

`experience_notes.verification_status`（本轮新增）：

| 值 | 含义 |
|---|---|
| `unverified` | 尚未验证：用户主观感悟、AI 推断、假设。**默认值** |
| `user_confirmed` | 用户认可保存这份内容 |
| `disputed` | 用户后来认为不成立 |

**不存在 `verified` 自动值。** 用户点「接受」只代表认可保存，不代表内容经过客观验证。
前端文案请写「已确认保存」，不要写「已验证」或「已掌握」。

`model_basis`（既有）继续记录 AI 是 `observation`（记录中的观察）还是 `inference`（推断）。

## 4. 新增接口

```
POST  /api/ai/experience-drafts           AI 整理并落库为 pending 草案
GET   /api/experience-drafts              列表（status?、limit、offset）
GET   /api/experience-drafts/:id          详情
PATCH /api/experience-drafts/:id          改内容 / 改验证状态（仅 pending）
POST  /api/experience-drafts/:id/accept   确认保存为正式经验
POST  /api/experience-drafts/:id/reject   拒绝（不产生经验，不动原始记录）
```

### 生成草案

```http
POST /api/ai/experience-drafts { "attemptId": "att_1", "operationId": "ed-1" }
→ 201 { "draft": ExperienceDraft }
```

`draft` 结构（关键字段）：

```ts
{
  id, originKind: 'attempt'|'manual', originAttemptId, contextCaptureId,
  title, content, conditions, limitations,
  modelBasis: 'observation'|'inference'|null,
  facts: string[],          // 记录中确凿发生的事
  inferences: string[],     // AI 推断，明确不是事实
  openQuestions: string[],  // 尚未解决的问题
  sourceKeys: string[],     // 引用来源，如 ["attempt:att_1"]
  verificationStatus: 'unverified'|'user_confirmed'|'disputed',
  status: 'pending'|'accepted'|'rejected',
  acceptedExperienceId, acceptedExperienceRevision,
  revision, createdAt, updatedAt
}
```

### 部分接受

先 `PATCH` 把内容改成用户想要的样子，再带**同一份内容**接受：

```http
PATCH /api/experience-drafts/ed_1
{ "revision": 1, "content": { "title": "…", "content": "只保留我确认的部分", "conditions": "…" } }
→ { "draft": … }

POST /api/experience-drafts/ed_1/accept
{ "revision": 2, "operationId": "ed-accept-1" }
→ { "draft": { "status": "accepted", "verificationStatus": "user_confirmed", … },
    "experienceId": "exp_…", "replayed": false }
```

`content` 可省略 = 原样接受草案。

### 幂等与冲突

- 同一 `operationId` 重复 `accept` → `replayed: true`，返回同一个 `experienceId`，**不产生第二条经验**。
- 已处理过的草案用**新** `operationId` 再 `accept` → `409 experience_draft_finalized`。
- `revision` 过期 → `409 revision_conflict`。
- 草案无来源 → `409 experience_draft_has_no_source`。

## 5. 错误码

| HTTP | error | 含义 |
|---|---|---|
| 404 | `experience_draft_not_found` / `attempt_not_found` / `schedule_not_found` | 资源不存在 |
| 409 | `experience_draft_finalized` | 草案已接受/已拒绝 |
| 409 | `experience_draft_has_no_source` | 草案没有可追溯来源，不能保存 |
| 409 | `revision_conflict` | 版本过期 |
| 400 | `invalid_request` | 参数不合法，带 `issues[].path` |
| 401 | `unauthenticated` | 无会话 |
| 502 | `invalid_response` | 模型输出未通过 schema 校验（**不会落库**） |

## 6. 前端必须知道的边界

1. **AI 草案 ≠ 经验。** 草案在 `experience_drafts`，正式经验在 `experiences`。只有 `accept` 会写经验。
2. **拒绝不删任何东西。** 原始实践记录、已有经验都不变。
3. **原始记录不会被 AI 总结覆盖。** `attempt.resultText` 等字段永远保持用户填的内容。
4. **不接受草案也能继续工作。** 忽略草案不影响实践记录本身。
5. **实践结束不等于计划步骤完成。** 步骤完成必须由用户在 `/api/plans/:id/steps/:stepId/decision` 显式决定（TASK-003）。
6. **日程结束不产生实践。** 已过的日程只是 `endsAt < now`，不会自动生成任何实践或经验。

## 7. 尚未提供（下一轮）

- **经验检索的多维筛选**：目前只有 `GET /api/experiences/search?q=`（关键词命中）。
  §9 要求的主题／时间范围／关联计划／实践状态／经验类型／来源类型筛选**还没实现**。
- **附件与证据**：项目没有可靠的附件基础设施。当前只支持文本与站内记录引用
  （`experience_sources` 快照 + `attempts.evidence_json` 的 HTTP(S) 链接）。
  图片/文件上传需先补齐存储与权限模型，不在本轮范围。
- **经验草案的手动发起**：`origin_kind` 已预留 `manual`，但当前只有「从实践生成」的入口。
- **长期记忆 / 知识网络写入**：草案不会自动写入 `memories` 或 `knowledge_relations`。
