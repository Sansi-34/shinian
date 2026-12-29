/**
 * SHINIAN-ARCH-001G · 同步落库前的**通用行校验层**（P0-05）。
 *
 * ── 为什么需要 ────────────────────────────────────────────────────────
 *
 * `applyClientPush` 旧实现只做两件事：列白名单裁剪 + 按引用策略处理外键，
 * 然后直接 `upsertEntityRaw` 落库。**没有任何业务不变量校验**，于是远端（或被改过的
 * 客户端）可以推进来：
 *
 *   · 枚举列任意字符串（`attempts.state = 'bogus'`）——界面渲染不出来、统计全歪；
 *   · 必填列为空（`attempts.step = ''`）——列表里出现"无名尝试"；
 *   · 版本列为 0 / 负数（`revision = 0`）——后续每次并发判定都失效；
 *   · 主键为 NULL（SQLite 的 TEXT PRIMARY KEY **允许** NULL）——孤儿行。
 *
 * 而且这些行的落库方式最糟：**要么静默写进去，要么抛 NOT NULL/CHECK 异常把整批同步打断**
 * （事务回滚 + 500），与「逐行容错」的既有语义正相反。
 *
 * ── 本文件的定位 ─────────────────────────────────────────────────────
 *
 * 纯函数 + 纯数据：**只依赖协议层的实体类型**，不 import db / electron / fastify，
 * 因此可以被同步引擎、诊断接口与单元测试同时使用（也避免把 1,500 行的同步引擎
 * 拖进任何想读规则的模块）。
 *
 * 校验规则的唯一来源是**真实数据库约束**（`drizzle/migrations/*.sql` 里落地到
 * SQLite 的 NOT NULL / CHECK / UNIQUE，以及 API 层已经强制、但 SQLite 无 CHECK 的枚举）。
 * 每条规则都在 `note` 里标注出处（文件:行），任何"我觉得应该"的规则一律不写进来。
 *
 * ── 与既有分层的关系（只增不改） ──────────────────────────────────────
 *
 *  1. 引用完整性（父是否存在 / required-deferred-local-only）由 `sync/entities/referencePolicy`
 *     负责，本文件**完全不碰**；
 *  2. 日记业务键唯一性 `UNIQUE(scope_type, period_key, COALESCE(topic_id,''))` 需要读库
 *     （`findSameDayDiary`），属于落库层的冲突语义，不在本文件的纯函数范围内；
 *  3. 本文件只回答一个问题：**这一行本身是不是一条合法的实体行**。
 *
 * ── 错误码语义 ───────────────────────────────────────────────────────
 *
 * | 错误码 | 含义 | 典型触发 |
 * | --- | --- | --- |
 * | `sync_row_invalid_entity` | 实体类型不在 8 类白名单内 | 协议错乱 |
 * | `sync_row_not_object` | `data` 不是对象 | 客户端发了 null / 字符串 / 数组 |
 * | `sync_row_missing_primary_key` | 主键缺失、为空串 | 孤儿行的第一现场 |
 * | `sync_row_invalid_primary_key` | 主键类型不是文本 | 客户端把 id 数字化 |
 * | `sync_row_missing_field` | 必填列缺失或为 NULL | 字段被客户端裁掉 |
 * | `sync_row_empty_field` | 必填列是空串/全空白 | `step: ''` |
 * | `sync_row_invalid_type` | 文本列收到非文本 | `raw_text: 123` |
 * | `sync_row_invalid_enum` | 枚举值不在允许集合内 | `state: 'bogus'` |
 * | `sync_row_invalid_number` | 整数列收到非整数 | `starts_at: 'abc'` |
 * | `sync_row_invalid_revision` | 版本列非法（非正整数 / 低于下界） | `revision: 0` |
 * | `sync_row_invalid_boolean` | 0/1 标志列收到其它值 | `all_day: 2` |
 * | `sync_row_invalid_time_range` | 开始/结束时间关系不成立 | `ends_at <= starts_at` |
 */

