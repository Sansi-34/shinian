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
 *  4. 增量维护由 db/ftsIndex 处理。变更日志与本地待处理键共同驱动投影，
 *     搜索时额外检查来源的聚合签名。完整核对或修复由用户显式触发。
 */
import { sqlite } from '../db/db';
import { listExperiences, searchExperiences } from './experienceService';

import { firstLine, FTS_ENTITY_TYPES, type FtsEntityType, isFtsAvailable, normalizeForSearch, SEGMENT_SPLIT_RE, tableExists } from '../db/ftsDocuments';
import { ensureFtsSynced } from '../db/ftsIndex';
import { VISIBLE_DIARY_BODY, VISIBLE_DIARY } from '../db/diaryProjection';
export { FTS_ENTITY_TYPES, type FtsEntityType, isFtsAvailable, normalizeForSearch, tokenizeForFtsIndex } from '../db/ftsDocuments';
export { ensureFtsSynced, rebuildFtsIndex, getFtsIndexStats, checkFtsConsistency, refreshChangedFtsDocuments, type FtsIndexStats } from '../db/ftsIndex';

type ExperienceSearchHit = ReturnType<typeof searchExperiences>[number];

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
const MAX_QUERY_TERMS = 8;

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
      `SELECT id, period_key AS dateKey, status, ${VISIBLE_DIARY_BODY} AS bodyMarkdown,
              user_reflection AS userReflection, updated_at AS updatedAt
       FROM growth_diaries
       WHERE ${VISIBLE_DIARY} AND id IN (${placeholders})`,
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
    const inRef = !row.bodyMarkdown.trim() || includesAnyTerm(row.userReflection, terms);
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
