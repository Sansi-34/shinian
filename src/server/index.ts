/**
 * SHINIAN-ARCH-001C · Web CLI 启动入口（**唯一**有启动副作用的文件）。
 *
 * 只做三件事：读环境变量 → 装配 RuntimeConfig → 调 `createApp()`。
 * 服务工厂与路由注册全部在 `./app.ts`，import 本文件之前的任何模块都不会监听端口。
 *
 * 桌面模式由 `src/core/desktopCoreEntry.ts` 抑制本分支后自行调用 `createApp()`。
 */

import path from 'node:path';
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
    clientDir: path.resolve(__dirname, '../../dist/client'),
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
  core.app.log.info(`拾念本地服务: http://${host}:${port}`);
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
