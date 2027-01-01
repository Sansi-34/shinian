/**
 * ContextEngine：确定性地组装个人上下文。
 *
 * 改造前的真实行为：`answerWithContext` 只把客户端显式传入的 `topicId/planId/refs`
 * 交给模型；不传 = 模型只看到当前这一句话。服务端既没有会话存储，也不会主动检索。
 *
 * 本模块把「挑什么进上下文」收回服务端：按确定性规则检索、打分、去重、控预算，
 * 并输出可追溯来源。**不调用任何模型**，因此不产生额外 AI 消耗。
 *
 * 硬规则：
 *  - 只使用 status='active' 且未过期的记忆；candidate/disabled/superseded/expired 一律不注入。
 *  - 停用或过期的记忆即使被客户端点名也会被拒绝（沿用 memoryReference 的判定）。
 *  - 所有检索都在当前账号的租户库内进行，不存在跨账号取数路径。
 */
import { sqlite } from '../db/db';
import { runFullTextSearch } from './ftsSearchService';
import { getNode, memoryReference, type Reference } from './knowledgeService';
import { getPlan } from './planService';
import { buildTodayBriefForAi, type TodayBriefForAi } from './todaySnapshotService';
import { longTermMemoryEnabled } from './workspaceSettings';
import { resolvePolicy, type ContextPolicy, type Scene, type SourceKey } from './contextPolicy';
import { conversationHistory, type ConversationSummaryMeta } from './conversationService';
// MEMORY-001 R-01：主题范围判定与 `memoryRetrieval.memoryScopeAllows` 共用同一份 SQL 谓词。
import { MEMORY_SCOPE_SQL } from './memoryRetrieval';
import {
  PERSONAL_CONTEXT_MARKER,
  declareOutbound,
  grantFor,
  isMemoryRef,
  type OutboundAttestation,
  type OutboundDeclaration,
  type OutboundGrant,
  type OutboundLedger,
  type OutboundSource,
  type OutboundWithheld,
} from './outboundGuard';

const DEFAULT_BUDGET_CHARS = 12_000;
const MAX_ITEMS = 8;
const EXCERPT_CHARS = 600;

export type ContextSection = 'topic_state' | 'memory' | 'record' | 'graph' | 'resource' | 'explicit' | 'tool';

/**
 * 当前会话短期上下文（DESKTOP-003A/D）。
 *
 * 与长期记忆分开处理：它只来自**本会话**的持久化消息，按会话预算裁剪；
 * 关闭长期记忆时，凡是当年回答里含记忆派生内容的消息一律不回传（只计数）。
 */
export type ConversationContext = {
  conversationId: string;
  turns: Array<{ role: 'user' | 'assistant'; content: string; seq: number; memoryDerived: boolean }>;
  /** 长会话早期消息摘要（附来源记录；原始消息完整保留在 SQLite 中）。 */
  summary: ConversationSummaryMeta | null;
  usedChars: number;
  usedTokens: number;
  tokenBudget: number;
  /** 因关闭长期记忆而未回传的助手消息条数。 */
  withheldByMemory: number;
  /** 因预算未纳入的历史条数。 */
  droppedByBudget: number;
};

/** 工具返回结果：资料，不是用户事实；单独计配额，单独标注。 */
export type ToolResultEntry = {
  toolId: string;
  title?: string;
  text: string;
  /** 工具调用是否被授权执行（未授权的结果不应进入这里，这里再核一次）。 */
  permission: 'granted' | 'denied';
};

/**
 * 上下文预算计划（§06）：总预算必须同时覆盖系统提示、历史对话、记忆、主题、
 * 资料、工具描述与工具返回，而不是只给"资料"留一份额度。
 */
export type ContextBudgetPlan = {
  limitChars: number;
  reservedSystemChars: number;
  reservedToolSchemaChars: number;
  availableForSources: number;
  usedForSources: number;
  usedForConversation: number;
  sections: Record<string, { items: number; chars: number }>;
  trimmed: boolean;
  notes: string[];
};


export type ContextItem = {
  ref: string;
  title: string;
  excerpt: string;
  revision: number;
  href: string | null;
  basis: string;
  sourceRef?: string;
  section: ContextSection;
  /** 由记忆派生（`memory:*` 或 section='memory'）。改个名字/换个 section 都绕不过出站校验。 */
  memoryDerived?: boolean;
  score: number;
  /** 为什么被选中，便于审计。 */
  reason: string;
};

export type TopicState = {
  topicId: string;
  title: string;
  archived: boolean;
  exploringQuestion: string | null;
  description: string | null;
  latestPlan: {
    id: string; revision: number; status: string; title: string; goal: string;
    steps: Array<{ id: string; title: string; status: string }>;
  } | null;
  recentAttempts: Array<{
    id: string; step: string; state: string; outcome: string | null;
    resultText: string | null; observedAt: number | null;
  }>;
  openQuestions: string[];
  confirmedDecisions: Array<{ id: string; content: string }>;
  /** 本主题状态里含记忆派生内容（`confirmedDecisions`）。关闭长期记忆时必须为 false。 */
  memoryDerived: boolean;
};

export type ContextBundle = {
  items: ContextItem[];
  topicState: TopicState | null;
  dropped: Array<{ ref: string; section: ContextSection; score: number; reason: string }>;
  /** 检索到但因不可引用被排除的条目（停用/过期/已删除）。 */
  excluded: Array<{ ref: string; section: ContextSection; reason: string }>;
  /** 本次服务端签发的出站授权（调用方必须原样传给 callModel 的 outbound.grant）。 */
  grant: OutboundGrant;
  /** 本次实际发送/扣留的账本（前端三态展示与审计用）。 */
  ledger: OutboundLedger;
  budget: { limitChars: number; usedChars: number; itemLimit: number };
  /** 真实预算分配（含系统提示与工具描述占用），供前端展示与审计。 */
  budgetPlan: ContextBudgetPlan;
  /** 当前会话短期上下文；没有会话时为 null。 */
  conversation: ConversationContext | null;
  /** 今日时间基准与可选业务安排摘要（不含任何长期记忆）。 */
  todayBrief?: TodayBriefForAi | null;
  /** 本次纳入的工具返回条目（来自已授权的工具执行）。 */
  toolResults: ToolResultEntry[];
  /** 本次使用的检索词，便于排查中文召回问题。 */
  terms: string[];
  policy: ContextPolicy;
  stats: {
    scene: Scene;
    perSource: Record<string, { items: number; chars: number }>;
    graph: { candidates: number; edges: number; truncated: boolean };
    retrieved: number;
    used: number;
    elapsedMs: number;
  };
  notes: string[];
};

