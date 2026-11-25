-- rebuild: true
-- 长期记忆模型（TASK-006）：候选/生效状态机、多来源、有效期、替代关系、验证状态。
--
-- 既有 memories 只有 kind + content + 单个 source_ref + enabled 布尔。
-- 本轮重建以扩展 kind 枚举并加入状态机；既有行按 enabled 映射为 active/disabled，
-- source_ref 原样保留，并回填到新的 memory_sources 多来源表。
-- 重建前先摘除 0017 建在 captures/attempts/topics/plans 上的清理触发器。
-- 这些触发器体内引用 memories；DROP TABLE memories 时 SQLite 会重解析 schema 并报
-- "no such table: main.memories"。重建完成后按原定义恢复。
DROP TRIGGER IF EXISTS cleanup_workspace_sources_captures;
--> statement-breakpoint
DROP TRIGGER IF EXISTS cleanup_workspace_sources_attempts;
--> statement-breakpoint
DROP TRIGGER IF EXISTS cleanup_workspace_sources_topics;
--> statement-breakpoint
DROP TRIGGER IF EXISTS cleanup_workspace_sources_plans;
--> statement-breakpoint
CREATE TABLE memories_new (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN (
    'preference', 'interest', 'goal', 'decision', 'progress',
    'experience', 'conclusion', 'knowledge', 'contextual_fact'
  )),
  title TEXT,
  content TEXT NOT NULL,
  -- candidate: AI 提取、待用户确认；active: 可作为上下文使用；
  -- superseded: 已被新记忆取代；disabled: 用户停用；expired: 已过有效期。
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('candidate', 'active', 'superseded', 'disabled', 'expired')),
  scope TEXT NOT NULL DEFAULT 'global' CHECK (scope IN ('global', 'topic')),
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  -- 用户确认保存 ≠ 客观验证。不存在 verified 自动值。
  verification_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (verification_status IN ('unverified', 'user_confirmed')),
  -- 这条信息是怎么来的：用户直接说 / AI 从记录提取 / 由业务记录派生。
  source_type TEXT NOT NULL DEFAULT 'user'
    CHECK (source_type IN ('user', 'ai_extracted', 'business_record')),
  -- 主来源（兼容既有列与既有清理触发器）。
  source_ref TEXT NOT NULL,
  -- 时效性：明显会过期的信息应带 valid_until，读取时视为 expired。
  valid_from INTEGER,
  valid_until INTEGER,
  supersedes_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO memories_new (
  id, kind, title, content, status, scope, topic_id, verification_status,
  source_type, source_ref, valid_from, valid_until, supersedes_id,
  enabled, revision, created_at, updated_at
)
SELECT
  id, kind, NULL, content,
  CASE WHEN enabled = 1 THEN 'active' ELSE 'disabled' END,
  'global', NULL, 'user_confirmed', 'user', source_ref,
  NULL, NULL, NULL, enabled, revision, created_at, updated_at
FROM memories;
--> statement-breakpoint
DROP TABLE memories;
--> statement-breakpoint
ALTER TABLE memories_new RENAME TO memories;
--> statement-breakpoint
CREATE INDEX memories_enabled_updated ON memories(status, updated_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX memories_source ON memories(source_ref);
--> statement-breakpoint
CREATE INDEX memories_topic ON memories(topic_id, status);
--> statement-breakpoint

-- 记忆的多来源关联：一条记忆可以依据多条原始记录。
CREATE TABLE memory_sources (
  id TEXT PRIMARY KEY NOT NULL,
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  source_entity_type TEXT NOT NULL
    CHECK (source_entity_type IN ('capture', 'experience', 'attempt', 'topic', 'plan', 'schedule', 'memory')),
  source_entity_id TEXT NOT NULL,
  -- 引用时的记录版本（如适用），便于判断来源是否已变化。
  source_version INTEGER,
  -- 只保存必要摘录，不复制整份原始记录。
  source_excerpt TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX memory_sources_unique
  ON memory_sources(memory_id, source_entity_type, source_entity_id);
--> statement-breakpoint
CREATE INDEX memory_sources_entity ON memory_sources(source_entity_type, source_entity_id);
--> statement-breakpoint

-- 把既有的单来源 source_ref 回填成多来源行（格式 entity:id）。
INSERT INTO memory_sources (id, memory_id, source_entity_type, source_entity_id, created_at)
SELECT
  'ms-' || lower(hex(randomblob(8))),
  id,
  substr(source_ref, 1, instr(source_ref, ':') - 1),
  substr(source_ref, instr(source_ref, ':') + 1),
  created_at
FROM memories
WHERE instr(source_ref, ':') > 0
  AND substr(source_ref, 1, instr(source_ref, ':') - 1) IN
      ('capture', 'experience', 'attempt', 'topic', 'plan', 'schedule', 'memory');
--> statement-breakpoint

-- 恢复 0017 的清理触发器（定义与 0017 保持一致），并额外清理多来源行。
CREATE TRIGGER cleanup_workspace_sources_captures AFTER DELETE ON captures BEGIN
  DELETE FROM memories WHERE source_ref = CASE WHEN OLD.kind = 'experience' THEN 'experience:' ELSE 'capture:' END || OLD.id;
  DELETE FROM knowledge_relations WHERE source_ref = CASE WHEN OLD.kind = 'experience' THEN 'experience:' ELSE 'capture:' END || OLD.id OR target_ref = CASE WHEN OLD.kind = 'experience' THEN 'experience:' ELSE 'capture:' END || OLD.id;
  DELETE FROM memory_sources WHERE source_entity_type = (CASE WHEN OLD.kind = 'experience' THEN 'experience' ELSE 'capture' END) AND source_entity_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER cleanup_workspace_sources_attempts AFTER DELETE ON attempts BEGIN
  DELETE FROM memories WHERE source_ref = 'attempt:' || OLD.id;
  DELETE FROM knowledge_relations WHERE source_ref = 'attempt:' || OLD.id OR target_ref = 'attempt:' || OLD.id;
  DELETE FROM memory_sources WHERE source_entity_type = 'attempt' AND source_entity_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER cleanup_workspace_sources_topics AFTER DELETE ON topics BEGIN
  DELETE FROM memories WHERE source_ref = 'topic:' || OLD.id;
  DELETE FROM knowledge_relations WHERE source_ref = 'topic:' || OLD.id OR target_ref = 'topic:' || OLD.id;
  DELETE FROM memory_sources WHERE source_entity_type = 'topic' AND source_entity_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER cleanup_workspace_sources_plans AFTER DELETE ON plans BEGIN
  DELETE FROM memories WHERE source_ref = 'plan:' || OLD.id;
  DELETE FROM knowledge_relations WHERE source_ref = 'plan:' || OLD.id OR target_ref = 'plan:' || OLD.id;
  DELETE FROM memory_sources WHERE source_entity_type = 'plan' AND source_entity_id = OLD.id;
END;
