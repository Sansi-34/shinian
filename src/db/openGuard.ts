/**
 * 拾念 SHINIAN · DESKTOP-BOOT-003C FIX-C05 · 数据库「打开前」只读门禁
 *
 * ============================================================================
 * 一、这个文件解决什么
 * ============================================================================
 * 现状（改造前）：`src/db/db.ts#initDatabase()` 在 `openDatabase()` 里第一件事就是
 * `PRAGMA journal_mode = WAL` —— **这就是对用户 Vault 的第一次写入**。
 * 于是「资源不完整」「schema 需要升级」「密钥不对」这些致命问题，全都发生在
 * **已经碰过用户的库之后**才发现；`runMigrations()` 里那条桌面模式拒绝逻辑同样是
 * 「打开之后」才判断。
 *
 * FIX-C05 的做法：在**任何 SQLite 连接被创建之前**，用**纯只读**方式把该 Vault
 * 走一遍，任何一条不满足就抛 `DatabaseOpenRejected` 且**一个字节都不写**。
 *
 * ============================================================================
 * 二、本轮边界（必须遵守，勿越界）
 * ============================================================================
 * 本轮**不实现升级迁移系统**。只允许打开两类库：
 *
 *   1. **全新库**：文件不存在 / 0 字节 / 没有任何用户表 / 没有 `_migrations` 记录；
 *   2. **已知且与当前候选兼容的库**：`_migrations` 已应用的名字集合**恰好等于**
 *      当前迁移目录里 `.sql` 文件名集合（一个不能多、一个不能少，且顺序前缀一致）。
 *
 * 其余一律拒绝。特别地：**「有待应用迁移」= 需要升级 = 本轮拒绝**
 * （`db_upgrade_not_supported`），绝不静默升级用户数据库。
 *
 * ============================================================================
 * 三、检查顺序（固定，任一失败立即抛出，不做后续检查）
 * ============================================================================
 *   ① 迁移资源完整性：两套目录（`migrationsDir` / `controlMigrationsDir`）都查
 *      —— 目录存在 / 是目录 / 有 `.sql`（`migrations_missing`）
 *      —— 全部 `.sql` 非空且可读（`sql_incomplete`）
 *      —— `meta/_journal.json` **存在时**必须可解析（`migration_journal_missing`）
 *         且它声明的每个 tag 都要有对应 `.sql`（`sql_incomplete`）；
 *         **不存在则不拒绝**，只记诊断（见下方「journal 策略」，DESKTOP-BOOT-003C 裁决）
 *   ② `vault.json` 版本与身份（`vault_json_missing` / `vault_format_unsupported` /
 *      `vault_schema_unsupported`）
 *   ③ 既有库的迁移历史（`db_migration_history_unknown` / `db_upgrade_not_supported` /
 *      `db_unreadable`）
 *   ④ 密钥状态与指纹（`db_key_state_unknown` / `db_fingerprint_mismatch`）
 *
 * 顺序是安全属性的一部分：资源不完整时连「库能不能读」都不该回答。
 *
 * ============================================================================
 * 四、为什么是「只读」而不是「先看再看」
 * ============================================================================
 * 既有库一律用 `new Database(file, { readonly: true, fileMustExist: true })` 打开，
 * 只读 `sqlite_master` 与 `_migrations`，读完即 `close()`。
 * **任何异常一律转成 `db_unreadable`**，绝不降级为「当作空库」（那是把损坏的库
 * 当新库覆盖的经典数据事故路径）。
 *
 * 已知风险（UNVERIFIED，本轮不运行验证）：WAL 模式的库若残留 `-wal` 且 `-shm`
 * 缺失/不可写，SQLite 的只读打开可能失败 —— 此时会 fail closed 成 `db_unreadable`
 * （宁可拒绝，也不改成 `immutable=1` 读可能过期的快照）。
 *
 * ============================================================================
 * 五、契约里未单列的情形如何归类（fail closed，不新增错误码）
 * ============================================================================
 * 外部验收脚本按**字面**断言下列 11 个拒绝码，因此本文件**只使用这 11 个码**，
 * 对边界情形做如下归类（detail 里用稳定的附加标记说明具体原因）：
 *   - `vault.json` 读不出来 / 不是 JSON / 不是对象 / 关键字段缺失或形状非法
 *     → `vault_json_missing`（detail: `vault_json_unreadable` / `vault_json_invalid` /
 *       `vault_id_invalid` / `vault_master_key_fingerprint_invalid`）；
 *   - `expectedVaultId` 与 `vault.json#vaultId` 不一致
 *     → `db_fingerprint_mismatch`（detail: `vault_id_mismatch`）——身份维度的一致性比对；
 *   - 调用方自带的 `masterKeyFingerprint` 与 `vault.json` 记录的指纹不一致
 *     → `db_fingerprint_mismatch`（detail: `caller_fingerprint_mismatch`）；
 *   - 迁移目录 journal 内部字段非法（tag 非字符串 / 重复 / `entries` 非数组）
 *     → `migration_journal_missing`（等于「不可解析」）。
 *
 * ============================================================================
 * 五之二、journal 策略（DESKTOP-BOOT-003C 裁决，**已知技术债**）
 * ============================================================================
 * 契约字面要求「journal 声明的 tag 集合与 `.sql` 文件名集合必须一致」。但现有候选资源
 * 本身不满足该条件：
 *   - `drizzle/control-migrations/` **没有** `meta/_journal.json`；
 *   - `drizzle/migrations/meta/_journal.json` 只声明 8 条，目录里有 29 个 `.sql`
 *     （0008+ 全是手写迁移，从未回写 journal）。
 * 若按字面严格实现，**任何**库都打不开（含全新合成 Vault），与本轮目标冲突。
 * 因此本文件的实际口径是：
 *   - **已知序列的真源 = 迁移目录内排序后的 `.sql` 集合**（这也正是 `runMigrations()`
 *     实际执行的东西）；③ 的「已应用集合必须恰好等于候选集合」按它判定；
 *   - journal 退化为**附加自洽校验**：`sql_incomplete` 只在
 *     「journal 声明的 tag 没有对应 `.sql`」时触发；反向的「多出未声明的 `.sql`」
 *     只记录在 `MigrationResourceSummary.journalIssue`（诊断，不阻断）；
 *   - journal 缺失只在「存在但不可解析」时以 `migration_journal_missing` 拒绝。
 * 恢复严格口径只需改 `inspectMigrationResources()` 的 journal 段：把「缺失只记诊断」
 * 改回抛 `migration_journal_missing`，并在 `undeclared` 非空时抛 `sql_incomplete`（约 6 行）。
 *
 * ============================================================================
 * 六、安全约束
 * ============================================================================
 * - 不打印、不抛出主密钥、令牌、SQL 正文、库文件内容；
 * - `detail` 里**允许**出现绝对路径（诊断必需，属于用户自己的机器信息），
 *   但永不出现密钥/令牌/加密字段明文；
 * - `toSafeJSON()` 的输出可直接进日志或 IPC 回执；
 * - 本模块**不做任何写操作**：不 mkdir、不建库、不写文件、不跑迁移。
 *
 * 状态：UNVERIFIED（本轮不运行）—— 仅 `tsc --noEmit` 静态检查，未真实打开任何数据库。
 */

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import Database from 'better-sqlite3';
import type { KeyProvider } from '../core/runtimeConfig';

