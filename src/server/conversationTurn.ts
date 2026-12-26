/**
 * 一轮对话的编排（DESKTOP-003A §03 + CONVERSATION-001 跨页解耦、幂等、增量落库与重试）。
 *
 * 职责：把一轮真实发生的事可靠地持久化到 SQLite，同时让生成任务脱离单次 HTTP / 页面组件生命周期：
 *  1. 用户原话先落库（支持 operationId 幂等，防止重试双写；就算模型不可用，原话也不会丢）；
 *  2. 助手消息以 pending 落库，流式过程中节流增量持久化到 SQLite，最终落成 complete / interrupted / failed；
 *  3. 客户端切页导致 SSE 断开时仅卸载监听，不中止服务端生成任务；仅显式 /cancel、删会话或停机时中断；
 *  4. 取消/异常中断后保留已增量落库的真实部分文本，绝不覆写丢弃半截内容，也不伪装成 complete；
 *  5. 失败/中断后支持原地 retryTurn：复用已有用户消息重新生成，绝不重复插入问题或重复回复；
 *  6. 删除会话后立即中止在途任务，迟到回包检测会话已不存在时直接丢弃，绝不重建会话；
 *  7. 正常完成后刷新长会话持久化摘要（保留全部原始消息不删任何一条）。
 */
import { z } from 'zod';
import { getConfiguredModelId } from './aiSettings';
import { COMPANION_PROMPT_VERSION, respond, type CompanionResponse, type chatInput } from './companion';
import type { ContextDisclosure } from './contextEngine';
import {
  appendUserMessage,
  beginAssistantMessage,
  cancelTurn,
  conversationExists,
  findRetryTarget,
  findTurnByOperationId,
  getConversation,
  getInflightRecord,
  notifyInflightDelta,
  notifyInflightStatus,
  patchAssistantMessageIfExists,
  refreshConversationSummary,
  registerTurn,
  releaseTurn,
  resetAssistantMessageForRetry,
  saveAssistantStreamProgress,
  setInflightPromise,
  subscribeInflightTurn,
  type ConversationMessageRow,
  type ConversationRow,
  type PartnerModeName,
} from './conversationService';
import { WorkspaceError } from './workspaceApi';

export type TurnHooks = {
  /** 回答增量（只推 `answer` 字段，已是可显示文本）。 */
  onDelta?: (visibleText: string) => void;
  /** 状态变化：pending → streaming → complete / interrupted / failed。 */
  onStatus?: (status: ConversationMessageRow['status'], message: ConversationMessageRow) => void;
};

export type ConversationTurnResult = {
  conversation: ConversationRow;
  userMessage: ConversationMessageRow;
  assistantMessage: ConversationMessageRow;
  response: CompanionResponse;
  /** 本轮真实使用的模型 id（未配置时为 null，绝不会编造）。 */
  modelId: string | null;
  /** 命中 operationId 幂等重放时为 true。 */
  replayed?: boolean;
};

export const retryTurnInput = z.strictObject({
  /** 可选：指定要重试的助手消息或用户消息 ID；缺省则重试该会话最新一轮。 */
  messageId: z.string().trim().min(1).max(200).optional(),
  useMemory: z.boolean().optional(),
  useMcp: z.boolean().optional(),
  useWeb: z.boolean().optional(),
  partnerMode: z.enum(['auto', 'tutor', 'practice', 'thinking', 'free']).optional(),
  resolveHistory: z.boolean().optional(),
  topicId: z.string().trim().max(200).optional(),
  refs: z.array(z.string().trim().max(200)).max(8).optional(),
  operationId: z.string().trim().min(1).max(200).optional(),
  timezone: z.string().trim().max(100).optional(),
});

/** 流式增量落库节流：每 200ms 或每新增 24 字落盘一次 SQLite，确保异常崩溃重启可恢复已生成内容。 */
const STREAM_PERSIST_INTERVAL_MS = 200;
const STREAM_PERSIST_MIN_DELTA_CHARS = 24;

function errorCodeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'error' in error) {
    const code = (error as { error?: unknown }).error;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.length > 0) return code;
  }
  return 'turn_failed';
}

function synthesizeReplayResponse(message: ConversationMessageRow): CompanionResponse {
  const disclosure = (message.disclosure ?? null) as ContextDisclosure | null;
  const policyObj = (message.policy && typeof message.policy === 'object')
    ? message.policy as CompanionResponse['policy']
    : {
      behaviors: ['respond'],
      maxInitiative: 0,
      scene: disclosure?.scene ?? 'general',
      allowMemory: message.allowMemory,
      toolScopes: [],
      tone: '自然简洁',
      notes: [],
    };
  return {
    status: 'answered',
    intent: {
      intent: (message.intent as CompanionResponse['intent']['intent']) ?? 'chat',
      others: [],
      confidence: 'high',
      needsConfirmation: false,
      question: null,
      candidates: [],
      signals: ['replayed_idempotent_turn'],
    },
    policy: policyObj,
    partner: {
      mode: (message.partnerMode as CompanionResponse['partner']['mode']) ?? 'free',
      label: '对话伙伴',
      source: 'auto',
      reason: '幂等重放已持久化的完成消息',
      description: '已保存的历史回答',
    },
    answer: message.content,
    question: null,
    candidates: [],
    citations: [],
    disclosure,
    degraded: message.degraded ?? 'none',
    observability: {
      promptVersion: message.promptVersion ?? COMPANION_PROMPT_VERSION,
      signals: ['replayed_idempotent_turn'],
      confidence: 'high',
      contextStats: null,
      toolScopeCount: 0,
      elapsedMs: 0,
    },
  };
}

/**
 * 内部核心执行器：在后台独立于单次 HTTP 请求运行一轮模型响应并持续落库。
 * `callerSignal` 仅用于卸载当前请求监听，**不会**中止后台生成任务（除非显式 abortOnCallerSignal=true）。
 */
