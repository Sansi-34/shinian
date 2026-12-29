/**
 * SC-04b 升级为正式回归。计划是本地能力，同步仍须保留三列来源信息。
 * 必填父念头的缺失由 s04a-attempt-orphan 单独覆盖。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeHarness, attemptRow, captureRow, insertDirect, rows, runInTenant } from '../_harness.ts';

const { applyClientPush } = await import('../../../src/server/syncEngineService.ts');

const push = (changes: Parameters<typeof applyClientPush>[0]) => runInTenant(() => applyClientPush(changes));

after(closeHarness);

test('SC-04b 尝试引用的计划不在同步白名单内时，plan_id 不得被静默清空', () => {
  const captureId = 'cap-sc04-plan';
  const attemptId = 'att-sc04-plan';
  const planId = 'plan-sc04';
  insertDirect('captures', captureRow(captureId));
  // 计划只存在于「另一端」，本机没有（plans 不在 SYNC_ENTITY_TYPES 里，永远同步不过来）
  push([
    {
      entityType: 'attempt',
      entityId: attemptId,
      op: 'upsert',
      data: attemptRow(attemptId, { capture_id: captureId, plan_id: planId, plan_step_id: 'step-1', plan_revision: 3 }),
    },
  ]);

  const stored = rows('SELECT plan_id, plan_step_id, plan_revision FROM attempts WHERE id = ?', attemptId)[0];
  assert.equal(
    stored.plan_id,
    planId,
    '计划归属在同步中被静默切断（plans 不在 SYNC_ENTITY_TYPES 白名单）。'
      + '要么把 plans 纳入同步，要么在切断前记录冲突/待补齐队列，不能无声丢失跨页依赖。',
  );
  assert.equal(stored.plan_step_id, 'step-1', '计划步骤同样不得被清空');
  assert.equal(stored.plan_revision, 3);
  assert.deepEqual(rows('PRAGMA foreign_key_check'), []);
  assert.deepEqual(rows('SELECT id FROM plans WHERE id=?', planId), []);
});
