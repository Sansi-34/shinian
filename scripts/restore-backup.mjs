#!/usr/bin/env node
/**
 * 拾念 SHINIAN —— 从全量备份包恢复到全新隔离目录（P0-02）
 *
 * 为什么需要它：旧的 scripts/restore.mjs 只认单库 .sqlite 文件，既拉不动
 * backup-all.mjs 的多库备份集，也根本不看附件清单——恢复完看起来成功，资料原件却是空的
 * （AUDIT-009B P0-02）。本脚本只接受 manifestFormat=2 的备份包，并且「先校验、再暂存、
 * 最后切换」，任何一步不通过都不动目标目录。
 *
 * 顺序（不可调换）：
 *   1) 清单存在 / 格式版本 / 字段齐全
 *   2) 路径安全：清单里每个路径都必须是包内相对路径，禁止绝对路径与 .. 穿越；目标不得落在包内
 *   3) 逐文件校验：bytes + sha256，数量一致，bundleDigest 一致（任何改动都会被发现）
 *   4) 版本兼容：备份里的迁移必须都属于当前仓库的迁移集合（来自更新版本的备份直接拒绝）
 *   5) 数据库完整性：integrity_check / foreign_key_check / 关键计数与清单一致
 *   6) 附件一致性：清单里的每个附件都在包里、哈希一致，且与库内 resources.content_hash 一致；
 *      清单自洽（附件条目 = 资料→附件条目 = 包内 role=resource 文件，业务库资料行数 = 清单资料条目数）；
 *      无本地原件的资料按 no_attachment 跳过；有原件但库内 content_hash 为空 = 无法验证 → 拒绝。
 *   7) 主密钥：给 --master-key-file 就校验指纹并实际解密一条凭据；没给或指纹不符 →
 *      restoreReport.configRestored=false，明确说明哪部分配置不可恢复，退出码 3
 *   8) 暂存目录里重新复核通过后才切换：目标不存在 → 原子 rename；目标已存在且 --force →
 *      先把原目录改名为 <target>.pre-restore-<时间戳> 再切换（原数据不被删除）
 *
 * 用法：
 *   node scripts/restore-backup.mjs --bundle <备份目录> --target <新目录>
 *        [--master-key-file <主密钥>] [--force] [--require-key] [--verify-only] [--verify-report <路径>]
 *
 * 退出码：
 *   0 = 恢复完成，密钥校验通过（或备份里没有加密配置）
 *   1 = 校验/恢复失败：目标目录未被修改
 *   3 = 数据已恢复，但加密配置不可恢复（主密钥缺失或不匹配），报告里写明原因；
 *       --verify-only 时同样返回 3，表示「能恢复数据但配置恢复不了」
 *
 * 停机灾备口径（REAUDIT-009C-01 §4，详见 docs/backup-restore.md）：
 *   恢复只证明「文件完整性」（逐文件 sha256 / integrity_check / 附件与业务库对齐）。
 *   它无法把备份时已经错开的控制库与业务库「补回同一时间点」。因此本脚本把清单里的
 *   consistency.status 原样写进恢复报告并打印：mixed-point-in-time-* 的包恢复后仍是混合时点。
 *
 * 测试隔离（SHINIAN_TEST_ROOT）：设置后进入测试模式，--bundle / --target / --master-key-file /
 *   --verify-report 解析后的真实位置（含符号链接、Windows 目录联接）必须落在该临时根内，
 *   且不得指向仓库默认的 db/、backups/；不满足立即失败，不写入目标目录。
 */
import Database from 'better-sqlite3';
import { createDecipheriv, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TestIsolationError,
  assertDirectoryTreeNoLinks,
  assertNoSymlinkOrJunctionInChain,
  assertSafeRelativePath,
  isDirectRun as isDirectRunModule,
  isInsidePath,
  isTestMode,
  mkdirChainSafe,
  normalizeForCompare,
  resolveCanonicalPathStrict,
  resolveTestRootStrict,
  resolveVerifiedChildPath,
  validatePathForIsolation,
} from './lib/testIsolation.mjs';
import { enforceEntryGate } from './lib/testCommandGate.mjs';

const SELF = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF), '..');
const SUPPORTED_FORMATS = [2];
const MASTER_KEY_FP_PREFIX = 'shinian:master-key:v1:';
const AAD = { aiSettings: 'shinian:ai-settings:v1', mcpServer: 'shinian:mcp-server:v1' };
const FREEZE_REQUIRED_TEXT =
  '正式支持范围：必须停止应用服务及其后台写入（或等价的全局写入冻结）之后，才执行完整备份；' +
  '未冻结的在线备份不承诺控制库与业务库落在同一恢复点。';

/**
 * 直接执行判定：只有 `node scripts/restore-backup.mjs` 才允许跑 main()。
 * 理由与 backup-all.mjs 相同：`node -e "import(...)"` 之类的语法自检不能让恢复逻辑
 * 在缺少 --bundle/--target 的情况下自行执行。语法检查请用 node --check。
 */
function isDirectRun() {
  return isDirectRunModule(import.meta.url);
}

/**
 * 契约 §5.3 强制接入点：运行时测试命令门禁。
 * 仅在测试模式（NODE_ENV=test / SHINIAN_TEST_MODE=1）执行；生产模式完全不执行（本 CLI 也是正式工具）。
 * 未命中 test_whitelist.json 的已批准条目 → 结构化 stderr + 退出码 4，零副作用。
 */
function enforceTestCommandGate() {
  if (!isTestMode(process.env)) return null;
  const result = enforceEntryGate({ argv: process.argv.slice(2), entryFile: 'scripts/restore-backup.mjs', emit: false });
  if (result.exitCode !== 0) {
    console.error(`[restore] 拒绝(test_command_not_approved): ${result.verdict.reason}`);
    console.error(`[test-command-gate] test_command_not_approved ${JSON.stringify(result.record)}`);
    process.exit(result.exitCode);
  }
  return result.verdict;
}

/** 严格解析后的真实位置（复用统一路径隔离契约，禁止失败后回退字面路径）。 */
function realLocation(target) {
  return resolveCanonicalPathStrict('路径', target);
}

function testRoot() {
  return resolveTestRootStrict(ROOT);
}

/** 测试模式路径隔离：规范化一次、校验一次，返回已验证的确定绝对路径供下游直接消费。 */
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
      throw new RestoreError('test_isolation', err.message, err.detail);
    }
    throw err;
  }
}

class RestoreError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail ?? null;
  }
}

