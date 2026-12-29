/**
 * 场景 3a：主题 `next_attempt_id` 的同步保留（**当前失败**）。
 *
 * 产品语义：主题可以「钉住」下一步要做的尝试（`next_attempt_id`），这是用户显式选择。
 * 同步必须保留它，否则跨设备打开主题会丢失「下一步」。
 *
 * 当前实现的两个事实叠在一起就出事：
 *   1. `sanitizeForeignKeys`（`syncEngineService.ts:329-331`）在本地找不到该 attempt 时
 *      会把它**置为 null**；
 *   2. `UPSERT_ORDER` 里 `topic`(2) 排在 `attempt`(5) **之前**。
 *   ⇒ 同一批 push 里既有主题又有它钉住的尝试时，主题先落地、尝试还不存在，
 *     `next_attempt_id` 被清空，用户「钉住的下一步」在同步后消失。
 *
 * 修复方向（ARCH-001B）：按依赖拓扑排序（父先于子，attempt 先于 topic），
 * 或在子实体落地后对已落地的引用做一次回填。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { attemptRow, captureRow, closeHarness, insertDirect, rows, runInTenant, topicRow } from '../_harness.ts';

const { applyClientPush } = await import('../../../src/server/syncEngineService.ts');

const push = (changes: Parameters<typeof applyClientPush>[0]) => runInTenant(() => applyClientPush(changes));

after(closeHarness);

test('SC-03a 主题与它钉住的尝试在同一批 push 里时，next_attempt_id 必须保留', () => {
  const topicId = 'topic-sc03';
  const attemptId = 'att-sc03';
  const captureId = 'cap-sc03';
  insertDirect('captures', captureRow(captureId));

  const result = push([
    {
      entityType: 'topic',
      entityId: topicId,
      op: 'upsert',
      data: topicRow(topicId, { next_attempt_id: attemptId }),
    },
    {
      entityType: 'attempt',
      entityId: attemptId,
      op: 'upsert',
      data: attemptRow(attemptId, { capture_id: captureId, topic_id: topicId }),
    },
  ]);

  const topic = rows('SELECT next_attempt_id FROM topics WHERE id = ?', topicId)[0];
  assert.ok(topic, '主题应落库');
  assert.equal(
    topic.next_attempt_id,
    attemptId,
    '同一批同步里「主题先落地、尝试后落地」，导致 next_attempt_id 被 sanitizeForeignKeys 置空。'
      + `applied=${result.applied} skipped=${result.skipped}。`
      + '正确做法：按依赖拓扑排序（attempt 先于 topic），或在尝试落地后回填。',
  );
});
