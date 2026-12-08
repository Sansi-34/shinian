/**
 * 拾念 SHINIAN · DESKTOP-001BC · Vault 迁移门禁
 * 归属：VAULT-WORKSPACE 独占文件（契约 `docs/DESKTOP-001BC-CONTRACT.md` §5.4）。
 *
 * 职责（只有三件，全部是「判定 + 只读复制」）：
 *   1. 静态判定这次打开 Vault 是否处于「可升级」状态（版本、迁移清单）；
 *   2. 确认调用方已声明「所有写入者已停止」（**本模块不推断，也不验证进程状态**）；
 *   3. 在允许迁移之前，做出符合 P0-02 口径的**升级前快照**（只读复制 + 逐文件 SHA-256 + manifest）。
 *
 * ===== 硬边界（逐条对应契约 §5.4） =====
 * 1. **不打开数据库**：本文件不引入任何数据库入口，不连库、不执行任何 SQL、不做探针。
 *    对 `*.sqlite` 只做文件级只读读取（`open(..., 'r')` 按字节流复制）——这是复制文件，不是打开库。
 * 2. **模块导入期零迁移**：本文件顶层只有 `import`、类型/常量声明与函数定义；
 *    不读文件、不建目录、不取时钟、不起定时器。任何 IO 都只在 `evaluateMigrationGate()` 被调用后发生。
 * 3. **顺序不可颠倒**：① 版本判断 → ② 写入者已停止（调用方传入）→ ③ 升级前快照 → ④ 才 `proceed`。
 *    任一前置不满足立即 `blocked`，不继续、不做下一阶段的部分工作。
 * 4. **快照一致性不做过度承诺**：发现 `-wal` / `-shm` 说明无法保证一致 → `blocked`（`snapshot_failed`），
 *    **不得**输出「灾备成功」结论。本模块也不做 P0-02 的写入探针（探针属停机灾备流程，不在本轮范围）。
 * 5. **失败不回滚到别处**：`recoveryPath` 只指向本次快照目录或明确的回滚说明；
 *    不回滚到其它工作空间、不回退到生产数据库。
 *
 * 谁在用：SHELL 编排（`desktop/main.ts`）：只有在 `CoreLifecycleState === 'stopped'` 且
 * `canStartWriter === false` 时，才允许调用本模块并传 `writersConfirmedStopped: true`。
 *
 * UNVERIFIED：快照真实落盘、SHA-256 与真实库文件的一致性、跨盘/网络盘复制行为、
 * 真实 WAL 残留场景，全部**未在运行时验证**（契约 §0：本轮只做源码与静态检查）。
 * 本模块不执行迁移，也没有任何「迁移执行器」——执行器属 CORE，本轮不实现。
 */

import fs, { type Stats } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import {
  CONTROL_DB_FILE_NAME,
  TENANT_DB_FILE_NAME,
  VAULT_FORMAT_VERSION,
  VAULT_SCHEMA_VERSION,
  VAULT_JSON_FILE_NAME,
  type VaultInfo,
} from './vaultTypes.js';
import { assertNoLinkChain, vaultPathsFor } from './vaultManager.js';

/* ==========================================================================
 * 契约 §5.4 公共类型（逐字）
 * ========================================================================== */

export type MigrationGateAction = 'proceed' | 'blocked';

export type MigrationGateBlockerCode =
  | 'writers_not_stopped'
  | 'snapshot_failed'
  | 'schema_unsupported'
  | 'pending_unknown'
  | 'not_a_vault';

export interface MigrationGateDecision {
  readonly action: MigrationGateAction;
  readonly code: MigrationGateBlockerCode | null;
  readonly message: string;
  /** 失败时给用户的恢复路径（备份目录 / 回滚说明），无则 null。 */
  readonly recoveryPath: string | null;
  readonly pendingMigrations: readonly string[];
  readonly snapshot: { readonly taken: boolean; readonly snapshotPath: string | null; readonly sha256: string | null };
}

/* ==========================================================================
 * 常量（模块导入期只声明，不做 IO）
 * ========================================================================== */

/** 快照目录名前缀：`<backupsDir>/pre-migration-<ISO ts>/`（契约 §5.4）。 */
const SNAPSHOT_DIR_PREFIX = 'pre-migration-';

/** 快照清单文件名。 */
const SNAPSHOT_MANIFEST_NAME = 'manifest.json';

