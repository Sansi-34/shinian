import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { STATUS_CODES } from 'node:http';
import { fileURLToPath } from 'node:url';
import { and, desc, eq, sql } from 'drizzle-orm';
import {
  DATA_PATHS,
  backupDir,
  closeAllDatabases,
  controlMigrationsDir,
  controlPath,
  db,
  defaultTenant,
  enterTenant,
  getKeyProvider,
  initDatabase,
  resourceDir,
  runWithTenant,
  setKeyProvider,
  sqlite,
  tenantMigrationsDir,
  tenantPath,
  type DatabaseCloseReport,
} from '../db/db';
import {
  DEFAULT_BUSY_TIMEOUT_MS,
  resolveOfflineOnly,
  validateRuntimeConfig,
  type RuntimeConfig,
} from '../core/runtimeConfig';
import {
  getRuntimeInstanceId,
  isCoreAutostartSuppressed,
  isLoopbackHostname,
  setCoreInstanceId,
  setOfflineOnly,
  setRuntimeMode,
} from '../core/runtimeState';
import { recordRoute } from './apiCatalog';
import { MAX_CAPTURE_CHARS } from './aiSettings';
import { practiceView } from './practiceService';
import { registerWorkspaceRoutes } from './workspaceRoutes';
import { registerExperienceDraftRoutes } from './experienceDraftService';
import { getWorkspaceExportRows } from './workspaceExport';
import {
  generateMarkdownVaultExport,
  MarkdownVaultExportError,
} from './markdownVaultExport';
import {
  FTS_ENTITY_TYPES,
  getFtsIndexStats,
  rebuildFtsIndex,
  runFullTextSearch,
  type FtsEntityType,
} from './ftsSearchService';
import { cancelAllTurns, recoverInterruptedTurns } from './conversationService';
import { syncNetworkGrantsFromSettings } from './workspaceSettings';
import {
  authenticateAgentToken,
  extractBearerToken,
  type AuthenticatedAgentToken,
} from './agentTokenService';
import { registerMcpServerRoutes } from './mcpServerRoutes';
import { registerSyncRoutes } from './syncRoutes';
import { startSyncScheduler, stopSyncScheduler } from './syncEngineService';

// 尝试文本上限：此前服务端完全没有校验，直连 API 可以写任意长度（实测 2 万字返回 200）
const ATTEMPT_STEP_MAX = 500;
const ATTEMPT_RESULT_MAX = 4000;

// 枚举白名单：此前 state/outcome 接受任意字符串并原样落库（实测存进 "zzz_bad"）
// TASK-005：新增 interrupted（实践中断，与 cancelled「不再继续」区分）。
// 既有四态含义不变：todo 未开始 / in_progress 进行中 / done 用户确认结束 / cancelled 放弃。
const ATTEMPT_STATES = ['todo', 'in_progress', 'done', 'interrupted', 'cancelled'] as const;
const ATTEMPT_OUTCOMES = ['success', 'failure', 'partial', 'undetermined'] as const;

type ValidationError = { error: string; message: string; field: string };

/** 字符串字段类型校验：undefined 视为未提供，null 按调用方 allowNull 决定 */
function expectString(
  value: unknown,
  field: string,
  label: string,
  allowNull = false
): ValidationError | null {
  if (value === undefined) return null;
  if (value === null) {
    return allowNull ? null : { error: `invalid_${field}`, message: `${label}不能为空。`, field };
  }
  if (typeof value !== 'string') {
    return { error: `invalid_${field}`, message: `${label}必须是文本。`, field };
  }
  return null;
}

/** 数字字段类型校验（拒绝 NaN / Infinity / 非数字类型） */
function expectNumber(value: unknown, field: string, label: string): ValidationError | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { error: `invalid_${field}`, message: `${label}必须是数字。`, field };
  }
  return null;
}

/** 枚举字段校验 */
function expectEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  field: string,
  label: string
): ValidationError | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    return {
      error: `invalid_${field}`,
      message: `${label}只能是 ${allowed.join(' / ')}。`,
      field,
    };
  }
  return null;
}
import {
  captures,
  attempts,
  attemptReferences,
  mutationReceipts,
} from '../db/schema';
import {
  getCaptureGenerationCounts,
  markInterruptedGenerations,
  registerAiRoutes,
} from './aiRoutes';
import { registerActivityRoutes } from './activity';
import { invalidateGenerationContextsForDeletedAttempts } from './aiExperience';
import {
  getReviewExportRows,
  invalidateStageReviewSourcesForDeletedAttempts,
  invalidateStageReviewSourcesForDeletedCapture,
  markInterruptedReviews,
} from './reviewData';
import { registerReviewRoutes } from './reviewRoutes';
import { registerReviewAiRoutes } from './reviewAi';
import {
  ScheduleHttpError,
  cancelFutureActiveSchedules,
  countSchedulesForAttempt,
  countSchedulesForAttemptIds,
  deleteSchedulesForAttempt,
  deleteSchedulesForAttemptIds,
  getFutureActiveSchedules,
  type ScheduleBlock,
} from './scheduleService';
import { registerScheduleRoutes } from './scheduleRoutes';
import { registerNextActionRoutes } from './nextActionRoutes';
import { registerResearchRoutes } from './researchRoutes';
import { registerToolRoutes } from './toolRoutes';
import { registerGraphRoutes } from './graphRoutes';
import { registerLinkRoutes } from './linkRoutes';
import { getCaptureResearchCount, getResearchExportRows } from './researchService';
import {
  SESSION_COOKIE,
  assertTenantIsolationReady,
  createSession,
  ensureDesktopLocalAccount,
  getActiveAccount,
  getWorkspaceOwner,
  matchesDesktopToken,
  matchesOwnerPassword,
  provisionWorkspaceOwner,
  validPassword,
  isAllowedHost,
  isAllowedOrigin,
  resolveSession,
  revokeSession,
} from './auth';
import { markInterruptedAskQueries, registerAskRoutes } from './askAi';
import {
  invalidateAskSourcesForDeletedAttempts,
  invalidateAskSourcesForDeletedCapture,
} from './askData';
import { registerExperienceRoutes } from './experienceRoutes';
import { registerTopicRoutes } from './topicRoutes';
import { registerTopicExportRoutes } from './topicExportRoutes';
import { cleanupTopicsForDeletedCapture, clearTopicNextForAttempt } from './topicService';
import {
  buildExperiencePublic,
  clearExperienceAttemptContexts,
  experienceAttemptContext,
  experienceImpactsForAttemptIds,
  experienceImpactsForCapture,
  getExperienceExportRows,
  invalidateExperienceSourcesForDeletedAttempts,
  invalidateExperienceSourcesForDeletedCapture,
} from './experienceService';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

declare module 'fastify' {
  interface FastifyRequest {
    session: { accountId: string | null };
    agentToken?: AuthenticatedAgentToken | null;
  }
}

// ---------- DESKTOP-001A：Core 装配（createApp）----------

/**
 * 桌面模式自动绑定的本地默认单用户 ID（进程内缓存）。
 * 桌面模式没有多用户切换语义（SHELL 负责单实例锁 + Vault 排他锁），
 * 缓存可避免每个请求都查一次 accounts 表。
 */
let cachedDesktopAccountId: string | null = null;

/**
 * 桌面模式 Host 校验：只接受回环主机名（127.0.0.0/8、::1、localhost）。
 * 伪造 `Host` → 403。使用者：buildServer 的 desktop onRequest 分支。状态：UNVERIFIED。
 */
function desktopHostAllowed(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  try {
    return isLoopbackHostname(new URL(`http://${hostHeader}`).hostname);
  } catch {
    return false;
  }
}

/**
 * 桌面模式 Origin 校验：缺省（同源导航通常不带 Origin）放行；一旦携带则必须是
 * 回环地址且与本次 `Host` 完全同源（http 协议、host:port 一致），否则 403。
 * 状态：UNVERIFIED。
 */
function desktopOriginAllowed(origin: string | undefined, hostHeader: string | undefined): boolean {
  if (!origin) return true;
  if (!hostHeader) return false;
  try {
    const originUrl = new URL(origin);
    if (originUrl.protocol !== 'http:') return false;
    if (!isLoopbackHostname(originUrl.hostname)) return false;
    return originUrl.host === new URL(`http://${hostHeader}`).host;
  } catch {
    return false;
  }
}

/**
 * 构建（但**不监听**）一个 Core 实例。
 *
 * DESKTOP-001A 说明：本函数体就是原 `src/server/index.ts` 的模块级代码，**逐行原样**
 * 收进函数作用域，只做了三处最小参数化：
 *   1. `Fastify()` 选项新增 `bodyLimit`（契约 §3.3.3）；
 *   2. `onRequest` 前面插入 `runtimeMode === 'desktop'` 的独立鉴权分支（Web 分支一行未改）；
 *   3. 静态站点目录改由 `config.clientDir` 注入（null = 不注册静态路由）。
 * 刻意不重新缩进函数体，以保证 diff 可逐行复核、路由注册顺序零变化。
 */
