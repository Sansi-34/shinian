/**
 * SHINIAN-ARCH-001E · 客户端传输层（`src/client/api/transport`）。
 *
 * 从 3,792 行的 `src/client/api.ts` 里抽出的第一块，也是**唯一**应该知道
 * "请求怎么发出去"的地方。抽出它之后，各领域模块只依赖 `request()`，
 * 不再各自拼 `fetch`、各自判断 standalone、各自处理错误体。
 *
 * 本文件明确区分五类能力（requirement 四）：
 *
 * | 类别 | 入口 | 说明 |
 * | --- | --- | --- |
 * | 普通请求 | `request<T>()` | 按传输模式分派，非 2xx 抛 `ApiError` |
 * | 流式请求 | `openStream()` | 返回原始 `Response`，由调用方读 `body` 流 |
 * | 文件下载 | `downloadFile()` | 读 `Content-Disposition`，派生安全文件名 |
 * | 错误映射 | `ApiError` + `toApiErrorLike()` | 统一形状，供各页面归类 |
 * | 桌面与 Web 共用 | `sameOriginFetchTransport` | 同源相对路径，禁止拼 port/baseUrl |
 * | standalone 本地体验 | `standaloneTransport` | 无后端时读写浏览器 localStorage |
 *
 * 依赖边界：只依赖浏览器全局（`fetch`/`import.meta.env`）与 `./standalone`（按需动态 import）。
 * 不 import React，不 import 任何业务领域模块。
 */

/** API 根前缀（同源相对路径，桌面与 Web 共用）。 */
export const API_BASE = '/api';

/** 线上体验版（Qoder Site）不接后端，请求改为读写访问者浏览器里的 localStorage。 */
const STANDALONE_MODE =
  typeof import.meta.env !== 'undefined' && import.meta.env.VITE_SHINIAN_STANDALONE === '1';

export type ApiTransportMode = 'standalone' | 'same-origin';

/**
 * 传输模式判定（遵循 DESKTOP-001BC 契约 §7.1 修订 R5）：
 *  - 桌面模式由 Electron 加载同源 Core Origin（http://127.0.0.1:<port>/），
 *    令牌由主进程按 webContentsId 精确注入，因此桌面与 Web 共用同源相对路径 `/api/...`，
 *    严禁在渲染进程拼接 port / baseUrl。
 */
export function resolveApiTransportMode(): ApiTransportMode {
  return STANDALONE_MODE ? 'standalone' : 'same-origin';
}

/** 是否处于 standalone（无后端）模式。供需要分支的调用方复用同一判定。 */
export function isStandaloneMode(): boolean {
  return STANDALONE_MODE;
}

/** 后端返回的结构化错误（`body.error` 为机器可读码）。 */
export class ApiError extends Error {
  status: number;
  body: any;
  constructor(status: number, body: any) {
    super(body?.error ?? `请求失败 (${status})`);
    this.status = status;
    this.body = body ?? {};
  }
}

/** 错误归类用的归一化形状（页面据此区分鉴权/不可达/冲突）。 */
export interface ApiErrorLike {
  readonly kind: 'api' | 'type' | 'unknown';
  readonly status?: number;
  readonly code?: string;
  readonly message?: string;
}

/** 把任意异常归一成 `ApiErrorLike`（不在页面里各写一份 instanceof 链）。 */
export function toApiErrorLike(error: unknown): ApiErrorLike {
  if (error instanceof ApiError) {
    return {
      kind: 'api',
      status: error.status,
      code: String(error.body?.error ?? ''),
      message: typeof error.body?.message === 'string' ? error.body.message : undefined,
    };
  }
  if (error instanceof TypeError) return { kind: 'type' };
  return { kind: 'unknown' };
}

async function standaloneTransport<T>(path: string, options?: RequestInit): Promise<T> {
  const { localRequest } = await import('../../standalone');
  const { status, body } = await localRequest(path, options);
  if (status >= 400) throw new ApiError(status, body);
  return body as T;
}

async function sameOriginFetchTransport<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      // 无请求体时不要声明 JSON，避免服务端把空 body 当作非法 JSON
      ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options?.headers ?? {}),
    },
  });

  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ApiError(res.status, body);
  }
  return body as T;
}

