/**
 * P0-04 & P0-06 回归场景：Agent 勾选待办必须过 Attempt 状态机；MCP tools/call 必须按 inputSchema 校验。
 *
 * 旧实现的两处实质缺陷：
 *   1. P0-04：`agentToggleTodayTodo` 只做 `assertScope(token,'write')`，随后直接
 *      `UPDATE attempts SET state = ? …`，把 state 在 done/todo 之间硬翻转——
 *      终态（cancelled）、已归档父笔记的待办都能被改写，状态机形同不存在。
 *   2. P0-06：`executeMcpToolCall` 的 17 个 case 全靠 `String()/Boolean()/typeof` 强转，
 *      `inputSchema` 只作声明从不校验；`content: 12345` 会被静默写成 "12345"，
 *      `expectedRevision: "1"` 会被静默丢弃，类型错误变成脏数据。
 *
 * 本用例锁死：非法转换必须 400 + 明确错误码且不落库；类型错误必须是 JSON-RPC -32602
 * invalid params 且不落库；合法路径逐字保持（revision+1、updated_at、审计文案）。
 *
 * 隔离纪律：完全复用 tests/arch001/_harness.ts（首个 import），只用临时目录合成数据。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Fastify from 'fastify';
import {
  NOW,
  attemptRow,
  captureRow,
  closeHarness,
  count,
  enterTenantContext,
  exec,
  insertDirect,
  rows,
  runInTenant,
} from '../_harness.ts';

const agentTokens = await import('../../../src/server/agentTokenService.ts');
const mcp = await import('../../../src/server/mcpServerService.ts');
const { registerMcpServerRoutes } = await import('../../../src/server/mcpServerRoutes.ts');
const stateMachine = await import('../../../src/server/domains/attempts/stateMachine.ts');

after(closeHarness);

function token(scopes: string[], id = 'tok-p0-04') {
  return { id, name: `p0-${id}`, tokenPrefix: 'shn_p0', scopes } as never;
}

function attemptStateRow(id: string) {
  const found = rows('SELECT id, state, revision, updated_at FROM attempts WHERE id = ?', id);
  assert.equal(found.length, 1, `库中应存在 attempt ${id}`);
  return found[0] as { id: string; state: string; revision: number; updated_at: number };
}

/** 统一取出 Agent 审计日志（按时间倒序）。 */
function auditLogs(action: string) {
  const all = runInTenant(() => agentTokens.listAgentAuditLogs(50)) as Array<{
    action: string;
    status: string;
    summary: string | null;
    targetRef: string | null;
  }>;
  return all.filter((entry) => entry.action === action);
}

/* ==========================================================================
 * 0. 状态取值必须与数据库真实定义一致（不是凭空猜的常量表）
 * ========================================================================== */

test('P0-04-0 attempts.state 的真实取值是 5 态，且与服务端权威常量 / API 校验器一致', () => {
  // ① 5 态，顺序与服务端权威常量一致（src/server/app.ts 的 ATTEMPT_STATES，TASK-005）。
  assert.deepEqual(
    [...stateMachine.ATTEMPT_STATES],
    ['todo', 'in_progress', 'done', 'interrupted', 'cancelled'],
    'ATTEMPT_STATES 必须等于服务端真实接受的 5 态（含 TASK-005 的 interrupted）',
  );
  assert.equal(stateMachine.DEFAULT_ATTEMPT_STATE, 'todo', 'state 列 DEFAULT 为 todo');

  // ② 漂移守卫：直接读 app.ts / practiceService.ts 的源码，防止本模块再次「少一个状态」。
  const repoRoot = new URL('../../../', import.meta.url);
  const appSrc = readFileSync(new URL('src/server/app.ts', repoRoot), 'utf8');
  const appStates = /const ATTEMPT_STATES = \[([^\]]*)\] as const;/u.exec(appSrc)?.[1]
    ?.split(',').map((item) => item.trim().replace(/^'|'$/g, '')).filter(Boolean);
  assert.deepEqual(appStates, [...stateMachine.ATTEMPT_STATES], '必须与 app.ts 的 ATTEMPT_STATES 逐项同序');
  const practiceSrc = readFileSync(new URL('src/server/practiceService.ts', repoRoot), 'utf8');
  const practiceStates = /state: z\.enum\(\[([^\]]*)\]\)/u.exec(practiceSrc)?.[1]
    ?.split(',').map((item) => item.trim().replace(/^'|'$/g, '')).filter(Boolean);
  assert.deepEqual(practiceStates, [...stateMachine.ATTEMPT_STATES], '必须与 practiceService 的 zod 枚举逐项同序');

  // ③ 数据库事实：该列没有 CHECK 约束，5 态都能真实落库（所以白名单只能由代码保证）。
  for (const state of stateMachine.ATTEMPT_STATES) {
    insertDirect('attempts', attemptRow(`att-probe-${state}`, { state }));
    assert.equal(attemptStateRow(`att-probe-${state}`).state, state, `库必须能原样保存 ${state}`);
  }
  const distinct = rows('SELECT DISTINCT state FROM attempts ORDER BY state').map((row) => row.state as string);
  for (const state of stateMachine.ATTEMPT_STATES) {
    assert.ok(distinct.includes(state), `库里应真实出现 ${state}，实际：${distinct.join(', ')}`);
  }

  // 用真实库证明默认值：不给 state 也能落库，且值为 todo。
  insertDirect('attempts', { id: 'att-default-state', step: '默认状态探测', revision: 1, created_at: NOW, updated_at: NOW });
  assert.equal(attemptStateRow('att-default-state').state, 'todo', '未显式给 state 时必须落为 todo');
});