async function executePersistedTurn(params: {
  accountId: string;
  conversationId: string;
  userMessage: ConversationMessageRow;
  assistantMessage: ConversationMessageRow;
  input: z.infer<typeof chatInput>;
  modelId: string | null;
  operationId: string | null;
  callerSignal?: AbortSignal;
  hooks: TurnHooks;
  abortOnCallerSignal?: boolean;
}): Promise<ConversationTurnResult> {
  const {
    accountId, conversationId, userMessage, assistantMessage, input,
    modelId, operationId, callerSignal, hooks, abortOnCallerSignal = false,
  } = params;

  const taskController = new AbortController();
  const onCallerAbort = () => {
    if (abortOnCallerSignal) taskController.abort();
  };
  if (abortOnCallerSignal && callerSignal) {
    if (callerSignal.aborted) taskController.abort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  registerTurn({
    conversationId,
    messageId: assistantMessage.id,
    userMessageId: userMessage.id,
    controller: taskController,
    operationId,
  });

  // 挂载当前调用方的流式监听；若调用方（如切页断开的 SSE）中止，仅卸载监听不杀后台任务。
  let unsubscribe = subscribeInflightTurn(conversationId, {
    onStatus: hooks.onStatus,
    onDelta: hooks.onDelta,
  });
  const detachListener = () => {
    unsubscribe();
    unsubscribe = () => {};
  };
  if (callerSignal) {
    if (callerSignal.aborted) detachListener();
    else callerSignal.addEventListener('abort', detachListener, { once: true });
  }

  notifyInflightStatus(conversationId, 'pending', assistantMessage);

  const runPromise: Promise<ConversationTurnResult> = (async () => {
    let latestVisible = '';
    let lastPersistedLen = 0;
    let lastPersistedAt = 0;

    const streamingMsg = patchAssistantMessageIfExists(assistantMessage.id, { status: 'streaming' });
    if (!streamingMsg) {
      throw new WorkspaceError(404, 'conversation_not_found');
    }
    notifyInflightStatus(conversationId, 'streaming', streamingMsg);

    const persistDelta = (visible: string) => {
      if (!visible || taskController.signal.aborted) return;
      latestVisible = visible;
      notifyInflightDelta(conversationId, assistantMessage.id, visible);
      const now = Date.now();
      const firstNonEmpty = lastPersistedLen === 0 && visible.length > 0;
      const enoughChars = visible.length - lastPersistedLen >= STREAM_PERSIST_MIN_DELTA_CHARS;
      const enoughTime = now - lastPersistedAt >= STREAM_PERSIST_INTERVAL_MS && visible.length !== lastPersistedLen;
      if (firstNonEmpty || enoughChars || enoughTime) {
        saveAssistantStreamProgress(assistantMessage.id, visible);
        lastPersistedLen = visible.length;
        lastPersistedAt = now;
      }
    };

    try {
      taskController.signal.throwIfAborted();
      const response = await respond(accountId, input, taskController.signal, {
        conversationId,
        excludeUserSeq: userMessage.seq,
        ...(input.partnerMode ? { partnerMode: input.partnerMode as PartnerModeName } : {}),
        onDelta: (visible: string) => persistDelta(visible),
      });
      // 本地澄清与部分上游即使在取消后也会正常返回。写入完成状态前再确认一次。
      taskController.signal.throwIfAborted();

      // 删除竞态防护：模型返回后若会话已被删除，绝不重建也不写库！
      if (!conversationExists(conversationId)) {
        throw new WorkspaceError(404, 'conversation_not_found');
      }

      const disclosure = response.disclosure ?? null;
      const answer = response.answer ?? response.question ?? latestVisible;
      const isFailureDegraded =
        response.degraded === 'outbound_denied'
        || response.degraded === 'invalid_response'
        || response.degraded === 'authorization_revoked';
      const finalStatus = isFailureDegraded ? 'failed' : 'complete';
      const finalErrorCode = isFailureDegraded ? (response.errorCode ?? response.degraded) : null;

      const updated = patchAssistantMessageIfExists(assistantMessage.id, {
        content: answer,
        status: finalStatus,
        intent: response.intent?.intent ?? input.intent ?? null,
        disclosure,
        sentRefs: disclosure?.sent ?? [],
        citedRefs: disclosure?.cited ?? [],
        memoryDerived: disclosure?.memorySent === true,
        allowMemory: disclosure?.allowMemory !== false,
        sentItems: disclosure?.sent?.length ?? 0,
        degraded: response.degraded,
        errorCode: finalErrorCode,
        policy: response.policy,
        ...(modelId ? { modelId } : {}),
      });
      if (!updated) {
        throw new WorkspaceError(404, 'conversation_not_found');
      }
      notifyInflightStatus(conversationId, updated.status, updated);

      // 长会话摘要增量刷新（纯本地确定性提炼，绝不删除任何原始消息）
      if (updated.status === 'complete' && conversationExists(conversationId)) {
        try {
          refreshConversationSummary(conversationId);
        } catch {
          // 摘要刷新失败不影响已落库的完整原文消息
        }
      }

      const latestConversation = getConversation(conversationId);
      return {
        conversation: latestConversation,
        userMessage,
        assistantMessage: updated,
        response,
        modelId,
      };
    } catch (error) {
      const cancelled = taskController.signal.aborted;
      // 停机已封存当前消息，或同一消息已由重试接管。迟到的异常不能覆盖它。
      if (getInflightRecord(conversationId)?.controller !== taskController) throw error;
      const code = cancelled ? 'cancelled' : errorCodeOf(error);

      // 会话已删除时直接退出，绝不重建任何记录
      if (!conversationExists(conversationId)) {
        throw new WorkspaceError(404, 'conversation_not_found');
      }

      const persisted = patchAssistantMessageIfExists(assistantMessage.id, {
        status: cancelled ? 'interrupted' : 'failed',
        // 真实保留流式已生成的半截内容，绝不覆写清空；未生成时留空串由前端按 status 展示真实状态
        content: latestVisible,
        degraded: cancelled ? 'interrupted' : 'failed',
        errorCode: code,
        ...(modelId ? { modelId } : {}),
      });
      if (persisted) {
        notifyInflightStatus(conversationId, persisted.status, persisted);
      }
      throw error;
    } finally {
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
        callerSignal.removeEventListener('abort', detachListener);
      }
      detachListener();
      if (getInflightRecord(conversationId)?.controller === taskController) {
        releaseTurn(conversationId, assistantMessage.id);
      }
    }
  })();

  setInflightPromise(conversationId, runPromise);
  return runPromise;
}

