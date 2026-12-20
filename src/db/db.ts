import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveAndValidateTestPath,
  resolveDataPaths,
  type DataPaths,
} from './dataPaths';
import type { DatabaseRuntimeOptions, KeyProvider } from '../core/runtimeConfig';
import { getRuntimeMode } from '../core/runtimeState';
import { assertOpenableBeforeWrite } from './openGuard';
import { judgeWalCheckpointResult } from './walCheckpoint';
import { installFtsTracking } from './ftsTracking';
import { installAttemptStateGuard } from './attemptStateGuard';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

/**
 * 业务库（租户库）迁移目录。DESKTOP-001A 新增导出：供 `createApp()` 拼装
 * `DatabaseRuntimeOptions` 使用（打包后由 `asarUnpack` 解包到同一相对位置）。
 */
export const tenantMigrationsDir = path.resolve(__dirname, '../../drizzle/migrations');
/** 控制库迁移目录。DESKTOP-001A 新增导出，用途同上。 */
export const controlMigrationsDir = path.resolve(__dirname, '../../drizzle/control-migrations');

type Conn = Database.Database;

/** `PRAGMA busy_timeout` 缺省值（毫秒）。 */
const DEFAULT_BUSY_TIMEOUT_MS = 5000;

// ---- 数据路径解析与测试隔离（必须早于任何副作用）----------------------------
//
// TASK-009C-01A2 统一路径契约：
//   1. 规范化一次、严格校验一次、所有消费者直接使用同一个已验证的确定绝对路径；
//   2. 任何必要路径缺失、含歧义空白、realpath 无法解析、越界或 SHINIAN_TENANT_DB 与
//      DATABASE_URL 不一致时，在任何 mkdirSync / new Database / 迁移 / 密钥读取之前拒绝；
//   3. 下游模块（aiSettings / resourceService）直接消费本模块导出的已验证常量，
//      不再重新读取或 trim process.env。
//
// DESKTOP-001A 变更：本段**保留**在模块加载期执行（它是安全守卫，不是数据库副作用），
// 唯一被移除的加载期副作用是「立即开库」（见下方懒加载区）。

/** 唯一一次解析与校验结果；此调用严格发生在任何文件系统或 SQLite 副作用之前。 */
export const DATA_PATHS: DataPaths = resolveDataPaths(process.env, REPO_ROOT);

// 将已验证的确定绝对路径同步回写 env，防止外部代码或派生子进程读到未规范化的旧值。
process.env.SHINIAN_CONTROL_DB = DATA_PATHS.controlPath;
process.env.SHINIAN_TENANT_DB = DATA_PATHS.tenantPath;
process.env.DATABASE_URL = DATA_PATHS.tenantPath;
process.env.SHINIAN_RESOURCE_DIR = DATA_PATHS.resourceDir;
process.env.SHINIAN_MASTER_KEY_FILE = DATA_PATHS.masterKeyFile;
process.env.SHINIAN_BACKUP_DIR = DATA_PATHS.backupDir;
if (DATA_PATHS.testRoot !== null) {
  process.env.SHINIAN_TEST_ROOT = DATA_PATHS.testRoot;
}

/**
 * 当前生效的数据路径。
 *
 * - `controlPath` / `tenantPath` / `resourceDir` / `backupDir` 使用 `export let`：
 *   类型仍是 `string`（**不是** getter / 函数），Web 模式取值与改造前逐字节一致；
 *   仅在桌面模式 `initDatabase({...})` 注入 Vault 路径后指向 Vault
 *   （ESM/TS 的 live binding 会让既有 `import { resourceDir }` 调用方看到新值）。
 * - `masterKeyFile` 语义不变（不参与 `DatabaseRuntimeOptions`；桌面模式由 KeyProvider 取代）。
 * - `testRoot` 是测试隔离判定基准，保持不可变（`const`）。
 */
export let controlPath: string = DATA_PATHS.controlPath;
export let tenantPath: string = DATA_PATHS.tenantPath;
export let resourceDir: string = DATA_PATHS.resourceDir;
export let masterKeyFile: string = DATA_PATHS.masterKeyFile;
export let backupDir: string = DATA_PATHS.backupDir;
export const testRoot: string | null = DATA_PATHS.testRoot;

// ---- 连接与迁移执行器 -------------------------------------------------------

/**
 * 打开一个 SQLite 连接。
 *
 * DESKTOP-001A：显式 `PRAGMA busy_timeout = 5000`（可由 `busyTimeoutMs` 覆盖）。
 * 桌面端备份/停机检查点与正在进行的写事务可能瞬时相撞，缺省 0ms 会让 better-sqlite3
 * 立刻抛 `SQLITE_BUSY`；Web 侧该 PRAGMA 只是把"立刻失败"改成"最多等待 5s"，不改变语义。
 */
