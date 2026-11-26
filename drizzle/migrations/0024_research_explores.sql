-- 外部探索与研究（TASK-008B）。
--
-- 为什么不复用 research_runs：那张表是「围绕一个念头比较少量 GitHub 仓库」的流程，
-- capture_id / capture_revision / capture_text 都是 NOT NULL，强行塞入无 capture 的
-- 通用研究只会污染语义与既有查询。这里新建一张只服务探索流程的表，
-- 并沿用既有设计习惯：每次运行的结果与来源作为不可变快照存 JSON。
CREATE TABLE research_explores (
  id TEXT PRIMARY KEY NOT NULL,
  question TEXT NOT NULL,
  -- general | github | academic | personalized
  mode TEXT NOT NULL CHECK (mode IN ('general', 'github', 'academic', 'personalized')),
  -- pending | running | completed | partial | failed | cancelled
  status TEXT NOT NULL
    CHECK (status IN ('pending', 'running', 'completed', 'partial', 'failed', 'cancelled')),
  -- 是否使用个人上下文辅助（不影响发给外部检索的内容）
  use_personal_context INTEGER NOT NULL DEFAULT 0 CHECK (use_personal_context IN (0, 1)),
  topic_id TEXT REFERENCES topics(id) ON DELETE SET NULL,
  -- 本次实际使用的检索提供方与各自的成败
  providers_json TEXT NOT NULL DEFAULT '[]',
  -- 取得的外部来源快照（不可变）
  sources_json TEXT NOT NULL DEFAULT '[]',
  -- 结构化报告（含 evidenceRefs / applicability / limitations / uncertainty）
  report_json TEXT,
  -- 部分失败、超预算、取消原因等说明
  notes_json TEXT NOT NULL DEFAULT '[]',
  error_code TEXT,
  error_detail TEXT,
  budget_json TEXT NOT NULL DEFAULT '{}',
  usage_json TEXT,
  duration_ms INTEGER,
  operation_id TEXT,
  operation_fingerprint TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX research_explores_status ON research_explores(status, updated_at DESC, id DESC);
--> statement-breakpoint
CREATE UNIQUE INDEX research_explores_operation
  ON research_explores(operation_id) WHERE operation_id IS NOT NULL;
