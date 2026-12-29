/**
 * 场景 3b（正向对照）：尝试已存在时，主题 `next_attempt_id` 必须原样保留。
 *
 * 这一条在当前实现上是**通过**的：`TABLE_SPECS.topic.columns` 包含 `next_attempt_id`，
 * 且本地已存在该 attempt 时 `sanitizeForeignKeys` 不会清空它。
 * 它存在的意义是给 3a（失败项）提供对照——证明「保留逻辑本身是有的，
 * 问题只出在依赖顺序」，避免修复时误改正确行为。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { attemptRow, captureRow, closeHarness, insertDirect, rows, runInTenant, topicRow } from '../_harness.ts';

const { applyClientPush } = await import('../../../src/server/syncEngineService.ts');

const push = (changes: Parameters<typeof applyClientPush>[0]) => runInTenant(() => applyClientPush(changes));

after(closeHarness);

test('SC-03b 尝试已在本地时，单独推送主题必须保留 next_attempt_id', () => {
  const topicId = 'topic-sc03b';
  const attemptId = 'att-sc03b';
  insertDirect('captures', captureRow('cap-sc03b'));
  push([
    {
      entityType: 'attempt',
      entityId: attemptId,
      op: 'upsert',
      data: attemptRow(attemptId, { capture_id: 'cap-sc03b' }),
    },
  ]);
  push([
    { entityType: 'topic', entityId: topicId, op: 'upsert', data: topicRow(topicId, { next_attempt_id: attemptId }) },
  ]);
  const topic = rows('SELECT next_attempt_id FROM topics WHERE id = ?', topicId)[0];
  assert.equal(topic.next_attempt_id, attemptId, '尝试已在本地时，next_attempt_id 必须原样保留');
});
