/**
 * 统一工具注册表（TASK-008C Phase 1）。
 *
 * 设计原则：
 *  - 内部工具**只做封装**，业务逻辑全部复用既有服务层，不复制查询。
 *  - 风险等级由服务端代码写死，不接受模型或 MCP Server 自述。
 *  - L0 只读可直接执行；L1 只生成草案；L2/L3 本阶段**不注册**，
 *    因此模型根本看不到它们（比"注册了但拦住"更安全）。
 */
import { z } from 'zod';
import { sqlite } from '../db/db';
import { getNode, listMemories, listRelations } from './knowledgeService';
import { getPlan } from './planService';
import { searchResources } from './resourceService';
import { searchRecall } from './workspaceAi';

export type RiskLevel = 'L0' | 'L1' | 'L2' | 'L3';
export type ToolSource = 'internal' | 'mcp';

export type ToolContext = {
  /** 当前账号（单租户下为工作区所有者），用于所有权校验。 */
  accountId: string;
  /** 本次 AI 请求内共享的执行预算。 */
  budget: { calls: number; maxCalls: number };
};

export type ToolResult =
  | { ok: true; data: unknown; /** 结果是否来自不可信来源（外部 MCP / 用户资料） */ untrusted?: boolean }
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
  execute: (input: never, ctx: ToolContext) => Promise<ToolResult> | ToolResult;
};

const limit = z.number().int().min(1).max(20).optional();

/** 所有工具的注册表。键是全局唯一的工具 id。 */
const registry = new Map<string, InternalTool>();

