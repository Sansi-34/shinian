import { attemptRow, captureRow, closeHarness, exec, insertDirect, rows, runInTenant, scheduleRow, tenant, testRoot, topicRow } from '../_harness.ts';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const { closeAllDatabases, initDatabase } = await import('../../../src/db/db.ts');
const source = fileURLToPath(new URL('../../../drizzle/migrations/', import.meta.url));
const upgrade = '0034_attempt_plan_reference.sql';
const old = fs.readdirSync(source).filter((name) => name.endsWith('.sql') && name < '0034').sort();
const states = ['todo', 'in_progress', 'done', 'interrupted', 'cancelled'];
after(closeHarness);

function fixture(tag: string) {
  closeAllDatabases();
  const migrationsDir = path.join(testRoot, tag);
  fs.mkdirSync(migrationsDir);
  for (const file of old) fs.copyFileSync(path.join(source, file), path.join(migrationsDir, file));
  const options = { migrationsDir, tenantDbPath: path.join(testRoot, tag + '.sqlite') };
  initDatabase(options);
  assert.equal(rows('SELECT * FROM _migrations').length, 35);
  insertDirect('captures', captureRow('parent'));
  insertDirect('captures', captureRow('deleted'));
  insertDirect('attempts', attemptRow('cascade', { capture_id: 'deleted' }));
  exec("DELETE FROM captures WHERE id = 'deleted'");
  assert.equal(rows("SELECT * FROM attempts WHERE id = 'cascade'").length, 0);
  insertDirect('topics', topicRow('t'));
  exec("INSERT INTO plans (id, revision, status, created_at, updated_at) VALUES ('local', 1, 'active', 1, 1)");
  exec("INSERT INTO plan_versions VALUES ('local',1,'{}','active',NULL,1)");
  for (const [i, state] of states.entries()) {
    insertDirect('attempts', attemptRow('a' + i, {
      state, capture_id: i ? 'parent' : null, topic_id: 't', result_text: '多行\n汉字 🌱 ' + i,
      plan_id: i === 1 ? 'local' : null, plan_revision: i === 1 ? 1 : null, plan_step_id: i === 1 ? 'step' : null,
      schedule_id: 'sch', source_attempt_id: 'cascade', source_research_id: 'ref', source_research_experiment_index: i,
      evidence_json: '[]', research_suggested_json: '{}', research_source_ids_json: '[]',
      source_review_id: 'review', source_experience_index: i, source_attempt_revision: 8,
      estimated_minutes: 15, action_description: '', problems: '问题', open_questions: '?', follow_up: '继续',
      observed_at: 2, outcome: 'partial', source_url: 'https://example.invalid/',
    }));
  }
  insertDirect('schedule_blocks', scheduleRow('sch', { attempt_id: 'a2' }));
  exec("UPDATE topics SET next_attempt_id='a2' WHERE id='t'");
  // 模拟历史导入留下的悬空复合引用。仅合成旧库的造数阶段关外键，正常迁移仍走生产执行器。
  tenant.pragma('foreign_keys = OFF');
  try {
    exec("UPDATE attempts SET plan_id='remote', plan_revision=3, plan_step_id='remote-step' WHERE id='a3'");
  } finally {
    tenant.pragma('foreign_keys = ON');
  }
  assert.deepEqual(rows('PRAGMA foreign_key_check').map((r) => r.parent), ['plan_versions']);
  return options;
}

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