async function buildServer(config: RuntimeConfig): Promise<FastifyInstance> {
// 账号初始化：Web 模式沿用环境变量（SHINIAN_OWNER_USERNAME / PASSWORD / RESET）；
// 桌面模式不读、也不要求任何环境变量密码（改由 ensureDesktopLocalAccount 自动建单用户）。
if (config.runtimeMode === 'web') {
  provisionWorkspaceOwner();
}
// 租户隔离（P2）落地前，禁止多账号共用同一个业务库。
assertTenantIsolationReady();

const fastify = Fastify({
  logController: new Fastify.LogController({ disableRequestLogging: true }),
  // DESKTOP-001A：bodyLimit 由 Fastify 默认 1 MiB 提升到 16 MiB。
  // 原因：10 MiB PDF 的 Base64 约 13.3 MiB，默认 1 MiB 会让资料导入直接 413；
  // 桌面端后续优先走流式导入，但 Web 兼容路径仍需一次性容纳该请求体。
  bodyLimit: 16 * 1024 * 1024,
  logger: {
    level: 'info',
    // 普通日志不记录请求体（用户正文）
    redact: {
      paths: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
      censor: '[REDACTED]',
    },
  },
});

// 启动期维护任务不在请求上下文内，显式绑定到默认租户库。
const interruptedCount = runWithTenant(defaultTenant, () => markInterruptedGenerations());
if (interruptedCount > 0) {
  fastify.log.info({ interruptedCount }, '已将重启前未完成的 AI 生成标记为 interrupted');
}

const interruptedReviews = runWithTenant(defaultTenant, () => markInterruptedReviews());
if (interruptedReviews > 0) {
  fastify.log.info({ interruptedReviews }, '已将重启前未完成的阶段回顾标记为 interrupted');
}

const interruptedAskQueries = runWithTenant(defaultTenant, () => markInterruptedAskQueries());
if (interruptedAskQueries > 0) {
  fastify.log.info({ interruptedAskQueries }, '已将重启前未完成的问我的记录标记为 interrupted');
}

await fastify.register(cookie);

// 收录每一条真实注册的路由，供 /api/openapi.json 生成完整契约。
// 必须在任何路由注册之前挂上。
fastify.addHook('onRoute', (route) => {
  recordRoute(route.method, route.url);
});

// ---------- DESKTOP-006 §6：统一错误语义（全局唯一出口） ----------
// 静态缺口（证据见 output/desktop-006）：
//  1. 全仓原本**没有** `setErrorHandler`（src/**、desktop/** 各 0 处）。因此凡未被
//     `route()`（workspaceApi.ts:55，仅 workspaceRoutes 使用）或各模块自带
//     `sendError()`（experienceRoutes.ts:22 / topicRoutes.ts:40 / topicExportRoutes.ts:14）
//     兜住的异常，都会落到 Fastify 默认处理器，返回
//     `{ statusCode, error: 'Internal Server Error', message }`：
//     既与全仓统一的 `{ error: 'code' }` 形状不一致（服务端 177 处均为后者），
//     又把内部异常原文（例如 experienceService.ts:1024 的 `experience insert failed`）
//     原样回传给客户端。
//  2. `SQLITE_BUSY` 在全仓只出现于注释（src/db/db.ts:80），没有任何代码把
//     「busy_timeout 已用尽」翻译成可重试语义；`ENOSPC` / `SQLITE_FULL` 全仓 0 处，
//     磁盘写满时只能得到 500 internal_error。
// 本处理器只做「归类 + 脱敏 + 记录」，不改动任何业务判定：
//  - 4xx：**完全保留** Fastify 原语义（状态码 + 标准短语 + message），零回归；
//  - SQLITE_BUSY/LOCKED/BUSY_SNAPSHOT → 503 `db_busy`（明确可重试，不谎报成功）；
//  - SQLITE_FULL/ENOSPC → 507 `disk_full`；EACCES/EPERM/SQLITE_READONLY → 403 `permission_denied`；
//  - 其余 5xx → 500 `internal_error`（原始 message 只进日志，不出站）。
fastify.setErrorHandler((error, request, reply) => {
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  const status = typeof statusCode === 'number' ? statusCode : 500;
  const rawCode = typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : '';
  const message = error instanceof Error ? error.message : String(error);

  if (status >= 400 && status < 500) {
    // 4xx 保持 Fastify 默认行为：不新增语义、不改写、不吞掉。
    return reply.code(status).send({
      statusCode: status,
      error: STATUS_CODES[status] ?? 'Client Error',
      message,
    });
  }

  request.log.error({ err: error, route: request.routeOptions?.url ?? request.url }, 'request failed');

  if (rawCode === 'SQLITE_BUSY' || rawCode === 'SQLITE_LOCKED' || rawCode === 'SQLITE_BUSY_SNAPSHOT') {
    return reply.code(503).send({ error: 'db_busy', retryable: true });
  }
  if (rawCode === 'SQLITE_FULL' || rawCode === 'ENOSPC' || /database or disk is full|no space left on device/i.test(message)) {
    return reply.code(507).send({ error: 'disk_full' });
  }
  if (rawCode === 'EACCES' || rawCode === 'EPERM' || rawCode === 'SQLITE_READONLY' || rawCode === 'SQLITE_CANTOPEN') {
    return reply.code(403).send({ error: 'permission_denied' });
  }
  return reply.code(500).send({ error: 'internal_error' });
});

// 会话与 Host 校验：Cookie 只携带服务端签发的随机会话 ID。
// Host 校验覆盖读写请求；写请求额外拒绝跨站 Origin。
fastify.addHook('onRequest', async (request, reply) => {
  request.session = { accountId: null };
  request.agentToken = null;
  const pathname = request.url.split('?', 1)[0];
  const isAgentEndpoint =
    pathname === '/mcp'
    || pathname === '/api/agent/v1'
    || pathname.startsWith('/api/agent/v1/');
  const isAgentOpenApi = pathname === '/api/agent/v1/openapi.json' && request.method === 'GET';

  // ---- DESKTOP-001A：桌面模式鉴权分支（Web 模式完全不进入此分支）----
  // 桌面模式下没有 Cookie 登录：每次请求必须带专属 `X-Shinian-Desktop-Token`，
  // 通过后自动绑定本地默认单用户；不依赖任何环境变量密码。
  // AGENT-MCP-001：外部 Personal Agent 访问 `/mcp` 与 `/api/agent/v1/*` 走独立 Bearer Token 鉴权，
  // 仍受本机回环 Host 保护且绝不可借用桌面主会话绕过 Token 校验。
  if (config.runtimeMode === 'desktop') {
    // 1) Host 必须是回环同源（伪造 Host → 403）
    if (!desktopHostAllowed(request.headers.host)) {
      return reply.code(403).send({ error: 'host rejected' });
    }
    if (isAgentEndpoint) {
      reply.header('Cache-Control', 'no-store');
      if (isAgentOpenApi) return;
      const bearer = extractBearerToken(request.headers.authorization);
      if (!bearer) {
        return reply.code(401).send({
          error: 'agent_token_required',
          message: '请携带有效的 Authorization: Bearer shn_... 令牌访问拾念 Agent / MCP 接口。',
        });
      }
      enterTenant(defaultTenant);
      const agentToken = authenticateAgentToken(bearer);
      if (!agentToken) {
        return reply.code(401).send({
          error: 'invalid_agent_token',
          message: 'Agent Token 无效、已禁用或已吊销。',
        });
      }
      if (!cachedDesktopAccountId) {
        cachedDesktopAccountId = ensureDesktopLocalAccount().id;
      }
      request.agentToken = agentToken;
      request.session.accountId = cachedDesktopAccountId;
      return;
    }
    if (!desktopOriginAllowed(request.headers.origin, request.headers.host)) {
      return reply.code(403).send({ error: 'origin rejected' });
    }
    // 2) 恒定时间校验桌面令牌（缺失 / 不匹配 → 401）
    const rawToken = request.headers['x-shinian-desktop-token'];
    const receivedToken = Array.isArray(rawToken) ? rawToken[0] : rawToken;
    if (!matchesDesktopToken(config.desktopToken ?? '', receivedToken)) {
      return reply.code(401).send({ error: 'desktop_token_required' });
    }
    // 3) 自动初始化并绑定本地默认单用户
    if (!cachedDesktopAccountId) {
      cachedDesktopAccountId = ensureDesktopLocalAccount().id;
    }
    request.session.accountId = cachedDesktopAccountId;
    enterTenant(defaultTenant);
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      reply.header('Cache-Control', 'no-store');
    }
    return;
  }

  const host = request.headers.host;
  if (!isAllowedHost(host)) {
    return reply.code(403).send({ error: 'host rejected' });
  }

  // AGENT-MCP-001：Web / Docker 服务器模式的独立 Agent Bearer 通道（无 Cookie，豁免浏览器 Origin/CSRF 拦截）
  if (isAgentEndpoint) {
    reply.header('Cache-Control', 'no-store');
    if (isAgentOpenApi) return;
    const bearer = extractBearerToken(request.headers.authorization);
    if (!bearer) {
      return reply.code(401).send({
        error: 'agent_token_required',
        message: '请携带有效的 Authorization: Bearer shn_... 令牌访问拾念 Agent / MCP 接口。',
      });
    }
    enterTenant(defaultTenant);
    const agentToken = authenticateAgentToken(bearer);
    if (!agentToken) {
      return reply.code(401).send({
        error: 'invalid_agent_token',
        message: 'Agent Token 无效、已禁用或已吊销。',
      });
    }
    request.agentToken = agentToken;
    request.session.accountId = getWorkspaceOwner()?.id ?? null;
    return;
  }

  if (
    request.method !== 'GET' &&
    request.method !== 'HEAD' &&
    request.method !== 'OPTIONS' &&
    !isAllowedOrigin(request.headers.origin, host, request.protocol, String(request.headers['sec-fetch-site'] ?? ''))
  ) {
    return reply.code(403).send({ error: 'origin rejected' });
  }
  const token = request.cookies?.[SESSION_COOKIE];
  request.session.accountId = resolveSession(token);
  // 已认证请求绑定到租户库；P1 只有一个租户库，P2 起按账号解析。
  if (request.session.accountId) enterTenant(defaultTenant);
  if (pathname === '/api' || pathname.startsWith('/api/')) {
    reply.header('Cache-Control', 'no-store');
    if (pathname !== '/api/session/create' && !request.session.accountId) {
      return reply.code(401).send({ error: 'unauthenticated' });
    }
  }
});

