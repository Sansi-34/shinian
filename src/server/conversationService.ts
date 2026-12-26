/**
 * 会话存储（DESKTOP-003A §03 + CONVERSATION-001 持久化与连续上下文修复）。
 *
 * 只做「发生过的事实」的持久化与读取，**不调用模型、不做授权判断**：
 *  - 授权在 ContextEngine / outboundGuard 里做，这里只把「当时真实的授权结论」记下来；
 *  - 模型调用在 conversationTurn.ts 里做，这里负责状态机、幂等性、活跃会话与长会话摘要的 SQLite 持久化。
 *
 * 硬规则：
 *  1. 会话与消息全部建在**租户库**（0027_conversations.sql）与 `workspace_settings`（0026）：
 *     一个 Vault = 一个租户库文件，天然按 Vault 隔离，且零新增 SQL 迁移，完全兼容桌面端迁移门禁。
 *  2. 消息的 `memory_derived` 必须落库：关闭长期记忆后，服务端据此拒绝把该条消息或含记忆的摘要回传，
 *     同时不清空聊天记录，也不破坏当前会话授权范围内的普通多轮对话。
 *  3. 中断/失败是真实状态（interrupted / failed），不允许事后伪装成 complete；
 *     流式输出支持增量落库，中断或异常重启后保留已落库的真实内容并标记 interrupted。
 *  4. 删除会话后立即中止在途生成，且所有迟到写入在写库前检查会话存在性，绝不重建已删会话。
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sqlite } from '../db/db';
import { assertRevision, page, pageInput, required, resourceId, revision } from './workspaceApi';

export const partnerModeName = z.enum(['auto', 'tutor', 'practice', 'thinking', 'free']);
export type PartnerModeName = z.infer<typeof partnerModeName>;

export const conversationStatusName = z.enum(['active', 'archived']);
export type ConversationStatus = z.infer<typeof conversationStatusName>;

/** 消息状态机：pending → streaming → complete | interrupted | failed。 */
export const messageStatusName = z.enum(['pending', 'streaming', 'complete', 'interrupted', 'failed']);
export type MessageStatus = z.infer<typeof messageStatusName>;

const text = (max: number) => z.string().trim().min(1).max(max);
const seq = z.union([
  z.number().int(),
  z.string().regex(/^\d+$/).transform(Number),
]).pipe(z.number().int().min(0).max(Number.MAX_SAFE_INTEGER));

const ACTIVE_CONVERSATION_KEY = 'active_conversation_id';
const SUMMARY_KEY_PREFIX = 'conv_summary:';
const CREATE_OP_KEY_PREFIX = 'conv_create_op:';

/** 长会话摘要默认保留的近期原文消息条数（约 5 轮）。 */
const DEFAULT_SUMMARY_KEEP_RECENT = 10;
const DEFAULT_SUMMARY_MAX_CHARS = 1100;
/** 避免历史消息中触发 outboundGuard 记忆结构标签。 */
const SUMMARY_TAG_ESCAPE_RE = /\[\s*(memory(?::[A-Za-z0-9_-]{1,200})?|topic_state|record|graph|resource)\s*\]/g;

export const conversationCreate = z.strictObject({
  title: z.string().trim().min(1).max(120).optional(),
  topicId: resourceId.optional(),
  partnerMode: partnerModeName.optional(),
  /** 幂等：同一 operationId 重复提交返回首次结果（若原会话未被删除）。 */
  operationId: z.string().trim().min(1).max(200).optional(),
  /** 是否同时设为当前 Vault 活跃会话（默认 true）。 */
  setActive: z.boolean().optional(),
});
export const conversationList = z.strictObject({
  ...pageInput,
  status: conversationStatusName.optional(),
  topicId: resourceId.optional(),
  q: text(120).optional(),
});
export const conversationEdit = z.strictObject({
  revision,
  title: z.string().trim().min(1).max(120).optional(),
  topicId: resourceId.nullable().optional(),
  partnerMode: partnerModeName.optional(),
  status: conversationStatusName.optional(),
}).refine((input) => Object.keys(input).length > 1);
export const messageList = z.strictObject({
  ...pageInput,
  /** 取 seq < beforeSeq 的消息（默认从最新往前翻）。 */
  beforeSeq: seq.optional(),
  /** 取 seq > afterSeq 的消息（用于中断后恢复/增量补齐）。 */
  afterSeq: seq.optional(),
});
export const activeConversationSet = z.strictObject({
  conversationId: resourceId.nullable(),
});

export type ConversationRow = {
  id: string; title: string; titleSource: 'auto' | 'user'; status: ConversationStatus;
  topicId: string | null; partnerMode: PartnerModeName; modelId: string | null;
  messageCount: number; lastMessageAt: number | null; archivedAt: number | null;
  revision: number; createdAt: number; updatedAt: number;
};

export type ConversationMessageRow = {
  id: string; conversationId: string; seq: number; role: 'user' | 'assistant'; content: string;
  status: MessageStatus; intent: string | null; partnerMode: string | null; policy: unknown;
  disclosure: unknown; sentRefs: string[]; citedRefs: string[];
  memoryDerived: boolean; allowMemory: boolean; sentItems: number;
  modelId: string | null; promptVersion: string | null; requestId: string | null;
  degraded: string | null; errorCode: string | null; createdAt: number; updatedAt: number;
};

/** 持久化长会话摘要的单视图结构（附完整来源追踪，永不删原文）。 */
export type ConversationSummaryVariant = {
  text: string;
  coveredFromSeq: number;
  coveredToSeq: number;
  sourceMessageIds: string[];
  sourceSeqs: number[];
  sourceCount: number;
  memoryDerived: boolean;
  updatedAt: number;
};

type StoredConversationSummary = {
  version: 1;
  conversationId: string;
  /** 仅由非 memoryDerived 消息提炼的干净摘要（关闭长期记忆时仍可安全用于连续上下文）。 */
  clean: ConversationSummaryVariant | null;
  /** 包含记忆派生回答的完整摘要（仅 allowMemory=true 时允许读取）。 */
  withMemory: ConversationSummaryVariant | null;
  updatedAt: number;
};

export type ConversationSummaryMeta = {
  coveredFromSeq: number;
  coveredToSeq: number;
  sourceMessageIds: string[];
  sourceCount: number;
  memoryDerived: boolean;
  updatedAt: number;
  text: string;
};

