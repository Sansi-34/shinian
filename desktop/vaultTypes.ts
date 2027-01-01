/**
 * 拾念 SHINIAN · DESKTOP-001A · Vault 工作空间类型与错误码
 * 归属：VAULT 工作流独占文件（契约 `docs/DESKTOP-001A-CONTRACT.md` §1）。
 *
 * 谁在用：
 *   - `desktop/vaultManager.ts`（运行时：目录契约、vault.json、排他锁、同步盘检测）；
 *   - `desktop/keyStore.ts`（运行时：主密钥托管、`mk1:` 指纹、后端降级）；
 *   - SHELL 工作流（`main.ts` / `preload.ts` / `ipcValidators.ts`）：**只引用类型与错误码**，
 *     用于 IPC 返回体与错误映射。SHELL 不修改本文件。
 *
 * 导入零副作用（硬约束）：
 *   本文件只声明 `interface` / `type` / `const` 与一个纯 `Error` 子类；
 *   不 import 任何模块，不读环境变量，不读文件，不建目录，不起定时器。
 *   `import` 本文件不会触碰磁盘、网络或进程状态。
 *
 * 安全约束：本文件永不出现主密钥、令牌、真实用户路径或个人信息；
 *   `masterKeyFingerprint` 是单向摘要（`mk1:` + sha256 hex），仅用于非敏感一致性比对。
 */

/** 当前产品支持的最高 `vault.json` 格式版本。更高版本必须拒绝打开（要求升级应用）。 */
export const VAULT_FORMAT_VERSION = 1 as const;

/** 当前数据库 schema 版本（由 CORE 的 `__shinian_migrations` 实际执行；Vault 层只记录不迁移）。 */
export const VAULT_SCHEMA_VERSION = 1 as const;

/** 本机 `app-config.json` 的配置版本。 */
export const APP_CONFIG_VERSION = 1 as const;

/** 主密钥固定字节数（AES-256 输入长度）。 */
export const MASTER_KEY_BYTES = 32 as const;

/** 主密钥指纹前缀。`mk1:` + sha256(masterKey) 的 64 位小写 hex。 */
export const FINGERPRINT_PREFIX = 'mk1:' as const;

/** 合法指纹字面形状。 */
export const FINGERPRINT_PATTERN = /^mk1:[0-9a-f]{64}$/;

/** `app-config.json` 里最近 Vault 列表的上限（超出按 lastOpenedAt 截断）。 */
export const MAX_RECENT_VAULTS = 10;

/** Vault 内部数据目录名（`<Vault>/.shinian`）。 */
export const SHINIAN_DIR_NAME = '.shinian';
export const VAULT_JSON_FILE_NAME = 'vault.json';
export const CONTROL_DB_FILE_NAME = 'control.sqlite';
export const TENANT_DB_FILE_NAME = 'tenant.sqlite';
export const ATTACHMENTS_DIR_NAME = 'attachments';
export const CACHE_DIR_NAME = 'cache';
export const BACKUPS_DIR_NAME = 'backups';
export const LOCKS_DIR_NAME = 'locks';
export const LOCK_FILE_NAME = 'vault.lock';
export const EXPORTS_DIR_NAME = 'exports';

/** OS `userData` 下的本机配置 / 密钥托管目录名（第 [6] / [7] 层，不随 Vault 迁移）。 */
export const APP_CONFIG_FILE_NAME = 'app-config.json';
export const KEYSTORE_DIR_NAME = 'keystore';

/**
 * Vault 层错误码常量。
 *
 * 契约 §5 要求「至少含」前 5 个；其余为 VAULT 工作流为「失败也要可读」而新增的加法项，
 * 均不替换、不覆盖任何既有错误码（`src/**` 与 `scripts/**` 的错误码完全不受影响）。
 */
