/**
 * src/client/v2/diary/StageReviewView.tsx
 * 模块 5：阶段回顾
 *  - 支持周（7天）、月（30天）及自定义起止时间范围
 *  - 默认纯浏览该区间真实记录，不强制也不自动生成 AI 总结
 *  - 支持用户按需透明预览并触发真实 /api/review/preview + /api/reviews + /api/reviews/:id/save
 *  - 严格遵守失效清洗原则：contentInvalidated=true 的历史回顾严禁继续展示已失效 AI 派生正文
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import {
  newOperationId,
  type ReviewListItem,
  type ReviewPreset,
  type ReviewPreviewResponse,
  type ReviewPublic,
  type ReviewRangeResponse,
  type ReviewRecord,
} from '../../types';
import { dayLabel, dayTimeLabel } from '../format';
import Button from '../ui/Button';
import Pill from '../ui/Pill';
import Spinner from '../ui/Spinner';
import { dayRangeMsInTimezone, OUTCOME_TEXT, shiftDateKey } from './diaryProjection';
import styles from '../GrowthDiaryV2Page.module.css';

type RecordKindFilter = 'all' | 'capture' | 'attempt' | 'reference';

interface StageReviewViewProps {
  timezone: string;
  todayKey: string;
  savedReviews: ReviewListItem[];
  initialReviewId?: string | null;
  onReviewsChanged: () => void;
  onInspectReview: (review: ReviewPublic | null) => void;
  aiReady?: boolean;
}

function recordHref(rec: ReviewRecord): string {
  if (rec.type === 'attempt' && rec.attemptId) return `/attempt/${rec.attemptId}`;
  if (rec.type === 'reference' && rec.attemptId) return `/attempt/${rec.attemptId}`;
  return `/capture/${rec.captureId}`;
}

function apiErrorMsg(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    return err.body?.message || fallback;
  }
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export default function StageReviewView({
  timezone,
  todayKey,
  savedReviews,
  initialReviewId,
  onReviewsChanged,
  onInspectReview,
  aiReady,
}: StageReviewViewProps) {
  const [preset, setPreset] = useState<ReviewPreset>('7d');
  const [customFromDate, setCustomFromDate] = useState(() => shiftDateKey(todayKey, -13));
  const [customToDate, setCustomToDate] = useState(() => todayKey);
  const [recordFilter, setRecordFilter] = useState<RecordKindFilter>('all');

  const [rangeData, setRangeData] = useState<ReviewRangeResponse | null>(null);
  const [rangeLoading, setRangeLoading] = useState(true);
  const [rangeError, setRangeError] = useState<string | null>(null);

  // 按需 AI 总结（绝不自动触发）
  const [preview, setPreview] = useState<ReviewPreviewResponse | null>(null);
  const [previewIncludeKeys, setPreviewIncludeKeys] = useState<string[]>([]);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [activeReview, setActiveReview] = useState<ReviewPublic | null>(null);
  const [saving, setSaving] = useState(false);
  const [actionNotice, setActionNotice] = useState<{
    tone: 'ok' | 'warn' | 'error';
    text: string;
  } | null>(null);
  const [loadingSavedId, setLoadingSavedId] = useState<string | null>(null);

  const pollTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (pollTimerRef.current !== null) window.clearTimeout(pollTimerRef.current);
    };
  }, []);

  const computedRange = useMemo(() => {
    const startKey =
      preset === '7d'
        ? shiftDateKey(todayKey, -6)
        : preset === '30d'
          ? shiftDateKey(todayKey, -29)
          : customFromDate || shiftDateKey(todayKey, -6);
    const endKey = preset === 'custom' ? customToDate || todayKey : todayKey;
    const orderedStart = startKey <= endKey ? startKey : endKey;
    const orderedEnd = startKey <= endKey ? endKey : startKey;
    const { from } = dayRangeMsInTimezone(orderedStart, timezone);
    const { to } = dayRangeMsInTimezone(orderedEnd, timezone);
    return { from, to, startKey: orderedStart, endKey: orderedEnd };
  }, [customFromDate, customToDate, preset, timezone, todayKey]);

  const loadRange = useCallback(async () => {
    setRangeLoading(true);
    setRangeError(null);
    setPreview(null);
    try {
      const res = await api.getReviewRange({
        from: computedRange.from,
        to: computedRange.to,
        timezone,
        preset,
      });
      setRangeData(res);
    } catch (e) {
      setRangeData(null);
      setRangeError(apiErrorMsg(e, '无法读取该时间区间的真实记录，请检查日期范围后重试。'));
    } finally {
      setRangeLoading(false);
    }
  }, [computedRange.from, computedRange.to, preset, timezone]);

  useEffect(() => {
    void loadRange();
  }, [loadRange]);

  const openSavedReview = useCallback(
    async (reviewId: string) => {
      setLoadingSavedId(reviewId);
      setActionNotice(null);
      try {
        const res = await api.getReview(reviewId);
        setActiveReview(res.review);
        onInspectReview(res.review);
      } catch (e) {
        setActionNotice({ tone: 'error', text: apiErrorMsg(e, '读取该份历史回顾失败。') });
      } finally {
        setLoadingSavedId(null);
      }
    },
    [onInspectReview]
  );

  useEffect(() => {
    if (initialReviewId) {
      void openSavedReview(initialReviewId);
    }
  }, [initialReviewId, openSavedReview]);

  async function handlePreviewAi() {
    if (previewLoading) return;
    const includeKeys = (rangeData?.records ?? []).map((r) => r.key);
    if (includeKeys.length === 0) {
      setActionNotice({ tone: 'warn', text: '该时间区间暂无可纳入总结的真实记录。' });
      return;
    }
    setPreviewLoading(true);
    setActionNotice(null);
    try {
      const res = await api.previewReview({
        from: computedRange.from,
        to: computedRange.to,
        timezone,
        preset,
        includeKeys,
      });
      setPreview(res);
      setPreviewIncludeKeys(includeKeys);
      if (!res.ai.configured || !res.ai.enabled) {
        setActionNotice({
          tone: 'warn',
          text: '尚未配置或启用 AI 模型。你可以直接浏览上方真实记录，无需生成 AI 总结。',
        });
      }
    } catch (e) {
      setActionNotice({ tone: 'error', text: apiErrorMsg(e, '预览范围失败，请重试。') });
    } finally {
      setPreviewLoading(false);
    }
  }

  async function handleGenerateAiReview() {
    if (!preview || generating) return;
    setGenerating(true);
    setActionNotice(null);
    try {
      const created = await api.createReview({
        from: computedRange.from,
        to: computedRange.to,
        timezone,
        preset,
        includeKeys: previewIncludeKeys,
        contextToken: preview.contextToken,
        operationId: newOperationId(),
      });
      setActiveReview(created.review);
      onInspectReview(created.review);

      if (created.review.status !== 'pending') {
        setGenerating(false);
        return;
      }

      const rid = created.review.id;
      let tries = 0;
      const poll = async () => {
        tries += 1;
        try {
          const res = await api.getReview(rid);
          setActiveReview(res.review);
          onInspectReview(res.review);
          if (res.review.status !== 'pending' || tries >= 50) {
            setGenerating(false);
            return;
          }
          pollTimerRef.current = window.setTimeout(() => void poll(), 1200);
        } catch {
          setGenerating(false);
          setActionNotice({ tone: 'error', text: '轮询阶段回顾状态失败，请稍后刷新查看。' });
        }
      };
      pollTimerRef.current = window.setTimeout(() => void poll(), 900);
    } catch (e) {
      setGenerating(false);
      setActionNotice({ tone: 'error', text: apiErrorMsg(e, '触发阶段回顾生成失败。') });
    }
  }

  async function handleCancelGenerate() {
    if (!activeReview || !generating) return;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    try {
      const res = await api.cancelReview(activeReview.id);
      setActiveReview(res.review);
      onInspectReview(res.review);
    } catch {
      /* ignore */
    }
    setGenerating(false);
    setActionNotice({ tone: 'warn', text: '已取消本次 AI 阶段总结。' });
  }

  async function handleSaveActiveReview() {
    if (!activeReview || saving || activeReview.savedAt !== null) return;
    setSaving(true);
    setActionNotice(null);
    try {
      const res = await api.saveReview(activeReview.id, { operationId: newOperationId() });
      setActiveReview(res.review);
      onInspectReview(res.review);
      onReviewsChanged();
      setActionNotice({ tone: 'ok', text: '已保存到历史阶段回顾档案。' });
    } catch (e) {
      setActionNotice({ tone: 'error', text: apiErrorMsg(e, '保存阶段回顾失败。') });
    } finally {
      setSaving(false);
    }
  }

  const visibleRecords = useMemo(() => {
    const all = rangeData?.records ?? [];
    if (recordFilter === 'all') return all;
    return all.filter((r) => r.type === recordFilter);
  }, [rangeData?.records, recordFilter]);

  return (
    <div className={styles.paperStageWide}>
      <header className={styles.sectionHeaderBlock}>
        <p className={styles.dateEyebrowText}>阶段回顾</p>
        <h1 className={styles.serifHeading}>安静回望一段时间</h1>
        <p className={styles.pageLead}>
          默认仅呈现区间内的真实记录，不需要生成 AI 总结也可以完整翻阅。没有成长分数、没有完成率。
        </p>
      </header>

      {/* 周期切换：周 / 月 / 自定义 */}
      <div className={styles.reviewControlRow}>
        <div className={styles.dimensionBarInline} role="tablist" aria-label="阶段回顾周期">
          {(
            [
              ['7d', '周回顾（近 7 天）'],
              ['30d', '月回顾（近 30 天）'],
              ['custom', '自定义时间范围'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={preset === key}
              className={`${styles.dimTab} ${preset === key ? styles.dimTabActive : ''}`}
              onClick={() => setPreset(key)}
            >
              {label}
            </button>
          ))}
        </div>

        <Link to="/review" className={styles.textAction}>
          经典回顾页（兼容） →
        </Link>
      </div>

      {preset === 'custom' && (
        <div className={styles.customDateBar}>
          <label>
            <span>开始日期</span>
            <input
              type="date"
              className={styles.datePicker}
              value={customFromDate}
              onChange={(e) => setCustomFromDate(e.target.value)}
            />
          </label>
          <label>
            <span>结束日期</span>
            <input
              type="date"
              className={styles.datePicker}
              value={customToDate}
              onChange={(e) => setCustomToDate(e.target.value)}
            />
          </label>
          <span className={styles.mutedCount}>时区：{timezone}</span>
        </div>
      )}

      {actionNotice && (
        <div className={styles.inlineNotice} data-tone={actionNotice.tone} role="status">
          {actionNotice.text}
        </div>
      )}

      {/* 1. 客观记录计数与纯记录浏览 */}
      <section className={styles.flowSection} aria-label="区间真实记录浏览">
        <div className={styles.sectionRuleHead}>
          <div className={styles.sectionTitleGroup}>
            <span className={`${styles.epBar} ${styles.epBarFact}`} aria-hidden="true" />
            <h2>
              区间真实记录（{computedRange.startKey} 至 {computedRange.endKey}）
            </h2>
          </div>
          {rangeData && (
            <span className={styles.mutedCount}>共 {rangeData.stats.totalRecords} 条真实记录</span>
          )}
        </div>

        {rangeLoading ? (
          <div className={styles.loadingInline}>
            <Spinner />
            <span>正在汇总该时间段内的真实记录…</span>
          </div>
        ) : rangeError ? (
          <div className={styles.realEmptyState}>
            <p>{rangeError}</p>
            <button type="button" className={styles.quietBtn} onClick={() => void loadRange()}>
              重试
            </button>
          </div>
        ) : !rangeData || rangeData.records.length === 0 ? (
          <p className={styles.quietEmpty}>
            {computedRange.startKey} 至 {computedRange.endKey} 期间还没有已保存的念头、行动或引用记录。
          </p>
        ) : (
          <>
            {/* 克制单行事实统计（纯计数，无评分与百分比） */}
            <div className={styles.quietMetricsRow}>
              <span>念头 {rangeData.stats.capturesCreated}</span>
              <span>·</span>
              <span>行动 {rangeData.stats.attemptsStarted}</span>
              <span>·</span>
              <span>观察结果 {rangeData.stats.resultsRecorded}</span>
              <span>·</span>
              <span>引用旧结果 {rangeData.stats.referencesCreated}</span>
              {rangeData.stats.capturesModified > 0 && (
                <>
                  <span>·</span>
                  <span>修订念头 {rangeData.stats.capturesModified}</span>
                </>
              )}
            </div>

            <div className={styles.recordFilterRow}>
              {(
                [
                  ['all', `全部 (${rangeData.records.length})`],
                  ['capture', '念头'],
                  ['attempt', '行动与结果'],
                  ['reference', '引用'],
                ] as const
              ).map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  className={`${styles.miniFilterBtn} ${recordFilter === k ? styles.miniFilterBtnActive : ''}`}
                  onClick={() => setRecordFilter(k)}
                >
                  {label}
                </button>
              ))}
            </div>

            <ol className={styles.plainRecordList}>
              {visibleRecords.slice(0, 60).map((rec) => (
                <li key={rec.key} className={styles.plainRecordRow}>
                  <div className={styles.plainRecordHead}>
                    <span className={styles.kindTag}>
                      {rec.type === 'capture'
                        ? '念头'
                        : rec.type === 'attempt'
                          ? '行动'
                          : '引用'}
                    </span>
                    <Link to={recordHref(rec)} className={styles.recordTitleLink}>
                      {rec.title}
                    </Link>
                    {rec.outcome && OUTCOME_TEXT[rec.outcome] && (
                      <span className={styles.outcomeTag} data-outcome={rec.outcome}>
                        {OUTCOME_TEXT[rec.outcome]}
                      </span>
                    )}
                    <span className={styles.mutedCount}>
                      {dayLabel(rec.observedAt ?? rec.createdAt, timezone, todayKey)}
                    </span>
                  </div>
                  {rec.text && rec.text !== rec.title && (
                    <p className={styles.factDetail}>{rec.text.slice(0, 180)}</p>
                  )}
                  {rec.resultText && (
                    <p className={styles.factDetail}>观察：{rec.resultText.slice(0, 180)}</p>
                  )}
                </li>
              ))}
            </ol>

            {/* 2. 可选按需 AI 总结（明确非强制） */}
            <div className={styles.optionalAiBar}>
              <div>
                <strong>可选：按需生成 AI 阶段回顾</strong>
                <p>
                  若只需要自行阅读上方记录，完全不必点击。生成前会先展示将要发送给模型的记录范围，由你确认。
                </p>
              </div>
              <div className={styles.inlineBtnRow}>
                <Button
                  disabled={previewLoading || generating || aiReady === false}
                  title={aiReady === false ? '尚未配置或启用 AI 模型，或当前处于离线模式' : undefined}
                  onClick={() => void handlePreviewAi()}
                >
                  {previewLoading ? '正在统计范围…' : '预览 AI 总结范围'}
                </Button>
                {aiReady === false && (
                  <span className={styles.mutedCount}>
                    未配置 AI · <Link to="/settings?section=ai" className={styles.textAction}>去设置</Link>
                  </span>
                )}
              </div>
            </div>

            {preview && (
              <div className={styles.previewConfirmBox}>
                <div className={styles.previewMeta}>
                  <span>
                    本次将仅发送 <strong>{preview.coverage.selectedRecords}</strong> 条真实记录（约{' '}
                    {preview.coverage.selectedChars} 字）
                    {preview.config ? ` · 模型：${preview.config.name}（${preview.config.modelId}）` : ''}
                  </span>
                  {preview.coverage.truncated && (
                    <span className={styles.epBadgeWarn}>已按长度上限截断部分较早记录</span>
                  )}
                </div>
                <div className={styles.inlineBtnRow}>
                  {generating ? (
                    <Button onClick={() => void handleCancelGenerate()}>取消生成</Button>
                  ) : (
                    <Button
                      variant="primary"
                      disabled={!preview.ai.configured || !preview.ai.enabled || preview.coverage.selectedRecords === 0}
                      onClick={() => void handleGenerateAiReview()}
                    >
                      确认生成 AI 总结草稿
                    </Button>
                  )}
                  <button
                    type="button"
                    className={styles.mutedAction}
                    onClick={() => setPreview(null)}
                  >
                    暂不生成
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {/* 3. 当前打开的阶段回顾详情（AI 草稿或已保存历史回顾） */}
      {activeReview && (
        <section className={styles.flowSection} aria-label="阶段回顾正文">
          <div className={styles.sectionRuleHead}>
            <div className={styles.sectionTitleGroup}>
              <span className={`${styles.epBar} ${styles.epBarAi}`} aria-hidden="true" />
              <h2>
                阶段回顾（{activeReview.range.fromLocal.slice(0, 10)} –{' '}
                {activeReview.range.toLocal.slice(0, 10)}）
              </h2>
              <Pill
                kind={
                  activeReview.contentInvalidated
                    ? 'fail'
                    : activeReview.savedAt
                      ? 'done'
                      : 'partial'
                }
              >
                {activeReview.contentInvalidated
                  ? '来源删除 · 正文已撤下'
                  : activeReview.savedAt
                    ? '已保存'
                    : 'AI 草稿 · 未保存'}
              </Pill>
            </div>

            <div className={styles.inlineBtnRow}>
              {activeReview.canSave && activeReview.savedAt === null && !activeReview.contentInvalidated && (
                <Button
                  variant="primary"
                  disabled={saving}
                  onClick={() => void handleSaveActiveReview()}
                >
                  {saving ? '保存中…' : '保存为正式回顾'}
                </Button>
              )}
              <Link to={`/review/${activeReview.id}`} className={styles.textAction}>
                独立详情页 →
              </Link>
              <button
                type="button"
                className={styles.mutedAction}
                onClick={() => {
                  setActiveReview(null);
                  onInspectReview(null);
                }}
              >
                收起
              </button>
            </div>
          </div>

          {activeReview.status === 'pending' && (
            <div className={styles.loadingInline}>
              <Spinner />
              <span>AI 正在整理这段时间的真实记录，不会对人生打分…</span>
            </div>
          )}

          {/* 严格清洗铁律：来源删除导致失效的回顾，绝对不再展示任何失效 AI 派生正文 */}
          {activeReview.contentInvalidated ? (
            <div className={styles.invalidatedBox} role="alert">
              <strong>已失效的 AI 阶段回顾正文已撤下</strong>
              <p>
                {activeReview.contentInvalidReason || '关联的原始来源记录已被删除'}
                。为防止已删除内容通过派生文本残留，系统不再显示这份回顾的 AI 生成正文；你仍可在右侧核验留存来源状态。
              </p>
            </div>
          ) : activeReview.status === 'succeeded' && activeReview.content ? (
            <div className={styles.reviewBodyBox}>
              {activeReview.sourcesChanged && (
                <div className={styles.sourceAlertBar} data-severity="updated">
                  <span>部分原始来源在回顾保存后发生过修订，请在右侧面板核对来源变化。</span>
                </div>
              )}

              <p className={styles.aiDraftOverview}>{activeReview.content.overview}</p>

              {(
                [
                  ['真实观察', activeReview.content.observations],
                  ['行动与结果', activeReview.content.attempts],
                  ['线索联系', activeReview.content.connections],
                  ['可参考经验', activeReview.content.experiences],
                ] as const
              ).map(([headingText, list]) =>
                list.length > 0 ? (
                  <div key={headingText} className={styles.reviewGroup}>
                    <h3>{headingText}</h3>
                    <ul className={styles.aiBulletList}>
                      {list.map((item, idx) => (
                        <li key={idx}>
                          <span className={styles.aiBasisTag} data-basis={item.basis}>
                            {item.basis === 'observation' ? '来源观察' : 'AI 推断'}
                          </span>
                          <span>{item.text}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null
              )}

              {activeReview.content.uncertainties.length > 0 && (
                <div className={styles.aiUncertaintyBox}>
                  <span>证据不足与不确定事项：</span>
                  {activeReview.content.uncertainties.join('；')}
                </div>
              )}

              <p className={styles.sheetFootMeta}>
                生成于 {dayTimeLabel(activeReview.createdAt, timezone)}
                {activeReview.config
                  ? ` · ${activeReview.config.name}（${activeReview.config.modelId}）`
                  : ''}
                {` · 依据 ${activeReview.sources.length} 条真实来源`}
              </p>
            </div>
          ) : activeReview.status !== 'pending' ? (
            <p className={styles.quietEmpty}>
              {activeReview.errorMessage || '本次回顾没有产出正文。'}
            </p>
          ) : null}
        </section>
      )}

      {/* 4. 历史已保存阶段回顾列表 */}
      <section className={styles.flowSection} aria-label="历史已保存阶段回顾">
        <div className={styles.sectionRuleHead}>
          <div className={styles.sectionTitleGroup}>
            <h2>历史阶段回顾档案</h2>
          </div>
          <span className={styles.mutedCount}>{savedReviews.length} 份已保存</span>
        </div>

        {savedReviews.length === 0 ? (
          <p className={styles.quietEmpty}>还没有保存过阶段回顾。</p>
        ) : (
          <ul className={styles.savedReviewList}>
            {savedReviews.map((rv) => (
              <li key={rv.id} className={styles.savedReviewRow}>
                <button
                  type="button"
                  className={styles.savedReviewBtn}
                  onClick={() => void openSavedReview(rv.id)}
                  disabled={loadingSavedId === rv.id}
                >
                  <div className={styles.savedReviewTop}>
                    <strong>
                      {rv.range.fromLocal.slice(0, 10)} → {rv.range.toLocal.slice(0, 10)}（
                      {rv.range.days} 天）
                    </strong>
                    <div className={styles.inlineBtnRow}>
                      {rv.contentInvalidated && <Pill kind="fail">来源已删 · 正文撤下</Pill>}
                      {!rv.contentInvalidated && rv.changedSourceCount > 0 && (
                        <Pill kind="partial">{rv.changedSourceCount} 来源变动</Pill>
                      )}
                      <span className={styles.mutedCount}>
                        保存于 {dayLabel(rv.savedAt, timezone, todayKey)}
                      </span>
                    </div>
                  </div>
                  <p className={rv.contentInvalidated ? styles.invalidatedLine : styles.factDetail}>
                    {rv.contentInvalidated
                      ? '来源记录已删除，已失效的 AI 派生摘录不再显示。'
                      : rv.overview || '已保存的阶段回顾'}
                  </p>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
