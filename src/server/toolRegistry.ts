/**
 * 统一工具注册表（TASK-008C Phase 1 + TASK-009C-01B / P0-01B）。
 *
 * 设计原则：
 *  - 内部工具**只做封装**，业务逻辑复用既有服务层，不复制无关查询。
 *  - 风险等级由服务端代码写死，不接受模型或 MCP Server 自述。
 *  - L0 只读可直接执行；L1 只生成草案；L2/L3 本阶段**不注册**，
 *    因此模型根本看不到它们（比"注册了但拦住"更安全）。
 *
 * P0-01B 数据访问边界（本次改造的核心）：
 *  1. **实际查询必须接收可信授权范围**。工具实现从 `ctx.authorization`（服务端本轮签发的
 *     冻结对象）读取 `memoryAccess` 与 `dataScope.topicId`，并把这些条件**写进 SQL**。
 *     绝不「先全量读出来，再指望模型忽略」——那样记忆开关只是提示词层面的事。
 *  2. **来源标识与数据类别结构化保留**：每个结果条目都带 `category`（record / memory /
 *     resource / topic_state / graph / draft …）与 `ref`，工具整体再声明 `categories`。
 *     因此结果即便被序列化成字符串交给模型，来源约束也不会丢（见 toolExecutor 的
 *     provenance 与 agentLoop 的出站声明）。
 *  3. **主题范围在查询时落实**：本轮绑定 topic 时，所有「按主题归属」的数据集（念头/经验/
 *     实践/主题/计划/记忆/关系）都用 `workspace_node_topics` 或 `topic_id` 过滤。
 *     模型省略 topicId 参数也不会扩大授权——范围来自授权对象，不来自参数。
 *  4. **工具生成的候选草案不获得正式写入权限**：L1 工具只回草案内容，不落库；
 *     正式写入需要用户确认（L2 从未注册）。
 *
 * 为什么这里自己写记录检索 SQL 而不是直接调 `workspaceAi.searchRecall`：
 *  `searchRecall` 一次返回「普通记录 + 活跃记忆」，它没有「是否包含记忆」的入参。
 *  只要复用它，`useMemory=false` 时记忆也会被读进内存并随工具结果回到模型
 *  （这正是 009C-01 §3.3 第 2 条的证据）。`workspaceAi.ts` 不在本次改动范围，
 *  因此检索在这里按授权范围重写；建议的上游改法见交付报告。
 */
import { z } from 'zod';
import { sqlite } from '../db/db';
import { getNode, listRelations } from './knowledgeService';
import { getPlan } from './planService';
import { searchResources } from './resourceService';
import { fetchWebPageText, isWebAccessAllowedNow, searchWebNow } from './webAccessService';
import { longTermMemoryEnabled } from './workspaceSettings';

export type RiskLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type ToolSource = 'internal' | 'mcp';

/**
 * 数据类别 = 出站来源类别（与 outboundGuard.OutboundSource 同名）。
 * 用它把「这段内容是从哪类数据来的」一路带到模型请求体里，不因为序列化而丢失。
 */
export type DataCategory =
  | 'record'
  | 'memory'
  | 'resource'
  | 'topic_state'
  | 'graph'
  | 'draft'
  | 'tool_result';

export type ToolContext = {
  /** 当前账号（单租户下为工作区所有者），用于所有权校验。 */
  accountId: string;
  /** 本次 AI 请求内共享的执行预算。 */
  budget: { calls: number; maxCalls: number };
  /**
   * 服务端为本轮签发的授权（执行器注入，运行时冻结）。
   *
   * 工具实现**只能**从这里读数据范围与记忆开关：
   *  - `dataScope.topicId`：本轮绑定的主题（null = 整个账号自己的工作区）；
   *  - `memoryAccess`：本轮是否允许读长期记忆。
   * 参数里的 topicId / planId 只是「请求读哪个」，不是「允许读哪个」。
   *
   * ARCH-001D：这里刻意只声明**工具真正需要读的两个字段**（结构化子集），
   * 而不是 import 完整的 ToolAuthorization 类型。这样：
   *  1. 工具实现**在类型层面**就无法读取别的授权字段（更严，不是更松）；
   *  2. 切断 toolRegistry → toolAuthorization 的类型边，工具链路的依赖变成单向：
   *     executor → authorization → catalog → registry。
   */
  authorization?: {
    readonly dataScope: { readonly topicId: string | null };
    readonly memoryAccess: boolean;
  };
};

