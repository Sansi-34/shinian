import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 拾念 SHINIAN · Node CLI 统一测试路径隔离契约（TASK-009C-01D-A2）
 *
 * 与 src/db/dataPaths.ts 保持完全一致的契约语义：
 *   - 规范化一次、校验一次、所有 CLI 消费者直接使用校验返回的确定绝对路径；
 *   - 拒绝前后空白、路径段前后空白、控制字符、SQLite 伪路径、驱动器相对路径、设备前缀；
 *   - 使用 lstatSync + 严格 realpathSync.native，禁止 realpath 失败时回退到字面路径；
 *   - 测试模式下绝不回退仓库默认 db/、backups/、db/master.key、db/resources；
 *   - 提供 isDirectRun() 避免 import 产生副作用。
 */

export class TestIsolationError extends Error {
  constructor(message, detail = null, causeCode = null) {
    super(message);
    this.name = 'TestIsolationError';
    this.code = 'test_isolation';
    this.kind = 'test_isolation';
    this.detail = detail;
    this.causeCode = causeCode;
  }
}

/**
 * 缺失合法 SHINIAN_TEST_ROOT 的固定 causeCode。
 * 供 CLI 顶层把「测试模式未提供测试根」映射为退出码 4（契约 §5.2 的统一拒绝码），
 * 同时保持既有「路径越界」拒绝的行为与退出码 3 不变。
 */
export const MISSING_TEST_ROOT_CAUSE = 'MISSING_TEST_ROOT';

/**
 * 测试模式判定（契约 §4）：NODE_ENV=test 或 SHINIAN_TEST_MODE=1。
 * 纯函数，不读磁盘、不写文件、不写日志、不启动进程。
 */
export function isTestMode(env = process.env) {
  const source = env ?? {};
  return source.NODE_ENV === 'test' || source.SHINIAN_TEST_MODE === '1';
}

export function stripWinLongPrefix(target) {
  if (process.platform === 'win32' && target.startsWith('\\\\?\\') && !target.startsWith('\\\\?\\UNC\\')) {
    return target.slice(4);
  }
  return target;
}

function realpathNativeStrict(target) {
  const fn = fs.realpathSync.native ?? fs.realpathSync;
  return stripWinLongPrefix(fn(target));
}