/* ==========================================================================
 * 1. 状态机规则（纯函数层）
 * ========================================================================== */

test('P0-04-1 状态机允许 todo↔done、todo→in_progress，拒绝终态回退与已归档/已删除变更', () => {
  const { canTransition } = stateMachine;
  assert.equal(canTransition('todo', 'done'), true, '勾选完成');
  assert.equal(canTransition('done', 'todo'), true, '取消勾选');
  assert.equal(canTransition('todo', 'in_progress'), true, '开始做');
  assert.equal(canTransition('in_progress', 'done'), true, '进行中→完成');
  assert.equal(canTransition('in_progress', 'todo'), true, '进行中→回待办');
  assert.equal(canTransition('cancelled', 'todo'), false, '终态 cancelled 不得回退');
  assert.equal(canTransition('cancelled', 'done'), false, '终态 cancelled 不得被勾选');
  assert.equal(canTransition('done', 'in_progress'), false, '已完成不得倒回进行中');
  assert.equal(canTransition('todo', 'done', { archived: true }), false, '已归档不得变更');
  assert.equal(canTransition('todo', 'done', { deleted: true }), false, '已删除不得变更');
  assert.equal(canTransition('未知状态', 'done'), false, '未知状态一律 fail-closed');

  // interrupted（实践中断）不是终态：进出都要放行，只拦「结论之后再改成中断」。
  assert.equal(canTransition('todo', 'interrupted'), true, '待办可被标记中断');
  assert.equal(canTransition('in_progress', 'interrupted'), true, '进行中可被标记中断');
  assert.equal(canTransition('interrupted', 'todo'), true, '中断后可恢复为待办');
  assert.equal(canTransition('interrupted', 'in_progress'), true, '中断后可继续做');
  assert.equal(canTransition('interrupted', 'done'), true, '中断后仍可完成');
  assert.equal(canTransition('interrupted', 'cancelled'), true, '中断后可明确取消');
  assert.equal(canTransition('done', 'interrupted'), false, '已完成不得被标成中断（结论不得被覆盖）');
  assert.equal(canTransition('cancelled', 'interrupted'), false, '已取消不得被标成中断（终态无出边）');

  const verdict = stateMachine.checkAttemptTransition('cancelled', 'done');
  assert.equal(verdict.allowed, false);
  if (!verdict.allowed) {
    assert.equal(verdict.code, 'attempt_state_terminal');
    assert.ok(/终态|已取消/u.test(verdict.reason), `拒绝原因必须是可读中文，实际为：${verdict.reason}`);
  }

  assert.throws(
    () => stateMachine.assertAttemptTransition('cancelled', 'done'),
    (error: unknown) => (error as { code?: string }).code === 'attempt_state_terminal',
    'assertAttemptTransition 对非法转换必须抛错',
  );
});

/* ==========================================================================
 * 2. P0-04：Agent 勾选待办不得绕过状态机（非法转换 400 + 不落库 + denied 审计）
 * ========================================================================== */

