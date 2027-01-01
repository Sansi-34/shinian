/**
 * 拾念 SHINIAN · DESKTOP-001A · Vault 主密钥托管（KeyStore）
 * 归属：VAULT 工作流独占文件（契约 `docs/DESKTOP-001A-CONTRACT.md` §1 / §5.2 / §5.3）。
 *
 * 职责：主密钥生成、`mk1:` 指纹、信封加密落盘、后端选择与降级诊断。
 *
 * ===== 三条不可违反的红线 =====
 * 1. **主密钥永不以明文落盘**：只有两种落盘形态 ——
 *    (a) `safeStorage` 信封（OS 密钥链/DPAPI 加密后的密文）；
 *    (b) `scrypt` 口令派生 KEK + AES-256-GCM 的密文信封。
 *    没有任何「明文兜底」分支：两条路都不可用时**抛错**，绝不退化为明文写文件。
 * 2. **明文主密钥只存在于内存 `Buffer`**：不进日志、不进 `vault.json`、不进错误信息、
 *    不进 IPC 返回值。调用方拿到 `Buffer` 后应尽快用完并 `fill(0)`。
 * 3. **本文件不得 import `electron`**：`safeStorage` 通过 `setSafeStorage()` 注入
 *    `SafeStorageLike` 接口。这样本文件（以及 `vaultTypes.ts` / `vaultManager.ts`）
 *    在**未安装 electron** 的环境里也能通过 `tsc --strict` 编译（契约 §6）。
 *
 * 谁在用：`desktop/vaultManager.ts`（`createVault` / `openVault`）；
 *          `desktop/main.ts`（SHELL 在启动早期调用 `setSafeStorage(safeStorage)`，
 *          需要口令降级路径时调用 `setPassphraseProvider(fn)`）。
 *
 * 已知局限（如实标记，见交付报告 UNVERIFIED 清单）：
 * - `safeStorage.encryptString()` 只接受 `string`，因此 safeStorage 分支必须把主密钥转成
 *   base64 字符串再交给 OS；该中间字符串无法被 JS 清零（字符串不可变）。
 * - `scrypt` 口令同样是 `string`，同样无法清零。
 * - 文件权限：POSIX 尽力 `0600`；Windows 走系统 ACL，本轮无法验证。
 *
 * ===== DESKTOP-001BC 只增部分（契约 §6.1 / §6.3）=====
 * - 新增 `getKeyProtectionStatus()`：把「实际后端 / OS 安全存储是否真的可用 / 是否处于降级路径」
 *   如实暴露给设置页与启动提示（001A 残余风险 **R7**「可能以为加密其实未加密」的收敛手段）。
 *   该函数只读、不弹窗、不写文件、**不返回任何密钥材料**。
 * - 复核并加固读取路径：`readEnvelope()` 不再无条件接受信封内声明的 scrypt 参数，
 *   低于既有实现下界（N=32768, r=8, p=1）、超过内存预算、或 `keyLength != 32` 的信封一律拒绝，
 *   防止「把 KDF 参数改小」使同一份密文的离线口令爆破成本下降（详见 `assertScryptParamsSafe`）。
 * - `loadVaultMasterKey()` 在密钥信封缺失时**始终抛 `vault_key_missing`**，本文件**不存在**
 *   任何回落到 `generateMasterKey()` 的分支（静默生成新密钥会直接毁掉旧加密数据）。
 *
 * ===== 口径澄清（不得混同）=====
 * 本模块保护的是第 [7] 层的**主密钥信封**；它**不是**数据库静态加密：
 * `control.sqlite` / `tenant.sqlite` 仍是明文 SQLite 文件，拥有本机文件读权限的进程可直接读取。
 * **应用隐私锁 ≠ 数据库静态加密**：隐私锁只遮挡 UI 交互，既不加密磁盘文件，
 * 也不替代 OS 全盘加密（BitLocker / FileVault / LUKS）。任何报告/文案不得宣称「数据库已加密」。
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  scryptSync,
} from 'node:crypto';
import fs, { type Stats } from 'node:fs';
import path from 'node:path';

import {
  FINGERPRINT_PATTERN,
  FINGERPRINT_PREFIX,
  MASTER_KEY_BYTES,
  VAULT_ERROR_CODES,
  VaultError,
} from './vaultTypes.js';

/* ==========================================================================
 * 可选注入接口（避免 import electron）
 * ========================================================================== */

/**
 * `electron.safeStorage` 的最小可用子集。
 *
 * 由 SHELL 在主进程注入：`setSafeStorage(safeStorage)`。
 * `getSelectedStorageBackend()` 仅在 Linux 上存在（Electron ≥ 15），因此声明为可选。
 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
  getSelectedStorageBackend?(): string;
}

/** 口令提供者（UI 弹窗或 OS 凭据输入）。返回的字符串无法被清零，属已知局限。 */
export type PassphraseProvider = () => string | Promise<string>;