function resolveAnchorBestEffort(target) {
  const absolute = path.resolve(target);
  let current = absolute;
  const tail = [];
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

export function normalizeForCompare(target) {
  const resolved = stripWinLongPrefix(path.resolve(target));
  const root = path.parse(resolved).root;
  const trimmed = resolved === root ? resolved : resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export function isInsidePath(parent, child) {
  const p = normalizeForCompare(parent);
  const c = normalizeForCompare(child);
  if (c === p) return true;
  const rel = path.relative(p, c);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 直接执行判定：只有 `node <本脚本>` 才允许执行 main()，
 * 避免 `node -e "import(...)"` 在无参情况下触发真实读写。
 */
export function isDirectRun(metaUrl) {
  const invoked = process.argv[1];
  if (!invoked) return false;
  const selfPath = fileURLToPath(metaUrl);
  try {
    return normalizeForCompare(realpathNativeStrict(invoked)) === normalizeForCompare(realpathNativeStrict(selfPath));
  } catch {
    return normalizeForCompare(invoked) === normalizeForCompare(selfPath);
  }
}

export function assertUnambiguousRawPath(label, raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new TestIsolationError(`${label} 为空：测试模式必须显式给出每一个数据路径`);
  }
  if (/[\x00-\x1f\x7f]/.test(raw)) {
    throw new TestIsolationError(`${label} 包含非法控制字符`);
  }
  if (raw !== raw.trim()) {
    throw new TestIsolationError(
      `${label} 包含前后空白（${JSON.stringify(raw)}），存在路径解析歧义`,
    );
  }
  const lower = raw.toLowerCase();
  if (lower === ':memory:' || lower.startsWith('file:')) {
    throw new TestIsolationError(`${label} 不允许使用 SQLite 特殊伪路径（${JSON.stringify(raw)}）`);
  }
  if (process.platform === 'win32') {
    if (/^[A-Za-z]:(?![\\/])/.test(raw)) {
      throw new TestIsolationError(`${label} 包含歧义的驱动器相对路径（${JSON.stringify(raw)}）`);
    }
    if (raw.startsWith('\\\\.\\') || raw.startsWith('\\\\?\\')) {
      throw new TestIsolationError(`${label} 不允许使用 Windows 设备前缀路径（${JSON.stringify(raw)}）`);
    }
  }
  const segments = raw.split(/[\\/]/);
  for (const seg of segments) {
    if (seg.length > 0 && seg !== seg.trim()) {
      throw new TestIsolationError(
        `${label} 的路径段包含前后空白（${JSON.stringify(raw)}），存在路径解析歧义`,
      );
    }
  }
  return raw;
}

/**
 * 严格解析实际规范位置（lstatSync + 禁止 realpath 失败回退字面路径）。
 */
export function resolveCanonicalPathStrict(label, rawPath) {
  const checked = assertUnambiguousRawPath(label, rawPath);
  const absolute = path.resolve(checked);
  let current = absolute;
  const tail = [];

  for (;;) {
    try {
      fs.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        const parent = path.dirname(current);
        if (parent === current) {
          throw new TestIsolationError(
            `${label} 无法确定实际位置（根目录或盘符不存在：${absolute}）`,
          );
        }
        tail.unshift(path.basename(current));
        current = parent;
        continue;
      }
      throw new TestIsolationError(
        `${label} 无法检查路径状态（${current}，错误：${err?.code ?? String(err)}）`,
      );
    }

    let realBase;
    try {
      realBase = realpathNativeStrict(current);
    } catch (err) {
      throw new TestIsolationError(
        `${label} 无法解析 realpath（可能为悬空符号链接、悬空目录联接、循环链接或无权限：${current}，错误：${err?.code ?? String(err)}）`,
      );
    }

    if (tail.length > 0) {
      let resolvedStat;
      try {
        resolvedStat = fs.statSync(realBase);
      } catch (err) {
        throw new TestIsolationError(
          `${label} 祖先路径不可访问（${realBase}，错误：${err?.code ?? String(err)}）`,
        );
      }
      if (!resolvedStat.isDirectory()) {
        throw new TestIsolationError(`${label} 的已存在祖先不是目录（${realBase}）`);
      }
    }

    const canonical = tail.length > 0 ? path.join(realBase, ...tail) : realBase;
    return stripWinLongPrefix(path.resolve(canonical));
  }
}

export function repoDefaultGuards(repoRoot) {
  return {
    '仓库默认控制库 db/control.sqlite': path.join(repoRoot, 'db', 'control.sqlite'),
    '仓库默认业务库 db/shinian.sqlite': path.join(repoRoot, 'db', 'shinian.sqlite'),
    '仓库默认租户目录 db/tenants': path.join(repoRoot, 'db', 'tenants'),
    '仓库默认资料目录 db/resources': path.join(repoRoot, 'db', 'resources'),
    '仓库默认主密钥 db/master.key': path.join(repoRoot, 'db', 'master.key'),
    '仓库默认备份目录 backups/': path.join(repoRoot, 'backups'),
    '仓库默认数据库目录 db/': path.join(repoRoot, 'db'),
  };
}

/**
 * 解析并严格校验 SHINIAN_TEST_ROOT（契约 §4 判定表）：
 * - 非测试模式 + 未设置 → 返回 null（生产可用性不变，不加测试守卫）。
 * - 非测试模式 + 已设置 → 仍按测试根严格校验并施加守卫（收紧，不放宽）。
 * - 测试模式（NODE_ENV=test / SHINIAN_TEST_MODE=1）+ 未设置 → 抛 TestIsolationError（fail closed）。
 * - 测试模式 + 已设置但非法 → 抛 TestIsolationError（原有严格校验）。
 * - 已设置 → 必须无前后空白、已存在、为非链接真实目录、非文件系统根、非仓库根、不落入 db/ 或 backups/。
 *
 * 纯只读：本函数绝不创建目录、绝不写文件、绝不打开数据库、绝不写日志。
 */
export function resolveTestRootStrict(repoRoot, env = process.env) {
  const source = env ?? {};
  const rawRoot = source.SHINIAN_TEST_ROOT;
  const testMode = isTestMode(source);
  const missing = rawRoot === undefined || rawRoot === null
    || (typeof rawRoot === 'string' && rawRoot.trim() === '');

  if (missing) {
    if (testMode) {
      // fail closed：测试模式下没有合法测试根就等于没有任何隔离守卫，必须拒绝启动
      throw new TestIsolationError(
        '[test-isolation] 拒绝启动：测试模式（NODE_ENV=test）必须提供合法 SHINIAN_TEST_ROOT'
          + `（当前 NODE_ENV=${JSON.stringify(source.NODE_ENV ?? null)}、`
          + `SHINIAN_TEST_MODE=${JSON.stringify(source.SHINIAN_TEST_MODE ?? null)}、`
          + `SHINIAN_TEST_ROOT=${JSON.stringify(rawRoot ?? null)}）。`,
        [
          '测试模式必须显式给出一个已存在、非符号链接/目录联接、位于批准临时锚点内的独占测试根。',
          '本次未创建任何目录、未写入任何文件、未打开任何数据库、未写入任何日志。',
          '生产用途请勿设置 NODE_ENV=test 或 SHINIAN_TEST_MODE=1；非测试模式下不设置 SHINIAN_TEST_ROOT 时保持原有行为。',
        ],
        MISSING_TEST_ROOT_CAUSE,
      );
    }
    if (rawRoot === undefined || rawRoot === null) return null;
    // 空串/纯空白：非测试模式保持原有严格校验语义（由 assertUnambiguousRawPath 抛「为空」）
  }

  const checked = assertUnambiguousRawPath('SHINIAN_TEST_ROOT', rawRoot);
  const absolute = path.resolve(checked);

  let lstat;
  try {
    lstat = fs.lstatSync(absolute);
  } catch (err) {
    throw new TestIsolationError(
      `SHINIAN_TEST_ROOT 不存在或不可访问（${absolute}，错误：${err?.code ?? String(err)}）`,
    );
  }
  if (lstat.isSymbolicLink()) {
    throw new TestIsolationError(`SHINIAN_TEST_ROOT 不能是符号链接或目录联接（${absolute}）`);
  }
  if (!lstat.isDirectory()) {
    throw new TestIsolationError(`SHINIAN_TEST_ROOT 必须是已存在的目录（${absolute}）`);
  }

  let realRoot;
  try {
    realRoot = realpathNativeStrict(absolute);
  } catch (err) {
    throw new TestIsolationError(
      `SHINIAN_TEST_ROOT 无法解析 realpath（${absolute}，错误：${err?.code ?? String(err)}）`,
    );
  }

  // 校验从文件系统根到 SHINIAN_TEST_ROOT 的祖先链中不包含任何符号链接或目录联接
  assertNoSymlinkOrJunctionInChain('SHINIAN_TEST_ROOT', checked);

  if (path.dirname(realRoot) === realRoot) {
    throw new TestIsolationError(`SHINIAN_TEST_ROOT 不能是文件系统根目录（${realRoot}）`);
  }

  const repoReal = resolveAnchorBestEffort(repoRoot);
  if (normalizeForCompare(realRoot) === normalizeForCompare(repoReal)) {
    throw new TestIsolationError(`SHINIAN_TEST_ROOT 不能指向仓库根目录（${realRoot}）`);
  }

  for (const [name, def] of Object.entries(repoDefaultGuards(repoRoot))) {
    const defReal = resolveAnchorBestEffort(def);
    if (isInsidePath(defReal, realRoot)) {
      throw new TestIsolationError(`SHINIAN_TEST_ROOT 指向${name}（${realRoot}）`);
    }
  }

  return realRoot;
}

/**
 * 测试模式下校验单条路径，返回经过验证的确定绝对路径；
 * 非测试模式（testRoot === null）时仅返回 path.resolve(rawValue)。
 */
export function validatePathForIsolation(
  label,
  rawValue,
  { testRoot, repoRoot, kind = 'any', mustBeStrictChild = false },
) {
  if (!testRoot) {
    if (typeof rawValue !== 'string' || !rawValue.trim()) {
      throw new Error(`${label} 不能为空`);
    }
    return path.resolve(rawValue);
  }

  const real = resolveCanonicalPathStrict(label, rawValue);
  if (!isInsidePath(testRoot, real)) {
    throw new TestIsolationError(
      `${label} 越界：${rawValue} 解析后的实际位置 ${real} 不在本次测试临时根 ${testRoot} 内`,
      [
        '符号链接与 Windows 目录联接按解析后的真实位置判断，不看字面路径。',
        '测试数据必须落在本次独立临时根目录内；参数缺失或越界立即失败，不会写入任何文件。',
      ],
    );
  }
  if (mustBeStrictChild && normalizeForCompare(real) === normalizeForCompare(testRoot)) {
    throw new TestIsolationError(
      `${label} 越界：不能直接等于测试临时根目录本身（${real}），必须位于临时根子路径下以防止同级暂存目录逃逸。`,
    );
  }

  for (const [name, def] of Object.entries(repoDefaultGuards(repoRoot))) {
    const defReal = resolveAnchorBestEffort(def);
    if (isInsidePath(defReal, real)) {
      throw new TestIsolationError(
        `${label} 指向${name}：${real}。测试模式禁止读写仓库真实数据位置`,
        ['测试必须在本次临时根内完成，绝不回退仓库真实目录。'],
      );
    }
  }

  if (kind === 'file') {
    if (typeof rawValue === 'string' && /[\\/]$/.test(rawValue)) {
      throw new TestIsolationError(`${label} 期望文件路径，但以路径分隔符结尾（${JSON.stringify(rawValue)}）`);
    }
    if (normalizeForCompare(real) === normalizeForCompare(testRoot)) {
      throw new TestIsolationError(`${label} 不能直接等于测试临时根目录本身（${real}）`);
    }
    try {
      const st = fs.statSync(real);
      if (st.isDirectory()) {
        throw new TestIsolationError(`${label} 期望文件路径，但实际指向已存在目录（${real}）`);
      }
    } catch (err) {
      if (err instanceof TestIsolationError) throw err;
      if (err && err.code !== 'ENOENT') {
        throw new TestIsolationError(`${label} 目标状态不可访问（${real}，错误：${err.code}）`);
      }
    }
  } else if (kind === 'dir') {
    try {
      const st = fs.statSync(real);
      if (!st.isDirectory()) {
        throw new TestIsolationError(`${label} 期望目录路径，但实际指向非目录文件（${real}）`);
      }
    } catch (err) {
      if (err instanceof TestIsolationError) throw err;
      if (err && err.code !== 'ENOENT') {
        throw new TestIsolationError(`${label} 目录状态不可访问（${real}，错误：${err.code}）`);
      }
    }
  }

  return real;
}

function assertNotInRepoGuards(label, canonicalPath, repoRoot) {
  if (!repoRoot) return;
  for (const [name, def] of Object.entries(repoDefaultGuards(repoRoot))) {
    const defReal = resolveAnchorBestEffort(def);
    if (isInsidePath(defReal, canonicalPath)) {
      throw new TestIsolationError(
        `${label} 指向${name}：${canonicalPath}。测试模式禁止读写仓库真实数据位置`,
        ['测试必须在本次临时根内完成，绝不回退仓库真实目录。'],
      );
    }
  }
}

/**
 * 严格校验派生相对路径：
 * - 拒绝空值、控制字符、前后空白、SQLite 伪路径；
 * - 拒绝绝对路径、Windows 盘符、UNC、设备前缀；
 * - 拒绝空路径段、`.`、`..`、段前后空白，以及 Windows 尾点或 NTFS 数据流冒号。
 */
export function assertSafeRelativePath(label, rawRelative) {
  if (typeof rawRelative !== 'string' || rawRelative.length === 0) {
    throw new TestIsolationError(`${label} 相对路径为空`);
  }
  if (/[\x00-\x1f\x7f]/.test(rawRelative)) {
    throw new TestIsolationError(`${label} 相对路径包含非法控制字符`);
  }
  if (rawRelative !== rawRelative.trim()) {
    throw new TestIsolationError(
      `${label} 相对路径包含前后空白（${JSON.stringify(rawRelative)}），存在路径解析歧义`,
    );
  }
  const lower = rawRelative.toLowerCase();
  if (lower === ':memory:' || lower.startsWith('file:')) {
    throw new TestIsolationError(`${label} 不允许使用 SQLite 特殊伪路径（${JSON.stringify(rawRelative)}）`);
  }
  if (
    rawRelative.startsWith('/')
    || rawRelative.startsWith('\\')
    || /^[A-Za-z]:/.test(rawRelative)
    || rawRelative.startsWith('\\\\.\\')
    || rawRelative.startsWith('\\\\?\\')
  ) {
    throw new TestIsolationError(`${label} 不允许使用绝对路径或驱动器前缀（${JSON.stringify(rawRelative)}）`);
  }

  const segments = rawRelative.split(/[\\/]/);
  for (const seg of segments) {
    if (seg.length === 0) {
      throw new TestIsolationError(`${label} 相对路径包含空路径段或尾随分隔符（${JSON.stringify(rawRelative)}）`);
    }
    if (seg === '.' || seg === '..') {
      throw new TestIsolationError(`${label} 相对路径包含不允许的相对跳转段 "${seg}"（${JSON.stringify(rawRelative)}）`);
    }
    if (seg !== seg.trim()) {
      throw new TestIsolationError(`${label} 相对路径段包含前后空白（${JSON.stringify(rawRelative)}）`);
    }
    if (process.platform === 'win32' && (seg.endsWith('.') || seg.includes(':'))) {
      throw new TestIsolationError(`${label} 相对路径段包含 Windows 歧义尾点或冒号（${JSON.stringify(rawRelative)}）`);
    }
  }

  return { normalized: segments.join('/'), segments };
}

/**
 * 确认已存在基准目录本身是真实目录且非符号链接/目录联接。
 */
function resolveVerifiedExistingParentDir(label, parentDir, { testRoot = null, repoRoot = null } = {}) {
  const checkedParent = assertUnambiguousRawPath(`${label} 基准目录`, parentDir);
  const absParent = stripWinLongPrefix(path.resolve(checkedParent));

  let parentLstat;
  try {
    parentLstat = fs.lstatSync(absParent);
  } catch (err) {
    throw new TestIsolationError(
      `${label} 基准目录不存在或不可访问（${absParent}，错误：${err?.code ?? String(err)}）`,
      null,
      err?.code ?? null,
    );
  }
  if (parentLstat.isSymbolicLink()) {
    throw new TestIsolationError(`${label} 基准目录不能是符号链接或目录联接（${absParent}）`);
  }
  if (!parentLstat.isDirectory()) {
    throw new TestIsolationError(`${label} 基准目录不是有效目录（${absParent}）`);
  }

  let realParent;
  try {
    realParent = realpathNativeStrict(absParent);
  } catch (err) {
    throw new TestIsolationError(
      `${label} 基准目录无法解析 realpath（${absParent}，错误：${err?.code ?? String(err)}）`,
      null,
      err?.code ?? null,
    );
  }
  if (normalizeForCompare(realParent) !== normalizeForCompare(absParent)) {
    throw new TestIsolationError(
      `${label} 基准目录路径链存在符号链接或目录联接跳转（${absParent} -> ${realParent}）`,
    );
  }

  if (testRoot) {
    if (!isInsidePath(testRoot, realParent)) {
      throw new TestIsolationError(
        `${label} 基准目录越界：${realParent} 不在测试临时根 ${testRoot} 内`,
      );
    }
    assertNotInRepoGuards(`${label} 基准目录`, realParent, repoRoot);
  }

  return realParent;
}

/**
 * 逐级校验路径链中每一个已存在路径段，100% 识别并拒绝：
 * - 文件/目录符号链接（lstatSync().isSymbolicLink() === true）；
 * - Windows 目录联接（junction）及任何重解析点/挂载点（同时校验 realpathSync.native 与父目录+段名一致性）；
 * - 悬空链接或无权限解析的节点；
 * - 越出 stopAtParent 或 testRoot、或落入仓库禁用目录的路径。
 *
 * 返回经过严格校验的规范绝对路径，供消费者直接使用。
 */
export function assertNoSymlinkOrJunctionInChain(
  label,
  rawPath,
  { stopAtParent = null, testRoot = null, repoRoot = null } = {},
) {
  const checked = assertUnambiguousRawPath(label, rawPath);
  const absolute = stripWinLongPrefix(path.resolve(checked));

  let currentReal;
  let segments;
  let strictBasename = false;
  let verifiedStopParent = null;

  if (stopAtParent !== null && stopAtParent !== undefined) {
    verifiedStopParent = resolveVerifiedExistingParentDir(label, stopAtParent, { testRoot, repoRoot });
    if (!isInsidePath(verifiedStopParent, absolute)) {
      throw new TestIsolationError(
        `${label} 越界：${absolute} 不在基准目录 ${verifiedStopParent} 内部`,
      );
    }
    const rel = path.relative(verifiedStopParent, absolute);
    if (rel === '') {
      return verifiedStopParent;
    }
    segments = rel.split(/[\\/]/).filter(Boolean);
    currentReal = verifiedStopParent;
    strictBasename = true;
  } else {
    const root = path.parse(absolute).root;
    if (!root) {
      throw new TestIsolationError(`${label} 无法确定文件系统根目录（${absolute}）`);
    }
    try {
      currentReal = realpathNativeStrict(root);
    } catch (err) {
      throw new TestIsolationError(
        `${label} 文件系统根目录不可访问（${root}，错误：${err?.code ?? String(err)}）`,
        null,
        err?.code ?? null,
      );
    }
    segments = absolute.slice(root.length).split(/[\\/]/).filter(Boolean);
    strictBasename = false;
  }

  let canonical = currentReal;
  let metMissing = false;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const candidate = path.join(currentReal, seg);
    let st;
    try {
      st = fs.lstatSync(candidate);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        canonical = stripWinLongPrefix(path.resolve(path.join(currentReal, ...segments.slice(i))));
        metMissing = true;
        break;
      }
      throw new TestIsolationError(
        `${label} 无法检查路径段状态（${candidate}，错误：${err?.code ?? String(err)}）`,
        null,
        err?.code ?? null,
      );
    }

    if (st.isSymbolicLink()) {
      throw new TestIsolationError(
        `${label} 路径链中包含符号链接或目录联接，已拒绝：${candidate}`,
        ['禁止在派生路径或输出路径链中使用符号链接与 Windows 目录联接（junction）。'],
      );
    }

    let realCand;
    try {
      realCand = realpathNativeStrict(candidate);
    } catch (err) {
      throw new TestIsolationError(
        `${label} 无法解析路径段 realpath（可能为悬空符号链接、悬空目录联接或无权限：${candidate}，错误：${err?.code ?? String(err)}）`,
        null,
        err?.code ?? null,
      );
    }

    // 双重校验：即使某重解析点未触发 isSymbolicLink()，也通过 realpath 比对 100% 识别目录联接/挂载点跳转
    const realCandParent = path.dirname(realCand);
    if (normalizeForCompare(realCandParent) !== normalizeForCompare(currentReal)) {
      throw new TestIsolationError(
        `${label} 检测到目录联接或重解析点越界跳转（${candidate} -> ${realCand}）`,
        ['realpath 解析结果脱离所在父目录，疑似 Windows 目录联接或挂载点逃逸。'],
      );
    }
    if ((strictBasename || !seg.includes('~')) && normalizeForCompare(realCand) !== normalizeForCompare(candidate)) {
      throw new TestIsolationError(
        `${label} 路径段规范位置不一致，疑似符号链接或目录联接（${candidate} -> ${realCand}）`,
        ['派生路径段必须与真实文件系统位置完全一致。'],
      );
    }

    if (i < segments.length - 1 && !st.isDirectory()) {
      throw new TestIsolationError(`${label} 的已存在中间路径段不是目录：${candidate}`);
    }

    currentReal = realCand;
    canonical = realCand;
  }

  if (!metMissing) {
    canonical = stripWinLongPrefix(path.resolve(currentReal));
  }

  if (verifiedStopParent && !isInsidePath(verifiedStopParent, canonical)) {
    throw new TestIsolationError(
      `${label} 越界：规范路径 ${canonical} 脱离基准目录 ${verifiedStopParent}`,
    );
  }
  if (testRoot) {
    if (!isInsidePath(testRoot, canonical)) {
      throw new TestIsolationError(
        `${label} 越界：${rawPath} 解析后的实际位置 ${canonical} 不在本次测试临时根 ${testRoot} 内`,
        [
          '符号链接与 Windows 目录联接按解析后的真实位置判断，不看字面路径。',
          '测试数据必须落在本次独立临时根目录内；参数缺失或越界立即失败，不会写入任何文件。',
        ],
      );
    }
    assertNotInRepoGuards(label, canonical, repoRoot);
  }

  return canonical;
}

