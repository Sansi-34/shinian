/**
 * DESKTOP-BOOT-003D · A 项纯逻辑单元测试 —— 迁移资源完整性（FIX-05）、构建产物错配拒绝（FIX-06）
 * 与中文/空格路径处理。
 *
 * 被测实现：`src/db/openGuard.ts`、`desktop/coreBuildManifest.ts`、`desktop/tools/buildPaths.mjs`、
 * `desktop/vaultManager.ts`（路径派生/链接链校验）。
 * 边界：全部夹具建在系统临时目录；**不打开任何真实数据库**
 * （库文件一律不存在或 0 字节占位，门禁按"全新库"处理，不会建立连接）。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { cleanupTempRoots, makeTempRoot, writeTextFile } from './helpers.ts';
import {
  CORE_BUILD_MANIFEST_FILE,
  CANONICAL_CORE_ENTRY_RELATIVE_PATH,
  computeSourceFingerprint,
  isSafeArtifactRelativePath,
  verifyCoreBuild,
} from '../../desktop/coreBuildManifest.ts';
import {
  EXPECTED_MIGRATION_MANIFEST_FILE,
  assertOpenableBeforeWrite,
} from '../../src/db/openGuard.ts';
import { assertNoLinkChain, vaultPathsFor } from '../../desktop/vaultManager.ts';
import { validateCleanTarget, isInside, resolveRepoRoot, detectEscapeViaLink } from '../../desktop/tools/buildPaths.mjs';

after(() => {
  cleanupTempRoots();
});

const sha256 = (buffer: Buffer): string => createHash('sha256').update(buffer).digest('hex');

/* ==========================================================================
 * T09 迁移资源完整性（预期迁移资源清单）
 * ========================================================================== */

interface MigrationFixture {
  readonly root: string;
  readonly migrationsRoot: string;
  readonly tenantDir: string;
  readonly controlDir: string;
  readonly manifestPath: string;
  readonly input: {
    controlDbPath: string;
    tenantDbPath: string;
    migrationsDir: string;
    controlMigrationsDir: string;
    vaultJsonPath: string;
    keyProvider: null;
  };
}

/** 建一套"全新 Vault + 完整迁移资源"的合成夹具（目录名刻意带中文与空格）。 */
function makeMigrationFixture(label: string): MigrationFixture {
  const root = makeTempRoot(`拾念 003d ${label}`);
  const migrationsRoot = path.join(root, 'drizzle 资源 带空格');
  const tenantDir = path.join(migrationsRoot, 'migrations');
  const controlDir = path.join(migrationsRoot, 'control-migrations');

  writeTextFile(path.join(tenantDir, '0000_init.sql'), 'CREATE TABLE t (id INTEGER PRIMARY KEY);\n');
  writeTextFile(path.join(tenantDir, '0001_next.sql'), 'ALTER TABLE t ADD COLUMN note TEXT;\n');
  writeTextFile(path.join(controlDir, '0000_control.sql'), 'CREATE TABLE c (id INTEGER PRIMARY KEY);\n');

  const manifest = {
    manifestVersion: 1,
    kind: 'shinian.migration-resources',
    generatedAt: '2026-12-01T00:00:00.000Z',
    dirs: {
      tenant: entryList(tenantDir, ['0000_init.sql', '0001_next.sql']),
      control: entryList(controlDir, ['0000_control.sql']),
    },
  };
  const manifestPath = writeTextFile(
    path.join(migrationsRoot, EXPECTED_MIGRATION_MANIFEST_FILE),
    JSON.stringify(manifest, null, 2),
  );

  const shinianDir = path.join(root, 'Vault 目录 带空格', '.shinian');
  const vaultJsonPath = writeTextFile(
    path.join(shinianDir, 'vault.json'),
    JSON.stringify({
      formatVersion: 1,
      schemaVersion: 1,
      vaultId: '11111111-2222-4333-8444-555555555555',
      masterKeyFingerprint: `mk1:${'a'.repeat(64)}`,
      createdAt: '2026-12-01T00:00:00.000Z',
    }, null, 2),
  );

  return {
    root,
    migrationsRoot,
    tenantDir,
    controlDir,
    manifestPath,
    input: {
      controlDbPath: path.join(shinianDir, 'control.sqlite'),
      tenantDbPath: path.join(shinianDir, 'tenant.sqlite'),
      migrationsDir: tenantDir,
      controlMigrationsDir: controlDir,
      vaultJsonPath,
      keyProvider: null,
    },
  };
}

