// 拾念 V2 · 日程空间手动新增日程弹窗（100% 真实 API：支持个人日程与关联计划步骤）
import { useEffect, useMemo, useRef, useState } from 'react';
import api, { ApiError } from '../../api';
import type { ScheduleBlock, WorkspacePlan } from '../../types';
import { newOperationId } from '../../types';
import {
  dateKeyDiffDays,
  formatScheduleFullRange,
  isValidDateKey,
  isValidTimeString,
  minutesOfTime,
  todayDateKey,
} from '../../scheduleTime';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Segment from '../ui/Segment';
import DateField from '../ui/DateField';

type SourceKind = 'personal' | 'plan';

function addMinutes(startTime: string, minutes: number): string {
  const base = minutesOfTime(startTime);
  const clamped = Math.min(23 * 60 + 55, base + Math.max(15, Math.min(240, minutes)));
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

export type ScheduleCreateModalProps = {
  open: boolean;
  onClose: () => void;
  timezone: string;
  plans: WorkspacePlan[];
  initialDate?: string;
  initialStartTime?: string;
  initialEndTime?: string;
  initialPlanId?: string;
  onCreated: (schedule: ScheduleBlock) => void;
};

export default function ScheduleCreateModal({
  open,
  onClose,
  timezone,
  plans,
  initialDate,
  initialStartTime = '10:00',
  initialEndTime = '10:45',
  initialPlanId,
  onCreated,
}: ScheduleCreateModalProps) {
  const activePlans = useMemo(() => plans.filter((p) => p.status === 'active'), [plans]);
  const [sourceKind, setSourceKind] = useState<SourceKind>(initialPlanId ? 'plan' : 'personal');
  const [title, setTitle] = useState('');
  const [selectedPlanId, setSelectedPlanId] = useState('');
  const [selectedStepId, setSelectedStepId] = useState('');
  const [date, setDate] = useState(initialDate || todayDateKey(timezone));
  const [startTime, setStartTime] = useState(initialStartTime);
  const [endTime, setEndTime] = useState(initialEndTime);
  const [note, setNote] = useState('');

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<ScheduleBlock[] | null>(null);
  const [conflictToken, setConflictToken] = useState<string | null>(null);

  // 若第一步创建了行动但第二步遇到时间冲突，复用该 attemptId，避免重复创建行动
  const createdAttemptIdRef = useRef<string | null>(null);
  const practiceOpIdRef = useRef(newOperationId());
  const scheduleOpIdRef = useRef(newOperationId());

  useEffect(() => {
    if (!open) return;
    const defaultPlan =
      (initialPlanId ? activePlans.find((p) => p.id === initialPlanId) : activePlans[0]) ?? null;
    setSourceKind(initialPlanId && defaultPlan ? 'plan' : 'personal');
    setTitle('');
    setSelectedPlanId(defaultPlan?.id ?? '');
    setSelectedStepId(defaultPlan?.content.steps[0]?.id ?? '');
    setDate(initialDate || todayDateKey(timezone));
    setStartTime(initialStartTime);
    setEndTime(initialEndTime);
    setNote('');
    setSaving(false);
    setError(null);
    setConflicts(null);
    setConflictToken(null);
    createdAttemptIdRef.current = null;
    practiceOpIdRef.current = newOperationId();
    scheduleOpIdRef.current = newOperationId();
  }, [open, initialDate, initialStartTime, initialEndTime, initialPlanId, activePlans, timezone]);

  const currentPlan = useMemo(
    () => activePlans.find((p) => p.id === selectedPlanId) ?? null,
    [activePlans, selectedPlanId]
  );
  const currentStep = useMemo(
    () => currentPlan?.content.steps.find((s) => s.id === selectedStepId) ?? null,
    [currentPlan, selectedStepId]
  );

  async function submit(confirmOverlap = false) {
    if (saving) return;
    const effectiveTitle =
      sourceKind === 'plan' ? currentStep?.title?.trim() ?? '' : title.trim();
    if (!effectiveTitle) {
      setError(sourceKind === 'plan' ? '请选择一个计划步骤。' : '请填写日程内容。');
      return;
    }
    if (!isValidDateKey(date) || !isValidTimeString(startTime) || !isValidTimeString(endTime)) {
      setError('请选择有效的日期与起止时间。');
      return;
    }
    const diff = dateKeyDiffDays(date, date) * 1440 + minutesOfTime(endTime) - minutesOfTime(startTime);
    if (diff <= 0) {
      setError('结束时间需要晚于开始时间。');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      let attemptId = createdAttemptIdRef.current;
      if (!attemptId) {
        const created = await api.createPractice({
          operationId: practiceOpIdRef.current,
          step: effectiveTitle,
          topicId: sourceKind === 'plan' ? currentPlan?.topicId ?? undefined : undefined,
          planStep:
            sourceKind === 'plan' && currentPlan && currentStep
              ? {
                  planId: currentPlan.id,
                  stepId: currentStep.id,
                  revision: currentPlan.revision,
                }
              : undefined,
          state: 'todo',
          actionDescription: sourceKind === 'plan' ? currentStep?.description ?? null : null,
        });
        attemptId = created.attempt.id;
        createdAttemptIdRef.current = attemptId;
      }

      const finalNote =
        note.trim() ||
        (sourceKind === 'plan' && currentPlan ? `计划《${currentPlan.content.title}》` : null);

      const res = await api.createSchedule(attemptId, {
        date,
        endDate: date,
        startTime,
        endTime,
        timezone,
        note: finalNote,
        confirmOverlap,
        conflictToken: confirmOverlap ? conflictToken : null,
        expectedConflictIds: confirmOverlap && conflicts ? conflicts.map((c) => c.id).sort() : [],
        operationId: confirmOverlap ? newOperationId() : scheduleOpIdRef.current,
      });
      onCreated(res.schedule);
    } catch (e) {
      if (e instanceof ApiError) {
        const body: any = e.body ?? {};
        if (
          e.status === 409 &&
          (body.error === 'schedule_conflict' || body.error === 'schedule_conflict_changed')
        ) {
          setConflicts(Array.isArray(body.conflicts) ? body.conflicts : []);
          setConflictToken(typeof body.conflictToken === 'string' ? body.conflictToken : null);
          setError('此时段与已有安排重叠，你可以修改时间或确认允许重叠。');
        } else {
          setError(body.message || '创建日程失败，请重试。');
        }
      } else {
        setError('网络异常，日程未保存，请重试。');
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open={open}
      title="新增日程安排"
      width={500}
      onClose={() => {
        if (!saving) onClose();
      }}
      footer={
        <>
          <Button variant="ghost" disabled={saving} onClick={onClose}>
            取消
          </Button>
          {conflicts && conflictToken ? (
            <Button
              variant="primary"
              disabled={saving}
              onClick={() => void submit(true)}
              data-testid="schedule-create-confirm-overlap"
            >
              {saving ? '保存中…' : '仍然按此时段保存'}
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={saving}
              onClick={() => void submit(false)}
              data-testid="schedule-create-submit"
            >
              {saving ? '保存中…' : '保存日程'}
            </Button>
          )}
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {activePlans.length > 0 && (
          <Segment<SourceKind>
            ariaLabel="日程类型"
            value={sourceKind}
            onChange={(next) => {
              setSourceKind(next);
              setError(null);
              setConflicts(null);
              createdAttemptIdRef.current = null;
            }}
            items={[
              { value: 'personal', label: '个人日程' },
              { value: 'plan', label: '关联正式计划步骤' },
            ]}
          />
        )}

        {sourceKind === 'personal' ? (
          <div className="v2-field">
            <label className="v2-fieldLabel" htmlFor="sched-create-title">
              安排内容
            </label>
            <input
              id="sched-create-title"
              type="text"
              className="v2-input"
              style={{ width: '100%', maxWidth: 'none' }}
              value={title}
              disabled={saving}
              maxLength={200}
              placeholder="例如：去图书馆整理实验报告 / 跑 5 公里"
              onChange={(e) => {
                setTitle(e.target.value);
                setError(null);
              }}
              data-testid="schedule-create-title"
            />
          </div>
        ) : (
          <>
            <div className="v2-field">
              <label className="v2-fieldLabel" htmlFor="sched-create-plan">
                选择正式计划
              </label>
              <select
                id="sched-create-plan"
                className="v2-input"
                style={{ width: '100%', maxWidth: 'none' }}
                value={selectedPlanId}
                disabled={saving}
                onChange={(e) => {
                  const p = activePlans.find((item) => item.id === e.target.value);
                  setSelectedPlanId(e.target.value);
                  setSelectedStepId(p?.content.steps[0]?.id ?? '');
                  if (p?.content.steps[0]?.estimatedMinutes) {
                    setEndTime(addMinutes(startTime, p.content.steps[0].estimatedMinutes));
                  }
                  createdAttemptIdRef.current = null;
                }}
              >
                {activePlans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.content.title}
                  </option>
                ))}
              </select>
            </div>

            {currentPlan && (
              <div className="v2-field">
                <label className="v2-fieldLabel" htmlFor="sched-create-step">
                  选择计划步骤
                </label>
                <select
                  id="sched-create-step"
                  className="v2-input"
                  style={{ width: '100%', maxWidth: 'none' }}
                  value={selectedStepId}
                  disabled={saving}
                  onChange={(e) => {
                    setSelectedStepId(e.target.value);
                    const st = currentPlan.content.steps.find((s) => s.id === e.target.value);
                    if (st?.estimatedMinutes) {
                      setEndTime(addMinutes(startTime, st.estimatedMinutes));
                    }
                    createdAttemptIdRef.current = null;
                  }}
                >
                  {currentPlan.content.steps.map((s, idx) => (
                    <option key={s.id} value={s.id}>
                      {String(idx + 1).padStart(2, '0')}. {s.title}
                      {s.estimatedMinutes ? `（约 ${s.estimatedMinutes} 分钟）` : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </>
        )}

        <div className="v2-field">
          <span className="v2-fieldLabel">日期与时间段（{timezone}）</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <DateField
              dateOnly
              label="日程日期"
              timezone={timezone}
              value={date}
              onChange={(next) => {
                setDate(next);
                setConflicts(null);
                setConflictToken(null);
              }}
            />
            <input
              type="time"
              className="v2-input"
              style={{ width: 108, fontFamily: 'var(--mono)' }}
              value={startTime}
              disabled={saving}
              aria-label="开始时间"
              onChange={(e) => {
                const st = e.target.value;
                setStartTime(st);
                setEndTime(addMinutes(st, currentStep?.estimatedMinutes ?? 45));
                setConflicts(null);
                setConflictToken(null);
              }}
              data-testid="schedule-create-start"
            />
            <span className="v2-muted" style={{ fontSize: 12 }}>
              至
            </span>
            <input
              type="time"
              className="v2-input"
              style={{ width: 108, fontFamily: 'var(--mono)' }}
              value={endTime}
              disabled={saving}
              aria-label="结束时间"
              onChange={(e) => {
                setEndTime(e.target.value);
                setConflicts(null);
                setConflictToken(null);
              }}
              data-testid="schedule-create-end"
            />
          </div>
        </div>

        <div className="v2-field">
          <label className="v2-fieldLabel" htmlFor="sched-create-note">
            备注（可选）
          </label>
          <input
            id="sched-create-note"
            type="text"
            className="v2-input"
            style={{ width: '100%', maxWidth: 'none' }}
            value={note}
            disabled={saving}
            maxLength={300}
            placeholder="例如：只做最小测试，不求一次完美"
            onChange={(e) => setNote(e.target.value)}
          />
        </div>

        {conflicts && conflicts.length > 0 && (
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--r-sm)',
              border: '1px solid var(--st-partial)',
              background: 'var(--surface-2)',
              fontSize: 12,
              lineHeight: 1.6,
              color: 'var(--ink-2)',
            }}
            data-testid="schedule-create-conflict-box"
          >
            <strong>发现时间重叠：</strong>
            {conflicts
              .slice(0, 3)
              .map((c) => `${c.attempt?.step ?? c.note ?? '已有安排'}（${formatScheduleFullRange(c, timezone)}）`)
              .join('；')}
          </div>
        )}

        {error && (
          <div style={{ fontSize: 13, color: 'var(--st-fail)' }} role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
