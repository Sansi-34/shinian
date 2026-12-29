/**
 * 拾念 SHINIAN · ARCH-001H / ARCH-001H.1 迁移资源单一事实源（A/B/C/D 四层权威核验核心）。
 *
 * 严格单向底层模块（无 Git 依赖、零循环依赖）：
 *   A. 冻结不可变历史基线：docs/architecture/baseline/migrations.json
 *   B. 人工审核增量登记表：docs/architecture/approved-migrations.json
 *   C. 派生运行时清单：drizzle/expected-migration-resources.json
 *   D. 磁盘真实迁移目录：drizzle/migrations/** 与 drizzle/control-migrations/**
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(HERE, '..', '..', '..');

export const BASELINE_REL = 'docs/architecture/baseline/migrations.json';
export const APPROVED_REL = 'docs/architecture/approved-migrations.json';
export const EXPECTED_MANIFEST_REL = 'drizzle/expected-migration-resources.json';
export const GITATTRIBUTES_REL = '.gitattributes';

export const MIGRATION_DIRS = {
  tenant: 'drizzle/migrations',
  control: 'drizzle/control-migrations',
};

export const EXTRA_LF_CONTRACT_FILES = [
  '.gitattributes',
  'ci/container/entrypoint.sh',
  'ci/source-snapshot-whitelist.json',
  'docs/architecture/approved-migrations.json',
  'docs/architecture/baseline/migrations.json',
  'drizzle/expected-migration-resources.json',
  'src/contracts/attemptTransitions.json',
];

export const FUTURE_PROBE_PATHS = [
  'drizzle/migrations/9999_future_migration_probe.sql',
  'drizzle/control-migrations/9999_future_control_probe.sql',
  'drizzle/migrations/meta/9999_future_snapshot.json',
  'drizzle/control-migrations/meta/9999_future_snapshot.json',
];

export function sha256Buffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function sha256File(absPath) {
  return sha256Buffer(fs.readFileSync(absPath));
}

export function analyzeLineEndings(buffer) {
  let crlf = 0;
  let lfOnly = 0;
  let crOnly = 0;
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 13) {
      if (i + 1 < buffer.length && buffer[i + 1] === 10) {
        crlf += 1;
        i += 1;
      } else {
        crOnly += 1;
      }
    } else if (buffer[i] === 10) {
      lfOnly += 1;
    }
  }
  return { crlf, lfOnly, crOnly };
}

function readJsonStrict(absPath, label) {
  if (!fs.existsSync(absPath)) {
    throw new Error(`缺少必需文件：${label}（${absPath}）`);
  }
  try {
    return JSON.parse(fs.readFileSync(absPath, 'utf8'));
  } catch (error) {
    throw new Error(`无法解析 ${label}：${error instanceof Error ? error.message : String(error)}`);
  }
}

function prefixNumberOf(name) {
  const match = /^(\d{4})_/.exec(name);
  return match ? Number.parseInt(match[1], 10) : null;
}

function byPath(a, b) {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function byRelPath(a, b) {
  return a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0;
}

/**
 * 纯内存解析与验证权威事实源（A 不可变历史基线 + B 人工审核增量与历史 meta 锚点）。
 * 磁盘模式与 Git tree 只读模式共用同一套严格规则。
 */
