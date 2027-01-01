/**
 * 工具执行授权策略（TASK-009C-01 / P0-03）。
 *
 * 为什么单独成文件：工具的「发现」与「执行」是两件事。
 * 审计结论（AUDIT-009B §9 / §12「工具执行」/ §16 P0-03）是：Server 启用、工具启用、
 * 本轮 useMcp 三层选择都没有变成最终执行器可校验的权限，发现成功被当成了允许执行。
 *
 * 本文件负责三件事（第一步 + 第二步）：
 *  1. `mcpExecutionEnabled()` / `mcpWriteExecutionEnabled()`：服务端总闸门，
 *     默认**关闭**第三方 MCP 执行，写入类执行再单独一道闸门。
 *     它们是后端的硬边界，不依赖前端隐藏按钮，也不听模型的话。
 *  2. `issueToolAuthorization()`：由服务端在**本轮请求开始时**签发一份授权对象，
 *     把这一轮的权限一次绑定清楚：
 *       请求 requestId / 用户 accountId / 流程 flow / 工具 id 集合 allowedToolIds /
 *       来源 allowedSources / 风险上限 maxRiskLevel / 数据范围 dataScope /
 *       参数限制 argumentLimits / 次数上限 maxCalls / 有效期 issuedAt–expiresAt /
 *       以及外部工具两道闸门的结论 allowMcp、allowMcpWrite（记忆开关 memoryAccess）；
 *       TASK-009C-01D 起再加三项：本轮**有效场景** `scene`（+ `sceneSource`）、
 *       本轮允许出站的数据类别 `allowedCategories`、签发时的全局记忆版本 `memoryEpoch`。
 *     集合由服务端生成，调用方只能收窄（与服务端目录取交集），不能扩权。
 *  3. `checkToolAuthorization()`：执行器每次执行前重新核对的唯一判定函数。
 *     模型给出的工具名与参数不是权限证明；工具结果也不能授权新工具。
 *
 * TASK-009C-01D 任务 B（动态撤权）：授权对象是**签发时的快照**，但记忆这类
 * 「用户随时可关」的全局设置不能只认快照。因此本文件另外提供
 * `memoryAuthorizationState()` / `memoryAuthorizationNow()`：**每次都重新读当前全局值**
 * （复用 `longTermMemoryEnabled()` / `effectiveMemoryAllowed()`），
 * `memoryEpoch` 只用来发现「签发后设置变过」。四个实际边界分别落在
 * toolRegistry（查库前）、toolExecutor（执行工具前）、agentLoop（发送前 / 回灌前）。
 *
 * 判定顺序写死，避免「先判什么」随实现漂移：
 *   缺失 → tool_authorization_missing
 *   过期 → tool_authorization_expired
 *   不在集合 → tool_not_authorized
 *   来源不允许 → tool_source_not_authorized
 *   mcp.* 但 allowMcp=false → mcp_execution_disabled
 *   internal.search_memories 但 memoryAccess=false → memory_access_denied
 *   风险等级超过本轮上限 → tool_risk_not_authorized
 * 其余执行端复核（数据类别 → 记忆租约 → 启用状态、写策略、数据范围、参数、预算）
 * 在 toolExecutor 内按序进行。
 *
 * 注：本文件与 toolExecutor 互相引用（这里要读「当前可执行目录」的唯一来源
 * `availableTools()`）。两个模块的顶层代码都不读取对方的绑定，只在函数内调用，
 * 因此这个环在 ESM 下是安全的；这是刻意取舍——宁可有一个可解释的小环，
 * 也不要让「授权目录」与「可发现目录」各写一份 SQL 而慢慢漂移。
 */
import { randomUUID } from 'node:crypto';
import { sqlite } from '../db/db';
import { resolvePolicy, type Scene } from './contextPolicy';
import { effectiveMemoryAllowed, longTermMemoryEnabled, LONG_TERM_MEMORY_KEY } from './workspaceSettings';
import { toolCatalogEntries } from './ai/tools/toolCatalog';
import type { DataCategory, RiskLevel } from './toolRegistry';

