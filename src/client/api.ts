// 拾念 SHINIAN v0.1 - API 客户端
import type {
  ActivityResponse,
  AiConfig,
  AiGeneration,
  AiModelsResponse,
  DiscoverAiModelsResponse,
  AiSettings,
  AssistCaptureResponse,
  AiTestResult,
  Attempt,
  AttemptReference,
  RecentAttempt,
  Capture,
  CaptureLinkCandidatesResponse,
  CaptureLinkItem,
  CaptureLinksResponse,
  CaptureReferencesResponse,
  CreateAttemptInput,
  CreateReviewInput,
  DeletePreview,
  ExperienceCandidatesResponse,
  ExperiencePreview,
  ReferenceFrom,
  ReferenceTo,
  CreateNextActionInput,
  NextAction,
  NextActionPreview,
  UpdateNextActionInput,
  ReviewDailyResponse,
  ReviewListItem,
  ReviewPreviewInput,
  ReviewPreviewResponse,
  ReviewPublic,
  ReviewRangeInput,
  ReviewRangeResponse,
  SaveAiSettingsInput,
  ScheduleCancelResponse,
  ScheduleCreateResponse,
  ScheduleRangeResponse,
  ScheduleUpdateResponse,
  CreateScheduleInput,
  UpdateScheduleInput,
  AttemptDeletePreview,
  AttemptSchedulesResponse,
  FutureScheduleAction,
  FtsEntityType,
  FtsIndexStats,
  SearchResponse,
  ResearchPreview,
  ResearchPublic,
  ResearchListItem,
  ResearchSearchInput,
  ResearchConstraints,
  ResearchAttemptDetail,
  GraphResponse,
  GraphNodeType,
  GraphSearchResponse,
  AskSearchParams,
  AskSearchResponse,
  AskPreviewInput,
  AskPreviewResponse,
  CreateAskQueryInput,
  AskPublic,
  AskListItem,
  AskCandidate,
  AskKeywordSuggestInput,
  AskKeywordSuggestionsResponse,
  ExperiencePublic,
  ExperienceListItem,
  ExperienceDraft,
  ExperienceDraftSource,
  ExperienceAttemptRef,
  ExperienceDeletePreview,
  AddTopicMembersResponse,
  CaptureTopicsResponse,
  CreateTopicInput,
  Topic,
  TopicAskCandidatesResponse,
  TopicAskExperiencesResponse,
  TopicAttempt,
  TopicAttemptsResponse,
  TopicDeletePreview,
  TopicMember,
  TopicMemberCandidatesResponse,
  TopicMemberType,
  TopicExportBasisCandidate,
  TopicExportDownloadInput,
  TopicExportDownloadResult,
  TopicExportEntityType,
  TopicExportFileEntry,
  TopicExportLimitKey,
  TopicExportPreview,
  TopicExportPreviewInput,
  UpdateTopicInput,
  WorkspacePage,
  WorkspacePlan,
  PlanStatus,
  PlanDraftStatus,
  PlanContent,
  PlanStep,
  PlanStepView,
  PlanVersion,
  PlanDraft,
  PracticeAttempt,
  CreatePracticeInput,
  WorkspaceAiIntentMode,
  WorkspaceAiIntentResponse,
  WorkspaceAiRespondInput,
  WorkspaceAiRespondResponse,
  WorkspaceAiContextInput,
  WorkspaceAiContextResponse,
  UpdatePracticeDetailsInput,
  AttemptAiExperienceDraftResponse,
  KnowledgeRelation,
  KnowledgeRelationsResponse,
  MemoryKind,
  PersonalMemory,
  MemoryStatus,
  MemoryListResponse,
  CreateMemoryInput,
  CreateMemoryCandidateInput,
  MemoryCandidateOutcome,
  UpdateMemoryInput,
  WorkspaceAiRecallResponse,
  ResourceType,
  ResourceExtractionStatus,
  ExternalResource,
  ResourceMutationOutcome,
  ResourceListResponse,
  ResourceSearchMatch,
  ResourceAnalyzeResponse,
  ExploreMode,
  ExplorePublic,
  ExploreListResponse,
  ActiveConversationResponse,
  CompanionIntent,
  CompanionChatInput,
  CompanionChatResponse,
  Conversation,
  ConversationContextPreview,
  ConversationDetailResponse,
  ConversationListQuery,
  ConversationListResponse,
  ConversationMessagePage,
  ConversationStatusSnapshot,
  ConversationStreamEvent,
  ConversationTurnResponse,
  CreateConversationInput,
  RetryConversationTurnInput,
  UpdateConversationInput,
  ToolsListResponse,
  McpServerItem,
  ToolExecutionAuditItem,
  ConfirmDiaryInput,
  GenerateDiaryAiDraftInput,
  GenerateDiaryAiDraftResponse,
  GrowthDiaryRecordApi,
  GrowthDiaryScopeApi,
  GrowthDiarySourceInput,
  GrowthDiaryStatusApi,
  ImportLocalDiariesItemInput,
  ImportLocalDiariesResponse,
  TodayOverview,
  DailyPlanProposal,
  ProposeDailyPlanInput,
  CommitDailyPlanInput,
  CommitDailyPlanResult,
  SaveDiaryDraftInput,
  NetworkSettingsView,
  NetworkSearchTestResponse,
  AgentScope,
  AgentTokenItem,
  AgentTokensOverviewResponse,
  CreateAgentTokenResponse,
  AgentAuditLogItem,
  SyncRemoteConfigView,
  SyncTestResult,
  SyncRunSummary,
  MorningBriefReport,
  EveningDiaryDraftResult,
} from './types';

const API_BASE = '/api';

// 线上体验版（Qoder Site）不接后端，请求改为读写访问者浏览器里的 localStorage。
const STANDALONE_MODE = import.meta.env.VITE_SHINIAN_STANDALONE === '1';

export type ApiTransportMode = 'standalone' | 'same-origin';

/**
 * 传输模式判定（遵循 DESKTOP-001BC 契约 §7.1 修订 R5）：
 *  - 桌面模式由 Electron 加载同源 Core Origin（http://127.0.0.1:<port>/），
 *    令牌由主进程按 webContentsId 精确注入，因此桌面与 Web 共用同源相对路径 `/api/...`，
 *    严禁在渲染进程拼接 port / baseUrl。
 */
export function resolveApiTransportMode(): ApiTransportMode {
  return STANDALONE_MODE ? 'standalone' : 'same-origin';
}

async function standaloneTransport<T>(path: string, options?: RequestInit): Promise<T> {
  const { localRequest } = await import('./standalone');
  const { status, body } = await localRequest(path, options);
  if (status >= 400) throw new ApiError(status, body);
  return body as T;
}

async function sameOriginFetchTransport<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      // 无请求体时不要声明 JSON，避免服务端把空 body 当作非法 JSON
      ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options?.headers ?? {}),
    },
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(res.status, body);
  }
  return body as T;
}

// 本地时间戳：shinian-export-YYYYMMDD-HHmmss.json
function exportStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours()
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export class ApiError extends Error {
  status: number;
  body: any;
  constructor(status: number, body: any) {
    super(body?.error ?? `请求失败 (${status})`);
    this.status = status;
    this.body = body ?? {};
  }
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  if (resolveApiTransportMode() === 'standalone') {
    return standaloneTransport<T>(path, options);
  }
  return sameOriginFetchTransport<T>(path, options);
}

// ---------- 主题：集中适配层 ----------
// 后端契约字段可能随实现调整；页面只依赖这里的 Topic 结构。
// 兼容：topic 包装、members 数组或 thoughts/experiences 分组、nextAttempt 为空等。

function topicNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function topicNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function topicText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function normalizeTopicAttempt(raw: any): TopicAttempt {
  const attempt = raw?.attempt ?? raw ?? {};
  const capture = raw?.capture ?? attempt?.capture ?? {};
  return {
    ...attempt,
    id: String(attempt.id ?? attempt.attemptId ?? raw?.attemptId ?? ''),
    captureId: String(attempt.captureId ?? raw?.captureId ?? capture.id ?? ''),
    step: topicText(attempt.step ?? attempt.title ?? raw?.step),
    state: attempt.state ?? raw?.state ?? 'todo',
    resultText: attempt.resultText ?? raw?.resultText ?? null,
    outcome: attempt.outcome ?? raw?.outcome ?? null,
    sourceUrl: attempt.sourceUrl ?? raw?.sourceUrl ?? null,
    observedAt: topicNullableNumber(attempt.observedAt ?? raw?.observedAt),
    revision: topicNumber(attempt.revision ?? raw?.revision, 1),
    createdAt: topicNumber(attempt.createdAt ?? raw?.createdAt),
    updatedAt: topicNumber(attempt.updatedAt ?? raw?.updatedAt, topicNumber(attempt.createdAt ?? raw?.createdAt)),
    captureText: topicText(
      raw?.captureTitle ??
        raw?.captureText ??
        capture.rawText ??
        raw?.capture?.title ??
        attempt.captureText
    ),
    captureArchived: Boolean(raw?.captureArchived ?? capture.archived ?? capture.archivedAt != null),
    captureArchivedAt: topicNullableNumber(raw?.captureArchivedAt ?? capture.archivedAt),
    resultRecorded:
      typeof raw?.resultRecorded === 'boolean'
        ? raw.resultRecorded
        : typeof attempt.resultRecorded === 'boolean'
          ? attempt.resultRecorded
          : raw?.resultState === 'recorded'
            ? true
            : raw?.resultState === 'pending_no_result'
              ? false
              : undefined,
    resultState:
      raw?.resultState === 'recorded' ||
      raw?.resultState === 'pending_no_result' ||
      raw?.resultState === 'cancelled'
        ? raw.resultState
        : undefined,
    href:
      typeof raw?.href === 'string'
        ? raw.href
        : `/attempt/${attempt.id ?? attempt.attemptId ?? raw?.attemptId ?? ''}`,
  };
}

function normalizeTopicMember(raw: any, typeHint?: TopicMemberType): TopicMember {
  const capture = raw?.capture ?? raw ?? {};
  const kind = typeHint ?? raw?.type ?? raw?.kind ?? capture?.kind;
  const type: TopicMemberType = kind === 'experience' ? 'experience' : 'thought';
  const title =
    raw?.title ??
    capture?.title ??
    (type === 'experience' ? '（未命名经验）' : topicText(capture?.rawText ?? raw?.rawText).slice(0, 60));
  const summary = raw?.summary ?? capture?.summary ?? capture?.rawText ?? raw?.rawText ?? '';
  return {
    captureId: String(raw?.captureId ?? raw?.id ?? capture?.id ?? raw?.experienceId ?? ''),
    type,
    title: topicText(title) || '（无标题）',
    summary: topicText(summary),
    rawText: typeof capture?.rawText === 'string' ? capture.rawText : null,
    createdAt: topicNumber(raw?.createdAt ?? capture?.createdAt),
    updatedAt: topicNullableNumber(raw?.updatedAt ?? capture?.updatedAt),
    archived: Boolean(raw?.archived ?? capture?.archived ?? capture?.archivedAt != null),
    archivedAt: topicNullableNumber(raw?.archivedAt ?? capture?.archivedAt),
    addedAt: topicNullableNumber(raw?.addedAt ?? raw?.joinedAt),
    sourceCount:
      type === 'experience'
        ? topicNullableNumber(raw?.sourceCount ?? raw?.evidenceCount)
        : null,
    hasPracticeResult: Boolean(raw?.hasPracticeResult),
    needsRevision: Boolean(raw?.needsRevision ?? raw?.needs_revision),
    experienceId:
      type === 'experience'
        ? String(raw?.experienceId ?? raw?.id ?? capture?.id ?? '')
        : null,
    openHref:
      typeof raw?.href === 'string'
        ? raw.href
        : typeof raw?.openHref === 'string'
          ? raw.openHref
          : type === 'experience'
            ? `/experience/${raw?.experienceId ?? raw?.id ?? capture?.id ?? ''}`
            : `/capture/${raw?.captureId ?? raw?.id ?? capture?.id ?? ''}`,
  };
}

export function normalizeTopic(raw: any): Topic {
  const topic = raw?.topic ?? raw ?? {};
  const membersRaw = topic.memberList ?? topic.items ?? (Array.isArray(topic.members) ? topic.members : []);
  const groupedThoughts = topic.thoughts ?? topic.thoughtMembers ?? [];
  const groupedExperiences = topic.experiences ?? topic.experienceMembers ?? [];
  let members: TopicMember[] = [];
  if (Array.isArray(membersRaw)) {
    members = membersRaw.map((item: any) => normalizeTopicMember(item));
  }
  if (Array.isArray(groupedThoughts) && groupedThoughts.length > 0) {
    members = [
      ...members.filter((item) => item.type !== 'thought'),
      ...groupedThoughts.map((item: any) => normalizeTopicMember(item, 'thought')),
    ];
  }
  if (Array.isArray(groupedExperiences) && groupedExperiences.length > 0) {
    members = [
      ...members.filter((item) => item.type !== 'experience'),
      ...groupedExperiences.map((item: any) => normalizeTopicMember(item, 'experience')),
    ];
  }
  const thoughtCount = topicNumber(
    topic.thoughtCount,
    members.filter((item) => item.type === 'thought').length
  );
  const experienceCount = topicNumber(
    topic.experienceCount,
    members.filter((item) => item.type === 'experience').length
  );
  const archivedAt = topicNullableNumber(topic.archivedAt);
  const rawNext = topic.nextAttempt ?? topic.next_attempt ?? null;
  const nextAttempt = rawNext ? normalizeTopicAttempt(rawNext) : null;
  return {
    id: String(topic.id ?? topic.topicId ?? ''),
    name: topicText(topic.name ?? topic.title),
    description:
      typeof topic.description === 'string'
        ? topic.description
        : null,
    category:
      typeof topic.category === 'string'
        ? topic.category
        : null,
    exploringQuestion:
      typeof topic.exploringQuestion === 'string'
        ? topic.exploringQuestion
        : typeof topic.exploring_question === 'string'
          ? topic.exploring_question
          : null,
    continueNote:
      typeof topic.continueNote === 'string'
        ? topic.continueNote
        : typeof topic.continue_note === 'string'
          ? topic.continue_note
          : null,
    revision: topicNumber(topic.revision, 1),
    createdAt: topicNumber(topic.createdAt),
    updatedAt: topicNumber(topic.updatedAt, topicNumber(topic.createdAt)),
    archivedAt,
    archived: archivedAt != null || topic.archived === true,
    memberCount: topicNumber(topic.memberCount, members.length),
    thoughtCount,
    experienceCount,
    attemptCount: topicNumber(topic.attemptCount),
    recordCount: topicNumber(topic.recordCount, thoughtCount + topicNumber(topic.attemptCount)),
    lastAttemptAt: topicNullableNumber(topic.latestAttemptAt ?? topic.lastAttemptAt),
    nextAttempt,
    nextAttemptClearedReason:
      typeof topic.nextAttemptClearedReason === 'string'
        ? topic.nextAttemptClearedReason
        : typeof topic.clearedReason === 'string'
          ? topic.clearedReason
          : null,
    members,
  };
}

function normalizeTopicCandidate(raw: any, alreadyIds?: Set<string>): any {
  const capture = raw?.capture ?? raw ?? {};
  const kind = raw?.type ?? raw?.kind ?? capture?.kind;
  const type: TopicMemberType = kind === 'experience' ? 'experience' : 'thought';
  const id = String(raw?.captureId ?? raw?.id ?? capture?.id ?? raw?.experienceId ?? '');
  return {
    captureId: id,
    type,
    title:
      topicText(raw?.title ?? capture?.title) ||
      (type === 'experience' ? '（未命名经验）' : topicText(capture?.rawText ?? raw?.rawText).slice(0, 60)),
    summary: topicText(raw?.summary ?? capture?.summary ?? capture?.rawText ?? raw?.rawText),
    createdAt: topicNumber(raw?.createdAt ?? capture?.createdAt),
    updatedAt: topicNullableNumber(raw?.updatedAt ?? capture?.updatedAt),
    archived: Boolean(raw?.archived ?? capture?.archived ?? capture?.archivedAt != null),
    sourceCount: type === 'experience' ? topicNullableNumber(raw?.sourceCount ?? raw?.evidenceCount) : null,
    hasPracticeResult: Boolean(raw?.hasPracticeResult),
    needsRevision: Boolean(raw?.needsRevision),
    alreadyMember: Boolean(raw?.alreadyMember ?? (alreadyIds ? alreadyIds.has(id) : false)),
    openHref:
      typeof raw?.openHref === 'string'
        ? raw.openHref
        : type === 'experience'
          ? `/experience/${raw?.experienceId ?? raw?.id ?? capture?.id ?? ''}`
          : `/capture/${id}`,
  };
}

