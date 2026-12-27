/**
 * src/client/v2/diary/reflectionMemorySources.ts
 * 成长日记「个人反思 → 个人记忆」真实来源构造、校验、优先级排序与载荷映射纯函数。
 *
 * 依赖边界：零 React、零 CSS、零网络、零数据库，可直接被 Node 单元测试加载。
 * 约束：
 *  - 仅接受后端 `POST /api/memories`（knowledgeService.ts）与 `memory_sources` CHECK（memoryLifecycle.ts）
 *    共同支持的 6 类真实来源：capture / experience / attempt / topic / plan / conversation；
 *  - 绝不将日记 ID 或日期伪造为 `attempt:<diaryId>` / `capture:<dateKey>` / `diary:<id>`；
 *  - 已删除来源（`sourceStatus === 'deleted'`）与不支持来源均不进入可用选项或默认项，
 *    且已删除来源的摘要一律置空。
 */
import type { CreateMemoryInput, MemoryKind, MemoryScope } from '../../types';
import type {
  GrowthDiarySourceRef,
  GrowthTimelineEvent,
  LiveSourceIndexEntry,
} from './contracts';

const OUTCOME_LABEL: Record<string, string> = {
  success: '验证有效',
  failure: '未达预期',
  partial: '部分有效',
  undetermined: '尚待观察',
};

