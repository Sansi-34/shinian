// V2 / 桌面统一工作空间外壳：
// 顶部工作栏（40px）+ 可折叠左侧导航（228px / 56px）+ 三栏工作区（可选二级左栏 / 中央主区 / 可按需展开右侧上下文面板）+ 底部状态栏。
// 完全保留既有 Props 接口向后兼容，所有 V2 页面零破坏平滑升级。
import { useEffect, useState, type MouseEvent, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import DesktopTopbar from './desktop/DesktopTopbar';
import { useDesktop } from './desktop/DesktopContext';
import Rail from './ui/Rail';
import StatusBar from './ui/StatusBar';
import CosmosBackdrop from './ui/CosmosBackdrop';
import { useV2Theme, type V2Theme } from './theme';
import './tokens.css';
import styles from './V2Shell.module.css';

export { type V2Theme, useV2Theme };

export default function V2Shell({
  left,
  leftTitle,
  leftCount,
  mobileLeftLabel,
  mobileTopRight,
  right,
  rightTitle,
  children,
  statusLeft,
  statusRight,
}: {
  left?: ReactNode;
  leftTitle?: string;
  leftCount?: number;
  mobileLeftLabel?: string;
  mobileTopRight?: ReactNode;
  right?: ReactNode;
  rightTitle?: string;
  children: ReactNode;
  statusLeft: ReactNode;
  statusRight?: ReactNode;
}) {
  const [theme, changeTheme] = useV2Theme();
  const { sidebarCollapsed, rightPanelOpen, toggleRightPanel, setShortcutsOpen, modKey, runtimeStatusTone } =
    useDesktop();
  const location = useLocation();
  const [drawerOpen, setDrawerOpen] = useState(false);

  const hasRight = right !== undefined;
  const showRight = hasRight && rightPanelOpen;

  useEffect(() => {
    setDrawerOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDrawerOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [drawerOpen]);

  function handleLeftBodyClick(e: MouseEvent<HTMLDivElement>) {
    if (!drawerOpen) return;
    const target = e.target as HTMLElement | null;
    if (!target) return;
    const actionable = target.closest(
      'a[href], .v2-leftItem:not([data-keep-drawer="true"]), [data-close-drawer="true"]'
    );
    if (actionable) {
      setDrawerOpen(false);
    }
  }

  return (
    <div
      className="v2-root"
      data-v2-theme={theme}
      data-sidebar-collapsed={sidebarCollapsed ? 'true' : 'false'}
    >
      <a href="#v2-main-content" className="v2-skipLink">
        跳到主内容
      </a>
      <CosmosBackdrop active={theme === 'dark'} />
      <DesktopTopbar hasRightPanel={hasRight} />
      <Rail />

      <div
        className={`${styles.shell} ${
          sidebarCollapsed ? styles.shellSidebarCollapsed : styles.shellSidebarExpanded
        }`}
      >
        {left !== undefined && (
          <div className={styles.mobileBar}>
            <button
              type="button"
              className={styles.drawerTrigger}
              onClick={() => setDrawerOpen(true)}
              aria-expanded={drawerOpen}
              aria-controls="v2-left-drawer"
              data-testid="v2-mobile-drawer-btn"
            >
              <svg
                width="15"
                height="15"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.9"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M9 4v16" />
              </svg>
              <span className={styles.mobileBarTitle}>{mobileLeftLabel ?? leftTitle ?? '列表'}</span>
              {leftCount !== undefined && <span className={styles.mobileCount}>{leftCount}</span>}
            </button>
            {mobileTopRight && <div className={styles.mobileBarRight}>{mobileTopRight}</div>}
          </div>
        )}

        {left !== undefined && drawerOpen && (
          <button
            type="button"
            className={styles.drawerScrim}
            aria-label="关闭抽屉"
            onClick={() => setDrawerOpen(false)}
          />
        )}

        {left !== undefined && (
          <nav
            id="v2-left-drawer"
            className={`${styles.left}${drawerOpen ? ' ' + styles.leftOpen : ''}`}
            aria-label={leftTitle ?? '列表'}
          >
            <div className={styles.colHead}>
              <h1>{leftTitle}</h1>
              {leftCount !== undefined && <span className={styles.headCount}>{leftCount}</span>}
              <button
                type="button"
                className={styles.drawerClose}
                onClick={() => setDrawerOpen(false)}
                aria-label="关闭抽屉"
              >
                ✕
              </button>
            </div>
            <div className={styles.leftBody} onClick={handleLeftBodyClick}>
              {left}
            </div>
          </nav>
        )}

        <main id="v2-main-content" tabIndex={-1} className={styles.center}>
          {children}
        </main>

        {showRight && (
          <aside className={styles.right} aria-label={rightTitle ?? '上下文面板'}>
            <div className={styles.colHead}>
              <h1>{rightTitle ?? '上下文'}</h1>
              <button
                type="button"
                className={styles.rightCloseBtn}
                onClick={toggleRightPanel}
                title={`收起右侧面板 (${modKey}+\\)`}
                aria-label="收起右侧上下文面板"
              >
                ×
              </button>
            </div>
            <div className={styles.rightBody}>{right}</div>
          </aside>
        )}
      </div>

      <StatusBar
        tone={runtimeStatusTone}
        left={statusLeft}
        right={
          <>
            <button
              type="button"
              className={styles.themeBtn}
              onClick={() => setShortcutsOpen(true)}
              title="查看键盘快捷键 (?)"
            >
              快捷键 ?
            </button>
            <button
              type="button"
              className={styles.themeBtn}
              onClick={() => changeTheme(theme === 'dark' ? 'paper' : 'dark')}
            >
              {theme === 'dark' ? '纸墨浅色' : '静夜深色'}
            </button>
            {statusRight}
          </>
        }
      />
    </div>
  );
}