function normalizeTopicList(data: any): {
  topics: Topic[];
  nextCursor: string | null;
  hasMore: boolean;
  total: number | null;
  offset: number;
  limit: number;
} {
  const rawList = Array.isArray(data) ? data : data?.topics ?? data?.items ?? data?.results ?? [];
  const topics = (Array.isArray(rawList) ? rawList : []).map((item: any) => normalizeTopic(item));
  const nextCursor =
    typeof data?.nextCursor === 'string'
      ? data.nextCursor
      : typeof data?.next_cursor === 'string'
        ? data.next_cursor
        : null;
  return {
    topics,
    nextCursor,
    hasMore: Boolean(data?.hasMore ?? data?.has_more ?? nextCursor),
    total: typeof data?.total === 'number' ? data.total : null,
    offset: topicNumber(data?.offset),
    limit: topicNumber(data?.limit, 20),
  };
}

function normalizeTopicAskCandidates(
  data: any,
  topicId: string,
  topicName: string
): TopicAskCandidatesResponse {
  const search = data?.search ?? data ?? {};
  const candidatesRaw = data?.candidates ?? search?.candidates ?? [];
  const candidates: AskCandidate[] = (Array.isArray(candidatesRaw) ? candidatesRaw : []).map((item: any) => ({
    sourceKey: String(item?.sourceKey ?? ''),
    type: item?.type === 'capture' ? 'capture' : 'attempt',
    id: String(item?.id ?? ''),
    captureId: String(item?.captureId ?? ''),
    title: topicText(item?.title),
    snippet: topicText(item?.snippet),
    date: topicNullableNumber(item?.date),
    dateKind: item?.dateKind === 'created' ? 'created' : 'observed',
    state: item?.state ?? null,
    outcome: item?.outcome ?? null,
    archived: Boolean(item?.archived),
    matchReasons: Array.isArray(item?.matchReasons) ? item.matchReasons.filter((r: any) => typeof r === 'string') : [],
    matchKind:
      item?.matchKind === 'relation'
        ? 'relation'
        : item?.matchKind === 'expanded'
          ? 'expanded'
          : 'direct',
    matchedKeywords: Array.isArray(item?.matchedKeywords)
      ? item.matchedKeywords.filter((term: any) => typeof term === 'string')
      : [],
    referenceCount: topicNumber(item?.referenceCount),
    openHref:
      typeof item?.openHref === 'string'
        ? item.openHref
        : item?.type === 'capture'
          ? `/capture/${item?.captureId ?? item?.id ?? ''}`
          : `/attempt/${item?.id ?? ''}`,
  }));
  const scopeRaw = data?.scope ?? data?.topicScope ?? {};
  const thoughtCount = topicNumber(scopeRaw?.thoughtCount ?? data?.thoughtCount);
  const attemptCount = topicNumber(scopeRaw?.attemptCount ?? data?.attemptCount);
  const allowedSourceCount = topicNumber(
    scopeRaw?.allowedSourceCount,
    topicNumber(scopeRaw?.recordCount, thoughtCount + attemptCount)
  );
  const scope: TopicAskCandidatesResponse['scope'] = {
    topicId,
    topicTitle: topicText(scopeRaw?.topicTitle),
    topicName:
      topicText(
        scopeRaw?.topicTitle ??
          scopeRaw?.topicName ??
          data?.topic?.title ??
          data?.topic?.name ??
          topicName
      ) || topicName,
    allowedSourceCount,
    scopeHash: topicText(scopeRaw?.scopeHash),
    topicRevision: topicNullableNumber(scopeRaw?.topicRevision) ?? undefined,
    thoughtCount,
    attemptCount,
    experienceCount: topicNumber(scopeRaw?.experienceCount ?? data?.experienceCount),
    recordCount: allowedSourceCount,
  };
  return {
    question: topicText(data?.question ?? search?.question),
    keywords: Array.isArray(data?.keywords) ? data.keywords.filter((k: any) => typeof k === 'string') : [],
    suggestedKeywords: topicText(data?.suggestedKeywords ?? search?.suggestedKeywords),
    range:
      data?.range && typeof data.range === 'object'
        ? data.range
        : { from: null, to: null, fromLocal: null, toLocal: null },
    total: topicNumber(data?.total, candidates.length),
    limit: topicNumber(data?.limit, 20),
    candidates,
    ai: data?.ai ?? { configured: false, enabled: false, config: null },
    generatedAt: topicNumber(data?.generatedAt),
    expandedKeywords: Array.isArray(data?.expandedKeywords ?? search?.expandedKeywords)
      ? (data?.expandedKeywords ?? search?.expandedKeywords).filter(
          (term: any) => typeof term === 'string'
        )
      : [],
    topic: {
      id: topicId,
      name:
        topicText(
          scopeRaw?.topicTitle ?? data?.topic?.title ?? data?.topic?.name ?? topicName
        ) || topicName,
    },
    scope,
  };
}

function normalizeTopicAskExperiences(data: any, topicId: string): TopicAskExperiencesResponse {
  const experiencesRaw = data?.experiences ?? data?.items ?? [];
  const experiences = (Array.isArray(experiencesRaw) ? experiencesRaw : []).map((raw: any) => {
    const title = topicText(raw?.title);
    const sourcesRaw = raw?.sources ?? raw?.basis ?? raw?.evidence ?? [];
    const sources = (Array.isArray(sourcesRaw) ? sourcesRaw : [])
      .map((source: any) => {
        const type = source?.type ?? source?.kind;
        if (type !== 'attempt' && type !== 'capture') return null;
        return {
          sourceKey: String(source?.sourceKey ?? ''),
          type,
          id: String(source?.id ?? ''),
          captureId: String(source?.captureId ?? source?.id ?? ''),
          title: topicText(source?.title),
          text: topicText(source?.text ?? source?.rawText),
          resultText: typeof source?.resultText === 'string' ? source.resultText : null,
          outcome: source?.outcome ?? null,
          state: source?.state ?? null,
          observedAt: topicNullableNumber(source?.observedAt),
          archived: Boolean(source?.archived),
          deleted: Boolean(source?.deleted === true || source?.exists === false),
          originLabel:
            typeof source?.originLabel === 'string'
              ? source.originLabel
              : `来自经验《${title || '未命名经验'}》的直接依据`,
          openHref:
            typeof source?.openHref === 'string'
              ? source.openHref
              : type === 'capture'
                ? `/capture/${source?.captureId ?? source?.id ?? ''}`
                : `/attempt/${source?.id ?? ''}`,
        };
      })
      .filter((source: any): source is NonNullable<typeof source> => Boolean(source));
    return {
      id: String(raw?.id ?? raw?.experienceId ?? ''),
      title: title || '（未命名经验）',
      summary: topicText(raw?.summary),
      needsRevision: Boolean(raw?.needsRevision),
      hasPracticeResult: Boolean(raw?.hasPracticeResult),
      sourceCount: topicNumber(raw?.sourceCount, sources.length),
      derivationBy: raw?.derivationBy === 'model' || raw?.derivationBy === 'user' ? raw.derivationBy : null,
      selectableSourceKeys: Array.isArray(raw?.selectableSourceKeys)
        ? raw.selectableSourceKeys.filter((key: unknown) => typeof key === 'string')
        : sources.map((source: any) => source.sourceKey).filter((key: string) => Boolean(key)),
      sources,
    };
  });
  return {
    topic: { id: topicId, name: topicText(data?.topic?.name) || '这个主题' },
    experiences,
  };
}

// ---------- 主题 Markdown 导出：预览/下载适配 ----------

const TOPIC_EXPORT_LIMIT_KEYS: TopicExportLimitKey[] = ['files', 'attempts', 'bytes'];

function normalizeTopicExportPreview(data: any): TopicExportPreview {
  const raw = data?.preview ?? data ?? {};
  const topicRaw = raw?.topic ?? {};
  const scopeRaw = raw?.scope ?? {};
  const countsRaw = scopeRaw?.counts ?? {};
  const archivedRaw = scopeRaw?.archived ?? {};
  const omittedRaw = scopeRaw?.omittedRelations ?? {};
  const omittedByType = omittedRaw?.byType ?? {};
  const limitsRaw = scopeRaw?.limits ?? {};

  const filesRaw = Array.isArray(scopeRaw?.files) ? scopeRaw.files : [];
  const files: TopicExportFileEntry[] = filesRaw
    .map((file: any) => ({
      path: topicText(file?.path),
      entityType: (typeof file?.entityType === 'string'
        ? file.entityType
        : 'thought') as TopicExportEntityType,
      entityId:
        file?.entityId == null || file.entityId === ''
          ? null
          : String(file.entityId),
      title: topicText(file?.title),
      archived: Boolean(file?.archived),
      basis: Boolean(file?.basis),
      revision: topicNullableNumber(file?.revision),
    }))
    .filter((file: TopicExportFileEntry) => Boolean(file.path));

  const basisRaw = Array.isArray(scopeRaw?.basisCandidates)
    ? scopeRaw.basisCandidates
    : [];
  const basisCandidates: TopicExportBasisCandidate[] = basisRaw
    .map((candidate: any) => {
      const deleted = Boolean(candidate?.deleted);
      return {
        sourceKey: String(candidate?.sourceKey ?? ''),
        entityType: (candidate?.entityType === 'thought'
          ? 'thought'
          : 'attempt') as 'thought' | 'attempt',
        entityId: String(candidate?.entityId ?? ''),
        title:
          topicText(candidate?.title) || (deleted ? '来源已删除' : '（未命名记录）'),
        summary: topicText(candidate?.summary),
        sourceExperienceId: String(candidate?.sourceExperienceId ?? ''),
        sourceExperienceTitle: topicText(candidate?.sourceExperienceTitle),
        referencedBy: Array.isArray(candidate?.referencedBy)
          ? candidate.referencedBy.filter(
              (title: unknown): title is string => typeof title === 'string'
            )
          : [],
        deleted,
        selectable: candidate?.selectable !== false && !deleted,
        reason: topicText(candidate?.reason),
      };
    })
    .filter((candidate: TopicExportBasisCandidate) => Boolean(candidate.sourceKey));

  const exceeded = Array.isArray(limitsRaw?.exceeded)
    ? limitsRaw.exceeded.filter((key: unknown): key is TopicExportLimitKey =>
        TOPIC_EXPORT_LIMIT_KEYS.includes(key as TopicExportLimitKey)
      )
    : [];
  const canExport =
    typeof raw?.canExport === 'boolean'
      ? raw.canExport
      : exceeded.length === 0;

  return {
    topic: {
      id: String(topicRaw?.id ?? ''),
      title: topicText(topicRaw?.title ?? topicRaw?.name),
      revision: topicNumber(topicRaw?.revision, 1),
      archived: Boolean(topicRaw?.archived),
      archivedAt: topicNullableNumber(topicRaw?.archivedAt),
      createdAt: topicNumber(topicRaw?.createdAt),
      updatedAt: topicNumber(topicRaw?.updatedAt, topicNumber(topicRaw?.createdAt)),
    },
    scope: {
      includeArchived: scopeRaw?.includeArchived !== false,
      includeBasisKeys: Array.isArray(scopeRaw?.includeBasisKeys)
        ? scopeRaw.includeBasisKeys.filter(
            (key: unknown): key is string => typeof key === 'string'
          )
        : [],
      counts: {
        thoughts: topicNumber(countsRaw?.thoughts),
        experiences: topicNumber(countsRaw?.experiences),
        attempts: topicNumber(countsRaw?.attempts),
        basisThoughts: topicNumber(countsRaw?.basisThoughts),
        basisExperiences: topicNumber(countsRaw?.basisExperiences),
        basisAttempts: topicNumber(countsRaw?.basisAttempts),
        files: topicNumber(countsRaw?.files, files.length),
        manualLinks: topicNumber(countsRaw?.manualLinks),
        attemptReferences: topicNumber(countsRaw?.attemptReferences),
        experienceSources: topicNumber(countsRaw?.experienceSources),
        experienceAdoptions: topicNumber(countsRaw?.experienceAdoptions),
      },
      archived: {
        members: topicNumber(archivedRaw?.members),
        thoughts: topicNumber(archivedRaw?.thoughts),
        experiences: topicNumber(archivedRaw?.experiences),
      },
      files,
      basisCandidates,
      omittedRelations: {
        total: topicNumber(omittedRaw?.total),
        byType: {
          manualLink: topicNumber(omittedByType?.manualLink),
          attemptReference: topicNumber(omittedByType?.attemptReference),
          experienceSource: topicNumber(omittedByType?.experienceSource),
          experienceAdoption: topicNumber(omittedByType?.experienceAdoption),
        },
      },
      estimatedBytes: topicNumber(scopeRaw?.estimatedBytes),
      limits: {
        maxFiles: topicNumber(limitsRaw?.maxFiles, 2000),
        maxAttempts: topicNumber(limitsRaw?.maxAttempts, 2000),
        maxBytes: topicNumber(limitsRaw?.maxBytes, 20 * 1024 * 1024),
        maxBasisKeys: topicNumber(limitsRaw?.maxBasisKeys, 200),
        exceeded,
      },
      warnings: Array.isArray(scopeRaw?.warnings)
        ? scopeRaw.warnings.filter(
            (warning: unknown): warning is string => typeof warning === 'string'
          )
        : [],
    },
    scopeHash: typeof raw?.scopeHash === 'string' ? raw.scopeHash : '',
    canExport,
  };
}

function safeDownloadFilename(value: string): string {
  const base = value.split(/[\\/]/).pop() ?? '';
  return base.replace(/[\u0000-\u001f\u007f]/g, '').trim();
}

