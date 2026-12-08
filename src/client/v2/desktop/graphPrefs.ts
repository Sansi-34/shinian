/**
 * 知识大脑视觉与探索偏好 + 布局与视口状态持久化（纯前端本机 UI 偏好，不修改任何业务数据）。
 * 由设置页「知识网络」分组与 GraphV2Page 共享同步。
 */
import { useEffect, useState } from 'react';

export type GraphNodeScale = 'fine' | 'balanced';
export type GraphLayoutMode = 'fcose' | 'cluster' | 'concentric' | 'circle';

export interface GraphVisualPrefs {
  nodeScale: GraphNodeScale;
  labelZoomThreshold: number; // 0.9 | 1.15 | 1.45
  defaultIncludeArchived: boolean;
  defaultPhysics: boolean;
}

export interface GraphViewportSnapshot {
  layout: GraphLayoutMode;
  zoom: number;
  pan: { x: number; y: number };
  /** 仅保存稳定后的有限节点坐标，用于回到同一知识地图时保持空间记忆 */
  positions: Record<string, { x: number; y: number }>;
  updatedAt: number;
}

export interface GraphUiStateSnapshot {
  layout: GraphLayoutMode;
  hideOrphans: boolean;
  showPendingRelations: boolean;
  showRejectedRelations: boolean;
  onlyContradictions: boolean;
  exploreDepth: 1 | 2 | 3;
}

const KEY = 'shinian.graph-visual-prefs.v1';
const EVT = 'shinian:graph-visual-prefs';
const VIEWPORT_STORE_KEY = 'shinian.graph-viewports.v1';
const UI_STATE_KEY = 'shinian.graph-ui-state.v1';
const MAX_VIEWPORT_SCOPES = 18;
const MAX_SAVED_POSITIONS = 700;

export const DEFAULT_GRAPH_PREFS: GraphVisualPrefs = {
  nodeScale: 'fine',
  labelZoomThreshold: 1.15,
  defaultIncludeArchived: false,
  defaultPhysics: true,
};

export const DEFAULT_GRAPH_UI_STATE: GraphUiStateSnapshot = {
  layout: 'fcose',
  hideOrphans: false,
  showPendingRelations: true,
  showRejectedRelations: false,
  onlyContradictions: false,
  exploreDepth: 1,
};

function isValidLayoutMode(value: unknown): value is GraphLayoutMode {
  return value === 'fcose' || value === 'cluster' || value === 'concentric' || value === 'circle';
}

export function readGraphVisualPrefs(): GraphVisualPrefs {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return DEFAULT_GRAPH_PREFS;
    const parsed = JSON.parse(raw) as Partial<GraphVisualPrefs>;
    const nodeScale: GraphNodeScale = parsed.nodeScale === 'balanced' ? 'balanced' : 'fine';
    const threshold =
      typeof parsed.labelZoomThreshold === 'number' &&
      parsed.labelZoomThreshold >= 0.7 &&
      parsed.labelZoomThreshold <= 2.2
        ? parsed.labelZoomThreshold
        : DEFAULT_GRAPH_PREFS.labelZoomThreshold;
    return {
      nodeScale,
      labelZoomThreshold: threshold,
      defaultIncludeArchived: Boolean(parsed.defaultIncludeArchived),
      defaultPhysics: parsed.defaultPhysics !== false,
    };
  } catch {
    return DEFAULT_GRAPH_PREFS;
  }
}

export function writeGraphVisualPrefs(patch: Partial<GraphVisualPrefs>): GraphVisualPrefs {
  const next = { ...readGraphVisualPrefs(), ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* localStorage 不可用时忽略持久化 */
  }
  window.dispatchEvent(new Event(EVT));
  return next;
}

