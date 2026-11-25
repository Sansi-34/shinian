-- 草案来源快照：AI 提出规划建议时实际依据了哪些真实记录。
-- 只存服务端生成的 Reference 快照，用于事后追溯“这条建议是根据什么提的”。
ALTER TABLE plan_drafts ADD COLUMN sources_json TEXT;
--> statement-breakpoint

-- 步骤的用户决定：完成 / 跳过 / 重开。
-- 步骤正文仍在 plan_versions.content_json 内（版本快照模型），本表只记录用户对
-- 某个步骤的明确决定，不复制标题、描述等正文，因此不构成第二套真相来源。
-- 键为 (plan_id, step_id)：步骤 ID 在修订间稳定沿用，改计划不会清空已完成标记。
CREATE TABLE plan_step_decisions (
  id TEXT PRIMARY KEY NOT NULL,
  plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE CASCADE,
  step_id TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('done', 'skipped', 'reopened')),
  -- 做出该决定时计划的修订号，仅用于追溯。
  decided_revision INTEGER NOT NULL,
  -- 可选关联的真实实践记录；实践被删除后保留不可读 ID（与 attempts.source_* 一致）。
  attempt_id TEXT,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX plan_step_decisions_step ON plan_step_decisions(plan_id, step_id);
--> statement-breakpoint
CREATE INDEX plan_step_decisions_attempt ON plan_step_decisions(attempt_id);
