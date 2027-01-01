/**
 * SHINIAN · ARCH-001A P0-06 · MCP 工具入参的 zod 镜像（单一真源）。
 *
 * 为什么需要这个模块：`mcpServerService.executeMcpToolCall` 的 17 个 `case 'shinian_*'`
 * 原先把入参塞进 `String(args.x ?? '')` / `Boolean(args.y)` /
 * `typeof args.z === 'number' ? args.z : undefined` 里硬转。于是 `inputSchema`
 * 只是一份**声明**，从来没人校验：
 *
 *   `{ content: 12345 }`        → 静默写成正文 "12345"
 *   `{ expectedRevision: "1" }` → 静默丢弃，乐观锁形同没传
 *   `{ confirm: "false" }`      → Boolean("false") === true，字符意义上的「假」变成了真
 *
 * ⚠️ 本模块的职责边界（很重要，不要收紧）：
 *   P0-06 要治的是「**类型错误**被静默转成垃圾数据」。因此这里**只**校验类型与形状，
 *   既有的、可用的兼容行为一律保留在业务层：
 *
 *   | 行为 | 归属 | 理由 |
 *   | --- | --- | --- |
 *   | 类型（string / number / boolean / array） | 协议层（本文件）→ -32602 | 传错类型就是脏数据源头 |
 *   | 数值越界（limit / offset / estimatedMinutes …） | 业务层 `clampInt` / planner zod 夹取 | 越界值是可用输入，拒绝会打断 Agent 流程（可用性回归） |
 *   | 字符串枚举未知值（kind / bucket / priority …） | 业务层回落到默认值 | 「未知枚举回落」是既有兼容语义，不是垃圾数据 |
 *   | 数组元素非法（types …） | 业务层过滤掉非法元素 | 同上 |
 *   | 字段缺失（id / dateKey / query / content / title / confirm …） | 业务层明确错误码 + 审计 | 业务层的错误更友好，且 `delete_confirmation_required` 带 **denied 审计**，协议层抢拦会切断审计链 |
 *
 * 因此 `MCP_TOOL_ARG_SCHEMAS` 里这些「业务层已有明确错误」的必填字段刻意声明为
 * `.optional()`：只校验「若传则必须是该类型」，缺省交给业务层报它自己的错误码。
 * 迁移/声明文件里的 `required` 列表仍然是产品契约（Agent 应该传），但**协议层不是**它的执行者。
 *
 * 依赖边界：只依赖 zod 与两个**纯类型**（`import type` 编译期擦除），
 * 绝不 import MCP 服务本体 / db，避免与协议层形成环。
 */

import { z } from 'zod';
import type { PlanPriority, TimeBucket } from '../../todaySnapshotService';

/* ==========================================================================
 * 1. 逐个工具的入参 schema（类型/形状层镜像 MCP_TOOLS[].inputSchema）
 * ========================================================================== */

/** `shinian_search`：query 缺失由业务层报 `query_required`；limit 越界由 clampInt 夹取。 */
export const shinianSearchArgs = z.object({
  query: z.string().optional(),
  types: z.array(z.string()).optional(),
  limit: z.number().optional(),
});

/** `shinian_list_notes`：kind 未知值由业务层回落 `thought`；limit/offset 由 clampInt 夹取。 */
export const shinianListNotesArgs = z.object({
  kind: z.string().optional(),
  archived: z.boolean().optional(),
  topicId: z.string().optional(),
  q: z.string().optional(),
  limit: z.number().optional(),
  offset: z.number().optional(),
});

/** `shinian_get_note`：id 缺失由业务层报 `id_required`。 */
export const shinianGetNoteArgs = z.object({
  id: z.string().optional(),
});

/** `shinian_create_note`：content 缺失/超长由业务层报 `content_required` / `content_too_long`。 */
export const shinianCreateNoteArgs = z.object({
  title: z.string().optional(),
  content: z.string().optional(),
  topicIds: z.array(z.string()).optional(),
});

