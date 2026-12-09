/**
 * src/client/v2/companion/DailyPlanCard.tsx
 * 今日需求拆解与时段优先级规划卡（DAILY-PLANNER-001）
 *
 * - 展示 AI 从对话中提炼的需求要点与按「上午必做 / 下午推进 / 晚上收尾 / 暂缓备选」+ P0/P1/P2 排好的行动清单；
 * - 用户可自由勾选、行内改字、切换时段/优先级、手动增补一条或可选勾选排进今日日历；
 * - 只有点击「确认写入工作空间」才会调用 POST /api/daily-plan/commit 事务落盘，AI 零直写权。
 */
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import {
  TIME_BUCKET_LABEL,
  newOperationId,
  type CommitDailyPlanResult,
  type DailyPlanProposal,
  type PlanPriority,
  type TimeBucket,
} from '../../types';
import Button from '../ui/Button';
import Pill from '../ui/Pill';
import styles from './DailyPlanCard.module.css';

interface EditableRequirement {
  id: string;
  title: string;
  detail: string;
  priority: PlanPriority;
}

interface EditablePlanItem {
  id: string;
  checked: boolean;
  title: string;
  bucket: TimeBucket;
  priority: PlanPriority;
  estimatedMinutes: number | null;
  why: string;
  addToSchedule: boolean;
  startTime: string;
  endTime: string;
}

const BUCKET_ORDER: readonly TimeBucket[] = ['morning', 'afternoon', 'evening', 'later'];

