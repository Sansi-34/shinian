/**
 * 拾念 SHINIAN · DESKTOP-001A · Vault 工作空间管理
 * 归属：VAULT 工作流独占文件（契约 `docs/DESKTOP-001A-CONTRACT.md` §1 / §5）。
 *
 * 职责（契约 §5.2 / §5.3）：
 *   - 目录契约 `vaultPathsFor` / `ensureVaultLayout`（严格 §5.1 的层级，不增不减不改名）；
 *   - `vault.json` 读写 + `formatVersion` 版本语义（更高版本拒绝、更低版本留迁移钩子）；
 *   - `vault.lock` 排他锁（`wx` 排他创建 + PID/心跳 + 陈旧锁回收 + 幂等释放）；
 *   - 同步盘检测（命中只返回 `detected`，**不阻塞**，警告由 SHELL 决定）；
 *   - 本机配置 `app-config.json`（第 [6] 层，非敏感偏好，临时文件 + rename 原子写）。
 *
 * ===== 安全设计要点 =====
 * 1. **派生路径先校验再使用**：所有对外返回的路径都经过 `assertNoLinkChain()`——
 *    逐级 `lstat` 拒绝符号链接/目录联接、`realpathSync.native` 必须与字面路径严格一致、
 *    解析失败即拒绝（**绝不回退字面路径**）。实现为独立副本，**不 import**
 *    `scripts/lib/testIsolation.mjs`（那是测试底座，不能成为产品运行时依赖）。
 * 2. 本文件**不 import `electron`**：safeStorage 通过 `desktop/keyStore.ts` 的注入接口提供。
 * 3. 本文件与 `vault.json` / `app-config.json` 的写入内容**永不含主密钥、令牌、正文**。
 *
 * 谁在用：`desktop/main.ts`、`desktop/ipcValidators.ts`（SHELL 编排，契约 §5.4）。
 *
 * UNVERIFIED：真实创建 Vault、锁竞争、跨进程心跳、陈旧锁回收、同步盘真实环境判定
 * 均**未在运行时验证**（契约 §0.5 / §6：本轮只做源码与静态检查）。
 */

import fs, { type Stats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

import {
  APP_CONFIG_FILE_NAME,
  APP_CONFIG_VERSION,
  ATTACHMENTS_DIR_NAME,
  BACKUPS_DIR_NAME,
  CACHE_DIR_NAME,
  CONTROL_DB_FILE_NAME,
  EXPORTS_DIR_NAME,
  FINGERPRINT_PATTERN,
  LOCKS_DIR_NAME,
  LOCK_FILE_NAME,
  LOCK_FORMAT_VERSION,
  MAX_RECENT_VAULTS,
  SHINIAN_DIR_NAME,
  TENANT_DB_FILE_NAME,
  VAULT_FORMAT_VERSION,
  VAULT_JSON_FILE_NAME,
  VAULT_SCHEMA_VERSION,
  VAULT_ERROR_CODES,
  VaultError,
  WINDOW_GEOMETRY_LIMITS,
  defaultAppConfig,
  type AppConfig,
  type AppConfigVaultRef,
  type LoadAppConfigResult,
  type RecentVaultEntry,
  type SyncFolderDetection,
  type SyncFolderKind,
  type VaultInfo,
  type VaultJsonDocument,
  type VaultLockDocument,
  type VaultDirectoryProbe,
  type VaultLockHandle,
  type VaultLockOwnerIdentity,
  type VaultLockOwnerState,
  type VaultLockReleaseResult,
  type VaultPaths,
} from './vaultTypes.js';
import {
  computeFingerprint,
  generateMasterKey,
  loadVaultMasterKey,
  saveVaultMasterKey,
} from './keyStore.js';

/* ==========================================================================
 * 常量
 * ========================================================================== */

/** 锁心跳间隔（毫秒）。定时器 `unref()`，不阻止进程退出。 */
export const HEARTBEAT_INTERVAL_MS = 10_000;

/** 取锁最大尝试次数（包含并发释放与失效陈旧锁原子回收后的重试）。 */
const LOCK_ACQUIRE_MAX_ATTEMPTS = 5;

/**
 * 锁诊断用的心跳静默阈值（毫秒）。
 */
export const LOCK_HEARTBEAT_SILENCE_DIAGNOSTIC_MS = 30_000;

/**
 * 本机锁心跳超期阈值（毫秒）：正常心跳每 10 秒刷新一次，
 * 若本机锁心跳已停止超过 45 秒（且非本进程持有），可识别重启后 PID 复用或僵死进程残留。
 */
export const LOCK_STALE_HEARTBEAT_MS = 45_000;

/** 损坏锁文件二次复核间隔（毫秒）：避免误判另一进程刚创建锁文件的极短暂写入窗口。 */
const LOCK_CORRUPT_CONFIRM_MS = 80;

/** 回收协同锁（`vault.lock.reclaim`）自身超时阈值（毫秒），防上次回收途中崩溃残留。 */
const LOCK_RECLAIM_STALE_MS = 5_000;

/**
 * 本版本是否支持安全自动回收失效/陈旧锁。
 *
 * 规则：
 *  - 本机已退出进程（`mainPid` 与 `corePid` 均已不存在）遗留的锁 → 自动原子回收；
 *  - 本机心跳已超期（`>= 45s`）且非当前进程持有的锁（如重启后 PID 复用）→ 自动原子回收；
 *  - 崩溃/断电留下的半截损坏锁、或旧格式（v1）已失效锁 → 自动原子回收；
 *  - 真正的活跃本机实例、或另一台主机（同步盘多设备）持有的锁、或归属不同 Vault 的锁 → 依然严格阻断。
 */
export const LOCK_AUTO_RECLAIM_SUPPORTED = true;

/** 锁文件与本机配置文件的权限（POSIX 尽力；Windows 由 ACL 决定，UNVERIFIED）。 */
const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIR_MODE = 0o700;

/** 同步盘命名特征（对每个路径段的小写形式做匹配）。 */
const SYNC_SEGMENT_RULES: ReadonlyArray<{ kind: SyncFolderKind; pattern: RegExp }> = [
  { kind: 'onedrive', pattern: /^onedrive( - .+)?$/ },
  { kind: 'onedrive', pattern: /^sharepoint$/ },
  { kind: 'dropbox', pattern: /^dropbox( \(| folder\))?$/ },
  { kind: 'nutstore', pattern: /^(nutstore|nutstore files|坚果云|我的坚果云)$/ },
  { kind: 'icloud', pattern: /^(icloud drive|icloud|mobile documents|com~apple~clouddocs)$/ },
];

/** 同步盘标记文件/目录名（向上最多 6 层探测）。 */
const SYNC_MARKER_RULES: ReadonlyArray<{ kind: SyncFolderKind; names: string[] }> = [
  { kind: 'dropbox', names: ['.dropbox', '.dropbox.attr'] },
  { kind: 'nutstore', names: ['.nutstore', 'NutstoreClient'] },
  { kind: 'icloud', names: ['.icloud', '.com.apple.iclouddriver'] },
];

let lastVaultDiagnostic: string | null = null;

/**
 * 最近一次 Vault 层「非致命异常但已处理」的诊断信息
 * （例如陈旧锁已回收、`app-config.json` 损坏已回落默认值）。只含原因，不含密钥/令牌/正文。
 */
export function getLastVaultDiagnostic(): string | null {
  return lastVaultDiagnostic;
}

/* ==========================================================================
 * 路径校验：assertNoLinkChain（独立实现，契约 §5.3.1）
 * ========================================================================== */

/**
 * 逐级校验绝对路径链，返回**校验后的确定绝对路径**。
 *
 * 规则（与 `scripts/lib/testIsolation.mjs` 同口径，但本处独立实现、不依赖测试底座）：
 *   - 拒绝空值/前后空白/控制字符/SQLite 伪路径/Windows 驱动器相对路径与设备前缀；
 *   - 对每一个**已存在**路径段：`lstat` 拒绝符号链接与目录联接；`realpathSync.native` 解析失败即拒绝；
 *     `realpath` 结果必须与字面路径段严格一致（Windows 上大小写不敏感），且父目录必须等于上一段的真实路径
 *     （该双重校验可识别 `isSymbolicLink()` 未命中的重解析点/挂载点跳转）；
 *   - 对**不存在**的后缀段：只在已通过校验的真实祖先之后按字面拼接——这不是「回退字面路径」，
 *     因为不存在的段不可能是指向别处的链接；
 *   - 任何解析失败都抛 `vault_path_unsafe`，**绝不**静默回退。
 *
 * @returns 规范绝对路径（Windows 长前缀 `\\?\` 已剥离）
 */
export function assertNoLinkChain(label: string, absolutePath: string): string {
  const checked = assertUnambiguousPath(label, absolutePath);
  const absolute = stripWinLongPrefix(path.resolve(checked));
  const root = path.parse(absolute).root;
  if (root.length === 0) {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 无法确定文件系统根目录（${absolute}）`);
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
  let canonical = currentReal;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i] as string;
    const candidate = path.join(currentReal, seg);
    let stat: Stats;
    try {
      stat = fs.lstatSync(candidate);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') {
        // 不存在的后缀段：在已验证的真实祖先之后按字面拼接（见函数注释）
        return stripWinLongPrefix(path.resolve(path.join(currentReal, ...segments.slice(i))));
      }
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 无法检查路径段状态（${candidate}）`,
        [],
        errorCode(err),
      );
    }

    if (stat.isSymbolicLink()) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 路径链中包含符号链接或目录联接，已拒绝（${candidate}）`,
        ['派生路径链中禁止出现符号链接与 Windows 目录联接（junction）。'],
      );
    }

    let realCandidate: string;
    try {
      realCandidate = realpathNativeStrict(candidate);
    } catch (err) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 无法解析路径段 realpath（可能为悬空链接、循环链接或无权限：${candidate}）`,
        ['禁止在 realpath 失败时回退字面路径。'],
        errorCode(err),
      );
    }

    // 双重校验：即使 isSymbolicLink() 未命中，realpath 脱离父目录也说明存在重解析点/挂载点跳转
    if (normalizeForCompare(path.dirname(realCandidate)) !== normalizeForCompare(currentReal)) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 检测到目录联接或重解析点越界跳转（${candidate} → ${realCandidate}）`,
        ['realpath 结果脱离所在父目录，疑似 Windows 目录联接或挂载点逃逸。'],
      );
    }
    if (!seg.includes('~') && normalizeForCompare(realCandidate) !== normalizeForCompare(candidate)) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 路径段规范位置与字面不一致，疑似符号链接或目录联接（${candidate} → ${realCandidate}）`,
        ['派生路径段必须与真实文件系统位置完全一致。'],
      );
    }
    if (i < segments.length - 1 && !stat.isDirectory()) {
      throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 的已存在中间路径段不是目录（${candidate}）`);
    }

    currentReal = realCandidate;
    canonical = realCandidate;
  }

  return stripWinLongPrefix(path.resolve(canonical));
}

/** 路径字面合法性（不做磁盘访问）：用于在触碰文件系统之前就拒绝歧义输入。 */
function assertUnambiguousPath(label: string, raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 为空：必须显式给出路径`);
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 包含非法控制字符`);
  }
  if (raw !== raw.trim()) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_path_unsafe,
      `${label} 包含前后空白（${JSON.stringify(raw)}），存在路径解析歧义`,
    );
  }
  const lower = raw.toLowerCase();
  if (lower === ':memory:' || lower.startsWith('file:')) {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 不允许使用 SQLite 特殊伪路径（${JSON.stringify(raw)}）`);
  }
  if (process.platform === 'win32') {
    if (/^[A-Za-z]:(?![\\/])/.test(raw)) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 包含歧义的驱动器相对路径（${JSON.stringify(raw)}）`,
      );
    }
    if (raw.startsWith('\\\\.\\') || raw.startsWith('\\\\?\\')) {
      throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 不允许使用 Windows 设备前缀路径（${JSON.stringify(raw)}）`);
    }
    // ===== M3-A（契约 §5.3.1）：UNC 网络路径必须显式拒绝 =====
    // 不拒绝的话它会进入 `realpathSync.native`/`lstatSync`，等于对**不可控远端**发系统调用：
    // 既是安全面（远端可决定挂起/重定向），也是可用性风险（网络盘抖动会卡住主进程）。
    // 设备前缀 `\\.\` / `\\?\` 已在上面单独拒绝，这里处理 `\\server\share` 与 `//server/share`。
    if (/^[\\/]{2}/.test(raw)) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 不允许使用 UNC 网络路径（${JSON.stringify(raw)}）`,
        ['请选择本机磁盘上的目录；UNC 共享路径在多设备写同一活跃 SQLite 的场景下本来就不被支持。'],
      );
    }
  }
  for (const seg of raw.split(/[\\/]/)) {
    if (seg.length > 0 && seg !== seg.trim()) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 的路径段包含前后空白（${JSON.stringify(raw)}），存在路径解析歧义`,
      );
    }
    // `.` / `..` 段是路径语法本身，交给 `path.resolve` 归一化；归一化结果仍会逐级 lstat + realpath 校验
    // （见 assertNoLinkChain），穿越能力已被兜住。以下两条只针对「像正经名字但会被 Windows 改义」的段。
    if (seg.length > 0 && !isDotsOnlySegment(seg)) {
      // ===== M3-B（契约 §5.3.1）：尾部点会被 Windows 静默截断（`abc.` → `abc`），是路径混淆向量 =====
      if (process.platform === 'win32' && seg.endsWith('.')) {
        throw new VaultError(
          VAULT_ERROR_CODES.vault_path_unsafe,
          `${label} 的路径段以点结尾（${JSON.stringify(seg)}），Windows 会静默截断造成路径歧义`,
        );
      }
      // ===== M3-C（契约 §5.3.1）：Windows 保留设备名（含 `CON.txt` 这类带扩展名形式）=====
      if (isReservedWindowsDeviceName(seg)) {
        throw new VaultError(
          VAULT_ERROR_CODES.vault_path_unsafe,
          `${label} 的路径段是 Windows 保留设备名（${JSON.stringify(seg)}），不能用于目录`,
        );
      }
    }
  }
  return raw;
}

