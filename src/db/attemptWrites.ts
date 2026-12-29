import { and, eq, getTableColumns } from 'drizzle-orm';
import {
  checkAttemptTransition, initialAttemptState, InvalidAttemptTransitionError, isAttemptState,
  type AttemptState,
} from '../core/attemptState';
import { db, sqlite } from './db';
import { attempts } from './schema';

export { InvalidAttemptTransitionError };

type NewAttempt = typeof attempts.$inferInsert;
type StoredAttempt = typeof attempts.$inferSelect;

/** 创建允许补录已经结束的实践，不能用同一主键重置现有状态。样例重复导入只忽略冲突。 */
export function insertAttempt(input: NewAttempt): StoredAttempt;
export function insertAttempt(input: NewAttempt, mode: 'if-absent'): StoredAttempt | undefined;
export function insertAttempt(input: NewAttempt, mode?: 'if-absent') {
  // BEFORE INSERT 早于 SQLite 的 ON CONFLICT，已存在的样例不应触发一次状态变更。
  if (mode === 'if-absent' && sqlite.prepare('SELECT 1 FROM attempts WHERE id=?').get(input.id)) return;
  const stmt = db.insert(attempts).values({ ...input, state: initialAttemptState(input.state) });
  return mode === 'if-absent' ? stmt.onConflictDoNothing().returning().get() : stmt.returning().get();
}

/**
 * 必须在写事务内按实际主键重读。不能相信传输层的 from、归档标记或更换后的父 ID。
 * 复制完整快照时，原值相同只表示元数据更新。owner 省略 state 时也不产生状态转换。
 */
function checkedAttemptState(id: string, requested: unknown, mode: 'edit' | 'replicate', parent?: unknown): AttemptState {
  if (!sqlite.inTransaction) throw new Error('attempt state requires a transaction');
  const current = sqlite.prepare(`SELECT a.state, c.archived_at AS archivedAt FROM attempts a
    LEFT JOIN captures c ON c.id=a.capture_id WHERE a.id=?`).get(id) as
      { state: string; archivedAt: number | null } | undefined;
  if (mode === 'replicate' && !current) {
    if (requested === undefined) throw new Error('missing attempt state');
    return initialAttemptState(requested);
  }
  if (current && isAttemptState(current.state) &&
      ((mode === 'edit' && requested === undefined) || (mode === 'replicate' && requested === current.state))) {
    return current.state;
  }
  const parentArchived = typeof parent === 'string'
    && !!sqlite.prepare('SELECT 1 FROM captures WHERE id=? AND archived_at IS NOT NULL').get(parent);
  const verdict = checkAttemptTransition(current?.state, requested, {
    deleted: !current, archived: current?.archivedAt != null || parentArchived,
  });
  if (!verdict.allowed) throw new InvalidAttemptTransitionError(verdict);
  return verdict.to;
}

type AttemptPatch = Partial<Pick<NewAttempt, 'step' | 'resultText' | 'outcome' | 'sourceUrl' | 'observedAt'>>;

/** PATCH 和 Agent 共用同一乐观锁。限定列，避免任意对象通过展开覆盖状态或版本。 */
export function updateAttempt(id: string, revision: number, state: unknown, updatedAt: number, patch: AttemptPatch = {}) {
  return sqlite.transaction(() => db.update(attempts).set({
    step: patch.step, resultText: patch.resultText, outcome: patch.outcome,
    sourceUrl: patch.sourceUrl, observedAt: patch.observedAt,
    revision: revision + 1, updatedAt, state: checkedAttemptState(id, state, 'edit'),
  }).where(and(eq(attempts.id, id), eq(attempts.revision, revision))).run())();
}

const attemptColumns = Object.entries(getTableColumns(attempts));

/** 只允许复制协议白名单和实际字段的交集。插入和冲突更新绑定同一份受检行。 */
export function upsertSyncedAttempt(data: Record<string, unknown>, columns: readonly string[]) {
  const id = data.id;
  if (typeof id !== 'string' || !id) throw new Error('missing attempt id');
  const fields = Object.fromEntries(attemptColumns
    .filter(([, col]) => columns.includes(col.name) && col.name !== 'state' && col.name !== 'id')
    .map(([prop, col]) => [prop, data[col.name] ?? null])) as Omit<NewAttempt, 'id' | 'state'>;
  const row = { ...fields, id, state: checkedAttemptState(id, data.state, 'replicate', data.capture_id) };
  db.insert(attempts).values(row).onConflictDoUpdate({ target: attempts.id, set: row }).run();
}