export function parseAuthoritySpec(baseline, approved) {
  const errors = [];
  if (baseline?.schemaVersion !== 1 || !baseline?.dirs?.tenant || !baseline?.dirs?.control) {
    errors.push(`${BASELINE_REL} 结构非法`);
  }
  if (approved?.schemaVersion !== 1 || approved?.kind !== 'shinian.approved-migrations'
    || !approved?.dirs || !approved?.meta) {
    errors.push(`${APPROVED_REL} 结构非法（需要 schemaVersion=1, kind="shinian.approved-migrations", dirs, meta）`);
  }
  if (errors.length > 0) {
    return { ok: false, errors, baseline, approved, resources: [], byDir: { tenant: [], control: [] } };
  }

  const knownDupSet = new Set(
    (baseline.knownDuplicatePrefixes ?? []).map((item) => `${item.dir}:${item.prefix}`),
  );

  const resources = [];
  const byDir = { tenant: [], control: [] };

  for (const label of ['tenant', 'control']) {
    const dirRel = MIGRATION_DIRS[label];
    const baseFiles = baseline.dirs[label]?.files ?? [];
    const approvedFiles = approved.dirs[label] ?? [];
    const metaFiles = approved.meta[label] ?? [];

    const baseNames = new Set();
    let baseMaxNum = -1;
    const prefixOwners = new Map();

    for (const item of baseFiles) {
      if (typeof item.name !== 'string' || typeof item.bytes !== 'number' || !/^[0-9a-f]{64}$/.test(String(item.sha256))) {
        errors.push(`${BASELINE_REL} 条目非法：${label}/${String(item.name)}`);
        continue;
      }
      baseNames.add(item.name);
      const num = prefixNumberOf(item.name);
      if (num !== null) {
        if (num > baseMaxNum) baseMaxNum = num;
        const prefix = item.name.slice(0, 4);
        const list = prefixOwners.get(prefix) ?? [];
        list.push(item.name);
        prefixOwners.set(prefix, list);
      }
      const entry = {
        label,
        path: item.name,
        relPath: `${dirRel}/${item.name}`,
        bytes: item.bytes,
        sha256: item.sha256,
        source: 'baseline',
        kind: 'sql',
        expectedEol: 'raw',
      };
      resources.push(entry);
      byDir[label].push(entry);
    }

    const approvedNames = new Set();
    let prevApprovedNum = baseMaxNum;
    for (const item of approvedFiles) {
      if (typeof item.name !== 'string' || !item.name.endsWith('.sql')
        || typeof item.bytes !== 'number' || !/^[0-9a-f]{64}$/.test(String(item.sha256))) {
        errors.push(`${APPROVED_REL} 新增迁移条目非法：${label}/${String(item.name)}`);
        continue;
      }
      if (baseNames.has(item.name)) {
        errors.push(`${APPROVED_REL} 禁止重复登记已发布历史迁移：${label}/${item.name}`);
        continue;
      }
      if (approvedNames.has(item.name)) {
        errors.push(`${APPROVED_REL} 存在重复新增迁移条目：${label}/${item.name}`);
        continue;
      }
      approvedNames.add(item.name);

      const num = prefixNumberOf(item.name);
      if (num === null) {
        errors.push(`${APPROVED_REL} 新增迁移缺少 4 位数字前缀：${label}/${item.name}`);
      } else if (num <= baseMaxNum) {
        errors.push(`${APPROVED_REL} 新增迁移编号 ${num} 不大于历史基线最大编号 ${baseMaxNum}：${label}/${item.name}`);
      } else if (num <= prevApprovedNum) {
        errors.push(`${APPROVED_REL} 新增迁移未严格递增排序：${label}/${item.name}`);
      } else {
        prevApprovedNum = num;
      }

      if (item.eol !== 'lf') {
        errors.push(`${APPROVED_REL} 新增迁移必须声明 eol="lf"：${label}/${item.name}`);
      }
      if (typeof item.stage !== 'string' || item.stage.trim().length === 0
        || typeof item.summary !== 'string' || item.summary.trim().length < 8) {
        errors.push(`${APPROVED_REL} 新增迁移必须提供 stage 与审阅摘要 summary：${label}/${item.name}`);
      }

      const prefix = item.name.slice(0, 4);
      const list = prefixOwners.get(prefix) ?? [];
      list.push(item.name);
      prefixOwners.set(prefix, list);

      const entry = {
        label,
        path: item.name,
        relPath: `${dirRel}/${item.name}`,
        bytes: item.bytes,
        sha256: item.sha256,
        source: 'approved',
        kind: 'sql',
        expectedEol: 'lf',
        stage: item.stage,
        summary: item.summary,
      };
      resources.push(entry);
      byDir[label].push(entry);
    }

    for (const [prefix, names] of prefixOwners.entries()) {
      if (names.length > 1 && !knownDupSet.has(`${label}:${prefix}`)) {
        errors.push(`出现未登记的重复迁移前缀 ${label}/${prefix}：${names.join(', ')}`);
      }
    }

    const metaPaths = new Set();
    for (const item of metaFiles) {
      if (typeof item.path !== 'string' || !item.path.startsWith('meta/')
        || typeof item.bytes !== 'number' || !/^[0-9a-f]{64}$/.test(String(item.sha256))) {
        errors.push(`${APPROVED_REL} meta 条目非法：${label}/${String(item.path)}`);
        continue;
      }
      if (metaPaths.has(item.path)) {
        errors.push(`${APPROVED_REL} 存在重复 meta 条目：${label}/${item.path}`);
        continue;
      }
      metaPaths.add(item.path);
      const entry = {
        label,
        path: item.path,
        relPath: `${dirRel}/${item.path}`,
        bytes: item.bytes,
        sha256: item.sha256,
        source: item.frozen === true ? 'baseline-meta' : 'approved-meta',
        kind: 'meta',
        expectedEol: item.frozen === true ? 'raw' : 'lf',
      };
      resources.push(entry);
      byDir[label].push(entry);
    }

    byDir[label].sort(byPath);
  }

  resources.sort(byRelPath);
  return { ok: errors.length === 0, errors, baseline, approved, resources, byDir };
}

