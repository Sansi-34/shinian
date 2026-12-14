/**
 * P0-05 回归：同步 push 不得绕过领域校验（行级不变量）。
 *
 * 缺陷（已核实）：`applyClientPush` 只做列白名单裁剪 + 外键处理，然后直接
 * `upsertEntityRaw` 落库。于是远端（或被改过的客户端）可以推进来：
 *   · 任意枚举值（`attempts.state = 'bogus'`）—— 界面渲染不出来、统计全歪；
 *   · 空必填列（`attempts.step = ''`）—— 列表里出现"无名尝试"；
 *   · 非正版本号（`revision = 0`）—— 并发判定从此失效。
 * 更糟的是缺列会直接抛 NOT NULL 异常，把**整批**同步打断（与逐行容错相反）。
 *
 * 修复：落库前调用 `assertSyncRow`（`src/server/sync/apply/assertSyncRow.ts`）：
 *   · 非法行**整行跳过**，计入 `skipped`；
 *   · 原因汇总进返回值的**新增字段** `rejected`（既有 `{applied,skipped,conflicts,latestSeq}` 含义不变）；
 *   · **绝不抛异常**——同一批里的合法行必须照常落库。
 *
 * 隔离纪律：严格复用 `tests/arch001/_harness.ts`（临时目录 + 合成数据 + runInTenant），
 * 绝不触碰真实 `db/` 或 `backups/`。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { attemptRow, captureRow, closeHarness, count, rows, runInTenant, topicRow } from '../_harness.ts';

const sync = await import('../../../src/server/syncEngineService.ts');

const push = (changes: Parameters<typeof sync.applyClientPush>[0]) => runInTenant(() => sync.applyClientPush(changes));

/** 取返回结果里的 rejected 明细（新增字段，缺省视为空数组以兼容旧结构）。 */
const rejections = (result: { rejected?: Array<{ entityId: string; code: string; field?: string }> }) =>
  result.rejected ?? [];

after(closeHarness);

test('P0-05-01 非法枚举值（attempt.state=bogus）必须被跳过且不落库', () => {
  const attemptId = 'att-p005-enum';
  const result = push([
    {
      entityType: 'attempt',
      entityId: attemptId,
      op: 'upsert',
      data: attemptRow(attemptId, { state: 'bogus' }),
    },
  ]);

  assert.equal(
    count('attempts', 'id = ?', attemptId),
    0,
    `state='bogus' 仍被落库（applied=${result.applied} skipped=${result.skipped}）：`
      + '枚举列失去约束后，界面渲染与统计都会出现无法解释的状态。',
  );
  assert.equal(result.skipped, 1, '非法行必须计入 skipped，不能既没写进去也不算跳过');
  assert.equal(result.applied, 0);

  const rejected = rejections(result);
  assert.equal(rejected.length, 1, '被拒行必须可观察（rejected 明细），不能静默丢弃');
  assert.equal(rejected[0].code, 'sync_row_invalid_enum');
  assert.equal(rejected[0].field, 'state');
  assert.equal(rejected[0].entityId, attemptId);
});

test('P0-05-02 必填列为空（attempt.step="") 必须被跳过且不落库', () => {
  const attemptId = 'att-p005-empty-step';
  const result = push([
    {
      entityType: 'attempt',
      entityId: attemptId,
      op: 'upsert',
      data: attemptRow(attemptId, { step: '' }),
    },
  ]);

  assert.equal(count('attempts', 'id = ?', attemptId), 0, 'step 为空串的尝试不得落库（app.ts:806 在 API 层已经拒绝）');
  assert.equal(result.skipped, 1);
  const rejected = rejections(result);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].code, 'sync_row_empty_field');
  assert.equal(rejected[0].field, 'step');
});

test('P0-05-03 必填列缺失（attempt 无 step）不得抛异常中断整批', () => {
  const bad = attemptRow('att-p005-missing-step');
  delete (bad as Record<string, unknown>).step;
  const goodCapture = captureRow('cap-p005-missing-step');

  // 关键断言：不抛异常（旧实现会因 NOT NULL 直接让事务回滚并 500）。
  const result = push([
    { entityType: 'attempt', entityId: 'att-p005-missing-step', op: 'upsert', data: bad },
    { entityType: 'capture', entityId: 'cap-p005-missing-step', op: 'upsert', data: goodCapture },
  ]);

  assert.equal(count('attempts', 'id = ?', 'att-p005-missing-step'), 0, '缺必填列的尝试不得落库');
  assert.equal(count('captures', 'id = ?', 'cap-p005-missing-step'), 1, '同一批里的合法念头必须照常落库（逐行容错）');
  assert.equal(result.applied, 1);
  assert.equal(result.skipped, 1);
  const rejected = rejections(result);
  assert.equal(rejected[0]?.code, 'sync_row_missing_field');
  assert.equal(rejected[0]?.field, 'step');
});