function openDatabase(verifiedFile: string, busyTimeoutMs: number = DEFAULT_BUSY_TIMEOUT_MS): Conn {
  if (verifiedFile !== ':memory:') {
    fs.mkdirSync(path.dirname(verifiedFile), { recursive: true });
  }
  const conn = new Database(verifiedFile);
  // 外键与 WAL
  conn.pragma('foreign_keys = ON');
  conn.pragma('journal_mode = WAL');
  conn.pragma(`busy_timeout = ${Math.trunc(busyTimeoutMs)}`);
  return conn;
}

// 按文件顺序执行，已执行的记录在该库自己的 _migrations 表里。
// 两个目录（业务迁移 / 控制库迁移）共用这一份执行器，各自持有独立的 _migrations。
function runMigrations(
  conn: Conn,
  migrationsDir: string,
  label: string,
  allowPendingMigrations = false,
): void {
  if (!fs.existsSync(migrationsDir)) return;
  conn.exec(`CREATE TABLE IF NOT EXISTS _migrations (
    name TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL
  );`);
  const applied = conn.prepare('SELECT 1 FROM _migrations WHERE name = ?');
  const markApplied = conn.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  // ---- DESKTOP-BOOT-001 §07：桌面模式禁止「无门禁的静默升级」已有数据库 --------
  // 只有当桌面壳已完成升级前快照与写入者停机确认、并显式下发 `allowPendingMigrations: true`
  // 时才允许对既有库执行前向增量 SQL 迁移；否则依然 fail closed 拒绝。
  //  - 全新库（appliedCount === 0）不受影响：首次创建 Vault 的正常路径。
  //  - Web 模式（getRuntimeMode() !== 'desktop'）行为与此前**完全一致**，零回归。
  if (getRuntimeMode() === 'desktop' && !allowPendingMigrations) {
    const appliedRow = conn.prepare('SELECT COUNT(*) AS n FROM _migrations').get() as { n: number };
    const pending = files.filter((f) => !applied.get(f));
    if (appliedRow.n > 0 && pending.length > 0) {
      throw new Error(
        `[migration:${label}] 检测到 ${pending.length} 个待应用迁移（首个：${pending[0]}），`
          + '而本次启动未通过桌面升级门禁（allowPendingMigrations=false）：为避免无停机快照的静默升级，已拒绝启动。',
      );
    }
  }

  for (const file of files) {
    if (applied.get(file)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const statements = sql
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    // SQLite's table rebuild procedure keeps dependent tables intact.
    // 迁移文件可用首行 `-- rebuild: true` 声明自己会重建表；0016 为历史写法，保留兼容。
    const rebuild = /^\s*--\s*rebuild:\s*true\s*$/im.test(sql) || file === '0016_practice.sql';
    if (rebuild) conn.pragma('foreign_keys = OFF');
    try {
      const migrated = conn.transaction(() => {
        if (applied.get(file)) return false;
        for (const stmt of statements) conn.exec(stmt);
        if (rebuild && (conn.pragma('foreign_key_check') as unknown[]).length > 0) {
          throw new Error(`Foreign key check failed after ${file}`);
        }
        markApplied.run(file, Date.now());
        return true;
      }).immediate();
      if (migrated) console.log(`[migration:${label}] applied ${file}`);
    } finally {
      if (rebuild) conn.pragma('foreign_keys = ON');
    }
  }
}

// ---- 惰性初始化（DESKTOP-001A §3.2）----------------------------------------
//
// 改造前：`export const control = openDatabase(controlPath)` 与
// `export const defaultTenant = openTenant(tenantPath)` 在 **import 期**就开库，
// 于是 Core 无法"先拿配置、再开库"，也无法在桌面模式关闭时干净回收。
// 改造后：四个核心导出（control / controlDb / defaultTenant / sqlite / db）全部改为
// 首次访问才 `initDatabase()`，效果与改造前等价；Web 模式（无参 initDatabase）与今天一致。

let initialized = false;
let initializing = false;
/**
 * 数据库已关闭并封印。`closeAllDatabases()` 置 true；只要为 true，惰性访问一律抛错，
 * 必须由调用方显式 `initDatabase(带路径的选项)` 才能解除（DESKTOP-001A / core-audit MAJOR-2）。
 */
let sealed = false;
/** 已生效的运行时选项（供 closeAllDatabases 之后的重新装配与状态查询）。 */
let activeOptions: DatabaseRuntimeOptions | null = null;
let controlConn: Conn | null = null;
let controlDrizzleInstance: ReturnType<typeof drizzle> | null = null;
let defaultTenantConn: Conn | null = null;
const tenants = new Map<string, Conn>();
let keyProvider: KeyProvider | null = null;

/** 幂等：数据库是否已经完成初始化（连接已打开、迁移已执行）。 */
export function isDatabaseInitialized(): boolean {
  return initialized;
}

/** 取当前生效的运行时选项（未初始化时为 null）。新增导出，供 Core 装配与诊断使用。 */
export function getActiveDatabaseOptions(): DatabaseRuntimeOptions | null {
  return activeOptions;
}

/**
 * 校验并规范化一条注入路径。
 *
 * - `guardTestRoot = true`（数据路径）：测试模式下必须仍落在测试临时根内且不得落仓库正式目录
 *   （fail closed，与 `resolveDataPaths` 同一套守卫）；
 * - `guardTestRoot = false`（迁移目录这类**应用资源**）：只做字符串形态校验与绝对化，
 *   不做测试根包含性校验——它们天然位于仓库内，不是用户数据。
 */
function assertRuntimePath(
  label: string,
  raw: string,
  kind: 'file' | 'dir',
  guardTestRoot = true,
): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error(`[db] 拒绝启动：${label} 缺失或为空。`);
  }
  if (raw !== raw.trim()) {
    throw new Error(`[db] 拒绝启动：${label} 含前后空白。`);
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new Error(`[db] 拒绝启动：${label} 包含非法控制字符。`);
  }
  if (guardTestRoot && DATA_PATHS.testRoot !== null) {
    return resolveAndValidateTestPath(label, raw, DATA_PATHS.testRoot, REPO_ROOT, kind);
  }
  if (raw === ':memory:' && kind === 'file') return raw;
  return path.resolve(raw);
}