export type ContextRequest = {
  query: string;
  mode: string;
  /** 调用方显式声明的场景；不传则由 mode 与主题推断。 */
  scene?: Scene;
  topicId?: string | null;
  planId?: string | null;
  explicitRefs?: string[];
  useMemory?: boolean;
  budgetChars?: number;
  maxItems?: number;
  /** 便于把一次请求的授权与日志对回；不传则自动生成。 */
  requestId?: string;
  /**
   * 当前会话 id：给了就由服务端从库里取**短期上下文**，
   * 不再采信客户端自己拼的历史（客户端拼的历史无法证明来源属性）。
   */
  conversationId?: string | null;
  /** 排除 seq >= 该值的消息（防止把本轮刚落库的用户原话重复拼入历史上下文）。 */
  excludeMessageSeqFrom?: number;
  /** 已授权的工具返回结果（由工具执行层传入，绝不来自模型或前端文本）。 */
  toolResults?: ToolResultEntry[];
  /** 系统提示实际占用字符数，用于把预算算全（§06 预算必须覆盖系统提示）。 */
  systemPromptChars?: number;
  /** 工具描述占用字符数（工具清单也要吃预算）。 */
  toolSchemaChars?: number;
  /** 用户展示时区（用于注入准确的当前日期、星期与今日日程/待办视野）。 */
  timezone?: string | null;
};

// ---- 中文检索词 -------------------------------------------------------------

/**
 * 中文检索词提取（确定性，无外部依赖）。
 *
 * 真实测试发现：整句子串匹配对自然问句基本无效——
 * 「我用的是什么开发板？」无法命中「我使用 STM32F103C8T6 开发板」。
 * 因此先剔除疑问词与虚词，再对剩余中文片段补二元组，保证「开发板」「烙铁」这类
 * 关键实体能命中；长片段优先，数量受限，避免把查询放大成全表扫描。
 */
const STOP_WORDS = /(什么|为什么|怎么|怎样|如何|是否|可以|能不能|我的|我是|我用|我们|这个|那个|一下|请问|记得|之前|以前|的吗|了吗|吗|呢|吧|的|了|是|我|你|他|她|它|和|与|或|在|有|没有|不|很|都|就|也|还|又|再|被|把|让|给|对|从|到|为|以|于|将|等|用|使用|需要|应该)/g;

export function extractTerms(query: string): string[] {
  const cleaned = query.replace(/[^\p{Script=Han}A-Za-z0-9]+/gu, ' ').trim();
  if (!cleaned) return [];
  const runs = cleaned
    .split(STOP_WORDS)
    .flatMap((part) => part.split(/\s+/))
    .map((term) => term.trim().toLowerCase())
    .filter((term) => term.length >= 2);

  const terms = new Set<string>(runs);
  for (const run of runs) {
    if (!/^[\p{Script=Han}]+$/u.test(run) || run.length <= 2) continue;
    for (let i = 0; i + 2 <= run.length; i += 1) terms.add(run.slice(i, i + 2));
  }
  return [...terms].sort((a, b) => b.length - a.length).slice(0, 8);
}

function likeParams(terms: string[], raw: string): string[] {
  if (terms.length === 0) return [`%${raw}%`];
  return terms.map((term) => `%${term}%`);
}

/** 取一条记录的可检索文本，用于判断证据强度。 */
function searchableText(ref: string): string {
  const [type, id] = ref.split(':');
  if (type === 'capture' || type === 'experience') {
    return (sqlite.prepare('SELECT raw_text AS t FROM captures WHERE id = ?').get(id) as { t: string } | undefined)?.t ?? '';
  }
  if (type === 'attempt') {
    return (sqlite.prepare(`SELECT step || ' ' || COALESCE(result_text,'') || ' ' ||
        COALESCE(problems,'') || ' ' || COALESCE(action_description,'') AS t
      FROM attempts WHERE id = ?`).get(id) as { t: string } | undefined)?.t ?? '';
  }
  if (type === 'plan') {
    return (sqlite.prepare(`SELECT content_json AS t FROM plan_versions
      WHERE plan_id = ? ORDER BY revision DESC LIMIT 1`).get(id) as { t: string } | undefined)?.t ?? '';
  }
  if (type === 'memory') {
    return (sqlite.prepare(`SELECT COALESCE(title,'') || ' ' || content AS t FROM memories WHERE id = ?`)
      .get(id) as { t: string } | undefined)?.t ?? '';
  }
  if (type === 'resource') {
    return (sqlite.prepare(`SELECT group_concat(text, ' ') AS t
      FROM (SELECT text FROM resource_chunks WHERE resource_id = ? ORDER BY ordinal ASC LIMIT 20)`)
      .get(id) as { t: string } | undefined)?.t ?? '';
  }
  return '';
}

/**
 * 证据强度门槛：二元组很容易因为共用「实验」「记录」这类通用词而误召回。
 * 规则：命中 2 个以上检索词，或命中一个长度 ≥3 的具体词，才算相关。
 * 实测：「量子纠缠实验」只有「实验」命中 → 不入选；
 *       「烙铁温度多少合适」命中「烙铁」「焊接」→ 入选；
 *       「我用的是什么开发板」命中「开发板」(3 字) → 入选。
 */
function hasEnoughEvidence(ref: string, terms: string[], raw = ''): boolean {
  if (terms.length === 0) return true;
  const text = searchableText(ref).toLowerCase();
  if (!text) return false;
  const hits = terms.filter((term) => text.includes(term));
  // 用户只输入了一个短词（如「焊接」）时，单次命中即可，不能因为不足 3 字就丢掉。
  if (raw.trim().length <= 4) return hits.length >= 1;
  if (hits.length >= 2) return true;
  return hits.some((term) => term.length >= 3);
}

// ---- 检索 -------------------------------------------------------------------

type PoolRow = { ref: string; updatedAt: number; ftsMatched?: boolean };

function topicAllowsRef(ref: string, topicId: string | null): boolean {
  if (!topicId) return true;
  const [kind, id] = ref.split(':');
  if (!id) return false;
  if (kind === 'topic') return id === topicId;
  if (kind === 'capture' || kind === 'experience') {
    return Boolean(
      sqlite
        .prepare('SELECT 1 AS ok FROM topic_members WHERE topic_id = ? AND capture_id = ?')
        .get(topicId, id),
    );
  }
  if (kind === 'attempt') {
    return Boolean(
      sqlite
        .prepare('SELECT 1 AS ok FROM workspace_node_topics WHERE topic_id = ? AND ref = ?')
        .get(topicId, ref),
    );
  }
  if (kind === 'plan') {
    return Boolean(
      sqlite
        .prepare('SELECT 1 AS ok FROM plans WHERE id = ? AND topic_id = ?')
        .get(id, topicId),
    );
  }
  return true;
}

