-- rebuild: attempts.capture_id becomes nullable; the runner checks every foreign key before commit.
CREATE TABLE attempts_new (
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
  FOREIGN KEY (plan_id, plan_revision) REFERENCES plan_versions(plan_id, revision) ON DELETE SET NULL
);
INSERT INTO attempts_new (
  id, capture_id, step, state, result_text, outcome, source_url, observed_at, revision, created_at, updated_at,
  origin, action_description, estimated_minutes, source_review_id, source_experience_index, source_attempt_id,
  source_attempt_revision, source_research_id, source_research_experiment_index, research_suggested_json,
  research_source_ids_json
)
SELECT id, capture_id, step, state, result_text, outcome, source_url, observed_at, revision, created_at, updated_at,
  origin, action_description, estimated_minutes, source_review_id, source_experience_index, source_attempt_id,
  source_attempt_revision, source_research_id, source_research_experiment_index, research_suggested_json,
  research_source_ids_json FROM attempts;
DROP TABLE attempts;
ALTER TABLE attempts_new RENAME TO attempts;
CREATE INDEX attempts_origin_created_idx ON attempts(origin, created_at DESC);
CREATE INDEX attempts_source_review_idx ON attempts(source_review_id);
CREATE INDEX attempts_source_research_idx ON attempts(source_research_id);
CREATE UNIQUE INDEX attempts_research_experiment_unique ON attempts(source_research_id, source_research_experiment_index)
  WHERE source_research_id IS NOT NULL;
CREATE INDEX attempts_capture_idx ON attempts(capture_id, created_at DESC);
CREATE INDEX attempts_topic_idx ON attempts(topic_id, created_at DESC);
CREATE INDEX attempts_plan_idx ON attempts(plan_id, plan_step_id);
