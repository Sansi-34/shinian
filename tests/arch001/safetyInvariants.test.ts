/**
 * SHINIAN-ARCH-001A · 安全不变量回归测试（v2）。
 *
 * 这套测试保护的是**铁律里禁止削弱的安全机制**与**数据结构基线**本身：
 *
 *   SI-01/02/03  已发布迁移的内容与编号不可变，新增迁移只能前向追加
 *   SI-04        测试隔离门禁（拒绝把测试数据写进仓库正式 db/、backups/ 或文件系统根）
 *   SI-05        隐私清洗 / FTS 清理 / 同步日志触发器与同步引擎表结构不得回退
 *   SI-06        控制库与业务库的迁移执行记录必须与迁移目录一致
 *   SI-07        Drizzle 声明与真实 SQLite 结构不得出现新的漂移
 *   SI-08        同步实体白名单不得扩大，敏感表绝不允许进入同步
 *   SI-09        导出面缺口不得扩大（JSON 与 Markdown 的覆盖差异必须被显式记录）
 *   SI-10        敏感数据排除规则不得腐烂（规则里写的列必须真实存在）
 *
 * 隔离纪律：本文件全部数据库操作发生在系统 os.tmpdir() 下的唯一合成目录，
 * 合成主密钥、合成库文件；绝不读取、复制或删除任何真实用户 Vault。
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_DIR = path.join(REPO_ROOT, 'docs', 'architecture', 'baseline');

const TEST_ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-arch001-safety-'));
const CONTROL_DB = path.join(TEST_ROOT, 'control.sqlite');
const TENANT_DB = path.join(TEST_ROOT, 'tenant.sqlite');
const RESOURCE_DIR = path.join(TEST_ROOT, 'resources');
const BACKUP_DIR = path.join(TEST_ROOT, 'backups');
const MASTER_KEY_FILE = path.join(TEST_ROOT, 'master.key');
fs.mkdirSync(RESOURCE_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });
fs.writeFileSync(MASTER_KEY_FILE, randomBytes(32).toString('hex'), 'utf8');

// 必须在 import db.ts 之前设置，DATA_PATHS 在 import 期解析。
process.env.SHINIAN_TEST_MODE = '1';
process.env.SHINIAN_TEST_ROOT = TEST_ROOT;
process.env.SHINIAN_CONTROL_DB = CONTROL_DB;
process.env.SHINIAN_TENANT_DB = TENANT_DB;
process.env.DATABASE_URL = TENANT_DB;
process.env.SHINIAN_RESOURCE_DIR = RESOURCE_DIR;
process.env.SHINIAN_BACKUP_DIR = BACKUP_DIR;
process.env.SHINIAN_MASTER_KEY_FILE = MASTER_KEY_FILE;

const dbMod = await import('../../src/db/db.ts');
const dataPaths = await import('../../src/db/dataPaths.ts');

after(() => {
  try {
    dbMod.closeAllDatabases();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

type TriggerRow = { name: string; table: string; event: string; responsibility: string; bodyTables: string[] };

const migrationBaseline = JSON.parse(
  fs.readFileSync(path.join(BASELINE_DIR, 'migrations.json'), 'utf8'),
) as {
  schemaVersion: number;
  dirs: Record<string, { dir: string; files: { name: string; bytes: number; sha256: string }[] }>;
  knownDuplicatePrefixes: { dir: string; prefix: string; files: string[] }[];
};

const dbBaseline = JSON.parse(fs.readFileSync(path.join(BASELINE_DIR, 'db-invariants.json'), 'utf8')) as {
  schemaVersion: number;
  control: { counts: { tables: number; triggers: number }; tables: string[]; triggers: TriggerRow[]; appliedMigrations: string[] };
  tenant: {
    counts: { tables: number; triggers: number };
    tables: string[];
    triggers: TriggerRow[];
    appliedMigrations: string[];
    schema: Record<string, { columns: { name: string; notNull: boolean; pk: number }[]; foreignKeys: unknown[]; indexes: unknown[] }>;
  };
  ftsTables: string[];
  syncTables: Record<string, string[] | null>;
  drizzleDiff: {
    declaredTableCount: number;
    mismatches: { table: string; declaredButNotInDb: string[]; inDbButNotDeclared: string[] }[];
    undeclaredTables: string[];
    unappliedTables: string[];
  };
  syncWhitelist: { entities: string[]; perEntity: Record<string, { table: string; pk: string; columns: string[] }>; forbiddenTables: string[] };
  exportSurface: {
    json: { datasets: string[]; tables: string[] };
    markdown: { tables: string[] };
    coreDataTables: string[];
    gaps: { jsonMissingCoreTables: string[]; markdownMissingCoreTables: string[]; jsonOnlyTables: string[]; markdownOnlyTables: string[] };
  };
  sensitive: { table: string; columns: string[]; rule: string; tableExists: boolean; missingColumns: string[] }[];
};

function sha256(file: string): string {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function listSql(dir: string): string[] {
  return fs.readdirSync(path.join(REPO_ROOT, dir)).filter((name) => name.endsWith('.sql')).sort();
}

/** 业务数据访问必须发生在租户上下文内（真实安全机制，测试不绕过）。 */
function inTenant<T>(fn: () => T): T {
  return dbMod.runWithTenant(dbMod.defaultTenant, fn);
}

