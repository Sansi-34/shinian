/**
 * SHINIAN-ARCH-001A · 架构图谱扫描器（TypeScript AST 版，零第三方运行时依赖）。
 *
 * 与 v1 的差别：v1 用正则扫 import，只能得到「有一条边」；本版用 `typescript` 编译器的
 * AST 遍历，因此能**区分四种依赖性质**，这是任务书明确要求的：
 *
 *   - `static`    运行时静态依赖（`import x from 'y'` / `export … from 'y'` / `import 'y'`）
 *   - `dynamic`   动态导入（表达式位置的 `import('y')`）—— 打包器会拆包，但仍是运行时依赖
 *   - `require`   CommonJS 加载（`.cts` 预加载脚本里的 `require('y')`）
 *   - `type-only` 纯类型依赖（`import type` / `export type` / 类型位置的 `import('y').Z`）
 *                 → **编译后擦除，不构成运行时耦合**，但构成架构耦合
 *
 * 另外输出：入口点与入口可达模块、独立构建入口、运行时循环（排除 type-only）、
 * 跨边界依赖、领域（domain）级依赖矩阵、AI SDK 调用点、非代码资产清单。
 *
 * 设计约束：确定性输出（同一份代码两次扫描字节一致）、不联网、不打开数据库、不读 node_modules。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

/** 参与**模块图**扫描的根（相对仓库根）。 */
export const SCAN_ROOTS = ['desktop', 'src', 'tests', 'scripts', 'integrations'];

/** 只做清单统计、不进入模块图的根（SQL / 文档 / CI 配置）。 */
export const ARTIFACT_ROOTS = ['drizzle', 'docs', 'ci'];

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'release',
  'output',
  'backups',
  'build',
  'public',
  'build-resources',
  '__pycache__',
  '.arch001',
]);

const CODE_EXT = new Set(['.ts', '.tsx', '.cts', '.mts', '.mjs', '.cjs', '.js', '.jsx']);

/**
 * 分层规则。`may` 是本层允许依赖的层；`*` 表示不限制。
 * 方向：desktop(外壳) → server(领域) → db(持久化) → core(运行时基座)；client 是独立单向层。
 */
