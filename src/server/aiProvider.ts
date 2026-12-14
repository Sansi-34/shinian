import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, streamText } from 'ai';
import { z } from 'zod';
import {
  AiError,
  createGuardedFetch,
  ensureMasterKey,
  getAiTestTimeoutMs,
  getAiTimeoutMs,
  type AiErrorCode,
} from './aiSettings';
import {
  OutboundDenied,
  assertOutboundGrant,
  declareOutbound,
  grantForScene,
  logOutbound,
  logOutboundDenied,
  recheckGrantAtSend,
  type OutboundAttestation,
  type OutboundDeclaration,
  type OutboundGrant,
  type OutboundLedger,
  type OutboundSource,
  type SendTimeAuth,
} from './outboundGuard';
import { resolvePolicy } from './contextPolicy';
import { effectiveMemoryAllowed, readLongTermMemoryState } from './workspaceSettings';
import { getOfflineOnly, isLoopbackUrl } from '../core/runtimeState';

export type { OutboundAttestation, OutboundGrant, OutboundLedger } from './outboundGuard';
export { OutboundDenied } from './outboundGuard';

export const TEST_SYSTEM_PROMPT = '你是连接测试助手。';
export const TEST_USER_PROMPT = '请只回复：连接正常';

export const SUGGESTION_SYSTEM_PROMPT = [
  '你是「拾念」的 AI 辅助助手。围绕用户当前的一个念想，给出一个具体、低负担、能马上开始的小尝试。',
  '只输出一个 JSON 对象，不要输出解释、Markdown 或代码围栏。JSON 字段：',
  '{"kind":"executable|defer|clarify","step":string|null,"why":string,"estimatedMinutes":number|null,"question":string|null,"sources":[{"attemptId":string,"note":string}]}',
  '规则：',
  '- 用户表达忙碌、犹豫或暂时搁置时，kind 用 "defer"，step 为 null，question 为 null，why 说明尊重暂缓。',
  '- 信息不足时，kind 用 "clarify"，step 为 null，estimatedMinutes 为 null，question 只问一个关键问题。',
  '- 其余情况 kind 用 "executable"，step 是一个具体、低负担、能开始的小步骤（不超过 200 字），estimatedMinutes 为 1–120 的整数或 null，question 为 null。',
  '- 如果用户提供了「参考的旧经验」，sources 只能使用其中列出的 attemptId；executable 在有旧经验时至少引用 1 条；defer/clarify 可以引用 0 到所选来源数量。',
  '- 没有提供旧经验时，sources 必须为 []。',
  '- sources[].note 用一句简短说明这条旧经验如何支持当前建议，不超过 200 字。',
  '- 不要在 step/why/question 等用户可读文字中写 attemptId、方括号来源 ID 或内部标识；这些只放在 sources 字段。',
  '- 不编造用户的经历、成果、截止日期或已掌握的能力；不编造旧经验来源。',
  '- 不调用任何工具。',
  '- 简短。',
].join('\n');

export const suggestionSchema = z.object({
  kind: z.enum(['executable', 'defer', 'clarify']),
  step: z.string().trim().max(200).nullable(),
  why: z.string().trim().min(1).max(300),
  estimatedMinutes: z.number().int().min(1).max(120).nullable(),
  question: z.string().trim().min(1).max(200).nullable(),
  sources: z
    .array(
      z.object({
        attemptId: z.string().min(1).max(120),
        note: z.string().trim().min(1).max(200),
      })
    )
    .max(3),
});

export type Suggestion = z.infer<typeof suggestionSchema>;

export type SuggestionSourceForPrompt = {
  attemptId: string;
  step: string;
  resultText: string;
  outcome: string | null;
  observedAt: number | null;
  captureText: string;
};

export type ModelUsage = {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
};

export type ProviderConfig = {
  baseUrl: string;
  modelId: string;
  apiKey: string;
  allowLocal: boolean;
};

export type GenerationResult = {
  suggestion: Suggestion;
  usage: ModelUsage | null;
  durationMs: number;
};

function invalidResponse(detail: string): AiError {
  return new AiError('invalid_response', '响应格式不支持。', detail);
}

/**
 * 剥离思考模型可能输出的 `<think>...</think>` 推理标签，保留用户可见正文。
 * 如果全文都在 `<think>` 内且剥离后为空，则回退原文去掉标签壳，避免白白丢掉回复。
 */
export function stripThinkTags(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (!/<think\b/i.test(trimmed)) return trimmed;
  const withoutClosed = trimmed.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '').trim();
  if (withoutClosed) {
    // 尾部若存在未闭合的 <think> 推理尾巴，一并截除
    const danglingIdx = withoutClosed.search(/<think\b/i);
    if (danglingIdx > 0) return withoutClosed.slice(0, danglingIdx).trim();
    if (danglingIdx === 0) {
      return withoutClosed.replace(/^<think\b[^>]*>/i, '').trim();
    }
    return withoutClosed;
  }
  return trimmed.replace(/<\/?think\b[^>]*>/gi, '').trim();
}

/**
 * 流式输出期间安全隐藏 `<think>...</think>` 推理过程（含尚未闭合的思考块），
 * 只推送真正的正文增量给前端。
 */
export function stripThinkTagsStreaming(raw: string): string {
  if (!raw) return '';
  let text = raw.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
  const openIdx = text.search(/<think\b/i);
  if (openIdx >= 0) {
    text = text.slice(0, openIdx);
  } else {
    // 末尾正在吐出半截 `<think` 标签前缀时暂缓显示
    const lastLt = text.lastIndexOf('<');
    if (lastLt >= Math.max(0, text.length - 8)) {
      const tail = text.slice(lastLt).toLowerCase();
      if ('<think>'.startsWith(tail) || '<think '.startsWith(tail)) {
        text = text.slice(0, lastLt);
      }
    }
  }
  return text.trimStart();
}

/** 剥掉 `<think>` 推理标签与 json 代码围栏（兼容未闭合围栏），提取最外层 JSON 对象文本。 */
export function extractJsonText(raw: string): string {
  let text = stripThinkTags(raw);
  const closedFence = text.match(/\x60{3}(?:json)?\s*([\s\S]*?)\x60{3}/i);
  if (closedFence && closedFence[1]) {
    text = closedFence[1].trim();
  } else {
    // 兼容部分模型输出了开头 ```json 但末尾漏闭合围栏
    text = text.replace(/^\s*\x60{3}(?:json)?\s*/i, '').replace(/\x60{3}\s*$/, '').trim();
  }
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) {
    throw invalidResponse('模型返回内容中找不到 JSON 对象。');
  }
  return text.slice(start, end + 1);
}

function semanticError(message: string): AiError {
  return invalidResponse(`建议 JSON 语义校验失败：${message}`);
}

/**
 * 严格解析并做 kind / sources 语义校验。
 * selectedSourceIds 为空表示本次请求没有参考旧经验，此时 sources 必须为 []。
 */
