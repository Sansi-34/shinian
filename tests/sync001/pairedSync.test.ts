import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SentPushSnapshotMeta } from '../../src/core/syncQuarantinePolicy.ts';
import {
  startDualServerFixture, cloudBaseUrl, cloudRwToken, desktopBaseUrl, desktopHeaders, bearerHeaders, dbMod,
} from './dualServerFixture.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));

async function loginCloud() {
  const res = await fetch(cloudBaseUrl + '/api/session/create', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'cloud_owner', password: 'Cloud_Sync_Password_2026!' }),
  });
  assert.equal(res.status, 200);
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  assert.ok(cookie);
  return (url: string, method = 'GET', body?: object, extra: Record<string, string> = {}) =>
    fetch(cloudBaseUrl + '/api/settings/' + url, {
      method, headers: { cookie, ...(body && { 'Content-Type': 'application/json' }), ...extra },
      body: body ? JSON.stringify(body) : undefined,
    });
}

type Pairing = { pairingId: string; expiresAt: number; code: string };
type PairedDevice = {
  token: { id: string; name: string; scopes: string[] };
  secretToken: string; workspaceId: string; protocolVersion: string;
};

const desktopSync = (path = '', method = 'GET', data?: object) => fetch(desktopBaseUrl + '/api/settings/sync' + path, {
  method, headers: desktopHeaders(), body: data ? JSON.stringify(data) : undefined,
});

before(async () => {
  await startDualServerFixture();
  // 主动执行每轮同步，避免定时器在模拟断网或切换地址时引入竞态。
  const { stopSyncScheduler } = await import('../../src/server/syncEngineService.ts');
  stopSyncScheduler();
  const bind = await desktopSync('', 'PATCH', { serverUrl: cloudBaseUrl, token: cloudRwToken, allowLocal: true });
  assert.equal(bind.status, 200);
  const initial = await desktopSync('/now', 'POST', {});
  assert.equal((await initial.json() as { summary: { ok: boolean } }).summary.ok, true);
});

test('S07 仅 Web 主人能签发与兑换，错误锁定、撤回、单次消费及设备撤销', async () => {
  const owner = await loginCloud();
  const phone = await loginCloud();
  const route = 'sync/pairings';
  const endpoint = cloudBaseUrl + '/api/settings/' + route;
  const issue = async () => {
    const r = await owner(route, 'POST', {});
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const data = await r.json() as Pairing;
    assert.deepEqual(Object.keys(data).sort(), ['code', 'expiresAt', 'pairingId']);
    return data;
  };
  const redeem = (code: string) => phone(route + '/redeem', 'POST', { code, deviceName: '手机甲' });
  assert.equal((await fetch(endpoint, { method: 'POST' })).status, 401);
  assert.equal((await fetch(endpoint, { method: 'POST', headers: bearerHeaders(cloudRwToken), body: '{}' })).status, 401);
  assert.equal((await owner(route, 'POST', {}, { Authorization: 'Bearer ' + cloudRwToken })).status, 403);
  assert.equal((await owner(route, 'POST', {}, { Origin: 'https://other.example' })).status, 403);
  assert.equal((await desktopSync('/pairings', 'POST', {})).status, 403);
  const old = await issue();
  const current = await issue();
  assert.equal((await redeem(old.code)).status, 400);
  const visible = await (await owner('sync/devices')).text();
  assert.ok(!visible.includes(current.code));
  assert.equal(JSON.parse(visible).pending.pairingId, current.pairingId);
  assert.equal((await fetch(endpoint + '/redeem', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: current.code, deviceName: '未登录的手机' }),
  })).status, 401);
  assert.equal((await owner(route + '/' + current.pairingId, 'DELETE')).status, 200);
  assert.equal((await redeem(current.code)).status, 400);
  const blocked = await issue();
  for (let i = 0; i < 4; i++) assert.equal((await redeem('wrong')).status, 400);
  assert.equal((await redeem('wrong')).status, 429);
  assert.equal((await redeem(blocked.code)).status, 400);

  const pair = await issue();
  assert.equal((await phone(route + '/redeem', 'POST', { code: pair.code, deviceName: '   ' })).status, 400);
  const attempts = await Promise.all([redeem(pair.code), redeem(pair.code)]);
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 400]);
  const accepted = attempts.find((r) => r.ok)!;
  assert.equal(accepted.headers.get('cache-control'), 'no-store');
  const device = await accepted.json() as PairedDevice;
  assert.deepEqual(device.token.scopes, ['read', 'write', 'sync']);
  assert.equal(device.token.name, '手机甲');
  assert.equal(device.protocolVersion, 'shinian-sync-v1');
  assert.ok(device.secretToken.startsWith('shn_'));
  const headers = bearerHeaders(device.secretToken);
  const statusUrl = cloudBaseUrl + '/api/agent/v1/sync/status';
  const status = await fetch(statusUrl, { headers });
  assert.equal(status.headers.get('x-shinian-workspace-id'), device.workspaceId);
  const state = await status.json() as { workspaceId: string; canPush: boolean };
  assert.equal(state.workspaceId, device.workspaceId);
  assert.equal(state.canPush, true);
  const loop = { serverUrl: cloudBaseUrl, token: device.secretToken, allowLocal: true };
  const selfProbe = await (await owner('sync/test', 'POST', loop)).json() as { ok: boolean; error?: string };
  assert.equal(selfProbe.ok, false);
  assert.match(selfProbe.error!, /本工作空间/);
  assert.equal((await owner('sync', 'PATCH', loop)).status, 400);
  const list = await (await owner('sync/devices')).text();
  assert.ok(!list.includes(device.secretToken) && !list.includes(pair.code));
  assert.equal(JSON.parse(list).pending, null);
  assert.equal(JSON.parse(list).devices.filter((item: { name: string }) => item.name === '手机甲').length, 1);
  assert.equal((await owner('agent-tokens/' + device.token.id + '/revoke', 'POST', {})).status, 200);
  assert.equal((await fetch(statusUrl, { headers })).status, 401);
  assert.equal((await redeem(pair.code)).status, 400);
});