test('P0-04-2 Agent 勾选终态（cancelled）待办必须 400 拒绝，且 state/revision 未被改动', () => {
  insertDirect('captures', captureRow('cap-p0-04-cancelled'));
  insertDirect('attempts', attemptRow('att-p0-04-cancelled', {
    capture_id: 'cap-p0-04-cancelled',
    state: 'cancelled',
  }));

  const agent = token(['read', 'write']);
  assert.throws(
    () => runInTenant(() => mcp.agentToggleTodayTodo(agent, 'mcp_http', 'att-p0-04-cancelled', { completed: true })),
    (error: unknown) => {
      const typed = error as { status?: number; code?: string; message?: string };
      assert.equal(typed.status, 400, '非法状态转换必须是 400');
      assert.equal(typed.code, 'attempt_state_transition_invalid', '必须给出明确错误码');
      assert.ok(/终态|已取消/u.test(String(typed.message ?? '')), `拒绝原因必须是可读中文：${typed.message}`);
      return true;
    },
  );

  const after1 = attemptStateRow('att-p0-04-cancelled');
  assert.equal(after1.state, 'cancelled', '被拒绝的转换不得改动库中 state');
  assert.equal(after1.revision, 1, '被拒绝的转换不得改动 revision');

  const denied = auditLogs('shinian_toggle_today_todo')
    .filter((entry) => entry.status === 'denied' && entry.targetRef === 'attempt:att-p0-04-cancelled');
  assert.equal(denied.length, 1, '非法转换必须留下 denied 审计');
});

test('P0-04-3 已归档父笔记下的待办不得被 Agent 勾选（状态机 ctx.archived）', () => {
  insertDirect('captures', captureRow('cap-p0-04-archived', { archived_at: NOW }));
  insertDirect('attempts', attemptRow('att-p0-04-archived', {
    capture_id: 'cap-p0-04-archived',
    state: 'todo',
  }));

  assert.throws(
    () => runInTenant(() => mcp.agentToggleTodayTodo(token(['read', 'write']), 'mcp_http', 'att-p0-04-archived', {})),
    (error: unknown) => (error as { code?: string }).code === 'attempt_state_transition_invalid',
    '已归档笔记下的待办必须被状态机拒绝',
  );

  const after2 = attemptStateRow('att-p0-04-archived');
  assert.equal(after2.state, 'todo');
  assert.equal(after2.revision, 1, '被拒绝的转换不得改动 revision');
});

/* ==========================================================================
 * 3. P0-04：合法 todo↔done 行为逐字保持（回归）
 * ========================================================================== */

test('P0-04-4 合法 todo→done 仍然成功：revision+1、updated_at 刷新、审计文案不变', () => {
  insertDirect('captures', captureRow('cap-p0-04-ok'));
  insertDirect('attempts', attemptRow('att-p0-04-ok', {
    capture_id: 'cap-p0-04-ok',
    step: '把 P0-04 的状态机接入 MCP 勾选入口',
    state: 'todo',
    revision: 1,
  }));

  const agent = token(['read', 'write']);
  const result = runInTenant(() => mcp.agentToggleTodayTodo(agent, 'mcp_http', 'att-p0-04-ok', { completed: true })) as {
    id: string;
    step: string;
    state: string;
    completed: boolean;
    revision: number;
    updatedAt: number;
  };

  assert.equal(result.state, 'done', '合法勾选必须成功');
  assert.equal(result.completed, true);
  assert.equal(result.revision, 2, 'revision 必须 +1');
  assert.ok(result.updatedAt > NOW, 'updated_at 必须刷新为当前时间');

  const done = attemptStateRow('att-p0-04-ok');
  assert.equal(done.state, 'done', '库中 state 必须真的变成 done');
  assert.equal(done.revision, 2);
  assert.equal(done.updated_at, result.updatedAt, '库中 updated_at 必须与返回值一致');

  const okAudit = auditLogs('shinian_toggle_today_todo').filter((entry) => entry.status === 'ok');
  assert.equal(okAudit.length, 1, '合法勾选必须留下 ok 审计');
  assert.equal(
    okAudit[0]?.summary,
    '勾选划去完成「把 P0-04 的状态机接入 MCP 勾选入口」',
    '审计摘要文案必须逐字保持',
  );

  // 取消勾选（done→todo）同样必须合法，文案切换为「撤销恢复待办」。
  const restored = runInTenant(() =>
    mcp.agentToggleTodayTodo(agent, 'mcp_http', 'att-p0-04-ok', { completed: false })) as { state: string; revision: number };
  assert.equal(restored.state, 'todo', '取消勾选必须回到 todo');
  assert.equal(restored.revision, 3, '每次合法变更 revision 都 +1');
  assert.equal(
    auditLogs('shinian_toggle_today_todo').filter((entry) => entry.status === 'ok')[0]?.summary,
    '撤销恢复待办「把 P0-04 的状态机接入 MCP 勾选入口」',
    '取消勾选的审计文案必须逐字保持',
  );
});

