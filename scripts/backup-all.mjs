#!/usr/bin/env node
/**
 * 拾念 SHINIAN —— 全量一致性备份（P0-02）
 *
 * 与旧版的差别（为什么改）：
 *  1. 旧版只打包 SQLite，资料原件（SHINIAN_RESOURCE_DIR 下的 PDF）完全不在备份集里，
 *     恢复后 resources.file_ref 指向一个不存在的文件，exit 却是 0（AUDIT-009B P0-02）。
 *     现在：附件的字节、sha256、以及「资料行 → 附件文件」的对应关系都进清单，
 *     并且逐个与业务库快照里记录的 content_hash 比对；缺件/不一致 → 清单标记
 *     incomplete 且退出码非 0，绝不谎报成功。
 *  2. 旧版 manifest 只有路径和整库 sha256，没有格式版本、没有逐文件哈希、
 *     没有密钥指纹。现在有 manifestFormat / 应用版本 / 库版本 / 逐文件 sha256 / 密钥指纹。
 *  3. 主密钥默认**不**打包（只写指纹）。加 --include-master-key 才复制，并在清单里显式标注。
 *  4. 清单自洽自检：附件文件条目 ↔ 「资料 → 附件」对应关系必须一一对应，业务库资料行数
 *     必须等于清单资料条目数；任何一项对不上都记入 failures（防止「循环跑完就算数」的假完整）。
 *     没有本地原件的资料（text/url/github）也会进清单，标记 no_attachment，不再被静默丢掉。
 *     有原件但库内 content_hash 为空 = 无法证明文件与记录对应 → 同样判为不完整。
 *
 * 一致性机制（避免「备份成功但内容不一致」）：
 *  - 每个 SQLite 用 better-sqlite3 的在线备份 API 在只读事务里取快照（WAL 安全），
 *    再把快照副本收敛成单文件并跑 integrity_check / foreign_key_check。
 *  - 附件不是「按目录盲拷」：先取业务库快照，再从快照的 resources 行里读出 file_ref，
 *    逐个复制并断言 sha256(文件) === 快照里的 content_hash。相等才说明「这一份附件
 *    就是这一份数据库快照记录的那一份原件」，即数据库与附件是对齐的恢复点。
 *  - 跨库（控制库 / 业务库）无法用单个 SQLite 事务覆盖，按 control → tenant 顺序取快照，
 *    间隔通常只有毫秒级；清单里记录每个库各自的快照时间，恢复端按库独立校验。
 *
 * ⚠ 停机前提（REAUDIT-009C-01 §4 固化的正式口径，详见 docs/backup-restore.md）：
 *  正式支持范围 = **停止应用服务及其后台写入（或等价的全局写入冻结）之后**才执行完整备份。
 *  未冻结的在线备份**不承诺**「控制库与业务库落在同一恢复点」：反例已被独立复审实测——
 *  控制库快照完成、业务库快照开始前暂停进程，通过真实 API 新写入的会话与念头只落进业务库，
 *  控制库快照里没有，包却仍然 exit 0 / status=complete。
 *
 *  因此本脚本把两件事分开报告，绝不混为一谈：
 *   - 文件完整性（integrity_check / foreign_key_check / 逐文件 sha256 / 附件哈希对齐）：
 *     由清单的 integrity、files、resources 保证，本脚本能做到。
 *   - 跨数据库一致性（两个库是不是同一时间点）：只有停机冻结后才成立；清单的
 *     consistency.status / consistency.sameRestorePointGuaranteed 如实记录，不谎报。
 *
 *  三种运行模式：
 *   --offline（别名 --frozen）：声明「应用服务与后台写入已停止」。这是正式灾备口径。
 *       若探针仍观察到写入，视为前提不成立 → 拒绝（退出码 2），不给出正式恢复点承诺。
 *       未观察到写入 → consistency.status = stop-the-world-verified。
 *   --online：显式接受「在线快照、可能跨库混合时点」，清单标注 mixed-point-in-time-*。
 *   两个都不加（默认）：自动判断。探针在预检或快照窗口里观察到写入 → 拒绝（退出码 2），
 *       并提示改用 --offline（正式口径）或 --online（明确接受在线快照）。
 *
 *  写入活动探针（只读、不改数据）：在长连接上取 PRAGMA data_version（其它连接一提交就变）
 *  + -wal 字节数增长（只认增长，checkpoint 收缩不算写入）。它是证伪式检测：报出变化就是
 *  确证有提交发生；没报出**不等于**证明「没有写入者」，所以只有 --offline 才承诺同一恢复点。
 *
 * 用法：
 *   node scripts/backup-all.mjs [--offline|--frozen|--online] [--out <目录>] [--control <控制库>]
 *        [--tenant <业务库>]... [--resource-dir <资料目录>] [--key-file <主密钥>]
 *        [--include-master-key] [--label <标签>] [--probe-ms <毫秒>]
 *
 * 环境变量（不传参数时使用，与运行中的应用保持一致）：
 *   SHINIAN_CONTROL_DB / SHINIAN_TENANT_DB / DATABASE_URL / SHINIAN_RESOURCE_DIR / SHINIAN_MASTER_KEY_FILE
 *
 * 测试隔离（SHINIAN_TEST_ROOT）：设置后进入测试模式，要求 --out/--control/--tenant/
 *   --resource-dir/--key-file 全部显式给出，且每个路径按符号链接、Windows 目录联接解析后的
 *   真实位置必须落在该临时根内，并且不得指向仓库默认的 db/、backups/。任何一项不满足 →
 *   在创建目录之前立即失败（退出码 3）。
 *
 * 输出：
 *   stdout 只有一行：备份目录绝对路径（成功时；被拒绝或失败时为空）。
 *   stderr：过程日志、停机前提与一致性限制的醒目提示、警告。
 * 退出码：
 *   0 = 完整备份，且本次没有触发一致性拒绝
 *   1 = 失败或清单不完整（缺件 / 哈希不一致 / 完整性检查失败）
 *   2 = 拒绝：前提不安全（检测到运行中写入者 / 声明停机但与观察到的事实矛盾）
 *   3 = 拒绝：测试隔离越界（路径跑出临时根、或回退到仓库真实数据目录）
 */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MISSING_TEST_ROOT_CAUSE,
  TestIsolationError,
  assertNoSymlinkOrJunctionInChain,
  assertSafeOutputDirAvailable,
  createExclusiveOutputDir,
  isDirectRun as isDirectRunModule,
  isInsidePath,
  isTestMode,
  mkdirChainSafe,
  resolveCanonicalPathStrict,
  resolveTestRootStrict,
  resolveVerifiedChildPath,
  validatePathForIsolation,
} from './lib/testIsolation.mjs';
import { enforceEntryGate } from './lib/testCommandGate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_FORMAT = 2;
/** 主密钥指纹域分隔串：与明文密钥不可互推，只用来确认「是不是同一把钥匙」。 */
const MASTER_KEY_FP_PREFIX = 'shinian:master-key:v1:';

/** 正式灾备口径原文：清单与 stderr 都用同一句，避免两处措辞漂移。 */
const FREEZE_REQUIRED_TEXT =
  '正式支持范围：必须停止应用服务及其后台写入（或等价的全局写入冻结）之后，才执行完整备份；' +
  '未冻结的在线备份不承诺控制库与业务库落在同一恢复点。';

