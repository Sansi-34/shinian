// 拾念 · 轻量记忆保存建议条
// 严格遵循极简克制原则：绝不弹窗，不强迫用户管理所有候选记忆。
// 支持两类真实服务端路径：
// 1. candidateMemory（服务端已提取 status='candidate' 的候选记忆）：
//    保存 ->（若有修改先 PATCH）调用 POST /api/memories/:id/confirm（可选 supersedes 取代冲突旧记忆）
//    忽略 -> 收起稍后处理，或点击「拒绝候选」调用 POST /api/memories/:id/reject 移除
// 2. 从真实业务记录主动保存：
//    保存 -> POST /api/memories（直接 active + user_confirmed）
//    稍后确认 -> POST /api/ai/memory-candidates（写入服务端 candidate）
import { useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import {
  MEMORY_KIND_LABEL,
  MEMORY_KIND_OPTIONS,
  memoryErrorText,
  type MemoryCandidateConflict,
  type MemoryKind,
  type PersonalMemory,
} from '../../types';
import { refToHref } from './ContextSourcesPanel';
import styles from './MemorySuggestionBanner.module.css';

export default function MemorySuggestionBanner({
  candidateMemory,
  conflicts = [],
  initialKind = 'preference',
  initialContent = '',
  sourceRef: propSourceRef,
  sourceTitle,
  topicId,
  promptText,
  onSaved,
  onRejected,
  onDismiss,
}: {
  /** 后端返回的真实候选记忆（status === 'candidate'） */
  candidateMemory?: PersonalMemory | null;
  /** 后端返回的同类同范围冲突记忆列表 */
  conflicts?: MemoryCandidateConflict[];
  initialKind?: MemoryKind;
  initialContent?: string;
  sourceRef?: string;
  sourceTitle?: string;
  topicId?: string | null;
  promptText?: string;
  onSaved?: (memory: PersonalMemory) => void;
  onRejected?: (memoryId: string) => void;
  onDismiss?: () => void;
}) {
  const effectiveSourceRef = candidateMemory?.sourceRef ?? propSourceRef ?? '';
  const [editing, setEditing] = useState(false);
  const [kind, setKind] = useState<MemoryKind>(candidateMemory?.kind ?? initialKind);
  const [content, setContent] = useState(candidateMemory?.content ?? initialContent);
  const [validUntilDate, setValidUntilDate] = useState<string>(() => {
    if (candidateMemory?.validUntil) {
      return new Date(candidateMemory.validUntil).toISOString().slice(0, 10);
    }
    return '';
  });
  const [supersedeConflicts, setSupersedeConflicts] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<PersonalMemory | null>(null);
  const [rejectedDone, setRejectedDone] = useState(false);
  const [queuedNote, setQueuedNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const sourceHref = refToHref(effectiveSourceRef, null);
  const defaultPrompt = candidateMemory
    ? '识别到一条可保存的候选记忆（未确认前不会进入 AI 上下文）'
    : '是否将这条记录中的关键信息保存为个人记忆？';

  function computeValidUntilMs(): number | undefined {
    if (!validUntilDate) return undefined;
    const ms = new Date(`${validUntilDate}T23:59:59`).getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }

  async function confirmSave() {
    const trimmed = content.trim();
    if (!trimmed) {
      setError('请填写记忆内容。');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const validUntilMs = computeValidUntilMs();
      if (candidateMemory) {
        let rev = candidateMemory.revision;
        const changed =
          kind !== candidateMemory.kind ||
          trimmed !== candidateMemory.content.trim() ||
          (validUntilMs ?? null) !== (candidateMemory.validUntil ?? null);
        if (changed) {
          const edited = await api.updateMemory(candidateMemory.id, {
            revision: rev,
            kind,
            content: trimmed.slice(0, 2000),
            validUntil: validUntilMs ?? null,
          });
          rev = edited.memory.revision;
        }
        const confirmed = await api.confirmMemoryCandidate(candidateMemory.id, {
          revision: rev,
          supersedes:
            supersedeConflicts && conflicts.length > 0
              ? conflicts.map((c) => c.id)
              : undefined,
        });
        setSaved(confirmed.memory);
        setEditing(false);
        onSaved?.(confirmed.memory);
      } else {
        const res = await api.createMemory({
          kind,
          content: trimmed.slice(0, 2000),
          sourceRef: effectiveSourceRef,
          scope: topicId ? 'topic' : 'global',
          topicId: topicId ?? undefined,
          validUntil: validUntilMs,
        });
        setSaved(res.memory);
        setEditing(false);
        onSaved?.(res.memory);
      }
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const msg =
        e instanceof ApiError && e.body?.message
          ? e.body.message
          : memoryErrorText(code, '保存个人记忆失败，请稍后重试。');
      setError(msg);
    } finally {
      setSaving(false);
    }
  }

  async function handleRejectCandidate() {
    if (!candidateMemory) {
      onDismiss?.();
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.rejectMemoryCandidate(candidateMemory.id, candidateMemory.revision);
      setRejectedDone(true);
      onRejected?.(candidateMemory.id);
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      setError(memoryErrorText(code, '移除候选记忆失败，请稍后重试。'));
    } finally {
      setSaving(false);
    }
  }

  async function saveToServerCandidate() {
    const trimmed = content.trim();
    if (!trimmed) {
      setError('请填写候选记忆内容。');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const res = await api.createMemoryCandidate({
        kind,
        content: trimmed.slice(0, 2000),
        sourceRef: effectiveSourceRef,
        scope: topicId ? 'topic' : 'global',
        topicId: topicId ?? undefined,
        validUntil: computeValidUntilMs(),
        basis: (promptText || defaultPrompt).slice(0, 200),
      });
      if (res.duplicateOf) {
        setQueuedNote('已存在相同内容的记忆或候选，未重复生成。');
      } else if (res.conflicts.length > 0) {
        setQueuedNote(
          `已存入候选记忆（与 ${res.conflicts.length} 条已有记忆内容不同，未覆盖旧记忆，可在个人记忆中核对）。`
        );
      } else {
        setQueuedNote('已存入候选记忆，确认前不会进入 AI 上下文。');
      }
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      setError(memoryErrorText(code, '暂存候选记忆失败，请稍后重试。'));
    } finally {
      setSaving(false);
    }
  }

  if (rejectedDone) {
    return null;
  }

  if (saved) {
    return (
      <div className={styles.bannerQuiet} data-testid="memory-suggestion-saved">
        <span className={styles.savedNote} role="status">
          已确认保存为个人记忆（{MEMORY_KIND_LABEL[saved.kind]}） ·{' '}
          <Link to={`/memories?focus=${encodeURIComponent(saved.id)}`} className={styles.sourceLink}>
            查看
          </Link>
        </span>
      </div>
    );
  }

  if (queuedNote) {
    return (
      <div className={styles.bannerQuiet} data-testid="memory-suggestion-queued">
        <span className={styles.prompt}>
          {queuedNote}{' '}
          <Link to="/memories?tab=candidate" className={styles.sourceLink}>
            查看候选 →
          </Link>
        </span>
      </div>
    );
  }

  return (
    <div className={styles.banner} data-testid="memory-suggestion-banner">
      <div className={styles.header}>
        <span className={styles.prompt}>{promptText || defaultPrompt}</span>
        {sourceHref && (
          <Link to={sourceHref} className={styles.sourceLink} data-testid="memory-suggestion-source">
            来源：{sourceTitle || effectiveSourceRef} →
          </Link>
        )}
      </div>

      {!editing ? (
        <p className={styles.preview}>
          <span className={styles.kindTag}>{MEMORY_KIND_LABEL[kind]}</span>
          {content}
        </p>
      ) : (
        <div className={styles.editArea}>
          <div className={styles.fieldRow}>
            <select
              className={styles.select}
              value={kind}
              onChange={(e) => setKind(e.target.value as MemoryKind)}
              aria-label="记忆类型"
              data-testid="memory-suggestion-kind"
            >
              {MEMORY_KIND_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
            {(kind === 'contextual_fact' || validUntilDate) && (
              <label className={styles.dateLabel}>
                <span>有效期至</span>
                <input
                  type="date"
                  className={styles.dateInput}
                  value={validUntilDate}
                  onChange={(e) => setValidUntilDate(e.target.value)}
                />
              </label>
            )}
          </div>
          <textarea
            className={styles.textarea}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            maxLength={2000}
            aria-label="编辑记忆内容"
            data-testid="memory-suggestion-input"
          />
        </div>
      )}

      {conflicts.length > 0 && (
        <div className={styles.conflictBox} data-testid="memory-suggestion-conflicts">
          <p className={styles.conflictText}>
            检测到同类记忆已有内容：「{conflicts[0].content.slice(0, 80)}」
          </p>
          <label className={styles.conflictCheck}>
            <input
              type="checkbox"
              checked={supersedeConflicts}
              onChange={(e) => setSupersedeConflicts(e.target.checked)}
            />
            <span>保存时取代这条旧记忆（不勾选则两者并存）</span>
          </label>
        </div>
      )}

      {error && (
        <p className={styles.error} role="alert">
          {error}
        </p>
      )}

      <div className={styles.actions}>
        <button
          type="button"
          className={styles.primaryBtn}
          onClick={() => void confirmSave()}
          disabled={saving}
          data-testid="memory-suggestion-save"
        >
          {saving ? '保存中…' : editing ? '保存修改' : '保存'}
        </button>
        {!editing ? (
          <button
            type="button"
            className={styles.textBtn}
            onClick={() => setEditing(true)}
            disabled={saving}
            data-testid="memory-suggestion-edit"
          >
            修改
          </button>
        ) : (
          <button
            type="button"
            className={styles.textBtn}
            onClick={() => setEditing(false)}
            disabled={saving}
          >
            取消修改
          </button>
        )}
        {!candidateMemory && (
          <button
            type="button"
            className={styles.textBtn}
            onClick={() => void saveToServerCandidate()}
            disabled={saving}
            data-testid="memory-suggestion-defer"
          >
            存为候选
          </button>
        )}
        {candidateMemory ? (
          <>
            {onDismiss && (
              <button
                type="button"
                className={styles.textBtn}
                onClick={onDismiss}
                disabled={saving}
                data-testid="memory-suggestion-later"
              >
                稍后
              </button>
            )}
            <button
              type="button"
              className={styles.textBtn}
              onClick={() => void handleRejectCandidate()}
              disabled={saving}
              data-testid="memory-suggestion-ignore"
            >
              忽略
            </button>
          </>
        ) : (
          onDismiss && (
            <button
              type="button"
              className={styles.textBtn}
              onClick={onDismiss}
              disabled={saving}
              data-testid="memory-suggestion-ignore"
            >
              忽略
            </button>
          )
        )}
      </div>
    </div>
  );
}
