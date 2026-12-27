// V2 / 桌面统一导航单侧栏（macOS Tahoe 磨砂毛玻璃 × 拾念原生 1.75px 克制单色线性图标）：
//  - 顶部整合折叠开关、快速开启新对话与 Spotlight 风格磨砂搜索槽（⌘/Ctrl+K），彻底取代旧顶栏；
//  - 100% 延续拾念原有 1.75px 单色几何线性图标（今天、念头、日程、成长 + 默认折叠的「知识与工具」）；
//  - 中部自然收纳「最近对话」轻量列表，取代首页原本占宽的第二侧栏；
//  - 底部整合「设置」与「浅色/深色」单色线性切换图标，彻底取代旧底部状态栏。
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import type { Conversation } from '../../types';
import { useDesktop } from '../desktop/DesktopContext';
import {
  deleteVaultConversation,
  getVaultConversationSnapshot,
  hydrateVaultConversations,
  refreshConversationList,
  selectVaultConversation,
  startNewBlankConversation,
  subscribeVaultConversations,
} from '../home/conversationStore';
import { preloadRouteChunk } from '../routePreloader';
import { useV2Theme } from '../theme';
import styles from './Rail.module.css';

type IconName = keyof typeof ICONS;
type RailItem = { to: string; label: string; icon: IconName; end?: boolean; badge?: string };

const CORE_SPACES: RailItem[] = [
  { to: '/', label: '今天', icon: 'home', end: true },
  { to: '/search', label: '念头', icon: 'list' },
  { to: '/schedule', label: '日程', icon: 'clock' },
  { to: '/diary', label: '成长', icon: 'diary' },
];

const WORKSPACES: RailItem[] = [
  { to: '/topics', label: '主题', icon: 'grid' },
  { to: '/graph', label: '知识大脑', icon: 'graph' },
  { to: '/experiences', label: '经验库', icon: 'star' },
  { to: '/resources', label: '个人资料', icon: 'doc' },
  { to: '/plans', label: '规划', icon: 'plan' },
  { to: '/activity', label: '动态曲线', icon: 'pulse' },
  { to: '/memories', label: '个人记忆', icon: 'memory' },
  { to: '/research', label: '深度研究', icon: 'search' },
  { to: '/ask', label: '问我的记录', icon: 'chat' },
];

const ICONS = {
  home: 'M3 10.5 12 3l9 7.5M5 9.5V21h14V9.5',
  list: 'M4 6h16M4 12h11M4 18h7',
  grid: 'M3 4h8v7H3zM13 4h8v7h-8zM3 13h18v7H3z',
  plan: 'M5 6h14M5 12h10M5 18h7M16.5 14.5l2 2 3.5-3.5',
  chat: 'M4 5h16v11H9l-5 4z',
  doc: 'M6 3.5h8.5L19 8v12.5H6zM14 3.5V8h4.5M9 12h7M9 16h5',
  graph: 'M6 7a2 2 0 1 0 0-.01M18 9a2 2 0 1 0 0-.01M11 18a2 2 0 1 0 0-.01M8 8l8 1M7.3 9l2.7 7M16.5 11l-4 5.2',
  diary: 'M5 4.5h12.5A1.5 1.5 0 0 1 19 6v13.5H6.5A1.5 1.5 0 0 1 5 18zM9 4.5v15M12 9h4M12 13h3',
  refresh: 'M4 12a8 8 0 1 0 2.4-5.7M4 4v4h4',
  memory: 'M5 5h14v14H5zM9 9h6M9 13h6M9 17h3',
  gear: 'M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  dots: 'M5 12h.01M12 12h.01M19 12h.01',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9l-5.2 2.8 1-5.9-4.3-4.1 5.9-.8z',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7.5V12l3 2',
  pulse: 'M3 12h4l2.5-6 5 12 2.5-6H21',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M20 20l-4-4',
  vault: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  alert: 'M12 3 2.5 20h19L12 3zM12 9.5v4.5M12 17h.01',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z',
  chevron: 'm9 6 6 6-6 6',
  plus: 'M12 5v14M5 12h14',
  sidebar: 'M3 5.5A1.5 1.5 0 0 1 4.5 4h15A1.5 1.5 0 0 1 21 5.5v13a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5zM9 4v16',
} as const;

