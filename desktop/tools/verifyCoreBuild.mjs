#!/usr/bin/env node
/**
 * 只读校验 Core 构建产物与当前源码候选是否一致（DESKTOP-BOOT-003B FIX-02）。
 *
 * 用法：
 *   node desktop/tools/verifyCoreBuild.mjs --out dist/core            # 开发态：连带源码指纹新鲜度
 *   node desktop/tools/verifyCoreBuild.mjs --out dist/core --packaged # 打包态：只校验入口哈希与清单自洽
 *
 * 退出码：0 = 一致；1 = 不一致/缺件（并打印结构化原因）。
 * 它**不写任何文件**、不启动进程、不接触数据库，因此可在审计与 CI 前置检查中安全复用。
 *
 * 注意：本脚本与 `desktop/coreBuildManifest.ts` 使用同一指纹规格
 * （`shinian.core.source-fingerprint.v1`，相对路径 + 逐文件 sha256，字典序拼接后再 sha256）。
 * 两处若漂移，校验会失败（fail closed），不会静默放行。
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const MANIFEST_FILE = 'core-build-manifest.json';
const ALGORITHM = 'shinian.core.source-fingerprint.v1';
const SOURCE_ROOTS = ['src/core', 'src/server', 'src/db'];

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function parseArgs(argv) {
  const args = { out: 'dist/core', packaged: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') args.out = argv[i + 1];
    else if (argv[i] === '--packaged') args.packaged = true;
  }
  return args;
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
      if (!entry.name.endsWith('.ts') || entry.name.endsWith('.d.ts')) continue;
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
if (manifest.algorithm !== ALGORITHM) {
  fail('core_manifest_incompatible', `清单算法 ${String(manifest.algorithm)} 与当前实现 ${ALGORITHM} 不兼容`);
}
if (!/^[a-f0-9]{64}$/.test(String(manifest.entrySha256))) {
  fail('core_manifest_invalid', '清单 entrySha256 非法');
}

const entryPath = path.join(outDir, ...String(manifest.entryRelativePath).split('/'));
let entryBuffer;
try {
  entryBuffer = readFileSync(entryPath);
} catch {
  fail('core_entry_missing', `清单声明的入口不存在：${manifest.entryRelativePath}`);
}
const entryHash = sha256(entryBuffer);
if (entryHash !== manifest.entrySha256) {
  fail('core_entry_hash_mismatch', `入口哈希与清单不一致（实际 ${entryHash.slice(0, 12)}…，清单 ${String(manifest.entrySha256).slice(0, 12)}…）`);
}
if (manifest.esm.badSpecifiers > 0) {
  fail('core_entry_esm_broken', `构建期 ESM 自检记录 ${manifest.esm.badSpecifiers} 处缺少 .js 的说明符`);
}

const report = {
  ok: true,
  out: args.out,
  packaged: args.packaged,
  entry: manifest.entryRelativePath,
  entrySha256: entryHash,
  fileCount: manifest.fileCount,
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
