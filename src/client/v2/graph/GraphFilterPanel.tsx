/**
 * 拾念 · 知识大脑左侧探索与多维筛选面板
 * 覆盖：节点搜索与定位、全局/局部切换、多层探索深度、主题筛选、时间范围筛选、
 * AI 建议/矛盾/失效图层控制、节点类型筛选、已归档与孤立点开关。
 */
import { useEffect, useRef } from 'react';
import type { GraphNodeType, GraphSearchHit, Topic } from '../../types';
import type { V2Theme } from '../theme';
import Segment from '../ui/Segment';
import MacSelect from '../ui/MacSelect';
import {
  CORE_GRAPH_TYPES,
  EXTENDED_GRAPH_TYPES,
  getBrainPalette,
  NODE_TYPE_LABEL,
} from './palette';
import type { BrainNode, TimeRangeFilter, TimeRangePreset } from './types';
import styles from '../GraphV2Page.module.css';

const MATCH_FIELD_LABEL: Record<string, string> = {
  'capture.rawText': '念头正文',
  'experience.title': '经验标题',
  'experience.understanding': '经验理解',
  'attempt.step': '行动步骤',
  'attempt.resultText': '行动结果',
  'research.question': '研究问题',
  'review.content': '回顾摘要',
  'schedule.note': '日程备注',
  'resource.title': '资料标题',
  'resource.excerpt': '资料内容',
};

const TIME_PRESETS: Array<{ value: TimeRangePreset; label: string }> = [
  { value: 'all', label: '全部' },
  { value: '7d', label: '7天' },
  { value: '30d', label: '30天' },
  { value: '90d', label: '90天' },
  { value: 'year', label: '今年' },
  { value: 'custom', label: '自定义' },
];

const nodeTypeLabel = (type: GraphNodeType): string => (type === 'attempt' ? '行动' : NODE_TYPE_LABEL[type]);

export interface GraphFilterPanelProps {
  theme: V2Theme;
  query: string;
  searching: boolean;
  hits: GraphSearchHit[] | null;
  onQueryChange: (q: string) => void;
  onRunSearch: () => void;
  onClearSearch: () => void;
  onPickSearchHit: (hit: GraphSearchHit) => void;

  focusNodeId: string;
  focusDepth: 1 | 2;
  selectedNode: BrainNode | null;
  exploreDepth: 1 | 2 | 3;
  onExploreDepthChange: (depth: 1 | 2 | 3) => void;
  onSwitchGlobal: () => void;
  onSwitchLocal: () => void;

  topicsList: Topic[];
  selectedTopicId: string;
  onSelectTopic: (topicId: string) => void;

  timeFilter: TimeRangeFilter;
  onTimeFilterChange: (next: TimeRangeFilter) => void;

  hiddenTypes: Set<GraphNodeType>;
  typeCounts: Record<GraphNodeType, number>;
  onToggleType: (type: GraphNodeType) => void;
  onSoloType: (type: GraphNodeType) => void;
  onResetTypes: () => void;

  includeArchived: boolean;
  onIncludeArchivedChange: (v: boolean) => void;
  hideOrphans: boolean;
  onHideOrphansChange: (v: boolean) => void;

  showPendingRelations: boolean;
  onShowPendingChange: (v: boolean) => void;
  pendingCount: number;

  onlyContradictions: boolean;
  onOnlyContradictionsChange: (v: boolean) => void;
  contradictionCount: number;

  showRejectedRelations: boolean;
  onShowRejectedChange: (v: boolean) => void;
  rejectedCount: number;

  hasActiveFilters: boolean;
  onResetAllFilters: () => void;
}

