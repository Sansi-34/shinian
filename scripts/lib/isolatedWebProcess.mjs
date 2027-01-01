// 本地浏览器回归隔离启动器 · 进程存活核验、PID 复用防护停止与回环端口安全管理。
import net from 'node:net';
import { randomInt } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { buildIsolatedCleanupEnv } from './isolatedWebEnv.mjs';

/** IANA 动态端口区间（49152..65535），全区间高于 WHATWG/Chrome 封禁端口上限（10080）。 */
export const DYNAMIC_LOOPBACK_PORT_MIN = 49_152;
export const DYNAMIC_LOOPBACK_PORT_MAX = 65_535;
export const SERVER_READY_LINE_PREFIX = 'SHINIAN_TEST_READY ';

export function sleep(ms, signal = null) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM 说明进程存在但无权发送信号，仍视为存活；ESRCH 表示已不存在
    return Boolean(err && err.code === 'EPERM');
  }
}

// 仅由启动器为自己以 detached 模式创建的 POSIX 服务建立。外部浏览器不推断组归属。
// 对已退出的组长只允许探测，不允许凭可能复用的进程号向整组发终止信号。
export function createServerProcessGroup(child, sendSignal) {
  const pid = child?.pid;
  if (!Number.isInteger(pid) || pid <= 1) return null;
  return {
    child,
    pid,
    isAlive() {
      try {
        sendSignal(-pid, 0);
        return true;
      } catch (err) {
        return err?.code !== 'ESRCH';
      }
    },
    signal(signal) {
      if (child.pid !== pid || isHandleExited(child)) return;
      try {
        sendSignal(-pid, signal);
      } catch {
        // 由停止流程再次核验组长和进程组是否均已退出。
      }
    },
  };
}

export function killProcessTreeSync(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  if (options.processGroup?.pid === pid) {
    options.processGroup.signal('SIGKILL');
    return;
  }
  const cleanEnv =
    options.env
    ?? buildIsolatedCleanupEnv({
      sourceEnv: options.sourceEnv ?? process.env,
      tmpDir: options.tmpDir ?? null,
      testRoot: options.testRoot ?? null,
    }).env;

  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        env: cleanEnv,
        stdio: 'ignore',
        windowsHide: true,
        timeout: options.timeoutMs ?? 5000,
      });
    } catch {
      // 进程可能已退出或拒绝终止；后续由 stopChildTree 严格核验是否真正退出
    }
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // 进程可能已退出；后续由 stopChildTree 严格核验
    }
  }
}

export function isHandleExited(child) {
  if (!child) return true;
  return (
    (child.exitCode !== null && child.exitCode !== undefined)
    || (child.signalCode !== null && child.signalCode !== undefined)
  );
}

function waitForChildExitEvent(child, timeoutMs) {
  if (!child || isHandleExited(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      child.removeListener?.('exit', onExit);
      child.removeListener?.('close', onExit);
    };
    const onExit = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(true);
    };
    child.once?.('exit', onExit);
    child.once?.('close', onExit);
    if (isHandleExited(child)) {
      onExit();
      return;
    }
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(isHandleExited(child));
    }, timeoutMs);
    timer.unref?.();
  });
}

/**
 * 停止子进程树并严格确认进程已退出。
 *
 * - 先尝试优雅终止，仅在子进程句柄仍未退出时才使用最小白名单环境调用进程树强杀；
 * - 句柄已退出时禁止仅凭 PID 强杀（防止 PID 复用误杀无关进程）；
 * - 若最终仍未确认退出或句柄已退出但原 PID 仍存活（无法确认归属），抛出 code='CHILD_STOP_FAILED'
 *   错误以阻止启动下一实例及删除临时目录。
 */
