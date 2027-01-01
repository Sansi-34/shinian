#!/usr/bin/env node
/**
 * 只读校验 Core 构建产物与当前源码候选是否一致（DESKTOP-BOOT-003B FIX-02，ARCH-001H 对齐 FIX-C07 全量口径）。
 *
 * 用法：
 *   node desktop/tools/verifyCoreBuild.mjs --out dist/core            # 开发态：全量产物逐文件校验 + 源码指纹新鲜度
 *   node desktop/tools/verifyCoreBuild.mjs --out dist/core --packaged # 打包态：全量产物逐文件校验与清单自洽
 *
 * 退出码：0 = 一致；1 = 不一致/缺件/篡改/多余文件/路径不安全（并打印结构化原因）。
 * 它**不写任何文件**、不启动进程、不接触数据库，因此可在审计与 CI 前置检查中安全复用。
 *
 * 校验口径与 `desktop/coreBuildManifest.ts::verifyCoreBuild` 逐条一致：
 *   1. 入口必须为规范入口（`core/desktopCoreEntry.js`）；
 *   2. 清单内所有相对路径必须安全；
 *   3. 逐文件校验全部产物 sha256（含入口与所有非入口文件）；
 *   4. 产物目录内不得存在清单外多余文件或符号链接；
 *   5. 构建期 ESM 自检 `badSpecifiers === 0`；
 *   6. 非 packaged 模式下比对源码指纹（`shinian.core.source-fingerprint.v1`）。
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const MANIFEST_FILE = 'core-build-manifest.json';
const ALGORITHM = 'shinian.core.source-fingerprint.v1';
const CANONICAL_ENTRY = 'core/desktopCoreEntry.js';
const SOURCE_ROOTS = ['src/core', 'src/server', 'src/db', 'src/contracts'];

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function parseArgs(argv) {
  const args = { out: 'dist/core', packaged: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') args.out = argv[i + 1];
    else if (argv[i] === '--packaged') args.packaged = true;
  }
  return args;
}

function isSafeArtifactRelativePath(relativePath) {
  if (typeof relativePath !== 'string' || relativePath.length === 0) return false;
  if (relativePath.includes('\\')) return false;
  if (/[\u0000-\u001f\u007f]/.test(relativePath)) return false;
  if (relativePath.startsWith('/') || relativePath.startsWith('//')) return false;
  if (/^[A-Za-z]:/.test(relativePath)) return false;
  for (const segment of relativePath.split('/')) {
    if (segment.length === 0) return false;
    if (segment === '.' || segment === '..') return false;
    if (segment !== segment.trim()) return false;
    if (segment.endsWith('.')) return false;
  }
  return true;
}

function listArtifactFiles(rootDir) {
  const files = [];
  const links = [];
  const walk = (absoluteDir, relativeDir) => {
    let entries;
    try {
      entries = readdirSync(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(absoluteDir, entry.name);
      const relative = relativeDir.length === 0 ? entry.name : `${relativeDir}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        links.push(relative);
        continue;
      }
      if (entry.isDirectory()) {
        walk(absolute, relative);
        continue;
      }
      if (entry.isFile()) files.push(relative);
    }
  };
  walk(rootDir, '');
  files.sort();
  links.sort();
  return { files, links };
}

function computeSourceFingerprint(repoRoot) {
  const collected = [];
  const walk = (absoluteDir, relativeDir) => {
    let entries;
    try {
      entries = readdirSync(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const absolute = path.join(absoluteDir, entry.name);
      const relative = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(absolute, relative);
        continue;
      }
      if (!entry.isFile()) continue;
      const contract = relative.startsWith('src/contracts/') && entry.name.endsWith('.json');
      if (!contract && (!entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts'))) continue;
      collected.push({ relativePath: relative, sha256: sha256(readFileSync(absolute)) });
    }
  };
  for (const root of SOURCE_ROOTS) walk(path.join(repoRoot, ...root.split('/')), root);
  collected.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0));
  const hash = createHash('sha256');
  for (const item of collected) hash.update(`${item.relativePath}\n${item.sha256}\n`);
  return { fingerprint: hash.digest('hex'), fileCount: collected.length };
}

function fail(code, detail) {
  console.error(JSON.stringify({ ok: false, code, detail }, null, 2));
  process.exit(1);
}

const args = parseArgs(process.argv.slice(2));
const repoRoot = process.cwd();
const outDir = path.resolve(repoRoot, args.out);
const manifestPath = path.join(outDir, MANIFEST_FILE);

let raw;
try {
  raw = readFileSync(manifestPath, 'utf8');
} catch {
  fail('core_manifest_missing', `未找到构建清单：${path.join(args.out, MANIFEST_FILE)}（请先 npm run build:core）`);
}
let manifest;
try {
  manifest = JSON.parse(raw);
} catch {
  fail('core_manifest_invalid', '构建清单不是合法 JSON');
}
if (typeof manifest !== 'object' || manifest === null
  || manifest.manifestVersion !== 1
  || manifest.kind !== 'shinian.core.build'
  || typeof manifest.sourceFingerprint !== 'string'
  || !/^[a-f0-9]{64}$/.test(manifest.sourceFingerprint)
  || typeof manifest.entryRelativePath !== 'string'
  || typeof manifest.entrySha256 !== 'string'
  || !/^[a-f0-9]{64}$/.test(manifest.entrySha256)
  || typeof manifest.fileCount !== 'number'
  || !Array.isArray(manifest.files)) {
  fail('core_manifest_invalid', '构建清单字段缺失或类型不符');
}
if (manifest.algorithm !== ALGORITHM) {
  fail('core_manifest_incompatible', `清单算法 ${String(manifest.algorithm)} 与当前实现 ${ALGORITHM} 不兼容`);
}
if (manifest.entryRelativePath !== CANONICAL_ENTRY) {
  fail(
    'core_build_path_unsafe',
    `清单入口（${manifest.entryRelativePath}）不是规范入口（${CANONICAL_ENTRY}）`,
  );
}

const declared = [];
for (const entry of manifest.files) {
  if (typeof entry?.relativePath !== 'string' || !isSafeArtifactRelativePath(entry.relativePath)) {
    fail('core_build_path_unsafe', `清单包含不安全或非规范的产物路径：${String(entry?.relativePath)}`);
  }
  declared.push(entry.relativePath);
}
if (!declared.includes(manifest.entryRelativePath)) {
  fail('core_build_files_missing', `清单的 files 里没有登记入口（${manifest.entryRelativePath}）`);
}
if (manifest.files.length !== manifest.fileCount) {
  fail('core_manifest_invalid', `清单 fileCount（${manifest.fileCount}）与 files 条目数（${manifest.files.length}）不一致`);
}

let verifiedFiles = 0;
let entryHash = '';
for (const entry of manifest.files) {
  const absolute = path.join(outDir, ...entry.relativePath.split('/'));
  let buffer;
  try {
    buffer = readFileSync(absolute);
  } catch {
    fail(
      entry.relativePath === manifest.entryRelativePath ? 'core_entry_missing' : 'core_build_files_missing',
      `清单登记的产物不存在：${entry.relativePath}`,
    );
  }
  const actualHash = sha256(buffer);
  verifiedFiles += 1;
  if (actualHash !== entry.sha256) {
    fail(
      entry.relativePath === manifest.entryRelativePath ? 'core_entry_hash_mismatch' : 'core_build_files_mismatch',
      `产物内容与清单记录不一致：${entry.relativePath}（实际 ${actualHash.slice(0, 12)}…，清单 ${String(entry.sha256).slice(0, 12)}…）`,
    );
  }
  if (entry.relativePath === manifest.entryRelativePath) {
    entryHash = actualHash;
  }
}
if (entryHash !== manifest.entrySha256) {
  fail('core_entry_hash_mismatch', `入口哈希与清单 entrySha256 不一致（实际 ${entryHash.slice(0, 12)}…，清单 ${manifest.entrySha256.slice(0, 12)}…）`);
}

const { files: onDisk, links } = listArtifactFiles(outDir);
if (links.length > 0) {
  fail('core_build_path_unsafe', `产物目录含符号链接/目录联接：${links.slice(0, 3).join(', ')}`);
}
const declaredSet = new Set(declared);
const extra = onDisk.filter((relative) => relative !== MANIFEST_FILE && !declaredSet.has(relative));
if (extra.length > 0) {
  fail('core_build_files_extra', `产物目录存在清单未登记的文件（共 ${extra.length} 个，首个：${extra[0]}）`);
}
if (manifest.esm?.badSpecifiers > 0) {
  fail('core_entry_esm_broken', `构建期 ESM 自检记录 ${manifest.esm.badSpecifiers} 处缺少 .js 的说明符`);
}

const report = {
  ok: true,
  out: args.out,
  packaged: args.packaged,
  entry: manifest.entryRelativePath,
  entrySha256: entryHash,
  fileCount: manifest.fileCount,
  verifiedFiles,
  builtAt: manifest.builtAt,
  recordedSourceFingerprint: manifest.sourceFingerprint,
  recordedSourceFileCount: manifest.sourceFileCount,
  esm: manifest.esm,
};

if (!args.packaged) {
  const current = computeSourceFingerprint(repoRoot);
  report.currentSourceFingerprint = current.fingerprint;
  report.currentSourceFileCount = current.fileCount;
  if (current.fingerprint !== manifest.sourceFingerprint) {
    fail(
      'core_entry_stale',
      `产物与当前源码候选不一致：产物 ${String(manifest.sourceFingerprint).slice(0, 12)}…（${manifest.sourceFileCount} 文件）`
        + ` ≠ 源码 ${current.fingerprint.slice(0, 12)}…（${current.fileCount} 文件）。请重新 npm run build:core。`,
    );
  }
}

console.log(JSON.stringify(report, null, 2));
