-- ARCH-001F · 同步待补全引用表（实体落库与关系补全分离）。
--
-- 解决 SC-03a：同步乱序到达，但外键立刻检查。
-- 同一批次里 `topic`(UPSERT_ORDER=2) 早于 `attempt`(=5)，而
-- `topics.next_attempt_id REFERENCES attempts(id)`。旧实现在父尚未到达时
-- 把 `next_attempt_id` **置 NULL**，于是「主题钉住的下一步」被永久删除。
--
-- 现在：第一遍把暂未到达的引用写 NULL 并在此表**记住原值**，
-- 第二遍（同一事务内、全部实体落库之后）统一回填。
-- 引用不会被永久清空，且乱序/跨页依赖/断线重试都能自愈。
--
-- 纪律：
--  1. 纯新增表与索引，不触碰任何既有表结构 —— 因此不需要重建 attempts
--     （该表被视图 workspace_node_topics 引用，重建属独立高风险手术，见报告遗留项）；
--  2. 与 0031 的删除墓碑（sync_tombstones）**语义完全分离**：
--     墓碑 = 用户删除了这条数据；待补全 = 这条引用暂时还没到。
--     混用会导致「删掉的数据被同步复活」。

CREATE TABLE IF NOT EXISTS sync_pending_refs (
  id            TEXT PRIMARY KEY,          -- entityType:entityId:column
  entity_type   TEXT NOT NULL,
  entity_id     TEXT NOT NULL,
  column_name   TEXT NOT NULL,
  target_table  TEXT NOT NULL,
  target_column TEXT NOT NULL,
  target_value  TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  resolved_at   INTEGER                   -- NULL = 仍待补全
);
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS idx_sync_pending_refs_open
  ON sync_pending_refs (resolved_at, created_at);
--> statement-breakpoint

CREATE INDEX IF NOT EXISTS idx_sync_pending_refs_target
  ON sync_pending_refs (target_table, target_value);
