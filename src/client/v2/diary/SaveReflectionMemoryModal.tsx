/**
 * src/client/v2/diary/SaveReflectionMemoryModal.tsx
 * 独立「保存为个人记忆」弹窗组件（暂未接入页面）。
 *
 * 设计与安全约束：
 *  - 由父组件传入已确认的个人反思、可选的真实来源候选列表与保存回调；
 *  - 本组件不直接调用任何后端写入接口，不自动写入个人记忆，不调用 AI；
 *  - 严守后端 /api/memories 与 memory_sources 交集约束，仅接受真实受支持的来源类型
 *    （capture / experience / attempt / topic / plan / conversation），
 *    绝不将日记 ID 冒充为行动 ID，也不允许绑定 resource 或已删除来源；
 *  - 支持编辑标题与内容、选择真实来源、选择记忆类别与可选范围/有效期、取消、
 *    提交中同步 ref + state 防重复且拦截误关闭、提交失败保留全部输入并展示可读错误；
 *  - 兼顾桌面居中弹窗、390px 手机底部抽屉、亮暗双主题与完整键盘操作（Focus Trap / Esc / IME 保护 / Ctrl+Enter）。
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  MEMORY_KIND_GROUP_HINT,
  MEMORY_KIND_OPTIONS,
  memoryErrorText,
  type MemoryKind,
  type MemoryScope,
} from '../../types';
import Button from '../ui/Button';
import { v2PortalHost } from '../ui/portalHost';
import Spinner from '../ui/Spinner';
import {
  buildDiaryMemorySourceCandidates,
  diaryMemorySourceTypeLabel,
  diaryMemorySourceTypeOf,
  formatReflectionMemorySaveError,
  isSupportedDiaryMemorySourceRef,
  parseMemoryValidUntilInput,
  partitionDiaryMemorySourceOptions,
  SUPPORTED_DIARY_MEMORY_SOURCE_TYPES,
  toCreateMemoryInput,
  type DiaryMemorySourceOption,
  type DiaryMemorySourceStatus,
  type DiaryMemorySourceType,
  type ExcludedDiaryMemorySource,
  type SaveReflectionMemoryPayload,
  type UsableDiaryMemorySource,
} from './reflectionMemorySources';
import styles from './SaveReflectionMemoryModal.module.css';

export const MAX_MEMORY_TITLE_LENGTH = 160;
export const MAX_MEMORY_CONTENT_LENGTH = 2000;

export {
  buildDiaryMemorySourceCandidates,
  diaryMemorySourceTypeLabel,
  diaryMemorySourceTypeOf,
  isSupportedDiaryMemorySourceRef,
  partitionDiaryMemorySourceOptions,
  SUPPORTED_DIARY_MEMORY_SOURCE_TYPES,
  toCreateMemoryInput,
};
export type {
  DiaryMemorySourceOption,
  DiaryMemorySourceStatus,
  DiaryMemorySourceType,
  ExcludedDiaryMemorySource,
  SaveReflectionMemoryPayload,
  UsableDiaryMemorySource,
};

export type DiaryTopicOption = {
  readonly id: string;
  readonly name: string;
};

export type SaveReflectionMemoryModalProps = {
  open: boolean;
  /** 父组件传入的已确认个人反思文本（仅作为初始编辑草稿，不会自动写入） */
  reflectionText: string;
  /** 所属日记日期（如 `2026-12-23`），仅作只读上下文展示与透传，不作为 `sourceRef` */
  dateKey?: string;
  /** 已确认日记的版本号（如 1、2），用于只读展示「源自已确认 v{n}」 */
  diaryRevision?: number | null;
  /** 可选：父组件传入的真实来源候选列表 */
  sourceOptions?: readonly DiaryMemorySourceOption[];
  /** 可选：默认选中的真实来源引用（若不合法或不可用会被安全忽略） */
  defaultSourceRef?: string | null;
  /** 可选：默认标题（留空时保存为 undefined，由服务端/列表取正文首句） */
  defaultTitle?: string;
  /** 可选：默认记忆类别（默认 `conclusion`「个人结论」） */
  defaultKind?: MemoryKind;
  /** 可选：可供绑定的主题列表；未传或为空时仅开放「全局通用」 */
  topics?: readonly DiaryTopicOption[];
  /** 可选：外部提交中状态，与内部 submitting 状态叠加防重复 */
  saving?: boolean;
  /** 可选：父组件传入的外部提示错误（如后端不可达） */
  externalError?: string | null;
  /** 可选：无可用来源时引导用户手动另存为念头的回调（只做引导，绝不自动写入） */
  onGuideSyncCapture?: () => void;
  /** 可选：无可用来源引导按钮文案 */
  noSourceActionLabel?: string;
  /** 取消 / 关闭回调（提交中会被组件拦截） */
  onCancel: () => void;
  /** 显式确认保存回调：抛错或 reject 时保留全部输入并在弹窗内显示错误 */
  onSave: (payload: SaveReflectionMemoryPayload) => Promise<void> | void;
};

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter((el) => {
    if (el.getAttribute('aria-hidden') === 'true') return false;
    const closedDetails = el.closest('details:not([open])');
    if (closedDetails) {
      const isDirectSummary =
        el.tagName === 'SUMMARY' && el.parentElement === closedDetails;
      if (!isDirectSummary) return false;
    }
    return el.getClientRects().length > 0;
  });
}