test('S08 手机模拟端与桌面跨 200 条分页收敛，混合拒绝不误报，工作空间不符时云端拒写', async () => {
  const phone = await loginCloud();
  const pair = await (await phone('sync/pairings', 'POST', {})).json() as Pairing;
  const device = await (await phone('sync/pairings/redeem', 'POST', { code: pair.code, deviceName: '手机乙' })).json() as PairedDevice;
  const send = (changes: unknown[], workspaceId = device.workspaceId) =>
    fetch(cloudBaseUrl + '/api/agent/v1/sync/push', {
      method: 'POST', headers: bearerHeaders(device.secretToken, { 'x-shinian-workspace-id': workspaceId }),
      body: JSON.stringify({ changes }),
    });
  const changes = Array.from({ length: 201 }, (_, i) => {
    const id = 'phone-offline-' + i;
    return { entityType: 'capture', entityId: id, op: 'upsert', revision: 1,
      data: { id, raw_text: '手机离线原文 ' + i, kind: 'thought', revision: 1, created_at: 10 + i, updated_at: 10 + i, archived_at: null } };
  });
  assert.equal((await send(changes, 'ws_wrong')).status, 409);
  const bad = { entityType: 'capture', entityId: 'phone-missing', op: 'upsert', data: null };
  const pushed = await (await send([...changes, bad])).json() as {
    applied: number; skipped: number; itemResults: { status: string; entityId: string }[]; rejected: unknown[];
  };
  assert.equal(pushed.applied, 201);
  assert.equal(pushed.skipped, 1);
  assert.equal(pushed.rejected.length, 1);
  assert.equal(pushed.itemResults.length, 202);
  assert.equal(pushed.itemResults.find((r) => r.entityId === bad.entityId)?.status, 'rejected');
  const retry = await (await send(changes)).json() as typeof pushed;
  assert.equal(retry.applied, 0);
  assert.equal(retry.itemResults.filter((r) => r.status === 'skipped_identical').length, 201);
  for (let run = 0; run < 2; run++) {
    const { summary } = await (await desktopSync('/now', 'POST', {})).json() as { summary: { ok: boolean; pulled: number; message: string } };
    assert.equal(summary.ok, true, summary.message);
    if (run === 1) assert.equal(summary.pulled, 0);
    const copies = dbMod.defaultTenant.prepare("SELECT id, raw_text FROM captures WHERE id LIKE 'phone-offline-%'").all() as Array<{ id: string; raw_text: string }>;
    assert.equal(copies.length, 201);
    const byId = new Map(copies.map((row) => [row.id, row.raw_text]));
    for (const change of changes) assert.equal(byId.get(change.entityId), change.data.raw_text);
  }
  // 同一条念头两端都离线修改。手机经配对通道上传，电脑保全未推送的原文，手机回拉两份版本。
  const record = changes[0]!;
  const localText = '电脑离线补充的一段完整原文';
  const remoteText = '手机在路上补充的另一段原文';
  const edit = await fetch(desktopBaseUrl + '/api/captures/' + record.entityId, {
    method: 'PATCH', headers: desktopHeaders(), body: JSON.stringify({ rawText: localText, revision: 1 }),
  });
  assert.equal(edit.status, 200);
  const update = await send([{ ...record, revision: 2, baseRevision: 1, data: {
    ...record.data, raw_text: remoteText, revision: 2, updated_at: 999,
  } }]);
  assert.equal((await update.json() as { applied: number }).applied, 1);
  const merged = await (await desktopSync('/now', 'POST', {})).json() as {
    summary: { ok: boolean; conflicts: number };
    status: { unresolvedConflicts: Array<{ entityId: string; conflictCopyId: string | null }> };
  };
  assert.equal(merged.summary.ok, true);
  assert.equal(merged.summary.conflicts, 1);
  const copyId = merged.status.unresolvedConflicts.find((item) => item.entityId === record.entityId)?.conflictCopyId;
  assert.ok(copyId);
  const pull = await fetch(cloudBaseUrl + '/api/agent/v1/sync/pull?cursor=0&limit=500', {
    headers: bearerHeaders(device.secretToken, { 'x-shinian-workspace-id': device.workspaceId }),
  });
  assert.equal(pull.status, 200);
  const phoneData = await pull.json() as { changes: Array<{ entityId: string; data: { raw_text?: string } | null }> };
  const mobileText = (id: string) => phoneData.changes.find((item) => item.entityId === id)?.data?.raw_text;
  assert.equal(mobileText(record.entityId), remoteText);
  assert.ok(mobileText(copyId)?.includes(localText));
  assert.equal((await phone('agent-tokens/' + device.token.id + '/revoke', 'POST', {})).status, 200);
  assert.equal((await send(changes)).status, 401);
});

