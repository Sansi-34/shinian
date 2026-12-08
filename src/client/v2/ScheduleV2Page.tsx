// 拾念 V2 · 统一智能日程与计划协调工作空间（/schedule）
// 默认主视图：周视图；同时提供日视图、月视图、今日安排、计划关联入口、
// 手动新增/动态调整对比确认、AI 日程协调与虚线预览、以及诚实标注待接入状态的课程表导入入口。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import api, { ApiError } from '../api';
import type { AiConfig, PracticeAttempt, ScheduleBlock, WorkspacePlan } from '../types';
import { getAiConfigStatus, newOperationId, workspacePlanErrorText } from '../types';
import {
  addDaysToDateKey,
  DISPLAY_TIMEZONES,
  formatDateKeyLabel,
  formatFullDate,
  formatScheduleTimeRange,
  formatWeekRangeLabel,
  isCrossDaySchedule,
  parseDateKey,
  sortSchedules,
  startOfWeekDateKey,
  timeInTimezone,
  todayDateKey,
  useDisplayTimezone,
  weekDateKeys,
  weekdayLabel,
} from '../scheduleTime';
import V2Shell from './V2Shell';
import Module from './ui/Module';
import Pill from './ui/Pill';
import Button from './ui/Button';
import Segment from './ui/Segment';
import Spinner from './ui/Spinner';
import DateField from './ui/DateField';
import ScheduleCreateModal from './schedule/ScheduleCreateModal';
import ScheduleAdjustModal from './schedule/ScheduleAdjustModal';
import CourseImportModal from './schedule/CourseImportModal';
import { useLongTermMemoryEnabled } from './preferences';
import {
  buildMonthGrid,
  buildScheduleAiSummary,
  computeFreeSlotCandidates,
  enrichSchedules,
  findLocalOverlaps,
  scheduleCoveredDates,
  type EnrichedSchedule,
  type FreeSlotCandidate,
} from './schedule/scheduleCoordination';
import './shared.css';
import styles from './ScheduleV2Page.module.css';

type CalendarView = 'week' | 'day' | 'month';

function errText(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    return workspacePlanErrorText(e.body?.error, e.body?.message || fallback);
  }
  const anyErr = e as { status?: number; body?: { message?: string }; message?: string };
  if (anyErr?.body?.message) return anyErr.body.message;
  if (anyErr?.status === 0 || anyErr?.message === 'Failed to fetch') {
    return '网络连接失败，请检查服务是否在运行后重试。';
  }
  return fallback;
}

