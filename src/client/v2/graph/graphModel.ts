/**
 * 拾念 · 个人知识大脑纯函数数据融合、多维度筛选与多层关联分析模型
 * 铁律：
 *  - 严格基于后端返回的真实记录与关系构建节点和边；
 *  - 严禁随机创建任何知识节点或虚拟关联；
 *  - 不将主题成员归属强行伪造成图谱连线。
 */
import type cytoscape from 'cytoscape';
import type {
  GraphLink,
  GraphNode,
  GraphNodeType,
  GraphResponse,
  KnowledgeRelation,
} from '../../types';
import type { GraphLayoutMode } from '../desktop/graphPrefs';
import { SEMANTIC_LABEL } from './palette';
import type {
  BrainEdge,
  BrainFilterState,
  BrainGraphData,
  BrainNode,
  BrainSemanticType,
  FilteredBrainView,
  HopNeighborEntry,
  MultiHopExploration,
  RawRelationBuckets,
  TimeRangeFilter,
} from './types';

export const LARGE_GRAPH_NODE_THRESHOLD = 150;
export const LARGE_GRAPH_EDGE_THRESHOLD = 280;

export function mapRefToNodeType(ref: string): GraphNodeType {
  const prefix = ref.split(':')[0];
  if (prefix === 'experience') return 'experience';
  if (prefix === 'attempt') return 'attempt';
  if (prefix === 'resource') return 'resource';
  if (prefix === 'research') return 'research';
  if (prefix === 'review') return 'review';
  if (prefix === 'schedule') return 'schedule';
  if (prefix === 'topic') return 'topic';
  if (prefix === 'plan') return 'plan';
  return 'capture';
}

export function defaultHrefForRef(ref: string): string {
  const [prefix, id = ''] = ref.split(':');
  if (!id) return '/';
  if (prefix === 'capture') return `/capture/${id}`;
  if (prefix === 'experience') return `/experience/${id}`;
  if (prefix === 'attempt') return `/attempt/${id}`;
  if (prefix === 'resource') return `/resource/${id}`;
  if (prefix === 'research') return `/research/${id}`;
  if (prefix === 'review') return `/review/${id}`;
  if (prefix === 'topic') return `/topics/${id}`;
  if (prefix === 'plan') return `/plans/${id}`;
  if (prefix === 'schedule') return '/schedule';
  return '/';
}

/** 仅支持 knowledge_relations 后端 nodeRef 规范的 6 种节点类型可手动/AI 建立语义关联 */
export function supportsKnowledgeRelation(nodeId: string): boolean {
  return /^(capture|experience|attempt|topic|plan|resource):[a-zA-Z0-9_-]+$/.test(nodeId);
}

function semanticFromGraphLink(link: GraphLink): BrainSemanticType {
  if (link.type === 'related') {
    if (link.label === '支持') return 'supports';
    if (link.label === '矛盾') return 'contradicts';
    if (link.label === '依赖') return 'depends_on';
    if (link.label === '手动关联') return 'manual_link';
    return 'related';
  }
  return link.type;
}

function semanticFromRelationType(type: string, relationId: string): BrainSemanticType {
  if (relationId.startsWith('capture_link:')) return 'manual_link';
  if (type === 'supports') return 'supports';
  if (type === 'contradicts') return 'contradicts';
  if (type === 'depends_on') return 'depends_on';
  if (type === 'contains') return 'contains';
  if (type === 'references') return 'references';
  if (type === 'evidence') return 'evidence';
  return 'related';
}

function linkTypeFromSemantic(semantic: BrainSemanticType): GraphLink['type'] {
  if (semantic === 'contains') return 'contains';
  if (semantic === 'references') return 'references';
  if (semantic === 'evidence') return 'evidence';
  if (semantic === 'researches') return 'researches';
  if (semantic === 'adopted') return 'adopted';
  if (semantic === 'scheduled') return 'scheduled';
  if (semantic === 'reviews') return 'reviews';
  if (semantic === 'used') return 'used';
  if (semantic === 'context') return 'context';
  return 'related';
}

