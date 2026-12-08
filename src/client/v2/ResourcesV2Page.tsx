// 拾念 V2 · 轻量个人资料空间（/resources）
// 产品定位：收藏有价值的外部资料并自然融入 AI 讨论、主题探索与知识网络，不是网盘或企业文档后台。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import api, { ApiError } from '../api';
import {
  RESOURCE_TYPE_LABEL,
  resourceErrorText,
  resourceExtractionReasonText,
  type ExternalResource,
  type ResourceExtractionStatus,
  type ResourceSearchMatch,
  type ResourceType,
  type Topic,
} from '../types';
import { todayDateKey, useDisplayTimezone } from '../scheduleTime';
import { dayLabel } from './format';
import V2Shell from './V2Shell';
import Pill, { type StatusKind } from './ui/Pill';
import Spinner from './ui/Spinner';
import ResourceQuickImportPanel, { type ImportTab } from './resource/ResourceQuickImportPanel';
import './shared.css';
import styles from './ResourcesV2Page.module.css';

const TYPE_FILTERS: Array<{ value: 'all' | ResourceType; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'pdf', label: 'PDF 文档' },
  { value: 'url', label: '网页链接' },
  { value: 'github', label: 'GitHub' },
  { value: 'doc', label: '文档摘录' },
  { value: 'paper', label: '论文资料' },
  { value: 'text', label: '文本笔记' },
];

function statusPillKind(status: ResourceExtractionStatus): StatusKind {
  if (status === 'completed') return 'done';
  if (status === 'processing' || status === 'pending') return 'active';
  return 'partial';
}

function statusPillLabel(r: ExternalResource): string {
  if (r.extractionStatus === 'completed') return '可检索原文';
  if (r.extractionStatus === 'processing' || r.extractionStatus === 'pending') return '解析中';
  if (r.extractionError === 'body_unavailable') return '仅存链接';
  if (r.extractionError === 'requires_ocr' || r.extractionError === 'no_text_layer') return '无文字层';
  return '解析未完成';
}

function formatHostname(rawUrl: string | null): string | null {
  if (!rawUrl) return null;
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return rawUrl;
  }
}