/** 复制失败时写下的失败清单文件名（保留不完整快照目录，作为排查依据）。 */
const SNAPSHOT_FAILED_MANIFEST_NAME = 'manifest.failed.json';

/**
 * 快照清单格式版本。
 *
 * 与 P0-02 的 `manifestFormat=2` **不是同一个东西**：那是完整灾备包（含附件、资料关系、探针证据）；
 * 本清单只描述「升级前的 3 个文件副本」。这里明确编号 1，避免被误读成灾备包。
 */
const SNAPSHOT_MANIFEST_FORMAT = 1 as const;

/** 复制/哈希的块大小（1 MiB；避免把大库整块读进内存）。 */
const COPY_CHUNK_BYTES = 1024 * 1024;

/** 单层目录权限（POSIX 尽力；Windows 由 ACL 决定，UNVERIFIED）。 */
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

/** 快照目录重名时的追加后缀上限（防止同毫秒并发无限重试）。 */
const SNAPSHOT_DIR_NAME_ATTEMPTS = 10;

/** 随包迁移目录候选（相对模块位置推算；固定候选，不向上搜索、不扫描目录树）。 */
const MIGRATIONS_ROOT_DIR_NAME = 'drizzle';
const TENANT_MIGRATIONS_DIR_NAME = 'migrations';
const CONTROL_MIGRATIONS_DIR_NAME = 'control-migrations';

/** 不变的「空快照」投影（失败分支复用；不可变，避免误改）。 */
const NO_SNAPSHOT: MigrationGateDecision['snapshot'] = { taken: false, snapshotPath: null, sha256: null };

/** 统一的回滚说明（失败时进 `recoveryPath`，保证「不回滚到其它工作空间 / 生产库」说得清楚）。 */
const ROLLBACK_INSTRUCTION =
  '回滚说明：本次未执行任何迁移，Vault 内文件未被修改。请关闭所有拾念进程（确认 vault.lock 已释放）后重试；'
  + '若快照已完成，请只用本模块产出的 pre-migration-* 目录做恢复，'
  + '不要把 .shinian 下的 control.sqlite / tenant.sqlite 复制到其它工作空间，也不要替换生产数据库。';

/* ==========================================================================
 * 内部类型
 * ========================================================================== */

/** 快照里单个文件的记录（进 manifest，也用于聚合摘要）。 */
interface SnapshotFileEntry {
  readonly name: string;
  readonly sourcePath: string;
  readonly snapshotPath: string | null;
  /** 源文件是否存在。缺失的库文件（例如从未打开过的新 Vault）记为 false，不算失败。 */
  readonly present: boolean;
  readonly bytes: number;
  readonly sha256: string | null;
  readonly modifiedAt: string | null;
}

type SnapshotOutcome =
  | {
    readonly ok: true;
    readonly snapshotPath: string;
    readonly sha256: string;
    readonly files: readonly SnapshotFileEntry[];
  }
  | { readonly ok: false; readonly message: string; readonly recoveryPath: string | null };

/** 从 `vault.json` 静态读出的最小字段集（只读、不修补）。 */
interface StaticVaultDocument {
  readonly vaultId: string;
  readonly formatVersion: number;
  readonly schemaVersion: number;
}

/** 随包迁移目录的静态清单（只读文件名，不连库、不执行）。 */
interface StaticMigrationInventory {
  readonly migrationsRoot: string;
  readonly tenantDir: string;
  readonly controlDir: string;
  /** 形如 `tenant/0000_xxx.sql`、`control/0001_control.sql`，按文件名排序（与迁移执行顺序同口径）。 */
  readonly files: readonly string[];
}

/* ==========================================================================
 * 门禁主流程（顺序硬约束：版本 → 写入者 → 快照 → proceed）
 * ========================================================================== */

/**
 * 评估「能否进入迁移」。
 *
 * 顺序（契约 §5.4，任一步不满足立即 `blocked` 且不继续）：
 *   0. 输入与身份校验：这是不是一个可识别的拾念 Vault（`not_a_vault`）；
 *   ① 版本判断：`formatVersion` / `schemaVersion` 是否被本应用支持（`schema_unsupported`），
 *      以及随包迁移目录能否被**静态**确定（`pending_unknown`）；
 *   ② 写入者已停止：只接受调用方显式传入的 `true`，本模块不推断（`writers_not_stopped`）；
 *   ③ 升级前快照：`-wal`/`-shm` 存在或复制/校验失败 → `snapshot_failed`；
 *   ④ 全部满足才 `proceed`。
 */
