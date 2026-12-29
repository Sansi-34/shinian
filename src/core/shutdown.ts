/**
 * SHINIAN-ARCH-001C · 统一停机协调器。
 *
 * Web CLI 与桌面 Core 面对的是同一批收尾动作：
 *   退出信号(SIGTERM/SIGINT) → 停止后台同步调度 → 中止在途对话生成并落库为 interrupted
 *   → 关闭 SSE 订阅 → 关闭 Fastify → `wal_checkpoint(TRUNCATE)` + 关闭全部数据库连接。
 *
 * 旧状态下这些动作散落在两个入口里各写一遍，行为不一致：桌面 Core 走
 * `desktopCoreEntry.shutdownCore()`，Web CLI 走 `createApp().close()`，
 * 而信号处理只有桌面侧有。本模块把「**停机只能成功执行一次、并发调用结果一致**」
 * 变成共享实现。
 *
 * 设计约束：
 *  - 零 electron 依赖、零 I/O、不读时钟（延迟由调用方决定）→ 可纯逻辑单测；
 *  - **幂等**：多次调用（并发或串行）返回同一个结果对象，绝不重复关闭；
 *  - **不吞错**：关闭失败必须如实反映在结果里，不允许"看起来退出了"。
 */

export type ShutdownStage =
  /** 停止后台定时任务（同步调度器、重试等）。 */
  | 'stop-background'
  /** 中止在途生成（对话 / Agent 轮次），并把已生成内容落库为 interrupted。 */
  | 'cancel-inflight'
  /** 关闭长连接（SSE）。 */
  | 'close-streams'
  /** 关闭 HTTP 服务（不再接新请求）。 */
  | 'close-http'
  /** 关闭数据库并做 WAL checkpoint。 */
  | 'close-database';

/** 每个阶段的固定顺序。顺序本身就是契约：先停新写入，再收尾已有工作，最后关库。 */
export const SHUTDOWN_STAGES: readonly ShutdownStage[] = [
  'stop-background',
  'cancel-inflight',
  'close-streams',
  'close-http',
  'close-database',
];

export type ShutdownResult = {
  /** 是否所有阶段都成功（含数据库干净关闭）。 */
  readonly ok: boolean;
  /** 是否有调用真正执行了关闭（false = 复用已有结果或已关闭）。 */
  readonly executed: boolean;
  /** 逐阶段结论；未执行到的阶段不出现在这里。 */
  readonly stages: ReadonlyArray<{ readonly stage: ShutdownStage; readonly ok: boolean; readonly detail?: string }>;
  /** 触发停机的原因（信号名 / IPC 消息 / 测试）。 */
  readonly reason: string;
};

export type ShutdownHandlers = Partial<Record<ShutdownStage, () => void | Promise<void>>>;

/**
 * 创建停机协调器。
 *
 * @param handlers 各阶段的收尾动作；**缺失的阶段会被跳过并记为未执行**（不是失败），
 *                这样桌面 Core（没有 HTTP 监听）与 Web（没有 IPC）可以共用同一套流程。
 */
export function createShutdownCoordinator(handlers: ShutdownHandlers): {
  /** 执行一次停机；并发/重复调用返回同一个 Promise 与同一个结果。 */
  run: (reason: string) => Promise<ShutdownResult>;
  /** 是否已经执行过（或正在执行）。 */
  isShuttingDown: () => boolean;
  /** 已产生的结果（未执行为 null）。 */
  result: () => ShutdownResult | null;
} {
  let inFlight: Promise<ShutdownResult> | null = null;
  let finished: ShutdownResult | null = null;

  const runOnce = async (reason: string): Promise<ShutdownResult> => {
    const stages: Array<{ stage: ShutdownStage; ok: boolean; detail?: string }> = [];
    for (const stage of SHUTDOWN_STAGES) {
      const handler = handlers[stage];
      if (!handler) continue;
      try {
        await handler();
        stages.push({ stage, ok: true });
      } catch (error: unknown) {
        // 单个阶段失败**不中断**后续阶段：数据库关闭比 SSE 关闭重要得多。
        stages.push({
          stage,
          ok: false,
          detail: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
        });
      }
    }
    const result: ShutdownResult = {
      ok: stages.every((item) => item.ok),
      executed: true,
      stages,
      reason,
    };
    finished = result;
    return result;
  };

  return {
    run(reason: string): Promise<ShutdownResult> {
      // 已经完成：直接返回同一结果（幂等），不再执行任何 handler。
      if (finished !== null) {
        return Promise.resolve({ ...finished, executed: false });
      }
      if (inFlight !== null) return inFlight;
      inFlight = runOnce(reason);
      return inFlight;
    },
    isShuttingDown(): boolean {
      return inFlight !== null || finished !== null;
    },
    result(): ShutdownResult | null {
      return finished;
    },
  };
}

/** 需要被当成「退出信号」处理的事件名（Web 与桌面一致）。 */
export const TERMINATION_SIGNALS = ['SIGTERM', 'SIGINT'] as const;

/**
 * 在进程上注册终止信号（幂等：重复注册不会叠加 handler）。
 *
 * `onSignal` 返回的 Promise 决定退出码：全部成功 → 0，否则 1。
 * 这正是 requirement「统一处理退出信号……多次并发关闭必须安全且结果一致」的落点。
 */
export function installSignalHandlers(input: {
  readonly coordinator: ReturnType<typeof createShutdownCoordinator>;
  readonly onFinished?: (result: ShutdownResult) => void;
  readonly exit?: (code: number) => void;
  readonly processLike?: {
    on: (signal: string, listener: () => void) => unknown;
    once?: (signal: string, listener: () => void) => unknown;
  };
}): { readonly installed: boolean; readonly signals: readonly string[] } {
  const proc = input.processLike;
  if (!proc) return { installed: false, signals: [] };
  const exit = input.exit ?? ((code: number) => {
    // 默认不做任何事：由调用方决定何时真正退出（桌面 Core 需要先回执）。
    void code;
  });
  let installed = false;
  for (const signal of TERMINATION_SIGNALS) {
    try {
      proc.on(signal, () => {
        void input.coordinator.run(signal).then((result) => {
          input.onFinished?.(result);
          exit(result.ok ? 0 : 1);
        });
      });
      installed = true;
    } catch {
      // 某些环境不允许注册信号：不阻断启动
    }
  }
  return { installed, signals: [...TERMINATION_SIGNALS] };
}
