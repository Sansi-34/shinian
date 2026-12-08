// 拾念 V2 · 统一 AI 伙伴低打扰内联建议与确认组件（FRONTEND-009A §4 / §5 / §7 / §10）
// 全部遵循统一交互规范：采用（必须经明确确认，服务端执行成功后才显示已完成）、修改、暂存、忽略、继续讨论。
// 不强制弹窗、不制造红点焦虑、拒绝或忽略绝不产生正式业务修改。
import { useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import {
  newOperationId,
  workspacePlanErrorText,
  type CompanionAmbiguityCandidate,
  type ScheduleBlock,
  type WorkspacePlan,
} from '../../types';
import { formatDateKeyLabel, useDisplayTimezone } from '../../scheduleTime';
import type { FreeSlotCandidate } from '../schedule/scheduleCoordination';
import Pill from '../ui/Pill';
import styles from './CompanionBlocks.module.css';

// ============================================================================
// 1. 歧义确认与主题恢复卡片（对应后端 status === 'needs_confirmation'）
// ============================================================================

export function AmbiguityConfirmCard({
  question,
  candidates,
  busy = false,
  resolvedTitle = null,
  onPickCandidate,
  onChatWithoutTopic,
}: {
  question: string;
  candidates: CompanionAmbiguityCandidate[];
  busy?: boolean;
  resolvedTitle?: string | null;
  onPickCandidate: (candidate: CompanionAmbiguityCandidate) => void;
  onChatWithoutTopic: () => void;
}) {
  if (resolvedTitle) {
    return (
      <div className={styles.inlineCardQuiet} data-testid="companion-ambiguity-resolved">
        <span>已确认恢复主题「{resolvedTitle}」并继续对话。</span>
      </div>
    );
  }

  return (
    <div className={styles.inlineCard} data-testid="companion-ambiguity-card">
      <div className={styles.cardHead}>
        <div className={styles.cardTitleWrap}>
          <Pill kind="partial">等待确认对象</Pill>
          <span className={styles.cardSub}>为避免误改或串味，请确认你想继续的内容</span>
        </div>
      </div>
      <p className={styles.cardDesc}>{question}</p>
      <div className={styles.candidateChips}>
        {candidates.map((cand) => (
          <button
            key={`${cand.kind}:${cand.id}`}
            type="button"
            className={styles.candidateBtn}
            disabled={busy}
            onClick={() => onPickCandidate(cand)}
            data-testid={`companion-ambiguity-pick-${cand.id}`}
          >
            <span>{cand.kind === 'plan' ? `计划：${cand.title}` : `主题：${cand.title}`}</span>
          </button>
        ))}
        <button
          type="button"
          className={styles.ghostBtn}
          disabled={busy}
          onClick={onChatWithoutTopic}
          data-testid="companion-ambiguity-skip"
        >
          不限定主题，直接自由交流
        </button>
      </div>
    </div>
  );
}

// ============================================================================
// 2. 日程协调建议内联卡片（采用 / 修改 / 暂存 / 忽略 / 继续讨论）
// ============================================================================

export function InlineScheduleSuggestionCard({
  initialSlots,
  plans,
  topicId = null,
  onContinueDiscuss,
  onChanged,
}: {
  initialSlots: FreeSlotCandidate[];
  plans: WorkspacePlan[];
  topicId?: string | null;
  onContinueDiscuss: (hint: string) => void;
  onChanged?: () => void;
}) {
  const [timezone] = useDisplayTimezone();
  const [slots, setSlots] = useState<FreeSlotCandidate[]>(() =>
    initialSlots.slice(0, 3).map((s, idx) => ({ ...s, accepted: idx === 0 }))
  );
  const [editing, setEditing] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [status, setStatus] = useState<'pending' | 'deferred' | 'ignored' | 'committed'>('pending');
  const [saving, setSaving] = useState(false);
  const [committedCount, setCommittedCount] = useState(0);
  const [conflictInfo, setConflictInfo] = useState<{
    slotId: string;
    attemptId: string;
    conflictToken: string;
    conflictIds: string[];
    message: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (slots.length === 0) return null;

  if (status === 'ignored') {
    return (
      <div className={styles.inlineCardQuiet} data-testid="companion-schedule-ignored">
        <span>已忽略本次日程协调建议（未修改任何正式日程）。</span>
        <button type="button" className={styles.linkBtn} onClick={() => setStatus('pending')}>
          重新查看
        </button>
      </div>
    );
  }

  if (status === 'deferred') {
    return (
      <div className={styles.inlineCardQuiet} data-testid="companion-schedule-deferred">
        <span>已暂存日程建议，稍后可继续确认或前往日程空间调整。</span>
        <span style={{ display: 'inline-flex', gap: 8 }}>
          <button type="button" className={styles.linkBtn} onClick={() => setStatus('pending')}>
            展开处理
          </button>
          <Link to="/schedule" className={styles.linkBtn}>
            打开日程 →
          </Link>
        </span>
      </div>
    );
  }

  if (status === 'committed') {
    return (
      <div className={styles.inlineCardQuiet} data-testid="companion-schedule-committed">
        <span className={styles.doneMsg} role="status">
          已确认写入 {committedCount} 条正式日程安排。
        </span>
        <Link to="/schedule" className={styles.linkBtn} data-testid="companion-schedule-open-link">
          在日程中查看 →
        </Link>
      </div>
    );
  }

  const pickedSlots = slots.filter((s) => s.accepted);

  async function executeCommit(confirmOverlap = false) {
    if (pickedSlots.length === 0) {
      setError('请至少勾选 1 个要采用的时段，或点击「忽略」。');
      return;
    }
    setSaving(true);
    setError(null);
    let created = 0;

    try {
      for (const slot of pickedSlots) {
        if (!slot.title.trim()) {
          throw new Error('请填写日程事项名称。');
        }
        let attemptId =
          confirmOverlap && conflictInfo?.slotId === slot.id ? conflictInfo.attemptId : '';

        if (!attemptId) {
          const matchedPlan = slot.planId ? plans.find((p) => p.id === slot.planId) : undefined;
          const matchedStep =
            matchedPlan && slot.planStepId
              ? matchedPlan.content.steps.find((st) => st.id === slot.planStepId)
              : undefined;
          const pracRes = await api.createPractice({
            operationId: newOperationId(),
            step: slot.title.trim().slice(0, 120),
            topicId: topicId ?? matchedPlan?.topicId ?? undefined,
            planStep:
              matchedPlan && matchedStep
                ? {
                    planId: matchedPlan.id,
                    stepId: matchedStep.id,
                    revision: matchedPlan.revision,
                  }
                : undefined,
            state: 'todo',
          });
          attemptId = pracRes.attempt.id;
        }

        try {
          await api.createSchedule(attemptId, {
            date: slot.date,
            endDate: slot.date,
            startTime: slot.startTime,
            endTime: slot.endTime,
            timezone,
            note: '来自对话日程协调确认',
            confirmOverlap: confirmOverlap && conflictInfo?.slotId === slot.id,
            conflictToken:
              confirmOverlap && conflictInfo?.slotId === slot.id ? conflictInfo.conflictToken : null,
            expectedConflictIds:
              confirmOverlap && conflictInfo?.slotId === slot.id ? conflictInfo.conflictIds : [],
            operationId: newOperationId(),
          });
          created += 1;
        } catch (err) {
          if (err instanceof ApiError && err.status === 409 && err.body?.error === 'schedule_conflict') {
            const conflicts = (err.body?.conflicts ?? []) as ScheduleBlock[];
            setConflictInfo({
              slotId: slot.id,
              attemptId,
              conflictToken: String(err.body?.conflictToken ?? ''),
              conflictIds: conflicts.map((c) => c.id),
              message: `时段 ${slot.date} ${slot.startTime}–${slot.endTime} 与已有日程冲突（${conflicts.length} 项），是否仍保留重叠安排？`,
            });
            setSaving(false);
            return;
          }
          throw err;
        }
      }

      setConflictInfo(null);
      setCommittedCount(created);
      setConfirmOpen(false);
      setStatus('committed');
      onChanged?.();
    } catch (e) {
      const msg =
        e instanceof ApiError
          ? workspacePlanErrorText(e.body?.error, e.body?.message || '写入日程失败，请重试。')
          : e instanceof Error
            ? e.message
            : '网络异常，日程尚未写入，请重试。';
      setError(msg);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.inlineCard} data-testid="companion-schedule-suggestion">
      <div className={styles.cardHead}>
        <div className={styles.cardTitleWrap}>
          <span className={styles.cardLabel}>日程协调建议（候选空闲时段）</span>
          <span className={styles.cardSub}>确认前不会写入你的正式日程</span>
        </div>
        <Link to="/schedule" className={styles.linkBtn}>
          打开完整周视图 →
        </Link>
      </div>

      <div className={styles.slotList}>
        {slots.map((slot, idx) => (
          <div key={slot.id} className={styles.slotItem}>
            <label className={styles.slotMain}>
              <input
                type="checkbox"
                checked={slot.accepted}
                disabled={saving}
                onChange={(e) =>
                  setSlots((prev) =>
                    prev.map((item, k) => (k === idx ? { ...item, accepted: e.target.checked } : item))
                  )
                }
              />
              <span className={styles.slotInfo}>
                <span className={styles.slotTime}>
                  {formatDateKeyLabel(slot.date)} {slot.startTime}–{slot.endTime} · {slot.title}
                </span>
                <span className={styles.slotBasis}>{slot.basis}</span>
              </span>
            </label>

            {editing && (
              <div className={styles.editGrid}>
                <input
                  type="date"
                  className={styles.smallInput}
                  value={slot.date}
                  aria-label="修改日期"
                  onChange={(e) =>
                    setSlots((prev) =>
                      prev.map((item, k) => (k === idx ? { ...item, date: e.target.value } : item))
                    )
                  }
                />
                <input
                  type="time"
                  className={styles.smallInput}
                  value={slot.startTime}
                  aria-label="修改开始时间"
                  onChange={(e) =>
                    setSlots((prev) =>
                      prev.map((item, k) => (k === idx ? { ...item, startTime: e.target.value } : item))
                    )
                  }
                />
                <span>–</span>
                <input
                  type="time"
                  className={styles.smallInput}
                  value={slot.endTime}
                  aria-label="修改结束时间"
                  onChange={(e) =>
                    setSlots((prev) =>
                      prev.map((item, k) => (k === idx ? { ...item, endTime: e.target.value } : item))
                    )
                  }
                />
                <input
                  type="text"
                  className={styles.smallInput}
                  style={{ flex: 1, minWidth: 150 }}
                  value={slot.title}
                  maxLength={120}
                  aria-label="修改日程标题"
                  onChange={(e) =>
                    setSlots((prev) =>
                      prev.map((item, k) => (k === idx ? { ...item, title: e.target.value } : item))
                    )
                  }
                />
              </div>
            )}
          </div>
        ))}
      </div>

      {conflictInfo && (
        <div className={styles.confirmPanel} role="alert" data-testid="companion-schedule-conflict">
          <span className={styles.confirmTitle}>检测到时间冲突</span>
          <p className={styles.confirmNote}>{conflictInfo.message}</p>
          <div className={styles.actionRow}>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={saving}
              onClick={() => void executeCommit(true)}
            >
              {saving ? '确认中…' : '仍保留并写入日程'}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={saving}
              onClick={() => {
                setConflictInfo(null);
                setEditing(true);
              }}
            >
              修改时间
            </button>
          </div>
        </div>
      )}

      {confirmOpen && !conflictInfo && (
        <div className={styles.confirmPanel} data-testid="companion-schedule-confirm-box">
          <span className={styles.confirmTitle}>确认写入正式日程</span>
          <p className={styles.confirmNote}>
            即将为你勾选的 {pickedSlots.length} 个时段创建待执行实践与正式日程占位，服务端执行成功后才会生效。
          </p>
          <div className={styles.actionRow}>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={saving || pickedSlots.length === 0}
              onClick={() => void executeCommit(false)}
              data-testid="companion-schedule-confirm-submit"
            >
              {saving ? '正在写入服务端…' : '确认写入日程'}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={saving}
              onClick={() => setConfirmOpen(false)}
            >
              返回微调
            </button>
          </div>
        </div>
      )}

      {error && (
        <p className={styles.errorMsg} role="alert">
          {error}
        </p>
      )}

      {!confirmOpen && !conflictInfo && (
        <div className={styles.actionRow}>
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={saving || pickedSlots.length === 0}
            onClick={() => {
              setError(null);
              setConfirmOpen(true);
            }}
            data-testid="companion-schedule-adopt"
          >
            采用（{pickedSlots.length}）
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={saving}
            onClick={() => setEditing((v) => !v)}
          >
            {editing ? '完成修改' : '修改'}
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={saving}
            onClick={() => setStatus('deferred')}
          >
            暂存
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={saving}
            onClick={() => setStatus('ignored')}
            data-testid="companion-schedule-ignore"
          >
            忽略
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={saving}
            onClick={() => onContinueDiscuss('关于刚才的日程时间建议，我想调整一下：')}
          >
            继续讨论
          </button>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 3. 知识关联建议内联卡片（采用 / 修改 / 暂存 / 忽略 / 继续讨论）
// ============================================================================

export type KnowledgeRelationSuggestion = {
  sourceRef: string;
  sourceTitle: string;
  targetRef: string;
  targetTitle: string;
  relationType: 'related' | 'supports' | 'contradicts' | 'depends_on';
  basis: string;
};

const RELATION_LABEL: Record<KnowledgeRelationSuggestion['relationType'], string> = {
  related: '相关联',
  supports: '提供依据/支撑',
  depends_on: '前置依赖',
  contradicts: '存在张力/对比',
};

export function InlineKnowledgeSuggestionCard({
  suggestion,
  onContinueDiscuss,
  onSaved,
}: {
  suggestion: KnowledgeRelationSuggestion;
  onContinueDiscuss: (hint: string) => void;
  onSaved?: () => void;
}) {
  const [relationType, setRelationType] = useState<KnowledgeRelationSuggestion['relationType']>(
    suggestion.relationType
  );
  const [basis, setBasis] = useState(suggestion.basis);
  const [editing, setEditing] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [status, setStatus] = useState<'pending' | 'deferred' | 'ignored' | 'committed'>('pending');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (status === 'ignored') {
    return (
      <div className={styles.inlineCardQuiet} data-testid="companion-knowledge-ignored">
        <span>已忽略知识关联建议（未修改知识网络）。</span>
        <button type="button" className={styles.linkBtn} onClick={() => setStatus('pending')}>
          重新查看
        </button>
      </div>
    );
  }

  if (status === 'deferred') {
    return (
      <div className={styles.inlineCardQuiet} data-testid="companion-knowledge-deferred">
        <span>已暂存这条知识关联建议。</span>
        <button type="button" className={styles.linkBtn} onClick={() => setStatus('pending')}>
          展开确认
        </button>
      </div>
    );
  }

  if (status === 'committed') {
    return (
      <div className={styles.inlineCardQuiet} data-testid="companion-knowledge-committed">
        <span className={styles.doneMsg} role="status">
          已建立知识关联：「{suggestion.sourceTitle}」— {RELATION_LABEL[relationType]} —「
          {suggestion.targetTitle}」
        </span>
        <Link
          to={`/graph?focus=${encodeURIComponent(suggestion.sourceRef)}`}
          className={styles.linkBtn}
        >
          在知识网络中查看 →
        </Link>
      </div>
    );
  }

  async function confirmCreateRelation() {
    if (!basis.trim()) {
      setError('请填写简短的关联依据说明。');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.createKnowledgeRelation({
        sourceRef: suggestion.sourceRef,
        targetRef: suggestion.targetRef,
        type: relationType,
        basis: basis.trim().slice(0, 300),
      });
      setConfirmOpen(false);
      setStatus('committed');
      onSaved?.();
    } catch (e) {
      if (e instanceof ApiError && e.body?.error === 'knowledge_relation_exists') {
        setConfirmOpen(false);
        setStatus('committed');
        onSaved?.();
        return;
      }
      setError(
        e instanceof ApiError
          ? e.body?.message || '建立知识关联失败，请稍后重试。'
          : '网络异常，关联尚未建立，请重试。'
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className={styles.inlineCard} data-testid="companion-knowledge-suggestion">
      <div className={styles.cardHead}>
        <div className={styles.cardTitleWrap}>
          <span className={styles.cardLabel}>知识关联建议</span>
          <span className={styles.cardSub}>确认后才会写入个人知识网络</span>
        </div>
      </div>

      <p className={styles.cardDesc}>
        「{suggestion.sourceTitle}」与「{suggestion.targetTitle}」· 关系：{RELATION_LABEL[relationType]}
      </p>

      {editing ? (
        <div className={styles.editGrid}>
          <select
            className={styles.smallSelect}
            value={relationType}
            aria-label="关系类型"
            onChange={(e) =>
              setRelationType(e.target.value as KnowledgeRelationSuggestion['relationType'])
            }
          >
            <option value="related">相关联</option>
            <option value="supports">提供依据/支撑</option>
            <option value="depends_on">前置依赖</option>
            <option value="contradicts">存在张力/对比</option>
          </select>
          <input
            type="text"
            className={styles.smallInput}
            style={{ flex: 1, minWidth: 200 }}
            value={basis}
            maxLength={300}
            aria-label="关联依据说明"
            onChange={(e) => setBasis(e.target.value)}
          />
        </div>
      ) : (
        <span className={styles.cardSub}>依据：{basis}</span>
      )}

      {confirmOpen && (
        <div className={styles.confirmPanel} data-testid="companion-knowledge-confirm-box">
          <span className={styles.confirmTitle}>确认写入个人知识网络</span>
          <p className={styles.confirmNote}>
            将在「{suggestion.sourceTitle}」与「{suggestion.targetTitle}」之间建立正式「
            {RELATION_LABEL[relationType]}」连接。
          </p>
          <div className={styles.actionRow}>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={saving}
              onClick={() => void confirmCreateRelation()}
              data-testid="companion-knowledge-confirm-submit"
            >
              {saving ? '正在保存…' : '确认建立关联'}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={saving}
              onClick={() => setConfirmOpen(false)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {error && (
        <p className={styles.errorMsg} role="alert">
          {error}
        </p>
      )}

      {!confirmOpen && (
        <div className={styles.actionRow}>
          <button
            type="button"
            className={styles.primaryBtn}
            disabled={saving}
            onClick={() => {
              setError(null);
              setConfirmOpen(true);
            }}
            data-testid="companion-knowledge-adopt"
          >
            采用
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={saving}
            onClick={() => setEditing((v) => !v)}
          >
            {editing ? '完成修改' : '修改'}
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={saving}
            onClick={() => setStatus('deferred')}
          >
            暂存
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={saving}
            onClick={() => setStatus('ignored')}
            data-testid="companion-knowledge-ignore"
          >
            忽略
          </button>
          <button
            type="button"
            className={styles.ghostBtn}
            disabled={saving}
            onClick={() =>
              onContinueDiscuss(
                `关于「${suggestion.sourceTitle}」与「${suggestion.targetTitle}」的联系，我想再聊聊：`
              )
            }
          >
            继续讨论
          </button>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 4. 401 登录会话原地恢复横幅（第十节：会话恢复，保留当前输入与对话不丢失）
// ============================================================================

export function SessionReauthBanner({
  defaultUsername = '',
  onRestored,
  onDismiss,
}: {
  defaultUsername?: string;
  onRestored: (username: string) => void;
  onDismiss?: () => void;
}) {
  const [username, setUsername] = useState(defaultUsername);
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleRestore(e: React.FormEvent) {
    e.preventDefault();
    if (!username.trim() || !password || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.createAccount(username.trim(), password);
      setPassword('');
      onRestored(res.username);
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.body?.message || '账号或密码不正确，请核对后重试。'
          : '网络连接失败，请确认服务运行后重试。'
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      className={styles.confirmPanel}
      onSubmit={handleRestore}
      data-testid="companion-session-reauth"
    >
      <div className={styles.cardHead}>
        <span className={styles.confirmTitle}>登录会话已过期 · 原地恢复会话</span>
        {onDismiss && (
          <button type="button" className={styles.ghostBtn} onClick={onDismiss}>
            稍后
          </button>
        )}
      </div>
      <p className={styles.confirmNote}>
        你的当前对话内容与未发送输入均已保留在页面中；验证后可直接继续刚才的操作。
      </p>
      <div className={styles.editGrid} style={{ borderTop: 0, paddingTop: 2 }}>
        <input
          type="text"
          className={styles.smallInput}
          placeholder="工作区用户名"
          aria-label="恢复会话用户名"
          value={username}
          onChange={(e) => setUsername(e.target.value)}
          required
        />
        <input
          type="password"
          className={styles.smallInput}
          placeholder="密码"
          aria-label="恢复会话密码"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
        />
        <button type="submit" className={styles.primaryBtn} disabled={submitting}>
          {submitting ? '正在恢复…' : '恢复会话'}
        </button>
      </div>
      {error && (
        <p className={styles.errorMsg} role="alert">
          {error}
        </p>
      )}
    </form>
  );
}
