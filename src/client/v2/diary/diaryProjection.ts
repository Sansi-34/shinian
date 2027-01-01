/**
 * src/client/v2/diary/diaryProjection.ts
 * 拾念 · 成长时间线、日期归集与认知演变的真实数据投影纯函数引擎。
 *
 * 严格约束：
 *  - 100% 源自后端真实记录（captures / attempts / experiences / resources / memories / plans / schedules / reviews / relations）；
 *  - 绝不生成随机数、绝不虚构经历、绝不计算成长打分或连续打卡天数；
 *  - 严格按用户显示时区（IANA timezone）基于真实发生时间（occurredAt）归日。
 */
import { dateKeyInTimezone } from '../../scheduleTime';
import type {
  Capture,
  ExperienceListItem,
  ExperiencePublic,
  ExternalResource,
  GrowthDiarySourceInput,
  KnowledgeRelation,
  PersonalMemory,
  PracticeAttempt,
  ReviewListItem,
  ScheduleBlock,
  Topic,
  WorkspaceAiReference,
  WorkspacePlan,
} from '../../types';
import type {
  CognitiveEvolutionItem,
  DailyDiaryRecord,
  GrowthDiarySourceRef,
  GrowthDimension,
  GrowthEntityKind,
  GrowthSourceStatus,
  GrowthTimelineEvent,
  LiveSourceIndexEntry,
} from './contracts';

export const DIMENSION_LABEL: Record<GrowthDimension, string> = {
  learning: '学习',
  practice: '实践',
  life: '生活',
  interest: '兴趣',
  thinking: '自由思考',
};

export const ENTITY_KIND_LABEL: Record<GrowthEntityKind, string> = {
  capture: '念头',
  attempt: '行动与结果',
  experience: '经验',
  resource: '学习资料',
  memory: '个人记忆',
  plan: '规划决策',
  schedule: '时间安排',
  review: '阶段回顾',
  diary_reflection: '日记反思',
};

export const MEMORY_KIND_LABEL: Record<string, string> = {
  preference: '偏好',
  interest: '兴趣',
  goal: '目标',
  decision: '决策',
  progress: '进展',
  experience: '经验偏好',
  conclusion: '结论',
  knowledge: '知识理解',
  contextual_fact: '阶段事实',
};

export const OUTCOME_TEXT: Record<string, string> = {
  success: '验证有效',
  failure: '未达预期',
  partial: '部分有效',
  undetermined: '尚待观察',
};

export interface RealWorkspaceSnapshot {
  captures: Capture[];
  practices: PracticeAttempt[];
  experiences: ExperienceListItem[];
  experienceDetails: Map<string, ExperiencePublic>;
  resources: ExternalResource[];
  memories: PersonalMemory[];
  plans: WorkspacePlan[];
  schedules: ScheduleBlock[];
  topics: Topic[];
  savedReviews: ReviewListItem[];
  contradictions: KnowledgeRelation[];
  contradictionNodes: Map<string, WorkspaceAiReference>;
  topicCaptureIndex: Map<string, string[]>;
  diaries: Record<string, DailyDiaryRecord>;
}

function shortText(text: string, max = 96): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function firstLineTitle(text: string, max = 42): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  const first = clean.split(/[。\n！？!?]/)[0]?.trim() || clean;
  return shortText(first, max);
}

/** 根据后端真实记录的实体属性与语义自然归入五大维度（无主观评判） */
function classifyMemoryDimension(kind: PersonalMemory['kind']): GrowthDimension {
  if (kind === 'interest') return 'interest';
  if (kind === 'preference' || kind === 'contextual_fact' || kind === 'goal') return 'life';
  if (kind === 'knowledge' || kind === 'conclusion') return 'learning';
  if (kind === 'progress' || kind === 'experience') return 'practice';
  return 'thinking';
}

function classifyCaptureDimension(rawText: string, hasTopic: boolean): GrowthDimension {
  const t = rawText.toLowerCase();
  if (/(读了|看完|论文|笔记|课程|学习|资料|书摘|原理)/.test(t)) return 'learning';
  if (/(喜欢|兴趣|好奇|想研究|探索|收藏|灵感)/.test(t)) return 'interest';
  if (/(散步|睡眠|作息|天气|朋友|家人|运动|吃饭|心情|疲惫|平静|生活|今天很)/.test(t)) {
    return 'life';
  }
  if (/(实验|测试|验证|试了|复盘|排查|上线|实现)/.test(t)) return 'practice';
  return hasTopic ? 'thinking' : 'thinking';
}

