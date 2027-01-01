/**
 * 场景 8：Vault 已 ready 后失去锁所有权。
 *
 * 语义：Core 已经就绪（锁里已写入 corePid）、正在正常写入时，
 * 锁文件被外部删除 / 被另一个实例回收 → 本实例**必须能立刻发现**，
 * 并且不得再覆盖对方的新锁（否则就是双写入者）。
 *
 * 本用例覆盖「发现 + 不误删」这一半（当前实现已正确）；
 * 「发现之后通知上层」这一半是已知缺口，单独登记在
 * `tests/arch001/pending/lockLifecycle.test.ts` 的 PEND-LOCK-02，不在此重复。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const { acquireVaultLock, recheckLockOwnership } = await import('../../../desktop/vaultManager.ts');

const VAULT_ID = '11111111-2222-4333-8444-555555555555';
const roots: string[] = [];

after(() => {
  for (const root of roots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeVault(tag: string) {
  const baseTmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(baseTmp, `shinian-arch001-s08-${tag}-`));
  roots.push(root);
  const shinian = path.join(root, '.shinian');
  fs.mkdirSync(path.join(shinian, 'locks'), { recursive: true });
  return {
    info: {
      vaultId: VAULT_ID,
      vaultPath: root,
      formatVersion: 1,
      schemaVersion: 1,
      masterKeyFingerprint: `mk1:${'0'.repeat(64)}`,
      createdAt: new Date().toISOString(),
      isSyncFolder: false,
    },
    lockFile: path.join(shinian, 'locks', 'vault.lock'),
  };
}

test('SC-08a Core 就绪后锁被外部替换：所有权复核必须为 false，且心跳停止写入', async () => {
  const { info, lockFile } = makeVault('ready');
  const handle = await acquireVaultLock(info as never, { mainInstanceId: 's08', generation: 1 });
  assert.equal(recheckLockOwnership(handle), true, '刚取到锁时所有权应为真');

  // 模拟 Core 就绪：写入 corePid 绑定
  handle.updateCoreBinding({ coreInstanceId: 'core-s08', corePid: process.pid });
  assert.equal(recheckLockOwnership(handle), true, '绑定 Core 后所有权仍应为真');
  assert.equal(handle.isHeartbeatActive(), true, '心跳应处于活跃状态');

  // 外部把锁换成别人的（模拟被回收 / 被第三方删除后重建）
  fs.writeFileSync(lockFile, JSON.stringify({
    lockFormatVersion: 2,
    vaultId: VAULT_ID,
    lockOwnerId: randomBytes(24).toString('hex'),
    mainInstanceId: 'other-instance',
    generation: 9,
    mainPid: process.pid,
    coreInstanceId: null,
    corePid: null,
    createdAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    hostname: os.hostname(),
  }, null, 2), 'utf8');

  assert.equal(recheckLockOwnership(handle), false, '锁被接管后所有权复核必须为 false');

  // 触发一次所有权复核（与心跳 tick 同一条 stillOwner 路径）
  handle.updateCoreBinding({ coreCoreInstanceId: null, coreInstanceId: null, corePid: null } as never);
  assert.equal(handle.isHeartbeatActive(), false, '发现失去所有权后必须停止心跳，不再写入锁文件');

  const onDisk = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as { mainInstanceId: string };
  assert.equal(onDisk.mainInstanceId, 'other-instance', '绝不能覆盖对方的新锁');
});

test('SC-08b 失去所有权后 release() 不得删除对方的锁', async () => {
  const { info, lockFile } = makeVault('release');
  const handle = await acquireVaultLock(info as never, { mainInstanceId: 's08b', generation: 1 });
  handle.updateCoreBinding({ coreInstanceId: 'core-s08b', corePid: process.pid });

  fs.writeFileSync(lockFile, JSON.stringify({
    lockFormatVersion: 2,
    vaultId: VAULT_ID,
    lockOwnerId: randomBytes(24).toString('hex'),
    mainInstanceId: 'other-instance',
    generation: 2,
    mainPid: process.pid,
    coreInstanceId: null,
    corePid: null,
    createdAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    hostname: os.hostname(),
  }, null, 2), 'utf8');

  const result = await handle.release();
  assert.equal(result.released, false, '失去所有权后 release 必须报告「未释放」而不是假装成功');
  assert.equal(fs.existsSync(lockFile), true, '绝不能删除对方持有的锁');
});
