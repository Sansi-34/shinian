// 拾念 V2 · AI 规划草案与正式计划通用编辑画布
// 支持三种模式：
// 1) draft：编辑 AI 规划草案，支持逐条勾选采纳/排除、修改文本与耗时、暂存、拒绝与进入确认；
// 2) manual：手动从零创建正式计划（无 AI 时同样完整可用）；
// 3) edit-plan：调整已有正式计划（沿用稳定 step.id，标明已有真实实践记录的步骤）。
import { useEffect, useMemo, useState } from 'react';
import type { PlanContent, PlanDraft, PlanStep, Topic } from '../../types';
import { PLAN_DRAFT_STATUS_LABEL } from '../../types';
import Button from '../ui/Button';
import Pill, { type StatusKind } from '../ui/Pill';
import HoldConfirm from '../ui/HoldConfirm';
import styles from './PlanDraftEditor.module.css';

export type EditableStep = PlanStep & {
  accepted: boolean;
  source: 'ai' | 'edited' | 'manual';
  expanded?: boolean;
};

function newStepId(): string {
  return 'step_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7);
}

function toEditableSteps(steps: PlanStep[], origin: 'ai' | 'manual'): EditableStep[] {
  return steps.map((s) => ({
    ...s,
    accepted: true,
    source: origin,
    expanded: Boolean(s.description?.trim()),
  }));
}

function draftStatusPill(draft: PlanDraft): { kind: StatusKind; label: string } {
  const base = PLAN_DRAFT_STATUS_LABEL[draft.status] ?? draft.status;
  if (draft.status === 'pending') return { kind: 'active', label: draft.targetPlanId ? '调整草案 · 待确认' : `AI 规划草案 · ${base}` };
  if (draft.status === 'deferred') return { kind: 'partial', label: `规划草案 · ${base}` };
  if (draft.status === 'accepted') return { kind: 'done', label: base };
  return { kind: 'idle', label: base };
}

export type PlanDraftEditorProps = {
  mode: 'draft' | 'manual' | 'edit-plan';
  initialContent: PlanContent;
  /** 仅 draft 模式传入 */
  draft?: PlanDraft;
  /** 可选：标记已有实践记录的步骤 ID 集合（edit-plan 模式用于温和提示保护事实） */
  practicedStepIds?: ReadonlySet<string>;
  /** 可选主题列表（manual 模式可选归属主题） */
  topics?: Topic[];
  initialTopicId?: string | null;
  busy?: boolean;
  /** 细分操作中状态（保存中 / 暂存中 / 拒绝中），避免文案含糊 */
  busyAction?: 'save' | 'defer' | 'reject' | 'submit' | null;
  error?: string | null;
  /** 版本冲突（409 revision_conflict）时显示拉取最新版按钮，同时保留用户编辑草稿 */
  conflictReloadAvailable?: boolean;
  onReloadLatest?: () => void | Promise<void>;
  notice?: string | null;
  /** draft 模式：保存草稿编辑但不确认 */
  onSaveDraft?: (content: PlanContent) => void | Promise<void>;
  /** draft 模式：暂存草案（带入当前最新编辑内容） */
  onDeferDraft?: (content: PlanContent, dirty: boolean) => void | Promise<void>;
  /** draft 模式：拒绝草案 */
  onRejectDraft?: () => void | Promise<void>;
  /** draft 模式：基于当前草案继续与 AI 讨论 */
  onContinueDiscuss?: (content: PlanContent) => void;
  /** draft 模式：进入用户确认流（仅含已勾选采纳的步骤） */
  onProceedConfirm?: (acceptedContent: PlanContent, excludedCount: number) => void;
  /** manual / edit-plan 模式：提交正式计划 */
  onSubmitPlan?: (content: PlanContent, topicId: string | null) => void | Promise<void>;
  onCancel?: () => void;
};

