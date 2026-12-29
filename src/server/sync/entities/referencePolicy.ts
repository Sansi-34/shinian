/**
 * SHINIAN-ARCH-001F · 同步实体的**引用策略表**（关系补全与实体落库分离的基础）。
 *
 * 为什么必须独立成表：旧实现在 `sanitizeForeignKeys` 里对每个外键列做同一件事——
 * 「父不存在 → 置 NULL」。这对**必填父**是对的（避免孤儿行），
 * 但对**软引用**是灾难：`topic.next_attempt_id`、`attempt.plan_id` 这类"指针"
 * 只是暂时还没到，置 NULL 就是**永久丢掉一条用户数据的归属关系**，
 * 而且不会报错、不会留冲突记录。
 *
 * 本表把每个引用列显式归类，三种处理语义：
 *
 * | 类别 | 父缺失时 | 理由 |
 * | --- | --- | --- |
 * | `required` | **整行跳过**（记 skipped + 原因） | 没有父就无法确定归属，落库会产生永远清不掉的孤儿 |
 * | `deferred` | **原样保留**，等父到达后自愈 | 这是"还没到"，不是"不存在"；永久清空 = 静默丢数据 |
 * | `local-only` | **永不改动** | 该父实体不在同步范围内（如 `plans`），本机理解不了但也不能篡改 |
 *
 * 「自愈」为什么成立：SQLite 侧这些列**没有强制外键**（已实测：悬空 `plan_id` 可正常插入），
 * 因此保留悬空值不会破坏写入；父实体后续到达时，引用天然生效，无需重写。
 *
 * 依赖边界：本文件零依赖（纯数据 + 纯函数），可被同步引擎、导出、测试同时读取。
 */

import type { SyncEntityType } from '../protocol/entityTypes';

/** 引用列的处理类别。 */
export type ReferenceKind = 'required' | 'deferred' | 'local-only';

export interface ReferenceRule {
  readonly column: string;
  readonly kind: ReferenceKind;
  /** 指向的目标表（`local-only` 也需要，用于诊断报告）。 */
  readonly targetTable: string;
  /** 目标表中的主键列（默认 `id`）。 */
  readonly targetColumn?: string;
  /** 人类可读说明（会出现在 skipped 原因与诊断里）。 */
  readonly note: string;
}

/**
 * 每个同步实体的引用规则。
 *
 * 只登记**跨实体引用**列；同实体内字段不在此列。
 */
export const ENTITY_REFERENCE_RULES: Readonly<Record<SyncEntityType, readonly ReferenceRule[]>> = {
  capture: [],

  topic: [
    {
      column: 'next_attempt_id',
      kind: 'deferred',
      targetTable: 'attempts',
      note: '主题钉住的下一步尝试；同一批次里 attempt 的 UPSERT_ORDER(5) 晚于 topic(2)，'
        + '旧实现会在此处置 NULL 从而永久丢失该钉住关系',
    },
  ],

  topic_member: [
    { column: 'topic_id', kind: 'required', targetTable: 'topics', note: '成员关系必须有所属主题' },
    { column: 'capture_id', kind: 'required', targetTable: 'captures', note: '成员关系必须引用一个念头' },
  ],

  experience_note: [
    { column: 'capture_id', kind: 'required', targetTable: 'captures', note: '经验必须挂在一条念头上' },
    { column: 'origin_attempt_id', kind: 'deferred', targetTable: 'attempts', note: '来源尝试（可后到）' },
    { column: 'context_capture_id', kind: 'deferred', targetTable: 'captures', note: '上下文念头（可后到）' },
    { column: 'origin_query_id', kind: 'local-only', targetTable: 'ask_queries', note: '提问记录不参与跨端同步（含内容快照），不得篡改' },
  ],

  attempt: [
    {
      column: 'capture_id',
      kind: 'required',
      targetTable: 'captures',
      note: '尝试必须有所属念头；父缺失时旧实现置 NULL 落了孤儿，界面上看不到归属却会出现在导出里',
    },
    { column: 'topic_id', kind: 'deferred', targetTable: 'topics', note: '主题归属（可后到）' },
    {
      column: 'plan_id',
      kind: 'local-only',
      targetTable: 'plans',
      note: 'plans 不在 SYNC_ENTITY_TYPES 白名单；旧实现每次同步都把它清空，'
        + '等于每次跨设备同步都切断一次「计划 → 尝试」的跨页依赖',
    },
    { column: 'plan_step_id', kind: 'local-only', targetTable: 'plan_steps', note: '与 plan_id 同源，必须整体保留或整体清除' },
    { column: 'plan_revision', kind: 'local-only', targetTable: 'plans', note: '与 plan_id 同源' },
    { column: 'source_attempt_id', kind: 'deferred', targetTable: 'attempts', note: '来源尝试（可后到）' },
    { column: 'schedule_id', kind: 'deferred', targetTable: 'schedule_blocks', note: '关联日程（可后到）' },
  ],

  schedule: [
    { column: 'attempt_id', kind: 'deferred', targetTable: 'attempts', note: '日程可挂在尝试上；独立日程该列为空' },
    { column: 'topic_id', kind: 'deferred', targetTable: 'topics', note: '主题归属（可后到）' },
    { column: 'plan_id', kind: 'local-only', targetTable: 'plans', note: '与 attempt.plan_id 同源' },
    { column: 'plan_step_id', kind: 'local-only', targetTable: 'plan_steps', note: '与 attempt.plan_id 同源' },
  ],

  diary: [
    { column: 'topic_id', kind: 'deferred', targetTable: 'topics', note: '主题日记归属（可后到）' },
    { column: 'synced_capture_id', kind: 'deferred', targetTable: 'captures', note: '回链到念头（可后到）' },
  ],

  memory: [
    { column: 'topic_id', kind: 'deferred', targetTable: 'topics', note: '主题范围（可后到）' },
  ],
};

