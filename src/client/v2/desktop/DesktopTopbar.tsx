/**
 * src/client/v2/desktop/DesktopTopbar.tsx
 * 统一桌面工作区顶栏（40px）：
 *  - 绝不模拟 macOS 红黄绿窗口控制按钮作为 Windows 窗口控制（窗口框完全交给 OS 原生标题栏）；
 *  - 提供可折叠侧栏开关、后退/前进历史导航、工作空间切换菜单、全局搜索/命令面板触发、真实本地/联网运行状态与右侧上下文面板开关；
 *  - 承载带可选「撤销」动作的右下角克制 Toast 提示。
 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useV2Theme } from '../theme';
import { useDesktop } from './DesktopContext';
import styles from './DesktopTopbar.module.css';

export default function DesktopTopbar({
  hasRightPanel = false,
  toastOnly = false,
}: {
  hasRightPanel?: boolean;
  toastOnly?: boolean;
}) {
  const navigate = useNavigate();
  const [theme, changeTheme] = useV2Theme();
  const {
    workspace,
    isMac,
    modKey,
    runtimeStatus,
    runtimeStatusTone,
    sidebarCollapsed,
    toggleSidebar,
    rightPanelOpen,
    toggleRightPanel,
    canGoBack,
    canGoForward,
    goBack,
    goForward,
    setCommandOpen,
    workspaceTransitionBusy,
    notice,
    clearNotice,
  } = useDesktop();

  const [vaultMenuOpen, setVaultMenuOpen] = useState(false);
  const [noticeActionBusy, setNoticeActionBusy] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setNoticeActionBusy(false);
  }, [notice?.id]);

  useEffect(() => {
    if (!vaultMenuOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setVaultMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setVaultMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [vaultMenuOpen]);

  const isDesktop = workspace.mode === 'desktop';

  const vaultLabel = !isDesktop
    ? '本地单实例（Web）'
    : workspace.vault?.label?.trim() ||
      (workspace.vault?.vaultPath ? workspace.vault.vaultPath.split(/[\\/]/).filter(Boolean).pop() : null) ||
      (workspace.lifecycle === 'opening' ? '正在切换工作空间…' : '未选择工作空间');

  const statusText = runtimeStatus.topbarLabel;
  const statusTone = runtimeStatusTone;
  const backHint = isMac ? '⌘[' : 'Alt+←';
  const forwardHint = isMac ? '⌘]' : 'Alt+→';

  return (
    <>
      {!toastOnly && <header className={styles.topbar} aria-label="工作空间顶栏">
        <div className={styles.leftGroup}>
          <button
            type="button"
            className={`${styles.iconBtn} ${styles.sidebarToggleBtn} ${!sidebarCollapsed ? styles.iconBtnActive : ''}`}
            onClick={toggleSidebar}
            title={sidebarCollapsed ? `展开左侧导航 (${modKey}+B)` : `折叠左侧导航 (${modKey}+B)`}
            aria-label={sidebarCollapsed ? '展开左侧导航' : '折叠左侧导航'}
            aria-pressed={!sidebarCollapsed}
            data-testid="topbar-sidebar-toggle"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M9 4v16" />
              {!sidebarCollapsed && <path d="M6 8v8" opacity="0.55" />}
            </svg>
          </button>

          <div className={styles.historyGroup} role="group" aria-label="历史页面导航">
            <button
              type="button"
              className={styles.iconBtn}
              disabled={!canGoBack}
              onClick={goBack}
              title={`返回上一页 (${backHint})`}
              aria-label="返回上一页"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m15 18-6-6 6-6" />
              </svg>
            </button>
            <button
              type="button"
              className={styles.iconBtn}
              disabled={!canGoForward}
              onClick={goForward}
              title={`前进到下一页 (${forwardHint})`}
              aria-label="前进到下一页"
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="m9 18 6-6-6-6" />
              </svg>
            </button>
          </div>

          <div className={styles.vaultWrap} ref={menuRef}>
            <button
              type="button"
              className={styles.vaultBtn}
              onClick={() => (isDesktop ? setVaultMenuOpen((v) => !v) : navigate('/workspace'))}
              aria-expanded={vaultMenuOpen}
              aria-haspopup={isDesktop ? 'menu' : undefined}
              title={isDesktop ? '切换或管理本地工作空间 (Vault)' : '查看工作空间说明'}
            >
              <span className={`${styles.dot} ${styles[`dot_${statusTone}`]}`} aria-hidden="true" />
              <span className={styles.vaultName}>{vaultLabel}</span>
              {isDesktop && (
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d="m6 9 6 6 6-6" />
                </svg>
              )}
            </button>

            {isDesktop && vaultMenuOpen && (
              <div className={styles.vaultMenu} role="menu" aria-label="工作空间菜单" data-testid="topbar-vault-menu">
                {workspace.vault && (
                  <div className={styles.menuHead}>
                    <div className={styles.menuVaultTitle}>{workspace.vault.label ?? '当前工作空间'}</div>
                    <div className={styles.menuVaultPath} title={workspace.vault.vaultPath}>
                      {workspace.vault.vaultPath}
                    </div>
                  </div>
                )}

                {workspace.hotSwitchDisabled && (
                  <div className={styles.menuSection} data-testid="topbar-single-vault-note">
                    <div className={styles.menuLabel}>V0.1 单进程单工作空间</div>
                    <div className={styles.menuVaultPath}>
                      运行中不支持热切换；如需更换或新建工作空间，请先安全关闭拾念，待核心退出并释放锁后重新打开。
                    </div>
                  </div>
                )}

                {workspace.recent.length > 0 && (
                  <div className={styles.menuSection}>
                    <div className={styles.menuLabel}>
                      {workspace.hotSwitchDisabled ? '最近工作空间（重启后可选择）' : '最近工作空间'}
                    </div>
                    {workspace.recent.slice(0, 5).map((item) => {
                      const isCurrent = workspace.vault?.vaultId === item.vaultId;
                      const openable = item.pathExists && item.recognized;
                      return (
                        <button
                          key={item.vaultId}
                          type="button"
                          role="menuitem"
                          className={`${styles.menuItem} ${isCurrent ? styles.menuItemActive : ''}`}
                          disabled={workspace.hotSwitchDisabled || workspaceTransitionBusy || isCurrent || !openable}
                          onClick={() => {
                            setVaultMenuOpen(false);
                            if (workspace.hotSwitchDisabled) {
                              navigate('/workspace');
                              return;
                            }
                            workspace.switchToVault(item.vaultId);
                          }}
                          title={
                            workspace.hotSwitchDisabled && !isCurrent
                              ? 'V0.1 不支持运行中热切换：请先安全退出拾念后重新打开'
                              : item.vaultPath
                          }
                        >
                          <span className={styles.menuItemText}>
                            {item.label ?? item.vaultPath.split(/[\\/]/).filter(Boolean).pop() ?? item.vaultPath}
                          </span>
                          <span className={styles.menuItemMeta}>
                            {isCurrent
                              ? '当前'
                              : !item.pathExists
                                ? '缺失'
                                : !item.recognized
                                  ? '无效'
                                  : workspace.hotSwitchDisabled
                                    ? '需退出后打开'
                                    : '打开'}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                <div className={styles.menuSep} />
                <div className={styles.menuSection}>
                  {workspace.hotSwitchDisabled ? (
                    <button
                      type="button"
                      role="menuitem"
                      className={styles.menuItem}
                      data-testid="topbar-restart-switch-guide-btn"
                      onClick={() => {
                        setVaultMenuOpen(false);
                        navigate('/workspace');
                      }}
                    >
                      <span className={styles.menuItemText}>更换或新建工作空间（退出后重启引导）</span>
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.menuItem}
                        disabled={workspaceTransitionBusy}
                        onClick={() => {
                          setVaultMenuOpen(false);
                          workspace.openExistingVault();
                        }}
                      >
                        <span className={styles.menuItemText}>打开已有工作空间…</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className={styles.menuItem}
                        disabled={workspaceTransitionBusy}
                        onClick={() => {
                          setVaultMenuOpen(false);
                          workspace.createNewVault();
                        }}
                      >
                        <span className={styles.menuItemText}>创建本地工作空间…</span>
                      </button>
                    </>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.menuItem}
                    onClick={() => {
                      setVaultMenuOpen(false);
                      navigate('/workspace');
                    }}
                  >
                    <span className={styles.menuItemText}>查看工作空间状态与停机诊断</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        <button
          type="button"
          className={styles.searchTrigger}
          onClick={() => setCommandOpen(true)}
          aria-label={`打开全局搜索与命令面板 (${modKey}+K)`}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="11" cy="11" r="7" />
            <path d="m20 20-3.5-3.5" />
          </svg>
          <span className={styles.searchPlaceholder}>搜索念头、主题、资料、记忆或输入命令…</span>
          <kbd className={styles.kbd}>{modKey}K</kbd>
        </button>

        <div className={styles.rightGroup}>
          <button
            type="button"
            className={`${styles.statusPill} ${styles[`pill_${statusTone}`]}`}
            onClick={() => navigate(isDesktop ? '/workspace' : '/settings')}
            title={runtimeStatus.topbarTitle}
            data-testid="desktop-runtime-status-pill"
            data-status-kind={runtimeStatus.kind}
            data-status-tone={statusTone}
            data-core-state={workspace.coreState ?? 'none'}
            data-local-service-stopped={String(runtimeStatus.localServiceStopped)}
          >
            <span className={`${styles.dot} ${styles[`dot_${statusTone}`]}`} aria-hidden="true" />
            <span>{statusText}</span>
          </button>

          <button
            type="button"
            className={styles.iconBtn}
            onClick={() => changeTheme(theme === 'dark' ? 'paper' : 'dark')}
            title={theme === 'dark' ? `切换到浅色纸墨主题 (${modKey}+Shift+T)` : `切换到深色静夜主题 (${modKey}+Shift+T)`}
            aria-label={theme === 'dark' ? '切换到浅色纸墨主题' : '切换到深色静夜主题'}
          >
            {theme === 'dark' ? (
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
              </svg>
            ) : (
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z" />
              </svg>
            )}
          </button>

          {hasRightPanel && (
            <button
              type="button"
              className={`${styles.iconBtn} ${rightPanelOpen ? styles.iconBtnActive : ''}`}
              onClick={toggleRightPanel}
              title={rightPanelOpen ? `收起右侧上下文面板 (${modKey}+\\)` : `展开右侧上下文面板 (${modKey}+\\)`}
              aria-label={rightPanelOpen ? '收起右侧上下文面板' : '展开右侧上下文面板'}
              aria-pressed={rightPanelOpen}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M15 4v16" />
              </svg>
            </button>
          )}
        </div>
      </header>}

      {notice && (
        <div
          className={`${styles.toast} ${styles[`toast_${notice.tone}`]}`}
          role={notice.tone === 'error' ? 'alert' : 'status'}
          aria-live={notice.tone === 'error' ? 'assertive' : 'polite'}
        >
          <span className={styles.toastText}>{notice.text}</span>
          {notice.actionLabel && notice.onAction && (
            <button
              type="button"
              className={styles.toastAction}
              disabled={noticeActionBusy}
              onClick={() => {
                if (noticeActionBusy) return;
                setNoticeActionBusy(true);
                const run = notice.onAction;
                clearNotice();
                void Promise.resolve(run?.()).finally(() => setNoticeActionBusy(false));
              }}
            >
              {notice.actionLabel}
            </button>
          )}
          <button type="button" className={styles.toastClose} onClick={clearNotice} aria-label="关闭提示">
            ×
          </button>
        </div>
      )}
    </>
  );
}
