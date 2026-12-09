/**
 * 阶段三收尾专项单测：
 *  - 恢复密钥（Recovery Key）真实 scrypt + AES-256-GCM 加解封、AAD 绑定、防弱化参数与换机重封闭环；
 *  - 打包态内置停机备份（desktop/offlineBackup.ts）、清单列举、逐文件 SHA-256 防篡改与带安全回滚点的停机恢复闭环；
 *  - 桌面主进程停机维护与 IPC 15 通道闭环源码护栏。
 *
 * 严格隔离：全部文件操作只在 `os.tmpdir()` 临时目录执行，绝不触碰仓库 `db/`、`backups/` 或真实密钥。
 */
import test from 'node:test';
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
