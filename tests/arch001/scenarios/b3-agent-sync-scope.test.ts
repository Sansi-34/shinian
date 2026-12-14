/**
 * ARCH-001B · B3：Agent 权限与同步设备权限必须分离。
 *
 * 旧实现的实质缺陷：同步端点复用 `read` / `write` 能力，
 * 于是「一个帮用户记笔记的 Agent 令牌」天然等于「一台可整库复制的同步设备」。
 *
 * 本用例锁死授权主体与能力边界：
 *   人类主人 / 只读 Agent / 普通写入 Agent / 显式删除 / 经配对授权的同步设备。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { captureRow, closeHarness, count, enterTenantContext, insertDirect, runInTenant } from '../_harness.ts';

const tokens = await import('../../../src/server/agentTokenService.ts');
const { agentDeleteNote, agentCreateNote } = await import('../../../src/server/mcpServerService.ts');
const { registerSyncRoutes } = await import('../../../src/server/syncRoutes.ts');

after(closeHarness);

function token(scopes: string[], id = 'tok-b3') {
  return { id, name: `b3-${id}`, tokenPrefix: 'shn_b3', scopes } as never;
}

test('B3-01 能力域划分：sync 是独立能力，内容能力不隐含设备复制', () => {
  assert.deepEqual(
    [...tokens.AGENT_SCOPES],
    ['read', 'write', 'delete', 'sync'],
    '能力域必须显式包含 sync（设备复制）',
  );
  assert.equal(tokens.hasAgentScope(token(['read', 'write', 'delete']) as never, 'sync'), false,
    '普通读写删能力不得隐含设备复制能力');
  assert.equal(tokens.hasAgentScope(token(['sync']) as never, 'delete'), false,
    '同步设备能力不得隐含永久删除能力');
  assert.equal(tokens.hasAgentScope(token(['sync']) as never, 'write'), false,
    '同步设备能力不得隐含 Agent 写入能力');
});

test('B3-02 最小权限：只授 sync 时不自动补 read（避免顺带获得整库读取）', () => {
  assert.deepEqual(tokens.normalizeAgentScopes(['sync']), ['sync'], 'sync 不应自动附加 read');
  assert.deepEqual(tokens.normalizeAgentScopes(['write']), ['read', 'write'], 'write 仍应包含 read');
});

test('B3-03 旧令牌不得被静默升级：新建 write 令牌不含 sync', () => {
  const created = runInTenant(() => tokens.createAgentToken({ name: 'B3 旧令牌', scopes: ['read', 'write'] }));
  assert.deepEqual(created.token.scopes, ['read', 'write'], '新建令牌不得被悄悄加上 sync');
  assert.equal(created.token.scopes.includes('sync' as never), false);
});

test('B3-04 显式重新配对：pairSyncDevice 幂等、可审计，且拒绝已吊销令牌', () => {
  const created = runInTenant(() => tokens.createAgentToken({ name: 'B3 待配对', scopes: ['read', 'write'] }));
  const id = created.token.id;

  const first = runInTenant(() => tokens.pairSyncDevice(id));
  assert.ok(first, '配对应成功');
  assert.equal(first?.alreadyPaired, false, '首次配对应标记为新配对');
  assert.deepEqual(first?.token.scopes, ['read', 'write', 'sync'], '配对后应新增 sync 且保留原能力');

  const second = runInTenant(() => tokens.pairSyncDevice(id));
  assert.equal(second?.alreadyPaired, true, '重复配对必须幂等');
  assert.deepEqual(second?.token.scopes, ['read', 'write', 'sync'], '幂等配对不得重复追加');

  runInTenant(() => tokens.revokeAgentToken(id));
  assert.throws(
    () => runInTenant(() => tokens.pairSyncDevice(id)),
    /吊销/,
    '已吊销令牌不得被配对为同步设备',
  );
});

test('B3-05 同步端点拒绝无 sync 能力的令牌（HTTP 层），且错误可执行', async () => {
  const app = Fastify({ logger: false });
  let current: unknown = null;
  app.decorateRequest('agentToken', null);
  app.decorateRequest('session', null);
  app.addHook('onRequest', async (req) => {
    enterTenantContext();
    (req as unknown as { agentToken: unknown }).agentToken = current;
  });
  registerSyncRoutes(app);
  await app.ready();
  try {
    // 只带 read/write 的普通 Agent 令牌
    current = token(['read', 'write']);
    const denied = await app.inject({
      method: 'POST',
      url: '/api/agent/v1/sync/push',
      payload: { deviceId: 'dev-1', deviceName: 'dev', changes: [] },
    });
    assert.equal(denied.statusCode, 403, '普通写入令牌不得直接参与同步');
    const body = denied.json() as { error: string; message: string };
    assert.equal(body.error, 'sync_scope_required');
    assert.ok(/配对为同步设备/.test(body.message), '错误信息必须给出可执行的重新配对指引');

    // 配对后的同步设备令牌（设备能力 + 写能力）
    current = token(['read', 'write', 'sync']);
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/agent/v1/sync/push',
      payload: { deviceId: 'dev-1', deviceName: 'dev', changes: [] },
    });
    assert.equal(allowed.statusCode, 200, '具备 sync 能力的设备令牌应可同步');
  } finally {
    await app.close();
  }
});

test('B3-06 批次前置校验：含不可同步实体时整批拒绝，不产生部分写入', async () => {
  const app = Fastify({ logger: false });
  app.decorateRequest('agentToken', null);
  app.decorateRequest('session', null);
  app.addHook('onRequest', async (req) => {
    enterTenantContext();
    (req as unknown as { agentToken: unknown }).agentToken = token(['read', 'write', 'sync']);
  });
  registerSyncRoutes(app);
  await app.ready();
  try {
    insertDirect('captures', captureRow('cap-b3-batch', { raw_text: '批次测试正文' }));
    const res = await app.inject({
      method: 'POST',
      url: '/api/agent/v1/sync/push',
      payload: {
        deviceId: 'dev-2',
        deviceName: 'dev2',
        changes: [
          { entityType: 'capture', entityId: 'cap-b3-new', op: 'upsert', data: captureRow('cap-b3-new', { raw_text: '应被整批拒绝' }) },
          { entityType: 'ai_settings', entityId: 'evil', op: 'upsert', data: { api_key_ciphertext: 'x' } },
        ],
      },
    });
    assert.equal(res.statusCode, 400, '含不可同步实体必须整批拒绝');
    // 第一道闸门是 zod 的实体类型枚举（invalid_sync_payload），
    // 路由内的前置校验是第二道（sync_entity_not_allowed），两者都必须「整批拒绝、零写入」。
    const error = (res.json() as { error: string }).error;
    assert.ok(
      ['sync_entity_not_allowed', 'invalid_sync_payload'].includes(error),
      `整批拒绝必须给出明确错误码，实际为 ${error}`,
    );
    assert.equal(count('captures', 'id = ?', 'cap-b3-new'), 0, '整批拒绝后不得留下任何部分写入');
  } finally {
    await app.close();
  }
});

test('B3-07 删除审计不得残留被删正文或标题', () => {
  const full = token(['read', 'write', 'delete'], 'tok-b3-del');
  insertDirect('captures', captureRow('cap-b3-del', { raw_text: '# 极其敏感的私人标题\n\n正文内容' }));
  runInTenant(() => agentDeleteNote(full as never, 'rest_api', 'cap-b3-del', true));

  const logs = runInTenant(() => tokens.listAgentAuditLogs(20));
  const entry = logs.find((row) => row.action === 'shinian_delete_note');
  assert.ok(entry, '删除操作必须留下审计记录');
  assert.equal(
    (entry?.summary ?? '').includes('极其敏感的私人标题'),
    false,
    '审计摘要不得包含被删内容的标题/正文片段（永久删除后仍残留正文属于隐私问题）',
  );
  assert.ok(/隐去/.test(entry?.summary ?? ''), '审计摘要应说明已按规范隐去内容');
});

test('B3-08 同步设备令牌不能调用 Agent 写/删接口（能力不互通）', () => {
  const syncOnly = token(['sync'], 'tok-b3-sync');
  assert.throws(
    () => runInTenant(() => agentCreateNote(syncOnly as never, 'rest_api', { content: 'x' })),
    (error: unknown) => (error as { code?: string }).code === 'insufficient_scope',
    '同步设备能力不得用于 Agent 写入',
  );
  insertDirect('captures', captureRow('cap-b3-sync-del'));
  assert.throws(
    () => runInTenant(() => agentDeleteNote(syncOnly as never, 'rest_api', 'cap-b3-sync-del', true)),
    (error: unknown) => (error as { code?: string }).code === 'insufficient_scope',
    '同步设备能力不得用于永久删除',
  );
  assert.equal(count('captures', 'id = ?', 'cap-b3-sync-del'), 1, '被拒绝的删除不得产生副作用');
});
