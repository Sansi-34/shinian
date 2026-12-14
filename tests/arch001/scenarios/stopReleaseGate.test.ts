/**
 * SHINIAN-ARCH-001A · **待修复缺陷复现用例（当前为红）**
 *
 * 覆盖 ARCH-001C 计划修复的「未干净停机仍释放排他锁」隐患（P0-04）。
 *
 * 为什么用源码断言而不是行为测试：
 *   `lockSafeToRelease` 是 `desktop/main.ts` 里 `shutdown()` 内部的局部常量，
 *   而 main.ts 直接依赖 electron 运行时，无法在 node:test 里加载。
 *   在不做大改动的前提下，用「源码事实断言」固定这条门槛是诚实且可执行的做法；
 *   ARCH-001C 把该判定提取成纯函数后，本用例必须替换为等价的行为测试
 *   （pending 机制会强制这件事：一旦行为测试通过、而本文件仍留在 pending，比对即失败）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');

function readSource(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

/** 截取 `const <name> = ...;` 到第一个顶层分号为止的语句文本（去掉注释行）。 */
function extractStatement(source: string, name: string): string {
  const start = source.indexOf(`const ${name} =`);
  assert.ok(start >= 0, `源码中找不到语句：const ${name} =`);
  const rest = source.slice(start);
  const end = rest.indexOf(';\n');
  const statement = end >= 0 ? rest.slice(0, end) : rest.slice(0, 400);
  return statement
    .split('\n')
    .filter((line) => !/^\s*\/\//.test(line))
    .join('\n');
}

test('PEND-STOP-01 未干净关闭数据库（cleanShutdown=false）时不得释放 Vault 排他锁', () => {
  const main = readSource('desktop/main.ts');
  const statement = extractStatement(main, 'lockSafeToRelease');

  assert.ok(
    /cleanShutdown/.test(statement),
    '释放锁的前置条件里必须包含「数据库干净关闭」这一项。\n'
      + '当前实现只要求 stopConfirmed + 可信退出证据 + 锁所有权一致：\n'
      + '  第 2/3 层 kill() 之后 evidence 仍是 exit-event，于是 WAL 尚未 checkpoint、\n'
      + '  receipt 为 null 的子进程也被判为「已确认停机」，锁被释放，\n'
      + '  下一个写入者会直接落在未 checkpoint 的库上，且备份会因 backup_unclean_wal 失败。\n'
      + '实际语句：\n' + statement,
  );
});
