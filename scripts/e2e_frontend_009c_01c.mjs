/**
 * FRONTEND-009C-01C：可信历史传递与真实出站状态全链路隔离浏览器验收脚本
 *
 * 覆盖任务 §6 全部 A–I 必测场景 + MCP Schema 缺失/不支持/部署禁止展示 + 浅色/暗色双主题：
 *  - A/B/C/D/E：开记忆规划讨论得记忆回答 → 关单轮记忆（可见历史保留）→ 点击基于讨论生成规划草案
 *               → 验证 prompt 不含助手回答/记忆、独立 history 含 hp1 令牌、模型实收 0 记忆、普通合法历史仍可用
 *  - F：全局关闭长期记忆后，旧 assist JSON / assist SSE / 旧 Agent 显式 useMemory:true 均无法扩大授权（0 记忆）
 *  - G：模型地址指向已关闭环回端口（真实连接失败），来源面板诚实展示「发送结果不确定」，不谎报已发送也不宣称 0 字节
 *  - H：Agent 第 1 轮已发送、第 2 轮被出站门禁拒发（round=2），来源面板准确展示「部分轮次已发送」，不宣称整个请求 0 字节
 *  - I：研究模式 personalized 与全局关闭交叉下，前端展示服务端实际生效授权（而非请求参数）
 *  - J：MCP Schema 缺失、不支持与部署禁止状态展示（默认双关 + 受控双开对照），tools/call === 0，浅/暗双主题 + 停机灾备边界
 *
 * 严格隔离：使用 SHINIAN_TEST_ROOT 与 os.tmpdir() 独立临时根显式绑定全部 6 个数据路径，绝不接触仓库 db/ 与 backups/。
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import puppeteer from 'puppeteer-core';
import { browserTestOwner, fillWorkspaceLogin } from './browser-test-owner.mjs';

const ROOT = process.cwd();
const CHROME = process.env.SHINIAN_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';

const PORT_MAIN = Number(process.env.SHINIAN_01C_PORT_MAIN || '3681');
const PORT_DUAL = Number(process.env.SHINIAN_01C_PORT_DUAL || '3682');
const MODEL_PORT = Number(process.env.SHINIAN_01C_MODEL_PORT || '3686');
const MCP_PORT = Number(process.env.SHINIAN_01C_MCP_PORT || '3687');

const BASE_MAIN = `http://127.0.0.1:${PORT_MAIN}`;
const BASE_DUAL = `http://127.0.0.1:${PORT_DUAL}`;
const MODEL_BASE = `http://127.0.0.1:${MODEL_PORT}`;
const MCP_ENDPOINT = `http://127.0.0.1:${MCP_PORT}/mcp`;

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'shinian-fe009c01c-'));
const OUT_DIR = path.join(ROOT, 'output', 'playwright', 'frontend-009c-01c');
const ARTIFACT_DIR =
  'C:/Users/22917/.gemini/antigravity/brain/1f58057f-d2e0-4bc7-9d0b-90900840b881';
fs.mkdirSync(OUT_DIR, { recursive: true });

// 合成秘密标记与合法历史标记（用于逐字节检测真实模型接收包）
const MARKER_MEM = 'ZXQ_SYNTH_MEM_01C_8842';
const MARKER_DECISION = 'ZXQ_SYNTH_DEC_01C_6173';
const MARKER_LEGIT_HIST = 'LEGIT_HIST_CONSTRAINT_WEEKLY_4H_01C';

let passed = 0;
let failed = 0;
const failures = [];
const pageErrors = [];

const modelPackets = [];
let mcpInitCount = 0;
let mcpListCount = 0;
let mcpCallCount = 0;

function check(name, cond, detail = '') {
  if (cond) {
    passed += 1;
    console.log(`PASS  ${name}${detail ? ' — ' + detail : ''}`);
  } else {
    failed += 1;
    failures.push(`${name}${detail ? ' — ' + detail : ''}`);
    console.log(`FAIL  ${name}${detail ? ' — ' + detail : ''}`);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function saveShot(page, filename) {
  const target = path.join(OUT_DIR, filename);
  await page.screenshot({ path: target, fullPage: false });
  try {
    if (fs.existsSync(ARTIFACT_DIR)) {
      fs.copyFileSync(target, path.join(ARTIFACT_DIR, filename));
    }
  } catch {
    /* ignore */
  }
  console.log(`SHOT  ${filename}`);
}

/** 分配一个绑定后立即释放的未监听本地端口，用于真实触发 ECONNREFUSED 连接失败 */
function reserveClosedPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
    srv.on('error', reject);
  });
}

/** 独立 JSON-RPC MCP 协议桩：同时暴露合格 Schema、缺失 Schema 与不支持约束 Schema 三类工具 */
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
        mcpInitCount += 1;
        result = {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'audit-01c-mcp-stub', version: '1.0.0' },
        };
      } else if (rpc.method === 'tools/list') {
        mcpListCount += 1;
        result = {
          tools: [
            {
              name: 'valid_lookup',
              description: '合法受支持 Schema 工具（可核验参数边界）',
              inputSchema: {
                type: 'object',
                properties: {
                  query: { type: 'string', minLength: 1, maxLength: 100 },
                },
                required: ['query'],
                additionalProperties: false,
              },
            },
            {
              name: 'missing_schema_tool',
              description: '故意未声明 inputSchema 的第三方工具',
            },
            {
              name: 'unsupported_schema_tool',
              description: '包含子集外 const 约束的第三方工具',
              inputSchema: {
                type: 'object',
                properties: {
                  mode: { const: 'strict' },
                },
                required: ['mode'],
              },
            },
          ],
        };
      } else if (rpc.method === 'tools/call') {
        mcpCallCount += 1;
        result = {
          content: [{ type: 'text', text: 'MCP_STUB_EXECUTED' }],
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result }));
    });
  });
  return new Promise((resolve) => server.listen(MCP_PORT, '127.0.0.1', () => resolve(server)));
}

