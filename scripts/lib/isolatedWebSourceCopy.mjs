// 本地浏览器回归隔离启动器 · 纯源码副本过滤、祖先链防联接校验、共享 node_modules 联接与临时目录严格清理。
import fs from 'node:fs';
import path from 'node:path';
import {
  TestIsolationError,
  assertNoSymlinkOrJunctionInChain,
  assertUnambiguousRawPath,
  normalizeForCompare,
  stripWinLongPrefix,
} from './testIsolation.mjs';

/**
 * 共享 node_modules 联接的明确权限边界声明。
 * 普通 Windows junction / POSIX symlink 不具备 OS 级只读保护。
 */
export const NODE_MODULES_LINK_BOUNDARY = Object.freeze({
  mode: 'shared-link-not-os-readonly',
  osReadonlyProtected: false,
  cleanupEscapeProtected: true,
  description:
    '普通目录联接（Windows junction / POSIX symlink）仅用于提供 ESM/CJS 依赖解析，不具备操作系统级只读保护；'
    + '仅保障清理时先验明联接并单独摘除，再删除临时源码目录，绝不穿透删除宿主 node_modules。',
});

/** 相对仓库根目录禁止进入源码副本的顶层目录（按相对路径过滤，不误伤 src/db/ 等程序源码目录）。 */
const FORBIDDEN_TOP_LEVEL_DIRS = new Set([
  '.git',
  'db',
  'backups',
  'output',
  'release',
  'node_modules',
  '.tmp_install_guard',
  '.tmp_release_review',
]);

/** 任意层级均禁止复制的 VCS / 依赖 / 缓存目录名（不含业务源码可能使用的 db/backups 等名称）。 */
const FORBIDDEN_ANY_DEPTH_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
]);

/** 任意层级均禁止复制的敏感文件名。 */
const FORBIDDEN_SENSITIVE_FILENAMES = new Set([
  'master.key',
  'id_rsa',
  'id_ed25519',
  '.npmrc',
  '.pypirc',
  '.netrc',
]);

/** 任意层级均禁止复制的数据库、WAL/SHM、密钥/证书、日志与转储文件后缀。 */
const FORBIDDEN_FILE_SUFFIXES = Object.freeze([
  '.sqlite',
  '.sqlite3',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite-journal',
  '.db',
  '.db-wal',
  '.db-shm',
  '.db-journal',
  '.wal',
  '.shm',
  '.bak',
  '.dump',
  '.key',
  '.pem',
  '.p12',
  '.pfx',
  '.crt',
  '.cer',
  '.jks',
  '.kdbx',
  '.secret',
  '.log',
  '.pid',
  '.dmp',
]);

/** 顶层允许复制的纯配置文件白名单。 */
const ALLOWED_TOP_LEVEL_FILES = new Set(['package.json', 'tsconfig.json']);

/** 按相对路径作用域划分的允许文件类型白名单。 */
const ALLOWED_SCOPED_EXTENSIONS = Object.freeze({
  src: new Set([
    '.ts',
    '.tsx',
    '.mts',
    '.cts',
    '.js',
    '.jsx',
    '.mjs',
    '.cjs',
    '.json',
    '.css',
    '.scss',
    '.html',
    '.svg',
    '.png',
    '.jpg',
    '.jpeg',
    '.webp',
    '.ico',
    '.woff',
    '.woff2',
    '.txt',
    '.md',
  ]),
  drizzle: new Set(['.sql', '.json']),
  'dist/client': new Set([
    '.html',
    '.js',
    '.mjs',
    '.cjs',
    '.css',
    '.json',
    '.webmanifest',
    '.svg',
    '.png',
    '.jpg',
    '.jpeg',
    '.webp',
    '.ico',
    '.woff',
    '.woff2',
    '.txt',
    '.map',
  ]),
});

