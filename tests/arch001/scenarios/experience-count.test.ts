import { captureRow, closeHarness, insertDirect, runInTenant } from '../_harness.ts';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

const { listExperiencePage, listExperiences, searchExperiences } = await import('../../../src/server/experienceService.ts');
after(closeHarness);

test('工作台只取一条经验时仍返回完整总数，搜索和归档筛选先于分页', () => runInTenant(() => {
  assert.deepEqual(listExperiencePage({ limit: 1 }), { total: 0, experiences: [] });
  insertDirect('captures', captureRow('thought'));
  for (let i = 1; i <= 4; i++) {
    const id = 'entry-' + i;
    insertDirect('captures', captureRow(id, { kind: 'experience', archived_at: i === 4 ? 9 : null, updated_at: i }));
    insertDirect('experience_notes', {
      capture_id: id, title: i === 3 ? '散步' : '阅读 ' + i, understanding_origin: 'user',
      created_at: 1, updated_at: i,
    });
  }
  const first = listExperiencePage({ limit: 1 });
  assert.equal(first.total, 3);
  assert.deepEqual(first.experiences.map(e => e.id), ['entry-3']);
  assert.deepEqual(first.experiences, listExperiences({ limit: 1 }));
  assert.equal(listExperiencePage({ limit: 1, q: '阅读' }).total, 2);
  assert.equal(listExperiencePage({ limit: 1, q: '阅读', archived: 'include' }).total, 3);
  assert.equal(listExperiencePage({ limit: 1, archived: 'only' }).total, 1);
  assert.deepEqual(listExperiencePage({ q: '从未写过' }), { total: 0, experiences: [] });
  assert.deepEqual(searchExperiences('阅读', 1).map(hit => hit.id), ['entry-2']);
  assert.ok(!('matchingTotal' in first.experiences[0]));
}));

test('独立站点的经验总数也不受列表长度影响', async () => {
  const { handleLocalRequest: request } = await import('../../../src/client/standalone/handlers.ts');
  const { emptyDb, saveDb, loadDb } = await import('../../../src/client/standalone/store.ts');
  saveDb(emptyDb());
  const { capture } = request('POST', '/captures', { rawText: '个人记录' }).body;
  for (const title of ['阅读 1', '阅读 2', '散步']) {
    const result = request('POST', '/experiences', {
      title, understanding: '我的理解', sourceKeys: ['capture:' + capture.id],
    });
    assert.ok(result.body.experience?.id);
  }
  const page = (query = '') => request('GET', '/experiences?limit=1' + query, null).body;
  assert.equal(page().total, 3);
  assert.equal(page().experiences.length, 1);
  assert.equal(page('&q=阅读').total, 2);
  loadDb().experiences.find(e => e.title === '阅读 2')!.archivedAt = 1;
  assert.equal(page('&q=阅读').total, 1);
  assert.equal(page('&archived=only').total, 1);
  assert.equal(page('&archived=include').total, 3);
  assert.deepEqual(page('&q=不存在'), { experiences: [], total: 0 });
});
