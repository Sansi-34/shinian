// 本地浏览器回归专用隔离启动器（主入口与实例生命周期编排）。
// 约束与权限边界：
//  1. 每次启动与重启均动态分配本地回环端口（127.0.0.1:0），并通过 /__test/instance
//     严格核验 ok / service / pid / instanceId / port / testRootSha256；
//  2. 使用两个独立独占临时目录：纯源码临时副本（SOURCE_ROOT）与合成数据根（DATA_ROOT）；
//     纯源码复制过滤、祖先链防联接校验与 node_modules 联接边界见 isolatedWebSourceCopy.mjs；
//  3. 外部测试根拒绝、平台批准临时基目录校验与三类子进程最小环境白名单见 isolatedWebEnv.mjs；
//  4. 进程存活核验、PID 复用防护停止与回环端口分配见 isolatedWebProcess.mjs；
//  5. restart 与 close 并发时通过统一句柄集合、停止去重与生命周期中止信号协同，杜绝句柄丢失与孤儿进程。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  TestIsolationError,
  assertNoSymlinkOrJunctionInChain,
  buildCleanEnv,
  mkdirChainSafe,
  resolveVerifiedChildPath,
} from './testIsolation.mjs';
import {
  DEFAULT_REQUIRED_SOURCE_ANCHORS,
  NODE_MODULES_LINK_BOUNDARY,
  assertSourceCopyClean,
  attachSharedNodeModulesLink,
  classifySourceCopyEntry,
  createPureSourceCopy,
  realpathNative,
  removeNodeModulesLinkStrict,
  removeTempDirStrict,
  resolveRepoNodeModulesDir,
} from './isolatedWebSourceCopy.mjs';
import {
  ALLOWED_EXTRA_ENV_KEYS,
  approvedTempAnchorPaths,
  assertNoInheritedExternalTestRoot,
  buildIsolatedBrowserEnv,
  buildIsolatedCleanupEnv,
  buildIsolatedServerEnv,
  resolveApprovedScreenshotDir,
  resolveApprovedTempBase,
  validateExtraEnv,
} from './isolatedWebEnv.mjs';
import {
  DYNAMIC_LOOPBACK_PORT_MAX,
  DYNAMIC_LOOPBACK_PORT_MIN,
  SERVER_READY_LINE_PREFIX,
  allocateLoopbackPort,
  createServerProcessGroup,
  isHandleExited,
  isPidAlive,
  killProcessTreeSync,
  normalizeRequestedPort,
  parseServerReadyLine,
  sleep,
  stopChildTree,
} from './isolatedWebProcess.mjs';

export {
  ALLOWED_EXTRA_ENV_KEYS,
  DEFAULT_REQUIRED_SOURCE_ANCHORS,
  DYNAMIC_LOOPBACK_PORT_MAX,
  DYNAMIC_LOOPBACK_PORT_MIN,
  NODE_MODULES_LINK_BOUNDARY,
  SERVER_READY_LINE_PREFIX,
  allocateLoopbackPort,
  approvedTempAnchorPaths,
  assertNoInheritedExternalTestRoot,
  assertSourceCopyClean,
  buildIsolatedBrowserEnv,
  buildIsolatedCleanupEnv,
  buildIsolatedServerEnv,
  classifySourceCopyEntry,
  createPureSourceCopy,
  isPidAlive,
  killProcessTreeSync,
  parseServerReadyLine,
  resolveApprovedScreenshotDir,
  resolveApprovedTempBase,
  resolveRepoNodeModulesDir,
  stopChildTree,
  validateExtraEnv,
};

const DEFAULT_REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const DATA_DIR_PREFIX = 'shinian-e2e-data-';
const SOURCE_DIR_PREFIX = 'shinian-e2e-src-';

/**
 * 启动基于纯源码临时副本与独占数据目录的隔离 Web 服务实例。
 *
 * 参数：`port = 0`（传 0 / undefined 动态分配本地回环端口；兼容既有正整数调用）。
 * 每次 `restart()` 均重新动态分配本地回环端口并重新核验 `/__test/instance` 全部字段。
 */