/** 关键词命中的历史记录：优先走本地 SQLite FTS5 全文检索引擎，并融合 LIKE 兜底去重。 */
function searchRecords(params: string[], topicId: string | null, rawQuery = ''): PoolRow[] {
  const byRef = new Map<string, PoolRow>();
  const addRow = (row: PoolRow) => {
    const existing = byRef.get(row.ref);
    if (!existing) {
      byRef.set(row.ref, row);
      return;
    }
    if (row.ftsMatched && !existing.ftsMatched) {
      byRef.set(row.ref, { ...existing, ftsMatched: true, updatedAt: Math.max(existing.updatedAt, row.updatedAt) });
    }
  };

  // 1) 优先用 SQLite FTS5 精准召回念头 / 实践 / 经验 / 主题（BM25 排序）
  if (rawQuery.trim().length > 0) {
    try {
      const fts = runFullTextSearch(rawQuery, {
        types: ['capture', 'attempt', 'experience', 'topic'],
        limitPerType: 8,
      });
      for (const hit of fts.unified) {
        const ref = `${hit.entityType}:${hit.id}`;
        if (!topicAllowsRef(ref, topicId)) continue;
        addRow({ ref, updatedAt: hit.updatedAt, ftsMatched: true });
      }
    } catch {
      /* FTS 暂不可用时静默回退到下方 LIKE 查询 */
    }
  }

  // 2) 兼容多词拆分与计划正文检索（plans 目前不在 FTS5 索引中）
  const capWhere = params.map(() => 'raw_text LIKE ?').join(' OR ');
  for (const row of sqlite.prepare(`SELECT (CASE WHEN kind = 'experience' THEN 'experience:' ELSE 'capture:' END) || id AS ref,
      updated_at AS updatedAt FROM captures
    WHERE archived_at IS NULL AND (${capWhere})
      AND (? IS NULL OR id IN (SELECT capture_id FROM topic_members WHERE topic_id = ?))
    ORDER BY updated_at DESC LIMIT 20`).all(...params, topicId, topicId) as PoolRow[]) {
    addRow(row);
  }

  const attemptWhere = params
    .map(() => `(step LIKE ? OR COALESCE(result_text,'') LIKE ? OR COALESCE(problems,'') LIKE ?
                 OR COALESCE(action_description,'') LIKE ?)`)
    .join(' OR ');
  for (const row of sqlite.prepare(`SELECT 'attempt:' || id AS ref, updated_at AS updatedAt FROM attempts
    WHERE (${attemptWhere})
      AND (? IS NULL OR EXISTS (SELECT 1 FROM workspace_node_topics t
        WHERE t.topic_id = ? AND t.ref = 'attempt:' || attempts.id))
    ORDER BY created_at DESC LIMIT 20`)
    .all(...params.flatMap((p) => [p, p, p, p]), topicId, topicId) as PoolRow[]) {
    addRow(row);
  }

  const planWhere = params.map(() => 'v.content_json LIKE ?').join(' OR ');
  for (const row of sqlite.prepare(`SELECT 'plan:' || p.id AS ref, p.updated_at AS updatedAt
    FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.revision = p.revision
    WHERE (${planWhere}) AND (? IS NULL OR p.topic_id = ?)
    ORDER BY p.updated_at DESC LIMIT 10`).all(...params, topicId, topicId) as PoolRow[]) {
    addRow(row);
  }

  return [...byRef.values()];
}

/** 生效中的长期记忆（任一词命中）。仅 active + enabled + 未过期。 */
function searchMemories(params: string[], topicId: string | null): Array<{
  ref: string; updatedAt: number; verification: string;
}> {
  const where = params.map(() => "(content LIKE ? OR COALESCE(title,'') LIKE ?)").join(' OR ');
  return sqlite.prepare(`SELECT 'memory:' || id AS ref, updated_at AS updatedAt,
      verification_status AS verification
    FROM memories
    WHERE status = 'active' AND enabled = 1
      AND (valid_until IS NULL OR valid_until > ?)
      AND (${where})
      AND ${MEMORY_SCOPE_SQL}
    ORDER BY updated_at DESC LIMIT 20`)
    .all(Date.now(), ...params.flatMap((p) => [p, p]), topicId) as Array<{
      ref: string; updatedAt: number; verification: string;
    }>;
}

// ---- 主题状态 ---------------------------------------------------------------

/**
 * 主题状态。
 *
 * P0-01：`confirmedDecisions` 来自 memories(kind='decision')，属于**记忆派生**内容。
 * 因此这里必须拿到授权：`allowMemory=false` 时**根本不查**这些记忆，只返回业务真实状态
 * （计划步骤、最近实践、开放问题是业务表，不是记忆）。关闭记忆 ≠ 关闭当前对话。
 */
function topicState(topicId: string, allowMemory: boolean, includeBusiness = true): TopicState | null {
  const topic = sqlite.prepare(`SELECT id, title, exploring_question AS exploringQuestion,
      description, archived_at AS archivedAt FROM topics WHERE id = ?`)
    .get(topicId) as
    { id: string; title: string; exploringQuestion: string | null; description: string | null; archivedAt: number | null } | undefined;
  if (!topic) return null;

  // §07：先确定授权范围再构建上下文。
  // 普通对话（general）只允许主题实体本身；计划/实践/开放问题/已确认决定这些
  // 业务内容一概不查询、不注入——需要完整主题讨论请显式进入 discuss / topic_continue。
  if (!includeBusiness) {
    return {
      topicId: topic.id,
      title: topic.title,
      archived: topic.archivedAt !== null,
      exploringQuestion: topic.exploringQuestion,
      description: topic.description,
      latestPlan: null,
      recentAttempts: [],
      openQuestions: [],
      confirmedDecisions: [],
      memoryDerived: false,
    };
  }

  const plan = sqlite.prepare(`SELECT id FROM plans
    WHERE topic_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1`)
    .get(topicId) as { id: string } | undefined;

  let latestPlan: TopicState['latestPlan'] = null;
  if (plan) {
    const full = getPlan(plan.id);
    const decisions = new Map<string, string>();
    for (const row of sqlite.prepare(`SELECT step_id AS stepId, decision FROM plan_step_decisions
      WHERE plan_id = ?`).all(plan.id) as { stepId: string; decision: string }[]) {
      decisions.set(row.stepId, row.decision);
    }
    latestPlan = {
      id: full.id,
      revision: full.revision,
      status: full.status,
      title: full.content.title,
      goal: full.content.goal,
      steps: full.content.steps.map((step) => ({
        id: step.id,
        title: step.title,
        // 步骤完成只认用户决定，不按时间推断。
        status: decisions.get(step.id) === 'done'
          ? 'done'
          : decisions.get(step.id) === 'skipped' ? 'skipped' : 'open',
      })),
    };
  }

  const recentAttempts = sqlite.prepare(`SELECT a.id, a.step, a.state, a.outcome,
      a.result_text AS resultText, a.observed_at AS observedAt
    FROM attempts a
    WHERE EXISTS (SELECT 1 FROM workspace_node_topics t WHERE t.topic_id = ? AND t.ref = 'attempt:' || a.id)
    ORDER BY a.created_at DESC LIMIT 5`).all(topicId) as TopicState['recentAttempts'];

  const openQuestions = (sqlite.prepare(`SELECT a.open_questions AS q FROM attempts a
    WHERE a.open_questions IS NOT NULL AND trim(a.open_questions) <> ''
      AND EXISTS (SELECT 1 FROM workspace_node_topics t WHERE t.topic_id = ? AND t.ref = 'attempt:' || a.id)
    ORDER BY a.created_at DESC LIMIT 5`).all(topicId) as Array<{ q: string }>)
    .flatMap((row) => row.q.split(/[\n；;。]/))
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, 6);

  const confirmedDecisions = allowMemory
    ? sqlite.prepare(`SELECT id, content FROM memories
        WHERE status = 'active' AND enabled = 1 AND kind = 'decision'
          AND (valid_until IS NULL OR valid_until > ?)
          AND (topic_id = ? OR topic_id IS NULL)
        ORDER BY updated_at DESC LIMIT 5`).all(Date.now(), topicId) as Array<{ id: string; content: string }>
    : [];

  return {
    topicId: topic.id,
    title: topic.title,
    archived: topic.archivedAt !== null,
    exploringQuestion: topic.exploringQuestion,
    description: topic.description,
    latestPlan,
    recentAttempts,
    openQuestions,
    confirmedDecisions,
    memoryDerived: confirmedDecisions.length > 0,
  };
}

