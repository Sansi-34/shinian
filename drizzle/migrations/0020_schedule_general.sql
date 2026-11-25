-- rebuild: true
-- 把 schedule_blocks 从"某个尝试的排期"扩展为通用日程，保留既有语义不变。
--
-- 1) attempt_id 改为可空：课程/考试/会议/个人安排/休息本来就不属于任何实践。
-- 2) 新增标题、分类、全天、地点、来源、计划关联、重复规则、保护标记。
-- 3) 已有行 category 取默认 practice、protected=0、source=manual、recurrence_json=NULL，
--    行为与迁移前完全一致（单次日程、参与冲突检测、随 Attempt 级联删除）。
-- 4) SQLite 无法直接放宽 NOT NULL，因此按标准流程重建表；无表引用 schedule_blocks，无需关闭外键。
CREATE TABLE schedule_blocks_new (
  id TEXT PRIMARY KEY NOT NULL,
  -- 可空：为空表示与任何实践无关的独立日程（课程、考试、会议等）。
  attempt_id TEXT REFERENCES attempts(id) ON DELETE CASCADE,
  title TEXT,
  description TEXT,
  category TEXT NOT NULL DEFAULT 'practice'
    CHECK (category IN ('course', 'exam', 'meeting', 'personal', 'study', 'practice', 'rest', 'other')),
  all_day INTEGER NOT NULL DEFAULT 0 CHECK (all_day IN (0, 1)),
  location TEXT,
  -- 来源：手动 / 由 AI 建议确认后写入 / 导入。
  source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'ai_proposal', 'import')),
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  plan_id TEXT REFERENCES plans(id) ON DELETE SET NULL,
  plan_step_id TEXT,
  -- 受保护：课程、考试等不允许 AI 建议移动；人工仍可改。
  protected INTEGER NOT NULL DEFAULT 0 CHECK (protected IN (0, 1)),
  -- 重复规则（JSON）：{"freq":"weekly"|"daily","interval":n,"byWeekday":[1..7],"until":ms}
  -- NULL 表示单次日程。starts_at/ends_at 表示第一（本次）发生时间。
  recurrence_json TEXT,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  timezone TEXT NOT NULL,
  note TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  cancelled_at INTEGER
);
--> statement-breakpoint
INSERT INTO schedule_blocks_new (
  id, attempt_id, title, description, category, all_day, location, source,
  topic_id, plan_id, plan_step_id, protected, recurrence_json,
  starts_at, ends_at, timezone, note, status, revision, created_at, updated_at, cancelled_at
)
SELECT
  id, attempt_id, NULL, NULL, 'practice', 0, NULL, 'manual',
  NULL, NULL, NULL, 0, NULL,
  starts_at, ends_at, timezone, note, status, revision, created_at, updated_at, cancelled_at
FROM schedule_blocks;
--> statement-breakpoint
DROP TABLE schedule_blocks;
--> statement-breakpoint
ALTER TABLE schedule_blocks_new RENAME TO schedule_blocks;
--> statement-breakpoint
CREATE INDEX schedule_blocks_status_range_idx ON schedule_blocks(status, starts_at, ends_at);
--> statement-breakpoint
CREATE INDEX schedule_blocks_attempt_start_idx ON schedule_blocks(attempt_id, starts_at);
--> statement-breakpoint
CREATE INDEX schedule_blocks_starts_idx ON schedule_blocks(starts_at);
--> statement-breakpoint
CREATE INDEX schedule_blocks_plan_idx ON schedule_blocks(plan_id, plan_step_id);
--> statement-breakpoint
CREATE INDEX schedule_blocks_category_idx ON schedule_blocks(category, starts_at);
--> statement-breakpoint

-- 重复日程的"某一次"例外：取消某次、把某次挪到别的时间。
-- 只记录差异，不物化每一次发生，避免一个学期每周课程炸出几十行。
CREATE TABLE schedule_occurrence_exceptions (
  id TEXT PRIMARY KEY NOT NULL,
  block_id TEXT NOT NULL REFERENCES schedule_blocks(id) ON DELETE CASCADE,
  -- 该次发生原本的开始时间（UTC ms），作为这一次的稳定标识。
  occurrence_start_at INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('cancelled', 'moved')),
  override_starts_at INTEGER,
  override_ends_at INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX schedule_occurrence_exceptions_occurrence
  ON schedule_occurrence_exceptions(block_id, occurrence_start_at);