function topicExportFilename(disposition: string, topicId: string): string {
  const encoded = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(disposition);
  if (encoded?.[1]) {
    try {
      const decoded = safeDownloadFilename(decodeURIComponent(encoded[1].trim()));
      if (decoded) return decoded;
    } catch {
      // 非法编码时回退到普通 filename 或本地兜底名。
    }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(disposition);
  const plainName = safeDownloadFilename(plain?.[1] ?? plain?.[2] ?? '');
  if (plainName) return plainName;
  return `shinian-topic-${topicId}-${exportStamp()}.zip`;
}

export const api = {
  async createAccount(username: string, password: string) {
    return request<{ ok: true; accountId: string; username: string }>('/session/create', {
      method: 'POST',
      body: JSON.stringify({ username, password }),
    });
  },

  async checkSession() {
    return request<{ ok: true; accountId: string; username: string }>('/session/check');
  },

  async destroySession() {
    return request<{ ok: true }>('/session/destroy', { method: 'POST' });
  },

  // 念头
  async listCaptures(archived = false, q?: string) {
    const params = new URLSearchParams();
    if (archived) params.set('archived', '1');
    if (q) params.set('q', q);
    const qs = params.toString();
    return request<{ captures: Capture[] }>(`/captures${qs ? `?${qs}` : ''}`);
  },

  async createCapture(rawText: string) {
    return request<{ capture: Capture }>('/captures', {
      method: 'POST',
      body: JSON.stringify({ rawText }),
    });
  },

  async getCapture(id: string) {
    return request<{ capture: Capture }>(`/captures/${id}`);
  },

  // 知识网络（只读投影）
  async getGraph(includeArchived = false, limit?: number) {
    const params = new URLSearchParams();
    if (includeArchived) params.set('archived', '1');
    if (limit !== undefined && Number.isFinite(limit)) {
      params.set('limit', String(Math.max(20, Math.min(600, Math.round(limit)))));
    }
    const qs = params.toString();
    return request<GraphResponse>(`/graph${qs ? `?${qs}` : ''}`);
  },

  async searchGraph(
    query: string,
    options: { archived?: boolean; types?: GraphNodeType[]; limit?: number } = {}
  ) {
    const params = new URLSearchParams({ q: query });
    if (options.archived) params.set('archived', '1');
    if (options.types?.length) params.set('types', options.types.join(','));
    if (options.limit) params.set('limit', String(options.limit));
    return request<GraphSearchResponse>(`/graph/search?${params.toString()}`);
  },

  async focusGraph(nodeId: string, includeArchived = false, depth: 1 | 2 = 1) {
    const params = new URLSearchParams({ node: nodeId, depth: String(depth) });
    if (includeArchived) params.set('archived', '1');
    return request<GraphResponse>(`/graph/focus?${params.toString()}`);
  },

  async updateCapture(id: string, rawText: string, revision: number) {
    return request<{ capture: Capture }>(`/captures/${id}`, {
      method: 'PATCH',
      body: JSON.stringify({ rawText, revision }),
    });
  },

  async archiveCapture(id: string) {
    return request<{ capture: Capture }>(`/captures/${id}/archive`, { method: 'POST' });
  },

  async restoreCapture(id: string) {
    return request<{ capture: Capture }>(`/captures/${id}/restore`, { method: 'POST' });
  },

  async deletePreview(id: string) {
    return request<DeletePreview>(`/captures/${id}/delete-preview`);
  },

  async deleteCapture(id: string) {
    return request<{
      ok: true;
      deletedAttempts: number;
      deletedReferences: number;
      deletedGenerations?: number;
      deletedSchedules?: number;
    }>(`/captures/${id}`, { method: 'DELETE' });
  },

  // AI 设置
  async getAiSettings() {
    return request<AiSettings>('/settings/ai');
  },

  async getAiModels() {
    return request<AiModelsResponse>('/settings/ai/models');
  },

  async discoverAiModels(input: { baseUrl: string; apiKey?: string; allowLocal?: boolean }) {
    return request<DiscoverAiModelsResponse>('/settings/ai/discover', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async assistCapture(input: {
    message: string;
    history?: Array<{ role: 'user' | 'assistant'; text: string; provenance?: string }>;
    useMemory?: boolean;
  }) {
    return request<AssistCaptureResponse>('/ai/assist-capture', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async assistCaptureStream(
    input: {
      message: string;
      history?: Array<{ role: 'user' | 'assistant'; text: string; provenance?: string }>;
      useMemory?: boolean;
    },
    callbacks: {
      onStart?: (info: { modelId: string; configName: string }) => void;
      onDelta?: (delta: string, accumulated: string) => void;
    },
    signal?: AbortSignal
  ): Promise<AssistCaptureResponse> {
    if (STANDALONE_MODE) {
      return request<AssistCaptureResponse>('/ai/assist-capture/stream', {
        method: 'POST',
        body: JSON.stringify(input),
        signal,
      });
    }
    const res = await fetch(`${API_BASE}/ai/assist-capture/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal,
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new ApiError(res.status, body);
    }
    if (!res.body) {
      throw new ApiError(502, { error: 'empty_stream', message: '服务端未返回响应流。' });
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let accumulated = '';
    let finalResult: AssistCaptureResponse | null = null;

    const handleFrame = (frame: string) => {
      if (!frame.trim()) return;
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const line of frame.split('\n')) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length === 0) return;
      let payload: any;
      try {
        payload = JSON.parse(dataLines.join('\n'));
      } catch {
        return;
      }
      if (eventName === 'start') {
        callbacks.onStart?.({ modelId: payload.modelId ?? '', configName: payload.configName ?? '' });
      } else if (eventName === 'delta' && typeof payload.text === 'string') {
        accumulated += payload.text;
        callbacks.onDelta?.(payload.text, accumulated);
      } else if (eventName === 'done') {
        finalResult = payload as AssistCaptureResponse;
      } else if (eventName === 'error') {
        throw new ApiError(502, payload);
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (value) {
        buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
        let splitIdx: number;
        while ((splitIdx = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + 2);
          handleFrame(frame);
        }
      }
      if (done) {
        buffer += decoder.decode().replace(/\r\n/g, '\n');
        if (buffer.trim()) handleFrame(buffer);
        break;
      }
    }

    if (!finalResult) {
      throw new ApiError(502, { error: 'incomplete_stream', message: '流式回复尚未完成即已中断。' });
    }
    return finalResult;
  },

  async saveAiSettings(input: SaveAiSettingsInput) {
    return request<AiSettings>('/settings/ai', {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  },

  async deleteAiSettings() {
    return request<{ ok: true }>('/settings/ai', { method: 'DELETE' });
  },

  async testAiSettings() {
    return request<{ test: AiTestResult; config: AiConfig }>('/settings/ai/test', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  // 参考旧经验：候选与预览
  async getExperienceCandidates(captureId: string, q?: string, limit = 12) {
    const params = new URLSearchParams();
    if (q && q.trim()) params.set('q', q.trim());
    params.set('limit', String(limit));
    return request<ExperienceCandidatesResponse>(
      `/captures/${captureId}/experience-candidates?${params.toString()}`
    );
  },

  async previewExperience(
    captureId: string,
    input: { captureRevision: number; constraint?: string; sourceAttemptIds: string[] }
  ) {
    return request<ExperiencePreview>(`/captures/${captureId}/experience/preview`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  // AI 建议生成：202 立即返回，前端轮询
  async createSuggestion(
    captureId: string,
    input: {
      captureRevision: number;
      constraint?: string;
      operationId: string;
      sourceAttemptIds?: string[];
      contextToken?: string;
    }
  ) {
    return request<{ generation: AiGeneration; replayed: boolean }>(
      `/captures/${captureId}/suggestions`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  async getGeneration(id: string) {
    return request<{ generation: AiGeneration }>(`/generations/${id}`);
  },

  async getLatestSuggestion(captureId: string) {
    return request<{ generation: AiGeneration | null }>(
      `/captures/${captureId}/suggestions/latest`
    );
  },

  async cancelGeneration(id: string) {
    return request<{ generation: AiGeneration }>(`/generations/${id}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async dismissGeneration(id: string) {
    return request<{ generation: AiGeneration }>(`/generations/${id}/dismiss`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async acceptGeneration(id: string, input: { step: string; operationId: string }) {
    return request<{ attempt: Attempt; generation: AiGeneration; replayed?: boolean }>(
      `/generations/${id}/accept`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  // 尝试
  async createAttempt(captureId: string, input: CreateAttemptInput) {
    return request<{ attempt: Attempt; replayed?: boolean }>(`/captures/${captureId}/attempts`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async listAttempts(captureId: string) {
    return request<{ attempts: Attempt[] }>(`/captures/${captureId}/attempts`);
  },

  async listRecentAttempts(limit = 6) {
    return request<{ attempts: RecentAttempt[] }>(
      `/attempts/recent?limit=${encodeURIComponent(String(limit))}`
    );
  },

  async getAttempt(id: string) {
    return request<{
      attempt: Attempt;
      capture: Capture | null;
      experienceRef?: ExperienceAttemptRef | null;
    }>(`/attempts/${id}`);
  },

  async updateAttempt(
    id: string,
    patch: {
      state?: string;
      resultText?: string | null;
      outcome?: string | null;
      sourceUrl?: string | null;
      observedAt?: number | null;
      revision: number;
      /** 尝试改为 done/cancelled 时如何处理未来安排 */
      futureScheduleAction?: FutureScheduleAction;
    }
  ) {
    return request<{
      attempt: Attempt;
      cancelledScheduleCount?: number;
    }>(`/attempts/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async getAttemptDeletePreview(id: string) {
    return request<AttemptDeletePreview>(`/attempts/${id}/delete-preview`);
  },

  async deleteAttempt(id: string) {
    return request<{ ok: true; deletedReferences: number; deletedSchedules?: number }>(
      `/attempts/${id}`,
      { method: 'DELETE' }
    );
  },

  // 日程安排（docs/schedule-api-contract.md）
  async listSchedules(params: { from: string; to: string; timezone: string }) {
    const q = new URLSearchParams({
      from: params.from,
      to: params.to,
      timezone: params.timezone,
    });
    return request<ScheduleRangeResponse>(`/schedules?${q.toString()}`);
  },

  async listAttemptSchedules(attemptId: string) {
    return request<AttemptSchedulesResponse>(`/attempts/${attemptId}/schedules`);
  },

  async createSchedule(attemptId: string, input: CreateScheduleInput) {
    return request<ScheduleCreateResponse>(`/attempts/${attemptId}/schedules`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async updateSchedule(id: string, input: UpdateScheduleInput) {
    return request<ScheduleUpdateResponse>(`/schedules/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  async cancelSchedule(id: string, revision: number) {
    return request<ScheduleCancelResponse>(`/schedules/${id}/cancel`, {
      method: 'POST',
      body: JSON.stringify({ revision }),
    });
  },

  // 引用
  async createReference(
    fromId: string,
    input: { toId: string; note?: string; operationId: string }
  ) {
    return request<{ reference: AttemptReference; replayed?: boolean }>(
      `/attempts/${fromId}/references`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  async listReferences(attemptId: string) {
    return request<{ fromRefs: ReferenceFrom[]; toRefs: ReferenceTo[] }>(
      `/attempts/${attemptId}/references`
    );
  },

  async deleteReference(id: string) {
    return request<{ ok: true }>(`/attempt_references/${id}`, { method: 'DELETE' });
  },

  // 念头关联（有方向的链接 + 反链）
  async listCaptureLinks(captureId: string) {
    return request<CaptureLinksResponse>(`/captures/${captureId}/links`);
  },

  async searchCaptureLinkCandidates(captureId: string, query = '', limit = 12) {
    const params = new URLSearchParams({ excludeId: captureId, limit: String(limit) });
    if (query.trim()) params.set('q', query.trim());
    return request<CaptureLinkCandidatesResponse>(
      `/capture-links/candidates?${params.toString()}`
    );
  },

  async createCaptureLink(
    captureId: string,
    input: { toCaptureId: string; note?: string | null; operationId: string }
  ) {
    return request<{ link: CaptureLinkItem; replayed?: boolean }>(`/captures/${captureId}/links`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async deleteCaptureLink(linkId: string) {
    return request<{ ok: true; deletedId: string }>(`/capture_links/${linkId}`, {
      method: 'DELETE',
    });
  },

  // 念头详情里的尝试引用汇总
  async listCaptureReferences(captureId: string) {
    return request<CaptureReferencesResponse>(`/captures/${captureId}/references`);
  },

  // 事件展示栏：按最近时间返回念头/尝试/结果/引用/AI 动态
  async listActivity(params: { type?: string; limit?: number } = {}) {
    const q = new URLSearchParams();
    if (params.type && params.type !== 'all') q.set('type', params.type);
    if (params.limit) q.set('limit', String(params.limit));
    const qs = q.toString();
    return request<ActivityResponse>(`/activity${qs ? `?${qs}` : ''}`);
  },

  // 阶段回顾：范围与实际记录、预览确认、生成/轮询/取消、保存与列表
  async getReviewRange(input: ReviewRangeInput) {
    const q = new URLSearchParams({
      from: String(input.from),
      to: String(input.to),
      timezone: input.timezone,
      preset: input.preset,
    });
    return request<ReviewRangeResponse>(`/review/range?${q.toString()}`);
  },

  async getReviewDaily(input: ReviewRangeInput) {
    const q = new URLSearchParams({
      from: String(input.from),
      to: String(input.to),
      timezone: input.timezone,
      preset: input.preset,
    });
    return request<ReviewDailyResponse>(`/review/daily?${q.toString()}`);
  },

  async previewReview(input: ReviewPreviewInput) {
    return request<ReviewPreviewResponse>('/review/preview', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async createReview(input: CreateReviewInput) {
    return request<{ review: ReviewPublic; replayed: boolean }>('/reviews', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async getReview(id: string) {
    return request<{ review: ReviewPublic }>(`/reviews/${encodeURIComponent(id)}`);
  },

  async listSavedReviews(limit = 50) {
    return request<{ total: number; reviews: ReviewListItem[] }>(
      `/reviews?limit=${encodeURIComponent(String(limit))}`
    );
  },

  async saveReview(id: string, input: { operationId?: string } = {}) {
    return request<{ review: ReviewPublic; replayed: boolean }>(
      `/reviews/${encodeURIComponent(id)}/save`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  async cancelReview(id: string) {
    return request<{ review: ReviewPublic }>(`/reviews/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  // 问我的记录（docs/ask-api-contract.md）
  async searchAskCandidates(params: AskSearchParams) {
    const q = new URLSearchParams({ question: params.question });
    if (params.keywords !== undefined) q.set('keywords', params.keywords);
    if (params.from != null) q.set('from', String(params.from));
    if (params.to != null) q.set('to', String(params.to));
    if (params.limit != null) q.set('limit', String(params.limit));
    for (const term of params.expandedKeywords ?? []) {
      if (term.trim()) q.append('expanded', term.trim());
    }
    return request<AskSearchResponse>(`/ask/candidates?${q.toString()}`);
  },

  async suggestAskKeywords(
    input: AskKeywordSuggestInput,
    options: { signal?: AbortSignal } = {}
  ) {
    return request<AskKeywordSuggestionsResponse>('/ask/keyword-suggestions', {
      method: 'POST',
      body: JSON.stringify(input),
      signal: options.signal,
    });
  },

  async previewAsk(input: AskPreviewInput) {
    return request<AskPreviewResponse>('/ask/preview', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async createAskQuery(input: CreateAskQueryInput) {
    return request<{ query: AskPublic; replayed: boolean }>('/ask/queries', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async getAskQuery(id: string) {
    return request<{ query: AskPublic }>(`/ask/queries/${encodeURIComponent(id)}`);
  },

  async listAskQueries(limit = 10) {
    return request<{ queries: AskListItem[] }>(
      `/ask/queries?limit=${encodeURIComponent(String(limit))}`
    );
  },

  async cancelAskQuery(id: string) {
    return request<{ query: AskPublic }>(`/ask/queries/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  // 回顾后的下一步行动（复用 attempts；docs/next-action-api-contract.md）
  async getNextActionPreview(reviewId: string, experienceIndex: number) {
    const query = new URLSearchParams({ experienceIndex: String(experienceIndex) });
    return request<NextActionPreview>(
      `/reviews/${encodeURIComponent(reviewId)}/next-action-preview?${query.toString()}`
    );
  },

  async createNextAction(reviewId: string, input: CreateNextActionInput) {
    return request<{ nextAction: NextAction; replayed: boolean }>(
      `/reviews/${encodeURIComponent(reviewId)}/next-actions`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  async getNextAction(id: string) {
    return request<{ action: NextAction }>(`/next-actions/${encodeURIComponent(id)}`);
  },

  async listReviewNextActions(reviewId: string) {
    return request<{ actions: NextAction[] }>(
      `/reviews/${encodeURIComponent(reviewId)}/next-actions`
    );
  },

  async listCaptureNextActions(captureId: string) {
    return request<{ actions: NextAction[] }>(
      `/captures/${encodeURIComponent(captureId)}/next-actions`
    );
  },

  async updateNextAction(id: string, input: UpdateNextActionInput) {
    // 契约读取接口用 action；创建接口用 nextAction。这里兼容两种返回键。
    return request<{ action?: NextAction; nextAction?: NextAction }>(
      `/next-actions/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(input) }
    );
  },

  // 导出：返回文件 blob 与服务端建议的文件名
  async exportData() {
    if (STANDALONE_MODE) {
      const { localExport } = await import('./standalone');
      return localExport();
    }
    const res = await fetch(`${API_BASE}/export`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'same-origin',
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new ApiError(res.status, body);
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition') ?? '';
    const match = /filename="?([^";]+)"?/i.exec(disposition);
    return { blob, filename: match?.[1] ?? `shinian-export-${exportStamp()}.json` };
  },

  async exportMarkdownVault(): Promise<{ blob: Blob; filename: string; fileCount: number | null }> {
    if (STANDALONE_MODE) {
      throw new ApiError(409, {
        error: 'standalone_unsupported',
        message: '线上体验版暂不支持全库 Markdown ZIP 导出，请在桌面版或本地服务使用。',
      });
    }
    const res = await fetch(`${API_BASE}/export/markdown-vault`, {
      method: 'GET',
      headers: { Accept: 'application/zip' },
      credentials: 'same-origin',
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new ApiError(res.status, body);
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition') ?? '';
    const match = /filename="?([^";]+)"?/i.exec(disposition);
    const rawCount = res.headers.get('X-Shinian-Export-Files');
    const parsedCount = rawCount ? Number(rawCount) : NaN;
    return {
      blob,
      filename: match?.[1] ?? `shinian-markdown-vault-${exportStamp()}.zip`,
      fileCount: Number.isFinite(parsedCount) ? parsedCount : null,
    };
  },

  async getSampleSeedStatus(): Promise<{
    version: 'v1';
    installed: boolean;
    counts: {
      topics: number;
      thoughts: number;
      experiences: number;
      attempts: number;
      diaries: number;
      memories: number;
      plans: number;
      schedules: number;
    };
    totalRecords: number;
  }> {
    if (STANDALONE_MODE) {
      return {
        version: 'v1',
        installed: false,
        counts: { topics: 0, thoughts: 0, experiences: 0, attempts: 0, diaries: 0, memories: 0, plans: 0, schedules: 0 },
        totalRecords: 0,
      };
    }
    return request('/workspace/sample-seed');
  },

  async installSampleSeed(timezone?: string): Promise<{
    alreadyInstalled: boolean;
    insertedCount: number;
    status: {
      version: 'v1';
      installed: boolean;
      counts: {
        topics: number;
        thoughts: number;
        experiences: number;
        attempts: number;
        diaries: number;
        memories: number;
        plans: number;
        schedules: number;
      };
      totalRecords: number;
    };
  }> {
    return request('/workspace/sample-seed', {
      method: 'POST',
      body: JSON.stringify(timezone ? { timezone } : {}),
    });
  },

  async clearSampleSeed(): Promise<{
    cleared: true;
    deletedCount: number;
    status: {
      version: 'v1';
      installed: boolean;
      counts: {
        topics: number;
        thoughts: number;
        experiences: number;
        attempts: number;
        diaries: number;
        memories: number;
        plans: number;
        schedules: number;
      };
      totalRecords: number;
    };
  }> {
    return request('/workspace/sample-seed', { method: 'DELETE' });
  },

  // 全文搜索（SQLite FTS5，支持全部 8 类资产与多词检索）
  async search(q: string, opts?: { types?: FtsEntityType[]; limit?: number }) {
    const sp = new URLSearchParams();
    sp.set('q', q);
    if (opts?.types && opts.types.length > 0) sp.set('types', opts.types.join(','));
    if (opts?.limit && opts.limit > 0) sp.set('limit', String(opts.limit));
    return request<SearchResponse>(`/search?${sp.toString()}`);
  },

  async getSearchStats() {
    return request<FtsIndexStats>('/search/stats');
  },

  async rebuildSearchIndex() {
    return request<FtsIndexStats>('/search/rebuild', { method: 'POST', body: '{}' });
  },

  // 研究一下（GitHub 开源项目调研）
  async getGithubSettings() {
    return request<{
      configured: boolean;
      hasToken: boolean;
      tokenFingerprint: string | null;
      updatedAt: number | null;
      apiBase: string;
      note: string;
    }>('/settings/github');
  },

  async saveGithubToken(token: string) {
    return request<{
      configured: boolean;
      hasToken: boolean;
      tokenFingerprint: string | null;
      updatedAt: number | null;
      apiBase: string;
      note: string;
      changed: boolean;
    }>('/settings/github', { method: 'PUT', body: JSON.stringify({ token }) });
  },

  async deleteGithubToken() {
    return request<{ ok: true; configured: boolean; hasToken: boolean }>('/settings/github', {
      method: 'DELETE',
    });
  },

  async testGithubToken() {
    return request<{
      ok: true;
      login: string;
      scopes: string | null;
      rate: { limit: number | null; remaining: number | null; resetAt: number | null };
      apiBase: string;
    }>('/settings/github/test', { method: 'POST', body: JSON.stringify({}) });
  },

  async previewResearch(
    captureId: string,
    input: {
      captureRevision: number;
      question: string;
      constraints: ResearchConstraints;
      search: ResearchSearchInput;
    }
  ) {
    return request<ResearchPreview>(`/captures/${encodeURIComponent(captureId)}/research/preview`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async createResearch(
    captureId: string,
    input: {
      captureRevision: number;
      question: string;
      constraints: ResearchConstraints;
      search: ResearchSearchInput;
      contextToken: string;
      operationId: string;
    }
  ) {
    return request<{ research: ResearchPublic; replayed: boolean }>(
      `/captures/${encodeURIComponent(captureId)}/research`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  async listCaptureResearch(captureId: string) {
    return request<{
      captureId: string;
      count: { total: number; active: number };
      research: ResearchListItem[];
    }>(`/captures/${encodeURIComponent(captureId)}/research`);
  },

  async listSavedResearch(limit = 20) {
    return request<{ research: ResearchListItem[] }>(
      `/research?limit=${encodeURIComponent(String(limit))}`
    );
  },

  async getResearch(id: string) {
    return request<{
      research: ResearchPublic;
      ai: {
        configured: boolean;
        enabled: boolean;
        config: { id: string; name: string; modelId: string; version: number } | null;
      };
      github: { hasToken: boolean };
    }>(`/research/${encodeURIComponent(id)}`);
  },

  async selectResearchCandidates(id: string, candidateIds: string[]) {
    return request<{ research: ResearchPublic }>(
      `/research/${encodeURIComponent(id)}/select`,
      { method: 'POST', body: JSON.stringify({ candidateIds }) }
    );
  },

  async retryResearch(id: string, action: 'search' | 'fetch' | 'generate', repoIds: string[] = []) {
    return request<{ research: ResearchPublic }>(
      `/research/${encodeURIComponent(id)}/retry`,
      { method: 'POST', body: JSON.stringify({ action, repoIds }) }
    );
  },

  async cancelResearch(id: string) {
    return request<{ research: ResearchPublic }>(`/research/${encodeURIComponent(id)}/cancel`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async saveResearch(id: string) {
    return request<{ savedAt: number; replayed: boolean; research: ResearchPublic }>(
      `/research/${encodeURIComponent(id)}/save`,
      { method: 'POST', body: JSON.stringify({}) }
    );
  },

  async deleteResearch(id: string) {
    return request<{
      ok: true;
      deletedResearchId: string;
      deletedSources: number;
      keptAttempts: number;
    }>(`/research/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async acceptResearchExperiment(
    researchId: string,
    index: number,
    input: {
      title: string;
      description: string | null;
      estimatedMinutes: number | null;
      expectedRevision: number;
      operationId: string;
    }
  ) {
    return request<{ attempt: Attempt; researchId: string; replayed: boolean }>(
      `/research/${encodeURIComponent(researchId)}/experiments/${index}/accept`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  async getAttemptResearch(attemptId: string) {
    return request<{ research: ResearchAttemptDetail | null }>(
      `/attempts/${encodeURIComponent(attemptId)}/research`
    );
  },

  // ---------- 经验笔记 ----------
  async listExperiences(options: { archived?: 'exclude' | 'include' | 'only'; limit?: number; q?: string } = {}) {
    const params = new URLSearchParams();
    if (options.archived) params.set('archived', options.archived);
    if (options.limit) params.set('limit', String(options.limit));
    if (options.q) params.set('q', options.q);
    const qs = params.toString();
    return request<{ experiences: ExperienceListItem[] }>(`/experiences${qs ? `?${qs}` : ''}`);
  },

  async getExperience(id: string) {
    return request<{ experience: ExperiencePublic }>(`/experiences/${encodeURIComponent(id)}`);
  },

  async createExperience(input: {
    title: string;
    understanding: string;
    conditions: string;
    limitations: string;
    by: 'model' | 'user';
    modelBasis: 'observation' | 'inference' | null;
    originKind: 'ask' | 'attempt' | 'manual';
    originQueryId: string | null;
    originPointIndex: number | null;
    originAttemptId: string | null;
    contextCaptureId: string | null;
    sourceKeys: string[];
    expectedSourceRevision?: number;
    operationId: string;
  }) {
    return request<{ experience: ExperiencePublic; replayed: boolean }>('/experiences', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async updateExperience(
    id: string,
    input: {
      title: string;
      understanding: string;
      conditions: string;
      limitations: string;
      sourceKeys?: string[];
      revision: number;
      operationId?: string;
    }
  ) {
    return request<{ experience: ExperiencePublic; replayed: boolean }>(
      `/experiences/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(input) }
    );
  },

  async getAskExperienceDraft(queryId: string, pointIndex: number) {
    return request<{ draft: ExperienceDraft }>(
      `/ask/queries/${encodeURIComponent(queryId)}/experience-draft?pointIndex=${pointIndex}`
    );
  },

  async getAttemptExperienceDraft(attemptId: string) {
    return request<{ draft: ExperienceDraft }>(
      `/attempts/${encodeURIComponent(attemptId)}/experience-draft`
    );
  },

  async getExperienceSourceCandidates(q: string, excludeExperienceId: string | null) {
    const params = new URLSearchParams();
    if (q) params.set('q', q);
    if (excludeExperienceId) params.set('excludeExperienceId', excludeExperienceId);
    return request<{ candidates: ExperienceDraftSource[] }>(
      `/experiences/source-candidates?${params.toString()}`
    );
  },

  async createAttemptFromExperience(
    experienceId: string,
    input: {
      captureId: string;
      title: string;
      description: string;
      basisSourceKeys: string[];
      experienceRevision: number;
      operationId: string;
    }
  ) {
    return request<{ attempt: Attempt; experienceId: string; replayed: boolean }>(
      `/experiences/${encodeURIComponent(experienceId)}/attempts`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  async getExperienceDeletePreview(id: string) {
    return request<ExperienceDeletePreview>(
      `/experiences/${encodeURIComponent(id)}/delete-preview`
    );
  },

  // ---------- 主题（docs/topic-api-contract.md） ----------
  async listTopics(
    options: {
      archived?: 'exclude' | 'only' | 'include';
      offset?: number;
      limit?: number;
      q?: string;
    } = {}
  ) {
    const params = new URLSearchParams();
    if (options.archived === 'only') params.set('archived', '1');
    else if (options.archived === 'include') params.set('archived', 'all');
    if (options.offset) params.set('offset', String(options.offset));
    if (options.limit) params.set('limit', String(options.limit));
    if (options.q?.trim()) params.set('q', options.q.trim());
    const qs = params.toString();
    const data = await request<any>(`/topics${qs ? `?${qs}` : ''}`);
    return normalizeTopicList(data);
  },

  async createTopic(input: CreateTopicInput) {
    const body: Record<string, unknown> = {
      title: input.name,
      exploringQuestion: input.exploringQuestion ?? null,
      continueNote: input.continueNote ?? null,
      operationId: input.operationId,
    };
    if (input.description !== undefined) body.description = input.description;
    if (input.category !== undefined) body.category = input.category;
    const data = await request<any>('/topics', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return { topic: normalizeTopic(data), replayed: Boolean(data?.replayed) };
  },

  async getTopic(id: string) {
    const data = await request<any>(`/topics/${encodeURIComponent(id)}`);
    return { topic: normalizeTopic(data) };
  },

  async updateTopic(
    id: string,
    input: UpdateTopicInput & { expectedRevision?: number; operationId?: string }
  ) {
    const body: Record<string, unknown> = {
      exploringQuestion: input.exploringQuestion ?? null,
      continueNote: input.continueNote ?? null,
      expectedRevision: input.expectedRevision ?? input.revision,
      operationId: input.operationId,
    };
    if (input.name !== undefined) body.title = input.name;
    if (input.description !== undefined) body.description = input.description;
    if (input.category !== undefined) body.category = input.category;
    const data = await request<any>(`/topics/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
    return { topic: normalizeTopic(data), replayed: Boolean(data?.replayed) };
  },

  async archiveTopic(id: string, expectedRevision: number, operationId?: string) {
    const data = await request<any>(`/topics/${encodeURIComponent(id)}/archive`, {
      method: 'POST',
      body: JSON.stringify({ expectedRevision, operationId }),
    });
    return { topic: normalizeTopic(data) };
  },

  async restoreTopic(id: string, expectedRevision: number, operationId?: string) {
    const data = await request<any>(`/topics/${encodeURIComponent(id)}/restore`, {
      method: 'POST',
      body: JSON.stringify({ expectedRevision, operationId }),
    });
    return { topic: normalizeTopic(data) };
  },

  async getTopicDeletePreview(id: string) {
    const data = await request<any>(`/topics/${encodeURIComponent(id)}/delete-preview`);
    const preview = data?.preview ?? data ?? {};
    const topic = preview.topic ?? {};
    return {
      topicId: String(preview.topicId ?? topic.id ?? preview.id ?? id),
      name:
        topicText(topic.title ?? topic.name ?? preview.name ?? preview.title) || '这个主题',
      memberCount: topicNumber(preview.memberCount ?? topic.memberCount),
      thoughtCount: topicNumber(preview.thoughtCount ?? topic.thoughtCount),
      experienceCount: topicNumber(preview.experienceCount ?? topic.experienceCount),
      attemptCount: topicNumber(preview.attemptCount ?? preview.preserved?.attempts),
      nextAttemptStep:
        typeof preview.nextAttemptStep === 'string'
          ? preview.nextAttemptStep
          : typeof preview.nextAttempt?.step === 'string'
            ? preview.nextAttempt.step
            : null,
    } satisfies TopicDeletePreview;
  },

  async deleteTopic(id: string) {
    return request<{
      ok: true;
      deletedTopicId?: string;
      clearedNextAttempt?: boolean;
    }>(`/topics/${encodeURIComponent(id)}`, { method: 'DELETE' });
  },

  async listTopicMemberCandidates(
    id: string,
    options: { q?: string; type?: 'all' | TopicMemberType; cursor?: string | null; limit?: number } = {}
  ) {
    const params = new URLSearchParams();
    if (options.q?.trim()) params.set('q', options.q.trim());
    if (options.limit) params.set('limit', String(options.limit));
    const qs = params.toString();
    const data = await request<any>(
      `/topics/${encodeURIComponent(id)}/member-candidates${qs ? `?${qs}` : ''}`
    );
    const raw = data?.candidates ?? data?.captures ?? data?.items ?? [];
    const nextCursor =
      typeof data?.nextCursor === 'string'
        ? data.nextCursor
        : typeof data?.next_cursor === 'string'
          ? data.next_cursor
          : null;
    const all = (Array.isArray(raw) ? raw : []).map((item: any) => normalizeTopicCandidate(item));
    const filtered =
      options.type && options.type !== 'all'
        ? all.filter((candidate: any) => candidate.type === options.type)
        : all;
    return {
      query: topicText(data?.query),
      type: options.type ?? 'all',
      total: topicNumber(
        data?.total,
        filtered.length
      ),
      limit: topicNumber(data?.limit, options.limit ?? 20),
      nextCursor,
      candidates: filtered,
    } satisfies TopicMemberCandidatesResponse;
  },

  async addTopicMembers(
    id: string,
    input: { captureIds: string[]; operationId: string }
  ): Promise<AddTopicMembersResponse> {
    const data = await request<any>(`/topics/${encodeURIComponent(id)}/members`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return {
      added: topicNumber(
        data?.added,
        Array.isArray(data?.addedCaptureIds) ? data.addedCaptureIds.length : 0
      ),
      skipped: topicNumber(
        data?.existing ?? data?.skipped,
        Array.isArray(data?.existingCaptureIds)
          ? data.existingCaptureIds.length
          : Array.isArray(data?.skippedIds)
            ? data.skippedIds.length
            : 0
      ),
      topic: data?.topic ? normalizeTopic(data.topic) : null,
    };
  },

  async removeTopicMember(topicId: string, captureId: string) {
    const data = await request<any>(
      `/topics/${encodeURIComponent(topicId)}/members/${encodeURIComponent(captureId)}`,
      { method: 'DELETE' }
    );
    return {
      removed: Boolean(data?.removed ?? true),
      clearedNext: Boolean(data?.clearedNext),
      topic: data?.topic ? normalizeTopic(data.topic) : null,
    };
  },

  async listTopicAttempts(
    id: string,
    options: {
      cursor?: string | null;
      offset?: number;
      limit?: number;
      state?: string;
      attemptState?: string;
    } = {}
  ): Promise<TopicAttemptsResponse> {
    const params = new URLSearchParams();
    if (options.cursor) params.set('cursor', options.cursor);
    if (options.offset) params.set('offset', String(options.offset));
    if (options.limit) params.set('limit', String(options.limit));
    if (options.state) params.set('state', options.state);
    // 兼容旧适配层读取 attemptState；服务端只认 state。
    if (options.attemptState) params.set('attemptState', options.attemptState);
    const qs = params.toString();
    const data = await request<any>(
      `/topics/${encodeURIComponent(id)}/attempts${qs ? `?${qs}` : ''}`
    );
    const raw = data?.attempts ?? data?.items ?? [];
    const nextCursor =
      typeof data?.nextCursor === 'string'
        ? data.nextCursor
        : typeof data?.next_cursor === 'string'
          ? data.next_cursor
          : null;
    return {
      attempts: (Array.isArray(raw) ? raw : []).map((item: any) => normalizeTopicAttempt(item)),
      total: typeof data?.total === 'number' ? data.total : null,
      nextCursor,
      hasMore: Boolean(data?.hasMore ?? data?.has_more ?? nextCursor),
      nextAttemptClearedReason:
        typeof data?.nextAttemptClearedReason === 'string'
          ? data.nextAttemptClearedReason
          : typeof data?.clearedReason === 'string'
            ? data.clearedReason
            : null,
      offset: topicNumber(data?.offset, options.offset ?? 0),
      limit: topicNumber(data?.limit, options.limit ?? 20),
    };
  },

  async setTopicNextAttempt(
    id: string,
    input: {
      attemptId: string | null;
      expectedRevision: number;
      operationId: string;
    }
  ) {
    const path = `/topics/${encodeURIComponent(id)}/next-attempt`;
    let data: any;
    try {
      data = await request<any>(path, { method: 'PUT', body: JSON.stringify(input) });
    } catch (e) {
      // 兼容只实现 POST 的后端；404/405 表示请求未生效，可安全重试。
      if (e instanceof ApiError && (e.status === 404 || e.status === 405)) {
        data = await request<any>(path, { method: 'POST', body: JSON.stringify(input) });
      } else {
        throw e;
      }
    }
    return {
      topic: data?.topic ? normalizeTopic(data.topic) : null,
      nextAttempt: data?.nextAttempt ? normalizeTopicAttempt(data.nextAttempt) : null,
      clearedReason:
        typeof data?.clearedReason === 'string'
          ? data.clearedReason
          : typeof data?.nextAttemptClearedReason === 'string'
            ? data.nextAttemptClearedReason
            : null,
    };
  },

  async getCaptureTopics(captureId: string): Promise<CaptureTopicsResponse> {
    const data = await request<any>(`/captures/${encodeURIComponent(captureId)}/topics`);
    const raw = data?.topics ?? data?.items ?? [];
    return {
      captureId: String(data?.captureId ?? captureId),
      topics: (Array.isArray(raw) ? raw : []).map((item: any) => {
        const archivedAt = topicNullableNumber(item?.archivedAt);
        return {
          id: String(item?.id ?? item?.topicId ?? ''),
          name: topicText(item?.name ?? item?.title),
          archived: archivedAt != null || item?.archived === true,
          archivedAt,
          exploringQuestion:
            typeof item?.exploringQuestion === 'string' ? item.exploringQuestion : null,
        };
      }),
    };
  },

  async addCaptureTopics(
    captureId: string,
    input: { topicIds: string[]; operationId: string }
  ) {
    const data = await request<any>(`/captures/${encodeURIComponent(captureId)}/topics`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return {
      added: topicNumber(data?.added, Array.isArray(data?.addedIds) ? data.addedIds.length : 0),
      skipped: topicNumber(data?.existing ?? data?.skipped, 0),
    };
  },

  async listTopicAskCandidates(
    id: string,
    options: {
      question: string;
      keywords?: string;
      from?: number | null;
      to?: number | null;
      limit?: number;
      expandedKeywords?: string[];
    }
  ): Promise<TopicAskCandidatesResponse> {
    const params = new URLSearchParams({ question: options.question });
    if (options.keywords !== undefined) params.set('keywords', options.keywords);
    if (options.from != null) params.set('from', String(options.from));
    if (options.to != null) params.set('to', String(options.to));
    if (options.limit) params.set('limit', String(options.limit));
    for (const term of options.expandedKeywords ?? []) {
      if (term.trim()) params.append('expanded', term.trim());
    }
    const data = await request<any>(
      `/topics/${encodeURIComponent(id)}/ask-candidates?${params.toString()}`
    );
    return normalizeTopicAskCandidates(data, id, '这个主题');
  },

  async listTopicAskExperiences(id: string, experienceId?: string): Promise<TopicAskExperiencesResponse> {
    const params = new URLSearchParams();
    if (experienceId) params.set('experienceId', experienceId);
    const qs = params.toString();
    const data = await request<any>(
      `/topics/${encodeURIComponent(id)}/ask-experiences${qs ? `?${qs}` : ''}`
    );
    return normalizeTopicAskExperiences(data, id);
  },

  // ---------- 主题 Markdown 导出（docs/topic-export-api-contract.md） ----------
  async previewTopicExport(
    id: string,
    input: TopicExportPreviewInput = {}
  ): Promise<TopicExportPreview> {
    const data = await request<any>(
      `/topics/${encodeURIComponent(id)}/export/preview`,
      {
        method: 'POST',
        body: JSON.stringify({
          includeArchived: input.includeArchived !== false,
          includeBasisKeys: Array.isArray(input.includeBasisKeys)
            ? input.includeBasisKeys
            : [],
        }),
      }
    );
    return normalizeTopicExportPreview(data);
  },

  async downloadTopicExport(
    id: string,
    input: TopicExportDownloadInput
  ): Promise<TopicExportDownloadResult> {
    if (STANDALONE_MODE) {
      throw new ApiError(400, {
        error: 'export_unavailable',
        message: '线上体验版暂不支持 ZIP 导出，请在本地版使用。',
      });
    }
    const res = await fetch(`${API_BASE}/topics/${encodeURIComponent(id)}/export`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/zip',
      },
      credentials: 'same-origin',
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let body: any = {};
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = { error: 'export_failed', message: text.slice(0, 300) };
        }
      }
      throw new ApiError(res.status, body);
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition') ?? '';
    return {
      blob,
      filename: topicExportFilename(disposition, id),
    };
  },

  // ---------- 计划与 AI 规划草案（docs/workspace-api-contract.md） ----------
  async listPlans(
    options: { status?: PlanStatus; topicId?: string; limit?: number; offset?: number } = {}
  ): Promise<WorkspacePage<WorkspacePlan>> {
    const params = new URLSearchParams();
    if (options.status) params.set('status', options.status);
    if (options.topicId) params.set('topicId', options.topicId);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    const qs = params.toString();
    return request<WorkspacePage<WorkspacePlan>>(`/plans${qs ? `?${qs}` : ''}`);
  },

  async getPlan(id: string): Promise<{ plan: WorkspacePlan }> {
    return request<{ plan: WorkspacePlan }>(`/plans/${encodeURIComponent(id)}`);
  },

  async createPlan(input: {
    content: PlanContent;
    topicId?: string | null;
    operationId: string;
  }): Promise<{ plan: WorkspacePlan; replayed: boolean }> {
    return request<{ plan: WorkspacePlan; replayed: boolean }>('/plans', {
      method: 'POST',
      body: JSON.stringify({
        content: sanitizePlanContent(input.content),
        ...(input.topicId !== undefined ? { topicId: input.topicId } : {}),
        operationId: input.operationId,
      }),
    });
  },

  async editPlan(
    id: string,
    input: {
      content?: PlanContent;
      topicId?: string | null;
      revision: number;
      operationId: string;
    }
  ): Promise<{ plan: WorkspacePlan; replayed: boolean }> {
    const body: Record<string, unknown> = {
      revision: input.revision,
      operationId: input.operationId,
    };
    if (input.content !== undefined) body.content = sanitizePlanContent(input.content);
    if (input.topicId !== undefined) body.topicId = input.topicId;
    return request<{ plan: WorkspacePlan; replayed: boolean }>(
      `/plans/${encodeURIComponent(id)}`,
      { method: 'PATCH', body: JSON.stringify(body) }
    );
  },

  async transitionPlan(
    id: string,
    input: { status: PlanStatus; revision: number; operationId: string }
  ): Promise<{ plan: WorkspacePlan; replayed: boolean }> {
    return request<{ plan: WorkspacePlan; replayed: boolean }>(
      `/plans/${encodeURIComponent(id)}/transition`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  async deletePlan(id: string, revision: number): Promise<{ ok: true }> {
    return request<{ ok: true }>(`/plans/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ revision }),
    });
  },

  async listPlanVersions(
    id: string,
    options: { limit?: number; offset?: number } = {}
  ): Promise<WorkspacePage<PlanVersion>> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    const qs = params.toString();
    return request<WorkspacePage<PlanVersion>>(
      `/plans/${encodeURIComponent(id)}/versions${qs ? `?${qs}` : ''}`
    );
  },

  async listPlanSteps(id: string): Promise<{ planId: string; revision: number; steps: PlanStepView[] }> {
    return request<{ planId: string; revision: number; steps: PlanStepView[] }>(
      `/plans/${encodeURIComponent(id)}/steps`
    );
  },

  async decidePlanStep(
    planId: string,
    stepId: string,
    input: {
      decision: 'done' | 'skipped' | 'reopened';
      revision: number;
      operationId: string;
      attemptId?: string;
      note?: string;
    }
  ): Promise<{ step: PlanStepView; replayed: boolean }> {
    return request<{ step: PlanStepView; replayed: boolean }>(
      `/plans/${encodeURIComponent(planId)}/steps/${encodeURIComponent(stepId)}/decision`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  async generatePlanDraft(
    input: {
      prompt: string;
      topicId?: string | null;
      targetPlanId?: string;
      conversationId?: string;
      refs?: string[];
      operationId: string;
      allowClarify?: boolean;
      history?: Array<{ role: 'user' | 'assistant'; text: string; provenance?: string }>;
      promptSource?: 'user' | 'discussion';
    },
    signal?: AbortSignal
  ): Promise<{ draft: PlanDraft | null; questions?: string[] | null; replayed: boolean }> {
    const body: Record<string, unknown> = {
      prompt: input.prompt,
      operationId: input.operationId,
    };
    if (input.topicId !== undefined) body.topicId = input.topicId;
    if (input.targetPlanId) body.targetPlanId = input.targetPlanId;
    if (input.conversationId) body.conversationId = input.conversationId;
    if (input.refs && input.refs.length > 0) body.refs = input.refs;
    if (input.allowClarify !== undefined) body.allowClarify = input.allowClarify;
    if (input.promptSource) body.promptSource = input.promptSource;
    if (input.history && input.history.length > 0) {
      // §4：自动历史与用户 prompt 分开传；未截断时保留服务端签发 HMAC provenance 令牌，
      // 超过 8000 字不得不截断时不带已失效令牌（交由服务端按 unverified 安全处理）。
      body.history = input.history
        .map((h) => {
          const trimmed = h.text.trim();
          const truncated = trimmed.length > 8000;
          const text = truncated ? trimmed.slice(0, 8000) : trimmed;
          const entry: { role: 'user' | 'assistant'; text: string; provenance?: string } = {
            role: h.role,
            text,
          };
          if (!truncated && h.provenance) entry.provenance = h.provenance;
          return entry;
        })
        .filter((h) => h.text.length > 0)
        .slice(-6);
    }
    return request<{ draft: PlanDraft | null; questions?: string[] | null; replayed: boolean }>('/ai/plan-drafts', {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    });
  },

  async listPlanDrafts(
    options: {
      status?: PlanDraftStatus;
      targetPlanId?: string;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<WorkspacePage<PlanDraft>> {
    const params = new URLSearchParams();
    if (options.status) params.set('status', options.status);
    if (options.targetPlanId) params.set('targetPlanId', options.targetPlanId);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    const qs = params.toString();
    return request<WorkspacePage<PlanDraft>>(`/plan-drafts${qs ? `?${qs}` : ''}`);
  },

  async getPlanDraft(id: string): Promise<{ draft: PlanDraft }> {
    return request<{ draft: PlanDraft }>(`/plan-drafts/${encodeURIComponent(id)}`);
  },

  async editPlanDraft(
    id: string,
    input: { content: PlanContent; revision: number }
  ): Promise<{ draft: PlanDraft }> {
    return request<{ draft: PlanDraft }>(`/plan-drafts/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify({
        content: sanitizePlanContent(input.content),
        revision: input.revision,
      }),
    });
  },

  async acceptPlanDraft(
    id: string,
    input: { content: PlanContent; revision: number; operationId: string }
  ): Promise<{ draft: PlanDraft; plan: WorkspacePlan | null; replayed: boolean }> {
    return request<{ draft: PlanDraft; plan: WorkspacePlan | null; replayed: boolean }>(
      `/plan-drafts/${encodeURIComponent(id)}/accept`,
      {
        method: 'POST',
        body: JSON.stringify({
          content: sanitizePlanContent(input.content),
          revision: input.revision,
          operationId: input.operationId,
        }),
      }
    );
  },

  async deferPlanDraft(
    id: string,
    input: { revision: number; operationId: string }
  ): Promise<{ draft: PlanDraft; plan: null; replayed: boolean }> {
    return request<{ draft: PlanDraft; plan: null; replayed: boolean }>(
      `/plan-drafts/${encodeURIComponent(id)}/defer`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  async rejectPlanDraft(
    id: string,
    input: { revision: number; operationId: string }
  ): Promise<{ draft: PlanDraft; plan: null; replayed: boolean }> {
    return request<{ draft: PlanDraft; plan: null; replayed: boolean }>(
      `/plan-drafts/${encodeURIComponent(id)}/reject`,
      { method: 'POST', body: JSON.stringify(input) }
    );
  },

  async deletePlanDraft(id: string, revision: number): Promise<{ ok: true }> {
    return request<{ ok: true }>(`/plan-drafts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ revision }),
    });
  },

  // ---------- 实践记录（工作区独立/计划关联实践） ----------
  async listPractices(
    options: { topicId?: string; planId?: string; limit?: number; offset?: number } = {}
  ): Promise<WorkspacePage<PracticeAttempt>> {
    const params = new URLSearchParams();
    if (options.topicId) params.set('topicId', options.topicId);
    if (options.planId) params.set('planId', options.planId);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    const qs = params.toString();
    return request<WorkspacePage<PracticeAttempt>>(`/attempts${qs ? `?${qs}` : ''}`);
  },

  async createPractice(
    input: CreatePracticeInput
  ): Promise<{ attempt: PracticeAttempt; replayed: boolean }> {
    return request<{ attempt: PracticeAttempt; replayed: boolean }>('/attempts', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async updatePracticeDetails(
    attemptId: string,
    input: UpdatePracticeDetailsInput
  ): Promise<{ attempt: PracticeAttempt }> {
    return request<{ attempt: PracticeAttempt }>(
      `/attempts/${encodeURIComponent(attemptId)}/details`,
      { method: 'PATCH', body: JSON.stringify(input) }
    );
  },

  async generateAttemptExperienceDraft(
    attemptId: string,
    signal?: AbortSignal
  ): Promise<AttemptAiExperienceDraftResponse> {
    return request<AttemptAiExperienceDraftResponse>(
      `/attempts/${encodeURIComponent(attemptId)}/experience-draft`,
      { method: 'POST', body: JSON.stringify({}), signal }
    );
  },

  async listKnowledgeRelations(
    options: {
      node?: string;
      topicId?: string;
      type?: 'related' | 'supports' | 'contradicts' | 'depends_on' | 'contains' | 'references' | 'evidence';
      status?: 'pending' | 'confirmed' | 'rejected';
      from?: number;
      to?: number;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<KnowledgeRelationsResponse> {
    const params = new URLSearchParams();
    if (options.node) params.set('node', options.node);
    if (options.topicId) params.set('topicId', options.topicId);
    if (options.type) params.set('type', options.type);
    if (options.status) params.set('status', options.status);
    if (options.from !== undefined && Number.isFinite(options.from)) {
      params.set('from', String(Math.max(0, Math.floor(options.from))));
    }
    if (options.to !== undefined && Number.isFinite(options.to)) {
      params.set('to', String(Math.max(0, Math.floor(options.to))));
    }
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    const qs = params.toString();
    return request<KnowledgeRelationsResponse>(`/knowledge-relations${qs ? `?${qs}` : ''}`);
  },

  async getKnowledgeRelation(id: string): Promise<{ relation: KnowledgeRelation }> {
    return request<{ relation: KnowledgeRelation }>(`/knowledge-relations/${encodeURIComponent(id)}`);
  },

  async createKnowledgeRelation(input: {
    sourceRef: string;
    targetRef: string;
    type: 'related' | 'supports' | 'contradicts' | 'depends_on';
    basis: string;
  }): Promise<{ relation: KnowledgeRelation }> {
    return request<{ relation: KnowledgeRelation }>('/knowledge-relations', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async updateKnowledgeRelation(
    id: string,
    input: {
      revision: number;
      status?: 'confirmed' | 'rejected';
      type?: 'related' | 'supports' | 'contradicts' | 'depends_on';
      basis?: string;
    }
  ): Promise<{ relation: KnowledgeRelation }> {
    return request<{ relation: KnowledgeRelation }>(`/knowledge-relations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  async suggestKnowledgeRelation(
    input: { sourceRef: string; targetRef: string },
    signal?: AbortSignal
  ): Promise<{ relation: KnowledgeRelation | null }> {
    return request<{ relation: KnowledgeRelation | null }>('/ai/knowledge-relations', {
      method: 'POST',
      body: JSON.stringify(input),
      signal,
    });
  },

  async createTopicFromCapture(
    captureId: string,
    input: {
      title: string;
      operationId: string;
      description?: string;
      category?: string;
      exploringQuestion?: string;
      continueNote?: string;
    }
  ) {
    const data = await request<any>(`/captures/${encodeURIComponent(captureId)}/topic`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
    return { topic: normalizeTopic(data), replayed: Boolean(data?.replayed) };
  },

  // ---------- 工作区 AI 意图判断、统一伙伴与多轮讨论（docs/workspace-api-contract.md & TASK-009A） ----------
  async aiRouteIntent(
    input: {
      input: string;
      mode?: WorkspaceAiIntentMode;
      intent?: CompanionIntent;
      page?: string;
      topicId?: string;
    },
    signal?: AbortSignal
  ): Promise<WorkspaceAiIntentResponse> {
    const body: Record<string, unknown> = {
      input: input.input.trim().slice(0, 4000),
    };
    if (input.mode) body.mode = input.mode;
    if (input.intent) body.intent = input.intent;
    if (input.page?.trim()) body.page = input.page.trim().slice(0, 40);
    if (input.topicId?.trim()) body.topicId = input.topicId.trim().slice(0, 200);
    return request<WorkspaceAiIntentResponse>('/ai/intent', {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    });
  },

  async companionChat(
    input: CompanionChatInput,
    signal?: AbortSignal
  ): Promise<CompanionChatResponse> {
    const body: Record<string, unknown> = {
      input: input.input.trim().slice(0, 4000),
    };
    if (input.intent) body.intent = input.intent;
    if (input.mode) body.mode = input.mode;
    if (input.page?.trim()) body.page = input.page.trim().slice(0, 40);
    if (input.topicId?.trim()) body.topicId = input.topicId.trim().slice(0, 200);
    if (input.planId?.trim()) body.planId = input.planId.trim().slice(0, 200);
    if (input.refs && input.refs.length > 0) body.refs = input.refs.slice(0, 8);
    if (typeof input.useMemory === 'boolean') body.useMemory = input.useMemory;
    if (typeof input.useMcp === 'boolean') body.useMcp = input.useMcp;
    if (typeof input.useWeb === 'boolean') body.useWeb = input.useWeb;
    if (input.conversationId?.trim()) body.conversationId = input.conversationId.trim().slice(0, 200);
    if (input.partnerMode) body.partnerMode = input.partnerMode;
    if (typeof input.resolveHistory === 'boolean') body.resolveHistory = input.resolveHistory;
    if (input.timezone?.trim()) body.timezone = input.timezone.trim().slice(0, 100);
    return request<CompanionChatResponse>('/ai/chat', {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    });
  },

  // ---- DESKTOP-003A：持久化连续对话 ----------------------------------------

  async listConversations(
    query: ConversationListQuery = {},
    signal?: AbortSignal
  ): Promise<ConversationListResponse> {
    const params = new URLSearchParams();
    if (query.status) params.set('status', query.status);
    if (query.topicId) params.set('topicId', query.topicId);
    if (query.q?.trim()) params.set('q', query.q.trim().slice(0, 120));
    if (query.limit) params.set('limit', String(query.limit));
    if (query.offset) params.set('offset', String(query.offset));
    const suffix = params.toString();
    return request<ConversationListResponse>(`/conversations${suffix ? `?${suffix}` : ''}`, { signal });
  },

  async createConversation(
    input: CreateConversationInput = {},
    signal?: AbortSignal
  ): Promise<{ conversation: Conversation }> {
    return request<{ conversation: Conversation }>('/conversations', {
      method: 'POST',
      body: JSON.stringify(input),
      signal,
    });
  },

  async getActiveConversation(
    options: { beforeSeq?: number; limit?: number } = {},
    signal?: AbortSignal
  ): Promise<ActiveConversationResponse> {
    const params = new URLSearchParams();
    if (options.beforeSeq !== undefined) params.set('beforeSeq', String(options.beforeSeq));
    if (options.limit) params.set('limit', String(Math.min(100, Math.max(1, Math.trunc(options.limit)))));
    const suffix = params.toString();
    return request<ActiveConversationResponse>(`/conversations/active${suffix ? `?${suffix}` : ''}`, { signal });
  },

  async setActiveConversation(
    conversationId: string | null,
    signal?: AbortSignal
  ): Promise<{ conversation: Conversation | null }> {
    return request<{ conversation: Conversation | null }>('/conversations/active', {
      method: 'PUT',
      body: JSON.stringify({ conversationId }),
      signal,
    });
  },

  async getConversationStatus(id: string, signal?: AbortSignal): Promise<ConversationStatusSnapshot> {
    return request<ConversationStatusSnapshot>(`/conversations/${encodeURIComponent(id)}/status`, { signal });
  },

  async getConversation(
    id: string,
    options: { beforeSeq?: number; limit?: number } = {},
    signal?: AbortSignal
  ): Promise<ConversationDetailResponse> {
    const params = new URLSearchParams();
    if (options.beforeSeq !== undefined) params.set('beforeSeq', String(options.beforeSeq));
    if (options.limit) params.set('limit', String(Math.min(100, Math.max(1, Math.trunc(options.limit)))));
    const suffix = params.toString();
    return request<ConversationDetailResponse>(
      `/conversations/${encodeURIComponent(id)}${suffix ? `?${suffix}` : ''}`,
      { signal }
    );
  },

  async listConversationMessages(
    id: string,
    options: { beforeSeq?: number; afterSeq?: number; limit?: number; offset?: number } = {},
    signal?: AbortSignal
  ): Promise<ConversationMessagePage> {
    const params = new URLSearchParams();
    if (options.beforeSeq !== undefined) params.set('beforeSeq', String(options.beforeSeq));
    if (options.afterSeq !== undefined) params.set('afterSeq', String(options.afterSeq));
    if (options.limit) params.set('limit', String(Math.min(100, Math.max(1, Math.trunc(options.limit)))));
    if (options.offset) params.set('offset', String(options.offset));
    const suffix = params.toString();
    return request<ConversationMessagePage>(
      `/conversations/${encodeURIComponent(id)}/messages${suffix ? `?${suffix}` : ''}`,
      { signal }
    );
  },

  /** 改名 / 关联主题 / 切换伙伴模式 / 归档。全部需要真实 revision（乐观锁）。 */
  async updateConversation(
    id: string,
    input: UpdateConversationInput,
    signal?: AbortSignal
  ): Promise<{ conversation: Conversation }> {
    return request<{ conversation: Conversation }>(`/conversations/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
      signal,
    });
  },

  async deleteConversation(id: string, revision: number, signal?: AbortSignal): Promise<{ ok: true }> {
    return request<{ ok: true }>(`/conversations/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ revision }),
      signal,
    });
  },

  /** 发送一条消息：用户原话与助手回答都由服务端落库，返回两侧完整消息。 */
  async sendConversationMessage(
    id: string,
    input: CompanionChatInput,
    signal?: AbortSignal
  ): Promise<ConversationTurnResponse> {
    const body: Record<string, unknown> = { input: input.input.trim().slice(0, 4000) };
    if (input.intent) body.intent = input.intent;
    if (input.mode) body.mode = input.mode;
    if (input.page?.trim()) body.page = input.page.trim().slice(0, 40);
    if (input.topicId?.trim()) body.topicId = input.topicId.trim().slice(0, 200);
    if (input.planId?.trim()) body.planId = input.planId.trim().slice(0, 200);
    if (input.refs && input.refs.length > 0) body.refs = input.refs.slice(0, 8);
    if (typeof input.useMemory === 'boolean') body.useMemory = input.useMemory;
    if (typeof input.useMcp === 'boolean') body.useMcp = input.useMcp;
    if (typeof input.useWeb === 'boolean') body.useWeb = input.useWeb;
    if (input.partnerMode) body.partnerMode = input.partnerMode;
    if (typeof input.resolveHistory === 'boolean') body.resolveHistory = input.resolveHistory;
    if (input.operationId?.trim()) body.operationId = input.operationId.trim().slice(0, 200);
    if (input.timezone?.trim()) body.timezone = input.timezone.trim().slice(0, 100);
    return request<ConversationTurnResponse>(`/conversations/${encodeURIComponent(id)}/messages`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    });
  },

  /** 失败/中断后原地重试生成：复用已保存的用户原话，绝不重复插入用户消息。 */
  async retryConversationTurn(
    id: string,
    input: RetryConversationTurnInput = {},
    signal?: AbortSignal
  ): Promise<ConversationTurnResponse> {
    const body: Record<string, unknown> = {};
    if (input.messageId?.trim()) body.messageId = input.messageId.trim();
    if (typeof input.useMemory === 'boolean') body.useMemory = input.useMemory;
    if (typeof input.useMcp === 'boolean') body.useMcp = input.useMcp;
    if (typeof input.useWeb === 'boolean') body.useWeb = input.useWeb;
    if (input.partnerMode) body.partnerMode = input.partnerMode;
    if (typeof input.resolveHistory === 'boolean') body.resolveHistory = input.resolveHistory;
    if (input.topicId?.trim()) body.topicId = input.topicId.trim();
    if (input.refs && input.refs.length > 0) body.refs = input.refs.slice(0, 8);
    if (input.operationId?.trim()) body.operationId = input.operationId.trim().slice(0, 200);
    return request<ConversationTurnResponse>(`/conversations/${encodeURIComponent(id)}/retry`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    });
  },

  /** 流式重试生成（SSE），语义同 streamConversationMessage。 */
  async streamRetryConversationTurn(
    id: string,
    input: RetryConversationTurnInput,
    handlers: {
      onStatus?: (data: Extract<ConversationStreamEvent, { event: 'status' }>['data']) => void;
      onDelta?: (text: string) => void;
      onDone?: (data: Extract<ConversationStreamEvent, { event: 'done' }>['data']) => void;
      onError?: (data: Extract<ConversationStreamEvent, { event: 'error' }>['data']) => void;
    },
    signal?: AbortSignal
  ): Promise<void> {
    const body: Record<string, unknown> = {};
    if (input.messageId?.trim()) body.messageId = input.messageId.trim();
    if (typeof input.useMemory === 'boolean') body.useMemory = input.useMemory;
    if (typeof input.useMcp === 'boolean') body.useMcp = input.useMcp;
    if (typeof input.useWeb === 'boolean') body.useWeb = input.useWeb;
    if (input.partnerMode) body.partnerMode = input.partnerMode;
    if (typeof input.resolveHistory === 'boolean') body.resolveHistory = input.resolveHistory;
    if (input.topicId?.trim()) body.topicId = input.topicId.trim();
    if (input.refs && input.refs.length > 0) body.refs = input.refs.slice(0, 8);
    if (input.operationId?.trim()) body.operationId = input.operationId.trim().slice(0, 200);
    const response = await fetch(`${API_BASE}/conversations/${encodeURIComponent(id)}/retry/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok || !response.body) {
      const payload = await response.json().catch(() => ({}));
      throw new ApiError(response.status, payload);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const eventLine = /^event:\s*(.+)$/m.exec(chunk);
        const dataLine = /^data:\s*(.+)$/m.exec(chunk);
        if (eventLine && dataLine) {
          const event = eventLine[1]!.trim();
          const data = JSON.parse(dataLine[1]!) as Record<string, unknown>;
          if (event === 'status') handlers.onStatus?.(data as never);
          else if (event === 'delta') handlers.onDelta?.(String(data.text ?? ''));
          else if (event === 'done') handlers.onDone?.(data as never);
          else if (event === 'error') handlers.onError?.(data as never);
        }
        index = buffer.indexOf('\n\n');
      }
    }
  },

  /** 中断本轮：只有真在跑的那一轮能被中断；返回被中断的消息 id。 */
  async cancelConversationTurn(
    id: string,
    signal?: AbortSignal
  ): Promise<{ cancelled: boolean; messageId: string | null }> {
    return request<{ cancelled: boolean; messageId: string | null }>(
      `/conversations/${encodeURIComponent(id)}/cancel`,
      { method: 'POST', signal }
    );
  },

  /** 预览这个会话会发送什么上下文、预算怎么分配（不调用模型）。 */
  async previewConversationContext(
    id: string,
    input: { query: string; useMemory?: boolean; budgetChars?: number },
    signal?: AbortSignal
  ): Promise<ConversationContextPreview> {
    const payload: Record<string, unknown> = { query: input.query.trim().slice(0, 4000) };
    if (typeof input.useMemory === 'boolean') payload.useMemory = input.useMemory;
    if (input.budgetChars) payload.budgetChars = input.budgetChars;
    return request<ConversationContextPreview>(`/conversations/${encodeURIComponent(id)}/context`, {
      method: 'POST',
      body: JSON.stringify(payload),
      signal,
    });
  },

  /**
   * 流式发送一条消息（SSE）。事件：status / delta / done / error。
   *
   * 说明：`delta` 只推 `answer` 字段的可显示增量；最终以 `done.answer` 为准。
   * 服务端在中断/失败时会发送 `error` 事件，并把消息落成 interrupted/failed ——
   * 前端不得把半截文本当成完整回答。
   */
  async streamConversationMessage(
    id: string,
    input: CompanionChatInput,
    handlers: {
      onStatus?: (data: Extract<ConversationStreamEvent, { event: 'status' }>['data']) => void;
      onDelta?: (text: string) => void;
      onDone?: (data: Extract<ConversationStreamEvent, { event: 'done' }>['data']) => void;
      onError?: (data: Extract<ConversationStreamEvent, { event: 'error' }>['data']) => void;
    },
    signal?: AbortSignal
  ): Promise<void> {
    const body: Record<string, unknown> = { input: input.input.trim().slice(0, 4000) };
    if (input.intent) body.intent = input.intent;
    if (input.mode) body.mode = input.mode;
    if (input.page?.trim()) body.page = input.page.trim().slice(0, 40);
    if (input.topicId?.trim()) body.topicId = input.topicId.trim().slice(0, 200);
    if (input.planId?.trim()) body.planId = input.planId.trim().slice(0, 200);
    if (input.refs && input.refs.length > 0) body.refs = input.refs.slice(0, 8);
    if (typeof input.useMemory === 'boolean') body.useMemory = input.useMemory;
    if (typeof input.useMcp === 'boolean') body.useMcp = input.useMcp;
    if (typeof input.useWeb === 'boolean') body.useWeb = input.useWeb;
    if (input.partnerMode) body.partnerMode = input.partnerMode;
    if (typeof input.resolveHistory === 'boolean') body.resolveHistory = input.resolveHistory;
    if (input.operationId?.trim()) body.operationId = input.operationId.trim().slice(0, 200);
    if (input.timezone?.trim()) body.timezone = input.timezone.trim().slice(0, 100);
    const response = await fetch(`${API_BASE}/conversations/${encodeURIComponent(id)}/messages/stream`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal,
    });
    if (!response.ok || !response.body) {
      const payload = await response.json().catch(() => ({}));
      throw new ApiError(response.status, payload);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // SSE 以空行分隔事件。
      let index = buffer.indexOf('\n\n');
      while (index >= 0) {
        const chunk = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const eventLine = /^event:\s*(.+)$/m.exec(chunk);
        const dataLine = /^data:\s*(.+)$/m.exec(chunk);
        if (eventLine && dataLine) {
          const event = eventLine[1]!.trim();
          const data = JSON.parse(dataLine[1]!) as Record<string, unknown>;
          if (event === 'status') handlers.onStatus?.(data as never);
          else if (event === 'delta') handlers.onDelta?.(String(data.text ?? ''));
          else if (event === 'done') handlers.onDone?.(data as never);
          else if (event === 'error') handlers.onError?.(data as never);
        }
        index = buffer.indexOf('\n\n');
      }
    }
  },

  async getMemorySettings(signal?: AbortSignal): Promise<{
    longTermMemoryEnabled: boolean;
    source: 'server';
  }> {
    return request<{ longTermMemoryEnabled: boolean; source: 'server' }>('/settings/memory', {
      signal,
    });
  },

  async updateMemorySettings(
    longTermMemoryEnabled: boolean
  ): Promise<{ longTermMemoryEnabled: boolean; source: 'server' }> {
    return request<{ longTermMemoryEnabled: boolean; source: 'server' }>('/settings/memory', {
      method: 'PUT',
      body: JSON.stringify({ longTermMemoryEnabled }),
    });
  },

  async aiRespond(
    input: WorkspaceAiRespondInput,
    signal?: AbortSignal
  ): Promise<WorkspaceAiRespondResponse> {
    const body: Record<string, unknown> = {
      mode: input.mode,
      input: input.input,
    };
    if (input.topicId) body.topicId = input.topicId;
    if (input.planId) body.planId = input.planId;
    if (input.refs && input.refs.length > 0) body.refs = input.refs.slice(0, 8);
    if (typeof input.useMemory === 'boolean') body.useMemory = input.useMemory;
    if (input.history && input.history.length > 0) {
      // P0-01A：保留服务端签发的 provenance 令牌；若文本超过 800 字不得不截断，则不再携带失效令牌（由后端按 unverified 严格处理）
      body.history = input.history
        .slice(-6)
        .map((h) => {
          const trimmed = h.text.trim();
          const clipped = trimmed.slice(0, 800);
          const intact = clipped === trimmed;
          const entry: { role: 'user' | 'assistant'; text: string; provenance?: string } = {
            role: h.role,
            text: clipped,
          };
          if (intact && h.provenance && h.provenance.trim()) {
            entry.provenance = h.provenance.trim();
          }
          return entry;
        })
        .filter((h) => h.text.length > 0);
    }
    return request<WorkspaceAiRespondResponse>('/ai/respond', {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    });
  },

  // ---------- 个人记忆与上下文召回（TASK-006：docs/memory-handoff.md） ----------
  async listMemories(
    options: {
      kind?: MemoryKind;
      q?: string;
      enabled?: boolean;
      status?: MemoryStatus;
      limit?: number;
      offset?: number;
    } = {}
  ): Promise<MemoryListResponse> {
    const params = new URLSearchParams();
    if (options.kind) params.set('kind', options.kind);
    if (options.q?.trim()) params.set('q', options.q.trim());
    if (options.enabled !== undefined) params.set('enabled', options.enabled ? 'true' : 'false');
    if (options.status) params.set('status', options.status);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    const qs = params.toString();
    return request<MemoryListResponse>(`/memories${qs ? `?${qs}` : ''}`);
  },

  async getMemory(id: string): Promise<{ memory: PersonalMemory }> {
    return request<{ memory: PersonalMemory }>(`/memories/${encodeURIComponent(id)}`);
  },

  async createMemory(input: CreateMemoryInput): Promise<{ memory: PersonalMemory }> {
    return request<{ memory: PersonalMemory }>('/memories', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async createMemoryCandidate(input: CreateMemoryCandidateInput): Promise<MemoryCandidateOutcome> {
    return request<MemoryCandidateOutcome>('/ai/memory-candidates', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async confirmMemoryCandidate(
    id: string,
    input: { revision: number; supersedes?: string[] }
  ): Promise<{ memory: PersonalMemory }> {
    return request<{ memory: PersonalMemory }>(`/memories/${encodeURIComponent(id)}/confirm`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async rejectMemoryCandidate(id: string, revision: number): Promise<{ ok: true }> {
    return request<{ ok: true }>(`/memories/${encodeURIComponent(id)}/reject`, {
      method: 'POST',
      body: JSON.stringify({ revision }),
    });
  },

  async disableMemory(id: string, revision: number): Promise<{ memory: PersonalMemory }> {
    return request<{ memory: PersonalMemory }>(`/memories/${encodeURIComponent(id)}/disable`, {
      method: 'POST',
      body: JSON.stringify({ revision }),
    });
  },

  async enableMemory(id: string, revision: number): Promise<{ memory: PersonalMemory }> {
    return request<{ memory: PersonalMemory }>(`/memories/${encodeURIComponent(id)}/enable`, {
      method: 'POST',
      body: JSON.stringify({ revision }),
    });
  },

  async updateMemory(id: string, input: UpdateMemoryInput): Promise<{ memory: PersonalMemory }> {
    return request<{ memory: PersonalMemory }>(`/memories/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  async deleteMemory(id: string, revision: number): Promise<{ ok: true }> {
    return request<{ ok: true }>(`/memories/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ revision }),
    });
  },

  async previewAiContext(
    input: WorkspaceAiContextInput,
    signal?: AbortSignal
  ): Promise<WorkspaceAiContextResponse> {
    const body: Record<string, unknown> = {
      query: input.query.trim().slice(0, 4000),
    };
    if (input.mode) body.mode = input.mode;
    if (input.scene) body.scene = input.scene;
    if (input.topicId) body.topicId = input.topicId;
    if (input.planId) body.planId = input.planId;
    if (input.refs && input.refs.length > 0) body.refs = input.refs.slice(0, 8);
    if (typeof input.useMemory === 'boolean') body.useMemory = input.useMemory;
    if (typeof input.budgetChars === 'number') body.budgetChars = input.budgetChars;
    return request<WorkspaceAiContextResponse>('/ai/context', {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    });
  },

  async aiRecall(
    input: { q: string; topicId?: string },
    signal?: AbortSignal
  ): Promise<WorkspaceAiRecallResponse> {
    const params = new URLSearchParams();
    params.set('q', input.q.trim().slice(0, 200));
    if (input.topicId) params.set('topicId', input.topicId);
    return request<WorkspaceAiRecallResponse>(`/ai/recall?${params.toString()}`, { signal });
  },

  async deleteKnowledgeRelation(id: string, revision: number): Promise<{ ok: true }> {
    return request<{ ok: true }>(`/knowledge-relations/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ revision }),
    });
  },

  // ---------- 外部资料与知识探索（TASK-008A） ----------
  async listResources(
    options: {
      q?: string;
      resourceType?: ResourceType;
      status?: ResourceExtractionStatus;
      topicId?: string;
      limit?: number;
      offset?: number;
    } = {},
    signal?: AbortSignal
  ): Promise<ResourceListResponse> {
    const params = new URLSearchParams();
    if (options.q?.trim()) params.set('q', options.q.trim().slice(0, 200));
    if (options.resourceType) params.set('resourceType', options.resourceType);
    if (options.status) params.set('status', options.status);
    if (options.topicId) params.set('topicId', options.topicId);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    const qs = params.toString();
    return request<ResourceListResponse>(`/resources${qs ? `?${qs}` : ''}`, { signal });
  },

  async searchResourceChunks(
    options: {
      q: string;
      resourceType?: ResourceType;
      limit?: number;
    },
    signal?: AbortSignal
  ): Promise<{ matches: ResourceSearchMatch[] }> {
    const params = new URLSearchParams();
    params.set('q', options.q.trim().slice(0, 200));
    if (options.resourceType) params.set('resourceType', options.resourceType);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    return request<{ matches: ResourceSearchMatch[] }>(`/resources/search?${params.toString()}`, {
      signal,
    });
  },

  async getResource(id: string, signal?: AbortSignal): Promise<{ resource: ExternalResource }> {
    return request<{ resource: ExternalResource }>(`/resources/${encodeURIComponent(id)}`, {
      signal,
    });
  },

  async createTextResource(input: {
    title: string;
    text: string;
    description?: string;
    resourceType?: 'text' | 'doc' | 'paper';
  }): Promise<ResourceMutationOutcome> {
    const body: Record<string, unknown> = {
      title: input.title.trim().slice(0, 300),
      text: input.text.trim().slice(0, 200_000),
    };
    if (input.description?.trim()) body.description = input.description.trim().slice(0, 2000);
    if (input.resourceType) body.resourceType = input.resourceType;
    return request<ResourceMutationOutcome>('/resources', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async uploadPdfResource(input: {
    filename: string;
    contentBase64: string;
    title?: string;
    description?: string;
  }): Promise<ResourceMutationOutcome> {
    const body: Record<string, unknown> = {
      filename: input.filename.trim().slice(0, 255),
      contentBase64: input.contentBase64,
    };
    if (input.title?.trim()) body.title = input.title.trim().slice(0, 300);
    if (input.description?.trim()) body.description = input.description.trim().slice(0, 2000);
    return request<ResourceMutationOutcome>('/resources/upload', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async importUrlResource(input: {
    url: string;
    title?: string;
    description?: string;
    noFetch?: boolean;
  }): Promise<ResourceMutationOutcome> {
    const body: Record<string, unknown> = {
      url: input.url.trim().slice(0, 2000),
    };
    if (input.title?.trim()) body.title = input.title.trim().slice(0, 300);
    if (input.description?.trim()) body.description = input.description.trim().slice(0, 2000);
    if (typeof input.noFetch === 'boolean') body.noFetch = input.noFetch;
    return request<ResourceMutationOutcome>('/resources/import-url', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async editResource(
    id: string,
    input: { revision: number; title?: string; description?: string | null }
  ): Promise<{ resource: ExternalResource }> {
    const body: Record<string, unknown> = { revision: input.revision };
    if (input.title !== undefined) body.title = input.title.trim().slice(0, 300);
    if (input.description !== undefined) {
      body.description = input.description === null ? null : input.description.trim().slice(0, 2000);
    }
    return request<{ resource: ExternalResource }>(`/resources/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    });
  },

  async deleteResource(id: string, revision: number): Promise<{ ok: true }> {
    return request<{ ok: true }>(`/resources/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      body: JSON.stringify({ revision }),
    });
  },

  async retryResourceExtraction(
    id: string,
    revision: number
  ): Promise<{ resource: ExternalResource }> {
    return request<{ resource: ExternalResource }>(
      `/resources/${encodeURIComponent(id)}/retry-extraction`,
      {
        method: 'POST',
        body: JSON.stringify({ revision }),
      }
    );
  },

  async analyzeResource(
    id: string,
    input: { question?: string; compareWith?: string[] } = {},
    signal?: AbortSignal
  ): Promise<ResourceAnalyzeResponse> {
    const body: Record<string, unknown> = {};
    if (input.question?.trim()) body.question = input.question.trim().slice(0, 1000);
    if (input.compareWith && input.compareWith.length > 0) {
      body.compareWith = input.compareWith.slice(0, 3);
    }
    return request<ResourceAnalyzeResponse>(`/resources/${encodeURIComponent(id)}/analyze`, {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    });
  },

  // ---------- 外部探索与研究（TASK-008B） ----------
  async createExplore(
    input: {
      question: string;
      mode?: ExploreMode;
      usePersonalContext?: boolean;
      topicId?: string | null;
      operationId: string;
    },
    signal?: AbortSignal
  ): Promise<{ explore: ExplorePublic }> {
    // P0-01C：个性化研究模式与个人上下文开关保持独立；原样传递真实 mode 与 usePersonalContext，最终授权由服务端权威裁决
    const body: Record<string, unknown> = {
      question: input.question.trim().slice(0, 1000),
      mode: input.mode ?? 'general',
      usePersonalContext: Boolean(input.usePersonalContext),
      operationId: input.operationId.trim().slice(0, 120),
    };
    if (input.topicId?.trim()) {
      body.topicId = input.topicId.trim().slice(0, 200);
    }
    return request<{ explore: ExplorePublic }>('/research/explore', {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    });
  },

  async listExplores(
    options: { limit?: number; offset?: number } = {},
    signal?: AbortSignal
  ): Promise<ExploreListResponse> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    const qs = params.toString();
    return request<ExploreListResponse>(`/research/explore${qs ? `?${qs}` : ''}`, { signal });
  },

  async getExplore(id: string, signal?: AbortSignal): Promise<{ explore: ExplorePublic }> {
    return request<{ explore: ExplorePublic }>(`/research/explore/${encodeURIComponent(id)}`, {
      signal,
    });
  },

  async cancelExplore(id: string): Promise<{ explore: ExplorePublic }> {
    return request<{ explore: ExplorePublic }>(
      `/research/explore/${encodeURIComponent(id)}/cancel`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    );
  },

  // ---------- 工具注册表与外部 MCP 管理（TASK-008C） ----------
  async listTools(signal?: AbortSignal): Promise<ToolsListResponse> {
    return request<ToolsListResponse>('/tools', { signal });
  },

  async listToolExecutions(
    options: { limit?: number; offset?: number } = {},
    signal?: AbortSignal
  ): Promise<WorkspacePage<ToolExecutionAuditItem>> {
    const params = new URLSearchParams();
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    if (options.offset !== undefined) params.set('offset', String(options.offset));
    const qs = params.toString();
    return request<WorkspacePage<ToolExecutionAuditItem>>(
      `/tool-executions${qs ? `?${qs}` : ''}`,
      { signal }
    );
  },

  async listMcpServers(signal?: AbortSignal): Promise<{ servers: McpServerItem[] }> {
    return request<{ servers: McpServerItem[] }>('/mcp/servers', { signal });
  },

  async createMcpServer(input: {
    name: string;
    endpoint: string;
    token?: string;
    enabled?: boolean;
  }): Promise<{ server: McpServerItem }> {
    const body: Record<string, unknown> = {
      name: input.name.trim().slice(0, 100),
      endpoint: input.endpoint.trim().slice(0, 2000),
    };
    if (input.token?.trim()) body.token = input.token.trim();
    if (typeof input.enabled === 'boolean') body.enabled = input.enabled;
    return request<{ server: McpServerItem }>('/mcp/servers', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  },

  async updateMcpServer(
    id: string,
    input: { name?: string; endpoint?: string; enabled?: boolean; token?: string | null }
  ): Promise<{ server: McpServerItem }> {
    return request<{ server: McpServerItem }>(`/mcp/servers/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
    });
  },

  async deleteMcpServer(id: string): Promise<{ ok: true }> {
    return request<{ ok: true }>(`/mcp/servers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async testMcpServer(id: string): Promise<{ server: McpServerItem; tools: unknown[] }> {
    return request<{ server: McpServerItem; tools: unknown[] }>(
      `/mcp/servers/${encodeURIComponent(id)}/test`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    );
  },

  async toggleMcpServerTool(
    serverId: string,
    toolName: string,
    enabled: boolean
  ): Promise<{ ok: true; disabledTools: string[] }> {
    const action = enabled ? 'enable' : 'disable';
    return request<{ ok: true; disabledTools: string[] }>(
      `/mcp/servers/${encodeURIComponent(serverId)}/tools/${encodeURIComponent(toolName)}/${action}`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    );
  },

  async getScheduleAvailability(
    params: {
      from: string;
      to: string;
      timezone: string;
      minMinutes?: number;
      dayStart?: string;
      dayEnd?: string;
    },
    signal?: AbortSignal
  ): Promise<{
    candidates: Array<{
      date: string;
      startsAt: number;
      endsAt: number;
      minutes: number;
    }>;
  }> {
    const q = new URLSearchParams({
      from: params.from,
      to: params.to,
      timezone: params.timezone,
    });
    if (params.minMinutes !== undefined) q.set('minMinutes', String(params.minMinutes));
    if (params.dayStart) q.set('dayStart', params.dayStart);
    if (params.dayEnd) q.set('dayEnd', params.dayEnd);
    return request(`/schedules/availability?${q.toString()}`, { signal });
  },

  // ---------- 成长日记持久化 API（GROWTH-DIARY-001）----------
  async listDiaries(
    options?: {
      scopeType?: GrowthDiaryScopeApi;
      from?: string;
      to?: string;
      topicId?: string;
      status?: GrowthDiaryStatusApi;
      limit?: number;
      offset?: number;
    },
    signal?: AbortSignal
  ): Promise<{ items: GrowthDiaryRecordApi[]; limit: number; offset: number; nextOffset: number | null }> {
    const q = new URLSearchParams();
    if (options?.scopeType) q.set('scopeType', options.scopeType);
    if (options?.from) q.set('from', options.from);
    if (options?.to) q.set('to', options.to);
    if (options?.topicId) q.set('topicId', options.topicId);
    if (options?.status) q.set('status', options.status);
    if (options?.limit !== undefined) q.set('limit', String(options.limit));
    if (options?.offset !== undefined) q.set('offset', String(options.offset));
    const qs = q.toString();
    return request<{ items: GrowthDiaryRecordApi[]; limit: number; offset: number; nextOffset: number | null }>(
      `/diaries${qs ? `?${qs}` : ''}`,
      { signal }
    );
  },

  async getDiary(
    dateKey: string,
    signal?: AbortSignal
  ): Promise<{ diary: GrowthDiaryRecordApi | null }> {
    return request<{ diary: GrowthDiaryRecordApi | null }>(
      `/diaries/${encodeURIComponent(dateKey)}`,
      { signal }
    );
  },

  async saveDiaryDraft(
    dateKey: string,
    input: SaveDiaryDraftInput
  ): Promise<{ diary: GrowthDiaryRecordApi }> {
    const body: Record<string, unknown> = {
      bodyMarkdown: input.bodyMarkdown,
    };
    if (input.timezone) body.timezone = input.timezone;
    if (input.userReflection !== undefined) body.userReflection = input.userReflection;
    if (input.origin) body.origin = input.origin;
    if (input.sources !== undefined) body.sources = sanitizeDiarySources(input.sources);
    if (input.syncedCaptureId !== undefined) body.syncedCaptureId = input.syncedCaptureId;
    if (input.expectedLockVersion !== undefined) body.expectedLockVersion = input.expectedLockVersion;
    if (input.operationId) body.operationId = input.operationId;
    return request<{ diary: GrowthDiaryRecordApi }>(
      `/diaries/${encodeURIComponent(dateKey)}/draft`,
      { method: 'PUT', body: JSON.stringify(body) }
    );
  },

  async confirmDiary(
    dateKey: string,
    input: ConfirmDiaryInput
  ): Promise<{ diary: GrowthDiaryRecordApi }> {
    const body: Record<string, unknown> = {
      bodyMarkdown: input.bodyMarkdown,
    };
    if (input.timezone) body.timezone = input.timezone;
    if (input.userReflection !== undefined) body.userReflection = input.userReflection;
    if (input.origin) body.origin = input.origin;
    if (input.sources !== undefined) body.sources = sanitizeDiarySources(input.sources);
    if (input.note !== undefined) body.note = input.note;
    if (input.syncedCaptureId !== undefined) body.syncedCaptureId = input.syncedCaptureId;
    if (input.expectedLockVersion !== undefined) body.expectedLockVersion = input.expectedLockVersion;
    if (input.operationId) body.operationId = input.operationId;
    return request<{ diary: GrowthDiaryRecordApi }>(
      `/diaries/${encodeURIComponent(dateKey)}/confirm`,
      { method: 'POST', body: JSON.stringify(body) }
    );
  },

  async generateDiaryAiDraft(
    dateKey: string,
    input?: GenerateDiaryAiDraftInput,
    signal?: AbortSignal
  ): Promise<GenerateDiaryAiDraftResponse> {
    const body: Record<string, unknown> = {};
    if (input?.timezone) body.timezone = input.timezone;
    if (typeof input?.useMemory === 'boolean') body.useMemory = input.useMemory;
    if (input?.operationId) body.operationId = input.operationId;
    return request<GenerateDiaryAiDraftResponse>(
      `/diaries/${encodeURIComponent(dateKey)}/ai-draft`,
      { method: 'POST', body: JSON.stringify(body), signal }
    );
  },

  async dismissDiaryAiDraft(dateKey: string): Promise<{ diary: GrowthDiaryRecordApi }> {
    return request<{ diary: GrowthDiaryRecordApi }>(
      `/diaries/${encodeURIComponent(dateKey)}/ai-draft/dismiss`,
      { method: 'POST' }
    );
  },

  async refreshDiarySources(dateKey: string): Promise<{ diary: GrowthDiaryRecordApi }> {
    return request<{ diary: GrowthDiaryRecordApi }>(
      `/diaries/${encodeURIComponent(dateKey)}/refresh-sources`,
      { method: 'POST' }
    );
  },

  async linkDiarySyncedCapture(
    dateKey: string,
    captureId: string | null
  ): Promise<{ diary: GrowthDiaryRecordApi }> {
    return request<{ diary: GrowthDiaryRecordApi }>(
      `/diaries/${encodeURIComponent(dateKey)}/synced-capture`,
      { method: 'PATCH', body: JSON.stringify({ captureId }) }
    );
  },

  async deleteDiary(
    dateKey: string,
    expectedLockVersion?: number
  ): Promise<{ deleted: true; dateKey: string }> {
    const options: RequestInit = { method: 'DELETE' };
    if (expectedLockVersion !== undefined) {
      options.body = JSON.stringify({ expectedLockVersion });
    }
    return request<{ deleted: true; dateKey: string }>(
      `/diaries/${encodeURIComponent(dateKey)}`,
      options
    );
  },

  async importLocalDiaries(
    items: ImportLocalDiariesItemInput[]
  ): Promise<ImportLocalDiariesResponse> {
    return request<ImportLocalDiariesResponse>('/diaries/import-local', {
      method: 'POST',
      body: JSON.stringify({ items }),
    });
  },

  // ---- DAILY-PLANNER-001：今日实况与需求拆解时段优先级规划 ----

  async getTodayOverview(timezone?: string): Promise<TodayOverview> {
    const q = new URLSearchParams();
    if (timezone?.trim()) q.set('timezone', timezone.trim());
    const qs = q.toString();
    return request<TodayOverview>(qs ? `/today/overview?${qs}` : '/today/overview');
  },

  async getMorningBrief(timezone?: string, signal?: AbortSignal): Promise<MorningBriefReport> {
    const q = new URLSearchParams();
    if (timezone?.trim()) q.set('timezone', timezone.trim());
    const qs = q.toString();
    return request<MorningBriefReport>(qs ? `/briefing/morning?${qs}` : '/briefing/morning', { signal });
  },

  async generateEveningDiaryDraft(
    input: { dateKey?: string; timezone?: string; useAi?: boolean; useMemory?: boolean } = {},
    signal?: AbortSignal
  ): Promise<EveningDiaryDraftResult> {
    const body: Record<string, unknown> = {};
    if (input.dateKey?.trim()) body.dateKey = input.dateKey.trim();
    if (input.timezone?.trim()) body.timezone = input.timezone.trim();
    if (typeof input.useAi === 'boolean') body.useAi = input.useAi;
    if (typeof input.useMemory === 'boolean') body.useMemory = input.useMemory;
    return request<EveningDiaryDraftResult>('/briefing/evening-draft', {
      method: 'POST',
      body: JSON.stringify(body),
      signal,
    });
  },

  async proposeDailyPlan(
    input: ProposeDailyPlanInput,
    signal?: AbortSignal
  ): Promise<DailyPlanProposal> {
    return request<DailyPlanProposal>('/ai/daily-plan/propose', {
      method: 'POST',
      body: JSON.stringify(input),
      signal,
    });
  },

  async commitDailyPlan(
    input: CommitDailyPlanInput
  ): Promise<CommitDailyPlanResult> {
    return request<CommitDailyPlanResult>('/daily-plan/commit', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  // ---- WEB-ACCESS-001：L3 联网设置与连通性测试 ----

  async getNetworkSettings(): Promise<NetworkSettingsView> {
    return request<NetworkSettingsView>('/settings/network');
  },

  async updateNetworkSettings(patch: {
    webAccessEnabled?: boolean;
    customSearchUrl?: string | null;
    customSearchKey?: string | null;
    clearCustomSearchKey?: boolean;
  }): Promise<NetworkSettingsView> {
    return request<NetworkSettingsView>('/settings/network', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async testNetworkSearch(query?: string, limit = 3): Promise<NetworkSearchTestResponse> {
    return request<NetworkSearchTestResponse>('/settings/network/test', {
      method: 'POST',
      body: JSON.stringify({ ...(query?.trim() ? { query: query.trim() } : {}), limit }),
    });
  },

  // ---- AGENT-MCP-001：Personal Agent Token 权限管理与审计 ----

  async getAgentTokensOverview(): Promise<AgentTokensOverviewResponse> {
    return request<AgentTokensOverviewResponse>('/settings/agent-tokens');
  },

  async createAgentToken(input: {
    name: string;
    scopes: AgentScope[];
    note?: string | null;
  }): Promise<CreateAgentTokenResponse> {
    return request<CreateAgentTokenResponse>('/settings/agent-tokens', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  },

  async updateAgentToken(
    id: string,
    patch: { name?: string; scopes?: AgentScope[]; enabled?: boolean; note?: string | null },
  ): Promise<{ token: AgentTokenItem }> {
    return request<{ token: AgentTokenItem }>(`/settings/agent-tokens/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async revokeAgentToken(id: string): Promise<{ token: AgentTokenItem }> {
    return request<{ token: AgentTokenItem }>(`/settings/agent-tokens/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async deleteAgentToken(id: string): Promise<{ ok: true }> {
    return request<{ ok: true }>(`/settings/agent-tokens/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  },

  async getAgentAuditLogs(limit = 40): Promise<{ items: AgentAuditLogItem[] }> {
    return request<{ items: AgentAuditLogItem[] }>(`/settings/agent-audit?limit=${limit}`);
  },

  // ---- SYNC-ENGINE-001：多端联网双向增量同步 ----

  async getSyncSettings(): Promise<SyncRemoteConfigView> {
    return request<SyncRemoteConfigView>('/settings/sync');
  },

  async updateSyncSettings(patch: {
    enabled?: boolean;
    serverUrl?: string | null;
    token?: string | null;
    clearToken?: boolean;
    allowLocal?: boolean;
    deviceName?: string;
    autoSyncIntervalSec?: number;
    resetCursors?: boolean;
  }): Promise<SyncRemoteConfigView> {
    return request<SyncRemoteConfigView>('/settings/sync', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  },

  async testSyncConnection(): Promise<SyncTestResult> {
    return request<SyncTestResult>('/settings/sync/test', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async runSyncNow(): Promise<{ summary: SyncRunSummary; status: SyncRemoteConfigView }> {
    return request<{ summary: SyncRunSummary; status: SyncRemoteConfigView }>('/settings/sync/now', {
      method: 'POST',
      body: JSON.stringify({}),
    });
  },

  async resolveSyncConflict(id: string): Promise<{ ok: true; status: SyncRemoteConfigView }> {
    return request<{ ok: true; status: SyncRemoteConfigView }>(
      `/settings/sync/conflicts/${encodeURIComponent(id)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  },
};

function sanitizeDiarySources(sources: readonly GrowthDiarySourceInput[]): GrowthDiarySourceInput[] {
  const out: GrowthDiarySourceInput[] = [];
  const seen = new Set<string>();
  for (const s of sources) {
    const ref = s.sourceRef?.trim();
    if (!ref || !/^[a-z_]+:[a-zA-Z0-9_-]{1,200}$/.test(ref) || seen.has(ref)) continue;
    seen.add(ref);
    const clean: GrowthDiarySourceInput = { sourceRef: ref };
    if (s.sourceRevision !== undefined) clean.sourceRevision = s.sourceRevision;
    if (s.epistemicKind) clean.epistemicKind = s.epistemicKind;
    if (s.excerptSnapshot !== undefined) {
      clean.excerptSnapshot = s.excerptSnapshot === null ? null : s.excerptSnapshot.slice(0, 400);
    }
    if (s.title) clean.title = s.title.slice(0, 240);
    if (s.href !== undefined) clean.href = s.href === null ? null : s.href.slice(0, 240);
    out.push(clean);
    if (out.length >= 60) break;
  }
  return out;
}

/** 将浏览器 File 读取为纯 Base64 字符串（大文件安全，不爆调用栈）。 */
export async function readFileAsBase64(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** 清理 PlanContent，严格匹配后端 z.strictObject 约束，过滤空字符串与悬空依赖。 */
export function sanitizePlanContent(raw: PlanContent): PlanContent {
  const validIds = new Set(
    raw.steps
      .map((s) => s.id.trim())
      .filter((id) => /^[a-zA-Z0-9_-]{1,200}$/.test(id))
  );
  const steps: PlanStep[] = raw.steps.slice(0, 30).map((s) => {
    const clean: PlanStep = {
      id: s.id.trim(),
      title: s.title.trim().slice(0, 160),
    };
    const desc = s.description?.trim();
    if (desc) clean.description = desc.slice(0, 1200);
    if (
      typeof s.estimatedMinutes === 'number' &&
      Number.isInteger(s.estimatedMinutes) &&
      s.estimatedMinutes >= 1 &&
      s.estimatedMinutes <= 10080
    ) {
      clean.estimatedMinutes = s.estimatedMinutes;
    }
    if (s.dependsOn && s.dependsOn.length > 0) {
      const deps = [...new Set(s.dependsOn.filter((d) => d !== clean.id && validIds.has(d)))];
      if (deps.length > 0) clean.dependsOn = deps.slice(0, 30);
    }
    if (s.optional === true) clean.optional = true;
    return clean;
  });

  const out: PlanContent = {
    title: raw.title.trim().slice(0, 120),
    goal: raw.goal.trim().slice(0, 2000),
    steps,
  };
  const analysis = raw.analysis?.trim();
  if (analysis) out.analysis = analysis.slice(0, 2000);
  const resources = (raw.resources ?? [])
    .map((r) => r.trim())
    .filter(Boolean)
    .slice(0, 12)
    .map((r) => r.slice(0, 500));
  if (resources.length > 0) out.resources = resources;
  const adjustments = raw.adjustments?.trim();
  if (adjustments) out.adjustments = adjustments.slice(0, 1200);
  const rationale = raw.rationale?.trim();
  if (rationale) out.rationale = rationale.slice(0, 1200);
  const uncertainty = raw.uncertainty?.trim();
  if (uncertainty) out.uncertainty = uncertainty.slice(0, 1200);
  return out;
}

export default api;