function opts() {
  const out = { force: false, requireKey: false, verifyOnly: false };
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const item = argv[i];
    if (item === '--help' || item === '-h') out.help = true;
    else if (item === '--force') out.force = true;
    else if (item === '--require-key') out.requireKey = true;
    else if (item === '--verify-only') out.verifyOnly = true;
    else if (['--bundle', '--target', '--master-key-file', '--verify-report'].includes(item)) {
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new RestoreError('bad_args', `${item} 缺少值`);
      out[item.slice(2).replace(/-([a-z])/g, (_m, c) => c.toUpperCase())] = value;
      i += 1;
    } else {
      throw new RestoreError('bad_args', `未知参数: ${item}`);
    }
  }
  return out;
}

function usage() {
  console.error(
    [
      '用法: node scripts/restore-backup.mjs --bundle <备份目录> --target <新目录> [选项]',
      '  --bundle <dir>            必填，backup-all.mjs 产出的备份目录（含 manifest.json）',
      '  --target <dir>            必填，恢复目标目录（不存在或指向空目录；已存在需 --force）',
      '  --master-key-file <path>  主密钥文件；提供后会校验指纹并实际解密一条已保存凭据',
      '  --require-key             缺少或不匹配主密钥时直接失败（默认：数据照常恢复，退出码 3）',
      '  --force                   目标目录已存在且非空时，先改名为 <target>.pre-restore-<时间戳>',
      '  --verify-only             只做校验，不写任何文件（含备份包与目标目录）',
      '  --verify-report <path>    配合 --verify-only 使用：把校验报告写到指定路径',
    ].join('\n'),
  );
}

function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function bundleDigest(files) {
  const lines = files.map((entry) => `${entry.path}\u0000${entry.sha256}`).sort().join('\n');
  return createHash('sha256').update(lines, 'utf8').digest('hex');
}

function masterKeyFingerprint(raw) {
  const text = String(raw).trim();
  if (!/^[0-9a-fA-F]{64}$/.test(text)) return { ok: false, reason: '主密钥文件格式无效（需要 64 位 hex）' };
  const digest = createHash('sha256').update(`${MASTER_KEY_FP_PREFIX}${text.toLowerCase()}`, 'utf8').digest('hex');
  return { ok: true, fingerprint: `mk1:${digest.slice(0, 32)}`, key: Buffer.from(text, 'hex') };
}

/** 清单里只允许包内相对路径；任何绝对路径 / 盘符 / .. 一律拒绝。 */
function safeRelative(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  const normalized = input.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) return null;
  const parts = normalized.split('/').filter((part) => part && part !== '.');
  if (parts.length === 0) return null;
  if (parts.some((part) => part === '..')) return null;
  return parts.join('/');
}

function insidePath(parent, child) {
  return isInsidePath(parent, child);
}

function repoMigrations() {
  const collect = (dir) => {
    try {
      return fs.readdirSync(path.join(ROOT, dir)).filter((name) => name.endsWith('.sql'));
    } catch {
      return [];
    }
  };
  return { tenant: collect('drizzle/migrations'), control: collect('drizzle/control-migrations') };
}

function openReadonly(file) {
  return new Database(file, { readonly: true, fileMustExist: true });
}

function inspectDb(file, tables) {
  const db = openReadonly(file);
  try {
    const integrity = db.pragma('integrity_check', { simple: true });
    const fk = db.pragma('foreign_key_check').length;
    const names = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name),
    );
    const counts = {};
    for (const table of tables) {
      counts[table] = names.has(table) ? Number(db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c) : null;
    }
    // 清单里的 _tables 是表数量：同样复核，确保「清单说的库」就是「包里的库」。
    counts._tables = names.size;
    const migrations = names.has('_migrations')
      ? db.prepare('SELECT name FROM _migrations ORDER BY name').all().map((r) => String(r.name))
      : [];
    return { integrity, foreignKeyViolations: fk, counts, migrations, tables: [...names] };
  } finally {
    db.close();
  }
}

/** 用给定主密钥实际解一条凭据：指纹对得上还不够，能解出来才算真的能恢复配置。 */
function tryDecryptKey(key, dbFile) {
  const db = openReadonly(dbFile);
  try {
    const names = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
    );
    const result = { aiSettings: 'absent', mcpServer: 'absent' };
    if (names.has('ai_settings')) {
      const row = db.prepare('SELECT api_key_ciphertext AS c FROM ai_settings LIMIT 1').get();
      if (row && row.c) result.aiSettings = decryptOne(row.c, AAD.aiSettings, key);
    }
    if (names.has('mcp_servers')) {
      const row = db
        .prepare("SELECT auth_token_ciphertext AS c FROM mcp_servers WHERE auth_token_ciphertext IS NOT NULL LIMIT 1")
        .get();
      if (row && row.c) result.mcpServer = decryptOne(row.c, AAD.mcpServer, key);
    }
    return result;
  } finally {
    db.close();
  }
}

