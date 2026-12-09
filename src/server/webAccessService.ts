/**
 * 联网搜索与网页正文读取引擎（WEB-ACCESS-001）
 *
 * 职责：
 *  1. `searchWebNow(query, opts)`：
 *     - 所有出站请求强制经过 `createGuardedFetch({ allowLocal: false, capability: 'research' })`，
 *       自动受全局 L3 联网开关、`offlineOnly` 离线门禁与 SSRF 私网阻断约束；
 *     - 优先支持用户自定义的搜索服务（自动兼容 Tavily / SearXNG / 通用 JSON POST 接口）；
 *     - 未配置第三方搜索 Key 时，内置免 Key 公开网页检索（Bing RSS + DuckDuckGo HTML 轻解析双引擎兜底），
 *       让用户打开 L3 开关即可零配置体验实时联网！
 *  2. `fetchWebPageText(url, opts)`：
 *     - 仅允许公网 http(s) 地址，15s 超时、1.5 MB 上限，剥离脚本与样式提取干净标题与正文。
 *  3. 所有返回结果一律标注为不可信外部资料，绝不编造未获取到的结果。
 */
import { createGuardedFetch } from './aiSettings';
import { resolveNetworkPolicy } from '../core/networkPolicy';
import { getWebSearchCustomConfig, webAccessEnabled } from './workspaceSettings';

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  engine: string;
  publishedAt?: string | null;
}

export interface WebSearchResult {
  query: string;
  engine: string;
  items: WebSearchHit[];
  elapsedMs: number;
  note?: string;
}

export interface WebPageReadResult {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  elapsedMs: number;
}

const MAX_FETCH_BYTES = 1_500_000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function isWebAccessAllowedNow(): { ok: true } | { ok: false; reason: string } {
  const policy = resolveNetworkPolicy();
  if (policy.offlineOnly) {
    return { ok: false, reason: '当前处于严格离线模式（offlineOnly），无法访问外网。' };
  }
  if (!webAccessEnabled() || policy.maxLevel < 3) {
    return {
      ok: false,
      reason: '联网功能尚未开启，请先前往「设置 → 联网与 Agent 接入」或在输入框打开「联网」开关。',
    };
  }
  return { ok: true };
}

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_m, n) => {
      const code = Number(n);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
      const code = parseInt(h, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
    });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

/** 解析 RSS XML（Google News / Bing News / Bing Web 通用，自动跳过推广广告）。 */
export function parseBingRssXml(xml: string, limit: number, engine = 'bing_rss'): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRe.exec(xml)) !== null && hits.length < limit) {
    const block = match[1] ?? '';
    const title = stripTags(/<title>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? '');
    let link = stripTags(/<link>([\s\S]*?)<\/link>/i.exec(block)?.[1] ?? '');
    const desc = stripTags(/<description>([\s\S]*?)<\/description>/i.exec(block)?.[1] ?? '');
    const pubDate = stripTags(/<pubDate>([\s\S]*?)<\/pubDate>/i.exec(block)?.[1] ?? '');
    if (!title || !/^https?:\/\//i.test(link)) continue;
    // 解包 Bing News 跳转参数，过滤广告跳转
    if (/bing\.com\/aclick|r\.msn\.com/i.test(link)) continue;
    if (link.includes('bing.com/news/apiclick')) {
      try {
        const real = new URL(link).searchParams.get('url');
        if (real && /^https?:\/\//i.test(real)) link = real;
      } catch {
        /* keep original */
      }
    }
    hits.push({
      title: title.slice(0, 180),
      url: link,
      snippet: (desc || title).slice(0, 600),
      engine,
      ...(pubDate ? { publishedAt: pubDate } : {}),
    });
  }
  return hits;
}

/** 解析 DuckDuckGo HTML 轻量结果页（零 Key 兜底）。 */
export function parseDuckDuckGoHtml(html: string, limit: number): WebSearchHit[] {
  const hits: WebSearchHit[] = [];
  const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  const snippetRe = /<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>|<div[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/div>/gi;

  const snippets: string[] = [];
  let sMatch: RegExpExecArray | null;
  while ((sMatch = snippetRe.exec(html)) !== null) {
    snippets.push(stripTags(sMatch[1] ?? sMatch[2] ?? ''));
  }

  let match: RegExpExecArray | null;
  let idx = 0;
  while ((match = linkRe.exec(html)) !== null && hits.length < limit) {
    let href = decodeHtmlEntities(match[1] ?? '').trim();
    const title = stripTags(match[2] ?? '');
    // DuckDuckGo 重定向参数 uddg 解包
    if (href.includes('uddg=')) {
      try {
        const fakeUrl = href.startsWith('http') ? href : `https://duckduckgo.com${href.startsWith('/') ? '' : '/'}${href}`;
        const uddg = new URL(fakeUrl).searchParams.get('uddg');
        if (uddg) href = uddg;
      } catch {
        /* keep original */
      }
    }
    const snippet = snippets[idx] ?? '';
    idx += 1;
    if (!title || !/^https?:\/\//i.test(href)) continue;
    hits.push({
      title: title.slice(0, 180),
      url: href,
      snippet: (snippet || title).slice(0, 600),
      engine: 'duckduckgo',
    });
  }
  return hits;
}

async function readLimitedText(res: Response, maxBytes = MAX_FETCH_BYTES): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) {
    const raw = await res.text();
    const truncated = raw.length > maxBytes;
    return { text: raw.slice(0, maxBytes), truncated };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, Math.max(0, maxBytes - total)));
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    /* 保留已读取内容 */
  }
  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  return { text: buf.toString('utf8'), truncated };
}