/** 「文件完整性」与「跨数据库一致性」是两件事，清单里必须分开说。 */
const INTEGRITY_VS_CONSISTENCY_TEXT =
  '文件完整性 = 包内每个库各自 integrity_check / foreign_key_check 通过、逐文件 sha256 与清单一致、' +
  '附件哈希与业务库 resources.content_hash 一致；跨数据库一致性 = 控制库与业务库是否落在同一时间点。' +
  '前者由 integrity / files / resources 保证；后者只有停机或等价全局写入冻结后才成立。';

/** 带退出码的 CLI 错误：code 决定退出码，与「清单不完整」区分开。 */
class CliError extends Error {
  constructor(kind, message, detail, causeCode = null) {
    super(message);
    this.kind = kind;
    this.detail = detail ?? null;
    this.causeCode = causeCode ?? null;
  }
}

/**
 * 契约 §5.3 强制接入点：运行时测试命令门禁。
 * 仅在测试模式（NODE_ENV=test / SHINIAN_TEST_MODE=1）执行；生产模式完全不执行（本 CLI 也是正式工具）。
 * 未命中 test_whitelist.json 的已批准条目 → 结构化 stderr + 退出码 4，零副作用。
 */
function enforceTestCommandGate() {
  if (!isTestMode(process.env)) return null;
  const result = enforceEntryGate({ argv: process.argv.slice(2), entryFile: 'scripts/backup-all.mjs', emit: false });
  if (result.exitCode !== 0) {
    console.error(`[backup-all] 拒绝(test_command_not_approved): ${result.verdict.reason}`);
    console.error(`[test-command-gate] test_command_not_approved ${JSON.stringify(result.record)}`);
    process.exit(result.exitCode);
  }
  return result.verdict;
}

/**
 * 直接执行判定：只有 `node scripts/backup-all.mjs` 才允许跑 main()。
 * 事故根因之一是用 `node -e "import(...)"` 做语法自检，模块末尾无条件 main() 让它在
 * 没有参数时回退到仓库默认 db/ 与 backups/。加了这个判断，普通 import 只加载定义。
 */
function isDirectRun() {
  return isDirectRunModule(import.meta.url);
}

/** 严格解析后的真实位置（复用统一路径隔离契约，禁止失败后回退字面路径）。 */
function realLocation(target) {
  return resolveCanonicalPathStrict('路径', target);
}

function testRoot() {
  return resolveTestRootStrict(ROOT);
}

/**
 * 测试模式下的路径隔离校验（统一复用 scripts/lib/testIsolation.mjs）。
 * 规范化一次、校验一次，返回经过验证的确定绝对路径供下游直接消费。
 */
function assertTestIsolation(label, value, options = {}) {
  const root = testRoot();
  if (!root) return null;
  try {
    return validatePathForIsolation(label, value, {
      testRoot: root,
      repoRoot: ROOT,
      kind: options.kind ?? 'any',
      mustBeStrictChild: options.mustBeStrictChild ?? false,
    });
  } catch (err) {
    if (err instanceof TestIsolationError) {
      throw new CliError('test_isolation', err.message, err.detail);
    }
    throw err;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 备份清单里要统计的业务表（不存在就记 null，兼容旧部署）。 */
const COUNTED_TABLES = [
  'captures', 'attempts', 'attempt_references', 'capture_links', 'stage_reviews',
  'schedule_blocks', 'topics', 'topic_members', 'plans', 'plan_versions', 'plan_drafts',
  'memories', 'knowledge_relations', 'experiences', 'experience_sources',
  'resources', 'resource_chunks', 'mcp_servers', 'ai_settings',
];

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function argAll(name) {
  const out = [];
  process.argv.forEach((item, index) => {
    if (item === `--${name}` && process.argv[index + 1]) out.push(process.argv[index + 1]);
  });
  return out;
}
function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** 主密钥指纹：sha256(域串 + 64 位 hex 原文) 的前 32 位。不可反推密钥。 */
function masterKeyFingerprint(keyPath) {
  const raw = fs.readFileSync(keyPath, 'utf8').trim();
  if (!/^[0-9a-fA-F]{64}$/.test(raw)) return { ok: false, reason: '主密钥文件格式无效（需要 64 位 hex）' };
  const digest = createHash('sha256').update(`${MASTER_KEY_FP_PREFIX}${raw.toLowerCase()}`, 'utf8').digest('hex');
  return { ok: true, fingerprint: `mk1:${digest.slice(0, 32)}` };
}

/** 把 bundle 内所有文件的「路径+哈希」聚合成一个可外部比对的摘要。 */
function bundleDigest(files) {
  const lines = files
    .map((entry) => `${entry.path}\u0000${entry.sha256}`)
    .sort()
    .join('\n');
  return createHash('sha256').update(lines, 'utf8').digest('hex');
}

/** 路径安全：只允许清单里的相对路径落在 bundle 内，禁止绝对路径与 .. 穿越。 */
function safeRelative(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  const normalized = input.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split('/').filter((part) => part && part !== '.');
  if (parts.some((part) => part === '..')) return null;
  if (parts.length === 0) return null;
  return parts.join('/');
}

/**
 * 写入活动探针（只读）。
 *
 * 信号一：PRAGMA data_version —— 只有在**别的连接**提交事务时才会变化，是我们能拿到的
 *   最接近「真的发生了写入」的信号；本脚本对源库只持只读连接、从不提交，所以它一变就是外部写入。
 * 信号二：-wal 文件字节数**增长**（checkpoint 会让它变小，那不是写入，故不认收缩）。
 *
 * 局限（必须在文档里说清）：这是证伪式检测。报出变化 = 确证备份期间有提交发生；
 * 没报出**不等于**证明了「没有写入者」。因此只有显式声明停机冻结（--offline）才承诺同一恢复点。
 */
class WriteProbe {
  constructor(label, file) {
    this.label = label;
    this.file = file;
    this.db = null;
    this.usable = false;
    this.unavailableReason = null;
    this.baseline = null;
    this.checkpoints = [];
  }

  open() {
    try {
      this.db = new Database(this.file, { readonly: true, fileMustExist: true });
      this.baseline = this.sample();
      this.usable = this.baseline !== null && this.baseline.dataVersion !== null;
      if (!this.usable) this.unavailableReason = '无法读取 data_version';
    } catch (err) {
      this.db = null;
      this.usable = false;
      this.unavailableReason = err && err.message ? err.message : String(err);
    }
    return this;
  }

  sample() {
    if (!this.db) return null;
    let dataVersion = null;
    try {
      dataVersion = Number(this.db.pragma('data_version', { simple: true }));
    } catch {
      dataVersion = null;
    }
    let walSize = 0;
    try {
      walSize = fs.statSync(`${this.file}-wal`).size;
    } catch {
      walSize = 0;
    }
    return { at: new Date().toISOString(), dataVersion, walSize };
  }

  checkpoint(name) {
    this.checkpoints.push({ name, at: new Date().toISOString(), value: this.sample() });
    return this.checkpoints[this.checkpoints.length - 1];
  }

  /** 与基线比较；返回人可读的写入证据（空数组 = 未观察到写入）。 */
  changesSinceBaseline() {
    if (!this.db || !this.baseline) return [];
    const now = this.sample();
    if (!now) return [];
    const evidence = [];
    if (this.baseline.dataVersion !== null && now.dataVersion !== null && now.dataVersion !== this.baseline.dataVersion) {
      evidence.push(
        `${this.label}: data_version ${this.baseline.dataVersion}→${now.dataVersion}（有其它连接提交了事务）`,
      );
    }
    if (now.walSize > this.baseline.walSize) {
      evidence.push(`${this.label}: WAL 从 ${this.baseline.walSize} 增长到 ${now.walSize} 字节`);
    }
    return evidence;
  }

  describe() {
    return {
      database: this.label,
      sourcePath: this.file,
      probeUsable: this.usable,
      unavailableReason: this.unavailableReason,
      baseline: this.baseline,
      checkpoints: this.checkpoints,
    };
  }

  close() {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        /* ignore */
      }
      this.db = null;
    }
  }
}

