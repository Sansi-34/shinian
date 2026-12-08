/**
 * 拾念 · 个人知识大脑低饱和度双主题调色板（浅色暖宣纸 / 深色静夜炭灰）
 * 设计约束：
 *  - 严禁高饱和霓虹色与科幻发光特效；
 *  - 节点以细小圆点与克制低饱和微色区分类型，长期凝视不疲劳；
 *  - 连线采用纤细自然发丝线，矛盾与 AI 建议关系用低饱和语义色与虚线区分。
 */
import type { GraphNodeType } from '../../types';
import type { V2Theme } from '../theme';
import type { BrainSemanticType, RelationOrigin, RelationStatus } from './types';

export interface BrainPalette {
  theme: V2Theme;
  canvasBg: string;
  dotGrid: string;
  ink: string;
  inkSecondary: string;
  inkMuted: string;
  labelHalo: string;
  edgeBase: string;
  edgeStrong: string;
  edgeSupport: string;
  edgeDepend: string;
  edgePending: string;
  edgeContradict: string;
  edgeRejected: string;
  focusRing: string;
  types: Record<GraphNodeType, string>;
}

const DARK_PALETTE: BrainPalette = {
  theme: 'dark',
  canvasBg: '#0e0f12',
  dotGrid: 'rgba(237, 237, 239, 0.042)',
  ink: '#e8e8ec',
  inkSecondary: '#a3a5b0',
  inkMuted: '#787b86',
  labelHalo: '#0e0f12',
  edgeBase: 'rgba(228, 230, 238, 0.13)',
  edgeStrong: 'rgba(138, 168, 206, 0.56)',
  edgeSupport: 'rgba(111, 166, 132, 0.58)',
  edgeDepend: 'rgba(116, 158, 176, 0.55)',
  edgePending: 'rgba(191, 159, 102, 0.72)',
  edgeContradict: 'rgba(186, 108, 108, 0.78)',
  edgeRejected: 'rgba(130, 134, 146, 0.34)',
  focusRing: 'rgba(232, 232, 236, 0.62)',
  types: {
    capture: '#7c9bc2',     // 静谧灰蓝
    experience: '#70a485',  // 低饱和苔绿
    attempt: '#6ba0a8',     // 淡青灰
    resource: '#8e90b8',    // 石板灰紫
    research: '#b59969',    // 暖砂琥珀
    review: '#9c86b0',      // 暮色藕紫
    schedule: '#80848f',    // 中性冷灰
    topic: '#88a2b5',       // 雾蓝灰
    plan: '#789c95',        // 灰松青
  },
};

const PAPER_PALETTE: BrainPalette = {
  theme: 'paper',
  canvasBg: '#f3f0e9',
  dotGrid: 'rgba(24, 24, 27, 0.055)',
  ink: '#1d1d21',
  inkSecondary: '#4f4f57',
  inkMuted: '#76746c',
  labelHalo: '#f3f0e9',
  edgeBase: 'rgba(34, 34, 40, 0.13)',
  edgeStrong: 'rgba(62, 92, 126, 0.52)',
  edgeSupport: 'rgba(66, 107, 78, 0.58)',
  edgeDepend: 'rgba(54, 104, 101, 0.54)',
  edgePending: 'rgba(148, 112, 54, 0.76)',
  edgeContradict: 'rgba(154, 74, 68, 0.80)',
  edgeRejected: 'rgba(128, 124, 114, 0.38)',
  focusRing: 'rgba(29, 29, 33, 0.54)',
  types: {
    capture: '#3f5d7e',     // 沉稳靛灰
    experience: '#456c50',  // 松墨苔绿
    attempt: '#396866',     // 青瓷灰绿
    resource: '#585b87',    // 石板青紫
    research: '#8a683a',    // 赭石暖棕
    review: '#6e5684',      // 藕荷灰紫
    schedule: '#737068',    // 暖炭灰
    topic: '#486075',       // 黛蓝灰
    plan: '#446862',        // 苍松青
  },
};

export function getBrainPalette(theme: V2Theme): BrainPalette {
  return theme === 'paper' ? PAPER_PALETTE : DARK_PALETTE;
}

export function withAlpha(color: string, alpha: number): string {
  const hex = color.trim();
  if (hex.startsWith('#')) {
    const h = hex.length === 4 ? '#' + hex[1] + hex[1] + hex[2] + hex[2] + hex[3] + hex[3] : hex;
    const r = parseInt(h.slice(1, 3), 16);
    const g = parseInt(h.slice(3, 5), 16);
    const b = parseInt(h.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const m = hex.match(/rgba?\(([^)]+)\)/);
  if (m) {
    const [r, g, b] = m[1].split(',').map((v) => v.trim());
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  return hex;
}

export const CORE_GRAPH_TYPES: GraphNodeType[] = [
  'capture',
  'experience',
  'attempt',
  'resource',
  'research',
  'review',
  'schedule',
];

export const EXTENDED_GRAPH_TYPES: GraphNodeType[] = ['topic', 'plan'];

export const NODE_TYPE_LABEL: Record<GraphNodeType, string> = {
  capture: '念头',
  experience: '经验',
  attempt: '实践',
  resource: '资料',
  research: '研究',
  review: '回顾',
  schedule: '日程',
  topic: '主题',
  plan: '计划',
};

export const SEMANTIC_LABEL: Record<BrainSemanticType, string> = {
  related: '知识关联',
  manual_link: '手动关联',
  supports: '支持',
  contradicts: '矛盾',
  depends_on: '依赖',
  contains: '包含实践',
  references: '引用旧结果',
  researches: '发起研究',
  adopted: '研究采用',
  scheduled: '日程排期',
  reviews: '阶段回顾',
  evidence: '依据来源',
  used: '参考经验',
  context: '所属念头',
};

export const ORIGIN_LABEL: Record<RelationOrigin, string> = {
  user: '用户建立',
  ai: 'AI 建议',
  system: '系统投影',
};

export const STATUS_LABEL: Record<RelationStatus, string> = {
  confirmed: '已确认',
  pending: '待确认',
  rejected: '已拒绝 / 失效',
};

export function edgeColorForSemantic(
  semanticType: BrainSemanticType,
  status: RelationStatus,
  palette: BrainPalette,
  fallbackNodeColor: string
): { normal: string; active: string } {
  if (status === 'rejected') {
    return {
      normal: palette.edgeRejected,
      active: withAlpha(palette.inkMuted, 0.72),
    };
  }
  if (status === 'pending') {
    return {
      normal: palette.edgePending,
      active: withAlpha(palette.types.research, 0.92),
    };
  }
  if (semanticType === 'contradicts') {
    return {
      normal: palette.edgeContradict,
      active: palette.theme === 'paper' ? '#9a4a44' : '#c97a7a',
    };
  }
  if (semanticType === 'supports' || semanticType === 'evidence') {
    return {
      normal: palette.edgeSupport,
      active: withAlpha(palette.types.experience, 0.88),
    };
  }
  if (semanticType === 'depends_on') {
    return {
      normal: palette.edgeDepend,
      active: withAlpha(palette.types.attempt, 0.88),
    };
  }
  if (semanticType === 'related' || semanticType === 'manual_link') {
    return {
      normal: withAlpha(fallbackNodeColor, palette.theme === 'paper' ? 0.34 : 0.32),
      active: withAlpha(fallbackNodeColor, 0.82),
    };
  }
  return {
    normal: palette.edgeBase,
    active: withAlpha(fallbackNodeColor, 0.76),
  };
}