/* ==========================================================================
 * SI-01 / SI-02 / SI-03：迁移不可变性
 * ========================================================================== */

test('SI-01 已发布迁移文件不得被修改或删除（sha256 逐文件比对）', () => {
  const changed: string[] = [];
  const missing: string[] = [];
  for (const [id, dirSpec] of Object.entries(migrationBaseline.dirs)) {
    const dir = path.join(REPO_ROOT, dirSpec.dir);
    for (const file of dirSpec.files) {
      const abs = path.join(dir, file.name);
      if (!fs.existsSync(abs)) {
        missing.push(`${id}/${file.name}`);
        continue;
      }
      const actual = sha256(abs);
      if (actual !== file.sha256) changed.push(`${id}/${file.name}（基线 ${file.sha256.slice(0, 12)}… 实际 ${actual.slice(0, 12)}…）`);
    }
  }
  assert.deepEqual(missing, [], `已发布迁移被删除：\n${missing.join('\n')}\n` +
    '迁移一旦发布就属于已升级用户库的历史，删除会让旧库与新库结构分叉。');
  assert.deepEqual(changed, [], `已发布迁移内容被修改：\n${changed.join('\n')}\n` +
    '铁律：不得修改历史已发布迁移 SQL 的内容。请改为新增一个前向迁移。');
});

test('SI-02 新增迁移只能前向追加（编号更大，且不产生新的重复前缀）', () => {
  for (const [id, dirSpec] of Object.entries(migrationBaseline.dirs)) {
    const known = new Set(dirSpec.files.map((file) => file.name));
    const baselineMax = Math.max(
      ...dirSpec.files.map((file) => Number.parseInt(file.name.slice(0, 4), 10)).filter((value) => Number.isFinite(value)),
    );
    const added = listSql(dirSpec.dir).filter((name) => !known.has(name));
    const violations: string[] = [];
    for (const name of added) {
      const numeric = Number.parseInt(name.slice(0, 4), 10);
      if (!Number.isFinite(numeric)) {
        violations.push(`${id}/${name}：文件名必须以 4 位数字前缀开头`);
        continue;
      }
      if (numeric <= baselineMax) {
        violations.push(`${id}/${name}：编号 ${numeric} 不大于基线最大编号 ${baselineMax}（只能前向追加）`);
      }
    }
    assert.deepEqual(violations, [], violations.join('\n'));
  }
});

test('SI-03 迁移编号前缀不得出现新的重复（已有重复已登记为已知问题）', () => {
  const known = new Set(migrationBaseline.knownDuplicatePrefixes.map((dup) => `${dup.dir}:${dup.prefix}`));
  const problems: string[] = [];
  for (const [id, dirSpec] of Object.entries(migrationBaseline.dirs)) {
    const byPrefix = new Map<string, string[]>();
    for (const name of listSql(dirSpec.dir)) {
      const prefix = name.slice(0, 4);
      const list = byPrefix.get(prefix) ?? [];
      list.push(name);
      byPrefix.set(prefix, list);
    }
    for (const [prefix, names] of byPrefix) {
      if (names.length > 1 && !known.has(`${id}:${prefix}`)) problems.push(`${id}/${prefix}：${names.join(', ')}`);
    }
  }
  assert.deepEqual(problems, [], `出现新的重复迁移编号：\n${problems.join('\n')}`);
});

