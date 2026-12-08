import fs from 'node:fs';
import path from 'node:path';

/**
 * 拾念 SHINIAN · 统一数据路径契约（TASK-009C-01D-A2）
 *
 * 核心原则：
 *   规范化一次 → 校验一次 → 所有下游消费同一个经过验证的确定绝对路径。
 *
 * 严格无副作用：
 *   本模块只调用 fs.lstatSync / fs.statSync / fs.realpathSync(.native)，
 *   绝不创建目录、绝不打开 SQLite、绝不读取密钥、绝不写入或删除任何文件。
 */

export type DataPaths = Readonly<{
  controlPath: string;
  tenantPath: string;
  resourceDir: string;
  masterKeyFile: string;
  backupDir: string;
  testRoot: string | null;
}>;

export type PathKind = 'file' | 'dir' | 'any';

export class TestIsolationError extends Error {
  readonly code = 'test_isolation' as const;

  constructor(message: string) {
    super(message);
    this.name = 'TestIsolationError';
  }
}

/** 去除 Windows \\?\ 普通长路径前缀，保持各消费者（含 better-sqlite3）路径语义一致。 */
function stripWinLongPrefix(p: string): string {
  if (process.platform === 'win32' && p.startsWith('\\\\?\\') && !p.startsWith('\\\\?\\UNC\\')) {
    return p.slice(4);
  }
  return p;
}

function realpathNativeStrict(target: string): string {
  const fn = fs.realpathSync.native ?? fs.realpathSync;
  return stripWinLongPrefix(fn(target));
}