/**
 * 严格解析并校验 parentDir + relativePath 派生子路径：
 * 1) 校验 parentDir 本身已存在、为非链接真实目录（且测试模式下在 testRoot 内）；
 * 2) 校验 relativePath 无绝对路径、无 `..`、无空白歧义/控制符/空段；
 * 3) 逐级校验从 parentDir 到目标路径的每一个已存在路径段，直接拒绝任何 symlink 或 Windows 目录联接（junction）；
 * 4) 断言规范绝对路径严格落在 parentDir 内部，测试模式下同时严格落在 testRoot 内部且避开仓库禁用目录；
 * 5) 返回校验后的确定规范绝对路径，消费者直接使用该返回值，不再二次拼接。
 */
export function resolveVerifiedChildPath(
  label,
  parentDir,
  relativePath,
  { testRoot = null, repoRoot = null, kind = 'any', mustExist = false, allowParentSelf = false } = {},
) {
  const verifiedParent = resolveVerifiedExistingParentDir(label, parentDir, { testRoot, repoRoot });
  const { segments } = assertSafeRelativePath(label, relativePath);
  const rawChild = path.join(verifiedParent, ...segments);

  const canonical = assertNoSymlinkOrJunctionInChain(label, rawChild, {
    stopAtParent: verifiedParent,
    testRoot,
    repoRoot,
  });

  if (!isInsidePath(verifiedParent, canonical)) {
    throw new TestIsolationError(`${label} 越界：${canonical} 不在基准目录 ${verifiedParent} 内`);
  }
  if (!allowParentSelf && normalizeForCompare(canonical) === normalizeForCompare(verifiedParent)) {
    throw new TestIsolationError(`${label} 不能直接等于基准目录本身（${verifiedParent}）`);
  }
  if (testRoot) {
    if (!isInsidePath(testRoot, canonical) || normalizeForCompare(canonical) === normalizeForCompare(testRoot)) {
      throw new TestIsolationError(`${label} 越界：${canonical} 必须严格位于测试临时根 ${testRoot} 内部`);
    }
    assertNotInRepoGuards(label, canonical, repoRoot);
  }

  let leafStat = null;
  try {
    leafStat = fs.lstatSync(canonical);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      if (mustExist) {
        throw new TestIsolationError(`${label} 不存在：${canonical}`, null, 'ENOENT');
      }
      return canonical;
    }
    throw new TestIsolationError(
      `${label} 状态不可访问（${canonical}，错误：${err?.code ?? String(err)}）`,
      null,
      err?.code ?? null,
    );
  }

  if (leafStat.isSymbolicLink()) {
    throw new TestIsolationError(`${label} 目标不能是符号链接或目录联接：${canonical}`);
  }
  const realLeaf = realpathNativeStrict(canonical);
  if (normalizeForCompare(realLeaf) !== normalizeForCompare(canonical)) {
    throw new TestIsolationError(
      `${label} 目标真实路径与预期不一致，疑似重解析点逃逸（${canonical} -> ${realLeaf}）`,
    );
  }

  if (kind === 'file' && !leafStat.isFile()) {
    throw new TestIsolationError(`${label} 期望普通文件，但实际为非普通文件或目录：${canonical}`);
  }
  if (kind === 'dir' && !leafStat.isDirectory()) {
    throw new TestIsolationError(`${label} 期望目录，但实际不是目录：${canonical}`);
  }

  return canonical;
}

