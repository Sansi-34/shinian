/**
 * 拾念 SHINIAN · DESKTOP-001BC · 恢复密钥（Recovery Key）接口契约
 * 归属：KEYSTORE 工作流独占新增文件（契约 `docs/DESKTOP-001BC-CONTRACT.md` §1 / §6.2）。
 *
 * ===== 本轮范围（必须如实告知调用方，不得夸大为「已完成恢复能力」） =====
 * 本轮**只建立接口契约**：类型 + 纯函数结构校验 + 显式「未实现即抛错」的桩。
 * **本轮建立接口契约，不强制开发完整恢复向导**（导出/导入 UI、口令策略与提示、跨机迁移流程、
 * 密钥轮换与吊销均不在本轮范围内）。
 *
 * `createRecoveryEnvelope()` / `unlockWithRecoveryKey()` 是**显式桩**：
 *   - 调用即 reject，错误码固定为 `recovery_not_implemented`（见 `RECOVERY_NOT_IMPLEMENTED_CODE`）；
 *   - **禁止静默假装可用**、**禁止返回任何假数据/占位密钥/空 Buffer**；
 *   - 桩函数在抛错前**不做**任何文件 I/O、不解密、不生成密钥、不写盘。
 *
 * `verifyRecoveryEnvelope()` 是**真实的纯函数校验**（无 I/O、无状态、不接触任何密钥材料）：
 *   字段形状 → `formatVersion` → `kdf`/`cipher` 白名单 → base64 合法性与长度 →
 *   `mk1:` 指纹形状 → scrypt 参数安全下界与内存预算。
 *   注意：结构校验通过**不等于**信封可解封（本轮无解封实现）。
 *
 * ===== 安全口径（不得混同，报告与 UI 文案必须一致） =====
 * 1. 恢复密钥解决的是「主密钥信封丢失 / 换机 / 换 OS 用户后如何取回主密钥」，保护对象是
 *    第 [7] 层的主密钥信封本身（`<userData>/keystore/<vaultId>.key.enc`）。
 * 2. 它**不等于数据库静态加密**：`control.sqlite` / `tenant.sqlite` 仍是明文 SQLite 文件，
 *    任何拥有本机文件读权限的进程都能直接读取。本模块**不得**出现「数据库已加密」这类表述。
 * 3. **应用隐私锁 ≠ 数据库静态加密**：隐私锁只遮挡 UI 交互（同机同用户会话内的「防肩窥」），
 *    既不加密磁盘文件，也不替代 OS 全盘加密（BitLocker / FileVault / LUKS）。
 * 4. 信封内**永不出现主密钥明文**：`wrappedKeyB64` 是 AES-256-GCM 密文；
 *    `masterKeyFingerprint` 是单向 `mk1:` 摘要，仅用于非敏感一致性比对。
 *
 * ===== 信封字段约定（本轮定稿，供后续实现与跨版本兼容） =====
 * - `saltB64`：scrypt 盐，16 字节；
 * - `ivB64`：AES-256-GCM 随机 IV，12 字节（96-bit，GCM 推荐长度）；
 * - `wrappedKeyB64`：`ciphertext(32B 主密钥) || authTag(16B)` 共 48 字节的 base64
 *   （本契约不为认证标签单设字段，故必须内联在 `wrappedKeyB64` 中）；
 * - `scrypt.N/r/p`：**不得低于**既有 `desktop/keyStore.ts` 的实现取值（N=32768, r=8, p=1），
 *   且 `128*N*r` 必须落在既有内存预算内，防止以「参数降级」换取更便宜的离线爆破或内存 DoS。
 *
 * ===== 红线 =====
 * - 本文件**不 import `electron`**，无任何 Electron / IPC / 文件系统依赖，可独立 `tsc --strict`；
 * - 不使用宽泛类型与编译器抑制注释（严格 `tsc --strict` 通过），无明文密钥兜底分支；
 * - 示例值只能是明显占位符，不得出现任何可用口令或真实指纹。
 *
 * 运行时状态：**UNVERIFIED**（本轮无任何运行时证据，仅做源码与静态类型检查）。
 */

import { FINGERPRINT_PATTERN, MASTER_KEY_BYTES } from './vaultTypes.js';

/* ==========================================================================
 * 错误码与类型
 * ========================================================================== */

/**
 * 「本功能尚未实现」的唯一错误码。
 *
 * 桩函数必须抛出该码，调用方（SHELL / UI）据此**如实**告知用户「恢复能力尚未提供」，
 * 不得把它当成「口令错误」「信封损坏」等其它语义处理。
 */
export const RECOVERY_NOT_IMPLEMENTED_CODE = 'recovery_not_implemented' as const;

