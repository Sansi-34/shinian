/**
 * 最小 MCP Client（TASK-008C Phase 2）。
 *
 * 协议：JSON-RPC 2.0 over HTTP（MCP Streamable HTTP 传输），支持
 *   initialize → notifications/initialized → tools/list → tools/call
 * 同时兼容直接返回 application/json 与 text/event-stream 两种响应体。
 *
 * 明确不支持：stdio 传输（需要执行本地进程，属于本阶段禁止的高风险能力）。
 *
 * 安全：
 *  - 所有请求走 createGuardedFetch，默认阻断私网/本机；仅当自部署管理员
 *    显式设置 SHINIAN_MCP_ALLOW_LOCAL=1 时才允许本地/内网地址。
 *  - Server 返回的一切（名称、描述、Schema、结果）都是**不可信数据**，
 *    这里只做协议解析，不做任何信任提升。
 *  - 发现阶段**不改写** Server 的 Schema 声明：没声明就记成 schemaMissing，
 *    绝不用宽松默认 Schema 兜底（否则「缺 Schema」会被下游误当成「允许任意参数」）。
 */
import { decryptSecret, encryptSecret, createGuardedFetch } from './aiSettings';
import { sqlite } from '../db/db';
import { WorkspaceError } from './workspaceApi';

const MCP_AAD = 'shinian:mcp-server:v1';
const PROTOCOL_VERSION = '2025-06-18';
const REQUEST_TIMEOUT_MS = 15_000;

export function mcpAllowLocal(): boolean {
  return process.env.SHINIAN_MCP_ALLOW_LOCAL === '1';
}

type JsonRpcResponse = {
  jsonrpc?: string;
  id?: number | string | null;
  result?: unknown;
  error?: { code?: number; message?: string };
};

/** 把响应体解析成 JSON-RPC 响应，兼容 SSE。 */
function parseBody(raw: string, contentType: string): JsonRpcResponse {
  if (contentType.includes('text/event-stream')) {
    const lines = raw.split(/\r?\n/).filter((line) => line.startsWith('data:'));
    for (const line of lines) {
      const payload = line.slice('data:'.length).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        const parsed = JSON.parse(payload) as JsonRpcResponse;
        if (parsed.result !== undefined || parsed.error !== undefined) return parsed;
      } catch {
        // 跳过非 JSON 事件
      }
    }
    throw new WorkspaceError(502, 'mcp_invalid_response', { message: 'SSE 中未找到 JSON-RPC 响应' });
  }
  try {
    return JSON.parse(raw) as JsonRpcResponse;
  } catch {
    throw new WorkspaceError(502, 'mcp_invalid_response', { message: '响应不是合法 JSON' });
  }
}

/**
 * 发现到的工具条目。
 *
 * **Schema 缺失状态必须保留**（REAUDIT-009C-01B §10 第 1 例的根因）：
 * 旧实现在这里把「Server 没声明 inputSchema」补成宽松的 `{type:'object'}`，
 * 于是「没声明」与「声明了空约束」在后续执行链上无法区分，实际 tools/call 仍然发出去了。
 * 现在原样保存 Server 声明的内容，并用 `schemaMissing` 显式记录缺失，
 * 缺失就是缺失：执行端据此拒绝（`mcp_schema_missing`），目录据此不给执行资格。
 */
export type McpTool = {
  name: string;
  description: string;
  /** Server 原样声明的参数 Schema（未声明时为 `null`，**不补默认值**）。 */
  inputSchema: unknown;
  /** true = 该工具没有可用的参数 Schema（缺声明 / 声明不是对象）。 */
  schemaMissing: boolean;
};

export type McpSession = {
  endpoint: string;
  sessionId: string | null;
  rpc: (method: string, params: unknown, signal?: AbortSignal) => Promise<unknown>;
};

async function openSession(
  endpoint: string, token: string | null, signal?: AbortSignal,
): Promise<{ sessionId: string | null; call: McpSession['rpc']; serverInfo: unknown }> {
  const fetchGuarded = createGuardedFetch({ allowLocal: mcpAllowLocal(), capability: 'research' });
  let sessionId: string | null = null;
  let nextId = 1;

  const send = async (method: string, params: unknown): Promise<JsonRpcResponse> => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params });
    let response: Response;
    try {
      response = await fetchGuarded(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body,
        signal: AbortSignal.any([
          signal ?? new AbortController().signal,
          AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        ]),
      });
    } catch (error) {
      throw new WorkspaceError(502, 'mcp_unreachable', { message: (error as Error).message.slice(0, 200) });
    }
    const headerSession = response.headers.get('mcp-session-id');
    if (headerSession) sessionId = headerSession;

    if (response.status === 401 || response.status === 403) {
      throw new WorkspaceError(502, 'mcp_unauthorized', { status: response.status });
    }
    if (response.status === 202) return { jsonrpc: '2.0', id: null, result: null };
    if (!response.ok) throw new WorkspaceError(502, 'mcp_http_error', { status: response.status });
    const raw = await response.text();
    return parseBody(raw, response.headers.get('content-type') ?? '');
  };

  const call: McpSession['rpc'] = async (method, params) => {
    const parsed = await send(method, params);
    if (parsed.error) {
      throw new WorkspaceError(502, 'mcp_rpc_error', {
        code: parsed.error.code ?? null,
        message: (parsed.error.message ?? 'server error').slice(0, 200),
      });
    }
    return parsed.result;
  };

  const init = await call('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'shinian', version: '1.0.0' },
  }) as { serverInfo?: unknown } | null;
  try {
    await send('notifications/initialized', {});
  } catch {
    // 通知失败不致命：部分 Server 不返回 202。
  }
  return { sessionId, call, serverInfo: init?.serverInfo ?? null };
}

