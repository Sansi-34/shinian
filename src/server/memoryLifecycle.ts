/**
 * MEMORY-001 · 记忆生命周期与分类（**纯函数模块**，零 import）。
 *
 * 设计边界（很重要，别人按此对接）：
 *  - 本文件不 import 任何 DB / 网络 / 配置 / zod 模块，因此可以被单测直接加载，
 *    也不需要 `--experimental-test-module-mocks` 去挡 `../db/db`。
 *  - 本文件不做任何迁移：`memories` / `memory_sources` 的表结构与 CHECK 约束
 *    一律不动（`drizzle/migrations/0022_memory_model.sql:18-48`、`0027_conversations.sql:101-118`）。
 *  - 这里只回答四个问题：**这条记忆属于哪一类**、**这个状态能不能做这个动作**、
 *    **两条记忆是不是同一条**、**两条记忆之间是什么关系**。
 *
 * 对应规范：MEMORY-001 §03（记忆类型 A–G + 必备字段）、§05（更新与冲突）。
 */

/* ==========================================================================
 * 1. §03 A–G 七类 ↔ 现有 9 个 kind 的映射
 * ========================================================================== */

/** 现有 `memories.kind` 的 9 个合法值（`0022:20-23` 的 CHECK，与 `knowledgeService.ts:17-20` 一致）。 */
export type MemoryKind =
  | 'preference' | 'interest' | 'goal' | 'decision' | 'progress'
  | 'experience' | 'conclusion' | 'knowledge' | 'contextual_fact';

/**
 * MEMORY-001 §03 的记忆类型（A–G）。
 * 注意：这**不是**数据库枚举，只是分析/加权用的归类维度；本模块只做映射，不改表。
 */
export type MemoryDomain =
  | 'fact'              // A. 个人事实
  | 'preference'        // B. 长期偏好
  | 'learning_state'    // C. 学习状态
  | 'knowledge'         // D. 知识理解
  | 'practice'          // E. 实践经历
  | 'inspiration_goal'  // F. 灵感与目标
  | 'growth_change';    // G. 成长与认知变化（**无 kind 落点**，见下）

export const MEMORY_KINDS: readonly MemoryKind[] = Object.freeze([
  'preference', 'interest', 'goal', 'decision', 'progress',
  'experience', 'conclusion', 'knowledge', 'contextual_fact',
]);

export const MEMORY_DOMAINS: readonly MemoryDomain[] = Object.freeze([
  'fact', 'preference', 'learning_state', 'knowledge',
  'practice', 'inspiration_goal', 'growth_change',
]);

/**
 * §03 A–G ↔ 9 个 kind 的落点表。逐条给出理由，**不要随手改**：
 *
 * - A. 个人事实 → `contextual_fact`（有时效的事实）+ `decision`。
 *   `contextual_fact` 是 A 的时效子集；「稳定个人事实」按 MEMORY-001 的约定用
 *   「`contextual_fact` 且不填 `valid_until`」表达，不新增 kind（扩 kind = 整表重建，
 *   本轮明确不做）。`decision`（已做的决定）在 §03 里没有独立类别，它一旦做出就是既定事实，
 *   同时承载偏好表达，所以归 A（见 `output/memory-001/recon/MEM-RECON.md:150`）。
 * - B. 长期偏好 → `preference`（个人偏好）+ `interest`（长期兴趣）。
 * - C. 学习状态 → `progress`。
 * - D. 知识理解 → `knowledge`（有来源的知识结论）+ `conclusion`（个人结论）。
 * - E. 实践经历 → `experience`（沉淀下来的经验；主体事实仍在 attempts/experience_notes）。
 * - F. 灵感与目标 → `goal`（阶段目标）。「灵感」本身不是 memories，而是 `captures(kind='thought')`，
 *   所以 F 只有 `goal` 一个落点。
 * - **G. 成长与认知变化 → 没有 kind 落点，这是刻意的。**
 *   理由（`MEM-RECON.md:148,155`）：G 不是"某条记忆的类型"，而是"两条记忆之间的关系"
 *   —— 「从 X 变成 Y」。给单条记忆打一个 `growth_change` 标签无法表达方向、时间与原因。
 *   G 由「`supersedes_id` 链（`0022:43`）+ `knowledge_relations` 的 `supports/contradicts` 语义」表达，
 *   所以 `kindsOfDomain('growth_change')` 必须是空数组；本模块用
 *   `detectConflict()` 的 `preference_change` / `correction` + `supersedes:true` 把"变化"显式化。
 */