/** 显式打开第三方 MCP 工具**执行**的环境变量；只有精确等于 1 才允许。 */
export const MCP_EXECUTION_SWITCH = 'SHINIAN_ALLOW_MCP_EXECUTION';
/**
 * 显式接受「第三方工具的写入属性无法核验」的环境变量；只有精确等于 1 才允许。
 * V1 默认关闭：外部工具的自述只读属性不作为权限依据（见 B 段注释）。
 */
export const MCP_WRITE_SWITCH = 'SHINIAN_ALLOW_MCP_WRITE_EXECUTION';

/** 外部工具被服务端拒绝执行时对外暴露的错误码。 */
export const MCP_EXECUTION_DISABLED_CODE = 'mcp_execution_disabled';
/** 外部工具属于「未经核验的第三方写操作」，本版不开放。 */
export const MCP_WRITE_NOT_VERIFIED_CODE = 'mcp_external_write_unverified';

/** 授权缺失（旧调用链没传授权时也走这里）。 */
export const TOOL_AUTH_MISSING_CODE = 'tool_authorization_missing';
/** 授权已过期。 */
export const TOOL_AUTH_EXPIRED_CODE = 'tool_authorization_expired';
/** 工具不在本轮允许集合内。 */
export const TOOL_NOT_AUTHORIZED_CODE = 'tool_not_authorized';
/** 授权与当前账号不匹配（跨账号复用授权）。 */
export const TOOL_AUTH_ACCOUNT_MISMATCH_CODE = 'tool_authorization_account_mismatch';
/** 工具来源不在本轮允许的来源内。 */
export const TOOL_SOURCE_NOT_AUTHORIZED_CODE = 'tool_source_not_authorized';
/** 工具风险等级超过本轮允许的上限。 */
export const TOOL_RISK_NOT_AUTHORIZED_CODE = 'tool_risk_not_authorized';
/** 本轮不允许读取长期记忆（配合 P0-01）。 */
export const MEMORY_ACCESS_DENIED_CODE = 'memory_access_denied';
/** 工具参数指向本轮数据范围之外的记录。 */
export const DATA_SCOPE_DENIED_CODE = 'data_scope_denied';

/** 读取长期记忆的工具 id（P0-01 的用户开关必须能覆盖到执行端）。 */
export const MEMORY_TOOL_IDS: readonly string[] = ['internal.search_memories'];

/** 外部 MCP 工具 id 前缀。 */
export const MCP_TOOL_PREFIX = 'mcp.';

/** 单轮授权默认有效期。 */
export const TOOL_AUTH_TTL_MS = 120_000;
/** 单轮授权有效期硬上限（再长就等于长期放行）。 */
export const TOOL_AUTH_MAX_TTL_MS = 600_000;
/** 单轮工具调用次数硬上限（与 TOOL_LIMITS.maxCallsPerRequest 一致）。 */
export const TOOL_AUTH_MAX_CALLS = 8;
/** 单轮参数体积硬上限（与 TOOL_LIMITS.maxArgumentBytes 一致）。 */
export const TOOL_AUTH_MAX_ARGUMENT_BYTES = 8_000;
/** 单轮返回体积硬上限（与 TOOL_LIMITS.maxResultChars 一致）。 */
export const TOOL_AUTH_MAX_RESULT_CHARS = 4_000;

/** 风险等级排序：数值越大越危险，执行端只允许 ≤ 本轮上限。 */
const RISK_RANK: Record<RiskLevel, number> = { L0: 0, L1: 1, L2: 2, L3: 3 };

/** 风险等级的可比数值；未知等级按最高风险处理（fail-closed）。 */
export function riskRank(level: RiskLevel | string | undefined): number {
  const rank = RISK_RANK[level as RiskLevel];
  return typeof rank === 'number' ? rank : RISK_RANK.L3;
}

/**
 * V1 发布策略：第三方 MCP 工具**默认不可执行**。
 *
 * 判定完全在服务端完成：即使前端传 `useMcp: true`、即使工具已启用、
 * 即使模型在提示词里要求调用，只要这里返回 false，执行器一律拒绝。
 */
export function mcpExecutionEnabled(): boolean {
  return (process.env[MCP_EXECUTION_SWITCH] ?? '').trim() === '1';
}

