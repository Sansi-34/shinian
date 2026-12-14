/**
 * 场景 4b（仍未修复）：跨页依赖（计划）被静默切断。
 *
 * 两类实体在「父不存在」时的处理**必须一致**，否则同步结果取决于推送顺序：
 *   - `experience_note` / `topic_member`：父缺失 → `sanitizeForeignKeys` 返回 null → 整条跳过（安全）
 *   - `attempt`：父缺失 → `capture_id` 被**置为 NULL** → 照样落库（产生孤儿数据）
 *   - `attempt.plan_id`：`plans` **根本不在同步白名单**里 → 每次跨设备同步都会被置 NULL
 *
 * 本用例锁死这三条事实：孤儿尝试不得静默落库，跨页依赖（计划）不得被静默切断。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeHarness, attemptRow, captureRow, insertDirect, rows, runInTenant } from '../../_harness.ts';

const { applyClientPush } = await import('../../../../src/server/syncEngineService.ts');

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
});