const selectConversation = `SELECT id, title, title_source AS titleSource, status,
  topic_id AS topicId, partner_mode AS partnerMode, model_id AS modelId,
  message_count AS messageCount, last_message_at AS lastMessageAt, archived_at AS archivedAt,
  revision, created_at AS createdAt, updated_at AS updatedAt FROM conversations`;

const selectMessage = `SELECT id, conversation_id AS conversationId, seq, role, content, status,
  intent, partner_mode AS partnerMode, policy_json AS policy, disclosure_json AS disclosure,
  sent_refs_json AS sentRefsJson, cited_refs_json AS citedRefsJson,
  memory_derived AS memoryDerived, allow_memory AS allowMemory, sent_items AS sentItems,
  model_id AS modelId, prompt_version AS promptVersion, request_id AS requestId,
  degraded, error_code AS errorCode, created_at AS createdAt, updated_at AS updatedAt
  FROM conversation_messages`;

type RawMessage = Omit<ConversationMessageRow, 'sentRefs' | 'citedRefs' | 'memoryDerived' | 'allowMemory' | 'policy' | 'disclosure'>
  & { sentRefsJson: string | null; citedRefsJson: string | null; memoryDerived: number; allowMemory: number; policy: string | null; disclosure: string | null };

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function readSetting(key: string): string | null {
  try {
    const row = sqlite.prepare('SELECT value FROM workspace_settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  } catch {
    return null;
  }
}

function writeSetting(key: string, value: string, now = Date.now()): void {
  sqlite.prepare(`INSERT INTO workspace_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(key, value, now);
}

function deleteSetting(key: string): void {
  sqlite.prepare('DELETE FROM workspace_settings WHERE key = ?').run(key);
}

function messageView(row: RawMessage): ConversationMessageRow {
  return {
    ...row,
    memoryDerived: row.memoryDerived === 1,
    allowMemory: row.allowMemory === 1,
    policy: parseJson<unknown>(row.policy, null),
    disclosure: parseJson<unknown>(row.disclosure, null),
    sentRefs: parseJson<string[]>(row.sentRefsJson, []),
    citedRefs: parseJson<string[]>(row.citedRefsJson, []),
  };
}

/** 确定性 Token 估算（CJK 约 0.75 token/字，ASCII 约 0.28 token/字符，偏保守防超支）。 */
export function estimateTokens(input: string): number {
  if (!input) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3000 && code <= 0x303f)
      || (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 0.75 + other * 0.28));
}

export function conversationExists(id: string): boolean {
  return Boolean(sqlite.prepare('SELECT 1 FROM conversations WHERE id = ?').get(id));
}

function conversationRow(id: string): ConversationRow {
  return required(
    sqlite.prepare(`${selectConversation} WHERE id = ?`).get(id) as ConversationRow | undefined,
    'conversation_not_found',
  );
}

export function getConversation(id: string): ConversationRow {
  return conversationRow(id);
}

export function getMessage(id: string): ConversationMessageRow | null {
  const raw = sqlite.prepare(`${selectMessage} WHERE id = ?`).get(id) as RawMessage | undefined;
  return raw ? messageView(raw) : null;
}

/** 标题确定性生成：不调用模型（避免为改个标题多付一次模型调用）。 */
export function deriveTitle(firstUserMessage: string): string {
  const flat = firstUserMessage.replace(/\s+/g, ' ').trim();
  if (flat.length === 0) return '新会话';
  return flat.length <= 24 ? flat : `${flat.slice(0, 24)}…`;
}

// ---- 启动中断恢复 & 活跃会话（按 Vault 持久化，免疫动态端口变化）--------------

/**
 * 服务启动 / 打开 Vault 库时调用：
 * 将上次进程异常退出遗留的 `pending`/`streaming` 助手消息如实标记为 `interrupted`，
 * 完整保留已经增量写入 SQLite 的真实文本，绝不伪装成 complete 也不清空已保存部分内容。
 */
export function recoverInterruptedTurns(): { recovered: number; messageIds: string[] } {
  return sqlite.transaction(() => {
    const rows = sqlite.prepare(`SELECT id, conversation_id AS conversationId, content
      FROM conversation_messages
      WHERE role = 'assistant' AND status IN ('pending', 'streaming')`).all() as Array<{
        id: string; conversationId: string; content: string;
      }>;
    if (rows.length === 0) return { recovered: 0, messageIds: [] };
    const now = Date.now();
    const update = sqlite.prepare(`UPDATE conversation_messages
      SET status = 'interrupted',
          degraded = COALESCE(degraded, 'interrupted'),
          error_code = COALESCE(error_code, 'interrupted_by_restart'),
          updated_at = ?
      WHERE id = ? AND status IN ('pending', 'streaming')`);
    for (const row of rows) {
      update.run(now, row.id);
    }
    return { recovered: rows.length, messageIds: rows.map((row) => row.id) };
  }).immediate();
}

/**
 * 获取当前 Vault 的活跃会话（SQLite 为唯一可信来源，不受 Electron 动态端口或浏览器存储清空影响）：
 *  - 若 `active_conversation_id` 明确存为 `''`（用户主动点「开启新对话」），返回 null；
 *  - 若指向有效 `active` 会话，返回该会话；
 *  - 若从未设置或指向的会话已被删除/归档，自动回落到最近一条 `active` 会话。
 */
export function getActiveConversation(): ConversationRow | null {
  const raw = readSetting(ACTIVE_CONVERSATION_KEY);
  if (raw === '') return null;
  if (raw) {
    const found = sqlite.prepare(`${selectConversation} WHERE id = ? AND status = 'active'`)
      .get(raw) as ConversationRow | undefined;
    if (found) return found;
  }
  const latest = sqlite.prepare(`${selectConversation}
    WHERE status = 'active'
    ORDER BY COALESCE(last_message_at, updated_at) DESC, id DESC
    LIMIT 1`).get() as ConversationRow | undefined;
  return latest ?? null;
}

export function setActiveConversationId(conversationId: string | null): ConversationRow | null {
  return sqlite.transaction(() => {
    if (conversationId === null) {
      writeSetting(ACTIVE_CONVERSATION_KEY, '');
      return null;
    }
    const row = conversationRow(conversationId);
    writeSetting(ACTIVE_CONVERSATION_KEY, row.id);
    return row;
  }).immediate();
}

// ---- 会话 CRUD --------------------------------------------------------------

export function createConversation(input: z.infer<typeof conversationCreate>) {
  return sqlite.transaction(() => {
    if (input.operationId) {
      const existingId = readSetting(`${CREATE_OP_KEY_PREFIX}${input.operationId}`);
      if (existingId && conversationExists(existingId)) {
        const existing = conversationRow(existingId);
        if (input.setActive !== false && existing.status === 'active') {
          writeSetting(ACTIVE_CONVERSATION_KEY, existing.id);
        }
        return existing;
      }
    }
    if (input.topicId) required(sqlite.prepare('SELECT 1 FROM topics WHERE id = ?').get(input.topicId), 'topic_not_found');
    const id = randomUUID();
    const t = Date.now();
    const titleSource = input.title ? 'user' : 'auto';
    sqlite.prepare(`INSERT INTO conversations
      (id, title, title_source, status, topic_id, partner_mode, model_id, message_count,
       last_message_at, archived_at, revision, created_at, updated_at)
      VALUES (?, ?, ?, 'active', ?, ?, NULL, 0, NULL, NULL, 1, ?, ?)`)
      .run(id, input.title ?? deriveTitle(''), titleSource, input.topicId ?? null, input.partnerMode ?? 'auto', t, t);
    if (input.operationId) {
      writeSetting(`${CREATE_OP_KEY_PREFIX}${input.operationId}`, id, t);
    }
    if (input.setActive !== false) {
      writeSetting(ACTIVE_CONVERSATION_KEY, id, t);
    }
    return conversationRow(id);
  }).immediate();
}

export function listConversations(input: z.infer<typeof conversationList>) {
  const { limit = 20, offset = 0 } = input;
  const rows = sqlite.prepare(`${selectConversation}
    WHERE (? IS NULL OR status = ?)
      AND (? IS NULL OR topic_id = ?)
      AND (
        ? IS NULL
        OR instr(lower(title), lower(?)) > 0
        OR EXISTS (
          SELECT 1 FROM conversation_messages m
          WHERE m.conversation_id = conversations.id
            AND instr(lower(m.content), lower(?)) > 0
        )
      )
    ORDER BY COALESCE(last_message_at, updated_at) DESC, id DESC
    LIMIT ? OFFSET ?`)
    .all(
      input.status ?? null, input.status ?? null,
      input.topicId ?? null, input.topicId ?? null,
      input.q ?? null, input.q ?? null, input.q ?? null,
      limit + 1, offset,
    ) as ConversationRow[];
  return page(rows, limit, offset);
}

export function editConversation(id: string, input: z.infer<typeof conversationEdit>) {
  return sqlite.transaction(() => {
    const current = conversationRow(id);
    assertRevision(current.revision, input.revision);
    if (input.topicId) required(sqlite.prepare('SELECT 1 FROM topics WHERE id = ?').get(input.topicId), 'topic_not_found');
    const status = input.status ?? current.status;
    const archivedAt = status === 'archived'
      ? (current.archivedAt ?? Date.now())
      : null;
    sqlite.prepare(`UPDATE conversations SET title = ?, title_source = ?, status = ?, topic_id = ?,
        partner_mode = ?, archived_at = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
      .run(
        input.title ?? current.title,
        input.title === undefined ? current.titleSource : 'user',
        status,
        input.topicId === undefined ? current.topicId : input.topicId,
        input.partnerMode ?? current.partnerMode,
        archivedAt,
        Date.now(), id,
      );
    // 归档当前活跃会话时，清掉活跃指针以便下次自然回落其他活跃会话
    if (status === 'archived' && readSetting(ACTIVE_CONVERSATION_KEY) === id) {
      deleteSetting(ACTIVE_CONVERSATION_KEY);
    }
    return conversationRow(id);
  }).immediate();
}

