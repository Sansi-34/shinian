/**
 * src/client/v2/diary/GrowthTimelineView.tsx
 * 模块 3：成长时间线
 *  - 支持按日期范围、主题、五大维度（学习/实践/生活/兴趣/自由思考）与事件类型筛选
 *  - 去卡片堆叠，采用编年日期层级 + 极细垂直时间轴 + 清晰阅读留白
 *  - 全部事件源自后端真实记录，严禁使用随机数据填充
 */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { timeInTimezone } from '../../scheduleTime';
import type { Topic } from '../../types';
import { withReturnTo } from '../ui/ReturnBar';
import type { GrowthDimension, GrowthEntityKind, GrowthTimelineEvent } from './contracts';
import {
  DIMENSION_LABEL,
  ENTITY_KIND_LABEL,
  formatDateHeading,
  OUTCOME_TEXT,
  shiftDateKey,
} from './diaryProjection';
import styles from '../GrowthDiaryV2Page.module.css';

type TimelineRangePreset = 'all' | '7d' | '30d' | '90d' | 'custom';

const DIMENSIONS: Array<{ key: 'all' | GrowthDimension; label: string }> = [
  { key: 'all', label: '全部维度' },
  { key: 'learning', label: '学习' },
  { key: 'practice', label: '实践' },
  { key: 'life', label: '生活' },
  { key: 'interest', label: '兴趣' },
  { key: 'thinking', label: '自由思考' },
];

const ENTITY_KINDS: Array<{ key: 'all' | GrowthEntityKind; label: string }> = [
  { key: 'all', label: '全部记录类型' },
  { key: 'capture', label: '念头' },
  { key: 'attempt', label: '实践与结果' },
  { key: 'experience', label: '经验沉淀' },
  { key: 'resource', label: '学习资料' },
  { key: 'memory', label: '个人记忆' },
  { key: 'plan', label: '规划决策' },
  { key: 'schedule', label: '时间安排' },
  { key: 'review', label: '阶段回顾' },
  { key: 'diary_reflection', label: '日记反思' },
];

interface GrowthTimelineViewProps {
  events: GrowthTimelineEvent[];
  topics: Topic[];
  timezone: string;
  todayKey: string;
  onOpenDate: (dateKey: string) => void;
  onInspectEvent: (event: GrowthTimelineEvent) => void;
}

