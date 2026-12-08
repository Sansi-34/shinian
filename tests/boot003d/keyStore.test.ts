/**
 * DESKTOP-BOOT-003D · A 项纯逻辑单元测试 —— 主密钥指纹与密钥 Buffer 独立性。
 *
 * 被测实现：`desktop/keyStore.ts`（`computeFingerprint` / `generateMasterKey` /
 * `saveVaultMasterKey` / `loadVaultMasterKey`）。
 * 边界：`safeStorage` 由内存 Mock 注入（不触碰 Windows DPAPI / 系统密钥链），
 * 密钥信封只落在系统临时目录，不涉及任何数据库。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { cleanupTempRoots, makeTempRoot } from './helpers.ts';
import {
  computeFingerprint,
  generateMasterKey,
  getStorageBackend,
  isFingerprintShapeValid,
  loadVaultMasterKey,
  saveVaultMasterKey,
  setSafeStorage,
} from '../../desktop/keyStore.ts';
import { MASTER_KEY_BYTES, VAULT_ERROR_CODES } from '../../desktop/vaultTypes.ts';

const VAULT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

/** 独立算一遍 sha256（不复用被测实现），用来证明指纹不是"自证"。 */
function sha256HexOf(key: Buffer): string {
  return createHash('sha256').update(key).digest('hex');
}

/** 内存 safeStorage：只做可逆编码，不提供任何真实加密能力。 */
function installMockSafeStorage(): void {
  setSafeStorage({
    isEncryptionAvailable: () => true,
    encryptString: (plainText: string) => Buffer.from(`mock-envelope:${plainText}`, 'utf8'),
    decryptString: (cipher: Buffer) => cipher.toString('utf8').replace(/^mock-envelope:/, ''),
  });
}

after(() => {
  setSafeStorage(null);
  cleanupTempRoots();
});

/* ==========================================================================
 * T05-1 / T05-2 指纹（实际指纹校验的基准）
 * ========================================================================== */

test('T05-1 指纹：同密钥同指纹、异密钥异指纹、形状固定（正向 + 反向）', () => {
  const key = Buffer.alloc(MASTER_KEY_BYTES, 0x2a);
  const sameKey = Buffer.from(key);
  const otherKey = generateMasterKey();

  const fingerprint = computeFingerprint(key);
  assert.equal(computeFingerprint(sameKey), fingerprint, '同内容的密钥必须得到同一指纹');
  assert.notEqual(computeFingerprint(otherKey), fingerprint, '不同密钥不得共享指纹');
  assert.equal(isFingerprintShapeValid(fingerprint), true);
  assert.equal(fingerprint, `mk1:${sha256HexOf(key)}`);

  // 反向：形状非法的值不得被当成指纹。
  assert.equal(isFingerprintShapeValid('mk1:short'), false);
  assert.equal(isFingerprintShapeValid(`MK1:${'a'.repeat(64)}`), false);
  assert.equal(isFingerprintShapeValid(undefined), false);
});

test('T05-2 指纹：非法密钥形状必须拒绝（反向）', () => {
  assert.throws(
    () => computeFingerprint(Buffer.alloc(16, 1)),
    (error: unknown) => (error as { code?: string }).code === VAULT_ERROR_CODES.vault_key_invalid,
  );
  assert.throws(
    () => computeFingerprint('not-a-buffer' as unknown as Buffer),
    (error: unknown) => (error as { code?: string }).code === VAULT_ERROR_CODES.vault_key_invalid,
  );
});

test('T05-2b 主密钥生成：32 字节 CSPRNG 且两次生成不相同（正向）', () => {
  const first = generateMasterKey();
  const second = generateMasterKey();
  assert.equal(first.length, MASTER_KEY_BYTES);
  assert.equal(second.length, MASTER_KEY_BYTES);
  assert.notDeepEqual(first, second);
  assert.notDeepEqual(first, Buffer.alloc(MASTER_KEY_BYTES, 0));
});

/* ==========================================================================
 * T05-4 Buffer 独立性（落盘 → 读取 → 互不影响）
 * ========================================================================== */

