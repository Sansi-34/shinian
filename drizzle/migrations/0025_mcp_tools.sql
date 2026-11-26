-- MCP 与统一工具生态（TASK-008C）。
--
-- 只存「配置 + 发现结果 + 审计」，不存任何工具实现。
-- 传输方式仅为远程 HTTP（Streamable HTTP / JSON-RPC 2.0）；本阶段不支持 stdio。
CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  transport_type TEXT NOT NULL DEFAULT 'http' CHECK (transport_type IN ('http')),
  endpoint TEXT NOT NULL,
  -- 认证凭据走独立加密列，永远不回传前端明文。
  auth_token_ciphertext TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  -- unknown | connecting | connected | error | disabled
  status TEXT NOT NULL DEFAULT 'unknown'
    CHECK (status IN ('unknown', 'connecting', 'connected', 'error', 'disabled')),
  -- 协议协商后记录的 server 自述信息（不可信，仅展示）
  server_info_json TEXT,
  tools_json TEXT NOT NULL DEFAULT '[]',
  -- 被用户单独停用的工具名（原始名，不含命名空间）
  disabled_tools_json TEXT NOT NULL DEFAULT '[]',
  last_connected_at INTEGER,
  last_error TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX mcp_servers_name ON mcp_servers(name);

-- 工具调用审计。默认不记录完整参数与结果，只留可判定的元数据。
CREATE TABLE tool_executions (
  id TEXT PRIMARY KEY NOT NULL,
  tool_id TEXT NOT NULL,
  tool_source TEXT NOT NULL CHECK (tool_source IN ('internal', 'mcp')),
  server_id TEXT REFERENCES mcp_servers(id) ON DELETE SET NULL,
  risk_level TEXT NOT NULL CHECK (risk_level IN ('L0', 'L1', 'L2', 'L3')),
  -- allowed | denied | approval_required
  permission_status TEXT NOT NULL,
  -- ok | error | timeout | blocked
  execution_status TEXT NOT NULL,
  -- 参数指纹（不存原文），用于验证「批准后参数是否被改动」
  argument_fingerprint TEXT,
  argument_bytes INTEGER NOT NULL DEFAULT 0,
  result_bytes INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  started_at INTEGER NOT NULL,
  completed_at INTEGER,
  duration_ms INTEGER,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX tool_executions_recent ON tool_executions(created_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX tool_executions_tool ON tool_executions(tool_id, created_at DESC);

-- 授权记录：绑定工具 + 参数指纹 + 有效期，不能一次批准无限复用。
CREATE TABLE tool_approvals (
  id TEXT PRIMARY KEY NOT NULL,
  tool_id TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  argument_fingerprint TEXT NOT NULL,
  -- pending | approved | rejected | expired | consumed
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'consumed')),
  -- 给用户看的说明：将读取/修改什么
  summary TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX tool_approvals_status ON tool_approvals(status, created_at DESC);
