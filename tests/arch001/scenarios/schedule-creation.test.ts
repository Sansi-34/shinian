import { captureRow, closeHarness, count, exec, insertDirect, rows, runInTenant } from '../_harness.ts';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const { createCaptureSchedule, createScheduleFor, ScheduleHttpError } = await import('../../../src/server/scheduleService.ts');
const { prepareScheduledPractice } = await import('../../../src/server/practiceService.ts');
const { createPlan } = await import('../../../src/server/planService.ts');
const { scheduleEndFromDuration } = await import('../../../src/client/scheduleTime.ts');

after(closeHarness);

function slot(operationId: string, date: string) {
  return { operationId, date, startTime: '23:30', timezone: 'Asia/Shanghai', ...scheduleEndFromDuration(date, '23:30', 60) };
}

function counts() {
  return [count('attempts'), count('schedule_blocks'), count('mutation_receipts')];
}

function conflict(fn: () => void, code = 'schedule_conflict') {
  let body: Record<string, unknown> = {};
  assert.throws(fn, (err) => {
    assert.ok(err instanceof ScheduleHttpError);
    assert.equal(err.status, 409);
    body = err.body;
    assert.equal(body.error, code);
    return true;
  });
  return body;
}

test('排期跨午夜、跨年和闰日都保留完整时长，零时属于次日', () => runInTenant(() => {
  assert.deepEqual(scheduleEndFromDuration('2028-02-28', '23:45', 15), { endDate: '2028-02-29', endTime: '00:00' });
  const input = slot('capture-night', '2026-12-31');
  assert.equal(input.endDate, '2027-01-01');
  assert.equal(input.endTime, '00:30');
  insertDirect('captures', captureRow('night'));
  const { schedule } = createCaptureSchedule('night', { ...input, step: '跨年阅读' }).body;
  assert.equal(schedule.endsAt - schedule.startsAt, 3600000);
  assert.equal(schedule.startsAt, Date.UTC(2026, 11, 31, 15, 30));
  assert.equal(schedule.capture?.id, 'night');
  assert.equal(schedule.attempt?.step, '跨年阅读');
}));

for (const source of ['capture', 'personal']) {
  test(source + ' 冲突取消不留待办，确认绑定内容和时段，重试只提交一次', () => runInTenant(() => {
    const input = slot(source + '-new', source === 'capture' ? '2027-01-03' : '2027-01-05');
    const existing = createScheduleFor(prepareScheduledPractice({ step: '先占用时段' }), {
      ...input, operationId: source + '-occupied',
    }).body.schedule;
    insertDirect('captures', captureRow(source));
    const save = (extra = {}, step = '新的日程') => source === 'capture'
      ? createCaptureSchedule(source, { ...input, ...extra, step })
      : createScheduleFor(prepareScheduledPractice({ step }), { ...input, ...extra });
    const before = counts();
    const { conflictToken } = conflict(() => save());
    assert.equal(typeof conflictToken, 'string');
    const confirmation = { confirmOverlap: true, conflictToken, expectedConflictIds: [existing.id] };
    conflict(() => save(confirmation, '另一项安排'), 'schedule_conflict_changed');
    conflict(() => save({ ...confirmation, startTime: '23:35' }), 'schedule_conflict_changed');
    assert.deepEqual(counts(), before);
    const created = save(confirmation);
    assert.equal(created.status, 201);
    const replay = save();
    assert.equal(replay.body.replayed, true);
    assert.deepEqual(replay.body.schedule, created.body.schedule);
    conflict(() => save({}, '修改内容'), 'operation_key_conflict');
    assert.deepEqual(counts(), before.map((n) => n + 1));
  }));
}

test('回执写入失败，行动和日程一并回滚，之后可用同一操作重试', () => runInTenant(() => {
  insertDirect('captures', captureRow('rollback'));
  const save = () => createCaptureSchedule('rollback', { ...slot('fail-receipt', '2027-01-07'), step: '模拟写入中断' });
  const before = counts();
  exec(`CREATE TEMP TRIGGER fail_receipt BEFORE INSERT ON mutation_receipts
        WHEN NEW.operation_key = 'fail-receipt' BEGIN SELECT RAISE(ABORT, 'receipt error'); END`);
  try {
    assert.throws(save, /receipt error/);
    assert.deepEqual(counts(), before);
  } finally {
    exec('DROP TRIGGER fail_receipt');
  }
  assert.equal(save().status, 201);
  assert.deepEqual(counts(), before.map((n) => n + 1));
}));

