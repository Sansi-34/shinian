// 拾念 V2 · 首页（统一 AI 伙伴交互与快速记录空间 · FRONTEND-009A）
// - 默认进入「统一对话（companion）」：用户无需理解底层意图分类、上下文引擎或工具编排，直接自然表达想法；
// - 根据后端真实响应（POST /api/ai/chat 等），在同一套纸张质感对话流内呈现普通回答、规划草案、日程建议、经验整理、知识关联、记忆候选、外部研究、来源引用与工具调用状态；
// - 常驻保留明确的「直记念头」切换胶囊（不经任何 AI 接口，写完回车立刻落库）。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import api, { ApiError } from '../api';
import type {
  AiModelsResponse,
  AiSettings,
  AskCandidate,
  AskListItem,
  AskPreviewResponse,
  AskPublic,
  AskSearchResponse,
  AssistDraftAttempt,
  AssistHistoryEntry,
  Attempt,
  AttemptAiExperienceDraftResponse,
  Capture,
  CitationState,
  CommitDailyPlanResult,
  CompanionAmbiguityCandidate,
  CompanionIntent,
  CompanionSentItem,
  ContextDisclosureCandidate,
  Conversation,
  ExploreMode,
  ExplorePublic,
  ExternalResource,
  MemoryCandidateConflict,
  MemoryKind,
  OutboundWithheld,
  PersonalMemory,
  PlanContent,
  PlanDraft,
  PracticeAttempt,
  RecentAttempt,
  SearchUnifiedHit,
  TimeBucket,
  TodayOverview,
  TodayTodoItem,
  Topic,
  TopicContextState,
  WorkspaceAiReference,
  WorkspaceContextScene,
  WorkspacePlan,
} from '../types';
import {
  COMPANION_INTENT_LABEL,
  EXPLORE_MODE_LABEL,
  EXPLORE_STATUS_LABEL,
  exploreErrorText,
  inferExploreModeFromText,
  looksLikeExternalExploreQuery,
  newOperationId,
  PLAN_DRAFT_STATUS_LABEL,
  PLAN_STATUS_LABEL,
  RESOURCE_TYPE_LABEL,
  TIME_BUCKET_LABEL,
  workspacePlanErrorText,
} from '../types';
import { addDaysToDateKey, todayDateKey, useDisplayTimezone } from '../scheduleTime';
import { dayLabel, dayTimeLabel } from './format';
import {
  readRecentModelIds,
  rememberRecentModelId,
  useLongTermMemoryEnabled,
  useMcpToolsEnabled,
} from './preferences';
import V2Shell from './V2Shell';
import { useDesktop } from './desktop/DesktopContext';
import { clearDraft, readDraft, useUnsavedWarning, writeDraft } from './desktop/draftStore';
import TodayContextPanel from './home/TodayContextPanel';
import DailyBriefingModal, { type BriefingTab } from './home/DailyBriefingModal';
import OnboardingGuideCard from './home/OnboardingGuideCard';
import {
  archiveVaultConversation,
  cancelPersistedTurn,
  deleteVaultConversation,
  getVaultConversationSnapshot,
  getVaultSelectionSeq,
  loadOlderConversationMessages,
  refreshConversationList,
  renameVaultConversation,
  replaceVaultTurns,
  retryPersistedTurn,
  selectVaultConversation,
  sendPersistedTurn,
  startNewBlankConversation,
} from './home/conversationStore';
import Pill, { type StatusKind } from './ui/Pill';
import MacSelect from './ui/MacSelect';
import Button from './ui/Button';
import Spinner from './ui/Spinner';
import AskAnswerView from './ui/AskAnswerView';
import RichReplyText from './ui/RichReplyText';
import PlanDraftEditor from './plan/PlanDraftEditor';
import PlanConfirmSheet from './plan/PlanConfirmSheet';
import PracticeExperienceDraftCard from './practice/PracticeExperienceDraftCard';
import ContextSourcesPanel, {
  type ContextDeliveryState,
  type DroppedCandidateItem,
} from './memory/ContextSourcesPanel';
import MemorySuggestionBanner from './memory/MemorySuggestionBanner';
import ChatResourcePickerModal from './resource/ChatResourcePickerModal';
import SaveDiscussionOutcomeModal, {
  type SaveOutcomeKind,
} from './resource/SaveDiscussionOutcomeModal';
import ExploreReportView from './explore/ExploreReportView';
import { computeFreeSlotCandidates } from './schedule/scheduleCoordination';
import { useConversationTurns } from '../features/home/state/useConversationTurns';
import {
  PLAN_BUSY_ACTION,
  needsPreSave,
  runPlanTurnCommand,
} from '../features/home/commands/planDraftCommands';
import CompanionTurnView, { type CompanionTurn } from './companion/CompanionTurnView';
import {
  SessionReauthBanner,
  type KnowledgeRelationSuggestion,
} from './companion/CompanionInlineCards';
import type { RealStageKind } from './companion/CompanionToolStatus';
import './shared.css';
import styles from './HomeV2Page.module.css';

type ChatMode =
  | 'companion'
  | 'assist'
  | 'discuss'
  | 'explore'
  | 'plan'
  | 'practice'
  | 'capture'
  | 'ask';

const MAX_PICK = 8;
const HOME_USE_WEB_KEY = 'shinian.home-use-web.v1';
const makeOpId = (prefix: string) => `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

function readStoredUseWebPref(offlineLocked: boolean): boolean {
  if (offlineLocked) return false;
  try {
    const raw = localStorage.getItem(HOME_USE_WEB_KEY);
    if (raw === '0' || raw === 'false') return false;
  } catch {
    /* ignore */
  }
  return true;
}

function writeStoredUseWebPref(enabled: boolean): void {
  try {
    localStorage.setItem(HOME_USE_WEB_KEY, enabled ? '1' : '0');
  } catch {
    /* ignore */
  }
}

function errText(e: unknown, fallback: string) {
  const anyErr = e as { status?: number; body?: { message?: string; error?: string }; message?: string };
  if (anyErr?.body?.message) return anyErr.body.message;
  if (anyErr?.status === 401) return '登录状态已失效，请重新登录。';
  if (anyErr?.status === 0 || anyErr?.message === 'Failed to fetch') {
    return '网络连接失败，请检查服务是否在运行。';
  }
  return fallback;
}

/** 当模型未自动附带结构化草案时，根据用户提问与 AI 回复生成可编辑的初始念头文本 */
function buildFallbackCaptureText(userText: string, reply: string): string {
  const q = userText.trim();
  const cleanReply = reply
    .replace(/```[\s\S]*?```/g, '')
    .replace(/[#*`>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleanReply) return q.slice(0, 400);
  const summary = cleanReply.length > 220 ? cleanReply.slice(0, 220) + '…' : cleanReply;
  return `${q}\n\nAI 解答要点：${summary}`.slice(0, 800);
}

const ASK_STATUS_PILL: Record<string, { kind: StatusKind; label: string }> = {
  pending: { kind: 'active', label: '生成中' },
  succeeded: { kind: 'done', label: '已生成' },
  failed: { kind: 'fail', label: '生成失败' },
  cancelled: { kind: 'idle', label: '已取消' },
  interrupted: { kind: 'partial', label: '已中断' },
};

const MODE_LABEL: Record<ChatMode, string> = {
  companion: '统一对话',
  assist: '问 AI · 辅助记录',
  discuss: '上下文对话',
  explore: '外部探索',
  plan: 'AI 共同规划',
  practice: '记录行动',
  capture: '直记念头',
  ask: '问我的记录',
};

type AssistAttemptPick = AssistDraftAttempt & {
  checked: boolean;
  opId: string;
  savedAttemptId?: string;
};

type AssistTurn = {
  id: string;
  kind: 'assist';
  userText: string;
  createdAt: number;
  loading: boolean;
  cancelled: boolean;
  interrupted: boolean;
  reply: string | null;
  modelId: string | null;
  durationMs: number | null;
  tokens: number | null;
  draftText: string;
  draftDirty: boolean;
  hasDraft: boolean;
  draftExpanded: boolean;
  draftAttempts: AssistAttemptPick[];
  newAttemptText: string;
  savingDraft: boolean;
  /** 念头一旦入库即暂存，防止后续某条尝试保存失败重试时重复创建念头 */
  createdCapture: Capture | null;
  savedCapture: Capture | null;
  savedAttemptsCount: number;
  copied: boolean;
  userProvenance?: string | null;
  replyProvenance?: string | null;
  historyWithheld?: number;
  error: string | null;
  errorCode: string | null;
};

type CaptureTurn = {
  id: string;
  kind: 'capture';
  userText: string;
  createdAt: number;
  capture: Capture | null;
  retrying: boolean;
  error: string | null;
  attemptDraft: string;
  attemptSaving: boolean;
  attemptError: string | null;
  addedAttempts: Attempt[];
  memorySuggestOpen?: boolean;
};

type AskTurn = {
  id: string;
  kind: 'ask';
  userText: string;
  createdAt: number;
  searching: boolean;
  search: AskSearchResponse | null;
  selectedKeys: string[];
  previewLoading: boolean;
  preview: AskPreviewResponse | null;
  creating: boolean;
  query: AskPublic | null;
  error: string | null;
  notice: string | null;
};

type PlanTurn = {
  id: string;
  kind: 'plan';
  phase: 'discuss' | 'draft';
  userText: string;
  createdAt: number;
  loading: boolean;
  discussAnswer: string | null;
  draftLoading: boolean;
  busy: boolean;
  busyAction: 'save' | 'defer' | 'reject' | null;
  draft: PlanDraft | null;
  confirmedPlan: WorkspacePlan | null;
  scheduledCount: number;
  decisionNote: string | null;
  error: string | null;
  errorCode: string | null;
  conflictReloadAvailable: boolean;
  /** 同一轮生成/重试复用 operationId，防重复提交 */
  draftOpId: string;
  citations?: WorkspaceAiReference[];
  citationState?: CitationState | null;
  sentSources?: CompanionSentItem[];
  disclosureCandidates?: ContextDisclosureCandidate[];
  rejectedCitations?: string[];
  candidateSources?: WorkspaceAiReference[];
  droppedCandidates?: DroppedCandidateItem[];
  withheldNotes?: OutboundWithheld[];
  historyWithheld?: number;
  userProvenance?: string | null;
  replyProvenance?: string | null;
  deliveryState?: ContextDeliveryState;
  deliveryNote?: string | null;
  globalMemoryDisabled?: boolean;
  selectedResourceCount?: number;
  contextScene?: string | null;
  memoryRequested?: boolean;
  memoryUsed?: boolean;
};

type PracticeTurn = {
  id: string;
  kind: 'practice';
  userText: string;
  createdAt: number;
  saving: boolean;
  practice: PracticeAttempt | null;
  topicName: string | null;
  planStepLabel: string | null;
  error: string | null;
  detailsOpen: boolean;
  problemsDraft: string;
  openQuestionsDraft: string;
  detailsSaving: boolean;
  detailsError: string | null;
  detailsNotice: string | null;
  aiDraftLoading: boolean;
  aiDraft: AttemptAiExperienceDraftResponse | null;
  aiDraftIgnored: boolean;
  aiDraftError: string | null;
  aiDraftErrorCode: string | null;
  memorySuggestOpen?: boolean;
};

type DiscussTurn = {
  id: string;
  kind: 'discuss';
  userText: string;
  createdAt: number;
  loading: boolean;
  answer: string | null;
  citations: WorkspaceAiReference[];
  citationState?: CitationState | null;
  sentSources?: CompanionSentItem[];
  disclosureCandidates?: ContextDisclosureCandidate[];
  rejectedCitations?: string[];
  candidateSources?: WorkspaceAiReference[];
  droppedCandidates?: DroppedCandidateItem[];
  withheldNotes?: OutboundWithheld[];
  historyWithheld?: number;
  userProvenance?: string | null;
  replyProvenance?: string | null;
  deliveryState?: ContextDeliveryState;
  deliveryNote?: string | null;
  globalMemoryDisabled?: boolean;
  selectedResourceCount?: number;
  contextScene?: string | null;
  memoryRequested?: boolean;
  memoryUsed: boolean;
  topicId: string | null;
  topicTitle: string | null;
  extractingCandidate: boolean;
  candidateMemory: PersonalMemory | null;
  candidateConflicts: MemoryCandidateConflict[];
  candidateDismissed: boolean;
  candidateNote: string | null;
  error: string | null;
  errorCode: string | null;
};

type ExploreTurn = {
  id: string;
  kind: 'explore';
  userText: string;
  createdAt: number;
  loading: boolean;
  loadingStage: 'searching' | 'fetching' | 'analyzing';
  serverExploreId: string | null;
  explore: ExplorePublic | null;
  personalCategories: string[];
  topicId: string | null;
  error: string | null;
  errorCode: string | null;
};

type ChatTurn =
  | CompanionTurn
  | AssistTurn
  | DiscussTurn
  | ExploreTurn
  | PlanTurn
  | PracticeTurn
  | CaptureTurn
  | AskTurn;

function sceneForIntent(intent: string | null | undefined, hasTopic: boolean): WorkspaceContextScene {
  if (intent === 'chat') return 'general';
  if (intent === 'plan') return 'planning';
  if (intent === 'schedule') return 'scheduling';
  if (intent === 'recall') return 'recall';
  if (intent === 'reflect') return 'review';
  if (intent === 'explore' || intent === 'research' || intent === 'knowledge') {
    return 'knowledge_explore';
  }
  if (intent === 'practice' || (intent === 'discuss' && hasTopic)) return 'topic_continue';
  return 'discussion';
}

