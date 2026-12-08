/**
 * DESKTOP-BOOT-003D · A 项纯逻辑单元测试 —— 排他锁的所有权校验（FIX-03）。
 *
 * 被测实现：`desktop/vaultManager.ts` 的 `acquireVaultLock` / `recheckLockOwnership` /
 * `updateCoreBinding` / `release`。
 * 边界：只在系统临时目录里读写 `vault.lock`（JSON 授权记录），
 * **不打开任何数据库**、不创建 Vault 业务文件、不启动任何进程。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { cleanupTempRoots, makeTempRoot } from './helpers.ts';
import {
  acquireVaultLock,
  readVaultLock,
  recheckLockOwnership,
  vaultPathsFor,
} from '../../desktop/vaultManager.ts';
import { VAULT_ERROR_CODES } from '../../desktop/vaultTypes.ts';

const VAULT_ID = '11111111-2222-4333-8444-555555555555';

after(() => {
  cleanupTempRoots();
});

interface LockDocShape {
  lockFormatVersion: number;
  vaultId: string;
  lockOwnerId: string;
  mainInstanceId: string;
  mainPid: number;
  generation: number;
  coreInstanceId: string | null;
  corePid: number | null;
  createdAt: string;
  heartbeatAt: string;
  hostname: string;
}

function readLockFile(lockFile: string): LockDocShape {
  return JSON.parse(fs.readFileSync(lockFile, 'utf8')) as LockDocShape;
}

function writeLockFile(lockFile: string, document: LockDocShape): void {
  fs.writeFileSync(lockFile, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
}

function foreignLockDocument(overrides: Partial<LockDocShape> = {}): LockDocShape {
  return {
    lockFormatVersion: 2,
    vaultId: VAULT_ID,
    lockOwnerId: 'f'.repeat(48),
    mainInstanceId: 'other-main-instance',
    mainPid: process.pid,
    generation: 7,
    coreInstanceId: null,
    corePid: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    heartbeatAt: '2026-12-01T00:00:00.000Z',
    hostname: os.hostname(),
    ...overrides,
  };
}

/* ==========================================================================
 * 正向：取锁 → 复核 → 释放
 * ========================================================================== */

test('T04-1 锁所有权：取得锁后复核为"本所有者"，释放后不再持有（正向）', async () => {
  const vaultPath = makeTempRoot('拾念 003d 锁 正向');
  const info = { vaultId: VAULT_ID, vaultPath };
  const handle = await acquireVaultLock(info);

  assert.equal(recheckLockOwnership(handle), true, '刚取得的锁必须被复核为本进程所有');

  const document = readLockFile(handle.lockFile);
  assert.equal(document.lockOwnerId, handle.lockOwnerId);
  assert.equal(document.vaultId, VAULT_ID);
  assert.equal(document.lockFormatVersion, 2);

  const released = await handle.release();
  assert.deepEqual(
    { released: released.released, ownerMatched: released.ownerMatched },
    { released: true, ownerMatched: true },
  );
  assert.equal(fs.existsSync(handle.lockFile), false, '释放后锁文件应被删除');
  assert.equal(recheckLockOwnership(handle), false, '锁文件不存在时复核必须 fail closed');
});

/* ==========================================================================
 * 反向：所有权不符 / 不可判定 一律拒绝
 * ========================================================================== */

test('T04-2 锁所有权：锁被其它所有者接管后复核必须为 false（反向）', async () => {
  const vaultPath = makeTempRoot('拾念 003d 锁 接管');
  const handle = await acquireVaultLock({ vaultId: VAULT_ID, vaultPath });
  assert.equal(recheckLockOwnership(handle), true);

  // 模拟另一个受管实例接管锁文件（owner 变化）。
  writeLockFile(handle.lockFile, foreignLockDocument());
  assert.equal(recheckLockOwnership(handle), false, '所有者不一致时不得判定为自己');

  // 反向的落点：失去所有权后 updateCoreBinding 不得改写他人的锁。
  const before = fs.readFileSync(handle.lockFile, 'utf8');
  handle.updateCoreBinding({ coreInstanceId: 'core-of-old-owner', corePid: 424242 });
  assert.equal(fs.readFileSync(handle.lockFile, 'utf8'), before, '失去所有权后不得写锁文件');

  // 释放也不得删除他人的锁。
  const released = await handle.release();
  assert.equal(released.released, false);
  assert.equal(released.ownerMatched, false);
  assert.equal(fs.existsSync(handle.lockFile), true, '复核失败时不得删除锁文件（fail closed）');
});

