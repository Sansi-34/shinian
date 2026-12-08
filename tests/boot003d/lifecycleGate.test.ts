/**
 * DESKTOP-BOOT-003D · A 项纯逻辑单元测试 —— 生命周期退出门闩与「单 Main / 单 Vault」准入。
 *
 * 被测实现：`desktop/lifecycleGate.ts`（主进程 `main.ts` 调用的**同一份**纯判定）。
 * 边界：零依赖、零 I/O、零 Electron；本文件只做内存判定断言。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  decideBeforeQuit,
  decideInitialActivation,
  decideShutdownPath,
  decideSingleInstanceAdmission,
  isRuntimeVaultSwitchAllowed,
  mustRejectNewWriter,
  VAULT_SWITCH_REQUIRES_RESTART,
} from '../../desktop/lifecycleGate.ts';

/* ==========================================================================
 * T01-a `before-quit` 退出门闩
 * ========================================================================== */

test('T01-a1 before-quit：安全收尾未完成时一律阻止默认退出（正向）', () => {
  // 尚未开始停机 → 必须先启动安全收尾，再阻止退出。
  assert.equal(decideBeforeQuit({ quitAllowed: false, shuttingDown: false }), 'block-and-start-shutdown');
  // 已在停机中 → 继续阻止退出并等待（这是被审计点名的旧缺陷）。
  assert.equal(decideBeforeQuit({ quitAllowed: false, shuttingDown: true }), 'block-and-keep-waiting');
});

test('T01-a2 before-quit：只有 quitAllowed 才放行（反向：shuttingDown 不得单独放行）', () => {
  for (const shuttingDown of [false, true]) {
    const decision = decideBeforeQuit({ quitAllowed: false, shuttingDown });
    assert.notEqual(decision, 'allow-exit', `shuttingDown=${String(shuttingDown)} 时不得放行默认退出`);
    assert.equal(decision, shuttingDown ? 'block-and-keep-waiting' : 'block-and-start-shutdown');
  }
  // 正向：收尾完成（quitAllowed）后允许真正退出，与是否仍在 shuttingDown 无关。
  assert.equal(decideBeforeQuit({ quitAllowed: true, shuttingDown: true }), 'allow-exit');
  assert.equal(decideBeforeQuit({ quitAllowed: true, shuttingDown: false }), 'allow-exit');
});

/* ==========================================================================
 * T01-b 停机收尾路径与写入者哨兵
 * ========================================================================== */

test('T01-b1 停机收尾路径：链内异常触发就地执行，其余排队（正向 + 反向）', () => {
  // 反向：链内动作不得排队（会自锁）。
  assert.equal(decideShutdownPath({ insideWorkspaceOp: true }), 'direct');
  // 正向：普通退出请求走串行链。
  assert.equal(decideShutdownPath({ insideWorkspaceOp: false }), 'queue');
});

test('T01-b2 退出门闩：exitLatch 置位后必须拒绝新写入者', () => {
  assert.equal(mustRejectNewWriter({ exitLatch: true }), true);
  assert.equal(mustRejectNewWriter({ exitLatch: false }), false);
});

test('T01-b3 运行中 Vault 安全切换已开放，拒绝码常量保持稳定', () => {
  assert.equal(isRuntimeVaultSwitchAllowed(), true);
  assert.equal(VAULT_SWITCH_REQUIRES_RESTART, 'vault_switch_requires_restart');
});

/* ==========================================================================
 * T02-a 单 Main（单实例准入）
 * ========================================================================== */

test('T02-a1 单 Main：拿到单实例锁才继续启动（正向）', () => {
  assert.equal(decideSingleInstanceAdmission({ gotInstanceLock: true }), 'continue-startup');
});

test('T02-a2 单 Main：已有实例持锁时第二个进程必须退出（反向）', () => {
  assert.equal(decideSingleInstanceAdmission({ gotInstanceLock: false }), 'quit-secondary-instance');
  // 非布尔真值不得被当成"拿到锁"（fail closed）。
  assert.equal(
    decideSingleInstanceAdmission({ gotInstanceLock: 'yes' as unknown as boolean }),
    'quit-secondary-instance',
  );
});

/* ==========================================================================
 * T02-b 单 Vault（一个 Main 生命周期只装配一次）
 * ========================================================================== */

test('T02-b1 单 Vault：未装配且未退出 → 允许装配（正向）', () => {
  assert.equal(decideInitialActivation({ alreadyActivated: false, exitLatch: false }), 'allow');
});

test('T02-b2 单 Vault：二次装配必须被拒（反向）', () => {
  assert.equal(
    decideInitialActivation({ alreadyActivated: true, exitLatch: false }),
    'reject-second-activation',
  );
});

test('T02-b3 单 Vault：退出优先于"首次装配"（反向：退出过程中即便是首次也不得装配）', () => {
  assert.equal(decideInitialActivation({ alreadyActivated: false, exitLatch: true }), 'reject-exiting');
  // 两个条件同时成立时，结论必须是"退出中"，而不是"二次装配"（顺序固定）。
  assert.equal(decideInitialActivation({ alreadyActivated: true, exitLatch: true }), 'reject-exiting');
});
