# 日程协调交接（TASK-004）

面向 Antigravity。以真实实现为准，均已由 `npm run test:schedule:general` 与原有 `scripts/test_schedule.py` 验证。

## 1. 本轮最重要的语义变化

`schedule_blocks` 从「某个尝试的排期」扩展为**通用日程**，但**原有语义一条都没变**：

| 维度 | 变化 |
|---|---|
| `attempt_id` | 由 `NOT NULL` 改为**可空**。为空 = 与任何实践无关的独立日程（课程/考试/会议/个人安排/休息） |
| 新增字段 | `title` `description` `category` `all_day` `location` `source` `topic_id` `plan_id` `plan_step_id` `protected` `recurrence_json` |
| 旧数据 | 一律 `category='practice'`、`protected=0`、`source='manual'`、`recurrence_json=NULL`，行为与迁移前完全一致 |
| 级联 | 删除 Attempt 仍级联删除其日程；删除 plan 只把 `plan_id` 置空，**不删日程** |

## 2. 日程分类与保护

| `category` | 用途 | 默认 `protected` |
|---|---|---|
| `course` | 课程 | **true** |
| `exam` | 考试 | **true** |
| `meeting` | 会议 | false |
| `personal` | 个人安排 | false |
| `study` | 学习活动 | false |
| `practice` | 项目实践（旧数据的默认值） | false |
| `rest` | 休息时间 | false |
| `other` | 其他 | false |

`protected: true` 表示**AI 不得建议移动或取消**；用户本人仍可修改。`category` 为 `course`/`exam` 时默认置为保护，可用 `protected: false` 显式覆盖。

## 3. 重复规则

```jsonc
{ "freq": "weekly", "interval": 1, "byWeekday": [1, 3], "until": 1798761600000 }
{ "freq": "daily", "interval": 2, "until": 1798761600000 }
```

- `freq`: `weekly` | `daily`
- `interval`: 1–52，默认 1
- `byWeekday`: 1=周一 … 7=周日；`weekly` 未提供时按首日期的星期自动补全
- `until`: UTC 毫秒，**含**该时刻；不传表示无限重复

**时区语义**：重复按日程自身 `timezone` 的**本地墙钟时间**展开。每周三 09:00 的课在夏令时切换后仍是本地 09:00，对应的 UTC 会相应变化。时长固定（`endsAt - startsAt` 不变），不随夏令时伸缩。

**某一次发生**的稳定标识是 `occurrenceId = "${blockId}@${本次原定开始UTC}"`，前端用它做「取消这一次」「移动这一次」。

## 4. 新增接口

### 4.1 创建独立日程

```http
POST /api/schedules
{
  "title": "数据结构", "category": "course",
  "date": "2026-04-06", "startTime": "09:00", "endTime": "10:30",
  "timezone": "Asia/Shanghai",
  "recurrence": { "freq": "weekly", "byWeekday": [1], "until": 1790000000000 },
  "location": "教三 204", "topicId": null, "planId": null, "planStepId": null,
  "operationId": "uuid"
}
→ 201 { "schedule": StandaloneSchedule, "replayed": false }
```

其他形态：

- 全天：`{"allDay": true, "date": "2026-04-10"}`，结束时间自动取次日 00:00
- 跨天：`{"date": "2026-04-11", "endDate": "2026-04-13", "startTime": "20:00", "endTime": "09:00"}`
- 夏令时歧义/不存在：与既有尝试排期一致，返回 `409`/`400` 并在 `startDisambiguation`/`endDisambiguation` 传 `earlier`|`later`

### 4.2 冲突查询

```http
GET /api/schedules/conflicts?from=2026-04-06&to=2026-04-13&timezone=Asia/Shanghai
→ {
  "conflicts": [{ "startsAt", "endsAt", "minutes", "involvesProtected", "samePlanStep",
                  "items": [{ "blockId","occurrenceId","title","category","startsAt","endsAt","protectedBlock","attemptId","planId" }] }],
  "expansionStats": { "blocks","recurringSeries","expanded","skippedByException","truncated","dstNotes" }
}
```

### 4.3 空闲候选

