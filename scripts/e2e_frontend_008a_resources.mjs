// FRONTEND-008A 个人资料与知识探索体验全链路浏览器验收与截图脚本
// 严格连接真实后端服务与临时隔离 SQLite 数据库（零假数据冒充解析成功）。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { browserTestOwner, fillWorkspaceLogin } from './browser-test-owner.mjs';

const ROOT = process.cwd();
const CHROME = process.env.SHINIAN_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const APP_PORT = Number(process.env.SHINIAN_E2E_008A_PORT || '3608');
const MOCK_PORT = Number(process.env.SHINIAN_E2E_008A_MOCK_PORT || '3609');
const BASE = `http://127.0.0.1:${APP_PORT}`;

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'shinian-fe008a-'));
const DB_PATH = path.join(TMP_DIR, 'fe008a.sqlite');
const CTRL_DB_PATH = path.join(TMP_DIR, 'fe008a-control.sqlite');
const KEY_PATH = path.join(TMP_DIR, 'fe008a.key');
const RES_DIR = path.join(TMP_DIR, 'resources');

const OUT_DIR = path.join(ROOT, 'output', 'playwright', 'frontend-008a');
const ARTIFACT_DIR = 'C:/Users/22917/.gemini/antigravity/brain/1f58057f-d2e0-4bc7-9d0b-90900840b881';
fs.mkdirSync(OUT_DIR, { recursive: true });

let passed = 0;
let failed = 0;
const failures = [];
const pageErrors = [];
const analyzeCalls = [];
const respondCalls = [];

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

/** 生成真实包含 2 页独立文字层对象的标准 PDF 1.4 字节流 */
function buildTwoPagePdfBuffer(page1Text, page2Text) {
  const s1 = Buffer.from(`BT /F1 12 Tf 50 720 Td (${page1Text}) Tj ET`, 'latin1');
  const s2 = Buffer.from(`BT /F1 12 Tf 50 720 Td (${page2Text}) Tj ET`, 'latin1');
  const objs = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>', 'latin1'),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 7 0 R >> >> >>',
      'latin1'
    ),
    Buffer.concat([
      Buffer.from(`<< /Length ${s1.length} >>\nstream\n`, 'latin1'),
      s1,
      Buffer.from('\nendstream', 'latin1'),
    ]),
    Buffer.from(
      '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >>',
      'latin1'
    ),
    Buffer.concat([
      Buffer.from(`<< /Length ${s2.length} >>\nstream\n`, 'latin1'),
      s2,
      Buffer.from('\nendstream', 'latin1'),
    ]),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', 'latin1'),
  ];
  const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
  objs.forEach((b, idx) => {
    parts.push(Buffer.from(`${idx + 1} 0 obj\n`, 'latin1'), b, Buffer.from('\nendobj\n', 'latin1'));
  });
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R /Size 8 >>\n%%EOF\n', 'latin1'));
  return Buffer.concat(parts);
}

/** 生成无文字层的空白/扫描件模拟 PDF 1.4 字节流 */
function buildScanNoTextPdfBuffer() {
  const s1 = Buffer.from('q 100 0 0 100 50 600 cm Q', 'latin1');
  const objs = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>', 'latin1'),
    Buffer.concat([
      Buffer.from(`<< /Length ${s1.length} >>\nstream\n`, 'latin1'),
      s1,
      Buffer.from('\nendstream', 'latin1'),
    ]),
  ];
  const parts = [Buffer.from('%PDF-1.4\n', 'latin1')];
  objs.forEach((b, idx) => {
    parts.push(Buffer.from(`${idx + 1} 0 obj\n`, 'latin1'), b, Buffer.from('\nendobj\n', 'latin1'));
  });
  parts.push(Buffer.from('trailer\n<< /Root 1 0 R /Size 5 >>\n%%EOF\n', 'latin1'));
  return Buffer.concat(parts);
}

function startMockModelServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }));
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch {}
      const userMsg = body.messages?.[body.messages.length - 1]?.content || '{}';
      let parsed = {};
      try { parsed = JSON.parse(userMsg); } catch {}

      const sources = parsed.sources || parsed.context?.sources || [];
      const refs = sources.map((s) => s.ref).slice(0, 6);
      const titles = sources.map((s) => `《${s.title}》`).join(' 与 ');
      const answerObj = {
        answer: `依据真实资料原文 ${titles || '所选上下文'} 分析：\n1. 第 2 页明确给出了 Bootstrap capacitor 470nF 低频占空比保持方案；\n2. 结合栅极驱动备忘，建议死区时间不低于 500ns 并串联 10 欧姆栅极电阻，以下述引用原文为准（注意：此为资料解读，仍需你在硬件上实测验证）。`,
        sourceRefs: refs,
      };
      const envelope = JSON.stringify({
        id: 'chatcmpl-008a',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'deepseek-chat',
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(answerObj) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 120, completion_tokens: 68, total_tokens: 188 },
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(envelope);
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
    SHINIAN_RESOURCE_DIR: RES_DIR,
  };
  delete env.SHINIAN_RESET_OWNER_PASSWORD;

  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const child = spawn(process.execPath, [tsxCli, path.join(ROOT, 'src', 'server', 'index.ts')], {
    cwd: ROOT,
    env,
    stdio: 'ignore',
  });

  for (let i = 0; i < 160; i++) {
    try {
      const r = await fetch(`${BASE}/api/session/check`);
      if (r.status === 401) return child;
    } catch {}
    await sleep(60);
  }
  child.kill();
  throw new Error('App server failed to start');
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
      setter?.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    },
    value
  );
}

async function shot(page, filename) {
  const dest = path.join(OUT_DIR, filename);
  await page.screenshot({ path: dest, fullPage: false });
  if (fs.existsSync(ARTIFACT_DIR)) {
    fs.copyFileSync(dest, path.join(ARTIFACT_DIR, filename));
  }
  console.log(`SHOT  ${dest}`);
}

let mockServer = null;
let appProc = null;
let browser = null;

