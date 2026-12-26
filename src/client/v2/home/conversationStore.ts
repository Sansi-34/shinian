/**
 * 拾念 · 跨页面持久化会话状态中心（CONVERSATION-001）
 *
 * 设计原则：
 *  1. 完全独立于 React 页面组件生命周期：用户切换到日程、主题、知识大脑等页面再返回时，
 *     当前会话、消息列表、规划草案卡片状态与正在进行的 SSE 生成流全部保持存活，不中断也不重发。
 *  2. SQLite（服务端 API）为唯一可信来源，绝不把组件内存或 sessionStorage/localStorage 当作唯一存储；
 *     应用重启或 Electron 动态端口变化后，直接通过 GET /api/conversations/active 完整恢复。
 *  3. 严格按 vaultId 隔离不同工作空间的会话列表、消息历史、活跃指针与在途任务。
 */
import api, { ApiError } from '../../api';
import type {
  CompanionChatInput,
  CompanionChatResponse,
  CompanionIntent,
  CompanionSentItem,
  ContextDisclosure,
  Conversation,
  ConversationMessage,
  ConversationStatusSnapshot,
  ConversationSummaryMeta,
  RetryConversationTurnInput,
  WorkspaceAiReference,
} from '../../types';
import { newOperationId, workspacePlanErrorText } from '../../types';
import type { CompanionTurn } from '../companion/CompanionTurnView';
import type { ContextDeliveryState } from '../memory/ContextSourcesPanel';

function resolveAssistantLiveState(
  assistantId: string,
  assistantStatus: 'pending' | 'streaming' | 'complete' | 'interrupted' | 'failed',
  liveStatus?: ConversationStatusSnapshot | null,
) {
  const isLiveStreaming = liveStatus !== undefined && liveStatus !== null
    ? Boolean(liveStatus.generating && liveStatus.activeMessageId === assistantId)
    : Boolean(assistantStatus === 'pending' || assistantStatus === 'streaming');
  const isFailed = !isLiveStreaming && assistantStatus === 'failed';
  const isStale = !isLiveStreaming && (assistantStatus === 'pending' || assistantStatus === 'streaming');
  const isInterrupted = !isLiveStreaming && (assistantStatus === 'interrupted' || isStale);
  return { isLiveStreaming, isFailed, isInterrupted, persistedStatus: (isStale ? 'interrupted' : assistantStatus) as CompanionTurn['persistedStatus'] };
}

const clearLoadingFlagOnTurns = (turns: CompanionTurn[]) =>
  turns.map((t) => (t.loading ? { ...t, loading: false, cancelled: true } : t));

function reconcileAfterStreamEnd(store: StoreInternal, convId: string, streamToken?: number): void {
  const current = store.activeStreams.get(convId);
  if (current && (streamToken === undefined || current.token === streamToken)) {
    store.activeStreams.delete(convId);
  }
  if (store.snapshot.activeConversationId !== convId || store.pollTimers.has(convId)) return;
  if (store.cancelledConvIds.has(convId)) {
    if (store.snapshot.generating) emit(store, { generating: false });
    return;
  }
  const hasLoading = store.snapshot.turns.some((t) => t.loading);
  if (!hasLoading && store.snapshot.generating) emit(store, { generating: false });
  else if (hasLoading) ensurePollingStatus(store, convId);
}

export type VaultConversationSnapshot = {
  vaultId: string;
  hydrated: boolean;
  hydrating: boolean;
  loadingList: boolean;
  loadingThread: boolean;
  loadingOlder: boolean;
  conversations: Conversation[];
  searchQuery: string;
  showArchived: boolean;
  activeConversationId: string | null;
  activeConversation: Conversation | null;
  summary: ConversationSummaryMeta | null;
  turns: CompanionTurn[];
  hasMoreOlder: boolean;
  nextBeforeSeq: number | null;
  generating: boolean;
  lastError: string | null;
};

type ActiveStreamEntry = {
  turnId: string;
  operationId: string;
  controller: AbortController;
  token: number;
};

type StoreInternal = {
  snapshot: VaultConversationSnapshot;
  listeners: Set<() => void>;
  hydratePromise: Promise<void> | null;
  /** 记录按 conversationId 运行中的客户端 SSE 协程（含显式取消用 AbortController，切页不会中止它）。 */
  activeStreams: Map<string, ActiveStreamEntry>;
  /** 刷新或重连后，若服务端仍在生成，通过轻量轮询持续拉取真实增量与终态。 */
  pollTimers: Map<string, number>;
  /** 单调递增的会话切换序号，防止旧会话异步回包乱序覆写当前视图。 */
  selectionSeq: number;
  /** 单调递增的流实例序号，区分同一会话的新旧 SSE 协程。 */
  streamSeq: number;
  /** 已由用户显式取消的会话集合：防止取消接口慢或服务端落库延迟期间把按钮反向拉回 generating=true。 */
  cancelledConvIds: Set<string>;
};

const stores = new Map<string, StoreInternal>();

function normalizeVaultKey(vaultId: string | null | undefined): string {
  const key = (vaultId ?? '').trim();
  return key || 'default';
}

function makeEmptySnapshot(vaultId: string): VaultConversationSnapshot {
  return {
    vaultId,
    hydrated: false,
    hydrating: false,
    loadingList: false,
    loadingThread: false,
    loadingOlder: false,
    conversations: [],
    searchQuery: '',
    showArchived: false,
    activeConversationId: null,
    activeConversation: null,
    summary: null,
    turns: [],
    hasMoreOlder: false,
    nextBeforeSeq: null,
    generating: false,
    lastError: null,
  };
}

function getStore(rawVaultId: string | null | undefined): StoreInternal {
  const vaultId = normalizeVaultKey(rawVaultId);
  let store = stores.get(vaultId);
  if (!store) {
    store = {
      snapshot: makeEmptySnapshot(vaultId),
      listeners: new Set(),
      hydratePromise: null,
      activeStreams: new Map(),
      pollTimers: new Map(),
      selectionSeq: 0,
      streamSeq: 0,
      cancelledConvIds: new Set(),
    };
    stores.set(vaultId, store);
  }
  return store;
}

function emit(store: StoreInternal, patch: Partial<VaultConversationSnapshot>): void {
  store.snapshot = { ...store.snapshot, ...patch };
  for (const listener of [...store.listeners]) {
    try {
      listener();
    } catch {
      /* ignore listener errors */
    }
  }
}

export function getVaultConversationSnapshot(vaultId: string | null | undefined): VaultConversationSnapshot {
  return getStore(vaultId).snapshot;
}

