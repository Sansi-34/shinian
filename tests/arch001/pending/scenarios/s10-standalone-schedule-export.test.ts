/**
 * 场景 10：独立日程的完整导出。
 *
 * 产品语义：日程可以**不挂在任何尝试上**（`attempt_id IS NULL`）独立存在——
 * 用户在日历里直接新建一条「周三 14:00 复盘会」。导出「我的全部数据」时，
 * 这类日程必须带着它的标题、描述、地点、分类、全天标记一起出去，
 * 否则「导出」等于把内容退化成一行时间戳。
 *
 * 当前实现（`src/server/markdownVaultExport.ts:449-458`）只 SELECT 了
 * `id, attempt_id, starts_at, ends_at, timezone, note, status` 七列，
 * 表格只渲染「开始时间 / 结束时间 / 状态 / 备注 / 关联实践」——
 * `title`、`description`、`location`、`category`、`all_day`、`protected`、`recurrence_json`
 * 全部丢失。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeHarness, insertDirect, runInTenant, scheduleRow } from '../../_harness.ts';

const { generateMarkdownVaultExport } = await import('../../../../src/server/markdownVaultExport.ts');

after(closeHarness);

function exportAllText(): string {
  const result = runInTenant(() => generateMarkdownVaultExport()) as {
    files?: { path: string; data: unknown }[];
  };
  const files = result.files ?? [];
  return files
    .map((file) => (Buffer.isBuffer(file.data) ? file.data.toString('utf8') : String(file.data)))
    .join('\n');
}

test('SC-10 独立日程（attempt_id 为 NULL）导出时必须保留标题与描述', () => {
  insertDirect('schedule_blocks', scheduleRow('sch-sc10-standalone', {
    attempt_id: null,
    title: '季度复盘会',
    description: '带上上季度的复盘笔记',
    location: '会议室 A',
    category: 'meeting',
    all_day: 0,
    note: '记得提前打印材料',
  }));

  const text = exportAllText();
  assert.ok(text.includes('季度复盘会'), '导出内容里必须出现独立日程的标题（当前只导出了时间与备注）');
  assert.ok(text.includes('带上上季度的复盘笔记'), '导出内容里必须出现独立日程的描述');
  assert.ok(text.includes('会议室 A'), '导出内容里必须出现独立日程的地点');
});
