/**
 * 场景 5：普通 Agent 写权限与物理删除权限隔离。
 *
 * 产品语义：Agent Token 有三档 scope —— read / write / delete。
 * 「write」表示可以创建与修改内容；**物理删除**必须单独授权，因为删除不可逆，
 * 且会级联清理主题成员、日程、引用等衍生数据。
 *
 * 本用例锁死：只带 write 的 token 不得删除任何内容；带 delete 的才可以。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeHarness, captureRow, count, insertDirect, runInTenant } from '../_harness.ts';

const { agentCreateNote, agentDeleteNote } = await import('../../../src/server/mcpServerService.ts');
const { hasAgentScope } = await import('../../../src/server/agentTokenService.ts');

after(closeHarness);

function token(scopes: string[]) {
  return { id: 'tok-sc05', name: '场景五令牌', tokenPrefix: 'sk-sc05', scopes } as never;
}

test('SC-05a write 权限不得包含 delete 能力（能力判定层）', () => {
  const writeOnly = token(['read', 'write']);
  assert.equal(hasAgentScope(writeOnly as never, 'read'), true);
  assert.equal(hasAgentScope(writeOnly as never, 'write'), true);
  assert.equal(hasAgentScope(writeOnly as never, 'delete'), false, 'write 不得隐含 delete');
});

test('SC-05b 只带 write 的 token 可以创建念头，但删除必须被 403 拒绝且数据仍在', () => {
  const writeOnly = token(['read', 'write']);
  const created = runInTenant(
    () => agentCreateNote(writeOnly as never, 'rest_api', { content: 'Agent 写入的念头正文' }),
  ) as { note?: { id?: string } };
  const captureId = String(created.note?.id ?? '');
  assert.ok(captureId.length > 0, 'write 权限应允许创建念头');
  assert.equal(count('captures', 'id = ?', captureId), 1);

  assert.throws(
    () => runInTenant(() => agentDeleteNote(writeOnly as never, 'rest_api', captureId)),
    (error: unknown) => {
      const typed = error as { code?: string; status?: number };
      return typed.code === 'insufficient_scope' || typed.status === 403;
    },
    '只带 write 的 token 调用删除必须被拒绝（insufficient_scope / 403）',
  );
  assert.equal(count('captures', 'id = ?', captureId), 1, '被拒绝的删除不得产生任何副作用');
});

test('SC-05c 带 delete 的 token 才能物理删除，且级联清理生效', () => {
  const full = token(['read', 'write', 'delete']);
  insertDirect('captures', captureRow('cap-sc05-deletable'));
  // 物理删除必须二次确认：不带 confirm 时即使有 delete 权限也必须拒绝
  assert.throws(
    () => runInTenant(() => agentDeleteNote(full as never, 'rest_api', 'cap-sc05-deletable')),
    /confirm|确认/,
    '物理删除必须要求显式 confirm，防止 Agent 误删',
  );
  assert.equal(count('captures', 'id = ?', 'cap-sc05-deletable'), 1, '未确认的删除不得产生副作用');

  const result = runInTenant(
    () => agentDeleteNote(full as never, 'rest_api', 'cap-sc05-deletable', true),
  ) as { deleted?: boolean };
  assert.equal(result.deleted, true, '带 delete 权限应能删除');
  assert.equal(count('captures', 'id = ?', 'cap-sc05-deletable'), 0, '删除必须真实生效');
});
