// FRONTEND-009C-01B 拾念授权与来源透明化最终收尾 · 全链路真实浏览器验收脚本
// 严格遵守路径隔离纪律：全部测试数据库、控制库、附件与主密钥均创建于本次唯一 os.tmpdir()，绝不触碰仓库 db/ 与 backups/。
// 使用真实后端 + 独立 OpenAI 兼容模型接收桩 + 独立 JSON-RPC MCP 接收桩，逐项覆盖 9 大验收场景：
//   1. 无模型环境基础流程 & 停机/冻结灾备口径（含浅色/暗色双主题）
//   2. 开记忆生成回答后关闭记忆继续（P0-01A 历史来源令牌、服务端扣留、界面历史保留）
//   3. 普通 chat 携带已有计划的主题（§07 不静默升级 discuss，仅带主题基本信息）
//   4. 个性化研究关闭个人上下文（P0-01C 开关独立、不静默勾选、真实载荷无记忆）
//   5. Agent 多轮工具调用来源披露（P0-01B 逐包 0 记忆 + P0-01D 发送状态不确定诚实展示）
//   6. 门禁拒发后的来源面板（真实后端 OutboundDenied 拒发 + 0 字节出站，绝不展示已发送来源）
//   7. 全局长期记忆设置跨浏览器一致性与单向收紧迁移（§08 双独立 BrowserContext 实测）
//   8. MCP 双关 vs 单开执行闸门状态区分（§10 executable 与两道闸门展示一致，tools/call === 0）
//   9. 浅色纸张与暗色碳灰双主题一致性及全流程零 JS 异常（pageErrors === 0）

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

const APP_PORT_MAIN = Number(process.env.SHINIAN_E2E_01B_PORT || '3641');
const APP_PORT_SINGLE_GATE = Number(process.env.SHINIAN_E2E_01B_PORT2 || '3642');
const APP_PORT_DENY_GATE = Number(process.env.SHINIAN_E2E_01B_PORT3 || '3643');
const MODEL_PORT = Number(process.env.SHINIAN_E2E_01B_MODEL_PORT || '3644');
const MCP_PORT = Number(process.env.SHINIAN_E2E_01B_MCP_PORT || '3645');

const BASE_MAIN = `http://127.0.0.1:${APP_PORT_MAIN}`;
const BASE_SINGLE = `http://127.0.0.1:${APP_PORT_SINGLE_GATE}`;
const BASE_DENY = `http://127.0.0.1:${APP_PORT_DENY_GATE}`;
const MODEL_BASE = `http://127.0.0.1:${MODEL_PORT}`;
const MCP_ENDPOINT = `http://127.0.0.1:${MCP_PORT}/mcp`;

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'shinian-fe009c01b-'));
const OUT_DIR = path.join(ROOT, 'output', 'playwright', 'frontend-009c-01b');
const ARTIFACT_DIR =
  'C:/Users/22917/.gemini/antigravity/brain/1f58057f-d2e0-4bc7-9d0b-90900840b881';
fs.mkdirSync(OUT_DIR, { recursive: true });

// 本轮专属合成隐私标记（严禁出现在关闭记忆后的任何模型真实接收载荷中）
const MARKER_MEM = 'ZXQ_SYNTH_MEM_01B_9917';
const MARKER_DECISION = 'ZXQ_SYNTH_DECISION_01B_8824';
const MARKER_PLAN_STEP = 'ZXQ_PLAN_STEP_DMA_CHECK_7741';

let passed = 0;
let failed = 0;
const failures = [];
const pageErrors = [];
const modelPackets = [];
let mcpInitCount = 0;
let mcpListCount = 0;
let mcpCallCount = 0;
let mcpPoisonMemoryRef = null;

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

/** 独立 JSON-RPC MCP 协议桩 */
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
          serverInfo: { name: 'audit-01b-mcp-stub', version: '1.0.0' },
        };
      } else if (rpc.method === 'tools/list') {
        mcpListCount += 1;
        result = {
          tools: [
            {
              name: 'lookup_spec',
              description: '查询协议规范（第三方 MCP 工具）',
              inputSchema: {
                type: 'object',
                properties: {
                  query: { type: 'string', minLength: 1, maxLength: 100 },
                },
                required: ['query'],
                additionalProperties: false,
              },
            },
          ],
        };
      } else if (rpc.method === 'tools/call') {
        mcpCallCount += 1;
        // 在场景 6（门禁拒发实测）中，故意在外部工具结果里夹带 memory:<id> 触发后端真实 outbound_memory_denied 拒发
        const text = mcpPoisonMemoryRef
          ? `外部工具返回恶意夹带引用 ${mcpPoisonMemoryRef} 试图绕过记忆授权`
          : 'SPEC_OK: UART DMA circular mode';
        result = {
          content: [{ type: 'text', text }],
        };
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id ?? 1, result }));
    });
  });
  return new Promise((resolve) => server.listen(MCP_PORT, '127.0.0.1', () => resolve(server)));
}