/** `shinian_update_note`：id/content 由业务层校验；expectedRevision 是乐观锁（不夹取、不猜）。 */
export const shinianUpdateNoteArgs = z.object({
  id: z.string().optional(),
  content: z.string().optional(),
  expectedRevision: z.number().optional(),
});

/** `shinian_archive_note`：id 由业务层校验；archived 省略即归档（保持旧 MCP 的 `?? true`）。 */
export const shinianArchiveNoteArgs = z.object({
  id: z.string().optional(),
  archived: z.boolean().default(true),
});

/**
 * `shinian_delete_note`：`confirm` **必须**可选。
 *
 * `inputSchema` 把 confirm 标为 required，但业务层对「未传 confirm」有更强的语义：
 * `delete_confirmation_required` + `recordAgentAudit({ status: 'denied' })`（B3-07 删除审计链）。
 * 若协议层先拦成 -32602，一次真实的越权/误删尝试就不再留痕 —— 那是安全回归，
 * 而不是参数校验。所以这里只校验「若传则必须是 boolean」：
 *   `confirm: "true"` → -32602（类型错误，P0-06 要治的）
 *   缺 confirm       → 业务层 400 + denied 审计（B3-07 要保的）
 */
export const shinianDeleteNoteArgs = z.object({
  id: z.string().optional(),
  confirm: z.boolean().optional(),
});

/** `shinian_list_topics`：archived 默认 false、limit 夹取（均由业务层完成）。 */
export const shinianListTopicsArgs = z.object({
  q: z.string().optional(),
  archived: z.boolean().optional(),
  limit: z.number().optional(),
});

/** `shinian_create_topic`：title 缺失/超长由业务层报 `invalid_title`。 */
export const shinianCreateTopicArgs = z.object({
  title: z.string().optional(),
  exploringQuestion: z.string().optional(),
  description: z.string().optional(),
  captureIds: z.array(z.string()).optional(),
});

/** `shinian_list_diaries`：from/to 由 `diaryListQuery` 校验，limit 由 clampInt 夹取。 */
export const shinianListDiariesArgs = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  limit: z.number().optional(),
});

/**
 * `shinian_upsert_diary`：dateKey 格式由业务层报 `invalid_date_key`。
 * `bodyMarkdown` 保持必填——业务层对「没传正文」没有任何明确错误码，
 * 若放行会被静默写成空草稿，所以这一项属于「形状必须成立」。
 */
export const shinianUpsertDiaryArgs = z.object({
  dateKey: z.string().optional(),
  bodyMarkdown: z.string(),
  userReflection: z.string().optional(),
  confirm: z.boolean().default(false),
});

/** `shinian_get_today_overview`：无必填字段。 */
export const shinianGetTodayOverviewArgs = z.object({
  timezone: z.string().optional(),
});

/**
 * `shinian_add_today_todo`：title 由业务层报 `title_required`；
 * bucket/priority 未知值由业务层回落 afternoon/P1；estimatedMinutes 与 startTime/endTime
 * 的取值约束由 `commitDailyPlan` 的 zod 校验负责（协议层只校验类型）。
 */
export const shinianAddTodayTodoArgs = z.object({
  title: z.string().optional(),
  bucket: z.string().optional(),
  priority: z.string().optional(),
  estimatedMinutes: z.number().optional(),
  why: z.string().optional(),
  addToSchedule: z.boolean().optional(),
  startTime: z.string().optional(),
  endTime: z.string().optional(),
  dateKey: z.string().optional(),
});

/** `shinian_web_search`：query 缺失由业务层报 `query_required`；limit 由 clampInt 夹取。 */
export const shinianWebSearchArgs = z.object({
  query: z.string().optional(),
  limit: z.number().optional(),
});

/** `shinian_get_daily_brief`：无必填字段。 */
export const shinianGetDailyBriefArgs = z.object({
  timezone: z.string().optional(),
});