/**
 * 安全逐级创建目录（替代不安全的 fs.mkdirSync(..., { recursive: true })）：
 * 创建前先验证已有路径链无符号链接/目录联接，随后对缺失段自顶向下逐级执行非递归 mkdirSync。
 */
export function mkdirChainSafe(label, targetDir, { stopAtParent = null, testRoot = null, repoRoot = null } = {}) {
  const canonical = assertNoSymlinkOrJunctionInChain(label, targetDir, { stopAtParent, testRoot, repoRoot });

  const missing = [];
  let cursor = canonical;
  for (;;) {
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new TestIsolationError(`${label} 路径链中包含符号链接或目录联接：${cursor}`);
      }
      if (!st.isDirectory()) {
        throw new TestIsolationError(`${label} 已存在路径不是目录：${cursor}`);
      }
      const realCursor = realpathNativeStrict(cursor);
      if (normalizeForCompare(realCursor) !== normalizeForCompare(cursor)) {
        throw new TestIsolationError(`${label} 目录解析发生联接跳转（${cursor} -> ${realCursor}）`);
      }
      break;
    } catch (err) {
      if (err instanceof TestIsolationError) throw err;
      if (err && err.code === 'ENOENT') {
        const parent = path.dirname(cursor);
        if (parent === cursor) {
          throw new TestIsolationError(`${label} 根目录不存在：${cursor}`);
        }
        missing.unshift(cursor);
        cursor = parent;
        continue;
      }
      throw new TestIsolationError(
        `${label} 无法检查目录状态（${cursor}，错误：${err?.code ?? String(err)}）`,
        null,
        err?.code ?? null,
      );
    }
  }

  for (const dirToCreate of missing) {
    try {
      fs.mkdirSync(dirToCreate);
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        const st = fs.lstatSync(dirToCreate);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new TestIsolationError(`${label} 创建目录时遇到非目录或链接冲突：${dirToCreate}`);
        }
        const realCreated = realpathNativeStrict(dirToCreate);
        if (normalizeForCompare(realCreated) !== normalizeForCompare(dirToCreate)) {
          throw new TestIsolationError(`${label} 创建目录时检测到联接跳转（${dirToCreate} -> ${realCreated}）`);
        }
      } else {
        throw err;
      }
    }
  }

  return assertNoSymlinkOrJunctionInChain(label, canonical, { stopAtParent, testRoot, repoRoot });
}