export function useGraphVisualPrefs(): [GraphVisualPrefs, (patch: Partial<GraphVisualPrefs>) => void] {
  const [prefs, setPrefs] = useState<GraphVisualPrefs>(readGraphVisualPrefs);

  useEffect(() => {
    const sync = () => setPrefs(readGraphVisualPrefs());
    window.addEventListener(EVT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(EVT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  function update(patch: Partial<GraphVisualPrefs>) {
    setPrefs(writeGraphVisualPrefs(patch));
  }

  return [prefs, update];
}

export function buildGraphScopeKey(vaultId: string | null | undefined, scope: string): string {
  const safeVault = (vaultId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${safeVault}::${scope}`;
}

export function readGraphUiState(vaultId?: string | null): GraphUiStateSnapshot {
  try {
    const raw = localStorage.getItem(`${UI_STATE_KEY}:${vaultId || 'default'}`);
    if (!raw) return DEFAULT_GRAPH_UI_STATE;
    const parsed = JSON.parse(raw) as Partial<GraphUiStateSnapshot>;
    const depth = parsed.exploreDepth === 3 ? 3 : parsed.exploreDepth === 2 ? 2 : 1;
    return {
      layout: isValidLayoutMode(parsed.layout) ? parsed.layout : DEFAULT_GRAPH_UI_STATE.layout,
      hideOrphans: Boolean(parsed.hideOrphans),
      showPendingRelations: parsed.showPendingRelations !== false,
      showRejectedRelations: Boolean(parsed.showRejectedRelations),
      onlyContradictions: Boolean(parsed.onlyContradictions),
      exploreDepth: depth,
    };
  } catch {
    return DEFAULT_GRAPH_UI_STATE;
  }
}

export function writeGraphUiState(
  patch: Partial<GraphUiStateSnapshot>,
  vaultId?: string | null
): GraphUiStateSnapshot {
  const next = { ...readGraphUiState(vaultId), ...patch };
  try {
    localStorage.setItem(`${UI_STATE_KEY}:${vaultId || 'default'}`, JSON.stringify(next));
  } catch {
    /* ignore */
  }
  return next;
}

function readViewportMap(): Record<string, GraphViewportSnapshot> {
  try {
    const raw = localStorage.getItem(VIEWPORT_STORE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, GraphViewportSnapshot>;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function readGraphViewport(scopeKey: string): GraphViewportSnapshot | null {
  const map = readViewportMap();
  const item = map[scopeKey];
  if (!item || typeof item !== 'object') return null;
  if (!isValidLayoutMode(item.layout)) return null;
  if (typeof item.zoom !== 'number' || !Number.isFinite(item.zoom) || item.zoom <= 0) return null;
  if (
    !item.pan ||
    typeof item.pan.x !== 'number' ||
    typeof item.pan.y !== 'number' ||
    !Number.isFinite(item.pan.x) ||
    !Number.isFinite(item.pan.y)
  ) {
    return null;
  }
  const positions: Record<string, { x: number; y: number }> = {};
  if (item.positions && typeof item.positions === 'object') {
    let count = 0;
    for (const [id, pt] of Object.entries(item.positions)) {
      if (count >= MAX_SAVED_POSITIONS) break;
      if (
        pt &&
        typeof pt.x === 'number' &&
        typeof pt.y === 'number' &&
        Number.isFinite(pt.x) &&
        Number.isFinite(pt.y)
      ) {
        positions[id] = { x: pt.x, y: pt.y };
        count += 1;
      }
    }
  }
  return {
    layout: item.layout,
    zoom: Math.max(0.15, Math.min(4, item.zoom)),
    pan: { x: item.pan.x, y: item.pan.y },
    positions,
    updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
  };
}

export function saveGraphViewport(
  scopeKey: string,
  snapshot: Omit<GraphViewportSnapshot, 'updatedAt'>
): void {
  try {
    const map = readViewportMap();
    const compactPositions: Record<string, { x: number; y: number }> = {};
    let count = 0;
    for (const [id, pt] of Object.entries(snapshot.positions)) {
      if (count >= MAX_SAVED_POSITIONS) break;
      if (Number.isFinite(pt.x) && Number.isFinite(pt.y)) {
        compactPositions[id] = {
          x: Math.round(pt.x * 10) / 10,
          y: Math.round(pt.y * 10) / 10,
        };
        count += 1;
      }
    }
    map[scopeKey] = {
      layout: snapshot.layout,
      zoom: Math.round(snapshot.zoom * 1000) / 1000,
      pan: {
        x: Math.round(snapshot.pan.x * 10) / 10,
        y: Math.round(snapshot.pan.y * 10) / 10,
      },
      positions: compactPositions,
      updatedAt: Date.now(),
    };
    const keys = Object.keys(map);
    if (keys.length > MAX_VIEWPORT_SCOPES) {
      keys
        .sort((a, b) => (map[a]?.updatedAt ?? 0) - (map[b]?.updatedAt ?? 0))
        .slice(0, keys.length - MAX_VIEWPORT_SCOPES)
        .forEach((k) => {
          delete map[k];
        });
    }
    localStorage.setItem(VIEWPORT_STORE_KEY, JSON.stringify(map));
  } catch {
    /* localStorage 配额不足或受限时静默降级 */
  }
}

export function clearGraphViewport(scopeKey: string): void {
  try {
    const map = readViewportMap();
    if (scopeKey in map) {
      delete map[scopeKey];
      localStorage.setItem(VIEWPORT_STORE_KEY, JSON.stringify(map));
    }
  } catch {
    /* ignore */
  }
}
