// 拾念 V2 · 个人记忆（/memories）· SHINIAN MEMORY-002
// 设计：Apple / Notion / Obsidian 简洁与秩序感；紧凑列表 + 按需展开详情，零虚构数据。
// 数据：100% 依据服务端真实 API（/api/memories*、/api/settings/memory、/api/ai/memory-candidates），
//       不假设未交付后端接口，不在后端失败时展示成功状态，不通过前端隐藏代替后端删除。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import api, { ApiError } from '../api';
import type {
  AiSettings,
  MemoryCandidateConflict,
  MemoryKind,
  MemoryScope,
  MemorySourceType,
  PersonalMemory,
  Topic,
} from '../types';
import {
  MEMORY_KIND_GROUP_HINT,
  MEMORY_KIND_LABEL,
  MEMORY_KIND_OPTIONS,
  MEMORY_SOURCE_TYPE_LABEL,
  MEMORY_STATUS_LABEL,
  MEMORY_VERIFICATION_LABEL,
  formatTime,
  memoryErrorText,
} from '../types';
import { todayDateKey, useDisplayTimezone } from '../scheduleTime';
import { dayLabel } from './format';
import { useLongTermMemoryEnabled } from './preferences';
import { refToHref, refTypeLabel } from './memory/ContextSourcesPanel';
import V2Shell from './V2Shell';
import Pill from './ui/Pill';
import Button from './ui/Button';
import Spinner from './ui/Spinner';
import ReturnBar from './ui/ReturnBar';
import { useDesktop } from './desktop/DesktopContext';
import './shared.css';
import styles from './MemoriesV2Page.module.css';

type MemoryTab = 'all' | 'active' | 'candidate' | 'inactive';
type SourceOriginFilter = 'all' | MemorySourceType;
type TopicScopeFilter = 'all' | 'global' | string;

type SourceOption = {
  ref: string;
  label: string;
  kindLabel: string;
  href: string | null;
};

type SourceLookupState =
  | { status: 'loading' }
  | { status: 'ok'; title: string; href: string | null }
  | { status: 'deleted' }
  | { status: 'error' };

const PAGE_LIMIT = 100;

function memoryHeadline(memory: PersonalMemory): string {
  if (memory.title?.trim()) return memory.title.trim();
  const first = memory.content.trim().split(/[\n。！？]/)[0]?.trim() || memory.content.trim();
  return first.length > 48 ? `${first.slice(0, 48)}…` : first;
}

function toDateInputValue(ts: number | null): string {
  if (!ts || !Number.isFinite(ts)) return '';
  return new Date(ts).toISOString().slice(0, 10);
}