// ---- 打分与预算 -------------------------------------------------------------

function scoreOf(
  section: ContextSection, ref: string, query: string, updatedAt: number,
  verification?: string,
): { score: number; reason: string } {
  const reasons: string[] = [];
  let score = 0;
  if (section === 'explicit') {
    score += 1000;
    reasons.push('用户显式选择');
  }
  if (section === 'memory') {
    score += 300;
    reasons.push('生效中的长期记忆');
    if (verification === 'user_confirmed') {
      score += 50;
      reasons.push('用户已确认');
    }
  }
  if (section === 'topic_state') {
    score += 200;
    reasons.push('当前主题范围内');
  }
  if (section === 'record') {
    score += 100;
    reasons.push('关键词命中历史记录');
  }
  if (section === 'tool') {
    // 工具结果优先于普通记录（它是本轮用户明确要求查的东西），但仍低于显式选择。
    score += 260;
    reasons.push('本轮工具返回结果');
  }
  if (query && ref.includes(query)) score += 20;
  if (Date.now() - updatedAt < 7 * 86_400_000) {
    score += 30;
    reasons.push('最近 7 天内更新');
  }
  return { score, reason: reasons.join('，') || '相关性' };
}

const sizeOf = (item: ContextItem) => item.title.length + item.excerpt.length;

/** 上下文来源 → 策略里的预算槽位。外部资料单独占配额，不与个人记录混算。 */
const SOURCE_OF: Record<ContextSection, SourceKey> = {
  explicit: 'records',
  topic_state: 'topic_state',
  memory: 'memory',
  record: 'records',
  graph: 'graph',
  resource: 'records',
  tool: 'tools',
};

/**
 * 外部资料只在「会读个人记录」的场景里读取，配额取记录配额的一半且最多 2 条。
 * 这样普通问答不会被资料淹没，日程协调也不会去翻文档。
 */
function resourceBudgetOf(policy: ContextPolicy): { enabled: boolean; maxItems: number; maxChars: number } {
  if (!policy.sources.records.enabled) return { enabled: false, maxItems: 0, maxChars: 0 };
  return {
    enabled: true,
    maxItems: Math.min(2, policy.sources.records.maxItems),
    maxChars: Math.min(1800, Math.floor(policy.sources.records.maxChars / 2)),
  };
}

/** 检索已解析完成的外部资料分段：优先 FTS5 全文召回，并融合 LIKE 兜底。 */
function searchResourceChunks(params: string[], rawQuery = ''): Array<{ ref: string; updatedAt: number; ftsMatched?: boolean }> {
  const byRef = new Map<string, { ref: string; updatedAt: number; ftsMatched?: boolean }>();
  if (rawQuery.trim().length > 0) {
    try {
      const fts = runFullTextSearch(rawQuery, { types: ['resource'], limitPerType: 6 });
      for (const hit of fts.resources) {
        const ref = `resource:${hit.id}`;
        byRef.set(ref, { ref, updatedAt: hit.updatedAt, ftsMatched: true });
      }
    } catch {
      /* ignore */
    }
  }
  const where = params.map(() => 'c.text LIKE ?').join(' OR ');
  for (const row of sqlite.prepare(`SELECT DISTINCT 'resource:' || r.id AS ref, r.updated_at AS updatedAt
    FROM resource_chunks c JOIN resources r ON r.id = c.resource_id
    WHERE r.extraction_status = 'completed' AND (${where})
    ORDER BY r.updated_at DESC LIMIT 10`).all(...params) as Array<{
      ref: string; updatedAt: number;
    }>) {
    if (!byRef.has(row.ref)) byRef.set(row.ref, row);
  }
  return [...byRef.values()];
}

type GraphExpansion = { refs: string[]; edges: number; truncated: boolean };

/**
 * 知识网络扩展（§6）：只沿 status='confirmed' 的关系走，一跳或两跳，硬上限。
 *
 * 可信边界：`workspace_knowledge_relations` 视图里 AI 提议的关系默认是 pending，
 * 被 status 过滤掉；剩下的要么是用户确认的关系，要么是从真实业务表投影出来的
 * 结构关系（主题成员、引用、证据）。因此这里不会把未确认关系当事实。
 * 没有来源或指向非法实体的引用会在 getNode / push 阶段被自然丢弃。
 */
function expandGraph(seeds: string[], depth: 0 | 1 | 2, maxNodes: number): GraphExpansion {
  if (depth === 0 || maxNodes <= 0 || seeds.length === 0) {
    return { refs: [], edges: 0, truncated: false };
  }
  const allowed = new Set(['capture', 'experience', 'attempt', 'topic', 'plan']);
  const seen = new Set(seeds);
  let frontier = seeds.filter((ref) => allowed.has(ref.split(':')[0]));
  const out: string[] = [];
  let edges = 0;
  let truncated = false;

  for (let hop = 0; hop < depth; hop += 1) {
    if (frontier.length === 0) break;
    const marks = frontier.map(() => '?').join(',');
    const rows = sqlite.prepare(`SELECT source_ref AS a, target_ref AS b
      FROM workspace_knowledge_relations
      WHERE status = 'confirmed' AND (source_ref IN (${marks}) OR target_ref IN (${marks}))
      LIMIT 200`).all(...frontier, ...frontier) as Array<{ a: string; b: string }>;

    const next: string[] = [];
    for (const row of rows) {
      edges += 1;
      for (const ref of [row.a, row.b]) {
        if (seen.has(ref)) continue;
        seen.add(ref);
        if (!allowed.has(ref.split(':')[0])) continue;
        if (out.length >= maxNodes) {
          truncated = true;
          continue;
        }
        out.push(ref);
        next.push(ref);
      }
    }
    frontier = next;
  }
  return { refs: out, edges, truncated };
}