export function parseSuggestionOutput(raw: string, selectedSourceIds: string[] = []): Suggestion {
  const jsonText = extractJsonText(raw);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw invalidResponse('模型返回内容不是合法 JSON。');
  }
  const result = suggestionSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const detail = issue ? `${issue.path.join('.') || 'root'}：${issue.message}` : '字段校验失败。';
    throw invalidResponse(`建议 JSON 字段校验失败：${detail}`);
  }
  const suggestion = result.data;
  const selected = new Set(selectedSourceIds);
  const seen = new Set<string>();
  for (const source of suggestion.sources) {
    if (!selected.has(source.attemptId)) {
      throw semanticError(`sources 包含未选中的来源：${source.attemptId}`);
    }
    if (seen.has(source.attemptId)) {
      throw semanticError(`sources 包含重复来源：${source.attemptId}`);
    }
    seen.add(source.attemptId);
  }
  if (selected.size === 0 && suggestion.sources.length > 0) {
    throw semanticError('本次没有选择旧经验，sources 必须为 []。');
  }
  if (
    suggestion.kind === 'executable' &&
    selected.size > 0 &&
    suggestion.sources.length === 0
  ) {
    throw semanticError('executable 有参考旧经验时至少引用 1 条来源。');
  }
  if (suggestion.kind === 'executable') {
    if (!suggestion.step || !suggestion.step.trim()) {
      throw semanticError('executable 必须提供非空 step。');
    }
    if (suggestion.question !== null) {
      throw semanticError('executable 的 question 必须为 null。');
    }
  } else if (suggestion.kind === 'defer') {
    if (suggestion.step !== null) throw semanticError('defer 的 step 必须为 null。');
    if (suggestion.question !== null) throw semanticError('defer 的 question 必须为 null。');
  } else if (suggestion.kind === 'clarify') {
    if (suggestion.step !== null) throw semanticError('clarify 的 step 必须为 null。');
    if (suggestion.estimatedMinutes !== null) {
      throw semanticError('clarify 的 estimatedMinutes 必须为 null。');
    }
    if (!suggestion.question || !suggestion.question.trim()) {
      throw semanticError('clarify 必须提供非空 question。');
    }
  }
  return suggestion;
}

export function buildSuggestionUserPrompt(
  captureText: string,
  constraint: string | null,
  sources: SuggestionSourceForPrompt[] = []
): string {
  const lines = [`念头原文：`, captureText];
  if (constraint && constraint.trim()) {
    lines.push('', `补充限制：${constraint.trim()}`);
  }
  if (sources.length > 0) {
    lines.push('', '参考的旧经验（只能使用下列方括号中的 attemptId）：');
    for (const source of sources) {
      lines.push(`[${source.attemptId}] 标题：${source.step}`);
      lines.push(`观察：${source.resultText}`);
      if (source.outcome) lines.push(`评价：${source.outcome}`);
      if (source.observedAt) lines.push(`发生时间：${source.observedAt}`);
      if (source.captureText) lines.push(`所属念头：${source.captureText}`);
    }
    lines.push('请只使用上面列出的 attemptId 作为 sources。');
  }
  return lines.join('\n');
}

function mapUsage(usage: {
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  totalTokens?: number | undefined;
}): ModelUsage | null {
  if (
    usage.inputTokens === undefined &&
    usage.outputTokens === undefined &&
    usage.totalTokens === undefined
  ) {
    return null;
  }
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: usage.totalTokens ?? inputTokens + outputTokens,
  };
}

export type CallOptions = {
  system: string;
  prompt: string;
  maxOutputTokens: number;
  temperature: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /**
   * 出站授权证明（P0-01）。由服务端生成：ContextEngine 的 `bundle.grant` + `bundle.ledger`。
   * 不传 = 只允许用户输入；一旦载荷出现结构化个人来源（记忆引用 / section='memory' /
   * topicState 结构 / 上下文标记），直接拒绝发送。
   */
  outbound?: OutboundAttestation | null;
};

export type ModelCallResult = {
  text: string;
  usage: ModelUsage | null;
  durationMs: number;
  /** 本次实际生效的出站账本（未声明授权时为 null）。 */
  outbound: OutboundLedger | null;
};

/**
 * 发送时「当前授权」的同步读取（MEMORY-001 M-1）。
 *
 * 为什么在这里读、而不是在 outboundGuard 里读：`outboundGuard` 必须保持零 DB 依赖
 * （它要能被纯逻辑单测）。装配时（buildContext）判过一次授权，这里在**真正发请求之前**
 * 再同步读一次全局记忆总闸：`better-sqlite3` 是同步 API，本函数返回到
 * `generateText` / `streamText` 之间没有任何 await，因此不存在「读到旧值再发出去」。
 *
 * 读不到（异常）时如实回报 `readable:false`：含记忆的载荷照样拒绝（按最严），
 * 不含记忆的载荷放行（不把运行时打挂）。
 */
function currentSendTimeAuth(): SendTimeAuth {
  try {
    // B4：发送时复检必须如实区分「未配置（可信默认）」与「读取失败（不可信）」。
    // 旧实现无条件 readable:true，于是库一坏，用户关闭的长期记忆在发送时被重新放行。
    const state = readLongTermMemoryState();
    return {
      longTermMemoryEnabled: effectiveMemoryAllowed({ requestUseMemory: true, sceneAllowMemory: true }),
      readable: state.kind === 'configured' || state.kind === 'unconfigured',
    };
  } catch {
    return { longTermMemoryEnabled: false, readable: false };
  }
}

/**
 * 统一出站门禁：callModel 是所有出站模型请求的唯一传输层。
 * 任何个人上下文都必须在这里拿到授权，缺授权一律不发送。
 *
 * MEMORY-001 M-1：在结构校验之后再做一次**发送时授权复检**——不复用入口时的快照，
 * 而是按此刻的全局记忆开关重新判定；撤销即拒绝发送（`outbound_memory_denied`）。
 */
function guardOutbound(options: { system: string; prompt: string; outbound?: OutboundAttestation | null }, channel: string): OutboundLedger | null {
  try {
    const ledger = assertOutboundGrant(options);
    // M-1 / R1：发送时复检（同一字节、同一处，在真正发请求之前）。
    const recheck = recheckGrantAtSend({
      system: options.system,
      prompt: options.prompt,
      outbound: options.outbound,
      currentAuth: currentSendTimeAuth,
    });
    // §09：日志可按请求关联（A12 必须绑定唯一 requestId + 具体业务入口，
    // 而不是在整段日志里搜关键词——否则单通道日志缺失会被其它通道掩盖）。
    logOutbound(channel, ledger, {
      requestId: options.outbound?.grant?.requestId ?? null,
      declarationChannel: options.outbound?.declaration?.channel ?? null,
      seal: options.outbound?.seal ?? null,
      // M-1：如实记录复检是否生效与当下的记忆授权结论（不含任何个人内容）。
      rechecked: recheck.rechecked,
      currentAllowMemory: recheck.current.allowMemory,
      currentScene: recheck.current.scene,
    });
    return ledger;
  } catch (error) {
    if (error instanceof OutboundDenied) {
      logOutboundDenied(channel, error, {
        requestId: options.outbound?.grant?.requestId ?? null,
        declarationChannel: options.outbound?.declaration?.channel ?? null,
      });
      throw error;
    }
    throw error;
  }
}

/**
 * 桌面离线门禁（DESKTOP-001A §3.4）。
 *
 * 仅在 `runtimeMode==='desktop'` 且 `offlineOnly` 生效时拦截：`baseUrl` 必须指向回环地址
 * （127.0.0.0/8 / ::1 / localhost），否则拒绝并返回**新增**错误码
 * `desktop_offline_remote_blocked`（不替换、不改写任何既有错误码与优先级）。
 *
 * Web 模式 `offlineOnly` 缺省为 false，本函数恒直接返回 —— Web 行为零变化。
 * 使用者：`callModel()` 与 `streamAssistCaptureWithAi()`（两条唯一的模型出站通道）。
 */
function assertOfflineTargetAllowed(config: ProviderConfig): void {
  if (!getOfflineOnly()) return;
  if (isLoopbackUrl(config.baseUrl)) return;
  throw new AiError(
    'desktop_offline_remote_blocked',
    '桌面离线模式下已阻止远程模型地址。',
    '离线门禁：当前已启用离线模式（offlineOnly），baseURL 必须是本机回环地址。',
  );
}

