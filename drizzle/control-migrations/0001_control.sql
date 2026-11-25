-- 控制库（control.sqlite）：只放平台级账号与会话，与任何业务数据物理分离。
-- 业务表一律留在各租户库（db/tenants/<accountId>.sqlite 或既有的 DATABASE_URL 指向的库）。
CREATE TABLE accounts (
  id TEXT PRIMARY KEY NOT NULL,
  username TEXT NOT NULL,
  -- 邮箱登录标识；P1 阶段允许为空，开放注册（P3）时要求必填。
  email TEXT,
  password_hash TEXT NOT NULL,
  -- 预留：本轮不做邮箱验证、不接 SMTP，该列恒为 NULL。
  email_verified_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX accounts_username_unique ON accounts(username);
--> statement-breakpoint
-- 邮箱唯一仅约束非空值，避免多个 NULL 互相冲突。
CREATE UNIQUE INDEX accounts_email_unique ON accounts(email) WHERE email IS NOT NULL;
--> statement-breakpoint
CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
--> statement-breakpoint
CREATE INDEX sessions_account_idx ON sessions(account_id);
--> statement-breakpoint
CREATE INDEX sessions_expiry_idx ON sessions(expires_at);
