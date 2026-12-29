/**
 * src/client/v2/desktop/CommandPalette.tsx
 * 全局命令面板（⌘/Ctrl+K）与分组快捷键速查表（?）：
 *  - 实时调用本地真实 api.search(q)、api.listTopics()、api.listResources()、api.listMemories()，
 *    纯本地检索，不调用任何 AI 模型，不掺杂模拟数据；
 *  - 跨页面本地命中自动附加 returnTo，支持一键返回刚才阅读的位置；
 *  - 严格跳过中文/日文 IME 组字态（isComposing || keyCode === 229），支持方向键自动滚动与关闭后焦点返还。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import api from '../../api';
import type {
  SearchAttemptHit,
  SearchCaptureHit,
  SearchConversationHit,
  SearchDiaryHit,
  SearchExperienceHit,
  SearchMemoryHit,
  SearchResourceHit,
  SearchTopicHit,
  SearchUnifiedHit,
  Topic,
} from '../../types';
import { useMotionPref } from '../preferences';
import { useV2Theme } from '../theme';
import { withReturnTo } from '../ui/ReturnBar';
import { useDesktop } from './DesktopContext';
import styles from './CommandPalette.module.css';

interface LocalSearchHits {
  captures: SearchCaptureHit[];
  attempts: SearchAttemptHit[];
  experiences: SearchExperienceHit[];
  diaries: SearchDiaryHit[];
  topics: SearchTopicHit[];
  resources: SearchResourceHit[];
  memories: SearchMemoryHit[];
  conversations: SearchConversationHit[];
  unified: SearchUnifiedHit[];
  elapsedMs?: number;
}

interface PaletteItem {
  id: string;
  group: '本地命中' | '核心空间' | '知识与工具' | '最近主题' | '桌面操作';
  label: string;
  hint: string;
  badge?: string;
  shortcut?: string;
  run: () => void;
}

export default function CommandPalette() {
  const navigate = useNavigate();
  const location = useLocation();
  const [theme, setTheme] = useV2Theme();
  const [motionPref, setMotionPref] = useMotionPref();
  const {
    workspace,
    isMac,
    modKey,
    commandOpen,
    setCommandOpen,
    shortcutsOpen,
    setShortcutsOpen,
    toggleSidebar,
    toggleRightPanel,
    focusMode,
    toggleFocusMode,
    canGoBack,
    canGoForward,
    goBack,
    goForward,
    triggerOfflineBackup,
    workspaceTransitionBusy,
  } = useDesktop();

  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [searchResult, setSearchResult] = useState<LocalSearchHits | null>(null);
  const [searching, setSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const currentLoc = `${location.pathname}${location.search}`;

  // 打开前记录触发元素，关闭时归还焦点
  useEffect(() => {
    if (commandOpen || shortcutsOpen) {
      if (!openerRef.current && document.activeElement instanceof HTMLElement) {
        openerRef.current = document.activeElement;
      }
    } else if (openerRef.current) {
      const target = openerRef.current;
      openerRef.current = null;
      if (target.isConnected) target.focus();
    }
  }, [commandOpen, shortcutsOpen]);

  useEffect(() => {
    if (!commandOpen) return;
    setQuery('');
    setActiveIdx(0);
    setSearchResult(null);
    window.setTimeout(() => inputRef.current?.focus(), 0);
    let alive = true;
    void api
      .listTopics({ limit: 12, archived: 'exclude' })
      .then((res) => {
        if (alive) setTopics((res.topics ?? []).slice(0, 8));
      })
      .catch(() => {
        if (alive) setTopics([]);
      });
    return () => {
      alive = false;
    };
  }, [commandOpen]);

  useEffect(() => {
    if (!commandOpen) return;
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchResult(null);
      setSearching(false);
      return;
    }
    let alive = true;
    setSearching(true);
    const timer = window.setTimeout(() => {
      void api
        .search(trimmed, { limit: 12 })
        .then((res) => {
          if (alive) {
            setSearchResult({
              captures: res.captures ?? [],
              attempts: res.attempts ?? [],
              experiences: res.experiences ?? [],
              diaries: res.diaries ?? [],
              topics: res.topics ?? [],
              resources: res.resources ?? [],
              memories: res.memories ?? [],
              conversations: res.conversations ?? [],
              unified: res.unified ?? [],
              elapsedMs: res.elapsedMs,
            });
          }
        })
        .catch(() => {
          if (alive) setSearchResult(null);
        })
        .finally(() => {
          if (alive) setSearching(false);
        });
    }, 150);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [commandOpen, query]);

  const items = useMemo<PaletteItem[]>(() => {
    const q = query.trim().toLowerCase();
    const go = (to: string, attachReturn = false) => {
      setCommandOpen(false);
      navigate(attachReturn ? withReturnTo(to, currentLoc) : to);
    };

    const hits: PaletteItem[] = [];
    if (q && searchResult) {
      if (searchResult.unified.length > 0) {
        for (const u of searchResult.unified.slice(0, 10)) {
          hits.push({
            id: `hit-u-${u.docKey}`,
            group: '本地命中',
            label: u.title.slice(0, 46),
            hint: u.snippet && u.snippet !== u.title ? u.snippet.slice(0, 56) : u.badge,
            badge: u.badge,
            run: () => go(u.href, true),
          });
        }
      } else {
        for (const c of searchResult.captures.slice(0, 4)) {
          const line = c.rawText.split(/\r?\n/)[0]?.slice(0, 44) || '未命名念头';
          hits.push({
            id: `hit-c-${c.id}`,
            group: '本地命中',
            label: line,
            hint: c.snippet || '念头记录',
            badge: '念头',
            run: () => go(`/capture/${c.id}`, true),
          });
        }
        for (const e of searchResult.experiences.slice(0, 3)) {
          hits.push({
            id: `hit-e-${e.id}`,
            group: '本地命中',
            label: (e.title || '经验笔记').slice(0, 44),
            hint: e.snippet || '已沉淀经验',
            badge: '经验',
            run: () => go(`/experience/${e.id}`, true),
          });
        }
        for (const a of searchResult.attempts.slice(0, 3)) {
          hits.push({
            id: `hit-a-${a.id}`,
            group: '本地命中',
            label: a.step.slice(0, 44),
            hint: a.resultText ? a.resultText.slice(0, 48) : '行动',
            badge: '行动',
            run: () => go(`/attempt/${a.id}`, true),
          });
        }
      }
      if (query.trim()) {
        hits.push({
          id: 'hit-full-search',
          group: '本地命中',
          label: `在全文检索中查看「${query.trim().slice(0, 24)}」`,
          hint:
            typeof searchResult.elapsedMs === 'number'
              ? `SQLite FTS5 · ${searchResult.elapsedMs} ms · 查看全部匹配`
              : '前往念头与检索页查看全部匹配',
          shortcut: `${modKey}⇧F`,
          run: () => go(`/search?q=${encodeURIComponent(query.trim())}`),
        });
      }
    }

    const coreNav: PaletteItem[] = [
      { id: 'nav-today', group: '核心空间', label: '今天', hint: '自由记录念头与 AI 成长伙伴', shortcut: `${modKey}1`, run: () => go('/') },
      { id: 'nav-thoughts', group: '核心空间', label: '念头', hint: '记录工作台与本地全文检索', shortcut: `${modKey}2`, run: () => go(q ? `/search?q=${encodeURIComponent(query.trim())}` : '/search') },
      { id: 'nav-schedule', group: '核心空间', label: '日程', hint: '时间安排与空闲参考', shortcut: `${modKey}3`, run: () => go('/schedule') },
      { id: 'nav-diary', group: '核心空间', label: '成长', hint: '每日经历与反思、时间线、认知演变与阶段回顾', shortcut: `${modKey}4`, run: () => go('/diary') },
      { id: 'nav-settings', group: '核心空间', label: '设置', hint: '工作空间、外观、模型、记忆与隐私边界', shortcut: `${modKey},`, run: () => go('/settings') },
    ];

    const extraNav: PaletteItem[] = [
      { id: 'nav-topics', group: '知识与工具', label: '主题', hint: '围绕长期问题的学习与行动空间', run: () => go('/topics') },
      { id: 'nav-graph', group: '知识与工具', label: '知识大脑', hint: '神经元式真实知识关联图谱', shortcut: `${modKey}5`, run: () => go('/graph') },
      { id: 'nav-experiences', group: '知识与工具', label: '经验库', hint: '用户确认的理解与边界条件', run: () => go('/experiences') },
      { id: 'nav-resources', group: '知识与工具', label: '个人资料', hint: 'PDF、网页与文本原文资料', run: () => go('/resources') },
      { id: 'nav-plans', group: '知识与工具', label: '规划', hint: '可选计划草案与版本演化', run: () => go('/plans') },
      { id: 'nav-activity', group: '知识与工具', label: '动态曲线', hint: '全库记录与行动时间轨迹', run: () => go('/activity') },
      { id: 'nav-memories', group: '知识与工具', label: '个人记忆', hint: '候选确认、停用与授权边界', run: () => go('/memories') },
      { id: 'nav-research', group: '知识与工具', label: '深度研究', hint: '开源与外部资料受控探索', run: () => go('/research') },
      { id: 'nav-ask', group: '知识与工具', label: '问我的记录', hint: '基于勾选依据的问答记录', run: () => go('/ask') },
      { id: 'nav-review', group: '知识与工具', label: '阶段回顾（经典）', hint: '按时间区间汇总真实记录与日历热力图', run: () => go('/review') },
      { id: 'nav-workspace', group: '知识与工具', label: '工作空间管理 (Vault)', hint: '查看、创建、打开或切换本地目录', run: () => go('/workspace') },
    ];

    const topicItems: PaletteItem[] = topics.map((t) => ({
      id: `topic-${t.id}`,
      group: '最近主题',
      label: t.name,
      hint: t.exploringQuestion || `${t.memberCount} 条记录`,
      badge: '主题',
      run: () => go(`/topics/${t.id}`, true),
    }));

    const backShortcut = isMac ? '⌘[' : 'Alt+←';
    const forwardShortcut = isMac ? '⌘]' : 'Alt+→';

    const actions: PaletteItem[] = [
      {
        id: 'act-new-capture',
        group: '桌面操作',
        label: '快速记一条念头（纯本地免模型）',
        hint: '直接进入今天并聚焦直记念头框',
        shortcut: `${modKey}N`,
        run: () => go('/?mode=capture&focus=1'),
      },
      {
        id: 'act-full-search',
        group: '桌面操作',
        label: '打开全局全文检索',
        hint: '聚焦本地记录搜索框',
        shortcut: `${modKey}⇧F`,
        run: () => go('/search?focus=1'),
      },
      ...(canGoBack
        ? [
            {
              id: 'act-back',
              group: '桌面操作' as const,
              label: '返回上一页',
              hint: '沿本次会话浏览历史后退',
              shortcut: backShortcut,
              run: () => {
                setCommandOpen(false);
                goBack();
              },
            },
          ]
        : []),
      ...(canGoForward
        ? [
            {
              id: 'act-forward',
              group: '桌面操作' as const,
              label: '前进到下一页',
              hint: '沿本次会话浏览历史前进',
              shortcut: forwardShortcut,
              run: () => {
                setCommandOpen(false);
                goForward();
              },
            },
          ]
        : []),
      {
        id: 'act-focus-mode',
        group: '桌面操作',
        label: focusMode ? '退出专注阅读模式' : '进入专注阅读模式（隐藏左右栏）',
        hint: '一键收起左右侧边栏，减少视觉干扰',
        shortcut: `${modKey}⇧\\`,
        run: () => {
          toggleFocusMode();
          setCommandOpen(false);
        },
      },
      {
        id: 'act-theme',
        group: '桌面操作',
        label: theme === 'dark' ? '切换到纸墨浅色主题' : '切换到静夜深色主题',
        hint: '即时切换全局视觉主题',
        shortcut: `${modKey}⇧T`,
        run: () => {
          setTheme(theme === 'dark' ? 'paper' : 'dark');
          setCommandOpen(false);
        },
      },
      {
        id: 'act-motion',
        group: '桌面操作',
        label: motionPref === 'reduce' ? '恢复跟随系统动态效果' : '开启减少动态效果',
        hint: '减少界面过渡与动画，提升长时间阅读舒适度',
        run: () => {
          setMotionPref(motionPref === 'reduce' ? 'system' : 'reduce');
          setCommandOpen(false);
        },
      },
      {
        id: 'act-sidebar',
        group: '桌面操作',
        label: '折叠 / 展开左侧导航栏',
        hint: '在完整导航与窄图标栏间切换',
        shortcut: `${modKey}B`,
        run: () => {
          toggleSidebar();
          setCommandOpen(false);
        },
      },
      {
        id: 'act-right',
        group: '桌面操作',
        label: '展开 / 收起右侧上下文面板',
        hint: '按需查看关联脉络与来源披露',
        shortcut: `${modKey}\\`,
        run: () => {
          toggleRightPanel();
          setCommandOpen(false);
        },
      },
      {
        id: 'act-shortcuts',
        group: '桌面操作',
        label: '查看快捷键速查表',
        hint: '浏览全部桌面键盘快捷键',
        shortcut: '?',
        run: () => {
          setCommandOpen(false);
          setShortcutsOpen(true);
        },
      },
    ];

    if (workspace.mode === 'desktop') {
      if (workspace.hotSwitchDisabled) {
        actions.push({
          id: 'act-vault-switch-guide',
          group: '桌面操作',
          label: '更换或新建工作空间（安全退出后重启引导）',
          hint: 'V0.1 单进程仅对应一个活动 Vault，请先安全关闭拾念再重启选择',
          run: () => {
            setCommandOpen(false);
            navigate('/workspace');
          },
        });
      } else {
        actions.push(
          {
            id: 'act-vault-open',
            group: '桌面操作',
            label: '打开已有本地工作空间…',
            hint: '通过系统目录选择框打开 Vault',
            run: () => {
              setCommandOpen(false);
              if (!workspaceTransitionBusy) workspace.openExistingVault();
            },
          },
          {
            id: 'act-vault-create',
            group: '桌面操作',
            label: '创建本地工作空间…',
            hint: '在自选目录初始化新 Vault',
            run: () => {
              setCommandOpen(false);
              if (!workspaceTransitionBusy) workspace.createNewVault();
            },
          }
        );
      }
      actions.push({
        id: 'act-backup',
        group: '桌面操作',
        label: '执行停机完整备份',
        hint: '经主进程校验并触发 P0-02 停机灾备',
        run: () => {
          setCommandOpen(false);
          void triggerOfflineBackup();
        },
      });
    }

    const match = (item: PaletteItem) =>
      !q || `${item.label} ${item.hint} ${item.badge ?? ''}`.toLowerCase().includes(q);

    return [
      ...hits,
      ...coreNav.filter(match),
      ...topicItems.filter(match),
      ...actions.filter(match),
      ...extraNav.filter(match),
    ];
  }, [
    canGoBack,
    canGoForward,
    currentLoc,
    focusMode,
    goBack,
    goForward,
    isMac,
    modKey,
    motionPref,
    navigate,
    query,
    searchResult,
    setCommandOpen,
    setMotionPref,
    setShortcutsOpen,
    setTheme,
    theme,
    toggleFocusMode,
    toggleRightPanel,
    toggleSidebar,
    topics,
    triggerOfflineBackup,
    workspace,
    workspaceTransitionBusy,
  ]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query, items.length]);

  // 键盘上下移动时，保持选中条目自动滚入可视区域
  useEffect(() => {
    if (!commandOpen || !listRef.current) return;
    const activeEl = listRef.current.querySelector<HTMLElement>('[data-palette-active="true"]');
    activeEl?.scrollIntoView({ block: 'nearest' });
  }, [activeIdx, commandOpen]);

  const grouped = useMemo(() => {
    const order: PaletteItem['group'][] = ['本地命中', '核心空间', '最近主题', '桌面操作', '知识与工具'];
    return order
      .map((g) => ({ group: g, list: items.filter((i) => i.group === g) }))
      .filter((entry) => entry.list.length > 0);
  }, [items]);

  const flatIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    items.forEach((it, idx) => map.set(it.id, idx));
    return map;
  }, [items]);

  const shortcutGroups: Array<{ title: string; rows: Array<[string, string]> }> = [
    {
      title: '导航与历史',
      rows: [
        ['前往「今天」', `${modKey} + 1`],
        ['前往「念头」', `${modKey} + 2`],
        ['前往「日程」', `${modKey} + 3`],
        ['前往「成长」', `${modKey} + 4`],
        ['前往「知识大脑」', `${modKey} + 5`],
        ['打开「设置」', `${modKey} + ,`],
        ['返回上一页 / 前进下一页', isMac ? '⌘ [ / ⌘ ]' : 'Alt + ← / →'],
      ],
    },
    {
      title: '搜索与记录',
      rows: [
        ['打开 / 关闭命令面板', `${modKey} + K`],
        ['快速记一条念头（免模型）', `${modKey} + N`],
        ['全局全文检索', `${modKey} + Shift + F`],
        ['打开 / 关闭快捷键速查表', '?'],
        ['关闭当前弹层或取消聚焦', 'Esc'],
      ],
    },
    {
      title: '窗口布局与阅读',
      rows: [
        ['折叠 / 展开左侧导航栏', `${modKey} + B`],
        ['展开 / 收起右侧上下文面板', `${modKey} + \\`],
        ['切换专注阅读模式（双栏同隐）', `${modKey} + Shift + \\`],
        ['切换纸墨浅色 / 静夜深色', `${modKey} + Shift + T`],
      ],
    },
    {
      title: '知识大脑画布',
      rows: [
        ['放大 / 缩小画布', '+ / -'],
        ['适配全景视图', '0'],
        ['聚焦图谱节点搜索框', '/'],
        ['取消节点或连线选中', 'Esc'],
      ],
    },
  ];

  return (
    <>
      {commandOpen && (
        <div
          className={styles.backdrop}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setCommandOpen(false);
          }}
        >
          <div className={styles.dialog} role="dialog" aria-modal="true" aria-label="全局命令与搜索面板">
            <div className={styles.inputRow}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
                <circle cx="11" cy="11" r="7" />
                <path d="m20 20-3.5-3.5" />
              </svg>
              <input
                ref={inputRef}
                type="text"
                className={styles.input}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="全文搜索念头、行动、经验、日记、主题、资料、记忆、对话，或输入命令…"
                aria-label="搜索或输入命令"
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActiveIdx((i) => (items.length ? (i + 1) % items.length : 0));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActiveIdx((i) => (items.length ? (i - 1 + items.length) % items.length : 0));
                  } else if (e.key === 'Enter' && items[activeIdx]) {
                    e.preventDefault();
                    items[activeIdx].run();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setCommandOpen(false);
                  }
                }}
              />
              {searching && <span className={styles.searching}>检索中…</span>}
              <kbd className={styles.kbd}>ESC</kbd>
            </div>

            <div className={styles.body} ref={listRef}>
              {grouped.length === 0 ? (
                <div className={styles.empty}>
                  没有匹配的本地记录或命令。你可以前往「念头」页继续全文查找。
                </div>
              ) : (
                grouped.map((sec) => (
                  <div key={sec.group} className={styles.section}>
                    <div className={styles.sectionTitle}>{sec.group}</div>
                    {sec.list.map((it) => {
                      const idx = flatIndexMap.get(it.id) ?? 0;
                      const active = idx === activeIdx;
                      return (
                        <button
                          key={it.id}
                          type="button"
                          data-palette-active={active ? 'true' : undefined}
                          className={`${styles.item} ${active ? styles.itemActive : ''}`}
                          onMouseEnter={() => setActiveIdx(idx)}
                          onClick={it.run}
                        >
                          <div className={styles.itemMain}>
                            {it.badge && <span className={styles.badge}>{it.badge}</span>}
                            <span className={styles.itemLabel}>{it.label}</span>
                            <span className={styles.itemHint}>{it.hint}</span>
                          </div>
                          {it.shortcut && <kbd className={styles.kbd}>{it.shortcut}</kbd>}
                        </button>
                      );
                    })}
                  </div>
                ))
              )}
            </div>

            <div className={styles.footer}>
              <span>↑↓ 选择 · Enter 执行 · Esc 关闭</span>
              <span>纯本地检索 · 不调用模型</span>
            </div>
          </div>
        </div>
      )}

      {shortcutsOpen && (
        <div
          className={styles.backdrop}
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setShortcutsOpen(false);
          }}
        >
          <div className={styles.shortcutDialog} role="dialog" aria-modal="true" aria-label="快捷键速查表">
            <div className={styles.shortcutHead}>
              <h2>键盘快捷键</h2>
              <button
                type="button"
                className={styles.closeBtn}
                onClick={() => setShortcutsOpen(false)}
                aria-label="关闭快捷键速查"
              >
                ×
              </button>
            </div>
            <div className={styles.shortcutGroups}>
              {shortcutGroups.map((grp) => (
                <div key={grp.title} className={styles.shortcutGroup}>
                  <h3 className={styles.shortcutGroupTitle}>{grp.title}</h3>
                  <div className={styles.shortcutGrid}>
                    {grp.rows.map(([label, keys]) => (
                      <div key={label} className={styles.shortcutRow}>
                        <span>{label}</span>
                        <kbd className={styles.kbd}>{keys}</kbd>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
