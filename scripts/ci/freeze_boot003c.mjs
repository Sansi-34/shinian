#!/usr/bin/env node
/**
 * FIX-C06 / DESKTOP-BOOT-003C —— 完整候选冻结（候选文件清单与摘要分离）
 * ---------------------------------------------------------------------------
 * 只读工具：只读取仓库内文件、只写
 *   output/desktop-boot-003c/candidate/candidate-files.json
 *   output/desktop-boot-003c/candidate/candidate-artifacts.json
 *   output/desktop-boot-003c/candidate/candidate-summary.json
 * 不修改任何业务源码/配置/产出；不执行任何 git 写操作（只读 git 命令见 GIT_READONLY_CMDS）。
 *
 * 零第三方依赖（仅 Node 内置模块）。
 * 运行： node scripts/ci/freeze_boot003c.mjs
 *
 * 本轮修掉上一版的两个审计缺陷：
 *   缺陷 1：上一版按“目录名字符串”递归排除 db，导致 src/db/dataPaths.ts / db.ts / schema.ts 全部漏采。
 *           本版**不存在**任何“按目录名递归排除”的实现：
 *           目录级排除只接受「仓库根相对的精确路径前缀」（如 db/ 只匹配根 /db），
 *           且 src/db 由 src-db-ts 包含规则优先生效（见 INCLUDE_RULES 与 structureGuards）。
 *   缺陷 2：上一版漏采根级 drizzle.config.ts / .env.example / README.md / HANDOFF.md / shinian-landing.html。
 *           本版把 5 个根级文件全部写成显式包含规则，并由 requiredPathsCheck 断言。
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');
const OUT_DIR_REL = 'output/desktop-boot-003c/candidate';
const OUT_DIR_ABS = path.join(REPO_ROOT, ...OUT_DIR_REL.split('/'));

// ===========================================================================
// 1. 包含规则（显式声明；第一条命中即生效，顺序即优先级）
// ===========================================================================
/**
 * kind:
 *   'tree'      —— dir 前缀下的文件（exts 为 null 表示不限扩展名）
 *   'files'     —— 仓库根相对精确文件路径
 *   'rootRegex' —— 仅根级文件名正则（optional: true 表示“存在则纳入”）
 * 说明：所有 tree.dir 都以 '/' 结尾，匹配的是“路径前缀”，不涉及任何目录名递归排除。
 */
const INCLUDE_RULES = [
  // ---- FIX-C06 点名的数据库源码（优先级最高，任何规则都不可能抢在它前面排除） ----
  {
    id: 'src-db-ts',
    kind: 'tree',
    dir: 'src/db/',
    exts: ['.ts'],
    category: 'source',
    note: 'FIX-C06 点名：src/db/dataPaths.ts、src/db/db.ts、src/db/schema.ts 必须入清单（上一版被 db 目录名规则误排除）',
  },
  // ---- Core 源码 ----
  {
    id: 'src-core-ts',
    kind: 'tree',
    dir: 'src/core/',
    exts: ['.ts'],
    category: 'core',
    note: 'Core 源码（tsconfig.core.json 编译输入），含 src/core/desktopCoreEntry.ts',
  },
  // ---- Renderer 源码及资源 ----
  {
    id: 'src-client-all',
    kind: 'tree',
    dir: 'src/client/',
    exts: null,
    category: 'renderer',
    note: 'Renderer 源码及资源（.ts/.tsx/.css/.d.ts/.mjs/.html/.jpg 等）',
  },
  // ---- 其余 src 源码 ----
  {
    id: 'src-server-ts',
    kind: 'tree',
    dir: 'src/server/',
    exts: ['.ts'],
    category: 'source',
    note: '服务端源码',
  },
  {
    id: 'src-any-ts',
    kind: 'tree',
    dir: 'src/',
    exts: ['.ts', '.tsx'],
    category: 'source',
    note: 'src/** 全部 .ts/.tsx 兜底（覆盖未被上面更具体规则命中的 src 子目录）',
  },
  // ---- 两套数据库迁移及元数据 ----
  {
    id: 'drizzle-meta',
    kind: 'tree',
    dir: 'drizzle/migrations/meta/',
    exts: null,
    category: 'migration-meta',
    note: 'drizzle/migrations/meta/** 迁移元数据（snapshot / _journal）',
  },
  {
    id: 'drizzle-control-migrations',
    kind: 'tree',
    dir: 'drizzle/control-migrations/',
    exts: null,
    category: 'migration',
    note: '控制库迁移（drizzle/control-migrations/**，含全部 .sql；本仓当前无 meta/ 子目录）',
  },
  {
    id: 'drizzle-migrations',
    kind: 'tree',
    dir: 'drizzle/migrations/',
    exts: null,
    category: 'migration',
    note: '主库迁移 drizzle/migrations/**（含全部 .sql）',
  },
  // ---- 桌面源码 ----
  {
    id: 'desktop-src',
    kind: 'tree',
    dir: 'desktop/',
    exts: null,
    category: 'desktop',
    note: 'desktop/** 全部桌面源码/配置/构建辅助脚本；desktop/dist/** 由 EXCLUDE 规则 desktop-dist-dir 精确排除，其产物记入 candidate-artifacts.json',
  },
  // ---- 根级配置与文档（FIX-C06 点名，逐文件显式声明） ----
  {
    id: 'root-config',
    kind: 'files',
    files: [
      'drizzle.config.ts',
      'package.json',
      'package-lock.json',
      'tsconfig.json',
      'tsconfig.core.json',
      'vite.config.ts',
      'electron-builder.yml',
      '.env.example',
      '.gitignore',
    ],
    category: 'config',
    note: '根级构建/依赖/TS/Vite/Electron Builder 配置与非敏感环境样例（上一版漏采 drizzle.config.ts、.env.example）',
  },
  {
    id: 'root-index-html',
    kind: 'files',
    files: ['index.html'],
    category: 'renderer',
    note: 'Renderer 入口模板（Vite 入口）',
  },
  {
    id: 'root-landing-html',
    kind: 'files',
    files: ['shinian-landing.html'],
    category: 'asset',
    note: '根级落地页静态页（上一版漏采）',
  },
  {
    id: 'root-docs',
    kind: 'files',
    files: ['README.md', 'HANDOFF.md'],
    category: 'docs',
    note: '根级文档（上一版漏采 README.md / HANDOFF.md）',
  },
  {
    id: 'root-vitest-config',
    kind: 'rootRegex',
    regex: /^vitest\.config\.(ts|mts|cts|js|mjs|cjs|json)$/,
    category: 'config',
    optional: true,
    note: 'vitest.config.*（若存在则纳入）',
  },
  // ---- 静态资源 ----
  {
    id: 'public-assets',
    kind: 'tree',
    dir: 'public/',
    exts: null,
    category: 'asset',
    note: 'public/** 静态资源',
  },
  // ---- 构建辅助脚本 ----
  {
    id: 'scripts-mjs',
    kind: 'tree',
    dir: 'scripts/',
    exts: ['.mjs'],
    category: 'script',
    note: 'scripts/**/*.mjs；scripts/**/__pycache__/** 与 *.pyc 由缓存排除规则处理',
  },
  // ---- 文档 / CI / GitHub ----
  {
    id: 'docs-md',
    kind: 'tree',
    dir: 'docs/',
    exts: ['.md'],
    category: 'docs',
    note: 'docs/** 全部 .md',
  },
  {
    id: 'ci-all',
    kind: 'tree',
    dir: 'ci/',
    exts: null,
    category: 'ci',
    note: 'ci/**（若存在）',
  },
  {
    id: 'github-all',
    kind: 'tree',
    dir: '.github/',
    exts: null,
    category: 'github',
    note: '.github/**（若存在）',
  },
];

