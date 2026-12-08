/**
 * src/client/v2/diary/contracts.ts
 * 成长日记与认知演变前端契约定义（100% 保留既有导出向后兼容，不虚构未完成的后端 API）。
 * 权威设计来源：docs/SHINIAN-GROWTH-SYSTEM-DESIGN.md
 */

export type EpistemicKind = 'fact' | 'user_feeling' | 'ai_inference' | 'ai_suggestion';

export type GrowthDiaryScope = 'daily' | 'weekly' | 'monthly' | 'topic_timeline';

export type GrowthDiaryStatus =
  | 'draft_generated'
  | 'user_editing'
  | 'user_confirmed'
  | 'dismissed';

export type GrowthSourceStatus = 'active' | 'updated' | 'deleted';

export interface GrowthEventProjection {
  readonly eventId: string;
  readonly eventType: string;
  readonly occurredAt: number;
  readonly recordedAt: number;
  readonly timezone: string;
  readonly sourceType: 'business_record' | 'user_direct' | 'ai_derived' | 'agent_submitted';
  readonly sourceRef: string;
  readonly sourceRevision: number | null;
  readonly topicRefs: readonly string[];
  readonly epistemicKind: EpistemicKind;
  readonly factContent: string;
  readonly userReflection: string | null;
  readonly verificationStatus: 'user_confirmed' | 'unverified' | 'needs_review' | 'source_deleted';
  readonly revision: number;
}

export interface GrowthDiarySourceRef {
  readonly sourceRef: string;
  readonly sourceRevision: number | null;
  readonly epistemicKind: EpistemicKind;
  readonly excerptSnapshot: string | null;
  readonly sourceStatus: GrowthSourceStatus;
  /** 可选：辅助展示与溯源导航 */
  readonly title?: string;
  readonly href?: string | null;
  readonly currentRevision?: number | null;
}

export interface GrowthDiaryEntryContract {
  readonly id: string;
  readonly scope: GrowthDiaryScope;
  readonly periodKey: string;
  readonly timezone: string;
  readonly topicId: string | null;
  readonly status: GrowthDiaryStatus;
  readonly bodyMarkdown: string;
  readonly userReflection: string | null;
  readonly sources: readonly GrowthDiarySourceRef[];
  readonly hasStaleSources: boolean;
  readonly revision: number;
  readonly confirmedAt: number | null;
  readonly updatedAt: number;
}

/** 后续正式后端 `/api/diaries` 上线时接收的标准数据供应器契约 */
export interface GrowthDiaryProviderContract {
  readonly enabled: boolean;
  listEvents?(range: { from: number; to: number; topicId?: string | null }): Promise<GrowthEventProjection[]>;
  getDiary?(scope: GrowthDiaryScope, periodKey: string): Promise<GrowthDiaryEntryContract | null>;
}

// ============================================================================
// DESKTOP-005-UI 视图、时间线、认知演变与版本修订扩展契约
// ============================================================================

export type DiaryViewTab = 'overview' | 'daily' | 'timeline' | 'evolution' | 'review';

/** 成长时间线的五大真实人生维度（自然映射自真实记录，绝不打分或虚构） */
export type GrowthDimension = 'learning' | 'practice' | 'life' | 'interest' | 'thinking';

export type GrowthEntityKind =
  | 'capture'
  | 'attempt'
  | 'experience'
  | 'resource'
  | 'memory'
  | 'plan'
  | 'schedule'
  | 'review'
  | 'diary_reflection';

export interface GrowthTimelineEvent extends GrowthEventProjection {
  readonly entityKind: GrowthEntityKind;
  readonly dimension: GrowthDimension;
  readonly dateKey: string;
  readonly title: string;
  readonly detail: string | null;
  readonly href: string | null;
  readonly outcome?: string | null;
  readonly state?: string | null;
  readonly topicIds: readonly string[];
  readonly contentInvalidated?: boolean;
}

