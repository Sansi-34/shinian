import type { BrowserWindow, MessageBoxOptions } from 'electron';

type QuickWindow = Pick<BrowserWindow, 'isDestroyed' | 'isVisible' | 'hide' | 'show' | 'focus'> & {
  webContents: Pick<BrowserWindow['webContents'], 'getURL' | 'executeJavaScriptInIsolatedWorld'>;
};

// 停机维护和切换会重建窗口。只在隔离世界读取状态，正文和主题都不传给主进程。
const CHECK_STATE = `(() => {
  const page = document.querySelector('[data-quick-capture-state]');
  return page?.getAttribute('data-quick-capture-state') ?? 'unknown';
})()`;

type CaptureState = 'empty' | 'draft' | 'saving' | 'unknown';

async function inspect(win: QuickWindow, timeoutMs: number): Promise<CaptureState> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const state: unknown = await Promise.race([
      win.webContents.executeJavaScriptInIsolatedWorld(1002, [{ code: CHECK_STATE }]),
      new Promise(resolve => { timeout = setTimeout(() => resolve('unknown'), timeoutMs); }),
    ]);
    return state === 'empty' || state === 'draft' || state === 'saving' ? state : 'unknown';
  } catch {
    return 'unknown';
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

/** 工作空间串行操作期间暂停唤起浮窗，避免检查后又开始输入。 */
export async function checkQuickCaptureBeforeReload(
  popup: QuickWindow | null,
  main: QuickWindow | null,
  port: number | null,
  timeoutMs = 2000,
): Promise<string | null> {
  const page = port === null ? null : `http://127.0.0.1:${port}/quick-capture`;
  for (const win of [popup, main]) {
    if (!win || win.isDestroyed()) continue;
    const route = win.webContents.getURL().split(/[?#]/, 1)[0] ?? '';
    if (route !== page) {
      // 失去工作空间锁时核心可能已停止，旧窗口里仍可能留有草稿。只提醒，不执行脚本。
      if (/^http:\/\/127\.0\.0\.1:\d+\/quick-capture\/?$/i.test(route)) {
        win.show();
        win.focus();
        return '无法确认速记是否已保存，请先复制并保留需要的文字。';
      }
      if (win === popup) return '速记浮窗尚未就绪，请稍后重试。';
      continue;
    }
    if (win === popup && win.isVisible()) win.hide();
    const state = await inspect(win, timeoutMs);
    if (win.isDestroyed() || state === 'empty') continue;
    win.show();
    win.focus();
    if (state === 'saving') return '速记正在保存，请等保存完成后重试。';
    if (state === 'draft') return '速记中还有未保存的内容。请先保存或清空草稿，再重试。';
    return '无法确认速记是否已保存，请先检查速记内容，再重试。';
  }
  return null;
}

/** 只拦截用户主动点退出，系统停机和异常收尾仍直接走原来的关机流程。 */
export async function confirmQuickCaptureQuit<W extends QuickWindow>(
  popup: W | null,
  main: W | null,
  port: number | null,
  ask: (owner: W | null, options: MessageBoxOptions) => Promise<{ response: number }>,
): Promise<boolean> {
  const warning = await checkQuickCaptureBeforeReload(popup, main, port);
  if (!warning) return true;
  const owner = popup && !popup.isDestroyed() && popup.isVisible() ? popup : main;
  const options: MessageBoxOptions = {
    type: 'warning',
    title: '退出拾念',
    message: '退出可能丢失未保存的速记',
    detail: `${warning}\n\n直接退出会同时关闭主窗口和速记浮窗。`,
    buttons: ['返回速记', '直接退出'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const choice = await ask(owner && !owner.isDestroyed() ? owner : null, options);
  return choice.response === 1;
}
