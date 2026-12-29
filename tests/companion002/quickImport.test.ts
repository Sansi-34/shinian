import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import api, { ApiError } from '../../src/client/api.ts';

const url = 'https://example.invalid/reading';
const input = { url, description: '笔'.repeat(2000), fallbackToBookmark: true };
const outcome = { resource: { id: 'test', extractionStatus: 'failed' }, duplicate: false };

function intercept(t: TestContext, ...responses: (Response | Error)[]) {
  const calls: Record<string, unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (target: string, init: RequestInit) => {
    assert.equal(target, '/api/resources/import-url');
    assert.equal(init.method, 'POST');
    calls.push(JSON.parse(String(init.body)));
    const response = responses.shift();
    if (response instanceof Error) throw response;
    assert.ok(response, '不应重复提交');
    return response;
  });
  return calls;
}

test('速记和联网卡片仅在确认正文未入库后才转存链接，完整保留 2000 字备注', async t => {
  const errors = [
    [502, 'fetch_failed'], [415, 'unsupported_content_type'], [413, 'resource_too_large'],
  ] as const;
  const calls = intercept(t, ...errors.flatMap(([status, error]) => [
    Response.json({ error }, { status }), Response.json(outcome, { status: 201 }),
  ]));
  const body = { url, description: input.description };
  for (const _ of errors) {
    assert.deepEqual(await api.importUrlResource(input), outcome);
    assert.deepEqual(calls.splice(0), [body, { ...body, noFetch: true }]);
  }
});

test('断线、未授权、未知错误及不完整结果均不补发写请求', async t => {
  const errors = [
    new TypeError('disconnected'), Response.json({ error: 'auth' }, { status: 401 }),
    Response.json({ error: 'fetch_failed' }, { status: 500 }),
    Response.json({ error: 'other_error' }, { status: 502 }), new Response(''),
    Response.json({ duplicate: false }), Response.json({ resource: { id: 'test' } }),
  ];
  const calls = intercept(t, ...errors);
  for (let i = 0; i < errors.length; i++) {
    await assert.rejects(api.importUrlResource(input));
    assert.equal(calls.length, i + 1);
    assert.equal(calls[i].noFetch, undefined);
  }
});

test('只存链接及手动确认流程不自动重试，已有资料保留重复标记', async t => {
  const failed = () => Response.json({ error: 'fetch_failed' }, { status: 502 });
  const calls = intercept(t, failed(), failed(), Response.json({ ...outcome, duplicate: true }));
  await assert.rejects(api.importUrlResource({ url }), ApiError);
  await assert.rejects(api.importUrlResource({ ...input, noFetch: true }), ApiError);
  assert.equal((await api.importUrlResource(input)).duplicate, true);
  assert.deepEqual(calls.map(c => c.noFetch), [undefined, true, undefined]);
});

test('超长网址或备注在提交前提示，不截断入库', async t => {
  const calls = intercept(t);
  for (const invalid of [{ url: url + 'a'.repeat(2000) }, { url, description: '记'.repeat(2001) }]) {
    await assert.rejects(api.importUrlResource(invalid), (err: unknown) =>
      err instanceof ApiError && err.body.error === 'resource_field_too_long');
  }
  assert.equal(calls.length, 0);
});
