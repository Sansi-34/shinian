/**
 * 阶段三收尾专项单测：
 *  - 恢复密钥（Recovery Key）真实 scrypt + AES-256-GCM 加解封、AAD 绑定、防弱化参数与换机重封闭环；
 *  - 打包态内置停机备份（desktop/offlineBackup.ts）、清单列举、逐文件 SHA-256 防篡改与带安全回滚点的停机恢复闭环；
 *  - 桌面主进程停机维护与 IPC 15 通道闭环源码护栏。
 *
 * 严格隔离：全部文件操作只在 `os.tmpdir()` 临时目录执行，绝不触碰仓库 `db/`、`backups/` 或真实密钥。
 */
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  computeFingerprint,
  generateMasterKey,
  loadVaultMasterKey,
  saveVaultMasterKey,
  setSafeStorage,
  type SafeStorageLike,
} from '../../desktop/keyStore.ts';
import {
  createRecoveryEnvelope,
  generateRecoveryPassphrase,
  isRecoveryKeyError,
  parseRecoveryEnvelopeJson,
  unlockWithRecoveryKey,
  verifyRecoveryEnvelope,
} from '../../desktop/recoveryKey.ts';
import {
  createOfflineBackup,
  listOfflineBackups,
  restoreOfflineBackup,
  verifyOfflineBackup,
} from '../../desktop/offlineBackup.ts';
import { mayRestartAfterMaintenance, runOfflineMaintenance } from '../../desktop/recovery/maintenanceOutcome.ts';
import {
  CONTROL_DB_FILE_NAME,
  SHINIAN_DIR_NAME,
  TENANT_DB_FILE_NAME,
  VAULT_FORMAT_VERSION,
  VAULT_JSON_FILE_NAME,
  VAULT_SCHEMA_VERSION,
  type VaultInfo,
} from '../../desktop/vaultTypes.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function withTempDir<T>(fn: (dir: string) => Promise<T> | T): Promise<T> {
  const baseTmp = fs.realpathSync.native(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(baseTmp, 'shinian-stage3-s3-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore Windows cleanup race
      }
    });
}