import type { SyncEntityType } from '../protocol/entityTypes';
import { ATTEMPT_STATES, type AttemptTransitionRejectionCode } from '../../../core/attemptState';

/* ==========================================================================
 * 类型
 * ========================================================================== */

export type SyncRowIssueCode =
  | 'sync_row_invalid_entity'
  | 'sync_row_invalid_transition'
  | 'sync_row_not_object'
  | 'sync_row_missing_primary_key'
  | 'sync_row_invalid_primary_key'
  | 'sync_row_missing_field'
  | 'sync_row_empty_field'
  | 'sync_row_invalid_type'
  | 'sync_row_invalid_enum'
  | 'sync_row_invalid_number'
  | 'sync_row_invalid_revision'
  | 'sync_row_invalid_boolean'
  | 'sync_row_invalid_time_range';

export interface SyncRowIssue {
  readonly code: SyncRowIssueCode;
  /** 触发问题的列名（能定位到列时一定给出）。 */
  readonly field?: string;
  /** 人类可读原因（会进 skipped 明细与诊断接口，必须能直接读）。 */
  readonly message: string;
}

export type SyncRowValidation = { readonly ok: true } | ({ readonly ok: false } & SyncRowIssue);

/** 被行校验拒绝的一行（同步结果的**可观察性**载体）。 */
export interface SyncRowRejection extends SyncRowIssue {
  readonly entityType: SyncEntityType;
  readonly entityId: string;
  readonly transitionCode?: AttemptTransitionRejectionCode;
  readonly remoteState?: string;
  readonly remoteRevision?: number;
}

/* ==========================================================================
 * 规则描述（每条都带出处）
 * ========================================================================== */

/** 必填文本列。 */
interface RequiredTextRule {
  readonly column: string;
  /** 空串是否合法（用户正文类列合法，业务键/结构列不合法）。 */
  readonly nonEmpty: boolean;
  readonly note: string;
}

/** 枚举列：来源是 CHECK 约束，或 API 层已经强制的 z.enum / 常量数组。 */
interface EnumRule {
  readonly column: string;
  readonly values: readonly string[];
  /** 该列是否允许为 NULL（对应 DB 是否 NOT NULL）。 */
  readonly optional: boolean;
  readonly note: string;
}

/** 整数列。 */
interface IntegerRule {
  readonly column: string;
  /** 下界（含）；`null` 表示只要求是整数。 */
  readonly min: number | null;
  readonly optional: boolean;
  /** 版本列（revision / lock_version）→ 用 `sync_row_invalid_revision` 报错。 */
  readonly version?: boolean;
  readonly note: string;
}

/** 0/1 标志列（DB 侧 CHECK (x IN (0,1))）。 */
interface FlagRule {
  readonly column: string;
  readonly note: string;
}

/** 时间范围约束（开始/结束列同时存在时校验）。 */
interface TimeRangeRule {
  readonly start: string;
  readonly end: string;
  readonly note: string;
}

interface EntityRowRules {
  /** 主键列（同步实体的物理主键，experience_note 是 capture_id）。 */
  readonly pk: string;
  readonly requiredText: readonly RequiredTextRule[];
  readonly enums: readonly EnumRule[];
  readonly integers: readonly IntegerRule[];
  readonly flags: readonly FlagRule[];
  readonly timeRange?: TimeRangeRule;
}

/** attempts 结论集合：`src/server/app.ts:88`（同上）。 */
const ATTEMPT_OUTCOMES = ['success', 'failure', 'partial', 'undetermined'] as const;

/**
 * 8 个同步实体的行规则。
 *
 * 出处约定：`<迁移文件>:<行号>` 指该行落地到 SQLite 的约束（CHECK / NOT NULL）；
 * 代码层来源写成 `<文件>:<行号>`。
 */
