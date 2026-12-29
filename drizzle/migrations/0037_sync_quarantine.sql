-- ARCH-001I.2：本机同步隔离与人工恢复队列元数据表（不参与跨端同步，绝不存已清洗 AI 草稿正文）。
CREATE TABLE IF NOT EXISTS sync_quarantine_items (
  id TEXT PRIMARY KEY NOT NULL,
  server_url TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('push', 'pull')),
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  reason_code TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  local_revision INTEGER,
  local_state TEXT,
  local_hash TEXT,
  remote_revision INTEGER,
  remote_state TEXT,
  remote_hash TEXT,
  remote_snapshot_json TEXT,
  base_revision INTEGER,
  base_hash TEXT,
  window_seq INTEGER NOT NULL DEFAULT 0,
  covered_source_seq INTEGER NOT NULL DEFAULT 0,
  preserved_copy_id TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 1,
  last_action TEXT,
  last_result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER,
  UNIQUE (server_url, direction, entity_type, entity_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sync_quarantine_server_status
  ON sync_quarantine_items(server_url, status, updated_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sync_quarantine_entity
  ON sync_quarantine_items(server_url, entity_type, entity_id, status);
