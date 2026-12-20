-- rebuild: true
-- SC-04b. A synced attempt may refer to a plan version only present on another device.
-- Keep all columns, rowids and other foreign keys. The migration runner disables FK
-- actions outside BEGIN IMMEDIATE and checks foreign_key_check before committing.
-- Dependent DDL below is copied from sqlite_schema at 0033 in creation order.
-- g-attempt-migration.test.ts compares it against a replay of the original migrations.
DROP VIEW workspace_knowledge_relations;
DROP VIEW workspace_node_topics;
--> statement-breakpoint
CREATE TABLE attempts_0034 (
  id TEXT PRIMARY KEY NOT NULL,
  capture_id TEXT REFERENCES captures(id) ON DELETE CASCADE,
  step TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'todo',
  result_text TEXT,
  outcome TEXT,
  source_url TEXT,
  observed_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)),
  updated_at INTEGER NOT NULL DEFAULT (cast((julianday('now') - 2440587.5)*86400000 as integer)),
  origin TEXT NOT NULL DEFAULT 'manual',
  action_description TEXT,
  estimated_minutes INTEGER,
  source_review_id TEXT,
  source_experience_index INTEGER,
  source_attempt_id TEXT,
  source_attempt_revision INTEGER,
  source_research_id TEXT,
  source_research_experiment_index INTEGER,
  research_suggested_json TEXT,
  research_source_ids_json TEXT,
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  plan_id TEXT,
  plan_revision INTEGER,
  plan_step_id TEXT,
  problems TEXT,
  open_questions TEXT,
  follow_up TEXT,
  evidence_json TEXT,
  schedule_id TEXT
);
--> statement-breakpoint
INSERT INTO attempts_0034 (
  rowid, id, capture_id, step, state, result_text, outcome, source_url, observed_at, revision,
  created_at, updated_at, origin, action_description, estimated_minutes, source_review_id,
  source_experience_index, source_attempt_id, source_attempt_revision, source_research_id,
  source_research_experiment_index, research_suggested_json, research_source_ids_json,
  topic_id, plan_id, plan_revision, plan_step_id, problems, open_questions, follow_up,
  evidence_json, schedule_id
) SELECT
  rowid, id, capture_id, step, state, result_text, outcome, source_url, observed_at, revision,
  created_at, updated_at, origin, action_description, estimated_minutes, source_review_id,
  source_experience_index, source_attempt_id, source_attempt_revision, source_research_id,
  source_research_experiment_index, research_suggested_json, research_source_ids_json,
  topic_id, plan_id, plan_revision, plan_step_id, problems, open_questions, follow_up,
  evidence_json, schedule_id
FROM attempts;
--> statement-breakpoint
DROP TABLE attempts;
ALTER TABLE attempts_0034 RENAME TO attempts;
--> statement-breakpoint
CREATE INDEX attempts_origin_created_idx ON attempts(origin, created_at DESC);
--> statement-breakpoint
CREATE INDEX attempts_source_review_idx ON attempts(source_review_id);
--> statement-breakpoint
CREATE INDEX attempts_source_research_idx ON attempts(source_research_id);
--> statement-breakpoint
CREATE UNIQUE INDEX attempts_research_experiment_unique ON attempts(source_research_id, source_research_experiment_index)
  WHERE source_research_id IS NOT NULL;
