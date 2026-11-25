import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { sqlite } from '../db/db';

export const SESSION_COOKIE = 'shinian_sid';
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function localHostname(hostname: string): boolean {
  const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === 'localhost' || clean === '::1';
}

function hostnameOf(raw: string): string | null {
  try {
    const url = new URL(raw.includes('://') ? raw : `http://${raw}`);
    return url.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function configuredHosts(): string[] {
  return (process.env.SHINIAN_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

export function isAllowedHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const hostname = hostnameOf(hostHeader);
  if (!hostname) return false;
  if (localHostname(hostname)) return true;

  const bindHost = process.env.HOST;
  if (bindHost && bindHost !== '0.0.0.0' && bindHost !== '::') {
    const bindName = hostnameOf(bindHost);
    if (bindName && bindName === hostname) return true;
  }
  return configuredHosts().some((entry) => {
    const name = hostnameOf(entry);
    return name !== null && name === hostname;
  });
}

export function isAllowedOrigin(
  origin: string | undefined,
  host: string | undefined,
  protocol: string,
  fetchSite: string | undefined,
): boolean {
  if (fetchSite === 'cross-site') return false;
  if (!origin) return true;
  const expectedProtocol = process.env.SHINIAN_SECURE_COOKIE === '1' ? 'https' : protocol;
  try {
    return Boolean(host && new URL(origin).origin === new URL(`${expectedProtocol}://${host}`).origin);
  } catch {
    return false;
  }
}

type WorkspaceOwner = { id: string; username: string; passwordHash: string };

export function getWorkspaceOwner(): WorkspaceOwner | undefined {
  return sqlite.prepare(`
    SELECT a.id, a.username, o.password_hash AS passwordHash
    FROM workspace_owner o JOIN accounts a ON a.id = o.account_id
    WHERE o.singleton = 1
  `).get() as WorkspaceOwner | undefined;
}

const hashPassword = (password: string, salt: string) =>
  scryptSync(password, salt, 32, { N: 32768, maxmem: 64 * 1024 * 1024 });

export function validPassword(password: unknown): password is string {
  return typeof password === 'string' && password.length >= 12
    && Buffer.byteLength(password, 'utf8') <= 256;
}

export function provisionWorkspaceOwner(): void {
  const username = process.env.SHINIAN_OWNER_USERNAME?.trim();
  const password = process.env.SHINIAN_OWNER_PASSWORD;
  const reset = process.env.SHINIAN_RESET_OWNER_PASSWORD === '1';
  if (!username && !password && !reset) return;
  if (!username || username.length > 120 || !validPassword(password)) {
    throw new Error('请同时设置有效的 SHINIAN_OWNER_USERNAME 和 SHINIAN_OWNER_PASSWORD（至少 12 字符）。');
  }
  sqlite.transaction(() => {
    const owner = getWorkspaceOwner();
    if (owner) {
      if (owner.username !== username) throw new Error('SHINIAN_OWNER_USERNAME 与现有工作区管理员不匹配。');
      if (reset) {
        sqlite.prepare('UPDATE workspace_owner SET password_hash = ? WHERE singleton = 1').run(newPasswordHash(password));
        sqlite.prepare('DELETE FROM sessions').run();
      }
      return;
    }
    const existing = sqlite.prepare('SELECT id FROM accounts WHERE username = ?').get(username) as
      { id: string } | undefined;
    if (!existing && sqlite.prepare('SELECT 1 FROM accounts LIMIT 1').get()) {
      throw new Error('旧工作区必须使用已有用户名配置管理员。');
    }
    const id = existing?.id ?? randomUUID();
    if (!existing) sqlite.prepare('INSERT INTO accounts (id, username, created_at) VALUES (?, ?, ?)')
      .run(id, username, Date.now());
    sqlite.prepare('INSERT INTO workspace_owner VALUES (1, ?, ?)').run(id, newPasswordHash(password));
  }).immediate();
}

function newPasswordHash(password: string): string {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${hashPassword(password, salt).toString('hex')}`;
}

export function matchesOwnerPassword(owner: WorkspaceOwner, username: string, password: string): boolean {
  const [salt, hash] = owner.passwordHash.split(':');
  return timingSafeEqual(hashPassword(password, salt), Buffer.from(hash, 'hex'))
    && owner.username === username;
}

const sessionKey = (token: string) => createHash('sha256').update(token).digest('hex');

export function createSession(accountId: string): { token: string; expiresAt: number } {
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const token = randomBytes(32).toString('base64url');
  sqlite
    .prepare(
      `INSERT INTO sessions (id, account_id, created_at, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, NULL)`
    )
    .run(sessionKey(token), accountId, now, expiresAt);
  // 顺带清理过期或一周前已撤销的会话，避免无限增长。
  sqlite
    .prepare(
      `DELETE FROM sessions
        WHERE expires_at < ?
           OR (revoked_at IS NOT NULL AND revoked_at < ?)`
    )
    .run(now, now - 7 * 24 * 60 * 60 * 1000);
  return { token, expiresAt };
}

export function resolveSession(token: string | undefined): string | null {
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const row = sqlite
    .prepare(
      `SELECT account_id AS accountId, expires_at AS expiresAt, revoked_at AS revokedAt
         FROM sessions WHERE id = ?`
    )
    .get(sessionKey(token)) as { accountId: string; expiresAt: number; revokedAt: number | null } | undefined;
  if (!row) return null;
  if (row.revokedAt !== null) return null;
  if (row.expiresAt <= Date.now()) return null;
  const account = sqlite.prepare('SELECT account_id AS id FROM workspace_owner WHERE account_id = ?').get(row.accountId) as
    | { id: string }
    | undefined;
  return account?.id ?? null;
}

export function revokeSession(token: string | undefined): boolean {
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const result = sqlite
    .prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .run(Date.now(), sessionKey(token));
  return result.changes > 0;
}