/**
 * 第三方工具的「写操作」闸门（默认关闭）。
 *
 * 为什么不看 Server 自述的 readOnly/annotations：
 *  - 外部 Server 的名称、描述、Schema、只读注解都由对方决定，本机无法核验；
 *  - 只读声明一旦被当成权限，恶意 Server 只要自称只读就能拿到执行权。
 * 因此本地策略是：**所有外部工具一律按「未经核验的写操作」对待**，
 * 执行要同时满足「执行闸门」与「写闸门」，两个都由运维在服务端显式打开。
 * 产品负责人与独立审计确认 V1 的第三方授权范围之前，生产默认保持关闭。
 */
export function mcpWriteExecutionEnabled(): boolean {
  return (process.env[MCP_WRITE_SWITCH] ?? '').trim() === '1';
}

/** 本轮请求的业务来源，仅用于审计与排障，不参与权限判定。 */
export type ToolFlow = 'companion' | 'agent' | 'other';

/** 工具来源。权限判定用；与「可被发现」正交。 */
export type ToolSource = 'internal' | 'mcp';

/**
 * 场景从哪来（TASK-009C-01D 任务 C）。
 *  - `explicit`：服务端调用点显式声明本轮有效场景（唯一「完整」形态）；
 *  - `flow-default`：`flow='agent'` 的原始工具接口没有场景概念，按「一次检索回合」固定 recall；
 *  - `flow-fallback`：无法确定真实场景时的保守回退——基础来源照 old 行为，
 *    但**不授予图谱**（图谱是最间接的派生来源，必须显式声明场景才能放开）。
 */
export type AuthorizationSceneSource = 'explicit' | 'flow-default' | 'flow-fallback';

/** 图谱类工具：图谱类别关闭时它们既不可用、也不会真的执行查询。 */
export const GRAPH_TOOL_IDS: readonly string[] = [
  'internal.search_knowledge', 'internal.get_related_knowledge',
];

/** 服务端签发的单轮工具授权。除 allowedToolIds 等数组外全部为标量，签发后冻结。 */
export type ToolAuthorization = {
  /** 本轮请求 id（服务端生成，便于把审计行与某一次请求对上）。 */
  requestId: string;
  /** 授权归属账号：执行器会与 ctx.accountId 比对。 */
  accountId: string;
  flow: ToolFlow;
  issuedAt: number;
  expiresAt: number;
  /** 本轮允许执行的工具全集（服务端生成，调用方只能收窄）。 */
  allowedToolIds: readonly string[];
  /** 本轮允许的工具来源（internal / mcp；闸门关闭时只可能有 internal）。 */
  allowedSources: readonly ToolSource[];
  /** 本轮允许的最高风险等级（L2/L3 目前从不注册，等于永不出现）。 */
  maxRiskLevel: RiskLevel;
  /** 本轮是否允许外部工具（= 执行闸门 && 用户显式 useMcp）。 */
  allowMcp: boolean;
  /** 本轮是否接受「未经核验的第三方写操作」（= 写闸门，签发时快照）。 */
  allowMcpWrite: boolean;
  /** 本轮是否允许读取长期记忆的工具（配合 P0-01）。**签发时快照**，每次校验还要看活的全局设置。 */
  memoryAccess: boolean;
  /** 允许的数据范围（本轮主题）。 */
  dataScope: { readonly topicId: string | null };
  /** 本轮参数限制（体积上限），执行端取它与全局上限的较小值。 */
  argumentLimits: { readonly maxArgumentBytes: number; readonly maxResultChars: number };
  /** 本轮最多执行多少次工具。 */
  maxCalls: number;
  /**
   * 本轮**有效场景**（TASK-009C-01D 任务 C）。
   * 工具选择 → 实际查询 → 工具执行 → 后续每一轮模型请求都以它为准，
   * 不允许工具轮擅自换成别的场景（示例缺陷：阶段回顾 review 被切成 recall 而放开图谱）。
   */
  scene: Scene;
  /** 场景来源（见 AuthorizationSceneSource）。 */
  sceneSource: AuthorizationSceneSource;
  /**
   * 本轮允许**出站**的数据类别（图谱关闭时不含 graph）。
   * 它同时约束：菜单可见性、工具执行、以及每一轮模型请求的载荷组装。
   */
  allowedCategories: readonly DataCategory[];
  /**
   * 签发时全局长期记忆设置的版本号（`workspace_settings.updated_at`）。
   * 只用于发现「签发之后全局设置变过」，真正的授权结论始终以**当前全局值**为准。
   */
  memoryEpoch: number;
};

