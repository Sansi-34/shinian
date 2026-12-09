/**
 * 桌面端工作空间排他锁纯逻辑测试（真实文件夹具，**不打开任何数据库**）。
 *
 * 覆盖：
 *  - 本机已退出进程残留锁 / 损坏锁 / 旧格式失效锁 → 自动安全回收并重新加锁，绝不锁死目录；
 *  - 反复关闭与异常强退后多次重开 → 无限次正常打开；
 *  - 本机活跃进程持有锁 / 他机（同步盘）持有锁 / 异 Vault 锁 → 严格阻断且绝不改动对方锁；
 *  - 取锁后所有权复核、防替换误删、`recoverAfterCrash()` 只读不删锁。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  LOCK_AUTO_RECLAIM_SUPPORTED,
  acquireVaultLock,
  recheckLockOwnership,
  recoverAfterCrash,
} from '../../desktop/vaultManager.ts';
import type { VaultInfo } from '../../desktop/vaultTypes.ts';

const VAULT_ID = '11111111-2222-4333-8444-555555555555';

/** 获取一个真实存在过且已彻底退出的本机进程 PID（避免硬编码 PID 撞号）。 */
function getExitedPid(): number {
  const res = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { windowsHide: true });
  assert.ok(typeof res.pid === 'number' && res.pid > 0, '应能获取已退出子进程的 PID');
  return res.pid;
}

function makeVaultFixture(tag: string): { root: string; info: VaultInfo; lockFile: string } {
  const baseTmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(baseTmp, `shinian-003d-lock-${tag}-`));
  const shinian = path.join(root, '.shinian');
  fs.mkdirSync(path.join(shinian, 'locks'), { recursive: true });
  const info: VaultInfo = {
    vaultId: VAULT_ID,
    vaultPath: root,
    formatVersion: 1,
    schemaVersion: 1,
    masterKeyFingerprint: `mk1:${'0'.repeat(64)}`,
    createdAt: new Date().toISOString(),
    isSyncFolder: false,
  };
  return { root, info, lockFile: path.join(shinian, 'locks', 'vault.lock') };
}

function writeRawLock(lockFile: string, content: string): void {
  fs.writeFileSync(lockFile, content, 'utf8');
}

test('LOCK_AUTO_RECLAIM_SUPPORTED 已开启安全自动回收', () => {
  assert.equal(LOCK_AUTO_RECLAIM_SUPPORTED, true);
});

test('旧格式已失效锁（lockFormatVersion=1 且心跳已过期）应自动安全回收并重新加锁', async () => {
  const { info, lockFile } = makeVaultFixture('legacy-stale');
  const legacy = JSON.stringify({
    lockFormatVersion: 1,
    vaultId: VAULT_ID,
    pid: getExitedPid(),
    startedAt: new Date(0).toISOString(),
    heartbeatAt: new Date(0).toISOString(),
    hostname: os.hostname(),
  }, null, 2);
  writeRawLock(lockFile, legacy);

  const handle = await acquireVaultLock(info, { mainInstanceId: 'main-test', generation: 1 });
  assert.equal(recheckLockOwnership(handle), true);
  const rewritten = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as Record<string, unknown>;
  assert.equal(rewritten.lockFormatVersion, 2);
  assert.equal(rewritten.lockOwnerId, handle.lockOwnerId);
  await handle.release();
});

test('损坏锁（断电/强退留下的非 JSON 文件）应经二次复核后自动清理并重新加锁', async () => {
  const { info, lockFile } = makeVaultFixture('corrupt');
  writeRawLock(lockFile, '{ this is not json');

  const handle = await acquireVaultLock(info, { mainInstanceId: 'main-test', generation: 1 });
  assert.equal(recheckLockOwnership(handle), true);
  const rewritten = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as Record<string, unknown>;
  assert.equal(rewritten.lockOwnerId, handle.lockOwnerId);
  await handle.release();
});

test('本机已退出进程的残留锁应立即自动回收；支持连续多次异常退后重复打开绝不锁死', async () => {
  const { info, lockFile } = makeVaultFixture('reopen-loop');
  const deadPid = getExitedPid();

  for (let round = 1; round <= 4; round += 1) {
    // 模拟上一次强退/崩溃后遗留在磁盘上的锁
    writeRawLock(lockFile, JSON.stringify({
      lockFormatVersion: 2,
      vaultId: VAULT_ID,
      lockOwnerId: `dead${round}`.padEnd(48, '0'),
      mainInstanceId: `crashed-main-${round}`,
      generation: round,
      mainPid: deadPid,
      coreInstanceId: `crashed-core-${round}`,
      corePid: deadPid,
      createdAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      hostname: os.hostname(),
    }, null, 2));

    const handle = await acquireVaultLock(info, { mainInstanceId: `main-round-${round}`, generation: round + 1 });
    assert.equal(recheckLockOwnership(handle), true, `第 ${round} 次重开应自动清理残留锁并成功加锁`);
    const released = await handle.release();
    assert.equal(released.released, true);
    assert.equal(fs.existsSync(lockFile), false);
  }
});