/** 独立 OpenAI 兼容模型接收桩：逐包记录实际收到的 HTTP 载荷，按真实协议返回 JSON / SSE */
function startMockModelServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'audit-01c-model' }] }));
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
      const sysText = String(messages[0]?.content || '');
      const userText = String(messages[messages.length - 1]?.content || '');
      const fullPayload = JSON.stringify(messages);
      const isStream = Boolean(body.stream);
      let parsedUser = null;
      try {
        parsedUser = JSON.parse(userText);
      } catch {}

      modelPackets.push({
        at: Date.now(),
        stream: isStream,
        sysHead: sysText.slice(0, 90),
        userText,
        fullPayload,
        hasMemMarker: fullPayload.includes(MARKER_MEM),
        hasDecisionMarker: fullPayload.includes(MARKER_DECISION),
        hasLegitHistMarker: fullPayload.includes(MARKER_LEGIT_HIST),
        parsedUser,
      });

      let replyContent = '';

      // 1) Agent 工具循环协议（user JSON 含 availableTools / previousResults）
      if (parsedUser && Array.isArray(parsedUser.availableTools)) {
        const prev = Array.isArray(parsedUser.previousResults) ? parsedUser.previousResults : [];
        const q = String(parsedUser.question || '');
        if (prev.length === 0) {
          const query = q.includes('串口协议拦截')
            ? '串口协议拦截'
            : q.includes('实验记录')
              ? '实验记录'
              : '串口通信实验';
          replyContent = JSON.stringify({
            action: { tool: 'internal.search_captures', args: { query } },
          });
        } else {
          replyContent = JSON.stringify({
            answer: fullPayload.includes(MARKER_MEM)
              ? `工具循环完成（收到记忆标记 ${MARKER_MEM}）。`
              : `已通过受控工具查到 ${prev.length} 轮记录结果，载荷不含记忆标记。`,
          });
        }
      }
      // 2) 规划草案生成（generatePlanDraft：sysText 包含「制定可编辑规划草案」）
      else if (sysText.includes('制定可编辑规划草案')) {
        const sawMem = fullPayload.includes(MARKER_MEM);
        const sawLegit = fullPayload.includes(MARKER_LEGIT_HIST);
        replyContent = JSON.stringify({
          title: '串口高波特率稳定化学习计划',
          goal: sawMem
            ? `包含未授权记忆标记 ${MARKER_MEM}`
            : sawLegit
              ? '依据合法历史约束（每周四小时）推进串口通信稳定化'
              : '完成串口通信稳定化验证',
          analysis: sawLegit
            ? '已收到验签通过的合法用户历史约束，且载荷不含任何未授权记忆标记。'
            : '基于当前用户输入生成的草案分析。',
          steps: [
            {
              id: 'step-1',
              title: '梳理 DMA 环形缓冲与空闲中断逻辑',
              description: '按合法历史约束控制在每周四小时内分步推进',
              estimatedMinutes: 60,
            },
            {
              id: 'step-2',
              title: '执行 921600 波特率连续压测并记录误码',
              description: '验证丢包与回绕边界',
              estimatedMinutes: 45,
            },
          ],
          rationale: '由独立模型接收桩基于实际载荷生成。',
          uncertainty: '具体硬件板卡差异需现场实测。',
        });
      }
      // 3) 外部研究报告综合（researchEngine）
      else if (
        sysText.includes('findings') ||
        (parsedUser && Object.prototype.hasOwnProperty.call(parsedUser, 'personalContext'))
      ) {
        const srcKeys = Array.isArray(parsedUser?.sources)
          ? parsedUser.sources.map((s) => s.key).filter(Boolean).slice(0, 2)
          : [];
        replyContent = JSON.stringify({
          summary: fullPayload.includes(MARKER_MEM)
            ? `结合个人记忆 ${MARKER_MEM} 的研究综述`
            : '纯客观外部研究综述（本次模型实收载荷不含个人记忆）。',
          findings: [
            {
              statement: '高波特率串口接收推荐结合 DMA 循环模式与空闲中断。',
              sourceKeys: srcKeys,
              confidence: 'medium',
            },
          ],
          personalRelevance: null,
          limitations: ['仅基于当前检索返回来源整理。'],
          uncertainty: ['未覆盖私有硬件驱动补丁。'],
          suggestedNextSteps: ['使用环形缓冲压测 10 分钟。'],
        });
      }
      // 4) 辅助记录 assist-capture（JSON 或 SSE 流）
      else if (sysText.includes('拾念') && (isStream || !parsedUser)) {
        const sawMem = fullPayload.includes(MARKER_MEM);
        const text = sawMem
          ? `收到辅助请求（模型实收记忆标记：${MARKER_MEM}）。`
          : '收到辅助请求（模型实收载荷 0 记忆标记）。';
        if (isStream) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          const chunk = (delta) =>
            `data: ${JSON.stringify({
              id: `chatcmpl-01c-${modelPackets.length}`,
              choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
            })}\n\n`;
          res.write(chunk(text));
          res.write(
            `data: ${JSON.stringify({
              id: `chatcmpl-01c-${modelPackets.length}`,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`
          );
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
        replyContent = text;
      }
      // 5) 讨论与伙伴对话（workspaceAi.answerWithContext / companion.chat）
      else {
        const ctxSources = Array.isArray(parsedUser?.context?.sources)
          ? parsedUser.context.sources
          : Array.isArray(parsedUser?.sources)
            ? parsedUser.sources
            : [];
        const firstRef = ctxSources[0]?.ref ? [ctxSources[0].ref] : [];
        const echoedMem = fullPayload.includes(MARKER_MEM)
          ? `（模型真实收到记忆标记：${MARKER_MEM}）`
          : '（本次模型载荷未收到个人记忆标记）';
        replyContent = JSON.stringify({
          answer: `收到请求，已依据本次真实载荷作答。${echoedMem}`,
          sourceRefs: firstRef,
        });
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: `chatcmpl-01c-${modelPackets.length}`,
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: replyContent }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 45, total_tokens: 145 },
        })
      );
    });
  });
  return new Promise((resolve) => server.listen(MODEL_PORT, '127.0.0.1', () => resolve(server)));
}

