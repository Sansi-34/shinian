// 拾念 SHINIAN v0.1 - 前端类型定义

export type Capture = {
  id: string;
  rawText: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  /** thought = 念头；experience = 经验笔记（旧接口缺省视为念头） */
  kind?: 'thought' | 'experience';
};

export type AttemptState = keyof typeof import('../contracts/attemptTransitions.json');
export type AttemptOutcome = 'success' | 'failure' | 'partial' | 'undetermined';
export type AttemptOrigin =
  | 'manual'
  | 'ai_suggestion'
  | 'review_next_action'
  | 'research_experiment'
  | 'experience_retry';

export type Attempt = {
  id: string;
  captureId: string | null;
  step: string;
  state: AttemptState;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  sourceUrl: string | null;
  observedAt: number | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  /** 旧接口没有该字段；缺省视为 manual */
  origin?: AttemptOrigin;
  actionDescription?: string | null;
  estimatedMinutes?: number | null;
  sourceReviewId?: string | null;
  sourceExperienceIndex?: number | null;
  sourceAttemptId?: string | null;
  sourceAttemptRevision?: number | null;
  /** 研究一下：小实验来源 */
  sourceResearchId?: string | null;
  sourceResearchExperimentIndex?: number | null;
  researchSuggestedJson?: string | null;
  researchSourceIdsJson?: string | null;
  topicId?: string | null;
  planId?: string | null;
  planRevision?: number | null;
  planStepId?: string | null;
  problems?: string | null;
  openQuestions?: string | null;
  followUp?: string | null;
  evidence?: Array<{ label: string; url: string }>;
};

/** 首页「继续已有尝试」使用的最近尝试（只读） */
export type RecentAttempt = Attempt & {
  captureText: string;
  captureArchived: boolean;
  captureArchivedAt: number | null;
};

export type AttemptReference = {
  id: string;
  fromAttemptId: string;
  toAttemptId: string;
  revision: number;
  note: string | null;
  snapshotResultText: string | null;
  snapshotRevision: number;
  createdAt: number;
};

export type ReferenceSourceInfo = {
  id: string;
  captureId: string;
  step: string;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  revision: number;
  updatedSinceSnapshot: boolean;
};

export type ReferenceFrom = AttemptReference & { source: ReferenceSourceInfo | null };

export type ReferenceTo = AttemptReference & {
  referencing: {
    id: string;
    captureId: string;
    step: string;
    state: AttemptState;
    revision: number;
  } | null;
};

export type FtsEntityType = 'capture' | 'attempt' | 'experience' | 'diary'
  | 'topic' | 'resource' | 'memory' | 'conversation';

export type SearchExperienceHit = ExperienceListItem & {
  matchReason: string;
  snippet: string;
  score?: number;
};

export type SearchCaptureHit = {
  id: string;
  rawText: string;
  archived: boolean;
  snippet: string;
  matchField: string;
  score?: number;
  createdAt?: number;
  updatedAt?: number;
};

export type SearchAttemptHit = {
  id: string;
  captureId: string | null;
  step: string;
  state: AttemptState;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  snippet: string;
  matchField: string;
  score?: number;
  updatedAt?: number;
};

export type SearchDiaryHit = {
  id: string;
  dateKey: string;
  title: string;
  status: string;
  snippet: string;
  matchField: string;
  score: number;
  updatedAt: number;
};

export type SearchTopicHit = {
  id: string;
  title: string;
  description: string | null;
  exploringQuestion: string | null;
  archived: boolean;
  snippet: string;
  matchField: string;
  score: number;
  updatedAt: number;
};

export type SearchResourceHit = {
  id: string;
  title: string;
  resourceType: string;
  description: string | null;
  snippet: string;
  matchField: string;
  score: number;
  updatedAt: number;
};

export type SearchMemoryHit = {
  id: string;
  kind: string;
  title: string | null;
  content: string;
  status: string;
  scope: string;
  snippet: string;
  matchField: string;
  score: number;
  updatedAt: number;
};

export type SearchConversationHit = {
  id: string;
  title: string;
  status: string;
  messageCount: number;
  snippet: string;
  matchField: string;
  score: number;
  updatedAt: number;
};

export type SearchUnifiedHit = {
  docKey: string;
  entityType: FtsEntityType;
  id: string;
  title: string;
  snippet: string;
  matchField: string;
  href: string;
  score: number;
  updatedAt: number;
  badge: string;
};

export type SearchResponse = {
  query: string;
  engine?: 'fts5' | 'like_fallback';
  elapsedMs?: number;
  terms?: string[];
  totalHits?: number;
  captures: SearchCaptureHit[];
  attempts: SearchAttemptHit[];
  experiences?: SearchExperienceHit[];
  diaries?: SearchDiaryHit[];
  topics?: SearchTopicHit[];
  resources?: SearchResourceHit[];
  memories?: SearchMemoryHit[];
  conversations?: SearchConversationHit[];
  unified?: SearchUnifiedHit[];
};

export type FtsIndexStats = {
  maintenance?: {
    status: 'ok' | 'pending' | 'failed'; throughSeq: number; latestSeq: number;
    failedAt: number | null; errorCode: string | null; rebuildRequired: boolean;
  } | null;
  consistency?: { ok: boolean; expected: number; missing: number; mismatched: number };
  ready: boolean;
  totalDocs: number;
  counts: Record<FtsEntityType, number>;
  lastIndexedAt: number | null;
};

export type DeletePreview = {
  captureId: string;
  attemptCount: number;
  referencesFromAttempts: number;
  referencesToAttempts: number;
  /** 手动关联（两端任一侧）数量 */
  captureLinkCount?: number;
  /** AI 生成记录数；服务端未部署 AI 时可能缺省 */
  generationCount?: number;
  /** 全部关联日程（含已取消）；服务端未部署日程时可能缺省 */
  scheduleCount?: number;
  /** 关联研究任务数；服务端未部署研究时可能缺省 */
  researchCount?: number;
  /** 这条记录（或其尝试）被哪些经验当作依据；删除前展示正文处理规则 */
  affectedExperiences?: ExperienceImpact[];
  /** 删除的对象本身是经验时的公开详情 */
  experience?: ExperiencePublic | null;
};

export type CreateAttemptInput = {
  step: string;
  state?: AttemptState;
  resultText?: string | null;
  outcome?: AttemptOutcome | null;
  sourceUrl?: string | null;
  operationId: string;
};

// ===== AI 设置与生成 =====

export type AiTestStatus = 'success' | 'failure';

export type AiModelsResponse = {
  configured: boolean;
  enabled: boolean;
  configName: string | null;
  baseUrl: string | null;
  currentModelId: string | null;
  models: string[];
  fetched: boolean;
  note: string | null;
};

export type DiscoverAiModelsResponse = {
  ok: true;
  baseUrl: string;
  models: Array<{ id: string; name?: string }>;
};

export type AssistDraftAttempt = {
  step: string;
  state: 'todo' | 'done';
  resultText: string | null;
  outcome: 'success' | 'failure' | 'undetermined' | null;
};

export type AssistDraft = {
  captureText: string;
  attempts: AssistDraftAttempt[];
  autoOpen?: boolean;
};

export type HistoryProvenancePair = {
  format: string;
  userMessage: string;
  reply: string;
};

export type AssistHistoryEntry = {
  role: 'user' | 'assistant';
  text: string;
  /** 服务端签发的历史来源属性 HMAC 令牌（不可由前端伪造） */
  provenance?: string;
};

export type AssistMemoryGate = {
  global: boolean;
  request: boolean;
  scene: boolean;
  allowed: boolean;
  closed: string[];
};

export type AssistFailureDisclosure = {
  channel: string;
  stage: string;
  sent: false;
  memoryDerivedSent: false;
  upstreamDelivery: 'not_attempted' | 'received' | 'unknown';
  reasons: string[];
};

export type AssistOutboundReport = {
  requestId?: string | null;
  scene?: string;
  allowMemory?: boolean;
  memorySent?: boolean;
  memoryDerivedSent?: boolean;
  memoryGate?: AssistMemoryGate;
  history?: {
    received: number;
    forwarded: number;
    sources?: string[];
    withheld?:
      | number
      | Array<{ index: number; role: 'user' | 'assistant'; source: string; reason: string }>;
    withheldReasons?: string[];
    reasons?: string[];
  };
};

export type AssistCaptureResponse = {
  reply: string;
  draft: AssistDraft | null;
  modelId: string;
  configName: string;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null;
  durationMs: number;
  outbound?: AssistOutboundReport;
  provenance?: HistoryProvenancePair;
  provenanceFormat?: string;
};

export type ServerMemorySettings = {
  longTermMemoryEnabled: boolean;
  source: 'server';
};

export type AiTestResult = {
  status: AiTestStatus;
  testedAt: number;
  modelId: string;
  baseUrl: string;
  durationMs: number;
  errorCode: string | null;
  errorDetail: string | null;
  /** 地址、模型或密钥在测试后发生变化时为 true */
  stale: boolean;
};

export type AiConfig = {
  id: string;
  name: string;
  baseUrl: string;
  modelId: string;
  enabled: boolean;
  allowLocal: boolean;
  hasApiKey: boolean;
  configVersion: number;
  createdAt: number;
  updatedAt: number;
  test: AiTestResult | null;
};

export type AiSettings = {
  configured: boolean;
  config: AiConfig | null;
  masterKey: { path: string; exists: boolean };
  limits: {
    maxCaptureChars: number;
    maxConstraintChars: number;
    timeoutMs: number;
  };
};

export type SaveAiSettingsInput = {
  name: string;
  baseUrl: string;
  modelId: string;
  /** 首次保存必填；已有配置时省略或空字符串表示保留原密钥 */
  apiKey?: string;
  enabled?: boolean;
  allowLocal?: boolean;
};

export type AiSuggestionKind = 'executable' | 'defer' | 'clarify';

export type AiSuggestionSourceRef = {
  attemptId: string;
  note: string;
};

export type AiSuggestion = {
  kind: AiSuggestionKind;
  step: string | null;
  why: string;
  estimatedMinutes: number | null;
  question: string | null;
  /** 新模型会返回；旧记录没有该字段 */
  sources?: AiSuggestionSourceRef[];
};

/** 「参考旧经验」候选尝试 */
export type ExperienceCandidate = {
  id: string;
  captureId: string;
  captureText: string;
  captureArchived: boolean;
  captureRevision: number;
  step: string;
  resultText: string;
  outcome: AttemptOutcome | null;
  observedAt: number | null;
  sourceUrl: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  matchReasons: string[];
};

export type ExperienceCandidatesResponse = {
  captureId: string;
  query: string;
  suggestedQuery: string;
  limit: number;
  total: number;
  candidates: ExperienceCandidate[];
};

/** 预览接口返回的真实来源内容 */
export type ExperiencePreviewSource = {
  attemptId: string;
  captureId: string;
  captureText: string;
  captureRevision: number;
  attemptRevision: number;
  step: string;
  resultText: string;
  outcome: AttemptOutcome | null;
  observedAt: number | null;
  sourceUrl: string | null;
  captureArchived: boolean;
};

export type ExperiencePreview = {
  capture: { id: string; rawText: string; revision: number };
  constraint: string | null;
  config: { id: string; name: string; modelId: string; configVersion: number };
  sources: ExperiencePreviewSource[];
  contextToken: string;
};

/** 生成结果中公开的来源快照；删除的来源不返回正文 */
export type GenerationSource = {
  attemptId: string;
  note: string | null;
  attemptRevision: number | null;
  captureId: string | null;
  step: string | null;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  observedAt: number | null;
  sourceUrl: string | null;
  captureText: string | null;
  currentExists: boolean;
  currentRevision: number | null;
  changed: boolean;
  deleted: boolean;
};

export type AiGenerationStatus =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type AiGeneration = {
  id: string;
  captureId: string;
  captureRevision: number;
  inputText: string;
  constraint: string | null;
  configId: string;
  configVersion: number;
  configName: string;
  modelId: string;
  status: AiGenerationStatus;
  kind: AiSuggestionKind | null;
  suggestion: AiSuggestion | null;
  errorCode: string | null;
  /** 已脱敏，可直接展示 */
  errorMessage: string | null;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null;
  durationMs: number | null;
  adoptedAttemptId: string | null;
  adoptedAt: number | null;
  dismissedAt: number | null;
  isExpired: boolean;
  createdAt: number;
  finishedAt: number | null;
  /** 新接口返回；旧生成记录可能没有 */
  sources?: GenerationSource[];
  sourcesChanged?: boolean;
  contextInvalidated?: boolean;
  contextInvalidReason?: string | null;
};

export type AiConfigStatus =
  | 'unconfigured'
  | 'disabled'
  | 'untested'
  | 'success'
  | 'failure'
  | 'stale';

export const AI_CONFIG_STATUS_LABEL: Record<AiConfigStatus, string> = {
  unconfigured: '未配置',
  disabled: '已停用',
  untested: '待测试',
  success: '连接成功',
  failure: '连接失败',
  stale: '测试已过期',
};

/** 由当前配置实时推导状态徽标（测试是否过期以服务端 stale 为准） */
export function getAiConfigStatus(config: AiConfig | null): AiConfigStatus {
  if (!config) return 'unconfigured';
  if (!config.enabled) return 'disabled';
  if (!config.test) return 'untested';
  if (config.test.stale) return 'stale';
  return config.test.status === 'success' ? 'success' : 'failure';
}