function defaultSystemBasis(link: GraphLink): string {
  switch (link.type) {
    case 'contains':
      return '该实践记录归属于源念头，由业务记录结构直接投影。';
    case 'researches':
      return '围绕源念头发起的深度研究记录，由业务结构直接投影。';
    case 'adopted':
      return '从研究结果中主动采用并转化为可执行实践。';
    case 'scheduled':
      return '为该实践安排的具体日程时间段。';
    case 'reviews':
      return '该阶段回顾在生成时明确引用了这条原始记录作为来源。';
    case 'evidence':
      return '该经验总结显式依据这条原始记录整理形成。';
    case 'used':
      return '此次实践记录中参考并复用了这条历史经验。';
    case 'context':
      return '该经验记录所关联的上下文来源念头。';
    case 'references':
      return '用户在实践记录中显式引用了这条旧实践结果。';
    case 'related':
      return link.label === '手动关联'
        ? '用户在念头详情中手动建立的原始关联。'
        : `已确认的语义知识关系（${link.label || '知识关联'}）。`;
    default:
      return link.label || '已记录的业务关系。';
  }
}

function defaultOriginForGraphLink(link: GraphLink): 'user' | 'system' {
  if (link.type === 'references' || link.type === 'evidence' || link.type === 'used') {
    return 'user';
  }
  if (link.type === 'related' && link.label === '手动关联') {
    return 'user';
  }
  return 'system';
}

/**
 * 将后端 /api/graph（或 /api/graph/focus）与 /api/knowledge-relations 三态数据精确融合。
 * 保证无重复边、完整保留来源 origin 与建立原因 basis、不凭空造点。
 */
