/**
 * 生成/校验「预期迁移资源清单」（DESKTOP-BOOT-003D FIX-05，ARCH-001H 单一事实源加固）。
 *
 * 用途：`src/db/openGuard.ts` 用 `drizzle/expected-migration-resources.json` 做独立于目录枚举的完整性核对。
 *
 * ARCH-001H 安全约束（禁止伪安全自动接受新哈希）：
 *   1. 本脚本绝不盲目扫描工作区覆盖清单；
 *   2. 必须先通过 `verifyMigrationSources()` 核验：
 *        - A 层（docs/architecture/baseline/migrations.json）36 份冻结历史迁移逐字节无篡改；
 *        - B 层（docs/architecture/approved-migrations.json）人工审核增量迁移逐字节无篡改且纯 LF；
 *        - 磁盘目录中不存在任何未在 A+B 中登记的迁移或元数据文件；
 *   3. 只有上述权威核验全部通过后，才从 A+B 确定性派生 `drizzle/expected-migration-resources.json`。
 *
 * 用法：
 *   node scripts/ci/write-expected-migration-resources.mjs                 # 校验 A+B+磁盘后派生（条目不变时不改时间戳）
 *   node scripts/ci/write-expected-migration-resources.mjs --check         # 纯只读校验现有清单与权威源一致
 *   node scripts/ci/write-expected-migration-resources.mjs --root <dir>    # 指定目标仓库根
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {
  DEFAULT_REPO_ROOT,
  EXPECTED_MANIFEST_REL,
  buildExpectedManifestDirs,
  verifyDerivedManifest,
  verifyMigrationSources,
} from '../arch/lib/migrationRegistry.mjs';

function parseArgs(argv) {
  const opts = { root: DEFAULT_REPO_ROOT, checkOnly: false, refreshTimestamp: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') opts.root = path.resolve(argv[++i] ?? '');
    else if (arg === '--check') opts.checkOnly = true;
    else if (arg === '--refresh-timestamp') opts.refreshTimestamp = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const verified = verifyMigrationSources(opts.root);
  if (!verified.ok || !verified.spec) {
    console.error('[expected-migration-resources] 拒绝派生：权威事实源与磁盘校验未通过：');
    for (const err of verified.errors) console.error(`  - ${err}`);
    process.exit(1);
  }

  if (opts.checkOnly) {
    const derived = verifyDerivedManifest(opts.root, verified.spec);
    if (!derived.ok) {
      console.error('[expected-migration-resources] 清单校验失败：');
      for (const err of derived.errors) console.error(`  - ${err}`);
      process.exit(1);
    }
    console.log(
      `[expected-migration-resources] VERIFY OK: tenant=${verified.spec.byDir.tenant.length} `
        + `control=${verified.spec.byDir.control.length}`,
    );
    return;
  }

  const outFile = path.join(opts.root, ...EXPECTED_MANIFEST_REL.split('/'));
  const dirs = buildExpectedManifestDirs(verified.spec);
  let generatedAt = new Date().toISOString();

  if (!opts.refreshTimestamp && fs.existsSync(outFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      if (existing?.manifestVersion === 1
        && existing?.kind === 'shinian.migration-resources'
        && typeof existing?.generatedAt === 'string'
        && JSON.stringify(existing.dirs) === JSON.stringify(dirs)) {
        generatedAt = existing.generatedAt;
      }
    } catch {
      /* 损坏旧文件将被合法派生结果覆盖 */
    }
  }

  const manifest = {
    manifestVersion: 1,
    kind: 'shinian.migration-resources',
    generatedAt,
    generator: 'scripts/ci/write-expected-migration-resources.mjs',
    dirs,
  };

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(
    `written ${path.relative(opts.root, outFile)}: tenant=${manifest.dirs.tenant.length} control=${manifest.dirs.control.length}`,
  );
}

try {
  main();
} catch (error) {
  console.error(`[expected-migration-resources] 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