function decryptOne(ciphertext, aad, key) {
  try {
    const parts = String(ciphertext).split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') return 'bad_format';
    const iv = Buffer.from(parts[1], 'base64');
    const tag = Buffer.from(parts[2], 'base64');
    const data = Buffer.from(parts[3], 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(tag);
    decipher.update(data);
    decipher.final();
    return 'ok';
  } catch {
    return 'failed';
  }
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function main() {
  // ---- -1. 运行时门禁（仅测试模式）：未命中已批准条目 → stderr + 退出码 4，零副作用 ----
  enforceTestCommandGate();

  // ---- 0. 测试隔离 fail-closed：缺合法 SHINIAN_TEST_ROOT 时早于任何读取/写入拒绝 ----
  // 任何读取/写入之前规范化并校验，后续直接消费校验返回的确定绝对路径。
  let activeTestRoot = null;
  try {
    activeTestRoot = testRoot();
  } catch (err) {
    if (err instanceof TestIsolationError) {
      throw new RestoreError('test_isolation', err.message, err.detail);
    }
    throw err;
  }

  const args = opts();
  if (args.help) {
    usage();
    return 0;
  }
  if (!args.bundle) {
    usage();
    throw new RestoreError('bad_args', '--bundle 必填');
  }
  if (!args.target) {
    usage();
    throw new RestoreError('bad_args', '--target 必填');
  }

  const wrapPathGuard = (fn, fallbackCode = 'unsafe_path') => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof TestIsolationError) {
        throw new RestoreError(activeTestRoot ? 'test_isolation' : fallbackCode, err.message, err.detail);
      }
      throw err;
    }
  };

  const bundleDir = activeTestRoot
    ? assertTestIsolation('--bundle 备份目录', args.bundle, { kind: 'dir' })
    : wrapPathGuard(() => resolveCanonicalPathStrict('--bundle 备份目录', args.bundle));

  let targetDir = activeTestRoot
    ? assertTestIsolation('--target 恢复目标目录', args.target, { kind: 'dir', mustBeStrictChild: true })
    : path.resolve(args.target);
  // 无论测试模式还是正式模式，--target 自身及其路径链都不允许包含任何符号链接或目录联接
  targetDir = wrapPathGuard(
    () =>
      assertNoSymlinkOrJunctionInChain('--target 恢复目标目录', args.target, {
        testRoot: activeTestRoot,
        repoRoot: ROOT,
      }),
    'unsafe_target',
  );

  const verifiedMasterKeyFile = args.masterKeyFile
    ? activeTestRoot
      ? assertTestIsolation('--master-key-file 主密钥', args.masterKeyFile, { kind: 'file', mustBeStrictChild: true })
      : wrapPathGuard(() => resolveCanonicalPathStrict('--master-key-file 主密钥', args.masterKeyFile))
    : null;
  let verifiedVerifyReport = args.verifyReport
    ? activeTestRoot
      ? assertTestIsolation('--verify-report 校验报告', args.verifyReport, { kind: 'file', mustBeStrictChild: true })
      : path.resolve(args.verifyReport)
    : null;
  if (verifiedVerifyReport) {
    verifiedVerifyReport = wrapPathGuard(() =>
      assertNoSymlinkOrJunctionInChain('--verify-report 校验报告', args.verifyReport, {
        testRoot: activeTestRoot,
        repoRoot: ROOT,
      }),
    );
  }
  const report = {
    tool: 'restore-backup.mjs',
    startedAt: new Date().toISOString(),
    bundle: bundleDir,
    target: targetDir,
    checks: [],
    configRestored: null,
    status: 'unknown',
  };
  const pass = (name, detail) => {
    report.checks.push({ name, ok: true, detail });
    console.error(`[restore] PASS ${name}${detail ? ` — ${detail}` : ''}`);
  };
  const fail = (name, detail) => {
    report.checks.push({ name, ok: false, detail });
    console.error(`[restore] FAIL ${name}${detail ? ` — ${detail}` : ''}`);
  };

  // ---------- 1. 清单 ----------
  let bundleStat;
  try {
    bundleStat = fs.lstatSync(bundleDir);
  } catch {
    throw new RestoreError('bundle_missing', `备份目录不存在：${bundleDir}`);
  }
  if (bundleStat.isSymbolicLink() || !bundleStat.isDirectory()) {
    throw new RestoreError('bundle_missing', `备份目录不存在或不是有效目录：${bundleDir}`);
  }
  let manifestPath;
  try {
    manifestPath = resolveVerifiedChildPath('备份清单 manifest.json', bundleDir, 'manifest.json', {
      testRoot: activeTestRoot,
      repoRoot: ROOT,
      kind: 'file',
      mustExist: true,
    });
  } catch (err) {
    if (err instanceof TestIsolationError && err.causeCode === 'ENOENT') {
      throw new RestoreError('manifest_missing', `备份目录缺少 manifest.json：${bundleDir}`);
    }
    if (err instanceof TestIsolationError) {
      throw new RestoreError(activeTestRoot ? 'test_isolation' : 'unsafe_path', err.message, err.detail);
    }
    throw err;
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new RestoreError('manifest_invalid', `manifest.json 无法解析: ${err.message}`);
  }
  if (!SUPPORTED_FORMATS.includes(manifest.manifestFormat)) {
    throw new RestoreError(
      'format_unsupported',
      `不支持的备份格式：manifestFormat=${manifest.manifestFormat}（本脚本支持 ${SUPPORTED_FORMATS.join('/')}）`,
    );
  }
  for (const field of ['files', 'databases', 'resources', 'integrity', 'masterKey', 'dbSchema', 'app']) {
    if (manifest[field] === undefined || manifest[field] === null) {
      throw new RestoreError('manifest_incomplete', `manifest.json 缺少必需字段: ${field}`);
    }
  }
  if (!Array.isArray(manifest.files) || !Array.isArray(manifest.databases) || !Array.isArray(manifest.resources)) {
    throw new RestoreError('manifest_invalid', 'manifest.json 的 files / databases / resources 必须为数组');
  }
  pass('清单读取与格式版本', `manifestFormat=${manifest.manifestFormat}, bundleId=${manifest.bundleId}`);
  // 备份用什么前提生成的，恢复就必须原样告诉使用者：恢复不能再造一个时间点。
  const bundleConsistency = manifest.consistency ?? {};
  if (bundleConsistency.status && bundleConsistency.status !== 'stop-the-world-verified') {
    console.error(
      `[restore] 注意：清单 consistency.status=${bundleConsistency.status} —— ` +
        `该备份不是在停机冻结前提下取得的，恢复后仍是混合时点。${FREEZE_REQUIRED_TEXT}`,
    );
  }

  // ---------- 2. 路径安全（读取/哈希/打开 SQLite 之前一次性校验全部派生路径） ----------
  if (normalizeForCompare(targetDir) === normalizeForCompare(bundleDir)) {
    throw new RestoreError('unsafe_target', '目标目录不能等于备份目录');
  }
  if (insidePath(bundleDir, targetDir)) {
    throw new RestoreError('unsafe_target', '目标目录不能位于备份目录内部（会污染备份包）');
  }
  // 反向也要挡：目标目录若是备份目录的上级，--force 切换会把备份包本身改名/换掉。
  if (insidePath(targetDir, bundleDir)) {
    throw new RestoreError(
      'unsafe_target',
      `备份目录位于目标目录内部，恢复切换会覆盖备份包本身：bundle=${bundleDir} target=${targetDir}`,
    );
  }

  const planned = [];
  const verifiedBundleFileMap = new Map();
  for (const entry of manifest.files) {
    const rel = safeRelative(entry.path);
    if (!rel) throw new RestoreError('unsafe_path', `清单里存在不安全路径: ${entry.path}`);
    const checkedRel = wrapPathGuard(() => assertSafeRelativePath(`清单文件 ${entry.path}`, entry.path).normalized);
    if (checkedRel !== rel) {
      throw new RestoreError('unsafe_path', `清单里存在不安全路径（含歧义段）: ${entry.path}`);
    }
    const verifiedBundlePath = wrapPathGuard(() =>
      resolveVerifiedChildPath(`备份包文件 ${rel}`, bundleDir, rel, {
        testRoot: activeTestRoot,
        repoRoot: ROOT,
        kind: 'file',
        mustExist: false,
      }),
    );
    planned.push({ ...entry, path: rel, verifiedBundlePath });
    verifiedBundleFileMap.set(rel, verifiedBundlePath);
  }

  const restorePaths = new Set(planned.map((entry) => entry.path));
  const verifiedDbBundlePaths = new Map();
  for (const db of manifest.databases) {
    const rel = safeRelative(db.restorePath);
    if (!rel) throw new RestoreError('unsafe_path', `数据库恢复路径不安全: ${db.restorePath}`);
    wrapPathGuard(() => assertSafeRelativePath(`数据库路径 ${db.restorePath}`, db.restorePath));
    if (!restorePaths.has(rel)) {
      throw new RestoreError('manifest_incomplete', `数据库 ${db.restorePath} 没有出现在文件清单里`);
    }
    const verifiedDbPath = verifiedBundleFileMap.get(rel);
    if (!verifiedDbPath) {
      throw new RestoreError('unsafe_path', `数据库恢复路径未通过安全校验: ${db.restorePath}`);
    }
    verifiedDbBundlePaths.set(db.restorePath, verifiedDbPath);
  }

  const verifiedResourceBundlePaths = new Map();
  for (const item of manifest.resources) {
    if (!item.bundlePath) continue;
    const rel = safeRelative(item.bundlePath);
    if (!rel) throw new RestoreError('unsafe_path', `清单里存在不安全路径（资料附件）: ${item.bundlePath}`);
    const checkedRel = wrapPathGuard(() =>
      assertSafeRelativePath(`资料附件路径 ${item.bundlePath}`, item.bundlePath).normalized,
    );
    if (checkedRel !== rel) {
      throw new RestoreError('unsafe_path', `清单里存在不安全路径（资料附件含歧义段）: ${item.bundlePath}`);
    }
    const verifiedResPath = wrapPathGuard(() =>
      resolveVerifiedChildPath(`备份包资料附件 ${rel}`, bundleDir, rel, {
        testRoot: activeTestRoot,
        repoRoot: ROOT,
        kind: 'file',
        mustExist: false,
      }),
    );
    verifiedResourceBundlePaths.set(item.bundlePath, verifiedResPath);
  }
  pass('路径安全', `${planned.length} 个路径均为包内非链接相对路径，无 .. 穿越与链接逃逸，目标不在包内`);

  // ---------- 3. 逐文件校验 ----------
  const fileProblems = [];
  for (const entry of planned) {
    const full = entry.verifiedBundlePath;
    let st;
    try {
      st = fs.lstatSync(full);
    } catch {
      fileProblems.push(`${entry.path}: 文件缺失`);
      continue;
    }
    if (st.isSymbolicLink()) {
      throw new RestoreError(
        activeTestRoot ? 'test_isolation' : 'unsafe_path',
        `备份包文件为符号链接，已拒绝读取：${entry.path}`,
      );
    }
    if (!st.isFile()) {
      fileProblems.push(`${entry.path}: 文件缺失`);
      continue;
    }
    const bytes = st.size;
    if (typeof entry.bytes === 'number' && bytes !== entry.bytes) {
      fileProblems.push(`${entry.path}: 字节数 ${bytes} != 清单 ${entry.bytes}`);
      continue;
    }
    const digest = sha256File(full);
    if (digest !== entry.sha256) {
      fileProblems.push(`${entry.path}: sha256 ${digest} != 清单 ${entry.sha256}`);
    }
  }
  if (fileProblems.length > 0) {
    for (const problem of fileProblems) fail('逐文件哈希', problem);
    throw new RestoreError('hash_mismatch', `备份包校验失败：${fileProblems.length} 个文件缺失或被改动`, fileProblems);
  }
  const digestOfBundle = bundleDigest(planned);
  if (manifest.integrity.bundleDigest !== digestOfBundle) {
    throw new RestoreError(
      'digest_mismatch',
      `bundleDigest 不一致：清单 ${manifest.integrity.bundleDigest} / 实际 ${digestOfBundle}`,
    );
  }
  if (manifest.integrity.status !== 'complete') {
    throw new RestoreError(
      'bundle_incomplete',
      `备份清单标记为 ${manifest.integrity.status}，拒绝完整恢复`,
      manifest.integrity.failures ?? [],
    );
  }
  pass(
    '逐文件哈希 + bundleDigest',
    `${planned.length} 个文件全部一致，bundleDigest=${digestOfBundle.slice(0, 16)}…`,
  );
  // 清单之外多出来的文件：使用 lstatSync + realpath 严防目录树中隐藏的 symlink/junction，遇链接立即拒绝。
  const extraBundleFiles = [];
  const allBundleFiles = wrapPathGuard(() =>
    assertDirectoryTreeNoLinks('备份包目录内容检查', bundleDir, {
      testRoot: activeTestRoot,
      repoRoot: ROOT,
    }),
  );
  for (const item of allBundleFiles) {
    if (item.relativePath !== 'manifest.json' && !restorePaths.has(item.relativePath)) {
      extraBundleFiles.push(item.relativePath);
    }
  }
  if (extraBundleFiles.length > 0) {
    console.error(
      `[restore] 注意：备份包里有 ${extraBundleFiles.length} 个文件不在清单内，不会恢复：${extraBundleFiles.slice(0, 5).join(', ')}`,
    );
  }
  report.bundleFilesNotInManifest = extraBundleFiles;

  // ---------- 4. 版本兼容 ----------
  const local = repoMigrations();
  const unknownTenant = (manifest.dbSchema.tenant.migrations.names ?? []).filter(
    (name) => !local.tenant.includes(name),
  );
  const unknownControl = (manifest.dbSchema.control.migrations.names ?? []).filter(
    (name) => !local.control.includes(name),
  );
  if (unknownTenant.length > 0 || unknownControl.length > 0) {
    throw new RestoreError(
      'version_incompatible',
      `备份包含当前版本不认识的迁移（来自更新版本的应用）：业务库 ${unknownTenant.join(', ') || '无'}；控制库 ${unknownControl.join(', ') || '无'}`,
    );
  }
  const pendingMigrations = {
    tenant: local.tenant.filter((name) => !(manifest.dbSchema.tenant.migrations.names ?? []).includes(name)),
    control: local.control.filter((name) => !(manifest.dbSchema.control.migrations.names ?? []).includes(name)),
  };
  pass(
    '版本兼容',
    `业务库迁移 ${manifest.dbSchema.tenant.migrations.count} 条、控制库 ${manifest.dbSchema.control.migrations.count} 条均被当前版本识别；` +
      `启动时会自动补齐 ${pendingMigrations.tenant.length} + ${pendingMigrations.control.length} 条新迁移`,
  );

  // ---------- 5. 数据库完整性 + 附件一致性（在包内只读校验） ----------
  // 计数键以清单为准：清单里列了哪些表，就逐个复核哪些表（不做「只查固定几张表」的弱化）。
  const tableListFor = (db) =>
    Object.keys(db.counts ?? {}).filter((key) => key !== '_tables');
  for (const db of manifest.databases) {
    const file = verifiedDbBundlePaths.get(db.restorePath);
    const info = inspectDb(file, tableListFor(db));
    if (info.integrity !== 'ok') {
      fail('数据库完整性', `${db.restorePath}: integrity_check=${info.integrity}`);
      throw new RestoreError('db_integrity', `${db.restorePath} integrity_check=${info.integrity}`);
    }
    if (info.foreignKeyViolations !== 0) {
      throw new RestoreError('db_fk', `${db.restorePath} foreign_key_check 发现 ${info.foreignKeyViolations} 处问题`);
    }
    if (db.migrations && typeof db.migrations.count === 'number' && info.migrations.length !== db.migrations.count) {
      throw new RestoreError(
        'db_migrations',
        `${db.restorePath} 迁移记录数 ${info.migrations.length} != 清单 ${db.migrations.count}`,
      );
    }
    if (db.counts) {
      const mismatched = Object.entries(db.counts)
        .filter(([table, value]) => typeof value === 'number' && info.counts[table] !== value)
        .map(([table, value]) => `${table}: 包内 ${info.counts[table]} / 清单 ${value}`);
      if (mismatched.length > 0) {
        throw new RestoreError('db_counts', `${db.restorePath} 记录数与清单不一致：${mismatched.join('; ')}`);
      }
    }
    pass('数据库完整性', `${db.restorePath}: integrity=ok, fk=0, 迁移 ${info.migrations.length} 条，计数与清单一致`);
  }

  // 附件：清单 → 包内文件 → 库内 content_hash 三方对齐
  const tenantDbs = manifest.databases.filter((db) => db.role !== 'control');
  const primaryTenant = tenantDbs[0];
  if (!primaryTenant) throw new RestoreError('manifest_incomplete', '清单里没有业务库，无法核对资料与附件');
  const verifiedPrimaryTenantBundlePath = verifiedDbBundlePaths.get(primaryTenant.restorePath);
  const attachmentProblems = [];
  let attachmentsChecked = 0;
  let resourcesWithoutAttachment = 0;
  for (const item of manifest.resources) {
    // 没有本地原件的资料（text/url/github）本来就该没有附件：不当作缺件。
    if (item.status === 'no_attachment' || (!item.fileRef && !item.bundlePath)) {
      if (item.status !== 'no_attachment') {
        attachmentProblems.push(`资料 ${item.id} 既没有 file_ref 也没有 no_attachment 标记（清单口径不一致）`);
      }
      resourcesWithoutAttachment += 1;
      continue;
    }
    if (!item.bundlePath) {
      attachmentProblems.push(`资料 ${item.id} 没有对应附件路径（清单记录 fileRef=${item.fileRef}）`);
      continue;
    }
    attachmentsChecked += 1;
    const full = verifiedResourceBundlePaths.get(item.bundlePath);
    if (!full || !fs.existsSync(full)) {
      attachmentProblems.push(`资料 ${item.id} 的附件缺失: ${item.bundlePath}`);
      continue;
    }
    const digest = sha256File(full);
    if (digest !== item.sha256) attachmentProblems.push(`资料 ${item.id} 附件哈希不符: ${item.bundlePath}`);
    if (item.contentHashMatches === false) attachmentProblems.push(`资料 ${item.id} 清单标记 content_hash 不一致`);
    const db = openReadonly(verifiedPrimaryTenantBundlePath);
    try {
      const row = db.prepare('SELECT file_ref AS f, content_hash AS h FROM resources WHERE id = ?').get(item.id);
      if (!row) attachmentProblems.push(`资料 ${item.id} 在业务库中不存在（清单与库不一致）`);
      else {
        if (row.f !== item.fileRef) attachmentProblems.push(`资料 ${item.id} file_ref 与库不一致: ${row.f}`);
        if (row.h && row.h !== digest) attachmentProblems.push(`资料 ${item.id} 附件哈希与库内 content_hash 不一致`);
      }
    } finally {
      db.close();
    }
  }
  // 清单自洽：附件条目数 ↔ 清单声称的附件数 ↔ 包内 role=resource 文件数，三者必须一致。
  if (
    typeof manifest.summary?.attachmentCount === 'number'
    && manifest.summary.attachmentCount !== attachmentsChecked
  ) {
    attachmentProblems.push(
      `清单声称附件 ${manifest.summary.attachmentCount} 个，实际可核对的资料→附件条目 ${attachmentsChecked} 条`,
    );
  }
  const manifestAttachmentPaths = new Set(
    manifest.resources.filter((item) => item.bundlePath).map((item) => item.bundlePath),
  );
  for (const entry of manifest.files) {
    if (entry.role !== 'resource') continue;
    if (!manifestAttachmentPaths.has(entry.path)) {
      attachmentProblems.push(`包内附件 ${entry.path} 没有任何资料条目指向它（资料↔附件对应关系不完整）`);
    }
  }
  for (const entry of manifest.resources) {
    if (entry.status === 'unverified_no_content_hash') {
      attachmentProblems.push(
        `资料 ${entry.id} 的原件无法校验（库内 content_hash 为空），不能作为已验证的完整恢复点`,
      );
    }
    if (entry.status === 'invalid_file_ref' || entry.status === 'missing_file' || entry.status === 'hash_mismatch') {
      attachmentProblems.push(`资料 ${entry.id} 在备份清单里就是 ${entry.status}，拒绝完整恢复`);
    }
  }
  // 库里有多少条资料行，清单就该有多少条资料条目：带原件的行被静默丢弃必须报错；
  // 只有「无原件」的行没进清单（旧版 backup-all 的产物）属于清单覆盖面不足，降级为警告，
  // 因为数据本身确实在库里、恢复无损。
  {
    const db = openReadonly(verifiedPrimaryTenantBundlePath);
    try {
      const hasResources = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='resources'")
        .get();
      const rows = hasResources
        ? db.prepare('SELECT id, file_ref AS f FROM resources').all()
        : [];
      const manifestIds = new Set(manifest.resources.map((item) => item.id));
      const dropped = rows.filter((row) => !manifestIds.has(row.id));
      const droppedWithFile = dropped.filter((row) => row.f);
      if (droppedWithFile.length > 0) {
        attachmentProblems.push(
          `业务库资料行 ${rows.length} 条，清单资料条目 ${manifest.resources.length} 条；` +
            `${droppedWithFile.length} 条带原件的资料没有对应条目：${droppedWithFile
              .slice(0, 3)
              .map((row) => `${row.id}(${row.f})`)
              .join(', ')}`,
        );
      } else if (dropped.length > 0) {
        console.error(
          `[restore] 注意：业务库有 ${dropped.length} 条无原件的资料没有进清单（旧版备份产物，数据本身完好）。`,
        );
        report.manifestMissingNoAttachmentRows = dropped.length;
      }
    } finally {
      db.close();
    }
  }
  if (attachmentProblems.length > 0) {
    for (const problem of attachmentProblems) fail('附件一致性', problem);
    throw new RestoreError('attachment_invalid', `附件校验失败：${attachmentProblems.length} 处问题`, attachmentProblems);
  }
  pass(
    '附件一致性',
    `${manifest.resources.length} 条资料（其中无原件 ${resourcesWithoutAttachment} 条）/ ${attachmentsChecked} 个附件，` +
      `包内哈希 = 清单 = 库内 content_hash`,
  );

  // ---------- 6. 主密钥 ----------
  const encryptedConfig = manifest.masterKey.encryptedConfig ?? {};
  const hasEncryptedConfig =
    Number(encryptedConfig.aiSettingsRows ?? 0) > 0 || Number(encryptedConfig.mcpServersRows ?? 0) > 0;
  let keyState = { provided: false, fingerprintMatch: null, decrypt: null };
  if (verifiedMasterKeyFile) {
    const keyFile = verifiedMasterKeyFile;
    if (!fs.existsSync(keyFile)) {
      throw new RestoreError('key_missing', `主密钥文件不存在：${keyFile}`);
    }
    const parsed = masterKeyFingerprint(fs.readFileSync(keyFile, 'utf8'));
    if (!parsed.ok) throw new RestoreError('key_invalid', `${parsed.reason}: ${keyFile}`);
    keyState.provided = true;
    keyState.fingerprint = parsed.fingerprint;
    keyState.expectedFingerprint = manifest.masterKey.fingerprint;
    keyState.fingerprintMatch = parsed.fingerprint === manifest.masterKey.fingerprint;
    if (!keyState.fingerprintMatch) {
      fail(
        '主密钥指纹',
        `不匹配：给定 ${parsed.fingerprint} / 备份要求 ${manifest.masterKey.fingerprint ?? '(备份未记录)'}；` +
          'AI Key 与 MCP token 的密文无法解密，这部分配置不可恢复',
      );
    } else {
      pass('主密钥指纹', `${parsed.fingerprint} 与备份清单一致`);
      const decrypted = tryDecryptKey(parsed.key, verifiedPrimaryTenantBundlePath);
      keyState.decrypt = decrypted;
      if (decrypted.aiSettings === 'failed' || decrypted.mcpServer === 'failed') {
        fail(
          '凭据解密',
          `指纹一致但实际解密失败：ai_settings=${decrypted.aiSettings}, mcp=${decrypted.mcpServer}`,
        );
        keyState.fingerprintMatch = false;
      } else {
        pass(
          '凭据解密',
          `ai_settings=${decrypted.aiSettings}, mcp_servers=${decrypted.mcpServer}（ok 表示已用这把钥匙真实解开一条密文）`,
        );
      }
    }
  } else {
    keyState.expectedFingerprint = manifest.masterKey.fingerprint;
  }

  const keyOk = keyState.provided && keyState.fingerprintMatch === true;
  report.configRestored = hasEncryptedConfig ? keyOk : true;
  if (hasEncryptedConfig && !keyOk) {
    report.unrecoverableConfig = [
      'ai_settings.api_key_ciphertext（BYOK 模型 API Key，AES-256-GCM）',
      'mcp_servers.auth_token_ciphertext（MCP 服务器 token）',
    ];
    if (args.requireKey) {
      throw new RestoreError(
        'key_required',
        `备份含加密凭据但主密钥不可用（${keyState.provided ? '指纹不匹配' : '未提供 --master-key-file'}）；` +
          '按 --require-key 要求中止，目标目录未做任何修改。',
      );
    }
    console.error(
      '[restore] 警告：备份含加密凭据，但主密钥不可用 —— 恢复后 AI Key 与 MCP token 无法解密（需在应用里重新填写）。',
    );
    for (const line of report.unrecoverableConfig) console.error(`[restore] 不可恢复的配置：${line}`);
  }
  report.masterKey = keyState;
  report.attachments = { checked: attachmentsChecked, withoutAttachment: resourcesWithoutAttachment };

  if (args.verifyOnly) {
    report.status = report.configRestored ? 'verified' : 'verified-without-config';
    report.finishedAt = new Date().toISOString();
    // 只读校验不许往备份包里写东西（写进包里会改变 bundleDigest 覆盖的目录内容，
    // 也违背「--verify-only 不动任何文件」的承诺）。需要留证据时显式给 --verify-report。
    if (verifiedVerifyReport) {
      const reportPath = verifiedVerifyReport;
      wrapPathGuard(() =>
        mkdirChainSafe('--verify-report 父目录', path.dirname(reportPath), {
          testRoot: activeTestRoot,
          repoRoot: ROOT,
        }),
      );
      const checkedReportPath = wrapPathGuard(() =>
        resolveVerifiedChildPath(
          '--verify-report 校验报告',
          path.dirname(reportPath),
          path.basename(reportPath),
          { testRoot: activeTestRoot, repoRoot: ROOT, kind: 'file' },
        ),
      );
      fs.writeFileSync(checkedReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
      console.error(`[restore] --verify-only：校验通过，报告写到 ${checkedReportPath}（未写入备份包与目标目录）。`);
    } else {
      console.error('[restore] --verify-only：校验全部通过，未写入任何文件（如需报告请加 --verify-report <路径>）。');
    }
    process.stdout.write(`${bundleDir}\n`);
    return report.configRestored ? 0 : 3;
  }

  // ---------- 7. 目标目录检查（写入前：严格使用 lstatSync，绝不允许目标为 symlink/junction） ----------
  let targetExists = false;
  let targetIsEmpty = true;
  let targetLstat = null;
  try {
    targetLstat = fs.lstatSync(targetDir);
    targetExists = true;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw new RestoreError('unsafe_target', `目标目录状态不可访问：${targetDir}（${err?.code ?? String(err)}）`);
    }
  }
  if (targetExists) {
    if (targetLstat.isSymbolicLink()) {
      throw new RestoreError(
        activeTestRoot ? 'test_isolation' : 'unsafe_target',
        `目标路径不能是符号链接或目录联接：${targetDir}`,
      );
    }
    if (!targetLstat.isDirectory()) {
      throw new RestoreError('target_not_dir', `目标路径已存在且不是目录：${targetDir}`);
    }
    wrapPathGuard(
      () =>
        assertNoSymlinkOrJunctionInChain('--target 恢复目标目录', targetDir, {
          testRoot: activeTestRoot,
          repoRoot: ROOT,
        }),
      'unsafe_target',
    );
    targetIsEmpty = fs.readdirSync(targetDir).length === 0;
    if (!targetIsEmpty && !args.force) {
      throw new RestoreError(
        'target_exists',
        `目标目录非空，拒绝覆盖：${targetDir}\n请换一个新的空目录，或加 --force（会先把原目录改名为 <target>.pre-restore-<时间戳> 再切换）。`,
      );
    }
  }
  pass('目标目录', targetExists ? (targetIsEmpty ? '已存在但为空' : `已存在且非空，--force 将保留原目录`) : '不存在');

  // ---------- 8. 暂存（独占 mkdtempSync，严禁无条件 rmSync 同名目录） ----------
  const rawParent = path.dirname(targetDir);
  if (activeTestRoot && !isInsidePath(activeTestRoot, rawParent)) {
    throw new RestoreError(
      'test_isolation',
      `恢复目标父目录越界：${rawParent} 不在本次测试临时根 ${activeTestRoot} 内`,
    );
  }
  const verifiedParent = wrapPathGuard(
    () =>
      mkdirChainSafe('--target 父目录', rawParent, {
        testRoot: activeTestRoot,
        repoRoot: ROOT,
      }),
    'unsafe_target',
  );
  const stagePrefix = path.join(verifiedParent, `.${path.basename(targetDir)}.staging-`);
  const createdStageDir = fs.mkdtempSync(stagePrefix);
  const verifiedStageDir = wrapPathGuard(() =>
    assertNoSymlinkOrJunctionInChain('恢复暂存目录', createdStageDir, {
      stopAtParent: verifiedParent,
      testRoot: activeTestRoot,
      repoRoot: ROOT,
    }),
  );

  try {
    const stagedFileMap = new Map();
    for (const entry of planned) {
      const from = entry.verifiedBundlePath;
      const to = wrapPathGuard(() =>
        resolveVerifiedChildPath(`暂存目标 ${entry.path}`, verifiedStageDir, entry.path, {
          testRoot: activeTestRoot,
          repoRoot: ROOT,
          kind: 'file',
        }),
      );
      wrapPathGuard(() =>
        mkdirChainSafe(`暂存子目录 ${entry.path}`, path.dirname(to), {
          stopAtParent: verifiedStageDir,
          testRoot: activeTestRoot,
          repoRoot: ROOT,
        }),
      );
      fs.copyFileSync(from, to);
      stagedFileMap.set(entry.path, to);
    }
    // 暂存侧复核：哈希 + 完整性 + 附件对齐（全部使用已验证的确定暂存路径）
    const stageProblems = [];
    for (const entry of planned) {
      const stagedPath = stagedFileMap.get(entry.path);
      const digest = sha256File(stagedPath);
      if (digest !== entry.sha256) stageProblems.push(`${entry.path}: 暂存副本哈希不符`);
    }
    for (const db of manifest.databases) {
      const stagedDbPath = stagedFileMap.get(safeRelative(db.restorePath));
      const info = inspectDb(stagedDbPath, tableListFor(db));
      if (info.integrity !== 'ok') stageProblems.push(`${db.restorePath}: integrity=${info.integrity}`);
      if (info.foreignKeyViolations !== 0) stageProblems.push(`${db.restorePath}: fk=${info.foreignKeyViolations}`);
    }
    const stagedPrimaryTenantPath = stagedFileMap.get(safeRelative(primaryTenant.restorePath));
    const stagedTenant = openReadonly(stagedPrimaryTenantPath);
    let stagedAttachments = 0;
    try {
      for (const item of manifest.resources) {
        const row = stagedTenant.prepare('SELECT file_ref AS f FROM resources WHERE id = ?').get(item.id);
        if (!row || row.f !== item.fileRef) stageProblems.push(`资料 ${item.id} 暂存库记录不一致`);
        if (!item.bundlePath) continue; // 无原件的资料：暂存侧无需附件
        const stagedAttachPath = stagedFileMap.get(safeRelative(item.bundlePath));
        if (!stagedAttachPath || !fs.existsSync(stagedAttachPath)) {
          stageProblems.push(`附件未暂存: ${item.bundlePath}`);
        } else {
          stagedAttachments += 1;
        }
      }
    } finally {
      stagedTenant.close();
    }
    if (stagedAttachments !== attachmentsChecked) {
      stageProblems.push(`暂存附件 ${stagedAttachments} 个，与校验通过的附件数 ${attachmentsChecked} 个不一致`);
    }
    if (stageProblems.length > 0) {
      throw new RestoreError('staging_verify_failed', `暂存复核失败：${stageProblems.length} 处问题`, stageProblems);
    }
    const stagedFilesCount = wrapPathGuard(() =>
      assertDirectoryTreeNoLinks('暂存目录文件复核', verifiedStageDir, {
        testRoot: activeTestRoot,
        repoRoot: ROOT,
      }),
    ).length;
    pass('暂存复核', `哈希 / integrity / 附件对齐全部通过（${stagedFilesCount} 个文件）`);

    // ---------- 9. 切换 ----------
    let previousDir = null;
    if (targetExists) {
      // 切换前再次确认目标不是符号链接/目录联接
      const preSwitchStat = fs.lstatSync(targetDir);
      if (preSwitchStat.isSymbolicLink() || !preSwitchStat.isDirectory()) {
        throw new RestoreError(
          activeTestRoot ? 'test_isolation' : 'unsafe_target',
          `切换前目标目录状态异常或变为链接：${targetDir}`,
        );
      }
      if (!targetIsEmpty) {
        const baseName = `${path.basename(targetDir)}.pre-restore-${stamp()}`;
        let chosenPrev = null;
        for (let idx = 0; idx <= 999; idx += 1) {
          const candidateName = idx === 0 ? baseName : `${baseName}-${idx}`;
          const verifiedPrev = wrapPathGuard(
            () =>
              resolveVerifiedChildPath('旧目标留存目录', verifiedParent, candidateName, {
                testRoot: activeTestRoot,
                repoRoot: ROOT,
                kind: 'dir',
                mustExist: false,
              }),
            'unsafe_target',
          );
          try {
            fs.lstatSync(verifiedPrev);
            continue; // 已存在，换下一个不冲突名称
          } catch (err) {
            if (err && err.code === 'ENOENT') {
              chosenPrev = verifiedPrev;
              break;
            }
            throw err;
          }
        }
        if (!chosenPrev) {
          throw new RestoreError('unsafe_target', '无法生成不冲突的旧目标留存目录路径');
        }
        previousDir = chosenPrev;
        fs.renameSync(targetDir, previousDir);
        console.error(`[restore] 原目录已保留为：${previousDir}（未被删除，可回滚）`);
      } else {
        fs.rmdirSync(targetDir);
      }
    }
    try {
      fs.renameSync(verifiedStageDir, targetDir);
    } catch (err) {
      // 切换失败：把原目录放回去，保证「失败不破坏原有数据」
      if (previousDir) {
        try {
          fs.renameSync(previousDir, targetDir);
          console.error('[restore] 切换失败，已把原目录还原。');
        } catch {
          console.error(`[restore] 切换失败且原目录未能自动还原，原数据在：${previousDir}`);
        }
      }
      throw new RestoreError('switch_failed', `切换暂存目录失败: ${err.message}`);
    }
    pass('切换完成', targetDir);
  } catch (err) {
    try {
      if (fs.lstatSync(verifiedStageDir).isDirectory()) {
        fs.rmSync(verifiedStageDir, { recursive: true, force: true });
      }
    } catch {
      /* ignore */
    }
    throw err;
  }

  // ---------- 10. 报告（切换后再次校验 targetDir 与 RESTORE-REPORT.json 路径） ----------
  const verifiedFinalTargetDir = wrapPathGuard(
    () =>
      assertNoSymlinkOrJunctionInChain('切换后目标目录', targetDir, {
        testRoot: activeTestRoot,
        repoRoot: ROOT,
      }),
    'unsafe_target',
  );
  const verifiedRestoreReportPath = wrapPathGuard(() =>
    resolveVerifiedChildPath('恢复报告 RESTORE-REPORT.json', verifiedFinalTargetDir, 'RESTORE-REPORT.json', {
      testRoot: activeTestRoot,
      repoRoot: ROOT,
      kind: 'file',
    }),
  );
  report.status = report.configRestored ? 'restored' : 'restored-without-config';
  report.finishedAt = new Date().toISOString();
  report.bundleConsistency = {
    status: bundleConsistency.status ?? null,
    sameRestorePointGuaranteed: bundleConsistency.sameRestorePointGuaranteed ?? null,
    freezeMode: bundleConsistency.freezeMode ?? null,
    requiredPrecondition: bundleConsistency.requiredPrecondition ?? FREEZE_REQUIRED_TEXT,
    note:
      '恢复只证明文件完整性（逐文件 sha256 / integrity_check / 附件与业务库对齐），' +
      '不会也无法把备份时已经错开的控制库与业务库补回同一时间点。',
  };
  report.restoredLayout = {
    controlDb: path.join(verifiedFinalTargetDir, 'db', 'control.sqlite'),
    tenantDb: path.join(verifiedFinalTargetDir, primaryTenant.restorePath),
    extraDatabases: manifest.databases
      .filter((db) => db.role === 'tenant-extra')
      .map((db) => path.join(verifiedFinalTargetDir, db.restorePath)),
    resourceDir: path.join(verifiedFinalTargetDir, 'resources'),
    extraFiles: planned
      .filter((entry) => entry.role === 'master-key')
      .map((entry) => path.join(verifiedFinalTargetDir, entry.path)),
  };
  report.startCommand =
    `SHINIAN_CONTROL_DB="${report.restoredLayout.controlDb}" ` +
    `SHINIAN_TENANT_DB="${report.restoredLayout.tenantDb}" ` +
    `SHINIAN_RESOURCE_DIR="${report.restoredLayout.resourceDir}" npm run serve`;
  fs.writeFileSync(verifiedRestoreReportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

  console.error('');
  console.error('[restore] 恢复完成：');
  console.error(`  控制库   ${report.restoredLayout.controlDb}`);
  console.error(`  业务库   ${report.restoredLayout.tenantDb}`);
  console.error(`  资料目录 ${report.restoredLayout.resourceDir}`);
  console.error(`  报告     ${verifiedRestoreReportPath}`);
  console.error(`  启动     ${report.startCommand}`);
  console.error(
    `  一致性口径 ${report.bundleConsistency.status ?? '未记录（旧清单）'}` +
      (report.bundleConsistency.sameRestorePointGuaranteed === true
        ? '（停机冻结后备份，可作为正式恢复点）'
        : '（不承诺控制库与业务库同一时间点）'),
  );
  if (!report.configRestored) {
    console.error('[restore] 状态：数据已恢复，但加密配置不可恢复（见报告 configRestored / unrecoverableConfig）。');
  }
  process.stdout.write(`${targetDir}\n`);
  return report.configRestored ? 0 : 3;
}

/**
 * 只在「直接执行」时跑 main()：普通 import 只加载定义，不会在缺少 --bundle/--target 的
 * 情况下自行执行恢复逻辑（事故根因同 backup-all.mjs）。语法检查请用 node --check。
 */
if (isDirectRun()) {
  let code = 1;
  try {
    code = main() ?? 0;
  } catch (err) {
    if (err instanceof RestoreError) {
      console.error(`[restore] 失败(${err.code}): ${err.message}`);
      if (Array.isArray(err.detail)) for (const line of err.detail) console.error(`  - ${line}`);
      else if (err.detail) console.error(`  ${err.detail}`);
    } else {
      console.error(`[restore] 失败: ${err && err.message ? err.message : String(err)}`);
      if (err && err.stack) console.error(err.stack);
    }
    code = 1;
  }
  process.exitCode = code;
}

export { main, isDirectRun, assertTestIsolation, realLocation };