// ===========================================================================
// 2. 排除规则（只允许“精确排除”；每条都带 reason）
// ===========================================================================
/**
 * kind:
 *   'dirPrefix'       —— 仓库根相对的**精确路径前缀**，仅用于目录剪枝。
 *                        **不**存在任何“按目录名字符串递归排除”的匹配器：
 *                        每个 value 都是写死的根相对路径，且只在与该路径本身相等时剪枝。
 *   'exactPath'       —— 精确文件路径（或多条精确路径 values）
 *   'extAnywhere'     —— 扩展名（私人密钥/数据库/缓存/日志等类别，非目录名）
 *   'segmentAnywhere' —— 精确路径段（仅 __pycache__，规范明文要求）
 */
const EXCLUDE_RULES = [
  {
    id: 'node-modules-dir',
    kind: 'dirPrefix',
    value: 'node_modules/',
    reason: '第三方依赖树（运行依赖另见 summary.dependencies / native / buildTools 摘要），不入源码候选',
  },
  {
    id: 'git-dir',
    kind: 'dirPrefix',
    value: '.git/',
    reason: '版本库内部对象目录，非源码输入',
  },
  {
    id: 'output-dir',
    kind: 'dirPrefix',
    value: 'output/',
    reason: '本轮证据/产物输出目录（含历史 output/*），不属于源码候选',
  },
  {
    id: 'backups-dir',
    kind: 'dirPrefix',
    value: 'backups/',
    reason: '备份数据目录，非源码输入',
  },
  {
    id: 'release-dir',
    kind: 'dirPrefix',
    value: 'release/',
    reason: 'electron-builder 打包输出目录（发行产物）',
  },
  {
    id: 'dist-dir',
    kind: 'dirPrefix',
    value: 'dist/',
    reason: '构建产物目录；其现存内容单独记入 candidate-artifacts.json（dist/core/**、dist/client/**）',
  },
  {
    id: 'desktop-dist-dir',
    kind: 'dirPrefix',
    value: 'desktop/dist/',
    reason: 'desktop tsc 生成物；单独记入 candidate-artifacts.json（desktop/dist/**）',
  },
  {
    id: 'root-db-dir',
    kind: 'dirPrefix',
    value: 'db/',
    reason: '仅精确排除【仓库根】的真实数据目录 /db（严格根相对路径，不按目录名递归排除；src/db、drizzle 等一律不受影响）',
  },
  {
    id: 'env-local-file',
    kind: 'exactPath',
    value: '.env.local',
    reason: '私人本地环境配置（含密钥），不入候选',
  },
  {
    id: 'env-standalone-file',
    kind: 'exactPath',
    value: '.env.standalone',
    reason: '私人独立环境配置（含密钥），不入候选',
  },
  {
    id: 'secret-material-ext',
    kind: 'extAnywhere',
    values: ['.key', '.pem', '.master'],
    reason: '密钥/证书/主密钥材料（若出现）',
  },
  {
    id: 'sqlite-data-ext',
    kind: 'extAnywhere',
    values: ['.sqlite', '.sqlite-wal', '.sqlite-shm'],
    reason: '真实数据库文件及 WAL/SHM 附属文件（若出现）',
  },
  {
    id: 'pycache-segment',
    kind: 'segmentAnywhere',
    value: '__pycache__',
    reason: 'Python 字节码缓存目录（规范明文要求排除；按精确路径段匹配，非目录名递归规则）',
  },
  {
    id: 'pyc-ext',
    kind: 'extAnywhere',
    values: ['.pyc'],
    reason: 'Python 字节码缓存文件',
  },
  {
    id: 'log-ext',
    kind: 'extAnywhere',
    values: ['.log'],
    reason: '运行/审计日志（audit-*.log 等）',
  },
  {
    id: 'media-exact-paths',
    kind: 'exactPath',
    values: [
      '拾念_SHINIAN_卡点宣传片.mp4',
      '拾念_SHINIAN_卡点宣传片_60秒高燃版.mp4',
      '拾念_SHINIAN_高密度MG交互宣传片.mp4',
      'tarot_holographic_float.gif',
      'render_tarot_holographic.py',
      '拾念_SHINIAN_快速试用教程.docx',
      '拾念_SHINIAN_快速试用教程.pdf',
    ],
    reason: '发行无关的大体积媒体/生成脚本：逐个精确路径列出排除，未按扩展名一刀切',
  },
];