let safeStorageImpl: SafeStorageLike | null = null;
let passphraseProvider: PassphraseProvider | null = null;
let lastKeyStoreDiagnostic: string | null = null;

/** SHELL 注入/撤销 `safeStorage`（传 `null` 表示不可用）。幂等。 */
export function setSafeStorage(impl: SafeStorageLike | null): void {
  safeStorageImpl = impl;
}

/** SHELL 注入/撤销口令提供者。未注入时口令降级路径不可用（会抛 `vault_key_unavailable`）。 */
export function setPassphraseProvider(provider: PassphraseProvider | null): void {
  passphraseProvider = provider;
}

/**
 * 最近一次密钥操作的安全诊断信息（如「safeStorage 加密失败，已切入口令降级」）。
 * 只含原因，不含密钥、口令或密文。
 */
export function getKeyStoreDiagnostic(): string | null {
  return lastKeyStoreDiagnostic;
}

/* ==========================================================================
 * 后端判定
 * ========================================================================== */

/**
 * 当前实际会使用的落盘后端。
 *
 * - 注入且可用且非 Linux `basic_text` → `safeStorage`；
 * - 其余一律 `passphrase`，并在 `reason` 里写明**具体原因**（契约 §5.3.5 禁止静默降级）。
 *
 * 纯读取：不改状态、不弹窗、不写文件。
 */
export function getStorageBackend(): { backend: 'safeStorage' | 'passphrase'; reason: string } {
  if (safeStorageImpl === null) {
    return {
      backend: 'passphrase',
      reason: 'safeStorage 未注入（主进程未调用 setSafeStorage），无法使用 OS 密钥链加密信封',
    };
  }
  let available = false;
  try {
    available = safeStorageImpl.isEncryptionAvailable();
  } catch (err) {
    return {
      backend: 'passphrase',
      reason: `safeStorage.isEncryptionAvailable() 抛错（${errorCode(err) ?? 'unknown'}），回退口令派生 KEK`,
    };
  }
  if (!available) {
    return {
      backend: 'passphrase',
      reason: 'safeStorage.isEncryptionAvailable() 返回 false（当前环境无可用 OS 加密存储），回退口令派生 KEK',
    };
  }
  let selected: string | null = null;
  if (typeof safeStorageImpl.getSelectedStorageBackend === 'function') {
    try {
      const raw = safeStorageImpl.getSelectedStorageBackend();
      if (typeof raw === 'string' && raw.length > 0) selected = raw;
    } catch {
      selected = null;
    }
  }
  if (selected === 'basic_text') {
    return {
      backend: 'passphrase',
      reason: 'Linux 上 safeStorage 选中后端为 basic_text（等同明文存储），拒绝使用并回退口令派生 KEK',
    };
  }
  return {
    backend: 'safeStorage',
    reason: selected === null
      ? 'safeStorage 可用（该平台未暴露后端名称）'
      : `safeStorage 可用，后端为 ${selected}`,
  };
}

/* ==========================================================================
 * 密钥保护状态（DESKTOP-001BC · 契约 §6.1，只增）
 * ========================================================================== */

/**
 * 密钥保护状态（契约 §6.1）。
 *
 * 设计目的：让 UI **无法**在「其实没加密 / 其实只是降级」的情况下告诉用户「已安全加密」。
 * 该结构里的每一项都不含密钥材料，可直接进设置页、启动提示、本地脱敏日志。
 */
export interface KeyProtectionStatus {
  /** 当前实际会用于落盘加密的后端；`none` = 两条路都不可用（密钥读写将明确失败）。 */
  readonly backend: 'safeStorage' | 'passphrase' | 'none';
  /**
   * 操作系统安全存储是否**真正**可用。
   *
   * 判定口径（比单看 `isEncryptionAvailable()` 更严）：
   * `isEncryptionAvailable() === true` **且**（若平台暴露后端名称）后端不是 Linux `basic_text`
   * —— 后者名为「加密」实为明文存储，因此**不计作**可用 OS 安全存储。
   */
  readonly osSecureAvailable: boolean;
  /**
   * true = 当前处于降级路径（口令派生 KEK）或完全不可用，保护强度低于 OS 安全存储。
   * UI **必须**如实告知用户，不得隐藏或弱化这句提示。
   */
  readonly degraded: boolean;
  /** 非敏感技术原因（不含密钥、口令、盐、密文、指纹），可直接展示或写脱敏日志。 */
  readonly reason: string;
}

