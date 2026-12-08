/**
 * 生成「预期迁移资源清单」（DESKTOP-BOOT-003D FIX-05）。
 *
 * 用途：`src/db/openGuard.ts` 用它做**独立于目录枚举**的资源完整性核对。
 * 每次迁移资源变更（新增/修改 SQL 或元数据）都必须重新生成并随候选冻结。
 *
 * 用法：node scripts/ci/write-expected-migration-resources.mjs
 * 只读源目录、只写 drizzle/expected-migration-resources.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const drizzleRoot = path.join(repoRoot, 'drizzle');
const outFile = path.join(drizzleRoot, 'expected-migration-resources.json');

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function collect(dir) {
  const entries = [];
  const push = (absolute, relative) => {
    const buffer = fs.readFileSync(absolute);
    entries.push({ path: relative.split(path.sep).join('/'), bytes: buffer.length, sha256: sha256(buffer) });
  };
  for (const name of fs.readdirSync(dir).sort()) {
    const absolute = path.join(dir, name);
    if (fs.statSync(absolute).isDirectory()) continue;
    push(absolute, name);
  }
  const metaDir = path.join(dir, 'meta');
  if (fs.existsSync(metaDir)) {
    for (const name of fs.readdirSync(metaDir).sort()) {
      const absolute = path.join(metaDir, name);
      if (fs.statSync(absolute).isFile()) push(absolute, path.join('meta', name));
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

const tenantDir = path.join(drizzleRoot, 'migrations');
const controlDir = path.join(drizzleRoot, 'control-migrations');

const manifest = {
  manifestVersion: 1,
  kind: 'shinian.migration-resources',
  generatedAt: new Date().toISOString(),
  generator: 'scripts/ci/write-expected-migration-resources.mjs',
  dirs: {
    tenant: collect(tenantDir),
    control: collect(controlDir),
  },
};

fs.writeFileSync(outFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
console.log(
  `written ${path.relative(repoRoot, outFile)}: tenant=${manifest.dirs.tenant.length} control=${manifest.dirs.control.length}`,
);
