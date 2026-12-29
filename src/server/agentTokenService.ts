/**
 * Personal Agent Token 权限与审计服务（AGENT-MCP-001）
 *
 * 职责：
 *  1. 签发独立 Bearer Token（`shn_<43 char base64url>`），数据库仅存 SHA-256 哈希；
 *  2. 恒定时间（timingSafeEqual）鉴权并自动更新 `last_used_at`；
 *  3. 分级作用域 `read` / `write` / `delete` 细粒度校验；
 *  4. 写入并查询 Agent 操作审计日志（自动滚动保留最近 500 条）。
 */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { sqlite } from '../db/db';

/**
 * Agent 能力域（ARCH-001B B3）。
 *
 * 关键区分：
 *  - `read`   / `write` / `delete`：**内容**能力（看 / 改 / 永久删）；
 *  - `sync`：**设备复制**能力（多端增量同步），与内容能力正交。
 *
 * 为什么必须单独开一个 `sync`：旧实现让同步端点复用 `write`，
 * 于是「一个普通写作 Agent 令牌」天然等于「一台可复制整个工作空间的同步设备」——
 * 这是权限边界的实质性混用。现在同步必须显式授予 `sync`，
 * 且**绝不静默升级**任何既有令牌（旧令牌保持原能力，需主人显式重新配对）。
 */
export const AGENT_SCOPES = ['read', 'write', 'delete', 'sync'] as const;
export type AgentScope = (typeof AGENT_SCOPES)[number];

/** 内容能力（不含设备复制）。 */
export const CONTENT_SCOPES: readonly AgentScope[] = ['read', 'write', 'delete'];
/** 设备复制能力。 */
export const SYNC_SCOPE: AgentScope = 'sync';

export interface AgentTokenPublic {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: AgentScope[];
  enabled: boolean;
  note: string | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
}

export interface AuthenticatedAgentToken {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: AgentScope[];
}

export interface AgentAuditLogEntry {
  id: string;
  tokenId: string | null;
  tokenName: string | null;
  transport: 'mcp_http' | 'rest_api';
  action: string;
  targetRef: string | null;
  scopeRequired: AgentScope;
  status: 'ok' | 'denied' | 'error';
  summary: string | null;
  createdAt: number;
}

type TokenRow = {
  id: string;
  name: string;
  token_prefix: string;
  token_hash: string;
  scopes_json: string;
  enabled: number;
  note: string | null;
  created_at: number;
  updated_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
};

type AuditRow = {
  id: string;
  token_id: string | null;
  token_name: string | null;
  transport: string;
  action: string;
  target_ref: string | null;
  scope_required: string;
  status: string;
  summary: string | null;
  created_at: number;
};

const TOKEN_PREFIX = 'shn_';
const MAX_AUDIT_ROWS = 500;

export function hashAgentToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export function normalizeAgentScopes(input: unknown): AgentScope[] {
  if (!Array.isArray(input)) return ['read'];
  const set = new Set<AgentScope>();
  for (const item of input) {
    if (typeof item === 'string' && (AGENT_SCOPES as readonly string[]).includes(item)) {
      set.add(item as AgentScope);
    }
  }
  if (set.size === 0) set.add('read');
  // 写或删权限天然包含读权限，便于 Agent 先读后改（例如乐观锁 revision）
  if (set.has('write') || set.has('delete')) set.add('read');
  return AGENT_SCOPES.filter((s) => set.has(s));
}

function parseScopesJson(raw: string): AgentScope[] {
  try {
    return normalizeAgentScopes(JSON.parse(raw));
  } catch {
    return ['read'];
  }
}

