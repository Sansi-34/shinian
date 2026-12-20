// 拾念 · 个人知识大脑（可视化与交互主页面）
// 复用 Cytoscape.js + fcose 与 V2Shell 桌面三栏外壳，直连真实后端图谱与知识关系接口。
// 严禁随机生成正式节点或关系；空数据时展示自然空状态。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import api, { ApiError } from '../api';
import { readTopicNav, safeTopicReturnTo, topicAwareHref } from '../components/topicNav';
import type { AiSettings, CaptureReferencesResponse, GraphNodeType, GraphResponse, GraphSearchHit, KnowledgeRelation, Topic } from '../types';
import { useDesktop } from './desktop/DesktopContext';
import { buildGraphScopeKey, readGraphUiState, useGraphVisualPrefs, writeGraphUiState, type GraphLayoutMode } from './desktop/graphPrefs';
import GraphCanvas, { type GraphCanvasHandle } from './graph/GraphCanvas';
import GraphFilterPanel from './graph/GraphFilterPanel';
import GraphInspectorPanel from './graph/GraphInspectorPanel';
import { applyBrainFilters, mergeGraphResponses, mergeGraphWithRelations, resolveTimeRangeMs } from './graph/graphModel';
import { getBrainPalette, NODE_TYPE_LABEL } from './graph/palette';
import type { BrainEdge, BrainNode, RawRelationBuckets, TimeRangeFilter } from './graph/types';
import { useV2Theme } from './theme';
import V2Shell from './V2Shell';
import Button from './ui/Button';
import Segment from './ui/Segment';
import Spinner from './ui/Spinner';
import { describeReturnTarget } from './ui/ReturnBar';
import './shared.css';
import styles from './GraphV2Page.module.css';

const BACKEND_SEARCH_TYPES = new Set<GraphNodeType>(['capture', 'experience', 'attempt', 'research', 'review', 'schedule']);
const LAYOUT_LABEL: Record<GraphLayoutMode, string> = { fcose: '有机星云', cluster: '主题聚簇', concentric: '同心脉络', circle: '环形' };
const EMPTY_BUCKETS: RawRelationBuckets = { confirmed: [], pending: [], rejected: [], nodes: [] };

function friendlyRelationError(err: unknown, fallback: string): string {
  if (err instanceof ApiError) {
    const code = (err.body as { error?: string } | null)?.error;
    if (code === 'revision_conflict') return '这条关系已被其他操作更新，请刷新后重试。';
    if (code === 'knowledge_relation_exists') return '这两条记录之间已经存在同类型的关联。';
    if (code === 'same_relation_endpoint') return '不能把一条记录与它自身建立关联。';
    if (code === 'invalid_relation_transition') return '当前关系状态不允许该流转操作。';
    if (code === 'relation_managed_by_source') return '该关联由原始业务记录投影生成，请前往原记录管理。';
    if (code === 'ai_not_configured' || err.status === 409) {
      return '尚未配置可用的 AI 模型或当前状态冲突，无法执行 AI 关系核查。';
    }
    if (err.status === 502 || err.status === 504) {
      return '模型响应超时或不可用，未创建任何关联，请稍后重试。';
    }
    if (err.status === 404) return '目标记录或关系不存在或已被删除。';
  }
  return fallback;
}