/** 删除会话：先中止在途生成，再连带删除消息（外键 CASCADE）、摘要、幂等映射与主来源记忆。 */
export function deleteConversation(id: string, expectedRevision: number): void {
  // 1) 立即取消该会话上正在进行的生成任务，防止迟到回调继续写库
  cancelTurn(id);
  sqlite.transaction(() => {
    const current = conversationRow(id);
    assertRevision(current.revision, expectedRevision);
    sqlite.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    deleteSetting(`${SUMMARY_KEY_PREFIX}${id}`);
    sqlite.prepare(`DELETE FROM workspace_settings WHERE key LIKE ? AND value = ?`)
      .run(`${CREATE_OP_KEY_PREFIX}%`, id);
    if (readSetting(ACTIVE_CONVERSATION_KEY) === id) {
      deleteSetting(ACTIVE_CONVERSATION_KEY);
    }
  }).immediate();
}

export function listMessages(conversationId: string, input: z.infer<typeof messageList>) {
  const { limit = 30, offset = 0 } = input;
  conversationRow(conversationId);
  const rows = sqlite.prepare(`${selectMessage}
    WHERE conversation_id = ?
      AND (? IS NULL OR seq < ?)
      AND (? IS NULL OR seq > ?)
    ORDER BY seq DESC
    LIMIT ? OFFSET ?`)
    .all(
      conversationId,
      input.beforeSeq ?? null, input.beforeSeq ?? null,
      input.afterSeq ?? null, input.afterSeq ?? null,
      limit + 1, offset,
    ) as RawMessage[];
  // 时间正序返回，便于前端直接渲染；分页游标仍以 seq 为准。
  const items = rows.slice(0, limit).map(messageView).sort((a, b) => a.seq - b.seq);
  return {
    items,
    limit,
    offset,
    nextOffset: rows.length > limit ? offset + limit : null,
    nextBeforeSeq: rows.length > limit ? items[0]?.seq ?? null : null,
  };
}

function nextSeq(conversationId: string): number {
  const row = sqlite.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM conversation_messages WHERE conversation_id = ?')
    .get(conversationId) as { seq: number };
  return row.seq + 1;
}

function touchConversation(conversationId: string, now: number, modelId?: string | null): void {
  if (modelId !== undefined) {
    sqlite.prepare(`UPDATE conversations SET message_count = message_count + 1,
        model_id = COALESCE(?, model_id), last_message_at = ?, updated_at = ? WHERE id = ?`)
      .run(modelId, now, now, conversationId);
  } else {
    sqlite.prepare(`UPDATE conversations SET message_count = message_count + 1,
        last_message_at = ?, updated_at = ? WHERE id = ?`).run(now, now, conversationId);
  }
}

