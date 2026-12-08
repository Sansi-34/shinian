// 拾念 V2 · 正式计划详情页（/plans/:planId）
// 能力：查看步骤与关联实践记录、发起步骤实践/排程、调整计划（含保护已有实践）、
// 生命周期流转（暂停 / 恢复 / 完成 / 放弃 / 重新开始）、请 AI 给调整草案、查看修订历史与归属主题。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import api, { ApiError } from '../api';
import type {
  PlanContent,
  PlanDraft,
  PlanStatus,
  PlanStep,
  PlanStepView,
  PlanVersion,
  PracticeAttempt,
  Topic,
  WorkspacePlan,
} from '../types';
import {
  newOperationId,
  PLAN_DRAFT_STATUS_LABEL,
  PLAN_STATUS_LABEL,
  workspacePlanErrorText,
} from '../types';
import { todayDateKey, useDisplayTimezone } from '../scheduleTime';
import { dayLabel } from './format';
import V2Shell from './V2Shell';
import Module from './ui/Module';
import Pill, { type StatusKind } from './ui/Pill';
import Button from './ui/Button';
import Spinner from './ui/Spinner';
import Modal from './ui/Modal';
import HoldConfirm from './ui/HoldConfirm';
import ReturnBar from './ui/ReturnBar';
import PlanDraftEditor from './plan/PlanDraftEditor';
import PlanConfirmSheet from './plan/PlanConfirmSheet';
import PlanDraftGeneratorModal from './plan/PlanDraftGeneratorModal';
import PlanStepScheduleModal from './schedule/PlanStepScheduleModal';
import styles from './PlanV2Page.module.css';
import './shared.css';

function planStatusKind(status: PlanStatus): StatusKind {
  if (status === 'active') return 'active';
  if (status === 'completed') return 'done';
  if (status === 'paused') return 'partial';
  return 'idle';
}

function practiceStatusPill(p: PracticeAttempt): { kind: StatusKind; label: string } {
  if (p.state === 'done') {
    if (p.outcome === 'success') return { kind: 'done', label: '做完有效' };
    if (p.outcome === 'failure') return { kind: 'fail', label: '未走通' };
    if (p.outcome === 'partial') return { kind: 'partial', label: '部分有效' };
    return { kind: 'done', label: '已记录结果' };
  }
  if (p.state === 'in_progress') return { kind: 'active', label: '进行中' };
  if (p.state === 'cancelled') return { kind: 'idle', label: '已取消' };
  return { kind: 'idle', label: '待尝试' };
}

function errMsg(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    return workspacePlanErrorText(e.body?.error, e.body?.message || fallback);
  }
  if (e instanceof Error && e.message) return e.message;
  return fallback;
}