export default function ScheduleV2Page() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [timezone, setTimezone] = useDisplayTimezone();
  const [longTermMemoryEnabled] = useLongTermMemoryEnabled();
  const today = todayDateKey(timezone);

  const [view, setView] = useState<CalendarView>('week');
  const [anchorDate, setAnchorDate] = useState<string>(today);
  const [schedules, setSchedules] = useState<ScheduleBlock[]>([]);
  const [todaySchedules, setTodaySchedules] = useState<ScheduleBlock[]>([]);
  const [plans, setPlans] = useState<WorkspacePlan[]>([]);
  const [practices, setPractices] = useState<PracticeAttempt[]>([]);
  const [aiConfig, setAiConfig] = useState<AiConfig | null | undefined>(undefined);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 弹窗状态
  const [createModal, setCreateModal] = useState<{
    open: boolean;
    date?: string;
    planId?: string;
  }>({ open: false });
  const [adjustTarget, setAdjustTarget] = useState<EnrichedSchedule | null>(null);
  const [courseModalOpen, setCourseModalOpen] = useState(false);

  // AI 日程协调面板状态
  const [aiOpen, setAiOpen] = useState(Boolean(searchParams.get('ask')));
  const [aiInput, setAiInput] = useState(searchParams.get('ask') ?? '');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiReply, setAiReply] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [proposals, setProposals] = useState<FreeSlotCandidate[]>([]);
  const [deferredProposals, setDeferredProposals] = useState<FreeSlotCandidate[]>([]);
  const [confirmingProposals, setConfirmingProposals] = useState(false);
  const aiAbortRef = useRef<AbortController | null>(null);

  // 计算当前视图查询窗口（始终 <= 42 天，满足 <= 62 天后端契约）
  const rangeMeta = useMemo(() => {
    if (view === 'day') {
      return {
        from: anchorDate,
        to: addDaysToDateKey(anchorDate, 1),
        label: formatFullDate(anchorDate),
        weekKeys: [anchorDate],
        monthGrid: null,
      };
    }
    if (view === 'month') {
      const parsed = parseDateKey(anchorDate) ?? parseDateKey(today)!;
      const grid = buildMonthGrid(parsed.year, parsed.month);
      return {
        from: grid.fromDate,
        to: grid.toDateExclusive,
        label: grid.label,
        weekKeys: grid.cells.map((c) => c.dateKey),
        monthGrid: grid,
      };
    }
    const wkStart = startOfWeekDateKey(anchorDate);
    const keys = weekDateKeys(wkStart);
    return {
      from: keys[0],
      to: addDaysToDateKey(keys[6], 1),
      label: formatWeekRangeLabel(wkStart),
      weekKeys: keys,
      monthGrid: null,
    };
  }, [view, anchorDate, today]);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const [rangeRes, todayRes, planRes, pracRes, aiRes] = await Promise.all([
        api.listSchedules({ from: rangeMeta.from, to: rangeMeta.to, timezone }),
        api.listSchedules({ from: today, to: addDaysToDateKey(today, 1), timezone }),
        api.listPlans({ status: 'active', limit: 30 }).catch(() => ({ items: [] as WorkspacePlan[] })),
        api.listPractices({ limit: 100 }).catch(() => ({ items: [] as PracticeAttempt[] })),
        api.getAiSettings().catch(() => ({ config: null as AiConfig | null })),
      ]);
      setSchedules(sortSchedules(rangeRes.schedules ?? []));
      setTodaySchedules(sortSchedules(todayRes.schedules ?? []));
      setPlans(planRes.items ?? []);
      setPractices(pracRes.items ?? []);
      setAiConfig(aiRes.config ?? null);
    } catch (e) {
      setError(errText(e, '日程加载失败，请重试。'));
    } finally {
      if (!silent) setLoading(false);
    }
  }, [rangeMeta.from, rangeMeta.to, timezone, today]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => () => aiAbortRef.current?.abort(), []);

  // 如果从 URL 带入 ?ask=... 则打开协调面板并清掉 query
  useEffect(() => {
    const q = searchParams.get('ask');
    if (q) {
      setAiOpen(true);
      setAiInput(q);
      const next = new URLSearchParams(searchParams);
      next.delete('ask');
      setSearchParams(next, { replace: true });
    }
  }, [searchParams, setSearchParams]);

  const enriched = useMemo(
    () => enrichSchedules(schedules, practices, plans),
    [schedules, practices, plans]
  );

  const enrichedToday = useMemo(
    () => enrichSchedules(todaySchedules, practices, plans),
    [todaySchedules, practices, plans]
  );

  // 按覆盖日期归组真实日程
  const schedulesByDay = useMemo(() => {
    const map = new Map<string, EnrichedSchedule[]>();
    for (const s of enriched) {
      for (const day of scheduleCoveredDates(s, timezone)) {
        const list = map.get(day) ?? [];
        list.push(s);
        map.set(day, list);
      }
    }
    return map;
  }, [enriched, timezone]);

  // 按日期归组未确认的虚线预览建议
  const previewsByDay = useMemo(() => {
    const map = new Map<string, FreeSlotCandidate[]>();
    for (const p of proposals) {
      if (!p.accepted) continue;
      const list = map.get(p.date) ?? [];
      list.push(p);
      map.set(p.date, list);
    }
    return map;
  }, [proposals]);

  const aiStatus = aiConfig === undefined ? 'loading' : getAiConfigStatus(aiConfig);
  const aiUnavailable = aiStatus === 'unconfigured' || aiStatus === 'disabled';

  function shiftAnchor(delta: -1 | 1) {
    if (view === 'day') {
      setAnchorDate((d) => addDaysToDateKey(d, delta));
    } else if (view === 'week') {
      setAnchorDate((d) => addDaysToDateKey(d, delta * 7));
    } else {
      const parsed = parseDateKey(anchorDate) ?? parseDateKey(today)!;
      const target = new Date(Date.UTC(parsed.year, parsed.month - 1 + delta, 1));
      setAnchorDate(
        `${target.getUTCFullYear()}-${String(target.getUTCMonth() + 1).padStart(2, '0')}-01`
      );
    }
  }

  /** 生成基于本周真实日程的客观空闲预览时段 +（若 AI 可用）请求真实 AI 协调分析 */
  async function handleRunAiCoordination(overridePrompt?: string) {
    const prompt = (overridePrompt ?? aiInput).trim() || '帮我看看这周什么时候适合推进我的计划。';
    setAiInput(prompt);
    setAiOpen(true);
    setAiError(null);
    setNotice(null);

    // 1) 无论 AI 是否配置，先客观根据本周真实日程算出无冲突候选空档（绝不填满所有空闲）
    const weekKeys =
      view === 'week'
        ? rangeMeta.weekKeys
        : weekDateKeys(startOfWeekDateKey(anchorDate));
    const matchedPlan = plans.find((p) => {
      const titleLower = p.content.title.toLowerCase();
      const promptLower = prompt.toLowerCase();
      // 提取英文/数字词或中文核心片段匹配（例如 STM32）
      const tokens = titleLower.match(/[a-z0-9]{2,}|[\u4e00-\u9fa5]{2,}/g) ?? [];
      return tokens.some((tok) => tok.length >= 2 && promptLower.includes(tok));
    });
    const defaultTitle =
      matchedPlan?.content.steps[0]?.title ??
      (prompt.length <= 24 ? prompt.replace(/[？?。！!]/g, '') : '计划专注时段');
    const candidates = computeFreeSlotCandidates({
      dateKeys: weekKeys,
      schedules,
      timezone,
      durationMinutes: matchedPlan?.content.steps[0]?.estimatedMinutes ?? 45,
      defaultTitle,
      minDateKey: today,
      maxCandidates: 3,
    }).map((c) => ({
      ...c,
      planId: matchedPlan?.id ?? null,
      planStepId: matchedPlan?.content.steps[0]?.id ?? null,
    }));
    setProposals(candidates);

    if (aiUnavailable) {
      setAiReply(null);
      return;
    }

    // 2) AI 已配置：真实调用 POST /api/ai/respond（mode: 'discuss'）做本周时间协调分析
    aiAbortRef.current?.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;
    setAiLoading(true);
    try {
      const summary = buildScheduleAiSummary(enriched, plans, weekKeys, timezone);
      const res = await api.aiRespond(
        {
          mode: 'discuss',
          useMemory: longTermMemoryEnabled,
          input:
            `请根据我本周的真实日程与正式计划，用温和、克制的口吻回答我的时间协调请求（不强行塞满空闲、不虚构我未提供的课程）：\n` +
            `我的请求：${prompt}\n\n${summary}`,
        },
        controller.signal
      );
      setAiReply(res.answer);
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') {
        setAiError('已取消本次 AI 协调分析，下方客观空闲时段预览仍可按需使用。');
      } else {
        setAiError(errText(e, 'AI 协调分析失败，你可以重试或直接使用下方真实空闲时段预览。'));
      }
    } finally {
      if (aiAbortRef.current === controller) aiAbortRef.current = null;
      setAiLoading(false);
    }
  }

  /** 用户显式确认将勾选的预览建议写入真实服务端日程 */
  async function handleConfirmProposals() {
    const selected = proposals.filter((p) => p.accepted);
    if (selected.length === 0 || confirmingProposals) return;
    setConfirmingProposals(true);
    setAiError(null);
    let createdCount = 0;
    const newlyCreated: ScheduleBlock[] = [];
    const remaining: FreeSlotCandidate[] = [];
    let firstErr: string | null = null;

    for (const item of selected) {
      const title = item.title.trim() || '日程安排';
      try {
        const plan = item.planId ? plans.find((p) => p.id === item.planId) : null;
        const step = plan && item.planStepId
          ? plan.content.steps.find((s) => s.id === item.planStepId)
          : null;
        const createdAttempt = await api.createPractice({
          operationId: newOperationId(),
          step: title,
          topicId: plan?.topicId ?? undefined,
          planStep:
            plan && step
              ? { planId: plan.id, stepId: step.id, revision: plan.revision }
              : undefined,
          state: 'todo',
        });
        const schedRes = await api.createSchedule(createdAttempt.attempt.id, {
          date: item.date,
          endDate: item.date,
          startTime: item.startTime,
          endTime: item.endTime,
          timezone,
          note: plan ? `计划《${plan.content.title}》` : item.basis.slice(0, 120),
          confirmOverlap: false,
          conflictToken: null,
          expectedConflictIds: [],
          operationId: newOperationId(),
        });
        newlyCreated.push(schedRes.schedule);
        createdCount += 1;
      } catch (e) {
        remaining.push(item);
        if (!firstErr) {
          if (e instanceof ApiError && e.status === 409 && e.body?.error === 'schedule_conflict') {
            firstErr = `「${title}」（${item.date} ${item.startTime}–${item.endTime}）与已有日程冲突，请修改时间后再确认。`;
          } else {
            firstErr = errText(e, `写入「${title}」失败，请重试。`);
          }
        }
      }
    }

    setConfirmingProposals(false);
    if (createdCount > 0) {
      setSchedules((prev) => sortSchedules([...prev, ...newlyCreated]));
      setNotice(`已正式写入 ${createdCount} 条日程安排。`);
      void load(true);
    }
    if (remaining.length > 0) {
      setProposals(remaining);
      setAiError(firstErr);
    } else {
      setProposals([]);
    }
  }

  const selectedProposalCount = proposals.filter((p) => p.accepted).length;
  const planRelatedCount = enriched.filter((s) => s.category === 'plan').length;

  const leftPanel = (
    <>
      <Module title="今日安排" count={enrichedToday.length}>
        {enrichedToday.length === 0 ? (
          <p className="v2-groupNote" style={{ margin: 0 }}>
            今天还没有安排，可以自由留白，或随时新增一条。
          </p>
        ) : (
          enrichedToday.map((s) => (
            <button
              key={s.id}
              type="button"
              className="v2-leftItem v2-leftBtn"
              onClick={() => setAdjustTarget(s)}
            >
              <span className="v2-leftTitle">{s.attempt?.step ?? s.note ?? '日程安排'}</span>
              <span className="v2-leftMeta">
                {timeInTimezone(s.startsAt, timezone)}–{timeInTimezone(s.endsAt, timezone)} ·{' '}
                {s.category === 'plan' ? '计划安排' : '个人日程'}
              </span>
            </button>
          ))
        )}
      </Module>

      <Module title="进行中的计划" count={plans.length}>
        {plans.length === 0 ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <p className="v2-groupNote" style={{ margin: 0 }}>
              暂无进行中的正式计划。
            </p>
            <Link to="/plans" className="v2-miniBtn">
              前往规划工作台 →
            </Link>
          </div>
        ) : (
          plans.map((p) => (
            <div
              key={p.id}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                padding: '6px 0',
                borderBottom: '1px solid var(--line)',
              }}
            >
              <Link to={`/plans/${p.id}`} className="v2-leftItem" style={{ padding: '2px 0' }}>
                <span className="v2-leftTitle">{p.content.title}</span>
                <span className="v2-leftMeta">{p.content.steps.length} 步 · 进行中</span>
              </Link>
              <button
                type="button"
                className="v2-miniBtn"
                onClick={() => setCreateModal({ open: true, date: anchorDate, planId: p.id })}
              >
                + 为此计划安排时间
              </button>
            </div>
          ))
        )}
      </Module>

      {deferredProposals.length > 0 && (
        <Module title="暂存的待定建议" count={deferredProposals.length}>
          <p className="v2-groupNote" style={{ margin: '0 0 8px' }}>
            暂存在本页，尚未写入服务端日程。
          </p>
          <Button
            variant="ghost"
            onClick={() => {
              setProposals(deferredProposals);
              setDeferredProposals([]);
              setAiOpen(true);
            }}
          >
            恢复到日历预览（{deferredProposals.length}）
          </Button>
        </Module>
      )}
    </>
  );

  const rightPanel = (
    <>
      <Module title="本期日程概览">
        <div className="v2-groupItem">
          今日安排
          <span>{enrichedToday.length}</span>
        </div>
        <div className="v2-groupItem">
          当前视图合计
          <span>{enriched.length}</span>
        </div>
        <div className="v2-groupItem">
          计划关联安排
          <span>{planRelatedCount}</span>
        </div>
      </Module>

      <Module title="低饱和类型区分">
        <div className={styles.legendList}>
          <div className={styles.legendItem}>
            <span className={`${styles.legendBar} ${styles.legendBarPlan}`} />
            <span>计划安排（关联正式计划）</span>
          </div>
          <div className={styles.legendItem}>
            <span className={`${styles.legendBar} ${styles.legendBarPersonal}`} />
            <span>个人日程（独立行动 / 事项）</span>
          </div>
          <div className={styles.legendItem}>
            <span className={`${styles.legendBar} ${styles.legendBarPreview}`} />
            <span>虚线预览（待确认建议，未落库）</span>
          </div>
          <div className={styles.legendItem}>
            <span className={`${styles.legendBar} ${styles.legendBarCourse}`} />
            <span>课程表（待后端 TASK-004 接口）</span>
          </div>
        </div>
      </Module>

      <Module title="课程表与时区">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <Button
            variant="ghost"
            onClick={() => setCourseModalOpen(true)}
            data-testid="schedule-course-import-btn"
          >
            课程表导入…
          </Button>
          <div className="v2-field">
            <label className="v2-fieldLabel" htmlFor="schedule-tz-select">
              显示时区
            </label>
            <select
              id="schedule-tz-select"
              className="v2-input"
              style={{ width: '100%', maxWidth: 'none' }}
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
            >
              {DISPLAY_TIMEZONES.map((tz) => (
                <option key={tz.value} value={tz.value}>
                  {tz.label}
                </option>
              ))}
            </select>
          </div>
          <p className="v2-groupNote" style={{ margin: 0 }}>
            日程是温和的时间占位，不自动修改实践状态，也不计算虚假效率评分。
          </p>
        </div>
      </Module>
    </>
  );

  return (
    <V2Shell
      left={leftPanel}
      right={rightPanel}
      leftTitle="今日与计划"
      leftCount={enrichedToday.length}
      rightTitle="日程工具"
      statusLeft={`日程空间 · ${rangeMeta.label} · 共 ${enriched.length} 项安排`}
      statusRight={<span>{timezone}</span>}
      mobileTopRight={
        <Button
          variant="primary"
          onClick={() => setCreateModal({ open: true, date: anchorDate })}
        >
          + 新增
        </Button>
      }
    >
      <div className={styles.pageWrap} data-testid="schedule-workspace">
        {/* 顶部工具条 */}
        <div className={styles.topBar}>
          <div className={styles.topLeft}>
            <Segment<CalendarView>
              ariaLabel="切换日程视图"
              value={view}
              onChange={setView}
              items={[
                { value: 'week', label: '周视图' },
                { value: 'day', label: '日视图' },
                { value: 'month', label: '月视图' },
              ]}
            />
          </div>

          <div className={styles.topCenter}>
            <button
              type="button"
              className={styles.navBtn}
              aria-label="上一周期"
              onClick={() => shiftAnchor(-1)}
            >
              ‹
            </button>
            <button
              type="button"
              className={styles.navBtn}
              onClick={() => setAnchorDate(today)}
            >
              今天
            </button>
            <button
              type="button"
              className={styles.navBtn}
              aria-label="下一周期"
              onClick={() => shiftAnchor(1)}
            >
              ›
            </button>
            <span className={styles.rangeTitle} data-testid="schedule-range-title">
              {rangeMeta.label}
            </span>
          </div>

          <div className={styles.topRight}>
            <Button
              variant="ghost"
              onClick={() => setAiOpen((v) => !v)}
              data-testid="schedule-ai-toggle"
            >
              {aiOpen ? '收起协调助手' : 'AI 协调时间'}
            </Button>
            <Button
              variant="primary"
              onClick={() => setCreateModal({ open: true, date: anchorDate })}
              data-testid="schedule-create-open"
            >
              + 新增日程
            </Button>
          </div>
        </div>

        {notice && (
          <div className={styles.noticeStrip} role="status" data-testid="schedule-notice">
            <span>{notice}</span>
            <button type="button" className="v2-miniBtn" onClick={() => setNotice(null)}>
              关闭
            </button>
          </div>
        )}

        {/* AI 日程协调与虚线预览区 */}
        {aiOpen && (
          <section className={styles.aiPanel} data-testid="schedule-ai-panel">
            <div className={styles.aiPanelHead}>
              <div className={styles.aiPanelTitle}>
                <span>AI 时间协调与空隙预览</span>
                <Pill kind="active">预览需确认才写入</Pill>
              </div>
              <span className="v2-muted" style={{ fontSize: 12 }}>
                不自动填满空闲 · 仅确认勾选的建议才落库
              </span>
            </div>

            {aiUnavailable && (
              <div className={styles.noticeStrip} data-testid="schedule-ai-unconfigured">
                <span>
                  {aiStatus === 'disabled'
                    ? '当前 AI 模型已停用；仍可基于本周真实日程自动找出无冲突空闲候选时段。'
                    : '尚未配置 AI 模型；配置后可进行自然语言时间协调，目前仍可使用真实空隙候选预览。'}
                </span>
                <Link to="/settings/ai" className="v2-miniBtn">
                  前往 AI 设置 →
                </Link>
              </div>
            )}

            <div className={styles.aiPromptRow}>
              <input
                type="text"
                className={styles.aiInput}
                value={aiInput}
                placeholder="例如：帮我看看这周什么时候适合学习 STM32。"
                aria-label="向 AI 请求日程协调"
                onChange={(e) => setAiInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void handleRunAiCoordination();
                }}
                data-testid="schedule-ai-input"
              />
              {aiLoading ? (
                <Button variant="ghost" onClick={() => aiAbortRef.current?.abort()}>
                  停止
                </Button>
              ) : (
                <Button
                  variant="primary"
                  onClick={() => void handleRunAiCoordination()}
                  data-testid="schedule-ai-submit"
                >
                  {aiUnavailable ? '查看本周空闲候选' : '分析并生成预览'}
                </Button>
              )}
            </div>

            <div className={styles.quickPromptRow}>
              <button
                type="button"
                className={styles.quickChip}
                onClick={() => void handleRunAiCoordination('帮我看看这周什么时候适合学习 STM32。')}
                data-testid="schedule-ai-sample-stm32"
              >
                “帮我看看这周什么时候适合学习 STM32。”
              </button>
              <button
                type="button"
                className={styles.quickChip}
                onClick={() => void handleRunAiCoordination('这周时间偏紧，帮我挑 1–2 个最轻松的空档推进计划。')}
              >
                “这周时间偏紧，挑 1–2 个轻松空档”
              </button>
            </div>

            {aiLoading && (
              <div className="v2-loading" role="status">
                <Spinner /> 正在结合本周真实日程与计划分析合适时段…
              </div>
            )}

            {aiReply && (
              <div className={styles.aiReplyBox} data-testid="schedule-ai-reply">
                {aiReply}
              </div>
            )}

            {aiError && (
              <div style={{ fontSize: 13, color: 'var(--st-fail)' }} role="alert">
                {aiError}
              </div>
            )}

            {proposals.length > 0 && (
              <div data-testid="schedule-proposal-list">
                <div style={{ fontSize: 12, color: 'var(--ink-3)', marginBottom: 6 }}>
                  以下候选已以<strong>虚线浅色块</strong>预览在周视图中（可编辑时间、部分接受、暂存或拒绝）：
                </div>
                <div className={styles.proposalList}>
                  {proposals.map((item, idx) => {
                    const overlaps = findLocalOverlaps(item, schedules, timezone);
                    return (
                      <div
                        key={item.id}
                        className={`${styles.proposalRow}${!item.accepted ? ' ' + styles.proposalExcluded : ''}`}
                        data-testid={`schedule-proposal-${idx}`}
                      >
                        <input
                          type="checkbox"
                          checked={item.accepted}
                          aria-label={`采纳第 ${idx + 1} 条时间建议`}
                          onChange={(e) =>
                            setProposals((prev) =>
                              prev.map((p) =>
                                p.id === item.id ? { ...p, accepted: e.target.checked } : p
                              )
                            )
                          }
                          style={{ marginTop: 6 }}
                        />
                        <div className={styles.proposalMain}>
                          <div className={styles.proposalFields}>
                            <input
                              type="text"
                              className={styles.proposalTitleInput}
                              value={item.title}
                              aria-label="编辑建议日程内容"
                              onChange={(e) =>
                                setProposals((prev) =>
                                  prev.map((p) =>
                                    p.id === item.id ? { ...p, title: e.target.value } : p
                                  )
                                )
                              }
                            />
                            <DateField
                              dateOnly
                              label="建议日期"
                              timezone={timezone}
                              value={item.date}
                              onChange={(nextDate) =>
                                setProposals((prev) =>
                                  prev.map((p) =>
                                    p.id === item.id ? { ...p, date: nextDate } : p
                                  )
                                )
                              }
                            />
                            <input
                              type="time"
                              className={styles.timeInput}
                              value={item.startTime}
                              onChange={(e) =>
                                setProposals((prev) =>
                                  prev.map((p) =>
                                    p.id === item.id ? { ...p, startTime: e.target.value } : p
                                  )
                                )
                              }
                            />
                            <span className="v2-muted" style={{ fontSize: 12 }}>
                              至
                            </span>
                            <input
                              type="time"
                              className={styles.timeInput}
                              value={item.endTime}
                              onChange={(e) =>
                                setProposals((prev) =>
                                  prev.map((p) =>
                                    p.id === item.id ? { ...p, endTime: e.target.value } : p
                                  )
                                )
                              }
                            />
                          </div>
                          <div className={styles.proposalBasis}>
                            <span>依据：{item.basis}</span>
                            {overlaps.length > 0 ? (
                              <Pill kind="partial">与 {overlaps.length} 条已有日程重叠</Pill>
                            ) : (
                              <Pill kind="done">无时间冲突</Pill>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className={styles.proposalFooter}>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <Button
                      variant="ghost"
                      disabled={confirmingProposals}
                      onClick={() => {
                        setProposals([]);
                        setNotice('已拒绝并清除时间建议预览，未写入任何正式日程。');
                      }}
                      data-testid="schedule-proposal-reject"
                    >
                      拒绝建议
                    </Button>
                    <Button
                      variant="ghost"
                      disabled={confirmingProposals}
                      onClick={() => {
                        setDeferredProposals(proposals);
                        setProposals([]);
                        setNotice('已暂存建议到左侧待定区（尚未写入正式日程）。');
                      }}
                      data-testid="schedule-proposal-defer"
                    >
                      暂存待定
                    </Button>
                  </div>
                  <Button
                    variant="primary"
                    disabled={confirmingProposals || selectedProposalCount === 0}
                    onClick={() => void handleConfirmProposals()}
                    data-testid="schedule-proposal-confirm"
                  >
                    {confirmingProposals
                      ? '正在写入日程…'
                      : `确认写入已选的 ${selectedProposalCount} 条日程`}
                  </Button>
                </div>
              </div>
            )}
          </section>
        )}

        {/* 加载与错误态 */}
        {loading && (
          <div className="v2-loading" role="status">
            <Spinner /> 正在加载日程空间…
          </div>
        )}

        {!loading && error && (
          <div className="v2-err" role="alert">
            {error}{' '}
            <button type="button" className="v2-miniBtn" onClick={() => void load()}>
              重试
            </button>
          </div>
        )}

        {/* 主日历区：周视图（默认）/ 日视图 / 月视图 */}
        {!loading && !error && view === 'week' && (
          <>
            <div className={styles.weekGrid} data-testid="schedule-week-grid">
              {rangeMeta.weekKeys.map((dayKey) => {
                const isToday = dayKey === today;
                const dayEvents = schedulesByDay.get(dayKey) ?? [];
                const dayPreviews = previewsByDay.get(dayKey) ?? [];
                const parsed = parseDateKey(dayKey);

                return (
                  <div
                    key={dayKey}
                    className={`${styles.dayCol}${isToday ? ' ' + styles.dayColToday : ''}`}
                    data-testid={`schedule-day-col-${dayKey}`}
                  >
                    <div className={styles.dayColHead}>
                      <span className={styles.dayWeekLabel}>
                        {isToday ? '今天' : weekdayLabel(dayKey)}
                      </span>
                      <button
                        type="button"
                        className={`${styles.dayNumBtn}${isToday ? ' ' + styles.dayNumToday : ''}`}
                        title={`切换到 ${dayKey} 日视图`}
                        onClick={() => {
                          setAnchorDate(dayKey);
                          setView('day');
                        }}
                      >
                        {parsed ? `${parsed.month}/${parsed.day}` : dayKey}
                      </button>
                    </div>

                    <div className={styles.dayBody}>
                      {dayEvents.length === 0 && dayPreviews.length === 0 && (
                        <div className={styles.dayEmptyDot}>留白</div>
                      )}

                      {dayEvents.map((ev) => (
                        <div
                          key={ev.id}
                          className={`${styles.eventItem} ${
                            ev.category === 'plan' ? styles.eventPlan : styles.eventPersonal
                          }`}
                          onClick={(e) => {
                            if ((e.target as HTMLElement).closest('a')) return;
                            setAdjustTarget(ev);
                          }}
                          data-testid="schedule-event-item"
                        >
                          <span className={styles.eventTime}>
                            <span>{formatScheduleTimeRange(ev, timezone)}</span>
                            <button
                              type="button"
                              className={styles.eventAdjustBtn}
                              onClick={(e) => {
                                e.stopPropagation();
                                setAdjustTarget(ev);
                              }}
                              data-testid="schedule-event-adjust"
                            >
                              {isCrossDaySchedule(ev, timezone) ? '跨日 · 调整' : '调整'}
                            </button>
                          </span>
                          {ev.attemptId ? (
                            <Link to={`/attempt/${ev.attemptId}`} className={styles.eventTitle}>
                              {ev.attempt?.step ?? ev.note ?? '日程安排'}
                            </Link>
                          ) : (
                            <span className={styles.eventTitle}>
                              {ev.attempt?.step ?? ev.note ?? '日程安排'}
                            </span>
                          )}
                          <span className={styles.eventMeta}>
                            {ev.planTitle ? `计划 · ${ev.planTitle}` : ev.category === 'plan' ? '计划安排' : '个人日程'}
                          </span>
                        </div>
                      ))}

                      {dayPreviews.map((pv) => (
                        <div
                          key={pv.id}
                          className={`${styles.eventItem} ${styles.eventPreview}`}
                          data-testid="schedule-preview-block"
                        >
                          <span className={styles.eventTime}>
                            <span>
                              {pv.startTime}–{pv.endTime}
                            </span>
                            <span>建议预览</span>
                          </span>
                          <span className={styles.eventTitle}>{pv.title}</span>
                          <span className={styles.eventMeta}>未确认 · 点击上方确认写入</span>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            {enriched.length === 0 && proposals.length === 0 && (
              <div className="v2-empty" style={{ padding: '24px 16px' }} data-testid="schedule-empty-hint">
                <p style={{ margin: '0 0 10px' }}>
                  这一周还没有安排。可以保持轻松留白，或点击「+ 新增日程」/「AI 协调时间」按需安排。
                </p>
                <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
                  <Button
                    variant="primary"
                    onClick={() => setCreateModal({ open: true, date: today })}
                  >
                    + 新增一条日程
                  </Button>
                  <Button variant="ghost" onClick={() => setAiOpen(true)}>
                    请 AI 看看本周空档
                  </Button>
                </div>
              </div>
            )}
          </>
        )}

        {!loading && !error && view === 'day' && (
          <div data-testid="schedule-day-view">
            {(schedulesByDay.get(anchorDate) ?? []).length === 0 &&
            (previewsByDay.get(anchorDate) ?? []).length === 0 ? (
              <div className="v2-empty">
                <p>{formatDateKeyLabel(anchorDate)} 暂无安排。</p>
                <Button
                  variant="primary"
                  onClick={() => setCreateModal({ open: true, date: anchorDate })}
                >
                  + 在这一天新增日程
                </Button>
              </div>
            ) : (
              <div className={styles.dayList}>
                {(schedulesByDay.get(anchorDate) ?? []).map((ev) => (
                  <div key={ev.id} className={styles.dayRow}>
                    <div className={styles.dayRowLeft}>
                      <span className={styles.dayRowTime}>
                        {formatScheduleTimeRange(ev, timezone)}
                      </span>
                      <div className={styles.dayRowBody}>
                        <div className={styles.dayRowTitle}>
                          <span>{ev.attempt?.step ?? ev.note ?? '日程安排'}</span>
                          <Pill kind={ev.category === 'plan' ? 'active' : 'idle'}>
                            {ev.category === 'plan' ? '计划安排' : '个人日程'}
                          </Pill>
                        </div>
                        <div className={styles.dayRowSub}>
                          {ev.planTitle && <span>所属计划：《{ev.planTitle}》 · </span>}
                          {ev.note || '无备注'}
                        </div>
                      </div>
                    </div>
                    <div className={styles.dayRowActions}>
                      <button
                        type="button"
                        className="v2-miniBtn"
                        onClick={() => setAdjustTarget(ev)}
                      >
                        调整时间
                      </button>
                      {ev.attemptId && (
                        <Link to={`/attempt/${ev.attemptId}`} className="v2-miniBtn">
                          打开行动 →
                        </Link>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {!loading && !error && view === 'month' && rangeMeta.monthGrid && (
          <div data-testid="schedule-month-view">
            <div className={styles.monthHead}>
              {['周一', '周二', '周三', '周四', '周五', '周六', '周日'].map((w) => (
                <div key={w}>{w}</div>
              ))}
            </div>
            <div className={styles.monthGrid}>
              {rangeMeta.monthGrid.cells.map((cell) => {
                const list = schedulesByDay.get(cell.dateKey) ?? [];
                const isToday = cell.dateKey === today;
                return (
                  <div
                    key={cell.dateKey}
                    className={`${styles.monthCell}${!cell.inMonth ? ' ' + styles.monthCellOut : ''}`}
                  >
                    <button
                      type="button"
                      className={`${styles.dayNumBtn}${isToday ? ' ' + styles.dayNumToday : ''}`}
                      style={{ alignSelf: 'flex-start' }}
                      onClick={() => {
                        setAnchorDate(cell.dateKey);
                        setView('day');
                      }}
                    >
                      {cell.dayNum}
                    </button>
                    {list.slice(0, 3).map((ev) => (
                      <button
                        key={ev.id}
                        type="button"
                        className={`${styles.monthEventDot}${
                          ev.category === 'plan' ? ' ' + styles.monthEventPlan : ''
                        }`}
                        onClick={() => setAdjustTarget(ev)}
                      >
                        {timeInTimezone(ev.startsAt, timezone)}{' '}
                        {ev.attempt?.step ?? ev.note ?? '日程'}
                      </button>
                    ))}
                    {list.length > 3 && (
                      <span className="v2-muted" style={{ fontSize: 10 }}>
                        +{list.length - 3} 项
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* 手动新增日程弹窗 */}
      <ScheduleCreateModal
        open={createModal.open}
        onClose={() => setCreateModal({ open: false })}
        timezone={timezone}
        plans={plans}
        initialDate={createModal.date}
        initialPlanId={createModal.planId}
        onCreated={(created) => {
          setCreateModal({ open: false });
          setSchedules((prev) => sortSchedules([...prev, created]));
          setNotice(`已保存日程：${created.attempt?.step ?? created.note ?? '新安排'}。`);
          void load(true);
        }}
      />

      {/* 动态调整对比与确认弹窗 */}
      <ScheduleAdjustModal
        schedule={adjustTarget}
        allSchedules={schedules}
        timezone={timezone}
        onClose={() => setAdjustTarget(null)}
        onUpdated={(updated) => {
          setAdjustTarget(null);
          setSchedules((prev) =>
            sortSchedules(prev.map((s) => (s.id === updated.id ? updated : s)))
          );
          setNotice('已确认并更新这条日程安排。');
          void load(true);
        }}
        onCancelled={(cancelledId) => {
          setAdjustTarget(null);
          setSchedules((prev) => prev.filter((s) => s.id !== cancelledId));
          setNotice('已取消该条日程占位，原行动记录保持不变。');
          void load(true);
        }}
      />

      {/* 课程表导入状态说明（诚实标注 TASK-004 接口待接入） */}
      <CourseImportModal open={courseModalOpen} onClose={() => setCourseModalOpen(false)} />
    </V2Shell>
  );
}
