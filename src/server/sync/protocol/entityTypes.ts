/**
 * SHINIAN-ARCH-001F · 同步协议层：实体类型与顺序（`sync/protocol`）。
 *
 * 为什么单独成文件：实体类型原本定义在 1,500+ 行的 `syncEngineService.ts` 里，
 * 于是任何需要「同步实体清单」的模块（引用策略表、诊断、测试、导出）
 * 都必须 import 整个同步引擎 —— 这既拖慢启动，也会立刻形成循环依赖。
 *
 * 本文件是叶子：零依赖，只描述协议常量。
 *
 * 依赖方向（必须保持单向）：
 *   syncEngineService → sync/protocol/entityTypes ← sync/entities/referencePolicy
 */

/** 参与跨端同步的实体类型（白名单，顺序即 `SYNC_ENTITY_TYPES` 的公开顺序）。 */
export const SYNC_ENTITY_TYPES = [
  'capture',
  'topic',
  'topic_member',
  'experience_note',
  'attempt',
  'schedule',
  'diary',
  'memory',
] as const;

export type SyncEntityType = (typeof SYNC_ENTITY_TYPES)[number];

/**
 * 落库顺序：父实体在前，子实体在后。
 *
 * 数值本身没有语义，只有**相对顺序**有意义。
 * 注意 `topic`(2) 早于 `attempt`(5) —— 这正是 `topics.next_attempt_id`
 * 在同一批次内必须先置 NULL 再回填的原因（见 `sync/apply/pendingRefs`）。
 */
export const UPSERT_ORDER: Readonly<Record<SyncEntityType, number>> = {
  capture: 1,
  topic: 2,
  experience_note: 3,
  topic_member: 4,
  attempt: 5,
  schedule: 6,
  diary: 7,
  memory: 8,
};

/** 实体类型 → 物理表名（同步层唯一认可的映射）。 */
export const SYNC_ENTITY_TABLES: Readonly<Record<SyncEntityType, string>> = {
  capture: 'captures',
  topic: 'topics',
  topic_member: 'topic_members',
  experience_note: 'experience_notes',
  attempt: 'attempts',
  schedule: 'schedule_blocks',
  diary: 'growth_diaries',
  memory: 'memories',
};

/** 该类型是否为合法同步实体。 */
export function isSyncEntityType(value: string): value is SyncEntityType {
  return (SYNC_ENTITY_TYPES as readonly string[]).includes(value);
}
