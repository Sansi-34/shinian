/**
 * 桌面端 AI 模型联网策略与 Base URL 智能规范化单元测试。
 *
 * 覆盖：
 *  1. 桌面模式默认不再硬编码强制离线，允许连接用户主动配置的云端/本机模型；
 *  2. 显式设置 `offlineOnly: true` 或 `SHINIAN_OFFLINE_ONLY=1` 时仍严格拦截非回环远程地址；
 *  3. Base URL 智能规范化：纯根域名自动补 `/v1`，明确版本路径（如火山 `/api/v3`、智谱 `/api/paas/v4`、
 *     Gemini `/v1beta/openai`）原样保留，并正确剥离 `/chat/completions`。
 */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resolveOfflineOnly, validateRuntimeConfig, type RuntimeConfig } from '../../src/core/runtimeConfig.ts';
import { setOfflineOnly, setRuntimeMode } from '../../src/core/runtimeState.ts';
import { authorizeOutbound } from '../../src/core/networkPolicy.ts';
import { validateAndNormalizeBaseUrl } from '../../src/server/aiSettings.ts';

function makeDesktopConfig(offlineOnly?: boolean): RuntimeConfig {
  return {
    runtimeMode: 'desktop',
    desktopToken: 'a'.repeat(64),
    ...(offlineOnly === undefined ? {} : { offlineOnly }),
    database: {
      controlDbPath: 'C:\\temp\\control.sqlite',
      tenantDbPath: 'C:\\temp\\tenant.sqlite',
      resourceDir: 'C:\\temp\\attachments',
      backupDir: 'C:\\temp\\backups',
      migrationsDir: 'C:\\temp\\migrations',
      controlMigrationsDir: 'C:\\temp\\control-migrations',
    },
  };
}

afterEach(() => {
  setRuntimeMode(null);
  setOfflineOnly(false);
});

test('桌面模式默认 offlineOnly=false 且通过 validateRuntimeConfig；显式开启才强制离线', () => {
  const defaultCfg = makeDesktopConfig(false);
  assert.doesNotThrow(() => validateRuntimeConfig(defaultCfg));
  assert.equal(resolveOfflineOnly(defaultCfg, {}), false);

  assert.equal(resolveOfflineOnly(makeDesktopConfig(true), {}), true);
  assert.equal(resolveOfflineOnly(makeDesktopConfig(false), { SHINIAN_OFFLINE_ONLY: '1' }), true);
});

test('桌面模式默认放行用户配置的远程模型（L2）与本机模型（L1），严格离线模式仍阻断远程', () => {
  setRuntimeMode('desktop');
  setOfflineOnly(false);

  const remote = authorizeOutbound({ url: 'https://api.deepseek.com/v1/chat/completions', capability: 'remote-model' });
  assert.equal(remote.allowed, true);

  const local = authorizeOutbound({ url: 'http://127.0.0.1:11434/v1/chat/completions', capability: 'local-model' });
  assert.equal(local.allowed, true);

  // 开启严格离线后，远程仍必须阻断，本机回环仍允许
  setOfflineOnly(true);
  const blocked = authorizeOutbound({ url: 'https://api.deepseek.com/v1/chat/completions', capability: 'remote-model' });
  assert.equal(blocked.allowed, false);
  if (!blocked.allowed) assert.equal(blocked.code, 'desktop_offline_remote_blocked');

  const localOffline = authorizeOutbound({ url: 'http://127.0.0.1:11434/v1/models', capability: 'remote-model' });
  assert.equal(localOffline.allowed, true);
});

test('Base URL 智能规范化：纯域名补 /v1，非 /v1 明确版本路径完整保留', () => {
  const cases: Array<[string, boolean, string]> = [
    ['https://api.deepseek.com', false, 'https://api.deepseek.com/v1'],
    ['https://api.deepseek.com/v1/', false, 'https://api.deepseek.com/v1'],
    ['https://api.deepseek.com/v1/chat/completions', false, 'https://api.deepseek.com/v1'],
    ['https://open.bigmodel.cn/api/paas/v4', false, 'https://open.bigmodel.cn/api/paas/v4'],
    ['https://open.bigmodel.cn/api/paas/v4/chat/completions', false, 'https://open.bigmodel.cn/api/paas/v4'],
    ['https://ark.cn-beijing.volces.com/api/v3/', false, 'https://ark.cn-beijing.volces.com/api/v3'],
    ['https://generativelanguage.googleapis.com/v1beta/openai', false, 'https://generativelanguage.googleapis.com/v1beta/openai'],
    ['https://dashscope.aliyuncs.com/compatible-mode/v1', false, 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
    ['http://127.0.0.1:11434', true, 'http://127.0.0.1:11434/v1'],
    ['http://127.0.0.1:11434//v1//', true, 'http://127.0.0.1:11434/v1'],
  ];

  for (const [raw, allowLocal, expected] of cases) {
    const result = validateAndNormalizeBaseUrl(raw, allowLocal);
    assert.equal(result.ok, true, `应接受 ${raw}`);
    if (result.ok) {
      assert.equal(result.baseUrl, expected, `输入 ${raw} 规范化结果不符`);
    }
  }
});