/** 一次性取出某实体的全部引用规则。 */
export function referenceRulesOf(entityType: SyncEntityType): readonly ReferenceRule[] {
  return ENTITY_REFERENCE_RULES[entityType] ?? [];
}

/** 取某一列的策略（未登记 = `deferred`，即默认**不破坏**数据）。 */
export function referenceKindOf(entityType: SyncEntityType, column: string): ReferenceKind {
  const rule = referenceRulesOf(entityType).find((item) => item.column === column);
  return rule?.kind ?? 'deferred';
}

/** 该实体是否含「必须父」引用（决定它在父缺失时是否可能被跳过）。 */
export function hasRequiredReference(entityType: SyncEntityType): boolean {
  return referenceRulesOf(entityType).some((item) => item.kind === 'required');
}

/** 诊断用：列出全部 `local-only` 引用（这些是"同步不能碰"的跨页依赖）。 */
export function localOnlyReferences(): ReadonlyArray<{ entity: SyncEntityType; rule: ReferenceRule }> {
  const out: Array<{ entity: SyncEntityType; rule: ReferenceRule }> = [];
  for (const entity of Object.keys(ENTITY_REFERENCE_RULES) as SyncEntityType[]) {
    for (const rule of ENTITY_REFERENCE_RULES[entity]) {
      if (rule.kind === 'local-only') out.push({ entity, rule });
    }
  }
  return out;
}

/**
 * 同步过程中的引用诊断（**可观察性**的一部分）。
 *
 * 为什么必须有：旧实现把"父缺失"静默处理掉，运维与用户都无从得知
 * 「这次同步有 3 条引用因为父未到达而被保留 / 有 1 行因为父缺失被跳过」。
 * 有了这份诊断，同步结果可以如实回报，测试也能断言"确实保留了而不是碰巧没触发"。
 */
export interface SyncReferenceDiagnostics {
  /** 因必填父缺失而**整行跳过**的实体。 */
  readonly skipped: Array<{ entityType: SyncEntityType; column: string; value: string; reason: string }>;
  /** 因父尚未到达而**原样保留**的软引用（父到达后自愈）。 */
  readonly deferred: Array<{ entityType: SyncEntityType; column: string; value: string; reason: string }>;
  /** 因属于本地专属范围而**未被改动**的引用。 */
  readonly localOnlyPreserved: Array<{ entityType: SyncEntityType; column: string; value: string }>;
}

/** 创建一份空诊断。 */
export function createReferenceDiagnostics(): SyncReferenceDiagnostics {
  return { skipped: [], deferred: [], localOnlyPreserved: [] };
}
