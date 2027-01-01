/**
 * 拾念 SHINIAN · ARCH-001H / ARCH-001H.1 Git 对象层与 .gitattributes 字节保真只读核验模块。
 *
 * 严格单向依赖 ./migrationAuthority.mjs（零循环依赖）。
 * 绝不修改真实 .git/index 或 .git/objects，绝不在只读门禁失败时自行重哈希修复报绿。
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  APPROVED_REL,
  BASELINE_REL,
  DEFAULT_REPO_ROOT,
  EXPECTED_MANIFEST_REL,
  EXTRA_LF_CONTRACT_FILES,
  FUTURE_PROBE_PATHS,
  GITATTRIBUTES_REL,
  MIGRATION_DIRS,
  analyzeLineEndings,
  loadAuthoritySpec,
  parseAuthoritySpec,
  sha256Buffer,
  verifyDerivedManifestData,
  verifyMigrationSources,
} from './migrationAuthority.mjs';

function readTreeBlob(repoRoot, treeIsh, relPath, env) {
  return execFileSync('git', ['cat-file', '-p', `${treeIsh}:${relPath}`], {
    cwd: repoRoot,
    env,
    maxBuffer: 20 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function parseTreeJson(repoRoot, treeIsh, relPath, env) {
  let buf;
  try {
    buf = readTreeBlob(repoRoot, treeIsh, relPath, env);
  } catch {
    throw new Error(`Git tree(${treeIsh}) 缺少必需文件：${relPath}`);
  }
  try {
    return { raw: buf, data: JSON.parse(buf.toString('utf8')) };
  } catch (error) {
    throw new Error(`Git tree(${treeIsh}) 中 ${relPath} JSON 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
}

export function isGitWorkTree(repoRoot = DEFAULT_REPO_ROOT) {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: repoRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out === 'true';
  } catch {
    return false;
  }
}

function parseCheckAttrZ(buffer) {
  const tokens = buffer.toString('utf8').split('\0');
  const map = new Map();
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const file = tokens[i];
    const attr = tokens[i + 1];
    const value = tokens[i + 2];
    if (!map.has(file)) map.set(file, {});
    map.get(file)[attr] = value;
  }
  return map;
}

function detectFrozenCrPathsFromDisk(repoRoot, spec) {
  const crPaths = new Set();
  for (const res of spec.resources) {
    if (res.expectedEol !== 'raw') continue;
    const abs = path.join(repoRoot, ...res.relPath.split('/'));
    if (!fs.existsSync(abs)) continue;
    const eol = analyzeLineEndings(fs.readFileSync(abs));
    if (eol.crlf > 0 || eol.crOnly > 0) crPaths.add(res.relPath);
  }
  return crPaths;
}

function validateWhitespaceAttr(relPath, rawWhitespace, expectsCrAtEol, errors) {
  const val = String(rawWhitespace ?? 'unspecified');
  if (val === 'unset' || val === 'false') {
    errors.push(`禁止关闭空白检查（whitespace=${val}）：${relPath}`);
    return;
  }
  const tokens = val === 'unspecified' || val === 'set'
    ? []
    : val.split(',').map((t) => t.trim()).filter(Boolean);
  if (tokens.some((t) => t === '-trailing-space' || t === '-blank-at-eol' || t === '-blank-at-eof')) {
    errors.push(`禁止在 whitespace 规则中关闭普通尾随空白检查（whitespace=${val}）：${relPath}`);
    return;
  }
  if (expectsCrAtEol) {
    const hasCrAtEol = tokens.includes('cr-at-eol');
    const hasTrailing = tokens.includes('trailing-space') || tokens.includes('blank-at-eol');
    if (!hasCrAtEol || !hasTrailing) {
      errors.push(
        `含冻结 CR 的历史迁移需精确启用 cr-at-eol 且保留 trailing-space（实际 whitespace=${val}）：${relPath}`,
      );
    }
  } else if (tokens.includes('cr-at-eol')) {
    errors.push(`非冻结 CR 迁移禁止放宽 cr-at-eol（实际 whitespace=${val}）：${relPath}`);
  }
}

export function verifyGitAttributes(repoRoot = DEFAULT_REPO_ROOT, preloadedSpec = null, options = {}) {
  const attrsPath = path.join(repoRoot, GITATTRIBUTES_REL);
  if (!fs.existsSync(attrsPath)) {
    return { ok: false, errors: [`缺少 ${GITATTRIBUTES_REL}`] };
  }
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

  const frozenCrPaths = options.frozenCrPaths ?? detectFrozenCrPathsFromDisk(repoRoot, spec);
  const uniquePaths = [...new Set([
    ...spec.resources.map((r) => r.relPath),
    ...FUTURE_PROBE_PATHS,
    ...EXTRA_LF_CONTRACT_FILES,
  ])];

  let checkOut;
  try {
    checkOut = execFileSync('git', ['check-attr', '-z', '--stdin', 'text', 'eol', 'whitespace'], {
      cwd: repoRoot,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      input: `${uniquePaths.join('\0')}\0`,
      maxBuffer: 20 * 1024 * 1024,
    });
  } catch (error) {
    return {
      ok: false,
      errors: [`git check-attr 执行失败：${error instanceof Error ? error.message : String(error)}`],
    };
  }

  const attrsByPath = parseCheckAttrZ(checkOut);
  const errors = [];

  for (const res of spec.resources) {
    const got = attrsByPath.get(res.relPath) ?? {};
    if (res.expectedEol === 'raw') {
      if (got.text !== 'unset' || (got.eol !== 'unset' && got.eol !== 'unspecified')) {
        errors.push(
          `历史冻结迁移属性不安全（需 -text -eol）：${res.relPath}（实际 text=${String(got.text)}, eol=${String(got.eol)}）`,
        );
      }
      validateWhitespaceAttr(res.relPath, got.whitespace, frozenCrPaths.has(res.relPath), errors);
    } else {
      if (got.text !== 'set' || got.eol !== 'lf') {
        errors.push(
          `新增迁移属性未锁定 LF（需 text eol=lf）：${res.relPath}（实际 text=${String(got.text)}, eol=${String(got.eol)}）`,
        );
      }
      validateWhitespaceAttr(res.relPath, got.whitespace, false, errors);
    }
  }

  for (const probe of FUTURE_PROBE_PATHS) {
    const got = attrsByPath.get(probe) ?? {};
    if (got.text !== 'set' || got.eol !== 'lf') {
      errors.push(
        `未来迁移默认规则未锁定 LF（需 text eol=lf）：${probe}（实际 text=${String(got.text)}, eol=${String(got.eol)}）`,
      );
    }
    validateWhitespaceAttr(probe, got.whitespace, false, errors);
  }

  for (const contractFile of EXTRA_LF_CONTRACT_FILES) {
    const got = attrsByPath.get(contractFile) ?? {};
    if (got.text !== 'set' || got.eol !== 'lf') {
      errors.push(
        `跨平台契约/脚本文件未锁定 LF（需 text eol=lf）：${contractFile}（实际 text=${String(got.text)}, eol=${String(got.eol)}）`,
      );
    }
    validateWhitespaceAttr(contractFile, got.whitespace, false, errors);
  }

  return {
    ok: errors.length === 0,
    errors,
    checkedPaths: uniquePaths.length,
    frozenCrPaths: [...frozenCrPaths].sort(),
  };
}

/**
 * 按冻结清单检查全部历史文件（36 份历史 SQL + 4 份历史 meta，共 40 项）：
 *   - 绝不依赖 git status 是否显示 M；
 *   - 若任何历史文件磁盘原始字节不符合冻结 SHA-256，立即拒绝（禁止改写历史 SQL 补救）；
 *   - 精确列出磁盘符合冻结值但 Git 原始 blob 仍漂移的已跟踪历史路径。
 */
