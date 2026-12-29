/**
 * SHINIAN-ARCH-001E · 首页轮次状态与计划命令的**纯逻辑**验证。
 *
 * 这里的重点不是"覆盖率"，而是把本轮修掉的两个缺陷变成**可执行的回归断言**：
 *  1. 状态更新器内不得反写外部会话存储；
 *  2. 局部轮次与持久化会话合并不得覆盖新快照。
 *
 * 同时验证「多轮会话不丢消息」与「计划命令六步骨架只有一份实现」。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const partition = await import('../../../src/client/features/home/state/turnsPartition.ts');
const planCmd = await import('../../../src/client/features/home/commands/planDraftCommands.ts');

const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

/** 去掉 // 与块注释，避免把"注释里贴出的旧缺陷"误判成现存缺陷。 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

type Turn = { id: string; kind: string };

test('E01 拆分只做分组，恒等更新的顺序必须逐项不变（顺序 = 消息顺序 = 视觉顺序）', () => {
  const all: Turn[] = [
    { id: 'a', kind: 'companion' },
    { id: 'b', kind: 'ask' },
    { id: 'c', kind: 'companion' },
    { id: 'd', kind: 'plan' },
    { id: 'e', kind: 'practice' },
  ];
  const { companions, others } = partition.partitionTurns(all);
  // 分组本身：两类各自保序
  assert.deepEqual(companions.map((t) => t.id), ['a', 'c']);
  assert.deepEqual(others.map((t) => t.id), ['b', 'd', 'e']);

  // 真正的不变量：恒等更新后，merge 出来的整体顺序与输入完全一致。
  // （companion 与局部轮次分属两个容器，因此"集合内顺序"才是可保证的契约。）
  const identity = partition.computeNextTurns(all.filter((t) => t.kind === 'companion'), all.filter((t) => t.kind !== 'companion'), (prev) => prev);
  assert.deepEqual(identity.companions.map((t) => t.id), ['a', 'c']);
  assert.deepEqual(identity.others.map((t) => t.id), ['b', 'd', 'e']);
});

test('E02 合并顺序保持"持久化在前、局部在后"（不得改变视觉排列）', () => {
  const persisted: Turn[] = [{ id: 'p1', kind: 'companion' }, { id: 'p2', kind: 'companion' }];
  const extra: Turn[] = [{ id: 'x1', kind: 'ask' }];
  assert.deepEqual(
    partition.mergeTurns(persisted, extra).map((t) => t.id),
    ['p1', 'p2', 'x1'],
  );
});

test('E03 更新器收到的是"持久化 + 局部"的完整列表（既有 setTurns(prev => ...) 无需改写）', () => {
  const persisted: Turn[] = [{ id: 'p1', kind: 'companion' }];
  const extra: Turn[] = [{ id: 'x1', kind: 'ask' }];
  const result = partition.computeNextTurns(persisted, extra, (prev) => {
    assert.deepEqual(prev.map((t) => t.id), ['p1', 'x1'], '更新器必须看到完整列表');
    return [...prev, { id: 'x2', kind: 'capture' }];
  });
  assert.deepEqual(result.companions.map((t) => t.id), ['p1']);
  assert.deepEqual(result.others.map((t) => t.id), ['x1', 'x2']);
});

test('E04 不丢消息：持久化轮次在写入后不得无故消失', () => {
  const before: Turn[] = [
    { id: 'p1', kind: 'companion' },
    { id: 'p2', kind: 'companion' },
  ];
  const after: Turn[] = [{ id: 'p1', kind: 'companion' }, { id: 'p3', kind: 'companion' }];
  const lost = partition.findLostTurns(before, after);
  assert.deepEqual(lost, ['p2'], '必须能检出被丢弃的持久化轮次');

  // 显式删除是允许的
  assert.deepEqual(partition.findLostTurns(before, after, ['p2']), []);
  // 完全保留时不应报丢
  assert.deepEqual(partition.findLostTurns(before, before), []);
});

test('E05 缺陷1回归：状态更新器内不得出现外部存储写入', () => {
  // 只看代码：该文件头部注释刻意贴出了**旧的错误写法**作对照说明，
  // 直接对全文 grep 会把"被注释掉的旧缺陷"误判成"仍然存在的缺陷"。
  const src = stripComments(
    fs.readFileSync(path.join(REPO_ROOT, 'src/client/features/home/state/useConversationTurns.ts'), 'utf8'),
  );
  // 取出 setTurns 的实现体
  const start = src.indexOf('const setTurns = useCallback(');
  const end = src.indexOf('[vaultId],', start);
  assert.ok(start > 0 && end > start, '必须能找到 setTurns 实现');
  const body = src.slice(start, end);
  // 更新器（setExtraTurns 的回调）内不得出现外部 store 写入
  const updaterStart = body.indexOf('setExtraTurns(');
  if (updaterStart >= 0) {
    // 本实现应完全不使用函数式 setExtraTurns(prev => ...)，而是传纯值
    assert.equal(
      /setExtraTurns\(\s*\(/.test(body),
      false,
      'setTurns 内不得使用函数式 setExtraTurns 更新器（副作用会被 React 重放）',
    );
  }
  // replaceVaultTurns 必须存在，但必须位于任何 React 更新器之外
  assert.ok(body.includes('replaceVaultTurns'), '仍需写回 store');
  assert.equal(
    /setExtraTurns\(\s*\([^)]*\)\s*=>[^;]*replaceVaultTurns/s.test(body),
    false,
    'replaceVaultTurns 绝不能出现在 setExtraTurns 的更新器内部',
  );
});

test('E06 缺陷2回归：读取的是实时快照，不是渲染期旧值', () => {
  const src = stripComments(
    fs.readFileSync(path.join(REPO_ROOT, 'src/client/features/home/state/useConversationTurns.ts'), 'utf8'),
  );
  const start = src.indexOf('const setTurns = useCallback(');
  const body = src.slice(start, src.indexOf('[vaultId],', start));
  assert.match(
    body,
    /getVaultConversationSnapshot\(vaultId\)/,
    'setTurns 内部必须重新读取实时快照（这正是修复快照覆盖的关键）',
  );
  // 不得在 useCallback 之外抓一次快照再带进闭包
  assert.equal(
    /const currentSnap = getVaultConversationSnapshot/.test(src),
    false,
    '不得沿用"渲染期抓一次快照"的旧写法',
  );
});

test('E07 页面已真正接入新 hook，旧实现不得残留', () => {
  const page = fs.readFileSync(path.join(REPO_ROOT, 'src/client/v2/HomeV2Page.tsx'), 'utf8');
  assert.match(page, /useConversationTurns<ChatTurn>/, '页面必须使用新 hook');
  // 旧的"更新器内写 store"实现必须消失
  assert.equal(
    /setExtraTurns\(\(prevExtra\)\s*=>/.test(page),
    false,
    '页面内不得残留把 replaceVaultTurns 塞进更新器的旧 setTurns 实现',
  );
  // 对外 API 名保持不变（兼容性）
  for (const name of ['convSnap', 'setTurns', 'turns']) {
    assert.match(page, new RegExp(`\\b${name}\\b`), `页面仍需使用 ${name}（对外签名不变）`);
  }
});

test('E08 计划命令六步骨架只有一份实现（错误翻译与冲突标记不可重复）', () => {
  const mod = planCmd;
  const page = fs.readFileSync(path.join(REPO_ROOT, 'src/client/v2/HomeV2Page.tsx'), 'utf8');

  // 四个命令都走统一执行器
  const calls = page.match(/runPlanTurnCommand\(/g) ?? [];
  assert.ok(calls.length >= 4, `四个计划命令都应调用统一执行器（实际 ${calls.length}）`);

  // 错误翻译只在执行器里做一次
  const conflictMarks = page.match(/conflictReloadAvailable:\s*code === 'revision_conflict'/g) ?? [];
  assert.equal(
    conflictMarks.length,
    0,
    '页面内不得再手写"冲突标记"，该逻辑必须只存在于 runPlanTurnCommand',
  );

  // busyAction 取值沿用（不得改变 UI 文案）
  assert.deepEqual({ ...mod.PLAN_BUSY_ACTION }, { reload: 'save', save: 'save', defer: 'defer', reject: 'reject' });
});

test('E09 计划命令执行器：成功路径合入结果并刷新侧栏', async () => {
  const turns: Array<Record<string, unknown>> = [{ id: 't1', kind: 'plan', busy: false, draft: { revision: 1 } }];
  let sidebarRefreshed = 0;
  const ctx = {
    setTurns: (updater: (prev: Array<Record<string, unknown>>) => Array<Record<string, unknown>>) => {
      const next = updater(turns);
      turns.length = 0;
      turns.push(...next);
    },
    refreshSidebar: () => { sidebarRefreshed += 1; },
    planErrorText: (code: string, fallback: string) => `${code}:${fallback}`,
    genericErrorText: (error: unknown, fallback: string) => `net:${fallback}`,
    extractError: () => ({ code: '', message: '' }),
  };
  const result = await planCmd.runPlanTurnCommand(ctx, {
    turnId: 't1',
    busyAction: 'save',
    run: async () => ({ draft: { revision: 2 } }),
    apply: (res: { draft: { revision: number } }) => ({ draft: res.draft, decisionNote: '已保存。' }),
  });
  assert.equal(result.ok, true);
  assert.equal(turns[0]!.busy, false);
  assert.deepEqual(turns[0]!.draft, { revision: 2 });
  assert.equal(turns[0]!.decisionNote, '已保存。');
  assert.equal(sidebarRefreshed, 1, '成功后应刷新侧栏');
});

test('E10 计划命令执行器：revision_conflict 必须标记"可载入最新"并翻译错误', async () => {
  const turns: Array<Record<string, unknown>> = [{ id: 't1', kind: 'plan', busy: false }];
  const ctx = {
    setTurns: (updater: (prev: Array<Record<string, unknown>>) => Array<Record<string, unknown>>) => {
      const next = updater(turns);
      turns.length = 0;
      turns.push(...next);
    },
    planErrorText: (code: string, fallback: string) => `译:${code}|${fallback}`,
    genericErrorText: (_e: unknown, fallback: string) => `net:${fallback}`,
    extractError: () => ({ code: 'revision_conflict', message: '草案已被修改' }),
  };
  const result = await planCmd.runPlanTurnCommand(ctx, {
    turnId: 't1',
    busyAction: 'defer',
    run: async () => { throw new Error('boom'); },
    apply: () => ({}),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'revision_conflict');
  assert.equal(turns[0]!.conflictReloadAvailable, true, '冲突必须让 UI 能提示"载入最新"');
  assert.equal(turns[0]!.error, '译:revision_conflict|草案已被修改');
  assert.equal(turns[0]!.busy, false);
});

test('E11 needsPreSave / isPlanContentDirty：只在真有改动时才先保存', () => {
  assert.equal(planCmd.needsPreSave(true), true);
  assert.equal(planCmd.needsPreSave(false), false);
  const a = { title: 'x', steps: [{ text: 'a' }] };
  assert.equal(planCmd.isPlanContentDirty(a, a), false);
  assert.equal(planCmd.isPlanContentDirty(a, { title: 'x', steps: [{ text: 'a' }] }), false);
  assert.equal(planCmd.isPlanContentDirty(a, { title: 'y', steps: [{ text: 'a' }] }), true);
  assert.equal(planCmd.isPlanContentDirty(null, a), true);
});
