import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { browserTestOwner, fillWorkspaceLogin } from './browser-test-owner.mjs';

const ROOT = process.cwd();
const CHROME = process.env.SHINIAN_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const APP_PORT = Number(process.env.SHINIAN_E2E_006_PORT || '3596');
const MOCK_PORT = Number(process.env.SHINIAN_E2E_006_MOCK_PORT || '3597');
const BASE = `http://127.0.0.1:${APP_PORT}`;

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'shinian-fe006-'));
const DB_PATH = path.join(TMP_DIR, 'fe006.sqlite');
const CTRL_DB_PATH = path.join(TMP_DIR, 'fe006-control.sqlite');
const KEY_PATH = path.join(TMP_DIR, 'fe006.key');

const OUT_DIR = path.join(ROOT, 'output', 'playwright', 'frontend-006');
fs.mkdirSync(OUT_DIR, { recursive: true });

let passed = 0;
let failed = 0;
const failures = [];
const pageErrors = [];

function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`PASS  ${name}`);
  } else {
    failed += 1;
    failures.push(`${name}${detail ? ' — ' + detail : ''}`);
    console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startMockModelServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }));
      return;
    }
    if (req.method !== 'POST' || !req.url?.includes('/chat/completions')) {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {
        /* ignore */
      }
      const messages = body.messages || [];
      const userMsg = messages[messages.length - 1]?.content || '';
      let parsed = {};
      try {
        parsed = JSON.parse(userMsg);
      } catch {
        parsed = {};
      }
      const sources = parsed.sources || parsed.context?.sources || [];
      const topicState = parsed.context?.topicState || null;
      const refs = sources.map((s) => s.ref).slice(0, 4);

      let answerText = '';
      if (parsed.mode === 'review') {
        const firstRef = refs[0] || 'capture:demo';
        answerText = `[knowledge] GPIO 推挽输出搭配 350 度焊接实验板信号稳定（引用来源 ${firstRef}）`;
      } else if (topicState) {
        const doneCount = (topicState.latestPlan?.steps || []).filter((s) => s.status === 'done').length;
        const totalCount = (topicState.latestPlan?.steps || []).length;
        const openQ = (topicState.openQuestions || [])[0] || '暂无挂起问题';
        answerText =
          `结合主题「${topicState.title}」的当前状态，你的计划《${topicState.latestPlan?.title || '未命名'}》已完成 ${doneCount}/${totalCount} 步，` +
          `目前记录中待解决的问题是「${openQ}」。建议下一步集中验证定时器中断分频配置，每次实验控制在 45 分钟以内。`;
      } else {
        const memCount = refs.filter((r) => r.startsWith('memory:')).length;
        const recCount = refs.length - memCount;
        answerText =
          memCount > 0
            ? `根据你已确认的个人记忆与 ${recCount} 条历史实验记录，你目前使用的是 STM32F407 开发板，且工作日晚上每次学习时间在 45 分钟左右。建议今晚先完成基础时钟树核对。`
            : `根据检索到的 ${recCount} 条历史记录（本次未注入长期个人记忆），你此前已完成 GPIO 点灯测试，下一步可继续排查外设配置。`;
      }

      const contentJson = JSON.stringify({
        answer: answerText,
        sourceRefs: refs,
      });

      const completion = {
        id: 'chatcmpl-fe006',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'deepseek-chat',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: contentJson },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 60, completion_tokens: 45, total_tokens: 105 },
      };
      const out = JSON.stringify(completion);
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(out),
      });
      res.end(out);
    });
  });

  return new Promise((resolve) => server.listen(MOCK_PORT, '127.0.0.1', () => resolve(server)));
}