/** 连接并发现工具。结果写回 mcp_servers。 */
export async function connectAndDiscover(
  serverId: string, signal?: AbortSignal,
): Promise<{ tools: McpTool[]; serverInfo: unknown }> {
  const row = sqlite.prepare(`SELECT id, endpoint, auth_token_ciphertext AS tokenCipher
    FROM mcp_servers WHERE id = ?`).get(serverId) as
    { id: string; endpoint: string; tokenCipher: string | null } | undefined;
  if (!row) throw new WorkspaceError(404, 'mcp_server_not_found');

  let token: string | null = null;
  if (row.tokenCipher) {
    try {
      token = decryptSecret(row.tokenCipher, MCP_AAD);
    } catch {
      throw new WorkspaceError(409, 'mcp_credential_unreadable');
    }
  }

  sqlite.prepare(`UPDATE mcp_servers SET status = 'connecting', updated_at = ? WHERE id = ?`)
    .run(Date.now(), serverId);
  try {
    const session = await openSession(row.endpoint, token, signal);
    const listed = await session.call('tools/list', {}) as { tools?: Array<{
      name?: string; description?: string; inputSchema?: unknown;
    }> };
    const tools: McpTool[] = (listed?.tools ?? [])
      .filter((tool) => typeof tool.name === 'string' && tool.name.length > 0)
      .slice(0, 50)
      .map((tool) => {
        // 只有「对象形态的 JSON Schema」才算真正声明了参数契约。
        // 数组 / 字符串 / 布尔（含 `true`）都不是 MCP 要求的 object Schema：
        // 一律按缺失处理，并把原始值原样留在 inputSchema 里备查（不静默改写成宽松默认）。
        const declared = tool.inputSchema;
        const usable = typeof declared === 'object' && declared !== null && !Array.isArray(declared);
        return {
          name: tool.name!,
          description: (tool.description ?? '').slice(0, 1000),
          inputSchema: declared === undefined ? null : declared,
          schemaMissing: !usable,
        };
      });
    sqlite.prepare(`UPDATE mcp_servers SET status = 'connected', tools_json = ?,
        server_info_json = ?, last_connected_at = ?, last_error = NULL,
        revision = revision + 1, updated_at = ? WHERE id = ?`)
      .run(JSON.stringify(tools), JSON.stringify(session.serverInfo ?? null), Date.now(), Date.now(), serverId);
    return { tools, serverInfo: session.serverInfo ?? null };
  } catch (error) {
    const message = error instanceof WorkspaceError
      ? `${error.error}${error.details?.message ? `: ${String(error.details.message)}` : ''}`
      : (error as Error).message;
    sqlite.prepare(`UPDATE mcp_servers SET status = 'error', last_error = ?,
        revision = revision + 1, updated_at = ? WHERE id = ?`)
      .run(message.slice(0, 500), Date.now(), serverId);
    throw error;
  }
}

/** 调用远程工具。返回规范化文本结果，长度受限。 */
export async function callMcpTool(
  serverId: string, toolName: string, args: unknown, signal?: AbortSignal,
): Promise<{ text: string; isError: boolean }> {
  const row = sqlite.prepare(`SELECT endpoint, auth_token_ciphertext AS tokenCipher
    FROM mcp_servers WHERE id = ?`).get(serverId) as
    { endpoint: string; tokenCipher: string | null } | undefined;
  if (!row) throw new WorkspaceError(404, 'mcp_server_not_found');

  let token: string | null = null;
  if (row.tokenCipher) {
    try {
      token = decryptSecret(row.tokenCipher, MCP_AAD);
    } catch {
      throw new WorkspaceError(409, 'mcp_credential_unreadable');
    }
  }

  const session = await openSession(row.endpoint, token, signal);
  const result = await session.call('tools/call', { name: toolName, arguments: args }) as {
    content?: Array<{ type?: string; text?: string }>;
    isError?: boolean;
  };
  const text = (result?.content ?? [])
    .filter((part) => part.type === 'text' && typeof part.text === 'string')
    .map((part) => part.text)
    .join('\n')
    .slice(0, 4000);
  return { text, isError: result?.isError === true };
}

export function saveMcpToken(serverId: string, token: string | null): void {
  if (!token) {
    sqlite.prepare('UPDATE mcp_servers SET auth_token_ciphertext = NULL WHERE id = ?').run(serverId);
    return;
  }
  sqlite.prepare('UPDATE mcp_servers SET auth_token_ciphertext = ? WHERE id = ?')
    .run(encryptSecret(token, MCP_AAD), serverId);
}