export async function callModel(
  config: ProviderConfig,
  options: CallOptions
): Promise<ModelCallResult> {
  assertOfflineTargetAllowed(config);
  const ledger = guardOutbound(options, 'callModel');
  const provider = createOpenAICompatible({
    name: 'shinian',
    baseURL: config.baseUrl,
    apiKey: config.apiKey,
    fetch: createGuardedFetch({ allowLocal: config.allowLocal, capability: 'remote-model' }),
    includeUsage: true,
  });
  const model = provider.chatModel(config.modelId);
  const controller = new AbortController();
  let timedOut = false;
  // 非流式生成（如规划草案/今日规划）遇思考模型时可能需要较长时间思考后再输出，放宽至至少 90s（不影响短超时测试）
  const effectiveTimeoutMs =
    options.timeoutMs >= 30_000 ? Math.max(options.timeoutMs, 90_000) : options.timeoutMs;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, effectiveTimeoutMs);
  const onAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }
  const startedAt = Date.now();
  try {
    const result = await generateText({
      model,
      system: options.system,
      prompt: options.prompt,
      maxOutputTokens: options.maxOutputTokens,
      temperature: options.temperature,
      maxRetries: 0,
      abortSignal: controller.signal,
    });
    const rawText = (result.text ?? '').trim();
    // 兼容部分思考模型或中转站把输出放进 reasoningText 导致 result.text 为空
    const fallbackReasoning =
      typeof (result as { reasoningText?: unknown }).reasoningText === 'string'
        ? ((result as { reasoningText?: string }).reasoningText ?? '').trim()
        : '';
    const text = rawText || fallbackReasoning;
    if (!text) {
      throw invalidResponse('模型返回了空文本（可能是思考过程耗尽输出长度或上游模型无响应）。');
    }
    return { text, usage: mapUsage(result.usage), durationMs: Date.now() - startedAt, outbound: ledger };
  } catch (error) {
    // 超时优先于取消判断：超时也通过 abort 触发，但必须归类为 timeout。
    if (timedOut) {
      throw new AiError('timeout', '请求超时。', `请求超过 ${effectiveTimeoutMs}ms 未完成。`);
    }
    if (options.signal?.aborted) {
      throw new AiError('cancelled', '已取消本次生成。', '用户已取消本次生成。');
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
  }
}

export type StreamTextOptions = {
  system: string;
  prompt: string;
  maxOutputTokens: number;
  temperature: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** 与 callModel 相同：出站授权证明；缺授权时含个人上下文的载荷会被拒绝。 */
  outbound?: OutboundAttestation | null;
};

/**
 * 流式生成（DESKTOP-003A §03 流式回答状态）。
 *
 * 与 `callModel` 共用同一道出站门禁：**换通道不等于换授权**。
 * 只有在最终拿到 finish 信号时才算完成；中途断开一律抛 `incomplete_stream`，
 * 由调用方把消息落成 interrupted，绝不把半截文本当成完整回答保存。
 */
export async function streamModelText(
  config: ProviderConfig,
  options: StreamTextOptions,
  onDelta: (delta: string, fullText: string) => void,
): Promise<ModelCallResult> {
  assertOfflineTargetAllowed(config);
  const ledger = guardOutbound(options, 'streamModelText');
  const provider = createOpenAICompatible({
    name: 'shinian',
    baseURL: config.baseUrl,
    apiKey: config.apiKey,
    fetch: createGuardedFetch({ allowLocal: config.allowLocal, capability: 'remote-model' }),
    includeUsage: true,
  });
  const controller = new AbortController();
  let timedOut = false;
  const idleTimeoutMs = Math.max(options.timeoutMs, 60_000);
  let idleTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, idleTimeoutMs);
  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleTimeoutMs);
  };
  const onAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener('abort', onAbort, { once: true });
  }

  const startedAt = Date.now();
  let full = '';
  try {
    const result = streamText({
      model: provider.chatModel(config.modelId),
      system: options.system,
      prompt: options.prompt,
      maxOutputTokens: options.maxOutputTokens,
      temperature: options.temperature,
      maxRetries: 0,
      abortSignal: controller.signal,
    });
    let streamError: unknown = null;
    let sawFinish = false;
    for await (const part of result.fullStream) {
      resetIdle();
      if (part.type === 'text-delta') {
        full += part.text;
        onDelta(part.text, full);
      } else if (part.type === 'error') {
        streamError = part.error;
        break;
      } else if (part.type === 'finish') {
        sawFinish = true;
      }
    }
    if (streamError) throw streamError;
    if (!sawFinish) {
      throw new AiError('incomplete_stream', '流式回复在完成前中断。', '模型响应流在结束信号前断开。');
    }
    if (!full.trim()) throw invalidResponse('模型返回了空文本。');
    const usage = await Promise.resolve(result.totalUsage).catch(() => undefined);
    return { text: full, usage: usage ? mapUsage(usage) : null, durationMs: Date.now() - startedAt, outbound: ledger };
  } catch (error) {
    if (timedOut) throw new AiError('timeout', '请求超时。', `流式请求超过 ${idleTimeoutMs}ms 无数据。`);
    if (options.signal?.aborted) throw new AiError('cancelled', '已取消本次生成。', '用户已取消本次生成。');
    throw error;
  } finally {
    clearTimeout(idleTimer);
    if (options.signal) options.signal.removeEventListener('abort', onAbort);
  }
}

/** 固定连接测试：不读取任何用户念头。只有非空 assistant 文本才算成功。 */
export async function testConnection(
  config: ProviderConfig
): Promise<{ durationMs: number; usage: ModelUsage | null }> {
  const result = await callModel(config, {
    system: TEST_SYSTEM_PROMPT,
    prompt: TEST_USER_PROMPT,
    maxOutputTokens: 16,
    temperature: 0,
    timeoutMs: getAiTestTimeoutMs(),
  });
  return { durationMs: result.durationMs, usage: result.usage };
}

/** 生成建议：模型调用必须在数据库事务之外。 */
export async function generateSuggestion(
  config: ProviderConfig,
  input: {
    captureText: string;
    constraint: string | null;
    sources?: SuggestionSourceForPrompt[];
    signal?: AbortSignal;
  }
): Promise<GenerationResult> {
  const sources = input.sources ?? [];
  const system = SUGGESTION_SYSTEM_PROMPT;
  const prompt = buildSuggestionUserPrompt(input.captureText, input.constraint, sources);
  const result = await callModel(config, {
    system,
    prompt,
    maxOutputTokens: 300,
    temperature: 0.3,
    timeoutMs: getAiTimeoutMs(),
    signal: input.signal,
    // P0-01：旧经验是用户的业务记录（attempt），不是长期记忆。
    // 这里显式声明，断言「这条链路永远不会带出记忆派生内容」。
    outbound: declareOutbound({
      system,
      prompt,
      declaration: {
        channel: 'aiProvider.generateSuggestion',
        sources: sources.length > 0 ? ['user_input', 'record', 'explicit'] : ['user_input'],
        refs: sources.map((source) => `attempt:${source.attemptId}`),
        memoryDerived: false,
      },
      // MEMORY-001 M-4：本通道以前传 `grant: null`，于是「声明即发」——来源授权这一层
      // 被整段跳过（M1）。这里补上**真实**的服务端授权：场景 `discussion`（辅助建议），
      // 且 `useMemory: false`——本通道结构上就不发送任何记忆派生内容，
      // 所以给它的授权里**不含记忆**（宁可更严：将来若有人往这里加记忆，会被门禁拒掉）。
      grant: grantForScene({ scene: 'discussion', useMemory: false }),
    }),
  });
  const suggestion = parseSuggestionOutput(
    result.text,
    sources.map((source) => source.attemptId)
  );
  return { suggestion, usage: result.usage, durationMs: result.durationMs };
}

// ---------- 对话式 AI 问答与辅助记录 ----------

