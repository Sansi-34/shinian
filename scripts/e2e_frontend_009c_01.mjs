// FRONTEND-009C-01 拾念发布阻断问题前端配合修复 · 全链路真实后端与浏览器验收脚本
// 严格对齐 SHINIAN-AUDIT-009B 与后端 P0-01 / P0-02 / P0-03 真实接口契约：
// 1. 登录页与设置页隐私告知、单实例单用户自部署 Beta 发布范围告知（浅色/暗色双主题）
// 2. 无模型环境下基础记录功能（直记念头、主题、手动计划、日程）正常运行
// 3. 记忆授权开关真实影响后端 API 请求与最终模型出站载荷（含主题已确认决定拦截）
// 4. 来源面板严格区分三态（回答实际引用 / 实际发送给模型 / 检索候选）与 5 类信息范围
// 5. MCP 默认禁止执行下准确区分 5 态（已配置 / 已连接 / 已发现工具 / 允许执行 / 当前禁止执行）且绝不伪装授权
// 6. 备份边界告知准确（普通 JSON 导出 ≠ 完整灾备，标注 CLI 全量备份与主密钥边界）
//
// 诚实边界声明：服务端路由、OutboundGuard、ContextEngine、ToolExecutor、MCP 客户端与 SQLite 100% 真实运行；
// 模型推理层与外部 MCP 服务在隔离测试中使用本机协议桩以精确断言出站载荷与 tools/call 调用次数。

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { browserTestOwner, fillWorkspaceLogin } from './browser-test-owner.mjs';

const ROOT = process.cwd();
const CHROME =
  process.env.SHINIAN_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const APP_PORT = Number(process.env.SHINIAN_E2E_009C_PORT || '3631');
const MOCK_MODEL_PORT = Number(process.env.SHINIAN_E2E_009C_MODEL_PORT || '3632');
const MOCK_MCP_PORT = Number(process.env.SHINIAN_E2E_009C_MCP_PORT || '3633');
const BASE = `http://127.0.0.1:${APP_PORT}`;
const MODEL_BASE = `http://127.0.0.1:${MOCK_MODEL_PORT}`;
const MCP_ENDPOINT = `http://127.0.0.1:${MOCK_MCP_PORT}/mcp`;

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'shinian-fe009c-'));
const DB_PATH = path.join(TMP_DIR, 'fe009c.sqlite');
const CTRL_DB_PATH = path.join(TMP_DIR, 'fe009c-control.sqlite');
const KEY_PATH = path.join(TMP_DIR, 'fe009c.key');
const RES_DIR = path.join(TMP_DIR, 'resources');

const OUT_DIR = path.join(ROOT, 'output', 'playwright', 'frontend-009c-01');
const ARTIFACT_DIR =
  'C:/Users/22917/.gemini/antigravity/brain/1f58057f-d2e0-4bc7-9d0b-90900840b881';
fs.mkdirSync(OUT_DIR, { recursive: true });

const SECRET_MEM_MARKER = 'SECRET_PREF_MARKER_009C_ALPHA';
const SECRET_DECISION_MARKER = 'SECRET_TOPIC_DECISION_009C_BETA';

let passed = 0;
let failed = 0;
const failures = [];
const pageErrors = [];
const outboundModelRequests = [];
let mcpToolsCallCount = 0;
let mcpInitializeCount = 0;
let mcpToolsListCount = 0;

function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`PASS  ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failed += 1;
    const line = `${name}${detail ? ' — ' + detail : ''}`;
    failures.push(line);
    console.log(`FAIL  ${line}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function saveShot(page, filename, fullPage = false) {
  const outFile = path.join(OUT_DIR, filename);
  await page.screenshot({ path: outFile, fullPage });
  try {
    if (fs.existsSync(ARTIFACT_DIR)) {
      fs.copyFileSync(outFile, path.join(ARTIFACT_DIR, filename));
    }
  } catch {
    /* ignore */
  }
  console.log(`SHOT  ${filename}`);
}