/** 启动带 SHINIAN_TEST_ROOT fail-closed 隔离守卫的真实后端实例 */
function startBackendInstance(name, port, extraEnv = {}) {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const tenantDb = path.join(dir, `${name}.sqlite`);
  const env = { ...process.env };
  // 显式剥离可能继承的宿主路径变量，全部固定到唯一临时根 dir 内
  for (const key of [
    'DATABASE_URL',
    'SHINIAN_TENANT_DB',
    'SHINIAN_CONTROL_DB',
    'SHINIAN_RESOURCE_DIR',
    'SHINIAN_MASTER_KEY_FILE',
    'SHINIAN_BACKUP_DIR',
    'SHINIAN_RESET_OWNER_PASSWORD',
  ]) {
    delete env[key];
  }
  Object.assign(env, browserTestOwner, {
    PORT: String(port),
    HOST: '127.0.0.1',
    SHINIAN_TEST_ROOT: dir,
    SHINIAN_TENANT_DB: tenantDb,
    DATABASE_URL: tenantDb,
    SHINIAN_CONTROL_DB: path.join(dir, `${name}-control.sqlite`),
    SHINIAN_MASTER_KEY_FILE: path.join(dir, `${name}.key`),
    SHINIAN_RESOURCE_DIR: path.join(dir, 'resources'),
    SHINIAN_BACKUP_DIR: path.join(dir, 'backups'),
    SHINIAN_MCP_ALLOW_LOCAL: '1',
    SHINIAN_AI_TIMEOUT_MS: '8000',
    ...extraEnv,
  });

  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const child = spawn(process.execPath, [tsxCli, path.join(ROOT, 'src', 'server', 'index.ts')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => {
    const s = d.toString();
    logs += s;
    if (s.includes('[outbound]')) process.stdout.write(`[${name}] ${s}`);
  });
  child.stderr.on('data', (d) => (logs += d.toString()));
  return {
    child,
    getLogs: () => logs,
    kill: () => {
      try {
        child.kill('SIGTERM');
      } catch {}
    },
  };
}

async function waitBackendReady(baseUrl, inst) {
  const deadline = Date.now() + 25000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${baseUrl}/api/session/check`);
      if (r.status === 200 || r.status === 401) return true;
    } catch {}
    await sleep(250);
  }
  throw new Error(`后端启动超时 ${baseUrl}\n${inst.getLogs()}`);
}

async function loginOnPage(page, baseUrl, username = 'audit-01c') {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle0' });
  await fillWorkspaceLogin(page, username);
  await page.click('.login-submit');
  await page.waitForFunction(() => location.pathname === '/', { timeout: 10000 });
  await sleep(350);
}

async function waitForText(page, selector, needle, timeout = 15000) {
  await page.waitForFunction(
    (sel, text) => {
      const els = Array.from(document.querySelectorAll(sel));
      return els.some((el) => (el.textContent || '').includes(text));
    },
    { timeout },
    selector,
    needle
  );
}

async function main() {
  const closedPort = await reserveClosedPort();
  const mcpServer = await startMockMcpServer();
  const modelServer = await startMockModelServer();

  const backendMain = startBackendInstance('main', PORT_MAIN, {
    SHINIAN_ALLOW_MCP_EXECUTION: '0',
    SHINIAN_ALLOW_MCP_WRITE_EXECUTION: '0',
  });
  const backendDual = startBackendInstance('dual-open', PORT_DUAL, {
    SHINIAN_ALLOW_MCP_EXECUTION: '1',
    SHINIAN_ALLOW_MCP_WRITE_EXECUTION: '1',
  });

  let browser;
  try {
    await Promise.all([
      waitBackendReady(BASE_MAIN, backendMain),
      waitBackendReady(BASE_DUAL, backendDual),
    ]);
    check('0.0 两个带 SHINIAN_TEST_ROOT 守卫的隔离后端实例全部启动就绪', true);

    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1360,920'],
    });

    const ctx = await browser.createBrowserContext();
    const page = await ctx.newPage();
    await page.setViewport({ width: 1360, height: 920 });
    page.on('pageerror', (err) => pageErrors.push(`main: ${String(err)}`));

    await loginOnPage(page, BASE_MAIN);

    // 种子数据 + 配置本地模型桩
    const seeded = await page.evaluate(
      async ({ modelBase, memMarker, decMarker }) => {
        const jf = async (url, init = {}) => {
          const r = await fetch(url, {
            ...init,
            headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) throw new Error(`${url} -> ${r.status} ${JSON.stringify(d)}`);
          return d;
        };
        await jf('/api/settings/ai', {
          method: 'PUT',
          body: JSON.stringify({
            name: '01C 独立校验模型桩',
            baseUrl: `${modelBase}/v1`,
            modelId: 'audit-01c-model',
            apiKey: 'sk-audit-01c-key',
            enabled: true,
            allowLocal: true,
          }),
        });
        const topicRes = await jf('/api/topics', {
          method: 'POST',
          body: JSON.stringify({
            title: '串口高波特率稳定化专题',
            description: '验证 DMA 环形缓冲与空闲中断稳定性',
            exploringQuestion: '如何在 921600 波特率下消除丢包？',
            operationId: 'op-01c-topic-1',
          }),
        });
        const topicId = topicRes.topic.id;

        const cap1 = await jf('/api/captures', {
          method: 'POST',
          body: JSON.stringify({
            rawText: '串口通信实验记录：STM32F103 配合 DMA 循环模式可减少中断抢占丢包。',
          }),
        });
        await jf(`/api/topics/${encodeURIComponent(topicId)}/members`, {
          method: 'POST',
          body: JSON.stringify({ captureIds: [cap1.capture.id], operationId: 'op-01c-mem-1' }),
        });

        const memPref = await jf('/api/memories', {
          method: 'POST',
          body: JSON.stringify({
            kind: 'preference',
            content: `我的个人偏好：串口通信方案一律优先极简 C 状态机实现（${memMarker}）。`,
            sourceRef: `capture:${cap1.capture.id}`,
            scope: 'global',
          }),
        });
        const memDec = await jf('/api/memories', {
          method: 'POST',
          body: JSON.stringify({
            kind: 'decision',
            content: `主题决定：串口帧尾统一采用双字节 CRC16（${decMarker}）。`,
            sourceRef: `capture:${cap1.capture.id}`,
            scope: 'topic',
            topicId,
          }),
        });

        // 供场景 H（Agent 首轮发送、第 2 轮被出站门禁拦截）使用的带结构化记忆标签记录
        await jf('/api/captures', {
          method: 'POST',
          body: JSON.stringify({
            rawText: `串口协议拦截笔记：工具召回含未授权结构标签 [memory:${memPref.memory.id}] 触发第 2 轮出站拒绝`,
          }),
        });

        const resDoc = await jf('/api/resources', {
          method: 'POST',
          body: JSON.stringify({
            title: 'STM32 串口 DMA 参考摘录',
            resourceType: 'text',
            text: 'STM32 串口通信建议采用 DMA 循环缓冲并结合 USART IDLE 空闲中断处理变长数据帧。',
          }),
        });

        return {
          topicId,
          memPrefId: memPref.memory.id,
          memDecId: memDec.memory.id,
          resourceId: resDoc.resource.id,
        };
      },
      { modelBase: MODEL_BASE, memMarker: MARKER_MEM, decMarker: MARKER_DECISION }
    );

    // 监听浏览器发往后端的真实 API 请求载荷
    const reqLog = [];
    page.on('request', (req) => {
      if (
        req.method() === 'POST' &&
        (req.url().includes('/api/ai/plan-drafts') ||
          req.url().includes('/api/ai/respond') ||
          req.url().includes('/api/ai/chat') ||
          req.url().includes('/api/research/explore'))
      ) {
        try {
          reqLog.push({ url: req.url(), body: JSON.parse(req.postData() || '{}') });
        } catch {}
      }
    });

    // =========================================================================
    // 场景 A–E：开记忆规划讨论得含记忆回答 → 关单轮记忆 → 点击基于讨论生成规划草案
    //   → 验证模型收包 0 记忆、普通合法历史仍然可用、界面可见历史未被清空！
    // =========================================================================
    await page.goto(`${BASE_MAIN}/?mode=plan`, { waitUntil: 'networkidle0' });
    await sleep(450);

    // 先做第 0 轮普通合法讨论（关闭单轮记忆），留下带服务端有效 hp1 令牌的合法历史约束
    const memToggleInit = await page.$eval('[data-testid="home-memory-toggle"]', (el) =>
      el.getAttribute('aria-pressed')
    );
    if (memToggleInit === 'true') {
      await page.click('[data-testid="home-memory-toggle"]');
      await sleep(150);
    }
    await page.type(
      '[data-testid="home-composer-textarea"]',
      `先确认我的普通合法约束：${MARKER_LEGIT_HIST}，准备拆解串口稳定化学习步骤。`
    );
    await page.click('[data-testid="home-send-btn"]');
    await waitForText(page, '[data-testid="home-plan-turn"]', '本次模型载荷未收到个人记忆标记', 15000);
    await sleep(300);

    // A) 打开单轮记忆进行第 1 轮规划讨论，获得含合成记忆标记 MARKER_MEM 的回答
    await page.click('[data-testid="home-memory-toggle"]');
    await sleep(150);
    const packetsBeforeA = modelPackets.length;
    await page.type(
      '[data-testid="home-composer-textarea"]',
      '请结合我的串口通信个人偏好，给我一步步的规划讨论建议'
    );
    await page.click('[data-testid="home-send-btn"]');
    await waitForText(page, '[data-testid="home-plan-turn"]', MARKER_MEM, 15000);
    await sleep(350);

    const pktA = modelPackets[packetsBeforeA];
    check(
      'A. 开记忆进行规划讨论，模型真实收到记忆并在界面呈现含合成记忆标记的回答',
      Boolean(pktA && pktA.hasMemMarker)
    );

    // B) 关闭单轮记忆，确认按钮 aria-pressed=false 且界面可见的历史回答仍完整保留
    await page.click('[data-testid="home-memory-toggle"]');
    await sleep(150);
    const memPressedB = await page.$eval('[data-testid="home-memory-toggle"]', (el) =>
      el.getAttribute('aria-pressed')
    );
    const visiblePlanTextsBeforeDraft = await page.$$eval('[data-testid="home-plan-turn"]', (els) =>
      els.map((e) => e.textContent || '')
    );
    check(
      'B. 关闭单轮记忆后开关确为关闭（aria-pressed=false）且界面仍完整保留此前可见聊天历史',
      memPressedB === 'false' &&
        visiblePlanTextsBeforeDraft.length >= 2 &&
        visiblePlanTextsBeforeDraft.some((t) => t.includes(MARKER_MEM))
    );

    // C) 点击最新讨论卡片上的「基于讨论生成规划草案」
    const packetsBeforeDraft = modelPackets.length;
    const draftBtns = await page.$$('[data-testid="home-plan-generate-draft"]');
    await draftBtns[draftBtns.length - 1].click();
    await page.waitForFunction(
      () => document.body.innerText.includes('串口高波特率稳定化学习计划'),
      { timeout: 15000 }
    );
    await sleep(400);

    const reqPlanDraft = [...reqLog].reverse().find((r) => r.url.includes('/api/ai/plan-drafts'));
    const pktPlanDraft = modelPackets[packetsBeforeDraft];
    const visiblePlanTextsAfterDraft = await page.$$eval('[data-testid="home-plan-turn"]', (els) =>
      els.map((e) => e.textContent || '')
    );

    check(
      'C. 点击「基于讨论生成规划草案」：prompt 仅含纯用户输入（不含助手回答/记忆标记），自动历史通过独立 history[] 携带 hp1 令牌传输',
      Boolean(reqPlanDraft) &&
        reqPlanDraft.body.promptSource === 'user' &&
        !String(reqPlanDraft.body.prompt || '').includes(MARKER_MEM) &&
        !String(reqPlanDraft.body.prompt || '').includes('AI 讨论要点') &&
        Array.isArray(reqPlanDraft.body.history) &&
        reqPlanDraft.body.history.some(
          (h) => typeof h.provenance === 'string' && h.provenance.startsWith('hp1.')
        ) &&
        visiblePlanTextsAfterDraft.some((t) => t.includes(MARKER_MEM)),
      `promptLen=${String(reqPlanDraft?.body?.prompt || '').length}, historyLen=${reqPlanDraft?.body?.history?.length ?? 0}`
    );
    check(
      'D. 生成规划草案的模型接收包绝对不再包含该合成记忆标记（0 记忆泄漏）',
      Boolean(pktPlanDraft) && !pktPlanDraft.hasMemMarker && !pktPlanDraft.hasDecisionMarker,
      `hasMem=${pktPlanDraft?.hasMemMarker}`
    );
    check(
      'E. 同一包模型接收载荷中，经过服务端验签的普通合法历史仍然完整可用',
      Boolean(pktPlanDraft) && pktPlanDraft.hasLegitHistMarker,
      `hasLegitHist=${pktPlanDraft?.hasLegitHistMarker}`
    );
    await saveShot(page, '01c-01-plan-draft-history-separated.png');

    // =========================================================================
    // 场景 F：全局关闭长期记忆后，旧入口（assist JSON / assist SSE / 旧 Agent）均无法扩大授权
    // =========================================================================
    await page.goto(`${BASE_MAIN}/settings/ai`, { waitUntil: 'networkidle0' });
    await sleep(400);
    await page.click('[data-testid="settings-memory-toggle"]');
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="settings-memory-toggle"]');
        return Boolean(el && !el.checked && !el.disabled);
      },
      { timeout: 8000 }
    );
    await sleep(300);

    // 取出先前带有 hp1 令牌且含 MARKER_MEM 的记忆派生历史项，测试在全局关闭时强制向旧入口传 useMemory: true
    const memHistEntry = (reqPlanDraft?.body?.history || []).find(
      (h) => h.role === 'assistant' && String(h.text || '').includes(MARKER_MEM) && h.provenance
    );
    const legitHistEntry = (reqPlanDraft?.body?.history || []).find(
      (h) => h.role === 'user' && String(h.text || '').includes(MARKER_LEGIT_HIST) && h.provenance
    );
    const testHistoryForLegacy = [legitHistEntry, memHistEntry].filter(Boolean);

    const packetsBeforeF = modelPackets.length;
    const legacyResults = await page.evaluate(async (hist) => {
      // 1) 旧 assist JSON（显式 useMemory: true）
      const rJson = await fetch('/api/ai/assist-capture', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: '帮我精简一下刚才的串口笔记',
          history: hist,
          useMemory: true,
        }),
      });
      const jsonBody = await rJson.json();

      // 2) 旧 assist SSE（显式 useMemory: true）
      const rSse = await fetch('/api/ai/assist-capture/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: '流式帮我整理刚才的串口笔记',
          history: hist,
          useMemory: true,
        }),
      });
      const sseText = await rSse.text();

      // 3) 旧 Agent /api/ai/agent（显式 useMemory: true）
      const rAgent = await fetch('/api/ai/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          input: '帮我查一下我关于串口通信实验记录的历史笔记',
          useMemory: true,
          maxSteps: 2,
        }),
      });
      const agentBody = await rAgent.json();
      return {
        jsonStatus: rJson.status,
        jsonGate: jsonBody?.outbound?.memoryGate ?? null,
        sseStatus: rSse.status,
        sseDone: sseText.includes('event: done'),
        agentStatus: rAgent.status,
        agentAnswer: agentBody?.answer ?? '',
      };
    }, testHistoryForLegacy);

    const packetsF = modelPackets.slice(packetsBeforeF);
    check(
      'F. 全局长期记忆关闭后，旧 assist JSON / SSE 与旧 Agent 即使显式传 useMemory=true 也无法扩大授权（全包 0 记忆、普通合法历史仍放行）',
      legacyResults.jsonStatus === 200 &&
        legacyResults.jsonGate?.global === false &&
        legacyResults.jsonGate?.allowed === false &&
        legacyResults.sseStatus === 200 &&
        legacyResults.sseDone &&
        legacyResults.agentStatus === 200 &&
        packetsF.length >= 4 &&
        packetsF.every((p) => !p.hasMemMarker && !p.hasDecisionMarker) &&
        packetsF[0].hasLegitHistMarker,
      `packets=${packetsF.length}, gate=${JSON.stringify(legacyResults.jsonGate)}`
    );

    // =========================================================================
    // 场景 I：研究有效授权正确显示（服务端实际生效授权 vs 请求参数）
    //   当前账户级全局长期记忆仍为关闭状态，直接提交 mode=personalized + usePersonalContext=true，
    //   验证服务端实际生效 usePersonalContext=false，模型 0 记忆，且前端详情页准确呈现服务端实际生效授权！
    // =========================================================================
    const packetsBeforeI = modelPackets.length;
    const forcedExplore = await page.evaluate(async () => {
      const r = await fetch('/api/research/explore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          question: 'STM32 串口 DMA 环形缓冲方案对比',
          mode: 'personalized',
          usePersonalContext: true,
          operationId: `op-01c-explore-${Date.now()}`,
        }),
      });
      return { status: r.status, body: await r.json() };
    });
    const packetsI = modelPackets.slice(packetsBeforeI);
    const exploreIdI = forcedExplore.body?.explore?.id;
    await page.goto(`${BASE_MAIN}/research/explore/${encodeURIComponent(exploreIdI)}`, {
      waitUntil: 'networkidle0',
    });
    await sleep(450);
    const offBannerText = await page.$eval(
      '[data-testid="explore-personal-context-off-note"]',
      (el) => el.textContent || ''
    );
    const effectiveAuthMeta = await page.$eval(
      '[data-testid="explore-effective-personal-auth"]',
      (el) => el.textContent || ''
    );
    check(
      'I. 研究有效授权：全局关闭下即使请求 mode=personalized + usePersonalContext=true，服务端实效为 false、模型 0 记忆且前端详情页准确展示实际生效授权',
      forcedExplore.status === 201 &&
        forcedExplore.body?.explore?.usePersonalContext === false &&
        packetsI.every((p) => !p.hasMemMarker && !p.hasDecisionMarker) &&
        offBannerText.includes('服务端实际生效授权：未结合个人记忆') &&
        effectiveAuthMeta.includes('未结合（纯客观）'),
      `serverEffective=${forcedExplore.body?.explore?.usePersonalContext}`
    );
    await saveShot(page, '01c-02-research-effective-auth.png');

    // 恢复账户级全局长期记忆为开启，以便继续验收 G 与 H
    await page.evaluate(async () => {
      await fetch('/api/settings/memory', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ longTermMemoryEnabled: true }),
      });
    });

    // =========================================================================
    // 场景 G：连接失败时来源面板真实反映「发送结果不确定」（绝不谎称已发送或 0 字节出站）
    // =========================================================================
    await page.evaluate(async (deadPort) => {
      const r = await fetch('/api/settings/ai', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '连接失败测试端点',
          baseUrl: `http://127.0.0.1:${deadPort}/v1`,
          modelId: 'dead-port-model',
          apiKey: 'sk-dead-port',
          enabled: true,
          allowLocal: true,
        }),
      });
      if (!r.ok) throw new Error('set dead endpoint failed');
    }, closedPort);

    await page.goto(`${BASE_MAIN}/?topicId=${seeded.topicId}`, { waitUntil: 'networkidle0' });
    await sleep(400);
    if (await page.$('[data-testid="home-new-chat-btn"]')) {
      await page.click('[data-testid="home-new-chat-btn"]');
      await sleep(200);
    }
    await page.goto(`${BASE_MAIN}/?topicId=${seeded.topicId}`, { waitUntil: 'networkidle0' });
    await sleep(400);

    // 显式通过「+」菜单选择「上下文讨论」，保证有候选来源进入上下文
    await page.waitForSelector('[data-testid="home-plus-trigger"]', { timeout: 5000 });
    await page.click('[data-testid="home-plus-trigger"]');
    await page.waitForSelector('[data-testid="home-menu-intent-discuss"]', { timeout: 5000 });
    await page.$eval('[data-testid="home-menu-intent-discuss"]', (el) => el.click());
    await sleep(150);

    const packetsBeforeG = modelPackets.length;
    await page.type('[data-testid="home-composer-textarea"]', '帮我想想串口高波特率稳定化的下一步验证重点');
    await page.click('[data-testid="home-send-btn"]');
    await page.waitForSelector('[data-testid="ai-delivery-status-badge"]', { timeout: 15000 });
    await sleep(400);

    const gDeliveryState = await page.$eval('[data-testid="ai-context-sources"]', (el) =>
      el.getAttribute('data-delivery-state')
    );
    const gBadgeText = await page.$eval('[data-testid="ai-delivery-status-badge"]', (el) => el.textContent || '');
    const gAllowedStat = await page.$eval('[data-testid="ai-state-allowed"]', (el) => el.textContent || '');
    const gSentStat = await page.$eval('[data-testid="ai-state-sent"]', (el) => el.textContent || '');
    const gHasFakeSentSection = Boolean(await page.$('[data-testid="ai-context-sent-section"]'));
    const gPanelText = await page.$eval('[data-testid="ai-context-sources-list"]', (el) => el.textContent || '');

    check(
      'G. 连接失败（ECONNREFUSED）：来源面板真实反映「发送结果不确定」，实际发送为不确定（不谎报已发送，也不宣称 0 字节出站）',
      modelPackets.length === packetsBeforeG &&
        gDeliveryState === 'uncertain_transport' &&
        gBadgeText.includes('发送结果不确定') &&
        gSentStat.includes('实际发送：不确定') &&
        !gHasFakeSentSection &&
        !gPanelText.includes('0 字节出站'),
      `${gBadgeText} | ${gAllowedStat} | ${gSentStat}`
    );
    await saveShot(page, '01c-03-connect-fail-uncertain.png');

    // =========================================================================
    // 场景 H：Agent 首轮已发送、第 2 轮被出站门禁拒发 → 准确展示「部分轮次已发送」
    // =========================================================================
    await page.evaluate(async (modelBase) => {
      const r = await fetch('/api/settings/ai', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '01C 独立校验模型桩',
          baseUrl: `${modelBase}/v1`,
          modelId: 'audit-01c-model',
          apiKey: 'sk-audit-01c-key',
          enabled: true,
          allowLocal: true,
        }),
      });
      if (!r.ok) throw new Error('restore model endpoint failed');
    }, MODEL_BASE);

    await page.goto(`${BASE_MAIN}/`, { waitUntil: 'networkidle0' });
    await sleep(400);
    if (await page.$('[data-testid="home-new-chat-btn"]')) {
      await page.click('[data-testid="home-new-chat-btn"]');
      await sleep(200);
    }
    // 关闭单轮长期记忆
    const hMemPressed = await page.$eval('[data-testid="home-memory-toggle"]', (el) =>
      el.getAttribute('aria-pressed')
    );
    if (hMemPressed === 'true') {
      await page.click('[data-testid="home-memory-toggle"]');
      await sleep(150);
    }

    const packetsBeforeH = modelPackets.length;
    await page.type('[data-testid="home-composer-textarea"]', '帮我翻一下我记录过的串口协议拦截笔记');
    await page.click('[data-testid="home-send-btn"]');
    await page.waitForSelector('[data-testid="ai-delivery-status-badge"]', { timeout: 15000 });
    await sleep(400);

    const hPackets = modelPackets.slice(packetsBeforeH);
    const hDeliveryState = await page.$eval('[data-testid="ai-context-sources"]', (el) =>
      el.getAttribute('data-delivery-state')
    );
    const hBadgeText = await page.$eval('[data-testid="ai-delivery-status-badge"]', (el) => el.textContent || '');
    const hSentStat = await page.$eval('[data-testid="ai-state-sent"]', (el) => el.textContent || '');
    const hNoteText = await page.$eval('[data-testid="ai-context-delivery-note"]', (el) => el.textContent || '');
    const hHasFakeSentSection = Boolean(await page.$('[data-testid="ai-context-sent-section"]'));

    check(
      'H. Agent 首轮已发送（模型实收 1 包）、第 2 轮门禁拒发：前端准确展示「部分轮次已发送」，绝不谎称整个请求 0 字节出站',
      hPackets.length === 1 &&
        hDeliveryState === 'partial_sent' &&
        hBadgeText.includes('部分轮次已发送') &&
        hBadgeText.includes('前 1 轮已发') &&
        hBadgeText.includes('第 2 轮被拒') &&
        hSentStat.includes('部分轮次已发送') &&
        hNoteText.includes('并非 0 字节出站') &&
        !hHasFakeSentSection,
      `packets=${hPackets.length} | ${hBadgeText}`
    );
    await saveShot(page, '01c-04-agent-partial-sent.png');

    // =========================================================================
    // 场景 J：MCP Schema 缺失 / 不支持 / 部署禁止状态准确展示 + 停机灾备边界 + 浅/暗双主题
    // =========================================================================
    const mcpCallsBeforeJ = mcpCallCount;

    // J1) 默认双关实例（V1.0 默认）
    await page.goto(`${BASE_MAIN}/settings/ai`, { waitUntil: 'networkidle0' });
    await sleep(400);
    await page.click('[data-testid="settings-add-mcp-btn"]');
    await page.waitForSelector('[data-testid="settings-mcp-form"]', { timeout: 5000 });
    await page.type('[data-testid="settings-mcp-form"] input[type="text"]', 'V1默认双关三类Schema桩');
    await page.type('[data-testid="settings-mcp-form"] input[type="url"]', MCP_ENDPOINT);
    await page.click('[data-testid="settings-mcp-form"] button[type="submit"]');
    await page.waitForSelector('[data-testid^="mcp-server-test-"]', { timeout: 8000 });
    await page.click('[data-testid^="mcp-server-test-"]');
    await waitForText(page, '[data-testid="mcp-badge-connection"]', '已连接', 10000);
    await sleep(300);

    const jMainMissing = await page.$eval('[data-testid="mcp-tool-item-missing_schema_tool"]', (el) => ({
      text: el.textContent || '',
      schemaStatus: el.getAttribute('data-schema-status'),
      executable: el.getAttribute('data-executable'),
    }));
    const jMainUnsupported = await page.$eval('[data-testid="mcp-tool-item-unsupported_schema_tool"]', (el) => ({
      text: el.textContent || '',
      schemaStatus: el.getAttribute('data-schema-status'),
      executable: el.getAttribute('data-executable'),
    }));
    const jMainValid = await page.$eval('[data-testid="mcp-tool-item-valid_lookup"]', (el) => ({
      text: el.textContent || '',
      schemaStatus: el.getAttribute('data-schema-status'),
      executable: el.getAttribute('data-executable'),
    }));
    const jMainBackup = await page.$eval('[data-testid="settings-backup-boundary-note"]', (el) => el.textContent || '');

    check(
      'J.1 V1.0 默认双关：分别准确展示 Schema 缺失、Schema 不支持、部署禁止执行，并完整保留停机备份与普通 JSON 导出边界',
      jMainMissing.schemaStatus === 'missing' &&
        jMainMissing.executable === 'false' &&
        jMainMissing.text.includes('Schema 缺失') &&
        jMainUnsupported.schemaStatus === 'unsupported' &&
        jMainUnsupported.executable === 'false' &&
        jMainUnsupported.text.includes('Schema 不支持') &&
        jMainValid.schemaStatus === 'supported' &&
        jMainValid.executable === 'false' &&
        jMainValid.text.includes('部署禁止执行') &&
        jMainBackup.includes('停止服务及所有后台写入') &&
        jMainBackup.includes('普通 JSON 导出 ≠ 完整灾备')
    );

    // J2) 受控双开实例：验证即使两道部署闸门均开启，缺 Schema 与不支持 Schema 依然保持禁止执行！
    const ctxDual = await browser.createBrowserContext();
    const pageDual = await ctxDual.newPage();
    await pageDual.setViewport({ width: 1360, height: 920 });
    pageDual.on('pageerror', (err) => pageErrors.push(`dual: ${String(err)}`));
    await loginOnPage(pageDual, BASE_DUAL);

    await pageDual.goto(`${BASE_DUAL}/settings/ai`, { waitUntil: 'networkidle0' });
    await sleep(400);
    await pageDual.click('[data-testid="settings-add-mcp-btn"]');
    await pageDual.waitForSelector('[data-testid="settings-mcp-form"]', { timeout: 5000 });
    await pageDual.type('[data-testid="settings-mcp-form"] input[type="text"]', '受控双开Schema资格桩');
    await pageDual.type('[data-testid="settings-mcp-form"] input[type="url"]', MCP_ENDPOINT);
    await pageDual.click('[data-testid="settings-mcp-form"] button[type="submit"]');
    await pageDual.waitForSelector('[data-testid^="mcp-server-test-"]', { timeout: 8000 });
    await pageDual.click('[data-testid^="mcp-server-test-"]');
    await waitForText(pageDual, '[data-testid="mcp-badge-connection"]', '已连接', 10000);
    await sleep(300);

    const jDualMissing = await pageDual.$eval('[data-testid="mcp-tool-item-missing_schema_tool"]', (el) => ({
      text: el.textContent || '',
      schemaStatus: el.getAttribute('data-schema-status'),
      executable: el.getAttribute('data-executable'),
    }));
    const jDualUnsupported = await pageDual.$eval('[data-testid="mcp-tool-item-unsupported_schema_tool"]', (el) => ({
      text: el.textContent || '',
      schemaStatus: el.getAttribute('data-schema-status'),
      executable: el.getAttribute('data-executable'),
    }));
    const jDualValid = await pageDual.$eval('[data-testid="mcp-tool-item-valid_lookup"]', (el) => ({
      text: el.textContent || '',
      schemaStatus: el.getAttribute('data-schema-status'),
      executable: el.getAttribute('data-executable'),
    }));
    const jDualExecBadge = await pageDual.$eval('[data-testid="mcp-badge-execution"]', (el) => el.textContent || '');

    check(
      'J.2 受控双开对照：仅合法 Schema 工具允许执行（1 个工具），Schema 缺失与不支持工具仍准确标为禁止执行且 executable=false',
      jDualValid.schemaStatus === 'supported' &&
        jDualValid.executable === 'true' &&
        jDualValid.text.includes('部署允许执行（需本轮授权）') &&
        jDualMissing.schemaStatus === 'missing' &&
        jDualMissing.executable === 'false' &&
        jDualMissing.text.includes('Schema 缺失') &&
        jDualUnsupported.schemaStatus === 'unsupported' &&
        jDualUnsupported.executable === 'false' &&
        jDualUnsupported.text.includes('Schema 不支持') &&
        jDualExecBadge.includes('允许执行 (1 个工具)') &&
        mcpCallCount === mcpCallsBeforeJ,
      `badge=${jDualExecBadge}, tools/call=${mcpCallCount}`
    );

    await pageDual.evaluate(() => {
      document.querySelector('[data-testid="settings-tools-mcp-section"]')?.scrollIntoView({ behavior: 'instant', block: 'start' });
    });
    await sleep(250);
    await saveShot(pageDual, '01c-05-mcp-schema-states-light.png');

    // 暗色主题核验
    await pageDual.evaluate(() => localStorage.setItem('shinian.v2-theme', 'dark'));
    await pageDual.reload({ waitUntil: 'networkidle0' });
    await sleep(400);
    await pageDual.evaluate(() => {
      document.querySelector('[data-testid="settings-tools-mcp-section"]')?.scrollIntoView({ behavior: 'instant', block: 'start' });
    });
    await sleep(250);
    const darkThemeAttr = await pageDual.evaluate(() =>
      document.querySelector('[data-v2-theme]')?.getAttribute('data-v2-theme')
    );
    check('J.3 暗色主题一致性与全流程零页面未捕获异常（pageErrors === 0）', darkThemeAttr === 'dark' && pageErrors.length === 0, pageErrors.join('; '));
    await saveShot(pageDual, '01c-06-mcp-schema-and-backup-dark.png');

    await ctxDual.close();
    await ctx.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    backendMain.kill();
    backendDual.kill();
    mcpServer.close();
    modelServer.close();
    try {
      fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    } catch {}
  }

  console.log('\n========== FRONTEND-009C-01C 全链路验收汇总 ==========');
  console.log(`PASSED: ${passed}`);
  console.log(`FAILED: ${failed}`);
  console.log(`MODEL_PACKETS_CAPTURED: ${modelPackets.length}`);
  console.log(`MCP_CALLS: init=${mcpInitCount}, list=${mcpListCount}, call=${mcpCallCount}`);
  if (failures.length > 0) {
    console.log('FAILURES:\n - ' + failures.join('\n - '));
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
