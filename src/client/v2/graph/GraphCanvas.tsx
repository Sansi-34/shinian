/**
 * 拾念 · 个人知识大脑 Cytoscape 核心画布组件
 * 优先复用现有 Cytoscape.js + fcose 引擎，并升级：
 *  - 细小微点（4.5–10.5px）+ 纤细自然连线 + 低饱和浅/深双主题；
 *  - 默认隐藏密集文字标签，按缩放 LOD、视口配额、悬停与选中按需显现；
 *  - 1/2/3 跳多层关联递进高亮；
 *  - 矛盾知识（低饱和砖红虚线）、AI 待确认建议（低饱和暖砂点划线）、已拒绝/失效关系（淡灰点线）；
 *  - 布局节点坐标与缩放/平移状态按工作空间和视图范围自动持久化与恢复；
 *  - 大规模节点按需渲染（视口降载、事件驱动静态底纹零空转 RAF、局部弹簧牵引）。
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type CSSProperties } from 'react';
import cytoscape from 'cytoscape';
import fcose from 'cytoscape-fcose';
import type { GraphNodeType } from '../../types';
import { todayDateKey, useDisplayTimezone } from '../../scheduleTime';
import { dayLabel } from '../format';
import { prefersReducedMotionNow } from '../preferences';
import type { V2Theme } from '../theme';
import { clearGraphViewport, readGraphViewport, saveGraphViewport, type GraphLayoutMode, type GraphVisualPrefs } from '../desktop/graphPrefs';
import { buildOrganicLayoutOptions, computeMultiHopExploration } from './graphModel';
import { edgeColorForSemantic, getBrainPalette, NODE_TYPE_LABEL, ORIGIN_LABEL, STATUS_LABEL, withAlpha } from './palette';
import type { BrainEdge, BrainNode, FilteredBrainView } from './types';
import styles from '../GraphV2Page.module.css';

cytoscape.use(fcose);

const GRAPH_FONT =
  '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Segoe UI Variable Text", "Microsoft YaHei UI", "Noto Sans CJK SC", sans-serif';

export interface GraphCanvasHandle {
  fitAll: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  focusNode: (nodeId: string, selectNode?: boolean) => void;
  focusEdge: (edgeId: string) => void;
  focusSearchHits: (nodeIds: string[]) => void;
  clearSearchHits: () => void;
  nudge: () => void;
  resetSavedLayout: () => void;
}

interface GraphCanvasProps {
  view: FilteredBrainView;
  theme: V2Theme;
  layout: GraphLayoutMode;
  graphPrefs: GraphVisualPrefs;
  scopeKey: string;
  focusNodeId: string;
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  exploreDepth: 1 | 2 | 3;
  searchHitIds: string[];
  onSelectNode: (node: BrainNode | null) => void;
  onSelectEdge: (edge: BrainEdge | null) => void;
  onOpenNode: (node: BrainNode) => void;
  onViewportSaved?: (savedAt: number) => void;
  onZoomChange?: (zoomPct: number) => void;
  rightPanelOpen?: boolean;
  onToggleRightPanel?: () => void;
  inspectorTitle?: string;
  leftPanelOpen?: boolean;
  onToggleLeftPanel?: () => void;
}

function shortLabel(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

function animMs(ms: number): number {
  return prefersReducedMotionNow() ? 0 : ms;
}

/** 自适应缩放节点群以充分利用画布空间，少节点放宽自动放大上限并避让顶部按钮与底部 HUD */
function computeComfortableViewport(cy: cytoscape.Core): {
  zoom: number;
  pan: { x: number; y: number };
} | null {
  const w = cy.width();
  const h = cy.height();
  const nodes = cy.nodes();
  if (w <= 40 || h <= 40 || nodes.length === 0) return null;

  const bb = cy.elements().boundingBox({ includeLabels: false, includeOverlays: false });
  if (!Number.isFinite(bb.x1) || !Number.isFinite(bb.y1)) return null;
  const cx = (bb.x1 + bb.x2) / 2;
  const cyModel = (bb.y1 + bb.y2) / 2;

  if (nodes.length === 1 || (bb.w < 4 && bb.h < 4)) {
    const zoom = 1.32;
    return { zoom, pan: { x: w / 2 - cx * zoom, y: (h - 14) / 2 - cyModel * zoom } };
  }

  const padX = Math.min(104, Math.max(68, w * 0.13));
  const padTop = Math.min(78, Math.max(58, h * 0.11));
  const padBottom = Math.min(92, Math.max(68, h * 0.13));
  const availW = Math.max(64, w - padX * 2);
  const availH = Math.max(64, h - padTop - padBottom);
  const rawZoom = Math.min(availW / Math.max(1, bb.w), availH / Math.max(1, bb.h));
  const maxAutoZoom = nodes.length <= 6 ? 1.68 : nodes.length <= 16 ? 1.52 : nodes.length <= 32 ? 1.42 : 1.35;
  const zoom = Math.max(0.22, Math.min(maxAutoZoom, rawZoom));
  return {
    zoom,
    pan: { x: w / 2 - cx * zoom, y: padTop + availH / 2 - cyModel * zoom },
  };
}

/** 针对少量节点自适应提高斥力、理想边长与画布边距，避免挤成中央小团簇 */
function buildAdaptiveLayoutOptions(
  mode: GraphLayoutMode,
  nodeCount: number,
  largeGraphMode: boolean,
  w: number,
  h: number
): cytoscape.LayoutOptions {
  const base = buildOrganicLayoutOptions(mode, nodeCount, largeGraphMode) as unknown as Record<string, unknown>;
  if (largeGraphMode || nodeCount > 60) return base as unknown as cytoscape.LayoutOptions;
  const isSparse = nodeCount <= 12;
  const isSmall = nodeCount > 12 && nodeCount <= 28;
  const minDim = Math.max(320, Math.min(w || 900, h || 700));
  const pad = Math.max(56, Math.round(minDim * (isSparse ? 0.1 : 0.08)));

  if (mode === 'concentric') {
    return {
      ...base,
      padding: pad,
      minNodeSpacing: isSparse ? 112 : isSmall ? 84 : 54,
      spacingFactor: isSparse ? 1.45 : isSmall ? 1.25 : 1.05,
    } as unknown as cytoscape.LayoutOptions;
  }
  if (mode === 'circle') {
    return {
      ...base,
      padding: pad,
      spacingFactor: isSparse ? 1.4 : isSmall ? 1.2 : 1.05,
      radius: isSparse ? Math.min(260, Math.max(150, minDim * 0.34)) : undefined,
      avoidOverlap: true,
    } as unknown as cytoscape.LayoutOptions;
  }

  const isCluster = mode === 'cluster';
  const idealEdgeLength = isSparse ? (isCluster ? 132 : 168) : isSmall ? (isCluster ? 102 : 128) : isCluster ? 76 : 94;
  const nodeRepulsion = isSparse ? (isCluster ? 16000 : 24000) : isSmall ? (isCluster ? 11000 : 15500) : isCluster ? 7200 : 9800;
  const nodeSeparation = isSparse ? (isCluster ? 110 : 140) : isSmall ? (isCluster ? 84 : 108) : isCluster ? 60 : 76;
  const gravity = isSparse ? (isCluster ? 0.18 : 0.11) : isSmall ? (isCluster ? 0.24 : 0.16) : isCluster ? 0.34 : 0.24;
  return {
    ...base,
    padding: pad,
    idealEdgeLength,
    nodeRepulsion,
    nodeSeparation,
    edgeElasticity: isCluster ? 0.42 : 0.36,
    gravity,
    gravityRange: isSparse ? 5.2 : isSmall ? 4.6 : 4.0,
    numIter: isSparse ? 2600 : 2200,
    tilingPaddingVertical: isSparse ? 68 : isSmall ? 48 : 32,
    tilingPaddingHorizontal: isSparse ? 88 : isSmall ? 64 : 40,
  } as unknown as cytoscape.LayoutOptions;
}