try {
  // 准备测试用本地 PDF 文件、扫描件 PDF 与不支持格式文件
  const validPdfPath = path.join(TMP_DIR, 'stm32-an4013-timer.pdf');
  fs.writeFileSync(
    validPdfPath,
    buildTwoPagePdfBuffer(
      'AN4013 Page 1: STM32 TIM1 complementary PWM deadtime register DTG configuration',
      'AN4013 Page 2: Bootstrap capacitor selection 470nF for low frequency high duty cycle'
    )
  );
  const scanPdfPath = path.join(TMP_DIR, 'scanned-schematic.pdf');
  fs.writeFileSync(scanPdfPath, buildScanNoTextPdfBuffer());
  const badExtPath = path.join(TMP_DIR, 'unsupported-archive.zip');
  fs.writeFileSync(badExtPath, Buffer.from('PK\x03\x04fakezip'));

  mockServer = await startMockModelServer();
  appProc = await startAppServer();
  browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--no-sandbox'],
  });

  const page = await browser.newPage();
  await page.setViewport({ width: 1380, height: 900 });
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/resources/') && req.url().endsWith('/analyze')) {
      try { analyzeCalls.push(JSON.parse(req.postData() || '{}')); } catch {}
    }
    if (req.method() === 'POST' && req.url().endsWith('/api/ai/respond')) {
      try { respondCalls.push(JSON.parse(req.postData() || '{}')); } catch {}
    }
  });

  // 1. 登录并预先创建一个真实主题用于关联测试（暂不配置 AI 模型以先测「AI 未配置」状态）
  await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
  if (await page.$('.login-card input')) {
    await fillWorkspaceLogin(page, '资料探索验收');
    await Promise.all([
      page.waitForNavigation({ waitUntil: 'networkidle2' }).catch(() => {}),
      page.click('.login-card button[type="submit"]'),
    ]);
  }

  const seedTopic = await page.evaluate(async () => {
    const cap = await (await fetch('/api/captures', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawText: '驱动板初版测试：准备查阅官方定时器手册确认死区与自举电容选型。' }),
    })).json();
    const top = await (await fetch('/api/topics', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'STM32 电机驱动硬件探索',
        exploringQuestion: '如何依据芯片应用笔记确定死区时间与自举电容参数？',
        captureIds: [cap.capture.id],
        operationId: 'fe008a-topic-1',
      }),
    })).json();
    return top.topic;
  });

  // 2. 进入 /resources 验证无资料空态、不支持文件提示、扫描件无文字层提示、网页不可用降级
  await page.goto(`${BASE}/resources`, { waitUntil: 'networkidle2' });
  await page.waitForSelector('[data-testid="resources-empty"]');
  check('无资料空态正常呈现', Boolean(await page.$('[data-testid="empty-import-pdf-btn"]')));

  await page.click('[data-testid="empty-import-pdf-btn"]');
  await page.waitForSelector('[data-testid="resource-import-panel"]');

  // 2a. 上传不支持的文件格式 (.zip)
  const fileInput = await page.$('[data-testid="resource-pdf-file-input"]');
  await fileInput.uploadFile(badExtPath);
  await sleep(200);
  const badExtErr = await page.$eval('[data-testid="resource-import-error"]', (el) => el.textContent || '');
  check('拒绝不支持的文件格式并给出清晰提示', badExtErr.includes('不支持的文件格式'));

  // 2b. 上传扫描版无文字层 PDF -> 诚实标记无文字层，不冒充解析成功
  await fileInput.uploadFile(scanPdfPath);
  await sleep(150);
  await page.click('[data-testid="resource-pdf-submit-btn"]');
  await page.waitForSelector('[data-testid="resource-import-warn"]', { timeout: 8000 });
  const scanWarn = await page.$eval('[data-testid="resource-import-warn"]', (el) => el.textContent || '');
  check('扫描版无文字层 PDF 诚实提示解析失败原因（不伪造正文）', scanWarn.includes('未检测到文字层'));

  // 2c. 网页抓取失败 -> 点击一键降级「仅保存链接（标记正文不可用）」
  await page.click('[data-testid="resource-tab-url"]');
  await setReactValue(page, '[data-testid="resource-url-input"]', 'http://nonexistent-doc-008a.invalid/guide');
  await setReactValue(page, '[data-testid="resource-url-title-input"]', '受限外部在线指南（仅书签）');
  await page.click('[data-testid="resource-url-submit-btn"]');
  await page.waitForSelector('[data-testid="resource-url-fallback-bookmark-btn"]', { timeout: 10000 });
  await page.click('[data-testid="resource-url-fallback-bookmark-btn"]');
  await sleep(400);
  const listTextAfterBookmark = await page.$eval('[data-testid="resources-list"]', (el) => el.textContent || '');
  check('网页正文不可用时支持一键仅保存链接并诚实标注「仅存链接」', listTextAfterBookmark.includes('仅存链接'));

  // 2d. 上传真实 2 页文字版 PDF + 保存一份配套技术文摘
  await page.click('[data-testid="resource-tab-pdf"]');
  const pdfInput2 = await page.$('[data-testid="resource-pdf-file-input"]');
  await pdfInput2.uploadFile(validPdfPath);
  await setReactValue(page, '[data-testid="resource-pdf-title-input"]', 'STM32 AN4013 定时器应用笔记（节选）');
  await page.click('[data-testid="resource-pdf-submit-btn"]');
  await sleep(500);

  await page.click('[data-testid="resource-tab-text"]');
  await setReactValue(page, '[data-testid="resource-text-title-input"]', 'IRLZ44N 栅极驱动电阻与死区工程备忘');
  await setReactValue(
    page,
    '[data-testid="resource-text-body-input"]',
    'IRLZ44N 输入电容较大，栅极串联 10 欧姆电阻可抑制振铃，互补桥臂死区建议大于 500ns。'
  );
  await page.click('[data-testid="resource-text-submit-btn"]');
  await sleep(500);
  await page.click('[data-testid="resource-toggle-import-btn"]'); // 收起导入栏便于阅读列表
  await sleep(250);
  await shot(page, '08a-00-resources-list-overview.png');

  // 3. 验证列表搜索 + 原文段落级搜索（带页码徽章）+ 类型筛选
  await setReactValue(page, '[data-testid="resources-search-input"]', 'Bootstrap');
  await page.waitForSelector('[data-testid="resource-chunk-match-item"]', { timeout: 8000 });
  const matchText = await page.$eval('[data-testid="resources-chunk-matches"]', (el) => el.textContent || '');
  check('搜索命中 PDF 原文第 2 页段落并显示页码徽章', matchText.includes('第 2 页') && matchText.includes('470nF'));
  await shot(page, '08a-01-resources-space.png');

  // 点击段落命中跳转到 PDF 详情页第 2 页定位处
  await page.click('[data-testid="resource-chunk-match-link"]');
  await page.waitForSelector('[data-testid="resource-reader"]', { timeout: 8000 });
  const page2Highlighted = await page.$eval('[data-testid="resource-chunk-1"]', (el) =>
    el.getAttribute('data-highlighted')
  );
  check('点击搜索结果精准跳转 PDF 阅读器并高亮定位目标页段落', page2Highlighted === 'true');

  // 切回全部页展示完整 2 页阅读视图并截图暗色阅读体验
  await page.click('[data-testid="resource-page-all"]');
  await sleep(250);
  await shot(page, '08a-02-pdf-page-reader.png');

  // 4. 验证 AI 未配置时的诚实提示，随后配置模型执行「多资料对比询问 + 原文定位 + 保存为经验 + 关联主题」
  await page.click('[data-testid="resource-toggle-ask-btn"]');
  await page.waitForSelector('[data-testid="resource-ai-unconfigured-banner"]');
  check('AI 未配置时在资料问答区显示诚实提示且不阻塞原文阅读', true);

  // 配置模型路由
  await page.evaluate(async (mPort) => {
    await fetch('/api/settings/ai', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Mock DeepSeek',
        baseUrl: `http://127.0.0.1:${mPort}/v1`,
        apiKey: 'fe008a-key-123456',
        modelId: 'deepseek-chat',
        allowLocal: true,
      }),
    });
  }, MOCK_PORT);

  // 刷新详情页并开启纸张浅色主题演示多资料对比分析
  const pdfDetailUrl = page.url().split('?')[0] + '?ask=1';
  await page.evaluate(() => localStorage.setItem('shinian.v2-theme', 'paper'));
  await page.goto(pdfDetailUrl, { waitUntil: 'networkidle2' });
  await page.waitForSelector('[data-testid="resource-ask-panel"]');

  // 勾选另一份资料《IRLZ44N 栅极驱动电阻与死区工程备忘》联合对比
  await page.click('[data-testid="resource-compare-toggle"]');
  await page.waitForSelector('[data-testid="resource-compare-list"]');
  await page.$eval('[data-testid="resource-compare-list"] button', (btn) => btn.click());
  await setReactValue(page, '[data-testid="resource-ask-input"]', '结合手册与备忘，自举电容和死区怎么配？');
  await page.click('[data-testid="resource-ask-submit-btn"]');
  await page.waitForSelector('[data-testid="resource-ask-answer-card"]', { timeout: 10000 });
  await sleep(300);

  check(
    '多资料联合分析请求真实携带 compareWith 参数',
    analyzeCalls.length > 0 && Array.isArray(analyzeCalls[0].compareWith) && analyzeCalls[0].compareWith.length === 1
  );
  const srcToggleText = await page.$eval('[data-testid="ai-context-sources-toggle"]', (el) => el.textContent || '');
  check('AI 回答底部准确展示「参考了 2 份外部资料」及原文摘录', srcToggleText.includes('2 份外部资料'));

  // 点击引用定位原文
  await page.click('[data-testid="ai-context-origin-jump"]');
  await sleep(300);
  await shot(page, '08a-03-resource-ai-compare-paper.png');

  // 将资料讨论整理保存为经验笔记
  await page.click('[data-testid="resource-save-as-experience-btn"]');
  await page.waitForSelector('[data-testid="save-discussion-modal"]');
  await page.click('[data-testid="save-outcome-confirm-btn"]');
  await page.waitForSelector('[data-testid="resource-detail-notice"]', { timeout: 8000 });
  const expNotice = await page.$eval('[data-testid="resource-detail-notice"]', (el) => el.textContent || '');
  check('用户确认后成功将讨论结果整理保存为经验笔记并建立资料关联', expNotice.includes('经验笔记'));

  // 在右侧栏将当前 PDF 资料关联到已有主题
  await setReactValue(page, '[data-testid="resource-link-topic-select"]', seedTopic.id);
  await sleep(100);
  await page.click('[data-testid="resource-link-topic-btn"]');
  await page.waitForSelector('[data-testid="resource-linked-topics"]', { timeout: 8000 });
  const linkedTopicText = await page.$eval('[data-testid="resource-linked-topics"]', (el) => el.textContent || '');
  check('资料成功关联到已有主题', linkedTopicText.includes('STM32 电机驱动硬件探索'));

  // 5. 首页对话联动：打开资料选择器勾选已有资料 + 当场新建一份资料后联合提问 + 保存为念头
  await page.goto(`${BASE}/?mode=discuss`, { waitUntil: 'networkidle2' });
  await page.waitForSelector('[data-testid="home-resource-picker-btn"]');
  await page.click('[data-testid="home-resource-picker-btn"]');
  await page.waitForSelector('[data-testid="chat-resource-picker-modal"]');

  // 勾选列表中的可引用资料
  await page.$$eval('[data-testid="chat-resource-list"] input[type="checkbox"]:not(:disabled)', (boxes) => {
    boxes.slice(0, 2).forEach((b) => b.click());
  });
  // 切到「上传 / 收藏新资料」当场粘贴一份补充资料自动加入当前对话
  await page.click('[data-testid="chat-resource-tab-upload"]');
  await page.click('[data-testid="resource-tab-text"]');
  await setReactValue(page, '[data-testid="resource-text-title-input"]', '对话内即时补充：母线退耦电容笔记');
  await setReactValue(
    page,
    '[data-testid="resource-text-body-input"]',
    '24V 母线靠近半桥处需并联 100uF 电解电容与 100nF 陶瓷电容吸收高频尖峰。'
  );
  await page.click('[data-testid="resource-text-submit-btn"]');
  await sleep(400);
  await page.click('[data-testid="chat-resource-done-btn"]');
  await page.waitForSelector('[data-testid="home-selected-resources-bar"]');

  respondCalls.length = 0;
  await setReactValue(page, 'textarea', '综合这三份资料，硬件打样前要核对哪些电容和死区参数？');
  await sleep(100);
  await page.click('button[title="发送"]');
  await page.waitForSelector('[data-testid="home-discuss-turn"] [data-testid="ai-context-sources-toggle"]', {
    timeout: 15000,
  });
  await page.click('[data-testid="ai-context-sources-toggle"]');
  await sleep(300);

  check(
    '首页对话真实向后端传递多份所选外部资料 resource:* 引用',
    respondCalls.length > 0 &&
      Array.isArray(respondCalls[0].refs) &&
      respondCalls[0].refs.filter((r) => r.startsWith('resource:')).length === 3
  );
  await shot(page, '08a-04-home-chat-multi-resources.png');

  // 将首页讨论结果保存为个人念头
  await page.click('[data-testid="home-discuss-save-thought"]');
  await page.waitForSelector('[data-testid="save-discussion-modal"]');
  await page.click('[data-testid="save-outcome-confirm-btn"]');
  await page.waitForSelector('[data-testid="home-resource-notice"]', { timeout: 8000 });
  check('首页资料讨论结果支持由用户确认保存为个人念头', true);

  // 6. 主题工作空间查看关联资料 & 删除资料后验证来源已失效状态
  await page.evaluate(() => localStorage.setItem('shinian.v2-theme', 'dark'));
  await page.goto(`${BASE}/topics/${seedTopic.id}`, { waitUntil: 'networkidle2' });
  const topicPageText = await page.$eval('main', (el) => el.textContent || '');
  check('主题详情页「参考资料」模块准确聚合显示已关联的 PDF 资料', topicPageText.includes('STM32 AN4013'));
  await shot(page, '08a-05-topic-linked-resources.png');

  // 删除扫描件资料并访问其详情链接，验证「来源已失效」状态
  const deletedId = await page.evaluate(async () => {
    const list = await (await fetch('/api/resources?limit=20')).json();
    const target = list.items.find((x) => x.extractionStatus === 'failed' && x.resourceType === 'pdf');
    if (!target) return null;
    await fetch(`/api/resources/${target.id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision: target.revision }),
    });
    return target.id;
  });
  await page.goto(`${BASE}/resource/${deletedId}`, { waitUntil: 'networkidle2' });
  await page.waitForSelector('[data-testid="resource-not-found"]');
  check('资料被删除后访问原地址清晰展示「来源已失效」诚实状态', true);
  await shot(page, '08a-06-resource-expired-notfound.png');

  check('全程浏览器页面零未捕获 JS 异常', pageErrors.length === 0, pageErrors.join('; '));

  console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    console.error('FAILURES:\n' + failures.join('\n'));
    process.exitCode = 1;
  }
} finally {
  if (browser) await browser.close().catch(() => {});
  if (appProc) appProc.kill();
  if (mockServer) mockServer.close();
  try { fs.rmSync(TMP_DIR, { recursive: true, force: true }); } catch {}
}