export function subscribeVaultConversations(
  vaultId: string | null | undefined,
  listener: () => void,
): () => void {
  const store = getStore(vaultId);
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

// ---- SQLite ConversationMessage[] → CompanionTurn[] 忠实映射 ----------------

function errorMessageFromCode(code: string | null | undefined, content: string): string {
  if (content.trim()) return content;
  if (!code) return '本轮未能生成有效回答，你的输入已保存，可直接点击重试。';
  if (code === 'ai_not_configured') return '尚未配置 AI 模型，无法生成回答。你的输入已保存，配置模型后可点击重试。';
  if (code === 'ai_disabled') return 'AI 模型当前处于停用状态。你的输入已保存，启用模型后可点击重试。';
  if (code === 'outbound_denied' || code === 'outbound_memory_denied' || code === 'outbound_grant_violation') {
    return '本轮请求被服务端出站授权门禁拦截，未向外部模型发送内容。';
  }
  if (code === 'cancelled') return '已中止本轮生成。';
  if (code === 'interrupted_by_restart' || code === 'interrupted_by_shutdown') {
    return '上次生成因应用重启或关闭而中断，已保留此前保存的内容，可直接重试继续。';
  }
  return workspacePlanErrorText(code, `本轮生成失败（${code}），你的输入已保存，可点击重试。`);
}

function disclosureToTurnFields(msg: ConversationMessage): Pick<
  CompanionTurn,
  'sentSources' | 'disclosureCandidates' | 'rejectedCitations' | 'droppedCandidates' | 'withheldNotes'
  | 'contextScene' | 'memoryUsed' | 'deliveryState' | 'deliveryNote' | 'citationState' | 'webSources'
> {
  const d = (msg.disclosure ?? null) as ContextDisclosure | null;
  if (!d) {
    const isDenied = msg.degraded === 'outbound_denied' || msg.errorCode === 'outbound_denied';
    return {
      sentSources: isDenied ? [] : undefined,
      disclosureCandidates: [], rejectedCitations: [], droppedCandidates: [], withheldNotes: [],
      contextScene: null, memoryUsed: msg.allowMemory,
      deliveryState: isDenied ? 'denied_not_sent' : 'sent',
      deliveryNote: isDenied ? '服务端出站授权门禁拦截了本轮请求，该轮未向模型发送内容。' : null,
      citationState: null, webSources: [],
    };
  }
  const sentSources: CompanionSentItem[] = (d.sent ?? []).map((ref) => {
    const cand = (d.candidates ?? []).find((c) => c.ref === ref);
    return { ref, title: ref, section: cand?.section ?? 'record', basis: 'record' };
  });
  const deliveryState: ContextDeliveryState = msg.degraded === 'outbound_denied'
    ? 'denied_not_sent'
    : d.transport === 'uncertain'
      ? 'uncertain_transport'
      : msg.degraded === 'invalid_response'
        ? 'upstream_error_sent'
        : 'sent';
  return {
    sentSources: deliveryState === 'denied_not_sent' ? [] : deliveryState === 'uncertain_transport' ? undefined : sentSources,
    disclosureCandidates: d.candidates ?? [],
    rejectedCitations: d.rejectedCitations ?? [],
    droppedCandidates: (d.dropped ?? []).map((item) => ({ ref: item.ref, section: item.section, reason: item.reason })),
    withheldNotes: d.withheld ?? [],
    contextScene: d.scene ?? null,
    memoryUsed: d.allowMemory !== false,
    deliveryState,
    deliveryNote: deliveryState === 'uncertain_transport' ? '连接失败或超时，无法确认外部模型是否收到该轮请求。' : null,
    citationState: d.citationState ?? null,
    webSources: Array.isArray(d.webSources) ? d.webSources : [],
  };
}

export function createBaseCompanionTurn(params: {
  id: string;
  conversationId: string | null;
  userMessageId?: string | null;
  assistantMessageId?: string | null;
  messageSeq?: number | null;
  operationId?: string | null;
  userText: string;
  createdAt?: number;
  explicitIntent?: CompanionIntent | null;
  topicId?: string | null;
  topicTitle?: string | null;
  modelId?: string | null;
  memoryRequested?: boolean;
  resolveHistoryEnabled?: boolean;
  selectedResourceCount?: number;
}): CompanionTurn {
  return {
    id: params.id,
    kind: 'companion',
    conversationId: params.conversationId,
    userMessageId: params.userMessageId ?? null,
    assistantMessageId: params.assistantMessageId ?? null,
    messageSeq: params.messageSeq ?? null,
    persistedStatus: 'pending',
    operationId: params.operationId ?? null,
    userText: params.userText,
    createdAt: params.createdAt ?? Date.now(),
    loading: true,
    stage: 'generating_reply',
    cancelled: false,
    resolvedIntent: params.explicitIntent ?? null,
    explicitIntent: params.explicitIntent ?? null,
    status: null,
    answer: null,
    ambiguityQuestion: null,
    ambiguityCandidates: [],
    ambiguityResolvedTitle: null,
    citations: [],
    citationState: null,
    sentSources: undefined,
    disclosureCandidates: [],
    rejectedCitations: [],
    deliveryState: undefined,
    deliveryNote: null,
    partialSentRounds: null,
    deniedRound: null,
    outboundRounds: [],
    agentMemoryRevoked: false,
    agentTermination: null,
    agentWithheld: [],
    resolveHistoryEnabled: params.resolveHistoryEnabled ?? true,
    candidateSources: [],
    droppedCandidates: [],
    withheldNotes: [],
    selectedResourceCount: params.selectedResourceCount ?? 0,
    contextScene: null,
    memoryRequested: params.memoryRequested ?? true,
    contextFailed: false,
    memoryUsed: params.memoryRequested ?? true,
    topicId: params.topicId ?? null,
    topicTitle: params.topicTitle ?? null,
    toolSteps: [],
    webSources: [],
    degraded: 'none',
    modelId: params.modelId ?? null,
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

/**
 * 将 SQLite 持久化的消息列表无损合并成前端 CompanionTurn[]：
 *  - 严格按 seq 顺序配对 user + assistant；
 *  - 若内存中对应轮次已经挂载了用户正在交互的规划草案、日程建议、记忆提取等临时卡片状态，完整保留！
 */
export function mergePersistedMessagesToTurns(
  conversation: Conversation,
  messages: ConversationMessage[],
  existingTurns: CompanionTurn[],
  liveStatus?: ConversationStatusSnapshot | null,
  options?: { keepOptimisticLoading?: boolean },
): CompanionTurn[] {
  const existingByUserMsg = new Map<string, CompanionTurn>();
  const existingByAssistantMsg = new Map<string, CompanionTurn>();
  const existingByOp = new Map<string, CompanionTurn>();
  for (const t of existingTurns) {
    if (t.userMessageId) existingByUserMsg.set(t.userMessageId, t);
    if (t.assistantMessageId) existingByAssistantMsg.set(t.assistantMessageId, t);
    if (t.operationId) existingByOp.set(t.operationId, t);
  }

  const ordered = [...messages].sort((a, b) => a.seq - b.seq);
  const result: CompanionTurn[] = [];

  for (let i = 0; i < ordered.length; i += 1) {
    const msg = ordered[i]!;
    if (msg.role === 'user') {
      const next = ordered[i + 1];
      const assistant = next && next.role === 'assistant' ? next : null;
      if (assistant) i += 1;

      const prev =
        existingByUserMsg.get(msg.id)
        ?? (assistant ? existingByAssistantMsg.get(assistant.id) : undefined)
        ?? (msg.requestId ? existingByOp.get(msg.requestId) : undefined);

      const base = createBaseCompanionTurn({
        id: prev?.id ?? msg.id,
        conversationId: conversation.id,
        userMessageId: msg.id,
        assistantMessageId: assistant?.id ?? null,
        messageSeq: msg.seq,
        operationId: msg.requestId ?? prev?.operationId ?? null,
        userText: msg.content,
        createdAt: msg.createdAt,
        topicId: prev?.topicId ?? conversation.topicId,
        topicTitle: prev?.topicTitle ?? null,
        modelId: assistant?.modelId ?? conversation.modelId ?? prev?.modelId ?? null,
        memoryRequested: assistant ? assistant.allowMemory : (prev?.memoryRequested ?? true),
      });

      // 无损保留客户端交互中的草案/日程/知识/记忆卡片状态
      const preserveLocalExtras = (target: CompanionTurn): CompanionTurn => {
        if (!prev) return target;
        return {
          ...target,
          explicitIntent: prev.explicitIntent,
          topicTitle: prev.topicTitle ?? target.topicTitle,
          citations: prev.citations.length > 0 ? prev.citations : target.citations,
          candidateSources: prev.candidateSources.length > 0 ? prev.candidateSources : target.candidateSources,
          toolSteps: prev.toolSteps.length > 0 ? prev.toolSteps : target.toolSteps,
          webSources:
            (target.webSources && target.webSources.length > 0)
              ? target.webSources
              : (prev.webSources ?? []),
          elapsedMs: prev.elapsedMs ?? target.elapsedMs,
          outboundRounds: prev.outboundRounds ?? target.outboundRounds,
          agentMemoryRevoked: prev.agentMemoryRevoked ?? target.agentMemoryRevoked,
          agentTermination: prev.agentTermination ?? target.agentTermination,
          agentWithheld: prev.agentWithheld ?? target.agentWithheld,
          draftLoading: prev.draftLoading,
          planDraft: prev.planDraft,
          planDraftOpId: prev.planDraftOpId,
          planBusy: prev.planBusy,
          planBusyAction: prev.planBusyAction,
          confirmedPlan: prev.confirmedPlan,
          scheduledCount: prev.scheduledCount,
          planDecisionNote: prev.planDecisionNote,
          planConflictReload: prev.planConflictReload,
          scheduleSlots: prev.scheduleSlots,
          knowledgeSuggestion: prev.knowledgeSuggestion,
          extractingCandidate: prev.extractingCandidate,
          candidateMemory: prev.candidateMemory,
          candidateConflicts: prev.candidateConflicts,
          candidateDismissed: prev.candidateDismissed,
          candidateNote: prev.candidateNote,
          memoryInlineOpen: prev.memoryInlineOpen,
          savedPractice: prev.savedPractice,
          practiceSaving: prev.practiceSaving,
          aiExpDraftLoading: prev.aiExpDraftLoading,
          aiExpDraft: prev.aiExpDraft,
          aiExpDraftIgnored: prev.aiExpDraftIgnored,
          fallbackCapture: prev.fallbackCapture,
          fallbackSaving: prev.fallbackSaving,
        };
      };

      if (!assistant) {
        // 仅落库了用户原话而无对应助手消息：如实呈现失败/待重试态
        result.push(preserveLocalExtras({
          ...base,
          loading: false,
          cancelled: false,
          persistedStatus: 'failed',
          status: null,
          answer: null,
          error: '本轮尚未生成回答，你的问题已保存在本地数据库，可点击重试。',
          errorCode: 'missing_assistant_message',
        }));
        continue;
      }

      const liveState = resolveAssistantLiveState(assistant.id, assistant.status, liveStatus);
      const { isLiveStreaming, isFailed, isInterrupted } = liveState;
      const liveText = isLiveStreaming && liveStatus?.activeMessageId === assistant.id && liveStatus.content
        ? liveStatus.content : assistant.content;
      const effectiveAnswer = liveText || (isLiveStreaming && prev?.answer ? prev.answer : '');
      const disclosureFields = disclosureToTurnFields(assistant);

      result.push(preserveLocalExtras({
        ...base,
        loading: isLiveStreaming,
        stage: 'generating_reply',
        cancelled: isInterrupted,
        persistedStatus: liveState.persistedStatus,
        resolvedIntent: assistant.intent ?? prev?.resolvedIntent ?? 'chat',
        status: isFailed ? null : 'answered',
        answer: effectiveAnswer || null,
        degraded: assistant.degraded ?? 'none',
        errorCode: assistant.errorCode,
        error: isFailed
          ? errorMessageFromCode(assistant.errorCode, effectiveAnswer)
          : isInterrupted && !effectiveAnswer ? errorMessageFromCode(assistant.errorCode, '') : null,
        ...disclosureFields,
      }));
    } else {
      const disclosureFields = disclosureToTurnFields(msg);
      const liveState = resolveAssistantLiveState(msg.id, msg.status, liveStatus);
      result.push({
        ...createBaseCompanionTurn({
          id: msg.id, conversationId: conversation.id, assistantMessageId: msg.id, messageSeq: msg.seq,
          userText: '（历史消息）', createdAt: msg.createdAt, modelId: msg.modelId ?? conversation.modelId,
        }),
        loading: liveState.isLiveStreaming,
        cancelled: liveState.isInterrupted,
        persistedStatus: liveState.persistedStatus,
        status: msg.status === 'failed' ? null : 'answered',
        answer: msg.content || null,
        degraded: msg.degraded ?? 'none',
        errorCode: msg.errorCode,
        error: msg.status === 'failed' ? errorMessageFromCode(msg.errorCode, msg.content) : null,
        ...disclosureFields,
      });
    }
  }

  if (options?.keepOptimisticLoading ?? Boolean(liveStatus?.generating)) {
    for (const prev of existingTurns) {
      if (
        prev.loading && prev.conversationId === conversation.id && !prev.userMessageId
        && !result.some((item) => item.id === prev.id || (prev.operationId && item.operationId === prev.operationId))
      ) {
        result.push(prev);
      }
    }
  }

  return result;
}

// ---- 轮询恢复后台生成状态（切页/刷新后服务端仍在生成时自动接续）----------------

function stopPolling(store: StoreInternal, conversationId: string): void {
  const timer = store.pollTimers.get(conversationId);
  if (timer !== undefined) {
    window.clearInterval(timer);
    store.pollTimers.delete(conversationId);
  }
}

function ensurePollingStatus(store: StoreInternal, conversationId: string): void {
  if (store.pollTimers.has(conversationId)) return;
  if (store.activeStreams.has(conversationId)) return;

  const timer = window.setInterval(async () => {
    // 若已有活跃 SSE 流接管或用户已删除该会话，停止轮询
    if (store.activeStreams.has(conversationId)) {
      stopPolling(store, conversationId);
      return;
    }
    try {
      const status = await api.getConversationStatus(conversationId);
      if (store.snapshot.activeConversationId === conversationId) {
        if (status.generating) {
          const updatedTurns = store.snapshot.turns.map((turn) => {
            if (status.activeMessageId && turn.assistantMessageId === status.activeMessageId) {
              return {
                ...turn,
                loading: true,
                persistedStatus: status.status === 'idle' ? 'streaming' : status.status,
                answer: status.content || turn.answer,
              };
            }
            return turn;
          });
          emit(store, {
            turns: updatedTurns,
            generating: true,
            summary: status.summary ?? store.snapshot.summary,
          });
          return;
        }
        // 生成已结束：拉取 SQLite 完整落库状态并停止轮询
        stopPolling(store, conversationId);
        await syncConversationDetail(store, conversationId);
        void refreshConversationList(store.snapshot.vaultId);
      } else if (!status.generating) {
        stopPolling(store, conversationId);
        void refreshConversationList(store.snapshot.vaultId);
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        stopPolling(store, conversationId);
      }
    }
  }, 450);

  store.pollTimers.set(conversationId, timer);
}

async function syncConversationDetail(
  store: StoreInternal,
  conversationId: string,
  limit = 100,
  expectedSelectionSeq?: number,
): Promise<void> {
  const detail = await api.getConversation(conversationId, { limit });
  // 严格校验当前仍停留在该会话且未被更晚的会话切换取代，杜绝后台流/乱序响应串台覆写主视图
  if (expectedSelectionSeq !== undefined && store.selectionSeq !== expectedSelectionSeq) return;
  if (store.snapshot.activeConversationId !== conversationId) return;

  const wasCancelled = store.cancelledConvIds.has(conversationId);
  const hasActiveStream = !wasCancelled && store.activeStreams.has(conversationId);
  const effectiveStatus = wasCancelled && detail.status?.generating
    ? { ...detail.status, generating: false, status: 'interrupted' as const }
    : (detail.status ?? null);
  if (wasCancelled && detail.status?.generating === false) {
    store.cancelledConvIds.delete(conversationId);
  }
  const merged = mergePersistedMessagesToTurns(
    detail.conversation,
    detail.messages.items,
    store.snapshot.activeConversationId === conversationId ? store.snapshot.turns : [],
    effectiveStatus,
    { keepOptimisticLoading: hasActiveStream },
  );
  const isGenerating = wasCancelled
    ? false
    : (detail.status?.generating === true || hasActiveStream || merged.some((t) => t.loading));

  emit(store, {
    activeConversationId: detail.conversation.id,
    activeConversation: detail.conversation,
    summary: detail.summary ?? detail.status?.summary ?? null,
    turns: merged,
    hasMoreOlder: detail.messages.nextBeforeSeq !== null,
    nextBeforeSeq: detail.messages.nextBeforeSeq,
    generating: isGenerating,
    loadingThread: false,
    lastError: null,
  });

  if (!wasCancelled && detail.status?.generating && !store.activeStreams.has(conversationId)) {
    ensurePollingStatus(store, conversationId);
  }
}

// ---- 公开操作 API -----------------------------------------------------------

export async function refreshConversationList(
  vaultId: string | null | undefined,
  options?: { q?: string; showArchived?: boolean },
): Promise<Conversation[]> {
  const store = getStore(vaultId);
  const q = options?.q !== undefined ? options.q : store.snapshot.searchQuery;
  const showArchived = options?.showArchived !== undefined ? options.showArchived : store.snapshot.showArchived;
  emit(store, { loadingList: true, searchQuery: q, showArchived });
  try {
    const res = await api.listConversations({
      status: showArchived ? 'archived' : 'active',
      ...(q.trim() ? { q: q.trim() } : {}),
      limit: 50,
    });
    emit(store, {
      conversations: res.items ?? [],
      loadingList: false,
    });
    return res.items ?? [];
  } catch (e) {
    emit(store, { loadingList: false });
    if (e instanceof ApiError && e.status === 401) throw e;
    return store.snapshot.conversations;
  }
}

export function getVaultSelectionSeq(vaultId: string | null | undefined): number { return getStore(vaultId).selectionSeq; }

/** 首次挂载 / 切页回归 / 重启换端口恢复：以服务端 SQLite 为准，且带 selectionSeq 乱序保护。 */
export async function hydrateVaultConversations(
  vaultId: string | null | undefined,
  options?: { force?: boolean; requestedConversationId?: string | null },
): Promise<void> {
  const store = getStore(vaultId);
  if (store.hydratePromise && !options?.force) return store.hydratePromise;
  const task = (async () => {
    const hydrateSeq = store.selectionSeq;
    const firstHydrate = !store.snapshot.hydrated;
    emit(store, { hydrating: true, loadingThread: firstHydrate && store.snapshot.turns.length === 0 });
    try {
      const listPromise = api
        .listConversations({
          status: store.snapshot.showArchived ? 'archived' : 'active',
          ...(store.snapshot.searchQuery.trim() ? { q: store.snapshot.searchQuery.trim() } : {}),
          limit: 50,
        })
        .catch(() => null);
      const requestedId = options?.requestedConversationId?.trim() || null;
      const currentActiveId = store.snapshot.activeConversationId;
      if (!requestedId && currentActiveId && store.activeStreams.has(currentActiveId)) {
        const listRes = await listPromise;
        emit(store, { hydrated: true, hydrating: false, loadingThread: false, ...(listRes ? { conversations: listRes.items ?? [] } : {}) });
        return;
      }

      if (requestedId) {
        await api.setActiveConversation(requestedId).catch(() => null);
        const [detail, listRes] = await Promise.all([
          api.getConversation(requestedId, { limit: 100 }),
          listPromise,
        ]);
        if (store.selectionSeq !== hydrateSeq) {
          emit(store, { hydrated: true, hydrating: false, ...(listRes ? { conversations: listRes.items ?? [] } : {}) });
          return;
        }
        const hasActiveStream = store.activeStreams.has(requestedId);
        const merged = mergePersistedMessagesToTurns(
          detail.conversation,
          detail.messages.items,
          store.snapshot.activeConversationId === requestedId ? store.snapshot.turns : [],
          detail.status ?? null,
          { keepOptimisticLoading: hasActiveStream },
        );
        const generating = detail.status?.generating === true || hasActiveStream;
        emit(store, {
          hydrated: true,
          hydrating: false,
          loadingThread: false,
          ...(listRes ? { conversations: listRes.items ?? [] } : {}),
          activeConversationId: detail.conversation.id,
          activeConversation: detail.conversation,
          summary: detail.summary ?? detail.status?.summary ?? null,
          turns: merged,
          hasMoreOlder: detail.messages.nextBeforeSeq !== null,
          nextBeforeSeq: detail.messages.nextBeforeSeq,
          generating,
          lastError: null,
        });
        if (detail.status?.generating && !store.activeStreams.has(requestedId)) {
          ensurePollingStatus(store, requestedId);
        }
        return;
      }

      const [activeRes, listRes] = await Promise.all([
        api.getActiveConversation({ limit: 100 }),
        listPromise,
      ]);
      if (store.selectionSeq !== hydrateSeq) {
        emit(store, { hydrated: true, hydrating: false, ...(listRes ? { conversations: listRes.items ?? [] } : {}) });
        return;
      }

      if (!activeRes.conversation || !activeRes.messages) {
        emit(store, {
          hydrated: true,
          hydrating: false,
          loadingThread: false,
          ...(listRes ? { conversations: listRes.items ?? [] } : {}),
          activeConversationId: null,
          activeConversation: null,
          summary: null,
          turns: [],
          hasMoreOlder: false,
          nextBeforeSeq: null,
          generating: false,
          lastError: null,
        });
        return;
      }

      const conv = activeRes.conversation;
      const hasActiveStream = store.activeStreams.has(conv.id);
      const merged = mergePersistedMessagesToTurns(
        conv,
        activeRes.messages.items,
        store.snapshot.activeConversationId === conv.id ? store.snapshot.turns : [],
        activeRes.status ?? null,
        { keepOptimisticLoading: hasActiveStream },
      );
      const generating = activeRes.status?.generating === true || hasActiveStream || merged.some((t) => t.loading);

      emit(store, {
        hydrated: true,
        hydrating: false,
        loadingThread: false,
        ...(listRes ? { conversations: listRes.items ?? [] } : {}),
        activeConversationId: conv.id,
        activeConversation: conv,
        summary: activeRes.summary ?? activeRes.status?.summary ?? null,
        turns: merged,
        hasMoreOlder: activeRes.messages.nextBeforeSeq !== null,
        nextBeforeSeq: activeRes.messages.nextBeforeSeq,
        generating,
        lastError: null,
      });

      if (activeRes.status?.generating && !store.activeStreams.has(conv.id)) {
        ensurePollingStatus(store, conv.id);
      }
    } catch (e) {
      emit(store, {
        hydrated: true,
        hydrating: false,
        loadingThread: false,
        lastError: e instanceof ApiError ? String(e.body?.message ?? e.message) : '恢复会话失败',
      });
    } finally {
      store.hydratePromise = null;
    }
  })();

  store.hydratePromise = task;
  return task;
}

export async function selectVaultConversation(
  vaultId: string | null | undefined,
  conversationId: string,
): Promise<Conversation | null> {
  const store = getStore(vaultId);
  const seq = ++store.selectionSeq;
  // 切换会话时立即按目标会话自身状态复位 generating，避免残留旧会话的停止按钮误取消新会话
  emit(store, {
    loadingThread: true,
    activeConversationId: conversationId,
    generating: store.activeStreams.has(conversationId) && !store.cancelledConvIds.has(conversationId),
    lastError: null,
  });
  try {
    await api.setActiveConversation(conversationId);
    if (store.selectionSeq !== seq) return null;
    await syncConversationDetail(store, conversationId, 100, seq);
    return store.selectionSeq === seq ? store.snapshot.activeConversation : null;
  } catch (e) {
    if (store.selectionSeq === seq) {
      emit(store, {
        loadingThread: false,
        lastError: e instanceof ApiError ? String(e.body?.message ?? e.message) : '打开会话失败',
      });
    }
    return null;
  }
}

export async function loadOlderConversationMessages(vaultId: string | null | undefined): Promise<void> {
  const store = getStore(vaultId);
  const { activeConversation, nextBeforeSeq, loadingOlder } = store.snapshot;
  if (!activeConversation || nextBeforeSeq === null || loadingOlder) return;
  emit(store, { loadingOlder: true });
  try {
    const page = await api.listConversationMessages(activeConversation.id, {
      beforeSeq: nextBeforeSeq,
      limit: 60,
    });
    const olderTurns = mergePersistedMessagesToTurns(activeConversation, page.items, []);
    const existingIds = new Set(store.snapshot.turns.map((t) => t.userMessageId || t.id));
    const prepended = olderTurns.filter((t) => !existingIds.has(t.userMessageId || t.id));
    emit(store, {
      turns: [...prepended, ...store.snapshot.turns],
      hasMoreOlder: page.nextBeforeSeq !== null,
      nextBeforeSeq: page.nextBeforeSeq,
      loadingOlder: false,
    });
  } catch {
    emit(store, { loadingOlder: false });
  }
}

/** 切换到空白新对话视图（不删除旧会话，也不中止其他会话在后端的生成任务）。 */
export async function startNewBlankConversation(vaultId: string | null | undefined): Promise<void> {
  const store = getStore(vaultId);
  store.selectionSeq += 1;
  emit(store, {
    activeConversationId: null,
    activeConversation: null,
    summary: null,
    turns: [],
    hasMoreOlder: false,
    nextBeforeSeq: null,
    generating: false,
    lastError: null,
  });
  try {
    await api.setActiveConversation(null);
  } catch {
    /* ignore */
  }
}

export async function renameVaultConversation(
  vaultId: string | null | undefined,
  conv: Conversation,
  newTitle: string,
): Promise<Conversation | null> {
  const trimmed = newTitle.trim().slice(0, 120);
  if (!trimmed) return null;
  const store = getStore(vaultId);
  const res = await api.updateConversation(conv.id, { revision: conv.revision, title: trimmed });
  const updated = res.conversation;
  emit(store, {
    conversations: store.snapshot.conversations.map((item) => (item.id === updated.id ? updated : item)),
    activeConversation:
      store.snapshot.activeConversationId === updated.id ? updated : store.snapshot.activeConversation,
  });
  return updated;
}

export async function archiveVaultConversation(
  vaultId: string | null | undefined,
  conv: Conversation,
  archived: boolean,
): Promise<Conversation | null> {
  const store = getStore(vaultId);
  const res = await api.updateConversation(conv.id, {
    revision: conv.revision,
    status: archived ? 'archived' : 'active',
  });
  const updated = res.conversation;
  if (archived && store.snapshot.activeConversationId === updated.id) {
    store.selectionSeq += 1;
    emit(store, {
      activeConversationId: null,
      activeConversation: null,
      summary: null,
      turns: [],
      hasMoreOlder: false,
      nextBeforeSeq: null,
      generating: false,
    });
  } else if (!archived && store.snapshot.activeConversationId === updated.id) {
    emit(store, { activeConversation: updated });
  }
  await refreshConversationList(vaultId);
  return updated;
}

export async function deleteVaultConversation(
  vaultId: string | null | undefined,
  conv: Conversation,
): Promise<void> {
  const store = getStore(vaultId);
  stopPolling(store, conv.id);
  store.cancelledConvIds.add(conv.id);
  const running = store.activeStreams.get(conv.id);
  if (running) {
    running.controller.abort();
    store.activeStreams.delete(conv.id);
  }
  await api.deleteConversation(conv.id, conv.revision);
  const remaining = store.snapshot.conversations.filter((item) => item.id !== conv.id);
  const wasActive = store.snapshot.activeConversationId === conv.id;
  if (wasActive) store.selectionSeq += 1;
  emit(store, {
    conversations: remaining,
    ...(wasActive
      ? {
        activeConversationId: null,
        activeConversation: null,
        summary: null,
        turns: [],
        hasMoreOlder: false,
        nextBeforeSeq: null,
        generating: false,
      }
      : {}),
  });
}

export function patchVaultTurn(
  vaultId: string | null | undefined,
  turnId: string,
  updater: (turn: CompanionTurn) => CompanionTurn,
): void {
  const store = getStore(vaultId);
  const nextTurns = store.snapshot.turns.map((turn) => (turn.id === turnId ? updater(turn) : turn));
  emit(store, { turns: nextTurns });
}

export function replaceVaultTurns(
  vaultId: string | null | undefined,
  updater: (prev: CompanionTurn[]) => CompanionTurn[],
): void {
  const store = getStore(vaultId);
  emit(store, { turns: updater(store.snapshot.turns) });
}

export function appendVaultTurn(vaultId: string | null | undefined, turn: CompanionTurn): void {
  const store = getStore(vaultId);
  emit(store, { turns: [...store.snapshot.turns, turn] });
}

export type PersistedSendResult = {
  conversation: Conversation;
  turnId: string;
  userMessageId: string | null;
  assistantMessageId: string | null;
  status: string;
  answer: string;
  response: CompanionChatResponse | null;
  degraded: string | null;
  errorCode: string | null;
};

function applyResponseToTurn(
  turn: CompanionTurn,
  chatRes: CompanionChatResponse,
  meta: {
    conversationId: string;
    userMessageId?: string | null;
    assistantMessageId?: string | null;
    status: 'complete' | 'interrupted' | 'failed';
    answer: string;
    modelId: string | null;
    errorCode?: string | null;
    candidateSources?: WorkspaceAiReference[];
    droppedCandidates?: Array<{ ref: string; section: string; reason: string }>;
    withheldNotes?: CompanionTurn['withheldNotes'];
    longTermMemoryEnabled: boolean;
    allowLongTermMemory: boolean;
    allowHistoryRetrieval: boolean;
    selectedResourceCount: number;
    topicId: string | null;
    topicTitle: string | null;
    contextFailed: boolean;
    previewScene: string | null;
  },
): CompanionTurn {
  if (chatRes.status === 'needs_confirmation' && chatRes.question) {
    return {
      ...turn,
      conversationId: meta.conversationId,
      userMessageId: meta.userMessageId ?? turn.userMessageId,
      assistantMessageId: meta.assistantMessageId ?? turn.assistantMessageId,
      persistedStatus: meta.status,
      loading: false,
      stage: 'waiting_confirm',
      status: 'needs_confirmation',
      ambiguityQuestion: chatRes.question,
      ambiguityCandidates: chatRes.candidates ?? [],
      answer: null,
      error: null,
      errorCode: null,
    };
  }

  const disclosure = chatRes.disclosure ?? null;
  const outboundRounds = Array.isArray(chatRes.outboundRounds) ? chatRes.outboundRounds : [];
  const agentWithheld = Array.isArray(chatRes.agentWithheld) ? chatRes.agentWithheld : [];
  const agentMemoryRevoked = chatRes.agentMemoryRevoked === true;
  const agentTermination = chatRes.agentTermination ?? null;
  const sentRoundItems = outboundRounds.filter(
    (r) => r.status === 'sent' || r.status === 'upstream_error',
  );
  const deniedRoundItem = outboundRounds.find((r) => r.status === 'denied') ?? null;
  const sentPacketsCount =
    typeof chatRes.sentPackets === 'number' ? chatRes.sentPackets : sentRoundItems.length;

  const isAgentPartialSent =
    sentPacketsCount > 0
    && (Boolean(deniedRoundItem) || agentMemoryRevoked || Boolean(agentTermination));
  const isDeniedByGuard =
    !isAgentPartialSent
    && (chatRes.outboundStatus === 'denied'
      || chatRes.degraded === 'outbound_denied'
      || (sentPacketsCount === 0 && (Boolean(deniedRoundItem) || agentMemoryRevoked)));
  const isUncertainTransport =
    !isAgentPartialSent
    && !isDeniedByGuard
    && (chatRes.outboundStatus === 'uncertain' || disclosure?.transport === 'uncertain');
  const isUpstreamErrorSent =
    !isAgentPartialSent
    && !isDeniedByGuard
    && !isUncertainTransport
    && chatRes.outboundStatus === 'upstream_error';
  const hasAgentStepsWithoutDisclosure =
    !isAgentPartialSent
    && !isDeniedByGuard
    && !isUncertainTransport
    && Array.isArray(chatRes.steps)
    && chatRes.steps.length > 0
    && !disclosure;

  const allowMemoryActual =
    meta.longTermMemoryEnabled
    && meta.allowLongTermMemory
    && !agentMemoryRevoked
    && (typeof disclosure?.allowMemory === 'boolean'
      ? disclosure.allowMemory
      : typeof chatRes.policy?.allowMemory === 'boolean'
        ? chatRes.policy.allowMemory
        : true);

  const candidateSources = meta.candidateSources ?? [];
  const refMeta = new Map<string, WorkspaceAiReference>();
  for (const s of candidateSources) refMeta.set(s.ref, s);
  for (const c of chatRes.citations ?? []) refMeta.set(c.ref, c);

  const actualSentSources: CompanionSentItem[] | undefined = isDeniedByGuard
    ? []
    : isAgentPartialSent || isUncertainTransport || hasAgentStepsWithoutDisclosure
      ? undefined
      : disclosure
        ? disclosure.sent.map((ref) => {
          const itemMeta = refMeta.get(ref);
          const cand = disclosure.candidates.find((c) => c.ref === ref);
          return {
            ref,
            title: itemMeta?.title || ref,
            section: cand?.section || itemMeta?.section || 'record',
            basis: itemMeta?.basis || 'record',
          };
        })
        : Array.isArray(chatRes.sent)
          ? chatRes.sent
          : [];

  const finalDeliveryState: ContextDeliveryState = isAgentPartialSent
    ? 'partial_sent'
    : isDeniedByGuard
      ? 'denied_not_sent'
      : isUncertainTransport
        ? 'uncertain_transport'
        : isUpstreamErrorSent
          ? 'upstream_error_sent'
          : hasAgentStepsWithoutDisclosure
            ? 'uncertain_agent'
            : 'sent';

  const computedPartialRounds = isAgentPartialSent ? sentPacketsCount : null;
  const computedDeniedRound = isAgentPartialSent
    ? deniedRoundItem?.round ?? agentTermination?.round ?? sentPacketsCount + 1
    : null;

  const finalDeliveryNote: string | null = isAgentPartialSent
    ? `多轮 Agent 执行期间检测到授权变更或门禁拒发：前 ${computedPartialRounds} 轮已发往外部模型（不可撤回），第 ${computedDeniedRound} 轮被服务端拦截停止继续发送。`
    : isDeniedByGuard
      ? '服务端出站授权门禁在传输层前拦截了本轮请求，该轮未向外部模型发送内容。'
      : isUncertainTransport
        ? '上游连接失败、超时或网络中断，无法确认外部模型是否已收到本次请求——发送结果未知，既不宣称已发送，也不承诺零外发。'
        : isUpstreamErrorSent
          ? '请求已实际发往外部模型并收到响应，但模型回包未通过格式校验（上方「实际发送」反映本次真实出站来源，回答引用未知）。'
          : null;

  const resolvedTurnCitationState =
    disclosure?.citationState
    ?? (Array.isArray(chatRes.steps) && chatRes.steps.length > 0 ? 'unknown' : null);

  const finalDroppedCandidates = disclosure
    ? disclosure.dropped.map((d) => ({ ref: d.ref, section: d.section, reason: d.reason }))
    : (meta.droppedCandidates ?? []);

  const finalWithheldNotes =
    disclosure && disclosure.withheld.length > 0 ? disclosure.withheld : (meta.withheldNotes ?? []);

  const finalScene = disclosure?.scene ?? chatRes.policy?.scene ?? meta.previewScene ?? null;
  const isFailedStatus = meta.status === 'failed';

  return {
    ...turn,
    conversationId: meta.conversationId,
    userMessageId: meta.userMessageId ?? turn.userMessageId,
    assistantMessageId: meta.assistantMessageId ?? turn.assistantMessageId,
    persistedStatus: meta.status,
    loading: false,
    cancelled: meta.status === 'interrupted',
    resolvedIntent: String(chatRes.intent?.intent || turn.resolvedIntent || 'chat'),
    status: isFailedStatus ? null : chatRes.status,
    answer: meta.answer || chatRes.answer,
    citations: finalDeliveryState === 'sent' && !isFailedStatus ? chatRes.citations ?? [] : [],
    citationState: resolvedTurnCitationState,
    sentSources: actualSentSources,
    disclosureCandidates: disclosure?.candidates ?? [],
    rejectedCitations: disclosure?.rejectedCitations ?? [],
    deliveryState: finalDeliveryState,
    deliveryNote: finalDeliveryNote,
    partialSentRounds: computedPartialRounds,
    deniedRound: computedDeniedRound,
    outboundRounds,
    agentMemoryRevoked,
    agentTermination,
    agentWithheld,
    resolveHistoryEnabled: meta.allowHistoryRetrieval,
    globalMemoryDisabled: !meta.longTermMemoryEnabled,
    candidateSources: allowMemoryActual
      ? candidateSources
      : candidateSources.filter((s) => !s.ref.startsWith('memory:')),
    droppedCandidates: finalDroppedCandidates,
    withheldNotes: finalWithheldNotes,
    selectedResourceCount: meta.selectedResourceCount,
    contextScene: finalScene,
    memoryRequested: meta.allowLongTermMemory,
    contextFailed: meta.contextFailed,
    memoryUsed: allowMemoryActual,
    topicId: meta.topicId,
    topicTitle: meta.topicTitle,
    toolSteps: chatRes.steps ?? [],
    webSources: chatRes.webSources ?? disclosure?.webSources ?? turn.webSources ?? [],
    degraded: chatRes.degraded || 'none',
    modelId: meta.modelId ?? turn.modelId,
    elapsedMs:
      typeof chatRes.observability?.elapsedMs === 'number'
        ? chatRes.observability.elapsedMs
        : null,
    error: isFailedStatus ? errorMessageFromCode(meta.errorCode ?? chatRes.degraded, meta.answer) : null,
    errorCode: isFailedStatus ? (meta.errorCode ?? chatRes.degraded) : null,
  };
}

/**
 * 60fps 流式渲染合帧器：
 * 将同一渲染帧（~16.6ms）内高频涌入的多次 SSE delta 合并为最多 1 次 React 状态广播，
 * 并在 done / error / finally 时立即取消挂起帧，确保既零丢字又不覆盖终态。
 */
function createDeltaFrameCoalescer(apply: (latestText: string) => void) {
  let pendingText: string | null = null;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    rafId = null;
    timerId = null;
    if (pendingText !== null) {
      const latest = pendingText;
      pendingText = null;
      apply(latest);
    }
  };

  return {
    push(text: string) {
      pendingText = text;
      if (rafId !== null || timerId !== null) return;
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        rafId = window.requestAnimationFrame(flush);
      } else {
        timerId = setTimeout(flush, 16);
      }
    },
    cancel() {
      pendingText = null;
      if (rafId !== null && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafId);
      }
      if (timerId !== null) {
        clearTimeout(timerId);
      }
      rafId = null;
      timerId = null;
    },
  };
}

