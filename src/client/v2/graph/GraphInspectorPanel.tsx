/**
 * 拾念 · 知识大脑右侧详情、关系溯源与 AI 建议审核面板
 * 三种清晰视角：
 *  1) 选中节点：节点正文与真实业务字段、1/2/3 跳多层关联脉络、引用源变动提示、手动/AI 核查关联；
 *  2) 选中连线：关系来源（用户/AI/系统）、建立原因与依据、AI 建议确认/拒绝、手动关系编辑与解除；
 *  3) 全局概览：有机布局切换、按需扩载控制、AI 建议关联审核队列、矛盾知识线索、失效关系与低饱和图例。
 */
import { useEffect, useMemo, useState } from 'react';
import type { CaptureReferencesResponse, GraphNodeType } from '../../types';
import { todayDateKey, useDisplayTimezone } from '../../scheduleTime';
import { dayLabel } from '../format';
import type { V2Theme } from '../theme';
import type { GraphLayoutMode } from '../desktop/graphPrefs';
import Button from '../ui/Button';
import Pill from '../ui/Pill';
import Segment from '../ui/Segment';
import { computeMultiHopExploration, supportsKnowledgeRelation } from './graphModel';
import {
  CORE_GRAPH_TYPES,
  EXTENDED_GRAPH_TYPES,
  getBrainPalette,
  NODE_TYPE_LABEL,
  ORIGIN_LABEL,
  SEMANTIC_LABEL,
  STATUS_LABEL,
} from './palette';
import type { BrainEdge, BrainGraphData, BrainNode, FilteredBrainView } from './types';
import styles from '../GraphV2Page.module.css';

type MutableSemantic = 'related' | 'supports' | 'contradicts' | 'depends_on';

const MUTABLE_OPTIONS: Array<{ value: MutableSemantic; label: string }> = [
  { value: 'related', label: '知识关联' },
  { value: 'supports', label: '支持 / 印证' },
  { value: 'contradicts', label: '矛盾 / 冲突' },
  { value: 'depends_on', label: '依赖 / 前置' },
];

const OUTCOME_LABEL: Record<string, string> = {
  success: '验证有效',
  failure: '未达预期',
  partial: '部分有效',
  undetermined: '待继续观察',
};

const ATTEMPT_STATE_LABEL: Record<string, string> = {
  todo: '待开始',
  in_progress: '进行中',
  done: '已完成',
  cancelled: '已取消',
};

function formatTimeRange(startsAt?: number | null, endsAt?: number | null): string {
  if (!startsAt) return '未设定时间';
  const fmt = (ts: number) =>
    new Date(ts).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  return endsAt ? `${fmt(startsAt)} – ${fmt(endsAt)}` : fmt(startsAt);
}

export interface GraphInspectorPanelProps {
  theme: V2Theme;
  brain: BrainGraphData;
  view: FilteredBrainView;
  layout: GraphLayoutMode;
  onLayoutChange: (mode: GraphLayoutMode) => void;
  onFitAll: () => void;
  onResetLayout: () => void;
  savedAt: number | null;

  graphLimit: number;
  onExpandGraphLimit: (nextLimit: number) => void;
  loadingMore: boolean;

  focusNodeId: string;
  focusDepth: 1 | 2;
  selectedNode: BrainNode | null;
  selectedEdge: BrainEdge | null;
  exploreDepth: 1 | 2 | 3;
  onExploreDepthChange: (d: 1 | 2 | 3) => void;

  captureRefs: CaptureReferencesResponse | null;
  expandingNodeId: string | null;

  onOpenRecord: (node: BrainNode) => void;
  onOpenExternal: (url: string) => void;
  onFocusLocalNode: (nodeId: string, depth: 1 | 2) => void;
  onExpandLocalFrontier: (nodeId: string) => void;
  onJumpToNode: (nodeId: string) => void;
  onJumpToEdge: (edgeId: string) => void;

  relationBusyId: string | null;
  relationNotice: { tone: 'ok' | 'warn' | 'error'; text: string } | null;
  onConfirmRelation: (
    edge: BrainEdge,
    override?: { type?: MutableSemantic; basis?: string }
  ) => Promise<void>;
  onRejectRelation: (edge: BrainEdge) => Promise<void>;
  onEditRelation: (
    edge: BrainEdge,
    patch: { type: MutableSemantic; basis: string }
  ) => Promise<void>;
  onDeleteRelation: (edge: BrainEdge) => Promise<void>;
  onCreateRelation: (input: {
    sourceRef: string;
    targetRef: string;
    type: MutableSemantic;
    basis: string;
  }) => Promise<boolean>;
  onAskAiSuggestRelation: (input: { sourceRef: string; targetRef: string }) => Promise<void>;
  aiSuggestBusy: boolean;
  showRejectedRelations: boolean;
  onToggleShowRejected: (v: boolean) => void;
}