/** 签发授权时的入参。 */
export type ToolAuthorizationInput = {
  accountId: string;
  flow?: ToolFlow;
  /**
   * 调用方希望更窄的工具集合（例如 companion 的 toolScopes）。
   * 服务端会与当前可执行目录取交集：**只能收窄，不能扩权**。
   */
  allowedToolIds?: readonly string[];
  /** 调用方希望更窄的来源集合；同样只能收窄。 */
  allowedSources?: readonly ToolSource[];
  /** 调用方希望更低的执行风险上限；只能调低，不能调高。 */
  maxRiskLevel?: RiskLevel;
  /** 用户是否显式要求使用外部工具。仍需服务端闸门同意。 */
  useMcp?: boolean;
  /** 用户是否允许读取长期记忆。 */
  memoryAccess?: boolean;
  /**
   * 本轮**有效场景**（TASK-009C-01D 任务 C）。
   * 服务端调用点声明自己的真实场景（例如 companion 的 `policy.scene`）。
   * 缺省时的处理见 `AuthorizationSceneSource`：`agent` 固定 recall，
   * 其余按保守回退（基础来源 + 不授予图谱）。**前端不得通过它扩权**——
   * 场景只决定「允许哪些数据类别」，不会让任何来源超出全局/场景/单次三层交集。
   */
  scene?: Scene;
  dataScope?: { topicId?: string | null };
  argumentLimits?: { maxArgumentBytes?: number; maxResultChars?: number };
  maxCalls?: number;
  requestId?: string;
  ttlMs?: number;
  /** 便于测试注入固定时间。 */
  now?: number;
};

/** 是否长期记忆工具。 */
export function isMemoryTool(toolId: string): boolean {
  return MEMORY_TOOL_IDS.includes(toolId);
}

/** 是否外部 MCP 工具。 */
export function isMcpTool(toolId: string): boolean {
  return toolId.startsWith(MCP_TOOL_PREFIX);
}

/** 由工具 id 推导来源：只有 `mcp.` 前缀算外部，其余一律按内部处理。 */
export function toolSourceOf(toolId: string): ToolSource {
  return isMcpTool(toolId) ? 'mcp' : 'internal';
}

/** 本轮是否允许执行外部工具：服务端闸门与用户选择必须同时成立。 */
export function mcpAllowedForRound(useMcp: boolean | undefined): boolean {
  return useMcp === true && mcpExecutionEnabled();
}

/**
 * 服务端生成的「本轮可执行工具全集」：
 * 内部 L0/L1 工具 + （闸门与用户都同意时的）已启用且已连接 Server 的工具。
 * 长期记忆工具只在 memoryAccess=true 时进入集合（双保险，执行器还会再判一次）。
 *
 * 注意这里**不用 `tool.executable` 过滤**（TASK-009C-01B / P0-03 收口）：
 * `executable` 表示「部署级可执行资格」（闸门 + 状态 + 风险策略 + **参数 Schema 资格**），
 * 它是**执行**判定的输入；授权集合表示「本轮允许尝试哪些工具」。两者分开的价值是拒绝原因更准确：
 *  - 写闸门关闭时，外部工具仍在集合内 → 执行器给出 `mcp_external_write_unverified`，
 *    而不是含糊的「不在集合内」；
 *  - Schema 缺失/不支持时，外部工具仍在集合内 → 执行器给出 `mcp_schema_missing` /
 *    `mcp_schema_unsupported`，测试与运维能直接看到根因；
 *  - 而菜单（agentLoop / companion）仍按 `executable` 过滤，所以模型根本看不到它们。
 * 无论哪种情况，外部执行都还会被执行器按活的闸门与 Schema 再判一次，不会因为进了集合就被放行。
 */
