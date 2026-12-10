// 拾念 V2 · 统一 AI 伙伴单轮对话渲染组件（FRONTEND-009A §4 / §5 / §6 / §7 / §10）
// 在同一套克制的纸张质感对话容器内，根据后端真实结构化响应自然呈现：
// 普通文本回答、歧义澄清与主题恢复、规划草案、日程协调建议、经验整理建议、
// 知识关联建议、记忆候选、上下文来源（区分实际引用与检索候选）、能力调用状态与异常恢复。
import { memo } from 'react';
import { Link } from 'react-router-dom';
import type {
  AgentOutboundRound,
  AgentWithheldContext,
  AttemptAiExperienceDraftResponse,
  Capture,
  CitationState,
  CommitDailyPlanResult,
  CompanionAmbiguityCandidate,
  CompanionIntent,
  CompanionSentItem,
  CompanionToolStep,
  CompanionWebSource,
  ContextDisclosureCandidate,
  DailyPlanProposal,
  MemoryCandidateConflict,
  OutboundWithheld,
  PersonalMemory,
  PlanContent,
  PlanDraft,
  PracticeAttempt,
  Topic,
  WorkspaceAiReference,
  WorkspacePlan,
} from '../../types';
import { COMPANION_INTENT_LABEL } from '../../types';
import type { FreeSlotCandidate } from '../schedule/scheduleCoordination';
import Pill from '../ui/Pill';
import Button from '../ui/Button';
import Spinner from '../ui/Spinner';
import RichReplyText from '../ui/RichReplyText';
import PlanDraftEditor from '../plan/PlanDraftEditor';
import PracticeExperienceDraftCard from '../practice/PracticeExperienceDraftCard';
import ContextSourcesPanel, {
  type ContextAuthorizationSummary,
  type ContextDeliveryState,
  type DroppedCandidateItem,
} from '../memory/ContextSourcesPanel';
import MemorySuggestionBanner from '../memory/MemorySuggestionBanner';
import CompanionToolStatus, { type RealStageKind } from './CompanionToolStatus';
import DailyPlanCard from './DailyPlanCard';
import WebSourcesCards from './WebSourcesCards';
import {
  AmbiguityConfirmCard,
  InlineKnowledgeSuggestionCard,
  InlineScheduleSuggestionCard,
  type KnowledgeRelationSuggestion,
} from './CompanionInlineCards';
import homeStyles from '../HomeV2Page.module.css';