export function loadAuthoritySpec(repoRoot = DEFAULT_REPO_ROOT) {
  const baseline = readJsonStrict(path.join(repoRoot, BASELINE_REL), BASELINE_REL);
  const approved = readJsonStrict(path.join(repoRoot, APPROVED_REL), APPROVED_REL);
  return parseAuthoritySpec(baseline, approved);
}

export function listDiskMigrationFiles(repoRoot, label) {
  const dir = path.join(repoRoot, ...MIGRATION_DIRS[label].split('/'));
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const name of fs.readdirSync(dir).sort()) {
    const abs = path.join(dir, name);
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) {
      throw new Error(`迁移目录禁止出现符号链接：${MIGRATION_DIRS[label]}/${name}`);
    }
    if (stat.isFile()) found.push(name);
  }
  const metaDir = path.join(dir, 'meta');
  if (fs.existsSync(metaDir)) {
    const metaStat = fs.lstatSync(metaDir);
    if (metaStat.isSymbolicLink()) {
      throw new Error(`迁移 meta 目录禁止为符号链接：${MIGRATION_DIRS[label]}/meta`);
    }
    for (const name of fs.readdirSync(metaDir).sort()) {
      const abs = path.join(metaDir, name);
      const stat = fs.lstatSync(abs);
      if (stat.isSymbolicLink()) {
        throw new Error(`迁移 meta 文件禁止为符号链接：${MIGRATION_DIRS[label]}/meta/${name}`);
      }
      if (stat.isFile()) found.push(`meta/${name}`);
    }
  }
  found.sort();
  return found;
}

export function verifyMigrationSources(repoRoot = DEFAULT_REPO_ROOT, preloadedSpec = null) {
  let spec = preloadedSpec;
  if (!spec) {
    try {
      spec = loadAuthoritySpec(repoRoot);
    } catch (error) {
      return {
        ok: false,
        errors: [error instanceof Error ? error.message : String(error)],
        spec: null,
        checkedCount: 0,
      };
    }
  }
  const errors = [...spec.errors];
  if (!spec.ok) {
    return { ok: false, errors, spec, checkedCount: 0 };
  }

  let checkedCount = 0;
  for (const label of ['tenant', 'control']) {
    const expectedEntries = spec.byDir[label];
    const expectedByPath = new Map(expectedEntries.map((item) => [item.path, item]));
    let actualPaths;
    try {
      actualPaths = listDiskMigrationFiles(repoRoot, label);
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error));
      continue;
    }

    for (const actualPath of actualPaths) {
      if (!expectedByPath.has(actualPath)) {
        errors.push(`发现未声明迁移资源（禁止跳过审核直接新增）：${MIGRATION_DIRS[label]}/${actualPath}`);
      }
    }

    for (const entry of expectedEntries) {
      const abs = path.join(repoRoot, ...entry.relPath.split('/'));
      if (!fs.existsSync(abs)) {
        errors.push(`迁移资源缺失：${entry.relPath}（来源：${entry.source}）`);
        continue;
      }
      const buffer = fs.readFileSync(abs);
      const actualSha = sha256Buffer(buffer);
      checkedCount += 1;
      if (buffer.length !== entry.bytes || actualSha !== entry.sha256) {
        errors.push(
          `迁移资源字节不符：${entry.relPath}（来源=${entry.source}，`
            + `期望 ${entry.bytes}B / ${entry.sha256.slice(0, 12)}…，`
            + `实际 ${buffer.length}B / ${actualSha.slice(0, 12)}…）`,
        );
      }
      if (entry.expectedEol === 'lf') {
        const eol = analyzeLineEndings(buffer);
        if (eol.crlf > 0 || eol.crOnly > 0) {
          errors.push(`新增迁移违反 LF 约束（检测到 crlf=${eol.crlf}, crOnly=${eol.crOnly}）：${entry.relPath}`);
        }
      }
    }
  }

  return { ok: errors.length === 0, errors, spec, checkedCount };
}