/**
 * 构建当前真实后端实体的权威索引（ref -> title / revision / href / excerpt）
 * 专门用于实时核对日记、阶段回顾与认知演变中的来源是否被修订或删除。
 */
export function buildLiveSourceIndex(
  snapshot: RealWorkspaceSnapshot
): Map<string, LiveSourceIndexEntry> {
  const map = new Map<string, LiveSourceIndexEntry>();

  for (const c of snapshot.captures) {
    const isExp = c.kind === 'experience';
    const ref = `${isExp ? 'experience' : 'capture'}:${c.id}`;
    map.set(ref, {
      ref,
      title: firstLineTitle(c.rawText, 48),
      revision: c.revision,
      href: isExp ? `/experience/${c.id}` : `/capture/${c.id}`,
      excerpt: shortText(c.rawText, 160),
    });
  }

  for (const exp of snapshot.experiences) {
    const ref = `experience:${exp.id}`;
    map.set(ref, {
      ref,
      title: exp.title,
      revision: exp.revision,
      href: `/experience/${exp.id}`,
      excerpt: shortText(exp.summary, 160),
    });
  }

  for (const p of snapshot.practices) {
    const ref = `attempt:${p.id}`;
    map.set(ref, {
      ref,
      title: p.step,
      revision: p.revision,
      href: `/attempt/${p.id}`,
      excerpt: shortText(p.resultText || p.actionDescription || p.step, 160),
    });
  }

  for (const r of snapshot.resources) {
    const ref = `resource:${r.id}`;
    map.set(ref, {
      ref,
      title: r.title,
      revision: r.revision,
      href: `/resource/${r.id}`,
      excerpt: shortText(r.description || r.title, 160),
    });
  }

  for (const m of snapshot.memories) {
    const ref = `memory:${m.id}`;
    map.set(ref, {
      ref,
      title: m.title || firstLineTitle(m.content, 40),
      revision: m.revision,
      href: '/memories',
      excerpt: shortText(m.content, 160),
    });
  }

  for (const pl of snapshot.plans) {
    const ref = `plan:${pl.id}`;
    map.set(ref, {
      ref,
      title: pl.content.title,
      revision: pl.revision,
      href: `/plans/${pl.id}`,
      excerpt: shortText(pl.content.goal || pl.content.title, 160),
    });
  }

  for (const t of snapshot.topics) {
    const ref = `topic:${t.id}`;
    map.set(ref, {
      ref,
      title: t.name,
      revision: t.revision ?? 1,
      href: `/topics/${t.id}`,
      excerpt: shortText(t.exploringQuestion || t.description || t.name, 160),
    });
  }

  for (const rv of snapshot.savedReviews) {
    const ref = `review:${rv.id}`;
    map.set(ref, {
      ref,
      title: rv.contentInvalidated ? '已撤下正文的阶段回顾' : firstLineTitle(rv.overview || '阶段回顾', 44),
      revision: 1,
      href: `/review/${rv.id}`,
      excerpt: rv.contentInvalidated ? '' : shortText(rv.overview || '', 160),
    });
  }

  return map;
}

/**
 * 将全工作区真实记录投影为按用户时区归日的统一成长时间线事件流。
 * 不复制正文入新表，源记录一旦删除则事件自动消失。
 */