export function defaultAllowedToolIds(input: { useMcp?: boolean; memoryAccess?: boolean }): string[] {
  const allowMcp = mcpAllowedForRound(input.useMcp);
  // ARCH-001D：改读叶子目录（不再依赖 toolExecutor，运行时环已断开）。
  // 「目录里有」≠「可执行」——可执行资格仍由 toolExecutor 侧判定，这里只决定授权名单。
  const ids = toolCatalogEntries()
    .filter((tool) => (tool.source === 'internal' ? true : allowMcp))
    .filter((tool) => input.memoryAccess === true || !isMemoryTool(tool.id))
    // 风险上限仍然是硬过滤：本阶段注册表里只有 L0/L1，L2/L3 从不注册也不会被授权。
    .filter((tool) => riskRank(tool.riskLevel) <= riskRank('L1'))
    .map((tool) => tool.id);
  return [...new Set(ids)];
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  const base = Number.isFinite(value) ? Math.trunc(value as number) : fallback;
  return Math.min(Math.max(base, min), max);
}

// ---- 场景 → 允许的数据类别（TASK-009C-01D 任务 C）----------------------------

/**
 * 本轮允许出站的数据类别。
 *
 * 直接由场景策略（`contextPolicy.resolvePolicy`）推导，因此「工具选择 → 实际查询 →
 * 工具执行 → 后续模型请求」共用同一份类别预算，不存在「工具轮自己换场景」的空间。
 *  - `tool_result` / `draft` 恒允许：前者是「这段内容来自工具执行」的标签，
 *    后者是工具自己产出的草案（不是用户数据）；
 *  - `record` / `resource` 由场景的 records 开关决定（外部资料与记录共用配额，与
 *    `outboundGuard.grantFor` 一致）；
 *  - `topic_state` 在 records 或 topic_state 任一开启时允许：记录结果里可能带
 *    `topic:<id>` 引用，否则会白白把合法记录拦下来；
 *  - `graph` 由 `graphAllowed` 决定（图谱关闭时不含它 → 图谱工具不可用、结果被扣留）；
 *  - `memory` 只在 `memoryAllowed` 时允许（另有全局/场景/单次三层闸门）。
 */
export function categoriesForScene(
  scene: Scene,
  input: { topicId?: string | null; graphAllowed?: boolean; memoryAllowed?: boolean } = {},
): DataCategory[] {
  const policy = resolvePolicy({ scene, topicId: input.topicId ?? null });
  const out = new Set<DataCategory>(['tool_result', 'draft']);
  if (policy.sources.records.enabled) {
    out.add('record');
    out.add('resource');
  }
  if (policy.sources.records.enabled || policy.sources.topic_state.enabled) out.add('topic_state');
  const graphAllowed = input.graphAllowed ?? policy.sources.graph.enabled;
  if (graphAllowed) out.add('graph');
  if (input.memoryAllowed === true) out.add('memory');
  return [...out];
}

// ---- 动态撤权（TASK-009C-01D 任务 B）----------------------------------------

/** 全局长期记忆设置的当前状态（值 + 版本）。 */
export type MemoryAuthorizationState = {
  enabled: boolean;
  /** `workspace_settings.updated_at`；缺行 = 0，读不到 = -1。 */
  epoch: number;
  /** false 表示读不到全局设置（此时按最严处理）。 */
  readable: boolean;
};

/**
 * 读**当前**全局记忆设置。
 *
 * 不缓存、不看签发时的快照：这是「已签发 grant 不得永久覆盖当前全局设置」的唯一依据。
 * 读不到（例如没有租户上下文）时按最严处理，绝不放行。
 */
export function memoryAuthorizationState(): MemoryAuthorizationState {
  try {
    const row = sqlite.prepare(
      'SELECT value, updated_at AS updatedAt FROM workspace_settings WHERE key = ?',
    ).get(LONG_TERM_MEMORY_KEY) as { value: string; updatedAt: number } | undefined;
    // 值仍然交给既有实现判定，避免两处语义漂移。
    const enabled = longTermMemoryEnabled();
    return { enabled, epoch: typeof row?.updatedAt === 'number' ? row.updatedAt : 0, readable: true };
  } catch {
    return { enabled: false, epoch: -1, readable: false };
  }
}