test('P0-04-5 todo→in_progress→done 的 Agent 路径同样受状态机放行', () => {
  insertDirect('captures', captureRow('cap-p0-04-progress'));
  insertDirect('attempts', attemptRow('att-p0-04-progress', {
    capture_id: 'cap-p0-04-progress',
    state: 'in_progress',
  }));
  const result = runInTenant(() =>
    mcp.agentToggleTodayTodo(token(['read', 'write']), 'mcp_http', 'att-p0-04-progress', { completed: true })) as {
    state: string;
  };
  assert.equal(result.state, 'done', '进行中必须可以被勾选完成');
});

/**
 * TASK-005 回归：`interrupted`（实践中断）是**合法状态**，不是「未知状态」。
 * 旧的四态白名单会把它判成非法 → Agent 连「中断后恢复/完成」都会被 400 误拦。
 */
test('P0-04-6 interrupted 状态可被合法勾选完成与恢复（不得被误判为非法状态）', () => {
  insertDirect('captures', captureRow('cap-p0-04-interrupted'));
  insertDirect('attempts', attemptRow('att-p0-04-interrupted', {
    capture_id: 'cap-p0-04-interrupted',
    step: '中断的实验：恢复后继续',
    state: 'interrupted',
  }));
  const agent = token(['read', 'write']);

  // interrupted → done：中断之后依然可以宣布完成。
  const finished = runInTenant(() =>
    mcp.agentToggleTodayTodo(agent, 'mcp_http', 'att-p0-04-interrupted', { completed: true })) as {
    state: string;
    revision: number;
  };
  assert.equal(finished.state, 'done', 'interrupted 必须允许 → done（不得被误拒）');
  assert.equal(finished.revision, 2);

  // done → todo → interrupted（模拟再次中断）→ todo（恢复）：全程合法。
  runInTenant(() => mcp.agentToggleTodayTodo(agent, 'mcp_http', 'att-p0-04-interrupted', { completed: false }));
  exec("UPDATE attempts SET state = 'interrupted' WHERE id = ?", 'att-p0-04-interrupted');
  const resumed = runInTenant(() =>
    mcp.agentToggleTodayTodo(agent, 'mcp_http', 'att-p0-04-interrupted', { completed: false })) as { state: string };
  assert.equal(resumed.state, 'todo', 'interrupted 必须允许 → todo（恢复）');
  assert.equal(attemptStateRow('att-p0-04-interrupted').state, 'todo', '库中状态必须真的被恢复');
});

test('P0-04-7 cancelled → interrupted 必须被拒绝（终态无出边），库里仍是 cancelled', () => {
  const verdict = stateMachine.checkAttemptTransition('cancelled', 'interrupted');
  assert.equal(verdict.allowed, false, 'cancelled → interrupted 必须被拒绝');
  if (!verdict.allowed) {
    assert.equal(verdict.code, 'attempt_state_terminal');
    assert.ok(/终态/u.test(verdict.reason), `拒绝原因必须可读：${verdict.reason}`);
  }

  insertDirect('captures', captureRow('cap-p0-04-c2i'));
  insertDirect('attempts', attemptRow('att-p0-04-c2i', {
    capture_id: 'cap-p0-04-c2i',
    state: 'cancelled',
  }));
  assert.throws(
    () => runInTenant(() => mcp.agentToggleTodayTodo(token(['read', 'write']), 'mcp_http', 'att-p0-04-c2i', {})),
    (error: unknown) => (error as { code?: string }).code === 'attempt_state_transition_invalid',
    '对 cancelled 的勾选尝试必须被拒绝',
  );
  assert.equal(attemptStateRow('att-p0-04-c2i').state, 'cancelled', '被拒绝后库里必须仍是 cancelled');
});

/* ==========================================================================
 * 4. P0-06：MCP tools/call 必须先按 inputSchema 校验（-32602 且不落库）
 * ========================================================================== */

