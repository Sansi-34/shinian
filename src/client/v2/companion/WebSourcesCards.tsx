// 拾念 V2 · 联网参考来源结构化卡片组件（一键存为外部资料 / 一键记成念头）
import { useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../api';
import type { CompanionWebSource } from '../../types';
import styles from './WebSourcesCards.module.css';

const ENGINE_LABEL: Record<string, string> = {
  github: 'GitHub',
  google_news: 'Google News',
  bing_news: 'Bing News',
  wikipedia: 'Wikipedia',
  duckduckgo_ia: 'DuckDuckGo',
  duckduckgo: 'DuckDuckGo',
  tavily: 'Tavily',
  searxng: 'SearXNG',
  webpage: '网页正文',
};

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function engineBadge(engine: string): string {
  return ENGINE_LABEL[engine] ?? engine;
}

type SavedItemState = {
  resourceId?: string;
  resourceBusy?: boolean;
  resourceError?: string | null;
  captureId?: string;
  captureBusy?: boolean;
  captureError?: string | null;
};

export default function WebSourcesCards({
  sources,
  onSaved,
}: {
  sources: CompanionWebSource[];
  onSaved?: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [stateByUrl, setStateByUrl] = useState<Record<string, SavedItemState>>({});

  if (!sources || sources.length === 0) return null;

  const visible = expanded ? sources : sources.slice(0, 3);
  const hiddenCount = Math.max(0, sources.length - visible.length);

  function patchItem(url: string, patch: Partial<SavedItemState>) {
    setStateByUrl((prev) => ({
      ...prev,
      [url]: { ...prev[url], ...patch },
    }));
  }

  async function handleSaveResource(item: CompanionWebSource) {
    const cur = stateByUrl[item.url];
    if (cur?.resourceBusy || cur?.resourceId) return;
    patchItem(item.url, { resourceBusy: true, resourceError: null });
    try {
      let outcome;
      try {
        outcome = await api.importUrlResource({
          url: item.url,
          title: item.title.slice(0, 280),
          description: item.snippet.slice(0, 1800),
        });
      } catch {
        // 若目标站点拒绝二次抓取，降级为保留链接与摘要入库，确保用户 100% 存得下
        outcome = await api.importUrlResource({
          url: item.url,
          title: item.title.slice(0, 280),
          description: item.snippet.slice(0, 1800),
          noFetch: true,
        });
      }
      const savedId = outcome.resource?.id ?? '';
      patchItem(item.url, { resourceBusy: false, resourceId: savedId || 'saved' });
      onSaved?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '保存失败';
      patchItem(item.url, { resourceBusy: false, resourceError: msg.slice(0, 80) });
    }
  }

  async function handleSaveCapture(item: CompanionWebSource) {
    const cur = stateByUrl[item.url];
    if (cur?.captureBusy || cur?.captureId) return;
    patchItem(item.url, { captureBusy: true, captureError: null });
    try {
      const content = [
        item.title.trim(),
        item.url.trim(),
        item.snippet.trim() ? `\n${item.snippet.trim()}` : '',
      ]
        .filter(Boolean)
        .join('\n')
        .slice(0, 2000);
      const created = await api.createCapture(content);
      patchItem(item.url, { captureBusy: false, captureId: created.capture.id });
      onSaved?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '记入念头失败';
      patchItem(item.url, { captureBusy: false, captureError: msg.slice(0, 80) });
    }
  }

  return (
    <section className={styles.wrap} data-testid="companion-web-sources" aria-label="联网参考来源">
      <div className={styles.header}>
        <div className={styles.headerLeft}>
          <span className={styles.dot} aria-hidden="true" />
          <span className={styles.title}>联网参考来源（{sources.length}）</span>
          <span className={styles.sub}>可直接打开原网页，或一键收入本地资料 / 念头</span>
        </div>
        {sources.length > 3 && (
          <button
            type="button"
            className={styles.toggleBtn}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? '收起' : `展开其余 ${hiddenCount} 条`}
          </button>
        )}
      </div>

      <div className={styles.grid}>
        {visible.map((item, idx) => {
          const st = stateByUrl[item.url] ?? {};
          const isGithub = item.engine === 'github' || item.url.includes('github.com/');
          return (
            <article key={`${item.url}-${idx}`} className={styles.card} data-testid="web-source-card">
              <div className={styles.cardMeta}>
                <span className={`${styles.engineTag} ${isGithub ? styles.engineGithub : ''}`}>
                  {engineBadge(item.engine)}
                </span>
                <span className={styles.host} title={item.url}>
                  {hostOf(item.url)}
                </span>
              </div>

              <a
                href={item.url}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.cardTitle}
                title={item.title}
              >
                {item.title}
              </a>

              {item.snippet && <p className={styles.snippet}>{item.snippet}</p>}

              <div className={styles.actions}>
                {st.resourceId ? (
                  st.resourceId !== 'saved' ? (
                    <Link
                      to={`/resource/${encodeURIComponent(st.resourceId)}`}
                      className={styles.savedLink}
                      data-testid="web-source-saved-resource"
                    >
                      ✓ 已存外部资料 · 查看
                    </Link>
                  ) : (
                    <span className={styles.savedLink}>✓ 已存外部资料</span>
                  )
                ) : (
                  <button
                    type="button"
                    className={styles.actionBtn}
                    disabled={st.resourceBusy}
                    onClick={() => void handleSaveResource(item)}
                    data-testid="web-source-save-resource"
                  >
                    {st.resourceBusy ? '保存中…' : '存为外部资料'}
                  </button>
                )}

                {st.captureId ? (
                  <Link
                    to={`/capture/${encodeURIComponent(st.captureId)}`}
                    className={styles.savedLink}
                    data-testid="web-source-saved-capture"
                  >
                    ✓ 已记成念头 · 查看
                  </Link>
                ) : (
                  <button
                    type="button"
                    className={styles.actionBtn}
                    disabled={st.captureBusy}
                    onClick={() => void handleSaveCapture(item)}
                    data-testid="web-source-save-capture"
                  >
                    {st.captureBusy ? '记录中…' : '记成念头'}
                  </button>
                )}
              </div>

              {(st.resourceError || st.captureError) && (
                <div className={styles.errText}>{st.resourceError || st.captureError}</div>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}