export const MEMORY_DOMAIN_OF_KIND: Record<MemoryKind, MemoryDomain> = {
  preference: 'preference',
  interest: 'preference',
  goal: 'inspiration_goal',
  decision: 'fact',
  progress: 'learning_state',
  experience: 'practice',
  conclusion: 'knowledge',
  knowledge: 'knowledge',
  contextual_fact: 'fact',
};

/** 反向表：域 → 该域下的 kind 列表（由 `MEMORY_DOMAIN_OF_KIND` 派生，保证双向一致）。 */
const KIND_OF_DOMAIN: Record<MemoryDomain, MemoryKind[]> = {
  fact: ['decision', 'contextual_fact'],
  preference: ['preference', 'interest'],
  learning_state: ['progress'],
  knowledge: ['knowledge', 'conclusion'],
  practice: ['experience'],
  inspiration_goal: ['goal'],
  // G 类无 kind 落点：变化由关系（supersedes_id 链）表达，不由类型表达。
  growth_change: [],
};

/** 单个 kind → §03 类型。 */
export function domainOfKind(kind: MemoryKind): MemoryDomain {
  return MEMORY_DOMAIN_OF_KIND[kind];
}

/** §03 类型 → 该域下所有 kind（返回副本，调用方随便改）。 */
export function kindsOfDomain(domain: MemoryDomain): MemoryKind[] {
  return [...KIND_OF_DOMAIN[domain]];
}

/* ==========================================================================
 * 2. 生命周期状态机：5 状态 × 9 动作
 * ========================================================================== */

export type MemoryLifecycleStatus = 'candidate' | 'active' | 'superseded' | 'disabled' | 'expired';

export type MemoryAction =
  | 'confirm'           // 确认候选 → 生效
  | 'reject_candidate'  // 拒绝候选
  | 'disable'           // 停用（可逆）
  | 'enable'            // 重新启用
  | 'supersede'         // 被新记忆取代（写入 supersedes_id）
  | 'expire'            // 有效期到期（sweepExpiredMemories 的落库动作）
  | 'edit'              // 编辑内容（整条覆盖但保留 revision 轨迹）
  | 'correct'           // 用户纠正内容（语义上等于 edit + 记录被纠正）
  | 'delete';           // 物理删除

export type MemoryLifecycleRejectCode =
  | 'transition_not_allowed'
  | 'candidate_already_rejected'
  | 'superseded_is_terminal'
  | 'expired_requires_reactivation'
  | 'edit_requires_active_or_candidate'
  | 'delete_requires_revision_match';

export type TransitionResult =
  | { ok: true; status: MemoryLifecycleStatus; revisionBump: boolean; removed: boolean; code: null }
  | { ok: false; code: MemoryLifecycleRejectCode; status: MemoryLifecycleStatus; revisionBump: false; removed: false };

export const MEMORY_LIFECYCLE_STATUSES: readonly MemoryLifecycleStatus[] = Object.freeze([
  'candidate', 'active', 'superseded', 'disabled', 'expired',
]);

export const MEMORY_ACTIONS: readonly MemoryAction[] = Object.freeze([
  'confirm', 'reject_candidate', 'disable', 'enable',
  'supersede', 'expire', 'edit', 'correct', 'delete',
]);

/** 表里的一格：要么落到某状态（`status` 为进入后的状态），要么是一条具体拒绝码。 */
type Cell =
  | { to: MemoryLifecycleStatus; bump: boolean; removed?: boolean }
  | { reject: MemoryLifecycleRejectCode };

