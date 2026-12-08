/**
 * MEMORY-001 · 统一上下文检索（§06 十一环，纯函数流水线）
 *
 * 设计边界（硬约束，任何改动都不得突破）：
 *  - **零 import**：不读数据库、不读文件、不读环境变量、不读时钟、不调模型、不联网。
 *    `now` 必须由调用方注入，否则本模块无法做确定性单测。
 *  - 因此本模块**不能** import `contextEngine.ts`（它会拉入 better-sqlite3）；
 *    中文检索词分词是 `contextEngine.extractTerms()`（`contextEngine.ts:187-202`）
 *    的**逐字镜像**，用于让 §12 的 A/B/C/D 四种检索共享同一个分词器。
 *    收敛该镜像属 MEMORY-002 范围（见 `output/memory-001/impl/retrieval-report.md`）。
 *  - `MemoryKind` 在此**本地定义**一份最小字面量联合，取值逐字对齐
 *    `drizzle/migrations/0022_memory_model.sql:20-23` 的 9 值 CHECK。
 *    **待 MEMORY-002 收敛为单一来源**（届时删掉本文件里的这份定义，改为 import）。
 *
 * 十一环落点（§06）：
 *   1 用户当前问题 → `RetrieveInput.query`
 *   2 判断场景     → `memorySceneOf()`（确定性查表，不调模型）
 *   3 检查授权     → `retrieveMemories()` 第一步（阻断项，先于任何检索）
 *   4 检索相关候选 → `extractMemoryTerms()` + `scoreRecord()`（词面/主题/场景/新鲜度）
 *   5 过滤失效过期 → `lifecycleBlock()`（status/enabled/validUntil）
 *   6 处理冲突     → `resolveConflicts()`（superseded_by_recency / coexistence）
 *   7 相关性排序   → `rankOf()` + `scoreRecord()`
 *   8 Token 预算   → `applyBudget()`（maxItems + maxChars 双约束，逐条记账）
 *   9 实际发送上下文 → `RetrieveResult.sent`
 *  10 模型回答     → 不在本模块（`companion.ts`）
 *  11 记录来源披露 → `CitationState` / `citationStateOf()`（含 §09 第 3 态「未知」）
 */

export type MemoryKind =
  | 'preference'
  | 'interest'
  | 'goal'
  | 'decision'
  | 'progress'
  | 'experience'
  | 'conclusion'
  | 'knowledge'
  | 'contextual_fact';

/** §07 四类场景。 */
export type MemoryScene = 'learning' | 'practice' | 'reflection' | 'free';

/* ==========================================================================
 * 环 2：场景判定
 * ========================================================================== */

/**
 * `partnerMode`/`mode`（`conversations.partner_mode` 取值 `auto|tutor|practice|thinking|free`）
 * → §07 四类场景；同时给出与 `contextPolicy.ts` 现有 8 个 scene 的对齐结果。
 *
 * 映射依据（recon §2.5）：
 *  - tutor（学习）  → recall / knowledge_explore / topic_continue
 *  - practice（实践）→ topic_continue（`behaviorPolicy.ts` 把 intent practice 归到此 scene）
 *  - thinking（反思）→ review
 *  - free（自由对话）→ general（无主题）/ discussion（带主题）
 */
const PARTNER_MODE_SCENE: Record<string, MemoryScene> = {
  tutor: 'learning',
  practice: 'practice',
  thinking: 'reflection',
  free: 'free',
};

/** 兼容遗留 `mode` 字符串（`intentRouter.toLegacyMode`：capture|plan|recall|review|explore|ask|chat…）。 */
const LEGACY_MODE_SCENE: Record<string, MemoryScene> = {
  recall: 'learning',
  knowledge: 'learning',
  explore: 'learning',
  research: 'learning',
  study: 'learning',
  learning: 'learning',
  tutor: 'learning',
  practice: 'practice',
  practise: 'practice',
  plan: 'practice',
  review: 'reflection',
  reflect: 'reflection',
  reflection: 'reflection',
  thinking: 'reflection',
  chat: 'free',
  capture: 'free',
  discuss: 'free',
  free: 'free',
  ask: 'free',
};

