import { closeHarness } from '../_harness.ts';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const db = await import('../../../src/db/db.ts');
const { allowLocalWebAccess } = await import('../../../src/server/auth.ts');
const { createApp } = await import('../../../src/server/app.ts');

const keys = ['SHINIAN_ALLOWED_HOSTS', 'SHINIAN_SECURE_COOKIE', 'SHINIAN_REQUIRE_LOGIN',
  'SHINIAN_OWNER_USERNAME', 'SHINIAN_OWNER_PASSWORD', 'SHINIAN_RESET_OWNER_PASSWORD'];
const original = new Map(keys.map((key) => [key, process.env[key]]));
for (const key of keys) delete process.env[key];
after(() => {
  closeHarness();
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

test('本机直入只允许直接连接回环监听器的请求，代理、对外部署和显式登录开关均要求登录', () => {
  const headers = { host: 'localhost:3000' };
  assert.equal(allowLocalWebAccess('127.0.0.1', '127.0.0.1', headers), true);
  assert.equal(allowLocalWebAccess('::1', '::1', { host: '[::1]:3000' }), true);
  for (const host of ['0.0.0.0', '::', '192.0.2.1']) {
    assert.equal(allowLocalWebAccess(host, '127.0.0.1', headers), false);
  }
  for (const address of [undefined, '192.0.2.2', '::ffff:192.0.2.2']) {
    assert.equal(allowLocalWebAccess('127.0.0.1', address, headers), false);
  }
  for (const name of ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip']) {
    assert.equal(allowLocalWebAccess('127.0.0.1', '127.0.0.1', { ...headers, [name]: 'localhost' }), false);
  }
  for (const [key, value] of [['SHINIAN_SECURE_COOKIE', '1'], ['SHINIAN_REQUIRE_LOGIN', '1'],
    ['SHINIAN_ALLOWED_HOSTS', 'localhost,example.test']]) {
    process.env[key] = value;
    try { assert.equal(allowLocalWebAccess('127.0.0.1', '127.0.0.1', headers), false); }
    finally { delete process.env[key]; }
  }
});

test('直入不签发可转用的会话，受保护 API 校验账号，注销后读写均被拒绝', async () => {
  const username = 'synthetic';
  const password = randomUUID();
  Object.assign(process.env, { SHINIAN_OWNER_USERNAME: username, SHINIAN_OWNER_PASSWORD: password });
  const core = await createApp({
    runtimeMode: 'web', host: '127.0.0.1', port: 0, offlineOnly: true, clientDir: null,
    database: {
      controlDbPath: db.controlPath, tenantDbPath: db.tenantPath, resourceDir: db.resourceDir,
      backupDir: db.backupDir, migrationsDir: db.tenantMigrationsDir, controlMigrationsDir: db.controlMigrationsDir,
      keyProvider: null,
    },
  });
  try {
    const api = (path: string, payload?: object, headers: Record<string, string> = {}) =>
      fetch('http://127.0.0.1:' + core.port + '/api' + path, {
        method: payload === undefined ? 'GET' : 'POST',
        headers: payload === undefined ? headers : { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
    const local = await api('/session/create', {});
    assert.equal(local.status, 200);
    assert.equal(local.headers.has('set-cookie'), false);
    assert.equal((await api('/captures')).status, 200);
    assert.equal((await api('/captures', undefined, { 'x-forwarded-proto': 'https' })).status, 401);
    process.env.SHINIAN_REQUIRE_LOGIN = '1';
    assert.equal((await api('/captures')).status, 401);
    assert.equal((await api('/captures', { rawText: '未经授权' })).status, 401);
    assert.equal((await api('/session/create', { username, password: randomUUID() })).status, 401);
    const signed = await api('/session/create', { username, password });
    assert.equal(signed.status, 200);
    const setCookie = signed.headers.get('set-cookie');
    assert.ok(setCookie && /HttpOnly/i.test(setCookie));
    const cookie = setCookie.split(';')[0];
    const own = await api('/captures', undefined, { cookie });
    assert.equal(own.status, 200);
    assert.deepEqual((await own.json()).captures, []);
    assert.equal((await api('/session/destroy', {}, { cookie })).status, 200);
    assert.equal((await api('/captures', undefined, { cookie })).status, 401);
    assert.equal((await api('/captures', { rawText: '已注销' }, { cookie })).status, 401);
  } finally {
    await core.close();
  }
});