/** 稀疏图布局兜底：若任意两节点模型间距过小，以质心柔和等比拉开（不破坏拓扑） */
function spreadSparseLayoutIfNeeded(cy: cytoscape.Core): void {
  const nodes = cy.nodes();
  const n = nodes.length;
  if (n < 2 || n > 28) return;
  const pts = nodes.map((el) => el.position());
  let minDist = Infinity;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += pts[i].x;
    sumY += pts[i].y;
    for (let j = i + 1; j < n; j += 1) {
      const d = Math.hypot(pts[i].x - pts[j].x, pts[i].y - pts[j].y);
      if (d > 0.01 && d < minDist) minDist = d;
    }
  }
  const targetMin = n <= 12 ? 124 : 96;
  if (!Number.isFinite(minDist) || minDist >= targetMin) return;
  const scale = Math.min(1.85, targetMin / minDist);
  const cx = sumX / n;
  const cyM = sumY / n;
  cy.batch(() => {
    nodes.forEach((el, i) => {
      el.position({ x: cx + (pts[i].x - cx) * scale, y: cyM + (pts[i].y - cyM) * scale });
    });
  });
}

function zoomAtCenter(cy: cytoscape.Core, factor: number, animate = true): void {
  if (cy.destroyed()) return;
  const next = Math.max(0.2, Math.min(3.5, cy.zoom() * factor));
  const dur = animate ? animMs(160) : 0;
  const target = { level: next, renderedPosition: { x: cy.width() / 2, y: cy.height() / 2 } };
  if (dur === 0) cy.zoom(target);
  else cy.animate({ zoom: target, duration: dur });
}

function isViewportOffCenterOrClipped(cy: cytoscape.Core): boolean {
  const w = cy.width();
  const h = cy.height();
  const count = cy.nodes().length;
  if (w <= 40 || h <= 40 || count === 0) return false;
  const rbb = cy.nodes().renderedBoundingBox({ includeLabels: false, includeOverlays: false });
  if (!Number.isFinite(rbb.x1) || !Number.isFinite(rbb.y1)) return true;
  const clipped = rbb.x1 < 22 || rbb.y1 < 22 || rbb.x2 > w - 22 || rbb.y2 > h - 54;
  if (clipped) {
    if (rbb.w <= w - 56 && rbb.h <= h - 84) return true;
    const interW = Math.min(rbb.x2, w - 16) - Math.max(rbb.x1, 16);
    const interH = Math.min(rbb.y2, h - 48) - Math.max(rbb.y1, 16);
    if (interW < Math.min(80, rbb.w * 0.35) || interH < Math.min(80, rbb.h * 0.35)) return true;
  }
  const rcx = (rbb.x1 + rbb.x2) / 2;
  const rcy = (rbb.y1 + rbb.y2) / 2;
  return (
    rbb.w <= w * 0.85 &&
    rbb.h <= h * 0.85 &&
    (Math.abs(rcx - w / 2) > w * 0.1 || Math.abs(rcy - (h - 14) / 2) > h * 0.08)
  );
}

