-- ARCH-001B B2：已删除来源的隐私内容不得通过**派生副本**复活。
--
-- 背景（实测）：0028 的 scrub 触发器只清洗 `growth_diary_sources`（来源行本身），
-- 而日记还有两类派生副本保存了来源摘录：
--   1. `growth_diaries.ai_draft_json` —— AI 草稿里带 sourceRefs[].excerptSnapshot；
--   2. `growth_diary_revisions.sources_json` —— 每一版不可变修订里的来源快照。
-- 这两处的清洗此前只发生在「用户再次打开日记」时的 diaryService 重算路径里，
-- 也就是说：**删除来源后如果不同开日记，摘录会一直留在库里，并随导出/同步扩散**。
--
-- 本迁移把清洗下沉到数据库层，在删除源数据的**同一个事务**里完成，不依赖任何读路径。
--
-- 设计约束：
--  1. 只新增触发器，绝不修改已发布迁移（0028/0029 原样保留）；
--  2. 只清洗**派生副本**，绝不改动用户已确认的正文与手写反思（requirement 4）；
--  3. 触发器名带 `derived_` 前缀，与既有 cleanup_/scrub_/fts_ 命名空间区分，不覆盖任何既有触发器；
--  4. JSON 操作使用 SQLite 内建 JSON1（better-sqlite3 默认编译），无需扩展。

-- ==================== 1. 修订历史来源摘录清洗（8 个源表） ====================

CREATE TRIGGER IF NOT EXISTS derived_scrub_revisions_on_captures_delete
AFTER DELETE ON captures BEGIN
  UPDATE growth_diary_revisions
  SET sources_json = (
    SELECT json_group_array(json(CASE
      WHEN json_extract(value, '$.sourceRef') IN ('capture:' || OLD.id, 'experience:' || OLD.id)
        THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
      ELSE value END))
    FROM json_each(growth_diary_revisions.sources_json))
  WHERE EXISTS (SELECT 1 FROM json_each(growth_diary_revisions.sources_json)
                WHERE json_extract(value, '$.sourceRef') IN ('capture:' || OLD.id, 'experience:' || OLD.id));
  UPDATE growth_diaries
  SET ai_draft_json = json_set(ai_draft_json,
        '$.summaryText', '', '$.bullets', json('[]'), '$.uncertainties', json('[]'),
        '$.invalidated', json('true'),
        '$.invalidReason', '所依据的原始记录已被删除，AI 草稿摘录已自动清空。',
        '$.sourceRefs', json((SELECT json_group_array(json(CASE
            WHEN json_extract(value, '$.sourceRef') IN ('capture:' || OLD.id, 'experience:' || OLD.id)
              THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
            ELSE value END))
          FROM json_each(growth_diaries.ai_draft_json, '$.sourceRefs'))))
  WHERE ai_draft_json IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(ai_draft_json, '$.sourceRefs')
                WHERE json_extract(value, '$.sourceRef') IN ('capture:' || OLD.id, 'experience:' || OLD.id));
  UPDATE growth_diaries SET body_markdown = ''
  WHERE origin = 'ai_draft' AND status = 'draft_generated'
    AND id IN (SELECT diary_id FROM growth_diary_sources
               WHERE source_ref IN ('capture:' || OLD.id, 'experience:' || OLD.id));
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS derived_scrub_revisions_on_experience_notes_delete
AFTER DELETE ON experience_notes BEGIN
  UPDATE growth_diary_revisions
  SET sources_json = (
    SELECT json_group_array(json(CASE
      WHEN json_extract(value, '$.sourceRef') IN ('experience:' || OLD.capture_id)
        THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
      ELSE value END))
    FROM json_each(growth_diary_revisions.sources_json))
  WHERE EXISTS (SELECT 1 FROM json_each(growth_diary_revisions.sources_json)
                WHERE json_extract(value, '$.sourceRef') IN ('experience:' || OLD.capture_id));
  UPDATE growth_diaries
  SET ai_draft_json = json_set(ai_draft_json,
        '$.summaryText', '', '$.bullets', json('[]'), '$.uncertainties', json('[]'),
        '$.invalidated', json('true'),
        '$.invalidReason', '所依据的原始记录已被删除，AI 草稿摘录已自动清空。',
        '$.sourceRefs', json((SELECT json_group_array(json(CASE
            WHEN json_extract(value, '$.sourceRef') IN ('experience:' || OLD.capture_id)
              THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
            ELSE value END))
          FROM json_each(growth_diaries.ai_draft_json, '$.sourceRefs'))))
  WHERE ai_draft_json IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(ai_draft_json, '$.sourceRefs')
                WHERE json_extract(value, '$.sourceRef') IN ('experience:' || OLD.capture_id));
  UPDATE growth_diaries SET body_markdown = ''
  WHERE origin = 'ai_draft' AND status = 'draft_generated'
    AND id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'experience:' || OLD.capture_id);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS derived_scrub_revisions_on_attempts_delete