const OK = (to: MemoryLifecycleStatus, bump: boolean, removed = false): Cell => ({ to, bump, removed });
const NO = (reject: MemoryLifecycleRejectCode): Cell => ({ reject });

/**
 * 状态迁移表（**显式 45 格，不靠推导**）。判定顺序无关，因为每格都写死了结果。
 *
 * 与既有实现对齐的几处：
 *  - `candidate + expire`：`memoryGuard.ts:96-102` 的 sweep 条件就是
 *    `status IN ('active','candidate') AND valid_until <= now`，所以候选也会落成 expired。
 *  - `active + disable/enable`：`setMemoryStatus` 只做这个（`knowledgeService.ts:432-440`）。
 *  - `active + supersede`：`confirmMemory`/`editMemory` 的 supersede 分支
 *    （`knowledgeService.ts:411-417, 470-476`）把旧条目置 superseded 并 `revision+1`。
 *  - `candidate + reject_candidate` 落到 **disabled** 而不是物理删除：表里没有 `rejected` 状态，
 *    「已拒绝」在数据上就是「停用的候选」。这样二次拒绝才有 `candidate_already_rejected` 可报，
 *    而不是把一条已经不存在的候选当成成功。（既有 `rejectMemoryCandidate` 选择 DELETE，
 *    那是 DB 层的取舍；状态机只描述状态语义，两者不冲突。）
 *  - `superseded` / `expired` 是内容终态：不能再被编辑/启用/再次取代，只能新建或物理删除。
 *    `expired` 的复议语义是「重新建立一条新记忆」，不是把旧条目拉回 active。
 *  - `delete_requires_revision_match` **不由本函数返回**：要不要 revision 匹配取决于调用方
 *    是否带上期望版本（`assertRevision`，`workspaceApi.ts:28-30`）。
 *    保留这个码是为了让上层「删除时版本不匹配」的错误码与本模块同源，不在别处另起一套。
 */
const TRANSITIONS: Record<MemoryLifecycleStatus, Record<MemoryAction, Cell>> = {
  candidate: {
    confirm: OK('active', true),
    reject_candidate: OK('disabled', true),
    disable: OK('disabled', true),
    enable: NO('transition_not_allowed'),   // 候选不得跳过确认直接生效
    supersede: NO('transition_not_allowed'), // 候选不参与版本链
    expire: OK('expired', true),
    edit: OK('candidate', true),
    correct: OK('candidate', true),
    delete: OK('candidate', false, true),
  },
  active: {
    confirm: NO('transition_not_allowed'),  // 已生效，无候选可确认
    reject_candidate: NO('transition_not_allowed'),
    disable: OK('disabled', true),
    enable: NO('transition_not_allowed'),   // 已生效
    supersede: OK('superseded', true),
    expire: OK('expired', true),
    edit: OK('active', true),
    correct: OK('active', true),
    delete: OK('active', false, true),
  },
  disabled: {
    confirm: NO('transition_not_allowed'),
    reject_candidate: NO('candidate_already_rejected'), // 已拒绝过的候选不能再次拒绝
    disable: NO('transition_not_allowed'),
    enable: OK('active', true),
    supersede: OK('superseded', true),
    expire: OK('expired', true),
    edit: NO('edit_requires_active_or_candidate'),
    correct: NO('edit_requires_active_or_candidate'),
    delete: OK('disabled', false, true),
  },
  superseded: {
    confirm: NO('superseded_is_terminal'),
    reject_candidate: NO('superseded_is_terminal'),
    disable: NO('superseded_is_terminal'),
    enable: NO('superseded_is_terminal'),
    supersede: NO('superseded_is_terminal'),
    expire: NO('superseded_is_terminal'),
    edit: NO('superseded_is_terminal'),
    correct: NO('superseded_is_terminal'),
    delete: OK('superseded', false, true), // 历史清理仍允许物理删除
  },
  expired: {
    confirm: NO('expired_requires_reactivation'),
    reject_candidate: NO('expired_requires_reactivation'),
    disable: NO('expired_requires_reactivation'),
    enable: NO('expired_requires_reactivation'), // 过期不等于停用：要重新建立新记忆
    supersede: NO('expired_requires_reactivation'),
    expire: NO('expired_requires_reactivation'),
    edit: NO('expired_requires_reactivation'),
    correct: NO('expired_requires_reactivation'),
    delete: OK('expired', false, true),
  },
};