function requireAuth(req: any, reply: any, done: any) {
  if (!req.session?.accountId) {
    return reply.code(401).send({ error: 'unauthenticated' });
  }
  done();
}

const now = () => Date.now();

function setSessionCookie(reply: any, token: string, expiresAt: number, secure: boolean) {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    secure,
    sameSite: 'lax',
    expires: new Date(expiresAt),
  });
}

// ---------- 测试实例身份探测（仅隔离测试模式启用，绝不进入业务库或暴露用户数据） ----------
function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  try {
    const hostname = new URL(`http://${hostHeader}`).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
  } catch {
    return false;
  }
}

const rawTestInstanceId = process.env.SHINIAN_TEST_INSTANCE_ID;
const hasValidTestInstanceId =
  typeof rawTestInstanceId === 'string' &&
  rawTestInstanceId.length >= 16 &&
  rawTestInstanceId === rawTestInstanceId.trim() &&
  !/[\x00-\x1f\x7f]/.test(rawTestInstanceId);

if (
  process.env.NODE_ENV === 'test' &&
  Boolean(process.env.SHINIAN_TEST_ROOT) &&
  DATA_PATHS.testRoot !== null &&
  hasValidTestInstanceId
) {
  const testInstanceId = rawTestInstanceId;
  const testRootSha256 = createHash('sha256').update(DATA_PATHS.testRoot, 'utf8').digest('hex');
  fastify.get('/__test/instance', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!isLoopbackHostHeader(request.headers.host)) {
      return reply.code(403).send({ error: 'loopback host required' });
    }
    const address = fastify.server.address();
    const boundPort = typeof address === 'object' && address !== null ? address.port : null;
    return {
      ok: true,
      service: 'shinian-test-server',
      instanceId: testInstanceId,
      pid: process.pid,
      testRootSha256,
      port: boundPort,
    };
  });
}

// ---------- 会话 ----------
const loginWindowMs = 60_000;
let loginWindowEndsAt = 0;
let failedLogins = 0;

fastify.post('/api/session/create', async (req, reply) => {
  const { username, password } = (req.body ?? {}) as { username?: unknown; password?: unknown };
  const owner = getWorkspaceOwner();
  if (!owner) {
    return reply.code(503).send({ error: 'workspace_setup_required', message: '请在服务端配置工作区管理员。' });
  }
  if (typeof username !== 'string' || !username.trim() || username.length > 120 || !validPassword(password)) {
    return reply.code(400).send({ error: 'invalid_credentials_input', message: '请输入用户名和至少 12 个字符的密码。' });
  }
  const t = Date.now();
  if (t >= loginWindowEndsAt) {
    loginWindowEndsAt = t + loginWindowMs;
    failedLogins = 0;
  }
  if (failedLogins >= 8) {
    return reply.header('Retry-After', Math.ceil((loginWindowEndsAt - t) / 1000))
      .code(429).send({ error: 'login_rate_limited', message: '登录尝试次数过多，请稍后再试。' });
  }
  if (!matchesOwnerPassword(owner, username.trim(), password)) {
    failedLogins += 1;
    return reply.code(401).send({ error: 'invalid_credentials', message: '用户名或密码不正确。' });
  }
  failedLogins = 0;
  revokeSession(req.cookies?.[SESSION_COOKIE]);
  const session = createSession(owner.id);
  setSessionCookie(reply, session.token, session.expiresAt,
    req.protocol === 'https' || process.env.SHINIAN_SECURE_COOKIE === '1');
  return { ok: true, accountId: owner.id, username: owner.username };
});

fastify.get('/api/session/check', async (req, reply) => {
  if (!req.session?.accountId) return reply.code(401).send({ error: 'unauthenticated' });
  // 账号在控制库，不经过租户库。
  const account = getActiveAccount(req.session.accountId);
  if (!account) return reply.code(401).send({ error: 'unauthenticated' });
  return { ok: true, accountId: account.id, username: account.username };
});

fastify.post('/api/session/destroy', async (req, reply) => {
  revokeSession(req.cookies?.[SESSION_COOKIE]);
  reply.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'lax',
    secure: req.protocol === 'https' || process.env.SHINIAN_SECURE_COOKIE === '1' });
  return { ok: true };
});

// ---------- 念头 ----------
// 默认只返回普通念头；经验是独立类型，走 /api/experiences，避免两类内容混在一起。
fastify.get('/api/captures', { preHandler: requireAuth }, async (req) => {
  const { archived, q, kind } = req.query as { archived?: string; q?: string; kind?: string };
  const wantArchived = archived === '1' || archived === 'true';
  const wantKind = kind === 'all' ? null : kind === 'experience' ? 'experience' : 'thought';
  const conditions = [
    wantArchived ? sql`${captures.archivedAt} IS NOT NULL` : sql`${captures.archivedAt} IS NULL`,
    wantKind ? sql`${captures.kind} = ${wantKind}` : null,
    q ? sql`${captures.rawText} LIKE ${'%' + q + '%'}` : null,
  ].filter((item): item is NonNullable<typeof item> => item !== null);
  const rows = await db
    .select()
    .from(captures)
    .where(conditions.length === 1 ? conditions[0] : and(...conditions))
    .orderBy(desc(captures.createdAt));
  return { captures: rows };
});

fastify.post('/api/captures', { preHandler: requireAuth }, async (req, reply) => {
  const { rawText } = (req.body ?? {}) as { rawText?: unknown };
  const typeError = expectString(rawText, 'raw_text', '念头正文');
  if (typeError) return reply.code(400).send(typeError);
  const text = (typeof rawText === 'string' ? rawText : '').trim();
  if (!text) return reply.code(400).send({ error: 'rawText required' });
  // 正文上限与前端 maxLength、AI 发送上限保持同一条规则（此前只在 AI 发送时校验）
  if (text.length > MAX_CAPTURE_CHARS) {
    return reply.code(400).send({
      error: 'raw_text_too_long',
      message: `念头原文不能超过 ${MAX_CAPTURE_CHARS} 个字符。`,
      field: 'rawText',
    });
  }
  const id = `cap-${now()}-${Math.random().toString(36).slice(2, 8)}`;
  const t = now();
  const [row] = await db
    .insert(captures)
    .values({ id, rawText: text, revision: 1, createdAt: t, updatedAt: t })
    .returning();
  return { capture: row };
});

fastify.get('/api/captures/:id', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const [row] = await db.select().from(captures).where(eq(captures.id, id)).limit(1);
  if (!row) return reply.code(404).send({ error: 'capture not found' });
  return { capture: row };
});

fastify.patch('/api/captures/:id', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const { rawText, revision } = (req.body ?? {}) as { rawText?: unknown; revision?: number };
  const typeError = expectString(rawText, 'raw_text', '念头正文');
  if (typeError) return reply.code(400).send(typeError);
  const [existing] = await db.select().from(captures).where(eq(captures.id, id)).limit(1);
  if (!existing) return reply.code(404).send({ error: 'capture not found' });

  if (revision === undefined) {
    return reply.code(428).send({ error: 'revision required' });
  }
  if (revision !== existing.revision) {
    return reply.code(409).send({
      error: 'version conflict',
      currentRevision: existing.revision,
      currentRawText: existing.rawText,
    });
  }
  const text = (typeof rawText === 'string' ? rawText : '').trim();
  if (!text) return reply.code(400).send({ error: 'rawText required' });
  if (text.length > MAX_CAPTURE_CHARS) {
    return reply.code(400).send({
      error: 'raw_text_too_long',
      message: `念头原文不能超过 ${MAX_CAPTURE_CHARS} 个字符。`,
      field: 'rawText',
    });
  }

  // 预检查只是给出更友好的错误；真正的并发保护靠下面 WHERE 里的 revision。
  // 先前这里只按 id 更新，两个请求同时通过预检查时会互相覆盖（后写胜出）。
  // 现在与 attempts 的更新保持一致：条件更新 + 命中行数判断。
  const [row] = await db
    .update(captures)
    .set({ rawText: text, revision: sql`${captures.revision} + 1`, updatedAt: now() })
    .where(and(eq(captures.id, id), eq(captures.revision, revision)))
    .returning();

  if (!row) {
    // 预检查后仍被别的请求抢先提交：重新读最新值，让客户端拿到当前版本再决定。
    const [raced] = await db.select().from(captures).where(eq(captures.id, id)).limit(1);
    if (!raced) return reply.code(404).send({ error: 'capture not found' });
    return reply.code(409).send({
      error: 'version conflict',
      currentRevision: raced.revision,
      currentRawText: raced.rawText,
    });
  }
  return { capture: row };
});

