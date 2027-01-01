/**
 * SHINIAN-ARCH-001F · 关系补全（实体落库之后、事务提交之前的第二遍）。
 *
 * ── 为什么必须两遍 ────────────────────────────────────────────────────
 *
 * 同步是**无序**到达的，但 SQLite 的外键是**立刻**检查的。以本仓真实约束为例：
 *
 * ```
 * topics.next_attempt_id  TEXT REFERENCES attempts(id)
 * attempts(plan_id, plan_revision) REFERENCES plan_versions(plan_id, revision)
 * ```
 *
 * 同一批次里 `topic`(UPSERT_ORDER=2) 早于 `attempt`(=5)。第一遍写 topic 时
 * attempt 还不存在 → 外键失败。旧实现的做法是「把 next_attempt_id 置 NULL」，
 * 于是**钉住关系被永久删除**（SC-03a）。
 *
 * 正确做法（本文件）：第一遍把「暂未到达的引用」写为 NULL 并**记住原值**，
 * 第二遍在全部实体落库之后统一回填。这样：
 *   · 不违反外键；
 *   · 引用**不会被永久清空**（原值在 `sync_pending_refs` 里，可回填、可审计）；
 *   · 乱序到达、跨页依赖、断线重试都能自愈。
 *
 * ── 与「删除墓碑」的区别 ─────────────────────────────────────────────
 * 待补全引用**不是**墓碑：墓碑表示"这条数据被用户删除了"，待补全引用表示
 * "这条引用暂时还没到"。两者混用会导致「删掉的数据被同步复活」，
 * 所以这里用独立表 `sync_pending_refs`，与 0031 的墓碑机制完全分离。
 */

import { sqlite } from '../../../db/db';
import type { SyncEntityType } from '../protocol/entityTypes';

export interface PendingRefInput {
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly column: string;
  readonly targetTable: string;
  readonly targetColumn: string;
  readonly targetValue: string;
}

/** 主键：同一实体的同一列只会记一条（后到的覆盖先到的，避免堆积）。 */
function pendingIdOf(input: PendingRefInput): string {
  return `${input.entityType}:${input.entityId}:${input.column}`;
}

/**
 * 登记一条「暂未到达的引用」。
 *
 * 幂等：同一 (实体, 列) 重复登记会更新目标值而不是新增行。
 */
export function recordPendingRef(input: PendingRefInput): void {
  sqlite
    .prepare(
      `INSERT INTO sync_pending_refs
         (id, entity_type, entity_id, column_name, target_table, target_column, target_value, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
       ON CONFLICT(id) DO UPDATE SET
         target_table = excluded.target_table,
         target_column = excluded.target_column,
         target_value = excluded.target_value,
         created_at = excluded.created_at,
         resolved_at = NULL`,
    )
    .run(
      pendingIdOf(input),
      input.entityType,
      input.entityId,
      input.column,
      input.targetTable,
      input.targetColumn,
      input.targetValue,
      Date.now(),
    );
}

export interface CompletionReport {
  /** 本次成功回填的引用数。 */
  readonly resolved: number;
  /** 回填后仍然缺父、继续等待的引用数。 */
  readonly stillPending: number;
  /** 回填失败（外键仍不满足等）的明细，供诊断。 */
  readonly failures: ReadonlyArray<{ id: string; column: string; error: string }>;
}

type ReferencePolicy = (type: SyncEntityType) => readonly {
  kind: string; column: string; targetTable: string; targetColumn?: string;
}[];

function referenceColumn(column: string): string {
  if (!/^[a-z_]+_id$/.test(column)) throw new Error('待补全列必须是引用 ID');
  return column;
}

/**
 * 关系补全：把所有「目标已存在」的待补全引用回填到实体行上。
 *
 * 必须在同一事务内、且在**全部实体落库之后**调用。
 * 回填只做 `UPDATE`，不插入、不删除，因此不会制造新的墓碑或冲突。
 */