export const VAULT_ERROR_CODES = {
  /** 锁已被存活进程持有 —— 拒绝打开/创建。 */
  vault_locked: 'vault_locked',
  /**
   * 锁的**所有者无法确认**（旧格式锁、缺 `lockOwnerId`、内容不可解析、读不出来）。
   *
   * DESKTOP-BOOT-003C FIX-C01：V0.1 **不再**自动回收任何无法证明旧写入者已停止的锁。
   * 这一类与 `vault_locked`（明确有持有者）分开命名，便于 SHELL/UI 给出不同文案，
   * 但两者**同样阻断**，同样不提供一键强制解锁。
   */
  vault_lock_owner_unknown: 'vault_lock_owner_unknown',
  /** `vault.json` 的 formatVersion 高于本应用支持版本 —— 要求升级应用。 */
  vault_format_unsupported: 'vault_format_unsupported',
  /** `vault.json` 缺失字段、JSON 损坏或字段非法 —— 拒绝当作有效 Vault。 */
  vault_corrupt: 'vault_corrupt',
  /** 恢复未完成，不能把不同时间点的数据库和附件作为同一工作空间打开。 */
  vault_restore_interrupted: 'vault_restore_interrupted',
  /** 加载到的主密钥与 Vault 记录的 `mk1:` 指纹不一致 —— 拒绝打开（可能是换机/密钥文件错配）。 */
  vault_fingerprint_mismatch: 'vault_fingerprint_mismatch',
  /** 派生路径链包含符号链接/目录联接、realpath 与字面不一致，或路径字面本身有歧义。 */
  vault_path_unsafe: 'vault_path_unsafe',
  /** 目标目录没有 `vault.json`（不是一个 Vault）。 */
  vault_not_found: 'vault_not_found',
  /** 目标目录已有 `vault.json`（拒绝覆盖既有 Vault）。 */
  vault_already_exists: 'vault_already_exists',
  /** 密钥文件不存在（`<userData>/keystore/<vaultId>.key.enc`）。 */
  vault_key_missing: 'vault_key_missing',
  /** 当前无法解开密钥信封（safeStorage 不可用且未提供口令、信封后端与当前环境不匹配等）。 */
  vault_key_unavailable: 'vault_key_unavailable',
  /** 传入的主密钥形状非法（非 Buffer 或长度 != 32）。 */
  vault_key_invalid: 'vault_key_invalid',
  /** 密钥信封内容损坏、口令错误或认证标签校验失败。 */
  vault_key_corrupt: 'vault_key_corrupt',
  /** 其余 I/O 失败（权限、磁盘、rename 失败等）。 */
  vault_io_error: 'vault_io_error',
} as const;

/** 错误码联合类型。 */
export type VaultErrorCode = (typeof VAULT_ERROR_CODES)[keyof typeof VAULT_ERROR_CODES];

/**
 * Vault 层统一错误。
 *
 * 只承载「错误码 + 可读说明 + 处理建议」，**绝不携带主密钥、令牌或文件正文**；
 * `toSafeJSON()` 的输出可直接进日志或 IPC 返回体。
 */
export class VaultError extends Error {
  public readonly code: VaultErrorCode;
  public readonly detail: readonly string[];
  public readonly causeCode: string | null;

  constructor(
    code: VaultErrorCode,
    message: string,
    detail: readonly string[] = [],
    causeCode: string | null = null,
  ) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
    this.detail = detail;
    this.causeCode = causeCode;
  }

  /** 供日志/UI 的安全投影：不含密钥、令牌、正文。 */
  public toSafeJSON(): {
    code: VaultErrorCode;
    message: string;
    detail: readonly string[];
    causeCode: string | null;
  } {
    return {
      code: this.code,
      message: this.message,
      detail: this.detail,
      causeCode: this.causeCode,
    };
  }
}

/** 同步盘类型（`unknown` 表示命中弱信号但无法判定具体产品）。 */
export type SyncFolderKind = 'onedrive' | 'icloud' | 'dropbox' | 'nutstore' | 'unknown';

/**
 * 同步盘检测结果。
 *
 * 契约 §5.3.4：命中即 `detected=true`，但**不阻塞**（是否弹窗由 SHELL 决定）。
 * `signals` / `matchedComponent` 仅用于日志与 UI 文案，非敏感。
 */
export interface SyncFolderDetection {
  detected: boolean;
  kind?: SyncFolderKind;
  /** 命中的证据（路径段名、环境变量根、标记文件等），供日志与用户说明。 */
  signals?: string[];
  /** 命中所在路径段或环境变量名（便于排查误报）。 */
  matchedComponent?: string;
}

/**
 * Vault 元信息（契约 §5.2）。
 *
 * `vaultPath` 是**校验后**的确定绝对路径（不是用户原始输入字符串）。
 */