/**
 * 预检完整备份输出目录是否安全可用（不创建目录）：
 * - 路径链全程禁止符号链接/目录联接；
 * - 若不存在：允许在后续独占创建；
 * - 若已存在：必须是非链接目录且完全为空（发现任何预埋条目或内部 junction/symlink 立即拒绝）。
 */
export function assertSafeOutputDirAvailable(label, rawOutDir, { testRoot = null, repoRoot = null } = {}) {
  const canonical = assertNoSymlinkOrJunctionInChain(label, rawOutDir, { testRoot, repoRoot });
  if (testRoot && normalizeForCompare(canonical) === normalizeForCompare(testRoot)) {
    throw new TestIsolationError(`${label} 不能直接等于测试临时根目录本身（${canonical}）`);
  }

  let st;
  try {
    st = fs.lstatSync(canonical);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { path: canonical, existed: false };
    }
    throw new TestIsolationError(
      `${label} 状态不可访问（${canonical}，错误：${err?.code ?? String(err)}）`,
      null,
      err?.code ?? null,
    );
  }

  if (st.isSymbolicLink()) {
    throw new TestIsolationError(`${label} 不能是符号链接或目录联接：${canonical}`);
  }
  if (!st.isDirectory()) {
    throw new TestIsolationError(`${label} 已存在且不是目录：${canonical}`);
  }

  const entries = fs.readdirSync(canonical);
  if (entries.length > 0) {
    const linkEntries = [];
    for (const name of entries) {
      const child = path.join(canonical, name);
      try {
        const childStat = fs.lstatSync(child);
        if (childStat.isSymbolicLink()) {
          linkEntries.push(name);
          continue;
        }
        const childReal = realpathNativeStrict(child);
        if (normalizeForCompare(childReal) !== normalizeForCompare(child)) {
          linkEntries.push(name);
        }
      } catch {
        linkEntries.push(name);
      }
    }
    if (linkEntries.length > 0) {
      throw new TestIsolationError(
        `${label} 已存在且包含预埋符号链接或目录联接（${linkEntries.slice(0, 5).join(', ')}），拒绝向该目录写入：${canonical}`,
        ['完整备份输出目录必须是本流程独占新建的目录或空目录，绝不向包含预埋链接的目录写入。'],
      );
    }
    throw new TestIsolationError(
      `${label} 已存在且非空（包含 ${entries.length} 个既有条目：${entries.slice(0, 5).join(', ')}），拒绝覆盖或写入既有目录：${canonical}`,
      ['完整备份要求输出目录不存在或为空目录，请指定全新的输出目录路径。'],
    );
  }

  return { path: canonical, existed: true };
}

