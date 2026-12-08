/**
 * src/client/v2/diary/SourceVersionPanel.tsx
 * 模块 6：来源与历史版本（右侧上下文核验面板）
 *  - 展示原始来源清单与实时状态（有效 / 源记录已更新 / 来源已删除并清洗摘录）
 *  - 展示日记不可变历史修订版本，支持一键在主区回看对比历史版本
 *  - 严守删除清洗原则：任何已删除来源均绝不展示已失效摘录
 *  - 汇总历史阶段回顾的失效与来源变动提醒，提供直达核验入口
 */
import { Link } from 'react-router-dom';
import type { ReviewListItem } from '../../types';
import { dayLabel, dayTimeLabel } from '../format';
import type { DailyDiaryRevisionSnapshot, InspectorFocusContext } from './contracts';
import styles from '../GrowthDiaryV2Page.module.css';

interface SourceVersionPanelProps {
  context: InspectorFocusContext;
  timezone: string;
  todayKey: string;
  activePreviewRevision: number | null;
  onSelectRevision: (rev: DailyDiaryRevisionSnapshot | null) => void;
  flaggedReviews: ReviewListItem[];
  onJumpToReview: (reviewId: string) => void;
}

export default function SourceVersionPanel({
  context,
  timezone,
  todayKey,
  activePreviewRevision,
  onSelectRevision,
  flaggedReviews,
  onJumpToReview,
}: SourceVersionPanelProps) {
  const deletedCount = context.sources.filter((s) => s.sourceStatus === 'deleted').length;
  const updatedCount = context.sources.filter((s) => s.sourceStatus === 'updated').length;

  return (
    <div className={styles.inspector}>
      {/* 当前审阅对象的来源摘要 */}
      <section className={styles.inspectorBlock}>
        <div className={styles.inspectorHead}>
          <h3>{context.title}</h3>
          {context.href && (
            <Link to={context.href} className={styles.textAction}>
              打开 →
            </Link>
          )}
        </div>
        <p className={styles.inspectorSub}>{context.subtitle}</p>

        {context.contentInvalidated && (
          <div className={styles.inspectorInvalidAlert} role="alert">
            <strong>失效状态</strong>
            <p>
              {context.invalidReason || '原始来源已删除，已失效的 AI 派生摘录已彻底撤下。'}
            </p>
          </div>
        )}
      </section>

      {/* 原始来源与变化核验 */}
      <section className={styles.inspectorBlock}>
        <div className={styles.inspectorHead}>
          <h3>原始来源（{context.sources.length}）</h3>
          {(deletedCount > 0 || updatedCount > 0) && (
            <span className={styles.mutedCount}>
              {deletedCount > 0 ? `${deletedCount} 已删` : ''}
              {deletedCount > 0 && updatedCount > 0 ? ' · ' : ''}
              {updatedCount > 0 ? `${updatedCount} 已修订` : ''}
            </span>
          )}
        </div>

        {context.sources.length === 0 ? (
          <p className={styles.inspectorHint}>
            当前视图尚未绑定具体引用来源。选中某日日记、时间线事件、认知演变或阶段回顾后，这里会列出每一条原始依据及其最新状态。
          </p>
        ) : (
          <ul className={styles.sourceVerifyList}>
            {context.sources.map((src, idx) => {
              const isDeleted = src.sourceStatus === 'deleted';
              const isUpdated = src.sourceStatus === 'updated';
              return (
                <li key={`${src.sourceRef}-${idx}`} className={styles.sourceVerifyItem}>
                  <div className={styles.sourceVerifyTop}>
                    <span
                      className={styles.sourceStateDot}
                      data-status={src.sourceStatus}
                      aria-hidden="true"
                    />
                    <span className={styles.sourceVerifyTitle}>
                      {isDeleted ? '原始来源已删除' : src.title || src.sourceRef}
                    </span>
                    <span className={styles.sourceStateLabel} data-status={src.sourceStatus}>
                      {isDeleted
                        ? '已失效'
                        : isUpdated
                          ? `已更新${
                              src.sourceRevision && src.currentRevision
                                ? ` v${src.sourceRevision}→v${src.currentRevision}`
                                : ''
                            }`
                          : '有效'}
                    </span>
                  </div>

                  {/* 严守红线：来源已删除时绝不继续显示任何摘录 */}
                  {isDeleted ? (
                    <p className={styles.sourceDeletedNote}>
                      原记录已从数据库移除，派生摘录已清空，不再参与展示或 AI 上下文。
                    </p>
                  ) : (
                    <>
                      {src.excerptSnapshot && (
                        <p className={styles.sourceExcerpt}>{src.excerptSnapshot}</p>
                      )}
                      {src.href && (
                        <Link to={src.href} className={styles.sourceAnchor}>
                          查看原始记录 →
                        </Link>
                      )}
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* 历史修订版本回溯（每日成长日记确认后的不可变版本链） */}
      {context.kind === 'diary' && (
        <section className={styles.inspectorBlock}>
          <div className={styles.inspectorHead}>
            <h3>历史修订版本（{context.revisions.length}）</h3>
            {activePreviewRevision !== null && (
              <button
                type="button"
                className={styles.textAction}
                onClick={() => onSelectRevision(null)}
              >
                回当前版
              </button>
            )}
          </div>

          {context.revisions.length === 0 ? (
            <p className={styles.inspectorHint}>
              确认保存日记后，每一次修订都会留下不可变版本快照，便于回溯当时想法的变化。
            </p>
          ) : (
            <ul className={styles.revisionList}>
              {context.revisions.map((rev, idx) => {
                const isLatest = idx === 0;
                const selected = activePreviewRevision === rev.revision;
                const revDeletedCount = rev.sources.filter((s) => s.sourceStatus === 'deleted').length;
                return (
                  <li key={rev.revision}>
                    <button
                      type="button"
                      className={`${styles.revisionBtn} ${selected ? styles.revisionBtnActive : ''}`}
                      onClick={() => onSelectRevision(selected ? null : rev)}
                    >
                      <div className={styles.revisionTop}>
                        <strong>
                          v{rev.revision}
                          {isLatest ? '（当前确认）' : ''}
                        </strong>
                        <span className={styles.mutedCount}>
                          {dayTimeLabel(rev.confirmedAt, timezone)}
                        </span>
                      </div>
                      <div className={styles.revisionMeta}>
                        <span>{rev.origin === 'ai_assisted_edited' ? '含 AI 草稿改写' : '纯手写'}</span>
                        {rev.note && <span>· {rev.note}</span>}
                        {revDeletedCount > 0 && <span>· {revDeletedCount} 来源已删清洗</span>}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {/* 历史阶段回顾的失效与来源变动清单 */}
      {flaggedReviews.length > 0 && (
        <section className={styles.inspectorBlock}>
          <h3>回顾来源变动与失效（{flaggedReviews.length}）</h3>
          <ul className={styles.flaggedList}>
            {flaggedReviews.slice(0, 6).map((rv) => (
              <li key={rv.id}>
                <button
                  type="button"
                  className={styles.flaggedBtn}
                  onClick={() => onJumpToReview(rv.id)}
                >
                  <span className={styles.flaggedTitle}>
                    {rv.range.fromLocal.slice(0, 10)} – {rv.range.toLocal.slice(0, 10)}
                  </span>
                  <span
                    className={styles.sourceStateLabel}
                    data-status={rv.contentInvalidated ? 'deleted' : 'updated'}
                  >
                    {rv.contentInvalidated ? '已失效撤下' : `${rv.changedSourceCount} 来源变化`}
                  </span>
                  <span className={styles.mutedCount}>
                    {dayLabel(rv.savedAt, timezone, todayKey)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* 四态信息边界（极简常驻参考） */}
      <section className={styles.inspectorBlock}>
        <h3>信息四态边界</h3>
        <ul className={styles.epList}>
          <li>
            <span className={`${styles.epDot} ${styles.epFact}`} />
            <div>
              <strong>客观事实</strong>
              <p>实时投影自真实业务记录，删除即消失。</p>
            </div>
          </li>
          <li>
            <span className={`${styles.epDot} ${styles.epFeeling}`} />
            <div>
              <strong>用户反思</strong>
              <p>仅由你亲自写下，AI 严禁代填情绪。</p>
            </div>
          </li>
          <li>
            <span className={`${styles.epDot} ${styles.epInference}`} />
            <div>
              <strong>AI 草稿与推测</strong>
              <p>强制标注来源；源删即撤下，不残留摘录。</p>
            </div>
          </li>
        </ul>
      </section>
    </div>
  );
}