--> statement-breakpoint
CREATE INDEX attempts_capture_idx ON attempts(capture_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX attempts_topic_idx ON attempts(topic_id, created_at DESC);
--> statement-breakpoint
CREATE INDEX attempts_plan_idx ON attempts(plan_id, plan_step_id);
--> statement-breakpoint
CREATE VIEW workspace_node_topics AS
  SELECT 'topic:' || id AS ref, id AS topic_id FROM topics
  UNION SELECT (CASE WHEN member_kind = 'experience' THEN 'experience:' ELSE 'capture:' END) || capture_id, topic_id FROM topic_members
  UNION SELECT 'attempt:' || a.id, m.topic_id FROM attempts a JOIN topic_members m ON m.capture_id = a.capture_id WHERE m.member_kind = 'thought'
  UNION SELECT 'attempt:' || id, topic_id FROM attempts WHERE topic_id IS NOT NULL
  UNION SELECT 'plan:' || id, topic_id FROM plans WHERE topic_id IS NOT NULL
  UNION SELECT 'attempt:' || a.id, p.topic_id FROM attempts a JOIN plans p ON a.plan_id = p.id WHERE p.topic_id IS NOT NULL;
--> statement-breakpoint
CREATE VIEW workspace_knowledge_relations AS
  SELECT id, source_ref, target_ref, relation_type, origin, basis, status, revision, created_at, updated_at
  FROM knowledge_relations
  UNION ALL
  SELECT 'capture_link:' || l.id,
    (CASE WHEN a.kind = 'experience' THEN 'experience:' ELSE 'capture:' END) || a.id,
    (CASE WHEN b.kind = 'experience' THEN 'experience:' ELSE 'capture:' END) || b.id,
    'related', 'user', COALESCE(NULLIF(l.note, ''), '用户建立的原始关联'),
    'confirmed', l.revision, l.created_at, l.updated_at
  FROM capture_links l JOIN captures a ON a.id = l.from_capture_id JOIN captures b ON b.id = l.to_capture_id
  UNION ALL
  SELECT 'attempt_reference:' || r.id, 'attempt:' || r.from_attempt_id, 'attempt:' || r.to_attempt_id,
    'references', 'user', COALESCE(NULLIF(r.note, ''), '用户建立的实践引用'), 'confirmed',
    r.revision, r.created_at, r.created_at FROM attempt_references r
  UNION ALL
  SELECT 'topic_member:' || id, 'topic:' || topic_id,
    (CASE WHEN member_kind = 'experience' THEN 'experience:' ELSE 'capture:' END) || capture_id,
    'contains', 'system', '主题成员记录', 'confirmed', 1, created_at, created_at FROM topic_members
  UNION ALL
  SELECT 'capture_attempt:' || a.id,
    (CASE WHEN c.kind = 'experience' THEN 'experience:' ELSE 'capture:' END) || c.id, 'attempt:' || a.id,
    'contains', 'system', '实践的念头来源', 'confirmed', 1, a.created_at, a.created_at
    FROM attempts a JOIN captures c ON c.id = a.capture_id
  UNION ALL
  SELECT 'topic_attempt:' || id, 'topic:' || topic_id, 'attempt:' || id,
    'contains', 'system', '实践指定的主题', 'confirmed', 1, created_at, created_at
    FROM attempts WHERE topic_id IS NOT NULL
  UNION ALL
  SELECT 'topic_plan:' || id, 'topic:' || topic_id, 'plan:' || id,
    'contains', 'system', '计划指定的主题', 'confirmed', revision, created_at, updated_at FROM plans WHERE topic_id IS NOT NULL
  UNION ALL
  SELECT 'plan_attempt:' || id, 'plan:' || plan_id, 'attempt:' || id,
    'contains', 'system', '实践对应的计划步骤 ' || plan_step_id, 'confirmed', 1, created_at, created_at
    FROM attempts WHERE plan_id IS NOT NULL
  UNION ALL
  SELECT 'experience_source:' || s.id, 'experience:' || s.experience_id,
    CASE WHEN a.id IS NOT NULL THEN 'attempt:' || a.id
      WHEN c.kind = 'experience' THEN 'experience:' || c.id ELSE 'capture:' || c.id END,
    'evidence', 'system', '经验保存时选定的依据', 'confirmed', 1, s.created_at, s.updated_at
    FROM experience_sources s
    LEFT JOIN captures c ON s.source_type = 'capture' AND c.id = s.source_id
    LEFT JOIN attempts a ON s.source_type = 'attempt' AND a.id = s.source_id
    WHERE s.deleted = 0 AND (a.id IS NOT NULL OR c.id IS NOT NULL);
--> statement-breakpoint
CREATE TRIGGER cleanup_workspace_sources_attempts AFTER DELETE ON attempts BEGIN
  DELETE FROM memories WHERE source_ref = 'attempt:' || OLD.id;
  DELETE FROM knowledge_relations WHERE source_ref = 'attempt:' || OLD.id OR target_ref = 'attempt:' || OLD.id;
  DELETE FROM memory_sources WHERE source_entity_type = 'attempt' AND source_entity_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER scrub_diary_sources_on_attempts_delete AFTER DELETE ON attempts BEGIN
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
CREATE TRIGGER fts_cleanup_on_attempts_delete AFTER DELETE ON attempts BEGIN
  DELETE FROM search_fts_index WHERE doc_key = 'attempt:' || OLD.id;
  DELETE FROM search_fts_docs WHERE doc_key = 'attempt:' || OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER sync_log_attempts_ins AFTER INSERT ON attempts
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('attempt', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER sync_log_attempts_upd AFTER UPDATE ON attempts
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('attempt', NEW.id, 'upsert', NEW.revision, NEW.updated_at);
END;
--> statement-breakpoint
CREATE TRIGGER sync_log_attempts_del AFTER DELETE ON attempts
WHEN COALESCE((SELECT active FROM sync_apply_guard WHERE id = 1), 0) = 0 BEGIN
  INSERT INTO sync_changelog (entity_type, entity_id, op, entity_revision, updated_at)
  VALUES ('attempt', OLD.id, 'delete', OLD.revision, CAST(strftime('%s','now') AS INTEGER) * 1000);
END;
--> statement-breakpoint
CREATE TRIGGER derived_scrub_revisions_on_attempts_delete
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