function define<I extends z.ZodTypeAny>(tool: {
  id: string; name: string; description: string; riskLevel: RiskLevel;
  inputSchema: I; readOnly: boolean;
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

// ---- L0 只读工具 ------------------------------------------------------------

define({
  id: 'internal.search_captures',
  name: 'search_captures',
  description: '在当前用户的念头与经验记录中按关键词搜索，返回真实记录与其来源引用。',
  riskLevel: 'L0',
  readOnly: true,
  inputSchema: z.strictObject({ query: z.string().trim().min(1).max(200), limit }),
  execute: ({ query, limit: take }) => {
    const hits = searchRecall({ q: query }).records.slice(0, take ?? 5);
    return {
      ok: true,
      untrusted: true,
      data: hits.map((hit) => ({ ref: hit.ref, title: hit.title, excerpt: hit.excerpt, href: hit.href })),
    };
  },
});

define({
  id: 'internal.search_experiences',
  name: 'search_experiences',
  description: '搜索用户已经沉淀的实践经验（只含真实发生过的实践）。',
  riskLevel: 'L0',
  readOnly: true,
  inputSchema: z.strictObject({ query: z.string().trim().min(1).max(200), limit }),
  execute: ({ query, limit: take }) => {
    const hits = searchRecall({ q: query }).records
      .filter((hit) => hit.ref.startsWith('experience:'))
      .slice(0, take ?? 5);
    return {
      ok: true,
      untrusted: true,
      data: hits.map((hit) => ({ ref: hit.ref, title: hit.title, excerpt: hit.excerpt })),
    };
  },
});

define({
  id: 'internal.list_topics',
  name: 'list_topics',
  description: '列出用户的探索主题，可按关键词过滤。',
  riskLevel: 'L0',
  readOnly: true,
  inputSchema: z.strictObject({ query: z.string().trim().max(200).optional(), limit }),
  execute: ({ query, limit: take }) => {
    const rows = sqlite.prepare(`SELECT id, title, exploring_question AS exploringQuestion,
        archived_at AS archivedAt, updated_at AS updatedAt
      FROM topics WHERE (? IS NULL OR instr(lower(title), lower(?)) > 0)
      ORDER BY updated_at DESC LIMIT ?`)
      .all(query ?? null, query ?? null, take ?? 10) as Array<{
        id: string; title: string; exploringQuestion: string | null;
        archivedAt: number | null; updatedAt: number;
      }>;
    return {
      ok: true,
      untrusted: true,
      data: rows.map((row) => ({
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
  inputSchema: z.strictObject({ topicId: z.string().trim().min(1).max(200) }),
  execute: ({ topicId }) => {
    try {
      const node = getNode(`topic:${topicId}`);
      return { ok: true, untrusted: true, data: { ref: node.ref, title: node.title, excerpt: node.excerpt } };
    } catch {
      return { ok: false, errorCode: 'topic_not_found', message: '没有找到这个主题。' };
    }
  },
});

define({
  id: 'internal.get_plan',
  name: 'get_plan',
  description: '读取某个正式计划的当前版本内容（只读，不会修改计划）。',
  riskLevel: 'L0',
  readOnly: true,
  inputSchema: z.strictObject({ planId: z.string().trim().min(1).max(200) }),
  execute: ({ planId }) => {
    try {
      const plan = getPlan(planId);
      return {
        ok: true,
        untrusted: true,
        data: {
          ref: `plan:${plan.id}`, revision: plan.revision, status: plan.status,
          title: plan.content.title, goal: plan.content.goal,
          steps: plan.content.steps.map((step) => ({ id: step.id, title: step.title })),
        },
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
  inputSchema: z.strictObject({ query: z.string().trim().max(200).optional(), limit }),
  execute: ({ query, limit: take }) => {
    const pageOf = listMemories({
      q: query, status: 'active', enabled: 'true', limit: take ?? 5, offset: 0,
    } as never);
    return {
      ok: true,
      untrusted: true,
      data: pageOf.items.map((memory) => ({
        ref: `memory:${memory.id}`, kind: memory.kind, title: memory.title,
        content: memory.content, verificationStatus: memory.verificationStatus,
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
  inputSchema: z.strictObject({ node: z.string().trim().min(1).max(200), limit }),
  execute: ({ node, limit: take }) => {
    const pageOf = listRelations({ node, status: 'confirmed', limit: take ?? 8, offset: 0 } as never);
    return {
      ok: true,
      untrusted: true,
      data: pageOf.items.map((relation) => ({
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
  inputSchema: z.strictObject({ ref: z.string().trim().min(1).max(200), limit }),
  execute: ({ ref, limit: take }) => {
    const pageOf = listRelations({ node: ref, status: 'confirmed', limit: take ?? 8, offset: 0 } as never);
    const neighbours = new Set<string>();
    for (const relation of pageOf.items) {
      if (relation.sourceRef !== ref) neighbours.add(relation.sourceRef);
      if (relation.targetRef !== ref) neighbours.add(relation.targetRef);
    }
    return { ok: true, untrusted: true, data: [...neighbours].slice(0, take ?? 8) };
  },
});

define({
  id: 'internal.list_schedules',
  name: 'list_schedules',
  description: '查询用户的日程条目。',
  riskLevel: 'L0',
  readOnly: true,
  inputSchema: z.strictObject({ limit }),
  execute: ({ limit: take }) => {
    const rows = sqlite.prepare(`SELECT id, title, starts_at AS startsAt, ends_at AS endsAt
      FROM schedules ORDER BY starts_at ASC LIMIT ?`).all(take ?? 10) as Array<{
        id: string; title: string; startsAt: number; endsAt: number;
      }>;
    return { ok: true, untrusted: true, data: rows };
  },
});

define({
  id: 'internal.search_resources',
  name: 'search_resources',
  description: '在用户保存的外部资料中搜索，返回可追溯到页码/偏移的分段。',
  riskLevel: 'L0',
  readOnly: true,
  inputSchema: z.strictObject({ query: z.string().trim().min(1).max(200), limit }),
  execute: ({ query, limit: take }) => ({
    ok: true,
    untrusted: true,
    data: searchResources({ q: query, limit: take ?? 5 }).map((hit) => ({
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
  inputSchema: z.strictObject({
    title: z.string().trim().min(1).max(200),
    goal: z.string().trim().min(1).max(1000),
    steps: z.array(z.string().trim().min(1).max(200)).min(1).max(8),
  }),
  execute: (input) => ({
    ok: true,
    data: {
      proposed: 'plan_draft', status: 'pending_user_confirmation',
      title: input.title, goal: input.goal, steps: input.steps,
      note: '这是草案，用户确认前不会创建正式计划。',
    },
  }),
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