function formatTimeInTimezone(ms: number, timezone: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

export const SUPPORTED_DIARY_MEMORY_SOURCE_TYPES = Object.freeze([
  'capture',
  'experience',
  'attempt',
  'topic',
  'plan',
  'conversation',
] as const);

export type DiaryMemorySourceType = (typeof SUPPORTED_DIARY_MEMORY_SOURCE_TYPES)[number];

export type DiaryMemorySourceStatus = 'active' | 'updated' | 'deleted';

export type DiaryMemorySourceOption = {
  /** 真实后端引用，形如 `capture:<id>`、`attempt:<id>`；绝不可使用日记 ID 冒充行动 ID */
  readonly sourceRef: string;
  /** 面向用户的展示标题 */
  readonly label: string;
  /** 可选：来源摘要预览（仅对未删除来源展示） */
  readonly excerpt?: string | null;
  /** 可选：来源修订版本号 */
  readonly revision?: number | null;
  /** 可选：来源状态；`deleted` 不可选且不展示摘要 */
  readonly status?: DiaryMemorySourceStatus;
  /** 可选：辅助元信息（如行动状态、观察判定、发生时间） */
  readonly meta?: string | null;
};

export type ExcludedDiaryMemorySource = {
  readonly option: DiaryMemorySourceOption;
  readonly reason: string;
};

export type UsableDiaryMemorySource = DiaryMemorySourceOption & {
  readonly sourceType: DiaryMemorySourceType;
  readonly typeLabel: string;
};

export type SaveReflectionMemoryPayload = {
  readonly title?: string;
  readonly content: string;
  readonly kind: MemoryKind;
  readonly sourceRef: string;
  readonly scope: MemoryScope;
  readonly topicId?: string;
  readonly validUntil?: number;
  readonly originDateKey?: string;
  readonly originDiaryRevision?: number | null;
};

const SUPPORTED_SOURCE_REF_RE =
  /^(capture|experience|attempt|topic|plan|conversation):[a-zA-Z0-9_-]{1,200}$/;

const VALID_ENTITY_ID_RE = /^[a-zA-Z0-9_-]{1,200}$/;

const SOURCE_TYPE_LABEL: Record<string, string> = {
  capture: '念头',
  experience: '经验',
  attempt: '实践行动',
  topic: '主题',
  plan: '计划',
  conversation: '对话',
  resource: '外部资料',
  diary: '成长日记',
  diary_reflection: '日记反思',
  review: '阶段回顾',
  schedule: '日程安排',
  memory: '个人记忆',
};

const ATTEMPT_STATE_LABEL: Record<string, string> = {
  done: '已完成',
  in_progress: '进行中',
  todo: '待办',
  interrupted: '已中断',
  cancelled: '已取消',
};

function rawSourceTypeOf(ref: string): string {
  const idx = ref.indexOf(':');
  return idx > 0 ? ref.slice(0, idx) : '';
}

export function diaryMemorySourceTypeOf(ref: string): DiaryMemorySourceType | null {
  const trimmed = ref.trim();
  if (!SUPPORTED_SOURCE_REF_RE.test(trimmed)) return null;
  return rawSourceTypeOf(trimmed) as DiaryMemorySourceType;
}

export function isSupportedDiaryMemorySourceRef(ref: string): boolean {
  return diaryMemorySourceTypeOf(ref) !== null;
}

export function diaryMemorySourceTypeLabel(type: string): string {
  return SOURCE_TYPE_LABEL[type] ?? (type || '未知来源');
}

function explainExcludedSource(option: DiaryMemorySourceOption): string {
  const trimmed = option.sourceRef.trim();
  const type = rawSourceTypeOf(trimmed);

  if (option.status === 'deleted') {
    return '原始记录已删除，不能再作为个人记忆来源。';
  }
  if (!trimmed) {
    return '缺少有效的来源引用标识。';
  }
  if (type === 'resource') {
    return '暂时不能把外部资料片段用作记忆来源。';
  }
  if (type === 'diary' || type === 'diary_reflection') {
    return '日记本身暂时不能作为来源。可以选择与它相关的念头、行动或经验。';
  }
  if (type === 'review' || type === 'schedule' || type === 'memory') {
    return `「${diaryMemorySourceTypeLabel(type)}」暂时不能作为记忆来源。`;
  }
  if (!type) {
    return '无法识别这条记录，请选择其他来源。';
  }
  if (!(SUPPORTED_DIARY_MEMORY_SOURCE_TYPES as readonly string[]).includes(type)) {
    return `这类记录暂时不能作为记忆来源。`;
  }
  return '无法识别这条记录，请选择其他来源。';
}

/**
 * 将父组件传入的来源候选划分为「可绑定」与「已排除（附原因）」。
 * 同一 `sourceRef` 若存在任一条 `deleted` 记录，则按失效原则整体排除。
 */
export function partitionDiaryMemorySourceOptions(
  options: readonly DiaryMemorySourceOption[] = []
): {
  usable: UsableDiaryMemorySource[];
  excluded: ExcludedDiaryMemorySource[];
} {
  const deletedRefs = new Set<string>();
  for (const option of options) {
    const ref = option.sourceRef.trim();
    if (ref && option.status === 'deleted') deletedRefs.add(ref);
  }

  const seenUsable = new Set<string>();
  const seenExcluded = new Set<string>();
  const usable: UsableDiaryMemorySource[] = [];
  const excluded: ExcludedDiaryMemorySource[] = [];

  for (const option of options) {
    const ref = option.sourceRef.trim();
    const sourceType = diaryMemorySourceTypeOf(ref);
    if (deletedRefs.has(ref) || option.status === 'deleted') {
      const dedupeKey = `deleted:${ref || option.label}`;
      if (seenExcluded.has(dedupeKey)) continue;
      seenExcluded.add(dedupeKey);
      excluded.push({
        // 即使先收到的是旧的活跃副本，也不把其中的标题或元信息送入界面。
        option: { sourceRef: ref, label: '原始来源已删除', status: 'deleted', excerpt: null, revision: null, meta: null },
        reason: '原始记录已删除，不能再作为个人记忆来源。',
      });
      continue;
    }
    if (!sourceType) {
      const dedupeKey = `invalid:${ref}:${option.label}`;
      if (seenExcluded.has(dedupeKey)) continue;
      seenExcluded.add(dedupeKey);
      excluded.push({
        option: { ...option, sourceRef: ref },
        reason: explainExcludedSource(option),
      });
      continue;
    }
    if (seenUsable.has(ref)) continue;
    seenUsable.add(ref);
    usable.push({
      ...option,
      sourceRef: ref,
      sourceType,
      typeLabel: diaryMemorySourceTypeLabel(sourceType),
    });
  }

  return { usable, excluded };
}

type CandidateBuildEntry = {
  option: DiaryMemorySourceOption;
  priority: number;
  occurredAt: number;
  order: number;
};

function priorityForSource(
  sourceType: DiaryMemorySourceType | null,
  attemptState: string | null | undefined,
  isSyncedCapture: boolean
): number {
  if (sourceType === 'attempt') {
    return attemptState === 'done' ? 0 : 1;
  }
  if (sourceType === 'experience') return 2;
  if (sourceType === 'capture') return isSyncedCapture ? 4 : 3;
  if (sourceType === 'plan') return 5;
  if (sourceType === 'topic') return 6;
  if (sourceType === 'conversation') return 7;
  return 99;
}

function buildEventMeta(evt: GrowthTimelineEvent, timezone: string): string | null {
  const parts: string[] = [];
  if (evt.entityKind === 'attempt' && evt.state && ATTEMPT_STATE_LABEL[evt.state]) {
    parts.push(ATTEMPT_STATE_LABEL[evt.state]);
  }
  if (evt.outcome && OUTCOME_LABEL[evt.outcome]) {
    parts.push(OUTCOME_LABEL[evt.outcome]);
  }
  if (Number.isFinite(evt.occurredAt) && evt.occurredAt > 0) {
    try {
      parts.push(formatTimeInTimezone(evt.occurredAt, timezone));
    } catch {
      /* 忽略无效时区导致的格式化失败 */
    }
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

/**
 * 从当日真实事件、已确认日记关联来源与 `syncedCaptureId` 构造「保存为个人记忆」候选列表。
 *
 * 规则：
 *  - 优先排序：已完成行动 > 其他行动 > 经验 > 当日念头 > 日记已另存念头 > 计划 / 主题 / 对话；
 *  - 若 `diarySources` 将某 `sourceRef` 标为 `deleted`，视为已删除权威信号并清空摘要；
 *  - 不支持类型（如 `resource`、`diary`、`review`、`schedule`、`memory`）原样保留进 `options`
 *    供弹窗展示排除原因，绝不进入 `defaultSourceRef` 或可选下拉列表；
 *  - 绝不伪造任何不存在的 `sourceRef`。
 */
export function buildDiaryMemorySourceCandidates(input: {
  readonly factEvents: readonly GrowthTimelineEvent[];
  readonly diarySources: readonly GrowthDiarySourceRef[];
  readonly syncedCaptureId?: string | null;
  readonly liveIndex?: ReadonlyMap<string, LiveSourceIndexEntry>;
  readonly dateKey?: string;
  readonly timezone: string;
}): {
  options: DiaryMemorySourceOption[];
  defaultSourceRef: string | null;
} {
  const {
    factEvents,
    diarySources,
    syncedCaptureId = null,
    liveIndex,
    dateKey,
    timezone,
  } = input;

  const syncedCaptureRef =
    syncedCaptureId && VALID_ENTITY_ID_RE.test(syncedCaptureId.trim())
      ? `capture:${syncedCaptureId.trim()}`
      : null;

  const deletedRefs = new Set<string>();
  const sourceStatusByRef = new Map<string, DiaryMemorySourceStatus>();
  const recordedRevisionByRef = new Map<string, number>();
  const currentRevisionByRef = new Map<string, number>();
  for (const s of diarySources) {
    const ref = s.sourceRef.trim();
    if (!ref) continue;
    if (s.currentRevision != null) {
      currentRevisionByRef.set(ref, Math.max(currentRevisionByRef.get(ref) ?? 0, s.currentRevision));
    }
    if (s.sourceRevision !== null && s.sourceRevision !== undefined) {
      recordedRevisionByRef.set(ref, s.sourceRevision);
    }
    if (s.sourceStatus === 'deleted') {
      deletedRefs.add(ref);
      sourceStatusByRef.set(ref, 'deleted');
    } else if (s.sourceStatus === 'updated') {
      if (!deletedRefs.has(ref)) sourceStatusByRef.set(ref, 'updated');
    } else if (!sourceStatusByRef.has(ref)) {
      sourceStatusByRef.set(ref, 'active');
    }
  }

  const byRef = new Map<string, CandidateBuildEntry>();
  let orderSeq = 0;

  // 工作空间索引和当日日记可能来自两次请求，旧索引不能带回已经清空的标题、摘录或状态。
  function latestIndex(ref: string, minRevision = 0) {
    const live = liveIndex?.get(ref);
    const known = Math.max(currentRevisionByRef.get(ref) ?? 0, minRevision);
    return live && (live.revision ?? 0) >= known ? live : undefined;
  }

  // 时间线可能按倒序返回。同一引用只采用最新版本，避免旧事件覆盖已完成的行动。
  const currentEvents = new Map<string, GrowthTimelineEvent>();
  for (const evt of factEvents) {
    if (evt.entityKind === 'diary_reflection') continue;
    const ref = evt.sourceRef.trim();
    if (!ref) continue;
    const previous = currentEvents.get(ref);
    if (previous) {
      const currentRev = evt.sourceRevision ?? evt.revision ?? 0;
      const previousRev = previous.sourceRevision ?? previous.revision ?? 0;
      if (currentRev < previousRev || (currentRev === previousRev && evt.occurredAt <= previous.occurredAt)) continue;
    }
    currentEvents.set(ref, evt);
  }

  // 1. 当日真实投影事件（含状态、观察结果与发生时间）
  for (const [ref, evt] of currentEvents) {
    const isDeleted = deletedRefs.has(ref);
    const eventRevision = evt.sourceRevision ?? evt.revision ?? 0;
    // 日记服务已返回更新版本。由下方的日记来源分支展示最新可用标题和摘要。
    if (eventRevision < (currentRevisionByRef.get(ref) ?? 0)) continue;
    const live = latestIndex(ref, eventRevision);
    const staleEvent = (live?.revision ?? 0) > eventRevision;
    const sourceType = diaryMemorySourceTypeOf(ref);
    const rawStatus = sourceStatusByRef.get(ref) ?? 'active';
    const baseRevision = recordedRevisionByRef.get(ref) ?? evt.sourceRevision;
    const updatedFromLive =
      !isDeleted &&
      baseRevision !== null &&
      baseRevision !== undefined &&
      live?.revision !== undefined &&
      live.revision !== null &&
      live.revision > baseRevision;
    const option: DiaryMemorySourceOption = {
      sourceRef: ref,
      label: isDeleted ? '原始来源已删除' : ((live ? live.title : evt.title) || '未命名记录'),
      excerpt: isDeleted ? null : ((live ? live.excerpt : evt.factContent.slice(0, 160)) || null),
      revision: isDeleted ? null : (live?.revision ?? evt.sourceRevision ?? evt.revision ?? null),
      status: isDeleted ? 'deleted' : (updatedFromLive ? 'updated' : rawStatus),
      meta: isDeleted || staleEvent ? null : buildEventMeta(evt, timezone),
    };
    byRef.set(ref, {
      option,
      priority: priorityForSource(sourceType, staleEvent ? null : evt.state, ref === syncedCaptureRef),
      occurredAt: Number.isFinite(evt.occurredAt) ? evt.occurredAt : 0,
      order: orderSeq++,
    });
  }

  // 2. 日记记录自身关联的来源（补齐跨日记录、已更新/已删除来源、不支持类型来源以如实排除）
  for (const s of diarySources) {
    const ref = s.sourceRef.trim();
    if (!ref || byRef.has(ref)) continue;
    if ((s.currentRevision ?? 0) < (currentRevisionByRef.get(ref) ?? 0)) continue;
    const isDeleted = deletedRefs.has(ref);
    const live = latestIndex(ref);
    const sourceType = diaryMemorySourceTypeOf(ref);
    const updatedFromLive =
      !isDeleted &&
      s.sourceRevision !== null &&
      live?.revision !== undefined &&
      live.revision !== null &&
      live.revision > s.sourceRevision;
    const status: DiaryMemorySourceStatus = isDeleted
      ? 'deleted'
      : updatedFromLive || sourceStatusByRef.get(ref) === 'updated'
        ? 'updated'
        : 'active';
    byRef.set(ref, {
      option: {
        sourceRef: ref,
        label: isDeleted ? '原始来源已删除' : ((live ? live.title : s.title) || '未命名记录'),
        excerpt: isDeleted ? null : ((live ? live.excerpt : status === 'updated' ? null : s.excerptSnapshot) || null),
        revision: isDeleted ? null : (live?.revision ?? s.currentRevision ?? s.sourceRevision ?? null),
        status,
        meta: isDeleted ? null : '日记已关联来源',
      },
      priority: priorityForSource(sourceType, null, ref === syncedCaptureRef),
      occurredAt: 0,
      order: orderSeq++,
    });
  }

  // 3. 若用户曾手动将本篇日记另存为真实念头，补充该真实 capture 引用（未被删除时可用）
  if (syncedCaptureRef && !byRef.has(syncedCaptureRef)) {
    const isDeleted = deletedRefs.has(syncedCaptureRef);
    const live = liveIndex?.get(syncedCaptureRef);
    byRef.set(syncedCaptureRef, {
      option: {
        sourceRef: syncedCaptureRef,
        label: isDeleted
          ? '已关联念头已删除'
          : (live?.title || (dateKey ? `日记另存的念头（${dateKey}）` : '日记另存的念头')),
        excerpt: isDeleted ? null : (live?.excerpt || null),
        revision: isDeleted ? null : (live?.revision ?? null),
        status: isDeleted ? 'deleted' : 'active',
        meta: isDeleted ? null : '由本篇日记手动另存',
      },
      priority: priorityForSource('capture', null, true),
      occurredAt: 0,
      order: orderSeq++,
    });
  }

  const sorted = [...byRef.values()].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.occurredAt !== b.occurredAt) return b.occurredAt - a.occurredAt;
    return a.order - b.order;
  });

  const options = sorted.map((entry) => entry.option);
  const { usable } = partitionDiaryMemorySourceOptions(options);
  return {
    options,
    defaultSourceRef: usable[0]?.sourceRef ?? null,
  };
}

