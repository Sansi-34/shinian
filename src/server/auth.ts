import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { control, defaultTenant } from '../db/db';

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

// 免密权限只属于直接连接到回环监听器的本机请求。反向代理、远程部署和
// 显式要求登录的实例均使用密码会话，不能由请求方单凭 Host 选择登录策略。
export function allowLocalWebAccess(
  bindHost: string,
  remoteAddress: string | undefined,
  headers: import('node:http').IncomingHttpHeaders,
): boolean {
  if (process.env.SHINIAN_REQUIRE_LOGIN === '1' || process.env.SHINIAN_SECURE_COOKIE === '1') return false;
  if (!localHostname(bindHost) || !remoteAddress || !localHostname(remoteAddress)) return false;
  if (!headers.host || !localHostname(hostnameOf(headers.host) ?? '')) return false;
  if (configuredHosts().some((entry) => !localHostname(hostnameOf(entry) ?? ''))) return false;
  return !Object.keys(headers).some((key) =>
    key === 'forwarded' || key === 'x-real-ip' || key.startsWith('x-forwarded-'));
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

// ---- 账号（控制库） ---------------------------------------------------------

type OwnerAccount = { id: string; username: string; passwordHash: string };

/**
 * P1 阶段唯一的可登录账号。账号数据在控制库，与任何业务数据分离。
 * P3 开放注册后，登录改为按邮箱查找，这里不再承担"唯一管理员"的语义。
 */
export function getWorkspaceOwner(): OwnerAccount | undefined {
  return control
    .prepare(
      `SELECT id, username, password_hash AS passwordHash FROM accounts
        WHERE status = 'active' ORDER BY created_at, id LIMIT 1`,
    )
    .get() as OwnerAccount | undefined;
}

export function getActiveAccount(id: string): { id: string; username: string } | undefined {
  return control
    .prepare(`SELECT id, username FROM accounts WHERE id = ? AND status = 'active'`)
    .get(id) as { id: string; username: string } | undefined;
}

export function countAccounts(): number {
  return (control.prepare('SELECT count(*) AS c FROM accounts').get() as { c: number }).c;
}

const hashPassword = (password: string, salt: string) =>
  scryptSync(password, salt, 32, { N: 32768, maxmem: 64 * 1024 * 1024 });

export function validPassword(password: unknown): password is string {
  return typeof password === 'string' && password.length >= 12
    && Buffer.byteLength(password, 'utf8') <= 256;
}

/** 迁移前业务库里的历史账号用户名；用于升级时保持身份不变。 */
function legacyUsernames(): string[] {
  const hasTable = defaultTenant
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'accounts'")
    .get();
  if (!hasTable) return [];
  return (defaultTenant.prepare('SELECT username FROM accounts').all() as { username: string }[])
    .map((row) => row.username);
}

export function provisionWorkspaceOwner(): void {
  const username = process.env.SHINIAN_OWNER_USERNAME?.trim();
  const password = process.env.SHINIAN_OWNER_PASSWORD;
  const reset = process.env.SHINIAN_RESET_OWNER_PASSWORD === '1';
  if (!username && !password && !reset) return;
  if (!username || username.length > 120 || !validPassword(password)) {
    throw new Error('请同时设置有效的 SHINIAN_OWNER_USERNAME 和 SHINIAN_OWNER_PASSWORD（至少 12 字符）。');
  }
  control.transaction(() => {
    const owner = getWorkspaceOwner();
    if (owner) {
      if (owner.username !== username) throw new Error('SHINIAN_OWNER_USERNAME 与现有工作区管理员不匹配。');
      if (reset) {
        control.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?')
          .run(newPasswordHash(password), owner.id);
        control.prepare('DELETE FROM sessions').run();
      }
      return;
    }
    // 控制库为空：仍要求沿用旧业务库里已存在的用户名，避免升级后换掉身份。
    const legacy = legacyUsernames();
    if (legacy.length > 0 && !legacy.includes(username)) {
      throw new Error('旧工作区必须使用已有用户名配置管理员。');
    }
    control
      .prepare(`INSERT INTO accounts (id, username, email, password_hash, created_at)
        VALUES (?, ?, NULL, ?, ?)`)
      .run(randomUUID(), username, newPasswordHash(password), Date.now());
  }).immediate();
}

/**
 * 多账号共用同一个业务库必然导致跨账号数据泄露。
 * 在租户隔离（P2）落地前，只要账号数超过 1 就拒绝启动。
 */
export function assertTenantIsolationReady(): void {
  const total = countAccounts();
  if (total > 1 && process.env.SHINIAN_MULTI_TENANT !== '1') {
    throw new Error(
      `控制库中存在 ${total} 个账号，但租户隔离尚未启用（P2）。拒绝启动：多账号共用同一业务库会泄露数据。`,
    );
  }
}

/**
 * 桌面模式本地默认单用户（DESKTOP-001A §3.3）。
 *
 * - 控制库已有 active 账号 → 直接复用（**不覆盖**用户已有身份与密码）；
 * - 否则创建一个本地账号，密码散列为**随机不可知值**（`scrypt(randomBytes(32))`），
 *   因此无法经 `/api/session/create` 登录，也**不依赖任何环境变量密码**。
 * - 并发首启的插入冲突（username 唯一索引）时重新读取一次，保持幂等。
 *
 * 使用者：`src/server/index.ts` 的 desktop 鉴权分支（`runtimeMode==='desktop'`）。
 * 安全：本函数不产生、不读取、不记录任何明文密码。状态：UNVERIFIED — 未真实开库验证。
 */
export function ensureDesktopLocalAccount(): { id: string; username: string } {
  const owner = getWorkspaceOwner();
  if (owner) return { id: owner.id, username: owner.username };

  const id = randomUUID();
  try {
    control
      .prepare(`INSERT INTO accounts (id, username, email, password_hash, created_at)
        VALUES (?, ?, NULL, ?, ?)`)
      .run(id, DESKTOP_LOCAL_USERNAME, newUnusablePasswordHash(), Date.now());
  } catch (error) {
    const again = getWorkspaceOwner();
    if (again) return { id: again.id, username: again.username };
    throw error;
  }
  return { id, username: DESKTOP_LOCAL_USERNAME };
}

/** 桌面本地账号的用户名（固定值，不是秘密）。 */
export const DESKTOP_LOCAL_USERNAME = 'desktop-local';

/** 生成一个"不可登录"的密码散列：随机口令 → scrypt，口令本身即刻丢弃。 */
function newUnusablePasswordHash(): string {
  const salt = randomBytes(16).toString('hex');
  const throwawayPassword = randomBytes(32).toString('hex');
  return `${salt}:${hashPassword(throwawayPassword, salt).toString('hex')}`;
}

/**
 * 恒定时间比较桌面令牌（DESKTOP-001A §3.3）。
 *
 * 两侧先各自 sha256 再 `timingSafeEqual`：输出长度恒为 32 字节，
 * 因此比较耗时既不随长度变化、也不随匹配前缀长度变化（不泄漏令牌内容）。
 * 令牌缺失/空串直接 false —— "有没有携带令牌"不是需要保密的秘密。
 * 使用者：`src/server/index.ts` 的 desktop `onRequest` 钩子。状态：UNVERIFIED。
 */
export function matchesDesktopToken(expected: string, received: string | undefined): boolean {
  if (!expected || typeof received !== 'string' || received.length === 0) return false;
  const left = createHash('sha256').update(expected, 'utf8').digest();
  const right = createHash('sha256').update(received, 'utf8').digest();
  return timingSafeEqual(left, right);
}

function newPasswordHash(password: string): string {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${hashPassword(password, salt).toString('hex')}`;
}

export function matchesOwnerPassword(owner: OwnerAccount, username: string, password: string): boolean {
  if (owner.username !== username) return false;
  const [salt, hash] = owner.passwordHash.split(':');
  if (!salt || !hash) return false;
  try {
    const expected = Buffer.from(hash, 'hex');
    if (expected.length !== 32) return false;
    return timingSafeEqual(hashPassword(password, salt), expected);
  } catch {
    return false;
  }
}

// ---- 会话（控制库） ---------------------------------------------------------

// 旧版免密接口签发的会话不能用于登录受保护的工作区。
const sessionKey = (token: string) => createHash('sha256').update('owner-login-v2:').update(token).digest('hex');

export function createSession(accountId: string): { token: string; expiresAt: number } {
  const now = Date.now();
  const expiresAt = now + SESSION_TTL_MS;
  const token = randomBytes(32).toString('base64url');
  control
    .prepare(
      `INSERT INTO sessions (id, account_id, created_at, expires_at, revoked_at)
       VALUES (?, ?, ?, ?, NULL)`
    )
    .run(sessionKey(token), accountId, now, expiresAt);
  // 顺带清理过期或一周前已撤销的会话，避免无限增长。
  control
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
  const row = control
    .prepare(
      `SELECT account_id AS accountId, expires_at AS expiresAt, revoked_at AS revokedAt
         FROM sessions WHERE id = ?`
    )
    .get(sessionKey(token)) as { accountId: string; expiresAt: number; revokedAt: number | null } | undefined;
  if (!row) return null;
  if (row.revokedAt !== null) return null;
  if (row.expiresAt <= Date.now()) return null;
  return getActiveAccount(row.accountId)?.id ?? null;
}

export function revokeSession(token: string | undefined): boolean {
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return false;
  const result = control
    .prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
    .run(Date.now(), sessionKey(token));
  return result.changes > 0;
}
