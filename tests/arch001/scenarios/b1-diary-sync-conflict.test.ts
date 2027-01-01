/**
 * ARCH-001B · B1：同日日记同步不得丢失任何一方。
 *
 * 旧实现（`upsertEntityRaw`）在遇到「同日 / 同范围 / 同主题、但 id 不同」时，
 * 直接 `DELETE` 本机那条再插入远端那条 —— 本机日记连同它的历史修订与来源级联消失，
 * 且不留任何冲突记录。
 *
 * 修复后语义：
 *  - 本机那条**原样保留**（正文 / 反思 / 来源 / 修订都不动）；
 *  - 远端那条以**冲突副本**完整保全（正文 + 个人反思 + 原始状态/来源）；
 *  - 登记 `sync_conflicts`，用户可见、可处理；
 *  - 副本与冲突 id 由双方版本确定性派生 → 重复推送 / 断线重试不会堆积。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { attemptRow, captureRow, closeHarness, count, diaryRow, insertDirect, rows, runInTenant } from '../_harness.ts';

const sync = await import('../../../src/server/syncEngineService.ts');

const push = (changes: Parameters<typeof sync.applyClientPush>[0]) => runInTenant(() => sync.applyClientPush(changes));

after(closeHarness);

test('B1-01 同日不同 ID 独立创建：双方都必须保留，且登记冲突', () => {
  insertDirect('growth_diaries', diaryRow('diary-local-1', {
    body_markdown: '本机写的日记正文',
    user_reflection: '本机的反思',
    status: 'user_confirmed',
  }));

  const result = push([
    {
      entityType: 'diary',
      entityId: 'diary-remote-1',
      op: 'upsert',
      data: diaryRow('diary-remote-1', {
        body_markdown: '另一台设备写的日记正文',
        user_reflection: '另一台设备的反思',
        status: 'user_confirmed',
      }),
    },
  ]);

  // 本机那条必须原样保留
  const local = rows('SELECT id, body_markdown, user_reflection FROM growth_diaries WHERE id = ?', 'diary-local-1')[0];
  assert.ok(local, '本机日记不得被删除');
  assert.equal(local.body_markdown, '本机写的日记正文', '本机正文不得被覆盖');
  assert.equal(local.user_reflection, '本机的反思', '本机反思不得被覆盖');

  // 远端那条不得直接落库（否则会撞 UNIQUE 或覆盖），但必须被完整保全
  assert.equal(count('growth_diaries', 'id = ?', 'diary-remote-1'), 0, '远端那条不得直接覆盖本地业务键');

  const conflicts = rows('SELECT id, entity_type, entity_id, conflict_copy_id, summary FROM sync_conflicts');
  assert.equal(conflicts.length, 1, '必须登记一条冲突');
  assert.equal(conflicts[0].entity_type, 'diary');
  assert.equal(conflicts[0].entity_id, 'diary-remote-1');
  assert.ok(result.conflicts.some((c) => c.kind === 'business-key'), '推送结果必须如实回报 business-key 冲突');

  const copy = rows('SELECT raw_text FROM captures WHERE id = ?', String(conflicts[0].conflict_copy_id))[0];
  assert.ok(copy, '冲突副本必须存在');
  const text = String(copy.raw_text);
  assert.ok(text.includes('另一台设备写的日记正文'), '副本必须保全远端正文');
  assert.ok(text.includes('另一台设备的反思'), '副本必须保全远端个人反思');
});

test('B1-02 重复推送同一批次必须幂等（不产生重复副本/重复冲突）', () => {
  insertDirect('growth_diaries', diaryRow('diary-local-2', { period_key: '2026-12-15', body_markdown: '本机二', user_reflection: '反思二' }));
  const batch = [{
    entityType: 'diary' as const,
    entityId: 'diary-remote-2',
    op: 'upsert' as const,
    data: diaryRow('diary-remote-2', { period_key: '2026-12-15', body_markdown: '远端二', user_reflection: '远端反思二' }),
  }];

  const first = push(batch);
  const conflictsAfterFirst = count('sync_conflicts');
  const copiesAfterFirst = count('captures', "id LIKE 'cap-diary-conflict-%'");

  const second = push(batch);
  const third = push(batch);

  assert.equal(count('sync_conflicts'), conflictsAfterFirst, '重复推送不得新增冲突记录');
  assert.equal(count('captures', "id LIKE 'cap-diary-conflict-%'"), copiesAfterFirst, '重复推送不得新增副本');
  assert.ok(first.conflicts.length > 0 && second.conflicts.length > 0, '每次都要如实回报冲突（不能假装已应用）');
  assert.equal(third.skipped >= 1, true);
});

test('B1-03 正文相同但反思不同：仍属业务键冲突，反思不得丢', () => {
  insertDirect('growth_diaries', diaryRow('diary-local-3', {
    period_key: '2026-12-16',
    body_markdown: '完全相同的正文',
    user_reflection: '本机的反思A',
  }));
  push([{
    entityType: 'diary',
    entityId: 'diary-remote-3',
    op: 'upsert',
    data: diaryRow('diary-remote-3', { period_key: '2026-12-16', body_markdown: '完全相同的正文', user_reflection: '远端的反思B' }),
  }]);

  const conflict = rows("SELECT conflict_copy_id FROM sync_conflicts WHERE entity_id = 'diary-remote-3'")[0];
  assert.ok(conflict, '正文相同但反思不同也必须登记冲突（不能因为正文相同就静默丢弃）');
  const copy = rows('SELECT raw_text FROM captures WHERE id = ?', String(conflict.conflict_copy_id))[0];
  assert.ok(String(copy.raw_text).includes('远端的反思B'), '远端反思必须被保全');
});

test('B1-04 同日同 ID 并发编辑：保留云端版 + 本机版另存副本（既有语义不回退）', () => {
  insertDirect('growth_diaries', diaryRow('diary-same-4', {
    period_key: '2026-12-17',
    body_markdown: '云端最新正文',
    user_reflection: '云端反思',
    lock_version: 3,
  }));
  const result = push([{
    entityType: 'diary',
    entityId: 'diary-same-4',
    op: 'upsert',
    baseRevision: 1,
    revision: 2,
    data: diaryRow('diary-same-4', { period_key: '2026-12-17', body_markdown: '本机离线改的正文', user_reflection: '本机反思', lock_version: 2 }),
  }]);
  assert.ok(result.conflicts.length > 0, '同 ID 并发编辑必须报冲突');
  const row = rows('SELECT body_markdown FROM growth_diaries WHERE id = ?', 'diary-same-4')[0];
  assert.equal(row.body_markdown, '云端最新正文', '同 ID 冲突应保留云端版（既有语义）');
});

test('B1-05 编辑 vs 删除：远端墓碑删除含用户内容的日记前必须保全副本', () => {
  insertDirect('growth_diaries', diaryRow('diary-del-5', {
    period_key: '2026-12-18',
    body_markdown: '用户亲手写的日记',
    user_reflection: '用户亲手写的反思',
    status: 'user_confirmed',
  }));
  push([{ entityType: 'diary', entityId: 'diary-del-5', op: 'delete', data: null }]);

  assert.equal(count('growth_diaries', 'id = ?', 'diary-del-5'), 0, '墓碑删除语义必须保持（S04 依赖）');
  const conflict = rows("SELECT conflict_copy_id FROM sync_conflicts WHERE entity_id = 'diary-del-5'")[0];
  assert.ok(conflict, '删除含用户内容的日记前必须登记冲突');
  const copy = rows('SELECT raw_text FROM captures WHERE id = ?', String(conflict.conflict_copy_id))[0];
  assert.ok(String(copy.raw_text).includes('用户亲手写的日记'), '删除前必须保全正文');
  assert.ok(String(copy.raw_text).includes('用户亲手写的反思'), '删除前必须保全反思');
});

test('B1-06 多端交叉修改 + 中途重试：最终状态稳定且零字丢失', () => {
  insertDirect('captures', captureRow('cap-b1-6'));
  insertDirect('growth_diaries', diaryRow('diary-local-6', { period_key: '2026-12-19', body_markdown: '本地六', user_reflection: '反思六' }));

  const batch = [
    { entityType: 'attempt' as const, entityId: 'att-b1-6', op: 'upsert' as const, data: attemptRow('att-b1-6', { capture_id: 'cap-b1-6' }) },
    { entityType: 'diary' as const, entityId: 'diary-remote-6', op: 'upsert' as const, data: diaryRow('diary-remote-6', { period_key: '2026-12-19', body_markdown: '远端六', user_reflection: '远端反思六' }) },
  ];

  push(batch);
  const snapshotA = {
    attempts: count('attempts'),
    diaries: count('growth_diaries'),
    conflicts: count('sync_conflicts'),
    copies: count('captures'),
  };
  // 模拟「中途失败后重新同步」：整批重放
  push(batch);
  const snapshotB = {
    attempts: count('attempts'),
    diaries: count('growth_diaries'),
    conflicts: count('sync_conflicts'),
    copies: count('captures'),
  };
  assert.deepEqual(snapshotB, snapshotA, '重放同一批次后最终状态必须完全一致（幂等、无重复、无丢失）');
  assert.equal(rows('SELECT body_markdown FROM growth_diaries WHERE id = ?', 'diary-local-6')[0].body_markdown, '本地六', '本地正文零丢失');
});