/** 按幂等 operationId 查找已经落库的用户消息及其紧邻的助手消息（防止网络重试重复写入）。 */
export function findTurnByOperationId(
  conversationId: string,
  operationId: string,
): { userMessage: ConversationMessageRow; assistantMessage: ConversationMessageRow | null } | null {
  if (!operationId.trim()) return null;
  const userRaw = sqlite.prepare(`${selectMessage}
    WHERE conversation_id = ? AND role = 'user' AND request_id = ?
    ORDER BY seq ASC LIMIT 1`).get(conversationId, operationId) as RawMessage | undefined;
  if (!userRaw) return null;
  const userMessage = messageView(userRaw);
  const nextRaw = sqlite.prepare(`${selectMessage}
    WHERE conversation_id = ? AND seq > ?
    ORDER BY seq ASC LIMIT 1`).get(conversationId, userMessage.seq) as RawMessage | undefined;
  const assistantMessage = nextRaw && nextRaw.role === 'assistant' ? messageView(nextRaw) : null;
  return { userMessage, assistantMessage };
}

/** 查找失败/中断后可用于原地重试的 (userMessage, assistantMessage) 对，绝不重复插用户消息。 */
export function findRetryTarget(
  conversationId: string,
  targetMessageId?: string,
): { userMessage: ConversationMessageRow; assistantMessage: ConversationMessageRow | null } {
  conversationRow(conversationId);
  if (targetMessageId) {
    const raw = required(
      sqlite.prepare(`${selectMessage} WHERE id = ? AND conversation_id = ?`)
        .get(targetMessageId, conversationId) as RawMessage | undefined,
      'message_not_found',
    );
    const target = messageView(raw);
    if (target.role === 'assistant') {
      const prevUserRaw = required(
        sqlite.prepare(`${selectMessage}
          WHERE conversation_id = ? AND role = 'user' AND seq < ?
          ORDER BY seq DESC LIMIT 1`).get(conversationId, target.seq) as RawMessage | undefined,
        'retry_user_message_not_found',
      );
      return { userMessage: messageView(prevUserRaw), assistantMessage: target };
    }
    const nextRaw = sqlite.prepare(`${selectMessage}
      WHERE conversation_id = ? AND seq > ?
      ORDER BY seq ASC LIMIT 1`).get(conversationId, target.seq) as RawMessage | undefined;
    return {
      userMessage: target,
      assistantMessage: nextRaw && nextRaw.role === 'assistant' ? messageView(nextRaw) : null,
    };
  }

  // 默认取会话中最新一条消息
  const lastRaw = required(
    sqlite.prepare(`${selectMessage} WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1`)
      .get(conversationId) as RawMessage | undefined,
    'message_not_found',
  );
  const last = messageView(lastRaw);
  if (last.role === 'user') {
    return { userMessage: last, assistantMessage: null };
  }
  const prevUserRaw = required(
    sqlite.prepare(`${selectMessage}
      WHERE conversation_id = ? AND role = 'user' AND seq < ?
      ORDER BY seq DESC LIMIT 1`).get(conversationId, last.seq) as RawMessage | undefined,
    'retry_user_message_not_found',
  );
  return { userMessage: messageView(prevUserRaw), assistantMessage: last };
}

/** 记录用户原话（确定性写入，不经模型判断）。首条消息顺带生成标题；支持 operationId 幂等。 */
export function appendUserMessage(
  conversationId: string,
  content: string,
  options?: { operationId?: string | null },
) {
  return sqlite.transaction(() => {
    const conversation = conversationRow(conversationId);
    const opId = options?.operationId?.trim() || null;
    if (opId) {
      const existing = sqlite.prepare(`${selectMessage}
        WHERE conversation_id = ? AND role = 'user' AND request_id = ?
        ORDER BY seq ASC LIMIT 1`).get(conversationId, opId) as RawMessage | undefined;
      if (existing) return messageView(existing);
    }
    const t = Date.now();
    const id = randomUUID();
    const seqNo = nextSeq(conversationId);
    sqlite.prepare(`INSERT INTO conversation_messages
      (id, conversation_id, seq, role, content, status, intent, partner_mode, policy_json,
       disclosure_json, sent_refs_json, cited_refs_json, memory_derived, allow_memory, sent_items,
       model_id, prompt_version, request_id, degraded, error_code, created_at, updated_at)
      VALUES (?, ?, ?, 'user', ?, 'complete', NULL, ?, NULL, NULL, NULL, NULL, 0, 1, 0,
              NULL, NULL, ?, NULL, NULL, ?, ?)`)
      .run(id, conversationId, seqNo, content, conversation.partnerMode, opId, t, t);
    if (conversation.titleSource === 'auto' && conversation.messageCount === 0) {
      sqlite.prepare(`UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?`)
        .run(deriveTitle(content), t, conversationId);
    }
    touchConversation(conversationId, t);
    if (conversation.status === 'active') {
      writeSetting(ACTIVE_CONVERSATION_KEY, conversationId, t);
    }
    return messageView(sqlite.prepare(`${selectMessage} WHERE id = ?`).get(id) as RawMessage);
  }).immediate();
}

/** 开一条助手消息（pending），返回其 id：流式过程中持续更新，中断/失败都有明确落点。 */
export function beginAssistantMessage(input: {
  conversationId: string;
  partnerMode: string;
  intent: string;
  modelId: string | null;
  promptVersion: string;
  requestId: string;
  policy: unknown;
}) {
  return sqlite.transaction(() => {
    conversationRow(input.conversationId);
    const t = Date.now();
    const id = randomUUID();
    const seqNo = nextSeq(input.conversationId);
    sqlite.prepare(`INSERT INTO conversation_messages
      (id, conversation_id, seq, role, content, status, intent, partner_mode, policy_json,
       disclosure_json, sent_refs_json, cited_refs_json, memory_derived, allow_memory, sent_items,
       model_id, prompt_version, request_id, degraded, error_code, created_at, updated_at)
      VALUES (?, ?, ?, 'assistant', '', 'pending', ?, ?, ?, NULL, NULL, NULL, 0, 1, 0, ?, ?, ?, NULL, NULL, ?, ?)`)
      .run(
        id, input.conversationId, seqNo, input.intent, input.partnerMode,
        JSON.stringify(input.policy ?? null), input.modelId, input.promptVersion, input.requestId, t, t,
      );
    touchConversation(input.conversationId, t, input.modelId);
    return messageView(sqlite.prepare(`${selectMessage} WHERE id = ?`).get(id) as RawMessage);
  }).immediate();
}

