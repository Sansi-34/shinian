/**
 * SHINIAN-ARCH-001C · Web CLI 启动入口（**唯一**有启动副作用的文件）。
 *
 * 只做三件事：读环境变量 → 装配 RuntimeConfig → 调 `createApp()`。
 * 服务工厂与路由注册全部在 `./app.ts`，import 本文件之前的任何模块都不会监听端口。
 *
 * 桌面模式由 `src/core/desktopCoreEntry.ts` 抑制本分支后自行调用 `createApp()`。
 */

import { fileURLToPath } from 'node:url';
import {
  controlMigrationsDir,
  controlPath,
  resourceDir,
  backupDir,
  tenantMigrationsDir,
  tenantPath,
} from '../db/db';
import { DEFAULT_BUSY_TIMEOUT_MS } from '../core/runtimeConfig';
import { isCoreAutostartSuppressed } from '../core/runtimeState';
import { createApp } from './app';
import { createShutdownCoordinator, installSignalHandlers } from '../core/shutdown';

/**
 * 向后兼容再导出（ARCH-001C）。
 *
 * 既有测试与外部工具仍按 `import('src/server/index.ts')` 取 `createApp` / `RunningCore` 等。
 * 这里只做**再导出**，不改变「启动副作用只在 CLI 分支」这条边界：
 * 导入 index.ts 只会多执行一个 `isCoreAutostartSuppressed()` 判断，
 * 而工厂本身仍然在 `app.ts` 里、零副作用。
 */
export * from './app';

/** Web 模式装配：沿用 env 中的 PORT / HOST 与仓库默认路径（与改造前完全一致）。 */
let bootstrapApp: Awaited<ReturnType<typeof createApp>>['app'] | null = null;

async function main(): Promise<void> {
  const port = parseInt(process.env.PORT ?? '3000', 10);
  const host = process.env.HOST ?? '127.0.0.1';
  const core = await createApp({
    runtimeMode: 'web',
    host,
    port,
    clientDir: fileURLToPath(new URL('../../dist/client', import.meta.url)),
    database: {
      controlDbPath: controlPath,
      tenantDbPath: tenantPath,
      resourceDir,
      backupDir,
      migrationsDir: tenantMigrationsDir,
      controlMigrationsDir,
      busyTimeoutMs: DEFAULT_BUSY_TIMEOUT_MS,
      keyProvider: null,
    },
  });
  bootstrapApp = core.app;
  core.app.log.info(`拾念本地服务: http://${host}:${core.port}`);
  if (
    process.env.NODE_ENV === 'test' &&
    process.env.SHINIAN_TEST_MODE === '1' &&
    typeof process.env.SHINIAN_TEST_INSTANCE_ID === 'string' &&
    process.env.SHINIAN_TEST_INSTANCE_ID.length >= 16
  ) {
    // 隔离测试模式结构化就绪通知（零磁盘写入，供隔离启动器在 PORT=0 直接绑定后获取真实监听端口）
    process.stdout.write(
      `SHINIAN_TEST_READY ${JSON.stringify({
        port: core.port,
        pid: process.pid,
        instanceId: process.env.SHINIAN_TEST_INSTANCE_ID,
      })}\n`,
    );
  }

  /**
   * ARCH-001F 补充：Web CLI 此前**完全没有优雅停机**（基线 `index.ts` 亦然）。
   *
   * `npm run serve` 被 Ctrl+C 或容器 SIGTERM 结束时，进程直接退出：
   * 既不做 `wal_checkpoint(TRUNCATE)`，也不显式关闭数据库连接，
   * 留下 `-wal` / `-shm` 残留。桌面模式由 `desktopCoreEntry` 处理了这条路径，
   * Web 模式一直没有——这是真实缺口。
   *
   * 说明（避免夸大）：`createApp().close()` **内部已经**按正确顺序完成
   * 「停后台调度 → 中止在途对话 → 关闭 Fastify → WAL checkpoint + 关闭连接」，
   * 且自身幂等。所以这里用协调器的价值**只有两点**：
   *   1. 把信号接入 `close()`（此前完全没有接）；
   *   2. 统一退出码：全部阶段成功 → 0，否则 → 1。
   * 它**不是**对 `app.ts#close()` 的替代，也不重复实现那四个阶段。
   */
  const coordinator = createShutdownCoordinator({
    // 聚合阶段：close() 内部即完成停止调度、中止在途生成、关 HTTP、关库与 WAL。
    'close-database': async () => {
      await core.close();
    },
  });
  installSignalHandlers({
    coordinator,
    exit: (code: number) => {
      process.exit(code);
    },
  });
}

// 直接运行（`npm run serve` / `node --import tsx src/server/index.ts`）即启动 Web 服务，
// 退出码与日志保持既有行为；桌面模式由 `src/core/desktopCoreEntry.ts` 抑制本分支后
// 显式调用 `createApp()`（见 `isCoreAutostartSuppressed`）。
if (!isCoreAutostartSuppressed()) {
  main().catch((err) => {
    if (bootstrapApp) {
      bootstrapApp.log.error(err);
    } else {
      // createApp 在 Fastify 实例创建之前就失败时没有 logger 可用，退回 console（仍是 exit 1）。
      console.error(err);
    }
    process.exit(1);
  });
}