test('T05-4 密钥 Buffer 独立性：保存/读取往返得到内容相等但不同实例的 Buffer（正向）', async () => {
  installMockSafeStorage();
  assert.equal(getStorageBackend().backend, 'safeStorage');
  const keyStoreDir = path.join(makeTempRoot('拾念 003d 密钥 目录'), 'keystore 带空格 子目录');

  const key = generateMasterKey();
  const expectedFingerprint = computeFingerprint(key);
  const saved = await saveVaultMasterKey(VAULT_ID, keyStoreDir, key);
  assert.equal(saved.backend, 'safeStorage');

  const loadedFirst = await loadVaultMasterKey(VAULT_ID, keyStoreDir);
  const loadedSecond = await loadVaultMasterKey(VAULT_ID, keyStoreDir);

  assert.deepEqual(loadedFirst, key, '读回的密钥内容必须与保存的一致');
  assert.equal(computeFingerprint(loadedFirst), expectedFingerprint, '读回密钥的指纹必须与保存时一致');

  // 独立性：两次读回是各自独立的 Buffer，修改一份不得影响另一份，也不得影响内存中的原件。
  assert.notEqual(loadedFirst, loadedSecond, '两次读取不得返回同一个 Buffer 实例');
  loadedFirst.fill(0x00);
  assert.notDeepEqual(loadedSecond, Buffer.alloc(MASTER_KEY_BYTES, 0));
  assert.deepEqual(loadedSecond, key);
  assert.deepEqual(key, loadedSecond, '清空读回副本不得影响保存方的密钥');

  const envelopePath = path.join(keyStoreDir, `${VAULT_ID.toLowerCase()}.key.enc`);
  assert.equal(fs.existsSync(envelopePath), true);
  // 反向：信封里不得出现明文密钥（base64 / hex 都不行）。
  const envelopeText = fs.readFileSync(envelopePath, 'utf8');
  assert.equal(envelopeText.includes(key.toString('base64')), false, '信封不得包含明文密钥');
  assert.equal(envelopeText.includes(key.toString('hex')), false);
});

test('T05-5 密钥缺失/损坏必须明确失败，绝不静默生成新密钥（反向）', async () => {
  installMockSafeStorage();
  const keyStoreDir = path.join(makeTempRoot('拾念 003d 密钥 缺失'), 'keystore');

  await assert.rejects(
    () => loadVaultMasterKey(VAULT_ID, keyStoreDir),
    (error: unknown) => (error as { code?: string }).code === VAULT_ERROR_CODES.vault_key_missing,
  );

  // 先写一份正常信封，再把密文破坏 → 必须报"损坏"，不得返回任何密钥。
  const key = generateMasterKey();
  await saveVaultMasterKey(VAULT_ID, keyStoreDir, key);
  const envelopePath = path.join(keyStoreDir, `${VAULT_ID.toLowerCase()}.key.enc`);
  const envelope = JSON.parse(fs.readFileSync(envelopePath, 'utf8')) as Record<string, unknown>;
  envelope.ciphertextB64 = Buffer.from('tampered').toString('base64');
  fs.writeFileSync(envelopePath, JSON.stringify(envelope), 'utf8');

  await assert.rejects(
    () => loadVaultMasterKey(VAULT_ID, keyStoreDir),
    (error: unknown) => (error as { code?: string }).code === VAULT_ERROR_CODES.vault_key_corrupt,
  );

  // 反向：非法密钥形状不得被保存。
  await assert.rejects(
    () => saveVaultMasterKey(VAULT_ID, keyStoreDir, Buffer.alloc(8, 9)),
    (error: unknown) => (error as { code?: string }).code === VAULT_ERROR_CODES.vault_key_invalid,
  );
});

test('T05-6 密钥文件路径：vaultId 必须是 UUID，路径穿越一律拒绝（反向）', async () => {
  installMockSafeStorage();
  const keyStoreDir = path.join(makeTempRoot('拾念 003d 密钥 穿越'), 'keystore');
  for (const badId of ['../../etc/passwd', 'not-a-uuid', '']) {
    await assert.rejects(
      () => saveVaultMasterKey(badId, keyStoreDir, generateMasterKey()),
      (error: unknown) => (error as { code?: string }).code === VAULT_ERROR_CODES.vault_path_unsafe,
    );
  }
});