/** 此刻的记忆授权结论：签发快照 ∩ 当前全局设置（复用 effectiveMemoryAllowed）。 */
export type MemoryAuthorizationNow = {
  /** 此刻是否允许读取/发送记忆。 */
  allowed: boolean;
  /** 签发时允许、此刻不允许 → 已撤权。 */
  revoked: boolean;
  /** 全局设置的值版本与签发时不同（仅审计与排障；授权结论始终看 enabled）。 */
  epochChanged: boolean;
  enabled: boolean;
  epoch: number;
  readable: boolean;
  reason: string | null;
};

export function memoryAuthorizationNow(
  auth: ToolAuthorization | undefined | null,
): MemoryAuthorizationNow {
  const state = memoryAuthorizationState();
  const granted = auth?.memoryAccess === true;
  // 三层交集仍由既有实现表达（全局 && 单次 && 场景）。这里「单次/场景」已经是签发结论。
  const allowedNow = state.readable
    && effectiveMemoryAllowed({ requestUseMemory: true, sceneAllowMemory: true });
  const allowed = granted && allowedNow;
  const revoked = granted && !allowed;
  const epochChanged = granted
    && Number.isFinite(auth?.memoryEpoch)
    && (auth as ToolAuthorization).memoryEpoch !== state.epoch;
  return {
    allowed,
    revoked,
    epochChanged,
    enabled: state.enabled,
    epoch: state.epoch,
    readable: state.readable,
    reason: revoked
      ? (state.readable
        ? '本轮开始后全局长期记忆已被关闭，签发时的记忆授权不再有效。'
        : '无法确认当前全局长期记忆设置，按最严处理，记忆授权视为失效。')
      : null,
  };
}

/** 授权被当前全局设置撤销。 */
export const AUTHORIZATION_REVOKED_CODE = 'authorization_revoked';
/** 工具声明的数据类别不在本轮允许范围内（例如图谱关闭时的图谱工具）。 */
export const DATA_CATEGORY_NOT_AUTHORIZED_CODE = 'data_category_not_authorized';

/**
 * 单个类别此刻是否允许出现在出站/查询结果里。
 * `memory` 走独立的租约判定（见 `memoryAuthorizationNow`）。
 */
export function categoryAllowed(
  auth: ToolAuthorization | undefined | null,
  category: DataCategory,
  memory?: MemoryAuthorizationNow,
): boolean {
  if (category === 'tool_result' || category === 'draft') return true;
  if (category === 'memory') return memory ? memory.allowed : auth?.memoryAccess === true;
  return (auth?.allowedCategories ?? []).includes(category);
}

/**
 * 工具声明的数据类别是否都落在本轮允许范围内（**执行前**的静态闸门）。
 *
 * `memory` 不在这里判定：记忆有独立的三层闸门；`tool_result`/`draft` 恒允许。
 * 类别清单缺失时按「无法核验」处理（fail-closed），只有明确声明为空的工具才放行。
 */
export function checkToolDataClasses(
  auth: ToolAuthorization | undefined | null,
  dataClasses: readonly DataCategory[] | undefined,
): ToolAuthorizationVerdict {
  if (!Array.isArray(dataClasses) || dataClasses.length === 0) {
    return { ok: false, code: DATA_CATEGORY_NOT_AUTHORIZED_CODE, reason: '该工具没有声明数据类别，无法核验本轮是否允许。' };
  }
  const allowed = new Set<DataCategory>(auth?.allowedCategories ?? []);
  const missing = dataClasses
    .filter((category) => category !== 'memory' && category !== 'tool_result' && category !== 'draft')
    .filter((category) => !allowed.has(category));
  if (missing.length === 0) return { ok: true };
  return {
    ok: false,
    code: DATA_CATEGORY_NOT_AUTHORIZED_CODE,
    reason: `该工具需要本轮未开放的数据类别（${[...new Set(missing)].join('/')}）。`,
  };
}