/**
 * 读取当前密钥保护状态（契约 §6.1）。
 *
 * 纯读取：不改全局状态、不弹口令窗、不写文件、不做任何 I/O。
 * 任何异常都被折算为「不可用」的安全方向结论，**绝不抛出、绝不乐观猜测**。
 *
 * 三种取值语义：
 * - `backend: 'safeStorage'` → 走 OS 安全存储信封（Windows 上为系统 DPAPI，按当前 Windows 用户加密）；
 * - `backend: 'passphrase'` → 降级：`scrypt` 口令派生 KEK + AES-256-GCM 信封，`degraded === true`；
 * - `backend: 'none'` → 两条路都不可用：任何密钥写/读操作都会**明确失败**（本文件无明文兜底，
 *   也不会静默生成新密钥），`degraded === true`。
 *
 * 供设置页 / 启动提示如实披露（R7）；**不得**返回任何密钥材料。
 */
export function getKeyProtectionStatus(): KeyProtectionStatus {
  const os = probeOsSecureStorage();

  if (os.available) {
    return {
      backend: 'safeStorage',
      osSecureAvailable: true,
      degraded: false,
      reason: os.detail,
    };
  }

  const unavailable = `OS 安全存储不可用（${os.detail}）`;
  if (passphraseProvider !== null) {
    return {
      backend: 'passphrase',
      osSecureAvailable: false,
      degraded: true,
      reason: `${unavailable}；当前改用 scrypt 口令派生 KEK + AES-256-GCM 信封，保护强度低于 OS 安全存储`,
    };
  }

  return {
    backend: 'none',
    osSecureAvailable: false,
    degraded: true,
    reason: `${unavailable}；且未提供口令输入通道，密钥信封的读写都会明确失败（无明文兜底，也不会静默生成新密钥）`,
  };
}

/**
 * 探测 OS 安全存储真实可用性（只读、零副作用、不抛错）。
 *
 * 与 `getStorageBackend()` 的区别：本函数**不假设**口令通道存在，因此能表达「两条路都不可用」；
 * `getStorageBackend()` 的返回类型（`'safeStorage' | 'passphrase'`）保留不变，以免影响 001A 的调用方。
 */
function probeOsSecureStorage(): { available: boolean; detail: string } {
  if (safeStorageImpl === null) {
    return { available: false, detail: 'safeStorage 未注入（主进程未调用 setSafeStorage）' };
  }
  let available = false;
  try {
    available = safeStorageImpl.isEncryptionAvailable();
  } catch (err) {
    return { available: false, detail: `safeStorage.isEncryptionAvailable() 抛错（${errorCode(err) ?? 'unknown'}）` };
  }
  if (!available) {
    return { available: false, detail: 'safeStorage.isEncryptionAvailable() 返回 false（当前环境无可用 OS 加密存储）' };
  }

  let selected: string | null = null;
  if (typeof safeStorageImpl.getSelectedStorageBackend === 'function') {
    try {
      const raw = safeStorageImpl.getSelectedStorageBackend();
      if (typeof raw === 'string' && raw.length > 0) selected = raw;
    } catch {
      selected = null;
    }
  }
  if (selected === 'basic_text') {
    return {
      available: false,
      detail: 'Linux safeStorage 后端为 basic_text（等同明文存储），不计作可用 OS 安全存储',
    };
  }

  const platformNote = process.platform === 'win32'
    ? 'Windows 上该后端为系统 DPAPI，按当前 Windows 用户加密'
    : selected === null
      ? '该平台未暴露后端名称'
      : `后端为 ${selected}`;
  return { available: true, detail: `safeStorage 可用（${platformNote}）` };
}

/* ==========================================================================
 * 指纹与密钥生成
 * ========================================================================== */

/**
 * 计算主密钥指纹：`'mk1:' + sha256(key)` 的 64 位小写 hex。
 *
 * 单向摘要，仅用于「密钥文件与 Vault 是否配对」的比对；不可逆推主密钥。
 * 输入形状非法（非 Buffer / 长度不是 32 字节）直接抛 `vault_key_invalid`，避免产生无意义指纹。
 */
export function computeFingerprint(key: Buffer): string {
  assertMasterKeyShape(key);
  return `${FINGERPRINT_PREFIX}${createHash('sha256').update(key).digest('hex')}`;
}

/**
 * 生成 32 字节主密钥（`node:crypto` CSPRNG）。
 *
 * 调用方负责在不再需要时 `key.fill(0)`；本函数不缓存、不改动全局状态。
 */
export function generateMasterKey(): Buffer {
  return randomBytes(MASTER_KEY_BYTES);
}

/* ==========================================================================
 * 信封结构与落盘
 * ========================================================================== */

const ENVELOPE_VERSION = 1 as const;
const SCRYPT_PARAMS = { N: 32768, r: 8, p: 1, keyLength: MASTER_KEY_BYTES } as const;
/** scrypt 内存上限：128 * N * r ≈ 33 MiB，留足余量。 */
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/**
 * 读取信封时接受的 scrypt 参数**安全下界**（= 既有实现的写入取值，只允许上调）。
 *
 * 意义：信封是磁盘文件，可能被同步、拷贝或手工编辑。若读取端无条件信任文件里写的 N/r/p，
 * 攻击者只要把 N 改成 2 就能用极低成本对同一份密文做口令离线爆破 —— 这属于**参数弱化**，
 * 必须在读取侧拒绝（见 `assertScryptParamsSafe`）。
 */