/* ==========================================================================
 * 契约常量
 *
 * 刻意**不** import `desktop/vaultTypes.ts`：
 *   1. `tsconfig.core.json` 的 `rootDir` 是 `src`，跨目录 import 会触发 TS6059；
 *   2. VAULT 工作流正在并行改 desktop/**，Core 侧不该被它的文件形状绑住。
 * 因此这里保留一份**最小子集**并与 `desktop/vaultTypes.ts` 手工对齐：
 *   `VAULT_FORMAT_VERSION = 1` / `VAULT_SCHEMA_VERSION = 1` / `FINGERPRINT_PATTERN`。
 * 变更这两处版本号时必须两边同时改（VAULT 与 CORE 的版本握手靠它）。
 * ========================================================================== */

/** 本应用支持的最高 `vault.json` 格式版本。 */
export const SUPPORTED_VAULT_FORMAT_VERSION = 1 as const;
/** 本应用支持（且唯一接受）的 `vault.json` schema 版本。 */
export const SUPPORTED_VAULT_SCHEMA_VERSION = 1 as const;
/** `mk1:` + sha256(masterKey) 的 64 位小写 hex（与 `desktop/vaultTypes.ts` 一致）。 */
const VAULT_FINGERPRINT_PATTERN = /^mk1:[0-9a-f]{64}$/;
/** Vault 内部数据目录名。 */
const SHINIAN_DIR_NAME = '.shinian';
/** Vault 元信息文件名。 */
const VAULT_JSON_FILE_NAME = 'vault.json';
/** drizzle 迁移 journal 的相对路径。 */
const JOURNAL_RELATIVE_PATH = path.join('meta', '_journal.json');
/** 迁移记录表名（`runMigrations()` 写在每个库自己的库里）。 */
const MIGRATIONS_TABLE = '_migrations';

/* ==========================================================================
 * 公开类型
 * ========================================================================== */

/**
 * 拒绝码（**逐字**固定，外部验收脚本按这些字符串断言，不得改写）。
 *
 * - `vault_json_missing`         桌面模式下找不到（或读不出可用的）`vault.json`
 * - `vault_format_unsupported`   `formatVersion` 高于当前支持版本（或非正整数）
 * - `vault_schema_unsupported`   `schemaVersion` 与当前支持版本不一致
 * - `migrations_missing`         迁移目录不存在 / 不是目录 / 没有任何 `.sql`
 * - `migration_journal_missing`  `meta/_journal.json` 存在但不可解析（缺失不拒绝，见「journal 策略」；
 *                                若契约改为必需，则缺失亦用本码）
 * - `sql_incomplete`             journal 声明的某个 tag 没有对应 `.sql`，或某个 `.sql`
 *                                为空/不可读（候选序列里每一个 `.sql` 都校验）
 * - `db_migration_history_unknown` 有用户表却没有 `_migrations`；`_migrations` 里有当前
 *                                资源中不存在的名字；已应用集合不是已知序列的前缀
 * - `db_upgrade_not_supported`   存在待应用迁移（需要升级，而本轮不支持升级）
 * - `db_key_state_unknown`       库已存在且非空，但 `keyProvider` 缺失或取不到指纹
 * - `db_fingerprint_mismatch`    `keyProvider` 指纹与 `vault.json` 记录不一致
 * - `db_unreadable`              以只读方式打开既有库失败（任何原因）
 */
export type OpenGuardCode =
  | 'vault_json_missing'
  | 'vault_format_unsupported'
  | 'vault_schema_unsupported'
  | 'migrations_missing'
  /* DESKTOP-BOOT-003D FIX-05 追加：独立于目录枚举的预期迁移资源清单 */
  | 'migration_manifest_missing'
  | 'migration_manifest_mismatch'
  /** 两侧数据库只有一侧存在（既不是新建，也不是可确认的既有 Vault）。 */
  | 'db_side_missing'
  /** 数据库路径不能证明落在 Vault 目录内（路径别名 / 目录联接 / 越界）。 */
  | 'db_path_outside_vault'
  | 'migration_journal_missing'
  | 'sql_incomplete'
  | 'db_migration_history_unknown'
  | 'db_upgrade_not_supported'
  | 'db_key_state_unknown'
  | 'db_fingerprint_mismatch'
  | 'db_unreadable';

/**
 * 门禁入参。
 *
 * 字段刻意与 `DatabaseRuntimeOptions` 的**子集**同名，因此调用方可以直接
 * `assertOpenableBeforeWrite({ ...requested, ... })`（`db.ts` 即如此）。
 */
export interface OpenGuardInput {
  /** 控制库绝对路径（`<Vault>/.shinian/control.sqlite`）。 */
  readonly controlDbPath: string;
  /** 默认租户库绝对路径（`<Vault>/.shinian/tenant.sqlite`）。 */
  readonly tenantDbPath: string;
  /** 业务（租户库）迁移目录。 */
  readonly migrationsDir: string;
  /** 控制库迁移目录。 */
  readonly controlMigrationsDir: string;
  /**
   * `<Vault>/.shinian/vault.json` 的绝对路径。
   * 缺省时按 `path.dirname(controlDbPath)/vault.json` 推导（桌面两端固定同目录）。
   */
  readonly vaultJsonPath?: string | null;
  /** 主密钥提供者。既有非空库必须能取到指纹，否则 `db_key_state_unknown`。 */
  readonly keyProvider?: KeyProvider | null;
  /**
   * 调用方**已经取到**的 `keyProvider` 指纹（`mk1:...`）。
   * 提供时与 `keyProvider.getMasterKeyFingerprint()` 二选一即可，优先使用本字段
   * （避免门禁里再调一次外部实现）。
   */
  readonly keyProviderFingerprint?: string | null;
  /**
   * 调用方声称的「Vault 应记录的指纹」。`null`/缺省 = 不声明，
   * 由本模块自己从 `vault.json` 读取并比对。
   */
  readonly masterKeyFingerprint?: string | null;
  /**
   * 期望的 Vault 身份。`null`/缺省 = 不校验（`db.ts` 传 null）。
   * 非 null 且与 `vault.json#vaultId` 不一致 → `db_fingerprint_mismatch`。
   */
  readonly expectedVaultId?: string | null;
  /**
   * 桌面端受控增量升级开关（默认 false，fail closed）。
   *
   * 仅当桌面壳已完成升级前快照且确认无其它写入者运行时才显式传 `true`：
   *  - 仍强制校验迁移清单 SHA-256、vault.json 版本/身份、路径包含、有序前缀、双库齐全与主密钥指纹；
   *  - 仅对「已应用迁移是候选序列的合法有序真前缀」返回 `state: 'upgradeable'` 放行，
   *    其余未知迁移/乱序/高版本依然一律拒绝。
   */
  readonly allowPendingMigrations?: boolean;
}

