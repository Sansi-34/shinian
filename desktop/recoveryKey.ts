/**
 * 拾念 SHINIAN · 恢复密钥（Recovery Key）加密信封与解封引擎
 *
 * ===== 安全口径（必须与 UI 文案一致，绝不混同） =====
 * 1. 恢复密钥保护的是第 [7] 层的**主密钥信封**（用于在换机、重装系统或更换 OS 用户后取回
 *    Vault 主密钥，从而解开本地保存的 AI / GitHub / MCP 加密凭据与加密材料）。
 * 2. 它**不等于数据库静态加密**：`control.sqlite` / `tenant.sqlite` 仍是明文 SQLite 文件，
 *    全盘静态加密请依赖操作系统磁盘加密（BitLocker / FileVault / LUKS）。
 * 3. **应用隐私锁 ≠ 数据库静态加密**：隐私锁只遮挡界面交互，不加密磁盘文件。
 * 4. 恢复信封中**永不出现主密钥明文**：`wrappedKeyB64` 是 AES-256-GCM 密文与认证标签拼接
 *    （`ciphertext(32B) || authTag(16B)` = 48 字节），AAD 绑定协议版本与 `vaultId`，
 *    `masterKeyFingerprint` 为单向 `mk1:` 摘要，解封后做常量时间二次核验。
 *
 * ===== 红线 =====
 * - 本文件**不 import `electron`**，无任何文件 I/O 或 IPC 依赖，可独立 `tsc --strict` 与单测；
 * - 派生出的 KEK 在 `finally` 中立即 `fill(0)` 擦除；
 * - 任何结构/参数/口令异常一律 fail closed，绝不返回空 Buffer 或占位密钥。
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomInt,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto';
import { FINGERPRINT_PATTERN, FINGERPRINT_PREFIX, MASTER_KEY_BYTES } from './vaultTypes.js';

/* ==========================================================================
 * 错误码与类型
 * ========================================================================== */

/** 保留历史错误码常量，确保旧调用方与前端错误映射零破坏兼容。 */
export const RECOVERY_NOT_IMPLEMENTED_CODE = 'recovery_not_implemented' as const;

export type RecoveryKeyErrorCode =
  | typeof RECOVERY_NOT_IMPLEMENTED_CODE
  | 'recovery_vault_id_invalid'
  | 'recovery_master_key_invalid'
  | 'recovery_passphrase_invalid'
  | 'recovery_passphrase_too_short'
  | 'recovery_envelope_invalid'
  | 'recovery_kdf_failed'
  | 'recovery_unlock_failed'
  | 'recovery_fingerprint_mismatch';

/**
 * 恢复密钥信封（跨机/离线保存的 JSON 结构，不含任何业务数据与明文密钥）。
 */
export interface RecoveryKeyEnvelope {
  readonly formatVersion: 1;
  readonly vaultId: string;
  readonly kdf: 'scrypt';
  readonly saltB64: string;
  readonly scrypt: { readonly N: number; readonly r: number; readonly p: number };
  readonly cipher: 'aes-256-gcm';
  readonly ivB64: string;
  readonly wrappedKeyB64: string;
  readonly masterKeyFingerprint: string;
  readonly createdAt: string;
}

/** `verifyRecoveryEnvelope()` 的结果。`reason` 为稳定 ASCII 原因码，不含任何密钥材料。 */
export interface RecoveryVerifyResult {
  readonly ok: boolean;
  readonly reason: string;
}

/** 恢复密钥接口契约。 */
export interface RecoveryKeyApi {
  createRecoveryEnvelope(
    vaultId: string,
    masterKey: Buffer,
    passphrase: string,
  ): Promise<RecoveryKeyEnvelope>;
  verifyRecoveryEnvelope(envelope: RecoveryKeyEnvelope): RecoveryVerifyResult;
  unlockWithRecoveryKey(envelope: RecoveryKeyEnvelope, passphrase: string): Promise<Buffer>;
}

/** 结构化恢复密钥错误：绝不携带主密钥、口令、盐、密文或指纹。 */
export class RecoveryKeyError extends Error {
  public readonly code: RecoveryKeyErrorCode;

  constructor(code: RecoveryKeyErrorCode, message: string) {
    super(message);
    this.name = 'RecoveryKeyError';
    this.code = code;
  }
}