function snapshot() {
  const columns = rows('PRAGMA table_info(attempts)').map((col) => String(col.name));
  const columnHashes = Object.fromEntries(['rowid', ...columns].map((col) => [
    col, digest(rows(`SELECT id, typeof("${col}") AS storage, hex("${col}") AS bytes FROM attempts ORDER BY id`)),
  ]));
  const objects = rows(`SELECT type, name, replace(sql, char(13)||char(10),char(10)) AS sql FROM sqlite_master
    WHERE (tbl_name = 'attempts' AND type IN ('index', 'trigger'))
       OR (type = 'view' AND name IN ('workspace_knowledge_relations', 'workspace_node_topics'))
    ORDER BY type, name`);
  const views = Object.fromEntries(objects.filter((row) => row.type === 'view').map(({ name }) =>
    [String(name), rows(`SELECT * FROM ${name} ORDER BY 1,2`)]));
  return {
    rows: rows('SELECT * FROM attempts ORDER BY id').length, columnHashes, hash: digest(columnHashes),
    columns: rows('PRAGMA table_info(attempts)'), objects, views,
    triggerOrder: rows("SELECT name FROM sqlite_schema WHERE tbl_name='attempts' AND type='trigger' ORDER BY rowid"),
    schedule: rows('SELECT * FROM schedule_blocks'), topics: rows('SELECT * FROM topics'),
    changes: rows('SELECT * FROM sync_changelog ORDER BY seq'),
  };
}

test('0034 populated 0033 → current preserves every column, FK children, indexes, triggers and both views', () => {
  const options = fixture('upgrade');
  const before = snapshot();
  assert.equal(before.rows, 5);
  assert.equal(before.objects.filter((r) => r.type === 'trigger').length, 7);
  assert.equal(before.objects.filter((r) => r.type === 'index').length, 8);
  assert.equal(Object.keys(before.views).length, 2);
  for (const data of Object.values(before.views)) assert.ok(data.length > 0);
  closeAllDatabases();
  initDatabase({ ...options, migrationsDir: source });
  const after = snapshot();
  assert.deepEqual(after, before);
  assert.deepEqual(rows('PRAGMA foreign_key_check'), []);
  assert.equal(tenant.pragma('foreign_keys', { simple: true }), 1);
  assert.deepEqual(rows('PRAGMA integrity_check'), [{ integrity_check: 'ok' }]);
  assert.deepEqual(rows('PRAGMA foreign_key_list(attempts)').map((r) => [r.table, r.on_delete]).sort(),
    [['captures', 'CASCADE'], ['topics', 'SET NULL']]);
  assert.equal(rows('SELECT * FROM _migrations WHERE name=?', upgrade).length, 1);
  console.log('[0034-schema]', JSON.stringify(rows(`SELECT
    (SELECT count(*) FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%') AS tables,
    (SELECT count(*) FROM sqlite_schema WHERE type='trigger') AS mainTriggers,
    (SELECT count(*) FROM sqlite_temp_schema WHERE type='trigger') AS tempTriggers,
    (SELECT count(*) FROM sqlite_temp_schema WHERE type='trigger' AND tbl_name='attempts') AS tempAttemptTriggers,
    (SELECT count(*) FROM _migrations) AS applied`)[0]));
  console.log('[0034]', JSON.stringify([before, after].map((s) => ({
    rows: s.rows, columns: s.columns.length, sha256: s.hash, triggers: s.objects.filter((r) => r.type === 'trigger').length,
    indexes: s.objects.filter((r) => r.type === 'index').length,
    views: Object.fromEntries(Object.entries(s.views).map(([k, v]) => [k, v.length])),
  }))));
  exec("DELETE FROM captures WHERE id='parent'");
  assert.equal(rows("SELECT * FROM attempts WHERE capture_id='parent'").length, 0);
  assert.equal(rows('SELECT * FROM schedule_blocks').length, 0);
  assert.equal(rows('SELECT next_attempt_id FROM topics')[0].next_attempt_id, null);
  assert.deepEqual(rows('PRAGMA foreign_key_check'), []);
});