/**
 * 持久化流式发送一轮对话（与页面组件卸载完全解耦）：
 *  - 自动确保存在已落库的 conversationId；
 *  - 携带 operationId 幂等键防双写；
 *  - 切去其他页面时流式接收与 Store 更新继续运行，切回首页即刻无损恢复！
 */
type StreamDoneData = Extract<import('../../types').ConversationStreamEvent, { event: 'done' }>['data'];
type StreamHandlers = {
  onStatus: (data: Extract<import('../../types').ConversationStreamEvent, { event: 'status' }>['data']) => void;
  onDelta: (text: string) => void;
  onDone: (data: StreamDoneData) => void;
  onError: (data: Extract<import('../../types').ConversationStreamEvent, { event: 'error' }>['data']) => void;
};

/** 共享的 SSE 持久化流式执行器：统一挂载 AbortController、token 防迟到帧与活跃会话隔离，避免 send/retry 分叉。 */
async function runPersistedStreamTurn(opts: {
  vaultId: string | null | undefined;
  store: StoreInternal;
  convId: string;
  fallbackConv: Conversation | null;
  turnId: string;
  operationId: string;
  applyMeta: {
    candidateSources?: WorkspaceAiReference[];
    droppedCandidates?: Array<{ ref: string; section: string; reason: string }>;
    withheldNotes?: CompanionTurn['withheldNotes'];
    longTermMemoryEnabled: boolean;
    allowLongTermMemory: boolean;
    allowHistoryRetrieval: boolean;
    selectedResourceCount: number;
    topicId: string | null;
    topicTitle: string | null;
    contextFailed: boolean;
    previewScene: string | null;
  };
  openStream: (handlers: StreamHandlers, signal: AbortSignal) => Promise<void>;
  returnFallbackOnTruncatedEnd: boolean;
}): Promise<PersistedSendResult | null> {
  const { vaultId, store, convId, fallbackConv, turnId, operationId, applyMeta, openStream } = opts;
  store.cancelledConvIds.delete(convId);
  const controller = new AbortController();
  const streamToken = ++store.streamSeq;
  store.activeStreams.set(convId, { turnId, operationId, controller, token: streamToken });

  const isCurrent = () =>
    !controller.signal.aborted
    && !store.cancelledConvIds.has(convId)
    && store.activeStreams.get(convId)?.token === streamToken;
  const clearStreamIfCurrent = () => {
    if (store.activeStreams.get(convId)?.token === streamToken) store.activeStreams.delete(convId);
  };

  let donePayload: StreamDoneData | null = null;
  let streamError: { error: string; status: number; message: string } | null = null;
  const deltaCoalescer = createDeltaFrameCoalescer((latestText) => {
    if (!isCurrent() || store.snapshot.activeConversationId !== convId) return;
    emit(store, {
      turns: store.snapshot.turns.map((t) =>
        t.id === turnId ? { ...t, answer: latestText, loading: true, persistedStatus: 'streaming' } : t,
      ),
    });
  });

  try {
    await openStream(
      {
        onStatus: (data) => {
          if (!isCurrent() || store.snapshot.activeConversationId !== convId) return;
          emit(store, {
            turns: store.snapshot.turns.map((t) =>
              t.id === turnId
                ? {
                  ...t,
                  conversationId: convId,
                  assistantMessageId: data.messageId || t.assistantMessageId,
                  messageSeq: data.seq ?? t.messageSeq,
                  persistedStatus: data.status,
                  loading: data.status === 'pending' || data.status === 'streaming',
                  cancelled: data.status === 'interrupted',
                }
                : t,
            ),
          });
        },
        onDelta: (text) => {
          if (!isCurrent()) return;
          deltaCoalescer.push(text);
        },
        onDone: (data) => {
          deltaCoalescer.cancel();
          if (!isCurrent()) return;
          donePayload = data;
        },
        onError: (data) => {
          deltaCoalescer.cancel();
          if (!isCurrent()) return;
          streamError = { error: data.error, status: data.status, message: data.message };
        },
      },
      controller.signal,
    );
    deltaCoalescer.cancel();
    if (controller.signal.aborted || store.cancelledConvIds.has(convId)) return null;

    if (donePayload) {
      const done = donePayload as StreamDoneData;
      const latestConv = done.conversation ?? fallbackConv ?? store.snapshot.activeConversation!;
      const finalStatus: 'complete' | 'interrupted' | 'failed' =
        done.status === 'interrupted' ? 'interrupted' : done.status === 'failed' ? 'failed' : 'complete';
      clearStreamIfCurrent();
      if (store.snapshot.activeConversationId === convId) {
        emit(store, {
          activeConversation: latestConv,
          generating: false,
          turns: store.snapshot.turns.map((t) => {
            if (t.id !== turnId) return t;
            if (done.response) {
              return applyResponseToTurn(t, done.response, {
                conversationId: convId,
                userMessageId: done.userMessageId,
                assistantMessageId: done.assistantMessageId,
                status: finalStatus,
                answer: done.answer,
                modelId: done.modelId,
                errorCode: done.errorCode ?? null,
                ...applyMeta,
              });
            }
            return {
              ...t,
              conversationId: convId,
              userMessageId: done.userMessageId,
              assistantMessageId: done.assistantMessageId,
              persistedStatus: finalStatus,
              loading: false,
              cancelled: finalStatus === 'interrupted',
              status: finalStatus === 'failed' ? null : 'answered',
              answer: done.answer || null,
              degraded: done.degraded ?? 'none',
              modelId: done.modelId ?? t.modelId,
              error: finalStatus === 'failed' ? errorMessageFromCode(done.errorCode ?? done.degraded, done.answer) : null,
              errorCode: finalStatus === 'failed' ? (done.errorCode ?? done.degraded) : null,
            };
          }),
        });
      }
      void refreshConversationList(vaultId);
      return {
        conversation: latestConv,
        turnId,
        userMessageId: done.userMessageId,
        assistantMessageId: done.assistantMessageId,
        status: done.status,
        answer: done.answer,
        response: done.response ?? null,
        degraded: done.degraded,
        errorCode: done.errorCode ?? null,
      };
    }

    clearStreamIfCurrent();
    if (streamError) {
      const errObj = streamError as { error: string; status: number; message: string };
      if (store.snapshot.activeConversationId === convId) {
        await syncConversationDetail(store, convId).catch(() => {});
      }
      void refreshConversationList(vaultId);
      throw new ApiError(errObj.status, { error: errObj.error, message: errObj.message });
    }

    if (store.snapshot.activeConversationId === convId) {
      await syncConversationDetail(store, convId).catch(() => {});
    }
    if (!opts.returnFallbackOnTruncatedEnd) return null;
    const latestTurn = store.snapshot.turns.find((t) => t.id === turnId || t.operationId === operationId);
    return {
      conversation: (store.snapshot.activeConversationId === convId ? store.snapshot.activeConversation : null) ?? fallbackConv!,
      turnId: latestTurn?.id ?? turnId,
      userMessageId: latestTurn?.userMessageId ?? null,
      assistantMessageId: latestTurn?.assistantMessageId ?? null,
      status: latestTurn?.persistedStatus ?? 'interrupted',
      answer: latestTurn?.answer ?? '',
      response: null,
      degraded: latestTurn?.degraded ?? null,
      errorCode: latestTurn?.errorCode ?? null,
    };
  } catch (error) {
    deltaCoalescer.cancel();
    clearStreamIfCurrent();
    if (controller.signal.aborted || store.cancelledConvIds.has(convId)) return null;
    if (store.snapshot.activeConversationId === convId) {
      await syncConversationDetail(store, convId).catch(() => {
        const code = error instanceof ApiError ? String(error.body?.error ?? '') : '';
        emit(store, {
          generating: false,
          turns: store.snapshot.turns.map((t) =>
            t.id === turnId
              ? { ...t, loading: false, persistedStatus: 'failed', error: errorMessageFromCode(code, ''), errorCode: code || 'turn_failed' }
              : t,
          ),
        });
      });
    }
    throw error;
  } finally {
    deltaCoalescer.cancel();
    reconcileAfterStreamEnd(store, convId, streamToken);
  }
}