/** 保留旧异常类以便历史类型引用兼容。 */
export class RecoveryNotImplementedError extends RecoveryKeyError {
  constructor(operation: string) {
    super(RECOVERY_NOT_IMPLEMENTED_CODE, `${operation} 暂不可用。`);
    this.name = 'RecoveryNotImplementedError';
  }
}

export function isRecoveryNotImplementedError(err: unknown): boolean {
  return err instanceof RecoveryNotImplementedError
    || (typeof err === 'object'
      && err !== null
      && 'code' in err
      && (err as { code?: unknown }).code === RECOVERY_NOT_IMPLEMENTED_CODE);
}

export function isRecoveryKeyError(err: unknown): err is RecoveryKeyError {
  return err instanceof RecoveryKeyError;
}

/* ==========================================================================
 * 密码学与校验参数常量
 * ========================================================================== */

/** scrypt 安全下界：与 `desktop/keyStore.ts` 一致，只允许上调不允许下调。 */
export const RECOVERY_SCRYPT_MINIMUMS = { N: 32768, r: 8, p: 1 } as const;

/** scrypt 参数上限（防内存 DoS）。 */
export const RECOVERY_SCRYPT_MAXIMUMS = { N: 1048576, r: 64, p: 16 } as const;

/** scrypt 内存预算（64 MiB）。 */
export const RECOVERY_SCRYPT_MAX_MEM_BYTES = 64 * 1024 * 1024;

/** scrypt 盐字节数（128-bit）。 */
export const RECOVERY_SALT_BYTES = 16;
/** AES-256-GCM IV 字节数（96-bit）。 */
export const RECOVERY_IV_BYTES = 12;
/** AES-256-GCM 认证标签字节数（128-bit）。 */
export const RECOVERY_GCM_TAG_BYTES = 16;
/** `wrappedKeyB64` 解出的字节数：32B 密文 + 16B 认证标签。 */
export const RECOVERY_WRAPPED_KEY_BYTES = MASTER_KEY_BYTES + RECOVERY_GCM_TAG_BYTES;

/** 恢复口令最短有效长度（去首尾空白后），防止极弱口令降低离线抗爆破能力。 */
export const RECOVERY_PASSPHRASE_MIN_LENGTH = 10;
/** 恢复口令最长长度（防异常超长输入）。 */
export const RECOVERY_PASSPHRASE_MAX_LENGTH = 256;

const RECOVERY_AAD_PREFIX = 'shinian:recovery:v1:';

/** 易抄写无歧义字符集（去掉 0/O/1/I/L，共 31 字符）。 */
const PASSPHRASE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** 信封顶层字段白名单（严格拒绝未知字段，防止夹带明文）。 */
const ENVELOPE_FIELDS: readonly string[] = [
  'formatVersion',
  'vaultId',
  'kdf',
  'saltB64',
  'scrypt',
  'cipher',
  'ivB64',
  'wrappedKeyB64',
  'masterKeyFingerprint',
  'createdAt',
];

const SCRYPT_FIELDS: readonly string[] = ['N', 'r', 'p'];
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

/* ==========================================================================
 * 高熵恢复口令生成（可选辅助，默认 6×4 = 24 字符 ≈ 120-bit 熵）
 * ========================================================================== */

/**
 * 生成高熵可读恢复口令（例如 `XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`）。
 * 使用 `node:crypto` 的 CSPRNG `randomInt`，不依赖 `Math.random`。
 */
export function generateRecoveryPassphrase(groups = 6, groupLength = 4): string {
  const safeGroups = Math.max(4, Math.min(8, Math.trunc(groups)));
  const safeLen = Math.max(4, Math.min(6, Math.trunc(groupLength)));
  const parts: string[] = [];
  for (let g = 0; g < safeGroups; g += 1) {
    let token = '';
    for (let i = 0; i < safeLen; i += 1) {
      token += PASSPHRASE_ALPHABET[randomInt(0, PASSPHRASE_ALPHABET.length)];
    }
    parts.push(token);
  }
  return parts.join('-');
}

/* ==========================================================================
 * 纯函数结构校验与安全 JSON 解析
 * ========================================================================== */

/**
 * 校验恢复密钥信封的结构与参数安全性（纯函数，无 I/O、无状态）。
 */