function resolveEffectiveOptions(
  options?: Partial<DatabaseRuntimeOptions>,
): DatabaseRuntimeOptions {
  const busyTimeoutMs = options?.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  if (!Number.isInteger(busyTimeoutMs) || busyTimeoutMs <= 0) {
    throw new Error('[db] 拒绝启动：busyTimeoutMs 必须是正整数（毫秒）。');
  }
  // DESKTOP-BOOT-003C FIX-C05：Vault 元信息路径是**可选**的（桌面由 SHELL 注入，
  // Web 模式不传 → 保持 undefined）。与其它路径同一套字符串形态校验，绝对化后透传。
  const vaultJsonPath = options?.vaultJsonPath === undefined
    ? undefined
    : assertRuntimePath('database.vaultJsonPath', options.vaultJsonPath, 'file');
  return {
    controlDbPath: assertRuntimePath(
      'database.controlDbPath', options?.controlDbPath ?? DATA_PATHS.controlPath, 'file',
    ),
    tenantDbPath: assertRuntimePath(
      'database.tenantDbPath', options?.tenantDbPath ?? DATA_PATHS.tenantPath, 'file',
    ),
    resourceDir: assertRuntimePath(
      'database.resourceDir', options?.resourceDir ?? DATA_PATHS.resourceDir, 'dir',
    ),
    backupDir: assertRuntimePath(
      'database.backupDir', options?.backupDir ?? DATA_PATHS.backupDir, 'dir',
    ),
    migrationsDir: assertRuntimePath(
      'database.migrationsDir', options?.migrationsDir ?? tenantMigrationsDir, 'dir', false,
    ),
    controlMigrationsDir: assertRuntimePath(
      'database.controlMigrationsDir',
      options?.controlMigrationsDir ?? controlMigrationsDir,
      'dir',
      false,
    ),
    busyTimeoutMs,
    keyProvider: options?.keyProvider ?? null,
    vaultJsonPath,
    allowPendingMigrations: options?.allowPendingMigrations === true,
  };
}

function sameRuntimeOptions(a: DatabaseRuntimeOptions, b: DatabaseRuntimeOptions): boolean {
  return a.controlDbPath === b.controlDbPath
    && a.tenantDbPath === b.tenantDbPath
    && a.resourceDir === b.resourceDir
    && a.backupDir === b.backupDir
    && a.migrationsDir === b.migrationsDir
    && a.controlMigrationsDir === b.controlMigrationsDir
    && (a.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS) === (b.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS);
}

function syncEnvFromActivePaths(): void {
  process.env.SHINIAN_CONTROL_DB = controlPath;
  process.env.SHINIAN_TENANT_DB = tenantPath;
  process.env.DATABASE_URL = tenantPath;
  process.env.SHINIAN_RESOURCE_DIR = resourceDir;
  process.env.SHINIAN_MASTER_KEY_FILE = masterKeyFile;
  process.env.SHINIAN_BACKUP_DIR = backupDir;
}