export function buildGrowthTimelineEvents(
  snapshot: RealWorkspaceSnapshot,
  timezone: string
): GrowthTimelineEvent[] {
  const events: GrowthTimelineEvent[] = [];

  // 1. 念头记录（排除 kind='experience' 避免与经验重复）
  for (const c of snapshot.captures) {
    if (c.kind === 'experience') continue;
    const topicIds = snapshot.topicCaptureIndex.get(c.id) ?? [];
    const occurredAt = c.createdAt;
    events.push({
      eventId: `evt:capture:${c.id}`,
      eventType: 'thought_captured',
      entityKind: 'capture',
      dimension: classifyCaptureDimension(c.rawText, topicIds.length > 0),
      occurredAt,
      recordedAt: c.createdAt,
      timezone,
      dateKey: dateKeyInTimezone(occurredAt, timezone),
      sourceType: 'business_record',
      sourceRef: `capture:${c.id}`,
      sourceRevision: c.revision,
      topicRefs: topicIds.map((id) => `topic:${id}`),
      topicIds,
      epistemicKind: 'fact',
      title: firstLineTitle(c.rawText, 48),
      factContent: c.rawText,
      detail: c.updatedAt > c.createdAt + 60_000 ? '记录后曾有修订' : null,
      userReflection: null,
      verificationStatus: 'user_confirmed',
      revision: c.revision,
      href: `/capture/${c.id}`,
    });
  }

  // 2. 实践与观察结果（优先使用真实发生时间 observedAt）
  for (const p of snapshot.practices) {
    const topicIds = p.topicId
      ? [p.topicId]
      : p.captureId
        ? snapshot.topicCaptureIndex.get(p.captureId) ?? []
        : [];
    const hasResult = Boolean(p.resultText?.trim() || p.outcome);
    const occurredAt = p.observedAt ?? p.createdAt;
    const detailParts: string[] = [];
    if (p.outcome && OUTCOME_TEXT[p.outcome]) detailParts.push(`观察判定：${OUTCOME_TEXT[p.outcome]}`);
    if (p.problems?.trim()) detailParts.push(`遇阻：${shortText(p.problems, 80)}`);
    if (p.openQuestions?.trim()) detailParts.push(`未解问题：${shortText(p.openQuestions, 80)}`);
    events.push({
      eventId: `evt:attempt:${p.id}`,
      eventType: hasResult ? 'practice_outcome' : 'practice_started',
      entityKind: 'attempt',
      dimension: 'practice',
      occurredAt,
      recordedAt: p.createdAt,
      timezone,
      dateKey: dateKeyInTimezone(occurredAt, timezone),
      sourceType: 'business_record',
      sourceRef: `attempt:${p.id}`,
      sourceRevision: p.revision,
      topicRefs: topicIds.map((id) => `topic:${id}`),
      topicIds,
      epistemicKind: 'fact',
      title: p.step,
      factContent: p.resultText?.trim() || p.actionDescription?.trim() || p.step,
      detail: detailParts.length > 0 ? detailParts.join(' · ') : null,
      userReflection: null,
      verificationStatus: 'user_confirmed',
      revision: p.revision,
      href: `/attempt/${p.id}`,
      outcome: p.outcome,
      state: p.state,
    });
  }

  // 3. 经验沉淀
  for (const exp of snapshot.experiences) {
    const topicIds = snapshot.topicCaptureIndex.get(exp.id) ?? [];
    const occurredAt = exp.updatedAt || exp.createdAt;
    const detailParts: string[] = [];
    if (exp.conditions?.trim()) detailParts.push(`适用条件：${shortText(exp.conditions, 64)}`);
    if (exp.limitations?.trim()) detailParts.push(`边界限制：${shortText(exp.limitations, 64)}`);
    if (exp.needsRevision) detailParts.push('待修订');
    events.push({
      eventId: `evt:experience:${exp.id}`,
      eventType: 'experience_saved',
      entityKind: 'experience',
      dimension: 'learning',
      occurredAt,
      recordedAt: exp.createdAt,
      timezone,
      dateKey: dateKeyInTimezone(occurredAt, timezone),
      sourceType: 'business_record',
      sourceRef: `experience:${exp.id}`,
      sourceRevision: exp.revision,
      topicRefs: topicIds.map((id) => `topic:${id}`),
      topicIds,
      epistemicKind: exp.derivationBy === 'model' ? 'ai_inference' : 'fact',
      title: exp.title,
      factContent: exp.summary,
      detail: detailParts.length > 0 ? detailParts.join(' · ') : null,
      userReflection: null,
      verificationStatus: exp.needsRevision ? 'needs_review' : 'user_confirmed',
      revision: exp.revision,
      href: `/experience/${exp.id}`,
    });
  }

  // 4. 外部学习资料
  for (const r of snapshot.resources) {
    events.push({
      eventId: `evt:resource:${r.id}`,
      eventType: 'resource_ingested',
      entityKind: 'resource',
      dimension: 'learning',
      occurredAt: r.createdAt,
      recordedAt: r.createdAt,
      timezone,
      dateKey: dateKeyInTimezone(r.createdAt, timezone),
      sourceType: 'business_record',
      sourceRef: `resource:${r.id}`,
      sourceRevision: r.revision,
      topicRefs: [],
      topicIds: [],
      epistemicKind: 'fact',
      title: r.title,
      factContent: r.description?.trim() || `导入 ${r.resourceType.toUpperCase()} 学习资料（${r.charCount} 字）`,
      detail: r.sourceUrl ? `来源：${r.sourceUrl}` : null,
      userReflection: null,
      verificationStatus: 'user_confirmed',
      revision: r.revision,
      href: `/resource/${r.id}`,
    });
  }

  // 5. 已确认或被取代的个人长期记忆（不含未确认候选，以免污染正式时间线）
  for (const m of snapshot.memories) {
    if (m.status === 'candidate') continue;
    const topicIds = m.topicId ? [m.topicId] : [];
    const occurredAt = m.updatedAt || m.createdAt;
    events.push({
      eventId: `evt:memory:${m.id}`,
      eventType: 'memory_confirmed',
      entityKind: 'memory',
      dimension: classifyMemoryDimension(m.kind),
      occurredAt,
      recordedAt: m.createdAt,
      timezone,
      dateKey: dateKeyInTimezone(occurredAt, timezone),
      sourceType: 'business_record',
      sourceRef: `memory:${m.id}`,
      sourceRevision: m.revision,
      topicRefs: topicIds.map((id) => `topic:${id}`),
      topicIds,
      epistemicKind: m.verificationStatus === 'user_confirmed' ? 'fact' : 'ai_inference',
      title: m.title?.trim() || `${MEMORY_KIND_LABEL[m.kind] ?? '记忆'}：${firstLineTitle(m.content, 36)}`,
      factContent: m.content,
      detail:
        m.status === 'superseded'
          ? '这条理解已被后续新记忆取代'
          : m.status === 'expired'
            ? '阶段性事实已过有效期'
            : `类别：${MEMORY_KIND_LABEL[m.kind] ?? m.kind}`,
      userReflection: null,
      verificationStatus:
        m.verificationStatus === 'user_confirmed' ? 'user_confirmed' : 'unverified',
      revision: m.revision,
      href: '/memories',
    });
  }

  // 6. 规划与决策
  for (const pl of snapshot.plans) {
    const topicIds = pl.topicId ? [pl.topicId] : [];
    events.push({
      eventId: `evt:plan:${pl.id}`,
      eventType: 'plan_decided',
      entityKind: 'plan',
      dimension: 'practice',
      occurredAt: pl.updatedAt || pl.createdAt,
      recordedAt: pl.createdAt,
      timezone,
      dateKey: dateKeyInTimezone(pl.updatedAt || pl.createdAt, timezone),
      sourceType: 'business_record',
      sourceRef: `plan:${pl.id}`,
      sourceRevision: pl.revision,
      topicRefs: topicIds.map((id) => `topic:${id}`),
      topicIds,
      epistemicKind: 'fact',
      title: pl.content.title,
      factContent: pl.content.goal || `共 ${pl.content.steps.length} 个步骤（v${pl.revision}）`,
      detail: `状态：${pl.status} · v${pl.revision}`,
      userReflection: null,
      verificationStatus: 'user_confirmed',
      revision: pl.revision,
      href: `/plans/${pl.id}`,
    });
  }

  // 7. 日程时间片（作为生活/实践时间锚点，绝不作打卡考核）
  for (const s of snapshot.schedules) {
    if (s.status !== 'active') continue;
    events.push({
      eventId: `evt:schedule:${s.id}`,
      eventType: 'schedule_planned',
      entityKind: 'schedule',
      dimension: 'life',
      occurredAt: s.startsAt,
      recordedAt: s.createdAt,
      timezone: s.timezone || timezone,
      dateKey: dateKeyInTimezone(s.startsAt, timezone),
      sourceType: 'business_record',
      sourceRef: `schedule:${s.id}`,
      sourceRevision: s.revision,
      topicRefs: [],
      topicIds: [],
      epistemicKind: 'fact',
      title: s.attempt?.step || s.note || '时间安排',
      factContent: s.note?.trim() || s.capture?.rawText?.trim() || s.attempt?.step || '已安排的时间片段',
      detail: null,
      userReflection: null,
      verificationStatus: 'user_confirmed',
      revision: s.revision,
      href: s.attemptId ? `/attempt/${s.attemptId}` : '/schedule',
    });
  }

  // 8. 已保存的阶段回顾（已失效回顾严禁展示已撤下正文）
  for (const rv of snapshot.savedReviews) {
    const occurredAt = rv.savedAt || rv.createdAt;
    events.push({
      eventId: `evt:review:${rv.id}`,
      eventType: 'review_saved',
      entityKind: 'review',
      dimension: 'thinking',
      occurredAt,
      recordedAt: rv.createdAt,
      timezone,
      dateKey: dateKeyInTimezone(occurredAt, timezone),
      sourceType: 'ai_derived',
      sourceRef: `review:${rv.id}`,
      sourceRevision: 1,
      topicRefs: [],
      topicIds: [],
      epistemicKind: 'ai_inference',
      title: `阶段回顾（${rv.range.fromLocal.slice(0, 10)} – ${rv.range.toLocal.slice(0, 10)}）`,
      factContent: rv.contentInvalidated
        ? '该阶段回顾关联的原始记录已被删除，已失效的 AI 派生正文已撤下。'
        : rv.overview || '已保存的阶段回顾',
      detail: rv.contentInvalidated
        ? '内容已失效（来源删除）'
        : rv.changedSourceCount > 0
          ? `${rv.changedSourceCount} 条来源在保存后有变化`
          : `依据 ${rv.sourceCount} 条真实来源`,
      userReflection: null,
      verificationStatus: rv.contentInvalidated
        ? 'source_deleted'
        : rv.changedSourceCount > 0
          ? 'needs_review'
          : 'user_confirmed',
      revision: 1,
      href: `/review/${rv.id}`,
      contentInvalidated: rv.contentInvalidated,
    });
  }

  // 9. 用户在成长日记中手写的反思（仅包含用户真实写下的主观感受/正文）
  for (const d of Object.values(snapshot.diaries)) {
    const reflection = d.userReflection.trim();
    const manualBody = d.origin !== 'ai_draft' ? d.bodyMarkdown.trim() : '';
    if (!reflection && !manualBody) continue;
    events.push({
      eventId: `evt:diary:${d.dateKey}`,
      eventType: 'diary_reflection',
      entityKind: 'diary_reflection',
      dimension: reflection ? 'life' : 'thinking',
      occurredAt: d.confirmedAt ?? d.updatedAt,
      recordedAt: d.createdAt,
      timezone: d.timezone || timezone,
      dateKey: d.dateKey,
      sourceType: 'user_direct',
      sourceRef: `diary:${d.dateKey}`,
      sourceRevision: d.revision,
      topicRefs: [],
      topicIds: [],
      epistemicKind: 'user_feeling',
      title: `${d.dateKey} 个人日记${d.status === 'user_confirmed' ? `（已确认 v${d.revision}）` : '（草稿）'}`,
      factContent: manualBody || reflection,
      detail: reflection && manualBody ? `个人感受：${shortText(reflection, 90)}` : null,
      userReflection: reflection || null,
      verificationStatus: d.status === 'user_confirmed' ? 'user_confirmed' : 'unverified',
      revision: d.revision,
      href: `/diary?view=daily&date=${encodeURIComponent(d.dateKey)}`,
    });
  }

  events.sort((a, b) => b.occurredAt - a.occurredAt || a.eventId.localeCompare(b.eventId));
  return events;
}