export type ToolResult =
  | {
    ok: true;
    data: unknown;
    /** 本次结果包含的数据类别（取并集）；条目内部还各自带 `category`。 */
    categories: readonly DataCategory[];
    /** 结果是否来自不可信来源（外部 MCP / 用户资料）。 */
    untrusted?: boolean;
  }
  | { ok: false; errorCode: string; message: string };

export type InternalTool = {
  id: string;
  name: string;
  description: string;
  source: 'internal';
  riskLevel: RiskLevel;
  inputSchema: z.ZodTypeAny;
  /** 只读工具为 true；草案生成工具为 false（会写 draft/candidate）。 */
  readOnly: boolean;
  /**
   * 数据集是否「按主题归属」。true = 本轮绑定主题时必须用 SQL 收窄；
   * false = 这些数据本身不属于任何主题（日程、外部资料），不做主题收窄。
   */
  topicScoped: boolean;
  /**
   * 这个工具**可能产出**的数据类别（静态声明，TASK-009C-01D 任务 C）。
   *
   * 用途：菜单可见性、执行前的数据类别闸门、以及「结果准备进入下一轮」时的扣留判定。
   * `memory` 不参与该闸门（记忆有独立的三层闸门），但列出来便于审计。
   * 声明必须覆盖运行时真实可能返回的类别，否则会被出站门禁拦下（fail-closed）。
   */
  dataClasses: readonly DataCategory[];
  execute: (input: never, ctx: ToolContext) => Promise<ToolResult> | ToolResult;
};

const limit = z.number().int().min(1).max(20).optional();

/** 所有工具的注册表。键是全局唯一的工具 id。 */
const registry = new Map<string, InternalTool>();

function define<I extends z.ZodTypeAny>(tool: {
  id: string; name: string; description: string; riskLevel: RiskLevel;
  inputSchema: I; readOnly: boolean; topicScoped: boolean;
  dataClasses: readonly DataCategory[];
  execute: (input: z.infer<I>, ctx: ToolContext) => Promise<ToolResult> | ToolResult;
}): void {
  registry.set(tool.id, tool as unknown as InternalTool);
}

export function listInternalTools(): InternalTool[] {
  return [...registry.values()];
}

export function getInternalTool(id: string): InternalTool | undefined {
  return registry.get(id);
}

// ---- 可信授权范围 ------------------------------------------------------------

export type TrustedScope = {
  /** 本轮绑定的主题；null = 整个账号自己的工作区。 */
  topicId: string | null;
  /** 本轮是否允许读长期记忆。 */
  memoryAccess: boolean;
};

/**
 * 只从授权对象推导范围。参数、模型输出、工具结果都不参与。
 * 授权缺失时按「最窄」处理：不读记忆；主题范围为空（执行器在此之前已经拒绝了这种情况）。
 *
 * **动态撤权（TASK-009C-01D 任务 B 边界①）**：记忆是否可读，除了签发时的
 * `authorization.memoryAccess` 之外，还必须在**真正查库之前**再读一次当前全局设置。
 * 这样「第一轮发出后用户关掉全局记忆」不会让已经签发的 grant 继续读出记忆。
 */
export function trustedScope(ctx: ToolContext): TrustedScope {
  const authorization = ctx.authorization;
  return {
    topicId: authorization?.dataScope?.topicId ?? null,
    memoryAccess: authorization?.memoryAccess === true && globalLongTermMemoryEnabled(),
  };
}

/** 读当前全局记忆闸门；读不到按「关」处理（fail-closed），绝不放行。 */
function globalLongTermMemoryEnabled(): boolean {
  try {
    return longTermMemoryEnabled();
  } catch {
    return false;
  }
}

// ---- 查询（授权范围写进 SQL）---------------------------------------------------

type RecordHit = { ref: string; title: string; excerpt: string; href: string | null };