fastify.post('/api/captures/:id/archive', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const [row] = await db
    .update(captures)
    .set({ archivedAt: now(), updatedAt: now() })
    .where(eq(captures.id, id))
    .returning();
  if (!row) return reply.code(404).send({ error: 'capture not found' });
  return { capture: row };
});

fastify.post('/api/captures/:id/restore', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const [row] = await db
    .update(captures)
    .set({ archivedAt: null, updatedAt: now() })
    .where(eq(captures.id, id))
    .returning();
  if (!row) return reply.code(404).send({ error: 'capture not found' });
  return { capture: row };
});

// 永久删除预览：影响范围
fastify.get('/api/captures/:id/delete-preview', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const [cap] = await db.select().from(captures).where(eq(captures.id, id)).limit(1);
  if (!cap) return reply.code(404).send({ error: 'capture not found' });

  const attemptRows = await db.select().from(attempts).where(eq(attempts.captureId, id));
  const attemptIds = attemptRows.map((a) => a.id);
  let refsOut = 0;
  let refsIn = 0;
  if (attemptIds.length > 0) {
    const placeholders = attemptIds.map(() => '?').join(',');
    refsOut = (
      sqlite
        .prepare(
          `SELECT COUNT(*) AS c FROM attempt_references WHERE from_attempt_id IN (${placeholders})`
        )
        .get(...attemptIds) as any
    ).c;
    refsIn = (
      sqlite
        .prepare(
          `SELECT COUNT(*) AS c FROM attempt_references WHERE to_attempt_id IN (${placeholders})`
        )
        .get(...attemptIds) as any
    ).c;
  }
  return {
    captureId: id,
    attemptCount: attemptRows.length,
    referencesFromAttempts: refsOut,
    referencesToAttempts: refsIn,
    captureLinkCount: (
      sqlite
        .prepare(
          'SELECT COUNT(*) AS c FROM capture_links WHERE from_capture_id = ? OR to_capture_id = ?'
        )
        .get(id, id) as any
    ).c,
    generationCount: getCaptureGenerationCounts(id).total,
    scheduleCount: countSchedulesForAttemptIds(attemptIds).total,
    researchCount: getCaptureResearchCount(id).total,
    // 作为别人的依据被删除时，列出受影响的经验与正文处理规则。
    affectedExperiences: experienceImpactsForCapture(id, attemptIds),
    experience: cap.kind === 'experience' ? buildExperiencePublic(id) : null,
    // 删除经验不会删除它的来源；预览里列出会被保留的来源与后续尝试。
    experienceDeletePreview: undefined,
  };
});

// 永久删除：事务内删除关联引用 → 尝试 → 念头
fastify.delete('/api/captures/:id', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const [cap] = await db.select().from(captures).where(eq(captures.id, id)).limit(1);
  if (!cap) return reply.code(404).send({ error: 'capture not found' });

  const attemptRows = await db.select({ id: attempts.id }).from(attempts).where(eq(attempts.captureId, id));
  const attemptIds = attemptRows.map((a) => a.id);
  const researchCount = getCaptureResearchCount(id).total;

  let deletedReferences = 0;
  let deletedGenerations = 0;
  let deletedSchedules = 0;
  let deletedLinks = 0;
  let deletedTopicMembers = 0;
  let clearedTopicNext = 0;
  const tx = sqlite.transaction(() => {
    invalidateGenerationContextsForDeletedAttempts(attemptIds);
    invalidateStageReviewSourcesForDeletedAttempts(attemptIds);
    invalidateAskSourcesForDeletedAttempts(attemptIds);
    invalidateAskSourcesForDeletedCapture(id);
    // 经验依据：先清洗快照与派生正文，再删来源本身；删除经验不会反向删除来源。
    invalidateExperienceSourcesForDeletedAttempts(attemptIds);
    invalidateExperienceSourcesForDeletedCapture(id);
    if (cap.kind === 'experience') {
      clearExperienceAttemptContexts(id);
    }
    // 主题：删除成员关系、清空引用本 capture 下 attempt 的固定下一步；主题本身保留。
    const topicCleanup = cleanupTopicsForDeletedCapture(id);
    deletedTopicMembers = topicCleanup.deletedTopicMembers;
    clearedTopicNext = topicCleanup.clearedTopicNext;
    deletedLinks = sqlite
      .prepare(
        'DELETE FROM capture_links WHERE from_capture_id = ? OR to_capture_id = ?'
      )
      .run(id, id).changes;
    if (attemptIds.length > 0) {
      deletedSchedules = deleteSchedulesForAttemptIds(attemptIds);
      const placeholders = attemptIds.map(() => '?').join(',');
      const del = sqlite
        .prepare(
          `DELETE FROM attempt_references WHERE from_attempt_id IN (${placeholders}) OR to_attempt_id IN (${placeholders})`
        )
        .run(...attemptIds, ...attemptIds);
      deletedReferences = del.changes;
      sqlite.prepare(`DELETE FROM attempts WHERE capture_id = ?`).run(id);
    }
    deletedGenerations = sqlite
      .prepare(`DELETE FROM ai_generations WHERE capture_id = ?`)
      .run(id).changes;
    invalidateStageReviewSourcesForDeletedCapture(id);
    sqlite.prepare(`DELETE FROM captures WHERE id = ?`).run(id);
  });
  tx();

  return {
    ok: true,
    deletedCaptureId: id,
    deletedAttempts: attemptIds.length,
    deletedReferences,
    deletedGenerations,
    deletedSchedules,
    deletedLinks,
    deletedResearch: researchCount,
    deletedTopicMembers,
    clearedTopicNext,
  };
});

// ---------- 尝试 ----------
function fingerprint(payload: unknown): string {
  return JSON.stringify(payload);
}

function getReceipt(operationKey: string) {
  return sqlite
    .prepare('SELECT * FROM mutation_receipts WHERE operation_key = ?')
    .get(operationKey) as
    | { operation_key: string; target_type: string; request_fingerprint: string; response_json: string }
    | undefined;
}

fastify.post('/api/captures/:captureId/attempts', { preHandler: requireAuth }, async (req, reply) => {
  const { captureId } = req.params as { captureId: string };
  const body = (req.body ?? {}) as {
    step?: unknown;
    state?: unknown;
    resultText?: unknown;
    outcome?: unknown;
    sourceUrl?: unknown;
    operationId?: string;
  };
  {
    const errors = [
      expectString(body.step, 'step', '尝试步骤'),
      expectString(body.resultText, 'result_text', '结果', true),
      expectString(body.sourceUrl, 'source_url', '来源链接', true),
      expectEnum(body.state, ATTEMPT_STATES, 'state', '尝试状态'),
      expectEnum(body.outcome, ATTEMPT_OUTCOMES, 'outcome', '结果结论'),
    ].filter((item): item is ValidationError => item !== null);
    if (errors.length > 0) return reply.code(400).send(errors[0]);
  }
  const step = (typeof body.step === 'string' ? body.step : '').trim();
  if (!step) return reply.code(400).send({ error: 'step required' });
  const bodyState = typeof body.state === 'string' ? body.state : null;
  const bodyResultText = typeof body.resultText === 'string' ? body.resultText : null;
  const bodyOutcome = typeof body.outcome === 'string' ? body.outcome : null;
  const bodySourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl : null;
  if (step.length > ATTEMPT_STEP_MAX) {
    return reply.code(400).send({
      error: 'step_too_long',
      message: `尝试步骤不能超过 ${ATTEMPT_STEP_MAX} 个字符。`,
      field: 'step',
    });
  }
  if (!body.operationId) return reply.code(400).send({ error: 'operationId required' });

  const [cap] = await db.select().from(captures).where(eq(captures.id, captureId)).limit(1);
  if (!cap) return reply.code(404).send({ error: 'capture not found' });

  const fp = fingerprint({
    op: 'create-attempt',
    captureId,
    step,
    state: bodyState ?? 'todo',
    resultText: bodyResultText,
    outcome: bodyOutcome,
    sourceUrl: bodySourceUrl,
  });

  const existing = getReceipt(body.operationId);
  if (existing) {
    if (existing.request_fingerprint !== fp) {
      return reply.code(409).send({ error: 'operation key reused with different payload' });
    }
    return { attempt: JSON.parse(existing.response_json), replayed: true };
  }

  const id = `att-${now()}-${Math.random().toString(36).slice(2, 8)}`;
  const t = now();
  const observedAt = body.resultText ? t : null;

  const result = (() => {
    try {
      return sqlite.transaction(() => {
        const [row] = db
          .insert(attempts)
          .values({
            id,
            captureId,
            step,
            state: bodyState ?? 'todo',
            resultText: bodyResultText,
            outcome: bodyOutcome,
            sourceUrl: bodySourceUrl,
            observedAt,
            revision: 1,
            createdAt: t,
            updatedAt: t,
          })
          .returning()
          .all();
        db.insert(mutationReceipts)
          .values({
            operationKey: body.operationId!,
            targetType: 'attempt',
            requestFingerprint: fp,
            responseJson: JSON.stringify(row),
            createdAt: t,
          })
          .run();
        return row;
      })();
    } catch (err: any) {
      // 并发下另一请求已用同一操作 ID 完成：回放其响应
      const receipt = getReceipt(body.operationId!);
      if (receipt && receipt.request_fingerprint === fp) {
        return JSON.parse(receipt.response_json);
      }
      throw err;
    }
  })();

  return { attempt: result };
});

