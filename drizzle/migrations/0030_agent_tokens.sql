-- AGENT-MCP-001：Personal Agent 独立 Bearer Token 权限管理与操作审计日志表。
--
-- 安全约束：
--  1. 明文 Token 仅在创建瞬间返回一次，数据库只存 SHA-256 哈希（token_hash）与前 12 位识别前缀；
--  2. 权限严格分级（read / write / delete），外部 Agent 绝不可访问 ai_settings、主密钥、会话表或本表；
--  3. 所有 MCP / REST Agent 调用留痕审计，便于用户在设置面板随时溯源与一键吊销。

CREATE TABLE IF NOT EXISTS agent_api_tokens (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_agent_api_tokens_hash
  ON agent_api_tokens(token_hash);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_agent_api_tokens_created
  ON agent_api_tokens(created_at DESC);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS agent_audit_logs (
  id TEXT PRIMARY KEY NOT NULL,
  token_id TEXT,
  token_name TEXT,
  transport TEXT NOT NULL,
  action TEXT NOT NULL,
  target_ref TEXT,
  scope_required TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_agent_audit_logs_created
  ON agent_audit_logs(created_at DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_agent_audit_logs_token
  ON agent_audit_logs(token_id, created_at DESC);
