/**
 * 外部检索适配器（TASK-008B §5）。
 *
 * 统一接口，各自的可用性由**确定性配置**决定：
 *  - resources：本地已保存资料（TASK-008A），无网络依赖，始终可用。
 *  - github：GitHub 公开搜索 API，可选 token。
 *  - academic：Crossref 公开 API，无需密钥。
 *  - web：需要部署方显式配置搜索服务；未配置时明确不可用。
 *
 * 硬规则：检索与模型完全解耦；未配置/不可用的提供方返回 available=false，
 * 由上层明确告知「能力不可用」，**绝不编造搜索结果**。
 */
import { createGuardedFetch } from './aiSettings';
import { extractTerms } from './contextEngine';
import { searchResources } from './resourceService';

export type SourceType = 'resource' | 'github' | 'paper' | 'web';

export type ExternalSource = {
  /** 本次运行的稳定来源键，报告里的 evidenceRefs 必须指向它。 */
  key: string;
  sourceType: SourceType;
  title: string;
  url: string | null;
  excerpt: string;
  /** 来源自身的元数据（stars/license/DOI 等），只放真实取回的值。 */
  metadata: Record<string, unknown>;
  retrievedAt: number;
};

export type ProviderOutcome = {
  provider: string;
  ok: boolean;
  items: ExternalSource[];
  errorCode?: string;
  errorDetail?: string;
  elapsedMs: number;
};

export type SearchProvider = {
  id: string;
  label: string;
  available: () => boolean;
  /** 不可用时的原因，用于对用户解释。 */
  unavailableReason: () => string | null;
  search: (query: string, options: { limit: number; signal: AbortSignal }) => Promise<ExternalSource[]>;
};

const now = () => Date.now();

// ---- 本地资料 ---------------------------------------------------------------