AFTER DELETE ON attempts BEGIN
  UPDATE growth_diary_revisions
  SET sources_json = (
    SELECT json_group_array(json(CASE
      WHEN json_extract(value, '$.sourceRef') IN ('attempt:' || OLD.id)
        THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
      ELSE value END))
    FROM json_each(growth_diary_revisions.sources_json))
  WHERE EXISTS (SELECT 1 FROM json_each(growth_diary_revisions.sources_json)
                WHERE json_extract(value, '$.sourceRef') IN ('attempt:' || OLD.id));
  UPDATE growth_diaries
  SET ai_draft_json = json_set(ai_draft_json,
        '$.summaryText', '', '$.bullets', json('[]'), '$.uncertainties', json('[]'),
        '$.invalidated', json('true'),
        '$.invalidReason', '所依据的原始记录已被删除，AI 草稿摘录已自动清空。',
        '$.sourceRefs', json((SELECT json_group_array(json(CASE
            WHEN json_extract(value, '$.sourceRef') IN ('attempt:' || OLD.id)
              THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
            ELSE value END))
          FROM json_each(growth_diaries.ai_draft_json, '$.sourceRefs'))))
  WHERE ai_draft_json IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(ai_draft_json, '$.sourceRefs')
                WHERE json_extract(value, '$.sourceRef') IN ('attempt:' || OLD.id));
  UPDATE growth_diaries SET body_markdown = ''
  WHERE origin = 'ai_draft' AND status = 'draft_generated'
    AND id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'attempt:' || OLD.id);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS derived_scrub_revisions_on_topics_delete
AFTER DELETE ON topics BEGIN
  UPDATE growth_diary_revisions
  SET sources_json = (
    SELECT json_group_array(json(CASE
      WHEN json_extract(value, '$.sourceRef') IN ('topic:' || OLD.id)
        THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
      ELSE value END))
    FROM json_each(growth_diary_revisions.sources_json))
  WHERE EXISTS (SELECT 1 FROM json_each(growth_diary_revisions.sources_json)
                WHERE json_extract(value, '$.sourceRef') IN ('topic:' || OLD.id));
  UPDATE growth_diaries
  SET ai_draft_json = json_set(ai_draft_json,
        '$.summaryText', '', '$.bullets', json('[]'), '$.uncertainties', json('[]'),
        '$.invalidated', json('true'),
        '$.invalidReason', '所依据的原始记录已被删除，AI 草稿摘录已自动清空。',
        '$.sourceRefs', json((SELECT json_group_array(json(CASE
            WHEN json_extract(value, '$.sourceRef') IN ('topic:' || OLD.id)
              THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
            ELSE value END))
          FROM json_each(growth_diaries.ai_draft_json, '$.sourceRefs'))))
  WHERE ai_draft_json IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(ai_draft_json, '$.sourceRefs')
                WHERE json_extract(value, '$.sourceRef') IN ('topic:' || OLD.id));
  UPDATE growth_diaries SET body_markdown = ''
  WHERE origin = 'ai_draft' AND status = 'draft_generated'
    AND id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'topic:' || OLD.id);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS derived_scrub_revisions_on_resources_delete
