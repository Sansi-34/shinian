// FRONTEND-002 · 拾念协同规划独立交互原型（/prototype/co-planning）
// 定位：独立交互原型，仅运行在浏览器内存中，所有数据均显式标注为「模拟数据」，
// 不调用后端写入接口、不修改数据库，用于审阅“人与 AI 共同制定计划”的完整 9 步交互体验。
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { todayDateKey, useDisplayTimezone } from '../../scheduleTime';
import V2Shell, { useV2Theme } from '../V2Shell';
import Module from '../ui/Module';
import Pill, { type StatusKind } from '../ui/Pill';
import Button from '../ui/Button';
import Modal from '../ui/Modal';
import HoldConfirm from '../ui/HoldConfirm';
import DateField from '../ui/DateField';
import {
  buildInitialClarification,
  buildStructuredDraft,
  DEMO_PROMPTS,
  nowShortLabel,
  reviseDraftWithDiscussion,
  uid,
  type MockFormalPlan,
  type MockFormalPlanStatus,
  type MockPlanDraft,
  type MockPlanStep,
  type MockScheduleSlot,
} from './coPlanningMock';
import '../shared.css';
import styles from './CoPlanningPrototypePage.module.css';

type ViewTarget =
  | { kind: 'workspace' }
  | { kind: 'plan'; planId: string };

type StepSchedulePick = {
  enabled: boolean;
  date: string;
  startTime: string;
  endTime: string;
};

function formalStatusPill(status: MockFormalPlanStatus): { kind: StatusKind; label: string } {
  if (status === 'active') return { kind: 'active', label: '进行中' };
  if (status === 'paused') return { kind: 'partial', label: '已暂停' };
  return { kind: 'idle', label: '已放弃' };
}

const NINE_STEPS = [
  '1. 用户表达目标',
  '2. AI 与用户讨论澄清',
  '3. AI 生成结构化规划建议',
  '4. 直接编辑每个步骤',
  '5. 选择性接受部分步骤',
  '6. 暂存或拒绝建议',
  '7. 用户确认生成正式计划',
  '8. 独立决定是否加入日程',
  '9. 暂停、修改或放弃计划',
];

