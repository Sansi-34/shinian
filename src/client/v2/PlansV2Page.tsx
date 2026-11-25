// 拾念 V2 · 规划工作台（/plans）
// 统一管理：待确认/已暂存的 AI 规划草案 + 正式计划（进行中 / 已暂停 / 已完成 / 已放弃）
// 支持：与 AI 共同规划、编辑/勾选草案并确认、无 AI 时直接手动新建计划。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import api, { ApiError } from '../api';
import type {
  PlanContent,
  PlanDraft,
  PlanStatus,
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
import Row from './ui/Row';
import Pill, { type StatusKind } from './ui/Pill';
import Button from './ui/Button';
import Segment from './ui/Segment';
import Spinner from './ui/Spinner';
import PlanDraftEditor from './plan/PlanDraftEditor';
import PlanConfirmSheet from './plan/PlanConfirmSheet';
import PlanDraftGeneratorModal from './plan/PlanDraftGeneratorModal';
import './shared.css';

type FilterStatus = 'all' | PlanStatus;

const EMPTY_MANUAL_CONTENT: PlanContent = {
  title: '',
  goal: '',
  steps: [
    {
      id: 'step_init_1',
      title: '',
    },
  ],
};

function planKind(status: PlanStatus): StatusKind {
  if (status === 'active') return 'active';
  if (status === 'completed') return 'done';
  if (status === 'paused') return 'partial';
  return 'idle';
}

function errMsg(e: unknown, fallback: string): string {
  if (e instanceof ApiError) {
    return workspacePlanErrorText(e.body?.error, e.body?.message || fallback);
  }
  if (e instanceof Error && e.message) return e.message;
  return fallback;
}

export default function PlansV2Page() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [tz] = useDisplayTimezone();
  const today = todayDateKey(tz);
  const fmtDay = (ts: number) => dayLabel(ts, tz, today);
  const draftParam = searchParams.get('draft');
  const topicParam = searchParams.get('topicId');

  const [plans, setPlans] = useState<WorkspacePlan[]>([]);
  const [drafts, setDrafts] = useState<PlanDraft[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [filter, setFilter] = useState<FilterStatus>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [activeDraft, setActiveDraft] = useState<PlanDraft | null>(null);
  const [manualOpen, setManualOpen] = useState(false);
  const [aiModalOpen, setAiModalOpen] = useState(false);
  const [confirmState, setConfirmState] = useState<{
    draft: PlanDraft | null;
    content: PlanContent;
    excludedCount: number;
    topicId: string | null;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [planRes, draftRes, topicRes] = await Promise.all([
        api.listPlans({ limit: 100 }),
        api.listPlanDrafts({ limit: 50 }),
        api.listTopics({ archived: 'exclude', limit: 100 }).catch(() => ({ topics: [] as Topic[] })),
      ]);
      setPlans(planRes.items);
      setDrafts(draftRes.items);
      setTopics(topicRes.topics);
      if (draftParam) {
        const hit = draftRes.items.find((d) => d.id === draftParam);
        if (hit) {
          setActiveDraft(hit);
        } else {
          api
            .getPlanDraft(draftParam)
            .then((r) => setActiveDraft(r.draft))
            .catch(() => {});
        }
      }
    } catch (e) {
      setError(errMsg(e, '无法加载规划数据，请重试。'));
    } finally {
      setLoading(false);
    }
  }, [draftParam]);

  useEffect(() => {
    void load();
  }, [load]);

  const topicMap = useMemo(() => {
    const map = new Map<string, Topic>();
    for (const t of topics) map.set(t.id, t);
    return map;
  }, [topics]);

  const editableDrafts = useMemo(
    () => drafts.filter((d) => d.status === 'pending' || d.status === 'deferred'),
    [drafts]
  );

  const filteredPlans = useMemo(() => {
    if (filter === 'all') return plans;
    return plans.filter((p) => p.status === filter);
  }, [plans, filter]);

  function openDraft(draft: PlanDraft | null) {
    setManualOpen(false);
    setActiveDraft(draft);
    setActionError(null);
    const next = new URLSearchParams(searchParams);
    if (draft) next.set('draft', draft.id);
    else next.delete('draft');
    setSearchParams(next, { replace: true });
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
      setDrafts((prev) => prev.map((d) => (d.id === res.draft.id ? res.draft : d)));
      setNotice('已保存草案修改。');
    } catch (e) {
      setActionError(errMsg(e, '保存草案修改失败，请重试。'));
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
      setDrafts((prev) => prev.map((d) => (d.id === res.draft.id ? res.draft : d)));
      openDraft(null);
      setNotice('草案已暂存，7 天内随时可以打开继续编辑或确认。');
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
      const res = await api.rejectPlanDraft(activeDraft.id, {
        revision: activeDraft.revision,
        operationId: newOperationId(),
      });
      setDrafts((prev) => prev.map((d) => (d.id === res.draft.id ? res.draft : d)));
      openDraft(null);
      setNotice('已拒绝这份规划草案。');
    } catch (e) {
      setActionError(errMsg(e, '拒绝草案失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  const leftPanel = (
    <>
      <Module title="待确认 / 暂存草案" count={editableDrafts.length}>
        {editableDrafts.length === 0 ? (
          <p className="v2-muted" style={{ fontSize: 12, margin: 0 }}>
            暂无未决定的规划草案。
          </p>
        ) : (
          editableDrafts.map((d) => (
            <button
              key={d.id}
              type="button"
              className={`v2-leftItem${activeDraft?.id === d.id ? ' active' : ''}`}
              onClick={() => openDraft(d)}
            >
              <span className="v2-leftTitle">{d.content.title}</span>
              <span className="v2-leftMeta">
                {PLAN_DRAFT_STATUS_LABEL[d.status]} · {fmtDay(d.updatedAt)}
              </span>
            </button>
          ))
        )}
      </Module>

      <Module title="计划状态统计" count={plans.length}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
          {(['active', 'paused', 'completed', 'abandoned'] as PlanStatus[]).map((st) => {
            const count = plans.filter((p) => p.status === st).length;
            return (
              <button
                key={st}
                type="button"
                className="v2-miniBtn"
                style={{ justifyContent: 'space-between', display: 'flex', width: '100%' }}
                onClick={() => {
                  openDraft(null);
                  setManualOpen(false);
                  setFilter(st);
                }}
              >
                <span>{PLAN_STATUS_LABEL[st]}</span>
                <span>{count}</span>
              </button>
            );
          })}
        </div>
      </Module>
    </>
  );

  const rightPanel = (
    <>
      <Module title="规划原则">
        <p className="v2-muted" style={{ fontSize: 12, lineHeight: 1.65, margin: 0 }}>
          AI 只提供结构化建议草案，由你直接编辑、选择性接受步骤并确认后，才会生成正式计划。计划随时可暂停、调整、恢复或放弃，已有实践记录与经验始终保留。
        </p>
      </Module>
      <Module title="相关工作区">
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <Link to="/topics" className="v2-miniBtn">
            进入主题工作空间 →
          </Link>
          <Link to="/schedule" className="v2-miniBtn">
            查看日程安排 →
          </Link>
          <Link to="/settings/ai" className="v2-miniBtn">
            AI 模型设置 →
          </Link>
        </div>
      </Module>
    </>
  );

  return (
    <V2Shell
      left={leftPanel}
      right={rightPanel}
      leftTitle="规划与草案"
      leftCount={plans.length}
      rightTitle="关于规划"
      statusLeft={`规划 · ${editableDrafts.length} 份草案 · ${plans.length} 份正式计划`}
      mobileTopRight={
        <Button variant="primary" onClick={() => setAiModalOpen(true)}>
          + AI 规划
        </Button>
      }
    >
      <div className="v2-toolbar">
        <h1 className="v2-pageTitle" style={{ margin: 0 }}>
          规划
        </h1>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <Button
            variant="ghost"
            onClick={() => {
              openDraft(null);
              setManualOpen((v) => !v);
            }}
            data-testid="plans-manual-create"
          >
            {manualOpen ? '收起手动表单' : '手动新建计划'}
          </Button>
          <Button
            variant="primary"
            onClick={() => setAiModalOpen(true)}
            data-testid="plans-ai-create"
          >
            与 AI 共同规划
          </Button>
        </div>
      </div>

      {notice && (
        <div
          role="status"
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--r-sm)',
            border: '1px solid var(--line-strong)',
            background: 'var(--surface-2)',
            color: 'var(--ink-2)',
            fontSize: 13,
            marginBottom: 14,
          }}
        >
          {notice}
        </div>
      )}

      {error && (
        <div className="v2-err" role="alert" style={{ marginBottom: 14 }}>
          {error}{' '}
          <button type="button" className="v2-miniBtn" onClick={() => void load()}>
            重试
          </button>
        </div>
      )}

      {loading ? (
        <div className="v2-loading" role="status">
          <Spinner /> 正在加载规划与草案…
        </div>
      ) : activeDraft ? (
        <div>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              marginBottom: 12,
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <button
              type="button"
              className="v2-miniBtn"
              onClick={() => openDraft(null)}
            >
              ← 返回计划列表
            </button>
            {activeDraft.topicId && topicMap.get(activeDraft.topicId) && (
              <span className="v2-muted" style={{ fontSize: 12 }}>
                归属主题：{topicMap.get(activeDraft.topicId)?.name}
              </span>
            )}
          </div>
          <PlanDraftEditor
            mode="draft"
            draft={activeDraft}
            initialContent={activeDraft.content}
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
                topicId: activeDraft.topicId,
              })
            }
          />
        </div>
      ) : manualOpen ? (
        <PlanDraftEditor
          mode="manual"
          initialContent={EMPTY_MANUAL_CONTENT}
          topics={topics}
          initialTopicId={topicParam}
          busy={busy}
          error={actionError}
          onSubmitPlan={(content, chosenTopicId) => {
            setConfirmState({
              draft: null,
              content,
              excludedCount: 0,
              topicId: chosenTopicId,
            });
          }}
          onCancel={() => setManualOpen(false)}
        />
      ) : (
        <>
          {editableDrafts.length > 0 && (
            <Module title="待你审阅的规划草案" count={editableDrafts.length}>
              {editableDrafts.map((d, i) => (
                <Row
                  key={d.id}
                  index={i}
                  time={fmtDay(d.updatedAt)}
                  title={d.content.title}
                  sub={`${d.content.steps.length} 步 · ${d.targetPlanId ? '计划调整建议' : 'AI 规划草案'}`}
                  side={
                    <button
                      type="button"
                      className="v2-miniBtn"
                      onClick={() => openDraft(d)}
                    >
                      审阅与编辑
                    </button>
                  }
                />
              ))}
            </Module>
          )}

          <div style={{ marginBottom: 12 }}>
            <Segment<FilterStatus>
              ariaLabel="按计划状态筛选"
              value={filter}
              onChange={setFilter}
              items={[
                { value: 'all', label: `全部 (${plans.length})` },
                { value: 'active', label: '进行中' },
                { value: 'paused', label: '已暂停' },
                { value: 'completed', label: '已完成' },
                { value: 'abandoned', label: '已放弃' },
              ]}
            />
          </div>

          {filteredPlans.length === 0 ? (
            <div className="v2-empty" data-testid="plans-empty">
              <p>
                {filter === 'all'
                  ? '还没有正式计划。你可以和 AI 共同梳理一份可编辑草案，或直接手动写下几步。'
                  : `当前没有处于「${PLAN_STATUS_LABEL[filter]}」状态的计划。`}
              </p>
              <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
                <Button variant="primary" onClick={() => setAiModalOpen(true)}>
                  与 AI 共同规划
                </Button>
                <Button variant="ghost" onClick={() => setManualOpen(true)}>
                  手动新建计划
                </Button>
              </div>
            </div>
          ) : (
            <Module title="正式计划" count={filteredPlans.length}>
              {filteredPlans.map((p, i) => {
                const tName = p.topicId ? topicMap.get(p.topicId)?.name : null;
                const sub = tName
                  ? `${tName} · ${p.content.steps.length} 步`
                  : `独立计划 · ${p.content.steps.length} 步`;
                return (
                  <Row
                    key={p.id}
                    index={i}
                    time={fmtDay(p.updatedAt)}
                    title={p.content.title}
                    sub={sub}
                    side={<Pill kind={planKind(p.status)}>{PLAN_STATUS_LABEL[p.status]}</Pill>}
                    to={`/plans/${p.id}`}
                  />
                );
              })}
            </Module>
          )}
        </>
      )}

      <PlanDraftGeneratorModal
        open={aiModalOpen}
        onClose={() => setAiModalOpen(false)}
        topicId={topicParam}
        topicName={topicParam ? topicMap.get(topicParam)?.name ?? null : null}
        onDraftGenerated={(draft) => {
          setAiModalOpen(false);
          setDrafts((prev) => [draft, ...prev.filter((d) => d.id !== draft.id)]);
          openDraft(draft);
        }}
        onSwitchManual={() => {
          openDraft(null);
          setManualOpen(true);
        }}
      />

      {confirmState && (
        <PlanConfirmSheet
          open
          onClose={() => setConfirmState(null)}
          draft={confirmState.draft}
          content={confirmState.content}
          excludedCount={confirmState.excludedCount}
          topicId={confirmState.topicId}
          topicName={confirmState.topicId ? topicMap.get(confirmState.topicId)?.name ?? null : null}
          onCompleted={(plan) => {
            setConfirmState(null);
            navigate(`/plans/${plan.id}`);
          }}
        />
      )}
    </V2Shell>
  );
}