/**
 * 段是否全由点组成（`.` / `..` / `...`）。
 *
 * 用途：把它们从「尾部点拒绝」里排除——`..` 归 `path.resolve` 归一化处理，
 * 归一化后的绝对路径仍要逐级 `lstat` + `realpath` 比对，不构成穿越缺口。
 */
function isDotsOnlySegment(segment: string): boolean {
  return /^\.+$/.test(segment);
}

/**
 * 是否 Windows 保留设备名（`CON` / `PRN` / `AUX` / `NUL` / `COM1-9` / `LPT1-9`，大小写不敏感，
 * 且**带扩展名形式同样命中** —— `CON.txt`、`nul.log` 在 Windows 上都指向设备而不是文件）。
 *
 * POSIX 上这些名字是合法文件名，因此按平台门控，避免把跨平台语义搞坏。
 */
function isReservedWindowsDeviceName(segment: string): boolean {
  if (process.platform !== 'win32') return false;
  const base = segment.split('.')[0] ?? '';
  const upper = base.toUpperCase();
  if (upper.length === 0) return false;
  if (upper === 'CON' || upper === 'PRN' || upper === 'AUX' || upper === 'NUL') return true;
  return /^(COM|LPT)[1-9]$/.test(upper);
}

/** 安全逐级创建目录：先校验链，再对缺失段自顶向下**非递归** mkdir。返回校验后的确定路径。 */
function mkdirChainSafe(label: string, targetDir: string): string {
  const canonical = assertNoLinkChain(label, targetDir);
  const missing: string[] = [];
  let cursor = canonical;

  for (;;) {
    let stat: Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      if (errorCode(err) === 'ENOENT') {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 根目录不存在（${cursor}）`);
        }
        missing.unshift(cursor);
        cursor = parent;
        continue;
      }
      throw new VaultError(
        VAULT_ERROR_CODES.vault_path_unsafe,
        `${label} 无法检查目录状态（${cursor}）`,
        [],
        errorCode(err),
      );
    }
    if (stat.isSymbolicLink()) {
      throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 路径链中包含符号链接或目录联接（${cursor}）`);
    }
    if (!stat.isDirectory()) {
      throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 已存在路径不是目录（${cursor}）`);
    }
    const realCursor = realpathNativeStrict(cursor);
    if (normalizeForCompare(realCursor) !== normalizeForCompare(cursor)) {
      throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 目录解析发生联接跳转（${cursor} → ${realCursor}）`);
    }
    break;
  }

  for (const dirToCreate of missing) {
    try {
      fs.mkdirSync(dirToCreate, { mode: PRIVATE_DIR_MODE });
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') {
        throw new VaultError(VAULT_ERROR_CODES.vault_io_error, `${label} 创建目录失败（${dirToCreate}）`, [], errorCode(err));
      }
      const stat = fs.lstatSync(dirToCreate);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `${label} 创建目录时遇到非目录或链接冲突（${dirToCreate}）`);
      }
    }
  }

  return assertNoLinkChain(label, canonical);
}

/* ==========================================================================
 * 目录契约（§5.1）
 * ========================================================================== */

/**
 * 派生某个 Vault 的完整路径集合。**同步**、纯派生（不创建任何东西），但每一条路径都先校验。
 *
 * 目录层级严格等于契约 §5.1：
 * ```text
 * <Vault>/.shinian/vault.json | control.sqlite | tenant.sqlite
 * <Vault>/.shinian/{attachments,cache,backups,locks}/ (+ locks/vault.lock)
 * <Vault>/exports/
 * ```
 */
export function vaultPathsFor(vaultPath: string): VaultPaths {
  const vaultRoot = assertNoLinkChain('Vault 根目录', vaultPath);
  if (path.dirname(vaultRoot) === vaultRoot) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_path_unsafe,
      `Vault 根目录不能是文件系统根（${vaultRoot}）`,
      ['请选择或新建一个独立工作空间目录，而不是整个盘符根目录。'],
    );
  }

  const shinianDir = assertNoLinkChain('Vault .shinian 目录', path.join(vaultRoot, SHINIAN_DIR_NAME));
  const locksDir = assertNoLinkChain('Vault 锁目录', path.join(shinianDir, LOCKS_DIR_NAME));

  return {
    vaultRoot,
    shinianDir,
    vaultJson: assertNoLinkChain('vault.json', path.join(shinianDir, VAULT_JSON_FILE_NAME)),
    controlDb: assertNoLinkChain('control.sqlite', path.join(shinianDir, CONTROL_DB_FILE_NAME)),
    tenantDb: assertNoLinkChain('tenant.sqlite', path.join(shinianDir, TENANT_DB_FILE_NAME)),
    attachmentsDir: assertNoLinkChain('attachments 目录', path.join(shinianDir, ATTACHMENTS_DIR_NAME)),
    cacheDir: assertNoLinkChain('cache 目录', path.join(shinianDir, CACHE_DIR_NAME)),
    backupsDir: assertNoLinkChain('backups 目录', path.join(shinianDir, BACKUPS_DIR_NAME)),
    locksDir,
    lockFile: assertNoLinkChain('vault.lock', path.join(locksDir, LOCK_FILE_NAME)),
    exportsDir: assertNoLinkChain('exports 目录', path.join(vaultRoot, EXPORTS_DIR_NAME)),
  };
}

/**
 * 按 §5.1 创建（幂等）全部目录并返回确定路径。
 *
 * 契约 §5.4 的启动序列里在 `openVault` 之后调用；也用于「目录被用户误删后自愈」。
 */
export async function ensureVaultLayout(info: VaultInfo): Promise<VaultPaths> {
  if (!isPlainObject(info) || typeof info.vaultPath !== 'string') {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, 'ensureVaultLayout 需要合法的 VaultInfo');
  }
  const paths = vaultPathsFor(info.vaultPath);

  mkdirChainSafe('Vault .shinian 目录', paths.shinianDir);
  mkdirChainSafe('attachments 目录', paths.attachmentsDir);
  mkdirChainSafe('cache 目录', paths.cacheDir);
  mkdirChainSafe('backups 目录', paths.backupsDir);
  mkdirChainSafe('locks 目录', paths.locksDir);
  mkdirChainSafe('exports 目录', paths.exportsDir);

  // 防御：若 vault.json 已存在且属于另一个 Vault，说明 info 与实际目录不一致
  if (fs.existsSync(paths.vaultJson)) {
    const doc = readVaultJsonDocument(paths.vaultJson);
    if (doc.vaultId.toLowerCase() !== String(info.vaultId).toLowerCase()) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_corrupt,
        'vault.json 的 vaultId 与传入的 VaultInfo 不一致，拒绝按错误身份继续',
      );
    }
  }

  return vaultPathsFor(info.vaultPath);
}

/* ==========================================================================
 * vault.json 读写与版本语义（§5.3.2）
 * ========================================================================== */

/**
 * 迁移钩子（本轮**只留钩子，不实现迁移**，契约 §5.3.2）。
 *
 * 未来当 `VAULT_FORMAT_VERSION` 提升到 2 时：在这里把 `document` 从 `fromVersion` 逐级补齐到当前版本，
 * 并在迁移前要求 LEad/SHELL 先做升级前停机快照（架构文档 §5.2.4）。
 *
 * 当前实现：由于只存在 formatVersion=1，任何「低于当前版本」的输入要么是损坏文件（`< 1` 已在解析期拒绝），
 * 要么是未来被人为降低的非法文件，因此直接以 `vault_format_unsupported` 拒绝，而不是假装迁移成功。
 */
export async function migrateVaultJson(document: VaultJsonDocument, fromVersion: number): Promise<VaultJsonDocument> {
  throw new VaultError(
    VAULT_ERROR_CODES.vault_format_unsupported,
    `vault.json 的 formatVersion=${fromVersion} 低于当前支持的 ${VAULT_FORMAT_VERSION}，但本版本尚未实现迁移路径`,
    [
      '迁移必须配合「升级前停机快照」（架构文档 §5.2.4）一起实施，本轮不做。',
      `该 Vault 未被修改：${document.vaultId}`,
    ],
  );
}

/**
 * 读取并校验 `<Vault>/.shinian/vault.json`。
 *
 * 只读、不迁移、不写回；任何结构问题都抛 `vault_corrupt`（不做「尽力猜测」的修补）。
 */
export function readVaultJsonDocument(vaultJsonPath: string): VaultJsonDocument {
  let raw: string;
  try {
    raw = fs.readFileSync(vaultJsonPath, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_not_found,
        '目标目录不是拾念 Vault（缺少 .shinian/vault.json）',
        ['请选择一个已有 Vault 的目录，或用「新建 Vault」创建。'],
      );
    }
    throw new VaultError(VAULT_ERROR_CODES.vault_io_error, '读取 vault.json 失败', [], errorCode(err));
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new VaultError(VAULT_ERROR_CODES.vault_corrupt, 'vault.json 不是合法 JSON（文件损坏或被截断）');
  }
  if (!isPlainObject(parsed)) {
    throw new VaultError(VAULT_ERROR_CODES.vault_corrupt, 'vault.json 顶层不是对象');
  }

  const vaultId = parsed.vaultId;
  if (typeof vaultId !== 'string' || !isUuidLike(vaultId)) {
    throw new VaultError(VAULT_ERROR_CODES.vault_corrupt, 'vault.json 的 vaultId 缺失或不是合法 UUID');
  }
  const formatVersion = parsed.formatVersion;
  if (typeof formatVersion !== 'number' || !Number.isInteger(formatVersion) || formatVersion < 1) {
    throw new VaultError(VAULT_ERROR_CODES.vault_corrupt, 'vault.json 的 formatVersion 缺失或不是 ≥1 的整数');
  }
  const schemaVersion = parsed.schemaVersion;
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) {
    throw new VaultError(VAULT_ERROR_CODES.vault_corrupt, 'vault.json 的 schemaVersion 缺失或不是 ≥1 的整数');
  }
  const fingerprint = parsed.masterKeyFingerprint;
  if (typeof fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(fingerprint)) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_corrupt,
      'vault.json 的 masterKeyFingerprint 缺失或形状非法（应为 mk1: + 64 位小写 hex）',
    );
  }
  const createdAt = parsed.createdAt;
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
    throw new VaultError(VAULT_ERROR_CODES.vault_corrupt, 'vault.json 的 createdAt 缺失或不是可解析的 ISO8601 时间');
  }
  const label = typeof parsed.label === 'string' && parsed.label.length > 0 && parsed.label.length <= 120
    ? parsed.label
    : undefined;
  const updatedAt = typeof parsed.updatedAt === 'string' && !Number.isNaN(Date.parse(parsed.updatedAt))
    ? parsed.updatedAt
    : createdAt;

  return {
    vaultId,
    formatVersion,
    schemaVersion,
    masterKeyFingerprint: fingerprint,
    ...(label === undefined ? {} : { label }),
    createdAt,
    updatedAt,
    isSyncFolder: parsed.isSyncFolder === true,
    writtenBy: 'shinian-desktop',
  };
}

/**
 * 写入 `vault.json`（临时文件 + rename 原子写；UTF-8；`\n` 结尾；POSIX 0600）。
 *
 * **字段白名单**只来自 `VaultJsonDocument`：绝不写主密钥、令牌、正文或任何运行期秘密。
 */
function writeVaultJsonDocument(vaultJsonPath: string, document: VaultJsonDocument): void {
  writeJsonAtomicSync(vaultJsonPath, document, PRIVATE_FILE_MODE);
}

/* ==========================================================================
 * createVault / openVault
 * ========================================================================== */

/**
 * 新建 Vault（契约 §5.2）。
 *
 * 顺序：校验路径链 → 拒绝覆盖既有 Vault → 建目录 → 生成 32B 主密钥（仅内存）→
 * 信封加密落到 `<keyStoreDir>/<vaultId>.key.enc` → 写 `vault.json`（只含指纹，不含密钥）→ 返回 `VaultInfo`。
 *
 * 失败语义：主密钥 Buffer 必在 `finally` 中清零；若密钥已落盘而 `vault.json` 写入失败，
 * 会留下一个无 Vault 引用的孤立密钥信封（无害，记录诊断）。
 */