const ASSIST_SYSTEM_PROMPT = [
  '你是「拾念」内置的通用 AI 助手兼辅助记录伙伴。你既能像 ChatGPT / Claude 一样直接回答各类问题、分析方案、拆解任务、润色表达、编写或讲解技术细节，也能帮用户把零散的想法与试错过程整理成「念头 + 尝试」记录草案。',
  '',
  '【正文回复要求】',
  '1. 当用户向你提问、求助或让你帮忙完成某项任务时，请直接、详尽、条理清晰地解答（可使用分点、小标题或代码块，不要敷衍成一两句话）。',
  '2. 当用户叙述自己遇到的状况、想法或刚试过的做法时，给出真诚有用的启发或可行建议，同时忠于原意帮他梳理清楚。',
  '3. 当用户只是打招呼（如「你好」「在吗」）或客套致谢时，友好简短回应，欢迎他自由提问或聊聊最近在试的事。',
  '4. 严禁编造用户自身未曾说过的工作经历、实验结果、数字或日期；通用知识请如实作答，不确定的地方坦诚说明。',
  '',
  '【末尾结构化草案标记（供前端一键存为念头使用）】',
  '只要本轮用户输入包含实质性的问题、想法、任务或实验经历（即不是纯打招呼或客套话），请在全部正文回复的最末尾另起一行附上且仅附上一个标记块：',
  '<shinian_draft>',
  '{"autoOpen":boolean,"captureText":string,"attempts":[{"step":string,"state":"todo"|"done","resultText":string|null,"outcome":"success"|"failure"|"undetermined"|null}]}',
  '</shinian_draft>',
  '标记字段规则：',
  '- autoOpen：若用户明显在记录一件事/想法/实验经过，设为 true；若用户主要是提问求助或让 AI 帮忙分析/写作，设为 false。',
  '- captureText：凝练清晰、便于日后回看的一句或一段中文念头（不超过 400 字）。若是问答求助，可总结「想解决的问题与核心方向」。',
  '- attempts（0~3 条）：',
  '  * 只整理具体可执行的小尝试步骤，统一使用 state:"todo"、resultText:null、outcome:null；',
  '  * 严禁把模型建议或推测写成用户亲自观察到的结果（不要输出 state:"done" 或填写 resultText）。',
  '- 除上述纯 JSON（单行或多行）外，不要在 <shinian_draft> 标签内写注释，也不要把 JSON 语法带进正文。',
].join('\n');

const assistDraftSchema = z.object({
  shouldRecord: z.boolean().optional().default(true),
  autoOpen: z.boolean().optional().default(true),
  captureText: z.string().trim().max(800),
  attempts: z
    .array(
      z.object({
        step: z.string().trim().min(1).max(300),
        state: z.enum(['todo', 'done']),
        resultText: z.string().trim().max(1000).nullable().optional(),
        outcome: z.enum(['success', 'failure', 'undetermined']).nullable().optional(),
      })
    )
    .max(3)
    .default([]),
});

const assistOutputSchema = z.object({
  reply: z.string().trim().min(1).max(8000),
  draft: assistDraftSchema.nullable().optional(),
});

export type AssistDraftAttempt = {
  step: string;
  state: 'todo' | 'done';
  resultText: string | null;
  outcome: 'success' | 'failure' | 'undetermined' | null;
};

export type AssistDraft = {
  captureText: string;
  attempts: AssistDraftAttempt[];
  autoOpen?: boolean;
};

export type AssistCaptureResult = {
  reply: string;
  draft: AssistDraft | null;
  usage: ModelUsage | null;
  durationMs: number;
  /** 本次出站的真实账本摘要（P0-01A）：声明必须与真正发出去的字节一致。 */
  outbound: AssistOutboundReport;
  /** 服务端签发的来源属性令牌，供客户端下一轮回传（见「历史来源属性」一节）。 */
  provenance: AssistProvenance;
};

function normalizeAssistDraft(rawDraft: z.infer<typeof assistDraftSchema>): AssistDraft | null {
  if (rawDraft.shouldRecord === false || !rawDraft.captureText.trim()) {
    return null;
  }
  return {
    captureText: rawDraft.captureText.trim().slice(0, 4000),
    autoOpen: rawDraft.autoOpen !== false,
    attempts: rawDraft.attempts
      .filter((a) => a.step.trim().length > 0)
      .slice(0, 3)
      .map((a) => ({
        step: a.step.trim().slice(0, 500),
        // 硬守产品边界：模型生成的草案尝试一律作为待执行计划，禁止直接写成用户亲自观察到的结果
        state: 'todo' as const,
        resultText: null,
        outcome: null,
      })),
  };
}

export function parseAssistCaptureOutput(raw: string): { reply: string; draft: AssistDraft | null } {
  const trimmed = stripThinkTags(raw);

  // 1) 新协议：正文在前，末尾附带 <shinian_draft>...</shinian_draft>
  const tagMatch = trimmed.match(/<shinian_draft>\s*([\s\S]*?)\s*<\/shinian_draft>/i);
  if (tagMatch) {
    const cleanReply = trimmed.slice(0, tagMatch.index).trim() || trimmed.replace(tagMatch[0], '').trim();
    try {
      const jsonText = extractJsonText(tagMatch[1]);
      const parsed = assistDraftSchema.safeParse(JSON.parse(jsonText));
      if (parsed.success) {
        const draft = normalizeAssistDraft(parsed.data);
        if (cleanReply) {
          return { reply: cleanReply, draft };
        }
      }
    } catch {
      /* 标记块 JSON 解析失败时仍保留完整自然回复正文 */
    }
    if (cleanReply) {
      return { reply: cleanReply, draft: null };
    }
  }

  // 防截断兜底：若生成在 <shinian_draft> 中途被截断，剥除未闭合尾巴，避免泄露源码标签
  const unclosedIdx = trimmed.search(/<shinian_draft>/i);
  if (unclosedIdx > 0) {
    return { reply: trimmed.slice(0, unclosedIdx).trim().slice(0, 8000), draft: null };
  }

  // 2) 向后兼容旧格式：{ "reply": ..., "draft": ... }
  if (trimmed.startsWith('{') || trimmed.startsWith('```')) {
    try {
      const jsonText = extractJsonText(trimmed);
      const checked = assistOutputSchema.safeParse(JSON.parse(jsonText));
      if (checked.success) {
        const draft = checked.data.draft ? normalizeAssistDraft(checked.data.draft) : null;
        return { reply: checked.data.reply, draft };
      }
    } catch {
      /* 非结构化纯文本回复，直接按自然正文展示 */
    }
  }

  return { reply: trimmed.slice(0, 8000), draft: null };
}

const DRAFT_OPEN_TAG = '<shinian_draft>';

/** 计算流式推送期间可安全展示给用户的前缀文本，隐藏思考块、末尾草案标记及未闭合片段 */
export function visibleReplyPrefix(raw: string): string {
  const visible = stripThinkTagsStreaming(raw);
  const trimmedLeft = visible.trimStart();
  if (!trimmedLeft) return '';
  // 若偶发模型按旧 JSON 顶层包壳，暂缓至结束解析出 cleanReply 再展示
  if (trimmedLeft.startsWith('{')) return '';

  const lower = visible.toLowerCase();
  const tagIdx = lower.indexOf(DRAFT_OPEN_TAG);
  if (tagIdx >= 0) {
    return visible.slice(0, tagIdx).trimEnd();
  }

  // 检查末尾是否正在吐出半截 <shinian_draft> 标签前缀
  const tailStart = Math.max(0, visible.length - DRAFT_OPEN_TAG.length);
  const lastLt = visible.lastIndexOf('<');
  if (lastLt >= tailStart) {
    const tailLower = visible.slice(lastLt).toLowerCase();
    if (DRAFT_OPEN_TAG.startsWith(tailLower)) {
      return visible.slice(0, lastLt).trimEnd();
    }
  }
  return visible;
}

function buildAssistUserPrompt(input: {
  message: string;
  history?: Array<{ role: 'user' | 'assistant'; text: string }>;
}): string {
  const lines: string[] = [];
  const hist = (input.history ?? []).slice(-HISTORY_FORWARD_LIMIT);
  if (hist.length > 0) {
    lines.push('近期对话上下文：');
    for (const h of hist) {
      lines.push(`${h.role === 'user' ? '用户' : '助手'}：${h.text.slice(0, HISTORY_PROMPT_ENTRY_CHARS)}`);
    }
    lines.push('');
  }
  lines.push(`当前用户输入：${input.message}`);
  return lines.join('\n');
}

