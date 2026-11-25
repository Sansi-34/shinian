// 拾念 V2 · 用户显式确认流（草案确认 -> 正式计划 -> 可选独立排入日程）
// 严格遵循服务端契约：
// 1) POST /api/plan-drafts/:id/accept（或手动 POST /api/plans）只提交正式计划修订；
// 2) 只有用户明确勾选排程的步骤，才会依次通过 POST /api/attempts + POST /api/schedules 创建独立日程占位；
// 3) 若遇 409 schedule_conflict，计划已安全生效，用户可独立选择改时间、仍保存或跳过该步排程。
import { useEffect, useMemo, useRef, useState } from 'react';
import api, { ApiError } from '../../api';
import type { PlanContent, PlanDraft, ScheduleBlock, WorkspacePlan } from '../../types';
import { newOperationId, workspacePlanErrorText } from '../../types';
import {
  formatScheduleFullRange,
  minutesOfTime,
  todayDateKey,
  useDisplayTimezone,
} from '../../scheduleTime';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Pill from '../ui/Pill';
import DateField from '../ui/DateField';
import styles from './PlanConfirmSheet.module.css';

type StepScheduleDraft = {
  stepId: string;
  enabled: boolean;
  date: string;
  startTime: string;
  endTime: string;
  status: 'idle' | 'scheduled' | 'skipped' | 'conflict' | 'error';
  attemptId?: string;
  conflict?: {
    conflicts: ScheduleBlock[];
    conflictToken: string;
  };
  errorMessage?: string;
};

