import type Database from 'better-sqlite3';
import { GENERATED_DIARY, VISIBLE_DIARY } from './diaryProjection';

// 主库的 0031 负责通常的写入。防回声时只记录本机索引需要的键，包括级联与来源清洗。
// 连接级触发器不写入备份或同步日志，待处理键则与业务变更一同提交、回滚和跨进程保留。
const replicated = [
  ['captures', 'capture', 'id'],
  ['experience_notes', 'experience_note', 'capture_id'],
  ['attempts', 'attempt', 'id'],
  ['growth_diaries', 'diary', 'id'],
  ['topics', 'topic', 'id'],
  ['memories', 'memory', 'id'],
] as const;
const local = [
  ['resources', 'resource', 'id'],
  ['resource_chunks', 'resource', 'resource_id'],
  ['conversations', 'conversation', 'id'],
  ['conversation_messages', 'conversation', 'conversation_id'],
] as const;

// 已升级到 0035 的老库可能已经追平游标，正文改为不可见也不一定改变版本或文档数。
// 打开时先撤下旧草稿词项。仍有手写反思的行交给正常增量投影，不改日记或同步日志。
function retireLegacyDrafts(conn: Database.Database): void {
  const legacy = `${GENERATED_DIARY} AND body_markdown != ''`;
  if (!conn.prepare(`SELECT 1 FROM growth_diaries WHERE ${legacy} LIMIT 1`).get()) return;
  conn.transaction(() => {
    const keys = `SELECT 'diary:' || id FROM growth_diaries WHERE ${legacy}`;
    conn.prepare(`DELETE FROM search_fts_index WHERE doc_key IN (${keys})`).run();
    conn.prepare(`DELETE FROM search_fts_docs WHERE doc_key IN (${keys})`).run();
    conn.prepare(`INSERT OR IGNORE INTO search_fts_dirty(entity_type, entity_id)
      SELECT 'diary', id FROM growth_diaries WHERE ${legacy} AND ${VISIBLE_DIARY}`).run();
  }).immediate();
}

export function installFtsTracking(conn: Database.Database): void {
  // 旧迁移集和只包含部分表的兼容性测试库没有 0035。
  if (!conn.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='search_fts_dirty'").get()) return;
  retireLegacyDrafts(conn);

  function track([table, type, column]: readonly string[], guard: string) {
    const enqueue = (row: 'OLD' | 'NEW') => `
      INSERT INTO search_fts_dirty (entity_type, entity_id) VALUES ('${type}', ${row}.${column})
      ON CONFLICT DO NOTHING;`;
    for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
      // 常规更新由 0031 记录 NEW。换键时另外登记 OLD，避免历史键继续可搜。
      const when = guard && action === 'UPDATE' ? `${guard} OR OLD.${column} IS NOT NEW.${column}` : guard;
      conn.exec(`CREATE TEMP TRIGGER fts_local_${table}_${action} AFTER ${action} ON main.${table}
        ${when} BEGIN
          ${action !== 'INSERT' ? enqueue('OLD') : ''}
          ${action !== 'DELETE' ? enqueue('NEW') : ''}
        END`);
    }
  }
  for (const spec of replicated) track(spec, 'WHEN (SELECT active FROM sync_apply_guard WHERE id=1) = 1');
  for (const spec of local) track(spec, '');
}
