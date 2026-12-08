/**
 * DESKTOP-BOOT-003D · A 项纯逻辑单元测试 —— 单 Core 写入者与生命周期单飞。
 *
 * 被测实现：`desktop/coreLifecycle.ts`（`CoreRunner.start()` 与 `main.ts` 共同使用的状态机）。
 * 边界：纯内存对象，注入时钟；不碰 Electron / 进程 / 数据库。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  CoreLifecycle,
  CoreLifecycleError,
  canStartWriterIn,
  isLegalTransition,
  mapRunnerStateToLifecycle,
  stopOutcomeState,
} from '../../desktop/coreLifecycle.ts';

function makeLifecycle(): CoreLifecycle {
  let clock = 1_000;
  return new CoreLifecycle({ now: () => { clock += 10; return clock; } });
}

/** 断言抛出 `CoreLifecycleError` 且错误码逐字匹配。 */
function expectError(fn: () => void, code: string, from: string, to: string): void {
  try {
    fn();
  } catch (error: unknown) {
    assert.ok(error instanceof CoreLifecycleError, `应抛 CoreLifecycleError，实际：${String(error)}`);
    assert.equal(error.code, code);
    assert.equal(error.from, from);
    assert.equal(error.to, to);
    return;
  }
  assert.fail(`期望抛出 ${code}，但没有抛错`);
}

/* ==========================================================================
 * T02-c 单 Core：同一时刻只允许一个 Vault 写入者
 * ========================================================================== */

test('T02-c1 单 Core：idle → starting → ready 是唯一正常入口（正向）', () => {
  const lifecycle = makeLifecycle();
  assert.equal(lifecycle.state, 'idle');
  assert.equal(lifecycle.canStartWriter, true);

  lifecycle.beginStart();
  assert.equal(lifecycle.state, 'starting');
  // 关键断言：握手未完成的 starting **不是**可启动写入者的状态。
  assert.equal(lifecycle.canStartWriter, false);

  lifecycle.markReady();
  assert.equal(lifecycle.state, 'ready');
  assert.equal(lifecycle.canStartWriter, false);
});

test('T02-c2 单 Core：已有写入者时再次 beginStart 必须被拒（反向）', () => {
  const lifecycle = makeLifecycle();
  lifecycle.beginStart();
  // starting 阶段重复启动 = 第二个写入者 → 非法迁移。
  expectError(() => lifecycle.beginStart(), 'illegal_transition', 'starting', 'starting');

  lifecycle.markReady();
  // ready 阶段重复启动 = 第二个写入者 → 非法迁移。
  expectError(() => lifecycle.beginStart(), 'illegal_transition', 'ready', 'starting');
  assert.equal(lifecycle.state, 'ready');
});

test('T02-c3 单 Core：stopping / error 下禁止启动新写入者（反向，错误码分离）', () => {
  const stopping = makeLifecycle();
  stopping.beginStart();
  stopping.beginStop();
  expectError(() => stopping.beginStart(), 'core_previous_not_stopped', 'stopping', 'starting');

  const errored = makeLifecycle();
  errored.beginStart();
  errored.markError('core_exited_before_ready', 'ready 之前退出');
  expectError(() => errored.beginStart(), 'core_error_requires_reset', 'error', 'starting');
});

test('T02-c4 单 Core：错误态必须先显式 reset 才能重新启动（正向 + 反向）', () => {
  const lifecycle = makeLifecycle();
  lifecycle.beginStart();
  lifecycle.markError('core_exited_unexpectedly', '意外退出');
  assert.equal(lifecycle.state, 'error');
  assert.equal(lifecycle.canStartWriter, false);

  // 反向：非 error 下 reset 是非法迁移。
  lifecycle.reset();
  assert.equal(lifecycle.state, 'idle');
  expectError(() => lifecycle.reset(), 'illegal_transition', 'idle', 'idle');

  lifecycle.beginStart();
  assert.equal(lifecycle.state, 'starting');
});

test('T02-c5 单 Core：只有 idle / stopped 是可启动写入者状态（矩阵）', () => {
  assert.equal(canStartWriterIn('idle'), true);
  assert.equal(canStartWriterIn('stopped'), true);
  for (const state of ['starting', 'ready', 'stopping', 'error'] as const) {
    assert.equal(canStartWriterIn(state), false, `${state} 不得放行新的写入者`);
  }
});

/* ==========================================================================
 * T03 初始化 / 停机单飞
 * ========================================================================== */

