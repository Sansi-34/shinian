/**
 * 场景 4a（ARCH-001F 修复后的正式回归）：孤儿尝试。
 *
 * 缺陷：`attempt.capture_id` 是**必填父**，但旧实现在父缺失时把它置 NULL 后照样落库，
 * 于是产生「孤儿尝试」——界面看不到归属、导出里多一条、永远不会被级联清理。
 *
 * 修复：引用策略表把 `attempt.capture_id` 标为 `required`，父缺失 → 整行跳过并计入 skipped。
 * 与 `experience_note` / `topic_member` 的处理对齐（它们本来就是跳过）。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { attemptRow, closeHarness, rows, runInTenant } from '../_harness.ts';

const { applyClientPush } = await import('../../../src/server/syncEngineService.ts');
const push = (changes: Parameters<typeof applyClientPush>[0]) => runInTenant(() => applyClientPush(changes));

after(closeHarness);

test('SC-04a 父念头不存在时，尝试必须被跳过（skipped），不得以 capture_id=NULL 落库', () => {
  const attemptId = 'att-sc04-orphan';
  const result = push([
    {
      entityType: 'attempt',
      entityId: attemptId,
      op: 'upsert',
      data: attemptRow(attemptId, { capture_id: 'cap-does-not-exist' }),
    },
  ]);

  const stored = rows('SELECT id, capture_id FROM attempts WHERE id = ?', attemptId);
  assert.equal(
    stored.length,
    0,
    `父念头不存在时，尝试仍被落库（capture_id=${String(stored[0]?.capture_id)}）。`
      + `applied=${result.applied} skipped=${result.skipped}。`
      + '这会产生「孤儿尝试」：界面上看不到归属，导出里却多出来一条，且永远不会被级联清理。'
      + '同类实体 experience_note / topic_member 已经选择「跳过」，attempt 必须对齐。',
  );
  assert.equal(result.skipped, 1, '父缺失时必须计入 skipped 并如实上报');
});