/** 仅用于构造仓库禁用基准路径（源码副本中 db/ 或 backups/ 可能尚不存在）。 */
function resolveAnchorBestEffort(target: string): string {
  const absolute = path.resolve(target);
  let current = absolute;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathNativeStrict(current);
      return tail.length > 0 ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function normalizeForCompare(target: string): string {
  const resolved = stripWinLongPrefix(path.resolve(target));
  const root = path.parse(resolved).root;
  const trimmed = resolved === root ? resolved : resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export function isInsidePath(child: string, parent: string): boolean {
  const c = normalizeForCompare(child);
  const p = normalizeForCompare(parent);
  if (c === p) return true;
  const rel = path.relative(p, c);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 校验输入字符串本身没有歧义：
 * - 拒绝非字符串、空串、前后空白（防止 better-sqlite3 / 下游 trim 导致校验与消费分叉）
 * - 拒绝控制字符 / NUL
 * - 拒绝路径段首尾空白（例如 " ../outside" 或 "sub /a.sqlite"）
 * - 拒绝 SQLite 特殊伪路径（:memory: / file:）
 * - 拒绝 Windows 驱动器相对路径（如 C:foo）与设备命名空间前缀（\\.\ / \\?\）
 */
export function assertUnambiguousRawPath(label: string, raw: unknown): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new TestIsolationError(`[test-isolation] 拒绝启动：${label} 缺失或为空。`);
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new TestIsolationError(`[test-isolation] 拒绝启动：${label} 包含非法控制字符。`);
  }
  if (raw !== raw.trim()) {
    throw new TestIsolationError(
      `[test-isolation] 拒绝启动：${label} 包含前后空白（${JSON.stringify(raw)}），存在路径解析歧义。`,
    );
  }
  const lower = raw.toLowerCase();
  if (lower === ':memory:' || lower.startsWith('file:')) {
    throw new TestIsolationError(
      `[test-isolation] 拒绝启动：${label} 不允许使用 SQLite 特殊伪路径（${JSON.stringify(raw)}）。`,
    );
  }
  if (process.platform === 'win32') {
    if (/^[A-Za-z]:(?![\\/])/.test(raw)) {
      throw new TestIsolationError(
        `[test-isolation] 拒绝启动：${label} 包含歧义的驱动器相对路径（${JSON.stringify(raw)}）。`,
      );
    }
    if (raw.startsWith('\\\\.\\') || raw.startsWith('\\\\?\\')) {
      throw new TestIsolationError(
        `[test-isolation] 拒绝启动：${label} 不允许使用 Windows 设备前缀路径（${JSON.stringify(raw)}）。`,
      );
    }
  }
  const segments = raw.split(/[\\/]/);
  for (const seg of segments) {
    if (seg.length > 0 && seg !== seg.trim()) {
      throw new TestIsolationError(
        `[test-isolation] 拒绝启动：${label} 的路径段包含前后空白（${JSON.stringify(raw)}），存在路径解析歧义。`,
      );
    }
  }
  return raw;
}

/**
 * 严格解析已存在或尚不存在路径的实际规范位置：
 * - 用 lstatSync（不跟随链接）向上定位最近已存在的真实文件系统节点；
 *   因此悬空符号链接 / 悬空 Windows 目录联接会被立即命中，不会被当成「尚不存在」跳过。
 * - 对命中的已存在节点执行 realpathSync.native，**禁止失败后回退字面路径**。
 * - 若目标尚不存在（tail 非空），最近已存在祖先必须是目录，否则拒绝。
 */
export function resolveCanonicalPathStrict(label: string, rawPath: string): string {
  const checkedRaw = assertUnambiguousRawPath(label, rawPath);
  const absolute = path.resolve(checkedRaw);
  let current = absolute;
  const tail: string[] = [];

  for (;;) {
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        const parent = path.dirname(current);
        if (parent === current) {
          throw new TestIsolationError(
            `[test-isolation] 拒绝启动：${label} 无法确定实际位置（根目录或盘符不存在：${absolute}）。`,
          );
        }
        tail.unshift(path.basename(current));
        current = parent;
        continue;
      }
      throw new TestIsolationError(
        `[test-isolation] 拒绝启动：${label} 无法检查路径状态（${current}，错误：${code ?? String(err)}）。`,
      );
    }

    let realBase: string;
    try {
      realBase = realpathNativeStrict(current);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      throw new TestIsolationError(
        `[test-isolation] 拒绝启动：${label} 无法解析 realpath（可能为悬空符号链接、悬空目录联接、循环链接或无权限：${current}，错误：${code ?? String(err)}）。`,
      );
    }

    if (tail.length > 0) {
      let resolvedStat: fs.Stats;
      try {
        resolvedStat = fs.statSync(realBase);
      } catch (err: unknown) {
        const code = (err as NodeJS.ErrnoException | null)?.code;
        throw new TestIsolationError(
          `[test-isolation] 拒绝启动：${label} 祖先路径不可访问（${realBase}，错误：${code ?? String(err)}）。`,
        );
      }
      if (!resolvedStat.isDirectory()) {
        throw new TestIsolationError(
          `[test-isolation] 拒绝启动：${label} 的已存在祖先不是目录（${realBase}）。`,
        );
      }
    } else if (stat.isSymbolicLink()) {
      // 已存在的符号链接/目录联接：realBase 已是解析后的真实目标，继续由调用方核对范围与类型。
    }

    const canonical = tail.length > 0 ? path.join(realBase, ...tail) : realBase;
    return stripWinLongPrefix(path.resolve(canonical));
  }
}

function forbiddenRootsOf(repoRoot: string): Array<{ name: string; path: string }> {
  return [
    { name: '仓库正式数据库目录 db/', path: resolveAnchorBestEffort(path.join(repoRoot, 'db')) },
    { name: '仓库正式备份目录 backups/', path: resolveAnchorBestEffort(path.join(repoRoot, 'backups')) },
  ];
}

/**
 * 校验并解析 SHINIAN_TEST_ROOT：
 * - 未设置（undefined）→ 返回 null（非测试模式）。
 * - 已设置 → 必须无前后空白、已存在、为真实目录（自身不能是符号链接或目录联接）、
 *   不能是文件系统根目录、不能是仓库根目录或落入仓库 db/、backups/。
 */