export async function startIsolatedWeb(port = 0, extraEnv = {}, options = {}) {
  const sourceEnv = options.sourceEnv ?? process.env;
  const hooks = options._hooks ?? {};
  const spawnFn = hooks.spawnFn ?? spawn;
  const fetchFn = hooks.fetchFn ?? fetch;
  const isPidAliveFn = hooks.isPidAliveFn ?? isPidAlive;
  const killTreeFn = hooks.killTreeFn ?? killProcessTreeSync;
  const allocatePortFn = hooks.allocatePortFn ?? allocateLoopbackPort;
  const gracefulTimeoutMs = hooks.gracefulTimeoutMs ?? 4000;
  const forceTimeoutMs = hooks.forceTimeoutMs ?? 3000;
  const verifyTimeoutMs = hooks.verifyTimeoutMs ?? 500;
  const readyPollIntervalMs = hooks.readyPollIntervalMs ?? 200;
  const readyPollMaxAttempts = hooks.readyPollMaxAttempts ?? 80;

  // 零副作用前置门禁：任何目录创建之前先完成参数校验、外部测试根拒绝、仓库根祖先联接校验与可信临时基目录校验
  const initialRequestedPort = normalizeRequestedPort(port);
  validateExtraEnv(extraEnv);
  assertNoInheritedExternalTestRoot(sourceEnv);
  const repoRoot = assertNoSymlinkOrJunctionInChain('仓库根目录 repoRoot', options.repoRoot ?? DEFAULT_REPO_ROOT);
  const tempBase = resolveApprovedTempBase({ sourceEnv, repoRoot });

  let dataRoot = null;
  let sourceRoot = null;
  let serverTmpDir = null;
  let browserTmpDir = null;
  let browserUserDataDir = null;
  let nodeModulesLinkInfo = null;
  let envIsolationReport = null;

  const activeChildren = new Set();
  const externalChildren = new Set();
  const ownedGroups = new WeakMap();
  const useServerGroup = process.platform !== 'win32' && spawnFn === spawn;
  const stoppingPromises = new WeakMap();
  let currentChild = null;
  let closed = false;
  let closing = false;
  let closePromise = null;
  let restartPromise = null;
  const lifecycleAbort = new AbortController();

  let state = {
    port: 0,
    base: '',
    pid: null,
    instanceId: null,
  };
  let latestLogs = '';

  function hasLiveProcess(target) {
    const pid = target?.pid;
    return (Number.isInteger(pid) && pid > 0 && isPidAliveFn(pid)) || Boolean(ownedGroups.get(target)?.isAlive());
  }

  function buildCleanupEnvForRun() {
    const hasServerTmp = Boolean(serverTmpDir && fs.existsSync(serverTmpDir));
    const tmpTarget = hasServerTmp ? serverTmpDir : tempBase;
    const testRootTarget = hasServerTmp ? dataRoot : null;
    return buildIsolatedCleanupEnv({
      sourceEnv,
      tmpDir: tmpTarget,
      testRoot: testRootTarget,
    }).env;
  }

  function stopSingleTrackedChild(targetChild) {
    if (!targetChild) return Promise.resolve({ stopped: true, alreadyExited: true, pid: null });
    const existing = stoppingPromises.get(targetChild);
    if (existing) return existing;

    const task = (async () => {
      try {
        const res = await stopChildTree(targetChild, {
          processGroup: ownedGroups.get(targetChild),
          env: buildCleanupEnvForRun(),
          isPidAliveFn,
          killTreeFn,
          gracefulTimeoutMs,
          forceTimeoutMs,
          verifyTimeoutMs,
        });
        activeChildren.delete(targetChild);
        externalChildren.delete(targetChild);
        if (currentChild === targetChild) currentChild = null;
        return res;
      } finally {
        stoppingPromises.delete(targetChild);
      }
    })();

    stoppingPromises.set(targetChild, task);
    return task;
  }

  async function stopAllTrackedChildren({ includeExternal = false } = {}) {
    const snapshot = includeExternal
      ? [...activeChildren, ...externalChildren]
      : Array.from(activeChildren);
    const errors = [];
    for (const target of snapshot) {
      try {
        await stopSingleTrackedChild(target);
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, '未能确认全部隔离测试服务子进程退出');
  }

  function hasAnyLiveTrackedChildSync({ includeExternal = false } = {}) {
    const targets = includeExternal
      ? [...activeChildren, ...externalChildren]
      : Array.from(activeChildren);
    for (const target of targets) {
      if (!isHandleExited(target) || hasLiveProcess(target)) {
        return true;
      }
    }
    return false;
  }

  function trackExternalChild(child) {
    if (!child || typeof child !== 'object') return;
    const pid = Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null;
    if (isHandleExited(child) && (pid === null || !isPidAliveFn(pid))) return;
    externalChildren.add(child);
    child.once?.('exit', () => {
      const currentPid = Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null;
      if (currentPid === null || !isPidAliveFn(currentPid)) {
        externalChildren.delete(child);
      }
    });
    child.once?.('error', () => {
      const currentPid = Number.isInteger(child?.pid) && child.pid > 0 ? child.pid : null;
      if (currentPid === null || !isPidAliveFn(currentPid)) {
        externalChildren.delete(child);
      }
    });
  }

  function cleanupDirsSync() {
    if (activeChildren.size > 0 || externalChildren.size > 0 || hasAnyLiveTrackedChildSync({ includeExternal: true })) {
      throw new Error('仍有未确认退出的测试服务或关联浏览器子进程，禁止删除仍在使用的临时目录。');
    }
    const errors = [];
    if (nodeModulesLinkInfo) {
      try {
        removeNodeModulesLinkStrict(nodeModulesLinkInfo.linkPath);
        nodeModulesLinkInfo = null;
      } catch (err) {
        errors.push(err);
      }
    }
    if (sourceRoot && !nodeModulesLinkInfo) {
      try {
        removeTempDirStrict(sourceRoot, tempBase, SOURCE_DIR_PREFIX);
        sourceRoot = null;
      } catch (err) {
        errors.push(err);
      }
    }
    if (dataRoot) {
      try {
        removeTempDirStrict(dataRoot, tempBase, DATA_DIR_PREFIX);
        dataRoot = null;
        serverTmpDir = null;
        browserTmpDir = null;
        browserUserDataDir = null;
      } catch (err) {
        errors.push(err);
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, '清理隔离临时目录失败');
    }
  }

  function onProcessExit() {
    let cleanEnv = null;
    for (const target of [...activeChildren, ...externalChildren]) {
      const pid = Number.isInteger(target?.pid) && target.pid > 0 ? target.pid : null;
      // 仅在句柄尚未退出时允许按 PID 强杀进程树；
      // 句柄已退出但原 PID 仍存活时可能已发生 PID 复用，禁止仅凭 PID 强杀，且保留在跟踪集合中阻止删除目录。
      if (!isHandleExited(target) && pid !== null) {
        if (!cleanEnv) {
          try {
            cleanEnv = buildCleanupEnvForRun();
          } catch {
            cleanEnv = buildCleanEnv({ sourceEnv, tmpDir: tempBase });
          }
        }
        killTreeFn(pid, { env: cleanEnv, timeoutMs: forceTimeoutMs, processGroup: ownedGroups.get(target) });
      }
      if (isHandleExited(target) && !hasLiveProcess(target)) {
        activeChildren.delete(target);
        externalChildren.delete(target);
      }
    }
    // 仅在确认所有跟踪子进程均已不再存活时才尝试清理目录，绝不删除仍在使用的目录或归属未明的目录
    if (activeChildren.size > 0 || externalChildren.size > 0 || hasAnyLiveTrackedChildSync({ includeExternal: true })) {
      return;
    }
    try {
      cleanupDirsSync();
    } catch {
      // process 'exit' 阶段仅尽最大努力兜底
    }
  }

  const onSignal = (signal) => {
    void close()
      .catch(() => undefined)
      .finally(() => {
        process.exit(signal === 'SIGINT' ? 130 : 143);
      });
  };

  function detachHandlers() {
    process.removeListener('exit', onProcessExit);
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }

  async function spawnAndVerifyInstance(requestedPort, prevInstance) {
    if (closed || closing || lifecycleAbort.signal.aborted) {
      throw new Error('隔离测试服务已关闭或正在关闭，拒绝启动新实例。');
    }
    if (activeChildren.size > 0 || hasAnyLiveTrackedChildSync()) {
      throw new Error('旧测试服务子进程尚未确认退出，禁止启动下一实例。');
    }

    // 默认 requestedPort === 0 且未注入自定义 allocatePortFn 时，传 PORT=0 由服务端内部
    // src/core/loopbackHttp.ts 直接在 IANA 动态区间 [49152, 65535] 绑定（零 TOCTOU 端口释放竞态），
    // 就绪后通过 stdout SHINIAN_TEST_READY 上报真实监听端口。
    const useChildDirectBind = requestedPort === 0 && typeof hooks.allocatePortFn !== 'function';
    let targetPort = useChildDirectBind
      ? null
      : requestedPort === 0
        ? await allocatePortFn()
        : requestedPort;
    if (closed || closing || lifecycleAbort.signal.aborted) {
      throw new Error('隔离测试服务在分配端口后已进入关闭流程，中止启动新实例。');
    }

    const envPort = useChildDirectBind ? 0 : targetPort;
    const instanceId = randomUUID();
    const rootHash = createHash('sha256').update(dataRoot, 'utf8').digest('hex');
    const dbPath = resolveVerifiedChildPath('SHINIAN_TENANT_DB', dataRoot, 'tenant.sqlite', {
      testRoot: dataRoot,
      repoRoot,
      kind: 'file',
    });
    const controlDbPath = resolveVerifiedChildPath('SHINIAN_CONTROL_DB', dataRoot, 'control.sqlite', {
      testRoot: dataRoot,
      repoRoot,
      kind: 'file',
    });
    const resourceDir = resolveVerifiedChildPath('SHINIAN_RESOURCE_DIR', dataRoot, 'resources', {
      testRoot: dataRoot,
      repoRoot,
      kind: 'dir',
    });
    const backupDir = resolveVerifiedChildPath('SHINIAN_BACKUP_DIR', dataRoot, 'backups', {
      testRoot: dataRoot,
      repoRoot,
      kind: 'dir',
    });
    const keyPath = resolveVerifiedChildPath('SHINIAN_MASTER_KEY_FILE', dataRoot, 'master.key', {
      testRoot: dataRoot,
      repoRoot,
      kind: 'file',
    });
    const serverEntry = path.join(sourceRoot, 'src', 'server', 'index.ts');

    const { env: serverEnv, report } = buildIsolatedServerEnv({
      sourceEnv,
      extraEnv,
      tmpDir: serverTmpDir,
      dataRoot,
      port: envPort,
      instanceId,
      dbPath,
      controlDbPath,
      resourceDir,
      backupDir,
      keyPath,
    });
    envIsolationReport = report;

    let instanceLogs = '';
    latestLogs = '';
    let stdoutRemainder = '';
    let spawnError = null;
    let readyProtocolError = null;
    const spawned = spawnFn(process.execPath, ['--import', 'tsx', serverEntry], {
      cwd: sourceRoot,
      detached: useServerGroup,
      windowsHide: true,
      env: serverEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    // 立即注册句柄到统一跟踪集合，防止并发 close() 丢失句柄；并监听 'error' 避免未捕获异常
    activeChildren.add(spawned);
    if (useServerGroup) {
      const group = createServerProcessGroup(spawned, process.kill.bind(process));
      if (group) ownedGroups.set(spawned, group);
    }
    currentChild = spawned;
    spawned.once?.('error', (err) => {
      spawnError = err;
      if (!Number.isInteger(spawned?.pid) || spawned.pid <= 0 || (isHandleExited(spawned) && !hasLiveProcess(spawned))) {
        activeChildren.delete(spawned);
        if (currentChild === spawned) currentChild = null;
      }
    });
    spawned.once?.('exit', () => {
      if (!hasLiveProcess(spawned)) {
        activeChildren.delete(spawned);
        if (currentChild === spawned) currentChild = null;
      }
    });

    const consumeReadyLine = (line) => {
      if (!useChildDirectBind || targetPort !== null || readyProtocolError !== null) return;
      const parsed = parseServerReadyLine(line, {
        expectedInstanceId: instanceId,
        expectedPid: spawned.pid ?? null,
      });
      if (!parsed) return;
      if (parsed.port < DYNAMIC_LOOPBACK_PORT_MIN || parsed.port > DYNAMIC_LOOPBACK_PORT_MAX) {
        readyProtocolError = new Error(
          `测试服务上报端口不在 IANA 安全动态区间 [${DYNAMIC_LOOPBACK_PORT_MIN}, ${DYNAMIC_LOOPBACK_PORT_MAX}] 内（port=${parsed.port}），拒绝继续。`,
        );
        return;
      }
      targetPort = parsed.port;
    };

    spawned.stdout?.on('data', (chunk) => {
      const text = chunk.toString();
      instanceLogs += text;
      latestLogs = instanceLogs;
      if (useChildDirectBind && targetPort === null) {
        stdoutRemainder += text;
        const lines = stdoutRemainder.split(/\r?\n/);
        stdoutRemainder = lines.pop() ?? '';
        for (const line of lines) consumeReadyLine(line);
        if (stdoutRemainder) consumeReadyLine(stdoutRemainder);
      }
    });
    spawned.stderr?.on('data', (chunk) => {
      const text = chunk.toString();
      instanceLogs += text;
      latestLogs = instanceLogs;
    });

    try {
      for (let i = 0; i < readyPollMaxAttempts; i += 1) {
        if (spawnError) throw spawnError;
        if (readyProtocolError) throw readyProtocolError;
        if (closed || closing || lifecycleAbort.signal.aborted) {
          throw new Error('隔离测试服务在启动校验期间已进入关闭流程，中止启动。');
        }
        if (isHandleExited(spawned)) break;
        if (targetPort === null) {
          await sleep(readyPollIntervalMs, lifecycleAbort.signal);
          continue;
        }
        const targetBase = `http://127.0.0.1:${targetPort}`;
        let res;
        try {
          const timeoutSignal = AbortSignal.timeout(1000);
          const combinedSignal =
            typeof AbortSignal.any === 'function'
              ? AbortSignal.any([lifecycleAbort.signal, timeoutSignal])
              : timeoutSignal;
          res = await fetchFn(`${targetBase}/__test/instance`, {
            redirect: 'manual',
            signal: combinedSignal,
          });
        } catch {
          if (spawnError) throw spawnError;
          if (closed || closing || lifecycleAbort.signal.aborted) {
            throw new Error('隔离测试服务在启动等待期间已进入关闭流程，中止启动。');
          }
          await sleep(readyPollIntervalMs, lifecycleAbort.signal);
          continue;
        }
        const info = await res.json().catch(() => null);
        const identityMatched =
          res.ok
          && info?.ok === true
          && info.service === 'shinian-test-server'
          && info.pid === spawned.pid
          && info.instanceId === instanceId
          && info.port === targetPort
          && info.testRootSha256 === rootHash;
        if (!identityMatched) {
          throw new Error(
            `测试实例身份不符（port=${targetPort}，expectedPid=${spawned.pid}），拒绝继续。响应=${JSON.stringify(info)}`,
          );
        }
        if (prevInstance && (info.instanceId === prevInstance.instanceId || info.pid === prevInstance.pid)) {
          throw new Error(
            `重启后实例身份未更新（oldPid=${prevInstance.pid}, newPid=${info.pid}），拒绝继续。`,
          );
        }
        if (closed || closing || lifecycleAbort.signal.aborted) {
          throw new Error('隔离测试服务已进入关闭流程，拒绝发布刚就绪的新实例。');
        }
        state = {
          port: targetPort,
          base: targetBase,
          pid: spawned.pid,
          instanceId,
        };
        return;
      }
      if (spawnError) throw spawnError;
      if (readyProtocolError) throw readyProtocolError;
      throw new Error(`测试服务启动失败（port=${String(targetPort ?? envPort)}）：\n${instanceLogs}`);
    } catch (err) {
      if (spawnError && (!Number.isInteger(spawned?.pid) || spawned.pid <= 0)) {
        activeChildren.delete(spawned);
        if (currentChild === spawned) currentChild = null;
        throw err;
      }
      try {
        await stopSingleTrackedChild(spawned);
      } catch (stopErr) {
        throw new AggregateError(
          [err, stopErr],
          '测试服务启动失败且未能确认子进程退出，已保留句柄并禁止删除临时目录',
        );
      }
      throw err;
    }
  }

  function close(closeOptions = {}) {
    const preserveDirs = Boolean(closeOptions?.preserveDirs);
    if (closePromise) return closePromise;
    closing = true;
    closed = true;
    lifecycleAbort.abort();

    const run = (async () => {
      const errors = [];

      // 若存在并发进行中的 restart()，等待其感知关闭标志并安全退场（句柄全程保存在 activeChildren 中）
      if (restartPromise) {
        try {
          await restartPromise;
        } catch {
          // restart 被关闭中断或停止失败时，交由下方 stopAllTrackedChildren 统一复核全部句柄
        }
      }

      let stopFailed = false;
      try {
        await stopAllTrackedChildren({ includeExternal: true });
      } catch (err) {
        stopFailed = true;
        errors.push(err);
      }

      state = { port: 0, base: '', pid: null, instanceId: null };

      // 停止失败或仍有活跃子进程时，严禁删除仍在使用的临时目录！
      if (stopFailed || activeChildren.size > 0 || externalChildren.size > 0 || hasAnyLiveTrackedChildSync({ includeExternal: true })) {
        if (!stopFailed) {
          errors.push(
            new Error(
              `仍有 ${activeChildren.size + externalChildren.size} 个测试服务或关联子进程未确认退出，拒绝删除仍在使用的临时目录。`,
            ),
          );
        }
        // 允许调用方后续重试 close()，但保持 closed=true 持续禁止 restart()
        closing = false;
        closePromise = null;
        if (errors.length === 1) throw errors[0];
        throw new AggregateError(errors, '未能确认测试服务进程退出，已禁止删除临时目录');
      }

      if (!preserveDirs) {
        try {
          cleanupDirsSync();
        } catch (err) {
          errors.push(err);
        }
      }

      // 仅当全部子进程退出且全部目录已清理成功时移除兜底监听；
      // 若目录清理失败或 preserveDirs=true，允许后续重试 close() 并保留退出兜底。
      if (errors.length > 0 || preserveDirs) {
        closing = false;
        closePromise = null;
      } else {
        detachHandlers();
      }

      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, '关闭隔离测试服务并清理资源失败');
    })();

    closePromise = run;
    return run;
  }

  function getBrowserLaunchOptions(overrides = {}) {
    if (closed || closing || !dataRoot || !browserTmpDir || !browserUserDataDir) {
      throw new Error('隔离测试服务已关闭或未就绪，无法构造隔离浏览器启动配置。');
    }
    if ('env' in overrides && overrides.env !== undefined) {
      throw new TestIsolationError('禁止外部覆写浏览器隔离环境变量 env，请使用受控最小白名单环境。');
    }
    if ('userDataDir' in overrides && overrides.userDataDir !== undefined) {
      throw new TestIsolationError('禁止外部覆写浏览器 userDataDir，必须收敛在隔离数据根内。');
    }
    // Puppeteer 自身也会将选项转换为启动参数，不能只检查 args 后原样透传其余选项。
    if (Object.keys(overrides).some(key => !['headless', 'executablePath', 'args'].includes(key))) {
      throw new TestIsolationError('隔离浏览器只接受可执行文件路径、无头模式和受控启动参数。');
    }
    const { env: browserEnv } = buildIsolatedBrowserEnv({
      sourceEnv,
      tmpDir: browserTmpDir,
      testRoot: dataRoot,
    });
    const requiredArgs = ['--disable-background-networking', '--no-proxy-server'];
    // 参数也能设置用户目录、代理、扩展或请求打开本地文件。只允许重复已有的隔离参数。
    if (overrides.args !== undefined && (!Array.isArray(overrides.args) ||
        overrides.args.some(arg => !requiredArgs.includes(arg)))) {
      throw new TestIsolationError('浏览器参数与隔离启动配置不一致。');
    }
    return {
      ...overrides,
      env: browserEnv,
      userDataDir: browserUserDataDir,
      args: requiredArgs,
    };
  }

  try {
    dataRoot = realpathNative(fs.mkdtempSync(path.join(tempBase, DATA_DIR_PREFIX)));
    sourceRoot = realpathNative(fs.mkdtempSync(path.join(tempBase, SOURCE_DIR_PREFIX)));

    mkdirChainSafe('隔离资源目录', path.join(dataRoot, 'resources'), { testRoot: dataRoot, repoRoot });
    mkdirChainSafe('隔离备份目录', path.join(dataRoot, 'backups'), { testRoot: dataRoot, repoRoot });
    serverTmpDir = mkdirChainSafe('服务隔离临时目录', path.join(dataRoot, 'tmp'), {
      testRoot: dataRoot,
      repoRoot,
    });
    browserTmpDir = mkdirChainSafe('浏览器隔离临时目录', path.join(dataRoot, 'browser-tmp'), {
      testRoot: dataRoot,
      repoRoot,
    });
    browserUserDataDir = mkdirChainSafe('浏览器隔离用户目录', path.join(dataRoot, 'browser-profile'), {
      testRoot: dataRoot,
      repoRoot,
    });

    const masterKeyPath = resolveVerifiedChildPath('SHINIAN_MASTER_KEY_FILE', dataRoot, 'master.key', {
      testRoot: dataRoot,
      repoRoot,
      kind: 'file',
    });
    fs.writeFileSync(masterKeyPath, randomBytes(32).toString('hex'), {
      flag: 'wx',
      mode: 0o600,
    });

    createPureSourceCopy(repoRoot, sourceRoot, {
      requiredFiles: options.requiredFiles,
      requiredDirs: options.requiredDirs,
      requiredSourceAnchors: options.requiredSourceAnchors,
    });
    nodeModulesLinkInfo = attachSharedNodeModulesLink(repoRoot, sourceRoot, {
      nodeModulesDir: options.nodeModulesDir,
    });

    process.once('exit', onProcessExit);
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    await spawnAndVerifyInstance(initialRequestedPort, null);

    return {
      get base() { return state.base; },
      get port() { return state.port; },
      get pid() { return state.pid; },
      get instanceId() { return state.instanceId; },
      get testRoot() { return dataRoot; },
      get sourceDir() { return sourceRoot; },
      get tmpDir() { return serverTmpDir; },
      get browserTmpDir() { return browserTmpDir; },
      get browserUserDataDir() { return browserUserDataDir; },
      get envIsolationReport() { return envIsolationReport ? { ...envIsolationReport } : null; },
      get nodeModulesBoundary() { return nodeModulesLinkInfo ? { ...nodeModulesLinkInfo } : null; },
      getLogs: () => latestLogs,
      getBrowserLaunchOptions,
      trackExternalChild,
      async restart() {
        if (closed || closing) {
          throw new Error('隔离测试服务已关闭或正在关闭，拒绝重启。');
        }
        if (restartPromise) {
          throw new Error('隔离测试服务已有进行中的重启操作，拒绝并发重启。');
        }
        const run = (async () => {
          const prev = { pid: state.pid, instanceId: state.instanceId, port: state.port };
          state = { port: 0, base: '', pid: null, instanceId: null };
          // 绝不在确认退出前丢弃 currentChild 或 activeChildren 句柄
          await stopAllTrackedChildren();
          if (activeChildren.size > 0 || hasAnyLiveTrackedChildSync()) {
            throw new Error('旧测试服务子进程尚未确认退出，禁止启动下一实例。');
          }
          if (closed || closing || lifecycleAbort.signal.aborted) {
            throw new Error('隔离测试服务在重启期间已进入关闭流程，中止启动下一实例。');
          }
          await spawnAndVerifyInstance(0, prev);
        })();
        restartPromise = run;
        try {
          await run;
        } finally {
          if (restartPromise === run) restartPromise = null;
        }
      },
      close,
    };
  } catch (err) {
    try {
      await close();
    } catch (cleanupErr) {
      console.error('[isolatedWeb] 启动失败后清理资源出错：', cleanupErr);
    }
    throw err;
  }
}