const WRITE_TOKEN = token(['read', 'write', 'delete'], 'tok-p0-06');

function rpc(method: string, params?: Record<string, unknown>) {
  return runInTenant(() =>
    mcp.handleMcpJsonRpc({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }, WRITE_TOKEN));
}

function callTool(name: string, args: Record<string, unknown>) {
  return rpc('tools/call', { name, arguments: args });
}

test('P0-06-1 content 传数字必须被拒绝为 invalid params，且绝不落库', async () => {
  const before = count('captures');
  const out = await callTool('shinian_create_note', { title: '类型错误探测', content: 12345 });

  assert.equal(out.statusCode, 200, 'JSON-RPC 的协议层错误仍是 200 + error 对象');
  const payload = out.payload as { error?: { code: number; message: string }; result?: unknown };
  assert.equal(payload.error?.code, -32602, '入参类型错误必须是 -32602 invalid params');
  assert.ok(/content/u.test(String(payload.error?.message ?? '')), `错误信息必须指名字段：${payload.error?.message}`);
  assert.equal(payload.result, undefined, 'invalid params 不得返回工具执行结果');

  assert.equal(count('captures'), before, '校验失败不得落库（旧实现会写入 "12345"）');
  assert.equal(
    rows("SELECT id FROM captures WHERE raw_text LIKE '%12345%'").length,
    0,
    '库中不得出现被静默转成字符串的 "12345"',
  );
});

test('P0-06-2 expectedRevision 传字符串必须被拒绝为 invalid params，且正文与 revision 不变', async () => {
  insertDirect('captures', captureRow('cap-p0-06-rev', { raw_text: '原始正文', revision: 3 }));

  const out = await callTool('shinian_update_note', {
    id: 'cap-p0-06-rev',
    content: '被脏输入覆盖的正文',
    expectedRevision: '3',
  });
  const payload = out.payload as { error?: { code: number; message: string } };
  assert.equal(payload.error?.code, -32602, '字符串型 expectedRevision 必须 -32602（旧实现静默丢弃后照样写库）');

  const afterRow = rows('SELECT raw_text, revision FROM captures WHERE id = ?', 'cap-p0-06-rev')[0] as {
    raw_text: string;
    revision: number;
  };
  assert.equal(afterRow.raw_text, '原始正文', '校验失败不得修改正文');
  assert.equal(afterRow.revision, 3, '校验失败不得升版');
});

test('P0-06-3 类型错误仍然 -32602（kind 传数字、limit 传字符串、completed 传数字、confirm 传字符串）', async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['shinian_list_notes', { kind: 123 }],
    ['shinian_delete_note', { id: 'cap-p0-06-rev', confirm: 'true' }],
    ['shinian_search', { query: '正文', limit: '9999' }],
    ['shinian_toggle_today_todo', { id: 'att-p0-04-ok', completed: 1 }],
  ];
  for (const [name, args] of cases) {
    const out = await callTool(name, args);
    const payload = out.payload as { error?: { code: number } };
    assert.equal(payload.error?.code, -32602, `${name} 的类型错误必须 -32602，实际 ${JSON.stringify(out.payload)}`);
  }
  assert.equal(count('captures', 'id = ?', 'cap-p0-06-rev'), 1, '被拒绝的删除不得删掉任何数据');
});

/**
 * 刻意保持兼容（不要收紧）：P0-06 只治「类型错误 → 垃圾数据」。
 * 数值越界夹取、未知枚举回落默认值、非法数组元素过滤，都是既有的**可用**行为，
 * 把它们改成 -32602 会打断本来能成功的 Agent 流程 —— 那是可用性回归，超出 P0-06 范围。
 */
