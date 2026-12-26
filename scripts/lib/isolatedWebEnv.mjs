// 本地浏览器回归隔离启动器 · 外部测试根拒绝、平台批准临时基目录校验与三类子进程最小环境白名单。
import fs from 'node:fs';
import path from 'node:path';
import {
  FORBIDDEN_INHERITED_ENV_PATTERNS,
  TestIsolationError,
  assertNoInheritedProductionEnv,
  assertNoSymlinkOrJunctionInChain,
  assertUnambiguousRawPath,
  buildCleanEnv,
  isInsidePath,
  normalizeForCompare,
  repoDefaultGuards,
  stripWinLongPrefix,
} from './testIsolation.mjs';
import { resolveAnchorBestEffort } from './isolatedWebSourceCopy.mjs';

const DEFAULT_REPO_ROOT = process.cwd();

/** 允许调用方通过 extraEnv 注入隔离测试服务的明确白名单（仅合成账号与确实需要的测试配置）。 */
export const ALLOWED_EXTRA_ENV_KEYS = Object.freeze([
  'SHINIAN_REQUIRE_LOGIN',
  'SHINIAN_OWNER_USERNAME',
  'SHINIAN_OWNER_PASSWORD',
  'SHINIAN_RESET_OWNER_PASSWORD',
  'SHINIAN_SECURE_COOKIE',
  'SHINIAN_MULTI_TENANT',
  'SHINIAN_AI_TIMEOUT_MS',
]);
const ALLOWED_EXTRA_ENV_KEY_SET = new Set(ALLOWED_EXTRA_ENV_KEYS);

/** 代理类环境变量（大小写不敏感匹配，禁止进入任何隔离测试子进程）。 */
const PROXY_ENV_KEYS = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'FTP_PROXY',
  'SOCKS_PROXY',
]);

const APPROVED_TEMP_ANCHORS_POSIX = Object.freeze(['/tmp', '/var/tmp']);
const TEMP_BASE_CANDIDATE_VARS_WINDOWS = Object.freeze(['TEMP', 'TMP']);
const TEMP_BASE_CANDIDATE_VARS_POSIX = Object.freeze(['TMPDIR', 'TEMP', 'TMP']);
const WINDOWS_ANCHOR_SEGMENTS = Object.freeze([
  Object.freeze({ identityVar: 'SYSTEMDRIVE', tail: Object.freeze(['Windows', 'Temp']) }),
  Object.freeze({ identityVar: 'USERPROFILE', tail: Object.freeze(['AppData', 'Local', 'Temp']) }),
  Object.freeze({ identityVar: 'LOCALAPPDATA', tail: Object.freeze(['Temp']) }),
]);

function isProxyEnvKey(key) {
  return PROXY_ENV_KEYS.has(String(key).toUpperCase());
}

function isForbiddenProductionKeyCaseInsensitive(key) {
  const upper = String(key).toUpperCase();
  return FORBIDDEN_INHERITED_ENV_PATTERNS.some((re) => re.test(upper));
}

function getEnvValueByPlatform(sourceEnv, varName, platform = process.platform) {
  const src = sourceEnv ?? {};
  if (platform !== 'win32') {
    const val = src[varName];
    return typeof val === 'string' && val.trim() ? val.trim() : '';
  }
  const upper = varName.toUpperCase();
  for (const [k, v] of Object.entries(src)) {
    if (String(k).toUpperCase() === upper && typeof v === 'string' && v.trim()) {
      return v.trim();
    }
  }
  return '';
}

/**
 * 禁止继承外部环境变量 SHINIAN_TEST_ROOT（零副作用 fail closed）。
 */
export function assertNoInheritedExternalTestRoot(sourceEnv = process.env) {
  const src = sourceEnv ?? {};
  for (const key of Object.keys(src)) {
    if (String(key).toUpperCase() === 'SHINIAN_TEST_ROOT' && src[key] !== undefined) {
      throw new TestIsolationError(
        `[isolatedWeb] 拒绝启动：不接受外部环境变量 ${key} 覆盖测试根（收到 ${JSON.stringify(src[key])}）。`
          + '请取消设置 SHINIAN_TEST_ROOT，由可信启动器新建独占临时目录。本次未创建任何目录、未写入任何文件。',
      );
    }
  }
}

/**
 * 返回当前平台批准的系统临时根锚点（绝不读取 TEMP / TMP / TMPDIR）。
 */