/** 单套迁移资源的体检结论（非敏感：只有计数与目录）。 */
export interface MigrationResourceSummary {
  readonly dir: string;
  /** 目录里 `.sql` 文件数。 */
  readonly sqlFiles: number;
  /** journal 声明的 tag 数（无 journal 时为 0）。 */
  readonly journalTags: number;
  /**
   * 是否存在可解析的 `meta/_journal.json`。
   *
   * DESKTOP-BOOT-003C 裁决：**journal 不是本轮的唯一真源**。
   * 现有候选里 `drizzle/control-migrations/` 没有 journal，
   * `drizzle/migrations/meta/_journal.json` 只声明了 8 条而目录有 29 个 `.sql`（既有技术债）。
   * 因此：有 journal 就必须自洽（声明无对应 SQL → `sql_incomplete`），
   * 没有 journal 不拒绝，只在这里如实标注，并由「排序后的 `.sql` 集合」作为已知序列。
   */
  readonly journalPresent: boolean;
  /** journal 自洽性诊断（`absent` / `ok` / `sql_without_journal_tag:<n>` / …）。 */
  readonly journalIssue: string | null;
  /** 预期清单登记的文件数（DESKTOP-BOOT-003D FIX-05）。 */
  readonly expectedFiles: number;
  /** 实际通过"存在 + 字节数 + sha256"核对的条目数。 */
  readonly expectedVerified: number;
}

/** 单个既有库的体检结论。 */
export type DatabaseGuardState =
  /** 文件不存在 / 0 字节 / 没有用户表也没有 `_migrations` → 全新库。 */
  | 'absent'
  /** 文件存在但没有任何用户表、也没有迁移记录 → 视同全新库。 */
  | 'empty'
  /** 已应用集合恰好等于当前候选集合 → 已知且兼容。 */
  | 'compatible'
  /** 已应用集合是当前候选集合的合法有序真前缀，且调用方显式授权受控升级。 */
  | 'upgradeable';

export interface DatabaseGuardConclusion {
  readonly label: 'control' | 'tenant';
  readonly path: string;
  readonly state: DatabaseGuardState;
  /** `_migrations` 里已应用的名字数。 */
  readonly appliedCount: number;
  /** 当前候选（迁移目录内 `.sql` 排序后）的名字数。 */
  readonly candidateCount: number;
}

/** 通过门禁后的体检报告（可安全进日志/回执：无密钥、无令牌、无正文）。 */
export interface OpenGuardReport {
  readonly vaultJsonPath: string;
  readonly vaultId: string;
  readonly formatVersion: number;
  readonly schemaVersion: number;
  readonly migrations: {
    readonly tenant: MigrationResourceSummary;
    readonly control: MigrationResourceSummary;
  };
  readonly databases: readonly DatabaseGuardConclusion[];
  /** 是否真的做了「密钥指纹 vs vault.json 指纹」的一致性比对（无既有非空库时为 false）。 */
  readonly fingerprintChecked: boolean;
}

/* ==========================================================================
 * 拒绝异常
 * ========================================================================== */

/**
 * 打开前门禁拒绝。
 *
 * 刻意**不**继承/复用 `VaultError`（VAULT 工作流的类型）：Core 数据层的拒绝码是
 * 独立契约，跨工作流继承会让两边的码空间互相污染。
 */
export class DatabaseOpenRejected extends Error {
  public readonly code: OpenGuardCode;
  public readonly detail: readonly string[];

  constructor(code: OpenGuardCode, message: string, detail: readonly string[] = []) {
    super(message);
    this.name = 'DatabaseOpenRejected';
    this.code = code;
    this.detail = detail;
  }

  /** 供日志/UI/IPC 的安全投影：只有码、文案与诊断明细，绝不含密钥或正文。 */
  public toSafeJSON(): {
    code: OpenGuardCode;
    message: string;
    detail: readonly string[];
  } {
    return { code: this.code, message: this.message, detail: this.detail };
  }
}

function reject(
  code: OpenGuardCode,
  message: string,
  detail: readonly string[] = [],
): DatabaseOpenRejected {
  return new DatabaseOpenRejected(code, message, detail);
}

/* ==========================================================================
 * 小工具（全部纯函数 / 只读）
 * ========================================================================== */

