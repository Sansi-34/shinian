#!/usr/bin/env node
/**
 * SHINIAN-ARCH-001A · 已知缺陷复现用例的执行闸门。
 *
 * 为什么需要这个脚本（而不是把 pending 用例直接塞进 test:unit）：
 *   已确认缺陷的复现用例在修复前必然失败。如果它们混在 `npm run test:unit` 里，
 *   唯一的出路就是把断言改弱或跳过——那正是铁律禁止的。
 *   如果干脆不运行它们，缺陷就会被遗忘。
 *
 * 这个脚本给出第三种做法：
 *   把「当前到底有多少个已知失败、分别是哪几个」变成**可执行的事实**。
 *   - 出现未登记的新失败   → exit 1（禁止悄悄新增缺陷）
 *   - 登记过的用例开始通过 → exit 1（强制在修复阶段移出 pending、升级为正式回归）
 *   - 与清单完全一致       → exit 0（红名单被如实承认，且没有扩大）
 *
 * 用法：
 *   node --import tsx scripts/arch/runPendingRegression.mjs
 *   node --import tsx scripts/arch/runPendingRegression.mjs --verbose
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT } from './lib/archGraph.mjs';

const PENDING_DIR = path.join(REPO_ROOT, 'tests', 'arch001', 'pending');
const MANIFEST = path.join(PENDING_DIR, 'expected-failures.json');
const verbose = process.argv.slice(2).includes('--verbose');

if (!fs.existsSync(PENDING_DIR)) {
  console.error(`[arch:pending] 缺少目录 ${path.relative(REPO_ROOT, PENDING_DIR)}`);
  process.exit(2);
}

/** 递归收集 pending 下的所有用例（含 pending/scenarios/ 子目录）。 */
function collectTestFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTestFiles(abs));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.test.ts')) out.push(abs);
  }
  return out.sort();
}

const files = collectTestFiles(PENDING_DIR);

const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
const expected = new Map(manifest.expectedFailures.map((entry) => [entry.name, entry]));

if (files.length === 0) {
  console.log('[arch:pending] pending 目录已清空：所有已知缺陷都已修复并升级为正式回归。');
  if (expected.size > 0) {
    console.error(`[arch:pending] 但 expected-failures.json 仍登记 ${expected.size} 条，请同步清空清单。`);
    process.exit(1);
  }
  process.exit(0);
}

const run = spawnSync(
  process.execPath,
  ['--import', 'tsx', '--test', '--test-reporter=tap', ...files],
  { cwd: REPO_ROOT, encoding: 'utf8' },
);

const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
const failed = new Set();
const passed = new Set();
for (const rawLine of output.split('\n')) {
  const line = rawLine.replace(/\r$/, '');
  const notOk = /^not ok \d+ - (.+)$/.exec(line);
  if (notOk) failed.add(notOk[1].trim());
  const ok = /^ok \d+ - (.+)$/.exec(line);
  if (ok) passed.add(ok[1].trim());
}

if (verbose) console.log(output);

const unregisteredFailures = [...failed].filter((name) => !expected.has(name));
const unexpectedPasses = [...expected.keys()].filter((name) => passed.has(name));
const missing = [...expected.keys()].filter((name) => !failed.has(name) && !passed.has(name));

const lines = [];
lines.push(`[arch:pending] 执行 ${files.length} 个用例文件：失败 ${failed.size} / 通过 ${passed.size} / 清单登记 ${expected.size}`);

let code = 0;
if (unregisteredFailures.length > 0) {
  code = 1;
  lines.push('[arch:pending] 出现未登记的新失败（必须先登记缺陷，再修）：');
  for (const name of unregisteredFailures) lines.push(`  + ${name}`);
}
if (unexpectedPasses.length > 0) {
  code = 1;
  lines.push('[arch:pending] 以下用例已经通过，说明缺陷已修复：请把它移出 pending 并升级为正式回归，同时更新清单：');
  for (const name of unexpectedPasses) {
    const entry = expected.get(name);
    lines.push(`  ✓ ${name}（缺陷：${entry?.defect ?? '未知'}）`);
  }
}
if (missing.length > 0) {
  code = 1;
  lines.push('[arch:pending] 以下登记的用例在本次执行中既没通过也没失败（被删除或重命名？）：');
  for (const name of missing) lines.push(`  ? ${name}`);
}

if (code === 0) {
  lines.push('[arch:pending] 通过：已知缺陷集合与清单完全一致，未扩大、未偷偷修复。');
  lines.push('[arch:pending] 当前红名单：');
  for (const entry of manifest.expectedFailures) {
    lines.push(`  · [${entry.severity} → ${entry.fixPhase}] ${entry.name}`);
  }
}

console.log(lines.join('\n'));
process.exit(code);