/** 纯源码副本必须存在的运行与数据库程序源码锚点（防止回归误排除 src/db/）。 */
export const DEFAULT_REQUIRED_SOURCE_ANCHORS = Object.freeze([
  'package.json',
  'tsconfig.json',
  'src/server/index.ts',
  'src/db/db.ts',
  'src/db/schema.ts',
  'src/db/dataPaths.ts',
  'dist/client/index.html',
]);

export function realpathNative(target) {
  const fn = fs.realpathSync.native ?? fs.realpathSync;
  return stripWinLongPrefix(fn(target));
}

export function resolveAnchorBestEffort(target) {
  const absolute = path.resolve(target);
  let current = absolute;
  const tail = [];
  for (;;) {
    try {
      const real = realpathNative(current);
      return tail.length > 0 ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return stripWinLongPrefix(absolute);
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function normalizeRelPosix(relPath) {
  let text = String(relPath ?? '').replace(/\\/g, '/').trim();
  while (text.startsWith('./')) text = text.slice(2);
  text = text.replace(/^\/+|\/+$/g, '');
  return text;
}

function hasForbiddenFileSuffix(baseLower) {
  return FORBIDDEN_FILE_SUFFIXES.some((suffix) => baseLower.endsWith(suffix));
}

function scopeForRelPath(relLower) {
  if (relLower === 'src' || relLower.startsWith('src/')) return 'src';
  if (relLower === 'drizzle' || relLower.startsWith('drizzle/')) return 'drizzle';
  if (relLower === 'dist/client' || relLower.startsWith('dist/client/')) return 'dist/client';
  return null;
}

/**
 * 按相对仓库路径与文件类型判定是否允许进入纯源码临时副本。
 *
 * - 顶层相对路径黑名单排除 db/、backups/、output/、release/、.git/、node_modules/；
 * - 绝不按任意层级目录名排除 `db`，因此 `src/db/` 下的数据库程序源码全部保留；
 * - 任意层级敏感文件名（.env*、master.key 等）与数据库/密钥/日志扩展名一律排除；
 * - 仅允许白名单作用域（src/、drizzle/、dist/client/ 与顶层配置文件）内的合法文件类型。
 */
export function classifySourceCopyEntry(relPath, entryType = 'file') {
  const rel = normalizeRelPosix(relPath);
  if (!rel) {
    return { allowed: false, reason: 'empty_relative_path' };
  }
  const segments = rel.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return { allowed: false, reason: 'invalid_path_segment' };
  }

  const lowerSegments = segments.map((seg) => seg.toLowerCase());
  const relLower = lowerSegments.join('/');
  const top = lowerSegments[0];
  const base = lowerSegments[lowerSegments.length - 1];

  if (FORBIDDEN_TOP_LEVEL_DIRS.has(top)) {
    return { allowed: false, reason: 'forbidden_top_level_dir' };
  }

  const dirSegmentsToCheck = entryType === 'dir' ? lowerSegments : lowerSegments.slice(0, -1);
  if (dirSegmentsToCheck.some((seg) => FORBIDDEN_ANY_DEPTH_DIRS.has(seg))) {
    return { allowed: false, reason: 'forbidden_nested_dir' };
  }

  if (entryType === 'dir') {
    if (relLower === 'dist' || scopeForRelPath(relLower) !== null) {
      return { allowed: true, reason: 'allowed_source_dir' };
    }
    return { allowed: false, reason: 'outside_allowed_source_scope' };
  }

  if (entryType !== 'file') {
    return { allowed: false, reason: 'unsupported_entry_type' };
  }

  if (FORBIDDEN_SENSITIVE_FILENAMES.has(base)) {
    return { allowed: false, reason: 'forbidden_sensitive_filename' };
  }
  if (base.startsWith('.env')) {
    return { allowed: false, reason: 'forbidden_env_file' };
  }
  if (hasForbiddenFileSuffix(base)) {
    return { allowed: false, reason: 'forbidden_db_or_sensitive_extension' };
  }

  if (segments.length === 1) {
    return ALLOWED_TOP_LEVEL_FILES.has(base)
      ? { allowed: true, reason: 'allowed_top_level_file' }
      : { allowed: false, reason: 'disallowed_top_level_file' };
  }

  const scope = scopeForRelPath(relLower);
  if (!scope) {
    return { allowed: false, reason: 'outside_allowed_source_scope' };
  }

  const ext = path.extname(base);
  const allowedExts = ALLOWED_SCOPED_EXTENSIONS[scope];
  if (!ext || !allowedExts.has(ext)) {
    return { allowed: false, reason: 'disallowed_file_extension' };
  }

  return { allowed: true, reason: 'allowed_source_file' };
}

function assertNotSymlinkOrJunction(targetPath, label) {
  const st = fs.lstatSync(targetPath);
  if (st.isSymbolicLink()) {
    throw new TestIsolationError(`拒绝复制符号链接/目录联接（${label}）：${targetPath}`);
  }
  const absTarget = stripWinLongPrefix(path.resolve(targetPath));
  const realTarget = realpathNative(absTarget);
  const parentReal = realpathNative(path.dirname(absTarget));
  const expected = stripWinLongPrefix(path.join(parentReal, path.basename(absTarget)));
  if (normalizeForCompare(realTarget) !== normalizeForCompare(expected)) {
    throw new TestIsolationError(`检测到重解析点/目录联接跳转，拒绝复制（${label}）：${targetPath} -> ${realTarget}`);
  }
  return st;
}

function copyDirectoryClean(srcDir, dstDir, relPrefix) {
  assertNotSymlinkOrJunction(srcDir, `源目录 ${relPrefix}`);
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const st = assertNotSymlinkOrJunction(srcPath, `源码条目 ${relPosix}`);

    if (st.isDirectory()) {
      const decision = classifySourceCopyEntry(relPosix, 'dir');
      if (!decision.allowed) continue;
      copyDirectoryClean(srcPath, dstPath, relPosix);
    } else if (st.isFile()) {
      const decision = classifySourceCopyEntry(relPosix, 'file');
      if (!decision.allowed) continue;
      fs.copyFileSync(srcPath, dstPath);
    } else {
      throw new TestIsolationError(`源码目录包含非普通文件/目录条目，拒绝复制（${relPosix}）：${srcPath}`);
    }
  }
}

/**
 * 递归校验纯源码副本：
 * 1. 绝不含任何符号链接/目录联接，且全部文件/目录均通过相对路径与文件类型过滤；
 * 2. 确认关键程序源码与数据库源码锚点已完整复制（防止误排除 src/db/）。
 */
export function assertSourceCopyClean(sourceRoot, requiredSourceAnchors = DEFAULT_REQUIRED_SOURCE_ANCHORS) {
  const walk = (currentDir, relPrefix) => {
    for (const entry of fs.readdirSync(currentDir, { withFileTypes: true })) {
      const relPosix = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (relPosix === 'node_modules') continue;
      const fullPath = path.join(currentDir, entry.name);
      const st = assertNotSymlinkOrJunction(fullPath, `纯源码副本条目 ${relPosix}`);
      if (st.isDirectory()) {
        const decision = classifySourceCopyEntry(relPosix, 'dir');
        if (!decision.allowed) {
          throw new TestIsolationError(`纯源码副本中检测到禁止目录（${decision.reason}）：${relPosix}`);
        }
        walk(fullPath, relPosix);
      } else if (st.isFile()) {
        const decision = classifySourceCopyEntry(relPosix, 'file');
        if (!decision.allowed) {
          throw new TestIsolationError(`纯源码副本中检测到禁止文件（${decision.reason}）：${relPosix}`);
        }
      } else {
        throw new TestIsolationError(`纯源码副本中检测到非法非常规条目：${relPosix}`);
      }
    }
  };

  walk(sourceRoot, '');

  for (const anchor of requiredSourceAnchors ?? []) {
    const normalized = normalizeRelPosix(anchor);
    const full = path.join(sourceRoot, ...normalized.split('/'));
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      throw new TestIsolationError(`纯源码副本缺少必需程序源码/构建产物：${normalized}`);
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new TestIsolationError(`纯源码副本中的必需锚点不是普通文件：${normalized}`);
    }
  }
}