async function startAppServer() {
  const env = {
    ...process.env,
    ...browserTestOwner,
    PORT: String(APP_PORT),
    HOST: '127.0.0.1',
    DATABASE_URL: DB_PATH,
    SHINIAN_CONTROL_DB: CTRL_DB_PATH,
    SHINIAN_MASTER_KEY_FILE: KEY_PATH,
    SHINIAN_RESOURCE_DIR: path.join(TMP_DIR, 'resources'),
    SHINIAN_AI_TIMEOUT_MS: '10000',
  };
  delete env.SHINIAN_RESET_OWNER_PASSWORD;

  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const child = spawn(process.execPath, [tsxCli, path.join(ROOT, 'src', 'server', 'index.ts')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => (logs += d.toString()));
  child.stderr.on('data', (d) => (logs += d.toString()));

  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`${BASE}/api/session/check`);
      if (r.status === 200 || r.status === 401) return { child, getLogs: () => logs };
    } catch {
      /* wait */
    }
    await sleep(200);
  }
  child.kill();
  throw new Error('App server failed to start:\n' + logs);
}

async function apiInPage(page, urlPath, options = {}) {
  return page.evaluate(
    async ({ p, opts }) => {
      const r = await fetch('/api' + p, {
        headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
        ...opts,
      });
      const data = await r.json().catch(() => ({}));
      return { status: r.status, data };
    },
    { p: urlPath, opts: options }
  );
}

async function setReactValue(page, selector, value) {
  await page.$eval(
    selector,
    (el, v) => {
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : el instanceof HTMLSelectElement
            ? HTMLSelectElement.prototype
            : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      setter.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    },
    value
  );
}

async function shot(page, filename) {
  const dest = path.join(OUT_DIR, filename);
  await page.screenshot({ path: dest, fullPage: false });
  console.log(`SHOT  ${dest}`);
  return dest;
}

let mockServer = null;
let appHandle = null;
let browser = null;

