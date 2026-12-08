#!/usr/bin/env node
/**
 * 清理构建输出目录（DESKTOP-BOOT-003D FIX-06 重写）。
 *
 * 修掉的两个 003C 缺陷：
 *  1. **路径解析**：旧实现用 `new URL(import.meta.url).pathname`，在 Windows + 中文/空格路径下
 *     得到百分号编码的伪路径（`D:\%E8%81%94...\dist\core`），清理落空 → 旧 `.js` 被新清单收录。
 *     现在统一用 `fileURLToPath`（见 `desktop/tools/buildPaths.mjs`）。
 *  2. **只清 Core**：Desktop 的 `tsc` 输出（`desktop/dist`）与 Renderer（`dist/client`）没有清理步，
 *     三套产物可能跨批次残留。现在支持 `--all` 一次性清理全部白名单输出目录。
 *
 * 安全边界：只允许清理 `CLEANABLE_OUTPUT_DIRS` 白名单内的目录；越界、仓库根、源码目录、
 * 经符号链接/目录联接逃逸的目标一律拒绝并**不删除任何东西**。
 *
 * 用法：
 *   node desktop/tools/cleanCoreOut.mjs            # 只清 dist/core（build:core 前置）
 *   node desktop/tools/cleanCoreOut.mjs --all      # 清 dist/core + desktop/dist + dist/client
 */
import fs from 'node:fs';
import path from 'node:path';
import { resolveRepoRoot, validateCleanTarget, detectEscapeViaLink } from './buildPaths.mjs';

const args = process.argv.slice(2);
const targets = args.includes('--all')
  ? ['dist/core', 'desktop/dist', 'dist/client']
  : ['dist/core'];

const repoRoot = resolveRepoRoot(import.meta.url);
console.log(`[clean-build] repoRoot=${repoRoot}`);

let failed = 0;
for (const relative of targets) {
  const target = path.join(repoRoot, ...relative.split('/'));
  const verdict = validateCleanTarget({ repoRoot, target });
  if (!verdict.ok) {
    console.error(`[clean-build] 拒绝清理 ${relative}：${verdict.reason}`);
    failed += 1;
    continue;
  }
  const escape = detectEscapeViaLink({ repoRoot, target });
  if (escape === 'escaped') {
    console.error(`[clean-build] 拒绝清理 ${relative}：目标经符号链接/目录联接逃逸出仓库。`);
    failed += 1;
    continue;
  }
  try {
    fs.rmSync(target, { recursive: true, force: true });
    console.log(`[clean-build] 已清理 ${relative}`);
  } catch (error) {
    console.error(`[clean-build] 清理 ${relative} 失败：${error instanceof Error ? error.message : String(error)}`);
    failed += 1;
  }
}

if (failed > 0) {
  console.error(`[clean-build] ${failed} 个目标未清理成功。`);
  process.exit(1);
}
console.log('[clean-build] 完成。');