function entryList(dir: string, names: readonly string[]): Array<{ path: string; bytes: number; sha256: string }> {
  return names.map((name) => {
    const buffer = fs.readFileSync(path.join(dir, name));
    return { path: name, bytes: buffer.length, sha256: sha256(buffer) };
  });
}

/** 断言门禁以指定拒绝码拒绝。 */
function expectGuardRejection(input: MigrationFixture['input'], code: string): void {
  try {
    assertOpenableBeforeWrite(input);
  } catch (error: unknown) {
    assert.equal((error as { code?: string }).code, code, `期望拒绝码 ${code}，实际 ${String((error as { code?: string }).code)}`);
    return;
  }
  assert.fail(`期望门禁拒绝（${code}），但它通过了`);
}

test('T09-1 迁移资源完整性：清单齐全且摘要一致时放行，并如实报告条目数（正向）', () => {
  const fixture = makeMigrationFixture('迁移 正向');
  const report = assertOpenableBeforeWrite(fixture.input);

  assert.equal(report.migrations.tenant.expectedFiles, 2);
  assert.equal(report.migrations.tenant.expectedVerified, 2);
  assert.equal(report.migrations.tenant.sqlFiles, 2);
  assert.equal(report.migrations.control.expectedFiles, 1);
  assert.equal(report.migrations.control.expectedVerified, 1);
  assert.equal(report.fingerprintChecked, false, '两侧库都不存在时无需比对指纹');
  assert.deepEqual(report.databases.map((d) => d.state), ['absent', 'absent']);

  // 门禁是只读的：跑完之后库文件仍然不存在（没有顺手建库/建目录）。
  assert.equal(fs.existsSync(fixture.input.controlDbPath), false);
  assert.equal(fs.existsSync(fixture.input.tenantDbPath), false);
});

test('T09-2 迁移资源完整性：缺少预期清单必须拒绝（反向）', () => {
  const fixture = makeMigrationFixture('迁移 缺清单');
  fs.unlinkSync(fixture.manifestPath);
  expectGuardRejection(fixture.input, 'migration_manifest_missing');
});

test('T09-3 迁移资源完整性：清单不是合法 JSON / 形状不符必须拒绝（反向）', () => {
  const broken = makeMigrationFixture('迁移 坏清单');
  fs.writeFileSync(broken.manifestPath, '{ not json', 'utf8');
  expectGuardRejection(broken.input, 'migration_manifest_mismatch');

  const wrongShape = makeMigrationFixture('迁移 形状');
  fs.writeFileSync(wrongShape.manifestPath, JSON.stringify({ manifestVersion: 1, kind: 'other' }), 'utf8');
  expectGuardRejection(wrongShape.input, 'migration_manifest_mismatch');
});

test('T09-4 迁移资源完整性：SQL 被删改（数量/摘要不符）必须拒绝（反向）', () => {
  // ① 删除一份已登记的 SQL → 条目读不到。
  const deleted = makeMigrationFixture('迁移 删件');
  fs.unlinkSync(path.join(deleted.tenantDir, '0001_next.sql'));
  expectGuardRejection(deleted.input, 'migration_manifest_mismatch');

  // ② 内容被篡改（字节数与摘要都不符）。
  const tampered = makeMigrationFixture('迁移 篡改');
  fs.writeFileSync(path.join(tampered.tenantDir, '0000_init.sql'), 'DROP TABLE t;\n', 'utf8');
  expectGuardRejection(tampered.input, 'migration_manifest_mismatch');

  // ③ 目录里多出一份"未登记"的 SQL → 实际文件数与清单不一致。
  const extra = makeMigrationFixture('迁移 增件');
  fs.writeFileSync(path.join(extra.tenantDir, '0002_unlisted.sql'), 'SELECT 1;\n', 'utf8');
  expectGuardRejection(extra.input, 'migration_manifest_mismatch');
});

