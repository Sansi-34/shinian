-- ARCH-001I.1：本机同步实体远端基线与在途推送凭证表（只存版本与单向 SHA-256 哈希，绝不存正文明文）。
CREATE TABLE IF NOT EXISTS sync_entity_baselines (
  server_url TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  acked_op TEXT CHECK (acked_op IN ('upsert', 'delete')),
  acked_revision INTEGER,
  acked_hash TEXT,
  acked_local_seq INTEGER,
  acked_at INTEGER,
  pending_push_op TEXT CHECK (pending_push_op IN ('upsert', 'delete')),
  pending_push_revision INTEGER,
  pending_push_hash TEXT,
  pending_push_seq INTEGER,
  pending_push_at INTEGER,
  PRIMARY KEY (server_url, entity_type, entity_id)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_sync_entity_baselines_server
  ON sync_entity_baselines(server_url, entity_type);
