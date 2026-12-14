/**
 * 场景 1（ARCH-001B 修复后的正式回归）：同日不同 UUID 的日记同步冲突。
 *
 * 产品语义：两台设备各自为「同一天」写了一条日记，UUID 必然不同。
 * 同步合并时**不能静默删掉其中一条**——那等于用户写的内容凭空消失。
 *
 * 修复后（B1）的确定性行为：
 *  1. 本机那条 `growth_diaries` 行**原样保留**（正文 / 反思 / 来源 / 修订都不动）；
 *  2. 远端那条的正文与个人反思被完整保全为**冲突副本**（capture）；
 *  3. 登记一条 `sync_conflicts`，用户可见、可处理；
 *  4. 重复推送幂等，不会堆积副本。
 *
 * 注：日记存在 UNIQUE(scope_type, period_key, COALESCE(topic_id,'')) 约束，
 * 因此「两条同时存在于 growth_diaries」在物理上不可能；保全方式必须是
 * 「本机行不动 + 远端内容另存 + 冲突登记」，这也是本用例断言的语义。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeHarness, count, diaryRow, rows, runInTenant } from '../_harness.ts';

const { applyClientPush } = await import('../../../src/server/syncEngineService.ts');

after(closeHarness);

test('SC-01 同日不同 UUID 的日记同步后：本机行保留 + 远端内容保全 + 冲突登记（不得静默删除）', () => {
  const d1 = 'diary-uuid-aaaaaaaa';
  const d2 = 'diary-uuid-bbbbbbbb';

  const first = runInTenant(() => applyClientPush([
    { entityType: 'diary', entityId: d1, op: 'upsert', data: diaryRow(d1, { body_markdown: '设备A写的日记', user_reflection: 'A的反思' }) },
  ]));
  assert.equal(first.applied, 1, '第一条日记应落库');

  const second = runInTenant(() => applyClientPush([
    { entityType: 'diary', entityId: d2, op: 'upsert', data: diaryRow(d2, { body_markdown: '设备B写的日记', user_reflection: 'B的反思' }) },
  ]));

  // 1) 先到的那条不得消失
  assert.equal(count('growth_diaries', 'id = ?', d1), 1, '先到的那条日记不得被静默删除');
  const kept = rows('SELECT body_markdown, user_reflection FROM growth_diaries WHERE id = ?', d1)[0];
  assert.equal(kept.body_markdown, '设备A写的日记', '本机正文必须保持原样');
  assert.equal(kept.user_reflection, 'A的反思', '本机反思必须保持原样');

  // 2) 后到的那条不得覆盖本地业务键，但内容必须完整保全
  assert.equal(count('growth_diaries', 'id = ?', d2), 0, '远端那条不得直接覆盖同日业务键');
  const conflict = rows("SELECT conflict_copy_id, entity_id FROM sync_conflicts WHERE entity_id = ?", d2)[0];
  assert.ok(conflict, '必须登记冲突记录，让用户能看到并处理');
  const copy = rows('SELECT raw_text FROM captures WHERE id = ?', String(conflict.conflict_copy_id))[0];
  assert.ok(copy, '冲突副本必须存在');
  assert.ok(String(copy.raw_text).includes('设备B写的日记'), '副本必须保全远端正文');
  assert.ok(String(copy.raw_text).includes('B的反思'), '副本必须保全远端个人反思');

  // 3) 推送结果必须如实回报冲突（不能假装已应用）
  assert.ok(second.conflicts.some((c) => c.kind === 'business-key'), '推送结果必须回报 business-key 冲突');
});