function safeNode(ref: string, limitChars = 600): RecordHit | null {
  try {
    const node = getNode(ref, limitChars);
    return { ref: node.ref, title: node.title, excerpt: node.excerpt, href: node.href ?? null };
  } catch {
    // 记录可能在两次查询之间被删除；跳过而不是让整个工具失败。
    return null;
  }
}

/**
 * 普通记录检索（念头 / 经验 / 实践 / 主题 / 计划）。
 *
 * 与 `searchRecall` 的区别只有一条，但很关键：**这里永远不读长期记忆**，
 * 记忆要读就必须走 `memoryHits()`，而它只在 `memoryAccess === true` 时才被调用。
 */
function recordRefs(input: { q: string | null; topicId: string | null; limit: number }): string[] {
  const rows = sqlite.prepare(`
    WITH pool AS (
      SELECT (CASE WHEN kind = 'experience' THEN 'experience:' ELSE 'capture:' END) || id AS ref,
        raw_text AS content, updated_at FROM captures WHERE archived_at IS NULL
      UNION ALL
      SELECT 'attempt:' || a.id, a.step || char(10) || coalesce(a.result_text, '') || char(10)
        || coalesce(a.action_description, '') || char(10) || coalesce(a.problems, ''), a.updated_at
        FROM attempts a LEFT JOIN captures c ON a.capture_id = c.id WHERE c.archived_at IS NULL
      UNION ALL
      SELECT 'topic:' || id, title || char(10) || coalesce(exploring_question, ''), updated_at
        FROM topics WHERE archived_at IS NULL
      UNION ALL
      SELECT 'plan:' || p.id, v.content_json, p.updated_at
        FROM plans p JOIN plan_versions v ON v.plan_id = p.id AND v.revision = p.revision
    )
    SELECT ref FROM pool
    WHERE (? IS NULL OR instr(lower(content), lower(?)) > 0)
      AND (? IS NULL OR ref IN (SELECT ref FROM workspace_node_topics WHERE topic_id = ?))
    ORDER BY updated_at DESC, ref LIMIT ?`)
    .all(input.q, input.q, input.topicId, input.topicId, input.limit) as { ref: string }[];
  return rows.map((row) => row.ref);
}

type MemoryHit = {
  ref: string; kind: string; title: string | null; content: string;
  verificationStatus: string; sourceRef: string;
};

/**
 * 长期记忆检索。**只在 `memoryAccess === true` 时调用**（调用点已守住）。
 * 主题范围同样写进 SQL：记忆自带的 topic_id，或它的来源记录属于本轮主题。
 */
function memoryHits(input: { q: string | null; topicId: string | null; limit: number }): MemoryHit[] {
  const rows = sqlite.prepare(`
    SELECT id, kind, title, content, verification_status AS verificationStatus, source_ref AS sourceRef
    FROM memories
    WHERE enabled = 1 AND status = 'active'
      AND (valid_until IS NULL OR valid_until > ?)
      AND (? IS NULL OR instr(lower(content), lower(?)) > 0)
      AND (? IS NULL OR topic_id = ? OR source_ref IN (
        SELECT ref FROM workspace_node_topics WHERE topic_id = ?))
    ORDER BY updated_at DESC, id DESC LIMIT ?`)
    .all(Date.now(), input.q, input.q, input.topicId, input.topicId, input.topicId, input.limit) as
    Array<{ id: string; kind: string; title: string | null; content: string;
      verificationStatus: string; sourceRef: string }>;
  return rows.map((row) => ({
    ref: `memory:${row.id}`,
    kind: row.kind,
    title: row.title,
    content: row.content,
    verificationStatus: row.verificationStatus,
    sourceRef: row.sourceRef,
  }));
}

/** 本轮主题之外的主题不允许被当成「范围内」的查询入口。 */
function outsideScope(scope: TrustedScope, topicId: string | null): boolean {
  return scope.topicId !== null && topicId !== scope.topicId;
}

// ---- L0 只读工具 ------------------------------------------------------------