test('T04-3 锁所有权：旧格式 / 不可解析 / 缺文件 / 非法句柄一律 false（反向矩阵）', async () => {
  const vaultPath = makeTempRoot('拾念 003d 锁 不可判定');
  const paths = vaultPathsFor(vaultPath);
  fs.mkdirSync(paths.locksDir, { recursive: true });

  const handle = { lockOwnerId: 'a'.repeat(48), lockFile: paths.lockFile } as Parameters<typeof recheckLockOwnership>[0];

  // ① 旧格式锁（lockFormatVersion=1，没有 lockOwnerId）
  writeLockFile(paths.lockFile, { ...foreignLockDocument(), lockFormatVersion: 1, lockOwnerId: '' });
  assert.equal(recheckLockOwnership(handle), false);

  // ② 不可解析
  fs.writeFileSync(paths.lockFile, '{ not json', 'utf8');
  assert.equal(recheckLockOwnership(handle), false);

  // ③ 缺文件
  fs.unlinkSync(paths.lockFile);
  assert.equal(recheckLockOwnership(handle), false);

  // ④ 非法句柄（空 owner / 非字符串路径 / null）
  assert.equal(recheckLockOwnership({ lockOwnerId: '', lockFile: paths.lockFile } as typeof handle), false);
  assert.equal(recheckLockOwnership({ lockOwnerId: 'b'.repeat(48), lockFile: 42 } as unknown as typeof handle), false);
  assert.equal(recheckLockOwnership(null as unknown as typeof handle), false);
});

test('T04-4 锁所有权：进程内重复取同一 Vault 的锁必须被拒（单写入者，反向）', async () => {
  const vaultPath = makeTempRoot('拾念 003d 锁 重复');
  const info = { vaultId: VAULT_ID, vaultPath };
  const handle = await acquireVaultLock(info);

  await assert.rejects(
    () => acquireVaultLock(info),
    (error: unknown) => (error as { code?: string }).code === VAULT_ERROR_CODES.vault_locked,
  );

  await handle.release();
});

test('T04-5 锁所有权：本机活跃他人锁必须阻断且不回收；本机旧格式活锁同样阻断', async () => {
  const vaultPath = makeTempRoot('拾念 003d 锁 阻断');
  const paths = vaultPathsFor(vaultPath);
  fs.mkdirSync(paths.locksDir, { recursive: true });
  const liveForeign = foreignLockDocument({
    mainPid: process.pid,
    createdAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
  });
  writeLockFile(paths.lockFile, liveForeign);
  const before = fs.readFileSync(paths.lockFile, 'utf8');

  await assert.rejects(
    () => acquireVaultLock({ vaultId: VAULT_ID, vaultPath }),
    (error: unknown) => (error as { code?: string }).code === VAULT_ERROR_CODES.vault_locked,
  );

  // 关键安全断言：本机活跃进程持有锁时，阻断路径不得改写或删除对方的锁。
  assert.equal(fs.readFileSync(paths.lockFile, 'utf8'), before, '阻断路径不得改写或删除活跃实例的锁');

  // 旧格式锁仍关联本机存活进程且心跳新鲜 → 同样以 vault_lock_owner_unknown 阻断。
  writeLockFile(paths.lockFile, {
    ...liveForeign,
    lockFormatVersion: 1,
    lockOwnerId: '',
  });
  await assert.rejects(
    () => acquireVaultLock({ vaultId: VAULT_ID, vaultPath }),
    (error: unknown) => (error as { code?: string }).code === VAULT_ERROR_CODES.vault_lock_owner_unknown,
  );
});

test('T04-6 锁概览只读：readVaultLock 不创建、不改写锁文件（正向 + 反向）', async () => {
  const vaultPath = makeTempRoot('拾念 003d 锁 只读');
  const info = { vaultId: VAULT_ID, vaultPath };
  // 反向：锁不存在时返回 null，且不得顺手创建锁文件。
  assert.equal(await readVaultLock(info), null);
  const paths = vaultPathsFor(vaultPath);
  assert.equal(fs.existsSync(paths.lockFile), false);

  const handle = await acquireVaultLock(info);
  const view = await readVaultLock(info);
  assert.ok(view !== null);
  assert.equal(view.lockOwnerId, handle.lockOwnerId);
  assert.equal(view.ownerKnown, true);
  assert.equal(view.mainPid, process.pid);

  await handle.release();
});