export function verifyRecoveryEnvelope(envelope: RecoveryKeyEnvelope): RecoveryVerifyResult {
  const raw: unknown = envelope;
  if (!isPlainObject(raw)) return fail('envelope_not_object');

  for (const field of Object.keys(raw)) {
    if (!ENVELOPE_FIELDS.includes(field)) return fail('envelope_has_unexpected_field');
  }

  if (raw.formatVersion !== 1) return fail('unsupported_format_version');

  if (typeof raw.vaultId !== 'string' || !UUID_PATTERN.test(raw.vaultId)) {
    return fail('vault_id_invalid');
  }

  if (raw.kdf !== 'scrypt') return fail('kdf_not_allowed');
  if (raw.cipher !== 'aes-256-gcm') return fail('cipher_not_allowed');

  if (!isPlainObject(raw.scrypt)) return fail('scrypt_params_missing');
  for (const field of Object.keys(raw.scrypt)) {
    if (!SCRYPT_FIELDS.includes(field)) return fail('scrypt_params_unexpected_field');
  }
  const paramsReason = checkScryptParams(raw.scrypt);
  if (paramsReason !== null) return fail(paramsReason);

  const salt = decodeBase64Canonical(raw.saltB64);
  if (salt === null) return fail('salt_not_base64');
  if (salt.length !== RECOVERY_SALT_BYTES) return fail('salt_bad_length');

  const iv = decodeBase64Canonical(raw.ivB64);
  if (iv === null) return fail('iv_not_base64');
  if (iv.length !== RECOVERY_IV_BYTES) return fail('iv_bad_length');

  const wrapped = decodeBase64Canonical(raw.wrappedKeyB64);
  if (wrapped === null) return fail('wrapped_key_not_base64');
  if (wrapped.length !== RECOVERY_WRAPPED_KEY_BYTES) return fail('wrapped_key_bad_length');

  if (typeof raw.masterKeyFingerprint !== 'string' || !FINGERPRINT_PATTERN.test(raw.masterKeyFingerprint)) {
    return fail('master_key_fingerprint_invalid');
  }

  if (typeof raw.createdAt !== 'string'
    || !ISO_UTC_PATTERN.test(raw.createdAt)
    || Number.isNaN(Date.parse(raw.createdAt))) {
    return fail('created_at_invalid');
  }

  return { ok: true, reason: 'ok' };
}

/**
 * 从未受信任的 JSON 字符串解析并校验恢复密钥信封。
 */
export function parseRecoveryEnvelopeJson(
  rawText: string,
): { readonly ok: true; readonly envelope: RecoveryKeyEnvelope } | { readonly ok: false; readonly reason: string; readonly message: string } {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return { ok: false, reason: 'envelope_empty', message: '恢复密钥文件为空。' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: 'envelope_invalid_json', message: '恢复密钥文件不是有效的 JSON 格式。' };
  }
  const check = verifyRecoveryEnvelope(parsed as RecoveryKeyEnvelope);
  if (!check.ok) {
    return {
      ok: false,
      reason: check.reason,
      message: `恢复密钥信封结构校验失败（${check.reason}）。`,
    };
  }
  const env = parsed as RecoveryKeyEnvelope;
  return {
    ok: true,
    envelope: Object.freeze({
      formatVersion: 1,
      vaultId: env.vaultId,
      kdf: 'scrypt',
      saltB64: env.saltB64,
      scrypt: Object.freeze({ N: env.scrypt.N, r: env.scrypt.r, p: env.scrypt.p }),
      cipher: 'aes-256-gcm',
      ivB64: env.ivB64,
      wrappedKeyB64: env.wrappedKeyB64,
      masterKeyFingerprint: env.masterKeyFingerprint,
      createdAt: env.createdAt,
    }),
  };
}

/* ==========================================================================
 * 真实加密封装与解封实现（scrypt + AES-256-GCM + AAD + 指纹常量时间复核）
 * ========================================================================== */

/**
 * 生成恢复密钥信封：使用 scrypt + AES-256-GCM 封装 32 字节主密钥。
 *
 * - 绝不改写调用方传入的 `masterKey` Buffer；
 * - 内部派生出的 KEK 与临时 IV 在 `finally` 中立即 `fill(0)` 清零；
 * - 信封通过 AAD 绑定 `vaultId`，防止跨 Vault 篡改替换。
 */