AFTER DELETE ON resources BEGIN
  UPDATE growth_diary_revisions
  SET sources_json = (
    SELECT json_group_array(json(CASE
      WHEN json_extract(value, '$.sourceRef') IN ('resource:' || OLD.id)
        THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
      ELSE value END))
    FROM json_each(growth_diary_revisions.sources_json))
  WHERE EXISTS (SELECT 1 FROM json_each(growth_diary_revisions.sources_json)
                WHERE json_extract(value, '$.sourceRef') IN ('resource:' || OLD.id));
  UPDATE growth_diaries
  SET ai_draft_json = json_set(ai_draft_json,
        '$.summaryText', '', '$.bullets', json('[]'), '$.uncertainties', json('[]'),
        '$.invalidated', json('true'),
        '$.invalidReason', '所依据的原始记录已被删除，AI 草稿摘录已自动清空。',
        '$.sourceRefs', json((SELECT json_group_array(json(CASE
            WHEN json_extract(value, '$.sourceRef') IN ('resource:' || OLD.id)
              THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
            ELSE value END))
          FROM json_each(growth_diaries.ai_draft_json, '$.sourceRefs'))))
  WHERE ai_draft_json IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(ai_draft_json, '$.sourceRefs')
                WHERE json_extract(value, '$.sourceRef') IN ('resource:' || OLD.id));
  UPDATE growth_diaries SET body_markdown = ''
  WHERE origin = 'ai_draft' AND status = 'draft_generated'
    AND id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'resource:' || OLD.id);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS derived_scrub_revisions_on_memories_delete
AFTER DELETE ON memories BEGIN
  UPDATE growth_diary_revisions
  SET sources_json = (
    SELECT json_group_array(json(CASE
      WHEN json_extract(value, '$.sourceRef') IN ('memory:' || OLD.id)
        THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
      ELSE value END))
    FROM json_each(growth_diary_revisions.sources_json))
  WHERE EXISTS (SELECT 1 FROM json_each(growth_diary_revisions.sources_json)
                WHERE json_extract(value, '$.sourceRef') IN ('memory:' || OLD.id));
  UPDATE growth_diaries
  SET ai_draft_json = json_set(ai_draft_json,
        '$.summaryText', '', '$.bullets', json('[]'), '$.uncertainties', json('[]'),
        '$.invalidated', json('true'),
        '$.invalidReason', '所依据的原始记录已被删除，AI 草稿摘录已自动清空。',
        '$.sourceRefs', json((SELECT json_group_array(json(CASE
            WHEN json_extract(value, '$.sourceRef') IN ('memory:' || OLD.id)
              THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
            ELSE value END))
          FROM json_each(growth_diaries.ai_draft_json, '$.sourceRefs'))))
  WHERE ai_draft_json IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(ai_draft_json, '$.sourceRefs')
                WHERE json_extract(value, '$.sourceRef') IN ('memory:' || OLD.id));
  UPDATE growth_diaries SET body_markdown = ''
  WHERE origin = 'ai_draft' AND status = 'draft_generated'
    AND id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'memory:' || OLD.id);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS derived_scrub_revisions_on_schedule_delete
