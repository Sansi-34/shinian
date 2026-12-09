/**
 * 拾念 SHINIAN · 本地 SQLite FTS5 全文检索引擎（SEARCH-FTS5-001）
 *
 * 核心设计：
 *  1. 零外部依赖、纯确定性算法（无黑盒向量库、零联网）：
 *     使用 SQLite 3.54 内置 FTS5（unicode61 remove_diacritics 2）+ 应用层 CJK 混合预分词：
 *     - 连续 CJK 汉字段：先连续发射全部相邻双字 bigram（支持 2 字及以上精确顺序短语匹配，如「波特率」→ `"波特 特率"`），
 *       再用分隔哨兵后发射单字 unigram（支持 1 字搜索）；
 *     - 拉丁字母/数字序列：NFKC 小写保留原词并按 `-`/`_`/`.` 拆子段，支持大小写不敏感与前缀匹配（如 `recon*` 命中 `reconnect`）；
 *  2. 覆盖全部 8 类用户资产：
 *     `capture`（念头）、`attempt`（实践）、`experience`（经验）、`diary`（成长日记）、
 *     `topic`（主题）、`resource`（个人资料及切片正文）、`memory`（长期记忆）、`conversation`（AI 伙伴历史对话）；
 *  3. 严格隐私边界与防复活铁律：
 *     - 绝不索引 `ai_settings`、凭据密文、主密钥、`growth_diary_sources`（已删来源摘录）或 `status='dismissed'` 的日记；
 *     - 数据库级 10 个 `AFTER DELETE` 触发器在硬删除同一事务内即时删除 FTS5 索引行，再由增量同步二次兜底清理孤儿；
 *  4. 极速增量自检：
 *     - 按各表轻量聚合指纹（COUNT + MAX(updated_at) + SUM(revision)）判断脏表，无变更时 < 0.3 ms；
 *     - 仅对有新增/修订的行做增量分词写入，支持任意规模老库升级后首次搜索自动建齐索引。
 */
import { sqlite } from '../db/db';
import { listExperiences, searchExperiences } from './experienceService';

type ExperienceSearchHit = ReturnType<typeof searchExperiences>[number];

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

export interface SearchCaptureHitV2 {
  id: string;
  rawText: string;
  archived: boolean;
  snippet: string;
  matchField: string;
  score: number;
  createdAt: number;
  updatedAt: number;
}

export interface SearchAttemptHitV2 {
  id: string;
  captureId: string | null;
  step: string;
  state: string;
  resultText: string | null;
  outcome: string | null;
  snippet: string;
  matchField: string;
  score: number;
  updatedAt: number;
}

export type SearchExperienceHitV2 = ExperienceSearchHit & {
  score?: number;
};

export interface SearchDiaryHit {
  id: string;
  dateKey: string;
  title: string;
  status: string;
  snippet: string;
  matchField: string;
  score: number;
  updatedAt: number;
}

export interface SearchTopicHit {
  id: string;
  title: string;
  description: string | null;
  exploringQuestion: string | null;
  archived: boolean;
  snippet: string;
  matchField: string;
  score: number;
  updatedAt: number;
}

export interface SearchResourceHit {
  id: string;
  title: string;
  resourceType: string;
  description: string | null;
  snippet: string;
  matchField: string;
  score: number;
  updatedAt: number;
}

export interface SearchMemoryHit {
  id: string;
  kind: string;
  title: string | null;
  content: string;
  status: string;
  scope: string;
  snippet: string;
  matchField: string;
  score: number;
  updatedAt: number;
}

export interface SearchConversationHit {
  id: string;
  title: string;
  status: string;
  messageCount: number;
  snippet: string;
  matchField: string;
  score: number;
  updatedAt: number;
}

export interface SearchUnifiedHit {
  docKey: string;
  entityType: FtsEntityType;
  id: string;
  title: string;
  snippet: string;
  matchField: string;
  href: string;
  score: number;
  updatedAt: number;
  badge: string;
}

export interface FullTextSearchResponse {
  query: string;
  engine: 'fts5' | 'like_fallback';
  elapsedMs: number;
  terms: string[];
  totalHits: number;
  captures: SearchCaptureHitV2[];
  attempts: SearchAttemptHitV2[];
  experiences: SearchExperienceHitV2[];
  diaries: SearchDiaryHit[];
  topics: SearchTopicHit[];
  resources: SearchResourceHit[];
  memories: SearchMemoryHit[];
  conversations: SearchConversationHit[];
  unified: SearchUnifiedHit[];
}

export interface FtsIndexStats {
  ready: boolean;
  totalDocs: number;
  counts: Record<FtsEntityType, number>;
  lastIndexedAt: number | null;
}

const SEGMENT_SPLIT_RE = /([\u3400-\u9fff\uf900-\ufaff]+|[a-z0-9]+(?:[-_.][a-z0-9]+)*)/gi;
const MAX_INDEX_TEXT_CHARS = 16_000;
const MAX_QUERY_TERMS = 8;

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

/** 解析用户输入的检索词（支持空白分隔的多词 AND，过滤空串，去重并限制上限）。 */
export function parseQueryTerms(rawQuery: string): string[] {
  const trimmed = rawQuery.trim();
  if (!trimmed) return [];
  const rawParts = trimmed.split(/\s+/).filter(Boolean);
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of rawParts) {
    const key = normalizeForSearch(part);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    terms.push(part);
    if (terms.length >= MAX_QUERY_TERMS) break;
  }
  return terms;
}

function quoteFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

