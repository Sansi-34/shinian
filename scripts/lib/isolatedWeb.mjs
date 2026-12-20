// 本地浏览器回归专用。所有数据库和密钥在单次运行的临时目录中生成。
// 仅身份、进程、端口和临时根全部匹配时允许测试继续。
import fs from 'node:fs';
import os from 'node:os';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = process.cwd();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  await exited;
}

export async function startIsolatedWeb(port, extraEnv = {}) {
  const APP_PORT = port;
  const BASE = `http://127.0.0.1:${APP_PORT}`;
  const TEMP_DIR = fs.realpathSync.native(os.tmpdir());
  const TEST_ROOT = fs.mkdtempSync(path.join(TEMP_DIR, 'shinian-v2-flows-'));
  const DB_PATH = path.join(TEST_ROOT, 'tenant.sqlite');
  const KEY_PATH = path.join(TEST_ROOT, 'master.key');
  const INSTANCE_ID = randomUUID();
  const ROOT_HASH = createHash('sha256').update(TEST_ROOT, 'utf8').digest('hex');

  function cleanup() {
    if (path.dirname(TEST_ROOT) === TEMP_DIR && fs.realpathSync.native(TEST_ROOT) === TEST_ROOT &&
        path.basename(TEST_ROOT).startsWith('shinian-v2-flows-')) {
      fs.rmSync(TEST_ROOT, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    }
  }
  let child;
  try {
    fs.writeFileSync(KEY_PATH, randomBytes(32).toString('hex'), { flag: 'wx' });
    child = spawn(process.execPath, ['--import', 'tsx', path.join(ROOT, 'src', 'server', 'index.ts')], {
      cwd: ROOT,
      windowsHide: true,
      env: {
        ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^SHINIAN_/i.test(k))),
        ...extraEnv,
        NODE_ENV: 'test',
        SHINIAN_TEST_MODE: '1',
        SHINIAN_TEST_INSTANCE_ID: INSTANCE_ID,
        SHINIAN_TEST_ROOT: TEST_ROOT,
        SHINIAN_TENANT_DB: DB_PATH,
        SHINIAN_CONTROL_DB: path.join(TEST_ROOT, 'control.sqlite'),
        SHINIAN_RESOURCE_DIR: path.join(TEST_ROOT, 'resources'),
        SHINIAN_BACKUP_DIR: path.join(TEST_ROOT, 'backups'),
        PORT: String(APP_PORT),
        HOST: '127.0.0.1',
        DATABASE_URL: DB_PATH,
        SHINIAN_MASTER_KEY_FILE: KEY_PATH,
        SHINIAN_AI_TIMEOUT_MS: '8000',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let logs = '';
    child.stdout.on('data', (d) => (logs += d.toString()));
    child.stderr.on('data', (d) => (logs += d.toString()));

    for (let i = 0; i < 80; i += 1) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      let r;
      try {
        r = await fetch(`${BASE}/__test/instance`, { redirect: 'manual', signal: AbortSignal.timeout(1000) });
      } catch {
        await sleep(200);
        continue;
      }
      const info = await r.json().catch(() => null);
      if (r.ok && info?.ok && info.service === 'shinian-test-server' && info.pid === child.pid &&
          info.instanceId === INSTANCE_ID && info.port === APP_PORT && info.testRootSha256 === ROOT_HASH) {
        return {
          base: BASE,
          getLogs: () => logs,
          async close() { await stopChild(child); cleanup(); },
        };
      }
      throw new Error('测试实例身份不符，拒绝继续。请检查端口占用。');
    }
    throw new Error('App server failed to start:\n' + logs);
  } catch (err) {
    await stopChild(child);
    cleanup();
    throw err;
  }
}