/** 从异常里取一个**可安全记录**的错误码（不含路径、SQL、正文）。 */
function safeErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null) {
    const code = (err as { readonly code?: unknown }).code;
    if (typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  }
  if (err instanceof Error && typeof err.name === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(err.name)) {
    return err.name;
  }
  return 'unknown';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** 目录内 `.sql` 文件名（排序后 = 候选迁移序列）。 */
function listSqlFiles(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

/* ==========================================================================
 * ① 迁移资源完整性
 * ========================================================================== */

/**
 * 读并校验一套迁移资源（存在性 + journal + SQL 自洽）。
 *
 * 任何失败都抛 `DatabaseOpenRejected`；返回的是**候选序列**（排序后的 `.sql` 名字），
 * ③ 用它作为「这个库应该长什么样」的唯一判据。
 */
function inspectMigrationResources(
  label: 'tenant' | 'control',
  dir: string,
): { summary: MigrationResourceSummary; sqlFiles: readonly string[] } {
  if (!isNonEmptyString(dir)) {
    throw reject('migrations_missing', `[open-guard] 拒绝打开：${label} 迁移目录未提供。`, [
      `label=${label}`,
      'reason=path_unset',
    ]);
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(dir);
  } catch (err: unknown) {
    throw reject('migrations_missing', `[open-guard] 拒绝打开：${label} 迁移目录不存在。`, [
      `label=${label}`,
      `dir=${dir}`,
      `reason=${safeErrorCode(err)}`,
    ]);
  }
  if (!stat.isDirectory()) {
    throw reject('migrations_missing', `[open-guard] 拒绝打开：${label} 迁移目录不是目录。`, [
      `label=${label}`,
      `dir=${dir}`,
      'reason=not_a_directory',
    ]);
  }

  let sqlFiles: string[];
  try {
    sqlFiles = listSqlFiles(dir);
  } catch (err: unknown) {
    throw reject('migrations_missing', `[open-guard] 拒绝打开：${label} 迁移目录无法列出内容。`, [
      `label=${label}`,
      `dir=${dir}`,
      `reason=${safeErrorCode(err)}`,
    ]);
  }
  if (sqlFiles.length === 0) {
    throw reject('migrations_missing', `[open-guard] 拒绝打开：${label} 迁移目录没有任何 .sql 迁移。`, [
      `label=${label}`,
      `dir=${dir}`,
      'reason=no_sql_files',
    ]);
  }

  // ---- journal：存在才要求自洽；缺失只记诊断（DESKTOP-BOOT-003C 裁决）------------
  //
  // 为什么放宽「journal 必须存在」：现有候选资源本身不满足该条件
  // （`drizzle/control-migrations/` 无 journal；`drizzle/migrations/meta/_journal.json`
  //  只声明 8 条而目录有 29 个 `.sql`）。若按字面严格实现，**任何**库都打不开，
  // 包括全新合成 Vault —— 那与本轮「优先保证正常启动与停机」的目标冲突。
  // 因此：journal 是**附加自洽校验**；已知序列的真源是「迁移目录内排序后的 .sql 集合」
  // （这也正是 `runMigrations()` 实际执行的东西）。
  const journalPath = path.join(dir, JOURNAL_RELATIVE_PATH);
  let journalPresent = false;
  let journalIssue: string | null = null;
  let journalTags: string[] = [];
  let journalRaw: string | null = null;
  try {
    journalRaw = fs.readFileSync(journalPath, 'utf8');
    journalPresent = true;
  } catch (err: unknown) {
    // DESKTOP-BOOT-003D FIX-05：**只有 ENOENT 才算"没有 journal"**。
    // 旧实现把权限/占用/IO 失败统统当成 absent，于是「读不出 journal」被静默降级为
    // 「没有 journal 也能放行」，与"必要元数据不可读即拒绝"直接冲突。
    const code = safeErrorCode(err);
    if (code !== 'ENOENT') {
      throw reject(
        'migration_journal_missing',
        `[open-guard] 拒绝打开：${label} 迁移资源的 meta/_journal.json 存在但无法读取。`,
        [`label=${label}`, `journal=${journalPath}`, `reason=${code}`],
      );
    }
    journalPresent = false;
    journalIssue = 'absent';
  }

  if (journalPresent && journalRaw !== null) {
    let journalParsed: unknown;
    try {
      journalParsed = JSON.parse(journalRaw);
    } catch {
      throw reject(
        'migration_journal_missing',
        `[open-guard] 拒绝打开：${label} 迁移资源的 meta/_journal.json 不可解析。`,
        [`label=${label}`, `journal=${journalPath}`, 'reason=json_parse_failed'],
      );
    }
    const entries = (journalParsed as { readonly entries?: unknown } | null)?.entries;
    if (!Array.isArray(entries)) {
      throw reject(
        'migration_journal_missing',
        `[open-guard] 拒绝打开：${label} 迁移资源的 meta/_journal.json 缺少 entries 数组。`,
        [`label=${label}`, `journal=${journalPath}`, 'reason=entries_not_array'],
      );
    }
    for (const entry of entries) {
      const tag = (entry as { readonly tag?: unknown } | null)?.tag;
      if (!isNonEmptyString(tag)) {
        throw reject(
          'migration_journal_missing',
          `[open-guard] 拒绝打开：${label} 迁移资源的 journal 存在非法 tag。`,
          [`label=${label}`, `journal=${journalPath}`, 'reason=tag_invalid'],
        );
      }
      journalTags.push(tag);
    }
    if (new Set(journalTags).size !== journalTags.length) {
      throw reject(
        'migration_journal_missing',
        `[open-guard] 拒绝打开：${label} 迁移资源的 journal 存在重复 tag。`,
        [`label=${label}`, `journal=${journalPath}`, 'reason=tag_duplicated'],
      );
    }

    // (a) journal 声明的每个 tag 必须有对应的 .sql（缺失 → `sql_incomplete`）。
    const sqlSetForJournal = new Set(sqlFiles);
    for (const tag of journalTags) {
      const fileName = `${tag}.sql`;
      if (!sqlSetForJournal.has(fileName)) {
        throw reject(
          'sql_incomplete',
          `[open-guard] 拒绝打开：${label} 迁移资源缺少 journal 声明的 SQL（${fileName}）。`,
          [`label=${label}`, `dir=${dir}`, `missing=${fileName}`, `reason=journal_tag_without_sql`],
        );
      }
    }
    // (b) 目录里多出 journal 未声明的 .sql **不算失败**（既有资源即如此），只记诊断。
    const journalSet = new Set(journalTags);
    const undeclared = sqlFiles.filter((f) => !journalSet.has(f.slice(0, -'.sql'.length)));
    journalIssue = undeclared.length === 0 ? 'ok' : `sql_without_journal_tag:${undeclared.length}`;
  }

  // ---- SQL 完整性：对**全部** .sql 校验非空且可读 ------------------------------
  for (const fileName of sqlFiles) {
    const filePath = path.join(dir, fileName);
    let sql: string;
    try {
      sql = fs.readFileSync(filePath, 'utf8');
    } catch (err: unknown) {
      throw reject(
        'sql_incomplete',
        `[open-guard] 拒绝打开：${label} 迁移 SQL 不可读（${fileName}）。`,
        [`label=${label}`, `file=${filePath}`, `reason=${safeErrorCode(err)}`],
      );
    }
    if (sql.trim().length === 0) {
      throw reject(
        'sql_incomplete',
        `[open-guard] 拒绝打开：${label} 迁移 SQL 为空（${fileName}）。`,
        [`label=${label}`, `file=${filePath}`, 'reason=empty_sql'],
      );
    }
  }

  // ---- 预期迁移资源清单（DESKTOP-BOOT-003D FIX-05）-------------------------
  //
  // 为什么必须有它：仅靠「目录里有什么」当候选序列，删掉一份 SQL 就会让候选序列
  // 自己缩短，门禁照样通过（003C 复审 §6 的 FAIL 正是这一条）。
  // 因此用**冻结候选生成的独立清单**做正向核对：缺件、不可读、摘要不符都在写前拒绝。
  const manifest = verifyExpectedMigrationManifest(label, dir);

  return {
    summary: {
      dir,
      sqlFiles: sqlFiles.length,
      journalTags: journalTags.length,
      journalPresent,
      journalIssue,
      expectedFiles: manifest.expected,
      expectedVerified: manifest.verified,
    },
    sqlFiles,
  };
}

/** 预期迁移资源清单文件名（放在迁移目录的父目录：`drizzle/`）。 */
export const EXPECTED_MIGRATION_MANIFEST_FILE = 'expected-migration-resources.json';

export interface ExpectedMigrationManifest {
  readonly manifestVersion: 1;
  readonly kind: 'shinian.migration-resources';
  readonly generatedAt: string;
  readonly dirs: Readonly<Record<'tenant' | 'control', readonly {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }[]>>;
}

/**
 * 按**独立清单**核对迁移资源（DESKTOP-BOOT-003D FIX-05）。
 *
 * 判据（任一不满足即拒绝，全部发生在打开任何数据库之前）：
 *  1. 清单文件必须存在且可解析（`migration_manifest_missing`）；
 *  2. 清单里登记的每个文件必须存在、可读、字节数与 sha256 完全一致
 *     （`migration_manifest_mismatch`）；
 *  3. 清单登记的条目数必须与实际目录里的文件数一致（防止"删除未登记 SQL"绕过）。
 */
function verifyExpectedMigrationManifest(
  label: 'tenant' | 'control',
  dir: string,
): { expected: number; verified: number } {
  const manifestPath = path.join(path.dirname(dir), EXPECTED_MIGRATION_MANIFEST_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, 'utf8');
  } catch (err: unknown) {
    throw reject(
      'migration_manifest_missing',
      `[open-guard] 拒绝打开：缺少预期迁移资源清单（${EXPECTED_MIGRATION_MANIFEST_FILE}），无法证明迁移资源完整。`,
      [`label=${label}`, `manifest=${manifestPath}`, `reason=${safeErrorCode(err)}`],
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw reject(
      'migration_manifest_mismatch',
      `[open-guard] 拒绝打开：预期迁移资源清单不是合法 JSON。`,
      [`label=${label}`, `manifest=${manifestPath}`, 'reason=json_parse_failed'],
    );
  }
  const record = parsed as Partial<ExpectedMigrationManifest> | null;
  if (record === null
    || record.manifestVersion !== 1
    || record.kind !== 'shinian.migration-resources'
    || typeof record.dirs !== 'object' || record.dirs === null) {
    throw reject(
      'migration_manifest_mismatch',
      `[open-guard] 拒绝打开：预期迁移资源清单形状不符。`,
      [`label=${label}`, `manifest=${manifestPath}`, 'reason=shape_invalid'],
    );
  }
  const entries = record.dirs[label];
  if (!Array.isArray(entries) || entries.length === 0) {
    throw reject(
      'migration_manifest_mismatch',
      `[open-guard] 拒绝打开：预期迁移资源清单里没有 ${label} 条目。`,
      [`label=${label}`, `manifest=${manifestPath}`, 'reason=no_entries'],
    );
  }

  let actualFiles: string[];
  try {
    actualFiles = listSqlFiles(dir);
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isFile() && !name.endsWith('.sql')) actualFiles.push(name);
    }
    const metaDir = path.join(dir, 'meta');
    if (fs.existsSync(metaDir)) {
      for (const name of fs.readdirSync(metaDir)) actualFiles.push(path.join('meta', name));
    }
  } catch (err: unknown) {
    throw reject('migration_manifest_mismatch', `[open-guard] 拒绝打开：${label} 迁移目录无法枚举。`, [
      `label=${label}`,
      `dir=${dir}`,
      `reason=${safeErrorCode(err)}`,
    ]);
  }
  if (actualFiles.length !== entries.length) {
    throw reject(
      'migration_manifest_mismatch',
      `[open-guard] 拒绝打开：${label} 迁移目录的实际文件数与预期清单不一致（可能被删改）。`,
      [
        `label=${label}`,
        `dir=${dir}`,
        `expected=${entries.length}`,
        `actual=${actualFiles.length}`,
        'reason=file_count_mismatch',
      ],
    );
  }

  let verified = 0;
  for (const entry of entries) {
    const relative = (entry as { readonly path?: unknown }).path;
    const expectedBytes = (entry as { readonly bytes?: unknown }).bytes;
    const expectedSha = (entry as { readonly sha256?: unknown }).sha256;
    if (typeof relative !== 'string' || typeof expectedBytes !== 'number' || typeof expectedSha !== 'string') {
      throw reject(
        'migration_manifest_mismatch',
        `[open-guard] 拒绝打开：预期清单条目形状非法（${label}）。`,
        [`label=${label}`, 'reason=entry_shape_invalid'],
      );
    }
    let buffer: Buffer;
    try {
      buffer = fs.readFileSync(path.join(dir, ...relative.split('/')));
    } catch (err: unknown) {
      throw reject(
        'migration_manifest_mismatch',
        `[open-guard] 拒绝打开：预期迁移资源缺失或不可读：${relative}`,
        [`label=${label}`, `file=${relative}`, `reason=${safeErrorCode(err)}`],
      );
    }
    const digest = createHash('sha256').update(buffer).digest('hex');
    if (buffer.length !== expectedBytes || digest !== expectedSha.toLowerCase()) {
      throw reject(
        'migration_manifest_mismatch',
        `[open-guard] 拒绝打开：预期迁移资源摘要不符：${relative}`,
        [
          `label=${label}`,
          `file=${relative}`,
          `bytes=${buffer.length}/${expectedBytes}`,
          'reason=hash_mismatch',
        ],
      );
    }
    verified += 1;
  }
  return { expected: entries.length, verified };
}