/**
 * 将用户输入安全编译为 SQLite FTS5 MATCH 表达式：
 * - 完全免疫 FTS5 保留字（AND/OR/NOT/NEAR）与特殊标点语法注入；
 * - ≥2 字中文生成相邻 bigram 顺序短语（如 `波特率` → `"波特 特率"`）；
 * - 1 字中文匹配单字 token；
 * - 拉丁/数字词（≥2 字符）支持大小写不敏感与前缀匹配（如 `recon` → `"recon"*`）。
 */
export function buildFtsMatchQuery(rawQuery: string): { matchExpr: string | null; terms: string[] } {
  const terms = parseQueryTerms(rawQuery);
  if (terms.length === 0) return { matchExpr: null, terms: [] };

  const clauses: string[] = [];

  for (const rawTerm of terms) {
    const norm = normalizeForSearch(rawTerm);
    const subClauses: string[] = [];

    for (const match of norm.matchAll(SEGMENT_SPLIT_RE)) {
      const seg = match[0];
      if (!seg) continue;

      if (/^[\u3400-\u9fff\uf900-\ufaff]/.test(seg)) {
        const chars = Array.from(seg);
        if (chars.length === 1) {
          subClauses.push(quoteFtsToken(chars[0]!));
        } else {
          const pairs: string[] = [];
          for (let i = 0; i < chars.length - 1; i += 1) {
            pairs.push(`${chars[i]}${chars[i + 1]}`);
          }
          // FTS5 双引号内空格表示精确顺序相邻短语（例如「波特率」→ `"波特 特率"`）
          subClauses.push(quoteFtsToken(pairs.join(' ')));
        }
      } else {
        const cleaned = seg.replace(/^[-_.]+|[-_.]+$/g, '');
        if (!cleaned) continue;
        // 若包含连字符/点/下划线（例如 `4.7k`、`clean_session`），拆分为子段匹配避免 unicode61 把标点当分隔符导致短语不匹配
        const subParts = cleaned.split(/[-_.]+/).filter(Boolean);
        for (const p of subParts) {
          if (p.length >= 2) {
            subClauses.push(`${quoteFtsToken(p)}*`);
          } else {
            subClauses.push(quoteFtsToken(p));
          }
        }
      }
    }

    if (subClauses.length > 0) {
      clauses.push(subClauses.length === 1 ? subClauses[0]! : `(${subClauses.join(' AND ')})`);
    }
  }

  if (clauses.length === 0) {
    return { matchExpr: null, terms };
  }
  return { matchExpr: clauses.join(' AND '), terms };
}

/** 提取围绕首个命中词的上下文摘要片段。 */
export function buildSnippet(text: string | null | undefined, terms: readonly string[], max = 100): string {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= max) return clean;

  const lower = normalizeForSearch(clean);
  let bestIdx = -1;
  for (const term of terms) {
    const needle = normalizeForSearch(term);
    if (!needle) continue;
    const idx = lower.indexOf(needle);
    if (idx >= 0 && (bestIdx < 0 || idx < bestIdx)) {
      bestIdx = idx;
    }
  }

  if (bestIdx < 0) return `${clean.slice(0, max - 1)}…`;
  const start = Math.max(0, bestIdx - Math.floor(max * 0.28));
  const end = Math.min(clean.length, start + max);
  return `${start > 0 ? '…' : ''}${clean.slice(start, end)}${end < clean.length ? '…' : ''}`;
}