/**
 * 构建真实「认知演变」列表：
 *  1) 长期记忆取代链（旧记忆 superseded -> 新生效记忆）；
 *  2) 经验多版本演变（历史采纳实践时留存的 adoptedUnderstanding -> 当前 understanding，或待修订经验）；
 *  3) 知识大脑中的真实矛盾关系（contradicts）；
 * 若工作空间尚无此类历史变更证据，返回空数组以呈现真实空状态。
 */
export function buildCognitiveEvolutions(
  snapshot: RealWorkspaceSnapshot,
  liveIndex: Map<string, LiveSourceIndexEntry>
): CognitiveEvolutionItem[] {
  const items: CognitiveEvolutionItem[] = [];
  const memoryById = new Map(snapshot.memories.map((m) => [m.id, m]));
  const practiceById = new Map(snapshot.practices.map((p) => [p.id, p]));

  const resolveBasis = (ref: string) => {
    const live = liveIndex.get(ref);
    return {
      ref,
      label: live?.title || ref,
      excerpt: live ? live.excerpt : null,
      href: live?.href ?? null,
      status: (live ? 'active' : 'deleted') as GrowthSourceStatus,
    };
  };

  // 1. 长期记忆取代链（旧记忆的 supersedesId 指向取代它的新记忆）
  for (const oldMem of snapshot.memories) {
    if (oldMem.status !== 'superseded' || !oldMem.supersedesId) continue;
    const newer = memoryById.get(oldMem.supersedesId);
    if (!newer) continue;
    const basisRefs = new Set<string>([newer.sourceRef, oldMem.sourceRef]);
    for (const s of newer.sources ?? []) {
      basisRefs.add(`${s.sourceEntityType}:${s.sourceEntityId}`);
    }
    const relatedPractices: Array<CognitiveEvolutionItem['relatedPractices'][number]> = [];
    for (const ref of basisRefs) {
      if (!ref.startsWith('attempt:')) continue;
      const p = practiceById.get(ref.slice(8));
      if (p) {
        relatedPractices.push({
          id: p.id,
          title: p.step,
          outcome: p.outcome,
          resultText: p.resultText,
          observedAt: p.observedAt,
          href: `/attempt/${p.id}`,
        });
      }
    }

    items.push({
      id: `evo:memory:${oldMem.id}->${newer.id}`,
      kind: 'memory_supersede',
      title:
        newer.title?.trim() ||
        oldMem.title?.trim() ||
        `${MEMORY_KIND_LABEL[newer.kind] ?? '个人理解'}的变化`,
      topicId: newer.topicId ?? oldMem.topicId,
      updatedAt: newer.updatedAt,
      earlierAt: oldMem.createdAt,
      previousUnderstanding: oldMem.content,
      previousLabel: `旧记忆 · ${MEMORY_KIND_LABEL[oldMem.kind] ?? oldMem.kind}`,
      previousHref: '/memories',
      currentUnderstanding: newer.content,
      currentLabel: `当前生效 · ${MEMORY_KIND_LABEL[newer.kind] ?? newer.kind}`,
      currentHref: '/memories',
      revisionBasis: [...basisRefs].map(resolveBasis),
      relatedPractices,
      needsRevision: false,
      revisionNote: '旧理解已在确认新记忆时标记为被取代。',
    });
  }

  // 2. 经验理解演变（有历史采纳快照且正文已演变，或 revision > 1 / needsRevision）
  for (const detail of snapshot.experienceDetails.values()) {
    const earlierAdoption = [...detail.attempts]
      .filter((a) => !a.deleted && a.adoptedUnderstanding.trim().length > 0)
      .sort((a, b) => a.createdAt - b.createdAt)[0];

    const hasSnapshotDiff =
      Boolean(earlierAdoption) &&
      earlierAdoption.adoptedUnderstanding.trim() !== detail.understanding.trim();
    const hasRevisionSignal = detail.revision > 1 || detail.needsRevision;

    if (!hasSnapshotDiff && !hasRevisionSignal) continue;

    const basisList = detail.sources.map((s) => ({
      ref: s.sourceKey,
      label: s.deleted || !s.exists ? '原来源已删除' : s.title,
      excerpt: s.deleted || !s.exists ? null : shortText(s.resultText || s.text, 140),
      href: s.deleted || !s.exists ? null : s.openHref,
      status: (s.deleted || !s.exists
        ? 'deleted'
        : s.changed
          ? 'updated'
          : 'active') as GrowthSourceStatus,
    }));

    const practices = detail.attempts
      .filter((a) => !a.deleted)
      .map((a) => ({
        id: a.id,
        title: a.title,
        outcome: a.outcome,
        resultText: a.resultText,
        observedAt: a.observedAt,
        href: `/attempt/${a.id}`,
      }));

    const topicIds = snapshot.topicCaptureIndex.get(detail.id) ?? [];

    items.push({
      id: `evo:experience:${detail.id}`,
      kind: 'experience_revision',
      title: detail.title,
      topicId: topicIds[0] ?? null,
      updatedAt: detail.updatedAt,
      earlierAt: earlierAdoption?.createdAt ?? detail.createdAt,
      previousUnderstanding: hasSnapshotDiff
        ? earlierAdoption.adoptedUnderstanding
        : detail.needsRevision
          ? detail.understanding
          : `早期版本（v1 → 当前 v${detail.revision}），已历经 ${detail.revision - 1} 次修订，当前系统仅保留最新正文与后续行动快照。`,
      previousLabel: hasSnapshotDiff
        ? `行动采纳时版本（v${earlierAdoption.adoptedVersion}）`
        : detail.needsRevision
          ? `当前待核对理解（v${detail.revision}）`
          : '早期理解版本',
      previousHref: `/experience/${detail.id}`,
      currentUnderstanding: detail.needsRevision
        ? [
            detail.understanding,
            detail.conditions ? `适用条件：${detail.conditions}` : '',
            detail.limitations ? `限制边界：${detail.limitations}` : '',
          ]
            .filter(Boolean)
            .join('\n')
        : [
            detail.understanding,
            detail.conditions ? `适用条件：${detail.conditions}` : '',
            detail.limitations ? `限制边界：${detail.limitations}` : '',
          ]
            .filter(Boolean)
            .join('\n'),
      currentLabel: `当前经验理解（v${detail.revision}）`,
      currentHref: `/experience/${detail.id}`,
      revisionBasis: basisList,
      relatedPractices: practices,
      needsRevision: detail.needsRevision,
      revisionNote:
        detail.revisionReason ||
        (detail.deletedSourceCount > 0
          ? `有 ${detail.deletedSourceCount} 条原始依据已删除`
          : detail.changedSourceCount > 0
            ? `有 ${detail.changedSourceCount} 条原始依据在整理后被修改`
            : null),
    });
  }

  // 3. 知识网络中标记为「矛盾（contradicts）」的真实认知冲突对
  for (const rel of snapshot.contradictions) {
    if (rel.type !== 'contradicts' || rel.status === 'rejected') continue;
    const srcLive = liveIndex.get(rel.sourceRef);
    const tgtLive = liveIndex.get(rel.targetRef);
    const srcRef = snapshot.contradictionNodes.get(rel.sourceRef);
    const tgtRef = snapshot.contradictionNodes.get(rel.targetRef);
    if (!srcLive && !srcRef) continue;
    if (!tgtLive && !tgtRef) continue;

    items.push({
      id: `evo:contradiction:${rel.id}`,
      kind: 'contradiction_relation',
      title: `观点对照：${srcLive?.title ?? srcRef?.title ?? rel.sourceRef}`,
      topicId: null,
      updatedAt: rel.updatedAt,
      earlierAt: rel.createdAt,
      previousUnderstanding: srcLive?.excerpt || srcRef?.excerpt || srcRef?.title || rel.sourceRef,
      previousLabel: `记录 A · ${srcLive?.title ?? srcRef?.title ?? rel.sourceRef}`,
      previousHref: srcLive?.href ?? srcRef?.href ?? null,
      currentUnderstanding: tgtLive?.excerpt || tgtRef?.excerpt || tgtRef?.title || rel.targetRef,
      currentLabel: `相矛盾记录 B · ${tgtLive?.title ?? tgtRef?.title ?? rel.targetRef}`,
      currentHref: tgtLive?.href ?? tgtRef?.href ?? null,
      revisionBasis: [
        {
          ref: rel.id,
          label: rel.origin === 'ai' ? 'AI 识别的矛盾依据（待确认）' : '用户标记的矛盾依据',
          excerpt: rel.basis,
          href: `/graph?node=${encodeURIComponent(rel.sourceRef)}`,
          status: 'active',
        },
      ],
      relatedPractices: [],
      needsRevision: true,
      revisionNote: rel.basis,
    });
  }

  items.sort((a, b) => b.updatedAt - a.updatedAt);
  return items;
}