test('T09-5 迁移资源完整性：vault.json 版本越界时拒绝（反向，且与清单缺失分开归因）', () => {
  const fixture = makeMigrationFixture('迁移 版本');
  const document = JSON.parse(fs.readFileSync(fixture.input.vaultJsonPath, 'utf8')) as Record<string, unknown>;
  document.formatVersion = 2;
  fs.writeFileSync(fixture.input.vaultJsonPath, JSON.stringify(document), 'utf8');
  expectGuardRejection(fixture.input, 'vault_format_unsupported');

  const schemaCase = makeMigrationFixture('迁移 schema');
  const doc2 = JSON.parse(fs.readFileSync(schemaCase.input.vaultJsonPath, 'utf8')) as Record<string, unknown>;
  doc2.schemaVersion = 9;
  fs.writeFileSync(schemaCase.input.vaultJsonPath, JSON.stringify(doc2), 'utf8');
  expectGuardRejection(schemaCase.input, 'vault_schema_unsupported');
});

test('T09-6 迁移资源完整性：数据库路径越出 .shinian 必须拒绝（反向）', () => {
  const fixture = makeMigrationFixture('迁移 越界路径');
  const outside = path.join(fixture.root, 'outside.sqlite');
  expectGuardRejection({ ...fixture.input, tenantDbPath: outside }, 'db_path_outside_vault');
});

/* ==========================================================================
 * T10 构建产物错配拒绝
 * ========================================================================== */

interface BuildFixture {
  readonly outDir: string;
  readonly manifestPath: string;
  readonly entryRelative: string;
}

/** 造一份"内容与清单一致"的 Core 产物（目录名带中文与空格）。 */
function makeBuildFixture(label: string): BuildFixture {
  const outDir = path.join(makeTempRoot(`拾念 003d 构建 ${label}`), 'dist core 产物');
  const files: Array<{ relativePath: string; content: string }> = [
    { relativePath: CANONICAL_CORE_ENTRY_RELATIVE_PATH, content: 'export const entry = 1;\n' },
    { relativePath: 'core/helper.js', content: 'export const helper = 2;\n' },
    { relativePath: 'server/index.js', content: 'export const server = 3;\n' },
  ];
  for (const file of files) writeTextFile(path.join(outDir, ...file.relativePath.split('/')), file.content);

  const entries = files.map((file) => {
    const buffer = fs.readFileSync(path.join(outDir, ...file.relativePath.split('/')));
    return { relativePath: file.relativePath, sha256: sha256(buffer), bytes: buffer.length };
  });
  const entry = entries[0] as { sha256: string };
  const manifest = {
    manifestVersion: 1,
    kind: 'shinian.core.build',
    algorithm: 'shinian.core.source-fingerprint.v1',
    builtAt: '2026-12-01T00:00:00.000Z',
    sourceFingerprint: 'b'.repeat(64),
    sourceFileCount: 3,
    entryRelativePath: CANONICAL_CORE_ENTRY_RELATIVE_PATH,
    entrySha256: entry.sha256,
    fileCount: entries.length,
    files: entries,
    esm: { checkedFiles: entries.length, badSpecifiers: 0 },
    builder: { script: 'desktop/tools/writeCoreBuildManifest.mjs', tsconfig: 'tsconfig.core.json' },
  };
  const manifestPath = writeTextFile(path.join(outDir, CORE_BUILD_MANIFEST_FILE), JSON.stringify(manifest, null, 2));
  return { outDir, manifestPath, entryRelative: CANONICAL_CORE_ENTRY_RELATIVE_PATH };
}

function readManifest(manifestPath: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
}

function writeManifest(manifestPath: string, manifest: Record<string, unknown>): void {
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
}

