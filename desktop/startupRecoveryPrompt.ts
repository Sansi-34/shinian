/**
 * 启动前恢复密钥口令输入窗口（仅用于主窗口尚无法打开时的密钥恢复闭环）。
 *
 * 安全基线：
 *  - 独立沙盒化模态窗口（sandbox: true / contextIsolation: true / nodeIntegration: false）；
 *  - 使用非持久化内存 partition（绝不在 app-data 落盘默认 Profile）并显式拒绝全部权限请求；
 *  - 不依赖任何外部网络、不新增 IPC 通道；
 *  - 先暂存口令并关闭窗口，统一在 `closed` 事件后 resolve，确保外层 window-all-closed 抑制计数覆盖完整窗口销毁周期。
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { BrowserWindow, dialog } from 'electron';
import { importRecoveryEnvelopeFileForVault, type StartupRecoveryImportResult } from './startupVault.js';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function promptRecoveryPassphrase(options: {
  readonly filePath: string;
  readonly vaultPath: string;
}): Promise<string | null> {
  const nonce = randomBytes(16).toString('hex');
  const submitPrefix = `shinian-recovery-prompt://${nonce}/submit#`;
  const cancelUrl = `shinian-recovery-prompt://${nonce}/cancel`;

  return new Promise<string | null>((resolve) => {
    let settled = false;
    let pendingResult: string | null = null;
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const win = new BrowserWindow({
      width: 460,
      height: 320,
      resizable: false,
      minimizable: false,
      maximizable: false,
      autoHideMenuBar: true,
      title: '拾念 SHINIAN · 导入恢复密钥',
      show: false,
      webPreferences: {
        partition: 'startup-recovery-prompt',
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        devTools: false,
      },
    });

    win.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-redirect', (event) => event.preventDefault());
    win.webContents.on('will-navigate', (event, url) => {
      event.preventDefault();
      if (url === cancelUrl) {
        pendingResult = null;
        if (!win.isDestroyed()) win.close();
        return;
      }
      if (url.startsWith(submitPrefix)) {
        const encoded = url.slice(submitPrefix.length);
        try {
          pendingResult = decodeURIComponent(encoded);
        } catch {
          pendingResult = null;
        }
        if (!win.isDestroyed()) win.close();
      }
    });
    win.webContents.on('render-process-gone', () => {
      pendingResult = null;
      if (!win.isDestroyed()) win.destroy();
      finish(null);
    });
    // 统一在窗口彻底 closed 后再 resolve，确保主进程 window-all-closed 抑制窗口仍处于激活状态。
    win.on('closed', () => finish(pendingResult));
    win.once('ready-to-show', () => win.show());

    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
<style>
  body { margin: 0; padding: 20px 22px; font-family: "Segoe UI", "Microsoft YaHei", sans-serif; background: #181b22; color: #f1f5f9; }
  h1 { margin: 0 0 8px; font-size: 16px; }
  p { margin: 0 0 12px; font-size: 12.5px; color: #cbd5e1; line-height: 1.5; word-break: break-all; max-height: 76px; overflow-y: auto; }
  label { display: block; font-size: 12.5px; margin-bottom: 6px; color: #e2e8f0; }
  input { width: 100%; box-sizing: border-box; height: 36px; padding: 0 10px; border-radius: 8px; border: 1px solid #334155; background: #0f1218; color: #f8fafc; font-size: 13.5px; }
  .actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 16px; }
  button { height: 34px; padding: 0 14px; border-radius: 8px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; cursor: pointer; font-size: 13px; }
  button[type="submit"] { border: 0; background: #3b82f6; color: #fff; font-weight: 600; }
</style></head><body>
<h1>输入恢复密钥口令</h1>
<p>信封文件：${escapeHtml(path.basename(options.filePath))}<br/>目标工作空间：${escapeHtml(options.vaultPath)}</p>
<form id="f">
  <label for="p">恢复口令（将仅在本地解封主密钥并写入当前账户系统密钥库）</label>
  <input id="p" type="password" autocomplete="off" autofocus required />
  <div class="actions">
    <button type="button" id="c">取消</button>
    <button type="submit">导入并重封</button>
  </div>
</form>
<script>
  const cancel = () => { window.location.href = ${JSON.stringify(cancelUrl)}; };
  document.getElementById('c').addEventListener('click', cancel);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); cancel(); } });
  document.getElementById('f').addEventListener('submit', (e) => {
    e.preventDefault();
    const v = document.getElementById('p').value;
    if (!v) return;
    window.location.href = ${JSON.stringify(submitPrefix)} + encodeURIComponent(v);
  });
</script></body></html>`;

    void win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).catch(() => {
      pendingResult = null;
      if (!win.isDestroyed()) win.close();
      else finish(null);
    });
  });
}

export async function runStartupRecoveryKeyImportDialog(options: {
  readonly vaultPath: string;
  readonly keyStoreDir: string;
  readonly onImported?: (result: StartupRecoveryImportResult) => void;
}): Promise<boolean> {
  const pick = await dialog.showOpenDialog({
    title: '选择拾念恢复密钥信封文件（.json）',
    properties: ['openFile'],
    filters: [{ name: '拾念恢复密钥文件 (JSON)', extensions: ['json'] }],
  });
  if (pick.canceled || !pick.filePaths[0]) return false;
  const passphrase = await promptRecoveryPassphrase({
    filePath: pick.filePaths[0],
    vaultPath: options.vaultPath,
  });
  if (!passphrase) return false;
  try {
    const imported = await importRecoveryEnvelopeFileForVault({
      filePath: pick.filePaths[0],
      passphrase,
      vaultPath: options.vaultPath,
      keyStoreDir: options.keyStoreDir,
    });
    options.onImported?.(imported);
    return true;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    await dialog.showMessageBox({
      type: 'error',
      title: '导入恢复密钥失败',
      message: msg,
      buttons: ['确定'],
      noLink: true,
    });
    return false;
  }
}