/**
 * 幂等初始化：打开控制库与默认租户库，执行迁移。
 *
 * - **无参调用 == 改造前的加载期行为**（按 env + REPO_ROOT 解析 `DATA_PATHS`，
 *   迁移目录取仓库 `drizzle/`）；Web 模式仍走这条路径，语义零变化。
 * - 传入 `options` 时按注入路径打开（桌面模式从 Vault 目录解析）。
 * - 桌面模式在打开任何连接之前先过 `assertOpenableBeforeWrite()`（DESKTOP-BOOT-003C
 *   FIX-C05 的只读门禁）：资源不完整 / vault.json 版本不支持 / 迁移历史未知 /
 *   有待应用升级 / 主密钥指纹不符，一律在**写入之前**拒绝；Web 模式不执行该门禁。
 * - 已初始化且路径不同 → 抛错（必须显式 `closeAllDatabases()` 再切换，
 *   避免同一进程同时写两份数据）。
 * - 失败时关闭已打开连接并保持"未初始化"，不留下半初始化状态（fail closed）。
 *
 * 使用者：`src/server/index.ts#createApp()`；既有调用方无需改动（惰性代理会自动调用）。
 * 状态：UNVERIFIED — 本轮仅源码与静态检查，未真实开库验证。
 */
export function initDatabase(options?: Partial<DatabaseRuntimeOptions>): DatabaseRuntimeOptions {
  // DESKTOP-001A 修复（core-audit MAJOR-2）：关闭后必须显式带 options 才能重开。
  // 原实现 close 后只把 initialized 置 false，任何残留的惰性访问都会走 `initDatabase()`
  // 无参 → 按 Web/产物默认路径**静默重开一个非 Vault 库**，并把 keyProvider 抹成 null。
  // 桌面进程里这条路径等于"关掉了 Vault 却悄悄打开了仓库默认库"，必须彻底堵死。
  //
  // DESKTOP-002 修复（lifecycle-audit MAJOR-1）：封印解除后若初始化**失败**，必须把
  // sealed 恢复原值。否则"解封 → 失败 → 惰性访问"会经 ensureInitialized() 无参重开默认库，
  // 正是上面这段想堵死的同类路径。
  const sealedBeforeInit = sealed;
  if (sealed) {
    if (options === undefined) {
      throw new Error(
        '[db] 拒绝重开：数据库已关闭。请显式传入数据库路径（桌面模式为 Vault 路径），'
          + '不得回落到默认数据目录。',
      );
    }
    sealed = false;
  }

  const requested = resolveEffectiveOptions(options);

  if (initialized && activeOptions) {
    if (options === undefined) return activeOptions;
    if (sameRuntimeOptions(activeOptions, requested)) {
      if (options.keyProvider !== undefined) keyProvider = options.keyProvider ?? null;
      return activeOptions;
    }
    throw new Error(
      '[db] 拒绝切换：数据库已初始化且路径不同。请先 closeAllDatabases() 再初始化新的数据目录。',
    );
  }
  if (initializing) {
    throw new Error('[db] 拒绝递归初始化：initDatabase 正在执行中。');
  }

  // 迁移目录是"显式注入的应用资源"，缺失时必须 fail closed，而不是让
  // runMigrations 静默跳过（否则会以 0 迁移建库，后续所有业务查询都会炸在缺表上）。
  for (const [label, dir] of [
    ['database.migrationsDir', requested.migrationsDir],
    ['database.controlMigrationsDir', requested.controlMigrationsDir],
  ] as const) {
    if (!fs.existsSync(dir)) {
      throw new Error(`[db] 拒绝启动：${label} 指向的目录不存在（${dir}）。`);
    }
  }

  // ---- DESKTOP-BOOT-003C FIX-C05：打开前只读门禁（任何 SQLite 写入之前）--------
  //
  // 为什么必须在这里：`openDatabase()` 的第一件事就是 `PRAGMA journal_mode = WAL`，
  // 那已经是对用户 Vault 的**第一次写入**。因此「迁移资源不完整 / vault.json 版本不支持 /
  // 库里有未知迁移历史 / 有升级待应用 / 主密钥拿不到或指纹不匹配」这些致命问题，
  // 必须在**创建任何连接之前**判定，且判定本身纯只读（不 mkdir、不建库、不写文件）。
  //
  // 仅在桌面模式生效：`runtimeMode !== 'desktop'`（Web）时这一整段**不执行**，
  // 行为与改造前逐字节一致（零回归）。`runMigrations()` 里那条桌面模式拒绝逻辑
  // **保留**，作为第二道防线。
  if (getRuntimeMode() === 'desktop') {
    // 即将生效的 keyProvider：显式传入优先，否则沿用已注入的 provider
    // （与下方 try 块内的赋值规则保持一致，避免"门禁看到 null、实际却用另一个 provider"）。
    const gateKeyProvider = options?.keyProvider !== undefined
      ? (options.keyProvider ?? null)
      : keyProvider;
    let gateFingerprint: string | null = null;
    try {
      gateFingerprint = gateKeyProvider?.getMasterKeyFingerprint?.() ?? null;
    } catch {
      // 取不到指纹就交给门禁按 db_key_state_unknown 拒绝，绝不在此处降级放行。
      gateFingerprint = null;
    }
    const guardReport = assertOpenableBeforeWrite({
      ...requested,
      expectedVaultId: null,
      keyProvider: gateKeyProvider,
      keyProviderFingerprint: gateFingerprint,
      // null = 不声明，由门禁自己从 vault.json 读取并比对。
      masterKeyFingerprint: null,
      allowPendingMigrations: requested.allowPendingMigrations === true,
    });
    // 非敏感日志：只有计数、状态与非敏感身份，不含密钥/令牌/正文。
    console.log(
      '[db:open-guard] 桌面打开前门禁通过：'
        + `format=${guardReport.formatVersion} schema=${guardReport.schemaVersion} `
        + `migrations[tenant=${guardReport.migrations.tenant.sqlFiles}`
        + `/control=${guardReport.migrations.control.sqlFiles}] `
        + guardReport.databases
          .map((entry) => `${entry.label}=${entry.state}(${entry.appliedCount}/${entry.candidateCount})`)
          .join(' ')
        + ` fingerprintChecked=${guardReport.fingerprintChecked}`,
    );
  }

  // DESKTOP-BOOT-003D FIX-03：**Web / CLI 入口不得直接改写受管桌面 Vault**。
  //
  // 判定极简且保守：只要目标目录里有 `vault.json`（即"这是一个桌面工作空间"），
  // 而当前不是桌面运行时，就直接拒绝。当前版本选择"禁止"而不是"再造一套跨入口协调"。
  if (getRuntimeMode() !== 'desktop') {
    const probeVaultJson = requested.vaultJsonPath
      ?? path.join(path.dirname(requested.controlDbPath), 'vault.json');
    if (fs.existsSync(probeVaultJson)) {
      throw new Error(
        '[db] 拒绝启动：目标数据库属于一个受管桌面 Vault（检测到 .shinian/vault.json），'
          + 'Web / CLI 模式不得直接写入它。请使用桌面应用打开该工作空间。'
          + `（vault.json=${probeVaultJson}）`,
      );
    }
  }

  initializing = true;
  const openedNow: Conn[] = [];
  try {
    // 与「已初始化」分支保持对称：只有调用方**显式**给出 keyProvider 时才覆盖，
    // 否则保留已注入的 provider（core-audit D：原无条件赋值会把注入的 provider 抹成 null）。
    if (options?.keyProvider !== undefined) {
      keyProvider = options.keyProvider ?? null;
    }

    const allowPending = requested.allowPendingMigrations === true;
    const controlInstance = openDatabase(requested.controlDbPath, requested.busyTimeoutMs);
    openedNow.push(controlInstance);
    runMigrations(controlInstance, requested.controlMigrationsDir, 'control', allowPending);
    controlConn = controlInstance;
    controlDrizzleInstance = drizzle(controlInstance);

    // 租户库：显式传入迁移目录，不再依赖 activeOptions 的赋值顺序。
    const tenant = openTenantConn(
      requested.tenantDbPath,
      requested.busyTimeoutMs,
      requested.migrationsDir,
      allowPending,
    );
    defaultTenantConn = tenant;

    // 生效路径（Web 默认值与 DATA_PATHS 完全一致；桌面为 Vault 路径）。
    // 放在两个库都成功打开**之后**：中段失败时模块级路径与 env 保持原值，
    // 避免出现「env 已指向 Vault、initialized 却为 false」的不一致状态（core-audit MAJOR-3）。
    controlPath = requested.controlDbPath;
    tenantPath = requested.tenantDbPath;
    resourceDir = requested.resourceDir;
    backupDir = requested.backupDir;
    syncEnvFromActivePaths();

    activeOptions = { ...requested };
    initialized = true;
    return activeOptions;
  } catch (error) {
    for (const conn of openedNow) {
      try {
        if (conn.open) conn.close();
      } catch {
        // 关闭失败不掩盖原始错误
      }
    }
    for (const conn of tenants.values()) {
      try {
        if (conn.open) conn.close();
      } catch {
        // 同上
      }
    }
    tenants.clear();
    controlConn = null;
    controlDrizzleInstance = null;
    defaultTenantConn = null;
    activeOptions = null;
    initialized = false;
    // 初始化失败必须恢复封印：否则「解封 → 失败 → 惰性访问」会经 ensureInitialized()
    // 无参重开默认库（lifecycle-audit MAJOR-1）。
    sealed = sealedBeforeInit;
    throw error;
  } finally {
    initializing = false;
  }
}

