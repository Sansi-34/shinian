/**
 * SHINIAN-ARCH-001C · 专项验证（纯逻辑，零 electron 依赖）。
 *
 * 覆盖：
 *  - 运行期失锁 → 必须停 Core + 封写 + 记故障态，且**不得**删除他人锁；
 *  - 失锁后**禁止**重启 Core（这是旧实现最危险的路径）；
 *  - 维护四态：只有安全状态允许重启与发 ready 事件；
 *  - 恢复未完成时必须执行五项后果；
 *  - 延迟到达的旧代次消息必须被丢弃；
 *  - 中文与空格路径在锁文件解析上不引入差异（由既有 003d 套件覆盖路径层）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const session = await import('../../../desktop/session/vaultSessionController.ts');
const maintenance = await import('../../../desktop/recovery/maintenanceOutcome.ts');

test('C01 运行期失锁：必须同时停 Core、封写、记故障态（三项缺一不可）', () => {
  const actions = session.actionsOnOwnershipLost();
  assert.deepEqual([...actions], ['stop-core', 'seal-writes', 'mark-fault']);
  // 明确「不做」的事：不删除锁
  assert.equal((actions as readonly string[]).includes('delete-lock'), false);
});

test('C02 状态机：失锁后进入 sealed-ownership-lost，且不再可写', () => {
  let state = session.nextState('suspended', { type: 'activate' });
  assert.equal(state, 'writable');
  assert.equal(session.isWritable('writable'), true);

  state = session.nextState('writable', { type: 'ownership-lost', detail: 'lock taken over' });
  assert.equal(state, 'sealed-ownership-lost');
  assert.equal(session.isWritable(state), false);

  // 失锁是终态：不能通过 resume 回到可写
  assert.equal(session.nextState('sealed-ownership-lost', { type: 'resume' }), null);
  // 也不能通过 activate 回到可写（必须重新打开工作空间）
  assert.equal(session.nextState('sealed-ownership-lost', { type: 'activate' }), null);
  // 只有退出可以覆盖
  assert.equal(session.nextState('sealed-ownership-lost', { type: 'exit' }), 'sealed-exiting');
});

test('C03 失锁后禁止启动新写入者（防止旧代次 Core 继续写）', () => {
  assert.equal(session.mayStartNewWriter({ state: 'sealed-ownership-lost', exitLatch: false }), false);
  assert.equal(session.mayStartNewWriter({ state: 'sealed-exiting', exitLatch: false }), false);
  assert.equal(session.mayStartNewWriter({ state: 'writable', exitLatch: false }), true);
  assert.equal(session.mayStartNewWriter({ state: 'writable', exitLatch: true }), false);
});

test('C04 失锁后维护路径不得重启 Core（旧实现最危险路径）', () => {
  // 旧实现条件：vaultSession !== null && core === null → 成立 → 重启
  const decision = session.mayRestartCoreAfterMaintenance({
    state: 'sealed-ownership-lost',
    coreIsNull: true,
    vaultSessionPresent: true,
    exitLatch: false,
    maintenanceSucceeded: true,
  });
  assert.equal(decision.allowed, false, '失锁后即使"有会话 + 无 core"也绝不能重启 Core');
  assert.equal(decision.reason, 'ownership-lost');

  // 正常可写状态、维护成功 → 允许
  const ok = session.mayRestartCoreAfterMaintenance({
    state: 'writable', coreIsNull: true, vaultSessionPresent: true, exitLatch: false, maintenanceSucceeded: true,
  });
  assert.equal(ok.allowed, true);
});

test('C05 延迟到达的旧代次消息必须被丢弃（防止覆盖当前状态）', () => {
  const stale = session.shouldAcceptCoreMessage({ messageGeneration: 3, currentGeneration: 5, state: 'writable' });
  assert.equal(stale.accept, false);
  assert.equal(stale.reason, 'stale-generation');

  const fresh = session.shouldAcceptCoreMessage({ messageGeneration: 5, currentGeneration: 5, state: 'writable' });
  assert.equal(fresh.accept, true);
});

test('C06 维护四态：只有 no-write / committed / rolled-back 是安全状态', () => {
  assert.equal(maintenance.isSafeOutcome({ kind: 'no-write', detail: 'x' }), true);
  assert.equal(maintenance.isSafeOutcome({ kind: 'committed-verified', detail: 'x', verifiedBy: 'y' }), true);
  assert.equal(maintenance.isSafeOutcome({ kind: 'rolled-back-verified', detail: 'x', verifiedBy: 'y' }), true);
  assert.equal(
    maintenance.isSafeOutcome({ kind: 'incomplete', detail: 'x', safetyBackupPath: null, recoveryHint: 'y' }),
    false,
  );
});

test('C07 恢复未完成时禁止重启 Core，且禁止发送 workspace:ready', () => {
  const incomplete = {
    kind: 'incomplete' as const,
    detail: 'restore failed',
    safetyBackupPath: '/backups/pre-restore-1',
    recoveryHint: 'use controlled recovery',
  };
  const restart = maintenance.mayRestartAfterMaintenance({
    outcome: incomplete, sessionState: 'writable', exitLatch: false, vaultSessionPresent: true, coreIsNull: true,
  });
  assert.equal(restart.allowed, false);
  assert.equal(restart.reason, 'unsafe-outcome-incomplete');

  assert.equal(
    maintenance.mayEmitWorkspaceReady({ outcome: incomplete, sessionState: 'writable', coreReady: true }),
    false,
    '恢复未完成时即使 Core 起来了也不能宣布 ready',
  );

  // 安全结果 + 可写 + Core 就绪 → 允许
  const safe = { kind: 'no-write' as const, detail: 'nothing to do' };
  assert.equal(
    maintenance.mayEmitWorkspaceReady({ outcome: safe, sessionState: 'writable', coreReady: true }),
    true,
  );
});

test('C08 恢复未完成必须执行五项后果（缺一项都算未完成处理）', () => {
  const consequences = maintenance.consequencesOfIncomplete();
  assert.deepEqual([...consequences], [
    'block-business-writes',
    'persist-fault-state',
    'keep-safety-backup',
    'suppress-workspace-ready',
    'surface-controlled-recovery',
  ]);
});

test('C09 classifyMaintenanceResult：真实引擎结果到四态的映射', () => {
  // 任务在动手前抛错 → no-write
  assert.equal(
    maintenance.classifyMaintenanceResult({ threw: true, wroteData: false, detail: 'precheck failed' }).kind,
    'no-write',
  );
  // 成功提交
  assert.equal(
    maintenance.classifyMaintenanceResult({ threw: false, wroteData: true, code: 'ok', verified: true, detail: 'done' }).kind,
    'committed-verified',
  );
  // 失败后回滚成功且校验通过
  assert.equal(
    maintenance.classifyMaintenanceResult({
      threw: true, wroteData: true, code: 'restore_failed', rolledBack: true, verified: true, detail: 'rolled back',
    }).kind,
    'rolled-back-verified',
  );
  // 失败且未回滚 → incomplete
  const bad = maintenance.classifyMaintenanceResult({
    threw: true, wroteData: true, code: 'restore_failed', rolledBack: false, safetyBackupPath: '/b/pre', detail: 'stuck',
  });
  assert.equal(bad.kind, 'incomplete');
  assert.equal((bad as { safetyBackupPath: string | null }).safetyBackupPath, '/b/pre', '必须保留恢复前安全备份路径');
  // 恢复中途抛错且回滚也失败 → 仍然 incomplete（绝不能当成功）
  assert.equal(
    maintenance.classifyMaintenanceResult({
      threw: true, wroteData: true, code: 'rollback_failed', rolledBack: true, verified: false, detail: 'rollback verify failed',
    }).kind,
    'incomplete',
  );
});

test('C10 只有 suspended 可以自动恢复；失锁与退出都必须人工介入', () => {
  assert.equal(session.isAutoRecoverable('suspended'), true);
  assert.equal(session.isAutoRecoverable('sealed-ownership-lost'), false);
  assert.equal(session.isAutoRecoverable('sealed-exiting'), false);
  assert.equal(session.isAutoRecoverable('writable'), false);
});
