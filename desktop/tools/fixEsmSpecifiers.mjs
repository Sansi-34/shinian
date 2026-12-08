/**
 * desktop/tools/fixEsmSpecifiers.mjs
 *
 * 目的：修掉 DESKTOP-001A §10.1 记录的**打包态 Core 无法加载**阻断项。
 *
 * 问题：根 `tsconfig.json` 为 `module: ESNext` + `moduleResolution: bundler`，
 * `tsc -p tsconfig.core.json` 产出的 `dist/core` 目录内 `.js` 文件里，相对导入**不带 `.js` 后缀**
 * （全仓 `src/**` 共 280 处相对导入，其中 0 处带 `.js`）。Node 的 ESM 解析器要求完整说明符，
 * 因此 `utilityProcess.fork('<resources>/app.asar.unpacked/dist/core/desktopCoreEntry.js')`
 * 会在解析第一个相对导入时失败。
 *
 * 本脚本做的事：**只改产物，不改源码**。扫描目标目录下所有 `.js`，
 * 把「相对说明符且无扩展名」补成真实存在的 `.js` 或 `/index.js`。
 *
 * 为什么不用打包器（esbuild / rollup）：
 *   那需要新增依赖，而本轮**未获授权安装任何新依赖**。本脚本零依赖、纯 `node:fs`，
 *   符合「构建配置编写」的授权范围。
 *
 * 为什么不用「src 全量迁 NodeNext」：
 *   需要改动 280 处源码导入，影响 Web 端全部调用方，回归风险高，且 `src/**` 本轮为只读。
 *
 * 安全设计（fail closed）：
 *   - 只处理以 `./` 或 `../` 开头的说明符；
 *   - 已有扩展名（.js/.mjs/.cjs/.json）的一律跳过；
 *   - 目标既不是 `<spec>.js` 也不是 `<spec>/index.js` → **记为未解析**；
 *   - 只要存在任何未解析说明符，脚本以 **exit code 1** 结束（构建失败，不产出「看起来成功」的包）。
 *
 * 状态：**UNVERIFIED** —— 本轮禁止执行 emit 与打包构建，本脚本从未在真实产物上运行过。
 * 首次真实使用必须在获得授权的构建环境中执行 `npm run build:core` 并检查 exit code。
 *
 * 用法：
 *   node desktop/tools/fixEsmSpecifiers.mjs            # 默认处理 ./dist/core
 *   node desktop/tools/fixEsmSpecifiers.mjs --dry-run  # 只报告，不写文件
 *   node desktop/tools/fixEsmSpecifiers.mjs --dir dist/core
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const EXT_WITH_SUFFIX = /\.(?:js|mjs|cjs|json)$/;

/** 匹配 `from '...'`、`import '...'`、`import('...')`、`export ... from '...'` 里的说明符。 */
const SPECIFIER_PATTERN = /(\bfrom\s*|\bimport\s*|\bimport\(\s*)(['"])(\.{1,2}\/[^'"]*)\2/g;

function parseArgs(argv) {
  const options = { dir: 'dist/core', dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--dir') {
      const next = argv[i + 1];
      if (typeof next !== 'string' || next.length === 0) {
        throw new Error('--dir 需要一个目录参数');
      }
      options.dir = next;
      i += 1;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

function walkJsFiles(rootDir) {
  const result = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        result.push(full);
      }
    }
  }
  return result;
}

/**
 * 把单个说明符解析为真实存在的产物路径。
 * 返回 `null` 表示无法解析（调用方据此 fail closed）。
 */
function resolveSpecifier(fileDir, specifier) {
  if (EXT_WITH_SUFFIX.test(specifier)) return specifier;

  const direct = path.resolve(fileDir, `${specifier}.js`);
  if (fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return `${specifier}.js`;
  }

  const asIndex = path.resolve(fileDir, specifier, 'index.js');
  if (fs.existsSync(asIndex) && fs.statSync(asIndex).isFile()) {
    return `${specifier.replace(/\/+$/, '')}/index.js`;
  }

  return null;
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const targetDir = path.resolve(process.cwd(), options.dir);

  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    console.error(
      `[fix-esm] 目标目录不存在：${targetDir}\n` +
        '[fix-esm] 请先执行 `tsc -p tsconfig.core.json` 产出 dist/core（本脚本不会自行编译）。',
    );
    process.exit(1);
  }

  const files = walkJsFiles(targetDir);
  if (files.length === 0) {
    console.error(`[fix-esm] 目标目录内没有任何 .js 产物：${targetDir}`);
    process.exit(1);
  }

  let rewrittenFiles = 0;
  let rewrittenSpecifiers = 0;
  const unresolved = [];

  for (const file of files) {
    const original = fs.readFileSync(file, 'utf8');
    const fileDir = path.dirname(file);

    let changed = false;
    const next = original.replace(SPECIFIER_PATTERN, (match, prefix, quote, specifier) => {
      if (EXT_WITH_SUFFIX.test(specifier)) return match;
      const resolved = resolveSpecifier(fileDir, specifier);
      if (resolved === null) {
        unresolved.push({
          file: path.relative(process.cwd(), file),
          specifier,
        });
        return match;
      }
      changed = true;
      rewrittenSpecifiers += 1;
      return `${prefix}${quote}${resolved}${quote}`;
    });

    if (changed) {
      rewrittenFiles += 1;
      if (!options.dryRun) {
        fs.writeFileSync(file, next, 'utf8');
      }
    }
  }

  const mode = options.dryRun ? '（dry-run，未写文件）' : '';
  console.log(
    `[fix-esm] 扫描 ${files.length} 个 .js，改写 ${rewrittenFiles} 个文件 / ${rewrittenSpecifiers} 处说明符${mode}`,
  );

  if (unresolved.length > 0) {
    console.error(`[fix-esm] 有 ${unresolved.length} 处相对说明符无法解析到产物（fail closed）：`);
    for (const item of unresolved.slice(0, 50)) {
      console.error(`  - ${item.file} → ${item.specifier}`);
    }
    if (unresolved.length > 50) {
      console.error(`  … 其余 ${unresolved.length - 50} 处已省略`);
    }
    console.error(
      '[fix-esm] 构建失败：产物无法被 Node ESM 解析。请检查 tsc 是否完整产出，或改用打包器方案。',
    );
    process.exit(1);
  }

  console.log('[fix-esm] 全部相对说明符均已解析到真实产物。');
}

main();
