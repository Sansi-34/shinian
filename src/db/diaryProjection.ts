// 旧版本可能把纯 AI 草稿放进 body_markdown。搜索、索引和导出只展示用户认可的正文和手写反思。
export const GENERATED_DIARY = "(origin = 'ai_draft' AND status = 'draft_generated')";
export const VISIBLE_DIARY_BODY = `CASE WHEN ${GENERATED_DIARY} THEN '' ELSE body_markdown END`;
export const VISIBLE_DIARY = `status != 'dismissed' AND (
  length(trim(${VISIBLE_DIARY_BODY})) > 0 OR length(trim(user_reflection)) > 0
)`;