define({
  id: 'internal.search_captures',
  name: 'search_captures',
  description: '在当前用户的念头与经验记录中按关键词搜索，返回真实记录与其来源引用。',
  riskLevel: 'L0',
  readOnly: true,
  topicScoped: true,
  dataClasses: ['record', 'topic_state', 'memory'],
  inputSchema: z.strictObject({ query: z.string().trim().min(1).max(200), limit }),
  execute: ({ query, limit: take }, ctx) => {
    const scope = trustedScope(ctx);
    const refs = recordRefs({ q: query, topicId: scope.topicId, limit: take ?? 24 });
    const records = refs
      .map((ref) => safeNode(ref))
      .filter((hit): hit is RecordHit => hit !== null)
      .slice(0, take ?? 5)
      .map((hit) => ({ category: 'record' as const, ref: hit.ref, title: hit.title, excerpt: hit.excerpt, href: hit.href }));
    // 记忆来源只在授权允许时才**查询**（不是先读了再让模型忽略）。
    const memories = scope.memoryAccess
      ? memoryHits({ q: query, topicId: scope.topicId, limit: 3 }).map((hit) => ({
        category: 'memory' as const, ref: hit.ref, title: hit.title ?? hit.content.slice(0, 80),
        excerpt: hit.content.slice(0, 600), verificationStatus: hit.verificationStatus,
      }))
      : [];
    const categories: DataCategory[] = ['record', ...(memories.length > 0 ? ['memory' as const] : [])];
    return { ok: true, untrusted: true, categories, data: [...records, ...memories] };
  },
});

define({
  id: 'internal.search_experiences',
  name: 'search_experiences',
  description: '搜索用户已经沉淀的实践经验（只含真实发生过的实践）。',
  riskLevel: 'L0',
  readOnly: true,
  topicScoped: true,
  dataClasses: ['record'],
  inputSchema: z.strictObject({ query: z.string().trim().min(1).max(200), limit }),
  execute: ({ query, limit: take }, ctx) => {
    const scope = trustedScope(ctx);
    const hits = recordRefs({ q: query, topicId: scope.topicId, limit: 24 })
      .filter((ref) => ref.startsWith('experience:'))
      .map((ref) => safeNode(ref))
      .filter((hit): hit is RecordHit => hit !== null)
      .slice(0, take ?? 5)
      .map((hit) => ({ category: 'record' as const, ref: hit.ref, title: hit.title, excerpt: hit.excerpt }));
    return { ok: true, untrusted: true, categories: ['record'], data: hits };
  },
});

define({
  id: 'internal.list_topics',
  name: 'list_topics',
  description: '列出用户的探索主题，可按关键词过滤。',
  riskLevel: 'L0',
  readOnly: true,
  topicScoped: true,
  dataClasses: ['topic_state'],
  inputSchema: z.strictObject({ query: z.string().trim().max(200).optional(), limit }),
  execute: ({ query, limit: take }, ctx) => {
    const scope = trustedScope(ctx);
    const rows = sqlite.prepare(`SELECT id, title, exploring_question AS exploringQuestion,
        archived_at AS archivedAt
      FROM topics
      WHERE (? IS NULL OR instr(lower(title), lower(?)) > 0)
        AND (? IS NULL OR id = ?)
      ORDER BY updated_at DESC LIMIT ?`)
      .all(query ?? null, query ?? null, scope.topicId, scope.topicId, take ?? 10) as Array<{
        id: string; title: string; exploringQuestion: string | null; archivedAt: number | null;
      }>;
    return {
      ok: true,
      untrusted: true,
      categories: ['topic_state'],
      data: rows.map((row) => ({
        category: 'topic_state' as const,
        ref: `topic:${row.id}`, title: row.title,
        exploringQuestion: row.exploringQuestion, archived: row.archivedAt !== null,
      })),
    };
  },
});