/** 按用户显示时区计算某个日期 YYYY-MM-DD 的起止毫秒时间戳（结束边界不含，契合 /api/review/range） */
export function dayRangeMsInTimezone(
  dateKey: string,
  timezone: string
): { from: number; to: number } {
  const m = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    const now = Date.now();
    return { from: now - 86_400_000, to: now };
  }
  const [, y, mo, d] = m.map(Number);
  const startUtcGuess = Date.UTC(y, mo - 1, d, 0, 0, 0);
  const resolveWallClock = (utcGuess: number): number => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(new Date(utcGuess));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? '0');
    const asIfUtc = Date.UTC(
      get('year'),
      get('month') - 1,
      get('day'),
      get('hour') === 24 ? 0 : get('hour'),
      get('minute'),
      get('second')
    );
    return utcGuess - (asIfUtc - utcGuess);
  };
  const from = resolveWallClock(startUtcGuess);
  const nextUtcGuess = Date.UTC(y, mo - 1, d + 1, 0, 0, 0);
  const to = resolveWallClock(nextUtcGuess);
  return { from, to };
}

/** 将日期字符串偏移 N 天（YYYY-MM-DD） */
export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const m = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return dateKey;
  const [, y, mo, d] = m.map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/** 将 YYYY-MM-DD 格式化为雅致的中文阅读页眉（含星期） */
