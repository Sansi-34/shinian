// V2 / 桌面统一导航栏（DESKTOP-006-UI 信息架构收敛）：
//  - 六大核心空间清晰置顶/主位：今天、念头、主题、知识大脑、成长、设置；
//  - 扩展工作台（规划、日程、经验库、个人资料、个人记忆、深度研究、问我的记录、阶段回顾、操作动态）
//    收纳于默认折叠、可记忆状态的「更多空间」分组，零删减必要能力、大幅减少视觉拥挤；
//  - 重复入口去重：工作空间切换由顶栏 Vault 药丸与「设置 → 工作空间」统一承载，
//    仅在 Vault 异常或主密钥保护降级时在底部显式警示直达 `/workspace`；
//    低频停机灾备统一归入「设置 → 备份与恢复」与命令面板（⌘/Ctrl+K）。
import { useEffect, useState } from 'react';
import { NavLink, useLocation } from 'react-router-dom';
import api from '../../api';
import { useDesktop } from '../desktop/DesktopContext';
import { preloadRouteChunk } from '../routePreloader';
import { useV2Theme } from '../theme';
import styles from './Rail.module.css';

type IconName = keyof typeof ICONS;
type RailItem = { to: string; label: string; icon: IconName; end?: boolean; badge?: string };

const CORE_SPACES: RailItem[] = [
  { to: '/', label: '今天', icon: 'home', end: true },
  { to: '/search', label: '念头', icon: 'list' },
  { to: '/topics', label: '主题', icon: 'grid' },
  { to: '/graph', label: '知识大脑', icon: 'graph' },
  { to: '/diary', label: '成长', icon: 'diary' },
];

const WORKSPACES: RailItem[] = [
  { to: '/plans', label: '规划', icon: 'plan' },
  { to: '/schedule', label: '日程', icon: 'clock' },
  { to: '/experiences', label: '经验库', icon: 'star' },
  { to: '/resources', label: '个人资料', icon: 'doc' },
  { to: '/memories', label: '个人记忆', icon: 'memory' },
  { to: '/research', label: '深度研究', icon: 'search' },
  { to: '/ask', label: '问我的记录', icon: 'chat' },
  { to: '/review', label: '阶段回顾', icon: 'refresh' },
  { to: '/activity', label: '操作动态', icon: 'pulse' },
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
  gear: 'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6',
  dots: 'M5 12h.01M12 12h.01M19 12h.01',
  star: 'M12 3.5l2.6 5.4 5.9.8-4.3 4.1 1 5.9L12 16.9l-5.2 2.8 1-5.9-4.3-4.1 5.9-.8z',
  clock: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18M12 7.5V12l3 2',
  pulse: 'M3 12h4l2.5-6 5 12 2.5-6H21',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14M20 20l-4-4',
  vault: 'M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
  alert: 'M12 3 2.5 20h19L12 3zM12 9.5v4.5M12 17h.01',
  sun: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2v2M12 20v2M2 12h2M20 12h2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M19.1 4.9l-1.4 1.4M6.3 17.7l-1.4 1.4',
  moon: 'M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z',
  out: 'M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10',
  chevron: 'm9 6 6 6-6 6',
} as const;

function Icon({ name, size = 17 }: { name: IconName; size?: number }) {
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

export default function Rail() {
  const location = useLocation();
  const [moreOpen, setMoreOpen] = useState(false);
  const [theme, changeTheme] = useV2Theme();
  const { workspace, runtimeStatus, sidebarCollapsed, moreSpacesOpen, setMoreSpacesOpen } = useDesktop();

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

  async function logout() {
    await api.destroySession().catch(() => {});
    window.location.assign('/login');
  }

  return (
    <>
      <aside
        className={`${styles.rail} ${sidebarCollapsed ? styles.collapsed : styles.expanded}`}
        aria-label="主导航"
      >
        <div className={styles.scrollArea}>
          <div className={styles.group}>
            {!sidebarCollapsed && <div className={styles.sectionTitle}>工作空间</div>}
            {CORE_SPACES.map((item) => (
              <NavItem key={item.to} item={item} collapsed={sidebarCollapsed} />
            ))}
          </div>

          <div className={`${styles.sep} ${styles.desktopOnly}`} aria-hidden="true" />

          {/* 展开态：默认折叠的扩展工作台，保持主导航安静收敛，不删减任何既有能力 */}
          {!sidebarCollapsed ? (
            <div className={`${styles.group} ${styles.desktopOnly}`}>
              <button
                type="button"
                className={styles.sectionToggle}
                onClick={() => setMoreSpacesOpen(!moreSpacesOpen)}
                aria-expanded={moreSpacesOpen}
              >
                <span className={styles.sectionToggleLabel}>
                  <span>更多空间</span>
                  {inWorkspaces && !moreSpacesOpen && (
                    <span className={styles.activeDot} aria-label="当前位于扩展空间内" />
                  )}
                </span>
                <span className={`${styles.chevron} ${moreSpacesOpen ? styles.chevronOpen : ''}`}>
                  <Icon name="chevron" size={13} />
                </span>
              </button>
              {moreSpacesOpen &&
                WORKSPACES.map((item) => (
                  <NavItem key={item.to} item={item} collapsed={false} />
                ))}
            </div>
          ) : (
            <div className={`${styles.group} ${styles.desktopOnly}`}>
              <button
                type="button"
                className={[styles.link, moreOpen || inWorkspaces ? styles.active : '']
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => setMoreOpen((v) => !v)}
                aria-label="更多空间"
                aria-expanded={moreOpen}
                aria-haspopup="menu"
              >
                <span className={styles.iconBox}>
                  <Icon name="dots" />
                </span>
                <span className={styles.tip}>更多空间</span>
              </button>
            </div>
          )}
        </div>

        {/* 底部固定区：核心第 6 项「设置」+ 仅异常/降级时高亮的工作空间安全直达 */}
        <div className={styles.bottomArea}>
          {vaultAlert && (
            <NavItem
              item={{ to: '/workspace', label: vaultAlertLabel, icon: 'alert' }}
              collapsed={sidebarCollapsed}
              className={`${styles.desktopOnly} ${styles.alertLink}`}
              testId="rail-vault-alert"
            />
          )}

          <NavItem
            item={{ to: '/settings', label: '设置', icon: 'gear' }}
            collapsed={sidebarCollapsed}
            className={styles.desktopOnly}
          />

          {!isDesktop && (
            <button
              type="button"
              className={`${styles.link} ${styles.desktopOnly}`}
              onClick={() => void logout()}
              aria-label="退出登录"
              title={sidebarCollapsed ? '退出登录' : undefined}
            >
              <span className={styles.iconBox}>
                <Icon name="out" />
              </span>
              <span className={styles.navLabel}>退出登录</span>
              {sidebarCollapsed && <span className={styles.tip}>退出登录</span>}
            </button>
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

      {moreOpen && (
        <>
          <button
            type="button"
            className={styles.scrim}
            aria-label="关闭更多菜单"
            onClick={() => setMoreOpen(false)}
          />
          <div className={styles.panel} role="menu" aria-label="更多工作空间" data-testid="rail-more-panel">
            <div className={styles.panelLabel}>更多空间</div>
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
              {theme === 'dark' ? '切换到纸墨浅色' : '切换到静夜深色'}
            </button>
            {!isDesktop && (
              <button type="button" role="menuitem" className={styles.panelItem} onClick={() => void logout()}>
                <Icon name="out" size={15} />
                退出登录
              </button>
            )}
          </div>
        </>
      )}
    </>
  );
}