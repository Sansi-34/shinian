-- 外部资料模型（TASK-008A）。
--
-- 一个资料可以独立存在，也可以关联多个主题；不强制分类或立即分析。
-- 原始资料与 AI 生成内容分开：AI 分析结果只写 ai_generations，绝不写回资源的正文。
CREATE TABLE resources (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  resource_type TEXT NOT NULL
    CHECK (resource_type IN ('text', 'pdf', 'url', 'github', 'doc', 'paper')),
  source_url TEXT,
  -- 本地文件相对路径（仅上传文件）；删除资料时必须一并删除。
  file_ref TEXT,
  content_type TEXT,
  -- 内容指纹，用于识别重复导入。
  content_hash TEXT,
  extraction_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (extraction_status IN ('pending', 'processing', 'completed', 'failed')),
  extraction_error TEXT,
  source_metadata_json TEXT,
  char_count INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX resources_hash ON resources(content_hash) WHERE content_hash IS NOT NULL;
--> statement-breakpoint
CREATE INDEX resources_status_updated ON resources(extraction_status, updated_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX resources_type_updated ON resources(resource_type, updated_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX resources_url ON resources(source_url);

-- 分段：保留序号、页码与字符偏移，保证引用能回到原文位置。
-- 长文档按段落聚合切分，不把整篇文档塞进上下文。
CREATE TABLE resource_chunks (
  id TEXT PRIMARY KEY NOT NULL,
  resource_id TEXT NOT NULL REFERENCES resources(id) ON DELETE CASCADE,
  ordinal INTEGER NOT NULL,
  page INTEGER,
  start_offset INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX resource_chunks_unique ON resource_chunks(resource_id, ordinal);
--> statement-breakpoint
CREATE INDEX resource_chunks_resource ON resource_chunks(resource_id, ordinal);

-- 删除资料或主题时，一并清理指向它的知识关系，避免悬空引用。
CREATE TRIGGER IF NOT EXISTS cleanup_resource_relations AFTER DELETE ON resources BEGIN
  DELETE FROM knowledge_relations
    WHERE source_ref = 'resource:' || OLD.id OR target_ref = 'resource:' || OLD.id;
  DELETE FROM memory_sources
    WHERE source_entity_type = 'resource' AND source_entity_id = OLD.id;
END;