test('S09 测试连接与换服隔离，保护令牌、游标、待推送原文和自动同步开关', async () => {
  const old = await (await desktopSync()).json() as { bindingId: string; workspaceId: string; serverUrl: string; lastPulledSeq: number };
  assert.equal(old.serverUrl, cloudBaseUrl);
  assert.ok(old.workspaceId && old.lastPulledSeq > 0);
  const db = dbMod.defaultTenant;
  const state = () => db.prepare('SELECT * FROM sync_remote_state').get() as Record<string, unknown>;
  const original = state();
  const authSeen: string[] = [];
  const token = 'shn_' + randomBytes(24).toString('hex');
  const expected = 'ws_synthetic_second_workspace';
  let id = expected;
  let error = 0;
  let pushes = 0;
  let pulls = 0;
  let delayStatus = false;
  let notifyProbe: (() => void) | undefined;
  const server = createServer((req, res) => {
    authSeen.push(req.headers.authorization ?? '');
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('x-shinian-workspace-id', id);
    if (error) {
      res.writeHead(error);
      res.end(JSON.stringify({ message: req.headers.authorization }));
    } else if (req.url?.endsWith('/sync/status')) {
      if (delayStatus) {
        notifyProbe?.();
        return;
      }
      res.end(JSON.stringify({ protocolVersion: 'shinian-sync-v1', workspaceId: id, latestSeq: 0, canPush: true }));
    } else if (req.url?.includes('/sync/pull')) {
      pulls++;
      res.end(JSON.stringify({ changes: [], nextCursor: 0, latestSeq: 0, hasMore: false }));
    } else {
      pushes++;
      // 无逐项回执的 200 绝不能确认整批。
      res.end(JSON.stringify({ applied: 1, skipped: 0, conflicts: [], latestSeq: 1 }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const serverUrl = 'http://127.0.0.1:' + address.port;
    const testDraft = async (draft: object) => (await desktopSync('/test', 'POST', draft)).json() as Promise<{
      ok: boolean; workspaceId?: string; error?: string;
    }>;
    const patch = (draft: object) => desktopSync('', 'PATCH', draft);
    const target = { serverUrl, allowLocal: true };
    assert.equal((await testDraft(target)).ok, false);
    assert.equal((await patch(target)).status, 400);
    assert.equal((await patch({ ...target, token, enabled: true })).status, 400);
    assert.equal(authSeen.length, 0, '禁止把已保存的令牌发给候选地址');
    const draft = { ...target, token };
    error = 500;
    const failed = await testDraft(draft);
    assert.equal(failed.ok, false);
    assert.ok(!JSON.stringify(failed).includes(token));
    assert.equal((await patch(draft)).status, 400);
    error = 0;
    const probe = await testDraft(draft);
    assert.ok(probe.ok);
    assert.equal(probe.workspaceId, expected);
    assert.equal((await patch(draft)).status, 400);
    assert.equal((await patch({ ...draft, confirmWorkspaceId: 'ws_other' })).status, 400);
    assert.deepEqual(state(), original);
    assert.equal(pulls + pushes, 0);
    const confirmed = { ...draft, confirmWorkspaceId: expected };
    const saved = await patch(confirmed);
    assert.equal(saved.status, 200);
    const body = await saved.text();
    assert.ok(!body.includes(token) && !body.includes(cloudRwToken));
    const config = JSON.parse(body);
    assert.equal(config.workspaceId, expected);
    assert.notEqual(config.bindingId, old.bindingId);
    const stale = { expectedBindingId: old.bindingId };
    assert.equal((await patch({ clearToken: true, ...stale })).status, 409);
    assert.equal((await desktopSync('/now', 'POST', stale)).status, 409);
    assert.equal((await desktopSync('/quarantine/old/action', 'POST', { action: 'revalidate_retry', ...stale })).status, 409);
    assert.equal(config.enabled, false);
    assert.equal(config.lastPulledSeq + config.lastPushedSeq, 0);
    assert.equal(config.lastSyncAt, null);
    assert.equal(pulls + pushes, 0, '首次绑定本身不得上传历史记录');

    db.prepare("INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, 'thought', 1, 1, 1)")
      .run('offline-before-switch', '换服后仍能找回的本地草稿');
    const run = async () => (await desktopSync('/now', 'POST', {})).json() as Promise<{
      summary: { ok: boolean; message: string }; status: { enabled: boolean; pendingPushCount: number; lastPushedSeq: number };
    }>;
    const incomplete = await run();
    assert.equal(incomplete.summary.ok, false);
    assert.match(incomplete.summary.message, /未完整确认/);
    assert.equal(incomplete.status.lastPushedSeq, 0);
    assert.ok(incomplete.status.pendingPushCount > 0);
    assert.equal(pushes, 1);

    assert.equal((await patch({ enabled: true })).status, 200);
    id = 'ws_replaced';
    const mismatch = await run();
    assert.equal(mismatch.summary.ok, false);
    assert.match(mismatch.summary.message, /工作空间/);
    assert.equal(mismatch.status.enabled, false);
    assert.equal((await testDraft(draft)).ok, false);
    assert.equal((await patch({ ...draft, confirmWorkspaceId: id })).status, 400);
    assert.equal(pushes, 1, '同一 URL 换库后不可再上传');
    id = expected;
    assert.equal((await patch({ enabled: true })).status, 200);
    error = 401;
    const revoked = await run();
    assert.equal(revoked.summary.ok, false);
    assert.equal(revoked.status.enabled, false);
    assert.equal(revoked.status.lastPushedSeq, 0);
    assert.equal(revoked.status.pendingPushCount, incomplete.status.pendingPushCount);
    assert.ok(!JSON.stringify(revoked).includes(token));
    assert.deepEqual(db.prepare('SELECT raw_text FROM captures WHERE id = ?').get('offline-before-switch'),
      { raw_text: '换服后仍能找回的本地草稿' });

    // 验证在途保存遇到另一窗口解除配对时，不能复活旧令牌。
    error = 0;
    delayStatus = true;
    const pending = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('状态校验未发起')), 5000);
      notifyProbe = () => { clearTimeout(timer); resolve(); };
    });
    const lateSave = patch(confirmed);
    await pending;
    const clear = await patch({ clearToken: true });
    assert.equal(clear.status, 200);
    assert.equal((await lateSave).status, 400);
    assert.equal(state().token_cipher, null);
    assert.equal(state().enabled, 0);
    assert.equal((await desktopSync('/now', 'POST', {})).status, 400);
    assert.ok(authSeen.every((value) => value === 'Bearer ' + token));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('S10 Android 联调样例匹配真实签发、状态头、响应字段和多状态乱序逐项回执', async () => {
  const sample = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'android-0.1.6.json'), 'utf8'));
  const owner = await loginCloud();
  const pair = await (await owner('sync/pairings', 'POST', {})).json() as Pairing;
  const device = await (await owner('sync/pairings/redeem', 'POST', { ...sample.redeemRequest, code: pair.code })).json() as PairedDevice;
  try {
    assert.deepEqual(Object.keys(device).sort(), Object.keys(sample.redeemResponse).sort());
    assert.deepEqual(Object.keys(device.token).sort(), Object.keys(sample.redeemResponse.token).sort());
    assert.equal(device.token.name, sample.redeemRequest.deviceName);
    assert.deepEqual(device.token.scopes, sample.redeemResponse.token.scopes);
    const headers = bearerHeaders(device.secretToken, { 'x-shinian-workspace-id': device.workspaceId });
    const url = cloudBaseUrl + '/api/agent/v1/sync/';
    const response = await fetch(url + 'status', { headers });
    const status = await response.json() as typeof sample.statusResponse;
    assert.deepEqual(Object.keys(status).sort(), Object.keys(sample.statusResponse).sort());
    assert.deepEqual(status.entityTypes, sample.statusResponse.entityTypes);
    assert.equal(status.canPush, true);
    assert.equal(status.workspaceId, device.workspaceId);
    assert.equal(status.protocolVersion, sample.statusResponse.protocolVersion);
    const push = await fetch(url + 'push', { method: 'POST', headers, body: JSON.stringify(sample.pushRequest) });
    assert.equal(push.status, 200);
    assert.equal(push.headers.get('x-shinian-workspace-id'), device.workspaceId);
    const result = await push.json() as typeof sample.pushResponse;
    assert.deepEqual({ ...result, latestSeq: result.latestSeq - status.latestSeq }, sample.pushResponse);
    const { assertPushReceipt } = await import('../../src/core/syncReceipts.ts');
    const { reconcilePushBatchResponse } = await import('../../src/core/syncQuarantinePolicy.ts');
    const sentEntries = new Map<string, SentPushSnapshotMeta>();
    for (const [i, change] of sample.pushRequest.changes.entries()) {
      sentEntries.set(change.entityType + ':' + change.entityId, {
        entityType: change.entityType, entityId: change.entityId, op: change.op, revision: change.revision ?? 1,
        hash: null, windowSeq: i + 1, coveredSeq: i + 1, baseRevision: 0, baseHash: null, dirtyLogCount: 1, localState: null,
      });
    }
    assertPushReceipt(sentEntries, result);
    const outcome = reconcilePushBatchResponse({ ...result, sentEntries, baselineOf: () => null });
    assert.deepEqual(Array.from(sentEntries.keys()).filter((key) => !outcome.ackedKeys.includes(key)).sort(), sample.expectedPendingKeys);
  } finally {
    await owner('agent-tokens/' + device.token.id + '/revoke', 'POST', {});
  }
});