// 子进程的环境只能提议临时目录，不能改变宿主提供的批准范围。
export function approvedTempAnchorPaths(_sourceEnv = process.env, platform = process.platform) {
  const rawCandidates = [];
  if (platform === 'win32') {
    for (const spec of WINDOWS_ANCHOR_SEGMENTS) {
      const identity = getEnvValueByPlatform(process.env, spec.identityVar, platform);
      if (!identity) continue;
      let base = identity;
      if (spec.identityVar === 'SYSTEMDRIVE' && !base.endsWith('\\') && !base.endsWith('/')) {
        base = `${base}\\`;
      }
      rawCandidates.push(path.join(base, ...spec.tail));
    }
  } else {
    for (const anchor of APPROVED_TEMP_ANCHORS_POSIX) {
      try {
        if (fs.statSync(anchor).isDirectory()) rawCandidates.push(anchor);
      } catch {
        // 忽略不存在的 POSIX 锚点
      }
    }
  }

  const anchors = [];
  const seen = new Set();
  for (const raw of rawCandidates) {
    let resolved;
    try {
      if (!path.isAbsolute(raw)) continue;
      resolved = assertNoSymlinkOrJunctionInChain('批准临时锚点', raw);
      if (!fs.lstatSync(resolved).isDirectory()) continue;
    } catch {
      continue;
    }
    const key = normalizeForCompare(resolved);
    if (seen.has(key)) continue;
    seen.add(key);
    anchors.push(resolved);
  }
  return anchors;
}

function validateTempBaseCandidate(label, rawValue, anchors, repoRoot) {
  const checked = assertUnambiguousRawPath(label, rawValue);
  if (checked.split(/[\\/]/).includes('..')) {
    throw new TestIsolationError(`${label} 不允许包含父目录穿越段 ".."（${JSON.stringify(rawValue)}）`);
  }
  const canonical = assertNoSymlinkOrJunctionInChain(label, checked);

  let st;
  try {
    st = fs.lstatSync(canonical);
  } catch (err) {
    throw new TestIsolationError(`${label} 不存在或不可访问（${canonical}，错误：${err?.code ?? String(err)}）`);
  }
  if (st.isSymbolicLink()) {
    throw new TestIsolationError(`${label} 不能是符号链接或目录联接（${canonical}）`);
  }
  if (!st.isDirectory()) {
    throw new TestIsolationError(`${label} 必须是已存在的目录（${canonical}）`);
  }
  if (path.dirname(canonical) === canonical) {
    throw new TestIsolationError(`${label} 不能是文件系统根目录（${canonical}）`);
  }

  const repoReal = resolveAnchorBestEffort(repoRoot);
  if (normalizeForCompare(canonical) === normalizeForCompare(repoReal)) {
    throw new TestIsolationError(`${label} 不能指向仓库根目录（${canonical}）`);
  }
  for (const [name, guardPath] of Object.entries(repoDefaultGuards(repoRoot))) {
    const guardReal = resolveAnchorBestEffort(guardPath);
    if (isInsidePath(guardReal, canonical)) {
      throw new TestIsolationError(`${label} 指向受保护仓库路径 ${name}（${canonical}）`);
    }
  }
  if (anchors.length === 0) {
    throw new TestIsolationError(`${label} 校验失败：当前平台没有可用的批准临时锚点集合。`);
  }
  if (!anchors.some((anchor) => isInsidePath(anchor, canonical))) {
    throw new TestIsolationError(
      `${label} 解析后的实际目录 ${canonical} 不在当前平台批准临时锚点内（批准锚点：${anchors.join('；')}）`,
    );
  }
  return canonical;
}

/**
 * 校验并解析可信系统临时基目录（纯只读、零副作用、绝不调用 os.tmpdir()）。
 * 任一已设置候选（Windows: TEMP/TMP；POSIX: TMPDIR/TEMP/TMP）未通过锚点与非链接校验即 fail closed。
 */
