// 拾念 V2 · 正式计划步骤「安排时间」弹层
// 支持：直接指定时间 / 挑选多个本周无冲突时间候选 / 请求 AI 推荐时间 / 暂时不安排时间
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import type { AiConfig, PlanStep, ScheduleBlock, WorkspacePlan } from '../../types';
import { getAiConfigStatus, workspacePlanErrorText } from '../../types';
import {
  addDaysToDateKey,
  formatDateKeyLabel,
  startOfWeekDateKey,
  todayDateKey,
  weekDateKeys,
} from '../../scheduleTime';
import ScheduleEditor from '../../components/ScheduleEditor';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Spinner from '../ui/Spinner';
import {
  buildScheduleAiSummary,
  computeFreeSlotCandidates,
  enrichSchedules,
  type FreeSlotCandidate,
} from './scheduleCoordination';

export type PlanStepScheduleModalProps = {
  open: boolean;
  plan: WorkspacePlan;
  step: PlanStep | null;
  attemptId: string | null;
  timezone: string;
  onClose: () => void;
  onSaved: (schedule: ScheduleBlock) => void;
};

export default function PlanStepScheduleModal({
  open,
  plan,
  step,
  attemptId,
  timezone,
  onClose,
  onSaved,
}: PlanStepScheduleModalProps) {
  const today = todayDateKey(timezone);
  const [candidates, setCandidates] = useState<FreeSlotCandidate[]>([]);
  const [weekSchedules, setWeekSchedules] = useState<ScheduleBlock[]>([]);
  const [loadingSlots, setLoadingSlots] = useState(false);
  const [pickedSlot, setPickedSlot] = useState<FreeSlotCandidate | null>(null);
  const [editorKey, setEditorKey] = useState(0);

  const [aiConfig, setAiConfig] = useState<AiConfig | null | undefined>(undefined);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiAdvice, setAiAdvice] = useState<string | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);

  useEffect(() => {
    if (!open || !step) return;
    setPickedSlot(null);
    setAiAdvice(null);
    setAiError(null);
    setEditorKey((k) => k + 1);
    let alive = true;
    const wkStart = startOfWeekDateKey(today);
    const keys = [...weekDateKeys(wkStart), addDaysToDateKey(wkStart, 7)];
    setLoadingSlots(true);
    Promise.all([
      api.listSchedules({ from: keys[0], to: addDaysToDateKey(keys[keys.length - 1], 1), timezone }),
      api.getAiSettings().catch(() => ({ config: null as AiConfig | null })),
    ])
      .then(([schedRes, aiRes]) => {
        if (!alive) return;
        const list = schedRes.schedules ?? [];
        setWeekSchedules(list);
        setAiConfig(aiRes.config ?? null);
        const free = computeFreeSlotCandidates({
          dateKeys: keys,
          schedules: list,
          timezone,
          durationMinutes: step.estimatedMinutes ?? 45,
          defaultTitle: step.title,
          minDateKey: today,
          maxCandidates: 4,
        });
        setCandidates(free);
      })
      .catch(() => {
        if (alive) setCandidates([]);
      })
      .finally(() => {
        if (alive) setLoadingSlots(false);
      });
    return () => {
      alive = false;
    };
  }, [open, step, today, timezone]);

  if (!open || !step || !attemptId) return null;

  const aiStatus = aiConfig === undefined ? 'loading' : getAiConfigStatus(aiConfig);
  const aiUnavailable = aiStatus === 'unconfigured' || aiStatus === 'disabled';

  async function askAiRecommend() {
    if (aiLoading || !step) return;
    setAiLoading(true);
    setAiError(null);
    try {
      const keys = weekDateKeys(startOfWeekDateKey(today));
      const enriched = enrichSchedules(weekSchedules, [], [plan]);
      const summary = buildScheduleAiSummary(enriched, [plan], keys, timezone);
      const res = await api.aiRespond({
        mode: 'discuss',
        planId: plan.id,
        input:
          `请帮我看看本周哪 1–2 个时段最适合推进计划《${plan.content.title}》里的这一步：「${step.title}」` +
          `${step.estimatedMinutes ? `（预计约 ${step.estimatedMinutes} 分钟）` : ''}。请保持克制简洁，只给建议不代替决定。\n\n${summary}`,
      });
      setAiAdvice(res.answer);
    } catch (e) {
      if (e instanceof ApiError) {
        setAiError(workspacePlanErrorText(e.body?.error, e.body?.message || '请求 AI 推荐失败。'));
      } else {
        setAiError('网络异常，未能获取 AI 推荐，请直接从上方候选或自定义时间安排。');
      }
    } finally {
      setAiLoading(false);
    }
  }

  return (
    <Modal
      open={open}
      title={`安排时间：${step.title}`}
      width={560}
      onClose={onClose}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }} data-testid="plan-step-schedule-modal">
        {/* 多个真实无冲突时间候选 + 请求 AI 推荐 */}
        <div
          style={{
            padding: '10px 12px',
            borderRadius: 'var(--r-sm)',
            border: '1px solid var(--line)',
            background: 'var(--surface-2)',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--ink-2)' }}>
              本周无冲突空闲候选（点击即可填入下方）
            </span>
            {aiUnavailable ? (
              <Link to="/settings/ai" className="v2-miniBtn" onClick={onClose}>
                配置 AI 后可智能推荐 →
              </Link>
            ) : (
              <button
                type="button"
                className="v2-miniBtn"
                disabled={aiLoading}
                onClick={() => void askAiRecommend()}
                data-testid="plan-step-ai-recommend"
              >
                {aiLoading ? 'AI 思考中…' : '请求 AI 推荐时间'}
              </button>
            )}
          </div>

          {loadingSlots ? (
            <div className="v2-muted" style={{ fontSize: 12 }}>
              <Spinner /> 正在检查本周真实日程空档…
            </div>
          ) : candidates.length === 0 ? (
            <div className="v2-muted" style={{ fontSize: 12 }}>
              本周默认时段暂无连续空档，你可以在下方自由指定任意日期和时间。
            </div>
          ) : (
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {candidates.map((c, idx) => {
                const active = pickedSlot?.id === c.id;
                return (
                  <button
                    key={c.id}
                    type="button"
                    className="v2-miniBtn"
                    style={
                      active
                        ? { borderColor: 'var(--accent)', color: 'var(--accent)' }
                        : undefined
                    }
                    onClick={() => {
                      setPickedSlot(c);
                      setEditorKey((k) => k + 1);
                    }}
                    data-testid={`plan-step-slot-cand-${idx}`}
                  >
                    {formatDateKeyLabel(c.date)} {c.startTime}–{c.endTime}
                  </button>
                );
              })}
            </div>
          )}

          {aiAdvice && (
            <div
              style={{
                borderLeft: '2px solid var(--line-strong)',
                paddingLeft: 10,
                fontSize: 12,
                lineHeight: 1.6,
                color: 'var(--ink-2)',
                whiteSpace: 'pre-wrap',
              }}
              data-testid="plan-step-ai-advice"
            >
              {aiAdvice}
            </div>
          )}
          {aiError && <div style={{ fontSize: 12, color: 'var(--st-fail)' }}>{aiError}</div>}
        </div>

        {/* 直接指定时间表单（完整复用 ScheduleEditor 校验、时区与 409 冲突处理） */}
        <ScheduleEditor
          key={editorKey}
          mode="create"
          attemptId={attemptId}
          displayTimezone={timezone}
          initialDate={pickedSlot?.date}
          initialStartTime={pickedSlot?.startTime}
          initialEndTime={pickedSlot?.endTime}
          initialNote={`计划《${plan.content.title}》`}
          onSaved={onSaved}
          onCancel={onClose}
        />

        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button variant="ghost" onClick={onClose} data-testid="plan-step-schedule-skip">
            暂时不安排时间
          </Button>
        </div>
      </div>
    </Modal>
  );
}