export async function createVault(
  vaultPath: string,
  opts: { label?: string; keyStoreDir: string },
): Promise<VaultInfo> {
  if (!isPlainObject(opts) || typeof opts.keyStoreDir !== 'string') {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, 'createVault 需要显式的 keyStoreDir（主密钥绝不能存进 Vault 目录）');
  }
  const paths = vaultPathsFor(vaultPath);
  const keyStoreDir = assertNoLinkChain('密钥托管目录', opts.keyStoreDir);

  // 主密钥必须留在 OS userData 的 keystore 里：不允许落在（可能被同步的）Vault 目录内
  if (isInsidePath(paths.vaultRoot, keyStoreDir)) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_path_unsafe,
      '密钥托管目录不能位于 Vault 目录内部',
      ['第 [7] 层密钥必须独立于 Vault（架构文档 §6），否则会随 Vault 一起被同步/打包。'],
    );
  }

  if (fs.existsSync(paths.vaultJson)) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_already_exists,
      '目标目录已经是拾念 Vault（已存在 .shinian/vault.json），拒绝覆盖',
      ['如需打开既有 Vault，请使用 openVault。'],
    );
  }

  // DESKTOP-BOOT-001 F-07：`.shinian` 里已有数据库但缺 `vault.json` 时，**禁止铸造新主密钥**。
  // 场景：vault.json 被误删、备份/恢复不完整、或用户手工清过目录。
  // 此时若放行「新建」，会生成一把与旧库无关的新密钥并用它打开旧库 →
  // 旧库中的密文列（模型 API Key、GitHub Token 等）将**永久不可解**，且 vaultId 身份分叉。
  // 该情形只能由人确认处置，不得由程序自动判定为「全新工作空间」。
  const orphanDb = [paths.controlDb, paths.tenantDb].filter((file) => fs.existsSync(file));
  if (orphanDb.length > 0) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_already_exists,
      '该目录的 .shinian 下已存在数据库文件，但缺少 vault.json：拒绝按「新建工作空间」处理',
      [
        ...orphanDb.map((file) => `已存在数据库：${file}`),
        '若强行新建，会用一把新主密钥打开旧库，导致旧库中的密文（API Key / GitHub Token 等）永久不可解。',
        '请先人工确认：恢复 vault.json 与 keystore 中的对应密钥，或显式把该目录移走后重新创建。',
      ],
    );
  }

  const label = typeof opts.label === 'string' && opts.label.trim().length > 0
    ? opts.label.trim().slice(0, 120)
    : undefined;
  const sync = detectSyncFolder(paths.vaultRoot);
  const vaultId = randomUUID();
  const now = new Date().toISOString();

  let key: Buffer | null = null;
  let fingerprint: string;
  let backend: 'safeStorage' | 'passphrase';
  try {
    key = generateMasterKey();
    fingerprint = computeFingerprint(key);
    const saved = await saveVaultMasterKey(vaultId, keyStoreDir, key);
    backend = saved.backend;
  } finally {
    if (key !== null) key.fill(0);
  }

  const document: VaultJsonDocument = {
    vaultId,
    formatVersion: VAULT_FORMAT_VERSION,
    schemaVersion: VAULT_SCHEMA_VERSION,
    masterKeyFingerprint: fingerprint,
    ...(label === undefined ? {} : { label }),
    createdAt: now,
    updatedAt: now,
    isSyncFolder: sync.detected,
    writtenBy: 'shinian-desktop',
  };

  try {
    mkdirChainSafe('Vault .shinian 目录', paths.shinianDir);
    mkdirChainSafe('attachments 目录', paths.attachmentsDir);
    mkdirChainSafe('cache 目录', paths.cacheDir);
    mkdirChainSafe('backups 目录', paths.backupsDir);
    mkdirChainSafe('locks 目录', paths.locksDir);
    mkdirChainSafe('exports 目录', paths.exportsDir);
    writeVaultJsonDocument(paths.vaultJson, document);
  } catch (err) {
    lastVaultDiagnostic = `创建 Vault 目录/写入 vault.json 失败，已保留孤立密钥信封（无害，可手动清理）：${errorCode(err) ?? 'unknown'}`;
    throw err;
  }

  lastVaultDiagnostic = sync.detected
    ? `Vault 位于疑似同步盘目录（${sync.kind ?? 'unknown'}）；多端同时写活跃 SQLite 会导致数据库损坏`
    : `Vault 创建完成，密钥信封后端：${backend}`;

  return toVaultInfo(document, paths.vaultRoot, sync);
}

/** 打开与启动前恢复共用的只读检查。此时未校验本机密钥，不能凭该结果启动 Core。 */
export async function inspectVaultForOpen(vaultPath: string, opts: { keyStoreDir: string }) {
  if (!isPlainObject(opts) || typeof opts.keyStoreDir !== 'string') {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, 'openVault 需要显式的 keyStoreDir');
  }
  const paths = vaultPathsFor(vaultPath);
  const keyStoreDir = assertNoLinkChain('密钥托管目录', opts.keyStoreDir);

  // 密钥信封不可随 Vault 一起同步或打包。
  if (isInsidePath(paths.vaultRoot, keyStoreDir)) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_path_unsafe,
      '密钥托管目录不能位于 Vault 目录内部',
      ['第 [7] 层密钥必须独立于 Vault（架构文档 §6），否则会随 Vault 一起被同步/打包。'],
    );
  }

  let document = readVaultJsonDocument(paths.vaultJson);

  if (document.formatVersion > VAULT_FORMAT_VERSION) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_format_unsupported,
      `该 Vault 由更新版本的拾念写入（formatVersion=${document.formatVersion}，本应用最高支持 ${VAULT_FORMAT_VERSION}），请升级拾念桌面版后再打开`,
      ['旧版本软件打开新版本 Vault 会静默损坏数据，已拒绝打开。'],
    );
  }
  if (document.formatVersion < VAULT_FORMAT_VERSION) {
    document = await migrateVaultJson(document, document.formatVersion);
  }
  // DESKTOP-BOOT-001 §07：**版本未知 / 需要迁移的 Vault 一律拒绝打开**（fail closed）。
  // 原实现只在 `schemaVersion` 更高时写一条诊断字符串然后继续打开 —— 那会让「更新版本
  // 写过的新库」被旧应用直接读写（静默损坏），也让「需要迁移的旧库」在无停机快照的情况下
  // 被 CORE 自动迁移。`migrationGate.ts` 目前零调用，因此在接线前这里只放行
  // 「恰好等于本应用记录版本」的 Vault。
  if (document.schemaVersion !== VAULT_SCHEMA_VERSION) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_format_unsupported,
      `该 Vault 的数据库 schemaVersion=${document.schemaVersion}，本应用只支持 ${VAULT_SCHEMA_VERSION}`
        + '（迁移门禁 migrationGate 尚未接线，无法安全升级），已拒绝打开',
      [
        document.schemaVersion > VAULT_SCHEMA_VERSION
          ? '该 Vault 由更新版本的拾念写入：旧应用打开它可能静默损坏数据。'
          : '该 Vault 需要数据库迁移：当前版本不提供「无停机快照」的自动迁移路径。',
        '本轮只允许打开新建的合成工作空间；正式升级路径需 migrationGate 接线并实测后开放。',
      ],
    );
  }

  return { paths, keyStoreDir, document };
}

/** 打开既有 Vault 并验证主密钥指纹。由调用方另行加锁。 */
export async function openVault(vaultPath: string, opts: { keyStoreDir: string }): Promise<VaultInfo> {
  const { paths, keyStoreDir, document } = await inspectVaultForOpen(vaultPath, opts);
  const key = await loadVaultMasterKey(document.vaultId, keyStoreDir);
  try {
    const fingerprint = computeFingerprint(key);
    if (fingerprint !== document.masterKeyFingerprint) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_fingerprint_mismatch,
        '主密钥与 Vault 记录的指纹不一致，已拒绝打开',
        ['通常是密钥文件被替换、跨机拷贝未导入密钥，或 keystore 目录指向了另一台机器的密钥。'],
      );
    }
  } finally {
    key.fill(0);
  }

  const sync = detectSyncFolder(paths.vaultRoot);
  return toVaultInfo(document, paths.vaultRoot, sync);
}

function toVaultInfo(
  document: VaultJsonDocument,
  vaultRoot: string,
  sync: SyncFolderDetection,
): VaultInfo {
  return {
    vaultId: document.vaultId,
    vaultPath: vaultRoot,
    formatVersion: document.formatVersion,
    schemaVersion: document.schemaVersion,
    masterKeyFingerprint: document.masterKeyFingerprint,
    ...(document.label === undefined ? {} : { label: document.label }),
    createdAt: document.createdAt,
    isSyncFolder: sync.detected || document.isSyncFolder,
    ...(sync.kind === undefined ? {} : { syncFolderKind: sync.kind }),
  };
}

/* ==========================================================================
 * 排他锁（§5.3.3 · DESKTOP-BOOT-003C FIX-C01 / FIX-C02 重写）
 * ==========================================================================
 *
 * 本节的**唯一授权模型**：锁是一份「写入授权」，其所有权由不可预测的 `lockOwnerId` 判定。
 *
 * FIX-C02（唯一写入者所有权）
 *  - 取锁发生在**任何业务数据库打开 / 初始化 / 迁移之前**（SHELL 的 `activateResolvedVault`）；
 *  - 锁记录关联 `lockOwnerId` + `vaultId` + `mainInstanceId` + `generation`
 *    + `coreInstanceId` / `corePid`（fork 尚未返回时为 `null`，返回后由 `updateCoreBinding()` 补写）；
 *  - 心跳、释放、Vault 切换、异常清理**全部**按 `lockOwnerId` 比对，**绝不**按 PID；
 *  - `mainPid` / 心跳时间 / `hostname` 只用于诊断与人读文案，**不构成**任何退出证明。
 *
 * FIX-C01（关闭不安全的自动锁回收）
 *  - 已存在的锁**一律阻断**：同 PID、心跳静默、固定等待、`kill()` 成功、Core 端口不可访问、
 *    锁文件不可解析 —— 全都不构成回收依据；
 *  - 旧格式锁、未知所有者锁、不可解析锁 → `vault_lock_owner_unknown`，保持阻断；
 *  - 本文件**不再包含任何删除他人锁的代码路径**（原 `removeStaleLock()` 已整体删除）；
 *  - 不提供一键强制解锁；没有可靠恢复证据时，明确告知「当前版本不支持自动恢复该工作空间」。
 *
 * 安全范围：所有遵守拾念协议的**受管写入者**。本层不宣称能阻止任意外部程序直接写数据库。
 */

/** 进程内已持有锁的登记项（`lockOwnerId` 是唯一身份，不是 PID）。 */
interface ActiveLockEntry {
  readonly lockOwnerId: string;
  readonly handle: VaultLockHandle;
}

const activeLocks = new Map<string, ActiveLockEntry>();

/** 索引：`vaultId`（小写）→ 本进程持有锁的注册键（规范化锁路径）。 */
const activeLockVaultIds = new Map<string, string>();

/**
 * 锁文件读取结果。
 *
 * 保留 `raw` 原文供无竞态原子回收做二次内容校验（确保不会误删刚被其他活进程新建的锁）。
 */
type LockReadResult =
  | { state: 'missing' }
  | { state: 'unreadable'; reason: string }
  | { state: 'unparsable'; ageMs: number; raw: string }
  /** 可解析成 JSON，但不是当前格式（`lockFormatVersion !== 2` 或缺 `lockOwnerId` 等）。 */
  | {
      state: 'legacy';
      ageMs: number;
      detail: string;
      raw: string;
      legacyPid: number | null;
      legacyHostname: string | null;
      legacyHeartbeatAt: string | null;
    }
  | {
      state: 'ok';
      document: VaultLockDocument;
      ageMs: number;
      ownerState: VaultLockOwnerState;
      raw: string;
    };

/** 生成本版本使用的不可预测所有者标识（192 bit 随机）。 */
function newLockOwnerId(): string {
  return randomBytes(24).toString('hex');
}

/** 把持有者信息压成一行**诊断**文案。 */
function describeHolderForDiagnostics(document: VaultLockDocument): string {
  const core = document.corePid === null
    ? `coreInstanceId=${document.coreInstanceId ?? 'null'}`
    : `corePid=${String(document.corePid)} coreInstanceId=${document.coreInstanceId ?? 'null'}`;
  return `mainPid=${String(document.mainPid)}、generation=${String(document.generation)}、${core}、`
    + `createdAt=${document.createdAt}、heartbeatAt=${document.heartbeatAt}、lockOwnerId=${document.lockOwnerId.slice(0, 8)}…`;
}

/** 活跃锁阻断提示（真正被另一活进程/另一设备占用时展示）。 */
const ACTIVE_LOCK_BLOCK_HINT =
  '若另一窗口已完全关闭但仍遇到此提示，请确认任务管理器中没有残留的拾念 / shinian-core 进程；'
  + '对本机已退出的旧进程残留锁，软件在下次启动时会自动安全清理，无需手动删除文件。';

interface StaleReclaimDecision {
  readonly reclaimable: boolean;
  readonly reason: string;
  readonly expectedRaw?: string;
}

/**
 * 判定已存在的锁文件是否属于「可安全自动回收的失效陈旧锁」。
 *
 * 仅以下场景放行回收（绝不抢占活跃写入者或他机锁）：
 *  1. 崩溃/断电遗留的损坏锁（`unparsable`）；
 *  2. 本机旧格式（v1）遗留锁，且旧进程已退出或心跳已超期；
 *  3. 本机 v2 锁且 `vaultId` 匹配：
 *     - 旧 `mainPid` 与 `corePid` 均已不存在（已彻底退出），或
 *     - `mainPid !== process.pid`、`corePid` 不存活且心跳已停止超过 `LOCK_STALE_HEARTBEAT_MS`（重启 PID 复用 / 僵死）。
 */
