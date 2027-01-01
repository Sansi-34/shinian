/** 工作空间路径比较。路径是否可以读写仍须由 assertNoLinkChain 逐级校验。 */
import fs from 'node:fs';
import path from 'node:path';

export function stripWinLongPrefix(target: string): string {
  if (process.platform === 'win32' && target.startsWith('\\\\?\\') && !target.startsWith('\\\\?\\UNC\\')) {
    return target.slice(4);
  }
  return target;
}

export function normalizeForCompare(target: string): string {
  const resolved = stripWinLongPrefix(path.resolve(target));
  const root = path.parse(resolved).root;
  const trimmed = resolved === root ? resolved : resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export function realpathNativeStrict(target: string): string {
  const fn = fs.realpathSync.native ?? fs.realpathSync;
  return stripWinLongPrefix(fn(target));
}

export function isInsidePath(parent: string, child: string): boolean {
  const p = normalizeForCompare(parent);
  const c = normalizeForCompare(child);
  if (c === p) return true;
  const rel = path.relative(p, c);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
