/**
 * 拾念 SHINIAN · 多端增量同步协议路由与管理端设置路由（SYNC-ENGINE-001）
 *
 * 1. 云端同步协议端点（走独立 Agent Bearer 鉴权 `/api/agent/v1/sync/*`）：
 *    - `GET  /api/agent/v1/sync/status`（需 sync 和 read）
 *    - `GET  /api/agent/v1/sync/pull`（需 sync 和 read）
 *    - `POST /api/agent/v1/sync/push`（需 sync 和 write）
 *    - `GET  /api/agent/v1/sync/events`（需 sync 和 read，SSE 实时变更通知）
 * 2. 人类主人同步配置管理端（需主会话登录态 / 桌面令牌 `/api/settings/sync*`）：
 *    - `GET  /api/settings/sync`
 *    - `PATCH /api/settings/sync`
 *    - `POST /api/settings/sync/test`
 *    - `POST /api/settings/sync/now`
 *    - `POST /api/settings/sync/conflicts/:id/resolve`
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { SYNC_SCOPE, hasAgentScope, recordAgentAudit, type AuthenticatedAgentToken } from './agentTokenService';
import {
  SYNC_ENTITY_TYPES,
  applyClientPush,
  executeSyncQuarantineAction,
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

/**
 * 同步端点鉴权（ARCH-001B B3）。
 *
 * 旧实现要求 `read` / `write`——也就是说**任何普通写作 Agent 令牌都能当同步设备用**，
 * 于是一个「帮用户记笔记的 Agent」天然获得了「整库复制到另一台机器」的能力。
 *
 * 现在同步只认 `sync` 能力（设备复制专用），且拒绝时给出可执行的重新配对指引。
 */
function requireSyncAgent(
  req: FastifyRequest,
  reply: FastifyReply,
  action: string,
  contentScope?: 'read' | 'write',
): AuthenticatedAgentToken | null {
  const token = req.agentToken;
  if (!token) {
    reply.code(401).send({
      error: 'agent_token_required',
      message: '请携带有效的 Authorization: Bearer shn_... 令牌访问同步接口。',
    });
    return null;
  }
  if (!hasAgentScope(token, SYNC_SCOPE)) {
    recordAgentAudit({
      token,
      transport: 'rest_api',
      action,
      scopeRequired: SYNC_SCOPE,
      status: 'denied',
      summary: '同步请求被拒绝：该令牌未获得设备复制能力（sync）',
    });
    reply.code(403).send({
      error: 'sync_scope_required',
      message:
        '该令牌没有「设备复制（sync）」能力，无法参与多端同步。'
        + '同步与 Agent 的读写权限是两件事：请到「设置 → 联网与 Agent 接入」'
        + '对该令牌执行「配对为同步设备」，或新建一个专用同步令牌。'
        + '（既有令牌不会被自动升级，需要你显式确认。）',
    });
    return null;
  }
  // 方向由内容能力决定：拉取需要 read，推送需要 write。
  // 「设备能力」与「内容能力」是两个正交维度，缺一不可——
  // 这样只读设备令牌可以拉取但永远推不上去，普通写作 Agent 也永远进不了同步通道。
  if (contentScope && !hasAgentScope(token, contentScope)) {
    recordAgentAudit({
      token,
      transport: 'rest_api',
      action,
      scopeRequired: contentScope,
      status: 'denied',
      summary: `同步请求缺少 ${contentScope} 内容能力（设备能力已具备）`,
    });
    reply.code(403).send({
      error: 'insufficient_scope',
      message: `同步${contentScope === 'write' ? '推送' : '拉取'}还需要 "${contentScope}" 内容能力；`
        + `当前令牌已具备设备复制能力，但缺少 ${contentScope}。`,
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

const quarantineActionBody = z.strictObject({
  action: z.enum([
    'preserve_copy',
    'apply_via_two_step',
    'adopt_remote',
    'keep_local_preserve_remote',
    'revalidate_retry',
  ]),
  expectedLocalRevision: z.number().int().nullable().optional(),
  expectedRemoteRevision: z.number().int().nullable().optional(),
  expectedLocalHash: z.string().max(128).nullable().optional(),
  expectedRemoteHash: z.string().max(128).nullable().optional(),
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
      baseHash: z.string().max(128).nullable().optional(),
      revision: z.number().int().optional(),
      updatedAt: z.number().optional(),
      data: z.record(z.string(), z.unknown()).nullable().optional(),
    }),
  ).max(500),
});

export function registerSyncRoutes(app: FastifyInstance): void {
  /* ---------------- 1. 云端 Sync Server 端点（Bearer Token） ---------------- */

  app.get('/api/agent/v1/sync/status', async (req, reply) => {
    const token = requireSyncAgent(req, reply, 'sync_status', 'read');
    if (!token) return;
    return getSyncServerStatus();
  });

  app.get('/api/agent/v1/sync/pull', async (req, reply) => {
    const token = requireSyncAgent(req, reply, 'sync_pull', 'read');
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
    const token = requireSyncAgent(req, reply, 'sync_push', 'write');
    if (!token) return;
    try {
      const parsed = pushBodySchema.parse(req.body ?? {});

      // B3-5：**批次前置校验**。任何一条变更不在同步白名单内，整批拒绝，
      // 绝不「先写进去一半再报错」——那会留下部分未授权写入。
      const rejected = (parsed.changes as IncomingPushChange[])
        .filter((change) => !(SYNC_ENTITY_TYPES as readonly string[]).includes(change.entityType));
      if (rejected.length > 0) {
        recordAgentAudit({
          token,
          transport: 'rest_api',
          action: 'sync_push',
          scopeRequired: SYNC_SCOPE,
          status: 'denied',
          summary: `批次被整批拒绝：${rejected.length} 条变更的实体类型不在同步白名单内`,
        });
        return reply.code(400).send({
          error: 'sync_entity_not_allowed',
          message: `批次包含不可同步的实体类型（${[...new Set(rejected.map((c) => c.entityType))].join(', ')}），`
            + '已整批拒绝，未写入任何数据。',
          rejectedCount: rejected.length,
        });
      }

      const result = applyClientPush(parsed.changes as IncomingPushChange[]);
      recordAgentAudit({
        token,
        transport: 'rest_api',
        action: 'sync_push',
        scopeRequired: SYNC_SCOPE,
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
    const token = requireSyncAgent(req, reply, 'sync_events', 'read');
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

  app.post('/api/settings/sync/quarantine/:id/action', async (req, reply) => {
    if (!requireHumanOwner(req, reply)) return;
    const { id } = req.params as { id: string };
    const controller = new AbortController();
    reply.raw.once('close', () => {
      if (!reply.raw.writableEnded) controller.abort();
    });
    try {
      const parsed = quarantineActionBody.parse(req.body ?? {});
      const result = await executeSyncQuarantineAction(id, parsed, controller.signal);
      return reply.code(result.statusCode).send(result);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return reply.code(400).send({
          ok: false,
          code: 'invalid_quarantine_action',
          message: err.issues[0]?.message ?? '隔离处置参数不合法',
          status: getSyncRemoteConfigView(),
        });
      }
      return reply.code(500).send({
        ok: false,
        code: 'quarantine_action_failed',
        message: err instanceof Error ? err.message : String(err),
        status: getSyncRemoteConfigView(),
      });
    }
  });
}
