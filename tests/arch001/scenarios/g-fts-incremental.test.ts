import { NOW, attemptRow, captureRow, closeHarness, diaryRow, exec, insertDirect, rows, runInTenant, testRoot, topicRow } from '../_harness.ts';
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

const { applyClientPush } = await import('../../../src/server/syncEngineService.ts');
const fts = await import('../../../src/server/ftsSearchService.ts');
const { closeAllDatabases, initDatabase } = await import('../../../src/db/db.ts');
type Change = Parameters<typeof applyClientPush>[0][number];
let tenantDbPath: string;
let sequence = 0;
beforeEach(() => {
  closeAllDatabases();
  tenantDbPath = path.join(testRoot, `fts-${++sequence}.sqlite`);
  initDatabase({ tenantDbPath });
});
after(closeHarness);

function push(...changes: Change[]) {
  const result = runInTenant(() => applyClientPush(changes));
  assert.deepEqual(result.rejected, []);
  return result;
}

function up(entityType: Change['entityType'], data: Record<string, unknown>): Change {
  return { entityType, entityId: String(data.id ?? data.capture_id), data, op: 'upsert' };
}

function snapshot() {
  return {
    index: rows('SELECT doc_key, entity_type, entity_id, title_tokens, body_tokens FROM search_fts_index ORDER BY doc_key'),
    meta: rows('SELECT doc_key, entity_type, entity_id, source_updated_at, source_revision FROM search_fts_docs ORDER BY doc_key'),
    hits: rows("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'penguin OR 篇章 OR sensitiveexcerpt' ORDER BY doc_key"),
  };
}

// 比较真实 FTS 内容和来源元数据。全量重建只在保存点内运行，每轮都恢复增量状态，避免掩盖累积误差。
function compareWithRebuild(step: string) {
  const incremental = snapshot();
  exec('SAVEPOINT reference_index');
  try {
    runInTenant(() => fts.rebuildFtsIndex());
    assert.deepEqual(incremental, snapshot(), step);
  } finally {
    exec('ROLLBACK TO reference_index');
    exec('RELEASE reference_index');
  }
}

test('FTS 增量只更新受影响键，同一版本的文本变化也必须重新分词', () => {
  push(up('capture', captureRow('sentinel')), up('capture', captureRow('other')));
  exec("UPDATE search_fts_docs SET indexed_at = 42 WHERE doc_key = 'capture:sentinel'");
  push(up('capture', captureRow('other', { raw_text: '全新的正文 penguin' })));
  assert.equal(rows("SELECT indexed_at FROM search_fts_docs WHERE doc_key='capture:sentinel'")[0]?.indexed_at, 42);
  compareWithRebuild('same revision');
});

test('变更主键时 changelog 只登记新 ID，本机还应淘汰旧键', () => {
  push(up('capture', captureRow('original-key')));
  const seq = rows('SELECT MAX(seq) AS seq FROM sync_changelog')[0].seq;
  exec("UPDATE captures SET id='replacement-key' WHERE id='original-key'");
  assert.deepEqual(rows('SELECT entity_id FROM sync_changelog WHERE seq>?', seq), [{ entity_id: 'replacement-key' }]);
  runInTenant(() => fts.refreshChangedFtsDocuments());
  assert.equal(rows("SELECT 1 FROM search_fts_index WHERE doc_key='capture:original-key'").length, 0);
  compareWithRebuild('changed identity');
});

test('FTS 即使 applied=0，同日日记的冲突副本也必须立即入索引', () => {
  push(up('diary', diaryRow('local-diary')));
  const result = push(up('diary', diaryRow('other-diary', { user_reflection: 'reflectioncopy' })));
  assert.equal(result.applied, 0);
  assert.equal(result.conflicts.length, 1);
  const copy = rows("SELECT conflict_copy_id FROM sync_conflicts WHERE entity_id='other-diary'")[0]?.conflict_copy_id;
  assert.match(String(copy), /^cap-diary-conflict-/);
  assert.equal(rows("SELECT * FROM search_fts_index WHERE doc_key=? AND search_fts_index MATCH 'reflectioncopy'", 'capture:' + copy).length, 1);
  compareWithRebuild('business key conflict');
});

