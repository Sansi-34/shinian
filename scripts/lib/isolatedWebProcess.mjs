// 本地浏览器回归隔离启动器 · 进程存活核验、PID 复用防护停止与回环端口动态分配。
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { buildIsolatedCleanupEnv } from './isolatedWebEnv.mjs';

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

export function killProcessTreeSync(pid, options = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return;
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
  const killTree = options.killTreeFn ?? ((targetPid, killOpts) => killProcessTreeSync(targetPid, killOpts));
  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? 4000;
  const forceTimeoutMs = options.forceTimeoutMs ?? 3000;
  const verifyTimeoutMs = options.verifyTimeoutMs ?? 500;

  if (isHandleExited(child) && (pid === null || !checkPidAlive(pid))) {
    return { stopped: true, alreadyExited: true, pid };
  }

  // 阶段 1：仅在句柄尚未退出时尝试优雅终止
  if (!isHandleExited(child)) {
    const gracefulWait = waitForChildExitEvent(child, gracefulTimeoutMs);
    try {
      child.kill?.();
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
      killTree(pid, { env: cleanupEnv, timeoutMs: forceTimeoutMs });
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
  if (isHandleExited(child) && pid !== null && checkPidAlive(pid)) {
    const deadline = Date.now() + verifyTimeoutMs;
    while (Date.now() < deadline && checkPidAlive(pid)) {
      await sleep(50);
    }
  }

  // 最终确认：句柄未退出或句柄已退出但原 PID 仍存活（无法确认归属）均必须安全失败
  const handleExited = isHandleExited(child);
  const pidAlive = pid !== null ? checkPidAlive(pid) : false;
  if (!handleExited || pidAlive) {
    const pidOwnershipUncertain = handleExited && pidAlive;
    const err = new Error(
      pidOwnershipUncertain
        ? `[isolatedWeb] 子进程句柄已退出但原 PID 仍存活，无法确认进程归属（可能发生 PID 复用），已禁止强杀并保留临时目录（pid=${String(pid)}, exitCode=${String(child.exitCode ?? null)}, signalCode=${String(child.signalCode ?? null)}）。`
        : `[isolatedWeb] 停止测试服务子进程超时，未能确认进程退出（pid=${String(pid)}, exitCode=${String(child.exitCode ?? null)}, signalCode=${String(child.signalCode ?? null)}, pidAlive=${String(pidAlive)}）；已禁止启动下一实例与删除仍在使用的目录。`,
    );
    err.code = 'CHILD_STOP_FAILED';
    err.pid = pid;
    err.stillRunning = !handleExited;
    err.pidOwnershipUncertain = pidOwnershipUncertain;
    throw err;
  }

  return { stopped: true, alreadyExited: false, pid };
}

export async function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen({ host: '127.0.0.1', port: 0 }, () => {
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

export function normalizeRequestedPort(port) {
  if (port === undefined || port === null || port === 0) return 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`非法端口号：${String(port)}`);
  }
  return port;
}
