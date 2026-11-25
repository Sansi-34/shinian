CREATE TABLE memories (
  id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('preference','interest','goal','decision','progress','experience','conclusion')),
  content TEXT NOT NULL,
  source_ref TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX memories_source ON memories(source_ref);
CREATE INDEX memories_enabled_updated ON memories(enabled, updated_at DESC, id DESC);

CREATE TABLE knowledge_relations (
  id TEXT PRIMARY KEY NOT NULL,
  source_ref TEXT NOT NULL,
  target_ref TEXT NOT NULL,
  relation_type TEXT NOT NULL CHECK (relation_type IN ('related','supports','contradicts','depends_on')),
  origin TEXT NOT NULL CHECK (origin IN ('user','ai')),
  basis TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','confirmed','rejected')),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  CHECK (source_ref <> target_ref)
);
CREATE UNIQUE INDEX knowledge_relations_pair ON knowledge_relations(source_ref, target_ref, relation_type)
  WHERE status IN ('pending','confirmed');
CREATE INDEX knowledge_relations_target ON knowledge_relations(target_ref, status, created_at DESC);
CREATE INDEX knowledge_relations_source ON knowledge_relations(source_ref, status, created_at DESC);

CREATE TRIGGER cleanup_workspace_sources_captures AFTER DELETE ON captures BEGIN
  DELETE FROM memories WHERE source_ref = CASE WHEN OLD.kind = 'experience' THEN 'experience:' ELSE 'capture:' END || OLD.id;
  DELETE FROM knowledge_relations WHERE source_ref = CASE WHEN OLD.kind = 'experience' THEN 'experience:' ELSE 'capture:' END || OLD.id OR target_ref = CASE WHEN OLD.kind = 'experience' THEN 'experience:' ELSE 'capture:' END || OLD.id;
END;

CREATE TRIGGER cleanup_workspace_sources_attempts AFTER DELETE ON attempts BEGIN
  DELETE FROM memories WHERE source_ref = 'attempt:' || OLD.id;
  DELETE FROM knowledge_relations WHERE source_ref = 'attempt:' || OLD.id OR target_ref = 'attempt:' || OLD.id;
END;

CREATE TRIGGER cleanup_workspace_sources_topics AFTER DELETE ON topics BEGIN
  DELETE FROM memories WHERE source_ref = 'topic:' || OLD.id;
  DELETE FROM knowledge_relations WHERE source_ref = 'topic:' || OLD.id OR target_ref = 'topic:' || OLD.id;
END;

CREATE TRIGGER cleanup_workspace_sources_plans AFTER DELETE ON plans BEGIN
  DELETE FROM memories WHERE source_ref = 'plan:' || OLD.id;
  DELETE FROM knowledge_relations WHERE source_ref = 'plan:' || OLD.id OR target_ref = 'plan:' || OLD.id;
END;

CREATE VIEW workspace_node_topics AS
  SELECT 'topic:' || id AS ref, id AS topic_id FROM topics
  UNION SELECT (CASE WHEN member_kind = 'experience' THEN 'experience:' ELSE 'capture:' END) || capture_id, topic_id FROM topic_members
  UNION SELECT 'attempt:' || a.id, m.topic_id FROM attempts a JOIN topic_members m ON m.capture_id = a.capture_id WHERE m.member_kind = 'thought'
  UNION SELECT 'attempt:' || id, topic_id FROM attempts WHERE topic_id IS NOT NULL
  UNION SELECT 'plan:' || id, topic_id FROM plans WHERE topic_id IS NOT NULL
  UNION SELECT 'attempt:' || a.id, p.topic_id FROM attempts a JOIN plans p ON a.plan_id = p.id WHERE p.topic_id IS NOT NULL;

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
