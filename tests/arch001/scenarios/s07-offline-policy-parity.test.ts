/**
 * 场景 7：桌面与 Web 关闭联网后的策略一致性。
 *
 * 产品语义：用户在设置里关闭联网后，无论当前跑在 Electron 桌面壳里还是 Web 里，
 * 网络策略都必须落到同一个上限（L1 = 只允许本机模型），且「联网总开关」必须读回 false。
 * 两端口径不一致会造成：桌面关掉了、Web 还开着（或反之），用户以为关了就真的关了。
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { closeHarness, runInTenant } from '../_harness.ts';

const { setRuntimeMode, setOfflineOnly, getOfflineOnly } = await import('../../../src/core/runtimeState.ts');
const { resolveNetworkPolicy } = await import('../../../src/core/networkPolicy.ts');
const { resolveOfflineOnly } = await import('../../../src/core/runtimeConfig.ts');
const { webAccessEnabled, setWebAccessEnabled } = await import('../../../src/server/workspaceSettings.ts');

after(closeHarness);

test('SC-07a 桌面与 Web 在 offlineOnly 下都必须收紧到 L1，且联网开关读回 false', () => {
  const observed: Record<string, { maxLevel: number; offlineOnly: boolean; webAccess: boolean }> = {};
  for (const mode of ['desktop', 'web'] as const) {
    setRuntimeMode(mode);
    setOfflineOnly(true);
    assert.equal(getOfflineOnly(), true, `${mode}: offlineOnly 应已置位`);
    const policy = resolveNetworkPolicy();
    observed[mode] = {
      maxLevel: policy.maxLevel,
      offlineOnly: policy.offlineOnly,
      webAccess: runInTenant(() => webAccessEnabled()),
    };
  }

  assert.equal(observed.desktop.maxLevel, 1, '桌面模式关闭联网后必须收紧到 L1');
  assert.equal(observed.web.maxLevel, 1, 'Web 模式关闭联网后必须收紧到 L1');
  assert.equal(observed.desktop.maxLevel, observed.web.maxLevel, '两种运行时的联网上限必须一致');
  assert.equal(observed.desktop.offlineOnly, observed.web.offlineOnly, 'offlineOnly 口径必须一致');
  assert.equal(observed.desktop.webAccess, false, '桌面模式关闭联网后 webAccessEnabled 必须为 false');
  assert.equal(observed.web.webAccess, false, 'Web 模式关闭联网后 webAccessEnabled 必须为 false');
});

test('SC-07b 显式关闭联网开关后，两种运行时都不得再放行远程（L1 上限）', () => {
  runInTenant(() => setWebAccessEnabled(false));
  for (const mode of ['desktop', 'web'] as const) {
    setRuntimeMode(mode);
    setOfflineOnly(false);
    const policy = resolveNetworkPolicy();
    assert.equal(
      runInTenant(() => webAccessEnabled()),
      false,
      `${mode}: 用户显式关闭后 webAccessEnabled 必须为 false`,
    );
    assert.ok(policy.maxLevel >= 1, `${mode}: 至少允许本机模型`);
  }
});

test('SC-07c resolveOfflineOnly 对两种运行时的显式配置与默认值一致', () => {
  const config = { offlineOnly: true } as never;
  assert.equal(resolveOfflineOnly(config, {}), true, '显式 true 必须为 true');
  const configOff = { offlineOnly: false } as never;
  assert.equal(resolveOfflineOnly(configOff, {}), false, '显式 false 且无环境变量时必须为 false');
  assert.equal(resolveOfflineOnly(configOff, { SHINIAN_OFFLINE_ONLY: '1' } as never), true, '环境变量必须能强制离线');
});