export function resolveApprovedTempBase({
  sourceEnv = process.env,
  repoRoot = DEFAULT_REPO_ROOT,
  platform = process.platform,
} = {}) {
  const src = sourceEnv ?? {};
  const anchors = approvedTempAnchorPaths(src, platform);
  const candidateVarNames =
    platform === 'win32' ? TEMP_BASE_CANDIDATE_VARS_WINDOWS : TEMP_BASE_CANDIDATE_VARS_POSIX;

  const matchedEntries = [];
  if (platform === 'win32') {
    const wantedUpper = new Set(candidateVarNames.map((name) => name.toUpperCase()));
    for (const [key, val] of Object.entries(src)) {
      if (!wantedUpper.has(String(key).toUpperCase())) continue;
      if (val === undefined || val === null || val === '') continue;
      matchedEntries.push([key, val]);
    }
    // 按 TEMP 优先于 TMP 排序，同时校验全部已设置候选
    matchedEntries.sort(([a], [b]) => {
      const ia = candidateVarNames.indexOf(String(a).toUpperCase());
      const ib = candidateVarNames.indexOf(String(b).toUpperCase());
      return ia - ib;
    });
  } else {
    for (const name of candidateVarNames) {
      const val = src[name];
      if (val === undefined || val === null || val === '') continue;
      matchedEntries.push([name, val]);
    }
  }

  const resolvedCandidates = [];
  for (const [varName, rawValue] of matchedEntries) {
    try {
      const verified = validateTempBaseCandidate(`${varName} 临时基目录`, rawValue, anchors, repoRoot);
      resolvedCandidates.push({ varName, path: verified });
    } catch (err) {
      throw new TestIsolationError(
        `[isolatedWeb] 拒绝启动：可信临时基目录校验失败（fail closed）。\n`
          + `  - 被拒绝变量：${varName}=${JSON.stringify(rawValue)}\n`
          + `  - 拒绝原因：${err instanceof Error ? err.message : String(err)}\n`
          + `  - 平台批准锚点：${anchors.join('；') || '（无可用锚点）'}\n`
          + '  - 本次未创建任何目录、未写入任何文件。',
      );
    }
  }

  if (resolvedCandidates.length > 0) {
    return resolvedCandidates[0].path;
  }

  for (const anchor of anchors) {
    try {
      return validateTempBaseCandidate('平台默认批准临时锚点', anchor, anchors, repoRoot);
    } catch {
      // 尝试下一个可用锚点
    }
  }

  throw new TestIsolationError(
    `[isolatedWeb] 拒绝启动：未设置临时目录候选且无可用的批准临时锚点（${anchors.join('；') || '无'}）。`
      + '本次未创建任何目录、未写入任何文件。',
  );
}

/**
 * 校验 E2E 可选截图输出目录（纯只读、零目录创建副作用）：
 *  - 未设置或空串返回 null；
 *  - 禁止前后空白、控制字符、设备前缀、父目录穿越 ".."、符号链接/目录联接；
 *  - 禁止指向仓库根目录、仓库内部路径或受保护默认路径；
 *  - 必须严格位于当前平台批准系统临时锚点内的子目录（不得直接指向临时锚点根目录本身）。
 */
export function resolveApprovedScreenshotDir(
  rawDir,
  {
    sourceEnv = process.env,
    repoRoot = DEFAULT_REPO_ROOT,
    platform = process.platform,
  } = {},
) {
  if (rawDir === undefined || rawDir === null || rawDir === '') {
    return null;
  }
  const label = 'SHINIAN_E2E_SCREENSHOT_DIR 截图目录';
  const checked = assertUnambiguousRawPath(label, String(rawDir));
  if (checked.split(/[\\/]/).includes('..')) {
    throw new TestIsolationError(`${label} 不允许包含父目录穿越段 ".."（${JSON.stringify(rawDir)}）`);
  }
  const canonical = assertNoSymlinkOrJunctionInChain(label, path.resolve(checked));
  if (path.dirname(canonical) === canonical) {
    throw new TestIsolationError(`${label} 不能是文件系统根目录（${canonical}）`);
  }
  try {
    const existing = fs.lstatSync(canonical);
    if (existing.isSymbolicLink()) {
      throw new TestIsolationError(`${label} 不能是符号链接或目录联接（${canonical}）`);
    }
    if (!existing.isDirectory()) {
      throw new TestIsolationError(`${label} 已存在但不是目录（${canonical}）`);
    }
  } catch (err) {
    if (err instanceof TestIsolationError) throw err;
    if (err?.code !== 'ENOENT') {
      throw new TestIsolationError(`${label} 无法检查路径状态（${canonical}，错误：${err?.code ?? String(err)}）`);
    }
  }

  const repoReal = resolveAnchorBestEffort(repoRoot);
  if (isInsidePath(repoReal, canonical)) {
    throw new TestIsolationError(`${label} 不得落入源码仓库目录内部（${canonical}）`);
  }
  for (const [name, guardPath] of Object.entries(repoDefaultGuards(repoRoot))) {
    const guardReal = resolveAnchorBestEffort(guardPath);
    if (isInsidePath(guardReal, canonical)) {
      throw new TestIsolationError(`${label} 不得指向受保护仓库路径 ${name}（${canonical}）`);
    }
  }

  const anchors = approvedTempAnchorPaths(sourceEnv, platform);
  if (anchors.length === 0) {
    throw new TestIsolationError(`${label} 校验失败：当前平台没有可用的批准临时锚点集合。`);
  }
  const matchedAnchor = anchors.find((anchor) => isInsidePath(anchor, canonical));
  if (!matchedAnchor) {
    throw new TestIsolationError(
      `${label} 解析后的目录 ${canonical} 不在当前平台批准系统临时锚点内（批准锚点：${anchors.join('；')}）`,
    );
  }
  if (normalizeForCompare(canonical) === normalizeForCompare(matchedAnchor)) {
    throw new TestIsolationError(
      `${label} 必须是批准系统临时锚点下的独立子目录，不得直接指向临时根目录本身（${canonical}）`,
    );
  }
  return { dir: canonical, anchor: matchedAnchor };
}

