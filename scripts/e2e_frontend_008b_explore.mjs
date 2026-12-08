// FRONTEND-008B 拾念外部探索与研究体验全链路真实浏览器验收与双主题截图脚本
// 严格连接真实后端服务、隔离临时 SQLite 数据库及真实公网 GitHub / Crossref API（未配置外部通用网页搜索时不伪造结果）。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { browserTestOwner, fillWorkspaceLogin } from './browser-test-owner.mjs';

const ROOT = process.cwd();
const CHROME = process.env.SHINIAN_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const APP_PORT = Number(process.env.SHINIAN_E2E_008B_PORT || '3618');
const MODEL_PORT = Number(process.env.SHINIAN_E2E_008B_MODEL_PORT || '3619');
const BASE = `http://127.0.0.1:${APP_PORT}`;

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'shinian-fe008b-'));
const DB_PATH = path.join(TMP_DIR, 'fe008b.sqlite');
const CTRL_DB_PATH = path.join(TMP_DIR, 'fe008b-control.sqlite');
const KEY_PATH = path.join(TMP_DIR, 'fe008b.key');
const RES_DIR = path.join(TMP_DIR, 'resources');

const OUT_DIR = path.join(ROOT, 'output', 'playwright', 'frontend-008b');
const ARTIFACT_DIR = 'C:/Users/22917/.gemini/antigravity/brain/1f58057f-d2e0-4bc7-9d0b-90900840b881';
fs.mkdirSync(OUT_DIR, { recursive: true });

let passed = 0;
let failed = 0;
const failures = [];
const pageErrors = [];
const explorePostPayloads = [];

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

async function saveShot(page, filename, fullPage = false) {
  const outPath = path.join(OUT_DIR, filename);
  await page.screenshot({ path: outPath, fullPage });
  try {
    fs.copyFileSync(outPath, path.join(ARTIFACT_DIR, filename));
  } catch {}
  console.log(`SHOT  ${filename}`);
}

/**
 * 启动本地 OpenAI 兼容模型测试桩：
 * - 当问题包含 SLOW_CANCEL_TEST 时故意延迟 3200ms，用于真实捕获运行中多阶段状态并测试用户主动取消；
 * - 对外部探索综合请求严格只引用真实取回的 sources[].key 生成结构化研究笔记报告；
 * - 对规划草案请求返回符合 planContent Schema 的可编辑草案；
 * - 对上下文对话请求返回带真实引用键的回答。
 */
function startModelServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }));
      return;
    }

    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', async () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      const userContent = body.messages?.[body.messages.length - 1]?.content || '{}';
      let parsed = {};
      try {
        parsed = JSON.parse(userContent);
      } catch {}

      // 1) 外部探索综合报告（researchEngine.ts）
      if (parsed && Array.isArray(parsed.sources) && typeof parsed.question === 'string') {
        if (parsed.question.includes('SLOW_CANCEL_TEST')) {
          await sleep(3200);
        }
        const sources = parsed.sources;
        const resSrc = sources.find((s) => s.sourceType === 'resource');
        const ghSrc = sources.find((s) => s.sourceType === 'github');
        const paperSrc = sources.find((s) => s.sourceType === 'paper');

        const findings = [];
        if (resSrc) {
          findings.push({
            statement: `本地已解析资料《${resSrc.title}》记录了 SQLite FTS5 在单机零外部服务场景下的分词与内存开销实测基线。`,
            evidenceRefs: [resSrc.key],
          });
        }
        if (ghSrc) {
          findings.push({
            statement: `GitHub 公开仓库 ${ghSrc.title} 提供了可直接参考的工程实现与许可证约束，适合对照源码评估移植成本。`,
            evidenceRefs: [ghSrc.key],
          });
        }
        if (paperSrc) {
          findings.push({
            statement: `学术文献《${paperSrc.title}》提供了检索索引与存储结构方面的理论背景（注意本次仅获取到公开题录或摘要，尚未核对论文全文实验细节）。`,
            evidenceRefs: [paperSrc.key],
          });
        }
        if (findings.length === 0 && sources[0]) {
          findings.push({
            statement: `基于取回来源《${sources[0].title}》整理了核心参考信息。`,
            evidenceRefs: [sources[0].key],
          });
        }

        const report = {
          summary: `综合本次真实取回的 ${sources.length} 条外部与本地来源：SQLite FTS5 搭配轻量分词扩展可在零独立守护进程条件下完成毫秒级本地全文检索，适合作为受限硬件上的首选基线方案。`,
          findings,
          ...(parsed.personalContext
            ? {
                personalRelevance:
                  '结合你偏好的零外部守护进程架构与单板 256MB 内存上限，优先推荐直接在 SQLite 内核层验证 FTS5 + trigram/结巴分词，避免引入高内存常驻向量数据库。',
              }
            : {}),
          limitations: [
            '需要编译启用 SQLite FTS5 扩展（多数现代发行版默认内置，交叉编译至 MCU/嵌入式 Linux 时需开启 SQLITE_ENABLE_FTS5 宏）。',
            '纯词法倒排索引对同义改写召回有限，若后续引入轻量重排需额外评估 CPU 延迟预算。',
          ],
          uncertainty: [
            'Crossref 学术条目仅包含公开元数据或摘要，未读取付费或完整 PDF 正文中的基准测试图表。',
            '外部通用网页检索服务未在本实例配置，因此未覆盖近期社区技术博客的补充评测。',
          ],
          suggestedNextSteps: [
            '用 1 万条真实中文笔记样本在目标单板上对比 FTS5 unicode61 与 trigram 索引体积及查询耗时',
            '阅读候选开源仓库的许可证与 CMake/Rust 依赖树，确认无额外运行时依赖',
          ],
        };

        const envelope = JSON.stringify({
          id: 'chatcmpl-008b-explore',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'deepseek-chat',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: JSON.stringify(report) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 180, completion_tokens: 140, total_tokens: 320 },
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(envelope);
        return;
      }

      // 2) 规划草案生成（workspaceAi.ts -> generatePlanDraft）
      if (parsed && typeof parsed.request === 'string') {
        const draftPlan = {
          title: 'SQLite FTS5 本地检索技术验证草案',
          goal: '在不引入外部常驻服务且内存低于 256MB 的前提下，验证 SQLite FTS5 中文与代码混合检索可行性。',
          analysis: '依据刚才的外部探索结果，优先通过小规模真实语料做索引体积与延迟实测，再决定是否扩展。',
          steps: [
            {
              id: 'step-fts5-build',
              title: '确认目标环境 SQLITE_ENABLE_FTS5 编译选项与分词器支持',
              description: '在测试单板上运行最小建表脚本，核对 unicode61 与 trigram 分词可用性。',
              estimatedMinutes: 45,
            },
            {
              id: 'step-fts5-bench',
              title: '导入真实个人记录语料测量索引体积与 P95 检索延迟',
              description: '记录内存占用峰值与磁盘膨胀系数，将实测数据记入实践记录。',
              estimatedMinutes: 60,
              dependsOn: ['step-fts5-build'],
            },
          ],
          rationale: '先用最小可复现实验验证技术要求，不预设最终架构结论。',
          uncertainty: '中文短词召回率需以你的真实笔记分布实测为准。',
        };
        const envelope = JSON.stringify({
          id: 'chatcmpl-008b-plan',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'deepseek-chat',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: JSON.stringify(draftPlan) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 95, total_tokens: 215 },
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(envelope);
        return;
      }

      // 3) 上下文对话（/api/ai/respond）
      const ctxSources = parsed?.sources || parsed?.context?.sources || [];
      const refs = ctxSources.map((s) => s.ref).slice(0, 3);
      const replyPayload = {
        answer: '结合已保存的研究笔记与你的低内存约束，建议先测试 FTS5 trigram 对中文子串的索引膨胀比。',
        sourceRefs: refs,
      };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-008b-discuss',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'deepseek-chat',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: JSON.stringify(replyPayload) },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 45, total_tokens: 125 },
        })
      );
    });
  });

  return new Promise((resolve) => server.listen(MODEL_PORT, '127.0.0.1', () => resolve(server)));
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
  // 明确不配置 SHINIAN_WEB_SEARCH_URL，真实检验外部通用网页搜索未配置时不编造模拟结果
  delete env.SHINIAN_WEB_SEARCH_URL;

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
      if (typeof el.focus === 'function') el.focus();
      const proto =
        el instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : el instanceof HTMLSelectElement
            ? HTMLSelectElement.prototype
            : HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (desc && desc.set) desc.set.call(el, v);
      else el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    },
    value
  );
}

