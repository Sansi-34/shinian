/**
 * 真实接口清单：把 Fastify 实际注册的每一条路由都收录进来，
 * 与 workspaceRoutes 手工声明的完整 schema 合并，生成一份不撒谎的 OpenAPI。
 *
 * 目的：契约覆盖全部真实端点，并显式标注哪些端点已有类型化 schema、
 * 哪些仍是沿用旧约定的实现（x-implementation）。
 */

type Implementation = 'typed' | 'legacy-untyped';

type Recorded = {
  url: string; // 已归一化为 /api/x/{id}
  method: string; // 小写
  documented: boolean;
};

const recorded = new Map<string, Recorded>();
const operations = new Map<string, Map<string, Record<string, unknown>>>();

/** Fastify :id → {id}，便于与手工 schema 的键对齐。 */
export function normalizeUrl(url: string): string {
  return url.replace(/:([A-Za-z0-9_]+)/g, '{$1}');
}

const key = (url: string, method: string) => `${method.toLowerCase()} ${normalizeUrl(url)}`;

/** 由 onRoute 钩子调用：收录真实注册的路由。 */
export function recordRoute(method: string | string[], url: string): void {
  const methods = Array.isArray(method) ? method : [method];
  for (const raw of methods) {
    const m = raw.toLowerCase();
    if (m === 'head' || m === 'options') continue;
    if (!url.startsWith('/api/')) continue; // 只对 API 出契约
    const k = key(url, m);
    if (!recorded.has(k)) recorded.set(k, { url: normalizeUrl(url), method: m, documented: false });
  }
}

/** 由 workspaceRoutes 调用：登记带完整 schema 的操作。 */
export function setOperation(url: string, method: string, operation: Record<string, unknown>): void {
  const normalized = normalizeUrl(url);
  const m = method.toLowerCase();
  let bucket = operations.get(normalized);
  if (!bucket) {
    bucket = new Map();
    operations.set(normalized, bucket);
  }
  bucket.set(m, operation);
  const k = `${m} ${normalized}`;
  const existing = recorded.get(k);
  if (existing) existing.documented = true;
  else recorded.set(k, { url: normalized, method: m, documented: true });
}

/** 所有 /api/* 端点都要求会话；登录接口本身除外。 */
function requiresSession(url: string): boolean {
  return url !== '/api/session/create';
}

export function buildOpenApiPaths(): Record<string, Record<string, unknown>> {
  const paths: Record<string, Record<string, unknown>> = {};
  const sessionSecurity = [{ workspaceSession: [] }];
  for (const [url, methods] of operations) {
    const bucket: Record<string, unknown> = {};
    for (const [method, operation] of methods) {
      // 文档根上已有 security，但逐条写明更利于只解析单个 operation 的客户端。
      bucket[method] = 'security' in operation
        ? operation
        : { ...operation, security: requiresSession(url) ? sessionSecurity : [] };
    }
    paths[url] = bucket;
  }
  for (const entry of recorded.values()) {
    if (entry.documented) continue;
    const bucket = (paths[entry.url] ??= {});
    if (bucket[entry.method]) continue;
    bucket[entry.method] = {
      summary: '既有接口，请求/响应约定见 docs/ 下对应契约文档',
      security: requiresSession(entry.url) ? [{ workspaceSession: [] }] : [],
      'x-implementation': 'legacy-untyped' satisfies Implementation,
      responses: {
        '200': { description: '成功' },
        '400': { description: '参数不合法' },
        '401': { description: '未登录' },
        '404': { description: '资源不存在' },
        '409': { description: '版本冲突或状态不允许' },
        '500': { description: '服务端内部错误' },
      },
    };
  }
  return paths;
}

/** 统计，用于验收与自检。 */
export function catalogStats(): { total: number; typed: number; legacy: number } {
  let typed = 0;
  for (const entry of recorded.values()) if (entry.documented) typed += 1;
  return { total: recorded.size, typed, legacy: recorded.size - typed };
}