function decideStaleLockReclaim(
  existing: LockReadResult,
  info: VaultInfo,
  nowMs: number = Date.now(),
): StaleReclaimDecision {
  if (existing.state === 'missing' || existing.state === 'unreadable') {
    return { reclaimable: false, reason: '锁不存在或不可读取' };
  }

  if (existing.state === 'unparsable') {
    return {
      reclaimable: true,
      reason: '检测到损坏的残留锁文件（疑似上次异常退出或断电），自动清理并重新加锁',
      expectedRaw: existing.raw,
    };
  }

  const localHostname = safeHostname();

  if (existing.state === 'legacy') {
    if (existing.legacyHostname !== null && existing.legacyHostname.length > 0 && existing.legacyHostname !== localHostname) {
      return { reclaimable: false, reason: `旧格式锁属于另一台主机（${existing.legacyHostname}），不自动回收` };
    }
    const legacyAlive = existing.legacyPid !== null && isProcessAliveForDiagnosticsOnly(existing.legacyPid);
    const hbMs = existing.legacyHeartbeatAt !== null ? Date.parse(existing.legacyHeartbeatAt) : Number.NaN;
    const hbExpired = !Number.isFinite(hbMs) || (nowMs - hbMs) >= LOCK_STALE_HEARTBEAT_MS;
    if (!legacyAlive || hbExpired) {
      return {
        reclaimable: true,
        reason: !legacyAlive
          ? '检测到旧版本已退出进程的残留锁文件，自动升级并重新加锁'
          : '检测到旧版本超期失效锁文件，自动升级并重新加锁',
        expectedRaw: existing.raw,
      };
    }
    return { reclaimable: false, reason: '旧格式锁仍关联存活的本机进程且心跳未过期' };
  }

  const holder = existing.document;
  if (holder.vaultId.length > 0 && holder.vaultId.toLowerCase() !== info.vaultId.toLowerCase()) {
    return { reclaimable: false, reason: '锁归属于另一个 Vault，禁止回收' };
  }
  if (holder.hostname.length > 0 && holder.hostname !== localHostname) {
    return { reclaimable: false, reason: `锁由另一台主机（${holder.hostname}）持有，禁止跨机回收` };
  }

  const mainAlive = isProcessAliveForDiagnosticsOnly(holder.mainPid);
  const coreAlive = holder.corePid !== null && isProcessAliveForDiagnosticsOnly(holder.corePid);
  if (!mainAlive && !coreAlive) {
    return {
      reclaimable: true,
      reason: `检测到本机已退出实例的残留锁（mainPid=${String(holder.mainPid)}），自动安全清理并重新加锁`,
      expectedRaw: existing.raw,
    };
  }

  /**
   * ARCH-001C：**删除了「心跳静默即可回收」这条分支**。
   *
   * 旧实现在这里判断 `mainPid !== 自己 && !coreAlive && 心跳超 45s` → 回收。
   * 但「心跳静默」根本不能证明写入者已停止：
   *  `desktop/main.ts` 的停机维护会先停 Core（coreAlive=false），
   *  然后在主进程里执行**完全同步**的备份/恢复（readSync/writeSync 循环），
   *  事件循环被占满 → 10s 心跳定时器根本不执行 → 45s 后另一个实例判定「可回收」，
   *  于是两个 Core 同时写同一个 SQLite。
   *
   * 现在：只要 `mainPid` 仍然存活，就一律不回收（fail-closed）。
   * PID 复用导致「看起来还活着」时，代价是**阻断并提示用户**，
   * 而不是冒双写入者的风险 —— 前者可恢复，后者会静默损坏数据。
   * 「进程确实已退出」的情形仍由上面 `!mainAlive && !coreAlive` 分支自动回收。
   */
  const hbMs = Date.parse(holder.heartbeatAt);
  const hbExpired = Number.isFinite(hbMs) && (nowMs - hbMs) >= LOCK_STALE_HEARTBEAT_MS;
  if (holder.mainPid !== process.pid && !coreAlive && hbExpired) {
    return {
      reclaimable: false,
      reason:
        `该锁的主进程（PID ${String(holder.mainPid)}）在本机仍然存活，只是心跳已静默 `
        + `${Math.round((nowMs - hbMs) / 1000)} 秒。心跳静默不能证明写入者已停止`
        + '（例如对方正在执行同步 I/O 密集的停机维护），因此拒绝自动回收。'
        + '请先退出那个拾念实例；若确认它是残留进程，可手动结束后再打开。',
    };
  }

  return { reclaimable: false, reason: '本机仍有存活实例持有该工作空间锁' };
}

/**
 * 无竞态原子回收失效锁文件：
 *  1. 使用 `${lockFile}.reclaim` 排他协同锁保证同一时刻只有一个进程在清理；
 *  2. 拿到协同锁后再次读取 `lockFile` 原文，必须与判定为失效的 `expectedRaw` 完全一致才删除，
 *     杜绝误删另一进程刚新建的有效锁。
 */
function reclaimStaleLockSafely(lockFile: string, expectedRaw: string): boolean {
  const reclaimFile = `${lockFile}.reclaim`;
  let acquiredReclaim = false;

  for (let i = 0; i < 2 && !acquiredReclaim; i += 1) {
    try {
      const fd = fs.openSync(reclaimFile, 'wx', PRIVATE_FILE_MODE);
      try {
        fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      acquiredReclaim = true;
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') return false;
      try {
        const stat = fs.statSync(reclaimFile);
        if (Date.now() - stat.mtimeMs >= LOCK_RECLAIM_STALE_MS) {
          fs.unlinkSync(reclaimFile);
          continue;
        }
      } catch {
        // 协同锁刚被释放，下一轮重试
        continue;
      }
      return false;
    }
  }

  if (!acquiredReclaim) return false;

  try {
    let currentRaw: string;
    try {
      currentRaw = fs.readFileSync(lockFile, 'utf8');
    } catch (err) {
      return errorCode(err) === 'ENOENT';
    }
    if (currentRaw !== expectedRaw) {
      // 在清理前锁文件内容已发生变化（被其它活进程接管或更新），绝不删除
      return false;
    }
    try {
      fs.unlinkSync(lockFile);
      return true;
    } catch (err) {
      return errorCode(err) === 'ENOENT';
    }
  } finally {
    try {
      fs.unlinkSync(reclaimFile);
    } catch {
      /* ignore */
    }
  }
}

/**
 * 按当前锁文件内容构造「阻断」错误（**只读**：本函数不删除、不改写任何文件）。
 */
function blockedLockError(lockFile: string, info: VaultInfo, read: LockReadResult): VaultError {
  if (read.state === 'missing') {
    return new VaultError(
      VAULT_ERROR_CODES.vault_locked,
      'vault.lock 在检查期间消失（并发释放），本次取锁未成功，请重试',
      [`锁文件：${lockFile}`],
    );
  }
  if (read.state === 'unreadable') {
    return new VaultError(
      VAULT_ERROR_CODES.vault_locked,
      'vault.lock 存在但无法读取，无法确认持有者，已拒绝打开（避免双写）',
      [
        `锁文件：${lockFile}`,
        `读取失败原因：${read.reason}`,
        '请检查该文件权限/占用（网络盘、OneDrive 等同步目录尤其常见）。',
        ACTIVE_LOCK_BLOCK_HINT,
      ],
    );
  }
  if (read.state === 'unparsable') {
    return new VaultError(
      VAULT_ERROR_CODES.vault_lock_owner_unknown,
      'vault.lock 存在但内容不可解析，且未能安全清理，已拒绝打开',
      [
        `锁文件：${lockFile}`,
        `文件年龄（诊断）：${read.ageMs}ms`,
        ACTIVE_LOCK_BLOCK_HINT,
      ],
    );
  }
  if (read.state === 'legacy') {
    return new VaultError(
      VAULT_ERROR_CODES.vault_lock_owner_unknown,
      'vault.lock 为旧格式锁且关联活跃进程/他机，已拒绝打开',
      [
        `锁文件：${lockFile}`,
        `判定依据：${read.detail}`,
        `文件年龄（诊断）：${read.ageMs}ms`,
        ACTIVE_LOCK_BLOCK_HINT,
      ],
    );
  }
  const holder = read.document;
  if (holder.vaultId.length > 0 && holder.vaultId.toLowerCase() !== info.vaultId.toLowerCase()) {
    return new VaultError(
      VAULT_ERROR_CODES.vault_locked,
      `该目录的 vault.lock 属于另一个 Vault（锁内 vaultId=${holder.vaultId}，当前 vaultId=${info.vaultId}），拒绝打开`,
      [
        `锁文件：${lockFile}`,
        '可能目录被替换、vault.json 与锁不同源，或从别的工作空间整体拷贝而来。',
        '未删除该锁；请确认工作空间的真实归属后再处理（不要用「删除锁」来绕过这条判定）。',
      ],
    );
  }
  const localHostname = safeHostname();
  if (holder.hostname.length > 0 && holder.hostname !== localHostname) {
    return new VaultError(
      VAULT_ERROR_CODES.vault_locked,
      `该 Vault 的 vault.lock 由另一台主机（${holder.hostname}）持有，拒绝打开且不回收该锁`,
      [
        `锁文件：${lockFile}`,
        `本机主机名：${localHostname}；锁内主机名：${holder.hostname}`,
        `持有者：${describeHolderForDiagnostics(holder)}`,
        '注意：多台设备同时写同一个活跃 SQLite 会损坏数据库。',
        ACTIVE_LOCK_BLOCK_HINT,
      ],
    );
  }
  return new VaultError(
    VAULT_ERROR_CODES.vault_locked,
    'Vault 已被另一个存活的拾念实例持有，拒绝打开（避免双写）',
    [
      `锁文件：${lockFile}`,
      `持有者：${describeHolderForDiagnostics(holder)}`,
      '请先关闭另一个正在运行的拾念窗口后重试。',
      ACTIVE_LOCK_BLOCK_HINT,
    ],
  );
}

/**
 * 创建排他锁（`wx`）+ 所有者绑定的心跳 + 幂等释放（契约 §5.3.3，FIX-C01/C02 重写）。
 *
 * - 创建用 `fs.openSync(lockFile, 'wx', 0o600)`：并发创建只有一个能成功；
 * - **已存在即阻断**：按 `blockedLockError()` 分类后抛错，不做任何删除/改写；
 * - 心跳：`setInterval` 每 `HEARTBEAT_INTERVAL_MS` **先复核 `lockOwnerId` 再**就地刷新；
 *   复核不一致 ⇒ 立即停止心跳、不再写入（绝不覆盖新所有者的锁）；
 * - 释放：按 `lockOwnerId` 复核后才删除，返回 `{ released, ownerMatched, detail }`。
 */
export async function acquireVaultLock(
  info: VaultInfo,
  identity?: VaultLockOwnerIdentity,
): Promise<VaultLockHandle> {
  if (!isPlainObject(info) || typeof info.vaultPath !== 'string' || typeof info.vaultId !== 'string') {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, 'acquireVaultLock 需要合法的 VaultInfo');
  }
  const paths = vaultPathsFor(info.vaultPath);
  mkdirChainSafe('Vault 锁目录', paths.locksDir);

  const registryKey = normalizeForCompare(paths.lockFile);
  if (activeLocks.has(registryKey)) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_locked,
      '本进程已持有该 Vault 的排他锁（重复获取被拒绝）',
      [`锁文件：${paths.lockFile}`],
    );
  }

  // 写入授权身份（FIX-C02）：`lockOwnerId` 不可预测；`mainInstanceId`/`generation` 由图上层持久化提供。
  const lockOwnerId = typeof identity?.lockOwnerId === 'string' && identity.lockOwnerId.trim().length > 0
      ? identity.lockOwnerId.trim()
      : newLockOwnerId();
  const mainInstanceId = typeof identity?.mainInstanceId === 'string' && identity.mainInstanceId.trim().length > 0
      ? identity.mainInstanceId.trim()
      : `main-${randomUUID()}`;
  const generation = typeof identity?.generation === 'number' && Number.isInteger(identity.generation)
      && identity.generation >= 0
    ? identity.generation
    : 0;
  const coreInstanceId = typeof identity?.coreInstanceId === 'string' && identity.coreInstanceId.length > 0
    ? identity.coreInstanceId
    : null;
  const corePid = typeof identity?.corePid === 'number' && Number.isInteger(identity.corePid) && identity.corePid > 0
    ? identity.corePid
    : null;

  let document: VaultLockDocument = buildLockDocument({
    vaultId: info.vaultId,
    lockOwnerId,
    mainInstanceId,
    generation,
    coreInstanceId,
    corePid,
    heartbeatAt: new Date().toISOString(),
    createdAt: new Date().toISOString(),
  });

  let acquired = false;
  for (let attempt = 1; attempt <= LOCK_ACQUIRE_MAX_ATTEMPTS && !acquired; attempt += 1) {
    try {
      const fd = fs.openSync(paths.lockFile, 'wx', PRIVATE_FILE_MODE);
      try {
        fs.writeFileSync(fd, `${JSON.stringify(document, null, 2)}\n`, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') {
        throw new VaultError(VAULT_ERROR_CODES.vault_io_error, '创建 vault.lock 失败', [], errorCode(err));
      }
      let existing = readLockDocument(paths.lockFile, lockOwnerId);
      if (existing.state === 'missing' && attempt < LOCK_ACQUIRE_MAX_ATTEMPTS) {
        lastVaultDiagnostic = '锁文件在检查期间消失（并发释放），正在重试获取';
        continue;
      }

      // 刚创建的锁文件可能处于极短暂的写入瞬间：若内容不可解析且文件很新，短暂等待后二次复核，
      // 确认仍不可解析且内容未变化，才判定为崩溃/断电损坏残留。
      if (existing.state === 'unparsable' && existing.ageMs < 500) {
        const snapshotRaw = existing.raw;
        await delay(LOCK_CORRUPT_CONFIRM_MS);
        const rechecked = readLockDocument(paths.lockFile, lockOwnerId);
        if (rechecked.state === 'missing' && attempt < LOCK_ACQUIRE_MAX_ATTEMPTS) {
          lastVaultDiagnostic = '锁文件在复核期间已释放，正在重试获取';
          continue;
        }
        if (rechecked.state !== 'unparsable' || rechecked.raw !== snapshotRaw) {
          existing = rechecked;
        }
      }

      // 安全自动回收本机已退出/超期失效/损坏/旧版本遗留锁，避免软件崩溃或强制退出后目录被永久锁死。
      const decision = decideStaleLockReclaim(existing, info);
      if (decision.reclaimable && decision.expectedRaw !== undefined && attempt < LOCK_ACQUIRE_MAX_ATTEMPTS) {
        const reclaimed = reclaimStaleLockSafely(paths.lockFile, decision.expectedRaw);
        if (reclaimed) {
          lastVaultDiagnostic = decision.reason;
          continue;
        }
      }

      throw blockedLockError(paths.lockFile, info, existing);
    }
  }

  if (!acquired) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_locked,
      `多次尝试后仍未取得排他锁（${LOCK_ACQUIRE_MAX_ATTEMPTS} 次）`,
      [`锁文件：${paths.lockFile}`],
    );
  }

  let releasedResult: VaultLockReleaseResult | null = null;
  let heartbeatActive = true;
  let timer: ReturnType<typeof setInterval> | null = null;

  /** 复核「锁现在仍属于本所有者」（读不出/不可解析/旧格式一律视为不属于）。 */
  const stillOwner = (): { ok: boolean; detail: string } => {
    const current = readLockDocument(paths.lockFile, lockOwnerId);
    if (current.state === 'missing') return { ok: false, detail: '锁文件已不存在' };
    if (current.state === 'ok' && current.ownerState === 'ours') return { ok: true, detail: 'ok' };
    if (current.state === 'ok') return { ok: false, detail: '锁已被其他所有者接管' };
    return { ok: false, detail: `锁文件当前状态不可判定（${current.state}）` };
  };

  /**
   * ARCH-001C：运行期失锁必须**向上通报**，不能只写一条诊断字符串。
   *
   * 触发时机：初始化完成之后（`ownershipConfirmed` 为 true）复核失败。
   * 取锁阶段的失败不走这里——那时应该直接抛错给调用方。
   */
  let ownershipConfirmed = false;
  let ownershipLostNotified = false;
  const ownershipLostListeners: Array<(detail: string) => void> = [];

  const notifyOwnershipLost = (detail: string): void => {
    if (ownershipLostNotified) return;
    ownershipLostNotified = true;
    for (const listener of ownershipLostListeners) {
      try {
        listener(detail);
      } catch {
        // 监听者自身的异常不得影响锁状态机
      }
    }
  };

  const stopHeartbeat = (detail: string): void => {
    if (!heartbeatActive) return;
    heartbeatActive = false;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    lastVaultDiagnostic = `vault.lock 心跳已停止：${detail}`;
    if (ownershipConfirmed) notifyOwnershipLost(detail);
  };

  /** 心跳：**先复核所有权再写**（FIX-C02：心跳必须关联同一个锁所有者）。 */
  timer = setInterval(() => {
    if (!heartbeatActive) return;
    const owned = stillOwner();
    if (!owned.ok) {
      stopHeartbeat(owned.detail);
      return;
    }
    try {
      document = { ...document, heartbeatAt: new Date().toISOString() };
      // 心跳就地覆盖（不用 rename）：保持锁文件身份稳定，避免读者短暂看到文件不存在。
      fs.writeFileSync(paths.lockFile, `${JSON.stringify(document, null, 2)}\n`, {
        encoding: 'utf8',
        mode: PRIVATE_FILE_MODE,
      });
    } catch (err) {
      lastVaultDiagnostic = `vault.lock 心跳写入失败（${errorCode(err) ?? 'unknown'}）`;
    }
  }, HEARTBEAT_INTERVAL_MS);
  if (timer !== null && typeof timer.unref === 'function') timer.unref();

  const handle: VaultLockHandle = {
    lockOwnerId,
    lockFile: paths.lockFile,
    onOwnershipLost(listener: (detail: string) => void): void {
      if (typeof listener !== 'function') return;
      ownershipLostListeners.push(listener);
      // 已经发生过的丢失：立刻补发一次，避免监听者注册太晚而永远收不到。
      if (ownershipLostNotified) {
        try {
          listener(lastVaultDiagnostic ?? 'ownership-lost');
        } catch {
          /* ignore */
        }
      }
    },
    updateCoreBinding(binding: {
      readonly coreInstanceId: string | null;
      readonly corePid: number | null;
    }): void {
      const owned = stillOwner();
      if (!owned.ok) {
        stopHeartbeat(`绑定 Core 身份前复核失败：${owned.detail}`);
        return;
      }
      const nextCoreInstanceId = typeof binding.coreInstanceId === 'string' && binding.coreInstanceId.length > 0
        ? binding.coreInstanceId
        : null;
      const nextCorePid = typeof binding.corePid === 'number' && Number.isInteger(binding.corePid) && binding.corePid > 0
        ? binding.corePid
        : null;
      document = { ...document, coreInstanceId: nextCoreInstanceId, corePid: nextCorePid };
      try {
        fs.writeFileSync(paths.lockFile, `${JSON.stringify(document, null, 2)}\n`, {
          encoding: 'utf8',
          mode: PRIVATE_FILE_MODE,
        });
        lastVaultDiagnostic = `vault.lock 已补写 Core 身份（corePid=${nextCorePid === null ? 'null' : String(nextCorePid)}）`;
      } catch (err) {
        lastVaultDiagnostic = `vault.lock 补写 Core 身份失败（${errorCode(err) ?? 'unknown'}）`;
      }
    },
    isHeartbeatActive(): boolean {
      return heartbeatActive;
    },
    async release(): Promise<VaultLockReleaseResult> {
      if (releasedResult !== null) return releasedResult;
      heartbeatActive = false;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      activeLocks.delete(registryKey);
      activeLockVaultIds.delete(info.vaultId.toLowerCase());

      const current = readLockDocument(paths.lockFile, lockOwnerId);
      if (current.state === 'missing') {
        releasedResult = {
          released: true,
          ownerMatched: true,
          detail: '锁文件在释放前已不存在（并发释放），未删除任何文件',
        };
        return releasedResult;
      }
      if (current.state !== 'ok') {
        releasedResult = {
          released: false,
          ownerMatched: false,
          detail: `释放前复核失败（${current.state}），未删除锁文件（fail closed）`,
        };
        lastVaultDiagnostic = releasedResult.detail;
        return releasedResult;
      }
      if (current.ownerState !== 'ours') {
        releasedResult = {
          released: false,
          ownerMatched: false,
          detail: '释放前复核发现锁已不属于本所有者（可能已被接管），未删除（避免误删活锁）',
        };
        lastVaultDiagnostic = releasedResult.detail;
        return releasedResult;
      }
      try {
        fs.unlinkSync(paths.lockFile);
        releasedResult = { released: true, ownerMatched: true, detail: '已按 lockOwnerId 复核后删除 vault.lock' };
      } catch (err) {
        if (errorCode(err) === 'ENOENT') {
          releasedResult = { released: true, ownerMatched: true, detail: '锁文件已不存在（ENOENT），视为已释放' };
        } else {
          releasedResult = {
            released: false,
            ownerMatched: true,
            detail: `删除 vault.lock 失败（${errorCode(err) ?? 'unknown'}）`,
          };
          lastVaultDiagnostic = releasedResult.detail;
        }
      }
      return releasedResult;
    },
  };

  activeLocks.set(registryKey, { lockOwnerId, handle });
  activeLockVaultIds.set(info.vaultId.toLowerCase(), registryKey);
  lastVaultDiagnostic = `已取得排他锁（lockOwnerId=${lockOwnerId.slice(0, 8)}…，generation=${String(generation)}，`
    + `心跳间隔 ${HEARTBEAT_INTERVAL_MS}ms）`;
  // 取锁成功（含心跳已启动）之后才算「所有权已确认」——
  // 此后任何复核失败都属于**运行期失锁**，必须向上通报。
  ownershipConfirmed = true;
  return handle;
}

