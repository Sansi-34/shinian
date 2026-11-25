# 个人记忆与上下文交接（TASK-006）

面向 Antigravity。以真实实现为准，已由 `npm run test:memory` 验证。

## 1. 记忆状态机

| status | 含义 | 会进入 AI 上下文吗 |
|---|---|---|
| `candidate` | AI 提取、等用户确认 | **不会** |
| `active` | 用户已确认，可复用 | 会 |
| `disabled` | 用户停用 | 不会 |
| `superseded` | 已被新记忆取代 | 不会 |
| `expired` | 超过 `validUntil`（读取时计算，不落库） | 不会 |

`verificationStatus`：`unverified`（默认，未验证）/ `user_confirmed`（用户认可保存）。
**不存在 verified 自动值。** 文案请写「已确认保存」，不要写「已验证 / 已掌握」。

`sourceType`：`user`（用户直接说）/ `ai_extracted`（AI 从记录提取）/ `business_record`（业务派生）。

## 2. 记忆类型

`preference` `interest` `goal` `decision` `progress` `experience` `conclusion`
**新增**：`knowledge`（有来源的知识结论）、`contextual_fact`（有时效的上下文事实）

明显会过期的信息请用 `contextual_fact` + `validUntil`，不要存成长期事实。

## 3. 来源

每条记忆必须有来源，且支持**多来源**：

```ts
sources: Array<{
  sourceEntityType: 'capture'|'experience'|'attempt'|'topic'|'plan'|'schedule'|'memory',
  sourceEntityId: string,
  sourceVersion: number | null,
  sourceExcerpt: string | null,
  createdAt: number
}>
```

创建时可传 `sourceRef`（主来源）+ `extraSourceRefs[]`（其他依据）。
来源记录被删除时，相关记忆与来源行会被数据库触发器一并清理。

## 4. 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| `GET` | `/api/memories` | 列表；支持 `kind`、`q`、`enabled`、**`status`**、分页 |
| `POST` | `/api/memories` | 手动创建，**直接 active**（用户显式保存） |
| `GET` | `/api/memories/:id` | 详情（含 `sources`） |
| `PATCH` | `/api/memories/:id` | 改内容/范围/有效期；`enabled` 仍兼容 |
| `DELETE` | `/api/memories/:id` | 删除 |
| `POST` | `/api/ai/memory-candidates` | **新增**：AI 提取候选，落为 `candidate` |
| `POST` | `/api/memories/:id/confirm` | **新增**：确认候选，可带 `supersedes[]` |
| `POST` | `/api/memories/:id/reject` | **新增**：拒绝候选（直接移除，不影响原始记录） |
| `POST` | `/api/memories/:id/disable` | **新增**：停用 |
| `POST` | `/api/memories/:id/enable` | **新增**：恢复 |

### 提取候选

```http
POST /api/ai/memory-candidates
{ "kind": "goal", "content": "最近没有时间学 STM32",
  "sourceRef": "capture:cap_1", "basis": "用户提到课程很多" }
→ 201 { "memory": {...status:"candidate"}, "duplicateOf": null, "conflicts": [] }
```

- **等价候选**（同 kind、同主题范围、内容归一化后相同）→ 不新增行，`duplicateOf` 返回已有 id，HTTP **200**。
- **冲突候选**（同类同范围但内容不同）→ 仍然创建候选，但 `conflicts[]` 列出与之冲突的生效记忆，**不覆盖**。
- 由用户决定：确认新的（可带 `supersedes: [旧id]` 把旧的转为 `superseded`），或拒绝新的。

### 确认

```http
POST /api/memories/mem_1/confirm { "revision": 1, "supersedes": ["mem_old"] }
→ { "memory": {...status:"active", verificationStatus:"user_confirmed"} }
```

## 5. 上下文使用开关

`POST /api/ai/respond` 新增 `useMemory?: boolean`（缺省 `true`）。
传 `false` 时，服务端**拒绝**注入任何 `memory:` 引用（返回 `400 source_out_of_scope`）。

上下文预算仍由服务端强制：`refs` 最多 8 条（超出 → `400 invalid_request`，`issues[].code = too_big`），
序列化输入上限 18000 字符（超出 → `400 context_too_large`）。

## 6. 错误码

| HTTP | error | 含义 |
|---|---|---|
| 404 | `memory_not_found` | 记忆不存在 |
| 404 | `topic_not_found` | `scope=topic` 时主题不存在 |
| 400 | `topic_scope_requires_topic` | `scope=topic` 但没给 `topicId` |
| 409 | `memory_not_candidate` | 对非候选执行 confirm/reject |
| 409 | `memory_disabled` | 试图引用已停用记忆 |
| 409 | `memory_expired` | 试图引用已过期记忆 |
| 409 | `revision_conflict` | 版本过期 |
| 400 | `source_out_of_scope` | 引用不在本次授权范围 / 关闭了记忆使用 |

## 7. 边界（必须知道）

1. **候选不等于事实。** AI 提取的一切都是 `candidate`，`enabled=0`，不会进入任何检索。
2. **拒绝即移除。** 候选被拒绝后行被删除，不会保留在列表里。
3. **过期是计算出来的。** `validUntil` 到了以后 `status` 读出来就是 `expired`，数据库里仍是原值；不要据此判断"已删除"。
4. **检索仍是字面匹配。** 记忆检索沿用 `LIKE`/`instr` 子串匹配，**没有** FTS5、没有向量检索、没有语义相似度。
5. **没有"记忆使用"的持久化设置。** `useMemory` 是逐请求参数，不落库。

## 8. 尚未提供

- 记忆的**全文索引 / 向量索引**：当前 `LIKE` 子串匹配，数据量大时性能与召回都会下降。
- **上下文引擎的自动组装**：现在仍由前端选 `refs`，服务端只做范围与预算校验；没有"按查询自动挑选记忆与记录"的服务端接口。
- **对话摘要**：没有历史对话摘要机制，短期记忆仍靠客户端传 `history`（≤6 条）。
- **记忆冲突的持久化**：冲突只在创建候选时的响应里返回，未落库，后续查询不可回溯。
