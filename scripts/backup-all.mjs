#!/usr/bin/env node
/**
 * 多库一致性备份：控制库（账号/会话）+ 全部租户库（业务数据）一次成套。
 *
 * 为什么需要它：P1 之后账号与会话在 db/control.sqlite，业务数据在租户库，
 * 原有的 scripts/backup.mjs 只备份一个文件，单独用它得不到完整、可恢复的备份集。
 *
 * 用法：
 *   node scripts/backup-all.mjs [--out <目录>]
 * 默认输出到 backups/all-YYYYMMDD-HHmmss/
 *
 * 安全取舍：**不把主密钥复制进备份目录**（避免密钥与数据同处一地），
 * 只记录主密钥路径与 sha256，便于恢复时确认用的是同一把钥匙。
 */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function resolveSet() {
  const controlEnv = process.env.SHINIAN_CONTROL_DB;
  const control = controlEnv ? path.resolve(controlEnv) : path.join(ROOT, 'db', 'control.sqlite');

  const tenantEnv = process.env.SHINIAN_TENANT_DB ?? process.env.DATABASE_URL;
  const primaryTenant = tenantEnv ? path.resolve(tenantEnv) : path.join(ROOT, 'db', 'shinian.sqlite');

  const tenants = new Set([primaryTenant]);
  // P2 起每账号一个库，一并纳入。
  const tenantsDir = path.join(ROOT, 'db', 'tenants');
  if (fs.existsSync(tenantsDir)) {
    for (const name of fs.readdirSync(tenantsDir)) {
      if (name.endsWith('.sqlite')) tenants.add(path.join(tenantsDir, name));
    }
  }
  return { control, tenants: [...tenants] };
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * 把 WAL 快照收敛成单个可独立还原的文件（与 scripts/backup.mjs 的做法一致）。
 * journal_mode=DELETE 会先 checkpoint 再移除 WAL，不会丢数据。
 */
function normalizeToSingleFile(filePath) {
  let db;
  try {
    db = new Database(filePath);
    db.pragma('journal_mode = DELETE', { simple: true });
  } finally {
    if (db) db.close();
    for (const suffix of ['-wal', '-shm']) {
      try {
        fs.rmSync(filePath + suffix, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

function inspect(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const integrity = db.pragma('integrity_check')[0]?.integrity_check;
    const fkViolations = db.pragma('foreign_key_check').length;
    const migrations = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_migrations'")
      .get()
      ? db.prepare('SELECT count(*) AS c FROM _migrations').get().c
      : null;
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> '_migrations' ORDER BY name")
      .all()
      .map((r) => r.name);
    return { integrity, fkViolations, migrations, tableCount: tables.length, tables };
  } finally {
    db.close();
  }
}

async function backupOne(sourceFile, destDir) {
  if (!fs.existsSync(sourceFile)) return { file: sourceFile, skipped: '文件不存在' };
  const source = new Database(sourceFile, { readonly: true, fileMustExist: true });
  const dest = path.join(destDir, path.basename(sourceFile));
  try {
    // WAL 模式下先固定只读快照，避免持续写入时 backup 反复重启。
    source.exec('BEGIN');
    source.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    const result = await source.backup(dest);
    source.exec('COMMIT');
    // 收敛成单文件后再校验，避免备份目录里残留 -shm/-wal。
    normalizeToSingleFile(dest);
    const info = inspect(dest);
    const ok = info.integrity === 'ok' && info.fkViolations === 0;
    return {
      file: sourceFile,
      snapshot: dest,
      pages: result.totalPages,
      bytes: fs.statSync(dest).size,
      sha256: sha256(dest),
      ...info,
      ok,
    };
  } finally {
    source.close();
  }
}

async function main() {
  const outDir = path.resolve(arg('out') ?? path.join(ROOT, 'backups', `all-${stamp()}`));
  const { control, tenants } = resolveSet();

  if (!fs.existsSync(control)) {
    throw new Error(
      `控制库不存在：${control}\n如果这是旧部署尚未启用控制库，请先启动一次服务完成迁移，再执行本脚本。`,
    );
  }

  const dbDir = path.join(outDir, 'db');
  fs.mkdirSync(dbDir, { recursive: true });

  console.error(`[backup-all] 控制库: ${control}`);
  console.error(`[backup-all] 租户库: ${tenants.join(', ')}`);

  const controlResult = await backupOne(control, dbDir);
  console.error(`[backup-all] 控制库快照完成（${controlResult.pages} 页）`);

  const tenantResults = [];
  for (const tenant of tenants) {
    const result = await backupOne(tenant, dbDir);
    if (result.skipped) {
      console.error(`[backup-all] 跳过 ${tenant}：${result.skipped}`);
    } else {
      console.error(`[backup-all] 租户库快照完成 ${path.basename(tenant)}（${result.pages} 页）`);
    }
    tenantResults.push(result);
  }

  const keyPath = process.env.SHINIAN_MASTER_KEY_FILE
    ? path.resolve(process.env.SHINIAN_MASTER_KEY_FILE)
    : path.join(ROOT, 'db', 'master.key');
  const keyPresent = fs.existsSync(keyPath);

  const manifest = {
    createdAt: new Date().toISOString(),
    host: process.env.COMPUTERNAME ?? null,
    control: controlResult,
    tenants: tenantResults,
    masterKey: keyPresent
      ? { path: keyPath, sha256: sha256(keyPath), note: '密钥不复制进备份目录，恢复时必须使用同一文件' }
      : { path: keyPath, sha256: null, note: '主密钥缺失：已保存的 AI API Key 将无法解密' },
    restoreHint: '停止服务 → 用本目录 db/ 下的文件覆盖对应位置 → 使用同一主密钥重启服务（迁移会自动补齐）。',
  };
  fs.writeFileSync(path.join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const failures = [];
  if (!controlResult.ok) failures.push(`控制库校验未通过: ${controlResult.integrity}, fk=${controlResult.fkViolations}`);
  for (const result of tenantResults) {
    if (result.skipped) continue;
    if (!result.ok) failures.push(`${path.basename(result.file)} 校验未通过: ${result.integrity}, fk=${result.fkViolations}`);
  }
  if (failures.length > 0) {
    for (const line of failures) console.error(`[backup-all] FAIL ${line}`);
    process.exitCode = 1;
    return;
  }

  console.error(
    `[backup-all] 校验通过：控制库 1 个 + 租户库 ${tenantResults.filter((r) => !r.skipped).length} 个，` +
      'integrity_check=ok，foreign_key_check 无错误。',
  );
  console.error(
    keyPresent
      ? `[backup-all] 注意：目录内含全部业务数据，请妥善保护；主密钥 ${keyPath} 未复制，需另行保管。`
      : '[backup-all] 警告：未找到主密钥文件。',
  );
  process.stdout.write(`${outDir}\n`);
}

main().catch((err) => {
  console.error(`[backup-all] 失败: ${err.message}`);
  process.exitCode = 1;
});