function addMinutesToTime(startTime: string, deltaMinutes: number): string {
  const start = minutesOfTime(startTime);
  const clamped = Math.min(23 * 60 + 55, start + Math.max(15, Math.min(240, deltaMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function buildDefaultSchedules(content: PlanContent, timezone: string): StepScheduleDraft[] {
  const today = todayDateKey(timezone);
  return content.steps.map((s, idx) => {
    const baseHour = Math.min(20, 9 + idx);
    const startTime = `${String(baseHour).padStart(2, '0')}:00`;
    const endTime = addMinutesToTime(startTime, s.estimatedMinutes ?? 45);
    return {
      stepId: s.id,
      enabled: false,
      date: today,
      startTime,
      endTime,
      status: 'idle',
    };
  });
}

export type PlanConfirmSheetProps = {
  open: boolean;
  onClose: () => void;
  /** 草案确认模式传入 draft；纯手动确认模式可省略 */
  draft?: PlanDraft | null;
  content: PlanContent;
  excludedCount?: number;
  topicId?: string | null;
  topicName?: string | null;
  onCompleted: (plan: WorkspacePlan, scheduledCount: number) => void;
};

export default function PlanConfirmSheet({
  open,
  onClose,
  draft,
  content,
  excludedCount = 0,
  topicId = null,
  topicName = null,
  onCompleted,
}: PlanConfirmSheetProps) {
  const [timezone] = useDisplayTimezone();
  const [scheduleEnabled, setScheduleEnabled] = useState(false);
  const [rows, setRows] = useState<StepScheduleDraft[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdPlan, setCreatedPlan] = useState<WorkspacePlan | null>(null);

  const acceptOpIdRef = useRef(newOperationId());

  useEffect(() => {
    if (!open) return;
    setScheduleEnabled(false);
    setRows(buildDefaultSchedules(content, timezone));
    setSubmitting(false);
    setError(null);
    setCreatedPlan(null);
    acceptOpIdRef.current = newOperationId();
  }, [open, content, timezone]);

  const selectedScheduleCount = useMemo(
    () => (scheduleEnabled ? rows.filter((r) => r.enabled && r.status !== 'skipped').length : 0),
    [scheduleEnabled, rows]
  );

  function updateRow(stepId: string, patch: Partial<StepScheduleDraft>) {
    setRows((prev) =>
      prev.map((row) => (row.stepId === stepId ? { ...row, ...patch } : row))
    );
  }

  async function ensurePlanCreated(): Promise<WorkspacePlan> {
    if (createdPlan) return createdPlan;
    if (draft) {
      const res = await api.acceptPlanDraft(draft.id, {
        content,
        revision: draft.revision,
        operationId: acceptOpIdRef.current,
      });
      if (!res.plan) {
        throw new Error('服务端未返回生成的正式计划。');
      }
      setCreatedPlan(res.plan);
      return res.plan;
    }
    const res = await api.createPlan({
      content,
      topicId: topicId ?? null,
      operationId: acceptOpIdRef.current,
    });
    setCreatedPlan(res.plan);
    return res.plan;
  }

  async function scheduleSingleStep(
    plan: WorkspacePlan,
    row: StepScheduleDraft,
    confirmOverlap = false
  ): Promise<'scheduled' | 'conflict' | 'error'> {
    const step = content.steps.find((s) => s.id === row.stepId);
    if (!step) return 'error';
    if (!row.date || !row.startTime || !row.endTime || minutesOfTime(row.endTime) <= minutesOfTime(row.startTime)) {
      updateRow(row.stepId, {
        status: 'error',
        errorMessage: '结束时间需要晚于开始时间。',
      });
      return 'error';
    }

    let attemptId = row.attemptId;
    if (!attemptId) {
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
      attemptId = created.attempt.id;
      updateRow(row.stepId, { attemptId });
    }

    try {
      await api.createSchedule(attemptId, {
        date: row.date,
        endDate: row.date,
        startTime: row.startTime,
        endTime: row.endTime,
        timezone,
        note: `计划《${plan.content.title}》`,
        confirmOverlap,
        conflictToken: confirmOverlap ? row.conflict?.conflictToken ?? null : null,
        expectedConflictIds: confirmOverlap
          ? (row.conflict?.conflicts ?? []).map((c) => c.id).sort()
          : [],
        operationId: newOperationId(),
      });
      updateRow(row.stepId, {
        status: 'scheduled',
        conflict: undefined,
        errorMessage: undefined,
      });
      return 'scheduled';
    } catch (e) {
      if (e instanceof ApiError) {
        const body: any = e.body ?? {};
        if (
          e.status === 409 &&
          (body.error === 'schedule_conflict' || body.error === 'schedule_conflict_changed')
        ) {
          updateRow(row.stepId, {
            status: 'conflict',
            conflict: {
              conflicts: Array.isArray(body.conflicts) ? body.conflicts : [],
              conflictToken: String(body.conflictToken ?? ''),
            },
            errorMessage: '此时段与已有日程重叠，请调整时间、允许重叠或跳过排程。',
          });
          return 'conflict';
        }
        updateRow(row.stepId, {
          status: 'error',
          errorMessage: body.message || '创建日程失败，请稍后重试。',
        });
        return 'error';
      }
      updateRow(row.stepId, {
        status: 'error',
        errorMessage: '网络异常，日程未保存。',
      });
      return 'error';
    }
  }

  async function handleConfirm() {
    if (submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const plan = await ensurePlanCreated();
      if (!scheduleEnabled || selectedScheduleCount === 0) {
        onCompleted(plan, 0);
        return;
      }

      let scheduled = rows.filter((r) => r.status === 'scheduled').length;
      let hasPendingIssue = false;

      for (const row of rows) {
        if (!row.enabled || row.status === 'scheduled' || row.status === 'skipped') continue;
        const outcome = await scheduleSingleStep(plan, row, false);
        if (outcome === 'scheduled') {
          scheduled += 1;
        } else {
          hasPendingIssue = true;
        }
      }

      if (!hasPendingIssue) {
        onCompleted(plan, scheduled);
      } else {
        setError('正式计划已生成，部分日程存在时间冲突或需调整，你可以在下方逐条处理或直接进入计划。');
      }
    } catch (e) {
      if (e instanceof ApiError) {
        setError(workspacePlanErrorText(e.body?.error, e.body?.message || '确认计划失败，请重试。'));
      } else if (e instanceof Error && e.message) {
        setError(e.message);
      } else {
        setError('网络异常，请重试。');
      }
    } finally {
      setSubmitting(false);
    }
  }

  async function handleAllowOverlap(stepId: string) {
    if (!createdPlan || submitting) return;
    const target = rows.find((r) => r.stepId === stepId);
    if (!target) return;
    setSubmitting(true);
    try {
      const res = await scheduleSingleStep(createdPlan, target, true);
      if (res === 'scheduled') {
        const remaining = rows.filter(
          (r) => r.stepId !== stepId && r.enabled && r.status !== 'scheduled' && r.status !== 'skipped'
        );
        if (remaining.length === 0) {
          const totalScheduled =
            rows.filter((r) => r.status === 'scheduled').length + 1;
          onCompleted(createdPlan, totalScheduled);
        }
      }
    } finally {
      setSubmitting(false);
    }
  }

  function handleSkipStep(stepId: string) {
    updateRow(stepId, { status: 'skipped', conflict: undefined, errorMessage: undefined });
  }

  const isRevisionDraft = Boolean(draft?.targetPlanId);

  return (
    <Modal
      open={open}
      title={isRevisionDraft ? '确认更新正式计划' : '确认并生成正式计划'}
      width={560}
      onClose={() => {
        if (!submitting) onClose();
      }}
      footer={
        <div className={styles.footerActions}>
          {createdPlan ? (
            <Button
              variant="primary"
              disabled={submitting}
              onClick={() =>
                onCompleted(
                  createdPlan,
                  rows.filter((r) => r.status === 'scheduled').length
                )
              }
            >
              直接进入正式计划
            </Button>
          ) : (
            <Button variant="ghost" disabled={submitting} onClick={onClose}>
              返回修改
            </Button>
          )}
          <Button
            variant="primary"
            disabled={submitting}
            onClick={() => void handleConfirm()}
            data-testid="plan-confirm-submit"
          >
            {submitting
              ? '正在确认…'
              : createdPlan
                ? '重试未完成的日程'
                : selectedScheduleCount > 0
                  ? `确认计划并排入 ${selectedScheduleCount} 条日程`
                  : isRevisionDraft
                    ? '确认更新正式计划'
                    : '确认生成正式计划'}
          </Button>
        </div>
      }
    >
      <div className={styles.wrap}>
        <div className={styles.summaryBox}>
          <h3 className={styles.summaryTitle}>{content.title}</h3>
          <p className={styles.summaryGoal}>{content.goal}</p>
          <div className={styles.summaryMeta}>
            <Pill kind="active">采纳 {content.steps.length} 步</Pill>
            {excludedCount > 0 && <span>未勾选的 {excludedCount} 步不会进入正式计划</span>}
            {topicName && <span>归属主题：{topicName}</span>}
            {createdPlan && <Pill kind="done">正式计划已落库</Pill>}
          </div>
        </div>

        <div className={styles.section}>
          <div className={styles.sectionHead}>
            <span className={styles.sectionLabel}>将写入正式计划的步骤</span>
          </div>
          <ol className={styles.stepPreviewList}>
            {content.steps.map((step, idx) => (
              <li key={step.id} className={styles.stepPreviewItem}>
                <span className={styles.stepNum}>{String(idx + 1).padStart(2, '0')}</span>
                <span className={styles.stepName}>{step.title}</span>
                {step.estimatedMinutes && (
                  <span className={styles.stepMin}>{step.estimatedMinutes}m</span>
                )}
              </li>
            ))}
          </ol>
        </div>

        <div className={styles.section}>
          <label className={styles.scheduleToggleRow}>
            <div className={styles.scheduleToggleText}>
              <span className={styles.scheduleToggleTitle}>同时为部分步骤安排日程（可选）</span>
              <span className={styles.hint}>
                默认不加入日程；勾选后将仅为选定步骤创建独立日程占位，不影响其他步骤。
              </span>
            </div>
            <input
              type="checkbox"
              checked={scheduleEnabled}
              disabled={submitting}
              onChange={(e) => setScheduleEnabled(e.target.checked)}
              data-testid="plan-confirm-schedule-toggle"
            />
          </label>

          {scheduleEnabled && (
            <div className={styles.scheduleList}>
              {content.steps.map((step, idx) => {
                const row = rows.find((r) => r.stepId === step.id);
                if (!row) return null;
                return (
                  <div
                    key={step.id}
                    className={`${styles.scheduleCard}${row.enabled ? ' ' + styles.scheduleCardActive : ''}`}
                  >
                    <label className={styles.scheduleCardHead}>
                      <input
                        type="checkbox"
                        checked={row.enabled}
                        disabled={submitting || row.status === 'scheduled'}
                        onChange={(e) =>
                          updateRow(step.id, {
                            enabled: e.target.checked,
                            status: e.target.checked ? 'idle' : row.status,
                          })
                        }
                      />
                      <span className={styles.stepNum}>{String(idx + 1).padStart(2, '0')}</span>
                      <span className={styles.stepName}>{step.title}</span>
                      {row.status === 'scheduled' && <Pill kind="done">已排程</Pill>}
                      {row.status === 'skipped' && <Pill kind="idle">已跳过</Pill>}
                    </label>

                    {row.enabled && row.status !== 'scheduled' && row.status !== 'skipped' && (
                      <div className={styles.scheduleFields}>
                        <DateField
                          dateOnly
                          label="日程日期"
                          timezone={timezone}
                          value={row.date}
                          onChange={(nextDate) =>
                            updateRow(step.id, {
                              date: nextDate,
                              status: 'idle',
                              conflict: undefined,
                            })
                          }
                        />
                        <input
                          type="time"
                          className={styles.timeInput}
                          value={row.startTime}
                          disabled={submitting}
                          aria-label="开始时间"
                          onChange={(e) => {
                            const start = e.target.value;
                            updateRow(step.id, {
                              startTime: start,
                              endTime: addMinutesToTime(start, step.estimatedMinutes ?? 45),
                              status: 'idle',
                              conflict: undefined,
                            });
                          }}
                        />
                        <span className={styles.timeSep}>至</span>
                        <input
                          type="time"
                          className={styles.timeInput}
                          value={row.endTime}
                          disabled={submitting}
                          aria-label="结束时间"
                          onChange={(e) =>
                            updateRow(step.id, {
                              endTime: e.target.value,
                              status: 'idle',
                              conflict: undefined,
                            })
                          }
                        />
                      </div>
                    )}

                    {row.status === 'conflict' && row.conflict && (
                      <div className={styles.conflictBox}>
                        <div>
                          此时段与已有日程重叠：
                          {row.conflict.conflicts
                            .slice(0, 2)
                            .map((c) => formatScheduleFullRange(c, timezone))
                            .join('；')}
                        </div>
                        <div className={styles.conflictActions}>
                          <Button
                            variant="primary"
                            disabled={submitting}
                            onClick={() => void handleAllowOverlap(step.id)}
                          >
                            仍按此时段保存
                          </Button>
                          <Button
                            variant="ghost"
                            disabled={submitting}
                            onClick={() => handleSkipStep(step.id)}
                          >
                            跳过此步排程
                          </Button>
                        </div>
                      </div>
                    )}

                    {row.status === 'error' && row.errorMessage && (
                      <div className={styles.errorBox}>{row.errorMessage}</div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <p className={styles.hint}>
          所有步骤均以未开始状态建立，不会代填实践结果；实际进展与观察留待你亲自实践后记录。
        </p>

        {error && (
          <div className={styles.errorBox} role="alert">
            {error}
          </div>
        )}
      </div>
    </Modal>
  );
}