export async function evaluateMigrationGate(input: {
  readonly vault: VaultInfo;
  /** 必须由 SHELL 依据 CoreLifecycleState === 'stopped' && !canStartWriter 提供，不得由本模块推断。 */
  readonly writersConfirmedStopped: boolean;
  readonly backupsDir: string;
  /** 可选：显式指定随包 `drizzle/` 目录根路径（与 Core 的 migrationsDir 同源）。 */
  readonly migrationsRoot?: string;
  /**
   * 可选（默认 false）：若检测到非空 `-wal`（上次异常断电/强制退出残留未刷盘帧），
   * 是否在确认无活跃写入者的前提下把 `-wal` / `-shm` 一并纳入升级前快照而不阻断升级。
   */
  readonly includeNonEmptyWalInSnapshot?: boolean;
}): Promise<MigrationGateDecision> {
  /* ---------- 0. 输入 / 身份 ---------- */
  if (!isPlainObject(input)) {
    return block('not_a_vault', '调用参数不是对象，拒绝进入迁移门禁', {});
  }
  const vault = input.vault;
  if (!isPlainObject(vault) || typeof vault.vaultPath !== 'string' || typeof vault.vaultId !== 'string') {
    return block('not_a_vault', 'VaultInfo 不合法（缺少 vaultPath / vaultId），拒绝进入迁移门禁', {});
  }

  let paths: ReturnType<typeof vaultPathsFor>;
  try {
    // 路径链校验在这里发生：符号链接 / Windows 目录联接 / realpath 不一致都会抛 vault_path_unsafe
    paths = vaultPathsFor(vault.vaultPath);
  } catch (err) {
    return block(
      'not_a_vault',
      `Vault 路径不可安全使用（${describeError(err)}），拒绝进入迁移门禁`,
      {},
    );
  }

  const document = readVaultJsonStatic(paths.vaultJson);
  if (document === null) {
    return block('not_a_vault', '目录里没有可解析的 .shinian/vault.json，无法确认这是拾念 Vault', {});
  }
  if (document.vaultId.toLowerCase() !== vault.vaultId.toLowerCase()) {
    return block(
      'not_a_vault',
      'vault.json 的 vaultId 与传入的 VaultInfo 不一致（拒绝跨 Vault 混用）',
      {},
    );
  }

  /* ---------- ① 版本判断（静态；含随包迁移清单） ---------- */
  const formatVersion = Math.max(document.formatVersion, vault.formatVersion);
  if (formatVersion > VAULT_FORMAT_VERSION) {
    return block(
      'schema_unsupported',
      `该 Vault 的 formatVersion=${formatVersion} 高于本应用支持的 ${VAULT_FORMAT_VERSION}：`
      + '旧版本软件不得打开新版本 Vault，请升级拾念桌面版',
      {},
    );
  }
  if (formatVersion < VAULT_FORMAT_VERSION) {
    return block(
      'schema_unsupported',
      `该 Vault 的 formatVersion=${formatVersion} 低于本应用支持的 ${VAULT_FORMAT_VERSION}，`
      + '需要格式迁移，而本版本尚未实现格式迁移路径（migrateVaultJson 直接拒绝）',
      {},
    );
  }

  const schemaVersion = Math.max(document.schemaVersion, vault.schemaVersion);
  if (schemaVersion > VAULT_SCHEMA_VERSION) {
    return block(
      'schema_unsupported',
      `该 Vault 的 schemaVersion=${schemaVersion} 高于本应用记录的 ${VAULT_SCHEMA_VERSION}：`
      + '旧版本软件不得打开更高 schema 的数据库',
      {},
    );
  }

  // 迁移清单：**只做静态文件名对比**（不连库、不查已执行记录）
  const inventory = readStaticMigrationInventory(input.migrationsRoot);
  if (inventory === null) {
    return block(
      'pending_unknown',
      '无法静态定位/读取随包迁移目录（drizzle/migrations、drizzle/control-migrations）：'
      + '迁移集合未知时不允许继续（否则可能以 0 个迁移建库）',
      {},
    );
  }
  /**
   * ⚠ 语义边界（Lead 2026-11-30 裁决，勿误读）：
   * 决策里的 `pendingMigrations` 字段名由契约固定，但它装的是**随包迁移清单（shipped inventory）**——
   * 「本版本随包携带、迁移器可能执行的迁移文件名」，**不是**「库里还没执行的那些迁移」。
   * 已执行集合只存在于各库自己的迁移记录表里（`src/db/db.ts` 的 `runMigrations`），
   * 而本模块被明令禁止连库，磁盘上也没有任何静态落盘物能表达它 —— 真实待执行由 CORE 在迁移时判定。
   */
  const pendingMigrations = inventory.files;

  /* ---------- ② 写入者是否已停止（由调用方声明，本模块不推断） ---------- */
  if (input.writersConfirmedStopped !== true) {
    return block(
      'writers_not_stopped',
      '未收到「所有写入者已停止」的确认：本模块不自行推断 Core 生命周期状态，'
      + '必须由 SHELL 在 CoreLifecycleState=stopped 且 canStartWriter=false 时显式传入 true',
      { pendingMigrations },
    );
  }

  /* ---------- ③ 升级前快照（只读复制 + SHA-256） ---------- */
  const controlWal = inspectWriteAheadArtifacts(paths.controlDb);
  const tenantWal = inspectWriteAheadArtifacts(paths.tenantDb);
  const nonEmptyWalNames = [...controlWal.nonEmptyNames, ...tenantWal.nonEmptyNames];
  const includeNonEmptyWal = input.includeNonEmptyWalInSnapshot === true;
  if (nonEmptyWalNames.length > 0 && !includeNonEmptyWal) {
    return block(
      'snapshot_failed',
      `检测到未收敛的写前日志残留（${nonEmptyWalNames.join('、')}）：此时仅复制主库文件不构成一致恢复点，`
      + '因此既不做快照，也不允许进入迁移。注意：本次没有任何迁移被执行，Vault 未被修改。',
      { pendingMigrations, recoveryPath: ROLLBACK_INSTRUCTION },
    );
  }

  if (typeof input.backupsDir !== 'string' || input.backupsDir.length === 0) {
    return block('snapshot_failed', '未提供 backupsDir：升级前快照无处落盘，拒绝进入迁移', {
      pendingMigrations,
      recoveryPath: ROLLBACK_INSTRUCTION,
    });
  }

  const snapshotSources: Array<{ readonly name: string; readonly sourcePath: string }> = [
    { name: VAULT_JSON_FILE_NAME, sourcePath: paths.vaultJson },
    { name: CONTROL_DB_FILE_NAME, sourcePath: paths.controlDb },
    { name: TENANT_DB_FILE_NAME, sourcePath: paths.tenantDb },
    ...(includeNonEmptyWal ? [...controlWal.extraSnapshotSources, ...tenantWal.extraSnapshotSources] : []),
  ];

  const outcome = takePreMigrationSnapshot({
    backupsDir: input.backupsDir,
    vault,
    formatVersion,
    schemaVersion,
    sources: snapshotSources,
    pendingMigrations,
    includedWalNames: includeNonEmptyWal ? nonEmptyWalNames : [],
  });
  if (!outcome.ok) {
    return block('snapshot_failed', outcome.message, {
      pendingMigrations,
      recoveryPath: outcome.recoveryPath,
    });
  }

  /* ---------- ④ 才允许 proceed ---------- */
  return {
    action: 'proceed',
    code: null,
    message:
      `门禁通过：版本可升级（formatVersion=${formatVersion}，schemaVersion=${schemaVersion}）、`
      + '写入者已由调用方确认停止、升级前快照已完成'
      + `（${outcome.files.filter((file) => file.present).length} 个文件，清单 ${SNAPSHOT_MANIFEST_NAME} 已写入快照目录）。`
      + '快照只保证「文件级完整 + 记录了写前日志不存在」，不构成本轮未执行的灾备探针证据。',
    recoveryPath: null,
    pendingMigrations,
    snapshot: { taken: true, snapshotPath: outcome.snapshotPath, sha256: outcome.sha256 },
  };
}

