/**
 * isolatedWeb.mjs 子进程生命周期、PID 复用防护与 restart/close 并发竞态验证套件。
 *
 * 严格无副作用：仅操作平台批准临时锚点内新建的合成目录与模拟子进程，绝不读写仓库真实数据库。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  DYNAMIC_LOOPBACK_PORT_MAX,
  DYNAMIC_LOOPBACK_PORT_MIN,
  SERVER_READY_LINE_PREFIX,
  allocateLoopbackPort,
  resolveApprovedScreenshotDir,
  startIsolatedWeb,
  stopChildTree,
} from '../../scripts/lib/isolatedWeb.mjs';
import { TestIsolationError } from '../../scripts/lib/testIsolation.mjs';
import { listenForHttp } from '../../src/core/loopbackHttp';
import {
  WORKTREE_ROOT,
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

// ============================================================================
// 问题 6：回环高位安全端口、PORT=0 无 TOCTOU 握手、截图目录边界、spawn error 与关闭重试
// ============================================================================

test('P6-1 allocateLoopbackPort 与 listenForHttp 仅使用 IANA [49152, 65535] 安全动态端口且正确处理占用重试', async () => {
  // 1. allocateLoopbackPort 多次分配全部位于 [49152, 65535]，彻底避开 Chrome/Fetch 封禁端口
  for (let i = 0; i < 6; i += 1) {
    const port = await allocateLoopbackPort();
    assert.equal(Number.isInteger(port), true);
    assert.equal(
      port >= DYNAMIC_LOOPBACK_PORT_MIN && port <= DYNAMIC_LOOPBACK_PORT_MAX,
      true,
      `分配端口 ${port} 必须落在 [${DYNAMIC_LOOPBACK_PORT_MIN}, ${DYNAMIC_LOOPBACK_PORT_MAX}]`,
    );
  }

  // 2. listenForHttp(127.0.0.1, 0) 遇 EADDRINUSE 重试并最终绑定在 IANA 动态区间
  const triedPorts = [];
  await listenForHttp('127.0.0.1', 0, async ({ host, port }) => {
    assert.equal(host, '127.0.0.1');
    triedPorts.push(port);
    if (triedPorts.length < 3) {
      const err = new Error('in use');
      err.code = 'EADDRINUSE';
      throw err;
    }
  });
  assert.equal(triedPorts.length, 3);
  for (const p of triedPorts) {
    assert.equal(p >= DYNAMIC_LOOPBACK_PORT_MIN && p <= DYNAMIC_LOOPBACK_PORT_MAX, true);
  }

  // 3. 显式端口绝不改写且遇 EADDRINUSE 不重试
  let explicitAttempts = 0;
  await assert.rejects(
    () => listenForHttp('127.0.0.1', 39001, async ({ port }) => {
      explicitAttempts += 1;
      assert.equal(port, 39001);
      const err = new Error('in use');
      err.code = 'EADDRINUSE';
      throw err;
    }),
    (err) => err?.code === 'EADDRINUSE',
  );
  assert.equal(explicitAttempts, 1);
});

test('P6-2 startIsolatedWeb(0) 默认传 PORT=0 并通过 SHINIAN_TEST_READY 无 TOCTOU 握手获取真实高位端口', async () => {
  await withTempSandbox('shinian-test-p6-directbind-', async (sandboxDir) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: false });
    let spawnCount = 0;
    let latestSpawn = null;
    const alivePids = new Set();

    const server = await startIsolatedWeb(0, {}, {
      repoRoot: synthRepo,
      sourceEnv: makePoisonedSourceEnv(),
      _hooks: {
        // 故意不注入 allocatePortFn，走真实 PORT=0 直绑 + SHINIAN_TEST_READY 握手路径
        spawnFn(cmd, args, opts) {
          spawnCount += 1;
          const actualPort = 51200 + spawnCount;
          assert.equal(opts.env.PORT, '0', '默认应向子进程传入 PORT=0 消除先占后放 TOCTOU');
          assert.equal(opts.env.HOST, '127.0.0.1');
          const child = createMockChild(88100 + spawnCount, { exitOnKill: true });
          alivePids.add(child.pid);
          child.once('exit', () => alivePids.delete(child.pid));
          latestSpawn = { cmd, args, options: opts, child, actualPort };
          setTimeout(() => {
            child.stdout.emit(
              'data',
              Buffer.from(
                `${SERVER_READY_LINE_PREFIX}${JSON.stringify({
                  port: actualPort,
                  pid: child.pid,
                  instanceId: opts.env.SHINIAN_TEST_INSTANCE_ID,
                })}\n`,
              ),
            );
          }, 15).unref?.();
          return child;
        },
        async fetchFn(url, init) {
          const rec = latestSpawn;
          const parsedUrl = new URL(url);
          assert.equal(Number(parsedUrl.port), rec.actualPort);
          const env = rec.options.env;
          const { createHash } = await import('node:crypto');
          const rootHash = createHash('sha256').update(env.SHINIAN_TEST_ROOT, 'utf8').digest('hex');
          return {
            ok: true,
            status: 200,
            async json() {
              return {
                ok: true,
                service: 'shinian-test-server',
                pid: rec.child.pid,
                instanceId: env.SHINIAN_TEST_INSTANCE_ID,
                port: rec.actualPort,
                testRootSha256: rootHash,
              };
            },
          };
        },
        isPidAliveFn: (pid) => alivePids.has(pid),
        killTreeFn: () => {},
        readyPollIntervalMs: 15,
      },
    });

    try {
      assert.equal(server.port, 51201);
      assert.equal(server.base, 'http://127.0.0.1:51201');
      await server.restart();
      assert.equal(server.port, 51202);
      assert.equal(server.base, 'http://127.0.0.1:51202');
    } finally {
      await server.close();
    }

    // 负向验证：若子进程上报 Chrome 不安全低端口（如 6000），必须拒绝并安全清理目录
    let unsafeLatest = null;
    await assert.rejects(
      () => startIsolatedWeb(0, {}, {
        repoRoot: synthRepo,
        sourceEnv: makePoisonedSourceEnv(),
        _hooks: {
          spawnFn(cmd, args, opts) {
            const child = createMockChild(88201, { exitOnKill: true });
            alivePids.add(child.pid);
            child.once('exit', () => alivePids.delete(child.pid));
            unsafeLatest = { cmd, args, options: opts, child };
            setTimeout(() => {
              child.stdout.emit(
                'data',
                Buffer.from(
                  `${SERVER_READY_LINE_PREFIX}${JSON.stringify({
                    port: 6000,
                    pid: child.pid,
                    instanceId: opts.env.SHINIAN_TEST_INSTANCE_ID,
                  })}\n`,
                ),
              );
            }, 10).unref?.();
            return child;
          },
          fetchFn: makeMatchingFetch(() => unsafeLatest),
          isPidAliveFn: (pid) => alivePids.has(pid),
          killTreeFn: () => {},
          readyPollIntervalMs: 15,
        },
      }),
      /IANA 安全动态区间/,
    );
    assert.equal(alivePids.size, 0);
  });
});

test('P6-3 SHINIAN_E2E_SCREENSHOT_DIR 安全边界：只读校验拒绝仓库/联接/越界/锚点根，绝不在启动前建目录', async () => {
  await withTempSandbox('shinian-test-p6-shots-', (sandboxDir, approvedBase) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: false });
    const env = makePoisonedSourceEnv();

    // 1. 未设置返回 null
    assert.equal(resolveApprovedScreenshotDir(undefined, { sourceEnv: env, repoRoot: synthRepo }), null);
    assert.equal(resolveApprovedScreenshotDir('', { sourceEnv: env, repoRoot: synthRepo }), null);

    // 2. 合法批准临时锚点内子目录：只读返回且不提前建目录
    const validShotDir = path.join(sandboxDir, 'valid-shots', 'nested');
    const resolved = resolveApprovedScreenshotDir(validShotDir, { sourceEnv: env, repoRoot: synthRepo });
    assert.equal(resolved.dir, validShotDir);
    assert.equal(fs.existsSync(validShotDir), false, 'resolveApprovedScreenshotDir 必须纯只读不提前建目录');

    // 3. 拒绝仓库内部、默认保护路径、.. 穿越、前后空白、直接指向临时根本身与目录联接
    const linkDir = path.join(sandboxDir, 'linked-shots');
    fs.symlinkSync(synthRepo, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    for (const badPath of [
      synthRepo,
      path.join(synthRepo, 'shots'),
      path.join(synthRepo, 'db', 'shots'),
      path.join(WORKTREE_ROOT, 'output', 'shots'),
      approvedBase,
      path.join(path.parse(approvedBase).root, 'outside-approved-anchor-shots'),
      `${sandboxDir}${path.sep}..${path.sep}escape-shots`,
      ` ${validShotDir} `,
      linkDir,
    ]) {
      assert.throws(
        () => resolveApprovedScreenshotDir(badPath, { sourceEnv: env, repoRoot: synthRepo }),
        TestIsolationError,
        `非法截图路径应被拒绝: ${badPath}`,
      );
    }

    // 4. 静态核验 e2e_schedule_diary.mjs 不再使用未校验的 fs.mkdirSync(screenshotDir)
    const e2eSource = fs.readFileSync(path.join(WORKTREE_ROOT, 'scripts', 'e2e_schedule_diary.mjs'), 'utf8');
    assert.equal(e2eSource.includes('fs.mkdirSync(screenshotDir'), false);
    assert.match(e2eSource, /resolveApprovedScreenshotDir\(/);
    assert.match(e2eSource, /mkdirChainSafe\('E2E 截图输出目录'/);
  });
});

test('P6-4 spawn error 不崩溃并清理目录、trackExternalChild 随 close 停止、preserveDirs 允许二次 close 清理', async () => {
  await withTempSandbox('shinian-test-p6-robust-', async (sandboxDir) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: false });
    const exclusiveTempDir = path.join(sandboxDir, 'exclusive-spawn-err');
    fs.mkdirSync(exclusiveTempDir, { recursive: true });

    // 场景 A：spawn 立即触发 'error'（无有效 PID）-> 不抛未捕获异常且零残留目录
    await assert.rejects(
      () => startIsolatedWeb(0, {}, {
        repoRoot: synthRepo,
        sourceEnv: makePoisonedSourceEnv({ TEMP: exclusiveTempDir, TMP: exclusiveTempDir, TMPDIR: exclusiveTempDir }),
        _hooks: {
          allocatePortFn: async () => 52001,
          spawnFn() {
            const child = createMockChild(undefined, { exitOnKill: true });
            child.pid = undefined;
            setTimeout(() => {
              const err = new Error('spawn ENOENT');
              err.code = 'ENOENT';
              child.emit('error', err);
            }, 10).unref?.();
            return child;
          },
          fetchFn: async () => { throw new Error('unreachable'); },
          isPidAliveFn: () => false,
          killTreeFn: () => {},
          readyPollIntervalMs: 15,
        },
      }),
      /spawn ENOENT/,
    );
    assert.deepEqual(fs.readdirSync(exclusiveTempDir), [], 'spawn error 失败后必须彻底清理全部临时目录');

    // 场景 B：trackExternalChild 纳入外部浏览器子进程 + preserveDirs=true 后允许二次 close 清理目录
    let latestSpawn = null;
    const alivePids = new Set();
    const server = await startIsolatedWeb(0, {}, {
      repoRoot: synthRepo,
      sourceEnv: makePoisonedSourceEnv(),
      _hooks: {
        allocatePortFn: async () => 52002,
        spawnFn(cmd, args, opts) {
          const child = createMockChild(89001, { exitOnKill: true });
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

    const mockBrowser = createMockChild(89002, { exitOnKill: true });
    alivePids.add(mockBrowser.pid);
    mockBrowser.once('exit', () => alivePids.delete(mockBrowser.pid));
    server.trackExternalChild(mockBrowser);

    const savedSourceDir = server.sourceDir;
    const savedTestRoot = server.testRoot;

    // 第一次 close({ preserveDirs: true }) 停止服务端与跟踪的浏览器子进程，保留目录
    await server.close({ preserveDirs: true });
    assert.equal(alivePids.size, 0, 'close 必须同时停止服务端和已跟踪外部浏览器子进程');
    assert.equal(fs.existsSync(savedSourceDir), true);
    assert.equal(fs.existsSync(savedTestRoot), true);

    // 第二次 close() 应允许重试并彻底删除临时目录
    await server.close();
    assert.equal(fs.existsSync(savedSourceDir), false);
    assert.equal(fs.existsSync(savedTestRoot), false);
  });
});
