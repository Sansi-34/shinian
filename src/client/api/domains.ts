/**
 * SHINIAN-ARCH-001E · 客户端 API 分域清单（**可核对的基线**）。
 *
 * 为什么需要清单而不是一次搬完：`src/client/api.ts` 3,750 行、方法极多，
 * 一次性按领域切文件会产生"大爆炸式重写"，风险远大于收益。
 *
 * 因此本轮采取与 `server/ai/tools/capabilities.ts` 相同的做法：
 * 1. 先把**传输层**抽干净（`src/client/api/transport`，已完成）；
 * 2. 用本清单把每个 API 方法**显式归属**到领域；
 * 3. 由 `tests/arch001/scenarios/e-api-domains.test.ts` 断言：
 *    - 清单里登记的领域文件一旦存在，方法必须真的在那里；
 *    - 迁移进度只允许上升（防止"声明已拆分但实际回退"）。
 *
 * 依赖边界：本文件零依赖（纯数据），可被测试与工具同时读取。
 */

/** 客户端业务领域。顺序即建议迁移顺序（耦合度从低到高）。 */
export const CLIENT_API_DOMAINS = [
  'captures',
  'conversations',
  'diary',
  'memory',
  'plans',
  'schedule',
  'research',
  'agent',
  'sync',
] as const;

export type ClientApiDomain = (typeof CLIENT_API_DOMAINS)[number];

export interface ClientApiDomainSpec {
  readonly domain: ClientApiDomain;
  /** 目标文件（相对 `src/client/api/`）。 */
  readonly target: string;
  /** 该领域方法的命名前缀（用于自动归类）。 */
  readonly methodPrefixes: readonly string[];
  /** 是否已迁移完成（由本清单显式声明，测试会核对真实文件）。 */
  readonly migrated: boolean;
  /** 迁移完成时该文件应导出/包含的方法名（用于核对，不完整时测试只校验"已声明的那部分"）。 */
  readonly expectedMethods: readonly string[];
}

/**
 * 领域归属表。
 *
 * `methodPrefixes` 是按 `api.ts` 里 `api = { ... }` 的方法名归纳的**规则**，
 * 不是手抄清单——这样新增方法会自动被归类，无需同步维护两张表。
 */
export const CLIENT_API_DOMAIN_SPECS: readonly ClientApiDomainSpec[] = [
  {
    domain: 'captures',
    target: 'captures.ts',
    methodPrefixes: ['createCapture', 'listCaptures', 'getCapture', 'updateCapture', 'deleteCapture', 'archiveCapture', 'unarchiveCapture', 'createAttempt', 'updateAttempt', 'deleteAttempt', 'listAttempts'],
    migrated: false,
    expectedMethods: [],
  },
  {
    domain: 'conversations',
    target: 'conversations.ts',
    methodPrefixes: ['createConversation', 'listConversations', 'getConversation', 'renameConversation', 'deleteConversation', 'sendConversationMessage', 'retryConversationTurn', 'cancelConversationTurn', 'loadOlderMessages', 'searchConversations'],
    migrated: false,
    expectedMethods: [],
  },
  {
    domain: 'diary',
    target: 'diary.ts',
    methodPrefixes: ['getDiary', 'saveDiary', 'getDailyDiary', 'saveDailyDiary', 'generateDiary', 'listDiaryRevisions'],
    migrated: false,
    expectedMethods: [],
  },
  {
    domain: 'memory',
    target: 'memory.ts',
    methodPrefixes: ['listMemories', 'getMemory', 'createMemory', 'updateMemory', 'deleteMemory', 'confirmMemory', 'disableMemory', 'enableMemory', 'listMemoryCandidates'],
    migrated: false,
    expectedMethods: [],
  },
  {
    domain: 'plans',
    target: 'plans.ts',
    methodPrefixes: ['getPlanDraft', 'editPlanDraft', 'deferPlanDraft', 'rejectPlanDraft', 'confirmPlanDraft', 'commitPlan', 'listPlans'],
    migrated: false,
    expectedMethods: [],
  },
  {
    domain: 'schedule',
    target: 'schedule.ts',
    methodPrefixes: ['listSchedule', 'createScheduleBlock', 'updateScheduleBlock', 'deleteScheduleBlock', 'getTodayOverview', 'listToday'],
    migrated: false,
    expectedMethods: [],
  },
  {
    domain: 'research',
    target: 'research.ts',
    methodPrefixes: ['createExplore', 'getExplore', 'listExplores', 'searchAskCandidates', 'previewAsk', 'createAskQuery', 'cancelAskQuery'],
    migrated: false,
    expectedMethods: [],
  },
  {
    domain: 'agent',
    target: 'agent.ts',
    methodPrefixes: ['listAgentTokens', 'createAgentToken', 'revokeAgentToken', 'updateAgentToken', 'pairAgentTokenSync', 'listMcpServers', 'createMcpServer', 'updateMcpServer', 'deleteMcpServer'],
    migrated: false,
    expectedMethods: [],
  },
  {
    domain: 'sync',
    target: 'sync.ts',
    methodPrefixes: ['syncPull', 'syncPush', 'getSyncStatus', 'getSyncConflicts', 'resolveSyncConflict'],
    migrated: false,
    expectedMethods: [],
  },
];

/**
 * 按方法名推断它所属的领域。
 *
 * 返回 `null` 表示「尚未归类」——这是一条**真实存在**的债务，
 * 而不是被默认塞进某个万能域（那样清单会失去意义）。
 */
export function domainOfMethod(methodName: string): ClientApiDomain | null {
  for (const spec of CLIENT_API_DOMAIN_SPECS) {
    if (spec.methodPrefixes.some((prefix) => methodName.startsWith(prefix))) return spec.domain;
  }
  return null;
}

/** 已迁移的领域数量（进度指标，只允许上升）。 */
export function migratedDomainCount(specs: readonly ClientApiDomainSpec[] = CLIENT_API_DOMAIN_SPECS): number {
  return specs.filter((spec) => spec.migrated).length;
}