export default function PlanDraftEditor({
  mode,
  initialContent,
  draft,
  practicedStepIds,
  topics,
  initialTopicId = null,
  busy = false,
  busyAction = null,
  error,
  conflictReloadAvailable = false,
  onReloadLatest,
  notice,
  onSaveDraft,
  onDeferDraft,
  onRejectDraft,
  onContinueDiscuss,
  onProceedConfirm,
  onSubmitPlan,
  onCancel,
}: PlanDraftEditorProps) {
  const isDraft = mode === 'draft';
  const readOnly = isDraft && draft && draft.status !== 'pending' && draft.status !== 'deferred';

  const [title, setTitle] = useState(initialContent.title);
  const [goal, setGoal] = useState(initialContent.goal);
  const [constraints, setConstraints] = useState(initialContent.adjustments ?? '');
  const [steps, setSteps] = useState<EditableStep[]>(() =>
    toEditableSteps(initialContent.steps, isDraft ? 'ai' : 'manual')
  );
  const [resources, setResources] = useState<string[]>(initialContent.resources ?? []);
  const [topicId, setTopicId] = useState<string>(initialTopicId ?? '');
  const [dirty, setDirty] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);

  // 当切换不同草案或修订版本时同步内容
  const syncKey = isDraft
    ? `${draft?.id ?? ''}:${draft?.revision ?? 0}`
    : `${mode}:${initialContent.title}:${initialContent.steps.length}`;
  useEffect(() => {
    setTitle(initialContent.title);
    setGoal(initialContent.goal);
    setConstraints(initialContent.adjustments ?? '');
    setSteps(toEditableSteps(initialContent.steps, isDraft ? 'ai' : 'manual'));
    setResources(initialContent.resources ?? []);
    setDirty(false);
    setLocalError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncKey]);

  const acceptedSteps = useMemo(
    () => (isDraft ? steps.filter((s) => s.accepted) : steps),
    [isDraft, steps]
  );

  const hasAiSummary = Boolean(
    initialContent.analysis?.trim() ||
      initialContent.rationale?.trim() ||
      initialContent.uncertainty?.trim()
  );

  function buildContent(onlyAccepted: boolean): PlanContent {
    const sourceSteps = onlyAccepted ? steps.filter((s) => s.accepted) : steps;
    const keptIds = new Set(sourceSteps.map((s) => s.id));
    const cleanSteps: PlanStep[] = sourceSteps.map((s) => {
      const next: PlanStep = {
        id: s.id,
        title: s.title.trim(),
      };
      if (s.description?.trim()) next.description = s.description.trim();
      if (
        typeof s.estimatedMinutes === 'number' &&
        Number.isInteger(s.estimatedMinutes) &&
        s.estimatedMinutes >= 1
      ) {
        next.estimatedMinutes = s.estimatedMinutes;
      }
      if (s.dependsOn && s.dependsOn.length > 0) {
        const deps = s.dependsOn.filter((d) => d !== s.id && keptIds.has(d));
        if (deps.length > 0) next.dependsOn = deps;
      }
      if (s.optional) next.optional = true;
      return next;
    });

    const content: PlanContent = {
      title: title.trim(),
      goal: goal.trim(),
      steps: cleanSteps,
    };
    if (initialContent.analysis?.trim()) content.analysis = initialContent.analysis.trim();
    if (initialContent.rationale?.trim()) content.rationale = initialContent.rationale.trim();
    if (initialContent.uncertainty?.trim()) content.uncertainty = initialContent.uncertainty.trim();
    if (constraints.trim()) content.adjustments = constraints.trim();
    const cleanRes = resources.map((r) => r.trim()).filter(Boolean);
    if (cleanRes.length > 0) content.resources = cleanRes;
    return content;
  }

  function validate(onlyAccepted: boolean): string | null {
    if (!title.trim()) return '请填写计划标题。';
    if (!goal.trim()) return '请填写这份计划希望达成的目标说明。';
    const target = onlyAccepted ? steps.filter((s) => s.accepted) : steps;
    if (onlyAccepted && target.length === 0) {
      return '请至少勾选 1 个步骤，或手动添加一步后再确认。';
    }
    if (target.length > 30) return '单份计划最多包含 30 个步骤。';
    for (let i = 0; i < target.length; i += 1) {
      if (!target[i].title.trim()) return `第 ${i + 1} 步还没有填写标题。`;
    }
    return null;
  }

  function updateStep(index: number, patch: Partial<EditableStep>, markEdited = true) {
    setSteps((prev) =>
      prev.map((item, idx) => {
        if (idx !== index) return item;
        const nextSource =
          markEdited && item.source === 'ai' ? 'edited' : item.source;
        return { ...item, ...patch, source: nextSource };
      })
    );
    setDirty(true);
    setLocalError(null);
  }

  function moveStep(index: number, delta: -1 | 1) {
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= steps.length) return;
    setSteps((prev) => {
      const copy = [...prev];
      const [moved] = copy.splice(index, 1);
      copy.splice(nextIdx, 0, moved);
      return copy;
    });
    setDirty(true);
  }

  function removeStep(index: number) {
    setSteps((prev) => prev.filter((_, idx) => idx !== index));
    setDirty(true);
    setLocalError(null);
  }

  function addStep() {
    if (steps.length >= 30) {
      setLocalError('最多添加 30 个步骤。');
      return;
    }
    setSteps((prev) => [
      ...prev,
      {
        id: newStepId(),
        title: '',
        description: '',
        accepted: true,
        source: 'manual',
        expanded: false,
      },
    ]);
    setDirty(true);
    setLocalError(null);
  }

  function toggleAllAccepted(nextAccepted: boolean) {
    setSteps((prev) => prev.map((s) => ({ ...s, accepted: nextAccepted })));
    setLocalError(null);
  }

  function handleConfirmClick() {
    const msg = validate(true);
    if (msg) {
      setLocalError(msg);
      return;
    }
    setLocalError(null);
    const acceptedContent = buildContent(true);
    const excludedCount = steps.length - acceptedContent.steps.length;
    onProceedConfirm?.(acceptedContent, excludedCount);
  }

  function handleSaveDraftClick() {
    const msg = validate(false);
    if (msg) {
      setLocalError(msg);
      return;
    }
    setLocalError(null);
    void onSaveDraft?.(buildContent(false));
  }

  function handleDeferClick() {
    if (dirty) {
      const msg = validate(false);
      if (msg) {
        setLocalError(msg);
        return;
      }
    }
    setLocalError(null);
    void onDeferDraft?.(buildContent(false), dirty);
  }

  function handleSubmitPlanClick() {
    const msg = validate(false);
    if (msg) {
      setLocalError(msg);
      return;
    }
    setLocalError(null);
    void onSubmitPlan?.(buildContent(false), topicId || null);
  }

  const pillInfo = isDraft && draft ? draftStatusPill(draft) : null;

  return (
    <section
      className={`${styles.canvas}${isDraft ? ' ' + styles.canvasDraft : ''}`}
      data-testid={isDraft ? 'plan-draft-editor' : 'plan-editor'}
    >
      <div className={styles.headerBar}>
        <div className={styles.headerBadges}>
          {pillInfo && <Pill kind={pillInfo.kind}>{pillInfo.label}</Pill>}
          {mode === 'manual' && <Pill kind="active">手动新建计划</Pill>}
          {mode === 'edit-plan' && <Pill kind="active">调整正式计划</Pill>}
          {isDraft ? (
            <span className={styles.countMeta} data-testid="plan-draft-selected-count">
              已选 {acceptedSteps.length} / {steps.length} 步
            </span>
          ) : (
            <span className={styles.countMeta}>共 {steps.length} 步</span>
          )}
          {dirty && isDraft && !readOnly && (
            <span className={styles.countMeta}>· 有未保存修改</span>
          )}
        </div>
        {isDraft && !readOnly && steps.length > 0 && (
          <div className={styles.headerTools}>
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() => toggleAllAccepted(acceptedSteps.length < steps.length)}
            >
              {acceptedSteps.length < steps.length ? '全选步骤' : '取消全选'}
            </Button>
          </div>
        )}
      </div>

      {isDraft && !readOnly && (
        <div className={styles.noticeBanner}>
          这是 AI 生成的建议草案，<strong>尚未成为正式计划</strong>。你可以直接改写内容、只勾选认同的步骤，或先暂存稍后再定。
        </div>
      )}

      <div className={styles.fieldBlock}>
        <label className={styles.fieldLabel} htmlFor="plan-editor-title">
          计划标题
        </label>
        <input
          id="plan-editor-title"
          type="text"
          className={styles.titleInput}
          value={title}
          disabled={busy || readOnly}
          maxLength={120}
          placeholder="给这份计划起一个清晰具体的名字…"
          onChange={(e) => {
            setTitle(e.target.value);
            setDirty(true);
            setLocalError(null);
          }}
          data-testid="plan-editor-title"
        />
      </div>

      <div className={styles.fieldBlock}>
        <label className={styles.fieldLabel} htmlFor="plan-editor-goal">
          目标与边界
        </label>
        <textarea
          id="plan-editor-goal"
          className={styles.goalInput}
          value={goal}
          disabled={busy || readOnly}
          maxLength={2000}
          placeholder="这份计划希望推进什么？做到什么程度算阶段性完成？"
          onChange={(e) => {
            setGoal(e.target.value);
            setDirty(true);
            setLocalError(null);
          }}
          data-testid="plan-editor-goal"
        />
      </div>

      {mode === 'manual' && topics && topics.length > 0 && (
        <div className={styles.fieldBlock}>
          <label className={styles.fieldLabel} htmlFor="plan-editor-topic">
            归属主题（可选）
          </label>
          <div className={styles.topicSelectRow}>
            <select
              id="plan-editor-topic"
              className={styles.select}
              value={topicId}
              disabled={busy}
              onChange={(e) => setTopicId(e.target.value)}
            >
              <option value="">独立计划（暂不归属主题）</option>
              {topics
                .filter((t) => !t.archivedAt)
                .map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
            </select>
          </div>
        </div>
      )}

      <div className={styles.fieldBlock}>
        <label className={styles.fieldLabel} htmlFor="plan-editor-constraints">
          你的实际限制与调整边界（可选）
        </label>
        <textarea
          id="plan-editor-constraints"
          className={styles.constraintsInput}
          value={constraints}
          disabled={busy || readOnly}
          maxLength={1200}
          placeholder="例如：平时课程较多，周中每天仅 30 分钟，周末有整块时间；不想一开始折腾复杂工具…"
          onChange={(e) => {
            setConstraints(e.target.value);
            setDirty(true);
            setLocalError(null);
          }}
          data-testid="plan-editor-constraints"
        />
      </div>

      {hasAiSummary && (
        <div className={styles.aiSummaryStrip} data-testid="plan-ai-summary">
          {initialContent.analysis?.trim() && (
            <div className={styles.aiNoteGroup}>
              <span className={styles.aiNoteLabel}>AI 建议摘要</span>
              <p className={styles.aiNoteText}>{initialContent.analysis}</p>
            </div>
          )}
          {initialContent.rationale?.trim() && (
            <div className={styles.aiNoteGroup}>
              <span className={styles.aiNoteLabel}>制定依据</span>
              <p className={styles.aiNoteText}>{initialContent.rationale}</p>
            </div>
          )}
          {initialContent.uncertainty?.trim() && (
            <div className={styles.aiNoteGroup}>
              <span className={styles.aiNoteLabel}>不确定性提醒</span>
              <p className={styles.aiNoteText}>{initialContent.uncertainty}</p>
            </div>
          )}
        </div>
      )}

      <div className={styles.stepsSection}>
        <div className={styles.stepsHead}>
          <div className={styles.stepsHeadTitle}>
            <span>执行步骤</span>
            {isDraft && (
              <span className={styles.countMeta}>勾选即采纳，未勾选不会进入正式计划</span>
            )}
          </div>
          {!readOnly && (
            <div className={styles.stepsHeadActions}>
              <Button
                variant="ghost"
                disabled={busy || steps.length >= 30}
                onClick={addStep}
                data-testid="plan-add-step"
              >
                + 添加一步
              </Button>
            </div>
          )}
        </div>

        {steps.length === 0 ? (
          <div className={styles.emptySteps}>
            还没有步骤。点击右上角「+ 添加一步」补上最小可行行动。
          </div>
        ) : (
          <div className={styles.stepList}>
            {steps.map((step, index) => {
              const hasPractice = Boolean(practicedStepIds?.has(step.id));
              return (
                <div
                  key={step.id}
                  className={`${styles.stepItem}${isDraft && !step.accepted ? ' ' + styles.stepExcluded : ''}`}
                  data-testid={`plan-step-row-${index}`}
                >
                  <div className={styles.stepTopRow}>
                    {isDraft && (
                      <label className={styles.checkWrap} title={step.accepted ? '取消采纳此步' : '勾选采纳此步'}>
                        <input
                          type="checkbox"
                          className={styles.checkbox}
                          checked={step.accepted}
                          disabled={busy || readOnly}
                          onChange={(e) =>
                            updateStep(index, { accepted: e.target.checked }, false)
                          }
                          aria-label={`采纳第 ${index + 1} 步`}
                        />
                      </label>
                    )}

                    <span className={styles.stepOrder}>{String(index + 1).padStart(2, '0')}</span>

                    <div className={styles.stepMain}>
                      <div className={styles.stepTitleLine}>
                        <input
                          type="text"
                          className={styles.stepTitleInput}
                          value={step.title}
                          disabled={busy || readOnly}
                          maxLength={160}
                          placeholder="写下这一步的具体行动…"
                          onChange={(e) => updateStep(index, { title: e.target.value })}
                          aria-label={`第 ${index + 1} 步标题`}
                        />
                        {isDraft && step.source === 'ai' && (
                          <span className={`${styles.stepTag} ${styles.stepTagAi}`}>AI 建议</span>
                        )}
                        {isDraft && step.source === 'edited' && (
                          <span className={`${styles.stepTag} ${styles.stepTagEdited}`}>已编辑</span>
                        )}
                        {step.source === 'manual' && isDraft && (
                          <span className={styles.stepTag}>手动添加</span>
                        )}
                        {hasPractice && (
                          <span className={`${styles.stepTag} ${styles.stepTagLocked}`} title="此步骤已有真实实践记录，修改计划不会删除已有记录">
                            已有实践
                          </span>
                        )}
                      </div>

                      <div className={styles.stepMetaRow}>
                        <label className={styles.minutesWrap}>
                          <span>预计</span>
                          <input
                            type="number"
                            className={styles.minutesInput}
                            min={1}
                            max={10080}
                            disabled={busy || readOnly}
                            value={step.estimatedMinutes ?? ''}
                            placeholder="分钟"
                            onChange={(e) => {
                              const raw = e.target.value.trim();
                              const parsed = raw ? Number(raw) : undefined;
                              updateStep(index, {
                                estimatedMinutes:
                                  parsed && Number.isFinite(parsed) && parsed >= 1
                                    ? Math.round(parsed)
                                    : undefined,
                              });
                            }}
                          />
                          <span>分钟</span>
                        </label>

                        <label className={styles.optionalToggle}>
                          <input
                            type="checkbox"
                            checked={Boolean(step.optional)}
                            disabled={busy || readOnly}
                            onChange={(e) =>
                              updateStep(index, { optional: e.target.checked || undefined })
                            }
                          />
                          <span>可选步骤</span>
                        </label>

                        <button
                          type="button"
                          className="v2-miniBtn"
                          onClick={() =>
                            updateStep(index, { expanded: !step.expanded }, false)
                          }
                        >
                          {step.expanded ? '收起说明' : step.description?.trim() ? '编辑说明' : '+ 补充说明'}
                        </button>
                      </div>

                      {step.expanded && (
                        <textarea
                          className={styles.stepDescInput}
                          value={step.description ?? ''}
                          disabled={busy || readOnly}
                          maxLength={1200}
                          placeholder="补充这一步的判断标准、注意点或前置准备…"
                          onChange={(e) => updateStep(index, { description: e.target.value })}
                        />
                      )}
                    </div>

                    {!readOnly && (
                      <div className={styles.stepControls}>
                        <button
                          type="button"
                          className={styles.iconBtn}
                          disabled={busy || index === 0}
                          onClick={() => moveStep(index, -1)}
                          aria-label={`上移第 ${index + 1} 步`}
                          title="上移"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className={styles.iconBtn}
                          disabled={busy || index === steps.length - 1}
                          onClick={() => moveStep(index, 1)}
                          aria-label={`下移第 ${index + 1} 步`}
                          title="下移"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className={`${styles.iconBtn} ${styles.iconBtnDanger}`}
                          disabled={busy}
                          onClick={() => removeStep(index)}
                          aria-label={`移除第 ${index + 1} 步`}
                          title="移除此步"
                        >
                          ✕
                        </button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {(resources.length > 0 || !readOnly) && (
        <div className={styles.resourcesSection}>
          <div className={styles.stepsHead}>
            <span className={styles.fieldLabel}>参考资料 / 备忘说明（可选）</span>
            {!readOnly && resources.length < 12 && (
              <button
                type="button"
                className="v2-miniBtn"
                disabled={busy}
                onClick={() => {
                  setResources((prev) => [...prev, '']);
                  setDirty(true);
                }}
              >
                + 添一条说明
              </button>
            )}
          </div>
          {resources.map((item, i) => (
            <div key={i} className={styles.resourceRow}>
              <input
                type="text"
                className={styles.resourceInput}
                value={item}
                disabled={busy || readOnly}
                maxLength={500}
                placeholder="例如：先看官方文档第 1–3 章 / 准备一台录音设备…"
                onChange={(e) => {
                  const val = e.target.value;
                  setResources((prev) => prev.map((r, idx) => (idx === i ? val : r)));
                  setDirty(true);
                }}
              />
              {!readOnly && (
                <button
                  type="button"
                  className={styles.iconBtn}
                  disabled={busy}
                  onClick={() => {
                    setResources((prev) => prev.filter((_, idx) => idx !== i));
                    setDirty(true);
                  }}
                  aria-label="删除参考说明"
                >
                  ✕
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {(localError || error) && (
        <div className={styles.errorBanner} role="alert">
          <div>{localError || error}</div>
          {conflictReloadAvailable && onReloadLatest && (
            <div className={styles.errorActions}>
              <Button variant="ghost" disabled={busy} onClick={() => void onReloadLatest()}>
                载入服务端最新版
              </Button>
            </div>
          )}
        </div>
      )}
      {notice && !localError && !error && (
        <div className={styles.noticeBanner} role="status">
          {notice}
        </div>
      )}

      {!readOnly && (
        <div className={styles.footerBar}>
          <div className={styles.footerLeft}>
            {isDraft && onRejectDraft && (
              <HoldConfirm
                label={busyAction === 'reject' ? '拒绝中…' : '拒绝草案'}
                holdingLabel="继续按住拒绝…"
                disabled={busy}
                onConfirm={() => void onRejectDraft()}
              />
            )}
            {isDraft && onDeferDraft && (
              <Button
                variant="ghost"
                disabled={busy}
                onClick={handleDeferClick}
                data-testid="plan-draft-defer"
              >
                {busyAction === 'defer' ? '暂存中…' : '暂存草案'}
              </Button>
            )}
            {isDraft && onContinueDiscuss && (
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => onContinueDiscuss(buildContent(false))}
                data-testid="plan-draft-continue-discuss"
              >
                继续讨论
              </Button>
            )}
            {isDraft && onSaveDraft && dirty && (
              <Button
                variant="ghost"
                disabled={busy}
                onClick={handleSaveDraftClick}
                data-testid="plan-draft-save"
              >
                {busyAction === 'save' ? '保存中…' : '保存修改'}
              </Button>
            )}
            {!isDraft && onCancel && (
              <Button variant="ghost" disabled={busy} onClick={onCancel}>
                取消
              </Button>
            )}
          </div>

          <div className={styles.footerRight}>
            {isDraft ? (
              <Button
                variant="primary"
                disabled={busy || acceptedSteps.length === 0}
                onClick={handleConfirmClick}
                data-testid="plan-draft-confirm-open"
              >
                确认并生成计划（{acceptedSteps.length} 步）
              </Button>
            ) : (
              <Button
                variant="primary"
                disabled={busy}
                onClick={handleSubmitPlanClick}
                data-testid="plan-editor-submit"
              >
                {busyAction === 'submit'
                  ? '保存中…'
                  : mode === 'manual'
                    ? '创建正式计划'
                    : '保存计划修订'}
              </Button>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