/** 首次访问核心导出时自动初始化（等价改造前的加载期开库）。 */
function ensureInitialized(): void {
  if (initialized) return;
  // 已关闭（closeAllDatabases）之后绝不惰性重开默认库。
  if (sealed) {
    throw new Error(
      '[db] 数据库已关闭：拒绝惰性重开。若确需重开，请显式调用 initDatabase(带数据库路径的选项)。',
    );
  }
  initDatabase();
}

/** 单个库的关闭结论（DESKTOP-BOOT-003C FIX-C03：分别记录 WAL checkpoint 与 close 结果）。 */
export type DatabaseCloseState = 'ok' | 'failed' | 'skipped' | 'not-initialized';

export interface DatabaseCloseEntry {
  /** `control` / `tenant` / `tenant:<path 摘要>`，不含完整用户路径。 */
  readonly label: string;
  readonly walCheckpoint: DatabaseCloseState;
  readonly close: DatabaseCloseState;
  /** 非敏感错误码（如 `SQLITE_BUSY`），无错误为 null。 */
  readonly error: string | null;
}

/**
 * 关闭全部数据库的结论。
 *
 * 审计要求「不得把进程退出等同于数据库正常停机」，因此关闭结果必须**可被上层如实记录**：
 *  - `dbClose`：全部库都关闭成功才算 `ok`；没有任何已打开库为 `not-initialized`；
 *  - `walCheckpoint`：任一库 checkpoint 失败即 `failed`（不被 close 成功掩盖）。
 */
