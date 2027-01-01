import { sqlite } from './db';
import { VISIBLE_DIARY_BODY, VISIBLE_DIARY } from './diaryProjection';
export { VISIBLE_DIARY } from './diaryProjection';

export const FTS_ENTITY_TYPES = [
  'capture',
  'attempt',
  'experience',
  'diary',
  'topic',
  'resource',
  'memory',
  'conversation',
] as const;

export type FtsEntityType = (typeof FTS_ENTITY_TYPES)[number];

export const SEGMENT_SPLIT_RE = /([\u3400-\u9fff\uf900-\ufaff]+|[a-z0-9]+(?:[-_.][a-z0-9]+)*)/gi;
const MAX_INDEX_TEXT_CHARS = 16_000;


/** 文本归一化：NFKC 全角转半角 + 小写。 */
export function normalizeForSearch(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.normalize('NFKC').toLowerCase();
}

/**
 * 将一段文本预分词为 SQLite FTS5 `unicode61` 友好的空格分隔 token 串：
 * - 拉丁/数字词保留原词并拆分 `-`/`_`/`.` 子段；
 * - 连续 CJK 汉字先连续输出全部相邻 bigram（支持 2+ 字精确顺序短语匹配），
 *   末尾统一输出全部去重/顺序单字 unigram（支持 1 字检索），中间用 `z` 类隔离符避免跨句拼接误命中。
 */
export function tokenizeForFtsIndex(raw: string | null | undefined, maxChars = MAX_INDEX_TEXT_CHARS): string {
  const norm = normalizeForSearch(raw).slice(0, maxChars);
  if (!norm.trim()) return '';

  const bigramBlocks: string[] = [];
  const unigramTokens: string[] = [];
  const latinTokens: string[] = [];

  for (const match of norm.matchAll(SEGMENT_SPLIT_RE)) {
    const seg = match[0];
    if (!seg) continue;
    if (/^[\u3400-\u9fff\uf900-\ufaff]/.test(seg)) {
      const chars = Array.from(seg);
      for (const ch of chars) {
        unigramTokens.push(ch);
      }
      if (chars.length >= 2) {
        const pairs: string[] = [];
        for (let i = 0; i < chars.length - 1; i += 1) {
          pairs.push(`${chars[i]}${chars[i + 1]}`);
        }
        // 不同 CJK 片段之间用分隔标记隔开，避免两个无关句子的尾字和首字被误连成短语
        bigramBlocks.push(pairs.join(' '));
      }
    } else {
      const cleaned = seg.replace(/^[-_.]+|[-_.]+$/g, '');
      if (!cleaned) continue;
      const flat = cleaned.replace(/[-_.]+/g, '');
      latinTokens.push(cleaned);
      if (flat && flat !== cleaned) {
        latinTokens.push(flat);
      }
      if (/[-_.]/.test(cleaned)) {
        for (const part of cleaned.split(/[-_.]+/)) {
          if (part) latinTokens.push(part);
        }
      }
    }
  }

  const parts: string[] = [];
  if (latinTokens.length > 0) parts.push(latinTokens.join(' '));
  // 使用真实字母哨兵词 zsep 隔开不同文本段与 unigram 区，防止 unicode61 忽略符号导致跨句误拼接短语
  if (bigramBlocks.length > 0) parts.push(bigramBlocks.join(' zsep '));
  if (unigramTokens.length > 0) parts.push(`zsep ${unigramTokens.join(' ')}`);
  return parts.join(' ');
}