const SCENE_LABEL: Record<MemoryScene, string> = {
  learning: '学习场景',
  practice: '实践场景',
  reflection: '反思场景',
  free: '自由对话场景',
};

function policySceneOf(scene: MemoryScene, topicId: string | null): string {
  if (scene === 'learning') return topicId ? 'topic_continue' : 'recall';
  if (scene === 'practice') return 'topic_continue';
  if (scene === 'reflection') return 'review';
  return topicId ? 'discussion' : 'general';
}

export function memorySceneOf(input: {
  partnerMode?: string | null;
  mode?: string | null;
  topicId?: string | null;
}): { scene: MemoryScene; policyScene: string; reason: string } {
  const topicId = input.topicId ?? null;
  const partnerMode = (input.partnerMode ?? '').trim().toLowerCase();
  const mode = (input.mode ?? '').trim().toLowerCase();

  let scene: MemoryScene | null = null;
  let source = '';

  if (partnerMode && partnerMode !== 'auto' && PARTNER_MODE_SCENE[partnerMode]) {
    scene = PARTNER_MODE_SCENE[partnerMode];
    source = `partnerMode=${partnerMode}`;
  } else if (mode && LEGACY_MODE_SCENE[mode]) {
    scene = LEGACY_MODE_SCENE[mode];
    source = `mode=${mode}`;
  }

  // 没有可用信号时按「是否带主题」保守推断：带主题＝继续某个学习主题；不带＝自由对话。
  if (!scene) {
    scene = topicId ? 'learning' : 'free';
    source = topicId ? '未给出 mode/partnerMode，按 topicId 推定' : '未给出 mode/partnerMode，无主题';
  }

  const policyScene = policySceneOf(scene, topicId);
  const reason = `§07 ${SCENE_LABEL[scene]}（来源：${source}）↔ contextPolicy scene=${policyScene}${
    topicId ? `（topicId=${topicId}）` : ''
  }`;
  return { scene, policyScene, reason };
}

/* ==========================================================================
 * 数据结构
 * ========================================================================== */

export type MemoryRecord = {
  id: string;
  kind: MemoryKind;
  content: string;
  title?: string | null;
  topicId: string | null;
  scope: 'global' | 'topic';
  status: 'candidate' | 'active' | 'superseded' | 'disabled' | 'expired';
  enabled: boolean;
  validUntil: number | null;
  updatedAt: number;
  occurredAt?: number | null;
  verificationStatus?: 'unverified' | 'user_confirmed';
};

export type Authorization = {
  longTermMemoryEnabled: boolean;
  useMemory: boolean;
  /** null = 不限制；非 null 时只有列出的主题可用（主题域记忆）。 */
  allowedTopicIds: ReadonlyArray<string> | null;
};

export type RetrieveInput = {
  query: string;
  topicId: string | null;
  scene: MemoryScene;
  now: number;
  records: ReadonlyArray<MemoryRecord>;
  auth: Authorization;
  budget: { maxItems: number; maxChars: number };
};

export type Candidate = { id: string; score: number; reasons: string[] };

export type RetrieveResult = {
  /** 第 1 态：检索候选（已过授权/失效/冲突，尚未过预算）。 */
  candidates: Candidate[];
  /** 被授权/失效/冲突/场景规则挡下的条目（只含 id 与原因，绝不含内容）。 */
  withheld: { id: string; reason: string }[];
  /** 第 2 态：实际进入发送上下文。 */
  sent: Candidate[];
  budget: { maxItems: number; maxChars: number; usedChars: number; droppedForBudget: string[] };
  /** 非空表示整轮被授权阻断（此时 candidates/sent 必须为空）。 */
  blocked: { code: string; reason: string } | null;
};

/* ==========================================================================
 * 环 4 的检索词：contextEngine.extractTerms 的逐字镜像（见文件头说明）
 * ========================================================================== */