export function completePendingRefs(rulesFor: ReferencePolicy): CompletionReport {
  const rows = sqlite
    .prepare(
      `SELECT id, entity_type, entity_id, column_name, target_table, target_column, target_value
         FROM sync_pending_refs
        WHERE resolved_at IS NULL`,
    )
    .all() as Array<{
      id: string;
      entity_type: string;
      entity_id: string;
      column_name: string;
      target_table: string;
      target_column: string;
      target_value: string;
    }>;

  if (rows.length === 0) return { resolved: 0, stillPending: 0, failures: [] };

  const tableOf: Record<string, string> = {
    capture: 'captures',
    topic: 'topics',
    topic_member: 'topic_members',
    experience_note: 'experience_notes',
    attempt: 'attempts',
    schedule: 'schedule_blocks',
    diary: 'growth_diaries',
    memory: 'memories',
  };

  let resolved = 0;
  let stillPending = 0;
  const failures: Array<{ id: string; column: string; error: string }> = [];
  const now = Date.now();

  for (const row of rows) {
    const entityTable = Object.hasOwn(tableOf, row.entity_type) ? tableOf[row.entity_type] : null;
    const rule = entityTable && rulesFor(row.entity_type as SyncEntityType)
      .find((entry) => entry.kind === 'deferred' && entry.column === row.column_name);
    if (!entityTable || !rule || rule.targetTable !== row.target_table || (rule.targetColumn ?? 'id') !== row.target_column) {
      failures.push({ id: row.id, column: row.column_name, error: '未登记的同步引用' });
      stillPending += 1;
      continue;
    }
    const pk = row.entity_type === 'experience_note' ? 'capture_id' : 'id';
    // 父是否已到达？同时确认实体本身还在（可能已被同步删除）。
    const targetReady = sqlite
      .prepare(`SELECT 1 AS ok FROM ${row.target_table} WHERE ${row.target_column} = ? LIMIT 1`)
      .get(row.target_value);
    if (!targetReady) {
      stillPending += 1;
      continue;
    }
    const entityReady = sqlite
      .prepare(`SELECT 1 AS ok FROM ${entityTable} WHERE ${pk} = ? LIMIT 1`)
      .get(row.entity_id);
    if (!entityReady) {
      // 实体已不存在：这条待补全引用永远无法成立，标记为已处理避免无限累积。
      sqlite
        .prepare('UPDATE sync_pending_refs SET resolved_at = ? WHERE id = ?')
        .run(now, row.id);
      continue;
    }

    try {
      sqlite
        .prepare(`UPDATE ${entityTable} SET ${referenceColumn(row.column_name)} = ? WHERE ${pk} = ? AND ${referenceColumn(row.column_name)} IS NULL`)
        .run(row.target_value, row.entity_id);
      sqlite.prepare('UPDATE sync_pending_refs SET resolved_at = ? WHERE id = ?').run(now, row.id);
      resolved += 1;
    } catch (error: unknown) {
      failures.push({
        id: row.id,
        column: row.column_name,
        error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200),
      });
      stillPending += 1;
    }
  }

  return { resolved, stillPending, failures };
}

export interface PendingRefSnapshotRow {
  readonly entityType: string;
  readonly entityId: string;
  readonly column: string;
  readonly targetValue: string;
  readonly createdAt: number;
}

/**
 * 读取仍待补全的引用（诊断 / 同步状态接口 / 测试用）。
 *
 * 这是「可观察性」要求：不能只有内部队列，必须能被查询与展示。
 */
export function listPendingRefs(limit = 200): readonly PendingRefSnapshotRow[] {
  const rows = sqlite
    .prepare(
      `SELECT entity_type, entity_id, column_name, target_value, created_at
         FROM sync_pending_refs
        WHERE resolved_at IS NULL
        ORDER BY created_at ASC
        LIMIT ?`,
    )
    .all(limit) as Array<{
      entity_type: string;
      entity_id: string;
      column_name: string;
      target_value: string;
      created_at: number;
    }>;
  return rows.map((row) => ({
    entityType: row.entity_type,
    entityId: row.entity_id,
    column: row.column_name,
    targetValue: row.target_value,
    createdAt: row.created_at,
  }));
}
