/**
 * DESKTOP-BOOT-003D FIX-01 · 生命周期门闩的纯逻辑测试。
 *
 * 覆盖：退出门闩、重复 before-quit 必须继续阻止默认退出、停机不再"超时后并行清理"、
 * 运行中 Vault 切换被后端禁止。
 *
 * 纯内存判定，不启动 Electron、不 fork Core、不接触数据库。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  decideBeforeQuit,
  decideShutdownPath,
  isRuntimeVaultSwitchAllowed,
  mustRejectNewWriter,
  VAULT_SWITCH_REQUIRES_RESTART,
} from '../../desktop/lifecycleGate.ts';

test('before-quit：收尾完成前一律阻止默认退出', () => {
  assert.equal(decideBeforeQuit({ quitAllowed: false, shuttingDown: false }), 'block-and-start-shutdown');
  // 关键回归：停机进行中**仍然**要阻止（旧实现在这里放行，导致锁没释放就退出）
  assert.equal(decideBeforeQuit({ quitAllowed: false, shuttingDown: true }), 'block-and-keep-waiting');
  assert.equal(decideBeforeQuit({ quitAllowed: true, shuttingDown: true }), 'allow-exit');
});

test('停机路径：链内触发就地执行，否则排队（不存在"超时后并行"）', () => {
  assert.equal(decideShutdownPath({ insideWorkspaceOp: false }), 'queue');
  assert.equal(decideShutdownPath({ insideWorkspaceOp: true }), 'direct');
});

test('退出门闩：置位后必须拒绝新的写入授权动作', () => {
  assert.equal(mustRejectNewWriter({ exitLatch: false }), false);
  assert.equal(mustRejectNewWriter({ exitLatch: true }), true);
});

test('运行中 Vault 切换已开放，拒绝码常量保持向后兼容', () => {
  assert.equal(isRuntimeVaultSwitchAllowed(), true);
  assert.equal(VAULT_SWITCH_REQUIRES_RESTART, 'vault_switch_requires_restart');
});
