/**
 * 拾念 SHINIAN · 多端增量同步协议路由与管理端设置路由（SYNC-ENGINE-001）
 *
 * 1. 云端同步协议端点（走独立 Agent Bearer 鉴权 `/api/agent/v1/sync/*`）：
 *    - `GET  /api/agent/v1/sync/status`（需 read）
 *    - `GET  /api/agent/v1/sync/pull`（需 read）
 *    - `POST /api/agent/v1/sync/push`（需 write）
 *    - `GET  /api/agent/v1/sync/events`（需 read，SSE 实时变更通知）
 * 2. 人类主人同步配置管理端（需主会话登录态 / 桌面令牌 `/api/settings/sync*`）：
 *    - `GET  /api/settings/sync`
 *    - `PATCH /api/settings/sync`
 *    - `POST /api/settings/sync/test`
 *    - `POST /api/settings/sync/now`
 *    - `POST /api/settings/sync/conflicts/:id/resolve`
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { hasAgentScope, recordAgentAudit, type AuthenticatedAgentToken } from './agentTokenService';
import {
  SYNC_ENTITY_TYPES,
  applyClientPush,
  getLocalLatestSeq,
  getSyncRemoteConfigView,
  getSyncServerStatus,
  pullSyncChanges,
  resolveSyncConflict,
  runSyncNow,
  subscribeSyncEvents,
  testSyncRemoteConnection,
  updateSyncRemoteConfig,
  type IncomingPushChange,
} from './syncEngineService';

function requireHumanOwner(req: FastifyRequest, reply: FastifyReply): boolean {
  if (req.agentToken || !req.session?.accountId) {
    reply.code(401).send({ error: 'owner_session_required', message: '此操作仅允许工作空间主人操作。' });
    return false;
  }
  return true;
}

function requireSyncAgent(
  req: FastifyRequest,
  reply: FastifyReply,
  scope: 'read' | 'write',
  action: string,
): AuthenticatedAgentToken | null {
  const token = req.agentToken;
  if (!token) {
    reply.code(401).send({
      error: 'agent_token_required',
      message: '请携带有效的 Authorization: Bearer shn_... 令牌访问同步接口。',
    });
    return null;
  }
  if (!hasAgentScope(token, scope)) {
    recordAgentAudit({
      token,
      transport: 'rest_api',
      action,
      scopeRequired: scope,
      status: 'denied',
      summary: `同步请求缺少 ${scope} 权限`,
    });
    reply.code(403).send({
      error: 'insufficient_scope',
      message: `同步操作需要 "${scope}" 权限。`,
    });
    return null;
  }
  return token;
}

const syncPatchBody = z.strictObject({
  enabled: z.boolean().optional(),
  serverUrl: z.string().trim().max(500).nullable().optional(),
  token: z.string().trim().max(300).nullable().optional(),
  clearToken: z.boolean().optional(),
  allowLocal: z.boolean().optional(),
  deviceName: z.string().trim().min(1).max(60).optional(),
  autoSyncIntervalSec: z.number().int().min(10).max(3600).optional(),
  resetCursors: z.boolean().optional(),
});

const pushBodySchema = z.object({
  deviceId: z.string().trim().max(80).optional(),
  deviceName: z.string().trim().max(80).optional(),
  changes: z.array(
    z.object({
      entityType: z.enum(SYNC_ENTITY_TYPES),
      entityId: z.string().trim().min(1).max(240),
      op: z.enum(['upsert', 'delete']),
      baseRevision: z.number().int().nullable().optional(),
      revision: z.number().int().optional(),
      updatedAt: z.number().optional(),
      data: z.record(z.string(), z.unknown()).nullable().optional(),
    }),
  ).max(500),
});

export function registerSyncRoutes(app: FastifyInstance): void {
  /* ---------------- 1. 云端 Sync Server 端点（Bearer Token） ---------------- */

  app.get('/api/agent/v1/sync/status', async (req, reply) => {
    const token = requireSyncAgent(req, reply, 'read', 'sync_status');
    if (!token) return;
    return getSyncServerStatus();
  });

  app.get('/api/agent/v1/sync/pull', async (req, reply) => {
    const token = requireSyncAgent(req, reply, 'read', 'sync_pull');
    if (!token) return;
    const q = (req.query ?? {}) as { cursor?: string; limit?: string };
    const cursor = q.cursor ? Number.parseInt(q.cursor, 10) : 0;
    const limit = q.limit ? Number.parseInt(q.limit, 10) : 200;
    const result = pullSyncChanges(cursor, limit);
    recordAgentAudit({
      token,
      transport: 'rest_api',
      action: 'sync_pull',
      scopeRequired: 'read',
      status: 'ok',
      summary: `增量拉取 cursor=${cursor} → ${result.nextCursor}（${result.changes.length} 条）`,
    });
    return result;
  });

  app.post('/api/agent/v1/sync/push', async (req, reply) => {
    const token = requireSyncAgent(req, reply, 'write', 'sync_push');
    if (!token) return;
    try {
      const parsed = pushBodySchema.parse(req.body ?? {});
      const result = applyClientPush(parsed.changes as IncomingPushChange[]);
      recordAgentAudit({
        token,
        transport: 'rest_api',
        action: 'sync_push',
        scopeRequired: 'write',
        status: 'ok',
        summary: `推送同步：写入 ${result.applied} / 跳过 ${result.skipped} / 冲突 ${result.conflicts.length}`,
      });
      return result;
    } catch (err) {
      if (err instanceof z.ZodError) {
        return reply.code(400).send({ error: 'invalid_sync_payload', message: err.issues[0]?.message ?? '同步载荷不合法' });
      }
      return reply.code(500).send({ error: 'sync_push_failed', message: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/agent/v1/sync/events', async (req, reply) => {
    const token = requireSyncAgent(req, reply, 'read', 'sync_events');
    if (!token) return;
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const send = (event: string, data: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    send('ready', { latestSeq: getLocalLatestSeq(), tokenName: token.name });
    const unsub = subscribeSyncEvents((latestSeq) => {
      send('change', { latestSeq, at: Date.now() });
    });
    const heartbeat = setInterval(() => {
      send('ping', { at: Date.now() });
    }, 25_000);
    heartbeat.unref?.();
    res.on('close', () => {
      clearInterval(heartbeat);
      unsub();
    });
    return;
  });

  /* ---------------- 2. 人类主人同步设置管理端 ---------------- */

  app.get('/api/settings/sync', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    return getSyncRemoteConfigView();
  });

  app.patch('/api/settings/sync', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    try {
      const parsed = syncPatchBody.parse(req.body ?? {});
      return updateSyncRemoteConfig(parsed);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return reply.code(400).send({ error: 'invalid_sync_config', message: err.issues[0]?.message ?? '同步配置不合法' });
      }
      return reply.code(400).send({ error: 'invalid_sync_config', message: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/settings/sync/test', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    const controller = new AbortController();
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort();
    });
    return testSyncRemoteConnection(controller.signal);
  });

  app.post('/api/settings/sync/now', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    const controller = new AbortController();
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort();
    });
    const summary = await runSyncNow(controller.signal);
    return {
      summary,
      status: getSyncRemoteConfigView(),
    };
  });

  app.post('/api/settings/sync/conflicts/:id/resolve', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    const { id } = req.params as { id: string };
    const ok = resolveSyncConflict(id);
    if (!ok) return reply.code(404).send({ error: 'conflict_not_found', message: '未找到冲突记录。' });
    return { ok: true, status: getSyncRemoteConfigView() };
  });
}