/** 原地重置一条已失败或已中断的助手消息准备重试（不重复创建用户或助手消息行）。 */
export function resetAssistantMessageForRetry(
  id: string,
  input: {
    partnerMode: string;
    intent: string;
    modelId: string | null;
    promptVersion: string;
    requestId: string;
  },
): ConversationMessageRow {
  return sqlite.transaction(() => {
    const existing = required(
      sqlite.prepare(`${selectMessage} WHERE id = ?`).get(id) as RawMessage | undefined,
      'message_not_found',
    );
    conversationRow(existing.conversationId);
    const t = Date.now();
    sqlite.prepare(`UPDATE conversation_messages SET
        content = '', status = 'pending', intent = ?, partner_mode = ?,
        policy_json = NULL, disclosure_json = NULL, sent_refs_json = NULL, cited_refs_json = NULL,
        memory_derived = 0, allow_memory = 1, sent_items = 0,
        model_id = ?, prompt_version = ?, request_id = ?,
        degraded = NULL, error_code = NULL, updated_at = ?
      WHERE id = ?`)
      .run(
        input.intent, input.partnerMode, input.modelId, input.promptVersion,
        input.requestId, t, id,
      );
    sqlite.prepare(`UPDATE conversations SET model_id = COALESCE(?, model_id), updated_at = ? WHERE id = ?`)
      .run(input.modelId, t, existing.conversationId);
    return messageView(sqlite.prepare(`${selectMessage} WHERE id = ?`).get(id) as RawMessage);
  }).immediate();
}

export type AssistantPatch = {
  content?: string;
  status?: MessageStatus;
  intent?: string | null;
  disclosure?: unknown;
  sentRefs?: string[];
  citedRefs?: string[];
  memoryDerived?: boolean;
  allowMemory?: boolean;
  sentItems?: number;
  degraded?: string | null;
  errorCode?: string | null;
  policy?: unknown;
  modelId?: string | null;
};

export function patchAssistantMessage(id: string, patch: AssistantPatch) {
  const updated = patchAssistantMessageIfExists(id, patch);
  return required(updated ?? undefined, 'message_not_found');
}

/**
 * 安全更新助手消息：若会话已被删除（级联清除了消息），直接返回 null 绝不重建也不抛崩溃异常。
 */
export function patchAssistantMessageIfExists(id: string, patch: AssistantPatch): ConversationMessageRow | null {
  return sqlite.transaction(() => {
    const row = sqlite.prepare(`${selectMessage} WHERE id = ?`).get(id) as RawMessage | undefined;
    if (!row) return null;
    if (!conversationExists(row.conversationId)) return null;
    const json = (value: unknown) => (value === undefined ? null : JSON.stringify(value));
    const now = Date.now();
    sqlite.prepare(`UPDATE conversation_messages SET
        content = ?, status = ?,
        intent = COALESCE(?, intent),
        disclosure_json = COALESCE(?, disclosure_json),
        sent_refs_json = COALESCE(?, sent_refs_json),
        cited_refs_json = COALESCE(?, cited_refs_json),
        policy_json = COALESCE(?, policy_json),
        memory_derived = ?, allow_memory = ?, sent_items = ?,
        model_id = COALESCE(?, model_id),
        degraded = ?, error_code = ?, updated_at = ?
      WHERE id = ?`)
      .run(
        patch.content ?? row.content,
        patch.status ?? row.status,
        patch.intent === undefined ? null : patch.intent,
        json(patch.disclosure),
        patch.sentRefs === undefined ? null : JSON.stringify(patch.sentRefs),
        patch.citedRefs === undefined ? null : JSON.stringify(patch.citedRefs),
        json(patch.policy),
        patch.memoryDerived === undefined ? row.memoryDerived : Number(patch.memoryDerived),
        patch.allowMemory === undefined ? row.allowMemory : Number(patch.allowMemory),
        patch.sentItems ?? row.sentItems,
        patch.modelId ?? null,
        patch.degraded === undefined ? row.degraded : patch.degraded,
        patch.errorCode === undefined ? row.errorCode : patch.errorCode,
        now, id,
      );
    sqlite.prepare(`UPDATE conversations SET
        model_id = COALESCE(?, model_id),
        last_message_at = MAX(COALESCE(last_message_at, 0), ?),
        updated_at = ?
      WHERE id = ?`).run(patch.modelId ?? null, now, now, row.conversationId);
    const refreshed = sqlite.prepare(`${selectMessage} WHERE id = ?`).get(id) as RawMessage | undefined;
    return refreshed ? messageView(refreshed) : null;
  }).immediate();
}

/** 流式增量落库：仅在消息仍处于 pending/streaming 且所属会话存在时写入最新内容。 */
export function saveAssistantStreamProgress(id: string, content: string): boolean {
  try {
    const info = sqlite.prepare(`UPDATE conversation_messages
      SET content = ?, status = 'streaming', updated_at = ?
      WHERE id = ? AND status IN ('pending', 'streaming')`)
      .run(content, Date.now(), id);
    return info.changes > 0;
  } catch {
    return false;
  }
}

// ---- 进行中的轮次（脱离页面生命周期，支持查询状态、取消与跨页重连）------------

export type InflightEventListener = {
  onStatus?: (status: MessageStatus, message: ConversationMessageRow) => void;
  onDelta?: (visibleText: string) => void;
};

export type InflightTurnRecord = {
  messageId: string;
  userMessageId: string | null;
  conversationId: string;
  controller: AbortController;
  startedAt: number;
  status: MessageStatus;
  partialContent: string;
  operationId: string | null;
  listeners: Set<InflightEventListener>;
  promise: Promise<unknown> | null;
};

const inflight = new Map<string, InflightTurnRecord>();

export function registerTurn(input: {
  conversationId: string;
  messageId: string;
  userMessageId?: string | null;
  controller: AbortController;
  operationId?: string | null;
  promise?: Promise<unknown> | null;
}): InflightTurnRecord {
  const rec: InflightTurnRecord = {
    messageId: input.messageId,
    userMessageId: input.userMessageId ?? null,
    conversationId: input.conversationId,
    controller: input.controller,
    startedAt: Date.now(),
    status: 'pending',
    partialContent: '',
    operationId: input.operationId ?? null,
    listeners: new Set(),
    promise: input.promise ?? null,
  };
  inflight.set(input.conversationId, rec);
  return rec;
}

export function setInflightPromise(conversationId: string, promise: Promise<unknown>): void {
  const rec = inflight.get(conversationId);
  if (rec) rec.promise = promise;
}