function resolveSet() {
  const controlFlag = arg('control');
  const controlEnv = process.env.SHINIAN_CONTROL_DB;
  const control = controlFlag
    ? path.resolve(controlFlag)
    : controlEnv
      ? path.resolve(controlEnv)
      : path.join(ROOT, 'db', 'control.sqlite');

  const tenantFlags = argAll('tenant').map((item) => path.resolve(item));
  const tenantEnv = process.env.SHINIAN_TENANT_DB ?? process.env.DATABASE_URL;
  const primaryTenant = path.resolve(tenantFlags[0] ?? (tenantEnv ?? path.join(ROOT, 'db', 'shinian.sqlite')));

  const tenants = new Set([primaryTenant, ...tenantFlags]);
  // P2 起每账号一个库；只有默认布局才扫描 db/tenants（显式传参时不猜）。
  if (tenantFlags.length === 0 && !tenantEnv) {
    const tenantsDir = path.join(ROOT, 'db', 'tenants');
    if (fs.existsSync(tenantsDir)) {
      const verifiedTenantsDir = assertNoSymlinkOrJunctionInChain('默认租户库目录 db/tenants', tenantsDir);
      for (const name of fs.readdirSync(verifiedTenantsDir)) {
        if (!name.endsWith('.sqlite')) continue;
        const verifiedTenant = resolveVerifiedChildPath(
          `默认租户库 ${name}`,
          verifiedTenantsDir,
          name,
          { kind: 'file', mustExist: true },
        );
        tenants.add(verifiedTenant);
      }
    }
  }
  return { control, tenants: [...tenants] };
}

function resolveResourceDir() {
  const flag = arg('resource-dir');
  const raw = flag ?? process.env.SHINIAN_RESOURCE_DIR ?? 'db/resources';
  return path.resolve(raw);
}

/**
 * 收敛成单文件：journal_mode=DELETE 会先 checkpoint，不会丢数据。
 * 备份 API 产出的是完整快照，但 journal_mode 仍是 WAL，留着会在备份目录产生 -wal/-shm。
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

function tableCounts(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const names = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name),
    );
    const counts = {};
    for (const table of COUNTED_TABLES) {
      counts[table] = names.has(table) ? Number(db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c) : null;
    }
    counts._tables = names.size;
    return counts;
  } finally {
    db.close();
  }
}

function migrationInfo(file) {
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_migrations'").get();
    if (!has) return { table: false, count: 0, last: null, names: [] };
    const names = db.prepare('SELECT name FROM _migrations ORDER BY name').all().map((r) => String(r.name));
    return { table: true, count: names.length, last: names.length ? names[names.length - 1] : null, names };
  } finally {
    db.close();
  }
}

async function backupOne(sourceFile, destFile) {
  const source = new Database(sourceFile, { readonly: true, fileMustExist: true });
  try {
    // 只读事务里取快照：确保备份期间外部写入不会和页面读取交错。
    source.exec('BEGIN');
    source.prepare('SELECT COUNT(*) FROM sqlite_master').get();
    const result = await source.backup(destFile);
    source.exec('COMMIT');
    normalizeToSingleFile(destFile);
    const db = new Database(destFile, { readonly: true, fileMustExist: true });
    let integrity;
    let fkViolations;
    try {
      integrity = db.pragma('integrity_check', { simple: true });
      fkViolations = db.pragma('foreign_key_check').length;
    } finally {
      db.close();
    }
    return { pages: result.totalPages, integrity, fkViolations };
  } finally {
    source.close();
  }
}

/** 快照里的资料行：恢复点就是它们。 */
function readResourceRows(snapshotFile) {
  const db = new Database(snapshotFile, { readonly: true, fileMustExist: true });
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resources'").get();
    if (!has) return [];
    return db
      .prepare(`SELECT id, title, resource_type AS resourceType, file_ref AS fileRef,
          content_hash AS contentHash, extraction_status AS extractionStatus, char_count AS charCount
        FROM resources ORDER BY id`)
      .all();
  } finally {
    db.close();
  }
}

function pkgVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version ?? null;
  } catch {
    return null;
  }
}

