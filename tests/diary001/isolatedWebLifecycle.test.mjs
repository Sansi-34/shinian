/**
 * isolatedWeb.mjs 子进程生命周期、PID 复用防护与 restart/close 并发竞态验证套件。
 *
 * 严格无副作用：仅操作平台批准临时锚点内新建的合成目录与模拟子进程，绝不读写仓库真实数据库。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { startIsolatedWeb, stopChildTree } from '../../scripts/lib/isolatedWeb.mjs';
import {
  createMockChild,
  createSyntheticRepo,
  makeMatchingFetch,
  makePoisonedSourceEnv,
  withTempSandbox,
} from './isolatedWebTestHelpers.mjs';

// ============================================================================
// 问题 3：stopChildTree 超时确认、停止失败防护、restart 与 close 并发不丢句柄
// ============================================================================

test('P3-1 stopChildTree 在超时未退出或 OS PID 仍存活时必须抛错，绝不静默返回', async () => {
  const poisonedEnv = makePoisonedSourceEnv();

  // 场景 A：句柄永不触发 exit，强杀后仍超时 -> 抛 CHILD_STOP_FAILED
  const stuckChild = createMockChild(82001, { exitOnKill: false, exitOnForceKill: false });
  let killTreeCalled = 0;
  await assert.rejects(
    () => stopChildTree(stuckChild, {
      sourceEnv: poisonedEnv,
      gracefulTimeoutMs: 30,
      forceTimeoutMs: 40,
      verifyTimeoutMs: 30,
      isPidAliveFn: () => true,
      killTreeFn: () => { killTreeCalled += 1; },
    }),
    (err) => err?.code === 'CHILD_STOP_FAILED' && err.stillRunning === true && err.pid === 82001,
  );
  assert.equal(killTreeCalled, 1);

  // 场景 B：句柄触发 exit 但 OS 级 PID 仍报告存活（可能发生 PID 复用）-> 禁止调用 killTreeFn，安全抛错
  const zombiePidChild = createMockChild(82002, { exitOnKill: true });
  let zombieKillTreeCalled = 0;
  await assert.rejects(
    () => stopChildTree(zombiePidChild, {
      sourceEnv: poisonedEnv,
      gracefulTimeoutMs: 30,
      forceTimeoutMs: 30,
      verifyTimeoutMs: 60,
      isPidAliveFn: () => true,
      killTreeFn: () => { zombieKillTreeCalled += 1; },
    }),
    (err) => err?.code === 'CHILD_STOP_FAILED' && err.pid === 82002 && err.pidOwnershipUncertain === true,
  );
  assert.equal(zombieKillTreeCalled, 0, '句柄已退出时禁止仅凭 PID 调用 killTreeFn 强杀');
});

test('P3-5 PID 复用防护：句柄已退出且原 PID 仍存活时，stopChildTree、restart、close 与 onProcessExit 均不触发强杀并保留临时目录', async () => {
  const poisonedEnv = makePoisonedSourceEnv();

  // 场景 A：已退出的子进程句柄遭遇 PID 复用，stopChildTree 绝不调用 killTreeFn 或 child.kill
  const alreadyExitedChild = createMockChild(87001, { exitOnKill: true });
  alreadyExitedChild.markExited(0, null);
  let directKillTreeCalls = 0;
  await assert.rejects(
    () => stopChildTree(alreadyExitedChild, {
      sourceEnv: poisonedEnv,
      gracefulTimeoutMs: 30,
      forceTimeoutMs: 30,
      verifyTimeoutMs: 60,
      isPidAliveFn: (pid) => pid === 87001,
      killTreeFn: () => { directKillTreeCalls += 1; },
    }),
    (err) => err?.code === 'CHILD_STOP_FAILED' && err.pidOwnershipUncertain === true && err.stillRunning === false,
  );
  assert.equal(directKillTreeCalls, 0, '句柄已退出时绝不允许按原 PID 强杀进程树');
  assert.deepEqual(alreadyExitedChild.killCalls, [], '句柄已退出时不应再次向已退出句柄发送信号');

  // 场景 B：startIsolatedWeb 全生命周期下模拟子进程退出后 PID 立即被无关进程复用
  await withTempSandbox('shinian-test-p3-pid-reuse-', async (sandboxDir) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: false });
    let spawnCount = 0;
    let latestSpawn = null;
    let reusedPidAlive = true;
    const killTreeCalls = [];

    const exitListenersBefore = new Set(process.listeners('exit'));
    const server = await startIsolatedWeb(0, {}, {
      repoRoot: synthRepo,
      sourceEnv: makePoisonedSourceEnv(),
      _hooks: {
        allocatePortFn: async () => 46501 + spawnCount,
        spawnFn(cmd, args, opts) {
          spawnCount += 1;
          const child = createMockChild(87100 + spawnCount, { exitOnKill: true });
          latestSpawn = { cmd, args, options: opts, child };
          return child;
        },
        fetchFn: makeMatchingFetch(() => latestSpawn),
        isPidAliveFn: (pid) => pid === 87101 && reusedPidAlive,
        killTreeFn(pid) {
          killTreeCalls.push(pid);
        },
        gracefulTimeoutMs: 30,
        forceTimeoutMs: 30,
        verifyTimeoutMs: 50,
      },
    });
    const registeredExitHandler = process.listeners('exit').find((fn) => !exitListenersBefore.has(fn));
    assert.equal(typeof registeredExitHandler, 'function', '应捕获到 startIsolatedWeb 注册的 onProcessExit 回调');

    const savedSourceDir = server.sourceDir;
    const savedTestRoot = server.testRoot;
    const savedNmLink = path.join(savedSourceDir, 'node_modules');

    // 子进程已退出，但原 PID 87101 被 OS 复用于无关进程（isPidAliveFn 仍返回 true）
    latestSpawn.child.markExited(0, null);

    // 1) restart() 必须安全失败，不强杀被复用 PID、不启动新实例、保留临时目录
    await assert.rejects(
      () => server.restart(),
      (err) => err?.code === 'CHILD_STOP_FAILED' && err.pidOwnershipUncertain === true,
    );
    assert.equal(killTreeCalls.length, 0, 'restart() 遇到句柄已退出且 PID 复用时绝不能强杀');
    assert.equal(spawnCount, 1, '无法确认归属时严禁启动新实例');
    assert.equal(fs.existsSync(savedSourceDir), true);
    assert.equal(fs.existsSync(savedTestRoot), true);

    // 2) close() 必须安全失败，不强杀被复用 PID、保留临时目录与联接
    await assert.rejects(
      () => server.close(),
      (err) => err?.code === 'CHILD_STOP_FAILED' && err.pidOwnershipUncertain === true,
    );
    assert.equal(killTreeCalls.length, 0, 'close() 遇到句柄已退出且 PID 复用时绝不能强杀');
    assert.equal(fs.existsSync(savedSourceDir), true, '归属未明时必须保留临时源码目录');
    assert.equal(fs.existsSync(savedTestRoot), true, '归属未明时必须保留临时数据目录');
    assert.equal(fs.lstatSync(savedNmLink).isSymbolicLink(), true, '归属未明时必须保留依赖联接');

    // 3) 触发真实 onProcessExit() 同样禁止仅凭 PID 强杀，且保留临时目录不删除
    registeredExitHandler();
    assert.equal(killTreeCalls.length, 0, 'onProcessExit() 遇到句柄已退出且 PID 复用时绝不能强杀');
    assert.equal(fs.existsSync(savedSourceDir), true, 'onProcessExit() 归属未明时必须保留临时源码目录');
    assert.equal(fs.existsSync(savedTestRoot), true, 'onProcessExit() 归属未明时必须保留临时数据目录');

    // 4) 待无关复用进程退出后，再次 close() 可安全完成清理并移除监听
    reusedPidAlive = false;
    await server.close();
    assert.equal(killTreeCalls.length, 0, '全程不应触发任何针对已退出句柄的强杀');
    assert.equal(fs.existsSync(savedSourceDir), false);
    assert.equal(fs.existsSync(savedTestRoot), false);
  });
});

test('P3-2 停止失败时禁止启动下一实例、禁止删除仍在使用的目录且不丢失句柄；退出后重试 close 成功清理', async () => {
  await withTempSandbox('shinian-test-p3-stopfail-', async (sandboxDir) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: false });
    let spawnCount = 0;
    let latestSpawn = null;
    let allowExitNow = false;
    const alivePids = new Set();
    const killTreePids = [];

    const server = await startIsolatedWeb(0, {}, {
      repoRoot: synthRepo,
      sourceEnv: makePoisonedSourceEnv(),
      _hooks: {
        allocatePortFn: async () => 46100 + spawnCount,
        spawnFn(cmd, args, opts) {
          spawnCount += 1;
          const child = createMockChild(83000 + spawnCount, {
            exitOnKill: false,
            exitOnForceKill: false,
          });
          alivePids.add(child.pid);
          latestSpawn = { cmd, args, options: opts, child };
          return child;
        },
        fetchFn: makeMatchingFetch(() => latestSpawn),
        isPidAliveFn: (pid) => alivePids.has(pid),
        killTreeFn(pid) {
          killTreePids.push(pid);
          if (allowExitNow) {
            alivePids.delete(pid);
            latestSpawn?.child?.markExited(null, 'SIGKILL');
          }
        },
        gracefulTimeoutMs: 30,
        forceTimeoutMs: 40,
        verifyTimeoutMs: 30,
      },
    });

    const savedSourceDir = server.sourceDir;
    const savedTestRoot = server.testRoot;
    const savedNmLink = path.join(savedSourceDir, 'node_modules');

    // 1. restart() 遭遇停止失败 -> 必须抛错，且绝不启动第二个实例！
    await assert.rejects(
      () => server.restart(),
      (err) => err?.code === 'CHILD_STOP_FAILED',
    );
    assert.equal(spawnCount, 1, '旧实例停止失败时严禁启动下一实例');
    assert.equal(fs.existsSync(savedSourceDir), true);
    assert.equal(fs.existsSync(savedTestRoot), true);

    // 2. close() 再次尝试停止同一句柄（证明句柄未丢失），若仍失败则禁止删除目录！
    const killsBeforeClose = killTreePids.length;
    await assert.rejects(
      () => server.close(),
      (err) => err?.code === 'CHILD_STOP_FAILED',
    );
    assert.equal(killTreePids.length, killsBeforeClose + 1, 'close() 必须仍持有旧句柄并再次尝试停止');
    assert.equal(killTreePids.at(-1), 83001);
    assert.equal(fs.existsSync(savedSourceDir), true, '停止失败时严禁删除仍在使用的源码目录');
    assert.equal(fs.existsSync(savedTestRoot), true, '停止失败时严禁删除仍在使用的隔离数据目录');
    assert.equal(fs.lstatSync(savedNmLink).isSymbolicLink(), true, '停止失败时严禁摘除仍在使用的依赖联接');

    // 3. 进程允许退出后，再次 close() 应确认退出并彻底清理全部临时目录
    allowExitNow = true;
    await server.close();
    assert.equal(fs.existsSync(savedSourceDir), false, '确认退出后源码临时目录应被清理');
    assert.equal(fs.existsSync(savedTestRoot), false, '确认退出后隔离数据目录应被清理');
    // 原合成仓库 node_modules 完好无损
    assert.equal(
      fs.readFileSync(path.join(synthRepo, 'node_modules', 'sentinel-pkg', 'index.js'), 'utf8').includes('MUST_SURVIVE'),
      true,
    );
  });
});

test('P3-3 restart 与 close 并发（停止旧实例期间触发 close）：绝不丢句柄、绝不启动新实例、彻底清理目录', async () => {
  await withTempSandbox('shinian-test-p3-race1-', async (sandboxDir) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: false });
    let spawnCount = 0;
    let latestSpawn = null;
    const alivePids = new Set();

    const server = await startIsolatedWeb(0, {}, {
      repoRoot: synthRepo,
      sourceEnv: makePoisonedSourceEnv(),
      _hooks: {
        allocatePortFn: async () => 46200 + spawnCount,
        spawnFn(cmd, args, opts) {
          spawnCount += 1;
          const child = createMockChild(84000 + spawnCount, {
            exitOnKill: true,
            killDelayMs: 90,
          });
          alivePids.add(child.pid);
          child.once('exit', () => alivePids.delete(child.pid));
          latestSpawn = { cmd, args, options: opts, child };
          return child;
        },
        fetchFn: makeMatchingFetch(() => latestSpawn),
        isPidAliveFn: (pid) => alivePids.has(pid),
        killTreeFn: () => {},
        gracefulTimeoutMs: 500,
        forceTimeoutMs: 200,
      },
    });

    const savedSourceDir = server.sourceDir;
    const savedTestRoot = server.testRoot;

    // 触发 restart（开始等待 child1 90ms 退出），同时并发触发第二次 restart（应被拒）和 close()
    const pRestart = server.restart();
    await assert.rejects(() => server.restart(), /并发重启/);
    const pClose = new Promise((resolve) => setTimeout(resolve, 20)).then(() => server.close());

    await assert.rejects(() => pRestart, /关闭|中止/);
    await pClose;

    assert.equal(spawnCount, 1, 'close 并发中断 restart 后绝不能再启动第二实例');
    assert.equal(alivePids.size, 0, '旧进程必须已确认退出');
    assert.equal(fs.existsSync(savedSourceDir), false);
    assert.equal(fs.existsSync(savedTestRoot), false);
  });
});

test('P3-4 restart 与 close 并发（新实例刚 spawn 轮询期间触发 close）：新实例句柄零丢失并被安全停止', async () => {
  await withTempSandbox('shinian-test-p3-race2-', async (sandboxDir) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: false });
    let spawnCount = 0;
    let latestSpawn = null;
    const spawnedChildren = [];
    const alivePids = new Set();
    let triggerCloseDuringSecondSpawn = null;

    const server = await startIsolatedWeb(0, {}, {
      repoRoot: synthRepo,
      sourceEnv: makePoisonedSourceEnv(),
      _hooks: {
        allocatePortFn: async () => 46300 + spawnCount,
        spawnFn(cmd, args, opts) {
          spawnCount += 1;
          const child = createMockChild(85000 + spawnCount, {
            exitOnKill: true,
            killDelayMs: 15,
          });
          alivePids.add(child.pid);
          child.once('exit', () => alivePids.delete(child.pid));
          spawnedChildren.push(child);
          latestSpawn = { cmd, args, options: opts, child };
          return child;
        },
        fetchFn: makeMatchingFetch(() => latestSpawn, {
          delayMs: 120,
          onRequest() {
            if (spawnCount === 2 && triggerCloseDuringSecondSpawn) {
              const fn = triggerCloseDuringSecondSpawn;
              triggerCloseDuringSecondSpawn = null;
              fn();
            }
          },
        }),
        isPidAliveFn: (pid) => alivePids.has(pid),
        killTreeFn: () => {},
        gracefulTimeoutMs: 400,
        forceTimeoutMs: 200,
      },
    });

    const savedSourceDir = server.sourceDir;
    const savedTestRoot = server.testRoot;

    let closePromise = null;
    triggerCloseDuringSecondSpawn = () => {
      closePromise = server.close();
    };

    const pRestart = server.restart();
    await assert.rejects(() => pRestart, /关闭|中止/);
    assert.ok(closePromise, '预期在第 2 个实例就绪轮询期间触发了并发 close()');
    await closePromise;

    assert.equal(spawnCount, 2);
    assert.equal(spawnedChildren.length, 2);
    assert.equal(spawnedChildren[0].exitCode !== null || spawnedChildren[0].signalCode !== null, true);
    assert.equal(spawnedChildren[1].exitCode !== null || spawnedChildren[1].signalCode !== null, true, '新实例句柄不得丢失，必须被停止');
    assert.equal(alivePids.size, 0, '不得残留任何孤儿进程');
    assert.equal(fs.existsSync(savedSourceDir), false);
    assert.equal(fs.existsSync(savedTestRoot), false);
  });
  // 验证正常 restart() 更新 pid/port/instanceId 并释放旧句柄后可完整 close
  await withTempSandbox('shinian-test-p3-restart-ok-', async (sandboxDir) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: false });
    let spawnCount = 0;
    let latestSpawn = null;
    const alivePids = new Set();

    const server = await startIsolatedWeb(0, {}, {
      repoRoot: synthRepo,
      sourceEnv: makePoisonedSourceEnv(),
      _hooks: {
        allocatePortFn: async () => 46350 + spawnCount,
        spawnFn(cmd, args, opts) {
          spawnCount += 1;
          const child = createMockChild(85500 + spawnCount, { exitOnKill: true, killDelayMs: 10 });
          alivePids.add(child.pid);
          child.once('exit', () => alivePids.delete(child.pid));
          latestSpawn = { cmd, args, options: opts, child };
          return child;
        },
        fetchFn: makeMatchingFetch(() => latestSpawn),
        isPidAliveFn: (pid) => alivePids.has(pid),
        killTreeFn: () => {},
      },
    });

    const before = { pid: server.pid, port: server.port, instanceId: server.instanceId };
    await server.restart();
    assert.notEqual(server.pid, before.pid);
    assert.notEqual(server.port, before.port);
    assert.notEqual(server.instanceId, before.instanceId);
    assert.equal(alivePids.has(before.pid), false);
    assert.equal(alivePids.has(server.pid), true);

    const savedSourceDir = server.sourceDir;
    const savedTestRoot = server.testRoot;
    await server.close();
    assert.equal(alivePids.size, 0);
    assert.equal(fs.existsSync(savedSourceDir), false);
    assert.equal(fs.existsSync(savedTestRoot), false);
  });
});