/** 规范化用户配置的自定义搜索返回（兼容 Tavily / SearXNG / 通用 results[]）。 */
async function searchCustomEndpoint(
  endpoint: string,
  apiKey: string | null,
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<WebSearchHit[]> {
  const guarded = createGuardedFetch({ allowLocal: false, capability: 'research' });
  const timeoutSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000);

  const lower = endpoint.toLowerCase();
  const isTavily = lower.includes('tavily.com');
  const isSearxng = lower.includes('format=json') || /\/search\/?$/i.test(new URL(endpoint).pathname);

  let res: Response;
  if (isTavily) {
    res = await guarded(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        api_key: apiKey ?? '',
        query,
        max_results: limit,
        search_depth: 'basic',
      }),
      signal: timeoutSignal,
    });
  } else if (isSearxng && !apiKey) {
    const u = new URL(endpoint);
    u.searchParams.set('q', query);
    u.searchParams.set('format', 'json');
    res = await guarded(u.toString(), {
      method: 'GET',
      headers: { accept: 'application/json', 'user-agent': USER_AGENT },
      signal: timeoutSignal,
    });
  } else {
    res = await guarded(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({ query, limit }),
      signal: timeoutSignal,
    });
  }

  if (!res.ok) {
    throw new Error(`custom_search_http_${res.status}`);
  }
  const payload = (await res.json()) as {
    results?: Array<{ title?: string; url?: string; snippet?: string; content?: string; publishedDate?: string }>;
  };
  return (payload.results ?? [])
    .filter((item) => typeof item.url === 'string' && /^https?:\/\//i.test(item.url))
    .slice(0, limit)
    .map((item) => ({
      title: String(item.title || item.url).slice(0, 180),
      url: String(item.url),
      snippet: String(item.snippet || item.content || item.title || '').slice(0, 600),
      engine: isTavily ? 'tavily' : isSearxng ? 'searxng' : 'custom',
      ...(item.publishedDate ? { publishedAt: item.publishedDate } : {}),
    }));
}

/**
 * 执行实时公开网页检索（强受 L3 联网策略与 SSRF 防护门禁约束）。
 */