export async function createRecoveryEnvelope(
  vaultId: string,
  masterKey: Buffer,
  passphrase: string,
): Promise<RecoveryKeyEnvelope> {
  if (typeof vaultId !== 'string' || !UUID_PATTERN.test(vaultId)) {
    throw new RecoveryKeyError('recovery_vault_id_invalid', 'vaultId 格式非法，无法生成恢复密钥信封。');
  }
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== MASTER_KEY_BYTES) {
    throw new RecoveryKeyError('recovery_master_key_invalid', `主密钥必须是 ${MASTER_KEY_BYTES} 字节 Buffer。`);
  }
  validatePassphraseForCreate(passphrase);

  const normalizedVaultId = vaultId.toLowerCase();
  const salt = randomBytes(RECOVERY_SALT_BYTES);
  const iv = randomBytes(RECOVERY_IV_BYTES);
  const scryptParams = { ...RECOVERY_SCRYPT_MINIMUMS };
  const kek = deriveRecoveryKek(passphrase, salt, scryptParams);

  try {
    const cipher = createCipheriv('aes-256-gcm', kek, iv);
    cipher.setAAD(aadForVault(normalizedVaultId));
    const ciphertext = Buffer.concat([cipher.update(masterKey), cipher.final()]);
    const authTag = cipher.getAuthTag();
    const wrapped = Buffer.concat([ciphertext, authTag]);

    const envelope: RecoveryKeyEnvelope = Object.freeze({
      formatVersion: 1,
      vaultId: normalizedVaultId,
      kdf: 'scrypt',
      saltB64: salt.toString('base64'),
      scrypt: Object.freeze({ N: scryptParams.N, r: scryptParams.r, p: scryptParams.p }),
      cipher: 'aes-256-gcm',
      ivB64: iv.toString('base64'),
      wrappedKeyB64: wrapped.toString('base64'),
      masterKeyFingerprint: computeMasterKeyFingerprint(masterKey),
      createdAt: new Date().toISOString(),
    });

    const selfCheck = verifyRecoveryEnvelope(envelope);
    if (!selfCheck.ok) {
      throw new RecoveryKeyError('recovery_envelope_invalid', `生成的恢复信封未通过自检（${selfCheck.reason}）。`);
    }
    return envelope;
  } finally {
    kek.fill(0);
    iv.fill(0);
  }
}

/**
 * 使用恢复口令解封恢复密钥信封，返回 32 字节主密钥内存 `Buffer`。
 *
 * 调用方责任：用完后立即对返回的 Buffer 调用 `fill(0)`。
 */
export async function unlockWithRecoveryKey(
  envelope: RecoveryKeyEnvelope,
  passphrase: string,
): Promise<Buffer> {
  const check = verifyRecoveryEnvelope(envelope);
  if (!check.ok) {
    throw new RecoveryKeyError('recovery_envelope_invalid', `恢复密钥信封校验未通过（${check.reason}）。`);
  }
  if (typeof passphrase !== 'string' || passphrase.length === 0 || passphrase.length > RECOVERY_PASSPHRASE_MAX_LENGTH) {
    throw new RecoveryKeyError('recovery_passphrase_invalid', '请输入有效的恢复口令。');
  }
  if (CONTROL_CHAR_PATTERN.test(passphrase)) {
    throw new RecoveryKeyError('recovery_passphrase_invalid', '恢复口令包含非法控制字符。');
  }

  const salt = decodeBase64Canonical(envelope.saltB64);
  const iv = decodeBase64Canonical(envelope.ivB64);
  const wrapped = decodeBase64Canonical(envelope.wrappedKeyB64);
  if (salt === null || iv === null || wrapped === null) {
    throw new RecoveryKeyError('recovery_envelope_invalid', '恢复密钥信封编码无效。');
  }

  const ciphertext = wrapped.subarray(0, MASTER_KEY_BYTES);
  const authTag = wrapped.subarray(MASTER_KEY_BYTES, RECOVERY_WRAPPED_KEY_BYTES);
  const kek = deriveRecoveryKek(passphrase, salt, envelope.scrypt);

  let plain: Buffer | null = null;
  try {
    const decipher = createDecipheriv('aes-256-gcm', kek, iv);
    decipher.setAAD(aadForVault(envelope.vaultId.toLowerCase()));
    decipher.setAuthTag(authTag);
    plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new RecoveryKeyError('recovery_unlock_failed', '恢复口令错误或恢复密钥信封已被篡改，无法解封主密钥。');
  } finally {
    kek.fill(0);
    iv.fill(0);
  }

  if (plain.length !== MASTER_KEY_BYTES) {
    plain.fill(0);
    throw new RecoveryKeyError('recovery_unlock_failed', '解封结果长度异常，拒绝使用该恢复信封。');
  }

  const actualFp = computeMasterKeyFingerprint(plain);
  const expectedBuf = Buffer.from(envelope.masterKeyFingerprint, 'utf8');
  const actualBuf = Buffer.from(actualFp, 'utf8');
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    plain.fill(0);
    throw new RecoveryKeyError('recovery_fingerprint_mismatch', '解封出的主密钥与信封声明的指纹不匹配，已拒绝使用。');
  }

  return plain;
}