export interface DatabaseCloseReport {
  readonly databases: readonly DatabaseCloseEntry[];
  readonly dbClose: DatabaseCloseState;
  readonly walCheckpoint: DatabaseCloseState;
}

/** 从异常里取一个可安全记录的错误码（不含路径/正文）。 */
function sqliteErrorCodeOf(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const code = (err as { readonly code?: unknown }).code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code)) return code;
  return null;
}

/**
 * 依次 `PRAGMA wal_checkpoint(TRUNCATE)` 再关闭所有连接（control + 所有 tenant）。幂等。
 *
 * 关闭顺序无关（每个连接独立），检查点保证关闭后不留 `-wal`/`-shm` 残留，
 * 满足架构 §6 第 1 层"正常停机后无 -wal/-shm 残留"与桌面端干净退出要求。
 *
 * DESKTOP-BOOT-003C FIX-C03：返回值改为**逐库结论 + 汇总**，供 Core 子进程在
 * `shinian:core:stopped` 回执里如实上报（旧实现直接吞掉所有异常，主进程无从判断
 * 「数据库是否真的正常停机」）。
 */
export function closeAllDatabases(): DatabaseCloseReport {
  const ordered: Conn[] = [];
  const labels: string[] = [];
  const seen = new Set<Conn>();
  const push = (conn: Conn | null, label: string): void => {
    if (!conn || seen.has(conn)) return;
    seen.add(conn);
    ordered.push(conn);
    labels.push(label);
  };
  push(controlConn, 'control');
  let tenantIndex = 0;
  for (const conn of tenants.values()) {
    tenantIndex += 1;
    push(conn, `tenant#${tenantIndex}`);
  }
  push(defaultTenantConn, 'tenant:default');

  const entries: DatabaseCloseEntry[] = [];
  for (const [index, conn] of ordered.entries()) {
    const label = labels[index] ?? `db#${index}`;
    let walCheckpoint: DatabaseCloseState = 'skipped';
    let closeState: DatabaseCloseState = 'skipped';
    let error: string | null = null;
    try {
      if (conn.open) {
        // DESKTOP-BOOT-003D FIX-04：**必须检查实际返回值**。
        // `wal_checkpoint(TRUNCATE)` 返回 (busy, log, checkpointed)；旧实现只要不抛错就记 `ok`，
        // 于是 busy=1（还有读者占用、checkpoint 没做成）也会被当成"干净关闭"上报。
        const verdict = judgeWalCheckpointResult(conn.pragma('wal_checkpoint(TRUNCATE)') as unknown);
        walCheckpoint = verdict.state;
        if (verdict.reason !== null) error = verdict.reason;
      }
    } catch (err: unknown) {
      // 检查点失败不应阻止关闭（例如仍有未完成读事务），但必须**如实记录**。
      walCheckpoint = 'failed';
      error = sqliteErrorCodeOf(err);
    }
    try {
      if (conn.open) conn.close();
      closeState = 'ok';
    } catch (err: unknown) {
      closeState = 'failed';
      error = sqliteErrorCodeOf(err) ?? error;
    }
    entries.push({ label, walCheckpoint, close: closeState, error });
  }

  const dbClose: DatabaseCloseState = entries.length === 0
    ? 'not-initialized'
    : entries.every((entry) => entry.close === 'ok') ? 'ok' : 'failed';
  const walCheckpoint: DatabaseCloseState = entries.length === 0
    ? 'not-initialized'
    : entries.some((entry) => entry.walCheckpoint === 'failed') ? 'failed' : 'ok';

  tenants.clear();
  controlConn = null;
  controlDrizzleInstance = null;
  defaultTenantConn = null;
  activeOptions = null;
  initialized = false;
  // 封印：关闭之后的任何惰性访问都不允许用默认路径静默重开（见 ensureInitialized / initDatabase）。
  sealed = true;

  return { databases: entries, dbClose, walCheckpoint };
}