// ===========================================================================
// 3. 摘要口径常量
// ===========================================================================
const ARTIFACT_ROOTS = [
  { prefix: 'dist/core/', area: 'core-build' },
  { prefix: 'dist/client/', area: 'renderer-build' },
  { prefix: 'desktop/dist/', area: 'desktop-build' },
];

const REQUIRED_ARTIFACT_CHECKS = [
  'dist/core/core/desktopCoreEntry.js',
  'dist/core/core-build-manifest.json',
  'dist/client/index.html',
];

// FIX-C06 点名必须存在的文件（缺失 → summary.requiredPathsCheck.missing:true 且非 0 退出）
const REQUIRED_PATHS = [
  'src/db/dataPaths.ts',
  'src/db/db.ts',
  'src/db/schema.ts',
  'drizzle.config.ts',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'tsconfig.core.json',
  'desktop/tsconfig.json',
  'vite.config.ts',
  'electron-builder.yml',
  'desktop/main.ts',
  'desktop/coreRunner.ts',
  'desktop/coreLifecycle.ts',
  'desktop/vaultManager.ts',
  'desktop/vaultTypes.ts',
  'desktop/coreBuildManifest.ts',
  'src/core/desktopCoreEntry.ts',
  'index.html',
];

const BUILD_TOOLS = ['typescript', 'vite', 'electron', 'electron-builder', 'esbuild'];

const NATIVE_BINARY_REL = 'node_modules/better-sqlite3/prebuilds/win32-x64.node';

const GIT_READONLY_CMDS = [
  ['rev-parse', 'HEAD'],
  ['rev-parse', '--abbrev-ref', 'HEAD'],
  ['status', '--porcelain'],
];