/** 判定一次状态迁移是否允许，并给出迁移后的状态 / 是否需要 `revision+1` / 是否物理删除。 */
export function transitionMemory(input: {
  status: MemoryLifecycleStatus;
  action: MemoryAction;
}): TransitionResult {
  const cell = TRANSITIONS[input.status][input.action];
  if ('reject' in cell) {
    return { ok: false, code: cell.reject, status: input.status, revisionBump: false, removed: false };
  }
  return {
    ok: true,
    status: cell.to,
    revisionBump: cell.bump,
    removed: cell.removed === true,
    code: null,
  };
}

/* ==========================================================================
 * 3. §05 重复识别：归一化 + 去重键 + 找重复
 * ========================================================================== */

/**
 * 归一化：把「看起来不一样、其实说的是同一件事」的文本压成同一种写法。
 * 处理项：Unicode NFKC（全角→半角，`ＡＢＣ１２３` → `abc123`）、大小写、空白、
 * 中英文标点与符号。
 */
export function normalizeMemoryText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    // \p{P}=标点、\p{S}=符号（含 ＋ ％ ＆ 之类），\s=空白：统一抹掉，只留字与数字。
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 去重键：同 kind、同主题域、归一化后内容相同的记忆视为同一条候选。
 * 分离符用 `\u0001`，避免「内容里恰好有 `|`」造成不同记忆撞键。
 */
export function dedupeKeyOf(input: { kind: MemoryKind; content: string; topicId: string | null }): string {
  return [input.kind, input.topicId ?? '\u0000global', normalizeMemoryText(input.content)].join('\u0001');
}

/** 找出与候选等价的既有记忆 id（同 kind + 同主题域 + 归一化后内容相等）。 */
export function findDuplicates(input: {
  candidate: { kind: MemoryKind; content: string; topicId: string | null };
  existing: ReadonlyArray<{ id: string; kind: MemoryKind; content: string; topicId: string | null }>;
}): string[] {
  const key = dedupeKeyOf(input.candidate);
  return input.existing.filter((row) => dedupeKeyOf(row) === key).map((row) => row.id);
}

/* ==========================================================================
 * 4. §05 冲突识别：六种关系 + 是否建议取代
 * ========================================================================== */

export type ConflictKind =
  | 'duplicate'          // 同一件事说了两遍
  | 'refinement'         // 补充已有记忆（新内容包含旧内容的信息）
  | 'correction'         // 用户明确纠正（"其实是…""我说错了"）
  | 'preference_change'  // 偏好改变（旧偏好必须停用，且要记录变化）
  | 'contradiction'      // 同一属性互斥取值，需要用户裁决
  | 'coexistence';       // 两个事实可同时有效，不得简单覆盖

export type ConflictVerdict = { kind: ConflictKind; supersedes: boolean; rationale: string };

/** 明确的"纠错"措辞：出现即视为用户在纠正自己之前说过的话。 */
const CORRECTION_MARKERS = /(纠正|更正|说错|记错|写错|搞错|其实不是|其实是|实际上是|应该是|应为|不是.{0,20}?而是)/;
/** 时间跨度 / 更替措辞：两个取值分属不同时段。 */
const SUCCESSION_MARKERS = /(之前|以前|原先|原来|曾经|过去|后来|之后|此后|现在|目前|最近|改为|改成|换成|换用|改用|切换|升级到|迁移到)/;
/** 否定 / 放弃措辞：偏好被撤销。 */
const NEGATION_MARKERS = /(不再|不喜欢|不喜欢了|讨厌|不想要|放弃|停止|不用了|不再需要)/;
/** 型号/版本型取值（字母+数字编码，如 STM32F103、ESP32-C3、vite6）：更换即设备/环境更替。 */
const REPLACEMENT_CODE = /[a-z]{2,}[0-9]+[a-z0-9]*/g;

