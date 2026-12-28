/**
 * src/client/v2/desktop/desktopActions.ts
 * 补充封装 DESKTOP-001A 既有的 4 个非工作空间 IPC 能力（pickPdfFile / runOfflineBackup /
 * openExternalUrl / getAppMeta），严格经由 src/client/desktop/bridge.ts 调用，
 * 不修改 DeepSeek 维护的 src/client/desktop/* 文件，不直接访问 window.shinianDesktop，
 * 不新增/虚构任何第 12 个 IPC 方法。
 */
import {
  getDesktopBridge,
  isDesktopRuntime,
  normalizeDesktopError,
  unavailableDesktopError,
} from '../../desktop/bridge';
import type {
  AppMeta,
  OfflineBackupResult,
  OfflineBackupSummaryItem,
  OfflineRestoreResult,
  OpenExternalResult,
  PdfFilePick,
  RecoveryKeyExportResult,
  RecoveryKeyImportResult,
  ShinianDesktopApi,
} from '../../desktop/types';
import type { DesktopResult } from '../../desktop/workspace';

async function callDesktop<T>(run: (api: ShinianDesktopApi) => Promise<T>): Promise<DesktopResult<T>> {
  const bridge = getDesktopBridge();
  if (bridge === null) {
    return { ok: false, error: unavailableDesktopError() };
  }
  try {
    const value = await run(bridge);
    return { ok: true, value };
  } catch (err) {
    return { ok: false, error: normalizeDesktopError(err) };
  }
}

export function pickPdfFileDesktop(): Promise<DesktopResult<PdfFilePick | null>> {
  return callDesktop((api) => api.pickPdfFile());
}

export function runOfflineBackupDesktop(): Promise<DesktopResult<OfflineBackupResult>> {
  return callDesktop((api) => api.runOfflineBackup());
}

export function listOfflineBackupsDesktop(): Promise<DesktopResult<OfflineBackupSummaryItem[]>> {
  return callDesktop((api) => api.listOfflineBackups());
}

export function restoreOfflineBackupDesktop(bundlePath: string, expectedManifestSha256: string): Promise<DesktopResult<OfflineRestoreResult>> {
  return callDesktop((api) => api.restoreOfflineBackup({ bundlePath, expectedManifestSha256 }));
}

export function exportRecoveryKeyDesktop(passphrase: string): Promise<DesktopResult<RecoveryKeyExportResult>> {
  return callDesktop((api) => api.exportRecoveryKey({ passphrase }));
}

export function importRecoveryKeyDesktop(
  passphrase: string,
  allowOtherVault = false,
): Promise<DesktopResult<RecoveryKeyImportResult>> {
  return callDesktop((api) => api.importRecoveryKey({ passphrase, allowOtherVault }));
}

export function openExternalUrlDesktop(url: string): Promise<DesktopResult<OpenExternalResult>> {
  return callDesktop((api) => api.openExternalUrl(url));
}

export function getAppMetaDesktop(): Promise<DesktopResult<AppMeta>> {
  return callDesktop((api) => api.getAppMeta());
}

/**
 * 统一安全外链打开：
 *  - 桌面模式：严格经由主进程白名单通道 shinian:shell:open-external，禁止 window.open 绕过；
 *  - Web 模式：仅允许 http:/https: 并在新标签页安全打开。
 */
export async function openSafeExternalUrl(url: string): Promise<{ ok: boolean; reason?: string }> {
  const trimmed = url.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    return { ok: false, reason: '仅允许打开 http:// 或 https:// 外部链接。' };
  }
  if (isDesktopRuntime()) {
    const res = await openExternalUrlDesktop(trimmed);
    if (!res.ok) {
      return { ok: false, reason: res.error.message };
    }
    return res.value;
  }
  try {
    window.open(trimmed, '_blank', 'noopener,noreferrer');
    return { ok: true };
  } catch {
    return { ok: false, reason: '浏览器阻止了外部链接打开。' };
  }
}
