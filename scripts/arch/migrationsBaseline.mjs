#!/usr/bin/env node
/**
 * SHINIAN-ARCH-001A / ARCH-001H.1 · 已发布迁移基线只读核验工具。
 *
 * ARCH-001H.1 归档安全修正：
 *   1. 默认运行只做**只读核验**，校验冻结的 `docs/architecture/baseline/migrations.json` 与磁盘全部历史迁移逐字节一致；
 *   2. 已明确禁用 `--write` 与不完整的 `--allow-append-release` 写入口：
 *      - 单方面扫盘覆写基线既不会同步清理 `docs/architecture/approved-migrations.json`（导致 A/B 重复登记破坏 SSOT），
 *        也会绕过人工审核把未登记迁移（如模拟 0036）误写入不可变基线；
 *      - 若未来正式发版需实现完整原子归档，必须先经明确授权并具备 A/B 联动事务与独立审计门禁；
 *   3. 绝不允许通过重新运行本脚本来“洗白”被篡改的历史迁移或绕过 SI-01。
 *
 * 用法：
 *   node scripts/arch/migrationsBaseline.mjs                # 只读核验冻结历史基线
 *   node scripts/arch/migrationsBaseline.mjs --root <dir>   # 指定目标根目录只读核验
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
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

function headCommit(repoRoot) {
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  } catch {
    return null;
  }
}

export function buildMigrationBaseline(repoRoot = REPO_ROOT) {
  const out = {
    schemaVersion: 1,
    generatedBy: 'scripts/arch/migrationsBaseline.mjs',
    generatedAtCommit: headCommit(repoRoot),
    purpose:
      '冻结已发布迁移的内容与编号：任何对既有迁移文件的改动、删除或重编号都必须让 '
      + 'tests/arch001/safetyInvariants.test.ts 失败。新增迁移只能以更大的编号追加。',
    dirs: {},
    knownDuplicatePrefixes: [],
  };
  const prefixOwners = new Map();
  for (const { id, dir } of DIRS) {
    const abs = path.join(repoRoot, dir);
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

/**
 * 核验磁盘上的既有历史迁移是否与冻结基线 100% 一致（只读）。
 * 绝不允许静默删除或改写已有基线条目。
 */
export function verifyAgainstFrozenBaseline(repoRoot = REPO_ROOT) {
  const baselineFile = path.join(repoRoot, 'docs', 'architecture', 'baseline', 'migrations.json');
  if (!fs.existsSync(baselineFile)) {
    return { ok: false, errors: [`缺少冻结基线文件：${baselineFile}`], existing: null };
  }
  const existing = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
  const errors = [];
  for (const [id, dirSpec] of Object.entries(existing.dirs ?? {})) {
    const absDir = path.join(repoRoot, dirSpec.dir);
    for (const file of dirSpec.files ?? []) {
      const absFile = path.join(absDir, file.name);
      if (!fs.existsSync(absFile)) {
        errors.push(`已发布历史迁移缺失：${id}/${file.name}`);
        continue;
      }
      const buf = fs.readFileSync(absFile);
      const actualSha = createHash('sha256').update(buf).digest('hex');
      if (buf.length !== file.bytes || actualSha !== file.sha256) {
        errors.push(
          `已发布历史迁移字节篡改（禁止刷新基线掩盖）：${id}/${file.name} `
            + `（基线 ${file.bytes}B/${file.sha256.slice(0, 12)}… 实际 ${buf.length}B/${actualSha.slice(0, 12)}…）`,
        );
      }
    }
  }
  return { ok: errors.length === 0, errors, existing, baselineFile };
}

function parseArgs(argv) {
  const opts = { root: REPO_ROOT };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      opts.root = path.resolve(argv[++i] ?? '');
    } else if (arg === '--allow-append-release') {
      throw new Error(
        '已禁用不完整的 --allow-append-release 写入口（ARCH-001H.1 安全修正）：\n'
          + '  原因 1：单方面覆写 docs/architecture/baseline/migrations.json 不清理 docs/architecture/approved-migrations.json，会立刻导致 A/B 重复登记使 SSOT 门禁失效；\n'
          + '  原因 2：直接扫描目录会把未经审核登记的迁移（如未审 0036）绕过人工审核直接写入冻结基线。\n'
          + '  安全指引：本工具当前仅支持默认只读核验；日常新增迁移请人工审核登记至 docs/architecture/approved-migrations.json 并运行 write-expected-migration-resources.mjs；'
          + '若需正式发版原子归档，必须另行获得明确授权后再实现。',
      );
    } else if (arg === '--write') {
      throw new Error(
        '已禁用 --write 写入口：冻结历史基线 docs/architecture/baseline/migrations.json 不可直接覆写，本工具当前仅支持默认只读核验。',
      );
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

// 注意：必须用 fileURLToPath 解码（仓库路径含中文，直接取 URL.pathname 会拿到 %E8%81%94 形式，
// 与 process.argv[1] 永不相等，导致「脚本静默不执行」）。
const isMain = process.argv[1] !== undefined
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const check = verifyAgainstFrozenBaseline(opts.root);
    if (!check.ok) {
      console.error('[arch:migrations] 拒绝执行：冻结历史迁移基线核验失败：');
      for (const err of check.errors) console.error(`  - ${err}`);
      process.exit(1);
    }

    const counts = Object.entries(check.existing.dirs).map(([id, value]) => `${id}=${value.files.length}`).join(' ');
    console.log(
      `[arch:migrations] 只读核验通过（${counts}，未改动冻结基线）。`
        + '新增迁移请登记到 docs/architecture/approved-migrations.json，而非覆写历史基线。',
    );
    process.exit(0);
  } catch (error) {
    console.error(`[arch:migrations] 失败：${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