export function inspectHistoricalBlobDrift(repoRoot = DEFAULT_REPO_ROOT, treeIsh = 'HEAD', options = {}) {
  const spec = options.spec ?? loadAuthoritySpec(repoRoot);
  if (!spec.ok) {
    return {
      ok: false,
      errors: [...spec.errors],
      totalHistorical: 0,
      diskCorrupted: [],
      blobDriftPaths: [],
      items: [],
    };
  }

  const env = options.env ? { ...process.env, ...options.env } : process.env;
  const historical = spec.resources.filter((r) => r.expectedEol === 'raw');
  const diskCorrupted = [];
  const blobDriftPaths = [];
  const errors = [];
  const items = [];

  for (const res of historical) {
    const abs = path.join(repoRoot, ...res.relPath.split('/'));
    if (!fs.existsSync(abs)) {
      diskCorrupted.push(res.relPath);
      errors.push(`历史迁移磁盘文件缺失（禁止自动补救）：${res.relPath}`);
      items.push({ relPath: res.relPath, diskMatchesFrozen: false, blobMatchesFrozen: false });
      continue;
    }
    const diskBuf = fs.readFileSync(abs);
    const diskSha = sha256Buffer(diskBuf);
    const diskMatchesFrozen = diskBuf.length === res.bytes && diskSha === res.sha256;
    if (!diskMatchesFrozen) {
      diskCorrupted.push(res.relPath);
      errors.push(
        `历史迁移磁盘原始字节不符合冻结值（拒绝修复并禁止改写历史 SQL）：${res.relPath}`
          + `（冻结 ${res.bytes}B/${res.sha256.slice(0, 12)}…，磁盘 ${diskBuf.length}B/${diskSha.slice(0, 12)}…）`,
      );
    }

    let blobBuf = null;
    let blobSha = null;
    let blobMatchesFrozen = false;
    try {
      blobBuf = readTreeBlob(repoRoot, treeIsh, res.relPath, env);
      blobSha = sha256Buffer(blobBuf);
      blobMatchesFrozen = blobBuf.length === res.bytes && blobSha === res.sha256;
    } catch {
      blobMatchesFrozen = false;
    }

    if (diskMatchesFrozen && !blobMatchesFrozen) {
      blobDriftPaths.push(res.relPath);
    }

    items.push({
      relPath: res.relPath,
      kind: res.kind,
      frozenBytes: res.bytes,
      frozenSha: res.sha256,
      diskBytes: diskBuf.length,
      diskSha,
      diskMatchesFrozen,
      blobBytes: blobBuf ? blobBuf.length : null,
      blobSha,
      blobMatchesFrozen,
    });
  }

  return {
    ok: diskCorrupted.length === 0,
    errors,
    totalHistorical: historical.length,
    diskCorrupted,
    blobDriftPaths,
    items,
  };
}

