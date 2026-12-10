// 拾念 V2 · 每日早报 & 晚间自动汇总成长日记草稿弹窗（BRIEFING-001）
// 原则：
// - 每日早报 100% 本地秒出，清晰呈现今日聚焦、P0/P1 优先项、日程表与近 24 小时新念头；
// - 晚间日记草稿汇总当天全部真实记录（可选 AI 客观润色或纯本地确定性汇总），
//   必须经用户审阅编辑并主动点击「确认存入成长日记」才正式入库，绝不静默覆盖既有日记。
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../api';
import {
  TIME_BUCKET_LABEL,
  type EveningDiaryDraftResult,
  type MorningBriefReport,
  type TodayTodoItem,
} from '../../types';
import { newOperationId } from '../../types';
import Modal from '../ui/Modal';
import Spinner from '../ui/Spinner';
import styles from './DailyBriefingModal.module.css';

export type BriefingTab = 'morning' | 'evening';

export interface DailyBriefingModalProps {
  open: boolean;
  initialTab: BriefingTab;
  timezone: string;
  dateKey?: string;
  aiReady: boolean;
  useMemory: boolean;
  onClose: () => void;
  onDataChanged?: () => void;
}

export default function DailyBriefingModal({
  open,
  initialTab,
  timezone,
  dateKey,
  aiReady,
  useMemory,
  onClose,
  onDataChanged,
}: DailyBriefingModalProps) {
  const [tab, setTab] = useState<BriefingTab>(initialTab);
  const [morning, setMorning] = useState<MorningBriefReport | null>(null);
  const [morningLoading, setMorningLoading] = useState(false);
  const [morningError, setMorningError] = useState<string | null>(null);
  const [completingTodoId, setCompletingTodoId] = useState<string | null>(null);

  const [evening, setEvening] = useState<EveningDiaryDraftResult | null>(null);
  const [eveningLoading, setEveningLoading] = useState(false);
  const [eveningError, setEveningError] = useState<string | null>(null);
  const [draftText, setDraftText] = useState('');
  const [reflectionText, setReflectionText] = useState('');
  const [savingAction, setSavingAction] = useState<'draft' | 'confirm' | 'append' | null>(null);
  const [saveSuccess, setSaveSuccess] = useState<{ mode: 'draft' | 'confirmed'; dateKey: string } | null>(null);

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setSaveSuccess(null);
      setEveningError(null);
      setMorningError(null);
    }
  }, [open, initialTab]);

  const loadMorning = useCallback(async () => {
    setMorningLoading(true);
    setMorningError(null);
    try {
      const res = await api.getMorningBrief(timezone);
      setMorning(res);
    } catch (err) {
      setMorningError(err instanceof Error ? err.message : '加载每日早报失败');
    } finally {
      setMorningLoading(false);
    }
  }, [timezone]);

  const loadEvening = useCallback(
    async (useAi: boolean) => {
      setEveningLoading(true);
      setEveningError(null);
      setSaveSuccess(null);
      try {
        const res = await api.generateEveningDiaryDraft({
          ...(dateKey ? { dateKey } : {}),
          timezone,
          useAi,
          useMemory,
        });
        setEvening(res);
        setDraftText(res.bodyMarkdown);
      } catch (err) {
        setEveningError(err instanceof Error ? err.message : '生成晚间日记草稿失败');
      } finally {
        setEveningLoading(false);
      }
    },
    [dateKey, timezone, useMemory],
  );

  useEffect(() => {
    if (!open) return;
    if (tab === 'morning') {
      void loadMorning();
    } else if (!evening || (dateKey && evening.dateKey !== dateKey)) {
      // 默认先用纯本地毫秒出草稿（0 延迟不卡用户），若 AI 已配置则一键可切换 AI 润色
      void loadEvening(false);
    }
  }, [open, tab, loadMorning, loadEvening, evening, dateKey]);

  async function handleCompleteTodo(todo: TodayTodoItem) {
    if (completingTodoId) return;
    setCompletingTodoId(todo.id);
    try {
      const detail = await api.getAttempt(todo.id);
      await api.updateAttempt(todo.id, {
        state: 'done',
        revision: detail.attempt.revision,
        futureScheduleAction: 'keep',
      });
      await loadMorning();
      onDataChanged?.();
    } catch {
      /* 失败不伪造成功 */
    } finally {
      setCompletingTodoId(null);
    }
  }

  async function handleSaveEveningDiary(mode: 'draft' | 'confirm' | 'append') {
    if (!evening || savingAction) return;
    const body = draftText.trim();
    if (!body) {
      setEveningError('日记内容不能为空。');
      return;
    }
    setSavingAction(mode);
    setEveningError(null);
    try {
      const finalBody =
        mode === 'append' && evening.existingDiary?.bodyMarkdown?.trim()
          ? `${evening.existingDiary.bodyMarkdown.trim()}\n\n---\n\n${body}`
          : body;
      const origin = evening.generatedBy === 'ai_assisted' ? 'ai_assisted_edited' : 'manual';
      const payload = {
        bodyMarkdown: finalBody,
        timezone: evening.timezone,
        userReflection: reflectionText.trim(),
        origin: origin as 'manual' | 'ai_assisted_edited',
        sources: evening.sources.map((s) => ({
          sourceRef: s.sourceRef,
          title: s.title,
          excerptSnapshot: s.excerptSnapshot,
          href: s.href,
          epistemicKind: s.epistemicKind,
        })),
        expectedLockVersion: evening.existingDiary?.lockVersion,
        operationId: newOperationId(),
      };

      if (mode === 'draft') {
        await api.saveDiaryDraft(evening.dateKey, payload);
        setSaveSuccess({ mode: 'draft', dateKey: evening.dateKey });
      } else {
        await api.confirmDiary(evening.dateKey, {
          ...payload,
          note: mode === 'append' ? '晚间汇总追加确认' : '晚间汇总确认入库',
        });
        setSaveSuccess({ mode: 'confirmed', dateKey: evening.dateKey });
      }
      onDataChanged?.();
    } catch (err) {
      setEveningError(err instanceof Error ? err.message : '保存成长日记失败，请重试');
    } finally {
      setSavingAction(null);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={tab === 'morning' ? '每日早报 · 今日聚焦' : '晚间自动汇总 · 成长日记草稿'}
      width={680}
    >
      <div className={styles.wrap} data-testid="daily-briefing-modal">
        <p className={styles.countsLine} style={{ margin: 0 }}>
          {tab === 'morning'
            ? '纯本地实时汇总今日优先事项、已排日程与近 24 小时新念头'
            : '汇总当日真实记录生成草稿，经你修改并确认后才会正式写入成长日记'}
        </p>
        <div className={styles.tabBar} role="tablist" aria-label="每日简报模式">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'morning'}
            className={`${styles.tabBtn} ${tab === 'morning' ? styles.tabBtnActive : ''}`}
            onClick={() => setTab('morning')}
            data-testid="briefing-tab-morning"
          >
            ☀️ 每日早报
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'evening'}
            className={`${styles.tabBtn} ${tab === 'evening' ? styles.tabBtnActive : ''}`}
            onClick={() => setTab('evening')}
            data-testid="briefing-tab-evening"
          >
            🌙 晚间日记草稿
          </button>
        </div>

        {/* ===================== TAB 1: 每日早报 ===================== */}
        {tab === 'morning' && (
          <div className={styles.pane} data-testid="briefing-morning-pane">
            {morningLoading && !morning && <Spinner label="正在整理今日早报…" />}
            {morningError && <div className={styles.errorBox}>{morningError}</div>}

            {morning && (
              <>
                <div className={styles.heroCard}>
                  <div className={styles.heroTop}>
                    <span className={styles.greeting}>
                      {morning.greeting} · {morning.dateKey} {morning.weekday}
                    </span>
                    <span className={styles.timeBadge}>{morning.localTime}</span>
                  </div>
                  <p className={styles.headline}>{morning.focusHeadline}</p>
                  <div className={styles.statRow}>
                    <span>日程 {morning.counts.schedules}</span>
                    <span>P0 优先 {morning.counts.p0Todos}</span>
                    <span>待推进 {morning.counts.todos}</span>
                    {morning.yesterdayOpenCount > 0 && (
                      <span>前期待续 {morning.yesterdayOpenCount}</span>
                    )}
                  </div>
                </div>

                <section className={styles.section}>
                  <div className={styles.secHead}>
                    <h4>今日优先推进</h4>
                    <Link to="/schedule" className={styles.secLink} onClick={onClose}>
                      打开日程表 →
                    </Link>
                  </div>
                  {morning.topPriorities.length === 0 ? (
                    <p className={styles.empty}>暂无待推进事项，可在首页和 AI 伙伴聊聊今天想做的事并生成今日时段规划。</p>
                  ) : (
                    <div className={styles.todoList}>
                      {morning.topPriorities.map((todo) => (
                        <div key={todo.id} className={styles.todoRow}>
                          <button
                            type="button"
                            className={styles.checkBtn}
                            disabled={completingTodoId === todo.id}
                            onClick={() => void handleCompleteTodo(todo)}
                            title="标记完成"
                          >
                            {completingTodoId === todo.id ? '…' : '○'}
                          </button>
                          <span className={`${styles.priTag} ${styles[`pri${todo.priority}`]}`}>
                            {todo.priority}
                          </span>
                          <span className={styles.bucketTag}>
                            {TIME_BUCKET_LABEL[todo.bucket].slice(0, 2)}
                          </span>
                          <span className={styles.todoTitle}>{todo.cleanTitle}</span>
                          {todo.scheduledStartTime && (
                            <span className={styles.todoTime}>{todo.scheduledStartTime}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {morning.schedules.length > 0 && (
                  <section className={styles.section}>
                    <div className={styles.secHead}>
                      <h4>今日已排日程</h4>
                    </div>
                    <div className={styles.schedList}>
                      {morning.schedules.map((s) => (
                        <div key={s.id} className={styles.schedRow}>
                          <span className={styles.schedTime}>
                            {s.startTime}-{s.endTime}
                          </span>
                          <span className={styles.schedTitle}>{s.title}</span>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {morning.recentCaptures.length > 0 && (
                  <section className={styles.section}>
                    <div className={styles.secHead}>
                      <h4>近 24 小时新念头</h4>
                      <Link to="/search" className={styles.secLink} onClick={onClose}>
                        全文检索 →
                      </Link>
                    </div>
                    <ul className={styles.captureList}>
                      {morning.recentCaptures.map((c) => (
                        <li key={c.id}>
                          <Link
                            to={`/capture/${encodeURIComponent(c.id)}`}
                            className={styles.captureLink}
                            onClick={onClose}
                          >
                            {c.excerpt}
                          </Link>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                <div className={styles.bottomRow}>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    onClick={() => setTab('evening')}
                  >
                    切换查看今日晚间日记草稿 →
                  </button>
                  <button type="button" className={styles.primaryBtn} onClick={onClose}>
                    开始今天的工作
                  </button>
                </div>
              </>
            )}
          </div>
        )}

        {/* ===================== TAB 2: 晚间自动汇总日记草稿 ===================== */}
        {tab === 'evening' && (
          <div className={styles.pane} data-testid="briefing-evening-pane">
            <div className={styles.eveningToolbar}>
              <div className={styles.eveningMeta}>
                {evening ? (
                  <>
                    <span className={styles.modeTag}>
                      {evening.generatedBy === 'ai_assisted'
                        ? `AI 客观整理${evening.aiModelLabel ? ` · ${evening.aiModelLabel}` : ''}`
                        : '纯本地确定性汇总'}
                    </span>
                    <span className={styles.countsLine}>
                      依据今日：念头 {evening.counts.captures} · 完成实践 {evening.counts.completedAttempts} ·
                      推进中 {evening.counts.activeAttempts} · 经验 {evening.counts.experiences} ·
                      资料 {evening.counts.resources} · 日程 {evening.counts.schedules}
                    </span>
                  </>
                ) : (
                  <span className={styles.countsLine}>正在汇总今日本地记录…</span>
                )}
              </div>

              <div className={styles.regenBtns}>
                <button
                  type="button"
                  className={styles.smallBtn}
                  disabled={eveningLoading}
                  onClick={() => void loadEvening(false)}
                >
                  本地刷新
                </button>
                <button
                  type="button"
                  className={styles.smallBtn}
                  disabled={eveningLoading || !aiReady}
                  title={aiReady ? '调用 AI 对今日记录做客观归纳润色（仅生成草稿，不编造事实）' : '请先在设置中配置并启用 AI 模型'}
                  onClick={() => void loadEvening(true)}
                  data-testid="briefing-evening-ai-btn"
                >
                  {eveningLoading ? '整理中…' : 'AI 辅助润色'}
                </button>
              </div>
            </div>

            {eveningLoading && <Spinner label="正在汇总今日念头、实践、经验与日程…" />}
            {eveningError && <div className={styles.errorBox}>{eveningError}</div>}
            {evening?.aiFallbackReason && (
              <div className={styles.infoNote}>{evening.aiFallbackReason}</div>
            )}

            {evening?.existingDiary?.status === 'user_confirmed' && (
              <div className={styles.warnNote}>
                今天（{evening.dateKey}）已有一份正式确认的成长日记（v{evening.existingDiary.revision}）。为避免覆盖你之前写下的文字，建议使用下方「追加并确认」或「仅存草稿」。
              </div>
            )}

            {evening && (
              <>
                <label className={styles.fieldLabel}>
                  <span>成长日记草稿（可直接编辑，仅在你点击确认后正式入库）</span>
                  <textarea
                    className={styles.editor}
                    rows={12}
                    value={draftText}
                    onChange={(e) => setDraftText(e.target.value)}
                    data-testid="briefing-evening-editor"
                  />
                </label>

                <label className={styles.fieldLabel}>
                  <span>一句话个人感受 / 备注（可选，纯属你自己的记录）</span>
                  <input
                    type="text"
                    className={styles.reflectionInput}
                    value={reflectionText}
                    onChange={(e) => setReflectionText(e.target.value)}
                    placeholder="例如：今天把最难的联调卡点打通了，明天继续推进下一步。"
                  />
                </label>

                {saveSuccess && (
                  <div className={styles.successBox} role="status" data-testid="briefing-evening-saved">
                    <span>
                      {saveSuccess.mode === 'confirmed'
                        ? `✓ 已正式确认存入 ${saveSuccess.dateKey} 成长日记！`
                        : `✓ 已保存为 ${saveSuccess.dateKey} 日记草稿（待确认）。`}
                    </span>
                    <Link to="/diary" className={styles.secLink} onClick={onClose}>
                      前往成长日记查看 →
                    </Link>
                  </div>
                )}

                <div className={styles.bottomRow}>
                  <button
                    type="button"
                    className={styles.secondaryBtn}
                    disabled={savingAction !== null || !draftText.trim()}
                    onClick={() => void handleSaveEveningDiary('draft')}
                    data-testid="briefing-evening-save-draft"
                  >
                    {savingAction === 'draft' ? '保存草稿中…' : '先存为草稿'}
                  </button>

                  <div className={styles.confirmGroup}>
                    {evening.existingDiary?.status === 'user_confirmed' ? (
                      <button
                        type="button"
                        className={styles.primaryBtn}
                        disabled={savingAction !== null || !draftText.trim()}
                        onClick={() => void handleSaveEveningDiary('append')}
                        data-testid="briefing-evening-append-confirm"
                      >
                        {savingAction === 'append' ? '追加确认中…' : '追加到今日日记并确认'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className={styles.primaryBtn}
                        disabled={savingAction !== null || !draftText.trim()}
                        onClick={() => void handleSaveEveningDiary('confirm')}
                        data-testid="briefing-evening-confirm"
                      >
                        {savingAction === 'confirm' ? '确认入库中…' : '确认存入成长日记'}
                      </button>
                    )}
                  </div>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
