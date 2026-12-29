#!/usr/bin/env node
/**
 * SHINIAN-ARCH-001A · 数据结构基线（v2）。
 *
 * 在**系统临时目录**里新建两个合成库（控制库 + 业务库），回放全部迁移，然后冻结：
 *
 *   1. control / tenant 两侧的表、字段、索引、外键、触发器
 *   2. 已执行迁移清单（`_migrations` 的真实行，不是目录列表）
 *   3. 49 个触发器及其职责分类
 *   4. Drizzle 声明（src/db/schema.ts）与真实 SQLite 结构的差异
 *   5. 同步实体白名单（syncEngineService 的 TABLE_SPECS）及其列
 *   6. JSON / Markdown 两种导出的字段面（以及两者之间的缺口）
 *   7. 敏感数据排除规则（哪些表绝不允许出现在同步/导出里）
 *
 * 隔离纪律：合成主密钥、合成库文件、零真实用户数据；结束时删除整个临时根。
 *
 * 用法：node --import tsx scripts/arch/dbBaseline.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { REPO_ROOT } from './lib/archGraph.mjs';

export const DB_BASELINE_FILE = path.join(REPO_ROOT, 'docs', 'architecture', 'baseline', 'db-invariants.json');

/** 同步引擎必须存在的表（墓碑 / 防回声 / 冲突登记）。 */
const REQUIRED_SYNC_TABLES = ['sync_changelog', 'sync_remote_state', 'sync_apply_guard', 'sync_conflicts'];

/**
 * 敏感数据排除规则：这些表/列**绝不**允许出现在同步载荷或对外导出里。
 * 这是产品承诺「本地优先、数据是你的」的反面——不该出去的必须留在本地。
 */
const SENSITIVE_RULES = [
  {
    table: 'sessions',
    columns: ['id'],
    rule: '会话表：`id` 本身就是 Cookie 里存放的会话令牌（未加密、未哈希），等同于登录凭据，不得导出/同步',
  },
  {
    table: 'accounts',
    columns: ['username'],
    rule: '账号标识：本地单用户模型下它是唯一身份，导出与同步都不需要它，排除以缩小泄露面',
  },
  {
    table: 'ai_settings',
    columns: ['api_key_ciphertext', 'api_key_fingerprint'],
    rule: 'AI 密钥密文与指纹：依赖主密钥，跨设备无意义，导出只会扩大泄露面',
  },
  {
    table: 'github_settings',
    columns: ['token_ciphertext', 'token_fingerprint'],
    rule: 'GitHub Token 密文与指纹：同上',
  },
  {
    table: 'agent_api_tokens',
    columns: ['token_hash', 'token_prefix'],
    rule: 'Agent 令牌哈希与前缀：只用于鉴权与识别，绝不导出/同步',
  },
  {
    table: 'sync_remote_state',
    columns: ['token_cipher'],
    rule: '同步服务令牌密文：设备本地状态，跨设备无意义',
  },
  {
    table: 'mutation_receipts',
    columns: ['response_json'],
    rule: '幂等回执缓存了完整响应体（可能含个人内容），属纯运行期状态，不得导出/同步',
  },
];

/** 触发器职责分类（按命名前缀，机械规则，不做人工判断）。 */
const TRIGGER_RESPONSIBILITIES = [
  { prefix: 'cleanup_workspace_sources_', responsibility: '删除源数据后清理工作空间来源引用（防孤儿）' },
  { prefix: 'scrub_diary_sources_', responsibility: '删除源数据后清洗成长日记来源快照（防隐私残留）' },
  {
    prefix: 'derived_scrub_revisions_on_',
    responsibility: '删除源数据后清洗成长日记**派生副本**（修订 sources_json / AI 草稿 / 未确认草稿正文），不依赖重新打开日记（ARCH-001B B2）',
  },
  {
    prefix: 'fts_drop_on_diary_body_cleared',
    responsibility: '日记正文被清空时同步摘除 FTS5 索引行（防已删内容仍可被检索，ARCH-001B B2）',
  },
  { prefix: 'fts_cleanup_on_', responsibility: '删除源数据后同步清理 FTS5 索引行（防检索复活）' },
  { prefix: 'sync_log_', responsibility: '写同步变更日志（墓碑与增量同步的真源）' },
  { prefix: 'cleanup_resource_relations', responsibility: '删除资料后清理知识关系' },
  { prefix: 'detach_plans_from_deleted_topic', responsibility: '删除主题前解除计划归属（防级联误删）' },
];

function classifyTrigger(name) {
  const hit = TRIGGER_RESPONSIBILITIES.find((item) => name.startsWith(item.prefix));
  return hit ? hit.responsibility : '未分类（需人工补充职责说明）';
}

/* ==========================================================================
 * Drizzle 声明解析（TypeScript AST）
 * ========================================================================== */