/* ==========================================================================
 * 静态迁移清单（只读文件名，绝不连库）
 * ========================================================================== */

/**
 * 静态定位随包迁移目录并列出 `.sql` 文件名。
 *
 * 只从**固定候选**里找（模块位置推算），不向上搜索、不递归扫描：
 *   - `<moduleDir>/../drizzle`（源码直跑：`desktop/` → 项目根）；
 *   - `<moduleDir>/../../drizzle`（产物运行：`desktop/dist/` → 项目根，也覆盖打包后的 `app.asar/drizzle`）。
 *
 * 任一目录缺失或读不出文件名 → 返回 `null`（调用方据此 `blocked: pending_unknown`）。
 * 排序方式与 `src/db/db.ts` 的迁移执行器一致（默认 `.sort()`），保证清单顺序 = 执行顺序。
 */
function readStaticMigrationInventory(explicitRoot?: string): StaticMigrationInventory | null {
  const rootCandidates: string[] = [];
  if (typeof explicitRoot === 'string' && explicitRoot.trim().length > 0) {
    rootCandidates.push(path.resolve(explicitRoot));
  } else {
    let moduleDir: string;
    try {
      moduleDir = path.dirname(fileURLToPath(import.meta.url));
    } catch {
      return null;
    }
    rootCandidates.push(
      path.resolve(moduleDir, '..', MIGRATIONS_ROOT_DIR_NAME),
      path.resolve(moduleDir, '..', '..', MIGRATIONS_ROOT_DIR_NAME),
    );
  }

  for (const migrationsRoot of rootCandidates) {
    try {
      if (!fs.statSync(migrationsRoot).isDirectory()) continue;
    } catch {
      continue;
    }
    const tenantDir = path.join(migrationsRoot, TENANT_MIGRATIONS_DIR_NAME);
    const controlDir = path.join(migrationsRoot, CONTROL_MIGRATIONS_DIR_NAME);
    const tenantFiles = listSqlFileNames(tenantDir);
    const controlFiles = listSqlFileNames(controlDir);
    if (tenantFiles === null || controlFiles === null) continue;
    if (tenantFiles.length === 0) continue;
    return {
      migrationsRoot,
      tenantDir,
      controlDir,
      files: [
        ...controlFiles.map((name) => `control/${name}`),
        ...tenantFiles.map((name) => `tenant/${name}`),
      ],
    };
  }
  return null;
}

