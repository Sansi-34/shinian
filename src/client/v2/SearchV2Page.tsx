// 拾念 V2 · 念头工作台与 SQLite FTS5 本地全文检索（第二个入口：三个横线图标）
// 无搜索词时展示记录工作台（快速记录框 + 待办行动 + 最近记录 + 快捷入口 + 右侧关系概览）；
// 输入关键词后走本地 SQLite FTS5（CJK 混合分词 + BM25 相关性排序），跨 8 类资产返回多词高亮命中。
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import api from '../api';
import type {
  Capture,
  ExperienceListItem,
  RecentAttempt,
  ScheduleBlock,
  SearchAttemptHit,
  SearchCaptureHit,
  SearchConversationHit,
  SearchDiaryHit,
  SearchExperienceHit,
  SearchMemoryHit,
  SearchResourceHit,
  SearchTopicHit,
  SearchUnifiedHit,
  Topic,
} from '../types';
import { OUTCOME_LABEL, STATE_LABEL } from '../types';
import {
  addDaysToDateKey,
  formatScheduleTimeRange,
  sortSchedules,
  todayDateKey,
  useDisplayTimezone,
} from '../scheduleTime';
import { dayLabel } from './format';
import V2Shell from './V2Shell';
import Module from './ui/Module';
import Row from './ui/Row';
import Pill, { type StatusKind } from './ui/Pill';
import Button from './ui/Button';
import GhostChip from './ui/GhostChip';
import Spinner from './ui/Spinner';
import Segment from './ui/Segment';
import StateView from './ui/StateView';
import { withReturnTo } from './ui/ReturnBar';
import { useDesktop } from './desktop/DesktopContext';
import { clearDraft, readDraft, useUnsavedWarning, writeDraft } from './desktop/draftStore';
import './shared.css';
import styles from './SearchV2Page.module.css';

type Filter =
  | 'all'
  | 'ranked'
  | 'capture'
  | 'attempt'
  | 'experience'
  | 'diary'
  | 'topic'
  | 'resource'
  | 'memory'
  | 'conversation';

function errText(e: unknown, fallback: string) {
  const anyErr = e as { status?: number; body?: { message?: string }; message?: string };
  if (anyErr?.body?.message) return anyErr.body.message;
  if (anyErr?.status === 401) return '登录状态已失效，请重新登录。';
  if (anyErr?.status === 0 || anyErr?.message === 'Failed to fetch') {
    return '网络连接失败，请检查网络或服务是否在运行，然后重试。';
  }
  return fallback;
}

function attemptStatus(a: RecentAttempt): { kind: StatusKind; label: string } {
  if (a.state === 'done') {
    if (a.outcome === 'success') return { kind: 'done', label: '已记录结果' };
    if (a.outcome === 'failure') return { kind: 'fail', label: '未达成' };
    return { kind: 'partial', label: '结果待判断' };
  }
  if (a.state === 'in_progress') return { kind: 'active', label: '进行中' };
  if (a.state === 'cancelled') return { kind: 'idle', label: '已放弃' };
  return { kind: 'idle', label: '待办' };
}

function searchAttemptState(a: SearchAttemptHit): { kind: StatusKind; label: string } {
  if (a.state === 'done') {
    if (a.outcome === 'success') return { kind: 'done', label: OUTCOME_LABEL.success ?? '成功' };
    if (a.outcome === 'failure') return { kind: 'fail', label: OUTCOME_LABEL.failure ?? '未达成' };
    return { kind: 'partial', label: '结果待判断' };
  }
  if (a.state === 'in_progress') return { kind: 'active', label: STATE_LABEL.in_progress ?? '进行中' };
  if (a.state === 'cancelled') return { kind: 'idle', label: STATE_LABEL.cancelled ?? '已放弃' };
  return { kind: 'idle', label: STATE_LABEL.todo ?? '待办' };
}

