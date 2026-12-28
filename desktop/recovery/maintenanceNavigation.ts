/** 停机后核心端口可能变化。维护回执仅保留在当前工作空间的主进程内存中。 */
export interface OfflineBackupResult {
  readonly ok: boolean;
  readonly bundlePath: string | null;
  readonly manifestSha256: string | null;
  readonly exitCode: number;
  readonly stderrTail: string;
  readonly mode?: 'builtin-offline' | 'dev-cli' | 'packaged-unavailable';
  readonly fileCount?: number;
  readonly attachmentCount?: number;
  readonly totalBytes?: number;
}

export interface OfflineRestoreResult {
  readonly ok: boolean;
  readonly restoredFrom: string | null;
  readonly safetyBackupPath: string | null;
  readonly restoredFiles: number;
  readonly restoredAttachments: number;
  readonly manifestSha256: string | null;
  readonly code: string | null;
  readonly message: string;
}

export type MaintenanceReceipt =
  | { readonly kind: 'backup'; readonly result: OfflineBackupResult }
  | { readonly kind: 'restore'; readonly result: OfflineRestoreResult };

/** 只沿用上一核心页面的站内路径，不从窗口地址继承主机、端口或用户信息。 */
export function maintenanceDestination(previousUrl: string, previousPort: number | null, nextPort: number): string {
  const target = new URL(`http://127.0.0.1:${nextPort}/`);
  try {
    const current = new URL(previousUrl);
    if (previousPort !== null && current.origin === `http://127.0.0.1:${previousPort}`
        && current.protocol === 'http:' && !current.username && !current.password) {
      target.pathname = current.pathname;
      target.search = current.search;
      target.hash = current.hash;
    }
  } catch { /* 首次加载失败的窗口回到首页 */ }
  return target.href;
}

/**
 * 每次维护只安排一次跳转。回执送达前后都可能发生新维护、切换、退出或失锁。
 * 不向旧窗口宣布新工作空间就绪，已过期的导航也不能覆盖新页面。
 */
export function createMaintenanceReload(options: {
  readonly target: string;
  readonly isCurrent: () => boolean;
  readonly load: (url: string) => Promise<void>;
  readonly onReady: () => void;
  readonly onFailure: (error: unknown) => void;
}): () => Promise<void> {
  let used = false;
  return async () => {
    if (used) return;
    used = true;
    if (!options.isCurrent()) return;
    try {
      await options.load(options.target);
      if (options.isCurrent()) options.onReady();
    } catch (error) {
      if (options.isCurrent()) options.onFailure(error);
    }
  };
}
