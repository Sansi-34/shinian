/**
 * SHINIAN-ARCH-001A · 关键场景回归测试的共享隔离底座。
 *
 * ⚠️ 使用约定（很重要）：本文件**必须**是测试文件里的第一个 import。
 *    ESM 的模块求值顺序是「按 import 声明顺序深度优先」，因此只要它排在最前面，
 *    它顶层的 `process.env` 设置与 `await import(db.ts)` 就一定先于任何业务模块完成，
 *    `DATA_PATHS` 也就不会读到真实用户目录。
 *
 * 隔离纪律：唯一临时根（系统 os.tmpdir()）、合成主密钥、合成库；结束时整目录删除。
 * 绝不读取、复制、上传或删除任何真实用户 Vault / 生产数据库 / 真实备份目录。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const TEST_ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-arch001-scenario-'));
const CONTROL_DB = path.join(TEST_ROOT, 'control.sqlite');
const TENANT_DB = path.join(TEST_ROOT, 'tenant.sqlite');
const RESOURCE_DIR = path.join(TEST_ROOT, 'resources');
const BACKUP_DIR = path.join(TEST_ROOT, 'backups');
const MASTER_KEY_FILE = path.join(TEST_ROOT, 'master.key');
fs.mkdirSync(RESOURCE_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });
fs.writeFileSync(MASTER_KEY_FILE, randomBytes(32).toString('hex'), 'utf8');

process.env.SHINIAN_TEST_MODE = '1';
process.env.SHINIAN_TEST_ROOT = TEST_ROOT;
process.env.SHINIAN_CONTROL_DB = CONTROL_DB;
process.env.SHINIAN_TENANT_DB = TENANT_DB;
process.env.DATABASE_URL = TENANT_DB;
process.env.SHINIAN_RESOURCE_DIR = RESOURCE_DIR;
process.env.SHINIAN_BACKUP_DIR = BACKUP_DIR;
process.env.SHINIAN_MASTER_KEY_FILE = MASTER_KEY_FILE;

const dbMod = await import('../../src/db/db.ts');

export const tenant = dbMod.defaultTenant;
export const testRoot = TEST_ROOT;

/**
 * 业务数据访问必须发生在「已认证的请求」上下文里（`db.ts` 的 `currentTenant()` 会直接抛错）。
 * 这是防止跨租户串库的真实安全机制，测试不能绕过它——所以用官方给启动期任务留的
 * `runWithTenant()` 显式进入上下文，而不是把 `sqlite` 代理换成裸连接。
 */
export function runInTenant<T>(fn: () => T): T {
  return dbMod.runWithTenant(dbMod.defaultTenant, fn);
}

/**
 * 把**当前异步上下文**绑定到租户库（等价于服务端 `onRequest` 钩子里的做法）。
 * 用于在测试里用 Fastify `inject` 走真实 HTTP 链路：路由处理器是异步的，
 * 只有 `enterWith` 能让后续 await 链都留在同一租户上下文里。
 */
export function enterTenantContext(): void {
  dbMod.enterTenant(dbMod.defaultTenant);
}

/** 固定基准时间：场景必须可复现，禁止读真实时钟做断言。 */
export const NOW = Date.UTC(2026, 11, 14, 4, 0, 0);

export function closeHarness(): void {
  try {
    dbMod.closeAllDatabases();
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

/* ==========================================================================
 * 行构造器：按真实 NOT NULL 约束构造最小合法行
 * ========================================================================== */

export function captureRow(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    kind: 'thought',
    raw_text: `正文-${id}`,
    revision: 1,
    created_at: NOW,
    updated_at: NOW,
    archived_at: null,
    ...over,
  };
}

export function topicRow(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    title: `主题-${id}`,
    description: null,
    category: null,
    continue_note: null,
    exploring_question: null,
    next_attempt_id: null,
    next_attempt_cleared_reason: null,
    revision: 1,
    created_at: NOW,
    updated_at: NOW,
    archived_at: null,
    ...over,
  };
}

export function attemptRow(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    capture_id: null,
    topic_id: null,
    plan_id: null,
    plan_step_id: null,
    plan_revision: null,
    schedule_id: null,
    source_attempt_id: null,
    source_attempt_revision: null,
    step: `步骤-${id}`,
    state: 'todo',
    outcome: null,
    result_text: null,
    origin: 'manual',
    observed_at: null,
    revision: 1,
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}

export function scheduleRow(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    attempt_id: null,
    topic_id: null,
    plan_id: null,
    plan_step_id: null,
    title: `日程-${id}`,
    description: null,
    location: null,
    category: 'personal',
    all_day: 0,
    source: 'manual',
    protected: 0,
    recurrence_json: null,
    starts_at: NOW + 3_600_000,
    ends_at: NOW + 7_200_000,
    timezone: 'Asia/Shanghai',
    note: null,
    status: 'active',
    cancelled_at: null,
    revision: 1,
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}

export function diaryRow(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    // CHECK 约束：scope_type IN ('daily','weekly','monthly','topic_milestone')
    scope_type: 'daily',
    period_key: '2026-12-14',
    timezone: 'Asia/Shanghai',
    topic_id: null,
    status: 'user_confirmed',
    origin: 'manual',
    body_markdown: `日记正文-${id}`,
    user_reflection: '',
    ai_draft_json: null,
    synced_capture_id: null,
    has_stale_sources: 0,
    revision: 1,
    lock_version: 1,
    confirmed_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...over,
  };
}

/** 直接落库（模拟「本机已有数据」），绕过同步通道。 */
export function insertDirect(table: string, row: Record<string, unknown>): void {
  const cols = Object.keys(row);
  const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
  runInTenant(() => tenant.prepare(sql).run(...cols.map((col) => row[col] as never)));
}

export function rows(sql: string, ...params: unknown[]): Record<string, unknown>[] {
  return runInTenant(() => tenant.prepare(sql).all(...params as never[]) as Record<string, unknown>[]);
}

export function count(table: string, where = '', ...params: unknown[]): number {
  const sql = `SELECT COUNT(*) AS n FROM ${table}${where ? ` WHERE ${where}` : ''}`;
  const row = runInTenant(() => tenant.prepare(sql).get(...params as never[]) as { n: number } | undefined);
  return row?.n ?? 0;
}

/** 直接执行一条写语句（同样在租户上下文内）。 */
export function exec(sql: string, ...params: unknown[]): void {
  runInTenant(() => tenant.prepare(sql).run(...params as never[]));
}
