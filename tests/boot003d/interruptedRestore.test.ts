/** 只在 makeTempRoot 生成的独立目录内恢复。子进程在指定的真实改名操作后立即退出，不执行 catch/finally。 */
import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cleanupTempRoots, makeTempRoot, writeTextFile } from './helpers.ts';
import { setSafeStorage } from '../../desktop/keyStore.ts';
import {
  acquireVaultLock, createVault, ensureVaultLayout, inspectVaultForOpen, openVault, vaultPathsFor,
} from '../../desktop/vaultManager.ts';
import {
  createOfflineBackup, listOfflineBackups, restoreOfflineBackup, verifyOfflineBackup,
} from '../../desktop/offlineBackup.ts';
import { interruptedRestoreEntries, RESTORE_RECEIPT_NAME } from '../../desktop/recovery/restoreGuard.ts';
import { saveSafetyCopy } from '../../desktop/recovery/safetyCopy.ts';
import { promptStartupFailure } from '../../desktop/startupVault.ts';

beforeEach(() => setSafeStorage({
  isEncryptionAvailable: () => true,
  encryptString: value => Buffer.from('synthetic:' + value),
  decryptString: bytes => {
    assert.ok(bytes.toString().startsWith('synthetic:'));
    return bytes.toString().slice(10);
  },
}));
afterEach(() => { setSafeStorage(null); cleanupTempRoots(); });

function snapshot(root: string) {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => {
    const file = path.join(entry.parentPath, entry.name);
    const hash = entry.isFile() ? createHash('sha256').update(fs.readFileSync(file)).digest('hex') : '-';
    return [path.relative(root, file), hash];
  }).sort();
}