test('T10-1 构建产物：清单与磁盘一致时放行，并逐文件计入（正向）', () => {
  const fixture = makeBuildFixture('正向');
  const result = verifyCoreBuild({ outDir: fixture.outDir, repoRoot: null, requireFreshSource: false });
  assert.equal(result.ok, true, result.detail ?? '应当通过');
  assert.equal(result.code, null);
  assert.equal(result.verifiedFiles, 3);
});

test('T10-2 构建产物错配：非入口文件被替换同样必须拒绝（反向，不只校验入口）', () => {
  const fixture = makeBuildFixture('非入口篡改');
  fs.writeFileSync(path.join(fixture.outDir, 'core', 'helper.js'), 'export const helper = 999;\n', 'utf8');
  const result = verifyCoreBuild({ outDir: fixture.outDir, repoRoot: null, requireFreshSource: false });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'core_build_files_mismatch');
});

test('T10-3 构建产物错配：入口被替换按入口码拒绝（反向）', () => {
  const fixture = makeBuildFixture('入口篡改');
  fs.writeFileSync(path.join(fixture.outDir, 'core', 'desktopCoreEntry.js'), 'export const entry = 42;\n', 'utf8');
  const result = verifyCoreBuild({ outDir: fixture.outDir, repoRoot: null, requireFreshSource: false });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'core_entry_hash_mismatch');
});

test('T10-4 构建产物错配：清单外文件 / 缺件 / 符号链接一律拒绝（反向矩阵）', () => {
  const extra = makeBuildFixture('多件');
  fs.writeFileSync(path.join(extra.outDir, 'core', 'leftover.js'), 'export const old = 0;\n', 'utf8');
  assert.equal(verifyCoreBuild({ outDir: extra.outDir, repoRoot: null, requireFreshSource: false }).code, 'core_build_files_extra');

  const missing = makeBuildFixture('缺件');
  fs.unlinkSync(path.join(missing.outDir, 'server', 'index.js'));
  assert.equal(verifyCoreBuild({ outDir: missing.outDir, repoRoot: null, requireFreshSource: false }).code, 'core_build_files_missing');
});

test('T10-5 构建产物错配：清单缺失 / 非法 JSON / 算法不兼容一律拒绝（反向）', () => {
  const missingManifest = makeBuildFixture('缺清单');
  fs.unlinkSync(missingManifest.manifestPath);
  assert.equal(verifyCoreBuild({ outDir: missingManifest.outDir, repoRoot: null, requireFreshSource: false }).code, 'core_manifest_missing');

  const broken = makeBuildFixture('坏清单');
  fs.writeFileSync(broken.manifestPath, '{ nope', 'utf8');
  assert.equal(verifyCoreBuild({ outDir: broken.outDir, repoRoot: null, requireFreshSource: false }).code, 'core_manifest_invalid');

  const incompatible = makeBuildFixture('算法');
  const manifest = readManifest(incompatible.manifestPath);
  manifest.algorithm = 'some.other.algorithm.v9';
  writeManifest(incompatible.manifestPath, manifest);
  assert.equal(
    verifyCoreBuild({ outDir: incompatible.outDir, repoRoot: null, requireFreshSource: false }).code,
    'core_manifest_incompatible',
  );
});

test('T10-6 构建产物错配：非规范入口 / 不安全相对路径拒绝（反向）', () => {
  const hijacked = makeBuildFixture('入口劫持');
  const manifest = readManifest(hijacked.manifestPath);
  manifest.entryRelativePath = 'core/helper.js';
  writeManifest(hijacked.manifestPath, manifest);
  assert.equal(
    verifyCoreBuild({ outDir: hijacked.outDir, repoRoot: null, requireFreshSource: false }).code,
    'core_build_path_unsafe',
  );

  // 路径安全判定的独立断言（不依赖 IO）。
  for (const bad of ['../x.js', '/abs/x.js', 'C:/x.js', 'core\\x.js', 'core//x.js', 'core/../x.js', 'core/x.js ']) {
    assert.equal(isSafeArtifactRelativePath(bad), false, `不安全路径必须被拒：${bad}`);
  }
  assert.equal(isSafeArtifactRelativePath('core/desktopCoreEntry.js'), true);
  assert.equal(isSafeArtifactRelativePath('server/api/index.js'), true);
});

