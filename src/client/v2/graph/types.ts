import type {
  GraphLink,
  GraphNode,
  GraphNodeType,
  GraphResponse,
  KnowledgeRelation,
} from '../../types';

export type RelationOrigin = 'user' | 'ai' | 'system';
export type RelationStatus = 'confirmed' | 'pending' | 'rejected';

export type BrainSemanticType =
  | 'related'
  | 'supports'
  | 'contradicts'
  | 'depends_on'
  | 'contains'
  | 'references'
  | 'researches'
  | 'adopted'
  | 'scheduled'
  | 'reviews'
  | 'evidence'
  | 'used'
  | 'context'
  | 'manual_link';

export interface BrainNode extends GraphNode {
  /** 是否来自 /api/knowledge-relations 补充的真实业务端点（如外部资料、计划等） */
  fromRelationEndpoint?: boolean;
  /** 节点是否带有内容撤下/失效状态（例如阶段回顾来源被删除） */
  contentWithheld?: boolean;
  /** 该节点关联的矛盾边数量（当前数据范围内） */
  contradictionCount: number;
  /** 该节点关联的待确认 AI 建议边数量 */
  pendingSuggestionCount: number;
  /** 该节点关联的已拒绝/失效边数量 */
  rejectedRelationCount: number;
}

export interface BrainEdge {
  id: string;
  source: string;
  target: string;
  /** 原始 GraphLink.type（兼容既有统计） */
  linkType: GraphLink['type'];
  /** 更细粒度的语义关系类型 */
  semanticType: BrainSemanticType;
  /** 短标签（画布聚焦边上展示） */
  shortLabel: string;
  /** 关系来源：用户手动 / AI 建议 / 系统业务投影 */
  origin: RelationOrigin;
  /** 关系建立原因与依据 */
  basis: string;
  /** 关系状态：已确认 / AI 待确认 / 已拒绝（失效） */
  status: RelationStatus;
  /** 若可映射到 knowledge_relations 或视图行，保存真实 ID 与版本号 */
  relationId: string | null;
  revision: number | null;
  createdAt: number | null;
  updatedAt: number | null;
  /** 是否允许通过 PATCH/DELETE /api/knowledge-relations/:id 修改（非系统投影行） */
  mutable: boolean;
  /** 是否为矛盾知识关系 */
  isContradiction: boolean;
  /** 是否为失效/已拒绝关系 */
  isInvalidated: boolean;
}

export interface BrainGraphData {
  nodes: BrainNode[];
  edges: BrainEdge[];
  pendingRelations: BrainEdge[];
  contradictionEdges: BrainEdge[];
  rejectedRelations: BrainEdge[];
  rawMeta?: GraphResponse['meta'];
  rawStats?: GraphResponse['stats'];
}

export type TimeRangePreset = 'all' | '7d' | '30d' | '90d' | 'year' | 'custom';

export interface TimeRangeFilter {
  preset: TimeRangePreset;
  /** YYYY-MM-DD */
  fromDate: string;
  /** YYYY-MM-DD */
  toDate: string;
}

export interface BrainFilterState {
  hiddenTypes: Set<GraphNodeType>;
  topicMemberIds: Set<string> | null;
  topicRelationNodeIds: Set<string> | null;
  timeRangeMs: { from: number | null; to: number | null };
  hideOrphans: boolean;
  showPendingRelations: boolean;
  showRejectedRelations: boolean;
  onlyContradictions: boolean;
}

export interface FilteredBrainView {
  nodes: BrainNode[];
  edges: BrainEdge[];
  /** 按可见子图重新计算的节点度 */
  visibleDegree: Map<string, number>;
  /** 是否触发大规模节点按需渲染模式 */
  largeGraphMode: boolean;
  /** 当前视口允许同时展开标签的配额 */
  viewportLabelBudget: number;
  /** 各节点类型在过滤前（但包含当前数据源）的数量 */
  typeCounts: Record<GraphNodeType, number>;
}

export interface HopNeighborEntry {
  node: BrainNode;
  hop: 1 | 2 | 3;
  edges: BrainEdge[];
}

export interface MultiHopExploration {
  centerId: string;
  hopByNodeId: Map<string, number>;
  hopByEdgeId: Map<string, number>;
  layers: Record<1 | 2 | 3, HopNeighborEntry[]>;
  frontierIds: string[];
}

export interface RawRelationBuckets {
  confirmed: KnowledgeRelation[];
  pending: KnowledgeRelation[];
  rejected: KnowledgeRelation[];
  nodes: Array<{
    ref: string;
    title: string;
    href: string | null;
    excerpt: string;
    revision: number;
    basis: string;
  }>;
}