export function mergeGraphWithRelations(
  graph: GraphResponse | null,
  buckets: RawRelationBuckets
): BrainGraphData {
  const nodeMap = new Map<string, BrainNode>();

  const upsertBaseNode = (n: GraphNode, fromRelationEndpoint = false) => {
    if (nodeMap.has(n.id)) return;
    nodeMap.set(n.id, {
      ...n,
      fromRelationEndpoint,
      contentWithheld: n.type === 'review' && n.origin === 'content_withheld',
      contradictionCount: 0,
      pendingSuggestionCount: 0,
      rejectedRelationCount: 0,
    });
  };

  for (const n of graph?.nodes ?? []) {
    upsertBaseNode(n, false);
  }

  // 所有参与语义关系的真实端点（过滤掉 topic_member 系统归属，保持主题不虚增连线）
  const relevantRelations: KnowledgeRelation[] = [
    ...buckets.confirmed,
    ...buckets.pending,
    ...buckets.rejected,
  ].filter((r) => !r.id.startsWith('topic_member:'));

  // 为来自 knowledge-relations 的额外真实端点（如 resource / plan / topic）记录最早关系时间
  const endpointTime = new Map<string, number>();
  for (const rel of relevantRelations) {
    const prevS = endpointTime.get(rel.sourceRef);
    if (prevS === undefined || rel.createdAt < prevS) endpointTime.set(rel.sourceRef, rel.createdAt);
    const prevT = endpointTime.get(rel.targetRef);
    if (prevT === undefined || rel.createdAt < prevT) endpointTime.set(rel.targetRef, rel.createdAt);
  }

  const refById = new Map(buckets.nodes.map((n) => [n.ref, n]));

  // 只补充当前确实有真实关系引用的缺失端点（比如外部资料 resource:* 或计划 plan:*）
  const referencedExtraRefs = new Set<string>();
  for (const rel of relevantRelations) {
    const touchesExisting = nodeMap.has(rel.sourceRef) || nodeMap.has(rel.targetRef);
    const isResourceOrSemantic =
      !rel.id.includes(':') ||
      rel.sourceRef.startsWith('resource:') ||
      rel.targetRef.startsWith('resource:');
    if (touchesExisting || isResourceOrSemantic) {
      if (!nodeMap.has(rel.sourceRef) && refById.has(rel.sourceRef)) {
        referencedExtraRefs.add(rel.sourceRef);
      }
      if (!nodeMap.has(rel.targetRef) && refById.has(rel.targetRef)) {
        referencedExtraRefs.add(rel.targetRef);
      }
    }
  }

  for (const ref of referencedExtraRefs) {
    const info = refById.get(ref);
    if (!info) continue;
    const type = mapRefToNodeType(ref);
    upsertBaseNode(
      {
        id: ref,
        type,
        label: info.title || ref,
        detail: info.excerpt || '',
        createdAt: endpointTime.get(ref) ?? 0,
        state: null,
        archived: false,
        href: info.href || defaultHrefForRef(ref),
        degree: 0,
      },
      true
    );
  }

  // 建立已确认关系索引，方便将 /api/graph 的边对齐到 knowledge_relations 的 origin / basis / revision
  const confirmedByTriple = new Map<string, KnowledgeRelation[]>();
  const pushIndex = (key: string, rel: KnowledgeRelation) => {
    const arr = confirmedByTriple.get(key) ?? [];
    arr.push(rel);
    confirmedByTriple.set(key, arr);
  };
  for (const rel of buckets.confirmed) {
    if (rel.id.startsWith('topic_member:')) continue;
    const sem = semanticFromRelationType(rel.type, rel.id);
    pushIndex(`${rel.sourceRef}|${rel.targetRef}|${sem}`, rel);
  }

  const edges: BrainEdge[] = [];
  const consumedRelationIds = new Set<string>();
  const edgeDedupKeys = new Set<string>();

  const pushEdge = (edge: BrainEdge) => {
    if (!nodeMap.has(edge.source) || !nodeMap.has(edge.target)) return;
    const dedupKey = `${edge.status}|${edge.semanticType}|${edge.source}|${edge.target}`;
    if (edgeDedupKeys.has(dedupKey)) return;
    edgeDedupKeys.add(dedupKey);
    edges.push(edge);
  };

  for (const gl of graph?.links ?? []) {
    const semanticType = semanticFromGraphLink(gl);
    const candidates = confirmedByTriple.get(`${gl.source}|${gl.target}|${semanticType}`) ?? [];
    const matched = candidates.find((c) => !consumedRelationIds.has(c.id)) ?? null;
    if (matched) consumedRelationIds.add(matched.id);

    const mutable = matched ? !matched.id.includes(':') : false;
    pushEdge({
      id: matched ? `rel:${matched.id}` : gl.id,
      source: gl.source,
      target: gl.target,
      linkType: gl.type,
      semanticType,
      shortLabel: SEMANTIC_LABEL[semanticType] ?? gl.label,
      origin: matched ? matched.origin : defaultOriginForGraphLink(gl),
      basis: matched?.basis?.trim() || defaultSystemBasis(gl),
      status: 'confirmed',
      relationId: matched ? matched.id : null,
      revision: matched ? matched.revision : null,
      createdAt: matched ? matched.createdAt : null,
      updatedAt: matched ? matched.updatedAt : null,
      mutable,
      isContradiction: semanticType === 'contradicts',
      isInvalidated: false,
    });
  }

  // 合并尚未覆盖的真实关系（pending AI 建议、rejected 失效关系、以及涉及 resource/topic/plan 的 confirmed 语义边）
  for (const rel of relevantRelations) {
    if (consumedRelationIds.has(rel.id)) continue;
    if (!nodeMap.has(rel.sourceRef) || !nodeMap.has(rel.targetRef)) continue;
    const semanticType = semanticFromRelationType(rel.type, rel.id);
    const mutable = !rel.id.includes(':');
    pushEdge({
      id: `rel:${rel.id}`,
      source: rel.sourceRef,
      target: rel.targetRef,
      linkType: linkTypeFromSemantic(semanticType),
      semanticType,
      shortLabel: SEMANTIC_LABEL[semanticType] ?? rel.type,
      origin: rel.origin,
      basis: rel.basis?.trim() || '未填写关系说明',
      status: rel.status,
      relationId: rel.id,
      revision: rel.revision,
      createdAt: rel.createdAt,
      updatedAt: rel.updatedAt,
      mutable,
      isContradiction: semanticType === 'contradicts',
      isInvalidated: rel.status === 'rejected',
    });
  }

  // 重算度与冲突/待确认/失效计数
  for (const n of nodeMap.values()) {
    n.degree = 0;
    n.contradictionCount = 0;
    n.pendingSuggestionCount = 0;
    n.rejectedRelationCount = 0;
  }
  for (const e of edges) {
    const s = nodeMap.get(e.source);
    const t = nodeMap.get(e.target);
    if (e.status === 'confirmed') {
      if (s) s.degree += 1;
      if (t) t.degree += 1;
    }
    if (e.isContradiction && e.status !== 'rejected') {
      if (s) s.contradictionCount += 1;
      if (t) t.contradictionCount += 1;
    }
    if (e.status === 'pending') {
      if (s) s.pendingSuggestionCount += 1;
      if (t) t.pendingSuggestionCount += 1;
    }
    if (e.status === 'rejected') {
      if (s) s.rejectedRelationCount += 1;
      if (t) t.rejectedRelationCount += 1;
    }
  }

  const pendingRelations = edges.filter((e) => e.status === 'pending');
  const contradictionEdges = edges.filter((e) => e.isContradiction && e.status !== 'rejected');
  const rejectedRelations = edges.filter((e) => e.status === 'rejected');

  return {
    nodes: [...nodeMap.values()],
    edges,
    pendingRelations,
    contradictionEdges,
    rejectedRelations,
    rawMeta: graph?.meta,
    rawStats: graph?.stats,
  };
}