AFTER DELETE ON schedule_blocks BEGIN
  UPDATE growth_diary_revisions
  SET sources_json = (
    SELECT json_group_array(json(CASE
      WHEN json_extract(value, '$.sourceRef') IN ('schedule:' || OLD.id)
        THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
      ELSE value END))
    FROM json_each(growth_diary_revisions.sources_json))
  WHERE EXISTS (SELECT 1 FROM json_each(growth_diary_revisions.sources_json)
                WHERE json_extract(value, '$.sourceRef') IN ('schedule:' || OLD.id));
  UPDATE growth_diaries
  SET ai_draft_json = json_set(ai_draft_json,
        '$.summaryText', '', '$.bullets', json('[]'), '$.uncertainties', json('[]'),
        '$.invalidated', json('true'),
        '$.invalidReason', '所依据的原始记录已被删除，AI 草稿摘录已自动清空。',
        '$.sourceRefs', json((SELECT json_group_array(json(CASE
            WHEN json_extract(value, '$.sourceRef') IN ('schedule:' || OLD.id)
              THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
            ELSE value END))
          FROM json_each(growth_diaries.ai_draft_json, '$.sourceRefs'))))
  WHERE ai_draft_json IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(ai_draft_json, '$.sourceRefs')
                WHERE json_extract(value, '$.sourceRef') IN ('schedule:' || OLD.id));
  UPDATE growth_diaries SET body_markdown = ''
  WHERE origin = 'ai_draft' AND status = 'draft_generated'
    AND id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'schedule:' || OLD.id);
END;
--> statement-breakpoint

CREATE TRIGGER IF NOT EXISTS derived_scrub_revisions_on_reviews_delete
AFTER DELETE ON stage_reviews BEGIN
  UPDATE growth_diary_revisions
  SET sources_json = (
    SELECT json_group_array(json(CASE
      WHEN json_extract(value, '$.sourceRef') IN ('review:' || OLD.id)
        THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
      ELSE value END))
    FROM json_each(growth_diary_revisions.sources_json))
  WHERE EXISTS (SELECT 1 FROM json_each(growth_diary_revisions.sources_json)
                WHERE json_extract(value, '$.sourceRef') IN ('review:' || OLD.id));
  UPDATE growth_diaries
  SET ai_draft_json = json_set(ai_draft_json,
        '$.summaryText', '', '$.bullets', json('[]'), '$.uncertainties', json('[]'),
        '$.invalidated', json('true'),
        '$.invalidReason', '所依据的原始记录已被删除，AI 草稿摘录已自动清空。',
        '$.sourceRefs', json((SELECT json_group_array(json(CASE
            WHEN json_extract(value, '$.sourceRef') IN ('review:' || OLD.id)
              THEN json_set(value, '$.excerptSnapshot', NULL, '$.title', '原始来源已删除', '$.href', NULL, '$.sourceStatus', 'deleted')
            ELSE value END))
          FROM json_each(growth_diaries.ai_draft_json, '$.sourceRefs'))))
  WHERE ai_draft_json IS NOT NULL
    AND EXISTS (SELECT 1 FROM json_each(ai_draft_json, '$.sourceRefs')
                WHERE json_extract(value, '$.sourceRef') IN ('review:' || OLD.id));
  UPDATE growth_diaries SET body_markdown = ''
  WHERE origin = 'ai_draft' AND status = 'draft_generated'
    AND id IN (SELECT diary_id FROM growth_diary_sources WHERE source_ref = 'review:' || OLD.id);
END;
--> statement-breakpoint

-- ==================== 2. 正文被清空时同步摘除 FTS 索引行 ====================
--
-- 0029 只有 AFTER DELETE 的 FTS 清理；如果上面把未确认草稿正文清空，
-- 索引里那一行会残留并可被检索到（= 已删内容仍可被搜出来）。
-- 这里只在「正文从非空变成空」时摘除索引行，应用侧 rebuildFtsIndex() 会按新内容重建。

CREATE TRIGGER IF NOT EXISTS fts_drop_on_diary_body_cleared
AFTER UPDATE OF body_markdown ON growth_diaries
WHEN length(trim(NEW.body_markdown)) = 0 AND length(trim(OLD.body_markdown)) > 0
BEGIN
  DELETE FROM search_fts_index WHERE doc_key = 'diary:' || NEW.id;
  DELETE FROM search_fts_docs WHERE doc_key = 'diary:' || NEW.id;
END;