/**
 * 独占创建或接管已验空的输出目录：
 * - 若不存在：先安全逐级建父目录，再以非递归 fs.mkdirSync(outDir) 独占创建（并发冲突 EEXIST 直接拒绝）；
 * - 若已存在：再次验证非链接且完全为空目录，否则立即拒绝。
 */
export function createExclusiveOutputDir(label, rawOutDir, { testRoot = null, repoRoot = null } = {}) {
  const checked = assertSafeOutputDirAvailable(label, rawOutDir, { testRoot, repoRoot });
  const canonical = checked.path;

  if (!checked.existed) {
    const parent = path.dirname(canonical);
    mkdirChainSafe(`${label} 父目录`, parent, { testRoot, repoRoot });
    try {
      fs.mkdirSync(canonical);
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        throw new TestIsolationError(
          `${label} 在独占创建时已存在，拒绝并发覆盖：${canonical}`,
          ['完整备份要求由本流程独占创建新输出目录。'],
        );
      }
      throw err;
    }
  } else {
    // 再次确认没有并发写入或链接替换
    assertSafeOutputDirAvailable(label, canonical, { testRoot, repoRoot });
  }

  return assertNoSymlinkOrJunctionInChain(label, canonical, { testRoot, repoRoot });
}

/**
 * 安全遍历目录树（不跟随任何 symlink/junction，遇链接或越界立即抛出 TestIsolationError）。
 */