export function createPureSourceCopy(repoRoot, sourceRoot, options = {}) {
  const requiredFiles = options.requiredFiles ?? ['package.json', 'tsconfig.json'];
  const requiredDirs = options.requiredDirs ?? ['src', 'drizzle', 'dist/client'];
  const requiredSourceAnchors = options.requiredSourceAnchors ?? DEFAULT_REQUIRED_SOURCE_ANCHORS;

  // 先校验仓库根与目标副本根的完整祖先路径，防止上级目录联接被遗漏
  const verifiedRepoRoot = assertNoSymlinkOrJunctionInChain('仓库根目录 repoRoot', repoRoot);
  const verifiedSourceRoot = assertNoSymlinkOrJunctionInChain('纯源码副本根目录', sourceRoot);

  for (const rel of requiredFiles) {
    const relPosix = normalizeRelPosix(rel);
    const decision = classifySourceCopyEntry(relPosix, 'file');
    if (!decision.allowed) {
      throw new TestIsolationError(`拒绝复制不在白名单内的顶层文件：${relPosix}（${decision.reason}）`);
    }
    const src = path.join(verifiedRepoRoot, ...relPosix.split('/'));
    const verifiedSrc = assertNoSymlinkOrJunctionInChain(`必需顶层文件 ${relPosix}`, src);
    if (!fs.existsSync(verifiedSrc)) {
      throw new Error(`缺少构建/运行必需文件：${verifiedSrc}`);
    }
    const st = fs.lstatSync(verifiedSrc);
    if (!st.isFile()) {
      throw new TestIsolationError(`必需顶层源码配置不是普通文件：${verifiedSrc}`);
    }
    fs.copyFileSync(verifiedSrc, path.join(verifiedSourceRoot, ...relPosix.split('/')));
  }

  for (const rel of requiredDirs) {
    const relPosix = normalizeRelPosix(rel);
    const decision = classifySourceCopyEntry(relPosix, 'dir');
    if (!decision.allowed) {
      throw new TestIsolationError(`拒绝复制不在白名单内的源目录：${relPosix}（${decision.reason}）`);
    }
    const src = path.join(verifiedRepoRoot, ...relPosix.split('/'));
    // 复用 testIsolation.mjs 校验 src、drizzle、dist/client 的完整祖先链，避免 dist 等上级目录联接被绕过
    const verifiedSrc = assertNoSymlinkOrJunctionInChain(`源目录 ${relPosix}`, src);
    if (!fs.existsSync(verifiedSrc)) {
      throw new Error(
        relPosix === 'dist/client'
          ? `缺少已构建前端产物 ${verifiedSrc}，请先执行 npm run build。`
          : `缺少运行必需目录：${verifiedSrc}`
      );
    }
    copyDirectoryClean(verifiedSrc, path.join(verifiedSourceRoot, ...relPosix.split('/')), relPosix);
  }

  assertSourceCopyClean(verifiedSourceRoot, requiredSourceAnchors);
}