export interface VaultInfo {
  /** uuid v4。 */
  vaultId: string;
  /** 绝对路径。 */
  vaultPath: string;
  /** 1 = 当前唯一支持版本。 */
  formatVersion: number;
  /** 当前 1。 */
  schemaVersion: number;
  /** `mk1:` + 64 hex，仅用于一致性比对。 */
  masterKeyFingerprint: string;
  label?: string;
  /** ISO8601。 */
  createdAt: string;
  /** 是否位于常见文件同步盘目录（多端同时写活跃 SQLite 会损坏数据库）。 */
  isSyncFolder: boolean;
  /** 加法字段：`isSyncFolder=true` 时命中的具体产品类型，供警告文案使用。 */
  syncFolderKind?: SyncFolderKind;
}

/** Vault 派生路径集合（契约 §5.2）。全部为校验后的确定绝对路径。 */
export interface VaultPaths {
  vaultRoot: string;
  shinianDir: string;
  vaultJson: string;
  controlDb: string;
  tenantDb: string;
  attachmentsDir: string;
  cacheDir: string;
  backupsDir: string;
  locksDir: string;
  lockFile: string;
  exportsDir: string;
}

/**
 * `<Vault>/.shinian/vault.json` 的磁盘结构（数据层的「域契约」，见
 * `docs/DESKTOP-001A-VAULT-CONTRACT.md`）。
 *
 * **字段白名单即安全边界**：这里（以及写入代码）不得出现任何密钥、令牌、正文、用户内容。
 */
export interface VaultJsonDocument {
  vaultId: string;
  formatVersion: number;
  schemaVersion: number;
  masterKeyFingerprint: string;
  label?: string;
  createdAt: string;
  updatedAt: string;
  /** 创建/最近一次打开时命中的同步盘提示（仅提示，不影响可用性）。 */
  isSyncFolder: boolean;
  /** 固定标记，便于未来迁移时区分写入方；不含版本以外的任何运行期信息。 */
  writtenBy: 'shinian-desktop';
}

/**
 * 当前锁文件格式版本（DESKTOP-BOOT-003C FIX-C02）。
 *
 * - `2`：**唯一**可被本版本判定为「有明确所有者」的格式（含 `lockOwnerId`）；
 * - `1`（以及任何缺失 `lockOwnerId` 的锁）：一律按「未知所有者」处理 ——
 *   只作为诊断信息读取，**永不**据此回收，也**永不**被当作本进程自己的锁。
 */
export const LOCK_FORMAT_VERSION = 2 as const;

/**
 * `<Vault>/.shinian/locks/vault.lock` 的磁盘结构（DESKTOP-BOOT-003C FIX-C02）。
 *
 * **字段语义（不可混淆）**：
 *  - `lockOwnerId`：不可预测的所有者标识（每次取锁随机生成），是**唯一**的所有权判据
 *    （心跳、释放、回收复核、会话切换全部按它比对，绝不按 PID）；
 *  - `mainInstanceId` / `generation`：写入授权的持久化身份，用于跨 Main 重启识别「谁授权的写入」；
 *  - `coreInstanceId` / `corePid`：Core 侧身份（fork 尚未返回时为 `null`，可后续回调补写）；
 *  - `mainPid` / `createdAt` / `heartbeatAt` / `hostname`：**仅诊断**。
 *    它们**不是**退出证明：PID 会复用、心跳会静默、hostname 只说明机器。
 *
 * 不敏感：只含进程与时间信息，不含密钥、令牌、正文、用户内容。
 */
export interface VaultLockDocument {
  readonly lockFormatVersion: number;
  readonly vaultId: string;
  readonly lockOwnerId: string;
  readonly mainInstanceId: string;
  readonly generation: number;
  readonly mainPid: number;
  readonly coreInstanceId: string | null;
  readonly corePid: number | null;
  readonly createdAt: string;
  readonly heartbeatAt: string;
  readonly hostname: string;
}

/** 取锁时由 SHELL 提供的写入授权身份（缺省由 VAULT 层随机生成 `lockOwnerId`）。 */
export interface VaultLockOwnerIdentity {
  /** 不可预测的所有者标识；缺省 = `randomBytes(24).toString('hex')`。 */
  readonly lockOwnerId?: string;
  /** Main 实例标识（进程启动时生成，跨 Vault 复用）。 */
  readonly mainInstanceId: string;
  /** Vault 生命周期代次（每次切换/重开递增）。 */
  readonly generation: number;
  /** fork 已返回时的 Core 身份（可为 null）。 */
  readonly coreInstanceId?: string | null;
  readonly corePid?: number | null;
}