export const resourcesProvider: SearchProvider = {
  id: 'resources',
  label: '我的资料库',
  available: () => true,
  unavailableReason: () => null,
  async search(query, { limit }) {
    // 整句子串匹配对自然问句无效，先分词再检索，按 key 去重。
    const terms = extractTerms(query);
    const probes = terms.length > 0 ? terms.slice(0, 3) : [query];
    const seen = new Set<string>();
    const items: ExternalSource[] = [];
    for (const probe of probes) {
      for (const hit of searchResources({ q: probe, limit })) {
        const key = `resource:${hit.resourceId}#${hit.ordinal}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({
          key,
          sourceType: 'resource' as const,
          title: hit.title,
          url: null,
          excerpt: hit.excerpt,
          metadata: { resourceId: hit.resourceId, ordinal: hit.ordinal, page: hit.page },
          retrievedAt: now(),
        });
        if (items.length >= limit) return items;
      }
    }
    return items;
  },
};

// ---- GitHub ----------------------------------------------------------------

const githubToken = () => process.env.SHINIAN_GITHUB_TOKEN?.trim() || '';

export const githubProvider: SearchProvider = {
  id: 'github',
  label: 'GitHub 公开仓库',
  // 公开搜索不强制需要 token，但未联网时会在运行时失败并如实报告。
  available: () => true,
  unavailableReason: () => null,
  async search(query, { limit, signal }) {
    const guarded = createGuardedFetch({ allowLocal: false, capability: 'research' });
    // GitHub 对中文自然问句几乎不返回结果，先降级为关键词查询（§5 查询参数转换）。
    const terms = extractTerms(query);
    const adapted = (terms.length > 0 ? terms.slice(0, 4).join(' ') : query).trim();
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(adapted)}&sort=stars&per_page=${Math.min(limit, 10)}`;
    const response = await guarded(url, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': 'shinian-research',
        ...(githubToken() ? { authorization: `Bearer ${githubToken()}` } : {}),
      },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (response.status === 403 || response.status === 429) throw new Error('rate_limited');
    if (!response.ok) throw new Error(`github_http_${response.status}`);
    const payload = await response.json() as {
      items?: Array<{
        id: number; full_name: string; html_url: string; description: string | null;
        language: string | null; stargazers_count: number; pushed_at: string | null;
        license: { spdx_id?: string | null; name?: string | null } | null;
      }>;
    };
    return (payload.items ?? []).slice(0, limit).map((item) => ({
      key: `github:${item.id}`,
      sourceType: 'github' as const,
      title: item.full_name,
      url: item.html_url,
      // 只放真实字段；没有的留空，不猜。
      excerpt: item.description ?? '（该仓库没有填写简介）',
      metadata: {
        fullName: item.full_name,
        language: item.language,
        stars: item.stargazers_count,
        pushedAt: item.pushed_at,
        license: item.license?.spdx_id ?? item.license?.name ?? null,
      },
      retrievedAt: now(),
    }));
  },
};

// ---- 学术 ------------------------------------------------------------------

export const academicProvider: SearchProvider = {
  id: 'academic',
  label: 'Crossref 学术检索',
  available: () => true,
  unavailableReason: () => null,
  async search(query, { limit, signal }) {
    const guarded = createGuardedFetch({ allowLocal: false, capability: 'research' });
    const url = `https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=${Math.min(limit, 8)}&select=DOI,title,author,issued,URL,abstract,container-title`;
    const response = await guarded(url, {
      headers: { accept: 'application/json', 'user-agent': 'shinian-research (mailto:noreply@example.com)' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new Error(`crossref_http_${response.status}`);
    const payload = await response.json() as {
      message?: { items?: Array<{
        DOI?: string; title?: string[]; author?: Array<{ given?: string; family?: string }>;
        issued?: { 'date-parts'?: number[][] }; URL?: string; abstract?: string;
        'container-title'?: string[];
      }> };
    };
    return (payload.message?.items ?? []).slice(0, limit).map((item) => {
      const year = item.issued?.['date-parts']?.[0]?.[0] ?? null;
      const authors = (item.author ?? [])
        .map((author) => [author.given, author.family].filter(Boolean).join(' '))
        .filter(Boolean);
      const hasAbstract = Boolean(item.abstract);
      return {
        key: `paper:${item.DOI ?? item.URL ?? item.title?.[0] ?? 'unknown'}`,
        sourceType: 'paper' as const,
        title: item.title?.[0] ?? '（无标题）',
        url: item.URL ?? (item.DOI ? `https://doi.org/${item.DOI}` : null),
        // 明确标注：只有摘要，没有读全文。
        excerpt: hasAbstract
          ? item.abstract!.replace(/<[^>]+>/g, ' ').slice(0, 800)
          : '（该记录未提供摘要，仅确认了文献条目存在）',
        metadata: {
          doi: item.DOI ?? null,
          authors,
          year,
          venue: item['container-title']?.[0] ?? null,
          abstractOnly: true,
          fullTextRead: false,
        },
        retrievedAt: now(),
      };
    });
  },
};

// ---- 通用网页检索（需部署方配置） --------------------------------------------

const webEndpoint = () => process.env.SHINIAN_WEB_SEARCH_URL?.trim() || '';
const webKey = () => process.env.SHINIAN_WEB_SEARCH_KEY?.trim() || '';

export const webProvider: SearchProvider = {
  id: 'web',
  label: '网页检索',
  available: () => webEndpoint().length > 0,
  unavailableReason: () => (webEndpoint().length > 0
    ? null
    : '未配置外部网页检索服务（SHINIAN_WEB_SEARCH_URL），该能力在本部署中不可用'),
  async search(query, { limit, signal }) {
    if (!webEndpoint()) throw new Error('search_unavailable');
    const guarded = createGuardedFetch({ allowLocal: false, capability: 'research' });
    const response = await guarded(webEndpoint(), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(webKey() ? { authorization: `Bearer ${webKey()}` } : {}),
      },
      body: JSON.stringify({ query, limit }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (!response.ok) throw new Error(`web_http_${response.status}`);
    const payload = await response.json() as {
      results?: Array<{ title?: string; url?: string; snippet?: string; content?: string }>;
    };
    return (payload.results ?? []).slice(0, limit)
      .filter((item) => item.url)
      .map((item, index) => ({
        key: `web:${item.url}#${index}`,
        sourceType: 'web' as const,
        title: item.title ?? item.url!,
        url: item.url!,
        excerpt: (item.snippet ?? item.content ?? '').slice(0, 800),
        metadata: {},
        retrievedAt: now(),
      }));
  },
};

export const ALL_PROVIDERS: SearchProvider[] = [resourcesProvider, githubProvider, academicProvider, webProvider];

export function providerById(id: string): SearchProvider | undefined {
  return ALL_PROVIDERS.find((provider) => provider.id === id);
}

/** 按模式选择提供方；这是确定性的映射，不让模型决定。 */
export function providersForMode(mode: 'general' | 'github' | 'academic' | 'personalized'): string[] {
  switch (mode) {
    case 'github': return ['github', 'resources'];
    case 'academic': return ['academic', 'resources'];
    case 'personalized': return ['resources', 'github', 'academic', 'web'];
    case 'general':
    default: return ['web', 'github', 'academic', 'resources'];
  }
}
