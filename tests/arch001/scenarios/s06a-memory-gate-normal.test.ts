/**
 * 场景 6a（正向对照）：长期记忆闸门的正常读取路径。
 *
 * 覆盖三层闸门（全局 && 请求 && 场景）在**设置可正常读取**时的取值：
 * 默认开启、显式关闭后关闭、请求级 false 只能收紧不能放宽。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeHarness, runInTenant } from '../_harness.ts';

const { longTermMemoryEnabled, setLongTermMemoryEnabled } = await import('../../../src/server/workspaceSettings.ts');
const { assistMemoryGate } = await import('../../../src/server/aiProvider.ts');

after(closeHarness);

test('SC-06a 正常读取：默认开启，显式关闭后为关闭，请求级 false 只能收紧', () => {
  assert.equal(runInTenant(() => longTermMemoryEnabled()), true, '未设置时应为默认开启');

  const open = runInTenant(() => assistMemoryGate({}));
  assert.equal(open.allowed, true, '默认开启时记忆应被放行');
  assert.deepEqual(open.closed, [], '全开时不应有闸门代码');

  runInTenant(() => setLongTermMemoryEnabled(false));
  assert.equal(runInTenant(() => longTermMemoryEnabled()), false, '显式关闭后必须为关闭');
  const closedByGlobal = runInTenant(() => assistMemoryGate({}));
  assert.equal(closedByGlobal.allowed, false, '全局关闭后记忆必须被拒');
  assert.ok(closedByGlobal.closed.includes('global_long_term_memory_disabled'), '必须如实披露是全局闸门关的');

  runInTenant(() => setLongTermMemoryEnabled(true));
  const closedByRequest = runInTenant(() => assistMemoryGate({ useMemory: false }));
  assert.equal(closedByRequest.allowed, false, '请求级 useMemory=false 必须收紧');
  assert.ok(closedByRequest.closed.includes('request_use_memory_false'), '必须如实披露是请求级关的');
});