// ---------- 历史来源属性（最小可信来源属性层，P0-01A） ------------------------
//
// 缺陷（REAUDIT-009C-01 §3.3 第 1 条）：`history` 是**客户端回传的纯文本**，
// 服务端此前原样塞进 prompt。因此「开启记忆时由记忆生成的回答」在用户关闭记忆后
// 仍然以「普通历史文本」再出站，而响应声称 allowMemory=false / memorySent=false。
//
// 最小方案（不新建完整数据血缘系统，只做「来源属性」这一件事）：
//  1. 服务端在**生成回答的那一刻**为「本轮用户输入」与「助手这条回答」签发来源属性
//     （HMAC 小令牌）。来源类别复用 `outboundGuard.OutboundSource` 的语义。
//  2. 下一次请求里客户端只能**原样回传令牌**。服务端用主密钥验签，并核对
//     「角色 + 文本 sha256」。客户端自己写的 source/provenance 字段一律不采信。
//  3. 验不过的条目 = `unverified`（来源无法确认）：**关闭记忆时一律不回传**；
//     开启记忆时可以回传，但出站声明必须如实写 memoryDerived=true。
//
// 令牌只绑定「角色 + 文本摘要 + 来源类别 + 签发时间」，不含正文、不含账号；
// 单用户部署下够用，限制见交付报告。

/** 历史条目的来源属性。前 7 类由服务端判定，`unverified` = 来源无法确认。 */
export type HistorySource =
  /** 用户当前输入（本轮 message，或历史里用户亲口说过的原话）。 */
  | 'user_input'
  /** 无个人来源的普通对话内容（上一轮回答没有读到任何个人资料）。 */
  | 'conversation'
  /** 普通业务记录（念头 / 尝试 / 计划 / 主题）。 */
  | 'record'
  /** 长期记忆原文。 */
  | 'memory'
  /** 由记忆派生的模型回答 / 摘要（含主题决定影响下的回答）。 */
  | 'memory_derived'
  /** 外部资料（PDF / 文本资料原文）。 */
  | 'resource'
  /** 工具执行结果回灌。 */
  | 'tool_result'
  /** 来源无法确认的历史文本（无令牌 / 验签失败 / 文本被改）。 */
  | 'unverified';

/** 服务端令牌格式标识（给前端回显用）。 */
export const HISTORY_PROVENANCE_FORMAT = 'shinian.history-provenance.v1';

const HISTORY_TOKEN_PREFIX = 'hp1';
const HISTORY_KEY_LABEL = 'shinian:history-provenance:v1';
/** 与旧行为一致：最多回传最近 6 条。 */
export const HISTORY_FORWARD_LIMIT = 6;
/** 请求体里一条历史文本的最大长度（须 ≥ 助手回答上限 8000，否则验签会被截断破坏）。 */
export const HISTORY_ENTRY_MAX_CHARS = 8000;
/** 进入 prompt 时每条历史的最大长度（控制预算，不影响验签）。 */
const HISTORY_PROMPT_ENTRY_CHARS = 1200;

/** 一条历史条目：`provenance` 只能是服务端签发过的令牌。 */
export type HistoryEntry = {
  role: 'user' | 'assistant';
  text: string;
  provenance?: unknown;
};

/** 会被判为「记忆派生」的来源类别。 */
const MEMORY_HISTORY_SOURCES: HistorySource[] = ['memory', 'memory_derived'];
/** 服务端能验证且不涉及记忆的来源类别。 */
const CLEAN_HISTORY_SOURCES: HistorySource[] = [
  'user_input', 'conversation', 'record', 'resource', 'tool_result',
];

export type HistoryVerdict = {
  index: number;
  role: 'user' | 'assistant';
  /** 令牌验签 + 角色 + 文本摘要是否全部通过。 */
  verified: boolean;
  /** 生效的来源属性；未验证一律为 `unverified`。 */
  source: HistorySource;
  /** 客户端自己声称的来源，只进审计，不参与判定。 */
  claimed: string | null;
  memoryDerived: boolean;
  /** 判定理由（结构化，不含正文）。 */
  reason: string;
  forwarded: boolean;
};

export type HistoryFilterResult = {
  /** 本次真正要写进 prompt 的条目（已按保守策略过滤）。 */
  forwarded: Array<{ role: 'user' | 'assistant'; text: string }>;
  /** 被判为「不回传」的条目（只影响本次回传，不删除任何已有记录）。 */
  withheld: Array<{ index: number; role: 'user' | 'assistant'; source: HistorySource; reason: string }>;
  verdicts: HistoryVerdict[];
  /** 实际发出的条目里是否含记忆派生 / 来源无法确认的内容。 */
  memoryDerivedForwarded: boolean;
  /** 实际发出的条目来源集合（用于出站声明）。 */
  forwardedSources: HistorySource[];
};

let historyKeyCache: Buffer | null = null;

/** 令牌签名密钥：由主密钥派生。没有主密钥 = 既不能签发也不能验签。 */
function historyKey(): Buffer | null {
  if (historyKeyCache) return historyKeyCache;
  try {
    historyKeyCache = createHmac('sha256', ensureMasterKey()).update(HISTORY_KEY_LABEL).digest();
    return historyKeyCache;
  } catch {
    return null;
  }
}

function textDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * 签发一条历史条目的来源属性令牌。**只允许服务端在真正生成内容的时刻调用**：
 * 调用方必须给出真实的 `source`（已经知道这段文本是从哪些来源产生的）。
 * 主密钥不可用时返回 null（该条目此后只能按 unverified 处理）。
 */
export function issueHistoryProvenance(input: {
  role: 'user' | 'assistant';
  text: string;
  source: HistorySource;
  channel?: string;
}): string | null {
  const key = historyKey();
  if (!key || !input.text) return null;
  const payload = {
    v: 1,
    role: input.role,
    source: input.source,
    h: textDigest(input.text),
    at: Date.now(),
    ch: input.channel ?? '',
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', key)
    .update(`${HISTORY_TOKEN_PREFIX}.${body}`)
    .digest('base64url');
  return `${HISTORY_TOKEN_PREFIX}.${body}.${signature}`;
}

/** 校验客户端回传的令牌。任何一步不通过都不采信客户端说法（降级为 `unverified`）。 */
export function verifyHistoryProvenance(entry: {
  role: 'user' | 'assistant';
  text: string;
  provenance?: unknown;
}): { verified: boolean; source: HistorySource; reason: string } {
  const raw = typeof entry.provenance === 'string' ? entry.provenance.trim() : '';
  if (!raw) return { verified: false, source: 'unverified', reason: 'missing_provenance' };
  const key = historyKey();
  if (!key) return { verified: false, source: 'unverified', reason: 'server_key_unavailable' };
  const parts = raw.split('.');
  if (parts.length !== 3 || parts[0] !== HISTORY_TOKEN_PREFIX) {
    return { verified: false, source: 'unverified', reason: 'malformed_token' };
  }
  const body = parts[1] ?? '';
  const signature = parts[2] ?? '';
  const expected = createHmac('sha256', key)
    .update(`${HISTORY_TOKEN_PREFIX}.${body}`)
    .digest();
  let given: Buffer;
  try {
    given = Buffer.from(signature, 'base64url');
  } catch {
    return { verified: false, source: 'unverified', reason: 'malformed_token' };
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return { verified: false, source: 'unverified', reason: 'signature_invalid' };
  }
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return { verified: false, source: 'unverified', reason: 'malformed_token' };
  }
  if (!payload || payload.v !== 1) {
    return { verified: false, source: 'unverified', reason: 'unsupported_version' };
  }
  if (payload.role !== entry.role) {
    return { verified: false, source: 'unverified', reason: 'role_mismatch' };
  }
  if (payload.h !== textDigest(entry.text)) {
    return { verified: false, source: 'unverified', reason: 'text_mismatch' };
  }
  const source = payload.source as HistorySource;
  if (!MEMORY_HISTORY_SOURCES.includes(source) && !CLEAN_HISTORY_SOURCES.includes(source)) {
    return { verified: false, source: 'unverified', reason: 'unknown_source' };
  }
  return { verified: true, source, reason: 'signature_ok' };
}