export async function searchWebNow(
  rawQuery: string,
  options: { limit?: number; signal?: AbortSignal } = {},
): Promise<WebSearchResult> {
  const gate = isWebAccessAllowedNow();
  if (!gate.ok) {
    throw new Error(gate.reason);
  }
  const query = rawQuery.trim().slice(0, 300);
  if (!query) {
    return { query: '', engine: 'none', items: [], elapsedMs: 0 };
  }
  const limit = Math.max(1, Math.min(10, options.limit ?? 5));
  const startedAt = Date.now();
  const custom = getWebSearchCustomConfig();

  // 1) 若配置了自定义搜索接口（Tavily / SearXNG / 自建代理），优先使用
  if (custom.url) {
    const items = await searchCustomEndpoint(custom.url, custom.apiKey, query, limit, options.signal);
    return {
      query,
      engine: items[0]?.engine ?? 'custom',
      items,
      elapsedMs: Date.now() - startedAt,
    };
  }

  // 2) 内置免 Key 多源公开聚合检索（并行查询：实时新闻 RSS + 百科摘要 + DuckDuckGo Instant Answer）
  //    兼顾国内直连与海外代理环境，零广告且中英文均精准。
  const guarded = createGuardedFetch({ allowLocal: false, capability: 'research' });
  const errors: string[] = [];
  const hasCjk = /[\u4e00-\u9fff]/.test(query);

  const mkSig = (ms: number) =>
    options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);

  const tasks: Array<Promise<WebSearchHit[]>> = [
    // 源 A：Google News RSS（中英文实时资讯极其干净，无游戏广告）
    (async () => {
      try {
        const gUrl = hasCjk
          ? `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=zh-CN&gl=CN&ceid=CN:zh-Hans`
          : `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`;
        const res = await guarded(gUrl, {
          method: 'GET',
          headers: { 'user-agent': USER_AGENT, accept: 'application/rss+xml, application/xml, text/xml' },
          signal: mkSig(8_000),
        });
        if (!res.ok) {
          errors.push(`gnews_http_${res.status}`);
          return [];
        }
        const { text } = await readLimitedText(res, 450_000);
        return parseBingRssXml(text, Math.max(3, limit), 'google_news');
      } catch (err) {
        errors.push(err instanceof Error ? err.message : 'gnews_failed');
        return [];
      }
    })(),

    // 源 B：Wikipedia MediaWiki API（概念/技术/事实精准摘要）
    (async () => {
      try {
        const host = hasCjk ? 'zh.wikipedia.org' : 'en.wikipedia.org';
        const wUrl = `https://${host}/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&utf8=&format=json&srlimit=${Math.min(3, limit)}`;
        const res = await guarded(wUrl, {
          method: 'GET',
          headers: { 'user-agent': 'ShinianKnowledgeBrain/0.2 (+https://github.com/Sansi-34/shinian)', accept: 'application/json' },
          signal: mkSig(8_000),
        });
        if (!res.ok) return [];
        const data = (await res.json()) as {
          query?: { search?: Array<{ title?: string; snippet?: string; timestamp?: string }> };
        };
        return (data.query?.search ?? [])
          .filter((item) => typeof item.title === 'string' && item.title.trim())
          .map((item) => ({
            title: `${item.title} - Wikipedia`,
            url: `https://${host}/wiki/${encodeURIComponent(String(item.title).replace(/\s+/g, '_'))}`,
            snippet: stripTags(String(item.snippet ?? item.title)).slice(0, 600),
            engine: 'wikipedia',
            ...(item.timestamp ? { publishedAt: item.timestamp } : {}),
          }));
      } catch {
        return [];
      }
    })(),

    // 源 C：Bing News RSS（大陆直连稳定兜底）
    (async () => {
      try {
        const bUrl = `https://www.bing.com/news/search?format=rss&q=${encodeURIComponent(query)}`;
        const res = await guarded(bUrl, {
          method: 'GET',
          headers: { 'user-agent': USER_AGENT, accept: 'application/rss+xml, application/xml, text/xml' },
          signal: mkSig(8_000),
        });
        if (!res.ok) {
          errors.push(`bing_news_http_${res.status}`);
          return [];
        }
        const { text } = await readLimitedText(res, 450_000);
        return parseBingRssXml(text, Math.max(3, limit), 'bing_news');
      } catch (err) {
        errors.push(err instanceof Error ? err.message : 'bing_news_failed');
        return [];
      }
    })(),

    // 源 D：DuckDuckGo Instant Answer API（官方文档链接与概念总结）
    (async () => {
      try {
        const dUrl = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_html=1&skip_disambig=1`;
        const res = await guarded(dUrl, {
          method: 'GET',
          headers: { 'user-agent': USER_AGENT, accept: 'application/json' },
          signal: mkSig(7_000),
        });
        if (!res.ok) return [];
        const data = (await res.json()) as {
          Heading?: string;
          AbstractText?: string;
          AbstractURL?: string;
          RelatedTopics?: Array<{ Text?: string; FirstURL?: string }>;
        };
        const out: WebSearchHit[] = [];
        if (data.AbstractText && data.AbstractURL && /^https?:\/\//i.test(data.AbstractURL)) {
          out.push({
            title: data.Heading || query,
            url: data.AbstractURL,
            snippet: data.AbstractText.slice(0, 600),
            engine: 'duckduckgo_ia',
          });
        }
        for (const rt of data.RelatedTopics ?? []) {
          if (out.length >= 2) break;
          if (rt.Text && rt.FirstURL && /^https?:\/\//i.test(rt.FirstURL)) {
            out.push({
              title: rt.Text.split(' - ')[0].slice(0, 140),
              url: rt.FirstURL,
              snippet: rt.Text.slice(0, 600),
              engine: 'duckduckgo_ia',
            });
          }
        }
        return out;
      } catch {
        return [];
      }
    })(),
  ];

  const [gnewsHits, wikiHits, bingNewsHits, ddgHits] = await Promise.all(tasks);
  // 交错合并：先给 1~2 条百科/权威定义，再交替补实时资讯，去重 URL
  const merged: WebSearchHit[] = [];
  const seenUrls = new Set<string>();
  const pushHit = (hit: WebSearchHit) => {
    if (merged.length >= limit) return;
    const key = hit.url.toLowerCase();
    if (seenUrls.has(key)) return;
    seenUrls.add(key);
    merged.push(hit);
  };

  const preferNews = /最新|新闻|动态|今日|今天|最近|发布|上线|news|latest|today|2025|2026/i.test(query);
  if (preferNews) {
    for (const h of gnewsHits.slice(0, limit)) pushHit(h);
    for (const h of bingNewsHits.slice(0, limit)) pushHit(h);
    for (const h of ddgHits.slice(0, 1)) pushHit(h);
    for (const h of wikiHits.slice(0, 2)) pushHit(h);
  } else {
    for (const h of ddgHits.slice(0, 1)) pushHit(h);
    for (const h of gnewsHits.slice(0, Math.ceil(limit / 2))) pushHit(h);
    for (const h of wikiHits.slice(0, 2)) pushHit(h);
    for (const h of gnewsHits.slice(Math.ceil(limit / 2), limit)) pushHit(h);
    for (const h of bingNewsHits.slice(0, limit)) pushHit(h);
    for (const h of wikiHits.slice(2)) pushHit(h);
    for (const h of ddgHits.slice(1)) pushHit(h);
  }

  if (merged.length > 0) {
    const engines = [...new Set(merged.map((m) => m.engine))].join('+');
    return {
      query,
      engine: engines,
      items: merged,
      elapsedMs: Date.now() - startedAt,
    };
  }

  return {
    query,
    engine: 'builtin_public',
    items: [],
    elapsedMs: Date.now() - startedAt,
    note: errors.length > 0
      ? `内置公开检索暂未取回结果（${errors.slice(0, 3).join('；')}），可在「设置 → 联网与 Agent 接入」配置 Tavily 或 SearXNG。`
      : '未找到相关公开网页结果。',
  };
}

/** 从原始 HTML 提取可读标题与正文纯文本（剥除脚本、样式与冗余标签）。 */
export function extractReadableTextFromHtml(html: string, maxChars = 6000): { title: string; text: string; truncated: boolean } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = stripTags(titleMatch?.[1] ?? '').slice(0, 200);
  const cleaned = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<(?:p|div|section|article|li|h[1-6]|tr|br)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const normalized = decodeHtmlEntities(cleaned)
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const truncated = normalized.length > maxChars;
  return {
    title: title || '网页内容',
    text: normalized.slice(0, maxChars),
    truncated,
  };
}

/** 安全抓取单个公开网页的正文（严禁访问内网/本机 IP，受 L3 联网策略门禁保护）。 */
export async function fetchWebPageText(
  rawUrl: string,
  options: { maxChars?: number; signal?: AbortSignal } = {},
): Promise<WebPageReadResult> {
  const gate = isWebAccessAllowedNow();
  if (!gate.ok) {
    throw new Error(gate.reason);
  }
  const url = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('无效的网页地址，请提供完整的 http(s):// 链接。');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持抓取 http:// 或 https:// 网页。');
  }

  const startedAt = Date.now();
  const guarded = createGuardedFetch({ allowLocal: false, capability: 'research' });
  const sig = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000);
  const res = await guarded(url, {
    method: 'GET',
    headers: { 'user-agent': USER_AGENT, accept: 'text/html, text/plain, application/json;q=0.8' },
    signal: sig,
  });
  if (!res.ok) {
    throw new Error(`抓取网页失败（HTTP ${res.status}）`);
  }
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  const { text: rawBody, truncated: byteTruncated } = await readLimitedText(res, MAX_FETCH_BYTES);
  const maxChars = Math.max(500, Math.min(12_000, options.maxChars ?? 6000));

  if (contentType.includes('text/plain') || contentType.includes('markdown') || contentType.includes('json')) {
    const clean = rawBody.trim();
    return {
      url,
      title: parsed.hostname,
      text: clean.slice(0, maxChars),
      truncated: byteTruncated || clean.length > maxChars,
      elapsedMs: Date.now() - startedAt,
    };
  }

  const extracted = extractReadableTextFromHtml(rawBody, maxChars);
  return {
    url,
    title: extracted.title || parsed.hostname,
    text: extracted.text,
    truncated: byteTruncated || extracted.truncated,
    elapsedMs: Date.now() - startedAt,
  };
}

/** 从用户输入中提取显式贴出的公网 URL（最多 2 个），便于对话中直接抓取阅读。 */
export function extractUrlsFromText(text: string, maxCount = 2): string[] {
  const matches = text.match(/https?:\/\/[^\s<>"{}|\\^`[\]）)】。，；！？]+/gi) ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;:!?)'"]+$/, '');
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxCount) break;
  }
  return out;
}