/** 多词安全高亮（无正则注入，支持空白分隔的多词全部命中并合并重叠区间）。 */
function markTerms(text: string, terms: readonly string[]): ReactNode {
  if (!text || terms.length === 0) return text;
  const needles = terms
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0)
    .sort((a, b) => b.length - a.length);
  if (needles.length === 0) return text;

  const lower = text.toLowerCase();
  const ranges: Array<[number, number]> = [];
  for (const needle of needles) {
    let from = 0;
    while (from < lower.length) {
      const idx = lower.indexOf(needle, from);
      if (idx < 0) break;
      ranges.push([idx, idx + needle.length]);
      from = idx + needle.length;
      if (ranges.length >= 64) break;
    }
  }
  if (ranges.length === 0) return text;

  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of ranges) {
    const last = merged[merged.length - 1];
    if (!last || s > last[1]) {
      merged.push([s, e]);
    } else if (e > last[1]) {
      last[1] = e;
    }
  }

  const out: ReactNode[] = [];
  let cursor = 0;
  for (let i = 0; i < merged.length; i += 1) {
    const [s, e] = merged[i]!;
    if (s > cursor) out.push(text.slice(cursor, s));
    out.push(<mark key={i}>{text.slice(s, e)}</mark>);
    cursor = e;
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  return <>{out}</>;
}

const newOpId = () => 'v2-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);

function captureLine(rawText: string, maxLen: number): string {
  const firstLine = (rawText.split(/\r?\n/).find((line) => line.trim().length > 0) ?? rawText).trim();
  if (!firstLine) return '念头';
  return firstLine.length > maxLen ? `${firstLine.slice(0, maxLen)}…` : firstLine;
}

function notifyDataSync() {
  try {
    if (typeof BroadcastChannel === 'undefined') return;
    const ch = new BroadcastChannel('shinian:data-sync');
    ch.postMessage({ type: 'updated', at: Date.now() });
    ch.close();
  } catch {
    /* ignore */
  }
}

type QuickReceipt = {
  id: string;
  text: string;
  addedToday: boolean;
  busy?: boolean;
  error?: string | null;
};