test('T03-1 停机单飞：重复 beginStop 幂等，不产生第二次迁移（正向）', () => {
  const lifecycle = makeLifecycle();
  lifecycle.beginStart();
  lifecycle.markReady();
  lifecycle.beginStop();
  assert.equal(lifecycle.state, 'stopping');
  // 单飞：第二次停机请求不得抛错、不得重复迁移。
  assert.doesNotThrow(() => lifecycle.beginStop());
  assert.equal(lifecycle.state, 'stopping');
  assert.equal(lifecycle.canStartWriter, false);
});

test('T03-2 停机单飞：starting 阶段（握手未完成）也走同一停机路径（R1）', () => {
  const lifecycle = makeLifecycle();
  lifecycle.beginStart();
  lifecycle.beginStop();
  assert.equal(lifecycle.state, 'stopping');
  lifecycle.settleStop({ confirmed: true });
  assert.equal(lifecycle.state, 'stopped');
});

test('T03-3 停机结论：确认退出 → stopped（放行）；未确认 → error（永久封锁）', () => {
  const ok = makeLifecycle();
  ok.beginStart();
  ok.markReady();
  ok.beginStop();
  assert.equal(ok.settleStop({ confirmed: true }), 'stopped');
  assert.equal(ok.canStartWriter, true);

  const zombie = makeLifecycle();
  zombie.beginStart();
  zombie.markReady();
  zombie.beginStop();
  assert.equal(zombie.settleStop({ confirmed: false }), 'error');
  assert.equal(zombie.canStartWriter, false);
  // 反向：未确认退出的 zombie 不得被"再次停机成功"洗白。
  assert.equal(zombie.state, 'error');
});

test('T03-4 停机结论：未进入 stopping 就确认 stopped 属于非法旁路（反向）', () => {
  const lifecycle = makeLifecycle();
  lifecycle.beginStart();
  lifecycle.markReady();
  expectError(() => lifecycle.settleStop({ confirmed: true }), 'illegal_transition', 'ready', 'stopped');
});

test('T03-5 初始化单飞：abortStartup 只在 starting/error 可用（正向 + 反向）', () => {
  const lifecycle = makeLifecycle();
  lifecycle.beginStart();
  const info = lifecycle.abortStartup('core_fork_failed', 'fork 失败');
  assert.equal(info.code, 'core_fork_failed');
  assert.equal(lifecycle.state, 'error');
  // error 下幂等。
  assert.doesNotThrow(() => lifecycle.abortStartup('core_fork_failed', 'fork 失败'));
  // 反向：idle 下不允许。
  const idle = makeLifecycle();
  expectError(() => idle.abortStartup('core_fork_failed', 'x'), 'illegal_transition', 'idle', 'error');
});

test('T03-6 错误记录幂等：同一错误码重复上报不改 since、不重复通知', () => {
  const lifecycle = makeLifecycle();
  lifecycle.beginStart();
  let notifications = 0;
  lifecycle.subscribe(() => { notifications += 1; });
  lifecycle.markError('core_ready_failed', '第一次');
  const afterFirst = lifecycle.getSnapshot();
  lifecycle.markError('core_ready_failed', '第二次（同码）');
  const afterSecond = lifecycle.getSnapshot();
  assert.equal(notifications, 1);
  assert.equal(afterSecond.since, afterFirst.since);
  // 正向：错误码变化属于严重度升级，必须再次通知。
  lifecycle.markError('core_stop_unconfirmed', '升级');
  assert.equal(notifications, 2);
  assert.equal(lifecycle.getSnapshot().lastError?.code, 'core_stop_unconfirmed');
});

/* ==========================================================================
 * 纯映射表（契约 §4.2 / §4.3）
 * ========================================================================== */

test('T03-7 迁移表与 runner 状态映射固定（正向 + 反向）', () => {
  assert.equal(isLegalTransition('idle', 'starting'), true);
  assert.equal(isLegalTransition('starting', 'ready'), true);
  assert.equal(isLegalTransition('ready', 'stopping'), true);
  assert.equal(isLegalTransition('stopping', 'stopped'), true);
  assert.equal(isLegalTransition('stopped', 'starting'), true);
  // 反向：绕过握手的旁路与"静默回退"都不合法。
  assert.equal(isLegalTransition('idle', 'ready'), false);
  assert.equal(isLegalTransition('error', 'idle'), false);
  assert.equal(isLegalTransition('stopped', 'ready'), false);

  assert.equal(mapRunnerStateToLifecycle('forking'), 'starting');
  assert.equal(mapRunnerStateToLifecycle('crashed'), 'error');
  assert.equal(mapRunnerStateToLifecycle('stopped'), 'stopped');
  assert.equal(stopOutcomeState(true), 'stopped');
  assert.equal(stopOutcomeState(false), 'error');
});