export default function GraphFilterPanel({
  theme,
  query,
  searching,
  hits,
  onQueryChange,
  onRunSearch,
  onClearSearch,
  onPickSearchHit,
  focusNodeId,
  focusDepth,
  selectedNode,
  exploreDepth,
  onExploreDepthChange,
  onSwitchGlobal,
  onSwitchLocal,
  topicsList,
  selectedTopicId,
  onSelectTopic,
  timeFilter,
  onTimeFilterChange,
  hiddenTypes,
  typeCounts,
  onToggleType,
  onSoloType,
  onResetTypes,
  includeArchived,
  onIncludeArchivedChange,
  hideOrphans,
  onHideOrphansChange,
  showPendingRelations,
  onShowPendingChange,
  pendingCount,
  onlyContradictions,
  onOnlyContradictionsChange,
  contradictionCount,
  showRejectedRelations,
  onShowRejectedChange,
  rejectedCount,
  hasActiveFilters,
  onResetAllFilters,
}: GraphFilterPanelProps) {
  const pal = getBrainPalette(theme);
  const searchInputRef = useRef<HTMLInputElement>(null);

  // 非输入态按 `/` 聚焦图谱搜索框（跳过中文输入法组字）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.metaKey || e.ctrlKey || e.altKey || e.key !== '/') return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      searchInputRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const visibleTypes: GraphNodeType[] = [
    ...CORE_GRAPH_TYPES,
    ...EXTENDED_GRAPH_TYPES.filter((t) => (typeCounts[t] ?? 0) > 0),
  ];

  const isLocalMode = Boolean(focusNodeId || selectedTopicId);

  return (
    <>
      {/* 1. 节点搜索与定位 */}
      <div className={styles.filterBlock}>
        <div className={styles.sectionHeader}>
          <h3 className={styles.sectionTitle}>搜索定位</h3>
          <span className={styles.shortcutHint}>/</span>
        </div>
        <div className={styles.searchRow}>
          <div className={styles.searchShell}>
            <svg
              className={styles.searchIcon}
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              ref={searchInputRef}
              className={styles.searchInput}
              value={query}
              onChange={(e) => onQueryChange(e.target.value)}
              onKeyDown={(e) => {
                const composing = e.nativeEvent.isComposing || e.keyCode === 229;
                if (e.key === 'Enter' && !composing) onRunSearch();
              }}
              placeholder="标题、正文或结果"
              aria-label="搜索知识大脑节点"
            />
            {(query || hits) && (
              <button
                type="button"
                className={styles.clearIconBtn}
                aria-label="清除搜索"
                title="清除搜索"
                onClick={onClearSearch}
              >
                ×
              </button>
            )}
          </div>
          <button
            type="button"
            className={styles.searchSubmit}
            onClick={onRunSearch}
            disabled={searching || !query.trim()}
          >
            {searching ? '…' : '定位'}
          </button>
        </div>
      </div>

      {/* 搜索命中结果 */}
      {hits && (
        <div className={styles.hitsBlock}>
          <div className={styles.hitsHead}>
            <h3 className={styles.sectionTitle}>命中 {hits.length} 条</h3>
            <button type="button" className={styles.resetLink} onClick={onClearSearch}>
              收起
            </button>
          </div>
          {hits.length === 0 && (
            <p className="v2-groupNote" style={{ padding: '4px 6px', margin: 0 }}>
              没有找到匹配的真实记录。
            </p>
          )}
          <div className={styles.hitList}>
            {hits.slice(0, 16).map((h) => (
              <button
                key={h.node.id}
                type="button"
                className={styles.hitItem}
                onClick={() => onPickSearchHit(h)}
              >
                <div className={styles.hitTop}>
                  <span
                    className={styles.typeDot}
                    style={{ backgroundColor: pal.types[h.node.type] }}
                    aria-hidden="true"
                  />
                  <span className={styles.hitTitle}>{h.node.label}</span>
                  <span className={styles.hitType}>{nodeTypeLabel(h.node.type)}</span>
                </div>
                {h.snippet && <p className={styles.hitSnippet}>{h.snippet}</p>}
                <div className={styles.hitMetaRow}>
                  <span>{MATCH_FIELD_LABEL[h.matchField] ?? h.matchField}</span>
                  {h.captureLabel && h.node.type !== 'capture' && (
                    <span>· 属于 {h.captureLabel.slice(0, 14)}</span>
                  )}
                  {h.archived && <span>· 已归档</span>}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 2. 全局 / 局部网络与主题筛选 */}
      <div className={styles.filterBlock}>
        <div className={styles.sectionHeader}>
          <h3 className={styles.sectionTitle}>网络范围与主题</h3>
          {isLocalMode && (
            <button type="button" className={styles.resetLink} onClick={onSwitchGlobal}>
              切回全局
            </button>
          )}
        </div>
        <div className={styles.stackSm}>
          <Segment
            ariaLabel="全局与局部知识网络切换"
            items={[
              { value: 'global', label: '全局网络' },
              {
                value: 'local',
                label: focusNodeId ? `局部 ${focusDepth}跳` : selectedTopicId ? '主题局部' : '局部探索',
              },
            ]}
            value={isLocalMode ? 'local' : 'global'}
            onChange={(v) => {
              if (v === 'global') onSwitchGlobal();
              else onSwitchLocal();
            }}
          />

          <MacSelect
            fullWidth
            value={selectedTopicId}
            ariaLabel="按主题筛选知识网络"
            testId="graph-topic-filter-select"
            onChange={(val) => onSelectTopic(val)}
            options={[
              { value: '', label: '全部主题（不过滤主题）' },
              ...topicsList.map((t) => ({
                value: t.id,
                label: `${t.name}${t.archivedAt ? '（已归档）' : ''}`,
              })),
            ]}
          />

          <div className={styles.inlineRow}>
            <span className={styles.inlineLabel}>高亮脉络层数</span>
            <div className={styles.hopBtnGroup} role="group" aria-label="多层关联高亮层数">
              {([1, 2, 3] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  className={`${styles.miniPillBtn} ${exploreDepth === d ? styles.miniPillBtnActive : ''}`}
                  aria-pressed={exploreDepth === d}
                  onClick={() => onExploreDepthChange(d)}
                  title={
                    selectedNode
                      ? `高亮「${selectedNode.label}」的 ${d} 跳关联脉络`
                      : `选中节点时自动高亮 ${d} 跳关联脉络`
                  }
                >
                  {d}跳
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* 3. 时间范围筛选 */}
      <div className={styles.filterBlock}>
        <div className={styles.sectionHeader}>
          <h3 className={styles.sectionTitle}>时间范围</h3>
          {timeFilter.preset !== 'all' && (
            <button
              type="button"
              className={styles.resetLink}
              onClick={() => onTimeFilterChange({ preset: 'all', fromDate: '', toDate: '' })}
            >
              不限时间
            </button>
          )}
        </div>
        <div className={styles.timePresetGrid} role="group" aria-label="时间范围预设">
          {TIME_PRESETS.map((p) => (
            <button
              key={p.value}
              type="button"
              className={`${styles.miniPillBtn} ${timeFilter.preset === p.value ? styles.miniPillBtnActive : ''}`}
              aria-pressed={timeFilter.preset === p.value}
              onClick={() =>
                onTimeFilterChange({
                  ...timeFilter,
                  preset: p.value,
                })
              }
            >
              {p.label}
            </button>
          ))}
        </div>
        {timeFilter.preset === 'custom' && (
          <div className={styles.dateRangeRow}>
            <label className={styles.dateFieldLabel}>
              <span>起</span>
              <input
                type="date"
                className={styles.dateInput}
                value={timeFilter.fromDate}
                onChange={(e) =>
                  onTimeFilterChange({ ...timeFilter, preset: 'custom', fromDate: e.target.value })
                }
              />
            </label>
            <label className={styles.dateFieldLabel}>
              <span>止</span>
              <input
                type="date"
                className={styles.dateInput}
                value={timeFilter.toDate}
                onChange={(e) =>
                  onTimeFilterChange({ ...timeFilter, preset: 'custom', toDate: e.target.value })
                }
              />
            </label>
          </div>
        )}
      </div>

      {/* 4. 关系图层与知识冲突 */}
      <div className={styles.filterBlock}>
        <div className={styles.sectionHeader}>
          <h3 className={styles.sectionTitle}>关系与状态</h3>
          {hasActiveFilters && (
            <button type="button" className={styles.resetLink} onClick={onResetAllFilters}>
              重置全部
            </button>
          )}
        </div>
        <div className={styles.filterList}>
          <label className={styles.filterRow} data-active={showPendingRelations}>
            <input
              type="checkbox"
              className={styles.srInput}
              checked={showPendingRelations}
              onChange={(e) => onShowPendingChange(e.target.checked)}
            />
            <span
              className={styles.lineSwatchDashed}
              style={{ borderColor: pal.edgePending }}
              aria-hidden="true"
            />
            <span className={styles.filterName}>AI 建议关联</span>
            <span
              className={`${styles.filterCount}${pendingCount === 0 ? ' ' + styles.filterCountZero : ' ' + styles.filterCountAccent}`}
            >
              {pendingCount}
            </span>
            <span className={styles.switchTrack} aria-hidden="true">
              <span className={styles.switchThumb} />
            </span>
          </label>

          <label className={styles.filterRow} data-active={onlyContradictions}>
            <input
              type="checkbox"
              className={styles.srInput}
              checked={onlyContradictions}
              onChange={(e) => onOnlyContradictionsChange(e.target.checked)}
            />
            <span
              className={styles.lineSwatchDashed}
              style={{ borderColor: pal.edgeContradict }}
              aria-hidden="true"
            />
            <span className={styles.filterName}>仅看矛盾知识</span>
            <span
              className={`${styles.filterCount}${contradictionCount === 0 ? ' ' + styles.filterCountZero : ' ' + styles.filterCountWarn}`}
            >
              {contradictionCount}
            </span>
            <span className={styles.switchTrack} aria-hidden="true">
              <span className={styles.switchThumb} />
            </span>
          </label>

          <label className={styles.filterRow} data-active={showRejectedRelations}>
            <input
              type="checkbox"
              className={styles.srInput}
              checked={showRejectedRelations}
              onChange={(e) => onShowRejectedChange(e.target.checked)}
            />
            <span
              className={styles.lineSwatchDotted}
              style={{ borderColor: pal.inkMuted }}
              aria-hidden="true"
            />
            <span className={styles.filterName}>已拒绝 / 失效关系</span>
            <span
              className={`${styles.filterCount}${rejectedCount === 0 ? ' ' + styles.filterCountZero : ''}`}
            >
              {rejectedCount}
            </span>
            <span className={styles.switchTrack} aria-hidden="true">
              <span className={styles.switchThumb} />
            </span>
          </label>

          <div className={styles.divider} aria-hidden="true" />

          <label className={styles.filterRow} data-active={hideOrphans}>
            <input
              type="checkbox"
              className={styles.srInput}
              checked={hideOrphans}
              onChange={(e) => onHideOrphansChange(e.target.checked)}
            />
            <span className={styles.filterName}>隐藏孤立节点</span>
            <span className={styles.switchTrack} aria-hidden="true">
              <span className={styles.switchThumb} />
            </span>
          </label>

          <label className={styles.filterRow} data-active={includeArchived}>
            <input
              type="checkbox"
              className={styles.srInput}
              checked={includeArchived}
              onChange={(e) => onIncludeArchivedChange(e.target.checked)}
            />
            <span className={styles.filterName}>包含已归档</span>
            <span className={styles.switchTrack} aria-hidden="true">
              <span className={styles.switchThumb} />
            </span>
          </label>
        </div>
      </div>

      {/* 5. 节点类型筛选 */}
      <div className={styles.filterBlock}>
        <div className={styles.sectionHeader}>
          <h3 className={styles.sectionTitle}>节点类型</h3>
          {hiddenTypes.size > 0 && (
            <button type="button" className={styles.resetLink} onClick={onResetTypes}>
              全部显示
            </button>
          )}
        </div>
        <div className={styles.filterList}>
          {visibleTypes.map((t) => {
            const active = !hiddenTypes.has(t);
            const count = typeCounts[t] ?? 0;
            return (
              <div key={t} className={styles.typeRowWrap} data-active={active}>
                <label className={styles.filterRow} data-active={active}>
                  <input
                    type="checkbox"
                    className={styles.srInput}
                    checked={active}
                    onChange={() => onToggleType(t)}
                  />
                  <span
                    className={styles.typeDot}
                    style={{ backgroundColor: pal.types[t] }}
                    aria-hidden="true"
                  />
                  <span className={styles.filterName}>{nodeTypeLabel(t)}</span>
                  <span
                    className={`${styles.filterCount}${count === 0 ? ' ' + styles.filterCountZero : ''}`}
                  >
                    {count}
                  </span>
                  <span className={styles.switchTrack} aria-hidden="true">
                    <span className={styles.switchThumb} />
                  </span>
                </label>
                {count > 0 && (
                  <button
                    type="button"
                    className={styles.soloBtn}
                    onClick={() => onSoloType(t)}
                    title={`仅显示「${nodeTypeLabel(t)}」节点`}
                  >
                    仅看
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