export async function sendPersistedTurn(
  vaultId: string | null | undefined,
  params: {
    turnId: string;
    input: CompanionChatInput;
    topicId: string | null;
    topicTitle: string | null;
    modelId: string | null;
    longTermMemoryEnabled: boolean;
    allowLongTermMemory: boolean;
    allowHistoryRetrieval: boolean;
    selectedResourceCount: number;
    candidateSources?: WorkspaceAiReference[];
    droppedCandidates?: Array<{ ref: string; section: string; reason: string }>;
    withheldNotes?: CompanionTurn['withheldNotes'];
    contextFailed?: boolean;
    previewScene?: string | null;
    preStreamSignal?: AbortSignal;
    targetConversationId?: string | null;
    expectedSelectionSeq?: number;
  },
): Promise<PersistedSendResult | null> {
  if (params.preStreamSignal?.aborted) return null;
  const store = getStore(vaultId);
  if (params.expectedSelectionSeq !== undefined && store.selectionSeq !== params.expectedSelectionSeq) return null;
  if (params.targetConversationId !== undefined && store.snapshot.activeConversationId !== params.targetConversationId) return null;
  const turnOpId = params.input.operationId || newOperationId();

  // 1) 确保已有一个 SQLite 持久化的 conversationId
  let conversation = store.snapshot.activeConversation;
  let conversationId = store.snapshot.activeConversationId;
  if (!conversationId || !conversation) {
    const createSeq = store.selectionSeq;
    const created = await api.createConversation(
      { topicId: params.topicId ?? undefined, operationId: `create-${turnOpId}`, setActive: true },
      params.preStreamSignal,
    );
    if (params.preStreamSignal?.aborted || store.selectionSeq !== createSeq) return null;
    conversation = created.conversation;
    conversationId = created.conversation.id;
    emit(store, {
      activeConversationId: conversationId,
      activeConversation: conversation,
      conversations: [conversation, ...store.snapshot.conversations.filter((c) => c.id !== conversation!.id)],
    });
  }
  if (params.preStreamSignal?.aborted) return null;

  const ensuredConvId = conversationId;
  const hasTurn = store.snapshot.turns.some((t) => t.id === params.turnId);
  const baseTurns = hasTurn
    ? store.snapshot.turns.map((t) =>
      t.id === params.turnId
        ? { ...t, conversationId: ensuredConvId, operationId: turnOpId, loading: true, cancelled: false, error: null, errorCode: null }
        : t,
    )
    : [
      ...store.snapshot.turns,
      createBaseCompanionTurn({
        id: params.turnId,
        conversationId: ensuredConvId,
        operationId: turnOpId,
        userText: params.input.input,
        explicitIntent: params.input.intent ?? null,
        topicId: params.topicId,
        topicTitle: params.topicTitle,
        modelId: params.modelId,
        memoryRequested: params.allowLongTermMemory,
        resolveHistoryEnabled: params.allowHistoryRetrieval,
        selectedResourceCount: params.selectedResourceCount,
      }),
    ];
  emit(store, { turns: baseTurns, generating: true, lastError: null });

  return runPersistedStreamTurn({
    vaultId,
    store,
    convId: ensuredConvId,
    fallbackConv: conversation,
    turnId: params.turnId,
    operationId: turnOpId,
    applyMeta: {
      candidateSources: params.candidateSources,
      droppedCandidates: params.droppedCandidates,
      withheldNotes: params.withheldNotes,
      longTermMemoryEnabled: params.longTermMemoryEnabled,
      allowLongTermMemory: params.allowLongTermMemory,
      allowHistoryRetrieval: params.allowHistoryRetrieval,
      selectedResourceCount: params.selectedResourceCount,
      topicId: params.topicId,
      topicTitle: params.topicTitle,
      contextFailed: params.contextFailed ?? false,
      previewScene: params.previewScene ?? null,
    },
    openStream: (handlers, signal) =>
      api.streamConversationMessage(ensuredConvId, { ...params.input, operationId: turnOpId }, handlers, signal),
    returnFallbackOnTruncatedEnd: true,
  });
}