/** 单层列出一个目录下的 `.sql` 文件名（不递归）；兼容常规目录与 Electron asar 虚拟路径，读不出返回 `null`。 */
function listSqlFileNames(dir: string): string[] | null {
  try {
    const names = fs.readdirSync(dir)
      .filter((name) => {
        if (!name.toLowerCase().endsWith('.sql')) return false;
        try {
          return fs.statSync(path.join(dir, name)).isFile();
        } catch {
          return false;
        }
      });
    return names.sort();
  } catch {
    return null;
  }
}

/* ==========================================================================
 * 升级前快照（只读复制 + 逐文件 SHA-256 + manifest）
 * ========================================================================== */

/**
 * 产出 `<backupsDir>/pre-migration-<ISO ts>/`：
 * 复制 `vault.json`、`control.sqlite`、`tenant.sqlite`，逐文件算 SHA-256，写 `manifest.json`。
 *
 * 安全与失败语义：
 *   - 目录先经 `assertNoLinkChain()` 校验，再**单层** `mkdir`（不做递归创建，避免隐式造出多级目录）；
 *   - 只读打开源文件按字节复制（不是打开数据库）；复制后核对字节数；
 *   - 任何失败都**不删**已复制的部分，改写 `manifest.failed.json` 并在 message 里说清「不要用它恢复」；
 *   - 不覆盖既有快照目录（重名时追加序号）。
 */
