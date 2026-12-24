/**
 * isolatedWeb 测试套件共享无副作用合成夹具。
 *
 * 严格无副作用：仅在平台批准临时锚点内新建临时目录与内存模拟子进程，绝不读写仓库真实数据库。
 */
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveApprovedTempBase } from '../../scripts/lib/isolatedWeb.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WORKTREE_ROOT = path.resolve(HERE, '..', '..');

/** 在已校验的可信系统临时基目录内创建单次测试专用合成工作区，结束后安全清理。 */
export function withTempSandbox(prefix, fn) {
  const approvedBase = resolveApprovedTempBase({ repoRoot: WORKTREE_ROOT });
  const sandboxDir = fs.realpathSync.native(fs.mkdtempSync(path.join(approvedBase, prefix)));
  const cleanup = () => {
    fs.rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  };
  return Promise.resolve()
    .then(() => fn(sandboxDir, approvedBase))
    .finally(cleanup);
}

/** 构造一个完整的合成仓库目录（含必需源码、src/db、合成脏数据与合成 node_modules）。 */
export function createSyntheticRepo(baseDir, { includeDirtyFiles = true, includeSymlinkInSrc = false } = {}) {
  const repoDir = path.join(baseDir, 'synthetic-repo');
  const write = (rel, content = '// synthetic\n') => {
    const full = path.join(repoDir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  };

  write('package.json', JSON.stringify({ name: 'synthetic-shinian', type: 'module' }));
  write('tsconfig.json', JSON.stringify({ compilerOptions: { strict: true } }));
  write('src/server/index.ts', "import { db } from '../db/db';\nexport const ok = Boolean(db);\n");
  write('src/db/db.ts', 'export const db = {};\n');
  write('src/db/schema.ts', 'export const schema = {};\n');
  write('src/db/dataPaths.ts', 'export const dataPaths = {};\n');
  write('src/client/app.tsx', 'export const App = () => null;\n');
  write('drizzle/migrations/0001_init.sql', 'SELECT 1;\n');
  write('drizzle/expected-migration-resources.json', '{"version":1}\n');
  write('dist/client/index.html', '<!doctype html><html><body>ok</body></html>\n');
  write('dist/client/assets/app.js', 'console.log("ok");\n');
  write('dist/client/manifest.webmanifest', '{"name":"test"}\n');

  // 合成 node_modules（含哨兵文件验证清理绝不穿透删除宿主 node_modules）
  write('node_modules/sentinel-pkg/index.js', 'export const SENTINEL = "MUST_SURVIVE";\n');

  if (includeDirtyFiles) {
    // 顶层禁止目录与敏感文件
    write('db/shinian.sqlite', 'REAL_DB_MUST_NOT_COPY');
    write('db/shinian.sqlite-wal', 'REAL_WAL_MUST_NOT_COPY');
    write('db/control.sqlite', 'REAL_CTRL_MUST_NOT_COPY');
    write('db/master.key', 'SECRET_MASTER_KEY');
    write('backups/backup-2026.sqlite', 'REAL_BACKUP_MUST_NOT_COPY');
    write('output/report.json', '{"private":true}');
    write('release/installer.exe', 'BINARY');
    write('.env', 'OPENAI_API_KEY=sk-secret');
    write('.env.local', 'SHINIAN_OWNER_PASSWORD=secret');
    write('master.key', 'ROOT_KEY');

    // 故意混入 src/db/ 与 src/ 内部的敏感/数据库/日志/未知扩展名文件
    write('src/db/rogue.sqlite', 'SQLITE_IN_SRC_DB');
    write('src/db/rogue.sqlite-wal', 'WAL_IN_SRC_DB');
    write('src/db/rogue.sqlite-shm', 'SHM_IN_SRC_DB');
    write('src/db/legacy.db', 'DB_IN_SRC_DB');
    write('src/db/master.key', 'KEY_IN_SRC_DB');
    write('src/db/.env.local', 'ENV_IN_SRC_DB');
    write('src/db/debug.log', 'LOG_IN_SRC_DB');
    write('src/db/payload.bin', 'UNKNOWN_EXT_IN_SRC_DB');
    write('src/server/private.pem', 'PEM_IN_SERVER');
    write('drizzle/leak.sqlite', 'SQLITE_IN_DRIZZLE');
    write('dist/client/leak.key', 'KEY_IN_DIST');
  }

  if (includeSymlinkInSrc) {
    const outsideDir = path.join(baseDir, 'outside-secret');
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(outsideDir, 'secret.ts'), 'export const leak = true;\n', 'utf8');
    const linkPath = path.join(repoDir, 'src', 'db', 'linked-dir');
    fs.symlinkSync(outsideDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  }

  return repoDir;
}

/** 构造可控的无副作用模拟子进程句柄（零真实 OS 进程创建）。 */
export function createMockChild(pid, {
  exitOnKill = true,
  exitOnForceKill = true,
  killDelayMs = 0,
  forceKillDelayMs = 0,
} = {}) {
  const emitter = new EventEmitter();
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = Object.assign(emitter, {
    pid,
    exitCode: null,
    signalCode: null,
    stdout,
    stderr,
    killCalls: [],
    alive: true,
    markExited(code = 0, signal = null) {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.exitCode = code;
      child.signalCode = signal;
      child.alive = false;
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    },
    kill(signal = 'SIGTERM') {
      child.killCalls.push(signal);
      if (signal === 'SIGKILL') {
        if (!exitOnForceKill) return true;
        if (forceKillDelayMs <= 0) child.markExited(null, 'SIGKILL');
        else setTimeout(() => child.markExited(null, 'SIGKILL'), forceKillDelayMs).unref?.();
        return true;
      }
      if (!exitOnKill) return true;
      if (killDelayMs <= 0) child.markExited(0, signal);
      else setTimeout(() => child.markExited(0, signal), killDelayMs).unref?.();
      return true;
    },
  });
  return child;
}

/** 构造模拟 /__test/instance 响应函数，根据最近一次 spawn 传入的 env 返回匹配身份。 */
export function makeMatchingFetch(getLatestSpawnRecord, { delayMs = 0, onRequest = null } = {}) {
  return async (url, init = {}) => {
    if (onRequest) onRequest(url, init);
    if (delayMs > 0) {
      await new Promise((resolve, reject) => {
        if (init.signal?.aborted) {
          reject(new Error('Aborted'));
          return;
        }
        const timer = setTimeout(resolve, delayMs);
        timer.unref?.();
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('Aborted'));
        }, { once: true });
      });
    }
    const rec = getLatestSpawnRecord();
    const env = rec.options.env;
    const rootHash = createHash('sha256').update(env.SHINIAN_TEST_ROOT, 'utf8').digest('hex');
    const port = Number(env.PORT);
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true,
          service: 'shinian-test-server',
          pid: rec.child.pid,
          instanceId: env.SHINIAN_TEST_INSTANCE_ID,
          port,
          testRootSha256: rootHash,
        };
      },
    };
  };
}