```http
GET /api/schedules/availability
    ?from=2026-04-06&to=2026-04-13&timezone=Asia/Shanghai
    &minMinutes=30&bufferMinutes=0&dayStart=08:00&dayEnd=22:00
    &weekdays=1,2,3,4,5&excludeCategories=rest
→ {
  "candidates": [{ "startsAt", "endsAt", "minutes" }],
  "busy":        [{ "startsAt", "endsAt" }],
  "conflicts":   [...],
  "preferences": { ...回显本次使用的偏好... },
  "basis": { "consideredOccurrences", "recurringSeries", "truncated", "dstNotes", "assumptions": [...] },
  "dataCompleteness": { "hasPreferences", "fullCoverage", "note" }
}
```

**必须理解的边界**：`candidates` 是**候选**，不是「用户确认有空」。未被任何日程占用的时间同样会出现在 `candidates` 里，因为系统不知道用户是否真的空。`dataCompleteness.fullCoverage` 恒为 `false` 就是这个意思。UI 文案不要写成「你有空」。

参数约束：`minMinutes` 5–1440（默认 30），`bufferMinutes` 0–120（默认 0），`dayStart`/`dayEnd` 为 `HH:MM` 且开始早于结束，`weekdays` 为 1–7 逗号分隔（默认全周），范围沿用既有上限 62 天。

### 4.4 既有范围查询的增量字段

```http
GET /api/schedules?from=...&to=...&timezone=...&expand=1
→ {
  "schedules":   [...],   // 不变：与尝试绑定的排期（原样）
  "standalone":  [...],   // 新增：独立日程（课程/考试/会议…）
  "occurrences": [...],   // 仅 expand=1 时返回：全部展开后的具体发生（含重复）
  "expansionStats": {...} // 仅 expand=1
}
```

`expand` 缺省时不返回 `occurrences`，响应与改造前兼容。

## 5. 冲突确认

创建独立日程时，服务端**在写入前重新计算**真实冲突（不采信客户端声明）。有冲突且未授权时：

```json
409 {
  "error": "schedule_conflict",
  "message": "与现有日程重叠",
  "requiresConfirmation": true,
  "conflicts": [{ "startsAt","endsAt","minutes","involvesProtected","items":[...] }]
}
```

用户明确「仍然保存」后，带 `confirmOverlap: true` 重新提交同一请求（含**同一 `operationId`**）。服务端再次计算冲突后写入。

## 6. 错误码

| HTTP | error | 含义 |
|---|---|---|
| 400 | `invalid_schedule_time` | 日期/时间非法、结束不晚于开始、跨度 > 7 天 |
| 400 | `invalid_timezone` | 非 IANA 时区 |
| 400 | `invalid_recurrence` | 重复规则非法（`until` 早于首次开始等） |
| 400 | `nonexistent_local_time` | 夏令时跳过的时间 |
| 400 | `ambiguous_local_time` | 夏令时重复时间，需传 `startDisambiguation`/`endDisambiguation` |
| 400 | `invalid_request` | 其他参数问题，带 `issues[].path` |
| 404 | `topic_not_found` / `plan_not_found` / `plan_step_not_found` | 关联资源不存在 |
| 409 | `schedule_conflict` | 与现有日程重叠，需显式授权 |
| 409 | `revision_conflict` | 版本过期（既有接口） |
| 401 | `unauthenticated` | 无会话 |

## 7. 与 AI 的边界（本轮）

- **本轮没有实现 AI 日程建议草案**（`ScheduleProposal`）。因此 AI 目前**无法**修改任何正式日程——它连建议通道都还没有。
- 空闲与冲突计算是**确定性后端服务**，不调用模型。将来 AI 只能拿这里的输出作为候选；
  写入正式日程的路径仍然只有 `POST /api/schedules`（需会话 + 冲突授权）。
- 日程结束**不会**改变任何状态，也不会生成实践记录。已过的日程只是 `endsAt < now`，
  状态保持 `active` 或 `cancelled`。UI 判断「已过」请自行按时间推导，不要依赖服务端状态。

## 8. 尚未提供（下一轮）

`GET /api/schedules/availability` 已可支撑「帮我找个时间」的候选展示，但以下还没有：

- AI 生成「创建/移动/缩短/取消」建议草案（§6）与部分接受（§7）
- 针对已有日程的 `PATCH` 冲突重算（既有 `PATCH /api/schedules/:id` 保持原行为，未接入新模型字段）
- 重复日程「取消某一次 / 移动某一次」的写接口：**表 `schedule_occurrence_exceptions` 已建、展开逻辑已生效**，但还没有 HTTP 入口
- ICS/CSV 导入
