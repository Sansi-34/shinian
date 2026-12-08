-- 成长日记持久化系统（GROWTH-DIARY-001）
-- 契约依据：docs/SHINIAN-GROWTH-SYSTEM-DESIGN.md §5.2–§5.4
-- 原则：
--  1. 绝不复制业务主表正文形成第二事实孤岛，仅存日记正文、用户反思、来源定位与不可变修订；
--  2. 四态分离：区分 fact / user_feeling / ai_inference / ai_suggestion，AI 草稿与用户正文物理隔离；
--  3. 删除清洗铁律：原始记录删除时，SQLite 触发器立即清空摘录并标记 source_status='deleted'。

CREATE TABLE IF NOT EXISTS growth_diaries (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL DEFAULT 'daily' CHECK (scope_type IN ('daily', 'weekly', 'monthly', 'topic_milestone')),
  period_key TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'user_editing' CHECK (status IN ('draft_generated', 'user_editing', 'user_confirmed', 'dismissed')),
  origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual', 'ai_draft', 'ai_assisted_edited')),
  body_markdown TEXT NOT NULL DEFAULT '',
  user_reflection TEXT NOT NULL DEFAULT '',
  ai_draft_json TEXT,
  synced_capture_id TEXT REFERENCES captures(id) ON DELETE SET NULL,
  has_stale_sources INTEGER NOT NULL DEFAULT 0 CHECK (has_stale_sources IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  lock_version INTEGER NOT NULL DEFAULT 1 CHECK (lock_version >= 1),
  confirmed_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS idx_growth_diaries_scope_period
  ON growth_diaries(scope_type, period_key, COALESCE(topic_id, ''));
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_growth_diaries_period
  ON growth_diaries(scope_type, period_key DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_growth_diaries_updated
  ON growth_diaries(updated_at DESC);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS growth_diary_sources (
  id TEXT PRIMARY KEY,
  diary_id TEXT NOT NULL REFERENCES growth_diaries(id) ON DELETE CASCADE,
  source_ref TEXT NOT NULL,
  source_revision INTEGER,
  epistemic_kind TEXT NOT NULL DEFAULT 'fact' CHECK (epistemic_kind IN ('fact', 'user_feeling', 'ai_inference', 'ai_suggestion')),
  excerpt_snapshot TEXT,
  title_snapshot TEXT,
  href_snapshot TEXT,
  source_status TEXT NOT NULL DEFAULT 'active' CHECK (source_status IN ('active', 'updated', 'deleted')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(diary_id, source_ref)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_growth_diary_sources_diary
  ON growth_diary_sources(diary_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_growth_diary_sources_ref
  ON growth_diary_sources(source_ref);
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS growth_diary_revisions (
  id TEXT PRIMARY KEY,
  diary_id TEXT NOT NULL REFERENCES growth_diaries(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  origin TEXT NOT NULL DEFAULT 'manual' CHECK (origin IN ('manual', 'ai_assisted_edited')),
  body_markdown TEXT NOT NULL DEFAULT '',
  user_reflection TEXT NOT NULL DEFAULT '',
  sources_json TEXT NOT NULL DEFAULT '[]',
  note TEXT,
  confirmed_at INTEGER NOT NULL,
  UNIQUE(diary_id, revision)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_growth_diary_revisions_diary
  ON growth_diary_revisions(diary_id, revision DESC);
--> statement-breakpoint

-- 数据库级来源删除即时清洗触发器（独立命名，绝不覆盖既有 cleanup_workspace_sources_* 触发器）

CREATE TRIGGER IF NOT EXISTS scrub_diary_sources_on_captures_delete AFTER DELETE ON captures BEGIN
  UPDATE growth_diaries
    SET has_stale_sources = 1, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE id IN (
      SELECT diary_id FROM growth_diary_sources
      WHERE source_ref = (CASE WHEN OLD.kind = 'experience' THEN 'experience:' ELSE 'capture:' END) || OLD.id
         OR source_ref = 'capture:' || OLD.id
         OR source_ref = 'experience:' || OLD.id
    );
  UPDATE growth_diary_sources
    SET source_status = 'deleted',
        excerpt_snapshot = NULL,
        title_snapshot = NULL,
        href_snapshot = NULL,
        updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE source_ref = (CASE WHEN OLD.kind = 'experience' THEN 'experience:' ELSE 'capture:' END) || OLD.id
       OR source_ref = 'capture:' || OLD.id
       OR source_ref = 'experience:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS scrub_diary_sources_on_attempts_delete AFTER DELETE ON attempts BEGIN
  UPDATE growth_diaries
    SET has_stale_sources = 1, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'attempt:' || OLD.id);
  UPDATE growth_diary_sources
    SET source_status = 'deleted',
        excerpt_snapshot = NULL,
        title_snapshot = NULL,
        href_snapshot = NULL,
        updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE source_ref = 'attempt:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS scrub_diary_sources_on_topics_delete AFTER DELETE ON topics BEGIN
  UPDATE growth_diaries
    SET has_stale_sources = 1, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'topic:' || OLD.id);
  UPDATE growth_diary_sources
    SET source_status = 'deleted',
        excerpt_snapshot = NULL,
        title_snapshot = NULL,
        href_snapshot = NULL,
        updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE source_ref = 'topic:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS scrub_diary_sources_on_plans_delete AFTER DELETE ON plans BEGIN
  UPDATE growth_diaries
    SET has_stale_sources = 1, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'plan:' || OLD.id);
  UPDATE growth_diary_sources
    SET source_status = 'deleted',
        excerpt_snapshot = NULL,
        title_snapshot = NULL,
        href_snapshot = NULL,
        updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE source_ref = 'plan:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS scrub_diary_sources_on_resources_delete AFTER DELETE ON resources BEGIN
  UPDATE growth_diaries
    SET has_stale_sources = 1, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'resource:' || OLD.id);
  UPDATE growth_diary_sources
    SET source_status = 'deleted',
        excerpt_snapshot = NULL,
        title_snapshot = NULL,
        href_snapshot = NULL,
        updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE source_ref = 'resource:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS scrub_diary_sources_on_memories_delete AFTER DELETE ON memories BEGIN
  UPDATE growth_diaries
    SET has_stale_sources = 1, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'memory:' || OLD.id);
  UPDATE growth_diary_sources
    SET source_status = 'deleted',
        excerpt_snapshot = NULL,
        title_snapshot = NULL,
        href_snapshot = NULL,
        updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE source_ref = 'memory:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS scrub_diary_sources_on_schedules_delete AFTER DELETE ON schedule_blocks BEGIN
  UPDATE growth_diaries
    SET has_stale_sources = 1, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'schedule:' || OLD.id);
  UPDATE growth_diary_sources
    SET source_status = 'deleted',
        excerpt_snapshot = NULL,
        title_snapshot = NULL,
        href_snapshot = NULL,
        updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE source_ref = 'schedule:' || OLD.id;
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS scrub_diary_sources_on_reviews_delete AFTER DELETE ON stage_reviews BEGIN
  UPDATE growth_diaries
    SET has_stale_sources = 1, updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'review:' || OLD.id);
  UPDATE growth_diary_sources
    SET source_status = 'deleted',
        excerpt_snapshot = NULL,
        title_snapshot = NULL,
        href_snapshot = NULL,
        updated_at = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE source_ref = 'review:' || OLD.id;
END;