/**
 * 恢复密钥信封（磁盘/跨机交换的 JSON 结构）。
 *
 * 该信封可作为独立文件导出（不含 Vault 任何业务数据），也可由后续实现嵌入「恢复密钥文件」。
 * 字段全部只读，构造后不得原地改写。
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

/** `verifyRecoveryEnvelope()` 的结果。`reason` 为稳定的 ASCII 原因码，**不含任何密钥材料**。 */
export interface RecoveryVerifyResult {
  readonly ok: boolean;
  readonly reason: string;
}

/** 契约 §6.2 的恢复密钥接口面（本轮由显式桩实现，见文件头说明）。 */
export interface RecoveryKeyApi {
  createRecoveryEnvelope(
    vaultId: string,
    masterKey: Buffer,
    passphrase: string,
  ): Promise<RecoveryKeyEnvelope>;
  verifyRecoveryEnvelope(envelope: RecoveryKeyEnvelope): RecoveryVerifyResult;
  unlockWithRecoveryKey(envelope: RecoveryKeyEnvelope, passphrase: string): Promise<Buffer>;
}

/**
 * 「恢复能力未实现」错误。
 *
 * 只承载错误码与固定说明，**绝不携带**主密钥、口令、盐、密文或指纹。
 */
export class RecoveryNotImplementedError extends Error {
  public readonly code: typeof RECOVERY_NOT_IMPLEMENTED_CODE = RECOVERY_NOT_IMPLEMENTED_CODE;

  constructor(operation: string) {
    super(
      `${operation} 尚未实现：本轮只建立恢复密钥接口契约，不开发完整恢复向导；`
        + '恢复密钥的生成与解封能力在上线前必须补齐，当前不得视为可用。',
    );
    this.name = 'RecoveryNotImplementedError';
  }
}

/** 判定任意 catch 到的值是否为「恢复能力未实现」错误（供 SHELL / UI 精确分支，避免误报为口令错误）。 */
export function isRecoveryNotImplementedError(err: unknown): boolean {
  return err instanceof RecoveryNotImplementedError
    || (typeof err === 'object'
      && err !== null
      && 'code' in err
      && (err as { code?: unknown }).code === RECOVERY_NOT_IMPLEMENTED_CODE);
}

/* ==========================================================================
 * 校验参数常量
 * ========================================================================== */

/**
 * scrypt 参数安全下界 = 既有 `desktop/keyStore.ts` 的实现取值（`SCRYPT_PARAMS`）。
 *
 * 该下界**只允许上调、不允许下调**：低于下界的信封一律拒绝，避免「把参数改小」这种方式
 * 让同一份密文的离线口令爆破成本成数量级下降。
 */
export const RECOVERY_SCRYPT_MINIMUMS = { N: 32768, r: 8, p: 1 } as const;

/** scrypt 参数上限（防内存 DoS / 恶意信封把派生过程拖死）。 */
export const RECOVERY_SCRYPT_MAXIMUMS = { N: 1048576, r: 64, p: 16 } as const;

/** scrypt 内存预算：与 `desktop/keyStore.ts` 的 `SCRYPT_MAXMEM` 同口径（64 MiB）。 */
export const RECOVERY_SCRYPT_MAX_MEM_BYTES = 64 * 1024 * 1024;

/** scrypt 盐字节数。 */
export const RECOVERY_SALT_BYTES = 16;
/** AES-256-GCM IV 字节数（96-bit）。 */
export const RECOVERY_IV_BYTES = 12;
/** AES-256-GCM 认证标签字节数。 */
export const RECOVERY_GCM_TAG_BYTES = 16;
/** `wrappedKeyB64` 解出的字节数：32B 密文 + 16B 认证标签。 */
export const RECOVERY_WRAPPED_KEY_BYTES = MASTER_KEY_BYTES + RECOVERY_GCM_TAG_BYTES;

/** 信封顶层字段白名单（**严格**：出现白名单外字段即拒绝，防止把明文密钥伪装成额外字段夹带进来）。 */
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

/** `scrypt` 子对象字段白名单。 */
const SCRYPT_FIELDS: readonly string[] = ['N', 'r', 'p'];

/** vaultId 必须是 UUID 字面（与 `desktop/keyStore.ts` 的密钥文件命名约束同口径，防路径穿越）。 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** `createdAt` 必须是 UTC ISO-8601（与本项目其它时间字段同口径）。 */
const ISO_UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/* ==========================================================================
 * 纯函数校验（真实实现，无 I/O、无状态）
 * ========================================================================== */

