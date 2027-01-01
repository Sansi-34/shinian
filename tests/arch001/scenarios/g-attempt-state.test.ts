import { attemptRow, captureRow, closeHarness, exec, insertDirect, NOW, rows, runInTenant } from '../_harness.ts';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const machine = await import('../../../src/server/domains/attempts/stateMachine.ts');
const { applyClientPush } = await import('../../../src/server/syncEngineService.ts');
const { assertSyncRow } = await import('../../../src/server/sync/apply/assertSyncRow.ts');
const { practiceCreate } = await import('../../../src/server/practiceService.ts');
after(closeHarness);

test('运行时在每个应用连接中复用状态机，兜底拦住未受检 SQL 和替换写入', async () => {
  const { prepareRead } = await import('../../../src/db/db.ts');
  assert.throws(() => runInTenant(() => prepareRead('UPDATE attempts SET state=? RETURNING id')), /不得写入/);
  assert.equal(runInTenant(() => prepareRead('SELECT 1').readonly), true);
  insertDirect('attempts', attemptRow('native-terminal', { state: 'cancelled' }));
  assert.throws(() => exec("UPDATE attempts SET state='done' WHERE id='native-terminal'"), /attempt_state/);
  assert.throws(() => exec("INSERT OR REPLACE INTO attempts(id,step,state) VALUES ('native-terminal','x','todo')"), /attempt_state/);
  assert.throws(() => insertDirect('attempts', attemptRow('native-invalid', { state: 'skipped' })), /attempt_state/);
  insertDirect('captures', captureRow('native-archived', { archived_at: 1 }));
  insertDirect('attempts', attemptRow('native-archive', { capture_id: 'native-archived' }));
  assert.throws(() => exec("UPDATE attempts SET capture_id=NULL, state='done' WHERE id='native-archive'"), /attempt_state/);
  assert.deepEqual(rows("SELECT state FROM attempts WHERE id='native-terminal'"), [{ state: 'cancelled' }]);
  const { insertAttempt } = await import('../../../src/db/attemptWrites.ts');
  assert.equal(runInTenant(() => insertAttempt({
    id: 'native-terminal', state: 'todo', step: 'sample', createdAt: 1, updatedAt: 1,
  }, 'if-absent')), undefined);
});

test('转换表的键、目标和 API 五态白名单不能漂移', async () => {
  const { default: transitions } = await import('../../../src/contracts/attemptTransitions.json', { with: { type: 'json' } });
  assert.deepEqual(Object.keys(transitions), [...machine.ATTEMPT_STATES]);
  for (const to of Object.values(transitions).flat()) assert.equal(machine.isAttemptState(to), true, to);
  assert.deepEqual(transitions.cancelled, []);
});

test('阶段回顾和下一步行动读模型必须原样返回 interrupted', async () => {
  const { collectReviewRangeData, makeReviewRange } = await import('../../../src/server/reviewData.ts');
  const { buildNextAction } = await import('../../../src/server/nextActionService.ts');
  insertDirect('captures', captureRow('read-parent'));
  insertDirect('attempts', attemptRow('read-state', {
    state: 'interrupted', capture_id: 'read-parent', origin: 'review_next_action',
  }));
  runInTenant(() => {
    const range = makeReviewRange({ from: NOW - 1000, to: NOW + 1000, timezone: 'UTC', preset: 'custom' });
    const review = collectReviewRangeData(range).records.find((r) => r.key === 'attempt:read-state');
    assert.deepEqual([review?.state, buildNextAction('read-state')?.state], ['interrupted', 'interrupted']);
  });
});

test('关系补全不能把状态当引用列写入', async () => {
  const { recordPendingRef, completePendingRefs } = await import('../../../src/server/sync/apply/pendingRefs.ts');
  const { referenceRulesOf } = await import('../../../src/server/sync/entities/referencePolicy.ts');
  insertDirect('attempts', attemptRow('guarded-ref', { state: 'cancelled' }));
  insertDirect('captures', captureRow('done'));
  runInTenant(() => {
    recordPendingRef({ entityType: 'attempt', entityId: 'guarded-ref', column: 'state',
      targetTable: 'captures', targetColumn: 'id', targetValue: 'done' });
    const result = completePendingRefs(referenceRulesOf);
    assert.equal(rows("SELECT state FROM attempts WHERE id='guarded-ref'")[0]?.state, 'cancelled');
    assert.equal(result.failures.length, 1);
  });
});

