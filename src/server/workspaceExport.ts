import { sqlite } from '../db/db';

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
  return {
    plans, planVersions: planVersions.map(({ contentJson, ...row }) => ({ ...row, content: JSON.parse(contentJson) })),
    knowledgeRelations, memories: memories.map((row) => ({ ...row, enabled: row.enabled === 1 })),
  };
}