/** 将预设或自定义日期范围转为毫秒区间 [from, to] */
export function resolveTimeRangeMs(filter: TimeRangeFilter): { from: number | null; to: number | null } {
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  if (filter.preset === 'all') return { from: null, to: null };
  if (filter.preset === '7d') return { from: now - 7 * DAY, to: now };
  if (filter.preset === '30d') return { from: now - 30 * DAY, to: now };
  if (filter.preset === '90d') return { from: now - 90 * DAY, to: now };
  if (filter.preset === 'year') {
    const d = new Date(now);
    const jan1 = new Date(d.getFullYear(), 0, 1, 0, 0, 0, 0).getTime();
    return { from: jan1, to: now };
  }
  const parseStart = (iso: string): number | null => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  };
  const parseEnd = (iso: string): number | null => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
    const [y, m, d] = iso.split('-').map(Number);
    return new Date(y, m - 1, d, 23, 59, 59, 999).getTime();
  };
  const from = parseStart(filter.fromDate);
  const to = parseEnd(filter.toDate);
  if (from !== null && to !== null && from > to) {
    return { from: to, to: from };
  }
  return { from, to };
}

/** 按类型、主题、时间范围、关系状态与孤立点开关筛选可见子图 */
export function applyBrainFilters(
  brain: BrainGraphData,
  filter: BrainFilterState
): FilteredBrainView {
  const typeCounts: Record<GraphNodeType, number> = {
    capture: 0,
    experience: 0,
    attempt: 0,
    resource: 0,
    research: 0,
    review: 0,
    schedule: 0,
    topic: 0,
    plan: 0,
  };
  for (const n of brain.nodes) {
    typeCounts[n.type] = (typeCounts[n.type] ?? 0) + 1;
  }

  // 1) 按关系状态开关过滤候选边
  let candidateEdges = brain.edges.filter((e) => {
    if (e.status === 'pending' && !filter.showPendingRelations) return false;
    if (e.status === 'rejected' && !filter.showRejectedRelations) return false;
    if (filter.onlyContradictions && !e.isContradiction) return false;
    return true;
  });

  // 2) 按节点类型过滤
  let candidateNodes = brain.nodes.filter((n) => !filter.hiddenTypes.has(n.type));

  // 3) 按主题成员 + 后端主题关系集合过滤（不虚构任何边）
  if (filter.topicMemberIds !== null) {
    const matchedCore = new Set<string>();
    for (const n of candidateNodes) {
      const bare = n.id.includes(':') ? n.id.split(':')[1] : n.id;
      if (
        filter.topicMemberIds.has(n.id) ||
        filter.topicMemberIds.has(bare) ||
        filter.topicRelationNodeIds?.has(n.id)
      ) {
        matchedCore.add(n.id);
      }
    }
    const expanded = new Set<string>(matchedCore);
    for (const e of candidateEdges) {
      if (matchedCore.has(e.source)) expanded.add(e.target);
      if (matchedCore.has(e.target)) expanded.add(e.source);
    }
    candidateNodes = candidateNodes.filter((n) => expanded.has(n.id));
  }

  // 4) 按时间范围过滤
  const { from, to } = filter.timeRangeMs;
  if (from !== null || to !== null) {
    candidateNodes = candidateNodes.filter((n) => {
      const ts = n.startsAt ?? n.createdAt;
      // 来自关系端点且缺少自身创建时间的资料节点：若有落入时间范围的关系则保留
      if (!ts || ts <= 0) return true;
      if (from !== null && ts < from) return false;
      if (to !== null && ts > to) return false;
      return true;
    });
  }

  // 5) 仅看矛盾知识模式：只保留参与矛盾关系的节点
  if (filter.onlyContradictions) {
    const contradictionNodeIds = new Set<string>();
    for (const e of candidateEdges) {
      if (e.isContradiction) {
        contradictionNodeIds.add(e.source);
        contradictionNodeIds.add(e.target);
      }
    }
    candidateNodes = candidateNodes.filter((n) => contradictionNodeIds.has(n.id));
  }

  let visibleIdSet = new Set(candidateNodes.map((n) => n.id));
  candidateEdges = candidateEdges.filter(
    (e) => visibleIdSet.has(e.source) && visibleIdSet.has(e.target)
  );

  // 6) 隐藏孤立节点（无任何当前可见连线）
  if (filter.hideOrphans) {
    const connected = new Set<string>();
    for (const e of candidateEdges) {
      connected.add(e.source);
      connected.add(e.target);
    }
    candidateNodes = candidateNodes.filter((n) => connected.has(n.id));
    visibleIdSet = new Set(candidateNodes.map((n) => n.id));
    candidateEdges = candidateEdges.filter(
      (e) => visibleIdSet.has(e.source) && visibleIdSet.has(e.target)
    );
  }

  const visibleDegree = new Map<string, number>();
  for (const n of candidateNodes) visibleDegree.set(n.id, 0);
  for (const e of candidateEdges) {
    visibleDegree.set(e.source, (visibleDegree.get(e.source) ?? 0) + 1);
    visibleDegree.set(e.target, (visibleDegree.get(e.target) ?? 0) + 1);
  }

  const largeGraphMode =
    candidateNodes.length >= LARGE_GRAPH_NODE_THRESHOLD ||
    candidateEdges.length >= LARGE_GRAPH_EDGE_THRESHOLD;
  const viewportLabelBudget = largeGraphMode ? 32 : 80;

  return {
    nodes: candidateNodes,
    edges: candidateEdges,
    visibleDegree,
    largeGraphMode,
    viewportLabelBudget,
    typeCounts,
  };
}