export function buildExpectedManifestDirs(spec) {
  return {
    tenant: spec.byDir.tenant.map((item) => ({ path: item.path, bytes: item.bytes, sha256: item.sha256 })),
    control: spec.byDir.control.map((item) => ({ path: item.path, bytes: item.bytes, sha256: item.sha256 })),
  };
}

export function verifyDerivedManifestData(spec, manifest) {
  if (!spec?.ok) {
    return { ok: false, errors: [...(spec?.errors ?? ['权威事实源无效'])] };
  }
  const errors = [];
  if (manifest?.manifestVersion !== 1 || manifest?.kind !== 'shinian.migration-resources') {
    errors.push(`${EXPECTED_MANIFEST_REL} 头部字段非法（manifestVersion=${String(manifest?.manifestVersion)}, kind=${String(manifest?.kind)}）`);
  }

  const expectedDirs = buildExpectedManifestDirs(spec);
  for (const label of ['tenant', 'control']) {
    const actualList = manifest?.dirs?.[label];
    const expectedList = expectedDirs[label];
    if (!Array.isArray(actualList)) {
      errors.push(`${EXPECTED_MANIFEST_REL} 缺少 dirs.${label} 数组`);
      continue;
    }
    if (actualList.length !== expectedList.length) {
      errors.push(`${EXPECTED_MANIFEST_REL} dirs.${label} 数量不符：期望 ${expectedList.length}，实际 ${actualList.length}`);
    }
    const actualByPath = new Map(actualList.map((item) => [item?.path, item]));
    const expectedByPath = new Map(expectedList.map((item) => [item.path, item]));
    for (const p of actualByPath.keys()) {
      if (!expectedByPath.has(p)) {
        errors.push(`${EXPECTED_MANIFEST_REL} 包含权威事实源外条目：${label}/${String(p)}`);
      }
    }
    for (const exp of expectedList) {
      const act = actualByPath.get(exp.path);
      if (!act) {
        errors.push(`${EXPECTED_MANIFEST_REL} 缺少条目：${label}/${exp.path}`);
        continue;
      }
      if (act.bytes !== exp.bytes || act.sha256 !== exp.sha256) {
        errors.push(
          `${EXPECTED_MANIFEST_REL} 条目漂移：${label}/${exp.path}（权威 ${exp.bytes}B/${exp.sha256.slice(0, 12)}…，`
            + `清单 ${String(act.bytes)}B/${String(act.sha256).slice(0, 12)}…）`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function verifyDerivedManifest(repoRoot = DEFAULT_REPO_ROOT, preloadedSpec = null) {
  let spec = preloadedSpec;
  if (!spec) {
    try {
      spec = loadAuthoritySpec(repoRoot);
    } catch (error) {
      return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
    }
  }
  if (!spec.ok) {
    return { ok: false, errors: [...spec.errors] };
  }

  let manifest;
  try {
    manifest = readJsonStrict(path.join(repoRoot, EXPECTED_MANIFEST_REL), EXPECTED_MANIFEST_REL);
  } catch (error) {
    return { ok: false, errors: [error instanceof Error ? error.message : String(error)] };
  }

  return verifyDerivedManifestData(spec, manifest);
}
