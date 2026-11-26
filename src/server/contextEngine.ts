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
import { getNode, memoryReference, type Reference } from './knowledgeService';
import { getPlan } from './planService';
import { resolvePolicy, type ContextPolicy, type Scene, type SourceKey } from './contextPolicy';

const DEFAULT_BUDGET_CHARS = 12_000;
const MAX_ITEMS = 8;
const EXCERPT_CHARS = 600;

export type ContextSection = 'topic_state' | 'memory' | 'record' | 'graph' | 'resource' | 'explicit';

export type ContextItem = {
  ref: string;
  title: string;
  excerpt: string;
  revision: number;
  href: string | null;
  basis: string;
  sourceRef?: string;
  section: ContextSection;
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
};

export type ContextBundle = {
  items: ContextItem[];
  topicState: TopicState | null;
  dropped: Array<{ ref: string; section: ContextSection; score: number; reason: string }>;
  /** 检索到但因不可引用被排除的条目（停用/过期/已删除）。 */
  excluded: Array<{ ref: string; section: ContextSection; reason: string }>;
  budget: { limitChars: number; usedChars: number; itemLimit: number };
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

type PoolRow = { ref: string; updatedAt: number };

/** 关键词命中的历史记录（任一词命中即入选，排序在打分阶段完成）。 */
function searchRecords(params: string[], topicId: string | null): PoolRow[] {
  const rows: PoolRow[] = [];

  const capWhere = params.map(() => 'raw_text LIKE ?').join(' OR ');
  rows.push(...sqlite.prepare(`SELECT (CASE WHEN kind = 'experience' THEN 'experience:' ELSE 'capture:' END) || id AS ref,
      updated_at AS updatedAt FROM captures
    WHERE archived_at IS NULL AND (${capWhere})
      AND (? IS NULL OR id IN (SELECT capture_id FROM topic_members WHERE topic_id = ?))
    ORDER BY updated_at DESC LIMIT 20`).all(...params, topicId, topicId) as PoolRow[]);

  const attemptWhere = params
    .map(() => `(step LIKE ? OR COALESCE(result_text,'') LIKE ? OR COALESCE(problems,'') LIKE ?
                 OR COALESCE(action_description,'') LIKE ?)`)
    .join(' OR ');
  rows.push(...sqlite.prepare(`SELECT 'attempt:' || id AS ref, updated_at AS updatedAt FROM attempts
    WHERE (${attemptWhere})
      AND (? IS NULL OR EXISTS (SELECT 1 FROM workspace_node_topics t
        WHERE t.topic_id = ? AND t.ref = 'attempt:' || attempts.id))
    ORDER BY created_at DESC LIMIT 20`)
    .all(...params.flatMap((p) => [p, p, p, p]), topicId, topicId) as PoolRow[]);

  const planWhere = params.map(() => 'v.content_json LIKE ?').join(' OR ');
  rows.push(...sqlite.prepare(`SELECT 'plan:' || p.id AS ref, p.updated_at AS updatedAt
    FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.revision = p.revision
    WHERE (${planWhere}) AND (? IS NULL OR p.topic_id = ?)
    ORDER BY p.updated_at DESC LIMIT 10`).all(...params, topicId, topicId) as PoolRow[]);

  return rows;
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
      AND (scope = 'global' OR topic_id IS NULL OR topic_id = ?)
    ORDER BY updated_at DESC LIMIT 20`)
    .all(Date.now(), ...params.flatMap((p) => [p, p]), topicId) as Array<{
      ref: string; updatedAt: number; verification: string;
    }>;
}

// ---- 主题状态 ---------------------------------------------------------------

function topicState(topicId: string): TopicState | null {
  const topic = sqlite.prepare(`SELECT id, title, exploring_question AS exploringQuestion,
      description, archived_at AS archivedAt FROM topics WHERE id = ?`)
    .get(topicId) as
    { id: string; title: string; exploringQuestion: string | null; description: string | null; archivedAt: number | null } | undefined;
  if (!topic) return null;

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

  const confirmedDecisions = sqlite.prepare(`SELECT id, content FROM memories
    WHERE status = 'active' AND enabled = 1 AND kind = 'decision'
      AND (valid_until IS NULL OR valid_until > ?)
      AND (topic_id = ? OR topic_id IS NULL)
    ORDER BY updated_at DESC LIMIT 5`).all(Date.now(), topicId) as Array<{ id: string; content: string }>;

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

/** 检索已解析完成的外部资料分段。 */
function searchResourceChunks(params: string[]): Array<{ ref: string; updatedAt: number }> {
  const where = params.map(() => 'c.text LIKE ?').join(' OR ');
  return sqlite.prepare(`SELECT DISTINCT 'resource:' || r.id AS ref, r.updated_at AS updatedAt
    FROM resource_chunks c JOIN resources r ON r.id = c.resource_id
    WHERE r.extraction_status = 'completed' AND (${where})
    ORDER BY r.updated_at DESC LIMIT 10`).all(...params) as Array<{
      ref: string; updatedAt: number;
    }>;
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

export function buildContext(input: ContextRequest): ContextBundle {
  const startedAt = Date.now();
  const query = input.query.trim();
  const useMemory = input.useMemory !== false;
  const policy = resolvePolicy({
    mode: input.mode, topicId: input.topicId ?? null, planId: input.planId ?? null, scene: input.scene,
  });
  const budgetChars = Math.min(
    18_000,
    Math.max(1_000, input.budgetChars ?? Math.min(DEFAULT_BUDGET_CHARS, policy.total.maxChars)),
  );
  const itemLimit = Math.min(MAX_ITEMS, Math.max(1, input.maxItems ?? policy.total.maxItems));
  const topicId = input.topicId ?? null;
  const notes: string[] = [];
  const terms = extractTerms(query);

  const candidates: ContextItem[] = [];
  const seen = new Set<string>();
  const excluded: ContextBundle['excluded'] = [];

  const push = (ref: string, section: ContextSection, updatedAt: number, verification?: string) => {
    if (seen.has(ref)) return;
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
      section, score, reason,
    });
  };

  for (const ref of input.explicitRefs ?? []) push(ref, 'explicit', Date.now());

  // 主题状态：受策略控制（普通问题不读）。
  const state = topicId && policy.sources.topic_state.enabled ? topicState(topicId) : null;
  if (state) {
    push(`topic:${state.topicId}`, 'topic_state', Date.now());
    if (state.latestPlan) push(`plan:${state.latestPlan.id}`, 'topic_state', Date.now());
    for (const attempt of state.recentAttempts.slice(0, 3)) {
      push(`attempt:${attempt.id}`, 'topic_state', attempt.observedAt ?? Date.now());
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
      for (const row of searchRecords(params, topicId)) {
        // 记录类必须通过证据强度门槛，避免二元组误召回。
        if (hasEnoughEvidence(row.ref, terms, query)) push(row.ref, 'record', row.updatedAt);
      }
    }

    if (useMemory && policy.sources.memory.enabled) {
      for (const row of searchMemories(params, topicId)) {
        if (hasEnoughEvidence(row.ref, terms, query)) {
          push(row.ref, 'memory', row.updatedAt, row.verification);
        }
      }
    } else if (!useMemory) {
      notes.push('本次请求已关闭长期记忆，未注入任何记忆。');
    } else {
      notes.push(`场景 ${policy.scene} 不读取长期记忆。`);
    }

    // 外部资料（§9）：与个人记录分开计配额、分开标注，不能被当成用户经历。
    if (resourceBudget.enabled) {
      for (const row of searchResourceChunks(params)) {
        if (hasEnoughEvidence(row.ref, terms, query)) push(row.ref, 'resource', row.updatedAt);
      }
    }

    // 知识网络扩展：以已入选的实体为种子，受限跳数与节点数。
    if (policy.sources.graph.enabled) {
      const seeds = candidates
        .filter((item) => item.section !== 'memory')
        .map((item) => item.ref);      const expansion = expandGraph(seeds, policy.graphDepth, policy.sources.graph.maxItems * 2);
      graphStats = {
        candidates: expansion.refs.length,
        edges: expansion.edges,
        truncated: expansion.truncated,
      };
      for (const ref of expansion.refs) push(ref, 'graph', Date.now());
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
    if (usedChars + size > budgetChars) {
      dropped.push({ ref: item.ref, section: item.section, score: item.score, reason: '超出总字符预算' });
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
  if (items.length === 0) {
    notes.push('没有找到可用的个人记录或记忆，回答将只基于当前问题。');
  }

  return {
    items,
    topicState: state,
    dropped,
    excluded,
    budget: { limitChars: budgetChars, usedChars, itemLimit },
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

/** 供 /api/ai/respond 使用：把上下文压成模型可读的结构。 */
export function contextPayload(bundle: ContextBundle) {
  return {
    topicState: bundle.topicState,
    sources: bundle.items.map((item) => ({
      ref: item.ref, title: item.title, excerpt: item.excerpt,
      revision: item.revision, href: item.href, basis: item.basis,
      sourceRef: item.sourceRef,
      /** 来源类别：便于前端区分「个人记忆 / 业务记录 / 图谱关联」。 */
      section: item.section,
    })),
    notes: bundle.notes,
  };
}