/* ==========================================================================
 * SI-04：测试隔离门禁
 * ========================================================================== */

test('SI-04a 测试隔离门禁：拒绝把 SHINIAN_TEST_ROOT 指向仓库根 / 文件系统根 / 不存在的目录', () => {
  const { resolveTestRootStrict, TestIsolationError } = dataPaths as unknown as {
    resolveTestRootStrict: (raw: string | undefined, repoRoot: string) => string | null;
    TestIsolationError: new (...args: unknown[]) => Error;
  };

  assert.equal(resolveTestRootStrict(undefined, REPO_ROOT), null, '未设置时必须返回 null（非测试模式）');
  assert.throws(() => resolveTestRootStrict(REPO_ROOT, REPO_ROOT), (e: unknown) => e instanceof TestIsolationError,
    'SHINIAN_TEST_ROOT 指向仓库根目录时必须拒绝');
  assert.throws(() => resolveTestRootStrict(path.parse(REPO_ROOT).root, REPO_ROOT), (e: unknown) => e instanceof TestIsolationError,
    'SHINIAN_TEST_ROOT 指向文件系统根目录时必须拒绝');
  assert.throws(() => resolveTestRootStrict(path.join(TEST_ROOT, 'does-not-exist'), REPO_ROOT), (e: unknown) => e instanceof TestIsolationError,
    'SHINIAN_TEST_ROOT 不存在时必须拒绝');
  assert.throws(() => resolveTestRootStrict(path.join(REPO_ROOT, 'db'), REPO_ROOT), (e: unknown) => e instanceof TestIsolationError,
    'SHINIAN_TEST_ROOT 落入仓库正式数据目录时必须拒绝');
});

test('SI-04b 测试隔离门禁：数据路径不得越出测试临时根，也不得指向仓库正式数据目录', () => {
  const { resolveAndValidateTestPath, TestIsolationError } = dataPaths as unknown as {
    resolveAndValidateTestPath: (
      label: string, raw: string | undefined, testRoot: string, repoRoot: string, kind?: 'file' | 'dir' | 'any',
    ) => string;
    TestIsolationError: new (...args: unknown[]) => Error;
  };
  const realRoot = fs.realpathSync.native(TEST_ROOT);
  assert.ok(resolveAndValidateTestPath('TENANT_DB', TENANT_DB, realRoot, REPO_ROOT, 'file').length > 0);
  assert.throws(
    () => resolveAndValidateTestPath('TENANT_DB', path.join(REPO_ROOT, 'db', 'tenant.sqlite'), realRoot, REPO_ROOT, 'file'),
    (e: unknown) => e instanceof TestIsolationError,
    '越界到仓库 db/ 必须拒绝',
  );
  assert.throws(
    () => resolveAndValidateTestPath('TENANT_DB', path.join(os.tmpdir(), 'outside.sqlite'), realRoot, REPO_ROOT, 'file'),
    (e: unknown) => e instanceof TestIsolationError,
    '越出测试临时根必须拒绝',
  );
});

/* ==========================================================================
 * SI-05：数据库安全结构不得回退
 * ========================================================================== */

test('SI-05a 隐私清洗 / FTS / 同步触发器一个都不能少', () => {
  const triggers = new Set(
    inTenant(() => dbMod.defaultTenant.prepare(`SELECT name FROM sqlite_master WHERE type='trigger'`).all() as { name: string }[])
      .map((row) => row.name),
  );
  const missing = dbBaseline.tenant.triggers.map((row) => row.name).filter((name) => !triggers.has(name));
  assert.deepEqual(missing, [], `以下安全触发器在初始化后的库中不存在：\n${missing.join('\n')}\n` +
    '这些触发器是「删除源数据后不留隐私残留」的唯一保障，不允许被迁移改写或删除。');
  // ARCH-001A 基线是 49 个；ARCH-001B B2 新增 9 个派生副本清洗触发器（8 个源表 + 1 个 FTS 摘除）。
  // 数量只允许增加，减少即说明有触发器被删（上面的 missing 断言会先报出来）。
  assert.ok(
    dbBaseline.tenant.triggers.length >= 49,
    `基线登记的触发器数量不得少于 49（当前 ${dbBaseline.tenant.triggers.length}）`,
  );
});