/**
 * 历史回传的保守策略（P0-01A 核心）：
 *  - 来源无法确认（无令牌 / 验签失败 / 文本被改）→ **关闭记忆时一律不回传**；
 *  - 记忆派生（memory / memory_derived）→ 关闭记忆时一律不回传；
 *  - 服务端验过的普通来源（用户输入 / 业务记录 / 外部资料 / 工具结果 / 普通对话）→ 照常回传；
 *  - 当前用户输入永不受影响（它不是历史条目）。
 * 只影响**本次回传**，不删除任何已有历史记录。
 */
export function filterHistoryByProvenance(input: {
  history?: readonly HistoryEntry[] | null;
  /** 本次是否允许发送记忆派生内容（= grant.allowMemory）。 */
  allowMemory: boolean;
  channel: string;
  limit?: number;
}): HistoryFilterResult {
  const entries = (input.history ?? []).slice(-(input.limit ?? HISTORY_FORWARD_LIMIT));
  const forwarded: HistoryFilterResult['forwarded'] = [];
  const withheld: HistoryFilterResult['withheld'] = [];
  const verdicts: HistoryVerdict[] = [];
  const forwardedSources = new Set<HistorySource>();
  let memoryDerivedForwarded = false;

  entries.forEach((entry, index) => {
    const verdict = verifyHistoryProvenance(entry);
    const memoryish = MEMORY_HISTORY_SOURCES.includes(verdict.source);
    let forward: boolean;
    let reason: string;
    if (!verdict.verified) {
      // 来源无法确认：只有记忆被允许时才回传，并如实声明（memoryDerived=true）。
      forward = input.allowMemory;
      reason = forward ? 'unverified_forwarded_with_memory' : 'unverified_history';
    } else if (memoryish) {
      forward = input.allowMemory;
      reason = forward ? 'memory_derived_forwarded' : 'memory_derived_history';
    } else {
      forward = true;
      reason = 'verified';
    }
    verdicts.push({
      index,
      role: entry.role,
      verified: verdict.verified,
      source: verdict.source,
      // 客户端若自己写了一个 source 字段，只记录不采信（来源必须服务端验证）。
      claimed: typeof (entry as { source?: unknown }).source === 'string'
        ? String((entry as { source?: unknown }).source)
        : null,
      memoryDerived: memoryish || !verdict.verified,
      reason,
      forwarded: forward,
    });
    if (!forward) {
      withheld.push({ index, role: entry.role, source: verdict.source, reason });
      return;
    }
    if (memoryish || !verdict.verified) memoryDerivedForwarded = true;
    forwardedSources.add(verdict.source);
    forwarded.push({ role: entry.role, text: entry.text });
  });

  // 只写结构判据：来源类别、条数、理由，不写任何个人内容。
  console.error(`[outbound] ${JSON.stringify({
    at: new Date().toISOString(),
    channel: input.channel,
    history: {
      received: entries.length,
      forwarded: forwarded.length,
      withheld: withheld.length,
      sources: [...forwardedSources],
      memoryDerivedForwarded,
      withheldReasons: withheld.map((w) => `${w.index}:${w.role}:${w.source}:${w.reason}`),
    },
  })}`);

  return {
    forwarded,
    withheld,
    verdicts,
    memoryDerivedForwarded,
    forwardedSources: [...forwardedSources],
  };
}

/** 出站声明里的来源类别：历史条目的来源属性 → outboundGuard 的来源类别。 */
export function historySourcesForDeclaration(input: {
  hasHistory: boolean;
  memoryDerivedForwarded: boolean;
}): OutboundSource[] {
  const sources: OutboundSource[] = ['user_input'];
  if (input.hasHistory) sources.push('conversation');
  if (input.memoryDerivedForwarded) sources.push('memory');
  return sources;
}

/** 记忆放行被哪一层闸门关掉（结构化代码，不含任何个人内容）。 */
export const MEMORY_GATE_CLOSED_GLOBAL = 'global_long_term_memory_disabled';
export const MEMORY_GATE_CLOSED_REQUEST = 'request_use_memory_false';
export const MEMORY_GATE_CLOSED_SCENE = 'scene_policy_memory_disabled';

/**
 * 记忆放行的三道闸门取值：**全局 && 请求 && 场景**。
 *
 * 为什么要有这个结构：旧 assist 入口（JSON / SSE）此前只看请求级 `useMemory`，
 * 于是服务端全局关闭后，客户端传 `useMemory:true` 就能扩大授权
 * （REAUDIT-009C-01B 第 14 项反例：全局关 + 请求开 → 仍向模型实发 1 包记忆派生历史）。
 * 现在三层取值都如实回报，谁关的就写谁。
 */
export type AssistMemoryGate = {
  /** 全局（服务端持久化）长期记忆授权。 */
  global: boolean;
  /** 本次请求的 useMemory（缺省视为允许，显式 false 才算关闭）。 */
  request: boolean;
  /** 场景策略（discussion）本身是否允许记忆。 */
  scene: boolean;
  /** 三者交集 = 本次真实放行值（= grant.allowMemory）。 */
  allowed: boolean;
  /** 导致本次不放行的闸门代码（全开时为空数组）。 */
  closed: string[];
};

/**
 * 统一取值的**唯一入口**：全局 && 请求 && 场景三者取交集。
 *
 * 取值路径：`effectiveMemoryAllowed()`（src/server/workspaceSettings.ts，读服务端
 * workspace_settings 的全局闸门）→ 本函数 → `grantForScene({ useMemory })` →
 * `grant.allowMemory` → `filterHistoryByProvenance()` / `declareOutbound()` →
 * 传输层 `assertOutboundGrant()`。任何一层关闭，记忆派生历史都会被扣留，
 * 且不会因为客户端传 `useMemory:true` 而被重新打开。
 */
export function assistMemoryGate(input: { useMemory?: boolean | null }): AssistMemoryGate {
  // 缺省视为「允许记忆」，显式 false 才算关闭（与 workspaceAi / companion 一致）。
  const request = input.useMemory !== false;
  const scene = resolvePolicy({ scene: 'discussion' }).sources.memory.enabled;
  // 全局闸门单独取一次：不是为了放行，而是为了如实披露「究竟是哪一层关的」。
  const global = effectiveMemoryAllowed({ requestUseMemory: true, sceneAllowMemory: true });
  const allowed = effectiveMemoryAllowed({ requestUseMemory: request, sceneAllowMemory: scene });
  const closed: string[] = [];
  if (!global) closed.push(MEMORY_GATE_CLOSED_GLOBAL);
  if (!request) closed.push(MEMORY_GATE_CLOSED_REQUEST);
  if (!scene) closed.push(MEMORY_GATE_CLOSED_SCENE);
  return { global, request, scene, allowed, closed };
}

/** 本次出站的真实情况（响应里如实回报，不允许「谎报 allowMemory/memorySent」）。 */
export type AssistOutboundReport = {
  requestId: string;
  scene: string;
  allowMemory: boolean;
  /** 是否有**显式记忆引用**随请求发出（本通道不发送 ref，恒为 false）。 */
  memorySent: boolean;
  /** 是否有记忆派生 / 来源无法确认的历史文本随请求发出。 */
  memoryDerivedSent: boolean;
  /** 记忆放行的三道闸门取值（全局 && 请求 && 场景）。 */
  memoryGate: AssistMemoryGate;
  history: {
    received: number;
    forwarded: number;
    /** 实际回传条目的来源集合。 */
    sources: HistorySource[];
    /** 被扣留的条目（只影响本次回传）。 */
    withheld: Array<{ index: number; role: 'user' | 'assistant'; source: HistorySource; reason: string }>;
    /** 被扣留理由的逐条明文（含「哪个闸门关的」），供前端与审计如实展示。 */
    withheldReasons: string[];
  };
};

