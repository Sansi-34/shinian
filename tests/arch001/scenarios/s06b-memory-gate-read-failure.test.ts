/**
 * 场景 6b：长期记忆设置**读取失败**时的授权判定（**当前失败**）。
 *
 * 这是 P0-01 出站授权门禁的地基：`assistMemoryGate()` → `effectiveMemoryAllowed()` →
 * `longTermMemoryEnabled()` → `readRaw()`。
 *
 * 当前实现（`src/server/workspaceSettings.ts`）：
 *   ```ts
 *   function readRaw(key) {
 *     try { ... } catch { return null; }     // ← 任何读取异常都被吞成 null
 *   }
 *   export function longTermMemoryEnabled() {
 *     const raw = readRaw(KEY);
 *     if (raw === null) return true;         // ← null 被当成「开启」
 *     ...
 *   }
 *   ```
 * ⇒ **数据库读不出来 = 记忆授权被判定为「开启」**。这是 fail-open：
 *   库损坏 / 表缺失 / 迁移未完成 / 磁盘错误时，用户「关闭长期记忆」的选择被静默推翻，
 *   记忆派生内容照样可以出站。
 *
 * 正确语义（与本仓库其它门禁一致）：读不出来就按「关闭」处理（fail-closed）——
 * 「证明不了用户同意」不等于「用户同意」。
 *
 * 修复方向（ARCH-001B）：`readRaw` 区分「键不存在」与「读取失败」；
 * 读取失败时 `longTermMemoryEnabled()` 返回 false，并向上暴露可观测的错误码。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeHarness, runInTenant, tenant } from '../_harness.ts';

const { longTermMemoryEnabled } = await import('../../../src/server/workspaceSettings.ts');
const { assistMemoryGate } = await import('../../../src/server/aiProvider.ts');

after(closeHarness);

test('SC-06b 设置表读取失败时必须 fail-closed（当前 fail-open）', () => {
  // 模拟「读取失败」：把设置表临时改名，使 SELECT 直接抛错（等价于库损坏 / 迁移未完成）。
  // 用事务包住，断言前回滚，保证不污染其它用例。
  runInTenant(() => tenant.exec('BEGIN'));
  let rawEnabled: boolean | null = null;
  let gateAllowed: boolean | null = null;
  try {
    runInTenant(() => tenant.exec('ALTER TABLE workspace_settings RENAME TO workspace_settings_broken'));
    rawEnabled = runInTenant(() => longTermMemoryEnabled());
    gateAllowed = runInTenant(() => assistMemoryGate({}).allowed);
  } finally {
    runInTenant(() => tenant.exec('ROLLBACK'));
  }

  assert.equal(
    rawEnabled,
    false,
    'workspace_settings 读取失败时，longTermMemoryEnabled() 必须返回 false（fail-closed）。'
      + `当前返回 ${String(rawEnabled)}：readRaw 把异常吞成 null，null 又被当作「开启」，`
      + '于是库一坏，用户关掉的长期记忆就自动重新打开。',
  );
  assert.equal(
    gateAllowed,
    false,
    'assistMemoryGate({}).allowed 在设置读取失败时必须为 false，否则记忆派生内容可以出站（P0-01 门禁失效）。',
  );
});