/**
 * 从 src/db/schema.ts 抽取 `sqliteTable('name', { col: text('col_name') })` 的声明面。
 * 返回 Map<tableName, Set<columnName>>。
 */
export function parseDrizzleSchema(file) {
  const source = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const tables = new Map();

  const isSqliteTableCall = (node) => {
    if (!ts.isCallExpression(node)) return false;
    const callee = node.expression;
    return (ts.isIdentifier(callee) && callee.text === 'sqliteTable')
      || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'sqliteTable');
  };

  /** 从 `text('raw_text')` / `text('raw_text').notNull()` 里取列名。 */
  const columnNameOf = (node) => {
    let current = node;
    // 去掉 .notNull() / .primaryKey() / .default(...) 之类的链式调用
    while (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
      current = current.expression.expression;
    }
    if (ts.isCallExpression(current) && current.arguments.length > 0 && ts.isStringLiteralLike(current.arguments[0])) {
      return current.arguments[0].text;
    }
    return null;
  };

  const visit = (node) => {
    if (isSqliteTableCall(node) && node.arguments.length >= 2) {
      const nameArg = node.arguments[0];
      const colsArg = node.arguments[1];
      if (ts.isStringLiteralLike(nameArg) && ts.isObjectLiteralExpression(colsArg)) {
        const columns = new Set();
        for (const prop of colsArg.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const col = columnNameOf(prop.initializer);
          if (col !== null) columns.add(col);
        }
        tables.set(nameArg.text, columns);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return tables;
}

/* ==========================================================================
 * 同步白名单解析
 * ========================================================================== */

/**
 * 从 syncEngineService.ts 的 `TABLE_SPECS` 抽取同步实体白名单及其列。
 * 只做静态读取，不执行任何代码。
 */
export function parseSyncWhitelist(file) {
  const source = fs.readFileSync(file, 'utf8');
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const entities = new Map();

  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'TABLE_SPECS'
      && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      for (const prop of node.initializer.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const key = ts.isStringLiteralLike(prop.name) ? prop.name.text
          : ts.isIdentifier(prop.name) ? prop.name.text : null;
        if (key === null || !ts.isObjectLiteralExpression(prop.initializer)) continue;
        const spec = {};
        for (const field of prop.initializer.properties) {
          if (!ts.isPropertyAssignment(field)) continue;
          const fieldName = ts.isIdentifier(field.name) ? field.name.text
            : ts.isStringLiteralLike(field.name) ? field.name.text : null;
          if (fieldName === null) continue;
          if (ts.isStringLiteralLike(field.initializer)) spec[fieldName] = field.initializer.text;
          else if (ts.isArrayLiteralExpression(field.initializer)) {
            spec[fieldName] = field.initializer.elements
              .filter((element) => ts.isStringLiteralLike(element))
              .map((element) => element.text);
          }
        }
        entities.set(key, spec);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return entities;
}

/* ==========================================================================
 * 导出字段面解析
 * ========================================================================== */

/**
 * 从 workspaceExport.ts 抽取 JSON 导出实际覆盖的表，从 markdownVaultExport.ts
 * 抽取 Markdown 导出实际覆盖的表。两者不一致即为「导出面缺口」。
 */
export function parseExportSurface() {
  const read = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

  const jsonSrc = read('src/server/workspaceExport.ts');
  const jsonTables = new Set();
  for (const match of jsonSrc.matchAll(/FROM\s+([a-z_][a-z0-9_]*)/gi)) jsonTables.add(match[1].toLowerCase());
  // 导出对象里的数据集名（`return { plans, planVersions: ... }`）
  const jsonDatasets = [];
  const returnBlock = /return \{([\s\S]*?)\n  \};/.exec(jsonSrc);
  if (returnBlock) {
    for (const match of returnBlock[1].matchAll(/^\s{4}([A-Za-z_][A-Za-z0-9_]*)/gm)) jsonDatasets.push(match[1]);
  }

  const mdSrc = read('src/server/markdownVaultExport.ts');
  const mdTables = new Set();
  for (const match of mdSrc.matchAll(/FROM\s+([a-z_][a-z0-9_]*)/gi)) mdTables.add(match[1].toLowerCase());

  // 产品核心数据：必须在「导出我的全部数据」里出现
  const CORE_DATA_TABLES = ['captures', 'attempts', 'topics', 'experience_notes', 'schedule_blocks', 'resources'];
  const gaps = {
    jsonMissingCoreTables: CORE_DATA_TABLES.filter((table) => !jsonTables.has(table)),
    markdownMissingCoreTables: CORE_DATA_TABLES.filter((table) => !mdTables.has(table)),
    jsonOnlyTables: [...jsonTables].filter((table) => !mdTables.has(table)).sort(),
    markdownOnlyTables: [...mdTables].filter((table) => !jsonTables.has(table)).sort(),
  };

  return {
    json: { source: 'src/server/workspaceExport.ts', datasets: jsonDatasets.sort(), tables: [...jsonTables].sort() },
    markdown: { source: 'src/server/markdownVaultExport.ts', tables: [...mdTables].sort() },
    coreDataTables: CORE_DATA_TABLES,
    gaps,
  };
}

/* ==========================================================================
 * 采集
 * ========================================================================== */

function tableInfo(conn, table) {
  return conn.prepare(`PRAGMA table_info(${table})`).all()
    .map((row) => ({ name: row.name, type: row.type, notNull: row.notnull === 1, pk: row.pk }));
}

function foreignKeys(conn, table) {
  return conn.prepare(`PRAGMA foreign_key_list(${table})`).all()
    .map((row) => ({ from: row.from, table: row.table, to: row.to, onDelete: row.on_delete }));
}

function indexesOf(conn, table) {
  const list = conn.prepare(`PRAGMA index_list(${table})`).all();
  return list.map((row) => ({
    name: row.name,
    unique: row.unique === 1,
    columns: conn.prepare(`PRAGMA index_info(${row.name})`).all().map((col) => col.name),
  }));
}

function dumpSchema(conn, label) {
  const master = conn.prepare(
    `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name`,
  ).all();
  const tables = master.filter((row) => row.type === 'table').map((row) => row.name).sort();
  const schema = {};
  for (const table of tables) {
    schema[table] = {
      columns: tableInfo(conn, table),
      foreignKeys: foreignKeys(conn, table),
      indexes: indexesOf(conn, table),
    };
  }
  const triggers = master.filter((row) => row.type === 'trigger').map((row) => {
    const sql = String(row.sql ?? '').replace(/\s+/g, ' ').trim();
    const event = /after insert/i.test(sql) ? 'AFTER INSERT'
      : /after update/i.test(sql) ? 'AFTER UPDATE'
        : /before delete/i.test(sql) ? 'BEFORE DELETE'
          : /after delete/i.test(sql) ? 'AFTER DELETE' : 'UNKNOWN';
    return {
      name: row.name,
      table: row.tbl_name,
      event,
      responsibility: classifyTrigger(row.name),
      bodyTables: [...new Set([...sql.matchAll(/(?:FROM|INTO|UPDATE)\s+([a-z_][a-z0-9_]*)/gi)].map((m) => m[1].toLowerCase()))].sort(),
    };
  }).sort((a, b) => (a.name < b.name ? -1 : 1));
  const applied = conn.prepare('SELECT name FROM _migrations ORDER BY name').all().map((row) => row.name);
  return {
    label,
    counts: { tables: tables.length, triggers: triggers.length },
    tables,
    schema,
    triggers,
    appliedMigrations: applied,
  };
}

export async function captureDbInvariants() {
  const testRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-arch001-db-'));
  const controlDb = path.join(testRoot, 'control.sqlite');
  const tenantDb = path.join(testRoot, 'tenant.sqlite');
  const resourceDir = path.join(testRoot, 'resources');
  const backupDir = path.join(testRoot, 'backups');
  const masterKeyFile = path.join(testRoot, 'master.key');
  fs.mkdirSync(resourceDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.writeFileSync(masterKeyFile, randomBytes(32).toString('hex'), 'utf8');

  process.env.SHINIAN_TEST_MODE = '1';
  process.env.SHINIAN_TEST_ROOT = testRoot;
  process.env.SHINIAN_CONTROL_DB = controlDb;
  process.env.SHINIAN_TENANT_DB = tenantDb;
  process.env.DATABASE_URL = tenantDb;
  process.env.SHINIAN_RESOURCE_DIR = resourceDir;
  process.env.SHINIAN_BACKUP_DIR = backupDir;
  process.env.SHINIAN_MASTER_KEY_FILE = masterKeyFile;

  // 相对本文件解析：scripts/arch/ → ../../src/db/db.ts
  const dbMod = await import('../../src/db/db.ts');
  try {
    const control = dumpSchema(dbMod.control, 'control');
    const tenant = dumpSchema(dbMod.defaultTenant, 'tenant');

    // ---- Drizzle 声明 vs 真实结构 ----
    const declared = parseDrizzleSchema(path.join(REPO_ROOT, 'src/db/schema.ts'));
    const drizzleDiff = { declaredTableCount: declared.size, mismatches: [], undeclaredTables: [], unappliedTables: [] };
    for (const [table, columns] of [...declared.entries()].sort()) {
      const real = tenant.schema[table];
      if (!real) {
        drizzleDiff.unappliedTables.push(table);
        continue;
      }
      const realCols = new Set(real.columns.map((col) => col.name));
      const missingInDb = [...columns].filter((col) => !realCols.has(col)).sort();
      const missingInDrizzle = [...realCols].filter((col) => !columns.has(col)).sort();
      if (missingInDb.length > 0 || missingInDrizzle.length > 0) {
        drizzleDiff.mismatches.push({ table, declaredButNotInDb: missingInDb, inDbButNotDeclared: missingInDrizzle });
      }
    }
    drizzleDiff.undeclaredTables = tenant.tables.filter((table) => !declared.has(table));

    // ---- 同步白名单 ----
    const whitelist = parseSyncWhitelist(path.join(REPO_ROOT, 'src/server/syncEngineService.ts'));
    const syncWhitelist = {
      entities: [...whitelist.keys()].sort(),
      perEntity: Object.fromEntries([...whitelist.entries()].sort().map(([key, spec]) => [key, {
        table: spec.table,
        pk: spec.pk,
        columns: [...(spec.columns ?? [])].sort(),
        existsInDb: tenant.tables.includes(spec.table),
      }])),
      forbiddenTables: SENSITIVE_RULES.map((rule) => rule.table).filter((table) => ![...whitelist.values()].some((spec) => spec.table === table)),
    };

    // ---- 导出面 ----
    const exportSurface = parseExportSurface();

    // ---- 敏感数据规则（校验列是否真实存在，防止规则腐烂）----
    const sensitive = SENSITIVE_RULES.map((rule) => {
      const real = tenant.schema[rule.table] ?? control.schema[rule.table];
      const realCols = new Set((real?.columns ?? []).map((col) => col.name));
      return {
        ...rule,
        tableExists: Boolean(real),
        missingColumns: rule.columns.filter((col) => !realCols.has(col)),
      };
    });

    const syncTables = {};
    for (const table of REQUIRED_SYNC_TABLES) {
      syncTables[table] = tenant.tables.includes(table)
        ? tenant.schema[table].columns.map((col) => col.name).sort()
        : null;
    }

    return {
      schemaVersion: 2,
      generatedBy: 'scripts/arch/dbBaseline.mjs',
      generatedFrom: '合成 Vault（系统临时目录，零真实用户数据）',
      rule: '只允许增加：基线里的表/列/索引/外键/触发器一旦消失，tests/arch001 必须失败。',
      control: {
        label: control.label,
        counts: control.counts,
        tables: control.tables,
        triggers: control.triggers,
        appliedMigrations: control.appliedMigrations,
      },
      tenant: {
        label: tenant.label,
        counts: tenant.counts,
        tables: tenant.tables,
        triggers: tenant.triggers,
        appliedMigrations: tenant.appliedMigrations,
        schema: tenant.schema,
      },
      syncTables,
      ftsTables: tenant.tables.filter((name) => /(^|_)fts(_|$)/.test(name)),
      drizzleDiff,
      syncWhitelist,
      exportSurface,
      sensitive,
    };
  } finally {
    try {
      dbMod.closeAllDatabases();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(testRoot, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

// 必须用 fileURLToPath：仓库路径含中文，URL.pathname 会给出百分号编码，与 argv[1] 永不相等。
if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const invariants = await captureDbInvariants();
  fs.mkdirSync(path.dirname(DB_BASELINE_FILE), { recursive: true });
  fs.writeFileSync(DB_BASELINE_FILE, `${JSON.stringify(invariants, null, 2)}\n`, 'utf8');
  console.log(`[arch:db] 已写入 ${path.relative(REPO_ROOT, DB_BASELINE_FILE)}`);
  console.log(`[arch:db] control: ${invariants.control.counts.tables} 表 / ${invariants.control.counts.triggers} 触发器 / ${invariants.control.appliedMigrations.length} 迁移`);
  console.log(`[arch:db] tenant : ${invariants.tenant.counts.tables} 表 / ${invariants.tenant.counts.triggers} 触发器 / ${invariants.tenant.appliedMigrations.length} 迁移`);
  console.log(`[arch:db] Drizzle 声明 ${invariants.drizzleDiff.declaredTableCount} 表，差异 ${invariants.drizzleDiff.mismatches.length} 处，未声明表 ${invariants.drizzleDiff.undeclaredTables.length} 个`);
  console.log(`[arch:db] 同步白名单 ${invariants.syncWhitelist.entities.length} 个实体：${invariants.syncWhitelist.entities.join(', ')}`);
  console.log(`[arch:db] 导出缺口：JSON 缺核心表 ${invariants.exportSurface.gaps.jsonMissingCoreTables.join(', ') || '无'}`);
  for (const item of invariants.drizzleDiff.mismatches) {
    console.log(`[arch:db] 结构差异 ${item.table}: 声明未落地=[${item.declaredButNotInDb.join(',')}] 库有未声明=[${item.inDbButNotDeclared.join(',')}]`);
  }
}