function assertIsolatedChildEnv(
  childEnv,
  { role, tmpDir = null, testRoot = null, allowShinian = false } = {},
) {
  const keys = Object.keys(childEnv ?? {});
  const leakedCreds = keys.filter(isForbiddenProductionKeyCaseInsensitive);
  if (leakedCreds.length > 0) {
    throw new TestIsolationError(
      `[isolatedWeb] ${role} 子进程环境校验失败：检测到禁止继承的生产凭据键（${leakedCreds.join(', ')}）`,
    );
  }

  const leakedProxies = keys.filter(isProxyEnvKey);
  if (leakedProxies.length > 0) {
    throw new TestIsolationError(
      `[isolatedWeb] ${role} 子进程环境校验失败：检测到禁止继承的代理变量（${leakedProxies.join(', ')}）`,
    );
  }

  if (childEnv.NO_PROXY !== '127.0.0.1,localhost' || childEnv.no_proxy !== '127.0.0.1,localhost') {
    throw new TestIsolationError(
      `[isolatedWeb] ${role} 子进程环境校验失败：NO_PROXY/no_proxy 必须固定为 127.0.0.1,localhost`,
    );
  }

  if (tmpDir !== null && tmpDir !== undefined) {
    const expectedTmp = stripWinLongPrefix(path.resolve(assertUnambiguousRawPath(`${role} tmpDir`, String(tmpDir))));
    if (testRoot) {
      if (!isInsidePath(testRoot, expectedTmp) || normalizeForCompare(expectedTmp) === normalizeForCompare(testRoot)) {
        throw new TestIsolationError(
          `[isolatedWeb] ${role} 子进程临时目录越界：${expectedTmp} 必须严格位于隔离数据根 ${testRoot} 内部`,
        );
      }
    }
    const tempKeyCounts = { TEMP: 0, TMP: 0, TMPDIR: 0 };
    for (const key of keys) {
      const upper = String(key).toUpperCase();
      if (upper in tempKeyCounts) {
        tempKeyCounts[upper] += 1;
        if (normalizeForCompare(childEnv[key]) !== normalizeForCompare(expectedTmp)) {
          throw new TestIsolationError(
            `[isolatedWeb] ${role} 子进程临时目录未收敛：${key}=${JSON.stringify(childEnv[key])} != ${expectedTmp}`,
          );
        }
      }
    }
    if (tempKeyCounts.TEMP !== 1 || tempKeyCounts.TMP !== 1 || tempKeyCounts.TMPDIR !== 1) {
      throw new TestIsolationError(
        `[isolatedWeb] ${role} 子进程必须唯一且完整地隔离 TEMP/TMP/TMPDIR（当前计数：${JSON.stringify(tempKeyCounts)}）`,
      );
    }
  }

  if (!allowShinian) {
    const leakedShinian = keys.filter(
      (k) => String(k).toUpperCase().startsWith('SHINIAN_') || String(k).toUpperCase() === 'DATABASE_URL',
    );
    if (leakedShinian.length > 0) {
      throw new TestIsolationError(
        `[isolatedWeb] ${role} 子进程环境校验失败：不应继承 SHINIAN_* 或 DATABASE_URL（${leakedShinian.join(', ')}）`,
      );
    }
  } else if (testRoot) {
    const pathKeys = [
      'SHINIAN_TEST_ROOT',
      'SHINIAN_TENANT_DB',
      'SHINIAN_CONTROL_DB',
      'DATABASE_URL',
      'SHINIAN_RESOURCE_DIR',
      'SHINIAN_BACKUP_DIR',
      'SHINIAN_MASTER_KEY_FILE',
    ];
    for (const key of pathKeys) {
      const value = childEnv[key];
      if (!value || !isInsidePath(testRoot, value)) {
        throw new TestIsolationError(
          `[isolatedWeb] ${role} 子进程隔离路径变量 ${key}=${JSON.stringify(value)} 不在数据根 ${testRoot} 内`,
        );
      }
    }
  }
}

