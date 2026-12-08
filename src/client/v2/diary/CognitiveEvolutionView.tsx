/**
 * src/client/v2/diary/CognitiveEvolutionView.tsx
 * 模块 4：认知演变
 *  - 展示用户「曾经的理解」「当前理解」「修正依据」与「相关实践」
 *  - 100% 来自后端真实记忆取代链、经验历史采纳快照对照与知识矛盾关系
 *  - 历史资料不足时展示真实静谧的空状态，绝不伪造任何演进案例或打分
 */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import type { Topic } from '../../types';
import { dayLabel } from '../format';
import { withReturnTo } from '../ui/ReturnBar';
import type { CognitiveEvolutionItem, EvolutionSourceKind } from './contracts';
import { OUTCOME_TEXT } from './diaryProjection';
import styles from '../GrowthDiaryV2Page.module.css';

const KIND_LABEL: Record<EvolutionSourceKind, string> = {
  memory_supersede: '记忆理解更新',
  experience_revision: '经验修订演进',
  contradiction_relation: '观点矛盾对照',
  plan_revision: '规划方向演进',
};

interface CognitiveEvolutionViewProps {
  items: CognitiveEvolutionItem[];
  topics: Topic[];
  timezone: string;
  todayKey: string;
  onInspectEvolution: (item: CognitiveEvolutionItem) => void;
}

