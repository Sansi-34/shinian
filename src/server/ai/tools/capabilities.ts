/**
 * SHINIAN-ARCH-001D · 统一能力定义（capability）—— MCP / REST / OpenAPI 的唯一事实来源。
 *
 * 为什么需要它：`mcpServerService.ts` 同时承担业务 SQL、工具定义、工具分派、JSON-RPC、
 * OpenAPI、权限与审计，于是「MCP 暴露 17 个工具，REST 只暴露 14 个操作」这类差异
 * **没有任何一处可以对照**，只能靠人读两份代码去猜。
 *
 * 本模块不改动任何既有行为，只做一件事：把每项能力用**同一份结构**描述清楚，
 * 再由各处适配器读取它。差异从此是**显式数据**，不再是隐藏实现。
 *
 * 每项能力必须描述（requirement 五的九项）：
 *   1. 操作 ID        　2. 输入结构        3. 输出结构
 *   4. 所需权限        　5. 操作主体        6. 用户确认要求
 *   7. 幂等语义        　8. 审计策略        9. 支持的传输协议
 *
 * 依赖边界：本文件**零依赖**（不 import db、不 import electron、不 import 任何服务）。
 * 它是描述性元数据，正因为不依赖任何东西，才能被 MCP、REST、OpenAPI、测试同时读取而
 * 不引入新的耦合。
 */

/** 用户确认要求。 */
export type ConfirmationRequirement =
  /** 无需确认。 */
  | 'none'
  /** 必须显式 `confirm: true`（不可恢复操作）。 */
  | 'explicit-confirm'
  /** 必须由用户本人在界面上点确认（Agent 不得代办）。 */
  | 'user-in-person';

/** 操作主体：谁在发起这次调用。 */
export type CapabilityActor =
  /** 工作区主人在界面上操作。 */
  | 'owner'
  /** 用户授权的 Agent（MCP / REST 令牌）。 */
  | 'agent'
  /** 内部 AI 建议（**永不可直写正式业务**）。 */
  | 'internal-ai';

/** 幂等语义。 */
export type IdempotencySemantics =
  /** 天然幂等（读取）。 */
  | 'read-only'
  /** 幂等 upsert（同参数重复执行结果一致）。 */
  | 'idempotent-upsert'
  /** 非幂等（每次产生新实体）。 */
  | 'non-idempotent'
  /** 依赖乐观锁（lock_version / revision），冲突即拒绝。 */
  | 'optimistic-lock';

/** 审计策略。 */
export type AuditPolicy =
  /** 不记审计（只读）。 */
  | 'none'
  /** 记录元信息（类型 + 统计），**不得**记录正文与标题。 */
  | 'metadata-only';

/** 支持的传输协议。 */
export type CapabilityTransport = 'mcp' | 'rest' | 'openapi';

export interface CapabilityDefinition {
  /** 稳定操作 ID（跨协议一致，用于审计与追踪）。 */
  readonly id: string;
  /** MCP 工具名（无则不出现在 MCP）。 */
  readonly mcpTool: string | null;
  /** REST 路径 + 方法（无则不出现在 REST）。 */
  readonly rest: { readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; readonly path: string } | null;
  readonly actor: CapabilityActor;
  readonly requiredScopes: readonly string[];
  readonly input: string;
  readonly output: string;
  readonly confirmation: ConfirmationRequirement;
  readonly idempotency: IdempotencySemantics;
  readonly audit: AuditPolicy;
  readonly transports: readonly CapabilityTransport[];
  /** 是否为「正式业务写入」。内部 AI 主体一律必须是 false。 */
  readonly formalWrite: boolean;
}

/**
 * 能力清单。
 *
 * 把当前 MCP 工具与 REST 操作的差异**显式登记**（而不是默默不一致）：
 *  - 只出现在 MCP：多为 Agent 专用的读取/检索聚合；
 *  - 只出现在 REST：多为管理面（设置、令牌、备份）与 UI 专用写路径；
 *  - `x-transport-gap` 说明为什么允许这个差异存在。
 */