test('关联计划排期在同一事务中校验版本并保存步骤来源', () => runInTenant(() => {
  const { plan } = createPlan({
    operationId: 'schedule-plan-create',
    content: { title: '阅读', goal: '记录笔记', steps: [{ id: 'chapter', title: '第一章' }] },
  });
  const before = counts();
  const save = (revision: number) => createScheduleFor(prepareScheduledPractice({
    step: '第一章', planStep: { planId: plan.id, stepId: 'chapter', revision },
  }), slot('plan-step-schedule', '2027-01-09'));
  assert.throws(() => save(plan.revision + 1), { error: 'revision_conflict' });
  assert.deepEqual(counts(), before);
  const { attemptId } = save(plan.revision).body.schedule;
  assert.deepEqual(rows('SELECT plan_id, plan_revision, plan_step_id FROM attempts WHERE id = ?', attemptId),
    [{ plan_id: plan.id, plan_revision: plan.revision, plan_step_id: 'chapter' }]);
  assert.deepEqual(counts(), before.map((n) => n + 1));
}));

test('本地体验版跨夜排期、冲突取消与确认重放和服务端一致', async () => {
  const { handleLocalRequest } = await import('../../../src/client/standalone/handlers.ts');
  const { loadDb } = await import('../../../src/client/standalone/store.ts');
  const post = (path: string, input: unknown) => handleLocalRequest('POST', path, input);
  const { capture } = post('/captures', { rawText: '浏览器内的念头' }).body;
  const input = slot('local-calendar', '2026-12-31');
  const first = post('/schedules/with-practice', { ...input, practice: { step: '个人安排' } });
  assert.equal(first.status, 200);
  const { schedule } = first.body;
  assert.equal(schedule.endsAt - schedule.startsAt, 3600000);
  const path = '/captures/' + capture.id + '/schedules';
  const request = { ...input, operationId: 'local-overlap', step: '另一项安排' };
  const err = post(path, request);
  assert.equal(err.body.error, 'schedule_conflict');
  const before = loadDb();
  assert.equal(before.attempts.length, 1);
  assert.equal(before.schedules.length, 1);
  assert.equal(before.captures.length, 2);
  const confirmed = { ...request, confirmOverlap: true, conflictToken: err.body.conflictToken, expectedConflictIds: [schedule.id] };
  assert.equal(post(path, { ...confirmed, step: '不同内容' }).body.error, 'schedule_conflict_changed');
  const added = post(path, confirmed);
  assert.equal(added.body.schedule.capture.id, capture.id);
  assert.equal(post(path, request).body.replayed, true);
  assert.equal(loadDb().attempts.length, 2);
  assert.equal(loadDb().schedules.length, 2);
  const editPath = '/schedules/' + schedule.id;
  const update = { ...input, revision: schedule.revision, note: '调整跨夜备注' };
  const patch = (extra = {}) => handleLocalRequest('PATCH', editPath, { ...update, ...extra });
  const collision = patch();
  assert.equal(collision.body.error, 'schedule_conflict');
  const permission = { confirmOverlap: true, conflictToken: collision.body.conflictToken };
  assert.equal(patch({ ...permission, expectedConflictIds: [] }).body.error, 'schedule_conflict_changed');
  const changed = patch({ ...permission, expectedConflictIds: [added.body.schedule.id] }).body.schedule;
  assert.equal(changed.endsAt - changed.startsAt, 3600000);
  assert.equal(changed.note, update.note);
  assert.equal(patch().body.error, 'revision_conflict');
  post(editPath + '/cancel', { revision: changed.revision });
  assert.equal(patch({ revision: changed.revision + 1 }).body.error, 'schedule_not_active');
});

test('跨夜冲突预览只包含相交的有效时段，忽略本项、已取消及端点相接的安排', async () => {
  const { findLocalOverlaps } = await import('../../../src/client/v2/schedule/scheduleCoordination.ts');
  const timezone = 'Asia/Shanghai';
  const entry = (id: string, start: number, end: number) => ({
    id, timezone, startsAt: Date.UTC(2026, 11, 31, 16, start), endsAt: Date.UTC(2026, 11, 31, 16, end),
    status: 'active' as const, attemptId: id, attempt: null, capture: null, note: null, revision: 1,
    createdAt: 1, updatedAt: 1, cancelledAt: null,
  });
  const events = [
    entry('before', -60, -30), entry('first', -50, 0), entry('self', -30, 30), entry('second', 0, 20),
    entry('after', 30, 50), { ...entry('cancelled', 10, 20), status: 'cancelled' as const },
  ];
  const overlaps = findLocalOverlaps(slot('preview', '2026-12-31'), events, timezone, 'self');
  assert.deepEqual(overlaps.map((e) => e.id), ['first', 'second']);
  const multi = findLocalOverlaps({ ...slot('long', '2026-12-31'), endDate: '2027-01-02' }, events, timezone, 'self');
  assert.deepEqual(multi.map((e) => e.id), ['first', 'second', 'after']);
});
