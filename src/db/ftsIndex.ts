import { sqlite } from './db';

import { FTS_ENTITY_TYPES, type FtsEntityType, isFtsAvailable, loadSourceDocsForType, tableExists, tokenizeForFtsIndex, VISIBLE_DIARY, type SourceDoc } from './ftsDocuments';

export interface FtsIndexStats {
  ready: boolean;
  totalDocs: number;
  counts: Record<FtsEntityType, number>;
  lastIndexedAt: number | null;
  maintenance: FtsMaintenance | null;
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
                  COALESCE(MAX(MAX(c.updated_at, COALESCE(e.updated_at,c.updated_at))), 0) AS m,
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
           FROM growth_diaries WHERE ${VISIBLE_DIARY}`,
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

interface FtsMaintenance {
  status: 'ok' | 'pending' | 'failed';
  rebuildRequired: boolean;
  throughSeq: number;
  latestSeq: number;
  failedAt: number | null;
  errorCode: string | null;
}

function progress(): FtsMaintenance | null {
  if (!tableExists('search_fts_progress')) return null;
  const row = sqlite.prepare(`SELECT through_seq AS throughSeq, failed_at AS failedAt, error_code AS errorCode,
    COALESCE((SELECT MAX(seq) FROM sync_changelog),0) AS latestSeq,
    EXISTS(SELECT 1 FROM search_fts_dirty) AS dirty, rebuild_required AS needsRebuild
    FROM search_fts_progress WHERE id=1`).get() as Omit<FtsMaintenance, 'status' | 'rebuildRequired'>
      & { dirty: number; needsRebuild: number };
  const { dirty, needsRebuild, ...state } = row;
  return { ...state, rebuildRequired: Boolean(needsRebuild),
    status: row.failedAt !== null ? 'failed' : dirty || row.latestSeq !== row.throughSeq ? 'pending' : 'ok' };
}

function checkpoint(seq: number, repaired = false) {
  sqlite.prepare('DELETE FROM search_fts_dirty').run();
  sqlite.prepare('UPDATE search_fts_progress SET through_seq=? WHERE id=1').run(seq);
  // 局部追平只证明本批次成功，不能代替此前失败的全量修复。
  sqlite.prepare(`UPDATE search_fts_progress SET failed_at=NULL, error_code=NULL, rebuild_required=0
    WHERE id=1 AND (rebuild_required=0 OR ?=1)`).run(Number(repaired));
}

function removeKeys(keys: string[]) {
  if (!keys.length) return;
  const json = JSON.stringify(keys);
  // doc_key 是 FTS5 的 UNINDEXED 列。一次批量摘除，避免逐键遍历虚表。
  sqlite.prepare('DELETE FROM search_fts_index WHERE doc_key IN (SELECT value FROM json_each(?))').run(json);
  sqlite.prepare('DELETE FROM search_fts_docs WHERE doc_key IN (SELECT value FROM json_each(?))').run(json);
}

function tokens(doc: SourceDoc) {
  return [tokenizeForFtsIndex(doc.titleRaw, 1024), tokenizeForFtsIndex(doc.bodyRaw)] as const;
}

function insertDocs(docs: SourceDoc[]) {
  if (!docs.length) return;
  const insert = sqlite.prepare(`INSERT INTO search_fts_index
    (doc_key, entity_type, entity_id, title_tokens, body_tokens) VALUES (?, ?, ?, ?, ?)`);
  const meta = sqlite.prepare(`INSERT INTO search_fts_docs
    (doc_key, entity_type, entity_id, source_updated_at, source_revision, indexed_at) VALUES (?, ?, ?, ?, ?, ?)`);
  const now = Date.now();
  for (const doc of docs) {
    insert.run(doc.docKey, doc.entityType, doc.entityId, ...tokens(doc));
    meta.run(doc.docKey, doc.entityType, doc.entityId, doc.updatedAt, doc.revision, now);
  }
}

function projectChanges() {
  const state = progress();
  if (!state || state.status === 'ok') return 0;
  if (!isFtsAvailable()) throw new Error('FTS unavailable');
  const changes = sqlite.prepare(`SELECT entity_type, entity_id FROM sync_changelog WHERE seq > ? AND seq <= ?
    UNION SELECT entity_type, entity_id FROM search_fts_dirty`)
    .all(state.throughSeq, state.latestSeq) as Array<{ entity_type: string; entity_id: string }>;
  const groups = new Map<FtsEntityType, Set<string>>();
  function mark(type: FtsEntityType, id: string) {
    if (!groups.has(type)) groups.set(type, new Set());
    groups.get(type)!.add(id);
  }
  for (const { entity_type: type, entity_id: id } of changes) {
    // 念头与经验共用 captures 主键，改 kind 必须同时淘汰旧投影。id 可能含冒号，绝不拆键。
    if (type === 'capture') {
      mark('capture', id);
      mark('experience', id);
    } else if (type === 'experience_note') {
      mark('experience', id);
    } else if ((FTS_ENTITY_TYPES as readonly string[]).includes(type)) {
      mark(type as FtsEntityType, id);
    }
  }
  const keys = [...groups].flatMap(([type, ids]) => [...ids].map((id) => `${type}:${id}`));
  removeKeys(keys);
  for (const [type, ids] of groups) insertDocs(loadSourceDocsForType(type, [...ids]));
  checkpoint(state.latestSeq);
  return keys.length;
}

function recordFailure(error: unknown, rebuilding = false) {
  const code = (error as { code?: unknown } | null)?.code;
  // 不持久化异常原文，驱动错误可能携带用户数据或 SQL 参数。
  const safeCode = typeof code === 'string' && /^SQLITE_[A-Z0-9_]+$/.test(code) ? code : 'FTS_PROJECTION_FAILED';
  sqlite.prepare(`UPDATE search_fts_progress SET failed_at=?, error_code=?,
    rebuild_required=MAX(rebuild_required, ?) WHERE id=1`).run(Date.now(), safeCode, Number(rebuilding));
}

/** 嵌套调用使用 SAVEPOINT。失败只撤销索引写入，保留队列与旧游标，在后续同步或搜索时重试。 */
export function refreshChangedFtsDocuments(): number {
  try {
    return sqlite.transaction(projectChanges)();
  } catch (error) {
    recordFailure(error);
    return -1;
  }
}

/** 在读路径先追上变更，再保留原来的聚合签名兜底（例如旧库首次建索引）。 */
export function ensureFtsSynced(types: readonly FtsEntityType[] = FTS_ENTITY_TYPES, force = false): number {
  if (!isFtsAvailable()) return 0;
  let changed = refreshChangedFtsDocuments();
  if (changed < 0) throw new Error('FTS 更新失败，请检查索引状态或执行重建。');
  for (const type of types) {
    let retryIds: string[] = [];
    try {
      if (!force && computeTableSignature(type) === computeIndexedSignature(type)) continue;
      changed += sqlite.transaction(() => {
        const existing = sqlite.prepare(`SELECT doc_key AS docKey, entity_id AS entityId,
          source_updated_at AS updatedAt, source_revision AS revision FROM search_fts_docs WHERE entity_type = ?`)
          .all(type) as Array<Pick<SourceDoc, 'docKey' | 'entityId' | 'updatedAt' | 'revision'>>;
        const remaining = new Map(existing.map((r) => [r.docKey, r]));
        const docs = loadSourceDocsForType(type).filter((doc) => {
          const prev = remaining.get(doc.docKey);
          remaining.delete(doc.docKey);
          return force || !prev || prev.updatedAt !== doc.updatedAt || prev.revision !== doc.revision;
        });
        const affected = [...remaining.values(), ...docs];
        retryIds = affected.map((doc) => doc.entityId);
        removeKeys(affected.map((doc) => doc.docKey));
        insertDocs(docs);
        return affected.length;
      })();
    } catch (error) {
      // 签名兜底发现的缺口没有对应的待处理日志。回滚后补登记，防止下一次空刷新误报成功。
      if (tableExists('search_fts_progress')) sqlite.transaction(() => {
        if (retryIds.length) sqlite.prepare(`INSERT OR IGNORE INTO search_fts_dirty(entity_type, entity_id)
          SELECT ?, value FROM json_each(?)`).run(type, JSON.stringify(retryIds));
        recordFailure(error, retryIds.length === 0);
      })();
      throw new Error('FTS 校验修复失败，请检查索引状态。');
    }
  }
  return changed;
}

/** 整个全量修复只有一个提交点。失败时上一份可用索引和待处理键均保留。 */
export function rebuildFtsIndex(): FtsIndexStats {
  if (!isFtsAvailable()) return getFtsIndexStats();
  try {
    sqlite.transaction(() => {
      sqlite.prepare('DELETE FROM search_fts_index').run();
      sqlite.prepare('DELETE FROM search_fts_docs').run();
      for (const type of FTS_ENTITY_TYPES) insertDocs(loadSourceDocsForType(type));
      const state = progress();
      if (state) checkpoint(state.latestSeq, true);
    })();
  } catch (error) {
    if (tableExists('search_fts_progress')) recordFailure(error, true);
    throw error;
  }
  return getFtsIndexStats();
}

/** 只读深检。逐项比较分词、来源版本、主键及重复行，不向调用者返回原文。 */
export function checkFtsConsistency() {
  return sqlite.transaction(() => {
    const missing = new Set<string>();
    const wrong = new Set<string>();
    const docs = FTS_ENTITY_TYPES.flatMap((type) => loadSourceDocsForType(type));
    const expected = new Map(docs.map((doc) => [doc.docKey, doc]));
    for (const table of ['search_fts_docs', 'search_fts_index']) {
      const seen = new Set<string>();
      for (const row of sqlite.prepare(`SELECT * FROM ${table}`).iterate() as Iterable<Record<string, unknown>>) {
        const key = String(row.doc_key);
        const doc = expected.get(key);
        if (!doc || seen.has(key) || row.entity_id !== doc.entityId || row.entity_type !== doc.entityType) {
          wrong.add(key);
        } else if (table === 'search_fts_docs') {
          if (row.source_revision !== doc.revision || row.source_updated_at !== doc.updatedAt) wrong.add(key);
        } else {
          const [title, body] = tokens(doc);
          if (row.title_tokens !== title || row.body_tokens !== body) wrong.add(key);
        }
        seen.add(key);
      }
      for (const key of expected.keys()) if (!seen.has(key)) missing.add(key);
    }
    return { ok: !missing.size && !wrong.size, expected: docs.length, missing: missing.size, mismatched: wrong.size };
  })();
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
    return { ready: false, totalDocs: 0, counts, lastIndexedAt: null, maintenance: progress() };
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
  return { ready: true, totalDocs, counts, lastIndexedAt, maintenance: progress() };
}