export default function GrowthTimelineView({
  events,
  topics,
  timezone,
  todayKey,
  onOpenDate,
  onInspectEvent,
}: GrowthTimelineViewProps) {
  const [dimension, setDimension] = useState<'all' | GrowthDimension>('all');
  const [entityKind, setEntityKind] = useState<'all' | GrowthEntityKind>('all');
  const [topicId, setTopicId] = useState<string>('');
  const [rangePreset, setRangePreset] = useState<TimelineRangePreset>('all');
  const [fromDate, setFromDate] = useState<string>('');
  const [toDate, setToDate] = useState<string>('');
  const [keyword, setKeyword] = useState<string>('');
  const [visibleLimit, setVisibleLimit] = useState<number>(80);

  const topicNameById = useMemo(
    () => new Map(topics.map((t) => [t.id, t.name])),
    [topics]
  );

  // 各维度真实数量（便于静谧呈现分布，不做考核）
  const dimensionCounts = useMemo(() => {
    const counts: Record<GrowthDimension, number> = {
      learning: 0,
      practice: 0,
      life: 0,
      interest: 0,
      thinking: 0,
    };
    for (const e of events) counts[e.dimension] += 1;
    return counts;
  }, [events]);

  const filtered = useMemo(() => {
    let minKey: string | null = null;
    let maxKey: string | null = null;
    if (rangePreset === '7d') minKey = shiftDateKey(todayKey, -6);
    else if (rangePreset === '30d') minKey = shiftDateKey(todayKey, -29);
    else if (rangePreset === '90d') minKey = shiftDateKey(todayKey, -89);
    else if (rangePreset === 'custom') {
      minKey = fromDate || null;
      maxKey = toDate || null;
    }

    const q = keyword.trim().toLowerCase();

    return events.filter((e) => {
      if (dimension !== 'all' && e.dimension !== dimension) return false;
      if (entityKind !== 'all' && e.entityKind !== entityKind) return false;
      if (topicId && !e.topicIds.includes(topicId)) return false;
      if (minKey && e.dateKey < minKey) return false;
      if (maxKey && e.dateKey > maxKey) return false;
      if (q) {
        const hay = `${e.title}\n${e.factContent}\n${e.detail ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [dimension, entityKind, events, fromDate, keyword, rangePreset, toDate, todayKey, topicId]);

  const groupedByDay = useMemo(() => {
    const slice = filtered.slice(0, visibleLimit);
    const groups: Array<{ dateKey: string; items: GrowthTimelineEvent[] }> = [];
    for (const evt of slice) {
      const last = groups[groups.length - 1];
      if (last && last.dateKey === evt.dateKey) {
        last.items.push(evt);
      } else {
        groups.push({ dateKey: evt.dateKey, items: [evt] });
      }
    }
    return groups;
  }, [filtered, visibleLimit]);

  const hasFilter =
    dimension !== 'all' ||
    entityKind !== 'all' ||
    Boolean(topicId) ||
    rangePreset !== 'all' ||
    Boolean(keyword.trim());

  function resetFilters() {
    setDimension('all');
    setEntityKind('all');
    setTopicId('');
    setRangePreset('all');
    setFromDate('');
    setToDate('');
    setKeyword('');
    setVisibleLimit(80);
  }

  return (
    <div className={styles.paperStage}>
      <header className={styles.sectionHeaderBlock}>
        <p className={styles.dateEyebrowText}>成长时间线</p>
        <h1 className={styles.serifHeading}>真实经历的时间流</h1>
        <p className={styles.pageLead}>
          从已保存的念头、学习资料、实践结果、记忆与反思实时投影，同时容纳学习、实践、生活、兴趣与自由思考。
        </p>
      </header>

      {/* 极简一行维度切换 */}
      <div className={styles.dimensionBar} role="tablist" aria-label="成长维度筛选">
        {DIMENSIONS.map((d) => {
          const cnt = d.key === 'all' ? events.length : dimensionCounts[d.key];
          return (
            <button
              key={d.key}
              type="button"
              role="tab"
              aria-selected={dimension === d.key}
              className={`${styles.dimTab} ${dimension === d.key ? styles.dimTabActive : ''}`}
              onClick={() => setDimension(d.key)}
            >
              <span>{d.label}</span>
              <span className={styles.dimTabCount}>{cnt}</span>
            </button>
          );
        })}
      </div>

      {/* 轻量二级筛选行：时间 / 主题 / 类型 / 关键词 */}
      <div className={styles.filterStrip}>
        <select
          className={styles.stripSelect}
          value={rangePreset}
          aria-label="按时间范围筛选"
          onChange={(e) => setRangePreset(e.target.value as TimelineRangePreset)}
        >
          <option value="all">全部时间</option>
          <option value="7d">近 7 天</option>
          <option value="30d">近 30 天</option>
          <option value="90d">近 90 天</option>
          <option value="custom">自定义日期…</option>
        </select>

        <select
          className={styles.stripSelect}
          value={topicId}
          aria-label="按主题筛选"
          onChange={(e) => setTopicId(e.target.value)}
        >
          <option value="">全部主题</option>
          {topics.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
              {t.archivedAt ? '（已归档）' : ''}
            </option>
          ))}
        </select>

        <select
          className={styles.stripSelect}
          value={entityKind}
          aria-label="按事件类型筛选"
          onChange={(e) => setEntityKind(e.target.value as 'all' | GrowthEntityKind)}
        >
          {ENTITY_KINDS.map((k) => (
            <option key={k.key} value={k.key}>
              {k.label}
            </option>
          ))}
        </select>

        <input
          type="search"
          className={styles.stripSearch}
          value={keyword}
          onChange={(e) => setKeyword(e.target.value)}
          placeholder="筛选关键词…"
          aria-label="筛选时间线关键词"
        />

        {hasFilter && (
          <button type="button" className={styles.textAction} onClick={resetFilters}>
            重置
          </button>
        )}
      </div>

      {rangePreset === 'custom' && (
        <div className={styles.customDateBar}>
          <label>
            <span>从</span>
            <input
              type="date"
              className={styles.datePicker}
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
            />
          </label>
          <label>
            <span>至</span>
            <input
              type="date"
              className={styles.datePicker}
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
            />
          </label>
        </div>
      )}

      {/* 编年竖线时间流 */}
      {events.length === 0 ? (
        <div className={styles.realEmptyState}>
          <h2>时间线还是安静的留白</h2>
          <p>
            这里只呈现你真实写下的念头、学习资料、实践结果、经验与日记反思，不会用示例事件填满页面。
          </p>
          <Link to="/" className={styles.emptyActionLink}>
            去「今天」记录第一条思绪 →
          </Link>
        </div>
      ) : groupedByDay.length === 0 ? (
        <div className={styles.realEmptyState}>
          <h2>当前筛选条件下没有匹配记录</h2>
          <p>可以放宽时间区间、切换主题或重置维度筛选。</p>
          <button type="button" className={styles.quietBtn} onClick={resetFilters}>
            显示全部真实记录
          </button>
        </div>
      ) : (
        <div className={styles.chronicleList}>
          {groupedByDay.map((group) => {
            const h = formatDateHeading(group.dateKey, todayKey);
            return (
              <section key={group.dateKey} className={styles.dayGroup}>
                <div className={styles.dayGroupHead}>
                  <div className={styles.dayGroupTitle}>
                    <span className={styles.dayDateSerif}>{h.main}</span>
                    <span className={styles.dayWeekday}>{h.weekday}</span>
                    {h.relative && <span className={styles.eyebrowTag}>{h.relative}</span>}
                  </div>
                  <button
                    type="button"
                    className={styles.textAction}
                    onClick={() => onOpenDate(group.dateKey)}
                  >
                    打开当日日记 →
                  </button>
                </div>

                <ol className={styles.verticalAxis}>
                  {group.items.map((evt) => (
                    <li key={evt.eventId} className={styles.axisItem}>
                      <span
                        className={styles.axisDot}
                        data-epistemic={evt.epistemicKind}
                        aria-hidden="true"
                      />
                      <div className={styles.axisContent}>
                        <div className={styles.axisMetaRow}>
                          <time className={styles.factTime}>
                            {timeInTimezone(evt.occurredAt, timezone)}
                          </time>
                          <span className={styles.kindTag}>{ENTITY_KIND_LABEL[evt.entityKind]}</span>
                          <span className={styles.dimTag}>{DIMENSION_LABEL[evt.dimension]}</span>
                          {evt.epistemicKind === 'user_feeling' && (
                            <span className={styles.epBadgeFeeling}>个人反思</span>
                          )}
                          {evt.epistemicKind === 'ai_inference' && (
                            <span className={styles.epBadgeAi}>AI 派生</span>
                          )}
                          {evt.outcome && OUTCOME_TEXT[evt.outcome] && (
                            <span className={styles.outcomeTag} data-outcome={evt.outcome}>
                              {OUTCOME_TEXT[evt.outcome]}
                            </span>
                          )}
                          {evt.topicIds.slice(0, 2).map((tid) => (
                            <Link
                              key={tid}
                              to={withReturnTo(`/topics/${tid}`, '/diary?view=timeline')}
                              className={styles.topicTagLink}
                            >
                              # {topicNameById.get(tid) ?? '主题'}
                            </Link>
                          ))}
                        </div>

                        <p
                          className={
                            evt.contentInvalidated ? styles.invalidatedLine : styles.axisMainText
                          }
                        >
                          {evt.factContent}
                        </p>
                        {evt.detail && <p className={styles.factDetail}>{evt.detail}</p>}

                        <div className={styles.axisFooter}>
                          {evt.href && (
                            <Link
                              to={withReturnTo(evt.href, '/diary?view=timeline')}
                              className={styles.sourceAnchor}
                            >
                              打开原记录
                            </Link>
                          )}
                          <button
                            type="button"
                            className={styles.mutedAction}
                            onClick={() => onInspectEvent(evt)}
                          >
                            核验来源
                          </button>
                        </div>
                      </div>
                    </li>
                  ))}
                </ol>
              </section>
            );
          })}

          {filtered.length > visibleLimit && (
            <div className={styles.loadMoreRow}>
              <button
                type="button"
                className={styles.quietBtn}
                onClick={() => setVisibleLimit((n) => n + 80)}
              >
                继续加载更早记录（余 {filtered.length - visibleLimit} 条）
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