const SCRYPT_MINIMUMS = { N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p } as const;

/** 读取信封时接受的 scrypt 参数**上限**（防内存 DoS：恶意信封不得把派生过程拖死）。 */
const SCRYPT_MAXIMUMS = { N: 1048576, r: 64, p: 16 } as const;

interface SafeStorageEnvelope {
  envelopeVersion: typeof ENVELOPE_VERSION;
  vaultId: string;
  backend: 'safeStorage';
  /** OS 加密后的信封密文（base64 承载；密文本身不可解出主密钥）。 */
  ciphertextB64: string;
  createdAt: string;
}

interface PassphraseEnvelope {
  envelopeVersion: typeof ENVELOPE_VERSION;
  vaultId: string;
  backend: 'passphrase';
  kdf: {
    name: 'scrypt';
    N: number;
    r: number;
    p: number;
    keyLength: number;
    saltB64: string;
  };
  ivB64: string;
  authTagB64: string;
  ciphertextB64: string;
  createdAt: string;
}

type KeyEnvelope = SafeStorageEnvelope | PassphraseEnvelope;

/** `<userData>/keystore/<vaultId>.key.enc` —— vaultId 必须严格是 UUID，防路径穿越。 */
export function keyFilePath(vaultId: string, keyStoreDir: string): string {
  if (typeof vaultId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(vaultId)) {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `vaultId 形状非法，拒绝派生密钥文件路径（${describeForLog(vaultId)}）`);
  }
  return path.join(keyStoreDir, `${vaultId.toLowerCase()}.key.enc`);
}

/**
 * 校验（并按需创建）密钥托管目录，返回确定绝对路径。
 *
 * 与 `vaultManager.assertNoLinkChain` 同口径，但**独立实现**：keyStore 不被 vaultManager 反向依赖
 * （vaultManager 已 import keyStore，反向 import 会成环），而密钥目录的链接逃逸同样必须挡住。
 * 已存在段：`lstat` 拒绝符号链接/目录联接，`realpathSync.native` 必须与字面一致；
 * 缺失段：只在已验证的真实祖先下逐级 `mkdir`（非 recursive），不做字面路径回退。
 */
export function ensureKeyStoreDir(label: string, rawDir: string): string {
  if (typeof rawDir !== 'string' || rawDir.length === 0) {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 为空`);
  }
  if (/[\x00-\x1f\x7f]/.test(rawDir)) {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 包含非法控制字符`);
  }
  if (rawDir !== rawDir.trim()) {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 包含前后空白，存在路径解析歧义`);
  }
  if (!path.isAbsolute(rawDir)) {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 必须是绝对路径`);
  }

  const absolute = stripWinLongPrefix(path.resolve(rawDir));
  const root = path.parse(absolute).root;
  if (root.length === 0) {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 无法确定文件系统根目录`);
  }

  let currentReal: string;
  try {
    currentReal = realpathNativeStrict(root);
  } catch (err) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_path_unsafe,
      `${label} 文件系统根目录不可访问（${root}）`,
      [],
      errorCode(err),
    );
  }

  const segments = absolute.slice(root.length).split(/[\\/]/).filter((seg) => seg.length > 0);
  const missing: string[] = [];

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] as string;
    if (missing.length > 0) {
      // 进入「缺失区间」后：后续段只做路径累积，不再接触文件系统（它们都还不存在）
      missing.push(path.join(missing[missing.length - 1] as string, seg));
      continue;
    }
    const candidate = path.join(currentReal, seg);
    let stat: Stats;
    try {
      stat = fs.lstatSync(candidate);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') {
        missing.push(candidate);
        continue;
      }
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 路径段状态不可访问（${candidate}）`,
        [],
        errorCode(err),
      );
    }
    if (stat.isSymbolicLink()) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 路径链包含符号链接或目录联接，已拒绝（${candidate}）`,
        ['密钥托管目录链禁止出现符号链接与 Windows 目录联接。'],
      );
    }
    let realCandidate: string;
    try {
      realCandidate = realpathNativeStrict(candidate);
    } catch (err) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 路径段 realpath 解析失败（${candidate}）`,
        [],
        errorCode(err),
      );
    }
    if (normalizeForCompare(path.dirname(realCandidate)) !== normalizeForCompare(currentReal)) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 检测到目录联接或重解析点跳转（${candidate} → ${realCandidate}）`,
      );
    }
    if (!seg.includes('~') && normalizeForCompare(realCandidate) !== normalizeForCompare(candidate)) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 路径段规范位置与字面不一致，疑似符号链接或目录联接（${candidate} → ${realCandidate}）`,
      );
    }
    if (i < segments.length - 1 && !stat.isDirectory()) {
      throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 的已存在中间路径段不是目录（${candidate}）`);
    }
    currentReal = realCandidate;
  }

  for (const dirToCreate of missing) {
    try {
      fs.mkdirSync(dirToCreate, { mode: 0o700 });
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') {
        throw new VaultError(
          VAULT_ERROR_CODES.vault_io_error,
          `${label} 创建目录失败（${dirToCreate}）`,
          [],
          errorCode(err),
        );
      }
      const stat = fs.lstatSync(dirToCreate);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 创建目录时遇到非目录或链接冲突（${dirToCreate}）`);
      }
    }
  }

  const lastMissing = missing[missing.length - 1];
  return stripWinLongPrefix(path.resolve(lastMissing === undefined ? currentReal : lastMissing));
}

