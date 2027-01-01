/**
 * SHINIAN-ARCH-001D · 念头删除的**唯一**领域用例。
 *
 * 为什么必须收敛：删除"一个念头"实际上牵动 10 类关联数据。此前有三份实现，
 * 各自漏掉不同的项：
 *
 *  | 入口 | 漏掉了什么 |
 *  | --- | --- |
 *  | `app.ts`（HTTP DELETE /api/captures/:id） | 统计最全，但**没有**统一返回结构 |
 *  | `mcpServerService.ts`（Agent 物理删除） | 有级联，但**没有**统计，无法审计"删了多少" |
 *  | `syncEngineService.ts`（同步应用） | 只 DELETE 本体，依赖远端已级联 |
 *
 * 于是「同一个操作」在两个入口产生不同的库状态与不同的审计信息。
 * 本模块提供唯一实现，两个入口都调用它；**差异只保留在认证与授权层**
 * （谁有权删、是否需要 confirm），业务不变量与事务在这里。
 *
 * 依赖边界：只依赖 db 与各领域的"清理"函数（单向向下），不反向依赖任何路由或服务入口。
 */

import { sqlite } from '../../../db/db';
import { invalidateGenerationContextsForDeletedAttempts } from '../../aiExperience';
import {
  invalidateExperienceSourcesForDeletedAttempts,
  invalidateExperienceSourcesForDeletedCapture,
  clearExperienceAttemptContexts,
} from '../../experienceService';
import { cleanupTopicsForDeletedCapture } from '../../topicService';
import { deleteSchedulesForAttemptIds } from '../../scheduleService';
import { getCaptureResearchCount } from '../../researchService';
import {
  invalidateAskSourcesForDeletedAttempts,
  invalidateAskSourcesForDeletedCapture,
} from '../../askData';
import {
  invalidateStageReviewSourcesForDeletedAttempts,
  invalidateStageReviewSourcesForDeletedCapture,
} from '../../reviewData';

/** 删除结果的完整统计（**每个入口都必须能拿到**，用于审计与回执）。 */
export interface DeleteCaptureResult {
  readonly ok: true;
  readonly deletedCaptureId: string;
  readonly kind: string;
  readonly deletedAttempts: number;
  readonly deletedReferences: number;
  readonly deletedGenerations: number;
  readonly deletedSchedules: number;
  readonly deletedLinks: number;
  readonly deletedResearch: number;
  readonly deletedTopicMembers: number;
  readonly clearedTopicNext: number;
}

export type DeleteCaptureOutcome =
  | DeleteCaptureResult
  | { readonly ok: false; readonly code: 'capture_not_found'; readonly message: string };

/**
 * 删除一个念头（及其全部关联数据），**单一事务**内完成。
 *
 * 顺序即契约（顺序错了会留下隐私残留或孤儿行）：
 *  1. 上下文失效（派生 AI 上下文不得再引用即将消失的数据）
 *  2. 回顾/提问/经验的**来源快照清洗**（这是"删除后不留隐私"的关键）
 *  3. 经验上下文清理（仅经验类念头）
 *  4. 主题引用清理（主题保留，只清成员与固定下一步）
 *  5. 链接、日程、尝试引用、尝试本体
 *  6. AI 生成记录
 *  7. 最后才删念头本体
 *
 * 刻意**不**在这里做：身份认证、授权判定、`confirm` 校验、审计写入、同步通知。
 * 那些是入口的职责（不同入口不同规矩），不属于领域不变量。
 */
export function deleteCapture(params: {
  readonly captureId: string;
  /** 预取的类型（入口通常已经查过，避免重复查询）；不传则内部读取。 */
  readonly kind?: string;
}): DeleteCaptureOutcome {
  const captureId = params.captureId;
  const row = sqlite
    .prepare('SELECT id, kind FROM captures WHERE id = ? LIMIT 1')
    .get(captureId) as { id: string; kind: string } | undefined;
  if (!row) {
    return { ok: false, code: 'capture_not_found', message: `未找到 ID 为 ${captureId} 的念头。` };
  }
  const kind = params.kind ?? row.kind;

  const attemptIds = (
    sqlite.prepare('SELECT id FROM attempts WHERE capture_id = ?').all(captureId) as Array<{ id: string }>
  ).map((item) => item.id);

  const researchCount = countResearchForCapture(captureId);

  let deletedReferences = 0;
  let deletedGenerations = 0;
  let deletedSchedules = 0;
  let deletedLinks = 0;
  let deletedTopicMembers = 0;
  let clearedTopicNext = 0;

  const tx = sqlite.transaction(() => {
    // 1. 上下文与派生数据失效
    invalidateGenerationContextsForDeletedAttempts(attemptIds);
    invalidateStageReviewSourcesForDeletedAttempts(attemptIds);
    invalidateAskSourcesForDeletedAttempts(attemptIds);
    invalidateAskSourcesForDeletedCapture(captureId);

    // 2. 经验来源快照清洗（先清洗派生正文，再删来源本身）
    invalidateExperienceSourcesForDeletedAttempts(attemptIds);
    invalidateExperienceSourcesForDeletedCapture(captureId);

    // 3. 经验上下文
    if (kind === 'experience') {
      clearExperienceAttemptContexts(captureId);
    }

    // 4. 主题引用（主题本身保留）
    const topicCleanup = cleanupTopicsForDeletedCapture(captureId);
    deletedTopicMembers = topicCleanup.deletedTopicMembers;
    clearedTopicNext = topicCleanup.clearedTopicNext;

    // 5. 链接 / 日程 / 尝试
    deletedLinks = sqlite
      .prepare('DELETE FROM capture_links WHERE from_capture_id = ? OR to_capture_id = ?')
      .run(captureId, captureId).changes;
    if (attemptIds.length > 0) {
      deletedSchedules = deleteSchedulesForAttemptIds(attemptIds);
      const placeholders = attemptIds.map(() => '?').join(',');
      deletedReferences = sqlite
        .prepare(
          `DELETE FROM attempt_references WHERE from_attempt_id IN (${placeholders}) OR to_attempt_id IN (${placeholders})`,
        )
        .run(...attemptIds, ...attemptIds).changes;
      sqlite.prepare('DELETE FROM attempts WHERE capture_id = ?').run(captureId);
    }

    // 6. AI 生成记录
    deletedGenerations = sqlite
      .prepare('DELETE FROM ai_generations WHERE capture_id = ?')
      .run(captureId).changes;

    invalidateStageReviewSourcesForDeletedCapture(captureId);

    // 7. 最后删本体（触发器依赖它存在，顺序不可提前）
    sqlite.prepare('DELETE FROM captures WHERE id = ?').run(captureId);
  });
  tx();

  return {
    ok: true,
    deletedCaptureId: captureId,
    kind,
    deletedAttempts: attemptIds.length,
    deletedReferences,
    deletedGenerations,
    deletedSchedules,
    deletedLinks,
    deletedResearch: researchCount,
    deletedTopicMembers,
    clearedTopicNext,
  };
}

/** 研究记录计数（删除前取值，与既有预览口径一致）。 */
function countResearchForCapture(captureId: string): number {
  try {
    return getCaptureResearchCount(captureId).total;
  } catch {
    return 0;
  }
}

/** FTS 与同步索引的重建/通知留给入口决定（Web 立即重建，Agent 走 notifySyncChange）。 */
export function captureDeleteAffectsSearch(): true {
  return true;
}