const STOP_WORDS =
  /(什么|为什么|怎么|怎样|如何|是否|可以|能不能|我的|我是|我用|我们|这个|那个|一下|请问|记得|之前|以前|的吗|了吗|吗|呢|吧|的|了|是|我|你|他|她|它|和|与|或|在|有|没有|不|很|都|就|也|还|又|再|被|把|让|给|对|从|到|为|以|于|将|等|用|使用|需要|应该)/g;

export function extractMemoryTerms(query: string): string[] {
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

/* ==========================================================================
 * 环 3：授权（阻断项）
 * ========================================================================== */

function authorizationBlock(auth: Authorization): { code: string; reason: string } | null {
  if (!auth.longTermMemoryEnabled) {
    return {
      code: 'global_long_term_memory_disabled',
      reason: '账号级长期记忆已关闭：本轮不检索任何记忆，也不发送任何记忆内容。',
    };
  }
  if (!auth.useMemory) {
    return {
      code: 'request_use_memory_false',
      reason: '本次请求声明不使用记忆（useMemory=false）：本轮不检索任何记忆，也不发送任何记忆内容。',
    };
  }
  return null;
}

/* ==========================================================================
 * 主题范围判定（R-01 的唯一判据）
 * ========================================================================== */

/**
 * R-01：`memories.topic_id` 是 `ON DELETE SET NULL`（`0022_memory_model.sql:31`），
 * 删主题会把 `scope='topic'` 的记忆 `topic_id` 置 NULL。这类**孤儿主题记忆**
 * 绝不能被当成全局记忆注入，否则「删了主题就干净了」的承诺不成立，隐私范围反而扩大。
 *
 * 该函数是 JS 侧唯一判据；SQL 侧使用同文件导出的 `MEMORY_SCOPE_SQL`，
 * 两者语义必须一致（由 `tests/memory001/memoryRetrieval.test.ts` 的 R-01 用例锁定）。
 */
export function memoryScopeAllows(
  record: { scope: 'global' | 'topic'; topicId: string | null },
  topicId: string | null,
): boolean {
  if (record.scope === 'global') return true;
  // scope='topic' 却没有 topicId：孤儿（R-01），任何上下文都不得注入。
  if (record.topicId === null || record.topicId === undefined) return false;
  if (topicId === null) return false;
  return record.topicId === topicId;
}

/**
 * 与 `memoryScopeAllows` 等价的 SQL 谓词，供 `contextEngine.searchMemories` 使用
 * （占位 1 个参数：当前 topicId）。写成常量而不是散落字符串，是为了让
 * 「改一处 = 改全部」；改这里必须同时改 `memoryScopeAllows` 与它的测试。
 */
export const MEMORY_SCOPE_SQL = "(scope = 'global' OR (scope = 'topic' AND topic_id = ?))";

/* ==========================================================================
 * 环 5：失效 / 生命周期
 * ========================================================================== */

function lifecycleBlock(
  record: MemoryRecord,
  topicId: string | null,
  now: number,
  auth: Authorization,
): string | null {
  // 5-1 主题隔离（含 R-01 孤儿）
  if (record.scope === 'topic') {
    if (record.topicId === null || record.topicId === undefined) return 'topic_scope_orphaned';
    if (record.topicId !== topicId) return 'topic_scope_mismatch';
    if (auth.allowedTopicIds !== null && !auth.allowedTopicIds.includes(record.topicId)) {
      return 'topic_not_authorized';
    }
  }

  // 5-2 用户停用
  if (!record.enabled) return 'disabled';
  if (record.status === 'disabled') return 'disabled';

  // 5-3 状态机：只有 active 可进上下文；candidate 仅当用户已确认时例外
  if (record.status !== 'active') {
    if (record.status === 'candidate') {
      if (record.verificationStatus !== 'user_confirmed') return 'candidate_unconfirmed';
    } else if (record.status === 'superseded') {
      return 'superseded';
    } else if (record.status === 'expired') {
      return 'expired';
    } else {
      return record.status;
    }
  }

  // 5-4 时效
  if (record.validUntil !== null && record.validUntil !== undefined && record.validUntil <= now) {
    return 'expired';
  }

  return null;
}

/* ==========================================================================
 * 环 7：打分（关键词 → 主题 → 场景权重 → 新鲜度）
 * ========================================================================== */

/** §07 场景 → kind 权重。数值只影响同一次检索内部的相对次序。 */
const SCENE_KIND_WEIGHT: Record<MemoryScene, Record<MemoryKind, number>> = {
  // 学习：优先学习进度、知识理解、困难与学习偏好
  learning: {
    progress: 30, knowledge: 26, preference: 16, goal: 15, interest: 12,
    experience: 10, conclusion: 10, decision: 8, contextual_fact: 6,
  },
  // 实践：优先项目、失败经验、历史方案与技术环境
  practice: {
    experience: 30, conclusion: 26, decision: 16, progress: 15, knowledge: 12,
    preference: 8, goal: 8, interest: 5, contextual_fact: 5,
  },
  // 反思：优先真实经历、历史认知与用户反思
  reflection: {
    experience: 30, decision: 26, conclusion: 20, preference: 12, progress: 12,
    goal: 10, knowledge: 8, interest: 8, contextual_fact: 5,
  },
  // 自由对话：只保留最高相关的一条（权重全 0，由 rank 阶段裁剪）
  free: {
    preference: 0, interest: 0, goal: 0, decision: 0, progress: 0,
    experience: 0, conclusion: 0, knowledge: 0, contextual_fact: 0,
  },
};

const KEYWORD_HIT_SCORE = 12;
const TOPIC_MATCH_SCORE = 25;
const FRESH_WEEK_SCORE = 8;
const FRESH_MONTH_SCORE = 4;
const USER_CONFIRMED_SCORE = 5;
const WEEK_MS = 7 * 86_400_000;
const MONTH_MS = 30 * 86_400_000;

/** 证据强度门槛：镜像 `contextEngine.hasEnoughEvidence`（`contextEngine.ts:243-252`）的纯文本版本。 */
function hasEnoughEvidence(matched: string[], termCount: number, raw: string): boolean {
  if (termCount === 0) return true;
  if (raw.trim().length <= 4) return matched.length >= 1;
  if (matched.length >= 2) return true;
  return matched.some((term) => term.length >= 3);
}

function haystackOf(record: MemoryRecord): string {
  return `${record.title ?? ''} ${record.content}`.toLowerCase();
}

function scoreRecord(args: {
  record: MemoryRecord;
  terms: string[];
  query: string;
  topicId: string | null;
  scene: MemoryScene;
  now: number;
}): { score: number; reasons: string[]; matched: string[] } {
  const { record, terms, query, scene, now } = args;
  const haystack = haystackOf(record);
  const matched = terms.filter((term) => haystack.includes(term));
  const reasons: string[] = [];
  let score = 0;

  if (matched.length > 0) {
    score += matched.length * KEYWORD_HIT_SCORE;
    reasons.push(`关键词命中 ${matched.length} 项（${matched.slice(0, 4).join('、')}）`);
  }

  if (record.scope === 'topic') {
    score += TOPIC_MATCH_SCORE;
    reasons.push(`主题范围匹配（topicId=${record.topicId ?? 'null'}）`);
  } else {
    reasons.push('全局记忆（跨主题生效）');
  }

  const weight = SCENE_KIND_WEIGHT[scene][record.kind];
  if (weight > 0) {
    score += weight;
    reasons.push(`场景 ${scene} 对 ${record.kind} 加权 +${weight}`);
  }

  const basis = record.occurredAt ?? record.updatedAt;
  const age = now - basis;
  if (age <= WEEK_MS) {
    score += FRESH_WEEK_SCORE;
    reasons.push('最近 7 天内更新');
  } else if (age <= MONTH_MS) {
    score += FRESH_MONTH_SCORE;
    reasons.push('30 天内更新');
  }

  if (record.verificationStatus === 'user_confirmed') {
    score += USER_CONFIRMED_SCORE;
    reasons.push('用户已确认');
  }

  // 词面完全没命中时，只有显式点名（query 为空＝调用方要求"按场景取最相关"）才算候选。
  if (matched.length === 0 && query.trim().length > 0) {
    reasons.push('无关键词命中');
  }

  return { score, reasons, matched };
}

/* ==========================================================================
 * 环 6：冲突处理
 * ========================================================================== */

/** 同 kind 两条内容重叠度阈值：≥ 该值视为"同一件事的两种说法"，保留更新的那条。 */
export const MEMORY_CONFLICT_OVERLAP_THRESHOLD = 0.7;

function normalizeContent(text: string): string {
  return text.replace(/[^\p{Script=Han}A-Za-z0-9]+/gu, '').toLowerCase();
}

function bigramsOf(text: string): Set<string> {
  const normalized = normalizeContent(text);
  const out = new Set<string>();
  if (normalized.length === 0) return out;
  if (normalized.length === 1) {
    out.add(normalized);
    return out;
  }
  for (let i = 0; i + 2 <= normalized.length; i += 1) out.add(normalized.slice(i, i + 2));
  return out;
}

/** 包含系数：|A∩B| / min(|A|,|B|)。对"短句 vs 长句"比 Jaccard 更稳。 */
export function contentOverlap(a: string, b: string): number {
  const setA = bigramsOf(a);
  const setB = bigramsOf(b);
  if (setA.size === 0 || setB.size === 0) return 0;
  let shared = 0;
  for (const gram of setA) if (setB.has(gram)) shared += 1;
  return shared / Math.min(setA.size, setB.size);
}

/* ==========================================================================
 * 环 4–9 主流程
 * ========================================================================== */

type Ranked = Candidate & { record: MemoryRecord; updatedAt: number };

function rankOf(a: Ranked, b: Ranked): number {
  if (b.score !== a.score) return b.score - a.score;
  if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const costOf = (record: MemoryRecord) => (record.title?.length ?? 0) + record.content.length;

export function retrieveMemories(input: RetrieveInput): RetrieveResult {
  const { query, topicId, scene, now, records, auth, budget } = input;
  const emptyBudget = {
    maxItems: budget.maxItems,
    maxChars: budget.maxChars,
    usedChars: 0,
    droppedForBudget: [] as string[],
  };

  // ---- 环 3：授权先行。阻断项，绝不靠"分数低"掩盖，也绝不返回任何候选内容 ----
  const block = authorizationBlock(auth);
  if (block) {
    return {
      candidates: [],
      withheld: records.map((record) => ({ id: record.id, reason: block.code })),
      sent: [],
      budget: emptyBudget,
      blocked: block,
    };
  }

  const terms = extractMemoryTerms(query);
  const rawQuery = query.trim();
  const withheld: { id: string; reason: string }[] = [];
  const pool: Ranked[] = [];

  for (const record of records) {
    // ---- 环 5：失效/主题隔离（先判，先记入 withheld） ----
    const denied = lifecycleBlock(record, topicId, now, auth);
    if (denied) {
      withheld.push({ id: record.id, reason: denied });
      continue;
    }
    // ---- 环 4：相关性 + 证据门槛 ----
    const scored = scoreRecord({ record, terms, query, topicId, scene, now });
    if (!hasEnoughEvidence(scored.matched, terms.length, rawQuery)) continue;
    pool.push({
      id: record.id,
      score: scored.score,
      reasons: scored.reasons,
      record,
      updatedAt: record.updatedAt,
    });
  }

  // ---- 环 6：冲突（同 kind 高重叠 → 保留较新；低重叠 → 并存） ----
  const byKind = new Map<MemoryKind, Ranked[]>();
  for (const item of pool) {
    const list = byKind.get(item.record.kind) ?? [];
    list.push(item);
    byKind.set(item.record.kind, list);
  }

  const kept: Ranked[] = [];
  const superseded = new Set<string>();
  for (const [kind, list] of byKind) {
    const ordered = [...list].sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1));
    const keptOfKind: Ranked[] = [];
    for (const item of ordered) {
      const winner = keptOfKind.find(
        (other) => contentOverlap(other.record.content, item.record.content) >= MEMORY_CONFLICT_OVERLAP_THRESHOLD,
      );
      if (winner) {
        const overlap = contentOverlap(winner.record.content, item.record.content);
        superseded.add(item.id);
        winner.reasons.push(
          `同 kind(${kind}) 近似重复：重叠 ${overlap.toFixed(2)} ≥ ${MEMORY_CONFLICT_OVERLAP_THRESHOLD}，保留较新一条（${winner.id}）并扣留 ${item.id}`,
        );
        continue;
      }
      const coexist = keptOfKind.find(
        (other) => contentOverlap(other.record.content, item.record.content) < MEMORY_CONFLICT_OVERLAP_THRESHOLD,
      );
      if (coexist) {
        const overlap = contentOverlap(coexist.record.content, item.record.content);
        item.reasons.push(
          `coexistence：与同 kind(${kind}) 的 ${coexist.id} 重叠 ${overlap.toFixed(2)} < ${MEMORY_CONFLICT_OVERLAP_THRESHOLD}，视为并存事实，不互相压制`,
        );
      }
      keptOfKind.push(item);
      kept.push(item);
    }
  }
  // 扣留原因码逐字固定为 `superseded_by_recency`；"被谁取代、重叠多少"写在胜出者的 reasons 里。
  for (const id of superseded) withheld.push({ id, reason: 'superseded_by_recency' });

  // ---- 环 7：排序 ----
  const ranked = [...kept].sort(rankOf);

  // 自由对话：只保留最高相关的一条（§07「仅使用必要上下文」）
  let candidates = ranked;
  if (scene === 'free' && ranked.length > 1) {
    const [top, ...rest] = ranked;
    candidates = [top];
    for (const item of rest) withheld.push({ id: item.id, reason: 'scene_free_keeps_top_one' });
  }

  // ---- 环 8：预算（maxItems + maxChars 双约束，逐条记账，不静默截断） ----
  const sent: Candidate[] = [];
  const droppedForBudget: string[] = [];
  let usedChars = 0;
  for (const item of candidates) {
    const cost = costOf(item.record);
    if (sent.length >= budget.maxItems) {
      droppedForBudget.push(item.id);
      continue;
    }
    if (usedChars + cost > budget.maxChars) {
      droppedForBudget.push(item.id);
      continue;
    }
    usedChars += cost;
    sent.push({ id: item.id, score: item.score, reasons: item.reasons });
  }

  return {
    candidates: candidates.map(({ id, score, reasons }) => ({ id, score, reasons })),
    withheld,
    sent,
    budget: {
      maxItems: budget.maxItems,
      maxChars: budget.maxChars,
      usedChars,
      droppedForBudget,
    },
    blocked: null,
  };
}