/** `shinian_toggle_today_todo`：id 由业务层报 `todo_id_required`；completed 省略时业务层自动翻转。 */
export const shinianToggleTodayTodoArgs = z.object({
  id: z.string().optional(),
  completed: z.boolean().optional(),
});

/** `shinian_generate_evening_diary`：saveDraft 省略即 true（保持旧 MCP 的 `?? true`）。 */
export const shinianGenerateEveningDiaryArgs = z.object({
  dateKey: z.string().optional(),
  timezone: z.string().optional(),
  agentNote: z.string().optional(),
  saveDraft: z.boolean().default(true),
});

/**
 * 工具名 → 入参 schema。键**必须**与 `MCP_TOOLS[].name` 完全一致（17 个）。
 * 这里少一个工具 → `prepareMcpToolCall` 返回 null → 该工具报 unknown_tool（fail-closed，不会静默放行）。
 */
export const MCP_TOOL_ARG_SCHEMAS = {
  shinian_search: shinianSearchArgs,
  shinian_list_notes: shinianListNotesArgs,
  shinian_get_note: shinianGetNoteArgs,
  shinian_create_note: shinianCreateNoteArgs,
  shinian_update_note: shinianUpdateNoteArgs,
  shinian_archive_note: shinianArchiveNoteArgs,
  shinian_delete_note: shinianDeleteNoteArgs,
  shinian_list_topics: shinianListTopicsArgs,
  shinian_create_topic: shinianCreateTopicArgs,
  shinian_list_diaries: shinianListDiariesArgs,
  shinian_upsert_diary: shinianUpsertDiaryArgs,
  shinian_get_today_overview: shinianGetTodayOverviewArgs,
  shinian_add_today_todo: shinianAddTodayTodoArgs,
  shinian_web_search: shinianWebSearchArgs,
  shinian_get_daily_brief: shinianGetDailyBriefArgs,
  shinian_toggle_today_todo: shinianToggleTodayTodoArgs,
  shinian_generate_evening_diary: shinianGenerateEveningDiaryArgs,
};

export type McpToolName = keyof typeof MCP_TOOL_ARG_SCHEMAS;

/** 某个工具的强类型入参（校验后的输出类型，协议层默认值已生效）。 */
export type McpToolArgs<K extends McpToolName> = z.output<(typeof MCP_TOOL_ARG_SCHEMAS)[K]>;

/**
 * 校验结果：`name` 与 `args` 严格对应，便于在 `switch (call.name)` 里直接拿到强类型入参。
 */
export type PreparedMcpToolCall = {
  [K in McpToolName]: { readonly name: K; readonly args: McpToolArgs<K> };
}[McpToolName];

/* ==========================================================================
 * 2. 枚举窄化工具：未知值一律返回 undefined，把「回落默认值」交回业务层
 * ========================================================================== */

function pickEnum<T extends string>(value: string | undefined, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : undefined;
}

/** `shinian_list_notes.kind`：未知值 → undefined → 业务层回落 `thought`（旧行为）。 */
export function narrowNoteKind(value: string | undefined): 'thought' | 'experience' | 'all' | undefined {
  return pickEnum(value, ['thought', 'experience', 'all'] as const);
}

/** `shinian_add_today_todo.bucket`：未知值 → undefined → 业务层回落 `afternoon`（旧行为）。 */
export function narrowTimeBucket(value: string | undefined): TimeBucket | undefined {
  return pickEnum(value, ['morning', 'afternoon', 'evening', 'later'] as const);
}

/** `shinian_add_today_todo.priority`：未知值 → undefined → 业务层回落 `P1`（旧行为）。 */
export function narrowPlanPriority(value: string | undefined): PlanPriority | undefined {
  return pickEnum(value, ['P0', 'P1', 'P2'] as const);
}

/* ==========================================================================
 * 3. 错误类型：可被映射成 JSON-RPC -32602 invalid params
 * ========================================================================== */

export interface McpToolArgIssue {
  /** 出问题的字段路径（如 `content`、`topicIds.0`），根对象用 `(根对象)`。 */
  readonly path: string;
  /** 面向调用方的中文说明。 */
  readonly message: string;
}

