import test from 'node:test';
import assert from 'node:assert/strict';
import { DevicePairings } from '../../src/core/syncDevicePairings.ts';
import { assertPullPage, assertPushReceipt } from '../../src/core/syncReceipts.ts';
import { normalizeServerOrigin, resolveCredentials, resolveTarget } from '../../src/core/syncConnection.ts';

test('P01 配对码按工作空间与主人隔离，只可兑换一次，替换、撤销、到期、重启后失效', () => {
  let now = 1000;
  const pairing = new DevicePairings(() => now);
  const first = pairing.issue('a');
  assert.equal(first.expiresAt, now + 300_000);
  assert.match(first.code, /^[2-9A-HJ-NP-Z]{4}(-[2-9A-HJ-NP-Z]{4}){2}$/);
  assert.equal(pairing.redeem('b', first.code), 'invalid');
  assert.equal(pairing.cancel('b', first.pairingId), false);
  assert.equal(new DevicePairings(() => now).redeem('a', first.code), 'invalid');
  assert.equal(pairing.redeem('a', first.code.toLowerCase().replaceAll('-', ' ')), 'accepted');
  assert.equal(pairing.redeem('a', first.code), 'invalid');
  const expired = pairing.issue('a');
  now = expired.expiresAt;
  assert.equal(pairing.redeem('a', expired.code), 'invalid');
  const previous = pairing.issue('a');
  const next = pairing.issue('a');
  assert.equal(pairing.redeem('a', previous.code), 'invalid');
  assert.equal(pairing.cancel('a', previous.pairingId), false);
  assert.equal(pairing.cancel('a', next.pairingId), true);
  assert.equal(pairing.redeem('a', next.code), 'invalid');
  const locked = pairing.issue('a');
  for (let i = 0; i < 4; i++) assert.equal(pairing.redeem('a', 'incorrect'), 'invalid');
  assert.equal(pairing.redeem('a', 'incorrect'), 'locked');
  assert.equal(pairing.redeem('a', locked.code), 'invalid');
  assert.equal(pairing.current('a'), null);
});

test('P02 更换协议、主机、端口或服务路径，不解密旧令牌，不继承内网许可', () => {
  const old = { server_url: 'https://example.org/app', token_cipher: 'cipher', allow_local: 1 };
  const raw = 'shn_synthetic_sync_client_token';
  let decrypted = 0;
  const decrypt = () => { decrypted++; return raw; };
  for (const serverUrl of ['http://example.org/app', 'https://other.example/app', 'https://example.org:9443/app', 'https://example.org/app2']) {
    assert.throws(() => resolveCredentials(old, { serverUrl }, decrypt), /变更/);
    assert.equal(resolveTarget(old, { serverUrl }).allowLocal, false);
    assert.equal(resolveCredentials(old, { serverUrl, token: raw }, decrypt).allowLocal, false);
  }
  assert.equal(decrypted, 0);
  const same = resolveCredentials(old, { serverUrl: 'https://EXAMPLE.org:443/app/' }, decrypt);
  assert.equal(same.token, raw);
  assert.equal(decrypted, 1);
  for (const raw of ['https://u:p@example.org', 'https://a.example/?auth=token', 'https://a.example#anchor', 'file:///test']) {
    assert.throws(() => normalizeServerOrigin(raw));
  }
});

test('P03 逐项凭据缺项、重复、错配、矛盾或操作不符，一律保留发送窗口', () => {
  const sent = new Map([['capture:one', { op: 'upsert' as const }], ['capture:two', { op: 'delete' as const }]]);
  const one = { entityType: 'capture' as const, entityId: 'one', status: 'applied' as const };
  const two = { entityType: 'capture' as const, entityId: 'two', status: 'skipped_deleted' as const };
  const good = { applied: 1, skipped: 1, itemResults: [two, one], conflicts: [], rejected: [] };
  assertPushReceipt(sent, good);
  assertPushReceipt(sent, { ...good, applied: 0, skipped: 2, itemResults: [two, { ...one, status: 'skipped_identical' }] });
  for (const response of [
    {}, { ...good, itemResults: undefined }, { ...good, itemResults: [] }, { ...good, itemResults: [one] },
    { ...good, itemResults: [one, one] }, { ...good, itemResults: [one, two, two] },
    { ...good, itemResults: [one, { ...two, entityId: 'missing' }] },
    { ...good, itemResults: [{ ...one, status: 'skipped_deleted' }, two], skipped: 2, applied: 0 },
    { ...good, itemResults: [one, { ...two, status: 'skipped_identical' }] },
    { ...good, itemResults: [one, { ...two, status: 'unrecognized' }] },
    { ...good, itemResults: [{ ...one, status: 'conflict' }, two], applied: 0 },
    { ...good, itemResults: [{ ...one, status: 'rejected' }, two], applied: 0, skipped: 2 },
    { ...good, conflicts: [one] }, { ...good, rejected: [two] }, { ...good, applied: 2 },
  ]) assert.throws(() => assertPushReceipt(sent, response as typeof good), /待上传记录已保留/);
});

test('P04 拉取允许重排和折叠，拒绝跳过空页、回退、分页卡住及重复实体', () => {
  const row = { entityType: 'capture' as const, entityId: 'c', seq: 3, coveredSeq: 6, op: 'upsert' as const, data: { id: 'c' } };
  const page = { changes: [row, { ...row, entityId: 'b', seq: 2 }], nextCursor: 3, latestSeq: 6, hasMore: true };
  assertPullPage(page, 0, ['capture']);
  assertPullPage({ changes: [], nextCursor: 3, latestSeq: 3, hasMore: false }, 3, ['capture']);
  for (const broken of [
    { ...page, changes: [] }, { ...page, nextCursor: 0 }, { ...page, nextCursor: 7 }, { ...page, nextCursor: 4 },
    { ...page, changes: [{ ...row, coveredSeq: 7 }] }, { ...page, changes: [row, row] },
    { ...page, changes: [{ ...row, data: null }] }, { ...page, hasMore: false },
    { ...page, changes: [{ ...row, entityType: 'private_table' }] },
    { ...page, changes: [], nextCursor: 1 },
  ]) assert.throws(() => assertPullPage(broken as typeof page, 1, ['capture']), /本页未应用/);
});
