/**
 * Core 构建只处理 tsc 产物。给相对 ESM 导入补全真实存在的 .js 后缀，
 * 将带类型声明的 JSON 数据契约内联到使用方，保留原清单的 JS 说明符检查。
 * 用 --dry-run 可只验证不写入。
 */
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import ts from 'typescript';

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

// 客户端由 Vite 处理 JSON。Core 不使用打包器，直接消化 tsc 发出的静态默认导入。
// 只处理实际的 import 声明，不能误替换注释、字符串或用户内容。源文件与产物均参与原有指纹校验。
function inlineContracts(code, file, targetDir) {
  if (!code.includes('.json')) return code;
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const root = fs.realpathSync(targetDir);
  for (const stmt of [...source.statements].reverse()) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const specifier = stmt.moduleSpecifier.text;
    if (!/^\.{1,2}\/.*\.json$/.test(specifier)) continue;
    const name = stmt.importClause?.name;
    const attr = stmt.attributes?.elements;
    if (!name || stmt.importClause.namedBindings || attr?.length !== 1 ||
        attr[0].name.text !== 'type' || attr[0].value.text !== 'json') {
      throw new Error(`JSON 契约必须显式声明默认导入及 json 类型 ${specifier}`);
    }
    const contract = fs.realpathSync(path.resolve(path.dirname(file), specifier));
    const relative = path.relative(root, contract).split(path.sep).join('/');
    if (!/^contracts\/[\w.-]+\.json$/.test(relative)) throw new Error(`不允许内联此路径 ${specifier}`);
    const data = JSON.stringify(JSON.parse(fs.readFileSync(contract, 'utf8')));
    code = code.slice(0, stmt.getStart()) + `const ${name.text} = JSON.parse(${JSON.stringify(data)});` + code.slice(stmt.end);
  }
  return code;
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
    const rewritten = original.replace(SPECIFIER_PATTERN, (match, prefix, quote, specifier) => {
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

    const next = inlineContracts(rewritten, file, targetDir);
    if (changed || next !== rewritten) {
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