const GraphCanvas = forwardRef<GraphCanvasHandle, GraphCanvasProps>(function GraphCanvas(
  {
    view, theme, layout, graphPrefs, scopeKey, focusNodeId, selectedNodeId, selectedEdgeId,
    exploreDepth, searchHitIds, onSelectNode, onSelectEdge, onOpenNode, onViewportSaved,
    onZoomChange, rightPanelOpen, onToggleRightPanel, inspectorTitle, leftPanelOpen, onToggleLeftPanel,
  },
  ref
) {
  const [tz] = useDisplayTimezone();
  const wrapRef = useRef<HTMLDivElement>(null);
  const bgCanvasRef = useRef<HTMLCanvasElement>(null);
  const cyRef = useRef<cytoscape.Core | null>(null);

  const [hoveredNode, setHoveredNode] = useState<BrainNode | null>(null);
  const [hoveredEdge, setHoveredEdge] = useState<BrainEdge | null>(null);
  const [cursorMode, setCursorMode] = useState<'default' | 'pointer' | 'grabbing'>('default');
  const [physicsEnabled, setPhysicsEnabled] = useState(() => graphPrefs.defaultPhysics);
  const [zoomPct, setZoomPct] = useState(100);
  const [restoredFromCache, setRestoredFromCache] = useState(false);

  const hoveredNodeIdRef = useRef<string | null>(null);
  const selectedNodeIdRef = useRef<string | null>(selectedNodeId);
  const selectedEdgeIdRef = useRef<string | null>(selectedEdgeId);
  const exploreDepthRef = useRef<1 | 2 | 3>(exploreDepth);
  const searchHitSetRef = useRef<Set<string>>(new Set(searchHitIds));
  const physicsEnabledRef = useRef<boolean>(physicsEnabled);
  const themeRef = useRef<V2Theme>(theme);
  const layoutRef = useRef<GraphLayoutMode>(layout);
  const scopeKeyRef = useRef<string>(scopeKey);
  const labelThresholdRef = useRef<number>(graphPrefs.labelZoomThreshold);
  const viewRef = useRef<FilteredBrainView>(view);
  const saveTimerRef = useRef<number | null>(null);
  const lodTimerRef = useRef<number | null>(null);
  const layoutRunningRef = useRef<boolean>(false);

  // 事件驱动底纹绘制函数引用
  const drawOverlayRef = useRef<() => void>(() => {});
  const syncVisualStateRef = useRef<() => void>(() => {});
  const runLayoutRef = useRef<(mode: GraphLayoutMode, ignoreSaved?: boolean) => void>(() => {});
  const startPhysicsPulseRef = useRef<() => void>(() => {});

  const nodeById = useMemo(() => new Map(view.nodes.map((n) => [n.id, n])), [view.nodes]);
  const edgeById = useMemo(() => new Map(view.edges.map((e) => [e.id, e])), [view.edges]);
  const nodeByIdRef = useRef(nodeById);
  const edgeByIdRef = useRef(edgeById);

  useEffect(() => {
    nodeByIdRef.current = nodeById;
    edgeByIdRef.current = edgeById;
    viewRef.current = view;
  }, [nodeById, edgeById, view]);

  useEffect(() => {
    selectedNodeIdRef.current = selectedNodeId;
    selectedEdgeIdRef.current = selectedEdgeId;
    exploreDepthRef.current = exploreDepth;
    searchHitSetRef.current = new Set(searchHitIds);
    syncVisualStateRef.current();
    drawOverlayRef.current();
  }, [selectedNodeId, selectedEdgeId, exploreDepth, searchHitIds]);

  useEffect(() => { physicsEnabledRef.current = physicsEnabled; }, [physicsEnabled]);
  useEffect(() => { themeRef.current = theme; }, [theme]);
  useEffect(() => { layoutRef.current = layout; }, [layout]);
  useEffect(() => { scopeKeyRef.current = scopeKey; }, [scopeKey]);
  useEffect(() => { labelThresholdRef.current = graphPrefs.labelZoomThreshold; syncVisualStateRef.current(); }, [graphPrefs.labelZoomThreshold]);

  // 结构签名：只有节点/边实际集合或核心渲染开关变化时才重建 Cytoscape 实例，避免不必要的重算
  const structureKey = useMemo(() => {
    const nKey = view.nodes.map((n) => n.id).sort().join(',');
    const eKey = view.edges
      .map((e) => `${e.id}:${e.status}:${e.semanticType}`)
      .sort()
      .join(',');
    return `${nKey}||${eKey}||${graphPrefs.nodeScale}||${view.largeGraphMode ? 'L' : 'S'}`;
  }, [view.nodes, view.edges, graphPrefs.nodeScale, view.largeGraphMode]);

  const scheduleSaveViewport = useCallback(
    (cy: cytoscape.Core) => {
      if (layoutRunningRef.current || cy.nodes().length === 0) return;
      if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        if (!cyRef.current || cyRef.current !== cy || cy.destroyed()) return;
        const positions: Record<string, { x: number; y: number }> = {};
        cy.nodes().forEach((n) => {
          const pos = n.position();
          if (Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
            positions[n.id()] = { x: pos.x, y: pos.y };
          }
        });
        saveGraphViewport(scopeKeyRef.current, {
          layout: layoutRef.current,
          zoom: cy.zoom(),
          pan: cy.pan(),
          positions,
        });
        onViewportSaved?.(Date.now());
      }, 420);
    },
    [onViewportSaved]
  );

  // 主题变更时无闪烁同步 Cytoscape 配色与底纹（与初始化完全共享同一份低饱和双主题调色板）
  const applyThemeColors = useCallback((cy: cytoscape.Core, currentTheme: V2Theme) => {
    const pal = getBrainPalette(currentTheme);
    cy.batch(() => {
      cy.nodes().forEach((n) => {
        const type = n.data('type') as GraphNodeType;
        const solid = pal.types[type] ?? pal.types.capture;
        const isWithheld = Boolean(n.data('contentWithheld'));
        n.data({
          fill: isWithheld ? withAlpha(pal.inkMuted, 0.7) : withAlpha(solid, 0.9),
          activeFill: solid,
          stroke: withAlpha(solid, currentTheme === 'paper' ? 0.36 : 0.42),
          labelColor: pal.ink,
          mutedLabelColor: pal.inkSecondary,
          halo: pal.labelHalo,
          ringColor: pal.focusRing,
        });
      });
      cy.edges().forEach((e) => {
        const semanticType = e.data('semanticType');
        const status = e.data('status');
        const srcType = (e.source().data('type') as GraphNodeType) ?? 'capture';
        const srcColor = pal.types[srcType] ?? pal.types.capture;
        const colors = edgeColorForSemantic(semanticType, status, pal, srcColor);
        e.data({
          lineColor: colors.normal,
          activeColor: colors.active,
          labelColor: pal.inkSecondary,
          halo: pal.labelHalo,
        });
      });
    });
    cy.style().update();
  }, []);

  useEffect(() => {
    const cy = cyRef.current;
    if (!cy || cy.destroyed()) return;
    applyThemeColors(cy, theme);
    drawOverlayRef.current();
  }, [theme, applyThemeColors]);

  // 布局模式切换时重新排布并保存
  const prevLayoutRef = useRef<GraphLayoutMode>(layout);
  useEffect(() => {
    if (prevLayoutRef.current === layout) return;
    prevLayoutRef.current = layout;
    if (!cyRef.current || cyRef.current.destroyed()) return;
    runLayoutRef.current(layout, true);
  }, [layout]);

  // 主 Cytoscape 实例构建与生命周期管理
  useEffect(() => {
    const container = wrapRef.current;
    if (!container) return;

    const currentView = viewRef.current;
    if (currentView.nodes.length === 0) {
      cyRef.current = null;
      const canvas = bgCanvasRef.current;
      if (canvas) {
        const ctx = canvas.getContext('2d');
        if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      return;
    }

    const pal = getBrainPalette(themeRef.current);
    const minSize = graphPrefs.nodeScale === 'balanced' ? 6 : 4.5;
    const maxSize = graphPrefs.nodeScale === 'balanced' ? 12 : 10.5;
    const edgeCurve = currentView.largeGraphMode ? 'haystack' : 'bezier';

    const saved = readGraphViewport(scopeKeyRef.current);
    const savedPositions =
      saved && saved.layout === layoutRef.current ? saved.positions : null;
    const matchedSavedCount = savedPositions
      ? currentView.nodes.filter((n) => Boolean(savedPositions[n.id])).length
      : 0;
    const canRestorePositions =
      Boolean(savedPositions) &&
      currentView.nodes.length > 0 &&
      matchedSavedCount / currentView.nodes.length >= 0.55;

    // 若可复用大部分已保存位置，给新增节点一个靠近已保存邻居或已有质心的稳定初始坐标
    let avgX = 0;
    let avgY = 0;
    if (canRestorePositions && savedPositions) {
      let count = 0;
      for (const n of currentView.nodes) {
        const pt = savedPositions[n.id];
        if (pt) {
          avgX += pt.x;
          avgY += pt.y;
          count += 1;
        }
      }
      if (count > 0) {
        avgX /= count;
        avgY /= count;
      }
    }

    const neighborSavedPos = (nodeId: string, fallbackIndex: number): { x: number; y: number } => {
      if (savedPositions) {
        for (const e of currentView.edges) {
          if (e.source === nodeId && savedPositions[e.target]) {
            const p = savedPositions[e.target];
            const angle = (fallbackIndex * 2.39996) % (Math.PI * 2);
            return { x: p.x + Math.cos(angle) * 52, y: p.y + Math.sin(angle) * 52 };
          }
          if (e.target === nodeId && savedPositions[e.source]) {
            const p = savedPositions[e.source];
            const angle = (fallbackIndex * 2.39996) % (Math.PI * 2);
            return { x: p.x + Math.cos(angle) * 52, y: p.y + Math.sin(angle) * 52 };
          }
        }
      }
      const angle = (fallbackIndex * 2.39996) % (Math.PI * 2);
      const radius = 90 + (fallbackIndex % 7) * 24;
      return { x: avgX + Math.cos(angle) * radius, y: avgY + Math.sin(angle) * radius };
    };

    const nodeColorMap = new Map<string, string>();
    const elements: cytoscape.ElementDefinition[] = [
      ...currentView.nodes.map((n, idx) => {
        const solid = pal.types[n.type] ?? pal.types.capture;
        nodeColorMap.set(n.id, solid);
        const deg = currentView.visibleDegree.get(n.id) ?? n.degree;
        const pos =
          canRestorePositions && savedPositions
            ? savedPositions[n.id] ?? neighborSavedPos(n.id, idx)
            : undefined;
        return {
          data: {
            id: n.id,
            type: n.type,
            degree: deg,
            label: shortLabel(n.label, 12),
            hoverLabel: shortLabel(n.label, 22),
            fill: n.contentWithheld ? withAlpha(pal.inkMuted, 0.7) : withAlpha(solid, 0.9),
            activeFill: solid,
            stroke: withAlpha(solid, themeRef.current === 'paper' ? 0.36 : 0.42),
            labelColor: pal.ink,
            mutedLabelColor: pal.inkSecondary,
            halo: pal.labelHalo,
            ringColor: pal.focusRing,
            contentWithheld: Boolean(n.contentWithheld),
            hasContradiction: n.contradictionCount > 0,
            hasPending: n.pendingSuggestionCount > 0,
          },
          ...(pos ? { position: pos } : {}),
        };
      }),
      ...currentView.edges.map((e) => {
        const srcColor = nodeColorMap.get(e.source) ?? pal.types.capture;
        const colors = edgeColorForSemantic(e.semanticType, e.status, pal, srcColor);
        const edgeTag =
          e.status === 'pending'
            ? `AI建议 · ${e.shortLabel}`
            : e.status === 'rejected'
              ? `已失效 · ${e.shortLabel}`
              : e.shortLabel;
        return {
          data: {
            id: e.id,
            source: e.source,
            target: e.target,
            semanticType: e.semanticType,
            status: e.status,
            edgeLabel: edgeTag,
            lineColor: colors.normal,
            activeColor: colors.active,
            labelColor: pal.inkSecondary,
            halo: pal.labelHalo,
          },
        };
      }),
    ];

    const cy = cytoscape({
      container,
      elements,
      wheelSensitivity: 0.22,
      minZoom: 0.18,
      maxZoom: 3.8,
      hideEdgesOnViewport: currentView.largeGraphMode,
      textureOnViewport: currentView.largeGraphMode,
      motionBlur: false,
      pixelRatio: currentView.largeGraphMode ? Math.min(window.devicePixelRatio || 1, 1.5) : 'auto',
      style: [
        {
          selector: 'node',
          style: {
            shape: 'ellipse',
            'background-color': 'data(fill)',
            'background-opacity': 0.94,
            'border-width': 0.65,
            'border-color': 'data(stroke)',
            'border-opacity': 0.72,
            'underlay-opacity': 0,
            'overlay-opacity': 0,
            width: `mapData(degree, 0, 14, ${minSize}, ${maxSize})`,
            height: `mapData(degree, 0, 14, ${minSize}, ${maxSize})`,
            label: 'data(label)',
            'font-family': GRAPH_FONT,
            'font-size': 10,
            'font-weight': 400,
            color: 'data(mutedLabelColor)',
            'text-valign': 'bottom',
            'text-halign': 'center',
            'text-margin-y': 6,
            'text-max-width': '116px',
            'text-wrap': 'none',
            'text-outline-width': 2.2,
            'text-outline-color': 'data(halo)',
            'text-outline-opacity': 0.92,
            'min-zoomed-font-size': 5,
            'transition-property': 'opacity, text-opacity, border-width',
            'transition-duration': 120,
            'transition-timing-function': 'ease-out',
          },
        },
        { selector: 'node[?hasContradiction]', style: { 'border-width': 1.15, 'border-color': pal.edgeContradict, 'border-opacity': 0.9 } },
        { selector: 'node[?contentWithheld]', style: { 'border-style': 'dashed', 'border-width': 1.1, 'border-color': pal.inkMuted } },
        {
          selector: 'edge',
          style: {
            width: 0.72,
            'line-color': 'data(lineColor)',
            'target-arrow-shape': 'none',
            'curve-style': edgeCurve,
            ...(edgeCurve === 'bezier' ? { 'control-point-step-size': 16 } : {}),
            opacity: 0.9,
            'overlay-opacity': 0,
            'font-family': GRAPH_FONT,
            'font-size': 9,
            'font-weight': 400,
            color: 'data(labelColor)',
            'text-outline-width': 2.2,
            'text-outline-color': 'data(halo)',
            'text-outline-opacity': 0.92,
            'transition-property': 'line-color, width, opacity',
            'transition-duration': 120,
            'transition-timing-function': 'ease-out',
          },
        },
        { selector: 'edge[semanticType = "references"], edge[semanticType = "depends_on"]', style: { 'line-style': 'dashed', 'line-dash-pattern': [4, 3] } },
        { selector: 'edge[semanticType = "supports"], edge[semanticType = "evidence"]', style: { width: 0.88 } },
        { selector: 'edge[semanticType = "contradicts"]', style: { width: 1.1, 'line-style': 'dashed', 'line-dash-pattern': [5, 3], 'curve-style': 'bezier' } },
        { selector: 'edge[status = "pending"]', style: { width: 0.98, 'line-style': 'dotted', 'curve-style': 'bezier' } },
        { selector: 'edge[status = "rejected"]', style: { width: 0.75, 'line-style': 'dotted', opacity: 0.52 } },
        { selector: 'edge.hop1', style: { width: 1.35, 'line-color': 'data(activeColor)', label: 'data(edgeLabel)', opacity: 0.98 } },
        { selector: 'edge.hop2', style: { width: 1.0, 'line-color': 'data(activeColor)', opacity: 0.62 } },
        { selector: 'edge.hop3', style: { width: 0.85, 'line-color': 'data(activeColor)', opacity: 0.36 } },
        { selector: 'edge.selectedEdge', style: { width: 1.75, 'line-color': 'data(activeColor)', label: 'data(edgeLabel)', opacity: 1, 'z-index': 12 } },
        { selector: 'node.hop2', style: { opacity: 0.72 } },
        { selector: 'node.hop3', style: { opacity: 0.46 } },
        {
          selector: 'node.hover, node.selectedNode, node.searchHit',
          style: {
            'background-color': 'data(activeFill)',
            'border-width': 1.75,
            'border-color': 'data(ringColor)',
            'border-opacity': 1,
            label: 'data(hoverLabel)',
            color: 'data(labelColor)',
            'font-size': 11,
            'font-weight': 500,
            'text-opacity': 1,
            'z-index': 10,
          },
        },
        { selector: 'node.dim', style: { opacity: 0.11, 'text-opacity': 0 } },
        { selector: 'edge.dim', style: { opacity: 0.04, label: '' } },
        { selector: 'node.hideLabel', style: { 'text-opacity': 0 } },
      ],
      layout: { name: 'preset' },
    });

    // 统一管理：多层关联高亮 + 搜索高亮 + 视口缩放按需标签 LOD
    let lastCompactZoom = 0;
    const syncVisualState = () => {
      if (cy.destroyed()) return;
      const latestView = viewRef.current;
      const hId = hoveredNodeIdRef.current;
      const sNodeId = selectedNodeIdRef.current;
      const sEdgeId = selectedEdgeIdRef.current;
      const hits = searchHitSetRef.current;
      const depth = exploreDepthRef.current;

      cy.batch(() => {
        cy.elements().removeClass('dim hover selectedNode selectedEdge searchHit hop1 hop2 hop3');

        // 搜索命中标记
        hits.forEach((id) => {
          const el = cy.getElementById(id);
          if (el.length > 0) el.addClass('searchHit');
        });

        const revealLabelIds = new Set<string>();
        hits.forEach((id) => revealLabelIds.add(id));

        // 优先级 1：悬停节点（兼容同时已选中另一个节点）
        if (hId && cy.getElementById(hId).length > 0) {
          const hEl = cy.getElementById(hId);
          hEl.addClass('hover');
          revealLabelIds.add(hId);

          const hExp = computeMultiHopExploration(hId, latestView.nodes, latestView.edges, 1);
          const keepNodes = new Set<string>([hId]);
          const keepEdges = new Set<string>();

          hExp.hopByNodeId.forEach((hop, id) => {
            keepNodes.add(id);
            if (hop <= 1) revealLabelIds.add(id);
          });
          hExp.hopByEdgeId.forEach((_, eid) => keepEdges.add(eid));

          if (sNodeId && sNodeId !== hId && cy.getElementById(sNodeId).length > 0) {
            const sEl = cy.getElementById(sNodeId);
            sEl.addClass('selectedNode');
            revealLabelIds.add(sNodeId);
            const sExp = computeMultiHopExploration(
              sNodeId,
              latestView.nodes,
              latestView.edges,
              depth
            );
            sExp.hopByNodeId.forEach((hop, id) => {
              keepNodes.add(id);
              if (hop === 1) revealLabelIds.add(id);
              if (hop === 2 && !hExp.hopByNodeId.has(id)) cy.getElementById(id).addClass('hop2');
              if (hop === 3 && !hExp.hopByNodeId.has(id)) cy.getElementById(id).addClass('hop3');
            });
            sExp.hopByEdgeId.forEach((hop, eid) => {
              keepEdges.add(eid);
              const eEl = cy.getElementById(eid);
              if (hop === 1) eEl.addClass('hop1');
              else if (hop === 2) eEl.addClass('hop2');
              else eEl.addClass('hop3');
            });
          }

          hExp.hopByEdgeId.forEach((_, eid) => {
            cy.getElementById(eid).removeClass('hop2 hop3').addClass('hop1');
          });

          cy.elements().addClass('dim');
          keepNodes.forEach((id) => cy.getElementById(id).removeClass('dim'));
          keepEdges.forEach((eid) => cy.getElementById(eid).removeClass('dim'));
        } else if (sEdgeId && cy.getElementById(sEdgeId).length > 0) {
          // 优先级 2：选中连线（查看关系来源与建立原因）
          const eEl = cy.getElementById(sEdgeId);
          const src = eEl.source();
          const tgt = eEl.target();
          cy.elements().addClass('dim');
          eEl.removeClass('dim').addClass('selectedEdge');
          src.removeClass('dim').addClass('selectedNode');
          tgt.removeClass('dim').addClass('selectedNode');
          revealLabelIds.add(src.id());
          revealLabelIds.add(tgt.id());
        } else if (sNodeId && cy.getElementById(sNodeId).length > 0) {
          // 优先级 3：选中节点的多层（1/2/3 跳）关联高亮
          const sEl = cy.getElementById(sNodeId);
          sEl.addClass('selectedNode');
          revealLabelIds.add(sNodeId);
          const exp = computeMultiHopExploration(
            sNodeId,
            latestView.nodes,
            latestView.edges,
            depth
          );
          cy.elements().addClass('dim');
          exp.hopByNodeId.forEach((hop, id) => {
            const el = cy.getElementById(id);
            el.removeClass('dim');
            if (hop === 1) revealLabelIds.add(id);
            else if (hop === 2) el.addClass('hop2');
            else if (hop === 3) el.addClass('hop3');
          });
          exp.hopByEdgeId.forEach((hop, eid) => {
            const eEl = cy.getElementById(eid);
            eEl.removeClass('dim');
            if (hop === 1) eEl.addClass('hop1');
            else if (hop === 2) eEl.addClass('hop2');
            else eEl.addClass('hop3');
          });
        } else if (hits.size > 0) {
          // 优先级 4：搜索命中聚焦
          const keepNodes = new Set<string>();
          const keepEdges = new Set<string>();
          hits.forEach((id) => {
            const el = cy.getElementById(id);
            if (el.length === 0) return;
            keepNodes.add(id);
            el.connectedEdges().forEach((e) => {
              keepEdges.add(e.id());
              keepNodes.add(e.source().id());
              keepNodes.add(e.target().id());
            });
          });
          if (keepNodes.size > 0) {
            cy.elements().addClass('dim');
            keepNodes.forEach((id) => cy.getElementById(id).removeClass('dim'));
            keepEdges.forEach((eid) => cy.getElementById(eid).removeClass('dim').addClass('hop1'));
          }
        }

        // 缩放 + 视口按需标签 LOD：节点较少（<=28）时默认展示精简标签，密集图谱按缩放配额按需显现
        const zoom = cy.zoom();
        const totalNodes = cy.nodes().length;
        // 手机全景可缩到 30% 左右，避免标题、点击目标随网络一起缩成几像素。
        const compact = totalNodes <= 28 && cy.width() < 620 && zoom < 1.1;
        const compactZoom = compact ? Math.round(zoom * 100) / 100 : 0;
        if (lastCompactZoom !== compactZoom) {
          lastCompactZoom = compactZoom;
          if (compact) {
            cy.nodes().forEach((node) => {
              const size = (10 + Math.min(6, Number(node.data('degree')) || 0)) / zoom;
              node.style({
                'font-size': 11 / zoom, 'text-margin-y': 5 / zoom, 'text-outline-width': 1.6 / zoom,
                width: size, height: size, 'text-max-width': 112 / zoom, 'text-wrap': 'ellipsis',
                color: node.data('labelColor'),
              });
            });
          } else {
            cy.nodes().removeStyle('font-size text-margin-y text-outline-width width height text-max-width text-wrap color');
          }
        }
        const showZoomedLabels =
          compact || zoom >= labelThresholdRef.current || (totalNodes <= 28 && zoom >= 0.72);
        cy.nodes().addClass('hideLabel');

        if (showZoomedLabels) {
          const ext = cy.extent();
          const pad = 40 / Math.max(zoom, 0.25);
          const inViewport: Array<{ el: cytoscape.NodeSingular; score: number }> = [];
          cy.nodes().forEach((n) => {
            if (n.hasClass('dim')) return;
            const pos = n.position();
            if (
              pos.x >= ext.x1 - pad &&
              pos.x <= ext.x2 + pad &&
              pos.y >= ext.y1 - pad &&
              pos.y <= ext.y2 + pad
            ) {
              const deg = Number(n.data('degree') || 0);
              const bonus =
                (revealLabelIds.has(n.id()) ? 1000 : 0) +
                (n.data('hasContradiction') ? 30 : 0) +
                (n.data('hasPending') ? 20 : 0);
              inViewport.push({ el: n, score: deg + bonus });
            }
          });
          inViewport.sort((a, b) => b.score - a.score);
          const budget = zoom >= 1.9 ? latestView.viewportLabelBudget * 2 : latestView.viewportLabelBudget;
          const pan = cy.pan();
          const placedRects: Array<[number, number, number, number]> = [];
          const overlaps = (r: [number, number, number, number]) =>
            placedRects.some((p) => r[0] < p[2] && r[2] > p[0] && r[1] < p[3] && r[3] > p[1]);
          let shown = 0;
          for (let i = 0; i < inViewport.length && shown < budget; i += 1) {
            const el = inViewport[i].el;
            const forced = revealLabelIds.has(el.id());
            const mp = el.position();
            const sx = mp.x * zoom + pan.x;
            const sy = mp.y * zoom + pan.y;
            const textLen = String(el.data('label') ?? '').length;
            const lw = Math.min(126, Math.max(36, textLen * (compact ? 11 : 10.2 * zoom) + 12));
            const top = sy + ((el.height() || 6) * zoom) / 2 + 4;
            const rect: [number, number, number, number] = [sx - lw / 2, top, sx + lw / 2, top + 18];
            if (!forced && overlaps(rect)) continue;
            placedRects.push(rect);
            el.removeClass('hideLabel');
            shown += 1;
          }
        }

        revealLabelIds.forEach((id) => {
          const el = cy.getElementById(id);
          if (el.length > 0 && !el.hasClass('dim')) {
            el.removeClass('hideLabel');
          }
        });
      });
    };

    syncVisualStateRef.current = syncVisualState;

    // 事件驱动静态底纹 + 克制 1px 选中/悬停定位环（无科幻发光、无持续空转 RAF）
    const drawOverlay = () => {
      const canvas = bgCanvasRef.current;
      const wrap = wrapRef.current;
      if (!canvas || !wrap || cy.destroyed()) return;
      const w = wrap.clientWidth;
      const h = wrap.clientHeight;
      if (w <= 0 || h <= 0) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.round(w * dpr);
      const targetH = Math.round(h * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      const activePalette = getBrainPalette(themeRef.current);
      ctx.save();
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, w, h);

      const pan = cy.pan();
      const zoom = cy.zoom();

      // 极淡静态微点纸面/深空纹理
      const step = Math.max(24, Math.min(54, 34 * zoom));
      const offsetX = ((pan.x % step) + step) % step;
      const offsetY = ((pan.y % step) + step) % step;
      ctx.fillStyle = activePalette.dotGrid;
      for (let gx = offsetX; gx < w; gx += step) {
        for (let gy = offsetY; gy < h; gy += step) {
          ctx.fillRect(gx, gy, 1.15, 1.15);
        }
      }

      // 仅对当前选中或悬停的细小节点绘制 1px 纯平细环（无阴影、无发光、无波纹）
      const drawQuietRing = (nodeId: string, primary: boolean) => {
        const el = cy.getElementById(nodeId);
        if (!el || el.length === 0) return;
        const mp = el.position();
        const sx = mp.x * zoom + pan.x;
        const sy = mp.y * zoom + pan.y;
        const type = (el.data('type') as GraphNodeType) ?? 'capture';
        const color = activePalette.types[type] ?? activePalette.types.capture;
        const baseR = ((el.width() || 6) * zoom) / 2;
        ctx.strokeStyle = withAlpha(color, primary ? 0.52 : 0.28);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(sx, sy, Math.max(baseR + 4.5, 7), 0, Math.PI * 2);
        ctx.stroke();
      };

      if (selectedNodeIdRef.current) drawQuietRing(selectedNodeIdRef.current, true);
      if (hoveredNodeIdRef.current && hoveredNodeIdRef.current !== selectedNodeIdRef.current) {
        drawQuietRing(hoveredNodeIdRef.current, false);
      }

      ctx.restore();
    };

    drawOverlayRef.current = drawOverlay;

    // 仅在拖拽期间按需运行的局部弹簧物理引擎（节点数 > 200 自动关闭防卡顿；静止即停，零空转）
    let physicsRafId: number | null = null;
    let grabbedId: string | null = null;
    let settleUntil = 0;
    const velMap = new Map<string, { vx: number; vy: number }>();

    const stopPhysicsLoop = () => {
      if (physicsRafId !== null) {
        window.cancelAnimationFrame(physicsRafId);
        physicsRafId = null;
      }
    };

    const stepLocalPhysics = (now: number) => {
      if (cy.destroyed()) {
        stopPhysicsLoop();
        return;
      }
      const count = cy.nodes().length;
      const shouldRun =
        physicsEnabledRef.current &&
        count > 1 &&
        count <= 200 &&
        (Boolean(grabbedId) || now < settleUntil);

      if (!shouldRun) {
        stopPhysicsLoop();
        drawOverlay();
        return;
      }

      // 若正在拖拽某节点，仅对 2 跳局部邻域施加弹簧牵引；若是舒展脉冲则对全图施加短时柔和排斥
      const localSet = new Set<string>();
      if (grabbedId) {
        const gEl = cy.getElementById(grabbedId);
        if (gEl.length > 0) {
          localSet.add(grabbedId);
          const hop1 = gEl.neighborhood('node');
          hop1.forEach((n) => {
            localSet.add(n.id());
            n.neighborhood('node').forEach((n2) => {
              localSet.add(n2.id());
            });
          });
        }
      }

      const targetNodes =
        grabbedId && localSet.size > 1
          ? cy.nodes().filter((n) => localSet.has(n.id()))
          : cy.nodes();

      const positions = new Map<string, { x: number; y: number }>();
      const forces = new Map<string, { fx: number; fy: number }>();
      targetNodes.forEach((n) => {
        const pos = n.position();
        positions.set(n.id(), { x: pos.x, y: pos.y });
        forces.set(n.id(), { fx: 0, fy: 0 });
      });

      const idealLen = count <= 12 ? 156 : count <= 28 ? 124 : 84;
      cy.edges().forEach((e) => {
        const sId = e.source().id();
        const tId = e.target().id();
        const pS = positions.get(sId);
        const pT = positions.get(tId);
        if (!pS || !pT) return;
        const dx = pT.x - pS.x;
        const dy = pT.y - pS.y;
        const dist = Math.hypot(dx, dy) || 1;
        const diff = dist - idealLen;
        const k = sId === grabbedId || tId === grabbedId ? 0.055 : 0.02;
        const ux = (dx / dist) * diff * k;
        const uy = (dy / dist) * diff * k;
        if (sId !== grabbedId) {
          const fs = forces.get(sId)!;
          fs.fx += ux;
          fs.fy += uy;
        }
        if (tId !== grabbedId) {
          const ft = forces.get(tId)!;
          ft.fx -= ux;
          ft.fy -= uy;
        }
      });

      const arr = targetNodes.toArray();
      const minSep = count <= 12 ? (grabbedId ? 96 : 132) : count <= 28 ? (grabbedId ? 76 : 104) : grabbedId ? 54 : 68;
      for (let i = 0; i < arr.length; i += 1) {
        const idA = arr[i].id();
        const pA = positions.get(idA)!;
        for (let j = i + 1; j < arr.length; j += 1) {
          const idB = arr[j].id();
          const pB = positions.get(idB)!;
          const dx = pB.x - pA.x;
          const dy = pB.y - pA.y;
          const distSq = dx * dx + dy * dy;
          if (distSq > minSep * minSep || distSq < 0.01) continue;
          const dist = Math.sqrt(distSq);
          const push = ((minSep - dist) / minSep) * (grabbedId ? 1.3 : 2.1);
          const ux = (dx / dist) * push;
          const uy = (dy / dist) * push;
          if (idA !== grabbedId) {
            const fA = forces.get(idA)!;
            fA.fx -= ux;
            fA.fy -= uy;
          }
          if (idB !== grabbedId) {
            const fB = forces.get(idB)!;
            fB.fx += ux;
            fB.fy += uy;
          }
        }
      }

      const damping = 0.76;
      const maxStep = 7;
      let moved = false;
      cy.batch(() => {
        targetNodes.forEach((n) => {
          const id = n.id();
          if (id === grabbedId || n.grabbed()) return;
          const f = forces.get(id)!;
          const v = velMap.get(id) ?? { vx: 0, vy: 0 };
          v.vx = (v.vx + f.fx) * damping;
          v.vy = (v.vy + f.fy) * damping;
          const speed = Math.hypot(v.vx, v.vy);
          if (speed > maxStep) {
            v.vx = (v.vx / speed) * maxStep;
            v.vy = (v.vy / speed) * maxStep;
          }
          velMap.set(id, v);
          if (speed > 0.09) {
            const pos = positions.get(id)!;
            n.position({ x: pos.x + v.vx, y: pos.y + v.vy });
            moved = true;
          }
        });
      });

      drawOverlay();
      if (moved || grabbedId || now < settleUntil) {
        physicsRafId = window.requestAnimationFrame(stepLocalPhysics);
      } else {
        stopPhysicsLoop();
      }
    };

    const ensurePhysicsLoop = () => {
      if (physicsRafId === null) {
        physicsRafId = window.requestAnimationFrame(stepLocalPhysics);
      }
    };

    startPhysicsPulseRef.current = () => {
      setPhysicsEnabled(true);
      physicsEnabledRef.current = true;
      settleUntil = performance.now() + 560;
      ensurePhysicsLoop();
    };

    // Cytoscape 事件绑定
    cy.on('tap', 'node', (evt) => {
      const id = evt.target.id();
      const node = nodeByIdRef.current.get(id) ?? null;
      selectedNodeIdRef.current = id;
      selectedEdgeIdRef.current = null;
      onSelectEdge(null);
      onSelectNode(node);
      syncVisualState();
      drawOverlay();
    });

    cy.on('tap', 'edge', (evt) => {
      const id = evt.target.id();
      const edge = edgeByIdRef.current.get(id) ?? null;
      selectedEdgeIdRef.current = id;
      selectedNodeIdRef.current = null;
      onSelectNode(null);
      onSelectEdge(edge);
      syncVisualState();
      drawOverlay();
    });

    cy.on('tap', (evt) => {
      if (evt.target === cy) {
        selectedNodeIdRef.current = null;
        selectedEdgeIdRef.current = null;
        onSelectNode(null);
        onSelectEdge(null);
        syncVisualState();
        drawOverlay();
      }
    });

    cy.on('mouseover', 'node', (evt) => {
      const id = evt.target.id();
      hoveredNodeIdRef.current = id;
      setHoveredEdge(null);
      setHoveredNode(nodeByIdRef.current.get(id) ?? null);
      setCursorMode((prev) => (prev === 'grabbing' ? 'grabbing' : 'pointer'));
      syncVisualState();
      drawOverlay();
    });

    cy.on('mouseout', 'node', () => {
      hoveredNodeIdRef.current = null;
      setHoveredNode(null);
      setCursorMode((prev) => (prev === 'grabbing' ? 'grabbing' : 'default'));
      syncVisualState();
      drawOverlay();
    });

    cy.on('mouseover', 'edge', (evt) => {
      const id = evt.target.id();
      setHoveredEdge(edgeByIdRef.current.get(id) ?? null);
      setCursorMode((prev) => (prev === 'grabbing' ? 'grabbing' : 'pointer'));
    });

    cy.on('mouseout', 'edge', () => {
      setHoveredEdge(null);
      setCursorMode((prev) => (prev === 'grabbing' ? 'grabbing' : 'default'));
    });

    cy.on('dbltap', 'node', (evt) => {
      const id = evt.target.id();
      const node = nodeByIdRef.current.get(id);
      if (node?.href) onOpenNode(node);
    });

    cy.on('grab', 'node', (evt) => {
      grabbedId = evt.target.id();
      setCursorMode('grabbing');
      if (physicsEnabledRef.current && cy.nodes().length <= 200) {
        settleUntil = performance.now() + 480;
        ensurePhysicsLoop();
      }
    });

    cy.on('drag', 'node', () => {
      drawOverlay();
      if (physicsEnabledRef.current && cy.nodes().length <= 200) {
        settleUntil = performance.now() + 420;
        ensurePhysicsLoop();
      }
    });

    cy.on('free', 'node', () => {
      grabbedId = null;
      setCursorMode(hoveredNodeIdRef.current ? 'pointer' : 'default');
      if (physicsEnabledRef.current && cy.nodes().length <= 200) {
        settleUntil = performance.now() + 440;
        ensurePhysicsLoop();
      }
      scheduleSaveViewport(cy);
    });

    const handleViewportMove = () => {
      const pct = Math.round(cy.zoom() * 100);
      setZoomPct(pct);
      onZoomChange?.(pct);
      drawOverlay();
      if (lodTimerRef.current !== null) window.clearTimeout(lodTimerRef.current);
      lodTimerRef.current = window.setTimeout(() => {
        lodTimerRef.current = null;
        syncVisualState();
      }, 90);
      scheduleSaveViewport(cy);
    };

    cy.on('zoom', handleViewportMove);
    cy.on('pan', handleViewportMove);

    const applyComfortableCenter = (targetCy: cytoscape.Core, animate = false) => {
      if (targetCy.destroyed() || targetCy.elements().length === 0) return;
      const vp = computeComfortableViewport(targetCy);
      if (!vp) return;
      const dur = animate ? animMs(220) : 0;
      if (dur === 0) {
        targetCy.viewport(vp);
        const pct = Math.round(targetCy.zoom() * 100);
        setZoomPct(pct);
        onZoomChange?.(pct);
        syncVisualState();
        drawOverlay();
      } else {
        targetCy.animate({
          zoom: vp.zoom,
          pan: vp.pan,
          duration: dur,
          complete: () => {
            if (targetCy.destroyed()) return;
            syncVisualState();
            drawOverlay();
          },
        });
      }
    };

    const runOrganicLayout = (mode: GraphLayoutMode, ignoreSaved = false) => {
      if (cy.destroyed()) return;
      if (ignoreSaved) {
        clearGraphViewport(scopeKeyRef.current);
        setRestoredFromCache(false);
      }
      layoutRunningRef.current = true;
      const l = cy.layout(
        buildAdaptiveLayoutOptions(mode, cy.nodes().length, viewRef.current.largeGraphMode, cy.width(), cy.height())
      );
      l.one('layoutstop', () => {
        layoutRunningRef.current = false;
        if (cy.destroyed()) return;
        spreadSparseLayoutIfNeeded(cy);
        applyComfortableCenter(cy, false);
        scheduleSaveViewport(cy);
      });
      l.run();
    };

    runLayoutRef.current = runOrganicLayout;
    cyRef.current = cy;
    (window as unknown as { __cy?: cytoscape.Core }).__cy = cy;

    if (canRestorePositions && saved) {
      cy.viewport({ zoom: saved.zoom, pan: saved.pan });
      const n = cy.nodes().length;
      const mbb = cy.nodes().boundingBox({ includeLabels: false, includeOverlays: false });
      const crampedCache = n >= 2 && n <= 28 && Math.hypot(mbb.w, mbb.h) / Math.sqrt(n) < 72;
      if (crampedCache) {
        setRestoredFromCache(false);
        runOrganicLayout(layoutRef.current, true);
      } else if (isViewportOffCenterOrClipped(cy)) {
        applyComfortableCenter(cy, false);
        setRestoredFromCache(false);
        scheduleSaveViewport(cy);
      } else {
        const pct = Math.round(cy.zoom() * 100);
        setZoomPct(pct);
        onZoomChange?.(pct);
        setRestoredFromCache(true);
        syncVisualState();
        drawOverlay();
      }
    } else {
      setRestoredFromCache(false);
      runOrganicLayout(layoutRef.current, false);
    }

    let lastW = container.clientWidth;
    let lastH = container.clientHeight;
    let resizeTimer: number | null = null;
    const ro = new ResizeObserver(() => {
      if (cy.destroyed()) return;
      const nextW = container.clientWidth;
      const nextH = container.clientHeight;
      cy.resize();
      if (nextW > 40 && nextH > 40) {
        if (lastW <= 40 || lastH <= 40) {
          applyComfortableCenter(cy, false);
        } else if (nextW !== lastW || nextH !== lastH) {
          cy.panBy({ x: (nextW - lastW) / 2, y: (nextH - lastH) / 2 });
          if (!layoutRunningRef.current && isViewportOffCenterOrClipped(cy)) {
            applyComfortableCenter(cy, false);
          }
        }
        lastW = nextW;
        lastH = nextH;
      }
      drawOverlay();
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(() => {
        if (!cy.destroyed()) syncVisualState();
      }, 120);
    });
    ro.observe(container);

    return () => {
      stopPhysicsLoop();
      if (saveTimerRef.current !== null) { window.clearTimeout(saveTimerRef.current); saveTimerRef.current = null; }
      if (lodTimerRef.current !== null) { window.clearTimeout(lodTimerRef.current); lodTimerRef.current = null; }
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      ro.disconnect();
      cy.destroy();
      cyRef.current = null;
      delete (window as unknown as { __cy?: cytoscape.Core }).__cy;
    };
    // 仅在真实图结构签名、焦点节点或视图范围变化时重建
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [structureKey, scopeKey, focusNodeId]);

  // 画布专属快捷键（+ / - / 0 / Esc，严格跳过输入态与 IME 组字态）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)
      ) {
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const cy = cyRef.current;
      if (!cy || cy.destroyed()) return;

      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        zoomAtCenter(cy, 1.22);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        zoomAtCenter(cy, 0.82);
      } else if (e.key === '0') {
        e.preventDefault();
        const vp = computeComfortableViewport(cy);
        if (!vp) return;
        const dur = animMs(220);
        if (dur === 0) cy.viewport(vp);
        else cy.animate({ zoom: vp.zoom, pan: vp.pan, duration: dur });
      } else if (e.key === 'Escape' && (selectedNodeIdRef.current || selectedEdgeIdRef.current)) {
        selectedNodeIdRef.current = null;
        selectedEdgeIdRef.current = null;
        onSelectNode(null);
        onSelectEdge(null);
        syncVisualStateRef.current();
        drawOverlayRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onSelectEdge, onSelectNode]);

  useImperativeHandle(
    ref,
    () => ({
      fitAll() {
        const cy = cyRef.current;
        if (!cy || cy.destroyed() || cy.elements().length === 0) return;
        const vp = computeComfortableViewport(cy);
        if (!vp) return;
        const dur = animMs(220);
        if (dur === 0) cy.viewport(vp);
        else cy.animate({ zoom: vp.zoom, pan: vp.pan, duration: dur });
      },
      zoomIn() { if (cyRef.current) zoomAtCenter(cyRef.current, 1.22); },
      zoomOut() { if (cyRef.current) zoomAtCenter(cyRef.current, 0.82); },
      focusNode(nodeId: string, selectNode = true) {
        const cy = cyRef.current;
        if (!cy || cy.destroyed()) return;
        const el = cy.getElementById(nodeId);
        if (el.length === 0) return;
        if (selectNode) {
          selectedNodeIdRef.current = nodeId;
          selectedEdgeIdRef.current = null;
          onSelectEdge(null);
          onSelectNode(nodeByIdRef.current.get(nodeId) ?? null);
        }
        const targetZoom = Math.min(2.2, Math.max(cy.zoom(), labelThresholdRef.current + 0.15));
        const dur = animMs(260);
        if (dur === 0) {
          cy.zoom(targetZoom);
          cy.center(el);
        } else {
          cy.animate({
            center: { eles: el },
            zoom: targetZoom,
            duration: dur,
          });
        }
        syncVisualStateRef.current();
        drawOverlayRef.current();
      },
      focusEdge(edgeId: string) {
        const cy = cyRef.current;
        if (!cy || cy.destroyed()) return;
        const el = cy.getElementById(edgeId);
        if (el.length === 0) return;
        selectedEdgeIdRef.current = edgeId;
        selectedNodeIdRef.current = null;
        onSelectNode(null);
        onSelectEdge(edgeByIdRef.current.get(edgeId) ?? null);
        const pair = el.connectedNodes().union(el);
        const dur = animMs(260);
        if (dur === 0) cy.fit(pair, 96);
        else cy.animate({ fit: { eles: pair, padding: 96 }, duration: dur });
        syncVisualStateRef.current();
        drawOverlayRef.current();
      },
      focusSearchHits(nodeIds: string[]) {
        const cy = cyRef.current;
        if (!cy || cy.destroyed()) return;
        searchHitSetRef.current = new Set(nodeIds);
        syncVisualStateRef.current();
        const eles = cy.nodes().filter((n) => searchHitSetRef.current.has(n.id()));
        if (eles.length > 0) {
          const dur = animMs(260);
          if (dur === 0) cy.fit(eles, 84);
          else cy.animate({ fit: { eles, padding: 84 }, duration: dur });
        }
        drawOverlayRef.current();
      },
      clearSearchHits() {
        searchHitSetRef.current = new Set();
        syncVisualStateRef.current();
        drawOverlayRef.current();
      },
      nudge() {
        startPhysicsPulseRef.current();
      },
      resetSavedLayout() {
        runLayoutRef.current(layoutRef.current, true);
      },
    }),
    [onSelectEdge, onSelectNode]
  );

  const pal = getBrainPalette(theme);
  const selectedNode = selectedNodeId ? nodeById.get(selectedNodeId) ?? null : null;

  return (
    <div
      className={`v2-graphWrap ${styles.stageShell}`}
      data-theme={theme}
      data-has-left-toggle={onToggleLeftPanel ? 'true' : undefined}
    >
      <canvas ref={bgCanvasRef} className={styles.fxCanvas} aria-hidden="true" />
      <div
        ref={wrapRef}
        className={`v2-graphCanvas ${styles.cyStage}`}
        data-cursor={cursorMode}
        aria-label="个人知识大脑网络画布"
      />

      {/* 悬停节点时的轻柔纯平预览卡 */}
      {hoveredNode && (
        <div
          className={styles.hoverCard}
          style={{ '--hover-color': pal.types[hoveredNode.type] } as CSSProperties}
        >
          <div className={styles.hoverCardHead}>
            <span className={styles.hoverTypeTag}>
              <span
                className={styles.hoverDot}
                style={{ backgroundColor: pal.types[hoveredNode.type] }}
              />
              {NODE_TYPE_LABEL[hoveredNode.type]}
            </span>
            <span className={styles.hoverMeta}>
              关联 {view.visibleDegree.get(hoveredNode.id) ?? hoveredNode.degree}
              {hoveredNode.createdAt > 0
                ? ` · ${dayLabel(hoveredNode.createdAt, tz, todayDateKey(tz))}`
                : ''}
            </span>
          </div>
          <p className={styles.hoverTitle}>{hoveredNode.label}</p>
          {(hoveredNode.contradictionCount > 0 ||
            hoveredNode.pendingSuggestionCount > 0 ||
            hoveredNode.contentWithheld) && (
            <div className={styles.hoverSignals}>
              {hoveredNode.contradictionCount > 0 && (
                <span className={styles.signalWarn}>矛盾 {hoveredNode.contradictionCount}</span>
              )}
              {hoveredNode.pendingSuggestionCount > 0 && (
                <span className={styles.signalPending}>
                  AI 待确认 {hoveredNode.pendingSuggestionCount}
                </span>
              )}
              {hoveredNode.contentWithheld && (
                <span className={styles.signalMuted}>来源已删 · 正文撤下</span>
              )}
            </div>
          )}
          <p className={styles.hoverHint}>单击锁定多层脉络 · 拖拽微调位置 · 双击打开原文</p>
        </div>
      )}

      {/* 悬停连线时的轻柔关系溯源提示 */}
      {!hoveredNode && hoveredEdge && (
        <div className={styles.hoverCard}>
          <div className={styles.hoverCardHead}>
            <span className={styles.hoverTypeTag}>{hoveredEdge.shortLabel}</span>
            <span className={styles.hoverMeta}>
              {ORIGIN_LABEL[hoveredEdge.origin]} · {STATUS_LABEL[hoveredEdge.status]}
            </span>
          </div>
          <p className={styles.hoverTitle}>{hoveredEdge.basis}</p>
          <p className={styles.hoverHint}>点击连线查看完整溯源与确认操作</p>
        </div>
      )}

      {/* 左上角「探索与筛选」折叠开关（与右上角检视栏按钮对称） */}
      {onToggleLeftPanel && (
        <div className={styles.canvasTopLeft}>
          <button
            type="button"
            className={`${styles.inspectorPillBtn} ${leftPanelOpen ? styles.inspectorPillBtnActive : ''}`}
            onClick={onToggleLeftPanel}
            aria-expanded={Boolean(leftPanelOpen)}
            title={leftPanelOpen ? '收起左侧探索与筛选栏' : '展开左侧探索与筛选栏'}
            data-testid="graph-filter-toggle"
          >
            <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="2.5" />
              <path d="M9 4v16" />
            </svg>
            <span>{leftPanelOpen ? '收起筛选' : '探索与筛选'}</span>
          </button>
        </div>
      )}

      {/* 右上角 macOS 毛玻璃检视栏开关（延续拾念 1.75px 单色几何线性图标） */}
      {onToggleRightPanel && (
        <div className={styles.canvasTopRight}>
          <button
            type="button"
            className={`${styles.inspectorPillBtn} ${rightPanelOpen ? styles.inspectorPillBtnActive : ''}`}
            onClick={onToggleRightPanel}
            aria-expanded={Boolean(rightPanelOpen)}
            title={rightPanelOpen ? '收起右侧检视面板' : '展开右侧检视面板'}
            data-testid="graph-inspector-toggle"
          >
            <svg width="13.5" height="13.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="4" width="18" height="16" rx="2.5" />
              <path d="M15 4v16" />
            </svg>
            <span>{inspectorTitle ?? '大脑概览'}</span>
          </button>
        </div>
      )}

      {/* 左下角极简状态提示 */}
      <div className={styles.canvasHintPill} aria-hidden="true">
        <span className={styles.hintDot} />
        <span>
          {view.largeGraphMode
            ? '大规模按需渲染模式 · 缩放时自动降载'
            : restoredFromCache
              ? '已恢复上次布局与视角'
              : physicsEnabled
                ? '拖拽节点可牵引邻域 · 双击打开原文'
                : '静态定位模式 · 双击打开原文'}
        </span>
      </div>

      {/* 右下角纯平克制交互控制条 */}
      <div className={styles.canvasHud} role="toolbar" aria-label="图谱画布交互控制">
        {!view.largeGraphMode && (
          <>
            <button
              type="button"
              className={`${styles.hudBtn} ${physicsEnabled ? styles.hudBtnActive : ''}`}
              onClick={() => setPhysicsEnabled((v) => !v)}
              title={physicsEnabled ? '关闭拖拽局部弹簧牵引' : '开启拖拽局部弹簧牵引'}
            >
              <span>牵引</span>
            </button>
            <button
              type="button"
              className={styles.hudBtn}
              onClick={() => startPhysicsPulseRef.current()}
              title="轻柔舒展当前局部密集节点"
            >
              舒展
            </button>
            <span className={styles.hudSep} aria-hidden="true" />
          </>
        )}
        <button
          type="button"
          className={styles.hudBtn}
          onClick={() => { if (cyRef.current) zoomAtCenter(cyRef.current, 0.82); }}
          aria-label="缩小画布"
          title="缩小 (-)"
        >
          −
        </button>
        <button
          type="button"
          className={styles.hudBtn}
          onClick={() => {
            const cy = cyRef.current;
            if (!cy || cy.destroyed() || cy.elements().length === 0) return;
            const vp = computeComfortableViewport(cy);
            if (vp) cy.animate({ zoom: vp.zoom, pan: vp.pan, duration: 220 });
          }}
          title="点击居中适应全景 (0)"
        >
          {zoomPct}%
        </button>
        <button
          type="button"
          className={styles.hudBtn}
          onClick={() => { if (cyRef.current) zoomAtCenter(cyRef.current, 1.22); }}
          aria-label="放大画布"
          title="放大 (+)"
        >
          +
        </button>
        <span className={styles.hudSep} aria-hidden="true" />
        <button
          type="button"
          className={styles.hudBtn}
          onClick={() => runLayoutRef.current(layoutRef.current, true)}
          title="清除当前视图缓存坐标并重新自然聚类"
        >
          重排
        </button>
        {selectedNode && (
          <button
            type="button"
            className={styles.hudBtn}
            onClick={() => {
              const cy = cyRef.current;
              if (!cy || cy.destroyed()) return;
              const el = cy.getElementById(selectedNode.id);
              if (el.length === 0) return;
              cy.animate({ fit: { eles: el.closedNeighborhood(), padding: 80 }, duration: 260 });
            }}
            title="聚焦到当前选中节点及直接邻域"
          >
            邻域
          </button>
        )}
      </div>
    </div>
  );
});

export default GraphCanvas;