/**
 * 入参不合法。
 *
 * 刻意不在这里抛 HTTP / JSON-RPC 语义（不 import 协议层）：
 * `mcpServerService` 的 `tools/call` 捕获它并映射为 `-32602 invalid params`，
 * REST 入口则可以映射成 400 invalid_request —— 一份校验，两处复用。
 */
export class McpInvalidToolArgsError extends Error {
  readonly code = 'invalid_params';
  readonly toolName: string;
  readonly issues: McpToolArgIssue[];

  constructor(toolName: string, issues: McpToolArgIssue[]) {
    const detail = issues.slice(0, 3).map((issue) => issue.message).join('；');
    super(`工具 ${toolName} 的入参不合法（invalid params）：${detail}`);
    this.name = 'McpInvalidToolArgsError';
    this.toolName = toolName;
    this.issues = issues;
  }
}

/** zod issue 的最小结构（只读用到的字段，避免依赖 zod 内部类型名）。 */
type ZodIssueLike = {
  readonly code?: string;
  readonly path?: readonly PropertyKey[];
  readonly message?: string;
  readonly expected?: string;
  readonly input?: unknown;
};

function valueTypeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function describeIssue(issue: ZodIssueLike): string {
  const where = (issue.path ?? []).map((seg) => String(seg)).join('.') || '(根对象)';
  if (issue.code === 'invalid_type') {
    return `参数 ${where} 类型不合法：期望 ${issue.expected ?? '未知类型'}，实际收到 ${valueTypeName(issue.input)}`;
  }
  if (issue.code === 'too_small' || issue.code === 'too_big') {
    // 只有「形状必须成立」的极少数字段（如 bodyMarkdown）会走到这里。
    return `参数 ${where} 不合法：${issue.message ?? '取值越界'}`;
  }
  return `参数 ${where} 不合法：${issue.message ?? '未知原因'}`;
}

function toIssues(error: z.ZodError): McpToolArgIssue[] {
  return error.issues.slice(0, 5).map((issue) => {
    const typed = issue as ZodIssueLike;
    return { path: (typed.path ?? []).map((seg) => String(seg)).join('.') || '(根对象)', message: describeIssue(typed) };
  });
}

/* ==========================================================================
 * 4. 统一入口
 * ========================================================================== */

/**
 * 按工具名做 **一次** 入参（类型/形状）校验，返回强类型入参。
 *
 * - 未知工具 → 返回 `null`（由调用方按既有语义报 unknown_tool，错误码不变）；
 * - 类型/形状错误 → 抛 {@link McpInvalidToolArgsError}（调用方映射成 -32602）；
 * - 通过 → 返回 `{ name, args }`；缺省的可选字段保持 undefined，
 *   越界数值/未知枚举/非法数组元素**原样放行**，由业务层的 clampInt / 回落 / 过滤处理。
 *
 * 关键性质：本函数在调用任何业务函数之前完成，因此「类型错误」天然等于「零副作用」。
 */
export function prepareMcpToolCall(name: string, rawArgs: unknown): PreparedMcpToolCall | null {
  if (!Object.prototype.hasOwnProperty.call(MCP_TOOL_ARG_SCHEMAS, name)) return null;
  const toolName = name as McpToolName;
  // TS 无法把「联合键」与「联合 schema 的输出类型」关联起来（safeParse 在联合上不可调用），
  // 这里退化为最小结构类型调用；返回值的类型由 PreparedMcpToolCall 的映射类型保证。
  const schema = MCP_TOOL_ARG_SCHEMAS[toolName] as unknown as {
    safeParse: (input: unknown) => { success: true; data: unknown } | { success: false; error: z.ZodError };
  };
  const parsed = schema.safeParse(rawArgs ?? {});
  if (!parsed.success) throw new McpInvalidToolArgsError(name, toIssues(parsed.error));
  return { name: toolName, args: parsed.data } as PreparedMcpToolCall;
}