test('FTS 不索引未确认的 AI 正文或标题，反思和确认后的正文仍可检索', () => {
  for (const [id, day, reflection] of [['pure', '01', ''], ['mixed', '02', 'handwrittenreflection']]) {
    insertDirect('growth_diaries', diaryRow(id, {
      period_key: '2026-11-' + day, origin: 'ai_draft', status: 'draft_generated', confirmed_at: null,
      body_markdown: 'privatedraftword', user_reflection: reflection,
    }));
  }
  const search = (term: string) => runInTenant(() => fts.runFullTextSearch(term, { types: ['diary'] }));
  for (const phase of ['incremental', 'rebuild']) {
    if (phase === 'rebuild') runInTenant(() => fts.rebuildFtsIndex());
    assert.equal(search('privatedraftword').totalHits, 0, phase);
    assert.deepEqual(rows("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'privatedraftword'"), []);
    assert.deepEqual(rows("SELECT doc_key FROM search_fts_docs WHERE entity_type='diary'"), [{ doc_key: 'diary:mixed' }]);
    assert.equal(search('handwrittenreflection').diaries[0]?.matchField, 'diary.reflection');
    // 通过周期标题命中时也不能把正文回填进摘要。
    const byDate = search('2026');
    assert.equal(byDate.diaries.length, 1);
    assert.match(byDate.diaries[0].snippet, /handwrittenreflection/);
    assert.doesNotMatch(JSON.stringify(byDate), /privatedraftword/);
    assert.equal(runInTenant(() => fts.checkFtsConsistency()).ok, true);
  }
  exec("UPDATE growth_diaries SET status='user_confirmed', origin='ai_assisted_edited', confirmed_at=? WHERE id='pure'", NOW);
  assert.deepEqual(search('privatedraftword').diaries.map(d => d.id), ['pure']);
  exec("UPDATE growth_diaries SET status='dismissed' WHERE id='pure'");
  assert.equal(search('privatedraftword').totalHits, 0);
});

test('FTS 打开已追平的旧库时撤下遗留 AI 草稿，重新索引手写反思，不改原文或同步日志', () => {
  for (const [id, day, reflection] of [['pure', '01', ''], ['mixed', '02', 'keptreflection']]) {
    insertDirect('growth_diaries', diaryRow(id, {
      period_key: '2026-11-' + day, origin: 'ai_draft', status: 'draft_generated', confirmed_at: null,
      body_markdown: 'legacydraftword', user_reflection: reflection,
    }));
    exec(`INSERT INTO search_fts_index(doc_key,entity_type,entity_id,title_tokens,body_tokens)
      VALUES (?, 'diary', ?, 'legacydraftword', 'legacydraftword')`, 'diary:' + id, id);
    exec(`INSERT INTO search_fts_docs(doc_key,entity_type,entity_id,source_updated_at,source_revision,indexed_at)
      VALUES (?, 'diary', ?, ?, 1, ?)`, 'diary:' + id, id, NOW, NOW);
  }
  exec('UPDATE search_fts_progress SET through_seq=(SELECT MAX(seq) FROM sync_changelog)');
  assert.equal(runInTenant(() => fts.getFtsIndexStats()).maintenance?.status, 'ok');
  const seq = rows('SELECT MAX(seq) AS seq FROM sync_changelog');
  closeAllDatabases();
  initDatabase({ tenantDbPath });
  assert.deepEqual(rows("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'legacydraftword'"), []);
  assert.deepEqual(rows("SELECT doc_key FROM search_fts_docs WHERE doc_key='diary:pure'"), []);
  runInTenant(() => fts.refreshChangedFtsDocuments());
  assert.deepEqual(rows("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'keptreflection'"), [{ doc_key: 'diary:mixed' }]);
  assert.equal(runInTenant(() => fts.checkFtsConsistency()).ok, true);
  assert.equal(rows("SELECT id FROM growth_diaries WHERE body_markdown='legacydraftword'").length, 2);
  assert.deepEqual(rows('SELECT MAX(seq) AS seq FROM sync_changelog'), seq);
});