export async function stopChildTree(child, options = {}) {
  if (!child) {
    return { stopped: true, alreadyExited: true, pid: null };
  }
  const pid = Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
  const checkPidAlive = options.isPidAliveFn ?? isPidAlive;
  const group = options.processGroup?.child === child ? options.processGroup : null;
  const hasLiveProcess = () => (pid !== null && checkPidAlive(pid)) || Boolean(group?.isAlive());
  const killTree = options.killTreeFn ?? ((targetPid, killOpts) => killProcessTreeSync(targetPid, killOpts));
  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? 4000;
  const forceTimeoutMs = options.forceTimeoutMs ?? 3000;
  const verifyTimeoutMs = options.verifyTimeoutMs ?? 500;

  if (isHandleExited(child) && !hasLiveProcess()) {
    return { stopped: true, alreadyExited: true, pid };
  }

  // 阶段 1：仅在句柄尚未退出时尝试优雅终止
  if (!isHandleExited(child)) {
    const gracefulWait = waitForChildExitEvent(child, gracefulTimeoutMs);
    try {
      if (group) group.signal('SIGTERM');
      else child.kill?.();
    } catch {
      // 进程可能已退出
    }
    await gracefulWait;
  }

  // 阶段 2：仅在句柄仍未退出时，才允许使用最小白名单环境按 PID 强杀进程树；
  // 句柄已退出后禁止仅凭 PID 强杀，防止原 PID 已被 OS 复用给无关进程造成误杀。
  if (!isHandleExited(child)) {
    const cleanupEnv =
      options.env
      ?? buildIsolatedCleanupEnv({
        sourceEnv: options.sourceEnv ?? process.env,
        tmpDir: options.tmpDir ?? null,
        testRoot: options.testRoot ?? null,
      }).env;

    const forceWait = waitForChildExitEvent(child, forceTimeoutMs);
    if (pid !== null && !isHandleExited(child)) {
      killTree(pid, { env: cleanupEnv, timeoutMs: forceTimeoutMs, processGroup: group });
    }
    if (!isHandleExited(child) && typeof child.kill === 'function') {
      try {
        child.kill('SIGKILL');
      } catch {
        // 忽略重复终止异常
      }
    }
    await forceWait;
  }

  // 阶段 3：仅做只读短暂轮询确认 OS 进程表回收该 PID（绝不发起强杀）
  if (isHandleExited(child) && hasLiveProcess()) {
    const deadline = Date.now() + verifyTimeoutMs;
    while (Date.now() < deadline && hasLiveProcess()) {
      await sleep(50);
    }
  }

  // 最终确认：句柄未退出或句柄已退出但原 PID 仍存活（无法确认归属）均必须安全失败
  const handleExited = isHandleExited(child);
  const pidAlive = pid !== null ? checkPidAlive(pid) : false;
  const groupAlive = Boolean(group?.isAlive());
  if (!handleExited || pidAlive || groupAlive) {
    const pidOwnershipUncertain = handleExited && pidAlive;
    const err = new Error(
      groupAlive && handleExited
        ? '[isolatedWeb] 服务已退出但无法确认进程组全部退出，保留临时目录并停止重启。'
        : pidOwnershipUncertain
        ? `[isolatedWeb] 子进程句柄已退出但原 PID 仍存活，无法确认进程归属（可能发生 PID 复用），已禁止强杀并保留临时目录（pid=${String(pid)}, exitCode=${String(child.exitCode ?? null)}, signalCode=${String(child.signalCode ?? null)}）。`
        : `[isolatedWeb] 停止测试服务子进程超时，未能确认进程退出（pid=${String(pid)}, exitCode=${String(child.exitCode ?? null)}, signalCode=${String(child.signalCode ?? null)}, pidAlive=${String(pidAlive)}）；已禁止启动下一实例与删除仍在使用的目录。`,
    );
    err.code = 'CHILD_STOP_FAILED';
    err.pid = pid;
    err.stillRunning = !handleExited || groupAlive;
    err.groupAlive = groupAlive;
    err.pidOwnershipUncertain = pidOwnershipUncertain;
    throw err;
  }

  return { stopped: true, alreadyExited: false, pid };
}

/**
 * 解析隔离测试服务在 stdout 输出的结构化就绪通知（零磁盘写入），
 * 供 `PORT=0` 由服务端直接绑定（src/core/loopbackHttp.ts）后无 TOCTOU 竞态地获知实际监听端口。
 */
export function parseServerReadyLine(line, { expectedInstanceId = null, expectedPid = null } = {}) {
  if (typeof line !== 'string') return null;
  const idx = line.indexOf(SERVER_READY_LINE_PREFIX);
  if (idx === -1) return null;
  const payload = line.slice(idx + SERVER_READY_LINE_PREFIX.length).trim();
  if (!payload) return null;
  let parsed;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (!Number.isInteger(parsed.port) || parsed.port <= 0 || parsed.port > 65535) return null;
  if (expectedInstanceId !== null && parsed.instanceId !== expectedInstanceId) return null;
  if (expectedPid !== null && parsed.pid !== expectedPid) return null;
  return {
    port: parsed.port,
    pid: Number.isInteger(parsed.pid) ? parsed.pid : null,
    instanceId: typeof parsed.instanceId === 'string' ? parsed.instanceId : null,
  };
}

function tryProbeLoopbackPortOnce(candidatePort) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen({ host: '127.0.0.1', port: candidatePort }, () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
      probe.close((err) => {
        if (err) reject(err);
        else if (!Number.isInteger(port) || port <= 0) reject(new Error('未能分配有效的本地回环端口。'));
        else resolve(port);
      });
    });
  });
}

/**
 * 在 IANA 动态区间（49152..65535）内探测空闲回环端口，绝不落入 Chrome/Fetch 封禁端口。
 * 注意：正常隔离服务启动默认走 `PORT=0` 子进程直接绑定（src/core/loopbackHttp.ts），不经过探测-释放窗口。
 */
export async function allocateLoopbackPort({
  minPort = DYNAMIC_LOOPBACK_PORT_MIN,
  maxPort = DYNAMIC_LOOPBACK_PORT_MAX,
  maxAttempts = 16,
} = {}) {
  let lastError = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const candidate = randomInt(minPort, maxPort + 1);
    try {
      return await tryProbeLoopbackPortOnce(candidate);
    } catch (err) {
      lastError = err;
      const code = err?.code;
      if (code !== 'EADDRINUSE' && code !== 'EACCES') throw err;
    }
  }
  throw lastError ?? new Error('未能分配 IANA 动态区间内的空闲本地回环端口。');
}

export function normalizeRequestedPort(port) {
  if (port === undefined || port === null || port === 0) return 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`非法端口号：${String(port)}`);
  }
  return port;
}
