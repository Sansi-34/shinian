// 拾念 V2 · 日程动态调整对比与确认弹窗（原安排 vs 新安排 + 调整原因 + 影响检查 + 显式确认）
// 严格遵守：未经用户确认绝不调用 PATCH /api/schedules/:id，绝不显示为已修改成功。
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import type { ScheduleBlock } from '../../types';
import {
  dateKeyInTimezone,
  formatScheduleFullRange,
  isValidDateKey,
  isValidTimeString,
  addDaysToDateKey,
  dateKeyDiffDays,
  timeInTimezone,
} from '../../scheduleTime';
import Modal from '../ui/Modal';
import Button from '../ui/Button';
import Pill from '../ui/Pill';
import HoldConfirm from '../ui/HoldConfirm';
import DateField from '../ui/DateField';
import { findLocalOverlaps, type EnrichedSchedule } from './scheduleCoordination';

export type ScheduleAdjustModalProps = {
  schedule: EnrichedSchedule | null;
  allSchedules: ScheduleBlock[];
  timezone: string;
  onClose: () => void;
  onUpdated: (schedule: ScheduleBlock) => void;
  onCancelled: (scheduleId: string) => void;
};

// 普通安排由起止时间自动判断是否过夜。已有整天或多天安排保留原本跨越的日数。
function preservedSpan(schedule: ScheduleBlock, tz: string) {
  const days = dateKeyDiffDays(dateKeyInTimezone(schedule.startsAt, tz), dateKeyInTimezone(schedule.endsAt, tz));
  const automatic = timeInTimezone(schedule.endsAt, tz) < timeInTimezone(schedule.startsAt, tz) ? 1 : 0;
  return days === automatic ? null : days;
}