/**
 * 将弹窗提交载荷严格映射为后端 `POST /api/memories`（`z.strictObject`）接受的请求体，
 * 避免透传 `originDateKey` / `originDiaryRevision` 等前端审计字段导致 400 校验错误。
 */
export function toCreateMemoryInput(payload: SaveReflectionMemoryPayload): CreateMemoryInput {
  return {
    kind: payload.kind,
    content: payload.content,
    sourceRef: payload.sourceRef,
    ...(payload.title ? { title: payload.title } : {}),
    scope: payload.scope,
    ...(payload.scope === 'topic' && payload.topicId ? { topicId: payload.topicId } : {}),
    ...(payload.validUntil !== undefined ? { validUntil: payload.validUntil } : {}),
  };
}

/** 将 `<input type="date">` 日期串解析为当天 23:59:59 本地时间戳；空串或非法值返回 null。 */
export function parseMemoryValidUntilInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return null;
  const [year, month, day] = trimmed.split('-').map(Number);
  const date = new Date(year, month - 1, day, 23, 59, 59);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  return date.getTime() > 0 ? date.getTime() : null;
}

/** 将保存个人记忆时的异常格式化为可读提示（通过注入 errorText 解析错误码，保持零跨业务域依赖）。 */
export function formatReflectionMemorySaveError(
  err: unknown,
  errorText: (code: string, fallback?: string) => string
): string {
  const fallback = '保存个人记忆失败，你的输入已保留，请检查后重试。';
  if (typeof err === 'string' && err.trim()) return err.trim();
  if (err && typeof err === 'object') {
    const maybeApi = err as { status?: unknown; body?: { error?: unknown; message?: unknown }; message?: unknown };
    if (typeof maybeApi.status === 'number' || maybeApi.body) {
      const status = typeof maybeApi.status === 'number' ? maybeApi.status : 0;
      const code = typeof maybeApi.body?.error === 'string' ? maybeApi.body.error : '';
      const message =
        typeof maybeApi.body?.message === 'string' && maybeApi.body.message.trim()
          ? maybeApi.body.message.trim()
          : undefined;
      if (status === 401) return errorText('unauthenticated', fallback);
      if (status === 403) return errorText('forbidden', fallback);
      if (status === 0 || status === 502 || status === 503 || status === 504) {
        return message || errorText('service_unavailable', fallback);
      }
      return message || errorText(code, fallback);
    }
    if (err instanceof TypeError) {
      return '无法连接本地后端服务，请确认服务正在运行后重试。';
    }
    if (typeof maybeApi.message === 'string' && maybeApi.message.trim()) {
      return maybeApi.message.trim();
    }
  }
  return fallback;
}