export const AI_GENERATION_STATUS_LABEL: Record<AiGenerationStatus, string> = {
  pending: '正在生成',
  succeeded: '已生成',
  failed: '生成失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

/** 契约 §6 错误分类文案 */
export const AI_ERROR_LABEL: Record<string, string> = {
  unreachable: '地址不可达',
  auth: '认证失败',
  model_unavailable: '模型不可用',
  timeout: '请求超时',
  invalid_response: '响应格式不支持',
  rate_limited: '请求过于频繁',
  redirect_blocked: '地址重定向被拒绝',
  invalid_url: '地址格式不支持',
  local_not_allowed: '本机地址未获允许',
  desktop_offline_remote_blocked: '桌面离线模式已阻止外部出站',
  network_level_not_granted: '当前联网级别未授权此外部请求',
  cancelled: '已取消',
  interrupted: '服务重启中断',
  ai_not_configured: '未配置',
  ai_disabled: '已停用',
  generation_in_progress: '正在生成',
  too_many_generations: '生成任务过多',
  suggestion_expired: '建议已过期',
  not_adoptable: '该建议不能直接采用',
  version_conflict: '念头已更新',
  operation_key_conflict: '操作冲突，请重试',
  test_in_progress: '已有测试正在进行',
  capture_too_long: '念头原文过长',
  constraint_too_long: '补充限制过长',
  invalid_request: '请求格式不正确',
  generation_not_found: '生成记录不存在',
  capture_not_found: '念头不存在',
  context_changed: '预览后内容已变化',
  source_unavailable: '部分来源不可用',
  sources_changed: '建议依据已变化',
  invalid_sources: '请选择 1–3 条旧经验',
  // 阶段回顾
  invalid_range: '时间范围无效',
  invalid_timezone: '时区无效',
  invalid_preset: '范围类型无效',
  invalid_keys: '部分记录不可用',
  records_changed: '记录已变化',
  review_too_large: '内容超过可发送上限',
  no_records: '没有可发送的记录',
  too_many_reviews: '同时进行的回顾过多',
  not_cancellable: '这次回顾无法取消',
  not_savable: '这次回顾暂不能保存',
  review_not_found: '回顾不存在',
};

export function aiErrorText(code?: string | null, fallback?: string | null): string {
  if (code && AI_ERROR_LABEL[code]) return AI_ERROR_LABEL[code];
  if (fallback) return fallback;
  return '请求失败';
}

export type ActivityEventType = 'capture' | 'attempt' | 'result' | 'reference' | 'ai';

export type ActivityEvent = {
  id: string;
  type: ActivityEventType;
  action: string;
  at: number;
  title: string;
  text: string;
  detail: string | null;
  captureId: string;
  attemptId: string | null;
  outcome: AttemptOutcome | null;
  kind: AiSuggestionKind | null;
};

export type ActivityStats = {
  totalEvents: number;
  last7Days: number;
  captures: number;
  attempts: number;
  results: number;
  references: number;
  aiRequests: number;
  aiAdopted: number;
};

export type ActivityFilter = {
  type: 'all' | ActivityEventType;
  label: string;
  count: number;
};

export type ActivityResponse = {
  generatedAt: number;
  total: number;
  events: ActivityEvent[];
  stats: ActivityStats;
  filters: ActivityFilter[];
};

export const ACTIVITY_TYPE_LABEL: Record<ActivityEventType, string> = {
  capture: '念头',
  attempt: '行动',
  result: '结果',
  reference: '引用',
  ai: 'AI',
};

// ===== 阶段回顾（docs/review-api-contract.md） =====

export type ReviewPreset = '7d' | '30d' | 'custom';
export type ReviewStatus = 'pending' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export type ReviewRecordType = 'capture' | 'attempt' | 'reference';
export type ReviewBasis = 'observation' | 'inference';

export type ReviewReason =
  | 'capture_created'
  | 'capture_modified'
  | 'attempt_started'
  | 'attempt_modified'
  | 'attempt_current_ended'
  | 'result_recorded'
  | 'result_time_unknown'
  | 'reference_created';

/** 服务端确认过的时间边界：from 含、to 不含 */
export type ReviewRange = {
  from: number;
  to: number;
  fromIso: string;
  toIso: string;
  fromLocal: string;
  toLocal: string;
  timezone: string;
  preset: ReviewPreset;
  days: number;
  endExclusive: boolean;
};

/** 范围内的一条实际记录（键：capture:… / attempt:… / reference:…） */
export type ReviewRecord = {
  key: string;
  type: ReviewRecordType;
  sourceId: string;
  captureId: string;
  attemptId: string | null;
  relatedAttemptId: string | null;
  title: string;
  text: string;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  state: AttemptState | null;
  createdAt: number;
  updatedAt: number | null;
  observedAt: number | null;
  revision: number;
  captureRevision: number;
  relatedRevision: number | null;
  archived: boolean;
  reasons: ReviewReason[];
  fromAttemptId: string | null;
  toAttemptId: string | null;
  note: string | null;
};

export type ReviewStats = {
  capturesCreated: number;
  capturesModified: number;
  attemptsStarted: number;
  attemptsModified: number;
  attemptsCurrentlyEnded: number;
  resultsRecorded: number;
  resultsMissingObservedAt: number;
  referencesCreated: number;
  totalRecords: number;
};

export type ReviewStatDefinition = {
  key: string;
  label: string;
  value: number;
  definition: string;
};

export type ReviewSections = {
  captures: string[];
  attempts: string[];
  results: string[];
  references: string[];
  modifications: string[];
};

export type ReviewRangeCoverage = {
  totalRecords: number;
  uniqueKeys: number;
  truncated: boolean;
  maxRangeRecords: number;
};

export type ReviewLimits = {
  maxRecords: number;
  maxChars: number;
  maxRangeDays: number;
};

export type ReviewAiConfig = {
  id: string;
  name: string;
  modelId: string;
  configVersion: number;
};

export type ReviewAiSummary = {
  configured: boolean;
  enabled: boolean;
  config: ReviewAiConfig | null;
};

export type ReviewPreviewCoverage = {
  totalRecords: number;
  selectedRecords: number;
  excludedRecords: number;
  selectedChars: number;
  maxRecords: number;
  maxChars: number;
  withinLimit: boolean;
  truncated: boolean;
  sectionCounts: {
    captures: number;
    attempts: number;
    results: number;
    references: number;
    modifications: number;
  };
};

export type ReviewItem = {
  text: string;
  basis: ReviewBasis;
  sourceIds: string[];
};

export type ReviewContent = {
  overview: string;
  attempts: ReviewItem[];
  observations: ReviewItem[];
  connections: ReviewItem[];
  experiences: ReviewItem[];
  uncertainties: string[];
  insufficientData: boolean;
  dataNotes: string | null;
};

/** 保存时的来源快照 + 当前状态；已删除来源不返回正文 */
export type ReviewSource = {
  key: string;
  type: ReviewRecordType;
  sourceId: string;
  captureId: string;
  attemptId: string | null;
  relatedAttemptId: string | null;
  title: string;
  text: string | null;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  state: AttemptState | null;
  observedAt: number | null;
  revision: number;
  captureRevision: number;
  relatedRevision: number | null;
  createdAt: number;
  updatedAt: number | null;
  exists: boolean;
  changed: boolean;
  deleted: boolean;
  currentRevision: number | null;
  currentCaptureRevision: number | null;
  currentRelatedRevision: number | null;
  openCaptureId: string | null;
  openAttemptId: string | null;
};

export type ReviewPublic = {
  id: string;
  status: ReviewStatus;
  range: ReviewRange;
  config: ReviewAiConfig | null;
  stats: ReviewStats | null;
  coverage: ReviewPreviewCoverage | null;
  content: ReviewContent | null;
  sources: ReviewSource[];
  savedAt: number | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null;
  durationMs: number | null;
  contentInvalidated: boolean;
  contentInvalidReason: string | null;
  sourcesChanged: boolean;
  canSave: boolean;
};

export type ReviewListItem = {
  id: string;
  range: ReviewRange;
  savedAt: number;
  createdAt: number;
  overview: string;
  stats: ReviewStats | null;
  contentInvalidated: boolean;
  sourceCount: number;
  changedSourceCount: number;
};

export type ReviewRangeInput = {
  from: number;
  to: number;
  timezone: string;
  preset: ReviewPreset;
};

export type ReviewPreviewInput = ReviewRangeInput & {
  includeKeys: string[];
};

export type CreateReviewInput = ReviewPreviewInput & {
  contextToken: string;
  operationId: string;
};

export type ReviewDailyDay = {
  date: string;
  capturesCount: number;
  attemptsCount: number;
  aiCount: number;
  aiTokens: number;
  aiBreakdown: {
    generations: number;
    reviews: number;
    asks: number;
    research: number;
    assist?: number;
  };
};

export type ReviewDailyResponse = {
  range: ReviewRange;
  today: string;
  days: ReviewDailyDay[];
};

export type ReviewRangeResponse = {
  range: ReviewRange;
  stats: ReviewStats;
  statDefinitions: ReviewStatDefinition[];
  records: ReviewRecord[];
  sections: ReviewSections;
  coverage: ReviewRangeCoverage;
  limits: ReviewLimits;
  ai: ReviewAiSummary;
  generatedAt: number;
};

export type ReviewPreviewResponse = {
  range: ReviewRange;
  stats: ReviewStats;
  config: ReviewAiConfig | null;
  ai: { configured: boolean; enabled: boolean };
  records: ReviewRecord[];
  coverage: ReviewPreviewCoverage;
  contextToken: string;
};

export const REVIEW_PRESET_LABEL: Record<ReviewPreset, string> = {
  '7d': '最近 7 天',
  '30d': '最近 30 天',
  custom: '自定义日期范围',
};

export const REVIEW_STATUS_LABEL: Record<ReviewStatus, string> = {
  pending: '正在生成',
  succeeded: '已生成',
  failed: '生成失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

export const REVIEW_BASIS_LABEL: Record<ReviewBasis, string> = {
  observation: '记录中的观察',
  inference: '模型推断',
};

export const REVIEW_RECORD_TYPE_LABEL: Record<ReviewRecordType, string> = {
  capture: '念头',
  attempt: '行动',
  reference: '引用',
};

export const REVIEW_REASON_LABEL: Record<ReviewReason, string> = {
  capture_created: '新建',
  capture_modified: '修改',
  attempt_started: '开始',
  attempt_modified: '修改',
  attempt_current_ended: '当前已结束',
  result_recorded: '结果',
  result_time_unknown: '结果时间未记录',
  reference_created: '新建引用',
};

// ===== 回顾后的下一步行动（docs/next-action-api-contract.md） =====

/** 下一步行动复用 Attempt；列表/详情接口返回该结构。 */
export type NextActionSource = {
  key: string;
  type: ReviewRecordType;
  sourceId: string;
  attemptId: string | null;
  captureId: string | null;
  title: string | null;
  /** 来源存在时才有；已删除来源不返回正文 */
  text?: string | null;
  resultText?: string | null;
  state: AttemptState | null;
  revision: number | null;
  currentRevision: number | null;
  changed: boolean;
  deleted: boolean;
};

export type NextActionReviewSummary = {
  id: string;
  savedAt: number | null;
  range: ReviewRange | null;
  contentInvalidated: boolean;
  sourcesChanged: boolean;
};

export type NextActionExperience = {
  text: string;
  basis: ReviewBasis;
  sourceIds: string[];
};

export type NextAction = {
  /** = attemptId */
  id: string;
  captureId: string;
  title: string;
  description: string | null;
  estimatedMinutes: number | null;
  state: AttemptState;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  observedAt: number | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  origin: 'review_next_action';
  sourceReviewId: string;
  sourceExperienceIndex: number;
  sourceAttemptId: string | null;
  sourceAttemptRevision: number | null;
  capture: { id: string; rawText: string; revision: number; archivedAt: number | null } | null;
  sourceReview: NextActionReviewSummary | null;
  /** 模型建议正文；保存前展示时必须标「模型推断/建议」 */
  experience: NextActionExperience | null;
  sources: NextActionSource[];
  schedules: ScheduleBlock[];
  canEdit: boolean;
  /** 部分来源已删除时为 true */
  deleted?: boolean;
};

export type NextActionPreviewSourceAttempt = {
  attemptId: string;
  captureId: string | null;
  step: string | null;
  state: AttemptState | null;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  revision: number | null;
  captureRevision: number | null;
  captureText: string | null;
  exists: boolean;
  changed: boolean;
  deleted: boolean;
};

export type NextActionPreviewCapture = {
  id: string;
  rawText: string;
  revision: number;
  archivedAt: number | null;
};

export type NextActionPreviewDefaults = {
  captureId: string;
  title: string;
  description: string | null;
  estimatedMinutes: number | null;
  suggestedDate: string;
  timezone: string;
};

export type NextActionPreview = {
  review: NextActionReviewSummary;
  experienceIndex: number;
  experience: NextActionExperience;
  sourceAttempts: NextActionPreviewSourceAttempt[];
  captures: NextActionPreviewCapture[];
  defaults: NextActionPreviewDefaults;
  contextToken: string;
};

export type NextActionScheduleInput = {
  date: string;
  endDate: string;
  startTime: string;
  endTime: string;
  timezone: string;
  note?: string | null;
  startDisambiguation?: LocalTimeDisambiguation;
  endDisambiguation?: LocalTimeDisambiguation;
  confirmOverlap?: boolean;
  conflictToken?: string | null;
  expectedConflictIds?: string[];
};

export type CreateNextActionInput = {
  captureId: string;
  captureRevision: number;
  experienceIndex: number;
  title: string;
  description: string | null;
  estimatedMinutes: number | null;
  contextToken: string;
  operationId: string;
  schedule: NextActionScheduleInput | null;
};

export type UpdateNextActionInput = {
  title: string;
  description: string | null;
  estimatedMinutes: number | null;
  revision: number;
  operationId: string;
};

export type NextActionConflict = {
  error: 'schedule_conflict' | 'schedule_conflict_changed';
  message: string;
  conflicts: ScheduleBlock[];
  conflictToken: string | null;
  requiresConfirmation: true;
  options?: { changeTime?: boolean; saveUnscheduled?: boolean; viewConflicts?: boolean };
};

/** 创建/更新写接口的错误中文映射（服务端 body.error） */
export const NEXT_ACTION_ERROR_LABEL: Record<string, string> = {
  unauthenticated: '登录已过期，请重新登录。',
  review_not_found: '回顾不存在。',
  review_not_saved: '这条回顾还没有保存，保存后才能创建下一步。',
  invalid_experience_index: '这条经验条目不存在。',
  source_unavailable: '这条经验的来源尝试已删除或不可用，无法创建下一步。',
  source_deleted: '来源已删除，无法继续使用这条经验。',
  sources_changed: '来源记录有变化，请确认后继续。',
  capture_not_found: '念头不存在或已删除。',
  capture_changed: '念头内容已变化，请刷新来源后重试。',
  invalid_title: '标题需为 1–120 字。',
  invalid_description: '行动说明最多 2000 字。',
  invalid_estimated_minutes: '预计耗时需在 1–1440 分钟之间。',
  invalid_schedule_time: '安排时间不正确。',
  invalid_timezone: '时区无效。',
  nonexistent_local_time: '这个本地时间在夏令时切换中不存在，请换一个时间。',
  ambiguous_local_time: '这个本地时间在夏令时切换中出现两次，请选择使用哪一次。',
  schedule_conflict: '与现有安排重叠。',
  schedule_conflict_changed: '冲突安排有变化，请重新确认。',
  operation_key_conflict: '操作冲突，请重新提交。',
  revision_required: '缺少版本信息，请刷新后重试。',
  revision_conflict: '版本冲突：行动刚被其他窗口修改，你的草稿仍保留。',
  next_action_not_found: '下一步行动不存在或已被删除。',
  not_next_action: '这条记录不是下一步行动。',
};

export function nextActionErrorText(code?: string | null, fallback?: string | null): string {
  if (code && NEXT_ACTION_ERROR_LABEL[code]) return NEXT_ACTION_ERROR_LABEL[code];
  if (fallback) return fallback;
  return '请求失败，请重试。';
}

// ===== 日程安排（docs/schedule-api-contract.md） =====

export type ScheduleStatus = 'active' | 'cancelled';
export type FutureScheduleAction = 'keep' | 'cancel';
export type LocalTimeDisambiguation = 'earlier' | 'later';

export type ScheduleAttemptSummary = {
  id: string;
  step: string;
  state: AttemptState;
  captureId: string;
  /** 旧接口没有该字段；缺省视为 manual */
  origin?: AttemptOrigin;
  sourceReviewId?: string | null;
};

export type ScheduleCaptureSummary = {
  id: string;
  rawText: string;
};

export type ScheduleBlock = {
  id: string;
  attemptId: string;
  /** UTC 毫秒 */
  startsAt: number;
  /** UTC 毫秒 */
  endsAt: number;
  /** 安排创建时采用的 IANA 时区 */
  timezone: string;
  note: string | null;
  status: ScheduleStatus;
  revision: number;
  createdAt: number;
  updatedAt: number;
  cancelledAt: number | null;
  attempt: ScheduleAttemptSummary | null;
  capture: ScheduleCaptureSummary | null;
};

export type ScheduleRange = {
  from: string;
  to: string;
  timezone: string;
  fromAt: number;
  toAt: number;
  fromIso: string;
  toIso: string;
};

export type ScheduleRangeResponse = {
  range: ScheduleRange;
  schedules: ScheduleBlock[];
  generatedAt: number;
};

export type AttemptSchedulesResponse = {
  schedules: ScheduleBlock[];
  serverNow: number;
};

/** 创建/修改共用的时间表单字段；日期与时间均为表单所在时区的墙上时间。 */
export type ScheduleFormInput = {
  date: string;
  endDate?: string;
  startTime: string;
  endTime: string;
  timezone: string;
  note?: string | null;
  startDisambiguation?: LocalTimeDisambiguation;
  endDisambiguation?: LocalTimeDisambiguation;
  confirmOverlap?: boolean;
  conflictToken?: string | null;
  expectedConflictIds?: string[];
};

export type CreateScheduleInput = ScheduleFormInput & {
  operationId: string;
};

export type UpdateScheduleInput = ScheduleFormInput & {
  revision: number;
};

export type ScheduleConflictResponse = {
  error: 'schedule_conflict' | 'schedule_conflict_changed';
  message: string;
  conflicts: ScheduleBlock[];
  conflictToken: string;
  requiresConfirmation: true;
};

export type ScheduleAmbiguousTimeBody = {
  error: 'ambiguous_local_time';
  message: string;
  zone: string;
  local: string;
  choices: LocalTimeDisambiguation[];
  /** 服务端可能指出歧义发生在开始或结束字段 */
  field?: 'start' | 'end';
};

export type ScheduleCreateResponse = {
  schedule: ScheduleBlock;
  replayed?: boolean;
};

export type ScheduleUpdateResponse = {
  schedule: ScheduleBlock;
};

export type ScheduleCancelResponse = {
  schedule: ScheduleBlock;
};

export type AttemptDeletePreview = {
  attemptId: string;
  scheduleCount: number;
  activeScheduleCount: number;
  referencesFromAttempts: number;
  referencesToAttempts: number;
  /** 这次结果被哪些经验当作依据；删除前展示会受影响的正文处理 */
  affectedExperiences?: ExperienceImpact[];
};

export const SCHEDULE_STATUS_LABEL: Record<ScheduleStatus, string> = {
  active: '有效',
  cancelled: '已取消',
};

export const STATE_LABEL: Record<AttemptState, string> = {
  todo: '待办',
  in_progress: '进行中',
  done: '已完成',
  interrupted: '已中断',
  cancelled: '已放弃',
};

export const OUTCOME_LABEL: Record<AttemptOutcome, string> = {
  partial: '部分达成',
  success: '成功',
  failure: '失败',
  undetermined: '未判定',
};

export function formatTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ===== 研究一下：GitHub 开源项目调研 =====

export type ResearchStatus =
  | 'searching'
  | 'candidates'
  | 'fetching'
  | 'generating'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

export type ResearchConstraints = {
  goal: string | null;
  environment: string | null;
  language: string | null;
  timeBudget: string | null;
  requirements: string | null;
};

export type ResearchSearchInput =
  | { mode: 'keyword'; query: string; repos: [] }
  | { mode: 'repositories'; query: null; repos: string[] };

export type RepositoryCandidate = {
  id: string;
  fullName: string;
  owner: string;
  name: string;
  description: string | null;
  htmlUrl: string;
  language: string | null;
  archived: boolean;
  fork: boolean;
  defaultBranch: string | null;
  stars: number | null;
  openIssues: number | null;
  pushedAt: string | null;
  updatedAt: string | null;
  createdAt: string | null;
  license: { spdxId: string | null; name: string | null; url: string | null } | null;
  fetchedAt: number;
  via: 'search' | 'direct';
  apiUrl: string;
};

export type CandidateFailure = {
  id: string;
  fullName: string | null;
  input: string;
  code: string;
  detail: string;
  status: number | null;
  resetAt: number | null;
  fetchedAt: number;
  kind?: string;
};

export type ResearchSourceKind = 'repo_meta' | 'readme' | 'license' | 'releases';

export type ResearchSource = {
  sourceKey: string;
  repoFullName: string;
  repoId: string;
  kind: string;
  url: string;
  filePath: string | null;
  refName: string | null;
  commitSha: string | null;
  excerpt: string;
  fetchedAt: number;
  status: 'ok' | 'missing' | 'failed' | string;
  errorCode: string | null;
  errorDetail: string | null;
};

export type ResearchCitation = { text: string; sourceIds: string[] };

export type ResearchProject = {
  repo: string;
  summary: string;
  matches: ResearchCitation[];
  gaps: ResearchCitation[];
  unknowns: string[];
  licenseNote: string;
};

export type ResearchExperiment = {
  title: string;
  description: string;
  estimatedMinutes: number | null;
  repo: string;
  sourceIds: string[];
  verifies: string;
};

export type ResearchResult = {
  summary: string;
  projects: ResearchProject[];
  experiments: ResearchExperiment[];
  insufficient: boolean;
  limitations: string[];
};

export type ResearchStats = {
  github: {
    requests: number;
    searchRequests: number;
    detailRequests: number;
    byRepo: Record<string, number>;
  } | null;
  candidates: number;
  selected: number;
  sourceCount: number;
  sourcesSent: number;
  failedRepos: number;
  missingSources: number;
  promptChars: number;
};

export type ResearchAttemptLink = {
  attemptId: string;
  experimentIndex: number;
  title: string;
  state: AttemptState;
  createdAt: number;
};

export type ResearchPublic = {
  id: string;
  captureId: string;
  captureRevision: number;
  captureText: string;
  question: string;
  constraints: ResearchConstraints | null;
  search: { mode: string; query: string | null; repos: string[]; display: string };
  status: ResearchStatus;
  revision: number;
  savedAt: number | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  limits: {
    maxCandidates: number;
    maxSelected: number;
    maxRepoInputs: number;
    maxQuestionChars: number;
    maxConstraintChars: number;
    maxReadmeChars: number;
    maxPromptChars: number;
    concurrency: number;
    githubTimeoutMs: number;
    githubRetries: number;
    modelTimeoutMs: number;
    modelMaxOutputTokens: number;
  };
  candidates: RepositoryCandidate[];
  candidateFailures: CandidateFailure[];
  candidatesFetchedAt: number | null;
  candidatesTotal: number | null;
  candidatesRate: { limit: number | null; remaining: number | null; resetAt: number | null } | null;
  selectedCandidateIds: string[];
  sources: ResearchSource[];
  result: ResearchResult | null;
  config: { id: string | null; name: string | null; modelId: string | null; version: number | null };
  usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null;
  durationMs: number | null;
  stats: ResearchStats | null;
  errorCode: string | null;
  errorMessage: string | null;
  errorDetail: string | null;
  failed: CandidateFailure[];
  attempts: ResearchAttemptLink[];
  sentSourceIds: string[];
  canCancel: boolean;
  canSave: boolean;
  canSelect: boolean;
  canRetrySearch: boolean;
  canRetryFetch: boolean;
  canRetryGenerate: boolean;
  saved: boolean;
};

export type ResearchPreview = {
  capture: { id: string; rawText: string; revision: number };
  question: string;
  constraints: ResearchConstraints;
  search: ResearchSearchInput & { mode: 'keyword' | 'repositories' };
  searchDisplay: string;
  limits: ResearchPublic['limits'];
  estimatedGithubRequests: number;
  maxDetailRequests: number;
  modelCalls: number;
  ai: {
    configured: boolean;
    enabled: boolean;
    config: { id: string; name: string; modelId: string; version: number } | null;
  };
  github: { hasToken: boolean; apiBase: string };
  modelInput: {
    question: string;
    constraints: ResearchConstraints;
    note: string;
  };
  contextToken: string;
};

export type ResearchListItem = {
  id: string;
  captureId?: string;
  question: string;
  status: ResearchStatus;
  savedAt: number | null;
  createdAt: number;
  revision?: number;
  summary?: string | null;
  attemptCount?: number;
  errorCode?: string | null;
};

export type ResearchAttemptDetail = {
  exists: boolean;
  id: string;
  question: string | null;
  status: string | null;
  savedAt: number | null;
  experimentIndex: number;
  suggestion: {
    title?: string;
    description?: string;
    estimatedMinutes?: number | null;
    repo?: string;
    verifies?: string;
    sourceIds?: string[];
  } | null;
  sources: ResearchSource[];
  deleted: boolean;
};

export const RESEARCH_STATUS_LABEL: Record<ResearchStatus, string> = {
  searching: '正在检索 GitHub',
  candidates: '候选已就绪',
  fetching: '正在读取仓库资料',
  generating: '正在生成对比',
  succeeded: '对比已生成',
  failed: '未完成',
  cancelled: '已取消',
  interrupted: '已中断',
};

export const RESEARCH_SOURCE_KIND_LABEL: Record<string, string> = {
  repo_meta: '元数据（本次实际查到）',
  readme: 'README（作者声明）',
  license: '许可证（检测结果）',
  releases: '发布信息（本次实际查到）',
};

export const RESEARCH_ERROR_TEXT: Record<string, string> = {
  rate_limited: 'GitHub 请求额度已用完',
  timeout: '请求超时',
  not_found: 'GitHub 资源不存在（404）',
  auth: 'GitHub Token 认证失败',
  forbidden: 'GitHub 拒绝了请求',
  unreachable: 'GitHub 地址不可达',
  invalid_response: '响应格式不支持',
  invalid_repo: '仓库地址不合法',
  cancelled: '已取消',
  interrupted: '服务重启中断',
  no_candidates: '没有找到可用仓库',
  all_repos_failed: '所选仓库均读取失败',
  ai_not_configured: '未配置 AI 模型',
  ai_disabled: 'AI 模型已停用',
  ai_failed: '模型生成失败',
  sources_changed: '研究资料已变化',
  version_conflict: '研究版本已变化',
  research_not_found: '研究不存在',
  experiment_not_found: '小实验建议不存在',
  not_adoptable: '这次研究暂时不能采用',
  too_many_research: '同时进行的研究过多',
  research_running: '研究正在进行',
  not_selectable: '当前状态不能选择候选',
  not_retryable: '当前状态不能重试',
  no_selection: '还没有选择候选仓库',
  no_sources: '还没有可用资料',
  not_savable: '研究结果尚未生成',
  invalid_selection: '请选择 1–3 个仓库',
  invalid_question: '研究问题不正确',
  invalid_search: '检索条件不正确',
  context_changed: '预览后内容或配置已变化',
  operation_key_conflict: '操作冲突，请重试',
};

export function researchErrorText(code?: string | null, fallback?: string | null): string {
  if (code && RESEARCH_ERROR_TEXT[code]) return RESEARCH_ERROR_TEXT[code];
  if (fallback) return fallback;
  return '请求失败';
}

// 生成稳定操作 ID（重复点击/网络重试共用）
export function newOperationId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID();
  }
  return `op-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// ===== 问我的记录（docs/ask-api-contract.md） =====

export type AskCandidateType = 'attempt' | 'capture';
export type AskQueryStatus = 'pending' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
export type AskBasis = 'observation' | 'inference';
export type AskMatchKind = 'direct' | 'relation' | 'expanded';

export const ASK_MAX_QUESTION_CHARS = 500;
export const ASK_MAX_RECORDS = 8;
export const ASK_DEFAULT_CANDIDATES = 20;
export const ASK_MAX_SUGGESTION_TERMS = 5;
export const ASK_MAX_SUGGESTION_TERM_CHARS = 40;

export type AskRange = {
  from: number | null;
  to: number | null;
  fromLocal: string | null;
  toLocal: string | null;
};

export type AskCandidate = {
  sourceKey: string;
  type: AskCandidateType;
  id: string;
  captureId: string;
  title: string;
  snippet: string;
  date: number | null;
  dateKind: 'observed' | 'created';
  state: AttemptState | null;
  outcome: AttemptOutcome | null;
  archived: boolean;
  matchReasons: string[];
  matchKind: AskMatchKind;
  /** 由 expanded 检索词命中的词；direct/relation 候选也可能带扩展词命中。 */
  matchedKeywords?: string[];
  referenceCount: number;
  openHref: string;
};

export type AskAiConfig = {
  id: string;
  name: string;
  modelId: string;
  configVersion: number;
};

export type AskAiSummary = {
  configured: boolean;
  enabled: boolean;
  config: AskAiConfig | null;
};

export type AskSearchResponse = {
  question: string;
  keywords: string[];
  suggestedKeywords: string;
  range: AskRange;
  total: number;
  limit: number;
  candidates: AskCandidate[];
  ai: AskAiSummary;
  generatedAt: number;
  /** 本次检索实际使用的扩展词（服务端回显）。 */
  expandedKeywords?: string[];
};

export type AskKeywordSuggestionsResponse = {
  question: string;
  keywords: string[];
  terms: string[];
  config: AskAiConfig;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null;
  durationMs: number;
  generatedAt: number;
  /** 带 topicId 时服务端返回的主题范围摘要；模型本身不接收主题信息。 */
  topic?: TopicAskScope | null;
  replayed?: boolean;
};

export type AskKeywordSuggestInput = {
  operationId: string;
  question: string;
  keywords?: string;
  topicId?: string | null;
  scopeHash?: string | null;
  configVersion: number;
};

export type AskRecord = {
  sourceKey: string;
  type: AskCandidateType;
  id: string;
  captureId: string;
  title: string;
  text: string;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  state: AttemptState | null;
  observedAt: number | null;
  createdAt: number;
  revision: number;
  captureRevision: number;
  captureText: string;
  archived: boolean;
};

export type AskPreviewCoverage = {
  selectedRecords: number;
  selectedChars: number;
  maxRecords: number;
  maxChars: number;
  withinLimit: boolean;
};

export type AskPreviewResponse = {
  question: string;
  keywords: string[];
  range: AskRange;
  config: AskAiConfig | null;
  ai: { configured: boolean; enabled: boolean };
  records: AskRecord[];
  coverage: AskPreviewCoverage;
  contextToken: string;
  /** 带 topicId 提问时服务端返回的主题范围（仅展示，不可伪造） */
  scope?: TopicAskScope | null;
};

export type AskPoint = {
  text: string;
  basis: AskBasis;
  condition: string | null;
  sourceIds: string[];
};

export type AskContradictionSide = {
  sourceId: string;
  condition: string;
};

export type AskContradiction = {
  text: string;
  sides: AskContradictionSide[];
};

export type AskAnswer = {
  summary: string;
  points: AskPoint[];
  contradictions: AskContradiction[];
  missing: string[];
  insufficientEvidence: boolean;
};

export type AskSourceSnapshot = {
  sourceKey: string;
  type: AskCandidateType;
  id: string;
  captureId: string;
  title: string;
  text: string;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  state: AttemptState | null;
  observedAt: number | null;
  createdAt: number | null;
  revision: number;
  captureRevision: number;
  captureText: string;
  archived: boolean;
  deleted?: boolean;
};

export type AskSourcePublic = {
  sourceKey: string;
  type: AskCandidateType;
  id: string;
  captureId: string;
  title: string | null;
  text: string | null;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  state: AttemptState | null;
  observedAt: number | null;
  createdAt: number | null;
  archived: boolean;
  exists: boolean;
  changed: boolean;
  deleted: boolean;
  openHref: string | null;
  graphHref: string | null;
  canReuse: boolean;
};

export type AskPublic = {
  id: string;
  question: string;
  keywords: string[];
  range: AskRange;
  status: AskQueryStatus;
  answer: AskAnswer | null;
  sources: AskSourcePublic[];
  config: AskAiConfig | null;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number } | null;
  durationMs: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
  answerInvalidated: boolean;
  answerInvalidReason: string | null;
  hiddenPointCount: number;
  canCancel: boolean;
  /** 带 topicId 提问时返回的主题范围 */
  scope?: TopicAskScope | null;
};

export type AskListItem = {
  id: string;
  question: string;
  status: AskQueryStatus;
  createdAt: number;
  finishedAt: number | null;
  summary: string | null;
  sourceCount: number;
  deletedSourceCount: number;
  insufficientEvidence: boolean;
};

export type AskSearchParams = {
  question: string;
  keywords?: string;
  from?: number | null;
  to?: number | null;
  limit?: number;
  expandedKeywords?: string[];
};

export type AskPreviewInput = {
  question: string;
  keywords: string;
  from: number | null;
  to: number | null;
  sourceKeys: string[];
  /** 主题范围；提供时服务端强制 allowed source scope */
  topicId?: string | null;
};

export type CreateAskQueryInput = AskPreviewInput & {
  contextToken: string;
  operationId: string;
};

export const ASK_STATUS_LABEL: Record<AskQueryStatus, string> = {
  pending: '正在回答',
  succeeded: '已回答',
  failed: '生成失败',
  cancelled: '已取消',
  interrupted: '已中断',
};

export const ASK_TYPE_LABEL: Record<AskCandidateType, string> = {
  attempt: '行动',
  capture: '念头',
};

export const ASK_BASIS_LABEL: Record<AskBasis, string> = {
  observation: '记录中的观察',
  inference: '模型推断',
};

export const ASK_ERROR_LABEL: Record<string, string> = {
  timeout: '模型请求超时',
  invalid_response: '回答格式不支持',
  ai_not_configured: '尚未配置 AI 模型',
  ai_disabled: 'AI 模型已停用',
  context_changed: '核对后记录或配置有变化',
  config_changed: '模型配置已变化',
  topic_scope_changed: '主题范围已变化',
  ai_failed: '模型请求失败',
  sources_unavailable: '部分来源已被删除或不可访问',
  query_too_large: '记录过多或内容过长',
  too_many_queries: '同时进行的提问过多',
  operation_key_conflict: '操作冲突，请重试',
  query_not_found: '这次提问不存在',
  not_cancellable: '这次提问已结束，无法取消',
  invalid_question: '问题不能为空或过长',
  invalid_keywords: '关键词过长',
  invalid_range: '日期范围无效',
  invalid_sources: '请选择 1–8 条记录',
  source_out_of_scope: '所选记录不在这个主题的范围内，请重新选择',
  topic_not_found: '主题不存在或已删除',
  cancelled: '已取消',
  interrupted: '服务重启中断',
};

export function askErrorText(code?: string | null, fallback?: string | null): string {
  if (code && ASK_ERROR_LABEL[code]) return ASK_ERROR_LABEL[code];
  if (fallback) return fallback;
  return '请求失败';
}

// ===== 知识网络（只读投影） =====

export type GraphNodeType =
  | 'capture'
  | 'experience'
  | 'attempt'
  | 'research'
  | 'review'
  | 'schedule'
  | 'resource'
  | 'topic'
  | 'plan';

export type GraphNode = {
  id: string;
  type: GraphNodeType;
  label: string;
  detail: string;
  createdAt: number;
  state: string | null;
  archived: boolean;
  href: string;
  degree: number;
  captureId?: string | null;
  captureLabel?: string | null;
  resultText?: string | null;
  observedAt?: number | null;
  outcome?: string | null;
  sourceUrl?: string | null;
  origin?: string | null;
  startsAt?: number | null;
  endsAt?: number | null;
};

export type GraphLink = {
  id: string;
  source: string;
  target: string;
  type:
    | 'contains'
    | 'references'
    | 'related'
    | 'researches'
    | 'adopted'
    | 'scheduled'
    | 'reviews'
    | 'evidence'
    | 'used'
    | 'context';
  label: string;
};

export type GraphResponse = {
  stats: {
    captures: number;
    experiences?: number;
    attempts: number;
    research: number;
    reviews: number;
    schedules: number;
    links: number;
    manualLinks?: number;
  };
  nodes: GraphNode[];
  links: GraphLink[];
  meta?: {
    scope: 'global' | 'local';
    limit: number | null;
    totalCaptures: number;
    shownCaptures: number;
    totalExperiences?: number;
    shownExperiences?: number;
    truncated: boolean;
    focus: string | null;
    depth: 1 | 2 | null;
  };
};

export type GraphSearchHit = {
  node: GraphNode;
  captureId: string | null;
  captureLabel: string | null;
  matchField: string;
  snippet: string;
  archived: boolean;
};

export type GraphSearchResponse = {
  query: string;
  archived: boolean;
  types: GraphNodeType[];
  total: number;
  results: GraphSearchHit[];
};

export const GRAPH_TYPE_LABEL: Record<GraphNodeType, string> = {
  capture: '念头',
  experience: '经验',
  attempt: '行动',
  resource: '资料',
  research: '研究',
  review: '回顾',
  schedule: '日程',
  topic: '主题',
  plan: '计划',
};

// ===== 念头关联（有方向的链接 + 反链） =====

export type CaptureLinkCapture = {
  id: string;
  rawText: string;
  summary: string;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  archived: boolean;
  kind?: 'thought' | 'experience';
  title?: string;
  href?: string;
};

export type CaptureLinkItem = {
  id: string;
  fromCaptureId: string;
  toCaptureId: string;
  note: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  direction: 'out' | 'in';
  capture: CaptureLinkCapture;
};

export type CaptureLinksResponse = {
  captureId: string;
  out: CaptureLinkItem[];
  in: CaptureLinkItem[];
  counts: { out: number; in: number };
};

export type CaptureLinkCandidate = CaptureLinkCapture & {
  snippet: string;
  alreadyLinked: boolean;
};

export type CaptureLinkCandidatesResponse = {
  query: string;
  excludeId: string | null;
  total: number;
  limit: number;
  captures: CaptureLinkCandidate[];
};

export type CaptureReferenceOut = {
  id: string;
  note: string | null;
  snapshotResultText: string | null;
  snapshotRevision: number;
  createdAt: number;
  from: { id: string; step: string; state: AttemptState };
  to: {
    id: string;
    step: string;
    state: AttemptState;
    resultText: string | null;
    outcome: AttemptOutcome | null;
    revision: number;
    captureId: string;
    captureText: string;
    archived: boolean;
    updatedSinceSnapshot: boolean;
  };
};

export type CaptureReferenceIn = {
  id: string;
  note: string | null;
  snapshotResultText: string | null;
  snapshotRevision: number;
  createdAt: number;
  from: {
    id: string;
    step: string;
    state: AttemptState;
    captureId: string;
    captureText: string;
    archived: boolean;
  };
  to: {
    id: string;
    step: string;
    state: AttemptState;
    resultText: string | null;
    outcome: AttemptOutcome | null;
    revision: number;
  };
};

export type CaptureReferencesResponse = {
  captureId: string;
  out: CaptureReferenceOut[];
  in: CaptureReferenceIn[];
  counts: { out: number; in: number };
};

// ===== 经验笔记（用户明确保存的理解） =====

export type ExperienceModelBasis = 'observation' | 'inference';
export type ExperienceOriginKind = 'ask' | 'attempt' | 'manual';

export type ExperienceSource = {
  sourceKey: string;
  type: 'attempt' | 'capture';
  id: string;
  captureId: string | null;
  title: string;
  text: string;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  state: AttemptState | null;
  observedAt: number | null;
  deleted: boolean;
  exists: boolean;
  changed: boolean;
  kind: 'attempt' | 'thought' | 'experience' | 'unknown';
  openHref: string | null;
  graphHref: string | null;
  canReference: boolean;
  addedAt: number;
};

export type ExperienceAttempt = {
  id: string;
  title: string;
  state: AttemptState;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  observedAt: number | null;
  createdAt: number;
  adoptedVersion: number;
  adoptedTitle: string;
  adoptedUnderstanding: string;
  basisSourceKeys: string[];
  deleted: boolean;
};

export type ExperiencePublic = {
  id: string;
  title: string;
  understanding: string;
  conditions: string;
  limitations: string;
  derivation: {
    by: 'model' | 'user';
    modelBasis: ExperienceModelBasis | null;
    originKind: ExperienceOriginKind;
    originQueryId: string | null;
    originPointIndex: number | null;
    originAttemptId: string | null;
    contextCaptureId: string | null;
    confirmNote: string;
  };
  needsRevision: boolean;
  revisionReason: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  archived: boolean;
  sources: ExperienceSource[];
  sourceCount: number;
  changedSourceCount: number;
  deletedSourceCount: number;
  hasPracticeResult: boolean;
  attempts: ExperienceAttempt[];
  linkCount: number;
  canEdit: boolean;
};

export type ExperienceListItem = {
  id: string;
  title: string;
  summary: string;
  conditions: string;
  limitations: string;
  revision: number;
  updatedAt: number;
  createdAt: number;
  archived: boolean;
  needsRevision: boolean;
  revisionReason: string | null;
  sourceCount: number;
  attemptCount: number;
  hasPracticeResult: boolean;
  derivationBy: 'model' | 'user';
};

export type ExperienceDraftSource = {
  sourceKey: string;
  type: 'attempt' | 'capture';
  id: string;
  captureId: string | null;
  title: string;
  text: string;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  state: AttemptState | null;
  observedAt: number | null;
  kind: 'attempt' | 'thought' | 'experience';
  openHref: string | null;
  exists: boolean;
  changed: boolean;
};

export type ExperienceDraft = {
  originKind: ExperienceOriginKind;
  title: string;
  understanding: string;
  conditions: string;
  limitations: string;
  by: 'model' | 'user';
  modelBasis: ExperienceModelBasis | null;
  originQueryId: string | null;
  originPointIndex: number | null;
  originAttemptId: string | null;
  contextCaptureId: string | null;
  sources: ExperienceDraftSource[];
  hint: string;
};

export type ExperienceImpact = {
  id: string;
  title: string;
  deletedSourceCount: number;
  willClearUnderstanding: boolean;
};

export type ExperienceAttemptRef = {
  experienceId: string;
  adoptedVersion: number;
  adoptedTitle: string;
  adoptedUnderstanding: string;
  deleted: boolean;
  exists: boolean;
  archived: boolean;
  currentVersion: number | null;
  changed: boolean;
};

export type ExperienceDeletePreview = {
  experienceId: string;
  title: string;
  sourceCount: number;
  attemptCount: number;
  linkCount: number;
  sources: Array<{ title: string; type: string; exists: boolean }>;
  attempts: Array<{ id: string; title: string; resultText: string | null; outcome: string | null }>;
};

export const EXPERIENCE_MODE_LABEL: Record<'model' | 'user', string> = {
  model: '由模型整理',
  user: '由你自己整理',
};

export const EXPERIENCE_ERROR_LABEL: Record<string, string> = {
  experience_not_found: '这份经验已不存在',
  source_required: '至少关联一条仍可访问的原记录',
  source_unavailable: '有来源记录已不可访问',
  point_not_found: '这条观点已不存在',
  point_sources_unavailable: '观点引用的原始记录已不可访问',
  attempt_result_required: '这次尝试还没有实际结果',
  revision_conflict: '这份经验已在别处修改',
  revision_required: '缺少版本信息，请刷新后再保存',
  operation_conflict: '操作编号已用于另一份内容',
  experience_version_conflict: '经验刚刚被修改',
  experience_archived: '这份经验已归档',
  basis_source_unavailable: '选中的原始尝试已不可用',
  capture_unavailable: '请选择一个仍可用的念头',
  ask_not_found: '这次问答已不存在',
  ask_not_succeeded: '这次问答还没有生成完成',
  context_unavailable: '所属念头已不可用',
};

export function experienceErrorText(code?: string | null, fallback?: string | null): string {
  if (code && EXPERIENCE_ERROR_LABEL[code]) return EXPERIENCE_ERROR_LABEL[code];
  if (fallback) return fallback;
  return '操作失败，请稍后重试';
}

// ===== 主题工作台（docs/topic-api-contract.md） =====

export type TopicMemberType = 'thought' | 'experience';

/** 主题中的一个成员记录。经验成员与普通念头共用 captureId，但展示字段不同。 */
export type TopicMember = {
  captureId: string;
  type: TopicMemberType;
  title: string;
  summary: string;
  rawText: string | null;
  createdAt: number;
  updatedAt: number | null;
  archived: boolean;
  archivedAt: number | null;
  addedAt: number | null;
  /** 经验：直接依据数；普通念头为 null */
  sourceCount: number | null;
  /** 经验：是否已有实践结果；普通念头为 false */
  hasPracticeResult: boolean;
  /** 经验：是否需要核对来源 */
  needsRevision: boolean;
  experienceId: string | null;
  openHref: string | null;
};

/** 主题聚合的尝试：只来自普通念头成员。 */
export type TopicAttempt = Attempt & {
  captureText: string;
  captureArchived: boolean;
  captureArchivedAt?: number | null;
  /** 后端明确标出是否已记录结果；旧响应缺省时由 resultText/outcome/observedAt/state 推导 */
  resultRecorded?: boolean;
  /** 契约 §5 的服务端三态：recorded / pending_no_result / cancelled */
  resultState?: 'recorded' | 'pending_no_result' | 'cancelled';
  href?: string;
};

export type TopicNextAttempt = TopicAttempt | null;

export type Topic = {
  id: string;
  name: string;
  description?: string | null;
  category?: string | null;
  exploringQuestion: string | null;
  continueNote: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  archived: boolean;
  memberCount: number;
  thoughtCount: number;
  experienceCount: number;
  /** 主题成员普通念头下的全部尝试数（后端可选返回） */
  attemptCount: number;
  /** 主题范围记录数（普通念头 + 直接尝试，后端可选返回） */
  recordCount: number;
  lastAttemptAt: number | null;
  nextAttempt: TopicNextAttempt;
  /** 固定尝试失效时后端返回的原因；显示后允许清除 */
  nextAttemptClearedReason: string | null;
  members: TopicMember[];
};

export type CreateTopicInput = {
  name: string;
  description?: string | null;
  category?: string | null;
  exploringQuestion?: string | null;
  continueNote?: string | null;
  operationId?: string;
};

export type UpdateTopicInput = {
  name?: string;
  description?: string | null;
  category?: string | null;
  exploringQuestion?: string | null;
  continueNote?: string | null;
  revision: number;
  operationId?: string;
};

export type TopicCandidate = {
  captureId: string;
  type: TopicMemberType;
  title: string;
  summary: string;
  createdAt: number;
  updatedAt: number | null;
  archived: boolean;
  sourceCount: number | null;
  hasPracticeResult: boolean;
  needsRevision: boolean;
  alreadyMember: boolean;
  openHref: string | null;
};

export type TopicMemberCandidatesResponse = {
  query: string;
  type: 'all' | TopicMemberType;
  total: number;
  limit: number;
  nextCursor: string | null;
  candidates: TopicCandidate[];
};

export type TopicAttemptsResponse = {
  attempts: TopicAttempt[];
  total: number | null;
  nextCursor: string | null;
  hasMore: boolean;
  nextAttemptClearedReason: string | null;
  offset?: number;
  limit?: number;
};

export type TopicDeletePreview = {
  topicId: string;
  name: string;
  memberCount: number;
  thoughtCount: number;
  experienceCount: number;
  attemptCount: number;
  nextAttemptStep: string | null;
};

export type CaptureTopic = {
  id: string;
  name: string;
  archived: boolean;
  archivedAt: number | null;
  exploringQuestion: string | null;
};

export type CaptureTopicsResponse = {
  captureId: string;
  topics: CaptureTopic[];
};

export type AddTopicMembersResponse = {
  added: number;
  skipped: number;
  topic: Topic | null;
};

/** 主题提问范围：默认只含成员普通念头及直接尝试，经验依据需手动加入。 */
export type TopicAskScope = {
  topicId: string;
  /** 契约字段名 topicTitle；前端统一读取 topicName 展示 */
  topicTitle?: string;
  topicName: string;
  /** allowed scope 中去重后的可用来源总数（服务端计算，客户端不可伪造） */
  allowedSourceCount: number;
  scopeHash?: string;
  topicRevision?: number;
  /** 普通念头数 */
  thoughtCount: number;
  /** 这些念头下的直接尝试数（服务端可选返回） */
  attemptCount: number;
  /** 主题中的经验成员数（默认不发送） */
  experienceCount: number;
  /** 默认范围记录数；缺省时使用 allowedSourceCount */
  recordCount: number;
};

export type TopicAskCandidatesResponse = AskSearchResponse & {
  topic: { id: string; name: string } | null;
  scope: TopicAskScope | null;
};

export type TopicAskSource = {
  sourceKey: string;
  type: 'attempt' | 'capture';
  id: string;
  captureId: string;
  title: string;
  text: string;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  state: AttemptState | null;
  observedAt: number | null;
  archived: boolean;
  deleted: boolean;
  /** 由来：例如「经验《…》的直接依据」 */
  originLabel: string | null;
  openHref: string | null;
};

export type TopicAskExperience = {
  id: string;
  title: string;
  summary: string;
  needsRevision: boolean;
  hasPracticeResult: boolean;
  sourceCount: number;
  derivationBy: 'model' | 'user' | null;
  /** 属于 allowed scope、可直接用于 /api/ask/preview 的来源 */
  selectableSourceKeys: string[];
  sources: TopicAskSource[];
};

export type TopicAskExperiencesResponse = {
  topic: { id: string; name: string } | null;
  experiences: TopicAskExperience[];
};

export const TOPIC_MEMBER_TYPE_LABEL: Record<TopicMemberType, string> = {
  thought: '念头',
  experience: '经验',
};

export type TopicAttemptDisplayState = 'waiting' | 'recorded' | 'cancelled';

export const TOPIC_ATTEMPT_STATUS_LABEL: Record<TopicAttemptDisplayState, string> = {
  waiting: '等待记录结果',
  recorded: '已记录结果',
  cancelled: '已取消',
};

/** 三态标签：无结果绝不推断为失败。 */
export function topicAttemptDisplayState(attempt: {
  state: AttemptState;
  resultText?: string | null;
  outcome?: AttemptOutcome | null;
  observedAt?: number | null;
  resultRecorded?: boolean;
  resultState?: 'recorded' | 'pending_no_result' | 'cancelled';
}): TopicAttemptDisplayState {
  if (attempt.resultState === 'cancelled' || attempt.state === 'cancelled') return 'cancelled';
  if (attempt.resultState === 'recorded') return 'recorded';
  if (attempt.resultState === 'pending_no_result') return 'waiting';
  if (
    attempt.resultRecorded === true ||
    Boolean(attempt.resultText && attempt.resultText.trim())
  ) {
    return 'recorded';
  }
  return 'waiting';
}

export const TOPIC_ERROR_LABEL: Record<string, string> = {
  topic_not_found: '主题不存在或已删除',
  topic_archived: '主题已归档',
  invalid_topic_name: '主题名称需为 1–80 字',
  invalid_exploring_question: '探索问题最多 500 字',
  invalid_continue_note: '继续备注最多 500 字',
  revision_conflict: '主题刚被其他窗口修改，你的输入仍保留',
  revision_required: '缺少版本信息，请刷新后重试',
  operation_key_conflict: '操作冲突，请重试',
  member_not_found: '这条记录已不在主题中',
  member_not_in_topic: '这条尝试不属于主题成员',
  capture_not_found: '记录不存在或已删除',
  capture_archived: '记录已归档',
  attempt_not_available: '固定尝试已失效',
  next_attempt_invalid: '这个尝试不能固定为下次继续',
  duplicate_topic_member: '这条记录已在主题中',
  too_many_topics: '同时存在的主题过多',
  invalid_cursor: '分页位置已失效，请刷新',
};

export function topicErrorText(code?: string | null, fallback?: string | null): string {
  if (code && TOPIC_ERROR_LABEL[code]) return TOPIC_ERROR_LABEL[code];
  if (fallback) return fallback;
  return '操作失败，请稍后重试';
}

// ===== 主题 Markdown 导出（docs/topic-export-api-contract.md） =====

/** ZIP 中条目的实体类型：三个元数据文件 + 三类记录。 */
export type TopicExportEntityType =
  | 'index'
  | 'readme'
  | 'manifest'
  | 'thought'
  | 'experience'
  | 'attempt';

export type TopicExportTopic = {
  id: string;
  title: string;
  revision: number;
  archived: boolean;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
};

/** 预览文件清单与 manifest.json 的 files[] 共用形状。 */
export type TopicExportFileEntry = {
  path: string;
  entityType: TopicExportEntityType;
  entityId: string | null;
  title: string;
  archived: boolean;
  basis: boolean;
  revision: number | null;
};

/** 可追加的一跳直接依据；已删除来源仍会出现，但不可选。 */
export type TopicExportBasisCandidate = {
  sourceKey: string;
  entityType: 'thought' | 'attempt';
  entityId: string;
  title: string;
  summary: string;
  sourceExperienceId: string;
  sourceExperienceTitle: string;
  referencedBy: string[];
  deleted: boolean;
  selectable: boolean;
  reason: string;
};

export type TopicExportCounts = {
  thoughts: number;
  experiences: number;
  attempts: number;
  basisThoughts: number;
  basisExperiences: number;
  basisAttempts: number;
  files: number;
  manualLinks: number;
  attemptReferences: number;
  experienceSources: number;
  experienceAdoptions: number;
};

export type TopicExportArchivedCounts = {
  members: number;
  thoughts: number;
  experiences: number;
};

export type TopicExportOmittedRelations = {
  total: number;
  byType: {
    manualLink: number;
    attemptReference: number;
    experienceSource: number;
    experienceAdoption: number;
  };
};

export type TopicExportLimitKey = 'files' | 'attempts' | 'bytes';

export type TopicExportLimits = {
  maxFiles: number;
  maxAttempts: number;
  maxBytes: number;
  maxBasisKeys: number;
  exceeded: TopicExportLimitKey[];
};

export type TopicExportScope = {
  includeArchived: boolean;
  includeBasisKeys: string[];
  counts: TopicExportCounts;
  archived: TopicExportArchivedCounts;
  files: TopicExportFileEntry[];
  basisCandidates: TopicExportBasisCandidate[];
  omittedRelations: TopicExportOmittedRelations;
  estimatedBytes: number;
  limits: TopicExportLimits;
  warnings: string[];
};

export type TopicExportPreview = {
  topic: TopicExportTopic;
  scope: TopicExportScope;
  scopeHash: string;
  canExport: boolean;
};

export type TopicExportPreviewInput = {
  includeArchived?: boolean;
  includeBasisKeys?: string[];
};

export type TopicExportDownloadInput = {
  includeArchived: boolean;
  includeBasisKeys: string[];
  expectedScopeHash: string;
};

export type TopicExportDownloadResult = {
  blob: Blob;
  filename: string;
};

// ===== 工作区计划、AI 规划草案与实践记录（docs/workspace-api-contract.md） =====

export type WorkspacePage<T> = {
  items: T[];
  limit: number;
  offset: number;
  nextOffset: number | null;
};

export type PlanStatus = 'active' | 'paused' | 'completed' | 'abandoned';
export type PlanDraftStatus = 'pending' | 'deferred' | 'accepted' | 'rejected' | 'expired';
export type PlanStepStatus = 'open' | 'done' | 'skipped';

export type PlanStep = {
  id: string;
  title: string;
  description?: string;
  estimatedMinutes?: number;
  dependsOn?: string[];
  optional?: boolean;
};

export type PlanStepView = {
  id: string;
  title: string;
  description: string | null;
  estimatedMinutes: number | null;
  dependsOn: string[];
  optional: boolean;
  position: number;
  status: PlanStepStatus;
  decidedAt: number | null;
  decidedRevision: number | null;
  decisionNote: string | null;
  linkedAttemptId: string | null;
  attempts: Array<{
    id: string;
    stepId: string;
    state: string;
    resultText: string | null;
    createdAt: number;
  }>;
};

export type PlanContent = {
  title: string;
  goal: string;
  analysis?: string;
  steps: PlanStep[];
  resources?: string[];
  adjustments?: string;
  rationale?: string;
  uncertainty?: string;
};

export type PlanVersion = {
  topicId: string | null;
  revision: number;
  status: PlanStatus;
  createdAt: number;
  content: PlanContent;
};

export type WorkspacePlan = PlanVersion & {
  id: string;
  updatedAt: number;
};

export type PlanDraft = {
  id: string;
  targetPlanId: string | null;
  targetRevision: number | null;
  topicId: string | null;
  status: PlanDraftStatus;
  content: PlanContent;
  revision: number;
  acceptedPlanId: string | null;
  acceptedPlanRevision: number | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number;
};

export type PracticeEvidenceLink = {
  label: string;
  url: string;
};

export type PracticeAttempt = {
  id: string;
  captureId: string | null;
  topicId: string | null;
  planId: string | null;
  planStepId: string | null;
  planRevision: number | null;
  step: string;
  state: AttemptState;
  revision: number;
  createdAt: number;
  updatedAt: number;
  resultText: string | null;
  outcome: AttemptOutcome | null;
  observedAt: number | null;
  actionDescription: string | null;
  problems: string | null;
  openQuestions: string | null;
  followUp: string | null;
  sourceUrl: string | null;
  origin: string;
  estimatedMinutes: number | null;
  evidence: PracticeEvidenceLink[];
};

export type CreatePracticeInput = {
  operationId: string;
  step: string;
  captureId?: string;
  topicId?: string;
  planStep?: { planId: string; stepId: string; revision: number };
  state?: AttemptState;
  resultText?: string | null;
  outcome?: AttemptOutcome;
  observedAt?: number;
  actionDescription?: string | null;
  problems?: string | null;
  openQuestions?: string | null;
  followUp?: string | null;
  evidence?: PracticeEvidenceLink[];
};

export type WorkspaceAiReference = {
  ref: string;
  title: string;
  excerpt: string;
  revision: number;
  href: string | null;
  basis: 'record' | 'model_inference' | 'model_observation' | 'user_confirmed' | 'external';
  sourceRef?: string;
  section?: string;
};

export type WorkspaceAiRespondInput = {
  mode: 'discuss' | 'explore' | 'recall' | 'review';
  input: string;
  topicId?: string;
  planId?: string;
  refs?: string[];
  useMemory?: boolean;
  history?: Array<{ role: 'user' | 'assistant'; text: string; provenance?: string }>;
};

export type OutboundWithheld = {
  ref: string;
  section: string;
  reason: string;
};

export type ContextDisclosureCandidate = {
  ref: string;
  section: string;
  status: 'sent' | 'dropped' | 'withheld' | 'excluded' | string;
  reason: string;
  memoryDerived: boolean;
};

/** 回答中实际引用的四态（对齐 MEMORY-001 memoryRetrieval.ts / outboundGuard.ts） */
export type CitationState = 'none' | 'unknown' | 'cited' | 'partially_cited';

/** Agent 多轮出站账本的单轮真实记录（对齐 agentLoop.ts OutboundRound） */
export type AgentOutboundRound = {
  round: number;
  channel: string;
  status: 'sent' | 'denied' | 'uncertain' | 'upstream_error' | 'not_attempted' | string;
  sentRefs: string[];
  memorySent: boolean;
  memoryDerivedSent: boolean;
  deniedCode?: string;
};

/** Agent 多轮中被撤权或超范围扣留的上下文（对齐 agentLoop.ts WithheldContext，不含敏感正文） */
export type AgentWithheldContext = {
  round: number;
  toolId: string | null;
  categories: string[];
  reason: string;
};

/** 本轮实时联网检索或网页正文读取到的结构化公开来源（用于前端参考卡片与一键收藏） */
export type CompanionWebSource = {
  title: string;
  url: string;
  snippet: string;
  engine: string;
  kind: 'search_hit' | 'webpage';
  publishedAt?: string | null;
};

/** 后端真实出站与来源披露契约（POST /api/ai/chat、POST /api/ai/respond 与 ContextEngine） */
export type ContextDisclosure = {
  candidates: ContextDisclosureCandidate[];
  sent: string[];
  cited: string[];
  rejectedCitations: string[];
  withheld: OutboundWithheld[];
  dropped: Array<{ ref: string; section: string; reason: string }>;
  memorySent: boolean;
  allowMemory: boolean;
  scene: string;
  requestId: string;
  /** §6 传输确认态：responded（已发送并收到上游回包）| uncertain（连接失败/超时/中断，结果不确定且 sent 为空） */
  transport?: 'responded' | 'uncertain';
  /** MEMORY-001 §09 第 3 态：区分明确未引用（none）与无法确定/模型未报告（unknown） */
  citationState?: CitationState;
  /** 当前会话短期上下文的真实装配结果（contextEngine.ts:1022-1028） */
  conversation?: {
    conversationId: string;
    includedTurns: number;
    withheldByMemory: number;
    droppedByBudget: number;
    usedChars: number;
  };
  /** 本次真实预算分配（contextEngine.ts:1030） */
  budget?: ContextBudgetPlan;
  /** 本次纳入的工具结果摘要（contextEngine.ts:1032） */
  toolResults?: Array<{ toolId: string; title: string | null; chars: number }>;
  /** 本次实时联网检索/网页读取到的结构化公开来源 */
  webSources?: CompanionWebSource[];
};

export type OutboundSummary = {
  requestId: string | null;
  scene: string | null;
  allowMemory: boolean;
  memorySent: boolean;
  sentRefs: number;
  withheld: number;
};

export type WorkspaceAiRespondResponse = {
  answer: string;
  citations: WorkspaceAiReference[];
  status: 'answered' | 'no_evidence';
  sources?: ContextDisclosure;
  outbound?: OutboundSummary;
  /** P0-01A：本次因含记忆派生或缺少可信令牌而被服务端扣留的历史条数 */
  historyWithheld?: number;
  /** P0-01A：服务端签发的下一轮回传来源属性令牌 */
  historyProvenance?: HistoryProvenancePair;
};

export type TopicContextState = {
  topicId: string;
  title: string;
  archived: boolean;
  exploringQuestion: string | null;
  description: string | null;
  latestPlan: {
    id: string;
    revision: number;
    status: string;
    title: string;
    goal: string;
    steps: Array<{ id: string; title: string; status: 'open' | 'done' | 'skipped' | string }>;
  } | null;
  recentAttempts: Array<{
    id: string;
    step: string;
    state: string;
    outcome: string | null;
    resultText: string | null;
    observedAt: number | null;
  }>;
  openQuestions: string[];
  confirmedDecisions: Array<{ id: string; content: string }>;
};

export type WorkspaceContextScene =
  | 'general'
  | 'discussion'
  | 'planning'
  | 'scheduling'
  | 'recall'
  | 'topic_continue'
  | 'review'
  | 'knowledge_explore';

export type WorkspaceAiContextInput = {
  query: string;
  mode?: WorkspaceAiIntentMode;
  scene?: WorkspaceContextScene;
  topicId?: string;
  planId?: string;
  refs?: string[];
  useMemory?: boolean;
  budgetChars?: number;
};

export type WorkspaceAiContextResponse = {
  topicState: TopicContextState | null;
  sources: WorkspaceAiReference[];
  notes: string[];
  budget: { limitChars: number; usedChars: number; itemLimit: number };
  dropped: Array<{ ref: string; section: string; score: number; reason: string }>;
  scene?: string;
  sceneReason?: string;
  terms?: string[];
  policy?: {
    scene?: string;
    reason?: string;
    allowMemory?: boolean;
    sources?: Record<string, { enabled?: boolean; maxItems?: number; maxChars?: number }>;
  };
};

export type WorkspaceAiIntentMode = 'capture' | 'discuss' | 'explore' | 'plan' | 'recall' | 'review';

export type CompanionIntent =
  | 'chat'
  | 'capture'
  | 'discuss'
  | 'explore'
  | 'plan'
  | 'schedule'
  | 'recall'
  | 'practice'
  | 'reflect'
  | 'research'
  | 'knowledge'
  | 'memory';

export type CompanionAmbiguityCandidate = {
  kind: 'topic' | 'plan' | string;
  id: string;
  title: string;
};

export type WorkspaceAiIntentResponse = {
  mode: WorkspaceAiIntentMode;
  requiresChoice: boolean;
  intent?: CompanionIntent | string;
  confidence?: 'explicit' | 'high' | 'low' | string;
  signals?: string[];
  others?: Array<{ intent: string; score: number; signals: string[] }>;
  needsConfirmation?: boolean;
  question?: string | null;
  candidates?: CompanionAmbiguityCandidate[];
};

export type UpdatePracticeDetailsInput = {
  revision: number;
  actionDescription?: string | null;
  problems?: string | null;
  openQuestions?: string | null;
  followUp?: string | null;
  evidence?: PracticeEvidenceLink[];
};

export type AttemptAiExperienceDraftResponse = {
  draft: {
    title: string;
    understanding: string;
    conditions: string;
    limitations: string;
    modelBasis: 'observation' | 'inference';
  };
  source: WorkspaceAiReference;
  confirmation: {
    originKind: 'attempt';
    originAttemptId: string;
    contextCaptureId: string | null;
    expectedSourceRevision: number;
    sourceKeys: string[];
    by: 'model';
    modelBasis: 'observation' | 'inference';
  };
};

export type KnowledgeRelationType = 'related' | 'supports' | 'contradicts' | 'depends_on' | string;

export type KnowledgeRelation = {
  id: string;
  sourceRef: string;
  targetRef: string;
  type: KnowledgeRelationType;
  origin: 'user' | 'system' | 'ai';
  basis: string;
  status: 'pending' | 'confirmed' | 'rejected';
  revision: number;
  createdAt: number;
  updatedAt: number;
};

export type KnowledgeRelationsResponse = WorkspacePage<KnowledgeRelation> & {
  focus: WorkspaceAiReference | null;
  nodes: WorkspaceAiReference[];
};

export type MemoryKind =
  | 'preference'
  | 'interest'
  | 'goal'
  | 'decision'
  | 'progress'
  | 'experience'
  | 'conclusion'
  | 'knowledge'
  | 'contextual_fact';

export type MemoryStatus = 'candidate' | 'active' | 'superseded' | 'disabled' | 'expired';
export type MemoryScope = 'global' | 'topic';
export type MemoryVerificationStatus = 'unverified' | 'user_confirmed';
export type MemorySourceType = 'user' | 'ai_extracted' | 'business_record';

export type MemorySourceItem = {
  sourceEntityType: string;
  sourceEntityId: string;
  sourceVersion: number | null;
  sourceExcerpt: string | null;
  createdAt: number;
  /** DESKTOP-003B：来源实体是否仍存在（missing = 原始记录已删除，来源不可再核）。 */
  status?: MemorySourceStatus;
};

export type PersonalMemory = {
  id: string;
  kind: MemoryKind;
  title: string | null;
  content: string;
  status: MemoryStatus;
  scope: MemoryScope;
  topicId: string | null;
  verificationStatus: MemoryVerificationStatus;
  sourceType: MemorySourceType;
  sourceRef: string;
  validFrom: number | null;
  validUntil: number | null;
  supersedesId: string | null;
  enabled: boolean;
  revision: number;
  sources: MemorySourceItem[];
  /** 取代这条记忆的新记忆（旧记忆保留为 superseded，不覆盖历史）。 */
  replacedBy?: { id: string; content: string; status: string } | null;
  /** 敏感类目标记：只给类目名，界面据此提示，不做任何额外推断。 */
  sensitivity?: MemorySensitivity;
  createdAt: number;
  updatedAt: number;
};

export type MemoryListResponse = WorkspacePage<PersonalMemory>;

export type CreateMemoryInput = {
  kind: MemoryKind;
  content: string;
  sourceRef: string;
  title?: string;
  scope?: MemoryScope;
  topicId?: string;
  validUntil?: number;
  extraSourceRefs?: string[];
};

export type UpdateMemoryInput = {
  revision: number;
  kind?: MemoryKind;
  content?: string;
  title?: string | null;
  scope?: MemoryScope;
  topicId?: string | null;
  sourceRef?: string;
  validUntil?: number | null;
  enabled?: boolean;
  /** 用户改主意时声明取代哪些旧记忆（旧记忆保留为 superseded，不覆盖历史）。 */
  supersedes?: string[];
};

export type CreateMemoryCandidateInput = {
  kind: MemoryKind;
  content: string;
  /** 主来源：业务实体 ref，或 `conversation:<id>`（记忆来自哪一轮对话）。 */
  sourceRef: string;
  title?: string;
  scope?: MemoryScope;
  topicId?: string;
  validUntil?: number;
  extraSourceRefs?: string[];
  basis?: string;
  /**
   * 用户本轮是否明确自述过这件事。
   * 只有 true 时，涉及敏感类目（身份/心理/人格等）的候选才允许写入；
   * 否则服务端返回 400 `memory_sensitive_inference_blocked`。
   */
  userStated?: boolean;
};

export type MemoryCandidateConflict = {
  id: string;
  content: string;
  status: string;
};

export type MemoryCandidateOutcome = {
  memory: PersonalMemory | null;
  duplicateOf: string | null;
  conflicts: MemoryCandidateConflict[];
};

export type WorkspaceAiRecallResponse = {
  records: WorkspaceAiReference[];
};

export const MEMORY_KIND_LABEL: Record<MemoryKind, string> = {
  preference: '个人偏好',
  interest: '长期兴趣',
  goal: '阶段目标',
  decision: '已做决定',
  progress: '进展状态',
  experience: '沉淀经验',
  conclusion: '个人结论',
  knowledge: '知识结论',
  contextual_fact: '时效事实',
};

export const MEMORY_KIND_OPTIONS: Array<{ value: MemoryKind; label: string }> = [
  { value: 'preference', label: '个人偏好' },
  { value: 'interest', label: '长期兴趣' },
  { value: 'goal', label: '阶段目标' },
  { value: 'decision', label: '已做决定' },
  { value: 'progress', label: '进展状态' },
  { value: 'experience', label: '沉淀经验' },
  { value: 'conclusion', label: '个人结论' },
  { value: 'knowledge', label: '知识结论' },
  { value: 'contextual_fact', label: '时效事实' },
];

export const MEMORY_STATUS_LABEL: Record<MemoryStatus, string> = {
  candidate: '待确认候选',
  active: '有效记忆',
  disabled: '已停用',
  superseded: '已被取代',
  expired: '已过期',
};

/** 严格区分用户明确陈述、AI 推断提取与业务记录（MEMORY-002 §04） */
export const MEMORY_SOURCE_TYPE_LABEL: Record<MemorySourceType, string> = {
  user: '用户明确陈述',
  ai_extracted: 'AI 推断提取',
  business_record: '业务记录归档',
};

export const MEMORY_VERIFICATION_LABEL: Record<MemoryVerificationStatus, string> = {
  user_confirmed: '用户已确认',
  unverified: '未确认（候选）',
};

/** 对齐 MEMORY-001 memoryLifecycle.ts 中的 §03 归类说明（纯展示映射，不修改数据库 kind 枚举） */
export const MEMORY_KIND_GROUP_HINT: Record<MemoryKind, string> = {
  preference: '长期偏好',
  interest: '长期偏好',
  goal: '灵感与目标',
  decision: '个人事实与决定',
  progress: '学习状态',
  experience: '实践经历',
  conclusion: '知识理解',
  knowledge: '知识理解',
  contextual_fact: '个人事实（无有效期为稳定事实）',
};

export function memoryErrorText(code?: string, fallback = '操作失败，请稍后重试。'): string {
  switch (code) {
    case 'memory_not_found':
      return '这条记忆不存在或已被删除。';
    case 'memory_not_candidate':
      return '这条记忆已不再是待确认候选状态，请刷新后查看最新状态。';
    case 'memory_disabled':
      return '这条记忆当前已停用，不会被检索或发送给 AI。';
    case 'memory_expired':
      return '这条记忆已超过有效期，不再参与上下文检索。';
    case 'memory_source_kind_unsupported':
      return '该来源类型暂不支持绑定为长期记忆来源（如外部知识片段 resource 需等待后端数据库迁移支持）。';
    case 'memory_sensitive_inference_blocked':
      return '服务端安全策略已拦截：AI 推断出的敏感类目结论（非用户明确自述）不得写入长期记忆。';
    case 'memory_write_blocked':
      return '服务端写入安全检查未通过，该内容未被保存。';
    case 'topic_not_found':
      return '关联的主题不存在或已被删除。';
    case 'topic_scope_requires_topic':
      return '设为「仅限主题范围」时必须选择一个有效主题。';
    case 'source_out_of_scope':
      return '当前请求已关闭长期记忆或所选引用超出授权范围。';
    case 'outbound_memory_denied':
    case 'authorization_revoked':
      return '长期记忆授权已关闭或被撤销，服务端已拦截未授权的记忆读取与发送。';
    case 'desktop_offline_remote_blocked':
      return '当前处于桌面离线模式，已禁止连接外部模型服务；本地记忆的查看、编辑、停用与删除不受影响。';
    case 'network_level_not_granted':
      return '当前联网授权级别不允许访问外部模型服务。';
    case 'context_too_large':
      return '本次上下文字符数超出预算上限，请精简提问或引用范围。';
    case 'record_not_found':
      return '关联的来源记录已不存在或已被删除，请重新选择有效来源。';
    case 'revision_conflict':
      return '这条记忆刚在其他位置被修改（版本冲突），请刷新最新内容后重试。';
    case 'invalid_request':
      return '记忆内容或来源格式不符合要求（内容不能为空且需绑定有效来源）。';
    case 'ai_not_configured':
      return '尚未配置 AI 模型，仍可手动新增和管理所有个人记忆。';
    case 'ai_disabled':
      return '当前 AI 模型已停用，请在「AI 模型设置」中启用后再请求提炼。';
    case 'unauthenticated':
      return '登录状态已失效，请重新登录。';
    case 'forbidden':
    case 'origin_rejected':
      return '当前请求没有操作权限，请刷新页面或重新登录后重试。';
    case 'service_unavailable':
      return '本地后端服务暂时不可用，请确认服务已启动后重试。';
    default:
      return fallback;
  }
}

export const PLAN_STATUS_LABEL: Record<PlanStatus, string> = {
  active: '进行中',
  paused: '已暂停',
  completed: '已完成',
  abandoned: '已放弃',
};

export const PLAN_DRAFT_STATUS_LABEL: Record<PlanDraftStatus, string> = {
  pending: '待确认',
  deferred: '已暂存',
  accepted: '已转为计划',
  rejected: '已拒绝',
  expired: '已过期',
};

export function workspacePlanErrorText(code?: string, fallback = '操作失败，请重试。'): string {
  switch (code) {
    case 'ai_not_configured':
      return '尚未配置 AI 模型，请先前往「AI 模型设置」完成配置，或直接手动创建计划。';
    case 'ai_disabled':
      return '当前 AI 模型已停用，请在「AI 模型设置」中重新启用，或直接手动创建计划。';
    case 'desktop_offline_remote_blocked':
      return '当前处于桌面离线模式，已阻止发往远程模型的请求；你仍可手动创建计划或使用本地记录功能。';
    case 'network_level_not_granted':
      return '当前联网级别未授权该远程请求，请保持离线操作或在授权允许的级别下重试。';
    case 'generation_in_progress':
      return '正在生成这份规划草案，请稍候片刻。';
    case 'generation_superseded':
      return '已有更新的规划请求接管，请重新发起。';
    case 'plan_not_found':
      return '找不到这条计划，可能已被删除。';
    case 'plan_draft_not_found':
      return '找不到这份规划草案，可能已被删除。';
    case 'plan_draft_finalized':
      return '这份草案已经处理完成，不能再修改或重复决定。';
    case 'plan_draft_expired':
      return '这份草案已超过 7 天有效期，请重新生成或手动新建计划。';
    case 'plan_draft_stale':
      return '目标计划已有新版本，请基于最新计划重新生成调整草案。';
    case 'invalid_plan_transition':
      return '当前计划状态不支持切换到目标状态。';
    case 'revision_conflict':
      return '内容刚在其他地方被修改（版本冲突），请刷新后重试。';
    case 'operation_id_conflict':
      return '提交内容与上次操作不一致，请重新提交。';
    case 'context_changed':
      return '关联记录刚刚发生变化，请刷新后再试。';
    case 'context_too_large':
      return '附带的上下文资料过长，请精简描述或减少引用条目。';
    case 'invalid_response':
      if (fallback && fallback !== '生成规划草案失败，请重试。' && fallback !== 'AI 伙伴暂时未能完成响应，请稍后重试。') {
        return fallback;
      }
      return 'AI 返回的结构不完整，未写入任何正式记录，请重试或改为手动编辑。';
    case 'timeout':
      return 'AI 响应超时，请稍后重试。';
    case 'invalid_request':
      return '填写内容不符合格式要求（请检查标题、目标与步骤是否完整且无循环依赖）。';
    case 'unauthenticated':
      return '登录状态已失效，请重新登录。';
    case 'outbound_memory_denied':
    case 'memory_access_denied':
      return '本次请求在服务端出站授权检查中被拒绝（含未授权的长期记忆或记忆派生内容）。';
    case 'outbound_grant_missing':
    case 'outbound_grant_violation':
    case 'outbound_authorization_failed':
      return '本次请求未通过服务端出站授权校验，服务端已拦截该轮出站。';
    case 'history_source_not_authorized':
      return '历史讨论内容包含无法验证来源或受记忆授权约束的片段，服务端已拦截，未作为普通用户输入发送。';
    case 'mcp_execution_disabled':
      return '当前服务端默认禁止执行第三方 MCP 工具。';
    case 'mcp_external_write_unverified':
      return '外部 MCP 工具写入边界未经核验且写闸门关闭，服务端禁止执行。';
    case 'mcp_schema_unsupported':
      return '该外部工具参数 Schema 包含不支持的约束，服务端已禁止执行。';
    case 'mcp_schema_missing':
      return '该外部工具未声明参数 Schema，服务端已禁止执行。';
    case 'tool_invalid_arguments':
      return '工具调用参数未通过服务端 Schema 校验（已拦截）。';
    case 'tool_arguments_too_large':
      return '工具调用参数体积超过安全限制（已拦截）。';
    case 'data_scope_denied':
      return '工具访问超出了当前授权的主题或计划范围（已拦截）。';
    case 'tool_authorization_missing':
    case 'tool_authorization_expired':
    case 'tool_authorization_account_mismatch':
    case 'tool_not_authorized':
    case 'tool_source_not_authorized':
    case 'tool_risk_not_authorized':
      return '该工具未获本轮服务端执行授权（已拦截）。';
    default:
      return fallback;
  }
}

// ============================================================================
// 外部资料与知识探索（TASK-008A / FRONTEND-008A）
// ============================================================================

export type ResourceType = 'text' | 'pdf' | 'url' | 'github' | 'doc' | 'paper';
export type ResourceExtractionStatus = 'pending' | 'processing' | 'completed' | 'failed';

export type ResourceChunk = {
  ordinal: number;
  page: number | null;
  startOffset: number;
  text: string;
};

export type ResourceSourceMetadata = {
  filename?: string;
  bytes?: number;
  pages?: number;
  pageUnknown?: boolean;
  requiresOcr?: boolean;
  fetchedAt?: number | null;
  author?: string | null;
  publishedAt?: string | null;
  bodyUnavailable?: boolean;
};

export type ExternalResource = {
  id: string;
  title: string;
  description: string | null;
  resourceType: ResourceType;
  sourceUrl: string | null;
  contentType: string | null;
  contentHash: string | null;
  extractionStatus: ResourceExtractionStatus;
  extractionError: string | null;
  sourceMetadata: ResourceSourceMetadata | null;
  charCount: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
  chunks?: ResourceChunk[];
};

export type ResourceMutationOutcome = {
  resource: ExternalResource;
  duplicate: boolean;
};

export type ResourceListResponse = WorkspacePage<ExternalResource>;

export type ResourceSearchMatch = {
  resourceId: string;
  ref: string;
  title: string;
  resourceType: ResourceType | string;
  extractionStatus: ResourceExtractionStatus | string;
  revision: number;
  ordinal: number;
  page: number | null;
  startOffset: number;
  excerpt: string;
};

export type ResourceAnalyzeResponse = {
  answer: string;
  citations: WorkspaceAiReference[];
  status: 'answered' | 'no_evidence';
};

export const RESOURCE_TYPE_LABEL: Record<ResourceType, string> = {
  pdf: 'PDF 文档',
  url: '网页链接',
  github: 'GitHub',
  doc: '文档摘录',
  paper: '论文资料',
  text: '文本笔记',
};

export const RESOURCE_STATUS_LABEL: Record<ResourceExtractionStatus, string> = {
  pending: '等待解析',
  processing: '解析中',
  completed: '已解析原文',
  failed: '正文不可用',
};

export function resourceExtractionReasonText(
  status: ResourceExtractionStatus,
  extractionError?: string | null
): string {
  if (status === 'completed') return '已提取可检索原文';
  if (status === 'pending') return '已保存，正在等待解析';
  if (status === 'processing') return '正在解析文档文字层…';
  switch (extractionError) {
    case 'body_unavailable':
      return '网页正文不可用（仅保留原始书签链接）';
    case 'requires_ocr':
      return '解析失败：未检测到文字层（扫描版 PDF 暂不支持 OCR，不伪造正文）';
    case 'no_text_layer':
      return '解析失败：PDF 未包含可提取的文字层';
    case 'retry_failed':
      return '重新解析未成功，请重新上传原始 PDF 文件';
    default:
      return extractionError ? `解析未完成（${extractionError}）` : '正文不可用';
  }
}

export function resourceErrorText(code?: string, fallback = '资料操作失败，请稍后重试。', message?: string): string {
  switch (code) {
    case 'resource_not_found':
      return '这份资料不存在或已被删除（来源已失效）。';
    case 'unsupported_content_type':
      return '不支持的文件或网页类型（文件上传当前仅支持标准 PDF；纯文本或 Markdown 内容可切换至「粘贴文摘」直接保存）。';
    case 'resource_too_large':
      return '资料体积超过上限（单份文件最大支持 10 MB，文本最长 20 万字）。';
    case 'empty_upload':
      return '所选文件内容为空，请选择有效的 PDF 文档。';
    case 'fetch_failed':
      return `无法抓取该网页正文${message ? `（${message}）` : ''}。这可能是由于目标站点限制访问、网络不可达或内网安全拦截；你可以选择「仅保存链接（不抓取正文）」。`;
    case 'retry_requires_file_reupload':
      return '当前需要重新选择本地原始 PDF 文件上传以重新提取文字层。';
    case 'retry_not_supported':
      return '仅 PDF 资料支持重新解析文字层。';
    case 'file_missing':
      return '服务端未找到原始上传文件，请重新上传该 PDF。';
    case 'revision_conflict':
      return '资料刚在其他位置更新（版本冲突），已为你保留编辑内容，请刷新后重试。';
    case 'ai_not_configured':
      return '尚未配置 AI 模型，无法自动分析资料；你仍可正常阅读原文、检索段落与关联主题，或前往「AI 模型设置」完成配置。';
    case 'ai_disabled':
      return '当前 AI 模型已停用，请在「AI 模型设置」中启用后再向 AI 询问资料。';
    case 'desktop_offline_remote_blocked':
      return '当前处于桌面离线模式，已阻止远程模型或网页抓取请求；你仍可完整阅读本地已导入资料。';
    case 'network_level_not_granted':
      return '当前联网级别未授权该外部请求，未发起外部联网访问。';
    case 'context_too_large':
      return '所选资料总长度超出单次分析上下文预算，请减少同时对比的资料数量后重试。';
    case 'context_changed':
      return '分析期间资料内容刚刚发生变更，请重新发起询问。';
    case 'invalid_response':
      return 'AI 分析返回格式异常或引用校验未通过，未生成不可信结果，请重试。';
    case 'timeout':
      return 'AI 分析响应超时，请稍后重试或缩小提问范围。';
    case 'unauthenticated':
      return '登录会话已失效，请重新登录。';
    case 'forbidden':
    case 'origin_rejected':
      return '当前操作没有访问权限，请刷新页面或重新登录后重试。';
    case 'knowledge_relation_exists':
      return '该资料与目标主题已经建立过关联。';
    default:
      return message || fallback;
  }
}

// ============================================================================
// 外部探索与研究（TASK-008B / FRONTEND-008B）
// ============================================================================

export type ExploreMode = 'general' | 'github' | 'academic' | 'personalized';
export type ExploreStatus = 'pending' | 'running' | 'completed' | 'partial' | 'failed' | 'cancelled';
export type ExploreSourceType = 'resource' | 'github' | 'paper' | 'web';

export type ExploreSourceMetadata = {
  // 本地资料库
  resourceId?: string;
  ordinal?: number;
  page?: number | null;
  // GitHub 公开仓库真实接口数据
  fullName?: string;
  language?: string | null;
  stars?: number;
  pushedAt?: string | null;
  license?: string | null;
  // Crossref 学术文献真实接口数据
  doi?: string | null;
  authors?: string[];
  year?: number | null;
  venue?: string | null;
  abstractOnly?: boolean;
  fullTextRead?: boolean;
};

export type ExploreExternalSource = {
  key: string;
  sourceType: ExploreSourceType;
  title: string;
  url: string | null;
  excerpt: string;
  metadata: ExploreSourceMetadata;
  retrievedAt: number;
};

export type ExploreProviderOutcome = {
  provider: 'resources' | 'github' | 'academic' | 'web' | string;
  ok: boolean;
  items: ExploreExternalSource[];
  errorCode?: string;
  errorDetail?: string;
  elapsedMs: number;
};

export type ExploreFinding = {
  statement: string;
  evidenceRefs: string[];
};

export type ExploreReport = {
  summary: string;
  findings: ExploreFinding[];
  personalRelevance?: string;
  suggestedNextSteps?: string[];
  limitations?: string[];
  uncertainty?: string[];
};

export type ExplorePublic = {
  id: string;
  question: string;
  mode: ExploreMode | string;
  status: ExploreStatus;
  usePersonalContext: boolean;
  topicId: string | null;
  providers: ExploreProviderOutcome[];
  sources: ExploreExternalSource[];
  report: ExploreReport | null;
  notes: string[];
  errorCode: string | null;
  errorDetail: string | null;
  budget: {
    maxProviders?: number;
    maxPerProvider?: number;
    maxSourcesForReport?: number;
    maxDurationMs?: number;
    providers?: string[];
  };
  usage: { synthesized?: boolean } | null;
  durationMs: number | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
};

export type ExploreListResponse = WorkspacePage<ExplorePublic>;

export const EXPLORE_MODE_LABEL: Record<ExploreMode, string> = {
  general: '综合探索',
  github: '开源项目',
  academic: '学术论文',
  personalized: '结合我的情况',
};

export const EXPLORE_PROVIDER_LABEL: Record<string, string> = {
  resources: '我的资料库',
  github: 'GitHub 公开仓库',
  academic: 'Crossref 学术文献',
  web: '外部网页检索',
};

export const EXPLORE_STATUS_LABEL: Record<ExploreStatus, string> = {
  pending: '正在检索资料',
  running: '正在获取来源与分析',
  completed: '研究完成',
  partial: '已获得部分结果',
  failed: '研究失败',
  cancelled: '研究已取消',
};

/** 根据用户自然语言问题推断最贴切的轻量探索方向（不强制用户填复杂表单）。 */
export function inferExploreModeFromText(text: string, allowPersonalContext: boolean): ExploreMode {
  const q = text.trim();
  const wantsPersonal = /结合我|我的实际|适合我|推荐探索方向|我的情况|我现在/.test(q);
  if (allowPersonalContext && wantsPersonal) {
    return 'personalized';
  }
  const wantsGithub = /开源项目|开源库|仓库|github|repo|star/i.test(q);
  const wantsPaper = /论文|文献|paper|doi|学术|期刊|研究综述/i.test(q);
  if (wantsGithub && !wantsPaper) return 'github';
  if (wantsPaper && !wantsGithub) return 'academic';
  return 'general';
}

/** 判断首页自然语言输入是否具有明显的外部探索意图，用于提供非侵入式一键切换建议。 */
export function looksLikeExternalExploreQuery(text: string): boolean {
  const q = text.trim();
  if (q.length < 4) return false;
  return /帮我(寻找|找|查找|搜索|研究|调研)|开源项目|相关论文|查找.*论文|研究某项|推荐探索方向|有哪些成熟的.*库/.test(
    q
  );
}

export function exploreErrorText(code?: string, fallback = '外部研究执行失败，请稍后重试。', detail?: string | null): string {
  switch (code) {
    case 'explore_not_found':
      return '未找到这条研究记录，可能已被清理。';
    case 'too_many_active_runs':
      return '当前同时进行的研究任务已达上限（最多 2 个并发），请等待当前研究完成或取消后再发起。';
    case 'no_results':
      return '本次检索的所有可用渠道均未找到匹配结果（未配置或不可达的渠道不会伪造结果）。你可以尝试精简关键词或换用英文技术词重试。';
    case 'search_unavailable':
      return '外部网页搜索服务尚未配置（SHINIAN_WEB_SEARCH_URL），系统仅使用已启用的公开渠道与本地资料库，不编造模拟网页结果。';
    case 'ai_not_configured':
      return '尚未配置 AI 模型，无法生成综合分析报告；若已取回原始外部来源仍可直接在下方查阅。';
    case 'ai_disabled':
      return '当前 AI 模型已停用，请在「AI 模型设置」中启用以生成综合研究分析。';
    case 'desktop_offline_remote_blocked':
      return '当前处于桌面离线模式，外部联网研究请求已被阻止；所有本地资料与记录功能不受影响。';
    case 'network_level_not_granted':
      return '当前联网级别未授权外部研究渠道访问，未发起外部网络请求。';
    case 'timeout':
      return '研究请求响应超时，已中止等待；你可以缩小问题范围后重试。';
    case 'unauthenticated':
      return '登录会话已失效，请重新登录。';
    case 'forbidden':
    case 'origin_rejected':
      return '当前请求没有访问权限，请刷新页面或重新登录后重试。';
    case 'invalid_request':
      return '研究问题不能为空，且长度需在 1000 字以内。';
    default:
      return detail || fallback;
  }
}

// ============================================================================
// 统一 AI 伙伴与受控工具/MCP 管理（TASK-008C & TASK-009A / FRONTEND-009A）
// ============================================================================

export type CompanionToolStep = {
  toolId: string;
  permissionStatus: string;
  executionStatus: string;
  riskLevel?: string;
  errorCode?: string;
};

export type CompanionPolicySummary = {
  behaviors: string[];
  maxInitiative: number;
  scene: string;
  allowMemory: boolean;
  toolScopes: string[];
  tone: string;
  notes: string[];
};

export type CompanionIntentResolution = {
  intent: CompanionIntent | string;
  others: Array<{ intent: string; score: number; signals: string[] }>;
  confidence: 'explicit' | 'high' | 'low' | string;
  needsConfirmation: boolean;
  question: string | null;
  candidates: CompanionAmbiguityCandidate[];
  signals: string[];
};

export type CompanionChatInput = {
  input: string;
  intent?: CompanionIntent;
  mode?: WorkspaceAiIntentMode;
  page?: string;
  topicId?: string;
  planId?: string;
  refs?: string[];
  useMemory?: boolean;
  useMcp?: boolean;
  /** WEB-ACCESS-001：本轮显式启用实时联网搜索或网页正文读取（需 L3 联网策略开启）。 */
  useWeb?: boolean;
  /** DESKTOP-003A：服务端按会话 id 取短期上下文（不再采信客户端拼的历史）。 */
  conversationId?: string;
  /** DESKTOP-003C：用户可主动指定或纠正伙伴模式。 */
  partnerMode?: PartnerMode;
  /** 关闭本轮的「继续/上次/昨天」历史指代解析。 */
  resolveHistory?: boolean;
  /** 幂等键：重试防重，确保同一提问不会重复落库。 */
  operationId?: string;
  /** 用户展示时区（例如 Asia/Shanghai），用于提供今日实时视野与时段规划。 */
  timezone?: string;
};

export type CompanionSentItem = {
  ref: string;
  title: string;
  section: string;
  basis: string;
};

/** DESKTOP-003C：一个 AI 伙伴，四种行为策略。auto 表示由服务端按意图推断。 */
export type PartnerMode = 'auto' | 'tutor' | 'practice' | 'thinking' | 'free';

export type CompanionPartnerView = {
  mode: PartnerMode;
  label: string;
  source: 'user' | 'auto';
  reason: string;
  description: string;
};

/** DESKTOP-003A：历史指代（「继续昨天的实验」「上次那个问题」）的解析结果。 */
export type CompanionHistoryReference = {
  status: 'none' | 'resolved' | 'needs_confirmation' | 'abandoned_only';
  question: string | null;
  chosen: { kind: string; id: string; title: string } | null;
  evidence: string[];
};

export type CompanionChatResponse = {
  status: 'answered' | 'needs_confirmation' | 'no_evidence';
  intent: CompanionIntentResolution;
  policy: CompanionPolicySummary;
  /** 本轮生效的伙伴模式。 */
  partner?: CompanionPartnerView;
  historyReference?: CompanionHistoryReference;
  answer: string | null;
  question: string | null;
  candidates: CompanionAmbiguityCandidate[];
  citations: WorkspaceAiReference[];
  /** §4.5 来源透明化三态（权威契约）：candidates / sent / cited / rejectedCitations / withheld / dropped */
  disclosure?: ContextDisclosure | null;
  /** §6 本次真实出站结论：sent / denied / uncertain / upstream_error */
  outboundStatus?: 'sent' | 'denied' | 'uncertain' | 'upstream_error';
  /** §E4/E5：Agent 跨轮真实出站账本（workspaceRoutes.ts:691） */
  outboundRounds?: AgentOutboundRound[];
  /** 已确认送达的模型请求包数（workspaceRoutes.ts:693） */
  sentPackets?: number;
  /** 跨轮真实发出过的引用并集（workspaceRoutes.ts:694） */
  sentRefs?: string[];
  /** 本次多轮请求期间是否检测到全局记忆撤权（workspaceRoutes.ts:695） */
  agentMemoryRevoked?: boolean;
  /** Agent 因授权/撤权终止的真实原因与轮次（workspaceRoutes.ts:696） */
  agentTermination?: { code: string; round: number } | null;
  /** Agent 多轮中被扣留的上下文类别与原因（workspaceRoutes.ts:697） */
  agentWithheld?: AgentWithheldContext[];
  /** 兼容旧版：直接返回的已发送来源对象列表 */
  sent?: CompanionSentItem[];
  steps?: CompanionToolStep[];
  /** 本轮实时联网检索/网页读取到的结构化公开来源 */
  webSources?: CompanionWebSource[];
  degraded: string;
  observability?: {
    promptVersion?: string;
    signals?: string[];
    confidence?: string;
    contextStats?: unknown;
    toolScopeCount?: number;
    elapsedMs?: number;
  };
};

export type McpSchemaStatus = 'supported' | 'missing' | 'unsupported';

export type RegisteredToolItem = {
  id: string;
  name: string;
  description: string;
  source: 'internal' | 'mcp' | string;
  riskLevel: 'L0' | 'L1' | 'L2' | 'L3' | string;
  readOnly: boolean;
  /** 外部工具自述只读不可核验，一律按未经核验的写操作对待 */
  unverifiedWrite?: boolean;
  /** 部署级可执行资格（外部工具需双闸门开启且 Schema 受支持） */
  executionEligible?: boolean;
  /** 部署级资格 ≠ 本轮授权，真正执行仍须服务端签发本轮授权 */
  requiresRoundAuthorization?: boolean;
  /** 服务端真实可执行状态（等同于 executionEligible） */
  executable?: boolean;
  /** 外部工具两道部署闸门各自的真实开合状态 */
  executionGateOpen?: boolean;
  writeGateOpen?: boolean;
  /** 009C-01C §7 参数 Schema 资格：supported / missing / unsupported */
  schemaStatus?: McpSchemaStatus;
  schemaMissing?: boolean;
  schemaSupported?: boolean;
  /** true = 旧版发现记录（无 schemaMissing 标记），需重新测试发现以核验 */
  schemaLegacy?: boolean;
  schemaReason?: string | null;
  serverId?: string;
  serverName?: string;
};

export type ToolsListResponse = {
  tools: RegisteredToolItem[];
  internalCatalog: RegisteredToolItem[];
  mcpAllowLocal: boolean;
  /** 服务端是否允许执行第三方 MCP 工具（V1 默认 false） */
  mcpExecutionEnabled?: boolean;
  /** 服务端是否允许执行未核验写入边界的第三方 MCP 工具（V1 默认 false） */
  mcpWriteExecutionEnabled?: boolean;
};

export type McpServerToolDef = {
  name: string;
  description: string;
  enabled?: boolean;
  qualifiedId?: string;
  inputSchema?: unknown;
  schemaMissing?: boolean;
};

export type McpServerItem = {
  id: string;
  name: string;
  transportType: string;
  endpoint: string;
  enabled: boolean;
  status: 'unknown' | 'connected' | 'error' | 'disabled' | string;
  serverInfo: { name?: string; version?: string } | null;
  tools: McpServerToolDef[];
  disabledTools: string[];
  hasToken: boolean;
  lastConnectedAt: number | null;
  lastError: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
};

export type ToolExecutionAuditItem = {
  id: string;
  toolId: string;
  source: string;
  riskLevel: string;
  permissionStatus: string;
  executionStatus: string;
  durationMs: number | null;
  errorCode: string | null;
  createdAt: number;
};

export const COMPANION_INTENT_LABEL: Record<CompanionIntent, string> = {
  chat: '自由交流',
  capture: '直记念头',
  discuss: '上下文讨论',
  explore: '方向探讨',
  plan: '共同规划',
  schedule: '日程协调',
  recall: '查询记录',
  practice: '实践分析',
  reflect: '阶段复盘',
  research: '外部探索',
  knowledge: '知识关联',
  memory: '个人记忆',
};

// ---------------------------------------------------------------------------
// DESKTOP-003A · 持久化连续对话（服务端权威，一个 Vault 一个租户库）
// ---------------------------------------------------------------------------

export type ConversationStatus = 'active' | 'archived';

/** 消息状态机：pending → streaming → complete | interrupted | failed。 */
export type ConversationMessageStatus = 'pending' | 'streaming' | 'complete' | 'interrupted' | 'failed';

export type Conversation = {
  id: string;
  title: string;
  /** auto：首条消息自动生成；user：用户改名。 */
  titleSource: 'auto' | 'user';
  status: ConversationStatus;
  topicId: string | null;
  partnerMode: PartnerMode;
  modelId: string | null;
  messageCount: number;
  lastMessageAt: number | null;
  archivedAt: number | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
};

export type ConversationMessage = {
  id: string;
  conversationId: string;
  seq: number;
  role: 'user' | 'assistant';
  content: string;
  status: ConversationMessageStatus;
  intent: string | null;
  partnerMode: string | null;
  /** 本轮真实生效的行为策略快照。 */
  policy: unknown;
  /** 来源三态快照（候选含扣留原因 / 实际发送 / 模型实际引用）。 */
  disclosure: ContextDisclosure | null;
  sentRefs: string[];
  citedRefs: string[];
  /** 本条回答是否含记忆派生内容：关闭长期记忆后不会再作为历史回传。 */
  memoryDerived: boolean;
  allowMemory: boolean;
  sentItems: number;
  modelId: string | null;
  promptVersion: string | null;
  requestId: string | null;
  degraded: string | null;
  errorCode: string | null;
  createdAt: number;
  updatedAt: number;
};

export type ConversationListQuery = {
  status?: ConversationStatus;
  topicId?: string;
  q?: string;
  limit?: number;
  offset?: number;
};

export type ConversationListResponse = {
  items: Conversation[];
  limit: number;
  offset: number;
  nextOffset: number | null;
};

export type ConversationMessagePage = {
  items: ConversationMessage[];
  limit: number;
  offset: number;
  nextOffset: number | null;
  nextBeforeSeq: number | null;
};

export type ConversationSummaryMeta = {
  coveredFromSeq: number;
  coveredToSeq: number;
  sourceMessageIds: string[];
  sourceCount: number;
  memoryDerived: boolean;
  updatedAt: number;
  text: string;
};

export type ConversationStatusSnapshot = {
  conversationId: string;
  generating: boolean;
  activeMessageId: string | null;
  userMessageId: string | null;
  status: ConversationMessageStatus | 'idle';
  content: string;
  startedAt: number | null;
  errorCode: string | null;
  degraded: string | null;
  lastMessage: ConversationMessage | null;
  summary: ConversationSummaryMeta | null;
};

export type ConversationDetailResponse = {
  conversation: Conversation;
  messages: ConversationMessagePage;
  status?: ConversationStatusSnapshot;
  summary?: ConversationSummaryMeta | null;
};

export type ActiveConversationResponse = {
  conversation: Conversation | null;
  messages: ConversationMessagePage | null;
  status: ConversationStatusSnapshot | null;
  summary: ConversationSummaryMeta | null;
};

export type CreateConversationInput = {
  title?: string;
  topicId?: string;
  partnerMode?: PartnerMode;
  operationId?: string;
  setActive?: boolean;
};

export type UpdateConversationInput = {
  revision: number;
  title?: string;
  topicId?: string | null;
  partnerMode?: PartnerMode;
  status?: ConversationStatus;
};

export type RetryConversationTurnInput = {
  messageId?: string;
  useMemory?: boolean;
  useMcp?: boolean;
  /** WEB-ACCESS-001：本轮显式启用实时联网搜索或网页正文读取（需 L3 联网策略开启）。 */
  useWeb?: boolean;
  partnerMode?: PartnerMode;
  resolveHistory?: boolean;
  topicId?: string;
  refs?: string[];
  operationId?: string;
};

export type ConversationTurnResponse = {
  conversation: Conversation;
  userMessage: ConversationMessage;
  assistantMessage: ConversationMessage;
  /** 与 /api/ai/chat 同构的真实伙伴响应（含 disclosure / outboundStatus）。 */
  response: CompanionChatResponse;
  modelId: string | null;
  replayed?: boolean;
};

/** 预算分配：系统提示 + 工具描述 + 会话历史 + 各来源各自占多少。 */
export type ContextBudgetPlan = {
  limitChars: number;
  reservedSystemChars: number;
  reservedToolSchemaChars: number;
  availableForSources: number;
  usedForSources: number;
  usedForConversation: number;
  sections: Record<string, { items: number; chars: number }>;
  trimmed: boolean;
  notes: string[];
};

export type ConversationContextPreview = {
  topicState: TopicContextState | null;
  sources: WorkspaceAiReference[];
  history?: Array<{ role: 'user' | 'assistant'; content: string; memoryDerived?: boolean }>;
  toolResults?: Array<{ toolId: string; title: string | null; text: string; note: string }>;
  notes: string[];
  budget: { limitChars: number; usedChars: number; itemLimit: number };
  budgetPlan: ContextBudgetPlan;
  conversation: {
    conversationId: string;
    turns: Array<{ role: 'user' | 'assistant'; content: string; seq: number; memoryDerived: boolean }>;
    withheldByMemory: number;
    droppedByBudget: number;
    usedChars: number;
  } | null;
  dropped: Array<{ ref: string; section: string; score: number; reason: string }>;
  withheld: Array<{ ref: string; section: string; reason: string }>;
  scene: string;
  sceneReason: string;
  terms: string[];
};

/** SSE 事件（/api/conversations/:id/messages/stream）。 */
export type ConversationStreamEvent =
  | { event: 'status'; data: { status: ConversationMessageStatus; messageId: string; conversationId: string; seq: number } }
  | { event: 'delta'; data: { text: string } }
  | {
    event: 'done';
    data: {
      conversationId: string;
      conversation?: Conversation;
      userMessageId: string;
      assistantMessageId: string;
      userMessage?: ConversationMessage;
      assistantMessage?: ConversationMessage;
      status: ConversationMessageStatus;
      answer: string;
      disclosure: ContextDisclosure | null;
      degraded: string | null;
      errorCode?: string | null;
      modelId: string | null;
      outboundStatus: string | null;
      response?: CompanionChatResponse;
      replayed?: boolean;
    };
  }
  | { event: 'error'; data: { conversationId: string; error: string; status: number; message: string } };

/** 记忆生命周期新增字段（DESKTOP-003B）：来源是否仍存在、谁取代了它、敏感类目。 */
export type MemorySourceStatus = 'live' | 'missing';

export type MemorySensitivity = {
  sensitive: boolean;
  categories: string[];
  labels: string[];
};

// ============================================================================
// 成长日记持久化 API 契约（GROWTH-DIARY-001）
// ============================================================================

export type GrowthDiaryScopeApi = 'daily' | 'weekly' | 'monthly' | 'topic_milestone';
export type GrowthDiaryStatusApi = 'draft_generated' | 'user_editing' | 'user_confirmed' | 'dismissed';
export type GrowthDiaryOriginApi = 'manual' | 'ai_draft' | 'ai_assisted_edited';
export type GrowthDiaryEpistemicKind = 'fact' | 'user_feeling' | 'ai_inference' | 'ai_suggestion';
export type GrowthDiarySourceStatus = 'active' | 'updated' | 'deleted';

export type GrowthDiarySourceRefApi = {
  sourceRef: string;
  sourceRevision: number | null;
  epistemicKind: GrowthDiaryEpistemicKind;
  excerptSnapshot: string | null;
  sourceStatus: GrowthDiarySourceStatus;
  title?: string;
  href?: string | null;
  currentRevision?: number | null;
};

export type GrowthDiarySourceInput = {
  sourceRef: string;
  sourceRevision?: number | null;
  epistemicKind?: GrowthDiaryEpistemicKind;
  excerptSnapshot?: string | null;
  title?: string;
  href?: string | null;
};

export type GrowthDiaryAiDraftApi = {
  reviewId: string | null;
  modelLabel: string;
  generatedAt: number;
  summaryText: string;
  bullets: Array<{
    text: string;
    basis: 'observation' | 'inference';
    sourceRefs: string[];
  }>;
  uncertainties: string[];
  sourceRefs: GrowthDiarySourceRefApi[];
  invalidated: boolean;
  invalidReason: string | null;
  dismissed: boolean;
};

export type GrowthDiaryRevisionApi = {
  revision: number;
  confirmedAt: number;
  origin: 'manual' | 'ai_assisted_edited';
  bodyMarkdown: string;
  userReflection: string;
  sources: GrowthDiarySourceRefApi[];
  note: string | null;
};

export type GrowthDiaryRecordApi = {
  id: string;
  scopeType: GrowthDiaryScopeApi;
  dateKey: string;
  timezone: string;
  topicId: string | null;
  status: GrowthDiaryStatusApi;
  origin: GrowthDiaryOriginApi;
  bodyMarkdown: string;
  userReflection: string;
  sources: GrowthDiarySourceRefApi[];
  aiDraft: GrowthDiaryAiDraftApi | null;
  hasStaleSources: boolean;
  revision: number;
  lockVersion: number;
  revisions: GrowthDiaryRevisionApi[];
  confirmedAt: number | null;
  createdAt: number;
  updatedAt: number;
  syncedCaptureId: string | null;
};

export type DiaryDraftDisclosureApi = {
  candidates: Array<{
    ref: string;
    section: string;
    status: 'sent' | 'dropped' | 'withheld' | 'excluded';
    reason: string;
    memoryDerived: boolean;
  }>;
  sent: string[];
  cited: string[];
  rejectedCitations: string[];
  withheld: Array<{ ref: string; section: string; reason: string }>;
  dropped: Array<{ ref: string; section: string; reason: string }>;
  memorySent: boolean;
  allowMemory: boolean;
  scene: 'review';
  requestId: string;
  transport: 'responded' | 'uncertain';
};

export type SaveDiaryDraftInput = {
  timezone?: string;
  bodyMarkdown: string;
  userReflection?: string;
  origin?: 'manual' | 'ai_assisted_edited';
  sources?: GrowthDiarySourceInput[];
  syncedCaptureId?: string | null;
  expectedLockVersion?: number;
  operationId?: string;
};

export type ConfirmDiaryInput = {
  timezone?: string;
  bodyMarkdown: string;
  userReflection?: string;
  origin?: 'manual' | 'ai_assisted_edited';
  sources?: GrowthDiarySourceInput[];
  note?: string | null;
  syncedCaptureId?: string | null;
  expectedLockVersion?: number;
  operationId?: string;
};

export type GenerateDiaryAiDraftInput = {
  timezone?: string;
  useMemory?: boolean;
  operationId?: string;
};

export type GenerateDiaryAiDraftResponse = {
  diary: GrowthDiaryRecordApi;
  disclosure: DiaryDraftDisclosureApi;
};

export type ImportLocalDiariesItemInput = {
  dateKey: string;
  timezone?: string;
  status: GrowthDiaryStatusApi;
  origin: GrowthDiaryOriginApi;
  bodyMarkdown: string;
  userReflection?: string;
  sources?: GrowthDiarySourceInput[];
  aiDraft?: {
    reviewId?: string | null;
    modelLabel: string;
    generatedAt: number;
    summaryText: string;
    bullets: Array<{ text: string; basis: 'observation' | 'inference'; sourceRefs: string[] }>;
    uncertainties: string[];
    sourceRefs: GrowthDiarySourceInput[];
    invalidated: boolean;
    invalidReason?: string | null;
    dismissed: boolean;
  } | null;
  revision: number;
  revisions?: Array<{
    revision: number;
    confirmedAt: number;
    origin: 'manual' | 'ai_assisted_edited';
    bodyMarkdown: string;
    userReflection?: string;
    sources?: GrowthDiarySourceInput[];
    note?: string | null;
  }>;
  confirmedAt?: number | null;
  createdAt?: number;
  updatedAt?: number;
  syncedCaptureId?: string | null;
};

export type ImportLocalDiariesResponse = {
  imported: number;
  skipped: number;
  dateKeys: string[];
};

// ===== DAILY-PLANNER-001：今日实况与需求拆解时段优先级规划 =====

export type TimeBucket = 'morning' | 'afternoon' | 'evening' | 'later';
export type PlanPriority = 'P0' | 'P1' | 'P2';

export const TIME_BUCKET_LABEL: Record<TimeBucket, string> = {
  morning: '上午必做',
  afternoon: '下午推进',
  evening: '晚上收尾',
  later: '暂缓备选',
};

export type TodayScheduleItem = {
  id: string;
  attemptId: string;
  title: string;
  startTime: string;
  endTime: string;
  startsAt: number;
  endsAt: number;
  bucket: TimeBucket;
  state: string;
  note: string | null;
};

export type TodayTodoItem = {
  id: string;
  captureId: string | null;
  step: string;
  cleanTitle: string;
  bucket: TimeBucket;
  priority: PlanPriority;
  state?: string;
  completed?: boolean;
  revision?: number;
  scheduledStartTime: string | null;
  scheduledEndTime: string | null;
  createdAt: number;
  updatedAt: number;
};

export type TodayDiarySummary = {
  id: string;
  dateKey: string;
  title: string;
  status: string;
};

export type TodayOverview = {
  dateKey: string;
  weekday: string;
  localTime: string;
  currentBucket: Exclude<TimeBucket, 'later'>;
  timezone: string;
  schedules: TodayScheduleItem[];
  todos: TodayTodoItem[];
  buckets: Record<TimeBucket, TodayTodoItem[]>;
  recentDiaries: TodayDiarySummary[];
  counts: {
    schedules: number;
    todos: number;
    p0Todos: number;
    completedToday?: number;
  };
};

export type DailyPlanRequirement = {
  id: string;
  title: string;
  detail: string;
  priority: PlanPriority;
};

export type DailyPlanItem = {
  id: string;
  title: string;
  bucket: TimeBucket;
  priority: PlanPriority;
  estimatedMinutes: number | null;
  why: string;
  suggestedStartTime: string | null;
  suggestedEndTime: string | null;
  scheduleByDefault: boolean;
};

export type DailyPlanProposal = {
  dateKey: string;
  weekday: string;
  timezone: string;
  summary: string;
  requirements: DailyPlanRequirement[];
  items: DailyPlanItem[];
  modelId: string;
  durationMs: number;
};

export type ProposeDailyPlanInput = {
  conversationId?: string;
  text?: string;
  userPrompt?: string;
  assistantReply?: string;
  topicId?: string;
  timezone?: string;
  useMemory?: boolean;
};

export type CommitDailyPlanInput = {
  operationId: string;
  dateKey: string;
  timezone?: string;
  topicId?: string | null;
  summary?: string;
  requirements: Array<{
    title: string;
    detail?: string;
    priority: PlanPriority;
  }>;
  items: Array<{
    title: string;
    bucket: TimeBucket;
    priority: PlanPriority;
    estimatedMinutes?: number | null;
    why?: string | null;
    addToSchedule?: boolean;
    startTime?: string | null;
    endTime?: string | null;
  }>;
};

export type CommitDailyPlanResult = {
  captureId: string;
  attempts: Array<{
    id: string;
    step: string;
    bucket: TimeBucket;
    priority: PlanPriority;
    scheduled: boolean;
    scheduleId: string | null;
    startTime: string | null;
    endTime: string | null;
  }>;
  scheduledCount: number;
  skippedSchedules: Array<{ title: string; reason: string }>;
  replayed?: boolean;
};

/* ============================================================================
 *  WEB-ACCESS-001 & AGENT-MCP-001：联网策略、Personal Agent Token 与审计类型
 * ========================================================================== */

export type NetworkSettingsView = {
  webAccessEnabled: boolean;
  effectiveAllowed: boolean;
  offlineOnly: boolean;
  runtimeMode: 'web' | 'desktop';
  maxLevel: number;
  customSearchUrl: string | null;
  hasCustomSearchKey: boolean;
  defaultEngine: 'custom' | 'builtin_public';
  reason: string;
};

export type NetworkSearchTestResponse = {
  ok: boolean;
  engine?: string;
  elapsedMs?: number;
  items?: Array<{
    title: string;
    url: string;
    snippet: string;
    engine: string;
  }>;
  note?: string;
  error?: string;
};

export type AgentScope = 'read' | 'write' | 'delete' | 'sync';

export type AgentTokenItem = {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: AgentScope[];
  enabled: boolean;
  note: string | null;
  createdAt: number;
  updatedAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
};

export type AgentTokensOverviewResponse = {
  tokens: AgentTokenItem[];
  endpoints: {
    origin: string;
    mcpHttpUrl: string;
    restBaseUrl: string;
    openApiUrl: string;
  };
  availableTools: Array<{
    name: string;
    scope: AgentScope;
    description: string;
  }>;
};

export type CreateAgentTokenResponse = {
  token: AgentTokenItem;
  secretToken: string;
};

export type AgentAuditLogItem = {
  id: string;
  tokenId: string | null;
  tokenName: string | null;
  transport: 'mcp_http' | 'rest_api';
  action: string;
  targetRef: string | null;
  scopeRequired: AgentScope;
  status: 'ok' | 'denied' | 'error';
  summary: string | null;
  createdAt: number;
};

/* ============================================================================
 *  SYNC-ENGINE-001：多端联网双向增量同步类型
 * ========================================================================== */

export type SyncQuarantineAction = 'preserve_copy' | 'apply_via_two_step' | 'adopt_remote' | 'keep_local_preserve_remote' | 'revalidate_retry';
export type SyncQuarantineItem = {
  id: string; direction: 'push' | 'pull'; entityType: string; entityId: string; title: string;
  reasonCode: string; reason: string; status: 'open' | 'resolved';
  localRevision: number | null; localState: string | null; localHash: string | null;
  remoteRevision: number | null; remoteState: string | null; remoteHash: string | null;
  baseRevision: number | null; windowSeq: number; coveredSourceSeq: number;
  preservedCopyId: string | null; attemptCount: number; lastAction: string | null; lastResult: string | null;
  availableActions: SyncQuarantineAction[]; createdAt: number; updatedAt: number; resolvedAt: number | null;
};
export type SyncQuarantineActionResult = { ok: boolean; code: string; message: string; preservedCopyId?: string | null; status: SyncRemoteConfigView };
export type SyncConflictRecord = {
  id: string; entityType: string; entityId: string; conflictCopyId: string | null;
  localRevision: number | null; remoteRevision: number | null; summary: string;
  resolved: boolean; createdAt: number; resolvedAt: number | null;
};
export type SyncPairing = { pairingId: string; expiresAt: number };
export type SyncDeviceList = {
  workspaceId: string;
  canPair: boolean;
  pending: SyncPairing | null;
  devices: AgentTokenItem[];
};

export type SyncRemoteConfigView = {
  bindingId: string;
  workspaceId: string | null;
  enabled: boolean; serverUrl: string | null; hasToken: boolean; allowLocal: boolean;
  deviceId: string; deviceName: string; lastPulledSeq: number; lastPushedSeq: number;
  localLatestSeq: number; pendingPushCount: number; autoSyncIntervalSec: number;
  lastSyncAt: number | null; lastSyncStatus: string; lastSyncMessage: string | null;
  lastPullCount: number; lastPushCount: number;
  unresolvedConflicts: SyncConflictRecord[];
  quarantinedCount: number; quarantinedItems: SyncQuarantineItem[];
};
export type SyncTestResult = {
  workspaceId?: string; canPush?: boolean;
  ok: boolean; serverUrl?: string; protocolVersion?: string; latestSeq?: number;
  counts?: Record<string, number>; elapsedMs: number; error?: string;
};

/* ============================================================================
 *  BRIEFING-001：每日早报与晚间自动汇总日记草稿类型
 * ========================================================================== */

export type MorningBriefCaptureItem = {
  id: string;
  kind: string;
  excerpt: string;
  createdAt: number;
};

export type MorningBriefReport = {
  dateKey: string;
  weekday: string;
  localTime: string;
  currentBucket: Exclude<TimeBucket, 'later'>;
  timezone: string;
  greeting: string;
  recommendedTab: 'morning' | 'evening';
  focusHeadline: string;
  topPriorities: TodayTodoItem[];
  schedules: TodayScheduleItem[];
  buckets: TodayOverview['buckets'];
  recentCaptures: MorningBriefCaptureItem[];
  yesterdayOpenCount: number;
  todayDiaryStatus: 'none' | 'draft_generated' | 'user_editing' | 'user_confirmed' | 'dismissed';
  counts: {
    schedules: number;
    todos: number;
    p0Todos: number;
    recentCaptures: number;
  };
};

export type EveningDiaryDraftResult = {
  dateKey: string;
  timezone: string;
  generatedBy: 'ai_assisted' | 'local_deterministic';
  aiModelLabel: string | null;
  aiFallbackReason: string | null;
  bodyMarkdown: string;
  counts: {
    captures: number;
    completedAttempts: number;
    activeAttempts: number;
    experiences: number;
    schedules: number;
    resources: number;
    totalMaterials: number;
  };
  sources: Array<{
    sourceRef: string;
    title: string;
    excerptSnapshot: string;
    href: string | null;
    epistemicKind: 'fact' | 'user_feeling' | 'ai_inference' | 'ai_suggestion';
  }>;
  existingDiary: {
    id: string;
    status: string;
    revision: number;
    lockVersion: number;
    bodyMarkdown: string;
  } | null;
};

export type SyncRunSummary = {
  ok: boolean; pulled: number; pushed: number; conflicts: number; quarantined?: number;
  lastPulledSeq: number; lastPushedSeq: number; elapsedMs: number; message: string;
};
