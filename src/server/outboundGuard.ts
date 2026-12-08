/**
 * OutboundGuard：统一出站授权（TASK-009C-01 / P0-01）。
 *
 * 背景（AUDIT-009B §7 / §12 / §16 P0-01，已证实）：用户关闭长期记忆、场景策略也关闭记忆时，
 * 主题里「已确认决定」仍然进入真实模型请求体，而前端来源面板没有展示它。
 * 根因是授权只在前端开关与检索函数上生效，没有覆盖「最终序列化边界」。
 *
 * 本模块只做一件事：把「哪些来源允许出站」变成**结构化判定**，并在
 * `aiProvider.callModel` / `streamAssistCaptureWithAi` 这两个唯一传输层强制核对。
 * 它不是关键词过滤，也不删除敏感文本。
 *
 * 三段式（与「候选 / 实际发送 / 实际引用」三态对应）：
 *  1. `buildContext()`（contextEngine）产出 **grant**（服务端签发的授权）与 **ledger**
 *     （本次实际发送 / 被扣留的账本）。记忆是否可发只由 `grant.allowMemory` 决定。
 *  2. 每个出站调用点用 `declareOutbound()` 声明「这段载荷里有哪些来源、哪些 ref、
 *     是否含记忆派生内容」，并把声明与载荷字节用 `seal` 绑定在一起。
 *  3. `assertOutboundGrant()` 在传输层重新扫描**即将发出去的字符串**，核对：
 *     声明 = 载荷 = grant = ledger。任何一处对不上都不发送。
 *
 * 硬规则：
 *  1. 记忆派生内容（记忆引用 / section='memory' / 主题决定 / `[memory]` 摘要标记 /
 *     memoryDerived）**只**能由 `grant.allowMemory === true` 放行；没有 grant 就一律不发送。
 *     所以「把记忆改名叫主题决定/历史摘要」不能放行——改名不改变 ref 与结构标记。
 *  2. 未声明（没有 attestation）的请求等价于「只允许用户输入」：载荷里一旦出现结构化个人来源
 *     或记忆派生标记，直接拒绝发送（`outbound_grant_missing`），绝不带出去。
 *  3. 声明了 attestation 的请求：grant / ledger / 声明 / 实际载荷必须互相自洽，
 *     不一致按 `outbound_grant_violation` 拒绝。
 *  4. `seal` 把授权绑定到具体字节：授权校验过的字符串必须就是真正发出去的字符串。
 *
 * MEMORY-001 P0-01 本轮（M-1/M-2/M-3/M-4）在本文件内的落点：
 *  - `recheckGrantAtSend()`：**发送时**再判一次授权（不复用装配时的快照），
 *    当前授权由调用方注入（本文件保持零 DB 依赖，因此仍可纯逻辑单测）；
 *  - `walk()` 认工具结果的 `categories`：结构化来源与文本两路都扫，只增不减；
 *  - `citationStateOf()` / `disclosureStateOf()`：出站侧「候选 / 已发送 / 已引用」判定，
 *    `citedRefs === null` 一律是 `unknown`，绝不记成「未引用 / 0 条引用」；
 *  - `GRANTLESS_DECLARATION_ALLOWLIST`：无 grant 默认拒绝 + 显式登记的待收紧通道。
 */

import { createHash } from 'node:crypto';
import { resolvePolicy, type ContextPolicy, type Scene } from './contextPolicy';

/** 出站来源类别（结构化，不是关键词）。 */
export type OutboundSource =
  | 'user_input'
  | 'conversation'
  | 'topic_state'
  | 'memory'
  | 'record'
  | 'graph'
  | 'resource'
  | 'explicit'
  | 'tool_result'
  | 'history';

/**
 * 服务端签发的出站授权。由 `grantFor()` 按「用户本轮开关 + 场景策略」确定性生成，
 * 不接受客户端直接声明。
 */
export type OutboundGrant = {
  /** 便于把一条日志/告警对回一次请求。 */
  requestId: string;
  scene: string;
  allowMemory: boolean;
  allowRecords: boolean;
  allowGraph: boolean;
  allowResources: boolean;
  allowTopicState: boolean;
  /** 用户显式选择（refs）。显式**不**等于记忆授权：其中的 memory:* 仍受 allowMemory 约束。 */
  allowExplicit: boolean;
  allowedSources: OutboundSource[];
  /** 本次授权范围内可发送的记忆引用（服务端填写，用于核对 ledger）。 */
  memoryRefs: string[];
};

/** 被扣留的条目：给前端做「候选 / 实际发送 / 实际引用」三态展示与审计。 */
export type OutboundWithheld = { ref: string; section: string; reason: string };

/** 一次出站的真实账本：实际发送的引用、被扣留的条目、是否有记忆发出。 */
export type OutboundLedger = {
  sentRefs: string[];
  withheld: OutboundWithheld[];
  memorySent: boolean;
  scene: string;
  allowMemory: boolean;
};

/**
 * 调用点对「这段载荷里有什么来源」的显式声明。
 * 由服务端代码写死（不来自客户端请求体），并且必须与实际序列化后的字节一致：
 * 少声明 → violation（载荷里有没声明的 ref）；多声明也不会放行记忆。
 */
export type OutboundDeclaration = {
  /** 通道标签，只用于审计日志与排障。 */
  channel: string;
  /** 本载荷包含的来源类别。 */
  sources: OutboundSource[];
  /** 本载荷里实际出现的结构化引用。 */
  refs?: string[];
  /** 本载荷是否含记忆派生内容（记忆引用/主题决定/经验草案/历史摘要/工具回灌）。 */
  memoryDerived?: boolean;
};

/** `callModel` 的 attestation 参数形状。 */
export type OutboundAttestation = {
  declaration: OutboundDeclaration;
  /** ContextEngine 签发的授权；非个人上下文链路可以没有（此时记忆一律不可发送）。 */
  grant?: OutboundGrant | null;
  ledger?: OutboundLedger | null;
  /** 绑定字节：`sha256(system + '\u0000' + prompt)`。 */
  seal: string;
};