async function fixture() {
  const root = makeTempRoot('恢复中断');
  const opts = { keyStoreDir: path.join(root, 'keys') };
  const vaultPath = path.join(root, '工作空间');
  const vault = await createVault(vaultPath, opts);
  const paths = vaultPathsFor(vaultPath);
  function version(epoch: string) {
    fs.writeFileSync(paths.controlDb, '控制库-' + epoch);
    fs.writeFileSync(paths.tenantDb, '业务库-' + epoch);
    writeTextFile(path.join(paths.attachmentsDir, '记录', '附件.txt'), '附件-' + epoch);
  }
  const options = { vault, backupsDir: paths.backupsDir, appVersion: 'test', writersConfirmedStopped: true };
  version('原先');
  const old = createOfflineBackup(options);
  assert.ok(old.ok);
  version('最新');
  const restore = { ...options, bundlePath: old.bundlePath, expectedManifestSha256: old.manifestSha256 };
  const ui: Parameters<typeof saveSafetyCopy>[0] = {
    vaultPath, ...opts, active: () => true,
    chooseLegacyBackup: async () => assert.fail('存在恢复回执时不得改选其他备份'),
    chooseParent: async () => root, confirm: async () => true,
  };
  return { root, opts, paths, options, restore, ui };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function interrupt(f: Fixture, after: string) {
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    import fs from 'node:fs';
    import path from 'node:path';
    import { restoreOfflineBackup } from './desktop/offlineBackup.ts';
    const { restore, after } = JSON.parse(fs.readFileSync(0, 'utf8'));
    const move = fs.renameSync;
    fs.renameSync = (from, to) => {
      move(from, to);
      const file = path.basename(to);
      if (file === after || file.startsWith('.' + after + '-')) process.exit(74);
    };
    restoreOfflineBackup(restore);
    process.exit(1);
  `], {
    windowsHide: true, timeout: 30000, encoding: 'utf8',
    input: JSON.stringify({ restore: f.restore, after }),
  });
  assert.equal(child.status, 74, child.stderr || child.error?.message || '未到达预期中断点');
}

function assertVersion(vaultPath: string, epoch: string) {
  const paths = vaultPathsFor(vaultPath);
  assert.equal(fs.readFileSync(paths.controlDb, 'utf8'), '控制库-' + epoch);
  assert.equal(fs.readFileSync(paths.tenantDb, 'utf8'), '业务库-' + epoch);
  assert.equal(fs.readFileSync(path.join(paths.attachmentsDir, '记录', '附件.txt'), 'utf8'), '附件-' + epoch);
}

function onlySafety(f: Fixture) {
  const entries = listOfflineBackups(f.paths.backupsDir, f.options.vault);
  assert.equal(entries.length, 2);
  assert.ok(entries.every(entry => verifyOfflineBackup(entry.bundlePath).ok));
  const safety = entries.find(entry => entry.kind === 'pre-restore');
  assert.ok(safety);
  return safety.bundlePath;
}

for (const after of ['vault.json', 'control.sqlite', 'tenant.sqlite', 'attachments-previous', 'attachments']) {
  test('中断恢复 · 换入或移走 ' + after + ' 后强退，原库封写，另存找回完整的恢复前状态', async () => {
    const f = await fixture();
    interrupt(f, after);
    const { paths, opts, options, restore, ui } = f;
    const before = snapshot(paths.vaultRoot);
    const keys = snapshot(opts.keyStoreDir);
    const error = { code: 'vault_restore_interrupted' };
    await assert.rejects(inspectVaultForOpen(paths.vaultRoot, opts), error);
    await assert.rejects(openVault(paths.vaultRoot, opts), error);
    await assert.rejects(createVault(paths.vaultRoot, opts), error);
    await assert.rejects(ensureVaultLayout(options.vault), error);
    await assert.rejects(acquireVaultLock(options.vault), error);
    assert.equal(createOfflineBackup(options).ok, false);
    const retry = restoreOfflineBackup(restore);
    assert.ok(!retry.ok && !retry.rejectedBeforeWrite);
    const safety = onlySafety(f);
    const copy = await saveSafetyCopy({ ...ui, confirm: async info => {
      assert.equal(info.source, safety);
      assert.equal(info.attachments, 1);
      assert.equal(info.fileCount, 4);
      return true;
    } });
    assert.ok(copy && path.dirname(copy) === f.root);
    assert.equal((await openVault(copy, opts)).vaultId, options.vault.vaultId);
    assertVersion(copy, '最新');
    assert.deepEqual(fs.readdirSync(vaultPathsFor(copy).shinianDir).sort(), ['attachments', 'control.sqlite', 'tenant.sqlite', 'vault.json']);
    assert.deepEqual(snapshot(paths.vaultRoot), before);
    assert.deepEqual(snapshot(opts.keyStoreDir), keys);
    await assert.rejects(openVault(paths.vaultRoot, opts), error);
  });
}

test('中断恢复 · 已核验提交但尚未清理旧目录就强退，可以正常打开已提交版本', async () => {
  const f = await fixture();
  interrupt(f, 'restore-finished');
  assert.ok(fs.readdirSync(f.paths.shinianDir).some(n => n.startsWith('.restore-finished-')));
  assert.equal((await openVault(f.paths.vaultRoot, f.opts)).vaultId, f.options.vault.vaultId);
  assertVersion(f.paths.vaultRoot, '原先');
  assert.equal(createOfflineBackup(f.options).ok, true);
});

/** 生成等效的旧版中断现场，旧包无 restore.json。 */
function legacy(f: Fixture) {
  const safety = createOfflineBackup({ ...f.options, kind: 'pre-restore' });
  assert.ok(safety.ok);
  const stage = path.join(f.paths.shinianDir, '.restore-staging-123-abcdef012345');
  fs.mkdirSync(stage);
  return { stage, backup: safety.bundlePath, sha: safety.manifestSha256 };
}

test('中断恢复 · 旧版必须明确选择安全副本，不能使用普通备份或其他工作空间的副本', async () => {
  const f = await fixture();
  const { backup } = legacy(f);
  const other = await fixture();
  const foreign = createOfflineBackup({ ...other.options, kind: 'pre-restore' });
  assert.ok(foreign.ok);
  const before = snapshot(f.root);
  const pick = (dir: string | null) => saveSafetyCopy({ ...f.ui, chooseLegacyBackup: async () => dir });
  assert.equal(await pick(null), null);
  await assert.rejects(pick(f.restore.bundlePath), /只能选择/);
  await assert.rejects(pick(foreign.bundlePath), /只能选择/);
  assert.deepEqual(snapshot(f.root), before);
  const misplaced = createOfflineBackup({ ...other.options, backupsDir: f.paths.backupsDir, kind: 'pre-restore' });
  assert.ok(misplaced.ok);
  await assert.rejects(pick(misplaced.bundlePath), /不匹配/);
  const copy = await pick(backup);
  assert.ok(copy);
  assertVersion(copy, '最新');
});

test('中断恢复 · 取消另存、退出或误选原库、密钥目录和其他工作空间时不创建文件', async () => {
  const f = await fixture();
  const { backup } = legacy(f);
  const other = await fixture();
  const before = snapshot(f.root);
  const ui = { ...f.ui, chooseLegacyBackup: async () => backup };
  assert.equal(await saveSafetyCopy({ ...ui, chooseParent: async () => null }), null);
  assert.equal(await saveSafetyCopy({ ...ui, confirm: async () => false }), null);
  let active = true;
  assert.equal(await saveSafetyCopy({ ...ui, active: () => active, confirm: async () => { active = false; return true; } }), null);
  for (const parent of [f.paths.vaultRoot, f.paths.attachmentsDir, f.opts.keyStoreDir, other.paths.attachmentsDir]) {
    await assert.rejects(saveSafetyCopy({ ...ui, chooseParent: async () => parent }), /工作空间/);
  }
  assert.deepEqual(snapshot(f.root), before);
});

test('中断恢复 · 回执损坏、目录越界、选中的清单变化和同长度内容损坏均拒绝另存', async () => {
  const f = await fixture();
  const { stage, backup, sha } = legacy(f);
  const file = path.join(stage, RESTORE_RECEIPT_NAME);
  const receipt = { version: 1, safetyBundle: path.basename(backup), safetySha256: sha };
  for (const text of ['{', ' '.repeat(65537), JSON.stringify({ ...receipt, safetyBundle: '../' + receipt.safetyBundle }),
    JSON.stringify({ ...receipt, safetySha256: '0'.repeat(64) })]) {
    fs.writeFileSync(file, text);
    await assert.rejects(saveSafetyCopy(f.ui), /记录|安全副本/);
  }
  fs.writeFileSync(file, JSON.stringify(receipt));
  const manifest = path.join(backup, 'manifest.json');
  const bytes = fs.readFileSync(manifest);
  await assert.rejects(saveSafetyCopy({ ...f.ui, confirm: async () => {
    fs.appendFileSync(manifest, '\n');
    return true;
  } }), /变化/);
  fs.writeFileSync(manifest, bytes);
  fs.writeFileSync(path.join(backup, 'tenant.sqlite'), '业务库-改动');
  await assert.rejects(saveSafetyCopy(f.ui), /安全副本/);
  assert.ok(!fs.readdirSync(f.root).some(entry => entry.startsWith('拾念恢复-')));
});

test('中断恢复 · 确认后附件被改写时不发布半份工作空间，原库仍被保护', async () => {
  const f = await fixture();
  const { backup } = legacy(f);
  const original = fs.readFileSync(f.paths.tenantDb);
  await assert.rejects(saveSafetyCopy({ ...f.ui, chooseLegacyBackup: async () => backup, confirm: async () => {
    fs.writeFileSync(path.join(backup, 'attachments', '记录', '附件.txt'), '附件-损坏');
    return true;
  } }), /另存未完成/);
  const copy = fs.readdirSync(f.root).find(entry => entry.startsWith('拾念恢复-'));
  assert.ok(copy);
  assert.ok(!fs.existsSync(path.join(f.root, copy, '.shinian')));
  const priorKeys = snapshot(f.opts.keyStoreDir);
  await assert.rejects(createVault(path.join(f.root, copy), f.opts), { code: 'vault_already_exists' });
  assert.deepEqual(snapshot(f.opts.keyStoreDir), priorKeys);
  assert.deepEqual(fs.readFileSync(f.paths.tenantDb), original);
  await assert.rejects(openVault(f.paths.vaultRoot, f.opts), { code: 'vault_restore_interrupted' });
});

test('中断恢复 · 启动时取消另存回到原对话框，成功只打开新副本，Esc 退出', async () => {
  let shown = 0;
  const action = await promptStartupFailure({
    canReselect: true, canRetry: false,
    ask: async (buttons, cancelId) => {
      shown++;
      assert.deepEqual(buttons, ['另存安全副本', '重新选择工作空间', '退出']);
      assert.equal(cancelId, 2);
      return 0;
    },
    saveCopy: async () => shown > 1 ? 'new-copy' : null,
    choose: async () => assert.fail('不得隐式选择其他工作空间'),
  });
  assert.equal(shown, 2);
  assert.deepEqual(action, { kind: 'reselect', vaultPath: 'new-copy' });
  assert.deepEqual(await promptStartupFailure({
    canReselect: true, canRetry: false, ask: async (_, cancelId) => cancelId,
    saveCopy: async () => assert.fail('取消时不能复制'), choose: async () => null,
  }), { kind: 'exit' });
});

test('中断恢复 · 进度回执未能发布时不替换原件', async t => {
  const f = await fixture();
  const move = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (path.basename(String(to)) === RESTORE_RECEIPT_NAME) throw new Error('进度回执写入受阻');
    move(from, to);
  });
  const result = restoreOfflineBackup(f.restore);
  assert.ok(!result.ok && result.code === 'restore_staging_failed');
  assertVersion(f.paths.vaultRoot, '最新');
  assert.deepEqual(interruptedRestoreEntries(f.paths.shinianDir), []);
  onlySafety(f);
});

test('中断恢复 · 换入文件实际损坏或无法提交完成标志时，不得报成功或清理原件', async t => {
  for (const failure of ['corrupt', 'retire']) {
    const f = await fixture();
    const move = fs.renameSync;
    const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (failure === 'retire' && path.basename(String(to)).startsWith('.restore-finished-')) throw new Error('暂存目录被占用');
      move(from, to);
      if (failure === 'corrupt' && to === f.paths.attachmentsDir) fs.writeFileSync(f.paths.tenantDb, '业务库-损坏');
    });
    const result = restoreOfflineBackup(f.restore);
    mock.mock.restore();
    assert.ok(!result.ok && result.code === 'restore_failed');
    assert.equal(interruptedRestoreEntries(f.paths.shinianDir).length, 1);
    await assert.rejects(openVault(f.paths.vaultRoot, f.opts), { code: 'vault_restore_interrupted' });
    const copy = await saveSafetyCopy(f.ui);
    assert.ok(copy);
    assertVersion(copy, '最新');
  }
});

test('中断恢复 · 回滚后的数据库复核不通过时保留现场，不得放行下一次启动', async t => {
  const f = await fixture();
  const move = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === f.paths.tenantDb) throw new Error('禁止换入');
    move(from, to);
    if (to === f.paths.controlDb && path.basename(String(from)).startsWith('rollback-')) {
      fs.writeFileSync(f.paths.controlDb, '回滚后出现异常');
    }
  });
  const result = restoreOfflineBackup(f.restore);
  assert.ok(!result.ok && result.code === 'restore_failed');
  await assert.rejects(openVault(f.paths.vaultRoot, f.opts), { code: 'vault_restore_interrupted' });
  assert.equal(interruptedRestoreEntries(f.paths.shinianDir).length, 1);
  onlySafety(f);
});
