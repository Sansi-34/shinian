#!/usr/bin/env node
/**
 * 拾念 SHINIAN · 零依赖 MCP Stdio → Streamable HTTP 桥接脚本（AGENT-MCP-001）
 *
 * 适用场景：
 *  - 任何支持本地 stdio 命令拉起 MCP Server 的 Personal Agent（如魔改 Hob、Muse、Claude Desktop、Cursor 等），
 *    无需额外安装 npm 包，直接用本机 Node.js >= 20 运行此脚本即可桥接到本地桌面版或云端 Docker 版拾念。
 *
 * 环境变量：
 *  - SHINIAN_MCP_URL：
 *      · 留空或设为 "auto"（推荐本机桌面版）：每次请求自动读取 `~/.shinian-mcp-endpoint.json` 中正在运行的
 *        拾念桌面版实时端口（桌面版重启换端口也无需改 Hob 配置、无需重启 Hob！）；若未启动桌面版则回落 http://127.0.0.1:3000/mcp；
 *      · 指定固定地址：例如 https://shinian.example.com/mcp 或 http://127.0.0.1:3000/mcp。
 *  - SHINIAN_AGENT_TOKEN：在「拾念 → 设置 → 联网与 Agent 接入」签发的 shn_... 令牌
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
    '[shinian-mcp-stdio] 缺少环境变量 SHINIAN_AGENT_TOKEN（请在拾念「设置 → 联网与 Agent 接入」创建 Token）。\n',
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

    if (res.status === 202 || res.status === 204) {
      return;
    }

    const text = await res.text();
    if (!res.ok) {
      const id = parsed && typeof parsed === 'object' && 'id' in parsed ? parsed.id : null;
      if (id !== undefined) {
        writeJsonLine({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32000,
            message: `HTTP ${res.status} (${endpoint}): ${text.slice(0, 300)}`,
          },
        });
      }
      return;
    }

    if (text.trim()) {
      process.stdout.write(`${text.trim()}\n`);
    }
  } catch (err) {
    const id = parsed && typeof parsed === 'object' && 'id' in parsed ? parsed.id : null;
    if (id !== undefined) {
      writeJsonLine({
        jsonrpc: '2.0',
        id,
        error: {
          code: -32001,
          message: `无法连接拾念服务（${endpoint}，请确认拾念桌面版或服务已启动）：${err instanceof Error ? err.message : String(err)}`,
        },
      });
    }
  }
});