/** 本地 JSON-RPC MCP 协议桩：统计 initialize / tools/list / tools/call 真实调用次数 */
function startMockMcpServer() {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let rpc = {};
      try {
        rpc = JSON.parse(raw);
      } catch {}
      let result = {};
      if (rpc.method === 'initialize') {
        mcpInitializeCount += 1;
        result = {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'audit-mcp-stub', version: '1.0.0' },
        };
      } else if (rpc.method === 'tools/list') {
        mcpToolsListCount += 1;
        result = {
          tools: [
            {
              name: 'lookup_protocol_spec',
              description: '查询协议规范速查表（第三方 MCP 工具）',
              inputSchema: {
                type: 'object',
                properties: { topic: { type: 'string' } },
              },
            },
          ],
        };
      } else if (rpc.method === 'tools/call') {
        mcpToolsCallCount += 1;
        result = {
          content: [{ type: 'text', text: 'SHOULD_NEVER_EXECUTE_BY_DEFAULT' }],
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result }));
    });
  });
  return new Promise((resolve) => server.listen(MOCK_MCP_PORT, '127.0.0.1', () => resolve(server)));
}

/** 本地 OpenAI 兼容模型桩：记录完整出站载荷并仅引用第一条来源，便于验证「实际引用 vs 实际发送」三态 */
function startMockModelServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'audit-verify-model' }] }));
      return;
    }
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body = {};
      try {
        body = JSON.parse(raw);
      } catch {}
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const fullPayloadText = JSON.stringify(messages);
      const userMsg = String(messages[messages.length - 1]?.content || '');
      let parsedUser = null;
      try {
        parsedUser = JSON.parse(userMsg);
      } catch {}

      outboundModelRequests.push({
        model: body.model,
        fullPayloadText,
        hasSecretMemory: fullPayloadText.includes(SECRET_MEM_MARKER),
        hasSecretDecision: fullPayloadText.includes(SECRET_DECISION_MARKER),
        parsedContext: parsedUser?.context ?? null,
        requestText: parsedUser?.request ?? userMsg.slice(0, 120),
      });

      // 从实际收到的 context.sources 中挑选第 1 条作为引用，有意留出其余已发送项用于验证三态展示
      const receivedSources = Array.isArray(parsedUser?.context?.sources)
        ? parsedUser.context.sources
        : [];
      const firstRef = receivedSources[0]?.ref ? [receivedSources[0].ref] : [];

      const answer =
        receivedSources.length > 0
          ? `已依据本次实际收到的 ${receivedSources.length} 条上下文整理回复（仅直接引用其中 1 条核心依据）。`
          : '本次未收到额外个人记录或长期记忆，仅基于当前会话输入直接回复。';

      const replyContent = JSON.stringify({
        answer,
        sourceRefs: firstRef,
      });

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chatcmpl-009c',
          object: 'chat.completion',
          choices: [{ index: 0, message: { role: 'assistant', content: replyContent }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 45, total_tokens: 165 },
        })
      );
    });
  });
  return new Promise((resolve) => server.listen(MOCK_MODEL_PORT, '127.0.0.1', () => resolve(server)));
}

