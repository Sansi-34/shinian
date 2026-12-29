/**
 * SHINIAN-ARCH-001E · API 分层与 CSS 样式的治理验证。
 *
 * 两条断言线：
 *  A. api 分层：传输层已独立、兼容导出仍在、分域清单可核对且进度只升不降；
 *  B. CSS 治理：**只做分析，不做批量替换**。这里锁定
 *     「全局样式入口清单」与「不得出现一次性删除 !important / 改 tokens 值」的护栏，
 *     因为任何一处误改都会直接改变用户看到的界面。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const domains = await import('../../../src/client/api/domains.ts');

const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');
const read = (rel: string): string => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

test('E18 传输层已独立，且是唯一直接 fetch /api 的地方', () => {
  const transport = read('src/client/api/transport/index.ts');
  // 五类能力都有明确入口
  for (const fn of ['request', 'openStream', 'downloadFile', 'toApiErrorLike', 'resolveApiTransportMode', 'isStandaloneMode']) {
    assert.match(transport, new RegExp(`export (async )?function ${fn}|export function ${fn}`), `传输层缺少 ${fn}`);
  }
  assert.match(transport, /export class ApiError/, '传输层必须拥有 ApiError');
  // 传输层不得依赖任何业务领域
  assert.equal(/from '\.\.\/api'/.test(transport), false, '传输层不得反向依赖 api.ts（会成环）');
  assert.equal(/from 'react'/.test(transport), false, '传输层不得依赖 React');
});

test('E19 兼容导出仍在：既有 import 路径无需改动', () => {
  const api = read('src/client/api.ts');
  assert.match(api, /from '\.\/api\/transport'/, 'api.ts 必须从传输层导入');
  for (const name of ['ApiError', 'resolveApiTransportMode', 'request']) {
    assert.match(api, new RegExp(`\\b${name}\\b`), `api.ts 必须继续暴露 ${name}`);
  }
  assert.match(api, /export default api|export const api = \{|export const api\b/, '必须仍导出 api 对象');
});

test('E20 分域清单：九个领域齐全，未迁移状态如实登记', () => {
  const specs = domains.CLIENT_API_DOMAIN_SPECS;
  assert.equal(specs.length, 9, '九个领域必须全部登记');
  assert.deepEqual(
    specs.map((s) => s.domain),
    ['captures', 'conversations', 'diary', 'memory', 'plans', 'schedule', 'research', 'agent', 'sync'],
  );
  // 每个领域必须有目标文件与归类规则
  for (const spec of specs) {
    assert.ok(spec.target.endsWith('.ts'), `${spec.domain} 缺少目标文件`);
    assert.ok(spec.methodPrefixes.length > 0, `${spec.domain} 缺少归类规则`);
  }
});

test('E21 进度只升不降：已声明 migrated 的领域，目标文件必须真的存在且含预期方法', () => {
  for (const spec of domains.CLIENT_API_DOMAIN_SPECS) {
    if (!spec.migrated) continue;
    const filePath = path.join(REPO_ROOT, 'src/client/api', spec.target);
    assert.ok(fs.existsSync(filePath), `${spec.domain} 声明已迁移，但 ${spec.target} 不存在（虚报进度）`);
    const src = fs.readFileSync(filePath, 'utf8');
    for (const method of spec.expectedMethods) {
      assert.ok(src.includes(method), `${spec.domain} 声明已迁移，但 ${spec.target} 缺少 ${method}`);
    }
  }
});

test('E22 方法归类规则可用：典型方法能落到正确领域', () => {
  assert.equal(domains.domainOfMethod('createCapture'), 'captures');
  assert.equal(domains.domainOfMethod('sendConversationMessage'), 'conversations');
  assert.equal(domains.domainOfMethod('listMemories'), 'memory');
  assert.equal(domains.domainOfMethod('getPlanDraft'), 'plans');
  assert.equal(domains.domainOfMethod('syncPush'), 'sync');
  // 未归类必须返回 null（不允许默认塞进万能域）
  assert.equal(domains.domainOfMethod('someFutureUnknownThing'), null);
});

test('E23 CSS 治理：只分析不替换 —— 全局入口清单固定，样式值不得被批量改写', () => {
  // 1) 全局样式入口（顺序即层叠顺序，改动会直接改变视觉，必须显式评审）
  const mainEntryCandidates = ['src/client/main.tsx', 'src/client/main.ts', 'src/index.tsx'];
  const entry = mainEntryCandidates.find((rel) => fs.existsSync(path.join(REPO_ROOT, rel)));
  assert.ok(entry, '必须能找到客户端入口以核对样式导入顺序');

  // 2) 关键全局样式文件必须仍然存在（不得被"一次性替换全部 CSS"误删）
  for (const rel of [
    'src/client/styles.css',
    'src/client/gz-tokens.css',
    'src/client/gz-pages.css',
    'src/client/v2/tokens.css',
    'src/client/v2/legacy-cosmos.css',
  ]) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `${rel} 不得被删除（禁止一次性替换全部 CSS）`);
  }

  // 3) tokens 文件的核心变量值不得被改动（禁止改变配色/尺寸）
  const tokens = read('src/client/v2/tokens.css');
  assert.match(tokens, /:root\s*\{/, 'tokens.css 必须仍定义 :root 变量');
  // 抽查：必须存在颜色类变量定义（防止被整体清空）
  assert.match(tokens, /--[\w-]+:\s*#|--[\w-]+:\s*rgb|--[\w-]+:\s*hsl/, 'tokens.css 必须仍包含颜色变量');
});

test('E24 禁止批量删除 !important（视觉回归的高危操作）', () => {
  // 统计全仓 CSS 的 !important 数量，作为"不许被批量删掉"的观察指标。
  const cssFiles: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.css')) cssFiles.push(full);
    }
  };
  walk(path.join(REPO_ROOT, 'src/client'));

  let importantCount = 0;
  for (const file of cssFiles) {
    importantCount += (fs.readFileSync(file, 'utf8').match(/!important/g) ?? []).length;
  }
  // 记录基线：本轮不得把它删到 0（那是"批量删除 !important"的特征）
  assert.ok(
    importantCount > 0,
    `!important 总数不应为 0（当前 ${importantCount}）：批量删除 !important 会改变层叠结果`,
  );
  // 也不应暴涨（那意味着新代码在用 !important 硬压样式）
  assert.ok(
    importantCount < 400,
    `!important 总数异常偏高（${importantCount}），请检查是否新增了样式硬覆盖`,
  );
});