/* ==========================================================================
 * ② vault.json 版本与身份
 * ========================================================================== */

interface VaultIdentityDocument {
  readonly vaultId: string;
  readonly formatVersion: number;
  readonly schemaVersion: number;
  readonly masterKeyFingerprint: string;
}

/** 解析 `<Vault>/.shinian/vault.json` 的**最小字段子集**（不做任何写入）。 */
function readVaultIdentityDocument(vaultJsonPath: string): VaultIdentityDocument {
  let raw: string;
  try {
    raw = fs.readFileSync(vaultJsonPath, 'utf8');
  } catch (err: unknown) {
    throw reject('vault_json_missing', '[open-guard] 拒绝打开：找不到可读的 vault.json。', [
      `vault_json=${vaultJsonPath}`,
      'reason=vault_json_unreadable',
      `error=${safeErrorCode(err)}`,
    ]);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw reject('vault_json_missing', '[open-guard] 拒绝打开：vault.json 不是合法 JSON。', [
      `vault_json=${vaultJsonPath}`,
      'reason=vault_json_invalid',
    ]);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw reject('vault_json_missing', '[open-guard] 拒绝打开：vault.json 不是对象。', [
      `vault_json=${vaultJsonPath}`,
      'reason=vault_json_invalid',
    ]);
  }
  const doc = parsed as Record<string, unknown>;

  // 身份：vaultId 必须是非空字符串（uuid v4，只做形态下限校验，不做格式强校验）。
  const vaultId = doc.vaultId;
  if (!isNonEmptyString(vaultId)) {
    throw reject('vault_json_missing', '[open-guard] 拒绝打开：vault.json 缺少合法 vaultId。', [
      `vault_json=${vaultJsonPath}`,
      'reason=vault_id_invalid',
    ]);
  }

  // 格式版本：必须是正整数；高于当前支持版本 → 要求升级应用。
  const formatVersion = doc.formatVersion;
  if (typeof formatVersion !== 'number' || !Number.isInteger(formatVersion) || formatVersion <= 0) {
    throw reject('vault_format_unsupported', '[open-guard] 拒绝打开：vault.json 的 formatVersion 非法。', [
      `vault_json=${vaultJsonPath}`,
      `formatVersion=${String(formatVersion)}`,
      `supported=${SUPPORTED_VAULT_FORMAT_VERSION}`,
    ]);
  }
  if (formatVersion > SUPPORTED_VAULT_FORMAT_VERSION) {
    throw reject(
      'vault_format_unsupported',
      '[open-guard] 拒绝打开：该 Vault 由更新版本的应用创建（formatVersion 高于本应用支持版本）。',
      [
        `vault_json=${vaultJsonPath}`,
        `formatVersion=${formatVersion}`,
        `supported=${SUPPORTED_VAULT_FORMAT_VERSION}`,
        'action=请升级拾念后再打开该工作空间',
      ],
    );
  }

  // schema 版本：本轮只接受**完全一致**（既不升级也不降级）。
  const schemaVersion = doc.schemaVersion;
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion)
    || schemaVersion !== SUPPORTED_VAULT_SCHEMA_VERSION) {
    throw reject(
      'vault_schema_unsupported',
      '[open-guard] 拒绝打开：vault.json 的 schemaVersion 与本应用支持版本不一致。',
      [
        `vault_json=${vaultJsonPath}`,
        `schemaVersion=${String(schemaVersion)}`,
        `supported=${SUPPORTED_VAULT_SCHEMA_VERSION}`,
        'note=本轮不提供 schema 升级/降级',
      ],
    );
  }

  // 指纹：必须是 mk1: 形状，否则后续「密钥是否对得上」无从判断（fail closed）。
  const masterKeyFingerprint = doc.masterKeyFingerprint;
  if (typeof masterKeyFingerprint !== 'string' || !VAULT_FINGERPRINT_PATTERN.test(masterKeyFingerprint)) {
    throw reject('vault_json_missing', '[open-guard] 拒绝打开：vault.json 的 masterKeyFingerprint 形状非法。', [
      `vault_json=${vaultJsonPath}`,
      'reason=vault_master_key_fingerprint_invalid',
    ]);
  }

  return {
    vaultId,
    formatVersion,
    schemaVersion,
    masterKeyFingerprint,
  };
}