test('FTS 失败持久可查，不泄露正文，不推进游标，重试不依赖下一个有效 push', () => {
  const previous = runInTenant(() => fts.getFtsIndexStats()).maintenance?.throughSeq;
  exec(`CREATE TEMP TRIGGER fail_projection BEFORE INSERT ON search_fts_docs
    WHEN NEW.doc_key='capture:retry' BEGIN SELECT RAISE(ABORT, 'private payload'); END`);
  try {
    const response = push(up('capture', captureRow('retry')), up('capture', captureRow('also-retry')));
    assert.equal(response.applied, 2);
    const stats = runInTenant(() => fts.getFtsIndexStats());
    assert.equal(stats.maintenance?.status, 'failed');
    assert.ok(stats.maintenance.failedAt);
    assert.ok(stats.maintenance.errorCode);
    assert.equal(stats.maintenance.throughSeq, previous);
    assert.doesNotMatch(JSON.stringify(stats), /private payload/);
    assert.deepEqual(rows("SELECT doc_key FROM search_fts_index WHERE entity_id IN ('retry','also-retry')"), []);
    assert.equal(rows("SELECT count(*) AS n FROM captures WHERE id='retry'")[0]?.n, 1);
  } finally {
    exec('DROP TRIGGER fail_projection');
  }
  closeAllDatabases();
  initDatabase({ tenantDbPath });
  assert.equal(runInTenant(() => fts.getFtsIndexStats()).maintenance?.status, 'failed');
  push();
  assert.equal(runInTenant(() => fts.getFtsIndexStats()).maintenance?.status, 'ok');
  compareWithRebuild('recovered');
});

test('FTS 防回声时仍跟踪触发器级联清洗、日记反思和删除，且不反写 changelog', () => {
  const source = 'source-to-remove';
  insertDirect('captures', captureRow(source));
  insertDirect('captures', captureRow('guarded-other'));
  for (const [i, reflection] of ['', 'preservedreflection'].entries()) {
    const id = 'scrub:' + i;
    insertDirect('growth_diaries', diaryRow(id, {
      period_key: '2026-11-0' + (i + 1), status: 'draft_generated', origin: 'ai_draft',
      body_markdown: 'sensitiveexcerpt', user_reflection: reflection,
      ai_draft_json: JSON.stringify({ sourceRefs: [{ sourceRef: 'capture:' + source, excerptSnapshot: 'sensitiveexcerpt' }] }),
    }));
    insertDirect('growth_diary_sources', {
      id: 'ref-' + i, diary_id: id, source_ref: 'capture:' + source, source_revision: 1, epistemic_kind: 'fact',
      source_status: 'active', excerpt_snapshot: 'sensitiveexcerpt', created_at: NOW, updated_at: NOW,
    });
  }
  runInTenant(() => fts.rebuildFtsIndex());
  const seq = rows('SELECT MAX(seq) seq FROM sync_changelog');
  exec('UPDATE sync_apply_guard SET active=1');
  try {
    exec('DELETE FROM captures WHERE id=?', source);
    exec("UPDATE captures SET raw_text = 'remoteupdate' WHERE id='guarded-other'");
    assert.deepEqual(rows("SELECT doc_key FROM search_fts_index WHERE doc_key LIKE 'diary:scrub:%'"), []);
  } finally {
    exec('UPDATE sync_apply_guard SET active=0');
  }
  push();
  assert.deepEqual(rows("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'sensitiveexcerpt'"), []);
  assert.deepEqual(rows("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'preservedreflection'"), [{ doc_key: 'diary:scrub:1' }]);
  assert.deepEqual(rows("SELECT doc_key FROM search_fts_index WHERE doc_key='diary:scrub:0'"), []);
  assert.deepEqual(rows('SELECT MAX(seq) seq FROM sync_changelog'), seq);
  compareWithRebuild('guarded cascade');
});