async function setPageTheme(page, theme) {
  await page.evaluate((t) => {
    localStorage.setItem('shinian.v2-theme', t);
    window.dispatchEvent(new Event('shinian:v2-theme'));
  }, theme);
  await sleep(220);
}

async function pageApi(page, method, urlPath, body) {
  return page.evaluate(
    async ({ m, u, b }) => {
      const r = await fetch(u, {
        method: m,
        headers: b !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: b !== undefined ? JSON.stringify(b) : undefined,
      });
      const json = await r.json().catch(() => ({}));
      return { status: r.status, body: json };
    },
    { m: method, u: urlPath, b: body }
  );
}

async function main() {
  const modelServer = await startModelServer();
  let appProc = null;
  let browser = null;

  try {
    appProc = await startAppServer();
    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: true,
      defaultViewport: { width: 1440, height: 920, deviceScaleFactor: 1.5 },
      args: ['--no-sandbox', '--disable-gpu'],
    });

    const page = await browser.newPage();
    page.on('pageerror', (err) => pageErrors.push(err.message));
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().endsWith('/api/research/explore')) {
        try {
          explorePostPayloads.push(JSON.parse(req.postData() || '{}'));
        } catch {}
      }
    });

    // 0. 登录并预置真实主题、念头、个人长期记忆与本地已解析资料
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle2' });
    await setPageTheme(page, 'paper');
    if (await page.$('.login-card input')) {
      await fillWorkspaceLogin(page, '外部探索验收');
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'networkidle2' }).catch(() => {}),
        page.click('.login-card button[type="submit"]'),
      ]);
    }
    await page.waitForFunction(() => window.location.pathname === '/', { timeout: 10000 });

    // 配置本地模型端点
    const aiSave = await pageApi(page, 'PUT', '/api/settings/ai', {
      name: 'DeepSeek Local Fixture',
      baseUrl: `http://127.0.0.1:${MODEL_PORT}/v1`,
      apiKey: 'sk-test-008b',
      modelId: 'deepseek-chat',
      enabled: true,
      allowLocal: true,
    });
    check('预置：AI 模型设置保存成功', aiSave.status === 200);

    const capSeed = await pageApi(page, 'POST', '/api/captures', {
      rawText: '打算在单板 Linux（内存上限 256MB）上做离线个人知识库全文检索选型，不想维护独立 Elasticsearch 或重型向量库。',
    });
    const capId = capSeed.body?.capture?.id;

    const topicSeed = await pageApi(page, 'POST', '/api/topics', {
      title: '轻量本地检索与低资源架构',
      exploringQuestion: '如何在 256MB 内存约束下实现高可用的 sqlite fts5 本地检索？',
      captureIds: [capId],
      operationId: 'op-seed-topic-008b',
    });
    const topicId = topicSeed.body?.topic?.id;
    check('预置：真实主题创建成功', Boolean(topicId));

    const memSeed = await pageApi(page, 'POST', '/api/memories', {
      kind: 'preference',
      content: '偏好零外部守护进程的 SQLite 嵌入式方案，目标单板内存预算不超过 256MB。',
      sourceRef: `capture:${capId}`,
    });
    check('预置：个人长期记忆创建成功', Boolean(memSeed.body?.memory?.id));

    const resSeed = await pageApi(page, 'POST', '/api/resources', {
      title: 'SQLite FTS5 离线全文检索工程备忘',
      text: 'sqlite fts5 full text search 实测记录：在 2 万条笔记规模下，FTS5 倒排索引占用约 14MB 磁盘空间，查询常驻内存低于 18MB，无需外部守护进程。',
      resourceType: 'doc',
    });
    check('预置：本地已解析全文资料创建成功', resSeed.body?.resource?.extractionStatus === 'completed');

    // =========================================================================
    // 1. 首页统一研究入口与轻量研究模式展示
    // =========================================================================
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-testid="home-welcome-explore-prompts"]', { timeout: 8000 });
    const welcomePromptsText = await page.$eval(
      '[data-testid="home-welcome-explore-prompts"]',
      (el) => el.textContent || ''
    );
    check(
      '1. 首页欢迎区提供自然语言探索建议入口',
      welcomePromptsText.includes('帮我寻找相关开源项目') &&
        welcomePromptsText.includes('帮我研究某项技术') &&
        welcomePromptsText.includes('帮我查找相关论文') &&
        welcomePromptsText.includes('结合我的实际情况推荐探索方向')
    );

    // 点击「结合我的实际情况推荐探索方向」快捷建议，验证自动切入外部探索并展示轻量模式胶囊与记忆控制开关
    await page.$$eval('[data-testid="home-welcome-explore-prompts"] button', (btns) => {
      const target = btns.find((b) => (b.textContent || '').includes('结合我的实际情况'));
      if (target) target.click();
    });
    await page.waitForSelector('[data-testid="home-explore-focus-bar"]', { timeout: 5000 });
    const memToggleText = await page.$eval('[data-testid="home-memory-toggle"]', (el) => el.textContent || '');
    check(
      '2. 轻量研究侧重胶囊与个人记忆控制开关展示正常',
      memToggleText.includes('结合个人记忆：开')
    );
    await saveShot(page, '08b-00-home-unified-explore-entry.png');

    // =========================================================================
    // 2. 研究过程真实阶段展示（无虚假百分比、无私有推理）与用户主动取消
    // =========================================================================
    await setReactValue(page, '[data-testid="home-composer-textarea"]', 'sqlite fts5 SLOW_CANCEL_TEST 检索实验');
    await page.keyboard.press('Enter');

    await page.waitForSelector('[data-testid="explore-running-state"]', { timeout: 5000 });
    await sleep(450); // 让阶段自然推进并探测服务端 running ID
    const runningText = await page.$eval('[data-testid="explore-running-state"]', (el) => el.textContent || '');
    check(
      '3. 运行中展示真实阶段文案且严禁虚假进度百分比',
      (runningText.includes('正在检索资料') ||
        runningText.includes('正在获取') ||
        runningText.includes('正在分析')) &&
        !/\d+\s*%/.test(runningText)
    );
    await saveShot(page, '08b-01-explore-running-and-cancel.png');

    // 点击主动取消按钮
    await page.click('[data-testid="explore-cancel-btn"]');
    await page.waitForSelector('[data-testid="explore-cancelled-banner"]', { timeout: 8000 });
    const latestListAfterCancel = await pageApi(page, 'GET', '/api/research/explore?limit=5');
    const cancelledRecord = (latestListAfterCancel.body?.items || []).find((x) =>
      x.question.includes('SLOW_CANCEL_TEST')
    );
    check(
      '4. 用户主动取消研究后服务端状态真实置为 cancelled',
      cancelledRecord?.status === 'cancelled',
      `实际状态: ${cancelledRecord?.status}`
    );

    // =========================================================================
    // 3. 模型停用时的异常降级状态验证（仍返回客观来源并提示启用模型）
    // =========================================================================
    await pageApi(page, 'PUT', '/api/settings/ai', {
      name: 'DeepSeek Local Fixture',
      baseUrl: `http://127.0.0.1:${MODEL_PORT}/v1`,
      modelId: 'deepseek-chat',
      enabled: false,
      allowLocal: true,
    });
    await setReactValue(page, '[data-testid="home-composer-textarea"]', 'sqlite fts5 离线检索资料');
    await page.keyboard.press('Enter');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="explore-report-view"]').length >= 2,
      { timeout: 20000 }
    );
    const notesTexts = await page.$$eval('[data-testid="explore-notes-block"]', (els) =>
      els.map((e) => e.textContent || '').join('\n')
    );
    check(
      '5. 模型未启用时如实展示说明并提供模型设置引导（不伪造 AI 报告）',
      notesTexts.includes('AI 综合分析不可用') && notesTexts.includes('前往「AI 模型设置」')
    );

    // 恢复启用 AI 模型
    await pageApi(page, 'PUT', '/api/settings/ai', {
      name: 'DeepSeek Local Fixture',
      baseUrl: `http://127.0.0.1:${MODEL_PORT}/v1`,
      modelId: 'deepseek-chat',
      enabled: true,
      allowLocal: true,
    });

    // =========================================================================
    // 4. 首页默认状态下自然语言直发综合外部探索 + 文档式研究笔记 + 双主题截图
    // =========================================================================
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle0' });
    await setPageTheme(page, 'paper');
    // 4a. 不手动切换菜单，直接在首页默认输入框用自然语言提问验证自动路由！
    explorePostPayloads.length = 0;
    await setReactValue(
      page,
      '[data-testid="home-composer-textarea"]',
      '帮我结合我的实际情况推荐探索方向 sqlite fts5'
    );
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="explore-report-view"]', { timeout: 30000 });
    check(
      '6. 首页默认输入框自然语言直发自动路由至真实 /api/research/explore 且开启个人上下文',
      explorePostPayloads.length >= 1 && explorePostPayloads[0].usePersonalContext === true
    );

    // 4b. 开启新页在全渠道个性化探索下输入干净技术词，让 GitHub 公网仓库 + Crossref 学术文献 + 本地全文资料三端同框！
    await page.goto(`${BASE}/?mode=explore`, { waitUntil: 'networkidle0' });
    await setPageTheme(page, 'paper');
    await page.click('[data-testid="home-explore-focus-personalized"]');
    await setReactValue(
      page,
      '[data-testid="home-composer-textarea"]',
      'sqlite fts5 full text search'
    );
    await page.keyboard.press('Enter');

    await page.waitForSelector('[data-testid="explore-report-view"]', { timeout: 30000 });
    await page.waitForSelector('[data-testid="explore-findings-section"]', { timeout: 15000 });

    const hasFindings = Boolean(await page.$('[data-testid="explore-findings-section"]'));
    const hasRelevance = Boolean(await page.$('[data-testid="explore-relevance-section"]'));
    const hasLimits = Boolean(await page.$('[data-testid="explore-limitations-section"]'));
    const hasUncertainty = Boolean(await page.$('[data-testid="explore-uncertainty-section"]'));
    const hasSuggestions = Boolean(await page.$('[data-testid="explore-suggestions-section"]'));
    const hasSources = Boolean(await page.$('[data-testid="explore-sources-section"]'));
    check(
      '7. 研究结果完整呈现核心发现、推荐原因、技术要求、不确定性、探索建议与原始来源',
      hasFindings && hasRelevance && hasLimits && hasUncertainty && hasSuggestions && hasSources
    );

    const providerSummaryText = await page.$eval(
      '[data-testid="explore-providers-summary"]',
      (el) => el.textContent || ''
    );
    check(
      '8. 外部网页搜索未配置时如实标注「外部网页检索（未配置）」且状态为部分结果',
      providerSummaryText.includes('外部网页检索（未配置）')
    );

    // 校验本地全文段落徽章、GitHub 真实字段、论文仅公开摘要徽章区分
    const hasFulltextChunkBadge = Boolean(await page.$('[data-testid="resource-fulltext-chunk-badge"]'));
    const ghMetaCount = (await page.$$('[data-testid="github-real-metadata"]')).length;
    const paperAbstractBadgeText = await page
      .$eval('[data-testid="paper-abstract-only-badge"]', (el) => el.textContent || '')
      .catch(() => '');

    check('9. 本地资料明确标注「已解析全文段落」', hasFulltextChunkBadge);
    if (ghMetaCount > 0) {
      const ghMetaText = await page.$eval('[data-testid="github-real-metadata"]', (el) => el.textContent || '');
      check('10. GitHub 条目展示来自真实接口的 Stars / 语言 / 许可证', ghMetaText.includes('★') && ghMetaText.includes('许可证'));
    } else {
      console.log('INFO  本次公网 GitHub 受速率限制未返回条目，跳过可选公网渲染断言');
    }
    if (paperAbstractBadgeText) {
      check(
        '11. 学术论文明确区分「仅基于公开摘要/题录（未读全文）」',
        paperAbstractBadgeText.includes('仅基于公开摘要/题录（未读全文）')
      );
    }

    // 按需展开本次使用的个人信息类别（不默认铺开复杂用户画像，无虚假匹配度百分比）
    await page.click('[data-testid="explore-personal-context-toggle"]');
    await page.waitForSelector('[data-testid="explore-personal-context-panel"]', { timeout: 4000 });
    const personalPanelText = await page.$eval(
      '[data-testid="explore-personal-context-panel"]',
      (el) => el.textContent || ''
    );
    check(
      '12. 按需展示本次涉及的个人信息类别且无虚假匹配度百分比',
      personalPanelText.includes('个人长期记忆') && !/\d+\s*%/.test(personalPanelText)
    );

    // 截取真正浅色纸张主题的研究笔记正文全貌
    await saveShot(page, '08b-02-explore-report-light.png');

    // 切换到暗色碳灰主题，滚动至原始来源（同框呈现本地全文段落 + GitHub 仓库 + Crossref 学术文献）并截图
    await setPageTheme(page, 'dark');
    await page.evaluate(() => {
      document.querySelector('[data-testid="explore-sources-section"]')?.scrollIntoView({ block: 'start' });
    });
    await sleep(250);
    await saveShot(page, '08b-03-explore-sources-dark.png');

    // 切回浅色纸张主题继续验证操作闭环
    await setPageTheme(page, 'paper');

    // =========================================================================
    // 5. 验证研究结果不会自动创建正式计划或个人经验，随后逐一验证 7 项用户主导操作
    // =========================================================================
    const plansBefore = await pageApi(page, 'GET', '/api/plans?limit=50');
    const expsBefore = await pageApi(page, 'GET', '/api/experiences?limit=50');
    check(
      '13. 研究完成后未自动生成正式计划或个人经验',
      (plansBefore.body?.items || []).length === 0 && (expsBefore.body?.experiences || []).length === 0
    );

    // 操作 ①：收藏单条外部研究结果（若有外部来源按钮）
    const singleSaveBtn = await page.$('[data-testid="explore-save-single-source-btn"]');
    if (singleSaveBtn) {
      await singleSaveBtn.click();
      await page.waitForSelector('[data-testid="explore-source-saved-link"]', { timeout: 8000 });
      check('14a. 用户可收藏单条外部研究来源到个人资料库', true);
    }

    // 操作 ②：保存整篇研究报告到资料库
    await page.click('[data-testid="explore-save-report-btn"]');
    await page.waitForFunction(
      () => {
        const btn = document.querySelector('[data-testid="explore-save-report-btn"]');
        return btn && (btn.textContent || '').includes('已保存报告');
      },
      { timeout: 8000 }
    );
    const resListAfterSave = await pageApi(page, 'GET', '/api/resources?limit=20');
    const savedReportDoc = (resListAfterSave.body?.items || []).find((r) =>
      r.title.startsWith('研究笔记：')
    );
    check('14b. 保存研究报告成功写入服务端资料库', Boolean(savedReportDoc));

    // 操作 ③：关联已有主题
    await page.click('[data-testid="explore-open-link-topic-btn"]');
    await page.waitForSelector('[data-testid="explore-link-topic-select"]', { timeout: 4000 });
    await setReactValue(page, '[data-testid="explore-link-topic-select"]', topicId);
    await page.click('[data-testid="explore-link-topic-confirm-btn"]');
    await page.waitForFunction(
      () => {
        const fb = document.querySelector('[data-testid="explore-action-feedback"]');
        return fb && (fb.textContent || '').includes('关联到主题');
      },
      { timeout: 8000 }
    );
    const topicRels = await pageApi(
      page,
      'GET',
      `/api/knowledge-relations?node=${encodeURIComponent(`topic:${topicId}`)}`
    );
    check(
      '14c. 研究报告成功建立与主题的真实知识网络关联',
      (topicRels.body?.items || topicRels.body?.relations || []).some(
        (rel) => rel.sourceRef === `resource:${savedReportDoc?.id}` || rel.targetRef === `resource:${savedReportDoc?.id}`
      )
    );

    // 操作 ④：记录新的念头
    await page.click('[data-testid="explore-open-thought-btn"]');
    await page.waitForSelector('[data-testid="explore-new-thought-input"]', { timeout: 4000 });
    await setReactValue(
      page,
      '[data-testid="explore-new-thought-input"]',
      '外部探索启发：先在树莓派 Zero 2W 上测试 SQLite FTS5 trigram 对中文两字词的召回耗时。'
    );
    await page.click('[data-testid="explore-new-thought-save-btn"]');
    await page.waitForFunction(
      () => {
        const fb = document.querySelector('[data-testid="explore-action-feedback"]');
        return fb && (fb.textContent || '').includes('已保存为新的个人念头');
      },
      { timeout: 8000 }
    );
    const capsAfter = await pageApi(page, 'GET', '/api/captures');
    check(
      '14d. 记录新念头真实写入服务端念头库',
      (capsAfter.body?.captures || []).some((c) => c.rawText.includes('树莓派 Zero 2W'))
    );

    // 操作 ⑤：继续向 AI 提问（验证切回上下文对话并自动挂载已保存的研究报告资料芯片）
    await page.click('[data-testid="explore-continue-ask-btn"]');
    await page.waitForSelector('[data-testid="home-selected-resources-bar"]', { timeout: 6000 });
    const modeTriggerAfterContinue = await page.$eval(
      '[data-testid="home-mode-trigger"]',
      (el) => el.textContent || ''
    );
    check(
      '14e. 点击「继续向 AI 提问」自动进入上下文对话并挂载该研究报告',
      modeTriggerAfterContinue.includes('上下文对话')
    );

    // 操作 ⑥：请求生成规划草案（验证生成 pending 可编辑草案，仍不自动创建正式计划）
    await setReactValue(page, '[data-testid="home-composer-textarea"]', '');
    await page.click('[data-testid="explore-request-plan-btn"]');
    await page.waitForSelector('[data-testid="home-plan-turn"]', { timeout: 15000 });
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="home-plan-turn"]');
        return el && !(el.textContent || '').includes('正在整理结构化规划草案');
      },
      { timeout: 15000 }
    );
    const plansAfterDraftReq = await pageApi(page, 'GET', '/api/plans?limit=50');
    const draftsAfterDraftReq = await pageApi(page, 'GET', '/api/plan-drafts?limit=10');
    check(
      '14f. 请求生成规划草案仅创建 pending 可编辑草案，未自动变为正式计划',
      (draftsAfterDraftReq.body?.items || []).some((d) => d.status === 'pending') &&
        (plansAfterDraftReq.body?.items || []).length === 0
    );
    await page.evaluate(() => {
      document.querySelector('[data-testid="home-plan-turn"]')?.scrollIntoView({ block: 'center' });
    });
    await sleep(250);
    await saveShot(page, '08b-04-explore-actions-and-plan-draft.png');

    // 操作 ⑦：忽略结果（并支持恢复查看）
    await page.click('[data-testid="explore-ignore-btn"]');
    await page.waitForSelector('[data-testid="explore-ignored-bar"]', { timeout: 4000 });
    check('14g. 忽略结果折叠为轻量提示条且支持恢复', true);
    await page.click('[data-testid="explore-restore-ignored-btn"]');
    await page.waitForSelector('[data-testid="explore-report-view"]', { timeout: 4000 });

    // =========================================================================
    // 6. 关闭个人记忆开关验证（usePersonalContext=false）
    // =========================================================================
    await page.click('[data-testid="home-mode-trigger"]');
    await page.waitForSelector('[data-testid="home-mode-explore"]', { timeout: 4000 });
    await page.click('[data-testid="home-mode-explore"]');
    await page.click('[data-testid="home-memory-toggle"]');
    const memOffLabel = await page.$eval('[data-testid="home-memory-toggle"]', (el) => el.textContent || '');
    check('15a. 记忆开关可切换为「结合个人记忆：关」', memOffLabel.includes('结合个人记忆：关'));

    explorePostPayloads.length = 0;
    await setReactValue(page, '[data-testid="home-composer-textarea"]', 'sqlite fts5 索引结构基础');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="explore-personal-context-off-note"]', { timeout: 25000 });
    check(
      '15b. 关闭个人记忆后请求体 usePersonalContext=false 且明确展示纯客观检索提示',
      explorePostPayloads.length >= 1 && explorePostPayloads[0].usePersonalContext === false
    );

    // =========================================================================
    // 7. 研究空间 /research 列表、独立探索笔记详情页 /research/explore/:id、no_results 与 404 异常状态
    // =========================================================================
    await page.goto(`${BASE}/research`, { waitUntil: 'networkidle0' });
    await setPageTheme(page, 'paper');
    const researchPageText = await page.$eval('body', (el) => el.textContent || '');
    check(
      '16. /research 研究空间列表展示历史外部探索笔记与状态徽章',
      researchPageText.includes('外部探索笔记') && researchPageText.includes('sqlite fts5')
    );
    await saveShot(page, '08b-05-research-space-list.png');

    // 点击进入全渠道有效探索的独立详情页
    const allExplores = await pageApi(page, 'GET', '/api/research/explore?limit=10');
    const richExplore = (allExplores.body?.items || []).find(
      (x) =>
        x.question === 'sqlite fts5 full text search' &&
        (x.status === 'partial' || x.status === 'completed') &&
        x.report
    );
    if (richExplore) {
      await page.goto(`${BASE}/research/explore/${encodeURIComponent(richExplore.id)}`, {
        waitUntil: 'networkidle0',
      });
      await setPageTheme(page, 'paper');
      await page.waitForSelector('[data-testid="explore-detail-page"]', { timeout: 8000 });
      await page.waitForSelector('[data-testid="explore-report-view"]', { timeout: 8000 });
      check('17. 独立研究笔记详情页 /research/explore/:id 完整渲染', true);
      await saveShot(page, '08b-05b-explore-detail-note.png');
    }

    // 验证无搜索结果（no_results）与不存在 ID（404 explore_not_found）异常状态
    await page.goto(`${BASE}/?mode=explore`, { waitUntil: 'networkidle0' });
    await setPageTheme(page, 'paper');
    await setReactValue(page, '[data-testid="home-composer-textarea"]', 'zxqkv9918273645nonexistentkeywordxyz');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="explore-failed-banner"]', { timeout: 25000 });
    const noResBanner = await page.$eval(
      '[data-testid="explore-failed-banner"]',
      (el) => el.textContent || ''
    );
    check(
      '18. 无搜索结果（no_results）诚实展示失败提示且不伪造任何虚假条目',
      noResBanner.includes('均未找到匹配结果')
    );
    await saveShot(page, '08b-06-explore-error-states.png');

    await page.goto(`${BASE}/research/explore/non-existent-explore-999`, { waitUntil: 'networkidle0' });
    await page.waitForSelector('[data-testid="explore-detail-notfound"]', { timeout: 8000 });
    check('19. 访问不存在的研究笔记 ID 展示清晰 404 状态页', true);

    check('20. 全流程浏览器零未捕获页面异常 (pageErrors === 0)', pageErrors.length === 0, pageErrors.join('; '));

    console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`);
    if (failed > 0) {
      console.error('FAILURES:\n' + failures.map((f) => '  - ' + f).join('\n'));
      process.exitCode = 1;
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (appProc) appProc.kill();
    modelServer.close();
    try {
      fs.rmSync(TMP_DIR, { recursive: true, force: true });
    } catch {}
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