/**
 * 原子写入信封文件：临时文件（`wx` + `0600`）→ `fsync` → `rename`。
 * UTF-8、结尾 `\n`。失败时清理临时文件，绝不留半截密文。
 */
function writeEnvelopeAtomic(filePath: string, envelope: KeyEnvelope): void {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const text = `${JSON.stringify(envelope, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, text, 'utf8');
    fs.fsyncSync(fd);
  } catch (err) {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
      fd = null;
    }
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw new VaultError(
      VAULT_ERROR_CODES.vault_io_error,
      `写入密钥信封失败（临时文件阶段）`,
      ['未写入任何明文密钥：失败时临时文件已清理。'],
      errorCode(err),
    );
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw new VaultError(VAULT_ERROR_CODES.vault_io_error, '写入密钥信封失败（rename 阶段）', [], errorCode(err));
  }
  // 权限收紧：POSIX 尽力 0600；Windows 由 ACL 决定（UNVERIFIED）。
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    /* Windows / 无权限时忽略，已在报告中标 UNVERIFIED */
  }
}

function readEnvelope(filePath: string, vaultId: string): KeyEnvelope {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_key_missing,
        '密钥信封不存在，无法打开该 Vault（可能是在另一台机器创建，需导入/恢复密钥）',
        ['密钥永远不存放在 Vault 目录内；跨机恢复必须显式导出/导入主密钥。'],
      );
    }
    throw new VaultError(VAULT_ERROR_CODES.vault_io_error, '读取密钥信封失败', [], errorCode(err));
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new VaultError(VAULT_ERROR_CODES.vault_key_corrupt, '密钥信封不是合法 JSON（文件已损坏或被截断）');
  }
  if (!isPlainObject(parsed)) {
    throw new VaultError(VAULT_ERROR_CODES.vault_key_corrupt, '密钥信封结构非法（不是对象）');
  }
  if (parsed.envelopeVersion !== ENVELOPE_VERSION) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_key_corrupt,
      `密钥信封版本不受支持（envelopeVersion=${describeForLog(parsed.envelopeVersion)}）`,
    );
  }
  if (typeof parsed.vaultId !== 'string' || parsed.vaultId.toLowerCase() !== vaultId.toLowerCase()) {
    throw new VaultError(VAULT_ERROR_CODES.vault_fingerprint_mismatch, '密钥信封属于另一个 Vault（vaultId 不匹配）');
  }
  const backend = parsed.backend;
  if (backend === 'safeStorage') {
    if (typeof parsed.ciphertextB64 !== 'string' || parsed.ciphertextB64.length === 0) {
      throw new VaultError(VAULT_ERROR_CODES.vault_key_corrupt, 'safeStorage 信封缺少密文');
    }
    return {
      envelopeVersion: ENVELOPE_VERSION,
      vaultId,
      backend: 'safeStorage',
      ciphertextB64: parsed.ciphertextB64,
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
    };
  }
  if (backend === 'passphrase') {
    const kdf = parsed.kdf;
    if (!isPlainObject(kdf) || kdf.name !== 'scrypt') {
      throw new VaultError(VAULT_ERROR_CODES.vault_key_corrupt, '口令信封缺少 scrypt 参数');
    }
    if (
      typeof kdf.saltB64 !== 'string'
      || typeof parsed.ivB64 !== 'string'
      || typeof parsed.authTagB64 !== 'string'
      || typeof parsed.ciphertextB64 !== 'string'
    ) {
      throw new VaultError(VAULT_ERROR_CODES.vault_key_corrupt, '口令信封字段不完整');
    }
    const kdfParams = {
      N: typeof kdf.N === 'number' ? kdf.N : SCRYPT_PARAMS.N,
      r: typeof kdf.r === 'number' ? kdf.r : SCRYPT_PARAMS.r,
      p: typeof kdf.p === 'number' ? kdf.p : SCRYPT_PARAMS.p,
      keyLength: typeof kdf.keyLength === 'number' ? kdf.keyLength : MASTER_KEY_BYTES,
    };
    // 加固（001BC）：不得信任信封声明的 KDF 参数，弱化/超预算一律拒绝。
    assertScryptParamsSafe(kdfParams);
    return {
      envelopeVersion: ENVELOPE_VERSION,
      vaultId,
      backend: 'passphrase',
      kdf: {
        name: 'scrypt',
        N: kdfParams.N,
        r: kdfParams.r,
        p: kdfParams.p,
        keyLength: kdfParams.keyLength,
        saltB64: kdf.saltB64,
      },
      ivB64: parsed.ivB64,
      authTagB64: parsed.authTagB64,
      ciphertextB64: parsed.ciphertextB64,
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
    };
  }
  throw new VaultError(
    VAULT_ERROR_CODES.vault_key_corrupt,
    `密钥信封 backend 字段非法（${describeForLog(backend)}）`,
  );
}

async function resolvePassphrase(vaultId: string): Promise<string> {
  if (passphraseProvider === null) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_key_unavailable,
      '需要口令才能解开该 Vault 的密钥信封，但当前未提供口令输入通道',
      [
        'safeStorage 不可用（或 Linux 后端为 basic_text）时必须使用口令派生 KEK；',
        '不允许静默降级为明文落盘，因此本次操作失败而不是绕过。',
        `vaultId=${vaultId}`,
      ],
    );
  }
  let value: string;
  try {
    value = await passphraseProvider();
  } catch (err) {
    throw new VaultError(VAULT_ERROR_CODES.vault_key_unavailable, '口令输入被取消或失败', [], errorCode(err));
  }
  if (typeof value !== 'string' || value.length === 0) {
    throw new VaultError(VAULT_ERROR_CODES.vault_key_unavailable, '口令为空，已拒绝派生 KEK');
  }
  return value;
}

function deriveKek(passphrase: string, salt: Buffer, params: { N: number; r: number; p: number; keyLength: number }): Buffer {
  try {
    return scryptSync(passphrase, salt, params.keyLength, {
      N: params.N,
      r: params.r,
      p: params.p,
      maxmem: SCRYPT_MAXMEM,
    });
  } catch (err) {
    throw new VaultError(VAULT_ERROR_CODES.vault_key_unavailable, 'scrypt 密钥派生失败（参数或内存限制）', [], errorCode(err));
  }
}

/* ==========================================================================
 * 对外 API（契约 §5.2）
 * ========================================================================== */

/**
 * 保存主密钥到 `<keyStoreDir>/<vaultId>.key.enc` 并返回**实际使用**的后端。
 *
 * - 优先 `safeStorage` 信封；不可用/`basic_text`/加密抛错 → 口令派生 KEK 降级（并在诊断里写明原因）；
 * - 两条路都不可用 → 抛 `vault_key_unavailable`，**绝不写明文**；
 * - 返回的 `backend` 供 UI/日志如实展示（不含密钥本身）。
 */
export async function saveVaultMasterKey(
  vaultId: string,
  keyStoreDir: string,
  key: Buffer,
): Promise<{ backend: 'safeStorage' | 'passphrase' }> {
  assertMasterKeyShape(key);
  const dir = ensureKeyStoreDir('密钥托管目录', keyStoreDir);
  const file = keyFilePath(vaultId, dir);
  const createdAt = new Date().toISOString();

  const preferred = getStorageBackend();
  if (preferred.backend === 'safeStorage' && safeStorageImpl !== null) {
    try {
      // 已知局限：Electron 只提供字符串接口，必须临时转 base64（字符串不可清零）。
      const ciphertext = safeStorageImpl.encryptString(key.toString('base64'));
      if (!Buffer.isBuffer(ciphertext) || ciphertext.length === 0) {
        throw new Error('encryptString 返回空密文');
      }
      writeEnvelopeAtomic(file, {
        envelopeVersion: ENVELOPE_VERSION,
        vaultId,
        backend: 'safeStorage',
        ciphertextB64: ciphertext.toString('base64'),
        createdAt,
      });
      lastKeyStoreDiagnostic = `密钥信封已用 safeStorage 加密写入（${preferred.reason}）`;
      return { backend: 'safeStorage' };
    } catch (err) {
      lastKeyStoreDiagnostic = `safeStorage 加密失败（${errorCode(err) ?? 'unknown'}），改走口令派生 KEK 降级路径`;
      // 继续走口令路径；若口令也不可用，下面的 resolvePassphrase 会抛 vault_key_unavailable（不会明文落盘）
    }
  } else {
    lastKeyStoreDiagnostic = `未使用 safeStorage：${preferred.reason}`;
  }

  const passphrase = await resolvePassphrase(vaultId);
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const kek = deriveKek(passphrase, salt, SCRYPT_PARAMS);
  try {
    const cipher = createCipheriv('aes-256-gcm', kek, iv);
    const ciphertext = Buffer.concat([cipher.update(key), cipher.final()]);
    const authTag = cipher.getAuthTag();
    writeEnvelopeAtomic(file, {
      envelopeVersion: ENVELOPE_VERSION,
      vaultId,
      backend: 'passphrase',
      kdf: {
        name: 'scrypt',
        N: SCRYPT_PARAMS.N,
        r: SCRYPT_PARAMS.r,
        p: SCRYPT_PARAMS.p,
        keyLength: SCRYPT_PARAMS.keyLength,
        saltB64: salt.toString('base64'),
      },
      ivB64: iv.toString('base64'),
      authTagB64: authTag.toString('base64'),
      ciphertextB64: ciphertext.toString('base64'),
      createdAt,
    });
  } finally {
    kek.fill(0);
    iv.fill(0);
  }
  lastKeyStoreDiagnostic = `${lastKeyStoreDiagnostic ?? ''}；已用 scrypt 口令派生 KEK + AES-256-GCM 写入密钥信封`.trim();
  return { backend: 'passphrase' };
}

/**
 * 读取并解密主密钥，返回**内存 `Buffer`**（32 字节）。
 *
 * 调用方责任：用完立即 `fill(0)`。本函数不缓存、不写日志、不把密钥放进错误信息。
 * 无法解密时抛 `vault_key_unavailable` / `vault_key_corrupt` / `vault_fingerprint_mismatch`。
 *
 * **硬约束（001BC 复核确认）**：信封缺失时抛 `vault_key_missing`，
 * 本函数**绝不**回落到 `generateMasterKey()` —— 静默生成新密钥会让旧加密数据永久无法解开，
 * 且用户会误以为「打开成功」。缺密钥的恢复路径只有「恢复密钥导入」这一条。
 */
export async function loadVaultMasterKey(vaultId: string, keyStoreDir: string): Promise<Buffer> {
  const dir = ensureKeyStoreDir('密钥托管目录', keyStoreDir);
  const file = keyFilePath(vaultId, dir);
  try {
    const entry = fs.lstatSync(file);
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, '密钥信封必须是独立的常规文件');
    }
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
  const envelope = readEnvelope(file, vaultId);

  if (envelope.backend === 'safeStorage') {
    if (safeStorageImpl === null) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_key_unavailable,
        '该 Vault 的密钥信封由 OS 安全存储（safeStorage）加密，但当前 safeStorage 不可用',
        ['请在同一 OS 用户下运行拾念桌面版，或使用「恢复密钥」导入。'],
      );
    }
    let available = false;
    try {
      available = safeStorageImpl.isEncryptionAvailable();
    } catch {
      available = false;
    }
    if (!available) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_key_unavailable,
        'OS 安全存储当前不可用，无法解开该 Vault 的密钥信封',
        ['这可能发生在 Linux 无密钥环、或换用户/换机之后。'],
      );
    }
    let plainB64: string;
    try {
      plainB64 = safeStorageImpl.decryptString(Buffer.from(envelope.ciphertextB64, 'base64'));
    } catch (err) {
      // 不把任何密文/明文片段放进错误信息
      throw new VaultError(VAULT_ERROR_CODES.vault_key_corrupt, 'safeStorage 解密失败（信封损坏或不属于当前用户）', [], errorCode(err));
    }
    const key = Buffer.from(plainB64, 'base64');
    plainB64 = '';
    assertDecryptedKeyLength(key);
    return key;
  }

  const passphrase = await resolvePassphrase(vaultId);
  const salt = Buffer.from(envelope.kdf.saltB64, 'base64');
  const iv = Buffer.from(envelope.ivB64, 'base64');
  const authTag = Buffer.from(envelope.authTagB64, 'base64');
  const ciphertext = Buffer.from(envelope.ciphertextB64, 'base64');
  const kek = deriveKek(passphrase, salt, envelope.kdf);
  try {
    const decipher = createDecipheriv('aes-256-gcm', kek, iv);
    decipher.setAuthTag(authTag);
    const key = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    assertDecryptedKeyLength(key);
    return key;
  } catch (err) {
    throw new VaultError(VAULT_ERROR_CODES.vault_key_corrupt, '口令错误或密钥信封被篡改（GCM 认证失败）', [], errorCode(err));
  } finally {
    kek.fill(0);
    iv.fill(0);
  }
}

/** 该 Vault 是否已存在密钥信封（只看存在性，不解密、不读内容）。供 UI 显示「恢复密钥」状态。 */
export async function hasVaultMasterKey(vaultId: string, keyStoreDir: string): Promise<boolean> {
  const dir = ensureKeyStoreDir('密钥托管目录', keyStoreDir);
  const file = keyFilePath(vaultId, dir);
  try {
    const stat = fs.lstatSync(file);
    return stat.isFile();
  } catch {
    return false;
  }
}

/** 校验 `mk1:` 指纹字面形状（供 UI/日志做非敏感校验，不接触密钥）。 */
export function isFingerprintShapeValid(value: unknown): value is string {
  return typeof value === 'string' && FINGERPRINT_PATTERN.test(value);
}

/* ==========================================================================
 * 内部工具
 * ========================================================================== */

function assertMasterKeyShape(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== MASTER_KEY_BYTES) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_key_invalid,
      `主密钥必须是 ${MASTER_KEY_BYTES} 字节 Buffer（实际：${Buffer.isBuffer(key) ? `${key.length} 字节` : typeof key}）`,
    );
  }
}

/**
 * 解密结果的长度校验：与「调用方传错 Buffer」区分开，这里一律归因于信封损坏/被篡改
 * （`vault_key_corrupt`），而不是调用方错误（`vault_key_invalid`）。
 */
function assertDecryptedKeyLength(key: Buffer): void {
  if (!Buffer.isBuffer(key) || key.length !== MASTER_KEY_BYTES) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_key_corrupt,
      `解密结果不是 ${MASTER_KEY_BYTES} 字节主密钥（实际：${Buffer.isBuffer(key) ? `${key.length} 字节` : typeof key}），信封可能已损坏或被篡改`,
    );
  }
}

/**
 * 读取信封时校验 scrypt 参数安全性（001BC 加固）。
 *
 * 拒绝：非安全正整数、N 非 2 的幂、低于既有实现下界（N/r/p）、超过上限、`128*N*r` 超出内存预算、
 * `keyLength != 32`。任一不满足即抛 `vault_key_corrupt` 并**不进入** `scrypt` 派生 ——
 * 既不接受弱化参数（降低离线爆破成本），也不接受超大参数（内存 DoS，`scryptSync` 会先分配内存）。
 *
 * 既有合法信封（本文件写入的 N=32768/r=8/p=1/keyLength=32）**完全不受影响**，格式与 `mk1:` 指纹兼容性不变。
 * 错误信息只含参数名与语义，不含盐、口令、密文或主密钥。
 */
function assertScryptParamsSafe(params: { N: number; r: number; p: number; keyLength: number }): void {
  const reject = (why: string): never => {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_key_corrupt,
      `密钥信封的 scrypt 参数不受支持，已拒绝使用（${why}）`,
      [
        '读取侧不得接受弱化到既有实现下界以下的 KDF 参数：否则同一份密文的口令离线爆破成本会大幅下降。',
        '若该信封由旧版本或第三方工具写入，请使用「恢复密钥」重新导入主密钥，而不是降低本应用的安全下界。',
      ],
    );
  };

  const isPositiveSafeInt = (value: number): boolean => Number.isSafeInteger(value) && value > 0;

  if (params.keyLength !== MASTER_KEY_BYTES) reject('keyLength 必须等于 32 字节');
  if (!isPositiveSafeInt(params.N)) reject('N 不是正整数');
  if (!isPositiveSafeInt(params.r)) reject('r 不是正整数');
  if (!isPositiveSafeInt(params.p)) reject('p 不是正整数');
  if ((params.N & (params.N - 1)) !== 0) reject('N 不是 2 的幂');
  if (params.N < SCRYPT_MINIMUMS.N) reject(`N=${params.N} 低于安全下界 ${SCRYPT_MINIMUMS.N}`);
  if (params.r < SCRYPT_MINIMUMS.r) reject(`r=${params.r} 低于安全下界 ${SCRYPT_MINIMUMS.r}`);
  if (params.p < SCRYPT_MINIMUMS.p) reject(`p=${params.p} 低于安全下界 ${SCRYPT_MINIMUMS.p}`);
  if (params.N > SCRYPT_MAXIMUMS.N) reject(`N=${params.N} 超过上限 ${SCRYPT_MAXIMUMS.N}`);
  if (params.r > SCRYPT_MAXIMUMS.r) reject(`r=${params.r} 超过上限 ${SCRYPT_MAXIMUMS.r}`);
  if (params.p > SCRYPT_MAXIMUMS.p) reject(`p=${params.p} 超过上限 ${SCRYPT_MAXIMUMS.p}`);
  // 至此 N ≤ 2^20、r ≤ 64：乘积在安全整数范围内，不会溢出。
  if (128 * params.N * params.r > SCRYPT_MAXMEM) reject('内存需求超出派生预算');
}

function stripWinLongPrefix(target: string): string {
  if (process.platform === 'win32' && target.startsWith('\\\\?\\') && !target.startsWith('\\\\?\\UNC\\')) {
    return target.slice(4);
  }
  return target;
}

function normalizeForCompare(target: string): string {
  const resolved = stripWinLongPrefix(path.resolve(target));
  const root = path.parse(resolved).root;
  const trimmed = resolved === root ? resolved : resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function realpathNativeStrict(target: string): string {
  const fn = fs.realpathSync.native ?? fs.realpathSync;
  return stripWinLongPrefix(fn(target));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorCode(err: unknown): string | null {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

/** 日志用安全投影：只允许短标量，避免把任意对象（可能含敏感字段）写进日志。 */
function describeForLog(value: unknown): string {
  if (typeof value === 'string') return value.length > 64 ? `${value.slice(0, 61)}...` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return 'null';
  return typeof value;
}
