/**
 * 拾念 SHINIAN · MCP Server、Personal Agent REST API 与 Token 管理路由（AGENT-MCP-001）
 *
 * 两大安全域严格分离：
 *  1. 管理端路由（`/api/settings/agent-tokens*`、`/api/settings/agent-audit`）：
 *     只允许人类用户已认证会话（桌面 Token 或 Web 登录态 Cookie）操作，绝不接受 Agent Bearer Token。
 *  2. 外部 Agent 路由（`/mcp`、`/api/agent/v1/*`）：
 *     强制验证 `request.agentToken`（由 `src/server/index.ts` 的 `onRequest` 钩子通过 SHA-256 + timingSafeEqual 解析），
 *     逐工具核验 `read / write / delete` 作用域并写入审计日志。
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AGENT_SCOPES,
  createAgentToken,
  deleteAgentTokenPermanently,
  listAgentAuditLogs,
  listAgentTokens,
  pairSyncDevice,
  DevicePairingError,
  revokeAgentToken,
  updateAgentToken,
  type AuthenticatedAgentToken,
} from './agentTokenService';
import {
  AgentActionError,
  MCP_TOOLS,
  agentAddTodayTodo,
  agentArchiveNote,
  agentCreateNote,
  agentCreateTopic,
  agentDeleteNote,
  agentGenerateEveningDiary,
  agentGetDailyBrief,
  agentGetNote,
  agentGetTodayOverview,
  agentListDiaries,
  agentListNotes,
  agentListTopics,
  agentSearchWorkspace,
  agentToggleTodayTodo,
  agentUpdateNote,
  agentUpsertDiary,
  agentWebSearch,
  buildAgentOpenApiSpec,
  handleMcpJsonRpc,
} from './mcpServerService';
import type { PlanPriority, TimeBucket } from './todaySnapshotService';

const scopeEnum = z.enum(AGENT_SCOPES);

const createTokenBody = z.strictObject({
  name: z.string().trim().min(1).max(80),
  scopes: z.array(scopeEnum).min(1).max(3).optional(),
  note: z.string().trim().max(300).nullable().optional(),
});

const patchTokenBody = z.strictObject({
  name: z.string().trim().min(1).max(80).optional(),
  scopes: z.array(scopeEnum).min(1).max(3).optional(),
  enabled: z.boolean().optional(),
  note: z.string().trim().max(300).nullable().optional(),
});

function requireHumanOwner(req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.agentToken || !req.session?.accountId) {
    reply.code(401).send({ error: 'owner_session_required', message: '此操作仅允许工作空间主人操作。' });
    return false;
  }
  if (/^Bearer\s/i.test(req.headers.authorization ?? '')) {
    reply.code(403).send({ error: 'mixed_credentials', message: '设备管理只能使用主人会话，请勿携带设备令牌。' });
    return false;
  }
  return true;
}

function requireAgentToken(req: FastifyRequest, reply: FastifyReply): AuthenticatedAgentToken | null {
  if (!req.agentToken) {
    reply.code(401).send({
      error: 'agent_token_required',
      message: '请携带有效的 Authorization: Bearer shn_... 令牌访问拾念 Agent / MCP 接口。',
    });
    return null;
  }
  return req.agentToken;
}

function handleAgentError(err: unknown, reply: FastifyReply) {
  if (err instanceof AgentActionError) {
    return reply.code(err.status).send({ error: err.code, message: err.message });
  }
  if (err instanceof z.ZodError) {
    return reply.code(400).send({ error: 'invalid_request', message: err.issues[0]?.message ?? '请求参数不合法' });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return reply.code(500).send({ error: 'agent_internal_error', message: msg });
}

function resolveServerOrigin(req: FastifyRequest): string {
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = typeof protoHeader === 'string' && protoHeader.trim()
    ? protoHeader.split(',')[0].trim()
    : req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || '127.0.0.1:3000';
  const cleanHost = Array.isArray(host) ? host[0] : host;
  return `${proto}://${cleanHost}`;
}

export function registerMcpServerRoutes(app: FastifyInstance): void {
  /* ---------------- 1. 人类主人 Token 与审计管理端 ---------------- */

  app.get('/api/settings/agent-tokens', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    const origin = resolveServerOrigin(req);
    return {
      tokens: listAgentTokens(),
      endpoints: {
        origin,
        mcpHttpUrl: `${origin}/mcp`,
        restBaseUrl: `${origin}/api/agent/v1`,
        openApiUrl: `${origin}/api/agent/v1/openapi.json`,
      },
      availableTools: MCP_TOOLS.map((t) => ({
        name: t.name,
        scope: t.scope,
        description: t.description,
      })),
    };
  });

  app.post('/api/settings/agent-tokens', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    try {
      const parsed = createTokenBody.parse(req.body ?? {});
      const created = createAgentToken(parsed);
      return reply.code(201).send(created);
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.patch('/api/settings/agent-tokens/:id', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    try {
      const { id } = req.params as { id: string };
      const parsed = patchTokenBody.parse(req.body ?? {});
      const updated = updateAgentToken(id, parsed);
      if (!updated) return reply.code(404).send({ error: 'token_not_found', message: '未找到对应令牌。' });
      return { token: updated };
    } catch (err) {
      if (err instanceof Error && err.message.includes('吊销')) {
        return reply.code(409).send({ error: 'token_revoked', message: err.message });
      }
      return handleAgentError(err, reply);
    }
  });

  app.post('/api/settings/agent-tokens/:id/revoke', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    const { id } = req.params as { id: string };
    const revoked = revokeAgentToken(id);
    if (!revoked) return reply.code(404).send({ error: 'token_not_found', message: '未找到对应令牌。' });
    return { token: revoked };
  });

  /**
   * 显式把令牌配对为「同步设备」（ARCH-001B B3）。
   *
   * 为什么需要单独一个动作：同步（设备复制）与 Agent 的读写是两种能力。
   * 旧实现让任何 write 令牌都能当同步设备用；现在必须由**主人**显式确认，
   * 且既有令牌不会被自动升级（禁止静默扩权）。
   */
  app.post('/api/settings/agent-tokens/:id/pair-sync', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    const { id } = req.params as { id: string };
    try {
      const paired = pairSyncDevice(id);
      if (!paired) return reply.code(404).send({ error: 'token_not_found', message: '未找到对应令牌。' });
      return {
        token: paired.token,
        alreadyPaired: paired.alreadyPaired,
        message: paired.alreadyPaired
          ? '该令牌已具备设备复制能力，无需重复配对。'
          : paired.token.scopes.includes('write')
            ? '已配对为同步设备。请在桌面版「设置 → 多端同步」测试并保存连接。'
            : '已配对为只读设备。该令牌可拉取记录，无法推送修改。',
      };
    } catch (err) {
      if (err instanceof DevicePairingError) {
        return reply.code(409).send({ error: err.code, message: err.message });
      }
      return handleAgentError(err, reply);
    }
  });

  app.delete('/api/settings/agent-tokens/:id', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    const { id } = req.params as { id: string };
    const deleted = deleteAgentTokenPermanently(id);
    if (!deleted) return reply.code(404).send({ error: 'token_not_found', message: '未找到对应令牌。' });
    return { ok: true };
  });

  app.get('/api/settings/agent-audit', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    const q = (req.query ?? {}) as { limit?: string };
    const limit = q.limit ? Number.parseInt(q.limit, 10) : 50;
    return { items: listAgentAuditLogs(limit) };
  });

  /* ---------------- 2. 内置 MCP Streamable HTTP 端点（/mcp） ---------------- */

  app.post('/mcp', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    reply.header('Cache-Control', 'no-store');
    const controller = new AbortController();
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort();
    });
    const out = await handleMcpJsonRpc(req.body, token, controller.signal);
    if (out.statusCode === 202) {
      return reply.code(202).send();
    }
    return reply.code(out.statusCode).type('application/json; charset=utf-8').send(out.payload);
  });

  app.get('/mcp', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    // Streamable HTTP 规范允许无状态服务器对 GET 返回 405 表明采用 POST JSON-RPC 模式
    return reply.code(405).header('Allow', 'POST, DELETE').send({
      error: 'method_not_allowed',
      message: '拾念 MCP Server 使用无状态 Streamable HTTP（请向 POST /mcp 发送 JSON-RPC 2.0 请求）。',
      tokenName: token.name,
      scopes: token.scopes,
    });
  });

  app.delete('/mcp', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    return reply.code(204).send();
  });

  /* ---------------- 3. Personal Agent 标准 REST API（/api/agent/v1/*） ---------------- */

  app.get('/api/agent/v1/openapi.json', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return buildAgentOpenApiSpec(resolveServerOrigin(req));
  });

  app.get('/api/agent/v1/whoami', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    return {
      ok: true,
      server: 'shinian-personal-brain',
      version: '0.2.0',
      token: {
        id: token.id,
        name: token.name,
        scopes: token.scopes,
      },
      toolsCount: MCP_TOOLS.length,
    };
  });

  app.get('/api/agent/v1/search', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const q = (req.query ?? {}) as { q?: string; query?: string; types?: string; limit?: string };
      return agentSearchWorkspace(token, 'rest_api', {
        query: q.q ?? q.query ?? '',
        types: q.types ? q.types.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
        limit: q.limit ? Number.parseInt(q.limit, 10) : undefined,
      });
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.get('/api/agent/v1/notes', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const q = (req.query ?? {}) as {
        kind?: string;
        archived?: string;
        topicId?: string;
        q?: string;
        limit?: string;
        offset?: string;
      };
      return agentListNotes(token, 'rest_api', {
        kind: q.kind === 'experience' || q.kind === 'all' ? q.kind : 'thought',
        archived: q.archived === '1' || q.archived === 'true',
        topicId: q.topicId,
        q: q.q,
        limit: q.limit ? Number.parseInt(q.limit, 10) : undefined,
        offset: q.offset ? Number.parseInt(q.offset, 10) : undefined,
      });
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.post('/api/agent/v1/notes', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const body = (req.body ?? {}) as { title?: string; content?: string; rawText?: string; topicIds?: string[] };
      const created = agentCreateNote(token, 'rest_api', {
        title: body.title,
        content: body.content ?? body.rawText ?? '',
        topicIds: body.topicIds,
      });
      return reply.code(201).send(created);
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.get('/api/agent/v1/notes/:id', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const { id } = req.params as { id: string };
      return agentGetNote(token, 'rest_api', id);
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.patch('/api/agent/v1/notes/:id', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { content?: string; rawText?: string; expectedRevision?: number; revision?: number };
      return agentUpdateNote(token, 'rest_api', id, {
        content: body.content ?? body.rawText ?? '',
        expectedRevision: body.expectedRevision ?? body.revision,
      });
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.post('/api/agent/v1/notes/:id/archive', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { archived?: boolean };
      return agentArchiveNote(token, 'rest_api', id, body.archived === undefined ? true : Boolean(body.archived));
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.delete('/api/agent/v1/notes/:id', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const { id } = req.params as { id: string };
      const q = (req.query ?? {}) as { confirm?: string };
      const body = (req.body ?? {}) as { confirm?: boolean };
      const confirmed = q.confirm === 'true' || q.confirm === '1' || body.confirm === true;
      return agentDeleteNote(token, 'rest_api', id, confirmed);
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.get('/api/agent/v1/topics', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const q = (req.query ?? {}) as { q?: string; archived?: string; limit?: string; offset?: string };
      return agentListTopics(token, 'rest_api', {
        q: q.q,
        archived: q.archived === '1' || q.archived === 'true',
        limit: q.limit ? Number.parseInt(q.limit, 10) : undefined,
        offset: q.offset ? Number.parseInt(q.offset, 10) : undefined,
      });
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.post('/api/agent/v1/topics', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const body = (req.body ?? {}) as {
        title?: string;
        exploringQuestion?: string;
        description?: string;
        continueNote?: string;
        category?: string;
        captureIds?: string[];
      };
      const out = agentCreateTopic(token, 'rest_api', {
        title: body.title ?? '',
        exploringQuestion: body.exploringQuestion,
        description: body.description,
        continueNote: body.continueNote,
        category: body.category,
        captureIds: body.captureIds,
      });
      return reply.code(201).send(out);
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.get('/api/agent/v1/diaries', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const q = (req.query ?? {}) as { from?: string; to?: string; limit?: string; offset?: string };
      return agentListDiaries(token, 'rest_api', {
        from: q.from,
        to: q.to,
        limit: q.limit ? Number.parseInt(q.limit, 10) : undefined,
        offset: q.offset ? Number.parseInt(q.offset, 10) : undefined,
      });
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.put('/api/agent/v1/diaries/:dateKey', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const { dateKey } = req.params as { dateKey: string };
      const body = (req.body ?? {}) as {
        bodyMarkdown?: string;
        userReflection?: string;
        timezone?: string;
        confirm?: boolean;
        note?: string;
      };
      return agentUpsertDiary(token, 'rest_api', dateKey, {
        bodyMarkdown: body.bodyMarkdown ?? '',
        userReflection: body.userReflection,
        timezone: body.timezone,
        confirm: body.confirm === true,
        note: body.note,
      });
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.get('/api/agent/v1/today', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const q = (req.query ?? {}) as { timezone?: string };
      return agentGetTodayOverview(token, 'rest_api', { timezone: q.timezone });
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.post('/api/agent/v1/today/todos', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const body = (req.body ?? {}) as {
        title?: string;
        bucket?: TimeBucket;
        priority?: PlanPriority;
        estimatedMinutes?: number | null;
        why?: string;
        addToSchedule?: boolean;
        startTime?: string | null;
        endTime?: string | null;
        dateKey?: string;
        timezone?: string;
        topicId?: string | null;
      };
      const out = agentAddTodayTodo(token, 'rest_api', {
        title: body.title ?? '',
        bucket: body.bucket,
        priority: body.priority,
        estimatedMinutes: body.estimatedMinutes,
        why: body.why,
        addToSchedule: body.addToSchedule,
        startTime: body.startTime,
        endTime: body.endTime,
        dateKey: body.dateKey,
        timezone: body.timezone,
        topicId: body.topicId,
      });
      return reply.code(201).send(out);
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.get('/api/agent/v1/today/morning-brief', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const q = (req.query ?? {}) as { timezone?: string };
      return agentGetDailyBrief(token, 'rest_api', { timezone: q.timezone });
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.post('/api/agent/v1/today/todos/:id/toggle', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const { id } = req.params as { id: string };
      const body = (req.body ?? {}) as { completed?: boolean };
      return agentToggleTodayTodo(token, 'rest_api', id, {
        completed: typeof body.completed === 'boolean' ? body.completed : undefined,
      });
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.post('/api/agent/v1/today/evening-diary-draft', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const body = (req.body ?? {}) as {
        dateKey?: string;
        timezone?: string;
        agentNote?: string;
        saveDraft?: boolean;
      };
      return await agentGenerateEveningDiary(token, 'rest_api', {
        dateKey: body.dateKey,
        timezone: body.timezone,
        agentNote: body.agentNote,
        saveDraft: body.saveDraft === undefined ? true : Boolean(body.saveDraft),
      });
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });

  app.post('/api/agent/v1/web-search', async (req, reply) => {
    const token = requireAgentToken(req, reply);
    if (!token) return;
    try {
      const body = (req.body ?? {}) as { query?: string; limit?: number };
      const controller = new AbortController();
      req.raw.once('close', () => {
        if (!reply.raw.writableEnded) controller.abort();
      });
      return await agentWebSearch(
        token,
        'rest_api',
        { query: body.query ?? '', limit: body.limit },
        controller.signal,
      );
    } catch (err) {
      return handleAgentError(err, reply);
    }
  });
}