test('FTS 差分回归，随机重放每一步与全量重建比对', () => {
  const seeds = [0x1234abcd, 0xdeadbeef, 0xdec14, 0x131af, 0x27c5];
  const steps = 128;
  const coverage = new Set<number>();
  const sources = new Set<string>();
  for (const seed of seeds) {
    let x = seed;
    const rand = (limit: number) => {
      x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
      return Math.floor(x * limit / 0x100000000);
    };
    const id = 'mix:' + seed;
    insertDirect('resources', { id, title: '资料', resource_type: 'text', created_at: NOW, updated_at: NOW });
    insertDirect('conversations', { id, title: '会话', status: 'active', message_count: 0, revision: 1, created_at: NOW, updated_at: NOW });
    for (let i = 0; i < steps; i++) {
      const key = id + ':' + rand(4);
      const text = '词条 篇章 ' + rand(100) + ' Penguin-' + i;
      const op = rand(20);
      coverage.add(op);
      const changes: Change[] = [];
      switch (op) {
        case 0: changes.push(up('capture', captureRow(key, { raw_text: text }))); break;
        case 1: changes.push({ entityType: 'capture', entityId: key, op: 'delete' }); break;
        case 2: changes.push(up('capture', captureRow(key)), up('attempt', attemptRow('att' + key, { capture_id: key, step: text }))); break;
        case 3: changes.push({ entityType: 'attempt', entityId: 'att' + key, op: 'delete' }); break;
        case 4: changes.push(up('topic', topicRow(key, { title: text }))); break;
        case 5: changes.push(up('diary', diaryRow(key, {
          period_key: key, body_markdown: text, status: rand(2) ? 'dismissed' : 'user_confirmed',
        }))); break;
        case 6: changes.push({ entityType: 'diary', entityId: key, op: 'delete' }); break;
        case 7: changes.push(up('capture', captureRow(key, { kind: 'experience' })), up('experience_note', {
          capture_id: key, title: text, origin_kind: 'manual', understanding_origin: 'manual',
          needs_revision: 0, verification_status: 'unverified', created_at: NOW, updated_at: NOW,
        })); break;
        case 8: changes.push({ entityType: 'experience_note', entityId: key, op: 'delete' }); break;
        case 9: changes.push(up('memory', {
          id: key, kind: 'preference', title: '记忆', content: text, status: rand(2) ? 'disabled' : 'active',
          scope: 'global', verification_status: 'user_confirmed', source_type: 'user', source_ref: 'user:' + key, enabled: 1,
          revision: 1, created_at: NOW, updated_at: NOW,
        })); break;
        case 10:
          exec(`INSERT INTO resource_chunks(id,resource_id,ordinal,text,created_at) VALUES (?,?,0,?,1)
                ON CONFLICT(id) DO UPDATE SET text=excluded.text`, id, id, text);
          break;
        case 11:
          exec(`INSERT INTO conversation_messages(id,conversation_id,seq,role,content,status,created_at,updated_at)
                VALUES (?,?,1,'user',?,?,1,1) ON CONFLICT(id) DO UPDATE SET content=excluded.content,status=excluded.status`,
          id, id, text, rand(2) ? 'complete' : 'failed');
          break;
        case 12: changes.push({ entityType: 'topic', entityId: key, op: 'delete' }); break;
        case 13: changes.push({ entityType: 'memory', entityId: key, op: 'delete' }); break;
        case 14: exec('DELETE FROM conversation_messages WHERE id=?', id); break;
        case 15: exec('DELETE FROM resource_chunks WHERE id=?', id); break;
        case 16:
          exec('UPDATE sync_apply_guard SET active=1');
          try {
            exec('UPDATE captures SET raw_text=? WHERE id=?', text, key);
            exec('UPDATE growth_diaries SET user_reflection=? WHERE id=?', text, key);
          } finally {
            exec('UPDATE sync_apply_guard SET active=0');
          }
          break;
        case 17: changes.push(up('diary', diaryRow(key, {
          period_key: key, body_markdown: '', user_reflection: rand(2) ? text : '',
        }))); break;
        case 18: changes.push(up('capture', captureRow(key)), up('capture', captureRow(key, { raw_text: text }))); break;
        case 19:
          exec('SAVEPOINT discarded_edits');
          try {
            exec('DELETE FROM captures WHERE id=?', key);
            exec('DELETE FROM resources WHERE id=?', id);
          } finally {
            exec('ROLLBACK TO discarded_edits');
            exec('RELEASE discarded_edits');
          }
          break;
      }
      push(...changes);
      compareWithRebuild(`seed=${seed}, step=${i}, op=${op}, key=${key}`);
      for (const row of rows('SELECT DISTINCT entity_type FROM search_fts_docs')) sources.add(String(row.entity_type));
    }
  }
  assert.equal(coverage.size, 20);
  assert.deepEqual(sources, new Set(fts.FTS_ENTITY_TYPES));
  console.log('[fts-diff]', JSON.stringify({ seeds, compared: seeds.length * steps, operations: coverage.size, sources: sources.size }));
});