/** 构造带有生产凭据、代理和外部配置污染的合成来源环境（保留必需 OS 身份变量）。 */
export function makePoisonedSourceEnv(overrides = {}) {
  const base = {};
  for (const key of [
    'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'PATH', 'PATHEXT',
    'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
    'OS', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'COMPUTERNAME',
    'USERNAME', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
    'SYSTEMDRIVE', 'PSMODULEPATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'SHELL', 'TERM',
  ]) {
    if (process.env[key] !== undefined) base[key] = process.env[key];
  }
  const approvedBase = resolveApprovedTempBase({ repoRoot: WORKTREE_ROOT });
  if (process.platform === 'win32') {
    base.TEMP = approvedBase;
    base.TMP = approvedBase;
    // 故意在 Windows 宿主注入外部 TMPDIR，验证三类子进程均将其覆写隔离到 dataRoot 内
    base.TMPDIR = 'D:\\evil-host-tmpdir';
  } else {
    base.TMPDIR = approvedBase;
  }

  return {
    ...base,
    // 生产模型/外部密钥
    OPENAI_API_KEY: 'sk-synth-openai-do-not-leak',
    ANTHROPIC_API_KEY: 'sk-synth-anthropic-do-not-leak',
    DEEPSEEK_API_KEY: 'sk-synth-deepseek-do-not-leak',
    AZURE_OPENAI_KEY: 'synth-azure-key',
    MY_SERVICE_API_KEY: 'synth-generic-api-key',
    HF_TOKEN: 'hf_synth_token',
    GITHUB_TOKEN: 'ghp_synth_token',
    // 外部代理
    HTTP_PROXY: 'http://127.0.0.1:9999',
    HTTPS_PROXY: 'http://127.0.0.1:9999',
    ALL_PROXY: 'socks5://127.0.0.1:9998',
    FTP_PROXY: 'http://127.0.0.1:9997',
    http_proxy: 'http://127.0.0.1:9999',
    https_proxy: 'http://127.0.0.1:9999',
    // 外部生产数据库与 SHINIAN_* 配置
    DATABASE_URL: 'D:\\prod\\shinian.sqlite',
    SHINIAN_TENANT_DB: 'D:\\prod\\shinian.sqlite',
    SHINIAN_CONTROL_DB: 'D:\\prod\\control.sqlite',
    SHINIAN_MASTER_KEY_FILE: 'D:\\prod\\master.key',
    SHINIAN_CHROME: 'C:\\Synthetic\\Chrome\\chrome.exe',
    CUSTOM_PRIVATE_VAR: 'must-not-enter-child',
    ...overrides,
  };
}