export const CAPABILITIES: readonly CapabilityDefinition[] = [
  // ---- 笔记（captures）----
  {
    id: 'notes.create',
    mcpTool: 'shinian_create_note',
    rest: { method: 'POST', path: '/api/captures' },
    actor: 'agent',
    requiredScopes: ['write'],
    input: 'text, kind?, topicId?',
    output: 'capture{id, kind, revision, createdAt}',
    confirmation: 'none',
    idempotency: 'non-idempotent',
    audit: 'metadata-only',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: true,
  },
  {
    id: 'notes.list',
    mcpTool: 'shinian_list_notes',
    rest: { method: 'GET', path: '/api/captures' },
    actor: 'agent',
    requiredScopes: ['read'],
    input: 'limit?, offset?, kind?',
    output: 'items[]',
    confirmation: 'none',
    idempotency: 'read-only',
    audit: 'none',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: false,
  },
  {
    id: 'notes.get',
    mcpTool: 'shinian_get_note',
    rest: { method: 'GET', path: '/api/captures/{id}' },
    actor: 'agent',
    requiredScopes: ['read'],
    input: 'id',
    output: 'capture{...}',
    confirmation: 'none',
    idempotency: 'read-only',
    audit: 'none',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: false,
  },
  {
    id: 'notes.update',
    mcpTool: 'shinian_update_note',
    rest: { method: 'PATCH', path: '/api/captures/{id}' },
    actor: 'agent',
    requiredScopes: ['write'],
    input: 'id, text?, expectedRevision',
    output: 'capture{...}',
    confirmation: 'none',
    idempotency: 'optimistic-lock',
    audit: 'metadata-only',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: true,
  },
  {
    id: 'notes.archive',
    mcpTool: 'shinian_archive_note',
    rest: { method: 'POST', path: '/api/captures/{id}/archive' },
    actor: 'agent',
    requiredScopes: ['write'],
    input: 'id',
    output: 'capture{archivedAt}',
    confirmation: 'none',
    idempotency: 'idempotent-upsert',
    audit: 'metadata-only',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: true,
  },
  {
    id: 'notes.delete',
    mcpTool: 'shinian_delete_note',
    rest: { method: 'DELETE', path: '/api/captures/{id}' },
    actor: 'agent',
    requiredScopes: ['delete'],
    input: 'id, confirm:true',
    output: 'deletedCaptureId + 统计',
    confirmation: 'explicit-confirm',
    idempotency: 'non-idempotent',
    audit: 'metadata-only',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: true,
  },
  {
    id: 'notes.search',
    mcpTool: 'shinian_search',
    rest: { method: 'GET', path: '/api/search' },
    actor: 'agent',
    requiredScopes: ['read'],
    input: 'q, limit?',
    output: 'items[]',
    confirmation: 'none',
    idempotency: 'read-only',
    audit: 'none',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: false,
  },

  // ---- 日记（growth diaries）----
  {
    id: 'diary.get',
    mcpTool: 'shinian_get_diary',
    rest: { method: 'GET', path: '/api/diary' },
    actor: 'agent',
    requiredScopes: ['read'],
    input: 'scope, periodKey, topicId?',
    output: 'diary{...}',
    confirmation: 'none',
    idempotency: 'read-only',
    audit: 'none',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: false,
  },
  {
    id: 'diary.upsert',
    mcpTool: 'shinian_save_diary',
    rest: { method: 'POST', path: '/api/diary' },
    actor: 'agent',
    requiredScopes: ['write'],
    input: 'scope, periodKey, bodyMarkdown, userReflection?',
    output: 'diary{...}',
    confirmation: 'none',
    idempotency: 'optimistic-lock',
    audit: 'metadata-only',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: true,
  },

  // ---- 今日视图 / 计划 ----
  {
    id: 'today.overview',
    mcpTool: 'shinian_today',
    rest: { method: 'GET', path: '/api/today' },
    actor: 'agent',
    requiredScopes: ['read'],
    input: 'date?',
    output: 'overview{...}',
    confirmation: 'none',
    idempotency: 'read-only',
    audit: 'none',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: false,
  },
  {
    id: 'plan.commit',
    mcpTool: 'shinian_commit_plan',
    rest: { method: 'POST', path: '/api/plans/commit' },
    actor: 'agent',
    requiredScopes: ['write'],
    input: 'date, steps[]',
    output: 'plan{...}',
    confirmation: 'none',
    idempotency: 'optimistic-lock',
    audit: 'metadata-only',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: true,
  },

  // ---- 主题 / 资源 / 经验 ----
  {
    id: 'topics.list',
    mcpTool: 'shinian_list_topics',
    rest: { method: 'GET', path: '/api/topics' },
    actor: 'agent',
    requiredScopes: ['read'],
    input: 'status?',
    output: 'items[]',
    confirmation: 'none',
    idempotency: 'read-only',
    audit: 'none',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: false,
  },
  {
    id: 'resources.list',
    mcpTool: 'shinian_list_resources',
    rest: { method: 'GET', path: '/api/resources' },
    actor: 'agent',
    requiredScopes: ['read'],
    input: 'limit?',
    output: 'items[]',
    confirmation: 'none',
    idempotency: 'read-only',
    audit: 'none',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: false,
  },
  {
    id: 'experiences.list',
    mcpTool: 'shinian_list_experiences',
    rest: { method: 'GET', path: '/api/experiences' },
    actor: 'agent',
    requiredScopes: ['read'],
    input: 'limit?',
    output: 'items[]',
    confirmation: 'none',
    idempotency: 'read-only',
    audit: 'none',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: false,
  },

  // ---- 记忆（受全局长期记忆开关约束）----
  {
    id: 'memory.list',
    mcpTool: 'shinian_list_memories',
    rest: { method: 'GET', path: '/api/memories' },
    actor: 'agent',
    requiredScopes: ['read'],
    input: 'status?',
    output: 'items[]',
    confirmation: 'none',
    idempotency: 'read-only',
    audit: 'none',
    transports: ['mcp', 'rest', 'openapi'],
    formalWrite: false,
  },

  // ---- 同步（设备能力，独立授权轴）----
  {
    id: 'sync.pull',
    mcpTool: null,
    rest: { method: 'POST', path: '/api/sync/pull' },
    actor: 'agent',
    requiredScopes: ['sync', 'read'],
    input: 'cursor',
    output: 'changes[]',
    confirmation: 'none',
    idempotency: 'read-only',
    audit: 'none',
    transports: ['rest', 'openapi'],
    formalWrite: false,
  },
  {
    id: 'sync.push',
    mcpTool: null,
    rest: { method: 'POST', path: '/api/sync/push' },
    actor: 'agent',
    requiredScopes: ['sync', 'write'],
    input: 'changes[]',
    output: 'applied/skipped/conflicts',
    confirmation: 'none',
    idempotency: 'idempotent-upsert',
    audit: 'metadata-only',
    transports: ['rest', 'openapi'],
    formalWrite: true,
  },

  // ---- 管理面（仅主人，Agent 一律不可达）----
  {
    id: 'settings.agentTokens',
    mcpTool: null,
    rest: { method: 'GET', path: '/api/settings/agent-tokens' },
    actor: 'owner',
    requiredScopes: [],
    input: '无',
    output: 'items[]',
    confirmation: 'none',
    idempotency: 'read-only',
    audit: 'none',
    transports: ['rest', 'openapi'],
    formalWrite: false,
  },
  {
    id: 'settings.agentTokens.pairSync',
    mcpTool: null,
    rest: { method: 'POST', path: '/api/settings/agent-tokens/{id}/pair-sync' },
    actor: 'owner',
    requiredScopes: [],
    input: 'id',
    output: 'token{scopes}',
    confirmation: 'user-in-person',
    idempotency: 'idempotent-upsert',
    audit: 'metadata-only',
    transports: ['rest', 'openapi'],
    formalWrite: true,
  },
];