test('FTS 一致性核对能发现同计数但错误的词项，全量修复恢复一致', () => {
  push(up('capture', captureRow('corrupt')));
  exec("UPDATE search_fts_index SET body_tokens='changed' WHERE doc_key='capture:corrupt'");
  assert.equal(runInTenant(() => fts.checkFtsConsistency()).ok, false);
  runInTenant(() => fts.rebuildFtsIndex());
  assert.equal(runInTenant(() => fts.checkFtsConsistency()).ok, true);
});

test('全量修复失败整批回滚，后续增量成功不得误报全量修复已成功', () => {
  push(up('capture', captureRow('repair')));
  exec("UPDATE search_fts_index SET body_tokens='drift' WHERE doc_key='capture:repair'");
  const before = snapshot();
  exec(`CREATE TEMP TRIGGER fail_rebuild BEFORE INSERT ON search_fts_docs
    WHEN NEW.doc_key='capture:repair' BEGIN SELECT RAISE(ABORT, 'injected'); END`);
  try {
    assert.throws(() => runInTenant(() => fts.rebuildFtsIndex()), /injected/);
    assert.deepEqual(snapshot(), before);
  } finally {
    exec('DROP TRIGGER fail_rebuild');
  }
  push(up('capture', captureRow('later')));
  assert.equal(rows("SELECT 1 FROM search_fts_docs WHERE doc_key='capture:later'").length, 1);
  assert.equal(runInTenant(() => fts.checkFtsConsistency()).ok, false);
  assert.equal(runInTenant(() => fts.getFtsIndexStats()).maintenance?.status, 'failed');
  assert.equal(runInTenant(() => fts.getFtsIndexStats()).maintenance?.rebuildRequired, true);
  assert.equal(runInTenant(() => fts.rebuildFtsIndex()).maintenance?.status, 'ok');
  assert.equal(runInTenant(() => fts.checkFtsConsistency()).ok, true);
});

test('读路径补齐缺失的元数据失败时也留下可查的修复状态', () => {
  push(up('capture', captureRow('repair-meta')));
  exec("DELETE FROM search_fts_docs WHERE doc_key='capture:repair-meta'");
  exec(`CREATE TEMP TRIGGER fail_meta BEFORE INSERT ON search_fts_docs
    WHEN NEW.doc_key='capture:repair-meta' BEGIN SELECT RAISE(ABORT, 'fixture error'); END`);
  const before = snapshot();
  try {
    assert.throws(() => runInTenant(() => fts.ensureFtsSynced(['capture'])));
    assert.deepEqual(snapshot(), before);
    const failed = runInTenant(() => fts.getFtsIndexStats()).maintenance;
    assert.equal(failed?.status, 'failed');
    assert.doesNotMatch(JSON.stringify(failed), /fixture error/);
    assert.deepEqual(rows('SELECT entity_type, entity_id FROM search_fts_dirty'),
      [{ entity_type: 'capture', entity_id: 'repair-meta' }]);
    push(up('topic', topicRow('unrelated')));
    assert.equal(runInTenant(() => fts.getFtsIndexStats()).maintenance?.status, 'failed');
  } finally {
    exec('DROP TRIGGER fail_meta');
  }
  closeAllDatabases();
  initDatabase({ tenantDbPath });
  runInTenant(() => fts.ensureFtsSynced(['capture']));
  assert.deepEqual(rows('SELECT * FROM search_fts_dirty'), []);
  assert.equal(runInTenant(() => fts.checkFtsConsistency()).ok, true);
  assert.equal(runInTenant(() => fts.getFtsIndexStats()).maintenance?.status, 'ok');
});