export default function HomeV2Page() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [timezone] = useDisplayTimezone();
  const { workspace, appMeta, runtimeStatus, rightPanelOpen, toggleRightPanel, setRightPanelOpen } = useDesktop();
  const vaultId = workspace.vault?.vaultId ?? 'default';
  const [todayOverview, setTodayOverview] = useState<TodayOverview | null>(null);
  const [todayRefreshKey, setTodayRefreshKey] = useState(0);
  const [homeSubView, setHomeSubView] = useState<'workbench' | 'chat'>('workbench');
  const [todayCardExpanded, setTodayCardExpanded] = useState(true);
  const [quickTodoOpen, setQuickTodoOpen] = useState(false);
  const [quickTodoText, setQuickTodoText] = useState('');
  const [quickTodoBusy, setQuickTodoBusy] = useState(false);
  const [togglingTodoIds, setTogglingTodoIds] = useState<Record<string, boolean>>({});
  const [recentCompletedTodo, setRecentCompletedTodo] = useState<{ id: string; title: string } | null>(null);
  const capturesSeqRef = useRef(0);
  const [briefingModal, setBriefingModal] = useState<{ open: boolean; tab: BriefingTab }>({
    open: false,
    tab: 'morning',
  });
  // 输入框 @ 实时引用笔记/主题/经验/资料（FTS5 驱动）
  const [mentionedRefs, setMentionedRefs] = useState<Array<{ ref: string; title: string; badge: string }>>([]);
  const [mentionAnchor, setMentionAnchor] = useState<{ start: number; end: number; query: string } | null>(null);
  const [mentionHits, setMentionHits] = useState<Array<{ ref: string; title: string; snippet: string; badge: string }>>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionActiveIdx, setMentionActiveIdx] = useState(0);
  const offlineLocked = workspace.offlineOnly || appMeta?.offlineOnly === true;
  const [longTermMemoryEnabled, updateLongTermMemory, memorySettingMeta] = useLongTermMemoryEnabled();
  const [mcpToolsEnabled] = useMcpToolsEnabled();
  const [serverMcpExecutionEnabled, setServerMcpExecutionEnabled] = useState(false);
  const [useMemoryForTurn, setUseMemoryForTurn] = useState(true);
  const [webAccessAllowed, setWebAccessAllowed] = useState(!offlineLocked);
  const [useWebForTurn, setUseWebForTurn] = useState(() => readStoredUseWebPref(offlineLocked));
  const [webToggleBusy, setWebToggleBusy] = useState(false);
  const [allowHistoryRetrieval, setAllowHistoryRetrieval] = useState(true);
  const [inflightRevocationNote, setInflightRevocationNote] = useState<string | null>(null);
  const effectiveUseMemory = longTermMemoryEnabled && useMemoryForTurn;

  useEffect(() => {
    let alive = true;
    void api
      .getNetworkSettings()
      .then((view) => {
        if (!alive) return;
        setWebAccessAllowed(view.effectiveAllowed);
        if (!view.effectiveAllowed) {
          setUseWebForTurn(false);
        }
      })
      .catch(() => {
        /* ignore */
      });
    return () => {
      alive = false;
    };
  }, []);

  // 订阅同源 BroadcastChannel：速记浮窗保存新念头或外部资料后自动刷新首页侧栏与今日实况
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    let ch: BroadcastChannel | null = null;
    try {
      ch = new BroadcastChannel('shinian:data-sync');
      ch.onmessage = () => {
        setTodayRefreshKey((k) => k + 1);
      };
    } catch {
      /* ignore */
    }
    return () => {
      ch?.close();
    };
  }, []);

  async function handleToggleWebForTurn() {
    if (offlineLocked || webToggleBusy) return;
    if (useWebForTurn) {
      setUseWebForTurn(false);
      writeStoredUseWebPref(false);
      return;
    }
    if (!webAccessAllowed) {
      setWebToggleBusy(true);
      try {
        const updated = await api.updateNetworkSettings({ webAccessEnabled: true });
        setWebAccessAllowed(updated.effectiveAllowed);
        if (updated.effectiveAllowed) {
          setUseWebForTurn(true);
          writeStoredUseWebPref(true);
        }
      } catch {
        /* ignore */
      } finally {
        setWebToggleBusy(false);
      }
      return;
    }
    setUseWebForTurn(true);
    writeStoredUseWebPref(true);
  }

  // 真实主题上下文标识（支持从主题页 ?topicId=... 传入或手动切换历史主题）
  const [activeTopicId, setActiveTopicId] = useState<string | null>(() => {
    const raw = (searchParams.get('topicId') || '').trim();
    return raw || null;
  });
  const [activeTopicState, setActiveTopicState] = useState<TopicContextState | null>(null);
  const [pendingCandidateBanner, setPendingCandidateBanner] = useState<PersonalMemory | null>(null);
  const [dismissedPendingCandIds, setDismissedPendingCandIds] = useState<Set<string>>(() => new Set());

  // 外部资料联动状态（支持在对话中选择多份资料、上传后提问、以及从 ?resourceId=... 带入）
  const [selectedResources, setSelectedResources] = useState<ExternalResource[]>([]);
  const [resourcePickerOpen, setResourcePickerOpen] = useState(false);
  const [linkingSelectedResources, setLinkingSelectedResources] = useState(false);
  const [homeResourceNotice, setHomeResourceNotice] = useState<{ text: string; to?: string } | null>(
    null
  );
  const [saveOutcomeState, setSaveOutcomeState] = useState<{
    open: boolean;
    kind: SaveOutcomeKind;
    question: string;
    answer: string;
    citations: WorkspaceAiReference[];
    topicId: string | null;
  } | null>(null);

  // 基础库数据（左栏历史与状态栏）
  const [captures, setCaptures] = useState<Capture[]>([]);
  const [attempts, setAttempts] = useState<RecentAttempt[]>([]);
  const [asks, setAsks] = useState<AskListItem[]>([]);
  const [recentPlans, setRecentPlans] = useState<WorkspacePlan[]>([]);
  const [pendingPlanDrafts, setPendingPlanDrafts] = useState<PlanDraft[]>([]);
  const [recentExplores, setRecentExplores] = useState<ExplorePublic[]>([]);
  const [allTopics, setAllTopics] = useState<Topic[]>([]);
  const [topicsTotal, setTopicsTotal] = useState(0);
  const [experiencesTotal, setExperiencesTotal] = useState(0);
  // 记录实践模式下的轻量可选关联（不强制选择）
  const [practiceTopicId, setPracticeTopicId] = useState('');
  const [practicePlanStepKey, setPracticePlanStepKey] = useState('');
  const [planConfirmModal, setPlanConfirmModal] = useState<{
    turnId: string;
    draft: PlanDraft;
    content: PlanContent;
    excludedCount: number;
  } | null>(null);

  // 对话状态：默认进入「统一对话（companion）」，用户无需先区分独立模式；同时兼容显式 ?mode=... 深链
  const initialUrlMode = searchParams.get('mode') as ChatMode | null;
  const initialUrlTopicId = (searchParams.get('topicId') || '').trim();
  const [mode, setMode] = useState<ChatMode>(() => {
    if (
      initialUrlMode &&
      (
        ['companion', 'assist', 'discuss', 'explore', 'plan', 'practice', 'capture', 'ask'] as ChatMode[]
      ).includes(initialUrlMode)
    ) {
      return initialUrlMode;
    }
    // 桌面强制离线门禁已在首帧确定时直接落到「直记念头」，避免等待设置接口才切换
    if (offlineLocked && !initialUrlTopicId) {
      return 'capture';
    }
    return 'companion';
  });
  const [explicitIntent, setExplicitIntent] = useState<CompanionIntent | null>(null);
  const [topicPickerVisible, setTopicPickerVisible] = useState<boolean>(() => Boolean(initialUrlTopicId));
  const [isOnline, setIsOnline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [sessionExpired, setSessionExpired] = useState(false);
  const [sessionUsername, setSessionUsername] = useState('');
  const [exploreFocusMode, setExploreFocusMode] = useState<'auto' | ExploreMode>('auto');
  const initialDraftText = (() => {
    const urlQ = (searchParams.get('q') || '').trim();
    if (urlQ) return urlQ;
    return readDraft<string>(vaultId, 'home-composer')?.value ?? '';
  })();
  const [input, setInput] = useState<string>(initialDraftText);
  const [restoredDraftNotice, setRestoredDraftNotice] = useState<boolean>(() =>
    Boolean(!searchParams.get('q') && initialDraftText.trim())
  );
  const [submitting, setSubmitting] = useState(false);
  /**
   * ARCH-001E：会话轮次状态已抽到 `features/home/state/useConversationTurns`。
   *
   * 该 hook 修掉两个缺陷：
   *  1. `replaceVaultTurns` 原本写在 `setExtraTurns` 的更新器**内部**（更新器不纯，
   *     StrictMode 下会双写外部 store）；
   *  2. 更新器使用的快照是渲染期捕获的旧值，可能在 store 已更新后把新消息覆盖掉。
   *
   * 对外签名保持完全一致：`convSnap` / `turns` / `setTurns(prev => ...)` 用法不变。
   */
  const urlConversationId = (searchParams.get('conversationId') || '').trim() || null;
  const {
    convSnap,
    turns,
    setTurns,
    clearExtraTurns,
  } = useConversationTurns<ChatTurn>({
    vaultId,
    requestedConversationId: urlConversationId,
  });
  const [convSearchInput, setConvSearchInput] = useState('');
  const [renamingConvId, setRenamingConvId] = useState<string | null>(null);
  const [renamingTitle, setRenamingTitle] = useState('');
  const [confirmDeleteConvId, setConfirmDeleteConvId] = useState<string | null>(null);

  const [activeAskId, setActiveAskId] = useState<string | null>(null);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [plusMenuOpen, setPlusMenuOpen] = useState(false);
  const [modeMenuOpen, setModeMenuOpen] = useState(false);

  // 大模型选择与切换
  const [aiSettings, setAiSettings] = useState<AiSettings | null>(null);
  const [modelPopOpen, setModelPopOpen] = useState(false);
  const [modelsData, setModelsData] = useState<AiModelsResponse | null>(null);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelFilter, setModelFilter] = useState('');
  const [customModelId, setCustomModelId] = useState('');
  const [switchingModel, setSwitchingModel] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  const [recentModels, setRecentModels] = useState<string[]>(readRecentModelIds);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const threadContainerRef = useRef<HTMLDivElement>(null);
  const threadEndRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const prevTurnCountRef = useRef(0);
  const [showScrollBottomBtn, setShowScrollBottomBtn] = useState(false);
  const [privacyPopOpen, setPrivacyPopOpen] = useState(false);
  const privacyPopRef = useRef<HTMLDivElement>(null);
  const modelPickerRef = useRef<HTMLDivElement>(null);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const modeMenuRef = useRef<HTMLDivElement>(null);
  const assistAbortRef = useRef<AbortController | null>(null);
  const preStreamAbortRef = useRef<AbortController | null>(null);
  const chatSessionRef = useRef(0);
  const userTouchedModeRef = useRef(Boolean(initialUrlMode || initialUrlTopicId));
  const defaultModeAppliedRef = useRef(false);

  const selectMode = useCallback((next: ChatMode) => {
    userTouchedModeRef.current = true;
    setMode(next);
  }, []);

  // 监听网络在线/离线状态（第十节：网络中断真实提示）與当前工作区用户名（供 401 原地恢复）
  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    api
      .checkSession()
      .then((res) => {
        if (res.username) setSessionUsername(res.username);
      })
      .catch(() => {});
    api
      .listTools()
      .then((res) => {
        // P0-03：两道部署闸门同时开启时外部 MCP 才具备部署级执行资格
        setServerMcpExecutionEnabled(
          Boolean(res.mcpExecutionEnabled && res.mcpWriteExecutionEnabled)
        );
      })
      .catch(() => setServerMcpExecutionEnabled(false));
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // CONVERSATION-001：订阅模块级持久化会话 Store 并从服务端 SQLite 恢复当前 Vault 活跃会话
  // 组件卸载时仅退订 UI 通知，绝不中止在途模型生成任务，也不再把 sessionStorage 当作聊天记录存储。
  // ARCH-001E：订阅与 hydrate 已迁入 `useConversationTurns`（含相同参数与相同时机）。

  // 会话列表搜索（防抖调用后端 GET /api/conversations?q=...，同时检索标题与消息正文）
  useEffect(() => {
    if (!convSnap.hydrated && !convSearchInput) return;
    const timer = window.setTimeout(() => {
      if (convSearchInput !== convSnap.searchQuery) {
        void refreshConversationList(vaultId, { q: convSearchInput });
      }
    }, 220);
    return () => window.clearTimeout(timer);
  }, [convSearchInput, convSnap.hydrated, convSnap.searchQuery, vaultId]);

  // 编辑草稿保护：防抖暂存首页主输入框，并挂载未发送离开窗口提醒
  useUnsavedWarning(input.trim().length > 0 && !submitting);
  useEffect(() => {
    const trimmed = input.trim();
    if (!trimmed) {
      clearDraft(vaultId, 'home-composer');
      setRestoredDraftNotice(false);
      return;
    }
    const timer = window.setTimeout(() => {
      writeDraft(vaultId, 'home-composer', input);
    }, 320);
    return () => window.clearTimeout(timer);
  }, [input, vaultId]);

  // 响应 ?focus=1（来自首次工作空间引导或 Ctrl/⌘+N 快速记念头）自动聚焦输入框
  useEffect(() => {
    if (searchParams.get('focus') === '1') {
      window.setTimeout(() => textareaRef.current?.focus(), 40);
    }
  }, [searchParams]);

  // 同步 URL ?mode=...、?topicId=...、?resourceId=... 与 ?q=... 参数变化
  useEffect(() => {
    const paramTopic = (searchParams.get('topicId') || '').trim() || null;
    const paramMode = searchParams.get('mode') as ChatMode | null;
    const paramResourceRaw = (searchParams.get('resourceId') || '').trim();
    const paramQ = (searchParams.get('q') || '').trim();
    setActiveTopicId((prev) => (prev === paramTopic ? prev : paramTopic));
    if (paramTopic) setTopicPickerVisible(true);
    if (paramQ) {
      setInput((prev) => (prev ? prev : paramQ));
    }
    if (
      paramMode &&
      (
        ['companion', 'assist', 'discuss', 'explore', 'plan', 'practice', 'capture', 'ask'] as ChatMode[]
      ).includes(paramMode)
    ) {
      userTouchedModeRef.current = true;
      setMode(paramMode);
    } else if (paramTopic || paramResourceRaw) {
      setMode((prev) => (prev === 'capture' ? 'companion' : prev));
    }

    if (paramResourceRaw) {
      const ids = paramResourceRaw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 5);
      let alive = true;
      Promise.all(ids.map((id) => api.getResource(id).then((r) => r.resource).catch(() => null))).then(
        (loaded) => {
          if (!alive) return;
          const valid = loaded.filter(
            (r): r is ExternalResource => r !== null && r.extractionStatus === 'completed'
          );
          if (valid.length > 0) {
            setSelectedResources((prev) => {
              const map = new Map(prev.map((x) => [x.id, x]));
              for (const item of valid) map.set(item.id, item);
              return [...map.values()].slice(0, 5);
            });
          }
        }
      );
      return () => {
        alive = false;
      };
    }
  }, [searchParams]);

  async function linkSelectedResourcesToTopic(targetTopicId: string) {
    if (!targetTopicId || selectedResources.length === 0 || linkingSelectedResources) return;
    setLinkingSelectedResources(true);
    setHomeResourceNotice(null);
    const topicObj = allTopics.find((t) => t.id === targetTopicId);
    let linkedCount = 0;
    try {
      for (const res of selectedResources) {
        try {
          await api.createKnowledgeRelation({
            sourceRef: `resource:${res.id}`,
            targetRef: `topic:${targetTopicId}`,
            type: 'related',
            basis: `从首页对话将资料《${res.title.slice(0, 60)}》关联到主题《${topicObj?.name ?? ''}》`,
          });
          linkedCount += 1;
        } catch (e) {
          if (e instanceof ApiError && e.body?.error === 'knowledge_relation_exists') {
            linkedCount += 1;
          }
        }
      }
      setHomeResourceNotice({
        text: `已将 ${linkedCount} 份资料关联到主题《${topicObj?.name ?? '当前主题'}》。`,
        to: `/topics/${encodeURIComponent(targetTopicId)}`,
      });
    } finally {
      setLinkingSelectedResources(false);
    }
  }

  const changeActiveTopic = useCallback(
    (nextTopicId: string | null) => {
      setActiveTopicId(nextTopicId);
      const next = new URLSearchParams(searchParams);
      if (nextTopicId) {
        next.set('topicId', nextTopicId);
        setTopicPickerVisible(true);
        if (mode === 'capture') {
          userTouchedModeRef.current = true;
          setMode('companion');
        }
      } else {
        next.delete('topicId');
      }
      setSearchParams(next, { replace: true });
    },
    [mode, searchParams, setSearchParams]
  );

  // 通过服务端 ContextEngine 恢复真实主题工作上下文（不调用大模型、不拼接虚假提示词）
  useEffect(() => {
    if (!activeTopicId) {
      setActiveTopicState(null);
      return;
    }
    let alive = true;
    api
      .previewAiContext({
        query: '当前进展',
        mode: 'discuss',
        topicId: activeTopicId,
        useMemory: effectiveUseMemory,
      })
      .then((res) => {
        if (alive) setActiveTopicState(res.topicState ?? null);
      })
      .catch(() => {
        if (alive) setActiveTopicState(null);
      });
    return () => {
      alive = false;
    };
  }, [activeTopicId, effectiveUseMemory]);

  // 在统一对话或上下文对话模式下静默读取是否存在服务端待确认候选记忆（仅轻量内联提示，绝不弹窗、无红点）
  useEffect(() => {
    if (mode !== 'companion' && mode !== 'discuss' && mode !== 'plan') return;
    let alive = true;
    api
      .listMemories({ status: 'candidate', limit: 5 })
      .then((res) => {
        if (!alive) return;
        const found = (res.items ?? []).find(
          (m) =>
            !dismissedPendingCandIds.has(m.id) &&
            (!activeTopicId || m.topicId === activeTopicId || m.scope === 'global')
        );
        setPendingCandidateBanner(found ?? null);
      })
      .catch(() => {
        if (alive) setPendingCandidateBanner(null);
      });
    return () => {
      alive = false;
    };
  }, [mode, activeTopicId, dismissedPendingCandIds]);

  useEffect(() => {
    return () => {
      assistAbortRef.current?.abort();
    };
  }, []);

  // 桌面离线门禁异步确立后，若用户未手动切过模式且无显式深链参数，立即切到「直记念头」以免被异步竞态锁死在 AI 对话模式
  useEffect(() => {
    if (offlineLocked && !userTouchedModeRef.current && !initialUrlMode && !initialUrlTopicId) {
      defaultModeAppliedRef.current = true;
      setMode('capture');
    }
  }, [offlineLocked, initialUrlMode, initialUrlTopicId]);

  const refreshRecentCaptures = useCallback(async () => {
    const seq = ++capturesSeqRef.current;
    const capRes = await api.listCaptures(false).catch(() => null);
    if (capRes && seq === capturesSeqRef.current) setCaptures(capRes.captures ?? []);
  }, []);

  const loadSidebar = useCallback(async () => {
    const capSeq = ++capturesSeqRef.current;
    const [capRes, attRes, askRes, topicRes, expRes, aiRes, planRes, draftRes, exploreRes, todayRes] =
      await Promise.all([
        api.listCaptures(false).catch(() => null),
        api.listRecentAttempts(6).catch(() => null),
        api.listAskQueries(12).catch(() => null),
        api.listTopics({ limit: 40, archived: 'exclude' }).catch(() => null),
        api.listExperiences({ archived: 'exclude', limit: 1 }).catch(() => null),
        api.getAiSettings().catch(() => null),
        api.listPlans({ status: 'active', limit: 12 }).catch(() => ({ items: [] as WorkspacePlan[] })),
        api.listPlanDrafts({ limit: 10 }).catch(() => ({ items: [] as PlanDraft[] })),
        api.listExplores({ limit: 5 }).catch(() => ({ items: [] as ExplorePublic[] })),
        api.getTodayOverview(timezone).catch(() => null),
      ]);

    if (todayRes) setTodayOverview(todayRes);
    if (capRes && capSeq === capturesSeqRef.current) setCaptures(capRes.captures ?? []);
    if (attRes) setAttempts(attRes.attempts ?? []);
    if (askRes) setAsks(askRes.queries ?? []);
    if (topicRes) {
      setAllTopics(topicRes.topics ?? []);
      setTopicsTotal(topicRes.total ?? (topicRes.topics ?? []).length);
    }
    if (expRes) setExperiencesTotal(expRes.total ?? expRes.experiences.length);
    setRecentPlans(planRes.items ?? []);
    setPendingPlanDrafts(
      (draftRes.items ?? []).filter((d) => d.status === 'pending' || d.status === 'deferred')
    );
    setRecentExplores(exploreRes.items ?? []);
    if (aiRes) {
      setAiSettings(aiRes);
      if (aiRes.config?.modelId) {
        setRecentModels(rememberRecentModelId(aiRes.config.modelId));
      }
    }
    // 未配置、停用 AI、设置暂不可读或处于离线门禁时，首次默认落到「直记念头」，让无 AI 流程独立可用
    if (!defaultModeAppliedRef.current && !userTouchedModeRef.current) {
      if (offlineLocked || !aiRes || !aiRes.configured || !aiRes.config?.enabled) {
        defaultModeAppliedRef.current = true;
        setMode('capture');
      } else {
        defaultModeAppliedRef.current = true;
      }
    }
  }, [offlineLocked, timezone]);

  useEffect(() => {
    void loadSidebar();
  }, [loadSidebar]);

  // 点击浮层外或按 Esc 关闭各弹出浮层
  useEffect(() => {
    if (!modelPopOpen && !plusMenuOpen && !modeMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (modelPickerRef.current && !modelPickerRef.current.contains(target)) {
        setModelPopOpen(false);
      }
      if (plusMenuRef.current && !plusMenuRef.current.contains(target)) {
        setPlusMenuOpen(false);
      }
      if (modeMenuRef.current && !modeMenuRef.current.contains(target)) {
        setModeMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setModelPopOpen(false);
        setPlusMenuOpen(false);
        setModeMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [modelPopOpen, plusMenuOpen, modeMenuOpen]);

  async function refreshAvailableModels() {
    setModelsLoading(true);
    setModelError(null);
    try {
      const res = await api.getAiModels();
      setModelsData(res);
    } catch (e) {
      setModelError(errText(e, '无法拉取可用模型列表。'));
    } finally {
      setModelsLoading(false);
    }
  }

  function toggleModelPopover() {
    const next = !modelPopOpen;
    setModelPopOpen(next);
    setPlusMenuOpen(false);
    setModeMenuOpen(false);
    setModelError(null);
    if (next && !modelsData && !modelsLoading) {
      void refreshAvailableModels();
    }
  }

  async function switchModelId(targetModelId: string, overrideEnabled?: boolean) {
    const cfg = aiSettings?.config;
    const nextId = targetModelId.trim();
    if (!cfg || !nextId || switchingModel) return;
    setSwitchingModel(true);
    setModelError(null);
    try {
      const res = await api.saveAiSettings({
        name: cfg.name,
        baseUrl: cfg.baseUrl,
        modelId: nextId,
        enabled: overrideEnabled ?? cfg.enabled,
        allowLocal: cfg.allowLocal,
      });
      setAiSettings(res);
      setRecentModels(rememberRecentModelId(nextId));
      setCustomModelId('');
      setModelPopOpen(false);
    } catch (e) {
      setModelError(errText(e, '切换大模型失败，请重试。'));
    } finally {
      setSwitchingModel(false);
    }
  }

  // 输入框自适应高度
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(Math.max(el.scrollHeight, 36), 180) + 'px';
  }, [input, turns.length]);

  // 点击外部收起隐私与上下文透明浮层
  useEffect(() => {
    if (!privacyPopOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (privacyPopRef.current && !privacyPopRef.current.contains(e.target as Node)) {
        setPrivacyPopOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPrivacyPopOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [privacyPopOpen]);

  const handleThreadScroll = useCallback(() => {
    const el = threadContainerRef.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (dist <= 120) {
      stickToBottomRef.current = true;
      if (showScrollBottomBtn) setShowScrollBottomBtn(false);
    } else if (dist > 240) {
      stickToBottomRef.current = false;
      if (!showScrollBottomBtn) setShowScrollBottomBtn(true);
    }
  }, [showScrollBottomBtn]);

  const scrollToThreadBottom = useCallback((smooth = true) => {
    stickToBottomRef.current = true;
    setShowScrollBottomBtn(false);
    const el = threadContainerRef.current;
    if (el && el.scrollHeight > el.clientHeight) {
      el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
      return;
    }
    threadEndRef.current?.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'end' });
  }, []);

  // 智能贴底滚动：新发消息自动滚到底部；流式生成期间仅在用户处于底部时无抖动跟随，上滑阅读立即解绑
  const lastTurnForScroll = turns[turns.length - 1];
  const streamingContentLen =
    lastTurnForScroll?.kind === 'companion'
      ? (lastTurnForScroll.answer?.length ?? 0)
      : lastTurnForScroll?.kind === 'assist'
        ? (lastTurnForScroll.reply?.length ?? 0)
        : 0;

  useEffect(() => {
    if (turns.length === 0) {
      prevTurnCountRef.current = 0;
      setShowScrollBottomBtn(false);
      return;
    }
    const countIncreased = turns.length > prevTurnCountRef.current;
    prevTurnCountRef.current = turns.length;
    if (countIncreased) {
      stickToBottomRef.current = true;
      setShowScrollBottomBtn(false);
      const el = threadContainerRef.current;
      if (el && el.scrollHeight > el.clientHeight) {
        el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      } else {
        threadEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      }
      return;
    }
    if (stickToBottomRef.current && streamingContentLen > 0) {
      const el = threadContainerRef.current;
      if (el && el.scrollHeight > el.clientHeight) {
        el.scrollTop = el.scrollHeight;
      }
    }
  }, [turns.length, streamingContentLen]);

  // 轮询所有处于 pending 状态的「问我的记录」回合
  const pendingAskIds = turns
    .filter((t): t is AskTurn => t.kind === 'ask' && t.query?.status === 'pending')
    .map((t) => `${t.id}:${t.query!.id}`)
    .join(',');

  useEffect(() => {
    if (!pendingAskIds) return;
    const pairs = pendingAskIds.split(',').map((s) => {
      const [turnId, queryId] = s.split(':');
      return { turnId, queryId };
    });
    const timer = window.setInterval(async () => {
      for (const { turnId, queryId } of pairs) {
        try {
          const res = await api.getAskQuery(queryId);
          setTurns((prev) =>
            prev.map((t) => (t.id === turnId && t.kind === 'ask' ? { ...t, query: res.query } : t))
          );
          if (res.query.status !== 'pending') {
            void loadSidebar();
          }
        } catch {
          /* 轮询单次失败继续下一轮 */
        }
      }
    }, 1500);
    return () => window.clearInterval(timer);
  }, [pendingAskIds, loadSidebar]);

  function stopAssistGeneration() {
    // 先递增会话令牌并中止前置路由/建会话请求，防止停止后仍继续发往外部大模型
    chatSessionRef.current += 1;
    preStreamAbortRef.current?.abort();
    preStreamAbortRef.current = null;
    // 持久化会话生成必须显式通知服务端 /cancel，同时立即中止前端 SSE 复位按钮
    if (convSnap.generating) {
      void cancelPersistedTurn(vaultId, convSnap.activeConversationId);
    }
    assistAbortRef.current?.abort();
    assistAbortRef.current = null;
    setSubmitting(false);
    setTurns((prev) =>
      prev.map((t) => {
        if (t.kind === 'companion' && t.draftLoading) {
          // 仅中止草案生成，不误将已完成的主回答标成 cancelled
          return {
            ...t,
            draftLoading: false,
          };
        }
        if (t.kind === 'companion' && t.loading && !t.userMessageId && !t.assistantMessageId) {
          return {
            ...t,
            loading: false,
            cancelled: true,
          };
        }
        if (t.kind === 'assist' && t.loading) {
          return {
            ...t,
            loading: false,
            cancelled: true,
            error: t.reply ? null : '已取消本次生成，你的输入仍保留，可直接重试或放回输入框修改。',
          };
        }
        return t;
      })
    );
  }

  function restoreToInput(text: string, targetMode?: ChatMode) {
    if (targetMode) selectMode(targetMode);
    setInput(text);
    window.setTimeout(() => textareaRef.current?.focus(), 30);
  }

  function startNewChat() {
    chatSessionRef.current += 1;
    // 只中止旧的前置路由与非持久化临时请求，绝不破坏/取消已有持久化会话的后台生成
    preStreamAbortRef.current?.abort();
    preStreamAbortRef.current = null;
    assistAbortRef.current?.abort();
    assistAbortRef.current = null;
    setSubmitting(false);
    clearExtraTurns();
    setExplicitIntent(null);
    setActiveAskId(null);
    setInput('');
    clearDraft(vaultId, 'home-composer');
    setRestoredDraftNotice(false);
    void startNewBlankConversation(vaultId);
    void refreshRecentCaptures();
    window.setTimeout(() => textareaRef.current?.focus(), 40);
  }

  async function openHistoryAsk(item: AskListItem) {
    setLoadingHistory(true);
    setActiveAskId(item.id);
    try {
      const res = await api.getAskQuery(item.id);
      const q = res.query;
      const turn: AskTurn = {
        id: 'hist-' + q.id,
        kind: 'ask',
        userText: q.question,
        createdAt: q.createdAt,
        searching: false,
        search: null,
        selectedKeys: [],
        previewLoading: false,
        preview: null,
        creating: false,
        query: q,
        error: null,
        notice: null,
      };
      setMode('ask');
      setTurns([turn]);
    } catch {
      /* ignore */
    } finally {
      setLoadingHistory(false);
    }
  }

  function collectAssistHistory(untilTurnId?: string): AssistHistoryEntry[] {
    const slice = untilTurnId
      ? turns.slice(
          0,
          Math.max(
            0,
            turns.findIndex((t) => t.id === untilTurnId)
          )
        )
      : turns;
    const history: AssistHistoryEntry[] = [];
    for (const t of slice.slice(-4)) {
      if (t.kind === 'assist') {
        const userEntry: AssistHistoryEntry = { role: 'user', text: t.userText };
        if (t.userProvenance) userEntry.provenance = t.userProvenance;
        history.push(userEntry);
        if (t.reply) {
          const replyEntry: AssistHistoryEntry = { role: 'assistant', text: t.reply };
          if (t.replyProvenance) replyEntry.provenance = t.replyProvenance;
          history.push(replyEntry);
        }
      }
    }
    return history;
  }

  async function runAssistCall(
    turnId: string,
    promptText: string,
    history: AssistHistoryEntry[]
  ) {
    const sessionToken = chatSessionRef.current;
    assistAbortRef.current?.abort();
    const controller = new AbortController();
    assistAbortRef.current = controller;
    const allowLongTermMemory = effectiveUseMemory;

    try {
      const res = await api.assistCaptureStream(
        { message: promptText, history, useMemory: allowLongTermMemory },
        {
          onStart: ({ modelId }) => {
            if (sessionToken !== chatSessionRef.current) return;
            setTurns((prev) =>
              prev.map((t) =>
                t.id === turnId && t.kind === 'assist' ? { ...t, modelId: modelId || t.modelId } : t
              )
            );
          },
          onDelta: (_delta, accumulated) => {
            if (sessionToken !== chatSessionRef.current) return;
            setTurns((prev) =>
              prev.map((t) =>
                t.id === turnId && t.kind === 'assist' ? { ...t, reply: accumulated } : t
              )
            );
          },
        },
        controller.signal
      );

      if (sessionToken !== chatSessionRef.current) return;
      const rawWithheld = res.outbound?.history?.withheld;
      const withheldHistoryCount = Array.isArray(rawWithheld)
        ? rawWithheld.length
        : typeof rawWithheld === 'number'
          ? rawWithheld
          : Math.max(0, (res.outbound?.history?.received ?? 0) - (res.outbound?.history?.forwarded ?? 0));
      setTurns((prev) =>
        prev.map((t) => {
          if (t.id !== turnId || t.kind !== 'assist') return t;
          const nextHasDraft = Boolean(res.draft && res.draft.captureText);
          // 保留用户此前已手动编辑过的草案正文与步骤，避免重试时覆写丢失编辑
          const preserveUserEdit = t.draftDirty && Boolean(t.draftText.trim());
          return {
            ...t,
            loading: false,
            cancelled: false,
            interrupted: false,
            error: null,
            errorCode: null,
            reply: res.reply,
            modelId: res.modelId,
            durationMs: res.durationMs,
            tokens: res.usage?.totalTokens ?? null,
            userProvenance: res.provenance?.userMessage ?? null,
            replyProvenance: res.provenance?.reply ?? null,
            historyWithheld: withheldHistoryCount,
            hasDraft: preserveUserEdit ? true : nextHasDraft,
            draftExpanded: preserveUserEdit
              ? true
              : Boolean(res.draft && res.draft.captureText && res.draft.autoOpen !== false),
            draftText: preserveUserEdit ? t.draftText : (res.draft?.captureText ?? ''),
            draftAttempts: preserveUserEdit
              ? t.draftAttempts
              : (res.draft?.attempts ?? []).map((a) => ({
                  step: a.step,
                  state: 'todo' as const,
                  resultText: null,
                  outcome: null,
                  checked: true,
                  opId: makeOpId('assist-att'),
                })),
          };
        })
      );
    } catch (e) {
      if (sessionToken !== chatSessionRef.current) return;
      const aborted = controller.signal.aborted || (e as { name?: string })?.name === 'AbortError';
      if (aborted) {
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId && t.kind === 'assist' && t.loading
              ? {
                  ...t,
                  loading: false,
                  cancelled: true,
                  error: t.reply ? null : '已取消本次生成，你的输入仍保留，可直接重试或放回输入框修改。',
                }
              : t
          )
        );
        return;
      }
      const anyErr = e as {
        body?: {
          error?: string;
          disclosure?: { upstreamDelivery?: 'not_attempted' | 'received' | 'unknown'; stage?: string };
        };
      };
      const code = anyErr?.body?.error ?? null;
      const upstreamDelivery = anyErr?.body?.disclosure?.upstreamDelivery;
      const codeMeansInterrupted =
        code === 'incomplete_stream' ||
        code === 'empty_stream' ||
        code === 'interrupted';
      const baseMsg = errText(e, '模型调用失败，请检查模型设置后重试。');
      const deliverySuffix =
        upstreamDelivery === 'not_attempted'
          ? '（服务端确认本轮尚未发往外部模型）'
          : upstreamDelivery === 'received'
            ? '（请求已发往外部模型，但上游返回无效或不完整）'
            : upstreamDelivery === 'unknown'
              ? '（传输未确认，发送结果不确定）'
              : '';
      const msg = deliverySuffix && !baseMsg.includes(deliverySuffix) ? `${baseMsg}${deliverySuffix}` : baseMsg;
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'assist'
            ? {
                ...t,
                loading: false,
                interrupted: codeMeansInterrupted || Boolean(t.reply && t.reply.trim()),
                error: msg,
                errorCode: code,
              }
            : t
        )
      );
    } finally {
      if (assistAbortRef.current === controller) {
        assistAbortRef.current = null;
      }
      if (sessionToken === chatSessionRef.current) {
        setSubmitting(false);
      }
    }
  }

  async function cancelExploreTurn(turnId: string) {
    assistAbortRef.current?.abort();
    const currentTurn = turns.find((t): t is ExploreTurn => t.id === turnId && t.kind === 'explore');
    let targetServerId = currentTurn?.serverExploreId ?? null;
    if (!targetServerId && currentTurn) {
      try {
        const recent = await api.listExplores({ limit: 4 });
        const match = (recent.items ?? []).find(
          (item) =>
            (item.status === 'running' || item.status === 'pending') &&
            item.question === currentTurn.userText
        );
        if (match) targetServerId = match.id;
      } catch {
        /* ignore */
      }
    }
    let cancelledExplore: ExplorePublic | null = null;
    if (targetServerId) {
      cancelledExplore = await api
        .cancelExplore(targetServerId)
        .then((r) => r.explore)
        .catch(() => null);
    }
    setTurns((prev) =>
      prev.map((t) => {
        if (t.id !== turnId || t.kind !== 'explore') return t;
        return {
          ...t,
          loading: false,
          explore:
            cancelledExplore ??
            t.explore ?? {
              id: targetServerId || turnId,
              question: t.userText,
              mode: 'general',
              status: 'cancelled',
              usePersonalContext: effectiveUseMemory,
              topicId: t.topicId,
              providers: [],
              sources: [],
              report: null,
              notes: [],
              errorCode: null,
              errorDetail: null,
              budget: {},
              usage: null,
              durationMs: null,
              revision: 1,
              createdAt: t.createdAt,
              updatedAt: Date.now(),
            },
          error: null,
          errorCode: null,
        };
      })
    );
    setSubmitting(false);
  }

  async function runExploreCall(
    turnId: string,
    questionText: string,
    modeChoice: ExploreMode,
    usePersonal: boolean,
    topicIdForTurn: string | null
  ) {
    const sessionToken = chatSessionRef.current;
    assistAbortRef.current?.abort();
    const controller = new AbortController();
    assistAbortRef.current = controller;

    // 若开启了个人上下文，按需探知本次涉及的个人信息类别标签（零模型开销）
    if (usePersonal) {
      api
        .previewAiContext(
          {
            query: questionText,
            mode: 'explore',
            topicId: topicIdForTurn ?? undefined,
            useMemory: true,
          },
          controller.signal
        )
        .then((ctx) => {
          if (sessionToken !== chatSessionRef.current) return;
          const cats = new Set<string>();
          for (const s of ctx.sources ?? []) {
            if (s.ref.startsWith('memory:')) cats.add('个人记忆');
            else if (s.ref.startsWith('resource:')) cats.add('已收藏个人资料');
            else cats.add('相关个人记录');
          }
          if (ctx.topicState) cats.add('当前主题状态');
          if (cats.size > 0) {
            setTurns((prev) =>
              prev.map((t) =>
                t.id === turnId && t.kind === 'explore'
                  ? { ...t, personalCategories: [...cats] }
                  : t
              )
            );
          }
        })
        .catch(() => {});
    }

    const fetchTimer = window.setTimeout(() => {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'explore' && t.loading
            ? { ...t, loadingStage: 'fetching' }
            : t
        )
      );
      // 同步探测服务端已入库的运行中 exploreId，以支持精准服务端取消
      api
        .listExplores({ limit: 3 }, controller.signal)
        .then((res) => {
          const runningItem = (res.items ?? []).find(
            (x) => (x.status === 'running' || x.status === 'pending') && x.question === questionText
          );
          if (runningItem) {
            setTurns((prev) =>
              prev.map((t) =>
                t.id === turnId && t.kind === 'explore'
                  ? { ...t, serverExploreId: runningItem.id }
                  : t
              )
            );
          }
        })
        .catch(() => {});
    }, 320);

    const analyzeTimer = window.setTimeout(() => {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'explore' && t.loading
            ? { ...t, loadingStage: 'analyzing' }
            : t
        )
      );
    }, 1050);

    try {
      const res = await api.createExplore(
        {
          question: questionText,
          mode: modeChoice,
          usePersonalContext: usePersonal,
          topicId: topicIdForTurn,
          operationId: makeOpId('explore'),
        },
        controller.signal
      );
      if (sessionToken !== chatSessionRef.current) return;
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'explore'
            ? {
                ...t,
                loading: false,
                serverExploreId: res.explore.id,
                explore: res.explore,
                // 个人上下文授权严格以服务端权威裁决为准
                personalCategories: res.explore.usePersonalContext ? t.personalCategories : [],
                error: null,
                errorCode: null,
              }
            : t
        )
      );
      void loadSidebar();
    } catch (e) {
      if (sessionToken !== chatSessionRef.current) return;
      const aborted = controller.signal.aborted || (e as { name?: string })?.name === 'AbortError';
      if (aborted) return;
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const detail = e instanceof ApiError ? String(e.body?.message ?? '') : null;
      const msg =
        e instanceof ApiError
          ? exploreErrorText(code, undefined, detail)
          : errText(e, '外部探索请求失败，请检查网络连接后重试。');
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'explore'
            ? { ...t, loading: false, error: msg, errorCode: code || null }
            : t
        )
      );
    } finally {
      window.clearTimeout(fetchTimer);
      window.clearTimeout(analyzeTimer);
      if (sessionToken === chatSessionRef.current) {
        if (assistAbortRef.current === controller) assistAbortRef.current = null;
        setSubmitting(false);
      }
    }
  }

  function makeInitialCompanionTurn(
    turnId: string,
    userText: string,
    explicitForTurn: CompanionIntent | null,
    topicIdForTurn: string | null,
    topicTitleForTurn: string | null
  ): CompanionTurn {
    return {
      id: turnId,
      kind: 'companion',
      userText,
      createdAt: Date.now(),
      loading: true,
      stage: 'routing',
      cancelled: false,
      resolvedIntent: explicitForTurn,
      explicitIntent: explicitForTurn,
      status: null,
      answer: null,
      ambiguityQuestion: null,
      ambiguityCandidates: [],
      ambiguityResolvedTitle: null,
      citations: [],
      citationState: null,
      sentSources: undefined,
      outboundRounds: [],
      agentMemoryRevoked: false,
      agentTermination: null,
      agentWithheld: [],
      resolveHistoryEnabled: allowHistoryRetrieval,
      candidateSources: [],
      droppedCandidates: [],
      withheldNotes: [],
      selectedResourceCount: selectedResources.length,
      contextScene: null,
      memoryRequested: effectiveUseMemory,
      contextFailed: false,
      memoryUsed: effectiveUseMemory,
      topicId: topicIdForTurn,
      topicTitle: topicTitleForTurn,
      toolSteps: [],
      degraded: 'none',
      modelId: aiSettings?.config?.modelId ?? null,
      elapsedMs: null,
      draftLoading: false,
      planDraft: null,
      planDraftOpId: newOperationId(),
      planBusy: false,
      planBusyAction: null,
      confirmedPlan: null,
      scheduledCount: 0,
      planDecisionNote: null,
      planConflictReload: false,
      scheduleSlots: [],
      knowledgeSuggestion: null,
      extractingCandidate: false,
      candidateMemory: null,
      candidateConflicts: [],
      candidateDismissed: false,
      candidateNote: null,
      memoryInlineOpen: false,
      savedPractice: null,
      practiceSaving: false,
      aiExpDraftLoading: false,
      aiExpDraft: null,
      aiExpDraftIgnored: false,
      fallbackCapture: null,
      fallbackSaving: false,
      copied: false,
      error: null,
      errorCode: null,
    };
  }

  async function runCompanionCall(
    turnId: string,
    promptText: string,
    explicitForTurn: CompanionIntent | null,
    topicIdForTurn: string | null,
    topicTitleHint: string | null,
    skipAmbiguity = false
  ) {
    const sessionToken = chatSessionRef.current;
    const originConvId = getVaultConversationSnapshot(vaultId).activeConversationId;
    const originSelectionSeq = getVaultSelectionSeq(vaultId);
    // CONVERSATION-001：持久化会话生成脱离页面组件卸载，仅在用户主动点击「停止」或前置期切换会话时由 preStreamAbortRef 中止前置步骤
    const preStreamController = new AbortController();
    preStreamAbortRef.current?.abort();
    preStreamAbortRef.current = preStreamController;
    const allowLongTermMemory = effectiveUseMemory;
    const explicitResourceRefs = [
      ...new Set([
        ...selectedResources.map((r) => `resource:${r.id}`),
        ...mentionedRefs.map((m) => m.ref),
      ]),
    ];
    if (mentionedRefs.length > 0) {
      setMentionedRefs([]);
    }
    const existingTurn = getVaultConversationSnapshot(vaultId).turns.find((t) => t.id === turnId);
    const turnOperationId = existingTurn?.operationId ?? newOperationId();

    try {
      // 1) 调用服务端真实确定性意图路由（不调用模型，毫秒级获取真实能力阶段与歧义判断）
      let detectedIntent: string = explicitForTurn ?? 'chat';
      if (!skipAmbiguity) {
        const routeRes = await api.aiRouteIntent(
          {
            input: promptText,
            intent: explicitForTurn ?? undefined,
            page: 'home',
            topicId: topicIdForTurn ?? undefined,
          },
          preStreamController.signal
        );
        if (preStreamController.signal.aborted || sessionToken !== chatSessionRef.current) return;
        detectedIntent = String(routeRes.intent || routeRes.mode || 'chat');

        // 歧义需先向用户确认，不擅自选择，也不调用模型
        if (routeRes.needsConfirmation && routeRes.question) {
          replaceVaultTurns(vaultId, (prev) =>
            prev.map((t) =>
              t.id === turnId
                ? {
                    ...t,
                    loading: false,
                    stage: 'waiting_confirm',
                    resolvedIntent: detectedIntent,
                    status: 'needs_confirmation',
                    ambiguityQuestion: routeRes.question ?? null,
                    ambiguityCandidates: routeRes.candidates ?? [],
                    error: null,
                    errorCode: null,
                  }
                : t
            )
          );
          return;
        }
      }

      // 2) 若后端识别为外部探索研究（research），无缝转换为真实外部探索引擎执行（POST /api/research/explore）
      if (detectedIntent === 'research') {
        const usePersonal = allowLongTermMemory;
        const chosenExploreMode: ExploreMode =
          exploreFocusMode === 'auto'
            ? inferExploreModeFromText(promptText, usePersonal)
            : exploreFocusMode;
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId
              ? ({
                  id: turnId,
                  kind: 'explore',
                  userText: promptText,
                  createdAt: t.createdAt,
                  loading: true,
                  loadingStage: 'searching',
                  serverExploreId: null,
                  explore: null,
                  personalCategories: [],
                  topicId: topicIdForTurn,
                  error: null,
                  errorCode: null,
                } as ExploreTurn)
              : t
          )
        );
        await runExploreCall(turnId, promptText, chosenExploreMode, usePersonal, topicIdForTurn);
        return;
      }

      // 3) 根据服务端真实意图设置能力调用透明状态（第七节）
      const nextStage: RealStageKind = topicIdForTurn
        ? 'reading_topic'
        : detectedIntent === 'recall' ||
            detectedIntent === 'practice' ||
            detectedIntent === 'reflect' ||
            detectedIntent === 'knowledge'
          ? 'querying_records'
          : detectedIntent === 'schedule'
            ? 'analyzing_schedule'
            : 'generating_reply';

      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turnId ? { ...t, resolvedIntent: detectedIntent, stage: nextStage } : t
        )
      );

      // 4) 非日常闲聊时，从服务端 ContextEngine 获取真实检索候选与预算淘汰记录（绝不将其伪装成实际发送，实际发送严格以服务端 disclosure.sent 为准）
      let candidateSources: WorkspaceAiReference[] = [];
      let droppedCandidates: DroppedCandidateItem[] = [];
      let withheldNotes: OutboundWithheld[] = [];
      let previewScene: string | null = null;
      let contextFailed = false;
      let resolvedTopicTitle = topicTitleHint;
      // 只把用户主动选中的资料作为显式 refs 发送，绝不把自动检索候选混入显式列表
      const explicitRefsForSend: string[] | undefined =
        explicitResourceRefs.length > 0 ? explicitResourceRefs.slice(0, 8) : undefined;

      if (detectedIntent !== 'chat' || topicIdForTurn || explicitResourceRefs.length > 0) {
        try {
          const ctxBundle = await api.previewAiContext({
            query: promptText,
            scene: sceneForIntent(detectedIntent, Boolean(topicIdForTurn)),
            topicId: topicIdForTurn ?? undefined,
            refs: explicitRefsForSend,
            useMemory: allowLongTermMemory,
          }, preStreamController.signal);
          candidateSources = ctxBundle.sources ?? [];
          droppedCandidates = (ctxBundle.dropped ?? []).map((d) => ({
            ref: d.ref,
            section: d.section,
            reason: d.reason,
          }));
          previewScene = ctxBundle.scene ?? null;
          if (!allowLongTermMemory) {
            const memNotes = (ctxBundle.notes ?? []).filter(
              (n) => n.includes('长期记忆') || n.includes('记忆') || n.includes('扣留')
            );
            withheldNotes = memNotes.map((reason, idx) => ({
              ref: idx === 0 ? 'memory.search' : `memory.note.${idx}`,
              section: 'memory',
              reason,
            }));
          }
          if (ctxBundle.topicState) {
            setActiveTopicState(ctxBundle.topicState);
            resolvedTopicTitle = ctxBundle.topicState.title || resolvedTopicTitle;
          }
        } catch (ctxErr) {
          if (preStreamController.signal.aborted || sessionToken !== chatSessionRef.current) return;
          if (ctxErr instanceof ApiError && ctxErr.status === 401) {
            throw ctxErr;
          }
          contextFailed = true;
        }
      } else if (!allowLongTermMemory) {
        withheldNotes = [
          {
            ref: 'memory.search',
            section: 'memory',
            reason: '本次请求已关闭个人记忆（useMemory=false），服务端不读取也不发送任何个人记忆。',
          },
        ];
      }

      if (preStreamController.signal.aborted || sessionToken !== chatSessionRef.current) return;

      // 5) 调用持久化流式会话接口 POST /api/conversations/:id/messages/stream（脱离组件生命周期，SQLite 落库）
      // §07：严格遵守意图边界——只有用户显式选择讨论/规划/续聊（explicitForTurn 非空）时才传递对应意图；
      // 绝不因为携带了 topicId 就将普通 chat 静默升级为完整主题讨论（discuss）。
      const intentForChat: CompanionIntent | undefined =
        explicitForTurn ?? (skipAmbiguity ? 'chat' : undefined);

      const persisted = await sendPersistedTurn(vaultId, {
        turnId,
        input: {
          input: promptText,
          intent: intentForChat,
          page: 'home',
          topicId: topicIdForTurn ?? undefined,
          refs: explicitRefsForSend,
          useMemory: allowLongTermMemory,
          useMcp: serverMcpExecutionEnabled && mcpToolsEnabled,
          useWeb: useWebForTurn && webAccessAllowed && !offlineLocked,
          resolveHistory: allowHistoryRetrieval,
          operationId: turnOperationId,
          timezone,
        },
        topicId: topicIdForTurn,
        topicTitle: resolvedTopicTitle,
        modelId: aiSettings?.config?.modelId ?? null,
        longTermMemoryEnabled,
        allowLongTermMemory,
        allowHistoryRetrieval,
        selectedResourceCount: explicitResourceRefs.length,
        candidateSources,
        droppedCandidates,
        withheldNotes,
        contextFailed,
        previewScene,
        preStreamSignal: preStreamController.signal,
        targetConversationId: originConvId,
        expectedSelectionSeq: originSelectionSeq,
      });

      const chatRes = persisted?.response;
      if (!chatRes) return;
      if (chatRes.status === 'needs_confirmation' && chatRes.question) return;

      const finalIntent = String(chatRes.intent?.intent || detectedIntent || 'chat');
      const explicitDraftAsk =
        /规划草案|规划方案|行动计划|制定.*计划|生成.*计划|做个.*计划|排个.*计划|拆解.*计划/.test(promptText);
      // 显式「共同规划（plan）」模式，或在对话中明确要求生成规划草案/计划方案时，自动弹出可编辑规划草案卡。
      const shouldProposePlan =
        (explicitForTurn === 'plan' || (finalIntent === 'plan' && explicitDraftAsk)) &&
        chatRes.degraded === 'none' &&
        (chatRes.policy?.behaviors ?? []).includes('propose');

      // 6) 若为日程协调意图，基于真实日程与活跃计划计算无冲突候选时段
      let computedSlots = [] as CompanionTurn['scheduleSlots'];
      if (finalIntent === 'schedule') {
        try {
          const startKey = todayDateKey(timezone);
          const dateKeys = Array.from({ length: 7 }, (_, i) => addDaysToDateKey(startKey, i));
          const schedRes = await api.listSchedules({
            from: startKey,
            to: addDaysToDateKey(startKey, 7),
            timezone,
          });
          const activePlan = recentPlans[0] ?? null;
          const firstOpenStep = activePlan?.content.steps[0] ?? null;
          computedSlots = computeFreeSlotCandidates({
            dateKeys,
            schedules: schedRes.schedules ?? [],
            timezone,
            durationMinutes: firstOpenStep?.estimatedMinutes ?? 60,
            defaultTitle: firstOpenStep
              ? `${activePlan!.content.title} · ${firstOpenStep.title}`
              : promptText.slice(0, 28) || '专注推进时段',
            maxCandidates: 3,
          }).map((slot) => ({
            ...slot,
            planId: activePlan?.id ?? null,
            planStepId: firstOpenStep?.id ?? null,
          }));
        } catch {
          /* 日程候选读取失败时不伪造建议 */
        }
      }

      // 7) 若为知识关联意图，基于真实上下文节点组装一条可确认的知识关联建议
      let knowledgeSug: KnowledgeRelationSuggestion | null = null;
      if (finalIntent === 'knowledge') {
        const pool = [...(chatRes.citations ?? []), ...candidateSources].filter(
          (item) => !item.ref.startsWith('memory:')
        );
        const uniq: WorkspaceAiReference[] = [];
        const seen = new Set<string>();
        for (const item of pool) {
          if (!seen.has(item.ref)) {
            seen.add(item.ref);
            uniq.push(item);
          }
        }
        if (uniq.length >= 2) {
          knowledgeSug = {
            sourceRef: uniq[0].ref,
            sourceTitle: uniq[0].title || uniq[0].ref,
            targetRef: uniq[1].ref,
            targetTitle: uniq[1].title || uniq[1].ref,
            relationType: 'related',
            basis: `来自对话中关于「${(uniq[0].title || '').slice(0, 24)}」与「${(
              uniq[1].title || ''
            ).slice(0, 24)}」的关联讨论`,
          };
        } else if (uniq.length === 1 && topicIdForTurn && resolvedTopicTitle) {
          const targetTopicRef = `topic:${topicIdForTurn}`;
          if (uniq[0].ref !== targetTopicRef) {
            knowledgeSug = {
              sourceRef: uniq[0].ref,
              sourceTitle: uniq[0].title || uniq[0].ref,
              targetRef: targetTopicRef,
              targetTitle: resolvedTopicTitle,
              relationType: 'related',
              basis: `将记录《${(uniq[0].title || '').slice(0, 30)}》关联到当前主题《${resolvedTopicTitle}》`,
            };
          }
        }
      }

      let currentDraftOpId = newOperationId();
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) => {
          if (t.id !== turnId) return t;
          currentDraftOpId = t.planDraftOpId;
          return {
            ...t,
            draftLoading: shouldProposePlan,
            stage: shouldProposePlan ? 'generating_plan_draft' : 'generating_reply',
            scheduleSlots: computedSlots,
            knowledgeSuggestion: knowledgeSug,
            memoryInlineOpen: finalIntent === 'memory',
          };
        })
      );

      // 8) 若后端策略允许主动提出规划草案（intent === 'plan'），紧接着调用真实 POST /api/ai/plan-drafts 生成可编辑草案
      if (shouldProposePlan) {
        const draftController = new AbortController();
        assistAbortRef.current = draftController;
        try {
          const draftRes = await api.generatePlanDraft(
            {
              prompt: promptText,
              topicId: topicIdForTurn ?? undefined,
              conversationId: persisted.conversation?.id ?? convSnap.activeConversationId ?? undefined,
              refs: explicitResourceRefs.length > 0 ? explicitResourceRefs.slice(0, 6) : undefined,
              operationId: currentDraftOpId,
              promptSource: 'user',
            },
            draftController.signal
          );
          if (draftController.signal.aborted) return;
          replaceVaultTurns(vaultId, (prev) =>
            prev.map((t) =>
              t.id === turnId
                ? {
                    ...t,
                    draftLoading: false,
                    planDraft: draftRes.draft,
                    error: null,
                    errorCode: null,
                  }
                : t
            )
          );
          void loadSidebar();
        } catch (draftErr) {
          const aborted =
            draftController.signal.aborted ||
            (draftErr as { name?: string })?.name === 'AbortError';
          if (aborted) {
            replaceVaultTurns(vaultId, (prev) =>
              prev.map((t) => (t.id === turnId ? { ...t, draftLoading: false } : t))
            );
            return;
          }
          throw draftErr;
        } finally {
          if (assistAbortRef.current === draftController) {
            assistAbortRef.current = null;
          }
        }
      }
    } catch (e) {
      if (preStreamController.signal.aborted || (e as { name?: string })?.name === 'AbortError') {
        return;
      }
      if (e instanceof ApiError && e.status === 401) {
        setSessionExpired(true);
        replaceVaultTurns(vaultId, (prev) =>
          prev.map((t) =>
            t.id === turnId
              ? {
                  ...t,
                  loading: false,
                  draftLoading: false,
                  error: '登录会话已过期，请在输入框上方恢复会话后点击重试（你的输入与上下文均已保留）。',
                  errorCode: 'unauthenticated',
                }
              : t
          )
        );
        return;
      }
      // sendPersistedTurn 已将真实 failed / interrupted 状态与 SQLite 对账，此处仅兜底未落库前的异常
      const latestTurn = getVaultConversationSnapshot(vaultId).turns.find((t) => t.id === turnId);
      if (latestTurn && !latestTurn.loading && (latestTurn.error || latestTurn.cancelled)) {
        return;
      }
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const msg =
        e instanceof ApiError
          ? workspacePlanErrorText(code, e.body?.message || 'AI 伙伴暂时未能完成响应，请稍后重试。')
          : errText(e, '网络连接中断或服务未响应，你的输入已保留，恢复连接后可重试。');
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                loading: false,
                draftLoading: false,
                error: msg,
                errorCode: code || null,
              }
            : t
        )
      );
    } finally {
      if (preStreamAbortRef.current === preStreamController) {
        preStreamAbortRef.current = null;
      }
      if (sessionToken === chatSessionRef.current) {
        setSubmitting(false);
      }
    }
  }

  async function resolveCompanionAmbiguity(
    turn: CompanionTurn,
    cand: CompanionAmbiguityCandidate
  ) {
    if (submitting) return;
    setSubmitting(true);
    if (cand.kind === 'topic') {
      changeActiveTopic(cand.id);
    }
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'companion'
          ? {
              ...t,
              loading: true,
              stage: 'reading_topic',
              ambiguityResolvedTitle: cand.title,
              topicId: cand.kind === 'topic' ? cand.id : t.topicId,
              topicTitle: cand.kind === 'topic' ? cand.title : t.topicTitle,
              error: null,
            }
          : t
      )
    );
    await runCompanionCall(
      turn.id,
      turn.userText,
      'discuss',
      cand.kind === 'topic' ? cand.id : turn.topicId,
      cand.kind === 'topic' ? cand.title : turn.topicTitle,
      true
    );
  }

  async function generatePlanDraftForCompanionTurn(turn: CompanionTurn) {
    if (submitting || turn.draftLoading) return;
    const sessionToken = chatSessionRef.current;
    assistAbortRef.current?.abort();
    const controller = new AbortController();
    assistAbortRef.current = controller;
    setSubmitting(true);
    // 每次手动点击生成使用全新 operationId 防止重试触发 operation_id_conflict，
    // 并通过 conversationId 由服务端安全读取当前持久化会话的非记忆对话作为上下文。
    const freshOpId = newOperationId();
    replaceVaultTurns(vaultId, (prev) =>
      prev.map((t) =>
        t.id === turn.id
          ? { ...t, draftLoading: true, stage: 'generating_plan_draft', planDraftOpId: freshOpId, error: null, errorCode: null }
          : t
      )
    );
    try {
      const res = await api.generatePlanDraft(
        {
          prompt: turn.userText.slice(0, 3800),
          topicId: turn.topicId ?? activeTopicId ?? undefined,
          conversationId: turn.conversationId ?? convSnap.activeConversationId ?? undefined,
          operationId: freshOpId,
          promptSource: 'user',
        },
        controller.signal
      );
      if (sessionToken !== chatSessionRef.current) return;
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turn.id
            ? {
                ...t,
                draftLoading: false,
                planDraft: res.draft,
                error: res.draft
                  ? null
                  : res.questions && res.questions.length > 0
                    ? `AI 建议先补充：${res.questions.join('；')}`
                    : '未能生成完整草案，请补充目标后重试。',
                errorCode: null,
              }
            : t
        )
      );
      void loadSidebar();
    } catch (e) {
      if (sessionToken !== chatSessionRef.current) return;
      const aborted =
        controller.signal.aborted || (e as { name?: string })?.name === 'AbortError';
      if (aborted) {
        replaceVaultTurns(vaultId, (prev) =>
          prev.map((t) => (t.id === turn.id ? { ...t, draftLoading: false } : t))
        );
        return;
      }
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const msg =
        e instanceof ApiError
          ? workspacePlanErrorText(code, e.body?.message || '生成规划草案失败，请重试。')
          : errText(e, '网络异常，未能生成规划草案，请重试。');
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turn.id
            ? { ...t, draftLoading: false, error: msg, errorCode: code || null }
            : t
        )
      );
    } finally {
      if (sessionToken === chatSessionRef.current) {
        if (assistAbortRef.current === controller) assistAbortRef.current = null;
        setSubmitting(false);
      }
    }
  }

  async function saveCompanionPlanDraft(turnId: string, draft: PlanDraft, content: PlanContent) {
    replaceVaultTurns(vaultId, (prev) =>
      prev.map((t) =>
        t.id === turnId
          ? { ...t, planBusy: true, planBusyAction: 'save', error: null, planConflictReload: false }
          : t
      )
    );
    try {
      const res = await api.editPlanDraft(draft.id, { content, revision: draft.revision });
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                planBusy: false,
                planBusyAction: null,
                planDraft: res.draft,
                planDecisionNote: '已保存草案修改（尚未创建正式计划）。',
              }
            : t
        )
      );
      void loadSidebar();
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                planBusy: false,
                planBusyAction: null,
                error:
                  e instanceof ApiError
                    ? workspacePlanErrorText(code, e.body?.message || '保存草案失败。')
                    : errText(e, '网络异常，编辑内容已保留，请重试。'),
                planConflictReload: code === 'revision_conflict',
              }
            : t
        )
      );
    }
  }

  async function deferCompanionPlanDraft(
    turnId: string,
    draft: PlanDraft,
    content: PlanContent,
    dirty: boolean
  ) {
    replaceVaultTurns(vaultId, (prev) =>
      prev.map((t) =>
        t.id === turnId
          ? { ...t, planBusy: true, planBusyAction: 'defer', error: null, planConflictReload: false }
          : t
      )
    );
    try {
      let current = draft;
      if (dirty) {
        const edited = await api.editPlanDraft(current.id, { content, revision: current.revision });
        current = edited.draft;
      }
      const res = await api.deferPlanDraft(current.id, {
        revision: current.revision,
        operationId: newOperationId(),
      });
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                planBusy: false,
                planBusyAction: null,
                planDraft: res.draft,
                planDecisionNote: '草案已暂存，7 天内可随时继续编辑或确认。',
              }
            : t
        )
      );
      void loadSidebar();
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                planBusy: false,
                planBusyAction: null,
                error:
                  e instanceof ApiError
                    ? workspacePlanErrorText(code, e.body?.message || '暂存草案失败。')
                    : errText(e, '网络异常，暂存失败，请重试。'),
                planConflictReload: code === 'revision_conflict',
              }
            : t
        )
      );
    }
  }

  async function rejectCompanionPlanDraft(turnId: string, draft: PlanDraft) {
    replaceVaultTurns(vaultId, (prev) =>
      prev.map((t) =>
        t.id === turnId
          ? { ...t, planBusy: true, planBusyAction: 'reject', error: null, planConflictReload: false }
          : t
      )
    );
    try {
      const res = await api.rejectPlanDraft(draft.id, {
        revision: draft.revision,
        operationId: newOperationId(),
      });
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                planBusy: false,
                planBusyAction: null,
                planDraft: res.draft,
                planDecisionNote: '已拒绝这份规划草案，未创建任何正式计划。',
              }
            : t
        )
      );
      void loadSidebar();
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                planBusy: false,
                planBusyAction: null,
                error:
                  e instanceof ApiError
                    ? workspacePlanErrorText(code, e.body?.message || '拒绝草案失败。')
                    : errText(e, '网络异常，操作未完成，请重试。'),
                planConflictReload: code === 'revision_conflict',
              }
            : t
        )
      );
    }
  }

  async function reloadCompanionPlanDraft(turnId: string, draftId: string) {
    replaceVaultTurns(vaultId, (prev) =>
      prev.map((t) =>
        t.id === turnId
          ? { ...t, planBusy: true, planBusyAction: 'save', error: null }
          : t
      )
    );
    try {
      const res = await api.getPlanDraft(draftId);
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turnId
            ? {
                ...t,
                planBusy: false,
                planBusyAction: null,
                planDraft: res.draft,
                planConflictReload: false,
                planDecisionNote: `已拉取服务端最新草案（v${res.draft.revision}）。`,
              }
            : t
        )
      );
    } catch (e) {
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turnId
            ? { ...t, planBusy: false, planBusyAction: null, error: errText(e, '拉取最新草案失败。') }
            : t
        )
      );
    }
  }

  async function extractCompanionMemoryCandidate(turn: CompanionTurn) {
    if (turn.extractingCandidate) return;
    const nonMemCite = [...turn.citations, ...turn.candidateSources].find(
      (c) => !c.ref.startsWith('memory:') && !c.ref.startsWith('resource:')
    );
    const fallbackSourceRef =
      nonMemCite?.ref ||
      (turn.topicId ? `topic:${turn.topicId}` : captures[0] ? `capture:${captures[0].id}` : null);

    if (!fallbackSourceRef) {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'companion'
            ? { ...t, candidateNote: '每条记忆必须关联真实来源记录，请先保存一条念头、行动或主题。' }
            : t
        )
      );
      return;
    }

    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'companion'
          ? { ...t, extractingCandidate: true, candidateNote: null, candidateDismissed: false }
          : t
      )
    );
    try {
      const snippet = turn.userText.trim().slice(0, 600);
      const isTemporal = /最近|这周|本周|暂时|下周|今天|目前没空/.test(snippet);
      const suggestedKind: MemoryKind = isTemporal
        ? 'contextual_fact'
        : /目标|想学|打算|准备/.test(snippet)
          ? 'goal'
          : /决定|选用|确定/.test(snippet)
            ? 'decision'
            : 'preference';
      const validUntil = isTemporal ? Date.now() + 14 * 86_400_000 : undefined;

      const outcome = await api.createMemoryCandidate({
        kind: suggestedKind,
        content: snippet,
        sourceRef: fallbackSourceRef,
        scope: turn.topicId ? 'topic' : 'global',
        topicId: turn.topicId ?? undefined,
        validUntil,
        basis: '从当前统一对话按需生成的候选记忆建议',
      });
      setTurns((prev) =>
        prev.map((t) => {
          if (t.id !== turn.id || t.kind !== 'companion') return t;
          if (outcome.duplicateOf) {
            return {
              ...t,
              extractingCandidate: false,
              candidateNote: '已存在相同内容的个人记忆或候选，未重复生成。',
            };
          }
          return {
            ...t,
            extractingCandidate: false,
            candidateMemory: outcome.memory,
            candidateConflicts: outcome.conflicts ?? [],
            candidateDismissed: false,
            memoryInlineOpen: false,
            candidateNote: outcome.memory ? null : '未生成新的候选记忆。',
          };
        })
      );
    } catch (e) {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'companion'
            ? { ...t, extractingCandidate: false, candidateNote: errText(e, '生成候选记忆失败，请稍后重试。') }
            : t
        )
      );
    }
  }

  async function recordCompanionPracticeAndOrganize(turn: CompanionTurn) {
    if (turn.practiceSaving || turn.aiExpDraftLoading) return;
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'companion'
          ? { ...t, practiceSaving: true, aiExpDraftIgnored: false }
          : t
      )
    );
    try {
      let practiceObj = turn.savedPractice;
      if (!practiceObj) {
        const summary = turn.userText.split(/[。！？\n]/)[0]?.trim().slice(0, 80) || turn.userText.slice(0, 80);
        const created = await api.createPractice({
          operationId: newOperationId(),
          step: summary,
          topicId: turn.topicId ?? undefined,
          state: 'done',
          resultText: turn.userText,
        });
        practiceObj = created.attempt;
      }
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'companion'
            ? { ...t, practiceSaving: false, savedPractice: practiceObj, aiExpDraftLoading: true }
            : t
        )
      );
      const draftRes = await api.generateAttemptExperienceDraft(practiceObj.id);
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'companion'
            ? { ...t, aiExpDraftLoading: false, aiExpDraft: draftRes }
            : t
        )
      );
      void loadSidebar();
    } catch (e) {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'companion'
            ? {
                ...t,
                practiceSaving: false,
                aiExpDraftLoading: false,
                candidateNote: errText(e, '整理行动经验失败，请稍后重试。'),
              }
            : t
        )
      );
    }
  }

  async function fallbackSaveCompanionCapture(turn: CompanionTurn) {
    if (turn.fallbackSaving || turn.fallbackCapture) return;
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'companion' ? { ...t, fallbackSaving: true } : t
      )
    );
    try {
      const res = await api.createCapture(turn.userText);
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'companion'
            ? { ...t, fallbackSaving: false, fallbackCapture: res.capture }
            : t
        )
      );
      setCaptures((prev) => [res.capture, ...prev.filter((c) => c.id !== res.capture.id)]);
      void refreshRecentCaptures();
      void loadSidebar();
    } catch (e) {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'companion'
            ? { ...t, fallbackSaving: false, error: errText(e, '保存念头失败，请稍后重试。') }
            : t
        )
      );
    }
  }

  async function handleSend(overrideText?: string, overrideMode?: ChatMode) {
    const raw = (overrideText ?? input).trim();
    let targetMode = overrideMode ?? mode;
    if (!raw || submitting || convSnap.generating || (targetMode === 'companion' && convSnap.loadingThread)) return;

    // 若在统一对话中主动指定了「直记念头」，直接走免 AI 确定性直记路径
    const chosenExplicit = targetMode === 'companion' ? explicitIntent : null;
    if (targetMode === 'companion' && chosenExplicit === 'capture') {
      targetMode = 'capture';
      setExplicitIntent(null);
    }

    // 兼容旧 assist 模式下的外部资料或探索意图切换
    if (targetMode === 'assist' && selectedResources.length > 0) {
      targetMode = 'discuss';
      userTouchedModeRef.current = true;
      setMode('discuss');
    } else if (
      overrideMode === undefined &&
      !userTouchedModeRef.current &&
      targetMode === 'assist' &&
      looksLikeExternalExploreQuery(raw)
    ) {
      targetMode = 'explore';
      setMode('explore');
    }

    if (overrideText === undefined) setInput('');
    setSubmitting(true);
    setActiveAskId(null);
    const turnId = makeOpId('turn');

    if (targetMode === 'companion') {
      const currentTopic = activeTopicId
        ? allTopics.find((t) => t.id === activeTopicId) ?? null
        : null;
      const topicTitleInit = activeTopicState?.title || currentTopic?.name || null;
      const initialTurn: CompanionTurn = {
        ...makeInitialCompanionTurn(
          turnId,
          raw,
          chosenExplicit,
          activeTopicId,
          topicTitleInit
        ),
        conversationId: convSnap.activeConversationId,
        operationId: newOperationId(),
      };
      setTurns((prev) => [...prev, initialTurn]);
      if (chosenExplicit) setExplicitIntent(null);
      await runCompanionCall(turnId, raw, chosenExplicit, activeTopicId, topicTitleInit);
      return;
    }

    if (targetMode === 'assist') {
      const history = collectAssistHistory();
      const initialTurn: AssistTurn = {
        id: turnId,
        kind: 'assist',
        userText: raw,
        createdAt: Date.now(),
        loading: true,
        cancelled: false,
        interrupted: false,
        reply: null,
        modelId: null,
        durationMs: null,
        tokens: null,
        draftText: '',
        draftDirty: false,
        hasDraft: false,
        draftExpanded: false,
        draftAttempts: [],
        newAttemptText: '',
        savingDraft: false,
        createdCapture: null,
        savedCapture: null,
        savedAttemptsCount: 0,
        copied: false,
        error: null,
        errorCode: null,
      };
      setTurns((prev) => [...prev, initialTurn]);
      await runAssistCall(turnId, raw, history);
      return;
    }

    if (targetMode === 'explore') {
      const usePersonal = effectiveUseMemory;
      const chosenMode: ExploreMode =
        exploreFocusMode === 'auto'
          ? inferExploreModeFromText(raw, usePersonal)
          : exploreFocusMode;
      const initialTurn: ExploreTurn = {
        id: turnId,
        kind: 'explore',
        userText: raw,
        createdAt: Date.now(),
        loading: true,
        loadingStage: 'searching',
        serverExploreId: null,
        explore: null,
        personalCategories: [],
        topicId: activeTopicId,
        error: null,
        errorCode: null,
      };
      setTurns((prev) => [...prev, initialTurn]);
      await runExploreCall(turnId, raw, chosenMode, usePersonal, activeTopicId);
      return;
    }

    if (targetMode === 'discuss') {
      const history = collectPlanHistory();
      const currentTopic = activeTopicId
        ? allTopics.find((t) => t.id === activeTopicId) ?? null
        : null;
      const initialTurn: DiscussTurn = {
        id: turnId,
        kind: 'discuss',
        userText: raw,
        createdAt: Date.now(),
        loading: true,
        answer: null,
        citations: [],
        memoryUsed: effectiveUseMemory,
        topicId: activeTopicId,
        topicTitle: activeTopicState?.title || currentTopic?.name || null,
        extractingCandidate: false,
        candidateMemory: null,
        candidateConflicts: [],
        candidateDismissed: false,
        candidateNote: null,
        error: null,
        errorCode: null,
      };
      setTurns((prev) => [...prev, initialTurn]);
      await runDiscussCall(turnId, raw, history, activeTopicId);
      return;
    }

    if (targetMode === 'plan') {
      const history = collectPlanHistory();
      const initialTurn: PlanTurn = {
        id: turnId,
        kind: 'plan',
        phase: 'discuss',
        userText: raw,
        createdAt: Date.now(),
        loading: true,
        discussAnswer: null,
        draftLoading: false,
        busy: false,
        busyAction: null,
        draft: null,
        confirmedPlan: null,
        scheduledCount: 0,
        decisionNote: null,
        error: null,
        errorCode: null,
        conflictReloadAvailable: false,
        draftOpId: newOperationId(),
      };
      setTurns((prev) => [...prev, initialTurn]);
      await runPlanDiscussCall(turnId, raw, history);
      return;
    }

    if (targetMode === 'practice') {
      const chosenTopic = practiceTopicId
        ? allTopics.find((t) => t.id === practiceTopicId) ?? null
        : null;
      let chosenPlanStep: { planId: string; stepId: string; revision: number } | undefined;
      let planStepLabel: string | null = null;
      if (practicePlanStepKey) {
        const [pId, sId] = practicePlanStepKey.split('::');
        const matchedPlan = recentPlans.find((p) => p.id === pId);
        const matchedStep = matchedPlan?.content.steps.find((s) => s.id === sId);
        if (matchedPlan && matchedStep) {
          chosenPlanStep = {
            planId: matchedPlan.id,
            stepId: matchedStep.id,
            revision: matchedPlan.revision,
          };
          planStepLabel = `《${matchedPlan.content.title}》· ${matchedStep.title}`;
        }
      }
      const stepSummary = raw.split(/[。！？\n]/)[0]?.trim().slice(0, 80) || raw.slice(0, 80);
      const initialTurn: PracticeTurn = {
        id: turnId,
        kind: 'practice',
        userText: raw,
        createdAt: Date.now(),
        saving: true,
        practice: null,
        topicName: chosenTopic?.name ?? null,
        planStepLabel,
        error: null,
        detailsOpen: false,
        problemsDraft: '',
        openQuestionsDraft: '',
        detailsSaving: false,
        detailsError: null,
        detailsNotice: null,
        aiDraftLoading: false,
        aiDraft: null,
        aiDraftIgnored: false,
        aiDraftError: null,
        aiDraftErrorCode: null,
      };
      setTurns((prev) => [...prev, initialTurn]);
      try {
        const res = await api.createPractice({
          operationId: newOperationId(),
          step: stepSummary,
          topicId: chosenTopic?.id ?? undefined,
          planStep: chosenPlanStep,
          state: 'done',
          resultText: raw,
        });
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId && t.kind === 'practice'
              ? { ...t, saving: false, practice: res.attempt, error: null }
              : t
          )
        );
        void loadSidebar();
      } catch (e) {
        const msg = errText(e, '保存行动记录失败，原文仍已保留，可点击重试。');
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId && t.kind === 'practice' ? { ...t, saving: false, error: msg } : t
          )
        );
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if (targetMode === 'capture') {
      const initialTurn: CaptureTurn = {
        id: turnId,
        kind: 'capture',
        userText: raw,
        createdAt: Date.now(),
        capture: null,
        retrying: false,
        error: null,
        attemptDraft: '',
        attemptSaving: false,
        attemptError: null,
        addedAttempts: [],
      };
      setTurns((prev) => [...prev, initialTurn]);
      try {
        const res = await api.createCapture(raw);
        clearDraft(vaultId, 'home-composer');
        setRestoredDraftNotice(false);
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId && t.kind === 'capture' ? { ...t, capture: res.capture, error: null } : t
          )
        );
        // 立即同步到工作台「最近记录」，并发起独立刷新防并发覆盖与其余侧栏计数延迟
        setCaptures((prev) => [res.capture, ...prev.filter((c) => c.id !== res.capture.id)]);
        void refreshRecentCaptures();
        void loadSidebar();
      } catch (e) {
        const msg = errText(e, '保存念头失败，原文仍已保留，可重试或放回输入框修改。');
        setTurns((prev) =>
          prev.map((t) => (t.id === turnId && t.kind === 'capture' ? { ...t, error: msg } : t))
        );
      } finally {
        setSubmitting(false);
      }
      return;
    }

    // 问我的记录：先检索本机候选记录（不绕过依据确认）
    const askTurn: AskTurn = {
      id: turnId,
      kind: 'ask',
      userText: raw,
      createdAt: Date.now(),
      searching: true,
      search: null,
      selectedKeys: [],
      previewLoading: false,
      preview: null,
      creating: false,
      query: null,
      error: null,
      notice: null,
    };
    setTurns((prev) => [...prev, askTurn]);
    try {
      const searchRes = await api.searchAskCandidates({
        question: raw,
        from: null,
        to: null,
        limit: 40,
      });
      const defaultSelected = (searchRes.candidates ?? [])
        .slice(0, MAX_PICK)
        .map((c) => c.sourceKey);
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'ask'
            ? {
                ...t,
                searching: false,
                search: searchRes,
                selectedKeys: defaultSelected,
                notice:
                  (searchRes.candidates ?? []).length === 0
                    ? '本机记录里还没有匹配到相关内容，可以直接请 AI 大模型解答，或先记录几条念头。'
                    : null,
              }
            : t
        )
      );
    } catch (e) {
      const msg = errText(e, '检索相关记录失败，请重试。');
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'ask' ? { ...t, searching: false, error: msg } : t
        )
      );
    } finally {
      setSubmitting(false);
    }
  }

  /**
   * P0-01A / 009C-01C §1：收集回传历史时完整保留服务端签发的 HMAC 来源令牌（provenance），绝不篡改带令牌正文，
   * 也绝不伪造任何客户端安全标注。界面上用户可见的完整历史始终保留、绝不清空；
   * 缺少服务端令牌或含记忆派生的历史条目在关闭记忆时由服务端可信授权机制统一扣留。
   * 当 includeCurrent=true 时（如点击「基于讨论生成规划草案」），把当前讨论轮次也以结构化 history[] 传入，
   * 与当前用户主动输入 prompt 严格分离。
   */
  function collectPlanHistory(untilTurnId?: string, includeCurrent = false): AssistHistoryEntry[] {
    const idx = untilTurnId ? turns.findIndex((t) => t.id === untilTurnId) : -1;
    const slice =
      idx >= 0 ? turns.slice(0, includeCurrent ? idx + 1 : idx) : turns;
    const history: AssistHistoryEntry[] = [];
    for (const t of slice.slice(-5)) {
      if (t.kind === 'discuss') {
        const userEntry: AssistHistoryEntry = { role: 'user', text: t.userText };
        if (t.userProvenance) userEntry.provenance = t.userProvenance;
        history.push(userEntry);
        if (t.answer) {
          const replyEntry: AssistHistoryEntry = { role: 'assistant', text: t.answer };
          if (t.replyProvenance) replyEntry.provenance = t.replyProvenance;
          history.push(replyEntry);
        }
      } else if (t.kind === 'plan') {
        const userEntry: AssistHistoryEntry = { role: 'user', text: t.userText };
        if (t.userProvenance) userEntry.provenance = t.userProvenance;
        history.push(userEntry);
        if (t.discussAnswer) {
          const replyEntry: AssistHistoryEntry = { role: 'assistant', text: t.discussAnswer };
          if (t.replyProvenance) replyEntry.provenance = t.replyProvenance;
          history.push(replyEntry);
        } else if (t.draft) {
          // 规划草案摘要由前端本地拼接，无服务端 HMAC 令牌 → 不附假来源标记，交由服务端按 unverified 裁决
          history.push({
            role: 'assistant',
            text: `已生成规划草案《${t.draft.content.title}》（${t.draft.content.steps.length} 步），目标：${t.draft.content.goal}`.slice(0, 750),
          });
        }
      } else if (t.kind === 'assist') {
        const userEntry: AssistHistoryEntry = { role: 'user', text: t.userText };
        if (t.userProvenance) userEntry.provenance = t.userProvenance;
        history.push(userEntry);
        if (t.reply) {
          const replyEntry: AssistHistoryEntry = { role: 'assistant', text: t.reply };
          if (t.replyProvenance) replyEntry.provenance = t.replyProvenance;
          history.push(replyEntry);
        }
      } else if (t.kind === 'explore' && t.explore) {
        // 研究摘要无服务端历史 HMAC 令牌（且可能结合个人记忆生成）→ 不伪造来源，交由服务端按 unverified 严格处理
        history.push({ role: 'user', text: t.userText.slice(0, 750) });
        const summaryPart =
          t.explore.report?.summary ||
          t.explore.sources
            .slice(0, 4)
            .map((s) => `${s.title} (${s.url || s.key})`)
            .join('；');
        if (summaryPart) {
          history.push({
            role: 'assistant',
            text: `外部研究结果（${t.explore.sources.length} 条真实来源）：${summaryPart}`.slice(0, 750),
          });
        }
      }
    }
    return history.slice(-6);
  }

  function continueAskFromExplore(explore: ExplorePublic, savedReportId: string | null) {
    selectMode('discuss');
    if (explore.topicId) {
      setActiveTopicId(explore.topicId);
    }
    if (savedReportId) {
      api
        .getResource(savedReportId)
        .then((res) => {
          if (res.resource && res.resource.extractionStatus === 'completed') {
            setSelectedResources((prev) => {
              if (prev.some((x) => x.id === res.resource.id)) return prev;
              return [...prev, res.resource].slice(0, 5);
            });
          }
        })
        .catch(() => {});
    }
    setInput((prev) =>
      prev.trim()
        ? prev
        : `围绕刚才关于「${explore.question.slice(0, 48)}」的研究结果，我想进一步追问：`
    );
    window.setTimeout(() => textareaRef.current?.focus(), 20);
  }

  function requestPlanDraftFromExplore(explore: ExplorePublic) {
    // 009C-01C §1/§2：严禁将研究综述、核心发现等系统/AI 生成内容拼入用户 prompt 伪装成普通用户输入！
    // prompt 仅包含用户原始研究问题；研究生成摘要（若有）作为独立 assistant history 传入，交由服务端统一授权裁决。
    const summaryPart = explore.report?.summary?.trim();
    const separatedHistory: AssistHistoryEntry[] = summaryPart
      ? [{ role: 'assistant', text: summaryPart.slice(0, 1200) }]
      : [];
    startPlanFromText(
      `请围绕我的研究问题「${explore.question.slice(0, 300)}」整理一份可编辑的阶段规划草案（由我确认后再采用）。`,
      separatedHistory
    );
  }

  async function runDiscussCall(
    turnId: string,
    promptText: string,
    history: AssistHistoryEntry[],
    topicIdForTurn: string | null
  ) {
    const sessionToken = chatSessionRef.current;
    assistAbortRef.current?.abort();
    const controller = new AbortController();
    assistAbortRef.current = controller;
    const allowLongTermMemory = effectiveUseMemory;
    const explicitResourceRefs = [
      ...new Set([
        ...selectedResources.map((r) => `resource:${r.id}`),
        ...mentionedRefs.map((m) => m.ref),
      ]),
    ];
    if (mentionedRefs.length > 0) {
      setMentionedRefs([]);
    }
    const explicitRefsForSend: string[] | undefined =
      explicitResourceRefs.length > 0 ? explicitResourceRefs.slice(0, 8) : undefined;
    try {
      const ctxBundle =
        topicIdForTurn || explicitResourceRefs.length > 0
          ? await api
              .previewAiContext(
                {
                  query: promptText,
                  mode: 'discuss',
                  topicId: topicIdForTurn ?? undefined,
                  refs: explicitRefsForSend,
                  useMemory: allowLongTermMemory,
                },
                controller.signal
              )
              .catch(() => null)
          : null;
      if (ctxBundle?.topicState) {
        setActiveTopicState(ctxBundle.topicState);
      }

      const res = await api.aiRespond(
        {
          mode: 'discuss',
          input: promptText,
          topicId: topicIdForTurn ?? undefined,
          refs: explicitRefsForSend,
          history,
          useMemory: allowLongTermMemory,
        },
        controller.signal
      );
      if (sessionToken !== chatSessionRef.current) return;
      const disclosure = res.sources;
      const previewSources = ctxBundle?.sources ?? [];
      const refMeta = new Map<string, WorkspaceAiReference>();
      for (const s of previewSources) refMeta.set(s.ref, s);
      for (const c of res.citations ?? []) refMeta.set(c.ref, c);
      const sentItems: CompanionSentItem[] | undefined = disclosure
        ? disclosure.sent.map((ref) => {
            const meta = refMeta.get(ref);
            const cand = disclosure.candidates.find((c) => c.ref === ref);
            return {
              ref,
              title: meta?.title || ref,
              section: cand?.section || meta?.section || 'record',
              basis: meta?.basis || 'record',
            };
          })
        : undefined;
      const actualAllowMemory =
        typeof disclosure?.allowMemory === 'boolean'
          ? allowLongTermMemory && disclosure.allowMemory
          : allowLongTermMemory;

      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'discuss'
            ? {
                ...t,
                loading: false,
                answer: res.answer,
                citations: res.citations ?? [],
                citationState: disclosure?.citationState ?? null,
                sentSources: sentItems,
                disclosureCandidates: disclosure?.candidates ?? [],
                rejectedCitations: disclosure?.rejectedCitations ?? [],
                candidateSources: actualAllowMemory
                  ? previewSources
                  : previewSources.filter((s) => !s.ref.startsWith('memory:')),
                droppedCandidates: (disclosure?.dropped ?? ctxBundle?.dropped ?? []).map((d) => ({
                  ref: d.ref,
                  section: d.section,
                  reason: d.reason,
                })),
                withheldNotes: disclosure?.withheld ?? [],
                historyWithheld: res.historyWithheld ?? 0,
                userProvenance: res.historyProvenance?.userMessage ?? null,
                replyProvenance: res.historyProvenance?.reply ?? null,
                deliveryState: 'sent',
                deliveryNote: null,
                globalMemoryDisabled: !longTermMemoryEnabled,
                selectedResourceCount: explicitResourceRefs.length,
                contextScene: disclosure?.scene ?? ctxBundle?.scene ?? 'discussion',
                memoryRequested: allowLongTermMemory,
                memoryUsed: actualAllowMemory,
                error: null,
                errorCode: null,
              }
            : t
        )
      );
    } catch (e) {
      if (sessionToken !== chatSessionRef.current) return;
      const aborted = controller.signal.aborted || (e as { name?: string })?.name === 'AbortError';
      if (aborted) {
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId && t.kind === 'discuss'
              ? { ...t, loading: false, error: '已取消本次对话思考，你可以重试或修改问题。', errorCode: null }
              : t
          )
        );
      } else {
        const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
        const errUpstreamDelivery =
          e instanceof ApiError && typeof e.body?.disclosure?.upstreamDelivery === 'string'
            ? String(e.body.disclosure.upstreamDelivery)
            : null;
        // 009C-01C §3：不根据单个错误码推断整个请求 0 字节出站；仅当服务端明确返回 not_attempted 才标 denied_not_sent
        const confirmedNotSent =
          errUpstreamDelivery === 'not_attempted' ||
          (code === 'source_out_of_scope' && e instanceof ApiError && e.status === 400);
        const msg =
          e instanceof ApiError
            ? workspacePlanErrorText(code, e.body?.message || '上下文对话请求失败，请重试。')
            : errText(e, '上下文对话请求失败，请检查网络连接后重试。');
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId && t.kind === 'discuss'
              ? {
                  ...t,
                  loading: false,
                  citations: [],
                  sentSources: confirmedNotSent ? [] : undefined,
                  deliveryState: confirmedNotSent ? 'denied_not_sent' : 'uncertain_transport',
                  deliveryNote: confirmedNotSent
                    ? '本次请求在发送前被服务端拦截，该轮未向外部模型发送内容。'
                    : '未收到服务端确认的最终出站账本（连接失败、超时或请求异常），发送结果不确定；既不宣称已发送，也不承诺零外发。',
                  globalMemoryDisabled: !longTermMemoryEnabled,
                  error: msg,
                  errorCode: code || null,
                }
              : t
          )
        );
      }
    } finally {
      if (sessionToken === chatSessionRef.current) {
        if (assistAbortRef.current === controller) assistAbortRef.current = null;
        setSubmitting(false);
      }
    }
  }

  /** 按需为某轮上下文对话提取服务端候选记忆（POST /api/ai/memory-candidates，不自动弹窗） */
  async function extractTurnMemoryCandidate(turn: DiscussTurn) {
    if (turn.extractingCandidate) return;
    // 优先绑定本轮真实个人业务记录来源或当前主题；若无则使用最新一条念头作为来源载体
    const nonMemCite = turn.citations.find(
      (c) => !c.ref.startsWith('memory:') && !c.ref.startsWith('resource:')
    );
    const memOriginRef = turn.citations.find((c) => c.ref.startsWith('memory:') && c.sourceRef)?.sourceRef;
    const fallbackSourceRef =
      nonMemCite?.ref ||
      memOriginRef ||
      (turn.topicId ? `topic:${turn.topicId}` : captures[0] ? `capture:${captures[0].id}` : null);

    if (!fallbackSourceRef) {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'discuss'
            ? { ...t, candidateNote: '每条记忆必须关联真实来源记录，请先保存一条念头、行动或主题。' }
            : t
        )
      );
      return;
    }

    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'discuss'
          ? { ...t, extractingCandidate: true, candidateNote: null, candidateDismissed: false }
          : t
      )
    );
    try {
      const snippet = turn.userText.trim().slice(0, 600);
      const isTemporal = /最近|这周|本周|暂时|下周|今天|目前没空/.test(snippet);
      const suggestedKind: MemoryKind = isTemporal
        ? 'contextual_fact'
        : /目标|想学|打算|准备/.test(snippet)
          ? 'goal'
          : /决定|选用|确定/.test(snippet)
            ? 'decision'
            : 'preference';
      const validUntil = isTemporal ? Date.now() + 14 * 86_400_000 : undefined;

      const outcome = await api.createMemoryCandidate({
        kind: suggestedKind,
        content: snippet,
        sourceRef: fallbackSourceRef,
        scope: turn.topicId ? 'topic' : 'global',
        topicId: turn.topicId ?? undefined,
        validUntil,
        basis: '从当前对话按需生成的候选记忆建议',
      });
      setTurns((prev) =>
        prev.map((t) => {
          if (t.id !== turn.id || t.kind !== 'discuss') return t;
          if (outcome.duplicateOf) {
            return {
              ...t,
              extractingCandidate: false,
              candidateNote: '已存在相同内容的个人记忆或候选，未重复生成。',
            };
          }
          return {
            ...t,
            extractingCandidate: false,
            candidateMemory: outcome.memory,
            candidateConflicts: outcome.conflicts ?? [],
            candidateDismissed: false,
            candidateNote: outcome.memory ? null : '未生成新的候选记忆。',
          };
        })
      );
    } catch (e) {
      const msg = errText(e, '生成候选记忆建议失败，请稍后重试。');
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'discuss'
            ? { ...t, extractingCandidate: false, candidateNote: msg }
            : t
        )
      );
    }
  }

  async function runPlanDiscussCall(
    turnId: string,
    promptText: string,
    history: AssistHistoryEntry[]
  ) {
    const sessionToken = chatSessionRef.current;
    assistAbortRef.current?.abort();
    const controller = new AbortController();
    assistAbortRef.current = controller;
    const allowLongTermMemory = effectiveUseMemory;
    const topicIdForTurn = activeTopicId;
    const explicitResourceRefs = selectedResources.map((r) => `resource:${r.id}`);
    const explicitRefsForSend: string[] | undefined =
      explicitResourceRefs.length > 0 ? explicitResourceRefs.slice(0, 8) : undefined;
    try {
      const ctxBundle =
        topicIdForTurn || explicitResourceRefs.length > 0
          ? await api
              .previewAiContext(
                {
                  query: promptText,
                  mode: 'plan',
                  topicId: topicIdForTurn ?? undefined,
                  refs: explicitRefsForSend,
                  useMemory: allowLongTermMemory,
                },
                controller.signal
              )
              .catch(() => null)
          : null;
      if (ctxBundle?.topicState) {
        setActiveTopicState(ctxBundle.topicState);
      }

      const res = await api.aiRespond(
        {
          // 009C-01C §1/§2：直接传递纯净用户输入（不拼接系统指令前缀），确保服务端签发的 userMessage HMAC 令牌
          // 与 turn.userText 逐字节一致，关闭记忆后普通合法历史回传 100% 通过服务端验签。
          mode: 'discuss',
          input: promptText,
          topicId: topicIdForTurn ?? undefined,
          refs: explicitRefsForSend,
          history,
          useMemory: allowLongTermMemory,
        },
        controller.signal
      );
      if (sessionToken !== chatSessionRef.current) return;
      const disclosure = res.sources;
      const previewSources = ctxBundle?.sources ?? [];
      const refMeta = new Map<string, WorkspaceAiReference>();
      for (const s of previewSources) refMeta.set(s.ref, s);
      for (const c of res.citations ?? []) refMeta.set(c.ref, c);
      const sentItems: CompanionSentItem[] | undefined = disclosure
        ? disclosure.sent.map((ref) => {
            const meta = refMeta.get(ref);
            const cand = disclosure.candidates.find((c) => c.ref === ref);
            return {
              ref,
              title: meta?.title || ref,
              section: cand?.section || meta?.section || 'record',
              basis: meta?.basis || 'record',
            };
          })
        : undefined;
      const actualAllowMemory =
        typeof disclosure?.allowMemory === 'boolean'
          ? allowLongTermMemory && disclosure.allowMemory
          : allowLongTermMemory;

      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'plan'
            ? {
                ...t,
                loading: false,
                discussAnswer: res.answer,
                citations: res.citations ?? [],
                citationState: disclosure?.citationState ?? null,
                sentSources: sentItems,
                disclosureCandidates: disclosure?.candidates ?? [],
                rejectedCitations: disclosure?.rejectedCitations ?? [],
                candidateSources: actualAllowMemory
                  ? previewSources
                  : previewSources.filter((s) => !s.ref.startsWith('memory:')),
                droppedCandidates: (disclosure?.dropped ?? ctxBundle?.dropped ?? []).map((d) => ({
                  ref: d.ref,
                  section: d.section,
                  reason: d.reason,
                })),
                withheldNotes: disclosure?.withheld ?? [],
                historyWithheld: res.historyWithheld ?? 0,
                userProvenance: res.historyProvenance?.userMessage ?? null,
                replyProvenance: res.historyProvenance?.reply ?? null,
                deliveryState: 'sent',
                deliveryNote: null,
                globalMemoryDisabled: !longTermMemoryEnabled,
                selectedResourceCount: explicitResourceRefs.length,
                contextScene: disclosure?.scene ?? ctxBundle?.scene ?? 'planning',
                memoryRequested: allowLongTermMemory,
                memoryUsed: actualAllowMemory,
                error: null,
                errorCode: null,
              }
            : t
        )
      );
    } catch (e) {
      if (sessionToken !== chatSessionRef.current) return;
      const aborted = controller.signal.aborted || (e as { name?: string })?.name === 'AbortError';
      if (aborted) {
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId && t.kind === 'plan'
              ? { ...t, loading: false, error: '已取消本次思考，你可以重新发送或直接生成草案。', errorCode: null }
              : t
          )
        );
      } else {
        const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
        const msg =
          e instanceof ApiError
            ? workspacePlanErrorText(code, e.body?.message || '与 AI 讨论失败，请重试。')
            : errText(e, '与 AI 讨论失败，请检查网络连接后重试。');
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId && t.kind === 'plan'
              ? { ...t, loading: false, error: msg, errorCode: code || null }
              : t
          )
        );
      }
    } finally {
      if (sessionToken === chatSessionRef.current) {
        if (assistAbortRef.current === controller) assistAbortRef.current = null;
        setSubmitting(false);
      }
    }
  }

  async function runPlanDraftCall(
    turnId: string,
    promptText: string,
    operationId: string,
    history?: AssistHistoryEntry[]
  ) {
    const sessionToken = chatSessionRef.current;
    assistAbortRef.current?.abort();
    const controller = new AbortController();
    assistAbortRef.current = controller;
    setSubmitting(true);
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turnId && t.kind === 'plan'
          ? { ...t, phase: 'draft', draftLoading: true, loading: false, error: null, errorCode: null }
          : t
      )
    );
    try {
      const explicitResourceRefs = [
        ...new Set([
          ...selectedResources.map((r) => `resource:${r.id}`),
          ...mentionedRefs.map((m) => m.ref),
        ]),
      ];
      if (mentionedRefs.length > 0) {
        setMentionedRefs([]);
      }
      // 009C-01C §1：prompt 仅放用户当前主动输入（promptSource='user'），
      // 自动历史连同服务端签发的 HMAC provenance 令牌通过独立 history[] 传给后端验签与扣留。
      const res = await api.generatePlanDraft(
        {
          prompt: promptText.slice(0, 3800),
          topicId: activeTopicId ?? undefined,
          refs: explicitResourceRefs.length > 0 ? explicitResourceRefs.slice(0, 6) : undefined,
          operationId,
          promptSource: 'user',
          history: history && history.length > 0 ? history : undefined,
        },
        controller.signal
      );
      if (sessionToken !== chatSessionRef.current) return;
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'plan'
            ? {
                ...t,
                phase: 'draft',
                loading: false,
                draftLoading: false,
                draft: res.draft,
                error: null,
                errorCode: null,
                conflictReloadAvailable: false,
              }
            : t
        )
      );
      void loadSidebar();
    } catch (e) {
      if (sessionToken !== chatSessionRef.current) return;
      const aborted = controller.signal.aborted || (e as { name?: string })?.name === 'AbortError';
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const msg = aborted
        ? '已取消本次规划草案生成，你可以随时重试。'
        : e instanceof ApiError
          ? workspacePlanErrorText(code, e.body?.message || '生成规划草案失败，请重试。')
          : errText(e, '网络异常，未能生成规划草案，请重试。');
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'plan'
            ? { ...t, loading: false, draftLoading: false, error: msg, errorCode: code || null }
            : t
        )
      );
    } finally {
      if (sessionToken === chatSessionRef.current) {
        if (assistAbortRef.current === controller) assistAbortRef.current = null;
        setSubmitting(false);
      }
    }
  }

  /**
   * ARCH-001E：四个计划草案命令已收敛到 `runPlanTurnCommand`（features/home/commands）。
   *
   * 重复的六步（标记忙碌 → 调 API → 合入结果 → 刷新侧栏 → 翻译错误码 → 标记冲突）
   * 只有一份实现，因此新命令不会漏掉错误翻译或冲突标记。
   * 各命令的 busyAction、成功文案、是否刷新侧栏均按原值传入，行为逐字保持一致。
   */
  const planCommandContext = {
    setTurns,
    refreshSidebar: loadSidebar,
    planErrorText: workspacePlanErrorText,
    genericErrorText: (error: unknown, fallback: string) => errText(error, fallback),
    extractError: (error: unknown) => {
      const code = error instanceof ApiError ? String(error.body?.error ?? '') : '';
      const message = error instanceof ApiError ? String(error.body?.message ?? '') : '';
      return { code, message };
    },
  };

  async function reloadPlanTurnDraft(turnId: string, draftId: string) {
    await runPlanTurnCommand(planCommandContext, {
      turnId,
      busyAction: PLAN_BUSY_ACTION.reload,
      // 原有行为：进入忙碌态时**不**清「载入最新」提示（避免按钮闪一下）。
      resetConflictOnEntry: false,
      run: () => api.getPlanDraft(draftId),
      apply: (res) => ({
        draft: res.draft,
        conflictReloadAvailable: false,
        decisionNote: `已载入服务端最新草案（v${res.draft.revision}）。`,
      }),
    });
  }

  async function savePlanTurnDraft(turnId: string, draft: PlanDraft, content: PlanContent) {
    await runPlanTurnCommand(planCommandContext, {
      turnId,
      busyAction: PLAN_BUSY_ACTION.save,
      run: () => api.editPlanDraft(draft.id, { content, revision: draft.revision }),
      apply: (res) => ({ draft: res.draft, decisionNote: '已保存草案修改。' }),
      fallbackErrorText: '保存草案失败。',
    });
  }

  async function deferPlanTurnDraft(
    turnId: string,
    draft: PlanDraft,
    content: PlanContent,
    dirty: boolean
  ) {
    await runPlanTurnCommand(planCommandContext, {
      turnId,
      busyAction: PLAN_BUSY_ACTION.defer,
      run: async () => {
        // 原有语义：内容有改动时**先落一次编辑**，拿到新 revision 再暂存。
        let current = draft;
        if (needsPreSave(dirty)) {
          const edited = await api.editPlanDraft(current.id, { content, revision: current.revision });
          current = edited.draft;
        }
        return api.deferPlanDraft(current.id, {
          revision: current.revision,
          operationId: newOperationId(),
        });
      },
      apply: (res) => ({
        draft: res.draft,
        decisionNote: '草案已暂存，7 天内可在「规划」页继续编辑或确认。',
      }),
      fallbackErrorText: '暂存草案失败。',
    });
  }

  async function rejectPlanTurnDraft(turnId: string, draft: PlanDraft) {
    await runPlanTurnCommand(planCommandContext, {
      turnId,
      busyAction: PLAN_BUSY_ACTION.reject,
      run: () => api.rejectPlanDraft(draft.id, {
        revision: draft.revision,
        operationId: newOperationId(),
      }),
      apply: (res) => ({
        draft: res.draft,
        decisionNote: '已拒绝这份规划草案，未创建任何正式计划。',
      }),
      fallbackErrorText: '拒绝草案失败。',
    });
  }

  function startPlanFromText(promptText: string, history?: AssistHistoryEntry[]) {
    if (submitting) return;
    selectMode('plan');
    const turnId = makeOpId('turn');
    const opId = newOperationId();
    const initialTurn: PlanTurn = {
      id: turnId,
      kind: 'plan',
      phase: 'draft',
      userText: promptText,
      createdAt: Date.now(),
      loading: false,
      discussAnswer: null,
      draftLoading: true,
      busy: false,
      busyAction: null,
      draft: null,
      confirmedPlan: null,
      scheduledCount: 0,
      decisionNote: null,
      error: null,
      errorCode: null,
      conflictReloadAvailable: false,
      draftOpId: opId,
    };
    setTurns((prev) => [...prev, initialTurn]);
    void runPlanDraftCall(turnId, promptText, opId, history);
  }

  async function savePracticeTurnDetails(turn: PracticeTurn) {
    if (!turn.practice || turn.detailsSaving) return;
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'practice'
          ? { ...t, detailsSaving: true, detailsError: null, detailsNotice: null }
          : t
      )
    );
    try {
      const res = await api.updatePracticeDetails(turn.practice.id, {
        revision: turn.practice.revision,
        problems: turn.problemsDraft.trim() || null,
        openQuestions: turn.openQuestionsDraft.trim() || null,
      });
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'practice'
            ? {
                ...t,
                detailsSaving: false,
                practice: res.attempt,
                detailsOpen: false,
                detailsNotice: '已补充并保存问题与未解问题。',
              }
            : t
        )
      );
    } catch (e) {
      const msg =
        e instanceof ApiError
          ? workspacePlanErrorText(e.body?.error, e.body?.message || '保存补充详情失败，请重试。')
          : errText(e, '网络异常，补充内容已保留，请重试。');
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'practice'
            ? { ...t, detailsSaving: false, detailsError: msg }
            : t
        )
      );
    }
  }

  async function requestPracticeExperienceDraft(turnId: string, practiceId: string) {
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turnId && t.kind === 'practice'
          ? {
              ...t,
              aiDraftLoading: true,
              aiDraftIgnored: false,
              aiDraftError: null,
              aiDraftErrorCode: null,
            }
          : t
      )
    );
    try {
      const res = await api.generateAttemptExperienceDraft(practiceId);
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'practice'
            ? { ...t, aiDraftLoading: false, aiDraft: res, aiDraftError: null }
            : t
        )
      );
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const msg =
        e instanceof ApiError
          ? workspacePlanErrorText(code, e.body?.message || 'AI 经验整理失败，请稍后重试。')
          : errText(e, '网络异常，未能整理经验，原始行动已安全保存。');
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && t.kind === 'practice'
            ? { ...t, aiDraftLoading: false, aiDraftError: msg, aiDraftErrorCode: code || null }
            : t
        )
      );
    }
  }

  async function retryCaptureTurn(turn: CaptureTurn) {
    if (turn.retrying || turn.capture) return;
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'capture' ? { ...t, retrying: true, error: null } : t
      )
    );
    try {
      const res = await api.createCapture(turn.userText);
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'capture'
            ? { ...t, retrying: false, capture: res.capture, error: null }
            : t
        )
      );
      setCaptures((prev) => [res.capture, ...prev.filter((c) => c.id !== res.capture.id)]);
      void refreshRecentCaptures();
      void loadSidebar();
    } catch (e) {
      const msg = errText(e, '保存念头失败，原文仍已保留，请重试。');
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'capture' ? { ...t, retrying: false, error: msg } : t
        )
      );
    }
  }

  async function retryAssistTurn(turn: AssistTurn) {
    if (submitting || turn.loading) return;
    const history = collectAssistHistory(turn.id);
    setSubmitting(true);
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'assist'
          ? { ...t, loading: true, cancelled: false, interrupted: false, error: null, errorCode: null }
          : t
      )
    );
    await runAssistCall(turn.id, turn.userText, history);
  }

  function openManualDraft(turn: AssistTurn) {
    setTurns((prev) =>
      prev.map((t) => {
        if (t.id !== turn.id || t.kind !== 'assist') return t;
        return {
          ...t,
          draftExpanded: true,
          draftText: t.draftText.trim()
            ? t.draftText
            : buildFallbackCaptureText(t.userText, t.reply ?? ''),
        };
      })
    );
  }

  function appendDraftAttempt(turnId: string) {
    setTurns((prev) =>
      prev.map((t) => {
        if (t.id !== turnId || t.kind !== 'assist') return t;
        const step = t.newAttemptText.trim();
        if (!step) return t;
        return {
          ...t,
          draftDirty: true,
          newAttemptText: '',
          draftAttempts: [
            ...t.draftAttempts,
            {
              step: step.slice(0, 500),
              state: 'todo',
              resultText: null,
              outcome: null,
              checked: true,
              opId: makeOpId('assist-att'),
            },
          ],
        };
      })
    );
  }

  async function copyReplyText(turnId: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turnId && (t.kind === 'assist' || t.kind === 'companion')
            ? { ...t, copied: true }
            : t
        )
      );
      window.setTimeout(() => {
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turnId && (t.kind === 'assist' || t.kind === 'companion')
              ? { ...t, copied: false }
              : t
          )
        );
      }, 1600);
    } catch {
      /* 忽略剪贴板权限限制 */
    }
  }

  function retryCompanionTurn(turn: CompanionTurn) {
    if (submitting || convSnap.generating) return;
    if (!aiSettings?.configured || !aiSettings.config?.enabled) {
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'companion'
            ? {
                ...t,
                loading: false,
                draftLoading: false,
                error: !aiSettings?.configured
                  ? '尚未配置 AI 模型，无法生成回答。你可以先将这句话直接保存为念头，或前往设置配置模型。'
                  : 'AI 模型当前处于停用状态。你可以先直接存为念头，或在输入栏右侧启用模型后重试。',
                errorCode: !aiSettings?.configured ? 'ai_not_configured' : 'ai_disabled',
              }
            : t
        )
      );
      return;
    }

    // CONVERSATION-001：已持久化的轮次走服务端原地重试（POST /api/conversations/:id/retry/stream），
    // 复用已保存的用户消息，绝不重复插入问题或制造重复回复。
    const persistedConvId = turn.conversationId ?? convSnap.activeConversationId;
    if (persistedConvId && (turn.assistantMessageId || turn.userMessageId)) {
      const explicitResourceRefs = [
        ...new Set([
          ...selectedResources.map((r) => `resource:${r.id}`),
          ...mentionedRefs.map((m) => m.ref),
        ]),
      ];
      if (mentionedRefs.length > 0) {
        setMentionedRefs([]);
      }
      setSubmitting(true);
      void retryPersistedTurn(vaultId, turn, {
        input: {
          useMemory: effectiveUseMemory,
          useMcp: serverMcpExecutionEnabled && mcpToolsEnabled,
          useWeb: useWebForTurn && webAccessAllowed && !offlineLocked,
          resolveHistory: allowHistoryRetrieval,
          topicId: turn.topicId ?? activeTopicId ?? undefined,
          refs: explicitResourceRefs.length > 0 ? explicitResourceRefs.slice(0, 8) : undefined,
        },
        longTermMemoryEnabled,
        allowLongTermMemory: effectiveUseMemory,
        allowHistoryRetrieval,
        selectedResourceCount: explicitResourceRefs.length,
      })
        .catch((e) => {
          if (e instanceof ApiError && e.status === 401) setSessionExpired(true);
        })
        .finally(() => {
          setSubmitting(false);
        });
      return;
    }

    setSubmitting(true);
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'companion'
          ? {
              ...t,
              loading: true,
              draftLoading: false,
              cancelled: false,
              stage: 'routing',
              error: null,
              errorCode: null,
              modelId: aiSettings?.config?.modelId ?? t.modelId,
            }
          : t
      )
    );
    void runCompanionCall(
      turn.id,
      turn.userText,
      turn.explicitIntent,
      turn.topicId ?? activeTopicId,
      turn.topicTitle ?? activeTopicState?.title ?? null,
      Boolean(turn.ambiguityResolvedTitle)
    );
  }

  function switchToAssistAndAsk(questionText: string) {
    if (submitting) return;
    setMode('assist');
    void handleSend(questionText, 'assist');
  }

  async function saveAssistDraft(turn: AssistTurn, fallbackRawText?: string) {
    const rawText = (fallbackRawText ?? turn.draftText).trim();
    if (!rawText || turn.savingDraft || turn.savedCapture) return;
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'assist' ? { ...t, savingDraft: true, error: null } : t
      )
    );
    try {
      // 幂等防重：若上一次已建好念头但某条尝试失败，直接复用 createdCapture，绝不重复建念头
      let captureObj = turn.createdCapture;
      if (!captureObj) {
        const capRes = await api.createCapture(rawText);
        captureObj = capRes.capture;
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turn.id && t.kind === 'assist' ? { ...t, createdCapture: captureObj } : t
          )
        );
      }

      const picked = fallbackRawText
        ? []
        : turn.draftAttempts.filter((a) => a.checked && a.step.trim().length > 0);
      let addedCount = 0;
      const savedMap = new Map<string, string>();
      for (const a of picked) {
        if (a.savedAttemptId) {
          addedCount += 1;
          continue;
        }
        // 严格遵守边界：模型建议的尝试绝不直接写成用户亲自观察到的结果
        const attRes = await api.createAttempt(captureObj.id, {
          step: a.step.trim().slice(0, 500),
          state: 'todo',
          resultText: null,
          outcome: null,
          operationId: a.opId,
        });
        savedMap.set(a.opId, attRes.attempt.id);
        addedCount += 1;
      }

      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'assist'
            ? {
                ...t,
                savingDraft: false,
                createdCapture: captureObj,
                savedCapture: captureObj,
                savedAttemptsCount: addedCount,
                draftAttempts: t.draftAttempts.map((item) =>
                  savedMap.has(item.opId) ? { ...item, savedAttemptId: savedMap.get(item.opId) } : item
                ),
              }
            : t
        )
      );
      setCaptures((prev) => [captureObj, ...prev.filter((c) => c.id !== captureObj.id)]);
      void refreshRecentCaptures();
      void loadSidebar();
    } catch (e) {
      const msg = errText(e, '写入记录库失败，已保留你编辑的草案内容，重试不会重复创建已保存项。');
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'assist' ? { ...t, savingDraft: false, error: msg } : t
        )
      );
    }
  }

  async function addInlineAttempt(turn: CaptureTurn) {
    const step = turn.attemptDraft.trim();
    if (!step || !turn.capture || turn.attemptSaving) return;
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'capture'
          ? { ...t, attemptSaving: true, attemptError: null }
          : t
      )
    );
    try {
      const res = await api.createAttempt(turn.capture.id, {
        step,
        state: 'todo',
        operationId: makeOpId('chat-att'),
      });
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'capture'
            ? {
                ...t,
                attemptDraft: '',
                attemptSaving: false,
                addedAttempts: [...t.addedAttempts, res.attempt],
              }
            : t
        )
      );
      void loadSidebar();
    } catch (e) {
      const msg = errText(e, '添加行动失败，请重试。');
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'capture'
            ? { ...t, attemptSaving: false, attemptError: msg }
            : t
        )
      );
    }
  }

  function toggleAskCandidate(turnId: string, sourceKey: string) {
    setTurns((prev) =>
      prev.map((t) => {
        if (t.id !== turnId || t.kind !== 'ask') return t;
        const exists = t.selectedKeys.includes(sourceKey);
        if (exists) {
          return {
            ...t,
            preview: null,
            notice: null,
            selectedKeys: t.selectedKeys.filter((k) => k !== sourceKey),
          };
        }
        if (t.selectedKeys.length >= MAX_PICK) {
          return {
            ...t,
            notice: `每次回答最多选择 ${MAX_PICK} 条记录作为依据，请先取消几条。`,
          };
        }
        return {
          ...t,
          preview: null,
          notice: null,
          selectedKeys: [...t.selectedKeys, sourceKey],
        };
      })
    );
  }

  async function previewAndAsk(turn: AskTurn) {
    if (!turn.search || turn.selectedKeys.length === 0 || turn.previewLoading || turn.creating) return;
    setTurns((prev) =>
      prev.map((t) =>
        t.id === turn.id && t.kind === 'ask'
          ? { ...t, previewLoading: true, error: null, notice: null }
          : t
      )
    );
    try {
      const previewRes = await api.previewAsk({
        question: turn.search.question,
        keywords: (turn.search.keywords ?? []).join(' '),
        from: null,
        to: null,
        sourceKeys: turn.selectedKeys,
      });

      if (!previewRes.ai.configured || !previewRes.ai.enabled) {
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turn.id && t.kind === 'ask'
              ? {
                  ...t,
                  previewLoading: false,
                  preview: previewRes,
                  notice: previewRes.ai.configured
                    ? 'AI 模型当前已停用，请先在「AI 模型设置」中启用后再发送。'
                    : '尚未配置 AI 模型，请先去「AI 模型设置」配置；当前已为你选出相关记录。',
                }
              : t
          )
        );
        return;
      }

      if (!previewRes.coverage.withinLimit) {
        setTurns((prev) =>
          prev.map((t) =>
            t.id === turn.id && t.kind === 'ask'
              ? {
                  ...t,
                  previewLoading: false,
                  preview: previewRes,
                  notice: `已选 ${previewRes.coverage.selectedRecords}/${previewRes.coverage.maxRecords} 条（${previewRes.coverage.selectedChars}/${previewRes.coverage.maxChars} 字），超出单次上限，请减少勾选后再发送。`,
                }
              : t
          )
        );
        return;
      }

      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'ask'
            ? { ...t, previewLoading: false, creating: true, preview: previewRes }
            : t
        )
      );

      const created = await api.createAskQuery({
        question: previewRes.question,
        keywords: previewRes.keywords.join(' '),
        from: null,
        to: null,
        sourceKeys: turn.selectedKeys,
        contextToken: previewRes.contextToken,
        operationId: makeOpId('chat-ask'),
      });
      setActiveAskId(created.query.id);
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'ask'
            ? { ...t, creating: false, query: created.query }
            : t
        )
      );
      void loadSidebar();
    } catch (e) {
      const msg = errText(e, '发送失败，请重试。');
      setTurns((prev) =>
        prev.map((t) =>
          t.id === turn.id && t.kind === 'ask'
            ? { ...t, previewLoading: false, creating: false, error: msg }
            : t
        )
      );
    }
  }

  async function cancelTurnQuery(turnId: string, queryId: string) {
    try {
      const res = await api.cancelAskQuery(queryId);
      setTurns((prev) =>
        prev.map((t) => (t.id === turnId && t.kind === 'ask' ? { ...t, query: res.query } : t))
      );
    } catch {
      /* ignore */
    }
  }

  const todoAttempt = attempts.find((a) => a.state === 'todo' || a.state === 'in_progress');

  const activeCfg = aiSettings?.config ?? null;
  const aiReady = !offlineLocked && Boolean(aiSettings?.configured && aiSettings?.config?.enabled);
  const mergedModels = Array.from(
    new Set([
      ...(activeCfg?.modelId ? [activeCfg.modelId] : []),
      ...(modelsData?.models ?? []),
      ...recentModels,
    ])
  );
  const filteredModels = modelFilter.trim()
    ? mergedModels.filter((m) => m.toLowerCase().includes(modelFilter.trim().toLowerCase()))
    : mergedModels;

  const isGeneratingStoppable =
    convSnap.generating ||
    (submitting &&
      turns.some(
        (t) =>
          (t.kind === 'companion' && (t.loading || t.draftLoading)) ||
          (t.kind === 'assist' && t.loading)
      ));

  const showTopicBar =
    (topicPickerVisible ||
      Boolean(activeTopicId) ||
      mode === 'discuss' ||
      mode === 'plan' ||
      mode === 'explore') &&
    (allTopics.length > 0 || Boolean(activeTopicId));

  const handleToggleGlobalLongTermMemory = useCallback(
    (next: boolean) => {
      if (!next && submitting) {
        setInflightRevocationNote(
          '已向服务端提交关闭个人记忆：已发往模型的数据无法撤回；若当前为多轮工具（Agent）请求，服务端会在下一轮发送前复检并阻断后续未授权出站；单轮请求一旦进入传输则在下一轮对话生效。'
        );
      } else if (next) {
        setInflightRevocationNote(null);
      }
      void updateLongTermMemory(next);
    },
    [submitting, updateLongTermMemory]
  );

  const activeTopicDisplayName = activeTopicId
    ? allTopics.find((t) => t.id === activeTopicId)?.name ?? activeTopicState?.title ?? '已关联主题'
    : null;

  // 输入框 @ 实时引用检索（FTS5 驱动；刚输入 @ 未打词时提供近期念头与主题即时候选）
  useEffect(() => {
    if (!mentionAnchor) {
      setMentionHits([]);
      setMentionLoading(false);
      return;
    }
    const q = mentionAnchor.query.trim();
    if (!q) {
      const quick: Array<{ ref: string; title: string; snippet: string; badge: string }> = [
        ...allTopics.slice(0, 3).map((t) => ({
          ref: `topic:${t.id}`,
          title: t.name,
          snippet: t.exploringQuestion || `${t.memberCount} 条关联记录`,
          badge: '主题',
        })),
        ...captures.slice(0, 5).map((c) => ({
          ref: `capture:${c.id}`,
          title: c.rawText.slice(0, 36),
          snippet: c.rawText.slice(0, 72),
          badge: '念头',
        })),
      ];
      setMentionHits(quick.filter((item) => !mentionedRefs.some((m) => m.ref === item.ref)).slice(0, 6));
      setMentionActiveIdx(0);
      setMentionLoading(false);
      return;
    }

    let cancelled = false;
    setMentionLoading(true);
    const timer = window.setTimeout(() => {
      void api
        .search(q, { types: ['capture', 'attempt', 'experience', 'topic', 'resource'], limit: 6 })
        .then((res) => {
          if (cancelled) return;
          const unified = (res.unified ?? []) as SearchUnifiedHit[];
          const mapped = unified
            .map((h) => ({
              ref: `${h.entityType}:${h.id}`,
              title: h.title || h.snippet.slice(0, 36),
              snippet: h.snippet || '',
              badge: h.badge || '记录',
            }))
            .filter((item) => !mentionedRefs.some((m) => m.ref === item.ref))
            .slice(0, 7);
          setMentionHits(mapped);
          setMentionActiveIdx(0);
        })
        .catch(() => {
          if (!cancelled) setMentionHits([]);
        })
        .finally(() => {
          if (!cancelled) setMentionLoading(false);
        });
    }, 120);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [mentionAnchor, allTopics, captures, mentionedRefs]);

  function detectMentionAtCursor(nextText: string, cursorPos: number) {
    if (mode === 'capture') {
      setMentionAnchor(null);
      return;
    }
    const before = nextText.slice(0, cursorPos);
    const match = before.match(/(?:^|[\s，。；、])@([^\s@]{0,24})$/);
    if (!match) {
      setMentionAnchor(null);
      return;
    }
    const query = match[1] ?? '';
    const atStart = cursorPos - query.length - 1;
    setMentionAnchor({ start: atStart, end: cursorPos, query });
  }

  function applyMentionSelection(hit: { ref: string; title: string; badge: string }) {
    setMentionedRefs((prev) => {
      if (prev.some((m) => m.ref === hit.ref)) return prev;
      return [...prev, { ref: hit.ref, title: hit.title, badge: hit.badge }].slice(0, 6);
    });
    if (mentionAnchor) {
      const nextValue = (input.slice(0, mentionAnchor.start) + input.slice(mentionAnchor.end)).replace(/^\s+/, '');
      setInput(nextValue);
      const nextCaret = Math.min(mentionAnchor.start, nextValue.length);
      window.setTimeout(() => {
        if (textareaRef.current) {
          textareaRef.current.focus();
          textareaRef.current.setSelectionRange(nextCaret, nextCaret);
        }
      }, 10);
    }
    setMentionAnchor(null);
    setMentionHits([]);
  }

  /** DAILY-PLANNER-001：从当前轮次/对话提炼「需求拆解 + 今日时段优先级规划卡」 */
  async function proposeDailyPlanForTurn(turn: CompanionTurn) {
    if (turn.dailyPlanLoading) return;
    replaceVaultTurns(vaultId, (prev) =>
      prev.map((t) =>
        t.id === turn.id
          ? { ...t, dailyPlanLoading: true, dailyPlanError: null, dailyPlanCommitted: null }
          : t
      )
    );
    try {
      const proposal = await api.proposeDailyPlan({
        conversationId: turn.conversationId ?? convSnap.activeConversationId ?? undefined,
        userPrompt: turn.userText,
        assistantReply: turn.answer ?? undefined,
        topicId: turn.topicId ?? activeTopicId ?? undefined,
        timezone,
        useMemory: effectiveUseMemory,
      });
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turn.id
            ? { ...t, dailyPlanLoading: false, dailyPlanProposal: proposal, dailyPlanError: null }
            : t
        )
      );
    } catch (e) {
      replaceVaultTurns(vaultId, (prev) =>
        prev.map((t) =>
          t.id === turn.id
            ? { ...t, dailyPlanLoading: false, dailyPlanError: errText(e, '提炼今日时段规划失败，请重试。') }
            : t
        )
      );
    }
  }

  function handleDailyPlanCommitted(turnId: string, result: CommitDailyPlanResult) {
    replaceVaultTurns(vaultId, (prev) =>
      prev.map((t) => (t.id === turnId ? { ...t, dailyPlanCommitted: result } : t))
    );
    setTodayRefreshKey((k) => k + 1);
    void loadSidebar();
  }

  const latestCompletedCompanionTurn = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i -= 1) {
      const t = turns[i];
      if (t && t.kind === 'companion' && !t.loading && t.answer) return t;
    }
    return null;
  }, [turns]);

  const composerNode = (
    <div className={`${styles.composerCard} ${styles.mentionWrap}`} data-testid="home-unified-composer">
      {mentionAnchor && (
        <div className={styles.mentionPopover} role="listbox" aria-label="引用本地笔记或主题" data-testid="home-mention-popover">
          <div className={styles.mentionHead}>
            <span>
              {mentionAnchor.query.trim()
                ? `搜索并引用「${mentionAnchor.query.trim()}」`
                : '输入关键词实时搜索，或直接选择近期记录'}
            </span>
            <span>↑↓ 选择 · Enter 引用 · Esc 关闭</span>
          </div>
          {mentionLoading ? (
            <div style={{ padding: '6px 8px', fontSize: 12, color: 'var(--ink-3)' }}>正在检索本地笔记…</div>
          ) : mentionHits.length === 0 ? (
            <div style={{ padding: '6px 8px', fontSize: 12, color: 'var(--ink-3)' }}>
              没有找到匹配的本地记录，换个词试试。
            </div>
          ) : (
            mentionHits.map((hit, idx) => (
              <button
                key={hit.ref}
                type="button"
                role="option"
                aria-selected={idx === mentionActiveIdx}
                className={`${styles.mentionItem}${idx === mentionActiveIdx ? ' ' + styles.mentionItemActive : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyMentionSelection(hit);
                }}
              >
                <span className={styles.mentionBadge}>{hit.badge}</span>
                <span className={styles.mentionTextCol}>
                  <span className={styles.mentionTitle}>{hit.title}</span>
                  {hit.snippet && <span className={styles.mentionSnippet}>{hit.snippet}</span>}
                </span>
              </button>
            ))
          )}
        </div>
      )}

      {mentionedRefs.length > 0 && (
        <div className={styles.mentionChipRow} data-testid="home-mentioned-refs-bar">
          {mentionedRefs.map((item) => (
            <span key={item.ref} className={styles.mentionChip}>
              <span>@{item.badge}</span>
              <span>{item.title.slice(0, 22)}</span>
              <button
                type="button"
                className={styles.mentionChipRemove}
                aria-label={`移除引用 ${item.title}`}
                onClick={() => setMentionedRefs((prev) => prev.filter((m) => m.ref !== item.ref))}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
      {inflightRevocationNote && (
        <div className={styles.offlineBanner} role="status" data-testid="home-inflight-revocation-notice">
          <span>{inflightRevocationNote}</span>
          <button
            type="button"
            className={styles.ghostActionBtn}
            onClick={() => setInflightRevocationNote(null)}
          >
            知道了
          </button>
        </div>
      )}

      {memorySettingMeta.confirmationState === 'failed' && memorySettingMeta.error && (
        <div className={styles.memorySyncErrBanner} role="alert" data-testid="home-memory-sync-error">
          <span>{memorySettingMeta.error}</span>
          <button
            type="button"
            className={styles.ghostActionBtn}
            onClick={() => void memorySettingMeta.refresh()}
          >
            重新核实
          </button>
        </div>
      )}
      {workspace.mode === 'desktop' &&
        (runtimeStatus.hasActiveError ||
          runtimeStatus.kind === 'starting' ||
          runtimeStatus.kind === 'stopping') && (
          <div className={styles.offlineBanner} role="status" data-testid="home-desktop-core-banner">
            <span>
              {runtimeStatus.kind === 'starting'
                ? '本地核心正在启动，就绪后即可保存念头（当前输入会自动保留草稿）。'
                : runtimeStatus.kind === 'stopping'
                  ? '本地核心正在安全关闭，请稍候。'
                  : `${runtimeStatus.topbarLabel}：暂时无法写入本地记录，请先检查工作空间状态。`}
            </span>
            <Link to="/workspace" className={styles.botLink} style={{ marginLeft: 8, whiteSpace: 'nowrap' }}>
              查看工作空间 →
            </Link>
          </div>
        )}

      {!isOnline && !offlineLocked && (
        <div className={styles.offlineBanner} role="status" data-testid="home-offline-banner">
          <span>网络连接已中断。你输入的内容会保留在本地，可切到「直记念头」离线暂存或恢复网络后重试。</span>
        </div>
      )}

      {sessionExpired && (
        <div style={{ padding: '0 4px 6px' }}>
          <SessionReauthBanner
            defaultUsername={sessionUsername}
            onRestored={(username) => {
              setSessionUsername(username);
              setSessionExpired(false);
              void loadSidebar();
            }}
            onDismiss={() => setSessionExpired(false)}
          />
        </div>
      )}

      {restoredDraftNotice && input.trim().length > 0 && (
        <div className="v2-draftBanner" role="status">
          <span>已自动恢复你上次尚未发送的输入草稿。</span>
          <button
            type="button"
            className="v2-miniBtn"
            onClick={() => {
              setInput('');
              clearDraft(vaultId, 'home-composer');
              setRestoredDraftNotice(false);
            }}
          >
            放弃草稿
          </button>
        </div>
      )}

      <textarea
        ref={textareaRef}
        className={`${styles.textarea} capture-input`}
        data-testid="home-composer-textarea"
        data-mode={mode}
        value={input}
        onChange={(e) => {
          const val = e.target.value;
          setInput(val);
          detectMentionAtCursor(val, e.target.selectionStart ?? val.length);
        }}
        onKeyDown={(e) => {
          const composing = e.nativeEvent.isComposing || e.keyCode === 229;
          if (mentionAnchor && !composing) {
            if (e.key === 'Escape') {
              e.preventDefault();
              setMentionAnchor(null);
              return;
            }
            if (e.key === 'ArrowDown' && mentionHits.length > 0) {
              e.preventDefault();
              setMentionActiveIdx((i) => (i + 1) % mentionHits.length);
              return;
            }
            if (e.key === 'ArrowUp' && mentionHits.length > 0) {
              e.preventDefault();
              setMentionActiveIdx((i) => (i - 1 + mentionHits.length) % mentionHits.length);
              return;
            }
            if (e.key === 'Enter' && !e.shiftKey && mentionHits[mentionActiveIdx]) {
              e.preventDefault();
              applyMentionSelection(mentionHits[mentionActiveIdx]!);
              return;
            }
          }
          if (e.key === 'Enter' && !e.shiftKey && !composing) {
            e.preventDefault();
            void handleSend();
          }
        }}
        placeholder={
          mode === 'capture'
            ? '直记念头：不经过模型，写完回车直接保存到本地记录库…'
            : mode === 'companion'
              ? explicitIntent
                ? `已指定「${COMPANION_INTENT_LABEL[explicitIntent]}」：自然写下你的想法、目标或问题（输入 @ 可引用本地笔记）…`
                : activeTopicState
                  ? `围绕主题「${activeTopicState.title}」继续交流、拆解需求或安排时段（输入 @ 可引用笔记）…`
                  : '随便聊聊今天要做的事、想拆解的需求或卡点（输入 @ 可引用任意本地笔记）…'
              : mode === 'assist'
                ? '向 AI 提问任何问题，或聊聊想法与刚试过的做法…'
                : mode === 'explore'
                  ? '外部探索：用自然语言寻找开源项目、研究技术方案或查找文献…'
                  : mode === 'discuss'
                    ? activeTopicState
                      ? `围绕主题「${activeTopicState.title}」继续讨论（服务端已恢复主题状态）…`
                      : '上下文对话：结合你的个人记忆与历史记录自然对话…'
                    : mode === 'plan'
                      ? 'AI 共同规划：说说你想推进的目标或限制，生成可编辑步骤草案…'
                      : mode === 'practice'
                        ? '记录一次真实行动：例如「今天调试了串口通信，调整波特率后正常收发」（无 AI 也可保存）…'
                        : '问我的记录：输入你想检索并勾选依据回答的问题…'
        }
        aria-label={`${MODE_LABEL[mode]}输入框`}
        maxLength={4000}
        rows={2}
      />

      {mode === 'explore' && (
        <div className={styles.exploreFocusBar} data-testid="home-explore-focus-bar">
          <span>研究侧重（可选）：</span>
          {(
            [
              { value: 'auto', label: '自动识别' },
              { value: 'general', label: EXPLORE_MODE_LABEL.general },
              { value: 'github', label: EXPLORE_MODE_LABEL.github },
              { value: 'academic', label: EXPLORE_MODE_LABEL.academic },
              { value: 'personalized', label: EXPLORE_MODE_LABEL.personalized },
            ] as const
          ).map((opt) => {
            const active = exploreFocusMode === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                className={`${styles.exploreFocusChip}${active ? ' ' + styles.exploreFocusChipActive : ''}`}
                aria-pressed={active}
                data-testid={`home-explore-focus-${opt.value}`}
                onClick={() => {
                  // P0-01C：研究模式与个人上下文开关保持独立，绝不因点击个性化模式而静默开启个人上下文
                  setExploreFocusMode(opt.value);
                }}
              >
                {opt.label}
              </button>
            );
          })}
          {exploreFocusMode === 'personalized' && (!longTermMemoryEnabled || !useMemoryForTurn) && (
            <span
              style={{ fontSize: 11.5, color: 'var(--ink-3)', width: '100%' }}
              data-testid="home-explore-personalized-privacy-note"
            >
              {!longTermMemoryEnabled
                ? '账户级个人记忆已全局关闭：保留个性化研究侧重，但不会发送任何个人记忆（以服务端裁决为准）。'
                : '个人上下文开关已关闭：不会因个性化模式静默开启个人上下文，本次不发送个人记忆。'}
            </span>
          )}
        </div>
      )}

      {showTopicBar && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
            padding: '0 4px 6px',
            fontSize: 12,
            color: 'var(--ink-3)',
          }}
          data-testid="home-topic-context-bar"
        >
          <MacSelect
            compact
            value={activeTopicId ?? ''}
            ariaLabel="选择主题上下文"
            testId="home-topic-context-select"
            onChange={(val) => changeActiveTopic(val || null)}
            options={[
              { value: '', label: '范围：全库上下文' },
              ...allTopics.map((t) => ({ value: t.id, label: `主题：${t.name}` })),
            ]}
          />
          {activeTopicState ? (
            <>
              <span data-testid="home-topic-context-summary">
                已恢复主题状态
                {activeTopicState.latestPlan
                  ? ` · 计划《${activeTopicState.latestPlan.title}》已完成 ${
                      activeTopicState.latestPlan.steps.filter((s) => s.status === 'done').length
                    }/${activeTopicState.latestPlan.steps.length} 步`
                  : ''}
                {activeTopicState.openQuestions.length > 0
                  ? ` · ${activeTopicState.openQuestions.length} 个未解问题`
                  : ''}
              </span>
              <Link
                to={`/topics/${encodeURIComponent(activeTopicState.topicId)}`}
                className={styles.botLink}
                data-testid="home-topic-context-open"
              >
                打开主题 →
              </Link>
              <button
                type="button"
                className={styles.ghostActionBtn}
                onClick={() => {
                  changeActiveTopic(null);
                  setTopicPickerVisible(false);
                }}
                data-testid="home-topic-context-clear"
              >
                退出主题
              </button>
            </>
          ) : (
            mode === 'companion' && (
              <button
                type="button"
                className={styles.ghostActionBtn}
                onClick={() => setTopicPickerVisible(false)}
              >
                收起
              </button>
            )
          )}
        </div>
      )}

      {mode === 'practice' && (allTopics.length > 0 || recentPlans.length > 0) && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            flexWrap: 'wrap',
            padding: '0 4px 6px',
            fontSize: 12,
          }}
          data-testid="home-practice-optional-links"
        >
          {allTopics.length > 0 && (
            <MacSelect
              compact
              value={practiceTopicId}
              ariaLabel="可选关联主题"
              onChange={(val) => setPracticeTopicId(val)}
              options={[
                { value: '', label: '不关联主题（可选）' },
                ...allTopics.map((t) => ({ value: t.id, label: `主题：${t.name}` })),
              ]}
            />
          )}
          {recentPlans.length > 0 && (
            <MacSelect
              compact
              value={practicePlanStepKey}
              ariaLabel="可选关联计划步骤"
              onChange={(val) => setPracticePlanStepKey(val)}
              options={[
                { value: '', label: '不关联计划步骤（可选）' },
                ...recentPlans.flatMap((p) =>
                  p.content.steps.map((s) => ({
                    value: `${p.id}::${s.id}`,
                    label: `${p.content.title.slice(0, 10)} · ${s.title.slice(0, 18)}`,
                  }))
                ),
              ]}
            />
          )}
        </div>
      )}

      {selectedResources.length > 0 && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            flexWrap: 'wrap',
            padding: '2px 4px 6px',
            fontSize: 12,
          }}
          data-testid="home-selected-resources-bar"
        >
          <span style={{ color: 'var(--ink-3)' }}>参考资料：</span>
          {selectedResources.map((res) => (
            <span
              key={res.id}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '2px 8px',
                borderRadius: 'var(--r-pill)',
                background: 'var(--accent-soft)',
                color: 'var(--ink)',
              }}
              data-testid={`home-selected-resource-chip-${res.id}`}
            >
              <Link
                to={`/resource/${encodeURIComponent(res.id)}`}
                style={{ color: 'inherit', textDecoration: 'none' }}
              >
                {RESOURCE_TYPE_LABEL[res.resourceType]} · {res.title.slice(0, 24)}
              </Link>
              <button
                type="button"
                aria-label={`移除资料 ${res.title}`}
                onClick={() =>
                  setSelectedResources((prev) => prev.filter((item) => item.id !== res.id))
                }
                style={{
                  border: 0,
                  background: 'transparent',
                  color: 'var(--ink-3)',
                  cursor: 'pointer',
                  padding: '0 2px',
                  fontSize: 13,
                }}
              >
                ×
              </button>
            </span>
          ))}
          {activeTopicId && (
            <button
              type="button"
              className={styles.ghostActionBtn}
              disabled={linkingSelectedResources}
              onClick={() => void linkSelectedResourcesToTopic(activeTopicId)}
              data-testid="home-link-resources-to-topic-btn"
            >
              {linkingSelectedResources ? '关联中…' : '将所选资料关联到当前主题'}
            </button>
          )}
          {!activeTopicId && allTopics.length > 0 && (
            <MacSelect
              compact
              value=""
              ariaLabel="将所选资料关联到已有主题"
              testId="home-link-resources-topic-select"
              placeholder="将资料关联到已有主题…"
              onChange={(val) => {
                if (val) void linkSelectedResourcesToTopic(val);
              }}
              options={[
                { value: '', label: '将资料关联到已有主题…' },
                ...allTopics.map((t) => ({ value: t.id, label: t.name })),
              ]}
            />
          )}
        </div>
      )}

      {homeResourceNotice && (
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            padding: '4px 8px',
            marginBottom: 4,
            borderRadius: 'var(--r-1)',
            background: 'var(--sunk)',
            fontSize: 12,
            color: 'var(--ink-2)',
          }}
          role="status"
          data-testid="home-resource-notice"
        >
          <span>{homeResourceNotice.text}</span>
          <span style={{ display: 'inline-flex', gap: 10, alignItems: 'center' }}>
            {homeResourceNotice.to && (
              <Link to={homeResourceNotice.to} className={styles.botLink}>
                前往查看 →
              </Link>
            )}
            <button
              type="button"
              onClick={() => setHomeResourceNotice(null)}
              style={{ border: 0, background: 'transparent', color: 'var(--ink-3)', cursor: 'pointer' }}
            >
              关闭
            </button>
          </span>
        </div>
      )}

      <div className={styles.composerBar}>
        <div className={styles.leftControls}>
          <div className={styles.popWrap} ref={plusMenuRef}>
            <button
              type="button"
              className={styles.plusCircleBtn}
              aria-label="附加资料、主题或指定意图"
              aria-expanded={plusMenuOpen}
              title="关联主题、选择资料或指定对话意图"
              data-testid="home-plus-trigger"
              onClick={() => {
                setPlusMenuOpen((v) => !v);
                setModeMenuOpen(false);
                setModelPopOpen(false);
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>

            {plusMenuOpen && (
              <div className={styles.smallMenu} role="menu" aria-label="输入增强与辅助选项" data-testid="home-plus-menu">
                <span className={styles.menuGroupLabel}>上下文与资料</span>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.smallMenuItem}
                  data-testid="home-menu-pick-topic"
                  onClick={() => {
                    if (mode === 'capture') selectMode('companion');
                    setTopicPickerVisible(true);
                    setPlusMenuOpen(false);
                  }}
                >
                  <span>
                    {activeTopicState ? `切换或退出主题（当前：${activeTopicState.title.slice(0, 12)}）` : '关联或恢复已有主题'}
                    <span className={styles.smallMenuSub}>当前主题信息：计划进度、行动与未解问题（关记忆时不含已确认决定）</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.smallMenuItem}
                  data-testid="home-menu-pick-resource"
                  onClick={() => {
                    setPlusMenuOpen(false);
                    setResourcePickerOpen(true);
                  }}
                >
                  <span>
                    {selectedResources.length > 0
                      ? `管理主动选中资料（已选 ${selectedResources.length} 份）`
                      : '主动选择或上传资料'}
                    <span className={styles.smallMenuSub}>用户显式选中的 PDF、网页或文摘，仅你选中时发送</span>
                  </span>
                </button>
                {longTermMemoryEnabled ? (
                  <button
                    type="button"
                    role="menuitem"
                    className={styles.smallMenuItem}
                    data-testid="home-menu-memory-toggle"
                    onClick={() => {
                      setUseMemoryForTurn((v) => !v);
                      setPlusMenuOpen(false);
                    }}
                  >
                    <span>
                      本轮个人记忆授权：{useMemoryForTurn ? '开启' : '已关闭'}
                      <span className={styles.smallMenuSub}>仅控制个人记忆与主题已确认决定；不影响当前会话、历史检索与主动资料</span>
                    </span>
                  </button>
                ) : (
                  <Link
                    to="/memories"
                    role="menuitem"
                    className={styles.smallMenuItem}
                    onClick={() => setPlusMenuOpen(false)}
                  >
                    <span>
                      个人记忆：已全局关闭（前往管理） →
                      <span className={styles.smallMenuSub}>服务端按请求强制拦截，本轮不发送任何个人记忆</span>
                    </span>
                  </Link>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className={styles.smallMenuItem}
                  data-testid="home-menu-history-toggle"
                  onClick={() => {
                    setAllowHistoryRetrieval((v) => !v);
                    setPlusMenuOpen(false);
                  }}
                >
                  <span>
                    历史对话检索与指代：{allowHistoryRetrieval ? '允许（按场景）' : '本轮已关闭'}
                    <span className={styles.smallMenuSub}>
                      控制本轮是否允许解析「继续/上次」历史对话指代（默认开启，不强制每轮配置）
                    </span>
                  </span>
                </button>

                <div className={styles.menuDivider} />
                <span className={styles.menuGroupLabel}>主动指定方向（可选，直接说也可自动识别）</span>
                {(
                  [
                    { intent: null, label: '自然交流（自动理解）', sub: '普通聊天不自动扩大到完整主题记录；由系统按需识别意图' },
                    { intent: 'discuss' as CompanionIntent, label: '上下文讨论', sub: '显式结合当前主题业务状态与历史记录深入讨论' },
                    { intent: 'plan' as CompanionIntent, label: '共同规划', sub: '围绕目标生成可编辑步骤草案' },
                    { intent: 'recall' as CompanionIntent, label: '问记录', sub: '检索真实历史念头、行动与经验' },
                    { intent: 'research' as CompanionIntent, label: '外部探索', sub: '查找开源仓库、文献与外部资料' },
                    { intent: 'schedule' as CompanionIntent, label: '日程协调', sub: '结合空闲时段提供排期建议' },
                  ] as const
                ).map((opt) => {
                  const active = mode === 'companion' && explicitIntent === opt.intent;
                  return (
                    <button
                      key={opt.intent ?? 'auto'}
                      type="button"
                      role="menuitem"
                      className={`${styles.smallMenuItem}${active ? ' ' + styles.smallMenuItemActive : ''}`}
                      data-testid={`home-menu-intent-${opt.intent ?? 'auto'}`}
                      onClick={() => {
                        selectMode('companion');
                        setExplicitIntent(opt.intent);
                        setPlusMenuOpen(false);
                        textareaRef.current?.focus();
                      }}
                    >
                      <span>
                        {opt.label}
                        <span className={styles.smallMenuSub}>{opt.sub}</span>
                      </span>
                      {active && <span style={{ color: 'var(--accent)' }}>✓</span>}
                    </button>
                  );
                })}
                <button
                  type="button"
                  role="menuitem"
                  className={`${styles.smallMenuItem}${mode === 'practice' ? ' ' + styles.smallMenuItemActive : ''}`}
                  data-testid="home-menu-mode-practice"
                  onClick={() => {
                    selectMode('practice');
                    setPlusMenuOpen(false);
                    textareaRef.current?.focus();
                  }}
                >
                  <span>
                    记录真实行动
                    <span className={styles.smallMenuSub}>直接保存行动与观察（无 AI 也可保存）</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={`${styles.smallMenuItem}${mode === 'ask' ? ' ' + styles.smallMenuItemActive : ''}`}
                  data-testid="home-menu-mode-ask"
                  onClick={() => {
                    selectMode('ask');
                    setPlusMenuOpen(false);
                    textareaRef.current?.focus();
                  }}
                >
                  <span>
                    手动勾选依据问记录
                    <span className={styles.smallMenuSub}>先检索并逐条勾选记录范围再生成答案</span>
                  </span>
                </button>
                {todoAttempt && (
                  <Link
                    to={'/attempt/' + todoAttempt.id}
                    role="menuitem"
                    className={styles.smallMenuItem}
                    onClick={() => setPlusMenuOpen(false)}
                  >
                    <span>
                      继续待办行动
                      <span className={styles.smallMenuSub}>{todoAttempt.step.slice(0, 18)}</span>
                    </span>
                  </Link>
                )}

                <div className={styles.menuDivider} />
                <span className={styles.menuGroupLabel}>独立工作台</span>
                <Link
                  to="/plans"
                  role="menuitem"
                  className={styles.smallMenuItem}
                  onClick={() => setPlusMenuOpen(false)}
                >
                  <span>规划与草案工作台 →</span>
                </Link>
                <Link
                  to="/research"
                  role="menuitem"
                  className={styles.smallMenuItem}
                  onClick={() => setPlusMenuOpen(false)}
                >
                  <span>外部探索与研究记录 →</span>
                </Link>
                <Link
                  to="/resources"
                  role="menuitem"
                  className={styles.smallMenuItem}
                  onClick={() => setPlusMenuOpen(false)}
                >
                  <span>个人资料库 →</span>
                </Link>
              </div>
            )}
          </div>

          <button
            type="button"
            className={`${styles.quickCaptureChip}${mode === 'capture' ? ' ' + styles.quickCaptureChipActive : ''}`}
            aria-pressed={mode === 'capture'}
            data-testid="home-quick-capture-toggle"
            title={
              mode === 'capture'
                ? '当前为直记念头模式（不调用任何 AI，回车立即保存）；再次点击返回统一对话'
                : '切换到直记念头（不调用 AI，毫秒级直接保存）'
            }
            onClick={() => {
              if (mode === 'capture') {
                selectMode('companion');
              } else {
                selectMode('capture');
              }
              textareaRef.current?.focus();
            }}
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
            </svg>
            <span>{mode === 'capture' ? '直记念头 · 免 AI' : '直记念头'}</span>
          </button>

          {mode === 'companion' && explicitIntent && (
            <span className={styles.intentTagChip} data-testid="home-explicit-intent-chip">
              <span>{COMPANION_INTENT_LABEL[explicitIntent]}</span>
              <button
                type="button"
                aria-label="取消指定意图，恢复自动理解"
                onClick={() => setExplicitIntent(null)}
              >
                ×
              </button>
            </span>
          )}

          {mode !== 'companion' && mode !== 'capture' && (
            <div className={styles.popWrap} ref={modeMenuRef}>
              <span className={styles.intentTagChip} data-testid="home-mode-trigger">
                <span>{MODE_LABEL[mode]}</span>
                <button
                  type="button"
                  aria-label="返回统一对话"
                  onClick={() => selectMode('companion')}
                >
                  ×
                </button>
              </span>
            </div>
          )}

          {(mode === 'assist' || mode === 'discuss' || mode === 'plan') && (
            <button
              type="button"
              className={styles.ghostSelectBtn}
              onClick={() => setResourcePickerOpen(true)}
              data-testid="home-resource-picker-btn"
              title="选择已有资料或上传新资料参与讨论"
            >
              <span className={styles.modeLabelText}>
                {selectedResources.length > 0 ? `资料（${selectedResources.length}）` : '+ 资料'}
              </span>
            </button>
          )}

          {(mode === 'companion' || mode === 'discuss' || mode === 'plan' || mode === 'explore') && (
            longTermMemoryEnabled ? (
              <button
                type="button"
                className={styles.ghostSelectBtn}
                onClick={() => setUseMemoryForTurn((v) => !v)}
                aria-pressed={useMemoryForTurn}
                data-testid="home-memory-toggle"
                title={
                  useMemoryForTurn
                    ? '当前已授权使用个人记忆（含主题已确认决定）；点击可为本轮关闭（不影响当前会话、主题业务进度、历史记录检索与主动选中资料）'
                    : '本轮已关闭个人记忆（发送 useMemory=false，服务端拦截所有个人记忆与主题已确认决定）；点击重新开启'
                }
              >
                <span className={styles.modeLabelText}>
                  {mode === 'explore'
                    ? useMemoryForTurn
                      ? '结合个人记忆：开'
                      : '结合个人记忆：关'
                    : useMemoryForTurn
                      ? '个人记忆：开'
                      : '个人记忆：关'}
                </span>
              </button>
            ) : (
              <Link
                to="/memories"
                className={styles.ghostSelectBtn}
                data-testid="home-memory-global-off"
                title="个人记忆已在全局关闭，服务端会按请求拒绝发送任何个人记忆；点击前往管理"
              >
                <span className={styles.modeLabelText}>个人记忆：全局关闭</span>
              </Link>
            )
          )}

          {(mode === 'companion' || mode === 'discuss' || mode === 'plan') && (
            <button
              type="button"
              className={styles.ghostSelectBtn}
              onClick={() => void handleToggleWebForTurn()}
              disabled={offlineLocked || webToggleBusy}
              aria-pressed={useWebForTurn && webAccessAllowed}
              data-testid="home-web-toggle"
              style={
                useWebForTurn && webAccessAllowed
                  ? {
                      borderColor: 'var(--accent, #2563eb)',
                      color: 'var(--accent, #2563eb)',
                      background: 'var(--accent-soft, rgba(37, 99, 235, 0.08))',
                    }
                  : undefined
              }
              title={
                offlineLocked
                  ? '当前处于严格离线模式（offlineOnly），无法联网搜索'
                  : useWebForTurn && webAccessAllowed
                    ? '本轮已开启实时联网搜索与网页正文读取（提问含网址将自动读取正文）；点击关闭'
                    : '点击为本轮开启实时联网搜索与网页读取（如全局 L3 未开会自动开启）'
              }
            >
              <span className={styles.modeLabelText}>
                {offlineLocked
                  ? '联网：离线锁定'
                  : webToggleBusy
                    ? '联网：开启中…'
                    : useWebForTurn && webAccessAllowed
                      ? '联网：开'
                      : '联网：关'}
              </span>
            </button>
          )}
        </div>

        <div className={styles.sendSide}>
          {mode !== 'capture' && mode !== 'practice' && (
            <div className={styles.privacyWrap} ref={privacyPopRef}>
              <button
                type="button"
                className={`${styles.privacyTrigger} ${
                  memorySettingMeta.confirmationState === 'failed'
                    ? styles.contextStatusErr
                    : activeTopicDisplayName || selectedResources.length > 0
                      ? styles.privacyTriggerActive
                      : ''
                }`}
                onClick={() => setPrivacyPopOpen((v) => !v)}
                aria-expanded={privacyPopOpen}
                aria-label="查看本轮上下文与隐私授权状态"
                title="点击查看本轮个人记忆、历史对话、主题与主动资料授权透明状态"
                data-testid="home-context-privacy-pill"
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 3l7 3v6c0 5-3.5 8.5-7 9.8C8.5 20.5 5 17 5 12V6l7-3z" />
                </svg>
                {(activeTopicDisplayName || selectedResources.length > 0) && (
                  <span className={styles.privacyBadgeText}>
                    {[
                      activeTopicDisplayName ? '主题' : null,
                      selectedResources.length > 0 ? `${selectedResources.length}资料` : null,
                    ]
                      .filter(Boolean)
                      .join('·')}
                  </span>
                )}
              </button>

              {privacyPopOpen && (
                <div
                  className={styles.privacyPopover}
                  role="dialog"
                  aria-label="上下文与隐私授权透明明细"
                  data-testid="home-context-status-strip"
                >
                  <div className={styles.privacyPopTitle}>本轮出站上下文授权</div>
                  <div
                    className={`${styles.contextStatusItem} ${
                      memorySettingMeta.confirmationState === 'failed'
                        ? styles.contextStatusErr
                        : memorySettingMeta.confirmationState === 'pending_confirm' ||
                            memorySettingMeta.confirmationState === 'unverified'
                          ? styles.contextStatusWarn
                          : ''
                    }`}
                    data-testid="home-context-status-memory"
                  >
                    个人记忆：
                    {!longTermMemoryEnabled
                      ? memorySettingMeta.confirmationState === 'pending_confirm'
                        ? '关闭中（待后端确认）'
                        : '全局已关闭'
                      : useMemoryForTurn
                        ? memorySettingMeta.confirmationState === 'unverified'
                          ? '开启（待后端核实）'
                          : '允许'
                        : '本轮已关'}
                  </div>
                  <div className={styles.contextStatusItem} data-testid="home-context-status-history">
                    历史对话检索：{allowHistoryRetrieval ? '按场景允许' : '本轮已关'}
                  </div>
                  <div className={styles.contextStatusItem} data-testid="home-context-status-topic">
                    主题上下文：{activeTopicDisplayName ? `已启用「${activeTopicDisplayName.slice(0, 18)}」` : '未启用'}
                  </div>
                  <div className={styles.contextStatusItem} data-testid="home-context-status-sources">
                    主动来源：{selectedResources.length > 0 ? `已选 ${selectedResources.length} 份资料` : '未选择'}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className={styles.modelPickerWrap} ref={modelPickerRef}>
            <button
              type="button"
              className={styles.modelTrigger}
              onClick={toggleModelPopover}
              aria-expanded={modelPopOpen}
              aria-haspopup="dialog"
              aria-label="选择大模型"
              data-testid="home-model-trigger"
              title={
                activeCfg
                  ? `${activeCfg.name} · ${activeCfg.modelId}${activeCfg.enabled ? '' : '（已停用）'}`
                  : '尚未配置大模型，点击配置或选择'
              }
            >
              <span className={styles.modelName}>
                {activeCfg
                  ? `${activeCfg.modelId}${activeCfg.enabled ? '' : '（停用）'}`
                  : '未配置模型'}
              </span>
              <span className={styles.chevSmall} aria-hidden="true">
                ⌄
              </span>
            </button>

            {modelPopOpen && (
              <div className={styles.modelPopover} role="dialog" aria-label="选择大模型" data-testid="home-model-popover">
                <div className={styles.modelPopHead}>
                  <span className={styles.modelPopTitle}>
                    {activeCfg ? `${activeCfg.name} · 模型` : '尚未配置大模型'}
                  </span>
                  <div className={styles.modelPopActions}>
                    {activeCfg && (
                      <>
                        <button
                          type="button"
                          className={styles.modelMiniBtn}
                          disabled={switchingModel}
                          onClick={() => void switchModelId(activeCfg.modelId, !activeCfg.enabled)}
                        >
                          {activeCfg.enabled ? '停用' : '启用'}
                        </button>
                        <button
                          type="button"
                          className={styles.modelMiniBtn}
                          disabled={modelsLoading}
                          onClick={() => void refreshAvailableModels()}
                        >
                          {modelsLoading ? '刷新中…' : '刷新'}
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {!activeCfg ? (
                  <>
                    <p className="v2-groupNote">
                      尚未配置 AI 模型时，你随时可使用「直记念头」快速记录；填入一次地址与密钥后即可开启统一 AI 伙伴。
                    </p>
                    <Link to="/settings?section=ai" className={styles.botLink} onClick={() => setModelPopOpen(false)}>
                      去配置 AI 模型与工具 →
                    </Link>
                  </>
                ) : (
                  <>
                    {mergedModels.length > 5 && (
                      <input
                        className={styles.modelFilterInput}
                        value={modelFilter}
                        onChange={(e) => setModelFilter(e.target.value)}
                        placeholder="筛选可用模型…"
                        aria-label="筛选大模型"
                      />
                    )}

                    <div className={styles.modelList}>
                      {filteredModels.length === 0 ? (
                        <p className="v2-groupNote" style={{ padding: '4px 6px' }}>
                          没有匹配的模型，可在下方直接输入 Model ID。
                        </p>
                      ) : (
                        filteredModels.map((m) => {
                          const selected = m === activeCfg.modelId;
                          return (
                            <button
                              key={m}
                              type="button"
                              className={`${styles.modelOption}${selected ? ' ' + styles.modelOptionActive : ''}`}
                              disabled={switchingModel}
                              data-testid={`home-model-option-${m}`}
                              onClick={() => void switchModelId(m)}
                            >
                              <span className={styles.modelOptionId}>{m}</span>
                              {selected && (
                                <span style={{ color: 'var(--accent)', fontSize: 12 }} aria-label="当前使用">
                                  ✓
                                </span>
                              )}
                            </button>
                          );
                        })
                      )}
                    </div>

                    <div className={styles.modelCustomRow}>
                      <input
                        className={styles.modelCustomInput}
                        value={customModelId}
                        onChange={(e) => setCustomModelId(e.target.value)}
                        onKeyDown={(e) => {
                          const composing = e.nativeEvent.isComposing || e.keyCode === 229;
                          if (e.key === 'Enter' && !composing && customModelId.trim()) {
                            e.preventDefault();
                            void switchModelId(customModelId);
                          }
                        }}
                        placeholder="输入自定义 Model ID…"
                        aria-label="输入自定义 Model ID"
                        data-testid="home-model-custom-input"
                        maxLength={120}
                      />
                      <button
                        type="button"
                        className={styles.modelMiniBtn}
                        disabled={switchingModel || !customModelId.trim()}
                        data-testid="home-model-custom-apply"
                        onClick={() => void switchModelId(customModelId)}
                      >
                        切换
                      </button>
                    </div>

                    {modelsData?.note && (
                      <p className="v2-groupNote" style={{ fontSize: 11 }}>
                        {modelsData.note}
                      </p>
                    )}
                    {modelError && (
                      <p style={{ margin: 0, fontSize: 11.5, color: 'var(--st-fail)' }}>{modelError}</p>
                    )}

                    <div className={styles.modelPopFoot}>
                      <span>{activeCfg.enabled ? '模型已就绪' : '当前已停用'}</span>
                      <Link to="/settings?section=ai" className={styles.botLink} onClick={() => setModelPopOpen(false)}>
                        模型、记忆与工具设置 →
                      </Link>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>

          {isGeneratingStoppable ? (
            <button
              type="button"
              className={styles.sendBtn}
              onClick={stopAssistGeneration}
              aria-label="停止生成"
              title="停止生成"
              data-testid="home-stop-btn"
            >
              <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
                <rect x="1.5" y="1.5" width="9" height="9" rx="2" />
              </svg>
            </button>
          ) : (
            <button
              type="button"
              className={styles.sendBtn}
              onClick={() => void handleSend()}
              disabled={submitting || !input.trim()}
              aria-label={`发送（${MODE_LABEL[mode]}）`}
              title={mode === 'capture' ? '直接保存念头（不经 AI）' : '发送'}
              data-testid="home-send-btn"
            >
              {submitting ? (
                <Spinner size={15} hideLabel />
              ) : (
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 19V5" />
                  <path d="m5 12 7-7 7 7" />
                </svg>
              )}
            </button>
          )}
        </div>
      </div>

      {(mode === 'companion' || mode === 'discuss' || mode === 'plan') && pendingCandidateBanner && (
        <div style={{ padding: '0 6px 6px' }} data-testid="home-pending-candidate-wrap">
          <MemorySuggestionBanner
            candidateMemory={pendingCandidateBanner}
            promptText="有一条待你确认的候选记忆建议（确认后才会进入个人记忆上下文）"
            onSaved={() => {
              setDismissedPendingCandIds((prev) => new Set(prev).add(pendingCandidateBanner.id));
              setPendingCandidateBanner(null);
            }}
            onRejected={() => {
              setDismissedPendingCandIds((prev) => new Set(prev).add(pendingCandidateBanner.id));
              setPendingCandidateBanner(null);
            }}
            onDismiss={() => {
              setDismissedPendingCandIds((prev) => new Set(prev).add(pendingCandidateBanner.id));
              setPendingCandidateBanner(null);
            }}
          />
        </div>
      )}
    </div>
  );

  const BUCKET_SHORT_LABEL: Record<TimeBucket, string> = {
    morning: '上午',
    afternoon: '下午',
    evening: '晚上',
    later: '待定',
  };

  async function handleToggleTodayTodo(todo: TodayTodoItem) {
    if (togglingTodoIds[todo.id]) return;
    const nextCompleted = !Boolean(todo.completed);
    const nextState = nextCompleted ? 'done' : 'todo';
    const nextRevision = (todo.revision ?? 1) + 1;

    setTogglingTodoIds((prev) => ({ ...prev, [todo.id]: true }));
    // 0ms 乐观更新：原地立即打勾 + 文字删除线划去（或取消划去），位置保持稳定不乱跳
    setTodayOverview((prev) => {
      if (!prev) return prev;
      const patchItem = (item: TodayTodoItem): TodayTodoItem =>
        item.id === todo.id
          ? { ...item, completed: nextCompleted, state: nextState, revision: nextRevision }
          : item;
      const nextTodos = prev.todos.map(patchItem);
      const nextBuckets: TodayOverview['buckets'] = {
        morning: prev.buckets.morning.map(patchItem),
        afternoon: prev.buckets.afternoon.map(patchItem),
        evening: prev.buckets.evening.map(patchItem),
        later: prev.buckets.later.map(patchItem),
      };
      const openOnly = nextTodos.filter((t) => !t.completed);
      return {
        ...prev,
        todos: nextTodos,
        buckets: nextBuckets,
        counts: {
          ...prev.counts,
          todos: openOnly.length,
          p0Todos: openOnly.filter((t) => t.priority === 'P0').length,
          completedToday: nextTodos.length - openOnly.length,
        },
      };
    });

    try {
      const currentRevision =
        typeof todo.revision === 'number'
          ? todo.revision
          : (await api.getAttempt(todo.id)).attempt.revision;
      await api.updateAttempt(todo.id, {
        state: nextState,
        revision: currentRevision,
        futureScheduleAction: 'keep',
      });
      if (nextCompleted) {
        const title = todo.cleanTitle.length > 20 ? `${todo.cleanTitle.slice(0, 20)}…` : todo.cleanTitle;
        setRecentCompletedTodo({ id: todo.id, title });
      } else {
        setRecentCompletedTodo((prev) => (prev?.id === todo.id ? null : prev));
      }
      const fresh = await api.getTodayOverview(timezone).catch(() => null);
      if (fresh) setTodayOverview(fresh);
      setTodayRefreshKey((k) => k + 1);
    } catch {
      const fresh = await api.getTodayOverview(timezone).catch(() => null);
      if (fresh) setTodayOverview(fresh);
    } finally {
      setTogglingTodoIds((prev) => {
        const next = { ...prev };
        delete next[todo.id];
        return next;
      });
    }
  }

  async function handleAddQuickTodayTodo() {
    const clean = quickTodoText.trim();
    if (!clean || quickTodoBusy) return;
    setQuickTodoBusy(true);
    try {
      const targetDateKey = todayOverview?.dateKey ?? todayDateKey(timezone);
      const targetBucket: TimeBucket = todayOverview?.currentBucket ?? 'afternoon';
      await api.commitDailyPlan({
        operationId: newOperationId(),
        dateKey: targetDateKey,
        timezone,
        summary: clean,
        requirements: [],
        items: [
          {
            title: clean,
            bucket: targetBucket,
            priority: 'P1',
            addToSchedule: false,
          },
        ],
      });
      setQuickTodoText('');
      setQuickTodoOpen(false);
      const fresh = await api.getTodayOverview(timezone).catch(() => null);
      if (fresh) setTodayOverview(fresh);
      setTodayRefreshKey((k) => k + 1);
      void loadSidebar();
    } catch {
      /* ignore */
    } finally {
      setQuickTodoBusy(false);
    }
  }

  const orderedTodayTodos: TodayTodoItem[] = todayOverview
    ? [
        ...todayOverview.buckets.morning,
        ...todayOverview.buckets.afternoon,
        ...todayOverview.buckets.evening,
        ...todayOverview.buckets.later,
      ]
    : [];
  const doneTodayCount = orderedTodayTodos.filter((t) => Boolean(t.completed)).length;
  const totalTodayCount = orderedTodayTodos.length;

  const formattedNaturalDate = todayOverview
    ? (() => {
        const parts = todayOverview.dateKey.split('-');
        if (parts.length === 3) {
          return `${Number(parts[1])}月${Number(parts[2])}日 ${todayOverview.weekday}`;
        }
        return `${todayOverview.dateKey} ${todayOverview.weekday}`;
      })()
    : '';

  const nextOpenTodo = orderedTodayTodos.find((t) => !t.completed) ?? null;

  const todayScheduleCardNode =
    homeSubView === 'workbench' ? (
      <section
        className={`${styles.macTodayCard}${!todayCardExpanded ? ' ' + styles.macTodayCardCollapsed : ''}`}
        data-testid="home-today-schedule-card"
      >
        <div className={styles.macTodayHead}>
          <button
            type="button"
            className={styles.macTodayDisclosureBtn}
            aria-expanded={todayCardExpanded}
            onClick={() => setTodayCardExpanded((v) => !v)}
            data-testid="home-today-card-disclosure"
          >
            <svg
              className={`${styles.macDisclosureCaret}${todayCardExpanded ? ' ' + styles.macDisclosureCaretOpen : ''}`}
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m9 6 6 6-6 6" />
            </svg>
            <span className={styles.macTodayTitle}>今日清单</span>
            {totalTodayCount > 0 && (
              <span className={styles.macTodayProgress} data-testid="home-today-progress-badge">
                {doneTodayCount === totalTodayCount
                  ? `今日全部完成 ${doneTodayCount} / ${totalTodayCount}`
                  : `已完成 ${doneTodayCount} / ${totalTodayCount}`}
              </span>
            )}
            {!todayCardExpanded && nextOpenTodo && (
              <span className={styles.macTodayNextPreview}>
                下一项：{nextOpenTodo.cleanTitle}
              </span>
            )}
          </button>
          <div className={styles.macTodayHeadRight}>
            {todayCardExpanded && totalTodayCount > 0 && (
              <span className={styles.macTodayHint}>勾选圆圈完成，点标题看详情</span>
            )}
            <button
              type="button"
              className={styles.macTodayAddTrigger}
              onClick={() => {
                if (!todayCardExpanded) setTodayCardExpanded(true);
                setQuickTodoOpen((v) => !v);
              }}
              data-testid="home-today-quick-add-toggle"
            >
              {quickTodoOpen && todayCardExpanded ? '收起' : '+ 添加事项'}
            </button>
          </div>
        </div>

        {todayCardExpanded && (quickTodoOpen || totalTodayCount === 0) && (
          <div className={styles.macQuickAddRow}>
            <input
              type="text"
              className={styles.macQuickAddInput}
              value={quickTodoText}
              onChange={(e) => setQuickTodoText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleAddQuickTodayTodo();
                } else if (e.key === 'Escape') {
                  setQuickTodoOpen(false);
                }
              }}
              placeholder="添加一条今日安排，回车立即排入当前时段…"
              maxLength={200}
              disabled={quickTodoBusy}
              data-testid="home-today-quick-add-input"
            />
            {quickTodoText.trim() && (
              <button
                type="button"
                className={styles.macQuickAddSubmit}
                disabled={quickTodoBusy}
                onClick={() => void handleAddQuickTodayTodo()}
                data-testid="home-today-quick-add-submit"
              >
                {quickTodoBusy ? '添加中…' : '添加'}
              </button>
            )}
          </div>
        )}

        {todayCardExpanded && totalTodayCount > 0 && (
          <div className={styles.macTodoList}>
            {orderedTodayTodos.slice(0, 12).map((todo) => {
              const isDone = Boolean(todo.completed);
              const timeLabel = todo.scheduledStartTime
                ? todo.scheduledStartTime
                : BUCKET_SHORT_LABEL[todo.bucket];
              const isTimed = Boolean(todo.scheduledStartTime);
              return (
                <div key={todo.id} className={`${styles.macTodoRow}${isDone ? ' ' + styles.macTodoRowDone : ''}`} data-testid={`home-today-todo-row-${todo.id}`}>
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={isDone}
                    aria-label={`${isDone ? '取消完成' : '标记完成'}：${todo.cleanTitle}`}
                    disabled={Boolean(togglingTodoIds[todo.id])}
                    className={styles.macTodoCheckBtn}
                    onClick={() => void handleToggleTodayTodo(todo)}
                    data-testid={`home-today-todo-check-${todo.id}`}
                  >
                    <span className={styles.macTodoCheck} aria-hidden="true">
                      <svg width="9.5" height="9.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
                    </span>
                  </button>
                  <Link to={`/attempt/${todo.id}`} className={styles.macTodoTitleLink} data-testid={`home-today-todo-link-${todo.id}`}>
                    <span className={styles.macTodoText}>{todo.cleanTitle}</span>
                  </Link>
                  <div className={styles.macTodoRight}>
                    <span className={`${styles.macTodoTime}${isTimed && !isDone ? ' ' + styles.macTodoTimeAccent : ''}`}>{timeLabel}</span>
                    <Link to={`/attempt/${todo.id}`} className={styles.macTodoDetailHint} aria-label={`查看「${todo.cleanTitle}」详情`}>详情 →</Link>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {recentCompletedTodo && (
          <div className={styles.macTodoDoneToast} role="status" data-testid="home-today-done-guide">
            <span className={styles.macTodoDoneToastText}>
              已完成「{recentCompletedTodo.title}」 · <Link to={`/attempt/${recentCompletedTodo.id}`} className={styles.macTodoDoneToastLink}>记一句结果 →</Link>
            </span>
            <button type="button" className={styles.macTodoDoneToastClose} aria-label="关闭提示" onClick={() => setRecentCompletedTodo(null)}>×</button>
          </div>
        )}
      </section>
    ) : null;

  const legacyLeftPlaceholder = false ? (
        <>
          <div className={styles.sideTop}>
            <button type="button" className={styles.newChatBtn} onClick={startNewChat} data-close-drawer="true" data-testid="home-new-chat-btn">
              <span>+ 开启新对话</span><span style={{ fontSize: 11, color: 'var(--ink-3)' }}>保留历史</span>
            </button>
          </div>
          <div className={styles.convSectionHead}>
            <h3 className={styles.sideSectionTitle}>{convSnap.showArchived ? '已归档对话' : '最近对话'}</h3>
            <button type="button" className={styles.convArchiveToggle} data-testid="home-conv-archive-toggle" onClick={() => void refreshConversationList(vaultId, { showArchived: !convSnap.showArchived })}>
              {convSnap.showArchived ? '返回活跃' : '查看归档'}
            </button>
          </div>
          <div className={styles.convSearchWrap}>
            <input type="search" className={styles.convSearchInput} value={convSearchInput} onChange={(e) => setConvSearchInput(e.target.value)} placeholder="搜索对话标题或内容…" aria-label="搜索历史对话" data-testid="home-conv-search-input" maxLength={120} />
          </div>
          {convSnap.conversations.length === 0 ? (
            <p className="v2-groupNote" style={{ padding: '4px 14px 8px' }} data-testid="home-sidebar-conversations-empty">
              {convSearchInput.trim() ? '没有匹配的对话记录。' : convSnap.showArchived ? '暂无已归档对话。' : '发送消息后会自动保存在此，切页或重启均可继续。'}
            </p>
          ) : (
            convSnap.conversations.slice(0, 12).map((conv: Conversation, i: number) => {
              const isActiveConv = convSnap.activeConversationId === conv.id;
              const isRenaming = renamingConvId === conv.id;
              const isConfirmingDelete = confirmDeleteConvId === conv.id;
              if (isRenaming) {
                return (
                  <div key={conv.id} className={styles.convRenameRow} data-testid="home-conv-rename-row">
                    <input
                      className={styles.convRenameInput}
                      value={renamingTitle}
                      onChange={(e) => setRenamingTitle(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && renamingTitle.trim()) {
                          e.preventDefault();
                          void renameVaultConversation(vaultId, conv, renamingTitle).finally(() =>
                            setRenamingConvId(null)
                          );
                        } else if (e.key === 'Escape') {
                          setRenamingConvId(null);
                        }
                      }}
                      autoFocus
                      maxLength={120}
                      aria-label="重命名对话"
                    />
                    <button
                      type="button"
                      className={styles.convMiniBtn}
                      onClick={() =>
                        void renameVaultConversation(vaultId, conv, renamingTitle).finally(() =>
                          setRenamingConvId(null)
                        )
                      }
                    >
                      保存
                    </button>
                    <button
                      type="button"
                      className={styles.convMiniBtn}
                      onClick={() => setRenamingConvId(null)}
                    >
                      取消
                    </button>
                  </div>
                );
              }
              return (
                <div
                  key={conv.id}
                  className={styles.convItemRow}
                  data-testid="home-sidebar-conversation-item"
                  data-conversation-id={conv.id}
                >
                  <button
                    type="button"
                    className={`v2-leftItem v2-leftBtn ${styles.convItemBtn}`}
                    aria-current={isActiveConv ? 'page' : undefined}
                    style={{ '--i': Math.min(i, 8) } as React.CSSProperties}
                    onClick={() => {
                      // 切会话时递增会话令牌、中止未进入流式的前置请求并释放组件级 submitting，确保空闲目标会话可立即发送且零串台
                      chatSessionRef.current += 1;
                      preStreamAbortRef.current?.abort();
                      preStreamAbortRef.current = null;
                      assistAbortRef.current?.abort();
                      assistAbortRef.current = null;
                      setSubmitting(false);
                      setConfirmDeleteConvId(null);
                      setActiveAskId(null);
                      clearExtraTurns();
                      if (mode === 'capture') selectMode('companion');
                      void selectVaultConversation(vaultId, conv.id);
                    }}
                  >
                    <span className="v2-leftTitle">{conv.title || '新会话'}</span>
                    <span className="v2-leftMeta">
                      {conv.messageCount} 条 ·{' '}
                      {dayLabel(
                        conv.lastMessageAt ?? conv.updatedAt,
                        timezone,
                        todayDateKey(timezone)
                      )}
                    </span>
                  </button>
                  <div className={styles.convItemActions}>
                    {isConfirmingDelete ? (
                      <>
                        <button
                          type="button"
                          className={`${styles.convMiniBtn} ${styles.convMiniBtnDanger}`}
                          data-testid={`home-conv-confirm-delete-${conv.id}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteConvId(null);
                            void deleteVaultConversation(vaultId, conv);
                          }}
                        >
                          确认删
                        </button>
                        <button
                          type="button"
                          className={styles.convMiniBtn}
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteConvId(null);
                          }}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          className={styles.convMiniBtn}
                          title="重命名对话"
                          aria-label="重命名对话"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRenamingConvId(conv.id);
                            setRenamingTitle(conv.title);
                          }}
                        >
                          改名
                        </button>
                        <button
                          type="button"
                          className={styles.convMiniBtn}
                          title={conv.status === 'archived' ? '恢复对话' : '归档对话'}
                          aria-label={conv.status === 'archived' ? '恢复对话' : '归档对话'}
                          onClick={(e) => {
                            e.stopPropagation();
                            void archiveVaultConversation(
                              vaultId,
                              conv,
                              conv.status !== 'archived'
                            );
                          }}
                        >
                          {conv.status === 'archived' ? '恢复' : '归档'}
                        </button>
                        <button
                          type="button"
                          className={`${styles.convMiniBtn} ${styles.convMiniBtnDanger}`}
                          title="删除对话"
                          aria-label="删除对话"
                          onClick={(e) => {
                            e.stopPropagation();
                            setConfirmDeleteConvId(conv.id);
                          }}
                        >
                          删
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })
          )}

          <h3 className={styles.sideSectionTitle}>最近念头</h3>
          {captures.length === 0 && <p className="v2-groupNote" style={{ padding: '4px 14px 8px' }} data-testid="home-sidebar-captures-empty">还没有记录过念头。</p>}
          {captures.slice(0, 6).map((c, i) => (
            <Link key={c.id} to={'/capture/' + c.id} className="v2-leftItem" data-testid="home-sidebar-capture-item" data-capture-id={c.id} style={{ '--i': Math.min(i, 6) } as React.CSSProperties}>
              <span className="v2-leftTitle">{c.rawText}</span>
              <span className="v2-leftMeta">{dayLabel(c.createdAt, timezone, todayDateKey(timezone))}</span>
            </Link>
          ))}
          <Link to="/search" className="v2-leftMore" data-testid="home-sidebar-captures-all">查看全部念头（{captures.length}） →</Link>

          <h3 className={styles.sideSectionTitle}>规划与草案</h3>
          {pendingPlanDrafts.slice(0, 3).map((d, i) => (
            <Link key={d.id} to={`/plans?draft=${encodeURIComponent(d.id)}`} className="v2-leftItem" style={{ '--i': Math.min(i, 6) } as React.CSSProperties}>
              <span className="v2-leftTitle">{d.content.title}</span>
              <span className="v2-leftMeta">草案 · {PLAN_DRAFT_STATUS_LABEL[d.status]} · {d.content.steps.length} 步</span>
            </Link>
          ))}
          {recentPlans.slice(0, 3).map((p, i) => (
            <Link key={p.id} to={`/plans/${p.id}`} className="v2-leftItem" style={{ '--i': Math.min(i + 3, 8) } as React.CSSProperties}>
              <span className="v2-leftTitle">{p.content.title}</span>
              <span className="v2-leftMeta">{PLAN_STATUS_LABEL[p.status]} · {p.content.steps.length} 步</span>
            </Link>
          ))}
          {pendingPlanDrafts.length === 0 && recentPlans.length === 0 && <p className="v2-groupNote" style={{ padding: '4px 14px 8px' }}>还没有规划草案或正式计划。</p>}
          <Link to="/plans" className="v2-leftMore">全部规划与草案 →</Link>

          {recentExplores.length > 0 && (
            <>
              <h3 className={styles.sideSectionTitle}>外部研究记录</h3>
              {recentExplores.slice(0, 4).map((ex, i) => (
                <Link key={ex.id} to={`/research/explore/${encodeURIComponent(ex.id)}`} className="v2-leftItem" style={{ '--i': Math.min(i, 4) } as React.CSSProperties}>
                  <span className="v2-leftTitle">{ex.question}</span>
                  <span className="v2-leftMeta">{EXPLORE_MODE_LABEL[ex.mode as ExploreMode] ?? ex.mode} · {EXPLORE_STATUS_LABEL[ex.status]}</span>
                </Link>
              ))}
              <Link to="/research" className="v2-leftMore">全部外部探索与研究 →</Link>
            </>
          )}

          {asks.length > 0 && (
            <>
              <h3 className={styles.sideSectionTitle}>历史问答</h3>
              {loadingHistory && <p className="v2-state"><Spinner /></p>}
              {asks.slice(0, 4).map((q, i) => (
                <button key={q.id} type="button" className="v2-leftItem v2-leftBtn" aria-current={activeAskId === q.id ? 'page' : undefined} style={{ '--i': Math.min(i, 6) } as React.CSSProperties} onClick={() => void openHistoryAsk(q)}>
                  <span className="v2-leftTitle">{q.question}</span>
                  <span className="v2-leftMeta">{dayLabel(q.createdAt, timezone, todayDateKey(timezone))} · {ASK_STATUS_PILL[q.status]?.label ?? q.status}</span>
                </button>
              ))}
            </>
          )}
        </>
  ) : null;
  void legacyLeftPlaceholder;
  void startNewChat;

  return (
    <V2Shell>
      <div className={styles.stage} data-fixed-stage="true">
        {/* macOS 原生一体化工具顶栏（Unified Toolbar + Segmented Control） */}
        <header className={styles.canvasTopBar} data-testid="home-canvas-topbar">
          <div className={styles.canvasTitleGroup}>
            <span className={styles.canvasTitle}>
              {convSnap.activeConversationId
                ? convSnap.conversations.find((c) => c.id === convSnap.activeConversationId)?.title || '今天'
                : '今天'}
            </span>
            {formattedNaturalDate && (
              <span className={styles.canvasDatePill}>{formattedNaturalDate}</span>
            )}
          </div>

          <div className={styles.macSegmented} role="tablist" aria-label="今日工作台视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={homeSubView === 'workbench'}
              className={`${styles.macSegItem}${homeSubView === 'workbench' ? ' ' + styles.macSegItemActive : ''}`}
              onClick={() => setHomeSubView('workbench')}
              data-testid="home-seg-workbench"
            >
              今日工作台
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={homeSubView === 'chat'}
              className={`${styles.macSegItem}${homeSubView === 'chat' ? ' ' + styles.macSegItemActive : ''}`}
              onClick={() => setHomeSubView('chat')}
              data-testid="home-seg-chat"
            >
              沉浸对话
            </button>
          </div>

          <div className={styles.canvasActions}>
            {latestCompletedCompanionTurn && !latestCompletedCompanionTurn.dailyPlanProposal && (
              <button
                type="button"
                className={styles.canvasGhostBtn}
                disabled={submitting || Boolean(latestCompletedCompanionTurn.dailyPlanLoading)}
                onClick={() => void proposeDailyPlanForTurn(latestCompletedCompanionTurn)}
                data-testid="home-topbar-propose-daily-plan"
              >
                <span>
                  {latestCompletedCompanionTurn.dailyPlanLoading ? '提炼中…' : '提炼今日时段规划'}
                </span>
              </button>
            )}
            <button
              type="button"
              className={styles.canvasGhostBtn}
              onClick={() =>
                setBriefingModal({
                  open: true,
                  tab: todayOverview?.currentBucket === 'evening' ? 'evening' : 'morning',
                })
              }
              title="查看今日早报或晚间成长日记草稿（与 Personal Agent 实时联动）"
              data-testid="home-topbar-briefing-btn"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {todayOverview?.currentBucket === 'evening' ? (
                  <path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z" />
                ) : (
                  <path d="M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8M12 2v2M12 20v2M2 12h2M20 12h2" />
                )}
              </svg>
              <span>
                {todayOverview?.currentBucket === 'evening' ? '晚间日记' : '每日早报'}
              </span>
            </button>
            <button
              type="button"
              className={`${styles.canvasGhostBtn}${rightPanelOpen ? ' ' + styles.canvasGhostBtnActive : ''}`}
              onClick={toggleRightPanel}
              aria-expanded={rightPanelOpen}
              aria-pressed={rightPanelOpen}
              data-testid="home-today-drawer-toggle"
            >
              <span>今日清单</span>
              {todayOverview && todayOverview.counts.todos > 0 && (
                <span className={styles.canvasBadge}>{todayOverview.counts.todos}</span>
              )}
              <svg
                className={`${styles.macDisclosureCaret}${rightPanelOpen ? ' ' + styles.macDisclosureCaretBottom : ''}`}
                width="11.5"
                height="11.5"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>
          </div>
        </header>

        {/* 今日清单圆角磨砂毛玻璃悬浮展开栏（不挤压主画布，点遮罩即收起） */}
        {rightPanelOpen && (
          <>
            <button
              type="button"
              className={styles.todayPopoverScrim}
              aria-label="收起今日清单展开栏"
              onClick={() => setRightPanelOpen(false)}
            />
            <aside
              className={styles.todayPopoverPanel}
              aria-label="今日清单与上下文展开栏"
              data-testid="home-today-popover"
            >
              <div className={styles.todayPopoverHead}>
                <span className={styles.todayPopoverTitle}>今日清单与上下文</span>
                <button
                  type="button"
                  className={styles.todayPopoverClose}
                  onClick={() => setRightPanelOpen(false)}
                  aria-label="收起今日清单"
                >
                  ×
                </button>
              </div>
              <div className={styles.todayPopoverBody}>
                <TodayContextPanel
                  aiConfigured={Boolean(aiSettings?.configured)}
                  aiEnabled={Boolean(aiSettings?.config?.enabled)}
                  aiModelLabel={aiSettings?.config?.modelId ?? aiSettings?.config?.name ?? null}
                  longTermMemoryEnabled={longTermMemoryEnabled}
                  memorySaving={memorySettingMeta.saving}
                  memoryConfirmationState={memorySettingMeta.confirmationState}
                  memoryError={memorySettingMeta.error ?? memorySettingMeta.syncError}
                  onToggleLongTermMemory={handleToggleGlobalLongTermMemory}
                  onRefreshMemorySetting={() => void memorySettingMeta.refresh()}
                  useMemoryForTurn={useMemoryForTurn}
                  allowHistoryRetrieval={allowHistoryRetrieval}
                  onToggleHistoryRetrieval={setAllowHistoryRetrieval}
                  inflightActive={submitting || convSnap.generating}
                  activeTopicName={
                    activeTopicId
                      ? allTopics.find((t) => t.id === activeTopicId)?.name ?? activeTopicState?.title ?? null
                      : null
                  }
                  selectedResourceCount={selectedResources.length}
                  turnCount={turns.length}
                  todayRefreshKey={todayRefreshKey}
                  onTodayOverviewChange={setTodayOverview}
                  onOpenBriefing={(tab) => {
                    setRightPanelOpen(false);
                    setBriefingModal({ open: true, tab });
                  }}
                  onSwitchToDirectCapture={() => {
                    setRightPanelOpen(false);
                    selectMode('capture');
                    textareaRef.current?.focus();
                  }}
                />
              </div>
            </aside>
          </>
        )}

        {turns.length === 0 ? (
          <div className={styles.welcomeWrap} data-testid="home-welcome-stage">
            <div className={styles.welcomeHero}>
              <div className={styles.welcomeCenterBlock}>
                <h1 className={styles.welcomeTitle}>{mode === 'capture' ? '随手记下一个念头' : todayOverview ? `${TIME_BUCKET_LABEL[todayOverview.currentBucket].slice(0, 2)}好，今天想先理清什么？` : '今天想先理清什么？'}</h1>
                {!offlineLocked && aiSettings && (!aiSettings.configured || !aiSettings.config?.enabled) && (
                  <p className={styles.welcomeSub}>无需配置模型即可直接记念头与排今日事项<Link to="/settings?section=ai">配置 AI 模型 →</Link></p>
                )}
              </div>
              <div className={styles.composerOuter}>{composerNode}</div>
              {mode !== 'capture' && !offlineLocked && aiSettings?.configured && aiSettings.config?.enabled && (
                <div className={styles.starterGrid} data-testid="home-starter-prompts">
                  {[
                    { label: '梳理今天需求与优先级', text: '帮我分析今天手头的几件事，拆解一下核心需求并按上午/下午/晚上排个优先级：' },
                    { label: '理清一个复杂想法', text: '我有个想法现在有点乱，帮我梳理出核心目标、关键取舍和最轻的第一步：' },
                    { label: '结合现有待办排今天重点', text: '结合我今天已有的安排和未完成待办，帮我看看接下来最该先推进哪 1–2 件事？' },
                  ].map((starter) => (
                    <button key={starter.label} type="button" className={styles.starterChip} onClick={() => { selectMode('companion'); setInput(starter.text); window.setTimeout(() => { if (textareaRef.current) { textareaRef.current.focus(); textareaRef.current.setSelectionRange(starter.text.length, starter.text.length); } }, 15); }}>{starter.label}</button>
                  ))}
                </div>
              )}
            </div>
            <div className={styles.deskStatsRow} aria-label="工作台概览">
              <Link to="/search" className={styles.deskStatCard}><span className={styles.deskStatLabel}>念头</span><strong className={styles.deskStatValue}>{captures.length}</strong><span className={styles.deskStatHint}>浏览全部 →</span></Link>
              <Link to="/topics" className={styles.deskStatCard}><span className={styles.deskStatLabel}>活跃主题</span><strong className={styles.deskStatValue}>{topicsTotal}</strong><span className={styles.deskStatHint}>管理主题 →</span></Link>
              <Link to="/activity" className={styles.deskStatCard}><span className={styles.deskStatLabel}>近期行动</span><strong className={styles.deskStatValue}>{attempts.length}</strong><span className={styles.deskStatHint}>动态曲线 →</span></Link>
              <Link to="/experiences" className={styles.deskStatCard}><span className={styles.deskStatLabel}>经验</span><strong className={styles.deskStatValue}>{experiencesTotal}</strong><span className={styles.deskStatHint}>查看经验 →</span></Link>
            </div>
            <div className={styles.deskGrid} data-testid="home-today-desk">
              <div className={styles.deskCol}>
                <section className={styles.deskCard}>
                  <div className={styles.deskCardHead}><h2>最近记录</h2><Link to="/search" className={styles.deskMore}>全部 →</Link></div>
                  {captures.length === 0 ? <p className={styles.deskEmpty}>还没有记录，在上方输入框随手写下一句回车即存。</p> : <div className={styles.deskList}>{captures.slice(0, 8).map((cap) => <Link key={cap.id} to={`/capture/${cap.id}`} className={styles.deskRow}><span className={styles.deskRowTitle}>{cap.rawText.trim().split(/\r?\n/)[0] || '无标题念头'}</span><span className={styles.deskRowMeta}>{dayTimeLabel(cap.createdAt, timezone)}</span></Link>)}</div>}
                </section>
                <section className={styles.deskCard}>
                  <div className={styles.deskCardHead}><h2>近期行动</h2><Link to="/activity" className={styles.deskMore}>动态曲线 →</Link></div>
                  {attempts.length === 0 ? <p className={styles.deskEmpty}>从念头里拆一个小步行动，这里会自动跟踪进展。</p> : <div className={styles.deskList}>{attempts.slice(0, 4).map((att) => <Link key={att.id} to={`/attempt/${att.id}`} className={styles.deskRow}><span className={styles.deskRowTitle}>{att.step.replace(/^\[(?:优先|上午|下午|晚上|备选)[^\]]*\]\s*/, '') || att.step}</span><span className={styles.deskBadge}>{{ todo: '待办', in_progress: '进行中', done: '已完成', interrupted: '已中断', cancelled: '已放弃' }[att.state]}</span></Link>)}</div>}
                </section>
              </div>
              <div className={styles.deskCol}>
                {todayScheduleCardNode}
                <section className={styles.deskCard}>
                  <div className={styles.deskCardHead}><h2>活跃主题</h2><Link to="/topics" className={styles.deskMore}>全部 →</Link></div>
                  {allTopics.length === 0 ? <p className={styles.deskEmpty}>将相关念头归入主题，方便长期梳理与推进。</p> : <div className={styles.deskList}>{allTopics.slice(0, 4).map((tp) => <Link key={tp.id} to={`/topics/${tp.id}`} className={styles.deskRow}><span className={styles.deskRowTitle}>{tp.name}</span><span className={styles.deskRowMeta}>{tp.recordCount ?? tp.memberCount ?? 0} 条</span></Link>)}</div>}
                </section>
                <section className={styles.deskCard}>
                  <div className={styles.deskCardHead}><h2>常用空间</h2></div>
                  <div className={styles.deskQuickGrid}><Link to="/activity" className={styles.deskQuickBtn}>动态曲线</Link><Link to="/graph" className={styles.deskQuickBtn}>知识大脑</Link><Link to="/diary" className={styles.deskQuickBtn}>成长日记</Link><Link to="/schedule" className={styles.deskQuickBtn}>日程</Link></div>
                </section>
              </div>
            </div>
            <OnboardingGuideCard isEmptyWorkspace={captures.length === 0} timezone={timezone} onMutated={loadSidebar} onStartCapture={() => { setMode('capture'); window.setTimeout(() => textareaRef.current?.focus(), 20); }} />
          </div>
        ) : (
          <>
            <div
              ref={threadContainerRef}
              onScroll={handleThreadScroll}
              className={styles.thread}
              aria-live="polite"
              data-testid="home-thread"
            >
              {todayScheduleCardNode}
              {(convSnap.hasMoreOlder || convSnap.summary) && (
                <div className={styles.convOlderBar} data-testid="home-conv-history-bar">
                  <span>
                    {convSnap.summary
                      ? `长会话连续上下文已启用：早期第 ${convSnap.summary.coveredFromSeq}–${convSnap.summary.coveredToSeq} 条（共 ${convSnap.summary.sourceCount} 条）已提炼为摘要，全部原文完整保留。`
                      : '上方还有更早的历史消息。'}
                  </span>
                  {convSnap.hasMoreOlder && (
                    <button
                      type="button"
                      className={styles.convMiniBtn}
                      disabled={convSnap.loadingOlder}
                      onClick={() => void loadOlderConversationMessages(vaultId)}
                      data-testid="home-conv-load-older"
                    >
                      {convSnap.loadingOlder ? '加载中…' : '加载更早消息'}
                    </button>
                  )}
                </div>
              )}
              {turns.map((turn) => (
                <div key={turn.id} style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                  {/* 用户消息气泡 */}
                  <div className={styles.msgUserRow}>
                    <span className={styles.msgModeTag}>
                      {dayTimeLabel(turn.createdAt, timezone)}
                    </span>
                    <div className={styles.msgUserBubble} data-testid="home-turn-user-text">
                      {turn.userText}
                    </div>
                  </div>

                  {/* 拾念伙伴回复区（去除冗余汉字头像框，纯净原生卡片呈现） */}
                  <div className={styles.msgBotRow}>
                    <div className={styles.botBody}>
                      {turn.kind === 'companion' ? (
                        <CompanionTurnView
                          turn={turn}
                          submitting={submitting}
                          allTopics={allTopics}
                          recentPlans={recentPlans}
                          fallbackSourceRef={
                            turn.topicId
                              ? `topic:${turn.topicId}`
                              : captures[0]
                                ? `capture:${captures[0].id}`
                                : null
                          }
                          onStop={stopAssistGeneration}
                          onRetry={() => retryCompanionTurn(turn)}
                          onRestoreInput={() => restoreToInput(turn.userText, 'companion')}
                          onFallbackSaveCapture={() => void fallbackSaveCompanionCapture(turn)}
                          onPickAmbiguityCandidate={(cand) => void resolveCompanionAmbiguity(turn, cand)}
                          onSkipAmbiguity={() => {
                            if (submitting) return;
                            setSubmitting(true);
                            setTurns((prev) =>
                              prev.map((t) =>
                                t.id === turn.id && t.kind === 'companion'
                                  ? { ...t, loading: true, stage: 'generating_reply', error: null }
                                  : t
                              )
                            );
                            void runCompanionCall(
                              turn.id,
                              turn.userText,
                              turn.explicitIntent ?? 'discuss',
                              turn.topicId,
                              turn.topicTitle,
                              true
                            );
                          }}
                          onGeneratePlanDraft={() => void generatePlanDraftForCompanionTurn(turn)}
                          onReloadPlanDraft={() => {
                            if (turn.planDraft) {
                              void reloadCompanionPlanDraft(turn.id, turn.planDraft.id);
                            }
                          }}
                          onSavePlanDraft={(content) => {
                            if (turn.planDraft) {
                              void saveCompanionPlanDraft(turn.id, turn.planDraft, content);
                            }
                          }}
                          onDeferPlanDraft={(content, dirty) => {
                            if (turn.planDraft) {
                              void deferCompanionPlanDraft(turn.id, turn.planDraft, content, dirty);
                            }
                          }}
                          onRejectPlanDraft={() => {
                            if (turn.planDraft) {
                              void rejectCompanionPlanDraft(turn.id, turn.planDraft);
                            }
                          }}
                          onProceedConfirmPlan={(acceptedContent, excludedCount) => {
                            if (turn.planDraft) {
                              setPlanConfirmModal({
                                turnId: turn.id,
                                draft: turn.planDraft,
                                content: acceptedContent,
                                excludedCount,
                              });
                            }
                          }}
                          onContinueDiscuss={(hintText) => {
                            selectMode('companion');
                            setInput(hintText);
                            window.setTimeout(() => textareaRef.current?.focus(), 20);
                          }}
                          onCopyText={(txt) => void copyReplyText(turn.id, txt)}
                          onOpenSaveOutcome={(kind) => {
                            if (!turn.answer) return;
                            setSaveOutcomeState({
                              open: true,
                              kind,
                              question: turn.userText,
                              answer: turn.answer,
                              citations:
                                turn.citations.length > 0 ? turn.citations : turn.candidateSources,
                              topicId: turn.topicId,
                            });
                          }}
                          onExtractMemoryCandidate={() => void extractCompanionMemoryCandidate(turn)}
                          onToggleMemoryInline={(open) => {
                            setTurns((prev) =>
                              prev.map((t) =>
                                t.id === turn.id && t.kind === 'companion'
                                  ? { ...t, memoryInlineOpen: open }
                                  : t
                              )
                            );
                          }}
                          onDismissMemoryCandidate={() => {
                            setTurns((prev) =>
                              prev.map((t) =>
                                t.id === turn.id && t.kind === 'companion'
                                  ? { ...t, candidateDismissed: true }
                                  : t
                              )
                            );
                          }}
                          onRecordPracticeAndOrganize={() =>
                            void recordCompanionPracticeAndOrganize(turn)
                          }
                          onReorganizeExperienceDraft={() =>
                            void recordCompanionPracticeAndOrganize(turn)
                          }
                          onIgnoreExperienceDraft={() => {
                            setTurns((prev) =>
                              prev.map((t) =>
                                t.id === turn.id && t.kind === 'companion'
                                  ? { ...t, aiExpDraftIgnored: true }
                                  : t
                              )
                            );
                          }}
                          onExperienceSaved={(updatedPractice) => {
                            setTurns((prev) =>
                              prev.map((t) =>
                                t.id === turn.id && t.kind === 'companion'
                                  ? {
                                      ...t,
                                      savedPractice: updatedPractice ?? t.savedPractice,
                                      aiExpDraft: null,
                                    }
                                  : t
                              )
                            );
                            void loadSidebar();
                          }}
                          onRefreshSidebar={() => void loadSidebar()}
                          onProposeDailyPlan={() => void proposeDailyPlanForTurn(turn)}
                          onDismissDailyPlan={() =>
                            replaceVaultTurns(vaultId, (prev) =>
                              prev.map((t) =>
                                t.id === turn.id
                                  ? {
                                      ...t,
                                      dailyPlanProposal: null,
                                      dailyPlanCommitted: null,
                                      dailyPlanError: null,
                                    }
                                  : t
                              )
                            )
                          }
                          onDailyPlanCommitted={(result) => {
                            handleDailyPlanCommitted(turn.id, result);
                            setRightPanelOpen(true);
                          }}
                        />
                      ) : turn.kind === 'assist' ? (
                        <div className={styles.botCard}>
                          {turn.loading && !turn.reply && (
                            <div className={styles.botCardHead}>
                              <p className={styles.botLead}>
                                <Spinner label={`正在请 ${turn.modelId ?? activeCfg?.modelId ?? '大模型'} 思考回答…`} />
                              </p>
                              <button
                                type="button"
                                className={styles.ghostActionBtn}
                                onClick={stopAssistGeneration}
                              >
                                停止
                              </button>
                            </div>
                          )}

                          {!turn.loading && turn.error && !turn.reply && (
                            <>
                              <p className={styles.botLead} style={{ color: 'var(--st-fail)' }}>
                                {turn.error}
                              </p>
                              <div className="v2-captureActions">
                                <Button
                                  variant="primary"
                                  disabled={submitting}
                                  onClick={() => void retryAssistTurn(turn)}
                                >
                                  重试
                                </Button>
                                <Button
                                  disabled={submitting}
                                  onClick={() => restoreToInput(turn.userText, 'assist')}
                                >
                                  放回输入框修改
                                </Button>
                                {!turn.savedCapture ? (
                                  <Button
                                    onClick={() => void saveAssistDraft(turn, turn.userText)}
                                    disabled={turn.savingDraft}
                                  >
                                    {turn.savingDraft ? '保存中…' : '先按原文直接存为念头'}
                                  </Button>
                                ) : (
                                  <Link to={'/capture/' + turn.savedCapture.id} className={styles.botLink}>
                                    已按原文存好，查看念头详情 →
                                  </Link>
                                )}
                                {(turn.errorCode === 'ai_not_configured' || turn.errorCode === 'ai_disabled') && (
                                  <Link to="/settings?section=ai" className={styles.botLink}>
                                    前往「AI 模型设置」 →
                                  </Link>
                                )}
                              </div>
                            </>
                          )}

                          {turn.reply && (
                            <>
                              {(turn.modelId || turn.durationMs !== null) && (
                                <div className={styles.assistMeta}>
                                  {turn.modelId && <span>{turn.modelId}</span>}
                                  {turn.durationMs !== null && <span>· {(turn.durationMs / 1000).toFixed(1)}s</span>}
                                  {turn.tokens !== null && turn.tokens > 0 && <span>· {turn.tokens} tok</span>}
                                </div>
                              )}
                              <RichReplyText text={turn.reply} />

                              {turn.loading && (
                                <div className={styles.replyActionRow}>
                                  <Spinner size={12} label="继续输出中…" />
                                  <button
                                    type="button"
                                    className={styles.ghostActionBtn}
                                    onClick={stopAssistGeneration}
                                  >
                                    停止生成
                                  </button>
                                </div>
                              )}

                              {!turn.loading && (turn.cancelled || turn.interrupted) && (
                                <p className="v2-groupNote" style={{ color: 'var(--st-partial)', margin: '4px 0' }} role="status">
                                  {turn.cancelled
                                    ? '已取消生成，以上为已输出的部分内容；你可以重试、放回输入框修改，或按需编辑存为念头。'
                                    : `流式回复在完成前中断${turn.error ? `（${turn.error}）` : ''}；已保留已输出内容与原文，可重试或手动保存。`}
                                </p>
                              )}

                              {!turn.loading && !turn.draftExpanded && (
                                <div className={styles.replyActionRow}>
                                  {turn.savedCapture ? (
                                    <>
                                      <Pill kind="done">
                                        已存为念头
                                        {turn.savedAttemptsCount > 0 ? `（含 ${turn.savedAttemptsCount} 条行动）` : ''}
                                      </Pill>
                                      <Link to={'/capture/' + turn.savedCapture.id} className={styles.botLink}>
                                        打开念头详情 →
                                      </Link>
                                    </>
                                  ) : turn.hasDraft && turn.draftText.trim() ? (
                                    <>
                                      <button
                                        type="button"
                                        className={styles.primaryTinyBtn}
                                        disabled={turn.savingDraft}
                                        onClick={() => void saveAssistDraft(turn)}
                                      >
                                        {turn.savingDraft
                                          ? '保存中…'
                                          : `一键存为念头${
                                              turn.draftAttempts.filter((a) => a.checked).length > 0
                                                ? `（含 ${turn.draftAttempts.filter((a) => a.checked).length} 条行动）`
                                                : ''
                                            }`}
                                      </button>
                                      <button
                                        type="button"
                                        className={styles.ghostActionBtn}
                                        disabled={turn.savingDraft}
                                        onClick={() =>
                                          setTurns((prev) =>
                                            prev.map((t) =>
                                              t.id === turn.id && t.kind === 'assist'
                                                ? { ...t, draftExpanded: true }
                                                : t
                                            )
                                          )
                                        }
                                      >
                                        预览并微调
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      className={styles.primaryTinyBtn}
                                      onClick={() => openManualDraft(turn)}
                                    >
                                      存为念头 / 行动
                                    </button>
                                  )}

                                  <button
                                    type="button"
                                    className={styles.ghostActionBtn}
                                    onClick={() => void copyReplyText(turn.id, turn.reply!)}
                                  >
                                    {turn.copied ? '已复制 ✓' : '复制回答'}
                                  </button>

                                  <button
                                    type="button"
                                    className={styles.ghostActionBtn}
                                    disabled={submitting}
                                    onClick={() =>
                                      startPlanFromText(
                                        `基于以下目标与讨论整理一份可执行计划：\n目标：${turn.userText}\n参考要点：${(turn.reply ?? '').slice(0, 500)}`
                                      )
                                    }
                                  >
                                    转为规划草案
                                  </button>

                                  {!turn.savedCapture && (
                                    <button
                                      type="button"
                                      className={styles.ghostActionBtn}
                                      disabled={submitting}
                                      onClick={() => void retryAssistTurn(turn)}
                                    >
                                      {turn.modelId && activeCfg?.modelId && turn.modelId !== activeCfg.modelId
                                        ? `改用 ${activeCfg.modelId} 重答`
                                        : '重答'}
                                    </button>
                                  )}

                                  {!turn.savedCapture && (turn.cancelled || turn.interrupted) && (
                                    <button
                                      type="button"
                                      className={styles.ghostActionBtn}
                                      disabled={submitting}
                                      onClick={() => restoreToInput(turn.userText, 'assist')}
                                    >
                                      放回输入框修改
                                    </button>
                                  )}
                                </div>
                              )}

                              {!turn.loading && !turn.draftExpanded && turn.error && !turn.interrupted && (
                                <span style={{ fontSize: 12, color: 'var(--st-fail)' }}>{turn.error}</span>
                              )}

                              {!turn.loading && turn.draftExpanded && (
                                <div className={styles.draftBox}>
                                  <div className={styles.botCardHead}>
                                    <span className="v2-fieldLabel" style={{ margin: 0 }}>
                                      整理为念头与行动（可微调后再存）
                                    </span>
                                    {turn.savedCapture ? (
                                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                                        <Pill kind="done">
                                          已存{turn.savedAttemptsCount > 0 ? `（含 ${turn.savedAttemptsCount} 条行动）` : ''}
                                        </Pill>
                                        <Link to={'/capture/' + turn.savedCapture.id} className={styles.botLink}>
                                          打开念头详情 →
                                        </Link>
                                      </div>
                                    ) : (
                                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                                        <button
                                          type="button"
                                          className={styles.ghostActionBtn}
                                          onClick={() => void copyReplyText(turn.id, turn.reply!)}
                                        >
                                          {turn.copied ? '已复制 ✓' : '复制回答'}
                                        </button>
                                        <button
                                          type="button"
                                          className={styles.ghostActionBtn}
                                          onClick={() =>
                                            setTurns((prev) =>
                                              prev.map((t) =>
                                                t.id === turn.id && t.kind === 'assist'
                                                  ? { ...t, draftExpanded: false }
                                                  : t
                                              )
                                            )
                                          }
                                        >
                                          收起
                                        </button>
                                      </div>
                                    )}
                                  </div>

                                  <div>
                                    <label className={styles.draftFieldLabel}>念头正文（可按需微调后再存）</label>
                                    <textarea
                                      className={styles.draftTextarea}
                                      value={turn.draftText}
                                      disabled={Boolean(turn.savedCapture) || turn.savingDraft}
                                      maxLength={4000}
                                      aria-label="草案念头正文"
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setTurns((prev) =>
                                          prev.map((t) =>
                                            t.id === turn.id && t.kind === 'assist'
                                              ? { ...t, draftText: val, draftDirty: true }
                                              : t
                                          )
                                        );
                                      }}
                                    />
                                  </div>

                                  {turn.draftAttempts.length > 0 && (
                                    <div className={styles.draftAttemptList}>
                                      <span className={styles.draftFieldLabel}>
                                        建议的行动步骤（可直接编辑，保存为「待办」，结果留待你亲自执行后填写）
                                      </span>
                                      {turn.draftAttempts.map((att, idx) => (
                                        <div key={att.opId} className={styles.draftAttemptItem}>
                                          <input
                                            type="checkbox"
                                            checked={att.checked}
                                            disabled={Boolean(turn.savedCapture) || turn.savingDraft}
                                            aria-label={`勾选第 ${idx + 1} 条建议尝试`}
                                            onChange={() =>
                                              setTurns((prev) =>
                                                prev.map((t) => {
                                                  if (t.id !== turn.id || t.kind !== 'assist') return t;
                                                  return {
                                                    ...t,
                                                    draftDirty: true,
                                                    draftAttempts: t.draftAttempts.map((item, k) =>
                                                      k === idx ? { ...item, checked: !item.checked } : item
                                                    ),
                                                  };
                                                })
                                              )
                                            }
                                          />
                                          <div className={styles.draftAttemptMain} style={{ flex: 1 }}>
                                            <input
                                              type="text"
                                              className={styles.inlineInput}
                                              style={{ width: '100%' }}
                                              value={att.step}
                                              maxLength={500}
                                              disabled={Boolean(turn.savedCapture) || turn.savingDraft}
                                              aria-label={`编辑第 ${idx + 1} 条建议尝试`}
                                              onChange={(e) => {
                                                const val = e.target.value;
                                                setTurns((prev) =>
                                                  prev.map((t) => {
                                                    if (t.id !== turn.id || t.kind !== 'assist') return t;
                                                    return {
                                                      ...t,
                                                      draftDirty: true,
                                                      draftAttempts: t.draftAttempts.map((item, k) =>
                                                        k === idx ? { ...item, step: val } : item
                                                      ),
                                                    };
                                                  })
                                                );
                                              }}
                                            />
                                            <span className="v2-hint">待办 · 结果需亲自实测后填写</span>
                                          </div>
                                        </div>
                                      ))}
                                    </div>
                                  )}

                                  {!turn.savedCapture && (
                                    <>
                                      <div className={styles.inlineStepRow}>
                                        <input
                                          className={styles.inlineInput}
                                          value={turn.newAttemptText}
                                          disabled={turn.savingDraft}
                                          onChange={(e) => {
                                            const val = e.target.value;
                                            setTurns((prev) =>
                                              prev.map((t) =>
                                                t.id === turn.id && t.kind === 'assist'
                                                  ? { ...t, newAttemptText: val }
                                                  : t
                                              )
                                            );
                                          }}
                                          onKeyDown={(e) => {
                                            const composing = e.nativeEvent.isComposing || e.keyCode === 229;
                                            if (e.key === 'Enter' && !composing) {
                                              e.preventDefault();
                                              appendDraftAttempt(turn.id);
                                            }
                                          }}
                                          placeholder="可补充一条想顺手去试的步骤（回车添加）…"
                                          aria-label="补充行动步骤"
                                          maxLength={500}
                                        />
                                        <Button
                                          disabled={turn.savingDraft || !turn.newAttemptText.trim()}
                                          onClick={() => appendDraftAttempt(turn.id)}
                                        >
                                          添一步
                                        </Button>
                                      </div>

                                      <div className="v2-captureActions">
                                        <Button
                                          variant="primary"
                                          disabled={turn.savingDraft || !turn.draftText.trim()}
                                          onClick={() => void saveAssistDraft(turn)}
                                        >
                                          {turn.savingDraft
                                            ? '保存中…'
                                            : `一键保存到记录库${
                                                turn.draftAttempts.filter((a) => a.checked).length > 0
                                                  ? `（含 ${turn.draftAttempts.filter((a) => a.checked).length} 条行动）`
                                                  : ''
                                              }`}
                                        </Button>
                                      </div>
                                    </>
                                  )}

                                  {turn.error && (
                                    <span style={{ fontSize: 12, color: 'var(--st-fail)' }}>{turn.error}</span>
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      ) : turn.kind === 'discuss' ? (
                        <div className={styles.botCard} data-testid="home-discuss-turn">
                          {turn.loading && (
                            <div className={styles.botCardHead}>
                              <p className={styles.botLead}>
                                <Spinner
                                  label={
                                    turn.topicTitle
                                      ? `正在结合主题「${turn.topicTitle}」与相关记录思考…`
                                      : '正在检索相关上下文并思考回答…'
                                  }
                                />
                              </p>
                              <button
                                type="button"
                                className={styles.ghostActionBtn}
                                onClick={() => assistAbortRef.current?.abort()}
                              >
                                停止
                              </button>
                            </div>
                          )}

                          {turn.answer && (
                            <>
                              {turn.topicId && turn.topicTitle && (
                                <div className={styles.assistMeta} data-testid="home-discuss-topic-badge">
                                  <Link to={`/topics/${encodeURIComponent(turn.topicId)}`} className={styles.botLink}>
                                    主题：{turn.topicTitle}
                                  </Link>
                                </div>
                              )}
                              <RichReplyText text={turn.answer} />
                              <ContextSourcesPanel
                                citations={turn.citations}
                                citationState={turn.citationState ?? null}
                                sentSources={turn.sentSources}
                                disclosureCandidates={turn.disclosureCandidates ?? []}
                                rejectedCitations={turn.rejectedCitations ?? []}
                                candidateSources={turn.candidateSources ?? []}
                                droppedCandidates={turn.droppedCandidates ?? []}
                                withheldNotes={turn.withheldNotes ?? []}
                                historyWithheldCount={turn.historyWithheld ?? 0}
                                deliveryState={turn.deliveryState ?? 'sent'}
                                deliveryNote={turn.deliveryNote ?? null}
                                activeTopic={
                                  turn.topicId && turn.topicTitle
                                    ? { id: turn.topicId, title: turn.topicTitle }
                                    : null
                                }
                                authorizationSummary={{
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
                                  },
                                  historySearch:
                                    turn.contextScene === 'general'
                                      ? 'not_enabled_for_scene'
                                      : 'enabled',
                                  selectedResourcesCount: turn.selectedResourceCount ?? 0,
                                  scene: turn.contextScene ?? 'discussion',
                                }}
                                memoryUsed={turn.memoryUsed}
                                scopeNote={
                                  turn.topicTitle
                                    ? `当前讨论范围为主题「${turn.topicTitle}」`
                                    : null
                                }
                              />

                              {!turn.candidateMemory && (
                                <div className={styles.replyActionRow}>
                                  <button
                                    type="button"
                                    className={styles.ghostActionBtn}
                                    onClick={() =>
                                      setSaveOutcomeState({
                                        open: true,
                                        kind: 'thought',
                                        question: turn.userText,
                                        answer: turn.answer ?? '',
                                        citations: turn.citations,
                                        topicId: turn.topicId,
                                      })
                                    }
                                    data-testid="home-discuss-save-thought"
                                  >
                                    保存为念头
                                  </button>
                                  <button
                                    type="button"
                                    className={styles.ghostActionBtn}
                                    onClick={() =>
                                      setSaveOutcomeState({
                                        open: true,
                                        kind: 'experience',
                                        question: turn.userText,
                                        answer: turn.answer ?? '',
                                        citations: turn.citations,
                                        topicId: turn.topicId,
                                      })
                                    }
                                    data-testid="home-discuss-save-experience"
                                  >
                                    整理为经验
                                  </button>
                                  <button
                                    type="button"
                                    className={styles.ghostActionBtn}
                                    disabled={turn.extractingCandidate}
                                    onClick={() => void extractTurnMemoryCandidate(turn)}
                                    data-testid="home-discuss-suggest-memory"
                                  >
                                    {turn.extractingCandidate ? '生成建议中…' : '保存为记忆建议'}
                                  </button>
                                  <button
                                    type="button"
                                    className={styles.ghostActionBtn}
                                    disabled={submitting}
                                    onClick={() =>
                                      startPlanFromText(
                                        turn.userText,
                                        collectPlanHistory(turn.id, true)
                                      )
                                    }
                                  >
                                    转为规划草案
                                  </button>
                                </div>
                              )}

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
                                  onDismiss={() =>
                                    setTurns((prev) =>
                                      prev.map((t) =>
                                        t.id === turn.id && t.kind === 'discuss'
                                          ? { ...t, candidateDismissed: true }
                                          : t
                                      )
                                    )
                                  }
                                />
                              )}
                            </>
                          )}

                          {!turn.loading && turn.error && !turn.answer && (
                            <>
                              <p className={styles.botLead} style={{ color: 'var(--st-fail)' }}>
                                {turn.error}
                              </p>
                              {(turn.deliveryState === 'denied_not_sent' ||
                                turn.deliveryState === 'uncertain_transport' ||
                                turn.deliveryState === 'partial_sent') && (
                                <ContextSourcesPanel
                                  citations={[]}
                                  sentSources={turn.deliveryState === 'denied_not_sent' ? [] : undefined}
                                  candidateSources={turn.candidateSources ?? []}
                                  droppedCandidates={turn.droppedCandidates ?? []}
                                  withheldNotes={turn.withheldNotes ?? []}
                                  deliveryState={turn.deliveryState}
                                  deliveryNote={turn.deliveryNote ?? null}
                                  defaultOpen={true}
                                  memoryUsed={false}
                                />
                              )}
                              <div className="v2-captureActions">
                                <Button
                                  variant="primary"
                                  disabled={submitting}
                                  onClick={() => {
                                    setSubmitting(true);
                                    const history = collectPlanHistory(turn.id);
                                    setTurns((prev) =>
                                      prev.map((t) =>
                                        t.id === turn.id && t.kind === 'discuss'
                                          ? { ...t, loading: true, error: null, errorCode: null }
                                          : t
                                      )
                                    );
                                    void runDiscussCall(turn.id, turn.userText, history, turn.topicId);
                                  }}
                                >
                                  重试
                                </Button>
                                {(turn.errorCode === 'ai_not_configured' || turn.errorCode === 'ai_disabled') && (
                                  <Link to="/settings?section=ai" className={styles.botLink}>
                                    前往「AI 模型设置」 →
                                  </Link>
                                )}
                              </div>
                            </>
                          )}
                        </div>
                      ) : turn.kind === 'explore' ? (
                        <div className={styles.botCard} data-testid="home-explore-turn">
                          {!turn.loading && turn.error && !turn.explore ? (
                            <>
                              <p
                                className={styles.botLead}
                                style={{ color: 'var(--st-fail)' }}
                                data-testid="home-explore-http-error"
                              >
                                {turn.error}
                              </p>
                              <div className="v2-captureActions">
                                <Button
                                  variant="primary"
                                  disabled={submitting}
                                  onClick={() => {
                                    setSubmitting(true);
                                    const usePersonal = effectiveUseMemory;
                                    const chosenMode: ExploreMode =
                                      exploreFocusMode === 'auto'
                                        ? inferExploreModeFromText(turn.userText, usePersonal)
                                        : exploreFocusMode;
                                    setTurns((prev) =>
                                      prev.map((t) =>
                                        t.id === turn.id && t.kind === 'explore'
                                          ? {
                                              ...t,
                                              loading: true,
                                              loadingStage: 'searching',
                                              error: null,
                                              errorCode: null,
                                            }
                                          : t
                                      )
                                    );
                                    void runExploreCall(
                                      turn.id,
                                      turn.userText,
                                      chosenMode,
                                      usePersonal,
                                      turn.topicId
                                    );
                                  }}
                                >
                                  重试研究
                                </Button>
                                <Button
                                  disabled={submitting}
                                  onClick={() => restoreToInput(turn.userText, 'explore')}
                                >
                                  放回输入框修改
                                </Button>
                                {(turn.errorCode === 'ai_not_configured' ||
                                  turn.errorCode === 'ai_disabled') && (
                                  <Link to="/settings?section=ai" className={styles.botLink}>
                                    前往「AI 模型设置」 →
                                  </Link>
                                )}
                                {turn.errorCode === 'unauthenticated' && (
                                  <Link to="/login" className={styles.botLink}>
                                    前往重新登录 →
                                  </Link>
                                )}
                              </div>
                            </>
                          ) : (
                            <>
                              {turn.explore && !turn.loading && (
                                <div
                                  style={{
                                    display: 'flex',
                                    justifyContent: 'flex-end',
                                    marginBottom: 4,
                                  }}
                                >
                                  <Link
                                    to={`/research/explore/${encodeURIComponent(turn.explore.id)}`}
                                    className={styles.botLink}
                                    data-testid="home-explore-open-detail"
                                  >
                                    独立打开研究笔记 →
                                  </Link>
                                </div>
                              )}
                              <ExploreReportView
                                explore={turn.explore}
                                loading={turn.loading}
                                loadingStage={turn.loadingStage}
                                personalCategories={turn.personalCategories}
                                topics={allTopics}
                                defaultTopicId={turn.topicId ?? activeTopicId}
                                onCancel={() => void cancelExploreTurn(turn.id)}
                                onContinueAsk={(ex, savedId) => continueAskFromExplore(ex, savedId)}
                                onRequestPlanDraft={(ex) => requestPlanDraftFromExplore(ex)}
                              />
                            </>
                          )}
                        </div>
                      ) : turn.kind === 'plan' ? (
                        <div className={styles.botCard} data-testid="home-plan-turn">
                          {(turn.loading || turn.draftLoading) && (
                            <div className={styles.botCardHead}>
                              <p className={styles.botLead}>
                                <Spinner
                                  label={
                                    turn.draftLoading
                                      ? '正在整理结构化规划草案（尚未生成正式计划）…'
                                      : '正在结合你的目标与限制思考讨论…'
                                  }
                                />
                              </p>
                              <button
                                type="button"
                                className={styles.ghostActionBtn}
                                onClick={() => assistAbortRef.current?.abort()}
                              >
                                停止
                              </button>
                            </div>
                          )}

                          {turn.discussAnswer && (
                            <>
                              <RichReplyText text={turn.discussAnswer} />
                              <ContextSourcesPanel
                                citations={turn.citations ?? []}
                                citationState={turn.citationState ?? null}
                                sentSources={turn.sentSources}
                                disclosureCandidates={turn.disclosureCandidates ?? []}
                                rejectedCitations={turn.rejectedCitations ?? []}
                                candidateSources={turn.candidateSources ?? []}
                                droppedCandidates={turn.droppedCandidates ?? []}
                                withheldNotes={turn.withheldNotes ?? []}
                                historyWithheldCount={turn.historyWithheld ?? 0}
                                deliveryState={turn.deliveryState ?? 'sent'}
                                deliveryNote={turn.deliveryNote ?? null}
                                authorizationSummary={{
                                  longTermMemory: turn.globalMemoryDisabled
                                    ? 'disabled_global'
                                    : turn.memoryRequested === false
                                      ? 'disabled_by_user'
                                      : turn.memoryUsed === false
                                        ? 'disabled_by_scene'
                                        : 'authorized',
                                  sessionContext: 'included',
                                  topicInfo: {
                                    attached: Boolean(activeTopicState),
                                    title: activeTopicState?.title ?? null,
                                  },
                                  historySearch:
                                    turn.contextScene === 'general'
                                      ? 'not_enabled_for_scene'
                                      : 'enabled',
                                  selectedResourcesCount: turn.selectedResourceCount ?? 0,
                                  scene: turn.contextScene ?? 'planning',
                                }}
                                memoryUsed={turn.memoryUsed}
                                scopeNote={null}
                              />
                              {!turn.draft && !turn.draftLoading && !turn.confirmedPlan && (
                                <div className={styles.replyActionRow}>
                                  <button
                                    type="button"
                                    className={styles.primaryTinyBtn}
                                    disabled={submitting}
                                    onClick={() => {
                                      // 009C-01C §1：prompt 仅放用户当前主动输入，讨论历史（含服务端 HMAC provenance 令牌）
                                      // 通过独立 history[] 传给服务端验签/扣留；界面可见历史保持不变。
                                      const draftHistory = collectPlanHistory(turn.id, true);
                                      void runPlanDraftCall(turn.id, turn.userText, turn.draftOpId, draftHistory);
                                    }}
                                    data-testid="home-plan-generate-draft"
                                  >
                                    基于讨论生成规划草案
                                  </button>
                                  <button
                                    type="button"
                                    className={styles.ghostActionBtn}
                                    disabled={submitting}
                                    onClick={() => {
                                      selectMode('plan');
                                      textareaRef.current?.focus();
                                    }}
                                  >
                                    继续补充时间与限制
                                  </button>
                                  <span className="v2-hint">普通讨论不会自动创建正式计划</span>
                                </div>
                              )}
                            </>
                          )}

                          {!turn.loading && !turn.draftLoading && turn.error && !turn.draft && (
                            <>
                              <p className={styles.botLead} style={{ color: 'var(--st-fail)' }}>
                                {turn.error}
                              </p>
                              <div className="v2-captureActions">
                                <Button
                                  variant="primary"
                                  disabled={submitting}
                                  onClick={() => {
                                    if (turn.phase === 'discuss') {
                                      setSubmitting(true);
                                      const history = collectPlanHistory(turn.id);
                                      setTurns((prev) =>
                                        prev.map((t) =>
                                          t.id === turn.id && t.kind === 'plan'
                                            ? { ...t, loading: true, error: null, errorCode: null }
                                            : t
                                        )
                                      );
                                      void runPlanDiscussCall(turn.id, turn.userText, history);
                                    } else {
                                      const draftHistory = collectPlanHistory(turn.id, true);
                                      void runPlanDraftCall(turn.id, turn.userText, turn.draftOpId, draftHistory);
                                    }
                                  }}
                                >
                                  重试
                                </Button>
                                <Link to="/plans" className={styles.botLink}>
                                  前往规划页手动新建计划 →
                                </Link>
                                {(turn.errorCode === 'ai_not_configured' || turn.errorCode === 'ai_disabled') && (
                                  <Link to="/settings?section=ai" className={styles.botLink}>
                                    前往「AI 模型设置」 →
                                  </Link>
                                )}
                              </div>
                            </>
                          )}

                          {!turn.loading && !turn.draftLoading && turn.confirmedPlan && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                              <div className={styles.botCardHead}>
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                  <Pill kind="done">正式计划已生成</Pill>
                                  <span style={{ fontWeight: 500 }}>{turn.confirmedPlan.content.title}</span>
                                </div>
                                <Link
                                  to={`/plans/${turn.confirmedPlan.id}`}
                                  className={styles.botLink}
                                  data-testid="home-plan-open-formal"
                                >
                                  打开正式计划 →
                                </Link>
                              </div>
                              <p className={styles.botLead} style={{ margin: 0 }}>
                                已采纳 {turn.confirmedPlan.content.steps.length} 个步骤
                                {turn.scheduledCount > 0 ? `，并独立安排了 ${turn.scheduledCount} 条日程` : ''}
                                。你可以随时在计划页开始行动、暂停、调整或放弃。
                              </p>
                            </div>
                          )}

                          {!turn.loading && !turn.draftLoading && turn.draft && !turn.confirmedPlan && (
                            <PlanDraftEditor
                              mode="draft"
                              draft={turn.draft}
                              initialContent={turn.draft.content}
                              busy={turn.busy}
                              busyAction={turn.busyAction}
                              error={turn.error}
                              conflictReloadAvailable={turn.conflictReloadAvailable}
                              onReloadLatest={() => reloadPlanTurnDraft(turn.id, turn.draft!.id)}
                              notice={turn.decisionNote}
                              onSaveDraft={(content) => savePlanTurnDraft(turn.id, turn.draft!, content)}
                              onDeferDraft={(content, dirty) =>
                                deferPlanTurnDraft(turn.id, turn.draft!, content, dirty)
                              }
                              onRejectDraft={() => rejectPlanTurnDraft(turn.id, turn.draft!)}
                              onContinueDiscuss={(content) => {
                                selectMode('plan');
                                setInput(`关于《${content.title}》这份草案，我想再调整一下：`);
                                window.setTimeout(() => textareaRef.current?.focus(), 30);
                              }}
                              onProceedConfirm={(acceptedContent, excludedCount) =>
                                setPlanConfirmModal({
                                  turnId: turn.id,
                                  draft: turn.draft!,
                                  content: acceptedContent,
                                  excludedCount,
                                })
                              }
                            />
                          )}
                        </div>
                      ) : turn.kind === 'practice' ? (
                        <div className={styles.botCard} data-testid="home-practice-turn">
                          {turn.saving && (
                            <p className={styles.botLead}>
                              <Spinner label="正在保存真实行动记录…" />
                            </p>
                          )}

                          {!turn.saving && turn.error && !turn.practice && (
                            <>
                              <p className={styles.botLead} style={{ color: 'var(--st-fail)' }}>
                                {turn.error}
                              </p>
                              <div className="v2-captureActions">
                                <Button
                                  variant="primary"
                                  onClick={() => restoreToInput(turn.userText, 'practice')}
                                >
                                  放回输入框重试
                                </Button>
                              </div>
                            </>
                          )}

                          {!turn.saving && turn.practice && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                              <div className={styles.botCardHead}>
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                  <Pill kind="done">已保存真实行动</Pill>
                                  {turn.topicName && <Pill kind="idle">主题：{turn.topicName}</Pill>}
                                  {turn.planStepLabel && <Pill kind="active">{turn.planStepLabel}</Pill>}
                                </div>
                                <Link to={`/attempt/${turn.practice.id}`} className={styles.botLink}>
                                  打开行动详情 →
                                </Link>
                              </div>

                              <p className={styles.botLead} style={{ margin: 0 }}>
                                {turn.practice.resultText || turn.practice.step}
                              </p>

                              {turn.detailsNotice && (
                                <span style={{ fontSize: 12, color: 'var(--st-done)' }} role="status">
                                  {turn.detailsNotice}
                                </span>
                              )}

                              <div className={styles.replyActionRow}>
                                <button
                                  type="button"
                                  className={styles.primaryTinyBtn}
                                  disabled={turn.aiDraftLoading || !aiReady}
                                  title={!aiReady ? '需先配置并启用 AI 模型' : undefined}
                                  onClick={() =>
                                    void requestPracticeExperienceDraft(turn.id, turn.practice!.id)
                                  }
                                  data-testid="home-practice-ai-organize"
                                >
                                  {turn.aiDraftLoading ? 'AI 正在整理经验…' : '请 AI 整理经验'}
                                </button>
                                {!aiReady && (
                                  <span className={styles.aiHintInline} data-testid="home-practice-ai-hint">
                                    需配置 AI · <Link to="/settings?section=ai" className={styles.botLink}>前往设置 →</Link>
                                  </span>
                                )}
                                <button
                                  type="button"
                                  className={styles.ghostActionBtn}
                                  onClick={() =>
                                    setTurns((prev) =>
                                      prev.map((t) =>
                                        t.id === turn.id && t.kind === 'practice'
                                          ? { ...t, detailsOpen: !t.detailsOpen }
                                          : t
                                      )
                                    )
                                  }
                                  data-testid="home-practice-toggle-details"
                                >
                                  {turn.detailsOpen ? '收起补充' : '补充问题 / 未解问题'}
                                </button>
                                <button
                                  type="button"
                                  className={styles.ghostActionBtn}
                                  onClick={() =>
                                    setTurns((prev) =>
                                      prev.map((t) =>
                                        t.id === turn.id && t.kind === 'practice'
                                          ? { ...t, memorySuggestOpen: !t.memorySuggestOpen }
                                          : t
                                      )
                                    )
                                  }
                                  data-testid="home-practice-save-memory"
                                >
                                  {turn.memorySuggestOpen ? '收起记忆建议' : '存为个人记忆'}
                                </button>
                              </div>

                              {turn.memorySuggestOpen && (
                                <MemorySuggestionBanner
                                  initialKind="experience"
                                  initialContent={turn.practice.resultText || turn.practice.step}
                                  sourceRef={`attempt:${turn.practice.id}`}
                                  sourceTitle={turn.practice.step}
                                  promptText="这条行动记录可能对未来的学习规划或排查有帮助，是否保存为个人记忆？"
                                  onDismiss={() =>
                                    setTurns((prev) =>
                                      prev.map((t) =>
                                        t.id === turn.id && t.kind === 'practice'
                                          ? { ...t, memorySuggestOpen: false }
                                          : t
                                      )
                                    )
                                  }
                                />
                              )}

                              {turn.detailsOpen && (
                                <div className={styles.draftBox}>
                                  <div>
                                    <label className={styles.draftFieldLabel}>遇到的问题（可选）</label>
                                    <textarea
                                      className={styles.draftTextarea}
                                      rows={2}
                                      value={turn.problemsDraft}
                                      placeholder="例如：引脚接反、编译报错等…"
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setTurns((prev) =>
                                          prev.map((t) =>
                                            t.id === turn.id && t.kind === 'practice'
                                              ? { ...t, problemsDraft: val }
                                              : t
                                          )
                                        );
                                      }}
                                      data-testid="home-practice-problems-input"
                                    />
                                  </div>
                                  <div>
                                    <label className={styles.draftFieldLabel}>尚未解决的问题（可选）</label>
                                    <textarea
                                      className={styles.draftTextarea}
                                      rows={2}
                                      value={turn.openQuestionsDraft}
                                      placeholder="例如：后续待验证的边界或疑问…"
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        setTurns((prev) =>
                                          prev.map((t) =>
                                            t.id === turn.id && t.kind === 'practice'
                                              ? { ...t, openQuestionsDraft: val }
                                              : t
                                          )
                                        );
                                      }}
                                      data-testid="home-practice-openq-input"
                                    />
                                  </div>
                                  {turn.detailsError && (
                                    <span style={{ fontSize: 12, color: 'var(--st-fail)' }}>
                                      {turn.detailsError}
                                    </span>
                                  )}
                                  <div>
                                    <Button
                                      variant="primary"
                                      disabled={turn.detailsSaving}
                                      onClick={() => void savePracticeTurnDetails(turn)}
                                      data-testid="home-practice-save-details"
                                    >
                                      {turn.detailsSaving ? '保存中…' : '保存补充信息'}
                                    </Button>
                                  </div>
                                </div>
                              )}

                              {turn.aiDraftLoading && (
                                <p className={styles.botLead}>
                                  <Spinner label="AI 正在基于你的真实行动整理可编辑经验建议…" />
                                </p>
                              )}

                              {!turn.aiDraftLoading && turn.aiDraftError && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                  <p className={styles.botLead} style={{ color: 'var(--st-fail)', margin: 0 }}>
                                    {turn.aiDraftError}
                                  </p>
                                  {(turn.aiDraftErrorCode === 'ai_not_configured' ||
                                    turn.aiDraftErrorCode === 'ai_disabled') && (
                                    <Link to="/settings?section=ai" className={styles.botLink}>
                                      前往「AI 模型设置」配置或启用 →
                                    </Link>
                                  )}
                                </div>
                              )}

                              {!turn.aiDraftLoading && turn.aiDraft && !turn.aiDraftIgnored && (
                                <PracticeExperienceDraftCard
                                  practice={turn.practice}
                                  draftResponse={turn.aiDraft}
                                  topics={allTopics}
                                  reorganizing={turn.aiDraftLoading}
                                  onReorganize={() =>
                                    void requestPracticeExperienceDraft(turn.id, turn.practice!.id)
                                  }
                                  onIgnore={() =>
                                    setTurns((prev) =>
                                      prev.map((t) =>
                                        t.id === turn.id && t.kind === 'practice'
                                          ? { ...t, aiDraftIgnored: true }
                                          : t
                                      )
                                    )
                                  }
                                  onSaved={({ updatedPractice }) => {
                                    if (updatedPractice) {
                                      setTurns((prev) =>
                                        prev.map((t) =>
                                          t.id === turn.id && t.kind === 'practice'
                                            ? { ...t, practice: updatedPractice }
                                            : t
                                        )
                                      );
                                    }
                                    void loadSidebar();
                                  }}
                                />
                              )}
                            </div>
                          )}
                        </div>
                      ) : turn.kind === 'capture' ? (
                        <div
                          className={styles.botCard}
                          data-testid={
                            turn.error
                              ? 'home-capture-error-card'
                              : turn.capture
                                ? 'home-capture-saved-card'
                                : 'home-capture-pending-card'
                          }
                          data-capture-status={turn.error ? 'error' : turn.capture ? 'saved' : 'saving'}
                          data-capture-id={turn.capture?.id}
                        >
                          {turn.error ? (
                            <>
                              <p
                                className={styles.botLead}
                                style={{ color: 'var(--st-fail)' }}
                                role="alert"
                                data-testid="home-capture-error"
                              >
                                {turn.error}
                              </p>
                              <div className="v2-captureActions">
                                <Button
                                  variant="primary"
                                  disabled={turn.retrying}
                                  onClick={() => void retryCaptureTurn(turn)}
                                  data-testid="home-capture-retry-btn"
                                >
                                  {turn.retrying ? '重试中…' : '重试保存'}
                                </Button>
                                <Button
                                  onClick={() => restoreToInput(turn.userText, 'capture')}
                                  data-testid="home-capture-restore-btn"
                                >
                                  放回输入框修改
                                </Button>
                              </div>
                            </>
                          ) : !turn.capture ? (
                            <p className={styles.botLead}>
                              <Spinner label="正在保存念头…" />
                            </p>
                          ) : (
                            <>
                              <div className={styles.botCardHead}>
                                <span
                                  className={styles.botLead}
                                  role="status"
                                  data-testid="home-capture-saved-notice"
                                >
                                  已将这条念头保存到本地记录库。可以直接在下面追加一步打算去试的动作：
                                </span>
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 10 }}>
                                  <button
                                    type="button"
                                    className={styles.ghostActionBtn}
                                    onClick={() =>
                                      setTurns((prev) =>
                                        prev.map((t) =>
                                          t.id === turn.id && t.kind === 'capture'
                                            ? { ...t, memorySuggestOpen: !t.memorySuggestOpen }
                                            : t
                                        )
                                      )
                                    }
                                    data-testid="home-capture-save-memory"
                                  >
                                    {turn.memorySuggestOpen ? '收起记忆建议' : '存为个人记忆'}
                                  </button>
                                  <Link
                                    to={'/capture/' + turn.capture.id}
                                    className={styles.botLink}
                                    data-testid="home-capture-open-detail"
                                  >
                                    打开编辑 →
                                  </Link>
                                </div>
                              </div>

                              {turn.memorySuggestOpen && (
                                <MemorySuggestionBanner
                                  initialKind="preference"
                                  initialContent={turn.capture.rawText}
                                  sourceRef={`capture:${turn.capture.id}`}
                                  sourceTitle={turn.capture.rawText.slice(0, 40)}
                                  promptText="这条信息可能对未来的学习规划有帮助，是否保存为个人记忆？"
                                  onDismiss={() =>
                                    setTurns((prev) =>
                                      prev.map((t) =>
                                        t.id === turn.id && t.kind === 'capture'
                                          ? { ...t, memorySuggestOpen: false }
                                          : t
                                      )
                                    )
                                  }
                                />
                              )}

                              {turn.addedAttempts.length > 0 && (
                                <div className={styles.addedAttemptList}>
                                  {turn.addedAttempts.map((a) => (
                                    <Link
                                      key={a.id}
                                      to={'/attempt/' + a.id}
                                      className={styles.addedAttemptItem}
                                    >
                                      <span>试一步：{a.step}</span>
                                      <Pill kind="idle">待办</Pill>
                                    </Link>
                                  ))}
                                </div>
                              )}

                              <div className={styles.inlineAttemptRow}>
                                <input
                                  className={styles.inlineInput}
                                  value={turn.attemptDraft}
                                  onChange={(e) => {
                                    const val = e.target.value;
                                    setTurns((prev) =>
                                      prev.map((t) =>
                                        t.id === turn.id && t.kind === 'capture'
                                          ? { ...t, attemptDraft: val }
                                          : t
                                      )
                                    );
                                  }}
                                  onKeyDown={(e) => {
                                    const composing = e.nativeEvent.isComposing || e.keyCode === 229;
                                    if (e.key === 'Enter' && !composing) void addInlineAttempt(turn);
                                  }}
                                  placeholder="例如：先做一次 10 分钟对照小测试…"
                                  aria-label="追加行动"
                                  maxLength={500}
                                />
                                <Button
                                  onClick={() => void addInlineAttempt(turn)}
                                  disabled={turn.attemptSaving || !turn.attemptDraft.trim()}
                                >
                                  {turn.attemptSaving ? '保存中…' : '添一步'}
                                </Button>
                              </div>
                              {turn.attemptError && (
                                <span style={{ fontSize: 12, color: 'var(--st-fail)' }}>{turn.attemptError}</span>
                              )}
                            </>
                          )}
                        </div>
                      ) : (
                        <div className={styles.botCard}>
                          {turn.searching && (
                            <p className={styles.botLead}>
                              <Spinner label="正在检索本机相关念头与行动记录…" />
                            </p>
                          )}

                          {turn.error && (
                            <p className={styles.botLead} style={{ color: 'var(--st-fail)' }}>
                              {turn.error}
                            </p>
                          )}

                          {!turn.searching && turn.search && !turn.query && (
                            <>
                              <div className={styles.botCardHead}>
                                <span className={styles.botLead}>
                                  匹配到 {turn.search.candidates.length} 条本机记录；请确认作为回答依据的记录（已选{' '}
                                  {turn.selectedKeys.length}/{MAX_PICK} 条）：
                                </span>
                                <Link to={'/ask?q=' + encodeURIComponent(turn.userText)} className={styles.botLink}>
                                  前往完整问答页 →
                                </Link>
                              </div>

                              {turn.search.candidates.length > 0 && (
                                <div className={styles.pickList}>
                                  {turn.search.candidates.slice(0, 20).map((c: AskCandidate) => (
                                    <label key={c.sourceKey} className={styles.pickItem}>
                                      <input
                                        type="checkbox"
                                        checked={turn.selectedKeys.includes(c.sourceKey)}
                                        onChange={() => toggleAskCandidate(turn.id, c.sourceKey)}
                                      />
                                      <span className={styles.pickText}>
                                        <span className={styles.pickTitle}>{c.title}</span>
                                        <span className={styles.pickSub}>
                                          {c.type === 'attempt' ? '行动' : '念头'} · {c.snippet}
                                        </span>
                                      </span>
                                    </label>
                                  ))}
                                </div>
                              )}

                              {turn.notice && (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                  <p className="v2-groupNote" style={{ color: 'var(--st-partial)' }}>
                                    {turn.notice}
                                  </p>
                                  {turn.preview && (!turn.preview.ai.configured || !turn.preview.ai.enabled) && (
                                    <div>
                                      <Link to="/settings?section=ai" className={styles.botLink}>
                                        前往「AI 模型设置」配置或启用 →
                                      </Link>
                                    </div>
                                  )}
                                </div>
                              )}

                              {turn.search.candidates.length > 0 ? (
                                <div className="v2-captureActions">
                                  <Button
                                    variant="primary"
                                    disabled={
                                      turn.selectedKeys.length === 0 || turn.previewLoading || turn.creating
                                    }
                                    onClick={() => void previewAndAsk(turn)}
                                  >
                                    {turn.previewLoading || turn.creating
                                      ? '发送中…'
                                      : `确认依据并发送给 AI（${turn.selectedKeys.length} 条）`}
                                  </Button>
                                  <Button
                                    disabled={submitting}
                                    onClick={() => switchToAssistAndAsk(turn.userText)}
                                  >
                                    不限本机记录，直接问 AI →
                                  </Button>
                                </div>
                              ) : (
                                <div className="v2-captureActions">
                                  <Button
                                    variant="primary"
                                    disabled={submitting}
                                    onClick={() => switchToAssistAndAsk(turn.userText)}
                                  >
                                    {`改由 AI 大模型直接解答（${activeCfg?.modelId ?? '默认模型'}） →`}
                                  </Button>
                                </div>
                              )}
                            </>
                          )}

                          {turn.query && (
                            <>
                              <div className={styles.botCardHead}>
                                <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                                  <Pill kind={ASK_STATUS_PILL[turn.query.status]?.kind ?? 'idle'}>
                                    {ASK_STATUS_PILL[turn.query.status]?.label ?? turn.query.status}
                                  </Pill>
                                  <span className="v2-hint">
                                    依据 {turn.query.sources?.length ?? 0} 条
                                    {turn.query.durationMs ? ` · 用时 ${(turn.query.durationMs / 1000).toFixed(1)}s` : ''}
                                  </span>
                                </div>
                                <Link to={'/ask/' + turn.query.id} className={styles.botLink}>
                                  打开问答详情 →
                                </Link>
                              </div>

                              {turn.query.status === 'pending' && (
                                <div className="v2-captureActions">
                                  <Spinner label="模型正在阅读你选中的记录…" />
                                  {turn.query.canCancel && (
                                    <Button onClick={() => void cancelTurnQuery(turn.id, turn.query!.id)}>
                                      取消生成
                                    </Button>
                                  )}
                                </div>
                              )}

                              {turn.query.status === 'failed' && (
                                <p className={styles.botLead} style={{ color: 'var(--st-fail)' }}>
                                  生成失败：{turn.query.errorMessage ?? turn.query.errorCode ?? '未知错误'}
                                </p>
                              )}

                              {turn.query.status === 'cancelled' && (
                                <p className="v2-groupNote">这次问答已取消，未保存答案。</p>
                              )}

                              {turn.query.status === 'interrupted' && (
                                <p className="v2-groupNote">生成被中断，可在右侧重新发起提问。</p>
                              )}

                              {turn.query.answer && (
                                <>
                                  <AskAnswerView query={turn.query} />
                                  {turn.query.answer.insufficientEvidence && (
                                    <div className={styles.replyActionRow}>
                                      <button
                                        type="button"
                                        className={styles.ghostActionBtn}
                                        disabled={submitting}
                                        onClick={() => switchToAssistAndAsk(turn.userText)}
                                      >
                                        记录不足，改由 AI 大模型直接解答 →
                                      </button>
                                    </div>
                                  )}
                                </>
                              )}
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              ))}
              <div ref={threadEndRef} />
            </div>

            <div className={styles.bottomDock}>
              {showScrollBottomBtn && (
                <button
                  type="button"
                  className={styles.scrollBottomPill}
                  onClick={() => scrollToThreadBottom(true)}
                  data-testid="home-scroll-to-bottom"
                >
                  <span>↓ 回到底部</span>
                </button>
              )}
              {composerNode}
            </div>
          </>
        )}
      </div>

      {planConfirmModal && (
        <PlanConfirmSheet
          open
          onClose={() => setPlanConfirmModal(null)}
          draft={planConfirmModal.draft}
          content={planConfirmModal.content}
          excludedCount={planConfirmModal.excludedCount}
          topicId={planConfirmModal.draft.topicId}
          onCompleted={(plan, scheduledCount) => {
            const targetTurnId = planConfirmModal.turnId;
            setPlanConfirmModal(null);
            setTurns((prev) =>
              prev.map((t) => {
                if (t.id !== targetTurnId) return t;
                if (t.kind === 'plan') {
                  return {
                    ...t,
                    confirmedPlan: plan,
                    scheduledCount,
                    decisionNote: null,
                    error: null,
                  };
                }
                if (t.kind === 'companion') {
                  return {
                    ...t,
                    confirmedPlan: plan,
                    scheduledCount,
                    planDecisionNote: null,
                    error: null,
                  };
                }
                return t;
              })
            );
            void loadSidebar();
          }}
        />
      )}

      <ChatResourcePickerModal
        open={resourcePickerOpen}
        selectedResources={selectedResources}
        topics={allTopics}
        defaultTopicId={activeTopicId}
        onChangeSelected={(next) => {
          setSelectedResources(next);
          if (
            next.length > 0 &&
            mode !== 'companion' &&
            mode !== 'discuss' &&
            mode !== 'plan'
          ) {
            userTouchedModeRef.current = true;
            setMode('companion');
          }
        }}
        onClose={() => setResourcePickerOpen(false)}
      />

      {saveOutcomeState && (
        <SaveDiscussionOutcomeModal
          open={saveOutcomeState.open}
          initialKind={saveOutcomeState.kind}
          question={saveOutcomeState.question}
          answer={saveOutcomeState.answer}
          citations={saveOutcomeState.citations}
          topics={allTopics}
          defaultTopicId={saveOutcomeState.topicId ?? activeTopicId}
          onClose={() => setSaveOutcomeState(null)}
          onSaved={(saved) => {
            setHomeResourceNotice({
              text:
                saved.kind === 'thought'
                  ? '已将讨论结果保存为个人念头，并自动关联引用资料。'
                  : '已整理保存为经验笔记（标注模型推断整理），并自动关联引用资料。',
              to: saved.href,
            });
            void loadSidebar();
          }}
        />
      )}

      <DailyBriefingModal
        open={briefingModal.open}
        initialTab={briefingModal.tab}
        timezone={timezone}
        aiReady={aiReady}
        useMemory={effectiveUseMemory}
        onClose={() => setBriefingModal((prev) => ({ ...prev, open: false }))}
        onDataChanged={() => {
          setTodayRefreshKey((k) => k + 1);
          void loadSidebar();
        }}
        onSendToCompanion={(prompt) => {
          selectMode('companion');
          setInput(prompt);
          window.setTimeout(() => {
            if (textareaRef.current) {
              textareaRef.current.focus();
              textareaRef.current.setSelectionRange(prompt.length, prompt.length);
            }
          }, 30);
        }}
      />
    </V2Shell>
  );
}
