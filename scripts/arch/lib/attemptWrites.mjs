/**
 * attempts.state 是封闭写面。只允许受检的三个 Drizzle 写入表达式，其他代码
 * 可以更新明确列出的非状态字段。无法解析的表名、赋值列或 prepare 参数一律拒绝。
 */
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { listSourceFiles, REPO_ROOT } from './archGraph.mjs';

const gateway = 'src/db/attemptWrites.ts';
const unknown = '«dynamic»';

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)
    || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
  return node;
}

function member(node) {
  if (!node) return '';
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return ts.isIdentifier(node) ? node.text : '';
}

// WHERE 可能在 SET 右侧的子查询内部，只有顶层子句才能终止赋值列表。
function updateAssignments(tail) {
  let depth = 0;
  for (const token of tail.matchAll(/[();]|\b(?:where|returning|order by|limit)\b/g)) {
    if (token[0] === '(') depth++;
    else if (token[0] === ')') depth--;
    else if (!depth) return tail.slice(0, token.index);
  }
  return tail;
}

// 保留被引号包围的表名和列名，区分注释、字符串里的 WHERE 和真正的子句边界。
function sqlViolation(raw, bound = false) {
  const sql = raw.replace(/\/\*[\s\S]*?\*\/|--[^\n]*|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]/g,
    (token) => {
      if (token.startsWith('/') || token.startsWith('--')) return ' ';
      const value = token.slice(1, -1);
      if (value.includes(unknown)) return ' ' + unknown + ' ';
      return /^(?:state|attempts)$/i.test(value) ? ' ' + value + ' ' : ' literal ';
    // 命名绑定参数不是子句或列。比如 SET step=@where, state=@next。
    }).replace(/[:@$]\w+/g, '?').replace(/\s+/g, ' ').toLowerCase().trim();
  if (!bound && /(?:^|;)\s*(?:\w*|with\b[^;]*|(?:insert|update) or\s*)«dynamic»/.test(sql)) return 'SQL 源不可静态解析';
  const dml = /\b(insert(?: or \w+)? into|replace into|update(?: or \w+)?)\s+(?:\w+\s*\.\s*)?([^\s(;,]+)/g;
  for (const match of sql.matchAll(dml)) {
    const [head, operation, table] = match;
    if (table.includes(unknown)) return '动态写表无法排除 attempts';
    if (table !== 'attempts') continue;
    if (!operation.startsWith('update')) return '新增或覆盖实践必须经过写入边界';
    const assignments = updateAssignments(sql.slice(match.index + head.length));
    if (assignments.includes(unknown) || /\bstate\b/.test(assignments)) return '原生 SQL 改写 attempts.state';
  }
}

function readOnlyWrapper(expr) {
  const fn = ts.findAncestor(expr, ts.isFunctionDeclaration);
  if (fn?.name?.text !== 'prepareRead' || fn.body.statements.length !== 3) return false;
  const [decl, guard, ret] = fn.body.statements;
  return ts.isVariableStatement(decl) && decl.declarationList.declarations[0]?.initializer === expr.parent
    && decl.declarationList.declarations[0].name.getText() === 'statement'
    && ts.isIfStatement(guard) && guard.expression.getText() === '!statement.readonly'
    && ts.isThrowStatement(guard.thenStatement) && !guard.elseStatement
    && ts.isReturnStatement(ret) && ret.expression?.getText() === 'statement';
}