define({
  id: 'internal.get_topic',
  name: 'get_topic',
  description: '读取某个主题的详情（含探索问题与描述）。',
  riskLevel: 'L0',
  readOnly: true,
  topicScoped: true,
  dataClasses: ['topic_state'],
  inputSchema: z.strictObject({ topicId: z.string().trim().min(1).max(200) }),
  execute: ({ topicId }, ctx) => {
    // 参数只是「想读哪个」：本轮范围绑定了别的主题时，这里必须拒绝（查询级边界）。
    if (outsideScope(trustedScope(ctx), topicId)) {
      return { ok: false, errorCode: 'data_scope_denied', message: '该主题不在本轮数据范围内。' };
    }
    const hit = safeNode(`topic:${topicId}`, 1000);
    if (!hit) return { ok: false, errorCode: 'topic_not_found', message: '没有找到这个主题。' };
    return {
      ok: true,
      untrusted: true,
      categories: ['topic_state'],
      data: [{ category: 'topic_state', ...hit }],
    };
  },
});

define({
  id: 'internal.get_plan',
  name: 'get_plan',
  description: '读取某个正式计划的当前版本内容（只读，不会修改计划）。',
  riskLevel: 'L0',
  readOnly: true,
  topicScoped: true,
  dataClasses: ['record'],
  inputSchema: z.strictObject({ planId: z.string().trim().min(1).max(200) }),
  execute: ({ planId }, ctx) => {
    const scope = trustedScope(ctx);
    const row = sqlite.prepare('SELECT topic_id AS topicId FROM plans WHERE id = ?')
      .get(planId) as { topicId: string | null } | undefined;
    if (!row) return { ok: false, errorCode: 'plan_not_found', message: '没有找到这个计划。' };
    // 本轮绑定主题时，只有挂在该主题下的计划在范围内（参数省略或写别的都不行）。
    if (scope.topicId !== null && row.topicId !== scope.topicId) {
      return { ok: false, errorCode: 'data_scope_denied', message: '该计划不在本轮数据范围内。' };
    }
    try {
      const plan = getPlan(planId);
      return {
        ok: true,
        untrusted: true,
        categories: ['record'],
        data: [{
          category: 'record',
          ref: `plan:${plan.id}`, revision: plan.revision, status: plan.status,
          title: plan.content.title, goal: plan.content.goal,
          steps: plan.content.steps.map((step) => ({ id: step.id, title: step.title })),
        }],
      };
    } catch {
      return { ok: false, errorCode: 'plan_not_found', message: '没有找到这个计划。' };
    }
  },
});

define({
  id: 'internal.search_memories',
  name: 'search_memories',
  description: '查询用户已确认的长期记忆。只返回 active 状态的记忆。',
  riskLevel: 'L0',
  readOnly: true,
  topicScoped: true,
  dataClasses: ['memory'],
  inputSchema: z.strictObject({ query: z.string().trim().max(200).optional(), limit }),
  execute: ({ query, limit: take }, ctx) => {
    const scope = trustedScope(ctx);
    // 双保险：执行器已经在授权层拒绝过，这里再按授权对象判一次（fail-closed）。
    if (!scope.memoryAccess) {
      return { ok: false, errorCode: 'memory_access_denied', message: '本轮未允许读取长期记忆。' };
    }
    const hits = memoryHits({ q: query ?? null, topicId: scope.topicId, limit: take ?? 5 });
    return {
      ok: true,
      untrusted: true,
      categories: ['memory'],
      data: hits.map((hit) => ({
        category: 'memory' as const,
        ref: hit.ref, kind: hit.kind, title: hit.title,
        content: hit.content, verificationStatus: hit.verificationStatus,
      })),
    };
  },
});

define({
  id: 'internal.search_knowledge',
  name: 'search_knowledge',
  description: '搜索知识网络中的已确认关系（谁和谁相关、依据是什么）。',
  riskLevel: 'L0',
  readOnly: true,
  topicScoped: true,
  dataClasses: ['graph'],
  inputSchema: z.strictObject({ node: z.string().trim().min(1).max(200), limit }),
  execute: ({ node, limit: take }, ctx) => {
    const scope = trustedScope(ctx);
    const pageOf = listRelations({
      node, topicId: scope.topicId ?? undefined, status: 'confirmed', limit: take ?? 8, offset: 0,
    } as never);
    return {
      ok: true,
      untrusted: true,
      categories: ['graph'],
      data: pageOf.items.map((relation) => ({
        category: 'graph' as const,
        id: relation.id, sourceRef: relation.sourceRef, targetRef: relation.targetRef,
        type: relation.type, basis: relation.basis,
      })),
    };
  },
});