export function validateExtraEnv(extraEnv) {
  const safe = {};
  for (const [key, value] of Object.entries(extraEnv ?? {})) {
    if (!ALLOWED_EXTRA_ENV_KEY_SET.has(key)) {
      throw new TestIsolationError(
        `拒绝向隔离测试服务注入未列入白名单的环境变量：${key}（仅允许：${ALLOWED_EXTRA_ENV_KEYS.join(', ')}）`,
      );
    }
    if (value !== undefined && value !== null) {
      safe[key] = String(value);
    }
  }
  return safe;
}

/**
 * 为清理子进程（如 taskkill）构造最小 OS 白名单环境并断言生产凭据/代理剥离。
 */
export function buildIsolatedCleanupEnv({
  sourceEnv = process.env,
  tmpDir = null,
  testRoot = null,
} = {}) {
  const report = assertNoInheritedProductionEnv(sourceEnv, { tmpDir });
  const env = buildCleanEnv({ sourceEnv, tmpDir });
  assertIsolatedChildEnv(env, { role: 'cleanup', tmpDir, testRoot, allowShinian: false });
  return { env, report };
}

/**
 * 为浏览器子进程（Puppeteer / Chrome）构造最小 OS 白名单环境，隔离 TEMP/TMP/TMPDIR 且剥离凭据与代理。
 */
export function buildIsolatedBrowserEnv({
  sourceEnv = process.env,
  tmpDir,
  testRoot = null,
} = {}) {
  if (!tmpDir) {
    throw new TestIsolationError('[isolatedWeb] 浏览器子进程必须显式指定位于隔离根内的 tmpDir。');
  }
  const report = assertNoInheritedProductionEnv(sourceEnv, { tmpDir });
  const env = buildCleanEnv({ sourceEnv, tmpDir });
  assertIsolatedChildEnv(env, { role: 'browser', tmpDir, testRoot, allowShinian: false });
  return { env, report };
}

/**
 * 为隔离测试 Web 服务构造最小 OS 白名单环境，复用 testIsolation.mjs 的 buildCleanEnv 与 assertNoInheritedProductionEnv。
 */
export function buildIsolatedServerEnv({
  sourceEnv = process.env,
  extraEnv = {},
  tmpDir,
  dataRoot,
  port,
  instanceId,
  dbPath,
  controlDbPath,
  resourceDir,
  backupDir,
  keyPath,
}) {
  const safeExtraEnv = validateExtraEnv(extraEnv);
  const report = assertNoInheritedProductionEnv(sourceEnv, { tmpDir });
  const baseEnv = buildCleanEnv({ sourceEnv, tmpDir });
  const env = {
    ...baseEnv,
    ...safeExtraEnv,
    NODE_ENV: 'test',
    SHINIAN_TEST_MODE: '1',
    SHINIAN_TEST_INSTANCE_ID: instanceId,
    SHINIAN_TEST_ROOT: dataRoot,
    SHINIAN_TENANT_DB: dbPath,
    SHINIAN_CONTROL_DB: controlDbPath,
    SHINIAN_RESOURCE_DIR: resourceDir,
    SHINIAN_BACKUP_DIR: backupDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATABASE_URL: dbPath,
    SHINIAN_MASTER_KEY_FILE: keyPath,
    SHINIAN_AI_TIMEOUT_MS: safeExtraEnv.SHINIAN_AI_TIMEOUT_MS ?? '8000',
  };
  assertIsolatedChildEnv(env, { role: 'server', tmpDir, testRoot: dataRoot, allowShinian: true });
  return { env, report };
}