/** 构造锁文档（集中字段，避免各分支漏字段）。 */
function buildLockDocument(input: {
  readonly vaultId: string;
  readonly lockOwnerId: string;
  readonly mainInstanceId: string;
  readonly generation: number;
  readonly coreInstanceId: string | null;
  readonly corePid: number | null;
  readonly createdAt: string;
  readonly heartbeatAt: string;
}): VaultLockDocument {
  return {
    lockFormatVersion: LOCK_FORMAT_VERSION,
    vaultId: input.vaultId,
    lockOwnerId: input.lockOwnerId,
    mainInstanceId: input.mainInstanceId,
    generation: input.generation,
    mainPid: process.pid,
    coreInstanceId: input.coreInstanceId,
    corePid: input.corePid,
    createdAt: input.createdAt,
    heartbeatAt: input.heartbeatAt,
    hostname: safeHostname(),
  };
}

/**
 * 复核「这把锁此刻仍属于该句柄的所有者」（只读；DESKTOP-BOOT-003D FIX-03）。
 *
 * 用途：Main 在**下发 init 之前**与**释放锁之前**都要问一次。
 * 读不出/不可解析/旧格式一律返回 `false`（fail closed）—— 无法证明是自己，就不能写入。
 */
export function recheckLockOwnership(handle: VaultLockHandle): boolean {
  if (typeof handle !== 'object' || handle === null) return false;
  const lockFile = (handle as { readonly lockFile?: unknown }).lockFile;
  const ownerId = (handle as { readonly lockOwnerId?: unknown }).lockOwnerId;
  if (typeof lockFile !== 'string' || typeof ownerId !== 'string' || ownerId.length === 0) return false;
  const current = readLockDocument(lockFile, ownerId);
  return current.state === 'ok' && current.ownerState === 'ours';
}

/** 只读查看当前锁的**概览**（不创建、不修改、不判定所有权）。 */
export interface VaultLockView {
  /** 兼容旧字段名：等于 `mainPid`，**仅诊断**。 */
  readonly pid: number;
  readonly mainPid: number;
  readonly heartbeatAt: string;
  /** 当前格式下的所有者标识；旧格式/缺失时为 `null`。 */
  readonly lockOwnerId: string | null;
  /** 是否能判定所有者（旧格式/不可解析为 `false`）。 */
  readonly ownerKnown: boolean;
}

/** 只读查看当前锁（不创建、不修改）。锁不存在或不可解析时返回 `null`。 */
export async function readVaultLock(info: VaultInfo): Promise<VaultLockView | null> {
  if (!isPlainObject(info) || typeof info.vaultPath !== 'string') return null;
  let paths: VaultPaths;
  try {
    paths = vaultPathsFor(info.vaultPath);
  } catch {
    return null;
  }
  const current = readLockDocument(paths.lockFile, null);
  if (current.state !== 'ok') return null;
  return {
    pid: current.document.mainPid,
    mainPid: current.document.mainPid,
    heartbeatAt: current.document.heartbeatAt,
    lockOwnerId: current.document.lockOwnerId.length > 0 ? current.document.lockOwnerId : null,
    ownerKnown: current.ownerState !== 'unknown-format',
  };
}

/**
 * 读取并分类锁文件（**只读**，不修改任何文件）。
 *
 * @param selfOwnerId 本进程当前持有的所有者标识；传 `null` 表示「只做只读观测」。
 *                    只有与它完全相等才判 `ours`，因此 PID 复用、PID 相同都不会被误判。
 */
