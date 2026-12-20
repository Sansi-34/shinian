import { sqlite } from '../db/db';
import { VISIBLE_DIARY_BODY } from '../db/diaryProjection';

export function getWorkspaceExportRows() {
  const plans = sqlite.prepare(`SELECT id, topic_id AS topicId, status, revision, created_at AS createdAt,
    updated_at AS updatedAt FROM plans ORDER BY created_at, id`).all();
  const planVersions = sqlite.prepare(`SELECT plan_id AS planId, revision, topic_id AS topicId,
    status, created_at AS createdAt, content_json AS contentJson FROM plan_versions ORDER BY plan_id, revision`)
    .all() as ({ contentJson: string } & Record<string, unknown>)[];
  const knowledgeRelations = sqlite.prepare(`SELECT id, source_ref AS sourceRef, target_ref AS targetRef,
    relation_type AS type, origin, basis, status, revision, created_at AS createdAt, updated_at AS updatedAt
    FROM knowledge_relations WHERE status = 'confirmed' ORDER BY created_at, id`).all();
  const memories = sqlite.prepare(`SELECT id, kind, content, source_ref AS sourceRef, enabled, revision,
    created_at AS createdAt, updated_at AS updatedAt FROM memories ORDER BY created_at, id`)
    .all() as ({ enabled: number } & Record<string, unknown>)[];
  // DESKTOP-003A：会话属于用户自己的数据，导出必须带上（否则「导出我的全部数据」是假的）。
  const conversations = sqlite.prepare(`SELECT id, title, title_source AS titleSource, status,
    topic_id AS topicId, partner_mode AS partnerMode, model_id AS modelId, message_count AS messageCount,
    last_message_at AS lastMessageAt, created_at AS createdAt, updated_at AS updatedAt
    FROM conversations ORDER BY created_at, id`).all();
  const conversationMessages = sqlite.prepare(`SELECT id, conversation_id AS conversationId, seq, role, content,
    status, intent, partner_mode AS partnerMode, memory_derived AS memoryDerived,
    sent_refs_json AS sentRefsJson, cited_refs_json AS citedRefsJson,
    model_id AS modelId, prompt_version AS promptVersion, degraded, error_code AS errorCode,
    created_at AS createdAt, updated_at AS updatedAt
    FROM conversation_messages ORDER BY conversation_id, seq`)
    .all() as Array<{ sentRefsJson: string | null; citedRefsJson: string | null } & Record<string, unknown>>;
  // GROWTH-DIARY-001：用户确认与手写的成长日记属于核心个人资产，导出须包含（排除未采纳纯 AI 草稿与已删来源摘录）。
  const hasDiaryTable = Boolean(
    sqlite.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'growth_diaries'`).get(),
  );
  const growthDiaries = hasDiaryTable
    ? sqlite.prepare(`SELECT id, scope_type AS scopeType, period_key AS dateKey, timezone, topic_id AS topicId,
        status, origin, ${VISIBLE_DIARY_BODY} AS bodyMarkdown, user_reflection AS userReflection,
        synced_capture_id AS syncedCaptureId, has_stale_sources AS hasStaleSources,
        revision, confirmed_at AS confirmedAt, created_at AS createdAt, updated_at AS updatedAt
        FROM growth_diaries
        WHERE status != 'dismissed'
        ORDER BY period_key, id`).all() as Array<{ hasStaleSources: number } & Record<string, unknown>>
    : [];
  const growthDiarySources = hasDiaryTable
    ? sqlite.prepare(`SELECT id, diary_id AS diaryId, source_ref AS sourceRef, source_revision AS sourceRevision,
        epistemic_kind AS epistemicKind,
        CASE WHEN source_status = 'deleted' THEN NULL ELSE excerpt_snapshot END AS excerptSnapshot,
        source_status AS sourceStatus, created_at AS createdAt, updated_at AS updatedAt
        FROM growth_diary_sources ORDER BY diary_id, created_at, id`).all()
    : [];
  const growthDiaryRevisions = hasDiaryTable
    ? sqlite.prepare(`SELECT id, diary_id AS diaryId, revision, origin, body_markdown AS bodyMarkdown,
        user_reflection AS userReflection, note, confirmed_at AS confirmedAt
        FROM growth_diary_revisions ORDER BY diary_id, revision`).all()
    : [];
  const parseRefs = (raw: string | null, fallback: string[]) => {
    if (!raw) return fallback;
    try {
      return JSON.parse(raw) as string[];
    } catch {
      return fallback;
    }
  };
  return {
    plans, planVersions: planVersions.map(({ contentJson, ...row }) => ({ ...row, content: JSON.parse(contentJson) })),
    knowledgeRelations, memories: memories.map((row) => ({ ...row, enabled: row.enabled === 1 })),
    conversations,
    conversationMessages: conversationMessages.map(({ sentRefsJson, citedRefsJson, ...row }) => ({
      ...row, sentRefs: parseRefs(sentRefsJson, []), citedRefs: parseRefs(citedRefsJson, []),
    })),
    growthDiaries: growthDiaries.map((row) => ({ ...row, hasStaleSources: row.hasStaleSources === 1 })),
    growthDiarySources,
    growthDiaryRevisions,
  };
}