fastify.get('/api/captures/:captureId/attempts', { preHandler: requireAuth }, async (req) => {
  const { captureId } = req.params as { captureId: string };
  const rows = await db
    .select()
    .from(attempts)
    .where(eq(attempts.captureId, captureId))
    .orderBy(desc(attempts.createdAt));
  return { attempts: rows };
});

// 首页「继续已有尝试」：只读最近尝试，不改变状态、不自动排序用户优先级。
fastify.get('/api/attempts/recent', { preHandler: requireAuth }, async (req) => {
  const query = req.query as { limit?: string };
  const limit = Math.max(1, Math.min(10, Number.parseInt(query.limit ?? '6', 10) || 6));
  const rows = sqlite
    .prepare(
      `SELECT a.id, a.capture_id AS captureId, a.step, a.state,
              a.result_text AS resultText, a.outcome, a.observed_at AS observedAt,
              a.revision, a.created_at AS createdAt, a.updated_at AS updatedAt,
              coalesce(c.raw_text, '') AS captureText, c.archived_at AS captureArchivedAt
         FROM attempts a
         LEFT JOIN captures c ON c.id = a.capture_id
        WHERE c.archived_at IS NULL
        ORDER BY CASE a.state
                   WHEN 'in_progress' THEN 0
                   WHEN 'todo' THEN 1
                   ELSE 2
                 END,
                 a.updated_at DESC, a.created_at DESC
        LIMIT ?`
    )
    .all(limit) as Array<{
    id: string;
    captureId: string;
    step: string;
    state: string;
    resultText: string | null;
    outcome: string | null;
    observedAt: number | null;
    revision: number;
    createdAt: number;
    updatedAt: number;
    captureText: string;
    captureArchivedAt: number | null;
  }>;
  return {
    attempts: rows.map((row) => ({
      ...row,
      captureArchived: row.captureArchivedAt !== null,
    })),
  };
});

fastify.get('/api/attempts/:id', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const [row] = await db.select().from(attempts).where(eq(attempts.id, id)).limit(1);
  if (!row) return reply.code(404).send({ error: 'attempt not found' });
  const cap = row.captureId ? db.select().from(captures).where(eq(captures.id, row.captureId)).get() : null;
  return {
    attempt: practiceView(row),
    capture: cap ?? null,
    // 参考经验创建的尝试：保留采用时版本与正文快照；经验删除后仍可辨认采用了哪一版。
    experienceRef: experienceAttemptContext(id),
  };
});

type RawAttemptRow = {
  id: string;
  capture_id: string | null;
  step: string;
  state: string;
  result_text: string | null;
  outcome: string | null;
  source_url: string | null;
  observed_at: number | null;
  revision: number;
  created_at: number;
  updated_at: number;
  origin: string;
  action_description: string | null;
  estimated_minutes: number | null;
  source_review_id: string | null;
  source_experience_index: number | null;
  source_attempt_id: string | null;
  source_attempt_revision: number | null;
  topic_id: string | null;
  plan_id: string | null;
  plan_revision: number | null;
  plan_step_id: string | null;
  problems: string | null;
  open_questions: string | null;
  follow_up: string | null;
  evidence_json: string | null;
};

function attemptRowToApi(row: RawAttemptRow) {
  return {
    id: row.id,
    captureId: row.capture_id,
    step: row.step,
    state: row.state,
    resultText: row.result_text,
    outcome: row.outcome,
    sourceUrl: row.source_url,
    observedAt: row.observed_at,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    origin: row.origin,
    actionDescription: row.action_description,
    estimatedMinutes: row.estimated_minutes,
    sourceReviewId: row.source_review_id,
    sourceExperienceIndex: row.source_experience_index,
    sourceAttemptId: row.source_attempt_id,
    sourceAttemptRevision: row.source_attempt_revision,
    topicId: row.topic_id,
    planId: row.plan_id,
    planRevision: row.plan_revision,
    planStepId: row.plan_step_id,
    problems: row.problems,
    openQuestions: row.open_questions,
    followUp: row.follow_up,
    evidence: row.evidence_json ? JSON.parse(row.evidence_json) : [],
  };
}

// 更新尝试：revision CAS、状态保存与未来日程处理在同一事务中完成。
fastify.patch('/api/attempts/:id', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const body = (req.body ?? {}) as {
    state?: unknown;
    step?: unknown;
    resultText?: unknown;
    outcome?: unknown;
    sourceUrl?: unknown;
    observedAt?: unknown;
    revision?: number;
    futureScheduleAction?: string;
  };

  {
    const errors = [
      expectString(body.step, 'step', '尝试步骤'),
      expectString(body.resultText, 'result_text', '结果', true),
      expectString(body.sourceUrl, 'source_url', '来源链接', true),
      expectNumber(body.observedAt, 'observed_at', '发生时间'),
      expectEnum(body.state, ATTEMPT_STATES, 'state', '尝试状态'),
      expectEnum(body.outcome, ATTEMPT_OUTCOMES, 'outcome', '结果结论'),
    ].filter((item): item is ValidationError => item !== null);
    if (errors.length > 0) return reply.code(400).send(errors[0]);
  }

  if (body.revision === undefined) return reply.code(428).send({ error: 'revision required' });
  if (
    body.futureScheduleAction !== undefined &&
    body.futureScheduleAction !== null &&
    body.futureScheduleAction !== '' &&
    body.futureScheduleAction !== 'keep' &&
    body.futureScheduleAction !== 'cancel'
  ) {
    return reply.code(400).send({
      error: 'invalid_request',
      message: 'futureScheduleAction 只能是 keep 或 cancel。',
      field: 'futureScheduleAction',
    });
  }

  if (typeof body.step === 'string' && !body.step.trim()) return reply.code(400).send({ error: 'step required' });
  if (typeof body.step === 'string' && body.step.trim().length > ATTEMPT_STEP_MAX) {
    return reply.code(400).send({
      error: 'step_too_long',
      message: `尝试步骤不能超过 ${ATTEMPT_STEP_MAX} 个字符。`,
      field: 'step',
    });
  }
  if (typeof body.resultText === 'string' && body.resultText.trim().length > ATTEMPT_RESULT_MAX) {
    return reply.code(400).send({
      error: 'result_too_long',
      message: `结果不能超过 ${ATTEMPT_RESULT_MAX} 个字符。`,
      field: 'resultText',
    });
  }

  try {
    const outcome = sqlite.transaction(() => {
      const existing = sqlite
        .prepare('SELECT * FROM attempts WHERE id = ?')
        .get(id) as RawAttemptRow | undefined;
      if (!existing) {
        throw new ScheduleHttpError(404, { error: 'attempt not found' });
      }
      if (body.revision !== existing.revision) {
        throw new ScheduleHttpError(409, {
          error: 'version conflict',
          currentRevision: existing.revision,
          current: attemptRowToApi(existing),
        });
      }

      const nextState = body.state ?? existing.state;
      const becomesEnded =
        body.state !== undefined &&
        (nextState === 'done' || nextState === 'cancelled') &&
        nextState !== existing.state;

      let cancelledScheduleCount = 0;
      if (becomesEnded) {
        const futureSchedules: ScheduleBlock[] = getFutureActiveSchedules(id);
        if (futureSchedules.length > 0) {
          const action = body.futureScheduleAction;
          if (action !== 'keep' && action !== 'cancel') {
            throw new ScheduleHttpError(409, {
              error: 'future_schedules',
              message: '这个尝试还有未来安排',
              futureSchedules,
              currentRevision: existing.revision,
            });
          }
          if (action === 'cancel') {
            cancelledScheduleCount = cancelFutureActiveSchedules(id);
          }
        }
      }

      const hasResult = body.resultText !== undefined ? !!body.resultText : !!existing.result_text;
      const observedAt =
        body.observedAt !== undefined
          ? body.observedAt
          : hasResult
            ? existing.observed_at ?? now()
            : null;

      const t = now();
      const result = sqlite
        .prepare(
          `UPDATE attempts
              SET step = ?, state = ?, result_text = ?, outcome = ?, source_url = ?,
                  observed_at = ?, revision = revision + 1, updated_at = ?
            WHERE id = ? AND revision = ?`
        )
        .run(
          typeof body.step === 'string' ? body.step.trim() : existing.step,
          nextState,
          body.resultText !== undefined ? body.resultText : existing.result_text,
          body.outcome !== undefined ? body.outcome : existing.outcome,
          body.sourceUrl !== undefined ? body.sourceUrl : existing.source_url,
          observedAt,
          t,
          id,
          body.revision
        );
      if (result.changes !== 1) {
        const raced = sqlite
          .prepare('SELECT * FROM attempts WHERE id = ?')
          .get(id) as RawAttemptRow | undefined;
        throw new ScheduleHttpError(409, {
          error: 'version conflict',
          currentRevision: raced?.revision ?? null,
          current: raced ? attemptRowToApi(raced) : null,
        });
      }

      const updated = sqlite
        .prepare('SELECT * FROM attempts WHERE id = ?')
        .get(id) as RawAttemptRow;
      // 改到 cancelled：清空引用这次尝试的主题固定下一步（不影响原尝试记录）。
      const clearedTopicNext =
        nextState === 'cancelled' && existing.state !== 'cancelled'
          ? clearTopicNextForAttempt(id, 'attempt_cancelled')
          : 0;
      return { attempt: attemptRowToApi(updated), cancelledScheduleCount, clearedTopicNext };
    })();

    return outcome;
  } catch (error) {
    if (error instanceof ScheduleHttpError) {
      return reply.code(error.status).send(error.body);
    }
    req.log.error({ err: error, attemptId: id }, 'attempt patch failed');
    return reply.code(500).send({ error: 'internal_error', message: '更新尝试失败，请稍后重试。' });
  }
});