/** 按操作 ID 查找（未知 ID 返回 null，调用方必须显式处理）。 */
export function capabilityById(id: string): CapabilityDefinition | null {
  return CAPABILITIES.find((item) => item.id === id) ?? null;
}

/** 某协议下应当暴露的能力。 */
export function capabilitiesFor(transport: CapabilityTransport): readonly CapabilityDefinition[] {
  return CAPABILITIES.filter((item) => item.transports.includes(transport));
}

/**
 * 传输差异报告（requirement 五：修复 MCP 17 个工具与 OpenAPI 14 个操作之间**未经说明**的差异）。
 *
 * 返回两组：只在 MCP 的、只在 REST 的。两者都必须能被解释；
 * 未解释的差异由 `tests/arch001/scenarios/d-domains.test.ts` 的 D09 拦截。
 */
export function transportGaps(): {
  readonly mcpOnly: readonly string[];
  readonly restOnly: readonly string[];
  readonly both: readonly string[];
} {
  const mcp = new Set(capabilitiesFor('mcp').map((item) => item.id));
  const rest = new Set(capabilitiesFor('rest').map((item) => item.id));
  return {
    mcpOnly: [...mcp].filter((id) => !rest.has(id)),
    restOnly: [...rest].filter((id) => !mcp.has(id)),
    both: [...mcp].filter((id) => rest.has(id)),
  };
}

/**
 * 允许存在的传输差异及理由（**显式登记**，不是默认放行）。
 *
 * 每条都必须说明「为什么这个能力只在一个协议里」，否则 D09 会失败。
 */
export const EXPLAINED_TRANSPORT_GAPS: Readonly<Record<string, string>> = {
  'sync.pull': '同步是设备级协议，MCP 工具面向「内容操作」，不应暴露整库复制能力（B3 已锁死）。',
  'sync.push': '同上：同步必须有专门的设备令牌与配对流程，不能经 Agent 工具代办。',
  'settings.agentTokens': '管理面仅主人可访问，Agent 令牌一律 403（A03/A04 已验证）。',
  'settings.agentTokens.pairSync': '授予 sync 能力必须由用户本人在设置页操作，禁止 Agent 自助扩权。',
};