test('S11 旧令牌显式配对保留只读范围，禁用或撤销阻止配对并关闭事件流', async () => {
  const owner = await loginCloud();
  const created = await owner('agent-tokens', 'POST', { name: '只读联调设备', scopes: ['read'] });
  assert.equal(created.status, 201);
  const { secretToken, token } = await created.json() as Pick<PairedDevice, 'secretToken' | 'token'>;
  const headers = bearerHeaders(secretToken);
  const base = cloudBaseUrl + '/api/agent/v1/sync/';
  const record = 'agent-tokens/' + token.id;
  const pair = () => owner(record + '/pair-sync', 'POST', {});
  assert.equal((await fetch(base + 'status', { headers })).status, 403);
  assert.equal((await owner(record + '/pair-sync', 'POST', {}, headers)).status, 403);
  assert.equal((await owner(record, 'PATCH', { enabled: false })).status, 200);
  const blocked = await pair();
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json() as { error: string }).error, 'token_disabled');
  await owner(record, 'PATCH', { enabled: true });
  const paired = await (await pair()).json() as { token: PairedDevice['token']; alreadyPaired: boolean };
  assert.deepEqual(paired.token.scopes, ['read', 'sync']);
  assert.equal(paired.alreadyPaired, false);
  assert.equal((await (await pair()).json() as typeof paired).alreadyPaired, true);
  const status = await fetch(base + 'status', { headers });
  assert.equal((await status.json() as { canPush: boolean }).canPush, false);
  assert.equal((await fetch(base + 'push', { method: 'POST', headers, body: '{"changes":[]}' })).status, 403);

  const stream = await fetch(base + 'events', { headers, signal: AbortSignal.timeout(8000) });
  assert.equal(stream.status, 200);
  const reader = stream.body!.getReader();
  try {
    const ready = await reader.read();
    assert.match(new TextDecoder().decode(ready.value), /event: ready/);
    assert.equal((await owner(record + '/revoke', 'POST', {})).status, 200);
    assert.equal((await pair()).status, 409);
    const change = { entityType: 'capture', entityId: 'after-revoke', op: 'upsert', data: {
      id: 'after-revoke', raw_text: '撤销后的变更', kind: 'thought', revision: 1, created_at: 1, updated_at: 1,
    } };
    const push = await fetch(base + 'push', {
      method: 'POST', headers: bearerHeaders(cloudRwToken), body: JSON.stringify({ changes: [change] }),
    });
    assert.equal((await push.json() as { applied: number }).applied, 1);
    assert.equal((await reader.read()).done, true, '已经撤销的设备不得继续收到变更通知');
  } finally {
    await reader.cancel().catch(() => undefined);
  }
});