/** 解析 `vault.json` 的绝对路径：显式提供优先，否则按 `control.sqlite` 同目录推导。 */
/**
 * 断言数据库文件确实位于该 Vault 的 `.shinian` 目录内（DESKTOP-BOOT-003D FIX-03）。
 *
 * 目的：防止通过路径别名、目录联接或 `..` 把 Core 指向另一个 Vault / 仓库默认库。
 * 判定用「父目录 realpath」比较（文件本身可能还不存在，因此不对文件取 realpath）。
 */
function assertDatabaseInsideVault(dbPath: string, vaultJsonPath: string, label: 'control' | 'tenant'): void {
  const shinianDir = path.dirname(vaultJsonPath);
  let expectedDir: string;
  let actualDir: string;
  try {
    expectedDir = fs.realpathSync(shinianDir);
  } catch {
    throw reject('db_path_outside_vault', `[open-guard] 拒绝打开：无法解析 Vault 的 .shinian 目录（${label}）。`, [
      `label=${label}`,
      `shinian=${shinianDir}`,
    ]);
  }
  try {
    actualDir = fs.realpathSync(path.dirname(dbPath));
  } catch {
    // 库文件所在目录不存在（全新 Vault 且还没建目录）→ 用字面父目录的 realpath of 更上层兜底，
    // 仍无法解析则拒绝（不猜）。
    throw reject('db_path_outside_vault', `[open-guard] 拒绝打开：${label} 库目录无法解析。`, [
      `label=${label}`,
      `dir=${path.dirname(dbPath)}`,
    ]);
  }
  if (actualDir.toLowerCase() !== expectedDir.toLowerCase()) {
    throw reject(
      'db_path_outside_vault',
      `[open-guard] 拒绝打开：${label} 库不在该 Vault 的 .shinian 目录内（路径别名/联接/越界）。`,
      [`label=${label}`, `expected=${expectedDir}`, `actual=${actualDir}`],
    );
  }
}

function resolveVaultJsonPath(input: OpenGuardInput): string {
  if (isNonEmptyString(input.vaultJsonPath)) return path.resolve(input.vaultJsonPath);
  if (isNonEmptyString(input.controlDbPath)) {
    return path.join(path.dirname(path.resolve(input.controlDbPath)), VAULT_JSON_FILE_NAME);
  }
  // 没有 control.sqlite 路径就无法定位 Vault 元信息：按「找不到 vault.json」拒绝。
  throw reject('vault_json_missing', '[open-guard] 拒绝打开：既未提供 vaultJsonPath，也无法从控制库路径推导。', [
    `expected=${SHINIAN_DIR_NAME}/${VAULT_JSON_FILE_NAME}`,
    'reason=vault_json_path_unresolved',
  ]);
}

/* ==========================================================================
 * ③ 既有库的迁移历史（纯只读）
 * ========================================================================== */

interface DatabaseProbeResult {
  readonly state: DatabaseGuardState;
  readonly applied: readonly string[];
  readonly userTableCount: number;
  /** 文件字节数（用于判定「库已存在且非空」）。 */
  readonly sizeBytes: number;
}

/**
 * 只读体检一个既有库。
 *
 * - 文件不存在 → `absent`（全新库）；
 * - 0 字节 → `empty`（全新库，SQLite 视为空库）；
 * - 只读打开失败 → `db_unreadable`（**绝不**降级为空库）；
 * - 有用户表但没有 `_migrations` → `db_migration_history_unknown`；
 * - 已应用集合含未知名字 / 不是候选序列的前缀 → `db_migration_history_unknown`；
 * - 已应用集合是候选序列的**真前缀** → `db_upgrade_not_supported`（本轮不支持升级）；
 * - 恰好相等 → `compatible`。
 */