/** 计算以指定节点为中心的多层（1/2/3 跳）真实关联结构 */
export function computeMultiHopExploration(
  centerId: string,
  nodes: BrainNode[],
  edges: BrainEdge[],
  maxDepth: 1 | 2 | 3
): MultiHopExploration {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const adj = new Map<string, Array<{ neighborId: string; edge: BrainEdge }>>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    adj.get(e.source)?.push({ neighborId: e.target, edge: e });
    adj.get(e.target)?.push({ neighborId: e.source, edge: e });
  }

  const hopByNodeId = new Map<string, number>();
  const hopByEdgeId = new Map<string, number>();
  const viaEdgesByNode = new Map<string, BrainEdge[]>();

  if (!nodeById.has(centerId)) {
    return {
      centerId,
      hopByNodeId,
      hopByEdgeId,
      layers: { 1: [], 2: [], 3: [] },
      frontierIds: [],
    };
  }

  hopByNodeId.set(centerId, 0);
  let frontier: string[] = [centerId];

  for (let hop = 1; hop <= maxDepth; hop += 1) {
    const nextFrontier: string[] = [];
    for (const current of frontier) {
      for (const { neighborId, edge } of adj.get(current) ?? []) {
        const existingHop = hopByNodeId.get(neighborId);
        if (existingHop === undefined) {
          hopByNodeId.set(neighborId, hop);
          viaEdgesByNode.set(neighborId, [edge]);
          hopByEdgeId.set(edge.id, hop);
          nextFrontier.push(neighborId);
        } else if (existingHop === hop) {
          const list = viaEdgesByNode.get(neighborId) ?? [];
          if (!list.some((x) => x.id === edge.id)) list.push(edge);
          viaEdgesByNode.set(neighborId, list);
          if (!hopByEdgeId.has(edge.id)) hopByEdgeId.set(edge.id, hop);
        } else if (existingHop <= hop && !hopByEdgeId.has(edge.id)) {
          hopByEdgeId.set(edge.id, Math.max(existingHop, hopByNodeId.get(current) ?? hop));
        }
      }
    }
    frontier = nextFrontier;
    if (frontier.length === 0) break;
  }

  const layers: Record<1 | 2 | 3, HopNeighborEntry[]> = { 1: [], 2: [], 3: [] };
  for (const [id, hop] of hopByNodeId.entries()) {
    if (hop === 1 || hop === 2 || hop === 3) {
      const node = nodeById.get(id);
      if (!node) continue;
      layers[hop].push({
        node,
        hop,
        edges: viaEdgesByNode.get(id) ?? [],
      });
    }
  }
  for (const hop of [1, 2, 3] as const) {
    layers[hop].sort((a, b) => {
      // 优先展示有冲突/待确认或连接度更高的节点
      const scoreA = a.node.contradictionCount * 10 + a.node.pendingSuggestionCount * 5 + a.node.degree;
      const scoreB = b.node.contradictionCount * 10 + b.node.pendingSuggestionCount * 5 + b.node.degree;
      if (scoreB !== scoreA) return scoreB - scoreA;
      return b.node.createdAt - a.node.createdAt;
    });
  }

  return {
    centerId,
    hopByNodeId,
    hopByEdgeId,
    layers,
    frontierIds: frontier,
  };
}

