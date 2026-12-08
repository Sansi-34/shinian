/**
 * src/client/v2/desktop/DesktopContext.tsx
 * 桌面统一工作空间布局上下文：
 *  - 复用 src/client/desktop/workspace.ts 的 useWorkspaceState() 唯一权威状态；
 *  - 管理左侧导航折叠、更多空间折叠、右侧上下文面板显隐、专注模式、历史前进/后退导航、命令面板、快捷键速查与全局快捷键总线；
 *  - 实时追踪本地离线/在线状态与真实运行态色调（绝不虚构健康绿灯）；
 *  - 支持带「撤销」动作的 Toast 轻提示与严格绑定真实 IPC 的停机备份、外链打开助手。
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { describeDesktopError, isDesktopRuntime } from '../../desktop/bridge';
import {
  deriveDesktopRuntimeStatus,
  isSwitchRequiresRestartError,
  parseVaultLockPresentation,
  type DesktopRuntimeStatus,
} from '../../desktop/status';
import type { AppMeta, OfflineBackupResult } from '../../desktop/types';
import { useWorkspaceState, type WorkspaceView } from '../../desktop/workspace';
import { useV2Theme } from '../theme';
import type { StatusTone } from '../ui/StatusBar';
import { clearVaultDrafts } from './draftStore';
import { getAppMetaDesktop, openSafeExternalUrl, runOfflineBackupDesktop } from './desktopActions';

const LAYOUT_PREF_KEY = 'shinian.desktop-layout.v1';
const LAST_BACKUP_STORAGE_KEY = 'shinian.desktop.lastBackupResult.v1';
const useIsoLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

interface LayoutPrefs {
  sidebarCollapsed: boolean;
  rightPanelOpen: boolean;
  moreSpacesOpen: boolean;
}

function readLayoutPrefs(): LayoutPrefs {
  try {
    const raw = localStorage.getItem(LAYOUT_PREF_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<LayoutPrefs>;
      return {
        sidebarCollapsed: Boolean(parsed.sidebarCollapsed),
        rightPanelOpen: parsed.rightPanelOpen !== false,
        moreSpacesOpen: Boolean(parsed.moreSpacesOpen),
      };
    }
  } catch {
    /* ignore */
  }
  const narrow = typeof window !== 'undefined' && window.innerWidth < 1180;
  return {
    sidebarCollapsed: narrow,
    rightPanelOpen: typeof window === 'undefined' ? true : window.innerWidth >= 1220,
    moreSpacesOpen: false,
  };
}

function saveLayoutPrefs(prefs: LayoutPrefs): void {
  try {
    localStorage.setItem(LAYOUT_PREF_KEY, JSON.stringify(prefs));
  } catch {
    /* ignore */
  }
}

export interface DesktopNotice {
  id: number;
  tone: 'info' | 'warn' | 'error' | 'ok';
  text: string;
  actionLabel?: string;
  onAction?: () => void | Promise<void>;
}

export interface PushNoticeOptions {
  actionLabel?: string;
  onAction?: () => void | Promise<void>;
  durationMs?: number;
}