function probeExistingDatabase(
  label: 'control' | 'tenant',
  file: string,
  candidate: readonly string[],
  allowPendingMigrations = false,
): DatabaseProbeResult {
  if (!isNonEmptyString(file)) {
    throw reject('db_unreadable', `[open-guard] 拒绝打开：${label} 库路径未提供。`, [
      `label=${label}`,
      'reason=path_unset',
    ]);
  }

  let sizeBytes = 0;
  let exists = false;
  try {
    const stat = fs.statSync(file);
    exists = stat.isFile();
    sizeBytes = exists ? stat.size : 0;
    if (!exists) {
      // 路径存在但不是普通文件（目录 / 设备 / 联接）：绝不能当成"新建库"。
      throw reject('db_unreadable', `[open-guard] 拒绝打开：${label} 库路径不是普通文件。`, [
        `label=${label}`,
        `db=${file}`,
        'reason=not_a_regular_file',
      ]);
    }
  } catch (err: unknown) {
    if (err instanceof DatabaseOpenRejected) throw err;
    // DESKTOP-BOOT-003D FIX-05：**只有 ENOENT 才是"文件不存在"**。
    // 旧实现把所有 stat 异常（EACCES/EPERM/EBUSY/网络盘抖动）都折算成 absent，
    // 于是"既有的库读不到"会被误判为"首次初始化"，随后按新库创建覆盖。
    const code = safeErrorCode(err);
    if (code !== 'ENOENT') {
      throw reject('db_unreadable', `[open-guard] 拒绝打开：${label} 既有库无法访问（不是"不存在"）。`, [
        `label=${label}`,
        `db=${file}`,
        `reason=${code}`,
      ]);
    }
    exists = false;
  }
  if (!exists) {
    return { state: 'absent', applied: [], userTableCount: 0, sizeBytes: 0 };
  }
  if (sizeBytes === 0) {
    // 0 字节 = 全新库。**仍然不打开**：没有任何内容需要读，也就没有任何风险。
    return { state: 'empty', applied: [], userTableCount: 0, sizeBytes: 0 };
  }

  let conn: Database.Database | null = null;
  try {
    conn = new Database(file, { readonly: true, fileMustExist: true });

    const tableRows = conn
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ readonly name?: unknown }>;
    const tableNames = tableRows
      .map((row) => (typeof row.name === 'string' ? row.name : ''))
      .filter((name) => name.length > 0);
    const hasMigrationsTable = tableNames.includes(MIGRATIONS_TABLE);
    const userTables = tableNames.filter(
      (name) => name !== MIGRATIONS_TABLE && !name.startsWith('sqlite_'),
    );

    if (!hasMigrationsTable) {
      if (userTables.length > 0) {
        throw reject(
          'db_migration_history_unknown',
          `[open-guard] 拒绝打开：${label} 库已有用户表但没有 _migrations 迁移记录，无法确认其 schema 来源。`,
          [
            `label=${label}`,
            `db=${file}`,
            `user_tables=${userTables.length}`,
            'reason=user_tables_without_migrations_table',
          ],
        );
      }
      // 没有任何用户表、也没有迁移表：视同全新库。
      return { state: 'empty', applied: [], userTableCount: 0, sizeBytes };
    }

    const appliedRows = conn
      .prepare(`SELECT name FROM ${MIGRATIONS_TABLE} ORDER BY rowid`)
      .all() as Array<{ readonly name?: unknown }>;
    const applied = appliedRows
      .map((row) => (typeof row.name === 'string' ? row.name : String(row.name)))
      .filter((name) => name.length > 0);

    if (applied.length === 0 && userTables.length === 0) {
      // 迁移表存在但没有记录、也没有任何用户表：仍是全新库。
      return { state: 'empty', applied: [], userTableCount: 0, sizeBytes };
    }

    // ---- 已应用集合必须是「当前候选序列」的前缀 --------------------------------
    const candidateSet = new Set(candidate);
    const unknownNames = applied.filter((name) => !candidateSet.has(name));
    if (unknownNames.length > 0) {
      throw reject(
        'db_migration_history_unknown',
        `[open-guard] 拒绝打开：${label} 库的迁移记录里存在当前迁移资源中不存在的名字。`,
        [
          `label=${label}`,
          `db=${file}`,
          `first_unknown=${unknownNames[0]}`,
          `unknown_count=${unknownNames.length}`,
          'reason=applied_migration_not_in_resources',
        ],
      );
    }
    const orderedPrefix = applied.every((name, index) => candidate[index] === name);
    if (!orderedPrefix) {
      throw reject(
        'db_migration_history_unknown',
        `[open-guard] 拒绝打开：${label} 库的迁移记录顺序与当前迁移资源不是同一序列（不是已知序列的前缀）。`,
        [
          `label=${label}`,
          `db=${file}`,
          `applied=${applied.length}`,
          `candidate=${candidate.length}`,
          'reason=applied_migrations_out_of_order',
        ],
      );
    }
    if (applied.length < candidate.length) {
      // 前缀相符但没走完 = 存在待应用迁移。
      const pending = candidate.slice(applied.length);
      if (allowPendingMigrations) {
        return { state: 'upgradeable', applied, userTableCount: userTables.length, sizeBytes };
      }
      throw reject(
        'db_upgrade_not_supported',
        `[open-guard] 拒绝打开：${label} 库有 ${pending.length} 个待应用迁移，本轮不支持升级数据库。`,
        [
          `label=${label}`,
          `db=${file}`,
          `first_pending=${pending[0]}`,
          `pending_count=${pending.length}`,
          'note=请先在受控环境完成迁移并验证，再打开该工作空间',
        ],
      );
    }

    return { state: 'compatible', applied, userTableCount: userTables.length, sizeBytes };
  } catch (err: unknown) {
    if (err instanceof DatabaseOpenRejected) throw err;
    // 任何读取异常（不是库、被占用、权限、页损坏、WAL/-shm 不可用…）都是 db_unreadable。
    throw reject('db_unreadable', `[open-guard] 拒绝打开：${label} 既有库无法以只读方式读取。`, [
      `label=${label}`,
      `db=${file}`,
      `reason=${safeErrorCode(err)}`,
    ]);
  } finally {
    if (conn) {
      try {
        if (conn.open) conn.close();
      } catch {
        // 关闭失败不掩盖原始结论（此时已无连接可写）。
      }
    }
  }
}

/* ==========================================================================
 * ④ 密钥状态与指纹
 * ========================================================================== */

/** 取调用方的 `keyProvider` 指纹；取不到（缺失、抛错、形状非法）一律返回 null。 */
function resolveKeyProviderFingerprint(input: OpenGuardInput): string | null {
  const declared = input.keyProviderFingerprint;
  if (typeof declared === 'string') {
    return VAULT_FINGERPRINT_PATTERN.test(declared) ? declared : null;
  }
  const provider = input.keyProvider;
  if (!provider || typeof provider.getMasterKeyFingerprint !== 'function') return null;
  try {
    const fingerprint = provider.getMasterKeyFingerprint();
    return typeof fingerprint === 'string' && VAULT_FINGERPRINT_PATTERN.test(fingerprint)
      ? fingerprint
      : null;
  } catch {
    // 取指纹本身就是密钥可用性的一部分：抛错 = 取不到，不能当成"没配密钥"。
    return null;
  }
}

/**
 * ④ 密钥状态与指纹。
 *
 * - **库已存在且非空**却取不到 `keyProvider` 指纹 → `db_key_state_unknown`
 *   （否则后续业务会拿错误/缺失的主密钥去解密既有密文，失败点会散落在查询深处）；
 * - 取到指纹但与 `vault.json` 记录不一致 → `db_fingerprint_mismatch`
 *   （换机、密钥文件错配、覆盖 Vault 目录的典型症状）；
 * - 调用方自带 `masterKeyFingerprint` 与 `vault.json` 不一致 → `db_fingerprint_mismatch`。
 *
 * 返回是否真的做了比对（无既有非空库时为 false）。
 */