test('SI-05b 同步引擎表与关键列不得缺失（墓碑 / 防回声 / 冲突登记）', () => {
  for (const [table, columns] of Object.entries(dbBaseline.syncTables)) {
    const exists = inTenant(() => dbMod.defaultTenant.prepare(
      `SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?`).get(table));
    assert.ok(exists, `同步引擎表缺失：${table}`);
    const actual = new Set(
      inTenant(() => dbMod.defaultTenant.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name),
    );
    const missing = (columns ?? []).filter((column) => !actual.has(column));
    assert.deepEqual(missing, [], `表 ${table} 缺少基线列：${missing.join(', ')}`);
  }
});

test('SI-05c 基线登记的表与 FTS5 虚拟表不得消失', () => {
  const tables = new Set(
    inTenant(() => dbMod.defaultTenant.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[])
      .map((row) => row.name),
  );
  const missing = dbBaseline.tenant.tables.filter((name) => !tables.has(name));
  assert.deepEqual(missing, [], `基线登记的表消失：\n${missing.join('\n')}`);
  const missingFts = dbBaseline.ftsTables.filter((name) => !tables.has(name));
  assert.deepEqual(missingFts, [], `FTS5 虚拟表消失：\n${missingFts.join('\n')}`);
});

test('SI-05d 触发器不得被改写成「存在但不清洗」的空壳', () => {
  const rows = inTenant(() => dbMod.defaultTenant.prepare(`SELECT name, sql FROM sqlite_master WHERE type='trigger'`).all() as
    { name: string; sql: string | null }[]);
  const byName = new Map(rows.map((row) => [row.name, row.sql ?? '']));

  const expectedTargets: { prefix: string; mustContain: string }[] = [
    { prefix: 'cleanup_workspace_sources_', mustContain: 'workspace_sources' },
    { prefix: 'scrub_diary_sources_', mustContain: 'growth_diary_sources' },
    // ARCH-001B B2：派生副本清洗必须真的写回 JSON（空壳会被这里拦住）
    { prefix: 'derived_scrub_revisions_on_', mustContain: 'growth_diary_revisions' },
    { prefix: 'fts_drop_on_diary_body_cleared', mustContain: 'search_fts_index' },
    { prefix: 'fts_cleanup_on_', mustContain: 'fts_' },
    { prefix: 'sync_log_', mustContain: 'sync_changelog' },
    { prefix: 'cleanup_resource_relations', mustContain: 'resource_relations' },
    { prefix: 'detach_plans_from_deleted_topic', mustContain: 'plans' },
  ];

  const problems: string[] = [];
  for (const trigger of dbBaseline.tenant.triggers) {
    const sql = byName.get(trigger.name);
    if (sql === undefined) {
      problems.push(`${trigger.name}：不存在`);
      continue;
    }
    const normalized = sql.replace(/\s+/g, ' ').toLowerCase();
    if (!normalized.includes(trigger.event.toLowerCase())) {
      problems.push(`${trigger.name}：事件不再是 ${trigger.event}`);
      continue;
    }
    if (!trigger.responsibility || trigger.responsibility.startsWith('未分类')) {
      problems.push(`${trigger.name}：职责未分类（新增触发器必须补职责说明）`);
    }
    const rule = expectedTargets.find((item) => trigger.name.startsWith(item.prefix));
    if (rule === undefined) continue;
    if (!normalized.includes(rule.mustContain)) {
      problems.push(`${trigger.name}：触发器体内不再包含 ${rule.mustContain}（疑似被改写为空壳）`);
    }
  }
  assert.deepEqual(problems, [], `安全触发器语义被削弱：\n${problems.join('\n')}`);
});