export type CompanionTurn = {
  id: string;
  kind: 'companion';
  /** CONVERSATION-001：服务端 SQLite 持久化元信息（用于跨页恢复、原地重试与不重发防重）。 */
  conversationId?: string | null;
  userMessageId?: string | null;
  assistantMessageId?: string | null;
  messageSeq?: number | null;
  persistedStatus?: 'pending' | 'streaming' | 'complete' | 'interrupted' | 'failed' | null;
  operationId?: string | null;
  userText: string;
  createdAt: number;
  loading: boolean;
  stage: RealStageKind;
  cancelled: boolean;
  resolvedIntent: CompanionIntent | string | null;
  explicitIntent: CompanionIntent | null;
  status: 'answered' | 'needs_confirmation' | 'no_evidence' | null;
  answer: string | null;
  ambiguityQuestion: string | null;
  ambiguityCandidates: CompanionAmbiguityCandidate[];
  ambiguityResolvedTitle: string | null;
  citations: WorkspaceAiReference[];
  /** MEMORY-001 §09 第 3 态：明确引用 / 明确未引用 / 未知 */
  citationState?: CitationState | null;
  /** 服务端真实序列化进入模型请求的来源（来自 POST /api/ai/chat 的 disclosure.sent） */
  sentSources?: CompanionSentItem[];
  /** 服务端 disclosure.candidates 原始明细 */
  disclosureCandidates?: ContextDisclosureCandidate[];
  /** 模型声称但未发送、已被服务端丢弃的引用 */
  rejectedCitations?: string[];
  /** 真实出站状态：sent / denied_not_sent / partial_sent / uncertain_agent / uncertain_transport / upstream_error_sent */
  deliveryState?: ContextDeliveryState;
  deliveryNote?: string | null;
  /** Agent 多轮中在后续拒发前已经发往外部模型的轮次数（如第 2 轮被拒时为 1） */
  partialSentRounds?: number | null;
  /** Agent 多轮中被出站门禁拒绝的轮次号（1-based） */
  deniedRound?: number | null;
  /** Agent 跨轮真实出站账本与撤权状态（来自后端 workspaceRoutes.ts:691-697） */
  outboundRounds?: AgentOutboundRound[];
  agentMemoryRevoked?: boolean;
  agentTermination?: { code: string; round: number } | null;
  agentWithheld?: AgentWithheldContext[];
  /** 本轮是否允许历史对话指代解析（resolveHistory） */
  resolveHistoryEnabled?: boolean;
  /** 服务端账户级全局记忆是否关闭（用于区分账户级全局关 vs 单轮关） */
  globalMemoryDisabled?: boolean;
  candidateSources: WorkspaceAiReference[];
  /** 服务端因预算或场景未发往模型的候选条目 */
  droppedCandidates?: DroppedCandidateItem[];
  /** 服务端因授权未开启而扣留的条目（如关闭长期记忆时的记忆与主题已确认决定） */
  withheldNotes?: OutboundWithheld[];
  /** 用户本轮主动选中的外部资料数量 */
  selectedResourceCount?: number;
  /** 服务端真实场景名（general / discussion / recall / topic_continue 等） */
  contextScene?: string | null;
  /** 本轮请求发往服务端时的 useMemory 值（用于区分用户主动关闭 vs 场景不读取） */
  memoryRequested?: boolean;
  contextFailed: boolean;
  memoryUsed: boolean;
  topicId: string | null;
  topicTitle: string | null;
  toolSteps: CompanionToolStep[];
  /** 本轮实时联网检索/网页正文读取到的结构化公开来源（持久化于 disclosure.webSources） */
  webSources?: CompanionWebSource[];
  degraded: string;
  modelId: string | null;
  elapsedMs: number | null;
  // 规划草案状态
  draftLoading: boolean;
  planDraft: PlanDraft | null;
  planDraftOpId: string;
  planBusy: boolean;
  planBusyAction: 'save' | 'defer' | 'reject' | null;
  confirmedPlan: WorkspacePlan | null;
  scheduledCount: number;
  planDecisionNote: string | null;
  planConflictReload: boolean;
  // 日程协调建议
  scheduleSlots: FreeSlotCandidate[];
  // 知识关联建议
  knowledgeSuggestion: KnowledgeRelationSuggestion | null;
  // 记忆候选
  extractingCandidate: boolean;
  candidateMemory: PersonalMemory | null;
  candidateConflicts: MemoryCandidateConflict[];
  candidateDismissed: boolean;
  candidateNote: string | null;
  memoryInlineOpen: boolean;
  // 实践与经验整理建议
  savedPractice: PracticeAttempt | null;
  practiceSaving: boolean;
  aiExpDraftLoading: boolean;
  aiExpDraft: AttemptAiExperienceDraftResponse | null;
  aiExpDraftIgnored: boolean;
  // 快速降级直记念头（当 AI 未配置或失败时一键转存）
  fallbackCapture: Capture | null;
  fallbackSaving: boolean;
  copied: boolean;
  error: string | null;
  errorCode: string | null;
  // DAILY-PLANNER-001：聊完一键提炼需求与今日时段优先级规划卡
  dailyPlanLoading?: boolean;
  dailyPlanProposal?: DailyPlanProposal | null;
  dailyPlanCommitted?: CommitDailyPlanResult | null;
  dailyPlanError?: string | null;
};