function formatSaveError(err: unknown): string {
  return formatReflectionMemorySaveError(err, memoryErrorText);
}

export default function SaveReflectionMemoryModal({
  open,
  reflectionText,
  dateKey,
  diaryRevision,
  sourceOptions,
  defaultSourceRef,
  defaultTitle = '',
  defaultKind = 'conclusion',
  topics = [],
  saving = false,
  externalError = null,
  onGuideSyncCapture,
  noSourceActionLabel = '返回日记，查看「另存为念头」',
  onCancel,
  onSave,
}: SaveReflectionMemoryModalProps) {
  const titleId = useId();
  const descId = useId();
  const titleInputId = useId();
  const titleErrorId = useId();
  const contentInputId = useId();
  const contentHintId = useId();
  const contentErrorId = useId();
  const kindInputId = useId();
  const sourceInputId = useId();
  const sourceErrorId = useId();
  const scopeInputId = useId();
  const topicInputId = useId();
  const validUntilInputId = useId();
  const validUntilErrorId = useId();

  const panelRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const contentInputRef = useRef<HTMLTextAreaElement>(null);
  const sourceSelectRef = useRef<HTMLSelectElement>(null);
  const topicSelectRef = useRef<HTMLSelectElement>(null);
  const validUntilInputRef = useRef<HTMLInputElement>(null);
  const moreDetailsRef = useRef<HTMLDetailsElement>(null);
  const errorBoxRef = useRef<HTMLDivElement>(null);
  const pointerDownOnOverlayRef = useRef(false);
  const submittingRef = useRef(false);
  const wasOpenRef = useRef(false);
  const mountedRef = useRef(true);
  const suppressRestoreFocusRef = useRef(false);

  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [kind, setKind] = useState<MemoryKind>(defaultKind);
  const [sourceRef, setSourceRef] = useState('');
  const [scope, setScope] = useState<MemoryScope>('global');
  const [topicId, setTopicId] = useState('');
  const [validUntil, setValidUntil] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<{
    title?: string;
    content?: string;
    sourceRef?: string;
    topicId?: string;
    validUntil?: string;
  }>({});

  const isBusy = submitting || saving;
  const { usable: usableSources, excluded: excludedSources } = useMemo(
    () => partitionDiaryMemorySourceOptions(sourceOptions),
    [sourceOptions]
  );

  const latestOnCancelRef = useRef(onCancel);
  const latestIsBusyRef = useRef(isBusy);
  latestOnCancelRef.current = onCancel;
  latestIsBusyRef.current = isBusy;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // 仅在 open 从 false -> true 时初始化一次表单草稿，避免父组件重渲染覆盖用户编辑或失败后的输入
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      const initialUsable = partitionDiaryMemorySourceOptions(sourceOptions).usable;
      const preferredRef = defaultSourceRef?.trim() ?? '';
      const validPreferred = preferredRef && initialUsable.some((s) => s.sourceRef === preferredRef);
      const initialSourceRef = validPreferred ? preferredRef : initialUsable[0]?.sourceRef ?? '';

      setTitle(defaultTitle);
      setContent(reflectionText);
      setKind(defaultKind);
      setSourceRef(initialSourceRef);
      setScope('global');
      setTopicId(topics[0]?.id ?? '');
      setValidUntil('');
      setSubmitting(false);
      submittingRef.current = false;
      setSubmitError(null);
      setFieldErrors({});
    }
    wasOpenRef.current = open;
  }, [open, reflectionText, defaultTitle, defaultKind, defaultSourceRef, sourceOptions, topics]);

  // 若打开期间已选来源被父组件标记为删除/移除，清空选中项防止提交失效引用（绝不重置用户编辑的标题/内容）
  useEffect(() => {
    if (!open || !sourceRef) return;
    const stillUsable = usableSources.some((item) => item.sourceRef === sourceRef);
    if (!stillUsable) {
      setSourceRef('');
      setFieldErrors((prev) => ({
        ...prev,
        sourceRef: '原来的来源已不可用，请重新选择。',
      }));
    }
  }, [open, sourceRef, usableSources]);

  // 主题列表可能在弹窗内刷新。不能把已移除的主题写回，也不能自行扩大为全局记忆。
  const selectedTopicId = topics.some((topic) => topic.id === topicId) ? topicId : '';
  useEffect(() => {
    if (!open || scope !== 'topic' || !topicId || selectedTopicId) return;
    setTopicId('');
    setFieldErrors((prev) => ({ ...prev, topicId: '原主题已不可用，请重新选择主题或适用范围。' }));
  }, [open, scope, topicId, selectedTopicId]);

  // 弹窗打开期间：键盘 Esc（IME 保护）、Tab Focus Trap、背景滚动锁定与关闭后焦点返还
  useEffect(() => {
    if (!open) return;
    suppressRestoreFocusRef.current = false;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    const focusTimer = window.setTimeout(() => {
      const panel = panelRef.current;
      if (!panel || panel.contains(document.activeElement)) return;
      const preferTarget = contentInputRef.current && !contentInputRef.current.value.trim()
        ? contentInputRef.current
        : titleInputRef.current;
      (preferTarget ?? panel).focus();
    }, 0);

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (event.isComposing) return;
        event.preventDefault();
        event.stopPropagation();
        if (latestIsBusyRef.current || submittingRef.current) return;
        latestOnCancelRef.current();
        return;
      }
      if (event.key === 'Tab' && panelRef.current) {
        const focusables = getFocusableElements(panelRef.current);
        if (focusables.length === 0) {
          event.preventDefault();
          panelRef.current.focus();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (event.shiftKey) {
          if (!current || current === first || !panelRef.current.contains(current)) {
            event.preventDefault();
            last.focus();
          }
        } else if (!current || current === last || !panelRef.current.contains(current)) {
          event.preventDefault();
          first.focus();
        }
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener('keydown', onKeyDown, true);
      document.body.style.overflow = prevBodyOverflow;
      if (!suppressRestoreFocusRef.current && opener && opener.isConnected) {
        opener.focus();
      }
      suppressRestoreFocusRef.current = false;
    };
  }, [open]);

  // 提交失败时将错误提示滚入可视区，确保桌面与 390px 手机端都能立即看到
  useEffect(() => {
    if (submitError && errorBoxRef.current) {
      errorBoxRef.current.scrollIntoView?.({ block: 'nearest' });
    }
  }, [submitError]);

  if (!open) return null;

  const selectedSource = usableSources.find((item) => item.sourceRef === sourceRef) ?? null;
  const trimmedTitleLength = title.trim().length;
  const trimmedContentLength = content.trim().length;
  const titleOverLimit = trimmedTitleLength > MAX_MEMORY_TITLE_LENGTH;
  const contentOverLimit = trimmedContentLength > MAX_MEMORY_CONTENT_LENGTH;
  const hasUsableSources = usableSources.length > 0;
  const combinedError = submitError || externalError || null;

  function requestClose() {
    if (isBusy || submittingRef.current) return;
    onCancel();
  }

  function handleGuideSyncCaptureClick() {
    if (isBusy || submittingRef.current || !onGuideSyncCapture) return;
    // 由外部引导逻辑接管关闭后的焦点目标，避免弹窗卸载时异步返还焦点给原触发按钮造成覆盖竞态
    suppressRestoreFocusRef.current = true;
    onGuideSyncCapture();
  }

  function handleOverlayPointerDown(e: ReactPointerEvent<HTMLDivElement>) {
    pointerDownOnOverlayRef.current = e.target === e.currentTarget;
  }

  function handleOverlayPointerUp(e: ReactPointerEvent<HTMLDivElement>) {
    const shouldClose = pointerDownOnOverlayRef.current && e.target === e.currentTarget;
    pointerDownOnOverlayRef.current = false;
    if (shouldClose) requestClose();
  }

  function validateForm(): { payload: SaveReflectionMemoryPayload | null } {
    const nextErrors: typeof fieldErrors = {};
    const trimmedTitle = title.trim();
    const trimmedContent = content.trim();
    const trimmedSource = sourceRef.trim();

    if (trimmedTitle.length > MAX_MEMORY_TITLE_LENGTH) {
      nextErrors.title = `标题最多 ${MAX_MEMORY_TITLE_LENGTH} 个字符，当前 ${trimmedTitle.length} 个。`;
    }
    if (!trimmedContent) {
      nextErrors.content = '请填写要保存为个人记忆的内容。';
    } else if (trimmedContent.length > MAX_MEMORY_CONTENT_LENGTH) {
      nextErrors.content = `内容最多 ${MAX_MEMORY_CONTENT_LENGTH} 个字符，当前 ${trimmedContent.length} 个，请适当精简后再保存。`;
    }

    if (!trimmedSource) {
      nextErrors.sourceRef = hasUsableSources
        ? '请选择一条来源记录。'
        : '请先添加一条来源记录。';
    } else if (!usableSources.some((item) => item.sourceRef === trimmedSource)) {
      nextErrors.sourceRef = '这条来源已不可用，请重新选择。';
    }

    if (scope === 'topic' && !selectedTopicId) {
      nextErrors.topicId = '请选择一个有效主题，或更改适用范围。';
    }

    let validUntilMs: number | undefined;
    if (validUntil.trim()) {
      const parsed = parseMemoryValidUntilInput(validUntil);
      if (parsed === null) {
        nextErrors.validUntil = '请填写有效日期，或留空。';
      } else {
        validUntilMs = parsed;
      }
    }

    setFieldErrors(nextErrors);
    if (Object.keys(nextErrors).length > 0) {
      if (nextErrors.title) titleInputRef.current?.focus();
      else if (nextErrors.content) contentInputRef.current?.focus();
      else if (nextErrors.sourceRef) sourceSelectRef.current?.focus();
      else if (nextErrors.topicId || nextErrors.validUntil) {
        if (moreDetailsRef.current) moreDetailsRef.current.open = true;
        window.setTimeout(() => {
          if (nextErrors.topicId) topicSelectRef.current?.focus();
          else if (nextErrors.validUntil) validUntilInputRef.current?.focus();
        }, 0);
      }
      return { payload: null };
    }

    const payload: SaveReflectionMemoryPayload = {
      ...(trimmedTitle ? { title: trimmedTitle } : {}),
      content: trimmedContent,
      kind,
      sourceRef: trimmedSource,
      scope,
      ...(scope === 'topic' ? { topicId: selectedTopicId } : {}),
      ...(validUntilMs !== undefined ? { validUntil: validUntilMs } : {}),
      ...(dateKey ? { originDateKey: dateKey } : {}),
      ...(diaryRevision !== undefined ? { originDiaryRevision: diaryRevision } : {}),
    };
    return { payload };
  }

  async function submitValidatedForm() {
    if (submittingRef.current || saving) return;
    setSubmitError(null);
    const { payload } = validateForm();
    if (!payload) return;

    submittingRef.current = true;
    setSubmitting(true);
    try {
      await onSave(payload);
    } catch (err) {
      if (mountedRef.current) {
        setSubmitError(formatSaveError(err));
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  }

  function handleFormSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void submitValidatedForm();
  }

  function handleInputKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key === 'Enter' && e.nativeEvent.isComposing) {
      e.preventDefault();
    }
  }

  function handleTextareaKeyDown(e: ReactKeyboardEvent<HTMLTextAreaElement>) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!hasUsableSources || isBusy) return;
      void submitValidatedForm();
    }
  }

  const originMetaParts: string[] = [];
  if (diaryRevision !== undefined && diaryRevision !== null && diaryRevision > 0) {
    originMetaParts.push(`源自已确认反思 · v${diaryRevision}`);
  } else {
    originMetaParts.push('来自日记个人反思');
  }
  if (dateKey) originMetaParts.push(dateKey);

  return createPortal(
    <div
      className={styles.overlay}
      onPointerDown={handleOverlayPointerDown}
      onPointerUp={handleOverlayPointerUp}
      data-testid="save-reflection-memory-overlay"
    >
      <div
        ref={panelRef}
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        aria-busy={isBusy}
        tabIndex={-1}
        data-testid="save-reflection-memory-modal"
      >
        <div className={styles.head}>
          <div className={styles.headTitleGroup}>
            <div className={styles.eyebrow}>
              <span className={styles.eyebrowBar} aria-hidden="true" />
              <span>{originMetaParts.join(' · ')}</span>
            </div>
            <h2 id={titleId} className={styles.title}>
              保存为个人记忆
            </h2>
          </div>
          <button
            type="button"
            className={styles.closeBtn}
            onClick={requestClose}
            disabled={isBusy}
            aria-label={isBusy ? '正在保存，暂不可关闭' : '关闭弹窗'}
            data-testid="save-reflection-memory-close"
          >
            ×
          </button>
        </div>

        <form className={styles.form} onSubmit={handleFormSubmit} noValidate>
          <div className={styles.body}>
            <p id={descId} className={styles.lead}>
              核对反思和来源，确认后再保存。这里的修改不会改动原日记，也不会调用 AI。
            </p>

            {combinedError && (
              <div
                ref={errorBoxRef}
                className={styles.errorBanner}
                role="alert"
                data-testid="save-reflection-memory-error"
              >
                {combinedError}
              </div>
            )}

            <div className={styles.field}>
              <div className={styles.labelRow}>
                <label htmlFor={titleInputId} className={styles.label}>
                  标题（可选）
                </label>
                <span className={titleOverLimit ? styles.counterErr : styles.counter}>
                  {trimmedTitleLength} / {MAX_MEMORY_TITLE_LENGTH}
                </span>
              </div>
              <input
                ref={titleInputRef}
                id={titleInputId}
                type="text"
                className={`${styles.input} ${fieldErrors.title || titleOverLimit ? styles.inputInvalid : ''}`}
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  if (fieldErrors.title) {
                    setFieldErrors((prev) => ({ ...prev, title: undefined }));
                  }
                }}
                onKeyDown={handleInputKeyDown}
                placeholder="留空时自动取内容首句"
                disabled={isBusy}
                aria-invalid={Boolean(fieldErrors.title || titleOverLimit)}
                aria-describedby={fieldErrors.title ? titleErrorId : undefined}
                data-testid="save-reflection-memory-title"
              />
              {fieldErrors.title && (
                <p id={titleErrorId} className={styles.fieldError} role="alert">
                  {fieldErrors.title}
                </p>
              )}
            </div>

            <div className={styles.field}>
              <div className={styles.labelRow}>
                <label htmlFor={contentInputId} className={styles.label}>
                  记忆内容 <span className={styles.requiredMark} aria-hidden="true">*</span>
                </label>
                <span className={contentOverLimit ? styles.counterErr : styles.counter}>
                  {trimmedContentLength} / {MAX_MEMORY_CONTENT_LENGTH}
                </span>
              </div>
              <textarea
                ref={contentInputRef}
                id={contentInputId}
                className={`${styles.textarea} ${fieldErrors.content || contentOverLimit ? styles.inputInvalid : ''}`}
                value={content}
                onChange={(e) => {
                  setContent(e.target.value);
                  if (fieldErrors.content) {
                    setFieldErrors((prev) => ({ ...prev, content: undefined }));
                  }
                }}
                onKeyDown={handleTextareaKeyDown}
                placeholder="核对或编辑希望长期记住的个人反思内容…"
                rows={5}
                disabled={isBusy}
                aria-required="true"
                aria-invalid={Boolean(fieldErrors.content || contentOverLimit)}
                aria-describedby={fieldErrors.content ? `${contentHintId} ${contentErrorId}` : contentHintId}
                data-testid="save-reflection-memory-content"
              />
              <p id={contentHintId} className={styles.hint}>
                {reflectionText.trim()
                  ? '可以只保留希望以后记住的部分。'
                  : '请填写想记住的内容。'}
              </p>
              {fieldErrors.content && (
                <p id={contentErrorId} className={styles.fieldError} role="alert">
                  {fieldErrors.content}
                </p>
              )}
            </div>

            <div className={styles.field}>
              <label htmlFor={kindInputId} className={styles.label}>
                记忆类别
              </label>
              <select
                id={kindInputId}
                className={styles.select}
                value={kind}
                onChange={(e) => setKind(e.target.value as MemoryKind)}
                disabled={isBusy}
                data-testid="save-reflection-memory-kind"
              >
                {MEMORY_KIND_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <p className={styles.hint}>
                {MEMORY_KIND_GROUP_HINT[kind]}
              </p>
            </div>

            <div className={styles.field}>
              {hasUsableSources ? (
                <label htmlFor={sourceInputId} className={styles.label}>
                  来源记录 <span className={styles.requiredMark} aria-hidden="true">*</span>
                </label>
              ) : (
                <span id={sourceInputId} className={styles.label}>
                  来源记录 <span className={styles.requiredMark} aria-hidden="true">*</span>
                </span>
              )}

              {hasUsableSources ? (
                <>
                  <select
                    ref={sourceSelectRef}
                    id={sourceInputId}
                    className={`${styles.select} ${fieldErrors.sourceRef ? styles.inputInvalid : ''}`}
                    value={sourceRef}
                    onChange={(e) => {
                      setSourceRef(e.target.value);
                      if (fieldErrors.sourceRef) {
                        setFieldErrors((prev) => ({ ...prev, sourceRef: undefined }));
                      }
                    }}
                    disabled={isBusy}
                    aria-required="true"
                    aria-invalid={Boolean(fieldErrors.sourceRef)}
                    aria-describedby={fieldErrors.sourceRef ? sourceErrorId : undefined}
                    data-testid="save-reflection-memory-source"
                  >
                    <option value="">请选择来源记录</option>
                    {usableSources.map((opt) => (
                      <option key={opt.sourceRef} value={opt.sourceRef}>
                        [{opt.typeLabel}] {opt.label}
                      </option>
                    ))}
                  </select>

                  {selectedSource && (
                    <div className={styles.sourcePreview} data-testid="save-reflection-memory-source-preview">
                      <div className={styles.sourcePreviewMeta}>
                        <span className={styles.sourceTypeTag}>{selectedSource.typeLabel}</span>
                        <span className={styles.sourceRefCode}>{selectedSource.sourceRef}</span>
                        {selectedSource.revision !== undefined && selectedSource.revision !== null && (
                          <span className={styles.sourceMetaText}>v{selectedSource.revision}</span>
                        )}
                        {selectedSource.status === 'updated' && (
                          <span className={styles.sourceUpdatedTag}>源记录已更新</span>
                        )}
                        {selectedSource.meta && (
                          <span className={styles.sourceMetaText}>{selectedSource.meta}</span>
                        )}
                      </div>
                      {selectedSource.excerpt && (
                        <p className={styles.sourceExcerpt}>{selectedSource.excerpt}</p>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <div
                  className={styles.emptySourceNotice}
                  role="status"
                  aria-labelledby={sourceInputId}
                  tabIndex={0}
                  data-testid="save-reflection-memory-no-source"
                >
                  <strong>还没有可用的来源</strong>
                  <p>
                    每条记忆都需要一条能回看的来源，日记本身暂时不能作为来源。
                    {onGuideSyncCapture
                      ? '可以返回日记，点击「另存为念头」，再来保存记忆。'
                      : '请先关联一条念头、行动或经验。'}
                  </p>
                  {onGuideSyncCapture && (
                    <div className={styles.emptySourceActions}>
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={isBusy}
                        onClick={handleGuideSyncCaptureClick}
                        data-testid="save-reflection-memory-guide-sync"
                      >
                        {noSourceActionLabel}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {fieldErrors.sourceRef && (
                <p id={sourceErrorId} className={styles.fieldError} role="alert">
                  {fieldErrors.sourceRef}
                </p>
              )}

              {excludedSources.length > 0 && (
                <details className={styles.excludedDetails}>
                  <summary className={styles.detailsSummary}>
                    已排除 {excludedSources.length} 项暂不可绑定的来源
                  </summary>
                  <ul className={styles.excludedList}>
                    {excludedSources.map((item, idx) => (
                      <li key={`${item.option.sourceRef || 'invalid'}-${idx}`} className={styles.excludedItem}>
                        <div className={styles.excludedHead}>
                          <span className={styles.excludedLabel}>
                            {item.option.label || item.option.sourceRef || '未命名来源'}
                          </span>
                          {item.option.sourceRef && (
                            <code className={styles.sourceRefCode}>{item.option.sourceRef}</code>
                          )}
                        </div>
                        <p className={styles.excludedReason}>{item.reason}</p>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>

            <details ref={moreDetailsRef} className={styles.moreDetails}>
              <summary className={styles.detailsSummary}>更多选项（适用范围与有效期）</summary>
              <div className={styles.moreGrid}>
                <div className={styles.field}>
                  <label htmlFor={scopeInputId} className={styles.label}>
                    适用范围
                  </label>
                  <select
                    id={scopeInputId}
                    className={styles.select}
                    value={scope}
                    onChange={(e) => {
                      const nextScope = e.target.value as MemoryScope;
                      setScope(nextScope);
                      if (nextScope === 'topic' && !topicId && topics[0]) {
                        setTopicId(topics[0].id);
                      }
                      if (fieldErrors.topicId) {
                        setFieldErrors((prev) => ({ ...prev, topicId: undefined }));
                      }
                    }}
                    disabled={isBusy}
                    data-testid="save-reflection-memory-scope"
                  >
                    <option value="global">全局通用</option>
                    <option value="topic" disabled={topics.length === 0}>
                      仅限指定主题{topics.length === 0 ? '（暂无可选主题）' : ''}
                    </option>
                  </select>
                </div>

                {scope === 'topic' && (
                  <div className={styles.field}>
                    <label htmlFor={topicInputId} className={styles.label}>
                      所属主题
                    </label>
                    <select
                      ref={topicSelectRef}
                      id={topicInputId}
                      className={`${styles.select} ${fieldErrors.topicId ? styles.inputInvalid : ''}`}
                      value={selectedTopicId}
                      onChange={(e) => {
                        setTopicId(e.target.value);
                        if (fieldErrors.topicId) {
                          setFieldErrors((prev) => ({ ...prev, topicId: undefined }));
                        }
                      }}
                      disabled={isBusy}
                      aria-invalid={Boolean(fieldErrors.topicId)}
                      data-testid="save-reflection-memory-topic"
                    >
                      <option value="">{topics.length ? '请选择所属主题' : '暂无可用主题'}</option>
                      {topics.map((topic) => (
                        <option key={topic.id} value={topic.id}>
                          {topic.name}
                        </option>
                      ))}
                    </select>
                    {fieldErrors.topicId && (
                      <p className={styles.fieldError} role="alert">
                        {fieldErrors.topicId}
                      </p>
                    )}
                  </div>
                )}

                <div className={styles.field}>
                  <label htmlFor={validUntilInputId} className={styles.label}>
                    有效期至{kind === 'contextual_fact' ? '（留空为稳定事实）' : '（可选）'}
                  </label>
                  <input
                    ref={validUntilInputRef}
                    id={validUntilInputId}
                    type="date"
                    className={`${styles.input} ${styles.dateInput} ${fieldErrors.validUntil ? styles.inputInvalid : ''}`}
                    value={validUntil}
                    onChange={(e) => {
                      setValidUntil(e.target.value);
                      if (fieldErrors.validUntil) {
                        setFieldErrors((prev) => ({ ...prev, validUntil: undefined }));
                      }
                    }}
                    disabled={isBusy}
                    aria-invalid={Boolean(fieldErrors.validUntil)}
                    aria-describedby={fieldErrors.validUntil ? validUntilErrorId : undefined}
                    data-testid="save-reflection-memory-valid-until"
                  />
                  {fieldErrors.validUntil && (
                    <p id={validUntilErrorId} className={styles.fieldError} role="alert">
                      {fieldErrors.validUntil}
                    </p>
                  )}
                </div>
              </div>
            </details>
          </div>

          <div className={styles.foot}>
            <span className={styles.footMeta} data-busy={isBusy ? 'true' : 'false'}>
              {isBusy ? '正在保存，请勿关闭弹窗…' : 'Ctrl / ⌘ + Enter 保存 · Esc 取消'}
            </span>
            <div className={styles.footActions}>
              <Button
                variant="ghost"
                onClick={requestClose}
                disabled={isBusy}
                data-testid="save-reflection-memory-cancel"
              >
                取消
              </Button>
              <Button
                type="submit"
                variant="primary"
                disabled={isBusy || !hasUsableSources}
                data-testid="save-reflection-memory-submit"
              >
                {isBusy && <Spinner size={13} hideLabel />}
                {isBusy ? '保存中…' : '保存为个人记忆'}
              </Button>
            </div>
          </div>
        </form>
      </div>
    </div>,
    v2PortalHost()
  );
}