export default function GraphV2Page() {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [theme] = useV2Theme();
  const [graphPrefs] = useGraphVisualPrefs();
  const desktop = useDesktop();
  const vaultId = desktop.workspace.vault?.vaultId ?? 'default';

  const canvasRef = useRef<GraphCanvasHandle>(null);

  // URL 驱动的稳定视图参数（支持刷新恢复与双向跳转）
  const focusNodeId = (searchParams.get('node') || searchParams.get('focus') || '').trim();
  const focusDepth: 1 | 2 = searchParams.get('depth') === '2' ? 2 : 1;
  const selectedTopicId = (searchParams.get('topic') || '').trim();
  const topicNav = useMemo(() => readTopicNav(searchParams), [searchParams]);
  const returnTo = useMemo(
    () => safeTopicReturnTo(searchParams.get('returnTo')) ?? topicNav.returnTo,
    [searchParams, topicNav.returnTo]
  );

  // 本机持久化的 UI 探索偏好（按 Vault 隔离）
  const initialUi = useMemo(() => readGraphUiState(vaultId), [vaultId]);
  const [layout, setLayoutState] = useState<GraphLayoutMode>(initialUi.layout);
  const [exploreDepth, setExploreDepthState] = useState<1 | 2 | 3>(initialUi.exploreDepth);
  const [hideOrphans, setHideOrphansState] = useState<boolean>(initialUi.hideOrphans);
  const [showPendingRelations, setShowPendingState] = useState<boolean>(
    initialUi.showPendingRelations
  );
  const [showRejectedRelations, setShowRejectedState] = useState<boolean>(
    initialUi.showRejectedRelations
  );
  const [onlyContradictions, setOnlyContradictionsState] = useState<boolean>(
    initialUi.onlyContradictions
  );

  // 数据源与加载状态
  const [graphLimit, setGraphLimit] = useState<number>(240);
  const [rawGraph, setRawGraph] = useState<GraphResponse | null>(null);
  const [relationBuckets, setRelationBuckets] = useState<RawRelationBuckets>(EMPTY_BUCKETS);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [focusNotice, setFocusNotice] = useState<string | null>(null);
  const [expandedHopCount, setExpandedHopCount] = useState(0);
  const [expandingNodeId, setExpandingNodeId] = useState<string | null>(null);

  // 主题与筛选状态
  const [topicsList, setTopicsList] = useState<Topic[]>([]);
  const [topicMemberIds, setTopicMemberIds] = useState<Set<string> | null>(null);
  const [topicRelationNodeIds, setTopicRelationNodeIds] = useState<Set<string> | null>(null);
  const [hiddenTypes, setHiddenTypes] = useState<Set<GraphNodeType>>(new Set());
  const [includeArchived, setIncludeArchived] = useState(
    () => searchParams.get('archived') === '1' || searchParams.get('archived') === 'true' || graphPrefs.defaultIncludeArchived
  );
  const [timeFilter, setTimeFilter] = useState<TimeRangeFilter>({ preset: 'all', fromDate: '', toDate: '' });
  const [isDesktop, setIsDesktop] = useState(() => typeof window === 'undefined' || window.innerWidth >= 901);
  const [leftPanelOpen, setLeftPanelOpen] = useState(true);
  const [advancedFiltersOpen, setAdvancedFiltersOpen] = useState(
    () =>
      initialUi.showRejectedRelations ||
      initialUi.hideOrphans ||
      searchParams.get('archived') === '1' ||
      searchParams.get('archived') === 'true' ||
      graphPrefs.defaultIncludeArchived
  );

  // 搜索与选中态
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<GraphSearchHit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchHitIds, setSearchHitIds] = useState<string[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null);
  const [captureRefs, setCaptureRefs] = useState<CaptureReferencesResponse | null>(null);

  // 关系操作反馈与视口保存时间
  const [relationBusyId, setRelationBusyId] = useState<string | null>(null);
  const [aiSuggestBusy, setAiSuggestBusy] = useState(false);
  const [aiSettings, setAiSettings] = useState<AiSettings | null>(null);
  const aiReady = !desktop.workspace.offlineOnly && Boolean(aiSettings?.configured && aiSettings?.config?.enabled);
  const [relationNotice, setRelationNotice] = useState<{
    tone: 'ok' | 'warn' | 'error';
    text: string;
  } | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [zoomPct, setZoomPct] = useState<number>(100);

  const timeRangeMs = useMemo(() => resolveTimeRangeMs(timeFilter), [timeFilter]);

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 901px)');
    const onChange = () => setIsDesktop(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  // 持久化 UI 偏好包装器
  const setLayout = useCallback((next: GraphLayoutMode) => { setLayoutState(next); writeGraphUiState({ layout: next }, vaultId); }, [vaultId]);
  const setExploreDepth = useCallback((next: 1 | 2 | 3) => { setExploreDepthState(next); writeGraphUiState({ exploreDepth: next }, vaultId); }, [vaultId]);
  const setHideOrphans = useCallback((next: boolean) => { setHideOrphansState(next); writeGraphUiState({ hideOrphans: next }, vaultId); }, [vaultId]);
  const setShowPendingRelations = useCallback((next: boolean) => { setShowPendingState(next); writeGraphUiState({ showPendingRelations: next }, vaultId); }, [vaultId]);
  const setShowRejectedRelations = useCallback((next: boolean) => { setShowRejectedState(next); writeGraphUiState({ showRejectedRelations: next }, vaultId); }, [vaultId]);
  const setOnlyContradictions = useCallback((next: boolean) => { setOnlyContradictionsState(next); writeGraphUiState({ onlyContradictions: next }, vaultId); }, [vaultId]);
  const pushRelationNotice = useCallback((tone: 'ok' | 'warn' | 'error', text: string) => setRelationNotice({ tone, text }), []);

  // 加载真实主题列表
  useEffect(() => {
    let alive = true;
    void api
      .listTopics({ limit: 80, archived: 'include' })
      .then((res) => {
        if (alive) setTopicsList(res.topics ?? []);
      })
      .catch(() => {
        if (alive) setTopicsList([]);
      });
    return () => {
      alive = false;
    };
  }, [vaultId]);

  useEffect(() => {
    let alive = true;
    setAiSettings(null);
    void api.getAiSettings()
      .then((res) => { if (alive) setAiSettings(res); })
      .catch(() => { if (alive) setAiSettings(null); });
    return () => { alive = false; };
  }, [vaultId]);

  // 加载所选主题的真实成员集合 + 后端视图主题关联节点集合
  useEffect(() => {
    if (!selectedTopicId) {
      setTopicMemberIds(null);
      setTopicRelationNodeIds(null);
      return;
    }
    let alive = true;
    void Promise.all([
      api.getTopic(selectedTopicId).catch(() => null),
      api
        .listKnowledgeRelations({ topicId: selectedTopicId, status: 'confirmed', limit: 100 })
        .catch(() => null),
    ]).then(([topicRes, relRes]) => {
      if (!alive) return;
      const memberSet = new Set<string>();
      if (topicRes?.topic) {
        memberSet.add(`topic:${topicRes.topic.id}`);
        for (const m of topicRes.topic.members ?? []) {
          if (m.captureId) {
            memberSet.add(m.captureId);
            memberSet.add(`capture:${m.captureId}`);
            memberSet.add(`experience:${m.captureId}`);
          }
          if (m.experienceId) {
            memberSet.add(m.experienceId);
            memberSet.add(`experience:${m.experienceId}`);
          }
        }
      }
      const relNodeSet = new Set<string>();
      for (const item of relRes?.items ?? []) {
        if (item.id.startsWith('topic_member:')) continue;
        relNodeSet.add(item.sourceRef);
        relNodeSet.add(item.targetRef);
      }
      setTopicMemberIds(memberSet);
      setTopicRelationNodeIds(relNodeSet);
    });
    return () => {
      alive = false;
    };
  }, [selectedTopicId]);

  // 拉取知识关系三态（已确认 / AI 待确认 / 已拒绝失效）
  const fetchRelationBuckets = useCallback(
    async (opts: { node?: string; topicId?: string; from?: number; to?: number }) => {
      const base = {
        node: opts.node,
        topicId: opts.topicId,
        from: opts.from,
        to: opts.to,
        limit: 100,
      };
      const [confRes, pendRes, rejRes] = await Promise.all([
        api.listKnowledgeRelations({ ...base, status: 'confirmed' }).catch(() => null),
        api.listKnowledgeRelations({ ...base, status: 'pending' }).catch(() => null),
        api.listKnowledgeRelations({ ...base, status: 'rejected' }).catch(() => null),
      ]);
      const nodeMap = new Map<string, RawRelationBuckets['nodes'][number]>();
      const pushRefNodes = (
        focus: RawRelationBuckets['nodes'][number] | null | undefined,
        nodes: RawRelationBuckets['nodes'] | undefined
      ) => {
        if (focus && !nodeMap.has(focus.ref)) nodeMap.set(focus.ref, focus);
        for (const n of nodes ?? []) {
          if (!nodeMap.has(n.ref)) nodeMap.set(n.ref, n);
        }
      };
      pushRefNodes(confRes?.focus, confRes?.nodes);
      pushRefNodes(pendRes?.focus, pendRes?.nodes);
      pushRefNodes(rejRes?.focus, rejRes?.nodes);

      return {
        buckets: {
          confirmed: confRes?.items ?? [],
          pending: pendRes?.items ?? [],
          rejected: rejRes?.items ?? [],
          nodes: [...nodeMap.values()],
        } satisfies RawRelationBuckets,
        focusRef: confRes?.focus ?? pendRes?.focus ?? rejRes?.focus ?? null,
      };
    },
    []
  );

  // 核心图谱加载函数（直连真实后端，绝不编造假节点或假连线）
  const loadGraphData = useCallback(
    async (opts?: { silent?: boolean; limitOverride?: number }) => {
      const targetLimit = opts?.limitOverride ?? graphLimit;
      if (!opts?.silent) {
        setLoading(true);
      } else {
        setLoadingMore(true);
      }
      setError(null);
      setFocusNotice(null);

      try {
        const isExtendedFocus =
          Boolean(focusNodeId) &&
          (focusNodeId.startsWith('resource:') ||
            focusNodeId.startsWith('topic:') ||
            focusNodeId.startsWith('plan:'));

        if (isExtendedFocus) {
          const { buckets, focusRef } = await fetchRelationBuckets({ node: focusNodeId });
          if (!focusRef) {
            setRawGraph(null);
            setRelationBuckets(EMPTY_BUCKETS);
            setSelectedNodeId(null);
            setError('目标记录不存在或已被删除，无法定位局部知识网络。');
            return;
          }
          setRawGraph({
            stats: {
              captures: 0,
              experiences: 0,
              attempts: 0,
              research: 0,
              reviews: 0,
              schedules: 0,
              links: 0,
            },
            nodes: [],
            links: [],
            meta: {
              scope: 'local',
              limit: null,
              totalCaptures: 0,
              shownCaptures: 0,
              truncated: false,
              focus: focusNodeId,
              depth: focusDepth,
            },
          });
          setRelationBuckets(buckets);
          setSelectedNodeId(focusNodeId);
          setSelectedEdgeId(null);
          setExpandedHopCount(0);
          return;
        }

        if (focusNodeId) {
          let localRes: GraphResponse;
          try {
            localRes = await api.focusGraph(focusNodeId, includeArchived, focusDepth);
          } catch (err) {
            if (!includeArchived && err instanceof ApiError && err.status === 404) {
              localRes = await api.focusGraph(focusNodeId, true, focusDepth);
              setIncludeArchived(true);
              setFocusNotice('目标记录已归档，已自动包含已归档节点并定位到局部网络。');
            } else {
              throw err;
            }
          }
          const { buckets } = await fetchRelationBuckets({ node: focusNodeId });
          setRawGraph(localRes);
          setRelationBuckets(buckets);
          setExpandedHopCount(0);

          const target = localRes.nodes.find((n) => n.id === focusNodeId) ?? null;
          if (target) {
            setHiddenTypes((prev) => {
              if (!prev.has(target.type)) return prev;
              const next = new Set(prev);
              next.delete(target.type);
              return next;
            });
            setSelectedNodeId(target.id);
            setSelectedEdgeId(null);
          }
          return;
        }

        // 全局知识网络模式
        const [globalRes, relResult] = await Promise.all([
          api.getGraph(includeArchived, targetLimit),
          fetchRelationBuckets({
            topicId: selectedTopicId || undefined,
            from: timeRangeMs.from ?? undefined,
            to: timeRangeMs.to ?? undefined,
          }),
        ]);
        setRawGraph(globalRes);
        setRelationBuckets(relResult.buckets);
        setExpandedHopCount(0);
      } catch (e) {
        if (e instanceof ApiError && e.status === 404 && focusNodeId) {
          setRawGraph(null);
          setRelationBuckets(EMPTY_BUCKETS);
          setSelectedNodeId(null);
          setError('目标节点不存在或已被删除，无法定位局部知识网络。');
        } else {
          const anyErr = e as { message?: string };
          setError(
            anyErr?.message === 'Failed to fetch'
              ? '无法连接到本地服务，请检查服务是否正在运行。'
              : '知识网络加载失败，请重试。'
          );
        }
      } finally {
        setLoading(false);
        setLoadingMore(false);
      }
    },
    [
      fetchRelationBuckets,
      focusDepth,
      focusNodeId,
      graphLimit,
      includeArchived,
      selectedTopicId,
      timeRangeMs.from,
      timeRangeMs.to,
    ]
  );

  useEffect(() => {
    void loadGraphData();
  }, [loadGraphData]);

  // 融合后端图谱与三态语义关系，得到统一真实模型
  const brain = useMemo(
    () => mergeGraphWithRelations(rawGraph, relationBuckets),
    [rawGraph, relationBuckets]
  );

  // 多维度实时筛选 + 按需渲染策略计算
  const filteredView = useMemo(
    () =>
      applyBrainFilters(brain, {
        hiddenTypes,
        topicMemberIds,
        topicRelationNodeIds,
        timeRangeMs,
        hideOrphans,
        showPendingRelations,
        showRejectedRelations,
        onlyContradictions,
      }),
    [
      brain,
      hiddenTypes,
      hideOrphans,
      onlyContradictions,
      showPendingRelations,
      showRejectedRelations,
      timeRangeMs,
      topicMemberIds,
      topicRelationNodeIds,
    ]
  );

  const selectedNode = useMemo<BrainNode | null>(
    () => (selectedNodeId ? filteredView.nodes.find((n) => n.id === selectedNodeId) ?? null : null),
    [filteredView.nodes, selectedNodeId]
  );

  const selectedEdge = useMemo<BrainEdge | null>(
    () => (selectedEdgeId ? filteredView.edges.find((e) => e.id === selectedEdgeId) ?? null : null),
    [filteredView.edges, selectedEdgeId]
  );

  // 当选中念头节点时，只读拉取引用快照状态以提示被引用记录是否有修订变动
  useEffect(() => {
    if (!selectedNode || selectedNode.type !== 'capture' || !selectedNode.captureId) {
      setCaptureRefs(null);
      return;
    }
    let alive = true;
    void api
      .listCaptureReferences(selectedNode.captureId)
      .then((res) => {
        if (alive) setCaptureRefs(res);
      })
      .catch(() => {
        if (alive) setCaptureRefs(null);
      });
    return () => {
      alive = false;
    };
  }, [selectedNode?.id, selectedNode?.type, selectedNode?.captureId]);

  const scopeKey = useMemo(() => {
    const scope = focusNodeId
      ? `focus:${focusNodeId}:d${focusDepth}`
      : selectedTopicId
        ? `topic:${selectedTopicId}`
        : 'global';
    return buildGraphScopeKey(vaultId, scope);
  }, [vaultId, focusNodeId, focusDepth, selectedTopicId]);

  // URL 参数更新器
  const updateFocusParams = useCallback(
    (nextNodeId: string | null, nextDepth: 1 | 2 = focusDepth) => {
      const next = new URLSearchParams(searchParams);
      next.delete('focus');
      if (nextNodeId) {
        next.set('node', nextNodeId);
        next.set('depth', String(nextDepth));
        next.delete('topic');
      } else {
        next.delete('node');
        next.delete('depth');
      }
      setSearchParams(next, { replace: false });
    },
    [focusDepth, searchParams, setSearchParams]
  );

  const updateTopicParam = useCallback(
    (topicId: string) => {
      const next = new URLSearchParams(searchParams);
      next.delete('node');
      next.delete('focus');
      next.delete('depth');
      if (topicId) next.set('topic', topicId);
      else next.delete('topic');
      setSelectedNodeId(null);
      setSelectedEdgeId(null);
      setSearchParams(next, { replace: false });
    },
    [searchParams, setSearchParams]
  );

  const openNodeRecord = useCallback(
    (node: BrainNode) => {
      if (!node.href) return;
      const currentGraphUrl = `${location.pathname}${location.search}`;
      const baseHref = topicAwareHref(node.href, topicNav);
      if (!topicNav.fromTopic) {
        const [path, qs = ''] = baseHref.split('?');
        const p = new URLSearchParams(qs);
        if (!p.has('returnTo')) p.set('returnTo', currentGraphUrl);
        navigate(`${path}?${p.toString()}`);
        return;
      }
      navigate(baseHref);
    },
    [location.pathname, location.search, navigate, topicNav]
  );

  // 局部图按需递增展开（支持从 1/2 跳继续顺藤摸瓜到 3 跳及更深层）
  const handleExpandLocalFrontier = useCallback(
    async (nodeId: string) => {
      if (!rawGraph) return;
      setExpandingNodeId(nodeId);
      setRelationNotice(null);
      try {
        const [extraGraph, extraRel] = await Promise.all([
          nodeId.startsWith('resource:') || nodeId.startsWith('topic:') || nodeId.startsWith('plan:')
            ? Promise.resolve(null)
            : api.focusGraph(nodeId, includeArchived, 1).catch(() => null),
          fetchRelationBuckets({ node: nodeId }),
        ]);

        let addedNodes = 0;
        if (extraGraph) {
          const prevIds = new Set(rawGraph.nodes.map((n) => n.id));
          addedNodes = extraGraph.nodes.filter((n) => !prevIds.has(n.id)).length;
          setRawGraph((prev) => (prev ? mergeGraphResponses(prev, extraGraph) : extraGraph));
        }

        setRelationBuckets((prev) => {
          const mergeById = (a: KnowledgeRelation[], b: KnowledgeRelation[]) => {
            const m = new Map<string, KnowledgeRelation>();
            for (const x of a) m.set(x.id, x);
            for (const x of b) m.set(x.id, x);
            return [...m.values()];
          };
          const nodeMap = new Map(prev.nodes.map((n) => [n.ref, n]));
          for (const n of extraRel.buckets.nodes) {
            if (!nodeMap.has(n.ref)) nodeMap.set(n.ref, n);
          }
          return {
            confirmed: mergeById(prev.confirmed, extraRel.buckets.confirmed),
            pending: mergeById(prev.pending, extraRel.buckets.pending),
            rejected: mergeById(prev.rejected, extraRel.buckets.rejected),
            nodes: [...nodeMap.values()],
          };
        });

        setExpandedHopCount((c) => c + 1);
        pushRelationNotice(
          'ok',
          addedNodes > 0
            ? `已沿该节点继续展开 ${addedNodes} 个真实关联节点。`
            : '该节点周边暂无更多未加载的新关联节点。'
        );
      } catch (err) {
        pushRelationNotice('error', friendlyRelationError(err, '展开下一层关联失败，请重试。'));
      } finally {
        setExpandingNodeId(null);
      }
    },
    [fetchRelationBuckets, includeArchived, pushRelationNotice, rawGraph]
  );

  // 节点搜索（调用真实 /api/graph/search + 已加载外部资料节点客户端精确补充）
  const handleRunSearch = useCallback(async () => {
    const q = query.trim();
    if (!q) return;
    setSearching(true);
    try {
      const activeBackendTypes = (
        [...BACKEND_SEARCH_TYPES] as GraphNodeType[]
      ).filter((t) => !hiddenTypes.has(t));
      const res = await api.searchGraph(q, {
        archived: includeArchived,
        types: activeBackendTypes.length > 0 ? activeBackendTypes : undefined,
        limit: 50,
      });

      const results: GraphSearchHit[] = [...(res.results ?? [])];
      const existingIds = new Set(results.map((r) => r.node.id));
      const needle = q.toLowerCase();

      // 补充匹配已加载的外部资料 / 计划 / 主题节点（前端基于真实已加载数据，无伪造）
      for (const n of brain.nodes) {
        if (BACKEND_SEARCH_TYPES.has(n.type) || hiddenTypes.has(n.type) || existingIds.has(n.id)) {
          continue;
        }
        const hitTitle = n.label.toLowerCase().includes(needle);
        const hitDetail = n.detail.toLowerCase().includes(needle);
        if (hitTitle || hitDetail) {
          results.push({
            node: n,
            captureId: n.captureId ?? null,
            captureLabel: n.captureLabel ?? null,
            matchField: hitTitle ? 'resource.title' : 'resource.excerpt',
            snippet: (hitDetail ? n.detail : n.label).slice(0, 88),
            archived: n.archived,
          });
          existingIds.add(n.id);
        }
      }

      setHits(results);
      const visibleIds = new Set(filteredView.nodes.map((n) => n.id));
      const onCanvasIds = results.map((h) => h.node.id).filter((id) => visibleIds.has(id));
      setSearchHitIds(onCanvasIds);
      if (onCanvasIds.length > 0) {
        canvasRef.current?.focusSearchHits(onCanvasIds);
      }
    } catch {
      setHits([]);
      setSearchHitIds([]);
    } finally {
      setSearching(false);
    }
  }, [brain.nodes, filteredView.nodes, hiddenTypes, includeArchived, query]);

  const handleClearSearch = useCallback(() => {
    setQuery('');
    setHits(null);
    setSearchHitIds([]);
    canvasRef.current?.clearSearchHits();
  }, []);

  const handlePickSearchHit = useCallback(
    (hit: GraphSearchHit) => {
      const onCanvas = filteredView.nodes.some((n) => n.id === hit.node.id);
      if (onCanvas) {
        if (!desktop.rightPanelOpen) desktop.setRightPanelOpen(true);
        canvasRef.current?.focusNode(hit.node.id, true);
        return;
      }
      // 命中节点在当前全量图谱中但被筛选隐藏，或超出全局窗口：直接切入真实局部网络定位
      updateFocusParams(hit.node.id, 1);
    },
    [desktop, filteredView.nodes, updateFocusParams]
  );

  // 节点/连线选择处理：桌面端选中时自动展开右侧详情面板以便浏览溯源
  const handleSelectNode = useCallback(
    (node: BrainNode | null) => {
      setSelectedNodeId(node?.id ?? null);
      setSelectedEdgeId(null);
      if (node && !desktop.rightPanelOpen && window.innerWidth >= 901) {
        desktop.setRightPanelOpen(true);
      }
    },
    [desktop]
  );

  const handleSelectEdge = useCallback(
    (edge: BrainEdge | null) => {
      setSelectedEdgeId(edge?.id ?? null);
      setSelectedNodeId(null);
      if (edge && !desktop.rightPanelOpen && window.innerWidth >= 901) {
        desktop.setRightPanelOpen(true);
      }
    },
    [desktop]
  );

  // 关系操作：AI 建议确认 / 拒绝 / 修改 / 删除 / 手动创建 / 请求 AI 核查
  const handleConfirmRelation = useCallback(
    async (
      edge: BrainEdge,
      override?: { type?: 'related' | 'supports' | 'contradicts' | 'depends_on'; basis?: string }
    ) => {
      if (!edge.relationId || edge.revision === null) return;
      setRelationBusyId(edge.id);
      setRelationNotice(null);
      try {
        await api.updateKnowledgeRelation(edge.relationId, {
          revision: edge.revision,
          status: 'confirmed',
          ...(override?.type ? { type: override.type } : {}),
          ...(override?.basis ? { basis: override.basis } : {}),
        });
        pushRelationNotice('ok', '已确认该关联，现已作为正式关系进入知识网络。');
        await loadGraphData({ silent: true });
      } catch (err) {
        pushRelationNotice('error', friendlyRelationError(err, '确认关联失败，请重试。'));
      } finally {
        setRelationBusyId(null);
      }
    },
    [loadGraphData, pushRelationNotice]
  );

  const handleRejectRelation = useCallback(
    async (edge: BrainEdge) => {
      if (!edge.relationId || edge.revision === null) return;
      setRelationBusyId(edge.id);
      setRelationNotice(null);
      try {
        await api.updateKnowledgeRelation(edge.relationId, {
          revision: edge.revision,
          status: 'rejected',
        });
        pushRelationNotice('ok', '已拒绝该 AI 建议，它不会进入正式知识网络，原记录不受影响。');
        if (selectedEdgeId === edge.id && !showRejectedRelations) {
          setSelectedEdgeId(null);
        }
        await loadGraphData({ silent: true });
      } catch (err) {
        pushRelationNotice('error', friendlyRelationError(err, '拒绝建议失败，请重试。'));
      } finally {
        setRelationBusyId(null);
      }
    },
    [loadGraphData, pushRelationNotice, selectedEdgeId, showRejectedRelations]
  );

  const handleEditRelation = useCallback(
    async (
      edge: BrainEdge,
      patch: { type: 'related' | 'supports' | 'contradicts' | 'depends_on'; basis: string }
    ) => {
      if (!edge.relationId || edge.revision === null) return;
      setRelationBusyId(edge.id);
      setRelationNotice(null);
      try {
        await api.updateKnowledgeRelation(edge.relationId, {
          revision: edge.revision,
          type: patch.type,
          basis: patch.basis,
        });
        pushRelationNotice('ok', '已更新关系类型与建立原因。');
        await loadGraphData({ silent: true });
      } catch (err) {
        pushRelationNotice('error', friendlyRelationError(err, '更新关联失败，请重试。'));
      } finally {
        setRelationBusyId(null);
      }
    },
    [loadGraphData, pushRelationNotice]
  );

  const handleDeleteRelation = useCallback(
    async (edge: BrainEdge) => {
      if (!edge.relationId || edge.revision === null) return;
      setRelationBusyId(edge.id);
      setRelationNotice(null);
      try {
        await api.deleteKnowledgeRelation(edge.relationId, edge.revision);
        setSelectedEdgeId(null);
        pushRelationNotice('ok', '已解除该语义关联，相关记录正文保持完整。');
        await loadGraphData({ silent: true });
      } catch (err) {
        pushRelationNotice('error', friendlyRelationError(err, '解除关联失败，请重试。'));
      } finally {
        setRelationBusyId(null);
      }
    },
    [loadGraphData, pushRelationNotice]
  );

  const handleCreateRelation = useCallback(
    async (input: {
      sourceRef: string;
      targetRef: string;
      type: 'related' | 'supports' | 'contradicts' | 'depends_on';
      basis: string;
    }): Promise<boolean> => {
      setRelationNotice(null);
      try {
        const res = await api.createKnowledgeRelation(input);
        pushRelationNotice('ok', '已建立正式语义关联并同步到知识网络。');
        await loadGraphData({ silent: true });
        if (res.relation?.id) {
          setSelectedEdgeId(`rel:${res.relation.id}`);
          setSelectedNodeId(null);
        }
        return true;
      } catch (err) {
        pushRelationNotice('error', friendlyRelationError(err, '建立关联失败，请重试。'));
        return false;
      }
    },
    [loadGraphData, pushRelationNotice]
  );

  const handleAskAiSuggestRelation = useCallback(
    async (input: { sourceRef: string; targetRef: string }) => {
      setAiSuggestBusy(true);
      setRelationNotice(null);
      try {
        const res = await api.suggestKnowledgeRelation(input);
        if (!res.relation) {
          pushRelationNotice(
            'warn',
            'AI 核查了两条记录的原文，目前不足以确立明确语义关系，未生成建议。'
          );
          return;
        }
        if (!showPendingRelations) setShowPendingRelations(true);
        pushRelationNotice('ok', 'AI 已生成待确认的关联建议，请在右侧审阅并决定确认或拒绝。');
        await loadGraphData({ silent: true });
        setSelectedEdgeId(`rel:${res.relation.id}`);
        setSelectedNodeId(null);
      } catch (err) {
        pushRelationNotice('error', friendlyRelationError(err, 'AI 关系核查失败，请稍后重试。'));
      } finally {
        setAiSuggestBusy(false);
      }
    },
    [loadGraphData, pushRelationNotice, setShowPendingRelations, showPendingRelations]
  );

  const handleExpandGraphLimit = useCallback(
    (nextLimit: number) => {
      setGraphLimit(nextLimit);
      void loadGraphData({ silent: true, limitOverride: nextLimit });
    },
    [loadGraphData]
  );

  const toggleType = useCallback((t: GraphNodeType) => {
    setHiddenTypes((prev) => {
      const next = new Set(prev);
      if (next.has(t)) next.delete(t);
      else next.add(t);
      return next;
    });
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
  }, []);

  const soloType = useCallback((t: GraphNodeType) => {
    const allTypes: GraphNodeType[] = ['capture', 'experience', 'attempt', 'resource', 'research', 'review', 'schedule', 'topic', 'plan'];
    setHiddenTypes(new Set(allTypes.filter((x) => x !== t)));
    setSelectedNodeId(null);
    setSelectedEdgeId(null);
  }, []);

  const hasActiveFilters =
    hiddenTypes.size > 0 ||
    Boolean(selectedTopicId) ||
    timeFilter.preset !== 'all' ||
    hideOrphans ||
    onlyContradictions;

  const resetAllFilters = useCallback(() => {
    setHiddenTypes(new Set());
    setTimeFilter({ preset: 'all', fromDate: '', toDate: '' });
    setHideOrphans(false);
    setOnlyContradictions(false);
    if (selectedTopicId) updateTopicParam('');
  }, [selectedTopicId, setHideOrphans, setOnlyContradictions, updateTopicParam]);

  const activeTopic = useMemo(() => topicsList.find((t) => t.id === selectedTopicId) ?? null, [selectedTopicId, topicsList]);
  const advancedActiveCount = Number(showRejectedRelations) + Number(hideOrphans) + Number(includeArchived);
  const showLeftSlot = !isDesktop || leftPanelOpen;
  const pal = getBrainPalette(theme);
  const hasRealData = brain.nodes.length > 0;
  const isEmptyAfterFilter = hasRealData && filteredView.nodes.length === 0;

  return (
    <V2Shell
      leftTitle="探索与筛选"
      leftCount={filteredView.nodes.length}
      mobileLeftLabel="筛选与搜索"
      mobileTopRight={<Button onClick={() => canvasRef.current?.fitAll()}>适应全景</Button>}
      left={
        showLeftSlot ? (
          <div className={styles.filterPanelWrap} data-advanced-open={advancedFiltersOpen ? 'true' : 'false'}>
            <div className={styles.filterPanelBar}>
              <button
                type="button"
                className={`${styles.filterBarBtn} ${advancedFiltersOpen || advancedActiveCount > 0 ? styles.filterBarBtnActive : ''}`}
                aria-expanded={advancedFiltersOpen}
                onClick={() => setAdvancedFiltersOpen((v) => !v)}
                data-testid="graph-advanced-filters-toggle"
                title="展开或收起已拒绝关系、孤立节点与已归档筛选开关"
              >
                <span className={styles.filterBarCaret} aria-hidden="true">{advancedFiltersOpen ? '▾' : '▸'}</span>
                <span>高级筛选</span>
                {advancedActiveCount > 0 && <span className={styles.filterBarBadge}>{advancedActiveCount}</span>}
              </button>
              {isDesktop && (
                <button
                  type="button"
                  className={styles.filterBarBtn}
                  onClick={() => setLeftPanelOpen(false)}
                  title="收起筛选栏，为星图画布留出更多空间"
                >
                  收起栏
                </button>
              )}
            </div>
            <GraphFilterPanel
              theme={theme}
              query={query}
              searching={searching}
              hits={hits}
              onQueryChange={setQuery}
              onRunSearch={() => void handleRunSearch()}
              onClearSearch={handleClearSearch}
              onPickSearchHit={handlePickSearchHit}
              focusNodeId={focusNodeId}
              focusDepth={focusDepth}
              selectedNode={selectedNode}
              exploreDepth={exploreDepth}
              onExploreDepthChange={setExploreDepth}
              onSwitchGlobal={() => { if (selectedTopicId) updateTopicParam(''); if (focusNodeId) updateFocusParams(null); }}
              onSwitchLocal={() => {
                if (selectedNode && !focusNodeId) updateFocusParams(selectedNode.id, 1);
                else if (!selectedTopicId && topicsList[0]) updateTopicParam(topicsList[0].id);
              }}
              topicsList={topicsList}
              selectedTopicId={selectedTopicId}
              onSelectTopic={updateTopicParam}
              timeFilter={timeFilter}
              onTimeFilterChange={setTimeFilter}
              hiddenTypes={hiddenTypes}
              typeCounts={filteredView.typeCounts}
              onToggleType={toggleType}
              onSoloType={soloType}
              onResetTypes={() => { setHiddenTypes(new Set()); setSelectedNodeId(null); }}
              includeArchived={includeArchived}
              onIncludeArchivedChange={setIncludeArchived}
              hideOrphans={hideOrphans}
              onHideOrphansChange={setHideOrphans}
              showPendingRelations={showPendingRelations}
              onShowPendingChange={setShowPendingRelations}
              pendingCount={brain.pendingRelations.length}
              onlyContradictions={onlyContradictions}
              onOnlyContradictionsChange={setOnlyContradictions}
              contradictionCount={brain.contradictionEdges.length}
              showRejectedRelations={showRejectedRelations}
              onShowRejectedChange={setShowRejectedRelations}
              rejectedCount={brain.rejectedRelations.length}
              hasActiveFilters={hasActiveFilters}
              onResetAllFilters={resetAllFilters}
            />
          </div>
        ) : undefined
      }
      rightTitle={
        selectedEdge
          ? '关系溯源'
          : selectedNode
            ? (selectedNode.type === 'attempt' ? '行动' : NODE_TYPE_LABEL[selectedNode.type])
            : '知识大脑概览'
      }
      right={
        <GraphInspectorPanel
          theme={theme}
          brain={brain}
          view={filteredView}
          layout={layout}
          onLayoutChange={setLayout}
          onFitAll={() => canvasRef.current?.fitAll()}
          onResetLayout={() => canvasRef.current?.resetSavedLayout()}
          savedAt={savedAt}
          graphLimit={graphLimit}
          onExpandGraphLimit={handleExpandGraphLimit}
          loadingMore={loadingMore}
          focusNodeId={focusNodeId}
          focusDepth={focusDepth}
          selectedNode={selectedNode}
          selectedEdge={selectedEdge}
          exploreDepth={exploreDepth}
          onExploreDepthChange={setExploreDepth}
          captureRefs={captureRefs}
          expandingNodeId={expandingNodeId}
          onOpenRecord={openNodeRecord}
          onOpenExternal={(url) => void desktop.openExternal(url)}
          onFocusLocalNode={(id, d) => updateFocusParams(id, d)}
          onExpandLocalFrontier={(id) => void handleExpandLocalFrontier(id)}
          onJumpToNode={(id) => {
            if (filteredView.nodes.some((n) => n.id === id)) {
              canvasRef.current?.focusNode(id, true);
            } else {
              updateFocusParams(id, 1);
            }
          }}
          onJumpToEdge={(edgeId) => {
            if (!filteredView.edges.some((e) => e.id === edgeId)) {
              const target = brain.edges.find((e) => e.id === edgeId);
              if (target?.status === 'pending' && !showPendingRelations) {
                setShowPendingRelations(true);
              }
              if (target?.status === 'rejected' && !showRejectedRelations) {
                setShowRejectedRelations(true);
              }
            }
            window.setTimeout(() => canvasRef.current?.focusEdge(edgeId), 40);
          }}
          relationBusyId={relationBusyId}
          relationNotice={relationNotice}
          onConfirmRelation={handleConfirmRelation}
          onRejectRelation={handleRejectRelation}
          onEditRelation={handleEditRelation}
          onDeleteRelation={handleDeleteRelation}
          onCreateRelation={handleCreateRelation}
          onAskAiSuggestRelation={handleAskAiSuggestRelation}
          aiSuggestBusy={aiSuggestBusy}
          aiReady={aiReady}
          showRejectedRelations={showRejectedRelations}
          onToggleShowRejected={setShowRejectedRelations}
        />
      }
      statusLeft={
        loading
          ? '正在加载真实知识网络…'
          : `${
              focusNodeId
                ? `局部网络（${focusDepth} 跳${expandedHopCount > 0 ? ` + 延展 ${expandedHopCount} 次` : ''}） · `
                : activeTopic
                  ? `主题「${activeTopic.name}」 · `
                  : '全局网络 · '
            }${filteredView.nodes.length} 节点 · ${filteredView.edges.length} 连线${
              brain.pendingRelations.length > 0
                ? ` · ${brain.pendingRelations.length} 待审建议`
                : ''
            }${
              brain.contradictionEdges.length > 0
                ? ` · ${brain.contradictionEdges.length} 处矛盾`
                : ''
            }${brain.rawMeta?.truncated ? ' · 已按窗口截断' : ''}`
      }
      statusRight={
        <span>
          {LAYOUT_LABEL[layout]} · {zoomPct}%
          {filteredView.largeGraphMode ? ' · 按需降载' : ''}
        </span>
      }
    >
      <div className={styles.stageRoot} data-fixed-stage="true">
        {/* 局部聚焦 / 主题过滤 / 返回路径上下文条 */}
        {(focusNodeId || activeTopic || returnTo) && (
          <div className={styles.focusBar} data-testid="graph-focus-bar">
            <div className={styles.focusMain}>
              {returnTo && (
                <Link className={styles.returnLink} to={returnTo} data-testid="graph-return-link">
                  ← {topicNav.fromTopic ? '返回主题' : describeReturnTarget(returnTo)}
                </Link>
              )}
              {focusNodeId && (
                <span className={styles.focusLabel}>
                  局部网络：
                  <strong>
                    {brain.nodes.find((n) => n.id === focusNodeId)?.label ?? focusNodeId}
                  </strong>
                </span>
              )}
              {!focusNodeId && activeTopic && (
                <span className={styles.focusLabel}>
                  主题子网：<strong>{activeTopic.name}</strong>
                </span>
              )}
            </div>
            <div className={styles.focusActions}>
              {focusNodeId && (
                <>
                  <Segment
                    ariaLabel="局部网络跳数"
                    items={[
                      { value: '1', label: '1 跳' },
                      { value: '2', label: '2 跳' },
                    ]}
                    value={String(focusDepth)}
                    onChange={(v) => updateFocusParams(focusNodeId, v === '2' ? 2 : 1)}
                  />
                  <Button onClick={() => updateFocusParams(null)}>切回全局</Button>
                </>
              )}
              {!focusNodeId && activeTopic && (
                <Button onClick={() => updateTopicParam('')}>切回全局</Button>
              )}
            </div>
          </div>
        )}

        {focusNotice && <div className={styles.topNotice}>{focusNotice}</div>}

        {loading && (
          <div className={styles.stateCenter}>
            <Spinner />
            <span className={styles.stateSub}>正在读取真实知识记录与关联…</span>
          </div>
        )}

        {!loading && error && (
          <div className={styles.stateCenter}>
            <p className={styles.stateHeadline}>{error}</p>
            <div className={styles.actionRow}>
              <Button variant="primary" onClick={() => void loadGraphData()}>
                重试加载
              </Button>
              {focusNodeId && (
                <Button onClick={() => updateFocusParams(null)}>返回全局知识网络</Button>
              )}
            </div>
          </div>
        )}

        {/* 自然空状态：没有真实记录时不填充虚假图谱 */}
        {!loading && !error && !hasRealData && (
          <div className={styles.emptyBrain} data-testid="graph-empty">
            <div className={styles.emptyGlyph} aria-hidden="true">
              <span className={styles.emptyDotA} />
              <span className={styles.emptyDotB} />
              <span className={styles.emptyDotC} />
            </div>
            <h2 className={styles.emptyTitle}>你的个人知识大脑还是一片安静的留白</h2>
            <p className={styles.emptyBody}>
              拾念不会用虚假示例填充你的思维空间。当你写下第一条念头、行动、资料或经验，并建立真实关联后，细小的知识节点就会在这里自然生长与聚拢。
            </p>
            <div className={styles.actionRow}>
              <Link to="/" className={styles.emptyPrimaryLink}>
                去「今天」记下第一条念头
              </Link>
              {!includeArchived && (
                <Button onClick={() => setIncludeArchived(true)}>检查已归档记录</Button>
              )}
            </div>
          </div>
        )}

        {/* 筛选后无匹配的自然空态 */}
        {!loading && !error && isEmptyAfterFilter && (
          <div className={styles.emptyBrain}>
            <h2 className={styles.emptyTitle}>当前筛选条件下没有可见节点</h2>
            <p className={styles.emptyBody}>
              当前工作空间共有 {brain.nodes.length} 个真实知识节点，但被当前的主题、时间范围、类型或冲突筛选过滤掉了。
            </p>
            <div className={styles.actionRow}>
              <Button variant="primary" onClick={resetAllFilters}>
                重置筛选条件
              </Button>
            </div>
          </div>
        )}

        {/* Cytoscape 神经元式知识大脑主画布 */}
        {!loading && !error && filteredView.nodes.length > 0 && (
          <GraphCanvas
            ref={canvasRef}
            view={filteredView}
            theme={theme}
            layout={layout}
            graphPrefs={graphPrefs}
            scopeKey={scopeKey}
            focusNodeId={focusNodeId}
            selectedNodeId={selectedNodeId}
            selectedEdgeId={selectedEdgeId}
            exploreDepth={exploreDepth}
            searchHitIds={searchHitIds}
            onSelectNode={handleSelectNode}
            onSelectEdge={handleSelectEdge}
            onOpenNode={openNodeRecord}
            onViewportSaved={setSavedAt}
            onZoomChange={setZoomPct}
            rightPanelOpen={desktop.rightPanelOpen}
            onToggleRightPanel={desktop.toggleRightPanel}
            leftPanelOpen={leftPanelOpen}
            onToggleLeftPanel={isDesktop ? () => setLeftPanelOpen((v) => !v) : undefined}
            inspectorTitle={selectedEdge ? '关系溯源' : selectedNode ? '节点详情' : '大脑概览'}
          />
        )}

        {/* 移动端选中节点快捷底条 */}
        {selectedNode && (
          <div className={styles.mobileNodeBar} data-testid="graph-mobile-node-bar">
            <div className={styles.mobileNodeHead}>
              <span className={styles.mobileNodeBadge}>
                <span
                  className={styles.typeDot}
                  style={{ backgroundColor: pal.types[selectedNode.type] }}
                />
                {selectedNode.type === 'attempt' ? '行动' : NODE_TYPE_LABEL[selectedNode.type]}
              </span>
              <span className={styles.mobileNodeTitle}>{selectedNode.label}</span>
              <button
                type="button"
                className={styles.mobileNodeDismiss}
                aria-label="取消选中节点"
                onClick={() => setSelectedNodeId(null)}
              >
                ✕
              </button>
            </div>
            <div className={styles.mobileNodeActions}>
              {selectedNode.href && (
                <Button
                  variant="primary"
                  onClick={() => openNodeRecord(selectedNode)}
                  data-testid="graph-mobile-open-record"
                >
                  打开原记录
                </Button>
              )}
              {focusNodeId !== selectedNode.id ? (
                <Button onClick={() => updateFocusParams(selectedNode.id, 1)}>看局部网络</Button>
              ) : (
                <Button onClick={() => updateFocusParams(null)}>切回全局</Button>
              )}
            </div>
          </div>
        )}
      </div>
    </V2Shell>
  );
}
