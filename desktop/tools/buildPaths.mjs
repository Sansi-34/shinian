/**
 * 构建输出目录的路径解析与安全校验（DESKTOP-BOOT-003D FIX-06）。
 *
 * 为什么单独抽出来：003C 的 `cleanCoreOut.mjs` 直接用 `new URL(import.meta.url).pathname`，
 * 在 Windows + 中文/空格路径下得到的是**百分号编码**的伪路径
 * （`D:\%E8%81%94%E5%8A%A8%E6%97%A5%E7%A8%8B%E8%A1%A8\dist\core`），
 * 于是清理落空、旧 `.js` 被新清单一起收录 —— 正是"把旧产物归属于新候选"。
 *
 * 本模块只用 `fileURLToPath`，并且把所有判定做成**纯函数**，便于离线单测。
 * 不 import electron、不读时钟、不做任何删除。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 允许被清理的输出目录（相对仓库根，POSIX 形式）。 */
export const CLEANABLE_OUTPUT_DIRS = Object.freeze(['dist/core', 'dist/client', 'desktop/dist', 'dist/site']);

/** 从 `import.meta.url` 解析仓库根（跨平台、正确处理中文/空格/UNC）。 */
export function resolveRepoRoot(importMetaUrl) {
  const here = fileURLToPath(importMetaUrl);
  // desktop/tools/buildPaths.mjs → 仓库根
  return path.resolve(path.dirname(here), '..', '..');
}

/** `child` 是否位于 `parent` 之内（大小写不敏感；两者都必须是绝对路径）。 */
export function isInside(parent, child) {
  if (typeof parent !== 'string' || typeof child !== 'string') return false;
  if (!path.isAbsolute(parent) || !path.isAbsolute(child)) return false;
  const normalizedParent = path.resolve(parent).toLowerCase();
  const normalizedChild = path.resolve(child).toLowerCase();
  if (normalizedParent === normalizedChild) return true;
  const withSep = normalizedParent.endsWith(path.sep) ? normalizedParent : `${normalizedParent}${path.sep}`;
  return normalizedChild.startsWith(withSep);
}

/**
 * 校验「要清理的目标」是否合法。
 *
 * 规则（任一不满足即拒绝）：
 *  1. 目标必须是绝对路径；
 *  2. 目标必须位于仓库根之内；
 *  3. 目标的仓库相对形式必须是 `CLEANABLE_OUTPUT_DIRS` 里的白名单项；
 *  4. 目标不得是仓库根本身，也不得是源码目录（`src` / `desktop` / `drizzle` / `db` 等原始数据位置）。
 *
 * @returns {{ ok: boolean, reason: string, relative: string | null }}
 */
export function validateCleanTarget({ repoRoot, target }) {
  if (typeof repoRoot !== 'string' || !path.isAbsolute(repoRoot)) {
    return { ok: false, reason: 'repo_root_not_absolute', relative: null };
  }
  if (typeof target !== 'string' || !path.isAbsolute(target)) {
    return { ok: false, reason: 'target_not_absolute', relative: null };
  }
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedTarget = path.resolve(target);
  if (resolvedRoot.toLowerCase() === resolvedTarget.toLowerCase()) {
    return { ok: false, reason: 'target_is_repo_root', relative: null };
  }
  if (!isInside(resolvedRoot, resolvedTarget)) {
    return { ok: false, reason: 'target_outside_repo', relative: null };
  }
  const relative = path.relative(resolvedRoot, resolvedTarget).split(path.sep).join('/');
  if (!CLEANABLE_OUTPUT_DIRS.includes(relative)) {
    const protectedRoots = ['src', 'desktop', 'drizzle', 'db', 'scripts', 'public', 'build', 'release', 'backups', 'output'];
    if (protectedRoots.includes(relative)) {
      return { ok: false, reason: 'target_is_protected_directory', relative };
    }
    return { ok: false, reason: 'target_not_in_allowlist', relative };
  }
  return { ok: true, reason: 'ok', relative };
}

/**
 * 探测目标是否通过符号链接/目录联接逃逸出仓库（若无法判定则返回 `unknown`）。
 *
 * 只读：不创建、不删除任何东西。
 */
export function detectEscapeViaLink({ repoRoot, target }) {
  try {
    const realRoot = fs.realpathSync.native(path.resolve(repoRoot));
    let realTarget = null;
    try {
      realTarget = fs.realpathSync.native(path.resolve(target));
    } catch {
      // 目标不存在（尚未构建过）：退一步用其父目录判定。
      realTarget = fs.realpathSync.native(path.dirname(path.resolve(target)));
    }
    return isInside(realRoot, realTarget) ? 'inside' : 'escaped';
  } catch {
    return 'unknown';
  }
}