test('P0-05-04 revision 非正数（revision=0）必须被跳过且不落库', () => {
  const attemptId = 'att-p005-revision';
  const result = push([
    {
      entityType: 'attempt',
      entityId: attemptId,
      op: 'upsert',
      data: attemptRow(attemptId, { revision: 0 }),
    },
  ]);

  assert.equal(count('attempts', 'id = ?', attemptId), 0, 'revision=0 的行不得落库：版本号是并发保护的唯一依据');
  assert.equal(result.skipped, 1);
  const rejected = rejections(result);
  assert.equal(rejected[0]?.code, 'sync_row_invalid_revision');
  assert.equal(rejected[0]?.field, 'revision');
});

test('P0-05-05 合法数据必须照常落库（回归：校验不得误伤）', () => {
  const captureId = 'cap-p005-ok';
  const topicId = 'topic-p005-ok';
  const attemptId = 'att-p005-ok';
  const result = push([
    { entityType: 'capture', entityId: captureId, op: 'upsert', data: captureRow(captureId) },
    { entityType: 'topic', entityId: topicId, op: 'upsert', data: topicRow(topicId) },
    {
      entityType: 'attempt',
      entityId: attemptId,
      op: 'upsert',
      data: attemptRow(attemptId, { capture_id: captureId, topic_id: topicId, state: 'in_progress', outcome: 'partial', revision: 3 }),
    },
  ]);

  assert.equal(result.applied, 3, `合法行被误判：${JSON.stringify(rejections(result))}`);
  assert.equal(result.skipped, 0);
  assert.deepEqual(rejections(result), []);

  const stored = rows('SELECT id, state, outcome, revision, capture_id FROM attempts WHERE id = ?', attemptId)[0];
  assert.ok(stored, '合法尝试必须真的落库');
  assert.equal(stored.state, 'in_progress');
  assert.equal(stored.outcome, 'partial');
  assert.equal(stored.revision, 3);
  assert.equal(stored.capture_id, captureId);
});

test('P0-05-06 一批里 1 条非法 + 2 条合法：applied=2 / skipped=1 且合法数据真的写入', () => {
  const badId = 'att-p005-mixed-bad';
  const result = push([
    { entityType: 'capture', entityId: 'cap-p005-mixed', op: 'upsert', data: captureRow('cap-p005-mixed') },
    { entityType: 'attempt', entityId: badId, op: 'upsert', data: attemptRow(badId, { state: 'bogus' }) },
    { entityType: 'topic', entityId: 'topic-p005-mixed', op: 'upsert', data: topicRow('topic-p005-mixed') },
  ]);

  assert.equal(result.applied, 2, `applied 应为 2，实际 ${result.applied}（skipped=${result.skipped}）`);
  assert.equal(result.skipped, 1);

  assert.equal(count('attempts', 'id = ?', badId), 0, '非法行不得落库');
  assert.equal(count('captures', 'id = ?', 'cap-p005-mixed'), 1, '合法念头必须真的写入');
  assert.equal(count('topics', 'id = ?', 'topic-p005-mixed'), 1, '合法主题必须真的写入');

  const rejected = rejections(result);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].entityId, badId);
  assert.equal(rejected[0].code, 'sync_row_invalid_enum');
});

test('P0-05-07 纯函数层：assertSyncRow 对 8 类实体的最小合法行全部放行（规则不得凭空加严）', async () => {
  const { assertSyncRow } = await import('../../../src/server/sync/apply/assertSyncRow.ts');
  const { scheduleRow, diaryRow } = await import('../_harness.ts');

  const rowsToCheck: Array<[Parameters<typeof assertSyncRow>[0], Record<string, unknown>]> = [
    ['capture', captureRow('cap-p005-pure')],
    ['topic', topicRow('topic-p005-pure')],
    ['topic_member', { id: 'tm-p005-pure', topic_id: 'topic-x', capture_id: 'cap-x', member_kind: 'thought', created_at: 1 }],
    ['experience_note', {
      capture_id: 'cap-exp-p005',
      title: '经验标题',
      understanding_origin: 'user_edited',
      model_basis: null,
      origin_kind: 'attempt',
      verification_status: 'unverified',
      needs_revision: 0,
      created_at: 1,
      updated_at: 1,
    }],
    ['attempt', attemptRow('att-p005-pure')],
    ['schedule', scheduleRow('sch-p005-pure')],
    ['diary', diaryRow('diary-p005-pure')],
    ['memory', {
      id: 'mem-p005-pure',
      kind: 'goal',
      title: null,
      content: '记忆正文',
      status: 'active',
      scope: 'global',
      verification_status: 'unverified',
      source_type: 'user',
      source_ref: 'capture:cap-x',
      enabled: 1,
      revision: 1,
      created_at: 1,
      updated_at: 1,
    }],
  ];

  for (const [entityType, data] of rowsToCheck) {
    assert.deepEqual(assertSyncRow(entityType, data), { ok: true }, `最小合法行被判非法：${entityType}`);
  }
});
