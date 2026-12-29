// 每个测试文件由 node:test 在独立进程启动，控制库、租户库和密钥均位于临时目录。
import { after } from 'node:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

const TMP_BASE = fs.realpathSync.native(os.tmpdir());
const CLOUD_ROOT = fs.mkdtempSync(path.join(TMP_BASE, 'shinian-sync-cloud-'));
const DESKTOP_ROOT = fs.mkdtempSync(path.join(TMP_BASE, 'shinian-sync-desktop-'));

const SHINIAN_DIR = path.join(DESKTOP_ROOT, '.shinian');
const CONTROL_DB = path.join(SHINIAN_DIR, 'control.sqlite');
const TENANT_DB = path.join(SHINIAN_DIR, 'tenant.sqlite');
const RESOURCE_DIR = path.join(SHINIAN_DIR, 'attachments');
const BACKUP_DIR = path.join(SHINIAN_DIR, 'backups');
const MASTER_KEY_FILE = path.join(DESKTOP_ROOT, 'master.key');
const DESKTOP_TOKEN = randomBytes(32).toString('hex');
const MASTER_KEY_BUF = randomBytes(32);
const MASTER_FINGERPRINT = `mk1:${createHash('sha256').update(MASTER_KEY_BUF).digest('hex')}`;

fs.mkdirSync(RESOURCE_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });
fs.writeFileSync(MASTER_KEY_FILE, MASTER_KEY_BUF.toString('hex'), 'utf8');
fs.writeFileSync(
  path.join(SHINIAN_DIR, 'vault.json'),
  JSON.stringify(
    {
      vaultId: randomUUID(),
      formatVersion: 1,
      schemaVersion: 1,
      masterKeyFingerprint: MASTER_FINGERPRINT,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isSyncFolder: false,
      writtenBy: 'shinian-desktop-sync-test',
    },
    null,
    2,
  ),
  'utf8',
);

process.env.SHINIAN_TEST_MODE = '1';
process.env.SHINIAN_TEST_ROOT = DESKTOP_ROOT;
process.env.SHINIAN_CONTROL_DB = CONTROL_DB;
process.env.SHINIAN_TENANT_DB = TENANT_DB;
process.env.DATABASE_URL = TENANT_DB;
process.env.SHINIAN_RESOURCE_DIR = RESOURCE_DIR;
process.env.SHINIAN_BACKUP_DIR = BACKUP_DIR;
process.env.SHINIAN_MASTER_KEY_FILE = MASTER_KEY_FILE;

const runtimeState = await import('../../src/core/runtimeState.ts');
runtimeState.suppressCoreAutostart();
const dbMod = await import('../../src/db/db.ts');
const serverMod = await import('../../src/server/index.ts');

let cloudProc: ChildProcess | null = null;
let cloudBaseUrl = '';
let cloudRwToken = '';
let cloudRoToken = '';

let desktopCore: Awaited<ReturnType<typeof serverMod.createApp>>;
let desktopBaseUrl = '';

function desktopHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'X-Shinian-Desktop-Token': DESKTOP_TOKEN,
    'Content-Type': 'application/json',
    ...extra,
  };
}

function bearerHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

function startCloudHarness(): Promise<{ port: number; rwToken: string; roToken: string }> {
  return new Promise((resolve, reject) => {
    const harnessPath = path.join(REPO_ROOT, 'tests', 'sync001', 'cloudServerHarness.ts');
    const child = spawn(process.execPath, ['--import', 'tsx', harnessPath], {
      cwd: REPO_ROOT,
      env: { ...process.env, SYNC_HARNESS_ROOT: CLOUD_ROOT, SHINIAN_REQUIRE_LOGIN: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    cloudProc = child;

    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`云端测试夹具启动超时。stderr=${stderrBuf}`));
    }, 25_000);

    child.stdout?.on('data', (chunk) => {
      stdoutBuf += String(chunk);
      for (const line of stdoutBuf.split(/\r?\n/)) {
        if (line.startsWith('READY ')) {
          clearTimeout(timer);
          resolve(JSON.parse(line.slice(6)));
          return;
        }
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderrBuf += String(chunk);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`云端测试夹具提前退出 code=${code} stderr=${stderrBuf}`));
    });
  });
}

export async function startDualServerFixture() {
  const cloud = await startCloudHarness();
  cloudBaseUrl = `http://127.0.0.1:${cloud.port}`;
  cloudRwToken = cloud.rwToken;
  cloudRoToken = cloud.roToken;

  desktopCore = await serverMod.createApp({
    runtimeMode: 'desktop',
    desktopToken: DESKTOP_TOKEN,
    offlineOnly: false,
    host: '127.0.0.1',
    port: 0,
    clientDir: null,
    database: {
      controlDbPath: CONTROL_DB,
      tenantDbPath: TENANT_DB,
      resourceDir: RESOURCE_DIR,
      backupDir: BACKUP_DIR,
      migrationsDir: dbMod.tenantMigrationsDir,
      controlMigrationsDir: dbMod.controlMigrationsDir,
      keyProvider: {
        getMasterKey: () => Buffer.from(MASTER_KEY_BUF),
        getMasterKeyFingerprint: () => MASTER_FINGERPRINT,
      },
    },
  });
  desktopBaseUrl = `http://127.0.0.1:${desktopCore.port}`;
}

after(async () => {
  try {
    await desktopCore?.close();
  } catch {
    /* ignore */
  }
  if (cloudProc && !cloudProc.killed) {
    cloudProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!cloudProc.killed) cloudProc.kill('SIGKILL');
  }
  for (const dir of [CLOUD_ROOT, DESKTOP_ROOT]) {
    try {
      const target = fs.realpathSync.native(dir);
      if (path.dirname(target) !== TMP_BASE || !/^shinian-sync-(cloud|desktop)-/.test(path.basename(target))) continue;
      fs.rmSync(target, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

export {
  REPO_ROOT, DESKTOP_TOKEN, cloudBaseUrl, cloudRwToken, cloudRoToken, desktopCore,
  desktopBaseUrl, desktopHeaders, bearerHeaders, dbMod,
};
