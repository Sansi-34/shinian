/**
 * DESKTOP-BOOT-003D FIX-05 / FIX-06 · 迁移资源完整性与构建链的纯逻辑测试。
 *
 * 覆盖：预期迁移清单缺件/摘要不符拒绝；构建产物非规范路径与错配拒绝；
 * 中文/空格路径解析；越界清理拒绝。
 *
 * 夹具全部在系统临时目录；**不打开任何数据库**（库文件用 0 字节占位，门禁按"全新库"处理）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { assertOpenableBeforeWrite, DatabaseOpenRejected } from '../../src/db/openGuard.ts';
import {
  CANONICAL_CORE_ENTRY_RELATIVE_PATH,
  isSafeArtifactRelativePath,
  verifyCoreBuild,
} from '../../desktop/coreBuildManifest.ts';
import {
  isInside,
  resolveRepoRoot,
  validateCleanTarget,
  CLEANABLE_OUTPUT_DIRS,
} from '../../desktop/tools/buildPaths.mjs';

const sha256 = (buffer: Buffer): string => createHash('sha256').update(buffer).digest('hex');

const VAULT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

interface Fixture {
  readonly root: string;
  readonly vaultJson: string;
  readonly controlDb: string;
  readonly tenantDb: string;
  readonly tenantDir: string;
  readonly controlDir: string;
  readonly manifestPath: string;
}

function makeFixture(tag: string): Fixture {
  const baseTmp = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(baseTmp, `shinian-003d-guard-${tag}-`));
  const vaultRoot = path.join(root, 'vault');
  const shinian = path.join(vaultRoot, '.shinian');
  fs.mkdirSync(shinian, { recursive: true });
  const vaultJson = path.join(shinian, 'vault.json');
  fs.writeFileSync(vaultJson, JSON.stringify({
    vaultId: VAULT_ID,
    formatVersion: 1,
    schemaVersion: 1,
    masterKeyFingerprint: `mk1:${'a'.repeat(64)}`,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    isSyncFolder: false,
    writtenBy: 'shinian-desktop',
  }, null, 2), 'utf8');

  const drizzle = path.join(root, 'drizzle');
  const tenantDir = path.join(drizzle, 'migrations');
  const controlDir = path.join(drizzle, 'control-migrations');
  fs.mkdirSync(path.join(tenantDir, 'meta'), { recursive: true });
  fs.mkdirSync(controlDir, { recursive: true });
  fs.writeFileSync(path.join(tenantDir, '0000_a.sql'), 'CREATE TABLE a (id INTEGER);\n', 'utf8');
  fs.writeFileSync(path.join(tenantDir, '0001_b.sql'), 'CREATE TABLE b (id INTEGER);\n', 'utf8');
  fs.writeFileSync(path.join(tenantDir, 'meta', '_journal.json'), JSON.stringify({ version: '7', dialect: 'sqlite', entries: [] }), 'utf8');
  fs.writeFileSync(path.join(controlDir, '0001_control.sql'), 'CREATE TABLE c (id INTEGER);\n', 'utf8');

  const controlDb = path.join(shinian, 'control.sqlite');
  const tenantDb = path.join(shinian, 'tenant.sqlite');
  // 0 字节占位：门禁按"全新库"处理，**不会真的打开**任何 SQLite 连接。
  fs.writeFileSync(controlDb, '');
  fs.writeFileSync(tenantDb, '');

  const manifestPath = path.join(drizzle, 'expected-migration-resources.json');

  const entriesOf = (dir: string): Array<{ path: string; bytes: number; sha256: string }> => {
    const out: Array<{ path: string; bytes: number; sha256: string }> = [];
    for (const name of fs.readdirSync(dir).sort()) {
      const absolute = path.join(dir, name);
      if (!fs.statSync(absolute).isFile()) continue;
      const buffer = fs.readFileSync(absolute);
      out.push({ path: name, bytes: buffer.length, sha256: sha256(buffer) });
    }
    const metaDir = path.join(dir, 'meta');
    if (fs.existsSync(metaDir)) {
      for (const name of fs.readdirSync(metaDir).sort()) {
        const absolute = path.join(metaDir, name);
        if (!fs.statSync(absolute).isFile()) continue;
        const buffer = fs.readFileSync(absolute);
        out.push({ path: `meta/${name}`, bytes: buffer.length, sha256: sha256(buffer) });
      }
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : 1));
  };

  fs.writeFileSync(manifestPath, JSON.stringify({
    manifestVersion: 1,
    kind: 'shinian.migration-resources',
    generatedAt: new Date().toISOString(),
    dirs: { tenant: entriesOf(tenantDir), control: entriesOf(controlDir) },
  }, null, 2), 'utf8');

  return { root, vaultJson, controlDb, tenantDb, tenantDir, controlDir, manifestPath };
}

const baseInput = (fixture: Fixture) => ({
  controlDbPath: fixture.controlDb,
  tenantDbPath: fixture.tenantDb,
  migrationsDir: fixture.tenantDir,
  controlMigrationsDir: fixture.controlDir,
  vaultJsonPath: fixture.vaultJson,
  keyProvider: null,
  keyProviderFingerprint: null,
  masterKeyFingerprint: null,
  expectedVaultId: VAULT_ID,
});

test('全新 Vault + 完整迁移资源：放行（且不打开数据库）', () => {
  const fixture = makeFixture('ok');
  const report = assertOpenableBeforeWrite(baseInput(fixture));
  assert.equal(report.vaultId, VAULT_ID);
  assert.equal(report.migrations.tenant.expectedVerified, report.migrations.tenant.expectedFiles);
  assert.equal(report.migrations.control.expectedVerified, report.migrations.control.expectedFiles);
  assert.equal(report.databases.every((db) => db.state === 'absent' || db.state === 'empty'), true);
});

test('删除一份未在 journal 登记的 SQL：必须被预期清单拒绝', () => {
  const fixture = makeFixture('deleted-sql');
  fs.unlinkSync(path.join(fixture.tenantDir, '0001_b.sql'));
  assert.throws(
    () => assertOpenableBeforeWrite(baseInput(fixture)),
    (error: unknown) => error instanceof DatabaseOpenRejected && error.code === 'migration_manifest_mismatch',
  );
});

test('SQL 内容被改动（摘要不符）：必须拒绝', () => {
  const fixture = makeFixture('tampered-sql');
  fs.appendFileSync(path.join(fixture.tenantDir, '0000_a.sql'), '-- tampered\n', 'utf8');
  assert.throws(
    () => assertOpenableBeforeWrite(baseInput(fixture)),
    (error: unknown) => error instanceof DatabaseOpenRejected && error.code === 'migration_manifest_mismatch',
  );
});

test('缺少预期清单：必须拒绝', () => {
  const fixture = makeFixture('no-manifest');
  fs.unlinkSync(fixture.manifestPath);
  assert.throws(
    () => assertOpenableBeforeWrite(baseInput(fixture)),
    (error: unknown) => error instanceof DatabaseOpenRejected && error.code === 'migration_manifest_missing',
  );
});

test('两侧数据库只有一侧存在：必须拒绝（不得猜测性补齐）', () => {
  const fixture = makeFixture('side-missing');
  fs.writeFileSync(fixture.controlDb, Buffer.alloc(4096, 0));
  // 注：control 是 4096 字节但内容全 0 → 只读打开会失败并给出 db_unreadable；
  // 这里只断言"不是被当成全新库放行"。
  assert.throws(
    () => assertOpenableBeforeWrite(baseInput(fixture)),
    (error: unknown) => {
      assert.ok(error instanceof DatabaseOpenRejected);
      assert.ok(['db_unreadable', 'db_side_missing'].includes(error.code), `实际码：${error.code}`);
      return true;
    },
  );
});

test('构建产物路径安全判定：拒绝绝对路径、反斜杠与 ..', () => {
  assert.equal(isSafeArtifactRelativePath('core/desktopCoreEntry.js'), true);
  assert.equal(isSafeArtifactRelativePath('../escape.js'), false);
  assert.equal(isSafeArtifactRelativePath('/abs/escape.js'), false);
  assert.equal(isSafeArtifactRelativePath('C:/windows/escape.js'), false);
  assert.equal(isSafeArtifactRelativePath('core\\desktopCoreEntry.js'), false);
  assert.equal(isSafeArtifactRelativePath('core//x.js'), false);
  assert.equal(isSafeArtifactRelativePath('core/x.js.'), false);
  assert.equal(isSafeArtifactRelativePath(' core/x.js'), false);
});

function writeCoreFixture(tag: string): string {
  const baseTmp = fs.realpathSync.native(os.tmpdir());
  const outDir = fs.mkdtempSync(path.join(baseTmp, `shinian-003d-build-${tag}-`));
  fs.mkdirSync(path.join(outDir, 'core'), { recursive: true });
  const entry = '// entry\n';
  const helper = '// helper\n';
  fs.writeFileSync(path.join(outDir, 'core', 'desktopCoreEntry.js'), entry, 'utf8');
  fs.writeFileSync(path.join(outDir, 'core', 'helper.js'), helper, 'utf8');
  const files = [
    { relativePath: 'core/desktopCoreEntry.js', sha256: sha256(Buffer.from(entry)), bytes: Buffer.byteLength(entry) },
    { relativePath: 'core/helper.js', sha256: sha256(Buffer.from(helper)), bytes: Buffer.byteLength(helper) },
  ];
  fs.writeFileSync(path.join(outDir, 'core-build-manifest.json'), JSON.stringify({
    manifestVersion: 1,
    kind: 'shinian.core.build',
    algorithm: 'shinian.core.source-fingerprint.v1',
    builtAt: new Date().toISOString(),
    sourceFingerprint: 'f'.repeat(64),
    sourceFileCount: 1,
    entryRelativePath: CANONICAL_CORE_ENTRY_RELATIVE_PATH,
    entrySha256: sha256(Buffer.from(entry)),
    fileCount: files.length,
    files,
    esm: { checkedFiles: 2, badSpecifiers: 0 },
    builder: { script: 'test', tsconfig: 'test' },
  }, null, 2), 'utf8');
  return outDir;
}

test('构建清单一致时放行；非入口文件被篡改必须拒绝', () => {
  const outDir = writeCoreFixture('ok');
  const ok = verifyCoreBuild({ outDir, repoRoot: null, requireFreshSource: false });
  assert.equal(ok.ok, true, `期望 ok，实际 ${String(ok.code)} ${String(ok.detail)}`);
  assert.equal(ok.verifiedFiles, 2);

  fs.writeFileSync(path.join(outDir, 'core', 'helper.js'), '// tampered\n', 'utf8');
  const bad = verifyCoreBuild({ outDir, repoRoot: null, requireFreshSource: false });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'core_build_files_mismatch');
});

test('产物目录出现清单外文件必须拒绝；缺件同样拒绝', () => {
  const outDir = writeCoreFixture('extra');
  fs.writeFileSync(path.join(outDir, 'core', 'stale.js'), '// leftover\n', 'utf8');
  const extra = verifyCoreBuild({ outDir, repoRoot: null, requireFreshSource: false });
  assert.equal(extra.ok, false);
  assert.equal(extra.code, 'core_build_files_extra');

  fs.unlinkSync(path.join(outDir, 'core', 'stale.js'));
  fs.unlinkSync(path.join(outDir, 'core', 'helper.js'));
  const missing = verifyCoreBuild({ outDir, repoRoot: null, requireFreshSource: false });
  assert.equal(missing.ok, false);
  assert.equal(missing.code, 'core_build_files_missing');
});

test('非规范入口（清单指向别处）必须拒绝', () => {
  const outDir = writeCoreFixture('noncanonical');
  const manifestPath = path.join(outDir, 'core-build-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.entryRelativePath = 'core/desktopCoreEntry.js';
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  const ok = verifyCoreBuild({ outDir, repoRoot: null, requireFreshSource: false });
  assert.equal(ok.ok, true);

  const hijacked = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  hijacked.entryRelativePath = 'core/helper.js';
  fs.writeFileSync(manifestPath, JSON.stringify(hijacked, null, 2), 'utf8');
  const bad = verifyCoreBuild({ outDir, repoRoot: null, requireFreshSource: false });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'core_build_path_unsafe');
});

test('清理目标：中文/空格路径解析正确，越界与源码目录被拒绝', () => {
  // resolveRepoRoot 的入参是 `import.meta.url`（file: URL），不是文件系统路径：
  // 旧写法先 fileURLToPath 再把普通路径喂回去，会让 resolveRepoRoot 内部再次 fileURLToPath，
  // 抛 ERR_INVALID_URL_SCHEME（测试自身用法错误，已在此修正）。
  const repoRoot = resolveRepoRoot(
    import.meta.url.replace(/tests[\\/]boot003d[\\/]migrations-build\.test\.ts$/, 'desktop/tools/buildPaths.mjs'),
  );
  assert.ok(path.isAbsolute(repoRoot));
  assert.equal(path.basename(repoRoot), path.basename(fileURLToPath(new URL('../..', import.meta.url))));

  const chineseSpace = path.join(os.tmpdir(), '拾念 合成 空间', 'repo');
  assert.equal(isInside(chineseSpace, path.join(chineseSpace, 'dist', 'core')), true);
  assert.equal(isInside(chineseSpace, path.join(os.tmpdir(), 'other')), false);

  assert.equal(validateCleanTarget({ repoRoot, target: path.join(repoRoot, 'dist', 'core') }).ok, true);
  assert.equal(validateCleanTarget({ repoRoot, target: path.join(repoRoot, 'desktop', 'dist') }).ok, true);
  assert.equal(validateCleanTarget({ repoRoot, target: repoRoot }).ok, false);
  assert.equal(validateCleanTarget({ repoRoot, target: path.join(repoRoot, 'src') }).ok, false);
  assert.equal(validateCleanTarget({ repoRoot, target: path.join(repoRoot, 'db') }).ok, false);
  assert.equal(validateCleanTarget({ repoRoot, target: path.join(repoRoot, 'output') }).ok, false);
  assert.equal(validateCleanTarget({ repoRoot, target: 'D:/somewhere/else/dist/core' }).ok, false);
  assert.deepEqual([...CLEANABLE_OUTPUT_DIRS], ['dist/core', 'dist/client', 'desktop/dist', 'dist/site']);
});
