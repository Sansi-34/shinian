import { drizzle } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, '../../drizzle/migrations');
const CONTROL_MIGRATIONS_DIR = path.resolve(__dirname, '../../drizzle/control-migrations');

type Conn = Database.Database;

// ---- 连接与迁移执行器 -------------------------------------------------------

function openDatabase(file: string): Conn {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const conn = new Database(file);
  // 外键与 WAL
  conn.pragma('foreign_keys = ON');
  conn.pragma('journal_mode = WAL');
  return conn;
}

// 按文件顺序执行，已执行的记录在该库自己的 _migrations 表里。
// 两个目录（业务迁移 / 控制库迁移）共用这一份执行器，各自持有独立的 _migrations。
function runMigrations(conn: Conn, migrationsDir: string, label: string): void {
  if (!fs.existsSync(migrationsDir)) return;
  conn.exec(`CREATE TABLE IF NOT EXISTS _migrations (
    name TEXT PRIMARY KEY,
    applied_at INTEGER NOT NULL
  );`);
  const applied = conn.prepare('SELECT 1 FROM _migrations WHERE name = ?');
  const markApplied = conn.prepare('INSERT INTO _migrations (name, applied_at) VALUES (?, ?)');
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    if (applied.get(file)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
    const statements = sql
      .split('--> statement-breakpoint')
      .map((s) => s.trim())
      .filter(Boolean);
    // SQLite's table rebuild procedure keeps dependent tables intact.
    // 迁移文件可用首行 `-- rebuild: true` 声明自己会重建表；0016 为历史写法，保留兼容。
    const rebuild = /^\s*--\s*rebuild:\s*true\s*$/im.test(sql) || file === '0016_practice.sql';
    if (rebuild) conn.pragma('foreign_keys = OFF');
    try {
      const migrated = conn.transaction(() => {
        if (applied.get(file)) return false;
        for (const stmt of statements) conn.exec(stmt);
        if (rebuild && (conn.pragma('foreign_key_check') as unknown[]).length > 0) {
          throw new Error(`Foreign key check failed after ${file}`);
        }
        markApplied.run(file, Date.now());
        return true;
      }).immediate();
      if (migrated) console.log(`[migration:${label}] applied ${file}`);
    } finally {
      if (rebuild) conn.pragma('foreign_keys = ON');
    }
  }
}

// ---- 控制库：账号与会话（与业务数据物理分离）--------------------------------

// 可用 SHINIAN_CONTROL_DB 指定；测试必须指向临时目录，避免读到开发库的账号。
export const controlPath =
  process.env.SHINIAN_CONTROL_DB ?? path.resolve(__dirname, '../../db/control.sqlite');

export const control = openDatabase(controlPath);
runMigrations(control, CONTROL_MIGRATIONS_DIR, 'control');
export const controlDb = drizzle(control);

// ---- 租户库：全部业务数据 ---------------------------------------------------

// P1 阶段只有一个租户库。SHINIAN_TENANT_DB 优先，其次沿用既有的 DATABASE_URL。
// P2 起按账号解析到 db/tenants/<accountId>.sqlite。
export const tenantPath =
  process.env.SHINIAN_TENANT_DB ??
  process.env.DATABASE_URL ??
  path.resolve(__dirname, '../../db/shinian.sqlite');

const tenants = new Map<string, Conn>();

export function openTenant(file: string): Conn {
  const opened = tenants.get(file);
  if (opened) return opened;
  const conn = openDatabase(file);
  runMigrations(conn, MIGRATIONS_DIR, 'tenant');
  tenants.set(file, conn);
  return conn;
}

/** 默认（唯一的）租户库。启动期任务与 P1 的请求都落在它上面。 */
export const defaultTenant = openTenant(tenantPath);

// ---- 租户上下文 -------------------------------------------------------------

const tenantStorage = new AsyncLocalStorage<Conn>();

/**
 * 取当前请求绑定的租户库。
 * 没有上下文时**直接抛错**：宁可失败，也不能让业务查询落到别的账号的库上。
 */
export function currentTenant(): Conn {
  const conn = tenantStorage.getStore();
  if (!conn) {
    throw new Error('缺少租户数据库上下文：业务数据访问必须发生在已认证的请求内。');
  }
  return conn;
}

/** 在指定租户库上下文中同步执行（用于启动期任务与脚本）。 */
export function runWithTenant<T>(conn: Conn, fn: () => T): T {
  return tenantStorage.run(conn, fn);
}

/** 把当前异步上下文绑定到租户库（Fastify 请求钩子内使用）。 */
export function enterTenant(conn: Conn): void {
  tenantStorage.enterWith(conn);
}

// ---- 兼容导出：既有的 sqlite.prepare(...) 与 db.select()... 调用点无需改动 ---

const drizzleCache = new WeakMap<Conn, ReturnType<typeof drizzle>>();
function tenantDrizzle(conn: Conn): ReturnType<typeof drizzle> {
  let instance = drizzleCache.get(conn);
  if (!instance) {
    instance = drizzle(conn);
    drizzleCache.set(conn, instance);
  }
  return instance;
}

export const sqlite = new Proxy({} as Conn, {
  get(_target, property) {
    const conn = currentTenant();
    const value = (conn as unknown as Record<PropertyKey, unknown>)[property];
    return typeof value === 'function' ? value.bind(conn) : value;
  },
}) as Conn;

export const db = new Proxy({} as ReturnType<typeof drizzle>, {
  get(_target, property) {
    const instance = tenantDrizzle(currentTenant());
    const value = (instance as unknown as Record<PropertyKey, unknown>)[property];
    return typeof value === 'function' ? value.bind(instance) : value;
  },
}) as ReturnType<typeof drizzle>;
