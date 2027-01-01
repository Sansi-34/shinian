import test from 'node:test';
import assert from 'node:assert/strict';
import { scanAttemptWrites } from '../../scripts/arch/lib/attemptWrites.mjs';

test('静态守卫拒绝任何绕过状态机的原生 SQL 与 Drizzle，包含常量、别名、跨行和动态拼接', () => {
  const snippets = [
    "sqlite.prepare('UPDATE attempts SET state = ? WHERE id = ?')",
    "const text = 'UPDATE attempts SET state = ?'; const stmt = text; sqlite.prepare(stmt)",
    "const target = 'attempts', field = 'state'; sqlite.prepare(`UPDATE ${target} SET ${field}=?`)",
    "sqlite.exec('UPDATE main.[attempts] /*a*/ SET [state]=1')",
    "sqlite.prepare('update or abort attempts as a set (step, state)=(?,?)')",
    "sqlite.prepare('UP' + 'DATE attempts SET ' + 'st' + 'ate = ?')",
    "sqlite.prepare('INSERT OR IGNORE INTO attempts(id,step) VALUES(?,?)')",
    "sqlite.prepare('REPLACE INTO attempts(id, state) VALUES (?, ?)')",
    "const cols = unknown(); sqlite.prepare(`UPDATE attempts SET ${cols} WHERE id=?`)",
    "db.insert(attempts).values(row)",
    "const a = attempts; db.update(a).set({state: 'done'})",
    "import { attempts as tasks } from '../db/schema'; db.update(tasks).set(changes)",
    "db.update(schema.attempts).set({...input})",
    "db.update(attempts).set({['st' + 'ate']: value})",
    "db.update(attempts).set({[field]: value})",
    "db.run(sql`UPDATE attempts SET state = 'done'`)",
    "function write(sql) { sqlite.prepare(sql) }",
    "function write(table) { sqlite.prepare(`UPDATE ${table} SET state = ?`) }",
    "if (false) checkAttemptTransition(a,b); sqlite.prepare('UPDATE attempts SET state=?')",
    "const cx=sqlite; cx.exec('UPDATE attempts SET state=?')",
    "sqlite.prepare('UPDATE\"attempts\"SET\"state\"=?')",
    "sqlite.prepare(\"UPDATE attempts SET step = 'where', state = ?\")",
    "sqlite.prepare(\"UPDATE attempts SET step = '--', state = ?\")",
    "const run = sqlite.prepare.bind(sqlite); run('UPDATE attempts SET state=?')",
    "const { prepare: run } = sqlite; run('UPDATE attempts SET state=?')",
    "const { attempts: tasks } = schema; db.update(tasks).set({state: 'done'})",
    "const a = chooseTable(); db.update(a).set({state: 'done'})",
    "const patch = { step: 'x' }; Object.assign(patch, input); db.update(attempts).set(patch)",
    "const text = 'UPDATE attempts SET state=?'; db.run(text)",
    "sql.raw('UPDATE attempts SET state=?')",
    "sqlite.prepare('WITH t AS (SELECT 1) UPDATE attempts SET state=?')",
    "db.update(attempts).set({ STATE: 'done' })",
    "const table=flag ? attempts : captures; tx.update(table).set({state: 'done'})",
    "const prepare = sqlite['prepare']; prepare('UPDATE attempts SET state=?')",
    "const connection = db; connection.run('UPDATE attempts SET state=?')",
    "let sqlText; sqlText='UPDATE attempts SET state=?'; sqlite.prepare(sqlText)",
    "const sqlText = 'UPDATE attempts SET state=?'; sqlite.prepare.apply(sqlite, [sqlText])",
    "const p = sqlite['pre'+'pare']('UPDATE attempts SET state=?')",
    "const schema = { tasks: attempts }; db.update(schema.tasks).set({state: 'done'})",
    "const {update: write} = db; write(attempts).set({state: 'done'})",
    "const att = schema['att'+'empts']; db.update(att).set({state: 'done'})",
    "const set = (s: string) => sqlite.prepare(`WITH t AS (SELECT 1) ${s}`)",
    "sqlite.prepare(`UPDATE ${cond ? 'attempts' : 'topics'} SET state=?`)",
    "const op = 'DATE'; sqlite.prepare(`UP${op} attempts SET state=?`)",
    "db.update(attempts).set({step: 'x', \\u0073tate: 'done'})",
    "const table = pick(); sqlite.prepare(`UPDATE \"${table}\" SET state=?`)",
    "const col = pick(); sqlite.prepare(`UPDATE attempts SET [${col}]=?`)",
    "sqlite.prepare('UPDATE attempts SET step=(SELECT step FROM attempts WHERE id=?),state=?')",
    "const op = dynamic(); sqlite.prepare(`UP${op} attempts SET state=?`)",
    "const verb = pick(); sqlite.prepare(`UPDATE OR ${verb} attempts SET state=?`)",
    "const execute = sqlite.prepare; execute.call(sqlite, 'UPDATE attempts SET state=?')",
    "import { db as storage } from '../db/db'; storage.run('UPDATE attempts SET state=?')",
    "import { sql as literal } from 'drizzle-orm'; literal.raw('UPDATE attempts SET state=?')",
    "import { sql as tag } from 'drizzle-orm'; tag`UPDATE attempts SET state=?`",
    "const prepareSql = sqlite.prepare; let str = 'UPDATE attempts SET state=?'; prepareSql(str)",
    "sqlite.exec('UPDATE other SET state=0; UPDATE attempts SET state=1')",
    "sqlite.prepare('UPDATE attempts SET (result_text,state)=(?,?)')",
    "sqlite.prepare(`UPDATE attempts SET step = ? ${moreAssignments} WHERE id=?`)",
    "sqlite.prepare(`INSERT OR ${mode} INTO attempts (id,step,state) VALUES (1,2,3)`)",
    "sqlite.prepare('UPDATE attempts SET step=@where, state=@next WHERE id=@id')",
    "sqlite.prepare('UPDATE attempts SET step=:limit, state=:next WHERE id=:id')",
    "sqlite.prepare('UPDATE attempts SET step=$returning, state=$next WHERE id=$id')",
    "const prep = sqlite.prepare.bind(sqlite, 'UPDATE attempts SET state=?'); prep()",
    "const methods = { write: sqlite.prepare }; methods.write('UPDATE attempts SET state=?')",
    "const methods = { write: db.run }; methods.write('UPDATE attempts SET state=?')",
    "const {exec: execute} = sqlite; passThrough(execute, 'UPDATE attempts SET state=?')",
  ];
  const files = new Map(snippets.map((s, i) => [`src/server/probe${i}.ts`, s]));
  const reports = scanAttemptWrites(files);
  assert.deepEqual(new Set(reports.map((r: { file: string }) => r.file)), new Set(files.keys()));
  const safe = [
    "sqlite.prepare('UPDATE attempts SET plan_id=NULL, plan_revision=NULL WHERE id=?')",
    "sqlite.prepare('UPDATE experience_sources SET state=? WHERE id=?')",
    "sqlite.prepare('SELECT state FROM attempts WHERE state=?')",
    "db.update(attempts).set({step: input.step})",
    "sqlite.prepare(`UPDATE attempts SET result_text=? WHERE id IN (SELECT id FROM attempts WHERE state=?)`)",
    "sqlite.prepare('SELECT id, state FROM attempts WHERE id = ? AND state IS NOT NULL')",
    "sqlite.prepare('UPDATE attempts SET step=@where WHERE id=@id AND state=@state')",
    "import { dailyFlags } from '../db/schema'; db.update(dailyFlags).set({state: 'done'})",
    "const facts = /update attempts set state/i; facts.exec(description)",
    "const read = 'SELECT * FROM attempts'; sqlite.prepare(read)",
    "// sqlite.prepare('UPDATE attempts SET state=?')",
  ];
  assert.deepEqual(scanAttemptWrites(new Map(safe.map((s, i) => [`src/server/ok${i}.ts`, s]))), []);
});