/** 恢复密钥接口对象形式（与具名导出完全同源）。 */
export const recoveryKeyApi: RecoveryKeyApi = {
  createRecoveryEnvelope,
  verifyRecoveryEnvelope,
  unlockWithRecoveryKey,
};

/* ==========================================================================
 * 内部工具（全部纯函数）
 * ========================================================================== */

function computeMasterKeyFingerprint(masterKey: Buffer): string {
  return `${FINGERPRINT_PREFIX}${createHash('sha256').update(masterKey).digest('hex')}`;
}

function aadForVault(normalizedVaultId: string): Buffer {
  return Buffer.from(`${RECOVERY_AAD_PREFIX}${normalizedVaultId}`, 'utf8');
}

function validatePassphraseForCreate(passphrase: string): void {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new RecoveryKeyError('recovery_passphrase_invalid', '恢复口令不能为空。');
  }
  if (passphrase.length > RECOVERY_PASSPHRASE_MAX_LENGTH) {
    throw new RecoveryKeyError(
      'recovery_passphrase_invalid',
      `恢复口令长度不能超过 ${RECOVERY_PASSPHRASE_MAX_LENGTH} 个字符。`,
    );
  }
  if (CONTROL_CHAR_PATTERN.test(passphrase)) {
    throw new RecoveryKeyError('recovery_passphrase_invalid', '恢复口令不得包含控制字符或换行符。');
  }
  if (passphrase.trim().length < RECOVERY_PASSPHRASE_MIN_LENGTH) {
    throw new RecoveryKeyError(
      'recovery_passphrase_too_short',
      `为了防止离线暴力破解，恢复口令去除首尾空格后至少需要 ${RECOVERY_PASSPHRASE_MIN_LENGTH} 个字符。`,
    );
  }
}

function deriveRecoveryKek(
  passphrase: string,
  salt: Buffer,
  params: { readonly N: number; readonly r: number; readonly p: number },
): Buffer {
  try {
    return scryptSync(passphrase, salt, MASTER_KEY_BYTES, {
      N: params.N,
      r: params.r,
      p: params.p,
      maxmem: RECOVERY_SCRYPT_MAX_MEM_BYTES,
    });
  } catch {
    throw new RecoveryKeyError('recovery_kdf_failed', 'scrypt 密钥派生失败（参数或内存受限）。');
  }
}

function fail(reason: string): RecoveryVerifyResult {
  return { ok: false, reason };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkScryptParams(params: Record<string, unknown>): string | null {
  const { N, r, p } = params;
  if (!isPositiveSafeInteger(N)) return 'scrypt_N_invalid';
  if (!isPositiveSafeInteger(r)) return 'scrypt_r_invalid';
  if (!isPositiveSafeInteger(p)) return 'scrypt_p_invalid';
  if (!isPowerOfTwo(N)) return 'scrypt_N_not_power_of_two';
  if (N < RECOVERY_SCRYPT_MINIMUMS.N) return 'scrypt_N_below_minimum';
  if (r < RECOVERY_SCRYPT_MINIMUMS.r) return 'scrypt_r_below_minimum';
  if (p < RECOVERY_SCRYPT_MINIMUMS.p) return 'scrypt_p_below_minimum';
  if (N > RECOVERY_SCRYPT_MAXIMUMS.N) return 'scrypt_N_above_cap';
  if (r > RECOVERY_SCRYPT_MAXIMUMS.r) return 'scrypt_r_above_cap';
  if (p > RECOVERY_SCRYPT_MAXIMUMS.p) return 'scrypt_p_above_cap';
  if (128 * N * r > RECOVERY_SCRYPT_MAX_MEM_BYTES) return 'scrypt_params_exceed_memory_budget';
  return null;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isPowerOfTwo(value: number): boolean {
  return value > 0 && (value & (value - 1)) === 0;
}

function decodeBase64Canonical(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length === 0) return null;
  if (decoded.toString('base64') !== value) return null;
  return decoded;
}
