import { strict as assert } from 'node:assert';
import http from 'node:http';
import { test } from 'node:test';
import fastify from 'fastify';
import { listenForHttp } from '../../src/core/loopbackHttp.ts';
import { listenFixture } from '../loopbackHttp.ts';

test('动态回环端口可直接 Fetch，Fastify 遇到端口占用会重选，原监听者保持可用', async () => {
  const first = http.createServer((_req, reply) => reply.end('first'));
  const second = fastify();
  second.get('/', () => 'second');
  try {
    await listenFixture(first);
    const occupied = first.address();
    assert.ok(occupied && typeof occupied === 'object');
    let attempts = 0;
    await listenForHttp('127.0.0.1', 0, async ({ host, port }) => {
      assert.ok(port >= 49_152 && port <= 65_535);
      assert.equal(host, '127.0.0.1');
      await second.listen({ host, port: ++attempts === 1 ? occupied.port : port });
    });
    assert.ok(attempts > 1);
    const other = second.server.address();
    assert.ok(other && typeof other === 'object');
    assert.notEqual(occupied.port, other.port);
    for (const [address, body] of [[occupied, 'first'], [other, 'second']] as const) {
      assert.equal(await (await fetch('http://127.0.0.1:' + address.port)).text(), body);
    }
  } finally {
    await second.close();
    if (first.listening) await new Promise<void>(resolve => first.close(() => resolve()));
  }
});

test('显式端口和对外监听不擅自改端口，其他启动错误不重试', async () => {
  for (const [host, port, code] of [
    ['127.0.0.1', 3456, 'EADDRINUSE'],
    ['0.0.0.0', 0, 'EACCES'],
    ['127.0.0.1', 0, 'EINVAL'],
  ] as const) {
    const error = Object.assign(new Error(code), { code });
    let calls = 0;
    await assert.rejects(listenForHttp(host, port, async options => {
      calls++;
      if (code !== 'EINVAL') assert.deepEqual(options, { host, port });
      throw error;
    }), err => err === error);
    assert.equal(calls, 1);
  }
});

test('端口一直不可用时有重试上限，保留最后一次绑定错误', async () => {
  let count = 0;
  await assert.rejects(listenForHttp('::1', 0, async options => {
    assert.equal(options.host, '::1');
    assert.ok(options.port >= 49_152 && options.port <= 65_535);
    throw Object.assign(new Error('reserved ' + ++count), { code: 'EACCES' });
  }), /reserved 16/);
  assert.equal(count, 16);
});
