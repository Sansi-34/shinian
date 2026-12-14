/**
 * SHINIAN-ARCH-001A · **待修复缺陷复现用例（当前为红）**
 *
 * 本文件属于 `tests/arch001/pending/`，不进入 `npm run test:unit`，
 * 由 `npm run test:arch001:pending` 执行，并与 `expected-failures.json` 严格比对：
 *  - 出现未登记的新失败 → 失败（禁止悄悄新增缺陷）；
 *  - 登记过的用例开始通过 → 同样失败（强制在修复阶段把它移出 pending 并登记为正式回归）。
 *
 * 覆盖缺陷：ARCH-001C 计划修复的 Vault 锁生命周期隐患（详见
 * docs/architecture/reports/ARCH-001A-baseline.md 的 P0-02 / P0-03）。
 *
 * 隔离纪律：全部使用系统临时目录下的合成 Vault，零真实用户数据。
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

const { acquireVaultLock, LOCK_STALE_HEARTBEAT_MS } = await import('../../../desktop/vaultManager.ts');

const VAULT_ID = '11111111-2222-4333-8444-555555555555';
const createdRoots: string[] = [];
const children: ChildProcess[] = [];

after(() => {
  for (const child of children) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
  for (const root of createdRoots) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function makeVault(tag: string): { root: string; info: Record<string, unknown>; lockFile: string } {
  const baseTmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(baseTmp, `shinian-arch001-pending-${tag}-`));
  createdRoots.push(root);
  const shinian = path.join(root, '.shinian');
  fs.mkdirSync(path.join(shinian, 'locks'), { recursive: true });
  const info = {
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

/** 启动一个长期存活的子进程，用作「另一个真实的、仍然活着的写入者」。 */
function spawnLiveHolder(): number {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], {
    windowsHide: true,
    stdio: 'ignore',
  });
  children.push(child);
  assert.ok(typeof child.pid === 'number' && child.pid > 0, '应能取得存活子进程 PID');
  return child.pid;
}

function lockDocument(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify(
    {
      lockFormatVersion: 2,
      vaultId: VAULT_ID,
      lockOwnerId: randomBytes(24).toString('hex'),
      mainInstanceId: 'other-live-instance',
      generation: 3,
      mainPid: process.pid,
      coreInstanceId: null,
      corePid: null,
      createdAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      heartbeatAt: new Date(Date.now() - LOCK_STALE_HEARTBEAT_MS - 15_000).toISOString(),
      hostname: os.hostname(),
      ...overrides,
    },
    null,
    2,
  );
}

test('PEND-LOCK-01 持有者主进程仍然存活时，即使心跳已过期也不得回收其锁（防止双写入者）', async () => {
  const { info, lockFile } = makeVault('live-owner');
  const livePid = spawnLiveHolder();
  // 场景：另一个拾念实例的主进程**还活着**，只是它的心跳因为长时间同步阻塞（备份/恢复）而超过 45 秒。
  fs.writeFileSync(lockFile, lockDocument({ mainPid: livePid, corePid: null }), 'utf8');

  await assert.rejects(
    () => acquireVaultLock(info as never, { mainInstanceId: 'probe', generation: 1 }),
    (error: unknown) => (error as { code?: string }).code === 'vault_locked',
    '持有者主进程仍存活（PID ' + String(livePid) + '）时，必须判定为「被占用」并阻断，'
      + '不得依据「心跳静默」回收锁——那会让两个 Core 同时写同一个 SQLite。',
  );
});

test('PEND-LOCK-02 锁所有权被外部接管后，必须主动通知上层（当前只静默停心跳）', async () => {
  const { info, lockFile } = makeVault('ownership-loss');
  const handle = (await acquireVaultLock(info as never, { mainInstanceId: 'probe', generation: 1 })) as unknown as {
    lockFile: string;
    updateCoreBinding: (binding: { coreInstanceId: string | null; corePid: number | null }) => void;
    isHeartbeatActive: () => boolean;
    onOwnershipLost?: (listener: (detail: string) => void) => void;
    release: () => Promise<unknown>;
  };

  let notified = 0;
  handle.onOwnershipLost?.(() => {
    notified += 1;
  });

  // 外部把锁换成别人的（模拟锁被回收 / 被第三方程序删除后重建）。
  fs.writeFileSync(lockFile, lockDocument({ mainPid: process.pid }), 'utf8');

  // 触发一次所有权复核（与心跳 tick 走同一条 stillOwner 路径）。
  handle.updateCoreBinding({ coreInstanceId: null, corePid: null });

  assert.equal(handle.isHeartbeatActive(), false, '复核失败后心跳必须停止（当前实现已满足）');
  assert.equal(
    notified,
    1,
    '所有权丢失必须通过回调通知上层（SHELL 才能停机/告警）；'
      + '当前实现只写 lastVaultDiagnostic，上层无从得知，会继续在别人的锁下写入。',
  );
});
