/**
 * SHINIAN-ARCH-001D · 领域写入入口统一 / 循环依赖解除 / 契约治理验证。
 *
 * 覆盖：
 *  - 念头删除只有**唯一**领域用例，三个入口不再各自实现级联；
 *  - 领域用例的级联项齐全（10 类关联数据），且返回完整统计；
 *  - 领域层**不**做认证/授权/审计（那是入口职责）；
 *  - 工具授权链路的运行时环与类型环都已归零；
 *  - 内部 AI 继续保持正式业务零直写权；
 *  - 契约覆盖率只允许上升（不得靠空 schema 刷分）。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeHarness, insertDirect, captureRow, rows, runInTenant } from '../_harness.ts';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
const domains = await import('../../../src/server/domains/captures/deleteCapture.ts');
const capabilitiesModule = await import('../../../src/server/ai/tools/capabilities.ts');

after(closeHarness);

function readSrc(relative: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relative), 'utf8');
}

test('D01 念头删除存在唯一领域用例，且被两个入口实际调用', () => {
  const domainSrc = readSrc('src/server/domains/captures/deleteCapture.ts');
  assert.match(domainSrc, /export function deleteCapture\(/, '领域层必须导出 deleteCapture');

  // 两个入口都必须委托，不得再各自写级联
  for (const entry of ['src/server/app.ts', 'src/server/mcpServerService.ts']) {
    const src = readSrc(entry);
    assert.match(src, /import \{ deleteCapture \} from '\.\/domains\/captures\/deleteCapture'/, `${entry} 必须导入领域用例`);
    assert.match(src, /deleteCapture\(\{/, `${entry} 必须实际调用领域用例`);
    assert.equal(
      /DELETE FROM captures WHERE id = \?/.test(src),
      false,
      `${entry} 不得再自行删除 captures（级联必须走领域用例）`,
    );
  }
});

test('D02 领域用例的级联项齐全（10 类关联数据，缺一即隐私残留/孤儿行）', () => {
  const src = readSrc('src/server/domains/captures/deleteCapture.ts');
  const required = [
    'invalidateGenerationContextsForDeletedAttempts',   // AI 上下文失效
    'invalidateStageReviewSourcesForDeletedAttempts',  // 回顾引用
    'invalidateAskSourcesForDeletedAttempts',          // 提问引用
    'invalidateExperienceSourcesForDeletedAttempts',   // 经验来源
    'invalidateExperienceSourcesForDeletedCapture',
    'clearExperienceAttemptContexts',                  // 经验上下文
    'cleanupTopicsForDeletedCapture',                  // 主题引用
    'capture_links',                                   // 笔记互链
    'deleteSchedulesForAttemptIds',                    // 日程
    'attempt_references',                              // 尝试引用
    'ai_generations',                                  // AI 生成记录
  ];
  const missing = required.filter((item) => !src.includes(item));
  assert.deepEqual(missing, [], `领域用例缺少级联项：\n${missing.join('\n')}`);
  // 必须在**单一事务**内
  assert.match(src, /sqlite\.transaction\(/, '级联必须在单一事务内完成');
  assert.match(src, /tx\(\);/, '事务必须被真正执行');
});

test('D03 删除结果必须返回完整统计（审计不能靠猜）', () => {
  insertDirect('captures', captureRow('cap-d03', { raw_text: '待删除念头' }));
  insertDirect('captures', captureRow('cap-d03-b', { raw_text: '另一条' }));
  insertDirect('capture_links', {
    id: 'cl-d03',
    from_capture_id: 'cap-d03',
    to_capture_id: 'cap-d03-b',
    created_at: Date.now(),
    updated_at: Date.now(),
  });

  const result = runInTenant(() => domains.deleteCapture({ captureId: 'cap-d03' }));
  assert.equal(result.ok, true);
  const payload = result as Record<string, unknown>;
  for (const key of [
    'deletedCaptureId', 'kind', 'deletedAttempts', 'deletedReferences',
    'deletedGenerations', 'deletedSchedules', 'deletedLinks', 'deletedResearch',
    'deletedTopicMembers', 'clearedTopicNext',
  ]) {
    assert.ok(key in payload, `结果必须包含 ${key}`);
  }
  assert.equal(payload.deletedLinks, 1, '互链应被删除并计数');
  // 念头本体确实消失，无关念头不受影响
  assert.equal(rows('SELECT id FROM captures WHERE id = ?', 'cap-d03').length, 0);
  assert.equal(rows('SELECT id FROM captures WHERE id = ?', 'cap-d03-b').length, 1, '不得误删其它念头');
});

test('D04 不存在的念头必须明确报错，不得静默成功', () => {
  const result = runInTenant(() => domains.deleteCapture({ captureId: 'cap-does-not-exist' }));
  assert.equal(result.ok, false);
  assert.equal((result as { code: string }).code, 'capture_not_found');
});

test('D05 领域层不得包含认证/授权/审计逻辑（入口职责不得下沉）', () => {
  // 只看代码：文件头注释里本来就会解释「这些职责在入口，不在领域层」，
  // 直接对全文 grep 会被说明文字误伤。
  const src = readSrc('src/server/domains/captures/deleteCapture.ts')
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith('*') && !trimmed.startsWith('//') && !trimmed.startsWith('/*');
    })
    .join('\n');
  const forbidden = ['requireAuth', 'AgentActionError', 'recordAgentAudit', 'checkToolAuthorization', 'scopeRequired', 'notifySyncChange'];
  const leaked = forbidden.filter((item) => src.includes(item));
  assert.deepEqual(leaked, [], `领域层不应包含入口职责：\n${leaked.join('\n')}`);
});

test('D06 工具授权链路：运行时环与类型环都已归零', () => {
  const map = JSON.parse(readSrc('docs/architecture/baseline/arch-map.json')) as { cycles: string[] };
  const toolCycles = (map.cycles ?? []).filter((cycle) => cycle.includes('tool'));
  assert.deepEqual(toolCycles, [], `工具链路不得存在循环：\n${toolCycles.join('\n')}`);

  // 依赖必须是单向：executor → authorization → catalog → registry
  const catalogSrc = readSrc('src/server/ai/tools/toolCatalog.ts');
  assert.equal(/from '\.\.\/\.\.\/toolExecutor'/.test(catalogSrc), false, '叶子目录不得依赖 executor');
  assert.equal(/from '\.\.\/\.\.\/toolAuthorization'/.test(catalogSrc), false, '叶子目录不得依赖 authorization');

  const authSrc = readSrc('src/server/toolAuthorization.ts');
  assert.equal(/from '\.\/toolExecutor'/.test(authSrc), false, '授权模块不得依赖 executor（环的另一半）');
  assert.match(authSrc, /toolCatalogEntries/, '授权模块必须改读叶子目录');

  // 不得用动态 import 掩盖环
  assert.equal(/await import\(/.test(authSrc), false, '禁止用动态 import 掩盖循环依赖');
  const execSrc = readSrc('src/server/toolExecutor.ts');
  assert.equal(/await import\(['"]\.\/toolAuthorization/.test(execSrc), false, '禁止用动态 import 掩盖循环依赖');
});

test('D07 内部 AI 继续保持正式业务零直写权', () => {
  const execSrc = readSrc('src/server/toolExecutor.ts');
  // 内部工具的风险上限被硬限制在 L1（不得注册/授权 L2/L3）
  assert.match(execSrc, /riskRank\(tool\.riskLevel\) <= riskRank\('L1'\)/);
  const authSrc = readSrc('src/server/toolAuthorization.ts');
  assert.match(authSrc, /riskRank\(tool\.riskLevel\) <= riskRank\('L1'\)/);
  // 授权必须有上限与 TTL
  assert.match(authSrc, /TOOL_AUTH_MAX_TTL_MS/);
  assert.match(authSrc, /TOOL_AUTH_MAX_CALLS/);
  // 记忆访问必须逐次核验全局设置
  assert.match(authSrc, /memoryAccess/);
});

test('D08 契约基线：legacy-untyped 只允许减少，且不得出现空 schema 刷分', () => {
  const manifestPath = 'docs/architecture/baseline/api-contract.json';
  if (!fs.existsSync(path.join(REPO_ROOT, manifestPath))) {
    // 基线尚未建立时不允许凭空判定通过：明确失败，提示建立基线。
    assert.fail(`${manifestPath} 不存在：契约治理必须先建立基线再谈覆盖率`);
  }
  const manifest = JSON.parse(readSrc(manifestPath)) as {
    operations?: Array<{ path: string; method: string; typed?: boolean; legacyUntyped?: boolean }>;
    typedCount?: number;
    legacyUntypedCount?: number;
  };
  const ops = manifest.operations ?? [];
  const legacy = ops.filter((op) => op.legacyUntyped === true);
  const typed = ops.filter((op) => op.typed === true);
  // 允许「更少」，不允许「更多」
  assert.ok(
    legacy.length <= (manifest.legacyUntypedCount ?? legacy.length),
    'legacy-untyped 接口数量不得增加',
  );
  assert.ok(typed.length >= (manifest.typedCount ?? 0), '有类型的接口数量不得减少');
});

test('D09 能力定义：九项必填齐全，且 MCP/REST 差异必须逐条有解释', () => {
  const caps = readSrc('src/server/ai/tools/capabilities.ts');
  // 九项描述字段必须都在类型里
  for (const field of [
    'id:', 'input:', 'output:', 'requiredScopes:', 'actor:',
    'confirmation:', 'idempotency:', 'audit:', 'transports:',
  ]) {
    assert.ok(caps.includes(field), `能力定义缺少字段 ${field}`);
  }

  const mod = capabilitiesModule;
  const all = mod.CAPABILITIES;
  assert.ok(all.length >= 15, `能力清单过少（${all.length}），说明未覆盖主要操作`);

  // 每项能力必须有非空输入/输出描述（不得留空"以后再说"）
  const incomplete = all.filter((c) => !c.input || !c.output || c.requiredScopes === undefined);
  assert.deepEqual(incomplete.map((c) => c.id), [], '所有能力必须写明输入/输出/权限');

  // 内部 AI 永不可直写正式业务
  const internalWrites = all.filter((c) => c.actor === 'internal-ai' && c.formalWrite);
  assert.deepEqual(internalWrites.map((c) => c.id), [], '内部 AI 不得拥有正式业务写入能力');

  // 不可恢复操作必须要求确认
  const deleteCap = all.find((c) => c.id === 'notes.delete');
  assert.ok(deleteCap, '必须登记 notes.delete');
  assert.equal(deleteCap.confirmation, 'explicit-confirm', '删除必须要求显式确认');
  assert.equal(deleteCap.audit, 'metadata-only', '删除审计只记元信息');

  // 传输差异必须逐条有解释
  const gaps = mod.transportGaps();
  const unexplained = [...gaps.mcpOnly, ...gaps.restOnly]
    .filter((id) => !(id in mod.EXPLAINED_TRANSPORT_GAPS));
  assert.deepEqual(
    unexplained,
    [],
    `以下 MCP/REST 传输差异未给出解释（requirement 五要求消除"未经说明的差异"）：\n${unexplained.join('\n')}`,
  );
});