/**
 * 这个工具是否**必须**读长期记忆才成立（例：`internal.search_memories`）。
 *
 * 注意与「结果里可能带记忆」区分：`search_captures` 声明了 `memory` 类别，
 * 但未授权时它会**跳过**记忆查询，因此不能因为声明里含 memory 就整个禁掉它。
 */
export function toolRequiresMemory(dataClasses: readonly DataCategory[] | undefined): boolean {
  const list = Array.isArray(dataClasses) ? dataClasses : [];
  return list.length > 0 && list.every((category) => category === 'memory');
}

/**
 * 签发一份单轮授权。权限只由服务端决定，不接受前端或模型的自述。
 *
 * 唯一的上限来源是本文件的常量与「当前可执行目录」；调用方能做的事只有两件：
 * 把工具集合/来源/风险上限/参数限制/次数**收窄**，以及表达 useMcp、useMemory 两个用户意图。
 */
export function issueToolAuthorization(input: ToolAuthorizationInput): ToolAuthorization {
  const now = input.now ?? Date.now();
  const useMcp = input.useMcp === true;
  const flow = input.flow ?? 'other';
  // 记忆授权在签发时也要过全局闸门：即使调用方忘了收窄，也不能用 useMemory=true 扩大授权。
  const memoryState = memoryAuthorizationState();
  const memoryAccess = input.memoryAccess === true && memoryState.enabled;
  const allowMcp = mcpAllowedForRound(useMcp);

  const catalog = defaultAllowedToolIds({ useMcp, memoryAccess });

  // 来源：写法与目录保持一致——闸门关闭时任何调用方都无法凭空要求 mcp。
  const requestedSources: ToolSource[] = input.allowedSources === undefined
    ? (allowMcp ? ['internal', 'mcp'] : ['internal'])
    : [...new Set(input.allowedSources.filter((item) => item === 'internal' || item === 'mcp'))];
  const allowedSources: ToolSource[] = allowMcp
    ? requestedSources
    : requestedSources.filter((item) => item === 'internal');

  // 显式清单与目录取交集：调用方最多可以把范围收窄，不能把停用/未连接的塞进来。
  const narrowed = input.allowedToolIds === undefined
    ? catalog
    : catalog.filter((id) => input.allowedToolIds!.includes(id));
  const allowedToolIds = narrowed.filter((id) => allowedSources.includes(toolSourceOf(id)));

  const ttl = clampInt(input.ttlMs, TOOL_AUTH_TTL_MS, 1_000, TOOL_AUTH_MAX_TTL_MS);
  const maxCalls = clampInt(input.maxCalls, TOOL_AUTH_MAX_CALLS, 1, TOOL_AUTH_MAX_CALLS);
  const maxArgumentBytes = clampInt(
    input.argumentLimits?.maxArgumentBytes, TOOL_AUTH_MAX_ARGUMENT_BYTES, 64, TOOL_AUTH_MAX_ARGUMENT_BYTES,
  );
  const maxResultChars = clampInt(
    input.argumentLimits?.maxResultChars, TOOL_AUTH_MAX_RESULT_CHARS, 128, TOOL_AUTH_MAX_RESULT_CHARS,
  );

  // 风险上限只能调低：默认 L1（只读 + 草案），L2/L3 本阶段不注册。
  const requestedRisk = input.maxRiskLevel;
  const maxRiskLevel: RiskLevel = requestedRisk && riskRank(requestedRisk) <= riskRank('L1')
    ? requestedRisk
    : 'L1';

  // ---- 本轮有效场景（任务 C）：工具选择 → 查询 → 执行 → 后续模型请求共用 ----
  let scene: Scene;
  let sceneSource: AuthorizationSceneSource;
  if (input.scene !== undefined) {
    scene = input.scene;
    sceneSource = 'explicit';
  } else if (flow === 'agent') {
    // 原始工具接口没有场景概念：它本身就是一个「历史检索」回合（服务端声明，不是客户端参数）。
    scene = 'recall';
    sceneSource = 'flow-default';
  } else {
    // 无法确定真实场景：基础来源沿用旧行为，但图谱必须显式放开（见 graphAllowed）。
    scene = 'recall';
    sceneSource = 'flow-fallback';
  }
  // 回退下唯一的例外：调用方自己把工具集合收窄成「只有图谱工具」时，
  // 它本来就拿不到记录/资料，放开图谱不会扩大任何读取（例：knowledge 意图）。
  const onlyGraphTools = allowedToolIds.length > 0
    && allowedToolIds.every((id) => GRAPH_TOOL_IDS.includes(id));
  const graphAllowed = sceneSource === 'flow-fallback' ? onlyGraphTools : undefined;
  const allowedCategories = Object.freeze(categoriesForScene(scene, {
    topicId: input.dataScope?.topicId ?? null,
    graphAllowed,
    memoryAllowed: memoryAccess,
  }));

  const authorization: ToolAuthorization = {
    requestId: input.requestId ?? randomUUID(),
    accountId: input.accountId,
    flow,
    issuedAt: now,
    expiresAt: now + ttl,
    allowedToolIds: Object.freeze([...allowedToolIds]),
    allowedSources: Object.freeze([...allowedSources]),
    maxRiskLevel,
    allowMcp,
    allowMcpWrite: mcpWriteExecutionEnabled(),
    memoryAccess,
    dataScope: Object.freeze({ topicId: input.dataScope?.topicId ?? null }),
    argumentLimits: Object.freeze({ maxArgumentBytes, maxResultChars }),
    maxCalls,
    scene,
    sceneSource,
    allowedCategories,
    memoryEpoch: memoryState.epoch,
  };
  // 顶层与嵌套全部冻结：授权在本轮内只读，执行流程没有任何写回授权的路径。
  return Object.freeze(authorization);
}