/* ==========================================================================
 * 环 11 / §09：三态披露（含「未知」）
 * ========================================================================== */

export type CitationState = 'none' | 'unknown' | 'cited' | 'partially_cited';

/**
 * 三态归一的唯一判据：
 *  - `citedRefs === null`（模型没有报告引用）→ `unknown`，**不得**降级成 `none`（R-03）。
 *  - `citedRefs === []`（模型明确报告"没引用"）→ `none`。
 *  - 只承认本轮真正发送过的 ref；未发送的声称一律丢弃（由调用方另行记为 rejected）。
 */
export function citationStateOf(input: {
  sentRefs: ReadonlyArray<string>;
  citedRefs: ReadonlyArray<string> | null;
}): { state: CitationState; cited: string[]; uncited: string[] } {
  const sentSet = new Set(input.sentRefs);
  if (input.citedRefs === null) {
    return { state: 'unknown', cited: [], uncited: [] };
  }
  const cited = [...new Set(input.citedRefs)].filter((ref) => sentSet.has(ref));
  const uncited = input.sentRefs.filter((ref) => !cited.includes(ref));
  if (input.sentRefs.length === 0) return { state: 'none', cited: [], uncited: [] };
  if (cited.length === 0) return { state: 'none', cited, uncited };
  if (uncited.length === 0) return { state: 'cited', cited, uncited };
  return { state: 'partially_cited', cited, uncited };
}