export default function ScheduleAdjustModal({
  schedule,
  allSchedules,
  timezone,
  onClose,
  onUpdated,
  onCancelled,
}: ScheduleAdjustModalProps) {
  const [date, setDate] = useState('');
  const [startTime, setStartTime] = useState('');
  const [endTime, setEndTime] = useState('');
  const [span, setSpan] = useState<number | null>(null);
  const [reasonNote, setReasonNote] = useState('');
  const [baseRevision, setBaseRevision] = useState(1);

  const [saving, setSaving] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revisionCurrent, setRevisionCurrent] = useState<ScheduleBlock | null>(null);
  const [serverConflicts, setServerConflicts] = useState<ScheduleBlock[] | null>(null);
  const [conflictToken, setConflictToken] = useState<string | null>(null);

  useEffect(() => {
    if (!schedule) return;
    const tz = schedule.timezone || timezone;
    setDate(dateKeyInTimezone(schedule.startsAt, tz));
    setStartTime(timeInTimezone(schedule.startsAt, tz));
    setEndTime(timeInTimezone(schedule.endsAt, tz));
    setSpan(preservedSpan(schedule, tz));
    setReasonNote(schedule.note ?? '');
    setBaseRevision(schedule.revision);
    setSaving(false);
    setCancelling(false);
    setError(null);
    setRevisionCurrent(null);
    setServerConflicts(null);
    setConflictToken(null);
  }, [schedule, timezone]);

  const tz = schedule?.timezone || timezone;
  const endDate = addDaysToDateKey(date, span ?? (endTime < startTime ? 1 : 0));
  const localImpacts = useMemo(() => {
    if (!schedule || !date || !startTime || !endTime) return [];
    return findLocalOverlaps({ date, endDate, startTime, endTime }, allSchedules, tz, schedule.id);
  }, [schedule, date, endDate, startTime, endTime, allSchedules, tz]);

  if (!schedule) return null;

  const origDate = dateKeyInTimezone(schedule.startsAt, tz);
  const origEndDate = dateKeyInTimezone(schedule.endsAt, tz);
  const origStart = timeInTimezone(schedule.startsAt, tz);
  const origEnd = timeInTimezone(schedule.endsAt, tz);
  const hasChanged =
    date !== origDate || endDate !== origEndDate ||
    startTime !== origStart ||
    endTime !== origEnd ||
    (reasonNote.trim() || null) !== (schedule.note ?? null);

  async function handleConfirmAdjust(confirmOverlap = false, revisionOverride?: number) {
    if (!schedule || saving) return;
    if (!isValidDateKey(date) || !isValidTimeString(startTime) || !isValidTimeString(endTime)) {
      setError('请选择有效的日期与时间。');
      return;
    }
    if (date === endDate && endTime <= startTime) {
      setError('结束时间需要晚于开始时间。');
      return;
    }

    setSaving(true);
    setError(null);
    try {
      const res = await api.updateSchedule(schedule.id, {
        date,
        endDate,
        startTime,
        endTime,
        timezone: tz,
        note: reasonNote.trim() || null,
        revision: revisionOverride ?? baseRevision,
        confirmOverlap,
        conflictToken: confirmOverlap ? conflictToken : null,
        expectedConflictIds:
          confirmOverlap && serverConflicts ? serverConflicts.map((c) => c.id).sort() : [],
      });
      onUpdated(res.schedule);
    } catch (e) {
      if (e instanceof ApiError) {
        const body: any = e.body ?? {};
        if (e.status === 409 && body.error === 'revision_conflict') {
          setRevisionCurrent((body.current as ScheduleBlock | undefined) ?? null);
          setError('版本冲突：这条安排刚在其他窗口被修改，你的草稿已保留。');
        } else if (
          e.status === 409 &&
          (body.error === 'schedule_conflict' || body.error === 'schedule_conflict_changed')
        ) {
          setServerConflicts(Array.isArray(body.conflicts) ? body.conflicts : []);
          setConflictToken(typeof body.conflictToken === 'string' ? body.conflictToken : null);
          setError('调整后的时段与现有安排重叠，请改时间或确认允许重叠。');
        } else {
          setError(body.message || '保存调整失败，请重试。');
        }
      } else {
        setError('网络异常，原安排未被改动，请重试。');
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleCancelSchedule() {
    if (!schedule || cancelling) return;
    setCancelling(true);
    setError(null);
    try {
      await api.cancelSchedule(schedule.id, baseRevision);
      onCancelled(schedule.id);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.body?.error === 'revision_conflict') {
        setRevisionCurrent((e.body?.current as ScheduleBlock | undefined) ?? null);
        setError('版本冲突：日程刚被修改，请载入最新状态后再取消。');
      } else {
        setError(e instanceof ApiError ? e.body?.message || '取消日程失败。' : '网络异常，请重试。');
      }
    } finally {
      setCancelling(false);
    }
  }

  return (
    <Modal
      open
      title="调整日程安排"
      width={540}
      onClose={() => {
        if (!saving && !cancelling) onClose();
      }}
      footer={
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            width: '100%',
            gap: 8,
            flexWrap: 'wrap',
          }}
        >
          <HoldConfirm
            label={cancelling ? '取消中…' : '取消这条日程'}
            holdingLabel="继续按住取消…"
            disabled={saving || cancelling}
            onConfirm={() => void handleCancelSchedule()}
          />
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="ghost" disabled={saving || cancelling} onClick={onClose}>
              暂不调整
            </Button>
            {serverConflicts && conflictToken ? (
              <Button
                variant="primary"
                disabled={saving}
                onClick={() => void handleConfirmAdjust(true)}
                data-testid="schedule-adjust-confirm-overlap"
              >
                {saving ? '保存中…' : '确认允许重叠并保存'}
              </Button>
            ) : (
              <Button
                variant="primary"
                disabled={saving || !hasChanged}
                onClick={() => void handleConfirmAdjust(false)}
                data-testid="schedule-adjust-submit"
              >
                {saving ? '保存中…' : '确认调整安排'}
              </Button>
            )}
          </div>
        </div>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong style={{ fontSize: 15 }}>{schedule.attempt?.step ?? schedule.note ?? '日程安排'}</strong>
            <Pill kind={schedule.category === 'plan' ? 'active' : 'idle'}>
              {schedule.category === 'plan' ? '计划安排' : '个人日程'}
            </Pill>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            {schedule.planId && (
              <Link to={`/plans/${schedule.planId}`} className="v2-miniBtn" onClick={onClose}>
                打开所属计划 →
              </Link>
            )}
            {schedule.attemptId && (
              <Link to={`/attempt/${schedule.attemptId}`} className="v2-miniBtn" onClick={onClose}>
                打开行动详情 →
              </Link>
            )}
          </div>
        </div>

        {/* 原来的安排 vs 建议的新安排 对比区 */}
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
            gap: 10,
          }}
        >
          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--r-sm)',
              border: '1px solid var(--line)',
              background: 'var(--surface-2)',
              fontSize: 12,
              lineHeight: 1.6,
            }}
          >
            <div style={{ color: 'var(--ink-3)', marginBottom: 4 }}>原来的安排</div>
            <div style={{ fontFamily: 'var(--mono)', color: 'var(--ink)' }}>
              {origDate} {origStart}–{origEndDate !== origDate && origEndDate + ' '}{origEnd}
            </div>
            <div style={{ color: 'var(--ink-2)', marginTop: 2 }}>
              {schedule.note ? `备注：${schedule.note}` : '无备注'}
            </div>
          </div>

          <div
            style={{
              padding: '10px 12px',
              borderRadius: 'var(--r-sm)',
              border: hasChanged ? '1px dashed var(--accent)' : '1px solid var(--line)',
              background: 'var(--surface)',
              fontSize: 12,
              lineHeight: 1.6,
            }}
          >
            <div style={{ color: hasChanged ? 'var(--accent)' : 'var(--ink-3)', marginBottom: 4 }}>
              调整后的安排（未确认前不生效）
            </div>
            <div style={{ fontFamily: 'var(--mono)', color: 'var(--ink)' }}>
              {date} {startTime}–{endDate !== date && endDate + ' '}{endTime}
            </div>
            <div style={{ color: 'var(--ink-2)', marginTop: 2 }}>
              {reasonNote.trim() ? `备注 / 原因：${reasonNote.trim()}` : '无备注'}
            </div>
          </div>
        </div>

        <div className="v2-field">
          <span className="v2-fieldLabel">修改为新的日期与时段（{tz}）</span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <DateField
              dateOnly
              label="新日期"
              timezone={tz}
              value={date}
              onChange={(next) => {
                setDate(next);
                setServerConflicts(null);
                setConflictToken(null);
              }}
            />
            <input
              type="time"
              className="v2-input"
              style={{ width: 108, fontFamily: 'var(--mono)' }}
              value={startTime}
              disabled={saving}
              aria-label="新开始时间"
              onChange={(e) => {
                setStartTime(e.target.value);
                setServerConflicts(null);
                setConflictToken(null);
              }}
              data-testid="schedule-adjust-start"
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
              aria-label="新结束时间"
              onChange={(e) => {
                setEndTime(e.target.value);
                setServerConflicts(null);
                setConflictToken(null);
              }}
              data-testid="schedule-adjust-end"
            />
          </div>
        </div>

        <div className="v2-field">
          <label className="v2-fieldLabel" htmlFor="sched-adjust-reason">
            调整原因或备注（可选）
          </label>
          <input
            id="sched-adjust-reason"
            type="text"
            className="v2-input"
            style={{ width: '100%', maxWidth: 'none' }}
            value={reasonNote}
            disabled={saving}
            maxLength={300}
            placeholder="例如：周四下午临时加课，顺延到晚间"
            onChange={(e) => {
              setReasonNote(e.target.value);
              setServerConflicts(null);
              setConflictToken(null);
            }}
            data-testid="schedule-adjust-reason"
          />
        </div>

        {/* 对其他日程的影响检查 */}
        <div
          style={{
            padding: '9px 12px',
            borderRadius: 'var(--r-sm)',
            border: localImpacts.length > 0 ? '1px solid var(--st-partial)' : '1px solid var(--line)',
            background: 'var(--surface-2)',
            fontSize: 12,
            lineHeight: 1.6,
            color: 'var(--ink-2)',
          }}
          data-testid="schedule-adjust-impact"
        >
          {localImpacts.length === 0 ? (
            <span>对其他日程的影响：当前视图内未发现与此时段重叠的其他日程。</span>
          ) : (
            <span>
              <strong>对其他日程的影响：</strong>与 {localImpacts.length} 条现有安排重叠 —{' '}
              {localImpacts
                .slice(0, 2)
                .map((c) => `${c.attempt?.step ?? c.note ?? '安排'}（${formatScheduleFullRange(c, timezone)}）`)
                .join('；')}
            </span>
          )}
        </div>

        {revisionCurrent && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              variant="ghost"
              onClick={() => {
                setBaseRevision(revisionCurrent.revision);
                setDate(dateKeyInTimezone(revisionCurrent.startsAt, tz));
                setStartTime(timeInTimezone(revisionCurrent.startsAt, tz));
                setEndTime(timeInTimezone(revisionCurrent.endsAt, tz));
                setSpan(preservedSpan(revisionCurrent, tz));
                setServerConflicts(null);
                setConflictToken(null);
                setReasonNote(revisionCurrent.note ?? '');
                setRevisionCurrent(null);
                setError('已载入服务端最新版本，请确认后再保存。');
              }}
            >
              载入服务端最新版
            </Button>
            <Button
              variant="primary"
              onClick={() => void handleConfirmAdjust(false, revisionCurrent.revision)}
            >
              以我的调整覆盖
            </Button>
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