export default function DailyPlanCard({
  proposal,
  topicId = null,
  committed,
  regenerating = false,
  onRegenerate,
  onDismiss,
  onCommitted,
}: {
  proposal: DailyPlanProposal;
  topicId?: string | null;
  committed: CommitDailyPlanResult | null;
  regenerating?: boolean;
  onRegenerate?: () => void;
  onDismiss?: () => void;
  onCommitted: (result: CommitDailyPlanResult) => void;
}) {
  const [summary, setSummary] = useState(proposal.summary);
  const [requirements, setRequirements] = useState<EditableRequirement[]>(() =>
    proposal.requirements.map((r) => ({ ...r }))
  );
  const [items, setItems] = useState<EditablePlanItem[]>(() =>
    proposal.items.map((it) => ({
      id: it.id,
      checked: true,
      title: it.title,
      bucket: it.bucket,
      priority: it.priority,
      estimatedMinutes: it.estimatedMinutes,
      why: it.why,
      addToSchedule: it.scheduleByDefault,
      startTime: it.suggestedStartTime ?? '',
      endTime: it.suggestedEndTime ?? '',
    }))
  );
  const [newItemTitle, setNewItemTitle] = useState('');
  const [newItemBucket, setNewItemBucket] = useState<TimeBucket>('afternoon');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opId, setOpId] = useState(() => `daily-plan-${newOperationId()}`);

  useEffect(() => {
    setSummary(proposal.summary);
    setRequirements(proposal.requirements.map((r) => ({ ...r })));
    setItems(
      proposal.items.map((it) => ({
        id: it.id,
        checked: true,
        title: it.title,
        bucket: it.bucket,
        priority: it.priority,
        estimatedMinutes: it.estimatedMinutes,
        why: it.why,
        addToSchedule: it.scheduleByDefault,
        startTime: it.suggestedStartTime ?? '',
        endTime: it.suggestedEndTime ?? '',
      }))
    );
    setError(null);
    setOpId(`daily-plan-${newOperationId()}`);
  }, [proposal]);

  const selectedItems = useMemo(
    () => items.filter((it) => it.checked && it.title.trim().length > 0),
    [items]
  );

  function addManualItem() {
    const title = newItemTitle.trim();
    if (!title) return;
    setItems((prev) => [
      ...prev,
      {
        id: `manual-${Date.now()}`,
        checked: true,
        title,
        bucket: newItemBucket,
        priority: 'P1',
        estimatedMinutes: 30,
        why: '手动补充',
        addToSchedule: false,
        startTime: '',
        endTime: '',
      },
    ]);
    setNewItemTitle('');
  }

  async function handleCommit() {
    if (selectedItems.length === 0 || saving) return;
    setSaving(true);
    setError(null);
    try {
      const result = await api.commitDailyPlan({
        operationId: opId,
        dateKey: proposal.dateKey,
        timezone: proposal.timezone,
        topicId,
        summary: summary.trim(),
        requirements: requirements
          .filter((r) => r.title.trim().length > 0)
          .map((r) => ({
            title: r.title.trim(),
            ...(r.detail.trim() ? { detail: r.detail.trim() } : {}),
            priority: r.priority,
          })),
        items: selectedItems.map((it) => ({
          title: it.title.trim(),
          bucket: it.bucket,
          priority: it.priority,
          estimatedMinutes: it.estimatedMinutes,
          why: it.why.trim() || null,
          addToSchedule: it.addToSchedule,
          startTime: it.addToSchedule && /^\d{2}:\d{2}$/.test(it.startTime.trim()) ? it.startTime.trim() : null,
          endTime: it.addToSchedule && /^\d{2}:\d{2}$/.test(it.endTime.trim()) ? it.endTime.trim() : null,
        })),
      });
      onCommitted(result);
    } catch (e) {
      if (e instanceof ApiError) {
        const msg = typeof e.body?.message === 'string' ? e.body.message : null;
        setError(msg || '写入工作空间失败，请重试。');
      } else {
        setError('网络或服务异常，规划内容仍保留在当前卡片，可重试写入。');
      }
    } finally {
      setSaving(false);
    }
  }

  if (committed) {
    return (
      <div className={styles.card} data-testid="daily-plan-committed-card">
        <div className={styles.header}>
          <div className={styles.titleRow}>
            <Pill kind="done">已写入今日工作空间</Pill>
            <span className={styles.dateBadge}>
              {proposal.dateKey} {proposal.weekday}
            </span>
          </div>
          {onDismiss && (
            <button type="button" className={styles.removeBtn} onClick={onDismiss} aria-label="收起完成卡片">
              ×
            </button>
          )}
        </div>
        <div className={styles.doneSummary}>
          <div className={styles.meta}>
            已保存为 1 条今日规划念头，并生成 {committed.attempts.length} 条按时段排优先级的待办清单
            {committed.scheduledCount > 0 ? `，同步写入 ${committed.scheduledCount} 条今日日程` : ''}。
          </div>
          {committed.skippedSchedules.length > 0 && (
            <p className={styles.skippedBox} role="status">
              以下条目因所选时段已有其他日程冲突，已安全跳过日历写入（仍完整保留在待办清单中）：
              {committed.skippedSchedules.map((s) => `「${s.title}」`).join('、')}
            </p>
          )}
          <div className={styles.doneLinks}>
            <Link to={`/capture/${encodeURIComponent(committed.captureId)}`} className={styles.doneLink}>
              查看今日规划记录 →
            </Link>
            <Link to="/schedule" className={styles.doneLink}>
              前往日程视图 →
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.card} data-testid="daily-plan-card">
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <div className={styles.titleRow}>
            <h4 className={styles.title}>今日需求拆解与时段规划</h4>
            <span className={styles.dateBadge}>
              {proposal.dateKey} {proposal.weekday}
            </span>
          </div>
          <span className={styles.meta}>
            草案预览 · 由你勾选并微调后才会写入（{proposal.modelId}）
          </span>
        </div>
        <div className={styles.headerActions}>
          {onRegenerate && (
            <Button onClick={onRegenerate} disabled={regenerating || saving}>
              {regenerating ? '提炼中…' : '重新提炼'}
            </Button>
          )}
          {onDismiss && (
            <button type="button" className={styles.removeBtn} onClick={onDismiss} aria-label="收起规划卡">
              ×
            </button>
          )}
        </div>
      </div>

      {/* 需求判断摘要 */}
      <div className={styles.section}>
        <label className={styles.sectionLabel} htmlFor={`dp-summary-${opId}`}>
          核心判断与今日抓手
        </label>
        <textarea
          id={`dp-summary-${opId}`}
          className={styles.summaryInput}
          rows={2}
          value={summary}
          onChange={(e) => setSummary(e.target.value)}
          maxLength={400}
        />
      </div>

      {/* 需求拆解要点 */}
      {requirements.length > 0 && (
        <div className={styles.section}>
          <div className={styles.sectionHead}>
            <h5 className={styles.sectionLabel}>需求拆解（{requirements.length}）</h5>
          </div>
          <div className={styles.reqList}>
            {requirements.map((req) => (
              <div key={req.id} className={styles.reqItem}>
                <div className={styles.reqMain}>
                  <span
                    className={`${styles.prioBadge} ${
                      req.priority === 'P0' ? styles.prioP0 : req.priority === 'P1' ? styles.prioP1 : styles.prioP2
                    }`}
                  >
                    {req.priority}
                  </span>
                  <div className={styles.reqBody}>
                    <span className={styles.reqTitle}>{req.title}</span>
                    {req.detail && <span className={styles.reqDetail}>{req.detail}</span>}
                  </div>
                </div>
                <button
                  type="button"
                  className={styles.removeBtn}
                  onClick={() => setRequirements((prev) => prev.filter((r) => r.id !== req.id))}
                  aria-label={`移除需求 ${req.title}`}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 按时段排优先级行动清单 */}
      <div className={styles.section}>
        <div className={styles.sectionHead}>
          <h5 className={styles.sectionLabel}>按时段排优先级清单（已选 {selectedItems.length}/{items.length}）</h5>
        </div>

        {BUCKET_ORDER.map((bucket) => {
          const group = items.filter((it) => it.bucket === bucket);
          if (group.length === 0) return null;
          return (
            <div key={bucket} className={styles.bucketGroup} data-testid={`daily-plan-bucket-${bucket}`}>
              <div className={styles.bucketHead}>
                <span>{TIME_BUCKET_LABEL[bucket]}</span>
                <span className={styles.bucketCount}>{group.length} 项</span>
              </div>
              {group.map((it) => (
                <div
                  key={it.id}
                  className={`${styles.itemRow}${!it.checked ? ' ' + styles.itemRowUnchecked : ''}`}
                >
                  <div className={styles.itemTop}>
                    <input
                      type="checkbox"
                      className={styles.checkbox}
                      checked={it.checked}
                      onChange={(e) =>
                        setItems((prev) =>
                          prev.map((row) => (row.id === it.id ? { ...row, checked: e.target.checked } : row))
                        )
                      }
                      aria-label={`选择行动项 ${it.title}`}
                    />
                    <span
                      className={`${styles.prioBadge} ${
                        it.priority === 'P0' ? styles.prioP0 : it.priority === 'P1' ? styles.prioP1 : styles.prioP2
                      }`}
                    >
                      {it.priority}
                    </span>
                    <input
                      type="text"
                      className={styles.itemTitleInput}
                      value={it.title}
                      onChange={(e) =>
                        setItems((prev) =>
                          prev.map((row) => (row.id === it.id ? { ...row, title: e.target.value } : row))
                        )
                      }
                      aria-label="编辑行动项标题"
                      maxLength={240}
                    />
                    <button
                      type="button"
                      className={styles.removeBtn}
                      onClick={() => setItems((prev) => prev.filter((row) => row.id !== it.id))}
                      aria-label={`删除行动项 ${it.title}`}
                    >
                      ×
                    </button>
                  </div>

                  <div className={styles.itemControls}>
                    <select
                      className={styles.selectMini}
                      value={it.bucket}
                      aria-label="切换时段"
                      onChange={(e) =>
                        setItems((prev) =>
                          prev.map((row) =>
                            row.id === it.id ? { ...row, bucket: e.target.value as TimeBucket } : row
                          )
                        )
                      }
                    >
                      <option value="morning">上午必做</option>
                      <option value="afternoon">下午推进</option>
                      <option value="evening">晚上收尾</option>
                      <option value="later">暂缓备选</option>
                    </select>

                    <select
                      className={styles.selectMini}
                      value={it.priority}
                      aria-label="切换优先级"
                      onChange={(e) =>
                        setItems((prev) =>
                          prev.map((row) =>
                            row.id === it.id ? { ...row, priority: e.target.value as PlanPriority } : row
                          )
                        )
                      }
                    >
                      <option value="P0">P0 必做</option>
                      <option value="P1">P1 推进</option>
                      <option value="P2">P2 备选</option>
                    </select>

                    {it.estimatedMinutes && (
                      <span className={styles.meta}>约 {it.estimatedMinutes} 分钟</span>
                    )}

                    <label className={styles.scheduleToggle}>
                      <input
                        type="checkbox"
                        checked={it.addToSchedule}
                        onChange={(e) =>
                          setItems((prev) =>
                            prev.map((row) =>
                              row.id === it.id ? { ...row, addToSchedule: e.target.checked } : row
                            )
                          )
                        }
                      />
                      <span>同时排进日历</span>
                    </label>

                    {it.addToSchedule && (
                      <>
                        <input
                          type="text"
                          className={styles.timeInput}
                          placeholder="自动空档"
                          value={it.startTime}
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((row) => (row.id === it.id ? { ...row, startTime: e.target.value } : row))
                            )
                          }
                          aria-label="开始时间 HH:mm"
                          maxLength={5}
                        />
                        <span className={styles.meta}>–</span>
                        <input
                          type="text"
                          className={styles.timeInput}
                          placeholder="自动结束"
                          value={it.endTime}
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((row) => (row.id === it.id ? { ...row, endTime: e.target.value } : row))
                            )
                          }
                          aria-label="结束时间 HH:mm"
                          maxLength={5}
                        />
                      </>
                    )}
                  </div>

                  {it.why && <div className={styles.whyText}>{it.why}</div>}
                </div>
              ))}
            </div>
          );
        })}

        <div className={styles.addRow}>
          <select
            className={styles.selectMini}
            value={newItemBucket}
            aria-label="新增行动项时段"
            onChange={(e) => setNewItemBucket(e.target.value as TimeBucket)}
          >
            <option value="morning">上午</option>
            <option value="afternoon">下午</option>
            <option value="evening">晚上</option>
            <option value="later">备选</option>
          </select>
          <input
            type="text"
            className={styles.addInput}
            placeholder="想顺手补一条行动项？写完回车添加…"
            value={newItemTitle}
            onChange={(e) => setNewItemTitle(e.target.value)}
            onKeyDown={(e) => {
              const composing = e.nativeEvent.isComposing || e.keyCode === 229;
              if (e.key === 'Enter' && !composing) {
                e.preventDefault();
                addManualItem();
              }
            }}
            maxLength={240}
          />
          <Button onClick={addManualItem} disabled={!newItemTitle.trim()}>
            + 添加
          </Button>
        </div>
      </div>

      {error && (
        <p className={styles.errorBox} role="alert">
          {error}
        </p>
      )}

      <div className={styles.footer}>
        <span className={styles.footHint}>
          确认后将保存 1 条结构化规划记录与 {selectedItems.length} 条时段待办（不会覆盖已有日程）
        </span>
        <div className={styles.footButtons}>
          <Button
            variant="primary"
            disabled={selectedItems.length === 0 || saving}
            onClick={() => void handleCommit()}
            data-testid="daily-plan-commit-btn"
          >
            {saving ? '正在写入…' : `确认写入工作空间（${selectedItems.length} 项）`}
          </Button>
        </div>
      </div>
    </div>
  );
}