function analyze(file, source, checker, issues) {
  const fail = (node, reason) => {
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
    issues.push({ file, line, reason });
  };
  const declaration = (expr) => checker.getSymbolAtLocation(expr)?.declarations?.[0];
  function resolve(expr, depth = 0) {
    const node = unwrap(expr);
    if (!node || depth > 12 || !ts.isIdentifier(node)) return node;
    const decl = declaration(node);
    if (!decl || !ts.isVariableDeclaration(decl) || !(decl.parent.flags & ts.NodeFlags.Const)) return node;
    return resolve(decl.initializer, depth + 1);
  }

  function sqlText(expr, depth = 0) {
    const node = resolve(expr);
    if (!node || depth > 12) return unknown;
    if (ts.isStringLiteralLike(node)) return node.text;
    const value = (part) => sqlText(part, depth + 1);
    if (ts.isTemplateExpression(node)) {
      return node.head.text + node.templateSpans.map((s) => value(s.expression) + s.literal.text).join('');
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return value(node.left) + value(node.right);
    }
    if (ts.isConditionalExpression(node)) {
      // 模板内的条件字段是一个动态值，不能把分支分隔符误当成一条新语句。
      if (depth) return unknown;
      return value(node.whenTrue) + ';' + value(node.whenFalse);
    }
    if (ts.isTaggedTemplateExpression(node)) return value(node.template);
    return unknown;
  }

  function checkSql(expr, bound = false) {
    // 迁移执行器只执行单独受 SI-01、资源指纹及迁移测试保护的 .sql。
    if (file === 'src/db/db.ts' && expr.getText(source) === 'stmt'
        && ts.findAncestor(expr, (p) => ts.isFunctionDeclaration(p) && p.name?.text === 'runMigrations')) return;
    if (file === 'src/db/db.ts' && readOnlyWrapper(expr)) return;
    const raw = sqlText(expr);
    if (raw === unknown && ts.isCallExpression(expr.parent)) {
      const connection = resolve(expr.parent.expression.expression);
      if (connection && ts.isNewExpression(connection) && member(connection.expression) === 'Database') {
        const options = connection.arguments?.[1];
        const last = options && ts.isObjectLiteralExpression(options) && options.properties.at(-1);
        if (last && ts.isPropertyAssignment(last) && last.name.getText() === 'readonly'
            && last.initializer.kind === ts.SyntaxKind.TrueKeyword) return;
      }
    }
    // 仅放行两个严格受限的模板，不能为整个文件或整个函数开例外。
    const text = expr.getText(source).replace(/\s+/g, ' ');
    if (file === 'src/server/syncEngineService.ts' && text ===
        "`INSERT INTO ${nonAttemptTable(spec.table)} (${cols.join(', ')}) VALUES (${placeholders}) ON CONFLICT(${spec.pk}) DO UPDATE SET ${updateAssignments}`") return;
    if (file === 'src/server/sync/apply/pendingRefs.ts' && text ===
        '`UPDATE ${entityTable} SET ${referenceColumn(row.column_name)} = ? WHERE ${pk} = ? AND ${referenceColumn(row.column_name)} IS NULL`') return;
    const reason = sqlViolation(raw, bound);
    if (reason) fail(expr, reason);
  }

  function tableName(expr) {
    const node = resolve(expr);
    if (!node) return unknown;
    if (ts.isIdentifier(node)) {
      const decl = declaration(node);
      if (decl && ts.isImportSpecifier(decl)) {
        const spec = ts.findAncestor(decl, ts.isImportDeclaration);
        if (/\/schema(?:\.[jt]s)?$/.test(spec?.moduleSpecifier.text)) return (decl.propertyName ?? decl.name).text;
      }
      if (node.text === 'attempts') return 'attempts';
    }
    return member(node) === 'attempts' ? 'attempts' : unknown;
  }

  function checkDrizzle(call, op) {
    const name = tableName(call.arguments[0]);
    if (name !== 'attempts' && name !== unknown) return;
    const next = call.parent.parent;
    const method = op === 'update' ? 'set' : 'values';
    if (!ts.isCallExpression(next) || member(next.expression) !== method) {
      return fail(call, '无法证明 Drizzle 写入列');
    }
    const obj = file === gateway ? resolve(next.arguments[0]) : unwrap(next.arguments[0]);
    if (!obj || !ts.isObjectLiteralExpression(obj)) return fail(call, '无法证明 Drizzle 写入列');
    const props = obj.properties;
    const dynamic = props.some((p) => !p.name || ts.isComputedPropertyName(p.name));
    const state = props.find((p) => p.name?.text?.toLowerCase() === 'state');
    if (op === 'update' && !dynamic && !state) return;
    // 最后一列必须是状态机返回值，防止后面的 spread 将其覆盖。
    const last = props.at(-1);
    if (file === gateway && last && ts.isPropertyAssignment(last) && last.name.getText(source) === 'state') {
      const fn = ts.findAncestor(call, ts.isFunctionDeclaration)?.name?.text;
      const check = last.initializer.getText(source);
      if (op === 'update' && fn === 'updateAttempt' && check === "checkedAttemptState(id, state, 'edit')") return;
      if (op === 'insert' && fn === 'insertAttempt' && check === 'initialAttemptState(input.state)'
          && !ts.findAncestor(next, (p) => ts.isCallExpression(p) && member(p.expression) === 'onConflictDoUpdate')) return;
      if (op === 'insert' && fn === 'upsertSyncedAttempt'
          && check === "checkedAttemptState(id, data.state, 'replicate', data.capture_id)"
          && next.parent.parent.getText(source).replace(/\s/g, '') ===
            'db.insert(attempts).values(row).onConflictDoUpdate({target:attempts.id,set:row})') return;
    }
    fail(call, 'Drizzle 实践写入必须绑定状态机的返回值');
  }

  function accessName(node) {
    return node && ts.isElementAccessExpression(node) ? sqlText(node.argumentExpression) : member(node);
  }

  function originalName(node) {
    const expr = resolve(node);
    const decl = expr && ts.isIdentifier(expr) && declaration(expr);
    if (decl && (ts.isBindingElement(decl) || ts.isImportSpecifier(decl))) return (decl.propertyName ?? decl.name).text;
    return accessName(expr);
  }

  function isDbReceiver(owner) {
    const resolved = resolve(owner);
    if (resolved && ts.isCallExpression(resolved)) {
      const callee = originalName(resolved.expression);
      if (/^(drizzle|openTenant|openDatabase|currentTenant|requireControl|tenantDrizzle)$/i.test(callee)) return true;
    }
    if (resolved && ts.isNewExpression(resolved) && member(resolved.expression) === 'Database') return true;
    return /^(db|tx|trx|database|sqlite|defaultTenant|control|controlDb|this\.db)$/i.test(owner?.getText(source) ?? '')
      || /^(db|tx|trx|database|sqlite|defaultTenant|control|controlDb)$/i.test(originalName(owner));
  }

  function ownerOf(expr) {
    if (!expr) return undefined;
    if (expr.expression) return expr.expression;
    const resolved = resolve(expr);
    if (resolved && ts.isIdentifier(resolved)) {
      const decl = declaration(resolved);
      if (decl && ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
        return decl.parent.parent.initializer;
      }
    }
    return undefined;
  }

  function isKnownNonDbReceiver(owner, methodName) {
    const resolved = resolve(owner);
    if (!resolved) return false;
    if (resolved.kind === ts.SyntaxKind.RegularExpressionLiteral) return true;
    if (ts.isNewExpression(resolved) && member(resolved.expression) === 'RegExp') return true;
    if (ts.isCallExpression(resolved)) {
      const callee = originalName(resolved.expression);
      if (/^(createHash|createHmac|createCipheriv|createDecipheriv|createSign|createVerify)$/.test(callee)) return true;
    }
    if (ts.isObjectLiteralExpression(resolved) && methodName) {
      const prop = resolved.properties.find((p) => (
        (ts.isMethodDeclaration(p) || ts.isPropertyAssignment(p))
        && p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))
        && p.name.text === methodName
      ));
      if (prop && (ts.isMethodDeclaration(prop)
        || (ts.isPropertyAssignment(prop)
          && (ts.isArrowFunction(prop.initializer) || ts.isFunctionExpression(prop.initializer))))) {
        return true;
      }
    }
    return false;
  }

  // 允许 SQL 通过变量传递，但把执行方法本身装入对象、解构或预绑定后，无法再穷举调用点。
  function checkEscapedMethod(node) {
    let name, owner;
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      if (ts.isCallExpression(node.parent) && node.parent.expression === node) return;
      name = accessName(node);
      owner = node.expression;
    } else if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      name = (node.propertyName ?? node.name).text;
      owner = node.parent.parent.initializer;
    } else return;
    if (isKnownNonDbReceiver(owner, name)) return;
    if (['prepare', 'exec', 'insert', 'update'].includes(name)
        || (['run', 'get', 'all', 'execute'].includes(name) && isDbReceiver(owner))
        || (name === 'raw' && originalName(owner) === 'sql')) {
      fail(node, '数据库执行方法必须在原接收者上直接调用');
    }
  }

  function checkLocalWrite(node) {
    const fn = ts.findAncestor(node, ts.isFunctionDeclaration)?.name?.text;
    const localStore = file === 'src/client/standalone/store.ts';
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && accessName(node.left) === 'state' && !ts.isIdentifier(node.left)) {
      if (localStore && fn === 'changeLocalAttemptState' && node.getText() === 'row.state = state') return;
      fail(node, '独立版状态变化必须经过 changeLocalAttemptState');
    }
    if (ts.isCallExpression(node) && ['push', 'unshift', 'splice'].includes(accessName(node.expression))
        && accessName(resolve(node.expression.expression)) === 'attempts') {
      if (localStore && fn === 'addLocalAttempt' && node.getText() === 'db.attempts.push({ ...row, state: initialAttemptState(row.state) })') return;
      fail(node, '独立版新建实践必须经过 addLocalAttempt');
    }
  }

  function visit(node) {
    if (/^src\/client\/(?:standalone|competition)\//.test(file)) checkLocalWrite(node);
    checkEscapedMethod(node);
    if (ts.isCallExpression(node) && node.arguments.length) {
      let target = resolve(node.expression) ?? node.expression;
      if (ts.isCallExpression(target) && accessName(target.expression) === 'bind') target = target.expression.expression ?? target;
      if (['apply', 'call'].includes(accessName(target)) && ['prepare', 'exec', 'update', 'insert'].includes(originalName(target.expression))) {
        const innerTarget = resolve(target.expression) ?? target.expression;
        const innerOwner = innerTarget?.expression;
        if (!isKnownNonDbReceiver(innerOwner, originalName(target.expression))) {
          fail(node, '禁止通过 apply/call 间接执行数据库语句');
        }
      }
      const name = accessName(target);
      const owner = ownerOf(target);
      const original = originalName(target);
      const recv = resolve(owner);
      const isDb = isDbReceiver(owner);
      const isNonDb = isKnownNonDbReceiver(owner, original || name);
      if (isNonDb) {
        // 明确为 RegExp / crypto Hash / 自定义非数据库字面量方法，跳过避免误报。
      } else if (name === 'prepare' || original === 'prepare'
          || ((name === 'exec' || original === 'exec') && recv?.kind !== ts.SyntaxKind.RegularExpressionLiteral
            && !(member(recv) === 'regex' && sqlText(node.arguments[0]) === unknown))
          || (original === 'raw' && originalName(owner) === 'sql')
          || (['run', 'all', 'get', 'execute'].includes(original) && isDb)) {
        checkSql(node.arguments[0]);
      } else if (original === 'insert' || (original === 'update' && (accessName(node.parent) === 'set' ||
          isDb || tableName(node.arguments[0]) === 'attempts'))) {
        checkDrizzle(node, original);
      }
    } else if (ts.isTaggedTemplateExpression(node) && originalName(node.tag) === 'sql') {
      checkSql(node.template, true);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

export function scanAttemptWrites(files) {
  const inputs = files ? new Map(files) : new Map(listSourceFiles().filter((file) => !file.startsWith('tests/'))
    .map((file) => [file, fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')]));
  const issues = [];
  if (!files) {
    for (const name of fs.readdirSync(path.join(REPO_ROOT, 'drizzle/migrations'))) {
      if (name.endsWith('.sql')) inputs.set('drizzle/migrations/' + name,
        fs.readFileSync(path.join(REPO_ROOT, 'drizzle/migrations', name), 'utf8'));
    }
  }
  for (const [file, content] of inputs) {
    if (!file.endsWith('.sql')) continue;
    const reason = sqlViolation(content);
    if (reason) issues.push({ file, line: 1, reason });
    inputs.delete(file);
  }
  // 仓库是 ESM，即便某页没有 import 也有自己的词法作用域。同名全局函数不能遮蔽另一页的别名。
  const options = { noResolve: true, noLib: true, types: [], allowJs: true, target: ts.ScriptTarget.Latest,
    moduleDetection: ts.ModuleDetectionKind.Force };
  const host = ts.createCompilerHost(options, true);
  host.fileExists = (file) => inputs.has(file);
  host.readFile = (file) => inputs.get(file);
  const program = ts.createProgram([...inputs.keys()], options, host);
  const checker = program.getTypeChecker();
  if (program.getSourceFiles().length !== inputs.size) throw Error('attempt guard did not parse every production module');
  for (const source of program.getSourceFiles()) analyze(source.fileName, source, checker, issues);
  return issues;
}
