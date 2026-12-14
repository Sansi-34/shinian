/**
 * 场景 2：删除来源后**不重新打开日记**，直接读取同步结果。
 *
 * 为什么这个场景重要：成长日记会缓存来源摘录（excerpt_snapshot）。如果清洗只发生在
 * 「打开日记时重算」，那么在任何没被打开过的日记里，被删除来源的摘录会一直留着——
 * 这正是「隐私残留」的典型形态。正确语义是：删除源数据的**同一个事务**里，
 * 数据库级触发器就把快照清空、把来源标记为 deleted、把日记标记为 has_stale_sources。
 *
 * 本用例全程不调用任何 refresh / 重算函数，只做：插入 → 删除来源 → 直接读库。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeHarness, captureRow, diaryRow, exec, insertDirect, rows, NOW } from '../_harness.ts';

after(closeHarness);

test('SC-02 删除念头后，未经重算直接读库：日记来源必须已标记 deleted 且摘录快照被清空', () => {
  const captureId = 'cap-sc02';
  const diaryId = 'diary-sc02';
  const sourceId = 'gds-sc02';

  insertDirect('captures', captureRow(captureId, { raw_text: '含隐私的念头正文' }));
  insertDirect('growth_diaries', diaryRow(diaryId, { body_markdown: '今天记录了这件事', has_stale_sources: 0 }));
  insertDirect('growth_diary_sources', {
    id: sourceId,
    diary_id: diaryId,
    source_ref: `capture:${captureId}`,
    source_revision: 1,
    epistemic_kind: 'fact',
    excerpt_snapshot: '含隐私的念头正文',
    title_snapshot: '私密标题',
    href_snapshot: '/captures/cap-sc02',
    source_status: 'active',
    created_at: NOW,
    updated_at: NOW,
  });

  // 删除来源（真实删除路径会经过触发器）
  exec('DELETE FROM captures WHERE id = ?', captureId);

  // 关键：不做任何 refresh / 重算，直接读同步结果
  const source = rows('SELECT * FROM growth_diary_sources WHERE id = ?', sourceId)[0];
  assert.ok(source, '来源行不得被物理删除（否则无法解释「来源已失效」）');
  assert.equal(source.source_status, 'deleted', '来源状态必须被触发器置为 deleted');
  assert.equal(source.excerpt_snapshot, null, '摘录快照必须被清空（否则隐私残留在库里）');
  assert.equal(source.title_snapshot, null, '标题快照必须被清空');
  assert.equal(source.href_snapshot, null, '链接快照必须被清空');

  const diary = rows('SELECT has_stale_sources FROM growth_diaries WHERE id = ?', diaryId)[0];
  assert.equal(diary.has_stale_sources, 1, '日记必须被标记为「来源已失效」，UI 才能提示用户');
});