function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name]} />
    </svg>
  );
}

function NavItem({
  item,
  collapsed,
  className,
  testId,
}: {
  item: RailItem;
  collapsed: boolean;
  className?: string;
  testId?: string;
}) {
  return (
    <NavLink
      to={item.to}
      end={item.end}
      onMouseEnter={() => preloadRouteChunk(item.to)}
      onFocus={() => preloadRouteChunk(item.to)}
      className={({ isActive }) =>
        [styles.link, isActive ? styles.active : '', className ?? ''].filter(Boolean).join(' ')
      }
      aria-label={item.label}
      title={collapsed ? item.label : undefined}
      data-testid={testId}
    >
      <span className={styles.iconBox}>
        <Icon name={item.icon} />
      </span>
      <span className={styles.navLabel}>{item.label}</span>
      {item.badge && !collapsed && <span className={styles.navBadge}>{item.badge}</span>}
      {collapsed && <span className={styles.tip}>{item.label}</span>}
      <span className={styles.tabLabel} aria-hidden="true">
        {item.label}
      </span>
    </NavLink>
  );
}

function DeleteConversationDialog({ vaultId, conversation, onClose }: {
  vaultId: string;
  conversation: Conversation;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const description = useId();
  const sending = useRef(false);
  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    return () => panel.close();
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function remove() {
    if (sending.current || error) return;
    sending.current = true;
    setBusy(true);
    try {
      await deleteVaultConversation(vaultId, conversation);
      onClose();
    } catch (err) {
      const status = (err as { status?: number } | null)?.status;
      setError(status === 409
        ? '这段对话有更新，本次未删除。请关闭窗口，查看最新内容后再决定。'
        : '未能确认删除结果。请关闭窗口，核对最近对话列表。');
      setBusy(false);
      void refreshConversationList(vaultId).catch(() => {});
    }
  }

  return (
    <dialog
      ref={dialog}
      aria-labelledby={title}
      aria-describedby={description}
      className={styles.deleteDialog}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <h2 id={title}>删除这段对话？</h2>
      <div id={description}>
        <p className={styles.deleteTitle}>「{conversation.title || '新对话'}」</p>
        <p className={styles.deleteDetail}>
          将删除全部 {conversation.messageCount} 条消息、摘要和以这段对话为主要来源的记忆。正在生成的回复也会停止。此操作无法撤销。
        </p>
      </div>
      {error && <p className={styles.deleteError} role="alert">{error}</p>}
      <footer>
        <button type="button" onClick={onClose} disabled={busy}>{error ? '关闭' : '取消'}</button>
        {!error && (
          <button type="button" className={styles.confirmDelete} disabled={busy} onClick={() => void remove()}>
            {busy ? '删除中…' : '确认删除'}
          </button>
        )}
      </footer>
    </dialog>
  );
}

export default function Rail() {
  const location = useLocation();
  const navigate = useNavigate();
  const [moreOpen, setMoreOpen] = useState(false);
  const [theme, changeTheme] = useV2Theme();
  const {
    workspace,
    runtimeStatus,
    sidebarCollapsed,
    toggleSidebar,
    moreSpacesOpen,
    setMoreSpacesOpen,
    setCommandOpen,
    modKey,
  } = useDesktop();

  const vaultId = workspace.vault?.vaultId ?? 'default';
  const [convSnap, setConvSnap] = useState(() => getVaultConversationSnapshot(vaultId));
  const [pendingDelete, setPendingDelete] = useState<{ vaultId: string; conversation: Conversation } | null>(null);

  useEffect(() => {
    setPendingDelete(null);
    setConvSnap(getVaultConversationSnapshot(vaultId));
    const unsub = subscribeVaultConversations(vaultId, () => {
      setConvSnap(getVaultConversationSnapshot(vaultId));
    });
    void hydrateVaultConversations(vaultId);
    return unsub;
  }, [vaultId]);

  const isDesktop = workspace.mode === 'desktop';
  const vaultAlert = isDesktop && runtimeStatus.showRailAlert;
  const vaultAlertLabel = runtimeStatus.railAlertLabel || '工作空间异常';

  useEffect(() => setMoreOpen(false), [location.pathname]);
  useEffect(() => {
    if (!moreOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [moreOpen]);

  const inWorkspaces = WORKSPACES.some(
    (m) => location.pathname === m.to || location.pathname.startsWith(m.to + '/')
  );

  function handleStartNewChat() {
    startNewBlankConversation(vaultId);
    if (location.pathname !== '/') {
      navigate('/');
    }
  }

  function handleSelectConversation(conv: Conversation) {
    void selectVaultConversation(vaultId, conv.id);
    if (location.pathname !== '/') {
      navigate('/');
    }
  }

  return (
    <>
      <aside
        className={`${styles.rail} ${sidebarCollapsed ? styles.collapsed : styles.expanded}`}
        aria-label="主导航"
      >
        {/* 桌面端侧栏头部：极简应用标识 + 折叠侧栏 + 开启新对话 */}
        <div className={`${styles.headerArea} ${styles.desktopOnly}`}>
          {!sidebarCollapsed && <span className={styles.brandName}>拾念</span>}
          <div className={styles.headerActions}>
            <button
              type="button"
              className={styles.iconActionBtn}
              onClick={toggleSidebar}
              title={sidebarCollapsed ? `展开侧边栏 (${modKey}+B)` : `折叠侧边栏 (${modKey}+B)`}
              aria-label={sidebarCollapsed ? '展开侧边栏' : '折叠侧边栏'}
              data-testid="topbar-sidebar-toggle"
            >
              <Icon name="sidebar" size={15} />
            </button>
            {!sidebarCollapsed && (
              <button
                type="button"
                className={styles.iconActionBtn}
                onClick={handleStartNewChat}
                title="开启新对话"
                aria-label="开启新对话"
                data-testid="rail-new-chat-btn"
              >
                <Icon name="plus" size={15} />
              </button>
            )}
          </div>
        </div>

        {/* Spotlight 风格磨砂搜索槽 */}
        <div className={`${styles.searchWrap} ${styles.desktopOnly}`}>
          {!sidebarCollapsed ? (
            <button
              type="button"
              className={styles.searchSlot}
              onClick={() => setCommandOpen(true)}
              aria-label={`打开全局搜索与命令面板 (${modKey}+K)`}
              data-testid="rail-search-trigger"
            >
              <span className={styles.searchSlotLeft}>
                <Icon name="search" size={13} />
                <span>搜索</span>
              </span>
              <kbd className={styles.searchKbd}>{modKey === '⌘' ? '⌘K' : 'Ctrl K'}</kbd>
            </button>
          ) : (
            <button
              type="button"
              className={styles.link}
              onClick={() => setCommandOpen(true)}
              aria-label="搜索"
              title={`搜索 (${modKey}+K)`}
            >
              <span className={styles.iconBox}>
                <Icon name="search" size={16} />
              </span>
              <span className={styles.tip}>搜索</span>
            </button>
          )}
        </div>

        <div className={styles.scrollArea}>
          <div className={styles.group}>
            {CORE_SPACES.map((item) => (
              <NavItem key={item.to} item={item} collapsed={sidebarCollapsed} />
            ))}

            {/* 展开态：默认折叠的「知识与工具」线性行 */}
            {!sidebarCollapsed ? (
              <div className={styles.desktopOnly}>
                <button
                  type="button"
                  className={styles.moreRowBtn}
                  onClick={() => setMoreSpacesOpen(!moreSpacesOpen)}
                  aria-expanded={moreSpacesOpen}
                >
                  <span className={styles.moreRowLeft}>
                    <span className={styles.iconBox}>
                      <Icon name="dots" size={16} />
                    </span>
                    <span>知识与工具</span>
                    {inWorkspaces && !moreSpacesOpen && (
                      <span className={styles.activeDot} aria-label="当前位于知识与工具内" />
                    )}
                  </span>
                  <span className={`${styles.chevron} ${moreSpacesOpen ? styles.chevronOpen : ''}`}>
                    <Icon name="chevron" size={13} />
                  </span>
                </button>
                {moreSpacesOpen && (
                  <div className={styles.subGroup}>
                    {WORKSPACES.map((item) => (
                      <NavItem key={item.to} item={item} collapsed={false} />
                    ))}
                  </div>
                )}
              </div>
            ) : (
              <div className={styles.desktopOnly}>
                <button
                  type="button"
                  className={[styles.link, moreOpen || inWorkspaces ? styles.active : '']
                    .filter(Boolean)
                    .join(' ')}
                  onClick={() => setMoreOpen((v) => !v)}
                  aria-label="知识与工具"
                  aria-expanded={moreOpen}
                  aria-haspopup="menu"
                >
                  <span className={styles.iconBox}>
                    <Icon name="dots" />
                  </span>
                  <span className={styles.tip}>知识与工具</span>
                </button>
              </div>
            )}
          </div>

          {/* 展开态：最近对话直接收纳在单侧栏下半区，消除臃肿第二侧栏 */}
          {!sidebarCollapsed && (
            <div className={`${styles.recentSection} ${styles.desktopOnly}`}>
              <div className={styles.recentHead}>
                <span className={styles.recentLabel}>最近对话</span>
                <button
                  type="button"
                  className={styles.recentNewBtn}
                  onClick={handleStartNewChat}
                >
                  + 新建
                </button>
              </div>
              {convSnap.conversations.length > 0 && (
                <div className={styles.recentList}>
                  {convSnap.conversations.slice(0, 10).map((conv) => {
                    const isSelected = location.pathname === '/' && convSnap.activeConversationId === conv.id;
                    return (
                      <div
                        key={conv.id}
                        className={`${styles.recentRow} ${isSelected ? styles.recentRowActive : ''}`}
                      >
                        <button
                          type="button"
                          className={styles.recentTitleBtn}
                          aria-current={isSelected ? 'page' : undefined}
                          onClick={() => handleSelectConversation(conv)}
                          title={conv.title}
                        >
                          {conv.title || '新对话'}
                        </button>
                        <button
                          type="button"
                          className={styles.recentDelBtn}
                          title="删除对话"
                          aria-haspopup="dialog"
                          aria-label={`删除对话 ${conv.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setPendingDelete({ vaultId, conversation: conv });
                          }}
                        >
                          ×
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 底部极简工具栏：设置 + 浅色/深色切换（取代旧底部状态栏） */}
        <div className={styles.bottomArea}>
          {vaultAlert && (
            <NavItem
              item={{ to: '/workspace', label: vaultAlertLabel, icon: 'alert' }}
              collapsed={sidebarCollapsed}
              className={`${styles.desktopOnly} ${styles.alertLink}`}
              testId="rail-vault-alert"
            />
          )}

          {!sidebarCollapsed ? (
            <div className={`${styles.bottomToolbar} ${styles.desktopOnly}`}>
              <NavLink
                to="/settings"
                onMouseEnter={() => preloadRouteChunk('/settings')}
                className={({ isActive }) =>
                  `${styles.bottomSettingsLink} ${isActive ? styles.bottomSettingsActive : ''}`
                }
              >
                <Icon name="gear" size={15} />
                <span>设置</span>
              </NavLink>
              <div className={styles.bottomIcons}>
                <button
                  type="button"
                  className={styles.iconActionBtn}
                  onClick={() => changeTheme(theme === 'dark' ? 'paper' : 'dark')}
                  title={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
                  aria-label={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
                  data-testid="rail-theme-toggle"
                >
                  <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
                </button>
              </div>
            </div>
          ) : (
            <div className={`${styles.collapsedBottomGroup} ${styles.desktopOnly}`}>
              <NavItem item={{ to: '/settings', label: '设置', icon: 'gear' }} collapsed={true} />
              <button
                type="button"
                className={styles.link}
                onClick={() => changeTheme(theme === 'dark' ? 'paper' : 'dark')}
                aria-label={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
                title={theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
                data-testid="rail-theme-toggle"
              >
                <span className={styles.iconBox}>
                  <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
                </span>
                <span className={styles.tip}>{theme === 'dark' ? '浅色模式' : '深色模式'}</span>
              </button>
            </div>
          )}

          {/* 移动端底栏「更多」触发钮 */}
          <button
            type="button"
            className={`${styles.link} ${styles.mobileOnly} ${moreOpen || inWorkspaces ? styles.activeMobile : ''}`}
            onClick={() => setMoreOpen((v) => !v)}
            aria-label="更多"
            aria-expanded={moreOpen}
            aria-haspopup="menu"
          >
            <span className={styles.iconBox}>
              <Icon name="dots" />
            </span>
            <span className={styles.tabLabel} aria-hidden="true">
              更多
            </span>
          </button>
        </div>
      </aside>

      {pendingDelete?.vaultId === vaultId && (
        <DeleteConversationDialog
          key={pendingDelete.conversation.id}
          vaultId={vaultId}
          conversation={pendingDelete.conversation}
          onClose={() => setPendingDelete(current => current === pendingDelete ? null : current)}
        />
      )}

      {moreOpen && (
        <>
          <button
            type="button"
            className={styles.scrim}
            aria-label="关闭知识与工具菜单"
            onClick={() => setMoreOpen(false)}
          />
          <div className={styles.panel} role="menu" aria-label="知识与工具" data-testid="rail-more-panel">
            <div className={styles.panelLabel}>知识与工具</div>
            {WORKSPACES.map((m) => (
              <NavLink
                key={m.to}
                to={m.to}
                role="menuitem"
                className={({ isActive }) =>
                  [styles.panelItem, isActive ? styles.panelItemActive : ''].filter(Boolean).join(' ')
                }
                onClick={() => setMoreOpen(false)}
              >
                <Icon name={m.icon} size={15} />
                {m.label}
              </NavLink>
            ))}
            <div className={styles.panelSep} aria-hidden="true" />
            <NavLink
              to="/settings"
              role="menuitem"
              className={({ isActive }) =>
                [styles.panelItem, isActive ? styles.panelItemActive : ''].filter(Boolean).join(' ')
              }
              onClick={() => setMoreOpen(false)}
            >
              <Icon name="gear" size={15} />
              设置
            </NavLink>
            {isDesktop && (
              <NavLink
                to="/workspace"
                role="menuitem"
                className={({ isActive }) =>
                  [styles.panelItem, isActive ? styles.panelItemActive : ''].filter(Boolean).join(' ')
                }
                onClick={() => setMoreOpen(false)}
              >
                <Icon name="vault" size={15} />
                工作空间 (Vault)
              </NavLink>
            )}
            <button
              type="button"
              role="menuitem"
              className={`${styles.panelItem} ${styles.mobileOnly}`}
              onClick={() => {
                changeTheme(theme === 'dark' ? 'paper' : 'dark');
                setMoreOpen(false);
              }}
            >
              <Icon name={theme === 'dark' ? 'sun' : 'moon'} size={15} />
              {theme === 'dark' ? '切换到浅色模式' : '切换到深色模式'}
            </button>
          </div>
        </>
      )}
    </>
  );
}