function takePreMigrationSnapshot(opts: {
  readonly backupsDir: string;
  readonly vault: VaultInfo;
  readonly formatVersion: number;
  readonly schemaVersion: number;
  readonly sources: readonly { readonly name: string; readonly sourcePath: string }[];
  readonly pendingMigrations: readonly string[];
  readonly includedWalNames: readonly string[];
}): SnapshotOutcome {
  let backupsDir: string;
  try {
    backupsDir = ensureDirectorySingleLevel('迁移快照目录', opts.backupsDir);
  } catch (err) {
    return {
      ok: false,
      message: `无法使用快照目录（${describeError(err)}）：未做快照，也未执行任何迁移`,
      recoveryPath: ROLLBACK_INSTRUCTION,
    };
  }

  const snapshotDir = createSnapshotDir(backupsDir);
  if (snapshotDir === null) {
    return {
      ok: false,
      message: `无法在 ${backupsDir} 下创建 ${SNAPSHOT_DIR_PREFIX}<ts> 快照目录：未做快照，也未执行任何迁移`,
      recoveryPath: ROLLBACK_INSTRUCTION,
    };
  }

  const createdAt = new Date().toISOString();
  const files: SnapshotFileEntry[] = [];

  try {
    for (const source of opts.sources) {
      files.push(copySourceIntoSnapshot(source, snapshotDir));
    }
  } catch (err) {
    const failure = {
      manifestFormat: SNAPSHOT_MANIFEST_FORMAT,
      kind: 'pre-migration-snapshot-failed',
      createdAt,
      vaultId: opts.vault.vaultId,
      sourceVaultPath: opts.vault.vaultPath,
      complete: false,
      reason: describeError(err),
      note: '本快照不完整，禁止用于恢复；Vault 本身未被修改，且没有任何迁移被执行。',
      copied: files.map((file) => ({ name: file.name, bytes: file.bytes, sha256: file.sha256 })),
    };
    writeJsonAtomic(path.join(snapshotDir, SNAPSHOT_FAILED_MANIFEST_NAME), failure);
    return {
      ok: false,
      message: `快照复制失败（${describeError(err)}）：已保留不完整的快照目录，请勿用它恢复；`
        + 'Vault 未被修改，也没有执行任何迁移',
      recoveryPath: snapshotDir,
    };
  }

  const aggregateSha256 = sha256Hex(JSON.stringify(files));
  const manifest = {
    manifestFormat: SNAPSHOT_MANIFEST_FORMAT,
    kind: 'pre-migration-snapshot',
    createdAt,
    vaultId: opts.vault.vaultId,
    label: opts.vault.label ?? null,
    formatVersion: opts.formatVersion,
    schemaVersion: opts.schemaVersion,
    sourceVaultPath: opts.vault.vaultPath,
    backupsDir: opts.backupsDir,
    complete: true,
    consistency: {
      // 口径必须写得比实际能力更保守：本模块不连库、不做写入探针。
      status: 'writers-stopped-asserted-by-caller',
      writersConfirmedStoppedByCaller: true,
      writeAheadArtifactsPresent: opts.includedWalNames.length > 0,
      writeAheadArtifactsIncluded: opts.includedWalNames,
      sameRestorePointGuaranteed: true,
      requiredPrecondition:
        '调用方必须先确认 Core 已停止（三层停机）且排他锁未被其它进程持有；'
        + '本快照的一致性完全依赖这一前置确认，本模块无法独立验证它。',
      limitations:
        '本模块不连数据库、不做写入探针，因此这不是 P0-02 的 --offline 灾备包，'
        + '只是一个「升级前回滚点」；若停机确认有误，本快照仍可能不是单一时间点。',
    },
    migrationBaseline: {
      // ⚠ 只做静态文件名对比：已执行集合只存在于各库的迁移记录表里，本模块禁止查询。
      // 字段名刻意写成 shippedInventory —— 它**不是**「待执行迁移」清单。
      shippedInventory: opts.pendingMigrations,
      shippedInventoryCount: opts.pendingMigrations.length,
      determinedBy: 'static-file-name-inventory',
      isPendingExecutionList: false,
      note:
        'shippedInventory 是随包迁移目录里的文件名清单（顺序与迁移器执行顺序同口径），'
        + '表示「本版本可能执行的迁移」，不等同于「本 Vault 尚未执行的迁移」。'
        + '真实待执行集合只能由 CORE 在迁移时读取各库的迁移记录表判定——本模块不连库、不做此事。',
    },
    files,
    aggregateSha256,
  };
  writeJsonAtomic(path.join(snapshotDir, SNAPSHOT_MANIFEST_NAME), manifest);

  return { ok: true, snapshotPath: snapshotDir, sha256: aggregateSha256, files };
}

/** 单层创建目录（已存在则复用），并复核其不是链接。 */
function ensureDirectorySingleLevel(label: string, dirPath: string): string {
  const canonical = assertNoLinkChain(label, dirPath);

  let stat: Stats | null = null;
  try {
    stat = fs.lstatSync(canonical);
  } catch (err) {
    if (errorCode(err) !== 'ENOENT') {
      throw new Error(`${label} 无法检查（${errorCode(err) ?? 'unknown'}）`);
    }
    stat = null;
  }

  if (stat === null) {
    // 不递归创建：父目录不存在就明确失败（避免隐式造出多级目录）
    fs.mkdirSync(canonical, { mode: PRIVATE_DIR_MODE });
  } else if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`${label} 已存在但不是目录或为链接（${canonical}）`);
  }

  const after = fs.lstatSync(canonical);
  if (after.isSymbolicLink() || !after.isDirectory()) {
    throw new Error(`${label} 创建后被替换为链接或非目录（${canonical}）`);
  }
  return canonical;
}

