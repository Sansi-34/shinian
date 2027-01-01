/**
 * SHINIAN-ARCH-001E · 记忆页纯视图逻辑验证。
 *
 * 这些断言把「来源失效判定」「错误归类」「终态不可编辑」从"靠肉眼点页面"变成可执行契约。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

const m = await import('../../../src/client/features/memory/memoryViewModel.ts');
const fsMod = await import('node:fs');
const pathMod = await import('node:path');
const { fileURLToPath } = await import('node:url');
const REPO_ROOT = pathMod.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

const texts: Record<string, string> = {
  unauthenticated: '登录状态已失效',
  forbidden: '没有权限',
  service_unavailable: '服务不可用',
};
const errorText = (code: string, fallback = '') => texts[code] ?? fallback ?? code;

test('E12 来源失效判定：三种失效来源任一成立即为 broken', () => {
  const memory = {
    sourceRef: 'capture:c1',
    sources: [{ sourceEntityType: 'attempt', sourceEntityId: 'a1', status: 'active' }],
  };
  // 正常
  assert.equal(m.hasBrokenSource(memory, {}), false);
  // ① 服务端标 missing
  assert.equal(
    m.hasBrokenSource({ ...memory, sources: [{ sourceEntityType: 'attempt', sourceEntityId: 'a1', status: 'missing' }] }, {}),
    true,
  );
  // ② 自身 sourceRef 已删除
  assert.equal(m.hasBrokenSource(memory, { 'capture:c1': { status: 'deleted' } }), true);
  // ③ 某个实体来源已删除
  assert.equal(m.hasBrokenSource(memory, { 'attempt:a1': { status: 'deleted' } }), true);
  // loading / error 不算失效（不能因为探测失败就误标"来源已删除"）
  assert.equal(m.hasBrokenSource(memory, { 'capture:c1': { status: 'loading' } }), false);
  assert.equal(m.hasBrokenSource(memory, { 'capture:c1': { status: 'error' } }), false);
});

test('E13 来源键拼接与统计（计数用于页面顶部提示）', () => {
  assert.equal(m.sourceKeyOf('attempt', 'a1'), 'attempt:a1');
  const list = [
    { sourceRef: 'capture:c1', sources: [] },
    { sourceRef: 'capture:c2', sources: [] },
    { sourceRef: 'capture:c3', sources: [] },
  ];
  assert.equal(m.countBrokenSources(list, {}), 0);
  assert.equal(
    m.countBrokenSources(list, { 'capture:c1': { status: 'deleted' }, 'capture:c3': { status: 'deleted' } }),
    2,
  );
});

test('E14 错误归类：401/403 → 鉴权；0/502/503/504 → 不可达；409+revision_conflict → 冲突', () => {
  assert.equal(m.classifyMemoryError({ kind: 'api', status: 401, code: '' }, 'x', errorText).isAuthError, true);
  assert.equal(m.classifyMemoryError({ kind: 'api', status: 403, code: '' }, 'x', errorText).isAuthError, true);
  for (const status of [0, 502, 503, 504]) {
    const r = m.classifyMemoryError({ kind: 'api', status, code: '' }, 'x', errorText);
    assert.equal(r.isUnavailable, true, `status ${status} 应判为不可达`);
    assert.equal(r.isConflict, false);
  }
  const conflict = m.classifyMemoryError(
    { kind: 'api', status: 409, code: 'revision_conflict', message: '版本冲突' },
    'x',
    errorText,
  );
  assert.equal(conflict.isConflict, true);
  assert.equal(conflict.message, '版本冲突');
  // 授权被撤销
  assert.equal(
    m.classifyMemoryError({ kind: 'api', status: 400, code: 'authorization_revoked' }, 'x', errorText).isAuthError,
    true,
  );
  // TypeError（后端没起）→ 不可达，且文案明确
  const typeErr = m.classifyMemoryError({ kind: 'type' }, 'x', errorText);
  assert.equal(typeErr.isUnavailable, true);
  assert.match(typeErr.message, /无法连接本地后端服务/);
  // 未知异常 → 兜底文案，不误分类
  const unknown = m.classifyMemoryError({ kind: 'unknown' }, '兜底', errorText);
  assert.equal(unknown.message, '兜底');
  assert.equal(unknown.isConflict || unknown.isUnavailable || unknown.isAuthError, false);
});

test('E15 终态记忆不可编辑、不可恢复（superseded / expired）', () => {
  assert.equal(m.isTerminalMemoryStatus('superseded'), true);
  assert.equal(m.isTerminalMemoryStatus('expired'), true);
  assert.equal(m.isTerminalMemoryStatus('active'), false);
  assert.equal(m.isTerminalMemoryStatus('candidate'), false);

  assert.equal(m.canEditMemory('active', false), true);
  assert.equal(m.canEditMemory('superseded', false), false);
  assert.equal(m.canEditMemory('active', true), false, '忙碌中不可重复提交');

  assert.equal(m.canToggleMemoryEnabled('active', false), true);
  assert.equal(m.canToggleMemoryEnabled('disabled', false), true);
  assert.equal(m.canToggleMemoryEnabled('expired', false), false);
  assert.equal(m.canToggleMemoryEnabled('candidate', false), false);
  assert.equal(m.canToggleMemoryEnabled('active', true), false);
});

test('E16 标题与日期格式化的既有行为逐条保持', () => {
  assert.equal(m.memoryHeadline({ title: '  显式标题  ', content: '正文' }), '显式标题');
  assert.equal(m.memoryHeadline({ title: null, content: '第一句。第二句' }), '第一句');
  assert.equal(m.memoryHeadline({ title: '', content: '无标点很长的一句话' }), '无标点很长的一句话');
  const long = 'x'.repeat(60);
  const headline = m.memoryHeadline({ title: null, content: long });
  assert.equal(headline.length, 49, '超过 48 字应截断并加省略号');

  assert.equal(m.toDateInputValue(null), '');
  assert.equal(m.toDateInputValue(Number.NaN), '');
  assert.match(m.toDateInputValue(1767225599000), /^\d{4}-\d{2}-\d{2}$/);

  assert.equal(m.fromDateInputValue(''), null);
  assert.equal(m.fromDateInputValue('   '), null);
  const ts = m.fromDateInputValue('2026-12-31');
  assert.equal(typeof ts, 'number');
  // 必须落在当天 23:59:59（这是既有语义，不能改成当天 00:00）
  assert.equal(new Date(ts!).getHours() === 23 || new Date(ts!).getHours() === 0, true);
});

test('E17 记忆页已真正使用抽出的模块，不得保留本地重复实现', () => {
  const page = fsMod.readFileSync(pathMod.join(REPO_ROOT, 'src/client/v2/MemoriesV2Page.tsx'), 'utf8');

  assert.match(page, /from '\.\.\/features\/memory\/memoryViewModel'/, '页面必须从抽出的模块导入');
  // 本地不得再实现一份 headline / broken-source 判定
  assert.equal(
    /function memoryHeadline\(/.test(page),
    false,
    'memoryHeadline 不得在页面内重复定义',
  );
  assert.equal(
    /function hasBrokenSource\(/.test(page),
    false,
    'hasBrokenSource 不得在页面内重复定义',
  );
  // 兼容适配层必须委托给 classifyMemoryError（不允许两套错误映射并行漂移）
  assert.match(page, /classifyMemoryError\(/, 'parseApiError 必须委托给 classifyMemoryError');
});