function firstLine(raw: string | null | undefined, fallback: string, max = 64): string {
  const line = (raw ?? '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find(Boolean);
  if (!line) return fallback;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function tableExists(name: string): boolean {
  const row = sqlite
    .prepare(`SELECT 1 AS ok FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?`)
    .get(name) as { ok: number } | undefined;
  return Boolean(row);
}

export function isFtsAvailable(): boolean {
  return tableExists('search_fts_index') && tableExists('search_fts_docs');
}

/* ==========================================================================
 * 无状态增量同步引擎（直接比对源表与 search_fts_docs 聚合指纹，零内存串库风险）
 * ========================================================================== */

interface SourceDoc {
  docKey: string;
  entityType: FtsEntityType;
  entityId: string;
  updatedAt: number;
  revision: number;
  titleRaw: string;
  bodyRaw: string;
}

function computeIndexedSignature(type: FtsEntityType): string {
  const r = sqlite
    .prepare(
      `SELECT COUNT(*) AS c,
              COALESCE(MAX(source_updated_at), 0) AS m,
              COALESCE(SUM(source_revision), 0) AS s
       FROM search_fts_docs
       WHERE entity_type = ?`,
    )
    .get(type) as { c: number; m: number; s: number };
  return `${r.c}:${r.m}:${r.s}`;
}

function computeTableSignature(type: FtsEntityType): string {
  switch (type) {
    case 'capture': {
      const r = sqlite
        .prepare(
          `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m, COALESCE(SUM(revision), 0) AS s
           FROM captures WHERE kind = 'thought'`,
        )
        .get() as { c: number; m: number; s: number };
      return `${r.c}:${r.m}:${r.s}`;
    }
    case 'attempt': {
      const r = sqlite
        .prepare(
          `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m, COALESCE(SUM(revision), 0) AS s
           FROM attempts`,
        )
        .get() as { c: number; m: number; s: number };
      return `${r.c}:${r.m}:${r.s}`;
    }
    case 'experience': {
      if (!tableExists('experience_notes')) return '0:0:0';
      const r = sqlite
        .prepare(
          `SELECT COUNT(*) AS c,
                  COALESCE(MAX(MAX(c.updated_at, e.updated_at)), 0) AS m,
                  COALESCE(SUM(c.revision), 0) AS s
           FROM captures c
           LEFT JOIN experience_notes e ON e.capture_id = c.id
           WHERE c.kind = 'experience'`,
        )
        .get() as { c: number; m: number; s: number };
      return `${r.c}:${r.m}:${r.s}`;
    }
    case 'diary': {
      if (!tableExists('growth_diaries')) return '0:0:0';
      const r = sqlite
        .prepare(
          `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m, COALESCE(SUM(lock_version), 0) AS s
           FROM growth_diaries WHERE status != 'dismissed'`,
        )
        .get() as { c: number; m: number; s: number };
      return `${r.c}:${r.m}:${r.s}`;
    }
    case 'topic': {
      if (!tableExists('topics')) return '0:0:0';
      const r = sqlite
        .prepare(
          `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m, COALESCE(SUM(revision), 0) AS s
           FROM topics`,
        )
        .get() as { c: number; m: number; s: number };
      return `${r.c}:${r.m}:${r.s}`;
    }
    case 'resource': {
      if (!tableExists('resources')) return '0:0:0';
      const r = sqlite
        .prepare(
          `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m, COALESCE(SUM(revision), 0) AS s
           FROM resources`,
        )
        .get() as { c: number; m: number; s: number };
      const ch = tableExists('resource_chunks')
        ? (sqlite.prepare(`SELECT COUNT(*) AS c FROM resource_chunks`).get() as { c: number }).c
        : 0;
      return `${r.c}:${r.m}:${r.s + ch}`;
    }
    case 'memory': {
      if (!tableExists('memories')) return '0:0:0';
      const r = sqlite
        .prepare(
          `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m, COALESCE(SUM(revision), 0) AS s
           FROM memories WHERE status IN ('active', 'candidate')`,
        )
        .get() as { c: number; m: number; s: number };
      return `${r.c}:${r.m}:${r.s}`;
    }
    case 'conversation': {
      if (!tableExists('conversations')) return '0:0:0';
      const r = sqlite
        .prepare(
          `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m, COALESCE(SUM(revision), 0) AS s
           FROM conversations`,
        )
        .get() as { c: number; m: number; s: number };
      const mc = tableExists('conversation_messages')
        ? (sqlite
            .prepare(
              `SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), 0) AS m
               FROM conversation_messages WHERE status != 'failed'`,
            )
            .get() as { c: number; m: number })
        : { c: 0, m: 0 };
      const maxUp = r.c > 0 ? Math.max(r.m, mc.m) : 0;
      return `${r.c}:${maxUp}:${r.s + mc.c}`;
    }
  }
}

function loadSourceDocsForType(type: FtsEntityType): SourceDoc[] {
  switch (type) {
    case 'capture': {
      const rows = sqlite
        .prepare(
          `SELECT id, raw_text AS rawText, revision, updated_at AS updatedAt
           FROM captures WHERE kind = 'thought'`,
        )
        .all() as Array<{ id: string; rawText: string; revision: number; updatedAt: number }>;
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
           FROM attempts`,
        )
        .all() as Array<{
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
           WHERE c.kind = 'experience'`,
        )
        .all() as Array<{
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
          `SELECT id, period_key AS periodKey, body_markdown AS bodyMarkdown,
                  user_reflection AS userReflection, lock_version AS lockVersion, updated_at AS updatedAt
           FROM growth_diaries
           WHERE status != 'dismissed'`,
        )
        .all() as Array<{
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
           FROM topics`,
        )
        .all() as Array<{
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
           FROM resources`,
        )
        .all() as Array<{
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
          .prepare(`SELECT resource_id AS resourceId, text FROM resource_chunks ORDER BY resource_id ASC, ordinal ASC`)
          .all() as Array<{ resourceId: string; text: string }>;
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
           WHERE status IN ('active', 'candidate')`,
        )
        .all() as Array<{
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
           FROM conversations`,
        )
        .all() as Array<{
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
             WHERE status != 'failed'
             ORDER BY conversation_id ASC, seq ASC`,
          )
          .all() as Array<{ conversationId: string; content: string; updatedAt: number }>;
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

/** 增量同步指定（或全部）业务表的 FTS5 索引；无变更时极速跳过。 */
export function ensureFtsSynced(types: readonly FtsEntityType[] = FTS_ENTITY_TYPES, force = false): number {
  if (!isFtsAvailable()) return 0;

  let updatedDocs = 0;

  const deleteFtsStmt = sqlite.prepare(`DELETE FROM search_fts_index WHERE doc_key = ?`);
  const deleteMetaStmt = sqlite.prepare(`DELETE FROM search_fts_docs WHERE doc_key = ?`);
  const insertFtsStmt = sqlite.prepare(
    `INSERT INTO search_fts_index (doc_key, entity_type, entity_id, title_tokens, body_tokens)
     VALUES (?, ?, ?, ?, ?)`,
  );
  const upsertMetaStmt = sqlite.prepare(
    `INSERT INTO search_fts_docs (doc_key, entity_type, entity_id, source_updated_at, source_revision, indexed_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(doc_key) DO UPDATE SET
       source_updated_at = excluded.source_updated_at,
       source_revision = excluded.source_revision,
       indexed_at = excluded.indexed_at`,
  );

  for (const type of types) {
    const sourceSig = computeTableSignature(type);
    const indexedSig = computeIndexedSignature(type);

    if (!force && sourceSig === indexedSig) {
      continue;
    }

    const now = Date.now();
    const docs = loadSourceDocsForType(type);
    const syncTypeTx = sqlite.transaction(() => {
      const existingRows = sqlite
        .prepare(
          `SELECT doc_key AS docKey, source_updated_at AS updatedAt, source_revision AS revision
           FROM search_fts_docs WHERE entity_type = ?`,
        )
        .all(type) as Array<{ docKey: string; updatedAt: number; revision: number }>;

      const existingMap = new Map(existingRows.map((r) => [r.docKey, r]));
      const seenKeys = new Set<string>();

      for (const doc of docs) {
        seenKeys.add(doc.docKey);
        const prev = existingMap.get(doc.docKey);
        if (!force && prev && prev.updatedAt === doc.updatedAt && prev.revision === doc.revision) {
          continue;
        }
        deleteFtsStmt.run(doc.docKey);
        insertFtsStmt.run(
          doc.docKey,
          doc.entityType,
          doc.entityId,
          tokenizeForFtsIndex(doc.titleRaw, 1024),
          tokenizeForFtsIndex(doc.bodyRaw, MAX_INDEX_TEXT_CHARS),
        );
        upsertMetaStmt.run(doc.docKey, doc.entityType, doc.entityId, doc.updatedAt, doc.revision, now);
        updatedDocs += 1;
      }

      // 二次兜底清理：删除任何不再存在于源表的孤儿索引行（例如被停用/归档剔除或外部修改）
      for (const prev of existingRows) {
        if (!seenKeys.has(prev.docKey)) {
          deleteFtsStmt.run(prev.docKey);
          deleteMetaStmt.run(prev.docKey);
          updatedDocs += 1;
        }
      }
    });

    syncTypeTx();
  }

  return updatedDocs;
}

/** 强制全量清空并重建 FTS5 索引（幂等，可用于设置页诊断或修复）。 */
export function rebuildFtsIndex(): FtsIndexStats {
  if (!isFtsAvailable()) {
    return getFtsIndexStats();
  }
  sqlite.transaction(() => {
    sqlite.prepare(`DELETE FROM search_fts_index`).run();
    sqlite.prepare(`DELETE FROM search_fts_docs`).run();
  })();
  ensureFtsSynced(FTS_ENTITY_TYPES, true);
  return getFtsIndexStats();
}

export function getFtsIndexStats(): FtsIndexStats {
  const counts: Record<FtsEntityType, number> = {
    capture: 0,
    attempt: 0,
    experience: 0,
    diary: 0,
    topic: 0,
    resource: 0,
    memory: 0,
    conversation: 0,
  };
  if (!isFtsAvailable()) {
    return { ready: false, totalDocs: 0, counts, lastIndexedAt: null };
  }
  const rows = sqlite
    .prepare(
      `SELECT entity_type AS entityType, COUNT(*) AS c, MAX(indexed_at) AS lastAt
       FROM search_fts_docs
       GROUP BY entity_type`,
    )
    .all() as Array<{ entityType: string; c: number; lastAt: number | null }>;
  let totalDocs = 0;
  let lastIndexedAt: number | null = null;
  for (const r of rows) {
    if (r.entityType in counts) {
      counts[r.entityType as FtsEntityType] = r.c;
      totalDocs += r.c;
    }
    if (r.lastAt && (lastIndexedAt === null || r.lastAt > lastIndexedAt)) {
      lastIndexedAt = r.lastAt;
    }
  }
  return { ready: true, totalDocs, counts, lastIndexedAt };
}

/* ==========================================================================
 * FTS5 全文联合检索主入口
 * ========================================================================== */

function includesAnyTerm(text: string | null | undefined, terms: readonly string[]): boolean {
  if (!text) return false;
  const lower = normalizeForSearch(text);
  return terms.some((t) => lower.includes(normalizeForSearch(t)));
}

function hydrateCaptureHits(
  ranked: Array<{ entityId: string; score: number }>,
  terms: readonly string[],
): SearchCaptureHitV2[] {
  if (ranked.length === 0) return [];
  const scoreMap = new Map(ranked.map((r) => [r.entityId, r.score]));
  const placeholders = ranked.map(() => '?').join(',');
  const rows = sqlite
    .prepare(
      `SELECT id, raw_text AS rawText, archived_at AS archivedAt,
              created_at AS createdAt, updated_at AS updatedAt
       FROM captures
       WHERE kind = 'thought' AND id IN (${placeholders})`,
    )
    .all(...ranked.map((r) => r.entityId)) as Array<{
    id: string;
    rawText: string;
    archivedAt: number | null;
    createdAt: number;
    updatedAt: number;
  }>;
  const rowMap = new Map(rows.map((r) => [r.id, r]));
  const hits: SearchCaptureHitV2[] = [];
  for (const r of ranked) {
    const row = rowMap.get(r.entityId);
    if (!row) continue;
    hits.push({
      id: row.id,
      rawText: row.rawText,
      archived: row.archivedAt !== null,
      snippet: buildSnippet(row.rawText, terms, 96),
      matchField: 'capture.rawText',
      score: scoreMap.get(row.id) ?? 0,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    });
  }
  return hits;
}

function hydrateAttemptHits(
  ranked: Array<{ entityId: string; score: number }>,
  terms: readonly string[],
): SearchAttemptHitV2[] {
  if (ranked.length === 0) return [];
  const scoreMap = new Map(ranked.map((r) => [r.entityId, r.score]));
  const placeholders = ranked.map(() => '?').join(',');
  const rows = sqlite
    .prepare(
      `SELECT id, capture_id AS captureId, step, state, result_text AS resultText,
              outcome, action_description AS actionDescription, updated_at AS updatedAt
       FROM attempts
       WHERE id IN (${placeholders})`,
    )
    .all(...ranked.map((r) => r.entityId)) as Array<{
    id: string;
    captureId: string | null;
    step: string;
    state: string;
    resultText: string | null;
    outcome: string | null;
    actionDescription: string | null;
    updatedAt: number;
  }>;
  const rowMap = new Map(rows.map((r) => [r.id, r]));
  const hits: SearchAttemptHitV2[] = [];
  for (const r of ranked) {
    const row = rowMap.get(r.entityId);
    if (!row) continue;
    const inStep = includesAnyTerm(row.step, terms);
    const inResult = includesAnyTerm(row.resultText, terms);
    const inAction = includesAnyTerm(row.actionDescription, terms);
    const snippetSource = inResult
      ? row.resultText
      : inStep
        ? row.step
        : inAction
          ? row.actionDescription
          : row.resultText || row.step;
    hits.push({
      id: row.id,
      captureId: row.captureId,
      step: row.step,
      state: row.state,
      resultText: row.resultText,
      outcome: row.outcome,
      snippet: buildSnippet(snippetSource, terms, 96),
      matchField: inStep
        ? 'attempt.step'
        : inResult
          ? 'attempt.resultText'
          : inAction
            ? 'attempt.actionDescription'
            : 'attempt.step',
      score: scoreMap.get(row.id) ?? 0,
      updatedAt: row.updatedAt,
    });
  }
  return hits;
}

function hydrateExperienceHits(
  ranked: Array<{ entityId: string; score: number }>,
  rawQuery: string,
  terms: readonly string[],
  limit: number,
): SearchExperienceHitV2[] {
  // 复用既有 searchExperiences + listExperiences 获取 100% 权威 ExperienceListItem 契约，并按 FTS5 BM25 排序
  const baseHits = searchExperiences(rawQuery, Math.max(limit, 20));
  const baseMap = new Map<string, SearchExperienceHitV2>(baseHits.map((h) => [h.id, { ...h }]));

  const missingIds = new Set(ranked.map((r) => r.entityId).filter((id) => !baseMap.has(id)));
  if (missingIds.size > 0 && tableExists('experience_notes')) {
    const allActiveItems = listExperiences({ archived: 'exclude', limit: 100 });
    for (const item of allActiveItems) {
      if (!missingIds.has(item.id)) continue;
      const matchedFields: string[] = [];
      if (includesAnyTerm(item.title, terms)) matchedFields.push('标题');
      if (includesAnyTerm(item.summary, terms)) matchedFields.push('我的理解');
      if (includesAnyTerm(item.conditions, terms)) matchedFields.push('适用条件');
      if (includesAnyTerm(item.limitations, terms)) matchedFields.push('限制');
      const snippetSrc = includesAnyTerm(item.summary, terms)
        ? item.summary
        : includesAnyTerm(item.conditions, terms)
          ? item.conditions
          : includesAnyTerm(item.limitations, terms)
            ? item.limitations
            : item.summary;
      baseMap.set(item.id, {
        ...item,
        matchReason: matchedFields.length > 0 ? matchedFields.map((n) => `${n}命中`).join('、') : '全文命中',
        snippet: buildSnippet(snippetSrc, terms, 120),
      });
    }
  }

  const ordered: SearchExperienceHitV2[] = [];
  const used = new Set<string>();
  for (const r of ranked) {
    const hit = baseMap.get(r.entityId);
    if (!hit) continue;
    ordered.push({ ...hit, score: r.score });
    used.add(r.entityId);
  }
  for (const hit of baseHits) {
    if (!used.has(hit.id)) {
      ordered.push({ ...hit, score: 0.1 });
    }
  }
  return ordered.slice(0, limit);
}

function hydrateDiaryHits(
  ranked: Array<{ entityId: string; score: number }>,
  terms: readonly string[],
): SearchDiaryHit[] {
  if (ranked.length === 0 || !tableExists('growth_diaries')) return [];
  const scoreMap = new Map(ranked.map((r) => [r.entityId, r.score]));
  const placeholders = ranked.map(() => '?').join(',');
  const rows = sqlite
    .prepare(
      `SELECT id, period_key AS dateKey, status, body_markdown AS bodyMarkdown,
              user_reflection AS userReflection, updated_at AS updatedAt
       FROM growth_diaries
       WHERE status != 'dismissed' AND id IN (${placeholders})`,
    )
    .all(...ranked.map((r) => r.entityId)) as Array<{
    id: string;
    dateKey: string;
    status: string;
    bodyMarkdown: string;
    userReflection: string;
    updatedAt: number;
  }>;
  const rowMap = new Map(rows.map((r) => [r.id, r]));
  const hits: SearchDiaryHit[] = [];
  for (const r of ranked) {
    const row = rowMap.get(r.entityId);
    if (!row) continue;
    const inRef = includesAnyTerm(row.userReflection, terms);
    const inBody = includesAnyTerm(row.bodyMarkdown, terms);
    const snippetSrc = inRef && !inBody ? row.userReflection : row.bodyMarkdown || row.userReflection;
    hits.push({
      id: row.id,
      dateKey: row.dateKey,
      title: `${row.dateKey} 成长日记`,
      status: row.status,
      snippet: buildSnippet(snippetSrc, terms, 100),
      matchField: inRef && !inBody ? 'diary.reflection' : 'diary.body',
      score: scoreMap.get(row.id) ?? 0,
      updatedAt: row.updatedAt,
    });
  }
  return hits;
}

function hydrateTopicHits(
  ranked: Array<{ entityId: string; score: number }>,
  terms: readonly string[],
): SearchTopicHit[] {
  if (ranked.length === 0 || !tableExists('topics')) return [];
  const scoreMap = new Map(ranked.map((r) => [r.entityId, r.score]));
  const placeholders = ranked.map(() => '?').join(',');
  const rows = sqlite
    .prepare(
      `SELECT id, title, description, exploring_question AS exploringQuestion,
              archived_at AS archivedAt, updated_at AS updatedAt
       FROM topics
       WHERE id IN (${placeholders})`,
    )
    .all(...ranked.map((r) => r.entityId)) as Array<{
    id: string;
    title: string;
    description: string | null;
    exploringQuestion: string | null;
    archivedAt: number | null;
    updatedAt: number;
  }>;
  const rowMap = new Map(rows.map((r) => [r.id, r]));
  const hits: SearchTopicHit[] = [];
  for (const r of ranked) {
    const row = rowMap.get(r.entityId);
    if (!row) continue;
    const inTitle = includesAnyTerm(row.title, terms);
    const inQuestion = includesAnyTerm(row.exploringQuestion, terms);
    const snippetSrc = inQuestion ? row.exploringQuestion : row.description || row.exploringQuestion || row.title;
    hits.push({
      id: row.id,
      title: row.title,
      description: row.description,
      exploringQuestion: row.exploringQuestion,
      archived: row.archivedAt !== null,
      snippet: buildSnippet(snippetSrc, terms, 96),
      matchField: inTitle ? 'topic.title' : inQuestion ? 'topic.exploringQuestion' : 'topic.description',
      score: scoreMap.get(row.id) ?? 0,
      updatedAt: row.updatedAt,
    });
  }
  return hits;
}

function hydrateResourceHits(
  ranked: Array<{ entityId: string; score: number }>,
  terms: readonly string[],
): SearchResourceHit[] {
  if (ranked.length === 0 || !tableExists('resources')) return [];
  const scoreMap = new Map(ranked.map((r) => [r.entityId, r.score]));
  const placeholders = ranked.map(() => '?').join(',');
  const rows = sqlite
    .prepare(
      `SELECT id, title, resource_type AS resourceType, description, updated_at AS updatedAt
       FROM resources
       WHERE id IN (${placeholders})`,
    )
    .all(...ranked.map((r) => r.entityId)) as Array<{
    id: string;
    title: string;
    resourceType: string;
    description: string | null;
    updatedAt: number;
  }>;
  const rowMap = new Map(rows.map((r) => [r.id, r]));
  const hits: SearchResourceHit[] = [];
  for (const r of ranked) {
    const row = rowMap.get(r.entityId);
    if (!row) continue;
    const inTitle = includesAnyTerm(row.title, terms);
    const inDesc = includesAnyTerm(row.description, terms);
    let chunkSnippet = '';
    if (!inTitle && !inDesc && tableExists('resource_chunks')) {
      const chunks = sqlite
        .prepare(`SELECT text FROM resource_chunks WHERE resource_id = ? ORDER BY ordinal ASC LIMIT 30`)
        .all(row.id) as Array<{ text: string }>;
      const hitChunk = chunks.find((c) => includesAnyTerm(c.text, terms));
      if (hitChunk) chunkSnippet = buildSnippet(hitChunk.text, terms, 100);
    }
    hits.push({
      id: row.id,
      title: row.title,
      resourceType: row.resourceType,
      description: row.description,
      snippet: chunkSnippet || buildSnippet(row.description || row.title, terms, 96),
      matchField: inTitle ? 'resource.title' : inDesc ? 'resource.description' : 'resource.content',
      score: scoreMap.get(row.id) ?? 0,
      updatedAt: row.updatedAt,
    });
  }
  return hits;
}

function hydrateMemoryHits(
  ranked: Array<{ entityId: string; score: number }>,
  terms: readonly string[],
): SearchMemoryHit[] {
  if (ranked.length === 0 || !tableExists('memories')) return [];
  const scoreMap = new Map(ranked.map((r) => [r.entityId, r.score]));
  const placeholders = ranked.map(() => '?').join(',');
  const rows = sqlite
    .prepare(
      `SELECT id, kind, title, content, status, scope, updated_at AS updatedAt
       FROM memories
       WHERE status IN ('active', 'candidate') AND id IN (${placeholders})`,
    )
    .all(...ranked.map((r) => r.entityId)) as Array<{
    id: string;
    kind: string;
    title: string | null;
    content: string;
    status: string;
    scope: string;
    updatedAt: number;
  }>;
  const rowMap = new Map(rows.map((r) => [r.id, r]));
  const hits: SearchMemoryHit[] = [];
  for (const r of ranked) {
    const row = rowMap.get(r.entityId);
    if (!row) continue;
    const inTitle = includesAnyTerm(row.title, terms);
    hits.push({
      id: row.id,
      kind: row.kind,
      title: row.title,
      content: row.content,
      status: row.status,
      scope: row.scope,
      snippet: buildSnippet(row.content, terms, 96),
      matchField: inTitle ? 'memory.title' : 'memory.content',
      score: scoreMap.get(row.id) ?? 0,
      updatedAt: row.updatedAt,
    });
  }
  return hits;
}

function hydrateConversationHits(
  ranked: Array<{ entityId: string; score: number }>,
  terms: readonly string[],
): SearchConversationHit[] {
  if (ranked.length === 0 || !tableExists('conversations')) return [];
  const scoreMap = new Map(ranked.map((r) => [r.entityId, r.score]));
  const placeholders = ranked.map(() => '?').join(',');
  const rows = sqlite
    .prepare(
      `SELECT id, title, status, message_count AS messageCount, updated_at AS updatedAt
       FROM conversations
       WHERE id IN (${placeholders})`,
    )
    .all(...ranked.map((r) => r.entityId)) as Array<{
    id: string;
    title: string;
    status: string;
    messageCount: number;
    updatedAt: number;
  }>;
  const rowMap = new Map(rows.map((r) => [r.id, r]));
  const hits: SearchConversationHit[] = [];
  for (const r of ranked) {
    const row = rowMap.get(r.entityId);
    if (!row) continue;
    const inTitle = includesAnyTerm(row.title, terms);
    let msgSnippet = '';
    if (tableExists('conversation_messages')) {
      const msgs = sqlite
        .prepare(
          `SELECT content FROM conversation_messages
           WHERE conversation_id = ? AND status != 'failed'
           ORDER BY seq DESC LIMIT 40`,
        )
        .all(row.id) as Array<{ content: string }>;
      const hitMsg = msgs.find((m) => includesAnyTerm(m.content, terms));
      if (hitMsg) msgSnippet = buildSnippet(hitMsg.content, terms, 100);
    }
    hits.push({
      id: row.id,
      title: row.title,
      status: row.status,
      messageCount: row.messageCount,
      snippet: msgSnippet || row.title,
      matchField: inTitle ? 'conversation.title' : 'conversation.messages',
      score: scoreMap.get(row.id) ?? 0,
      updatedAt: row.updatedAt,
    });
  }
  return hits;
}

/** 仅含标点或尚未有 FTS5 表时的参数化 LIKE 安全兜底（保证任何字符查询永不 500）。 */
function fallbackLikeSearch(
  rawQuery: string,
  terms: readonly string[],
  limitPerType: number,
  startedAt: number,
): FullTextSearchResponse {
  const like = `%${rawQuery}%`;
  const captureRows = sqlite
    .prepare(
      `SELECT id, raw_text AS rawText, archived_at AS archivedAt, created_at AS createdAt, updated_at AS updatedAt
       FROM captures
       WHERE kind = 'thought' AND raw_text LIKE ?
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(like, limitPerType) as Array<{
    id: string;
    rawText: string;
    archivedAt: number | null;
    createdAt: number;
    updatedAt: number;
  }>;
  const attemptRows = sqlite
    .prepare(
      `SELECT id, capture_id AS captureId, step, state, result_text AS resultText, outcome, updated_at AS updatedAt
       FROM attempts
       WHERE step LIKE ? OR result_text LIKE ?
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(like, like, limitPerType) as Array<{
    id: string;
    captureId: string | null;
    step: string;
    state: string;
    resultText: string | null;
    outcome: string | null;
    updatedAt: number;
  }>;

  const captures: SearchCaptureHitV2[] = captureRows.map((c) => ({
    id: c.id,
    rawText: c.rawText,
    archived: c.archivedAt !== null,
    snippet: buildSnippet(c.rawText, terms, 96),
    matchField: 'capture.rawText',
    score: 1,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  }));
  const attempts: SearchAttemptHitV2[] = attemptRows.map((a) => {
    const inStep = includesAnyTerm(a.step, terms);
    return {
      id: a.id,
      captureId: a.captureId,
      step: a.step,
      state: a.state,
      resultText: a.resultText,
      outcome: a.outcome,
      snippet: buildSnippet(inStep ? a.step : a.resultText, terms, 96),
      matchField: inStep ? 'attempt.step' : 'attempt.resultText',
      score: 1,
      updatedAt: a.updatedAt,
    };
  });
  const experiences = searchExperiences(rawQuery, Math.min(limitPerType, 20));
  const unified: SearchUnifiedHit[] = [
    ...captures.map((c) => ({
      docKey: `capture:${c.id}`,
      entityType: 'capture' as const,
      id: c.id,
      title: firstLine(c.rawText, '念头'),
      snippet: c.snippet,
      matchField: c.matchField,
      href: `/capture/${c.id}`,
      score: c.score,
      updatedAt: c.updatedAt,
      badge: '念头',
    })),
    ...attempts.map((a) => ({
      docKey: `attempt:${a.id}`,
      entityType: 'attempt' as const,
      id: a.id,
      title: firstLine(a.step, '实践'),
      snippet: a.snippet,
      matchField: a.matchField,
      href: `/attempt/${a.id}`,
      score: a.score,
      updatedAt: a.updatedAt,
      badge: '实践',
    })),
    ...experiences.map((e) => ({
      docKey: `experience:${e.id}`,
      entityType: 'experience' as const,
      id: e.id,
      title: e.title,
      snippet: e.snippet,
      matchField: e.matchReason,
      href: `/experience/${e.id}`,
      score: 1,
      updatedAt: e.updatedAt,
      badge: '经验',
    })),
  ];

  return {
    query: rawQuery,
    engine: 'like_fallback',
    elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
    terms: [...terms],
    totalHits: unified.length,
    captures,
    attempts,
    experiences,
    diaries: [],
    topics: [],
    resources: [],
    memories: [],
    conversations: [],
    unified,
  };
}

export interface SearchOptions {
  types?: readonly FtsEntityType[];
  limitPerType?: number;
}

export function runFullTextSearch(rawQuery: string, options: SearchOptions = {}): FullTextSearchResponse {
  const startedAt = performance.now();
  const term = rawQuery.trim();
  const limitPerType = Math.max(1, Math.min(100, options.limitPerType ?? 50));
  const requestedTypes: FtsEntityType[] =
    options.types && options.types.length > 0
      ? options.types.filter((t): t is FtsEntityType => (FTS_ENTITY_TYPES as readonly string[]).includes(t))
      : [...FTS_ENTITY_TYPES];

  const { matchExpr, terms } = buildFtsMatchQuery(term);
  if (!isFtsAvailable() || !matchExpr) {
    return fallbackLikeSearch(term, terms.length > 0 ? terms : [term], limitPerType, startedAt);
  }

  ensureFtsSynced(requestedTypes);

  const typePlaceholders = requestedTypes.map(() => '?').join(',');
  // bm25 权重：doc_key(0), entity_type(0), entity_id(0), title_tokens(3.0), body_tokens(1.0)
  // SQLite FTS5 bm25() 返回越小越相关（通常为负数），因此按 bm25 ASC 排序
  const maxTotalScan = Math.min(400, limitPerType * requestedTypes.length);
  const rawMatches = sqlite
    .prepare(
      `SELECT f.doc_key AS docKey,
              f.entity_type AS entityType,
              f.entity_id AS entityId,
              bm25(search_fts_index, 0.0, 0.0, 0.0, 3.0, 1.0) AS rankScore,
              COALESCE(d.source_updated_at, 0) AS updatedAt
       FROM search_fts_index f
       LEFT JOIN search_fts_docs d ON d.doc_key = f.doc_key
       WHERE search_fts_index MATCH ?
         AND f.entity_type IN (${typePlaceholders})
       ORDER BY rankScore ASC, updatedAt DESC
       LIMIT ?`,
    )
    .all(matchExpr, ...requestedTypes, maxTotalScan) as Array<{
    docKey: string;
    entityType: FtsEntityType;
    entityId: string;
    rankScore: number;
    updatedAt: number;
  }>;

  const grouped = new Map<FtsEntityType, Array<{ entityId: string; score: number }>>();
  for (const t of FTS_ENTITY_TYPES) grouped.set(t, []);

  for (const m of rawMatches) {
    const arr = grouped.get(m.entityType);
    if (!arr || arr.length >= limitPerType) continue;
    // 将 bm25 负值转为直觉正相关度分值（越大越相关）
    const score = Number(Math.max(0.01, -m.rankScore).toFixed(4));
    arr.push({ entityId: m.entityId, score });
  }

  const captures = hydrateCaptureHits(grouped.get('capture')!, terms);
  const attempts = hydrateAttemptHits(grouped.get('attempt')!, terms);
  const experiences = requestedTypes.includes('experience')
    ? hydrateExperienceHits(grouped.get('experience')!, term, terms, Math.min(limitPerType, 24))
    : [];
  const diaries = hydrateDiaryHits(grouped.get('diary')!, terms);
  const topics = hydrateTopicHits(grouped.get('topic')!, terms);
  const resources = hydrateResourceHits(grouped.get('resource')!, terms);
  const memories = hydrateMemoryHits(grouped.get('memory')!, terms);
  const conversations = hydrateConversationHits(grouped.get('conversation')!, terms);

  const unified: SearchUnifiedHit[] = [
    ...captures.map((c) => ({
      docKey: `capture:${c.id}`,
      entityType: 'capture' as const,
      id: c.id,
      title: firstLine(c.rawText, '未命名念头'),
      snippet: c.snippet,
      matchField: c.matchField,
      href: `/capture/${c.id}`,
      score: c.score,
      updatedAt: c.updatedAt,
      badge: c.archived ? '念头·归档' : '念头',
    })),
    ...attempts.map((a) => ({
      docKey: `attempt:${a.id}`,
      entityType: 'attempt' as const,
      id: a.id,
      title: firstLine(a.step, '实践'),
      snippet: a.snippet,
      matchField: a.matchField,
      href: `/attempt/${a.id}`,
      score: a.score,
      updatedAt: a.updatedAt,
      badge: '实践',
    })),
    ...experiences.map((e) => ({
      docKey: `experience:${e.id}`,
      entityType: 'experience' as const,
      id: e.id,
      title: e.title,
      snippet: e.snippet,
      matchField: e.matchReason,
      href: `/experience/${e.id}`,
      score: e.score ?? 0.5,
      updatedAt: e.updatedAt,
      badge: '经验',
    })),
    ...diaries.map((d) => ({
      docKey: `diary:${d.id}`,
      entityType: 'diary' as const,
      id: d.id,
      title: d.title,
      snippet: d.snippet,
      matchField: d.matchField,
      href: `/diary?view=daily&date=${encodeURIComponent(d.dateKey)}`,
      score: d.score,
      updatedAt: d.updatedAt,
      badge: '日记',
    })),
    ...topics.map((t) => ({
      docKey: `topic:${t.id}`,
      entityType: 'topic' as const,
      id: t.id,
      title: t.title,
      snippet: t.snippet,
      matchField: t.matchField,
      href: `/topics/${t.id}`,
      score: t.score,
      updatedAt: t.updatedAt,
      badge: t.archived ? '主题·归档' : '主题',
    })),
    ...resources.map((r) => ({
      docKey: `resource:${r.id}`,
      entityType: 'resource' as const,
      id: r.id,
      title: r.title,
      snippet: r.snippet,
      matchField: r.matchField,
      href: `/resource/${r.id}`,
      score: r.score,
      updatedAt: r.updatedAt,
      badge: '资料',
    })),
    ...memories.map((m) => ({
      docKey: `memory:${m.id}`,
      entityType: 'memory' as const,
      id: m.id,
      title: m.title?.trim() || firstLine(m.content, '长期记忆'),
      snippet: m.snippet,
      matchField: m.matchField,
      href: `/memories?focus=${encodeURIComponent(m.id)}`,
      score: m.score,
      updatedAt: m.updatedAt,
      badge: m.status === 'candidate' ? '记忆·候选' : '记忆',
    })),
    ...conversations.map((cv) => ({
      docKey: `conversation:${cv.id}`,
      entityType: 'conversation' as const,
      id: cv.id,
      title: cv.title,
      snippet: cv.snippet,
      matchField: cv.matchField,
      href: `/?conversation=${encodeURIComponent(cv.id)}`,
      score: cv.score,
      updatedAt: cv.updatedAt,
      badge: '对话',
    })),
  ].sort((a, b) => (b.score !== a.score ? b.score - a.score : b.updatedAt - a.updatedAt));

  return {
    query: term,
    engine: 'fts5',
    elapsedMs: Number((performance.now() - startedAt).toFixed(2)),
    terms,
    totalHits: unified.length,
    captures,
    attempts,
    experiences,
    diaries,
    topics,
    resources,
    memories,
    conversations,
    unified,
  };
}