export function getInflightRecord(conversationId: string): InflightTurnRecord | null {
  return inflight.get(conversationId) ?? null;
}

export function notifyInflightStatus(
  conversationId: string,
  status: MessageStatus,
  message: ConversationMessageRow,
): void {
  const rec = inflight.get(conversationId);
  if (rec && rec.messageId === message.id) {
    rec.status = status;
    if (message.content) rec.partialContent = message.content;
    for (const listener of [...rec.listeners]) {
      try {
        listener.onStatus?.(status, message);
      } catch {
        // 单个客户端监听失效绝不影响后台落库任务
      }
    }
  }
}

export function notifyInflightDelta(conversationId: string, messageId: string, visibleText: string): void {
  const rec = inflight.get(conversationId);
  if (rec && rec.messageId === messageId) {
    rec.status = 'streaming';
    rec.partialContent = visibleText;
    for (const listener of [...rec.listeners]) {
      try {
        listener.onDelta?.(visibleText);
      } catch {
        // 单个客户端监听失效绝不影响后台落库任务
      }
    }
  }
}

export function subscribeInflightTurn(
  conversationId: string,
  listener: InflightEventListener,
): () => void {
  const rec = inflight.get(conversationId);
  if (!rec) return () => {};
  rec.listeners.add(listener);
  return () => {
    rec.listeners.delete(listener);
  };
}

export function releaseTurn(conversationId: string, messageId?: string): void {
  const current = inflight.get(conversationId);
  if (!current) return;
  if (messageId && current.messageId !== messageId) return;
  current.listeners.clear();
  inflight.delete(conversationId);
}

export function inflightTurn(conversationId: string): { messageId: string; startedAt: number } | null {
  const turn = inflight.get(conversationId);
  return turn ? { messageId: turn.messageId, startedAt: turn.startedAt } : null;
}

/** 用户主动中断或删除会话：仅真在跑的那一轮返回 cancelled=true；若库中残留僵死 pending/streaming 则顺手收敛为 interrupted。 */
export function cancelTurn(conversationId: string): { cancelled: boolean; messageId: string | null } {
  const turn = inflight.get(conversationId);
  if (turn) { turn.controller.abort(); return { cancelled: true, messageId: turn.messageId }; }
  try {
    sqlite.prepare(`UPDATE conversation_messages SET status = 'interrupted', degraded = COALESCE(degraded, 'interrupted'), error_code = COALESCE(error_code, 'cancelled'), updated_at = ? WHERE conversation_id = ? AND role = 'assistant' AND status IN ('pending', 'streaming')`).run(Date.now(), conversationId);
  } catch { /* ignore */ }
  return { cancelled: false, messageId: null };
}

export function cancelAllTurns(): number {
  let count = 0;
  for (const [conversationId, turn] of [...inflight.entries()]) {
    count += 1; turn.controller.abort();
    patchAssistantMessageIfExists(turn.messageId, { status: 'interrupted', ...(turn.partialContent ? { content: turn.partialContent } : {}), degraded: 'interrupted', errorCode: 'interrupted_by_shutdown' });
    releaseTurn(conversationId, turn.messageId);
  }
  return count;
}

export type ConversationStatusSnapshot = {
  conversationId: string;
  generating: boolean;
  activeMessageId: string | null;
  userMessageId: string | null;
  status: MessageStatus | 'idle';
  content: string;
  startedAt: number | null;
  errorCode: string | null;
  degraded: string | null;
  lastMessage: ConversationMessageRow | null;
  summary: ConversationSummaryMeta | null;
};

/** 查询会话当前实时生成状态（优先反映在途任务，否则回落 SQLite 最新消息真实状态）。 */
export function getConversationStatus(
  conversationId: string,
  options?: { allowMemory?: boolean },
): ConversationStatusSnapshot {
  conversationRow(conversationId);
  const running = inflight.get(conversationId) ?? null;
  const lastRaw = sqlite.prepare(`${selectMessage}
    WHERE conversation_id = ? ORDER BY seq DESC LIMIT 1`).get(conversationId) as RawMessage | undefined;
  const lastMessage = lastRaw ? messageView(lastRaw) : null;
  const summary = getConversationSummary(conversationId, options?.allowMemory === true);
  if (running) {
    return {
      conversationId,
      generating: true,
      activeMessageId: running.messageId,
      userMessageId: running.userMessageId,
      status: running.status,
      content: running.partialContent || lastMessage?.content || '',
      startedAt: running.startedAt,
      errorCode: null,
      degraded: null,
      lastMessage,
      summary,
    };
  }
  return {
    conversationId,
    generating: false,
    activeMessageId: null,
    userMessageId: null,
    status: lastMessage?.status ?? 'idle',
    content: lastMessage?.content ?? '',
    startedAt: null,
    errorCode: lastMessage?.errorCode ?? null,
    degraded: lastMessage?.degraded ?? null,
    lastMessage,
    summary,
  };
}

// ---- 长会话持久化摘要（来源可追溯、不删原文、记忆权限严格隔离）----------------

function sanitizeSummaryLine(raw: string, escapeTags: boolean): string {
  const flat = raw.replace(/\s+/g, ' ').trim();
  if (!escapeTags) return flat;
  // 防止干净摘要的文本里无意残留方括号结构标记触发记忆出站误报
  return flat.replace(SUMMARY_TAG_ESCAPE_RE, '($1)');
}

