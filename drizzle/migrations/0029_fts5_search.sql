-- SEARCH-FTS5-001：本地 SQLite FTS5 全文检索索引表与数据库级原子防删残留触发器。
--
-- 设计原则：
--  1. 纯本地 SQLite 内置 FTS5（unicode61 remove_diacritics 2），配合应用层 CJK 双字/单字 + 拉丁混合预分词，
--     原生支持 1 字 / 2 字 / 多字中文精确顺序短语、英文大小写不敏感与前缀匹配、多词组合 AND 与 BM25 相关性排序；
--  2. 隐私与防复活铁律：全部 8 类源表（及资料切片/对话消息子表）均挂载 AFTER DELETE 触发器，
--     原始记录一旦硬删除，同一 SQLite 事务内同步彻底清除对应 FTS5 索引行，零窗口期、零残留；
--  3. 绝不索引 ai_settings、主密钥、已删除来源摘录或已忽略的日记草稿；
--  4. 老版本 Vault 升级时由桌面受控迁移门禁（desktop/migrationGate.ts）先留存 pre-migration 快照后安全应用。

CREATE TABLE IF NOT EXISTS search_fts_docs (
  doc_key TEXT PRIMARY KEY NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  source_updated_at INTEGER NOT NULL DEFAULT 0,
  source_revision INTEGER NOT NULL DEFAULT 0,
  indexed_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_search_fts_docs_entity
  ON search_fts_docs(entity_type, entity_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_search_fts_docs_updated
  ON search_fts_docs(entity_type, source_updated_at DESC);
--> statement-breakpoint
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts_index USING fts5(
  doc_key UNINDEXED,
  entity_type UNINDEXED,
  entity_id UNINDEXED,
  title_tokens,
  body_tokens,
  tokenize = 'unicode61 remove_diacritics 2'
);
--> statement-breakpoint

-- ==================== 数据库级原子防删除残留触发器（10 个） ====================
-- 独立命名（fts_cleanup_on_*），绝不覆盖既有 cleanup_* 或 scrub_diary_* 触发器。

CREATE TRIGGER IF NOT EXISTS fts_cleanup_on_captures_delete AFTER DELETE ON captures BEGIN
  DELETE FROM search_fts_index WHERE doc_key IN ('capture:' || OLD.id, 'experience:' || OLD.id);
  DELETE FROM search_fts_docs WHERE doc_key IN ('capture:' || OLD.id, 'experience:' || OLD.id);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS fts_cleanup_on_experience_notes_delete AFTER DELETE ON experience_notes BEGIN
  DELETE FROM search_fts_index WHERE doc_key = 'experience:' || OLD.capture_id;
  DELETE FROM search_fts_docs WHERE doc_key = 'experience:' || OLD.capture_id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS fts_cleanup_on_attempts_delete AFTER DELETE ON attempts BEGIN
  DELETE FROM search_fts_index WHERE doc_key = 'attempt:' || OLD.id;
  DELETE FROM search_fts_docs WHERE doc_key = 'attempt:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS fts_cleanup_on_growth_diaries_delete AFTER DELETE ON growth_diaries BEGIN
  DELETE FROM search_fts_index WHERE doc_key = 'diary:' || OLD.id;
  DELETE FROM search_fts_docs WHERE doc_key = 'diary:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS fts_cleanup_on_topics_delete AFTER DELETE ON topics BEGIN
  DELETE FROM search_fts_index WHERE doc_key = 'topic:' || OLD.id;
  DELETE FROM search_fts_docs WHERE doc_key = 'topic:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS fts_cleanup_on_resources_delete AFTER DELETE ON resources BEGIN
  DELETE FROM search_fts_index WHERE doc_key = 'resource:' || OLD.id;
  DELETE FROM search_fts_docs WHERE doc_key = 'resource:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS fts_cleanup_on_resource_chunks_delete AFTER DELETE ON resource_chunks BEGIN
  DELETE FROM search_fts_index WHERE doc_key = 'resource:' || OLD.resource_id;
  DELETE FROM search_fts_docs WHERE doc_key = 'resource:' || OLD.resource_id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS fts_cleanup_on_memories_delete AFTER DELETE ON memories BEGIN
  DELETE FROM search_fts_index WHERE doc_key = 'memory:' || OLD.id;
  DELETE FROM search_fts_docs WHERE doc_key = 'memory:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS fts_cleanup_on_conversations_delete AFTER DELETE ON conversations BEGIN
  DELETE FROM search_fts_index WHERE doc_key = 'conversation:' || OLD.id;
  DELETE FROM search_fts_docs WHERE doc_key = 'conversation:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS fts_cleanup_on_conversation_messages_delete AFTER DELETE ON conversation_messages BEGIN
  DELETE FROM search_fts_index WHERE doc_key = 'conversation:' || OLD.conversation_id;
  DELETE FROM search_fts_docs WHERE doc_key = 'conversation:' || OLD.conversation_id;
END;