// 删除尝试预览：日程、引用影响范围
fastify.get('/api/attempts/:id/delete-preview', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const existing = sqlite.prepare('SELECT id FROM attempts WHERE id = ?').get(id);
  if (!existing) return reply.code(404).send({ error: 'attempt not found' });

  const scheduleCounts = countSchedulesForAttempt(id);
  const refsFrom = (
    sqlite
      .prepare('SELECT COUNT(*) AS c FROM attempt_references WHERE from_attempt_id = ?')
      .get(id) as { c: number }
  ).c;
  const refsTo = (
    sqlite
      .prepare('SELECT COUNT(*) AS c FROM attempt_references WHERE to_attempt_id = ?')
      .get(id) as { c: number }
  ).c;

  return {
    attemptId: id,
    scheduleCount: scheduleCounts.total,
    activeScheduleCount: scheduleCounts.active,
    referencesFromAttempts: refsFrom,
    referencesToAttempts: refsTo,
    // 这次结果被哪些经验当作依据；模型整理的正文会在删除时被清空。
    affectedExperiences: experienceImpactsForAttemptIds([id]),
  };
});

fastify.delete('/api/attempts/:id', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const [existing] = await db.select().from(attempts).where(eq(attempts.id, id)).limit(1);
  if (!existing) return reply.code(404).send({ error: 'attempt not found' });

  let deletedReferences = 0;
  let deletedSchedules = 0;
  let unfixedTopicCount = 0;
  const tx = sqlite.transaction(() => {
    invalidateGenerationContextsForDeletedAttempts([id]);
    invalidateStageReviewSourcesForDeletedAttempts([id]);
    invalidateAskSourcesForDeletedAttempts([id]);
    invalidateExperienceSourcesForDeletedAttempts([id]);
    unfixedTopicCount = clearTopicNextForAttempt(id, 'attempt_deleted');
    deletedSchedules = deleteSchedulesForAttempt(id);
    const del = sqlite
      .prepare('DELETE FROM attempt_references WHERE from_attempt_id = ? OR to_attempt_id = ?')
      .run(id, id);
    deletedReferences = del.changes;
    sqlite.prepare('DELETE FROM attempts WHERE id = ?').run(id);
  });
  tx();
  return { ok: true, deletedAttemptId: id, deletedReferences, deletedSchedules, unfixedTopicCount };
});

// ---------- 引用 ----------
fastify.post('/api/attempts/:fromId/references', { preHandler: requireAuth }, async (req, reply) => {
  const { fromId } = req.params as { fromId: string };
  const body = (req.body ?? {}) as { toId?: string; note?: string; operationId?: string };
  const toId = body.toId;
  if (!toId) return reply.code(400).send({ error: 'toId required' });
  if (!body.operationId) return reply.code(400).send({ error: 'operationId required' });
  if (fromId === toId) return reply.code(400).send({ error: 'self reference not allowed' });

  const [fromAttempt] = await db.select().from(attempts).where(eq(attempts.id, fromId)).limit(1);
  if (!fromAttempt) return reply.code(404).send({ error: 'from attempt not found' });
  const [toAttempt] = await db.select().from(attempts).where(eq(attempts.id, toId)).limit(1);
  if (!toAttempt) return reply.code(404).send({ error: 'to attempt not found' });

  const fp = fingerprint({ op: 'create-reference', fromId, toId, note: body.note ?? '' });
  const existing = getReceipt(body.operationId);
  if (existing) {
    if (existing.request_fingerprint !== fp) {
      return reply.code(409).send({ error: 'operation key reused with different payload' });
    }
    return { reference: JSON.parse(existing.response_json), replayed: true };
  }

  const [dup] = await db
    .select()
    .from(attemptReferences)
    .where(and(eq(attemptReferences.fromAttemptId, fromId), eq(attemptReferences.toAttemptId, toId)))
    .limit(1);
  if (dup) return reply.code(409).send({ error: 'duplicate reference', existingId: dup.id });

  const id = `ref-${now()}-${Math.random().toString(36).slice(2, 8)}`;
  const t = now();
  const result = (() => {
    try {
      return sqlite.transaction(() => {
        const [row] = db
          .insert(attemptReferences)
          .values({
            id,
            fromAttemptId: fromId,
            toAttemptId: toId,
            revision: 1,
            note: body.note ?? null,
            snapshotResultText: toAttempt.resultText ?? null,
            snapshotRevision: toAttempt.revision,
            createdAt: t,
          })
          .returning()
          .all();
        db.insert(mutationReceipts)
          .values({
            operationKey: body.operationId!,
            targetType: 'reference',
            requestFingerprint: fp,
            responseJson: JSON.stringify(row),
            createdAt: t,
          })
          .run();
        return row;
      })();
    } catch (err: any) {
      const receipt = getReceipt(body.operationId!);
      if (receipt && receipt.request_fingerprint === fp) {
        return JSON.parse(receipt.response_json);
      }
      throw err;
    }
  })();
  return { reference: result };
});

// 引用关系：两个方向，附带记录信息与「来源是否有更新」
fastify.get('/api/attempts/:id/references', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const [attempt] = await db.select().from(attempts).where(eq(attempts.id, id)).limit(1);
  if (!attempt) return reply.code(404).send({ error: 'attempt not found' });

  const outRows = await db
    .select()
    .from(attemptReferences)
    .where(eq(attemptReferences.fromAttemptId, id));
  const inRows = await db
    .select()
    .from(attemptReferences)
    .where(eq(attemptReferences.toAttemptId, id));

  const fromRefs = outRows.map((r) => {
    const src = sqlite.prepare('SELECT * FROM attempts WHERE id = ?').get(r.toAttemptId) as any;
    return {
      ...r,
      source: src
        ? {
            id: src.id,
            captureId: src.capture_id,
            step: src.step,
            resultText: src.result_text,
            outcome: src.outcome,
            revision: src.revision,
            updatedSinceSnapshot: src.revision !== r.snapshotRevision,
          }
        : null,
    };
  });

  const toRefs = inRows.map((r) => {
    const from = sqlite.prepare('SELECT * FROM attempts WHERE id = ?').get(r.fromAttemptId) as any;
    return {
      ...r,
      referencing: from
        ? {
            id: from.id,
            captureId: from.capture_id,
            step: from.step,
            state: from.state,
            revision: from.revision,
          }
        : null,
    };
  });

  return { fromRefs, toRefs };
});

fastify.delete('/api/attempt_references/:id', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as { id: string };
  const [ref] = await db
    .select()
    .from(attemptReferences)
    .where(eq(attemptReferences.id, id))
    .limit(1);
  if (!ref) return reply.code(404).send({ error: 'reference not found' });
  await db.delete(attemptReferences).where(eq(attemptReferences.id, id));
  return { ok: true, deletedRefId: id };
});

// ---------- 统一本地 FTS5 全文检索（SEARCH-FTS5-001） ----------
// 覆盖全部 8 大资产：念头、实践、经验、成长日记、主题、资料（含切片）、长期记忆、AI 伙伴对话；
// 100% 向后兼容旧字段（query / captures / attempts / experiences），并附带 BM25 排序、多词 terms 与耗时。
fastify.get('/api/search', { preHandler: requireAuth }, async (req, reply) => {
  const { q, types: rawTypes, limit: rawLimit } = req.query as {
    q?: string;
    types?: string;
    limit?: string;
  };
  const term = (q ?? '').trim();
  if (!term) return reply.code(400).send({ error: 'q required' });

  let types: FtsEntityType[] | undefined;
  if (typeof rawTypes === 'string' && rawTypes.trim()) {
    const parsed = rawTypes
      .split(',')
      .map((s) => s.trim())
      .filter((s): s is FtsEntityType => (FTS_ENTITY_TYPES as readonly string[]).includes(s));
    if (parsed.length > 0) types = parsed;
  }

  const parsedLimit = rawLimit ? Number(rawLimit) : NaN;
  const limitPerType = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(100, Math.floor(parsedLimit)) : 50;

  return runFullTextSearch(term, { types, limitPerType });
});

fastify.get('/api/search/stats', { preHandler: requireAuth }, async () => {
  return getFtsIndexStats();
});

fastify.post('/api/search/rebuild', { preHandler: requireAuth }, async () => {
  return rebuildFtsIndex();
});

// ---------- 数据导出 ----------
// 导出文件名使用本地时间：shinian-export-YYYYMMDD-HHmmss.json
function exportFileName(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `shinian-export-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours()
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}.json`;
}

