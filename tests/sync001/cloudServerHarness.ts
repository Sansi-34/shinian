/**
 * SYNC-ENGINE-001 测试用独立云端拾念进程夹具（仅在临时隔离目录运行，绝不触碰真实 db/）。
 * 启动 Web 模式 Core（port: 0），创建读写 Token 与只读 Token，在 stdout 输出 READY JSON 行。
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = process.env.SYNC_HARNESS_ROOT!;
const controlDb = path.join(rootDir, 'control.sqlite');
const tenantDb = path.join(rootDir, 'tenant.sqlite');
const resourceDir = path.join(rootDir, 'resources');
const backupDir = path.join(rootDir, 'backups');
const masterKeyFile = path.join(rootDir, 'master.key');

fs.mkdirSync(resourceDir, { recursive: true });
fs.mkdirSync(backupDir, { recursive: true });
fs.writeFileSync(masterKeyFile, randomBytes(32).toString('hex'), 'utf8');

process.env.SHINIAN_TEST_MODE = '1';
process.env.SHINIAN_TEST_ROOT = rootDir;
process.env.SHINIAN_CONTROL_DB = controlDb;
process.env.SHINIAN_TENANT_DB = tenantDb;
process.env.DATABASE_URL = tenantDb;
process.env.SHINIAN_RESOURCE_DIR = resourceDir;
process.env.SHINIAN_BACKUP_DIR = backupDir;
process.env.SHINIAN_MASTER_KEY_FILE = masterKeyFile;
process.env.SHINIAN_OWNER_USERNAME = 'cloud_owner';
process.env.SHINIAN_OWNER_PASSWORD = 'Cloud_Sync_Password_2026!';

const runtimeState = await import('../../src/core/runtimeState.ts');
runtimeState.suppressCoreAutostart();

const dbMod = await import('../../src/db/db.ts');
const serverMod = await import('../../src/server/index.ts');
const agentTokens = await import('../../src/server/agentTokenService.ts');

const core = await serverMod.createApp({
  runtimeMode: 'web',
  host: '127.0.0.1',
  port: 0,
  clientDir: null,
  database: {
    controlDbPath: controlDb,
    tenantDbPath: tenantDb,
    resourceDir,
    backupDir,
    migrationsDir: dbMod.tenantMigrationsDir,
    controlMigrationsDir: dbMod.controlMigrationsDir,
    keyProvider: null,
  },
});

const { rwToken, roToken } = dbMod.runWithTenant(dbMod.defaultTenant, () => {
  // 预置一条升级前/首次同步前云端已有旧笔记
  const now = Date.now();
  dbMod.sqlite
    .prepare(
      `INSERT INTO captures (id, raw_text, kind, revision, archived_at, created_at, updated_at)
       VALUES (?, ?, 'thought', 1, NULL, ?, ?)`,
    )
    .run('cap-cloud-seed-1', '# 云端历史笔记\n\n这是桌面端绑定同步之前就存在于云端的老文章。', now, now);

  const rw = agentTokens.createAgentToken({
    name: 'Cloud Sync Full',
    // ARCH-001B B3：同步是独立的「设备复制」能力，必须显式授予 sync；
    // 只给 read/write/delete 的令牌不再能当同步设备用（这正是本轮修复的权限边界）。
    scopes: ['read', 'write', 'delete', 'sync'],
  });
  const ro = agentTokens.createAgentToken({
    name: 'Cloud Sync ReadOnly',
    // 只读设备：可以拉取，永远推不上去（push 还需要 write）
    scopes: ['read', 'sync'],
  });
  return { rwToken: rw.secretToken, roToken: ro.secretToken };
});

process.stdout.write(`READY ${JSON.stringify({ port: core.port, rwToken, roToken })}\n`);

const shutdown = async () => {
  try {
    await core.close();
  } catch {
    /* ignore */
  }
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
