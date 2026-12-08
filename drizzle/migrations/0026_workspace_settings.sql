-- 服务端持久化的全局工作区设置（TASK-009C-01B §08）。
--
-- 此前「长期记忆开关」只存在浏览器 localStorage（shinian.long-term-memory-enabled），
-- 不同浏览器会互相冲突，且客户端偏好被直接当成可信授权。
-- 这里建立服务端权威值：全局关闭后，单次请求传 useMemory=true 也不能静默扩大授权。
CREATE TABLE workspace_settings (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
-- 默认开启 = 迁移前的实际行为，属于「不静默扩大授权」（原本就允许，未新增许可）。
INSERT INTO workspace_settings (key, value, updated_at)
VALUES ('long_term_memory_enabled', '1', CAST(strftime('%s', 'now') AS INTEGER) * 1000);