export default function SearchV2Page() {
  const [timezone] = useDisplayTimezone();
  const [params] = useSearchParams();
  const qParam = params.get('q') ?? '';
  const focusParam = params.get('focus') === '1';
  const navigate = useNavigate();
  const location = useLocation();
  const { workspace, pushNotice } = useDesktop();
  const vaultId = workspace.vault?.vaultId ?? 'default';
  const currentLoc = `${location.pathname}${location.search}`;
  const searchInputRef = useRef<HTMLInputElement>(null);

  // 搜索与筛选
  const [input, setInput] = useState(qParam);
  const [query, setQuery] = useState(qParam);
  const [filter, setFilter] = useState<Filter>('all');
  const [showAllLeft, setShowAllLeft] = useState(false);

  // 搜索结果（覆盖全部 8 类资产 + BM25 综合排序 + 引擎诊断）
  const [captures, setCaptures] = useState<SearchCaptureHit[]>([]);
  const [attempts, setAttempts] = useState<SearchAttemptHit[]>([]);
  const [experiences, setExperiences] = useState<SearchExperienceHit[]>([]);
  const [diaries, setDiaries] = useState<SearchDiaryHit[]>([]);
  const [topicHits, setTopicHits] = useState<SearchTopicHit[]>([]);
  const [resourceHits, setResourceHits] = useState<SearchResourceHit[]>([]);
  const [memoryHits, setMemoryHits] = useState<SearchMemoryHit[]>([]);
  const [conversationHits, setConversationHits] = useState<SearchConversationHit[]>([]);
  const [unifiedHits, setUnifiedHits] = useState<SearchUnifiedHit[]>([]);
  const [searchTerms, setSearchTerms] = useState<string[]>([]);
  const [searchEngine, setSearchEngine] = useState<'fts5' | 'like_fallback'>('fts5');
  const [searchElapsedMs, setSearchElapsedMs] = useState<number | null>(null);
  const [rebuilding, setRebuilding] = useState(false);

  // 念头工作台总览数据（来自原首页）
  const [allCaptures, setAllCaptures] = useState<Capture[]>([]);
  const [recentAttempts, setRecentAttempts] = useState<RecentAttempt[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [topicsTotal, setTopicsTotal] = useState(0);
  const [allExperiences, setAllExperiences] = useState<ExperienceListItem[]>([]);
  const [schedules, setSchedules] = useState<ScheduleBlock[]>([]);

  // 快速记一句（带 Vault 隔离草稿保护）
  const [draft, setDraft] = useState(() => readDraft<string>(vaultId, 'search-quick-capture')?.value ?? '');
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [quickReceipt, setQuickReceipt] = useState<QuickReceipt | null>(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(
    async (q: string) => {
      setLoading(true);
      setError(null);
      const term = q.trim();
      try {
        const baseReqs = Promise.all([
          api.listCaptures(false),
          api.listRecentAttempts(8),
          api.listTopics({ limit: 50, archived: 'exclude' }),
          api.listExperiences({ archived: 'exclude', limit: 50 }),
          api.listSchedules({
            from: todayDateKey(timezone),
            to: addDaysToDateKey(todayDateKey(timezone), 1),
            timezone,
          }),
        ]);

        if (!term) {
          const [caps, attRes, topicRes, expRes, schRes] = await baseReqs;
          setAllCaptures(caps.captures ?? []);
          setRecentAttempts(attRes.attempts ?? []);
          setTopics(topicRes.topics ?? []);
          setTopicsTotal(topicRes.total ?? (topicRes.topics ?? []).length);
          setAllExperiences(expRes.experiences ?? []);
          setSchedules(sortSchedules(schRes.schedules ?? []));
          setCaptures([]);
          setAttempts([]);
          setExperiences([]);
          setDiaries([]);
          setTopicHits([]);
          setResourceHits([]);
          setMemoryHits([]);
          setConversationHits([]);
          setUnifiedHits([]);
          setSearchTerms([]);
          setSearchElapsedMs(null);
          return;
        }

        const [res, [caps, attRes, topicRes, expRes, schRes]] = await Promise.all([api.search(term), baseReqs]);
        setCaptures(res.captures ?? []);
        setAttempts(res.attempts ?? []);
        setExperiences(res.experiences ?? []);
        setDiaries(res.diaries ?? []);
        setTopicHits(res.topics ?? []);
        setResourceHits(res.resources ?? []);
        setMemoryHits(res.memories ?? []);
        setConversationHits(res.conversations ?? []);
        setUnifiedHits(res.unified ?? []);
        setSearchTerms(res.terms && res.terms.length > 0 ? res.terms : term.split(/\s+/).filter(Boolean));
        setSearchEngine(res.engine ?? 'fts5');
        setSearchElapsedMs(typeof res.elapsedMs === 'number' ? res.elapsedMs : null);
        setAllCaptures(caps.captures ?? []);
        setRecentAttempts(attRes.attempts ?? []);
        setTopics(topicRes.topics ?? []);
        setTopicsTotal(topicRes.total ?? (topicRes.topics ?? []).length);
        setAllExperiences(expRes.experiences ?? []);
        setSchedules(sortSchedules(schRes.schedules ?? []));
      } catch (e) {
        setError(errText(e, '加载失败，请重试。'));
      } finally {
        setLoading(false);
      }
    },
    [timezone]
  );

  useEffect(() => {
    void loadData(query);
  }, [query, loadData]);

  useEffect(() => {
    setInput(qParam);
    setQuery(qParam);
  }, [qParam]);

  useEffect(() => {
    if (focusParam) {
      window.setTimeout(() => searchInputRef.current?.focus(), 40);
    }
  }, [focusParam]);

  useUnsavedWarning(draft.trim().length > 0 && !saving);
  useEffect(() => {
    if (!draft.trim()) {
      clearDraft(vaultId, 'search-quick-capture');
      return;
    }
    const timer = window.setTimeout(() => writeDraft(vaultId, 'search-quick-capture', draft), 320);
    return () => window.clearTimeout(timer);
  }, [draft, vaultId]);

  function submitSearch() {
    const q = input.trim();
    setQuery(q);
    navigate(q ? `/search?q=${encodeURIComponent(q)}` : '/search', { replace: true });
  }

  function clearSearch() {
    setInput('');
    setQuery('');
    setFilter('all');
    navigate('/search', { replace: true });
  }

  async function handleRebuildIndex() {
    if (rebuilding) return;
    setRebuilding(true);
    try {
      const stats = await api.rebuildSearchIndex();
      pushNotice('ok', `已重建本地 FTS5 索引（共 ${stats.totalDocs} 条记录）。`);
      if (query.trim()) {
        await loadData(query);
      }
    } catch (e) {
      pushNotice('error', errText(e, '重建全文索引失败。'));
    } finally {
      setRebuilding(false);
    }
  }

  async function submitDraft() {
    const text = draft.trim();
    if (!text || saving) return;
    setSaving(true);
    setSaveError(null);
    try {
      const res = await api.createCapture(text);
      setDraft('');
      clearDraft(vaultId, 'search-quick-capture');
      setQuickReceipt({ id: res.capture.id, text: res.capture.rawText, addedToday: false });
      notifyDataSync();
      pushNotice('ok', '已记下这条念头。');
      await loadData(query);
    } catch (e) {
      setSaveError(errText(e, '保存失败，请重试。'));
    } finally {
      setSaving(false);
    }
  }

  async function handleAddReceiptToday() {
    if (!quickReceipt || quickReceipt.busy || quickReceipt.addedToday) return;
    const target = quickReceipt;
    setQuickReceipt((prev) => (prev && prev.id === target.id ? { ...prev, busy: true, error: null } : prev));
    try {
      await api.createPractice({
        operationId: newOpId(),
        captureId: target.id,
        step: `[备选 · P1] ${captureLine(target.text, 36)}`,
        state: 'todo',
      });
      setQuickReceipt((prev) =>
        prev && prev.id === target.id ? { ...prev, addedToday: true, busy: false, error: null } : prev
      );
      notifyDataSync();
      pushNotice('ok', '已加入今日待办（暂缓备选）。');
      void loadData(query);
    } catch (e) {
      setQuickReceipt((prev) =>
        prev && prev.id === target.id ? { ...prev, busy: false, error: errText(e, '加入今日失败，请重试。') } : prev
      );
    }
  }

  const scheduledAttemptIds = useMemo(
    () => new Set(schedules.map((s) => s.attemptId).filter(Boolean)),
    [schedules]
  );

  const todoAttempts = useMemo(
    () =>
      recentAttempts
        .filter((a) => (a.state === 'todo' || a.state === 'in_progress') && !scheduledAttemptIds.has(a.id))
        .slice(0, 3),
    [recentAttempts, scheduledAttemptIds]
  );

  const recent = useMemo(() => {
    const items: Array<{ key: string; at: number; to: string; title: string; sub: string; side: ReactNode }> = [];
    for (const c of allCaptures) {
      items.push({
        key: 'cap-' + c.id,
        at: c.updatedAt || c.createdAt,
        to: '/capture/' + c.id,
        title: c.rawText,
        sub: '念头' + (c.archivedAt ? ' · 已归档' : ''),
        side: <Pill kind="idle">{c.archivedAt ? '已归档' : '念头'}</Pill>,
      });
    }
    for (const a of recentAttempts) {
      if (!a.resultText) continue;
      const st = attemptStatus(a);
      items.push({
        key: 'att-' + a.id,
        at: a.observedAt ?? a.updatedAt,
        to: '/attempt/' + a.id,
        title: a.resultText,
        sub: '行动结果 · ' + a.captureText,
        side: <Pill kind={st.kind}>{st.label}</Pill>,
      });
    }
    return items.sort((x, y) => y.at - x.at).slice(0, 6);
  }, [allCaptures, recentAttempts]);

  const counts = useMemo(
    () => ({
      capture: captures.length,
      attempt: attempts.length,
      experience: experiences.length,
      diary: diaries.length,
      topic: topicHits.length,
      resource: resourceHits.length,
      memory: memoryHits.length,
      conversation: conversationHits.length,
    }),
    [captures, attempts, experiences, diaries, topicHits, resourceHits, memoryHits, conversationHits]
  );

  const isSearching = Boolean(query.trim());
  const isRankedView = filter === 'ranked';
  const showCapture = filter === 'all' || filter === 'capture';
  const showAttempt = filter === 'all' || filter === 'attempt';
  const showExperience = filter === 'all' || filter === 'experience';
  const showDiary = filter === 'all' || filter === 'diary';
  const showTopic = filter === 'all' || filter === 'topic';
  const showResource = filter === 'all' || filter === 'resource';
  const showMemory = filter === 'all' || filter === 'memory';
  const showConversation = filter === 'all' || filter === 'conversation';
  const total =
    counts.capture +
    counts.attempt +
    counts.experience +
    counts.diary +
    counts.topic +
    counts.resource +
    counts.memory +
    counts.conversation;
  const activeTerms = useMemo(
    () => (searchTerms.length > 0 ? searchTerms : query.trim().split(/\s+/).filter(Boolean)),
    [searchTerms, query]
  );

  return (
    <V2Shell
      leftTitle="念头"
      leftCount={allCaptures.length}
      mobileLeftLabel="全部念头"
      left={
        <>
          {loading && allCaptures.length === 0 && (
            <p className="v2-state">
              <Spinner />
            </p>
          )}
          {!loading && allCaptures.length === 0 && <p className="v2-state">还没有念头。在中间输入框写一句开始。</p>}
          {(showAllLeft ? allCaptures : allCaptures.slice(0, 20)).map((c, i) => (
            <Link
              key={c.id}
              to={withReturnTo('/capture/' + c.id, currentLoc)}
              className={`v2-leftItem ${styles.leftItemCompact}`}
              style={{ '--i': Math.min(i, 12) } as React.CSSProperties}
            >
              <span className="v2-leftTitle">{c.rawText}</span>
              <span className="v2-leftMeta">{dayLabel(c.createdAt, timezone, todayDateKey(timezone))}</span>
            </Link>
          ))}
          {allCaptures.length > 20 && !showAllLeft && (
            <button
              type="button"
              className="v2-leftItem v2-leftBtn"
              style={{ color: 'var(--accent)' }}
              data-keep-drawer="true"
              onClick={() => setShowAllLeft(true)}
            >
              展开全部 {allCaptures.length} 条 →
            </button>
          )}
        </>
      }
      rightTitle={isSearching ? '本次命中' : '关系'}
      right={
        isSearching ? (
          <>
            <div>
              <h3 className="v2-groupTitle">按类型筛选</h3>
              {(
                [
                  ['capture', '念头', counts.capture],
                  ['attempt', '行动', counts.attempt],
                  ['experience', '经验', counts.experience],
                  ['diary', '成长日记', counts.diary],
                  ['topic', '主题', counts.topic],
                  ['resource', '个人资料', counts.resource],
                  ['memory', '个人记忆', counts.memory],
                  ['conversation', '对话', counts.conversation],
                ] as Array<[Filter, string, number]>
              ).map(([key, label, count]) => (
                <button
                  key={key}
                  type="button"
                  className={`v2-groupItem ${styles.filterRowBtn} ${filter === key ? styles.filterRowBtnActive : ''}`}
                  onClick={() => setFilter(filter === key ? 'all' : key)}
                >
                  {label}
                  <span>{count}</span>
                </button>
              ))}
            </div>
            <div>
              <h3 className="v2-groupTitle">检索引擎</h3>
              <p className="v2-groupNote">
                SQLite FTS5 本地全文检索 · 支持中英文分词、多词空格组合与 BM25 标题加权相关性排序（纯本地确定性算法，零向量黑盒、零联网）。
              </p>
              {searchElapsedMs !== null && (
                <p className="v2-groupNote" style={{ marginTop: 6 }}>
                  本次引擎：{searchEngine === 'fts5' ? 'SQLite FTS5' : '精确子串兜底'} · 耗时 {searchElapsedMs} ms
                </p>
              )}
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <Button onClick={clearSearch}>返回记录概览</Button>
              <Button variant="ghost" size="sm" disabled={rebuilding} onClick={() => void handleRebuildIndex()}>
                {rebuilding ? '重建索引中…' : '重建全文索引'}
              </Button>
            </div>
          </>
        ) : (
          <>
            <div>
              <h3 className="v2-groupTitle">主题</h3>
              {topics.length === 0 && <p className="v2-groupNote">还没有主题。主题是围绕一个问题收起来的一组记录。</p>}
              {topics.slice(0, 4).map((t) => (
                <Link key={t.id} to={'/topics/' + t.id} className="v2-groupItem">
                  {t.name}
                  <span>{t.memberCount}</span>
                </Link>
              ))}
            </div>
            <div>
              <h3 className="v2-groupTitle">经验</h3>
              {allExperiences.length === 0 && <p className="v2-groupNote">还没有经验。在任意一条有结果的行动里一键整理。</p>}
              {allExperiences.slice(0, 3).map((e) => (
                <Link key={e.id} to={'/experience/' + e.id} className="v2-groupItem">
                  {e.title}
                  <span>{e.sourceCount}</span>
                </Link>
              ))}
            </div>
          </>
        )
      }
      statusLeft={
        isSearching
          ? `检索「${query}」 · 命中 ${total} 条`
          : `本地库 · ${allCaptures.length} 念头 · ${topicsTotal} 主题 · ${allExperiences.length} 经验`
      }
      statusRight={
        isSearching ? (
          <span>
            {loading
              ? '检索中…'
              : `${searchEngine === 'fts5' ? 'FTS5' : '子串'}${searchElapsedMs !== null ? ` · ${searchElapsedMs} ms` : ''}`}
          </span>
        ) : (
          <span>{schedules.length > 0 ? `今天 ${schedules.length} 项安排` : '今天没有安排'}</span>
        )
      }
    >
      {/* 保留原首页的快速记录框 */}
      <div className={`v2-compose ${styles.composeCompact}`}>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            const composing = e.nativeEvent.isComposing || e.keyCode === 229;
            if (e.key === 'Enter' && !composing) void submitDraft();
          }}
          placeholder="随手记一条念头…（回车保存）"
          aria-label="记录一句"
          maxLength={4000}
        />
        <Button variant="primary" onClick={() => void submitDraft()} disabled={saving || !draft.trim()}>
          {saving ? '保存中…' : '记下'}
        </Button>
      </div>
      {quickReceipt && (
        <div className={styles.quickReceipt} role="status" data-testid="quick-capture-receipt">
          <span className={styles.quickReceiptText}>
            已记下念头：「{captureLine(quickReceipt.text, 22)}」
          </span>
          <div className={styles.quickReceiptActions}>
            <Link to={withReturnTo('/capture/' + quickReceipt.id, currentLoc)} className={styles.quickReceiptLink}>
              打开编辑 →
            </Link>
            {!quickReceipt.addedToday ? (
              <button
                type="button"
                className="v2-miniBtn"
                disabled={quickReceipt.busy}
                onClick={() => void handleAddReceiptToday()}
                data-testid="quick-receipt-add-today"
              >
                {quickReceipt.busy ? '加入中…' : '加入今日'}
              </button>
            ) : (
              <Link to="/" className={styles.quickReceiptLink}>
                已加入今日 →
              </Link>
            )}
            <button
              type="button"
              className="v2-miniBtn"
              onClick={() => setQuickReceipt(null)}
              aria-label="关闭回执"
            >
              ×
            </button>
          </div>
          {quickReceipt.error && <span className={styles.quickReceiptErr}>{quickReceipt.error}</span>}
        </div>
      )}
      {saveError && <p className="v2-state" style={{ color: 'var(--st-fail)' }}>{saveError}</p>}

      {/* 念头关键词检索条 */}
      <div className={`v2-toolbar ${styles.toolbarCompact}`}>
        <div className="v2-searchBox">
          <input
            ref={searchInputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              const composing = e.nativeEvent.isComposing || e.keyCode === 229;
              if (e.key === 'Enter' && !composing) submitSearch();
            }}
            placeholder="全文检索：念头、行动、经验、日记、主题、资料、记忆或对话（支持多词空格组合）"
            aria-label="搜索"
          />
          {input && (
            <button type="button" className="v2-miniBtn" onClick={clearSearch} aria-label="清空搜索">
              ×
            </button>
          )}
        </div>
        {isSearching && (
          <Segment
            ariaLabel="结果类型"
            items={[
              { value: 'all' as Filter, label: `分组 ${total}` },
              { value: 'ranked' as Filter, label: `相关度 ${unifiedHits.length}` },
              { value: 'capture' as Filter, label: `念头 ${counts.capture}` },
              { value: 'attempt' as Filter, label: `行动 ${counts.attempt}` },
              { value: 'experience' as Filter, label: `经验 ${counts.experience}` },
              ...(counts.diary > 0 ? [{ value: 'diary' as Filter, label: `日记 ${counts.diary}` }] : []),
              ...(counts.topic > 0 ? [{ value: 'topic' as Filter, label: `主题 ${counts.topic}` }] : []),
              ...(counts.resource > 0 ? [{ value: 'resource' as Filter, label: `资料 ${counts.resource}` }] : []),
              ...(counts.memory > 0 ? [{ value: 'memory' as Filter, label: `记忆 ${counts.memory}` }] : []),
              ...(counts.conversation > 0 ? [{ value: 'conversation' as Filter, label: `对话 ${counts.conversation}` }] : []),
            ]}
            value={filter}
            onChange={setFilter}
          />
        )}
        <Button onClick={submitSearch}>搜索</Button>
      </div>

      {!isSearching ? (
        <div className={styles.compactModules}>
          <Module title="待办行动" count={todoAttempts.length + schedules.length} action={<Link to="/schedule">日程</Link>}>
            {loading && (
              <p className="v2-state">
                <Spinner />
              </p>
            )}
            {!loading && todoAttempts.length === 0 && schedules.length === 0 && (
              <p className="v2-state">没有进行中的行动，也没有今天的安排。</p>
            )}
            {todoAttempts.map((a, i) => {
              const st = attemptStatus(a);
              return (
                <Row
                  key={a.id}
                  index={i}
                  time={dayLabel(a.updatedAt, timezone, todayDateKey(timezone))}
                  to={'/attempt/' + a.id}
                  title={a.step}
                  sub={'来自「' + a.captureText + '」'}
                  side={<Pill kind={st.kind}>{st.label}</Pill>}
                />
              );
            })}
            {schedules.map((s, i) => (
              <Row
                key={s.id}
                index={todoAttempts.length + i}
                time={formatScheduleTimeRange(s, timezone)}
                to={s.attemptId ? '/attempt/' + s.attemptId : '/schedule'}
                title={s.attempt?.step ?? s.note ?? '日程安排'}
                sub={s.capture ? '来自「' + s.capture.rawText + '」' : '今天'}
                side={<Pill kind="idle">已排日程</Pill>}
              />
            ))}
          </Module>

          <Module title="最近记录" count={recent.length} action={<Link to="/activity">动态曲线</Link>}>
            {loading && (
              <p className="v2-state">
                <Spinner />
              </p>
            )}
            {!loading && error && (
              <p className="v2-state">
                {error}
                <button type="button" className="v2-linkBtn" onClick={() => void loadData(query)}>
                  重试
                </button>
              </p>
            )}
            {!loading && !error && recent.length === 0 && (
              <p className="v2-state">还没有内容。写下第一条念头，或记录一次行动的结果。</p>
            )}
            {recent.map((item, i) => (
              <Row
                key={item.key}
                index={i}
                time={dayLabel(item.at, timezone, todayDateKey(timezone))}
                to={item.to}
                title={item.title}
                sub={item.sub}
                side={item.side}
              />
            ))}
          </Module>

          <div className={`v2-ghosts ${styles.ghostsCompact}`}>
            <GhostChip count={allExperiences.length} to="/experiences">
              我整理的经验
            </GhostChip>
            <GhostChip count={topicsTotal} to="/topics">
              我的主题
            </GhostChip>
            <GhostChip count={schedules.length} to="/schedule">
              今日日程
            </GhostChip>
          </div>
        </div>
      ) : (
        <div className={styles.compactModules}>
          {loading && (
            <p className="v2-state">
              <Spinner label="检索中" />
            </p>
          )}
          {!loading && error && (
            <StateView kind="error" title="检索失败" description={error} onRetry={() => void loadData(query)} compact />
          )}
          {!loading && !error && total === 0 && (
            <StateView
              kind="empty"
              title={`没有命中「${query}」`}
              description="本地 FTS5 全文检索未在念头、行动、经验、成长日记、主题、资料、记忆或对话中找到匹配项。可以换个关键词、减少组合词，或返回记录概览。"
              action={
                <Button variant="ghost" size="sm" onClick={clearSearch}>
                  返回记录概览
                </Button>
              }
              compact
            />
          )}

          {isRankedView && unifiedHits.length > 0 && (
            <Module title="综合相关度排序（BM25）" count={unifiedHits.length}>
              {unifiedHits.map((u, i) => (
                <Row
                  key={u.docKey}
                  index={i}
                  time={dayLabel(u.updatedAt, timezone, todayDateKey(timezone))}
                  to={withReturnTo(u.href, currentLoc)}
                  title={markTerms(u.title, activeTerms)}
                  sub={u.snippet && u.snippet !== u.title ? markTerms(u.snippet, activeTerms) : undefined}
                  side={<Pill kind={u.entityType === 'experience' ? 'done' : 'idle'}>{u.badge}</Pill>}
                />
              ))}
            </Module>
          )}

          {!isRankedView && showCapture && captures.length > 0 && (
            <Module title="念头" count={captures.length}>
              {captures.map((c, i) => (
                <Row
                  key={c.id}
                  index={i}
                  time={c.matchField || '原文'}
                  to={withReturnTo('/capture/' + c.id, currentLoc)}
                  title={markTerms(c.rawText, activeTerms)}
                  sub={c.snippet && c.snippet !== c.rawText ? markTerms(c.snippet, activeTerms) : undefined}
                  side={<Pill kind="idle">{c.archived ? '已归档' : '念头'}</Pill>}
                />
              ))}
            </Module>
          )}

          {!isRankedView && showAttempt && attempts.length > 0 && (
            <Module title="行动" count={attempts.length}>
              {attempts.map((a, i) => {
                const st = searchAttemptState(a);
                return (
                  <Row
                    key={a.id}
                    index={i}
                    time={st.label}
                    to={withReturnTo('/attempt/' + a.id, currentLoc)}
                    title={markTerms(a.step, activeTerms)}
                    sub={a.resultText ? markTerms(a.resultText, activeTerms) : undefined}
                    side={<Pill kind={st.kind}>{st.label}</Pill>}
                  />
                );
              })}
            </Module>
          )}

          {!isRankedView && showExperience && experiences.length > 0 && (
            <Module title="经验笔记" count={experiences.length}>
              {experiences.map((e, i) => (
                <Row
                  key={e.id}
                  index={i}
                  time={e.matchReason || '经验'}
                  to={withReturnTo('/experience/' + e.id, currentLoc)}
                  title={markTerms(e.title, activeTerms)}
                  sub={e.snippet ? markTerms(e.snippet, activeTerms) : e.summary}
                  side={<Pill kind="done">经验</Pill>}
                />
              ))}
            </Module>
          )}

          {!isRankedView && showDiary && diaries.length > 0 && (
            <Module title="成长日记" count={diaries.length}>
              {diaries.map((d, i) => (
                <Row
                  key={d.id}
                  index={i}
                  time={d.dateKey}
                  to={withReturnTo(`/diary?view=daily&date=${encodeURIComponent(d.dateKey)}`, currentLoc)}
                  title={markTerms(d.title, activeTerms)}
                  sub={d.snippet ? markTerms(d.snippet, activeTerms) : undefined}
                  side={<Pill kind={d.status === 'user_confirmed' ? 'done' : 'idle'}>日记</Pill>}
                />
              ))}
            </Module>
          )}

          {!isRankedView && showTopic && topicHits.length > 0 && (
            <Module title="主题" count={topicHits.length}>
              {topicHits.map((t, i) => (
                <Row
                  key={t.id}
                  index={i}
                  time={dayLabel(t.updatedAt, timezone, todayDateKey(timezone))}
                  to={withReturnTo('/topics/' + t.id, currentLoc)}
                  title={markTerms(t.title, activeTerms)}
                  sub={t.snippet ? markTerms(t.snippet, activeTerms) : undefined}
                  side={<Pill kind="idle">{t.archived ? '已归档' : '主题'}</Pill>}
                />
              ))}
            </Module>
          )}

          {!isRankedView && showResource && resourceHits.length > 0 && (
            <Module title="个人资料" count={resourceHits.length}>
              {resourceHits.map((r, i) => (
                <Row
                  key={r.id}
                  index={i}
                  time={r.resourceType.toUpperCase()}
                  to={withReturnTo('/resource/' + r.id, currentLoc)}
                  title={markTerms(r.title, activeTerms)}
                  sub={r.snippet ? markTerms(r.snippet, activeTerms) : undefined}
                  side={<Pill kind="idle">资料</Pill>}
                />
              ))}
            </Module>
          )}

          {!isRankedView && showMemory && memoryHits.length > 0 && (
            <Module title="个人记忆" count={memoryHits.length}>
              {memoryHits.map((m, i) => (
                <Row
                  key={m.id}
                  index={i}
                  time={m.status === 'candidate' ? '待确认' : '已生效'}
                  to={withReturnTo(`/memories?focus=${encodeURIComponent(m.id)}`, currentLoc)}
                  title={markTerms(m.title || m.content.slice(0, 60), activeTerms)}
                  sub={m.snippet ? markTerms(m.snippet, activeTerms) : undefined}
                  side={<Pill kind={m.status === 'active' ? 'done' : 'partial'}>{m.status === 'active' ? '记忆' : '候选'}</Pill>}
                />
              ))}
            </Module>
          )}

          {!isRankedView && showConversation && conversationHits.length > 0 && (
            <Module title="对话" count={conversationHits.length}>
              {conversationHits.map((cv, i) => (
                <Row
                  key={cv.id}
                  index={i}
                  time={dayLabel(cv.updatedAt, timezone, todayDateKey(timezone))}
                  to={withReturnTo(`/?conversation=${encodeURIComponent(cv.id)}`, currentLoc)}
                  title={markTerms(cv.title, activeTerms)}
                  sub={cv.snippet ? markTerms(cv.snippet, activeTerms) : undefined}
                  side={<Pill kind="idle">{cv.messageCount} 条消息</Pill>}
                />
              ))}
            </Module>
          )}
        </div>
      )}
    </V2Shell>
  );
}