/**
 * 执行一轮：先落库用户原话 → 后台流式调模型并增量落库 → 最终确认状态。
 *
 * 关键特性：
 *  - 支持 `input.operationId` 幂等：重复提交不会双写用户消息也不会重复调用模型；
 *  - 客户端断连（切页）不会中止服务端生成任务；仅显式 `cancelConversationTurn` / 删除会话 / 停机才会中断。
 */
export async function sendTurn(
  accountId: string,
  conversationId: string,
  input: z.infer<typeof chatInput>,
  signal: AbortSignal,
  hooks: TurnHooks = {},
): Promise<ConversationTurnResult> {
  const conversation = getConversation(conversationId);
  const operationId = input.operationId?.trim() || null;

  // 1) 检查是否正在运行中
  const running = getInflightRecord(conversationId);
  if (running) {
    if (operationId && running.operationId === operationId && running.promise) {
      // 同 operationId 重入：复用在途任务并补挂流式监听
      const unsub = subscribeInflightTurn(conversationId, {
        onStatus: hooks.onStatus,
        onDelta: hooks.onDelta,
      });
      const detach = () => unsub();
      if (signal.aborted) detach();
      else signal.addEventListener('abort', detach, { once: true });
      if (running.partialContent) hooks.onDelta?.(running.partialContent);
      try {
        return (await running.promise) as ConversationTurnResult;
      } finally {
        signal.removeEventListener('abort', detach);
        detach();
      }
    }
    throw new WorkspaceError(409, 'conversation_turn_in_progress');
  }

  // 2) operationId 幂等查重（已完成直接返回，未完成/失败则复用原用户消息原地重试，绝不双写）
  if (operationId) {
    const existing = findTurnByOperationId(conversationId, operationId);
    if (existing) {
      if (existing.assistantMessage?.status === 'complete') {
        const replay = synthesizeReplayResponse(existing.assistantMessage);
        hooks.onStatus?.('complete', existing.assistantMessage);
        return {
          conversation: getConversation(conversationId),
          userMessage: existing.userMessage,
          assistantMessage: existing.assistantMessage,
          response: replay,
          modelId: existing.assistantMessage.modelId,
          replayed: true,
        };
      }
      // 同一 operationId 上次失败或中断：不重复插用户消息，原地重试助手消息
      const modelId = getConfiguredModelId();
      const partnerMode = (input.partnerMode ?? conversation.partnerMode) as PartnerModeName;
      const assistant = existing.assistantMessage
        ? resetAssistantMessageForRetry(existing.assistantMessage.id, {
          partnerMode,
          intent: input.intent ?? 'auto',
          modelId,
          promptVersion: COMPANION_PROMPT_VERSION,
          requestId: `conv-${conversationId}-${existing.userMessage.seq}-retry-${Date.now()}`,
        })
        : beginAssistantMessage({
          conversationId,
          partnerMode,
          intent: input.intent ?? 'auto',
          modelId,
          promptVersion: COMPANION_PROMPT_VERSION,
          requestId: `conv-${conversationId}-${existing.userMessage.seq}`,
          policy: null,
        });
      return executePersistedTurn({
        accountId,
        conversationId,
        userMessage: existing.userMessage,
        assistantMessage: assistant,
        input: { ...input, input: existing.userMessage.content },
        modelId,
        operationId,
        callerSignal: signal,
        hooks,
      });
    }
  }

  // 从检查在途任务到登记轮次保持同步，不能让并发请求插入另一条用户消息。
  const modelId = getConfiguredModelId();
  const userMessage = appendUserMessage(conversationId, input.input, { operationId });

  const assistant = beginAssistantMessage({
    conversationId,
    partnerMode: (input.partnerMode ?? conversation.partnerMode) as PartnerModeName,
    intent: input.intent ?? 'auto',
    modelId,
    promptVersion: COMPANION_PROMPT_VERSION,
    requestId: operationId ?? `conv-${conversationId}-${userMessage.seq}`,
    policy: null,
  });

  return executePersistedTurn({
    accountId,
    conversationId,
    userMessage,
    assistantMessage: assistant,
    input,
    modelId,
    operationId,
    callerSignal: signal,
    hooks,
  });
}

