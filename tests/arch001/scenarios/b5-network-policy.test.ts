/**
 * ARCH-001B · B5：桌面与 Web 的网络能力策略必须统一。
 *
 * 五个能力各自独立授权：本机模型 / 远程模型 / 外部研究 / 网页访问 / 远端同步。
 * 旧实现的两个真实缺陷：
 *   1. Web 模式**完全忽略**用户授权（`maxLevel` 恒为 3），所以「在 Web 里关掉联网研究」不生效；
 *   2. 远端同步借用 `research` 能力，导致「关研究 = 掐同步」「开研究 = 静默授予同步出网」。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeHarness, runInTenant } from '../_harness.ts';

const policy = await import('../../../src/core/networkPolicy.ts');
const runtime = await import('../../../src/core/runtimeState.ts');
const settings = await import('../../../src/server/workspaceSettings.ts');

const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

after(() => {
  policy.setNetworkGrants(policy.DEFAULT_NETWORK_GRANTS);
  runtime.setOfflineOnly(false);
  closeHarness();
});

function resetGrants(over: Partial<typeof policy.DEFAULT_NETWORK_GRANTS> = {}) {
  policy.setNetworkGrants({ ...policy.DEFAULT_NETWORK_GRANTS, ...over });
}

test('B5-01 五个能力各自映射到独立授权开关（本机/远程/研究/网页/同步）', () => {
  const caps = Object.keys(policy.NETWORK_LEVEL_OF).sort();
  assert.deepEqual(
    caps,
    ['local-model', 'remote-model', 'remote-sync', 'research', 'web-access'],
    '能力分类必须覆盖：本机模型、远程模型、外部研究、网页访问、远端同步',
  );
  for (const capability of caps) {
    assert.ok(
      (policy.GRANT_OF as Record<string, string>)[capability],
      `能力 ${capability} 必须有唯一对应的授权开关（否则判定与展示会漂移）`,
    );
  }
});

test('B5-02 关闭联网研究后，Web 与桌面两种运行时都必须拒绝（Web 不再忽略授权）', () => {
  for (const mode of ['web', 'desktop'] as const) {
    resetGrants();
    runtime.setRuntimeMode(mode);
    runtime.setOfflineOnly(false);
    policy.setNetworkGrants({ allowResearch: false, allowWebAccess: false });

    const decision = policy.authorizeOutbound({ url: 'https://api.github.com/search/repositories?q=x', capability: 'research' });
    assert.equal(
      decision.allowed,
      false,
      `${mode} 模式下关闭联网研究后仍放行外部检索——这正是「用户以为关了、实际还在出网」`,
    );
    assert.equal(
      (decision as { code?: string }).code,
      'network_level_not_granted',
      `${mode} 模式必须返回明确的未授权码`,
    );

    const view = runInTenant(() => settings.networkSettingsView());
    assert.equal(view.capabilities.research.allowed, false, `${mode} 模式的展示必须与判定一致`);
  }
});

test('B5-03 远端同步与联网研究使用独立授权（关研究不得掐同步，关同步不得影响研究）', () => {
  runtime.setRuntimeMode('desktop');
  runtime.setOfflineOnly(false);

  // 关研究、保留同步
  resetGrants({ allowResearch: false, allowWebAccess: false });
  const syncStillAllowed = policy.authorizeOutbound({ url: 'https://sync.example.com/api/agent/v1/sync/push', capability: 'remote-sync' });
  assert.equal(syncStillAllowed.allowed, true, '关闭联网研究不得连带掐断多端同步（旧实现把它们绑在一起）');

  // 关同步、保留研究
  resetGrants({ allowRemoteSync: false });
  const researchStillAllowed = policy.authorizeOutbound({ url: 'https://api.github.com/search/repositories?q=x', capability: 'research' });
  assert.equal(researchStillAllowed.allowed, true, '关闭远端同步不得影响联网研究');
  const syncDenied = policy.authorizeOutbound({ url: 'https://sync.example.com/api/agent/v1/sync/pull', capability: 'remote-sync' });
  assert.equal(syncDenied.allowed, false, '关闭远端同步后必须拒绝同步出网');
});

test('B5-04 严格离线模式拥有最高优先级：即使全部授权打开也一律阻断非回环', () => {
  for (const mode of ['web', 'desktop'] as const) {
    resetGrants();
    runtime.setRuntimeMode(mode);
    runtime.setOfflineOnly(true);
    for (const capability of ['remote-model', 'research', 'web-access', 'remote-sync'] as const) {
      const decision = policy.authorizeOutbound({ url: 'https://example.com/x', capability });
      assert.equal(decision.allowed, false, `${mode}/${capability}: 离线模式下不得出网`);
      assert.equal(
        (decision as { code?: string }).code,
        'desktop_offline_remote_blocked',
        `${mode}/${capability}: 离线拒绝必须先于等级拒绝（错误码不得漂移）`,
      );
    }
    // 回环仍然允许（本机模型属于离线可用能力）
    const loopback = policy.authorizeOutbound({ url: 'http://127.0.0.1:11434/v1/chat', capability: 'local-model' });
    assert.equal(loopback.allowed, true, `${mode}: 离线模式必须保留本机模型`);
  }
});

test('B5-05 判定、执行、展示三者同源（避免「显示开着、实际拒绝」）', () => {
  resetGrants({ allowResearch: false, allowWebAccess: false, allowRemoteSync: true });
  runtime.setRuntimeMode('desktop');
  runtime.setOfflineOnly(false);

  const resolved = policy.resolveNetworkPolicy();
  const view = runInTenant(() => settings.networkSettingsView());

  for (const capability of ['local-model', 'remote-model', 'research', 'web-access', 'remote-sync'] as const) {
    const decision = policy.authorizeOutbound({
      url: capability === 'local-model' ? 'http://127.0.0.1:1234/v1' : 'https://example.com/x',
      capability,
    });
    assert.equal(
      decision.allowed,
      resolved.capabilities[capability].allowed,
      `${capability}: authorizeOutbound 与 resolveNetworkPolicy 结论必须一致`,
    );
    assert.deepEqual(
      view.capabilities[capability],
      resolved.capabilities[capability],
      `${capability}: 前端展示的结论必须与判定完全一致`,
    );
  }
});

test('B5-06 README 的网络默认值必须与实际配置一致', () => {
  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  // 实际默认：L1/L2/L3 全部默认授权（见 DEFAULT_NETWORK_GRANTS），严格离线时才收紧。
  assert.equal(policy.DEFAULT_NETWORK_GRANTS.allowResearch, true, '代码里 L3 研究默认是开启的');
  assert.equal(
    /L3 联网研究(默认关闭|与第三方 MCP 执行在桌面壳层默认硬关闭)/.test(readme),
    false,
    'README 仍声称「L3 联网研究默认关闭/硬关闭」，与实际默认授权（开启）不一致，必须修正',
  );
  assert.ok(
    readme.includes('L3 联网研究默认开启'),
    'README 必须明确写出「L3 联网研究默认开启、可在设置中关闭、严格离线时强制阻断」',
  );
});