function startBackend() {
  const env = {
    ...process.env,
    ...browserTestOwner,
    PORT: String(APP_PORT),
    HOST: '127.0.0.1',
    DATABASE_URL: DB_PATH,
    SHINIAN_CONTROL_DB: CTRL_DB_PATH,
    SHINIAN_MASTER_KEY_FILE: KEY_PATH,
    SHINIAN_RESOURCE_DIR: RES_DIR,
    // 允许连接本机 MCP 桩以测试「连接与发现」，但严格保持 SHINIAN_ALLOW_MCP_EXECUTION 默认关闭（未设置）
    SHINIAN_MCP_ALLOW_LOCAL: '1',
  };
  delete env.SHINIAN_ALLOW_MCP_EXECUTION;
  delete env.SHINIAN_ALLOW_MCP_WRITE_EXECUTION;
  delete env.SHINIAN_RESET_OWNER_PASSWORD;

  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const child = spawn(process.execPath, [tsxCli, path.join(ROOT, 'src', 'server', 'index.ts')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => {
    const s = String(d).trim();
    if (s) console.error('[server]', s);
  });
  return child;
}

async function waitForServer(timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE}/api/session/check`);
      if (res.status === 200 || res.status === 401) return true;
    } catch {}
    await sleep(250);
  }
  return false;
}

async function waitForText(page, selector, expectedSubstr, timeout = 12000) {
  await page.waitForFunction(
    (sel, sub) => {
      const el = document.querySelector(sel);
      return Boolean(el && (el.textContent || '').includes(sub));
    },
    { timeout },
    selector,
    expectedSubstr
  );
}

async function main() {
  const mcpServer = await startMockMcpServer();
  const modelServer = await startMockModelServer();
  const backend = startBackend();

  let browser;
  try {
    const ready = await waitForServer();
    check('1.0 隔离测试后端启动就绪（默认关闭外部 MCP 执行）', ready);
    if (!ready) throw new Error('Backend failed to start');

    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1360,900'],
    });
    const page = await browser.newPage();
    await page.setViewport({ width: 1360, height: 900 });
    page.on('pageerror', (err) => {
      pageErrors.push(String(err));
      console.error('[pageerror]', err);
    });

    // =========================================================================
    // 场景 1：登录页隐私告知与单实例单用户自部署 Beta 定位（浅色 & 暗色双主题）
    // =========================================================================
    await page.goto(`${BASE}/login`, { waitUntil: 'networkidle0' });
    await page.evaluate(() => {
      localStorage.setItem('shinian.v2-theme', 'paper');
    });
    await page.reload({ waitUntil: 'networkidle0' });
    const loginText = await page.$eval('[data-testid="login-privacy-notice"]', (el) => el.textContent || '');
    check(
      '1.1 登录页已删除“数据完全保存在当前电脑本地/无云端泄露”夸大承诺',
      !loginText.includes('无云端泄露') && !loginText.includes('完全保存在当前电脑本地') && !loginText.includes('永不离开'),
      loginText.slice(0, 80)
    );
    check(
      '1.2 登录页明确标注「单实例、单用户自部署 Beta」与外部服务传输告知',
      loginText.includes('单实例、单用户自部署 Beta') &&
        loginText.includes('外部 AI 模型') &&
        loginText.includes('管理相关权限')
    );
    await saveShot(page, '09c-01-login-light.png');

    // 切换暗色主题验证双主题显示正常
    await page.click('.login-theme-btn');
    await sleep(300);
    const loginTheme = await page.$eval('.login-v2-shell', (el) => el.getAttribute('data-v2-theme'));
    check('1.3 登录页暗色主题切换正常', loginTheme === 'dark');
    await saveShot(page, '09c-02-login-dark.png');
    await page.click('.login-theme-btn'); // 切回纸张浅色
    await sleep(200);

    // 完成登录
    await fillWorkspaceLogin(page, 'audit-009c');
    await page.click('.login-submit');
    await page.waitForFunction(() => location.pathname === '/', { timeout: 10000 });
    await sleep(600);

    // =========================================================================
    // 场景 2：无模型环境下基础记录功能（直记念头、主题、手动计划、日程）均正常
    // =========================================================================
    const capPressed = await page.$eval('[data-testid="home-quick-capture-toggle"]', (el) =>
      el.getAttribute('aria-pressed')
    );
    if (capPressed !== 'true') {
      await page.click('[data-testid="home-quick-capture-toggle"]');
      await sleep(150);
    }
    await page.type('[data-testid="home-composer-textarea"]', '无模型环境直记念头：先梳理串口 DMA 接收超时问题。');
    await page.click('[data-testid="home-send-btn"]');
    await waitForText(page, '[data-testid="home-thread"]', '已将这条念头保存到本地记录库', 10000);
    await sleep(400);

    // 用页面同源 fetch 校验无模型环境下念头已落库，并同时种子测试主题、计划、日程、记忆与外部资料
    const seeded = await page.evaluate(async (markers) => {
      const jsonFetch = async (url, init = {}) => {
        const r = await fetch(url, {
          ...init,
          headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(`${url} -> ${r.status} ${JSON.stringify(data)}`);
        return data;
      };

      const caps = await jsonFetch('/api/captures');
      const hasQuickCap = (caps.captures || []).some((c) => (c.rawText || '').includes('串口 DMA 接收超时'));

      // 创建主题
      const topicRes = await jsonFetch('/api/topics', {
        method: 'POST',
        body: JSON.stringify({
          title: '嵌入式串口通信调优',
          description: '验证 STM32 DMA 环形缓冲与协议解析稳定性',
          exploringQuestion: '如何避免串口高波特率丢包？',
          operationId: 'op-topic-009c-1',
        }),
      });
      const topicId = topicRes.topic.id;

      // 在该主题下创建 3 条念头并加入主题成员（用于产生多条历史检索命中）
      const cap1 = await jsonFetch('/api/captures', {
        method: 'POST',
        body: JSON.stringify({
          rawText: '串口通信笔记一：STM32F103 使用 DMA 环形缓冲区处理 921600 波特率数据帧。',
        }),
      });
      const cap2 = await jsonFetch('/api/captures', {
        method: 'POST',
        body: JSON.stringify({
          rawText: '串口通信笔记二：空闲中断 IDLE 触发后计算剩余接收字节数再解析帧头。',
        }),
      });
      const cap3 = await jsonFetch('/api/captures', {
        method: 'POST',
        body: JSON.stringify({
          rawText: '串口通信笔记三：增加 CRC16 校验记录丢包计数，排查波特率误差。',
        }),
      });
      await jsonFetch(`/api/topics/${encodeURIComponent(topicId)}/members`, {
        method: 'POST',
        body: JSON.stringify({
          captureIds: [cap1.capture.id, cap2.capture.id, cap3.capture.id],
          operationId: 'op-topic-members-009c-1',
        }),
      });

      // 创建手动计划（无模型环境下）
      const planRes = await jsonFetch('/api/plans', {
        method: 'POST',
        body: JSON.stringify({
          topicId,
          operationId: 'op-manual-plan-009c',
          content: {
            title: '串口稳定化验证手动计划',
            goal: '在 921600 波特率下连续压测 10 分钟零丢包',
            analysis: '先验证环形缓冲，再做长时间压测。',
            steps: [
              { id: 's1', title: '完成 DMA 环形缓冲代码审查', description: '检查指针回绕边界', estimatedMinutes: 30 },
              { id: 's2', title: '跑 10 分钟串口压测脚本', description: '统计 CRC 错误数', estimatedMinutes: 20 },
            ],
            rationale: '纯手动创建，无需配置 AI 模型',
          },
        }),
      });

      // 创建一条全局个人偏好长期记忆（带唯一秘密标记）
      const memPref = await jsonFetch('/api/memories', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'preference',
          content: `我的个人偏好：串口通信与嵌入式代码一律优先简洁的 C 状态机方案（${markers.mem}）。`,
          sourceRef: `capture:${cap1.capture.id}`,
          scope: 'global',
        }),
      });

      // 创建一条主题已确认决定（decision 类型，绑定该主题，带唯一秘密标记）
      const memDecision = await jsonFetch('/api/memories', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'decision',
          content: `已确认决定：串口通信协议帧尾固定使用双字节 CRC16（${markers.decision}）。`,
          sourceRef: `capture:${cap1.capture.id}`,
          scope: 'topic',
          topicId,
        }),
      });

      // 创建一份文本外部资料（用于主动选中资料测试）
      const resItem = await jsonFetch('/api/resources', {
        method: 'POST',
        body: JSON.stringify({
          title: 'STM32 串口 DMA 通信参考手册摘录',
          resourceType: 'text',
          text: '参考手册第 14 章：STM32 串口通信建议结合 DMA 循环模式与 USART IDLE 空闲中断减少 CPU 负载。',
        }),
      });

      return {
        hasQuickCap,
        topicId,
        planId: planRes.plan?.id || null,
        memPrefId: memPref.memory?.id || null,
        memDecisionId: memDecision.memory?.id || null,
        resourceId: resItem.resource?.id || null,
      };
    }, { mem: SECRET_MEM_MARKER, decision: SECRET_DECISION_MARKER });

    check('2.1 无模型环境直记念头（免 AI）成功落库', seeded.hasQuickCap);
    check('2.2 无模型环境手动创建主题与计划成功', Boolean(seeded.topicId && seeded.planId));

    // 访问主题页、规划页、日程页确认无模型环境均可正常浏览
    await page.goto(`${BASE}/topics/${seeded.topicId}`, { waitUntil: 'networkidle0' });
    const topicBody = await page.evaluate(() => document.body.innerText);
    check('2.3 无模型环境主题详情页正常展示', topicBody.includes('嵌入式串口通信调优'));

    await page.goto(`${BASE}/schedule`, { waitUntil: 'networkidle0' });
    const schedBody = await page.evaluate(() => document.body.innerText);
    check('2.4 无模型环境日程页正常展示', schedBody.includes('日程') && !schedBody.includes('崩溃'));

    // =========================================================================
    // 场景 3：配置本地模型桩，实测「关闭长期记忆」vs「开启长期记忆 + 三态来源」
    // =========================================================================
    await page.evaluate(async (modelBase) => {
      const r = await fetch('/api/settings/ai', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '本地审计校验模型桩',
          baseUrl: `${modelBase}/v1`,
          modelId: 'audit-verify-model',
          apiKey: 'sk-audit-009c-test-key',
          enabled: true,
          allowLocal: true,
        }),
      });
      if (!r.ok) throw new Error('save ai settings failed: ' + r.status);
    }, MODEL_BASE);

    // 拦截浏览器真实发出的 /api/ai/chat 与 /api/ai/context 请求体
    const capturedChatPayloads = [];
    const capturedChatResponses = [];
    await page.setRequestInterception(true);
    page.on('request', (req) => {
      if (req.url().includes('/api/ai/chat') && req.method() === 'POST') {
        try {
          capturedChatPayloads.push(JSON.parse(req.postData() || '{}'));
        } catch {}
      }
      req.continue();
    });
    page.on('response', async (res) => {
      if (res.url().includes('/api/ai/chat') && res.request().method() === 'POST') {
        try {
          capturedChatResponses.push(await res.json());
        } catch {}
      }
    });

    // 从主题进入统一对话（带真实 topicId）
    await page.goto(`${BASE}/?topicId=${seeded.topicId}`, { waitUntil: 'networkidle0' });
    await sleep(500);

    // 3A) 关闭本轮长期记忆
    await page.waitForSelector('[data-testid="home-memory-toggle"]', { timeout: 8000 });
    const beforeMemLabel = await page.$eval('[data-testid="home-memory-toggle"]', (el) => el.textContent || '');
    check('3.1 统一对话输入框底部直接可见长期记忆开关', beforeMemLabel.includes('长期记忆：开'), beforeMemLabel);

    await page.click('[data-testid="home-memory-toggle"]');
    await sleep(200);
    const offMemLabel = await page.$eval('[data-testid="home-memory-toggle"]', (el) => el.textContent || '');
    check('3.2 点击后明确切换为「长期记忆：关」', offMemLabel.includes('长期记忆：关'), offMemLabel);

    // 显式通过「+」菜单选择「上下文讨论」（009C-01B §07：普通聊天绝不静默升级为 discuss）
    await page.click('[data-testid="home-plus-trigger"]');
    await page.waitForSelector('[data-testid="home-menu-intent-discuss"]', { timeout: 5000 });
    await page.click('[data-testid="home-menu-intent-discuss"]');
    await sleep(150);

    // 发送讨论问题（触发上下文检索与模型请求）
    await page.type('textarea', '帮我想想结合串口通信笔记如何避免高波特率丢包？');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="ai-context-sources-toggle"]', { timeout: 15000 });
    await sleep(500);

    const reqOff = capturedChatPayloads[capturedChatPayloads.length - 1];
    const resOff = capturedChatResponses[capturedChatResponses.length - 1];
    const outboundOff = outboundModelRequests[outboundModelRequests.length - 1];

    check('3.3 关闭记忆时前端真实向 /api/ai/chat 发送 useMemory: false', reqOff?.useMemory === false);
    check(
      '3.4 服务端最终发往模型的出站载荷不含任何长期记忆与主题已确认决定（P0-01）',
      Boolean(outboundOff) && !outboundOff.hasSecretMemory && !outboundOff.hasSecretDecision,
      `hasMem=${outboundOff?.hasSecretMemory}, hasDecision=${outboundOff?.hasSecretDecision}`
    );
    const sentOffRefs = Array.isArray(resOff?.disclosure?.sent)
      ? resOff.disclosure.sent
      : Array.isArray(resOff?.sent)
        ? resOff.sent.map((s) => s.ref)
        : [];
    check(
      '3.5 /api/ai/chat 响应中真实披露 disclosure.sent 不含任何 memory:* 且记录了记忆扣留',
      Boolean(resOff?.disclosure) &&
        !sentOffRefs.some((ref) => String(ref).startsWith('memory:')) &&
        Array.isArray(resOff?.disclosure?.withheld) &&
        resOff.disclosure.withheld.length > 0,
      `sent=${sentOffRefs.length}, withheld=${resOff?.disclosure?.withheld?.length ?? 0}`
    );

    // 展开来源面板，核对 5 类授权矩阵与文案准确性，并滚动到底部使扣留说明与三态列表完整入镜
    await page.click('[data-testid="ai-context-sources-toggle"]');
    await sleep(300);
    await page.evaluate(() => {
      const list = document.querySelector('[data-testid="ai-context-sources-list"]');
      list?.scrollIntoView({ behavior: 'instant', block: 'center' });
    });
    await sleep(250);
    const panelOffText = await page.$eval('[data-testid="ai-context-sources-list"]', (el) => el.textContent || '');
    check(
      '3.6 展开来源面板清晰展示 5 类授权矩阵且无误导提示',
      panelOffText.includes('长期记忆：') &&
        panelOffText.includes('已关闭 · 未发送（含主题已确认决定）') &&
        panelOffText.includes('当前会话：') &&
        panelOffText.includes('当前主题信息：') &&
        panelOffText.includes('不含已确认决定') &&
        panelOffText.includes('历史记录检索：') &&
        panelOffText.includes('主动选中资料：') &&
        !panelOffText.includes('仅使用所选资料与相关历史记录')
    );
    await saveShot(page, '09c-03-memory-off-sources.png');

    // 3B) 重新开启长期记忆 + 主动选中 1 份外部资料，验证三态来源展示与模型真实收到记忆
    await page.goto(`${BASE}/?topicId=${seeded.topicId}&resourceId=${seeded.resourceId}`, {
      waitUntil: 'networkidle0',
    });
    await sleep(500);

    // 确认长期记忆为开启状态且已显示主动选中的外部资料芯片
    const onMemLabel = await page.$eval('[data-testid="home-memory-toggle"]', (el) => el.textContent || '');
    const hasResourceChip = Boolean(await page.$(`[data-testid="home-selected-resource-chip-${seeded.resourceId}"]`));
    check('3.7 带入主题与外部资料后，长期记忆开关为开且显示主动选中资料芯片', onMemLabel.includes('长期记忆：开') && hasResourceChip);

    // 显式选择「上下文讨论」发起带资料与记忆的完整主题讨论
    await page.click('[data-testid="home-plus-trigger"]');
    await page.waitForSelector('[data-testid="home-menu-intent-discuss"]', { timeout: 5000 });
    await page.click('[data-testid="home-menu-intent-discuss"]');
    await sleep(150);

    await page.type('textarea', '帮我想想结合我的个人偏好和这份参考手册的串口通信与 DMA 方案。');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="ai-context-sources-toggle"]', { timeout: 15000 });
    await sleep(500);

    const reqOn = capturedChatPayloads[capturedChatPayloads.length - 1];
    const resOn = capturedChatResponses[capturedChatResponses.length - 1];
    const outboundOn = outboundModelRequests[outboundModelRequests.length - 1];

    check('3.8 开启记忆时前端发送 useMemory: true 且显式 refs 仅含用户选中资料', reqOn?.useMemory === true && Array.isArray(reqOn?.refs) && reqOn.refs.length === 1 && reqOn.refs[0] === `resource:${seeded.resourceId}`);
    check(
      '3.9 开启记忆后模型桩真实收到个人记忆或主题已确认决定',
      Boolean(outboundOn) && (outboundOn.hasSecretMemory || outboundOn.hasSecretDecision),
      `hasMem=${outboundOn?.hasSecretMemory}, hasDecision=${outboundOn?.hasSecretDecision}`
    );
    const sentOnRefs = Array.isArray(resOn?.disclosure?.sent)
      ? resOn.disclosure.sent
      : Array.isArray(resOn?.sent)
        ? resOn.sent.map((s) => s.ref)
        : [];
    check(
      '3.10 后端返回 disclosure.sent 条目多于 citations，满足三态验证条件',
      Boolean(resOn?.disclosure) &&
        Array.isArray(resOn?.citations) &&
        sentOnRefs.length > resOn.citations.length,
      `sent=${sentOnRefs.length}, cited=${resOn?.citations?.length}`
    );

    // 展开最后一个回复的来源面板并滚动使「回答实际引用」与「实际发送给模型」完整入镜
    const toggles = await page.$$('[data-testid="ai-context-sources-toggle"]');
    await toggles[toggles.length - 1].click();
    await sleep(300);
    const lists = await page.$$('[data-testid="ai-context-sources-list"]');
    const lastPanel = lists[lists.length - 1];
    await page.evaluate((el) => {
      const sentSec = el.querySelector('[data-testid="ai-context-sent-section"]');
      (sentSec || el).scrollIntoView({ behavior: 'instant', block: 'center' });
    }, lastPanel);
    await sleep(250);
    const hasCitedSec = Boolean(await lastPanel.$('[data-testid="ai-context-cited-section"]'));
    const hasSentSec = Boolean(await lastPanel.$('[data-testid="ai-context-sent-section"]'));
    const lastPanelText = await page.evaluate((el) => el.textContent || '', lastPanel);
    check(
      '3.11 来源面板严格区分「回答实际引用」与「实际发送给模型（未直接引用）」',
      hasCitedSec && hasSentSec && lastPanelText.includes('回答实际引用') && lastPanelText.includes('实际发送给模型')
    );
    check(
      '3.12 5 类授权矩阵准确反映长期记忆与主动选中资料的实际发送数',
      lastPanelText.includes('主动选中资料：实际发送 1 份') && lastPanelText.includes('长期记忆：已授权')
    );
    await saveShot(page, '09c-04-memory-on-three-states.png');

    // 切暗色主题验收首页与来源面板双主题一致
    await page.evaluate(() => localStorage.setItem('shinian.v2-theme', 'dark'));
    await page.reload({ waitUntil: 'networkidle0' });
    await sleep(400);
    const homeDarkTheme = await page.evaluate(() => document.querySelector('[data-v2-theme]')?.getAttribute('data-v2-theme'));
    check('3.13 首页与三态来源面板暗色主题切换正常', homeDarkTheme === 'dark', String(homeDarkTheme));
    const darkToggles = await page.$$('[data-testid="ai-context-sources-toggle"]');
    if (darkToggles.length > 0) {
      await darkToggles[darkToggles.length - 1].click();
      await sleep(300);
      await page.evaluate(() => {
        const all = document.querySelectorAll('[data-testid="ai-context-sources-list"]');
        const last = all[all.length - 1];
        last?.scrollIntoView({ behavior: 'instant', block: 'center' });
      });
      await sleep(250);
    }
    await saveShot(page, '09c-05-memory-on-dark.png');
    await page.evaluate(() => localStorage.setItem('shinian.v2-theme', 'paper'));

    // =========================================================================
    // 场景 4：设置页（/settings/ai）MCP 五态、默认禁止执行、隐私告知与备份边界
    // =========================================================================
    await page.goto(`${BASE}/settings/ai`, { waitUntil: 'networkidle0' });
    await sleep(500);

    const privacyScope = await page.$eval('[data-testid="settings-privacy-scope-note"]', (el) => el.textContent || '');
    const contextBounds = await page.$eval('[data-testid="settings-context-boundaries"]', (el) => el.textContent || '');
    const backupNote = await page.$eval('[data-testid="settings-backup-boundary-note"]', (el) => el.textContent || '');
    const mcpPolicyText = await page.$eval('[data-testid="settings-mcp-execution-policy"]', (el) => el.textContent || '');
    const mcpToggleState = await page.$eval('[data-testid="settings-mcp-chat-toggle"]', (el) => ({
      disabled: el.disabled,
      checked: el.checked,
    }));

    check(
      '4.1 设置页准确声明「单实例、单用户自部署 Beta」与外部服务传输边界',
      privacyScope.includes('单实例、单用户自部署 Beta') && privacyScope.includes('外部 AI 模型')
    );
    check(
      '4.2 设置页清晰区分 5 类上下文范围（长期记忆/当前会话/当前主题/历史检索/主动资料）',
      contextBounds.includes('长期记忆') &&
        contextBounds.includes('当前会话上下文') &&
        contextBounds.includes('当前主题信息') &&
        contextBounds.includes('历史记录检索') &&
        contextBounds.includes('用户主动选中的资料')
    );
    check(
      '4.3 设置页明确说明普通 JSON 导出非完整灾备，标注 CLI 全量备份与主密钥边界',
      backupNote.includes('普通 JSON 导出 ≠ 完整灾备') &&
        backupNote.includes('不包含上传的 PDF 原始附件与主密钥') &&
        backupNote.includes('scripts/backup-all.mjs') &&
        backupNote.includes('db/master.key')
    );
    check(
      '4.4 服务端默认关闭 MCP 执行时，设置页明确显示「当前禁止执行」且禁用对话授权复选框（无假开关）',
      mcpPolicyText.includes('当前禁止执行') && mcpToggleState.disabled === true && mcpToggleState.checked === false
    );

    // 添加本地 MCP 协议桩并执行「测试并发现工具」
    await page.click('[data-testid="settings-add-mcp-btn"]');
    await page.waitForSelector('[data-testid="settings-mcp-form"]', { timeout: 5000 });
    await page.type('[data-testid="settings-mcp-form"] input[type="text"]', '本地协议规范 MCP 桩');
    await page.type('[data-testid="settings-mcp-form"] input[type="url"]', MCP_ENDPOINT);
    await page.click('[data-testid="settings-mcp-form"] button[type="submit"]');
    await page.waitForSelector('[data-testid="mcp-server-status-badges"]', { timeout: 8000 });
    await sleep(300);

    // 点击测试并发现工具
    await page.click('[data-testid^="mcp-server-test-"]');
    await waitForText(page, '[data-testid="mcp-badge-connection"]', '已连接', 10000);
    await sleep(400);

    const badgesText = await page.$eval('[data-testid="mcp-server-status-badges"]', (el) => el.textContent || '');
    const toolItemText = await page.$eval('[data-testid="mcp-tool-item-lookup_protocol_spec"]', (el) => el.textContent || '');
    const statusNotice = await page.$eval('[data-testid="settings-tools-mcp-section"] .ok-msg', (el) => el.textContent || '');

    check(
      '4.5 MCP 连接测试后精确区分 5 态：已配置 / 已连接 / 已发现工具 / 当前禁止执行（连接成功 ≠ 授权执行）',
      badgesText.includes('已配置') &&
        badgesText.includes('已连接') &&
        badgesText.includes('已发现工具 (1)') &&
        badgesText.includes('当前禁止执行') &&
        toolItemText.includes('当前禁止执行') &&
        statusNotice.includes('连接与发现成功不代表允许执行'),
      badgesText
    );
    check(
      '4.6 MCP 协议桩完成 initialize 与 tools/list，但 tools/call 被调用次数严格为 0',
      mcpInitializeCount >= 1 && mcpToolsListCount >= 1 && mcpToolsCallCount === 0,
      `init=${mcpInitializeCount}, list=${mcpToolsListCount}, call=${mcpToolsCallCount}`
    );

    // 滚动到 MCP 与备份区截高清浅色图
    await page.evaluate(() => {
      document.querySelector('[data-testid="settings-tools-mcp-section"]')?.scrollIntoView({ behavior: 'instant', block: 'start' });
    });
    await sleep(300);
    await saveShot(page, '09c-06-settings-mcp-backup.png');

    // 暗色主题设置页截图
    await page.evaluate(() => localStorage.setItem('shinian.v2-theme', 'dark'));
    await page.reload({ waitUntil: 'networkidle0' });
    await sleep(400);
    const settingsDarkTheme = await page.evaluate(() => document.querySelector('[data-v2-theme]')?.getAttribute('data-v2-theme'));
    check('4.7 设置页暗色主题切换正常', settingsDarkTheme === 'dark', String(settingsDarkTheme));
    await page.evaluate(() => {
      document.querySelector('[data-testid="settings-tools-mcp-section"]')?.scrollIntoView({ behavior: 'instant', block: 'start' });
    });
    await sleep(300);
    await saveShot(page, '09c-07-settings-dark.png');
    await page.evaluate(() => localStorage.setItem('shinian.v2-theme', 'paper'));

    // =========================================================================
    // 场景 5：个人记忆页（/memories）5 类上下文边界与自部署外发告知
    // =========================================================================
    await page.goto(`${BASE}/memories`, { waitUntil: 'networkidle0' });
    await sleep(500);
    const memGuide = await page.$eval('[data-testid="memory-five-scopes-guide"]', (el) => el.textContent || '');
    const memPageText = await page.evaluate(() => document.body.innerText);
    check(
      '5.1 个人记忆页准确展示 5 类上下文区分与单实例自部署 Beta 外发说明',
      memGuide.includes('长期记忆') &&
        memGuide.includes('当前会话上下文') &&
        memGuide.includes('当前主题信息') &&
        memGuide.includes('历史记录检索') &&
        memGuide.includes('用户主动选中的资料') &&
        memPageText.includes('单实例、单用户自部署 Beta')
    );
    await saveShot(page, '09c-08-memories-boundaries.png');

    check('6.0 全流程浏览器零未捕获脚本错误（pageErrors === 0）', pageErrors.length === 0, pageErrors.join('; '));
  } finally {
    if (browser) await browser.close().catch(() => {});
    backend.kill();
    mcpServer.close();
    modelServer.close();
    try {
      fs.rmSync(TMP_DIR, { recursive: true, force: true });
    } catch {}
  }

  console.log(`\n========== FRONTEND-009C-01 验收汇总 ==========`);
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  if (failures.length > 0) {
    console.log('FAILURES:\n - ' + failures.join('\n - '));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