/**
 * 装配当前会话的短期上下文。
 *
 * 关键点：历史消息由**服务端按会话 id 从库里取**，不采信客户端传入的历史数组。
 * 会话不存在时返回 null（不编造历史）；关闭长期记忆时，含记忆派生内容的回答整条不回传。
 */
function loadConversationContext(
  conversationId: string,
  policy: ContextPolicy,
  allowMemory: boolean,
  excludeMessageSeqFrom?: number,
): ConversationContext | null {
  const budget = policy.sources.conversation;
  let history;
  try {
    history = conversationHistory(conversationId, {
      maxMessages: Math.max(0, budget.maxItems),
      maxChars: budget.enabled ? budget.maxChars : 0,
      allowMemory,
      ...(excludeMessageSeqFrom !== undefined ? { beforeSeq: excludeMessageSeqFrom } : {}),
    });
  } catch {
    // 会话被删除 / id 非法：当作没有短期上下文，绝不虚构。
    return null;
  }
  if (!budget.enabled) {
    return {
      conversationId, turns: [], summary: null, usedChars: 0, usedTokens: 0, tokenBudget: 0,
      withheldByMemory: history.withheldByMemory,
      droppedByBudget: history.turns.length + history.droppedByBudget,
    };
  }
  return {
    conversationId,
    turns: history.turns,
    summary: history.summary,
    usedChars: history.usedChars,
    usedTokens: history.usedTokens,
    tokenBudget: history.tokenBudget,
    withheldByMemory: history.withheldByMemory,
    droppedByBudget: history.droppedByBudget,
  };
}

