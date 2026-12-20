/**
 * ARCH-001B · B2：已删除的隐私内容不得通过派生副本/同步/导出/索引复活。
 *
 * 旧实现的缺口：0028 的 scrub 触发器只清洗 `growth_diary_sources` 行本身，
 * 而 `ai_draft_json` 与 `growth_diary_revisions.sources_json` 里的摘录
 * 只有在**用户再次打开日记**时才会被 diaryService 重算路径清掉。
 * 也就是说：删了来源、不打开日记、直接同步/导出，摘录照样在。
 *
 * 修复后：清洗下沉到数据库触发器（迁移 0032），在删除源数据的同一事务内完成，
 * 不依赖任何读路径；同时同步与导出改用明确的安全字段投影。
 *
 * 本用例全程**不调用任何日记读取函数**。
 */

import { NOW, captureRow, closeHarness, count, diaryRow, exec, insertDirect, rows, runInTenant, tenant, testRoot } from '../_harness.ts';
import { after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

const { closeAllDatabases, initDatabase } = await import('../../../src/db/db.ts');
const sync = await import('../../../src/server/syncEngineService.ts');
const fts = await import('../../../src/server/ftsSearchService.ts');
const exportMod = await import('../../../src/server/workspaceExport.ts');

// 每项都用独占的空库。前一个用例中途失败也不能将仍存在的来源带入导出断言。
let sequence = 0;
beforeEach(() => {
  closeAllDatabases();
  initDatabase({ tenantDbPath: path.join(testRoot, `deleted-source-${++sequence}.sqlite`) });
});
after(closeHarness);

const SECRET = '这段是已删除念头里的私密摘录';

function seedDiaryWithDerivedCopies(diaryId: string, captureId: string, periodKey: string) {
  insertDirect('captures', captureRow(captureId, { raw_text: SECRET }));
  insertDirect('growth_diaries', diaryRow(diaryId, {
    period_key: periodKey,
    status: 'draft_generated',
    origin: 'ai_draft',
    body_markdown: '这是 AI 依据那条念头生成的草稿正文',
    user_reflection: '',
    ai_draft_json: JSON.stringify({
      sourceRefs: [{
        sourceRef: `capture:${captureId}`,
        sourceRevision: 1,
        epistemicKind: 'fact',
        excerptSnapshot: SECRET,
        sourceStatus: 'active',
        title: '私密标题',
        href: `/captures/${captureId}`,
      }],
      summaryText: `摘要里也带了：${SECRET}`,
      bullets: [`要点：${SECRET}`],
      uncertainties: [],
      invalidated: false,
      invalidReason: null,
    }),
    has_stale_sources: 0,
  }));
  insertDirect('growth_diary_sources', {
    id: `gds-${diaryId}`,
    diary_id: diaryId,
    source_ref: `capture:${captureId}`,
    source_revision: 1,
    epistemic_kind: 'fact',
    excerpt_snapshot: SECRET,
    title_snapshot: '私密标题',
    href_snapshot: `/captures/${captureId}`,
    source_status: 'active',
    created_at: Date.now(),
    updated_at: Date.now(),
  });
  insertDirect('growth_diary_revisions', {
    id: `rev-${diaryId}`,
    diary_id: diaryId,
    revision: 1,
    origin: 'ai_assisted_edited',
    body_markdown: '第一版草稿正文',
    user_reflection: '',
    sources_json: JSON.stringify([{
      sourceRef: `capture:${captureId}`,
      sourceRevision: 1,
      epistemicKind: 'fact',
      excerptSnapshot: SECRET,
      sourceStatus: 'active',
      title: '私密标题',
      href: `/captures/${captureId}`,
    }]),
    note: null,
    confirmed_at: 0,
  });
}

test('B2-01 删除来源后不读日记：修订摘录、AI 草稿文本、未确认草稿正文都必须被即时清洗', () => {
  seedDiaryWithDerivedCopies('diary-b2-1', 'cap-b2-1', '2026-12-01');
  runInTenant(() => fts.rebuildFtsIndex());
  assert.equal(count('search_fts_index', "doc_key = 'diary:diary-b2-1'"), 0,
    '新建索引不得收录未经用户确认的 AI 草稿');
  // 模拟历史版本遗留的索引行，仍须验证删除时在同一事务内清除，而不能靠新版本不建索引通过。
  exec(`INSERT INTO search_fts_index(doc_key, entity_type, entity_id, title_tokens, body_tokens)
        VALUES ('diary:diary-b2-1', 'diary', 'diary-b2-1', 'legacy', ?)`, SECRET);
  exec(`INSERT INTO search_fts_docs(doc_key, entity_type, entity_id, source_updated_at, source_revision, indexed_at)
        VALUES ('diary:diary-b2-1', 'diary', 'diary-b2-1', ?, 1, ?)`, NOW, NOW);
  const ftsBefore = count('search_fts_index', "doc_key = 'diary:diary-b2-1'");
  assert.equal(ftsBefore, 1, '前置条件：索引里应有这条日记');

  // 删除来源（真实删除路径会经过触发器）——**之后不调用任何日记读取函数**
  exec('DELETE FROM captures WHERE id = ?', 'cap-b2-1');

  const revision = rows("SELECT sources_json FROM growth_diary_revisions WHERE id = 'rev-diary-b2-1'")[0];
  assert.equal(
    String(revision.sources_json).includes(SECRET),
    false,
    '历史修订里的来源摘录必须被触发器清空（旧实现要等用户重新打开日记才清）',
  );
  const revSources = JSON.parse(String(revision.sources_json)) as Array<{ sourceRef: string; sourceStatus: string; excerptSnapshot: string | null }>;
  assert.equal(revSources[0].sourceStatus, 'deleted', '修订里的来源状态必须标记为 deleted');
  assert.equal(revSources[0].excerptSnapshot, null, '修订里的摘录必须置空');

  const diary = rows("SELECT ai_draft_json, body_markdown, has_stale_sources FROM growth_diaries WHERE id = 'diary-b2-1'")[0];
  const draft = JSON.parse(String(diary.ai_draft_json)) as { summaryText: string; bullets: string[]; invalidated: boolean };
  assert.equal(draft.summaryText, '', 'AI 草稿摘要必须被清空');
  assert.deepEqual(draft.bullets, [], 'AI 草稿要点必须被清空');
  assert.equal(draft.invalidated, true, 'AI 草稿必须标记为失效');
  assert.equal(String(diary.ai_draft_json).includes(SECRET), false, '草稿 JSON 里不得残留已删摘录');
  assert.equal(diary.body_markdown, '', '未经用户确认的纯 AI 草稿正文必须一并清空');
  assert.equal(diary.has_stale_sources, 1, '必须标记来源已失效');

  const ftsAfter = count('search_fts_index', "doc_key = 'diary:diary-b2-1'");
  assert.equal(count('search_fts_docs', "doc_key = 'diary:diary-b2-1'"), 0, '删除必须清除索引元数据');
  assert.equal(ftsAfter, 0, '正文被清空后，FTS 索引行必须同步摘除（否则已删内容仍可被搜出来）');
});

test('B2-02 用户已确认的正文与手写反思必须保留（清洗不得误伤用户内容）', () => {
  insertDirect('captures', captureRow('cap-b2-2', { raw_text: SECRET }));
  insertDirect('growth_diaries', diaryRow('diary-b2-2', {
    period_key: '2026-12-02',
    status: 'user_confirmed',
    origin: 'ai_assisted_edited',
    body_markdown: '我自己改过并确认的正文，必须保留',
    user_reflection: '我手写的反思，必须保留',
  }));
  insertDirect('growth_diary_sources', {
    id: 'gds-diary-b2-2',
    diary_id: 'diary-b2-2',
    source_ref: 'capture:cap-b2-2',
    source_revision: 1,
    epistemic_kind: 'fact',
    excerpt_snapshot: SECRET,
    source_status: 'active',
    created_at: Date.now(),
    updated_at: Date.now(),
  });

  exec('DELETE FROM captures WHERE id = ?', 'cap-b2-2');

  const diary = rows("SELECT body_markdown, user_reflection FROM growth_diaries WHERE id = 'diary-b2-2'")[0];
  assert.equal(diary.body_markdown, '我自己改过并确认的正文，必须保留', '用户确认的正文不得被清洗掉');
  assert.equal(diary.user_reflection, '我手写的反思，必须保留', '手写反思不得被清洗掉');
  const source = rows("SELECT excerpt_snapshot, source_status FROM growth_diary_sources WHERE id = 'gds-diary-b2-2'")[0];
  assert.equal(source.excerpt_snapshot, null, '来源摘录仍必须被清空');
  assert.equal(source.source_status, 'deleted');
});

test('B2-03 同步安全投影：远端不得把已删摘录经 ai_draft_json 带回来', () => {
  // 远端推来一条带 AI 草稿摘录的日记
  const pushed = runInTenant(() => sync.applyClientPush([{
    entityType: 'diary',
    entityId: 'diary-b2-3',
    op: 'upsert',
    data: {
      ...diaryRow('diary-b2-3', { period_key: '2026-12-03', body_markdown: '远端正文', user_reflection: '远端反思' }),
      ai_draft_json: JSON.stringify({ summaryText: SECRET, bullets: [], uncertainties: [], sourceRefs: [], invalidated: false }),
    },
  }]));
  assert.equal(pushed.applied, 1, '日记本体应落库');

  const diary = rows("SELECT ai_draft_json, body_markdown FROM growth_diaries WHERE id = 'diary-b2-3'")[0];
  assert.equal(
    diary.ai_draft_json,
    null,
    'ai_draft_json 不在同步白名单内，远端草稿摘录不得写入本地（否则已删内容会跨设备复活）',
  );
  assert.equal(diary.body_markdown, '远端正文', '正文照常同步');
});

test('B2-04 导出安全投影：已删来源的摘录不得出现在导出结果里', () => {
  seedDiaryWithDerivedCopies('diary-b2-4', 'cap-b2-4', '2026-12-04');
  exec('DELETE FROM captures WHERE id = ?', 'cap-b2-4');

  const exported = runInTenant(() => exportMod.getWorkspaceExportRows()) as unknown as {
    growthDiarySources: Array<{ excerptSnapshot: string | null; sourceStatus: string }>;
  };
  const row = exported.growthDiarySources.find((item) => item.sourceStatus === 'deleted');
  assert.ok(row, '导出应保留「来源已删除」的记录（用于解释日记为何失效）');
  assert.equal(row?.excerptSnapshot, null, '导出里的已删来源摘录必须为空');
  assert.equal(
    JSON.stringify(exported).includes(SECRET),
    false,
    '整个导出载荷里不得出现已删来源的摘录文本',
  );
});

test('B2-05 同步不得重新引入：删除后再推同一条来源摘录，本地仍保持清洗状态', () => {
  seedDiaryWithDerivedCopies('diary-b2-5', 'cap-b2-5', '2026-12-05');
  exec('DELETE FROM captures WHERE id = ?', 'cap-b2-5');
  assert.equal(
    String(rows("SELECT sources_json FROM growth_diary_revisions WHERE id = 'rev-diary-b2-5'")[0].sources_json).includes(SECRET),
    false,
  );

  // 远端再推一次同一条日记（正文/反思相同，但业务键不同 id 以免与本地冲突）
  runInTenant(() => sync.applyClientPush([{
    entityType: 'diary',
    entityId: 'diary-b2-5',
    op: 'upsert',
    data: diaryRow('diary-b2-5', {
      period_key: '2026-12-05',
      body_markdown: '',
      user_reflection: '',
      status: 'draft_generated',
      origin: 'ai_draft',
    }),
  }]));

  const after = rows("SELECT sources_json FROM growth_diary_revisions WHERE id = 'rev-diary-b2-5'")[0];
  assert.equal(
    String(after.sources_json).includes(SECRET),
    false,
    '同步前后都不得重新引入已删除来源的摘录',
  );
  const source = rows("SELECT excerpt_snapshot FROM growth_diary_sources WHERE id = 'gds-diary-b2-5'")[0];
  assert.equal(source.excerpt_snapshot, null, '来源行摘录同样保持清空');
  // 既有删除触发器与防复活机制必须仍在
  const triggerCount = runInTenant(() => tenant.prepare(
    "SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND (name LIKE 'scrub_diary_sources_%' OR name LIKE 'derived_scrub_revisions_%')",
  ).get() as { n: number });
  assert.ok(triggerCount.n >= 16, `清洗触发器数量应 ≥16（8 个来源行 + 8 个派生副本），实际 ${triggerCount.n}`);
});

test('B2-06 导出不包含旧版未确认 AI 正文，用户反思和确认后的内容仍可导出', () => {
  for (const [key, reflection] of [['06', ''], ['07', '保留手写感受']]) {
    insertDirect('growth_diaries', diaryRow('legacy-' + key, {
      period_key: '2026-12-' + key, status: 'draft_generated', origin: 'ai_draft',
      body_markdown: SECRET, user_reflection: reflection, confirmed_at: null,
    }));
  }
  insertDirect('growth_diaries', diaryRow('confirmed', {
    period_key: '2026-12-08', origin: 'ai_assisted_edited', body_markdown: '我确认保存的正文',
  }));
  const exported = runInTenant(() => exportMod.getWorkspaceExportRows());
  const payload = JSON.stringify(exported);
  assert.equal(payload.includes(SECRET), false, '旧版未确认 AI 正文不能出现在导出文件');
  assert.ok(payload.includes('保留手写感受'));
  assert.ok(payload.includes('我确认保存的正文'));
  assert.equal(count('growth_diaries', 'body_markdown = ?', SECRET), 2, '导出只作投影，不修改数据库');
});

test('B2-07 首次同步或旧端直接推送都不能传出未确认 AI 正文，同时保留独立的反思', () => {
  const draft = (id: string, day: string) => diaryRow(id, {
    period_key: '2026-12-' + day, origin: 'ai_draft', status: 'draft_generated',
    body_markdown: SECRET, user_reflection: '这段是我自己写的', confirmed_at: null,
  });
  insertDirect('growth_diaries', draft('local-draft', '09'));
  const pull = runInTenant(() => sync.pullSyncChanges(0));
  const row = pull.changes.find((item) => item.entityId === 'local-draft')?.data;
  assert.equal(row?.body_markdown, '');
  assert.equal(row?.user_reflection, '这段是我自己写的');
  assert.equal(JSON.stringify(pull).includes(SECRET), false);
  assert.equal(count('growth_diaries', 'body_markdown = ?', SECRET), 1, '拉取不能改写原库');
  const pushed = runInTenant(() => sync.applyClientPush([{
    entityType: 'diary', entityId: 'incoming-draft', op: 'upsert', data: draft('incoming-draft', '10'),
  }]));
  assert.equal(pushed.applied, 1);
  assert.deepEqual(rows('SELECT body_markdown, user_reflection FROM growth_diaries WHERE id=?', 'incoming-draft'),
    [{ body_markdown: '', user_reflection: '这段是我自己写的' }]);
});

test('B2-08 同日不同 ID 时，回包与冲突副本都不能复活未确认的草稿文字', () => {
  const incoming = diaryRow('incoming', {
    origin: 'ai_draft', status: 'draft_generated', body_markdown: SECRET, user_reflection: '远端手写',
  });
  insertDirect('growth_diaries', { ...incoming, id: 'existing', user_reflection: '本地手写' });
  const pushed = runInTenant(() => sync.applyClientPush([{
    entityType: 'diary', entityId: 'incoming', op: 'upsert', data: incoming,
  }]));
  assert.equal(pushed.conflicts.length, 1);
  assert.equal(JSON.stringify(pushed).includes(SECRET), false);
  const copies = rows('SELECT raw_text FROM captures');
  assert.equal(JSON.stringify(copies).includes(SECRET), false);
  assert.ok(JSON.stringify(copies).includes('远端手写'));
  assert.equal(count('growth_diaries', 'user_reflection = ?', '本地手写'), 1);
});

test('B2-09 远端删除只有手写反思的日记，仍须保全反思，不能携带未确认 AI 正文', () => {
  for (const [id, body] of [['reflection-only', ''], ['mixed-draft', SECRET]]) {
    insertDirect('growth_diaries', diaryRow(id, {
      origin: 'ai_draft', status: 'draft_generated', body_markdown: body, user_reflection: '应保留的反思-' + id,
    }));
    runInTenant(() => sync.applyClientPush([{ entityType: 'diary', entityId: id, op: 'delete', data: null }]));
    assert.equal(count('growth_diaries'), 0);
    const copies = rows('SELECT raw_text FROM captures');
    assert.ok(JSON.stringify(copies).includes('应保留的反思-' + id));
    assert.equal(JSON.stringify(copies).includes(SECRET), false);
  }
});

test('B2-10 同日冲突的纯 AI 草稿只登记冲突，不落入可搜索的念头副本', () => {
  insertDirect('growth_diaries', diaryRow('local-writing'));
  const data = diaryRow('old-device', {
    status: 'draft_generated', origin: 'ai_draft', body_markdown: SECRET, confirmed_at: null,
  });
  const push = () => runInTenant(() => sync.applyClientPush([{
    entityType: 'diary', entityId: 'old-device', op: 'upsert', data,
  }]));
  assert.equal(push().conflicts.length, 1);
  assert.equal(push().conflicts.length, 1);
  assert.equal(count('sync_conflicts', 'conflict_copy_id IS NULL'), 1);
  assert.equal(count('captures'), 0);
  assert.equal(count('growth_diaries', 'id = ?', 'local-writing'), 1);
});
