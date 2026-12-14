/**
 * SHINIAN-ARCH-001C · 原生应用菜单（从 desktop/main.ts 渐进抽出）。
 *
 * 为什么抽出：菜单构建是纯"读状态 + 生成模板"的逻辑，本身不持有生命周期状态，
 * 却因为闭包引用主进程变量而长期留在 3,800 行的 main.ts 里。
 * 抽出后 main.ts 只保留一行 installApplicationMenu(deps) 调用。
 *
 * 契约：本模块**不**持有任何状态，也不做生命周期判定；
 * 所有状态与副作用都由调用方通过 deps 注入。
 */

import { Menu, app, type MenuItemConstructorOptions } from 'electron';
import path from 'node:path';

/** 打开工作空间的目标模式（与 vaultTypes.VaultOpenMode 保持一致，含 auto）。 */
export type VaultOpenMode = 'open' | 'create' | 'auto';

export interface MenuDeps {
  readonly shuttingDown: boolean;
  readonly vaultBusy: boolean;
  readonly vaultSession: { readonly info: { readonly vaultPath: string } } | null;
  readonly runtimePaths: { readonly installRoot: string | null } | null;
  readonly recentVaultEntries: () => ReadonlyArray<{
    readonly label?: string;
    readonly vaultPath: string;
    readonly pathExists: boolean;
  }>;
  readonly menuOpenWorkspace: (vaultPath: string, mode: VaultOpenMode) => Promise<unknown>;
  readonly openLocalDirectory: (dirPath: string, label: string) => Promise<unknown>;
  readonly showLogLocation: () => Promise<unknown>;
  readonly promptVaultDirectory: () => Promise<string | null>;
  readonly resolveChosenWorkspaceTarget: (
    chosen: string,
  ) => Promise<{ readonly path: string; readonly mode: VaultOpenMode } | null>;
  readonly runOfflineBackupFromMenu: () => Promise<unknown>;
  readonly showOfflineNotice: () => Promise<unknown>;
  readonly toggleQuickCaptureWindow: (forceShow?: boolean) => void;
  readonly showAboutDialog: () => void;
  readonly logLine: (level: 'info' | 'warn' | 'error', message: string) => void;
  /** 标记「用户显式请求退出」（区别于窗口全关导致的隐式退出）。 */
  readonly markExplicitQuit: () => void;
}

export function installApplicationMenu(deps: MenuDeps): void {
  if (deps.shuttingDown) return;
  const recent = deps.recentVaultEntries();
  const recentItems: MenuItemConstructorOptions[] = recent.length === 0
    ? [{ label: '（暂无最近工作空间）', enabled: false }]
    : recent.map((entry) => ({
        label: `${entry.label ?? path.basename(entry.vaultPath)}${entry.pathExists ? '' : '（路径已不可用）'}`,
        enabled: entry.pathExists && !deps.vaultBusy,
        click: () => {
          void deps.menuOpenWorkspace(entry.vaultPath, 'open');
        },
      }));

  const active = deps.vaultSession;
  const installRoot = deps.runtimePaths?.installRoot ?? null;
  const workspaceSubmenu: MenuItemConstructorOptions[] = [
    {
      label: '打开数据文件夹',
      enabled: active !== null,
      click: () => {
        if (active !== null) void deps.openLocalDirectory(active.info.vaultPath, '数据文件夹');
      },
    },
    ...(installRoot === null
      ? []
      : [{
          label: '打开程序安装文件夹',
          click: () => {
            void deps.openLocalDirectory(installRoot, '程序安装文件夹');
          },
        }]),
    { type: 'separator' },
    {
      label: '切换或新建数据目录…',
      accelerator: 'CmdOrCtrl+O',
      click: () => {
        void (async (): Promise<void> => {
          if (deps.vaultBusy) {
            deps.logLine('warn', '菜单操作被忽略：工作空间正在切换。');
            return;
          }
          const chosen = await deps.promptVaultDirectory();
          if (chosen === null) return;
          const target = await deps.resolveChosenWorkspaceTarget(chosen);
          if (target !== null) await deps.menuOpenWorkspace(target.path, target.mode);
        })();
      },
    },
    {
      label: '重新加载当前数据目录',
      enabled: active !== null && !deps.vaultBusy,
      click: () => {
        if (active !== null) void deps.menuOpenWorkspace(active.info.vaultPath, 'open');
      },
    },
    { type: 'separator' },
    { label: '最近数据目录', submenu: recentItems },
    { type: 'separator' },
    {
      label: '运行停机离线备份…',
      enabled: active !== null && !deps.vaultBusy,
      click: () => {
        void deps.runOfflineBackupFromMenu();
      },
    },
  ];

  const template: MenuItemConstructorOptions[] = [
    {
      label: '应用',
      submenu: [
        {
          label: '速记浮窗（随手记念头/存链接）',
          accelerator: 'Alt+Shift+N',
          click: () => {
            deps.toggleQuickCaptureWindow(true);
          },
        },
        { type: 'separator' },
        {
          label: '关于拾念 SHINIAN',
          click: () => {
            void deps.showAboutDialog();
          },
        },
        { type: 'separator' },
        {
          label: '退出拾念',
          accelerator: 'CmdOrCtrl+Q',
          click: () => {
            deps.markExplicitQuit();
            app.quit();
          },
        },
      ],
    },
    {
      label: '工作空间',
      submenu: workspaceSubmenu,
    },
    {
      label: '帮助',
      submenu: [
        {
          label: '离线与隐私说明',
          click: () => {
            void deps.showOfflineNotice();
          },
        },
        {
          label: '日志位置',
          click: () => {
            void deps.showLogLocation();
          },
        },
      ],
    },
  ];

  try {
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } catch (error: unknown) {
    // 菜单安装失败不得影响主流程：按 Windows 默认行为降级为「无应用菜单」，并留下可诊断日志。
    const detail = error instanceof Error ? error.message : 'unknown';
    deps.logLine('warn', `安装原生菜单失败（不影响启动）：${detail}`);
  }
}