export function assertDirectoryTreeNoLinks(label, rootDir, { testRoot = null, repoRoot = null, onFile = null } = {}) {
  const verifiedRoot = resolveVerifiedExistingParentDir(label, rootDir, { testRoot, repoRoot });
  const visitedFiles = [];

  const walk = (currentDir, prefix) => {
    const names = fs.readdirSync(currentDir);
    for (const name of names) {
      const childRel = prefix ? `${prefix}/${name}` : name;
      const verifiedChild = resolveVerifiedChildPath(`${label} [${childRel}]`, verifiedRoot, childRel, {
        testRoot,
        repoRoot,
        kind: 'any',
        mustExist: true,
      });
      const st = fs.lstatSync(verifiedChild);
      if (st.isDirectory()) {
        walk(verifiedChild, childRel);
      } else if (st.isFile()) {
        visitedFiles.push({ relativePath: childRel, fullPath: verifiedChild, stat: st });
        if (onFile) onFile(childRel, verifiedChild, st);
      } else {
        throw new TestIsolationError(`${label} 包含不支持的非常规条目（非普通文件或目录）：${verifiedChild}`);
      }
    }
  };

  walk(verifiedRoot, '');
  return visitedFiles;
}

/* ==========================================================================
 * 契约 §3 / §7 · 子进程临时目录收敛与环境变量不继承（Node 侧镜像实现）
 *
 * 与 scripts/test_isolation.py 的同名实现保持一致：
 *   - _WINDOWS_OS_WHITELIST / _POSIX_OS_WHITELIST 是最小 OS 运行环境白名单；
 *   - 白名单天然不含 SHINIAN_* / DATABASE_URL / 模型 API Key / 代理配置；
 *   - tmpDir 非空时把 TEMP/TMP/TMPDIR 全部覆盖为该目录（子进程临时文件收敛到测试根内）；
 *   - NO_PROXY/no_proxy 固定 127.0.0.1,localhost，避免测试流量经外部代理出网。
 * ========================================================================== */

/** 最小 Windows OS 环境变量白名单（与 Python 侧 _WINDOWS_OS_WHITELIST 同序同集）。 */
export const WINDOWS_OS_ENV_WHITELIST = Object.freeze([
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'PATH',
  'PATHEXT',
  'TEMP',
  'TMP',
  'LOCALAPPDATA',
  'APPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'COMPUTERNAME',
  'USERNAME',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'SYSTEMDRIVE',
  'PSMODULEPATH',
]);

/** 最小 POSIX OS 环境变量白名单（与 Python 侧 _POSIX_OS_WHITELIST 同序同集）。 */
export const POSIX_OS_ENV_WHITELIST = Object.freeze([
  'PATH',
  'HOME',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'SHELL',
]);

/** 契约 §7 的禁止继承键正则（与 Python 侧 assert_no_inherited_production_env 同集）。 */
export const FORBIDDEN_INHERITED_ENV_PATTERNS = Object.freeze([
  /^OPENAI_/,
  /^ANTHROPIC_/,
  /^DEEPSEEK_/,
  /^AZURE_OPENAI_/,
  /(^|_)API_KEY$/,
  /^HF_TOKEN$/,
  /^GITHUB_TOKEN$/,
]);

/** 子进程临时目录相关键（Windows 上大小写不敏感）。 */
const TEMP_DIR_ENV_KEYS = Object.freeze(['TEMP', 'TMP', 'TMPDIR']);

function isForbiddenInheritedEnvKey(key) {
  return FORBIDDEN_INHERITED_ENV_PATTERNS.some((re) => re.test(String(key)));
}

