/**
 * SHINIAN-ARCH-001C · 停机协调器与启动副作用解耦验证。
 *
 * 覆盖 requirement 三：
 *  - 导入服务工厂不会自动监听端口；
 *  - 多次并发关闭安全且结果一致；
 *  - 单阶段失败不阻断后续阶段（数据库关闭必须跑到）；
 *  - 信号处理幂等。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const shutdown = await import('../../../src/core/shutdown.ts');

const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

test('C11 服务工厂不含启动副作用：app.ts 不 listen、不读 PORT/HOST、不自动执行', () => {
  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/server/app.ts'), 'utf8');
  // 工厂里必须有 createApp / buildServer
  assert.ok(/export async function createApp/.test(appSrc), 'app.ts 必须导出 createApp');
  assert.ok(/async function buildServer/.test(appSrc), 'app.ts 必须包含 buildServer');
  // 不允许出现「模块顶层自动启动」的形态
  assert.equal(
    /if \(!isCoreAutostartSuppressed\(\)\)/.test(appSrc),
    false,
    'app.ts 不得包含自动启动分支（那是 CLI 入口的职责）',
  );
  assert.equal(
    /process\.env\.PORT/.test(appSrc),
    false,
    'app.ts 不得读取 PORT（运行参数由入口注入）',
  );
  assert.equal(
    /process\.env\.HOST/.test(appSrc),
    false,
    'app.ts 不得读取 HOST（运行参数由入口注入）',
  );
});

test('C12 Web CLI 入口只做装配调用（唯一有启动副作用的文件）', () => {
  const cliSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/server/index.ts'), 'utf8');
  assert.ok(/from '\.\/app'/.test(cliSrc), 'index.ts 必须从 app.ts 取工厂');
  assert.ok(/if \(!isCoreAutostartSuppressed\(\)\)/.test(cliSrc), 'index.ts 负责自动启动分支');
  assert.ok(cliSrc.split('\n').length < 120, `index.ts 必须是薄入口（当前 ${cliSrc.split('\n').length} 行）`);
});

test('C13 桌面 Core 走同一份工厂（不经过 CLI 启动分支）', () => {
  const coreSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/core/desktopCoreEntry.ts'), 'utf8');
  assert.ok(/from '\.\.\/server\/app'/.test(coreSrc), '桌面 Core 必须直接依赖 app.ts 工厂');
  assert.equal(
    /from '\.\.\/server\/index'/.test(coreSrc),
    false,
    '桌面 Core 不得再依赖 CLI 入口（否则会把启动副作用带进来）',
  );
});

test('C14 停机阶段顺序固定：先停新写入，最后关库', () => {
  assert.deepEqual([...shutdown.SHUTDOWN_STAGES], [
    'stop-background',
    'cancel-inflight',
    'close-streams',
    'close-http',
    'close-database',
  ]);
});

test('C15 并发关闭安全且结果一致（同一 Promise、只执行一次）', async () => {
  let calls = 0;
  const coordinator = shutdown.createShutdownCoordinator({
    'stop-background': () => { calls += 1; },
    'close-database': () => { calls += 1; },
  });
  const [a, b, c] = await Promise.all([
    coordinator.run('SIGTERM'),
    coordinator.run('SIGTERM'),
    coordinator.run('SIGINT'),
  ]);
  assert.equal(calls, 2, '每个阶段只能执行一次（并发去重）');
  assert.equal(a.executed, true);
  assert.equal(b.executed, true);
  assert.equal(a.ok, true);
  assert.deepEqual(a.stages.map((s) => s.stage), ['stop-background', 'close-database']);
  assert.deepEqual(b.stages, a.stages, '并发调用必须拿到一致结果');
  assert.deepEqual(c.stages, a.stages);

  // 完成后再调用：复用结果、不再执行
  const d = await coordinator.run('again');
  assert.equal(d.executed, false);
  assert.equal(calls, 2);
  assert.equal(coordinator.isShuttingDown(), true);
  assert.ok(coordinator.result() !== null);
});

test('C16 单阶段失败不阻断后续阶段（数据库关闭必须跑到）', async () => {
  const order: string[] = [];
  const coordinator = shutdown.createShutdownCoordinator({
    'stop-background': () => { order.push('stop-background'); throw new Error('scheduler blew up'); },
    'cancel-inflight': () => { order.push('cancel-inflight'); },
    'close-streams': () => { order.push('close-streams'); throw new Error('sse close failed'); },
    'close-http': () => { order.push('close-http'); },
    'close-database': () => { order.push('close-database'); },
  });
  const result = await coordinator.run('test');
  assert.deepEqual(order, ['stop-background', 'cancel-inflight', 'close-streams', 'close-http', 'close-database'],
    '任何阶段失败都不得跳过后续阶段');
  assert.equal(result.ok, false, '有阶段失败时整体必须报失败（不许"看起来退出了"）');
  const failed = result.stages.filter((s) => !s.ok).map((s) => s.stage);
  assert.deepEqual(failed, ['stop-background', 'close-streams']);
});

test('C17 缺失的阶段被跳过且不算失败（桌面 Core 与 Web 共用）', async () => {
  const coordinator = shutdown.createShutdownCoordinator({
    // 桌面 Core 没有 HTTP 监听；Web 没有 IPC。两者共用同一套流程。
    'close-database': () => {},
  });
  const result = await coordinator.run('desktop');
  assert.equal(result.ok, true);
  assert.deepEqual(result.stages.map((s) => s.stage), ['close-database']);
});

test('C18 信号处理幂等注册，且结果决定退出码', async () => {
  const listeners: Record<string, Array<() => void>> = {};
  const processLike = {
    on(signal: string, listener: () => void) {
      (listeners[signal] ??= []).push(listener);
      return processLike;
    },
  };
  const seen: number[] = [];
  const coordinator = shutdown.createShutdownCoordinator({
    'close-database': () => { throw new Error('db close failed'); },
  });
  const installed = shutdown.installSignalHandlers({
    coordinator,
    processLike,
    exit: (code) => seen.push(code),
  });
  assert.equal(installed.installed, true);
  assert.deepEqual([...installed.signals], ['SIGTERM', 'SIGINT']);
  assert.equal(listeners.SIGTERM?.length, 1);

  listeners.SIGTERM![0]!();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(seen, [1], '数据库关闭失败必须退出码 1');
});