/**
 * 解析仓库依赖目录（优先显式配置，其次当前仓库根，再次独立 git worktree 对应的主工作树）。
 */
export function resolveRepoNodeModulesDir(repoRoot, options = {}) {
  if (options.nodeModulesDir) {
    const checked = assertUnambiguousRawPath('nodeModulesDir', options.nodeModulesDir);
    const resolved = realpathNative(checked);
    const st = fs.statSync(resolved);
    if (!st.isDirectory()) {
      throw new TestIsolationError(`指定的 nodeModulesDir 不是目录：${resolved}`);
    }
    if (path.basename(resolved).toLowerCase() !== 'node_modules') {
      throw new TestIsolationError(`指定的 nodeModulesDir 必须以 node_modules 命名：${resolved}`);
    }
    return { targetPath: resolved, sourceKind: 'explicit-option' };
  }

  const direct = path.join(repoRoot, 'node_modules');
  if (fs.existsSync(direct)) {
    const resolved = realpathNative(direct);
    if (fs.statSync(resolved).isDirectory()) {
      return { targetPath: resolved, sourceKind: 'repo-root' };
    }
  }

  // 独立 git worktree 场景：.git 为普通文件（gitdir: <main>/.git/worktrees/<name>）
  const dotGitPath = path.join(repoRoot, '.git');
  try {
    const dotGitStat = fs.lstatSync(dotGitPath);
    if (dotGitStat.isFile()) {
      const content = fs.readFileSync(dotGitPath, 'utf8');
      const match = content.match(/^gitdir:\s*(.+)$/im);
      if (match) {
        const gitDir = path.resolve(repoRoot, match[1].trim());
        const commonDirFile = path.join(gitDir, 'commondir');
        if (fs.existsSync(commonDirFile)) {
          const commonRel = fs.readFileSync(commonDirFile, 'utf8').trim();
          const commonGitDir = path.resolve(gitDir, commonRel);
          const mainWorktreeRoot = path.dirname(commonGitDir);
          const mainNodeModules = path.join(mainWorktreeRoot, 'node_modules');
          if (fs.existsSync(mainNodeModules)) {
            const resolved = realpathNative(mainNodeModules);
            if (fs.statSync(resolved).isDirectory() && path.basename(resolved).toLowerCase() === 'node_modules') {
              return { targetPath: resolved, sourceKind: 'git-worktree-main' };
            }
          }
        }
      }
    }
  } catch {
    // 忽略非标准 .git 文件，落回统一缺失提示
  }

  throw new Error(`未找到依赖目录 ${direct}（及其对应主工作树 node_modules），请在已安装依赖的环境中运行。`);
}