function readLockDocument(lockFile: string, selfOwnerId: string | null): LockReadResult {
  let raw: string;
  let ageMs = Number.MAX_SAFE_INTEGER;
  try {
    const stat = fs.statSync(lockFile);
    ageMs = Math.max(0, Date.now() - stat.mtimeMs);
  } catch {
    ageMs = Number.MAX_SAFE_INTEGER;
  }
  try {
    raw = fs.readFileSync(lockFile, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return { state: 'missing' };
    // 读失败绝不冒充「不可解析 + 已超宽限期」：对锁状态一无所知就只能阻断。
    return { state: 'unreadable', reason: errorCode(err) ?? 'unknown' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { state: 'unparsable', ageMs, raw };
  }
  if (!isPlainObject(parsed)) return { state: 'unparsable', ageMs, raw };

  const rawFormat = parsed.lockFormatVersion;
  const rawOwner = parsed.lockOwnerId;
  const rawMainInstance = parsed.mainInstanceId;
  const rawMainPid = parsed.mainPid;

  const formatOk = rawFormat === LOCK_FORMAT_VERSION;
  const ownerOk = typeof rawOwner === 'string' && rawOwner.length > 0;
  const mainInstanceOk = typeof rawMainInstance === 'string' && rawMainInstance.length > 0;
  const mainPidOk = typeof rawMainPid === 'number' && Number.isInteger(rawMainPid) && rawMainPid > 0;
  const vaultIdOk = typeof parsed.vaultId === 'string';

  if (!formatOk || !ownerOk || !mainInstanceOk || !mainPidOk || !vaultIdOk) {
    const reasons: string[] = [];
    if (!formatOk) reasons.push(`lockFormatVersion=${String(rawFormat)}（需要 ${String(LOCK_FORMAT_VERSION)}）`);
    if (!ownerOk) reasons.push('缺少 lockOwnerId');
    if (!mainInstanceOk) reasons.push('缺少 mainInstanceId');
    if (!mainPidOk) reasons.push('缺少合法 mainPid');
    if (!vaultIdOk) reasons.push('缺少 vaultId');
    const rawLegacyPid = typeof parsed.mainPid === 'number' && Number.isInteger(parsed.mainPid) && parsed.mainPid > 0
      ? parsed.mainPid
      : typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0
        ? parsed.pid
        : null;
    const legacyHostname = typeof parsed.hostname === 'string' ? parsed.hostname : null;
    const legacyHeartbeatAt = typeof parsed.heartbeatAt === 'string' ? parsed.heartbeatAt : null;
    return {
      state: 'legacy',
      ageMs,
      detail: reasons.join('；'),
      raw,
      legacyPid: rawLegacyPid,
      legacyHostname,
      legacyHeartbeatAt,
    };
  }

  const document: VaultLockDocument = {
    lockFormatVersion: LOCK_FORMAT_VERSION,
    vaultId: parsed.vaultId as string,
    lockOwnerId: rawOwner as string,
    mainInstanceId: rawMainInstance as string,
    generation: typeof parsed.generation === 'number' && Number.isInteger(parsed.generation) ? parsed.generation : 0,
    mainPid: rawMainPid as number,
    coreInstanceId: typeof parsed.coreInstanceId === 'string' && parsed.coreInstanceId.length > 0
      ? parsed.coreInstanceId
      : null,
    corePid: typeof parsed.corePid === 'number' && Number.isInteger(parsed.corePid) && parsed.corePid > 0
      ? parsed.corePid
      : null,
    createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : '',
    heartbeatAt: typeof parsed.heartbeatAt === 'string' ? parsed.heartbeatAt : '',
    hostname: typeof parsed.hostname === 'string' ? parsed.hostname : '',
  };

  const ownerState: VaultLockOwnerState = selfOwnerId !== null && document.lockOwnerId === selfOwnerId
    ? 'ours'
    : 'foreign';

  return { state: 'ok', document, ageMs, ownerState, raw };
}

/**
 * 本机 PID 存活探测（用于失效残留锁识别与诊断）。
 */
export function isProcessAliveForDiagnosticsOnly(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = errorCode(err);
    if (code === 'ESRCH' || code === 'EINVAL') return false;
    return true;
  }
}

/* ==========================================================================
 * 同步盘检测（§5.3.4）
 * ========================================================================== */

/**
 * 同步盘检测（**同步**、纯只读、永不抛错、永不阻塞）。
 *
 * 判定证据按强度降序：
 *   1. 全路径逐段命名特征（OneDrive / Dropbox / 坚果云 / iCloud Drive）；
 *   2. 已知同步盘根环境变量（`OneDrive` / `OneDriveConsumer` / `OneDriveCommercial`）；
 *   3. 标记文件（`.dropbox` / `.nutstore` / `NutstoreClient` / `.icloud` 等，向上最多 6 层）；
 *   4. `desktop.ini` 内容嗅探（仅当内容中出现 `OneDrive` / `SharePoint` / `SyncRoot` / `Dropbox` 等厂商字样）。
 *
 * 命中只返回 `detected:true` + `kind`；是否警告由 SHELL 决定（契约 §5.3.4）。
 */
export function detectSyncFolder(dir: string): SyncFolderDetection {
  try {
    return detectSyncFolderUnsafe(dir);
  } catch (err) {
    // 检测是提示性能力：任何异常都不得阻断 Vault 打开
    lastVaultDiagnostic = `同步盘检测异常，已按「未命中」处理：${errorCode(err) ?? 'unknown'}`;
    return { detected: false };
  }
}

function detectSyncFolderUnsafe(dir: string): SyncFolderDetection {
  if (typeof dir !== 'string' || dir.length === 0) return { detected: false };
  const absolute = stripWinLongPrefix(path.resolve(dir));
  const signals: string[] = [];

  // 1) 路径段命名特征
  for (const segment of absolute.split(/[\\/]/)) {
    if (segment.length === 0) continue;
    const lowerSegment = segment.toLowerCase();
    for (const rule of SYNC_SEGMENT_RULES) {
      if (rule.pattern.test(lowerSegment)) {
        return {
          detected: true,
          kind: rule.kind,
          signals: [`路径段「${segment}」符合 ${rule.kind} 同步盘命名特征`],
          matchedComponent: segment,
        };
      }
    }
  }

  // 2) 已知同步盘根（环境变量）
  const env = process.env;
  const envRoots: ReadonlyArray<{ kind: SyncFolderKind; name: string; value: string | undefined }> = [
    { kind: 'onedrive', name: 'OneDrive', value: env.OneDrive },
    { kind: 'onedrive', name: 'OneDriveConsumer', value: env.OneDriveConsumer },
    { kind: 'onedrive', name: 'OneDriveCommercial', value: env.OneDriveCommercial },
  ];
  for (const root of envRoots) {
    if (typeof root.value !== 'string' || root.value.length === 0) continue;
    if (isInsidePath(root.value, absolute)) {
      return {
        detected: true,
        kind: root.kind,
        signals: [`路径位于环境变量 ${root.name} 指向的同步根内`],
        matchedComponent: root.name,
      };
    }
  }

  // 3) 标记文件/目录（自身 + 向上最多 6 层）
  let cursor = absolute;
  for (let depth = 0; depth < 6; depth += 1) {
    for (const rule of SYNC_MARKER_RULES) {
      for (const name of rule.names) {
        const markerPath = path.join(cursor, name);
        if (fs.existsSync(markerPath)) {
          return {
            detected: true,
            kind: rule.kind,
            signals: [`发现 ${rule.kind} 同步标记：${markerPath}`],
            matchedComponent: name,
          };
        }
      }
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  // 4) desktop.ini 弱信号：只有内容出现厂商字样才判定（单纯存在 desktop.ini 在 Windows 上约 100% 误报）
  const desktopIni = path.join(absolute, 'desktop.ini');
  if (fs.existsSync(desktopIni)) {
    signals.push('存在 desktop.ini（弱信号，单独不足以判定同步盘）');
    const sniffed = sniffDesktopIni(desktopIni);
    if (sniffed !== null) {
      return {
        detected: true,
        kind: sniffed,
        signals: [...signals, 'desktop.ini 内容包含同步盘厂商标识'],
        matchedComponent: 'desktop.ini',
      };
    }
  }

  return { detected: false, ...(signals.length === 0 ? {} : { signals }) };
}

/**
 * 读取 `desktop.ini` 前 4KiB（UTF-16LE / UTF-8 双解码），匹配厂商标识。
 * 只读、失败即返回 `null`；不解析路径、不执行内容。
 */
function sniffDesktopIni(iniPath: string): SyncFolderKind | null {
  const head = readFileHead(iniPath, 4096);
  if (head === null) return null;
  const candidates = [head.toString('utf16le').toLowerCase(), head.toString('utf8').toLowerCase()];
  for (const text of candidates) {
    if (text.includes('onedrive') || text.includes('sharepoint') || text.includes('syncroot')) return 'onedrive';
    if (text.includes('dropbox')) return 'dropbox';
    if (text.includes('nutstore') || text.includes('坚果云')) return 'nutstore';
    if (text.includes('icloud')) return 'icloud';
  }
  return null;
}

/** 只读文件头部若干字节；任何失败返回 `null`（探测失败不等于环境异常）。 */
function readFileHead(filePath: string, maxBytes: number): Buffer | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, head, 0, maxBytes, 0);
    return head.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

/* ==========================================================================
 * 本机配置 app-config.json（第 [6] 层）
 * ========================================================================== */

/** `<userDataDir>/app-config.json` 的确定路径（校验后返回）。 */
export function appConfigPathFor(userDataDir: string): string {
  const dir = assertNoLinkChain('userData 目录', userDataDir);
  return assertNoLinkChain('app-config.json', path.join(dir, APP_CONFIG_FILE_NAME));
}

/**
 * 读取本机配置（契约 §5.2 + Lead 定稿返回形式）。
 *
 * 容错策略（**上层永不因配置损坏而崩溃**）：
 *   - 文件不存在（首次启动）→ 默认配置，`recovered:false`（这是正常首次启动，不是「恢复」）；
 *   - 目录不可用 / 读取失败 / JSON 损坏 / 结构非法 → 默认配置（或部分字段回落默认值），
 *     `recovered:true` 且 `reason` 给出非敏感原因，同时记进 `getLastVaultDiagnostic()`；
 *   - 读取过程**不做迁移写回**：磁盘文件由上层决定何时用 `saveAppConfig` 覆盖。
 */
export async function loadAppConfig(userDataDir: string): Promise<LoadAppConfigResult> {
  let configPath: string;
  try {
    configPath = appConfigPathFor(userDataDir);
  } catch (err) {
    const reason = `userData 目录不可用于本机配置（${errorCode(err) ?? 'unknown'}），已使用默认配置`;
    lastVaultDiagnostic = reason;
    return { config: defaultAppConfig(), recovered: true, reason };
  }

  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (err) {
    if (errorCode(err) === 'ENOENT') {
      return { config: defaultAppConfig(), recovered: false };
    }
    const reason = `读取 app-config.json 失败（${errorCode(err) ?? 'unknown'}），已回落默认配置`;
    lastVaultDiagnostic = reason;
    return { config: defaultAppConfig(), recovered: true, reason };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    const reason = 'app-config.json 不是合法 JSON，已回落默认配置（原文件未被修改）';
    lastVaultDiagnostic = reason;
    return { config: defaultAppConfig(), recovered: true, reason };
  }

  const { config, notes } = normalizeAppConfig(parsed);
  if (notes.length > 0) {
    const reason = `app-config.json 部分字段非法，已按默认值回落：${notes.join('；')}`;
    lastVaultDiagnostic = reason;
    return { config, recovered: true, reason };
  }
  return { config, recovered: false };
}

/**
 * 保存本机配置（契约 §5.2）：临时文件 + `rename` 原子写，UTF-8、`\n` 结尾、POSIX 0600。
 *
 * 写入前会再做一次结构规范化（丢弃非法字段），保证磁盘上永远是合法文档；
 * **永不写入**密钥、令牌、正文 —— 字段白名单严格等于 `AppConfig`（Lead 定稿）。
 */
export async function saveAppConfig(userDataDir: string, cfg: AppConfig): Promise<void> {
  if (!isPlainObject(cfg)) {
    throw new VaultError(VAULT_ERROR_CODES.vault_io_error, 'saveAppConfig 需要合法的 AppConfig 对象（拒绝写入非结构化内容）');
  }
  const configPath = appConfigPathFor(userDataDir);
  const { config } = normalizeAppConfig(cfg);
  writeJsonAtomicSync(configPath, { ...config, formatVersion: APP_CONFIG_VERSION }, PRIVATE_FILE_MODE);
}

/**
 * 把「刚打开的 Vault」并入 `vaults` 并更新 `activeVaultPath`（**纯函数**，返回新对象）。
 *
 * 去重键是规范化后的 `vaultPath`（同一目录换 id 不会重复出现）；最近打开优先，截断到
 * `MAX_RECENT_VAULTS`。不写盘、不读盘 —— SHELL 用它拼 `saveAppConfig` 的入参。
 */
export function recordVaultOpened(config: AppConfig, info: VaultInfo): AppConfig {
  const openedAt = new Date().toISOString();
  const vaults: AppConfigVaultRef[] = [];
  const seen = new Set<string>();
  const push = (entry: AppConfigVaultRef): void => {
    if (typeof entry.vaultPath !== 'string' || entry.vaultPath.length === 0) return;
    const key = normalizeForCompare(entry.vaultPath);
    if (seen.has(key) || vaults.length >= MAX_RECENT_VAULTS) return;
    seen.add(key);
    vaults.push(entry);
  };

  push({
    vaultId: info.vaultId,
    vaultPath: info.vaultPath,
    ...(info.label === undefined ? {} : { label: info.label }),
    lastOpenedAt: openedAt,
  });
  for (const entry of config.vaults) push(entry);

  return {
    ...config,
    formatVersion: APP_CONFIG_VERSION,
    vaults,
    activeVaultPath: info.vaultPath,
  };
}

/** 在 `vaults` 里按 `vaultId` 反查（`switchVault(vaultId)` 的 id → 路径映射）。纯函数。 */
export function findRecentVault(config: AppConfig, vaultId: string): AppConfigVaultRef | null {
  if (typeof vaultId !== 'string' || vaultId.length === 0) return null;
  const target = vaultId.toLowerCase();
  return config.vaults.find((entry) => entry.vaultId.toLowerCase() === target) ?? null;
}

function normalizeAppConfig(raw: unknown): { config: AppConfig; notes: string[] } {
  const notes: string[] = [];
  const base = defaultAppConfig();
  if (!isPlainObject(raw)) {
    notes.push('顶层不是对象');
    return { config: base, notes };
  }

  const version = raw.formatVersion;
  if (typeof version !== 'number' || !Number.isInteger(version)) {
    notes.push('formatVersion 缺失或不是整数');
  } else if (version > APP_CONFIG_VERSION) {
    notes.push(`formatVersion=${version} 高于本应用支持的 ${APP_CONFIG_VERSION}（仅按已知字段兼容读）`);
  } else if (version < APP_CONFIG_VERSION) {
    notes.push(`formatVersion=${version} 低于当前 ${APP_CONFIG_VERSION}（本轮无迁移，按已知字段兼容读）`);
  }

  const vaults = normalizeVaultRefs(raw.vaults, notes);

  let activeVaultPath: string | null = null;
  const activeRaw = raw.activeVaultPath;
  if (typeof activeRaw === 'string' && activeRaw.length > 0 && activeRaw.length <= 4096 && path.isAbsolute(activeRaw)) {
    activeVaultPath = activeRaw;
  } else if (activeRaw !== undefined && activeRaw !== null) {
    notes.push('activeVaultPath 不是合法绝对路径，已置空');
  }

  const config: AppConfig = {
    formatVersion: APP_CONFIG_VERSION,
    activeVaultPath,
    vaults,
  };

  const window = normalizeWindowGeometry(raw.window, notes);
  if (window !== undefined) config.window = window;

  if (raw.theme === null) {
    config.theme = null;
  } else if (typeof raw.theme === 'string' && raw.theme.length > 0 && raw.theme.length <= 32) {
    config.theme = raw.theme;
  } else if (raw.theme !== undefined) {
    notes.push('theme 字段非法');
  }

  if (raw.timezone === null) {
    config.timezone = null;
  } else if (typeof raw.timezone === 'string' && raw.timezone.length > 0 && raw.timezone.length <= 64) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: raw.timezone });
      config.timezone = raw.timezone;
    } catch {
      notes.push(`timezone=${JSON.stringify(raw.timezone)} 不是合法 IANA 时区`);
    }
  } else if (raw.timezone !== undefined) {
    notes.push('timezone 字段非法');
  }

  if (raw.lastBackupAt === null) {
    config.lastBackupAt = null;
  } else if (typeof raw.lastBackupAt === 'string' && !Number.isNaN(Date.parse(raw.lastBackupAt))) {
    config.lastBackupAt = raw.lastBackupAt;
  } else if (raw.lastBackupAt !== undefined) {
    notes.push('lastBackupAt 不是可解析的 ISO8601 时间');
  }

  return { config, notes };
}

