#!/usr/bin/env node
/**
 * 拾念 SHINIAN · 零依赖 MCP Stdio → Streamable HTTP 桥接脚本（AGENT-MCP-001）
 *
 * 适用场景：
 *  - 任何只支持本地 stdio 命令拉起 MCP Server 的 Personal Agent（如魔改 Hob、Muse、Claude Desktop、Cursor 等），
 *    无需额外安装 npm 包，直接用本机 Node.js >= 20 运行此脚本即可桥接到本地桌面版或云端 Docker 版拾念。
 *
 * 环境变量：
 *  - SHINIAN_MCP_URL：拾念 MCP 地址，例如 http://127.0.0.1:3000/mcp 或 https://shinian.example.com/mcp
 *  - SHINIAN_AGENT_TOKEN：在「拾念 → 设置 → 联网与 Agent 接入」签发的 shn_... 令牌
 */
import readline from 'node:readline';

const endpoint = (process.env.SHINIAN_MCP_URL || 'http://127.0.0.1:3000/mcp').trim();
const token = (process.env.SHINIAN_AGENT_TOKEN || '').trim();

if (!token) {
  process.stderr.write(
    '[shinian-mcp-stdio] 缺少环境变量 SHINIAN_AGENT_TOKEN（请在拾念「设置 → 联网与 Agent 接入」创建 Token）。\n',
  );
  process.exit(1);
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
            message: `HTTP ${res.status}: ${text.slice(0, 300)}`,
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
          message: `无法连接拾念服务（${endpoint}）：${err instanceof Error ? err.message : String(err)}`,
        },
      });
    }
  }
});
