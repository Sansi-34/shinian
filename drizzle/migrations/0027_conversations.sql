-- rebuild: true
-- DESKTOP-003A：持久化连续对话。
--
-- 为什么需要它：DESKTOP-002 之前的对话历史完全由客户端放在内存/localStorage，
-- 服务端每次只看到「这一句话 + 客户端自带的历史」；重启即失、无法审计、
-- 也无法区分「当前会话短期上下文」与「跨会话长期记忆」。
--
-- 设计边界（对应 DESKTOP-003 §03）：
--  * 一个 Vault = 一个租户库文件，会话表建在租户库里，天然按 Vault 隔离，不存在跨 Vault 混用。
--  * 消息只记录「实际发生过的事」：用户原话、助手最终回答、状态机状态、真实出站快照。
--  * 不在消息里复制原始记录正文；只存 ref 快照，便于判断来源是否已变化。
--  * 记忆派生标记（memory_derived）随消息落库：关闭长期记忆后，服务端据此拒绝回传该条，
--    避免「通过历史对话摘要间接绕过记忆授权」。
--
-- 同时把 memory_sources.source_entity_type 扩展出 'conversation'，
-- 让「会话 → 记忆候选」有真实来源绑定，而不是把来源写成一句空话。

CREATE TABLE conversations (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  -- auto：由首条用户消息确定性截取；user：用户显式改名。
  title_source TEXT NOT NULL DEFAULT 'auto' CHECK (title_source IN ('auto', 'user')),
  -- archived：归档（不出现在默认列表，但历史仍在）；active：正常。
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  -- 会话关联主题：删主题只解绑，不删会话。
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  -- 伙伴模式：auto 由场景推断；其余为用户显式指定并持久化。
  partner_mode TEXT NOT NULL DEFAULT 'auto'
    CHECK (partner_mode IN ('auto', 'tutor', 'practice', 'thinking', 'free')),
  -- 最近一次实际使用的模型（仅作真实记录，不参与授权判断）。
  model_id TEXT,
  message_count INTEGER NOT NULL DEFAULT 0,
  last_message_at INTEGER,
  archived_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX conversations_status_updated ON conversations(status, updated_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX conversations_topic ON conversations(topic_id, updated_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX conversations_last_message ON conversations(last_message_at DESC, id DESC);
--> statement-breakpoint

CREATE TABLE conversation_messages (
  id TEXT PRIMARY KEY NOT NULL,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  -- 会话内单调序号，作为「历史窗口」的确定性排序键（不依赖时间戳精度）。
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  -- pending/streaming/complete/interrupted/failed：中断与恢复靠真实状态，不靠猜测。
  status TEXT NOT NULL DEFAULT 'complete'
    CHECK (status IN ('pending', 'streaming', 'complete', 'interrupted', 'failed')),
  intent TEXT,
  partner_mode TEXT,
  -- 本轮真实生效的行为策略（JSON，便于事后审计「为什么这样回答」）。
  policy_json TEXT,
  -- 来源三态快照：候选(含扣留原因)/实际发送/模型实际引用。
  disclosure_json TEXT,
  sent_refs_json TEXT,
  cited_refs_json TEXT,
  -- 本条回答是否包含记忆派生内容；关闭长期记忆后不得回传。
  memory_derived INTEGER NOT NULL DEFAULT 0 CHECK (memory_derived IN (0, 1)),
  allow_memory INTEGER NOT NULL DEFAULT 1 CHECK (allow_memory IN (0, 1)),
  -- 本轮实际发送了多少条上下文（0 表示一个字节都没出站，例如被门禁拒绝）。
  sent_items INTEGER NOT NULL DEFAULT 0,
  model_id TEXT,
  prompt_version TEXT,
  request_id TEXT,
  -- none：正常；其余为真实故障码，前端不得伪造成功态。
  degraded TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX conversation_messages_seq ON conversation_messages(conversation_id, seq);
--> statement-breakpoint
CREATE INDEX conversation_messages_recent ON conversation_messages(conversation_id, seq DESC);
--> statement-breakpoint

-- 重建 memory_sources：仅把 source_entity_type 的允许值扩展出 'conversation'。
--
-- 注意：既有触发器体内引用了 memory_sources（0022 的 4 个 + 0023 的 1 个）。
-- SQLite 在执行 DROP TABLE 时会重新解析这些触发器，于是报
-- "error in trigger ...: no such table: main.memory_sources"。
-- 因此先删触发器 → 重建表 → 按原定义逐一恢复（与 0022 处理 memories 的做法一致）。
DROP TRIGGER IF EXISTS cleanup_workspace_sources_captures;
--> statement-breakpoint
DROP TRIGGER IF EXISTS cleanup_workspace_sources_attempts;
--> statement-breakpoint
DROP TRIGGER IF EXISTS cleanup_workspace_sources_topics;
--> statement-breakpoint
DROP TRIGGER IF EXISTS cleanup_workspace_sources_plans;
--> statement-breakpoint
DROP TRIGGER IF EXISTS cleanup_resource_relations;
--> statement-breakpoint
CREATE TABLE memory_sources_new (
  id TEXT PRIMARY KEY NOT NULL,
  memory_id TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  source_entity_type TEXT NOT NULL
    CHECK (source_entity_type IN ('capture', 'experience', 'attempt', 'topic', 'plan', 'schedule', 'memory', 'conversation')),
  source_entity_id TEXT NOT NULL,
  source_version INTEGER,
  source_excerpt TEXT,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
INSERT INTO memory_sources_new (id, memory_id, source_entity_type, source_entity_id, source_version, source_excerpt, created_at)
SELECT id, memory_id, source_entity_type, source_entity_id, source_version, source_excerpt, created_at
FROM memory_sources;
--> statement-breakpoint
DROP TABLE memory_sources;
--> statement-breakpoint
ALTER TABLE memory_sources_new RENAME TO memory_sources;
--> statement-breakpoint
CREATE UNIQUE INDEX memory_sources_unique
  ON memory_sources(memory_id, source_entity_type, source_entity_id);
--> statement-breakpoint
CREATE INDEX memory_sources_entity ON memory_sources(source_entity_type, source_entity_id);
--> statement-breakpoint

-- 按 0022 的原定义恢复 4 个来源清理触发器。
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
--> statement-breakpoint

-- 按 0023 的原定义恢复资料清理触发器。
CREATE TRIGGER IF NOT EXISTS cleanup_resource_relations AFTER DELETE ON resources BEGIN
  DELETE FROM knowledge_relations
    WHERE source_ref = 'resource:' || OLD.id OR target_ref = 'resource:' || OLD.id;
  DELETE FROM memory_sources
    WHERE source_entity_type = 'resource' AND source_entity_id = OLD.id;
END;
--> statement-breakpoint

-- 会话删除时，以该会话为主来源的记忆一并清理（与 captures/attempts 的既有触发器保持一致）。
-- 注意：只按主来源 source_ref 删除；只作为 memory_sources 搭车来源的记忆保留，仅清掉来源行。
CREATE TRIGGER cleanup_workspace_sources_conversations AFTER DELETE ON conversations BEGIN
  DELETE FROM memories WHERE source_ref = 'conversation:' || OLD.id;
  DELETE FROM knowledge_relations WHERE source_ref = 'conversation:' || OLD.id OR target_ref = 'conversation:' || OLD.id;
  DELETE FROM memory_sources WHERE source_entity_type = 'conversation' AND source_entity_id = OLD.id;
END;