export interface DesktopContextValue {
  workspace: WorkspaceView;
  appMeta: AppMeta | null;
  isMac: boolean;
  modKey: '⌘' | 'Ctrl';
  isOnline: boolean;
  /** 唯一权威的桌面核心与工作空间运行态分类（D1：严格区分启动中/正常/关闭中/启动失败/连接中断/历史错误已恢复）。 */
  runtimeStatus: DesktopRuntimeStatus;
  runtimeStatusTone: StatusTone;
  sidebarCollapsed: boolean;
  setSidebarCollapsed: (v: boolean) => void;
  toggleSidebar: () => void;
  moreSpacesOpen: boolean;
  setMoreSpacesOpen: (v: boolean) => void;
  rightPanelOpen: boolean;
  setRightPanelOpen: (v: boolean) => void;
  toggleRightPanel: () => void;
  focusMode: boolean;
  toggleFocusMode: () => void;
  canGoBack: boolean;
  canGoForward: boolean;
  goBack: () => void;
  goForward: () => void;
  commandOpen: boolean;
  setCommandOpen: (v: boolean) => void;
  shortcutsOpen: boolean;
  setShortcutsOpen: (v: boolean) => void;
  backupRunning: boolean;
  lastBackupResult: OfflineBackupResult | null;
  lastBackupError: string | null;
  triggerOfflineBackup: () => Promise<void>;
  openExternal: (url: string) => Promise<void>;
  notice: DesktopNotice | null;
  pushNotice: (tone: DesktopNotice['tone'], text: string, options?: PushNoticeOptions) => void;
  clearNotice: () => void;
  /** 修订 R1：Core 正在启动/停止或 workspace 忙碌时禁止触发新切换或备份 */
  workspaceTransitionBusy: boolean;
}

const DesktopContext = createContext<DesktopContextValue | null>(null);