test('P0-06-3b 越界数值必须夹取、未知枚举必须回落、非法数组元素必须过滤（刻意保持兼容）', async () => {
  // limit=9999 夹到上限 100、offset=-5 夹到下限 0、kind='note' 回落 'thought'
  const notes = await callTool('shinian_list_notes', { limit: 9999, offset: -5, kind: 'note' });
  const notesResult = (notes.payload as {
    result: { isError: boolean; structuredContent: { limit: number; offset: number; notes: Array<{ kind: string }> } };
  }).result;
  assert.equal(notesResult.isError, false, '越界/未知枚举不得让调用失败');
  assert.equal(notesResult.structuredContent.limit, 100, 'limit 必须被夹到声明上限 100');
  assert.equal(notesResult.structuredContent.offset, 0, 'offset 必须被夹到声明下限 0');
  assert.ok(
    notesResult.structuredContent.notes.every((note) => note.kind === 'thought'),
    '未知 kind 必须回落为 thought（旧行为）',
  );

  // types 里的非法元素被过滤掉，只剩合法实体类型
  const searched = await callTool('shinian_search', { query: '正文', types: ['capture', 'not-an-entity-type'] });
  const searchResult = (searched.payload as {
    result: { isError: boolean; structuredContent: { hits: Array<{ entityType: string }> } };
  }).result;
  assert.equal(searchResult.isError, false, '非法数组元素不得让调用失败');
  assert.ok(
    searchResult.structuredContent.hits.every((hit) => hit.entityType === 'capture'),
    '非法实体类型必须被过滤，只保留 capture',
  );

  // bucket/priority 未知值回落 afternoon/P1（业务层既有回落）
  const added = await callTool('shinian_add_today_todo', {
    title: '越界与回落兼容性检查',
    bucket: 'someday',
    priority: 'P9',
    estimatedMinutes: 30,
  });
  assert.equal((added.payload as { result: { isError: boolean } }).result.isError, false, '未知 bucket/priority 必须回落而不是拒绝');
});

test('P0-06-4 合法调用仍然成功（create_note / toggle_today_todo 走完整链路）', async () => {
  const created = await callTool('shinian_create_note', {
    title: '合法入参回归',
    content: '这条正文是合法字符串，必须写入成功。',
  });
  const result = (created.payload as { result: { isError: boolean; structuredContent: { note: { id: string } } } }).result;
  assert.equal(result.isError, false, '合法调用必须成功');
  const noteId = result.structuredContent.note.id;
  assert.equal(count('captures', 'id = ?', noteId), 1, '合法调用必须真的落库');

  insertDirect('attempts', attemptRow('att-p0-06-ok', { state: 'todo' }));
  const toggled = await callTool('shinian_toggle_today_todo', { id: 'att-p0-06-ok', completed: true });
  const toggleResult = (toggled.payload as {
    result: { isError: boolean; structuredContent: { state: string; completed: boolean } };
  }).result;
  assert.equal(toggleResult.isError, false, '合法勾选必须成功');
  assert.equal(toggleResult.structuredContent.state, 'done');
  assert.equal(attemptStateRow('att-p0-06-ok').state, 'done');
});

test('P0-06-5 未声明的额外字段按现状忽略（向后兼容），未知工具仍是工具级错误', async () => {
  const out = await callTool('shinian_get_today_overview', { timezone: 'Asia/Shanghai', bogusExtra: { a: 1 } });
  const payload = out.payload as { error?: { code: number }; result?: { isError: boolean } };
  assert.equal(payload.error, undefined, '未声明的额外字段不得导致拒绝（旧行为是忽略）');
  assert.equal(payload.result?.isError, false, '额外字段不得影响正常执行');

  const unknown = await callTool('shinian_not_a_tool', {});
  const unknownPayload = unknown.payload as { result?: { isError: boolean; content: Array<{ text: string }> } };
  assert.equal(unknownPayload.result?.isError, true, '未知工具必须保持工具级错误（沿用既有封装）');
  assert.ok(/unknown_tool/u.test(String(unknownPayload.result?.content?.[0]?.text ?? '')), '未知工具错误码必须保持 unknown_tool');
});

/**
 * 安全属性（B3-07 删除审计链）：缺 `confirm` 是**业务语义**，不是参数类型错误。
 * 协议层若把它拦成 -32602，一次真实的未确认删除尝试就不再留 denied 记录 —— 那是安全回归。
 * 因此 `confirm` 在 zod 里是 optional，缺省必须真的走到业务层。
 */
