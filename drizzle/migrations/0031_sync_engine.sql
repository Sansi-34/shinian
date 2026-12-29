-- SYNC-ENGINE-001：多端联网双向增量同步引擎底座（变更日志、远端配置与冲突保护表 + 自动捕获触发器）。
--
-- 设计原则：
--  1. 覆盖 8 大核心个人成长知识表：captures / experience_notes / topics / topic_members /
--     attempts / schedule_blocks / growth_diaries / memories；
--  2. 绝对不同步敏感或本机专属表（ai_settings / agent_api_tokens / sessions / accounts / 主密钥）；
--  3. 通过单行防循环锁表 sync_apply_guard(id=1, active=0|1) 与 AFTER INSERT/UPDATE/DELETE 触发器，
--     捕获所有入口（桌面 UI、MCP Server、REST API、每日规划）的写入与删除墓碑，同时保证应用远端
--     增量变更时不产生循环回写。

CREATE TABLE IF NOT EXISTS sync_apply_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  active INTEGER NOT NULL DEFAULT 0 CHECK (active IN (0, 1))
);
--> statement-breakpoint
INSERT OR IGNORE INTO sync_apply_guard (id, active) VALUES (1, 0);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sync_changelog (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('upsert', 'delete')),
  entity_revision INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sync_changelog_entity
  ON sync_changelog(entity_type, entity_id, seq DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sync_changelog_seq_type
  ON sync_changelog(seq, entity_type);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sync_remote_state (
  id TEXT PRIMARY KEY NOT NULL CHECK (id = 'default'),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  server_url TEXT,
  token_cipher TEXT,
  allow_local INTEGER NOT NULL DEFAULT 0 CHECK (allow_local IN (0, 1)),
  device_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  last_pulled_seq INTEGER NOT NULL DEFAULT 0,
  last_pushed_seq INTEGER NOT NULL DEFAULT 0,
  auto_sync_interval_sec INTEGER NOT NULL DEFAULT 30,
  last_sync_at INTEGER,
  last_sync_status TEXT NOT NULL DEFAULT 'idle',
  last_sync_message TEXT,
  last_pull_count INTEGER NOT NULL DEFAULT 0,
  last_push_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS sync_conflicts (
  id TEXT PRIMARY KEY NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  conflict_copy_id TEXT,
  local_revision INTEGER,
  remote_revision INTEGER,
  summary TEXT NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0 CHECK (resolved IN (0, 1)),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sync_conflicts_resolved
  ON sync_conflicts(resolved, created_at DESC);
--> statement-breakpoint

-- ==================== 8 大核心业务表自动捕获触发器（24 个） ====================

CREATE TRIGGER IF NOT EXISTS sync_log_captures_ins AFTER INSERT ON captures
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('capture', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_captures_upd AFTER UPDATE ON captures
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('capture', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_captures_del AFTER DELETE ON captures
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('capture', OLD.id, 'delete', OLD.revision, CAST(strftime('%s','now') AS INTEGER) * 1000);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS sync_log_exp_ins AFTER INSERT ON experience_notes
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('experience_note', NEW.capture_id, 'upsert', 1, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_exp_upd AFTER UPDATE ON experience_notes
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('experience_note', NEW.capture_id, 'upsert', 1, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_exp_del AFTER DELETE ON experience_notes
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('experience_note', OLD.capture_id, 'delete', 1, CAST(strftime('%s','now') AS INTEGER) * 1000);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS sync_log_topics_ins AFTER INSERT ON topics
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('topic', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_topics_upd AFTER UPDATE ON topics
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('topic', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_topics_del AFTER DELETE ON topics
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('topic', OLD.id, 'delete', OLD.revision, CAST(strftime('%s','now') AS INTEGER) * 1000);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS sync_log_topic_members_ins AFTER INSERT ON topic_members
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('topic_member', NEW.id, 'upsert', 1, NEW.created_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_topic_members_upd AFTER UPDATE ON topic_members
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('topic_member', NEW.id, 'upsert', 1, NEW.created_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_topic_members_del AFTER DELETE ON topic_members
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('topic_member', OLD.id, 'delete', 1, CAST(strftime('%s','now') AS INTEGER) * 1000);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS sync_log_attempts_ins AFTER INSERT ON attempts
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('attempt', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_attempts_upd AFTER UPDATE ON attempts
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('attempt', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_attempts_del AFTER DELETE ON attempts
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('attempt', OLD.id, 'delete', OLD.revision, CAST(strftime('%s','now') AS INTEGER) * 1000);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS sync_log_schedules_ins AFTER INSERT ON schedule_blocks
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('schedule', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_schedules_upd AFTER UPDATE ON schedule_blocks
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('schedule', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_schedules_del AFTER DELETE ON schedule_blocks
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('schedule', OLD.id, 'delete', OLD.revision, CAST(strftime('%s','now') AS INTEGER) * 1000);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS sync_log_diaries_ins AFTER INSERT ON growth_diaries
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('diary', NEW.id, 'upsert', NEW.lock_version, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_diaries_upd AFTER UPDATE ON growth_diaries
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('diary', NEW.id, 'upsert', NEW.lock_version, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_diaries_del AFTER DELETE ON growth_diaries
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('diary', OLD.id, 'delete', OLD.lock_version, CAST(strftime('%s','now') AS INTEGER) * 1000);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS sync_log_memories_ins AFTER INSERT ON memories
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('memory', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_memories_upd AFTER UPDATE ON memories
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('memory', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER IF NOT EXISTS sync_log_memories_del AFTER DELETE ON memories
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('memory', OLD.id, 'delete', OLD.revision, CAST(strftime('%s','now') AS INTEGER) * 1000);
END;