async function main() {
  // ---------- -1. 运行时门禁（仅测试模式）：未命中已批准条目 → stderr + 退出码 4，零副作用 ----------
  enforceTestCommandGate();

  // ---------- 0. 测试隔离 fail-closed：缺合法 SHINIAN_TEST_ROOT 时早于任何副作用拒绝 ----------
  let activeTestRoot = null;
  try {
    activeTestRoot = testRoot();
  } catch (err) {
    if (err instanceof TestIsolationError) {
      throw new CliError('test_isolation', err.message, err.detail, err.causeCode);
    }
    throw err;
  }

  // ---------- 0a. 运行模式与参数 ----------
  const onlineExplicit = hasFlag('online');
  const offlineDeclared = hasFlag('offline') || hasFlag('frozen');
  if (onlineExplicit && offlineDeclared) {
    throw new CliError(
      'bad_args',
      '--online 与 --offline/--frozen 互斥：要么声明「服务已停止、写入已冻结」，要么明确接受在线备份',
    );
  }
  const freezeMode = offlineDeclared ? 'declared-offline' : onlineExplicit ? 'explicit-online' : 'auto-unspecified';
  const probeMs = Math.max(0, Math.min(5000, Number(arg('probe-ms') ?? 400) || 0));

  const wrapPathGuard = (fn) => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof TestIsolationError) {
        throw new CliError(activeTestRoot ? 'test_isolation' : 'unsafe_path', err.message, err.detail);
      }
      throw err;
    }
  };

  let outDir;
  let control;
  let tenants;
  let resourceDir;
  let keyPath;
  const label = arg('label') ?? null;
  const includeMasterKey = hasFlag('include-master-key');

  if (activeTestRoot) {
    const outArg = arg('out');
    const controlArg = arg('control');
    const tenantArgs = argAll('tenant');
    const resourceArg = arg('resource-dir');
    const keyArg = arg('key-file');

    const missing = [];
    if (!outArg) missing.push('--out');
    if (!controlArg) missing.push('--control');
    if (tenantArgs.length === 0) missing.push('--tenant');
    if (!resourceArg) missing.push('--resource-dir');
    if (!keyArg) missing.push('--key-file');
    if (missing.length > 0) {
      throw new CliError(
        'test_isolation',
        `测试模式（SHINIAN_TEST_ROOT 已设置）必须显式指定全部数据路径，缺少：${missing.join('、')}`,
        [
          '测试模式下绝不回退到仓库默认的 db/shinian.sqlite、db/control.sqlite、db/resources、backups/、db/master.key。',
          '参数缺失立即失败，且不会创建任何目录或文件。',
        ],
      );
    }

    // ---------- 0b. 测试隔离：规范化一次、校验一次、后续全部消费已验证绝对路径 ----------
    outDir = assertTestIsolation('--out 备份目录', outArg, { kind: 'dir', mustBeStrictChild: true });
    // 严格预检输出目录路径链无符号链接/目录联接；若已存在则必须为空目录（禁止向预埋条目或内部 junction 写入）
    outDir = wrapPathGuard(
      () => assertSafeOutputDirAvailable('--out 备份目录', outArg, { testRoot: activeTestRoot, repoRoot: ROOT }).path,
    );
    control = assertTestIsolation('--control 控制库', controlArg, { kind: 'file', mustBeStrictChild: true });
    tenants = [...new Set(
      tenantArgs.map((tenantRaw, index) =>
        assertTestIsolation(`--tenant 业务库 #${index + 1}`, tenantRaw, { kind: 'file', mustBeStrictChild: true }),
      ),
    )];
    resourceDir = assertTestIsolation('--resource-dir 资料目录', resourceArg, { kind: 'dir' });
    keyPath = assertTestIsolation('--key-file 主密钥', keyArg, { kind: 'file', mustBeStrictChild: true });
  } else {
    const rawOut = arg('out') ?? path.join(ROOT, 'backups', `all-${stamp()}`);
    outDir = wrapPathGuard(
      () => assertSafeOutputDirAvailable('--out 备份目录', rawOut, { testRoot: null, repoRoot: ROOT }).path,
    );
    const set = wrapPathGuard(() => resolveSet());
    control = wrapPathGuard(() => resolveCanonicalPathStrict('--control 控制库', set.control));
    tenants = wrapPathGuard(() =>
      set.tenants.map((t, index) => resolveCanonicalPathStrict(`--tenant 业务库 #${index + 1}`, t)),
    );
    resourceDir = wrapPathGuard(() => resolveCanonicalPathStrict('--resource-dir 资料目录', resolveResourceDir()));
    keyPath = wrapPathGuard(() =>
      resolveCanonicalPathStrict(
        '--key-file 主密钥',
        arg('key-file') ?? process.env.SHINIAN_MASTER_KEY_FILE ?? path.join(ROOT, 'db', 'master.key'),
      ),
    );
  }

  if (!fs.existsSync(control)) {
    throw new Error(
      `控制库不存在：${control}\n如果这是旧部署尚未启用控制库，请先启动一次服务完成迁移，再执行本脚本。`,
    );
  }
  for (const tenant of tenants) {
    if (!fs.existsSync(tenant)) throw new Error(`业务库不存在：${tenant}`);
  }

  // ---------- 0c. 停机前提与一致性限制（任何模式都醒目打印） ----------
  const modeText = {
    'declared-offline': '已声明停机/写入冻结（--offline）：正式灾备口径',
    'explicit-online': '显式接受在线备份（--online）：非正式口径，可能跨库混合时点',
    'auto-unspecified': '未声明（自动判断）：检测到写入即拒绝，否则按「未冻结、不承诺同一恢复点」记录',
  }[freezeMode];
  console.error('');
  console.error('================== 停机灾备前提（P0-02 正式口径） ==================');
  console.error(`[backup-all] ${FREEZE_REQUIRED_TEXT}`);
  console.error(`[backup-all] 本次模式：${modeText}`);
  console.error('[backup-all] 文件完整性 ≠ 跨数据库一致性：');
  console.error(`[backup-all]   ${INTEGRITY_VS_CONSISTENCY_TEXT}`);
  console.error(`[backup-all] 写入活动探针：${probeMs}ms 采样窗口，看 PRAGMA data_version 变化与 -wal 增长。`);
  console.error('====================================================================');
  console.error('');

  // ---------- 0d. 写入活动预检（仍在创建输出目录之前） ----------
  const probes = [
    new WriteProbe('控制库', control).open(),
    ...tenants.map((tenant) => new WriteProbe(`业务库 ${path.basename(tenant)}`, tenant).open()),
  ];
  for (const probe of probes) {
    if (!probe.usable) {
      console.error(
        `[backup-all] 警告：${probe.label} 的写入活动探针不可用（${probe.unavailableReason ?? '未知原因'}）：` +
          '本次只能按「无法验证」处理，不会因此谎报同一恢复点。',
      );
    }
  }
  if (probeMs > 0) await sleep(probeMs);
  const preflightEvidence = probes.flatMap((probe) => probe.changesSinceBaseline());
  probes.forEach((probe) => probe.checkpoint('preflight'));

  if (preflightEvidence.length > 0 && onlineExplicit) {
    // 用户已显式接受在线快照：不拒绝，但把「正在写入」这件事说清楚并记进清单。
    console.error('');
    console.error('!!!! 注意：检测到运行中的写入者，但你显式选择了 --online !!!!');
    for (const line of preflightEvidence) console.error(`[backup-all]   - ${line}`);
    console.error('[backup-all] 继续执行；清单会标注 mixed-point-in-time-possible / -observed。');
    console.error('[backup-all] 正式灾备请停机后加 --offline 重跑。');
    console.error('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
    console.error('');
  }

  if (preflightEvidence.length > 0 && !onlineExplicit) {
    probes.forEach((probe) => probe.close());
    console.error('');
    console.error('!!!!!!!!!!!!!!!! 拒绝：检测到运行中的写入者 !!!!!!!!!!!!!!!!');
    for (const line of preflightEvidence) console.error(`[backup-all]   - ${line}`);
    if (offlineDeclared) {
      console.error('[backup-all] 你声明了 --offline（服务已停止/写入已冻结），但探针仍看到写入：前提不成立。');
      console.error('[backup-all] 请确认应用服务与后台写入都已停止（含定时任务、其他脚本、另一个实例），再重跑。');
    } else {
      console.error('[backup-all] 正式灾备口径要求先停止应用服务及后台写入（或等价的全局写入冻结）。');
      console.error('[backup-all] 请停机后加 --offline 重跑（正式口径）；若你明确接受「在线快照、可能跨库混合时点」，');
      console.error('[backup-all] 可显式加 --online 重跑，清单会如实标注 mixed-point-in-time-possible。');
    }
    console.error('[backup-all] 未创建备份目录、未复制附件、未写清单（stdout 为空）。');
    console.error('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
    process.exitCode = 2;
    return;
  }

  // 独占创建输出目录（若已存在则必须已验空且非链接），再独占创建 db/ 与 resources/
  outDir = wrapPathGuard(() =>
    createExclusiveOutputDir('--out 备份目录', outDir, { testRoot: activeTestRoot, repoRoot: ROOT }),
  );
  const dbDir = wrapPathGuard(() =>
    resolveVerifiedChildPath('备份数据库目录 db', outDir, 'db', {
      testRoot: activeTestRoot,
      repoRoot: ROOT,
      kind: 'dir',
    }),
  );
  const resDir = wrapPathGuard(() =>
    resolveVerifiedChildPath('备份资料目录 resources', outDir, 'resources', {
      testRoot: activeTestRoot,
      repoRoot: ROOT,
      kind: 'dir',
    }),
  );
  fs.mkdirSync(dbDir);
  fs.mkdirSync(resDir);

  const failures = [];
  const files = [];
  const databases = [];

  console.error(`[backup-all] 控制库: ${control}`);
  console.error(`[backup-all] 业务库: ${tenants.join(', ')}`);
  console.error(`[backup-all] 资料目录: ${resourceDir}`);

  // ---------- 1. 控制库 + 业务库快照 ----------
  const controlRestorePath = 'db/control.sqlite';
  const controlDest = wrapPathGuard(() =>
    resolveVerifiedChildPath('控制库备份目标', outDir, controlRestorePath, {
      testRoot: activeTestRoot,
      repoRoot: ROOT,
      kind: 'file',
    }),
  );
  const controlShot = await backupOne(control, controlDest);
  const controlMigrations = migrationInfo(controlDest);
  databases.push({
    role: 'control',
    sourcePath: control,
    restorePath: controlRestorePath,
    bytes: fs.statSync(controlDest).size,
    sha256: sha256File(controlDest),
    pages: controlShot.pages,
    integrity: controlShot.integrity,
    foreignKeyViolations: controlShot.fkViolations,
    migrations: controlMigrations,
    counts: tableCounts(controlDest),
    snapshotAt: new Date().toISOString(),
  });
  if (controlShot.integrity !== 'ok' || controlShot.fkViolations !== 0) {
    failures.push(`控制库校验未通过: integrity=${controlShot.integrity}, fk=${controlShot.fkViolations}`);
  }
  console.error(`[backup-all] 控制库快照完成（${controlShot.pages} 页）`);
  // 记一个检查点：这里正是复审反例的裂缝——控制库快照与业务库快照之间的时间窗。
  probes.forEach((probe) => probe.checkpoint('after-control-snapshot'));

  let primarySnapshot = null;
  let primarySnapshotRestorePath = null;
  tenants.forEach((tenant, index) => {
    const role = index === 0 ? 'tenant-primary' : 'tenant-extra';
    const restorePath = index === 0 ? 'db/shinian.sqlite' : `db/tenants/${path.basename(tenant)}`;
    databases.push({
      role,
      sourcePath: tenant,
      restorePath,
      pending: true,
    });
    if (index === 0) {
      primarySnapshotRestorePath = restorePath;
    }
  });

  for (let index = 0; index < tenants.length; index += 1) {
    const tenant = tenants[index];
    const entry = databases.find((item) => item.sourcePath === tenant && item.pending);
    const dest = wrapPathGuard(() =>
      resolveVerifiedChildPath(`业务库备份目标 ${entry.restorePath}`, outDir, entry.restorePath, {
        testRoot: activeTestRoot,
        repoRoot: ROOT,
        kind: 'file',
      }),
    );
    wrapPathGuard(() =>
      mkdirChainSafe(`业务库备份子目录 ${entry.restorePath}`, path.dirname(dest), {
        stopAtParent: outDir,
        testRoot: activeTestRoot,
        repoRoot: ROOT,
      }),
    );
    const shot = await backupOne(tenant, dest);
    const migrations = migrationInfo(dest);
    const counts = tableCounts(dest);
    Object.assign(entry, {
      bytes: fs.statSync(dest).size,
      sha256: sha256File(dest),
      pages: shot.pages,
      integrity: shot.integrity,
      foreignKeyViolations: shot.fkViolations,
      migrations,
      counts,
      snapshotAt: new Date().toISOString(),
    });
    delete entry.pending;
    if (shot.integrity !== 'ok' || shot.fkViolations !== 0) {
      failures.push(`${path.basename(tenant)} 校验未通过: integrity=${shot.integrity}, fk=${shot.fkViolations}`);
    }
    if (index === 0) primarySnapshot = dest;
    console.error(`[backup-all] 业务库快照完成 ${path.basename(tenant)}（${shot.pages} 页）`);
  }

  if (!primarySnapshot) throw new Error('没有业务库快照，无法继续');
  const primaryEntry = databases.find((item) => item.restorePath === primarySnapshotRestorePath);

  // ---------- 1b. 快照窗口内的写入活动：决定「是否承诺同一恢复点」 ----------
  probes.forEach((probe) => probe.checkpoint('after-tenant-snapshots'));
  const windowEvidence = probes.flatMap((probe) => probe.changesSinceBaseline());
  const probeReports = probes.map((probe) => probe.describe());
  const anyProbeUsable = probes.some((probe) => probe.usable);
  probes.forEach((probe) => probe.close());

  const writeEvidence = [...new Set([...preflightEvidence, ...windowEvidence])];
  const observedWrites = writeEvidence.length > 0;
  let consistencyStatus;
  let restorePointAccepted;
  if (freezeMode === 'declared-offline') {
    // 声明停机就必须经得起观察：一旦看到写入，这次备份不能算正式恢复点。
    consistencyStatus = observedWrites ? 'mixed-point-in-time-observed' : 'stop-the-world-verified';
    restorePointAccepted = !observedWrites;
  } else if (freezeMode === 'explicit-online') {
    consistencyStatus = observedWrites ? 'mixed-point-in-time-observed' : 'mixed-point-in-time-possible';
    restorePointAccepted = true; // 用户已显式接受在线快照的口径
  } else {
    consistencyStatus = observedWrites ? 'mixed-point-in-time-observed' : 'mixed-point-in-time-possible';
    restorePointAccepted = !observedWrites;
  }
  if (observedWrites) {
    console.error('');
    console.error('!!!!!!!! 警告：备份窗口内观察到写入，本包不是单一恢复点 !!!!!!!!');
    for (const line of writeEvidence) console.error(`[backup-all]   - ${line}`);
    console.error(`[backup-all] 清单将如实标注 consistency.status=${consistencyStatus}。`);
    console.error('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
    console.error('');
  }

  // ---------- 2. 附件：按快照里的 file_ref 取原件并核对哈希 ----------
  const resourceRows = readResourceRows(primarySnapshot);
  const resourceDirExists = fs.existsSync(resourceDir);
  if (resourceDirExists) {
    // 预校验资料目录本身，并提前拦截任何通过内部 symlink/junction 逃逸的 file_ref（复制前即零读取拒绝）
    wrapPathGuard(() =>
      assertNoSymlinkOrJunctionInChain('--resource-dir 资料目录', resourceDir, {
        stopAtParent: activeTestRoot ?? undefined,
        testRoot: activeTestRoot,
        repoRoot: ROOT,
      }),
    );
    for (const row of resourceRows) {
      if (!row.fileRef) continue;
      const relCheck = safeRelative(row.fileRef);
      if (!relCheck) continue;
      wrapPathGuard(() =>
        resolveVerifiedChildPath(`资料原件 [${row.id}] ${relCheck}`, resourceDir, relCheck, {
          testRoot: activeTestRoot,
          repoRoot: ROOT,
          kind: 'file',
          mustExist: false,
        }),
      );
    }
  }
  const referenced = new Set();
  const resources = [];
  let resourceBytes = 0;

  for (const row of resourceRows) {
    if (!row.fileRef) {
      // 没有本地原件的资料（文本 / URL / GitHub）也要进清单：否则「库里有一条资料、
      // 清单里却没有」这种静默丢行无从发现。它们不参与附件哈希校验。
      resources.push({
        id: row.id,
        title: row.title,
        resourceType: row.resourceType,
        fileRef: null,
        bundlePath: null,
        bytes: null,
        sha256: null,
        contentHash: row.contentHash,
        contentHashMatches: null,
        extractionStatus: row.extractionStatus,
        charCount: row.charCount,
        status: 'no_attachment',
        note: '该资料没有本地原件（非上传文件类型），清单只记录记录本身，不打包附件',
      });
      continue;
    }
    const rel = safeRelative(row.fileRef);
    if (!rel) {
      failures.push(`资料 ${row.id} 的 file_ref 非法（疑似路径穿越）: ${row.fileRef}`);
      resources.push({ id: row.id, fileRef: row.fileRef, status: 'invalid_file_ref' });
      continue;
    }
    referenced.add(rel);
    referenced.add(path.basename(rel));
    const relativeInBundle = `resources/${rel}`;
    const dest = wrapPathGuard(() =>
      resolveVerifiedChildPath(`附件备份目标 ${relativeInBundle}`, outDir, relativeInBundle, {
        testRoot: activeTestRoot,
        repoRoot: ROOT,
        kind: 'file',
      }),
    );
    if (!resourceDirExists) {
      failures.push(`缺少资料原件：${row.fileRef}（resources.id=${row.id} 记录了它，但资料目录 ${resourceDir} 不存在）`);
      resources.push({ id: row.id, fileRef: row.fileRef, status: 'missing_file' });
      continue;
    }
    const source = wrapPathGuard(() =>
      resolveVerifiedChildPath(`资料原件 [${row.id}] ${rel}`, resourceDir, rel, {
        testRoot: activeTestRoot,
        repoRoot: ROOT,
        kind: 'file',
        mustExist: false,
      }),
    );
    let sourceStat = null;
    try {
      sourceStat = fs.lstatSync(source);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }
    if (!sourceStat) {
      failures.push(`缺少资料原件：${row.fileRef}（resources.id=${row.id} 记录了它，但 ${source} 不存在）`);
      resources.push({ id: row.id, fileRef: row.fileRef, status: 'missing_file' });
      continue;
    }
    if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
      throw new CliError(
        activeTestRoot ? 'test_isolation' : 'unsafe_path',
        `资料原件 [${row.id}] 非普通文件或为符号链接，已拒绝读取：${source}`,
      );
    }
    wrapPathGuard(() =>
      mkdirChainSafe(`附件备份子目录 ${relativeInBundle}`, path.dirname(dest), {
        stopAtParent: outDir,
        testRoot: activeTestRoot,
        repoRoot: ROOT,
      }),
    );
    try {
      fs.copyFileSync(source, dest);
    } catch (err) {
      // 并发场景下原件可能在快照后被删除/替换：这必须是失败（不能拿半份数据充数）。
      failures.push(
        `复制资料原件失败：${row.fileRef}（resources.id=${row.id}）: ${err && err.code ? err.code : String(err)}`,
      );
      resources.push({ id: row.id, fileRef: row.fileRef, status: 'missing_file' });
      continue;
    }
    const bytes = fs.statSync(dest).size;
    const digest = sha256File(dest);
    resourceBytes += bytes;
    const matches = row.contentHash ? digest === row.contentHash : null;
    if (matches === false) {
      failures.push(
        `资料原件哈希与库内 content_hash 不一致：${row.fileRef}（库 ${row.contentHash} / 文件 ${digest}）`,
      );
    }
    if (matches === null) {
      // 有原件但库里没有 content_hash：无法证明「这个文件就是这条记录的原件」，
      // 按审计口径这种「看不出来的不确定」不能算完整备份。
      failures.push(
        `资料 ${row.id} 有原件 ${row.fileRef}，但库内 content_hash 为空，无法证明文件与记录一致`,
      );
    }
    resources.push({
      id: row.id,
      title: row.title,
      resourceType: row.resourceType,
      fileRef: row.fileRef,
      bundlePath: relativeInBundle,
      bytes,
      sha256: digest,
      contentHash: row.contentHash,
      contentHashMatches: matches,
      extractionStatus: row.extractionStatus,
      charCount: row.charCount,
      status: matches === false ? 'hash_mismatch' : matches === null ? 'unverified_no_content_hash' : 'ok',
    });
    files.push({ path: relativeInBundle, role: 'resource', bytes, sha256: digest });
  }

  // 目录里没被任何资料行引用的文件：不打包（不属于本恢复点），但如实记录。
  // 使用 lstatSync + resolveVerifiedChildPath，绝不跟随任何 symlink/junction。
  let orphanFiles = [];
  if (resourceDirExists) {
    const names = fs.readdirSync(resourceDir);
    for (const name of names) {
      let verifiedEntry;
      try {
        const rawEntry = path.join(resourceDir, name);
        const st = fs.lstatSync(rawEntry);
        if (st.isSymbolicLink()) {
          console.error(`[backup-all] 警告：资料目录包含未跟随的符号链接/目录联接条目，已跳过：${name}`);
          continue;
        }
        if (!st.isFile()) continue;
        verifiedEntry = resolveVerifiedChildPath(`资料孤立项 ${name}`, resourceDir, name, {
          testRoot: activeTestRoot,
          repoRoot: ROOT,
          kind: 'file',
          mustExist: true,
        });
      } catch (err) {
        if (err instanceof TestIsolationError && err.causeCode !== 'ENOENT') {
          console.error(`[backup-all] 警告：资料目录孤立项校验未通过，已跳过（不跟随）：${name}`);
        }
        continue; // 扫描瞬间被删掉的文件或非法链接均不跟随
      }
      if (verifiedEntry && !referenced.has(name)) orphanFiles.push(name);
    }
    if (orphanFiles.length > 0) {
      console.error(
        `[backup-all] 注意：资料目录有 ${orphanFiles.length} 个文件未被任何资料行引用，未纳入备份：${orphanFiles.join(', ')}`,
      );
    }
  }

  // ---------- 3. 主密钥指纹（默认不复制密钥本体） ----------
  const keyPresent = fs.existsSync(keyPath);
  let keyInfo;
  if (!keyPresent) {
    keyInfo = {
      required: true,
      filePresent: false,
      fingerprint: null,
      includedInBackup: false,
      note: '备份时未找到主密钥文件：清单记不到指纹，恢复时无法确认凭据能否解密。',
    };
    failures.push(`主密钥文件不存在：${keyPath}（已保存的 AI Key / MCP token 将无法解密）`);
  } else {
    const fp = masterKeyFingerprint(keyPath);
    if (!fp.ok) {
      keyInfo = { required: true, filePresent: true, fingerprint: null, includedInBackup: false, note: fp.reason };
      failures.push(`主密钥指纹计算失败：${fp.reason}`);
    } else {
      keyInfo = {
        required: true,
        filePresent: true,
        fingerprint: fp.fingerprint,
        fingerprintAlgorithm: `sha256("${MASTER_KEY_FP_PREFIX}"+keyHex)[0:32]，前缀 mk1:`,
        includedInBackup: includeMasterKey,
        keyPathUsed: keyPath,
        encryptedConfig: {
          aiSettingsRows: primaryEntry.counts.ai_settings ?? 0,
          mcpServersRows: primaryEntry.counts.mcp_servers ?? 0,
          aad: { aiSettings: 'shinian:ai-settings:v1', mcpServer: 'shinian:mcp-server:v1' },
        },
        // 独立密钥备份说明：密钥不进包，就必须让人知道怎么单独留着它。
        backupInstructions: [
          `1. 主密钥文件：${keyPath}（单行 64 位 hex，不是密码短语，不能被重置后找回）。`,
          '2. 不要和备份包放在一起：把该文件单独复制到另一块离线介质或密码管理器。',
          `3. 抄下本清单里的指纹 ${fp.fingerprint}，与密钥一起保管，用于以后确认「这把钥匙是不是备份要的那把」。`,
          '4. 恢复时：node scripts/restore-backup.mjs --bundle <备份目录> --target <空目录> --master-key-file <放回来的 master.key>。',
          '5. 指纹不符或没有密钥时，数据仍能恢复，但 ai_settings.api_key_ciphertext 与 mcp_servers.auth_token_ciphertext 解不开，需在应用里重新填写。',
        ],
        note: includeMasterKey
          ? '警告：已按 --include-master-key 把主密钥本体复制进 key/ 目录；备份包与密钥同处一地，请自行隔离保管。'
          : '主密钥本体不在备份包内，只记录了指纹。恢复时用 --master-key-file 提供同一把钥匙，脚本会校验指纹。',
      };
      if (includeMasterKey) {
        const keyDest = wrapPathGuard(() =>
          resolveVerifiedChildPath('主密钥备份目标', outDir, 'key/master.key', {
            testRoot: activeTestRoot,
            repoRoot: ROOT,
            kind: 'file',
          }),
        );
        wrapPathGuard(() =>
          mkdirChainSafe('主密钥备份目录', path.dirname(keyDest), {
            stopAtParent: outDir,
            testRoot: activeTestRoot,
            repoRoot: ROOT,
          }),
        );
        fs.copyFileSync(keyPath, keyDest);
        const digest = sha256File(keyDest);
        files.push({ path: 'key/master.key', role: 'master-key', bytes: fs.statSync(keyDest).size, sha256: digest });
        console.error('[backup-all] 警告：主密钥已复制进备份目录 key/master.key（--include-master-key）。');
      }
    }
  }

  for (const entry of databases) {
    files.push({ path: entry.restorePath, role: 'database', bytes: entry.bytes, sha256: entry.sha256 });
  }

  // ---------- 3b. 清单自洽：资料行 ↔ 附件文件条目必须一一对应 ----------
  // 这一段是防「清单看起来完整、实际少了某个附件条目」的最后一道自检：
  // 只信文件清单 + 资料清单的交叉关系，而不是「循环跑完就算数」。
  const attachedEntries = resources.filter((item) => Boolean(item.bundlePath));
  const attachedPaths = new Set(attachedEntries.map((item) => item.bundlePath));
  const resourceFileEntries = files.filter((entry) => entry.role === 'resource');
  if (resourceFileEntries.length !== attachedEntries.length) {
    failures.push(
      `清单自洽失败：附件文件条目 ${resourceFileEntries.length} 个，但资料→附件对应关系 ${attachedEntries.length} 条`,
    );
  }
  for (const entry of resourceFileEntries) {
    if (!attachedPaths.has(entry.path)) {
      failures.push(`清单自洽失败：附件文件 ${entry.path} 没有任何资料行指向它`);
    }
  }
  for (const item of attachedEntries) {
    const hit = resourceFileEntries.find((entry) => entry.path === item.bundlePath);
    if (!hit) {
      failures.push(`清单自洽失败：资料 ${item.id} 的附件 ${item.bundlePath} 不在文件清单里`);
    } else if (hit.sha256 !== item.sha256) {
      failures.push(`清单自洽失败：资料 ${item.id} 的附件哈希与文件清单不一致`);
    }
  }
  for (const item of resources) {
    if (
      ['ok', 'hash_mismatch', 'unverified_no_content_hash'].includes(item.status)
      && !item.bundlePath
    ) {
      failures.push(`清单自洽失败：资料 ${item.id} 状态为 ${item.status}，但没有附件条目`);
    }
  }
  if (resourceRows.length !== resources.length) {
    failures.push(
      `清单自洽失败：业务库资料行 ${resourceRows.length} 条，清单资料条目 ${resources.length} 条（有行被静默丢弃）`,
    );
  }
  // ---------- 4. 清单 ----------
  const missingAttachments = resources.filter((item) => item.status === 'missing_file').length;
  const mismatchedAttachments = resources.filter((item) => item.status === 'hash_mismatch').length;
  const unverifiableAttachments = resources.filter((item) => item.status === 'unverified_no_content_hash').length;
  const invalidRefs = resources.filter((item) => item.status === 'invalid_file_ref').length;
  const resourcesWithoutAttachment = resources.filter((item) => item.status === 'no_attachment').length;
  const status = failures.length === 0 ? 'complete' : 'incomplete';

  const manifest = {
    manifestFormat: MANIFEST_FORMAT,
    bundleId: `${stamp()}-${createHash('sha256').update(outDir).digest('hex').slice(0, 8)}`,
    label,
    createdAt: new Date().toISOString(),
    host: process.env.COMPUTERNAME ?? null,
    app: { name: 'shinian', version: pkgVersion(), node: process.version },
    dbSchema: {
      control: { migrations: databases.find((d) => d.role === 'control').migrations },
      tenant: { migrations: primaryEntry.migrations },
      note: '恢复时据此判断版本兼容性：备份的迁移若不属于当前仓库的迁移集合，恢复端会拒绝。',
    },
    consistency: {
      // 清单第一字段就是口径本身：读清单的人不必翻文档也知道这个包能不能当「同一恢复点」。
      status: consistencyStatus,
      sameRestorePointGuaranteed: consistencyStatus === 'stop-the-world-verified',
      restorePointAccepted,
      freezeMode,
      requiredPrecondition: FREEZE_REQUIRED_TEXT,
      fileIntegrityVsCrossDatabase: INTEGRITY_VS_CONSISTENCY_TEXT,
      statusMeaning: {
        'stop-the-world-verified':
          '已按 --offline 声明停机冻结，且探针在整个备份窗口内未观察到写入：这是正式灾备口径的恢复点。',
        'mixed-point-in-time-possible':
          '未声明停机冻结（或为 --online）：控制库与业务库是两次独立快照，可能不在同一时间点。文件完整性仍然成立，但不要把它当成「同一恢复点」。',
        'mixed-point-in-time-observed':
          '探针在备份窗口内确实观察到了写入：控制库快照与业务库快照之间已经发生提交，本包确定不是单一时间点（复审反例的形态）。',
      }[consistencyStatus],
      detection: {
        method:
          '只读连接上的 PRAGMA data_version（其它连接一旦提交就变化）+ -wal 字节数增长；只认增长，' +
          '不把 checkpoint 收缩当成写入，避免把自己关连接造成的收缩误报成用户写入。',
        probeMs,
        anyProbeUsable,
        limitations:
          '证伪式检测：报出变化即确证有提交发生；没有报出不能证明「没有写入者」。' +
          '因此只有声明停机冻结（--offline）才给出 sameRestorePointGuaranteed=true，' +
          '且该承诺的强度不超过「本次观察窗口内未看到写入」这一事实。',
        observedWriteActivity: observedWrites,
        evidence: writeEvidence,
        preflightWriteActivity: preflightEvidence.length > 0,
        duringSnapshotWriteActivity: windowEvidence.length > 0,
        probes: probeReports,
      },
      method:
        '每个库在只读事务中取 SQLite 在线备份快照；附件按业务库快照的 resources.file_ref 逐个复制，' +
        '并用 sha256(文件) === resources.content_hash 断言「文件就是快照记录的那份原件」。',
      crossDatabase:
        '控制库与业务库是两次独立快照（SQLite 无法跨库事务），清单记录各自的 snapshotAt；' +
        '库内一致性各自保证。跨库是否同一时间点取决于本机是否停机冻结，见 status / detection。',
      attachmentOrphansExcluded: orphanFiles,
      documentedIn: 'docs/backup-restore.md',
    },
    resources,
    files,
    databases: databases.map(({ pending, ...rest }) => rest),
    summary: {
      databaseCount: databases.length,
      resourceCount: resourceRows.length,
      resourceChunkCount: primaryEntry.counts.resource_chunks ?? null,
      attachmentCount: resources.filter((item) => item.bundlePath).length,
      attachmentBytes: resourceBytes,
      resourcesWithoutAttachment,
      missingAttachments,
      mismatchedAttachments,
      unverifiableAttachments,
      invalidFileRefs: invalidRefs,
      fileCount: files.length,
      failures,
      consistencyStatus,
      sameRestorePointGuaranteed: consistencyStatus === 'stop-the-world-verified',
      restorePointAccepted,
      observedWriteActivity: observedWrites,
    },
    masterKey: keyInfo,
    integrity: {
      status,
      checkedAt: new Date().toISOString(),
      failures,
      bundleDigest: bundleDigest(files),
    },
    restoreHint: [
      '恢复请用：node scripts/restore-backup.mjs --bundle <本目录> --target <空目录> --master-key-file <主密钥>',
      '恢复脚本会先校验清单、逐文件哈希、库完整性、版本兼容与路径安全，通过后才写入目标目录。',
      '启动恢复实例：SHINIAN_CONTROL_DB=<target>/db/control.sqlite SHINIAN_TENANT_DB=<target>/db/shinian.sqlite SHINIAN_RESOURCE_DIR=<target>/resources',
      `本包一致性口径：${consistencyStatus}（sameRestorePointGuaranteed=${consistencyStatus === 'stop-the-world-verified'}）。`,
      '正式灾备：先停止应用服务及后台写入，再用 --offline 重跑；详见 docs/backup-restore.md。',
    ],
  };
  const manifestDest = wrapPathGuard(() =>
    resolveVerifiedChildPath('备份清单 manifest.json', outDir, 'manifest.json', {
      testRoot: activeTestRoot,
      repoRoot: ROOT,
      kind: 'file',
    }),
  );
  fs.writeFileSync(manifestDest, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // ---------- 5. 结论 ----------
  if (failures.length > 0) {
    for (const line of failures) console.error(`[backup-all] FAIL ${line}`);
    console.error(`[backup-all] 备份不完整：清单 integrity.status=${status}，退出码 1。目录保留以便排查：${outDir}`);
    process.exitCode = 1;
    return;
  }

  console.error(
    `[backup-all] 校验通过：控制库 1 个 + 业务库 ${databases.length - 1} 个，integrity_check=ok，` +
      `foreign_key_check 无错误；附件 ${manifest.summary.attachmentCount} 个（${resourceBytes} 字节）逐个与 content_hash 一致；` +
      `资料 ${manifest.summary.resourceCount} 条（无原件 ${resourcesWithoutAttachment} 条），解析分段 ${manifest.summary.resourceChunkCount ?? '-'} 条随库快照。`,
  );
  console.error(`[backup-all] 清单：${manifestDest}（bundleDigest=${manifest.integrity.bundleDigest}）`);
  if (!restorePointAccepted) {
    console.error('');
    console.error('!!!!!!!!!!!!!!!!!! 拒绝：本包不能作为正式恢复点 !!!!!!!!!!!!!!!!!!');
    console.error(
      `[backup-all] 清单 consistency.status=${consistencyStatus}：备份窗口内观察到写入，` +
        '控制库与业务库已经落在不同时间点（这正是复审反例的形态）。',
    );
    console.error('[backup-all] 文件完整性校验虽已通过，但正式灾备要求「停机或等价全局写入冻结」。');
    console.error('[backup-all] 请停止应用服务与后台写入后加 --offline 重跑（正式口径）；');
    console.error('[backup-all] 若你明确接受在线混合时点，请加 --online 重跑并自行承担该限制。');
    console.error('[backup-all] 目录与清单保留以便排查，但退出码 2 表示「未被接受为恢复点」。');
    console.error('!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!');
    process.exitCode = 2;
    return;
  }
  console.error(
    consistencyStatus === 'stop-the-world-verified'
      ? '[backup-all] 一致性口径：停机冻结后备份，探针未观察到写入 → 可作为正式恢复点（清单 consistency.status=stop-the-world-verified）。'
      : '[backup-all] 一致性口径警告：未声明停机冻结（或已选择在线备份），本包只保证「文件完整性」，' +
        `不承诺控制库与业务库同一时间点（清单 consistency.status=${consistencyStatus}）。正式灾备请停机后加 --offline 重跑。`,
  );
  console.error(
    keyInfo.includedInBackup
      ? '[backup-all] 警告：本目录含主密钥本体与全部业务数据，请隔离保管。'
      : `[backup-all] 主密钥指纹 ${keyInfo.fingerprint} 已记入清单；密钥本体未复制，请单独保管。`,
  );
  process.stdout.write(`${outDir}\n`);
}

/**
 * 只在「直接执行」时跑 main()。
 * 事故根因：`node -e "import('./scripts/backup-all.mjs')"` 做语法自检时，模块末尾无条件
 * main() 让脚本在没有参数的情况下回退到仓库默认 db/ 与 backups/。语法检查请用 node --check。
 */
if (isDirectRun()) {
  main().catch((err) => {
    if (err instanceof CliError) {
      console.error(`[backup-all] 拒绝(${err.kind}): ${err.message}`);
      if (Array.isArray(err.detail)) for (const line of err.detail) console.error(`  - ${line}`);
      else if (err.detail) console.error(`  ${err.detail}`);
      // 测试隔离越界沿用退出码 3；「测试模式缺少合法 SHINIAN_TEST_ROOT」的 fail-closed
      // 拒绝使用契约 §5.2 的统一拒绝码 4（与运行时命令门禁一致）。
      process.exitCode = err.kind === 'test_isolation'
        ? (err.causeCode === MISSING_TEST_ROOT_CAUSE ? 4 : 3)
        : 2;
      return;
    }
    console.error(`[backup-all] 失败: ${err && err.message ? err.message : String(err)}`);
    process.exitCode = 1;
  });
}

export { main, isDirectRun, resolveSet, resolveResourceDir, realLocation, assertTestIsolation, WriteProbe };