function normalizeVaultRefs(raw: unknown, notes: string[]): AppConfigVaultRef[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    notes.push('vaults 不是数组');
    return [];
  }
  const refs: AppConfigVaultRef[] = [];
  const seen = new Set<string>();
  let dropped = 0;
  for (const item of raw) {
    if (!isPlainObject(item)) {
      dropped += 1;
      continue;
    }
    const vaultId = typeof item.vaultId === 'string' ? item.vaultId : null;
    const vaultPath = typeof item.vaultPath === 'string' ? item.vaultPath : null;
    if (vaultId === null || vaultPath === null || !isUuidLike(vaultId)
      || !path.isAbsolute(vaultPath) || vaultPath.length > 4096) {
      dropped += 1;
      continue;
    }
    const key = normalizeForCompare(vaultPath);
    if (seen.has(key)) {
      dropped += 1;
      continue;
    }
    seen.add(key);
    const ref: AppConfigVaultRef = { vaultId, vaultPath };
    if (typeof item.label === 'string' && item.label.length > 0 && item.label.length <= 120) {
      ref.label = item.label;
    }
    if (typeof item.lastOpenedAt === 'string' && !Number.isNaN(Date.parse(item.lastOpenedAt))) {
      ref.lastOpenedAt = item.lastOpenedAt;
    }
    refs.push(ref);
    if (refs.length >= MAX_RECENT_VAULTS) break;
  }
  if (dropped > 0) notes.push(`vaults 有 ${dropped} 条非法/重复条目被丢弃`);
  return refs;
}

function normalizeWindowGeometry(
  raw: unknown,
  notes: string[],
): { width: number; height: number; x?: number; y?: number } | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    notes.push('window 不是对象');
    return undefined;
  }
  const width = clampInteger(raw.width, WINDOW_GEOMETRY_LIMITS.minWidth, WINDOW_GEOMETRY_LIMITS.maxWidth);
  const height = clampInteger(raw.height, WINDOW_GEOMETRY_LIMITS.minHeight, WINDOW_GEOMETRY_LIMITS.maxHeight);
  if (width === null || height === null) {
    notes.push('window 宽高非法，已丢弃该字段（窗口使用默认尺寸）');
    return undefined;
  }
  const geometry: { width: number; height: number; x?: number; y?: number } = { width, height };
  const x = finiteIntegerOrNull(raw.x, WINDOW_GEOMETRY_LIMITS.maxOffset);
  const y = finiteIntegerOrNull(raw.y, WINDOW_GEOMETRY_LIMITS.maxOffset);
  if (x !== null) geometry.x = x;
  if (y !== null) geometry.y = y;
  return geometry;
}

/* ==========================================================================
 * 通用 JSON 原子写
 * ========================================================================== */

/**
 * 「临时文件（`wx` + fsync）+ rename」原子写 JSON。
 *
 * 保证：读者永远看到完整旧文档或完整新文档；UTF-8；结尾 `\n`；失败清理临时文件。
 * 所有调用点的写入内容都是**字段白名单**结构（`VaultJsonDocument` / `AppConfig` / `VaultLockDocument`）。
 */
function writeJsonAtomicSync(filePath: string, value: unknown, mode: number): void {
  const dir = path.dirname(filePath);
  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const text = `${JSON.stringify(value, null, 2)}\n`;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, 'wx', mode);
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
      fs.unlinkSync(tempPath);
    } catch {
      /* ignore */
    }
    throw new VaultError(VAULT_ERROR_CODES.vault_io_error, `原子写入失败（临时文件阶段）：${path.basename(filePath)}`, [], errorCode(err));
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
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      /* ignore */
    }
    throw new VaultError(VAULT_ERROR_CODES.vault_io_error, `原子写入失败（rename 阶段）：${path.basename(filePath)}`, [], errorCode(err));
  }

  try {
    fs.chmodSync(filePath, mode);
  } catch {
    /* Windows / 无权限时忽略：权限收紧标 UNVERIFIED */
  }
}

/* ==========================================================================
 * 内部工具
 * ========================================================================== */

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

function isInsidePath(parent: string, child: string): boolean {
  const p = normalizeForCompare(parent);
  const c = normalizeForCompare(child);
  if (c === p) return true;
  const rel = path.relative(p, c);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuidLike(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function clampInteger(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < min || rounded > max) return null;
  return rounded;
}

function finiteIntegerOrNull(value: unknown, absoluteLimit: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (Math.abs(rounded) > absoluteLimit) return null;
  return rounded;
}

function safeHostname(): string {
  try {
    return os.hostname().slice(0, 120);
  } catch {
    return 'unknown';
  }
}

function errorCode(err: unknown): string | null {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}

/* ==========================================================================
 * DESKTOP-001BC · 契约 §5.2 加法 API（只增；不改动上面任何既有导出语义）
 *   probeVaultDirectory / listRecentVaults / detectDuplicateOpen / recoverAfterCrash
 *
 * 边界（逐条对应契约 §5.2 / §5.3）：
 *   - 三个同步 API 只做**本层**文件系统观察：`lstat` 单个路径 + `vault.json` 存在性/内容，
 *     不递归遍历、不 `readdir` 父目录、不扫描用户主目录（§5.3.9）；
 *   - 路径字面与祖先链一律经 `assertNoLinkChain()` 校验，拒绝符号链接/目录联接逃逸（§5.3.2）；
 *   - 任何「不知道」都按 fail closed 处理：不猜、不删、不修补。
 * ========================================================================== */

/** 「最近工作空间」里每个条目的磁盘观察结果（内部用，不外露）。 */
interface RecentVaultPresence {
  readonly pathExists: boolean;
  readonly recognized: boolean;
  readonly isSyncFolder: boolean;
}

/**
 * 分类探测目标目录，供 `createVault` / `openVault` 的前置判断（契约 §5.2 / §5.3）。
 *
 * 只观察**本层**：
 *   1. `lstat` 目标目录本身（不存在 → `absent`；不是目录 → `foreign-dir`）；
 *   2. `lstat` 目标目录下的 `.shinian`（不做递归遍历）；
 *   3. 存在 `.shinian` 时 `lstat` + 只读解析 `.shinian/vault.json`（唯一读取内容的地方，用于回填 `formatVersion`）；
 *   4. 没有 `.shinian` 时只列**目标目录这一层**判断是否为空（判定 `empty` 与 `foreign-dir` 必须知道是否为空；
 *      不递归、不列父目录、不列用户主目录）。
 *
 * 安全语义：
 *   - 路径链含符号链接/目录联接 → 抛 `vault_path_unsafe`（绝不回退字面路径）；
 *   - `vault.json` 存在但损坏/字段非法 → **仍**返回 `existing-vault`（附原因），
 *     因为「有 `.shinian/vault.json` 的目录绝不能当作可覆盖的新目录」，同时也不做任何修补；
 *   - `formatVersion` 高于本应用支持版本 → `incompatible-newer`。
 */
export function probeVaultDirectory(dirPath: string): VaultDirectoryProbe {
  const dir = assertNoLinkChain('待探测 Vault 目录', dirPath);

  let dirStat: Stats;
  try {
    dirStat = fs.lstatSync(dir);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') {
      return { kind: 'absent', dirPath: dir, formatVersion: null, reason: '目录不存在，可安全用于新建 Vault' };
    }
    throw new VaultError(VAULT_ERROR_CODES.vault_io_error, '探测目标目录状态失败', [], errorCode(err));
  }
  if (dirStat.isSymbolicLink()) {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, `探测目录本身是符号链接/目录联接，已拒绝（${dir}）`);
  }
  if (!dirStat.isDirectory()) {
    return { kind: 'foreign-dir', dirPath: dir, formatVersion: null, reason: '目标路径存在但不是目录' };
  }

  const shinianDir = path.join(dir, SHINIAN_DIR_NAME);
  const vaultJsonPath = path.join(shinianDir, VAULT_JSON_FILE_NAME);

  let shinianStat: Stats | null;
  try {
    shinianStat = fs.lstatSync(shinianDir);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_io_error,
        `探测 ${SHINIAN_DIR_NAME} 目录状态失败`,
        [],
        errorCode(err),
      );
    }
    shinianStat = null;
  }

  if (shinianStat === null) {
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch (err) {
      throw new VaultError(VAULT_ERROR_CODES.vault_io_error, '读取目标目录条目失败', [], errorCode(err));
    }
    if (entries.length === 0) {
      return { kind: 'empty', dirPath: dir, formatVersion: null, reason: '目录存在且为空' };
    }
    return {
      kind: 'foreign-dir',
      dirPath: dir,
      formatVersion: null,
      reason: `目录非空（${entries.length} 项）且没有 ${SHINIAN_DIR_NAME}/${VAULT_JSON_FILE_NAME}，不是拾念 Vault`,
    };
  }

  if (shinianStat.isSymbolicLink()) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_path_unsafe,
      `${SHINIAN_DIR_NAME} 是符号链接/目录联接，已拒绝（${shinianDir}）`,
    );
  }
  if (!shinianStat.isDirectory()) {
    return {
      kind: 'foreign-dir',
      dirPath: dir,
      formatVersion: null,
      reason: `${SHINIAN_DIR_NAME} 存在但不是目录`,
    };
  }

  // vault.json 只校验本路径链 + 只读解析（不递归遍历 Vault 内部任何目录）
  assertNoLinkChain(VAULT_JSON_FILE_NAME, vaultJsonPath);
  let vaultJsonStat: Stats | null;
  try {
    vaultJsonStat = fs.lstatSync(vaultJsonPath);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_io_error,
        `探测 ${VAULT_JSON_FILE_NAME} 状态失败`,
        [],
        errorCode(err),
      );
    }
    vaultJsonStat = null;
  }
  if (vaultJsonStat === null) {
    return {
      kind: 'foreign-dir',
      dirPath: dir,
      formatVersion: null,
      reason: `存在 ${SHINIAN_DIR_NAME} 目录但缺少 ${VAULT_JSON_FILE_NAME}（不是拾念 Vault，且不会被自动修补）`,
    };
  }
  if (vaultJsonStat.isSymbolicLink() || !vaultJsonStat.isFile()) {
    return {
      kind: 'foreign-dir',
      dirPath: dir,
      formatVersion: null,
      reason: `${VAULT_JSON_FILE_NAME} 不是普通文件（符号链接/目录/设备均拒绝）`,
    };
  }

  let document: VaultJsonDocument;
  try {
    document = readVaultJsonDocument(vaultJsonPath);
  } catch (err) {
    const causeCode = err instanceof VaultError ? err.code : (errorCode(err) ?? 'unknown');
    return {
      kind: 'existing-vault',
      dirPath: dir,
      formatVersion: null,
      reason:
        `存在 ${SHINIAN_DIR_NAME}/${VAULT_JSON_FILE_NAME}，但内容无法识别（${causeCode}）；`
        + '该目录绝不能当作可覆盖的新目录，openVault 会拒绝且不做修补',
    };
  }

  if (document.formatVersion > VAULT_FORMAT_VERSION) {
    return {
      kind: 'incompatible-newer',
      dirPath: dir,
      formatVersion: document.formatVersion,
      reason:
        `该 Vault 由更新版本的拾念写入（formatVersion=${document.formatVersion}，`
        + `本应用最高支持 ${VAULT_FORMAT_VERSION}），请升级拾念桌面版后再打开`,
    };
  }

  return {
    kind: 'existing-vault',
    dirPath: dir,
    formatVersion: document.formatVersion,
    reason: `已识别为拾念 Vault（formatVersion=${document.formatVersion}）`,
  };
}