export function resolveTestRootStrict(
  rawRoot: string | undefined,
  repoRoot: string,
): string | null {
  if (rawRoot === undefined) return null;

  const checked = assertUnambiguousRawPath('SHINIAN_TEST_ROOT', rawRoot);
  const absolute = path.resolve(checked);

  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(absolute);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    throw new TestIsolationError(
      `[test-isolation] 拒绝启动：SHINIAN_TEST_ROOT 不存在或不可访问（${absolute}，错误：${code ?? String(err)}）。`,
    );
  }
  if (lstat.isSymbolicLink()) {
    throw new TestIsolationError(
      `[test-isolation] 拒绝启动：SHINIAN_TEST_ROOT 不能是符号链接或目录联接（${absolute}）。`,
    );
  }
  if (!lstat.isDirectory()) {
    throw new TestIsolationError(
      `[test-isolation] 拒绝启动：SHINIAN_TEST_ROOT 必须是已存在的目录（${absolute}）。`,
    );
  }

  let realRoot: string;
  try {
    realRoot = realpathNativeStrict(absolute);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    throw new TestIsolationError(
      `[test-isolation] 拒绝启动：SHINIAN_TEST_ROOT 无法解析 realpath（${absolute}，错误：${code ?? String(err)}）。`,
    );
  }

  if (path.dirname(realRoot) === realRoot) {
    throw new TestIsolationError(
      `[test-isolation] 拒绝启动：SHINIAN_TEST_ROOT 不能是文件系统根目录（${realRoot}）。`,
    );
  }

  const repoReal = resolveAnchorBestEffort(repoRoot);
  if (normalizeForCompare(realRoot) === normalizeForCompare(repoReal)) {
    throw new TestIsolationError(
      `[test-isolation] 拒绝启动：SHINIAN_TEST_ROOT 不能指向仓库根目录（${realRoot}）。`,
    );
  }

  for (const forbidden of forbiddenRootsOf(repoRoot)) {
    if (isInsidePath(realRoot, forbidden.path)) {
      throw new TestIsolationError(
        `[test-isolation] 拒绝启动：SHINIAN_TEST_ROOT 指向${forbidden.name}（${realRoot}）。`,
      );
    }
  }

  return realRoot;
}

/**
 * 校验测试模式下的单条数据路径，返回经过规范化与 realpath 校验的确定绝对路径。
 * 消费者必须直接使用该返回值，不得再用原始输入字符串。
 */
export function resolveAndValidateTestPath(
  label: string,
  rawValue: string | undefined,
  testRoot: string,
  repoRoot: string,
  kind: PathKind = 'any',
): string {
  const canonical = resolveCanonicalPathStrict(label, rawValue ?? '');

  if (!isInsidePath(canonical, testRoot)) {
    throw new TestIsolationError(
      [
        '[test-isolation] 拒绝启动：数据路径越界。',
        `  - ${label} 解析后的实际位置 ${canonical} 不在测试临时根 ${testRoot} 内`,
        '  - 判定基于规范化与严格 realpath，符号链接与 Windows 目录联接按解析后的真实位置计算。',
        '  - 本次未创建任何目录、未打开任何数据库、未执行任何迁移、未读取任何密钥。',
      ].join('\n'),
    );
  }

  for (const forbidden of forbiddenRootsOf(repoRoot)) {
    if (isInsidePath(canonical, forbidden.path)) {
      throw new TestIsolationError(
        [
          '[test-isolation] 拒绝启动：数据路径指向仓库正式数据目录。',
          `  - ${label} 解析后的实际位置 ${canonical} 落入${forbidden.name}（${forbidden.path}）`,
          '  - 本次未创建任何目录、未打开任何数据库、未执行任何迁移、未读取任何密钥。',
        ].join('\n'),
      );
    }
  }

  if (kind === 'file') {
    if (typeof rawValue === 'string' && /[\\/]$/.test(rawValue)) {
      throw new TestIsolationError(
        `[test-isolation] 拒绝启动：${label} 期望文件路径，但以路径分隔符结尾（${JSON.stringify(rawValue)}）。`,
      );
    }
    if (normalizeForCompare(canonical) === normalizeForCompare(testRoot)) {
      throw new TestIsolationError(
        `[test-isolation] 拒绝启动：${label} 不能直接等于测试临时根目录本身（${canonical}）。`,
      );
    }
    try {
      const st = fs.statSync(canonical);
      if (st.isDirectory()) {
        throw new TestIsolationError(
          `[test-isolation] 拒绝启动：${label} 期望文件路径，但实际指向已存在目录（${canonical}）。`,
        );
      }
    } catch (err: unknown) {
      if (err instanceof TestIsolationError) throw err;
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT') {
        throw new TestIsolationError(
          `[test-isolation] 拒绝启动：${label} 目标状态不可访问（${canonical}，错误：${code ?? String(err)}）。`,
        );
      }
    }
  } else if (kind === 'dir') {
    try {
      const st = fs.statSync(canonical);
      if (!st.isDirectory()) {
        throw new TestIsolationError(
          `[test-isolation] 拒绝启动：${label} 期望目录路径，但实际指向非目录文件（${canonical}）。`,
        );
      }
    } catch (err: unknown) {
      if (err instanceof TestIsolationError) throw err;
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code !== 'ENOENT') {
        throw new TestIsolationError(
          `[test-isolation] 拒绝启动：${label} 目录状态不可访问（${canonical}，错误：${code ?? String(err)}）。`,
        );
      }
    }
  }

  return canonical;
}

