/**
 * 外部探索引擎（TASK-008B）。
 *
 * 一次探索的确定性流程：
 *   1. 校验预算与输入
 *   2. 按 mode 选提供方（不是让模型决定）
 *   3. 只用「检索所必需」的查询词调用外部服务（个人上下文绝不外发）
 *   4. 归并、按 URL/键去重、在本地用个人上下文排序
 *   5. 单次模型综合（可选）；报告里的 evidenceRefs 必须是本次真实取回的来源
 *   6. 落库为不可变快照，状态如实反映（completed / partial / failed / cancelled）
 *
 * 不产生任何业务副作用：不建计划、不写记忆、不加日程、不建语义关系。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { callModel, extractJsonText } from './aiProvider';
import { decryptApiKey, getAiTimeoutMs, getSettingsRow } from './aiSettings';
import { sqlite } from '../db/db';
import { buildContext, contextDeclaration, type ContextBundle } from './contextEngine';
import { declareOutbound, grantForScene, ledgerFrom } from './outboundGuard';
import { longTermMemoryEnabled } from './workspaceSettings';
import {
  providerById, providersForMode, type ExternalSource, type ProviderOutcome,
} from './searchProviders';
import { WorkspaceError } from './workspaceApi';

export const EXPLORE_LIMITS = {
  maxQuestionChars: 1000,
  maxProviders: 4,
  /** 每个提供方的结果上限。 */
  maxPerProvider: 6,
  /** 送进模型的最多来源数。 */
  maxSourcesForReport: 8,
  maxExcerptChars: 800,
  /** 总时长上限。 */
  maxDurationMs: Number.parseInt(process.env.SHINIAN_RESEARCH_EXPLORE_TIMEOUT_MS ?? '', 10) || 45_000,
  modelMaxOutputTokens: 1400,
  /** 同时运行的探索数。 */
  maxActiveRuns: 2,
} as const;

export const exploreCreate = z.strictObject({
  question: z.string().trim().min(1).max(EXPLORE_LIMITS.maxQuestionChars),
  mode: z.enum(['general', 'github', 'academic', 'personalized']).default('general'),
  /** 是否用个人上下文辅助（只影响本地筛选与措辞，不影响发给外部服务的内容）。 */
  usePersonalContext: z.boolean().optional(),
  topicId: z.string().trim().max(200).optional(),
  operationId: z.string().trim().min(1).max(120),
});

const reportSchema = z.strictObject({
  summary: z.string().min(1).max(4000),
  findings: z.array(z.strictObject({
    statement: z.string().min(1).max(1000),
    evidenceRefs: z.array(z.string()).max(6),
  })).max(10),
  personalRelevance: z.string().max(2000).optional(),
  suggestedNextSteps: z.array(z.string().max(300)).max(6).optional(),
  limitations: z.array(z.string().max(300)).max(6).optional(),
  uncertainty: z.array(z.string().max(300)).max(6).optional(),
});

export type ExploreReport = z.infer<typeof reportSchema>;

export type ExplorePublic = {
  id: string;
  question: string;
  mode: string;
  status: 'pending' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
  usePersonalContext: boolean;
  topicId: string | null;
  providers: ProviderOutcome[];
  sources: ExternalSource[];
  report: ExploreReport | null;
  notes: string[];
  errorCode: string | null;
  errorDetail: string | null;
  budget: Record<string, unknown>;
  usage: Record<string, unknown> | null;
  durationMs: number | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
};

type ExploreRow = {
  id: string; question: string; mode: string; status: ExplorePublic['status'];
  usePersonalContext: number; topicId: string | null;
  providersJson: string; sourcesJson: string; reportJson: string | null;
  notesJson: string; errorCode: string | null; errorDetail: string | null;
  budgetJson: string; usageJson: string | null; durationMs: number | null;
  operationId: string | null; revision: number; createdAt: number; updatedAt: number;
};

const SELECT = `SELECT id, question, mode, status, use_personal_context AS usePersonalContext,
  topic_id AS topicId, providers_json AS providersJson, sources_json AS sourcesJson,
  report_json AS reportJson, notes_json AS notesJson, error_code AS errorCode,
  error_detail AS errorDetail, budget_json AS budgetJson, usage_json AS usageJson,
  duration_ms AS durationMs, operation_id AS operationId, revision,
  created_at AS createdAt, updated_at AS updatedAt FROM research_explores`;

const parse = <T>(value: string | null, fallback: T): T => {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};