export default function CoPlanningPrototypePage() {
  const [theme, setTheme] = useV2Theme();
  const [timezone] = useDisplayTimezone();
  const today = todayDateKey(timezone);

  // 当前交互视图：讨论与草案工作台 vs 某份已确认的正式计划（均为内存模拟状态）
  const [view, setView] = useState<ViewTarget>({ kind: 'workspace' });
  const [input, setInput] = useState('');
  const [activeDraft, setActiveDraft] = useState<MockPlanDraft | null>(null);
  const [deferredDrafts, setDeferredDrafts] = useState<MockPlanDraft[]>([]);
  const [formalPlans, setFormalPlans] = useState<MockFormalPlan[]>([]);
  const [toast, setToast] = useState<string | null>(null);

  // 展开说明编辑的步骤 ID 集合
  const [expandedNotes, setExpandedNotes] = useState<Record<string, boolean>>({});

  // 确认弹层 + 独立可选日程（默认关闭，绝不默认勾选）
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [scheduleSectionOpen, setScheduleSectionOpen] = useState(false);
  const [schedulePicks, setSchedulePicks] = useState<Record<string, StepSchedulePick>>({});

  // 正式计划：原位修改 / 暂停备忘 / 单步写实践 / 单步独立排日程
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [pauseModalOpen, setPauseModalOpen] = useState(false);
  const [pauseNoteInput, setPauseNoteInput] = useState('');
  const [practiceOpenStepId, setPracticeOpenStepId] = useState<string | null>(null);
  const [practiceNoteDraft, setPracticeNoteDraft] = useState('');
  const [singleSchedStep, setSingleSchedStep] = useState<{
    planId: string;
    stepId: string;
    stepTitle: string;
    date: string;
    startTime: string;
    endTime: string;
  } | null>(null);

  // 9 步交互体验记录（仅用于右栏评审指引，非业务百分比）
  const [experienced, setExperienced] = useState<Record<number, boolean>>({});
  const markDone = (stepNo: number) =>
    setExperienced((prev) => (prev[stepNo] ? prev : { ...prev, [stepNo]: true }));

  const currentFormalPlan = useMemo(
    () => (view.kind === 'plan' ? formalPlans.find((p) => p.id === view.planId) ?? null : null),
    [view, formalPlans]
  );

  const selectedDraftSteps = useMemo(
    () => (activeDraft ? activeDraft.steps.filter((s) => s.accepted) : []),
    [activeDraft]
  );

  function resetAll() {
    setView({ kind: 'workspace' });
    setInput('');
    setActiveDraft(null);
    setDeferredDrafts([]);
    setFormalPlans([]);
    setExpandedNotes({});
    setConfirmOpen(false);
    setScheduleSectionOpen(false);
    setEditingPlanId(null);
    setPauseModalOpen(false);
    setPracticeOpenStepId(null);
    setSingleSchedStep(null);
    setExperienced({});
    setToast('已重置原型演示状态（全部为本地模拟数据）。');
  }

  function startFreshDiscussion() {
    setView({ kind: 'workspace' });
    setActiveDraft(null);
    setInput('');
    setEditingPlanId(null);
    setToast(null);
  }

  /** 发送目标或讨论回复 */
  function handleSend(overrideText?: string) {
    const raw = (overrideText ?? input).trim();
    if (!raw) return;
    setInput('');
    setToast(null);

    // 情况 A：尚未开始讨论 -> 步骤 1 表达目标 + 步骤 2 AI 温和追问
    if (!activeDraft || activeDraft.status === 'rejected' || activeDraft.status === 'confirmed') {
      const userMsg = {
        id: uid('msg'),
        role: 'user' as const,
        text: raw,
        createdAtLabel: nowShortLabel(),
        isMock: true as const,
      };
      const aiAsk = buildInitialClarification(raw);
      const nextDraft: MockPlanDraft = {
        id: uid('draft'),
        title: '',
        goal: raw,
        analysis: '',
        uncertainty: '',
        status: 'discussing',
        steps: [],
        messages: [userMsg, aiAsk],
        round: 1,
        updatedAtLabel: nowShortLabel(),
        isMock: true,
      };
      setActiveDraft(nextDraft);
      setView({ kind: 'workspace' });
      markDone(1);
      markDone(2);
      return;
    }

    // 情况 B：正在澄清中 -> 步骤 3 AI 结合讨论生成结构化规划建议
    if (activeDraft.status === 'discussing') {
      const userMsg = {
        id: uid('msg'),
        role: 'user' as const,
        text: raw,
        createdAtLabel: nowShortLabel(),
        isMock: true as const,
      };
      const generated = buildStructuredDraft(activeDraft.goal, raw);
      const updated: MockPlanDraft = {
        ...activeDraft,
        title: generated.title,
        goal: generated.goal,
        analysis: generated.analysis,
        uncertainty: generated.uncertainty,
        status: 'ready',
        steps: generated.steps,
        messages: [...activeDraft.messages, userMsg, generated.replyMessage],
        round: activeDraft.round + 1,
        updatedAtLabel: nowShortLabel(),
      };
      setActiveDraft(updated);
      markDone(2);
      markDone(3);
      return;
    }

    // 情况 C：已有结构化草案 -> 继续与 AI 讨论并增量修订草案（不覆盖用户手改项）
    const userMsg = {
      id: uid('msg'),
      role: 'user' as const,
      text: raw,
      createdAtLabel: nowShortLabel(),
      isMock: true as const,
    };
    const revised = reviseDraftWithDiscussion(activeDraft, raw);
    const updated: MockPlanDraft = {
      ...activeDraft,
      status: 'ready',
      steps: revised.steps,
      analysis: revised.analysis,
      messages: [...activeDraft.messages, userMsg, revised.replyMessage],
      round: activeDraft.round + 1,
      updatedAtLabel: nowShortLabel(),
    };
    setActiveDraft(updated);
    markDone(2);
    markDone(3);
  }

  /** 步骤 4 & 5：草案行内编辑与勾选 */
  function mutateDraftStep(stepId: string, patch: Partial<MockPlanStep>, isContentEdit = true) {
    if (!activeDraft) return;
    setActiveDraft({
      ...activeDraft,
      updatedAtLabel: nowShortLabel(),
      steps: activeDraft.steps.map((s) => {
        if (s.id !== stepId) return s;
        return {
          ...s,
          ...patch,
          origin: isContentEdit && s.origin === 'ai' ? 'edited' : s.origin,
          recentlyAdjusted: false,
        };
      }),
    });
    if (isContentEdit) markDone(4);
    else markDone(5);
  }

  function moveDraftStep(index: number, delta: -1 | 1) {
    if (!activeDraft) return;
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= activeDraft.steps.length) return;
    const copy = [...activeDraft.steps];
    const [item] = copy.splice(index, 1);
    copy.splice(nextIdx, 0, item);
    setActiveDraft({ ...activeDraft, steps: copy, updatedAtLabel: nowShortLabel() });
    markDone(4);
  }

  function removeDraftStep(stepId: string) {
    if (!activeDraft) return;
    setActiveDraft({
      ...activeDraft,
      steps: activeDraft.steps.filter((s) => s.id !== stepId),
      updatedAtLabel: nowShortLabel(),
    });
    markDone(4);
  }

  function addDraftStep() {
    if (!activeDraft) return;
    const newId = uid('step');
    const nextStep: MockPlanStep = {
      id: newId,
      title: '',
      note: '',
      rhythmHint: '自由安排',
      accepted: true,
      origin: 'manual',
      practices: [],
    };
    setActiveDraft({
      ...activeDraft,
      steps: [...activeDraft.steps, nextStep],
      updatedAtLabel: nowShortLabel(),
    });
    markDone(4);
  }

  /** 步骤 6a：暂存草案 */
  function deferActiveDraft() {
    if (!activeDraft) return;
    const saved: MockPlanDraft = {
      ...activeDraft,
      status: 'deferred',
      updatedAtLabel: nowShortLabel(),
    };
    setDeferredDrafts((prev) => [saved, ...prev.filter((d) => d.id !== saved.id)]);
    setActiveDraft(null);
    markDone(6);
    setToast(`已暂存草案《${saved.title || '未命名草案'}》（模拟数据），可随时从左侧重新打开。`);
  }

  /** 步骤 6b：拒绝草案 */
  function rejectActiveDraft() {
    if (!activeDraft) return;
    const title = activeDraft.title || '这份建议';
    setDeferredDrafts((prev) => prev.filter((d) => d.id !== activeDraft.id));
    setActiveDraft({ ...activeDraft, status: 'rejected', updatedAtLabel: nowShortLabel() });
    markDone(6);
    setToast(`已拒绝《${title}》，未生成任何正式计划。你可以随时重新发起讨论。`);
  }

  /** 步骤 7：打开用户显式确认弹层（日程默认关闭、默认不勾选） */
  function openConfirmModal() {
    if (!activeDraft || selectedDraftSteps.length === 0) return;
    const picks: Record<string, StepSchedulePick> = {};
    selectedDraftSteps.forEach((s, i) => {
      const startHour = Math.min(20, 14 + i);
      picks[s.id] = {
        enabled: false, // 严格遵守：绝不默认勾选创建日程
        date: today,
        startTime: `${String(startHour).padStart(2, '0')}:00`,
        endTime: `${String(startHour).padStart(2, '0')}:45`,
      };
    });
    setScheduleSectionOpen(false);
    setSchedulePicks(picks);
    setConfirmOpen(true);
  }

  /** 步骤 7 & 8：确认生成正式计划（仅采纳用户勾选步骤 + 仅对独立勾选步骤附带日程） */
  function finalizeFormalPlan() {
    if (!activeDraft) return;
    const adoptedSteps: MockPlanStep[] = selectedDraftSteps.map((s) => {
      const pick = scheduleSectionOpen ? schedulePicks[s.id] : undefined;
      const schedule: MockScheduleSlot | null =
        pick && pick.enabled
          ? { date: pick.date || today, startTime: pick.startTime, endTime: pick.endTime }
          : null;
      return {
        ...s,
        title: s.title.trim() || '未命名步骤',
        recentlyAdjusted: false,
        schedule,
        practices: [],
      };
    });

    const scheduledCount = adoptedSteps.filter((s) => Boolean(s.schedule)).length;
    const newPlan: MockFormalPlan = {
      id: uid('plan'),
      title: activeDraft.title.trim() || '未命名计划',
      goal: activeDraft.goal.trim(),
      status: 'active',
      steps: adoptedSteps,
      createdAtLabel: nowShortLabel(),
      updatedAtLabel: nowShortLabel(),
      isMock: true,
    };

    setFormalPlans((prev) => [newPlan, ...prev]);
    setDeferredDrafts((prev) => prev.filter((d) => d.id !== activeDraft.id));
    setActiveDraft({ ...activeDraft, status: 'confirmed' });
    setConfirmOpen(false);
    setView({ kind: 'plan', planId: newPlan.id });
    markDone(7);
    if (scheduledCount > 0 || scheduleSectionOpen) markDone(8);
    setToast(
      scheduledCount > 0
        ? `已确认形成正式计划（模拟），采纳 ${adoptedSteps.length} 步，并独立将 ${scheduledCount} 步加入日程。`
        : `已确认形成正式计划（模拟），采纳 ${adoptedSteps.length} 步（未强行排入日程，后续随时可按需安排）。`
    );
  }

  /** 步骤 9：正式计划状态与步骤演进 */
  function updateFormalPlan(planId: string, updater: (p: MockFormalPlan) => MockFormalPlan) {
    setFormalPlans((prev) => prev.map((p) => (p.id === planId ? updater(p) : p)));
  }

  function handlePauseConfirm() {
    if (!currentFormalPlan) return;
    updateFormalPlan(currentFormalPlan.id, (p) => ({
      ...p,
      status: 'paused',
      pauseNote: pauseNoteInput.trim() || undefined,
      updatedAtLabel: nowShortLabel(),
    }));
    setPauseModalOpen(false);
    setPauseNoteInput('');
    markDone(9);
    setToast('计划已暂停（模拟）。已写下的实践记录保持原样，随时可以恢复。');
  }

  function handleResumePlan() {
    if (!currentFormalPlan) return;
    updateFormalPlan(currentFormalPlan.id, (p) => ({
      ...p,
      status: 'active',
      updatedAtLabel: nowShortLabel(),
    }));
    markDone(9);
    setToast('计划已恢复进行（模拟）。');
  }

  function handleAbandonPlan() {
    if (!currentFormalPlan) return;
    updateFormalPlan(currentFormalPlan.id, (p) => ({
      ...p,
      status: 'abandoned',
      updatedAtLabel: nowShortLabel(),
    }));
    setEditingPlanId(null);
    markDone(9);
    setToast('已体面放弃这份计划（模拟）。所有已经写下的实践观察仍然完整保留。');
  }

  function handleSavePractice(planId: string, stepId: string) {
    const note = practiceNoteDraft.trim();
    if (!note) return;
    updateFormalPlan(planId, (p) => ({
      ...p,
      updatedAtLabel: nowShortLabel(),
      steps: p.steps.map((s) =>
        s.id === stepId
          ? {
              ...s,
              practices: [
                ...s.practices,
                { id: uid('prac'), note, createdAtLabel: nowShortLabel() },
              ],
            }
          : s
      ),
    }));
    setPracticeOpenStepId(null);
    setPracticeNoteDraft('');
    setToast('已记录一条真实实践观察（模拟数据）。');
  }

  function handleSaveSingleSchedule() {
    if (!singleSchedStep) return;
    updateFormalPlan(singleSchedStep.planId, (p) => ({
      ...p,
      updatedAtLabel: nowShortLabel(),
      steps: p.steps.map((s) =>
        s.id === singleSchedStep.stepId
          ? {
              ...s,
              schedule: {
                date: singleSchedStep.date || today,
                startTime: singleSchedStep.startTime,
                endTime: singleSchedStep.endTime,
              },
            }
          : s
      ),
    }));
    markDone(8);
    setSingleSchedStep(null);
    setToast('已独立为该步骤添加日程占位（模拟）。');
  }

  function handleRemoveSingleSchedule(planId: string, stepId: string) {
    updateFormalPlan(planId, (p) => ({
      ...p,
      updatedAtLabel: nowShortLabel(),
      steps: p.steps.map((s) => (s.id === stepId ? { ...s, schedule: null } : s)),
    }));
    setToast('已取消该步骤的日程占位，步骤本身保持在计划中。');
  }

  const leftPanel = (
    <>
      <div style={{ padding: '10px 12px 6px' }}>
        <Button
          variant="primary"
          style={{ width: '100%' }}
          onClick={startFreshDiscussion}
          data-close-drawer="true"
          data-testid="proto-new-discussion"
        >
          + 开启新规划讨论
        </Button>
      </div>

      <Module title="暂存草案（模拟）" count={deferredDrafts.length}>
        {deferredDrafts.length === 0 ? (
          <p className="v2-groupNote" style={{ margin: 0 }}>
            暂存后的规划草案会留在这里，随时可继续改。
          </p>
        ) : (
          deferredDrafts.map((d) => (
            <button
              key={d.id}
              type="button"
              className={`v2-leftItem${view.kind === 'workspace' && activeDraft?.id === d.id ? ' active' : ''}`}
              onClick={() => {
                setActiveDraft(d);
                setView({ kind: 'workspace' });
                setEditingPlanId(null);
              }}
              data-testid="proto-deferred-item"
            >
              <span className="v2-leftTitle">{d.title || d.goal}</span>
              <span className="v2-leftMeta">
                模拟 · 已选 {d.steps.filter((s) => s.accepted).length}/{d.steps.length} 步
              </span>
            </button>
          ))
        )}
      </Module>

      <Module title="正式计划（模拟）" count={formalPlans.length}>
        {formalPlans.length === 0 ? (
          <p className="v2-groupNote" style={{ margin: 0 }}>
            只有经你确认后，才会在这里形成正式计划。
          </p>
        ) : (
          formalPlans.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`v2-leftItem${view.kind === 'plan' && view.planId === p.id ? ' active' : ''}`}
              onClick={() => {
                setView({ kind: 'plan', planId: p.id });
                setEditingPlanId(null);
              }}
              data-testid="proto-formal-plan-item"
            >
              <span className="v2-leftTitle">{p.title}</span>
              <span className="v2-leftMeta">
                模拟 · {formalStatusPill(p.status).label} · {p.steps.length} 步
              </span>
            </button>
          ))
        )}
      </Module>

      <div style={{ padding: '8px 12px', display: 'flex', flexDirection: 'column', gap: 6 }}>
        <Link to="/" className="v2-miniBtn">
          ← 返回现有首页
        </Link>
        <Link to="/kit" className="v2-miniBtn">
          返回组件样板页 /kit
        </Link>
      </div>
    </>
  );

  const rightPanel = (
    <>
      <Module title="9 步交互评审清单">
        <ol className={styles.checklist}>
          {NINE_STEPS.map((label, idx) => {
            const done = Boolean(experienced[idx + 1]);
            return (
              <li
                key={label}
                className={`${styles.checkStep}${done ? ' ' + styles.checkStepDone : ''}`}
              >
                <span className={styles.checkDot}>{done ? '✓' : '·'}</span>
                <span>{label}</span>
              </li>
            );
          })}
        </ol>
      </Module>

      <Module title="本原型坚持的克制边界">
        <p className="v2-groupNote" style={{ margin: 0, lineHeight: 1.7 }}>
          · 无厚重步骤卡片，只用发丝线行内清单<br />
          · 不强制填写截止日期<br />
          · 不默认勾选创建日程<br />
          · 不用虚假完成百分比，只陈述真实步数与实践<br />
          · 全部数据均为前端模拟，不触碰正式接口与数据库
        </p>
      </Module>
    </>
  );

  return (
    <V2Shell
      left={leftPanel}
      right={rightPanel}
      leftTitle="协同规划原型"
      leftCount={deferredDrafts.length + formalPlans.length}
      rightTitle="交互说明"
      statusLeft="FRONTEND-002 协同规划独立原型 · 模拟数据（不写入服务端）"
      statusRight={<span>PROTOTYPE · MOCK</span>}
      mobileTopRight={
        <button
          type="button"
          className="v2-miniBtn"
          onClick={() => setTheme(theme === 'paper' ? 'dark' : 'paper')}
        >
          {theme === 'paper' ? '暗色' : '浅色'}
        </button>
      }
    >
      {/* 原型顶部显式模拟数据声明与快捷控制 */}
      <div className={styles.protoBanner} data-testid="proto-mock-banner">
        <div className={styles.protoBannerLeft}>
          <span className={styles.mockBadge}>独立交互原型 · 模拟数据</span>
          <span>当前页面仅用于验证“人与 AI 共同规划”交互，所有内容保存在本地内存，不会写入真实数据库。</span>
        </div>
        <div className={styles.protoBannerActions}>
          <button
            type="button"
            className="v2-miniBtn"
            onClick={() => setTheme(theme === 'paper' ? 'dark' : 'paper')}
            data-testid="proto-theme-toggle"
          >
            {theme === 'paper' ? '切换到暗色模式' : '切换到浅色纸张'}
          </button>
          <button type="button" className="v2-miniBtn" onClick={resetAll}>
            重置演示
          </button>
        </div>
      </div>

      <div className={styles.pageFlow}>
        {toast && (
          <div className={styles.toastLine} role="status" data-testid="proto-toast">
            {toast}
          </div>
        )}

        {/* ===== 视图 A：正式计划管理（模拟） ===== */}
        {view.kind === 'plan' && currentFormalPlan ? (
          <section data-testid="proto-formal-plan-view">
            <div style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button type="button" className="v2-miniBtn" onClick={startFreshDiscussion}>
                ← 发起新的协同规划
              </button>
              <span className={styles.mockBadge}>模拟正式计划</span>
            </div>

            {editingPlanId === currentFormalPlan.id ? (
              <div className={styles.draftSheet} style={{ borderTop: 0, paddingTop: 0 }}>
                <div className={styles.draftSheetHead}>
                  <Pill kind="active">修改计划步骤（模拟）</Pill>
                  <span className={styles.monoMeta}>
                    共 {currentFormalPlan.steps.length} 步 · 已有实践的步骤受保护
                  </span>
                </div>

                <input
                  type="text"
                  className={styles.inlineTitleInput}
                  value={currentFormalPlan.title}
                  aria-label="计划标题"
                  onChange={(e) => {
                    const val = e.target.value;
                    updateFormalPlan(currentFormalPlan.id, (p) => ({ ...p, title: val }));
                  }}
                />
                <textarea
                  className={styles.inlineGoalInput}
                  value={currentFormalPlan.goal}
                  aria-label="计划目标说明"
                  onChange={(e) => {
                    const val = e.target.value;
                    updateFormalPlan(currentFormalPlan.id, (p) => ({ ...p, goal: val }));
                  }}
                />

                <div className={styles.stepList}>
                  {currentFormalPlan.steps.map((s, idx) => (
                    <div key={s.id} className={styles.stepRow}>
                      <span className={styles.stepIdx}>{String(idx + 1).padStart(2, '0')}</span>
                      <div className={styles.stepContent}>
                        <div className={styles.stepTitleWrap}>
                          <input
                            type="text"
                            className={styles.stepTitleInput}
                            value={s.title}
                            aria-label={`编辑第 ${idx + 1} 步`}
                            onChange={(e) => {
                              const val = e.target.value;
                              updateFormalPlan(currentFormalPlan.id, (p) => ({
                                ...p,
                                steps: p.steps.map((it) => (it.id === s.id ? { ...it, title: val } : it)),
                              }));
                            }}
                          />
                          {s.practices.length > 0 && (
                            <span className={styles.tagSoft}>已有 {s.practices.length} 条实践</span>
                          )}
                        </div>
                        <input
                          type="text"
                          className={styles.rhythmInput}
                          value={s.rhythmHint}
                          placeholder="轻节奏参考（可选，非截止日）"
                          onChange={(e) => {
                            const val = e.target.value;
                            updateFormalPlan(currentFormalPlan.id, (p) => ({
                              ...p,
                              steps: p.steps.map((it) => (it.id === s.id ? { ...it, rhythmHint: val } : it)),
                            }));
                          }}
                        />
                      </div>
                      <div className={styles.rowTools}>
                        <button
                          type="button"
                          className={styles.tinyIconBtn}
                          disabled={s.practices.length > 0}
                          title={s.practices.length > 0 ? '已有实践记录的步骤不可直接删除' : '移除步骤'}
                          onClick={() =>
                            updateFormalPlan(currentFormalPlan.id, (p) => ({
                              ...p,
                              steps: p.steps.filter((it) => it.id !== s.id),
                            }))
                          }
                        >
                          ✕
                        </button>
                      </div>
                    </div>
                  ))}
                </div>

                <div className={styles.decisionBar}>
                  <button
                    type="button"
                    className="v2-miniBtn"
                    onClick={() =>
                      updateFormalPlan(currentFormalPlan.id, (p) => ({
                        ...p,
                        steps: [
                          ...p.steps,
                          {
                            id: uid('step'),
                            title: '补充的新步骤',
                            note: '',
                            rhythmHint: '按自己的节奏',
                            accepted: true,
                            origin: 'manual',
                            practices: [],
                          },
                        ],
                      }))
                    }
                    data-testid="proto-plan-add-step"
                  >
                    + 补充一步
                  </button>
                  <Button
                    variant="primary"
                    onClick={() => {
                      setEditingPlanId(null);
                      markDone(9);
                      setToast('已保存对正式计划的修改（模拟）。');
                    }}
                    data-testid="proto-plan-save-edit"
                  >
                    完成修改
                  </Button>
                </div>
              </div>
            ) : (
              <>
                <header className={styles.formalHead}>
                  <div className={styles.formalTitleLine}>
                    <h1 className={styles.formalTitle} data-testid="proto-formal-title">
                      {currentFormalPlan.title}
                    </h1>
                    <span data-testid="proto-formal-status">
                      <Pill kind={formalStatusPill(currentFormalPlan.status).kind}>
                        {formalStatusPill(currentFormalPlan.status).label}
                      </Pill>
                    </span>
                  </div>
                  <p className={styles.formalGoal}>{currentFormalPlan.goal}</p>
                  {/* 诚实事实计次：绝不使用虚假完成百分比 */}
                  <div className={styles.monoMeta}>
                    共 {currentFormalPlan.steps.length} 步 ·{' '}
                    {currentFormalPlan.steps.filter((s) => s.practices.length > 0).length} 步已记实践 ·{' '}
                    {currentFormalPlan.steps.filter((s) => Boolean(s.schedule)).length} 步已排日程 · 更新于{' '}
                    {currentFormalPlan.updatedAtLabel}
                  </div>
                  <div className={styles.formalActions}>
                    {currentFormalPlan.status !== 'abandoned' && (
                      <Button
                        variant="ghost"
                        onClick={() => setEditingPlanId(currentFormalPlan.id)}
                        data-testid="proto-plan-edit-btn"
                      >
                        修改计划
                      </Button>
                    )}
                    {currentFormalPlan.status === 'active' && (
                      <Button
                        variant="ghost"
                        onClick={() => setPauseModalOpen(true)}
                        data-testid="proto-plan-pause-btn"
                      >
                        暂停计划
                      </Button>
                    )}
                    {currentFormalPlan.status === 'paused' && (
                      <Button
                        variant="primary"
                        onClick={handleResumePlan}
                        data-testid="proto-plan-resume-btn"
                      >
                        恢复计划
                      </Button>
                    )}
                    {currentFormalPlan.status !== 'abandoned' && (
                      <HoldConfirm
                        label="放弃计划"
                        holdingLabel="继续按住放弃…"
                        onConfirm={handleAbandonPlan}
                      />
                    )}
                  </div>
                </header>

                {currentFormalPlan.status === 'paused' && (
                  <div className={styles.calloutNote}>
                    <span>
                      计划已暂停{currentFormalPlan.pauseNote ? `：「${currentFormalPlan.pauseNote}」` : '。'}
                      随时准备好了再恢复，不需要补卡。
                    </span>
                    <Button variant="primary" onClick={handleResumePlan}>
                      恢复进行
                    </Button>
                  </div>
                )}

                {currentFormalPlan.status === 'abandoned' && (
                  <div className={styles.calloutNote}>
                    <span>这份计划已结束。你已经写下的实践观察与经验不会消失。</span>
                  </div>
                )}

                <div className={styles.stepList} style={{ marginTop: 14 }}>
                  {currentFormalPlan.steps.map((step, idx) => (
                    <div key={step.id} className={styles.stepRow} data-testid={`proto-formal-step-${idx}`}>
                      <span className={styles.stepIdx}>{String(idx + 1).padStart(2, '0')}</span>
                      <div className={styles.stepContent}>
                        <div className={styles.stepTitleWrap}>
                          <span className={styles.stepTitleRead}>{step.title}</span>
                          {step.optional && <span className={styles.tagSoft}>可选</span>}
                          {step.schedule && (
                            <span className={`${styles.tagSoft} ${styles.tagSchedule}`}>
                              日程 {step.schedule.date} {step.schedule.startTime}–{step.schedule.endTime}
                            </span>
                          )}
                        </div>
                        {step.note && <p className={styles.stepNoteRead}>{step.note}</p>}
                        <div className={styles.stepSubLine}>
                          {step.rhythmHint && <span>{step.rhythmHint}</span>}
                          <button
                            type="button"
                            className="v2-miniBtn"
                            onClick={() => {
                              setPracticeOpenStepId(practiceOpenStepId === step.id ? null : step.id);
                              setPracticeNoteDraft('');
                            }}
                          >
                            {step.practices.length > 0 ? '+ 再写一条实践' : '写一条实践'}
                          </button>
                          {step.schedule ? (
                            <button
                              type="button"
                              className="v2-miniBtn"
                              onClick={() => handleRemoveSingleSchedule(currentFormalPlan.id, step.id)}
                            >
                              取消日程
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="v2-miniBtn"
                              onClick={() =>
                                setSingleSchedStep({
                                  planId: currentFormalPlan.id,
                                  stepId: step.id,
                                  stepTitle: step.title,
                                  date: today,
                                  startTime: '14:00',
                                  endTime: '14:45',
                                })
                              }
                            >
                              + 独立排日程
                            </button>
                          )}
                        </div>

                        {step.practices.length > 0 && (
                          <div className={styles.practiceBlock}>
                            {step.practices.map((pr) => (
                              <div key={pr.id} className={styles.practiceItem}>
                                <span className={styles.monoMeta}>{pr.createdAtLabel}</span> · {pr.note}
                              </div>
                            ))}
                          </div>
                        )}

                        {practiceOpenStepId === step.id && (
                          <div className={styles.inlinePracticeForm}>
                            <input
                              type="text"
                              className={styles.inlinePracticeInput}
                              value={practiceNoteDraft}
                              placeholder="记一句真实发生的过程或卡点（不预设成败）…"
                              onChange={(e) => setPracticeNoteDraft(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') handleSavePractice(currentFormalPlan.id, step.id);
                              }}
                            />
                            <Button
                              variant="primary"
                              disabled={!practiceNoteDraft.trim()}
                              onClick={() => handleSavePractice(currentFormalPlan.id, step.id)}
                            >
                              保存实践
                            </Button>
                          </div>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>
        ) : (
          /* ===== 视图 B：首页式目标表达 + 多轮讨论 + 结构化草案编辑 ===== */
          <>
            {!activeDraft ? (
              <section className={styles.welcomeBox} data-testid="proto-welcome">
                <span className={styles.welcomeEyebrow}>拾念 · 人与 AI 共同规划</span>
                <h1 className={styles.welcomeTitle}>最近想推进什么，我们一起轻一点拆开？</h1>
                <p className={styles.welcomeSub}>
                  说一个模糊目标和你的现实限制。AI 会先和你聊聊节奏，再给出可逐行编辑、可只选几步的建议草案——只有你点头确认，它才会成为正式计划。
                </p>

                <div className={styles.promptChips}>
                  {DEMO_PROMPTS.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      className={styles.promptChip}
                      onClick={() => handleSend(item.text)}
                      data-testid={`proto-sample-${item.id}`}
                    >
                      {item.text}
                    </button>
                  ))}
                </div>

                <div className={styles.composerBox}>
                  <textarea
                    className={styles.composerInput}
                    rows={2}
                    value={input}
                    placeholder="例如：我想在一个月内学习 STM32，但平时课程比较多。"
                    aria-label="输入你想推进的目标"
                    onChange={(e) => setInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault();
                        handleSend();
                      }
                    }}
                    data-testid="proto-goal-input"
                  />
                  <div className={styles.composerBar}>
                    <span className={styles.composerHint}>Enter 发送 · 模拟对话，不会消耗真实模型额度</span>
                    <Button
                      variant="primary"
                      disabled={!input.trim()}
                      onClick={() => handleSend()}
                      data-testid="proto-send-btn"
                    >
                      开始讨论
                    </Button>
                  </div>
                </div>
              </section>
            ) : (
              <>
                {/* 对话澄清流 */}
                <section className={styles.thread} aria-label="与 AI 讨论过程" data-testid="proto-thread">
                  {activeDraft.messages.map((msg) =>
                    msg.role === 'user' ? (
                      <div key={msg.id} className={styles.msgRow}>
                        <div className={styles.msgUser}>{msg.text}</div>
                      </div>
                    ) : (
                      <div key={msg.id} className={styles.msgAiWrap}>
                        <span className={styles.aiMark} aria-hidden="true">
                          拾
                        </span>
                        <div className={styles.msgAiBody}>
                          <p className={styles.msgAiText}>{msg.text}</p>
                          {msg.quickReplies && activeDraft.status === 'discussing' && (
                            <div className={styles.quickReplies}>
                              {msg.quickReplies.map((qr, i) => (
                                <button
                                  key={i}
                                  type="button"
                                  className={styles.quickReplyBtn}
                                  onClick={() => handleSend(qr)}
                                  data-testid={`proto-quick-reply-${i}`}
                                >
                                  {qr}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    )
                  )}
                </section>

                {/* 结构化规划草案文档块（非 Markdown 文本块，直接可编辑与选择性接受） */}
                {activeDraft.steps.length > 0 && activeDraft.status !== 'rejected' && (
                  <section className={styles.draftSheet} data-testid="proto-draft-sheet">
                    <div className={styles.draftSheetHead}>
                      <div className={styles.draftMetaGroup}>
                        <Pill kind={activeDraft.status === 'deferred' ? 'partial' : 'active'}>
                          {activeDraft.status === 'deferred' ? '已暂存草案 · 未生效' : 'AI 规划草案 · 未确认'}
                        </Pill>
                        <span className={styles.mockBadge}>模拟数据</span>
                        <span className={styles.monoMeta} data-testid="proto-selected-count">
                          已选 {selectedDraftSteps.length} / {activeDraft.steps.length} 步
                        </span>
                      </div>
                      <button
                        type="button"
                        className="v2-miniBtn"
                        onClick={() => {
                          const selectAll = selectedDraftSteps.length < activeDraft.steps.length;
                          setActiveDraft({
                            ...activeDraft,
                            steps: activeDraft.steps.map((s) => ({ ...s, accepted: selectAll })),
                          });
                          markDone(5);
                        }}
                      >
                        {selectedDraftSteps.length < activeDraft.steps.length ? '全选步骤' : '取消全选'}
                      </button>
                    </div>

                    <input
                      type="text"
                      className={styles.inlineTitleInput}
                      value={activeDraft.title}
                      aria-label="编辑计划标题"
                      placeholder="计划标题…"
                      onChange={(e) => {
                        setActiveDraft({ ...activeDraft, title: e.target.value });
                        markDone(4);
                      }}
                      data-testid="proto-draft-title"
                    />

                    <textarea
                      className={styles.inlineGoalInput}
                      value={activeDraft.goal}
                      aria-label="编辑计划目标"
                      placeholder="简短写明目标边界…"
                      onChange={(e) => {
                        setActiveDraft({ ...activeDraft, goal: e.target.value });
                        markDone(4);
                      }}
                    />

                    {(activeDraft.analysis || activeDraft.uncertainty) && (
                      <details className={styles.aiThinkingFold}>
                        <summary>查看 AI 的节奏思路与不确定性提醒</summary>
                        <div className={styles.aiThinkingBody}>
                          {activeDraft.analysis && <div>思路：{activeDraft.analysis}</div>}
                          {activeDraft.uncertainty && <div>提醒：{activeDraft.uncertainty}</div>}
                        </div>
                      </details>
                    )}

                    <div className={styles.stepListHead}>
                      <span className={styles.monoMeta}>
                        勾选你想采纳的步骤，点击文字即可直接改写 · 不强制截止日期
                      </span>
                    </div>

                    <div className={styles.stepList}>
                      {activeDraft.steps.map((step, idx) => {
                        const isNoteOpen = Boolean(expandedNotes[step.id]);
                        return (
                          <div
                            key={step.id}
                            className={[
                              styles.stepRow,
                              !step.accepted ? styles.stepRowExcluded : '',
                              step.recentlyAdjusted ? styles.stepRowAdjusted : '',
                            ]
                              .filter(Boolean)
                              .join(' ')}
                            data-testid={`proto-draft-step-${idx}`}
                          >
                            <label
                              className={styles.checkCell}
                              title={step.accepted ? '取消采纳这一步' : '勾选采纳这一步'}
                            >
                              <input
                                type="checkbox"
                                className={styles.checkbox}
                                checked={step.accepted}
                                aria-label={`选择第 ${idx + 1} 步`}
                                onChange={(e) =>
                                  mutateDraftStep(step.id, { accepted: e.target.checked }, false)
                                }
                              />
                            </label>

                            <span className={styles.stepIdx}>{String(idx + 1).padStart(2, '0')}</span>

                            <div className={styles.stepContent}>
                              <div className={styles.stepTitleWrap}>
                                <input
                                  type="text"
                                  className={styles.stepTitleInput}
                                  value={step.title}
                                  placeholder="写下这一步要做的事…"
                                  aria-label={`编辑第 ${idx + 1} 步标题`}
                                  onChange={(e) =>
                                    mutateDraftStep(step.id, { title: e.target.value }, true)
                                  }
                                />
                                {step.recentlyAdjusted && (
                                  <span className={`${styles.tagSoft} ${styles.tagAi}`}>本轮调整</span>
                                )}
                                {!step.recentlyAdjusted && step.origin === 'ai' && (
                                  <span className={`${styles.tagSoft} ${styles.tagAi}`}>AI 建议</span>
                                )}
                                {step.origin === 'edited' && (
                                  <span className={styles.tagSoft}>已编辑</span>
                                )}
                                {step.origin === 'manual' && (
                                  <span className={styles.tagSoft}>手动补充</span>
                                )}
                                {!step.accepted && <span className={styles.tagSoft}>暂不采纳</span>}
                              </div>

                              <div className={styles.stepSubLine}>
                                <input
                                  type="text"
                                  className={styles.rhythmInput}
                                  value={step.rhythmHint}
                                  placeholder="轻节奏参考（可选）"
                                  aria-label={`第 ${idx + 1} 步节奏参考`}
                                  onChange={(e) =>
                                    mutateDraftStep(step.id, { rhythmHint: e.target.value }, true)
                                  }
                                />
                                <button
                                  type="button"
                                  className="v2-miniBtn"
                                  onClick={() =>
                                    setExpandedNotes((prev) => ({
                                      ...prev,
                                      [step.id]: !prev[step.id],
                                    }))
                                  }
                                >
                                  {isNoteOpen ? '收起说明' : step.note ? '编辑说明' : '+ 补充说明'}
                                </button>
                              </div>

                              {isNoteOpen && (
                                <textarea
                                  className={styles.stepNoteInput}
                                  value={step.note}
                                  placeholder="写一句注意点、判断标准或轻提醒…"
                                  onChange={(e) =>
                                    mutateDraftStep(step.id, { note: e.target.value }, true)
                                  }
                                />
                              )}
                            </div>

                            <div className={styles.rowTools}>
                              <button
                                type="button"
                                className={styles.tinyIconBtn}
                                disabled={idx === 0}
                                title="上移"
                                aria-label="上移"
                                onClick={() => moveDraftStep(idx, -1)}
                              >
                                ↑
                              </button>
                              <button
                                type="button"
                                className={styles.tinyIconBtn}
                                disabled={idx === activeDraft.steps.length - 1}
                                title="下移"
                                aria-label="下移"
                                onClick={() => moveDraftStep(idx, 1)}
                              >
                                ↓
                              </button>
                              <button
                                type="button"
                                className={styles.tinyIconBtn}
                                title="移除此步"
                                aria-label="移除此步"
                                onClick={() => removeDraftStep(step.id)}
                              >
                                ✕
                              </button>
                            </div>
                          </div>
                        );
                      })}

                      <div className={styles.addStepRow}>
                        <button
                          type="button"
                          className="v2-miniBtn"
                          onClick={addDraftStep}
                          data-testid="proto-add-step"
                        >
                          + 手动补充一步
                        </button>
                        <div className={styles.refineChips}>
                          <button
                            type="button"
                            className={styles.refineChip}
                            onClick={() => handleSend('周中课程太满，帮我把步骤再精简一点')}
                            data-testid="proto-refine-simplify"
                          >
                            让 AI 再精简一点
                          </button>
                          <button
                            type="button"
                            className={styles.refineChip}
                            onClick={() => handleSend('最后想加一个小综合实战项目')}
                          >
                            补充一个小实战
                          </button>
                        </div>
                      </div>
                    </div>

                    {/* 草案决策栏：拒绝 / 暂存 / 确认 */}
                    <div className={styles.decisionBar}>
                      <div className={styles.decisionLeft}>
                        <HoldConfirm
                          label="拒绝草案"
                          holdingLabel="继续按住拒绝…"
                          onConfirm={rejectActiveDraft}
                        />
                        <Button
                          variant="ghost"
                          onClick={deferActiveDraft}
                          data-testid="proto-defer-btn"
                        >
                          暂存草案
                        </Button>
                      </div>
                      <div className={styles.decisionRight}>
                        <Button
                          variant="primary"
                          disabled={selectedDraftSteps.length === 0}
                          onClick={openConfirmModal}
                          data-testid="proto-confirm-open"
                        >
                          确认并生成计划（已选 {selectedDraftSteps.length} 步）
                        </Button>
                      </div>
                    </div>
                  </section>
                )}

                {activeDraft.status === 'rejected' && (
                  <div className={styles.calloutNote}>
                    <span>已拒绝这份草案，未写入任何正式计划。</span>
                    <Button variant="primary" onClick={startFreshDiscussion}>
                      重新表达目标
                    </Button>
                  </div>
                )}

                {/* 底部继续对话输入框 */}
                {activeDraft.status !== 'rejected' && (
                  <div className={styles.composerBox}>
                    <textarea
                      className={styles.composerInput}
                      rows={2}
                      value={input}
                      placeholder={
                        activeDraft.status === 'discussing'
                          ? '回复你的时间安排、条件或期望（或点击上方快捷回复）…'
                          : '还想调整什么？告诉 AI（你已手动改过的步骤会被保留）…'
                      }
                      aria-label="继续与 AI 讨论"
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && !e.shiftKey) {
                          e.preventDefault();
                          handleSend();
                        }
                      }}
                      data-testid="proto-reply-input"
                    />
                    <div className={styles.composerBar}>
                      <span className={styles.composerHint}>
                        {activeDraft.status === 'discussing'
                          ? '回复后将生成结构化可编辑草案（模拟）'
                          : '继续对话会微调草案，不会自动覆盖你的手工编辑'}
                      </span>
                      <Button
                        variant="primary"
                        disabled={!input.trim()}
                        onClick={() => handleSend()}
                        data-testid="proto-reply-send"
                      >
                        发送
                      </Button>
                    </div>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>

      {/* 步骤 7 & 8：用户显式确认 + 独立可选日程排程（默认关闭、默认不勾选） */}
      <Modal
        open={confirmOpen}
        title="确认形成正式计划（模拟）"
        width={540}
        onClose={() => setConfirmOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmOpen(false)}>
              返回微调
            </Button>
            <Button
              variant="primary"
              onClick={finalizeFormalPlan}
              data-testid="proto-confirm-submit"
            >
              确认生成正式计划
            </Button>
          </>
        }
      >
        {activeDraft && (
          <div className={styles.confirmBody}>
            <div>
              <div style={{ fontWeight: 600, fontSize: 16, marginBottom: 4 }}>
                {activeDraft.title || '未命名计划'}
              </div>
              <div className="v2-groupNote" style={{ margin: 0 }}>
                采纳 {selectedDraftSteps.length} 步
                {activeDraft.steps.length - selectedDraftSteps.length > 0
                  ? `（未勾选的 ${activeDraft.steps.length - selectedDraftSteps.length} 步不会进入正式计划）`
                  : ''}
                · 不设强制截止日期 · 所有步骤初始均为未开始
              </div>
            </div>

            <ol className={styles.confirmStepList}>
              {selectedDraftSteps.map((s, idx) => (
                <li key={s.id} className={styles.confirmStepItem}>
                  <span className={styles.stepIdx}>{String(idx + 1).padStart(2, '0')}</span>
                  <span>{s.title || '未命名步骤'}</span>
                </li>
              ))}
            </ol>

            {/* 日程独立开关：默认关闭，绝不默认勾选 */}
            <label className={styles.schedToggle}>
              <div>
                <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--ink)' }}>
                  同时将部分步骤添加到日程（可选）
                </div>
                <div style={{ fontSize: 12, color: 'var(--ink-3)' }}>
                  默认关闭，不强行排程；你可以只为想落到日历上的某 1–2 步单独安排时间。
                </div>
              </div>
              <input
                type="checkbox"
                checked={scheduleSectionOpen}
                onChange={(e) => setScheduleSectionOpen(e.target.checked)}
                data-testid="proto-schedule-toggle"
              />
            </label>

            {scheduleSectionOpen && (
              <div className={styles.schedStepList}>
                {selectedDraftSteps.map((s, idx) => {
                  const pick = schedulePicks[s.id];
                  if (!pick) return null;
                  return (
                    <div key={s.id} className={styles.schedStepRow}>
                      <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, cursor: 'pointer' }}>
                        <input
                          type="checkbox"
                          checked={pick.enabled}
                          onChange={(e) =>
                            setSchedulePicks((prev) => ({
                              ...prev,
                              [s.id]: { ...pick, enabled: e.target.checked },
                            }))
                          }
                          data-testid={`proto-schedule-step-${idx}`}
                        />
                        <span>{s.title}</span>
                      </label>
                      {pick.enabled && (
                        <div className={styles.schedFields}>
                          <DateField
                            dateOnly
                            label="日程日期"
                            timezone={timezone}
                            value={pick.date}
                            onChange={(nextDate) =>
                              setSchedulePicks((prev) => ({
                                ...prev,
                                [s.id]: { ...pick, date: nextDate },
                              }))
                            }
                          />
                          <input
                            type="time"
                            className={styles.timeInput}
                            value={pick.startTime}
                            aria-label="开始时间"
                            onChange={(e) =>
                              setSchedulePicks((prev) => ({
                                ...prev,
                                [s.id]: { ...pick, startTime: e.target.value },
                              }))
                            }
                          />
                          <span className={styles.monoMeta}>至</span>
                          <input
                            type="time"
                            className={styles.timeInput}
                            value={pick.endTime}
                            aria-label="结束时间"
                            onChange={(e) =>
                              setSchedulePicks((prev) => ({
                                ...prev,
                                [s.id]: { ...pick, endTime: e.target.value },
                              }))
                            }
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* 暂停计划轻备忘弹窗 */}
      <Modal
        open={pauseModalOpen}
        title="暂停这份计划（模拟）"
        width={420}
        onClose={() => setPauseModalOpen(false)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setPauseModalOpen(false)}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={handlePauseConfirm}
              data-testid="proto-pause-confirm"
            >
              确认暂停
            </Button>
          </>
        }
      >
        <div className={styles.confirmBody}>
          <p className="v2-groupNote" style={{ margin: 0 }}>
            暂停不会清空已有实践记录，也不会产生逾期红字。可以顺手留一句备忘，方便下次接着走：
          </p>
          <input
            type="text"
            className="v2-input"
            style={{ width: '100%', maxWidth: 'none' }}
            value={pauseNoteInput}
            placeholder="例如：这周期中考试先停一周，考完回来继续"
            onChange={(e) => setPauseNoteInput(e.target.value)}
            data-testid="proto-pause-note"
          />
        </div>
      </Modal>

      {/* 正式计划内：为单步独立安排日程 */}
      <Modal
        open={Boolean(singleSchedStep)}
        title="独立为步骤安排日程（模拟）"
        width={440}
        onClose={() => setSingleSchedStep(null)}
        footer={
          <>
            <Button variant="ghost" onClick={() => setSingleSchedStep(null)}>
              取消
            </Button>
            <Button variant="primary" onClick={handleSaveSingleSchedule}>
              加入日程
            </Button>
          </>
        }
      >
        {singleSchedStep && (
          <div className={styles.confirmBody}>
            <div style={{ fontSize: 14, fontWeight: 500 }}>{singleSchedStep.stepTitle}</div>
            <div className={styles.schedFields} style={{ paddingLeft: 0 }}>
              <DateField
                dateOnly
                label="日程日期"
                timezone={timezone}
                value={singleSchedStep.date}
                onChange={(nextDate) =>
                  setSingleSchedStep({ ...singleSchedStep, date: nextDate })
                }
              />
              <input
                type="time"
                className={styles.timeInput}
                value={singleSchedStep.startTime}
                onChange={(e) =>
                  setSingleSchedStep({ ...singleSchedStep, startTime: e.target.value })
                }
              />
              <span className={styles.monoMeta}>至</span>
              <input
                type="time"
                className={styles.timeInput}
                value={singleSchedStep.endTime}
                onChange={(e) =>
                  setSingleSchedStep({ ...singleSchedStep, endTime: e.target.value })
                }
              />
            </div>
          </div>
        )}
      </Modal>
    </V2Shell>
  );
}