const SECRET_PATTERNS = [
  { id: 'private-key-block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { id: 'aws-access-key-id', re: /AKIA[0-9A-Z]{16}/ },
  { id: 'openai-style-key', re: /sk-[A-Za-z0-9]{20,}/ },
];

const BINARY_CONTENT_SCAN_SKIP_EXT = new Set([
  '.jpg', '.jpeg', '.png', '.gif', '.ico', '.webp', '.bmp', '.node', '.woff', '.woff2', '.ttf', '.otf',
  '.mp4', '.pdf', '.docx', '.sqlite', '.zip', '.gz',
]);
const MAX_CONTENT_SCAN_BYTES = 8 * 1024 * 1024;

// ===========================================================================
// 4. 基础工具
// ===========================================================================
const toPosix = (p) => p.split(path.sep).join('/');

function sha256OfBuffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256OfFile(absPath) {
  return sha256OfBuffer(fs.readFileSync(absPath));
}

/** 稳定排序比较（字节序，避免 locale 差异） */
function byString(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** 按规范构造集合摘要：按相对路径排序后逐行 `path:sha256` 拼接再取 sha256 */
function digestOfRows(rows, keyField, hashField) {
  const lines = rows
    .slice()
    .sort((a, b) => byString(a[keyField], b[keyField]))
    .map((r) => `${r[keyField]}:${r[hashField]}`);
  return {
    algorithm: 'sha256',
    lineCount: lines.length,
    lineFormat: `${keyField}:${hashField}`,
    value: crypto.createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex'),
  };
}

function digestOfStringLines(lines) {
  return crypto.createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

function readJsonIfExists(absPath) {
  try {
    return JSON.parse(fs.readFileSync(absPath, 'utf8'));
  } catch {
    return null;
  }
}

function extOf(relPath) {
  return path.posix.extname(relPath).toLowerCase();
}

// ===========================================================================
// 5. 包含 / 排除匹配器
// ===========================================================================
function matchInclude(relPath) {
  const base = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath;
  for (const rule of INCLUDE_RULES) {
    if (rule.kind === 'files') {
      if (rule.files.includes(relPath)) return rule;
      continue;
    }
    if (rule.kind === 'rootRegex') {
      if (!relPath.includes('/') && rule.regex.test(base)) return rule;
      continue;
    }
    if (rule.kind === 'tree') {
      if (relPath.startsWith(rule.dir)) {
        if (!rule.exts) return rule;
        const e = extOf(relPath);
        if (rule.exts.some((x) => e === x)) return rule;
        // 命中目录但扩展名不符：交回后续规则继续判断
      }
    }
  }
  return null;
}

/**
 * 目录剪枝匹配：只做「根相对精确路径前缀」比对。
 * 注意：这里没有任何 name-based 递归匹配，`db/` 只可能命中仓库根的 /db。
 */
function matchExcludeDir(relDirPath) {
  const withSlash = relDirPath + '/';
  for (const rule of EXCLUDE_RULES) {
    if (rule.kind === 'dirPrefix' && rule.value === withSlash) return rule;
  }
  return null;
}

/** 文件级排除匹配（不含 dirPrefix，产物遍历时复用） */
function matchExcludeFile(relPath) {
  const segments = relPath.split('/');
  for (const rule of EXCLUDE_RULES) {
    if (rule.kind === 'exactPath') {
      const list = rule.values ?? [rule.value];
      if (list.includes(relPath)) return rule;
      continue;
    }
    if (rule.kind === 'extAnywhere') {
      const e = extOf(relPath);
      if (rule.values.some((x) => e === x)) return rule;
      continue;
    }
    if (rule.kind === 'segmentAnywhere') {
      if (segments.includes(rule.value)) return rule;
      continue;
    }
    if (rule.kind === 'dirPrefix') {
      if (relPath.startsWith(rule.value)) return rule;
    }
  }
  return null;
}

// ===========================================================================
// 6. 源码候选收集
// ===========================================================================
function collectSourceCandidates() {
  const files = [];
  const excludeHits = new Map(); // ruleId -> { rule, reason, kind, paths: [] }
  const prunedDirs = [];
  const unmatchedFiles = [];

  const recordExclude = (rule, relPath) => {
    let slot = excludeHits.get(rule.id);
    if (!slot) {
      slot = { id: rule.id, kind: rule.kind, rule: describeRule(rule), reason: rule.reason, count: 0, paths: [] };
      excludeHits.set(rule.id, slot);
    }
    slot.count += 1;
    if (slot.paths.length < 200) slot.paths.push(relPath);
  };

  const walk = (relDir) => {
    const absDir = relDir ? path.join(REPO_ROOT, ...relDir.split('/')) : REPO_ROOT;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => byString(a.name, b.name));
    for (const entry of entries) {
      const relPath = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        const dirRule = matchExcludeDir(relPath);
        if (dirRule) {
          prunedDirs.push({ path: relPath, rule: dirRule.id });
          recordExclude({ ...dirRule, id: `${dirRule.id}`, kind: 'dirPrefix' }, relPath);
          continue;
        }
        walk(relPath);
        continue;
      }
      if (!entry.isFile()) continue; // 符号链接等一律不跟随
      const fileRule = matchExcludeFile(relPath);
      if (fileRule) {
        recordExclude(fileRule, relPath);
        continue;
      }
      const includeRule = matchInclude(relPath);
      if (!includeRule) {
        unmatchedFiles.push(relPath);
        continue;
      }
      const absPath = path.join(REPO_ROOT, ...relPath.split('/'));
      let buf;
      try {
        buf = fs.readFileSync(absPath);
      } catch (err) {
        throw new Error(`读取失败：${relPath} :: ${err.message}`);
      }
      scanForSecrets(relPath, buf);
      files.push({
        path: relPath,
        bytes: buf.length,
        sha256: sha256OfBuffer(buf),
        category: includeRule.category,
        rule: includeRule.id,
      });
    }
  };

  walk('');
  files.sort((a, b) => byString(a.path, b.path));
  return { files, excludeHits, prunedDirs, unmatchedFiles };
}

function describeRule(rule) {
  switch (rule.kind) {
    case 'dirPrefix':
      return `目录（根相对精确路径）: ${rule.value}`;
    case 'exactPath':
      return `精确路径: ${(rule.values ?? [rule.value]).join(', ')}`;
    case 'extAnywhere':
      return `扩展名: ${rule.values.join(', ')}`;
    case 'segmentAnywhere':
      return `精确路径段: ${rule.value}`;
    default:
      return rule.id;
  }
}

/** 敏感特征命中即报错终止（不静默排除） */
function scanForSecrets(relPath, buf) {
  const lowered = relPath.toLowerCase();
  const nameHits = [];
  if (/\.(pem|key|pfx|p12)$/.test(lowered)) nameHits.push('敏感文件扩展名');
  if (/^\.env(\.|$)/.test(path.posix.basename(lowered)) && !/\.example$/.test(lowered)) {
    nameHits.push('.env 类文件');
  }
  if (nameHits.length > 0) {
    throw new Error(`敏感文件名命中，终止冻结：${relPath}（${nameHits.join('/')}）`);
  }
  if (BINARY_CONTENT_SCAN_SKIP_EXT.has(extOf(relPath))) return;
  if (buf.length > MAX_CONTENT_SCAN_BYTES) return;
  const text = buf.toString('utf8');
  for (const { id, re } of SECRET_PATTERNS) {
    if (re.test(text)) {
      throw new Error(`敏感内容命中（${id}），终止冻结：${relPath}`);
    }
  }
}

// ===========================================================================
// 7. 构建产物收集（只读，不改不删）
// ===========================================================================
function collectArtifacts() {
  const files = [];
  const skipped = [];
  for (const root of ARTIFACT_ROOTS) {
    const walk = (relDir) => {
      const absDir = path.join(REPO_ROOT, ...relDir.split('/'));
      if (!fs.existsSync(absDir)) return;
      let entries;
      try {
        entries = fs.readdirSync(absDir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => byString(a.name, b.name));
      for (const entry of entries) {
        const relPath = `${relDir}/${entry.name}`;
        if (entry.isDirectory()) {
          // 产物遍历只跳过子目录内的缓存/依赖，不应用根级 dirPrefix（否则 dist/ 前缀会剪掉自身）
          if (entry.name === 'node_modules' || entry.name === '__pycache__') {
            skipped.push({ path: relPath, rule: 'cache-in-artifacts' });
            continue;
          }
          walk(relPath);
          continue;
        }
        if (!entry.isFile()) continue;
        const rule = matchExcludeFile(relPath);
        if (rule && rule.kind !== 'dirPrefix') {
          skipped.push({ path: relPath, rule: rule.id });
          continue;
        }
        const absPath = path.join(REPO_ROOT, ...relPath.split('/'));
        const buf = fs.readFileSync(absPath);
        files.push({
          path: relPath,
          bytes: buf.length,
          sha256: sha256OfBuffer(buf),
          category: 'artifact',
          area: root.area,
        });
      }
    };
    walk(root.prefix.replace(/\/$/, ''));
  }
  files.sort((a, b) => byString(a.path, b.path));
  return { files, skipped };
}

function checkArtifacts(artifactFiles) {
  const present = new Set(artifactFiles.map((f) => f.path));
  const byPath = new Map(artifactFiles.map((f) => [f.path, f]));
  const required = [];

  for (const relPath of REQUIRED_ARTIFACT_CHECKS) {
    const entry = byPath.get(relPath);
    required.push({
      path: relPath,
      exists: present.has(relPath),
      bytes: entry ? entry.bytes : null,
      sha256: entry ? entry.sha256 : null,
      status: present.has(relPath) ? 'present' : 'missing',
    });
  }

  // dist/client/index.html 引用的 /assets/*.js、/assets/*.css 必须存在
  const referenced = [];
  const indexAbs = path.join(REPO_ROOT, 'dist', 'client', 'index.html');
  if (fs.existsSync(indexAbs)) {
    const html = fs.readFileSync(indexAbs, 'utf8');
    const refs = new Set();
    for (const m of html.matchAll(/(?:src|href)\s*=\s*"([^"]+)"/g)) {
      const ref = m[1];
      if (/^\/assets\/[^"]+\.(js|css)$/.test(ref)) refs.add(ref);
    }
    for (const ref of [...refs].sort(byString)) {
      const relPath = `dist/client${ref}`;
      const entry = byPath.get(relPath);
      referenced.push({
        reference: ref,
        path: relPath,
        exists: present.has(relPath),
        bytes: entry ? entry.bytes : null,
        sha256: entry ? entry.sha256 : null,
        status: present.has(relPath) ? 'present' : 'missing',
      });
    }
  } else {
    referenced.push({
      reference: 'dist/client/index.html',
      path: 'dist/client/index.html',
      exists: false,
      status: 'missing',
      note: 'index.html 不存在，无法解析其 /assets 引用',
    });
  }

  const missing = [
    ...required.filter((r) => !r.exists).map((r) => r.path),
    ...referenced.filter((r) => !r.exists).map((r) => r.path),
  ];
  return { required, referencedAssets: referenced, missing, missingCount: missing.length };
}

// ===========================================================================
// 8. 依赖 / 原生二进制 / 构建工具摘要
// ===========================================================================
function collectDependencies() {
  const pkg = readJsonIfExists(path.join(REPO_ROOT, 'package.json')) ?? {};
  const lock = readJsonIfExists(path.join(REPO_ROOT, 'package-lock.json')) ?? {};
  const declaredDeps = pkg.dependencies ?? {};
  const declaredDev = pkg.devDependencies ?? {};
  const lockRoot = (lock.packages && lock.packages['']) ?? {};

  const names = [...new Set([...Object.keys(declaredDeps), ...Object.keys(declaredDev)])].sort(byString);
  const entries = names.map((name) => {
    const declared = declaredDeps[name] ?? declaredDev[name] ?? null;
    const type = Object.prototype.hasOwnProperty.call(declaredDeps, name) ? 'dependencies' : 'devDependencies';
    const locked = lock.packages?.[`node_modules/${name}`]?.version ?? null;
    const installedPkgPath = path.join(REPO_ROOT, 'node_modules', ...name.split('/'), 'package.json');
    let installed = null;
    if (fs.existsSync(installedPkgPath)) {
      installed = readJsonIfExists(installedPkgPath)?.version ?? null;
    }
    return { name, type, declared, locked, installed };
  });

  const digestLines = entries.map(
    (e) => `${e.name}:declared=${e.declared}|locked=${e.locked}|installed=${e.installed}`,
  );
  const mismatches = entries.filter((e) => e.locked !== null && e.installed !== null && e.locked !== e.installed);
  const notInstalled = entries.filter((e) => e.installed === null).map((e) => e.name);
  const absentInLock = entries.filter((e) => e.locked === null).map((e) => e.name);

  return {
    lockfileVersion: lock.lockfileVersion ?? null,
    lockRootDeclarationPresent: Boolean(lock.packages && lock.packages['']),
    lockRootDependencies: Object.keys(lockRoot.dependencies ?? {}).sort(byString),
    counts: {
      declared: entries.length,
      declaredRuntime: Object.keys(declaredDeps).length,
      declaredDev: Object.keys(declaredDev).length,
      lockedResolved: entries.filter((e) => e.locked !== null).length,
      installedResolved: entries.filter((e) => e.installed !== null).length,
    },
    entries,
    notInstalled,
    absentInLock,
    lockedInstalledMismatches: mismatches,
    digest: {
      algorithm: 'sha256',
      lineCount: digestLines.length,
      lineFormat: 'name:declared=<spec>|locked=<version>|installed=<version>',
      value: digestOfStringLines([
        `lockfileVersion=${lock.lockfileVersion ?? 'null'}`,
        ...digestLines.sort(byString),
      ]),
    },
  };
}

function collectNative() {
  const absPath = path.join(REPO_ROOT, ...NATIVE_BINARY_REL.split('/'));
  if (!fs.existsSync(absPath)) return { path: NATIVE_BINARY_REL, exists: false, bytes: null, sha256: null };
  const buf = fs.readFileSync(absPath);
  return { path: NATIVE_BINARY_REL, exists: true, bytes: buf.length, sha256: sha256OfBuffer(buf) };
}

function collectBuildTools() {
  const pkg = readJsonIfExists(path.join(REPO_ROOT, 'package.json')) ?? {};
  const tools = BUILD_TOOLS.map((name) => {
    const relPath = `node_modules/${name}/package.json`;
    const absPath = path.join(REPO_ROOT, 'node_modules', name, 'package.json');
    const present = fs.existsSync(absPath);
    const version = present ? readJsonIfExists(absPath)?.version ?? null : null;
    const declared = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name] ?? null;
    return {
      name,
      declared,
      version,
      installed: present,
      nodeModulesPath: present ? `node_modules/${name}` : null,
      nodeModulesPathExists: present,
    };
  });
  return {
    tools,
    digest: {
      algorithm: 'sha256',
      lineCount: tools.length,
      lineFormat: 'name:version|declared=<spec>|installed=<bool>',
      value: digestOfStringLines(
        tools.map((t) => `${t.name}:${t.version ?? 'null'}|declared=${t.declared ?? 'null'}|installed=${t.installed}`),
      ),
    },
  };
}

// ===========================================================================
// 9. 必需路径断言 + 结构防漏自检
// ===========================================================================
function checkRequiredPaths(candidateFiles) {
  const covered = new Map(candidateFiles.map((f) => [f.path, f]));
  const results = REQUIRED_PATHS.map((relPath) => {
    const absPath = path.join(REPO_ROOT, ...relPath.split('/'));
    const exists = fs.existsSync(absPath);
    const entry = covered.get(relPath);
    return {
      path: relPath,
      exists,
      coveredByRules: Boolean(entry),
      bytes: exists ? fs.statSync(absPath).size : null,
      sha256: exists ? sha256OfFile(absPath) : null,
      category: entry ? entry.category : null,
      rule: entry ? entry.rule : null,
    };
  });
  const missing = results.filter((r) => !r.exists).map((r) => r.path);
  const notCovered = results.filter((r) => r.exists && !r.coveredByRules).map((r) => r.path);
  return {
    total: results.length,
    checked: results,
    missing,
    notCovered,
    missingCount: missing.length,
    notCoveredCount: notCovered.length,
    missing_flag: missing.length > 0,
    ok: missing.length === 0 && notCovered.length === 0,
  };
}

/** 独立重新枚举磁盘文件，断言没被任何规则漏掉（专门防“按目录名递归排除”这类缺陷） */
function structureGuards(candidateFiles) {
  const covered = new Set(candidateFiles.map((f) => f.path));
  const listDisk = (prefix, accept) => {
    const out = [];
    const walk = (relDir) => {
      const absDir = path.join(REPO_ROOT, ...relDir.split('/'));
      if (!fs.existsSync(absDir)) return;
      for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
        const relPath = `${relDir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (relPath === 'desktop/dist' || relPath === 'dist') continue;
          walk(relPath);
        } else if (entry.isFile() && accept(relPath)) {
          out.push(relPath);
        }
      }
    };
    walk(prefix.replace(/\/$/, ''));
    return out.sort(byString);
  };

  const guards = [
    {
      id: 'all-src-ts-present',
      description: 'src/** 下磁盘上的全部 .ts/.tsx 都必须在候选清单中（含 src/db/*）',
      expected: listDisk('src', (p) => ['.ts', '.tsx'].includes(extOf(p))),
    },
    {
      id: 'all-src-db-present',
      description: 'src/db/** 全部文件必须在候选清单中（上一版缺陷回归防线）',
      expected: listDisk('src/db', () => true),
    },
    {
      id: 'all-drizzle-sql-present',
      description: 'drizzle/** 全部 .sql 必须在候选清单中',
      expected: listDisk('drizzle', (p) => extOf(p) === '.sql'),
    },
    {
      id: 'all-desktop-src-present',
      description: 'desktop/**（排除 desktop/dist/**）全部文件必须在候选清单中',
      expected: listDisk('desktop', () => true),
    },
  ];

  return guards.map((g) => {
    const absent = g.expected.filter((p) => !covered.has(p));
    return {
      id: g.id,
      description: g.description,
      expectedCount: g.expected.length,
      absent,
      absentCount: absent.length,
      ok: absent.length === 0,
    };
  });
}

// ===========================================================================
// 10. 只读 git 状态
// ===========================================================================
function runGit(args) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }).trim();
  } catch (err) {
    return null;
  }
}

function collectGitStatus() {
  const head = runGit(['rev-parse', 'HEAD']);
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  const raw = runGit(['status', '--porcelain']);
  const lines = raw ? raw.split(/\r?\n/).filter((l) => l.length > 0) : [];

  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let outputEntries = 0;
  const outputSamples = [];

  for (const line of lines) {
    const x = line[0];
    const y = line[1];
    let relPath = line.slice(3).trim();
    if (relPath.startsWith('"') && relPath.endsWith('"')) relPath = relPath.slice(1, -1);
    const isUntracked = x === '?' && y === '?';
    if (isUntracked) untracked += 1;
    else {
      if (x !== ' ' && x !== '?') staged += 1;
      if (y !== ' ' && y !== '?') unstaged += 1;
    }
    if (relPath.startsWith('output/') || relPath === 'output') {
      outputEntries += 1;
      if (outputSamples.length < 50) outputSamples.push(relPath);
    }
  }

  return {
    head: head ?? null,
    headShort: head ? head.slice(0, 8) : null,
    branch: branch ?? null,
    stagedCount: staged,
    unstagedCount: unstaged,
    untrackedCount: untracked,
    dirtyEntryCount: lines.length,
    outputDirEntries: {
      count: outputEntries,
      note: 'output/ 下的条目单独计数：已排除于候选（EXCLUDE_RULES.output-dir）',
      samples: outputSamples,
    },
    readOnlyCommands: GIT_READONLY_CMDS.map((a) => `git ${a.join(' ')}`),
    writeCommandsExecuted: [],
    note: '仅执行 git rev-parse / git status --porcelain 只读查询；未执行 add/commit/push/stash/checkout 等任何写操作，暂存区保持原状',
  };
}

// ===========================================================================
// 11. 主流程
// ===========================================================================
function main() {
  const generatedAt = new Date().toISOString();
  const repoRootPlaceholder = '.';

  const { files: sourceFiles, excludeHits, prunedDirs, unmatchedFiles } = collectSourceCandidates();
  const { files: artifactFiles, skipped: artifactSkipped } = collectArtifacts();

  const requiredPathsCheck = checkRequiredPaths(sourceFiles);
  const guards = structureGuards(sourceFiles);
  const artifactChecks = checkArtifacts(artifactFiles);
  const dependencies = collectDependencies();
  const native = collectNative();
  const buildTools = collectBuildTools();
  const gitStatus = collectGitStatus();

  const sourceDigest = digestOfRows(sourceFiles, 'path', 'sha256');
  const artifactDigest = digestOfRows(artifactFiles, 'path', 'sha256');

  const categories = {};
  for (const f of sourceFiles) categories[f.category] = (categories[f.category] ?? 0) + 1;
  const ruleCounts = {};
  for (const f of sourceFiles) ruleCounts[f.rule] = (ruleCounts[f.rule] ?? 0) + 1;

  const candidateId = `cand-boot003c-${sourceDigest.value.slice(0, 16)}`;

  const exclusionsDetail = EXCLUDE_RULES.map((rule) => {
    const hit = excludeHits.get(rule.id);
    return {
      id: rule.id,
      kind: rule.kind,
      rule: describeRule(rule),
      reason: rule.reason,
      matchedCount: hit ? hit.count : 0,
      matchedCountSemantics:
        rule.kind === 'dirPrefix'
          ? '剪枝的目录个数（其内部文件未逐个遍历/计数）'
          : '被排除的文件个数',
      matchedPaths: hit ? hit.paths : [],
    };
  });

  // ---- candidate-files.json ----
  const filesDoc = {
    candidateId,
    generatedAt,
    repoRoot: repoRootPlaceholder,
    repoRootNote: '所有路径均为仓库根相对的 POSIX 路径；本文档不含本机绝对路径',
    scope: 'FIX-C06 源码/配置输入候选（构建产物见 candidate-artifacts.json）',
    sourceSha256: sourceDigest.value,
    counts: { files: sourceFiles.length, byCategory: categories, byRule: ruleCounts },
    files: sourceFiles,
  };

  // ---- candidate-artifacts.json ----
  const artifactsDoc = {
    candidateId,
    generatedAt,
    repoRoot: repoRootPlaceholder,
    scope: '现存构建产物（dist/core/**、dist/client/**、desktop/dist/**）；只读采集，未修改/删除任何产物',
    artifactSha256: artifactDigest.value,
    coveredRoots: ARTIFACT_ROOTS,
    counts: { files: artifactFiles.length, skippedByRules: artifactSkipped.length },
    checks: artifactChecks,
    skipped: artifactSkipped,
    artifacts: artifactFiles,
  };

  // ---- candidate-summary.json ----
  const summaryDoc = {
    candidateId,
    fix: 'FIX-C06',
    deck: 'DESKTOP-BOOT-003C',
    generatedAt,
    generator: 'scripts/ci/freeze_boot003c.mjs',
    repoRoot: repoRootPlaceholder,
    repoRootNote: 'repoRoot 使用相对占位符 "."，不写出本机绝对路径',
    gitHead: gitStatus.head,
    gitBranch: gitStatus.branch,
    counts: {
      source: { files: sourceFiles.length, bytes: sourceFiles.reduce((s, f) => s + f.bytes, 0), byCategory: categories },
      artifact: {
        files: artifactFiles.length,
        bytes: artifactFiles.reduce((s, f) => s + f.bytes, 0),
        byArea: artifactFiles.reduce((acc, f) => {
          acc[f.area] = (acc[f.area] ?? 0) + 1;
          return acc;
        }, {}),
      },
    },
    digests: {
      sourceSha256: sourceDigest,
      artifactSha256: artifactDigest,
      dependencies: dependencies.digest,
      nativeBinary: {
        path: native.path,
        exists: native.exists,
        bytes: native.bytes,
        sha256: native.sha256,
      },
      buildTools: buildTools.digest,
    },
    dependencies,
    native,
    buildTools,
    includeRules: INCLUDE_RULES.map((r) => ({
      id: r.id,
      kind: r.kind,
      target: r.kind === 'tree' ? `${r.dir}${r.exts ? ` [${r.exts.join(',')}]` : ' [*]'}` : r.kind === 'files' ? r.files : r.regex.source,
      category: r.category,
      optional: Boolean(r.optional),
      note: r.note,
      matchedFiles: ruleCounts[r.id] ?? 0,
    })),
    exclusions: exclusionsDetail,
    prunedDirectories: prunedDirs,
    unmatchedFiles: {
      count: unmatchedFiles.length,
      rootFiles: unmatchedFiles.filter((p) => !p.includes('/')),
      note: '未被任何包含规则命中、也未命中排除规则的文件（不属 FIX-C06 候选范围；仅 root 级列出以便审计）',
    },
    optionalInputs: {
      vitestConfig: (() => {
        const rule = INCLUDE_RULES.find((r) => r.id === 'root-vitest-config');
        const found = sourceFiles.filter((f) => f.rule === rule.id).map((f) => f.path);
        return found.length > 0 ? { present: true, files: found } : { present: false, note: 'vitest.config.* 不存在（规范要求“若存在则纳入”）' };
      })(),
    },
    requiredPathsCheck: {
      missing: requiredPathsCheck.missing,
      notCovered: requiredPathsCheck.notCovered,
      missingCount: requiredPathsCheck.missingCount,
      notCoveredCount: requiredPathsCheck.notCoveredCount,
      ok: requiredPathsCheck.ok,
      checked: requiredPathsCheck.checked,
    },
    structureGuards: guards,
    artifactChecks: {
      required: artifactChecks.required,
      referencedAssets: artifactChecks.referencedAssets,
      missing: artifactChecks.missing,
      missingCount: artifactChecks.missingCount,
    },
    gitStatus,
    selfVerification: {
      fixC06Defect1DirectoryNameRecursion: {
        statement: '不存在“按目录名递归排除”；目录级排除仅接受根相对精确路径（见 EXCLUDE_RULES.dirPrefix）',
        dbDirExcludedOnlyAtRoot: EXCLUDE_RULES.filter((r) => r.kind === 'dirPrefix').map((r) => r.value),
        srcDbFilesIncluded: sourceFiles.filter((f) => f.path.startsWith('src/db/')).map((f) => f.path),
      },
      fixC06Defect2PreviouslyMissedRootFiles: [
        'drizzle.config.ts',
        '.env.example',
        'README.md',
        'HANDOFF.md',
        'shinian-landing.html',
      ].map((p) => ({ path: p, included: sourceFiles.some((f) => f.path === p) })),
    },
    readonly: {
      note: '本次运行未修改任何业务源码/配置，未执行 tsc/构建/服务/数据库，未执行任何 git 写操作',
      writes: [`${OUT_DIR_REL}/candidate-files.json`, `${OUT_DIR_REL}/candidate-artifacts.json`, `${OUT_DIR_REL}/candidate-summary.json`],
    },
  };

  fs.mkdirSync(OUT_DIR_ABS, { recursive: true });
  const writeJson = (name, doc) => {
    const absPath = path.join(OUT_DIR_ABS, name);
    fs.writeFileSync(absPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    return { name, path: `${OUT_DIR_REL}/${name}`, bytes: fs.statSync(absPath).size };
  };

  const written = [
    writeJson('candidate-files.json', filesDoc),
    writeJson('candidate-artifacts.json', artifactsDoc),
    writeJson('candidate-summary.json', summaryDoc),
  ];

  // ---- 控制台汇报 ----
  const line = '='.repeat(78);
  console.log(line);
  console.log(`FIX-C06 候选冻结完成  candidateId=${candidateId}`);
  console.log(line);
  console.log(`源码候选：${sourceFiles.length} 个文件，分类 ${JSON.stringify(categories)}`);
  console.log(`构建产物：${artifactFiles.length} 个文件`);
  console.log(`sourceSha256   = ${sourceDigest.value}`);
  console.log(`artifactSha256 = ${artifactDigest.value}`);
  console.log(`depsDigest     = ${dependencies.digest.value}`);
  console.log(`buildToolsDig  = ${buildTools.digest.value}`);
  console.log(`native         = ${native.exists ? `${native.sha256} (${native.bytes} bytes)` : 'missing'}`);
  console.log(`requiredPathsCheck.missing = ${JSON.stringify(requiredPathsCheck.missing)}`);
  console.log(`requiredPathsCheck.notCovered = ${JSON.stringify(requiredPathsCheck.notCovered)}`);
  console.log(`structureGuards ok = ${guards.every((g) => g.ok)}`);
  console.log(`artifactChecks.missing = ${JSON.stringify(artifactChecks.missing)}`);
  console.log(`git: head=${gitStatus.headShort} branch=${gitStatus.branch} staged=${gitStatus.stagedCount} unstaged=${gitStatus.unstagedCount} untracked=${gitStatus.untrackedCount} outputEntries=${gitStatus.outputDirEntries.count}`);
  for (const w of written) console.log(`written: ${w.path} (${w.bytes} bytes)`);
  console.log(line);

  const failed = !requiredPathsCheck.ok || !guards.every((g) => g.ok);
  if (failed) {
    console.error('必需路径缺失或结构自检失败，退出码 1（文件已写出，未修改任何源码）');
    process.exitCode = 1;
  } else {
    if (artifactChecks.missingCount > 0) {
      console.warn(`产物检查有 ${artifactChecks.missingCount} 项 missing（仅记录，未修改/删除任何产物）`);
    }
    process.exitCode = 0;
  }
}

try {
  main();
} catch (err) {
  console.error(`[freeze_boot003c] 失败：${err.message}`);
  process.exitCode = 2;
}