export const OUTBOUND_DENIED_MISSING = 'outbound_grant_missing';
export const OUTBOUND_DENIED_VIOLATION = 'outbound_grant_violation';
/** 记忆派生内容缺少记忆授权（含「没有 ContextEngine 授权」这种情形）。 */
export const OUTBOUND_DENIED_MEMORY = 'outbound_memory_denied';

/** 载荷里出现它就说明「这是 ContextEngine 组装的个人上下文」。 */
export const PERSONAL_CONTEXT_MARKER = 'shinian.personal-context.v1';

export class OutboundDenied extends Error {
  /** 与 WorkspaceError 同形的两个字段，便于调用方原样抛出或映射。 */
  readonly status = 500;
  readonly error: string;
  readonly details: Record<string, unknown>;

  constructor(error: string, details: Record<string, unknown> = {}) {
    super(error);
    this.name = 'OutboundDenied';
    this.error = error;
    this.details = details;
  }
}

// ---- 授权生成 ---------------------------------------------------------------

export type GrantInput = {
  policy: ContextPolicy;
  /** 用户本轮的长期记忆开关（`useMemory`）。 */
  useMemory: boolean;
  requestId?: string;
  memoryRefs?: string[];
};

function grantId(): string {
  return `outbound-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 由服务端确定性生成授权：场景策略关掉的来源一律不授权，用户关掉记忆则不授权记忆。
 * 调用方不得让客户端直接构造 OutboundGrant。
 */
export function grantFor(input: GrantInput): OutboundGrant {
  const { policy } = input;
  const allowMemory = input.useMemory && policy.sources.memory.enabled;
  const allowRecords = policy.sources.records.enabled;
  const allowGraph = policy.sources.graph.enabled;
  // 外部资料与个人记录共用记录配额（见 contextEngine.resourceBudgetOf）。
  const allowResources = policy.sources.records.enabled;
  const allowTopicState = policy.sources.topic_state.enabled;
  const allowExplicit = true;
  const allowed: OutboundSource[] = ['user_input'];
  if (policy.sources.conversation.enabled) allowed.push('conversation', 'history');
  if (allowTopicState) allowed.push('topic_state');
  if (allowMemory) allowed.push('memory');
  if (allowRecords) allowed.push('record');
  if (allowGraph) allowed.push('graph');
  if (allowResources) allowed.push('resource');
  if (allowExplicit) allowed.push('explicit');

  return {
    requestId: input.requestId ?? grantId(),
    scene: policy.scene,
    allowMemory,
    allowRecords,
    allowGraph,
    allowResources,
    allowTopicState,
    allowExplicit,
    allowedSources: allowed,
    memoryRefs: input.memoryRefs ? [...input.memoryRefs] : [],
  };
}

/**
 * 不经过 ContextEngine 的通道（工具回合、旧链路）也能拿到**同一套**授权规则：
 * 场景策略 + 用户本轮的记忆开关。记忆仍然只由 `allowMemory` 放行。
 */
export function grantForScene(input: {
  scene: Scene;
  useMemory: boolean;
  topicId?: string | null;
  requestId?: string;
}): OutboundGrant {
  const policy = resolvePolicy({ scene: input.scene, topicId: input.topicId ?? null });
  return grantFor({
    policy,
    useMemory: input.useMemory,
    ...(input.requestId ? { requestId: input.requestId } : {}),
  });
}

/** 由一个 grant 和「实际发送的 refs」造账本；扣留项要调用方给出。 */
export function ledgerFrom(input: {
  grant: OutboundGrant;
  sentRefs: string[];
  withheld?: OutboundWithheld[];
}): OutboundLedger {
  const sentRefs = unique(input.sentRefs);
  return {
    sentRefs,
    withheld: input.withheld ? [...input.withheld] : [],
    memorySent: sentRefs.some(isMemoryRef),
    scene: input.grant.scene,
    allowMemory: input.grant.allowMemory,
  };
}

/** 引用前缀 → 结构化来源。`topic:*` 同时可能来自 record 或 topic_state，按二者之一核对。 */
export function sourceOfRef(ref: string): OutboundSource | null {
  const prefix = ref.split(':')[0];
  switch (prefix) {
    case 'memory': return 'memory';
    case 'resource': return 'resource';
    case 'topic': return 'topic_state';
    case 'capture':
    case 'experience':
    case 'attempt':
    case 'plan':
      return 'record';
    default:
      return null;
  }
}

export function isMemoryRef(ref: string): boolean {
  return ref.startsWith('memory:');
}

// ---- 载荷检查 ---------------------------------------------------------------

/** `section` 取值 → 来源类别（与 contextEngine.ContextSection 对齐）。 */
const SECTION_SOURCES: Record<string, OutboundSource> = {
  memory: 'memory',
  topic_state: 'topic_state',
  record: 'record',
  graph: 'graph',
  resource: 'resource',
  explicit: 'explicit',
  // 工具返回结果按「记录」对待：它不是用户事实，但确实来自用户自己的数据面。
  tool: 'record',
};

/**
 * 工具结果的**结构化数据类别** → 出站来源（M-2 / R4）。
 *
 * 为什么单列一张表：`agentLoop` 把工具结果的真实来源写在 `previousResults[].categories`
 * 里（`toolRegistry.DataCategory`），而不是写在 `section` 上。扫描器以前完全不认它，
 * 于是「回答里带着记忆正文」这件事只能靠声明诚实——声明少写一项就扫不出来。
 * 与 `toolExecutor.CATEGORY_SOURCE` 保持同一组取值；本文件不 import 它（避免拉进执行器依赖）。
 */
const CATEGORY_SOURCES: Record<string, OutboundSource> = {
  record: 'record',
  memory: 'memory',
  resource: 'resource',
  topic_state: 'topic_state',
  graph: 'graph',
  // 草案不是出站来源，但它的出现仍说明「这是服务端组装出来的内容」。
  draft: 'record',
  tool_result: 'record',
};

const REF_RE = /^(memory|attempt|plan|topic|capture|experience|resource):[A-Za-z0-9_-]{1,200}$/;

export type PayloadEvidence = {
  /** 是否出现结构化个人来源。 */
  personal: boolean;
  /** 是否出现**记忆派生**内容（记忆引用 / 主题决定 / 记忆 section / 记忆标记）。 */
  memoryDerived: boolean;
  /** 载荷里出现的结构化引用（ref / sourceRef / 主题决定的 memory id）。 */
  refs: string[];
  /** 作为「条目本身」出现的引用（`ref` / `refs[]`）——这些必须在账本里。 */
  itemRefs: string[];
  /** 只作为来源指针出现的引用（`sourceRef`）。 */
  provenanceRefs: string[];
  memoryRefs: string[];
  /** 触发判定的结构标记，便于审计与排查（不含内容）。 */
  markers: string[];
};

function emptyEvidence(): PayloadEvidence {
  return {
    personal: false, memoryDerived: false,
    refs: [], itemRefs: [], provenanceRefs: [], memoryRefs: [], markers: [],
  };
}

function addRef(
  ref: string, where: string, ev: PayloadEvidence, memoryDerived = false,
  kind: 'item' | 'provenance' = 'item',
): void {
  if (!ev.refs.includes(ref)) ev.refs.push(ref);
  const bucket = kind === 'item' ? ev.itemRefs : ev.provenanceRefs;
  if (!bucket.includes(ref)) bucket.push(ref);
  if (memoryDerived || isMemoryRef(ref)) {
    if (!ev.memoryRefs.includes(ref)) ev.memoryRefs.push(ref);
    ev.personal = true;
    ev.memoryDerived = true;
    ev.markers.push(`${where}:memory`);
  }
}

/**
 * 纯文本片段里的「记忆派生」标记。
 *
 * 为什么需要这一层：有些链路把上下文压成自然语言摘要再发出去
 * （例如 researchEngine 的 `- [memory] 标题`），结构化 JSON 扫描看不到它。
 * 这里只认**结构化片段**（方括号 section 标签、ref 形状、上下文标记），
 * 不匹配用户正文里的普通词。
 */
const STRING_MARKERS: Array<[RegExp, string, boolean]> = [
  [/\[\s*memory\s*\]/, 'tag:[memory]', true],
  [/\[\s*memory:[A-Za-z0-9_-]{1,200}\s*\]/, 'tag:[memory:id]', true],
  // 上下文标记只说明「这是 ContextEngine 组装的个人上下文」，本身不等于记忆。
  [/shinian\.personal-context\.v1/, 'contextMarker', false],
  [/\[\s*topic_state\s*\]/, 'tag:[topic_state]', false],
  [/\[\s*record\s*\]/, 'tag:[record]', false],
  [/\[\s*graph\s*\]/, 'tag:[graph]', false],
  [/\[\s*resource\s*\]/, 'tag:[resource]', false],
];

function scanString(text: string, path: string, ev: PayloadEvidence): void {
  for (const [pattern, marker, memory] of STRING_MARKERS) {
    if (!pattern.test(text)) continue;
    ev.personal = true;
    if (memory) ev.memoryDerived = true;
    const label = `${path}:${marker}`;
    if (!ev.markers.includes(label)) ev.markers.push(label);
  }
  for (const match of text.matchAll(/\[\s*(memory:[A-Za-z0-9_-]{1,200})\s*\]/g)) {
    const ref = match[1];
    if (ref) addRef(ref, `${path}:tag`, ev, true);
  }
}

function walk(node: unknown, path: string, ev: PayloadEvidence, depth: number): void {
  if (depth > 12) return;
  if (typeof node === 'string') {
    scanString(node, path, ev);
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => walk(item, `${path}[${index}]`, ev, depth + 1));
    return;
  }
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;

  // 1) ContextEngine 显式标记
  if (obj.contextMarker === PERSONAL_CONTEXT_MARKER) {
    ev.personal = true;
    ev.markers.push(`${path}.contextMarker`);
  }

  // 2) 记忆派生声明（改名绕不过去）
  if (obj.memoryDerived === true) {
    ev.personal = true;
    ev.memoryDerived = true;
    ev.markers.push(`${path}.memoryDerived`);
  }

  // 3) section 结构
  const section = obj.section;
  if (typeof section === 'string') {
    const source = SECTION_SOURCES[section];
    if (source === 'memory') {
      ev.personal = true;
      ev.memoryDerived = true;
      ev.markers.push(`${path}.section=memory`);
    }
    if (source) ev.markers.push(`${path}.section=${section}`);
  }

  // 3b) 结构化的工具结果来源类别（M-2 / R4）。
  // `agentLoop` 用 `categories: string[]` 表达「这段结果来自哪类数据」，扫描器必须认：
  // 以前只扫 `section`，于是记忆正文若以自由文本出现在 `result` 里，一个字节都扫不到。
  if (Array.isArray(obj.categories)) {
    const categories = obj.categories.filter((value): value is string => typeof value === 'string');
    if (categories.length > 0) ev.personal = true;
    for (const category of categories) {
      const marker = `${path}.categories=${category}`;
      if (!ev.markers.includes(marker)) ev.markers.push(marker);
      const source = CATEGORY_SOURCES[category];
      if (source === 'memory') {
        ev.personal = true;
        ev.memoryDerived = true;
      }
    }
  }

  // 4) 结构化引用（只在 ref/sourceRef 这类字段上判定，避免把用户正文里的同名文本当来源）
  for (const key of ['ref', 'sourceRef'] as const) {
    const value = obj[key];
    if (typeof value === 'string' && REF_RE.test(value)) {
      addRef(value, `${path}.${key}`, ev, false, key === 'ref' ? 'item' : 'provenance');
    }
  }
  if (Array.isArray(obj.refs)) {
    for (const value of obj.refs) {
      if (typeof value === 'string' && REF_RE.test(value)) addRef(value, `${path}.refs`, ev);
    }
  }

  // 5) 主题状态结构：整块交给模型即视为个人主题状态
  if (Object.prototype.hasOwnProperty.call(obj, 'topicState')) {
    const state = obj.topicState;
    if (state !== null && state !== undefined) {
      ev.personal = true;
      ev.markers.push(`${path}.topicState`);
      if (Array.isArray((state as Record<string, unknown>).confirmedDecisions)) {
        const decisions = (state as Record<string, unknown>).confirmedDecisions as unknown[];
        if (decisions.length > 0) ev.markers.push(`${path}.topicState.confirmedDecisions`);
      }
    }
  }

  // 6) 已确认决定（扁平化后仍可识别；其 id 就是记忆 id）
  if (Array.isArray(obj.confirmedDecisions) && obj.confirmedDecisions.length > 0) {
    ev.personal = true;
    ev.memoryDerived = true;
    ev.markers.push(`${path}.confirmedDecisions`);
    for (const decision of obj.confirmedDecisions) {
      if (decision && typeof decision === 'object') {
        const id = (decision as Record<string, unknown>).id;
        if (typeof id === 'string' && id.length > 0) addRef(`memory:${id}`, `${path}.confirmedDecisions`, ev, true);
      }
    }
  }

  for (const [key, value] of Object.entries(obj)) {
    if (key === 'confirmedDecisions') continue;
    walk(value, `${path}.${key}`, ev, depth + 1);
  }
}

/**
 * 结构化检查一段已序列化的载荷（prompt / system）。
 * 先按 JSON 解析做结构化遍历；解析不了时退化为「带引号的结构片段」扫描，
 * 只匹配 JSON 片段（如 `"section":"memory"`）与方括号 section 标签，不匹配用户正文里的普通词。
 */
export function inspectOutboundPayload(payload: string): PayloadEvidence {
  const ev = emptyEvidence();
  const text = payload.trim();
  if (!text) return ev;

  let parsed: unknown;
  let parsedOk = false;
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      parsed = JSON.parse(text);
      parsedOk = true;
    } catch {
      parsedOk = false;
    }
  }
  if (parsedOk) {
    walk(parsed, '$', ev, 0);
    return ev;
  }

  // 非 JSON：只认「JSON 片段级」的结构标记 + 方括号 section 标签
  const flatMarkers: Array<[RegExp, string, boolean]> = [
    [/"contextMarker"\s*:\s*"shinian\.personal-context\.v1"/, 'contextMarker', false],
    [/"section"\s*:\s*"memory"/, 'section=memory', true],
    [/"memoryDerived"\s*:\s*true/, 'memoryDerived', true],
    [/"confirmedDecisions"\s*:\s*\[\s*\{/, 'confirmedDecisions', true],
    [/"topicState"\s*:\s*\{/, 'topicState', false],
    // M-2：非 JSON 载荷里的结构化类别也要认（`categories` 数组内出现 memory）。
    [/"categories"\s*:\s*\[[^\]]*"memory"/, 'categories:memory', true],
    [/"categories"\s*:\s*\[[^\]]*"(record|resource|topic_state|graph|draft|tool_result)"/, 'categories:personal', false],
    [/"ref"\s*:\s*"memory:[A-Za-z0-9_-]{1,200}"/, 'ref:memory', true],
    [/"sourceRef"\s*:\s*"memory:[A-Za-z0-9_-]{1,200}"/, 'sourceRef:memory', true],
  ];
  for (const [pattern, marker, memory] of flatMarkers) {
    if (pattern.test(text)) {
      ev.personal = true;
      if (memory) ev.memoryDerived = true;
      ev.markers.push(marker);
    }
  }
  for (const match of text.matchAll(/"ref"\s*:\s*"(memory:[A-Za-z0-9_-]{1,200})"/g)) {
    const ref = match[1];
    if (ref && !ev.memoryRefs.includes(ref)) {
      ev.memoryRefs.push(ref);
      if (!ev.refs.includes(ref)) ev.refs.push(ref);
    }
  }
  scanString(text, '$', ev);
  return ev;
}

// ---- 出站声明与封条 ---------------------------------------------------------

/** 把授权绑定到具体字节：授权校验过的字符串必须就是真正发出去的字符串。 */
export function sealPayload(system: string | undefined, prompt: string): string {
  return createHash('sha256').update(`${system ?? ''}\u0000${prompt}`).digest('hex');
}

/**
 * 在**真正序列化之后**调用：给这段载荷签发 attestation。
 * 调用方负责给出诚实的 declaration（服务端代码写死，不接受客户端输入）。
 */
export function declareOutbound(input: {
  system?: string;
  prompt: string;
  declaration: OutboundDeclaration;
  grant?: OutboundGrant | null;
  ledger?: OutboundLedger | null;
}): OutboundAttestation {
  return {
    declaration: input.declaration,
    grant: input.grant ?? null,
    ledger: input.ledger ?? null,
    seal: sealPayload(input.system, input.prompt),
  };
}

// ---- 传输层门禁 -------------------------------------------------------------

function unique(list: string[]): string[] {
  return [...new Set(list)];
}

function describe(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function hasMemorySource(sources: OutboundSource[] | undefined): boolean {
  return Array.isArray(sources) && sources.includes('memory');
}

/**
 * 「尚未携带 grant 的声明式通道」登记表（M-4 / R2+R3 的待办部分）。
 *
 * 语义（M-4 之后）：声明里的每个来源**默认必须被 grant 授权**；没有 grant 时，
 * 只有这里**逐条显式登记**的「通道 → 允许声明的来源集合」仍按旧行为放行。
 * 登记表之外的通道/来源一律拒绝 —— 以前 `if (grant)` 那种「没有授权就整段跳过」
 * 不会再让新通道悄悄绕过来源授权。
 *
 * 为什么还有登记项：这些通道的声明写在 `workspaceAi.ts` / `askAi.ts` / `reviewAi.ts` /
 * `researchService.ts` / `researchEngine.ts` 里，本轮**只允许改**
 * `outboundGuard.ts` / `aiProvider.ts` / `agentLoop.ts` 三个文件，无法在那里补发 grant。
 * 每一条都是 MEMORY-002 的待收紧项，必须逐条补 `grantFor()/grantForScene()` 后删除。
 * **不得**为了让测试变绿而新增登记项。
 */
export const GRANTLESS_DECLARATION_ALLOWLIST: Readonly<Record<string, readonly OutboundSource[]>> = {
  /** `workspaceAi.recordDeclaration()`：外部资料分析。 */
  'workspaceAi.analyzeResource': ['user_input', 'explicit', 'resource'],
  /** `workspaceAi.recordDeclaration()`：计划草案（业务实体，不读长期记忆）。 */
  'workspaceAi.generatePlanDraft': ['user_input', 'explicit', 'record', 'topic_state'],
  /** `workspaceAi.recordDeclaration()`：关系建议。 */
  'workspaceAi.suggestRelation': ['user_input', 'explicit'],
  /** `workspaceAi.recordDeclaration()`：记录整理。 */
  'workspaceAi.summarizeRecord': ['user_input', 'explicit'],
  /** `askAi.generateAskAnswer`：用户点选的记录。 */
  'askAi.generateAskAnswer': ['user_input', 'record', 'explicit'],
  /** `reviewAi.generateReview`：用户勾选的记录。 */
  'reviewAi.generateReview': ['user_input', 'record', 'explicit'],
  /** `researchService.generateComparison`：GitHub 仓库摘录。 */
  'researchService.generateComparison': ['user_input', 'resource', 'explicit'],
  /** `researchEngine.report`：无个人上下文的纯外部研究（有 bundle 时走 grant 分支）。 */
  'researchEngine.report': ['user_input', 'resource'],
};

/**
 * 统一出站门禁。返回实际生效的 ledger（未声明 attestation 时返回 null）。
 *
 * @throws OutboundDenied status=500
 *   outbound_grant_missing | outbound_grant_violation | outbound_memory_denied
 */
export function assertOutboundGrant(input: {
  prompt: string;
  system?: string;
  outbound?: OutboundAttestation | null | undefined;
}): OutboundLedger | null {
  const evidence = inspectOutboundPayload(input.prompt);
  const systemEvidence = input.system ? inspectOutboundPayload(input.system) : emptyEvidence();
  const personal = evidence.personal || systemEvidence.personal;
  const memoryDerived = evidence.memoryDerived || systemEvidence.memoryDerived;
  const foundRefs = unique([...evidence.refs, ...systemEvidence.refs]);
  const foundItemRefs = unique([...evidence.itemRefs, ...systemEvidence.itemRefs]);
  const foundMemory = unique([...evidence.memoryRefs, ...systemEvidence.memoryRefs]);
  const markers = unique([...evidence.markers, ...systemEvidence.markers]);

  const attestation = input.outbound ?? null;

  // ---- 未声明 attestation：只允许用户输入 -----------------------------------
  if (!attestation) {
    if (personal || memoryDerived || foundRefs.length > 0) {
      throw new OutboundDenied(OUTBOUND_DENIED_MISSING, {
        reason: '本次请求未声明出站授权（outbound），按「仅允许用户输入」处理，已拒绝发送个人上下文。',
        markers,
        refs: foundRefs,
        memoryRefs: foundMemory,
        hint: '调用方需用 declareOutbound() 声明载荷来源；走个人上下文的链路需把 '
          + 'buildContext() 的 bundle.grant / bundle.ledger 一并传入。',
      });
    }
    return null;
  }

  // ---- 封条：授权必须绑定到即将发出去的字节 --------------------------------
  const declaration = attestation.declaration;
  if (!declaration || !Array.isArray(declaration.sources) || declaration.sources.length === 0) {
    throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
      reason: 'attestation.declaration.sources 为空：出站必须显式声明来源。',
    });
  }
  const expectedSeal = sealPayload(input.system, input.prompt);
  if (attestation.seal !== expectedSeal) {
    throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
      reason: 'attestation.seal 与实际出站字节不一致：授权校验过的载荷不是真正发送的载荷。',
      channel: declaration.channel,
    });
  }

  const grant = attestation.grant ?? null;
  const declaredRefs = unique(declaration.refs ?? []);

  // ---- 记忆闸门：记忆派生内容只能由 ContextEngine 的记忆授权放行 ------------
  const declaresMemory = declaration.memoryDerived === true
    || hasMemorySource(declaration.sources)
    || declaredRefs.some(isMemoryRef);
  if (declaresMemory || memoryDerived || foundMemory.length > 0) {
    if (grant?.allowMemory !== true) {
      throw new OutboundDenied(OUTBOUND_DENIED_MEMORY, {
        reason: '本次载荷含记忆派生内容，但没有记忆授权（useMemory=false / 场景策略关闭 / 无 ContextEngine 授权）。',
        channel: declaration.channel,
        requestId: grant?.requestId ?? null,
        // 只给结构化判据，不含任何个人内容。
        declaresMemory,
        declaredSources: declaration.sources,
        declaredMemoryDerived: declaration.memoryDerived === true,
        decidedBy: memoryDerived || foundMemory.length > 0 ? 'payload-scan' : 'declaration',
        markers,
        memoryRefs: unique([...foundMemory, ...declaredRefs.filter(isMemoryRef)]),
      });
    }
  }

  // ---- 载荷里的引用必须被声明 ----------------------------------------------
  const unaccounted = foundRefs.filter((ref) => !declaredRefs.includes(ref));
  if (unaccounted.length > 0) {
    throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
      reason: '实际载荷中的来源引用未出现在 declaration.refs 中（声明与实际发送不一致）。',
      channel: declaration.channel,
      unaccounted,
    });
  }

  // ---- 声明里声明的来源必须真的被授权（M-4 / R2：默认拒绝）-------------------
  // 以前这里是 `if (grant) { ...校验... } else if (memory) {...}`：没有 grant 就整段跳过，
  // 于是 record / resource / graph / topic_state 对「无授权通道」等于**声明即发**（M1）。
  // 现在：无 grant 时只有 GRANTLESS_DECLARATION_ALLOWLIST 里显式登记的「通道+来源」放行，
  // 之外一律拒绝。记忆仍由上面的 allowMemory 闸门单独把关（且这里不登记 memory）。
  const grantlessAllowed: readonly OutboundSource[] | null = grant
    ? null
    : (GRANTLESS_DECLARATION_ALLOWLIST[declaration.channel] ?? []);
  for (const source of declaration.sources) {
    if (source === 'memory') continue; // 记忆由上面的 allowMemory 闸门单独把关（不满足已抛错）
    if (source === 'user_input') continue; // 用户本轮自己的输入不需要来源授权
    if (grant) {
      if (source === 'conversation' || source === 'history') continue;
      const allowed = source === 'topic_state'
        ? grant.allowTopicState || grant.allowRecords
        : source === 'explicit'
          ? grant.allowExplicit
          : grant.allowedSources.includes(source);
      if (!allowed) {
        throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
          reason: `声明了本次未授权的来源 ${source}。`,
          channel: declaration.channel, requestId: grant.requestId,
        });
      }
      continue;
    }
    if (!(grantlessAllowed ?? []).includes(source)) {
      throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
        reason: `通道 ${declaration.channel} 未携带出站授权（grant），不得声明来源 ${source}。`,
        channel: declaration.channel,
        source,
        grant: 'missing',
        hint: '该通道须用 grantFor()/grantForScene() 生成真实 grant 后传入；'
          + '确认暂不改动的通道须逐条登记到 outboundGuard.GRANTLESS_DECLARATION_ALLOWLIST（MEMORY-002 待收紧项）。',
      });
    }
  }

  const ledger = attestation.ledger ?? null;

  // ---- 没有 ledger（非个人上下文链路）：用声明造一份可核对的账本 -----------
  if (!ledger) {
    return {
      sentRefs: declaredRefs,
      withheld: [],
      memorySent: declaredRefs.some(isMemoryRef),
      scene: declaration.channel,
      allowMemory: false,
    };
  }

  const sentRefs = unique(ledger.sentRefs ?? []);

  // ---- grant 自身必须自洽 --------------------------------------------------
  if (grant) {
    if (grant.allowMemory === false && (grant.memoryRefs?.length ?? 0) > 0) {
      throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
        reason: 'grant.allowMemory=false 却声明了 memoryRefs。',
        requestId: grant.requestId, memoryRefs: grant.memoryRefs,
      });
    }
    if (ledger.scene !== grant.scene) {
      throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
        reason: 'ledger.scene 与 grant.scene 不一致。', grant: grant.scene, ledger: ledger.scene,
      });
    }
    if (ledger.allowMemory !== grant.allowMemory) {
      throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
        reason: 'ledger.allowMemory 与 grant.allowMemory 不一致。',
        grant: grant.allowMemory, ledger: ledger.allowMemory,
      });
    }
    const ledgerMemoryRefs = sentRefs.filter(isMemoryRef);
    if (ledgerMemoryRefs.length > 0 && !grant.allowMemory) {
      throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
        reason: 'grant.allowMemory=false，但 ledger.sentRefs 含记忆引用。',
        requestId: grant.requestId, memoryRefs: ledgerMemoryRefs,
      });
    }
    // 账本里的引用与声明里的引用（含来源登记用的 sourceRef）都必须被授权。
    for (const ref of unique([...sentRefs, ...declaredRefs])) {
      const source = sourceOfRef(ref);
      if (!source) continue;
      const allowed = source === 'topic_state'
        ? grant.allowedSources.includes('topic_state') || grant.allowedSources.includes('record')
        : grant.allowedSources.includes(source);
      // 用户显式选择的业务实体（records / resources / topic）不受场景来源开关限制；
      // 记忆不在此列——memory 由上面的 allowMemory 规则单独把关。
      if (!allowed && !(grant.allowExplicit && source !== 'memory')) {
        throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
          reason: `出站引用含未授权来源 ${source}。`, requestId: grant.requestId, ref,
        });
      }
    }
  }

  // ---- ledger 与声明、与实际载荷必须一致 ----------------------------------
  if (ledger.memorySent !== sentRefs.some(isMemoryRef)) {
    throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
      reason: 'ledger.memorySent 与 ledger.sentRefs 中的记忆引用不一致。',
      memorySent: ledger.memorySent, memoryRefs: sentRefs.filter(isMemoryRef),
    });
  }
  const sentNotInPayload = sentRefs.filter((ref) => !foundRefs.includes(ref));
  if (sentNotInPayload.length > 0 && declaration.refs === undefined) {
    // 声明没写 refs 就要求「账本 ⊆ 载荷」；写了 refs 则以 refs 为准（有些载荷只用摘要不用 ref）。
    throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
      reason: 'ledger.sentRefs 含实际载荷里没有的引用（账本与实际发送不一致）。',
      channel: declaration.channel, sentNotInPayload,
    });
  }
  // 载荷里作为「条目」出现的引用必须在账本里：账本不能比实际发送少（漏报）。
  const itemsNotInLedger = foundItemRefs.filter((ref) => !sentRefs.includes(ref));
  if (itemsNotInLedger.length > 0) {
    throw new OutboundDenied(OUTBOUND_DENIED_VIOLATION, {
      reason: '实际载荷里的来源条目没有出现在 ledger.sentRefs 中（账本少记了实际发送）。',
      channel: declaration.channel, itemsNotInLedger,
    });
  }

  return ledger;
}

// ---- 发送时授权复检（M-1 / R1）-----------------------------------------------

/** 场景名是否合法（用于复用 `grant.scene`，不给非法值编造策略）。 */
const SCENES: readonly Scene[] = [
  'general', 'discussion', 'planning', 'scheduling', 'recall', 'topic_continue', 'review', 'knowledge_explore',
];

function asScene(value: string | null | undefined): Scene | null {
  return typeof value === 'string' && (SCENES as readonly string[]).includes(value) ? value as Scene : null;
}

/**
 * 发送时「当前授权」的注入输入。
 *
 * **本文件不读库**：`outboundGuard` 必须保持零 DB 依赖（这是它能被纯逻辑单测的前提）。
 * 当前授权由调用方（`aiProvider.guardOutbound`）在**真正发请求之前**同步读出后注入；
 * 读不到时如实回报 `readable:false`，不猜、也不悄悄放行。
 */
export type SendTimeAuth = {
  /** 当前全局长期记忆开关（服务端持久化值）。 */
  longTermMemoryEnabled: boolean;
  /** false = 读不到当前设置（此时含记忆的载荷按最严拒绝）。 */
  readable?: boolean;
  /** 当前本轮请求的记忆开关；缺省表示不参与判定。 */
  useMemory?: boolean;
  /** 当前场景；缺省沿用 `attestation.grant.scene`。 */
  scene?: Scene;
  topicId?: string | null;
};

export type SendTimeRecheck = {
  /** 是否真的做了复检（未注入 / 注入返回 null → false = 保持既有行为）。 */
  rechecked: boolean;
  current: {
    allowMemory: boolean | null;
    scene: string | null;
    longTermMemoryEnabled: boolean | null;
    readable: boolean;
  };
  /** 本次载荷里**实际**出现的来源证据（重新扫描，不复用入口时的声明/快照）。 */
  evidence: {
    personal: boolean;
    memoryDerived: boolean;
    refs: string[];
    memoryRefs: string[];
    markers: string[];
  };
};

/** 把 prompt + system 两个字节串的扫描结果合并（与 `assertOutboundGrant` 同源）。 */
function scanPayloadEvidence(prompt: string, system?: string): SendTimeRecheck['evidence'] {
  const promptEvidence = inspectOutboundPayload(prompt);
  const systemEvidence = system ? inspectOutboundPayload(system) : emptyEvidence();
  return {
    personal: promptEvidence.personal || systemEvidence.personal,
    memoryDerived: promptEvidence.memoryDerived || systemEvidence.memoryDerived,
    refs: unique([...promptEvidence.refs, ...systemEvidence.refs]),
    memoryRefs: unique([...promptEvidence.memoryRefs, ...systemEvidence.memoryRefs]),
    markers: unique([...promptEvidence.markers, ...systemEvidence.markers]),
  };
}

/**
 * **发送时授权复检**（M-1 / R1）：在真正发请求之前，用「当前」授权重新判定一次，
 * 而不是复用装配时（`buildContext` / `declareOutbound`）的快照。
 *
 * 判定输入（与任务书 §M-1 对齐）：
 *  1. 当前 `longTermMemoryEnabled`（全局闸门，注入）；
 *  2. 当前 `useMemory`（本轮请求开关，注入；缺省不参与）；
 *  3. 当前场景策略（注入 scene 后由 `resolvePolicy` 纯逻辑求值，缺省沿用 grant.scene）；
 *  4. 本轮 payload 里**实际出现**的来源 ref（重新扫描 prompt + system）。
 *
 * 规则：
 *  - 载荷/声明里确实有记忆派生内容，而当前授权不允许记忆 → 抛
 *    `OutboundDenied(OUTBOUND_DENIED_MEMORY)`；
 *  - 签发时 `grant.allowMemory === true` 而此刻已被撤销 → 同样拒绝（读得到当前设置时才下此结论）；
 *  - 读不到当前设置（`readable:false`）时：含记忆的载荷照样拒绝（按最严），
 *    不含记忆的载荷放行（避免把运行时打挂）。
 *
 * **未注入 `currentAuth` 时保持既有行为（fail-open）**：这是待收紧项，登记为 MEMORY-002
 * （收紧后应在所有通道强制注入，并在读不到设置时一律拒绝）。
 *
 * @throws OutboundDenied status=500（outbound_memory_denied）
 */
export function recheckGrantAtSend(input: {
  prompt: string;
  system?: string;
  outbound?: OutboundAttestation | null | undefined;
  currentAuth?: (() => SendTimeAuth | null) | null;
}): SendTimeRecheck {
  const evidence = scanPayloadEvidence(input.prompt, input.system);
  const attestation = input.outbound ?? null;
  const declaration = attestation?.declaration ?? null;
  const declaredRefs = unique(declaration?.refs ?? []);
  const grantScene = attestation?.grant?.scene ?? null;

  const auth = input.currentAuth ? input.currentAuth() : null;
  if (!auth) {
    // 未注入：不再判定（保持既有行为）。见上方 MEMORY-002 说明。
    return {
      rechecked: false,
      current: { allowMemory: null, scene: grantScene, longTermMemoryEnabled: null, readable: false },
      evidence,
    };
  }

  const readable = auth.readable !== false;
  const scene = auth.scene ?? asScene(grantScene);
  const sceneAllowMemory = scene
    ? resolvePolicy({ scene, topicId: auth.topicId ?? null }).sources.memory.enabled
    : true; // 场景未知：不编造策略，只让全局与请求两闸生效
  const allowMemoryNow = readable
    && auth.longTermMemoryEnabled
    && auth.useMemory !== false
    && sceneAllowMemory;

  const declaresMemory = declaration?.memoryDerived === true
    || hasMemorySource(declaration?.sources)
    || declaredRefs.some(isMemoryRef);
  const memoryRefs = unique([...evidence.memoryRefs, ...declaredRefs.filter(isMemoryRef)]);
  const carriesMemory = evidence.memoryDerived || memoryRefs.length > 0 || declaresMemory;

  const outcome: SendTimeRecheck = {
    rechecked: true,
    current: { allowMemory: allowMemoryNow, scene, longTermMemoryEnabled: auth.longTermMemoryEnabled, readable },
    evidence,
  };

  const details = {
    decidedBy: 'send-time-recheck',
    channel: declaration?.channel ?? null,
    requestId: attestation?.grant?.requestId ?? null,
    scene,
    longTermMemoryEnabled: auth.longTermMemoryEnabled,
    readable,
    markers: evidence.markers,
    memoryRefs,
  };

  if (carriesMemory && !allowMemoryNow) {
    throw new OutboundDenied(OUTBOUND_DENIED_MEMORY, {
      reason: readable
        ? '发送时复检：当前授权已不允许发送记忆派生内容（全局开关 / 请求开关 / 场景策略在装配之后发生变化）。'
        : '发送时复检：读不到当前长期记忆设置，含记忆派生内容的载荷按最严拒绝。',
      ...details,
    });
  }

  // 签发时曾经授权记忆、此刻已撤销 → 整包不发（只读得到当前设置时才下这个结论）。
  if (readable && attestation?.grant?.allowMemory === true && !allowMemoryNow) {
    throw new OutboundDenied(OUTBOUND_DENIED_MEMORY, {
      reason: '发送时复检：签发时允许记忆的授权此刻已被撤销（全局 / 请求 / 场景任一闸门关闭）。',
      ...details,
    });
  }

  return outcome;
}

// ---- 出站侧「候选 / 已发送 / 已引用」判定（M-3 / R-03 出站侧）----------------

/**
 * 引用的四态。**`unknown` 与 `none` 不是一回事**：
 *  - `none`：确实拿到了模型的引用信息，且它没有承认任何来源；
 *  - `unknown`：**根本没拿到**引用信息（`citedRefs === null/undefined`）——
 *    不得记成「未引用 / 0 条引用」，否则就是把「不知道」说成「确定没有」。
 */
export type CitationState = 'none' | 'unknown' | 'cited' | 'partially_cited';

export type CitationJudgement = {
  state: CitationState;
  /** 本次**确认已发送**的引用（只来自账本；候选一个都不算）。 */
  sent: string[];
  /** 模型给出、且确实发送过的引用（只有这些可以说成「已引用」）。 */
  cited: string[];
  /** 模型声称引用、但并没有发送过的引用 → 一律丢弃，不得展示成来源。 */
  rejected: string[];
  reason: string;
};

/**
 * 出站侧引用三/四态判定（`contextEngine.contextDisclosure` 的等价物，本侧只做判定不做 UI）。
 *
 * 语义断言（与测试一一对应）：
 *  1. **候选不得被说成已发送**：`sent` 只取自账本 `ledger.sentRefs`；没有账本 = 空。
 *  2. **已发送不得被说成已引用**：`cited` 只取自模型给出的引用；没给就是 `unknown`。
 */
export function citationStateOf(input: {
  sentRefs?: readonly string[] | null;
  citedRefs?: readonly string[] | null;
}): CitationJudgement {
  const sent = unique([...(input.sentRefs ?? [])]);
  if (input.citedRefs === null || input.citedRefs === undefined) {
    return { state: 'unknown', sent, cited: [], rejected: [], reason: 'model_did_not_report_citations' };
  }
  const claimed = unique([...input.citedRefs]);
  const cited = claimed.filter((ref) => sent.includes(ref));
  const rejected = claimed.filter((ref) => !sent.includes(ref));
  if (claimed.length === 0) {
    return { state: 'none', sent, cited, rejected, reason: 'model_reported_no_citations' };
  }
  if (cited.length === 0) {
    return { state: 'none', sent, cited, rejected, reason: 'all_claimed_citations_not_sent' };
  }
  if (cited.length === claimed.length) {
    return { state: 'cited', sent, cited, rejected, reason: 'all_claimed_citations_sent' };
  }
  return { state: 'partially_cited', sent, cited, rejected, reason: 'part_of_claimed_citations_sent' };
}

/** 一次出站「到底发了没有」的三态（`not_attempted` 才能说「一个字节都没出去」）。 */
export type OutboundDeliveryState = 'not_attempted' | 'uncertain' | 'sent';

export type OutboundDisclosureState = {
  delivery: OutboundDeliveryState;
  /** 检索到/用户点选的候选（**不等于**已发送）。 */
  candidates: string[];
  /** 确认已发送（只来自账本）。 */
  sent: string[];
  cited: string[];
  rejectedCitations: string[];
  citation: CitationState;
  reason: string;
};

/**
 * 「候选 / 实际发送 / 实际引用」三态的**出站侧**判定。
 *
 * - `denied`：出站门禁在发送前拒绝 → `not_attempted`，`sent` 必须为空；
 * - 没有账本：无法确认远端是否收到 → `uncertain`（**不得**声称零外发）；
 * - 有账本：`sent = ledger.sentRefs`，并据此判引用态（`citedRefs` 缺省 = `unknown`）。
 */
export function disclosureStateOf(input: {
  candidateRefs?: readonly string[] | null;
  ledger?: OutboundLedger | null;
  citedRefs?: readonly string[] | null;
  denied?: boolean;
}): OutboundDisclosureState {
  const candidates = unique([...(input.candidateRefs ?? [])]);
  if (input.denied === true) {
    return {
      delivery: 'not_attempted', candidates, sent: [], cited: [], rejectedCitations: [],
      citation: 'unknown', reason: 'outbound_denied_before_send',
    };
  }
  if (!input.ledger) {
    return {
      delivery: 'uncertain', candidates, sent: [], cited: [], rejectedCitations: [],
      citation: 'unknown', reason: 'no_ledger_cannot_confirm_delivery',
    };
  }
  const sent = unique([...(input.ledger.sentRefs ?? [])]);
  const judgement = citationStateOf({ sentRefs: sent, citedRefs: input.citedRefs });
  return {
    delivery: 'sent',
    candidates,
    sent,
    cited: judgement.cited,
    rejectedCitations: judgement.rejected,
    citation: judgement.state,
    reason: judgement.reason,
  };
}

/** 出站审计日志：只写场景、计数与引用，不写个人内容。 */
export function logOutbound(
  channel: string,
  ledger: OutboundLedger | null,
  extra: Record<string, unknown> = {},
): void {
  const line = {
    at: new Date().toISOString(),
    channel,
    scene: ledger?.scene ?? null,
    allowMemory: ledger?.allowMemory ?? null,
    memorySent: ledger?.memorySent ?? null,
    sentRefs: ledger?.sentRefs.length ?? 0,
    withheld: ledger?.withheld.length ?? 0,
    ...extra,
  };
  console.error(`[outbound] ${describe(line)}`);
}

/** 出站拒绝日志（拒绝原因 + 结构标记，不含内容）。 */
export function logOutboundDenied(channel: string, error: OutboundDenied, extra: Record<string, unknown> = {}): void {
  console.error(`[outbound] ${describe({
    at: new Date().toISOString(),
    channel,
    denied: error.error,
    ...extra,
    ...error.details,
  })}`);
}