test('P0-06-5b 缺 confirm 必须落到业务层：delete_confirmation_required + denied 审计，且不删除', async () => {
  insertDirect('captures', captureRow('cap-p0-06-noconfirm', { raw_text: '未确认的删除必须留痕' }));

  const out = await callTool('shinian_delete_note', { id: 'cap-p0-06-noconfirm' });
  const payload = out.payload as {
    error?: unknown;
    result: { isError: boolean; content: Array<{ text: string }> };
  };
  assert.equal(payload.error, undefined, '缺 confirm 是业务语义，不得被协议层拦成 -32602');
  assert.equal(payload.result.isError, true, '未确认的物理删除必须失败');
  const body = JSON.parse(payload.result.content[0]?.text ?? '{}') as { error?: string };
  assert.equal(body.error, 'delete_confirmation_required', '必须保持原有业务错误码');

  assert.equal(count('captures', 'id = ?', 'cap-p0-06-noconfirm'), 1, '未确认的删除不得删掉任何数据');

  const denied = auditLogs('shinian_delete_note').filter((entry) => entry.status === 'denied');
  assert.equal(denied.length, 1, '未确认的物理删除必须留下 denied 审计（B3-07 删除审计链不得被协议层切断）');
  assert.equal(denied[0]?.targetRef, 'capture:cap-p0-06-noconfirm');
  assert.ok(/confirm/u.test(String(denied[0]?.summary ?? '')), '审计摘要必须说明是缺少 confirm 被阻断');
});

/**
 * 同一原则的横向检查：**凡是业务层已有明确错误码的必填字段，协议层都不抢拦**。
 * 缺字段是「业务语义缺参数」，业务层给的中文错误码更可执行（且部分带审计）。
 */
test('P0-06-5c 其它必填字段缺失同样落到业务层错误码，而不是被协议层拦成 -32602', async () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['shinian_search', {}, 'query_required'],
    ['shinian_get_note', {}, 'id_required'],
    ['shinian_create_note', {}, 'content_required'],
    ['shinian_add_today_todo', {}, 'title_required'],
    ['shinian_create_topic', {}, 'invalid_title'],
    ['shinian_upsert_diary', { bodyMarkdown: '只有正文没有日期' }, 'invalid_date_key'],
  ];
  for (const [name, args, expectedCode] of cases) {
    const out = await callTool(name, args);
    const payload = out.payload as {
      error?: { code: number };
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(payload.error, undefined, `${name} 的缺字段不得被协议层拦成 -32602`);
    assert.equal(payload.result.isError, true, `${name} 缺必填字段必须失败`);
    const body = JSON.parse(payload.result.content[0]?.text ?? '{}') as { error?: string };
    assert.equal(body.error, expectedCode, `${name} 必须保持业务层错误码 ${expectedCode}`);
  }
});

test('P0-06-6 经真实 HTTP /mcp 端点校验：invalid params 仍是 JSON-RPC -32602', async () => {
  const app = Fastify({ logger: false });
  app.decorateRequest('agentToken', null);
  app.decorateRequest('session', null);
  app.addHook('onRequest', async (req) => {
    enterTenantContext();
    (req as unknown as { agentToken: unknown }).agentToken = WRITE_TOKEN;
  });
  registerMcpServerRoutes(app);
  await app.ready();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/mcp',
      payload: {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'shinian_create_note', arguments: { content: ['数组不是字符串'] } },
      },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { error?: { code: number; message: string } };
    assert.equal(body.error?.code, -32602, 'HTTP 链路上的 invalid params 必须是 -32602');
  } finally {
    await app.close();
  }
});

test('P0-06-7 校验发生在作用域判定之前不影响鉴权：只读令牌仍被 403 拒绝', async () => {
  insertDirect('captures', captureRow('cap-p0-06-scope', { raw_text: '只读令牌不得改写' }));
  const readOnly = token(['read'], 'tok-p0-06-read');
  const out = runInTenant(() =>
    mcp.handleMcpJsonRpc(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'shinian_update_note', arguments: { id: 'cap-p0-06-scope', content: '越权正文' } },
      },
      readOnly,
    ),
  );
  const payload = (await out).payload as { result: { isError: boolean; content: Array<{ text: string }> } };
  assert.equal(payload.result.isError, true, '只读令牌的写操作必须失败');
  assert.ok(/insufficient_scope/u.test(String(payload.result.content[0]?.text ?? '')), '必须仍是 insufficient_scope');
  assert.equal(
    (rows('SELECT raw_text FROM captures WHERE id = ?', 'cap-p0-06-scope')[0] as { raw_text: string }).raw_text,
    '只读令牌不得改写',
    '越权写入不得落库',
  );
  // 明确清理：避免本用例影响其它用例对 attempts/captures 的计数假设
  exec('DELETE FROM captures WHERE id = ?', 'cap-p0-06-scope');
});