/** 失败/中断后原地重试（调用后端 POST /api/conversations/:id/retry/stream），绝不重复插入用户消息！ */
export async function retryPersistedTurn(
  vaultId: string | null | undefined,
  turn: CompanionTurn,
  params: {
    input: RetryConversationTurnInput;
    longTermMemoryEnabled: boolean;
    allowLongTermMemory: boolean;
    allowHistoryRetrieval: boolean;
    selectedResourceCount: number;
  },
): Promise<PersistedSendResult | null> {
  const store = getStore(vaultId);
  const convId = turn.conversationId ?? store.snapshot.activeConversationId;
  if (!convId) return null;

  const targetMessageId = turn.assistantMessageId ?? turn.userMessageId ?? undefined;
  const retryOpId = params.input.operationId || newOperationId();
  emit(store, {
    generating: true,
    turns: store.snapshot.turns.map((t) =>
      t.id === turn.id
        ? { ...t, loading: true, cancelled: false, persistedStatus: 'pending', answer: null, error: null, errorCode: null }
        : t,
    ),
  });

  return runPersistedStreamTurn({
    vaultId,
    store,
    convId,
    fallbackConv: store.snapshot.activeConversation,
    turnId: turn.id,
    operationId: retryOpId,
    applyMeta: {
      longTermMemoryEnabled: params.longTermMemoryEnabled,
      allowLongTermMemory: params.allowLongTermMemory,
      allowHistoryRetrieval: params.allowHistoryRetrieval,
      selectedResourceCount: params.selectedResourceCount,
      topicId: turn.topicId,
      topicTitle: turn.topicTitle,
      contextFailed: false,
      previewScene: null,
    },
    openStream: (handlers, signal) =>
      api.streamRetryConversationTurn(convId, { ...params.input, messageId: targetMessageId, operationId: retryOpId }, handlers, signal),
    returnFallbackOnTruncatedEnd: false,
  });
}