/**
 * 设置/读取主密钥提供者。`null` = 回落 `masterKeyFile` 文件读取（Web 现行为逐字节一致）。
 * 使用者：`createApp()`（装配期注入桌面 KeyProvider）与 `aiSettings.ensureMasterKey()`。
 */
export function setKeyProvider(provider: KeyProvider | null): void {
  keyProvider = provider;
}

export function getKeyProvider(): KeyProvider | null {
  return keyProvider;
}

// ---- 控制库：账号与会话（与业务数据物理分离）--------------------------------

function requireControl(): Conn {
  ensureInitialized();
  if (!controlConn) throw new Error('[db] 控制库尚未初始化。');
  return controlConn;
}

/**
 * 惰性连接代理 → 真实连接的反查表。
 *
 * 为什么要反查：`runWithTenant(defaultTenant, ...)` / `enterTenant(defaultTenant)` 会把
 * **代理对象**放进上下文，而 `sqlite` / `db` 必须像改造前一样把 drizzle 与事务作用在
 * **真实连接**上（`drizzle(proxy)` 虽可运行，但会引入不必要的双重代理开销与未知行为）。
 */
const lazyConnResolvers = new WeakMap<object, () => Conn>();

function realConnOf(conn: Conn): Conn {
  const resolver = lazyConnResolvers.get(conn as unknown as object);
  return resolver ? resolver() : conn;
}

/** 把任意连接包装成"首次访问才初始化"的惰性连接（类型仍是 `Database.Database`）。 */
function lazyConn(resolve: () => Conn): Conn {
  const proxy = new Proxy({} as Conn, {
    get(_target, property) {
      const conn = resolve();
      const value = (conn as unknown as Record<PropertyKey, unknown>)[property];
      return typeof value === 'function'
        ? (value as (...args: unknown[]) => unknown).bind(conn)
        : value;
    },
    has(_target, property) {
      const conn = resolve();
      return property in (conn as unknown as object);
    },
  }) as Conn;
  lazyConnResolvers.set(proxy as unknown as object, resolve);
  return proxy;
}

/** 控制库连接（账号/会话）。类型与语义与改造前一致：`Database.Database`。 */
export const control: Conn = lazyConn(requireControl);

/** 控制库的 drizzle 实例（改造前为模块加载期创建；现为首次访问时创建）。 */
export const controlDb: ReturnType<typeof drizzle> = new Proxy({} as ReturnType<typeof drizzle>, {
  get(_target, property) {
    ensureInitialized();
    if (!controlDrizzleInstance) throw new Error('[db] 控制库尚未初始化。');
    const instance = controlDrizzleInstance;
    const value = (instance as unknown as Record<PropertyKey, unknown>)[property];
    return typeof value === 'function'
      ? (value as (...args: unknown[]) => unknown).bind(instance)
      : value;
  },
}) as ReturnType<typeof drizzle>;

// ---- 租户库：全部业务数据 ---------------------------------------------------

export function openTenant(file: string, busyTimeoutMs?: number): Conn {
  // DESKTOP-002 修复（lifecycle-audit MAJOR-8）：封印后不允许再开租户库。
  // 否则 closeAllDatabases() 之后仍可经此入口新建连接并跑迁移，绕过封印语义
  // （与 ensureInitialized() 的守卫不一致）。
  if (sealed) {
    throw new Error(
      '[db] 数据库已关闭：拒绝打开新的租户库。若确需重开，请显式调用 initDatabase(带数据库路径的选项)。',
    );
  }
  const verifiedFile =
    DATA_PATHS.testRoot !== null
      ? resolveAndValidateTestPath('openTenant', file, DATA_PATHS.testRoot, REPO_ROOT, 'file')
      : file === ':memory:'
        ? file
        : path.resolve(file);
  return openTenantConn(verifiedFile, busyTimeoutMs);
}

