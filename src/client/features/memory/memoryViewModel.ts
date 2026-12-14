/**
 * SHINIAN-ARCH-001E · 记忆页的**纯视图逻辑**（`features/memory`）。
 *
 * 从 `MemoriesV2Page.tsx`（2,510 行、47 个 useState）里抽出的第一批：
 * 全是零依赖、无副作用的判定与格式化函数。抽出的直接收益是
 * 「错误码翻译」「来源失效判断」「冲突判断」从"只能靠刷新页面看"变成"可以单测"。
 *
 * 依赖边界：本文件不 import React、不 import api、不读 DOM。
 * 错误类型通过**结构化**参数传入（`{ status, code, message }`），
 * 因此调用方仍然用 `ApiError`，但本模块不与之耦合。
 */

// ─────────────────────────── 错误映射 ───────────────────────────

/** 与后端约定一致的错误分类结果。 */
export interface MemoryErrorClassification {
  readonly code: string;
  readonly message: string;
  /** 乐观锁/版本冲突：UI 需要提示「重新加载」。 */
  readonly isConflict: boolean;
  /** 服务不可达：UI 需要提示「本地服务可能未运行」。 */
  readonly isUnavailable: boolean;
  /** 鉴权/授权失效：UI 需要跳登录或提示撤销授权。 */
  readonly isAuthError: boolean;
}

/** 统一的「错误码 → 用户可读文案」解析器（由调用方注入，避免本模块依赖文案表）。 */
export type MemoryErrorTextResolver = (code: string, fallback?: string) => string;

/** 归一化后的错误形状（兼容 ApiError / TypeError / 未知异常）。 */
export interface RawErrorLike {
  readonly kind: 'api' | 'type' | 'unknown';
  readonly status?: number;
  readonly code?: string;
  readonly message?: string;
}

/**
 * 把一次失败归类成 UI 可用的四种结论。
 *
 * 判定顺序即优先级（与重构前逐条 if 的顺序完全一致）：
 *   401/403 → 鉴权/授权；0/502/503/504 → 服务不可达；
 *   409 + `revision_conflict` → 冲突；`authorization_revoked` / `outbound_memory_denied` → 授权失效。
 */
export function classifyMemoryError(
  raw: RawErrorLike,
  fallback: string,
  errorText: MemoryErrorTextResolver,
): MemoryErrorClassification {
  if (raw.kind === 'api') {
    const status = raw.status ?? 0;
    const code = raw.code ?? '';
    if (status === 401) {
      return { code: 'unauthenticated', message: errorText('unauthenticated'), isConflict: false, isUnavailable: false, isAuthError: true };
    }
    if (status === 403) {
      return { code: 'forbidden', message: errorText('forbidden'), isConflict: false, isUnavailable: false, isAuthError: true };
    }
    if (status === 0 || status === 502 || status === 503 || status === 504) {
      return {
        code: code || 'service_unavailable',
        message: raw.message || errorText('service_unavailable'),
        isConflict: false,
        isUnavailable: true,
        isAuthError: false,
      };
    }
    return {
      code,
      message: raw.message || errorText(code, fallback),
      isConflict: status === 409 && code === 'revision_conflict',
      isUnavailable: false,
      isAuthError: code === 'authorization_revoked' || code === 'outbound_memory_denied',
    };
  }
  if (raw.kind === 'type') {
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

// ─────────────────────────── 来源解析 ───────────────────────────

/** 单个来源的探测结果。 */
export type SourceLookupState =
  | { readonly status: 'loading' }
  | { readonly status: 'ok'; readonly title: string; readonly href: string | null }
  | { readonly status: 'deleted' }
  | { readonly status: 'error' };

/** 来源引用（记忆自身的 `sourceRef` 与它引用的实体列表）。 */
export interface MemorySourceRefLike {
  readonly sourceRef: string;
  readonly sources?: ReadonlyArray<{
    readonly sourceEntityType: string;
    readonly sourceEntityId: string;
    readonly status?: string;
  }>;
}

/** 由实体类型 + id 组合出探测键（与重构前的拼法完全一致）。 */
export function sourceKeyOf(entityType: string, entityId: string): string {
  return `${entityType}:${entityId}`;
}

/**
 * 一条记忆是否有**任一来源失效**。
 *
 * 三种失效来源（任一成立即算）：
 *  1. 服务端直接把来源标为 `missing`；
 *  2. 记忆自身的 `sourceRef` 探测结果为 `deleted`；
 *  3. 某个具体来源实体的探测结果为 `deleted`。
 *
 * 这条判定的意义：失效来源的记忆在 UI 上需要显示「来源已删除」并禁止再入模型上下文。
 */
export function hasBrokenSource(
  memory: MemorySourceRefLike,
  sourceMeta: Readonly<Record<string, SourceLookupState>>,
): boolean {
  if ((memory.sources ?? []).some((source) => source.status === 'missing')) return true;
  if (sourceMeta[memory.sourceRef]?.status === 'deleted') return true;
  return (memory.sources ?? []).some(
    (source) => sourceMeta[sourceKeyOf(source.sourceEntityType, source.sourceEntityId)]?.status === 'deleted',
  );
}

/** 统计一组记忆里有多少条来源已失效（用于页面顶部提示与筛选）。 */
export function countBrokenSources(
  memories: readonly MemorySourceRefLike[],
  sourceMeta: Readonly<Record<string, SourceLookupState>>,
): number {
  return memories.reduce((acc, memory) => acc + (hasBrokenSource(memory, sourceMeta) ? 1 : 0), 0);
}

// ─────────────────────────── 生命周期 ───────────────────────────

export type MemoryStatusLike = 'active' | 'candidate' | 'disabled' | 'superseded' | 'expired' | string;

/**
 * 终态记忆不可原地编辑、不可恢复启用。
 *
 * 与 `memoryLifecycle.ts` 的规则一致：`superseded`（已被取代）与 `expired`（已过期）
 * 属于历史事实，只能查看或删除，不能"改回去"。
 */
export function isTerminalMemoryStatus(status: MemoryStatusLike): boolean {
  return status === 'superseded' || status === 'expired';
}

/** 该状态下是否允许「编辑」按钮出现。 */
export function canEditMemory(status: MemoryStatusLike, busy: boolean): boolean {
  if (busy) return false;
  return !isTerminalMemoryStatus(status);
}

/** 该状态下是否允许「禁用 / 恢复」按钮出现。 */
export function canToggleMemoryEnabled(status: MemoryStatusLike, busy: boolean): boolean {
  if (busy) return false;
  if (isTerminalMemoryStatus(status)) return false;
  return status === 'active' || status === 'disabled';
}

// ─────────────────────────── 展示 ───────────────────────────

/** 记忆标题：优先显式标题，否则取正文首句（超长截断 48 字）。 */
export function memoryHeadline(memory: { readonly title?: string | null; readonly content: string }): string {
  if (memory.title?.trim()) return memory.title.trim();
  const first = memory.content.trim().split(/[\n。！？]/)[0]?.trim() || memory.content.trim();
  return first.length > 48 ? `${first.slice(0, 48)}…` : first;
}

/** 时间戳 → `<input type="date">` 可用的值（空串表示未设置）。 */
export function toDateInputValue(ts: number | null): string {
  if (!ts || !Number.isFinite(ts)) return '';
  return new Date(ts).toISOString().slice(0, 10);
}

/** `<input type="date">` 的值 → 当天 23:59:59 的时间戳（空串 → null）。 */
export function fromDateInputValue(raw: string): number | null {
  if (!raw.trim()) return null;
  const ms = new Date(`${raw.trim()}T23:59:59`).getTime();
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}