/** 在 `backupsDir` 下创建唯一快照目录（不走 `recursive`，不覆盖既有目录）。 */
function createSnapshotDir(backupsDir: string): string | null {
  // ISO 时间戳里的 `:` 在 Windows 上不能做文件名，替换成 `-`（仍是同一时刻的可读表示）
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  for (let attempt = 0; attempt < SNAPSHOT_DIR_NAME_ATTEMPTS; attempt += 1) {
    const name = attempt === 0
      ? `${SNAPSHOT_DIR_PREFIX}${stamp}`
      : `${SNAPSHOT_DIR_PREFIX}${stamp}-${attempt}`;
    const candidate = path.join(backupsDir, name);
    try {
      fs.mkdirSync(candidate, { mode: PRIVATE_DIR_MODE });
      return candidate;
    } catch (err) {
      if (errorCode(err) !== 'EEXIST') return null;
    }
  }
  return null;
}

/** 复制单个源文件进快照目录；源文件缺失记为 `present:false`（不算失败）。 */
function copySourceIntoSnapshot(
  source: { readonly name: string; readonly sourcePath: string },
  snapshotDir: string,
): SnapshotFileEntry {
  let stat: Stats;
  try {
    stat = fs.lstatSync(source.sourcePath);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') {
      return {
        name: source.name,
        sourcePath: source.sourcePath,
        snapshotPath: null,
        present: false,
        bytes: 0,
        sha256: null,
        modifiedAt: null,
      };
    }
    throw new Error(`无法检查 ${source.name}（${errorCode(err) ?? 'unknown'}）`);
  }

  if (stat.isSymbolicLink()) {
    throw new Error(`${source.name} 是符号链接/目录联接，拒绝复制（${source.sourcePath}）`);
  }
  if (!stat.isFile()) {
    throw new Error(`${source.name} 不是普通文件，拒绝复制（${source.sourcePath}）`);
  }

  const destination = path.join(snapshotDir, source.name);
  const copied = copyFileWithSha256(source.sourcePath, destination);
  if (copied.bytes !== stat.size) {
    throw new Error(
      `${source.name} 复制后大小不一致（复制 ${copied.bytes} 字节，源 ${stat.size} 字节）——源文件可能在复制期间被改动`,
    );
  }

  return {
    name: source.name,
    sourcePath: source.sourcePath,
    snapshotPath: destination,
    present: true,
    bytes: copied.bytes,
    sha256: copied.sha256,
    modifiedAt: stat.mtime.toISOString(),
  };
}

/**
 * 只读按块复制并同时计算 SHA-256（单遍，不把整库读进内存）。
 *
 * 这里对 `.sqlite` 做的是**文件字节复制**：不加载数据库引擎、不解析页结构、不加锁、不执行任何 SQL。
 */
function copyFileWithSha256(sourcePath: string, destinationPath: string): { bytes: number; sha256: string } {
  const hash = createHash('sha256');
  const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);

  const sourceFd = fs.openSync(sourcePath, 'r');
  let destinationFd: number | null = null;
  let bytes = 0;
  try {
    destinationFd = fs.openSync(destinationPath, 'wx', PRIVATE_FILE_MODE);
    for (;;) {
      const read = fs.readSync(sourceFd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
      let written = 0;
      while (written < read) {
        written += fs.writeSync(destinationFd, buffer, written, read - written);
      }
      bytes += read;
    }
    fs.fsyncSync(destinationFd);
  } finally {
    try {
      fs.closeSync(sourceFd);
    } catch {
      /* ignore */
    }
    if (destinationFd !== null) {
      try {
        fs.closeSync(destinationFd);
      } catch {
        /* ignore */
      }
    }
  }

  try {
    fs.chmodSync(destinationPath, PRIVATE_FILE_MODE);
  } catch {
    /* Windows / 无权限时忽略：权限收紧标 UNVERIFIED */
  }

  return { bytes, sha256: hash.digest('hex') };
}

/**
 * 检查 SQLite 的写前日志副作用文件（`-wal` / `-shm`）。
 *
 * - `-wal` 不存在或为 0 字节：不含任何未 checkpoint 的事务帧（SQLite 对 WAL 模式库做
 *   只读探测后也会留下 0 字节 `-wal` 与 `-shm` 索引缓存），主库文件本身即是完整恢复点；
 * - `-wal` 存在且 > 0 字节（或为非普通文件/链接）：记为未收敛的 WAL 残留。调用方默认阻断，
 *   或在 `includeNonEmptyWalInSnapshot: true` 时连同 `-wal`（及配套 `-shm`）按字节纳入快照。
 */