/** 不承载语义的高频字，不参与"同一属性"的判定。 */
const FUNCTION_CHARS = new Set([...'的是了我你他她它在和有不这那也都很有个们与就还要会能把被给为以及或但而等中上下过着呢吗吧啊么其之']);

/** 提取"有语义"的 token：拉丁/数字词 + 中文二元组（去掉含功能字的二元组）。 */
function significantTokens(text: string): Set<string> {
  const norm = normalizeMemoryText(text);
  const tokens = new Set<string>();
  for (const word of norm.match(/[a-z]+[0-9]*[a-z0-9]*/g) ?? []) tokens.add(word);
  const cjk = [...norm].filter((ch) => /\p{Script=Han}/u.test(ch)).join('');
  for (let i = 0; i + 1 < cjk.length; i += 1) {
    const bigram = cjk.slice(i, i + 2);
    if (FUNCTION_CHARS.has(bigram[0]) || FUNCTION_CHARS.has(bigram[1])) continue;
    tokens.add(bigram);
  }
  return tokens;
}

function sharesSubject(prev: string, next: string): boolean {
  const a = significantTokens(prev);
  const b = significantTokens(next);
  for (const token of a) if (b.has(token)) return true;
  return false;
}

function replacementCodesDiffer(prev: string, next: string): boolean {
  const a = normalizeMemoryText(prev).match(REPLACEMENT_CODE) ?? [];
  const b = normalizeMemoryText(next).match(REPLACEMENT_CODE) ?? [];
  return a.length > 0 && b.length > 0 && a.join(',') !== b.join(',');
}

/**
 * 判定"已有记忆 prev"与"新记忆 next"之间的关系。
 *
 * 语义按 MEMORY-001 §05 原文，其中两条是**硬要求**（单测里各自有专门用例）：
 *
 * 1. **§05 举例①**：「之前用 STM32F103、之后用 ESP32-C3 —— 两个事实可能同时有效，不能简单覆盖」。
 *    → `coexistence` + `supersedes:false`。它们分属不同时段，都能成立；把旧条目置 superseded
 *    等于宣称"从没发生过"，是错的。事实类遇到"时间跨度标记"或"型号/版本更换"一律不取代。
 * 2. **§05 举例②**：「偏好 A 改成偏好 B —— 要记录变化，不能让 AI 继续用旧偏好」。
 *    → `preference_change` + `supersedes:true`。偏好是单值取向：旧偏好若继续 active，
 *    AI 会同时看到两条偏好并可能挑错那条，所以必须显式取代（历史仍由 superseded + supersedes_id 保留）。
 *
 * 其它约定：
 * - `prevUpdatedAt`/`nextUpdatedAt` 用于乱序保护：新条目的 updatedAt 早于旧条目时，
 *   即使判定为"变化"也不得取代（`supersedes:false`），避免旧数据回灌覆盖新结论。
 * - 不同 kind 之间不互相取代（关系由 `knowledge_relations` 表达）。
 */