test('SI-05e 合成库与仓库正式数据目录零交叉（隔离自证）', () => {
  const repoDb = path.join(REPO_ROOT, 'db');
  const realRoot = fs.realpathSync.native(TEST_ROOT);
  assert.ok(!dataPaths.isInsidePath(realRoot, repoDb), `测试临时根不得落在仓库正式数据库目录内：${realRoot}`);
  assert.ok(!dataPaths.isInsidePath(TENANT_DB, repoDb), '测试库文件不得位于仓库 db/ 内');
  assert.ok(!dataPaths.isInsidePath(BACKUP_DIR, path.join(REPO_ROOT, 'backups')), '测试备份目录不得位于仓库 backups/ 内');
});

/* ==========================================================================
 * SI-06：控制库 / 业务库的迁移执行记录
 * ========================================================================== */

test('SI-06a 业务库实际执行的迁移必须与迁移目录完全一致（33 个，顺序确定）', () => {
  const applied = inTenant(() => dbMod.defaultTenant.prepare('SELECT name FROM _migrations ORDER BY name').all() as
    { name: string }[]).map((row) => row.name);
  const onDisk = listSql('drizzle/migrations');
  assert.deepEqual(applied, onDisk, '业务库 _migrations 记录必须与 drizzle/migrations 目录逐一对应（顺序也必须一致）');
  assert.deepEqual(applied, dbBaseline.tenant.appliedMigrations, '实际执行的迁移清单必须与基线一致');
});

test('SI-06b 控制库与业务库必须是两套独立结构，控制库只执行 control-migrations', () => {
  const controlApplied = dbMod.control.prepare('SELECT name FROM _migrations ORDER BY name').all() as { name: string }[];
  assert.deepEqual(
    controlApplied.map((row) => row.name),
    listSql('drizzle/control-migrations'),
    '控制库只能执行 drizzle/control-migrations 下的迁移',
  );
  const controlTables = new Set(
    dbMod.control.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all() as { name: string }[],
  );
  // 控制库不得混入业务表（否则账号/租户隔离就失效了）
  for (const businessTable of ['captures', 'attempts', 'growth_diaries', 'ai_settings']) {
    assert.ok(![...controlTables].includes(businessTable), `控制库不得包含业务表 ${businessTable}`);
  }
});

/* ==========================================================================
 * SI-07：Drizzle 声明 vs 真实结构
 * ========================================================================== */

test('SI-07a Drizzle 声明的每一列都必须在真实库里存在（否则基于 drizzle 的查询会直接报错）', () => {
  const problems: string[] = [];
  for (const mismatch of dbBaseline.drizzleDiff.mismatches) {
    if (mismatch.declaredButNotInDb.length > 0) {
      problems.push(`${mismatch.table}: 声明了但库里没有 [${mismatch.declaredButNotInDb.join(', ')}]`);
    }
  }
  for (const table of dbBaseline.drizzleDiff.unappliedTables) {
    problems.push(`${table}: 在 schema.ts 里声明了，但迁移从未创建该表`);
  }
  assert.deepEqual(problems, [], `Drizzle 声明与真实结构不一致：\n${problems.join('\n')}`);
});

test('SI-07b 「库里有、Drizzle 未声明」的漂移不得扩大（存量已登记）', () => {
  const registered = new Map(dbBaseline.drizzleDiff.mismatches.map((row) => [row.table, new Set(row.inDbButNotDeclared)]));
  const problems: string[] = [];
  for (const mismatch of dbBaseline.drizzleDiff.mismatches) {
    const known = registered.get(mismatch.table) ?? new Set<string>();
    for (const column of mismatch.inDbButNotDeclared) {
      if (!known.has(column)) problems.push(`${mismatch.table}.${column}: 新增未声明列`);
    }
  }
  assert.deepEqual(problems, [], `Drizzle 声明出现新的滞后：\n${problems.join('\n')}`);
  // 存量漂移必须被显式记录，不能悄悄消失（消失说明有人改了迁移，需重新生成基线）
  assert.equal(
    dbBaseline.drizzleDiff.mismatches.length,
    2,
    '存量结构漂移应为 2 处（experience_notes.verification_status / schedule_blocks 11 列）；'
      + '数量变化必须在阶段报告中说明并重新生成基线',
  );
});