function resolveProductionPath(raw: string | undefined, fallback: string): string {
  const trimmed = raw?.trim();
  if (!trimmed) return path.resolve(fallback);
  if (trimmed === ':memory:') return trimmed;
  return path.resolve(trimmed);
}

/**
 * 统一解析并校验全部后端数据路径（必须在任何数据库打开、目录创建、迁移、密钥读取之前调用）。
 *
 * - 非测试模式（未设置 SHINIAN_TEST_ROOT）：沿用既有部署默认值，并规范为确定绝对路径。
 * - 测试模式（设置了 SHINIAN_TEST_ROOT）：
 *   1. SHINIAN_TEST_ROOT 必须合法且为已存在真实目录；
 *   2. SHINIAN_CONTROL_DB、业务库（SHINIAN_TENANT_DB / DATABASE_URL）、
 *      SHINIAN_RESOURCE_DIR、SHINIAN_MASTER_KEY_FILE、SHINIAN_BACKUP_DIR 全部必须显式给出；
 *   3. 若 SHINIAN_TENANT_DB 与 DATABASE_URL 同时存在，二者都必须合法且指向同一个实际测试数据库；
 *   4. 所有路径均经严格规范化与 realpath 校验，返回冻结后的确定绝对路径，供全部消费者直接使用。
 */