// 只导出业务表与用户保存的阶段回顾；accounts / mutation_receipts / source_links / _migrations
// 等内部数据一律不导出。未保存的 AI 生成/回顾过程记录不进入导出。
fastify.get('/api/export', { preHandler: requireAuth }, async (req, reply) => {
  try {
    const data = sqlite.transaction(() => {
      const captureRows = sqlite
        .prepare(
          `SELECT id, raw_text AS rawText, revision, created_at AS createdAt,
                  updated_at AS updatedAt, archived_at AS archivedAt, kind
           FROM captures
           ORDER BY created_at ASC, id ASC`
        )
        .all();
      const attemptRows = sqlite
        .prepare(
          `SELECT id, capture_id AS captureId, step, state, result_text AS resultText,
                  outcome, source_url AS sourceUrl, observed_at AS observedAt,
                  revision, created_at AS createdAt, updated_at AS updatedAt,
                  origin, action_description AS actionDescription,
                  estimated_minutes AS estimatedMinutes,
                  source_review_id AS sourceReviewId,
                  source_experience_index AS sourceExperienceIndex,
                  source_attempt_id AS sourceAttemptId,
                  source_attempt_revision AS sourceAttemptRevision,
                  source_research_id AS sourceResearchId,
                  source_research_experiment_index AS sourceResearchExperimentIndex,
                  research_suggested_json AS researchSuggestedJson,
                  research_source_ids_json AS researchSourceIdsJson,
                  topic_id AS topicId, plan_id AS planId, plan_revision AS planRevision, plan_step_id AS planStepId,
                  problems, open_questions AS openQuestions, follow_up AS followUp, evidence_json AS evidenceJson
           FROM attempts
           ORDER BY created_at ASC, id ASC`
        )
        .all() as ({ evidenceJson: string | null } & Record<string, unknown>)[];
      const referenceRows = sqlite
        .prepare(
          `SELECT id, from_attempt_id AS fromAttemptId, to_attempt_id AS toAttemptId,
                  revision, note, snapshot_result_text AS snapshotResultText,
                  snapshot_revision AS snapshotRevision, created_at AS createdAt
           FROM attempt_references
           ORDER BY created_at ASC, id ASC`
        )
        .all();
      const scheduleRows = sqlite
        .prepare(
          `SELECT id, attempt_id AS attemptId, starts_at AS startsAt, ends_at AS endsAt,
                  timezone, note, status, revision, created_at AS createdAt,
                  updated_at AS updatedAt, cancelled_at AS cancelledAt
           FROM schedule_blocks
           ORDER BY starts_at ASC, id ASC`
        )
        .all();
      const captureLinkRows = sqlite
        .prepare(
          `SELECT id, from_capture_id AS fromCaptureId, to_capture_id AS toCaptureId,
                  note, revision, created_at AS createdAt, updated_at AS updatedAt
           FROM capture_links
           ORDER BY created_at ASC, id ASC`
        )
        .all();
      const topicRows = sqlite
        .prepare(
          `SELECT id, title, description, category, exploring_question AS exploringQuestion,
                  continue_note AS continueNote, next_attempt_id AS nextAttemptId,
                  next_attempt_cleared_reason AS nextAttemptClearedReason,
                  revision, archived_at AS archivedAt, created_at AS createdAt,
                  updated_at AS updatedAt
           FROM topics
           ORDER BY created_at ASC, id ASC`
        )
        .all();
      const topicMemberRows = sqlite
        .prepare(
          `SELECT id, topic_id AS topicId, capture_id AS captureId,
                  member_kind AS memberKind, created_at AS createdAt
           FROM topic_members
           ORDER BY created_at ASC, id ASC`
        )
        .all();
      return {
        captures: captureRows,
        attempts: attemptRows.map(({ evidenceJson, ...row }) => ({
          ...row, evidence: evidenceJson ? JSON.parse(evidenceJson) : [],
        })),
        attemptReferences: referenceRows,
        captureLinks: captureLinkRows,
        scheduleBlocks: scheduleRows,
        stageReviews: getReviewExportRows(),
        ...getResearchExportRows(),
        // 经验笔记（schemaVersion 6）：正文在 captures.kind='experience'，这里只补充经验字段与关系。
        ...getExperienceExportRows(),
        // 主题（schemaVersion 7）：只导出稳定 ID 关系与用户说明，不导出内部回执。
        topics: topicRows,
        topicMembers: topicMemberRows,
        ...getWorkspaceExportRows(),
      };
    })();

    const payload = {
      schemaVersion: 8,
      appVersion: '0.1.0',
      exportedAt: new Date().toISOString(),
      data,
    };

    return reply
      .header('Content-Type', 'application/json; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${exportFileName()}"`)
      .header('Cache-Control', 'no-store')
      .send(JSON.stringify(payload, null, 2));
  } catch (err) {
    req.log.error({ err }, 'export failed');
    return reply.code(500).send({ error: '导出失败，请稍后重试' });
  }
});

fastify.get('/api/export/markdown-vault', { preHandler: requireAuth }, async (req, reply) => {
  try {
    const result = generateMarkdownVaultExport();
    return reply
      .header('Content-Type', 'application/zip')
      .header('Content-Disposition', `attachment; filename="${result.filename}"`)
      .header('Cache-Control', 'no-store')
      .header('X-Content-Type-Options', 'nosniff')
      .header('X-Shinian-Export-Files', String(result.fileCount))
      .header('Content-Length', String(result.zip.length))
      .send(result.zip);
  } catch (err) {
    if (err instanceof MarkdownVaultExportError) {
      return reply.code(err.status).send({ error: err.code, message: err.message });
    }
    req.log.error({ err }, 'markdown vault export failed');
    return reply.code(500).send({ error: 'markdown_vault_export_failed', message: '全库 Markdown 导出失败，请稍后重试。' });
  }
});

// ---------- 路由注册 ----------
// 部分注册函数在注册期会执行一次性维护查询（如 researchRoutes 的 markInterruptedResearch），
// 因此整段注册统一绑定到默认租户库上下文；处理函数运行时由 onRequest 钩子重新绑定。
runWithTenant(defaultTenant, () => {
  // AI 设置 / 生成
  registerAiRoutes(fastify);

  // 事件展示栏
  registerActivityRoutes(fastify);

  // 阶段回顾
  registerReviewRoutes(fastify);
  registerReviewAiRoutes(fastify);

  // 日程安排
  registerScheduleRoutes(fastify);

  // 回顾后的下一步行动
  registerNextActionRoutes(fastify);

  // 研究一下（GitHub 开源项目调研）
  registerResearchRoutes(fastify);
  registerToolRoutes(fastify);

  // 知识网络（只读投影）
  registerGraphRoutes(fastify);

  // 念头关联 / 反链 / 念头级引用
  registerLinkRoutes(fastify);

  // 问我的记录（只读问答）
  registerAskRoutes(fastify);

  // 经验笔记（用户明确保存的理解）
  registerExperienceRoutes(fastify);

  // 主题（一组记录 + 探索问题 + 固定下一步）
  registerTopicRoutes(fastify);
  registerTopicExportRoutes(fastify);
  registerWorkspaceRoutes(fastify);
  registerExperienceDraftRoutes(fastify);

  // AGENT-MCP-001：内置 MCP Server、Personal Agent REST API 与 Token 权限管理
  registerMcpServerRoutes(fastify);

  // SYNC-ENGINE-001：多端双向增量同步协议与云端同步设置路由
  registerSyncRoutes(fastify);
});

// ---------- 单页宣传站（站内同源直达，供左侧「拾」图标跳转） ----------
const landingHtmlPath = path.resolve(__dirname, '../../shinian-landing.html');
if (fs.existsSync(landingHtmlPath)) {
  fastify.get('/promo', async (_req, reply) => {
    return reply.type('text/html; charset=utf-8').send(fs.createReadStream(landingHtmlPath));
  });
  fastify.get('/landing', async (_req, reply) => {
    return reply.redirect('/promo');
  });
}

// ---------- 静态前端 ----------
// DESKTOP-001A：站点目录改由 RuntimeConfig 注入（Web 仍传 dist/client，行为不变）；
// clientDir === null 表示"不注册任何静态路由"（桌面模式由壳层自带站点）。
const clientDir = config.clientDir ?? null;
const hasClient = clientDir !== null && fs.existsSync(path.join(clientDir, 'index.html'));

if (clientDir !== null && hasClient) {
  await fastify.register(fastifyStatic, {
    root: clientDir,
    prefix: '/',
  });
  fastify.setNotFoundHandler(async (req, reply) => {
    if (req.url.startsWith('/api/') || req.url === '/mcp' || req.url.startsWith('/mcp?')) {
      return reply.code(404).send({ error: 'not found' });
    }
    return reply.sendFile('index.html');
  });
} else if (clientDir === null) {
  // 桌面模式：不注册静态站点，未知路径一律 404（不回落 index.html）。
  fastify.setNotFoundHandler(async (req, reply) => {
    if (req.url.startsWith('/api/')) {
      return reply.code(404).send({ error: 'not found' });
    }
    return reply.code(404).send({ error: 'not found' });
  });
} else {
  fastify.get('/', async () => ({
    message: '拾念 SHINIAN v0.1 API（前端未构建，请运行 npm run build）',
  }));
}

return fastify;
}

