#!/usr/bin/env node
/**
 * 拾念 SHINIAN · 零依赖 MCP Stdio → Streamable HTTP 桥接脚本（AGENT-MCP-001）
 *
 * 适用场景：
 *  - Hob 原生插件（integrations/hob-plugin/bridge.mjs）、魔改 Hob、Muse、Grok Bot、Claude Desktop、Cursor 等
 *    任何支持本地 stdio 命令拉起 MCP Server 的 Personal Agent。
 *
 * 环境变量：
 *  - SHINIAN_MCP_URL：
 *      · 留空或设为 "auto"（推荐本机桌面版）：每次请求自动读取 `~/.shinian-mcp-endpoint.json` 中正在运行的
 *        拾念桌面版实时端口（桌面版重启换端口也无需改配置、无需重启 Hob！）；若未启动则回落 http://127.0.0.1:3000/mcp；
 *      · 指定固定地址：例如 https://shinian.example.com/mcp 或 http://127.0.0.1:3000/mcp。
 *  - SHINIAN_AGENT_TOKEN：在「拾念 → 设置 → 联网与 Agent 接入」签发的 shn_... 令牌。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const rawConfiguredUrl = (process.env.SHINIAN_MCP_URL || 'auto').trim();
const token = (process.env.SHINIAN_AGENT_TOKEN || '').trim();
const discoveryFile = path.join(os.homedir(), '.shinian-mcp-endpoint.json');

if (!token) {
  process.stderr.write(
    '[shinian-mcp-stdio] 缺少环境变量 SHINIAN_AGENT_TOKEN（请在拾念「设置 → 联网与 Agent 接入」创建 Token 后填入插件配置）。\n',
  );
  process.exit(1);
}

function resolveEndpoint() {
  if (rawConfiguredUrl && rawConfiguredUrl.toLowerCase() !== 'auto') {
    return rawConfiguredUrl;
  }
  try {
    if (fs.existsSync(discoveryFile)) {
      const parsed = JSON.parse(fs.readFileSync(discoveryFile, 'utf8'));
      if (parsed && typeof parsed.mcpUrl === 'string' && /^http:\/\/127\.0\.0\.1:\d+\/mcp$/.test(parsed.mcpUrl)) {
        return parsed.mcpUrl;
      }
    }
  } catch {
    /* 读取失败时静默回落默认端口 */
  }
  return 'http://127.0.0.1:3000/mcp';
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

function writeJsonLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    writeJsonLine({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error: invalid JSON on stdin' },
    });
    return;
  }

  const isNotification =
    parsed &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    !('id' in parsed);

  const endpoint = resolveEndpoint();
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(parsed),
    });

    if (res.status === 202 || res.status === 204 || isNotification) {
      return;
    }

    const text = await res.text();
    if (!res.ok) {
      const id = parsed && typeof parsed === 'object' && 'id' in parsed ? parsed.id : null;
      if (id !== undefined) {
        const hint =
          res.status === 401
            ? '令牌无效、已停用或已吊销，请检查拾念「设置 → 联网与 Agent 接入」中的 Token。'
            : res.status === 403
              ? '当前 Token 权限不足（缺少 read/write/delete 对应作用域）。'
              : text.slice(0, 300);
        writeJsonLine({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: `HTTP ${res.status} (${endpoint}): ${hint}`,
          },
        });
      }
      return;
    }

    if (text.trim()) {
      process.stdout.write(`${text.trim()}\n`);
    }
  } catch (err) {
    if (isNotification) return;
    const id = parsed && typeof parsed === 'object' && 'id' in parsed ? parsed.id : null;
    if (id !== undefined) {
      writeJsonLine({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32001,
          message: `无法连接拾念服务（${endpoint}，请确认拾念桌面版已启动或云端地址正确）：${err instanceof Error ? err.message : String(err)}`,
        },
      });
    }
  }
});