export function formatDateHeading(dateKey: string, todayKey: string): {
  main: string;
  weekday: string;
  relative: string | null;
} {
  const m = dateKey.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return { main: dateKey, weekday: '', relative: null };
  const [, y, mo, d] = m.map(Number);
  const dt = new Date(Date.UTC(y, mo - 1, d, 12, 0, 0));
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  const weekday = weekdays[dt.getUTCDay()] ?? '';
  const diff = Math.round(
    (Date.parse(`${todayKey}T00:00:00Z`) - Date.parse(`${dateKey}T00:00:00Z`)) / 86_400_000
  );
  const relative = diff === 0 ? '今天' : diff === 1 ? '昨天' : diff === 2 ? '前天' : null;
  return {
    main: `${y} 年 ${mo} 月 ${d} 日`,
    weekday,
    relative,
  };
}

/** 将成长日记服务端错误码翻译为面向用户的可读文案（纯函数，不耦合网络层实现）。 */
export function describeDiaryErrorCode(
  code: string | undefined,
  message: string | undefined,
  fallback: string
): string {
  switch (code) {
    case 'revision_conflict':
      return '这篇日记在其他标签页或操作中已被更新，请刷新后核对最新版本再保存。';
    case 'diary_empty':
      return message || '正文与个人反思不能同时为空。';
    case 'diary_no_day_sources':
      return message || '这一天在本地库中还没有可依据的念头、行动、资料或计划记录，AI 不会凭空编造经历。';
    case 'ai_not_configured':
      return '尚未配置 AI 模型。你仍可纯手动书写日记，或在「设置 → AI 模型」中按需配置。';
    case 'ai_disabled':
      return '当前 AI 模型配置已停用，未发起生成请求。';
    case 'desktop_offline_remote_blocked':
      return '当前处于严格离线模式，已阻止连接远程模型；你仍可纯手动书写日记。';
    case 'network_level_not_granted':
      return '当前联网级别未授权连接外部模型，未发起任何外部请求。';
    case 'outbound_memory_denied':
    case 'outbound_grant_violation':
    case 'outbound_grant_missing':
      return '出站安全门禁已拦截本次请求（0 字节外发），请检查个人记忆授权设置后重试。';
    case 'cancelled':
      return '已中止本次 AI 草稿生成。';
    default:
      return message || fallback;
  }
}

/** 从当日真实事件投影与既有来源合并构造提交后端的来源清单（剔除已删除项）。 */
export function buildSourceInputsFromDayEvents(
  events: readonly GrowthTimelineEvent[],
  existingSources: readonly GrowthDiarySourceRef[]
): GrowthDiarySourceInput[] {
  const byRef = new Map<string, GrowthDiarySourceInput>();
  for (const s of existingSources) {
    if (s.sourceStatus === 'deleted') continue;
    byRef.set(s.sourceRef, {
      sourceRef: s.sourceRef,
      sourceRevision: s.sourceRevision,
      epistemicKind: s.epistemicKind,
      excerptSnapshot: s.excerptSnapshot,
      ...(s.title ? { title: s.title } : {}),
      href: s.href ?? null,
    });
  }
  for (const evt of events) {
    if (evt.entityKind === 'diary_reflection') continue;
    byRef.set(evt.sourceRef, {
      sourceRef: evt.sourceRef,
      sourceRevision: evt.sourceRevision,
      epistemicKind: evt.epistemicKind,
      excerptSnapshot: evt.factContent.slice(0, 180),
      title: evt.title,
      href: evt.href,
    });
  }
  return [...byRef.values()];
}
