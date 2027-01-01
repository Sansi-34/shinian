/**
 * src/client/v2/GrowthDiaryV2Page.tsx
 * 拾念 · 成长日记与认知演变工作空间（SHINIAN DESKTOP-005-UI）
 *
 * 产品原则：
 *  - 成长日记不是每日打卡，也不是 AI 对用户人生的评价，而是属于用户自己的真实经历与知识变化；
 *  - 简约、大气、自然、克制，减少卡片堆叠，强调文字阅读、日期层次、留白和时间线；
 *  - 严禁成长分数、排行榜、连续打卡、任务压力提示、虚构经历或伪造尚未完成的 API；
 *  - 严守来源清洗红线：删除来源后立即撤下并清除已失效的 AI 派生摘录。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import api from '../api';
import { timeInTimezone, todayDateKey, useDisplayTimezone } from '../scheduleTime';
import type {
  AiSettings, Capture, ExperienceListItem, ExperiencePublic, ExternalResource,
  GrowthDiaryRecordApi, GrowthDiarySourceInput, ImportLocalDiariesItemInput, KnowledgeRelation,
  PersonalMemory, PracticeAttempt, ReviewListItem, ReviewPublic,
  ScheduleBlock, Topic, WorkspaceAiReference, WorkspacePlan,
} from '../types';
import { useDesktop } from './desktop/DesktopContext';
import { dayLabel } from './format';
import V2Shell from './V2Shell';
import Pill from './ui/Pill';
import Spinner from './ui/Spinner';
import DailyBriefingModal from './home/DailyBriefingModal';
import CognitiveEvolutionView from './diary/CognitiveEvolutionView';
import DailyDiaryView from './diary/DailyDiaryView';
import GrowthTimelineView from './diary/GrowthTimelineView';
import SourceVersionPanel from './diary/SourceVersionPanel';
import StageReviewView from './diary/StageReviewView';
import type {
  CognitiveEvolutionItem, DailyDiaryRecord, DailyDiaryRevisionSnapshot, DiaryViewTab,
  GrowthDiarySourceRef, GrowthTimelineEvent, InspectorFocusContext,
} from './diary/contracts';
import {
  clearLegacyLocalDiaries, isLegacyDiariesMigrated, loadDiaryMap, markLegacyDiariesMigrated,
} from './diary/diaryLocalStore';
import {
  buildCognitiveEvolutions, buildGrowthTimelineEvents, buildLiveSourceIndex, DIMENSION_LABEL,
  ENTITY_KIND_LABEL, formatDateHeading, OUTCOME_TEXT, shiftDateKey, type RealWorkspaceSnapshot,
} from './diary/diaryProjection';
import styles from './GrowthDiaryV2Page.module.css';

const NAV_TABS: Array<{ key: DiaryViewTab; label: string }> = [
  { key: 'overview', label: '总览' },
  { key: 'daily', label: '每日日记' },
  { key: 'timeline', label: '时间线' },
  { key: 'evolution', label: '认知演变' },
  { key: 'review', label: '阶段回顾' },
];

function parseTab(raw: string | null): DiaryViewTab {
  if (raw === 'daily' || raw === 'timeline' || raw === 'evolution' || raw === 'review') {
    return raw;
  }
  return 'overview';
}

function parseDateParam(raw: string | null, fallback: string): string {
  if (raw && /^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  return fallback;
}

function toImportSource(s: GrowthDiarySourceRef): GrowthDiarySourceInput | null {
  const ref = s.sourceRef?.trim();
  if (!ref || !/^[a-z_]+:[a-zA-Z0-9_-]{1,200}$/.test(ref)) return null;
  const out: GrowthDiarySourceInput = { sourceRef: ref };
  if (s.sourceRevision !== undefined) out.sourceRevision = s.sourceRevision;
  if (s.epistemicKind) out.epistemicKind = s.epistemicKind;
  if (s.excerptSnapshot !== undefined) {
    out.excerptSnapshot = s.excerptSnapshot === null ? null : s.excerptSnapshot.slice(0, 400);
  }
  if (s.title) out.title = s.title.slice(0, 240);
  if (s.href !== undefined) out.href = s.href === null ? null : s.href.slice(0, 240);
  return out;
}

function toLegacyImportItem(rec: DailyDiaryRecord): ImportLocalDiariesItemInput {
  const cleanSources = (list: readonly GrowthDiarySourceRef[] | undefined): GrowthDiarySourceInput[] =>
    (list ?? []).map(toImportSource).filter((x): x is GrowthDiarySourceInput => x !== null).slice(0, 60);

  return {
    dateKey: rec.dateKey,
    timezone: rec.timezone,
    status: rec.status,
    origin: rec.origin,
    bodyMarkdown: rec.bodyMarkdown.slice(0, 40_000),
    userReflection: (rec.userReflection ?? '').slice(0, 20_000),
    sources: cleanSources(rec.sources),
    aiDraft: rec.aiDraft
      ? {
          reviewId: rec.aiDraft.reviewId ?? null,
          modelLabel: rec.aiDraft.modelLabel.slice(0, 200),
          generatedAt: rec.aiDraft.generatedAt,
          summaryText: rec.aiDraft.summaryText.slice(0, 10_000),
          bullets: rec.aiDraft.bullets.slice(0, 30).map((b) => ({
            text: b.text.slice(0, 2000),
            basis: b.basis,
            sourceRefs: b.sourceRefs.slice(0, 20),
          })),
          uncertainties: rec.aiDraft.uncertainties.slice(0, 20).map((u) => u.slice(0, 1000)),
          sourceRefs: cleanSources(rec.aiDraft.sourceRefs),
          invalidated: rec.aiDraft.invalidated,
          invalidReason: rec.aiDraft.invalidReason ?? null,
          dismissed: rec.aiDraft.dismissed,
        }
      : null,
    revision: Math.max(0, Math.min(1000, Math.trunc(rec.revision || 0))),
    revisions: (rec.revisions ?? []).slice(0, 100).map((r) => ({
      revision: Math.max(1, Math.trunc(r.revision)),
      confirmedAt: r.confirmedAt,
      origin: r.origin,
      bodyMarkdown: r.bodyMarkdown.slice(0, 40_000),
      userReflection: (r.userReflection ?? '').slice(0, 20_000),
      sources: cleanSources(r.sources),
      note: r.note ? r.note.slice(0, 300) : null,
    })),
    confirmedAt: rec.confirmedAt ?? null,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    syncedCaptureId: rec.syncedCaptureId ?? null,
  };
}

function recordArrayToMap(items: readonly GrowthDiaryRecordApi[]): Record<string, DailyDiaryRecord> {
  const map: Record<string, DailyDiaryRecord> = {};
  for (const item of items) {
    map[item.dateKey] = item;
  }
  return map;
}

export default function GrowthDiaryV2Page() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [timezone] = useDisplayTimezone();
  const todayKey = useMemo(() => todayDateKey(timezone), [timezone]);
  const desktop = useDesktop();
  const vaultId = desktop.workspace.vault?.vaultId ?? 'default';

  const activeTab = parseTab(searchParams.get('view'));
  const selectedDate = parseDateParam(searchParams.get('date'), todayKey);
  const reviewIdParam = searchParams.get('reviewId');

  // 真实后端数据状态
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dataReady, setDataReady] = useState(false);

  const [captures, setCaptures] = useState<Capture[]>([]);
  const [practices, setPractices] = useState<PracticeAttempt[]>([]);
  const [experiences, setExperiences] = useState<ExperienceListItem[]>([]);
  const [experienceDetails, setExperienceDetails] = useState<Map<string, ExperiencePublic>>(
    new Map()
  );
  const [resources, setResources] = useState<ExternalResource[]>([]);
  const [memories, setMemories] = useState<PersonalMemory[]>([]);
  const [plans, setPlans] = useState<WorkspacePlan[]>([]);
  const [schedules, setSchedules] = useState<ScheduleBlock[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [topicCaptureIndex, setTopicCaptureIndex] = useState<Map<string, string[]>>(new Map());
  const [savedReviews, setSavedReviews] = useState<ReviewListItem[]>([]);
  const [contradictions, setContradictions] = useState<KnowledgeRelation[]>([]);
  const [contradictionNodes, setContradictionNodes] = useState<Map<string, WorkspaceAiReference>>(
    new Map()
  );

  // 来自 SQLite 权威库的每日成长日记状态（按 dateKey 索引）
  const [diaries, setDiaries] = useState<Record<string, DailyDiaryRecord>>({});
  const [aiSettings, setAiSettings] = useState<AiSettings | null>(null);
  const aiReady = !desktop.workspace.offlineOnly && Boolean(aiSettings?.configured && aiSettings?.config?.enabled);
  const [migrationBanner, setMigrationBanner] = useState<string | null>(null);

  // 右侧「来源与历史版本」联动状态
  const [previewRevision, setPreviewRevision] = useState<DailyDiaryRevisionSnapshot | null>(null);
  const [eveningBriefOpen, setEveningBriefOpen] = useState(false);
  const [inspectedEvent, setInspectedEvent] = useState<GrowthTimelineEvent | null>(null);
  const [inspectedEvolution, setInspectedEvolution] = useState<CognitiveEvolutionItem | null>(null);
  const [inspectedReview, setInspectedReview] = useState<ReviewPublic | null>(null);
  const [showAllRecent, setShowAllRecent] = useState(false);

  useEffect(() => {
    setDiaries({});
    setAiSettings(null);
    setMigrationBanner(null);
  }, [vaultId]);

  useEffect(() => {
    setPreviewRevision(null);
  }, [selectedDate, activeTab]);

  // 并行加载全部真实后端数据（100% 服务端 SQLite 权威源，零假数据）
  const loadWorkspaceData = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setLoadError(null);
      try {
        const schedFrom = shiftDateKey(todayKey, -30);
        const schedTo = shiftDateKey(todayKey, 14);

        const [
          capRes,
          pracRes,
          expRes,
          resRes,
          memRes,
          planRes,
          topicRes,
          reviewRes,
          contraRes,
          schedRes,
          diaryRes,
          aiRes,
        ] = await Promise.all([
          api.listCaptures(false).catch(() => null),
          api.listPractices({ limit: 100 }).catch(() => null),
          api.listExperiences({ archived: 'exclude', limit: 100 }).catch(() => null),
          api.listResources({ limit: 100 }).catch(() => null),
          api.listMemories({ limit: 100 }).catch(() => null),
          api.listPlans({ limit: 100 }).catch(() => null),
          api.listTopics({ limit: 60, archived: 'include' }).catch(() => null),
          api.listSavedReviews(50).catch(() => null),
          api
            .listKnowledgeRelations({ type: 'contradicts', status: 'confirmed', limit: 60 })
            .catch(() => null),
          api
            .listSchedules({ from: schedFrom, to: schedTo, timezone })
            .catch(() => null),
          api
            .listDiaries({ scopeType: 'daily', limit: 100 })
            .catch(() => null),
          api.getAiSettings().catch(() => null),
        ]);

        if (!capRes && !pracRes && !expRes && !reviewRes && !diaryRes) {
          setLoadError('无法读取本地记录数据，请确认服务正在运行后重试。');
          setLoading(false);
          return;
        }

        const loadedCaptures = capRes?.captures ?? [];
        const loadedPractices = pracRes?.items ?? [];
        const loadedExperiences = expRes?.experiences ?? [];
        const loadedTopics = topicRes?.topics ?? [];

        setCaptures(loadedCaptures);
        setPractices(loadedPractices);
        setExperiences(loadedExperiences);
        setResources(resRes?.items ?? []);
        setMemories(memRes?.items ?? []);
        setPlans(planRes?.items ?? []);
        setTopics(loadedTopics);
        setSavedReviews(reviewRes?.reviews ?? []);
        setContradictions(contraRes?.items ?? []);
        setContradictionNodes(new Map((contraRes?.nodes ?? []).map((n) => [n.ref, n])));
        setSchedules(schedRes?.schedules ?? []);
        if (diaryRes) {
          setDiaries(recordArrayToMap(diaryRes.items));
        }
        setAiSettings(aiRes);
        setDataReady(true);
        setLoading(false);

        // 一次性无感迁移：将升级前暂存于本机 localStorage 的手写日记安全迁入 SQLite 权威库
        if (diaryRes && !isLegacyDiariesMigrated(vaultId)) {
          const legacyMap = loadDiaryMap(vaultId);
          const legacyList = Object.values(legacyMap).filter(
            (r) =>
              r &&
              typeof r.dateKey === 'string' &&
              (r.bodyMarkdown.trim().length > 0 ||
                (r.userReflection ?? '').trim().length > 0 ||
                r.revisions.length > 0 ||
                Boolean(r.aiDraft))
          );
          if (legacyList.length > 0) {
            try {
              const mig = await api.importLocalDiaries(legacyList.map(toLegacyImportItem));
              clearLegacyLocalDiaries(vaultId);
              markLegacyDiariesMigrated(vaultId);
              if (mig.imported > 0) {
                const refreshed = await api.listDiaries({ scopeType: 'daily', limit: 100 }).catch(() => null);
                if (refreshed) setDiaries(recordArrayToMap(refreshed.items));
                setMigrationBanner(
                  `已将本机浏览器中旧版暂存的 ${mig.imported} 篇成长日记自动迁入当前工作空间 SQLite 数据库，现已纳入停机灾备与全量导出。`
                );
              }
            } catch {
              /* 迁移失败时保留旧 localStorage，下次打开再重试，绝不丢数据 */
            }
          } else {
            markLegacyDiariesMigrated(vaultId);
          }
        }

        // 二级增量拉取（不阻塞首屏）：主题成员映射 + 存在修订/行动采纳的经验详情
        const candidateTopics = loadedTopics.slice(0, 16);
        const candidateExps = loadedExperiences
          .filter((e) => e.revision > 1 || e.needsRevision || e.attemptCount > 0)
          .slice(0, 12);

        const [topicDetails, expDetails] = await Promise.all([
          Promise.all(candidateTopics.map((t) => api.getTopic(t.id).catch(() => null))),
          Promise.all(candidateExps.map((e) => api.getExperience(e.id).catch(() => null))),
        ]);

        const capToTopics = new Map<string, string[]>();
        for (const td of topicDetails) {
          if (!td?.topic) continue;
          const tid = td.topic.id;
          for (const m of td.topic.members ?? []) {
            const ids = [m.captureId, m.experienceId].filter(Boolean) as string[];
            for (const cid of ids) {
              const list = capToTopics.get(cid) ?? [];
              if (!list.includes(tid)) list.push(tid);
              capToTopics.set(cid, list);
            }
          }
        }
        setTopicCaptureIndex(capToTopics);

        const detailMap = new Map<string, ExperiencePublic>();
        for (const ed of expDetails) {
          if (ed?.experience) detailMap.set(ed.experience.id, ed.experience);
        }
        setExperienceDetails(detailMap);
      } catch {
        setLoadError('成长日记数据读取失败，请稍后重试。');
        setLoading(false);
      }
    },
    [timezone, todayKey, vaultId]
  );

  useEffect(() => {
    void loadWorkspaceData(false);
  }, [loadWorkspaceData, vaultId]);

  const workspaceSnapshot = useMemo<RealWorkspaceSnapshot>(
    () => ({
      captures,
      practices,
      experiences,
      experienceDetails,
      resources,
      memories,
      plans,
      schedules,
      topics,
      savedReviews,
      contradictions,
      contradictionNodes,
      topicCaptureIndex,
      diaries,
    }),
    [
      captures,
      contradictionNodes,
      contradictions,
      diaries,
      experienceDetails,
      experiences,
      memories,
      plans,
      practices,
      resources,
      savedReviews,
      schedules,
      topicCaptureIndex,
      topics,
    ]
  );

  const liveIndex = useMemo(
    () => buildLiveSourceIndex(workspaceSnapshot),
    [workspaceSnapshot]
  );

  // 当用户跳转到超出最近 100 条分页范围的历史日期时，向 SQLite 权威库按日懒加载并触发服务端实时核验
  useEffect(() => {
    if (!dataReady || activeTab !== 'daily') return;
    let cancelled = false;
    api
      .getDiary(selectedDate)
      .then((res) => {
        if (cancelled) return;
        setDiaries((prev) => {
          if (!res.diary) {
            if (!(selectedDate in prev)) return prev;
            const next = { ...prev };
            delete next[selectedDate];
            return next;
          }
          return { ...prev, [selectedDate]: res.diary };
        });
      })
      .catch(() => {
        /* 保持当前视图不闪烁 */
      });
    return () => {
      cancelled = true;
    };
  }, [activeTab, dataReady, selectedDate]);

  const allEvents = useMemo(
    () => buildGrowthTimelineEvents(workspaceSnapshot, timezone),
    [workspaceSnapshot, timezone]
  );

  const evolutions = useMemo(
    () => buildCognitiveEvolutions(workspaceSnapshot, liveIndex),
    [workspaceSnapshot, liveIndex]
  );

  // 按日期聚合计数（用于左侧静谧日期索引——只用极细中性墨点标记有真实记录的日期，严禁打勾与连续天数）
  const eventsByDate = useMemo(() => {
    const map = new Map<string, GrowthTimelineEvent[]>();
    for (const e of allEvents) {
      const list = map.get(e.dateKey) ?? [];
      list.push(e);
      map.set(e.dateKey, list);
    }
    return map;
  }, [allEvents]);

  const activeDateKeys = useMemo(() => {
    const set = new Set<string>([todayKey, selectedDate]);
    for (const k of eventsByDate.keys()) set.add(k);
    for (const k of Object.keys(diaries)) set.add(k);
    return [...set].sort((a, b) => b.localeCompare(a)).slice(0, 28);
  }, [diaries, eventsByDate, selectedDate, todayKey]);

  const recentReflections = useMemo(() => {
    return Object.values(diaries)
      .filter((d) => d.userReflection.trim().length > 0 || (d.origin !== 'ai_draft' && d.bodyMarkdown.trim().length > 0))
      .sort((a, b) => b.dateKey.localeCompare(a.dateKey))
      .slice(0, 5);
  }, [diaries]);

  const flaggedReviews = useMemo(
    () => savedReviews.filter((r) => r.contentInvalidated || r.changedSourceCount > 0),
    [savedReviews]
  );

  const activeTopics = useMemo(
    () =>
      topics
        .filter((t) => t.archivedAt === null)
        .map((t) => ({ id: t.id, name: t.name })),
    [topics]
  );

  // 路由参数切换
  const navigateTab = useCallback(
    (tab: DiaryViewTab, extra?: { date?: string; reviewId?: string | null }) => {
      const next = new URLSearchParams(searchParams);
      if (tab === 'overview') next.delete('view');
      else next.set('view', tab);
      if (extra?.date) next.set('date', extra.date);
      if (extra?.reviewId) next.set('reviewId', extra.reviewId);
      else next.delete('reviewId');
      setSearchParams(next, { replace: false });
    },
    [searchParams, setSearchParams]
  );

  const openDailyDate = useCallback(
    (dateKey: string) => {
      navigateTab('daily', { date: dateKey });
    },
    [navigateTab]
  );

  const handleDiaryUpdated = useCallback((record: DailyDiaryRecord) => {
    setDiaries((prev) => ({ ...prev, [record.dateKey]: record }));
  }, []);

  const handleDiaryDeleted = useCallback((dateKey: string) => {
    setDiaries((prev) => {
      if (!(dateKey in prev)) return prev;
      const next = { ...prev };
      delete next[dateKey];
      return next;
    });
    setPreviewRevision(null);
  }, []);

  const ensureRightPanelOpen = useCallback(() => {
    if (!desktop.rightPanelOpen) desktop.setRightPanelOpen(true);
  }, [desktop]);

  // 组装右侧「来源与历史版本」联动上下文
  const inspectorContext = useMemo<InspectorFocusContext>(() => {
    if (activeTab === 'daily') {
      const rec = diaries[selectedDate] ?? null;
      const activeSources: GrowthDiarySourceRef[] = previewRevision
        ? [...previewRevision.sources]
        : rec?.sources?.length
          ? [...rec.sources]
          : (eventsByDate.get(selectedDate) ?? [])
              .filter((e) => e.entityKind !== 'diary_reflection')
              .map((e) => ({
                sourceRef: e.sourceRef,
                sourceRevision: e.sourceRevision,
                epistemicKind: e.epistemicKind,
                excerptSnapshot: e.factContent.slice(0, 140),
                sourceStatus: 'active' as const,
                title: e.title,
                href: e.href,
                currentRevision: e.sourceRevision,
              }));
      return {
        kind: 'diary',
        title: `${selectedDate} 来源与版本`,
        subtitle: rec
          ? `当前为${rec.status === 'user_confirmed' ? `已确认版本 v${rec.revision}` : '草稿态'}，共保留 ${rec.revisions.length} 次确认修订。`
          : '当日尚未确认保存日记，下方列出当日可引用的真实业务来源。',
        sources: activeSources,
        revisions: rec?.revisions ?? [],
        contentInvalidated: Boolean(rec?.aiDraft?.invalidated),
        invalidReason: rec?.aiDraft?.invalidReason ?? null,
      };
    }

    if (activeTab === 'review' && inspectedReview) {
      const sources: GrowthDiarySourceRef[] = inspectedReview.sources.map((s) => ({
        sourceRef: `${s.type}:${s.sourceId}`,
        sourceRevision: s.revision,
        epistemicKind: 'fact',
        excerptSnapshot:
          s.deleted || !s.exists ? null : (s.resultText || s.text || '').slice(0, 140),
        sourceStatus: s.deleted || !s.exists ? 'deleted' : s.changed ? 'updated' : 'active',
        title: s.deleted || !s.exists ? '原来源已删除' : s.title,
        href:
          s.deleted || !s.exists
            ? null
            : s.openAttemptId
              ? `/attempt/${s.openAttemptId}`
              : s.openCaptureId
                ? `/capture/${s.openCaptureId}`
                : null,
        currentRevision: s.currentRevision,
      }));
      return {
        kind: 'review',
        title: '阶段回顾来源核验',
        subtitle: `${inspectedReview.range.fromLocal.slice(0, 10)} – ${inspectedReview.range.toLocal.slice(0, 10)} · 共 ${sources.length} 条依据`,
        sources,
        revisions: [],
        contentInvalidated: inspectedReview.contentInvalidated,
        invalidReason: inspectedReview.contentInvalidReason,
        href: `/review/${inspectedReview.id}`,
      };
    }

    if (activeTab === 'evolution' && inspectedEvolution) {
      return {
        kind: 'evolution',
        title: inspectedEvolution.title,
        subtitle: '认知演变依据与原始来源核验',
        sources: inspectedEvolution.revisionBasis.map((b) => ({
          sourceRef: b.ref,
          sourceRevision: null,
          epistemicKind: 'fact',
          excerptSnapshot: b.status === 'deleted' ? null : b.excerpt,
          sourceStatus: b.status,
          title: b.label,
          href: b.href,
        })),
        revisions: [],
        href: inspectedEvolution.currentHref,
      };
    }

    if (inspectedEvent) {
      const live = liveIndex.get(inspectedEvent.sourceRef);
      return {
        kind: 'event',
        title: inspectedEvent.title,
        subtitle: `${ENTITY_KIND_LABEL[inspectedEvent.entityKind]} · ${inspectedEvent.dateKey}`,
        sources: [
          {
            sourceRef: inspectedEvent.sourceRef,
            sourceRevision: inspectedEvent.sourceRevision,
            epistemicKind: inspectedEvent.epistemicKind,
            excerptSnapshot:
              inspectedEvent.contentInvalidated || !live
                ? null
                : inspectedEvent.factContent.slice(0, 160),
            sourceStatus: inspectedEvent.contentInvalidated
              ? 'deleted'
              : live
                ? 'active'
                : 'deleted',
            title: live?.title || inspectedEvent.title,
            href: inspectedEvent.href,
            currentRevision: live?.revision ?? null,
          },
        ],
        revisions: [],
        contentInvalidated: inspectedEvent.contentInvalidated,
        href: inspectedEvent.href,
      };
    }

    return {
      kind: 'overview',
      title: '来源与历史版本',
      subtitle: `当前已联接 ${liveIndex.size} 条真实后端来源；所有日记与回顾引用均会实时核对变更与删除状态。`,
      sources: [],
      revisions: [],
    };
  }, [
    activeTab,
    diaries,
    eventsByDate,
    inspectedEvent,
    inspectedEvolution,
    inspectedReview,
    liveIndex,
    previewRevision,
    selectedDate,
  ]);

  // 左侧静谧导航 + 日期流索引
  const leftPanel = (
    <div className={styles.leftNav}>
      <div className={styles.navGroup} role="navigation" aria-label="成长日记模块导航">
        {NAV_TABS.map((tab) => (
          <button
            key={tab.key}
            type="button"
            className={`${styles.viewBtn} ${activeTab === tab.key ? styles.viewBtnActive : ''}`}
            onClick={() => navigateTab(tab.key)}
          >
            <span className={styles.viewName}>{tab.label}</span>
            {tab.key === 'evolution' && evolutions.length > 0 && (
              <span className={styles.viewCount}>{evolutions.length}</span>
            )}
            {tab.key === 'review' && savedReviews.length > 0 && (
              <span className={styles.viewCount}>{savedReviews.length}</span>
            )}
          </button>
        ))}
      </div>

      <div className={styles.leftSep} />

      <div className={styles.dateIndexHead}>
        <span className={styles.leftHint}>日期索引</span>
        <input
          type="date"
          className={styles.leftDateInput}
          value={selectedDate}
          aria-label="跳转到指定日期的成长日记"
          onChange={(e) => {
            if (e.target.value) openDailyDate(e.target.value);
          }}
        />
      </div>

      <div className={styles.dateIndexList}>
        {activeDateKeys.map((dk) => {
          const dayCount = (eventsByDate.get(dk) ?? []).length;
          const hasConfirmedDiary = diaries[dk]?.status === 'user_confirmed';
          const isCurrent = activeTab === 'daily' && selectedDate === dk;
          const isToday = dk === todayKey;
          return (
            <button
              key={dk}
              type="button"
              className={`${styles.dateIndexBtn} ${isCurrent ? styles.dateIndexBtnActive : ''}`}
              onClick={() => openDailyDate(dk)}
            >
              <span
                className={
                  dayCount > 0 || hasConfirmedDiary ? styles.dateInkDot : styles.dateInkDotEmpty
                }
                aria-hidden="true"
              />
              <span className={styles.dateIndexLabel}>
                {isToday ? `今天 · ${dk.slice(5)}` : dk}
              </span>
              {dayCount > 0 && <span className={styles.viewCount}>{dayCount}</span>}
            </button>
          );
        })}
      </div>

      <div className={styles.leftSep} />
      <Link to="/activity" className={styles.viewBtn}>
        <span className={styles.viewName}>动态曲线 →</span>
      </Link>
    </div>
  );

  // 右侧「来源与历史版本」面板
  const rightPanel = (
    <SourceVersionPanel
      context={inspectorContext}
      timezone={timezone}
      todayKey={todayKey}
      activePreviewRevision={previewRevision?.revision ?? null}
      onSelectRevision={(rev) => setPreviewRevision(rev)}
      flaggedReviews={flaggedReviews}
      onJumpToReview={(rid) => navigateTab('review', { reviewId: rid })}
    />
  );

  // ==================== 模块 1：总览渲染 ====================
  const todayHeading = useMemo(
    () => formatDateHeading(todayKey, todayKey),
    [todayKey]
  );
  const recentEvents = useMemo(() => {
    const cutoff = shiftDateKey(todayKey, -13);
    return allEvents.filter((e) => e.dateKey >= cutoff).slice(0, 14);
  }, [allEvents, todayKey]);
  const visibleRecent = showAllRecent ? recentEvents : recentEvents.slice(0, 5);

  const renderOverview = () => (
    <div className={styles.paperStage}>
      <header className={styles.dateHeader}>
        <div className={styles.dateTitleBlock}>
          <div className={styles.dateEyebrow}>
            <span>总览</span>
            <span className={styles.eyebrowTag}>今天</span>
          </div>
          <h1 className={styles.serifHeading}>
            {todayHeading.main}
            <span className={styles.weekdaySub}>{todayHeading.weekday}</span>
          </h1>
          <p className={styles.pageLead}>
            这里安静地汇集你的真实经历、手写反思与认知变化——不打分、不催打卡，只为让你在往后回头看时认出自己的轨迹。
          </p>
        </div>

        <div className={styles.dateNavBar}>
          <button
            type="button"
            className={styles.primaryQuietBtn}
            onClick={() => openDailyDate(todayKey)}
          >
            打开今日日记
          </button>
          <button
            type="button"
            className={styles.quietBtn}
            onClick={() => setEveningBriefOpen(true)}
            data-testid="diary-open-evening-summary"
          >
            🌙 一键汇总今日日记草稿
          </button>
          <button
            type="button"
            className={styles.quietBtn}
            onClick={() => navigateTab('timeline')}
          >
            浏览时间线
          </button>
        </div>
      </header>

      {/* 最近真实记录（默认展示前 5 条，保持反思/回顾/演变更快进入首屏） */}
      <section className={styles.flowSection} aria-label="最近真实记录">
        <div className={styles.sectionRuleHead}>
          <div className={styles.sectionTitleGroup}>
            <span className={`${styles.epBar} ${styles.epBarFact}`} aria-hidden="true" />
            <h2>最近真实记录</h2>
          </div>
          <button
            type="button"
            className={styles.textAction}
            onClick={() => navigateTab('timeline')}
          >
            全部时间线（{allEvents.length}）→
          </button>
        </div>

        {recentEvents.length === 0 ? (
          <div className={styles.realEmptyState}>
            <p>最近两周还没有真实记录。记下念头、学习资料或完成一次行动后，它们会自然浮现在这里。</p>
            <Link to="/" className={styles.emptyActionLink}>
              前往「今天」自由记录 →
            </Link>
          </div>
        ) : (
          <>
            <ol className={styles.plainRecordList}>
              {visibleRecent.map((evt) => (
                <li key={evt.eventId} className={styles.plainRecordRow}>
                  <div className={styles.plainRecordHead}>
                    <time className={styles.factTime}>
                      {dayLabel(evt.occurredAt, timezone, todayKey)}{' '}
                      {timeInTimezone(evt.occurredAt, timezone)}
                    </time>
                    <span className={styles.kindTag}>{ENTITY_KIND_LABEL[evt.entityKind]}</span>
                    <span className={styles.dimTag}>{DIMENSION_LABEL[evt.dimension]}</span>
                    {evt.outcome && OUTCOME_TEXT[evt.outcome] && (
                      <span className={styles.outcomeTag} data-outcome={evt.outcome}>
                        {OUTCOME_TEXT[evt.outcome]}
                      </span>
                    )}
                    {evt.href && (
                      <Link to={evt.href} className={styles.sourceAnchor}>
                        原记录 →
                      </Link>
                    )}
                  </div>
                  <p
                    className={
                      evt.contentInvalidated ? styles.invalidatedLine : styles.axisMainText
                    }
                  >
                    {evt.factContent}
                  </p>
                </li>
              ))}
            </ol>
            {recentEvents.length > 5 && (
              <div className={styles.recentToggleRow}>
                <button
                  type="button"
                  className={styles.mutedAction}
                  aria-expanded={showAllRecent}
                  onClick={() => setShowAllRecent((v) => !v)}
                >
                  {showAllRecent ? '收起' : `展开全部 (${recentEvents.length})`}
                </button>
              </div>
            )}
          </>
        )}
      </section>

      {/* 用户个人反思 */}
      <section className={styles.flowSection} aria-label="用户反思">
        <div className={styles.sectionRuleHead}>
          <div className={styles.sectionTitleGroup}>
            <span className={`${styles.epBar} ${styles.epBarFeeling}`} aria-hidden="true" />
            <h2>最近手写反思与日记</h2>
          </div>
          <button
            type="button"
            className={styles.textAction}
            onClick={() => openDailyDate(todayKey)}
          >
            写下今天 →
          </button>
        </div>

        {recentReflections.length === 0 ? (
          <p className={styles.quietEmpty}>
            还没有手写的每日反思。任何一天想停下来理清思绪时，随时可以打开该日日记写几句，没有任何频率要求。
          </p>
        ) : (
          <ul className={styles.reflectionIndexList}>
            {recentReflections.map((d) => (
              <li key={d.dateKey}>
                <button
                  type="button"
                  className={styles.reflectionIndexBtn}
                  onClick={() => openDailyDate(d.dateKey)}
                >
                  <div className={styles.plainRecordHead}>
                    <strong className={styles.reflectionDate}>{d.dateKey}</strong>
                    {d.status === 'user_confirmed' && (
                      <Pill kind="done">已确认 v{d.revision}</Pill>
                    )}
                    {d.status === 'user_editing' && <Pill kind="partial">草稿</Pill>}
                  </div>
                  <p className={styles.axisMainText}>
                    {(d.userReflection.trim() || d.bodyMarkdown.trim()).slice(0, 180)}
                  </p>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 历史阶段回顾 & 认知演变入口 */}
      <section className={styles.dualColumnSection} aria-label="历史回顾与认知变化入口">
        <div className={styles.dualCol}>
          <div className={styles.sectionRuleHead}>
            <h2>历史阶段回顾</h2>
            <button
              type="button"
              className={styles.textAction}
              onClick={() => navigateTab('review')}
            >
              进入阶段回顾 →
            </button>
          </div>
          {savedReviews.length === 0 ? (
            <p className={styles.quietEmpty}>
              尚未保存过阶段回顾。可随时进入阶段回顾按周、月或自定义区间浏览真实记录。
            </p>
          ) : (
            <ul className={styles.compactLinkList}>
              {savedReviews.slice(0, 4).map((rv) => (
                <li key={rv.id}>
                  <button
                    type="button"
                    className={styles.compactLinkBtn}
                    onClick={() => navigateTab('review', { reviewId: rv.id })}
                  >
                    <div className={styles.compactLinkTop}>
                      <strong>
                        {rv.range.fromLocal.slice(0, 10)} – {rv.range.toLocal.slice(0, 10)}
                      </strong>
                      {rv.contentInvalidated && <Pill kind="fail">已失效撤下</Pill>}
                    </div>
                    <span>
                      {rv.contentInvalidated
                        ? '原始来源已删，已失效 AI 摘录不再显示'
                        : (rv.overview || '已保存阶段回顾').slice(0, 72)}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className={styles.dualCol}>
          <div className={styles.sectionRuleHead}>
            <h2>近期认知演变</h2>
            <button
              type="button"
              className={styles.textAction}
              onClick={() => navigateTab('evolution')}
            >
              查看认知演变 →
            </button>
          </div>
          {evolutions.length === 0 ? (
            <p className={styles.quietEmpty}>
              当你在经验库修订理解、在个人记忆取代旧认知或标记矛盾观点时，变化脉络会自然呈现在这里。
            </p>
          ) : (
            <ul className={styles.compactLinkList}>
              {evolutions.slice(0, 3).map((ev) => (
                <li key={ev.id}>
                  <button
                    type="button"
                    className={styles.compactLinkBtn}
                    onClick={() => {
                      setInspectedEvolution(ev);
                      navigateTab('evolution');
                    }}
                  >
                    <div className={styles.compactLinkTop}>
                      <strong>{ev.title}</strong>
                      <span className={styles.mutedCount}>
                        {dayLabel(ev.updatedAt, timezone, todayKey)}
                      </span>
                    </div>
                    <span>{ev.currentUnderstanding.slice(0, 72)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>
    </div>
  );

  return (
    <V2Shell
      left={leftPanel}
      leftTitle="成长"
      leftCount={allEvents.length}
      mobileLeftLabel="日期与视图"
      right={rightPanel}
      rightTitle="来源与历史版本"
      statusLeft={
        loading
          ? '正在同步真实成长记录…'
          : `成长日记 · ${allEvents.length} 条真实记录 · ${evolutions.length} 条认知变化 · 时区 ${timezone}`
      }
      statusRight={
        <span>
          {NAV_TABS.find((t) => t.key === activeTab)?.label ?? '总览'}
        </span>
      }
    >
      {loading ? (
        <div className={styles.centerLoading}>
          <Spinner />
          <span>正在从本地数据库读取真实经历与版本来源…</span>
        </div>
      ) : loadError ? (
        <div className={styles.centerLoading}>
          <p className={styles.quietEmpty}>{loadError}</p>
          <button
            type="button"
            className={styles.quietBtn}
            onClick={() => void loadWorkspaceData(false)}
          >
            重新加载
          </button>
        </div>
      ) : (
        <>
          {migrationBanner && (
            <div className={styles.inlineNotice} data-tone="ok" role="status" style={{ marginBottom: 16 }}>
              <span>{migrationBanner}</span>
              <button
                type="button"
                className={styles.textAction}
                style={{ marginLeft: 12 }}
                onClick={() => setMigrationBanner(null)}
              >
                知道了
              </button>
            </div>
          )}

          {activeTab === 'overview' && renderOverview()}

          {activeTab === 'daily' && (
            <DailyDiaryView
              dateKey={selectedDate}
              todayKey={todayKey}
              timezone={timezone}
              dayEvents={eventsByDate.get(selectedDate) ?? []}
              diary={diaries[selectedDate] ?? null}
              liveIndex={liveIndex}
              previewRevision={previewRevision}
              onExitRevisionPreview={() => setPreviewRevision(null)}
              onChangeDate={openDailyDate}
              onDiaryUpdated={handleDiaryUpdated}
              onDiaryDeleted={handleDiaryDeleted}
              onReloadWorkspace={() => loadWorkspaceData(true)}
              onOpenSourcesPanel={ensureRightPanelOpen}
              onSyncCaptureCreated={() => void loadWorkspaceData(true)}
              onMemoryCreated={() => void loadWorkspaceData(true)}
              topics={activeTopics}
              aiReady={aiReady}
            />
          )}

          {activeTab === 'timeline' && (
            <GrowthTimelineView
              events={allEvents}
              topics={topics}
              timezone={timezone}
              todayKey={todayKey}
              onOpenDate={openDailyDate}
              onInspectEvent={(evt) => {
                setInspectedEvent(evt);
                ensureRightPanelOpen();
              }}
            />
          )}

          {activeTab === 'evolution' && (
            <CognitiveEvolutionView
              items={evolutions}
              topics={topics}
              timezone={timezone}
              todayKey={todayKey}
              onInspectEvolution={(item) => {
                setInspectedEvolution(item);
                ensureRightPanelOpen();
              }}
            />
          )}

          {activeTab === 'review' && (
            <StageReviewView
              timezone={timezone}
              todayKey={todayKey}
              savedReviews={savedReviews}
              initialReviewId={reviewIdParam}
              onReviewsChanged={() => void loadWorkspaceData(true)}
              onInspectReview={(rv) => {
                setInspectedReview(rv);
                if (rv) ensureRightPanelOpen();
              }}
              aiReady={aiReady}
            />
          )}
        </>
      )}

      <DailyBriefingModal
        open={eveningBriefOpen}
        initialTab="evening"
        timezone={timezone}
        dateKey={todayKey}
        aiReady={aiReady}
        useMemory={true}
        onClose={() => setEveningBriefOpen(false)}
        onDataChanged={() => void loadWorkspaceData(true)}
      />
    </V2Shell>
  );
}