const ROW_RULES: Readonly<Record<SyncEntityType, EntityRowRules>> = {
  capture: {
    pk: 'id',
    requiredText: [
      // 0000_fancy_captain_cross.sql:31 `raw_text` text NOT NULL。
      // 空串保持合法：app.ts:610 的 expectString 不拒绝空串（正文由用户随手写，不能替用户判死）。
      { column: 'raw_text', nonEmpty: false, note: '0000_fancy_captain_cross.sql:31 raw_text NOT NULL' },
    ],
    enums: [
      // 0011_experience_notes.sql:3 `ALTER TABLE captures ADD COLUMN kind TEXT NOT NULL DEFAULT 'thought'`
      // 无 CHECK；取值由业务层收敛为 thought / experience（topicTypes.ts:17、app.ts:594）。
      { column: 'kind', values: ['thought', 'experience'], optional: false, note: '0011_experience_notes.sql:3 + topicTypes.ts:17' },
    ],
    integers: [
      { column: 'revision', min: 1, optional: false, version: true, note: '0000_fancy_captain_cross.sql:32 revision NOT NULL DEFAULT 1' },
      { column: 'created_at', min: 0, optional: false, note: '0000_fancy_captain_cross.sql:33 created_at NOT NULL' },
      { column: 'updated_at', min: 0, optional: false, note: '0000_fancy_captain_cross.sql:34 updated_at NOT NULL' },
    ],
    flags: [],
  },

  topic: {
    pk: 'id',
    requiredText: [
      // 0012_topics.sql:5 `title TEXT NOT NULL`；topicService.ts:222 拒绝空标题。
      { column: 'title', nonEmpty: true, note: '0012_topics.sql:5 title NOT NULL + topicService.ts:222' },
    ],
    enums: [],
    integers: [
      { column: 'revision', min: 1, optional: false, version: true, note: '0012_topics.sql:10 revision NOT NULL DEFAULT 1' },
      { column: 'created_at', min: 0, optional: false, note: '0012_topics.sql:12 created_at NOT NULL' },
      { column: 'updated_at', min: 0, optional: false, note: '0012_topics.sql:13 updated_at NOT NULL' },
    ],
    flags: [],
  },

  topic_member: {
    pk: 'id',
    requiredText: [
      { column: 'topic_id', nonEmpty: true, note: '0012_topics.sql:22 topic_id TEXT NOT NULL' },
      { column: 'capture_id', nonEmpty: true, note: '0012_topics.sql:23 capture_id TEXT NOT NULL' },
    ],
    enums: [
      // 0012_topics.sql:24 member_kind 无 CHECK；业务层只有 thought / experience（topicTypes.ts:17）。
      { column: 'member_kind', values: ['thought', 'experience'], optional: false, note: '0012_topics.sql:24 + topicTypes.ts:17' },
    ],
    integers: [
      { column: 'created_at', min: 0, optional: false, note: '0012_topics.sql:25 created_at NOT NULL' },
    ],
    flags: [],
  },

  experience_note: {
    // 0011_experience_notes.sql:8 `capture_id TEXT PRIMARY KEY REFERENCES captures(id)`。
    pk: 'capture_id',
    requiredText: [
      { column: 'title', nonEmpty: true, note: '0011_experience_notes.sql:9 title TEXT NOT NULL' },
      /**
       * 0011_experience_notes.sql:10 `understanding_origin TEXT NOT NULL DEFAULT 'model_draft'`，**没有 CHECK**。
       *
       * 实测这是**开放集合**，绝不可写成封闭枚举：experienceService.ts:968 写 model_draft / user_edited，
       * 而 sampleSeedService.ts:292 直接写 `'manual'`（本仓库自己的写入路径！）。
       * 写死枚举会把这条合法数据判非法 —— 正是「规则提取错了」的典型。
       */
      { column: 'understanding_origin', nonEmpty: true, note: '0011_experience_notes.sql:10 NOT NULL，无 CHECK；实际值含 model_draft/user_edited/manual' },
    ],
    enums: [
      // 0011_experience_notes.sql:11 可空；取值见 experienceTypes.ts:10（与 experience_drafts:29 的 CHECK 一致）。
      { column: 'model_basis', values: ['observation', 'inference'], optional: true, note: '0011_experience_notes.sql:11 + experienceTypes.ts:10' },
      // 0011_experience_notes.sql:12 只有 DEFAULT 'manual'；取值见 experienceTypes.ts:9。
      { column: 'origin_kind', values: ['ask', 'attempt', 'manual'], optional: false, note: '0011_experience_notes.sql:12 + experienceTypes.ts:9' },
      // 0021_experience_drafts.sql:9 加列（仅 DEFAULT，无 CHECK）；三态语义见同文件 :3 注释与 :36-37 的取值集合。
      { column: 'verification_status', values: ['unverified', 'user_confirmed', 'disputed'], optional: false, note: '0021_experience_drafts.sql:9 列 + :3 语义 + :36-37 取值集合' },
    ],
    integers: [
      { column: 'created_at', min: 0, optional: false, note: '0011_experience_notes.sql:21 created_at NOT NULL' },
      { column: 'updated_at', min: 0, optional: false, note: '0011_experience_notes.sql:22 updated_at NOT NULL' },
    ],
    flags: [
      { column: 'needs_revision', note: '0011_experience_notes.sql:19 needs_revision INTEGER NOT NULL DEFAULT 0' },
    ],
  },

  attempt: {
    pk: 'id',
    requiredText: [
      // 0016_practice.sql:5 `step TEXT NOT NULL`；app.ts:806 拒绝空白 step。
      { column: 'step', nonEmpty: true, note: '0016_practice.sql:5 step NOT NULL + app.ts:806' },
      // 0016_practice.sql:14 origin NOT NULL，但取值是**开放集合**（真实库已有 research_experiment），
      // 所以只校验「非空文本」，绝不把它写成封闭枚举。
      { column: 'origin', nonEmpty: true, note: '0016_practice.sql:14 origin NOT NULL（开放集合，真实库含 research_experiment）' },
    ],
    enums: [
      { column: 'state', values: ATTEMPT_STATES, optional: false, note: 'app.ts:87 ATTEMPT_STATES（SQLite 无 CHECK）+ 0016_practice.sql:6 state NOT NULL' },
      { column: 'outcome', values: ATTEMPT_OUTCOMES, optional: true, note: 'app.ts:88 ATTEMPT_OUTCOMES（可空）' },
    ],
    integers: [
      { column: 'revision', min: 1, optional: false, version: true, note: '0016_practice.sql:11 revision NOT NULL DEFAULT 1' },
      { column: 'created_at', min: 0, optional: false, note: '0016_practice.sql:12 created_at NOT NULL' },
      { column: 'updated_at', min: 0, optional: false, note: '0016_practice.sql:13 updated_at NOT NULL' },
    ],
    flags: [],
  },

  schedule: {
    pk: 'id',
    requiredText: [
      { column: 'timezone', nonEmpty: true, note: '0020_schedule_general.sql:31 timezone TEXT NOT NULL' },
    ],
    enums: [
      { column: 'category', values: ['course', 'exam', 'meeting', 'personal', 'study', 'practice', 'rest', 'other'], optional: false, note: '0020_schedule_general.sql:15-16 CHECK(category IN ...)' },
      { column: 'source', values: ['manual', 'ai_proposal', 'import'], optional: false, note: '0020_schedule_general.sql:20 CHECK(source IN ...)' },
      { column: 'status', values: ['active', 'cancelled'], optional: false, note: '0020_schedule_general.sql:33 CHECK(status IN ...)' },
    ],
    integers: [
      { column: 'starts_at', min: null, optional: false, note: '0020_schedule_general.sql:29 starts_at INTEGER NOT NULL' },
      { column: 'ends_at', min: null, optional: false, note: '0020_schedule_general.sql:30 ends_at INTEGER NOT NULL' },
      { column: 'revision', min: 1, optional: false, version: true, note: '0020_schedule_general.sql:34 revision NOT NULL DEFAULT 1' },
      { column: 'created_at', min: 0, optional: false, note: '0020_schedule_general.sql:35 created_at NOT NULL' },
      { column: 'updated_at', min: 0, optional: false, note: '0020_schedule_general.sql:36 updated_at NOT NULL' },
    ],
    flags: [
      { column: 'all_day', note: '0020_schedule_general.sql:17 CHECK(all_day IN (0,1))' },
      { column: 'protected', note: '0020_schedule_general.sql:25 CHECK(protected IN (0,1))' },
    ],
    // 0020_schedule_general.sql 无范围 CHECK，但 scheduleService.ts:314 对 ends_at <= starts_at 直接 400。
    timeRange: { start: 'starts_at', end: 'ends_at', note: 'scheduleService.ts:314 结束时间必须晚于开始时间' },
  },

  diary: {
    pk: 'id',
    requiredText: [
      // 0028_growth_diaries.sql:11 period_key NOT NULL，是业务键（与 scope_type/topic_id 组成唯一键，:28-29）。
      { column: 'period_key', nonEmpty: true, note: '0028_growth_diaries.sql:11 period_key TEXT NOT NULL（业务键）' },
      { column: 'timezone', nonEmpty: true, note: '0028_growth_diaries.sql:12 timezone TEXT NOT NULL' },
      // 正文与手写反思 NOT NULL **但允许空串**（B2-05 远端就是推空串），绝不能用「非空」判死用户数据。
      { column: 'body_markdown', nonEmpty: false, note: '0028_growth_diaries.sql:16 body_markdown NOT NULL DEFAULT' },
      { column: 'user_reflection', nonEmpty: false, note: '0028_growth_diaries.sql:17 user_reflection NOT NULL DEFAULT' },
    ],
    enums: [
      { column: 'scope_type', values: ['daily', 'weekly', 'monthly', 'topic_milestone'], optional: false, note: '0028_growth_diaries.sql:10 CHECK(scope_type IN ...)' },
      { column: 'status', values: ['draft_generated', 'user_editing', 'user_confirmed', 'dismissed'], optional: false, note: '0028_growth_diaries.sql:14 CHECK(status IN ...)' },
      { column: 'origin', values: ['manual', 'ai_draft', 'ai_assisted_edited'], optional: false, note: '0028_growth_diaries.sql:15 CHECK(origin IN ...)' },
    ],
    // 注意：diary 的版本列是 lock_version（TABLE_SPECS.diary.revCol），revision 只是历史次数。
    integers: [
      { column: 'revision', min: 0, optional: false, version: true, note: '0028_growth_diaries.sql:21 CHECK(revision >= 0)' },
      { column: 'lock_version', min: 1, optional: false, version: true, note: '0028_growth_diaries.sql:22 CHECK(lock_version >= 1)' },
      { column: 'created_at', min: 0, optional: false, note: '0028_growth_diaries.sql:24 created_at NOT NULL' },
      { column: 'updated_at', min: 0, optional: false, note: '0028_growth_diaries.sql:25 updated_at NOT NULL' },
    ],
    flags: [
      { column: 'has_stale_sources', note: '0028_growth_diaries.sql:20 CHECK(has_stale_sources IN (0,1))' },
    ],
  },

  memory: {
    pk: 'id',
    requiredText: [
      // 0022_memory_model.sql:25 content NOT NULL；knowledgeService.ts:24 text() 要求 min(1)。
      { column: 'content', nonEmpty: true, note: '0022_memory_model.sql:25 content NOT NULL + knowledgeService.ts:24' },
      { column: 'source_ref', nonEmpty: true, note: '0022_memory_model.sql:39 source_ref TEXT NOT NULL' },
    ],
    enums: [
      {
        column: 'kind',
        values: ['preference', 'interest', 'goal', 'decision', 'progress', 'experience', 'conclusion', 'knowledge', 'contextual_fact'],
        optional: false,
        note: '0022_memory_model.sql:20-23 CHECK(kind IN ...)',
      },
      { column: 'status', values: ['candidate', 'active', 'superseded', 'disabled', 'expired'], optional: false, note: '0022_memory_model.sql:28-29 CHECK(status IN ...)' },
      { column: 'scope', values: ['global', 'topic'], optional: false, note: '0022_memory_model.sql:30 CHECK(scope IN ...)' },
      { column: 'verification_status', values: ['unverified', 'user_confirmed'], optional: false, note: '0022_memory_model.sql:33-34 CHECK(verification_status IN ...)' },
      { column: 'source_type', values: ['user', 'ai_extracted', 'business_record'], optional: false, note: '0022_memory_model.sql:36-37 CHECK(source_type IN ...)' },
    ],
    integers: [
      { column: 'revision', min: 1, optional: false, version: true, note: '0022_memory_model.sql:45 revision NOT NULL DEFAULT 1' },
      { column: 'created_at', min: 0, optional: false, note: '0022_memory_model.sql:46 created_at NOT NULL' },
      { column: 'updated_at', min: 0, optional: false, note: '0022_memory_model.sql:47 updated_at NOT NULL' },
    ],
    flags: [
      { column: 'enabled', note: '0022_memory_model.sql:44 CHECK(enabled IN (0,1))' },
    ],
  },
};