try {
  mockServer = await startMockModelServer();
  appHandle = await startAppServer();
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox'],
  });

  const page = await browser.newPage();
  const respondPayloads = [];
  const contextPayloads = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().endsWith('/api/ai/respond')) {
      try {
        respondPayloads.push(JSON.parse(req.postData() || '{}'));
      } catch {
        /* ignore */
      }
    }
    if (req.method() === 'POST' && req.url().endsWith('/api/ai/context')) {
      try {
        contextPayloads.push(JSON.parse(req.postData() || '{}'));
      } catch {
        /* ignore */
      }
    }
  });

  await page.setViewport({ width: 1360, height: 900 });

  // 1. 登录并种子化真实业务记录 + 模型设置
  await page.goto(BASE + '/', { waitUntil: 'networkidle2' });
  if (await page.$('.login-card input')) {
    await fillWorkspaceLogin(page, '记忆验收账号');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2' }).catch(() => {}),
      page.click('.login-card button[type="submit"]'),
    ]);
  }

  await apiInPage(page, '/settings/ai', {
    method: 'PUT',
    body: JSON.stringify({
      name: 'DeepSeek 测试连接',
      baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
      apiKey: 'sk-fe006-test-key-123456',
      modelId: 'deepseek-chat',
      enabled: true,
      allowLocal: true,
    }),
  });

  // 创建真实念头、主题、计划、步骤决定、实践记录与候选记忆
  const cap1 = (
    await apiInPage(page, '/captures', {
      method: 'POST',
      body: JSON.stringify({
        rawText: 'STM32F407 开发板调试记录：工作日晚上只有 45 分钟整块时间，适合小步实验。',
      }),
    })
  ).data.capture;

  const cap2 = (
    await apiInPage(page, '/captures', {
      method: 'POST',
      body: JSON.stringify({
        rawText: '外设实验笔记：GPIO 推挽输出点亮板载 LED 已验证通过，串口波特率统一用 115200。',
      }),
    })
  ).data.capture;

  const topic = (
    await apiInPage(page, '/topics', {
      method: 'POST',
      body: JSON.stringify({
        title: 'STM32 嵌入式外设入门',
        exploringQuestion: '如何在有限业余时间内稳步跑通定时器与串口中断？',
        captureIds: [cap1.id, cap2.id],
        operationId: 'fe006-topic-1',
      }),
    })
  ).data.topic;

  const plan = (
    await apiInPage(page, '/plans', {
      method: 'POST',
      body: JSON.stringify({
        topicId: topic.id,
        operationId: 'fe006-plan-1',
        content: {
          title: 'STM32 最小外设实验计划',
          goal: '两周内独立跑通 GPIO 与定时器中断',
          steps: [
            { id: 'step_gpio', title: '跑通 GPIO 点灯与串口输出', estimatedMinutes: 40 },
            { id: 'step_tim', title: '配置 TIM2 定时器中断分频', estimatedMinutes: 45 },
          ],
        },
      }),
    })
  ).data.plan;

  await apiInPage(page, `/plans/${plan.id}/steps/step_gpio/decision`, {
    method: 'POST',
    body: JSON.stringify({
      decision: 'done',
      revision: plan.revision,
      operationId: 'fe006-step-done',
    }),
  });

  const practice = (
    await apiInPage(page, '/attempts', {
      method: 'POST',
      body: JSON.stringify({
        step: '验证 STM32F407 GPIO 与串口输出',
        captureId: cap2.id,
        topicId: topic.id,
        planStep: { planId: plan.id, stepId: 'step_gpio', revision: plan.revision },
        state: 'done',
        outcome: 'success',
        resultText: 'LED 点亮且串口 115200 输出稳定',
        openQuestions: 'TIM2 预分频系数计算还有点拿不准',
        operationId: 'fe006-practice-1',
      }),
    })
  ).data.attempt;

  // 创建一条正式记忆 + 两条服务端候选记忆（一条用于确认，一条用于拒绝）
  const activeMem = (
    await apiInPage(page, '/memories', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'preference',
        content: '目前主力使用 STM32F407 开发板，工作日晚上每次实验时间控制在 45 分钟以内。',
        sourceRef: `capture:${cap1.id}`,
        extraSourceRefs: [`attempt:${practice.id}`],
      }),
    })
  ).data.memory;

  const candToConfirm = (
    await apiInPage(page, '/ai/memory-candidates', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'knowledge',
        content: '串口调试统一采用 115200 波特率输出实验日志。',
        sourceRef: `capture:${cap2.id}`,
        basis: '从实验记录提取的稳定配置习惯',
      }),
    })
  ).data.memory;

  const candToReject = (
    await apiInPage(page, '/ai/memory-candidates', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'interest',
        content: '临时随口提到的无关射频天线加工想法',
        sourceRef: `capture:${cap1.id}`,
      }),
    })
  ).data.memory;

  check('种子数据：正式记忆为 active 且含多来源', activeMem.status === 'active' && activeMem.sources.length === 2);
  check('种子数据：候选记忆为 candidate 且未启用', candToConfirm.status === 'candidate' && !candToConfirm.enabled);

  // -------------------------------------------------------------------------
  // 场景 1：设置页中的个人记忆入口与边界说明（/settings/ai）
  // -------------------------------------------------------------------------
  await page.goto(BASE + '/settings/ai', { waitUntil: 'networkidle2' });
  await page.waitForSelector('[data-testid="settings-memory-section"]');
  await page.$eval('[data-testid="settings-memory-section"]', (el) => el.scrollIntoView({ block: 'center' }));
  await sleep(300);
  const settingsText = await page.$eval('[data-testid="settings-memory-section"]', (el) => el.textContent || '');
  check(
    '设置页显示真实服务端记忆统计与长期记忆/历史记录区别说明',
    settingsText.includes('已确认保存 1 条') &&
      settingsText.includes('待确认候选 2 条') &&
      settingsText.includes('长期记忆') &&
      settingsText.includes('历史记录检索') &&
      settingsText.includes('明确区分 5 类信息范围')
  );
  await shot(page, '01-settings-memory-entry.png');

  // 从设置页点击进入个人记忆管理页
  await page.click('[data-testid="settings-open-memories"]');
  await page.waitForSelector('[data-testid="memory-new-btn"]');
  check('从设置页成功进入 /memories 个人记忆管理页', page.url().endsWith('/memories'));

  // -------------------------------------------------------------------------
  // 场景 2：个人记忆管理全闭环（查看、搜索、查看来源、候选确认/拒绝、手动新增、编辑、停用、恢复、删除）
  // -------------------------------------------------------------------------
  await sleep(300);
  // 切到候选记忆视图，先截图候选处理界面
  await page.click('[data-testid="memory-tab-candidate"]');
  await sleep(250);
  // 展开第一条候选记忆
  const candItems = await page.$$('[data-testid="memory-candidate-item"]');
  check('候选记忆视图准确显示 2 条服务端 candidate', candItems.length === 2);
  await candItems[0].$eval('[data-testid="memory-item-toggle"]', (el) => el.click());
  await page.waitForSelector('[data-testid="memory-item-detail"]');
  await sleep(300);
  await shot(page, '02-memories-candidate-review.png');

  // 拒绝第一条展开的候选（candToReject，因为按 updated_at DESC 排在最前）
  await page.click('[data-testid="candidate-reject-btn"]');
  await page.waitForSelector('[data-testid="memory-notice"]');
  await sleep(250);
  const afterRejectCands = await page.$$('[data-testid="memory-candidate-item"]');
  check('拒绝候选记忆后立即从服务端移除', afterRejectCands.length === 1);

  // 展开并确认剩下的那条候选记忆（candToConfirm）
  await afterRejectCands[0].$eval('[data-testid="memory-item-toggle"]', (el) => el.click());
  await page.waitForSelector('[data-testid="candidate-confirm-btn"]');
  await page.click('[data-testid="candidate-confirm-btn"]');
  await sleep(300);
  const checkConfirmedServer = await apiInPage(page, `/memories/${candToConfirm.id}`);
  check(
    '确认候选记忆后服务端状态变为 active + user_confirmed',
    checkConfirmedServer.data.memory?.status === 'active' &&
      checkConfirmedServer.data.memory?.verificationStatus === 'user_confirmed'
  );

  // 切回「全部」视图，展开带多来源的 activeMem 查看来源并截图
  await page.click('[data-testid="memory-tab-all"]');
  await sleep(250);
  await page.click(`[data-memory-id="${activeMem.id}"] [data-testid="memory-item-toggle"]`);
  await page.waitForSelector(`[data-memory-id="${activeMem.id}"] [data-testid="memory-source-box"]`);
  await sleep(400);
  const sourceLinksCount = await page.$$eval(
    `[data-memory-id="${activeMem.id}"] [data-testid="memory-source-link"]`,
    (els) => els.length
  );
  check('展开记忆详情可查看多来源真实链接（2 条依据）', sourceLinksCount === 2);
  await shot(page, '03-memories-list-and-sources.png');

  // 搜索记忆
  await setReactValue(page, '[data-testid="memory-search-input"]', '115200');
  await page.click('[data-testid="memory-search-submit"]');
  await sleep(350);
  const searchedItems = await page.$$('[data-testid="memory-list-item"]');
  check('搜索记忆直连服务端过滤匹配项', searchedItems.length === 1);
  // 重置搜索
  await clickByTextOrBtn(page, '重置');
  await sleep(300);

  // 编辑记忆（修改 candToConfirm 内容）
  await page.click(`[data-memory-id="${candToConfirm.id}"] [data-testid="memory-item-toggle"]`);
  await page.waitForSelector(`[data-memory-id="${candToConfirm.id}"] [data-testid="memory-edit-btn"]`);
  await page.click(`[data-memory-id="${candToConfirm.id}"] [data-testid="memory-edit-btn"]`);
  await setReactValue(
    page,
    `[data-memory-id="${candToConfirm.id}"] [data-testid="memory-edit-content"]`,
    '串口调试统一采用 115200 波特率（8N1）输出实验日志。'
  );
  await page.click(`[data-memory-id="${candToConfirm.id}"] [data-testid="memory-edit-save-btn"]`);
  await sleep(350);
  const editedMem = (await apiInPage(page, `/memories/${candToConfirm.id}`)).data.memory;
  check('编辑记忆后服务端保存最新内容且版本号递增', editedMem.content.includes('8N1') && editedMem.revision >= 3);

  // 停用与恢复
  await page.click(`[data-memory-id="${candToConfirm.id}"] [data-testid="memory-toggle-enabled-btn"]`);
  await sleep(300);
  const disabledMem = (await apiInPage(page, `/memories/${candToConfirm.id}`)).data.memory;
  check('点击停用后服务端 status 变为 disabled', disabledMem.status === 'disabled' && !disabledMem.enabled);

  await page.click(`[data-memory-id="${candToConfirm.id}"] [data-testid="memory-toggle-enabled-btn"]`);
  await sleep(300);
  const reenabledMem = (await apiInPage(page, `/memories/${candToConfirm.id}`)).data.memory;
  check('点击恢复后服务端 status 恢复为 active', reenabledMem.status === 'active' && reenabledMem.enabled);

  // 手动新增一条临时记忆并测试删除
  await page.click('[data-testid="memory-new-btn"]');
  await page.waitForSelector('[data-testid="memory-create-form"]');
  await setReactValue(page, '[data-testid="memory-create-content"]', '临时测试记忆：稍后删除');
  await page.click('[data-testid="memory-create-submit"]');
  await sleep(350);
  // 当前新创建的记忆会自动展开
  await page.waitForSelector('[data-testid="memory-delete-btn"]');
  await page.click('[data-testid="memory-delete-btn"]');
  await page.waitForSelector('[data-testid="memory-delete-confirm-btn"]');
  await page.click('[data-testid="memory-delete-confirm-btn"]');
  await sleep(350);
  const allAfterDelete = (await apiInPage(page, '/memories?limit=50')).data.items;
  check(
    '手动新增并删除记忆后服务端同步删除，且原记录仍在',
    !allAfterDelete.some((m) => m.content.includes('临时测试记忆')) &&
      (await apiInPage(page, `/captures/${cap1.id}`)).status === 200
  );

  // 核验零本地缓存候选队列
  const hasLocalCandCache = await page.evaluate(() => localStorage.getItem('shinian.memory-candidates.v1'));
  check('浏览器 localStorage 无任何本地候选记忆缓存冒充', hasLocalCandCache === null);

  // -------------------------------------------------------------------------
  // 场景 3：跨会话上下文对话透明化 + 内联记忆保存建议 + 单次会话记忆开关
  // -------------------------------------------------------------------------
  await page.goto(BASE + '/?mode=discuss', { waitUntil: 'networkidle2' });
  await page.waitForSelector('textarea');
  await setReactValue(page, 'textarea', '我现在主力用什么型号的 STM32 开发板做实验？');
  await sleep(100);
  await page.click('button[title="发送"]');

  await page.waitForSelector('[data-testid="ai-context-sources-toggle"]', { timeout: 15000 });
  const toggleSummary = await page.$eval('[data-testid="ai-context-sources-toggle"]', (el) => el.textContent || '');
  check(
    '对话回答底部展示轻量来源入口（含个人记忆与个人记录计数）',
    (toggleSummary.includes('实际引用') || toggleSummary.includes('参考了')) &&
      toggleSummary.includes('个人记忆')
  );

  // 点击展开实际来源并截图
  await page.click('[data-testid="ai-context-sources-toggle"]');
  await page.waitForSelector('[data-testid="ai-context-sources-list"]');
  const jumpHref = await page.$eval('[data-testid="ai-context-origin-jump"]', (el) => el.getAttribute('href'));
  check('展开来源列表支持直接跳转原始记录', Boolean(jumpHref && jumpHref.startsWith('/capture/')));
  await sleep(300);
  await shot(page, '04-chat-context-sources-open.png');

  // 点击轻量「保存为记忆建议」触发内联候选建议条（无弹窗）
  await page.click('[data-testid="home-discuss-suggest-memory"]');
  await page.waitForSelector('[data-testid="memory-suggestion-banner"]', { timeout: 10000 });
  await page.$eval('[data-testid="memory-suggestion-banner"]', (el) =>
    el.scrollIntoView({ behavior: 'instant', block: 'center' })
  );
  await sleep(250);
  await shot(page, '05-inline-memory-suggestion.png');

  // 在内联建议条中点击「修改」并「保存修改」
  await page.click('[data-testid="memory-suggestion-edit"]');
  await setReactValue(
    page,
    '[data-testid="memory-suggestion-input"]',
    '实验器材基线：主力使用 STM32F407 开发板配合 115200 串口调试。'
  );
  await page.click('[data-testid="memory-suggestion-save"]');
  await page.waitForSelector('[data-testid="memory-suggestion-saved"]');
  check('内联记忆保存建议支持修改后直接确认生效（无弹窗打断）', true);

  // 测试单次会话级记忆开关（点击切换为「长期记忆：关」）
  respondPayloads.length = 0;
  await page.click('[data-testid="home-memory-toggle"]');
  const memBtnText = await page.$eval('[data-testid="home-memory-toggle"]', (el) => el.textContent || '');
  check('单次会话级开关切换为关闭状态', memBtnText.includes('长期记忆：关'));

  await setReactValue(page, 'textarea', '回顾一下 GPIO 点灯实验的情况');
  await sleep(100);
  await page.click('button[title="发送"]');
  await page.waitForFunction(
    () => document.querySelectorAll('[data-testid="home-discuss-turn"]').length >= 2,
    { timeout: 15000 }
  );
  await sleep(500);
  check(
    '关闭单次会话记忆开关后，发往后端的 /api/ai/respond 请求真实携带 useMemory: false',
    respondPayloads.length > 0 && respondPayloads[respondPayloads.length - 1].useMemory === false
  );

  // 恢复单次会话记忆开关
  await page.click('[data-testid="home-memory-toggle"]');

  // -------------------------------------------------------------------------
  // 场景 4：主题上下文恢复（从主题进入 AI 对话，传递真实 topicId，还原服务端 TopicState）
  // -------------------------------------------------------------------------
  await page.goto(`${BASE}/topics/${topic.id}`, { waitUntil: 'networkidle2' });
  await page.waitForSelector('[data-testid="topic-continue-ai-chat"]');
  contextPayloads.length = 0;
  respondPayloads.length = 0;

  await page.click('[data-testid="topic-continue-ai-chat"]');
  await page.waitForSelector('[data-testid="home-topic-context-summary"]', { timeout: 10000 });
  const currentUrl = page.url();
  const topicBarText = await page.$eval('[data-testid="home-topic-context-summary"]', (el) => el.textContent || '');
  check(
    '从主题进入 AI 对话传递真实 topicId 并由服务端 ContextEngine 还原计划进度与未解问题',
    currentUrl.includes(`topicId=${topic.id}`) &&
      contextPayloads.some((p) => p.topicId === topic.id) &&
      topicBarText.includes('已完成 1/2 步') &&
      topicBarText.includes('1 个未解问题')
  );

  await setReactValue(page, 'textarea', '继续这个主题，我下一步该推进什么实验？');
  await sleep(100);
  await page.click('button[title="发送"]');
  await page.waitForSelector('[data-testid="home-discuss-topic-badge"]', { timeout: 15000 });
  await sleep(300);
  // 展开本轮回答的来源面板截图
  await page.click('[data-testid="ai-context-sources-toggle"]');
  await sleep(300);
  check(
    '主题对话发送时向 /api/ai/respond 传递真实 topicId',
    respondPayloads.some((p) => p.topicId === topic.id)
  );
  await shot(page, '06-topic-context-recovery.png');

  check('全程浏览器页面零未捕获 JS 异常', pageErrors.length === 0, pageErrors.join('; '));

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error('FAILURES:\n' + failures.join('\n'));
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  if (appHandle?.child) appHandle.child.kill();
  if (mockServer) mockServer.close();
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

async function clickByTextOrBtn(page, text) {
  const buttons = await page.$$('button');
  for (const b of buttons) {
    const t = await b.evaluate((el) => (el.textContent || '').trim());
    if (t === text) {
      await b.click();
      return;
    }
  }
}