/**
 * 锁所有者判定结果（只读分类，不产生任何写操作）。
 *
 * - `ours`：`lockOwnerId` 与本进程当前持有的所有权完全一致；
 * - `foreign`：格式可识别、但属于**另一个**所有者（含本机另一个 Main、另一台主机）；
 * - `unknown-format`：旧格式（`lockFormatVersion !== 2` 或缺 `lockOwnerId`）；
 * - `unknown-owner`：文件存在但读不出来 / 内容不可解析 —— 对所有者一无所知。
 */
export type VaultLockOwnerState = 'ours' | 'foreign' | 'unknown-format' | 'unknown-owner';

/** 释放锁的结果（FIX-C03：锁释放必须与「进程退出」「数据库关闭」分别记录）。 */
export interface VaultLockReleaseResult {
  /** 锁文件确已删除，或本来就已不存在。 */
  readonly released: boolean;
  /** 释放前复核到的锁是否仍属于本所有者。 */
  readonly ownerMatched: boolean;
  /** 非敏感说明，可直接进日志/UI。 */
  readonly detail: string;
}

/** 排他锁句柄。`release()` 必须幂等（重复调用返回同一结论），且负责清理心跳定时器。 */
export interface VaultLockHandle {
  /** 本句柄的所有者标识（不可预测，随机生成）。 */
  readonly lockOwnerId: string;
  /** 锁文件绝对路径（只读诊断用）。 */
  readonly lockFile: string;
  /**
   * 订阅「**运行期**失去锁所有权」事件（ARCH-001C）。
   *
   * 为什么必须有它：心跳每 10s 复核一次 `lockOwnerId`，一旦发现锁已被他人接管，
   * 旧实现只停止心跳 + 写一条诊断字符串——**上层完全无从得知**，
   * Core 会继续在别人的锁下写入，构成双写入者。
   *
   * 契约：
   *  - 只在**已经成功持有锁之后**丢失时触发（取锁阶段的失败走抛错）；
   *  - 每个 handle 只会触发一次（幂等），多个监听者都会被通知；
   *  - 永不因为「锁文件不存在」以外的方式误触发（不可判定时按丢失处理，fail-closed）；
   *  - 触发**不删除任何文件**，也绝不覆盖他人锁。
   */
  onOwnershipLost(listener: (detail: string) => void): void;
  /**
   * 绑定/更新 Core 侧身份（fork 返回后调用；`corePid` 可获得时写入）。
   *
   * 只写诊断字段，**不改变**所有权（`lockOwnerId` 不随之变化）。
   * 复核到锁已不属于本所有者时静默不写（并停止心跳），绝不覆盖他人锁。
   */
  updateCoreBinding(binding: {
    readonly coreInstanceId: string | null;
    readonly corePid: number | null;
  }): void;
  /** 心跳是否仍在运行（诊断用）。 */
  isHeartbeatActive(): boolean;
  /** 按 `lockOwnerId` 复核后删除锁；幂等。 */
  release(): Promise<VaultLockReleaseResult>;
}

/**
 * 最近打开的 Vault 引用（第 [6] 层本机配置，**严格非敏感**）。
 *
 * 字段名由 Lead 定稿（2026-11-30 裁决），SHELL 与 VAULT 共用这一份定义，不得另造第二份。
 */
export interface AppConfigVaultRef {
  vaultId: string;
  vaultPath: string;
  label?: string;
  /** ISO8601。 */
  lastOpenedAt?: string;
}

/**
 * OS `userData/app-config.json` 内容（第 [6] 层「用户本机配置」）。
 *
 * **字段逐字由 Lead 定稿，不得自造**：
 * ```ts
 * { formatVersion: 1; activeVaultPath: string | null; vaults: AppConfigVaultRef[];
 *   window?: { width: number; height: number; x?: number; y?: number };
 *   theme?: string | null; timezone?: string | null; lastBackupAt?: string | null }
 * ```
 *
 * 严格非敏感：主密钥、令牌、provider 凭据、任何正文一律禁止出现。
 * 非敏感指纹 `masterKeyFingerprint` 只存在于 Vault 内的 `vault.json`（第 [1]/[7] 层边界），不在本文件。
 */