/** 供客户端下一轮回传的来源属性令牌。 */
export type AssistProvenance = {
  format: string;
  /** 本轮用户输入（原样回传即可通过验签）。 */
  userMessage: string | null;
  /** 本轮助手回答。 */
  reply: string | null;
};

/**
 * 逐条扣留理由：`序号:角色:来源属性:判定理由@关闭的闸门`。
 * 只写结构判据，不写任何历史正文。
 */
function assistWithheldReasons(
  filter: HistoryFilterResult,
  gate: AssistMemoryGate,
): string[] {
  if (filter.withheld.length === 0) return [];
  const gates = gate.closed.length > 0 ? gate.closed.join('+') : 'unspecified';
  return filter.withheld.map((w) => `${w.index}:${w.role}:${w.source}:${w.reason}@${gates}`);
}

function assistOutboundReport(
  grant: OutboundGrant,
  filter: HistoryFilterResult,
  received: number,
  gate: AssistMemoryGate,
): AssistOutboundReport {
  return {
    requestId: grant.requestId,
    scene: grant.scene,
    allowMemory: grant.allowMemory,
    // 本通道不发送任何 ref：memorySent 只表示「显式记忆引用」。
    memorySent: false,
    memoryDerivedSent: filter.memoryDerivedForwarded,
    memoryGate: gate,
    history: {
      received,
      forwarded: filter.forwarded.length,
      sources: filter.forwardedSources,
      withheld: filter.withheld,
      withheldReasons: assistWithheldReasons(filter, gate),
    },
  };
}

/**
 * 辅助记录通道的历史过滤 + 出站声明一次做完，JSON 与 SSE 两条入口共用。
 *
 * 场景固定为 `discussion`（自由对话）：辅助记录服务端从不主动读长期记忆，
 * 记忆只可能以「历史文本」形态出现，因此这里唯一要管的就是历史来源属性。
 */
function prepareAssistOutbound(input: {
  message: string;
  history?: readonly HistoryEntry[] | null;
  useMemory?: boolean;
  channel: string;
}): {
  grant: OutboundGrant;
  filter: HistoryFilterResult;
  prompt: string;
  declaration: OutboundDeclaration;
  ledger: OutboundLedger;
  gate: AssistMemoryGate;
} {
  // 统一授权：全局 && 请求 && 场景（走 workspaceSettings.effectiveMemoryAllowed）。
  // 旧入口不得再自实现一套「只看请求级」的默认值——全局关闭时 useMemory:true 无效。
  const gate = assistMemoryGate({ useMemory: input.useMemory });
  const grant = grantForScene({ scene: 'discussion', useMemory: gate.allowed });
  const filter = filterHistoryByProvenance({
    history: input.history,
    allowMemory: grant.allowMemory,
    channel: input.channel,
  });
  const prompt = buildAssistUserPrompt({ message: input.message, history: filter.forwarded });
  const declaration: OutboundDeclaration = {
    channel: input.channel,
    sources: historySourcesForDeclaration({
      hasHistory: filter.forwarded.length > 0,
      memoryDerivedForwarded: filter.memoryDerivedForwarded,
    }),
    // 本通道从不发送结构化引用；历史文本以自然语言进入 prompt。
    refs: [],
    memoryDerived: filter.memoryDerivedForwarded,
  };
  const ledger: OutboundLedger = {
    sentRefs: [],
    // 扣留项如实记账，前端可据此展示「哪些历史被扣留、为什么」。
    withheld: filter.withheld.map((w) => ({
      ref: `history:${w.index}`,
      section: 'history',
      reason: w.reason,
    })),
    memorySent: false,
    scene: grant.scene,
    allowMemory: grant.allowMemory,
  };
  return { grant, filter, prompt, declaration, ledger, gate };
}

/**
 * 辅助记录（JSON 入口）。
 *
 * P0-01A：`history` 不再原样回传。服务端先用 `filterHistoryByProvenance()` 按
 * 「来源属性」决定哪些历史可以出站（关闭记忆时，记忆派生与来源无法确认的条目
 * 一律不回传），再按**实际发出去的内容**写声明。响应里 `outbound` 如实回报。
 */
export async function assistCaptureWithAi(
  config: ProviderConfig,
  input: {
    message: string;
    history?: readonly HistoryEntry[];
    /** 用户本轮的长期记忆开关；缺省视为允许（与 workspaceAi / companion 一致）。 */
    useMemory?: boolean;
  }
): Promise<AssistCaptureResult> {
  const system = ASSIST_SYSTEM_PROMPT;
  const prepared = prepareAssistOutbound({
    message: input.message,
    history: input.history,
    useMemory: input.useMemory,
    channel: 'aiProvider.assistCapture',
  });
  const { prompt, declaration, grant, ledger, filter, gate } = prepared;
  const result = await callModel(config, {
    system,
    prompt,
    maxOutputTokens: 1800,
    temperature: 0.45,
    timeoutMs: Math.max(getAiTimeoutMs(), 90_000),
    // 传输层会用「即将发出去的字符串」重新核对声明/grant/ledger 三方一致。
    outbound: declareOutbound({ system, prompt, declaration, grant, ledger }),
  });
  const parsed = parseAssistCaptureOutput(result.text);
  const outbound = assistOutboundReport(grant, filter, (input.history ?? []).length, gate);
  return {
    reply: parsed.reply,
    draft: parsed.draft,
    usage: result.usage,
    durationMs: result.durationMs,
    outbound,
    provenance: assistProvenance(input.message, parsed.reply, outbound),
  };
}

/**
 * 为下一轮回传签发来源属性令牌。
 *
 * 关键点：**回答的来源属性由「这次实际发出去的内容」决定**，不是由客户端后来声称。
 * 一旦本轮掺入了记忆派生 / 来源无法确认的历史，这条回答就永久标为 `memory_derived`；
 * 用户下次关闭记忆时，它不会被当成「普通历史文本」回传。
 */
function assistProvenance(
  message: string,
  reply: string,
  outbound: AssistOutboundReport,
): AssistProvenance {
  return {
    format: HISTORY_PROVENANCE_FORMAT,
    userMessage: issueHistoryProvenance({
      role: 'user', text: message, source: 'user_input', channel: 'assist',
    }),
    reply: issueHistoryProvenance({
      role: 'assistant',
      text: reply,
      source: outbound.memoryDerivedSent ? 'memory_derived' : 'conversation',
      channel: 'assist',
    }),
  };
}

/**
 * 辅助记录（SSE 入口）。
 *
 * P0-01A：JSON 与 SSE 必须用**同一套**历史来源过滤与声明，否则换个通道就绕过去了。
 * 这里不接受调用方覆盖出站声明（旧版 `outbound` 覆盖参数已移除）：声明只能由
 * 「实际发出去的历史」推导，否则「客户端声明」就能重新变成信任源。
 */
