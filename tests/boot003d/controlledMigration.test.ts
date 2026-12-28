/**
 * 受控增量迁移与去除启动工作空间选择弹窗的回归测试。
 *
 * 覆盖：
 *  1. openGuard 默认行为不变：未显式授权时，有待应用迁移仍严格拒绝 `db_upgrade_not_supported`；
 *  2. 显式 `allowPendingMigrations: true` 时，合法有序真前缀放行（`state: 'upgradeable'`），
 *     但未知迁移历史与主密钥指纹不匹配依然严格拒绝；
 *  3. `evaluateMigrationGate` 对 0 字节 `-wal` + `-shm` 不误拦，对非空 `-wal` 默认阻断、
 *     显式 `includeNonEmptyWalInSnapshot: true` 时连同 `-wal` 一并备份进快照；
 *  4. 端到端桌面模式增量升级：旧库被默认拒绝 → 升级前快照 → `allowPendingMigrations: true`
 *     应用增量迁移并建出新表/列 → 下一次普通启动（`allowPendingMigrations: false`）直接放行；
 *  5. `desktop/main.ts` 源码护栏：已彻底去除启动阶段工作空间选择向导弹窗流程。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

import { cleanupTempRoots, makeTempRoot, writeTextFile } from './helpers.ts';
import {
  EXPECTED_MIGRATION_MANIFEST_FILE,
  assertOpenableBeforeWrite,
  DatabaseOpenRejected,
} from '../../src/db/openGuard.ts';
import { initDatabase, closeAllDatabases } from '../../src/db/db.ts';
import { setRuntimeMode } from '../../src/core/runtimeState.ts';
import { evaluateMigrationGate } from '../../desktop/migrationGate.ts';
import type { VaultInfo } from '../../desktop/vaultTypes.ts';

after(() => {
  try {
    closeAllDatabases();
  } catch {
    // ignore
  }
  cleanupTempRoots();
});

const sha256 = (buffer: Buffer): string => createHash('sha256').update(buffer).digest('hex');

const MASTER_KEY = Buffer.alloc(32, 0x3a);
const MASTER_FINGERPRINT = `mk1:${createHash('sha256').update(MASTER_KEY).digest('hex')}`;
const WRONG_FINGERPRINT = `mk1:${'f'.repeat(64)}`;
const VAULT_ID = '22222222-3333-4444-8555-666666666666';

interface UpgradeFixture {
  readonly root: string;
  readonly vaultRoot: string;
  readonly shinianDir: string;
  readonly backupsDir: string;
  readonly attachmentsDir: string;
  readonly vaultJsonPath: string;
  readonly controlDbPath: string;
  readonly tenantDbPath: string;
  readonly migrationsRoot: string;
  readonly tenantDir: string;
  readonly controlDir: string;
  readonly vaultInfo: VaultInfo;
}

function writeManifest(migrationsRoot: string, tenantDir: string, controlDir: string): void {
  const listEntries = (dir: string) =>
    fs
      .readdirSync(dir)
      .filter((name) => fs.statSync(path.join(dir, name)).isFile())
      .sort()
      .map((name) => {
        const buf = fs.readFileSync(path.join(dir, name));
        return { path: name, bytes: buf.length, sha256: sha256(buf) };
      });

  writeTextFile(
    path.join(migrationsRoot, EXPECTED_MIGRATION_MANIFEST_FILE),
    JSON.stringify(
      {
        manifestVersion: 1,
        kind: 'shinian.migration-resources',
        generatedAt: '2026-12-08T00:00:00.000Z',
        dirs: {
          tenant: listEntries(tenantDir),
          control: listEntries(controlDir),
        },
      },
      null,
      2,
    ),
  );
}

function makeUpgradeFixture(tag: string, opts: { appliedTenant?: string[]; extraUnknown?: string } = {}): UpgradeFixture {
  const root = makeTempRoot(`shinian-upgrade-${tag}`);
  const vaultRoot = path.join(root, 'data');
  const shinianDir = path.join(vaultRoot, '.shinian');
  const backupsDir = path.join(shinianDir, 'backups');
  const attachmentsDir = path.join(shinianDir, 'attachments');
  fs.mkdirSync(backupsDir, { recursive: true });
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const migrationsRoot = path.join(root, 'drizzle');
  const tenantDir = path.join(migrationsRoot, 'migrations');
  const controlDir = path.join(migrationsRoot, 'control-migrations');
  writeTextFile(path.join(tenantDir, '0000_init.sql'), 'CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);\n');
  writeTextFile(
    path.join(tenantDir, '0001_growth_diaries.sql'),
    'CREATE TABLE growth_diaries (id TEXT PRIMARY KEY, body TEXT NOT NULL DEFAULT \'\');\n',
  );
  writeTextFile(path.join(controlDir, '0001_control.sql'), 'CREATE TABLE accounts (id INTEGER PRIMARY KEY);\n');
  writeManifest(migrationsRoot, tenantDir, controlDir);

  const vaultJsonPath = path.join(shinianDir, 'vault.json');
  const now = '2026-12-08T00:00:00.000Z';
  writeTextFile(
    vaultJsonPath,
    JSON.stringify(
      {
        vaultId: VAULT_ID,
        formatVersion: 1,
        schemaVersion: 1,
        masterKeyFingerprint: MASTER_FINGERPRINT,
        createdAt: now,
        updatedAt: now,
        isSyncFolder: false,
        writtenBy: 'shinian-desktop',
      },
      null,
      2,
    ),
  );

  const controlDbPath = path.join(shinianDir, 'control.sqlite');
  const tenantDbPath = path.join(shinianDir, 'tenant.sqlite');

  // 构造既有 control.sqlite（已应用 0001_control.sql）
  const controlConn = new Database(controlDbPath);
  controlConn.pragma('journal_mode = WAL');
  controlConn.exec('CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);');
  controlConn.exec('CREATE TABLE accounts (id INTEGER PRIMARY KEY);');
  controlConn.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run('0001_control.sql', Date.now());
  controlConn.pragma('wal_checkpoint(TRUNCATE)');
  controlConn.close();

  // 构造既有 tenant.sqlite（默认只应用 0000_init.sql，模拟旧版本库升级到新增 0001 的新版本）
  const tenantConn = new Database(tenantDbPath);
  tenantConn.pragma('journal_mode = WAL');
  tenantConn.exec('CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL);');
  tenantConn.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);');
  const appliedList = opts.appliedTenant ?? ['0000_init.sql'];
  for (const name of appliedList) {
    tenantConn.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(name, Date.now());
  }
  if (opts.extraUnknown) {
    tenantConn.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)').run(opts.extraUnknown, Date.now());
  }
  tenantConn.pragma('wal_checkpoint(TRUNCATE)');
  tenantConn.close();

  const vaultInfo: VaultInfo = {
    vaultId: VAULT_ID,
    vaultPath: vaultRoot,
    formatVersion: 1,
    schemaVersion: 1,
    masterKeyFingerprint: MASTER_FINGERPRINT,
    createdAt: now,
    isSyncFolder: false,
  };

  return {
    root,
    vaultRoot,
    shinianDir,
    backupsDir,
    attachmentsDir,
    vaultJsonPath,
    controlDbPath,
    tenantDbPath,
    migrationsRoot,
    tenantDir,
    controlDir,
    vaultInfo,
  };
}

test('openGuard 默认拒绝待应用迁移；显式 allowPendingMigrations=true 时仅放行合法有序前缀', () => {
  const fixture = makeUpgradeFixture('guard');
  const baseInput = {
    controlDbPath: fixture.controlDbPath,
    tenantDbPath: fixture.tenantDbPath,
    migrationsDir: fixture.tenantDir,
    controlMigrationsDir: fixture.controlDir,
    vaultJsonPath: fixture.vaultJsonPath,
    keyProviderFingerprint: MASTER_FINGERPRINT,
    expectedVaultId: VAULT_ID,
  };

  // 默认仍拒绝
  assert.throws(
    () => assertOpenableBeforeWrite(baseInput),
    (err: unknown) => err instanceof DatabaseOpenRejected && err.code === 'db_upgrade_not_supported',
  );

  // 显式授权后放行并标为 upgradeable
  const report = assertOpenableBeforeWrite({ ...baseInput, allowPendingMigrations: true });
  const tenantConclusion = report.databases.find((d) => d.label === 'tenant');
  assert.ok(tenantConclusion);
  assert.equal(tenantConclusion.state, 'upgradeable');
  assert.equal(tenantConclusion.appliedCount, 1);
  assert.equal(tenantConclusion.candidateCount, 2);
  assert.equal(report.fingerprintChecked, true);

  // 即使 allowPendingMigrations=true，主密钥指纹错配仍必须拒绝
  assert.throws(
    () =>
      assertOpenableBeforeWrite({
        ...baseInput,
        keyProviderFingerprint: WRONG_FINGERPRINT,
        allowPendingMigrations: true,
      }),
    (err: unknown) => err instanceof DatabaseOpenRejected && err.code === 'db_fingerprint_mismatch',
  );
});

test('中断的恢复在核心只读探测和桌面迁移前都被拒绝，不得发布升级快照', async () => {
  for (const prefix of ['restore-staging', 'attachments-restoring', 'attachments-previous']) {
    const fixture = makeUpgradeFixture('interrupted-' + prefix);
    const options = {
      controlDbPath: fixture.controlDbPath, tenantDbPath: fixture.tenantDbPath,
      migrationsDir: fixture.tenantDir, controlMigrationsDir: fixture.controlDir,
      vaultJsonPath: fixture.vaultJsonPath, keyProviderFingerprint: MASTER_FINGERPRINT,
      expectedVaultId: VAULT_ID, allowPendingMigrations: true,
    };
    fs.mkdirSync(path.join(fixture.shinianDir, '.restore-finished-123-0123456789ab'));
    assert.equal(assertOpenableBeforeWrite(options).databases.find(db => db.label === 'tenant')?.state, 'upgradeable');
    fs.mkdirSync(path.join(fixture.shinianDir, '.' + prefix + '-123-0123456789ab'));
    const before = fs.readdirSync(fixture.shinianDir, { recursive: true }).sort();
    assert.throws(() => assertOpenableBeforeWrite(options),
      (err: unknown) => err instanceof DatabaseOpenRejected && err.code === 'vault_restore_interrupted');
    const decision = await evaluateMigrationGate({
      vault: fixture.vaultInfo, writersConfirmedStopped: true,
      backupsDir: fixture.backupsDir, migrationsRoot: fixture.migrationsRoot,
    });
    assert.equal(decision.action, 'blocked');
    assert.equal(decision.snapshot.taken, false);
    assert.deepEqual(fs.readdirSync(fixture.shinianDir, { recursive: true }).sort(), before);
  }
});

test('即使 allowPendingMigrations=true，库里有未知迁移（旧软件开新库）依然必须拒绝', () => {
  const fixture = makeUpgradeFixture('unknown-mig', {
    appliedTenant: ['0000_init.sql', '0001_growth_diaries.sql'],
    extraUnknown: '0099_future.sql',
  });
  assert.throws(
    () =>
      assertOpenableBeforeWrite({
        controlDbPath: fixture.controlDbPath,
        tenantDbPath: fixture.tenantDbPath,
        migrationsDir: fixture.tenantDir,
        controlMigrationsDir: fixture.controlDir,
        vaultJsonPath: fixture.vaultJsonPath,
        keyProviderFingerprint: MASTER_FINGERPRINT,
        expectedVaultId: VAULT_ID,
        allowPendingMigrations: true,
      }),
    (err: unknown) => err instanceof DatabaseOpenRejected && err.code === 'db_migration_history_unknown',
  );
});

test('evaluateMigrationGate：0 字节 -wal 与 -shm 不误拦；非空 -wal 默认阻断、显式允许时纳入快照', async () => {
  const fixture = makeUpgradeFixture('wal');

  // 模拟只读探测留下的 0 字节 -wal 与 32KB -shm
  fs.writeFileSync(`${fixture.tenantDbPath}-wal`, Buffer.alloc(0));
  fs.writeFileSync(`${fixture.tenantDbPath}-shm`, Buffer.alloc(32768, 0));

  const okDecision = await evaluateMigrationGate({
    vault: fixture.vaultInfo,
    writersConfirmedStopped: true,
    backupsDir: fixture.backupsDir,
    migrationsRoot: fixture.migrationsRoot,
  });
  assert.equal(okDecision.action, 'proceed', okDecision.message);
  assert.equal(okDecision.snapshot.taken, true);
  assert.ok(okDecision.snapshot.snapshotPath);
  assert.equal(fs.existsSync(path.join(okDecision.snapshot.snapshotPath, 'tenant.sqlite')), true);
  assert.equal(fs.existsSync(path.join(okDecision.snapshot.snapshotPath, 'manifest.json')), true);

  // 写入非空 -wal（模拟异常断电未 checkpoint）
  fs.writeFileSync(`${fixture.tenantDbPath}-wal`, Buffer.from('non-empty-wal-frame'));

  const blockedDecision = await evaluateMigrationGate({
    vault: fixture.vaultInfo,
    writersConfirmedStopped: true,
    backupsDir: fixture.backupsDir,
    migrationsRoot: fixture.migrationsRoot,
  });
  assert.equal(blockedDecision.action, 'blocked');
  assert.equal(blockedDecision.code, 'snapshot_failed');

  const includedDecision = await evaluateMigrationGate({
    vault: fixture.vaultInfo,
    writersConfirmedStopped: true,
    backupsDir: fixture.backupsDir,
    migrationsRoot: fixture.migrationsRoot,
    includeNonEmptyWalInSnapshot: true,
  });
  assert.equal(includedDecision.action, 'proceed', includedDecision.message);
  assert.ok(includedDecision.snapshot.snapshotPath);
  assert.equal(fs.existsSync(path.join(includedDecision.snapshot.snapshotPath, 'tenant.sqlite-wal')), true);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(includedDecision.snapshot.snapshotPath, 'manifest.json'), 'utf8'),
  ) as { consistency: { writeAheadArtifactsPresent: boolean; writeAheadArtifactsIncluded: string[] } };
  assert.equal(manifest.consistency.writeAheadArtifactsPresent, true);
  assert.ok(manifest.consistency.writeAheadArtifactsIncluded.includes('tenant.sqlite-wal'));
});

test('端到端桌面增量升级：快照备份后执行新增迁移，下一次普通启动无需授权直接放行', async () => {
  const fixture = makeUpgradeFixture('e2e');
  const keyProvider = {
    getMasterKey: () => Buffer.from(MASTER_KEY),
    getMasterKeyFingerprint: () => MASTER_FINGERPRINT,
  };
  const dbOpts = {
    controlDbPath: fixture.controlDbPath,
    tenantDbPath: fixture.tenantDbPath,
    resourceDir: fixture.attachmentsDir,
    backupDir: fixture.backupsDir,
    migrationsDir: fixture.tenantDir,
    controlMigrationsDir: fixture.controlDir,
    vaultJsonPath: fixture.vaultJsonPath,
    keyProvider,
  };

  setRuntimeMode('desktop');
  try {
    // ① 普通启动先命中 db_upgrade_not_supported
    assert.throws(
      () => initDatabase(dbOpts),
      (err: unknown) => err instanceof DatabaseOpenRejected && err.code === 'db_upgrade_not_supported',
    );

    // ② 通过迁移门禁完成升级前快照
    const decision = await evaluateMigrationGate({
      vault: fixture.vaultInfo,
      writersConfirmedStopped: true,
      backupsDir: fixture.backupsDir,
      migrationsRoot: fixture.migrationsRoot,
      includeNonEmptyWalInSnapshot: true,
    });
    assert.equal(decision.action, 'proceed', decision.message);

    // ③ 携带 allowPendingMigrations=true 启动并完成增量迁移
    initDatabase({ ...dbOpts, allowPendingMigrations: true });
    const closeReport = closeAllDatabases();
    assert.equal(closeReport.dbClose, 'ok');

    // 验证新表已建出且迁移已登记
    const verifyConn = new Database(fixture.tenantDbPath, { readonly: true });
    const table = verifyConn
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'growth_diaries'")
      .get() as { name: string } | undefined;
    verifyConn.close();
    assert.equal(table?.name, 'growth_diaries');

    // ④ 下一次普通启动（不传 allowPendingMigrations）应一次放行
    initDatabase(dbOpts);
    const secondClose = closeAllDatabases();
    assert.equal(secondClose.dbClose, 'ok');
  } finally {
    try {
      closeAllDatabases();
    } catch {
      // ignore
    }
  }
});

test('desktop/main.ts 护栏：已彻底去除启动工作空间选择向导，并接入受控迁移门禁', () => {
  const mainSource = fs.readFileSync(path.resolve('desktop/main.ts'), 'utf8');
  assert.equal(mainSource.includes('runFirstRunFlow'), false, '不得残留 runFirstRunFlow 启动选择流程');
  assert.equal(mainSource.includes('还没有可用的工作空间'), false, '不得残留「还没有可用的工作空间」弹窗');
  assert.equal(mainSource.includes('所选目录不是拾念工作空间'), false, '不得残留「所选目录不是拾念工作空间」弹窗');
  assert.equal(mainSource.includes('evaluateMigrationGate'), true, '必须接入 evaluateMigrationGate 升级前快照门禁');
  assert.equal(mainSource.includes('allowPendingMigrations'), true, '必须向 Core 传递受控增量迁移授权');
});

for (const failure of ['zero', 'corrupt', 'manifest', 'full', 'late-wal'] as const) {
  const descriptions = {
    zero: '数据库写入无进展',
    corrupt: '数据库副本等长损坏',
    manifest: '快照清单重命名失败',
    full: '磁盘空间不足且无法写失败清单',
    'late-wal': '生成快照期间发现新日志',
  };
  test(`升级前${descriptions[failure]}时返回阻断决策、保留原库，不留下成功清单`, async (t) => {
    const fixture = makeUpgradeFixture('failure-' + failure);
    const before = fs.readFileSync(fixture.tenantDbPath);
    const write = fs.writeSync;
    const rename = fs.renameSync;
    let hits = 0;
    t.mock.method(fs, 'writeSync', (...args: unknown[]) => {
      const [fd, data, offset = 0, length] = args;
      if (failure !== 'manifest' && typeof fd === 'number' && Buffer.isBuffer(data) &&
          typeof offset === 'number' && length === before.length && data.subarray(offset, offset + length).equals(before)) {
        if (++hits > 1) throw new Error('写入无进展时不得无限重试');
        if (failure === 'zero') return 0;
        if (failure === 'full') throw Object.assign(new Error('磁盘已满'), { code: 'ENOSPC' });
        if (failure === 'late-wal') {
          fs.writeFileSync(fixture.tenantDbPath + '-wal', '新日志');
        } else {
          const wrong = Buffer.from(before);
          wrong[0] = 0;
          return write(fd, wrong, 0, wrong.length);
        }
      }
      return Reflect.apply(write, fs, args);
    });
    t.mock.method(fs, 'renameSync', (src: fs.PathLike, dest: fs.PathLike) => {
      const name = path.basename(String(dest));
      if ((failure === 'manifest' && name === 'manifest.json') ||
          (failure === 'full' && name === 'manifest.failed.json')) {
        hits++;
        throw Object.assign(new Error('模拟写入失败'), { code: 'ENOSPC' });
      }
      rename(src, dest);
    });
    const decision = await evaluateMigrationGate({
      vault: fixture.vaultInfo,
      writersConfirmedStopped: true,
      backupsDir: fixture.backupsDir,
      migrationsRoot: fixture.migrationsRoot,
    });
    assert.equal(hits, failure === 'full' ? 2 : 1);
    assert.equal(decision.action, 'blocked');
    assert.equal(decision.code, 'snapshot_failed');
    assert.equal(decision.snapshot.taken, false);
    assert.ok(decision.recoveryPath && fs.statSync(decision.recoveryPath).isDirectory());
    assert.equal(fs.existsSync(path.join(decision.recoveryPath, 'manifest.json')), false);
    assert.deepEqual(fs.readFileSync(fixture.tenantDbPath), before);
    if (failure === 'late-wal') assert.equal(fs.readFileSync(fixture.tenantDbPath + '-wal', 'utf8'), '新日志');
  });
}