define({
  id: 'internal.get_related_knowledge',
  name: 'get_related_knowledge',
  description: '沿已确认关系找出与某个记录相关的其他记录（一跳）。',
  riskLevel: 'L0',
  readOnly: true,
  topicScoped: true,
  dataClasses: ['graph'],
  inputSchema: z.strictObject({ ref: z.string().trim().min(1).max(200), limit }),
  execute: ({ ref, limit: take }, ctx) => {
    const scope = trustedScope(ctx);
    const pageOf = listRelations({
      node: ref, topicId: scope.topicId ?? undefined, status: 'confirmed', limit: take ?? 8, offset: 0,
    } as never);
    const neighbours = new Set<string>();
    for (const relation of pageOf.items) {
      if (relation.sourceRef !== ref) neighbours.add(relation.sourceRef);
      if (relation.targetRef !== ref) neighbours.add(relation.targetRef);
    }
    // 每条邻居都带类别：序列化后仍能看出它属于哪类来源。
    return {
      ok: true,
      untrusted: true,
      categories: ['graph'],
      data: [...neighbours].slice(0, take ?? 8).map((item) => ({
        category: 'graph' as const, ref: item,
      })),
    };
  },
});

define({
  id: 'internal.list_schedules',
  name: 'list_schedules',
  description: '查询用户的日程条目。',
  riskLevel: 'L0',
  readOnly: true,
  // 日程不按主题归属：主题范围只收窄「按主题归属」的数据集，日程仍在本账号工作区内。
  topicScoped: false,
  dataClasses: ['record'],
  inputSchema: z.strictObject({ limit }),
  execute: ({ limit: take }) => {
    // 表名是 schedule_blocks（0006_schedules.sql），旧实现的 `FROM schedules` 必然报错。
    const rows = sqlite.prepare(`SELECT b.id, a.step AS title,
        b.starts_at AS startsAt, b.ends_at AS endsAt
      FROM schedule_blocks b JOIN attempts a ON a.id = b.attempt_id
      WHERE b.status = 'active' AND b.cancelled_at IS NULL
      ORDER BY b.starts_at ASC LIMIT ?`).all(take ?? 10) as Array<{
        id: string; title: string; startsAt: number; endsAt: number;
      }>;
    return {
      ok: true,
      untrusted: true,
      categories: ['record'],
      data: rows.map((row) => ({ category: 'record' as const, ...row })),
    };
  },
});

define({
  id: 'internal.search_resources',
  name: 'search_resources',
  description: '在用户保存的外部资料中搜索，返回可追溯到页码/偏移的分段。',
  riskLevel: 'L0',
  readOnly: true,
  // 外部资料没有主题归属列，因此不谎报主题范围（也不据此扩权）。
  topicScoped: false,
  dataClasses: ['resource'],
  inputSchema: z.strictObject({ query: z.string().trim().min(1).max(200), limit }),
  execute: ({ query, limit: take }) => ({
    ok: true,
    untrusted: true,
    categories: ['resource'],
    data: searchResources({ q: query, limit: take ?? 5 }).map((hit) => ({
      category: 'resource' as const,
      ref: hit.ref, title: hit.title, page: hit.page, excerpt: hit.excerpt,
    })),
  }),
});

// ---- L1 建议生成工具 --------------------------------------------------------

define({
  id: 'internal.propose_memory',
  name: 'propose_memory',
  description: '把一条值得长期记住的信息提交为**候选记忆**，等用户确认后才会生效。不会直接写入长期记忆。',
  riskLevel: 'L1',
  readOnly: false,
  topicScoped: false,
  dataClasses: ['draft'],
  inputSchema: z.strictObject({
    kind: z.enum(['preference', 'goal', 'interest', 'decision', 'experience', 'knowledge', 'contextual_fact']),
    content: z.string().trim().min(1).max(2000),
    sourceRef: z.string().trim().min(1).max(200),
    reason: z.string().trim().max(500).optional(),
  }),
  execute: (input) => {
    // 只返回草案内容，由编排层决定是否写入 candidate；不在此处落库，
    // 避免模型通过工具直接改变业务状态。
    return {
      ok: true,
      categories: ['draft'],
      data: {
        proposed: 'memory_candidate', status: 'pending_user_confirmation',
        kind: input.kind, content: input.content, sourceRef: input.sourceRef,
        note: '这是候选草案，用户确认前不会成为正式长期记忆。',
      },
    };
  },
});

