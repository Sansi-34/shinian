-- 本机派生索引的游标独立于设备复制游标。只存键和诊断码，绝不存正文或凭据。
CREATE TABLE search_fts_progress (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  through_seq INTEGER NOT NULL DEFAULT 0,
  rebuild_required INTEGER NOT NULL DEFAULT 0 CHECK (rebuild_required IN (0, 1)),
  failed_at INTEGER,
  error_code TEXT
);
INSERT INTO search_fts_progress(id) VALUES(1);
--> statement-breakpoint
CREATE TABLE search_fts_dirty (
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  PRIMARY KEY (entity_type, entity_id)
) WITHOUT ROWID;
--> statement-breakpoint
-- 升级时只登记一次。旧的防回声拉取、本地资料、会话及失效的索引键可能从未进入同步日志。
INSERT OR IGNORE INTO search_fts_dirty(entity_type, entity_id)
  SELECT 'capture', id FROM captures
  UNION ALL SELECT 'attempt', id FROM attempts
  UNION ALL SELECT 'topic', id FROM topics
  UNION ALL SELECT 'diary', id FROM growth_diaries
  UNION ALL SELECT 'memory', id FROM memories
  UNION ALL SELECT 'conversation', id FROM conversations
  UNION ALL SELECT 'resource', id FROM resources
  UNION ALL SELECT entity_type, entity_id FROM search_fts_docs
  UNION ALL SELECT entity_type, entity_id FROM search_fts_index;
UPDATE search_fts_progress SET through_seq = COALESCE((SELECT MAX(seq) FROM sync_changelog), 0);
