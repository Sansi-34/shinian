-- 经验沉淀：持久化 AI 整理草案 + 验证状态 + 实践的日程来源
--
-- 既有实现里 AI 整理的草案是**瞬时**的（接口直接返回，用户确认后 POST /api/experiences）。
-- 本轮把它落库，才能支持：修改后接受、部分接受、拒绝、防重复确认、事后追溯。

-- 1) 经验的验证状态。用户确认保存 ≠ 客观已验证。
--    unverified = 尚未验证的假设/主观感悟；user_confirmed = 用户认可保存；
--    disputed = 用户后来认为不成立。**不存在 "verified" 自动值**。
ALTER TABLE experience_notes ADD COLUMN verification_status TEXT NOT NULL DEFAULT 'unverified';
--> statement-breakpoint

-- 2) 实践可以来自某次日程（"从日程主动记录实践"）。日程被删除后保留不可读 ID，
--    与 attempts.source_* 的处理方式一致，不设外键。
ALTER TABLE attempts ADD COLUMN schedule_id TEXT;
--> statement-breakpoint

-- 3) 持久化的经验整理草案。
CREATE TABLE experience_drafts (
  id TEXT PRIMARY KEY NOT NULL,
  -- 来源类型：来自一次真实实践，或用户主动发起的手动整理。
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('attempt', 'manual')),
  origin_attempt_id TEXT,
  context_capture_id TEXT,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  conditions_text TEXT,
  limitations_text TEXT,
  -- AI 是"观察"还是"推断"；手动草案为空。
  model_basis TEXT CHECK (model_basis IN ('observation', 'inference')),
  -- 记录中的事实 与 AI 推断分开存，避免推断被当成事实。
  facts_json TEXT,
  inferences_json TEXT,
  open_questions_json TEXT,
  -- 引用来源的 key 快照，确认时用于校验与生成依据。
  source_keys_json TEXT NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'unverified'
    CHECK (verification_status IN ('unverified', 'user_confirmed', 'disputed')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected')),
  accepted_experience_id TEXT,
  accepted_experience_revision INTEGER,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX experience_drafts_status ON experience_drafts(status, updated_at DESC, id DESC);
--> statement-breakpoint
CREATE INDEX experience_drafts_attempt ON experience_drafts(origin_attempt_id);