function toPublicToken(row: TokenRow): AgentTokenPublic {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    scopes: parseScopesJson(row.scopes_json),
    enabled: row.enabled === 1 && row.revoked_at === null,
    note: row.note,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

export function listAgentTokens(): AgentTokenPublic[] {
  const rows = sqlite
    .prepare(
      `SELECT id, name, token_prefix, token_hash, scopes_json, enabled, note,
              created_at, updated_at, last_used_at, revoked_at
         FROM agent_api_tokens
        ORDER BY revoked_at IS NOT NULL ASC, created_at DESC`,
    )
    .all() as TokenRow[];
  return rows.map(toPublicToken);
}

export function createAgentToken(input: {
  name: string;
  scopes?: AgentScope[];
  note?: string | null;
}): { token: AgentTokenPublic; secretToken: string } {
  const name = input.name.trim();
  if (!name || name.length > 80) {
    throw new Error('Token 名称必须在 1~80 个字符之间。');
  }
  const scopes = normalizeAgentScopes(input.scopes ?? ['read', 'write']);
  const note = typeof input.note === 'string' && input.note.trim() ? input.note.trim().slice(0, 300) : null;
  const secretToken = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
  const tokenPrefix = `${secretToken.slice(0, 12)}…`;
  const tokenHash = hashAgentToken(secretToken);
  const id = `agt_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const now = Date.now();

  sqlite
    .prepare(
      `INSERT INTO agent_api_tokens
         (id, name, token_prefix, token_hash, scopes_json, enabled, note, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
    )
    .run(id, name, tokenPrefix, tokenHash, JSON.stringify(scopes), note, now, now);

  const row = sqlite
    .prepare(
      `SELECT id, name, token_prefix, token_hash, scopes_json, enabled, note,
              created_at, updated_at, last_used_at, revoked_at
         FROM agent_api_tokens
        WHERE id = ?`,
    )
    .get(id) as TokenRow;

  return { token: toPublicToken(row), secretToken };
}

export function updateAgentToken(
  id: string,
  patch: { name?: string; scopes?: AgentScope[]; enabled?: boolean; note?: string | null },
): AgentTokenPublic | null {
  const existing = sqlite
    .prepare(
      `SELECT id, name, token_prefix, token_hash, scopes_json, enabled, note,
              created_at, updated_at, last_used_at, revoked_at
         FROM agent_api_tokens
        WHERE id = ?`,
    )
    .get(id) as TokenRow | undefined;
  if (!existing) return null;
  if (existing.revoked_at !== null) {
    throw new Error('已吊销的 Token 不可再次修改或启用，请重新签发。');
  }

  const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
  if (!nextName || nextName.length > 80) {
    throw new Error('Token 名称必须在 1~80 个字符之间。');
  }
  const nextScopes = patch.scopes !== undefined ? normalizeAgentScopes(patch.scopes) : parseScopesJson(existing.scopes_json);
  const nextEnabled = patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled;
  const nextNote = patch.note !== undefined
    ? (typeof patch.note === 'string' && patch.note.trim() ? patch.note.trim().slice(0, 300) : null)
    : existing.note;
  const now = Date.now();

  sqlite
    .prepare(
      `UPDATE agent_api_tokens
          SET name = ?, scopes_json = ?, enabled = ?, note = ?, updated_at = ?
        WHERE id = ?`,
    )
    .run(nextName, JSON.stringify(nextScopes), nextEnabled, nextNote, now, id);

  const updated = sqlite
    .prepare(
      `SELECT id, name, token_prefix, token_hash, scopes_json, enabled, note,
              created_at, updated_at, last_used_at, revoked_at
         FROM agent_api_tokens
        WHERE id = ?`,
    )
    .get(id) as TokenRow;
  return toPublicToken(updated);
}

export class DevicePairingError extends Error {
  constructor(readonly code: 'token_revoked' | 'token_disabled', message: string) {
    super(message);
  }
}

/**
 * 把一个既有令牌**显式**升级为「同步设备」（ARCH-001B B3 的重新配对方案）。
 *
 * 设计约束：
 *  - 只能由**人类工作区主人**调用（路由层 `requireHumanOwner` 强制）；
 *  - 幂等：已具备 `sync` 时原样返回，不重复写入；
 *  - **绝不静默**：只有走到这个显式动作才会新增 `sync`；
 *    旧令牌在没有被显式配对前，同步端点一律 403 `sync_scope_required`。
 */
export function pairSyncDevice(id: string): { token: AgentTokenPublic; alreadyPaired: boolean } | null {
  const existing = sqlite
    .prepare(`SELECT id, name, token_prefix, token_hash, scopes_json, enabled, note,
                     created_at, updated_at, last_used_at, revoked_at
                FROM agent_api_tokens WHERE id = ?`)
    .get(id) as TokenRow | undefined;
  if (!existing) return null;
  if (existing.revoked_at !== null) {
    throw new DevicePairingError('token_revoked', '该令牌已被吊销，请为设备新建一个令牌。');
  }
  if (existing.enabled !== 1) throw new DevicePairingError('token_disabled', '该令牌已停用，请先启用再配对。');
  const current = parseScopesJson(existing.scopes_json);
  if (current.includes(SYNC_SCOPE)) {
    return { token: toPublicToken(existing), alreadyPaired: true };
  }
  const updated = updateAgentToken(id, { scopes: [...current, SYNC_SCOPE] });
  if (!updated) return null;
  return { token: updated, alreadyPaired: false };
}

export function revokeAgentToken(id: string): AgentTokenPublic | null {
  const existing = sqlite
    .prepare(`SELECT id FROM agent_api_tokens WHERE id = ?`)
    .get(id) as { id: string } | undefined;
  if (!existing) return null;
  const now = Date.now();
  sqlite
    .prepare(
      `UPDATE agent_api_tokens
          SET enabled = 0, revoked_at = COALESCE(revoked_at, ?), updated_at = ?
        WHERE id = ?`,
    )
    .run(now, now, id);
  const updated = sqlite
    .prepare(
      `SELECT id, name, token_prefix, token_hash, scopes_json, enabled, note,
              created_at, updated_at, last_used_at, revoked_at
         FROM agent_api_tokens
        WHERE id = ?`,
    )
    .get(id) as TokenRow;
  return toPublicToken(updated);
}

export function deleteAgentTokenPermanently(id: string): boolean {
  const res = sqlite.prepare(`DELETE FROM agent_api_tokens WHERE id = ?`).run(id);
  return res.changes > 0;
}

export function extractBearerToken(authorizationHeader: string | string[] | undefined): string | null {
  const raw = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (!raw || typeof raw !== 'string') return null;
  const match = raw.match(/^\s*Bearer\s+([^\s]+)\s*$/i);
  if (!match) return null;
  const candidate = match[1].trim();
  if (!candidate.startsWith(TOKEN_PREFIX) || candidate.length < 24 || candidate.length > 200) {
    return null;
  }
  return candidate;
}

export function authenticateAgentToken(rawToken: string | null | undefined): AuthenticatedAgentToken | null {
  if (!rawToken || typeof rawToken !== 'string') return null;
  const trimmed = rawToken.trim();
  if (!trimmed.startsWith(TOKEN_PREFIX) || trimmed.length < 24 || trimmed.length > 200) return null;

  const expectedHash = hashAgentToken(trimmed);
  const row = sqlite
    .prepare(
      `SELECT id, name, token_prefix, token_hash, scopes_json, enabled, note,
              created_at, updated_at, last_used_at, revoked_at
         FROM agent_api_tokens
        WHERE token_hash = ?
        LIMIT 1`,
    )
    .get(expectedHash) as TokenRow | undefined;
  if (!row) return null;

  // 恒定时间校验哈希字节，并确认未禁用未吊销
  const a = Buffer.from(row.token_hash, 'utf8');
  const b = Buffer.from(expectedHash, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  if (row.enabled !== 1 || row.revoked_at !== null) return null;

  const now = Date.now();
  try {
    sqlite.prepare(`UPDATE agent_api_tokens SET last_used_at = ? WHERE id = ?`).run(now, row.id);
  } catch {
    /* 更新 last_used_at 失败不影响鉴权 */
  }

  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.token_prefix,
    scopes: parseScopesJson(row.scopes_json),
  };
}

/** 已打开的 SSE 连接也要遵守撤销与降权，不把心跳计为设备访问。 */
export function canReceiveSyncEvents(id: string): boolean {
  const row = sqlite.prepare(
    'SELECT scopes_json FROM agent_api_tokens WHERE id = ? AND enabled = 1 AND revoked_at IS NULL',
  ).get(id) as { scopes_json: string } | undefined;
  if (!row) return false;
  const scopes = parseScopesJson(row.scopes_json);
  return scopes.includes('read') && scopes.includes(SYNC_SCOPE);
}

export function hasAgentScope(token: AuthenticatedAgentToken, required: AgentScope): boolean {
  return token.scopes.includes(required);
}

export function recordAgentAudit(entry: {
  token: AuthenticatedAgentToken | null;
  transport: 'mcp_http' | 'rest_api';
  action: string;
  targetRef?: string | null;
  scopeRequired: AgentScope;
  status: 'ok' | 'denied' | 'error';
  summary?: string | null;
}): void {
  try {
    const id = `aud_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const now = Date.now();
    sqlite
      .prepare(
        `INSERT INTO agent_audit_logs
           (id, token_id, token_name, transport, action, target_ref, scope_required, status, summary, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        entry.token?.id ?? null,
        entry.token?.name ?? null,
        entry.transport,
        entry.action.slice(0, 120),
        entry.targetRef ? entry.targetRef.slice(0, 200) : null,
        entry.scopeRequired,
        entry.status,
        entry.summary ? entry.summary.slice(0, 300) : null,
        now,
      );

    // 轻量滚动裁剪，仅保留最近 MAX_AUDIT_ROWS 条记录
    sqlite
      .prepare(
        `DELETE FROM agent_audit_logs
          WHERE id NOT IN (
            SELECT id FROM agent_audit_logs ORDER BY created_at DESC LIMIT ?
          )`,
      )
      .run(MAX_AUDIT_ROWS);
  } catch {
    /* 审计写库异常不阻断主请求 */
  }
}

export function listAgentAuditLogs(limit = 50): AgentAuditLogEntry[] {
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit) || 50));
  const rows = sqlite
    .prepare(
      `SELECT id, token_id, token_name, transport, action, target_ref,
              scope_required, status, summary, created_at
         FROM agent_audit_logs
        ORDER BY created_at DESC
        LIMIT ?`,
    )
    .all(safeLimit) as AuditRow[];
  return rows.map((row) => ({
    id: row.id,
    tokenId: row.token_id,
    tokenName: row.token_name,
    transport: row.transport === 'rest_api' ? 'rest_api' : 'mcp_http',
    action: row.action,
    targetRef: row.target_ref,
    scopeRequired: (AGENT_SCOPES.includes(row.scope_required as AgentScope)
      ? row.scope_required
      : 'read') as AgentScope,
    status: row.status === 'denied' || row.status === 'error' ? row.status : 'ok',
    summary: row.summary,
    createdAt: row.created_at,
  }));
}