/* ==========================================================================
 * 校验实现
 * ========================================================================== */

function fail(code: SyncRowIssueCode, field: string | undefined, message: string): SyncRowValidation {
  return field === undefined ? { ok: false, code, message } : { ok: false, code, field, message };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isAbsent(value: unknown): boolean {
  return value === undefined || value === null;
}

/**
 * 校验一行同步数据是否满足该实体的**数据库级 + 领域级**不变量。
 *
 * 返回值是判别式结果，**永不抛异常**：同步的既有语义是「逐行容错」，
 * 一行非法不得中断整批（更不能让事务回滚把别的合法行一起丢掉）。
 *
 * 判定顺序是确定性的（主键 → 必填文本 → 枚举 → 整数 → 0/1 标志 → 时间范围），
 * 因此同一个坏行永远报同一个错误码，便于测试与诊断断言。
 */
export function assertSyncRow(entityType: SyncEntityType, data: unknown): SyncRowValidation {
  const rules = (ROW_RULES as Readonly<Record<string, EntityRowRules | undefined>>)[String(entityType)];
  if (!rules) {
    return fail('sync_row_invalid_entity', undefined, `实体类型 ${String(entityType)} 不在同步白名单内。`);
  }
  if (!isPlainObject(data)) {
    return fail('sync_row_not_object', undefined, `实体 ${entityType} 的 data 必须是对象。`);
  }

  // 1) 主键：SQLite 的 TEXT PRIMARY KEY 允许 NULL，所以必须显式校验。
  const pk = data[rules.pk];
  if (isAbsent(pk) || (typeof pk === 'string' && pk.trim() === '')) {
    return fail(
      'sync_row_missing_primary_key',
      rules.pk,
      `实体 ${entityType} 缺少非空主键 ${rules.pk}。`,
    );
  }
  if (typeof pk !== 'string') {
    return fail('sync_row_invalid_primary_key', rules.pk, `实体 ${entityType} 的主键 ${rules.pk} 必须是文本。`);
  }

  // 2) 必填文本列
  for (const rule of rules.requiredText) {
    const value = data[rule.column];
    if (isAbsent(value)) {
      return fail('sync_row_missing_field', rule.column, `实体 ${entityType} 缺少必填列 ${rule.column}（${rule.note}）。`);
    }
    if (typeof value !== 'string') {
      return fail('sync_row_invalid_type', rule.column, `实体 ${entityType} 的 ${rule.column} 必须是文本。`);
    }
    if (rule.nonEmpty && value.trim() === '') {
      return fail('sync_row_empty_field', rule.column, `实体 ${entityType} 的必填列 ${rule.column} 不能为空。`);
    }
  }

  // 3) 枚举列
  for (const rule of rules.enums) {
    const value = data[rule.column];
    if (isAbsent(value)) {
      if (rule.optional) continue;
      return fail('sync_row_missing_field', rule.column, `实体 ${entityType} 缺少必填列 ${rule.column}（${rule.note}）。`);
    }
    if (typeof value !== 'string') {
      return fail('sync_row_invalid_type', rule.column, `实体 ${entityType} 的 ${rule.column} 必须是文本。`);
    }
    if (!rule.values.includes(value)) {
      return fail(
        'sync_row_invalid_enum',
        rule.column,
        `实体 ${entityType} 的 ${rule.column} 取值 ${JSON.stringify(value)} 非法，只能是 ${rule.values.join(' / ')}（${rule.note}）。`,
      );
    }
  }

  // 4) 整数列（含版本列）
  for (const rule of rules.integers) {
    const value = data[rule.column];
    if (isAbsent(value)) {
      if (rule.optional) continue;
      return fail('sync_row_missing_field', rule.column, `实体 ${entityType} 缺少必填列 ${rule.column}（${rule.note}）。`);
    }
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      const code: SyncRowIssueCode = rule.version ? 'sync_row_invalid_revision' : 'sync_row_invalid_number';
      return fail(code, rule.column, `实体 ${entityType} 的 ${rule.column} 必须是整数。`);
    }
    if (rule.min !== null && value < rule.min) {
      const code: SyncRowIssueCode = rule.version ? 'sync_row_invalid_revision' : 'sync_row_invalid_number';
      return fail(
        code,
        rule.column,
        `实体 ${entityType} 的 ${rule.column} 必须 ≥ ${rule.min}，收到 ${value}（${rule.note}）。`,
      );
    }
  }

  // 5) 0/1 标志列（DB 侧 CHECK (x IN (0,1))；允许布尔字面量，SQLite 会存成 1/0）
  for (const rule of rules.flags) {
    const value = data[rule.column];
    if (isAbsent(value)) {
      return fail('sync_row_missing_field', rule.column, `实体 ${entityType} 缺少必填列 ${rule.column}（${rule.note}）。`);
    }
    const acceptable = value === 0 || value === 1 || value === true || value === false;
    if (!acceptable) {
      return fail('sync_row_invalid_boolean', rule.column, `实体 ${entityType} 的 ${rule.column} 只能是 0 或 1（${rule.note}）。`);
    }
  }

  // 6) 时间范围
  const range = rules.timeRange;
  if (range) {
    const start = data[range.start];
    const end = data[range.end];
    if (typeof start === 'number' && typeof end === 'number' && Number.isInteger(start) && Number.isInteger(end) && end <= start) {
      return fail(
        'sync_row_invalid_time_range',
        range.end,
        `实体 ${entityType} 的 ${range.end} 必须晚于 ${range.start}（${range.note}）。`,
      );
    }
  }

  return { ok: true };
}

/** 把校验失败折叠成「被拒行」记录（同步结果用）。 */
export function toSyncRowRejection(
  entityType: SyncEntityType,
  entityId: string,
  issue: SyncRowIssue,
  extra?: Pick<SyncRowRejection, 'transitionCode' | 'remoteState' | 'remoteRevision'>,
): SyncRowRejection {
  return {
    entityType,
    entityId,
    code: issue.code,
    field: issue.field,
    message: issue.message,
    ...(extra?.transitionCode !== undefined ? { transitionCode: extra.transitionCode } : {}),
    ...(extra?.remoteState !== undefined ? { remoteState: extra.remoteState } : {}),
    ...(extra?.remoteRevision !== undefined ? { remoteRevision: extra.remoteRevision } : {}),
  };
}

/** 诊断 / 文档 / 测试用：取出某实体的行规则（只读）。 */
export function syncRowRulesOf(entityType: SyncEntityType): EntityRowRules | null {
  return (ROW_RULES as Readonly<Record<string, EntityRowRules | undefined>>)[String(entityType)] ?? null;
}