function fromDateInputValue(raw: string): number | null {
  if (!raw.trim()) return null;
  const ms = new Date(`${raw.trim()}T23:59:59`).getTime();
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function parseApiError(
  e: unknown,
  fallback: string
): {
  code: string;
  message: string;
  isConflict: boolean;
  isUnavailable: boolean;
  isAuthError: boolean;
} {
  if (e instanceof ApiError) {
    const code = String(e.body?.error ?? '');
    if (e.status === 401) {
      return {
        code: 'unauthenticated',
        message: memoryErrorText('unauthenticated'),
        isConflict: false,
        isUnavailable: false,
        isAuthError: true,
      };
    }
    if (e.status === 403) {
      return {
        code: 'forbidden',
        message: memoryErrorText('forbidden'),
        isConflict: false,
        isUnavailable: false,
        isAuthError: true,
      };
    }
    if (e.status === 0 || e.status === 502 || e.status === 503 || e.status === 504) {
      return {
        code: code || 'service_unavailable',
        message: e.body?.message || memoryErrorText('service_unavailable'),
        isConflict: false,
        isUnavailable: true,
        isAuthError: false,
      };
    }
    const msg = e.body?.message || memoryErrorText(code, fallback);
    return {
      code,
      message: msg,
      isConflict: e.status === 409 && code === 'revision_conflict',
      isUnavailable: false,
      isAuthError: code === 'authorization_revoked' || code === 'outbound_memory_denied',
    };
  }
  if (e instanceof TypeError) {
    return {
      code: 'service_unavailable',
      message: '无法连接本地后端服务，请确认服务正在运行后重试。',
      isConflict: false,
      isUnavailable: true,
      isAuthError: false,
    };
  }
  return { code: '', message: fallback, isConflict: false, isUnavailable: false, isAuthError: false };
}

/** 检测一条记忆是否有任一来源已被服务端标为 missing 或前端探测已删除 */
function hasBrokenSource(
  memory: PersonalMemory,
  sourceMeta: Record<string, SourceLookupState>
): boolean {
  if ((memory.sources ?? []).some((s) => s.status === 'missing')) return true;
  if (sourceMeta[memory.sourceRef]?.status === 'deleted') return true;
  return (memory.sources ?? []).some(
    (s) => sourceMeta[`${s.sourceEntityType}:${s.sourceEntityId}`]?.status === 'deleted'
  );
}

/** 终态记忆按 memoryLifecycle.ts 规则不可原地编辑或恢复启用 */
function isTerminalMemoryStatus(status: PersonalMemory['status']): boolean {
  return status === 'superseded' || status === 'expired';
}

export default function MemoriesV2Page() {
  const [searchParams, setSearchParams] = useSearchParams();
  const returnTo = searchParams.get('returnTo');
  const [tz] = useDisplayTimezone();
  const [longTermEnabled, setLongTermEnabled, memorySettingMeta] = useLongTermMemoryEnabled();
  const { workspace, appMeta, runtimeStatus, isOnline, pushNotice } = useDesktop();
  const offlineLocked = workspace.offlineOnly || appMeta?.offlineOnly === true;
  const desktopCoreDown = workspace.mode === 'desktop' && runtimeStatus.hasActiveError;

  const normalizeTab = (raw: string | null): MemoryTab => {
    if (raw === 'confirmed' || raw === 'active') return 'active';
    if (raw === 'candidate') return 'candidate';
    if (raw === 'disabled' || raw === 'inactive' || raw === 'history') return 'inactive';
    return 'all';
  };

  const [tab, setTab] = useState<MemoryTab>(() => normalizeTab(searchParams.get('tab')));
  const [kindFilter, setKindFilter] = useState<MemoryKind | 'all'>('all');
  const [originFilter, setOriginFilter] = useState<SourceOriginFilter>('all');
  const [topicFilter, setTopicFilter] = useState<TopicScopeFilter>('all');
  const [queryText, setQueryText] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');

  // 当前列表数据（受服务端 q / kind 筛选与分页影响）
  const [memories, setMemories] = useState<PersonalMemory[]>([]);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  // 无筛选全库真实概览（保证统计栏不因搜索/类型筛选而失真）
  const [overviewMemories, setOverviewMemories] = useState<PersonalMemory[]>([]);
  const [overviewHasMore, setOverviewHasMore] = useState(false);

  const [topics, setTopics] = useState<Topic[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [backendUnavailable, setBackendUnavailable] = useState(false);
  const [authErrorNotice, setAuthErrorNotice] = useState<string | null>(null);
  const [aiSettings, setAiSettings] = useState<AiSettings | null>(null);

  // 记录本次提炼候选时服务端返回的冲突映射（memoryId -> conflicts）
  const [candidateConflicts, setCandidateConflicts] = useState<Record<string, MemoryCandidateConflict[]>>({});
  // 候选确认时勾选取代的旧记忆 id 映射（memoryId -> oldIds[]）
  const [supersedePicks, setSupersedePicks] = useState<Record<string, string[]>>({});
  // 编辑已生效记忆时可选取代的旧记忆 id 列表
  const [editSupersedeIds, setEditSupersedeIds] = useState<string[]>([]);

  const [expandedId, setExpandedId] = useState<string | null>(() => searchParams.get('focus'));
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editKind, setEditKind] = useState<MemoryKind>('preference');
  const [editContent, setEditContent] = useState('');
  const [editScope, setEditScope] = useState<MemoryScope>('global');
  const [editTopicId, setEditTopicId] = useState('');
  const [editValidUntil, setEditValidUntil] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [conflictId, setConflictId] = useState<string | null>(null);

  // 手动新建记忆表单
  const [composerOpen, setComposerOpen] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newKind, setNewKind] = useState<MemoryKind>('preference');
  const [newContent, setNewContent] = useState('');
  const [newSourceRef, setNewSourceRef] = useState('');
  const [newScope, setNewScope] = useState<MemoryScope>('global');
  const [newTopicId, setNewTopicId] = useState('');
  const [newValidUntil, setNewValidUntil] = useState('');
  const [creating, setCreating] = useState(false);
  const [sourceOptions, setSourceOptions] = useState<SourceOption[]>([]);
  const [sourcesLoading, setSourcesLoading] = useState(false);

  // 来源详情解析缓存
  const [sourceMeta, setSourceMeta] = useState<Record<string, SourceLookupState>>({});
  const [extracting, setExtracting] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const hasServerFilter = Boolean(appliedQuery.trim() || kindFilter !== 'all');
  const hasAnyFilter = Boolean(
    hasServerFilter || originFilter !== 'all' || topicFilter !== 'all'
  );

  const loadMemories = useCallback(
    async (q = appliedQuery, kind = kindFilter) => {
      setLoading(true);
      setLoadError(null);
      setBackendUnavailable(false);
      setAuthErrorNotice(null);
      try {
        const filteredPromise = api.listMemories({
          q: q.trim() || undefined,
          kind: kind === 'all' ? undefined : kind,
          limit: PAGE_LIMIT,
          offset: 0,
        });
        const needSeparateOverview = Boolean(q.trim() || kind !== 'all');
        const overviewPromise = needSeparateOverview
          ? api.listMemories({ limit: PAGE_LIMIT, offset: 0 }).catch(() => null)
          : null;

        const [res, overviewRes] = await Promise.all([filteredPromise, overviewPromise]);
        const items = res.items ?? [];
        setMemories(items);
        setNextOffset(res.nextOffset ?? null);
        if (!needSeparateOverview) {
          setOverviewMemories(items);
          setOverviewHasMore(res.nextOffset !== null && res.nextOffset !== undefined);
        } else if (overviewRes) {
          setOverviewMemories(overviewRes.items ?? []);
          setOverviewHasMore(overviewRes.nextOffset !== null && overviewRes.nextOffset !== undefined);
        }
      } catch (e) {
        const parsed = parseApiError(e, '加载个人记忆失败，请稍后重试。');
        setLoadError(parsed.message);
        if (parsed.isUnavailable) setBackendUnavailable(true);
        if (parsed.isAuthError) setAuthErrorNotice(parsed.message);
      } finally {
        setLoading(false);
      }
    },
    [appliedQuery, kindFilter]
  );

  const loadMoreMemories = useCallback(async () => {
    if (nextOffset === null || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const res = await api.listMemories({
        q: appliedQuery.trim() || undefined,
        kind: kindFilter === 'all' ? undefined : kindFilter,
        limit: PAGE_LIMIT,
        offset: nextOffset,
      });
      const more = res.items ?? [];
      setMemories((prev) => {
        const seen = new Set(prev.map((m) => m.id));
        return [...prev, ...more.filter((m) => !seen.has(m.id))];
      });
      setNextOffset(res.nextOffset ?? null);
      if (!hasServerFilter) {
        setOverviewMemories((prev) => {
          const seen = new Set(prev.map((m) => m.id));
          return [...prev, ...more.filter((m) => !seen.has(m.id))];
        });
        setOverviewHasMore(res.nextOffset !== null && res.nextOffset !== undefined);
      }
    } catch (e) {
      const parsed = parseApiError(e, '加载更多记忆失败，请稍后重试。');
      setError(parsed.message);
      if (parsed.isUnavailable) setBackendUnavailable(true);
    } finally {
      setLoadingMore(false);
    }
  }, [nextOffset, loadingMore, appliedQuery, kindFilter, hasServerFilter]);

  const loadSourceOptions = useCallback(async () => {
    setSourcesLoading(true);
    try {
      const [capRes, expRes, topicRes, planRes, practiceRes, convRes] = await Promise.all([
        api.listCaptures(false).catch(() => ({ captures: [] })),
        api.listExperiences().catch(() => ({ experiences: [] })),
        api.listTopics({ archived: 'exclude' }).catch(() => ({ topics: [] })),
        api.listPlans({ limit: 20 }).catch(() => ({ items: [] })),
        api.listPractices({ limit: 20 }).catch(() => ({ items: [] })),
        api.listConversations({ status: 'active', limit: 10 }).catch(() => ({ items: [] })),
      ]);
      const activeTopics = topicRes.topics ?? [];
      setTopics(activeTopics);
      if (activeTopics[0] && !newTopicId) {
        setNewTopicId(activeTopics[0].id);
      }

      const opts: SourceOption[] = [];
      for (const c of (capRes.captures ?? []).filter((x) => x.kind !== 'experience').slice(0, 15)) {
        opts.push({
          ref: `capture:${c.id}`,
          label: c.rawText.trim().slice(0, 44) || c.id,
          kindLabel: '念头',
          href: `/capture/${c.id}`,
        });
      }
      for (const a of (practiceRes.items ?? []).slice(0, 15)) {
        opts.push({
          ref: `attempt:${a.id}`,
          label: a.step.trim().slice(0, 44) || a.id,
          kindLabel: '实践',
          href: `/attempt/${a.id}`,
        });
      }
      for (const ex of (expRes.experiences ?? []).slice(0, 15)) {
        opts.push({
          ref: `experience:${ex.id}`,
          label: ex.title.trim().slice(0, 44) || ex.id,
          kindLabel: '经验',
          href: `/experience/${ex.id}`,
        });
      }
      for (const t of activeTopics.slice(0, 15)) {
        opts.push({
          ref: `topic:${t.id}`,
          label: t.name.trim().slice(0, 44) || t.id,
          kindLabel: '主题',
          href: `/topics/${t.id}`,
        });
      }
      for (const p of (planRes.items ?? []).slice(0, 15)) {
        opts.push({
          ref: `plan:${p.id}`,
          label: p.content.title.trim().slice(0, 44) || p.id,
          kindLabel: '计划',
          href: `/plans/${p.id}`,
        });
      }
      for (const conv of (convRes.items ?? []).slice(0, 10)) {
        opts.push({
          ref: `conversation:${conv.id}`,
          label: conv.title.trim().slice(0, 44) || conv.id,
          kindLabel: '对话',
          href: `/?conversation=${encodeURIComponent(conv.id)}`,
        });
      }
      setSourceOptions(opts);
      setNewSourceRef((prev) => prev || opts[0]?.ref || '');
    } finally {
      setSourcesLoading(false);
    }
  }, [newTopicId]);

  useEffect(() => {
    void loadMemories();
  }, [loadMemories]);

  useEffect(() => {
    void loadSourceOptions();
    api.getAiSettings().then(setAiSettings).catch(() => setAiSettings(null));
  }, [loadSourceOptions]);

  useEffect(() => {
    const focus = searchParams.get('focus');
    if (focus) setExpandedId(focus);
    setTab(normalizeTab(searchParams.get('tab')));
  }, [searchParams]);

  const inspectSource = useCallback(async (sourceRef: string, knownMissing = false) => {
    if (!sourceRef) return;
    if (knownMissing) {
      setSourceMeta((prev) => ({ ...prev, [sourceRef]: { status: 'deleted' } }));
      return;
    }
    setSourceMeta((prev) => {
      if (prev[sourceRef]) return prev;
      return { ...prev, [sourceRef]: { status: 'loading' } };
    });
    const idx = sourceRef.indexOf(':');
    const type = idx > 0 ? sourceRef.slice(0, idx) : '';
    const id = idx > 0 ? sourceRef.slice(idx + 1) : '';
    if (!type || !id) {
      setSourceMeta((prev) => ({ ...prev, [sourceRef]: { status: 'deleted' } }));
      return;
    }
    try {
      if (type === 'capture') {
        const res = await api.getCapture(id);
        setSourceMeta((prev) => ({
          ...prev,
          [sourceRef]: { status: 'ok', title: res.capture.rawText.slice(0, 60), href: `/capture/${id}` },
        }));
      } else if (type === 'experience') {
        const res = await api.getExperience(id);
        setSourceMeta((prev) => ({
          ...prev,
          [sourceRef]: { status: 'ok', title: res.experience.title, href: `/experience/${id}` },
        }));
      } else if (type === 'attempt') {
        const res = await api.getAttempt(id);
        setSourceMeta((prev) => ({
          ...prev,
          [sourceRef]: { status: 'ok', title: res.attempt.step, href: `/attempt/${id}` },
        }));
      } else if (type === 'topic') {
        const res = await api.getTopic(id);
        setSourceMeta((prev) => ({
          ...prev,
          [sourceRef]: { status: 'ok', title: res.topic.name, href: `/topics/${id}` },
        }));
      } else if (type === 'plan') {
        const res = await api.getPlan(id);
        setSourceMeta((prev) => ({
          ...prev,
          [sourceRef]: { status: 'ok', title: res.plan.content.title, href: `/plans/${id}` },
        }));
      } else if (type === 'conversation') {
        const res = await api.getConversation(id);
        setSourceMeta((prev) => ({
          ...prev,
          [sourceRef]: {
            status: 'ok',
            title: res.conversation.title,
            href: `/?conversation=${encodeURIComponent(id)}`,
          },
        }));
      } else if (type === 'resource') {
        const res = await api.getResource(id);
        setSourceMeta((prev) => ({
          ...prev,
          [sourceRef]: {
            status: 'ok',
            title: res.resource.title,
            href: `/resource/${encodeURIComponent(id)}`,
          },
        }));
      } else if (type === 'memory') {
        const res = await api.getMemory(id);
        setSourceMeta((prev) => ({
          ...prev,
          [sourceRef]: {
            status: 'ok',
            title: memoryHeadline(res.memory),
            href: `/memories?focus=${encodeURIComponent(id)}`,
          },
        }));
      } else {
        setSourceMeta((prev) => ({
          ...prev,
          [sourceRef]: { status: 'ok', title: sourceRef, href: refToHref(sourceRef) },
        }));
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setSourceMeta((prev) => ({ ...prev, [sourceRef]: { status: 'deleted' } }));
      } else if (e instanceof TypeError) {
        setSourceMeta((prev) => ({ ...prev, [sourceRef]: { status: 'error' } }));
      } else {
        setSourceMeta((prev) => ({ ...prev, [sourceRef]: { status: 'deleted' } }));
      }
    }
  }, []);

  useEffect(() => {
    if (!expandedId) return;
    const found = memories.find((m) => m.id === expandedId) ?? overviewMemories.find((m) => m.id === expandedId);
    if (!found) return;
    const missingMap = new Map<string, boolean>();
    for (const s of found.sources ?? []) {
      missingMap.set(`${s.sourceEntityType}:${s.sourceEntityId}`, s.status === 'missing');
    }
    void inspectSource(found.sourceRef, missingMap.get(found.sourceRef) === true);
    for (const s of found.sources ?? []) {
      const ref = `${s.sourceEntityType}:${s.sourceEntityId}`;
      void inspectSource(ref, s.status === 'missing');
    }
    if (found.scope === 'topic' && found.topicId) {
      void inspectSource(`topic:${found.topicId}`, false);
    }
  }, [expandedId, memories, overviewMemories, inspectSource]);

  const topicMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const t of topics) map.set(t.id, t.name);
    return map;
  }, [topics]);

  const memoryById = useMemo(() => {
    const map = new Map<string, PersonalMemory>();
    for (const m of overviewMemories) map.set(m.id, m);
    for (const m of memories) map.set(m.id, m);
    return map;
  }, [overviewMemories, memories]);

  // 基于当前已加载列表建立前端维度筛选（来源性质 & 主题范围）
  const filteredMemories = useMemo(() => {
    return memories.filter((m) => {
      if (originFilter !== 'all' && m.sourceType !== originFilter) return false;
      if (topicFilter === 'global') {
        if (m.scope !== 'global') return false;
      } else if (topicFilter !== 'all') {
        if (m.topicId !== topicFilter) return false;
      }
      return true;
    });
  }, [memories, originFilter, topicFilter]);

  const activeList = useMemo(() => filteredMemories.filter((m) => m.status === 'active'), [filteredMemories]);
  const candidateList = useMemo(
    () => filteredMemories.filter((m) => m.status === 'candidate'),
    [filteredMemories]
  );
  const inactiveList = useMemo(
    () =>
      filteredMemories.filter(
        (m) => m.status === 'disabled' || m.status === 'expired' || m.status === 'superseded'
      ),
    [filteredMemories]
  );

  // 全库真实统计（不受当前筛选扭曲；若超过 100 条则带 "+" 后缀诚实提示）
  const stats = useMemo(() => {
    const base = overviewMemories;
    const active = base.filter((m) => m.status === 'active');
    const candidate = base.filter((m) => m.status === 'candidate');
    const disabled = base.filter((m) => m.status === 'disabled');
    const superseded = base.filter((m) => m.status === 'superseded');
    const expired = base.filter((m) => m.status === 'expired');
    const historyCount = disabled.length + superseded.length + expired.length;

    const brokenSourceCount = base.filter((m) => hasBrokenSource(m, sourceMeta)).length;

    // 真实潜在冲突：候选记忆与同类同范围生效记忆不同，或同一类别+范围存在多条生效偏好/决定
    let conflictCount = 0;
    for (const cand of candidate) {
      const recorded = candidateConflicts[cand.id];
      const matches =
        recorded && recorded.length > 0
          ? recorded
          : active.filter(
              (a) =>
                a.id !== cand.id &&
                a.kind === cand.kind &&
                (cand.topicId === null || a.topicId === cand.topicId)
            );
      if (matches.length > 0) conflictCount += 1;
    }

    return {
      total: base.length,
      activeCount: active.length,
      candidateCount: candidate.length,
      disabledCount: disabled.length,
      supersededCount: superseded.length,
      expiredCount: expired.length,
      historyCount,
      brokenSourceCount,
      conflictCount,
    };
  }, [overviewMemories, sourceMeta, candidateConflicts]);

  // 真实版本变化记录（存在 supersedesId / replacedBy / superseded / revision > 1）
  const versionEvents = useMemo(() => {
    const base = overviewMemories.length > 0 ? overviewMemories : memories;
    return base
      .filter(
        (m) =>
          m.status === 'superseded' ||
          Boolean(m.supersedesId) ||
          Boolean(m.replacedBy) ||
          m.revision > 1
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 12);
  }, [overviewMemories, memories]);

  // 反查某条记忆在当前已加载记忆中「取代了哪些旧记忆」
  const getSupersededOldMemories = useCallback(
    (memory: PersonalMemory): Array<{ id: string; content: string; status: string }> => {
      const found = new Map<string, { id: string; content: string; status: string }>();
      // 后端 confirmMemory/editMemory 会把旧记忆的 supersedes_id 写成新记忆的 id
      for (const other of memoryById.values()) {
        if (other.id !== memory.id && other.supersedesId === memory.id) {
          found.set(other.id, { id: other.id, content: other.content, status: other.status });
        }
      }
      // 后端 memoryView.replacedBy 也是按 WHERE supersedes_id = memory.id 查出
      if (memory.replacedBy && memory.replacedBy.id !== memory.id) {
        found.set(memory.replacedBy.id, memory.replacedBy);
      }
      return Array.from(found.values());
    },
    [memoryById]
  );

  // 同类型同范围潜在冲突检测（优先消费创建候选时服务端返回的 conflicts，其次基于真实有效列表比对）
  const getConflictsForCandidate = useCallback(
    (cand: PersonalMemory): MemoryCandidateConflict[] => {
      const recorded = candidateConflicts[cand.id];
      if (recorded && recorded.length > 0) return recorded;
      const pool = overviewMemories.length > 0 ? overviewMemories : memories;
      return pool
        .filter(
          (m) =>
            m.status === 'active' &&
            m.id !== cand.id &&
            m.kind === cand.kind &&
            (cand.topicId === null || m.topicId === cand.topicId)
        )
        .map((m) => ({ id: m.id, content: m.content, status: m.status }));
    },
    [overviewMemories, memories, candidateConflicts]
  );

  // 生效记忆的同类别同范围并存/变化参考
  const getPeerActiveMemories = useCallback(
    (memory: PersonalMemory): PersonalMemory[] => {
      if (memory.status !== 'active') return [];
      const pool = overviewMemories.length > 0 ? overviewMemories : memories;
      return pool.filter(
        (m) =>
          m.status === 'active' &&
          m.id !== memory.id &&
          m.kind === memory.kind &&
          m.scope === memory.scope &&
          m.topicId === memory.topicId
      );
    },
    [overviewMemories, memories]
  );

  const visibleMemories = useMemo(() => {
    if (tab === 'active') return activeList;
    if (tab === 'candidate') return candidateList;
    if (tab === 'inactive') return inactiveList;
    return [...candidateList, ...activeList, ...inactiveList];
  }, [tab, activeList, candidateList, inactiveList]);

  function switchTab(next: MemoryTab) {
    setTab(next);
    const nextParams = new URLSearchParams(searchParams);
    if (next === 'all') nextParams.delete('tab');
    else nextParams.set('tab', next);
    setSearchParams(nextParams, { replace: true });
  }

  function focusMemoryById(targetId: string) {
    const target = memoryById.get(targetId);
    if (target) {
      if (tab !== 'all') {
        if (target.status === 'candidate' && tab !== 'candidate') switchTab('all');
        else if (target.status === 'active' && tab !== 'active') switchTab('all');
        else if (
          (target.status === 'disabled' ||
            target.status === 'expired' ||
            target.status === 'superseded') &&
          tab !== 'inactive'
        ) {
          switchTab('all');
        }
      }
    } else {
      switchTab('all');
    }
    setExpandedId(targetId);
    setConfirmDeleteId(null);
    window.setTimeout(() => {
      const el = document.querySelector(`[data-memory-id="${targetId}"]`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }, 60);
  }

  function submitSearch(e?: React.FormEvent) {
    e?.preventDefault();
    setAppliedQuery(queryText);
  }

  function syncLocalMemoryUpsert(updated: PersonalMemory) {
    setMemories((prev) => {
      const exists = prev.some((m) => m.id === updated.id);
      return exists ? prev.map((m) => (m.id === updated.id ? updated : m)) : [updated, ...prev];
    });
    setOverviewMemories((prev) => {
      const exists = prev.some((m) => m.id === updated.id);
      return exists ? prev.map((m) => (m.id === updated.id ? updated : m)) : [updated, ...prev];
    });
  }

  function syncLocalMemoryRemove(removedId: string) {
    setMemories((prev) => prev.filter((m) => m.id !== removedId));
    setOverviewMemories((prev) => prev.filter((m) => m.id !== removedId));
  }

  async function handleCreateMemory(e: React.FormEvent) {
    e.preventDefault();
    if (creating) return;
    const trimmed = newContent.trim();
    if (!trimmed) {
      setError('请填写要保存的记忆内容。');
      return;
    }
    if (!newSourceRef) {
      setError('每条个人记忆都需要绑定一条真实来源记录；请先记录一条念头、实践或主题。');
      return;
    }
    if (newScope === 'topic' && !newTopicId) {
      setError('设为「仅限指定主题」时请选择一个主题。');
      return;
    }
    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const validUntilMs = fromDateInputValue(newValidUntil);
      const res = await api.createMemory({
        kind: newKind,
        title: newTitle.trim() || undefined,
        content: trimmed,
        sourceRef: newSourceRef,
        scope: newScope,
        topicId: newScope === 'topic' ? newTopicId : undefined,
        validUntil: validUntilMs ?? undefined,
      });
      syncLocalMemoryUpsert(res.memory);
      setNewTitle('');
      setNewContent('');
      setNewValidUntil('');
      setComposerOpen(false);
      setExpandedId(res.memory.id);
      setNotice('已由服务端确认保存为用户长期记忆。');
    } catch (err) {
      const parsed = parseApiError(err, '保存记忆失败，请检查内容与来源后重试。');
      setError(parsed.message);
      if (parsed.isUnavailable) setBackendUnavailable(true);
      if (parsed.isAuthError) setAuthErrorNotice(parsed.message);
    } finally {
      setCreating(false);
    }
  }

  function startEditMemory(memory: PersonalMemory) {
    if (isTerminalMemoryStatus(memory.status)) {
      setError('已被取代或已过期的历史记忆不可原地编辑，如需恢复请新建一条记忆。');
      return;
    }
    setEditingId(memory.id);
    setEditTitle(memory.title ?? '');
    setEditKind(memory.kind);
    setEditContent(memory.content);
    setEditScope(memory.scope);
    setEditTopicId(memory.topicId ?? topics[0]?.id ?? '');
    setEditValidUntil(toDateInputValue(memory.validUntil));
    setEditSupersedeIds([]);
    setConflictId(null);
    setError(null);
  }

  async function saveEditMemory(memory: PersonalMemory, andConfirmCandidate = false) {
    const trimmed = editContent.trim();
    if (!trimmed) {
      setError('记忆内容不能为空。');
      return;
    }
    if (editScope === 'topic' && !editTopicId) {
      setError('设为「仅限指定主题」时请选择一个主题。');
      return;
    }
    setBusyId(memory.id);
    setError(null);
    setNotice(null);
    setConflictId(null);
    try {
      const validUntilMs = fromDateInputValue(editValidUntil);
      const editedRes = await api.updateMemory(memory.id, {
        revision: memory.revision,
        title: editTitle.trim() ? editTitle.trim() : null,
        kind: editKind,
        content: trimmed,
        scope: editScope,
        topicId: editScope === 'topic' ? editTopicId : null,
        validUntil: validUntilMs,
        supersedes: !andConfirmCandidate && editSupersedeIds.length > 0 ? editSupersedeIds : undefined,
      });
      let finalMemory = editedRes.memory;
      let shouldReloadAll = !andConfirmCandidate && editSupersedeIds.length > 0;
      if (andConfirmCandidate && finalMemory.status === 'candidate') {
        const pickedOldIds = supersedePicks[memory.id] ?? [];
        const confirmedRes = await api.confirmMemoryCandidate(finalMemory.id, {
          revision: finalMemory.revision,
          supersedes: pickedOldIds.length > 0 ? pickedOldIds : undefined,
        });
        finalMemory = confirmedRes.memory;
        if (pickedOldIds.length > 0) shouldReloadAll = true;
      }
      if (shouldReloadAll) {
        await loadMemories();
      } else {
        syncLocalMemoryUpsert(finalMemory);
      }
      setEditingId(null);
      setEditSupersedeIds([]);
      setNotice(
        andConfirmCandidate
          ? '已保存修改并由服务端确认生效。'
          : `已保存修改（最新版本 v${finalMemory.revision}）。`
      );
    } catch (err) {
      const parsed = parseApiError(err, '保存修改失败，后端未更新该记忆，请重试。');
      setError(parsed.message);
      if (parsed.isConflict) setConflictId(memory.id);
      if (parsed.isUnavailable) setBackendUnavailable(true);
      if (parsed.isAuthError) setAuthErrorNotice(parsed.message);
    } finally {
      setBusyId(null);
    }
  }

  async function handleConfirmCandidate(memory: PersonalMemory) {
    setBusyId(memory.id);
    setError(null);
    setNotice(null);
    setConflictId(null);
    try {
      const pickedOldIds = supersedePicks[memory.id] ?? [];
      const res = await api.confirmMemoryCandidate(memory.id, {
        revision: memory.revision,
        supersedes: pickedOldIds.length > 0 ? pickedOldIds : undefined,
      });
      if (pickedOldIds.length > 0) {
        await loadMemories();
      } else {
        syncLocalMemoryUpsert(res.memory);
      }
      setNotice(
        pickedOldIds.length > 0
          ? `已确认生效并标记取代 ${pickedOldIds.length} 条旧记忆（旧记忆保留在历史记录中）。`
          : '已确认保存为有效记忆，后续对话在授权开启时可参考该条目。'
      );
    } catch (err) {
      const parsed = parseApiError(err, '确认候选记忆失败，请刷新后重试。');
      setError(parsed.message);
      if (parsed.isConflict) setConflictId(memory.id);
      if (parsed.isUnavailable) setBackendUnavailable(true);
      if (parsed.isAuthError) setAuthErrorNotice(parsed.message);
    } finally {
      setBusyId(null);
    }
  }

  async function handleRejectCandidate(memory: PersonalMemory) {
    setBusyId(memory.id);
    setError(null);
    setNotice(null);
    setConflictId(null);
    try {
      await api.rejectMemoryCandidate(memory.id, memory.revision);
      syncLocalMemoryRemove(memory.id);
      if (expandedId === memory.id) setExpandedId(null);
      setNotice('已拒绝并从服务端移除该候选记忆（原始记录不受影响）。');
    } catch (err) {
      const parsed = parseApiError(err, '拒绝候选记忆失败，服务端未移除该条目，请刷新后重试。');
      setError(parsed.message);
      if (parsed.isConflict) setConflictId(memory.id);
      if (parsed.isUnavailable) setBackendUnavailable(true);
      if (parsed.isAuthError) setAuthErrorNotice(parsed.message);
    } finally {
      setBusyId(null);
    }
  }

  async function handleDisableOrEnable(memory: PersonalMemory) {
    if (isTerminalMemoryStatus(memory.status)) {
      setError('已被取代或已过期的记忆无法直接切换启用状态。');
      return;
    }
    setBusyId(memory.id);
    setError(null);
    setNotice(null);
    setConflictId(null);
    try {
      const wasActive = memory.status === 'active';
      const res = wasActive
        ? await api.disableMemory(memory.id, memory.revision)
        : await api.enableMemory(memory.id, memory.revision);
      syncLocalMemoryUpsert(res.memory);
      const msg =
        res.memory.status === 'active'
          ? '后端已确认恢复启用，后续请求在开启长期记忆时可参考它。'
          : '后端已确认停用，后续检索与模型请求不再注入该记忆（已发送的历史请求不会虚构撤回）。';
      setNotice(msg);
      const nextRevision = res.memory.revision;
      const memId = memory.id;
      pushNotice('ok', wasActive ? '已停用该条长期记忆。' : '已恢复启用该条长期记忆。', {
        actionLabel: '撤销',
        onAction: async () => {
          try {
            const reverted = wasActive
              ? await api.enableMemory(memId, nextRevision)
              : await api.disableMemory(memId, nextRevision);
            syncLocalMemoryUpsert(reverted.memory);
            pushNotice('info', wasActive ? '已撤销停用，记忆恢复生效。' : '已撤销恢复，记忆重新停用。');
          } catch (undoErr) {
            const parsed = parseApiError(undoErr, '撤销记忆状态切换失败，请重试。');
            pushNotice('error', parsed.message);
          }
        },
      });
    } catch (err) {
      const parsed = parseApiError(err, '切换记忆状态失败，原状态未变化，请重试。');
      setError(parsed.message);
      if (parsed.isConflict) setConflictId(memory.id);
      if (parsed.isUnavailable) setBackendUnavailable(true);
      if (parsed.isAuthError) setAuthErrorNotice(parsed.message);
    } finally {
      setBusyId(null);
    }
  }

  async function confirmDeleteMemory(memory: PersonalMemory) {
    setBusyId(memory.id);
    setError(null);
    setNotice(null);
    setConflictId(null);
    try {
      // 严禁前端隐藏替代后端删除：仅当后端 DELETE 返回成功时才移除列表项
      await api.deleteMemory(memory.id, memory.revision);
      syncLocalMemoryRemove(memory.id);
      setConfirmDeleteId(null);
      if (expandedId === memory.id) setExpandedId(null);
      setNotice('已由服务端永久删除这条记忆（关联的原始念头、实践、对话或主题不会被删除）。');
    } catch (err) {
      const parsed = parseApiError(err, '删除记忆失败，该条目仍在服务端保留，请重试。');
      setError(parsed.message);
      if (parsed.isConflict) setConflictId(memory.id);
      if (parsed.isUnavailable) setBackendUnavailable(true);
      if (parsed.isAuthError) setAuthErrorNotice(parsed.message);
    } finally {
      setBusyId(null);
    }
  }

  /** 按需调用真实 AI 提炼，并通过 POST /api/ai/memory-candidates 落为服务端 candidate */
  async function extractCandidatesFromRecords() {
    if (extracting) return;
    setError(null);
    setNotice(null);
    if (offlineLocked || !isOnline) {
      setError('当前处于离线模式或无网络连接，无法调用外部 AI 提炼候选；本地记忆管理完全可用。');
      return;
    }
    const aiCfg = aiSettings?.config;
    if (!aiCfg) {
      setError('尚未配置 AI 模型，无法自动提炼候选记忆；你仍可手动新增、编辑和管理所有记忆。');
      return;
    }
    if (!aiCfg.enabled) {
      setError('当前 AI 模型已停用，请先在「AI 模型设置」中启用后再提炼候选记忆。');
      return;
    }
    if (sourceOptions.length === 0) {
      setError('当前还没有可供分析的念头、实践或主题记录。');
      return;
    }
    setExtracting(true);
    try {
      const sampleRefs = sourceOptions.slice(0, 6).map((s) => s.ref);
      const res = await api.aiRespond({
        mode: 'review',
        useMemory: false,
        input:
          '请从所选真实记录中提炼最多 2 条值得长期记住的个人偏好、阶段目标、知识结论或时效事实。严禁虚构记录里没有的事实。请直接按行输出，每行格式为：[preference|interest|goal|decision|progress|experience|conclusion|knowledge|contextual_fact] 简短记忆内容（引用来源 ref）',
        refs: sampleRefs,
      });
      const cited = res.citations ?? [];
      const fallbackSource = cited[0]?.ref || sampleRefs[0];
      const lines = res.answer
        .split('\n')
        .map((line) => line.replace(/^[-*•\d.\s]+/, '').trim())
        .filter((line) => line.length >= 6);

      let added = 0;
      let duplicated = 0;
      let blockedCount = 0;
      const newConflicts: Record<string, MemoryCandidateConflict[]> = {};
      for (const line of lines.slice(0, 3)) {
        const kindMatch = line.match(
          /^\[(preference|interest|goal|decision|progress|experience|conclusion|knowledge|contextual_fact)\]\s*(.+)$/i
        );
        const kind = (kindMatch?.[1]?.toLowerCase() as MemoryKind | undefined) ?? 'preference';
        const cleanText = (kindMatch?.[2] ?? line)
          .replace(/（引用来源[^）]*）|\(ref:[^)]*\)/gi, '')
          .trim();
        if (!cleanText || cleanText.length < 4) continue;
        const matchedRef = cited.find((c) => line.includes(c.ref))?.ref ?? fallbackSource;
        try {
          const outcome = await api.createMemoryCandidate({
            kind,
            content: cleanText.slice(0, 800),
            sourceRef: matchedRef,
            basis: '从近期记录按需提炼',
          });
          if (outcome.duplicateOf) {
            duplicated += 1;
          } else if (outcome.memory) {
            added += 1;
            if (outcome.conflicts.length > 0) {
              newConflicts[outcome.memory.id] = outcome.conflicts;
            }
          }
        } catch (candErr) {
          const parsedCand = parseApiError(candErr, '单条候选写入被拦截');
          if (
            parsedCand.code === 'memory_sensitive_inference_blocked' ||
            parsedCand.code === 'memory_source_kind_unsupported'
          ) {
            blockedCount += 1;
          } else {
            throw candErr;
          }
        }
      }
      if (Object.keys(newConflicts).length > 0) {
        setCandidateConflicts((prev) => ({ ...prev, ...newConflicts }));
      }
      await loadMemories();
      if (added > 0) {
        switchTab('candidate');
        setNotice(
          `已写入 ${added} 条服务端待确认候选记忆${duplicated > 0 ? `（跳过 ${duplicated} 条重复内容）` : ''}${blockedCount > 0 ? `（安全策略拦截 ${blockedCount} 条）` : ''}，确认前不会进入 AI 上下文。`
        );
      } else if (blockedCount > 0) {
        setError(`提炼出的 ${blockedCount} 条候选被服务端安全或来源策略拦截，未写入长期记忆。`);
      } else if (duplicated > 0) {
        setNotice(`提炼出的 ${duplicated} 条内容已存在于记忆库中，未重复生成。`);
      } else {
        setNotice('近期记录中暂未提炼出适合长期保存的候选记忆。');
      }
    } catch (err) {
      const parsed = parseApiError(err, '提炼候选记忆失败，请稍后重试。');
      setError(parsed.message);
      if (parsed.isUnavailable) setBackendUnavailable(true);
    } finally {
      setExtracting(false);
    }
  }

  const aiConfigured = Boolean(aiSettings?.config);
  const aiEnabled = Boolean(aiSettings?.config?.enabled);
  const todayKey = todayDateKey(tz);

  // 顶部与侧栏共用的后端授权确认状态文案（§08 明确显示后端是否已确认）
  const authBadge = useMemo(() => {
    switch (memorySettingMeta.confirmationState) {
      case 'pending_confirm':
        return {
          cls: styles.stateTagWarn,
          syncCls: styles.syncBadgeWarn,
          label: longTermEnabled ? '长期记忆：开启中（等待后端确认…）' : '长期记忆：关闭中（等待后端确认…）',
          syncText: '正在同步至服务端，等待后端确认…',
        };
      case 'failed':
        return {
          cls: styles.stateTagErr,
          syncCls: styles.syncBadgeErr,
          label: '长期记忆：后端确认失败（已保持原授权）',
          syncText: memorySettingMeta.error || '后端未确认此次更改，请重试。',
        };
      case 'unverified':
        return {
          cls: styles.stateTagWarn,
          syncCls: styles.syncBadgeWarn,
          label: '长期记忆：后端未确认',
          syncText: memorySettingMeta.syncError || '暂无法连接本地后端核实授权状态。',
        };
      case 'syncing':
        return {
          cls: styles.stateTag,
          syncCls: styles.syncBadge,
          label: '长期记忆：正在核实后端状态…',
          syncText: '正在读取服务端权威设置…',
        };
      default:
        return longTermEnabled
          ? {
              cls: styles.stateTagOk,
              syncCls: styles.syncBadgeOk,
              label: '长期记忆：已开启（后端已确认）',
              syncText: memorySettingMeta.lastConfirmedAt
                ? `后端已确认开启 · ${formatTime(memorySettingMeta.lastConfirmedAt)}`
                : '后端已确认开启',
            }
          : {
              cls: styles.stateTagOff,
              syncCls: styles.syncBadge,
              label: '长期记忆：已关闭（后端已确认）',
              syncText: memorySettingMeta.lastConfirmedAt
                ? `后端已确认关闭 · ${formatTime(memorySettingMeta.lastConfirmedAt)}`
                : '后端已确认关闭',
            };
    }
  }, [memorySettingMeta, longTermEnabled]);

  function renderStatusPill(status: PersonalMemory['status']) {
    switch (status) {
      case 'candidate':
        return <Pill kind="partial">{MEMORY_STATUS_LABEL.candidate}</Pill>;
      case 'active':
        return <Pill kind="done">{MEMORY_STATUS_LABEL.active}</Pill>;
      case 'expired':
        return <Pill kind="fail">{MEMORY_STATUS_LABEL.expired}</Pill>;
      case 'superseded':
        return <Pill kind="idle">{MEMORY_STATUS_LABEL.superseded}</Pill>;
      default:
        return <Pill kind="idle">{MEMORY_STATUS_LABEL.disabled}</Pill>;
    }
  }

  function renderUsagePermissionSummary(memory: PersonalMemory): string {
    if (memorySettingMeta.confirmationState === 'unverified') {
      return '服务端授权状态尚未核实；未确认前不假定可出站。';
    }
    if (!longTermEnabled) {
      return '账户级全局长期记忆已关闭：无论单条状态如何，均不会检索或发送给模型。';
    }
    if (memory.status === 'active') {
      return '允许在授权对话中按相关性检索（仍受单轮开关与场景策略约束）。';
    }
    if (memory.status === 'candidate') {
      return '待确认候选：服务端严格禁止参与任何检索与模型请求。';
    }
    if (memory.status === 'disabled') {
      return '单条已停用：服务端已停止检索与注入，可随时恢复。';
    }
    if (memory.status === 'expired') {
      return '已过有效期：服务端自动排除，不参与上下文检索。';
    }
    return '已被新记忆取代（历史版本）：服务端不参与上下文检索。';
  }

  const countSuffix = overviewHasMore ? '+' : '';

  return (
    <V2Shell
      leftTitle="个人记忆"
      leftCount={stats.total}
      left={
        <>
          <div className={styles.leftSection}>
            <p className={styles.leftHeading}>记忆视图</p>
            <button
              type="button"
              className={`${styles.navBtn} ${tab === 'all' ? styles.navBtnActive : ''}`}
              onClick={() => switchTab('all')}
              data-testid="memory-tab-all"
            >
              <span>全部</span>
              <span>{filteredMemories.length}</span>
            </button>
            <button
              type="button"
              className={`${styles.navBtn} ${tab === 'active' ? styles.navBtnActive : ''}`}
              onClick={() => switchTab('active')}
              data-testid="memory-tab-confirmed"
            >
              <span>有效记忆</span>
              <span>{activeList.length}</span>
            </button>
            <button
              type="button"
              className={`${styles.navBtn} ${tab === 'candidate' ? styles.navBtnActive : ''}`}
              onClick={() => switchTab('candidate')}
              data-testid="memory-tab-candidate"
            >
              <span>候选记忆</span>
              <span>{candidateList.length}</span>
            </button>
            <button
              type="button"
              className={`${styles.navBtn} ${tab === 'inactive' ? styles.navBtnActive : ''}`}
              onClick={() => switchTab('inactive')}
              data-testid="memory-tab-disabled"
            >
              <span>历史与停用</span>
              <span>{inactiveList.length}</span>
            </button>
          </div>

          {/* G. 记忆使用设置（账户级总闸门 + 真实后端确认状态） */}
          <div className={styles.switchBlock} data-testid="memory-global-control">
            <p className={styles.leftHeading} style={{ padding: 0, marginBottom: 2 }}>
              记忆使用设置
            </p>
            <label className={styles.switchRow}>
              <span>账户级全局启用长期记忆</span>
              <input
                type="checkbox"
                checked={longTermEnabled}
                disabled={memorySettingMeta.saving}
                onChange={(e) => void setLongTermEnabled(e.target.checked)}
                data-testid="memory-global-toggle"
              />
            </label>
            <span
              className={`${styles.syncBadge} ${authBadge.syncCls}`}
              role="status"
              data-testid="memory-global-confirm-state"
            >
              {authBadge.syncText}
            </span>
            {(memorySettingMeta.confirmationState === 'failed' ||
              memorySettingMeta.confirmationState === 'unverified') && (
              <button
                type="button"
                className={styles.textLinkBtn}
                style={{ alignSelf: 'flex-start' }}
                onClick={() => void memorySettingMeta.refresh()}
                data-testid="memory-global-resync-btn"
              >
                重新核实服务端状态
              </button>
            )}
            <p className={styles.switchNote}>
              {longTermEnabled
                ? '开启时（服务端权威配置，跨浏览器生效）：对话可按单轮开关与场景策略读取「有效记忆」。'
                : '关闭时（服务端总闸门）：后续对话与工具循环均无法注入长期记忆（含主题已确认决定）；已发往模型的历史请求数据不会被虚构撤回。'}
            </p>
          </div>
        </>
      }
      rightTitle="版本记录与边界"
      right={
        <>
          {/* F. 版本变化记录 */}
          <div data-testid="memory-version-history">
            <h3 className="v2-groupTitle">版本变化记录</h3>
            {versionEvents.length === 0 ? (
              <p className="v2-groupNote">
                当前尚无记忆取代或多次修订记录。当你确认新候选并选择取代旧记忆，或编辑已有记忆时，真实修订轨迹会在此显示。
              </p>
            ) : (
              <ul className={styles.versionList}>
                {versionEvents.map((m) => {
                  const replacedTarget = m.supersedesId ? memoryById.get(m.supersedesId) : null;
                  const supersededOlds = getSupersededOldMemories(m);
                  return (
                    <li key={m.id} className={styles.versionItem}>
                      <button
                        type="button"
                        className={styles.versionItemBtn}
                        onClick={() => focusMemoryById(m.id)}
                      >
                        {memoryHeadline(m)}
                      </button>
                      <span className={styles.versionItemMeta}>
                        v{m.revision} · {MEMORY_STATUS_LABEL[m.status]} · {dayLabel(m.updatedAt, tz, todayKey)}
                      </span>
                      {m.status === 'superseded' && m.supersedesId && (
                        <span className={styles.versionItemMeta}>
                          已被取代 →{' '}
                          <button
                            type="button"
                            className={styles.textLinkBtn}
                            style={{ fontSize: 11 }}
                            onClick={() => focusMemoryById(m.supersedesId!)}
                          >
                            {replacedTarget ? memoryHeadline(replacedTarget) : `查看新记忆`}
                          </button>
                        </span>
                      )}
                      {supersededOlds.length > 0 && (
                        <span className={styles.versionItemMeta}>
                          取代了 {supersededOlds.length} 条旧记忆
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            <p className="v2-groupNote" style={{ marginTop: 8 }}>
              说明：服务端当前持久化修订号（<code>revision</code>）与 <code>supersedes</code> 替代链；单条原地编辑的历次正文快照接口待后端交付。
            </p>
          </div>

          <div data-testid="memory-five-scopes-guide">
            <h3 className="v2-groupTitle">5 类上下文范围区分</h3>
            <p className="v2-groupNote">
              <strong>长期记忆</strong>（<code>memory:*</code> 与主题已确认决定）受账户级总闸门及单轮开关控制；<strong>当前会话上下文</strong>、<strong>当前主题信息</strong>、<strong>历史记录检索</strong>与<strong>主动选中资料</strong>分别按场景或显式选择生效。
            </p>
          </div>

          <div>
            <h3 className="v2-groupTitle">候选与来源约束</h3>
            <p className="v2-groupNote">
              AI 提取条目一律先进入服务端 <code>candidate</code>，未确认前绝不作为事实参与检索。删除原始记录时，主来源记忆会按数据库规则清理，其余失效来源会如实标注「来源已失效」。
            </p>
          </div>

          <div>
            <h3 className="v2-groupTitle">入口</h3>
            <div className="v2-sideActions">
              <Link className="v2-sideAction" to="/settings/ai">
                <span>AI 模型与记忆设置 →</span>
              </Link>
              <Link className="v2-sideAction" to="/?mode=discuss">
                <span>开始上下文对话 →</span>
              </Link>
            </div>
          </div>
        </>
      }
      statusLeft={`有效 ${stats.activeCount}${countSuffix} · 候选 ${stats.candidateCount}${countSuffix} · 历史 ${stats.historyCount}${countSuffix}`}
      statusRight={
        <span>
          {memorySettingMeta.confirmationState === 'pending_confirm'
            ? '长期记忆：等待后端确认…'
            : memorySettingMeta.confirmationState === 'unverified'
              ? '长期记忆：状态未确认'
              : longTermEnabled
                ? '长期记忆：开启'
                : '长期记忆：已关闭'}
        </span>
      }
    >
      <ReturnBar returnTo={returnTo} />

      {/* A. 页面标题与记忆状态 + B. 真实统计 + C. 搜索与分类筛选 */}
      <header className={styles.head}>
        <div className={styles.titleRow}>
          <div className={styles.titleBlock}>
            <div className={styles.titleLine}>
              <h1 className={styles.title}>个人记忆</h1>
              <span
                className={`${styles.stateTag} ${authBadge.cls}`}
                data-testid="memory-header-auth-status"
              >
                {authBadge.label}
              </span>
              {offlineLocked && (
                <span className={`${styles.stateTag} ${styles.stateTagWarn}`} data-testid="memory-offline-tag">
                  本地离线模式
                </span>
              )}
            </div>
            <p className={styles.subtitle}>
              管理拾念在跨会话对话中可参考的个人偏好、阶段目标与知识结论。用户陈述与 AI 推断严格区分，每条均可核对来源、版本演进与使用权限。
            </p>
          </div>
          <div className={styles.actions}>
            {aiConfigured && aiEnabled && !offlineLocked && isOnline && (
              <Button
                variant="ghost"
                onClick={() => void extractCandidatesFromRecords()}
                disabled={extracting || backendUnavailable || desktopCoreDown}
                data-testid="memory-extract-btn"
              >
                {extracting ? '提炼中…' : '提炼候选'}
              </Button>
            )}
            <Button
              variant="primary"
              onClick={() => {
                setComposerOpen((v) => !v);
                setError(null);
              }}
              disabled={backendUnavailable || desktopCoreDown}
              data-testid="memory-new-btn"
            >
              {composerOpen ? '收起' : '+ 新增记忆'}
            </Button>
          </div>
        </div>

        {/* B. 有效记忆、候选记忆与历史记忆的紧凑真实统计条 */}
        {!loading && !loadError && (
          <>
            <div className={styles.statsStrip} data-testid="memory-stats-strip">
              <button
                type="button"
                className={`${styles.statCell} ${tab === 'active' ? styles.statCellActive : ''}`}
                onClick={() => switchTab('active')}
                data-testid="memory-stat-active"
              >
                <span className={styles.statLabel}>有效记忆</span>
                <span className={styles.statValue}>
                  {stats.activeCount}
                  {countSuffix}
                </span>
              </button>
              <button
                type="button"
                className={`${styles.statCell} ${tab === 'candidate' ? styles.statCellActive : ''}`}
                onClick={() => switchTab('candidate')}
                data-testid="memory-stat-candidate"
              >
                <span className={styles.statLabel}>候选记忆</span>
                <span
                  className={`${styles.statValue} ${stats.candidateCount > 0 ? styles.statValueWarn : ''}`}
                >
                  {stats.candidateCount}
                  {countSuffix}
                </span>
              </button>
              <button
                type="button"
                className={`${styles.statCell} ${tab === 'inactive' ? styles.statCellActive : ''}`}
                onClick={() => switchTab('inactive')}
                data-testid="memory-stat-history"
                title={`已停用 ${stats.disabledCount} · 已被取代 ${stats.supersededCount} · 已过期 ${stats.expiredCount}`}
              >
                <span className={styles.statLabel}>历史记忆</span>
                <span className={styles.statValue}>
                  {stats.historyCount}
                  {countSuffix}
                </span>
              </button>
              <div
                className={`${styles.statCell} ${styles.statCellStatic}`}
                data-testid="memory-stat-attention"
              >
                <span className={styles.statLabel}>冲突 / 来源失效</span>
                <span
                  className={`${styles.statValue} ${
                    stats.conflictCount > 0 || stats.brokenSourceCount > 0 ? styles.statValueWarn : ''
                  }`}
                >
                  {stats.conflictCount} / {stats.brokenSourceCount}
                </span>
              </div>
            </div>
            {(stats.historyCount > 0 || hasAnyFilter || overviewHasMore) && (
              <p className={styles.statSub}>
                历史构成：已停用 {stats.disabledCount} · 已被取代 {stats.supersededCount} · 已过期 {stats.expiredCount}
                {hasAnyFilter ? ` · 当前筛选命中 ${filteredMemories.length} 条` : ''}
                {overviewHasMore ? ' · 当前仅统计前 100 条已加载数据，可点击列表底部加载更多' : ''}
              </p>
            )}
          </>
        )}

        {/* C. 搜索与分类筛选 */}
        <form className={styles.controlBar} onSubmit={submitSearch}>
          <input
            type="search"
            className={styles.searchInput}
            value={queryText}
            onChange={(e) => {
              setQueryText(e.target.value);
              if (!e.target.value.trim() && appliedQuery) setAppliedQuery('');
            }}
            placeholder="搜索记忆内容…"
            aria-label="搜索记忆"
            data-testid="memory-search-input"
          />
          <select
            className={styles.filterSelect}
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as MemoryKind | 'all')}
            aria-label="按类型筛选"
            data-testid="memory-kind-select"
          >
            <option value="all">全部类别</option>
            {MEMORY_KIND_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <select
            className={styles.filterSelect}
            value={originFilter}
            onChange={(e) => setOriginFilter(e.target.value as SourceOriginFilter)}
            aria-label="按来源性质筛选"
            data-testid="memory-origin-select"
          >
            <option value="all">全部来源性质</option>
            <option value="user">用户明确陈述</option>
            <option value="ai_extracted">AI 推断提取</option>
            <option value="business_record">业务记录归档</option>
          </select>
          <select
            className={styles.filterSelect}
            value={topicFilter}
            onChange={(e) => setTopicFilter(e.target.value)}
            aria-label="按关联主题筛选"
            data-testid="memory-topic-select"
          >
            <option value="all">全部范围</option>
            <option value="global">仅全局记忆</option>
            {topics.map((t) => (
              <option key={t.id} value={t.id}>
                主题：{t.name}
              </option>
            ))}
          </select>
          <Button type="submit" data-testid="memory-search-submit">
            搜索
          </Button>
          {hasAnyFilter && (
            <Button
              variant="ghost"
              onClick={() => {
                setQueryText('');
                setAppliedQuery('');
                setKindFilter('all');
                setOriginFilter('all');
                setTopicFilter('all');
              }}
            >
              重置
            </Button>
          )}
        </form>
      </header>

      {/* §10 必覆盖运行与授权异常横幅（克制单行，仅按真实条件呈现） */}
      <div className={styles.bannerStack}>
        {(desktopCoreDown || backendUnavailable) && (
          <div
            className={`${styles.inlineBanner} ${styles.inlineBannerErr}`}
            role="alert"
            data-testid="memory-backend-unavailable-banner"
          >
            <span>
              本地后端服务当前不可用，无法读取最新记忆或确认授权更改。
              {desktopCoreDown ? `（${runtimeStatus.topbarLabel}）` : ''}
            </span>
            <span className={styles.inlineBannerActions}>
              <button
                type="button"
                className={styles.textLinkBtn}
                onClick={() => {
                  void loadMemories();
                  void memorySettingMeta.refresh();
                }}
              >
                重试连接
              </button>
              {workspace.mode === 'desktop' && (
                <Link to="/workspace" className={styles.sourceLink}>
                  检查工作空间 →
                </Link>
              )}
            </span>
          </div>
        )}

        {(offlineLocked || !isOnline) && (
          <div
            className={`${styles.inlineBanner} ${styles.inlineBannerWarn}`}
            role="status"
            data-testid="memory-offline-banner"
          >
            <span>
              {offlineLocked
                ? '当前处于桌面离线模式：本地长期记忆的查看、编辑、确认、停用与删除均正常可用；外部模型提炼与远程调用已禁用。'
                : '当前网络已断开：本机服务仍可管理本地记忆，外部 AI 提炼暂不可用。'}
            </span>
          </div>
        )}

        {(authErrorNotice || memorySettingMeta.confirmationState === 'failed') && (
          <div
            className={`${styles.inlineBanner} ${styles.inlineBannerErr}`}
            role="alert"
            data-testid="memory-auth-revoked-banner"
          >
            <span>
              {authErrorNotice || memorySettingMeta.error || '授权校验失败或长期记忆开关未获后端确认。'}
            </span>
            <span className={styles.inlineBannerActions}>
              <button
                type="button"
                className={styles.textLinkBtn}
                onClick={() => void memorySettingMeta.refresh()}
              >
                重新同步授权
              </button>
            </span>
          </div>
        )}

        {!longTermEnabled && (
          <div className={styles.inlineBanner} data-testid="memory-disabled-banner">
            <span>
              账户级长期记忆当前已关闭
              {memorySettingMeta.confirmationState === 'pending_confirm'
                ? '（等待后端确认中…）'
                : memorySettingMeta.confirmationState === 'confirmed'
                  ? '（后端已确认）'
                  : '（尚未获后端确认）'}
              ：后续 AI 对话不会注入以下记忆；已发送的历史数据不会被虚构撤回。
            </span>
            <button
              type="button"
              className={styles.textLinkBtn}
              disabled={memorySettingMeta.saving}
              onClick={() => void setLongTermEnabled(true)}
            >
              重新开启
            </button>
          </div>
        )}

        {(!aiConfigured || !aiEnabled) && !offlineLocked && (
          <div className={styles.inlineBanner} data-testid="memory-no-ai-notice">
            <span>
              {!aiConfigured
                ? '尚未配置 AI 模型：自动提炼候选记忆暂不可用，你仍可手动新增、编辑、确认、停用与删除所有个人记忆。'
                : '当前 AI 模型已停用：自动提炼候选暂不可用，本地记忆管理不受影响。'}
            </span>
            <Link to="/settings/ai" className={styles.sourceLink}>
              前往设置 →
            </Link>
          </div>
        )}

        {!loading && !loadError && stats.candidateCount > 0 && tab !== 'candidate' && (
          <div
            className={`${styles.inlineBanner} ${styles.inlineBannerWarn}`}
            data-testid="memory-pending-candidates-notice"
          >
            <span>
              当前有 {stats.candidateCount} 条待确认候选记忆
              {stats.conflictCount > 0 ? `（其中 ${stats.conflictCount} 条与已有有效记忆存在潜在冲突）` : ''}
              ，在你确认前不会作为事实发送给模型。
            </span>
            <button
              type="button"
              className={styles.textLinkBtn}
              onClick={() => switchTab('candidate')}
            >
              审阅候选 →
            </button>
          </div>
        )}
      </div>

      {extracting && (
        <div className={styles.feedback} data-testid="memory-extracting-banner">
          <Spinner label="正在从近期记录提取服务端候选记忆（未确认前不生效）…" />
        </div>
      )}

      {notice && (
        <p className={`${styles.feedback} ${styles.feedbackOk}`} role="status" data-testid="memory-notice">
          {notice}
        </p>
      )}

      {error && (
        <div className={`${styles.feedback} ${styles.feedbackErr}`} role="alert" data-testid="memory-error">
          <span>{error}</span>
          {conflictId && (
            <button
              type="button"
              className={styles.textLinkBtn}
              onClick={() => {
                setConflictId(null);
                setEditingId(null);
                setError(null);
                void loadMemories();
              }}
              data-testid="memory-conflict-reload"
            >
              刷新最新版本
            </button>
          )}
        </div>
      )}

      {/* 手动新增记忆表单 */}
      {composerOpen && (
        <form className={styles.composer} onSubmit={(e) => void handleCreateMemory(e)} data-testid="memory-create-form">
          <div className={styles.composerHead}>
            <h2 className={styles.composerTitle}>手动新增长期记忆</h2>
            <span className={styles.composerHint}>
              由你直接记录的条目会标记为「用户明确陈述 · 用户已确认」，且必须绑定一条真实来源记录。
            </span>
          </div>
          <div className={styles.formGrid}>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>记忆类别</span>
              <select
                className={styles.select}
                value={newKind}
                onChange={(e) => setNewKind(e.target.value as MemoryKind)}
                data-testid="memory-create-kind"
              >
                {MEMORY_KIND_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>来源记录（必选，外部知识片段暂待迁移支持）</span>
              <select
                className={styles.select}
                value={newSourceRef}
                onChange={(e) => setNewSourceRef(e.target.value)}
                disabled={sourcesLoading || sourceOptions.length === 0}
                data-testid="memory-create-source"
              >
                {sourceOptions.length === 0 ? (
                  <option value="">暂无可用记录，请先创建一条念头、实践、主题或对话</option>
                ) : (
                  sourceOptions.map((opt) => (
                    <option key={opt.ref} value={opt.ref}>
                      [{opt.kindLabel}] {opt.label}
                    </option>
                  ))
                )}
              </select>
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>适用范围</span>
              <select
                className={styles.select}
                value={newScope}
                onChange={(e) => setNewScope(e.target.value as MemoryScope)}
                data-testid="memory-create-scope"
              >
                <option value="global">全局通用</option>
                <option value="topic" disabled={topics.length === 0}>
                  仅限指定主题
                </option>
              </select>
            </label>
            {newScope === 'topic' && (
              <label className={styles.field}>
                <span className={styles.fieldLabel}>所属主题</span>
                <select
                  className={styles.select}
                  value={newTopicId}
                  onChange={(e) => setNewTopicId(e.target.value)}
                  data-testid="memory-create-topic"
                >
                  {topics.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label className={styles.field}>
              <span className={styles.fieldLabel}>
                有效期至{newKind === 'contextual_fact' ? '（留空表示稳定个人事实）' : '（可选）'}
              </span>
              <input
                type="date"
                className={styles.input}
                value={newValidUntil}
                onChange={(e) => setNewValidUntil(e.target.value)}
                data-testid="memory-create-valid-until"
              />
            </label>
            <label className={styles.field}>
              <span className={styles.fieldLabel}>简短标题（可选）</span>
              <input
                type="text"
                className={styles.input}
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                placeholder="留空时自动取内容首句"
                maxLength={160}
                data-testid="memory-create-title"
              />
            </label>
          </div>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>记忆内容</span>
            <textarea
              className={styles.textarea}
              value={newContent}
              onChange={(e) => setNewContent(e.target.value)}
              placeholder="简明写下希望拾念记住的事实、偏好、学习进展或阶段目标…"
              maxLength={2000}
              data-testid="memory-create-content"
            />
          </label>
          <div className={styles.actions}>
            <Button
              type="submit"
              variant="primary"
              disabled={creating || !newSourceRef}
              data-testid="memory-create-submit"
            >
              {creating ? '保存中…' : '确认保存'}
            </Button>
            <Button variant="ghost" onClick={() => setComposerOpen(false)}>
              取消
            </Button>
          </div>
        </form>
      )}

      {/* D. 紧凑记忆列表 + E. 按需展开详情 */}
      <section className={styles.listWrap} aria-label="个人记忆列表">
        {loading && (
          <p className="v2-state">
            <Spinner label="正在读取服务端个人记忆…" />
          </p>
        )}

        {!loading && loadError && (
          <div className={styles.empty} role="alert" data-testid="memory-load-error">
            <p>{loadError}</p>
            <div className={styles.actions}>
              <Button variant="primary" onClick={() => void loadMemories()}>
                重试加载
              </Button>
              {workspace.mode === 'desktop' && (
                <Link to="/workspace" className={styles.sourceLink}>
                  检查工作空间运行状态 →
                </Link>
              )}
            </div>
          </div>
        )}

        {!loading && !loadError && visibleMemories.length > 0 && (
          <div className={styles.list}>
            {visibleMemories.map((memory) => {
              const isOpen = expandedId === memory.id;
              const isEditing = editingId === memory.id;
              const isBusy = busyId === memory.id;
              const isCandidate = memory.status === 'candidate';
              const isTerminal = isTerminalMemoryStatus(memory.status);
              const isInactive =
                memory.status === 'disabled' ||
                memory.status === 'expired' ||
                memory.status === 'superseded';
              const isAiInferred = memory.sourceType === 'ai_extracted';
              const conflicts = isCandidate ? getConflictsForCandidate(memory) : [];
              const peers = !isCandidate ? getPeerActiveMemories(memory) : [];
              const sourceBroken = hasBrokenSource(memory, sourceMeta);
              const isOrphanTopic = memory.scope === 'topic' && !memory.topicId;
              const supersededOlds = getSupersededOldMemories(memory);
              const replacedByNewer =
                memory.status === 'superseded' && memory.supersedesId
                  ? memoryById.get(memory.supersedesId) ?? null
                  : null;

              const serverSourceStatus = new Map<string, 'live' | 'missing'>();
              for (const s of memory.sources ?? []) {
                if (s.status) serverSourceStatus.set(`${s.sourceEntityType}:${s.sourceEntityId}`, s.status);
              }
              const allSourceRefs = Array.from(
                new Set(
                  [
                    memory.sourceRef,
                    ...(memory.sources ?? []).map((s) => `${s.sourceEntityType}:${s.sourceEntityId}`),
                  ].filter(Boolean)
                )
              );

              const topicLookup = memory.topicId ? sourceMeta[`topic:${memory.topicId}`] : undefined;
              const resolvedTopicName = memory.topicId
                ? topicMap.get(memory.topicId) ??
                  (topicLookup?.status === 'ok' ? topicLookup.title : null)
                : null;

              const pickedSupersedes = supersedePicks[memory.id] ?? [];

              return (
                <article
                  key={memory.id}
                  className={[
                    styles.row,
                    isCandidate ? styles.rowCandidate : '',
                    isInactive ? styles.rowDisabled : '',
                    isOpen ? styles.rowFocused : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  data-testid={isCandidate ? 'memory-candidate-item' : 'memory-list-item'}
                  data-memory-id={memory.id}
                >
                  <button
                    type="button"
                    className={styles.rowSummary}
                    onClick={() => {
                      const nextOpen = isOpen ? null : memory.id;
                      setExpandedId(nextOpen);
                      setConfirmDeleteId(null);
                    }}
                    aria-expanded={isOpen}
                    data-testid="memory-item-toggle"
                  >
                    <div className={styles.rowMain}>
                      <div className={styles.rowTopLine}>
                        <span className={styles.rowTitle}>{memoryHeadline(memory)}</span>
                        <span
                          className={`${styles.originTag} ${isAiInferred ? styles.originTagAi : ''}`}
                          data-testid="memory-origin-tag"
                        >
                          {MEMORY_SOURCE_TYPE_LABEL[memory.sourceType]}
                        </span>
                      </div>
                      {memory.content.trim() !== memoryHeadline(memory) && (
                        <p className={styles.rowExcerpt}>{memory.content}</p>
                      )}
                      <div className={styles.rowMeta}>
                        <span>{MEMORY_KIND_LABEL[memory.kind]}</span>
                        <span>·</span>
                        <span>
                          {memory.scope === 'topic'
                            ? isOrphanTopic
                              ? '原主题已删除（已隔离）'
                              : `主题：${resolvedTopicName ?? '已关联主题'}`
                            : '全局'}
                        </span>
                        <span>·</span>
                        <span>来源：{refTypeLabel(memory.sourceRef)}</span>
                        {allSourceRefs.length > 1 && <span>（共 {allSourceRefs.length} 条）</span>}
                        {sourceBroken && (
                          <>
                            <span>·</span>
                            <span className={styles.metaWarn} data-testid="memory-broken-source-tag">
                              来源已失效
                            </span>
                          </>
                        )}
                        {isCandidate && conflicts.length > 0 && (
                          <>
                            <span>·</span>
                            <span className={styles.metaWarn} data-testid="memory-conflict-tag">
                              与 {conflicts.length} 条已有记忆待核对
                            </span>
                          </>
                        )}
                        {memory.sensitivity?.sensitive && (
                          <>
                            <span>·</span>
                            <span className={styles.metaWarn}>
                              敏感提示：{memory.sensitivity.labels.join('、')}
                            </span>
                          </>
                        )}
                        {memory.validUntil && (
                          <>
                            <span>·</span>
                            <span>有效期至 {toDateInputValue(memory.validUntil)}</span>
                          </>
                        )}
                        <span>·</span>
                        <span>v{memory.revision}</span>
                        <span>·</span>
                        <span>{dayLabel(memory.updatedAt, tz, todayKey)}</span>
                      </div>
                    </div>
                    <div className={styles.rowBadges}>{renderStatusPill(memory.status)}</div>
                  </button>

                  {isOpen && (
                    <div className={styles.detail} data-testid="memory-item-detail">
                      {isCandidate && (
                        <div className={styles.candidateBanner} data-testid="memory-candidate-unconfirmed-banner">
                          此条目为 <strong>{MEMORY_SOURCE_TYPE_LABEL[memory.sourceType]}</strong> 产生的候选记忆，
                          <strong>尚未由你确认</strong>，不是已确认事实，服务端不会将其注入任何模型请求。
                        </div>
                      )}

                      {!isEditing ? (
                        <p className={styles.detailText}>{memory.content}</p>
                      ) : (
                        <div className={styles.editForm}>
                          <div className={styles.formGrid}>
                            <label className={styles.field}>
                              <span className={styles.fieldLabel}>记忆类别</span>
                              <select
                                className={styles.select}
                                value={editKind}
                                onChange={(e) => setEditKind(e.target.value as MemoryKind)}
                                data-testid="memory-edit-kind"
                              >
                                {MEMORY_KIND_OPTIONS.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label className={styles.field}>
                              <span className={styles.fieldLabel}>适用范围</span>
                              <select
                                className={styles.select}
                                value={editScope}
                                onChange={(e) => setEditScope(e.target.value as MemoryScope)}
                                data-testid="memory-edit-scope"
                              >
                                <option value="global">全局通用</option>
                                <option value="topic" disabled={topics.length === 0}>
                                  仅限指定主题
                                </option>
                              </select>
                            </label>
                            {editScope === 'topic' && (
                              <label className={styles.field}>
                                <span className={styles.fieldLabel}>所属主题</span>
                                <select
                                  className={styles.select}
                                  value={editTopicId}
                                  onChange={(e) => setEditTopicId(e.target.value)}
                                >
                                  {topics.map((t) => (
                                    <option key={t.id} value={t.id}>
                                      {t.name}
                                    </option>
                                  ))}
                                </select>
                              </label>
                            )}
                            <label className={styles.field}>
                              <span className={styles.fieldLabel}>有效期至（留空为长期）</span>
                              <input
                                type="date"
                                className={styles.input}
                                value={editValidUntil}
                                onChange={(e) => setEditValidUntil(e.target.value)}
                                data-testid="memory-edit-valid-until"
                              />
                            </label>
                            <label className={styles.field}>
                              <span className={styles.fieldLabel}>简短标题（可选）</span>
                              <input
                                type="text"
                                className={styles.input}
                                value={editTitle}
                                onChange={(e) => setEditTitle(e.target.value)}
                                maxLength={160}
                                placeholder="留空自动使用首句"
                              />
                            </label>
                          </div>
                          <textarea
                            className={styles.textarea}
                            value={editContent}
                            onChange={(e) => setEditContent(e.target.value)}
                            maxLength={2000}
                            data-testid="memory-edit-content"
                          />
                          {!isCandidate && peers.length > 0 && (
                            <div className={styles.conflictBox}>
                              <p className={styles.conflictTitle}>
                                可选：此次更新是否取代同类别下的其他旧记忆？（默认不取代，避免覆盖可共存事实）
                              </p>
                              <div className={styles.conflictList}>
                                {peers.slice(0, 5).map((peer) => {
                                  const checked = editSupersedeIds.includes(peer.id);
                                  return (
                                    <label key={peer.id} className={styles.conflictCheck}>
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={(e) => {
                                          setEditSupersedeIds((prev) =>
                                            e.target.checked
                                              ? [...prev, peer.id]
                                              : prev.filter((id) => id !== peer.id)
                                          );
                                        }}
                                      />
                                      <span>
                                        取代旧记忆（v{peer.revision}）：「{peer.content.slice(0, 80)}」
                                      </span>
                                    </label>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {/* §04 完整结构化详情元信息（全部基于后端真实字段） */}
                      <dl className={styles.detailGrid} data-testid="memory-detail-metadata">
                        <dt>记忆类别</dt>
                        <dd>
                          {MEMORY_KIND_LABEL[memory.kind]}
                          <span className={styles.mutedHint}>
                            {' '}
                            · 归属：{MEMORY_KIND_GROUP_HINT[memory.kind]}
                          </span>
                        </dd>

                        <dt>确认方式</dt>
                        <dd>
                          <strong>{MEMORY_SOURCE_TYPE_LABEL[memory.sourceType]}</strong>
                          {' · '}
                          {MEMORY_VERIFICATION_LABEL[memory.verificationStatus]}
                        </dd>

                        <dt>当前状态</dt>
                        <dd>
                          {MEMORY_STATUS_LABEL[memory.status]}
                          {memory.validUntil ? ` · 有效期至 ${toDateInputValue(memory.validUntil)}` : ' · 长期有效'}
                        </dd>

                        <dt>发生与记录</dt>
                        <dd>
                          <div className={styles.detailInlineList}>
                            <span>记录于 {formatTime(memory.createdAt)}</span>
                            <span>
                              · 生效/发生起始：
                              {memory.validFrom
                                ? formatTime(memory.validFrom)
                                : '未单独记录（后端无独立发生时间字段）'}
                            </span>
                            <span>· 更新于 {formatTime(memory.updatedAt)}</span>
                          </div>
                        </dd>

                        <dt>关联主题</dt>
                        <dd>
                          {memory.scope === 'topic' ? (
                            isOrphanTopic ? (
                              <span className={styles.sourceDeleted}>
                                关联主题已删除（孤儿主题记忆 · 服务端检索已自动隔离，不混入全局上下文）
                              </span>
                            ) : topicLookup?.status === 'deleted' ? (
                              <span className={styles.sourceDeleted}>
                                原主题已删除（ID: {memory.topicId}）
                              </span>
                            ) : (
                              <Link
                                to={`/topics/${encodeURIComponent(memory.topicId!)}`}
                                className={styles.sourceLink}
                                data-testid="memory-topic-link"
                              >
                                {resolvedTopicName ?? `查看关联主题 (${memory.topicId})`} →
                              </Link>
                            )
                          ) : (
                            <span>全局适用（不限定单一主题）</span>
                          )}
                        </dd>

                        <dt>来源记录</dt>
                        <dd>
                          <div className={styles.sourceList} data-testid="memory-source-box">
                            {allSourceRefs.map((sRef) => {
                              const meta = sourceMeta[sRef];
                              const isMissing =
                                serverSourceStatus.get(sRef) === 'missing' || meta?.status === 'deleted';
                              const href = meta?.status === 'ok' ? meta.href : refToHref(sRef);
                              if (isMissing) {
                                return (
                                  <div key={sRef} className={styles.sourceRow}>
                                    <span className={styles.sourceDeleted} data-testid="memory-source-missing">
                                      {refTypeLabel(sRef)}（{sRef}）· 原记录已删除或失效，无法跳转核对
                                    </span>
                                  </div>
                                );
                              }
                              const text =
                                meta?.status === 'ok'
                                  ? `${refTypeLabel(sRef)} · ${meta.title}`
                                  : meta?.status === 'error'
                                    ? `${refTypeLabel(sRef)} (${sRef}) · 暂无法核对来源标题`
                                    : `${refTypeLabel(sRef)} (${sRef})`;
                              return (
                                <div key={sRef} className={styles.sourceRow}>
                                  {href ? (
                                    <Link
                                      to={href}
                                      className={styles.sourceLink}
                                      data-testid="memory-source-link"
                                    >
                                      {text} →
                                    </Link>
                                  ) : (
                                    <span>{text}</span>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </dd>

                        <dt>历史版本</dt>
                        <dd>
                          <div className={styles.versionChainBox} data-testid="memory-version-info">
                            <span>当前修订版本 v{memory.revision}</span>
                            {memory.status === 'superseded' && memory.supersedesId && (
                              <button
                                type="button"
                                className={styles.versionRefBtn}
                                onClick={() => focusMemoryById(memory.supersedesId!)}
                                data-testid="memory-view-replacement-btn"
                              >
                                已被新记忆取代：{replacedByNewer ? memoryHeadline(replacedByNewer) : memory.supersedesId} →
                              </button>
                            )}
                            {supersededOlds.map((oldItem) => (
                              <button
                                key={oldItem.id}
                                type="button"
                                className={styles.versionRefBtn}
                                onClick={() => focusMemoryById(oldItem.id)}
                                data-testid="memory-view-superseded-btn"
                              >
                                取代了旧记忆：「{oldItem.content.slice(0, 42)}
                                {oldItem.content.length > 42 ? '…' : ''}」 →
                              </button>
                            ))}
                            <span className={styles.mutedHint}>
                              后端当前保存修订号与替代关系链；单条原地编辑的历次正文快照暂待后端交付。
                            </span>
                          </div>
                        </dd>

                        <dt>使用权限</dt>
                        <dd>
                          <div>{renderUsagePermissionSummary(memory)}</div>
                          {memory.sensitivity?.sensitive && (
                            <span className={styles.sensitivityNote} data-testid="memory-sensitivity-badge">
                              敏感类目提示：{memory.sensitivity.labels.join('、')}（如不希望参与对话，可停用或删除本条）
                            </span>
                          )}
                          <div className={styles.mutedHint} style={{ marginTop: 3 }}>
                            单条级「仅本地保留、永不出站」独立可见性字段待后端交付，当前通过「停用/恢复」与全局开关控制。
                          </div>
                        </dd>
                      </dl>

                      {/* 候选记忆冲突处理区块（支持多条勾选取代，默认不勾选、绝不静默覆盖） */}
                      {isCandidate && conflicts.length > 0 && (
                        <div className={styles.conflictBox} data-testid="candidate-conflict-box">
                          <p className={styles.conflictTitle}>
                            检测到 {conflicts.length} 条同类别同范围的有效记忆，请确认二者关系（默认并存，绝不静默覆盖）：
                          </p>
                          <div className={styles.conflictList}>
                            {conflicts.map((c, idx) => {
                              const checked = pickedSupersedes.includes(c.id);
                              return (
                                <label key={c.id} className={styles.conflictCheck}>
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) => {
                                      setSupersedePicks((prev) => {
                                        const cur = prev[memory.id] ?? [];
                                        const next = e.target.checked
                                          ? Array.from(new Set([...cur, c.id]))
                                          : cur.filter((id) => id !== c.id);
                                        return { ...prev, [memory.id]: next };
                                      });
                                    }}
                                    data-testid={idx === 0 ? 'candidate-supersede-checkbox' : undefined}
                                  />
                                  <span>
                                    确认时取代已有记忆：「{c.content.slice(0, 96)}」{' '}
                                    <button
                                      type="button"
                                      className={styles.textLinkBtn}
                                      style={{ fontSize: 11.5 }}
                                      onClick={(ev) => {
                                        ev.preventDefault();
                                        focusMemoryById(c.id);
                                      }}
                                    >
                                      定位原条目
                                    </button>
                                  </span>
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* 生效记忆同类别并存提示 */}
                      {!isCandidate && !isEditing && peers.length > 0 && (
                        <div className={styles.conflictBox} data-testid="memory-peer-coexist-box">
                          <p className={styles.conflictText}>
                            同类别同范围下另有 {peers.length} 条有效记忆（如分属不同阶段的事实可正常共存；若属偏好变更，可点击「编辑」声明取代旧条目或停用旧条目）：
                            {' '}
                            {peers.slice(0, 3).map((peer, i) => (
                              <span key={peer.id}>
                                {i > 0 ? '、' : ''}
                                <button
                                  type="button"
                                  className={styles.textLinkBtn}
                                  style={{ fontSize: 12 }}
                                  onClick={() => focusMemoryById(peer.id)}
                                >
                                  「{memoryHeadline(peer)}」
                                </button>
                              </span>
                            ))}
                          </p>
                        </div>
                      )}

                      {/* §05 记忆管理操作（全部绑定真实 API） */}
                      <div className={styles.actions}>
                        {!isEditing ? (
                          <>
                            {isCandidate ? (
                              <>
                                <Button
                                  variant="primary"
                                  disabled={isBusy}
                                  onClick={() => void handleConfirmCandidate(memory)}
                                  data-testid="candidate-confirm-btn"
                                >
                                  {isBusy ? '处理中…' : '确认保存'}
                                </Button>
                                <Button
                                  disabled={isBusy}
                                  onClick={() => startEditMemory(memory)}
                                  data-testid="candidate-edit-btn"
                                >
                                  编辑后确认
                                </Button>
                                <Button
                                  variant="ghost"
                                  disabled={isBusy}
                                  onClick={() => void handleRejectCandidate(memory)}
                                  data-testid="candidate-reject-btn"
                                >
                                  拒绝
                                </Button>
                              </>
                            ) : (
                              <>
                                {!isTerminal && (
                                  <Button
                                    disabled={isBusy}
                                    onClick={() => startEditMemory(memory)}
                                    data-testid="memory-edit-btn"
                                  >
                                    编辑
                                  </Button>
                                )}
                                {(memory.status === 'active' || memory.status === 'disabled') && (
                                  <Button
                                    disabled={isBusy}
                                    onClick={() => void handleDisableOrEnable(memory)}
                                    data-testid="memory-toggle-enabled-btn"
                                  >
                                    {isBusy
                                      ? '处理中…'
                                      : memory.status === 'active'
                                        ? '停用'
                                        : '恢复'}
                                  </Button>
                                )}
                                {isTerminal && (
                                  <span className={styles.terminalHint}>
                                    {memory.status === 'superseded'
                                      ? '历史取代终态，仅支持查看与删除'
                                      : '已过期终态，如需使用请新建记忆'}
                                  </span>
                                )}
                                {confirmDeleteId === memory.id ? (
                                  <>
                                    <Button
                                      variant="ghost"
                                      style={{ color: 'var(--st-fail)' }}
                                      disabled={isBusy}
                                      onClick={() => void confirmDeleteMemory(memory)}
                                      data-testid="memory-delete-confirm-btn"
                                    >
                                      {isBusy ? '删除中…' : '确认永久删除'}
                                    </Button>
                                    <Button variant="ghost" onClick={() => setConfirmDeleteId(null)}>
                                      取消
                                    </Button>
                                  </>
                                ) : (
                                  <Button
                                    variant="ghost"
                                    disabled={isBusy}
                                    onClick={() => setConfirmDeleteId(memory.id)}
                                    data-testid="memory-delete-btn"
                                  >
                                    删除
                                  </Button>
                                )}
                              </>
                            )}
                          </>
                        ) : (
                          <>
                            {isCandidate ? (
                              <Button
                                variant="primary"
                                disabled={isBusy}
                                onClick={() => void saveEditMemory(memory, true)}
                                data-testid="candidate-save-edited-btn"
                              >
                                {isBusy ? '保存中…' : '保存修改并确认'}
                              </Button>
                            ) : (
                              <Button
                                variant="primary"
                                disabled={isBusy}
                                onClick={() => void saveEditMemory(memory, false)}
                                data-testid="memory-edit-save-btn"
                              >
                                {isBusy ? '保存中…' : '保存修改'}
                              </Button>
                            )}
                            <Button
                              variant="ghost"
                              onClick={() => {
                                setEditingId(null);
                                setEditSupersedeIds([]);
                              }}
                            >
                              取消
                            </Button>
                          </>
                        )}
                      </div>
                    </div>
                  )}
                </article>
              );
            })}
          </div>
        )}

        {!loading && !loadError && nextOffset !== null && (
          <div className={styles.loadMoreRow} data-testid="memory-load-more-row">
            <span>已加载 {memories.length} 条记忆，服务端仍有更多记录。</span>
            <Button variant="ghost" disabled={loadingMore} onClick={() => void loadMoreMemories()}>
              {loadingMore ? '加载中…' : '加载更多记忆'}
            </Button>
          </div>
        )}

        {!loading && !loadError && visibleMemories.length === 0 && (
          <div className={styles.empty} data-testid="memory-empty-state">
            {hasAnyFilter ? (
              <>
                <p>当前搜索或筛选条件下没有匹配的个人记忆。</p>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setQueryText('');
                    setAppliedQuery('');
                    setKindFilter('all');
                    setOriginFilter('all');
                    setTopicFilter('all');
                  }}
                >
                  清除筛选条件
                </Button>
              </>
            ) : tab === 'candidate' ? (
              <p>当前没有待确认的候选记忆。AI 仅在你主动触发或明确建议时生成候选，不会强迫确认每一句话。</p>
            ) : tab === 'inactive' ? (
              <p>当前没有已停用、已过期或已被取代的历史记忆。</p>
            ) : (
              <>
                <p>
                  还没有保存个人记忆。拾念不会自动把全部聊天内容转为长期记忆；你可以点击「+ 新增记忆」手动记录长期偏好或阶段目标，或在对话中按需保存有价值的背景。
                </p>
                <Button
                  variant="primary"
                  onClick={() => {
                    setComposerOpen(true);
                    setError(null);
                  }}
                >
                  + 新增第一条个人记忆
                </Button>
              </>
            )}
          </div>
        )}
      </section>
    </V2Shell>
  );
}
