/**
 * 工具与 MCP 管理接口（TASK-008C Phase 1/2）。
 *
 * 刻意**不提供**「调用任意工具」的通用 API：执行入口只有受控的 /api/ai/agent，
 * 由服务端决定权限、预算与审计。这里只暴露配置、发现、启停与审计查询。
 */
import type { FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { sqlite } from '../db/db';
import { agentInput, runAgent } from './agentLoop';
import { connectAndDiscover, mcpAllowLocal, saveMcpToken } from './mcpClient';
import { availableTools, listExecutions, TOOL_LIMITS } from './toolExecutor';
import { issueToolAuthorization, mcpExecutionEnabled, mcpWriteExecutionEnabled } from './toolAuthorization';
import { toolCatalog } from './toolRegistry';
import { WorkspaceError } from './workspaceApi';
import { longTermMemoryEnabled } from './workspaceSettings';

function requireAuth(req: any, reply: any, done: any) {
  if (!req.session?.accountId) {
    return reply.code(401).send({ error: 'unauthenticated' });
  }
  done();
}

function fail(reply: any, error: unknown) {
  if (error instanceof WorkspaceError) {
    return reply.code(error.status).send({ error: error.error, ...error.details });
  }
  return reply.code(500).send({ error: 'internal_error', message: (error as Error).message.slice(0, 200) });
}

function serverView(row: Record<string, unknown>) {
  const parse = (value: unknown, fallback: unknown) => {
    try {
      return typeof value === 'string' ? JSON.parse(value) : fallback;
    } catch {
      return fallback;
    }
  };
  return {
    id: row.id,
    name: row.name,
    transportType: row.transportType,
    endpoint: row.endpoint,
    enabled: row.enabled === 1,
    status: row.status,
    serverInfo: parse(row.serverInfoJson, null),
    tools: parse(row.toolsJson, []),
    disabledTools: parse(row.disabledToolsJson, []),
    hasToken: row.hasToken === 1,
    lastConnectedAt: row.lastConnectedAt ?? null,
    lastError: row.lastError ?? null,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

const SELECT_SERVER = `SELECT id, name, transport_type AS transportType, endpoint,
  enabled, status, server_info_json AS serverInfoJson, tools_json AS toolsJson,
  disabled_tools_json AS disabledToolsJson,
  (auth_token_ciphertext IS NOT NULL) AS hasToken,
  last_connected_at AS lastConnectedAt, last_error AS lastError, revision,
  created_at AS createdAt, updated_at AS updatedAt FROM mcp_servers`;

function getServer(id: string) {
  const row = sqlite.prepare(`${SELECT_SERVER} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!row) throw new WorkspaceError(404, 'mcp_server_not_found');
  return row;
}

export function registerToolRoutes(fastify: FastifyInstance): void {
  // ---------- 工具清单 ----------
  fastify.get('/api/tools', { preHandler: requireAuth }, async () => ({
    tools: availableTools().map((tool) => ({ ...tool })),
    internalCatalog: toolCatalog(),
    /** 外部 MCP 是否允许连接本机/内网（自部署管理员配置）。 */
    mcpAllowLocal: mcpAllowLocal(),
    /**
     * 服务端是否允许**执行**第三方 MCP 工具（AUDIT-009B P0-03 临时风险控制）。
     * V1 默认 false：可以配置、连接、发现工具，但不能执行。
     */
    mcpExecutionEnabled: mcpExecutionEnabled(),
    /**
     * 服务端是否接受「第三方工具的写入边界无法核验」。
     * V1 默认 false：外部工具一律按未经核验的写操作对待，不开放执行。
     */
    mcpWriteExecutionEnabled: mcpWriteExecutionEnabled(),
  }));

  fastify.get('/api/tool-executions', { preHandler: requireAuth }, async (req) => {
    const query = req.query as { limit?: string; offset?: string };
    const limit = Math.min(100, Math.max(1, Number.parseInt(query.limit ?? '20', 10) || 20));
    const offset = Math.max(0, Number.parseInt(query.offset ?? '0', 10) || 0);
    return listExecutions(limit, offset);
  });

  // ---------- MCP Server 管理 ----------
  fastify.get('/api/mcp/servers', { preHandler: requireAuth }, async () => ({
    servers: (sqlite.prepare(`${SELECT_SERVER} ORDER BY created_at ASC`).all() as Array<Record<string, unknown>>)
      .map(serverView),
  }));

  fastify.post('/api/mcp/servers', { preHandler: requireAuth }, async (req, reply) => {
    const body = req.body as { name?: unknown; endpoint?: unknown; token?: unknown; enabled?: unknown };
    const name = typeof body?.name === 'string' ? body.name.trim() : '';
    const endpoint = typeof body?.endpoint === 'string' ? body.endpoint.trim() : '';
    if (!name || name.length > 100) return reply.code(400).send({ error: 'invalid_name' });
    if (!/^https?:\/\//i.test(endpoint) || endpoint.length > 2000) {
      return reply.code(400).send({ error: 'invalid_endpoint' });
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(endpoint);
    } catch {
      return reply.code(400).send({ error: 'invalid_endpoint' });
    }
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return reply.code(400).send({ error: 'invalid_endpoint' });
    }
    const id = randomUUID();
    const now = Date.now();
    try {
      sqlite.prepare(`INSERT INTO mcp_servers
        (id, name, transport_type, endpoint, enabled, status, tools_json, disabled_tools_json,
         revision, created_at, updated_at)
        VALUES (?, ?, 'http', ?, ?, 'unknown', '[]', '[]', 1, ?, ?)`)
        .run(id, name, endpoint, body?.enabled === false ? 0 : 1, now, now);
    } catch {
      return reply.code(409).send({ error: 'mcp_server_name_taken' });
    }
    if (typeof body?.token === 'string' && body.token.trim()) {
      saveMcpToken(id, body.token.trim());
    }
    return reply.code(201).send({ server: serverView(getServer(id)) });
  });

  fastify.patch('/api/mcp/servers/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = req.body as { name?: unknown; endpoint?: unknown; enabled?: unknown; token?: unknown };
    try {
      const current = getServer(id);
      const nextName = typeof body?.name === 'string' && body.name.trim() ? body.name.trim() : current.name as string;
      const nextEndpoint = typeof body?.endpoint === 'string' && body.endpoint.trim()
        ? body.endpoint.trim() : current.endpoint as string;
      if (!/^https?:\/\//i.test(nextEndpoint)) return reply.code(400).send({ error: 'invalid_endpoint' });
      const enabled = body?.enabled === undefined ? (current.enabled as number) : (body.enabled ? 1 : 0);
      sqlite.prepare(`UPDATE mcp_servers SET name = ?, endpoint = ?, enabled = ?,
          status = CASE WHEN ? = 0 THEN 'disabled' ELSE status END,
          revision = revision + 1, updated_at = ? WHERE id = ?`)
        .run(nextName, nextEndpoint, enabled, enabled, Date.now(), id);
      if (body?.token !== undefined) {
        saveMcpToken(id, typeof body.token === 'string' && body.token.trim() ? body.token.trim() : null);
      }
      return { server: serverView(getServer(id)) };
    } catch (error) {
      return fail(reply, error);
    }
  });

  fastify.delete('/api/mcp/servers/:id', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      getServer(id);
      // 删除配置即撤销本地使用权限：凭据随行删除，工具不再可用。
      sqlite.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
      return { ok: true };
    } catch (error) {
      return fail(reply, error);
    }
  });

  fastify.post('/api/mcp/servers/:id/test', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const result = await connectAndDiscover(id);
      return { server: serverView(getServer(id)), tools: result.tools };
    } catch (error) {
      return fail(reply, error);
    }
  });

  fastify.get('/api/mcp/servers/:id/tools', { preHandler: requireAuth }, async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      const server = serverView(getServer(id));
      const disabled = new Set(server.disabledTools as string[]);
      return {
        server: server.status,
        tools: (server.tools as Array<{ name: string; description: string }>).map((tool) => ({
          ...tool,
          enabled: !disabled.has(tool.name),
          qualifiedId: `mcp.${id}.${tool.name}`,
        })),
      };
    } catch (error) {
      return fail(reply, error);
    }
  });

  // 单独启用/停用某个外部工具（§8）
  for (const [action, enabled] of [['enable', true], ['disable', false]] as const) {
    fastify.post(`/api/mcp/servers/:id/tools/:name/${action}`,
      { preHandler: requireAuth }, async (req, reply) => {
        const { id, name } = req.params as { id: string; name: string };
        try {
          const row = getServer(id);
          let disabled: string[] = [];
          try {
            disabled = JSON.parse(row.disabledToolsJson as string) as string[];
          } catch {
            disabled = [];
          }
          const next = enabled
            ? disabled.filter((item) => item !== name)
            : [...new Set([...disabled, name])];
          sqlite.prepare(`UPDATE mcp_servers SET disabled_tools_json = ?,
              revision = revision + 1, updated_at = ? WHERE id = ?`)
            .run(JSON.stringify(next), Date.now(), id);
          return { ok: true, disabledTools: next };
        } catch (error) {
          return fail(reply, error);
        }
      });
  }

  // ---------- 唯一受控的工具执行入口：有界 Agent ----------
  fastify.post('/api/ai/agent', { preHandler: requireAuth }, async (req, reply) => {
    const parsed = agentInput.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_request', issues: parsed.error.issues });
    }
    const controller = new AbortController();
    reply.raw.on('close', () => controller.abort());
    try {
      // 本轮授权在这里签发（AUDIT-009B P0-03）：
      // 工具集合由服务端生成，用户只能选择「是否用外部工具 / 是否读记忆 / 绑定哪个主题」，
      // 而且外部工具还要服务端闸门同意；执行器稍后会拿这份授权再核对一次。
      const authorization = issueToolAuthorization({
        accountId: req.session!.accountId!,
        flow: 'agent',
        useMcp: parsed.data.useMcp === true,
        // §3 统一有效授权：全局关闭时，请求传 useMemory=true 也不得扩大授权。
        memoryAccess: parsed.data.useMemory === true && longTermMemoryEnabled(),
        dataScope: { topicId: parsed.data.topicId ?? null },
        maxCalls: TOOL_LIMITS.maxCallsPerRequest,
      });
      const result = await runAgent(req.session!.accountId!, parsed.data, controller.signal, authorization);
      return result;
    } catch (error) {
      return fail(reply, error);
    }
  });
}