/** 显式取消服务端正在进行的生成：立即同步中止前端 SSE 与复位按钮状态，再以有界超时通知服务端并对账已落库内容。 */
export async function cancelPersistedTurn(
  vaultId: string | null | undefined,
  conversationId?: string | null,
): Promise<{ cancelled: boolean; messageId: string | null }> {
  const store = getStore(vaultId);
  const targetId = conversationId ?? store.snapshot.activeConversationId;
  if (!targetId) {
    emit(store, { generating: false, turns: clearLoadingFlagOnTurns(store.snapshot.turns) });
    return { cancelled: false, messageId: null };
  }
  stopPolling(store, targetId);
  store.cancelledConvIds.add(targetId);
  const active = store.activeStreams.get(targetId);
  if (active) {
    active.controller.abort();
    store.activeStreams.delete(targetId);
  }
  // 立即同步乐观复位当前激活会话的按钮与 loading 态，绝不因网络慢/断连卡死停止按钮
  if (store.snapshot.activeConversationId === targetId) {
    emit(store, { generating: false, turns: clearLoadingFlagOnTurns(store.snapshot.turns) });
  }

  const cancelCtrl = new AbortController();
  const timeoutId = typeof globalThis.setTimeout === 'function'
    ? globalThis.setTimeout(() => cancelCtrl.abort(), 4000)
    : null;
  let res: { cancelled: boolean; messageId: string | null };
  try {
    res = await api.cancelConversationTurn(targetId, cancelCtrl.signal);
  } catch {
    res = { cancelled: false, messageId: null };
  } finally {
    if (timeoutId !== null && typeof globalThis.clearTimeout === 'function') globalThis.clearTimeout(timeoutId);
  }

  if (store.snapshot.activeConversationId === targetId && !store.activeStreams.has(targetId)) {
    await syncConversationDetail(store, targetId).catch(() => {
      if (store.snapshot.activeConversationId === targetId) {
        emit(store, { generating: false, turns: clearLoadingFlagOnTurns(store.snapshot.turns) });
      }
    });
  }
  return res;
}