/**
 * 校验恢复密钥信封的结构与参数安全性（**纯函数**）。
 *
 * 调用方可以把**未受信任**的 `JSON.parse` 结果直接传进来：本函数对每个字段做运行时类型检查，
 * 不信任 TypeScript 的静态类型。函数不读磁盘、不派生密钥、不解密、不改动入参。
 *
 * 返回的 `reason` 为稳定 ASCII 原因码（便于 UI 映射与测试断言），**绝不含密钥材料**：
 *   `ok`
 *   `envelope_not_object` / `envelope_has_unexpected_field`
 *   `unsupported_format_version`
 *   `vault_id_invalid`
 *   `kdf_not_allowed` / `cipher_not_allowed`
 *   `scrypt_params_missing` / `scrypt_params_unexpected_field` /
 *   `scrypt_N_invalid` / `scrypt_r_invalid` / `scrypt_p_invalid` /
 *   `scrypt_N_not_power_of_two` / `scrypt_N_below_minimum` / `scrypt_r_below_minimum` /
 *   `scrypt_p_below_minimum` / `scrypt_N_above_cap` / `scrypt_r_above_cap` / `scrypt_p_above_cap` /
 *   `scrypt_params_exceed_memory_budget`
 *   `salt_not_base64` / `salt_bad_length`
 *   `iv_not_base64` / `iv_bad_length`
 *   `wrapped_key_not_base64` / `wrapped_key_bad_length`
 *   `master_key_fingerprint_invalid`
 *   `created_at_invalid`
 *
 * **重要**：`ok === true` 只表示「结构与参数合规」，**不代表信封可解封**——
 * 本轮没有 `unlockWithRecoveryKey()` 的实现。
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

/* ==========================================================================
 * 显式桩（未实现即抛错，禁止静默假装可用）
 * ========================================================================== */

/**
 * 生成恢复密钥信封 —— **本轮为显式桩**。
 *
 * 行为：立即 reject `recovery_not_implemented`（`RECOVERY_NOT_IMPLEMENTED_CODE`）。
 * 不生成密钥、不派生 KEK、不写盘、不返回任何占位信封。
 * 后续实现必须满足：主密钥明文仅存在于内存、信封内只存 AES-256-GCM 密文与 `mk1:` 指纹、
 * scrypt 参数不低于 `RECOVERY_SCRYPT_MINIMUMS`。
 */
export async function createRecoveryEnvelope(
  vaultId: string,
  masterKey: Buffer,
  passphrase: string,
): Promise<RecoveryKeyEnvelope> {
  void vaultId;
  void masterKey;
  void passphrase;
  throw new RecoveryNotImplementedError('createRecoveryEnvelope');
}

/**
 * 用恢复密钥口令解封主密钥 —— **本轮为显式桩**。
 *
 * 行为：立即 reject `recovery_not_implemented`。不派生 KEK、不解密、**不返回任何 Buffer**
 * （包括空 Buffer 或零填充占位主密钥 —— 那会让调用方误以为已恢复成功）。
 */
export async function unlockWithRecoveryKey(
  envelope: RecoveryKeyEnvelope,
  passphrase: string,
): Promise<Buffer> {
  void envelope;
  void passphrase;
  throw new RecoveryNotImplementedError('unlockWithRecoveryKey');
}

/**
 * 契约 §6.2 的接口对象形式（便于 SHELL/UI 统一注入或替换实现）。
 *
 * 三个成员与上面的具名导出**完全同源**，不存在第二份实现。
 */
export const recoveryKeyApi: RecoveryKeyApi = {
  createRecoveryEnvelope,
  verifyRecoveryEnvelope,
  unlockWithRecoveryKey,
};

/* ==========================================================================
 * 内部工具（全部纯函数）
 * ========================================================================== */

function fail(reason: string): RecoveryVerifyResult {
  return { ok: false, reason };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 校验 scrypt 参数：整数、2 的幂、下界（既有实现取值）、上限（防 DoS）与内存预算。
 * 返回 `null` 表示通过，否则返回原因码。
 */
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
  // 至此 N ≤ 2^20、r ≤ 64，乘积不会溢出安全整数范围。
  if (128 * N * r > RECOVERY_SCRYPT_MAX_MEM_BYTES) return 'scrypt_params_exceed_memory_budget';
  return null;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isPowerOfTwo(value: number): boolean {
  return value > 0 && (value & (value - 1)) === 0;
}

/**
 * 严格 base64 解码：必须是标准字母表、长度是 4 的倍数、`=` 补齐合法，且**重编码后与原串一致**
 * （拒绝 URL-safe 变体、夹杂空白、非规范补位等「看起来像 base64」的输入）。
 * 非字符串或任何不合规情形返回 `null`。
 */
function decodeBase64Canonical(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return null;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return null;
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length === 0) return null;
  if (decoded.toString('base64') !== value) return null;
  return decoded;
}
