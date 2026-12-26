import { BrowserWindow, dialog, session } from 'electron';
import { isRecoveryKeyError } from '../recoveryKey.js';
import { recoverStartupKey, RecoveryInputError } from '../startupRecovery.js';

// 独立内存会话。不接入主应用、preload、网络、IPC 桥或控制台。
// HTML 与监听脚本均为固定内容，不插入路径、工作空间名称、口令或其他外部输入。
const PAGE = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">' +
  '<title>拾念 · 导入恢复密钥</title><style>' +
  ':root{color-scheme:light dark;font:15px/1.6 system-ui,"Microsoft YaHei",sans-serif;--accent:#17604d;--line:#929e9a}' +
  '@media(prefers-color-scheme:dark){:root{--accent:#2e735d;--line:#788783}}' +
  'body{margin:28px 32px}h1{font-size:21px;line-height:1.4;margin:0 0 8px}p{opacity:.78;margin:0 0 20px}' +
  'label{display:block;font-weight:600}input,button{font:inherit;border-radius:7px;border:1px solid var(--line)}' +
  'input{margin:6px 0 24px;width:100%;padding:8px 12px;box-sizing:border-box}' +
  'button{cursor:pointer;padding:7px 16px;background:transparent}button[type=submit]{color:white;background:var(--accent);border-color:var(--accent)}' +
  'button:disabled{cursor:default;opacity:.55}:focus-visible{outline:2px solid #4d9988;outline-offset:3px}footer{display:flex;gap:12px;justify-content:flex-end}' +
  '</style></head><body><h1>输入恢复口令</h1><p>请输入导出恢复密钥时设置的口令。校验通过后，拾念会保留原有的加密密钥文件，并用当前系统账户重新加密密钥。</p>' +
  '<form autocomplete="off"><label for="phrase">恢复口令</label>' +
  '<input id="phrase" type="password" required maxlength="256" autocomplete="off" spellcheck="false" autofocus>' +
  '<footer><button type="button">取消</button><button type="submit" disabled>导入并打开工作空间</button></footer></form></body></html>';

const LISTEN = [
  'new Promise(resolve => {',
  '  const input = document.querySelector("input");',
  '  const submit = document.querySelector("[type=submit]");',
  '  const finish = value => { input.value = ""; submit.disabled = true; resolve(value); };',
  '  input.addEventListener("input", () => { submit.disabled = !input.value; });',
  '  document.querySelector("form").addEventListener("submit", event => {',
  '    event.preventDefault(); if (input.value) finish(input.value);',
  '  });',
  '  document.querySelector("[type=button]").addEventListener("click", () => finish(null));',
  '  document.addEventListener("keydown", event => { if (!event.isComposing && event.key === "Escape") finish(null); });',
  '  input.focus();',
  '})',
].join('\n');

let activePrompt: BrowserWindow | null = null;
export function hasRecoveryPrompt(): boolean { return activePrompt !== null; }

async function promptForPassphrase(): Promise<string | null> {
  if (activePrompt !== null) return null;
  const isolated = session.fromPartition('shinian-startup-recovery', { cache: false });
  isolated.setPermissionRequestHandler((_wc, _permission, reply) => reply(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, ({ url }, reply) => reply({ cancel: !url.startsWith('data:') }));
  const win = new BrowserWindow({
    useContentSize: true, width: 486, height: 312, minWidth: 410, minHeight: 332,
    show: false, autoHideMenuBar: true, minimizable: false, maximizable: false, fullscreenable: false,
    title: '拾念 · 导入恢复密钥',
    webPreferences: {
      session: isolated, contextIsolation: true, sandbox: true, webSecurity: true,
      nodeIntegration: false, webviewTag: false, spellcheck: false, devTools: false,
      allowRunningInsecureContent: false, navigateOnDragDrop: false,
    },
  });
  activePrompt = win;
  let closing = false;
  try {
    win.setMenu(null);
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', event => event.preventDefault());
    wc.on('will-redirect', event => event.preventDefault());
    const cancelled = new Promise<null>(resolve => {
      // Windows 可在 closed 之前释放页面。此时等待输入的调用会先收到拒绝。
      win.once('close', () => { closing = true; resolve(null); });
      win.once('closed', () => resolve(null));
      wc.once('render-process-gone', () => resolve(null));
    });
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(PAGE));
    if (closing || win.isDestroyed()) return null;
    const response = wc.executeJavaScriptInIsolatedWorld(1001, [{ code: LISTEN }]);
    win.show();
    const value: unknown = await Promise.race([response, cancelled]);
    return !closing && typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null;
  } catch (error) {
    if (closing) return null;
    throw error;
  } finally {
    if (!win.isDestroyed()) win.destroy();
    // Electron 会为这个临时窗口单独发出 window-all-closed。
    await new Promise<void>(resolve => setImmediate(resolve));
    activePrompt = null;
  }
}

export async function offerStartupRecovery(vaultPath: string, keyStoreDir: string, canWrite: () => boolean): Promise<boolean> {
  try {
    return await recoverStartupKey({
      vaultPath, keyStoreDir, canWrite,
      chooseFile: async () => {
        const selected = await dialog.showOpenDialog({
          title: '选择此工作空间导出的恢复密钥', buttonLabel: '选择恢复密钥',
          properties: ['openFile'], filters: [{ name: '拾念恢复密钥', extensions: ['json'] }],
        });
        return selected.canceled ? null : selected.filePaths[0] ?? null;
      },
      prompt: promptForPassphrase,
    });
  } catch (error) {
    if (!canWrite()) return false;
    const message = error instanceof RecoveryInputError || isRecoveryKeyError(error)
      ? error.message : '请检查恢复密钥文件、工作空间路径、系统账户和密钥目录权限。';
    await dialog.showMessageBox({
      type: 'warning', title: '拾念 · 导入恢复密钥', message: '未能导入恢复密钥',
      detail: message, buttons: ['返回'], noLink: true,
    });
    return false;
  }
}