export function resolveDataPaths(
  env: NodeJS.ProcessEnv = process.env,
  repoRoot: string,
): DataPaths {
  const testRoot = resolveTestRootStrict(env.SHINIAN_TEST_ROOT, repoRoot);

  if (!testRoot) {
    const tenantRaw = env.SHINIAN_TENANT_DB?.trim() || env.DATABASE_URL?.trim();
    return Object.freeze({
      controlPath: resolveProductionPath(env.SHINIAN_CONTROL_DB, path.join(repoRoot, 'db', 'control.sqlite')),
      tenantPath: resolveProductionPath(tenantRaw, path.join(repoRoot, 'db', 'shinian.sqlite')),
      resourceDir: resolveProductionPath(env.SHINIAN_RESOURCE_DIR, path.join(repoRoot, 'db', 'resources')),
      masterKeyFile: resolveProductionPath(env.SHINIAN_MASTER_KEY_FILE, path.join(repoRoot, 'db', 'master.key')),
      backupDir: resolveProductionPath(env.SHINIAN_BACKUP_DIR, path.join(repoRoot, 'backups')),
      testRoot: null,
    });
  }

  const hasControl = env.SHINIAN_CONTROL_DB !== undefined;
  const hasTenantDb = env.SHINIAN_TENANT_DB !== undefined;
  const hasDatabaseUrl = env.DATABASE_URL !== undefined;
  const hasResource = env.SHINIAN_RESOURCE_DIR !== undefined;
  const hasMasterKey = env.SHINIAN_MASTER_KEY_FILE !== undefined;
  const hasBackup = env.SHINIAN_BACKUP_DIR !== undefined;

  const missing: string[] = [];
  if (!hasControl) missing.push('SHINIAN_CONTROL_DB');
  if (!hasTenantDb && !hasDatabaseUrl) missing.push('SHINIAN_TENANT_DB 或 DATABASE_URL');
  if (!hasResource) missing.push('SHINIAN_RESOURCE_DIR');
  if (!hasMasterKey) missing.push('SHINIAN_MASTER_KEY_FILE');
  if (!hasBackup) missing.push('SHINIAN_BACKUP_DIR');

  if (missing.length > 0) {
    throw new TestIsolationError(
      [
        '[test-isolation] 拒绝启动：测试模式下数据路径必须显式给出（不回退默认部署路径）。',
        ...missing.map((name) => `  - 缺少 ${name}`),
        '  - 本次未创建任何目录、未打开任何数据库、未执行任何迁移、未读取任何密钥。',
      ].join('\n'),
    );
  }

  const controlPath = resolveAndValidateTestPath(
    'SHINIAN_CONTROL_DB',
    env.SHINIAN_CONTROL_DB,
    testRoot,
    repoRoot,
    'file',
  );

  let tenantPath: string;
  if (hasTenantDb && hasDatabaseUrl) {
    const resolvedTenant = resolveAndValidateTestPath(
      'SHINIAN_TENANT_DB',
      env.SHINIAN_TENANT_DB,
      testRoot,
      repoRoot,
      'file',
    );
    const resolvedDbUrl = resolveAndValidateTestPath(
      'DATABASE_URL',
      env.DATABASE_URL,
      testRoot,
      repoRoot,
      'file',
    );
    if (normalizeForCompare(resolvedTenant) !== normalizeForCompare(resolvedDbUrl)) {
      throw new TestIsolationError(
        [
          '[test-isolation] 拒绝启动：SHINIAN_TENANT_DB 与 DATABASE_URL 必须指向同一实际测试数据库。',
          `  - SHINIAN_TENANT_DB 解析结果：${resolvedTenant}`,
          `  - DATABASE_URL      解析结果：${resolvedDbUrl}`,
          '  - 本次未创建任何目录、未打开任何数据库、未执行任何迁移、未读取任何密钥。',
        ].join('\n'),
      );
    }
    tenantPath = resolvedTenant;
  } else if (hasTenantDb) {
    tenantPath = resolveAndValidateTestPath(
      'SHINIAN_TENANT_DB',
      env.SHINIAN_TENANT_DB,
      testRoot,
      repoRoot,
      'file',
    );
  } else {
    tenantPath = resolveAndValidateTestPath(
      'DATABASE_URL',
      env.DATABASE_URL,
      testRoot,
      repoRoot,
      'file',
    );
  }

  if (normalizeForCompare(controlPath) === normalizeForCompare(tenantPath)) {
    throw new TestIsolationError(
      `[test-isolation] 拒绝启动：SHINIAN_CONTROL_DB 与业务库不能指向同一个文件（${controlPath}）。`,
    );
  }

  const resourceDir = resolveAndValidateTestPath(
    'SHINIAN_RESOURCE_DIR',
    env.SHINIAN_RESOURCE_DIR,
    testRoot,
    repoRoot,
    'dir',
  );
  const masterKeyFile = resolveAndValidateTestPath(
    'SHINIAN_MASTER_KEY_FILE',
    env.SHINIAN_MASTER_KEY_FILE,
    testRoot,
    repoRoot,
    'file',
  );
  const backupDir = resolveAndValidateTestPath(
    'SHINIAN_BACKUP_DIR',
    env.SHINIAN_BACKUP_DIR,
    testRoot,
    repoRoot,
    'dir',
  );

  return Object.freeze({
    controlPath,
    tenantPath,
    resourceDir,
    masterKeyFile,
    backupDir,
    testRoot,
  });
}
