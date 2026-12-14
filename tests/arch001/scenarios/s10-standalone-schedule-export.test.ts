/**
 * 场景 10（ARCH-001F 修正后）：独立日程（attempt_id 为 NULL）的 Markdown 导出完整性。
 *
 * ── 为什么这个用例被重写 ────────────────────────────────────────────
 *
 * 原 pending 用例的断言是：
 * ```ts
 * const result = generateMarkdownVaultExport() as { files?: {path,data}[] };
 * const files = result.files ?? [];      // ← 永远为空
 * ```
 * 但 `generateMarkdownVaultExport` 的真实返回是
 * `{ filename, zip, fileCount, totalBytes, counts }` —— **根本没有 `files` 字段**，
 * 产物是一个 deflate 压缩的 ZIP Buffer。于是这个用例**无论产品是否正确都只能失败**，
 * 它锁定的是一个不存在的 API 形状，而不是产品缺陷。
 *
 * 修法不是放宽断言，而是**让断言真正读产物**：用与 `tests/stage4/exportAndSample.test.ts`
 * 相同的最小 ZIP 解析器解开 zip，再检查日程清单文件的真实内容。
 * 这比原来更严格——原用例连"文件是否存在"都验不到。
 *
 * ── 本用例锁定的产品不变量 ──────────────────────────────────────────
 * 独立日程没有 attempt 归属，`title` 是它唯一的可读标识；
 * 若导出只带时间与状态，用户带走的数据就残缺（SC-10）。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { closeHarness, insertDirect, runInTenant, scheduleRow } from '../_harness.ts';

const { generateMarkdownVaultExport } = await import('../../../src/server/markdownVaultExport.ts');

after(closeHarness);

/** 最小 ZIP 解析器：逐条解出 (文件名 → 明文)。与 stage4 导出套件保持同一实现口径。 */
function unpackZip(zip: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 4 <= zip.length) {
    const sig = zip.readUInt32LE(offset);
    if (sig !== 0x04034b50) break;
    const method = zip.readUInt16LE(offset + 8);
    const compSize = zip.readUInt32LE(offset + 18);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = zip.subarray(nameStart, nameStart + nameLen).toString('utf8');
    const comp = zip.subarray(dataStart, dataStart + compSize);
    const plain = method === 8 ? inflateRawSync(comp) : Buffer.from(comp);
    entries.set(name, plain);
    offset = dataStart + compSize;
  }
  return entries;
}

/** 导出并解包，返回全部条目文本（用于内容断言）。 */
function exportEntries(): { entries: Map<string, Buffer>; allText: string } {
  const result = runInTenant(() => generateMarkdownVaultExport()) as { zip: Buffer };
  const entries = unpackZip(result.zip);
  const allText = [...entries.values()].map((buf) => buf.toString('utf8')).join('\n');
  return { entries, allText };
}

test('SC-10 独立日程（attempt_id 为 NULL）导出必须保留标题、描述与地点', () => {
  insertDirect('schedule_blocks', scheduleRow('sch-sc10-standalone', {
    attempt_id: null,
    title: '季度复盘会',
    description: '带上上季度的复盘笔记',
    location: '会议室 A',
    category: 'meeting',
    all_day: 0,
    note: '记得提前打印材料',
  }));

  const { entries, allText } = exportEntries();

  // 产出必须真实可解包（原用例连这条都验不到）
  assert.ok(entries.size > 0, '导出 ZIP 不应为空');

  // 找到日程索引文件本身（路径与产品实现一致）
  const scheduleKey = [...entries.keys()].find((name) => name.includes('日程清单'));
  assert.ok(
    scheduleKey,
    `导出里必须存在日程清单文件。实际条目：\n${[...entries.keys()].join('\n')}`,
  );

  assert.ok(allText.includes('季度复盘会'), '导出内容里必须出现独立日程的标题');
  assert.ok(allText.includes('带上上季度的复盘笔记'), '导出内容里必须出现独立日程的描述');
  assert.ok(allText.includes('会议室 A'), '导出内容里必须出现独立日程的地点');
});

test('SC-10b 有 attempt 归属的日程同样保留标题（不得只覆盖独立日程）', async () => {
  const harness = await import('../_harness.ts');
  harness.insertDirect('captures', harness.captureRow('cap-sc10b'));
  harness.insertDirect('attempts', harness.attemptRow('att-sc10b', { capture_id: 'cap-sc10b' }));
  harness.insertDirect('schedule_blocks', scheduleRow('sch-sc10b', {
    attempt_id: 'att-sc10b',
    title: '带实践的日程标题',
    description: '这是描述',
  }));

  const { allText } = exportEntries();
  assert.ok(allText.includes('带实践的日程标题'), '有关联实践的日程也必须导出标题');
});