/**
 * 构建自然有机的 Cytoscape 布局参数。
 * 刻意排除层级树/组织架构图（dagre/breadthfirst），聚焦星云力导向、聚簇引力与同心脉络。
 */
export function buildOrganicLayoutOptions(
  mode: GraphLayoutMode,
  nodeCount: number,
  largeGraphMode: boolean
): cytoscape.LayoutOptions {
  if (mode === 'concentric') {
    return {
      name: 'concentric',
      animate: !largeGraphMode,
      animationDuration: largeGraphMode ? 0 : 320,
      padding: 52,
      minNodeSpacing: nodeCount > 120 ? 18 : 26,
      equidistant: false,
      concentric: (node: cytoscape.NodeSingular) => Number(node.data('degree') || 0),
      levelWidth: () => 2,
    } as unknown as cytoscape.LayoutOptions;
  }

  if (mode === 'circle') {
    return {
      name: 'circle',
      animate: !largeGraphMode,
      animationDuration: largeGraphMode ? 0 : 300,
      padding: 52,
      avoidOverlap: true,
    } as unknown as cytoscape.LayoutOptions;
  }

  const isCluster = mode === 'cluster';
  const idealEdgeLength = isCluster
    ? nodeCount > 120
      ? 36
      : 44
    : nodeCount > 160
      ? 44
      : 54;
  const nodeRepulsion = isCluster
    ? nodeCount > 140
      ? 3400
      : 4400
    : nodeCount > 160
      ? 4800
      : 6000;

  return {
    name: 'fcose',
    quality: largeGraphMode ? 'draft' : 'default',
    animate: !largeGraphMode,
    animationDuration: largeGraphMode ? 0 : 380,
    padding: 52,
    randomize: true,
    packComponents: true,
    idealEdgeLength,
    edgeElasticity: isCluster ? 0.52 : 0.42,
    nodeRepulsion,
    nodeSeparation: isCluster ? 34 : 44,
    gravity: isCluster ? 0.56 : 0.36,
    gravityRange: isCluster ? 3.2 : 3.8,
    numIter: largeGraphMode ? 1200 : 2200,
    tilingPaddingVertical: isCluster ? 14 : 20,
    tilingPaddingHorizontal: isCluster ? 14 : 20,
  } as unknown as cytoscape.LayoutOptions;
}

/** 合并两份 GraphResponse（用于局部图逐层扩展到 3 跳及更深层） */
export function mergeGraphResponses(base: GraphResponse, extra: GraphResponse): GraphResponse {
  const nodeMap = new Map<string, GraphNode>();
  for (const n of base.nodes) nodeMap.set(n.id, { ...n });
  for (const n of extra.nodes) {
    if (!nodeMap.has(n.id)) nodeMap.set(n.id, { ...n });
  }
  const linkMap = new Map<string, GraphLink>();
  for (const l of base.links) linkMap.set(l.id, l);
  for (const l of extra.links) {
    if (!linkMap.has(l.id)) linkMap.set(l.id, l);
  }
  const nodes = [...nodeMap.values()];
  const links = [...linkMap.values()];
  return {
    stats: {
      captures: nodes.filter((n) => n.type === 'capture').length,
      experiences: nodes.filter((n) => n.type === 'experience').length,
      attempts: nodes.filter((n) => n.type === 'attempt').length,
      research: nodes.filter((n) => n.type === 'research').length,
      reviews: nodes.filter((n) => n.type === 'review').length,
      schedules: nodes.filter((n) => n.type === 'schedule').length,
      links: links.length,
      manualLinks: links.filter((l) => l.type === 'related').length,
    },
    nodes,
    links,
    meta: base.meta,
  };
}