test('静态守卫同样检查写入模块、报表、动态同步和新增迁移本身', () => {
  const probes = new Map([
    ['src/db/attemptWrites.ts', 'db.update(attempts).set({state: initialAttemptState(value)})'],
    ['src/db/db.ts', 'function prepareRead(sql) { return sqlite.prepare(sql) }'],
    ['src/server/sync/apply/pendingRefs.ts',
      'sqlite.prepare(`UPDATE ${entityTable} SET ${referenceColumn(row.column_name)} = ?, state = ?`)'],
    ['drizzle/migrations/probe.sql', 'CREATE TRIGGER bad AFTER INSERT ON captures BEGIN UPDATE attempts SET state="done"; END;'],
    ['src/client/standalone/probe.ts', 'row.state = input.state'],
    ['src/client/competition/probe.ts', 'db.attempts.push({state: input.state})'],
  ]);
  assert.deepEqual(new Set(scanAttemptWrites(probes).map((r: { file: string }) => r.file)), new Set(probes.keys()));
});

test('所有生产 SQLite attempts.state 写入都在受检写入边界内', () => {
  assert.deepEqual(scanAttemptWrites(), []);
});

test('ARCH-001H 边界回归：避免普通非数据库对象误报，同时拦截 drizzle 封装分离调用的漏报', () => {
  // 1) 普通非数据库对象（RegExp / crypto hash / 容器 insert / 普通选项解构）不应被误拦截
  const nonDbSafe = [
    "const re = new RegExp('attempts', 'i'); re.exec(userInput)",
    "import { createHash } from 'node:crypto'; const hasher = createHash('sha256'); const fn = hasher.update; fn.call(hasher, buf)",
    "const editor = { insert(pos: number, text: string) { return pos + text.length; } }; editor.insert(0, 'hello')",
    "const actions = { update(x: number) { return x + 1; }, insert(x: number) { return x; } }; const { update, insert } = actions; update(1); insert(2);",
    "const hasExec = Boolean(new RegExp('a').exec);",
    "import { execFile } from 'node:child_process'; execFile('git', ['status'])",
  ];
  assert.deepEqual(
    scanAttemptWrites(new Map(nonDbSafe.map((s, i) => [`src/server/nonDbOk${i}.ts`, s]))),
    [],
    '普通非数据库对象的 RegExp.exec / Hash.update / 普通对象 insert 与解构不应触发误报',
  );

  // 2) 通过 drizzle(...) 封装构造且变量名非 db/tx 的分离调用与 run() 必须被拦截（不得漏报）
  const drizzleBypass = [
    "import { drizzle } from 'drizzle-orm/better-sqlite3'; import { attempts } from '../db/schema'; const orm = drizzle(conn); const t = flag ? attempts : other; const q = orm.update(t); q.set({ state: 'done' });",
    "import { drizzle } from 'drizzle-orm/better-sqlite3'; const orm = drizzle(conn); orm.run('UPDATE attempts SET state=?')",
    "import { drizzle } from 'drizzle-orm/better-sqlite3'; const orm = drizzle(conn); const fn = orm.update; fn(attempts).set({ state: 'done' });",
  ];
  const bypassMap = new Map(drizzleBypass.map((s, i) => [`src/server/drizzleBypass${i}.ts`, s]));
  const bypassReports = scanAttemptWrites(bypassMap);
  assert.deepEqual(
    new Set(bypassReports.map((r: { file: string }) => r.file)),
    new Set(bypassMap.keys()),
    'drizzle(...) 封装构造的对象必须纳入数据库接收者检查，不得漏报',
  );
});