test('独立浏览器模式与同一份五态转换规则一致，包括 interrupted', async () => {
  const { handleLocalRequest } = await import('../../../src/client/standalone/handlers.ts');
  const { loadDb } = await import('../../../src/client/standalone/store.ts');
  const local = loadDb();
  local.captures.push({ id: 'demo', kind: 'thought', archivedAt: null, rawText: 'demo', revision: 1, createdAt: 1, updatedAt: 1 });
  for (const from of machine.ATTEMPT_STATES) for (const to of machine.ATTEMPT_STATES) {
    const res = handleLocalRequest('POST', '/captures/demo/attempts', { state: from, step: 'demo' });
    assert.equal(res.status, 200);
    const row = local.attempts.at(-1)!;
    assert.equal(row.state, from);
    const edit = handleLocalRequest('PATCH', '/attempts/' + row.id, { state: to, revision: 1 });
    const allowed = machine.canTransition(from, to);
    assert.equal(edit.status, allowed ? 200 : 409, from + ' → ' + to);
    assert.equal(row.state, allowed ? to : from);
  }
});

test('五态新建与 API、同步的枚举完全一致，拒绝伪状态', () => {
  for (const state of [...machine.ATTEMPT_STATES, 'doing', 'skipped', '']) {
    const ok = machine.isAttemptState(state);
    const result = practiceCreate.safeParse({ operationId: 'g-valid-operation-uuid-1', step: '实践', state });
    assert.equal(result.success, ok, JSON.stringify(result));
    assert.equal(assertSyncRow('attempt', attemptRow('g-probe', { state })).ok, ok);
  }
});

test('同步 UPSERT 覆盖全部 25 对状态，包括取消后不得复活，坏行不得拖累合法行', () => {
  insertDirect('captures', captureRow('states'));
  for (const from of machine.ATTEMPT_STATES) for (const to of machine.ATTEMPT_STATES) {
    const id = 'matrix-' + from + '-' + to;
    const saved = attemptRow(id, { capture_id: 'states', state: from });
    insertDirect('attempts', saved);
    const outcome = runInTenant(() => applyClientPush([
      { entityType: 'attempt', entityId: id, op: 'upsert', data: { ...saved, state: to, revision: 2 } },
      { entityType: 'capture', entityId: id, op: 'upsert', data: captureRow(id) },
    ]));
    const ok = from === to || machine.canTransition(from, to);
    assert.equal(outcome.applied, ok ? 2 : 1, id);
    assert.equal(outcome.rejected?.length, ok ? 0 : 1, id);
    assert.deepEqual(rows('SELECT state,revision FROM attempts WHERE id=?', id), [{ state: ok ? to : from, revision: ok ? 2 : 1 }], id);
    if (!ok) assert.equal(outcome.rejected?.[0]?.field, 'state');
  }
});

test('同步按真实目标和原父归档状态校验，拒绝变更不进入延迟回填', () => {
  insertDirect('captures', captureRow('archived', { archived_at: 1 }));
  insertDirect('captures', captureRow('plain'));
  const id = 'state-archived';
  insertDirect('attempts', attemptRow(id, { state: 'todo', capture_id: 'archived' }));
  const data = attemptRow(id, { state: 'done', capture_id: 'plain', revision: 2, topic_id: 'late' });
  for (const entityId of ['other', id]) {
    const out = runInTenant(() => applyClientPush([{ entityType: 'attempt', entityId, op: 'upsert', data }]));
    assert.equal(out.applied, 0);
    assert.equal(out.rejected?.length, 1);
  }
  assert.deepEqual(rows('SELECT state,capture_id FROM attempts WHERE id=?', id), [{ state: 'todo', capture_id: 'archived' }]);
  assert.deepEqual(rows('SELECT * FROM sync_pending_refs WHERE entity_id=?', id), []);
});