test('S12 从旧版升级后未核验的连接暂停，沿用原凭据核对并保存后仍需单独开启', async () => {
  const token = 'shn_' + randomBytes(24).toString('hex');
  const workspaceId = 'ws_migrated_cloud';
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.url ?? '');
    if (req.headers.authorization !== 'Bearer ' + token) {
      res.writeHead(401).end();
      return;
    }
    res.setHeader('x-shinian-workspace-id', workspaceId);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ workspaceId, protocolVersion: 'shinian-sync-v1', latestSeq: 42, canPush: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const serverUrl = 'http://127.0.0.1:' + address.port + '/legacy';
    const { encryptSecret } = await import('../../src/server/aiSettings.ts');
    const db = dbMod.defaultTenant;
    const cipher = dbMod.runWithTenant(db, () => encryptSecret(token, 'shinian:sync-remote-token:v1'));
    db.prepare(`UPDATE sync_remote_state SET server_url = ?, token_cipher = ?, enabled = 1, allow_local = 1,
      last_pulled_seq = 17, last_pushed_seq = 4 WHERE id = 'default'`).run(serverUrl, cipher);

    const get = async () => (await desktopSync()).json() as Promise<{
      enabled: boolean; hasToken: boolean; workspaceId: string | null; bindingId: string;
      lastPulledSeq: number; lastPushedSeq: number;
    }>;
    const initial = await get();
    assert.equal(initial.workspaceId, null);
    assert.equal(initial.hasToken, true);
    assert.equal(initial.enabled, false);
    assert.equal((await desktopSync('', 'PATCH', { enabled: true })).status, 400);
    assert.equal(calls.length, 0);
    const tested = await (await desktopSync('/test', 'POST', {})).json() as { ok: boolean; workspaceId: string };
    assert.equal(tested.ok, true);
    assert.equal(tested.workspaceId, workspaceId);
    assert.deepEqual(await get(), initial, '探测不能隐式核验或修改旧绑定');

    const saved = await desktopSync('', 'PATCH', { expectedBindingId: initial.bindingId, confirmWorkspaceId: workspaceId });
    assert.equal(saved.status, 200);
    const checked = await get();
    assert.equal(checked.enabled, false);
    assert.equal(checked.workspaceId, workspaceId);
    assert.equal(checked.lastPulledSeq, 17);
    assert.equal(checked.lastPushedSeq, 4);
    assert.equal((db.prepare('SELECT token_cipher AS cipher FROM sync_remote_state').get() as { cipher: string }).cipher, cipher);
    assert.equal((await desktopSync('', 'PATCH', { expectedBindingId: checked.bindingId, enabled: true })).status, 200);
    assert.equal((await get()).enabled, true);
    assert.equal((await desktopSync('', 'PATCH', { enabled: false })).status, 200);
    assert.ok(calls.every((url) => url === '/legacy/api/agent/v1/sync/status'));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
