#!/usr/bin/env node
/**
 * 写 Core 构建清单（DESKTOP-BOOT-003B FIX-02）。
 *
 * 用法（由 `npm run build:core` 在 tsc 之后调用）：
 *   node desktop/tools/writeCoreBuildManifest.mjs --out dist/core --entry core/desktopCoreEntry.js
 *
 * 它做四件事，缺一即非 0 退出（构建失败必须失败，不能"尽力写一个清单"）：
 *  1. 遍历产物目录，记录每个 .js/.cjs/.json 的 sha256 与字节数（相对路径，不含盘符）；
 *  2. ESM 自检：产物里所有相对导入/导出说明符必须以 `.js` 结尾（Node ESM 不做扩展名推断）；
 *  3. 计算源码候选指纹，覆盖 Core、服务端、持久化层的 .ts 和 src/contracts 的 JSON 契约。
 *  4. 写 `core-build-manifest.json`。
 *
 * 纪律：不联网、不装包、不读 `.env`/密钥、不写产物目录以外的位置。
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const MANIFEST_FILE = 'core-build-manifest.json';
const ALGORITHM = 'shinian.core.source-fingerprint.v1';
const SOURCE_ROOTS = ['src/core', 'src/server', 'src/db', 'src/contracts'];
const PERMITTED_OUTPUT_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.json']);
const RELATIVE_SPECIFIER = /(?:from\s*|import\s*|import\(\s*)['"](\.[^'"]*)['"]/g;

function parseArgs(argv) {
  const args = { out: 'dist/core', entry: 'core/desktopCoreEntry.js' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') args.out = argv[i + 1];
    else if (argv[i] === '--entry') args.entry = argv[i + 1];
  }
  return args;
}

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function walkFiles(root, relative = '') {
  const out = [];
  const absolute = path.join(root, relative);
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const nextRelative = relative === '' ? entry.name : `${relative}/${entry.name}`;
    if (entry.isDirectory()) {
      out.push(...walkFiles(root, nextRelative));
    } else if (entry.isFile()) {
      out.push(nextRelative);
    }
  }
  return out;
}

/**
 * 源码指纹：与 `desktop/coreBuildManifest.ts::computeSourceFingerprint` **逐字一致**。
 * 若两处漂移，运行时校验会失败并 fail closed（不会静默放行）。
 */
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

function main() {
  const args = parseArgs(process.argv.slice(2));
  const repoRoot = process.cwd();
  const outDir = path.resolve(repoRoot, args.out);
  if (!statSync(outDir).isDirectory()) {
    throw new Error(`产物目录不是目录：${args.out}`);
  }

  const relativeFiles = walkFiles(outDir).sort();
  const files = [];
  let badSpecifiers = 0;
  let checkedFiles = 0;

  for (const relativePath of relativeFiles) {
    if (relativePath === MANIFEST_FILE) continue;
    const absolute = path.join(outDir, ...relativePath.split('/'));
    const buffer = readFileSync(absolute);
    const extension = path.extname(relativePath).toLowerCase();
    if (!PERMITTED_OUTPUT_EXTENSIONS.has(extension)) continue;
    files.push({ relativePath, sha256: sha256(buffer), bytes: buffer.length });
    // ESM 自检只针对 JS：产物必须自包含相对说明符（`.js`），否则 Node ESM 直接 ERR_MODULE_NOT_FOUND。
    if (extension === '.js' || extension === '.mjs') {
      checkedFiles += 1;
      const text = buffer.toString('utf8');
      for (const match of text.matchAll(RELATIVE_SPECIFIER)) {
        const specifier = match[1];
        if (specifier.endsWith('.js') || specifier.endsWith('.mjs') || specifier.endsWith('.cjs')) continue;
        badSpecifiers += 1;
        console.error(`[core-manifest] ESM 说明符缺少扩展名：${relativePath} → ${specifier}`);
      }
    }
  }

  const entryRelativePath = args.entry.split(path.sep).join('/');
  const entry = files.find((item) => item.relativePath === entryRelativePath);
  if (entry === undefined) {
    throw new Error(`清单入口不存在于产物中：${entryRelativePath}（共扫描 ${files.length} 个文件）`);
  }
  if (badSpecifiers > 0) {
    throw new Error(`ESM 自检失败：${badSpecifiers} 处相对导入缺少 .js 后缀（产物不可被 Node ESM 加载）`);
  }

  const source = computeSourceFingerprint(repoRoot);
  const manifest = {
    manifestVersion: 1,
    kind: 'shinian.core.build',
    algorithm: ALGORITHM,
    builtAt: new Date().toISOString(),
    sourceFingerprint: source.fingerprint,
    sourceFileCount: source.fileCount,
    entryRelativePath,
    entrySha256: entry.sha256,
    fileCount: files.length,
    files,
    esm: { checkedFiles, badSpecifiers },
    builder: { script: 'desktop/tools/writeCoreBuildManifest.mjs', tsconfig: 'tsconfig.core.json' },
  };
  writeFileSync(path.join(outDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(
    `[core-manifest] 已写入 ${path.join(args.out, MANIFEST_FILE)}：`
      + `files=${files.length} entry=${entryRelativePath} sourceFiles=${source.fileCount} `
      + `sourceFingerprint=${source.fingerprint.slice(0, 12)}…`,
  );
}

try {
  main();
} catch (error) {
  console.error(`[core-manifest] 构建清单生成失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