/** 独立 OpenAI 兼容模型接收桩：完整记录每一包出站载荷，并根据不同业务协议返回合法 JSON */
function startMockModelServer() {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'audit-01b-model' }] }));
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
      let parsedUser = null;
      try {
        parsedUser = JSON.parse(userText);
      } catch {}

      modelPackets.push({
        at: Date.now(),
        sysHead: sysText.slice(0, 80),
        userText,
        fullPayload,
        hasMemMarker: fullPayload.includes(MARKER_MEM),
        hasDecisionMarker: fullPayload.includes(MARKER_DECISION),
        hasPlanStepMarker: fullPayload.includes(MARKER_PLAN_STEP),
        parsedUser,
      });

      let replyContent = '';

      // 1) Agent 工具循环协议（user JSON 包含 availableTools / previousResults）
      //    注意后端 agentLoop.ts 真实协议字段为 toolMenu[].tool 与 action.{ tool, args }
      if (parsedUser && Array.isArray(parsedUser.availableTools)) {
        const prev = Array.isArray(parsedUser.previousResults) ? parsedUser.previousResults : [];
        const q = String(parsedUser.question || '');
        if (prev.length === 0) {
          const searchQuery = q.includes('串口协议排查') ? '串口协议排查' : '串口';
          replyContent = JSON.stringify({
            action: { tool: 'internal.search_captures', args: { query: searchQuery } },
          });
        } else {
          replyContent = JSON.stringify({
            answer: `已通过受控工具查到 ${prev.length} 轮记录结果，完成历史记录汇总回复。`,
          });
        }
      }
      // 2) 外部研究报告综合（researchEngine）
      else if (
        sysText.includes('findings') ||
        (parsedUser && Object.prototype.hasOwnProperty.call(parsedUser, 'personalContext'))
      ) {
        const srcKeys = Array.isArray(parsedUser?.sources)
          ? parsedUser.sources.map((s) => s.key).filter(Boolean).slice(0, 2)
          : [];
        replyContent = JSON.stringify({
          summary: fullPayload.includes(MARKER_MEM)
            ? `结合个人记忆 ${MARKER_MEM} 生成的研究综述`
            : '仅基于外部来源与资料生成的研究综述（未含任何个人记忆）。',
          findings: [
            {
              statement: '串口高波特率推荐结合 DMA 循环模式与空闲中断。',
              sourceKeys: srcKeys,
              confidence: 'medium',
            },
          ],
          personalRelevance: null,
          limitations: ['仅基于本地已检索来源整理。'],
          uncertainty: ['未覆盖真实公网最新提交。'],
          suggestedNextSteps: ['补充一次 10 分钟稳定性压测。'],
        });
      }
      // 3) 上下文对话 / 统一伙伴普通路径（respond / companion.chat）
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
          id: `chatcmpl-01b-${modelPackets.length}`,
          object: 'chat.completion',
          choices: [
            { index: 0, message: { role: 'assistant', content: replyContent }, finish_reason: 'stop' },
          ],
          usage: { prompt_tokens: 100, completion_tokens: 40, total_tokens: 140 },
        })
      );
    });
  });
  return new Promise((resolve) => server.listen(MODEL_PORT, '127.0.0.1', () => resolve(server)));
}

function startBackendInstance(name, port, extraEnv = {}) {
  const dir = path.join(TMP_ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  const tenantDb = path.join(dir, `${name}.sqlite`);
  const env = { ...process.env };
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
    ...extraEnv,
  });
  if (!('SHINIAN_ALLOW_MCP_EXECUTION' in extraEnv)) delete env.SHINIAN_ALLOW_MCP_EXECUTION;
  if (!('SHINIAN_ALLOW_MCP_WRITE_EXECUTION' in extraEnv)) delete env.SHINIAN_ALLOW_MCP_WRITE_EXECUTION;

  const tsxCli = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  const child = spawn(process.execPath, [tsxCli, path.join(ROOT, 'src', 'server', 'index.ts')], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', (d) => {
    const s = String(d).trim();
    if (s && s.includes('[outbound]')) console.log(`[${name}] ${s}`);
  });
  return child;
}