function toPublic(row: ExploreRow): ExplorePublic {
  return {
    id: row.id,
    question: row.question,
    mode: row.mode,
    status: row.status,
    usePersonalContext: row.usePersonalContext === 1,
    topicId: row.topicId,
    providers: parse<ProviderOutcome[]>(row.providersJson, []),
    sources: parse<ExternalSource[]>(row.sourcesJson, []),
    report: parse<ExploreReport | null>(row.reportJson, null),
    notes: parse<string[]>(row.notesJson, []),
    errorCode: row.errorCode,
    errorDetail: row.errorDetail,
    budget: parse<Record<string, unknown>>(row.budgetJson, {}),
    usage: parse<Record<string, unknown> | null>(row.usageJson, null),
    durationMs: row.durationMs,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function getExplore(id: string): ExplorePublic {
  const row = sqlite.prepare(`${SELECT} WHERE id = ?`).get(id) as ExploreRow | undefined;
  if (!row) throw new WorkspaceError(404, 'explore_not_found');
  return toPublic(row);
}

export function listExplores(limit = 20, offset = 0) {
  const rows = sqlite.prepare(`${SELECT} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(limit + 1, offset) as ExploreRow[];
  return {
    items: rows.slice(0, limit).map(toPublic),
    limit, offset,
    nextOffset: rows.length > limit ? offset + limit : null,
  };
}

// ---- 运行中的取消 -----------------------------------------------------------

const running = new Map<string, AbortController>();

export function cancelExplore(id: string): ExplorePublic {
  const row = sqlite.prepare(`${SELECT} WHERE id = ?`).get(id) as ExploreRow | undefined;
  if (!row) throw new WorkspaceError(404, 'explore_not_found');
  if (row.status !== 'pending' && row.status !== 'running') return toPublic(row);
  running.get(id)?.abort();
  sqlite.prepare(`UPDATE research_explores SET status = 'cancelled', revision = revision + 1,
      updated_at = ? WHERE id = ?`).run(Date.now(), id);
  return getExplore(id);
}

function activeCount(): number {
  return (sqlite.prepare(`SELECT count(*) AS n FROM research_explores
    WHERE status IN ('pending', 'running')`).get() as { n: number }).n;
}

// ---- 主流程 -----------------------------------------------------------------

/**
 * 结果排序：先在本地用个人上下文加权，再按来源可信度。
 * 注意：个人上下文只在本地参与打分，绝不拼进发往外部服务的查询。
 */
function rankSources(
  sources: ExternalSource[], question: string, personalTerms: string[],
): ExternalSource[] {
  const terms = question.toLowerCase().split(/[\s,，、。?？!！]+/).filter((term) => term.length >= 2);
  const score = (source: ExternalSource) => {
    const text = `${source.title} ${source.excerpt}`.toLowerCase();
    let value = 0;
    for (const term of terms) if (text.includes(term)) value += 10;
    // 个人上下文只在本地加权
    for (const term of personalTerms) if (text.includes(term)) value += 6;
    if (source.sourceType === 'resource') value += 4;
    if (source.sourceType === 'github') value += 2;
    return value;
  };
  return [...sources].sort((a, b) => score(b) - score(a) || a.key.localeCompare(b.key));
}

export async function runExplore(
  input: z.infer<typeof exploreCreate>, signal: AbortSignal,
): Promise<ExplorePublic> {
  if (activeCount() >= EXPLORE_LIMITS.maxActiveRuns) {
    throw new WorkspaceError(429, 'too_many_active_runs', { limit: EXPLORE_LIMITS.maxActiveRuns });
  }

  // 幂等：同 operationId 直接回放。
  const replay = sqlite.prepare(`${SELECT} WHERE operation_id = ?`).get(input.operationId) as ExploreRow | undefined;
  if (replay) return toPublic(replay);

  const startedAt = Date.now();
  // P0-01C：用户显式关闭优先于模式默认值。
  // 显式 false → 禁止个人上下文；显式 true → 仍受服务端全局授权约束；
  // 未指定 → 仅此时才由 personalized 模式决定。
  const usePersonal = input.usePersonalContext === false
    ? false
    : input.usePersonalContext === true
      ? true
      : input.mode === 'personalized';
  // §08：全局总闸门关闭时，显式 true 与 personalized 模式都不得开启个人上下文。
  const personalAllowed = usePersonal && longTermMemoryEnabled();
  const notes: string[] = [];

  // 个人上下文只在这里生成，只用于本地排序与措辞。
  let personalTerms: string[] = [];
  let personalSummary: string | null = null;
  // P0-01：把 bundle 提到外层，出站时要用它的 grant/ledger 声明来源。
  let contextBundle: ContextBundle | null = null;
  if (personalAllowed) {
    contextBundle = buildContext({
      query: input.question, mode: 'discuss',
      topicId: input.topicId ?? null, useMemory: personalAllowed, maxItems: 6,
    });
    const bundle = contextBundle;
    personalTerms = bundle.items
      .filter((item) => item.section === 'memory')
      .flatMap((item) => item.excerpt.split(/[\s,，、。]+/).filter((word) => word.length >= 2))
      .slice(0, 12);
    personalSummary = bundle.items
      .slice(0, 4)
      .map((item) => `- [${item.section}] ${item.title}`)
      .join('\n') || null;
    if (bundle.items.length === 0) notes.push('没有找到与你相关的个人记录，本次按普通研究进行。');
  }

  const providerIds = providersForMode(input.mode).slice(0, EXPLORE_LIMITS.maxProviders);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort);
  const deadline = AbortSignal.timeout(EXPLORE_LIMITS.maxDurationMs);

  const id = randomUUID();
  const budget = {
    maxProviders: EXPLORE_LIMITS.maxProviders,
    maxPerProvider: EXPLORE_LIMITS.maxPerProvider,
    maxSourcesForReport: EXPLORE_LIMITS.maxSourcesForReport,
    maxDurationMs: EXPLORE_LIMITS.maxDurationMs,
    providers: providerIds,
  };
  const now = Date.now();
  sqlite.prepare(`INSERT INTO research_explores
    (id, question, mode, status, use_personal_context, topic_id, providers_json, sources_json,
     notes_json, budget_json, operation_id, revision, created_at, updated_at)
    VALUES (?, ?, ?, 'running', ?, ?, '[]', '[]', ?, ?, ?, 1, ?, ?)`)
    .run(id, input.question, input.mode, personalAllowed ? 1 : 0, input.topicId ?? null,
      JSON.stringify(notes), JSON.stringify(budget), input.operationId, now, now);
  running.set(id, controller);

  const outcomes: ProviderOutcome[] = [];
  const collected: ExternalSource[] = [];

  try {
    for (const providerId of providerIds) {
      if (controller.signal.aborted || deadline.aborted) break;
      const provider = providerById(providerId);
      if (!provider) continue;
      if (!provider.available()) {
        outcomes.push({
          provider: providerId, ok: false, items: [], elapsedMs: 0,
          errorCode: 'search_unavailable',
          errorDetail: provider.unavailableReason() ?? '该检索服务不可用',
        });
        notes.push(`${provider.label}：${provider.unavailableReason() ?? '不可用'}。`);
        continue;
      }
      const started = Date.now();
      try {
        // 只用研究问题本身检索；个人上下文不参与查询构造。
        const items = await provider.search(input.question, {
          limit: EXPLORE_LIMITS.maxPerProvider,
          signal: AbortSignal.any([controller.signal, deadline]),
        });
        outcomes.push({ provider: providerId, ok: true, items, elapsedMs: Date.now() - started });
        collected.push(...items);
      } catch (error) {
        const aborted = controller.signal.aborted;
        outcomes.push({
          provider: providerId, ok: false, items: [], elapsedMs: Date.now() - started,
          errorCode: aborted ? 'cancelled' : 'provider_failed',
          errorDetail: (error as Error).message.slice(0, 200),
        });
        if (!aborted) notes.push(`${provider.label} 检索失败：${(error as Error).message.slice(0, 120)}`);
      }
    }
  } finally {
    signal.removeEventListener('abort', abort);
    running.delete(id);
  }

  if (controller.signal.aborted) {
    sqlite.prepare(`UPDATE research_explores SET status = 'cancelled', providers_json = ?,
        notes_json = ?, duration_ms = ?, revision = revision + 1, updated_at = ?
      WHERE id = ?`)
      .run(JSON.stringify(outcomes), JSON.stringify(notes), Date.now() - startedAt, Date.now(), id);
    return getExplore(id);
  }

  // 去重：同一 URL 或同一个 key 只保留第一条。
  const seen = new Set<string>();
  const deduped = collected.filter((source) => {
    const identity = source.url ?? source.key;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });

  const ranked = rankSources(deduped, input.question, personalTerms)
    .slice(0, EXPLORE_LIMITS.maxSourcesForReport)
    .map((source) => ({ ...source, excerpt: source.excerpt.slice(0, EXPLORE_LIMITS.maxExcerptChars) }));

  const anyProviderOk = outcomes.some((outcome) => outcome.ok);
  let report: ExploreReport | null = null;
  let usage: Record<string, unknown> | null = null;

  if (ranked.length === 0) {
    notes.push('本次没有取回任何外部来源，因此不生成结论。');
  } else {
    try {
      report = await synthesize(input, ranked, personalSummary, contextBundle, controller.signal);
      usage = { synthesized: true };
    } catch (error) {
      // 模型不可用不应让整个研究失败——已取回的来源仍然可用。
      notes.push(`AI 综合分析不可用：${(error as Error).message.slice(0, 120)}。以下仅列出取回的来源。`);
      usage = { synthesized: false };
    }
  }

  const status: ExplorePublic['status'] = report
    ? (outcomes.every((outcome) => outcome.ok) ? 'completed' : 'partial')
    : (anyProviderOk && ranked.length > 0 ? 'partial' : 'failed');

  sqlite.prepare(`UPDATE research_explores SET status = ?, providers_json = ?, sources_json = ?,
      report_json = ?, notes_json = ?, usage_json = ?, duration_ms = ?,
      error_code = ?, error_detail = ?, revision = revision + 1, updated_at = ?
    WHERE id = ?`)
    .run(status, JSON.stringify(outcomes), JSON.stringify(ranked),
      report ? JSON.stringify(report) : null, JSON.stringify(notes), JSON.stringify(usage),
      Date.now() - startedAt,
      status === 'failed' ? 'no_results' : null,
      status === 'failed' ? '所有检索来源都没有返回可用结果' : null,
      Date.now(), id);

  return getExplore(id);
}

/** 单次模型综合；evidenceRefs 必须命中本次真实取回的来源键。 */
async function synthesize(
  input: z.infer<typeof exploreCreate>,
  sources: ExternalSource[],
  personalSummary: string | null,
  bundle: ContextBundle | null,
  signal: AbortSignal,
): Promise<ExploreReport> {
  const sourceList = sources.map((source) => ({
    key: source.key,
    type: source.sourceType,
    title: source.title,
    url: source.url,
    excerpt: source.excerpt,
    metadata: source.metadata,
  }));

  const row = await getSettingsRow();
  if (!row?.apiKeyCiphertext) throw new WorkspaceError(409, 'ai_not_configured');
  if (!row.enabled) throw new WorkspaceError(409, 'ai_disabled');

  let apiKey = '';
  let raw = '';
  const systemText = [
    '你是「拾念」的外部研究助手。',
    '严格只使用 sources 中的内容作答；evidenceRefs 只能用给定的 key，不许编造。',
    '必须把「外部来源说的」与「你的推断或建议」分开。',
    '不确定或来源没覆盖的，写进 uncertainty，不要补全。',
    '不要声称用户已经做过、学过或掌握任何东西。',
    '只输出 JSON。',
  ].join('\n');
  const promptText = JSON.stringify({
    question: input.question,
    mode: input.mode,
    sources: sourceList,
    personalContext: personalSummary,
    note: personalSummary
      ? 'personalContext 仅用于判断相关性，不得当作外部事实引用。'
      : '本次未使用个人上下文。',
  });
  try {
    apiKey = decryptApiKey(row.apiKeyCiphertext);
    const grant = bundle?.grant ?? grantForScene({ scene: 'knowledge_explore', useMemory: false });
    const ledger = bundle?.ledger ?? ledgerFrom({ grant, sentRefs: [] });
    const response = await callModel({
      apiKey, baseUrl: row.baseUrl, modelId: row.modelId, allowLocal: Boolean(row.allowLocal),
    }, {
      system: systemText,
      prompt: promptText,
      maxOutputTokens: EXPLORE_LIMITS.modelMaxOutputTokens,
      temperature: 0.2,
      timeoutMs: getAiTimeoutMs(),
      signal,
      // P0-01 收口：无论是否带个人上下文，均恒携带显式服务端 grant 与 ledger；
      // 无个人上下文时签发 knowledge_explore 无记忆授权。
      outbound: declareOutbound({
        system: systemText,
        prompt: promptText,
        grant,
        ledger,
        declaration: bundle
          ? contextDeclaration(bundle, 'researchEngine.report')
          : {
            channel: 'researchEngine.report',
            sources: ['user_input', 'resource'],
            refs: [],
            memoryDerived: false,
          },
      }),
    });
    raw = response.text;
  } catch {
    throw new WorkspaceError(502, 'model_failed');
  }

  let parsed: ExploreReport;
  try {
    parsed = reportSchema.parse(JSON.parse(extractJsonText(raw)));
  } catch {
    throw new WorkspaceError(502, 'invalid_response');
  }
  if (apiKey === undefined) apiKey = '';

  const keys = new Set(sources.map((source) => source.key));
  for (const finding of parsed.findings) {
    for (const ref of finding.evidenceRefs) {
      if (!keys.has(ref)) throw new WorkspaceError(502, 'invalid_evidence_ref', { ref });
    }
  }
  return parsed;
}