function buildSummaryVariant(
  messages: ConversationMessageRow[],
  maxChars: number,
  escapeMemoryTags: boolean,
): ConversationSummaryVariant | null {
  const eligible = messages.filter((m) => m.content.trim().length > 0);
  if (eligible.length === 0) return null;

  const memoryDerived = eligible.some((m) => m.role === 'assistant' && m.memoryDerived);
  const perLineMax = Math.max(48, Math.min(140, Math.floor(maxChars / Math.max(4, Math.min(eligible.length, 16)))));
  const lines: string[] = [];
  let usedChars = 0;

  // 首尾兼顾：保留最早建立目标的 2 条 + 尽可能多的后续关键消息，始终按 seq 正序组织
  const headCount = Math.min(2, eligible.length);
  const head = eligible.slice(0, headCount);
  const tail = eligible.slice(headCount);
  const selectedIndices = new Set<number>();

  const formatLine = (m: ConversationMessageRow) => {
    const prefix = m.role === 'user' ? `U#${m.seq}` : `A#${m.seq}`;
    const body = sanitizeSummaryLine(m.content, escapeMemoryTags);
    const clipped = body.length > perLineMax ? `${body.slice(0, perLineMax - 1)}…` : body;
    return `${prefix}: ${clipped}`;
  };

  for (let i = 0; i < head.length; i += 1) {
    const line = formatLine(head[i]!);
    if (usedChars + line.length + 1 <= maxChars) {
      selectedIndices.add(i);
      usedChars += line.length + 1;
    }
  }
  for (let idx = tail.length - 1; idx >= 0; idx -= 1) {
    const globalIdx = headCount + idx;
    const line = formatLine(tail[idx]!);
    if (usedChars + line.length + 1 <= maxChars) {
      selectedIndices.add(globalIdx);
      usedChars += line.length + 1;
    }
  }

  const ordered = [...selectedIndices].sort((a, b) => a - b);
  for (const idx of ordered) {
    lines.push(formatLine(eligible[idx]!));
  }
  if (lines.length === 0) {
    const first = eligible[0]!;
    const fallback = `${first.role === 'user' ? 'U' : 'A'}#${first.seq}: ${sanitizeSummaryLine(first.content, escapeMemoryTags).slice(0, Math.max(24, maxChars - 12))}`;
    lines.push(fallback);
  }

  return {
    text: lines.join('\n'),
    coveredFromSeq: eligible[0]!.seq,
    coveredToSeq: eligible[eligible.length - 1]!.seq,
    sourceMessageIds: eligible.map((m) => m.id),
    sourceSeqs: eligible.map((m) => m.seq),
    sourceCount: eligible.length,
    memoryDerived,
    updatedAt: Date.now(),
  };
}

function readStoredSummary(conversationId: string): StoredConversationSummary | null {
  const raw = readSetting(`${SUMMARY_KEY_PREFIX}${conversationId}`);
  if (!raw) return null;
  const parsed = parseJson<StoredConversationSummary | null>(raw, null);
  if (!parsed || parsed.version !== 1 || parsed.conversationId !== conversationId) return null;
  return parsed;
}

/**
 * 读取已持久化的长会话摘要（严格按 allowMemory 选视图）：
 *  - allowMemory=false：只允许读取 `clean`（不含任何 memoryDerived 消息）；
 *  - allowMemory=true：优先返回 `withMemory`，否则 `clean`。
 */
export function getConversationSummary(
  conversationId: string,
  allowMemory: boolean,
): ConversationSummaryMeta | null {
  const stored = readStoredSummary(conversationId);
  if (!stored) return null;
  const chosen = allowMemory
    ? (stored.withMemory ?? stored.clean)
    : (stored.clean && !stored.clean.memoryDerived ? stored.clean : null);
  if (!chosen) return null;
  return {
    coveredFromSeq: chosen.coveredFromSeq,
    coveredToSeq: chosen.coveredToSeq,
    sourceMessageIds: [...chosen.sourceMessageIds],
    sourceCount: chosen.sourceCount,
    memoryDerived: chosen.memoryDerived,
    updatedAt: chosen.updatedAt,
    text: chosen.text,
  };
}

/**
 * 基于已保存的原始消息增量生成/更新长会话摘要（存入 workspace_settings，**绝不删除或改写任何原始消息**）。
 * 分别生成 clean（无记忆派生内容）与 withMemory（完整）两份摘要，确保关闭长期记忆时绝不通过摘要绕过授权。
 */
export function refreshConversationSummary(
  conversationId: string,
  options?: { keepRecentMessages?: number; maxSummaryChars?: number },
): StoredConversationSummary | null {
  if (!conversationExists(conversationId)) return null;
  const keepRecent = Math.max(4, options?.keepRecentMessages ?? DEFAULT_SUMMARY_KEEP_RECENT);
  const maxChars = Math.max(240, options?.maxSummaryChars ?? DEFAULT_SUMMARY_MAX_CHARS);

  const rawRows = sqlite.prepare(`${selectMessage}
    WHERE conversation_id = ? AND status IN ('complete', 'interrupted')
    ORDER BY seq ASC`).all(conversationId) as RawMessage[];
  const all = rawRows.map(messageView).filter((m) => m.content.trim().length > 0);
  if (all.length <= keepRecent) {
    deleteSetting(`${SUMMARY_KEY_PREFIX}${conversationId}`);
    return null;
  }

  const older = all.slice(0, all.length - keepRecent);
  const olderClean = older.filter((m) => !(m.role === 'assistant' && m.memoryDerived));
  const cleanVariant = buildSummaryVariant(olderClean, maxChars, true);
  const withMemoryVariant = older.some((m) => m.role === 'assistant' && m.memoryDerived)
    ? buildSummaryVariant(older, maxChars, false)
    : cleanVariant;

  const now = Date.now();
  const payload: StoredConversationSummary = {
    version: 1,
    conversationId,
    clean: cleanVariant,
    withMemory: withMemoryVariant,
    updatedAt: now,
  };
  writeSetting(`${SUMMARY_KEY_PREFIX}${conversationId}`, JSON.stringify(payload), now);
  return payload;
}

// ---- 历史窗口（供上下文引擎、工具循环与模型）---------------------------------

export type ConversationTurn = { role: 'user' | 'assistant'; content: string; seq: number; memoryDerived: boolean };

export type ConversationHistory = {
  turns: ConversationTurn[];
  /** 长会话早期消息摘要（附来源消息 ID 与 seq 范围；仅在超出近期窗口时出现，绝不删原文）。 */
  summary: ConversationSummaryMeta | null;
  /** 被预算裁掉的历史条数。 */
  droppedByBudget: number;
  /** 因关闭长期记忆被扣留的助手消息条数（这些内容一个字都不回传）。 */
  withheldByMemory: number;
  usedChars: number;
  usedTokens: number;
  tokenBudget: number;
  /** 真实存在的最近一条消息 seq，便于前端定位。 */
  lastSeq: number;
};

/**
 * 取当前会话的短期上下文。与长期记忆严格分开：
 *  - 短期上下文只来自本会话消息，支持 `beforeSeq` 排除当前刚落库的本轮用户消息；
 *  - 同样受记忆闸门约束（allowMemory=false 时，含 memoryDerived 的历史回复和记忆摘要均不回传）；
 *  - 同时受字符预算 + Token 估算预算双控，近期原文优先保留，更早期消息由可追溯来源的摘要补充，绝不删原文。
 */