define({
  id: 'internal.propose_plan',
  name: 'propose_plan',
  description: '提出一个计划草案（步骤建议）。只生成草案，绝不会创建正式计划。',
  riskLevel: 'L1',
  readOnly: false,
  topicScoped: false,
  dataClasses: ['draft'],
  inputSchema: z.strictObject({
    title: z.string().trim().min(1).max(200),
    goal: z.string().trim().min(1).max(1000),
    steps: z.array(z.string().trim().min(1).max(200)).min(1).max(8),
  }),
  execute: (input) => ({
    ok: true,
    categories: ['draft'],
    data: {
      proposed: 'plan_draft', status: 'pending_user_confirmation',
      title: input.title, goal: input.goal, steps: input.steps,
      note: '这是草案，用户确认前不会创建正式计划。',
    },
  }),
});

define({
  id: 'internal.web_search',
  name: 'web_search',
  description: '在用户已开启联网授权（L3）时，实时检索公开网页信息（返回不可信外部资料）。',
  riskLevel: 'L0',
  readOnly: true,
  topicScoped: false,
  dataClasses: ['resource'],
  inputSchema: z.strictObject({
    query: z.string().trim().min(1).max(200),
    limit,
  }),
  execute: async (input) => {
    const gate = isWebAccessAllowedNow();
    if (!gate.ok) {
      return { ok: false, errorCode: 'web_access_disabled', message: gate.reason };
    }
    try {
      const res = await searchWebNow(input.query, { limit: Math.min(input.limit ?? 5, 8) });
      return {
        ok: true,
        categories: ['resource'],
        untrusted: true,
        data: {
          query: res.query,
          engine: res.engine,
          items: res.items,
          ...(res.note ? { note: res.note } : {}),
        },
      };
    } catch (err) {
      return {
        ok: false,
        errorCode: 'web_search_failed',
        message: err instanceof Error ? err.message : '联网检索失败。',
      };
    }
  },
});

define({
  id: 'internal.fetch_webpage',
  name: 'fetch_webpage',
  description: '在用户已开启联网授权（L3）时，安全抓取指定公开网页的标题与正文纯文本（禁止内网地址）。',
  riskLevel: 'L0',
  readOnly: true,
  topicScoped: false,
  dataClasses: ['resource'],
  inputSchema: z.strictObject({
    url: z.string().trim().url().max(2000),
  }),
  execute: async (input) => {
    const gate = isWebAccessAllowedNow();
    if (!gate.ok) {
      return { ok: false, errorCode: 'web_access_disabled', message: gate.reason };
    }
    try {
      const page = await fetchWebPageText(input.url, { maxChars: 4500 });
      return {
        ok: true,
        categories: ['resource'],
        untrusted: true,
        data: page,
      };
    } catch (err) {
      return {
        ok: false,
        errorCode: 'web_fetch_failed',
        message: err instanceof Error ? err.message : '抓取网页失败。',
      };
    }
  },
});

// ---- 供调度器使用：工具清单（不含实现） --------------------------------------

export function toolCatalog() {
  return listInternalTools().map((tool) => ({
    id: tool.id,
    name: tool.name,
    description: tool.description,
    source: tool.source as ToolSource,
    riskLevel: tool.riskLevel,
    readOnly: tool.readOnly,
    topicScoped: tool.topicScoped,
    dataClasses: [...tool.dataClasses],
    inputSchema: zodShapeToJson(tool.inputSchema),
  }));
}

/** 把 zod 对象转成可展示的 JSON Schema 子集（仅用于前端与模型提示）。 */
function zodShapeToJson(schema: z.ZodTypeAny): unknown {
  try {
    return z.toJSONSchema(schema as never);
  } catch {
    return { type: 'object', additionalProperties: true };
  }
}
