# 拾念 SHINIAN · 同步设计（SYNC）

> 一句话：**SQLite 是唯一事实来源；同步只是"在设备之间搬运差异"，不是分布式数据库。**

## 1. 参与同步的实体（白名单）

| 实体 | 表 | 主键 | 自然业务键 |
| --- | --- | --- | --- |
| `capture` | `captures` | `id` | — |
| `topic` | `topics` | `id` | `(title)` 非强制 |
| `topic_member` | `topic_members` | `id` | `(topic_id, capture_id)` |
| `experience_note` | `experience_notes` | `capture_id` | — |
| `attempt` | `attempts` | `id` | — |
| `schedule` | `schedule_blocks` | `id` | — |
| `diary` | `growth_diaries` | `id` | **`(scope_type, period_key, COALESCE(topic_id,''))`** |
| `memory` | `memories` | `id` | — |

**不在白名单**（本地专属，永不同步）：`plans` / `plan_versions` / `conversations` /
`agent_tokens` / `mcp_servers` / `resources`（附件体积）。

## 2. 落库顺序与"两遍应用"

`UPSERT_ORDER`：capture(1) → topic(2) → experience_note(3) → topic_member(4) → attempt(5) → schedule(6) → diary(7) → memory(8)。

**问题**：同步是乱序到达的，但 SQLite 外键**立刻**检查。例如
`topics.next_attempt_id REFERENCES attempts(id)`，而 topic(2) 早于 attempt(5)。

**解决（ARCH-001F）——实体落库与关系补全分离**：

1. **第一遍**：父尚未到达的引用先写 `NULL`，同时把原值登记到 `sync_pending_refs`；
2. **第二遍**（同一事务内、全部实体落库之后）：`completePendingRefs()` 把父已到达的引用回填。

结果：引用**不会被永久清空**，乱序/跨页/断线重试都能自愈。

## 3. 引用策略表（`sync/entities/referencePolicy.ts`）

每个跨实体引用列必须归类，三选一：

| 类别 | 父缺失时 | 典型列 |
| --- | --- | --- |
| `required` | **整行跳过** + 计入 `skipped` | `attempt.capture_id`、`topic_member.*`、`experience_note.capture_id` |
| `deferred` | 写 NULL + 登记待补全，随后回填 | `topic.next_attempt_id`、`attempt.topic_id`、`diary.topic_id` |
| `local-only` | **永不改动** | `attempt.plan_id / plan_step_id / plan_revision`、`experience_note.origin_query_id` |

**为什么需要这张表**：旧实现对每列都做同一件事（"父缺失→置 NULL"），
把三种完全不同的语义混为一谈，直接造成两个静默数据丢失缺陷（见 §6）。

## 4. 冲突策略

| 场景 | 策略 |
| --- | --- |
| 同日同 id 并发编辑 | 保留云端版，本机版另存冲突副本 + 登记 `sync_conflicts` |
| **同日不同 id**（两台设备各自为同一天写日记） | **双方都保留**：本机行不动，远端正文+反思另存 `cap-diary-conflict-*` 副本 |
| 编辑 vs 删除 | 删除前若含用户确认正文/手写反思，先保全副本 |
| 内容冲突 | 返回云端版，要求本机保留副本 |

## 5. 删除策略

- 删除**不是**写一张叫 `sync_tombstones` 的表（**该表不存在**）。真实机制是：
  `0031_sync_engine.sql` 为 8 个同步实体各建了一个 `sync_log_*_del` 触发器
  （`AFTER DELETE`，且 `WHEN sync_apply_guard.active = 0`），删除时往
  **`sync_changelog`** 插入一行 `op = 'delete'` 的记录：

  ```sql
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('capture', OLD.id, 'delete', OLD.revision, ...);
  ```

  其它设备拉到这条 `op='delete'` 就执行删除，而不是"复活"。
  `sync_apply_guard` 的作用是：**应用远端变更期间不记录 changelog**，
  否则会把刚收到的删除又记一遍，形成回声。

- 「删除变更（`sync_changelog.op='delete'`）」与「待补全引用（`sync_pending_refs`）」
  **语义完全分离**：前者=用户删了，后者=引用还没到。混用会导致「删掉的数据被同步复活」。

## 6. 已修复的缺陷（有回归用例）

| 缺陷 | 症状 | 修复 |
| --- | --- | --- |
| SC-01 | 同日不同 id 的日记被**静默删除** | 双方保留 + 冲突登记 |
| SC-03a | `topic.next_attempt_id` 同批次丢失 | 两遍应用回填 |
| SC-04a | 父念头缺失时落**孤儿尝试** | `required` → 整行跳过 |

## 7. 尚未修复（见 pending 红名单）

| 缺陷 | 阻塞原因 |
| --- | --- |
| SC-04b | `attempts` 上有复合外键指向本地专属的 `plan_versions`，参与同步的表不能有这种硬外键；但重建 `attempts` 被视图 `workspace_node_topics` 阻塞，需独立 schema 手术 |

## 8. 新增一个同步实体要动哪些地方

1. `src/server/sync/protocol/entityTypes.ts`：加入类型、`UPSERT_ORDER`、`SYNC_ENTITY_TABLES`；
2. `syncEngineService.ts` 的 `TABLE_SPECS`：列白名单（**敏感列必须排除**）；
3. `sync/entities/referencePolicy.ts`：每个跨实体引用归类；
4. 迁移：若需要墓碑/变更日志支持，参照 `0031_sync_engine.sql`；
5. 测试：`tests/arch001/scenarios/` 加乱序、重复、删除、冲突四类用例。
