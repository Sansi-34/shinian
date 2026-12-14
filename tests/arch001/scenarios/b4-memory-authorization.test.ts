/**
 * ARCH-001B · B4：记忆授权在「读取异常」时必须 fail-closed。
 *
 * 五种状态必须被区分（旧实现把它们折叠成 null → 当成「开启」）：
 *   已明确允许 / 已明确拒绝 / 尚未配置 / 数据库读取失败 / 租户上下文缺失
 *
 * 其中只有「已明确允许」与「尚未配置（产品默认）」可以放行记忆；
 * 「读取失败」「租户上下文缺失」必须按拒绝处理。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeHarness, runInTenant, tenant } from '../_harness.ts';

const settings = await import('../../../src/server/workspaceSettings.ts');
const { assistMemoryGate } = await import('../../../src/server/aiProvider.ts');
const { recheckGrantAtSend } = await import('../../../src/server/outboundGuard.ts');

after(closeHarness);

test('B4-01 迁移默认值 vs 真正未配置：两者都必须可识别且都按「可信」处理', () => {
  // 0026 迁移会写入 long_term_memory_enabled='1'，所以全新库是 configured 而不是 unconfigured。
  const seeded = runInTenant(() => settings.readLongTermMemoryState());
  assert.equal(seeded.kind, 'configured', '全新库由 0026 迁移写入默认值，应识别为 configured');
  assert.equal(runInTenant(() => settings.longTermMemoryEnabled()), true, '迁移默认值为开启');

  // 真正「从未配置」的情形（行被删除 / 部分恢复）也必须走产品默认，而不是被判成失败。
  runInTenant(() => tenant.prepare("DELETE FROM workspace_settings WHERE key = 'long_term_memory_enabled'").run());
  const state = runInTenant(() => settings.readLongTermMemoryState());
  assert.equal(state.kind, 'unconfigured', '行缺失时必须识别为 unconfigured，不能混同为读取失败');
  assert.equal(runInTenant(() => settings.longTermMemoryEnabled()), true, '未配置时按产品默认开启');
  assert.equal(runInTenant(() => settings.isLongTermMemoryReadable()), true, '未配置属于可信读取');

  runInTenant(() => settings.setLongTermMemoryEnabled(true));
});

test('B4-02 已明确允许 / 已明确拒绝 → 状态 configured 且取值准确', () => {
  runInTenant(() => settings.setLongTermMemoryEnabled(true));
  let state = runInTenant(() => settings.readLongTermMemoryState());
  assert.equal(state.kind, 'configured');
  assert.equal(runInTenant(() => settings.longTermMemoryEnabled()), true, '显式开启后应为允许');

  runInTenant(() => settings.setLongTermMemoryEnabled(false));
  state = runInTenant(() => settings.readLongTermMemoryState());
  assert.equal(state.kind, 'configured');
  assert.equal(runInTenant(() => settings.longTermMemoryEnabled()), false, '显式关闭后必须为拒绝');
  assert.equal(runInTenant(() => assistMemoryGate({}).allowed), false, '关闭后门禁必须拒绝');
});

test('B4-03 数据库读取失败 → 必须 fail-closed（read-failed 且拒绝）', () => {
  runInTenant(() => settings.setLongTermMemoryEnabled(true));

  runInTenant(() => tenant.exec('BEGIN'));
  let state: { kind: string } | null = null;
  let enabled: boolean | null = null;
  let readable: boolean | null = null;
  let gateAllowed: boolean | null = null;
  try {
    runInTenant(() => tenant.exec('ALTER TABLE workspace_settings RENAME TO workspace_settings_broken'));
    state = runInTenant(() => settings.readLongTermMemoryState()) as { kind: string };
    enabled = runInTenant(() => settings.longTermMemoryEnabled());
    readable = runInTenant(() => settings.isLongTermMemoryReadable());
    gateAllowed = runInTenant(() => assistMemoryGate({}).allowed);
  } finally {
    runInTenant(() => tenant.exec('ROLLBACK'));
  }

  assert.equal(state?.kind, 'read-failed', '读取失败必须被识别为 read-failed');
  assert.equal(enabled, false, '读取失败时 longTermMemoryEnabled() 必须为 false（不得回落到默认允许）');
  assert.equal(readable, false, '读取失败时 isLongTermMemoryReadable() 必须为 false');
  assert.equal(gateAllowed, false, '读取失败时记忆门禁必须拒绝，否则记忆派生内容可以出站');
});

test('B4-04 租户上下文缺失 → 必须 fail-closed 且状态可区分', () => {
  // 不在 runWithTenant 内调用：sqlite 代理会抛「缺少租户数据库上下文」
  const state = settings.readLongTermMemoryState();
  assert.equal(state.kind, 'no-tenant-context', '缺上下文必须被单独识别，不能混同为「读取失败」或「未配置」');
  assert.equal(settings.longTermMemoryEnabled(), false, '缺可信上下文时禁止使用长期记忆');
  assert.equal(settings.isLongTermMemoryReadable(), false);
});

test('B4-05 发送时复检：readable=false 时含记忆载荷必须被拒（P0-01 封条仍在）', () => {
  // 直接验证传输层复检契约：不可信授权 → 拒绝，且拒绝码为记忆授权相关
  const result = recheckGrantAtSend({
    prompt: '{"shinian.personal-context.v1":true,"memory":["m1"]}',
    currentAuth: () => ({ longTermMemoryEnabled: false, readable: false }),
  });
  assert.equal(result.rechecked, true, '发送时复检必须生效');
  assert.equal(result.current.allowMemory, false, '不可信授权下记忆必须为不允许');
});

test('B4-06 无记忆的普通本地功能不受影响（不读设置也能工作）', () => {
  // 未配置场景下，普通 AI 请求（无个人来源）不应因为记忆门禁而失败
  const gate = runInTenant(() => assistMemoryGate({ useMemory: false }));
  assert.equal(gate.request, false, '请求级关闭必须被如实反映');
  assert.equal(gate.allowed, false, '请求级关闭后不放行记忆');
  // 而「未配置 + 请求允许」应为放行（证明默认路径没被 fail-closed 误伤）
  runInTenant(() => settings.setLongTermMemoryEnabled(true));
  assert.equal(runInTenant(() => assistMemoryGate({}).allowed), true, '正常配置下记忆仍按用户选择放行');
});