export function verifyGitTreeBlobs(repoRoot = DEFAULT_REPO_ROOT, treeIsh = 'HEAD', options = {}) {
  let spec = options.spec ?? null;
  if (!spec) {
    try {
      spec = loadAuthoritySpec(repoRoot);
    } catch (error) {
      return { ok: false, errors: [error instanceof Error ? error.message : String(error)], treeIsh, checked: 0, results: [] };
    }
  }
  if (!spec.ok) {
    return { ok: false, errors: [...spec.errors], treeIsh, checked: 0, results: [] };
  }

  const env = options.env ? { ...process.env, ...options.env } : process.env;
  const errors = [];
  const results = [];

  for (const label of ['tenant', 'control']) {
    const dirRel = MIGRATION_DIRS[label];
    let treeLines = [];
    try {
      const listed = execFileSync('git', ['ls-tree', '-r', '--name-only', treeIsh, dirRel], {
        cwd: repoRoot,
        env,
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      }).trim();
      treeLines = listed ? listed.split(/\r?\n/).filter(Boolean) : [];
    } catch (error) {
      errors.push(`无法枚举 Git tree(${treeIsh}) 目录 ${dirRel}：${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    const allowedRel = new Set(spec.byDir[label].map((r) => r.relPath));
    for (const rel of treeLines) {
      if (!allowedRel.has(rel)) {
        errors.push(`Git tree(${treeIsh}) 包含未声明迁移资源：${rel}`);
      }
    }
  }

  for (const res of spec.resources) {
    let blob;
    try {
      blob = readTreeBlob(repoRoot, treeIsh, res.relPath, env);
    } catch {
      errors.push(`Git tree(${treeIsh}) 缺少迁移 blob：${res.relPath}`);
      results.push({ relPath: res.relPath, status: 'missing', expectedSha: res.sha256, actualSha: null });
      continue;
    }
    const actualSha = sha256Buffer(blob);
    const match = blob.length === res.bytes && actualSha === res.sha256;
    if (!match) {
      errors.push(
        `Git blob 漂移（tree=${treeIsh}）：${res.relPath}（期望 ${res.bytes}B/${res.sha256.slice(0, 12)}…，`
          + `blob 实际 ${blob.length}B/${actualSha.slice(0, 12)}…）`,
      );
    }
    const eol = analyzeLineEndings(blob);
    if (res.expectedEol === 'lf' && (eol.crlf > 0 || eol.crOnly > 0)) {
      errors.push(`Git tree(${treeIsh}) 中新增迁移 blob 违反 LF 约束（crlf=${eol.crlf}, crOnly=${eol.crOnly}）：${res.relPath}`);
    }
    results.push({
      relPath: res.relPath,
      kind: res.kind,
      source: res.source,
      status: match ? 'ok' : 'mismatch',
      expectedBytes: res.bytes,
      actualBytes: blob.length,
      expectedSha: res.sha256,
      actualSha,
      eol,
    });
  }

  return { ok: errors.length === 0, errors, treeIsh, checked: results.length, results };
}

/**
 * 纯只读、面向指定 Git tree 的严格全链路门禁：
 *   1. 解析并核验目标树自身的 A+B 权威事实源与 C 派生清单；
 *   2. 核验目标树内全部迁移资源 blob（无遗漏、无未审 SQL、无字节漂移、新增纯 LF）；
 *   3. 核验目标树自身的 .gitattributes 契约；
 *   4. 直接以目标树本身在隔离索引中以 false/true/input 三配置检出并逐字节校验（绝不重哈希磁盘自修）；
 *   5. 默认交叉核验目标树权威清单、.gitattributes 及迁移资源与当前磁盘一致。
 */
export function verifyGitTreeStrict(repoRoot = DEFAULT_REPO_ROOT, treeIsh = 'HEAD', options = {}) {
  const env = options.env ? { ...process.env, ...options.env } : process.env;
  const compareWithDisk = options.compareWithDisk !== false;
  const errors = [];
  const report = {
    ok: false,
    treeIsh,
    resolvedTreeOid: null,
    checks: {
      treeSpec: { ok: false, sqlCount: 0, metaCount: 0, errors: [] },
      treeDerivedManifest: { ok: false, errors: [] },
      treeBlobs: { ok: false, checked: 0, mismatches: 0, errors: [] },
      treeGitAttributes: { ok: false, checkedPaths: 0, frozenCrPaths: [], errors: [] },
      treeAutocrlfCheckout: { ok: false, matrix: {}, errors: [] },
      diskMatch: compareWithDisk ? { ok: false, errors: [] } : { ok: true, skipped: true, errors: [] },
    },
    errors,
  };

  let resolvedTreeOid;
  try {
    resolvedTreeOid = execFileSync('git', ['rev-parse', '--verify', `${treeIsh}^{tree}`], {
      cwd: repoRoot,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  } catch (error) {
    const msg = `无法解析目标 Git tree（${treeIsh}）：${error instanceof Error ? error.message : String(error)}`;
    errors.push(msg);
    report.checks.treeSpec.errors.push(msg);
    return report;
  }
  report.resolvedTreeOid = resolvedTreeOid;

  let baselineParsed;
  let approvedParsed;
  let treeSpec;
  try {
    baselineParsed = parseTreeJson(repoRoot, resolvedTreeOid, BASELINE_REL, env);
    approvedParsed = parseTreeJson(repoRoot, resolvedTreeOid, APPROVED_REL, env);
    treeSpec = parseAuthoritySpec(baselineParsed.data, approvedParsed.data);
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    errors.push(msg);
    report.checks.treeSpec.errors.push(msg);
    return report;
  }

  report.checks.treeSpec = {
    ok: treeSpec.ok,
    sqlCount: treeSpec.resources.filter((r) => r.kind === 'sql').length,
    metaCount: treeSpec.resources.filter((r) => r.kind === 'meta').length,
    errors: [...treeSpec.errors],
  };
  if (!treeSpec.ok) {
    errors.push(...treeSpec.errors);
    return report;
  }

  let manifestParsed = null;
  try {
    manifestParsed = parseTreeJson(repoRoot, resolvedTreeOid, EXPECTED_MANIFEST_REL, env);
    const derived = verifyDerivedManifestData(treeSpec, manifestParsed.data);
    report.checks.treeDerivedManifest = { ok: derived.ok, errors: derived.errors };
    if (!derived.ok) errors.push(...derived.errors.map((e) => `[tree:${resolvedTreeOid.slice(0, 12)}] ${e}`));
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    report.checks.treeDerivedManifest = { ok: false, errors: [msg] };
    errors.push(msg);
  }

  const blobRes = verifyGitTreeBlobs(repoRoot, resolvedTreeOid, { spec: treeSpec, env });
  report.checks.treeBlobs = {
    ok: blobRes.ok,
    checked: blobRes.checked,
    mismatches: blobRes.results.filter((r) => r.status !== 'ok').length,
    errors: blobRes.errors,
  };
  if (!blobRes.ok) errors.push(...blobRes.errors);

  const frozenCrPaths = new Set();
  for (const r of blobRes.results) {
    const entry = treeSpec.resources.find((x) => x.relPath === r.relPath);
    if (entry?.expectedEol === 'raw' && r.eol && (r.eol.crlf > 0 || r.eol.crOnly > 0)) {
      frozenCrPaths.add(r.relPath);
    }
  }

  let treeAttrsBuf = null;
  try {
    treeAttrsBuf = readTreeBlob(repoRoot, resolvedTreeOid, GITATTRIBUTES_REL, env);
  } catch {
    const msg = `Git tree(${resolvedTreeOid.slice(0, 12)}) 缺少 ${GITATTRIBUTES_REL}`;
    report.checks.treeGitAttributes = { ok: false, checkedPaths: 0, frozenCrPaths: [], errors: [msg] };
    errors.push(msg);
  }

  const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-tree-strict-'));
  try {
    if (treeAttrsBuf !== null) {
      const attrProbeRepo = path.join(tmpRoot, 'attr-probe');
      fs.mkdirSync(attrProbeRepo, { recursive: true });
      execFileSync('git', ['init', '-q'], { cwd: attrProbeRepo });
      fs.writeFileSync(path.join(attrProbeRepo, GITATTRIBUTES_REL), treeAttrsBuf);
      const attrsRes = verifyGitAttributes(attrProbeRepo, treeSpec, { frozenCrPaths });
      report.checks.treeGitAttributes = {
        ok: attrsRes.ok,
        checkedPaths: attrsRes.checkedPaths ?? 0,
        frozenCrPaths: attrsRes.frozenCrPaths ?? [...frozenCrPaths].sort(),
        errors: attrsRes.errors,
      };
      if (!attrsRes.ok) errors.push(...attrsRes.errors.map((e) => `[tree-attrs] ${e}`));
    }

    const checkoutErrors = [];
    const matrix = {};
    const checkoutPaths = [
      ...(treeAttrsBuf !== null ? [GITATTRIBUTES_REL] : []),
      ...treeSpec.resources.map((r) => r.relPath),
    ];

    const treePresentPaths = new Set();
    try {
      const listedAll = execFileSync(
        'git',
        ['ls-tree', '-r', '--name-only', resolvedTreeOid, '--', GITATTRIBUTES_REL, ...Object.values(MIGRATION_DIRS)],
        { cwd: repoRoot, env, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 },
      ).trim();
      for (const line of listedAll.split(/\r?\n/).filter(Boolean)) treePresentPaths.add(line);
    } catch {
      /* 缺失文件由下方逐文件校验记录 */
    }
    const existingCheckoutPaths = checkoutPaths.filter((p) => treePresentPaths.has(p));

    for (const mode of ['false', 'true', 'input']) {
      const outDir = path.join(tmpRoot, `checkout-${mode}`);
      fs.mkdirSync(outDir, { recursive: true });
      const idxFile = path.join(tmpRoot, `checkout-${mode}.index`);
      const checkoutEnv = { ...env, GIT_INDEX_FILE: idxFile };

      execFileSync('git', ['-c', `core.autocrlf=${mode}`, 'read-tree', resolvedTreeOid], {
        cwd: repoRoot,
        env: checkoutEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (existingCheckoutPaths.length > 0) {
        execFileSync(
          'git',
          ['-c', `core.autocrlf=${mode}`, '--work-tree', outDir, 'checkout-index', '-f', '-z', '--stdin'],
          {
            cwd: repoRoot,
            env: checkoutEnv,
            input: `${existingCheckoutPaths.join('\0')}\0`,
            stdio: ['pipe', 'pipe', 'pipe'],
          },
        );
      }

      const sqlTotal = treeSpec.resources.filter((r) => r.kind === 'sql').length;
      const metaTotal = treeSpec.resources.filter((r) => r.kind === 'meta').length;
      const sqlMismatches = [];
      const metaMismatches = [];

      for (const res of treeSpec.resources) {
        const outPath = path.join(outDir, ...res.relPath.split('/'));
        if (!fs.existsSync(outPath)) {
          const item = { relPath: res.relPath, status: 'missing', expectedBytes: res.bytes, expectedSha: res.sha256 };
          if (res.kind === 'sql') sqlMismatches.push(item);
          else metaMismatches.push(item);
          checkoutErrors.push(`[tree-checkout autocrlf=${mode}] 检出缺失：${res.relPath}`);
          continue;
        }
        const got = fs.readFileSync(outPath);
        const actualSha = sha256Buffer(got);
        if (got.length !== res.bytes || actualSha !== res.sha256) {
          const item = {
            relPath: res.relPath,
            expectedBytes: res.bytes,
            actualBytes: got.length,
            expectedSha: res.sha256,
            actualSha,
          };
          if (res.kind === 'sql') sqlMismatches.push(item);
          else metaMismatches.push(item);
          checkoutErrors.push(
            `[tree-checkout autocrlf=${mode}] 检出字节漂移：${res.relPath}（期望 ${res.bytes}B/${res.sha256.slice(0, 12)}…，`
              + `检出 ${got.length}B/${actualSha.slice(0, 12)}…）`,
          );
        }
      }

      matrix[mode] = {
        sqlTotal,
        sqlMatched: sqlTotal - sqlMismatches.length,
        sqlMismatches,
        metaTotal,
        metaMatched: metaTotal - metaMismatches.length,
        metaMismatches,
      };
    }

    report.checks.treeAutocrlfCheckout = { ok: checkoutErrors.length === 0, matrix, errors: checkoutErrors };
    if (checkoutErrors.length > 0) errors.push(...checkoutErrors);

    if (compareWithDisk) {
      const diskErrors = [];
      const diskSources = verifyMigrationSources(repoRoot, treeSpec);
      if (!diskSources.ok) diskErrors.push(...diskSources.errors.map((e) => `[disk-vs-tree] ${e}`));

      const compareRawFile = (relPath, treeBuf) => {
        if (!treeBuf) return;
        const abs = path.join(repoRoot, ...relPath.split('/'));
        if (!fs.existsSync(abs)) {
          diskErrors.push(`[disk-vs-tree] 工作区缺少文件：${relPath}`);
          return;
        }
        const diskBuf = fs.readFileSync(abs);
        if (diskBuf.length !== treeBuf.length || sha256Buffer(diskBuf) !== sha256Buffer(treeBuf)) {
          diskErrors.push(
            `[disk-vs-tree] 工作区文件与目标树(${resolvedTreeOid.slice(0, 12)})不一致：${relPath}`
              + `（tree ${treeBuf.length}B/${sha256Buffer(treeBuf).slice(0, 12)}…，`
              + `disk ${diskBuf.length}B/${sha256Buffer(diskBuf).slice(0, 12)}…）`,
          );
        }
      };

      compareRawFile(BASELINE_REL, baselineParsed.raw);
      compareRawFile(APPROVED_REL, approvedParsed.raw);
      if (manifestParsed) compareRawFile(EXPECTED_MANIFEST_REL, manifestParsed.raw);
      if (treeAttrsBuf) compareRawFile(GITATTRIBUTES_REL, treeAttrsBuf);

      report.checks.diskMatch = { ok: diskErrors.length === 0, errors: diskErrors };
      if (diskErrors.length > 0) errors.push(...diskErrors);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  report.ok = errors.length === 0;
  return report;
}

export function verifyIsolatedAutocrlfCheckouts(repoRoot = DEFAULT_REPO_ROOT, options = {}) {
  let spec = options.spec ?? null;
  if (!spec) {
    try {
      spec = loadAuthoritySpec(repoRoot);
    } catch (error) {
      return { ok: false, errors: [error instanceof Error ? error.message : String(error)], matrix: {} };
    }
  }
  if (!spec.ok) {
    return { ok: false, errors: [...spec.errors], matrix: {} };
  }

  const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-git-fidelity-'));
  const errors = [];
  const matrix = {};

  try {
    const workRepo = path.join(tmpRoot, 'isolated-repo');
    fs.mkdirSync(workRepo, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: workRepo });

    const attrsSrc = path.join(repoRoot, GITATTRIBUTES_REL);
    if (!fs.existsSync(attrsSrc)) {
      return { ok: false, errors: [`缺少 ${GITATTRIBUTES_REL}`], matrix };
    }
    fs.writeFileSync(path.join(workRepo, GITATTRIBUTES_REL), fs.readFileSync(attrsSrc));

    for (const res of spec.resources) {
      const src = path.join(repoRoot, ...res.relPath.split('/'));
      const dst = path.join(workRepo, ...res.relPath.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, fs.readFileSync(src));
    }

    const objDir = path.join(tmpRoot, 'objects');
    const idxFile = path.join(tmpRoot, 'stage.index');
    fs.mkdirSync(objDir, { recursive: true });
    const stageEnv = { ...process.env, GIT_INDEX_FILE: idxFile, GIT_OBJECT_DIRECTORY: objDir };

    execFileSync('git', ['-c', 'core.autocrlf=true', 'add', '--', GITATTRIBUTES_REL], {
      cwd: workRepo,
      env: stageEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    execFileSync(
      'git',
      ['-c', 'core.autocrlf=true', 'add', '--', ...spec.resources.map((r) => r.relPath)],
      { cwd: workRepo, env: stageEnv, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const treeOid = execFileSync('git', ['write-tree'], {
      cwd: workRepo,
      env: stageEnv,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

    const blobCheck = verifyGitTreeBlobs(workRepo, treeOid, { spec, env: stageEnv });
    if (!blobCheck.ok) {
      errors.push(...blobCheck.errors.map((e) => `[isolated-stage autocrlf=true] ${e}`));
    }

    for (const autocrlf of ['false', 'true', 'input']) {
      const outDir = path.join(tmpRoot, `checkout-${autocrlf}`);
      fs.mkdirSync(outDir, { recursive: true });
      const checkoutIdx = path.join(tmpRoot, `checkout-${autocrlf}.index`);
      const checkoutEnv = { ...process.env, GIT_INDEX_FILE: checkoutIdx, GIT_OBJECT_DIRECTORY: objDir };

      execFileSync('git', ['-c', `core.autocrlf=${autocrlf}`, 'read-tree', treeOid], {
        cwd: workRepo,
        env: checkoutEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      execFileSync('git', ['-c', `core.autocrlf=${autocrlf}`, '--work-tree', outDir, 'checkout-index', '-a', '-f'], {
        cwd: workRepo,
        env: checkoutEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const sqlTotal = spec.resources.filter((r) => r.kind === 'sql').length;
      const metaTotal = spec.resources.filter((r) => r.kind === 'meta').length;
      const sqlMismatches = [];
      const metaMismatches = [];

      for (const res of spec.resources) {
        const got = fs.readFileSync(path.join(outDir, ...res.relPath.split('/')));
        const actualSha = sha256Buffer(got);
        if (got.length !== res.bytes || actualSha !== res.sha256) {
          const item = {
            relPath: res.relPath,
            expectedBytes: res.bytes,
            actualBytes: got.length,
            expectedSha: res.sha256,
            actualSha,
          };
          if (res.kind === 'sql') sqlMismatches.push(item);
          else metaMismatches.push(item);
          errors.push(
            `[autocrlf=${autocrlf}] 检出字节漂移：${res.relPath}（期望 ${res.bytes}B/${res.sha256.slice(0, 12)}…，`
              + `检出 ${got.length}B/${actualSha.slice(0, 12)}…）`,
          );
        }
      }

      matrix[autocrlf] = {
        sqlTotal,
        sqlMatched: sqlTotal - sqlMismatches.length,
        sqlMismatches,
        metaTotal,
        metaMatched: metaTotal - metaMismatches.length,
        metaMismatches,
      };
    }

    return { ok: errors.length === 0, errors, treeOid, matrix };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}