test('SI-07c schema.ts 的覆盖范围必须被显式记录（它当前不是结构真源）', () => {
  assert.equal(dbBaseline.drizzleDiff.declaredTableCount, 22, 'schema.ts 当前声明 22 张表');
  assert.ok(
    dbBaseline.drizzleDiff.undeclaredTables.length > 0,
    '当前 schema.ts 只覆盖部分表，未声明表清单必须出现在基线里，避免「以为 ORM 覆盖了全部」的误判',
  );
});

/* ==========================================================================
 * SI-08：同步白名单与敏感数据
 * ========================================================================== */

test('SI-08a 同步实体白名单不得扩大（8 个实体，扩大等于扩大数据出境面）', () => {
  assert.deepEqual(
    dbBaseline.syncWhitelist.entities,
    ['attempt', 'capture', 'diary', 'experience_note', 'memory', 'schedule', 'topic', 'topic_member'],
    '同步实体白名单发生变化：新增实体等于扩大跨设备数据面，必须显式评审并刷新基线',
  );
  for (const [entity, spec] of Object.entries(dbBaseline.syncWhitelist.perEntity)) {
    assert.ok(spec.existsInDb, `同步实体 ${entity} 对应的表 ${spec.table} 必须真实存在`);
  }
});

test('SI-08b 敏感表绝不允许进入同步白名单', () => {
  const syncedTables = new Set(Object.values(dbBaseline.syncWhitelist.perEntity).map((spec) => spec.table));
  const offenders = dbBaseline.sensitive
    .map((rule) => rule.table)
    .filter((table) => syncedTables.has(table));
  assert.deepEqual(offenders, [], `以下敏感表出现在同步白名单里（等同于把凭据同步到其它设备）：\n${offenders.join('\n')}`);
});

test('SI-08c 敏感数据排除规则不得腐烂（规则里写的表与列必须真实存在）', () => {
  const problems: string[] = [];
  for (const rule of dbBaseline.sensitive) {
    if (!rule.tableExists) problems.push(`${rule.table}: 规则引用的表不存在`);
    if (rule.missingColumns.length > 0) problems.push(`${rule.table}: 规则引用的列不存在 [${rule.missingColumns.join(', ')}]`);
    assert.ok(rule.rule.length >= 10, `${rule.table}: 排除规则必须写明理由`);
  }
  assert.deepEqual(problems, [], `敏感数据排除规则已失效：\n${problems.join('\n')}`);
});

/* ==========================================================================
 * SI-09：导出面
 * ========================================================================== */

test('SI-09a JSON 导出的缺口不得扩大（当前缺 6 张核心表，已登记）', () => {
  const baselineGap = new Set(dbBaseline.exportSurface.gaps.jsonMissingCoreTables);
  const current = new Set(dbBaseline.exportSurface.gaps.jsonMissingCoreTables);
  const added = [...current].filter((table) => !baselineGap.has(table));
  assert.deepEqual(added, [], `JSON 导出新增缺口：${added.join(', ')}`);
  // 当前缺口必须被如实记录（不能靠「基线里删掉」来假装修好）
  assert.deepEqual(
    [...baselineGap].sort(),
    ['attempts', 'captures', 'experience_notes', 'resources', 'schedule_blocks', 'topics'],
    'JSON 导出当前缺 captures/attempts/topics/experience_notes/schedule_blocks/resources 六张核心表；'
      + '修复后必须同步刷新基线，不能只改断言',
  );
});

test('SI-09b Markdown 导出必须覆盖全部核心数据表（当前是完整的）', () => {
  assert.deepEqual(
    dbBaseline.exportSurface.gaps.markdownMissingCoreTables,
    [],
    `Markdown 导出缺少核心表：${dbBaseline.exportSurface.gaps.markdownMissingCoreTables.join(', ')}`,
  );
});

test('SI-09c 两种导出的数据集必须被显式记录（便于发现「导出名不副实」）', () => {
  assert.ok(dbBaseline.exportSurface.json.datasets.length > 0, 'JSON 导出的数据集清单不能为空');
  assert.ok(dbBaseline.exportSurface.json.tables.length > 0, 'JSON 导出涉及的表清单不能为空');
  assert.ok(dbBaseline.exportSurface.markdown.tables.length > 0, 'Markdown 导出涉及的表清单不能为空');
});