export const ARCH_LAYERS = [
  { id: 'client', match: /^src\/client\//, may: ['client'] },
  { id: 'server', match: /^src\/server\//, may: ['server', 'db', 'core'] },
  { id: 'db', match: /^src\/db\//, may: ['db', 'core'] },
  { id: 'core', match: /^src\/core\//, may: ['core'] },
  { id: 'desktop', match: /^desktop\//, may: ['desktop', 'core', 'db', 'server'] },
  { id: 'integration', match: /^integrations\//, may: ['integration'] },
  { id: 'test', match: /^tests\//, may: ['*'] },
  { id: 'tool', match: /^scripts\//, may: ['*'] },
];

/**
 * 已登记的分层例外（**只登记，不放宽规则**）。精确匹配来源与目标，不做通配。
 * 新增任何一条都等于放宽架构约束，必须在评审中被明确批准。
 */
export const LAYER_EDGE_EXCEPTIONS = [
  {
    from: 'src/core/desktopCoreEntry.ts',
    // ARCH-001C：服务工厂已从 `index.ts` 拆到 `app.ts`（消除启动副作用），
    // 组合根随之指向工厂而不是 CLI 入口 —— 这样 Core 不会再间接引入 CLI 的自动启动分支。
    to: 'src/server/app.ts',
    reason: 'Core 子进程的组合根：desktopCoreEntry 负责装配并启动 Fastify 服务工厂，'
      + '是唯一允许把 core 与 server 拼在一起的入口；其余 core 文件不得依赖 server。'
      + '（ARCH-001C：目标由 index.ts 改为 app.ts，与「工厂/入口分离」保持一致。）',
  },
];

/**
 * 领域（domain）反向依赖禁令。
 *
 * 背景：层间方向已经正确（见分层矩阵），真正的风险在**层内**——比如某个领域服务
 * 反过来 import 同步引擎或 MCP 协议层，就会形成「领域 → 通道」的倒挂，
 * 使同步/Agent 无法独立演进。这里只登记**方向性禁令**，不枚举全部边。
 */
export const DOMAIN_RULES = [
  {
    id: 'DOM-01',
    scope: /^src\/server\//,
    // 领域服务不得反向依赖「写入通道」与「协议层」：这些层应当只做编排，被它们依赖。
    fromDomain: ['topic', 'experience', 'diary', 'schedule', 'next', 'review', 'plan', 'memory',
      'resource', 'knowledge', 'graph', 'ask', 'research', 'capture', 'attempt', 'practice', 'link'],
    forbiddenTargetDomain: ['sync', 'mcp', 'tool', 'agent'],
    reason: '领域服务不得反向依赖同步引擎 / MCP 协议层 / 工具执行层 / Agent 循环；'
      + '否则同步与 Agent 无法独立演进，且容易把协议细节漏进领域规则。',
  },
  {
    id: 'DOM-02',
    scope: /^src\/server\//,
    // AI 传输层是基础设施，不得反向依赖任何业务领域。
    fromDomain: ['ai', 'outbound', 'context'],
    forbiddenTargetDomain: ['topic', 'experience', 'diary', 'schedule', 'next', 'review', 'plan',
      'memory', 'resource', 'knowledge', 'graph', 'ask', 'research', 'sync', 'mcp', 'tool', 'agent',
      'workspace', 'conversation', 'companion'],
    reason: 'AI 传输层 / 出站门禁 / 上下文引擎是基础设施，必须对业务领域保持无知；'
      + '一旦反向依赖，出站授权门禁（P0-01）就无法独立审计。',
  },
];

/**
 * AI SDK 的正式调用入口白名单。
 * 只有这里列出的文件可以 import `ai` / `@ai-sdk/*`，其余一律视为绕过统一传输层。
 */
export const AI_SDK_ALLOWLIST = [
  {
    file: 'src/server/aiProvider.ts',
    reason: '唯一正式调用入口：generateText / streamText / createOpenAICompatible 只在这里出现，'
      + '并且 `callModel` / `streamModelText` 是全仓唯一经过 outboundGuard 的传输层。',
  },
  {
    file: 'src/server/aiSettings.ts',
    reason: '仅 import `APICallError` 用于错误分类（不发起模型调用）；'
      + '不持有任何 generate/stream 能力。',
  },
];

/** 上帝文件阈值（行数）。超过即进入基线看板，后续阶段只允许下降。 */
export const GOD_FILE_THRESHOLDS = [8000, 4000, 2000, 1000];

/** Vite 别名（与 vite.config.ts 保持一致）。 */
const PATH_ALIASES = [{ prefix: '@/', target: 'src/' }];

export function layerOf(relPath) {
  const normalized = relPath.split(path.sep).join('/');
  for (const layer of ARCH_LAYERS) {
    if (layer.match.test(normalized)) return layer.id;
  }
  return 'other';
}

export function allowedTargets(layerId) {
  const layer = ARCH_LAYERS.find((item) => item.id === layerId);
  return layer ? layer.may : ['*'];
}

export function isExceptedEdge(from, to) {
  return LAYER_EDGE_EXCEPTIONS.some((exception) => exception.from === from && exception.to === to);
}

/**
 * 领域标识：取文件名首个小驼峰词并小写。
 * `topicExportService` → `topic`；`aiProvider` → `ai`；`mcpServerService` → `mcp`。
 * 这是**稳定的机械规则**，不是人工分类表，避免「分类表本身成为新的维护负担」。
 */
export function domainOf(relPath) {
  const base = path.posix.basename(relPath).replace(/\.(ts|tsx|cts|mts|mjs|cjs|js|jsx)$/, '');
  const first = /^[a-z0-9]+/i.exec(base.replace(/^[A-Z]/, (c) => c.toLowerCase()));
  const stem = (first ? first[0] : base).toLowerCase();
  return stem.length >= 2 ? stem : base.toLowerCase();
}

/** 递归列出参与模块图扫描的代码文件（相对仓库根的 POSIX 路径，已排序）。 */
export function listSourceFiles(repoRoot = REPO_ROOT) {
  const out = [];
  const walk = (absDir) => {
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(absDir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      if (!CODE_EXT.has(path.extname(entry.name))) continue;
      out.push(path.relative(repoRoot, path.join(absDir, entry.name)).split(path.sep).join('/'));
    }
  };
  for (const root of SCAN_ROOTS) {
    const abs = path.join(repoRoot, root);
    if (fs.existsSync(abs)) walk(abs);
  }
  return out.sort();
}

/** 非代码资产清单（SQL / 文档 / CI），只统计不建边。 */
export function listArtifacts(repoRoot = REPO_ROOT) {
  const out = {};
  for (const root of ARTIFACT_ROOTS) {
    const abs = path.join(repoRoot, root);
    if (!fs.existsSync(abs)) continue;
    const files = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name)) continue;
          walk(path.join(dir, entry.name));
          continue;
        }
        if (entry.isFile()) files.push(path.relative(repoRoot, path.join(dir, entry.name)).split(path.sep).join('/'));
      }
    };
    walk(abs);
    out[root] = files.sort();
  }
  return out;
}

/* ==========================================================================
 * AST 依赖抽取
 * ========================================================================== */

function isTypeOnlyImportClause(clause) {
  if (!clause) return false; // `import 'x'` 是副作用导入，属运行时
  if (clause.isTypeOnly) return true;
  // ⚠️ 关键：`import Default, { type X } from 'y'` 里默认导入是**值绑定**，
  // 整条 import 不能因为具名绑定全是 type 就被判成 type-only
  // （漏判会让运行时依赖消失，进而把真实运行时环误判成 type-only 环）。
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamespaceImport(bindings)) return false; // `import * as ns` 是值绑定
  if (bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0) {
    // 全部具名绑定都是 type → 整个 import 在编译后会被擦除
    if (bindings.elements.every((element) => element.isTypeOnly)) return true;
  }
  return false;
}

/**
 * 用 TypeScript AST 抽取一个模块的全部模块说明符及其依赖性质。
 * 返回 [{ spec, kind, line }]，kind ∈ static | dynamic | require | type-only。
 */
export function extractDependencies(source, relPath = 'module.ts') {
  const scriptKind = relPath.endsWith('.tsx') ? ts.ScriptKind.TSX
    : relPath.endsWith('.cts') ? ts.ScriptKind.TS
      : relPath.endsWith('.mjs') || relPath.endsWith('.js') || relPath.endsWith('.cjs') ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(relPath, source, ts.ScriptTarget.Latest, true, scriptKind);
  const found = [];
  const push = (spec, kind, node) => {
    if (typeof spec !== 'string' || spec.length === 0) return;
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    found.push({ spec, kind, line });
  };

  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text, isTypeOnlyImportClause(node.importClause) ? 'type-only' : 'static', node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause : null;
      const allTypeOnly = node.isTypeOnly
        || (named !== null && named.elements.length > 0 && named.elements.every((element) => element.isTypeOnly));
      push(node.moduleSpecifier.text, allTypeOnly ? 'type-only' : 'static', node);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
      && ts.isStringLiteral(node.moduleReference.expression)) {
      push(node.moduleReference.expression.text, 'require', node);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments.length > 0
        && ts.isStringLiteralLike(node.arguments[0])) {
        push(node.arguments[0].text, 'dynamic', node);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require'
        && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
        push(node.arguments[0].text, 'require', node);
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)
      && ts.isStringLiteralLike(node.argument.literal)) {
      push(node.argument.literal.text, 'type-only', node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // 去重：同一 spec 同一 kind 只保留首条（不同 kind 都保留，因为性质不同）
  const seen = new Set();
  const unique = [];
  for (const item of found.sort((a, b) => (a.line - b.line) || (a.spec < b.spec ? -1 : 1))) {
    const key = `${item.kind}|${item.spec}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique;
}

const RESOLVE_SUFFIXES = ['', '.ts', '.tsx', '.cts', '.mts', '.mjs', '.cjs', '.js', '.jsx',
  '/index.ts', '/index.tsx', '/index.mjs', '/index.js'];
const ASSET_EXT = new Set(['.css', '.scss', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.json',
  '.txt', '.md', '.woff', '.woff2', '.ttf', '.mp4', '.html']);

/**
 * 把说明符解析成仓库内真实文件。
 * 返回 `{ target, kind }`：kind='module' 进入模块图，kind='asset' 是合法资源引用。
 * 解析不到返回 null（第三方包 / 未落地模块）。
 */
export function resolveSpecifier(fromRelPath, spec, fileSet, repoRoot = REPO_ROOT) {
  let normalized = spec;
  if (!normalized.startsWith('.')) {
    const alias = PATH_ALIASES.find((item) => normalized.startsWith(item.prefix));
    if (!alias) return null; // 第三方包
    normalized = `/${alias.target}${normalized.slice(alias.prefix.length)}`;
  }
  const baseDir = path.posix.dirname(fromRelPath);
  const joined = normalized.startsWith('/')
    ? path.posix.normalize(normalized.slice(1))
    : path.posix.normalize(path.posix.join(baseDir, normalized));

  const candidates = RESOLVE_SUFFIXES.map((suffix) => joined + suffix);
  const jsLike = /\.(js|mjs|cjs)$/.exec(joined);
  if (jsLike) {
    const stem = joined.slice(0, -jsLike[0].length);
    for (const suffix of ['.ts', '.tsx', '.mts', '.cts']) candidates.push(stem + suffix);
  }
  for (const candidate of candidates) {
    if (fileSet.has(candidate)) return { target: candidate, kind: 'module' };
  }
  if (ASSET_EXT.has(path.posix.extname(joined))) {
    const abs = path.join(repoRoot, joined);
    try {
      if (fs.statSync(abs).isFile()) return { target: joined, kind: 'asset' };
    } catch {
      return null;
    }
  }
  return null;
}

/** Tarjan 强连通分量。adjacency: Map<string, Set<string>>。 */
export function findCycles(nodes, adjacency) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const components = [];
  let counter = 0;

  const strongConnect = (v) => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adjacency.get(v) ?? []) {
      if (!index.has(w)) {
        strongConnect(w);
        low.set(v, Math.min(low.get(v), low.get(w)));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v), index.get(w)));
      }
    }
    if (low.get(v) === index.get(v)) {
      const component = [];
      let w;
      do {
        w = stack.pop();
        onStack.delete(w);
        component.push(w);
      } while (w !== v);
      component.sort();
      const selfLoop = component.length === 1 && (adjacency.get(component[0]) ?? new Set()).has(component[0]);
      if (component.length > 1 || selfLoop) components.push(component);
    }
  };

  for (const node of nodes) if (!index.has(node)) strongConnect(node);
  components.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return components;
}

function countLines(source) {
  if (source.length === 0) return 0;
  const lines = source.split('\n');
  return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
}

/* ==========================================================================
 * 入口点
 * ========================================================================== */

function readPackageScripts(repoRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')).scripts ?? {};
  } catch {
    return {};
  }
}

/**
 * 入口点：产品构建入口 / 独立构建入口 / 测试入口 / 工具入口。
 * 全部来自真实配置（index.html、package.json、tsconfig.core.json），不靠猜测。
 */
export function detectEntries(repoRoot, fileSet) {
  const scripts = readPackageScripts(repoRoot);
  const build = new Map();
  const add = (file, via) => {
    if (fileSet.has(file)) build.set(file, via);
  };

  // 渲染进程：index.html 的 <script type="module" src="...">
  try {
    const html = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');
    for (const match of html.matchAll(/<script[^>]+src="([^"]+)"/g)) {
      const src = match[1].replace(/^\//, '');
      add(src, 'index.html');
    }
  } catch {
    /* 无 index.html */
  }

  // Electron 主进程与预加载：package.json main / desktopMain + preload.cts
  const mainField = (() => {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
      return pkg.main ?? null;
    } catch {
      return null;
    }
  })();
  if (mainField) {
    // desktop/dist/main.js → desktop/main.ts
    const stem = mainField.replace(/^desktop\/dist\//, 'desktop/').replace(/\.js$/, '');
    add(`${stem}.ts`, 'package.json#main');
  }
  add('desktop/preload.cts', 'Electron preload（sandbox 要求 CJS）');

  // Core 子进程入口：build:core 的 --entry core/desktopCoreEntry.js
  const coreEntryMatch = /--entry\s+(\S+)/.exec(scripts['build:core'] ?? '');
  if (coreEntryMatch) {
    const rel = coreEntryMatch[1].replace(/\.js$/, '.ts');
    add(rel.startsWith('src/') ? rel : `src/${rel}`, 'package.json#build:core --entry');
  }

  // 独立构建入口：standalone（浏览器本地存储版）
  const standaloneEntry = 'src/client/standalone/index.ts';
  add(standaloneEntry, 'standalone 构建入口（vite --mode standalone）');
  const standaloneIndex = 'src/client/standalone/index.tsx';
  add(standaloneIndex, 'standalone 构建入口（vite --mode standalone）');

  // 工具入口：npm scripts 里被 node/tsx 直接执行的 .mjs/.ts
  const tool = new Map();
  for (const [name, command] of Object.entries(scripts)) {
    for (const match of String(command).matchAll(/(?:^|\s)((?:scripts|desktop)\/[\w./-]+\.(?:mjs|ts|js))/g)) {
      const file = match[1];
      if (fileSet.has(file)) tool.set(file, `npm run ${name}`);
    }
  }

  return {
    build: [...build.entries()].map(([file, via]) => ({ file, via })).sort((a, b) => (a.file < b.file ? -1 : 1)),
    tool: [...tool.entries()].map(([file, via]) => ({ file, via })).sort((a, b) => (a.file < b.file ? -1 : 1)),
  };
}

/** BFS：从入口沿**运行时边**（static / dynamic / require）可达的模块集合。 */
export function computeReachable(entries, adjacency) {
  const seen = new Set();
  const queue = [...entries];
  while (queue.length > 0) {
    const node = queue.shift();
    if (seen.has(node)) continue;
    seen.add(node);
    for (const next of adjacency.get(node) ?? []) {
      if (!seen.has(next)) queue.push(next);
    }
  }
  return seen;
}

/* ==========================================================================
 * 主流程
 * ========================================================================== */

export function buildArchGraph(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const files = listSourceFiles(repoRoot);
  const fileSet = new Set(files);

  const modules = new Map();
  const allEdges = [];       // 全部边（含 type-only）
  const runtimeEdges = [];   // 运行时边（static / dynamic / require）
  const aiSdkImports = [];

  for (const rel of files) {
    let source = '';
    try {
      source = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    } catch {
      source = '';
    }
    const deps = extractDependencies(source, rel);
    const imports = [];
    const runtimeImports = [];
    const assets = [];
    const unresolved = [];
    const kindCounts = { static: 0, dynamic: 0, require: 0, 'type-only': 0 };

    for (const dep of deps) {
      const resolved = resolveSpecifier(rel, dep.spec, fileSet, repoRoot);
      if (resolved === null) {
        if (dep.spec.startsWith('.') || dep.spec.startsWith('@/')) unresolved.push(dep.spec);
        if (dep.spec === 'ai' || dep.spec.startsWith('@ai-sdk/')) {
          aiSdkImports.push({ path: rel, spec: dep.spec, kind: dep.kind, line: dep.line });
        }
        continue;
      }
      if (resolved.kind === 'asset') {
        if (!assets.includes(resolved.target)) assets.push(resolved.target);
        continue;
      }
      kindCounts[dep.kind] += 1;
      if (!imports.includes(resolved.target)) imports.push(resolved.target);
      const edge = { from: rel, to: resolved.target, kind: dep.kind };
      allEdges.push(edge);
      if (dep.kind !== 'type-only') {
        if (!runtimeImports.includes(resolved.target)) runtimeImports.push(resolved.target);
        runtimeEdges.push(edge);
      }
    }

    modules.set(rel, {
      loc: countLines(source),
      layer: layerOf(rel),
      domain: domainOf(rel),
      imports: imports.sort(),
      runtimeImports: runtimeImports.sort(),
      assets: assets.sort(),
      unresolved: unresolved.sort(),
      kinds: kindCounts,
    });
  }

  const nodes = [...modules.keys()].sort();
  const adjacency = new Map(nodes.map((node) => [node, new Set(modules.get(node).imports)]));
  const runtimeAdjacency = new Map(nodes.map((node) => [node, new Set(modules.get(node).runtimeImports)]));
  const reverse = new Map(nodes.map((node) => [node, new Set()]));
  for (const [from, targets] of adjacency) for (const to of targets) reverse.get(to)?.add(from);

  const edgeList = allEdges
    .map((edge) => ({ ...edge, fromLayer: modules.get(edge.from).layer, toLayer: modules.get(edge.to).layer }))
    .sort((a, b) => (a.from === b.from
      ? (a.to === b.to ? (a.kind < b.kind ? -1 : 1) : (a.to < b.to ? -1 : 1))
      : (a.from < b.from ? -1 : 1)));

  // 分层矩阵按**唯一模块对**计数（同一对模块可能既有静态边又有动态边，不应重复计 2 次）
  const layerMatrix = {};
  const uniquePairs = new Set();
  for (const edge of edgeList) {
    const pair = `${edge.from} -> ${edge.to}`;
    if (uniquePairs.has(pair)) continue;
    uniquePairs.add(pair);
    const key = `${edge.fromLayer}->${edge.toLayer}`;
    layerMatrix[key] = (layerMatrix[key] ?? 0) + 1;
  }

  const violations = edgeList
    .filter((edge) => {
      const allowed = allowedTargets(edge.fromLayer);
      if (allowed.includes('*') || allowed.includes(edge.toLayer)) return false;
      return !isExceptedEdge(edge.from, edge.to);
    })
    .map((edge) => `${edge.from} -> ${edge.to} (${edge.fromLayer}->${edge.toLayer})`)
    .sort();

  // 领域级矩阵（只统计 server 与 client 内部，层内耦合才是真正的风险面）
  const domainMatrix = { server: {}, client: {} };
  const domainEdges = { server: [], client: [] };
  for (const edge of edgeList) {
    const scope = edge.fromLayer === 'server' ? 'server' : edge.fromLayer === 'client' ? 'client' : null;
    if (scope === null || edge.fromLayer !== edge.toLayer) continue;
    const fromDomain = modules.get(edge.from).domain;
    const toDomain = modules.get(edge.to).domain;
    if (fromDomain === toDomain) continue;
    const key = `${fromDomain}->${toDomain}`;
    domainMatrix[scope][key] = (domainMatrix[scope][key] ?? 0) + 1;
    domainEdges[scope].push(`${edge.from} -> ${edge.to}`);
  }
  for (const scope of ['server', 'client']) domainEdges[scope].sort();

  const domainViolations = [];
  for (const edge of edgeList) {
    for (const rule of DOMAIN_RULES) {
      if (!rule.scope.test(edge.from)) continue;
      const fromDomain = modules.get(edge.from).domain;
      const toDomain = modules.get(edge.to).domain;
      if (!rule.fromDomain.includes(fromDomain)) continue;
      if (!rule.forbiddenTargetDomain.includes(toDomain)) continue;
      domainViolations.push(`${rule.id} ${edge.from} -> ${edge.to} (${fromDomain}->${toDomain})`);
    }
  }

  const layerLoc = {};
  const layerFiles = {};
  for (const meta of modules.values()) {
    layerLoc[meta.layer] = (layerLoc[meta.layer] ?? 0) + meta.loc;
    layerFiles[meta.layer] = (layerFiles[meta.layer] ?? 0) + 1;
  }

  const godFiles = nodes
    .map((rel) => ({ path: rel, loc: modules.get(rel).loc, layer: modules.get(rel).layer, domain: modules.get(rel).domain }))
    .filter((row) => row.loc >= 1000)
    .sort((a, b) => b.loc - a.loc || (a.path < b.path ? -1 : 1));

  const fanIn = nodes
    .map((rel) => ({ path: rel, count: reverse.get(rel).size, layer: modules.get(rel).layer }))
    .sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : 1)).slice(0, 25);
  const fanOut = nodes
    .map((rel) => ({ path: rel, count: adjacency.get(rel).size, layer: modules.get(rel).layer }))
    .sort((a, b) => b.count - a.count || (a.path < b.path ? -1 : 1)).slice(0, 25);

  const cycles = findCycles(nodes, adjacency).map((component) => component.join(' , '));
  const runtimeCycles = findCycles(nodes, runtimeAdjacency).map((component) => component.join(' , '));

  const entries = detectEntries(repoRoot, fileSet);
  const reachableBuild = computeReachable(entries.build.map((entry) => entry.file), runtimeAdjacency);
  const reachableTools = computeReachable(entries.tool.map((entry) => entry.file), runtimeAdjacency);
  /**
   * 「孤立模块」只统计**产品代码**。
   * scripts/** 里的 e2e / 运维脚本由 .ps1、CI、以及人工命令直接执行，
   * 不在 package.json 的 scripts 里，静态分析看不到调用方；把它们算成「死代码」是假阳性。
   */
  const PRODUCT_LAYERS = new Set(['client', 'server', 'db', 'core', 'desktop', 'integration']);
  const orphans = nodes.filter((node) => !reachableBuild.has(node) && !reachableTools.has(node)
    && PRODUCT_LAYERS.has(modules.get(node).layer)
    // 环境声明文件（*.d.ts）是编译期环境描述，本来就不会被 import，不算孤立模块
    && !node.endsWith('.d.ts'));
  const unreachableToolScripts = nodes.filter((node) => modules.get(node).layer === 'tool'
    && !reachableBuild.has(node) && !reachableTools.has(node));
  // 「看起来是入口但没人声明」的文件：独立构建入口漏登记的直接信号
  const candidateEntries = orphans.filter((node) => /(^|\/)(main|index|entry)\.[cm]?[jt]sx?$/.test(node));

  const kindTotals = { static: 0, dynamic: 0, require: 0, 'type-only': 0 };
  for (const meta of modules.values()) {
    for (const kind of Object.keys(kindTotals)) kindTotals[kind] += meta.kinds[kind];
  }
  // 口径统一：以下三项都按「唯一模块对」计数，避免「同一对模块既有静态边又有类型边」被重复计入
  const runtimeEdgePairs = new Set(runtimeEdges.map((edge) => `${edge.from} -> ${edge.to}`)).size;
  const typeOnlyEdgePairs = new Set(
    edgeList.filter((edge) => edge.kind === 'type-only').map((edge) => `${edge.from} -> ${edge.to}`),
  ).size;

  return {
    schemaVersion: 2,
    generatedBy: 'scripts/arch/lib/archGraph.mjs',
    analyzer: 'typescript AST (ts.createSourceFile + node walk)',
    totals: {
      modules: nodes.length,
      edges: edgeList.length,
      uniqueEdgePairs: uniquePairs.size,
      runtimeEdgePairs,
      typeOnlyEdgePairs,
      /** 同时存在运行时边与类型边的模块对数量（同一对模块被两种方式引用） */
      mixedPairs: runtimeEdgePairs + typeOnlyEdgePairs - uniquePairs.size,
      edgeKinds: kindTotals,
      layers: Object.keys(layerLoc).length,
      violations: violations.length,
      domainViolations: domainViolations.length,
      cycles: cycles.length,
      runtimeCycles: runtimeCycles.length,
      loc: nodes.reduce((sum, rel) => sum + modules.get(rel).loc, 0),
    },
    layers: { loc: layerLoc, files: layerFiles },
    layerMatrix,
    violations,
    domainMatrix,
    domainViolations: [...new Set(domainViolations)].sort(),
    cycles,
    runtimeCycles,
    godFiles,
    fanIn,
    fanOut,
    entries,
    reachability: {
      buildEntryCount: entries.build.length,
      toolEntryCount: entries.tool.length,
      reachableFromBuildEntries: [...reachableBuild].sort().length,
      reachableFromToolEntries: [...reachableTools].sort().length,
      /** 既不在产品构建入口、也不在工具入口可达集合内 —— 真正的孤立模块候选 */
      orphanModules: orphans,
      /** scripts/** 里未被 npm scripts 直接引用的脚本（由 .ps1 / CI / 人工调用，仅供统计） */
      unreachableToolScripts,
      /** 命名为 main/index/entry 却无人声明 —— 独立构建入口漏登记 */
      candidateEntries,
    },
    aiSdkImports: aiSdkImports.sort((a, b) => (a.path < b.path ? -1 : 1)),
    unresolvedRelative: nodes
      .map((rel) => ({ path: rel, specifiers: modules.get(rel).unresolved }))
      .filter((row) => row.specifiers.length > 0),
    assetImports: nodes
      .map((rel) => ({ path: rel, assets: modules.get(rel).assets }))
      .filter((row) => row.assets.length > 0),
    layerEdgeExceptions: LAYER_EDGE_EXCEPTIONS,
    aiSdkAllowlist: AI_SDK_ALLOWLIST,
    artifacts: listArtifacts(repoRoot),
    modules: Object.fromEntries(nodes.map((rel) => [rel, {
      loc: modules.get(rel).loc,
      layer: modules.get(rel).layer,
      domain: modules.get(rel).domain,
      imports: modules.get(rel).imports,
      runtimeImports: modules.get(rel).runtimeImports,
      assets: modules.get(rel).assets,
      kinds: modules.get(rel).kinds,
    }])),
    edges: edgeList.map((edge) => `${edge.from} -> ${edge.to}`),
    edgeDetails: edgeList.map((edge) => `${edge.from} -> ${edge.to} [${edge.kind}]`),
    runtimeEdges: [...new Set(runtimeEdges.map((edge) => `${edge.from} -> ${edge.to}`))].sort(),
    domainEdges,
  };
}

/** 棘轮比对用的稳定摘要（不含随改动增长的大字段）。 */
export function summarizeForRatchet(graph) {
  return {
    schemaVersion: graph.schemaVersion,
    totals: graph.totals,
    layerMatrix: graph.layerMatrix,
    violations: graph.violations,
    domainViolations: graph.domainViolations,
    cycles: graph.cycles,
    runtimeCycles: graph.runtimeCycles,
    domainEdges: graph.domainEdges,
    aiSdkImports: graph.aiSdkImports.map((row) => `${row.path} ${row.spec}`),
    godFiles: graph.godFiles.map((row) => `${row.path}\t${row.loc}`),
    entries: graph.entries,
    orphanModules: graph.reachability.orphanModules,
    candidateEntries: graph.reachability.candidateEntries,
  };
}