function openTenantConn(
  verifiedFile: string,
  busyTimeoutMs?: number,
  migrationsDir?: string,
  allowPendingMigrations = false,
): Conn {
  const opened = tenants.get(verifiedFile);
  if (opened) return opened;
  const conn = openDatabase(
    verifiedFile,
    busyTimeoutMs ?? activeOptions?.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS,
  );
  try {
    // DESKTOP-001A 修复：迁移目录必须由**调用方显式传入**。
    // 原实现读 `activeOptions?.migrationsDir`，但 initDatabase 里 activeOptions 是在
    // 打开默认租户库**之后**才赋值的（顺序陷阱），因此初始化期恒为 null，回落到常量
    // `tenantMigrationsDir`。该常量按产物位置解析（dist/core/db/db.js → `<app>/dist/drizzle/migrations`），
    // 与注入的 `<app>/drizzle/migrations` 不一致；而 runMigrations 对不存在的目录**静默返回**，
    // 结果是桌面端默认租户库 0 迁移建库且不报错。现改为显式传参，并在 initDatabase 内校验目录存在。
    runMigrations(
      conn,
      migrationsDir ?? activeOptions?.migrationsDir ?? tenantMigrationsDir,
      'tenant',
      allowPendingMigrations,
    );
    installAttemptStateGuard(conn);
    installFtsTracking(conn);
  } catch (error) {
    // 迁移失败：立刻关闭，避免留下一个未登记的悬空连接
    try {
      if (conn.open) conn.close();
    } catch {
      // 忽略：不掩盖原始迁移错误
    }
    throw error;
  }
  tenants.set(verifiedFile, conn);
  return conn;
}

/** 默认（唯一的）租户库。启动期任务与 P1 的请求都落在它上面（首次访问才开库）。 */
export const defaultTenant: Conn = lazyConn(() => {
  ensureInitialized();
  if (!defaultTenantConn) throw new Error('[db] 默认租户库尚未初始化。');
  return defaultTenantConn;
});

// ---- 租户上下文 -------------------------------------------------------------

const tenantStorage = new AsyncLocalStorage<Conn>();

/**
 * 取当前请求绑定的租户库。
 * 没有上下文时**直接抛错**：宁可失败，也不能让业务查询落到别的账号的库上。
 */
export function currentTenant(): Conn {
  const conn = tenantStorage.getStore();
  if (!conn) {
    throw new Error('缺少租户数据库上下文：业务数据访问必须发生在已认证的请求内。');
  }
  return conn;
}

/** 在指定租户库上下文中同步执行（用于启动期任务与脚本）。 */
export function runWithTenant<T>(conn: Conn, fn: () => T): T {
  return tenantStorage.run(conn, fn);
}

/** 把当前异步上下文绑定到租户库（Fastify 请求钩子内使用）。 */
export function enterTenant(conn: Conn): void {
  tenantStorage.enterWith(conn);
}

// ---- 兼容导出：既有的 sqlite.prepare(...) 与 db.select()... 调用点无需改动 ---

/** 动态报表只接受 SQLite 判定为只读的语句，不依据 SQL 字符串前缀授权。 */
export function prepareRead(sql: string) {
  const statement = sqlite.prepare(sql);
  if (!statement.readonly) throw new Error('报表查询不得写入数据库');
  return statement;
}

const drizzleCache = new WeakMap<Conn, ReturnType<typeof drizzle>>();
function tenantDrizzle(conn: Conn): ReturnType<typeof drizzle> {
  let instance = drizzleCache.get(conn);
  if (!instance) {
    instance = drizzle(conn);
    drizzleCache.set(conn, instance);
  }
  return instance;
}

export const sqlite = new Proxy({} as Conn, {
  get(_target, property) {
    ensureInitialized();
    const conn = realConnOf(currentTenant());
    const value = (conn as unknown as Record<PropertyKey, unknown>)[property];
    return typeof value === 'function' ? value.bind(conn) : value;
  },
}) as Conn;

export const db = new Proxy({} as ReturnType<typeof drizzle>, {
  get(_target, property) {
    ensureInitialized();
    const instance = tenantDrizzle(realConnOf(currentTenant()));
    const value = (instance as unknown as Record<PropertyKey, unknown>)[property];
    return typeof value === 'function' ? value.bind(instance) : value;
  },
}) as ReturnType<typeof drizzle>;