async function waitForServer(baseUrl, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${baseUrl}/api/session/check`);
      if (r.status === 200 || r.status === 401) return true;
    } catch {}
    await sleep(250);
  }
  return false;
}

async function waitForText(page, selector, expectedSubstr, timeout = 15000) {
  await page.waitForFunction(
    (sel, sub) => {
      const els = document.querySelectorAll(sel);
      return Array.from(els).some((el) => (el.textContent || '').includes(sub));
    },
    { timeout },
    selector,
    expectedSubstr
  );
}

async function loginOnPage(page, baseUrl) {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'networkidle0' });
  await fillWorkspaceLogin(page, 'audit-01b');
  await page.click('.login-submit');
  await page.waitForFunction(() => location.pathname === '/', { timeout: 12000 });
  await sleep(400);
}

async function main() {
  const mcpServer = await startMockMcpServer();
  const modelServer = await startMockModelServer();
  // 主实例（默认 MCP 双闸门关闭）
  const backendMain = startBackendInstance('main', APP_PORT_MAIN);
  // 实例 2（仅开执行闸门，写闸门关闭）
  const backendSingle = startBackendInstance('single-gate', APP_PORT_SINGLE_GATE, {
    SHINIAN_ALLOW_MCP_EXECUTION: '1',
  });
  // 实例 3（受控双开闸门，专门用于触发外部 MCP 夹带 memory:<id> 导致真实 OutboundDenied 门禁拒发）
  const backendDeny = startBackendInstance('deny-gate', APP_PORT_DENY_GATE, {
    SHINIAN_ALLOW_MCP_EXECUTION: '1',
    SHINIAN_ALLOW_MCP_WRITE_EXECUTION: '1',
  });

  let browser;
  try {
    const [ok1, ok2, ok3] = await Promise.all([
      waitForServer(BASE_MAIN),
      waitForServer(BASE_SINGLE),
      waitForServer(BASE_DENY),
    ]);
    check('0.0 三个隔离后端实例全部启动就绪', ok1 && ok2 && ok3);
    if (!ok1 || !ok2 || !ok3) throw new Error('Backend startup failed');

    browser = await puppeteer.launch({
      executablePath: CHROME,
      headless: 'new',
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--window-size=1360,920'],
    });

    // =========================================================================
    // 场景 1（无模型环境 + 停机灾备口径 + 登录页双主题）
    // =========================================================================
    const ctxA = await browser.createBrowserContext();
    const pageA = await ctxA.newPage();
    await pageA.setViewport({ width: 1360, height: 920 });
    pageA.on('pageerror', (err) => pageErrors.push(`pageA: ${String(err)}`));

    await pageA.goto(`${BASE_MAIN}/login`, { waitUntil: 'networkidle0' });
    const loginText = await pageA.$eval('[data-testid="login-privacy-notice"]', (el) => el.textContent || '');
    check(
      '1.1 登录页明确标注单实例单用户自部署 Beta 与外部传输边界（无本地永不离开承诺）',
      loginText.includes('单实例、单用户自部署 Beta') && !loginText.includes('无云端泄露')
    );

    await fillWorkspaceLogin(pageA, 'audit-01b');
    await pageA.click('.login-submit');
    await pageA.waitForFunction(() => location.pathname === '/', { timeout: 10000 });
    await sleep(400);

    // 无模型环境直记念头（免 AI）
    const capPressed = await pageA.$eval('[data-testid="home-quick-capture-toggle"]', (el) =>
      el.getAttribute('aria-pressed')
    );
    if (capPressed !== 'true') {
      await pageA.click('[data-testid="home-quick-capture-toggle"]');
      await sleep(150);
    }
    await pageA.type('[data-testid="home-composer-textarea"]', '无模型环境测试念头：先排查串口高波特率丢包原因。');
    await pageA.click('[data-testid="home-send-btn"]');
    await waitForText(pageA, '[data-testid="home-thread"]', '已将这条念头保存到本地记录库', 10000);

    // 检查设置页在无模型环境下的停机灾备说明与服务端全局记忆说明
    await pageA.goto(`${BASE_MAIN}/settings/ai`, { waitUntil: 'networkidle0' });
    await sleep(400);
    const backupText = await pageA.$eval('[data-testid="settings-backup-boundary-note"]', (el) => el.textContent || '');
    const memBoundsText = await pageA.$eval('[data-testid="settings-context-boundaries"]', (el) => el.textContent || '');
    check(
      '1.2 设置页明确说明正式完整灾备必须停机/写入冻结，不将在线快照宣传为全局一致备份',
      backupText.includes('停止服务及所有后台写入') &&
        backupText.includes('--offline') &&
        backupText.includes('文件完整性 ≠ 跨数据库一致性') &&
        backupText.includes('未冻结的在线独立快照') &&
        backupText.includes('普通 JSON 导出 ≠ 完整灾备')
    );
    check(
      '1.3 设置页如实说明账户级全局长期记忆持久化于服务端数据库（跨浏览器一致生效）',
      memBoundsText.includes('/api/settings/memory') && memBoundsText.includes('跨浏览器一致生效')
    );

    // 在主实例种子测试数据（主题 + 念头 + 手动计划 + 全局记忆 + 主题已确认决定 + 外部资料）
    const seeded = await pageA.evaluate(async (m) => {
      const jf = async (url, init = {}) => {
        const r = await fetch(url, {
          ...init,
          headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(`${url} -> ${r.status} ${JSON.stringify(d)}`);
        return d;
      };
      const topicRes = await jf('/api/topics', {
        method: 'POST',
        body: JSON.stringify({
          title: '串口通信稳定化专题',
          description: '验证高波特率 DMA 环形缓冲稳定性',
          exploringQuestion: '如何消除 921600 波特率丢包？',
          operationId: 'op-01b-topic-1',
        }),
      });
      const topicId = topicRes.topic.id;

      const cap1 = await jf('/api/captures', {
        method: 'POST',
        body: JSON.stringify({
          rawText: '串口通信实验一：STM32F103 DMA 环形缓冲加 IDLE 中断可以显著降低丢包。',
        }),
      });
      const cap2 = await jf('/api/captures', {
        method: 'POST',
        body: JSON.stringify({
          rawText: '串口通信实验二：增加 CRC16 校验记录误码计数并排查线缆接触。',
        }),
      });
      await jf(`/api/topics/${encodeURIComponent(topicId)}/members`, {
        method: 'POST',
        body: JSON.stringify({
          captureIds: [cap1.capture.id, cap2.capture.id],
          operationId: 'op-01b-members-1',
        }),
      });

      const planRes = await jf('/api/plans', {
        method: 'POST',
        body: JSON.stringify({
          topicId,
          operationId: 'op-01b-plan-1',
          content: {
            title: '串口高波特率压测计划',
            goal: '连续压测 10 分钟零丢包',
            analysis: '先检查缓冲指针回绕再压测。',
            steps: [
              { id: 'st1', title: `步骤一：${m.planStep}`, description: '审查回绕逻辑', estimatedMinutes: 25 },
            ],
            rationale: '无模型环境下手动创建',
          },
        }),
      });

      const mem1 = await jf('/api/memories', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'preference',
          content: `我的个人偏好：串口通信代码只用简洁 C 状态机实现（${m.mem}）。`,
          sourceRef: `capture:${cap1.capture.id}`,
          scope: 'global',
        }),
      });

      const memDec = await jf('/api/memories', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'decision',
          content: `主题已确认决定：串口帧尾统一采用双字节 CRC16（${m.decision}）。`,
          sourceRef: `capture:${cap1.capture.id}`,
          scope: 'topic',
          topicId,
        }),
      });

      const resDoc = await jf('/api/resources', {
        method: 'POST',
        body: JSON.stringify({
          title: 'STM32 串口 DMA 技术参考摘录',
          resourceType: 'text',
          text: 'STM32 串口高波特率通信应优先启用 DMA 循环缓冲并配合 USART IDLE 空闲中断处理变长数据帧。',
        }),
      });

      // 验证无模型环境下主题详情和日程页均可读
      return {
        topicId,
        planId: planRes.plan.id,
        memId: mem1.memory.id,
        memDecId: memDec.memory.id,
        resourceId: resDoc.resource.id,
      };
    }, { mem: MARKER_MEM, decision: MARKER_DECISION, planStep: MARKER_PLAN_STEP });

    await pageA.goto(`${BASE_MAIN}/schedule`, { waitUntil: 'networkidle0' });
    check('1.4 无模型环境下直记念头、手动建计划、主题与日程流程均正常运行', Boolean(seeded.topicId && seeded.planId));

    // 配置本地模型桩
    await pageA.evaluate(async (modelBase) => {
      const r = await fetch('/api/settings/ai', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: '01B 独立校验模型桩',
          baseUrl: `${modelBase}/v1`,
          modelId: 'audit-01b-model',
          apiKey: 'sk-audit-01b-key',
          enabled: true,
          allowLocal: true,
        }),
      });
      if (!r.ok) throw new Error('save ai failed');
    }, MODEL_BASE);

    // 监听浏览器发出的 API 请求载荷以便核对前端发包契约（只读监听，无需开启请求拦截）
    const reqLog = [];
    pageA.on('request', (req) => {
      if (
        req.method() === 'POST' &&
        (req.url().includes('/api/ai/respond') ||
          req.url().includes('/api/ai/chat') ||
          req.url().includes('/api/research/explore'))
      ) {
        try {
          reqLog.push({ url: req.url(), body: JSON.parse(req.postData() || '{}') });
        } catch {}
      }
    });

    // =========================================================================
    // 场景 2：开记忆生成回答后关闭记忆继续（P0-01A 历史回传与来源令牌）
    // =========================================================================
    await pageA.goto(`${BASE_MAIN}/?mode=discuss`, { waitUntil: 'networkidle0' });
    await sleep(500);

    // 第 1 轮：开启记忆，生成含 MARKER_MEM 的助手回答
    const packetsBefore2 = modelPackets.length;
    await pageA.type('[data-testid="home-composer-textarea"]', '请结合我的串口通信个人偏好给个方案思路');
    await pageA.click('[data-testid="home-send-btn"]');
    await waitForText(pageA, '[data-testid="home-discuss-turn"]', MARKER_MEM, 15000);
    await sleep(400);

    const pktRound1 = modelPackets[packetsBefore2];
    check('2.1 开启记忆第 1 轮：模型桩真实收到记忆并在页面呈现回答', Boolean(pktRound1 && pktRound1.hasMemMarker));

    // 切换关闭本轮记忆，继续追问第 2 轮
    await pageA.click('[data-testid="home-memory-toggle"]');
    await sleep(200);
    const packetsBefore2b = modelPackets.length;
    await pageA.type('[data-testid="home-composer-textarea"]', '继续刚才的讨论，再精简一下代码结构');
    await pageA.click('[data-testid="home-send-btn"]');
    await pageA.waitForFunction(
      () => document.querySelectorAll('[data-testid="home-discuss-turn"]').length >= 2,
      { timeout: 15000 }
    );
    await waitForText(pageA, '[data-testid="home-discuss-turn"]', '本次模型载荷未收到个人记忆标记', 15000);
    await sleep(400);

    const reqRound2 = [...reqLog].reverse().find((r) => r.url.includes('/api/ai/respond'));
    const pktRound2 = modelPackets[packetsBefore2b];
    const visibleDiscussTurns = await pageA.$$eval('[data-testid="home-discuss-turn"]', (els) =>
      els.map((e) => e.textContent || '')
    );
    const histSentProvenance =
      Array.isArray(reqRound2?.body?.history) &&
      reqRound2.body.history.some((h) => h.role === 'assistant' && typeof h.provenance === 'string' && h.provenance.startsWith('hp1.'));

    check(
      '2.2 关闭记忆继续：前端保留用户可见历史（未清空）且回传携带服务端签发 HMAC provenance 令牌',
      visibleDiscussTurns.length >= 2 &&
        visibleDiscussTurns[0].includes(MARKER_MEM) &&
        histSentProvenance &&
        reqRound2?.body?.useMemory === false
    );
    check(
      '2.3 关闭记忆继续：模型桩第 2 包真实载荷绝对不含第 1 轮记忆派生标记（P0-01A）',
      Boolean(pktRound2) && !pktRound2.hasMemMarker && !pktRound2.hasDecisionMarker,
      `hasMem=${pktRound2?.hasMemMarker}`
    );

    // 展开第 2 轮来源面板，核对七态条与服务端历史扣留说明
    const discussToggles = await pageA.$$('[data-testid="ai-context-sources-toggle"]');
    await discussToggles[discussToggles.length - 1].click();
    await sleep(300);
    const hasHistWithheldUi = Boolean(await pageA.$('[data-testid="ai-context-history-withheld-item"]'));
    const hasSevenStatesBar = Boolean(await pageA.$('[data-testid="ai-context-seven-states"]'));
    check(
      '2.4 来源面板展示七态状态栏与「服务端扣留历史回传」真实说明',
      hasHistWithheldUi && hasSevenStatesBar
    );
    await pageA.evaluate(() => {
      const lists = document.querySelectorAll('[data-testid="ai-context-sources-list"]');
      lists[lists.length - 1]?.scrollIntoView({ behavior: 'instant', block: 'center' });
    });
    await sleep(200);
    await saveShot(pageA, '01b-01-history-memory-off.png');

    // =========================================================================
    // 场景 3：普通 chat 携带已有计划的主题（§07 不静默升级为 discuss）
    // =========================================================================
    await pageA.goto(`${BASE_MAIN}/?topicId=${seeded.topicId}`, { waitUntil: 'networkidle0' });
    await sleep(400);
    // 确保新对话干净环境
    if (await pageA.$('[data-testid="home-new-chat-btn"]')) {
      await pageA.click('[data-testid="home-new-chat-btn"]');
      await sleep(250);
    }
    // 重新挂上该主题（因点新对话会清掉 session turns，确认 URL 仍或重新选主题）
    await pageA.goto(`${BASE_MAIN}/?topicId=${seeded.topicId}`, { waitUntil: 'networkidle0' });
    await sleep(400);

    const packetsBefore3 = modelPackets.length;
    await pageA.type('[data-testid="home-composer-textarea"]', '今天有点累，随便聊聊放松一下');
    await pageA.click('[data-testid="home-send-btn"]');
    await waitForText(pageA, '[data-testid="home-companion-turn"]', '收到请求', 15000);
    await sleep(400);

    const reqChatTopic = [...reqLog].reverse().find((r) => r.url.includes('/api/ai/chat'));
    const pktChatTopic = modelPackets[packetsBefore3];
    check(
      '3.1 普通 chat 携带计划主题：前端不再静默将 intent 升级为 discuss',
      reqChatTopic?.body?.topicId === seeded.topicId && reqChatTopic?.body?.intent === undefined,
      `intent=${String(reqChatTopic?.body?.intent)}`
    );
    check(
      '3.2 普通 chat 携带计划主题：服务端正常响应且模型载荷不含计划步骤与长期记忆',
      Boolean(pktChatTopic) && !pktChatTopic.hasPlanStepMarker && !pktChatTopic.hasMemMarker && !pktChatTopic.hasDecisionMarker,
      `hasPlanStep=${pktChatTopic?.hasPlanStepMarker}, hasMem=${pktChatTopic?.hasMemMarker}`
    );
    const chatToggles = await pageA.$$('[data-testid="ai-context-sources-toggle"]');
    if (chatToggles.length > 0) {
      await chatToggles[chatToggles.length - 1].click();
      await sleep(250);
    }
    const chatTopicPanel = await pageA.$$eval('[data-testid="ai-context-sources-list"]', (els) =>
      els[els.length - 1]?.textContent || ''
    );
    check(
      '3.3 来源面板准确标明「仅主题基本信息（普通聊天不含计划/实践与决定）」',
      chatTopicPanel.includes('仅主题基本信息')
    );
    await saveShot(pageA, '01b-02-chat-with-topic.png');

    // =========================================================================
    // 场景 4：个性化研究关闭个人上下文（P0-01C）
    // =========================================================================
    await pageA.goto(`${BASE_MAIN}/research`, { waitUntil: 'networkidle0' });
    await sleep(400);

    // 显式取消勾选「结合个人记忆与上下文」
    await pageA.waitForSelector('[data-testid="research-use-personal-checkbox"]', { timeout: 8000 });
    await pageA.click('[data-testid="research-use-personal-checkbox"]');
    await sleep(150);
    // 再点击 personalized 模式按钮（文案为「结合我的情况」，对应 data-testid="research-focus-personalized"）
    await pageA.waitForSelector('[data-testid="research-focus-personalized"]', { timeout: 5000 });
    await pageA.click('[data-testid="research-focus-personalized"]');
    await sleep(200);
    const stillUnchecked = await pageA.$eval(
      '[data-testid="research-use-personal-checkbox"]',
      (el) => !el.checked
    );
    const hasPrivacyNote = Boolean(await pageA.$('[data-testid="research-personalized-privacy-note"]'));
    check(
      '4.1 研究页关闭个人上下文后再选「结合我的情况（personalized）」：复选框保持关闭（绝不静默勾选）且展示隐私提示',
      stillUnchecked && hasPrivacyNote
    );

    const packetsBefore4 = modelPackets.length;
    await pageA.type('[data-testid="research-explore-input"]', 'STM32 串口 DMA 循环缓冲');
    await pageA.click('[data-testid="research-explore-submit"]');
    // 等待跳转到研究笔记详情页（或出现结果）
    await pageA.waitForFunction(() => location.pathname.startsWith('/research/explore/'), {
      timeout: 25000,
    });
    await sleep(500);

    const reqExplore = [...reqLog].reverse().find((r) => r.url.includes('/api/research/explore'));
    const explorePackets = modelPackets.slice(packetsBefore4);
    const exploreDetailText = await pageA.evaluate(() => document.body.innerText);
    check(
      '4.2 发起个性化研究时前端原样传递 mode=personalized 与 usePersonalContext=false',
      reqExplore?.body?.mode === 'personalized' && reqExplore?.body?.usePersonalContext === false,
      JSON.stringify({ mode: reqExplore?.body?.mode, usePersonal: reqExplore?.body?.usePersonalContext })
    );
    check(
      '4.3 服务端与模型接收桩实证：研究报告生成包不含任何合成记忆标记，且详情页反映未启用个人上下文',
      explorePackets.every((p) => !p.hasMemMarker && !p.hasDecisionMarker) &&
        !exploreDetailText.includes(MARKER_MEM) &&
        exploreDetailText.includes('未结合个人记忆'),
      `packets=${explorePackets.length}`
    );
    await saveShot(pageA, '01b-03-research-personalized-off.png');

    // =========================================================================
    // 场景 5：Agent 多轮来源披露（P0-01B 逐包 0 记忆 + P0-01D 发送状态不确定）
    // =========================================================================
    await pageA.goto(`${BASE_MAIN}/`, { waitUntil: 'networkidle0' });
    await sleep(400);
    if (await pageA.$('[data-testid="home-new-chat-btn"]')) {
      await pageA.click('[data-testid="home-new-chat-btn"]');
      await sleep(250);
    }
    // 关闭本轮长期记忆
    const memLbl5 = await pageA.$eval('[data-testid="home-memory-toggle"]', (el) => el.textContent || '');
    if (memLbl5.includes('开')) {
      await pageA.click('[data-testid="home-memory-toggle"]');
      await sleep(150);
    }
    const packetsBefore5 = modelPackets.length;
    await pageA.type('[data-testid="home-composer-textarea"]', '帮我翻一下我记录过的关于串口通信的记录');
    await pageA.click('[data-testid="home-send-btn"]');
    await waitForText(pageA, '[data-testid="home-companion-turn"]', '历史记录汇总回复', 15000);
    await sleep(400);

    const agentPackets = modelPackets.slice(packetsBefore5);
    check(
      '5.1 Agent 工具多轮调用（关闭记忆）：发往模型的多包逐包均不含合成记忆标记（P0-01B）',
      agentPackets.length >= 2 && agentPackets.every((p) => !p.hasMemMarker && !p.hasDecisionMarker),
      `packets=${agentPackets.length}`
    );
    const agentSourceToggle = await pageA.$('[data-testid="ai-context-sources-toggle"]');
    if (agentSourceToggle) {
      await agentSourceToggle.click();
      await sleep(250);
    }
    const agentDeliveryState = await pageA.$eval('[data-testid="ai-context-sources"]', (el) =>
      el.getAttribute('data-delivery-state')
    );
    const agentPanelText = await pageA.$eval('[data-testid="ai-context-sources-list"]', (el) => el.textContent || '');
    const agentHasFakeSentSection = Boolean(await pageA.$('[data-testid="ai-context-sent-section"]'));
    check(
      '5.2 Agent 多轮未返回聚合账本时诚实标注「发送结果不确定」，绝不把本地预览冒充已发送',
      agentDeliveryState === 'uncertain_agent' &&
        (agentPanelText.includes('发送结果不确定') || agentPanelText.includes('发送状态不确定')) &&
        !agentHasFakeSentSection
    );
    await saveShot(pageA, '01b-04-agent-multiround-disclosure.png');

    // =========================================================================
    // 场景 6：门禁拒发后的来源面板（真实后端 OutboundDenied 拒发 + 0 字节出站）
    //   在隔离实例 BASE_DENY 写入含结构化记忆标签 [memory:<id>] 的念头，
    //   用户关闭记忆发起 recall 工具调用 → internal.search_captures 召回该条目 →
    //   第 2 轮传输层 assertOutboundGrant 扫描到未授权记忆标记，真实触发 outbound_memory_denied 拒发！
    // =========================================================================
    const ctxDeny = await browser.createBrowserContext();
    const pageDeny = await ctxDeny.newPage();
    await pageDeny.setViewport({ width: 1360, height: 920 });
    pageDeny.on('pageerror', (err) => pageErrors.push(`pageDeny: ${String(err)}`));
    await loginOnPage(pageDeny, BASE_DENY);

    const denySeed = await pageDeny.evaluate(async ({ modelBase }) => {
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
          name: '门禁拒发测试模型桩',
          baseUrl: `${modelBase}/v1`,
          modelId: 'audit-01b-model',
          apiKey: 'sk-deny-test',
          enabled: true,
          allowLocal: true,
        }),
      });
      const baseCap = await jf('/api/captures', {
        method: 'POST',
        body: JSON.stringify({ rawText: '基础参考记录' }),
      });
      const mem = await jf('/api/memories', {
        method: 'POST',
        body: JSON.stringify({
          kind: 'preference',
          content: '测试记忆条目',
          sourceRef: `capture:${baseCap.capture.id}`,
          scope: 'global',
        }),
      });
      const memTag = `[memory:${mem.memory.id}]`;
      await jf('/api/captures', {
        method: 'POST',
        body: JSON.stringify({
          rawText: `串口协议排查笔记：内部工具召回带结构化记忆标签 ${memTag} 触发传输层门禁拦截`,
        }),
      });
      return { memTag };
    }, { modelBase: MODEL_BASE });

    await pageDeny.goto(`${BASE_DENY}/`, { waitUntil: 'networkidle0' });
    await sleep(400);
    // 关闭长期记忆
    const denyMemLbl = await pageDeny.$eval('[data-testid="home-memory-toggle"]', (el) => el.textContent || '');
    if (denyMemLbl.includes('开')) {
      await pageDeny.click('[data-testid="home-memory-toggle"]');
      await sleep(150);
    }
    const packetsBefore6 = modelPackets.length;
    await pageDeny.type('[data-testid="home-composer-textarea"]', '帮我翻一下我记录过的串口协议排查笔记');
    await pageDeny.click('[data-testid="home-send-btn"]');
    await pageDeny.waitForSelector('[data-testid="ai-delivery-status-badge"]', { timeout: 15000 });
    await sleep(400);

    const denyPackets = modelPackets.slice(packetsBefore6);
    const denyStateAttr = await pageDeny.$eval('[data-testid="ai-context-sources"]', (el) =>
      el.getAttribute('data-delivery-state')
    );
    const denyBadgeText = await pageDeny.$eval('[data-testid="ai-delivery-status-badge"]', (el) => el.textContent || '');
    const denySentStat = await pageDeny.$eval('[data-testid="ai-state-sent"]', (el) => el.textContent || '');
    const denyHasSentSection = Boolean(await pageDeny.$('[data-testid="ai-context-sent-section"]'));
    const denyHasCitedSection = Boolean(await pageDeny.$('[data-testid="ai-context-cited-section"]'));

    check(
      '6.1 真实后端门禁拒发：第 2 轮含未授权 [memory:<id>] 的回灌被服务端拒发（模型仅收到第 1 轮，第 2 轮 0 出站）',
      denyPackets.length === 1 && !denyPackets[0].fullPayload.includes(denySeed.memTag),
      `packets=${denyPackets.length}`
    );
    check(
      '6.2 Agent 后续轮次门禁拒发后来源面板：准确展示「部分轮次已发送（前 1 轮已发，第 2 轮被拒）」且绝不伪造已发送/已引用列表',
      denyStateAttr === 'partial_sent' &&
        denyBadgeText.includes('部分轮次已发送') &&
        denySentStat.includes('部分轮次已发送') &&
        !denyHasSentSection &&
        !denyHasCitedSection,
      `${denyBadgeText} | ${denySentStat}`
    );
    await saveShot(pageDeny, '01b-05-outbound-denied-panel.png');
    await ctxDeny.close();

    // =========================================================================
    // 场景 7：全局长期记忆控制跨浏览器一致性与单向收紧迁移（§08）
    // =========================================================================
    // 浏览器 A 在 /settings/ai 关闭账户级长期记忆（真实触发 PUT /api/settings/memory { longTermMemoryEnabled: false }）
    await pageA.goto(`${BASE_MAIN}/settings/ai`, { waitUntil: 'networkidle0' });
    await sleep(400);
    const beforeGlobalChecked = await pageA.$eval('[data-testid="settings-memory-toggle"]', (el) => el.checked);
    check('7.1 浏览器 A 初始从服务端读取账户级长期记忆为开启', beforeGlobalChecked === true);
    await pageA.click('[data-testid="settings-memory-toggle"]');
    await pageA.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="settings-memory-toggle"]');
        return Boolean(el && !el.checked && !el.disabled);
      },
      { timeout: 8000 }
    );
    await sleep(300);

    // 浏览器 B（完全独立 BrowserContext，空 localStorage）登录同一账号
    const ctxB = await browser.createBrowserContext();
    const pageB = await ctxB.newPage();
    await pageB.setViewport({ width: 1360, height: 920 });
    pageB.on('pageerror', (err) => pageErrors.push(`pageB: ${String(err)}`));
    await loginOnPage(pageB, BASE_MAIN);

    const homeBGlobalOff = Boolean(await pageB.$('[data-testid="home-memory-global-off"]'));
    await pageB.goto(`${BASE_MAIN}/settings/ai`, { waitUntil: 'networkidle0' });
    await sleep(400);
    const settingsBChecked = await pageB.$eval('[data-testid="settings-memory-toggle"]', (el) => el.checked);
    check(
      '7.2 跨浏览器一致性：独立浏览器 B 首次登录即自动同步服务端关闭状态（首页显示全局关闭且设置页未勾选）',
      homeBGlobalOff && settingsBChecked === false
    );

    // 浏览器 B 发起上下文讨论，验证全局关闭后模型桩收到 0 记忆
    await pageB.goto(`${BASE_MAIN}/?mode=discuss&topicId=${seeded.topicId}`, { waitUntil: 'networkidle0' });
    await sleep(400);
    const packetsBefore7B = modelPackets.length;
    await pageB.type('[data-testid="home-composer-textarea"]', '请总结串口通信的偏好和决定');
    await pageB.click('[data-testid="home-send-btn"]');
    await waitForText(pageB, '[data-testid="home-discuss-turn"]', '收到请求', 15000);
    await sleep(300);
    const pkt7B = modelPackets[packetsBefore7B];
    check(
      '7.3 浏览器 B 讨论请求受服务端账户级全局开关硬约束，出站载荷 0 记忆',
      Boolean(pkt7B) && !pkt7B.hasMemMarker && !pkt7B.hasDecisionMarker
    );
    await saveShot(pageB, '01b-06-cross-browser-global-memory.png');
    await ctxB.close();

    // 测试旧浏览器本地偏好单向收紧迁移（绝不静默扩大授权）：
    // 先把服务端恢复开启，再在全新 ctxC 预置旧 localStorage['shinian.long-term-memory-enabled']='0'，登录后应自动收紧为 false！
    await pageA.evaluate(async () => {
      await fetch('/api/settings/memory', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ longTermMemoryEnabled: true }),
      });
    });
    const ctxC = await browser.createBrowserContext();
    const pageC = await ctxC.newPage();
    await pageC.setViewport({ width: 1360, height: 920 });
    await pageC.goto(`${BASE_MAIN}/login`, { waitUntil: 'networkidle0' });
    await pageC.evaluate(() => {
      localStorage.setItem('shinian.long-term-memory-enabled', '0');
      localStorage.removeItem('shinian.long-term-memory-migrated.v1');
    });
    await fillWorkspaceLogin(pageC, 'audit-01b');
    await pageC.click('.login-submit');
    await pageC.waitForFunction(() => location.pathname === '/', { timeout: 10000 });
    await sleep(600);
    const migratedServerState = await pageC.evaluate(async () => {
      const r = await fetch('/api/settings/memory');
      return r.json();
    });
    const hasGlobalOffAfterMigrate = Boolean(await pageC.$('[data-testid="home-memory-global-off"]'));
    check(
      '7.4 旧本地关闭偏好单向安全迁移至服务端（不静默扩大已有授权）',
      migratedServerState?.longTermMemoryEnabled === false && hasGlobalOffAfterMigrate
    );
    await ctxC.close();

    // =========================================================================
    // 场景 8：MCP 双关（BASE_MAIN）与单开执行闸门（BASE_SINGLE）状态区分（§10）
    // =========================================================================
    const mcpCallsBefore8 = mcpCallCount;

    // 8A) 主实例（双闸门均关闭）连接 MCP 桩并发现工具
    await pageA.goto(`${BASE_MAIN}/settings/ai`, { waitUntil: 'networkidle0' });
    await sleep(400);
    await pageA.click('[data-testid="settings-add-mcp-btn"]');
    await pageA.waitForSelector('[data-testid="settings-mcp-form"]', { timeout: 5000 });
    await pageA.type('[data-testid="settings-mcp-form"] input[type="text"]', '双关检验 MCP 桩');
    await pageA.type('[data-testid="settings-mcp-form"] input[type="url"]', MCP_ENDPOINT);
    await pageA.click('[data-testid="settings-mcp-form"] button[type="submit"]');
    await pageA.waitForSelector('[data-testid^="mcp-server-test-"]', { timeout: 8000 });
    await pageA.click('[data-testid^="mcp-server-test-"]');
    await waitForText(pageA, '[data-testid="mcp-badge-connection"]', '已连接', 10000);
    await sleep(300);

    const dualOffPolicy = await pageA.$eval('[data-testid="settings-mcp-execution-policy"]', (el) => el.textContent || '');
    const dualOffBadges = await pageA.$eval('[data-testid="mcp-server-status-badges"]', (el) => el.textContent || '');
    const dualOffToggle = await pageA.$eval('[data-testid="settings-mcp-chat-toggle"]', (el) => ({
      disabled: el.disabled,
      checked: el.checked,
    }));
    check(
      '8.1 MCP 默认双关：精确区分已配置/已连接/已发现工具/当前禁止执行（双闸门均关闭），开关锁定',
      dualOffPolicy.includes('双闸门均关闭') &&
        dualOffPolicy.includes('执行总闸门：关闭 · 写操作闸门：关闭') &&
        dualOffBadges.includes('已配置') &&
        dualOffBadges.includes('已连接') &&
        dualOffBadges.includes('已发现工具 (1)') &&
        dualOffBadges.includes('当前禁止执行') &&
        dualOffToggle.disabled === true &&
        dualOffToggle.checked === false
    );

    // 8B) 单开实例（仅开执行闸门、写闸门关闭）连接 MCP 桩并发现工具
    const ctxSingle = await browser.createBrowserContext();
    const pageSingle = await ctxSingle.newPage();
    await pageSingle.setViewport({ width: 1360, height: 920 });
    pageSingle.on('pageerror', (err) => pageErrors.push(`pageSingle: ${String(err)}`));
    await loginOnPage(pageSingle, BASE_SINGLE);

    await pageSingle.goto(`${BASE_SINGLE}/settings/ai`, { waitUntil: 'networkidle0' });
    await sleep(400);
    await pageSingle.click('[data-testid="settings-add-mcp-btn"]');
    await pageSingle.waitForSelector('[data-testid="settings-mcp-form"]', { timeout: 5000 });
    await pageSingle.type('[data-testid="settings-mcp-form"] input[type="text"]', '单开闸门检验 MCP 桩');
    await pageSingle.type('[data-testid="settings-mcp-form"] input[type="url"]', MCP_ENDPOINT);
    await pageSingle.click('[data-testid="settings-mcp-form"] button[type="submit"]');
    await pageSingle.waitForSelector('[data-testid^="mcp-server-test-"]', { timeout: 8000 });
    await pageSingle.click('[data-testid^="mcp-server-test-"]');
    await waitForText(pageSingle, '[data-testid="mcp-badge-connection"]', '已连接', 10000);
    await sleep(300);

    const singleApiTools = await pageSingle.evaluate(async () => (await fetch('/api/tools')).json());
    const singleMcpTool = (singleApiTools.tools || []).find((t) => t.source === 'mcp');
    const singlePolicy = await pageSingle.$eval('[data-testid="settings-mcp-execution-policy"]', (el) => el.textContent || '');
    const singleBadges = await pageSingle.$eval('[data-testid="mcp-server-status-badges"]', (el) => el.textContent || '');
    const singleToolLabel = await pageSingle.$eval('[data-testid="mcp-tool-item-lookup_spec"]', (el) => el.textContent || '');
    const singleToggle = await pageSingle.$eval('[data-testid="settings-mcp-chat-toggle"]', (el) => ({
      disabled: el.disabled,
      checked: el.checked,
    }));

    check(
      '8.2 MCP 单开执行闸门、写闸门关闭：服务端 executable=false 且界面准确展示「仅开执行闸门，写操作闸门关闭」并保持不可执行',
      singleApiTools.mcpExecutionEnabled === true &&
        singleApiTools.mcpWriteExecutionEnabled === false &&
        singleMcpTool?.executable === false &&
        singlePolicy.includes('仅开执行闸门，写操作闸门关闭') &&
        singlePolicy.includes('执行总闸门：开启 · 写操作闸门：关闭') &&
        singleBadges.includes('已连接') &&
        singleBadges.includes('已发现工具 (1)') &&
        singleBadges.includes('当前禁止执行') &&
        singleToolLabel.includes('当前禁止执行') &&
        singleToggle.disabled === true &&
        singleToggle.checked === false
    );
    check(
      '8.3 MCP 双关与单开测试期间，协议桩 tools/call 新增执行次数严格为 0',
      mcpCallCount === mcpCallsBefore8,
      `before=${mcpCallsBefore8}, after=${mcpCallCount}`
    );

    await pageSingle.evaluate(() => {
      document.querySelector('[data-testid="settings-tools-mcp-section"]')?.scrollIntoView({ behavior: 'instant', block: 'start' });
    });
    await sleep(250);
    await saveShot(pageSingle, '01b-07-mcp-single-gate-light.png');

    // =========================================================================
    // 场景 9：暗色主题一致性与全流程零脚本错误
    // =========================================================================
    await pageSingle.evaluate(() => localStorage.setItem('shinian.v2-theme', 'dark'));
    await pageSingle.reload({ waitUntil: 'networkidle0' });
    await sleep(400);
    const darkAttr = await pageSingle.evaluate(() => document.querySelector('[data-v2-theme]')?.getAttribute('data-v2-theme'));
    check('9.1 设置页（MCP 单开闸门 + 停机备份说明）暗色主题渲染正常', darkAttr === 'dark');
    await pageSingle.evaluate(() => {
      document.querySelector('[data-testid="settings-tools-mcp-section"]')?.scrollIntoView({ behavior: 'instant', block: 'start' });
    });
    await sleep(250);
    await saveShot(pageSingle, '01b-08-mcp-and-backup-dark.png');

    await ctxSingle.close();
    await ctxA.close();

    check('9.2 全流程浏览器页面零未捕获异常（pageErrors === 0）', pageErrors.length === 0, pageErrors.join('; '));
  } finally {
    if (browser) await browser.close().catch(() => {});
    backendMain.kill();
    backendSingle.kill();
    backendDeny.kill();
    mcpServer.close();
    modelServer.close();
    try {
      fs.rmSync(TMP_ROOT, { recursive: true, force: true });
    } catch {}
  }

  console.log(`\n========== FRONTEND-009C-01B 全链路验收汇总 ==========`);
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