/**
 * 按最小 OS 白名单构造纯净子进程环境（契约 §3）。
 *
 * - 只保留白名单内的键；SHINIAN_*、DATABASE_URL、模型 API Key、代理变量一律不进入子进程；
 * - `tmpDir` 非空时把 TEMP/TMP/TMPDIR 全部覆盖为该目录（调用方应传 `<testRoot>/tmp`）；
 * - 始终设置 NO_PROXY=127.0.0.1,localhost 与 no_proxy=127.0.0.1,localhost。
 *
 * 纯函数：不读磁盘、不创建目录（`tmpDir` 的存在性与归属由调用方的隔离校验负责）。
 */
export function buildCleanEnv({ sourceEnv = process.env, tmpDir = null } = {}) {
  const src = sourceEnv ?? {};
  const env = {};
  const isWindows = process.platform === 'win32';

  if (isWindows) {
    // Windows 环境变量名大小写不敏感：按大写匹配白名单，保留来源键名风格
    const allowed = new Set(WINDOWS_OS_ENV_WHITELIST.map((key) => key.toUpperCase()));
    for (const [key, value] of Object.entries(src)) {
      if (value === undefined || value === null) continue;
      if (!allowed.has(String(key).toUpperCase())) continue;
      if (isForbiddenInheritedEnvKey(key)) continue;
      env[key] = String(value);
    }
  } else {
    for (const key of POSIX_OS_ENV_WHITELIST) {
      const value = src[key];
      if (value === undefined || value === null) continue;
      if (isForbiddenInheritedEnvKey(key)) continue;
      env[key] = String(value);
    }
  }

  if (tmpDir !== null && tmpDir !== undefined) {
    const rawTmp = assertUnambiguousRawPath('tmpDir 子进程临时目录', String(tmpDir));
    const resolvedTmp = stripWinLongPrefix(path.resolve(rawTmp));
    // 先清掉大小写不同的同名键，避免 Windows 上同一变量出现两份取值
    for (const key of Object.keys(env)) {
      if (TEMP_DIR_ENV_KEYS.includes(String(key).toUpperCase())) delete env[key];
    }
    const base = {};
    base.TEMP = resolvedTmp;
    base.TMP = resolvedTmp;
    base.TMPDIR = resolvedTmp;
    Object.assign(env, base);
  }

  env.NO_PROXY = '127.0.0.1,localhost';
  env.no_proxy = '127.0.0.1,localhost';
  return env;
}

/**
 * 契约 §7：检测继承环境中的生产密钥/凭据键，并给出可执行证据 `env_isolation_report`。
 *
 * 返回结构（至少包含契约 §7 的三个字段）：
 *   {
 *     inheritedForbiddenKeys: ["OPENAI_API_KEY"],
 *     strippedFromChildren: true,
 *     childEnvKeys: ["PATH", ...],
 *     inheritedShinianKeys, childShinianKeys, childDatabaseUrlPresent, tmpDir, testMode
 *   }
 *
 * 语义：继承环境里命中的禁止键**必须被剥离**——本实现通过 buildCleanEnv 的白名单实现剥离，
 * 并断言它们确实没有出现在将要传给子进程的 env 里。若剥离失败（理论上不可能）立即抛错。
 */
export function assertNoInheritedProductionEnv(env = process.env, { tmpDir = null } = {}) {
  const src = env ?? {};
  const inheritedKeys = Object.keys(src);
  const inheritedForbiddenKeys = inheritedKeys.filter(isForbiddenInheritedEnvKey).sort();

  const childEnv = buildCleanEnv({ sourceEnv: src, tmpDir });
  const childEnvKeys = Object.keys(childEnv).sort();
  const childForbiddenKeys = childEnvKeys.filter(isForbiddenInheritedEnvKey);
  const leakedForbidden = [...new Set([...inheritedForbiddenKeys, ...childForbiddenKeys])]
    .filter((key) => childEnvKeys.some((childKey) => childKey.toUpperCase() === key.toUpperCase()))
    .sort();

  const inheritedShinianKeys = inheritedKeys.filter((key) => String(key).startsWith('SHINIAN_')).sort();
  const childShinianKeys = childEnvKeys.filter((key) => String(key).startsWith('SHINIAN_')).sort();
  const childDatabaseUrlPresent = childEnvKeys.some((key) => String(key).toUpperCase() === 'DATABASE_URL');
  const strippedFromChildren = leakedForbidden.length === 0;

  const report = {
    inheritedForbiddenKeys,
    strippedFromChildren,
    childEnvKeys,
    inheritedShinianKeys,
    childShinianKeys,
    childDatabaseUrlPresent,
    tmpDir: tmpDir === null || tmpDir === undefined ? null : stripWinLongPrefix(path.resolve(String(tmpDir))),
    testMode: isTestMode(src),
  };

  if (!strippedFromChildren) {
    throw new TestIsolationError(
      `[test-isolation] 环境不继承校验失败：禁止继承的键仍出现在子进程环境中（${leakedForbidden.join(', ')}）`,
      ['buildCleanEnv 的最小 OS 白名单必须剥离所有生产密钥/凭据变量。'],
    );
  }
  if (childShinianKeys.length > 0 || childDatabaseUrlPresent) {
    throw new TestIsolationError(
      '[test-isolation] 环境不继承校验失败：子进程环境不应包含 SHINIAN_* 或 DATABASE_URL（除非显式注入测试根内的隔离值）',
      [`childShinianKeys=${JSON.stringify(childShinianKeys)}`, `childDatabaseUrlPresent=${childDatabaseUrlPresent}`],
    );
  }

  return report;
}