/**
 * 失败/中断后原地重试：复用已保存的原始用户消息，绝不重复插入用户消息或制造重复回复。
 */
export async function retryTurn(
  accountId: string,
  conversationId: string,
  options: z.infer<typeof retryTurnInput>,
  signal: AbortSignal,
  hooks: TurnHooks = {},
): Promise<ConversationTurnResult> {
  const conversation = getConversation(conversationId);
  if (getInflightRecord(conversationId)) {
    throw new WorkspaceError(409, 'conversation_turn_in_progress');
  }

  const { userMessage, assistantMessage } = findRetryTarget(conversationId, options.messageId);
  const modelId = getConfiguredModelId();
  const partnerMode = (options.partnerMode ?? conversation.partnerMode) as PartnerModeName;
  const intentForRetry = (assistantMessage?.intent as z.infer<typeof chatInput>['intent']) ?? undefined;

  const targetAssistant = assistantMessage
    ? resetAssistantMessageForRetry(assistantMessage.id, {
      partnerMode,
      intent: intentForRetry ?? 'auto',
      modelId,
      promptVersion: COMPANION_PROMPT_VERSION,
      requestId: options.operationId ?? `conv-${conversationId}-${userMessage.seq}-retry-${Date.now()}`,
    })
    : beginAssistantMessage({
      conversationId,
      partnerMode,
      intent: intentForRetry ?? 'auto',
      modelId,
      promptVersion: COMPANION_PROMPT_VERSION,
      requestId: options.operationId ?? `conv-${conversationId}-${userMessage.seq}-retry-${Date.now()}`,
      policy: null,
    });

  const retryInput: z.infer<typeof chatInput> = {
    input: userMessage.content,
    ...(intentForRetry ? { intent: intentForRetry } : {}),
    ...(options.topicId ?? conversation.topicId ? { topicId: (options.topicId ?? conversation.topicId)! } : {}),
    ...(options.refs ? { refs: options.refs } : {}),
    ...(typeof options.useMemory === 'boolean' ? { useMemory: options.useMemory } : {}),
    ...(typeof options.useMcp === 'boolean' ? { useMcp: options.useMcp } : {}),
    ...(typeof options.useWeb === 'boolean' ? { useWeb: options.useWeb } : {}),
    ...(options.partnerMode ? { partnerMode: options.partnerMode } : {}),
    ...(typeof options.resolveHistory === 'boolean' ? { resolveHistory: options.resolveHistory } : {}),
    ...(options.operationId ? { operationId: options.operationId } : {}),
    page: 'home',
  };

  return executePersistedTurn({
    accountId,
    conversationId,
    userMessage,
    assistantMessage: targetAssistant,
    input: retryInput,
    modelId,
    operationId: options.operationId ?? null,
    callerSignal: signal,
    hooks,
  });
}

/** 供路由使用：用户点「停止」时如实返回是否真有一轮在跑。 */
export function cancelConversationTurn(conversationId: string, operationId?: string): { cancelled: boolean; messageId: string | null } {
  return cancelTurn(conversationId, operationId);
}