export function conversationHistory(
  conversationId: string,
  options: {
    maxMessages: number;
    maxChars: number;
    maxTokens?: number;
    allowMemory: boolean;
    /** 排除 seq >= beforeSeq 的消息（避免把当前轮刚写入的用户原话重复注入历史）。 */
    beforeSeq?: number;
  },
): ConversationHistory {
  conversationRow(conversationId);
  const rows = sqlite.prepare(`${selectMessage}
    WHERE conversation_id = ?
      AND status IN ('complete', 'interrupted')
      AND (? IS NULL OR seq < ?)
    ORDER BY seq DESC`)
    .all(conversationId, options.beforeSeq ?? null, options.beforeSeq ?? null) as RawMessage[];

  const totalCharBudget = Math.max(0, options.maxChars);
  const totalTokenBudget = Math.max(0, options.maxTokens ?? Math.ceil(totalCharBudget * 0.72));

  if (options.maxMessages <= 0 || totalCharBudget <= 0 || totalTokenBudget <= 0) {
    let withheldByMemory = 0;
    let droppedByBudget = 0;
    for (const raw of rows) {
      const row = messageView(raw);
      if (row.role === 'assistant' && row.memoryDerived && !options.allowMemory) withheldByMemory += 1;
      else if (row.content.trim().length > 0) droppedByBudget += 1;
    }
    return {
      turns: [],
      summary: null,
      droppedByBudget,
      withheldByMemory,
      usedChars: 0,
      usedTokens: 0,
      tokenBudget: totalTokenBudget,
      lastSeq: rows.length > 0 ? rows[0]!.seq : 0,
    };
  }

  // 先做一趟记忆权限过滤，分离出全部允许当前轮看到的候选历史（倒序：最新在前）
  const eligibleDesc: ConversationMessageRow[] = [];
  let withheldByMemory = 0;
  for (const raw of rows) {
    const row = messageView(raw);
    if (row.role === 'assistant' && row.memoryDerived && !options.allowMemory) {
      withheldByMemory += 1;
      continue;
    }
    if (row.content.trim().length === 0) continue;
    eligibleDesc.push(row);
  }

  // 若总数可能超出预算，为早期摘要预留最多 25% 预算（最多 1000 字符），优先保证近期消息原文完整！
  const reserveSummaryChars = eligibleDesc.length > options.maxMessages
    ? Math.min(1000, Math.floor(totalCharBudget * 0.25))
    : 0;
  const turnsCharBudget = Math.max(200, totalCharBudget - reserveSummaryChars);
  const turnsTokenBudget = Math.max(120, Math.floor(totalTokenBudget * (turnsCharBudget / Math.max(1, totalCharBudget))));

  const turns: ConversationTurn[] = [];
  const droppedEligibleDesc: ConversationMessageRow[] = [];
  let usedChars = 0;
  let usedTokens = 0;
  let budgetClosed = false;

  for (const row of eligibleDesc) {
    const msgTokens = estimateTokens(row.content);
    if (
      budgetClosed
      || turns.length >= options.maxMessages
      || usedChars + row.content.length > turnsCharBudget
      || usedTokens + msgTokens > turnsTokenBudget
    ) {
      // 一旦有一条较新消息超出预算，不再跳过它去塞更老的短消息，保证近期连续窗口不出现时间断层
      budgetClosed = true;
      droppedEligibleDesc.push(row);
      continue;
    }
    usedChars += row.content.length;
    usedTokens += msgTokens;
    turns.push({ role: row.role, content: row.content, seq: row.seq, memoryDerived: row.memoryDerived });
  }
  turns.reverse();

  let summary: ConversationSummaryMeta | null = null;
  if (droppedEligibleDesc.length > 0) {
    const remainingChars = Math.max(0, totalCharBudget - usedChars);
    const remainingTokens = Math.max(0, totalTokenBudget - usedTokens);
    const summaryCap = Math.min(remainingChars, Math.floor(remainingTokens / 0.72), DEFAULT_SUMMARY_MAX_CHARS);
    if (summaryCap >= 120) {
      const olderAsc = [...droppedEligibleDesc].reverse();
      const earliestTurnSeq = turns.length > 0 ? turns[0]!.seq : Number.MAX_SAFE_INTEGER;
      // 优先复用持久化摘要（且覆盖范围严格不与近期原文重叠），否则按当前精确早期集合即时构建
      const stored = getConversationSummary(conversationId, options.allowMemory);
      if (
        stored
        && stored.coveredToSeq < earliestTurnSeq
        && stored.coveredToSeq === olderAsc[olderAsc.length - 1]!.seq
        && stored.text.length <= summaryCap
        && estimateTokens(stored.text) <= remainingTokens
      ) {
        summary = stored;
      } else {
        const built = buildSummaryVariant(olderAsc, summaryCap, !options.allowMemory);
        if (built && estimateTokens(built.text) <= remainingTokens) {
          summary = {
            coveredFromSeq: built.coveredFromSeq,
            coveredToSeq: built.coveredToSeq,
            sourceMessageIds: built.sourceMessageIds,
            sourceCount: built.sourceCount,
            memoryDerived: built.memoryDerived,
            updatedAt: built.updatedAt,
            text: built.text,
          };
        }
      }
      if (summary) {
        usedChars += summary.text.length;
        usedTokens += estimateTokens(summary.text);
      }
    }
  }

  return {
    turns,
    summary,
    droppedByBudget: droppedEligibleDesc.length,
    withheldByMemory,
    usedChars,
    usedTokens,
    tokenBudget: totalTokenBudget,
    lastSeq: rows.length > 0 ? rows[0]!.seq : 0,
  };
}

/** 只有一个主题/会话候选时用它取摘要（用于「继续昨天的实验」这类历史指代）。 */
export function conversationSnippet(conversationId: string, options: { allowMemory: boolean; maxChars: number }): string {
  const rows = sqlite.prepare(`${selectMessage}
    WHERE conversation_id = ? AND status IN ('complete', 'interrupted')
    ORDER BY seq DESC LIMIT 6`)
    .all(conversationId) as RawMessage[];
  const parts: string[] = [];
  let used = 0;
  for (const raw of rows) {
    const row = messageView(raw);
    if (row.role === 'assistant' && row.memoryDerived && !options.allowMemory) continue;
    const line = `${row.role === 'user' ? '用户' : '伙伴'}：${row.content.replace(/\s+/g, ' ').trim()}`;
    if (used + line.length > options.maxChars) break;
    used += line.length;
    parts.push(line);
  }
  return parts.reverse().join('\n');
}