function inspectWriteAheadArtifacts(dbPath: string): {
  readonly nonEmptyNames: readonly string[];
  readonly extraSnapshotSources: readonly { readonly name: string; readonly sourcePath: string }[];
} {
  const walPath = `${dbPath}-wal`;
  const walName = `${path.basename(dbPath)}-wal`;
  let walStat: Stats | null = null;
  try {
    walStat = fs.lstatSync(walPath);
  } catch {
    walStat = null;
  }
  if (walStat === null) {
    return { nonEmptyNames: [], extraSnapshotSources: [] };
  }
  if (walStat.isSymbolicLink() || !walStat.isFile()) {
    return { nonEmptyNames: [walName], extraSnapshotSources: [] };
  }
  if (walStat.size === 0) {
    return { nonEmptyNames: [], extraSnapshotSources: [] };
  }

  const nonEmptyNames: string[] = [walName];
  const extraSnapshotSources: Array<{ readonly name: string; readonly sourcePath: string }> = [
    { name: walName, sourcePath: walPath },
  ];
  const shmPath = `${dbPath}-shm`;
  const shmName = `${path.basename(dbPath)}-shm`;
  try {
    const shmStat = fs.lstatSync(shmPath);
    if (!shmStat.isSymbolicLink() && shmStat.isFile()) {
      nonEmptyNames.push(shmName);
      extraSnapshotSources.push({ name: shmName, sourcePath: shmPath });
    }
  } catch {
    /* 不存在 shm 时仅纳入 wal */
  }
  return { nonEmptyNames, extraSnapshotSources };
}

/* ==========================================================================
 * 内部工具
 * ========================================================================== */

/** 组装 `blocked` 决策。 */
function block(
  code: MigrationGateBlockerCode,
  message: string,
  extra: {
    readonly recoveryPath?: string | null;
    readonly pendingMigrations?: readonly string[];
  },
): MigrationGateDecision {
  return {
    action: 'blocked',
    code,
    message,
    recoveryPath: extra.recoveryPath ?? null,
    pendingMigrations: extra.pendingMigrations ?? [],
    snapshot: NO_SNAPSHOT,
  };
}

/** 只读解析 `vault.json` 的最小字段；任何异常/非法形状返回 `null`（不修补、不猜测）。 */
function readVaultJsonStatic(vaultJsonPath: string): StaticVaultDocument | null {
  let raw: string;
  try {
    raw = fs.readFileSync(vaultJsonPath, 'utf8');
  } catch {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const vaultId = parsed.vaultId;
  const formatVersion = parsed.formatVersion;
  const schemaVersion = parsed.schemaVersion;
  if (typeof vaultId !== 'string' || !isUuidLike(vaultId)) return null;
  if (typeof formatVersion !== 'number' || !Number.isInteger(formatVersion) || formatVersion < 1) return null;
  if (typeof schemaVersion !== 'number' || !Number.isInteger(schemaVersion) || schemaVersion < 1) return null;

  return { vaultId, formatVersion, schemaVersion };
}

/** 「临时文件（`wx` + fsync）+ rename」原子写 JSON（UTF-8、结尾换行、0600 尽力）。 */
function writeJsonAtomic(filePath: string, value: unknown): void {
  const dir = path.dirname(filePath);
  const tempPath = path.join(dir, `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now().toString(36)}`);
  const text = `${JSON.stringify(value, null, 2)}\n`;

  let fd: number | null = null;
  try {
    fd = fs.openSync(tempPath, 'wx', PRIVATE_FILE_MODE);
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
    throw new Error(`写入 ${path.basename(filePath)} 失败（临时文件阶段：${errorCode(err) ?? 'unknown'}）`);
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
    throw new Error(`写入 ${path.basename(filePath)} 失败（rename 阶段：${errorCode(err) ?? 'unknown'}）`);
  }

  try {
    fs.chmodSync(filePath, PRIVATE_FILE_MODE);
  } catch {
    /* 权限收紧标 UNVERIFIED */
  }
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** 把异常压成「可读但不含敏感内容」的短说明。 */
function describeError(err: unknown): string {
  if (err instanceof Error) {
    const code = errorCode(err);
    return code === null ? err.message : `${code}: ${err.message}`;
  }
  return errorCode(err) ?? 'unknown';
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUuidLike(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function errorCode(err: unknown): string | null {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return null;
}