/**
 * 挂接共享 node_modules 目录联接（Windows junction / POSIX dir symlink）。
 *
 * 权限边界明确声明：
 * - 普通目录联接**不具备操作系统级只读保护**（OS 不因联接本身阻止子进程向目标 node_modules 写入）；
 * - 本实现仅提供依赖解析与清理防逃逸（removeNodeModulesLinkStrict 先单独摘除联接再删父目录）。
 */
export function attachSharedNodeModulesLink(repoRoot, sourceRoot, options = {}) {
  const { targetPath, sourceKind } = resolveRepoNodeModulesDir(repoRoot, options);
  const linkPath = path.join(sourceRoot, 'node_modules');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(targetPath, linkPath, linkType);
  return {
    ...NODE_MODULES_LINK_BOUNDARY,
    linkPath,
    targetPath,
    linkType,
    sourceKind,
  };
}

export function removeNodeModulesLinkStrict(linkPath) {
  let st;
  try {
    st = fs.lstatSync(linkPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (!st.isSymbolicLink()) {
    throw new Error(`预期 ${linkPath} 为符号链接/目录联接，拒绝递归删除。`);
  }
  try {
    if (process.platform === 'win32') {
      fs.rmdirSync(linkPath);
    } else {
      fs.unlinkSync(linkPath);
    }
  } catch {
    fs.unlinkSync(linkPath);
  }
  try {
    fs.lstatSync(linkPath);
    throw new Error(`未能移除临时依赖链接：${linkPath}`);
  } catch (err) {
    if (!(err && err.code === 'ENOENT')) throw err;
  }
}

export function removeTempDirStrict(dirPath, tempBase, expectedPrefix) {
  if (!dirPath) return;
  let st;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new TestIsolationError(`临时目录异常为符号链接，拒绝删除：${dirPath}`);
  }
  const realDir = realpathNative(dirPath);
  if (
    normalizeForCompare(path.dirname(realDir)) !== normalizeForCompare(tempBase)
    || normalizeForCompare(realDir) !== normalizeForCompare(dirPath)
    || !path.basename(realDir).startsWith(expectedPrefix)
  ) {
    throw new TestIsolationError(`临时目录位置超出预期边界，拒绝删除：${dirPath}`);
  }
  fs.rmSync(realDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
}