export function detectConflict(input: {
  prev: { kind: MemoryKind; content: string };
  next: { kind: MemoryKind; content: string };
  prevUpdatedAt: number;
  nextUpdatedAt: number;
}): ConflictVerdict {
  const { prev, next, prevUpdatedAt, nextUpdatedAt } = input;
  const prevNorm = normalizeMemoryText(prev.content);
  const nextNorm = normalizeMemoryText(next.content);
  const stale = nextUpdatedAt < prevUpdatedAt;
  /** 只有"新条目不比旧的更早"才允许取代；乱序到达一律不取代。 */
  const maySupersede = (kind: ConflictKind, rationale: string): ConflictVerdict => (
    stale
      ? { kind, supersedes: false, rationale: `${rationale}；但新条目 updated_at 早于旧条目（乱序到达），不得取代` }
      : { kind, supersedes: true, rationale }
  );
  const noSupersede = (kind: ConflictKind, rationale: string): ConflictVerdict => ({ kind, supersedes: false, rationale });

  if (prevNorm === nextNorm) {
    return noSupersede('duplicate', '归一化后与新条目完全一致（同 kind 同主题域），不重复入库');
  }

  const prevInNext = nextNorm.includes(prevNorm);
  const nextInPrev = prevNorm.includes(nextNorm);
  const corrected = CORRECTION_MARKERS.test(prev.content) || CORRECTION_MARKERS.test(next.content);
  const succession = SUCCESSION_MARKERS.test(prev.content) || SUCCESSION_MARKERS.test(next.content);

  if (corrected) {
    // 用户明确说了"我说错了/其实是…"：这是纠正，旧条目必须让位，且新旧都留痕。
    return maySupersede('correction', '用户明确纠正了此前的内容：新条目取代旧条目，旧条目保留为 superseded');
  }
  if (prevInNext || nextInPrev) {
    // 一个完整包含另一个：这是补充（§05「补充已有记忆」），不是覆寫。
    return noSupersede('refinement', '新内容包含旧内容的全部信息，属于补充而非冲突，两条都保留');
  }
  if (prev.kind !== next.kind) {
    return noSupersede('coexistence', '两条记忆类别不同，互不取代（跨类别关系应由 knowledge_relations 表达）');
  }

  const domain = MEMORY_DOMAIN_OF_KIND[next.kind];
  const same = sharesSubject(prev.content, next.content);

  if (domain === 'preference') {
    if (next.kind === 'preference') {
      // 个人偏好是单值取向：不同内容即视为改变，必须记录变化并让旧偏好失效（§05 举例②）。
      return maySupersede(
        'preference_change',
        '偏好类是单值取向（§05 举例②：偏好 A 改成偏好 B）：记录这次变化，并让旧偏好不再被 AI 使用',
      );
    }
    // 兴趣可以并列存在；只有出现否定/更替措辞时才算"兴趣改变"。
    if (NEGATION_MARKERS.test(next.content) || succession) {
      return maySupersede('preference_change', '兴趣出现否定或更替措辞（不再/改为…），按偏好变化处理');
    }
    return noSupersede('coexistence', '两个兴趣可以同时成立，不需要取代');
  }

  if (domain === 'learning_state') {
    // 学习状态是时间序列上的快照：更早的进度仍有历史价值，不能因为更新就抹掉。
    return noSupersede('coexistence', '学习状态是时间序列快照，旧进度保留，当前进度由 updated_at 更晚者代表');
  }

  if (domain === 'practice') {
    return noSupersede('coexistence', '实践经验可累积并存，一条经验不取消另一条经验');
  }

  if (domain === 'inspiration_goal') {
    return noSupersede('coexistence', '目标可以并列存在，目标之间的取舍由用户决定，不由系统覆盖');
  }

  if (domain === 'fact' || domain === 'knowledge') {
    if (succession || replacementCodesDiffer(prev.content, next.content)) {
      // §05 举例①：之前用 STM32F103、之后用 ESP32-C3 —— 两个事实可同时有效，不能简单覆盖。
      return noSupersede(
        'coexistence',
        '同一属性的取值发生了更替（§05 举例①：之前用 STM32F103、之后用 ESP32-C3）：两个事实分属不同时段，可同时有效，不得简单覆盖',
      );
    }
    if (!same) {
      return noSupersede('coexistence', '两条说的不是同一个对象/属性，可以同时有效');
    }
    return noSupersede(
      'contradiction',
      '同一属性给出互斥取值且没有时间跨度说明：属于矛盾信息，交给用户裁决，系统不自动覆盖',
    );
  }

  // growth_change 没有 kind 落点；走到这里只可能是未知 kind 的兜底，保守共存。
  return noSupersede('coexistence', 'G 类变化由 supersedes_id 链表达，不靠取代单条记忆');
}