export type ToolAuthorizationVerdict =
  | { ok: true }
  | { ok: false; code: string; reason: string };

/**
 * 执行端唯一判定入口。判定顺序见文件头注释，不可调换：
 * 先证明「有授权」→「没过期」→「集合内」→「来源允许」→「外部闸门」→「记忆开关」→「风险上限」。
 *
 * `toolRisk` 由调用方从**本地注册表**取（不是模型给的、也不是外部 Server 自述的）。
 */
export function checkToolAuthorization(
  auth: ToolAuthorization | undefined | null, toolId: string, toolRisk?: RiskLevel,
): ToolAuthorizationVerdict {
  if (!auth || typeof auth !== 'object' || !Array.isArray(auth.allowedToolIds)) {
    return {
      ok: false,
      code: TOOL_AUTH_MISSING_CODE,
      reason: '本次请求没有服务端签发的工具授权，工具未执行。',
    };
  }
  const now = Date.now();
  if (!Number.isFinite(auth.expiresAt) || now > auth.expiresAt) {
    return {
      ok: false,
      code: TOOL_AUTH_EXPIRED_CODE,
      reason: '本次请求的工具授权已过期，请重新发起。',
    };
  }
  if (!auth.allowedToolIds.includes(toolId)) {
    return {
      ok: false,
      code: TOOL_NOT_AUTHORIZED_CODE,
      reason: '该工具不在本轮允许执行的集合内。',
    };
  }
  const source = toolSourceOf(toolId);
  const sources = Array.isArray(auth.allowedSources) ? auth.allowedSources : ['internal'];
  if (!sources.includes(source)) {
    return {
      ok: false,
      code: TOOL_SOURCE_NOT_AUTHORIZED_CODE,
      reason: '该工具的来源不在本轮允许的来源内。',
    };
  }
  if (source === 'mcp' && auth.allowMcp !== true) {
    return {
      ok: false,
      code: MCP_EXECUTION_DISABLED_CODE,
      reason: '本轮未开放第三方 MCP 工具执行。',
    };
  }
  if (isMemoryTool(toolId) && auth.memoryAccess !== true) {
    return {
      ok: false,
      code: MEMORY_ACCESS_DENIED_CODE,
      reason: '本轮未允许读取长期记忆。',
    };
  }
  if (toolRisk !== undefined && riskRank(toolRisk) > riskRank(auth.maxRiskLevel)) {
    return {
      ok: false,
      code: TOOL_RISK_NOT_AUTHORIZED_CODE,
      reason: '该工具的风险等级超过本轮允许的上限。',
    };
  }
  return { ok: true };
}