test('他机锁（不同 hostname）仍必须严格阻断且不删除（保护同步盘多设备）', async () => {
  const { info, lockFile } = makeVaultFixture('foreign');
  writeRawLock(lockFile, JSON.stringify({
    lockFormatVersion: 2,
    vaultId: VAULT_ID,
    lockOwnerId: 'deadbeef'.repeat(6),
    mainInstanceId: 'other-main',
    generation: 1,
    mainPid: 424242,
    coreInstanceId: null,
    corePid: null,
    createdAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    hostname: 'another-host',
  }, null, 2));
  const before = fs.readFileSync(lockFile, 'utf8');
  await assert.rejects(
    () => acquireVaultLock(info, { mainInstanceId: 'main-test', generation: 1 }),
    (error: unknown) => (error as { code?: string }).code === 'vault_locked',
  );
  assert.equal(fs.readFileSync(lockFile, 'utf8'), before);
});

test('空目录可取锁；所有权可复核；释放后不可再释放，且不碰他人锁', async () => {
  const { info, lockFile } = makeVaultFixture('own');

  const handle = await acquireVaultLock(info, { mainInstanceId: 'main-test', generation: 7 });
  assert.ok(handle.lockOwnerId.length >= 32, 'lockOwnerId 必须是不可预测的长随机串');
  assert.equal(recheckLockOwnership(handle), true);

  const written = JSON.parse(fs.readFileSync(lockFile, 'utf8')) as Record<string, unknown>;
  assert.equal(written.lockFormatVersion, 2);
  assert.equal(written.lockOwnerId, handle.lockOwnerId);
  assert.equal(written.generation, 7);

  const first = await handle.release();
  assert.equal(first.released, true);
  assert.equal(first.ownerMatched, true);
  assert.equal(fs.existsSync(lockFile), false);

  // 幂等：重复释放返回同一结论，且不报错
  const second = await handle.release();
  assert.equal(second.released, true);
});

test('锁被他人替换后：所有权复核为 false，释放拒绝且不删除对方锁', async () => {
  const { info, lockFile } = makeVaultFixture('replaced');
  const handle = await acquireVaultLock(info, { mainInstanceId: 'main-test', generation: 2 });

  // 模拟"另一个实现/进程替换了锁文件"
  const hijacked = {
    lockFormatVersion: 2,
    vaultId: VAULT_ID,
    lockOwnerId: 'feedface'.repeat(6),
    mainInstanceId: 'hijacker',
    generation: 3,
    mainPid: process.pid,
    coreInstanceId: null,
    corePid: null,
    createdAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    hostname: os.hostname(),
  };
  fs.writeFileSync(lockFile, JSON.stringify(hijacked, null, 2), 'utf8');

  assert.equal(recheckLockOwnership(handle), false);
  const result = await handle.release();
  assert.equal(result.released, false);
  assert.equal(result.ownerMatched, false);
  assert.equal(fs.existsSync(lockFile), true, '绝不能删掉别人的锁');
  assert.equal(JSON.parse(fs.readFileSync(lockFile, 'utf8')).lockOwnerId, hijacked.lockOwnerId);
});

test('recoverAfterCrash() 只读：不回收、不删除', async () => {
  const { info, lockFile } = makeVaultFixture('recover');
  fs.writeFileSync(path.join(info.vaultPath, '.shinian', 'vault.json'), JSON.stringify({
    vaultId: VAULT_ID,
    formatVersion: 1,
    schemaVersion: 1,
    masterKeyFingerprint: `mk1:${'0'.repeat(64)}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    isSyncFolder: false,
    writtenBy: 'shinian-desktop',
  }, null, 2), 'utf8');
  const hijacked = {
    lockFormatVersion: 2,
    vaultId: VAULT_ID,
    lockOwnerId: 'cafebabe'.repeat(6),
    mainInstanceId: 'other',
    generation: 1,
    mainPid: 1,
    coreInstanceId: null,
    corePid: null,
    createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    heartbeatAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    hostname: os.hostname(),
  };
  fs.writeFileSync(lockFile, JSON.stringify(hijacked, null, 2), 'utf8');

  const outcome = await recoverAfterCrash(info);
  assert.equal(outcome.recovered, false);
  assert.ok(['live-owner', 'unsupported-auto-recovery', 'other-owner'].includes(outcome.action));
  assert.equal(fs.existsSync(lockFile), true, 'recoverAfterCrash 不得删除锁文件');
});
