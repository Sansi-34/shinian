#!/usr/bin/env node
/**
 * SHINIAN-ARCH-001A · 已发布迁移基线生成器。
 *
 * 用途：把「当前仓库里已发布的迁移 SQL」冻结成一份带 sha256 的清单。
 *
 * 为什么需要它：
 *   铁律规定「不得修改历史已发布迁移 SQL 的内容、编号和文件名」。这条纪律如果只写在文档里，
 *   下一次重构仍然可能无意中改掉一个已发布迁移（改列名、补索引、重排语句），
 *   而已升级过的用户库与全新库会从此长出两种不同的结构，且没有任何测试会发现。
 *   本清单把这条纪律变成可执行断言：`tests/arch001/safetyInvariants.test.ts` SI-01/SI-02
 *   逐文件比对 sha256，并强制新迁移只能以更大的编号追加。
 *
 * 用法：
 *   node scripts/arch/migrationsBaseline.mjs          # 重新生成基线（仅在**有意**发布新迁移后执行）
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT } from './lib/archGraph.mjs';

export const MIGRATION_BASELINE_FILE = path.join(REPO_ROOT, 'docs', 'architecture', 'baseline', 'migrations.json');

const DIRS = [
  { id: 'tenant', dir: 'drizzle/migrations' },
  { id: 'control', dir: 'drizzle/control-migrations' },
];

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function prefixOf(name) {
  const match = /^(\d+)_/.exec(name);
  return match ? match[1] : null;
}

function headCommit() {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

export function buildMigrationBaseline() {
  const out = {
    schemaVersion: 1,
    generatedBy: 'scripts/arch/migrationsBaseline.mjs',
    generatedAtCommit: headCommit(),
    purpose:
      '冻结已发布迁移的内容与编号：任何对既有迁移文件的改动、删除或重编号都必须让 '
      + 'tests/arch001/safetyInvariants.test.ts 失败。新增迁移只能以更大的编号追加。',
    dirs: {},
    knownDuplicatePrefixes: [],
  };
  const prefixOwners = new Map();
  for (const { id, dir } of DIRS) {
    const abs = path.join(REPO_ROOT, dir);
    const files = fs
      .readdirSync(abs)
      .filter((name) => name.endsWith('.sql'))
      .sort()
      .map((name) => {
        const prefix = prefixOf(name);
        if (prefix !== null) {
          const key = `${id}:${prefix}`;
          const list = prefixOwners.get(key) ?? [];
          list.push(name);
          prefixOwners.set(key, list);
        }
        return { name, bytes: fs.statSync(path.join(abs, name)).size, sha256: sha256(path.join(abs, name)) };
      });
    out.dirs[id] = { dir, files };
  }
  for (const [key, names] of [...prefixOwners.entries()].sort()) {
    if (names.length > 1) {
      const [id, prefix] = key.split(':');
      out.knownDuplicatePrefixes.push({
        dir: id,
        prefix,
        files: names.sort(),
        reason: '历史遗留：两个迁移共用同一序号前缀。执行器按文件名字典序排序，因此顺序仍是确定的；'
          + '但该前缀不唯一，禁止再新增同前缀迁移。本轮治理不重命名已发布迁移（会破坏已升级用户库的 _migrations 记录）。',
      });
    }
  }
  return out;
}

// 注意：必须用 fileURLToPath 解码（仓库路径含中文，直接取 URL.pathname 会拿到 %E8%81%94 形式，
// 与 process.argv[1] 永不相等，导致「脚本静默不执行」）。
const isMain = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain || process.argv.slice(2).includes('--write')) {
  const baseline = buildMigrationBaseline();
  fs.mkdirSync(path.dirname(MIGRATION_BASELINE_FILE), { recursive: true });
  fs.writeFileSync(MIGRATION_BASELINE_FILE, `${JSON.stringify(baseline, null, 2)}\n`, 'utf8');
  const counts = Object.entries(baseline.dirs).map(([id, value]) => `${id}=${value.files.length}`).join(' ');
  console.log(`[arch:migrations] 已写入 ${path.relative(REPO_ROOT, MIGRATION_BASELINE_FILE)}（${counts}）`);
  for (const dup of baseline.knownDuplicatePrefixes) {
    console.log(`[arch:migrations] 已知重复前缀：${dup.dir} ${dup.prefix} -> ${dup.files.join(', ')}`);
  }
}