export default function ResourcesV2Page() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [timezone] = useDisplayTimezone();
  const today = todayDateKey(timezone);

  const initialType = (searchParams.get('type') as 'all' | ResourceType) || 'all';
  const initialQ = searchParams.get('q') ?? '';

  const [items, setItems] = useState<ExternalResource[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [typeFilter, setTypeFilter] = useState<'all' | ResourceType>(initialType);
  const [query, setQuery] = useState(initialQ);
  const [chunkMatches, setChunkMatches] = useState<ResourceSearchMatch[]>([]);
  const [searchingChunks, setSearchingChunks] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; to?: string } | null>(null);

  const [importOpen, setImportOpen] = useState(() => searchParams.get('import') === '1');
  const [importTab, setImportTab] = useState<ImportTab>('pdf');

  useEffect(() => {
    api
      .listTopics({ archived: 'exclude', limit: 60 })
      .then((res) => setTopics(res.topics ?? []))
      .catch(() => setTopics([]));
  }, []);

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listResources({
        q: query.trim() || undefined,
        resourceType: typeFilter === 'all' ? undefined : typeFilter,
        limit: 60,
      });
      setItems(res.items ?? []);
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        setError(resourceErrorText(code || (e.status === 401 ? 'unauthenticated' : 'forbidden')));
      } else {
        setError(resourceErrorText(code, '资料列表加载失败，请检查网络连接后重试。'));
      }
    } finally {
      setLoading(false);
    }
  }, [query, typeFilter]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void loadList();
    }, query ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [loadList, query]);

  // 搜索词非空时，同步检索资料正文分段（带页码与偏移，支持直达原文）
  useEffect(() => {
    const cleanQ = query.trim();
    if (!cleanQ) {
      setChunkMatches([]);
      setSearchingChunks(false);
      return;
    }
    const controller = new AbortController();
    setSearchingChunks(true);
    const timer = window.setTimeout(() => {
      api
        .searchResourceChunks(
          {
            q: cleanQ,
            resourceType: typeFilter === 'all' ? undefined : typeFilter,
            limit: 12,
          },
          controller.signal
        )
        .then((res) => setChunkMatches(res.matches ?? []))
        .catch(() => {
          if (!controller.signal.aborted) setChunkMatches([]);
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearchingChunks(false);
        });
    }, 220);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [query, typeFilter]);

  function openImportWithTab(tab: ImportTab) {
    setImportTab(tab);
    setImportOpen(true);
  }

  function handleChangeType(next: 'all' | ResourceType) {
    setTypeFilter(next);
    const nextParams = new URLSearchParams(searchParams);
    if (next === 'all') nextParams.delete('type');
    else nextParams.set('type', next);
    setSearchParams(nextParams, { replace: true });
  }

  const completedCount = useMemo(
    () => items.filter((i) => i.extractionStatus === 'completed').length,
    [items]
  );
  const bookmarkOrFailedCount = items.length - completedCount;
  const isEmpty = !loading && !error && items.length === 0 && chunkMatches.length === 0;

  return (
    <V2Shell
      rightTitle="资料空间"
      right={
        <>
          <div>
            <h3 className="v2-groupTitle">收藏入口</h3>
            <div className="v2-sideActions">
              <button
                type="button"
                className="v2-sideAction"
                onClick={() => openImportWithTab('pdf')}
                data-testid="side-import-pdf"
              >
                <span>+ 上传 PDF 文档</span>
              </button>
              <button
                type="button"
                className="v2-sideAction"
                onClick={() => openImportWithTab('url')}
                data-testid="side-import-url"
              >
                <span>+ 保存网页 / GitHub 链接</span>
              </button>
              <button
                type="button"
                className="v2-sideAction"
                onClick={() => openImportWithTab('text')}
                data-testid="side-import-text"
              >
                <span>+ 粘贴论文 / 文档摘录</span>
              </button>
            </div>
          </div>

          <div>
            <h3 className="v2-groupTitle">当前视图</h3>
            <div className="v2-groupItem">
              已收藏
              <span>{items.length}</span>
            </div>
            <div className="v2-groupItem">
              可检索原文
              <span>{completedCount}</span>
            </div>
            {bookmarkOrFailedCount > 0 && (
              <div className="v2-groupItem">
                仅链接 / 无文字层
                <span>{bookmarkOrFailedCount}</span>
              </div>
            )}
          </div>

          <div>
            <h3 className="v2-groupTitle">边界说明</h3>
            <p className="v2-groupNote">
              外部资料始终与你的个人实践、长期记忆分开标注。AI 讨论只依据可核对原文，不会自动代表你已掌握该知识。
            </p>
          </div>
        </>
      }
      statusLeft={`个人资料 ${items.length} · 可检索原文 ${completedCount}`}
      statusRight={<span>轻量阅读与探索</span>}
    >
      <div className={styles.wrap} data-testid="resources-page">
        <header className={styles.header}>
          <div className={styles.titleGroup}>
            <h1 className={styles.pageTitle}>个人资料</h1>
            <p className={styles.pageSub}>
              收藏阅读过的手册、网页与文摘，随时带入主题探索与 AI 原文问答
            </p>
          </div>
          <button
            type="button"
            className={styles.addBtn}
            onClick={() => setImportOpen((v) => !v)}
            data-testid="resource-toggle-import-btn"
          >
            {importOpen ? '收起收藏栏' : '+ 收藏资料'}
          </button>
        </header>

        {importOpen && (
          <ResourceQuickImportPanel
            defaultTab={importTab}
            topics={topics}
            onClose={() => setImportOpen(false)}
            onImported={({ resource, duplicate, linkedTopicId }) => {
              setNotice({
                text: duplicate
                  ? `资料库已有相同内容的《${resource.title}》，未重复创建。`
                  : resource.extractionStatus === 'completed'
                    ? `已保存并提取《${resource.title}》原文${linkedTopicId ? '（已关联主题）' : ''}。`
                    : `已保存《${resource.title}》（${resourceExtractionReasonText(
                        resource.extractionStatus,
                        resource.extractionError
                      )}）。`,
                to: `/resource/${resource.id}`,
              });
              void loadList();
            }}
          />
        )}

        {notice && (
          <div className={styles.noticeBanner} role="status" data-testid="resources-notice">
            <span>{notice.text}</span>
            {notice.to && (
              <Link to={notice.to} className={styles.matchLink} data-testid="resources-notice-open">
                查看资料 →
              </Link>
            )}
          </div>
        )}

        <div className={styles.filterBar}>
          <div className={styles.searchRow}>
            <input
              type="search"
              className={styles.searchInput}
              placeholder="搜索资料标题、备注或 PDF / 网页原文内容…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              data-testid="resources-search-input"
            />
            {query && (
              <button
                type="button"
                className={styles.clearBtn}
                onClick={() => setQuery('')}
              >
                清除
              </button>
            )}
          </div>

          <div className={styles.typeChips} role="tablist" aria-label="资料类型筛选">
            {TYPE_FILTERS.map((f) => (
              <button
                key={f.value}
                type="button"
                role="tab"
                aria-selected={typeFilter === f.value}
                className={`${styles.chip} ${typeFilter === f.value ? styles.chipActive : ''}`}
                onClick={() => handleChangeType(f.value)}
                data-testid={`resources-filter-${f.value}`}
              >
                {f.label}
              </button>
            ))}
          </div>
        </div>

        {/* 原文段落级精确命中（带页码定位） */}
        {query.trim() && (searchingChunks || chunkMatches.length > 0) && (
          <section className={styles.matchesSection} data-testid="resources-chunk-matches">
            <h2 className={styles.sectionLabel}>
              原文段落命中 {searchingChunks ? '（检索中…）' : `（${chunkMatches.length} 处）`}
            </h2>
            <ul className={styles.matchList}>
              {chunkMatches.map((m) => {
                const targetUrl = `/resource/${encodeURIComponent(m.resourceId)}?${new URLSearchParams(
                  {
                    ...(m.page !== null ? { page: String(m.page) } : {}),
                    chunk: String(m.ordinal),
                    locate: query.trim().slice(0, 36),
                  }
                ).toString()}`;
                return (
                  <li
                    key={`${m.resourceId}-${m.ordinal}`}
                    className={styles.matchItem}
                    data-testid="resource-chunk-match-item"
                  >
                    <div className={styles.matchHead}>
                      {m.page !== null && <span className={styles.pageBadge}>第 {m.page} 页</span>}
                      <span className={styles.typeBadge}>
                        {RESOURCE_TYPE_LABEL[m.resourceType as ResourceType] ?? m.resourceType}
                      </span>
                      <Link to={targetUrl} className={styles.matchLink} data-testid="resource-chunk-match-link">
                        {m.title}
                      </Link>
                    </div>
                    <p className={styles.matchExcerpt}>{m.excerpt}</p>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {loading && (
          <p className="v2-state">
            <Spinner />
          </p>
        )}

        {!loading && error && (
          <div className="v2-state" role="alert" data-testid="resources-error">
            <span>{error}</span>{' '}
            <button type="button" className="v2-linkBtn" onClick={() => void loadList()}>
              重试
            </button>
          </div>
        )}

        {isEmpty && (
          <div className={styles.emptyWrap} data-testid="resources-empty">
            <h2 className={styles.emptyTitle}>
              {query.trim() || typeFilter !== 'all' ? '没有匹配的资料' : '还没有收藏的外部资料'}
            </h2>
            <p className={styles.emptyDesc}>
              {query.trim() || typeFilter !== 'all'
                ? '可以尝试调整搜索关键词，或切换回「全部」类型查看所有已保存资料。'
                : '你可以把正在阅读的芯片手册 PDF、技术文章链接或论文摘录保存在这里，并在主题探索与 AI 对话中按真实原文引用。'}
            </p>
            <div className={styles.emptyActions}>
              {query.trim() || typeFilter !== 'all' ? (
                <button
                  type="button"
                  className={styles.ghostBtn}
                  onClick={() => {
                    setQuery('');
                    handleChangeType('all');
                  }}
                >
                  清除筛选条件
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className={styles.addBtn}
                    onClick={() => openImportWithTab('pdf')}
                    data-testid="empty-import-pdf-btn"
                  >
                    上传 PDF 文档
                  </button>
                  <button
                    type="button"
                    className={styles.ghostBtn}
                    onClick={() => openImportWithTab('url')}
                  >
                    保存网页链接
                  </button>
                  <button
                    type="button"
                    className={styles.ghostBtn}
                    onClick={() => openImportWithTab('text')}
                  >
                    粘贴文摘
                  </button>
                </>
              )}
            </div>
          </div>
        )}

        {!loading && !error && items.length > 0 && (
          <ul className={styles.list} data-testid="resources-list">
            {items.map((r) => {
              const host = formatHostname(r.sourceUrl);
              const pages =
                typeof r.sourceMetadata?.pages === 'number' && r.sourceMetadata.pages > 0
                  ? `${r.sourceMetadata.pages} 页`
                  : null;
              const chars =
                r.charCount > 0
                  ? r.charCount >= 1000
                    ? `${(r.charCount / 1000).toFixed(1)}k 字`
                    : `${r.charCount} 字`
                  : null;

              return (
                <li
                  key={r.id}
                  className={styles.row}
                  data-testid="resource-list-item"
                  data-resource-id={r.id}
                >
                  <div className={styles.rowMain}>
                    <div className={styles.rowTop}>
                      <span className={styles.typeBadge}>
                        {RESOURCE_TYPE_LABEL[r.resourceType] ?? r.resourceType}
                      </span>
                      <Link
                        to={`/resource/${encodeURIComponent(r.id)}`}
                        className={styles.rowTitle}
                        data-testid="resource-item-link"
                      >
                        {r.title}
                      </Link>
                    </div>

                    {r.description && <p className={styles.rowSub}>{r.description}</p>}

                    <div className={styles.rowMeta}>
                      <span>{dayLabel(r.updatedAt, timezone, today)}</span>
                      {pages && <span>{pages}</span>}
                      {chars && <span>{chars}</span>}
                      {host && r.sourceUrl && (
                        <a
                          href={r.sourceUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={styles.extLink}
                          onClick={(e) => e.stopPropagation()}
                        >
                          {host} ↗
                        </a>
                      )}
                      {r.extractionStatus === 'failed' && (
                        <span>
                          {resourceExtractionReasonText(r.extractionStatus, r.extractionError)}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className={styles.rowSide}>
                    <Pill kind={statusPillKind(r.extractionStatus)}>{statusPillLabel(r)}</Pill>
                    {r.extractionStatus === 'completed' && (
                      <button
                        type="button"
                        className={styles.actionLink}
                        style={{ background: 'transparent', cursor: 'pointer' }}
                        onClick={() => navigate(`/resource/${encodeURIComponent(r.id)}?ask=1`)}
                        data-testid="resource-item-ask-btn"
                      >
                        问 AI
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </V2Shell>
  );
}
