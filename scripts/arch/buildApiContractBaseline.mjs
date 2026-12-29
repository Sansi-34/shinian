/**
 * SHINIAN-ARCH-001D · 生成 API 契约基线（`docs/architecture/baseline/api-contract.json`）。
 *
 * 为什么需要一个"真实注册"的基线：契约覆盖率只有在**对着真实注册的路由**统计时才有意义。
 * 手抄一份端点清单必然会与代码漂移，于是"覆盖率 100%"变成一句自我感觉良好的空话。
 *
 * 做法：在隔离临时目录里真正装配一次服务器（`createApp`），让 Fastify 的 `onRoute`
 * 钩子把每条 `/api/*` 路由写进 `apiCatalog`，然后读取统计。
 * 整个过程不联网、不碰真实 Vault、不监听外部地址。
 *
 * 用法：`npm run arch:contract`
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const repoRoot = process.cwd();
const outPath = path.join(repoRoot, 'docs', 'architecture', 'baseline', 'api-contract.json');

const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-api-contract-'));
const shinianDir = path.join(tmpRoot, '.shinian');
fs.mkdirSync(shinianDir, { recursive: true });

process.env.SHINIAN_HOME = shinianDir;
process.env.SHINIAN_CONTROL_DB = path.join(shinianDir, 'control.sqlite');
process.env.SHINIAN_TENANT_DB = path.join(shinianDir, 'tenant.sqlite');
// 契约统计不需要外部网络；显式离线，避免任何出站尝试。
process.env.SHINIAN_OFFLINE_ONLY = '1';
process.env.SHINIAN_SUPPRESS_CORE_AUTOSTART = '1';
process.env.SHINIAN_TEST_MODE = '1';
process.env.SHINIAN_TEST_ROOT = tmpRoot;
process.env.SHINIAN_RESOURCE_DIR = path.join(shinianDir, 'attachments');
process.env.SHINIAN_BACKUP_DIR = path.join(shinianDir, 'backups');
process.env.SHINIAN_MASTER_KEY_FILE = path.join(tmpRoot, 'master.key');
process.env.DATABASE_URL = process.env.SHINIAN_TENANT_DB;
process.env.SHINIAN_OWNER_USERNAME = 'contract_owner';
process.env.SHINIAN_OWNER_PASSWORD = 'Contract_Probe_Password_2026!';

const db = await import('../../src/db/db.ts');
const apiCatalog = await import('../../src/server/apiCatalog.ts');
const appMod = await import('../../src/server/app.ts');

const core = await appMod.createApp({
  runtimeMode: 'web',
  host: '127.0.0.1',
  port: 0,
  clientDir: path.join(repoRoot, 'dist', 'client'),
  database: {
    controlDbPath: process.env.SHINIAN_CONTROL_DB,
    tenantDbPath: process.env.SHINIAN_TENANT_DB,
    resourceDir: path.join(shinianDir, 'attachments'),
    backupDir: path.join(shinianDir, 'backups'),
    migrationsDir: path.join(repoRoot, 'drizzle', 'migrations'),
    controlMigrationsDir: path.join(repoRoot, 'drizzle', 'control-migrations'),
    busyTimeoutMs: 5000,
    keyProvider: null,
    masterKey: randomBytes(32),
  },
});

const stats = apiCatalog.catalogStats();
const paths = apiCatalog.buildOpenApiPaths();

const operations = [];
for (const [url, methods] of Object.entries(paths)) {
  for (const [method, operation] of Object.entries(methods)) {
    const op = operation;
    const implementation = op['x-implementation'];
    const legacyUntyped = implementation === 'legacy-untyped';
    operations.push({
      path: url,
      method: method.toUpperCase(),
      typed: !legacyUntyped,
      legacyUntyped,
      // 有真实 schema 才算 typed：这里显式记录依据，避免"空 schema 刷分"。
      hasRequestBodySchema: Boolean(op.requestBody),
      hasParameterSchema: Array.isArray(op.parameters) && op.parameters.length > 0,
    });
  }
}

operations.sort((a, b) => (a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path)));

const manifest = {
  schemaVersion: 1,
  generatedBy: 'scripts/arch/buildApiContractBaseline.mjs',
  note: '契约基线：typed / legacy-untyped 数量只允许「变好」。新增接口必须带真实输入输出与身份声明；不得用空 schema 或宽泛 any 提高覆盖率。',
  total: stats.total,
  typedCount: stats.typed,
  legacyUntypedCount: stats.legacy,
  coverage: stats.total === 0 ? 0 : Number((stats.typed / stats.total).toFixed(4)),
  operations,
};

fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

await core.close().catch(() => {});
try {
  db.closeAllDatabases();
} catch {
  /* ignore */
}
fs.rmSync(tmpRoot, { recursive: true, force: true });

console.log(
  `[arch:contract] 已写入 ${path.relative(repoRoot, outPath)}（总 ${String(stats.total)} / 有类型 ${String(stats.typed)} / 未类型 ${String(stats.legacy)} / 覆盖率 ${(manifest.coverage * 100).toFixed(1)}%）`,
);
process.exit(0);