/** 每日成长日记 AI 草稿结构（来自真实后端 /api/reviews，强制标注并支持删除源清洗） */
export interface DailyAiDraft {
  readonly reviewId: string | null;
  readonly modelLabel: string;
  readonly generatedAt: number;
  readonly summaryText: string;
  readonly bullets: ReadonlyArray<{
    readonly text: string;
    readonly basis: 'observation' | 'inference';
    readonly sourceRefs: readonly string[];
  }>;
  readonly uncertainties: readonly string[];
  readonly sourceRefs: readonly GrowthDiarySourceRef[];
  /** 若任一引用源已被删除，标记失效并彻底清除派生摘录，严禁继续展示 */
  readonly invalidated: boolean;
  readonly invalidReason: string | null;
  readonly dismissed: boolean;
}

/** 不可变的历史修订快照（每次用户显式确认保存时追加） */
export interface DailyDiaryRevisionSnapshot {
  readonly revision: number;
  readonly confirmedAt: number;
  readonly origin: 'manual' | 'ai_assisted_edited';
  readonly bodyMarkdown: string;
  readonly userReflection: string;
  readonly sources: readonly GrowthDiarySourceRef[];
  readonly note: string | null;
}

/** 单日成长日记记录（SQLite 权威持久化；含不可变历史修订与来源清洗状态） */
export interface DailyDiaryRecord {
  readonly id: string;
  readonly scopeType?: 'daily' | 'weekly' | 'monthly' | 'topic_milestone';
  readonly dateKey: string;
  readonly timezone: string;
  readonly topicId?: string | null;
  readonly status: GrowthDiaryStatus;
  readonly origin: 'manual' | 'ai_draft' | 'ai_assisted_edited';
  readonly bodyMarkdown: string;
  readonly userReflection: string;
  readonly sources: readonly GrowthDiarySourceRef[];
  readonly aiDraft: DailyAiDraft | null;
  readonly hasStaleSources?: boolean;
  readonly revision: number;
  readonly lockVersion?: number;
  readonly revisions: readonly DailyDiaryRevisionSnapshot[];
  readonly confirmedAt: number | null;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** 若用户曾将本篇日记同步另存为正式念头，保留真实 captureId 以便溯源 */
  readonly syncedCaptureId: string | null;
}

/** 认知演变条目：100% 源自真实记忆取代链、经验采纳版本快照对照、矛盾关系或计划修订 */
export type EvolutionSourceKind =
  | 'memory_supersede'
  | 'experience_revision'
  | 'contradiction_relation'
  | 'plan_revision';

export interface CognitiveEvolutionItem {
  readonly id: string;
  readonly kind: EvolutionSourceKind;
  readonly title: string;
  readonly topicId: string | null;
  readonly updatedAt: number;
  readonly earlierAt: number | null;
  /** 曾经的理解 */
  readonly previousUnderstanding: string;
  readonly previousLabel: string;
  readonly previousHref: string | null;
  /** 当前的理解 */
  readonly currentUnderstanding: string;
  readonly currentLabel: string;
  readonly currentHref: string | null;
  /** 修正依据（来源记录 / 适用条件 / 限制边界 / 矛盾理由） */
  readonly revisionBasis: readonly {
    readonly ref: string;
    readonly label: string;
    readonly excerpt: string | null;
    readonly href: string | null;
    readonly status: GrowthSourceStatus;
  }[];
  /** 相关实践与真实观察结果 */
  readonly relatedPractices: readonly {
    readonly id: string;
    readonly title: string;
    readonly outcome: string | null;
    readonly resultText: string | null;
    readonly observedAt: number | null;
    readonly href: string;
  }[];
  readonly needsRevision: boolean;
  readonly revisionNote: string | null;
}

/** 当前后端权威实体的只读索引，用于实时检测日记/回顾/经验来源是否更新或已删除 */
export interface LiveSourceIndexEntry {
  readonly ref: string;
  readonly title: string;
  readonly revision: number | null;
  readonly href: string | null;
  readonly excerpt: string;
}

/** 供右侧「来源与历史版本」面板展示的统一上下文 */
export interface InspectorFocusContext {
  readonly kind: 'diary' | 'review' | 'evolution' | 'event' | 'overview';
  readonly title: string;
  readonly subtitle: string;
  readonly sources: readonly GrowthDiarySourceRef[];
  readonly revisions: readonly DailyDiaryRevisionSnapshot[];
  readonly contentInvalidated?: boolean;
  readonly invalidReason?: string | null;
  readonly href?: string | null;
}