export function firstLine(raw: string | null | undefined, fallback: string, max = 64): string {
  const line = (raw ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (!line) return fallback;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function tableExists(name: string): boolean {
  const row = sqlite
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?`)
    .get(name) as { ok: number } | undefined;
  return Boolean(row);
}

export function isFtsAvailable(): boolean {
  return tableExists('search_fts_index') && tableExists('search_fts_docs');
}

export interface SourceDoc {
  docKey: string;
  entityType: FtsEntityType;
  entityId: string;
  updatedAt: number;
  revision: number;
  titleRaw: string;
  bodyRaw: string;
}

export function loadSourceDocsForType(type: FtsEntityType, ids?: readonly string[]): SourceDoc[] {
  if (ids?.length === 0) return [];
  const params = ids ? [JSON.stringify(ids)] : [];
  const subset = (column: string, join = 'WHERE') =>
    ids ? `${join} ${column} IN (SELECT value FROM json_each(?))` : '';
  switch (type) {
    case 'capture': {
      const rows = sqlite
        .prepare(
          `SELECT id, raw_text AS rawText, revision, updated_at AS updatedAt
           FROM captures WHERE kind = 'thought' ${subset('id','AND')}`,
        )
        .all(...params) as Array<{ id: string; rawText: string; revision: number; updatedAt: number }>;
      return rows.map((r) => ({
        docKey: `capture:${r.id}`,
        entityType: 'capture',
        entityId: r.id,
        updatedAt: r.updatedAt,
        revision: r.revision,
        titleRaw: firstLine(r.rawText, '', 120),
        bodyRaw: r.rawText,
      }));
    }
    case 'attempt': {
      const rows = sqlite
        .prepare(
          `SELECT id, step, action_description AS actionDescription, result_text AS resultText,
                  problems, open_questions AS openQuestions, follow_up AS followUp,
                  revision, updated_at AS updatedAt
           FROM attempts ${subset('id')}`,
        )
        .all(...params) as Array<{
        id: string;
        step: string;
        actionDescription: string | null;
        resultText: string | null;
        problems: string | null;
        openQuestions: string | null;
        followUp: string | null;
        revision: number;
        updatedAt: number;
      }>;
      return rows.map((r) => ({
        docKey: `attempt:${r.id}`,
        entityType: 'attempt',
        entityId: r.id,
        updatedAt: r.updatedAt,
        revision: r.revision,
        titleRaw: r.step,
        bodyRaw: [r.actionDescription, r.resultText, r.problems, r.openQuestions, r.followUp]
          .filter(Boolean)
          .join('\n'),
      }));
    }
    case 'experience': {
      if (!tableExists('experience_notes')) return [];
      const rows = sqlite
        .prepare(
          `SELECT c.id, c.raw_text AS rawText, c.revision,
                  MAX(c.updated_at, COALESCE(e.updated_at, c.updated_at)) AS updatedAt,
                  e.title AS title, e.conditions_text AS conditionsText,
                  e.limitations_text AS limitationsText, e.revision_reason AS revisionReason
           FROM captures c
           LEFT JOIN experience_notes e ON e.capture_id = c.id
           WHERE c.kind = 'experience' ${subset('c.id','AND')}`,
        )
        .all(...params) as Array<{
        id: string;
        rawText: string;
        revision: number;
        updatedAt: number;
        title: string | null;
        conditionsText: string | null;
        limitationsText: string | null;
        revisionReason: string | null;
      }>;
      return rows.map((r) => ({
        docKey: `experience:${r.id}`,
        entityType: 'experience',
        entityId: r.id,
        updatedAt: r.updatedAt,
        revision: r.revision,
        titleRaw: r.title?.trim() || firstLine(r.rawText, '', 120),
        bodyRaw: [r.rawText, r.conditionsText, r.limitationsText, r.revisionReason].filter(Boolean).join('\n'),
      }));
    }
    case 'diary': {
      if (!tableExists('growth_diaries')) return [];
      // 严守隐私边界：仅索引日记正文与手写反思，绝不索引 growth_diary_sources 摘录或已忽略草稿
      const rows = sqlite
        .prepare(
          `SELECT id, period_key AS periodKey, ${VISIBLE_DIARY_BODY} AS bodyMarkdown,
                  user_reflection AS userReflection, lock_version AS lockVersion, updated_at AS updatedAt
           FROM growth_diaries
           WHERE ${VISIBLE_DIARY} ${subset('id','AND')}`,
        )
        .all(...params) as Array<{
        id: string;
        periodKey: string;
        bodyMarkdown: string;
        userReflection: string;
        lockVersion: number;
        updatedAt: number;
      }>;
      return rows.map((r) => ({
        docKey: `diary:${r.id}`,
        entityType: 'diary',
        entityId: r.id,
        updatedAt: r.updatedAt,
        revision: r.lockVersion,
        titleRaw: `${r.periodKey} ${firstLine(r.bodyMarkdown, '成长日记', 80)}`,
        bodyRaw: [r.bodyMarkdown, r.userReflection].filter(Boolean).join('\n'),
      }));
    }
    case 'topic': {
      if (!tableExists('topics')) return [];
      const rows = sqlite
        .prepare(
          `SELECT id, title, description, exploring_question AS exploringQuestion,
                  continue_note AS continueNote, revision, updated_at AS updatedAt
           FROM topics ${subset('id')}`,
        )
        .all(...params) as Array<{
        id: string;
        title: string;
        description: string | null;
        exploringQuestion: string | null;
        continueNote: string | null;
        revision: number;
        updatedAt: number;
      }>;
      return rows.map((r) => ({
        docKey: `topic:${r.id}`,
        entityType: 'topic',
        entityId: r.id,
        updatedAt: r.updatedAt,
        revision: r.revision,
        titleRaw: r.title,
        bodyRaw: [r.description, r.exploringQuestion, r.continueNote].filter(Boolean).join('\n'),
      }));
    }
    case 'resource': {
      if (!tableExists('resources')) return [];
      const rows = sqlite
        .prepare(
          `SELECT id, title, description, source_url AS sourceUrl, revision, updated_at AS updatedAt
           FROM resources ${subset('id')}`,
        )
        .all(...params) as Array<{
        id: string;
        title: string;
        description: string | null;
        sourceUrl: string | null;
        revision: number;
        updatedAt: number;
      }>;
      const chunksByRes = new Map<string, string[]>();
      if (tableExists('resource_chunks') && rows.length > 0) {
        const chunkRows = sqlite
          .prepare(`SELECT resource_id AS resourceId, text FROM resource_chunks ${subset('resource_id')} ORDER BY resource_id ASC, ordinal ASC`)
          .all(...params) as Array<{ resourceId: string; text: string }>;
        for (const ch of chunkRows) {
          let arr = chunksByRes.get(ch.resourceId);
          if (!arr) {
            arr = [];
            chunksByRes.set(ch.resourceId, arr);
          }
          // 限制单份大文档前 12,000 字进入全文索引
          if (arr.join('\n').length < 12_000) {
            arr.push(ch.text);
          }
        }
      }
      return rows.map((r) => {
        const chunkText = (chunksByRes.get(r.id) ?? []).join('\n').slice(0, 12_000);
        return {
          docKey: `resource:${r.id}`,
          entityType: 'resource',
          entityId: r.id,
          updatedAt: r.updatedAt,
          revision: r.revision + (chunksByRes.get(r.id)?.length ?? 0),
          titleRaw: r.title,
          bodyRaw: [r.description, r.sourceUrl, chunkText].filter(Boolean).join('\n'),
        };
      });
    }
    case 'memory': {
      if (!tableExists('memories')) return [];
      const rows = sqlite
        .prepare(
          `SELECT id, kind, title, content, revision, updated_at AS updatedAt
           FROM memories
           WHERE status IN ('active', 'candidate') ${subset('id','AND')}`,
        )
        .all(...params) as Array<{
        id: string;
        kind: string;
        title: string | null;
        content: string;
        revision: number;
        updatedAt: number;
      }>;
      return rows.map((r) => ({
        docKey: `memory:${r.id}`,
        entityType: 'memory',
        entityId: r.id,
        updatedAt: r.updatedAt,
        revision: r.revision,
        titleRaw: r.title?.trim() || firstLine(r.content, '', 80),
        bodyRaw: r.content,
      }));
    }
    case 'conversation': {
      if (!tableExists('conversations')) return [];
      const rows = sqlite
        .prepare(
          `SELECT id, title, revision, updated_at AS updatedAt, message_count AS messageCount
           FROM conversations ${subset('id')}`,
        )
        .all(...params) as Array<{
        id: string;
        title: string;
        revision: number;
        updatedAt: number;
        messageCount: number;
      }>;
      const msgsByConv = new Map<string, { texts: string[]; maxUp: number; count: number }>();
      if (tableExists('conversation_messages') && rows.length > 0) {
        const msgRows = sqlite
          .prepare(
            `SELECT conversation_id AS conversationId, content, updated_at AS updatedAt
             FROM conversation_messages
             WHERE status != 'failed' ${subset('conversation_id','AND')}
             ORDER BY conversation_id ASC, seq ASC`,
          )
          .all(...params) as Array<{ conversationId: string; content: string; updatedAt: number }>;
        for (const m of msgRows) {
          let entry = msgsByConv.get(m.conversationId);
          if (!entry) {
            entry = { texts: [], maxUp: 0, count: 0 };
            msgsByConv.set(m.conversationId, entry);
          }
          entry.count += 1;
          if (m.updatedAt > entry.maxUp) entry.maxUp = m.updatedAt;
          if (entry.texts.join('\n').length < 12_000) {
            entry.texts.push(m.content);
          }
        }
      }
      return rows.map((r) => {
        const msgEntry = msgsByConv.get(r.id);
        return {
          docKey: `conversation:${r.id}`,
          entityType: 'conversation',
          entityId: r.id,
          updatedAt: Math.max(r.updatedAt, msgEntry?.maxUp ?? 0),
          revision: r.revision + (msgEntry?.count ?? 0),
          titleRaw: r.title,
          bodyRaw: (msgEntry?.texts ?? []).join('\n').slice(0, 12_000),
        };
      });
    }
  }
}