function CompanionTurnViewInner({
  turn,
  submitting,
  allTopics,
  recentPlans,
  fallbackSourceRef,
  onStop,
  onRetry,
  onRestoreInput,
  onFallbackSaveCapture,
  onPickAmbiguityCandidate,
  onSkipAmbiguity,
  onGeneratePlanDraft,
  onReloadPlanDraft,
  onSavePlanDraft,
  onDeferPlanDraft,
  onRejectPlanDraft,
  onProceedConfirmPlan,
  onContinueDiscuss,
  onCopyText,
  onOpenSaveOutcome,
  onExtractMemoryCandidate,
  onToggleMemoryInline,
  onDismissMemoryCandidate,
  onRecordPracticeAndOrganize,
  onReorganizeExperienceDraft,
  onIgnoreExperienceDraft,
  onExperienceSaved,
  onRefreshSidebar,
  onProposeDailyPlan,
  onDismissDailyPlan,
  onDailyPlanCommitted,
}: {
  turn: CompanionTurn;
  submitting: boolean;
  allTopics: Topic[];
  recentPlans: WorkspacePlan[];
  fallbackSourceRef: string | null;
  onStop: () => void;
  onRetry: () => void;
  onRestoreInput: () => void;
  onFallbackSaveCapture: () => void;
  onPickAmbiguityCandidate: (cand: CompanionAmbiguityCandidate) => void;
  onSkipAmbiguity: () => void;
  onGeneratePlanDraft: () => void;
  onReloadPlanDraft: () => void;
  onSavePlanDraft: (content: PlanContent) => void;
  onDeferPlanDraft: (content: PlanContent, dirty: boolean) => void;
  onRejectPlanDraft: () => void;
  onProceedConfirmPlan: (acceptedContent: PlanContent, excludedCount: number) => void;
  onContinueDiscuss: (hintText: string) => void;
  onCopyText: (text: string) => void;
  onOpenSaveOutcome: (kind: 'thought' | 'experience') => void;
  onExtractMemoryCandidate: () => void;
  onToggleMemoryInline: (open: boolean) => void;
  onDismissMemoryCandidate: () => void;
  onRecordPracticeAndOrganize: () => void;
  onReorganizeExperienceDraft: () => void;
  onIgnoreExperienceDraft: () => void;
  onExperienceSaved: (updatedPractice: PracticeAttempt | null) => void;
  onRefreshSidebar: () => void;
  onProposeDailyPlan?: () => void;
  onDismissDailyPlan?: () => void;
  onDailyPlanCommitted?: (result: CommitDailyPlanResult) => void;
}) {
  const sentSources = turn.sentSources;
  const droppedCandidates = turn.droppedCandidates ?? [];
  const withheldNotes = turn.withheldNotes ?? [];
  const agentWithheld = turn.agentWithheld ?? [];
  const outboundRounds = turn.outboundRounds ?? [];
  const selectedResourceCount = turn.selectedResourceCount ?? 0;

  // 009C-01C §3：严禁根据单个错误码推断整个请求 0 字节出站！
  // 完全以 HomeV2Page 依据后端 outboundStatus / disclosure.transport / channel / round 判定的 deliveryState 为准。
  const effectiveDeliveryState: ContextDeliveryState = turn.deliveryState
    ? turn.deliveryState
    : turn.degraded === 'outbound_denied'
      ? 'denied_not_sent'
      : turn.toolSteps.length > 0 && (!sentSources || sentSources.length === 0)
        ? 'uncertain_agent'
        : 'sent';

  const isNonStandardDelivery = effectiveDeliveryState !== 'sent' || Boolean(turn.agentMemoryRevoked);
  const isDeniedNotSent = effectiveDeliveryState === 'denied_not_sent';

  const isPureChat =
    turn.resolvedIntent === 'chat' &&
    turn.citations.length === 0 &&
    (!sentSources || sentSources.length === 0) &&
    turn.candidateSources.length === 0 &&
    droppedCandidates.length === 0 &&
    withheldNotes.length === 0 &&
    agentWithheld.length === 0 &&
    outboundRounds.length === 0 &&
    !turn.agentMemoryRevoked &&
    !turn.topicId &&
    !turn.contextFailed &&
    turn.memoryRequested !== false &&
    effectiveDeliveryState === 'sent';

  const authorizationSummary: ContextAuthorizationSummary = {
    longTermMemory: turn.globalMemoryDisabled
      ? 'disabled_global'
      : turn.memoryRequested === false
        ? 'disabled_by_user'
        : turn.memoryUsed === false
          ? 'disabled_by_scene'
          : 'authorized',
    sessionContext: 'included',
    topicInfo: {
      attached: Boolean(turn.topicId && turn.topicTitle),
      title: turn.topicTitle,
      basicOnly: turn.contextScene === 'general' || turn.resolvedIntent === 'chat',
    },
    historySearch:
      turn.resolveHistoryEnabled === false
        ? 'explicit_only'
        : turn.contextScene === 'general' || turn.resolvedIntent === 'chat'
          ? 'not_enabled_for_scene'
          : 'enabled',
    selectedResourcesCount: selectedResourceCount,
    scene: turn.contextScene ?? null,
  };

  const waitingConfirm =
    turn.status === 'needs_confirmation' ||
    Boolean(
      turn.planDraft &&
        !turn.confirmedPlan &&
        (turn.planDraft.status === 'pending' || turn.planDraft.status === 'deferred')
    );

  const intentKey = turn.resolvedIntent as CompanionIntent | null;
  const intentBadge =
    intentKey && intentKey !== 'chat' && COMPANION_INTENT_LABEL[intentKey]
      ? COMPANION_INTENT_LABEL[intentKey]
      : null;

  return (
    <div
      className={homeStyles.botCard}
      data-testid="home-companion-turn"
      data-message-status={
        turn.persistedStatus ?? (turn.loading ? 'streaming' : turn.error ? 'failed' : turn.cancelled ? 'interrupted' : 'complete')
      }
    >
      {/* 顶部元信息：当前主题徽章、模型与耗时（极简低存在感） */}
      {(turn.topicTitle || turn.modelId || intentBadge) && !turn.loading && (
        <div className={homeStyles.assistMeta}>
          {turn.topicId && turn.topicTitle && (
            <Link
              to={`/topics/${encodeURIComponent(turn.topicId)}`}
              className={homeStyles.botLink}
              data-testid="home-discuss-topic-badge"
            >
              主题：{turn.topicTitle}
            </Link>
          )}
          {intentBadge && <span>{intentBadge}</span>}
          {turn.modelId && <span data-testid="companion-turn-model">{turn.modelId}</span>}
          {turn.elapsedMs !== null && <span>· {(turn.elapsedMs / 1000).toFixed(1)}s</span>}
        </div>
      )}

      {/* 能力调用透明化：真实阶段进度或默认折叠的工具调用步骤 */}
      <CompanionToolStatus
        loading={turn.loading || turn.draftLoading}
        stage={turn.draftLoading ? 'generating_plan_draft' : turn.stage}
        steps={turn.toolSteps}
        degraded={turn.degraded}
        waitingConfirmation={!turn.loading && !turn.draftLoading && waitingConfirm}
        onStop={onStop}
      />

      {/* 歧义确认与主题恢复（后端 status === 'needs_confirmation'） */}
      {turn.ambiguityQuestion && (
        <AmbiguityConfirmCard
          question={turn.ambiguityQuestion}
          candidates={turn.ambiguityCandidates}
          busy={turn.loading || submitting}
          resolvedTitle={turn.ambiguityResolvedTitle}
          onPickCandidate={onPickAmbiguityCandidate}
          onChatWithoutTopic={onSkipAmbiguity}
        />
      )}

      {/* AI 主体自然回应 */}
      {turn.answer && <RichReplyText text={turn.answer} />}

      {/* 联网参考来源结构化卡片：支持一键存为外部资料或记成念头 */}
      {!turn.loading && turn.webSources && turn.webSources.length > 0 && (
        <WebSourcesCards sources={turn.webSources} onSaved={onRefreshSidebar} />
      )}

      {/* 上下文透明化：严格复用后端 OutboundLedger 与 ContextDisclosure 展示真实出站状态 */}
      {(turn.answer || isNonStandardDelivery) && (
        <ContextSourcesPanel
          citations={turn.citations}
          citationState={turn.citationState ?? null}
          sentSources={
            effectiveDeliveryState === 'sent' || effectiveDeliveryState === 'upstream_error_sent'
              ? sentSources
              : effectiveDeliveryState === 'denied_not_sent'
                ? []
                : undefined
          }
          disclosureCandidates={turn.disclosureCandidates ?? []}
          rejectedCitations={turn.rejectedCitations ?? []}
          candidateSources={turn.candidateSources}
          droppedCandidates={droppedCandidates}
          withheldNotes={withheldNotes}
          agentWithheld={agentWithheld}
          outboundRounds={outboundRounds}
          agentMemoryRevoked={turn.agentMemoryRevoked === true}
          agentTermination={turn.agentTermination ?? null}
          deliveryState={effectiveDeliveryState}
          deliveryNote={
            turn.deliveryNote ??
            (isDeniedNotSent
              ? '服务端出站授权门禁在传输层前拦截了本轮请求，该轮未向模型发送内容；任何预览候选均未发往模型。'
              : null)
          }
          partialSentRounds={turn.partialSentRounds ?? null}
          deniedRound={turn.deniedRound ?? null}
          agentToolCount={turn.toolSteps.length}
          authorizationSummary={authorizationSummary}
          activeTopic={
            turn.topicId && turn.topicTitle
              ? { id: turn.topicId, title: turn.topicTitle }
              : null
          }
          memoryUsed={turn.memoryUsed}
          contextFailed={turn.contextFailed}
          hideWhenEmpty={isPureChat}
          defaultOpen={
            Boolean(turn.agentMemoryRevoked) ||
            effectiveDeliveryState === 'denied_not_sent' ||
            effectiveDeliveryState === 'partial_sent' ||
            effectiveDeliveryState === 'uncertain_transport' ||
            effectiveDeliveryState === 'upstream_error_sent'
          }
          scopeNote={
            turn.topicTitle
              ? turn.contextScene === 'general' || turn.resolvedIntent === 'chat'
                ? `普通聊天模式仅附带主题「${turn.topicTitle}」基本信息；如需完整主题讨论请显式进入上下文讨论`
                : `当前主题范围「${turn.topicTitle}」`
              : null
          }
        />
      )}

      {/* 1) 规划草案与正式计划确认（复用 PlanDraftEditor） */}
      {!turn.loading && !turn.draftLoading && turn.confirmedPlan && (
        <div
          style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 4 }}
          data-testid="companion-plan-confirmed"
        >
          <div className={homeStyles.botCardHead}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <Pill kind="done">正式计划已确认生效</Pill>
              <span style={{ fontWeight: 500 }}>{turn.confirmedPlan.content.title}</span>
            </div>
            <Link
              to={`/plans/${turn.confirmedPlan.id}`}
              className={homeStyles.botLink}
              data-testid="home-plan-open-formal"
            >
              打开正式计划 →
            </Link>
          </div>
          <p className={homeStyles.botLead} style={{ margin: 0, fontSize: 13 }}>
            服务端已创建正式计划（共 {turn.confirmedPlan.content.steps.length} 个步骤
            {turn.scheduledCount > 0 ? `，独立排入 ${turn.scheduledCount} 条日程` : ''}
            ）。
          </p>
        </div>
      )}

      {!turn.loading && !turn.draftLoading && turn.planDraft && !turn.confirmedPlan && (
        <div data-testid="companion-plan-draft-wrap">
          <PlanDraftEditor
            mode="draft"
            draft={turn.planDraft}
            initialContent={turn.planDraft.content}
            busy={turn.planBusy}
            busyAction={turn.planBusyAction}
            error={turn.error}
            conflictReloadAvailable={turn.planConflictReload}
            onReloadLatest={onReloadPlanDraft}
            notice={turn.planDecisionNote}
            onSaveDraft={onSavePlanDraft}
            onDeferDraft={onDeferPlanDraft}
            onRejectDraft={onRejectPlanDraft}
            onContinueDiscuss={(content) =>
              onContinueDiscuss(`关于《${content.title}》这份规划草案，我想调整：`)
            }
            onProceedConfirm={onProceedConfirmPlan}
          />
        </div>
      )}

      {/* 2) 日程协调建议内联卡片 */}
      {!turn.loading && turn.scheduleSlots.length > 0 && (
        <InlineScheduleSuggestionCard
          initialSlots={turn.scheduleSlots}
          plans={recentPlans}
          topicId={turn.topicId}
          onContinueDiscuss={onContinueDiscuss}
          onChanged={onRefreshSidebar}
        />
      )}

      {/* 3) 知识关联建议内联卡片 */}
      {!turn.loading && turn.knowledgeSuggestion && (
        <InlineKnowledgeSuggestionCard
          suggestion={turn.knowledgeSuggestion}
          onContinueDiscuss={onContinueDiscuss}
          onSaved={onRefreshSidebar}
        />
      )}

      {/* 4) 记忆候选建议条（复用 MemorySuggestionBanner，低打扰内联） */}
      {turn.candidateNote && (
        <p className="v2-groupNote" style={{ margin: '4px 0 0' }} role="status">
          {turn.candidateNote}
        </p>
      )}

      {turn.candidateMemory && !turn.candidateDismissed && (
        <MemorySuggestionBanner
          candidateMemory={turn.candidateMemory}
          conflicts={turn.candidateConflicts}
          topicId={turn.topicId}
          onDismiss={onDismissMemoryCandidate}
        />
      )}

      {!turn.candidateMemory && turn.memoryInlineOpen && fallbackSourceRef && (
        <MemorySuggestionBanner
          initialKind={
            /目标|想学|打算|准备/.test(turn.userText)
              ? 'goal'
              : /决定|选用|确定/.test(turn.userText)
                ? 'decision'
                : 'preference'
          }
          initialContent={turn.userText.trim().slice(0, 600)}
          sourceRef={fallbackSourceRef}
          topicId={turn.topicId}
          promptText="是否将这条偏好或长期信息保存为个人记忆？（确认后才会进入后续上下文）"
          onDismiss={() => onToggleMemoryInline(false)}
        />
      )}

      {/* 5) 实践记录与经验整理建议（复用 PracticeExperienceDraftCard） */}
      {turn.aiExpDraftLoading && (
        <p className={homeStyles.botLead}>
          <Spinner label="正在基于真实实践记录整理经验建议…" />
        </p>
      )}

      {!turn.aiExpDraftLoading && turn.aiExpDraft && turn.savedPractice && !turn.aiExpDraftIgnored && (
        <PracticeExperienceDraftCard
          practice={turn.savedPractice}
          draftResponse={turn.aiExpDraft}
          topics={allTopics}
          reorganizing={turn.aiExpDraftLoading}
          onReorganize={onReorganizeExperienceDraft}
          onIgnore={onIgnoreExperienceDraft}
          onSaved={({ updatedPractice }) => onExperienceSaved(updatedPractice)}
        />
      )}

      {/* 6) 今日需求拆解与时段优先级规划卡（DAILY-PLANNER-001） */}
      {turn.dailyPlanLoading && (
        <p className={homeStyles.botLead}>
          <Spinner label="正在梳理需求并按时段排优先级…" />
        </p>
      )}

      {!turn.dailyPlanLoading && turn.dailyPlanError && (
        <p className={homeStyles.botLead} style={{ color: 'var(--st-fail)', margin: 0 }} role="alert">
          {turn.dailyPlanError}
        </p>
      )}

      {!turn.dailyPlanLoading && turn.dailyPlanProposal && onDailyPlanCommitted && (
        <DailyPlanCard
          proposal={turn.dailyPlanProposal}
          topicId={turn.topicId}
          committed={turn.dailyPlanCommitted ?? null}
          regenerating={Boolean(turn.dailyPlanLoading)}
          onRegenerate={onProposeDailyPlan}
          onDismiss={onDismissDailyPlan}
          onCommitted={onDailyPlanCommitted}
        />
      )}

      {/* 低打扰操作栏：聊完后可一键提炼需求与今日时段规划，或存为念头/经验 */}
      {!turn.loading && !turn.draftLoading && turn.answer && !turn.planDraft && !turn.confirmedPlan && (
        <div className={homeStyles.replyActionRow}>
          {onProposeDailyPlan && !turn.dailyPlanProposal && (
            <button
              type="button"
              className={homeStyles.primaryTinyBtn}
              disabled={submitting || Boolean(turn.dailyPlanLoading)}
              onClick={onProposeDailyPlan}
              data-testid="companion-propose-daily-plan-btn"
            >
              {turn.dailyPlanLoading ? '提炼中…' : '提炼今日时段规划'}
            </button>
          )}

          <button
            type="button"
            className={homeStyles.ghostActionBtn}
            onClick={() => onCopyText(turn.answer!)}
          >
            {turn.copied ? '已复制 ✓' : '复制'}
          </button>

          {!isPureChat && (
            <>
              <button
                type="button"
                className={homeStyles.ghostActionBtn}
                onClick={() => onOpenSaveOutcome('thought')}
                data-testid="home-discuss-save-thought"
              >
                存为念头
              </button>

              {(turn.resolvedIntent === 'practice' || turn.resolvedIntent === 'reflect') &&
                !turn.aiExpDraft && (
                  <button
                    type="button"
                    className={homeStyles.ghostActionBtn}
                    disabled={turn.practiceSaving || turn.aiExpDraftLoading}
                    onClick={onRecordPracticeAndOrganize}
                    data-testid="companion-practice-organize-btn"
                  >
                    {turn.practiceSaving ? '记录实践中…' : '记录实践并整理经验'}
                  </button>
                )}

              {turn.resolvedIntent !== 'practice' && turn.resolvedIntent !== 'reflect' && (
                <button
                  type="button"
                  className={homeStyles.ghostActionBtn}
                  onClick={() => onOpenSaveOutcome('experience')}
                  data-testid="home-discuss-save-experience"
                >
                  整理为经验
                </button>
              )}

              {!turn.candidateMemory && !turn.memoryInlineOpen && (
                <button
                  type="button"
                  className={homeStyles.ghostActionBtn}
                  disabled={turn.extractingCandidate}
                  onClick={onExtractMemoryCandidate}
                  data-testid="home-discuss-suggest-memory"
                >
                  {turn.extractingCandidate ? '生成建议中…' : '存为记忆候选'}
                </button>
              )}

              <button
                type="button"
                className={homeStyles.ghostActionBtn}
                disabled={submitting}
                onClick={onGeneratePlanDraft}
                data-testid="companion-generate-plan-btn"
              >
                生成规划草案
              </button>
            </>
          )}
        </div>
      )}

      {/* 异常、取消、未配置模型与网络中断真实恢复 */}
      {!turn.loading && !turn.draftLoading && turn.cancelled && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} data-testid="companion-cancelled-state">
          <p className="v2-groupNote" style={{ margin: 0 }} role="status">
            {turn.answer
              ? '本次生成已中断，以上为中断前已持久化保存的部分内容。你可以重新生成或放回输入框继续修改。'
              : '已取消本次请求，未修改任何记录。你可以重新发送或放回输入框修改。'}
          </p>
          <div className="v2-captureActions">
            <Button variant="primary" disabled={submitting} onClick={onRetry} data-testid="companion-retry-btn">
              {turn.answer ? '重新生成' : '重试'}
            </Button>
            <Button disabled={submitting} onClick={onRestoreInput}>
              放回输入框修改
            </Button>
          </div>
        </div>
      )}

      {!turn.loading && !turn.draftLoading && turn.error && !turn.planDraft && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} data-testid="companion-error-state">
          <p className={homeStyles.botLead} style={{ color: 'var(--st-fail)', margin: 0 }} role="alert">
            {turn.error}
          </p>
          <div className="v2-captureActions">
            <Button variant="primary" disabled={submitting} onClick={onRetry} data-testid="companion-retry-btn">
              重试
            </Button>
            <Button disabled={submitting} onClick={onRestoreInput}>
              放回输入框修改
            </Button>
            {!turn.fallbackCapture ? (
              <Button
                disabled={turn.fallbackSaving}
                onClick={onFallbackSaveCapture}
                data-testid="companion-fallback-capture-btn"
              >
                {turn.fallbackSaving ? '保存中…' : '不经 AI 直接存为念头'}
              </Button>
            ) : (
              <Link to={`/capture/${turn.fallbackCapture.id}`} className={homeStyles.botLink}>
                已存为念头，查看详情 →
              </Link>
            )}
            {(turn.errorCode === 'ai_not_configured' || turn.errorCode === 'ai_disabled') && (
              <Link
                to="/settings/ai"
                className={homeStyles.botLink}
                data-testid="companion-goto-ai-settings"
              >
                前往「AI 模型设置」 →
              </Link>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 60fps 渲染隔离：用户在输入框高速打字或最新一轮流式增量刷新时，
 * 所有状态未发生变化的已完成历史轮次 0 次重渲染。
 */
const CompanionTurnView = memo(CompanionTurnViewInner, (prev, next) => (
  prev.turn === next.turn &&
  prev.submitting === next.submitting &&
  prev.allTopics === next.allTopics &&
  prev.recentPlans === next.recentPlans &&
  prev.fallbackSourceRef === next.fallbackSourceRef
));

export default CompanionTurnView;