export default function PlanV2Page() {
  const { planId = '' } = useParams<{ planId: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const returnTo = searchParams.get('returnTo');
  const [timezone] = useDisplayTimezone();
  const today = todayDateKey(timezone);
  const fmtDay = (ts: number) => dayLabel(ts, timezone, today);

  const [plan, setPlan] = useState<WorkspacePlan | null>(null);
  const [stepViews, setStepViews] = useState<PlanStepView[]>([]);
  const [practices, setPractices] = useState<PracticeAttempt[]>([]);
  const [allPractices, setAllPractices] = useState<PracticeAttempt[]>([]);
  const [versions, setVersions] = useState<PlanVersion[]>([]);
  const [drafts, setDrafts] = useState<PlanDraft[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [conflictReload, setConflictReload] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyAction, setBusyAction] = useState<'save' | 'defer' | 'reject' | 'submit' | null>(null);

  const [editing, setEditing] = useState(false);
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [activeDraft, setActiveDraft] = useState<PlanDraft | null>(null);
  const [confirmState, setConfirmState] = useState<{
    draft: PlanDraft;
    content: PlanContent;
    excludedCount: number;
  } | null>(null);

  // 单步排程弹窗
  const [scheduleStep, setScheduleStep] = useState<{
    step: PlanStep;
    attemptId: string;
  } | null>(null);

  // 单步轻量「记录一次实践」弹窗（与标记步骤完成严格区分，不强制总结）
  const [recordPracticeStep, setRecordPracticeStep] = useState<PlanStep | null>(null);
  const [recordResultText, setRecordResultText] = useState('');
  const [recordProblems, setRecordProblems] = useState('');
  const [recordOpenQuestions, setRecordOpenQuestions] = useState('');

  // 单步「关联已有实践」弹窗
  const [linkPracticeStep, setLinkPracticeStep] = useState<PlanStep | null>(null);

  const load = useCallback(async () => {
    if (!planId) return;
    setLoading(true);
    setError(null);
    try {
      const [planRes, stepsRes, pracRes, allPracRes, verRes, draftRes, topicRes] = await Promise.all([
        api.getPlan(planId),
        api.listPlanSteps(planId).catch(() => ({ planId, revision: 1, steps: [] as PlanStepView[] })),
        api.listPractices({ planId, limit: 100 }).catch(() => ({ items: [] as PracticeAttempt[], limit: 100, offset: 0, nextOffset: null })),
        api.listPractices({ limit: 50 }).catch(() => ({ items: [] as PracticeAttempt[], limit: 50, offset: 0, nextOffset: null })),
        api.listPlanVersions(planId, { limit: 20 }).catch(() => ({ items: [] as PlanVersion[], limit: 20, offset: 0, nextOffset: null })),
        api.listPlanDrafts({ targetPlanId: planId, limit: 20 }).catch(() => ({ items: [] as PlanDraft[], limit: 20, offset: 0, nextOffset: null })),
        api.listTopics({ archived: 'exclude', limit: 100 }).catch(() => ({ topics: [] as Topic[] })),
      ]);
      setPlan(planRes.plan);
      setStepViews(stepsRes.steps ?? []);
      setPractices(pracRes.items);
      setAllPractices(allPracRes.items);
      setVersions(verRes.items);
      setDrafts(draftRes.items);
      setTopics(topicRes.topics);
    } catch (e) {
      setError(errMsg(e, '无法加载这条计划。'));
    } finally {
      setLoading(false);
    }
  }, [planId]);

  useEffect(() => {
    setEditing(false);
    setActiveDraft(null);
    setConfirmState(null);
    setActionError(null);
    setNotice(null);
    void load();
  }, [load]);

  const topicObj = useMemo(
    () => (plan?.topicId ? topics.find((t) => t.id === plan.topicId) ?? null : null),
    [plan?.topicId, topics]
  );

  const practicesByStep = useMemo(() => {
    const map = new Map<string, PracticeAttempt[]>();
    for (const p of practices) {
      if (!p.planStepId) continue;
      const list = map.get(p.planStepId) ?? [];
      list.push(p);
      map.set(p.planStepId, list);
    }
    return map;
  }, [practices]);

  const practicedStepIds = useMemo(() => new Set(practicesByStep.keys()), [practicesByStep]);

  const pendingDrafts = useMemo(
    () => drafts.filter((d) => d.status === 'pending' || d.status === 'deferred'),
    [drafts]
  );

  const stepsWithResultsCount = useMemo(() => {
    if (!plan) return 0;
    return plan.content.steps.filter((s) =>
      (practicesByStep.get(s.id) ?? []).some((p) => Boolean(p.resultText?.trim()) || p.state === 'done')
    ).length;
  }, [plan, practicesByStep]);

  async function handleTransition(nextStatus: PlanStatus) {
    if (!plan || busy) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await api.transitionPlan(plan.id, {
        status: nextStatus,
        revision: plan.revision,
        operationId: newOperationId(),
      });
      setPlan(res.plan);
      setNotice(`计划状态已更新为「${PLAN_STATUS_LABEL[nextStatus]}」。已有的实践记录与日程均保持不变。`);
      void load();
    } catch (e) {
      setActionError(errMsg(e, '更新计划状态失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveEdit(content: PlanContent) {
    if (!plan || busy) return;
    setBusy(true);
    setBusyAction('submit');
    setActionError(null);
    setConflictReload(false);
    setNotice(null);
    try {
      const res = await api.editPlan(plan.id, {
        content,
        revision: plan.revision,
        operationId: newOperationId(),
      });
      setPlan(res.plan);
      setEditing(false);
      setNotice(`已保存计划修订（v${res.plan.revision}）。`);
      void load();
    } catch (e) {
      if (e instanceof ApiError && e.body?.error === 'revision_conflict') {
        setConflictReload(true);
      }
      setActionError(errMsg(e, '保存计划修订失败，请重试。'));
    } finally {
      setBusy(false);
      setBusyAction(null);
    }
  }

  async function handleTopicChange(nextTopicId: string) {
    if (!plan || busy) return;
    const normalized = nextTopicId || null;
    if (normalized === plan.topicId) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await api.editPlan(plan.id, {
        topicId: normalized,
        revision: plan.revision,
        operationId: newOperationId(),
      });
      setPlan(res.plan);
      setNotice(normalized ? '已更新所属主题。' : '已解除主题关联，转为独立计划。');
      void load();
    } catch (e) {
      setActionError(errMsg(e, '更改归属主题失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeletePlan() {
    if (!plan || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.deletePlan(plan.id, plan.revision);
      navigate(plan.topicId ? `/topics/${plan.topicId}` : '/plans', { replace: true });
    } catch (e) {
      setActionError(errMsg(e, '删除计划失败，请重试。'));
      setBusy(false);
    }
  }

  const stepViewById = useMemo(() => {
    const map = new Map<string, PlanStepView>();
    for (const sv of stepViews) map.set(sv.id, sv);
    return map;
  }, [stepViews]);

  const doneStepsCount = useMemo(
    () => stepViews.filter((s) => s.status === 'done').length,
    [stepViews]
  );

  async function handleStepDecision(
    step: PlanStep,
    decision: 'done' | 'skipped' | 'reopened',
    attemptId?: string
  ) {
    if (!plan || busy) return;
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      const res = await api.decidePlanStep(plan.id, step.id, {
        decision,
        revision: plan.revision,
        operationId: newOperationId(),
        attemptId,
      });
      setStepViews((prev) => {
        const exists = prev.some((s) => s.id === res.step.id);
        return exists
          ? prev.map((s) => (s.id === res.step.id ? res.step : s))
          : [...prev, res.step];
      });
      setLinkPracticeStep(null);
      setNotice(
        decision === 'done'
          ? attemptId
            ? `已将步骤「${step.title}」标记完成并关联所选实践。`
            : `已将步骤「${step.title}」标记完成（无需强制填写总结）。`
          : decision === 'reopened'
            ? `已重新打开步骤「${step.title}」。`
            : `已标记跳过步骤「${step.title}」。`
      );
    } catch (e) {
      setActionError(errMsg(e, '更新步骤状态失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveStepPractice() {
    if (!plan || !recordPracticeStep || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const resultText = recordResultText.trim() || null;
      const res = await api.createPractice({
        operationId: newOperationId(),
        step: recordPracticeStep.title,
        topicId: plan.topicId ?? undefined,
        planStep: {
          planId: plan.id,
          stepId: recordPracticeStep.id,
          revision: plan.revision,
        },
        state: resultText ? 'done' : 'in_progress',
        resultText,
        problems: recordProblems.trim() || null,
        openQuestions: recordOpenQuestions.trim() || null,
      });
      setPractices((prev) => [res.attempt, ...prev]);
      setRecordPracticeStep(null);
      setRecordResultText('');
      setRecordProblems('');
      setRecordOpenQuestions('');
      setNotice(
        `已为「${recordPracticeStep.title}」记录一次实践（步骤完成状态保持由你自主决定）。`
      );
      void load();
    } catch (e) {
      setActionError(errMsg(e, '保存实践记录失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function handleStartPractice(step: PlanStep) {
    setRecordPracticeStep(step);
    setRecordResultText('');
    setRecordProblems('');
    setRecordOpenQuestions('');
  }

  async function handleOpenScheduleForStep(step: PlanStep) {
    if (!plan || busy) return;
    setActionError(null);
    const existing = (practicesByStep.get(step.id) ?? []).find(
      (p) => p.state === 'todo' || p.state === 'in_progress'
    );
    if (existing) {
      setScheduleStep({ step, attemptId: existing.id });
      return;
    }
    setBusy(true);
    try {
      const created = await api.createPractice({
        operationId: newOperationId(),
        step: step.title,
        topicId: plan.topicId ?? undefined,
        planStep: {
          planId: plan.id,
          stepId: step.id,
          revision: plan.revision,
        },
        state: 'todo',
        actionDescription: step.description ?? null,
      });
      setPractices((prev) => [created.attempt, ...prev]);
      setScheduleStep({ step, attemptId: created.attempt.id });
    } catch (e) {
      setActionError(errMsg(e, '为该步骤准备排程失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveDraftEdit(content: PlanContent) {
    if (!activeDraft || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await api.editPlanDraft(activeDraft.id, {
        content,
        revision: activeDraft.revision,
      });
      setActiveDraft(res.draft);
      setNotice('已保存调整草案的修改。');
      void load();
    } catch (e) {
      setActionError(errMsg(e, '保存草案失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeferDraft(content: PlanContent, dirty: boolean) {
    if (!activeDraft || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      let current = activeDraft;
      if (dirty) {
        const edited = await api.editPlanDraft(current.id, {
          content,
          revision: current.revision,
        });
        current = edited.draft;
      }
      const res = await api.deferPlanDraft(current.id, {
        revision: current.revision,
        operationId: newOperationId(),
      });
      setActiveDraft(null);
      setNotice(`已暂存调整草案（${PLAN_DRAFT_STATUS_LABEL[res.draft.status]}），7 天内可随时继续编辑。`);
      void load();
    } catch (e) {
      setActionError(errMsg(e, '暂存草案失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function handleRejectDraft() {
    if (!activeDraft || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.rejectPlanDraft(activeDraft.id, {
        revision: activeDraft.revision,
        operationId: newOperationId(),
      });
      setActiveDraft(null);
      setNotice('已拒绝这份调整草案，原正式计划保持不变。');
      void load();
    } catch (e) {
      setActionError(errMsg(e, '拒绝草案失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  const leftPanel = (
    <>
      <Module title="计划概览" count={plan ? `v${plan.revision}` : undefined}>
        <div className={styles.railStack}>
          <Link to="/plans" className="v2-miniBtn">
            ← 所有计划与草案
          </Link>
          {plan?.topicId && (
            <Link to={`/topics/${plan.topicId}`} className="v2-miniBtn">
              返回主题：{topicObj?.name ?? '查看主题'}
            </Link>
          )}
        </div>
      </Module>

      {pendingDrafts.length > 0 && (
        <Module title="待确认的调整草案" count={pendingDrafts.length}>
          {pendingDrafts.map((d) => (
            <button
              key={d.id}
              type="button"
              className={`v2-leftItem${activeDraft?.id === d.id ? ' active' : ''}`}
              onClick={() => {
                setEditing(false);
                setActiveDraft(d);
              }}
            >
              <span className="v2-leftTitle">{d.content.title}</span>
              <span className="v2-leftMeta">
                {PLAN_DRAFT_STATUS_LABEL[d.status]} · {fmtDay(d.updatedAt)}
              </span>
            </button>
          ))}
        </Module>
      )}

      {versions.length > 0 && (
        <Module title="修订历史" count={versions.length} defaultOpen={false}>
          <div className={styles.railStack}>
            {versions.map((v) => (
              <div key={v.revision} className={styles.versionItem}>
                <div className={styles.versionTop}>
                  <strong>v{v.revision}</strong>
                  <Pill kind={planStatusKind(v.status)}>{PLAN_STATUS_LABEL[v.status]}</Pill>
                </div>
                <span className={styles.versionMeta}>
                  {fmtDay(v.createdAt)} · {v.content.steps.length} 步
                </span>
              </div>
            ))}
          </div>
        </Module>
      )}
    </>
  );

  const rightPanel = plan ? (
    <>
      <Module title="计划操作">
        <div className={styles.railStack}>
          {!editing && !activeDraft && (
            <>
              <Button
                variant={plan.status === 'active' ? 'primary' : 'ghost'}
                disabled={busy}
                onClick={() => setEditing(true)}
                data-testid="plan-edit-toggle"
              >
                调整计划步骤
              </Button>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => setAiModalOpen(true)}
                data-testid="plan-ai-adjust-open"
              >
                请 AI 给调整建议
              </Button>
            </>
          )}

          {plan.status === 'active' && (
            <>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => void handleTransition('paused')}
                data-testid="plan-transition-pause"
              >
                暂停计划
              </Button>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => void handleTransition('completed')}
                data-testid="plan-transition-complete"
              >
                标记完成
              </Button>
              <HoldConfirm
                label="放弃计划"
                holdingLabel="继续按住放弃…"
                disabled={busy}
                onConfirm={() => void handleTransition('abandoned')}
              />
            </>
          )}

          {plan.status === 'paused' && (
            <>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void handleTransition('active')}
                data-testid="plan-transition-resume"
              >
                恢复进行
              </Button>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => void handleTransition('completed')}
              >
                标记完成
              </Button>
              <HoldConfirm
                label="放弃计划"
                holdingLabel="继续按住放弃…"
                disabled={busy}
                onConfirm={() => void handleTransition('abandoned')}
              />
            </>
          )}

          {(plan.status === 'completed' || plan.status === 'abandoned') && (
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void handleTransition('active')}
              data-testid="plan-transition-restart"
            >
              重新开始计划
            </Button>
          )}
        </div>
      </Module>

      <Module title="归属主题">
        <div className={styles.railStack}>
          <select
            className="v2-input"
            aria-label="计划归属主题"
            value={plan.topicId ?? ''}
            disabled={busy}
            onChange={(e) => void handleTopicChange(e.target.value)}
          >
            <option value="">独立计划（不归属主题）</option>
            {topics.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </div>
      </Module>

      <Module title="危险操作" defaultOpen={false}>
        <p className="v2-muted" style={{ fontSize: 12, marginTop: 0 }}>
          删除计划仅移除计划结构，不会删除已经写下的实践记录与日程安排。
        </p>
        <HoldConfirm
          label="删除计划"
          holdingLabel="继续按住删除…"
          disabled={busy}
          onConfirm={() => void handleDeletePlan()}
        />
      </Module>
    </>
  ) : null;

  const stepTitleById = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of plan?.content.steps ?? []) map.set(s.id, s.title);
    return map;
  }, [plan]);

  return (
    <V2Shell
      left={leftPanel}
      right={rightPanel}
      leftTitle={plan?.content.title || '正式计划'}
      leftCount={plan?.content.steps.length}
      rightTitle="计划控制"
      statusLeft={
        plan
          ? `正式计划 · ${PLAN_STATUS_LABEL[plan.status]} · ${plan.content.steps.length} 步`
          : '正式计划'
      }
      statusRight={plan ? <span>v{plan.revision}</span> : undefined}
    >
      {loading ? (
        <div className="v2-loading" role="status">
          <Spinner /> 正在加载正式计划…
        </div>
      ) : error || !plan ? (
        <div className="v2-empty">
          <p>{error || '找不到这条计划。'}</p>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'center' }}>
            <Button variant="ghost" onClick={() => void load()}>
              重试
            </Button>
            <Link to="/plans" className="v2-miniBtn">
              返回计划列表
            </Link>
          </div>
        </div>
      ) : (
        <>
          <ReturnBar returnTo={returnTo} />
          <div className={styles.pageContainer} data-testid="plan-detail-page">
          <nav className={styles.breadcrumb} aria-label="计划路径">
            <Link to="/plans" className={styles.breadcrumbLink}>
              规划
            </Link>
            <span>/</span>
            {topicObj && (
              <>
                <Link to={`/topics/${topicObj.id}`} className={styles.breadcrumbLink}>
                  {topicObj.name}
                </Link>
                <span>/</span>
              </>
            )}
            <span>v{plan.revision}</span>
          </nav>

          {notice && (
            <div className={styles.notice} role="status">
              {notice}
            </div>
          )}
          {actionError && (
            <div className="v2-err" role="alert" style={{ marginBottom: 14 }}>
              {actionError}
            </div>
          )}

          {activeDraft ? (
            <div style={{ marginBottom: 20 }}>
              <div style={{ marginBottom: 10, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <span className="v2-muted" style={{ fontSize: 12 }}>
                  正在审阅针对《{plan.content.title}》的 AI 调整草案
                </span>
                <button
                  type="button"
                  className="v2-miniBtn"
                  onClick={() => setActiveDraft(null)}
                >
                  收起草案，返回当前计划
                </button>
              </div>
              <PlanDraftEditor
                mode="draft"
                draft={activeDraft}
                initialContent={activeDraft.content}
                practicedStepIds={practicedStepIds}
                busy={busy}
                error={actionError}
                onSaveDraft={handleSaveDraftEdit}
                onDeferDraft={handleDeferDraft}
                onRejectDraft={handleRejectDraft}
                onProceedConfirm={(acceptedContent, excludedCount) =>
                  setConfirmState({
                    draft: activeDraft,
                    content: acceptedContent,
                    excludedCount,
                  })
                }
              />
            </div>
          ) : editing ? (
            <PlanDraftEditor
              mode="edit-plan"
              initialContent={plan.content}
              practicedStepIds={practicedStepIds}
              busy={busy}
              busyAction={busyAction}
              error={actionError}
              conflictReloadAvailable={conflictReload}
              onReloadLatest={() => {
                setConflictReload(false);
                setActionError(null);
                void load();
              }}
              onSubmitPlan={handleSaveEdit}
              onCancel={() => {
                setEditing(false);
                setConflictReload(false);
                setActionError(null);
              }}
            />
          ) : (
            <>
              <header className={styles.planHead}>
                <div className={styles.planTitleRow}>
                  <h1 className={styles.planTitle} data-testid="plan-detail-title">
                    {plan.content.title}
                  </h1>
                  <span data-testid="plan-detail-status">
                    <Pill kind={planStatusKind(plan.status)}>
                      {PLAN_STATUS_LABEL[plan.status]}
                    </Pill>
                  </span>
                </div>
                <p className={styles.planGoal}>{plan.content.goal}</p>
                <div className={styles.planMetaRow}>
                  <span>共 {plan.content.steps.length} 步</span>
                  <span>·</span>
                  <span>{doneStepsCount} 步已标记完成</span>
                  <span>·</span>
                  <span>{stepsWithResultsCount} 步已有实践结果</span>
                  <span>·</span>
                  <span>修订 v{plan.revision}</span>
                  <span>·</span>
                  <span>更新于 {fmtDay(plan.updatedAt)}</span>
                </div>
              </header>

              {plan.status === 'paused' && (
                <div className={styles.pausedCallout} data-testid="plan-paused-callout">
                  <span>这份计划目前处于暂停状态，所有已完成的实践记录完好保留。准备好了随时可以继续。</span>
                  <Button
                    variant="primary"
                    disabled={busy}
                    onClick={() => void handleTransition('active')}
                  >
                    恢复计划
                  </Button>
                </div>
              )}

              {plan.status === 'abandoned' && (
                <div className={styles.pausedCallout} data-testid="plan-abandoned-callout">
                  <span>这份计划已放弃。你之前记下的真实实践观察与经验均完整保留，随时也可重新启动。</span>
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => void handleTransition('active')}
                  >
                    重新开始计划
                  </Button>
                </div>
              )}

              <section aria-label="计划步骤">
                {plan.content.steps.length === 0 ? (
                  <div className="v2-empty">
                    这份计划目前还没有步骤，可以点击「调整计划步骤」补充具体行动。
                  </div>
                ) : (
                  <div className={styles.stepCards}>
                    {plan.content.steps.map((step, idx) => {
                      const stepView = stepViewById.get(step.id);
                      const stepDone = stepView?.status === 'done';
                      const stepPractices = practicesByStep.get(step.id) ?? [];
                      const deps = (step.dependsOn ?? [])
                        .map((depId) => stepTitleById.get(depId))
                        .filter(Boolean);

                      return (
                        <article
                          key={step.id}
                          className={styles.stepCard}
                          data-testid={`plan-detail-step-${idx}`}
                        >
                          <div className={styles.stepCardTop}>
                            <div className={styles.stepLeft}>
                              <span className={styles.stepNum}>
                                {String(idx + 1).padStart(2, '0')}
                              </span>
                              <div className={styles.stepBody}>
                                <div className={styles.stepTitleLine}>
                                  <span
                                    className={styles.stepTitle}
                                    style={stepDone ? { opacity: 0.72 } : undefined}
                                  >
                                    {step.title}
                                  </span>
                                  {stepDone && (
                                    <span data-testid={`plan-step-done-pill-${idx}`}>
                                      <Pill kind="done">已完成</Pill>
                                    </span>
                                  )}
                                  {step.optional && <Pill kind="idle">可选</Pill>}
                                  {step.estimatedMinutes && (
                                    <span className={styles.versionMeta}>
                                      约 {step.estimatedMinutes} 分钟
                                    </span>
                                  )}
                                </div>
                                {step.description && (
                                  <p className={styles.stepDesc}>{step.description}</p>
                                )}
                                {deps.length > 0 && (
                                  <div className={styles.stepMeta}>
                                    <span>前置步骤：{deps.join('、')}</span>
                                  </div>
                                )}
                              </div>
                            </div>

                            <div className={styles.stepActions}>
                              <button
                                type="button"
                                className="v2-miniBtn"
                                disabled={busy}
                                onClick={() =>
                                  void handleStepDecision(step, stepDone ? 'reopened' : 'done')
                                }
                                data-testid={`plan-step-decision-${idx}`}
                              >
                                {stepDone ? '重新打开' : '标记完成'}
                              </button>
                              <button
                                type="button"
                                className="v2-miniBtn"
                                disabled={busy}
                                onClick={() => void handleStartPractice(step)}
                                data-testid={`plan-step-practice-${idx}`}
                              >
                                {stepPractices.length > 0 ? '+ 记录实践' : '记录一次实践'}
                              </button>
                              {allPractices.filter((p) => !p.planId || p.planId === plan.id).length > 0 && (
                                <button
                                  type="button"
                                  className="v2-miniBtn"
                                  disabled={busy}
                                  onClick={() => setLinkPracticeStep(step)}
                                  data-testid={`plan-step-link-practice-${idx}`}
                                >
                                  关联已有实践
                                </button>
                              )}
                              <button
                                type="button"
                                className="v2-miniBtn"
                                disabled={busy}
                                onClick={() => void handleOpenScheduleForStep(step)}
                                data-testid={`plan-step-schedule-${idx}`}
                              >
                                + 排日程
                              </button>
                            </div>
                          </div>

                          {stepPractices.length > 0 && (
                            <div className={styles.practiceSubList}>
                              {stepPractices.map((p) => {
                                const badge = practiceStatusPill(p);
                                return (
                                  <Link
                                    key={p.id}
                                    to={`/attempt/${p.id}`}
                                    className={styles.practiceLink}
                                  >
                                    <Pill kind={badge.kind}>{badge.label}</Pill>
                                    <span className={styles.practiceExcerpt}>
                                      {p.resultText?.trim() || p.step}
                                    </span>
                                    <span className={styles.versionMeta}>
                                      {fmtDay(p.updatedAt)} →
                                    </span>
                                  </Link>
                                );
                              })}
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                )}
              </section>

              {(plan.content.resources?.length ||
                plan.content.analysis ||
                plan.content.adjustments ||
                plan.content.uncertainty) && (
                <section className={styles.notesBlock} aria-label="计划备忘">
                  {plan.content.resources && plan.content.resources.length > 0 && (
                    <div className={styles.noteCard}>
                      <div className={styles.noteTitle}>参考说明</div>
                      <ul className={styles.noteList}>
                        {plan.content.resources.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {plan.content.analysis && (
                    <div className={styles.noteCard}>
                      <div className={styles.noteTitle}>规划思路</div>
                      <div>{plan.content.analysis}</div>
                    </div>
                  )}
                  {plan.content.adjustments && (
                    <div className={styles.noteCard}>
                      <div className={styles.noteTitle}>灵活调整建议</div>
                      <div>{plan.content.adjustments}</div>
                    </div>
                  )}
                  {plan.content.uncertainty && (
                    <div className={styles.noteCard}>
                      <div className={styles.noteTitle}>不确定性提醒</div>
                      <div>{plan.content.uncertainty}</div>
                    </div>
                  )}
                </section>
              )}
            </>
          )}

          <PlanDraftGeneratorModal
            open={aiModalOpen}
            onClose={() => setAiModalOpen(false)}
            topicId={plan.topicId}
            topicName={topicObj?.name ?? null}
            targetPlanId={plan.id}
            targetPlanTitle={plan.content.title}
            onDraftGenerated={(draft) => {
              setAiModalOpen(false);
              setEditing(false);
              setActiveDraft(draft);
              setDrafts((prev) => [draft, ...prev.filter((d) => d.id !== draft.id)]);
            }}
          />

          {confirmState && (
            <PlanConfirmSheet
              open
              onClose={() => setConfirmState(null)}
              draft={confirmState.draft}
              content={confirmState.content}
              excludedCount={confirmState.excludedCount}
              topicId={plan.topicId}
              topicName={topicObj?.name ?? null}
              onCompleted={(updatedPlan, scheduledCount) => {
                setConfirmState(null);
                setActiveDraft(null);
                setPlan(updatedPlan);
                setNotice(
                  scheduledCount > 0
                    ? `正式计划已更新至 v${updatedPlan.revision}，并安排了 ${scheduledCount} 条日程。`
                    : `正式计划已更新至 v${updatedPlan.revision}。`
                );
                void load();
              }}
            />
          )}

          <PlanStepScheduleModal
            open={Boolean(scheduleStep)}
            plan={plan}
            step={scheduleStep?.step ?? null}
            attemptId={scheduleStep?.attemptId ?? null}
            timezone={timezone}
            onClose={() => setScheduleStep(null)}
            onSaved={() => {
              const title = scheduleStep?.step.title ?? '该步骤';
              setScheduleStep(null);
              setNotice(`已为「${title}」创建日程占位。`);
            }}
          />

          {/* 单步轻量记录一次实践弹窗（不自动改步骤完成标记，不强制写总结） */}
          <Modal
            open={Boolean(recordPracticeStep)}
            title={recordPracticeStep ? `记录一次实践：${recordPracticeStep.title}` : '记录一次实践'}
            width={500}
            onClose={() => {
              if (!busy) setRecordPracticeStep(null);
            }}
            footer={
              <>
                <Button variant="ghost" disabled={busy} onClick={() => setRecordPracticeStep(null)}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => void handleSaveStepPractice()}
                  data-testid="plan-record-practice-submit"
                >
                  {busy ? '保存中…' : '保存实践记录'}
                </Button>
              </>
            }
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <p className="v2-groupNote" style={{ margin: 0 }}>
                只需记下真实发生的事；所有字段均可选，也不会自动把步骤标为已完成。
              </p>
              <div className="v2-field">
                <label className="v2-fieldLabel">实际结果 / 观察（可选）</label>
                <textarea
                  className="v2-textarea"
                  rows={3}
                  value={recordResultText}
                  placeholder="例如：完成了最小工程下载，LED 按 500ms 闪烁正常…"
                  onChange={(e) => setRecordResultText(e.target.value)}
                  data-testid="plan-record-practice-result"
                />
              </div>
              <div className="v2-field">
                <label className="v2-fieldLabel">遇到的问题（可选）</label>
                <input
                  type="text"
                  className="v2-input"
                  style={{ width: '100%', maxWidth: 'none' }}
                  value={recordProblems}
                  placeholder="例如：ST-Link 驱动重装了一次"
                  onChange={(e) => setRecordProblems(e.target.value)}
                />
              </div>
              <div className="v2-field">
                <label className="v2-fieldLabel">尚未解决的问题（可选）</label>
                <input
                  type="text"
                  className="v2-input"
                  style={{ width: '100%', maxWidth: 'none' }}
                  value={recordOpenQuestions}
                  placeholder="例如：休眠模式下引脚电平还未验证"
                  onChange={(e) => setRecordOpenQuestions(e.target.value)}
                />
              </div>
            </div>
          </Modal>

          {/* 单步关联已有实践弹窗 */}
          <Modal
            open={Boolean(linkPracticeStep)}
            title={linkPracticeStep ? `关联已有实践：${linkPracticeStep.title}` : '关联已有实践'}
            width={500}
            onClose={() => setLinkPracticeStep(null)}
          >
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <p className="v2-groupNote" style={{ margin: 0 }}>
                选择一条已记录的实践（独立实践或本计划实践）关联到该步骤并标记完成：
              </p>
              {allPractices
                .filter((p) => !p.planId || p.planId === plan.id)
                .slice(0, 12)
                .map((p) => (
                  <div
                    key={p.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      padding: '8px 0',
                      borderBottom: '1px solid var(--line)',
                    }}
                  >
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div style={{ fontSize: 13, fontWeight: 500 }}>{p.step}</div>
                      {p.resultText && (
                        <div className="v2-muted" style={{ fontSize: 12 }}>
                          {p.resultText.slice(0, 60)}
                        </div>
                      )}
                    </div>
                    <Button
                      variant="ghost"
                      disabled={busy}
                      onClick={() =>
                        linkPracticeStep && void handleStepDecision(linkPracticeStep, 'done', p.id)
                      }
                    >
                      关联并标记完成
                    </Button>
                  </div>
                ))}
            </div>
          </Modal>
        </div>
        </>
      )}
    </V2Shell>
  );
}