/** 普通请求：按传输模式分派。 */
export async function request<T>(path: string, options?: RequestInit): Promise<T> {
  if (resolveApiTransportMode() === 'standalone') {
    return standaloneTransport<T>(path, options);
  }
  return sameOriginFetchTransport<T>(path, options);
}

/**
 * 流式请求：返回**原始** `Response`，由调用方决定怎么读 `body` 流。
 *
 * 为什么不在这里直接解析：SSE 的消费方式（逐事件、带取消、带重连）属于各领域细节，
 * 而且必须能拿到 `AbortSignal` 的原始语义。传输层只负责"把响应交出来"。
 */
export async function openStream(
  path: string,
  options?: RequestInit,
): Promise<Response> {
  return fetch(`${API_BASE}${path}`, {
    ...options,
    headers: {
      ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(options?.headers ?? {}),
    },
  });
}

/** 本地时间戳：shinian-export-YYYYMMDD-HHmmss.json */
export function exportStamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours()
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/**
 * 从 `Content-Disposition` 取文件名并做**严格**净化（替换 `\\ / : * ? " < > |`）。
 *
 * 注意：`src/client/api.ts` 里另有一个**更宽松**的 `safeDownloadFilename`（只剥控制字符、取 basename），
 * 它决定用户实际看到的下载文件名。两者刻意不合并——合并会改变既有下载文件名（视觉/行为变更）。
 * 本函数供**新**的下载路径使用。
 */
export function sanitizeFilename(value: string): string {
  const cleaned = value.replace(/[\\/:*?"<>|\r\n]/g, '_').trim();
  return cleaned.length > 0 ? cleaned.slice(0, 200) : 'shinian-export';
}

/** 解析 `Content-Disposition` 里的 filename（支持 filename* 与普通 filename）。 */
export function filenameFromDisposition(disposition: string | null): string | null {
  if (!disposition) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (star?.[1]) {
    try {
      return decodeURIComponent(star[1]);
    } catch {
      /* 落到普通 filename */
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(disposition);
  return plain?.[1] ?? null;
}

/** 触发浏览器下载（Blob → 临时 a 标签）。 */
export function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/** 文件下载：读错误体或触发保存。 */
export async function downloadFile(
  path: string,
  fallbackName: string,
  options?: RequestInit,
): Promise<{ filename: string }> {
  const res = await fetch(`${API_BASE}${path}`, options);
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, body);
  }
  const disposition = res.headers.get('Content-Disposition');
  const filename = sanitizeFilename(
    filenameFromDisposition(disposition) ?? fallbackName,
  );
  const blob = await res.blob();
  triggerBlobDownload(blob, filename);
  return { filename };
}

/**
 * 统一消费 text/event-stream（SSE）响应流：
 * 兼容 CRLF 分隔符、流尾 decoder flush 与无尾空行的最后一条事件，防止漏收 done/error。
 */
export async function consumeSseEventStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: string, data: Record<string, unknown>) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const dispatch = (rawChunk: string) => {
    const chunk = rawChunk.trim();
    if (!chunk) return;
    let eventName = '';
    const dataLines: string[] = [];
    for (const line of chunk.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    if (!eventName || dataLines.length === 0) return;
    try {
      const data = JSON.parse(dataLines.join('\n')) as Record<string, unknown>;
      onEvent(eventName, data);
    } catch {
      /* 忽略单条非 JSON SSE 片段 */
    }
  };
  const drainEvents = () => {
    let index = buffer.indexOf('\n\n');
    while (index >= 0) {
      dispatch(buffer.slice(0, index));
      buffer = buffer.slice(index + 2);
      index = buffer.indexOf('\n\n');
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        buffer = (buffer + decoder.decode()).replace(/\r\n/g, '\n');
        drainEvents();
        if (buffer.trim()) dispatch(buffer);
        break;
      }
      // 先拼接再规范化 CRLF，避免 \r\n 跨 chunk 边界时遗漏换行转换
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n');
      drainEvents();
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}