test('0034 unrelated orphan blocks commit even after table and triggers have been rebuilt', () => {
  const options = fixture('unrelated-fk');
  tenant.pragma('foreign_keys = OFF');
  try {
    exec("UPDATE attempts SET capture_id = 'deleted' WHERE id = 'a0'");
  } finally {
    tenant.pragma('foreign_keys = ON');
  }
  const before = snapshot();
  closeAllDatabases();
  assert.throws(() => initDatabase({ ...options, migrationsDir: source }), /Foreign key check failed after 0034/);
  initDatabase(options);
  assert.deepEqual(snapshot(), before);
  assert.equal(rows('SELECT * FROM _migrations').length, 35);
  assert.equal(tenant.pragma('foreign_keys', { simple: true }), 1);
  assert.deepEqual(rows('PRAGMA foreign_key_check').map((r) => r.parent).sort(), ['captures', 'plan_versions']);
});

test('0035 初次投影补齐老库未记入日志的真实来源，清理遗留孤儿索引', async () => {
  const { getFtsIndexStats, rebuildFtsIndex, refreshChangedFtsDocuments, checkFtsConsistency } =
    await import('../../../src/db/ftsIndex.ts');
  const options = fixture('old-fts');
  runInTenant(rebuildFtsIndex);
  exec('UPDATE sync_apply_guard SET active=1');
  insertDirect('captures', captureRow('unlogged', { raw_text: 'unloggedsource' }));
  exec("UPDATE captures SET raw_text='lateupdate' WHERE id='parent'");
  exec('UPDATE sync_apply_guard SET active=0');
  exec(`INSERT INTO search_fts_index(doc_key, entity_type, entity_id, title_tokens, body_tokens)
        VALUES ('capture:stale', 'capture', 'stale', 'oldtitle', 'orphaned')`);
  const log = rows('SELECT * FROM sync_changelog ORDER BY seq');
  assert.equal(runInTenant(checkFtsConsistency).ok, false);
  closeAllDatabases();
  initDatabase({ ...options, migrationsDir: source });
  assert.equal(runInTenant(getFtsIndexStats).maintenance?.status, 'pending');
  assert.ok(runInTenant(refreshChangedFtsDocuments) > 0);
  assert.deepEqual(rows('SELECT * FROM sync_changelog ORDER BY seq'), log);
  assert.equal(runInTenant(checkFtsConsistency).ok, true);
  assert.deepEqual(rows("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'orphaned'"), []);
  assert.deepEqual(rows("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'unloggedsource OR lateupdate' ORDER BY 1"),
    [{ doc_key: 'capture:parent' }, { doc_key: 'capture:unlogged' }]);
  assert.equal(runInTenant(refreshChangedFtsDocuments), 0);
});

test('0034 preserves noncanonical historical text verbatim but prohibits new invalid values', () => {
  const options = fixture('legacy');
  insertDirect('attempts', attemptRow('legacy', { state: 'doing' }));
  const before = snapshot();
  closeAllDatabases();
  initDatabase({ ...options, migrationsDir: source });
  assert.deepEqual(snapshot(), before);
  assert.throws(() => exec("UPDATE attempts SET state='todo' WHERE id='legacy'"), /attempt_state/);
});

test('0034 crash after DROP rolls back data, schema, changelog and migration marker, then retries', () => {
  const options = fixture('rollback');
  const before = snapshot();
  const sql = fs.readFileSync(path.join(source, upgrade), 'utf8');
  const broken = sql.replace(/DROP TABLE attempts;/i, '$&\nSELECT * FROM injected_migration_failure;');
  assert.notEqual(broken, sql);
  closeAllDatabases();
  const target = path.join(options.migrationsDir, upgrade);
  fs.writeFileSync(target, broken);
  assert.throws(() => initDatabase(options), /injected_migration_failure/);
  fs.unlinkSync(target);
  initDatabase(options);
  assert.deepEqual(snapshot(), before);
  assert.equal(rows('SELECT * FROM _migrations').length, 35);
  assert.deepEqual(rows('PRAGMA foreign_key_check').map((r) => r.parent), ['plan_versions']);
  closeAllDatabases();
  fs.writeFileSync(target, sql);
  initDatabase(options);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(rows('PRAGMA foreign_key_check'), []);
});