export default function GraphInspectorPanel({
  theme,
  brain,
  view,
  layout,
  onLayoutChange,
  onFitAll,
  onResetLayout,
  savedAt,
  graphLimit,
  onExpandGraphLimit,
  loadingMore,
  focusNodeId,
  focusDepth,
  selectedNode,
  selectedEdge,
  exploreDepth,
  onExploreDepthChange,
  captureRefs,
  expandingNodeId,
  onOpenRecord,
  onOpenExternal,
  onFocusLocalNode,
  onExpandLocalFrontier,
  onJumpToNode,
  onJumpToEdge,
  relationBusyId,
  relationNotice,
  onConfirmRelation,
  onRejectRelation,
  onEditRelation,
  onDeleteRelation,
  onCreateRelation,
  onAskAiSuggestRelation,
  aiSuggestBusy,
  showRejectedRelations,
  onToggleShowRejected,
}: GraphInspectorPanelProps) {
  const [tz] = useDisplayTimezone();
  const pal = getBrainPalette(theme);

  const [detailExpanded, setDetailExpanded] = useState(false);
  const [composerOpen, setComposerOpen] = useState(false);
  const [targetFilter, setTargetFilter] = useState('');
  const [targetNodeId, setTargetNodeId] = useState('');
  const [newRelType, setNewRelType] = useState<MutableSemantic>('related');
  const [newRelBasis, setNewRelBasis] = useState('');
  const [confirmDeleteEdgeId, setConfirmDeleteEdgeId] = useState<string | null>(null);

  // 编辑选中关系（含确认 AI 建议前微调）
  const [editEdgeType, setEditEdgeType] = useState<MutableSemantic>('related');
  const [editEdgeBasis, setEditEdgeBasis] = useState('');
  const [editingEdge, setEditingEdge] = useState(false);

  const nodeById = useMemo(() => new Map(brain.nodes.map((n) => [n.id, n])), [brain.nodes]);

  useEffect(() => {
    setDetailExpanded(false);
    setComposerOpen(false);
    setTargetFilter('');
    setTargetNodeId('');
    setNewRelType('related');
    setNewRelBasis('');
  }, [selectedNode?.id]);

  useEffect(() => {
    setEditingEdge(false);
    setConfirmDeleteEdgeId(null);
    if (selectedEdge) {
      const sem =
        selectedEdge.semanticType === 'supports' ||
        selectedEdge.semanticType === 'contradicts' ||
        selectedEdge.semanticType === 'depends_on'
          ? selectedEdge.semanticType
          : 'related';
      setEditEdgeType(sem);
      setEditEdgeBasis(selectedEdge.basis);
    }
  }, [selectedEdge?.id]);

  const multiHop = useMemo(() => {
    if (!selectedNode) return null;
    return computeMultiHopExploration(selectedNode.id, view.nodes, view.edges, exploreDepth);
  }, [selectedNode, view.nodes, view.edges, exploreDepth]);

  // 节点可选关联目标列表（仅真实节点，且必须符合后端 nodeRef 规则）
  const linkableTargets = useMemo(() => {
    if (!selectedNode) return [];
    const needle = targetFilter.trim().toLowerCase();
    return brain.nodes
      .filter((n) => n.id !== selectedNode.id && supportsKnowledgeRelation(n.id))
      .filter((n) => {
        if (!needle) return true;
        return (
          n.label.toLowerCase().includes(needle) ||
          n.detail.toLowerCase().includes(needle) ||
          NODE_TYPE_LABEL[n.type].includes(needle)
        );
      })
      .slice(0, 30);
  }, [brain.nodes, selectedNode, targetFilter]);

  const outdatedCaptureRefs = useMemo(() => {
    if (!captureRefs) return [];
    return (captureRefs.out ?? []).filter((r) => r.to.updatedSinceSnapshot);
  }, [captureRefs]);

  const withheldReviewsCount = useMemo(
    () => brain.nodes.filter((n) => n.contentWithheld).length,
    [brain.nodes]
  );

  // ==================== 视角 B：选中连线（关系来源与建立原因） ====================
  if (selectedEdge) {
    const srcNode = nodeById.get(selectedEdge.source);
    const tgtNode = nodeById.get(selectedEdge.target);
    const busy = relationBusyId === selectedEdge.id;

    return (
      <div className={styles.inspectorStack}>
        {relationNotice && (
          <div className={styles.noticeBanner} data-tone={relationNotice.tone}>
            {relationNotice.text}
          </div>
        )}

        <div className={styles.inspectorSection}>
          <div className={styles.inspectorHeaderRow}>
            <span className={styles.inspectorKicker}>关系溯源</span>
            <Pill
              kind={
                selectedEdge.status === 'pending'
                  ? 'partial'
                  : selectedEdge.status === 'rejected'
                    ? 'idle'
                    : selectedEdge.isContradiction
                      ? 'fail'
                      : 'done'
              }
            >
              {STATUS_LABEL[selectedEdge.status]}
            </Pill>
          </div>

          <h2 className={styles.inspectorTitle}>{selectedEdge.shortLabel}</h2>

          {/* 两端节点跳转 */}
          <div className={styles.endpointCard}>
            <button
              type="button"
              className={styles.endpointBtn}
              onClick={() => onJumpToNode(selectedEdge.source)}
            >
              <span
                className={styles.typeDot}
                style={{
                  backgroundColor: srcNode ? pal.types[srcNode.type] : pal.types.capture,
                }}
              />
              <span className={styles.endpointRole}>起点</span>
              <span className={styles.endpointText}>{srcNode?.label ?? selectedEdge.source}</span>
            </button>
            <div className={styles.endpointArrow} aria-hidden="true">
              ↓ {selectedEdge.shortLabel}
            </div>
            <button
              type="button"
              className={styles.endpointBtn}
              onClick={() => onJumpToNode(selectedEdge.target)}
            >
              <span
                className={styles.typeDot}
                style={{
                  backgroundColor: tgtNode ? pal.types[tgtNode.type] : pal.types.capture,
                }}
              />
              <span className={styles.endpointRole}>终点</span>
              <span className={styles.endpointText}>{tgtNode?.label ?? selectedEdge.target}</span>
            </button>
          </div>

          {/* 关系来源与建立原因 */}
          <div className={styles.metaList}>
            <div className={styles.metaRow}>
              <span>关系来源</span>
              <span className={styles.originTag} data-origin={selectedEdge.origin}>
                {ORIGIN_LABEL[selectedEdge.origin]}
              </span>
            </div>
            <div className={styles.metaRow}>
              <span>语义类型</span>
              <span>{SEMANTIC_LABEL[selectedEdge.semanticType]}</span>
            </div>
            {selectedEdge.createdAt && (
              <div className={styles.metaRow}>
                <span>建立时间</span>
                <span className="v2-date">
                  {dayLabel(selectedEdge.createdAt, tz, todayDateKey(tz))}
                </span>
              </div>
            )}
            {selectedEdge.revision !== null && (
              <div className={styles.metaRow}>
                <span>修订版本</span>
                <span className="v2-hint">v{selectedEdge.revision}</span>
              </div>
            )}
          </div>

          <div className={styles.basisBox}>
            <div className={styles.basisLabel}>建立原因与依据</div>
            <p className={styles.basisText}>{selectedEdge.basis}</p>
          </div>
        </div>

        {/* AI 建议待确认操作 */}
        {selectedEdge.status === 'pending' && selectedEdge.mutable && (
          <div className={styles.inspectorSection}>
            <h3 className="v2-groupTitle">审核 AI 建议关联</h3>
            <p className="v2-groupNote" style={{ marginTop: 0 }}>
              AI 仅基于两条记录的原文提出关联假设；在您确认前，它不会成为正式知识连线。
            </p>
            <div className={styles.formStack}>
              <label className={styles.formLabel}>
                <span>关系类型</span>
                <select
                  className={styles.selectField}
                  value={editEdgeType}
                  onChange={(e) => setEditEdgeType(e.target.value as MutableSemantic)}
                >
                  {MUTABLE_OPTIONS.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className={styles.formLabel}>
                <span>确认依据（可修订）</span>
                <textarea
                  className={styles.textareaField}
                  rows={3}
                  value={editEdgeBasis}
                  onChange={(e) => setEditEdgeBasis(e.target.value)}
                  maxLength={1000}
                />
              </label>
              <div className={styles.actionRow}>
                <Button
                  variant="primary"
                  disabled={busy || !editEdgeBasis.trim()}
                  onClick={() =>
                    void onConfirmRelation(selectedEdge, {
                      type: editEdgeType,
                      basis: editEdgeBasis.trim(),
                    })
                  }
                >
                  {busy ? '处理中…' : '确认关联'}
                </Button>
                <Button disabled={busy} onClick={() => void onRejectRelation(selectedEdge)}>
                  拒绝建议
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* 已确认手动语义关系可编辑与解除 */}
        {selectedEdge.status === 'confirmed' && selectedEdge.mutable && (
          <div className={styles.inspectorSection}>
            <h3 className="v2-groupTitle">管理此语义关联</h3>
            {!editingEdge ? (
              <div className={styles.actionRow}>
                <Button onClick={() => setEditingEdge(true)}>修改原因 / 类型</Button>
                {confirmDeleteEdgeId === selectedEdge.id ? (
                  <Button
                    disabled={busy}
                    onClick={() => void onDeleteRelation(selectedEdge)}
                  >
                    {busy ? '解除中…' : '确认解除'}
                  </Button>
                ) : (
                  <Button onClick={() => setConfirmDeleteEdgeId(selectedEdge.id)}>
                    解除关联
                  </Button>
                )}
              </div>
            ) : (
              <div className={styles.formStack}>
                <label className={styles.formLabel}>
                  <span>关系类型</span>
                  <select
                    className={styles.selectField}
                    value={editEdgeType}
                    onChange={(e) => setEditEdgeType(e.target.value as MutableSemantic)}
                  >
                    {MUTABLE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={styles.formLabel}>
                  <span>建立原因与依据</span>
                  <textarea
                    className={styles.textareaField}
                    rows={3}
                    value={editEdgeBasis}
                    onChange={(e) => setEditEdgeBasis(e.target.value)}
                    maxLength={1000}
                  />
                </label>
                <div className={styles.actionRow}>
                  <Button
                    variant="primary"
                    disabled={busy || !editEdgeBasis.trim()}
                    onClick={async () => {
                      await onEditRelation(selectedEdge, {
                        type: editEdgeType,
                        basis: editEdgeBasis.trim(),
                      });
                      setEditingEdge(false);
                    }}
                  >
                    保存修改
                  </Button>
                  <Button onClick={() => setEditingEdge(false)}>取消</Button>
                </div>
              </div>
            )}
          </div>
        )}

        {!selectedEdge.mutable && (
          <p className="v2-groupNote">
            此连线由原始业务记录直接投影生成，请打开起点或终点原记录进行管理。
          </p>
        )}
      </div>
    );
  }

  // ==================== 视角 A：选中节点（节点详情与多层探索） ====================
  if (selectedNode) {
    const canRelate = supportsKnowledgeRelation(selectedNode.id);
    const hasLongDetail = selectedNode.detail.length > 220;
    const shownDetail =
      hasLongDetail && !detailExpanded
        ? `${selectedNode.detail.slice(0, 220)}…`
        : selectedNode.detail;

    return (
      <div className={styles.inspectorStack}>
        {relationNotice && (
          <div className={styles.noticeBanner} data-tone={relationNotice.tone}>
            {relationNotice.text}
          </div>
        )}

        <div className={styles.inspectorSection}>
          <div className={styles.inspectorHeaderRow}>
            <span className={styles.nodeTypePill}>
              <span
                className={styles.typeDot}
                style={{ backgroundColor: pal.types[selectedNode.type] }}
              />
              {NODE_TYPE_LABEL[selectedNode.type]}
            </span>
            <div className={styles.pillRow}>
              {selectedNode.archived && <Pill kind="idle">已归档</Pill>}
              {selectedNode.contentWithheld && <Pill kind="partial">正文已撤下</Pill>}
              {selectedNode.contradictionCount > 0 && (
                <Pill kind="fail">矛盾 {selectedNode.contradictionCount}</Pill>
              )}
              {selectedNode.pendingSuggestionCount > 0 && (
                <Pill kind="partial">AI 建议 {selectedNode.pendingSuggestionCount}</Pill>
              )}
            </div>
          </div>

          <h2 className={styles.inspectorTitle}>{selectedNode.label}</h2>

          {selectedNode.detail && selectedNode.detail !== selectedNode.label && (
            <div className={styles.detailBlock}>
              <p className={styles.detailText}>{shownDetail}</p>
              {hasLongDetail && (
                <button
                  type="button"
                  className={styles.resetLink}
                  onClick={() => setDetailExpanded((v) => !v)}
                >
                  {detailExpanded ? '收起正文' : '展开全部'}
                </button>
              )}
            </div>
          )}

          {/* 真实业务属性 */}
          <div className={styles.metaList}>
            <div className={styles.metaRow}>
              <span>当前连线</span>
              <span className="v2-hint">
                {view.visibleDegree.get(selectedNode.id) ?? selectedNode.degree}
              </span>
            </div>
            {selectedNode.createdAt > 0 && (
              <div className={styles.metaRow}>
                <span>记录时间</span>
                <span className="v2-date">
                  {dayLabel(selectedNode.createdAt, tz, todayDateKey(tz))}
                </span>
              </div>
            )}
            {selectedNode.captureLabel && selectedNode.type !== 'capture' && (
              <div className={styles.metaRow}>
                <span>所属念头</span>
                <span className={styles.metaClip}>{selectedNode.captureLabel}</span>
              </div>
            )}
            {selectedNode.type === 'attempt' && selectedNode.state && (
              <div className={styles.metaRow}>
                <span>实践状态</span>
                <span>{ATTEMPT_STATE_LABEL[selectedNode.state] ?? selectedNode.state}</span>
              </div>
            )}
            {selectedNode.type === 'attempt' && selectedNode.outcome && (
              <div className={styles.metaRow}>
                <span>结果判定</span>
                <span>{OUTCOME_LABEL[selectedNode.outcome] ?? selectedNode.outcome}</span>
              </div>
            )}
            {selectedNode.type === 'schedule' && (
              <div className={styles.metaRow}>
                <span>日程时段</span>
                <span className="v2-date">
                  {formatTimeRange(selectedNode.startsAt, selectedNode.endsAt)}
                </span>
              </div>
            )}
          </div>

          {/* 实践结果与来源链接 */}
          {selectedNode.resultText && (
            <div className={styles.basisBox}>
              <div className={styles.basisLabel}>
                实际观察
                {selectedNode.observedAt
                  ? ` · ${dayLabel(selectedNode.observedAt, tz, todayDateKey(tz))}`
                  : ''}
              </div>
              <p className={styles.basisText}>{selectedNode.resultText}</p>
            </div>
          )}

          {selectedNode.sourceUrl && (
            <div className={styles.sourceLinkRow}>
              <span>来源链接</span>
              <button
                type="button"
                className={styles.externalLinkBtn}
                onClick={() => onOpenExternal(selectedNode.sourceUrl!)}
                title={selectedNode.sourceUrl}
              >
                {selectedNode.sourceUrl}
              </button>
            </div>
          )}

          {/* 失效/变动引用提醒（来自真实 /api/captures/:id/references） */}
          {outdatedCaptureRefs.length > 0 && (
            <div className={styles.warnCard}>
              <div className={styles.warnTitle}>引用源已修订（{outdatedCaptureRefs.length}）</div>
              <p className={styles.warnDesc}>
                该念头下的实践引用过旧结果，被引用记录在引用之后已有新修订，建议复核原结论是否仍成立。
              </p>
            </div>
          )}

          <div className={styles.actionStack}>
            {selectedNode.href && (
              <Button
                variant="primary"
                onClick={() => onOpenRecord(selectedNode)}
                data-testid="graph-open-record"
              >
                打开原记录
              </Button>
            )}
            <div className={styles.actionRow}>
              {focusNodeId !== selectedNode.id ? (
                <>
                  <Button onClick={() => onFocusLocalNode(selectedNode.id, 1)}>
                    1跳局部图
                  </Button>
                  <Button onClick={() => onFocusLocalNode(selectedNode.id, 2)}>
                    2跳局部图
                  </Button>
                </>
              ) : (
                <Button
                  disabled={expandingNodeId === selectedNode.id}
                  onClick={() => onFocusLocalNode(selectedNode.id, focusDepth === 1 ? 2 : 1)}
                >
                  {focusDepth === 1 ? '扩展到 2 跳局部' : '收回到 1 跳局部'}
                </Button>
              )}
            </div>
            {focusNodeId && selectedNode.id !== focusNodeId && (
              <Button
                disabled={expandingNodeId === selectedNode.id}
                onClick={() => onExpandLocalFrontier(selectedNode.id)}
              >
                {expandingNodeId === selectedNode.id
                  ? '正在从后端展开关联…'
                  : '沿此节点继续展开下一层关联'}
              </Button>
            )}
          </div>
        </div>

        {/* 多层关联脉络（1 / 2 / 3 跳） */}
        <div className={styles.inspectorSection}>
          <div className={styles.sectionHeader}>
            <h3 className="v2-groupTitle" style={{ margin: 0 }}>
              关联脉络
            </h3>
            <div className={styles.hopBtnGroup} role="group" aria-label="详情关联层数">
              {([1, 2, 3] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  className={`${styles.miniPillBtn} ${exploreDepth === d ? styles.miniPillBtnActive : ''}`}
                  aria-pressed={exploreDepth === d}
                  onClick={() => onExploreDepthChange(d)}
                >
                  {d}跳
                </button>
              ))}
            </div>
          </div>

          {multiHop &&
          multiHop.layers[1].length === 0 &&
          multiHop.layers[2].length === 0 &&
          multiHop.layers[3].length === 0 ? (
            <p className="v2-groupNote" style={{ margin: '6px 0 0' }}>
              当前视图中该节点暂无连线。可在下方基于真实依据手动关联，或切换「包含已归档 / 显示失效关系」。
            </p>
          ) : (
            ([1, 2, 3] as const).map((hop) => {
              if (hop > exploreDepth) return null;
              const items = multiHop?.layers[hop] ?? [];
              if (items.length === 0) return null;
              return (
                <div key={hop} className={styles.hopGroup}>
                  <div className={styles.hopGroupTitle}>
                    <span>
                      {hop === 1 ? '直接关联（1 跳）' : hop === 2 ? '二级脉络（2 跳）' : '延伸脉络（3 跳）'}
                    </span>
                    <span className="v2-hint">{items.length}</span>
                  </div>
                  <div className={styles.neighborList}>
                    {items.slice(0, hop === 1 ? 24 : 12).map(({ node: nb, edges: nbEdges }) => {
                      const primaryEdge = nbEdges[0];
                      const busy = primaryEdge && relationBusyId === primaryEdge.id;
                      return (
                        <div key={nb.id} className={styles.neighborCard}>
                          <button
                            type="button"
                            className={styles.neighborMainBtn}
                            onClick={() => onJumpToNode(nb.id)}
                          >
                            <span
                              className={styles.typeDot}
                              style={{ backgroundColor: pal.types[nb.type] }}
                            />
                            <span className={styles.neighborTitle}>{nb.label}</span>
                            <span className={styles.hitType}>{NODE_TYPE_LABEL[nb.type]}</span>
                          </button>

                          {primaryEdge && (
                            <div className={styles.neighborEdgeMeta}>
                              <button
                                type="button"
                                className={styles.edgeBadgeBtn}
                                data-status={primaryEdge.status}
                                data-contradiction={primaryEdge.isContradiction}
                                onClick={() => onJumpToEdge(primaryEdge.id)}
                                title="点击查看这条关系的完整来源与建立原因"
                              >
                                {primaryEdge.shortLabel} · {ORIGIN_LABEL[primaryEdge.origin]}
                                {primaryEdge.status === 'pending'
                                  ? '（待确认）'
                                  : primaryEdge.status === 'rejected'
                                    ? '（已失效）'
                                    : ''}
                              </button>
                              <p className={styles.neighborBasis}>{primaryEdge.basis}</p>
                              {primaryEdge.status === 'pending' && primaryEdge.mutable && (
                                <div className={styles.inlineDecisionRow}>
                                  <button
                                    type="button"
                                    className={styles.inlineAcceptBtn}
                                    disabled={Boolean(busy)}
                                    onClick={() => void onConfirmRelation(primaryEdge)}
                                  >
                                    确认
                                  </button>
                                  <button
                                    type="button"
                                    className={styles.inlineRejectBtn}
                                    disabled={Boolean(busy)}
                                    onClick={() => void onRejectRelation(primaryEdge)}
                                  >
                                    拒绝
                                  </button>
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* 建立手动语义关联 / 按需请求 AI 核查两点关联 */}
        {canRelate && (
          <div className={styles.inspectorSection}>
            <div className={styles.sectionHeader}>
              <h3 className="v2-groupTitle" style={{ margin: 0 }}>
                建立知识关联
              </h3>
              <button
                type="button"
                className={styles.resetLink}
                onClick={() => setComposerOpen((v) => !v)}
              >
                {composerOpen ? '收起' : '展开'}
              </button>
            </div>
            {!composerOpen ? (
              <p className="v2-groupNote" style={{ margin: '4px 0 0' }}>
                可基于真实依据手动关联另一条记录，或指定目标节点让 AI 核查潜在关系（结果需人工确认）。
              </p>
            ) : (
              <div className={styles.formStack}>
                <label className={styles.formLabel}>
                  <span>筛选目标节点</span>
                  <input
                    className={styles.textField}
                    value={targetFilter}
                    onChange={(e) => setTargetFilter(e.target.value)}
                    placeholder="输入关键词缩小候选范围"
                  />
                </label>
                <label className={styles.formLabel}>
                  <span>选择目标节点</span>
                  <select
                    className={styles.selectField}
                    value={targetNodeId}
                    onChange={(e) => setTargetNodeId(e.target.value)}
                  >
                    <option value="">请选择一条真实记录…</option>
                    {linkableTargets.map((n) => (
                      <option key={n.id} value={n.id}>
                        [{NODE_TYPE_LABEL[n.type]}] {n.label.slice(0, 32)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={styles.formLabel}>
                  <span>关系类型</span>
                  <select
                    className={styles.selectField}
                    value={newRelType}
                    onChange={(e) => setNewRelType(e.target.value as MutableSemantic)}
                  >
                    {MUTABLE_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={styles.formLabel}>
                  <span>建立原因（手动关联必填）</span>
                  <textarea
                    className={styles.textareaField}
                    rows={2}
                    value={newRelBasis}
                    onChange={(e) => setNewRelBasis(e.target.value)}
                    placeholder="写明这两条记录为什么相关、互相支持还是存在矛盾"
                    maxLength={1000}
                  />
                </label>
                <div className={styles.actionStack}>
                  <Button
                    variant="primary"
                    disabled={!targetNodeId || !newRelBasis.trim()}
                    onClick={async () => {
                      const ok = await onCreateRelation({
                        sourceRef: selectedNode.id,
                        targetRef: targetNodeId,
                        type: newRelType,
                        basis: newRelBasis.trim(),
                      });
                      if (ok) {
                        setTargetNodeId('');
                        setNewRelBasis('');
                        setComposerOpen(false);
                      }
                    }}
                  >
                    建立正式关联
                  </Button>
                  <Button
                    disabled={!targetNodeId || aiSuggestBusy}
                    onClick={() =>
                      void onAskAiSuggestRelation({
                        sourceRef: selectedNode.id,
                        targetRef: targetNodeId,
                      })
                    }
                  >
                    {aiSuggestBusy ? 'AI 正在核查原文…' : '让 AI 核查两点关系（生成待确认建议）'}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  // ==================== 视角 C：全局概览、AI 建议审核与矛盾/失效线索 ====================
  const totalCoreCount =
    (brain.rawMeta?.totalCaptures ?? 0) + (brain.rawMeta?.totalExperiences ?? 0);
  const shownCoreCount =
    (brain.rawMeta?.shownCaptures ?? 0) + (brain.rawMeta?.shownExperiences ?? 0);

  return (
    <div className={styles.inspectorStack}>
      {relationNotice && (
        <div className={styles.noticeBanner} data-tone={relationNotice.tone}>
          {relationNotice.text}
        </div>
      )}

      {/* 1. 布局与视角状态 */}
      <div className={styles.inspectorSection}>
        <h3 className="v2-groupTitle">空间布局</h3>
        <div className={styles.layoutWrap}>
          <Segment
            ariaLabel="知识大脑布局模式"
            items={[
              { value: 'fcose' as GraphLayoutMode, label: '星云' },
              { value: 'cluster' as GraphLayoutMode, label: '聚簇' },
              { value: 'concentric' as GraphLayoutMode, label: '同心' },
              { value: 'circle' as GraphLayoutMode, label: '环形' },
            ]}
            value={layout}
            onChange={onLayoutChange}
          />
          <div className={styles.fitRow}>
            <Button onClick={onFitAll}>适应全景</Button>
            <Button onClick={onResetLayout}>重置布局</Button>
          </div>
          {savedAt && (
            <p className={styles.savedHint}>
              布局坐标与缩放视角已自动保存在本机。
            </p>
          )}
        </div>
      </div>

      {/* 2. 大规模节点按需加载与渲染控制 */}
      {(brain.rawMeta?.truncated || view.largeGraphMode) && (
        <div className={styles.inspectorSection}>
          <h3 className="v2-groupTitle">按需加载与渲染</h3>
          {brain.rawMeta?.truncated && (
            <>
              <p className="v2-groupNote" style={{ marginTop: 0 }}>
                全库共有 {totalCoreCount} 条核心记录，当前窗口按需载入最近 {shownCoreCount} 条以保持流畅。
              </p>
              <div className={styles.actionRow}>
                {graphLimit < 400 && (
                  <Button disabled={loadingMore} onClick={() => onExpandGraphLimit(400)}>
                    {loadingMore ? '加载中…' : '扩载至 400'}
                  </Button>
                )}
                {graphLimit < 600 && (
                  <Button disabled={loadingMore} onClick={() => onExpandGraphLimit(600)}>
                    {loadingMore ? '加载中…' : '扩载至 600（当前上限）'}
                  </Button>
                )}
              </div>
            </>
          )}
          {view.largeGraphMode && (
            <p className="v2-groupNote" style={{ marginBottom: 0 }}>
              当前可见规模较大（{view.nodes.length} 节点 / {view.edges.length}{' '}
              边），已自动启用视口按需标签与缩放平移轻量化渲染。
            </p>
          )}
        </div>
      )}

      {/* 3. AI 建议关联待审核队列 */}
      <div className={styles.inspectorSection}>
        <div className={styles.sectionHeader}>
          <h3 className="v2-groupTitle" style={{ margin: 0 }}>
            AI 建议关联
          </h3>
          <span className="v2-hint">{brain.pendingRelations.length}</span>
        </div>
        {brain.pendingRelations.length === 0 ? (
          <p className="v2-groupNote" style={{ margin: '6px 0 0' }}>
            暂无待审核的 AI 建议关联。选中任意节点可按需发起两点关系核查。
          </p>
        ) : (
          <div className={styles.clueList}>
            {brain.pendingRelations.slice(0, 12).map((edge) => {
              const src = nodeById.get(edge.source);
              const tgt = nodeById.get(edge.target);
              const busy = relationBusyId === edge.id;
              return (
                <div key={edge.id} className={styles.clueCard} data-kind="pending">
                  <button
                    type="button"
                    className={styles.clueHeadBtn}
                    onClick={() => onJumpToEdge(edge.id)}
                  >
                    <span className={styles.cluePair}>
                      {src?.label ?? edge.source} → {tgt?.label ?? edge.target}
                    </span>
                    <span className={styles.clueTag}>{edge.shortLabel}</span>
                  </button>
                  <p className={styles.clueBasis}>{edge.basis}</p>
                  <div className={styles.inlineDecisionRow}>
                    <button
                      type="button"
                      className={styles.inlineAcceptBtn}
                      disabled={busy}
                      onClick={() => void onConfirmRelation(edge)}
                    >
                      {busy ? '…' : '确认'}
                    </button>
                    <button
                      type="button"
                      className={styles.inlineRejectBtn}
                      disabled={busy}
                      onClick={() => void onRejectRelation(edge)}
                    >
                      拒绝
                    </button>
                    <button
                      type="button"
                      className={styles.inlineInspectBtn}
                      onClick={() => onJumpToEdge(edge.id)}
                    >
                      定位
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 4. 矛盾知识与失效关系线索 */}
      <div className={styles.inspectorSection}>
        <div className={styles.sectionHeader}>
          <h3 className="v2-groupTitle" style={{ margin: 0 }}>
            矛盾知识与失效关系
          </h3>
          <span className="v2-hint">
            {brain.contradictionEdges.length} / {brain.rejectedRelations.length}
          </span>
        </div>

        {brain.contradictionEdges.length > 0 ? (
          <div className={styles.clueList}>
            {brain.contradictionEdges.slice(0, 8).map((edge) => {
              const src = nodeById.get(edge.source);
              const tgt = nodeById.get(edge.target);
              return (
                <button
                  key={edge.id}
                  type="button"
                  className={styles.clueCardBtn}
                  data-kind="contradiction"
                  onClick={() => onJumpToEdge(edge.id)}
                >
                  <div className={styles.clueTopRow}>
                    <span className={styles.cluePair}>
                      {src?.label ?? edge.source} ⇄ {tgt?.label ?? edge.target}
                    </span>
                    <span className={styles.clueWarnTag}>矛盾</span>
                  </div>
                  <p className={styles.clueBasis}>{edge.basis}</p>
                </button>
              );
            })}
          </div>
        ) : (
          <p className="v2-groupNote" style={{ margin: '6px 0 0' }}>
            当前视图中没有标记为矛盾的知识对。
          </p>
        )}

        {(brain.rejectedRelations.length > 0 || withheldReviewsCount > 0) && (
          <div className={styles.invalidSummary}>
            {brain.rejectedRelations.length > 0 && (
              <div className={styles.metaRow}>
                <span>已拒绝 / 失效关系（{brain.rejectedRelations.length}）</span>
                <button
                  type="button"
                  className={styles.resetLink}
                  onClick={() => onToggleShowRejected(!showRejectedRelations)}
                >
                  {showRejectedRelations ? '在图上隐藏' : '在图上查看'}
                </button>
              </div>
            )}
            {withheldReviewsCount > 0 && (
              <div className={styles.metaRow}>
                <span>来源已删 · 正文撤下的回顾</span>
                <span className="v2-hint">{withheldReviewsCount}</span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 5. 低饱和图例 */}
      <div className={styles.inspectorSection}>
        <h3 className="v2-groupTitle">节点图例</h3>
        <div className={styles.legendGrid}>
          {[...CORE_GRAPH_TYPES, ...EXTENDED_GRAPH_TYPES.filter((t) => (view.typeCounts[t] ?? 0) > 0)].map(
            (t: GraphNodeType) => {
              const cnt = view.nodes.filter((n) => n.type === t).length;
              return (
                <div
                  key={t}
                  className={`${styles.legendItem}${cnt === 0 ? ' ' + styles.linkItemZero : ''}`}
                >
                  <span className={styles.legendLabel}>
                    <span
                      className={styles.typeDot}
                      style={{ backgroundColor: pal.types[t] }}
                    />
                    {NODE_TYPE_LABEL[t]}
                  </span>
                  <span className="v2-hint">{cnt}</span>
                </div>
              );
            }
          )}
        </div>
        <p className="v2-groupNote" style={{ marginTop: 10, marginBottom: 0 }}>
          默认隐藏密集文字，悬停、选中或放大自动显现。滚轮缩放，点击连线可查看来源与建立原因，双击节点打开原文。
        </p>
      </div>
    </div>
  );
}
