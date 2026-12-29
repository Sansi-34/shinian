/**
 * 场景 9：停机恢复失败且自动回滚失败。
 *
 * 语义：上次异常退出后再次打开 Vault 时，如果**无法证明旧写入者已停止**，
 * 自动恢复必须失败关闭（fail-closed）：只做只读诊断，绝不删除锁、绝不放行新写入者。
 * 「回滚也失败」的情形下更危险——一旦误删锁或误报 recovered:true，
 * 就会在没有排他锁的情况下开始写入，直接构成双写入者。
 *
 * 本用例锁死三条：①不能证明旧写入者已死 → recovered=false；
 * ②锁文件必须原样保留；③诊断结论必须是「不支持自动恢复」而不是「已恢复」。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const { recoverAfterCrash } = await import('../../../desktop/vaultManager.ts');

const VAULT_ID = '11111111-2222-4333-8444-555555555555';
const roots: string[] = [];
const children: ChildProcess[] = [];

after(() => {
  for (const child of children) {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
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
  const root = fs.mkdtempSync(path.join(baseTmp, `shinian-arch001-s09-${tag}-`));
  roots.push(root);
  const shinian = path.join(root, '.shinian');
  fs.mkdirSync(path.join(shinian, 'locks'), { recursive: true });
  fs.writeFileSync(path.join(shinian, 'vault.json'), JSON.stringify({
    vaultId: VAULT_ID,
    formatVersion: 1,
    schemaVersion: 1,
    masterKeyFingerprint: `mk1:${'0'.repeat(64)}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    isSyncFolder: false,
    writtenBy: 'arch001-scenario',
  }, null, 2), 'utf8');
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

function spawnLiveHolder(): number {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { windowsHide: true, stdio: 'ignore' });
  children.push(child);
  assert.ok(typeof child.pid === 'number' && child.pid > 0);
  return child.pid;
}

test('SC-09a 旧写入者仍存活时，崩溃恢复必须失败关闭且保留锁文件', async () => {
  const { info, lockFile } = makeVault('live');
  const livePid = spawnLiveHolder();
  const raw = JSON.stringify({
    lockFormatVersion: 2,
    vaultId: VAULT_ID,
    lockOwnerId: randomBytes(24).toString('hex'),
    mainInstanceId: 'crashed-instance',
    generation: 4,
    mainPid: livePid,
    coreInstanceId: null,
    corePid: null,
    createdAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
    hostname: os.hostname(),
  }, null, 2);
  fs.writeFileSync(lockFile, raw, 'utf8');

  const outcome = await recoverAfterCrash(info as never);
  assert.equal(outcome.recovered, false, '无法证明旧写入者已停止时，绝不能声称「已恢复」');
  assert.equal(fs.existsSync(lockFile), true, '锁文件必须原样保留');
  assert.equal(fs.readFileSync(lockFile, 'utf8'), raw, '锁文件内容不得被改动');
  assert.ok(
    ['live-owner', 'other-owner', 'unknown-owner', 'unsupported-auto-recovery'].includes(String(outcome.action)),
    `诊断结论必须是「所有者仍存活 / 属于他人 / 所有者未知 / 不支持自动恢复」之一，实际为 ${String(outcome.action)}`,
  );
  assert.equal(outcome.action, 'live-owner', '旧写入者存活时结论应精确为 live-owner（便于排障）');
});

test('SC-09b 锁文件不可解析（疑似断电）时，恢复只做诊断、不删除', async () => {
  const { info, lockFile } = makeVault('corrupt');
  fs.writeFileSync(lockFile, '{"lockFormatVersion": 2, "vaultId": "', 'utf8');
  const outcome = await recoverAfterCrash(info as never);
  assert.equal(outcome.recovered, false, '不可解析的锁不得被自动恢复');
  assert.equal(fs.existsSync(lockFile), true, '不可解析的锁也必须保留，交由正常打开流程安全清理');
});

test('SC-09c 锁不存在时，恢复明确报告 no-lock（不误判为已恢复）', async () => {
  const { info } = makeVault('missing');
  const outcome = await recoverAfterCrash(info as never);
  assert.equal(outcome.recovered, false, '没有锁时不应报告 recovered=true');
  assert.equal(outcome.action, 'no-lock', '没有锁时结论必须是 no-lock');
});