// ---------- Core 工厂与进程入口（DESKTOP-001A §3.3）--------------------------

/** `createApp()` 的返回值：一个已监听、可优雅关闭的 Core 实例。 */
export interface RunningCore {
  /** 实际监听端口（`port: 0` 时由 OS 分配）。 */
  port: number;
  instanceId: string;
  /**
   * Fastify 实例（**新增**字段，便于壳层/未来 `fastify.inject()` 的零端口 PoC）。
   * SHELL 只需 `port` 与 `instanceId`；不要用它绕过上面的桌面鉴权钩子。
   */
  app: FastifyInstance;
  /**
   * 幂等优雅关闭：停止接收 → 关闭 Fastify → wal_checkpoint + 关闭所有连接。
   *
   * DESKTOP-BOOT-003C FIX-C03：返回**数据库侧的真实结论**（逐库 WAL checkpoint / close），
   * 供子进程在停机回执里如实上报；「进程退出」与「数据库正常停机」因此可以分别记录。
   */
  close(): Promise<DatabaseCloseReport>;
}

/**
 * 读取当前 Core 实例身份（未装配时为 null）。
 *
 * 复用 `src/core/runtimeState.ts` 中的同一份状态，**不新造第二套身份**；
 * `SHINIAN_TEST_INSTANCE_ID`（测试探针）保持既有独立语义，未被合并或改写。
 */
export function getCoreInstanceId(): string | null {
  return getRuntimeInstanceId();
}

/**
 * 装配并启动一个 Core 实例（Web 与桌面共用）。
 *
 * 契约要点（§3.3）：
 *  1. **不读 env 的端口/路径**：host / port / clientDir / database.* 全部来自 `config`；
 *     `port: 0` 时由 OS 分配并回报实际端口。
 *  2. 构造期 `validateRuntimeConfig()` fail closed，非法组合不推迟到请求期。
 *  3. 桌面模式离线门禁：`offlineOnly` 默认 true（`resolveOfflineOnly`）。
 *  4. 数据库惰性化后由这里显式 `initDatabase(config.database)`（含 KeyProvider 注入）。
 *
 * 使用者：`main()`（Web 自启动）、`src/core/desktopCoreEntry.ts`（桌面子进程入口）。
 * 状态：UNVERIFIED — 本轮仅源码与静态检查，未真实启动服务。
 */
export async function createApp(config: RuntimeConfig): Promise<RunningCore> {
  validateRuntimeConfig(config);

  const offlineOnly = resolveOfflineOnly(config);
  setRuntimeMode(config.runtimeMode);
  setOfflineOnly(offlineOnly);

  if (config.database.keyProvider !== undefined) {
    setKeyProvider(config.database.keyProvider ?? null);
  }
  // DESKTOP-001A 收紧（Vault 契约第 [7] 层 / §5.1「主密钥永无明文落盘」）：
  // 桌面模式必须由 SHELL 经私有 IPC 注入内存 KeyProvider。**不得**降级为
  // 「console.warn 后回落 masterKeyFile」——那条回落分支会在磁盘上新建明文主密钥
  // （且 masterKeyFile 未随 Vault 注入，落点会是仓库默认 db/master.key）。
  // 因此这里与 `validateRuntimeConfig()` 一致，采取构造期 fail closed。
  if (config.runtimeMode === 'desktop' && !getKeyProvider()) {
    throw new Error(
      '[core] 拒绝启动：desktop 模式必须注入 KeyProvider（内存主密钥）。'
        + '不得回落主密钥文件，见 docs/DESKTOP-001A-VAULT-CONTRACT.md §5.1。',
    );
  }

  // 惰性化后的数据库入口：显式初始化（等价于改造前 import 期开库）
  initDatabase(config.database);
  // WEB-ACCESS-001：启动时将租户库中持久化的 L3 联网开关同步至全局网络策略（offlineOnly 门禁仍优先）
  try {
    runWithTenant(defaultTenant, () => syncNetworkGrantsFromSettings());
  } catch {
    /* ignore */
  }
  // CONVERSATION-001：在租户上下文内将上次异常退出遗留的 pending/streaming 会话消息真实恢复为 interrupted（保留已落库内容）。
  try {
    const recovered = runWithTenant(defaultTenant, () => recoverInterruptedTurns());
    if (recovered.recovered > 0) {
      console.log(`[conversation] recovered ${recovered.recovered} interrupted turn(s) after restart`);
    }
  } catch (err) {
    console.warn('[conversation] startup recovery skipped:', err);
  }

  const instanceId = config.instanceId ?? randomUUID();
  setCoreInstanceId(instanceId);

  const host = config.host ?? '127.0.0.1';
  const requestedPort = config.port ?? 0;

  // 装配失败必须回收已打开的资源：数据库在 createApp 里是显式打开的，若此后的
  // buildServer() / listen() 抛错（端口占用、静态目录非法、插件注册失败等），
  // 不回收就会留下「半初始化」状态 —— 进程内连接未关（可能残留 -wal/-shm），
  // 且外层若重试会撞上 `initDatabase` 的「已初始化」拒绝分支。
  // 因此与 `close()` 使用同一套回收路径，保证失败后回到「未初始化」。
  let app: FastifyInstance | null = null;
  let actualPort = requestedPort;
  try {
    app = await buildServer(config);
    await app.listen({ host, port: requestedPort });
    const address = app.server.address();
    actualPort =
      typeof address === 'object' && address !== null ? address.port : requestedPort;
    // SYNC-ENGINE-001：开启轻量后台同步调度器（仅在用户配置并启用云端同步时发请求，停机自动释放）
    startSyncScheduler();
  } catch (error) {
    if (app !== null) {
      try {
        await app.close();
      } catch {
        // 关闭失败不得掩盖原始启动错误
      }
    }
    closeAllDatabases();
    setCoreInstanceId(null);
    throw error;
  }

  // 窄化：try 成功则已赋值，catch 已 rethrow，故此处必为实例。
  if (app === null) {
    throw new Error('[core] 装配失败：Fastify 实例缺失。');
  }
  const runningApp: FastifyInstance = app;

  let closed = false;
  /** 幂等关闭的结论缓存（重复 close 返回同一份，不重复关闭）。 */
  let closeReport: DatabaseCloseReport | null = null;
  return {
    port: actualPort,
    instanceId,
    app: runningApp,
    async close(): Promise<DatabaseCloseReport> {
      if (closeReport !== null) return closeReport;
      if (closed) {
        // 理论上不可达（closeReport 与 closed 同步设置），保守返回「未初始化」。
        return { databases: [], dbClose: 'not-initialized', walCheckpoint: 'not-initialized' };
      }
      closed = true;
      let fastifyError: unknown = null;
      stopSyncScheduler();
      // 停机前在租户上下文内安全中止所有在途对话生成并把已生成内容落库为 interrupted
      try {
        runWithTenant(defaultTenant, () => cancelAllTurns());
      } catch {
        // 停机清理失败不得阻塞关闭数据库
      }
      try {
        // 先停止接收新请求并等待进行中的请求结束
        await runningApp.close();
      } catch (error: unknown) {
        fastifyError = error;
      } finally {
        // 再执行 wal_checkpoint(TRUNCATE) 并关闭全部连接（幂等），并如实带出数据库侧结论。
        const report = closeAllDatabases();
        setCoreInstanceId(null);
        closeReport = fastifyError === null
          ? report
          : {
              databases: report.databases,
              // Fastify 关闭失败不影响数据库是否已关闭的记录，但整体停机按失败处理。
              dbClose: report.dbClose === 'ok' ? 'failed' : report.dbClose,
              walCheckpoint: report.walCheckpoint,
            };
      }
      return closeReport ?? { databases: [], dbClose: 'failed', walCheckpoint: 'failed' };
    },
  };
}

/** Web 模式装配：沿用 env 中的 PORT / HOST 与仓库默认路径（与改造前完全一致）。 */
let bootstrapApp: FastifyInstance | null = null;

async function main(): Promise<void> {
  const port = parseInt(process.env.PORT ?? '3000', 10);
  const host = process.env.HOST ?? '127.0.0.1';
  const core = await createApp({
    runtimeMode: 'web',
    host,
    port,
    clientDir: path.resolve(__dirname, '../../dist/client'),
    database: {
      controlDbPath: controlPath,
      tenantDbPath: tenantPath,
      resourceDir,
      backupDir,
      migrationsDir: tenantMigrationsDir,
      controlMigrationsDir,
      busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS,
      keyProvider: null,
    },
  });
  bootstrapApp = core.app;
  core.app.log.info(`拾念本地服务: http://${host}:${port}`);
}

// 直接运行（`npm run serve` / `node --import tsx src/server/index.ts`）即启动 Web 服务，
// 退出码与日志保持既有行为；桌面模式由 `src/core/desktopCoreEntry.ts` 抑制本分支后
// 显式调用 `createApp()`（见 `isCoreAutostartSuppressed`）。
if (!isCoreAutostartSuppressed()) {
  main().catch((err) => {
    if (bootstrapApp) {
      bootstrapApp.log.error(err);
    } else {
      // createApp 在 Fastify 实例创建之前就失败时没有 logger 可用，退回 console（仍是 exit 1）。
      console.error(err);
    }
    process.exit(1);
  });
}