function verifyKeyState(
  input: OpenGuardInput,
  vault: VaultIdentityDocument,
  probes: readonly DatabaseProbeResult[],
): boolean {
  const hasExistingNonEmptyDb = probes.some((probe) => probe.sizeBytes > 0);
  const fingerprint = resolveKeyProviderFingerprint(input);

  if (hasExistingNonEmptyDb && fingerprint === null) {
    throw reject(
      'db_key_state_unknown',
      '[open-guard] 拒绝打开：该 Vault 已有数据库，但当前进程拿不到主密钥指纹。',
      [
        `vault_json=${VAULT_JSON_FILE_NAME}`,
        'reason=key_provider_missing_or_fingerprint_unavailable',
        'note=缺少主密钥时打开既有库会把失败推迟到深层解密查询，故在打开前拒绝',
      ],
    );
  }

  const declaredVaultFingerprint = input.masterKeyFingerprint;
  if (typeof declaredVaultFingerprint === 'string'
    && declaredVaultFingerprint !== vault.masterKeyFingerprint) {
    throw reject(
      'db_fingerprint_mismatch',
      '[open-guard] 拒绝打开：调用方声明的 Vault 指纹与 vault.json 记录不一致。',
      ['reason=caller_fingerprint_mismatch', `vault_json=${VAULT_JSON_FILE_NAME}`],
    );
  }

  if (fingerprint === null) return false;
  if (fingerprint !== vault.masterKeyFingerprint) {
    throw reject(
      'db_fingerprint_mismatch',
      '[open-guard] 拒绝打开：当前主密钥与该 Vault 记录的指纹不一致（可能是换机或密钥文件错配）。',
      [
        `vault_json=${VAULT_JSON_FILE_NAME}`,
        'reason=fingerprint_mismatch',
        'note=已比对 mk1: 指纹摘要，不涉及任何密钥明文',
      ],
    );
  }
  return hasExistingNonEmptyDb;
}

/* ==========================================================================
 * 对外入口
 * ========================================================================== */

/**
 * 打开前只读门禁：**通过**返回体检报告，**不通过**抛 `DatabaseOpenRejected`。
 *
 * 检查顺序固定：① 迁移资源完整性 → ② vault.json 版本与身份 →
 * ③ 既有库迁移历史 → ④ 密钥状态与指纹；任一失败立即抛出，不做后续检查，
 * 且**整个过程不写任何文件**（不 mkdir、不建库、不跑迁移、不设置 PRAGMA）。
 *
 * 使用者：`src/db/db.ts#initDatabase()`（仅 `runtimeMode === 'desktop'` 时调用）。
 * Web 模式**不得**调用本函数（Web 没有 Vault 元信息，语义不成立）。
 *
 * 状态：UNVERIFIED（本轮不运行）——仅静态检查。
 */
export function assertOpenableBeforeWrite(input: OpenGuardInput): OpenGuardReport {
  if (input === null || typeof input !== 'object') {
    throw reject('migrations_missing', '[open-guard] 拒绝打开：缺少门禁入参。', ['reason=input_invalid']);
  }

  // ① 迁移资源完整性（两套目录都查；tenant 先于 control，与 initDatabase 的打开顺序一致）
  const tenantResources = inspectMigrationResources('tenant', input.migrationsDir);
  const controlResources = inspectMigrationResources('control', input.controlMigrationsDir);

  // ② vault.json 版本与身份
  const vaultJsonPath = resolveVaultJsonPath(input);
  const vault = readVaultIdentityDocument(vaultJsonPath);
  const expectedVaultId = input.expectedVaultId;
  if (typeof expectedVaultId === 'string' && expectedVaultId.length > 0
    && expectedVaultId !== vault.vaultId) {
    throw reject('db_fingerprint_mismatch', '[open-guard] 拒绝打开：当前 Vault 身份与期望身份不一致。', [
      `vault_json=${vaultJsonPath}`,
      'reason=vault_id_mismatch',
    ]);
  }

  // ③ 路径包含性：两个库必须落在 Vault 的 .shinian 目录内（防路径别名/联接/越界）
  assertDatabaseInsideVault(input.controlDbPath, vaultJsonPath, 'control');
  assertDatabaseInsideVault(input.tenantDbPath, vaultJsonPath, 'tenant');

  // ④ 既有库的迁移历史（只读打开、读完即关）
  const allowPendingMigrations = input.allowPendingMigrations === true;
  const controlProbe = probeExistingDatabase(
    'control',
    input.controlDbPath,
    controlResources.sqlFiles,
    allowPendingMigrations,
  );
  const tenantProbe = probeExistingDatabase(
    'tenant',
    input.tenantDbPath,
    tenantResources.sqlFiles,
    allowPendingMigrations,
  );

  // ⑤ 联合分类：**两侧必须同为「全新」或同为「已存在且兼容」**（DESKTOP-BOOT-003D FIX-05）。
  //
  // 旧实现两个库各自判定，于是"一侧兼容、另一侧缺失"会进入"创建缺失那一侧"的分支，
  // 把半损坏的 Vault 当成可以继续用的库。现在这种状态一律拒绝，不做任何补齐。
  const controlFresh = controlProbe.state === 'absent' || controlProbe.state === 'empty';
  const tenantFresh = tenantProbe.state === 'absent' || tenantProbe.state === 'empty';
  if (controlFresh !== tenantFresh) {
    throw reject(
      'db_side_missing',
      '[open-guard] 拒绝打开：控制库与租户库只有一侧存在，既不是可证明的新建 Vault，也不是完好的既有 Vault。',
      [
        `control_state=${controlProbe.state}`,
        `tenant_state=${tenantProbe.state}`,
        'reason=one_side_missing',
        'note=拒绝猜测性补齐；请用备份恢复该工作空间或人工处置',
      ],
    );
  }

  // ④ 密钥状态与指纹
  const fingerprintChecked = verifyKeyState(input, vault, [controlProbe, tenantProbe]);

  return {
    vaultJsonPath,
    vaultId: vault.vaultId,
    formatVersion: vault.formatVersion,
    schemaVersion: vault.schemaVersion,
    migrations: {
      tenant: tenantResources.summary,
      control: controlResources.summary,
    },
    databases: [
      {
        label: 'control',
        path: input.controlDbPath,
        state: controlProbe.state,
        appliedCount: controlProbe.applied.length,
        candidateCount: controlResources.sqlFiles.length,
      },
      {
        label: 'tenant',
        path: input.tenantDbPath,
        state: tenantProbe.state,
        appliedCount: tenantProbe.applied.length,
        candidateCount: tenantResources.sqlFiles.length,
      },
    ],
    fingerprintChecked,
  };
}