function createFakeVault(rootDir: string, options?: { vaultId?: string; masterKey?: Buffer }) {
  const vaultId = options?.vaultId ?? randomUUID();
  const masterKey = options?.masterKey ?? generateMasterKey();
  const fingerprint = computeFingerprint(masterKey);
  const vaultPath = path.join(rootDir, 'vault');
  const shinianDir = path.join(vaultPath, SHINIAN_DIR_NAME);
  const attachmentsDir = path.join(shinianDir, 'attachments');
  const backupsDir = path.join(shinianDir, 'backups');
  fs.mkdirSync(shinianDir, { recursive: true });
  fs.mkdirSync(path.join(attachmentsDir, '2026', 'pdf'), { recursive: true });
  fs.mkdirSync(backupsDir, { recursive: true });

  const now = new Date().toISOString();
  const vaultJson = {
    vaultId,
    label: '测试工作空间',
    formatVersion: VAULT_FORMAT_VERSION,
    schemaVersion: VAULT_SCHEMA_VERSION,
    masterKeyFingerprint: fingerprint,
    createdAt: now,
    lastOpenedAt: now,
  };
  fs.writeFileSync(path.join(shinianDir, VAULT_JSON_FILE_NAME), `${JSON.stringify(vaultJson, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(shinianDir, CONTROL_DB_FILE_NAME), Buffer.from('SQLITE_CONTROL_V1_DATA', 'utf8'));
  fs.writeFileSync(path.join(shinianDir, TENANT_DB_FILE_NAME), Buffer.from('SQLITE_TENANT_V1_RECORDS', 'utf8'));
  fs.writeFileSync(path.join(attachmentsDir, 'note.txt'), Buffer.from('attachment-v1', 'utf8'));
  fs.writeFileSync(path.join(attachmentsDir, '2026', 'pdf', 'paper.pdf'), Buffer.from('%PDF-1.7-v1', 'utf8'));

  const info: VaultInfo = {
    vaultId,
    label: '测试工作空间',
    vaultPath,
    formatVersion: VAULT_FORMAT_VERSION,
    schemaVersion: VAULT_SCHEMA_VERSION,
    masterKeyFingerprint: fingerprint,
    createdAt: now,
    isSyncFolder: false,
  };

  return { vaultId, masterKey, fingerprint, vaultPath, shinianDir, attachmentsDir, backupsDir, info };
}

/* ==========================================================================
 * 一、恢复密钥（Recovery Key）密码学与换机闭环测试
 * ========================================================================== */

test('R01 generateRecoveryPassphrase 生成高熵无歧义口令且两次不重复', () => {
  const p1 = generateRecoveryPassphrase();
  const p2 = generateRecoveryPassphrase();
  assert.notEqual(p1, p2);
  assert.match(p1, /^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){5}$/);
  assert.equal(/[01OIL]/.test(p1), false, '不得包含易混淆字符 0/1/O/I/L');
});

test('R02 createRecoveryEnvelope → verify → unlockWithRecoveryKey 完整往返且不污染原 Buffer', async () => {
  const vaultId = randomUUID();
  const masterKey = generateMasterKey();
  const originalHex = masterKey.toString('hex');
  const passphrase = generateRecoveryPassphrase();

  const envelope = await createRecoveryEnvelope(vaultId, masterKey, passphrase);
  assert.equal(masterKey.toString('hex'), originalHex, '不得篡改调用方主密钥 Buffer');
  assert.equal(envelope.formatVersion, 1);
  assert.equal(envelope.kdf, 'scrypt');
  assert.equal(envelope.cipher, 'aes-256-gcm');
  assert.equal(envelope.masterKeyFingerprint, computeFingerprint(masterKey));
  assert.equal(verifyRecoveryEnvelope(envelope).ok, true);

  const parsed = parseRecoveryEnvelopeJson(JSON.stringify(envelope));
  assert.equal(parsed.ok, true);

  const unlocked = await unlockWithRecoveryKey(envelope, passphrase);
  try {
    assert.equal(unlocked.toString('hex'), originalHex);
    assert.notEqual(unlocked, masterKey, '应返回独立 Buffer 实例');
  } finally {
    unlocked.fill(0);
    masterKey.fill(0);
  }
});

test('R03 弱口令与含控制字符口令被拒绝（防弱口令离线爆破）', async () => {
  const vaultId = randomUUID();
  const masterKey = generateMasterKey();
  try {
    await assert.rejects(
      () => createRecoveryEnvelope(vaultId, masterKey, '123456789'),
      (err: unknown) => isRecoveryKeyError(err) && err.code === 'recovery_passphrase_too_short',
    );
    await assert.rejects(
      () => createRecoveryEnvelope(vaultId, masterKey, 'valid-passphrase\nwith-newline'),
      (err: unknown) => isRecoveryKeyError(err) && err.code === 'recovery_passphrase_invalid',
    );
  } finally {
    masterKey.fill(0);
  }
});

test('R04 错误口令解封失败并抛 recovery_unlock_failed（绝不返回占位密钥）', async () => {
  const vaultId = randomUUID();
  const masterKey = generateMasterKey();
  const passphrase = generateRecoveryPassphrase();
  try {
    const envelope = await createRecoveryEnvelope(vaultId, masterKey, passphrase);
    await assert.rejects(
      () => unlockWithRecoveryKey(envelope, 'WRONG-PASS-WORD-9999'),
      (err: unknown) => isRecoveryKeyError(err) && err.code === 'recovery_unlock_failed',
    );
  } finally {
    masterKey.fill(0);
  }
});

test('R05 篡改密文、跨 Vault 替换 vaultId（AAD 绑定）或篡改指纹均被拒绝', async () => {
  const vaultId = randomUUID();
  const masterKey = generateMasterKey();
  const passphrase = generateRecoveryPassphrase();
  try {
    const envelope = await createRecoveryEnvelope(vaultId, masterKey, passphrase);

    // 篡改密文 1 字节
    const rawWrapped = Buffer.from(envelope.wrappedKeyB64, 'base64');
    rawWrapped[0] = (rawWrapped[0]! ^ 0xff) & 0xff;
    await assert.rejects(
      () => unlockWithRecoveryKey({ ...envelope, wrappedKeyB64: rawWrapped.toString('base64') }, passphrase),
      (err: unknown) => isRecoveryKeyError(err) && err.code === 'recovery_unlock_failed',
    );

    // 跨 Vault 篡改 vaultId（即使口令正确，GCM AAD 校验必失败）
    await assert.rejects(
      () => unlockWithRecoveryKey({ ...envelope, vaultId: randomUUID() }, passphrase),
      (err: unknown) => isRecoveryKeyError(err) && err.code === 'recovery_unlock_failed',
    );

    // 篡改指纹字段
    const fakeFp = computeFingerprint(generateMasterKey());
    await assert.rejects(
      () => unlockWithRecoveryKey({ ...envelope, masterKeyFingerprint: fakeFp }, passphrase),
      (err: unknown) => isRecoveryKeyError(err) && err.code === 'recovery_fingerprint_mismatch',
    );
  } finally {
    masterKey.fill(0);
  }
});

test('R06 防参数弱化（N 低于下界）与未知夹带字段均被 verifyRecoveryEnvelope 拒绝', async () => {
  const vaultId = randomUUID();
  const masterKey = generateMasterKey();
  const passphrase = generateRecoveryPassphrase();
  try {
    const envelope = await createRecoveryEnvelope(vaultId, masterKey, passphrase);
    const weakened = { ...envelope, scrypt: { ...envelope.scrypt, N: 16384 } };
    assert.equal(verifyRecoveryEnvelope(weakened).ok, false);
    assert.equal(verifyRecoveryEnvelope(weakened).reason, 'scrypt_N_below_minimum');

    const smuggled = { ...envelope, plainKey: 'secret' } as unknown as typeof envelope;
    assert.equal(verifyRecoveryEnvelope(smuggled).ok, false);
    assert.equal(verifyRecoveryEnvelope(smuggled).reason, 'envelope_has_unexpected_field');
  } finally {
    masterKey.fill(0);
  }
});

test('R07 换机端到端闭环：恢复密钥解封 → 写入新机 safeStorage KeyStore → 读取逐字节一致', () =>
  withTempDir(async (tmpDir) => {
    const vaultId = randomUUID();
    const originalKey = generateMasterKey();
    const originalHex = originalKey.toString('hex');
    const passphrase = generateRecoveryPassphrase();
    const newMachineKeyStore = path.join(tmpDir, 'new-machine-keystore');

    // 模拟新电脑 OS safeStorage（用前缀包裹验证确走 safeStorage 路径）
    const mockSafeStorage: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (plain) => Buffer.from(`MOCK_DPAPI:${plain}`, 'utf8'),
      decryptString: (buf) => {
        const s = buf.toString('utf8');
        if (!s.startsWith('MOCK_DPAPI:')) throw new Error('corrupt');
        return s.slice('MOCK_DPAPI:'.length);
      },
    };
    setSafeStorage(mockSafeStorage);
    try {
      const envelope = await createRecoveryEnvelope(vaultId, originalKey, passphrase);
      const unlocked = await unlockWithRecoveryKey(envelope, passphrase);
      try {
        const saved = await saveVaultMasterKey(vaultId, newMachineKeyStore, unlocked);
        assert.equal(saved.backend, 'safeStorage');
      } finally {
        unlocked.fill(0);
      }

      const reloaded = await loadVaultMasterKey(vaultId, newMachineKeyStore);
      try {
        assert.equal(reloaded.toString('hex'), originalHex);
      } finally {
        reloaded.fill(0);
      }
    } finally {
      setSafeStorage(null);
      originalKey.fill(0);
    }
  }));

/* ==========================================================================
 * 二、内置停机灾备与停机恢复引擎测试（desktop/offlineBackup.ts）
 * ========================================================================== */

test('B01 未确认停止写入者（writersConfirmedStopped=false）拒绝备份且零副作用', () =>
  withTempDir((tmpDir) => {
    const v = createFakeVault(tmpDir);
    const res = createOfflineBackup({
      vault: v.info,
      backupsDir: v.backupsDir,
      appVersion: '0.1.0',
      writersConfirmedStopped: false,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, 'backup_requires_quiescence');
    assert.deepEqual(fs.readdirSync(v.backupsDir), []);
  }));

test('B02 非空 WAL 残留拒绝备份（backup_unclean_wal），0 字节空 WAL 正常放行', () =>
  withTempDir((tmpDir) => {
    const v = createFakeVault(tmpDir);
    const tenantWal = path.join(v.shinianDir, `${TENANT_DB_FILE_NAME}-wal`);
    fs.writeFileSync(tenantWal, Buffer.from('UNFLUSHED_WAL_FRAMES', 'utf8'));

    const blocked = createOfflineBackup({
      vault: v.info,
      backupsDir: v.backupsDir,
      appVersion: '0.1.0',
      writersConfirmedStopped: true,
    });
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.code, 'backup_unclean_wal');

    // 截断为 0 字节后应放行
    fs.writeFileSync(tenantWal, Buffer.alloc(0));
    const ok = createOfflineBackup({
      vault: v.info,
      backupsDir: v.backupsDir,
      appVersion: '0.1.0',
      writersConfirmedStopped: true,
    });
    assert.equal(ok.ok, true);
  }));

test('B03 完整停机备份包含库、元数据与嵌套附件，SHA-256 自洽且绝不打包明文主密钥', () =>
  withTempDir((tmpDir) => {
    const v = createFakeVault(tmpDir);
    const res = createOfflineBackup({
      vault: v.info,
      backupsDir: v.backupsDir,
      appVersion: '0.1.0',
      writersConfirmedStopped: true,
      stopReceipt: { confirmed: true, evidence: 'exit-event', dbClose: 'ok', walCheckpoint: 'ok' },
    });
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.equal(res.fileCount, 5, '应包含 vault.json + control + tenant + 2 个附件');
    assert.equal(res.attachmentCount, 2);
    assert.match(res.manifestSha256, /^[0-9a-f]{64}$/);

    const manifestRaw = fs.readFileSync(path.join(res.bundlePath, 'manifest.json'), 'utf8');
    const manifest = JSON.parse(manifestRaw) as { masterKeyIncluded: boolean; masterKeyFingerprint: string };
    assert.equal(manifest.masterKeyIncluded, false);
    assert.equal(manifest.masterKeyFingerprint, v.fingerprint);
    assert.equal(manifestRaw.includes(v.masterKey.toString('hex')), false, '备份清单绝不得包含主密钥明文');

    const verified = verifyOfflineBackup(res.bundlePath);
    assert.equal(verified.ok, true);
  }));

test('B04 listOfflineBackups 正确识别停机备份、升级前快照与损坏目录', () =>
  withTempDir((tmpDir) => {
    const v = createFakeVault(tmpDir);
    const b = createOfflineBackup({
      vault: v.info,
      backupsDir: v.backupsDir,
      appVersion: '0.1.0',
      writersConfirmedStopped: true,
    });
    assert.equal(b.ok, true);

    // 构造一个升级前快照（manifestFormat=1）
    const preMigDir = path.join(v.backupsDir, 'pre-migration-20261208-000000');
    fs.mkdirSync(preMigDir, { recursive: true });
    fs.writeFileSync(
      path.join(preMigDir, 'manifest.json'),
      JSON.stringify({
        manifestFormat: 1,
        vaultId: v.vaultId,
        createdAt: '2026-12-08T00:00:00.000Z',
        files: [{ name: 'tenant.sqlite', present: true, bytes: 123 }],
      }),
      'utf8',
    );

    // 构造一个损坏清单目录
    const brokenDir = path.join(v.backupsDir, 'offline-backup-broken');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, 'manifest.json'), '{not-json', 'utf8');

    const list = listOfflineBackups(v.backupsDir);
    assert.equal(list.length, 3);
    const offlineItem = list.find((item) => item.kind === 'offline-backup' && item.restorable);
    const preMigItem = list.find((item) => item.kind === 'pre-migration');
    const brokenItem = list.find((item) => item.bundleName === 'offline-backup-broken');
    assert.ok(offlineItem);
    assert.ok(preMigItem && preMigItem.restorable === false);
    assert.ok(brokenItem && brokenItem.restorable === false);
  }));

test('B05 备份包文件被篡改或缺失时恢复直接拒发（restore_bundle_corrupt），且当前库零改动', () =>
  withTempDir((tmpDir) => {
    const v = createFakeVault(tmpDir);
    const backup = createOfflineBackup({
      vault: v.info,
      backupsDir: v.backupsDir,
      appVersion: '0.1.0',
      writersConfirmedStopped: true,
    });
    assert.equal(backup.ok, true);
    if (!backup.ok) return;

    // 改写当前库以便验证恢复失败时当前库保持原样
    const tenantPath = path.join(v.shinianDir, TENANT_DB_FILE_NAME);
    fs.writeFileSync(tenantPath, Buffer.from('CURRENT_LIVE_DATA', 'utf8'));

    // 篡改备份包里的附件 1 字节
    fs.writeFileSync(path.join(backup.bundlePath, 'attachments', 'note.txt'), Buffer.from('TAMPERED!', 'utf8'));

    const res = restoreOfflineBackup({
      bundlePath: backup.bundlePath,
      vault: v.info,
      backupsDir: v.backupsDir,
      appVersion: '0.1.0',
      writersConfirmedStopped: true,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, 'restore_bundle_corrupt');
    assert.equal(fs.readFileSync(tenantPath, 'utf8'), 'CURRENT_LIVE_DATA', '校验失败不得修改当前库任何字节');
  }));

test('B06 跨 Vault 备份（vaultId 不匹配）拒绝覆盖恢复（restore_vault_mismatch）', () =>
  withTempDir((tmpDir) => {
    const v1 = createFakeVault(path.join(tmpDir, 'a'));
    const v2 = createFakeVault(path.join(tmpDir, 'b'));
    const backup1 = createOfflineBackup({
      vault: v1.info,
      backupsDir: v1.backupsDir,
      appVersion: '0.1.0',
      writersConfirmedStopped: true,
    });
    assert.equal(backup1.ok, true);
    if (!backup1.ok) return;

    const res = restoreOfflineBackup({
      bundlePath: backup1.bundlePath,
      vault: v2.info,
      backupsDir: v2.backupsDir,
      appVersion: '0.1.0',
      writersConfirmedStopped: true,
    });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, 'restore_vault_mismatch');
  }));

test('B07 端到端停机恢复：自动生成 pre-restore 安全回滚点 + 逐字节还原数据库与附件', () =>
  withTempDir((tmpDir) => {
    const v = createFakeVault(tmpDir);
    const backup = createOfflineBackup({
      vault: v.info,
      backupsDir: v.backupsDir,
      appVersion: '0.1.0',
      writersConfirmedStopped: true,
    });
    assert.equal(backup.ok, true);
    if (!backup.ok) return;

    // 模拟备份之后用户改了数据库、删了旧附件、加了新附件
    const tenantPath = path.join(v.shinianDir, TENANT_DB_FILE_NAME);
    fs.writeFileSync(tenantPath, Buffer.from('SQLITE_TENANT_V2_MODIFIED', 'utf8'));
    fs.unlinkSync(path.join(v.attachmentsDir, 'note.txt'));
    fs.writeFileSync(path.join(v.attachmentsDir, 'extra-v2.txt'), Buffer.from('only-in-v2', 'utf8'));

    const restored = restoreOfflineBackup({
      bundlePath: backup.bundlePath,
      vault: v.info,
      backupsDir: v.backupsDir,
      appVersion: '0.1.0',
      writersConfirmedStopped: true,
    });
    assert.equal(restored.ok, true);
    if (!restored.ok) return;

    assert.equal(restored.restoredFiles, 5);
    assert.equal(restored.restoredAttachments, 2);

    // 1. 当前 Vault 已逐字节还原回 V1
    assert.equal(fs.readFileSync(tenantPath, 'utf8'), 'SQLITE_TENANT_V1_RECORDS');
    assert.equal(fs.readFileSync(path.join(v.attachmentsDir, 'note.txt'), 'utf8'), 'attachment-v1');
    assert.equal(
      fs.readFileSync(path.join(v.attachmentsDir, '2026', 'pdf', 'paper.pdf'), 'utf8'),
      '%PDF-1.7-v1',
    );
    assert.equal(fs.existsSync(path.join(v.attachmentsDir, 'extra-v2.txt')), false, '恢复后旧残留新附件应被清理');

    // 2. 恢复前自动留存的安全回滚点完好保存了 V2 状态且自身可通过校验
    assert.equal(verifyOfflineBackup(restored.safetyBackupPath).ok, true);
    assert.equal(
      fs.readFileSync(path.join(restored.safetyBackupPath, TENANT_DB_FILE_NAME), 'utf8'),
      'SQLITE_TENANT_V2_MODIFIED',
    );
    assert.equal(
      fs.readFileSync(path.join(restored.safetyBackupPath, 'attachments', 'extra-v2.txt'), 'utf8'),
      'only-in-v2',
    );
  }));

test('B08 桌面护栏：已移除 packaged-unavailable 占位阻断且 4 个新灾备/恢复密钥通道在三处完整对齐', () => {
  const ipcSource = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'ipcValidators.ts'), 'utf8');
  const preloadSource = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'preload.cts'), 'utf8');
  const mainSource = fs.readFileSync(path.join(REPO_ROOT, 'desktop', 'main.ts'), 'utf8');

  for (const ch of [
    'shinian:backup:list',
    'shinian:backup:restore',
    'shinian:recovery:export',
    'shinian:recovery:import',
  ]) {
    assert.equal(ipcSource.includes(ch), true, `ipcValidators 缺少 ${ch}`);
    assert.equal(preloadSource.includes(ch), true, `preload 缺少 ${ch}`);
  }
  for (const key of ['backupList', 'backupRestore', 'recoveryExport', 'recoveryImport']) {
    assert.equal(mainSource.includes(`IPC_CHANNELS.${key}`), true, `main.ts 未注册 IPC_CHANNELS.${key}`);
  }

  assert.equal(mainSource.includes('backup_module_not_packaged'), false, '不应再残留打包态不可用阻断');
  assert.equal(mainSource.includes('withStoppedCoreForMaintenance'), true, '应走停 Core 维护编排');
  assert.equal(mainSource.includes('assertBundleInsideActiveBackupsDir'), true, '恢复路径必须限制在 backupsDir 内');
});

// 只改变本测试工作空间中一段已知内容的写入结果，不干扰清单和其他文件。
function injectWrite(t: TestContext, text: string, mode: 'short' | 'zero' | 'corrupt') {
  const original = fs.writeSync;
  const expected = Buffer.from(text);
  let hits = 0;
  t.mock.method(fs, 'writeSync', (...args: unknown[]) => {
    const [fd, data, offset = 0, length] = args;
    if (typeof fd === 'number' && Buffer.isBuffer(data) && typeof offset === 'number' &&
        length === expected.length && data.subarray(offset, offset + expected.length).equals(expected)) {
      if (++hits > 1) throw new Error('不能在没有写入进展的情况下循环');
      if (mode === 'zero') return 0;
      if (mode === 'short') return original(fd, data, offset, 3);
      const altered = Buffer.from(expected);
      altered[0] = 0;
      return original(fd, altered, 0, altered.length);
    }
    return Reflect.apply(original, fs, args);
  });
  return () => hits;
}

function backupFixture(v: ReturnType<typeof createFakeVault>) {
  return { vault: v.info, backupsDir: v.backupsDir, appVersion: '0.1.5', writersConfirmedStopped: true };
}

test('B09 数据库只写入部分字节时补写余量，备份本身必须可通过验证', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const hits = injectWrite(t, 'SQLITE_TENANT_V1_RECORDS', 'short');
    const result = createOfflineBackup(backupFixture(v));
    assert.equal(hits(), 1);
    assert.ok(result.ok);
    assert.equal(fs.readFileSync(path.join(result.bundlePath, TENANT_DB_FILE_NAME), 'utf8'), 'SQLITE_TENANT_V1_RECORDS');
    assert.ok(verifyOfflineBackup(result.bundlePath).ok);
  }));

test('B10 附件写入无进展时立即失败，不发布不完整备份', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const hits = injectWrite(t, 'attachment-v1', 'zero');
    const result = createOfflineBackup(backupFixture(v));
    assert.equal(hits(), 1);
    assert.ok(!result.ok);
    assert.equal(result.code, 'backup_io_failed');
    assert.deepEqual(fs.readdirSync(v.backupsDir), []);
    assert.equal(fs.readFileSync(path.join(v.attachmentsDir, 'note.txt'), 'utf8'), 'attachment-v1');
  }));

test('B11 恢复前的安全副本即使长度正确，内容不一致也禁止覆盖现有数据库', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const options = backupFixture(v);
    const backup = createOfflineBackup(options);
    assert.ok(backup.ok);
    const tenant = path.join(v.shinianDir, TENANT_DB_FILE_NAME);
    fs.writeFileSync(tenant, '最新记录');
    const hits = injectWrite(t, '最新记录', 'corrupt');
    const result = restoreOfflineBackup({ ...options, bundlePath: backup.bundlePath });
    assert.equal(hits(), 1);
    assert.ok(!result.ok);
    assert.equal(result.code, 'restore_safety_backup_failed');
    assert.equal(fs.readFileSync(tenant, 'utf8'), '最新记录');
    assert.deepEqual(fs.readdirSync(v.backupsDir), [path.basename(backup.bundlePath)]);
  }));

test('B12 恢复暂存写入不完整时原件保持原位，不能把损坏的附件替换进去', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const options = backupFixture(v);
    const backup = createOfflineBackup(options);
    assert.ok(backup.ok);
    const tenant = path.join(v.shinianDir, TENANT_DB_FILE_NAME);
    const note = path.join(v.attachmentsDir, 'note.txt');
    fs.writeFileSync(tenant, '当前记录');
    fs.writeFileSync(note, '本地附件');
    const inode = fs.statSync(tenant, { bigint: true }).ino;
    const hits = injectWrite(t, 'attachment-v1', 'corrupt');
    const result = restoreOfflineBackup({ ...options, bundlePath: backup.bundlePath });
    assert.equal(hits(), 1);
    assert.ok(!result.ok);
    assert.equal(fs.readFileSync(tenant, 'utf8'), '当前记录');
    assert.equal(fs.statSync(tenant, { bigint: true }).ino, inode);
    assert.equal(fs.readFileSync(note, 'utf8'), '本地附件');
    assert.ok(!fs.readdirSync(v.shinianDir).some(name => /^\.(?:restore-staging|attachments-restoring)-/.test(name)));
    assert.ok(verifyOfflineBackup(backup.bundlePath).ok);
  }));

test('B13 目标数据库被占用时绝不删除原件，已换入的文件从安全副本回滚', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const options = backupFixture(v);
    const backup = createOfflineBackup(options);
    assert.ok(backup.ok);
    const tenant = path.join(v.shinianDir, TENANT_DB_FILE_NAME);
    const control = path.join(v.shinianDir, CONTROL_DB_FILE_NAME);
    fs.writeFileSync(tenant, '占用中的原库');
    fs.writeFileSync(control, '当前控制库');
    const before = fs.statSync(tenant, { bigint: true }).ino;
    const rename = fs.renameSync;
    let attempts = 0;
    t.mock.method(fs, 'renameSync', (src: fs.PathLike, dest: fs.PathLike) => {
      if (dest === tenant && String(src).includes('.restore-staging-')) {
        attempts++;
        throw Object.assign(new Error('模拟文件正被占用'), { code: 'EBUSY' });
      }
      rename(src, dest);
    });
    const res = restoreOfflineBackup({ ...options, bundlePath: backup.bundlePath });
    assert.ok(!res.ok);
    assert.equal(res.code, 'restore_failed_rolled_back');
    assert.equal(attempts, 1);
    assert.equal(fs.statSync(tenant, { bigint: true }).ino, before);
    assert.equal(fs.readFileSync(tenant, 'utf8'), '占用中的原库');
    assert.equal(fs.readFileSync(control, 'utf8'), '当前控制库');
    assert.ok(res.safetyBackupPath && verifyOfflineBackup(res.safetyBackupPath).ok);
  }));

test('B14 身份编号相同但本机密钥不同，恢复前拒绝写入或创建回滚点', () =>
  withTempDir((dir) => {
    const source = createFakeVault(path.join(dir, 'source'));
    const target = createFakeVault(path.join(dir, 'target'), { vaultId: source.vaultId });
    const backup = createOfflineBackup(backupFixture(source));
    assert.ok(backup.ok);
    const tenant = path.join(target.shinianDir, TENANT_DB_FILE_NAME);
    fs.writeFileSync(tenant, '目标库');
    const res = restoreOfflineBackup({ ...backupFixture(target), bundlePath: backup.bundlePath });
    assert.ok(!res.ok);
    assert.equal(res.code, 'restore_vault_mismatch');
    assert.equal(fs.readFileSync(tenant, 'utf8'), '目标库');
    assert.deepEqual(fs.readdirSync(target.backupsDir), []);
  }));

test('B15 清单工作空间编号与包内身份文件不一致时停止恢复', () =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const result = createOfflineBackup(backupFixture(v));
    assert.ok(result.ok);
    const manifest = path.join(result.bundlePath, 'manifest.json');
    const doc = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    doc.vaultId = randomUUID();
    fs.writeFileSync(manifest, JSON.stringify(doc));
    assert.equal(verifyOfflineBackup(result.bundlePath).ok, false);
  }));

test('B16 当前目录身份发生变化或附件目录异常时不产生看似成功的完整备份', () =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const current = backupFixture(v);
    assert.ok(!createOfflineBackup({ ...current, vault: { ...current.vault, vaultId: randomUUID() } }).ok);
    fs.renameSync(v.attachmentsDir, path.join(v.shinianDir, 'old-attachments'));
    fs.writeFileSync(v.attachmentsDir, '附件目录被同名文件占用');
    assert.ok(!createOfflineBackup(current).ok);
    assert.deepEqual(fs.readdirSync(v.backupsDir), []);
  }));

test('B17 覆盖多块二进制、零字节附件、中文子目录和最后一个不完整块', () =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const subdir = path.join(v.attachmentsDir, '资料 目录');
    fs.mkdirSync(subdir);
    const attachment = path.join(subdir, '跨块.bin');
    const expected = Buffer.alloc(2 * 1024 * 1024 + 17, Buffer.from([0, 47, 203, 255, 123]));
    fs.writeFileSync(attachment, expected);
    fs.writeFileSync(path.join(subdir, '空文件'), '');
    const backup = createOfflineBackup(backupFixture(v));
    assert.ok(backup.ok);
    assert.ok(verifyOfflineBackup(backup.bundlePath).ok);
    fs.writeFileSync(attachment, '最近编辑');
    const result = restoreOfflineBackup({ ...backupFixture(v), bundlePath: backup.bundlePath });
    assert.ok(result.ok);
    assert.ok(fs.readFileSync(attachment).equals(expected));
    assert.equal(fs.statSync(path.join(subdir, '空文件')).size, 0);
  }));

test('B18 备份清单写后内容不一致时阻止发布，不能用写入后的摘要掩盖错误', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const rename = fs.renameSync;
    let damaged = 0;
    t.mock.method(fs, 'renameSync', (src: fs.PathLike, dest: fs.PathLike) => {
      rename(src, dest);
      if (path.basename(String(dest)) === 'manifest.json') {
        fs.appendFileSync(dest, ' ');
        damaged++;
      }
    });
    const result = createOfflineBackup(backupFixture(v));
    assert.equal(damaged, 1);
    assert.ok(!result.ok);
    assert.deepEqual(fs.readdirSync(v.backupsDir), []);
  }));

test('B19 备份列表标记截断、缺失和身份不匹配的备份，完整备份仍可选择', () =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const backup = () => {
      const result = createOfflineBackup(backupFixture(v));
      assert.ok(result.ok);
      return result.bundlePath;
    };
    const [valid, short, missing] = [backup(), backup(), backup()] as const;
    fs.truncateSync(path.join(short, 'attachments', 'note.txt'), 3);
    fs.unlinkSync(path.join(missing, CONTROL_DB_FILE_NAME));
    const list = listOfflineBackups(v.backupsDir, v.info);
    assert.equal(list.length, 3);
    assert.deepEqual(list.filter(item => item.restorable).map(item => item.bundlePath), [valid]);
    for (const item of list.filter(item => !item.restorable)) assert.ok(item.note);
    const other = createFakeVault(path.join(dir, 'other'), { vaultId: v.vaultId });
    const mismatched = listOfflineBackups(v.backupsDir, other.info).find(item => item.bundlePath === valid);
    assert.equal(mismatched?.restorable, false);
    assert.match(mismatched?.note ?? '', /密钥/);
  }));

test('B20 列表不读取普通附件内容，同长度损坏由恢复前全量校验拦截', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const backup = createOfflineBackup(backupFixture(v));
    assert.ok(backup.ok);
    const entry = path.join(backup.bundlePath, 'attachments', 'note.txt');
    fs.writeFileSync(entry, 'attachment-v2');
    const open = fs.openSync;
    let opens = 0;
    t.mock.method(fs, 'openSync', (...args: unknown[]) => {
      if (args[0] === entry) opens++;
      return Reflect.apply(open, fs, args);
    });
    assert.equal(listOfflineBackups(v.backupsDir, v.info)[0]?.restorable, true);
    assert.equal(opens, 0);
    const result = restoreOfflineBackup({ ...backupFixture(v), bundlePath: backup.bundlePath });
    assert.ok(!result.ok);
    assert.equal(result.code, 'restore_bundle_corrupt');
    assert.ok(opens > 0);
    assert.deepEqual(fs.readdirSync(v.backupsDir), [backup.bundleName]);
    assert.equal(fs.readFileSync(path.join(v.attachmentsDir, 'note.txt'), 'utf8'), 'attachment-v1');
  }));

test('B21 安全副本完成后才出现的非空日志不能被删除，恢复前停止替换', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const backup = createOfflineBackup(backupFixture(v));
    assert.ok(backup.ok);
    const tenant = path.join(v.shinianDir, TENANT_DB_FILE_NAME);
    fs.writeFileSync(tenant, '尚未保存到旧备份中的新内容');
    const controlShm = path.join(v.shinianDir, CONTROL_DB_FILE_NAME + '-shm');
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (src: fs.PathLike, dest: fs.PathLike) => {
      rename(src, dest);
      if (path.basename(String(dest)) === 'manifest.json') {
        fs.writeFileSync(controlShm, '缓存');
        fs.writeFileSync(tenant + '-wal', '未刷盘事务');
      }
    });
    const res = restoreOfflineBackup({ ...backupFixture(v), bundlePath: backup.bundlePath });
    assert.ok(!res.ok);
    assert.equal(res.code, 'restore_staging_failed');
    assert.equal(fs.readFileSync(tenant + '-wal', 'utf8'), '未刷盘事务');
    assert.equal(fs.readFileSync(tenant, 'utf8'), '尚未保存到旧备份中的新内容');
    assert.equal(fs.readFileSync(controlShm, 'utf8'), '缓存');
    assert.ok(res.safetyBackupPath && verifyOfflineBackup(res.safetyBackupPath).ok);
  }));

test('B22 历史备份子目录被换成指向外部的链接时拒绝列为可恢复', () =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const backup = createOfflineBackup(backupFixture(v));
    assert.ok(backup.ok);
    const child = path.join(backup.bundlePath, 'attachments', '2026');
    const outside = path.join(dir, 'outside');
    fs.renameSync(child, outside);
    fs.symlinkSync(outside, child, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(listOfflineBackups(v.backupsDir, v.info)[0]?.restorable, false);
    assert.equal(verifyOfflineBackup(backup.bundlePath).ok, false);
    assert.equal(fs.readFileSync(path.join(outside, 'pdf', 'paper.pdf'), 'utf8'), '%PDF-1.7-v1');
  }));

test('B23 备份期间其他写入者生成日志时停止发布，完整保留日志和数据库', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const tenant = path.join(v.shinianDir, TENANT_DB_FILE_NAME);
    const write = fs.writeSync;
    t.mock.method(fs, 'writeSync', (...args: unknown[]) => {
      const data = args[1];
      if (Buffer.isBuffer(data) && data.subarray(0, 13).toString() === 'attachment-v1') {
        fs.writeFileSync(tenant + '-wal', '新事务', { flag: 'wx' });
      }
      return Reflect.apply(write, fs, args);
    });
    const result = createOfflineBackup(backupFixture(v));
    assert.ok(!result.ok);
    assert.deepEqual(fs.readdirSync(v.backupsDir), []);
    assert.equal(fs.readFileSync(tenant + '-wal', 'utf8'), '新事务');
    assert.equal(fs.readFileSync(tenant, 'utf8'), 'SQLITE_TENANT_V1_RECORDS');
  }));

test('B24 确认后同一路径被另一份合法备份替换时拒绝，并保留原库可用状态', () =>
  withTempDir(async (dir) => {
    const v = createFakeVault(dir);
    const options = backupFixture(v);
    const source = createOfflineBackup(options);
    assert.ok(source.ok);
    const tenant = path.join(v.shinianDir, TENANT_DB_FILE_NAME);
    fs.writeFileSync(tenant, '另一份合法备份');
    const other = createOfflineBackup(options);
    assert.ok(other.ok);
    fs.writeFileSync(tenant, '当前，尚未备份');
    const input = { bundlePath: source.bundlePath, expectedManifestSha256: source.manifestSha256 };
    fs.renameSync(source.bundlePath, path.join(v.backupsDir, 'earlier'));
    fs.renameSync(other.bundlePath, source.bundlePath);
    assert.ok(verifyOfflineBackup(source.bundlePath).ok);
    const task = await runOfflineMaintenance(() => restoreOfflineBackup({ ...options, ...input }), true);
    assert.ok(task.returned && !task.result.ok);
    assert.equal(task.result.code, 'restore_bundle_changed');
    assert.equal(task.outcome.kind, 'no-write');
    assert.equal(fs.readdirSync(v.backupsDir).length, 2);
    assert.equal(fs.readFileSync(tenant, 'utf8'), '当前，尚未备份');
    const refreshed = await runOfflineMaintenance(() => restoreOfflineBackup({
      ...options, ...input, expectedManifestSha256: other.manifestSha256,
    }), true);
    assert.ok(refreshed.returned && refreshed.result.ok);
    assert.equal(refreshed.outcome.kind, 'committed-verified');
    assert.equal(fs.readFileSync(tenant, 'utf8'), '另一份合法备份');
  }));

test('B25 恢复抛错、返回未完成或安全副本路径已存在时，主进程不得误判为未写入', async () => {
  const fault = new Error('替换中意外中断');
  const interrupted = await runOfflineMaintenance(async () => { throw fault; }, true);
  assert.ok(!interrupted.returned);
  assert.equal(interrupted.error, fault);
  const incomplete = await runOfflineMaintenance(() => ({
    ok: false, code: 'restore_failed', message: '自动回滚失败', safetyBackupPath: 'pre-restore-example',
  }), true);
  assert.ok(incomplete.outcome.kind === 'incomplete');
  assert.equal(incomplete.outcome.detail, '自动回滚失败');
  assert.equal(incomplete.outcome.safetyBackupPath, 'pre-restore-example');
  const conflict = await runOfflineMaintenance(() => ({
    ok: false, rejectedBeforeWrite: true as const, safetyBackupPath: 'pre-restore-example',
  }), true);
  for (const { outcome } of [interrupted, incomplete, conflict]) {
    assert.equal(outcome.kind, 'incomplete');
    assert.equal(mayRestartAfterMaintenance({
      outcome, sessionState: 'writable', exitLatch: false, vaultSessionPresent: true, coreIsNull: true,
    }).allowed, false);
  }
});

test('B26 安全副本完成后附件发生等长变更时，变化后的附件和当前数据库原样保留', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const backup = createOfflineBackup(backupFixture(v));
    assert.ok(backup.ok);
    const tenant = path.join(v.shinianDir, TENANT_DB_FILE_NAME);
    const note = path.join(v.attachmentsDir, 'note.txt');
    fs.writeFileSync(tenant, '较新的数据库');
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (src: fs.PathLike, dest: fs.PathLike) => {
      rename(src, dest);
      if (path.basename(String(dest)) === 'manifest.json') {
        fs.writeFileSync(note, 'attachment-v2');
        fs.utimesSync(note, new Date(), new Date('2025-01-02T12:00:00Z'));
      }
    });
    const result = restoreOfflineBackup({ ...backupFixture(v), bundlePath: backup.bundlePath });
    assert.ok(!result.ok);
    assert.equal(result.code, 'restore_staging_failed');
    assert.equal(fs.readFileSync(tenant, 'utf8'), '较新的数据库');
    assert.equal(fs.readFileSync(note, 'utf8'), 'attachment-v2');
    assert.equal(fs.readdirSync(v.shinianDir).some(entry => entry.includes('-restoring-') || entry.includes('-staging-')), false);
  }));

test('B27 写清单没有进展时中止并清理半成品，历史缺清单的备份仍列出故障原因', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const write = fs.writeSync;
    let hits = 0;
    t.mock.method(fs, 'writeSync', (...args: unknown[]) => {
      const bytes = args[1];
      if (Buffer.isBuffer(bytes) && bytes.subarray(0, 64).toString().includes('"manifestFormat": 2')) {
        if (++hits > 1) throw new Error('不能无进展地循环');
        return 0;
      }
      return Reflect.apply(write, fs, args);
    });
    const res = createOfflineBackup(backupFixture(v));
    assert.ok(!res.ok);
    assert.equal(hits, 1);
    assert.deepEqual(fs.readdirSync(v.backupsDir), []);
    for (const prefix of ['offline-backup-', 'pre-restore-', 'unrelated-']) fs.mkdirSync(path.join(v.backupsDir, prefix + 'test'));
    const list = listOfflineBackups(v.backupsDir, v.info);
    assert.equal(list.length, 2);
    assert.ok(list.every(item => !item.restorable && item.note?.includes('缺失')));
  }));

test('B28 换入附件目录时被占用，原目录、两份库和身份文件都回到恢复前的字节', (t) =>
  withTempDir((dir) => {
    const v = createFakeVault(dir);
    const backup = createOfflineBackup(backupFixture(v));
    assert.ok(backup.ok);
    const tenant = path.join(v.shinianDir, TENANT_DB_FILE_NAME);
    const control = path.join(v.shinianDir, CONTROL_DB_FILE_NAME);
    const note = path.join(v.attachmentsDir, 'note.txt');
    const identity = path.join(v.shinianDir, VAULT_JSON_FILE_NAME);
    fs.writeFileSync(tenant, '当前租户库');
    fs.writeFileSync(control, '当前控制库');
    fs.writeFileSync(note, '当前附件');
    fs.appendFileSync(identity, '\n');
    const before = [tenant, control, note, identity].map(file => ({ file, content: fs.readFileSync(file) }));
    const rename = fs.renameSync;
    let failures = 0;
    t.mock.method(fs, 'renameSync', (src: fs.PathLike, dest: fs.PathLike) => {
      if (String(dest) === v.attachmentsDir && path.basename(String(src)).startsWith('.attachments-restoring-')) {
        failures++;
        throw Object.assign(new Error('附件被占用'), { code: 'EBUSY' });
      }
      rename(src, dest);
    });
    const res = restoreOfflineBackup({ ...backupFixture(v), bundlePath: backup.bundlePath });
    assert.ok(!res.ok);
    assert.equal(failures, 1);
    assert.equal(res.code, 'restore_failed_rolled_back');
    for (const { file, content } of before) assert.deepEqual(fs.readFileSync(file), content);
    assert.ok(res.safetyBackupPath && verifyOfflineBackup(res.safetyBackupPath).ok);
  }));

test('B29 回滚时附件路径被新目录占用，保留两套文件、回滚已换入的数据库，不报告回滚成功', (t) =>
  withTempDir(async (dir) => {
    const v = createFakeVault(dir);
    const backup = createOfflineBackup(backupFixture(v));
    assert.ok(backup.ok);
    const tenant = path.join(v.shinianDir, TENANT_DB_FILE_NAME);
    fs.writeFileSync(tenant, '更新后的数据库');
    fs.writeFileSync(path.join(v.attachmentsDir, 'note.txt'), '更新后的附件');
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (src: fs.PathLike, dest: fs.PathLike) => {
      if (String(dest) === v.attachmentsDir && path.basename(String(src)).startsWith('.attachments-restoring-')) {
        fs.mkdirSync(v.attachmentsDir);
        fs.writeFileSync(path.join(v.attachmentsDir, 'other.txt'), '并发写入');
        throw Object.assign(new Error('目录已被重建'), { code: 'EEXIST' });
      }
      rename(src, dest);
    });
    const run = await runOfflineMaintenance(() => restoreOfflineBackup({ ...backupFixture(v), bundlePath: backup.bundlePath }), true);
    assert.ok(run.returned && !run.result.ok);
    assert.equal(run.result.code, 'restore_failed');
    assert.equal(run.outcome.kind, 'incomplete');
    assert.equal(fs.readFileSync(tenant, 'utf8'), '更新后的数据库');
    const stage = fs.readdirSync(v.shinianDir).find(item => item.startsWith('.restore-staging-'));
    assert.ok(stage);
    const previous = fs.readdirSync(path.join(v.shinianDir, stage)).find(item => item.startsWith('.attachments-previous-'));
    assert.ok(previous);
    assert.equal(fs.readFileSync(path.join(v.shinianDir, stage, previous, 'note.txt'), 'utf8'), '更新后的附件');
    assert.equal(fs.readFileSync(path.join(v.attachmentsDir, 'other.txt'), 'utf8'), '并发写入');
    assert.ok(run.result.safetyBackupPath && verifyOfflineBackup(run.result.safetyBackupPath).ok);
  }));