/* ==========================================================================
 * 5. R-02：`memory_sources.source_entity_type` 的 CHECK 缺口前置拒绝
 * ========================================================================== */

/**
 * `memory_sources.source_entity_type` 允许的 8 个值
 * （`0022_memory_model.sql:74-85` 建表、`0027_conversations.sql:101-118` 重建扩 CHECK 后的最终集合）。
 * **注意里面没有 `resource`**。
 */
export const MEMORY_SOURCE_KINDS_SUPPORTED = Object.freeze([
  'capture', 'experience', 'attempt', 'topic', 'plan', 'schedule', 'memory', 'conversation',
] as const);

export type MemorySourceKindSupported = (typeof MEMORY_SOURCE_KINDS_SUPPORTED)[number];

export const MEMORY_SOURCE_KIND_UNSUPPORTED_CODE = 'memory_source_kind_unsupported' as const;

/** 来源类型不被 `memory_sources` 支持时抛出的纯错误（不带 DB / HTTP 依赖，便于单测与上层转译）。 */
export class MemorySourceKindUnsupportedError extends Error {
  readonly code = MEMORY_SOURCE_KIND_UNSUPPORTED_CODE;

  constructor(readonly sourceKind: string, message: string) {
    super(message);
    this.name = 'MemorySourceKindUnsupportedError';
  }
}

/** 从 `entity:id` 形式的引用里取出实体类型（`resource:abc` → `resource`）。 */
export function memorySourceKindOf(ref: string): string {
  const index = ref.indexOf(':');
  return index < 0 ? '' : ref.slice(0, index);
}

export function isMemorySourceKindSupported(kind: string): kind is MemorySourceKindSupported {
  return (MEMORY_SOURCE_KINDS_SUPPORTED as readonly string[]).includes(kind);
}

/**
 * R-02：写入 `memory_sources` 之前的**前置显式拒绝**。
 *
 * 背景：`memorySourceRef`（`knowledgeService.ts:15`）接受 `resource:` 前缀的节点引用，
 * 但 `memory_sources.source_entity_type` 的 CHECK 里没有 `resource`
 * （`0022:74-85`，`0027:101-118` 重建后仍不含）。「知识片段作为记忆来源」因此**必然**违反 CHECK，
 * 而这条 INSERT 发生在事务内，报出来的是一句 SQLite 约束错误 → HTTP 500，既不可归因也无法提示用户。
 *
 * 本轮不改表（扩 CHECK = 整表重建，属 MEMORY-002 范畴），改为在写入前就拒绝，
 * 并给出可归因的业务错误码 `memory_source_kind_unsupported`。
 */
export function assertMemorySourceKindSupported(kind: string): void {
  if (isMemorySourceKindSupported(kind)) return;
  if (kind === 'resource') {
    throw new MemorySourceKindUnsupportedError(
      kind,
      '知识片段（resource）不能作为记忆来源：memory_sources.source_entity_type 的 CHECK '
      + '（0022:74-85 / 0027:101-118）不含 resource。resource 类型来源需 MEMORY-002 迁移后支持。',
    );
  }
  throw new MemorySourceKindUnsupportedError(
    kind,
    `来源类型「${kind || '(空)'}」不在 memory_sources 支持范围内`
    + `（支持：${MEMORY_SOURCE_KINDS_SUPPORTED.join(', ')}）。`,
  );
}

/** 批量检查一组 `entity:id` 引用，任一不被支持即抛出（fail closed）。 */
export function assertMemorySourceRefsSupported(refs: readonly string[]): void {
  for (const ref of refs) assertMemorySourceKindSupported(memorySourceKindOf(ref));
}