export default function CognitiveEvolutionView({
  items,
  topics,
  timezone,
  todayKey,
  onInspectEvolution,
}: CognitiveEvolutionViewProps) {
  const [kindFilter, setKindFilter] = useState<'all' | EvolutionSourceKind>('all');
  const [topicId, setTopicId] = useState<string>('');

  const topicNameById = useMemo(
    () => new Map(topics.map((t) => [t.id, t.name])),
    [topics]
  );

  const filtered = useMemo(() => {
    return items.filter((item) => {
      if (kindFilter !== 'all' && item.kind !== kindFilter) return false;
      if (topicId && item.topicId !== topicId) return false;
      return true;
    });
  }, [items, kindFilter, topicId]);

  return (
    <div className={styles.paperStageWide}>
      <header className={styles.sectionHeaderBlock}>
        <p className={styles.dateEyebrowText}>认知演变</p>
        <h1 className={styles.serifHeading}>理解是如何随经历变化的</h1>
        <p className={styles.pageLead}>
          对照曾经的想法与现在的理解，看见真正推动你修正观点的实践观察与依据。所有变化均来自真实历史记录，不做主观评价。
        </p>
      </header>

      {items.length > 0 && (
        <div className={styles.filterStrip}>
          <div className={styles.dimensionBarInline} role="tablist" aria-label="认知演变来源筛选">
            {(
              [
                ['all', '全部变化'],
                ['memory_supersede', '记忆更新'],
                ['experience_revision', '经验修订'],
                ['contradiction_relation', '观点矛盾'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                role="tab"
                aria-selected={kindFilter === k}
                className={`${styles.dimTab} ${kindFilter === k ? styles.dimTabActive : ''}`}
                onClick={() => setKindFilter(k)}
              >
                {label}
              </button>
            ))}
          </div>

          {topics.length > 0 && (
            <select
              className={styles.stripSelect}
              value={topicId}
              aria-label="按主题筛选认知演变"
              onChange={(e) => setTopicId(e.target.value)}
            >
              <option value="">全部主题</option>
              {topics.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          )}
        </div>
      )}

      {/* 历史资料不足时的真实空状态 */}
      {items.length === 0 ? (
        <div className={styles.realEmptyState} data-testid="diary-evolution-empty">
          <h2>历史认知演变素材尚不足</h2>
          <p>
            认知演变不会由 AI 凭空猜测，只会在以下真实历史轨迹出现后自然浮现：
          </p>
          <ul className={styles.emptyCriteriaList}>
            <li>在「个人记忆」中确认一条新理解，并声明取代旧的长期记忆；</li>
            <li>在「经验库」中依据后续实践结果，修订自己曾经保存的理解或边界条件；</li>
            <li>在「知识大脑」中将两条观点的冲突显式标记为「矛盾」关系。</li>
          </ul>
          <div className={styles.emptyLinksRow}>
            <Link to={withReturnTo('/experiences', '/diary?view=evolution')} className={styles.quietLinkBtn}>
              打开经验库 →
            </Link>
            <Link to={withReturnTo('/memories', '/diary?view=evolution')} className={styles.quietLinkBtn}>
              打开个人记忆 →
            </Link>
            <Link to={withReturnTo('/graph', '/diary?view=evolution')} className={styles.quietLinkBtn}>
              打开知识大脑 →
            </Link>
          </div>
        </div>
      ) : filtered.length === 0 ? (
        <div className={styles.realEmptyState}>
          <h2>当前筛选下暂无认知演变记录</h2>
          <button
            type="button"
            className={styles.quietBtn}
            onClick={() => {
              setKindFilter('all');
              setTopicId('');
            }}
          >
            查看全部演变记录
          </button>
        </div>
      ) : (
        <div className={styles.evolutionStream}>
          {filtered.map((item) => (
            <article key={item.id} className={styles.evolutionEntry}>
              <header className={styles.evolutionHead}>
                <div className={styles.evolutionMeta}>
                  <span className={styles.kindTag}>{KIND_LABEL[item.kind]}</span>
                  {item.topicId && topicNameById.get(item.topicId) && (
                    <Link
                      to={withReturnTo(`/topics/${item.topicId}`, '/diary?view=evolution')}
                      className={styles.topicTagLink}
                    >
                      # {topicNameById.get(item.topicId)}
                    </Link>
                  )}
                  {item.needsRevision && (
                    <span className={styles.epBadgeWarn}>待复核 / 存在张力</span>
                  )}
                  <span className={styles.mutedCount}>
                    {item.earlierAt
                      ? `${dayLabel(item.earlierAt, timezone, todayKey)} → ${dayLabel(item.updatedAt, timezone, todayKey)}`
                      : `更新于 ${dayLabel(item.updatedAt, timezone, todayKey)}`}
                  </span>
                </div>
                <div className={styles.evolutionTitleRow}>
                  <h2>{item.title}</h2>
                  <button
                    type="button"
                    className={styles.textAction}
                    onClick={() => onInspectEvolution(item)}
                  >
                    核验来源与状态
                  </button>
                </div>
              </header>

              {/* 曾经的理解 ↔ 当前理解 对照 */}
              <div className={styles.compareGrid}>
                <div className={styles.compareColOld}>
                  <div className={styles.compareLabelRow}>
                    <span className={styles.compareLabelOld}>曾经的理解</span>
                    <span className={styles.compareSub}>{item.previousLabel}</span>
                  </div>
                  <p className={styles.compareText}>{item.previousUnderstanding}</p>
                  {item.previousHref && (
                    <Link
                      to={withReturnTo(item.previousHref, '/diary?view=evolution')}
                      className={styles.sourceAnchor}
                    >
                      查看原始位置 →
                    </Link>
                  )}
                </div>

                <div className={styles.compareColNow}>
                  <div className={styles.compareLabelRow}>
                    <span className={styles.compareLabelNow}>现在的理解</span>
                    <span className={styles.compareSub}>{item.currentLabel}</span>
                  </div>
                  <p className={styles.compareText}>{item.currentUnderstanding}</p>
                  {item.currentHref && (
                    <Link
                      to={withReturnTo(item.currentHref, '/diary?view=evolution')}
                      className={styles.sourceAnchor}
                    >
                      打开当前记录 →
                    </Link>
                  )}
                </div>
              </div>

              {/* 修正依据 */}
              {(item.revisionNote || item.revisionBasis.length > 0) && (
                <div className={styles.evoSubBlock}>
                  <h3>修正依据与来源</h3>
                  {item.revisionNote && (
                    <p className={styles.evoNote}>{item.revisionNote}</p>
                  )}
                  {item.revisionBasis.length > 0 && (
                    <ul className={styles.basisList}>
                      {item.revisionBasis.map((b, idx) => (
                        <li key={`${b.ref}-${idx}`} className={styles.basisRow}>
                          <span
                            className={styles.sourceStateDot}
                            data-status={b.status}
                            aria-hidden="true"
                          />
                          <div className={styles.basisRowBody}>
                            <div className={styles.basisRowTop}>
                              <strong>{b.status === 'deleted' ? '原来源已删除' : b.label}</strong>
                              <span className={styles.mutedCount}>
                                {b.status === 'deleted'
                                  ? '已清除摘录'
                                  : b.status === 'updated'
                                    ? '源记录已更新'
                                    : '来源有效'}
                              </span>
                              {b.href && b.status !== 'deleted' && (
                                <Link
                                  to={withReturnTo(b.href, '/diary?view=evolution')}
                                  className={styles.sourceAnchor}
                                >
                                  溯源 →
                                </Link>
                              )}
                            </div>
                            {b.status !== 'deleted' && b.excerpt && (
                              <p className={styles.factDetail}>{b.excerpt}</p>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* 相关实践与成败观察 */}
              {item.relatedPractices.length > 0 && (
                <div className={styles.evoSubBlock}>
                  <h3>相关实践与观察结果</h3>
                  <ul className={styles.practiceCompactList}>
                    {item.relatedPractices.map((p) => (
                      <li key={p.id} className={styles.practiceCompactRow}>
                        <div className={styles.basisRowTop}>
                          <Link
                            to={withReturnTo(p.href, '/diary?view=evolution')}
                            className={styles.practiceLink}
                          >
                            {p.title}
                          </Link>
                          {p.outcome && OUTCOME_TEXT[p.outcome] && (
                            <span className={styles.outcomeTag} data-outcome={p.outcome}>
                              {OUTCOME_TEXT[p.outcome]}
                            </span>
                          )}
                          {p.observedAt && (
                            <span className={styles.mutedCount}>
                              {dayLabel(p.observedAt, timezone, todayKey)}
                            </span>
                          )}
                        </div>
                        {p.resultText && <p className={styles.factDetail}>{p.resultText}</p>}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