export async function streamAssistCaptureWithAi(
  config: ProviderConfig,
  input: {
    message: string;
    history?: readonly HistoryEntry[];
    /** 用户本轮的长期记忆开关；缺省视为允许（与 workspaceAi / companion 一致）。 */
    useMemory?: boolean;
    signal?: AbortSignal;
  },
  onDelta: (visibleFullText: string, deltaText: string) => void
): Promise<AssistCaptureResult> {
  const systemPrompt = ASSIST_SYSTEM_PROMPT;
  const prepared = prepareAssistOutbound({
    message: input.message,
    history: input.history,
    useMemory: input.useMemory,
    channel: 'aiProvider.streamAssistCapture',
  });
  const { prompt: userPrompt, declaration, grant, ledger, filter, gate } = prepared;
  // 流式通道也必须过同一道出站门禁（不因为换了一条通道就绕过授权）。
  guardOutbound(
    {
      system: systemPrompt,
      prompt: userPrompt,
      outbound: declareOutbound({ system: systemPrompt, prompt: userPrompt, declaration, grant, ledger }),
    },
    'streamAssistCaptureWithAi',
  );
  assertOfflineTargetAllowed(config);
  const provider = createOpenAICompatible({
    name: 'shinian',
    baseURL: config.baseUrl,
    apiKey: config.apiKey,
    fetch: createGuardedFetch({ allowLocal: config.allowLocal, capability: 'remote-model' }),
    includeUsage: true,
  });

  const controller = new AbortController();
  const idleTimeoutMs = Math.max(getAiTimeoutMs(), 60_000);
  const totalTimeoutMs = Math.max(getAiTimeoutMs() * 3, 180_000);
  let timedOut = false;

  const totalTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, totalTimeoutMs);

  let idleTimer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, idleTimeoutMs);

  const resetIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleTimeoutMs);
  };

  const onAbort = () => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) controller.abort();
    else input.signal.addEventListener('abort', onAbort, { once: true });
  }

  const startedAt = Date.now();
  let fullRaw = '';
  let emittedLength = 0;

  try {
    const result = streamText({
      model: provider.chatModel(config.modelId),
      system: systemPrompt,
      // 发出去的必须就是门禁校验过的那份字节（已按来源属性过滤历史）。
      prompt: userPrompt,
      maxOutputTokens: 1800,
      temperature: 0.45,
      maxRetries: 0,
      abortSignal: controller.signal,
    });

    let streamError: unknown = null;
    let sawFinish = false;
    let finishReason: string | null = null;

    for await (const part of result.fullStream) {
      resetIdle();
      if (part.type === 'text-delta') {
        const delta = part.text;
        fullRaw += delta;
        const nextVisible = visibleReplyPrefix(fullRaw);
        if (nextVisible.length > emittedLength) {
          const piece = nextVisible.slice(emittedLength);
          emittedLength = nextVisible.length;
          onDelta(nextVisible, piece);
        }
      } else if (part.type === 'error') {
        streamError = part.error;
        break;
      } else if (part.type === 'finish') {
        sawFinish = true;
        finishReason = typeof part.finishReason === 'string' ? part.finishReason : null;
      }
    }

    if (streamError) {
      throw streamError;
    }

    if (!fullRaw.trim()) {
      throw invalidResponse('模型返回了空文本。');
    }

    const hasUnclosedDraft =
      fullRaw.includes('<shinian_draft>') && !fullRaw.includes('</shinian_draft>');
    if (!sawFinish || finishReason === 'error' || hasUnclosedDraft) {
      throw new AiError(
        'incomplete_stream',
        '流式回复在完成前中断。',
        hasUnclosedDraft
          ? '草案标签未闭合，模型流式输出疑似中途截断。'
          : '模型响应流在收到结束信号前意外断开。'
      );
    }

    const totalUsage = await Promise.resolve(result.totalUsage).catch(() => undefined);
    const parsed = parseAssistCaptureOutput(fullRaw);
    const outbound = assistOutboundReport(grant, filter, (input.history ?? []).length, gate);
    return {
      reply: parsed.reply,
      draft: parsed.draft,
      usage: totalUsage ? mapUsage(totalUsage) : null,
      durationMs: Date.now() - startedAt,
      outbound,
      provenance: assistProvenance(input.message, parsed.reply, outbound),
    };
  } catch (error) {
    if (timedOut) {
      throw new AiError('timeout', '请求超时。', `模型流式响应超时（空闲 > ${idleTimeoutMs}ms 或总耗时超限）。`);
    }
    if (input.signal?.aborted) {
      throw new AiError('cancelled', '已停止生成。', '用户已停止本次生成。');
    }
    if (error instanceof AiError) {
      throw error;
    }
    if (fullRaw.trim().length > 0) {
      const detail = error instanceof Error ? error.message : String(error ?? '连接提前关闭');
      throw new AiError('incomplete_stream', '流式回复在完成前中断。', `输出中途连接中断：${detail}`);
    }
    throw error;
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    if (input.signal) input.signal.removeEventListener('abort', onAbort);
  }
}

// ---------- 失败分支的如实披露（P0-01 剩余项） --------------------------------
//
// 缺陷（REAUDIT-009C-01B 第 7 项）：连接失败 / 上游无效时，响应仍可能被读成「已发送」。
// 本通道（assist JSON / SSE）的失败分支只报**失败阶段**与**是否可能已到达上游**：
// 绝不报 `sent`，也绝不报任何记忆派生内容已发出。

export type AssistFailureStage =
  | 'outbound_denied'
  | 'upstream_unreachable'
  | 'upstream_invalid'
  | 'incomplete_stream'
  | 'timeout'
  | 'cancelled'
  | 'failed';

/**
 * `not_attempted` = 门禁拒绝，一个模型请求都没发；
 * `received` = 上游确实回了包（只是无效 / 中途断开）；
 * `unknown` = 无法确认（超时、取消、连接层错误）。
 */
export type AssistUpstreamDelivery = 'not_attempted' | 'received' | 'unknown';

export type AssistFailureDisclosure = {
  channel: string;
  stage: AssistFailureStage;
  /** 失败分支没有任何已确认的模型响应 —— 因此**不得**报「已发送」。 */
  sent: false;
  /** 也没有任何已确认送达的记忆派生内容。 */
  memoryDerivedSent: false;
  /** 请求是否可能已到达上游模型（不臆断成 0 包，也不臆断成已发送）。 */
  upstreamDelivery: AssistUpstreamDelivery;
  /** 结构化说明，不含任何个人正文。 */
  reasons: string[];
};

const FAILURE_STAGE_BY_CODE: Partial<Record<AiErrorCode, AssistFailureStage>> = {
  invalid_response: 'upstream_invalid',
  incomplete_stream: 'incomplete_stream',
  timeout: 'timeout',
  cancelled: 'cancelled',
  unreachable: 'upstream_unreachable',
  auth: 'upstream_unreachable',
  model_unavailable: 'upstream_unreachable',
  rate_limited: 'upstream_unreachable',
  redirect_blocked: 'upstream_unreachable',
  invalid_url: 'upstream_unreachable',
  local_not_allowed: 'upstream_unreachable',
};

/** 失败分支的对外披露：不报已发送，只报可确认的结构化事实。 */
export function assistFailureDisclosure(input: {
  channel: string;
  code?: AiErrorCode | null;
  outboundDenied?: boolean;
}): AssistFailureDisclosure {
  if (input.outboundDenied === true) {
    return {
      channel: input.channel,
      stage: 'outbound_denied',
      sent: false,
      memoryDerivedSent: false,
      upstreamDelivery: 'not_attempted',
      reasons: ['outbound_gate_rejected_before_send', 'no_model_request_sent'],
    };
  }
  const stage: AssistFailureStage =
    (input.code ? FAILURE_STAGE_BY_CODE[input.code] : undefined) ?? 'failed';
  const upstreamDelivery: AssistUpstreamDelivery =
    stage === 'upstream_invalid' || stage === 'incomplete_stream' ? 'received' : 'unknown';
  return {
    channel: input.channel,
    stage,
    sent: false,
    memoryDerivedSent: false,
    upstreamDelivery,
    reasons: [
      `assist_failed:${stage}`,
      input.code ? `error_code:${input.code}` : 'error_code:unknown',
      upstreamDelivery === 'received'
        ? 'upstream_responded_but_invalid'
        : 'upstream_delivery_unconfirmed',
    ],
  };
}

export type { AiErrorCode };