export function buildContext(input: ContextRequest): ContextBundle {
  const startedAt = Date.now();
  const query = input.query.trim();
  // §08：全局长期记忆授权是账户级总闸门。关闭后，单次请求传 useMemory=true
  // 也不能静默扩大授权——这是唯一的记忆放行点，所有个人上下文都经由此处。
  const useMemory = input.useMemory !== false && longTermMemoryEnabled();
  const policy = resolvePolicy({
    mode: input.mode, topicId: input.topicId ?? null, planId: input.planId ?? null, scene: input.scene,
  });
  // P0-01：授权由服务端按「用户本轮开关 + 场景策略」确定性生成，不接受客户端声明。
  const grant = grantFor({ policy, useMemory, ...(input.requestId ? { requestId: input.requestId } : {}) });
  const budgetChars = Math.min(
    18_000,
    Math.max(1_000, input.budgetChars ?? Math.min(DEFAULT_BUDGET_CHARS, policy.total.maxChars)),
  );
  const itemLimit = Math.min(MAX_ITEMS, Math.max(1, input.maxItems ?? policy.total.maxItems));
  const conversationId = input.conversationId ?? null;
  const budgetPlan: ContextBudgetPlan = {
    limitChars: budgetChars,
    reservedSystemChars: Math.max(0, input.systemPromptChars ?? 0),
    reservedToolSchemaChars: Math.max(0, input.toolSchemaChars ?? 0),
    availableForSources: 0,
    usedForSources: 0,
    usedForConversation: 0,
    sections: {},
    trimmed: false,
    notes: [],
  };
  // 会话短期上下文与预算分配在 `hold` 定义之后装配（扣留项要写进出站账本）。
  const topicId = input.topicId ?? null;
  const notes: string[] = [];
  const terms = extractTerms(query);

  const candidates: ContextItem[] = [];
  const seen = new Set<string>();
  const excluded: ContextBundle['excluded'] = [];
  const withheld: OutboundWithheld[] = [];

  const hold = (ref: string, section: ContextSection, reason: string) => {
    if (withheld.some((entry) => entry.ref === ref)) return;
    withheld.push({ ref, section, reason });
  };

  // ---- 当前会话短期上下文（§03 与长期记忆严格分开） ------------------------
  const conversation: ConversationContext | null = conversationId
    ? loadConversationContext(conversationId, policy, grant.allowMemory, input.excludeMessageSeqFrom)
    : null;
  if (conversation) {
    budgetPlan.usedForConversation = conversation.usedChars;
    budgetPlan.sections.conversation = {
      items: conversation.turns.length + (conversation.summary ? 1 : 0),
      chars: conversation.usedChars,
    };
    if (conversation.withheldByMemory > 0) {
      hold(
        'conversation.history', 'memory',
        `用户关闭长期记忆（useMemory=false）：本会话历史中 ${conversation.withheldByMemory} 条含记忆派生内容的回答未回传。`,
      );
      notes.push(`关闭长期记忆：本会话历史中 ${conversation.withheldByMemory} 条含记忆派生内容的回答未回传。`);
    }
    if (conversation.summary) {
      notes.push(
        `长会话早期第 ${conversation.summary.coveredFromSeq}–${conversation.summary.coveredToSeq} 条消息（共 ${conversation.summary.sourceCount} 条）以摘要形式进入上下文，原始记录全部完整保留。`,
      );
    } else if (conversation.droppedByBudget > 0) {
      budgetPlan.trimmed = true;
      notes.push(`会话历史按预算裁掉 ${conversation.droppedByBudget} 条；未静默改写任何内容。`);
    }
  }

  // 预算必须把系统提示与工具描述先扣掉，剩下的才是「来源可用额度」（§06）。
  budgetPlan.availableForSources = Math.max(
    0,
    budgetChars - budgetPlan.reservedSystemChars - budgetPlan.reservedToolSchemaChars - budgetPlan.usedForConversation,
  );
  if (budgetPlan.availableForSources <= 0) {
    budgetPlan.trimmed = true;
    budgetPlan.notes.push('系统提示与历史对话已占满预算：本轮不再注入任何来源（安全裁剪，不静默超支）。');
  }
  const sourceBudgetChars = Math.min(budgetChars, budgetPlan.availableForSources);

  // ---- 工具返回结果（只接受已授权的执行结果） ------------------------------
  const toolResults: ToolResultEntry[] = [];
  for (const entry of input.toolResults ?? []) {
    if (entry.permission !== 'granted') continue;
    if (!policy.sources.tools.enabled) {
      notes.push(`场景 ${policy.scene} 不注入工具结果；已丢弃 ${entry.toolId} 的返回内容。`);
      continue;
    }
    toolResults.push(entry);
  }

  const push = (
    ref: string,
    section: ContextSection,
    updatedAt: number,
    verification?: string,
    ftsBonus = 0,
  ) => {
    if (seen.has(ref)) return;
    const memoryDerived = section === 'memory' || isMemoryRef(ref);
    // 记忆派生内容一律要求 allowMemory：无论是显式引用、检索命中还是图谱派生。
    // 「显式引用」只说明用户挑了这个对象，不构成记忆授权。
    if (memoryDerived && !grant.allowMemory) {
      hold(ref, section, '用户关闭长期记忆（useMemory=false）：记忆派生来源不发送；显式引用不等于记忆授权。');
      seen.add(ref);
      return;
    }
    let node: Reference;
    try {
      // memory: 走 memoryReference，它会拒绝 candidate/disabled/superseded/expired。
      node = ref.startsWith('memory:')
        ? memoryReference(ref.slice('memory:'.length))
        : getNode(ref, EXCERPT_CHARS);
    } catch {
      excluded.push({ ref, section, reason: '不可引用：已停用/过期/已删除或无来源' });
      return;
    }
    seen.add(ref);
    const { score, reason } = scoreOf(section, ref, query, updatedAt, verification);
    candidates.push({
      ref, title: node.title, excerpt: node.excerpt, revision: node.revision,
      href: node.href, basis: node.basis, sourceRef: node.sourceRef,
      section, ...(memoryDerived ? { memoryDerived: true } : {}),
      score: score + ftsBonus,
      reason: ftsBonus > 0 ? `${reason}，FTS5 全文命中` : reason,
    });
  };

  for (const ref of input.explicitRefs ?? []) push(ref, 'explicit', Date.now());

  // 工具结果作为独立 section 计配额：它们是资料，不是用户事实。
  for (const [index, entry] of toolResults.entries()) {
    const ref = `tool:${entry.toolId}:${index}`;
    if (seen.has(ref)) continue;
    const trimmed = entry.text.length > EXCERPT_CHARS ? `${entry.text.slice(0, EXCERPT_CHARS)}…` : entry.text;
    const { score, reason } = scoreOf('tool', ref, query, Date.now());
    candidates.push({
      ref,
      title: entry.title ?? `工具结果 · ${entry.toolId}`,
      excerpt: trimmed,
      revision: 1,
      href: null,
      basis: 'model_observation',
      section: 'tool',
      score,
      reason: `${reason}（工具返回按资料处理，不是用户确认的事实）`,
    });
    seen.add(ref);
  }

  // 主题状态：受策略控制（普通问题不读）。记忆开关只影响其中「已确认决定」。
  const richTopicState = policy.scene !== 'general';
  const state = topicId && policy.sources.topic_state.enabled
    ? topicState(topicId, grant.allowMemory, richTopicState)
    : null;
  if (state) {
    if (!grant.allowMemory) {
      hold(
        'topic_state.confirmedDecisions', 'memory',
        '用户关闭长期记忆（useMemory=false）：未查询、未发送主题里已确认的决定。计划/实践/开放问题是业务状态，仍在授权范围内。',
      );
    }
    push(`topic:${state.topicId}`, 'topic_state', Date.now());
    if (richTopicState && state.latestPlan) push(`plan:${state.latestPlan.id}`, 'topic_state', Date.now());
    if (richTopicState) {
      for (const attempt of state.recentAttempts.slice(0, 3)) {
        push(`attempt:${attempt.id}`, 'topic_state', attempt.observedAt ?? Date.now());
      }
    } else {
      notes.push('普通对话只读取主题基本信息；需要完整主题讨论或续聊，请显式进入对应场景。');
    }
  }
  if (topicId && !policy.sources.topic_state.enabled) {
    notes.push(`场景 ${policy.scene} 不读取主题状态。`);
  }

  const resourceBudget = resourceBudgetOf(policy);
  let graphStats = { candidates: 0, edges: 0, truncated: false };

  if (query.length > 0) {
    const params = likeParams(terms, query);

    if (policy.sources.records.enabled) {
      for (const row of searchRecords(params, topicId, query)) {
        // FTS5 精确短语/BM25 命中或传统证据门槛通过才入选，兼顾召回率与精度。
        if (row.ftsMatched || hasEnoughEvidence(row.ref, terms, query)) {
          push(row.ref, 'record', row.updatedAt, undefined, row.ftsMatched ? 25 : 0);
        }
      }
    }

    if (grant.allowMemory) {
      for (const row of searchMemories(params, topicId)) {
        if (hasEnoughEvidence(row.ref, terms, query)) {
          push(row.ref, 'memory', row.updatedAt, row.verification);
        }
      }
    } else if (!useMemory) {
      // 检索层面也留痕：面板要能说清「本来会检索记忆，但用户关了」。
      hold('memory.search', 'memory', '用户关闭长期记忆（useMemory=false）：本次没有检索、也没有发送任何长期记忆。');
      notes.push('本次请求已关闭长期记忆，未注入任何记忆。');
    } else {
      notes.push(`场景 ${policy.scene} 不读取长期记忆。`);
    }

    // 外部资料（§9）：与个人记录分开计配额、分开标注，不能被当成用户经历。
    if (resourceBudget.enabled) {
      for (const row of searchResourceChunks(params, query)) {
        if (row.ftsMatched || hasEnoughEvidence(row.ref, terms, query)) {
          push(row.ref, 'resource', row.updatedAt, undefined, row.ftsMatched ? 20 : 0);
        }
      }
    }

    // 知识网络扩展：以已入选的实体为种子，受限跳数与节点数。
    if (policy.sources.graph.enabled) {
      const seeds = candidates
        .filter((item) => item.section !== 'memory')
        .map((item) => item.ref);
      const expansion = expandGraph(seeds, policy.graphDepth, policy.sources.graph.maxItems * 2);
      graphStats = {
        candidates: expansion.refs.length,
        edges: expansion.edges,
        truncated: expansion.truncated,
      };
      for (const ref of expansion.refs) {
        // 图谱扩展派生出的记忆引用同样要过记忆授权（不能靠「换个 section」绕过）。
        if (isMemoryRef(ref) && !grant.allowMemory) {
          hold(ref, 'graph', '图谱扩展命中记忆引用，但用户已关闭长期记忆，不发送。');
          continue;
        }
        push(ref, 'graph', Date.now());
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.ref.localeCompare(b.ref));

  const items: ContextItem[] = [];
  const dropped: ContextBundle['dropped'] = [];
  const perSource: Record<string, { items: number; chars: number }> = {};
  let usedChars = 0;

  for (const item of candidates) {
    const slot = SOURCE_OF[item.section];
    const budget = item.section === 'resource' ? resourceBudget : policy.sources[slot];
    const used = (perSource[slot] ??= { items: 0, chars: 0 });
    const size = sizeOf(item);

    if (!budget.enabled) {
      dropped.push({ ref: item.ref, section: item.section, score: item.score, reason: `场景 ${policy.scene} 不启用该来源` });
      continue;
    }
    // 用户显式选择的来源不受单来源配额限制，但仍计入总量。
    if (item.section !== 'explicit') {
      if (used.items >= budget.maxItems) {
        dropped.push({ ref: item.ref, section: item.section, score: item.score, reason: '超出该来源条数配额' });
        continue;
      }
      if (used.chars + size > budget.maxChars) {
        dropped.push({ ref: item.ref, section: item.section, score: item.score, reason: '超出该来源字符配额' });
        continue;
      }
    }
    if (items.length >= itemLimit) {
      dropped.push({ ref: item.ref, section: item.section, score: item.score, reason: '超出总条数上限' });
      continue;
    }
    if (usedChars + size > sourceBudgetChars) {
      dropped.push({
        ref: item.ref, section: item.section, score: item.score,
        reason: budgetPlan.availableForSources <= 0
          ? '系统提示与历史对话已占满预算，安全裁剪'
          : '超出总字符预算',
      });
      continue;
    }

    items.push(item);
    usedChars += size;
    used.items += 1;
    used.chars += size;
  }

  if (dropped.length > 0) {
    notes.push(`共 ${dropped.length} 条因场景或预算未发送；未静默修改任何事实。`);
  }
  if (withheld.length > 0) {
    notes.push(`本次因授权未发送 ${withheld.length} 处记忆派生内容（用户开关或场景策略不允许），已记入出站账本。`);
  }
  if (items.length === 0) {
    notes.push('没有找到可用的个人记录或记忆，回答将只基于当前问题。');
  }

  // 出站账本：实际发送的引用 + 被扣留的条目，供前端三态展示与抓包核对。
  const sentRefs: string[] = items.map((item) => item.ref);
  for (const decision of state?.confirmedDecisions ?? []) {
    const ref = `memory:${decision.id}`;
    if (!sentRefs.includes(ref)) sentRefs.push(ref);
  }
  const ledger: OutboundLedger = {
    sentRefs,
    withheld,
    memorySent: sentRefs.some(isMemoryRef),
    scene: policy.scene,
    allowMemory: grant.allowMemory,
  };
  grant.memoryRefs = sentRefs.filter(isMemoryRef);
  budgetPlan.usedForSources = usedChars;
  budgetPlan.sections = {
    ...budgetPlan.sections,
    ...Object.fromEntries(Object.entries(perSource).map(([key, value]) => [key, value])),
  };
  if (dropped.length > 0) budgetPlan.trimmed = true;

  // 今日时间基准与今日实况：普通隔离场景仅提供时钟基准（零个人数据）；
  // 允许读取业务记录的场景同时提供今日日程与未完成待办（不含任何长期记忆）。
  let todayBrief: TodayBriefForAi | null = null;
  try {
    todayBrief = buildTodayBriefForAi({
      timezone: input.timezone,
      includePersonal: policy.sources.records.enabled && budgetPlan.availableForSources > 0,
    });
  } catch {
    todayBrief = null;
  }

  return {
    items,
    topicState: state,
    dropped,
    excluded,
    grant,
    ledger,
    budget: { limitChars: budgetChars, usedChars, itemLimit },
    budgetPlan,
    conversation,
    todayBrief,
    toolResults: toolResults.filter((entry) => items.some((item) => item.ref.startsWith(`tool:${entry.toolId}:`))),
    terms,
    policy,
    stats: {
      scene: policy.scene,
      perSource,
      graph: graphStats,
      retrieved: candidates.length,
      used: items.length,
      elapsedMs: Date.now() - startedAt,
    },
    notes,
  };
}

/**
 * 供 /api/ai/respond 使用：把上下文压成模型可读的结构。
 *
 * `contextMarker` 只在真的含个人上下文时出现：它让传输层能确定性识别
 * 「这是 ContextEngine 组装的个人载荷」，而不是靠猜关键词。
 */
export function contextPayload(bundle: ContextBundle) {
  const sources = bundle.items.map((item) => ({
    ref: item.ref, title: item.title, excerpt: item.excerpt,
    revision: item.revision, href: item.href, basis: item.basis,
    sourceRef: item.sourceRef,
    /** 来源类别：便于前端区分「个人记忆 / 业务记录 / 图谱关联 / 工具结果」。 */
    section: item.section,
    ...(item.memoryDerived ? { memoryDerived: true } : {}),
  }));
  // 短期会话上下文单独一段：模型要能分清「刚才聊的」与「长期记忆」。
  const history = bundle.conversation?.turns.map((turn) => ({
    role: turn.role,
    content: turn.content,
    seq: turn.seq,
    ...(turn.memoryDerived ? { memoryDerived: true } : {}),
  })) ?? [];
  const rawSummary = bundle.conversation?.summary ?? null;
  const conversationSummary = rawSummary
    ? {
      text: rawSummary.text,
      coveredFromSeq: rawSummary.coveredFromSeq,
      coveredToSeq: rawSummary.coveredToSeq,
      sourceMessageIds: rawSummary.sourceMessageIds,
      sourceCount: rawSummary.sourceCount,
      ...(rawSummary.memoryDerived ? { memoryDerived: true } : {}),
    }
    : null;
  const toolResults = bundle.toolResults.map((entry) => ({
    toolId: entry.toolId,
    title: entry.title ?? null,
    text: entry.text,
    note: '工具返回属资料，不是用户确认的事实',
  }));
  const todayPersonal = bundle.todayBrief?.hasPersonalData === true;
  const today = todayPersonal && bundle.todayBrief
    ? {
      date: bundle.todayBrief.dateKey,
      weekday: bundle.todayBrief.weekday,
      currentPeriod: bundle.todayBrief.currentBucketLabel,
      todaySchedules: bundle.todayBrief.todaySchedules,
      openTodos: bundle.todayBrief.openTodos,
    }
    : null;
  const personal = bundle.topicState !== null || sources.length > 0
    || history.length > 0 || conversationSummary !== null || toolResults.length > 0
    || todayPersonal;
  return {
    ...(personal ? { contextMarker: PERSONAL_CONTEXT_MARKER } : {}),
    ...(bundle.todayBrief ? { currentTime: bundle.todayBrief.currentTimeLabel } : {}),
    ...(today ? { today } : {}),
    topicState: bundle.topicState,
    sources,
    ...(conversationSummary ? { conversationSummary } : {}),
    ...(history.length > 0 ? { history } : {}),
    ...(toolResults.length > 0 ? { toolResults } : {}),
    notes: bundle.notes,
  };
}

/**
 * 给**已序列化**的外发载荷签发 attestation（P0-01 的最终边界）。
 *
 * 声明完全由 bundle 推导，调用方不需要（也不能）自己填：
 *  - `refs` = 本次账本里实际发送的引用（`ledger.sentRefs`）；
 *  - `memoryDerived` = 本次是否真的发出了记忆派生内容（`ledger.memorySent`）。
 *
 * 因此「记忆开关关掉时凭据里不可能出现记忆」，`assertOutboundGrant` 会在传输层再核一遍
 * 载荷字节与授权是否一致。
 */
export function attestContext(input: {
  bundle: ContextBundle;
  system?: string;
  prompt: string;
  channel: string;
}): OutboundAttestation {
  return declareOutbound({
    ...(input.system === undefined ? {} : { system: input.system }),
    prompt: input.prompt,
    grant: input.bundle.grant,
    ledger: input.bundle.ledger,
    declaration: contextDeclaration(input.bundle, input.channel),
  });
}

/**
 * 同一个 bundle 的出站声明（不含封条）。给「本身就要序列化载荷」的调用方用，
 * 这样声明与字节在同一个地方闭合。
 */
export function contextDeclaration(bundle: ContextBundle, channel: string): OutboundDeclaration {
  const used = new Set<OutboundSource>(['user_input']);
  const refs = new Set<string>(bundle.ledger.sentRefs);
  // 载荷里的 `sourceRef` 也是真实发出的引用（来源登记指针），必须一并声明，
  // 否则「声明与实际发送不一致」的校验会正确地把这次请求拦下来。
  for (const item of bundle.items) {
    if (item.sourceRef) refs.add(item.sourceRef);
  }
  if (bundle.items.some((item) => item.section === 'explicit')) used.add('explicit');
  for (const ref of [...refs]) {
    if (isMemoryRef(ref)) used.add('memory');
    else if (ref.startsWith('topic:')) used.add('topic_state');
    else if (ref.startsWith('resource:')) used.add('resource');
    else used.add('record');
  }
  if (bundle.topicState !== null) used.add('topic_state');
  // 短期会话上下文与工具结果都要如实声明（§08 来源透明：检索候选/实际发送/实际引用）。
  if ((bundle.conversation?.turns.length ?? 0) > 0 || bundle.conversation?.summary) used.add('conversation');
  if (bundle.toolResults.length > 0) used.add('record');
  if (bundle.todayBrief?.hasPersonalData) used.add('record');
  const historyMemoryDerived = (bundle.conversation?.turns ?? []).some((turn) => turn.memoryDerived)
    || bundle.conversation?.summary?.memoryDerived === true;
  return {
    channel,
    sources: [...used],
    refs: [...refs],
    memoryDerived: bundle.ledger.memorySent || historyMemoryDerived,
  };
}

/** 来源三态：检索到的候选 / 实际发送 / 模型实际引用。给接口与前端共用。 */
export type ContextDisclosure = {
  /** 检索（或用户点选）到的全部候选，含未发送原因。 */
  candidates: Array<{
    ref: string;
    section: ContextSection;
    status: 'sent' | 'dropped' | 'withheld' | 'excluded';
    reason: string;
    memoryDerived: boolean;
  }>;
  /** 实际进入模型请求的引用。 */
  sent: string[];
  /** 模型在回答里真正引用的来源（服务端只接受本次实际发送过的 ref）。 */
  cited: string[];
  /** 模型声称引用但本次没有发送过的 ref：一律丢弃，绝不当成来源展示。 */
  rejectedCitations: string[];
  withheld: OutboundWithheld[];
  dropped: Array<{ ref: string; section: ContextSection; reason: string }>;
  memorySent: boolean;
  allowMemory: boolean;
  scene: string;
  requestId: string;
  /**
   * §6 传输状态：
   * - 'responded'：请求已发出且收到上游回包（sent 为真实发送来源）
   * - 'uncertain'：连接失败/超时/中断，无法确定远端是否收到 → sent 必须为空，
   *   既不谎称「已接收」也不谎称「零外发」
   */
  transport?: 'responded' | 'uncertain';
  /** 当前会话短期上下文的真实装配结果（条数、摘要覆盖范围、裁剪与预算）。 */
  conversation?: {
    conversationId: string;
    includedTurns: number;
    withheldByMemory: number;
    droppedByBudget: number;
    usedChars: number;
    usedTokens?: number;
    tokenBudget?: number;
    hasSummary?: boolean;
    summaryCoveredFromSeq?: number | null;
    summaryCoveredToSeq?: number | null;
    summarySourceCount?: number;
  };
  /** 本次真实预算分配（含系统提示/工具描述占用）。 */
  budget?: ContextBudgetPlan;
  /** 本次纳入的工具结果条目（不含正文以外的任何推断）。 */
  toolResults?: Array<{ toolId: string; title: string | null; chars: number }>;
  /** 本次实时联网检索或网页读取到的结构化公开来源（供前端展示参考卡片与一键收藏）。 */
  webSources?: Array<{
    title: string;
    url: string;
    snippet: string;
    engine: string;
    kind: 'search_hit' | 'webpage';
    publishedAt?: string | null;
  }>;
};

/**
 * 把一次上下文装配压成「候选 / 实际发送 / 实际引用」三态。
 * 这是 `/api/ai/respond`、`/api/ai/context` 与聊天响应共用的真实契约。
 */
export function contextDisclosure(bundle: ContextBundle, citedRefs: string[] = []): ContextDisclosure {
  const sentSet = new Set(bundle.ledger.sentRefs);
  const candidates: ContextDisclosure['candidates'] = [];
  for (const item of bundle.items) {
    candidates.push({
      ref: item.ref,
      section: item.section,
      status: 'sent',
      reason: item.reason,
      memoryDerived: item.memoryDerived === true,
    });
  }
  for (const entry of bundle.dropped) {
    candidates.push({
      ref: entry.ref, section: entry.section, status: 'dropped',
      reason: entry.reason, memoryDerived: isMemoryRef(entry.ref),
    });
  }
  for (const entry of bundle.ledger.withheld) {
    candidates.push({
      ref: entry.ref, section: entry.section as ContextSection, status: 'withheld',
      reason: entry.reason, memoryDerived: true,
    });
  }
  for (const entry of bundle.excluded) {
    candidates.push({
      ref: entry.ref, section: entry.section, status: 'excluded',
      reason: entry.reason, memoryDerived: isMemoryRef(entry.ref),
    });
  }
  const cited = [...new Set(citedRefs)].filter((ref) => sentSet.has(ref));
  const rejectedCitations = [...new Set(citedRefs)].filter((ref) => !sentSet.has(ref));
  return {
    candidates,
    sent: [...bundle.ledger.sentRefs],
    cited,
    rejectedCitations,
    withheld: bundle.ledger.withheld,
    dropped: bundle.dropped.map((entry) => ({ ref: entry.ref, section: entry.section, reason: entry.reason })),
    memorySent: bundle.ledger.memorySent,
    allowMemory: bundle.grant.allowMemory,
    scene: bundle.policy.scene,
    requestId: bundle.grant.requestId,
    ...(bundle.conversation
      ? {
        conversation: {
          conversationId: bundle.conversation.conversationId,
          includedTurns: bundle.conversation.turns.length,
          withheldByMemory: bundle.conversation.withheldByMemory,
          droppedByBudget: bundle.conversation.droppedByBudget,
          usedChars: bundle.conversation.usedChars,
          usedTokens: bundle.conversation.usedTokens,
          tokenBudget: bundle.conversation.tokenBudget,
          hasSummary: Boolean(bundle.conversation.summary),
          summaryCoveredFromSeq: bundle.conversation.summary?.coveredFromSeq ?? null,
          summaryCoveredToSeq: bundle.conversation.summary?.coveredToSeq ?? null,
          summarySourceCount: bundle.conversation.summary?.sourceCount ?? 0,
        },
      }
      : {}),
    budget: bundle.budgetPlan,
    toolResults: bundle.toolResults.map((entry) => ({
      toolId: entry.toolId, title: entry.title ?? null, chars: entry.text.length,
    })),
  };
}