/**
 * 最近工作空间列表（契约 §5.2 / §3.5）。
 *
 * 数据源**只有** `AppConfig.vaults`（第 [6] 层本机配置）：
 *   - 按 `lastOpenedAt` 降序；缺失或不可解析的时间排在最后（保持配置里的原始相对顺序，排序稳定）；
 *     **`lastOpenedAt` 缺失时回落空串 `''`**（`RecentVaultEntry` 的该字段是不可空 `string`），
 *     **调用方必须把空串视为「最旧」**，不要用它做时间展示或排序键（Lead 2026-11-30 裁决，保留现状）；
 *   - 最多 `MAX_RECENT_VAULTS` 条；同一规范化路径只出现一次；
 *   - `pathExists` / `recognized` 只用**单层 `lstat` + `.shinian/vault.json` 存在性**判定，
 *     **不做 `readdir`、不递归、不扫描父目录**（§5.3.9）；
 *   - `isSyncFolder` 复用既有 `detectSyncFolder()`（路径段命名 + 定点标记存在性，无 `readdir`），
 *     且仅在 `recognized=true` 时计算。
 *
 * 本函数**不校验路径链**（那需要逐级 `lstat` 祖先，超出「只看本层」的约定）；
 * 路径是否真的可打开，由 `openVault()` 内的 `assertNoLinkChain()` 再判定。
 * 本函数不抛错（列表是提示性能力）：无法判定的条目按「不存在/未识别」如实返回。
 */
export function listRecentVaults(config: AppConfig): RecentVaultEntry[] {
  const rawConfig: unknown = config;
  const rawVaults: unknown = isPlainObject(rawConfig) ? rawConfig.vaults : null;
  const refs: readonly unknown[] = Array.isArray(rawVaults) ? rawVaults : [];

  const rows: Array<{ entry: RecentVaultEntry; order: number; stamp: number }> = [];
  const seen = new Set<string>();

  for (const ref of refs) {
    if (!isPlainObject(ref)) continue;
    const vaultId = typeof ref.vaultId === 'string' && isUuidLike(ref.vaultId) ? ref.vaultId : null;
    const vaultPath = typeof ref.vaultPath === 'string'
      && ref.vaultPath.length > 0
      && ref.vaultPath.length <= 4096
      && path.isAbsolute(ref.vaultPath)
      ? ref.vaultPath
      : null;
    if (vaultId === null || vaultPath === null) continue;

    const key = normalizeForCompare(vaultPath);
    if (seen.has(key)) continue;
    seen.add(key);

    const presence = probeRecentVaultPresence(vaultPath);
    const rawLabel = ref.label;
    const label = typeof rawLabel === 'string' && rawLabel.length > 0 && rawLabel.length <= 120 ? rawLabel : undefined;
    const rawOpenedAt = ref.lastOpenedAt;
    const lastOpenedAt = typeof rawOpenedAt === 'string' && !Number.isNaN(Date.parse(rawOpenedAt)) ? rawOpenedAt : '';

    rows.push({
      order: rows.length,
      stamp: lastOpenedAt === '' ? Number.NEGATIVE_INFINITY : Date.parse(lastOpenedAt),
      entry: {
        vaultId,
        vaultPath,
        ...(label === undefined ? {} : { label }),
        lastOpenedAt,
        pathExists: presence.pathExists,
        recognized: presence.recognized,
        isSyncFolder: presence.isSyncFolder,
      },
    });
  }

  rows.sort((a, b) => {
    if (a.stamp !== b.stamp) return a.stamp > b.stamp ? -1 : 1;
    return a.order - b.order;
  });

  return rows.slice(0, MAX_RECENT_VAULTS).map((row) => row.entry);
}

/**
 * 单个最近条目的磁盘观察：**只 lstat 本层 + vault.json 存在性判定**（契约 §5.2）。
 *
 * 不抛错（列表必须永不因单条路径不可用而整表失败）：
 *   - `lstat` 失败 → `pathExists=false`；
 *   - 是符号链接或不是目录 → `pathExists=true` 但 `recognized=false`（不跟随链接）；
 *   - `vault.json` 存在且是普通文件 → `recognized=true`（**不解析内容**：列表不需要，也不该为列表做解析）。
 */
function probeRecentVaultPresence(vaultPath: string): RecentVaultPresence {
  try {
    const dirStat = fs.lstatSync(vaultPath);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { pathExists: true, recognized: false, isSyncFolder: false };
    }
    let recognized = false;
    try {
      const jsonStat = fs.lstatSync(path.join(vaultPath, SHINIAN_DIR_NAME, VAULT_JSON_FILE_NAME));
      recognized = jsonStat.isFile() && !jsonStat.isSymbolicLink();
    } catch {
      recognized = false;
    }
    return {
      pathExists: true,
      recognized,
      isSyncFolder: recognized ? detectSyncFolder(vaultPath).detected : false,
    };
  } catch {
    return { pathExists: false, recognized: false, isSyncFolder: false };
  }
}

/**
 * 重复打开识别（契约 §5.2）。
 *
 * 返回 `null` 表示「不是重复打开」；否则给出原因：
 *   - `already-active`：与当前活跃 `vaultId` 相同（SHELL 应直接复用同一会话，不重启写入者）；
 *   - `locked-by-self`：本进程 `activeLocks` 已持有该 Vault 的排他锁（换路径/换 id 指向同一锁文件也算）。
 *
 * 判定**纯内存**：不读盘、不探测目录。`vaultId` 比较按小写（UUID 大小写不敏感），与 `findRecentVault` 同口径。
 */
export function detectDuplicateOpen(
  vaultId: string,
  activeVaultId: string | null,
): {
  readonly duplicate: boolean;
  readonly reason: 'already-active' | 'locked-by-self' | null;
} | null {
  if (typeof vaultId !== 'string' || vaultId.length === 0) return null;
  const target = vaultId.toLowerCase();

  if (typeof activeVaultId === 'string' && activeVaultId.length > 0 && activeVaultId.toLowerCase() === target) {
    return { duplicate: true, reason: 'already-active' };
  }
  if (activeLockVaultIds.has(target)) {
    return { duplicate: true, reason: 'locked-by-self' };
  }
  return null;
}

/**
 * `recoverAfterCrash()` 的动作联合（DESKTOP-BOOT-003C FIX-C01 重新定义）。
 *
 * 关键变化：**取消了 `stale-reclaimed`**。本版本不存在任何「自动回收」结论 ——
 * 残留锁只能人工移除，本函数只做**只读诊断**，不删除、不改写任何文件。
 */
export type CrashRecoveryAction =
  | 'no-lock'
  | 'live-owner'
  | 'other-owner'
  | 'unknown-owner'
  | 'unsupported-auto-recovery';

/** `recoverAfterCrash()` 的返回（只读诊断；`recovered` 恒为 `false`，保留字段以兼容旧调用点）。 */
export interface CrashRecoveryOutcome {
  readonly recovered: false;
  readonly action: CrashRecoveryAction;
  readonly detail: string;
  /** 是否能判定锁的所有者（旧格式 / 不可解析为 `false`）。 */
  readonly lockOwnerKnown: boolean;
  /** 可判定时的所有者标识（前 8 位已在 `detail` 中脱敏展示）。 */
  readonly lockOwnerId: string | null;
}

/**
 * 崩溃后残留锁的**只读诊断**（DESKTOP-BOOT-003C FIX-C01 重写）。
 *
 * **本函数不再回收任何锁**，也**未被接线**（全仓没有调用点）：
 *  - 旧实现会按「同 PID 残留」「PID 已死 + 超过 30s 宽限期」「不可解析 + 超过宽限期」删除锁，
 *    这三条都是审计否决的销证（PID 复用、心跳静默、时间都不证明旧写入者已停止）；
 *  - 保留本函数只为「诊断与报告」：告诉用户当前锁属于谁、为什么打不开、该怎么办；
 *  - 它**不得**被 SHELL 直接接入，也**不得**成为其它入口绕过 `acquireVaultLock()` 锁保护的方式。
 *
 * 判定顺序（全部只读，任何分支都不删除文件）：
 *   1. 无锁 → `no-lock`；
 *   2. 读不出来 → `unknown-owner`；
 *   3. 不可解析 / 旧格式（缺 `lockOwnerId`）→ `unknown-owner`；
 *   4. 可解析但与当前 Vault 不匹配、或来自另一台主机 → `other-owner`；
 *   5. 可解析且属于本机另一个受管实例 → `live-owner`
 *      （PID 存活与否**只写进文案作诊断**，不影响结论：一律不回收）；
 *   6. 其余无法证明「旧写入者已停止」的情形 → `unsupported-auto-recovery`。
 *
 * UNVERIFIED：真实崩溃残留、跨机锁、PID 复用均未在运行时验证；本版本不提供自动恢复。
 */
export async function recoverAfterCrash(info: VaultInfo): Promise<CrashRecoveryOutcome> {
  if (!isPlainObject(info) || typeof info.vaultPath !== 'string' || typeof info.vaultId !== 'string') {
    throw new VaultError(VAULT_ERROR_CODES.vault_path_unsafe, 'recoverAfterCrash 需要合法的 VaultInfo');
  }
  // 路径链先校验（拒绝符号链接 / Windows 目录联接逃逸），再谈锁。
  const paths = vaultPathsFor(info.vaultPath);

  // vaultId 绑定：目录里的 vault.json 必须属于传入的 VaultInfo（防不同 Vault 数据混用）。
  if (fs.existsSync(paths.vaultJson)) {
    const document = readVaultJsonDocument(paths.vaultJson);
    if (document.vaultId.toLowerCase() !== info.vaultId.toLowerCase()) {
      throw new VaultError(
        VAULT_ERROR_CODES.vault_corrupt,
        'vault.json 的 vaultId 与传入的 VaultInfo 不一致，拒绝按错误身份做崩溃诊断',
      );
    }
  }

  const observed = readLockDocument(paths.lockFile, null);

  if (observed.state === 'missing') {
    return {
      recovered: false,
      action: 'no-lock',
      detail: '未发现 vault.lock：当前没有写入授权文件，无需诊断',
      lockOwnerKnown: true,
      lockOwnerId: null,
    };
  }
  if (observed.state === 'unreadable') {
    return {
      recovered: false,
      action: 'unknown-owner',
      detail: `vault.lock 存在但无法读取（${observed.reason}）：只读诊断不删除。${ACTIVE_LOCK_BLOCK_HINT}`,
      lockOwnerKnown: false,
      lockOwnerId: null,
    };
  }
  if (observed.state === 'unparsable') {
    return {
      recovered: false,
      action: 'unknown-owner',
      detail:
        `vault.lock 内容不可解析（文件年龄 ${observed.ageMs}ms，仅诊断）：只读诊断不删除，下次正常打开时将自动安全清理。`
        + ACTIVE_LOCK_BLOCK_HINT,
      lockOwnerKnown: false,
      lockOwnerId: null,
    };
  }
  if (observed.state === 'legacy') {
    return {
      recovered: false,
      action: 'unknown-owner',
      detail:
        `vault.lock 是旧格式锁（${observed.detail}）：只读诊断不删除，下次正常打开时将按存活与心跳规则安全升级。`
        + ACTIVE_LOCK_BLOCK_HINT,
      lockOwnerKnown: false,
      lockOwnerId: null,
    };
  }

  const holder = observed.document;
  const silenceMs = Date.now() - Date.parse(holder.heartbeatAt);
  const silenceText = Number.isFinite(silenceMs) && silenceMs >= 0
    ? `，心跳静默约 ${silenceMs}ms（失效阈值 ${LOCK_STALE_HEARTBEAT_MS}ms）`
    : '，心跳时间不可解析';

  if (holder.vaultId.length > 0 && holder.vaultId.toLowerCase() !== info.vaultId.toLowerCase()) {
    return {
      recovered: false,
      action: 'other-owner',
      detail: 'vault.lock 记录的 vaultId 与当前 Vault 不一致（锁属于其它 Vault 或目录被替换），保留不删',
      lockOwnerKnown: true,
      lockOwnerId: holder.lockOwnerId,
    };
  }
  const localHostname = safeHostname();
  if (holder.hostname.length > 0 && holder.hostname !== localHostname) {
    return {
      recovered: false,
      action: 'other-owner',
      detail:
        `vault.lock 由另一台主机（${holder.hostname}）写入：本机进程信息不可用于判定其写入者状态，保留不删`,
      lockOwnerKnown: true,
      lockOwnerId: holder.lockOwnerId,
    };
  }
  if (activeLockVaultIds.get(info.vaultId.toLowerCase()) === normalizeForCompare(paths.lockFile)) {
    return {
      recovered: false,
      action: 'live-owner',
      detail: 'vault.lock 由本进程持有且已登记为活跃锁（不是崩溃残留），保留不删',
      lockOwnerKnown: true,
      lockOwnerId: holder.lockOwnerId,
    };
  }

  const pidAlive = isProcessAliveForDiagnosticsOnly(holder.mainPid);
  return {
    recovered: false,
    action: pidAlive ? 'live-owner' : 'unsupported-auto-recovery',
    detail:
      `vault.lock 属于另一个受管实例（${describeHolderForDiagnostics(holder)}；`
      + `本机 PID ${String(holder.mainPid)} 存活探测=${pidAlive ? 'alive' : 'not-found'}）${silenceText}。`
      + ACTIVE_LOCK_BLOCK_HINT,
    lockOwnerKnown: true,
    lockOwnerId: holder.lockOwnerId,
  };
}