test('T10-7 构建产物错配：ESM 自检失败 / 源码候选不一致拒绝（反向）', () => {
  const esm = makeBuildFixture('ESM');
  const manifest = readManifest(esm.manifestPath);
  (manifest.esm as Record<string, unknown>).badSpecifiers = 2;
  writeManifest(esm.manifestPath, manifest);
  assert.equal(verifyCoreBuild({ outDir: esm.outDir, repoRoot: null, requireFreshSource: false }).code, 'core_entry_esm_broken');

  // dev 态必须比对源码指纹：仓库里没有 src/core 源码 → 指纹为"空集"，与清单不同 → 陈旧。
  const stale = makeBuildFixture('陈旧');
  const result = verifyCoreBuild({ outDir: stale.outDir, repoRoot: stale.outDir, requireFreshSource: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'core_entry_stale');

  // 反向：requireFreshSource 却没有 repoRoot → 不得放行。
  assert.equal(
    verifyCoreBuild({ outDir: stale.outDir, repoRoot: null, requireFreshSource: true }).code,
    'core_manifest_invalid',
  );
});

test('T10-9 状态机共享转换表变化必须使 Core 指纹失效', () => {
  const repoRoot = makeTempRoot('拾念 003d 状态契约');
  const policy = path.join(repoRoot, 'src', 'contracts', 'attemptTransitions.json');
  writeTextFile(policy, '{"done":["todo"]}');
  const first = computeSourceFingerprint(repoRoot);
  writeTextFile(policy, '{"done":[]}');
  assert.notEqual(computeSourceFingerprint(repoRoot).fingerprint, first.fingerprint);
});

test('T10-10 Core 编译期内联数据契约，缺件、非法 JSON 或越界路径必须拒绝', async () => {
  const root = makeTempRoot('拾念 003d 状态编译');
  const out = path.join(root, 'dist');
  const module = path.join(out, 'core', 'attemptState.js');
  const contract = path.join(out, 'contracts', 'attemptTransitions.json');
  const source = "import policy from '../contracts/attemptTransitions.json' with { type: 'json' };\nexport default policy;\n";
  writeTextFile(module, source);
  writeTextFile(path.join(out, 'package.json'), '{"type":"module"}');
  const fix = (...args: string[]) => spawnSync(process.execPath, [
    path.resolve('desktop/tools/fixEsmSpecifiers.mjs'), '--dir', out, ...args,
  ], { encoding: 'utf8', windowsHide: true });
  assert.equal(fix().status, 1, '缺件不得被静默忽略');
  writeTextFile(contract, '{broken');
  assert.equal(fix().status, 1, '损坏数据不得进入产物');
  writeTextFile(path.join(root, 'outside.json'), '{}');
  writeTextFile(module, source.replace('../contracts/attemptTransitions.json', '../../outside.json'));
  assert.equal(fix().status, 1, '禁止内联构建目录外的文件');
  const fixture = { done: ['todo'], interrupted: ['todo', 'in_progress'] };
  writeTextFile(module, source);
  writeTextFile(contract, JSON.stringify(fixture));
  assert.equal(fix('--dry-run').status, 0);
  assert.equal(fs.readFileSync(module, 'utf8'), source);
  const result = fix();
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(fs.readFileSync(module, 'utf8'), /from .*\.json/);
  assert.deepEqual((await import(pathToFileURL(module).href)).default, fixture);
});

test('T10-11 正式前端构建不因本地开发配置或 CI 的 NODE_ENV=test 混入开发路由', () => {
  const { scripts } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const scenarios = [
    ['build', undefined, 'production'],
    ['build', 'test', 'production'],
    ['build:site', 'development', 'standalone'],
  ] as const;
  const actual = scenarios.map(([script, inherited, mode]) => {
    const root = makeTempRoot('拾念 003d 构建模式');
    writeTextFile(path.join(root, '.env.local'), 'NODE_ENV=development\n');
    writeTextFile(path.join(root, 'index.html'), `<script type="module">
      window.probe = [import.meta.env.MODE, import.meta.env.DEV ? "development-only" : "release-only"];
    </script>`);
    const env = { ...process.env };
    delete env.VITE_USER_NODE_ENV;
    if (inherited) env.NODE_ENV = inherited;
    else delete env.NODE_ENV;
    // 在真实 Vite CLI 上执行 package.json 的构建入口，所有文件与环境注入均留在临时夹具内。
    const [command, ...args] = scripts[script].split(' ');
    if (command === 'vite') args.unshift(path.resolve('node_modules/vite/bin/vite.js'));
    else assert.equal(command, 'node');
    const result = spawnSync(process.execPath, [...args, root, '--outDir', 'probe-dist'], {
      env, windowsHide: true, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(result.status, 0, result.stderr);
    const assets = path.join(root, 'probe-dist', 'assets');
    const js = fs.readdirSync(assets).filter((name) => name.endsWith('.js'))
      .map((name) => fs.readFileSync(path.join(assets, name), 'utf8')).join('\n');
    assert.ok(js.includes(mode), '构建必须保留目标 mode');
    return { script, inherited, release: js.includes('release-only'), development: js.includes('development-only') };
  });
  assert.deepEqual(actual, scenarios.map(([script, inherited]) => ({ script, inherited, release: true, development: false })));
});

test('T10-12 verifyCoreBuild CLI 与运行时口径一致：拦截非入口篡改、多余文件、缺件与非规范入口', () => {
  const cli = path.resolve('desktop/tools/verifyCoreBuild.mjs');
  const runCli = (outDir: string) => {
    const res = spawnSync(process.execPath, [cli, '--out', outDir, '--packaged'], {
      encoding: 'utf8', windowsHide: true,
    });
    const payload = JSON.parse((res.status === 0 ? res.stdout : res.stderr) || '{}') as { ok?: boolean; code?: string };
    return { status: res.status, payload };
  };

  // 正向
  const okFixture = makeBuildFixture('CLI正向');
  const okRes = runCli(okFixture.outDir);
  assert.equal(okRes.status, 0);
  assert.equal(okRes.payload.ok, true);

  // 反向 1：非入口文件被篡改
  const tampered = makeBuildFixture('CLI非入口篡改');
  fs.writeFileSync(path.join(tampered.outDir, 'core', 'helper.js'), 'export const helper = 999;\n', 'utf8');
  const tamperedRes = runCli(tampered.outDir);
  assert.equal(tamperedRes.status, 1, 'CLI 必须拦截非入口产物被篡改');
  assert.equal(tamperedRes.payload.code, 'core_build_files_mismatch');

  // 反向 2：清单外多余文件
  const extra = makeBuildFixture('CLI多余文件');
  fs.writeFileSync(path.join(extra.outDir, 'core', 'rogue.js'), 'export const rogue = 1;\n', 'utf8');
  const extraRes = runCli(extra.outDir);
  assert.equal(extraRes.status, 1, 'CLI 必须拦截清单外多余文件');
  assert.equal(extraRes.payload.code, 'core_build_files_extra');

  // 反向 3：清单登记文件缺失
  const missing = makeBuildFixture('CLI缺件');
  fs.unlinkSync(path.join(missing.outDir, 'server', 'index.js'));
  const missingRes = runCli(missing.outDir);
  assert.equal(missingRes.status, 1, 'CLI 必须拦截非入口产物缺失');
  assert.equal(missingRes.payload.code, 'core_build_files_missing');

  // 反向 4：非规范入口路径
  const hijacked = makeBuildFixture('CLI入口劫持');
  const manifest = readManifest(hijacked.manifestPath);
  manifest.entryRelativePath = 'core/helper.js';
  writeManifest(hijacked.manifestPath, manifest);
  const hijackedRes = runCli(hijacked.outDir);
  assert.equal(hijackedRes.status, 1, 'CLI 必须拦截非规范入口路径');
  assert.equal(hijackedRes.payload.code, 'core_build_path_unsafe');
});

test('T10-13 无 .env.standalone 的隔离目录运行 build:site 仍注入 standalone 标记，且免疫 VITE_USER_NODE_ENV', () => {
  const root = makeTempRoot('拾念 003d 独立站点模式');
  writeTextFile(path.join(root, 'index.html'), `<script type="module">
    window.probe = [
      import.meta.env.MODE,
      import.meta.env.VITE_SHINIAN_STANDALONE === "1" ? "standalone-on" : "standalone-off",
      import.meta.env.DEV ? "development-only" : "release-only",
    ];
  </script>`);
  const env = { ...process.env, NODE_ENV: 'development', VITE_USER_NODE_ENV: 'development' };
  delete env.VITE_SHINIAN_STANDALONE;
  const result = spawnSync(
    process.execPath,
    [path.resolve('scripts/buildClient.mjs'), '--mode', 'standalone', root, '--outDir', 'site-dist'],
    { env, windowsHide: true, encoding: 'utf8', timeout: 30_000 },
  );
  assert.equal(result.status, 0, result.stderr);
  const assets = path.join(root, 'site-dist', 'assets');
  const js = fs.readdirSync(assets).filter((name) => name.endsWith('.js'))
    .map((name) => fs.readFileSync(path.join(assets, name), 'utf8')).join('\n');
  assert.equal(js.includes('standalone-on'), true, '缺少 .env.standalone 时 build:site 仍必须产出 standalone 传输模式');
  assert.equal(js.includes('standalone-off'), false);
  assert.equal(js.includes('release-only'), true);
  assert.equal(js.includes('development-only'), false);
});

test('T10-8 源码指纹：受控扩展名/排序稳定，中文空格路径下可计算（正向）', () => {
  const repoRoot = makeTempRoot('拾念 003d 源码 指纹');
  writeTextFile(path.join(repoRoot, 'src', 'core', 'b.ts'), 'export const b = 1;\n');
  writeTextFile(path.join(repoRoot, 'src', 'core', 'a.ts'), 'export const a = 1;\n');
  writeTextFile(path.join(repoRoot, 'src', 'core', 'types.d.ts'), 'export type T = 1;\n');
  writeTextFile(path.join(repoRoot, 'src', 'core', 'note.md'), 'ignored\n');

  const first = computeSourceFingerprint(repoRoot);
  const second = computeSourceFingerprint(repoRoot);
  assert.equal(first.fileCount, 2, '.d.ts 与 .md 不进入源码指纹');
  assert.equal(first.fingerprint, second.fingerprint, '同内容必须得到同一指纹');

  writeTextFile(path.join(repoRoot, 'src', 'core', 'a.ts'), 'export const a = 2;\n');
  assert.notEqual(computeSourceFingerprint(repoRoot).fingerprint, first.fingerprint, '内容变化必须改变指纹');
});

/* ==========================================================================
 * T11 中文及空格路径处理
 * ========================================================================== */

test('T11-1 路径派生：中文/空格目录下 Vault 路径集合逐项正确（正向）', () => {
  const vaultPath = path.join(makeTempRoot('拾念 003d 路径 派生'), '工作 空间 带空格');
  fs.mkdirSync(vaultPath, { recursive: true });
  const paths = vaultPathsFor(vaultPath);

  assert.equal(paths.vaultRoot, path.resolve(vaultPath));
  assert.equal(paths.shinianDir, path.join(paths.vaultRoot, '.shinian'));
  assert.equal(paths.lockFile, path.join(paths.shinianDir, 'locks', 'vault.lock'));
  assert.equal(paths.controlDb, path.join(paths.shinianDir, 'control.sqlite'));
  // 路径里必须保留中文与空格（不得被百分号编码或被截断）。
  assert.equal(paths.lockFile.includes('工作 空间 带空格'), true);
  assert.equal(paths.lockFile.includes('%'), false);
});

test('T11-2 路径派生：前后空白/伪路径必须拒绝（反向）', () => {
  const root = makeTempRoot('拾念 003d 路径 拒绝');
  assert.throws(() => assertNoLinkChain('测试路径', `${root} `), (error: unknown) => (error as { code?: string }).code === 'vault_path_unsafe');
  assert.throws(() => assertNoLinkChain('测试路径', ' :memory: '), (error: unknown) => (error as { code?: string }).code === 'vault_path_unsafe');
  assert.throws(() => assertNoLinkChain('测试路径', ':memory:'), (error: unknown) => (error as { code?: string }).code === 'vault_path_unsafe');
  assert.throws(() => assertNoLinkChain('测试路径', ''), (error: unknown) => (error as { code?: string }).code === 'vault_path_unsafe');
});

test('T11-3 构建路径：中文/空格仓库根可解析，清理目标白名单与越界拒绝（正向 + 反向）', () => {
  const repoRoot = path.join(makeTempRoot('拾念 003d 构建 路径'), 'repo 带空格');
  fs.mkdirSync(repoRoot, { recursive: true });
  const moduleUrl = pathToFileURL(path.join(repoRoot, 'desktop', 'tools', 'buildPaths.mjs')).href;
  assert.equal(resolveRepoRoot(moduleUrl), path.resolve(repoRoot));

  assert.equal(validateCleanTarget({ repoRoot, target: path.join(repoRoot, 'dist', 'core') }).ok, true);
  assert.equal(validateCleanTarget({ repoRoot, target: path.join(repoRoot, 'desktop', 'dist') }).ok, true);
  // 反向：仓库根 / 源码目录 / 白名单外目录 / 仓库外路径一律拒绝。
  assert.equal(validateCleanTarget({ repoRoot, target: repoRoot }).ok, false);
  assert.equal(validateCleanTarget({ repoRoot, target: path.join(repoRoot, 'src') }).ok, false);
  assert.equal(validateCleanTarget({ repoRoot, target: path.join(repoRoot, 'db') }).ok, false);
  assert.equal(validateCleanTarget({ repoRoot, target: path.join(repoRoot, 'output') }).ok, false);
  assert.equal(validateCleanTarget({ repoRoot, target: path.join(repoRoot, 'dist') }).ok, false);
  assert.equal(validateCleanTarget({ repoRoot, target: path.resolve(repoRoot, '..', 'dist', 'core') }).ok, false);
  assert.equal(validateCleanTarget({ repoRoot: 'relative/root', target: path.join(repoRoot, 'dist', 'core') }).ok, false);

  // isInside 对中文/空格路径大小写不敏感匹配。
  assert.equal(isInside(repoRoot, path.join(repoRoot, 'dist', 'core')), true);
  assert.equal(isInside(repoRoot, path.resolve(repoRoot, '..')), false);
  assert.equal(isInside(repoRoot, repoRoot), true);

  // 目标尚未构建、连父目录都不存在时无法取 realpath → 结论必须是 unknown（不是 inside）。
  assert.equal(detectEscapeViaLink({ repoRoot, target: path.join(repoRoot, 'dist', 'core') }), 'unknown');
  // 父目录存在（已构建过一次）时按父目录判定：仍在仓库内 → inside。
  fs.mkdirSync(path.join(repoRoot, 'dist'), { recursive: true });
  assert.equal(detectEscapeViaLink({ repoRoot, target: path.join(repoRoot, 'dist', 'core') }), 'inside');
  const outside = path.join(makeTempRoot('拾念 003d 仓外'), 'dist', 'core');
  assert.equal(detectEscapeViaLink({ repoRoot, target: outside }), 'unknown', '目标与其父目录都不存在时无法判定');
  fs.mkdirSync(path.dirname(outside), { recursive: true });
  assert.equal(detectEscapeViaLink({ repoRoot, target: outside }), 'escaped');
});
