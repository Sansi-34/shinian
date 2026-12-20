CREATE TABLE plans (
  id TEXT PRIMARY KEY NOT NULL,
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  revision INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','paused','completed','abandoned')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX plans_topic_updated ON plans(topic_id, updated_at DESC, id DESC);
CREATE INDEX plans_updated ON plans(updated_at DESC, id DESC);

CREATE TABLE plan_versions (
  plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  revision INTEGER NOT NULL,
  content_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active','paused','completed','abandoned')),
  topic_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (plan_id, revision)
);

CREATE TABLE plan_drafts (
  id TEXT PRIMARY KEY NOT NULL,
  target_plan_id TEXT REFERENCES plans(id) ON DELETE CASCADE,
  target_revision INTEGER,
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  content_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','deferred','accepted','rejected')),
  revision INTEGER NOT NULL,
  accepted_plan_id TEXT REFERENCES plans(id) ON DELETE CASCADE,
  accepted_plan_revision INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX plan_drafts_updated ON plan_drafts(updated_at DESC, id DESC);
CREATE INDEX plan_drafts_target ON plan_drafts(target_plan_id, target_revision);

CREATE TABLE ai_command_claims (
  operation_key TEXT PRIMARY KEY NOT NULL,
  request_fingerprint TEXT NOT NULL,
  lease_id TEXT NOT NULL,
  lease_until INTEGER NOT NULL
);