export function DesktopProvider({ children }: { children: ReactNode }) {
  const navigate = useNavigate();
  const location = useLocation();
  const navType = useNavigationType();
  const workspace = useWorkspaceState();
  const [theme, setTheme] = useV2Theme();
  const [appMeta, setAppMeta] = useState<AppMeta | null>(null);
  const [layout, setLayout] = useState<LayoutPrefs>(readLayoutPrefs);
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [commandOpen, setCommandOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [backupRunning, setBackupRunning] = useState(false);
  const [lastBackupResult, setLastBackupResult] = useState<OfflineBackupResult | null>(() => {
    try {
      const raw = sessionStorage.getItem(LAST_BACKUP_STORAGE_KEY);
      if (!raw) return null;
      sessionStorage.removeItem(LAST_BACKUP_STORAGE_KEY);
      return JSON.parse(raw) as OfflineBackupResult;
    } catch {
      return null;
    }
  });
  const [lastBackupError, setLastBackupError] = useState<string | null>(null);
  const [notice, setNotice] = useState<DesktopNotice | null>(null);
  const noticeTimerRef = useRef<number | null>(null);
  const preFocusLayoutRef = useRef<Pick<LayoutPrefs, 'sidebarCollapsed' | 'rightPanelOpen'> | null>(null);
  const prevVaultIdRef = useRef<string | null>(workspace.vault?.vaultId ?? null);
  const lastNotifiedErrorKeyRef = useRef<string | null>(null);

  // 会话内历史导航栈（使桌面无浏览器工具栏时也能清晰后退/前进）
  const [historyState, setHistoryState] = useState<{ keys: string[]; index: number }>(() => ({
    keys: [location.key || `${location.pathname}${location.search}`],
    index: 0,
  }));

  useEffect(() => {
    const entryKey = location.key || `${location.pathname}${location.search}`;
    setHistoryState((prev) => {
      if (prev.keys[prev.index] === entryKey) return prev;
      if (navType === 'REPLACE') {
        const nextKeys = [...prev.keys];
        nextKeys[prev.index] = entryKey;
        return { keys: nextKeys, index: prev.index };
      }
      if (navType === 'POP') {
        const found = prev.keys.lastIndexOf(entryKey);
        if (found >= 0) {
          return { keys: prev.keys, index: found };
        }
      }
      const sliced = prev.keys.slice(0, prev.index + 1);
      const nextKeys = [...sliced, entryKey].slice(-60);
      return { keys: nextKeys, index: nextKeys.length - 1 };
    });
  }, [location.key, location.pathname, location.search, navType]);

  const canGoBack = historyState.index > 0;
  const canGoForward = historyState.index < historyState.keys.length - 1;

  const goBack = useCallback(() => {
    if (historyState.index > 0) {
      navigate(-1);
    }
  }, [historyState.index, navigate]);

  const goForward = useCallback(() => {
    if (historyState.index < historyState.keys.length - 1) {
      navigate(1);
    }
  }, [historyState.index, historyState.keys.length, navigate]);

  // 监听浏览器/桌面联网状态变化
  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // 切换工作空间时清空旧 Vault 的会话草稿，避免跨工作空间残留
  useEffect(() => {
    const nextId = workspace.vault?.vaultId ?? null;
    if (prevVaultIdRef.current && nextId && prevVaultIdRef.current !== nextId) {
      clearVaultDrafts(prevVaultIdRef.current);
    }
    prevVaultIdRef.current = nextId;
  }, [workspace.vault?.vaultId]);

  const pushNotice = useCallback(
    (tone: DesktopNotice['tone'], text: string, options?: PushNoticeOptions) => {
      const id = Date.now();
      setNotice({
        id,
        tone,
        text,
        actionLabel: options?.actionLabel,
        onAction: options?.onAction,
      });
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
      const duration = options?.durationMs ?? (options?.onAction ? 6800 : 4600);
      noticeTimerRef.current = window.setTimeout(() => {
        setNotice((cur) => (cur?.id === id ? null : cur));
      }, duration);
    },
    []
  );

  const clearNotice = useCallback(() => {
    setNotice(null);
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    };
  }, []);

  // 非 /workspace 页面触发工作空间切换/打开失败或锁阻断时，通过 Toast 告知并给出直达工作空间诊断入口
  useEffect(() => {
    if (workspace.mode !== 'desktop' || !workspace.error) {
      lastNotifiedErrorKeyRef.current = null;
      return;
    }
    const errKey = `${workspace.generation ?? 'none'}:${workspace.error.code}:${workspace.error.detailCode ?? ''}:${workspace.error.message}`;
    if (lastNotifiedErrorKeyRef.current === errKey) return;
    lastNotifiedErrorKeyRef.current = errKey;
    if (location.pathname === '/workspace') return;

    if (isSwitchRequiresRestartError(workspace.error)) {
      pushNotice(
        'info',
        '当前版本（V0.1）一个应用进程仅对应一个活动工作空间，更换工作空间请先安全退出拾念后重新打开。',
        {
          actionLabel: '查看退出指引',
          onAction: () => navigate('/workspace'),
          durationMs: 7500,
        }
      );
      return;
    }

    const lockInfo = parseVaultLockPresentation(workspace.error, {
      rejection: workspace.workspaceRejection,
      lockOwner: workspace.lockOwner,
      workspaceCanRetry: workspace.workspaceCanRetry,
    });
    if (lockInfo !== null) {
      pushNotice('warn', `${lockInfo.title}：${lockInfo.backendReason}`, {
        actionLabel: lockInfo.recoverability === 'retryable' ? '查看与重试' : '查看诊断',
        onAction: () => navigate('/workspace'),
        durationMs: 8500,
      });
      return;
    }
    const desc = describeDesktopError(workspace.error);
    pushNotice('error', desc.backendDetail ? `${desc.headline}（${desc.backendDetail}）` : desc.headline, {
      actionLabel: '查看详情',
      onAction: () => navigate('/workspace'),
      durationMs: 7500,
    });
  }, [
    location.pathname,
    navigate,
    pushNotice,
    workspace.error,
    workspace.generation,
    workspace.lockOwner,
    workspace.mode,
    workspace.workspaceCanRetry,
    workspace.workspaceRejection,
  ]);

  // 拉取桌面非敏感元信息（Web 模式跳过，不发 IPC）
  useEffect(() => {
    if (!isDesktopRuntime()) return;
    let alive = true;
    void getAppMetaDesktop().then((res) => {
      if (!alive) return;
      if (res.ok) setAppMeta(res.value);
    });
    return () => {
      alive = false;
    };
  }, [workspace.vault?.vaultId]);

  const setSidebarCollapsed = useCallback((next: boolean) => {
    preFocusLayoutRef.current = null;
    setLayout((prev) => {
      const updated = { ...prev, sidebarCollapsed: next };
      saveLayoutPrefs(updated);
      return updated;
    });
  }, []);

  const toggleSidebar = useCallback(() => {
    preFocusLayoutRef.current = null;
    setLayout((prev) => {
      const updated = { ...prev, sidebarCollapsed: !prev.sidebarCollapsed };
      saveLayoutPrefs(updated);
      return updated;
    });
  }, []);

  const setMoreSpacesOpen = useCallback((next: boolean) => {
    setLayout((prev) => {
      const updated = { ...prev, moreSpacesOpen: next };
      saveLayoutPrefs(updated);
      return updated;
    });
  }, []);

  const setRightPanelOpen = useCallback((next: boolean) => {
    preFocusLayoutRef.current = null;
    setLayout((prev) => {
      const updated = { ...prev, rightPanelOpen: next };
      saveLayoutPrefs(updated);
      return updated;
    });
  }, []);

  const toggleRightPanel = useCallback(() => {
    preFocusLayoutRef.current = null;
    setLayout((prev) => {
      const updated = { ...prev, rightPanelOpen: !prev.rightPanelOpen };
      saveLayoutPrefs(updated);
      return updated;
    });
  }, []);

  const focusMode = layout.sidebarCollapsed && !layout.rightPanelOpen;

  const toggleFocusMode = useCallback(() => {
    setLayout((prev) => {
      const currentlyFocused = prev.sidebarCollapsed && !prev.rightPanelOpen;
      if (!currentlyFocused) {
        preFocusLayoutRef.current = {
          sidebarCollapsed: prev.sidebarCollapsed,
          rightPanelOpen: prev.rightPanelOpen,
        };
        const updated = { ...prev, sidebarCollapsed: true, rightPanelOpen: false };
        saveLayoutPrefs(updated);
        return updated;
      }
      const restore = preFocusLayoutRef.current ?? {
        sidebarCollapsed: false,
        rightPanelOpen: true,
      };
      preFocusLayoutRef.current = null;
      const updated = {
        ...prev,
        sidebarCollapsed: restore.sidebarCollapsed,
        rightPanelOpen: restore.rightPanelOpen,
      };
      saveLayoutPrefs(updated);
      return updated;
    });
  }, []);

  // 同步 CSS 变量 --sidebar-w 与折叠状态属性，供 V2Shell、StatusBar、Rail 弹层与 Legacy 页面外壳共用
  useIsoLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    root.dataset.sidebarCollapsed = layout.sidebarCollapsed ? 'true' : 'false';
    root.style.setProperty('--sidebar-w', layout.sidebarCollapsed ? '56px' : '224px');
  }, [layout.sidebarCollapsed]);

  const workspaceTransitionBusy =
    workspace.busy ||
    workspace.lifecycle === 'opening' ||
    workspace.coreState === 'starting' ||
    workspace.coreState === 'stopping';

  // 统一推导真实运行态（D1 唯一权威来源，绝不因 core.lastError 缺字段或历史已恢复错误误报异常）
  const runtimeStatus = useMemo<DesktopRuntimeStatus>(
    () =>
      deriveDesktopRuntimeStatus({
        mode: workspace.mode,
        lifecycle: workspace.lifecycle,
        hasVault: workspace.vault !== null,
        coreState: workspace.coreState,
        activeError: workspace.error,
        coreLastError: workspace.coreLastError,
        coreRecoveredError: workspace.coreRecoveredError,
        recoveredDismissed: workspace.recoveredErrorDismissed,
        keyProtection: workspace.keyProtection,
        isOnline,
        offlineOnly: workspace.offlineOnly || appMeta?.offlineOnly === true,
      }),
    [
      appMeta?.offlineOnly,
      isOnline,
      workspace.coreLastError,
      workspace.coreRecoveredError,
      workspace.coreState,
      workspace.error,
      workspace.keyProtection,
      workspace.lifecycle,
      workspace.mode,
      workspace.offlineOnly,
      workspace.recoveredErrorDismissed,
      workspace.vault,
    ]
  );

  const runtimeStatusTone: StatusTone = runtimeStatus.tone;

  const triggerOfflineBackup = useCallback(async () => {
    if (!isDesktopRuntime()) {
      pushNotice('info', '当前为 Web 模式，完整停机灾备请在部署主机执行 scripts/backup-all.mjs --offline。');
      return;
    }
    if (workspaceTransitionBusy || backupRunning) {
      pushNotice('warn', '工作空间正在切换或本地核心尚未稳定，请稍后再试。');
      return;
    }
    setBackupRunning(true);
    setLastBackupError(null);
    const res = await runOfflineBackupDesktop();
    setBackupRunning(false);
    if (!res.ok) {
      const desc = describeDesktopError(res.error);
      setLastBackupError(`${desc.headline}（${res.error.code}）`);
      pushNotice('error', desc.headline);
      if (res.error.code === 'ipc_generation_stale' || res.error.code === 'ipc_vault_busy') {
        workspace.reload();
      }
      return;
    }
    setLastBackupResult(res.value);
    if (!res.value.ok || res.value.mode === 'packaged-unavailable') {
      const msg =
        res.value.mode === 'packaged-unavailable'
          ? '当前打包版本暂不具备内置停机灾备能力（packaged-unavailable），未生成备份包。'
          : `停机备份未完成（退出码 ${res.value.exitCode}），请在「设置 → 备份与恢复」查看详情。`;
      setLastBackupError(msg);
      pushNotice('warn', msg);
      return;
    }
    try {
      sessionStorage.setItem(LAST_BACKUP_STORAGE_KEY, JSON.stringify(res.value));
    } catch {
      /* ignore */
    }
    pushNotice(
      'ok',
      res.value.bundlePath ? `停机完整备份已完成：${res.value.bundlePath}` : '停机完整备份已完成。'
    );
  }, [backupRunning, pushNotice, workspace, workspaceTransitionBusy]);

  const openExternal = useCallback(
    async (url: string) => {
      const res = await openSafeExternalUrl(url);
      if (!res.ok) {
        pushNotice('warn', res.reason ?? '外部链接未能打开。');
      }
    },
    [pushNotice]
  );

  const isMac = useMemo(() => {
    if (appMeta?.platform) return appMeta.platform === 'darwin';
    if (typeof navigator !== 'undefined') return /mac/i.test(navigator.platform);
    return false;
  }, [appMeta?.platform]);

  // 全局快捷键总线（严格保护中文/日文输入法组字态）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const target = e.target as HTMLElement | null;
      const isTyping =
        !!target &&
        (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable);
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();

      if (mod && !e.altKey && key === 'k') {
        e.preventDefault();
        setShortcutsOpen(false);
        setCommandOpen((v) => !v);
        return;
      }
      if (mod && e.shiftKey && !e.altKey && key === 'f') {
        e.preventDefault();
        setCommandOpen(false);
        setShortcutsOpen(false);
        navigate('/search?focus=1');
        return;
      }
      if (mod && !e.shiftKey && !e.altKey && key === 'n') {
        e.preventDefault();
        setCommandOpen(false);
        setShortcutsOpen(false);
        navigate('/?mode=capture&focus=1');
        return;
      }
      if (mod && !e.shiftKey && !e.altKey && key === 'b') {
        e.preventDefault();
        toggleSidebar();
        return;
      }
      if (mod && !e.shiftKey && !e.altKey && e.key === '\\') {
        e.preventDefault();
        toggleRightPanel();
        return;
      }
      if (mod && e.shiftKey && !e.altKey && (e.key === '\\' || e.key === '|')) {
        e.preventDefault();
        toggleFocusMode();
        return;
      }
      if (mod && e.shiftKey && !e.altKey && key === 't') {
        e.preventDefault();
        setTheme(theme === 'dark' ? 'paper' : 'dark');
        return;
      }
      // 历史后退 / 前进（Windows/Linux: Alt+←/→；macOS: ⌘[/⌘] 或 Alt+←/→）
      if ((e.altKey && !mod && e.key === 'ArrowLeft') || (isMac && e.metaKey && !e.shiftKey && e.key === '[')) {
        if (!isTyping) {
          e.preventDefault();
          goBack();
          return;
        }
      }
      if ((e.altKey && !mod && e.key === 'ArrowRight') || (isMac && e.metaKey && !e.shiftKey && e.key === ']')) {
        if (!isTyping) {
          e.preventDefault();
          goForward();
          return;
        }
      }
      if (mod && !e.shiftKey && !e.altKey) {
        if (key === '1') {
          e.preventDefault();
          navigate('/');
          return;
        }
        if (key === '2') {
          e.preventDefault();
          navigate('/search');
          return;
        }
        if (key === '3') {
          e.preventDefault();
          navigate('/topics');
          return;
        }
        if (key === '4') {
          e.preventDefault();
          navigate('/graph');
          return;
        }
        if (key === '5') {
          e.preventDefault();
          navigate('/diary');
          return;
        }
        if (e.key === ',') {
          e.preventDefault();
          navigate('/settings');
          return;
        }
      }
      if (!mod && !e.altKey && !isTyping && e.key === '?' && !commandOpen) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (e.key === 'Escape') {
        if (shortcutsOpen) {
          setShortcutsOpen(false);
        } else if (commandOpen) {
          setCommandOpen(false);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    commandOpen,
    goBack,
    goForward,
    isMac,
    navigate,
    setTheme,
    shortcutsOpen,
    theme,
    toggleFocusMode,
    toggleRightPanel,
    toggleSidebar,
  ]);

  const value = useMemo<DesktopContextValue>(
    () => ({
      workspace,
      appMeta,
      isMac,
      modKey: isMac ? '⌘' : 'Ctrl',
      isOnline,
      runtimeStatus,
      runtimeStatusTone,
      sidebarCollapsed: layout.sidebarCollapsed,
      setSidebarCollapsed,
      toggleSidebar,
      moreSpacesOpen: layout.moreSpacesOpen,
      setMoreSpacesOpen,
      rightPanelOpen: layout.rightPanelOpen,
      setRightPanelOpen,
      toggleRightPanel,
      focusMode,
      toggleFocusMode,
      canGoBack,
      canGoForward,
      goBack,
      goForward,
      commandOpen,
      setCommandOpen,
      shortcutsOpen,
      setShortcutsOpen,
      backupRunning,
      lastBackupResult,
      lastBackupError,
      triggerOfflineBackup,
      openExternal,
      notice,
      pushNotice,
      clearNotice,
      workspaceTransitionBusy,
    }),
    [
      appMeta,
      backupRunning,
      canGoBack,
      canGoForward,
      clearNotice,
      commandOpen,
      focusMode,
      goBack,
      goForward,
      isMac,
      isOnline,
      lastBackupError,
      lastBackupResult,
      layout.moreSpacesOpen,
      layout.rightPanelOpen,
      layout.sidebarCollapsed,
      notice,
      openExternal,
      pushNotice,
      runtimeStatus,
      runtimeStatusTone,
      setMoreSpacesOpen,
      setRightPanelOpen,
      setSidebarCollapsed,
      shortcutsOpen,
      toggleFocusMode,
      toggleRightPanel,
      toggleSidebar,
      triggerOfflineBackup,
      workspace,
      workspaceTransitionBusy,
    ]
  );

  return <DesktopContext.Provider value={value}>{children}</DesktopContext.Provider>;
}

export function useDesktop(): DesktopContextValue {
  const ctx = useContext(DesktopContext);
  if (!ctx) {
    throw new Error('useDesktop must be used inside DesktopProvider');
  }
  return ctx;
}