export interface AppConfig {
  formatVersion: 1;
  activeVaultPath: string | null;
  vaults: AppConfigVaultRef[];
  window?: { width: number; height: number; x?: number; y?: number };
  theme?: string | null;
  timezone?: string | null;
  lastBackupAt?: string | null;
}

/**
 * `loadAppConfig` 的返回（Lead 定稿形式）。
 *
 * `recovered=true` 表示文件缺失、JSON 损坏或存在非法字段：**已回落默认值，上层可提示但不允许崩溃**。
 * `reason` 只含非敏感技术原因，可直接展示/记录日志。
 */
export interface LoadAppConfigResult {
  config: AppConfig;
  recovered: boolean;
  reason?: string;
}

/** 主窗口默认尺寸（首次启动 / `window` 字段非法时的回落值）。 */
export const DEFAULT_WINDOW_GEOMETRY = { width: 1360, height: 900 } as const;

/** 窗口几何合法范围（防止读到损坏配置后拉起不可见/超宽窗口）。 */
export const WINDOW_GEOMETRY_LIMITS = {
  minWidth: 640,
  maxWidth: 10000,
  minHeight: 480,
  maxHeight: 10000,
  maxOffset: 100000,
} as const;

/**
 * 构造默认 `AppConfig`。
 *
 * 回落值严格等于 Lead 定稿：`{ formatVersion: 1, activeVaultPath: null, vaults: [] }`。
 * 每次返回**全新对象**（避免共享可变状态），模块导入期不读时钟/不读配置。
 */
export function defaultAppConfig(): AppConfig {
  return { formatVersion: 1, activeVaultPath: null, vaults: [] };
}

/* ==========================================================================
 * DESKTOP-001BC 加法（契约 §3.5 / §5.2，逐字对齐 SHELL 与 FRONTEND）
 * ========================================================================== */

/**
 * 最近工作空间条目（契约 §3.5，`getRecentVaults()` / `DesktopState.workspace.recent` 的载荷）。
 *
 * 来源**只有** `<userData>/app-config.json` 的 `vaults`：不含任何目录扫描结果。
 * `pathExists` / `recognized` 只由**单层 `lstat` + `.shinian/vault.json` 存在性**得出，
 * 不做递归、不列父目录、不列用户主目录（契约 §5.3.9）。
 */
export interface RecentVaultEntry {
  readonly vaultId: string;
  readonly vaultPath: string;
  readonly label?: string;
  /**
   * ISO8601。**缺失时回落空串 `''`**（该字段不可空，`listRecentVaults` 契约如此，Lead 2026-11-30 裁决保持现状）——
   * 调用方必须把 `''` 视为「时间未知 = 最旧」，不得用于时间展示或排序键。
   */
  readonly lastOpenedAt: string;
  /** 该路径当前是否仍存在（仅 lstat 本层，不递归扫描）。 */
  readonly pathExists: boolean;
  /** 是否仍能识别为合法 Vault（存在 .shinian/vault.json）。 */
  readonly recognized: boolean;
  readonly isSyncFolder: boolean;
}

/**
 * `probeVaultDirectory()` 的分类结果（契约 §3.5 / §5.2）。
 *
 * - `absent`：路径不存在（可安全用于新建 Vault）；
 * - `empty`：目录存在且为空；
 * - `existing-vault`：存在 `.shinian/vault.json`（注意：`vault.json` 损坏时**同样**归此类，
 *   由 `reason` 说明——绝不能把它当成「可覆盖的新目录」）；
 * - `foreign-dir`：目录存在、非空，但不是拾念 Vault（含「有 `.shinian` 却缺 `vault.json`」）；
 * - `incompatible-newer`：是拾念 Vault，但 `formatVersion` 高于本应用支持版本（要求升级应用）。
 */
export type VaultDirectoryKind = 'absent' | 'empty' | 'existing-vault' | 'foreign-dir' | 'incompatible-newer';

/** 目录探测结果（契约 §3.5）。`formatVersion` 仅在能读到 `vault.json` 时回填。 */
export interface VaultDirectoryProbe {
  readonly kind: VaultDirectoryKind;
  readonly dirPath: string;
  readonly formatVersion: number | null;
  readonly reason: string;
}
