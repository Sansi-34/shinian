// 拾念 V2 · 资料详情、PDF 页码原文阅读与 AI 探索页（/resource/:resourceId）
// 支持：
// 1. 原文分段阅读、PDF 页码快速跳转与页内检索；
// 2. 从搜索结果或 AI 引用点击定位到真实原文页码与段落；
// 3. 单份资料深度提问 + 联合最多 3 份其他资料对比讨论（POST /api/resources/:id/analyze）；
// 4. 将讨论结果由用户确认保存为念头或经验笔记；
// 5. 关联已有主题、查看原始来源、诚实处理解析失败/来源失效/AI 未配置/权限异常。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import api, { ApiError } from '../api';
import {
  RESOURCE_TYPE_LABEL,
  resourceErrorText,
  resourceExtractionReasonText,
  type AiConfig,
  type ExternalResource,
  type KnowledgeRelation,
  type Topic,
  type WorkspaceAiReference,
} from '../types';
import { todayDateKey, useDisplayTimezone } from '../scheduleTime';
import { dayLabel } from './format';
import V2Shell from './V2Shell';
import Pill from './ui/Pill';
import Spinner from './ui/Spinner';
import HoldConfirm from './ui/HoldConfirm';
import ReturnBar from './ui/ReturnBar';
import ContextSourcesPanel from './memory/ContextSourcesPanel';
import SaveDiscussionOutcomeModal, {
  type SaveOutcomeKind,
} from './resource/SaveDiscussionOutcomeModal';
import './shared.css';
import styles from './ResourceV2DetailPage.module.css';

const QUICK_QUESTIONS = [
  '提炼这份资料的核心结论与关键参数',
  '这份资料提到的前置条件或常见坑有哪些？',
  '如何把这份资料的内容应用到我当前的项目实践中？',
];

export default function ResourceV2DetailPage() {
  const { resourceId = '' } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [timezone] = useDisplayTimezone();
  const today = todayDateKey(timezone);

  const [resource, setResource] = useState<ExternalResource | null>(null);
  const [allResources, setAllResources] = useState<ExternalResource[]>([]);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [relations, setRelations] = useState<KnowledgeRelation[]>([]);
  const [relationNodes, setRelationNodes] = useState<WorkspaceAiReference[]>([]);
  const [aiCfg, setAiCfg] = useState<AiConfig | null | undefined>(undefined);

  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; to?: string } | null>(null);

  // 编辑标题与备注
  const [editing, setEditing] = useState(false);
  const [titleDraft, setTitleDraft] = useState('');
  const [descDraft, setDescDraft] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);

  // 关联主题
  const [pickTopicId, setPickTopicId] = useState('');
  const [linkingTopic, setLinkingTopic] = useState(false);

  // 阅读器页码定位与段内过滤
  const initialPage = searchParams.get('page') ? Number(searchParams.get('page')) : null;
  const initialChunk = searchParams.get('chunk') ? Number(searchParams.get('chunk')) : null;
  const initialLocate = searchParams.get('locate') ?? '';

  const [activePage, setActivePage] = useState<number | null>(
    initialPage && Number.isFinite(initialPage) ? initialPage : null
  );
  const [highlightedOrdinal, setHighlightedOrdinal] = useState<number | null>(
    initialChunk !== null && Number.isFinite(initialChunk) ? initialChunk : null
  );
  const [readerFilter, setReaderFilter] = useState('');
  const chunkRefs = useRef<Record<number, HTMLDivElement | null>>({});

  // AI 资料探索与多资料对比状态
  const [askOpen, setAskOpen] = useState(() => searchParams.get('ask') === '1');
  const [question, setQuestion] = useState('');
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [analyzeErrorCode, setAnalyzeErrorCode] = useState<string | null>(null);
  const [answerState, setAnswerState] = useState<{
    question: string;
    answer: string;
    citations: WorkspaceAiReference[];
    status: 'answered' | 'no_evidence';
  } | null>(null);
  const analyzeAbortRef = useRef<AbortController | null>(null);

  // 保存为念头 / 经验弹窗
  const [saveModal, setSaveModal] = useState<{
    open: boolean;
    kind: SaveOutcomeKind;
  }>({ open: false, kind: 'thought' });

  // 重试解析提示
  const [retrying, setRetrying] = useState(false);

  const loadAll = useCallback(async () => {
    if (!resourceId) return;
    setLoading(true);
    setNotFound(false);
    setError(null);
    try {
      const [resDetail, relRes, topicRes, listRes, aiSettings] = await Promise.all([
        api.getResource(resourceId),
        api
          .listKnowledgeRelations({ node: `resource:${resourceId}`, status: 'confirmed', limit: 50 })
          .catch(() => ({ items: [] as KnowledgeRelation[], nodes: [] as WorkspaceAiReference[] })),
        api.listTopics({ archived: 'exclude', limit: 60 }).catch(() => ({ topics: [] as Topic[] })),
        api.listResources({ status: 'completed', limit: 40 }).catch(() => ({ items: [] as ExternalResource[] })),
        api.getAiSettings().catch(() => ({ config: null })),
      ]);

      setResource(resDetail.resource);
      setTitleDraft(resDetail.resource.title);
      setDescDraft(resDetail.resource.description ?? '');
      setRelations(relRes.items ?? []);
      setRelationNodes(relRes.nodes ?? []);
      setTopics(topicRes.topics ?? []);
      setAllResources((listRes.items ?? []).filter((item) => item.id !== resourceId));
      setAiCfg(aiSettings.config ?? null);
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        setNotFound(true);
      } else if (e instanceof ApiError && (e.status === 401 || e.status === 403)) {
        setError(resourceErrorText(e.status === 401 ? 'unauthenticated' : 'forbidden'));
      } else {
        const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
        setError(resourceErrorText(code, '资料加载失败，请稍后重试。'));
      }
    } finally {
      setLoading(false);
    }
  }, [resourceId]);

  useEffect(() => {
    setAnswerState(null);
    setAnalyzeError(null);
    setCompareIds([]);
    void loadAll();
  }, [loadAll]);

  // 根据 URL ?locate=... 或 ?chunk=... 自动定位并滚动到匹配段落
  const chunks = resource?.chunks ?? [];
  useEffect(() => {
    if (!chunks.length) return;
    let targetOrdinal: number | null =
      initialChunk !== null && Number.isFinite(initialChunk) ? initialChunk : null;
    if (targetOrdinal === null && initialLocate.trim()) {
      const needle = initialLocate.trim().toLowerCase().slice(0, 24);
      const found = chunks.find((c) => c.text.toLowerCase().includes(needle));
      if (found) targetOrdinal = found.ordinal;
    }
    if (targetOrdinal !== null) {
      setHighlightedOrdinal(targetOrdinal);
      const timer = window.setTimeout(() => {
        chunkRefs.current[targetOrdinal!]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }, 120);
      return () => window.clearTimeout(timer);
    }
  }, [chunks, initialChunk, initialLocate]);

  const pages = useMemo(() => {
    const set = new Set<number>();
    for (const c of chunks) {
      if (typeof c.page === 'number' && c.page > 0) set.add(c.page);
    }
    return [...set].sort((a, b) => a - b);
  }, [chunks]);

  const visibleChunks = useMemo(() => {
    const q = readerFilter.trim().toLowerCase();
    return chunks.filter((c) => {
      if (activePage !== null && c.page !== activePage) return false;
      if (q && !c.text.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [chunks, activePage, readerFilter]);

  // 已关联的主题列表
  const linkedTopics = useMemo(() => {
    const out: Array<{ relationId: string; revision: number; topicId: string; title: string }> = [];
    for (const rel of relations) {
      const otherRef =
        rel.sourceRef === `resource:${resourceId}` ? rel.targetRef : rel.sourceRef;
      if (!otherRef.startsWith('topic:')) continue;
      const tid = otherRef.slice('topic:'.length);
      const node = relationNodes.find((n) => n.ref === otherRef);
      const topicObj = topics.find((t) => t.id === tid);
      out.push({
        relationId: rel.id,
        revision: rel.revision,
        topicId: tid,
        title: topicObj?.name || node?.title || tid,
      });
    }
    return out;
  }, [relations, relationNodes, resourceId, topics]);

  const availableTopicsToLink = useMemo(() => {
    const linkedSet = new Set(linkedTopics.map((t) => t.topicId));
    return topics.filter((t) => !linkedSet.has(t.id));
  }, [topics, linkedTopics]);

  async function handleSaveMeta() {
    if (!resource || !titleDraft.trim() || savingEdit) return;
    setSavingEdit(true);
    setError(null);
    try {
      const updated = await api.editResource(resource.id, {
        revision: resource.revision,
        title: titleDraft.trim(),
        description: descDraft.trim() ? descDraft.trim() : null,
      });
      setResource((prev) => ({
        ...updated.resource,
        chunks: updated.resource.chunks ?? prev?.chunks,
      }));
      setEditing(false);
      setNotice({ text: '已更新资料标题与备注。' });
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      setError(resourceErrorText(code, '保存资料信息失败。'));
    } finally {
      setSavingEdit(false);
    }
  }

  async function handleLinkTopic() {
    if (!resource || !pickTopicId || linkingTopic) return;
    setLinkingTopic(true);
    try {
      const targetTopic = topics.find((t) => t.id === pickTopicId);
      await api.createKnowledgeRelation({
        sourceRef: `resource:${resource.id}`,
        targetRef: `topic:${pickTopicId}`,
        type: 'related',
        basis: `关联外部资料《${resource.title.slice(0, 60)}》到主题《${targetTopic?.name ?? ''}》`,
      });
      setPickTopicId('');
      const relRes = await api.listKnowledgeRelations({
        node: `resource:${resource.id}`,
        status: 'confirmed',
        limit: 50,
      });
      setRelations(relRes.items ?? []);
      setRelationNodes(relRes.nodes ?? []);
      setNotice({
        text: `已关联到主题《${targetTopic?.name ?? '目标主题'}》。`,
        to: `/topics/${pickTopicId}`,
      });
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      setError(resourceErrorText(code, '关联主题失败。'));
    } finally {
      setLinkingTopic(false);
    }
  }

  async function handleUnlinkTopic(relationId: string, revision: number) {
    try {
      await api.deleteKnowledgeRelation(relationId, revision);
      setRelations((prev) => prev.filter((r) => r.id !== relationId));
      setNotice({ text: '已解除该主题关联（资料本身仍保留）。' });
    } catch {
      setError('解除主题关联失败，请刷新后重试。');
    }
  }

  async function handleDeleteResource() {
    if (!resource) return;
    try {
      await api.deleteResource(resource.id, resource.revision);
      navigate('/resources', { replace: true });
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      setError(resourceErrorText(code, '删除资料失败，请刷新后重试。'));
    }
  }

  async function handleRetryExtraction() {
    if (!resource || retrying) return;
    setRetrying(true);
    setError(null);
    try {
      const res = await api.retryResourceExtraction(resource.id, resource.revision);
      setResource(res.resource);
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const msg = e instanceof ApiError ? String(e.body?.message ?? '') : undefined;
      setError(resourceErrorText(code, '重新解析未完成。', msg));
    } finally {
      setRetrying(false);
    }
  }

  function toggleCompareId(id: string) {
    setCompareIds((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id);
      if (prev.length >= 3) return prev;
      return [...prev, id];
    });
  }

  async function handleAskResource(overrideQuestion?: string) {
    if (!resource || analyzing) return;
    const qText = (overrideQuestion ?? question).trim();
    if (overrideQuestion !== undefined) setQuestion(overrideQuestion);

    analyzeAbortRef.current?.abort();
    const controller = new AbortController();
    analyzeAbortRef.current = controller;
    setAnalyzing(true);
    setAnalyzeError(null);
    setAnalyzeErrorCode(null);

    try {
      const res = await api.analyzeResource(
        resource.id,
        {
          question: qText || undefined,
          compareWith: compareIds.map((id) => `resource:${id}`),
        },
        controller.signal
      );
      setAnswerState({
        question: qText || '总结这份资料的核心知识与适用场景',
        answer: res.answer,
        citations: res.citations ?? [],
        status: res.status,
      });
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') {
        setAnalyzeError('已取消本次分析。');
      } else {
        const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
        const msg = e instanceof ApiError ? String(e.body?.message ?? '') : undefined;
        setAnalyzeErrorCode(code || null);
        setAnalyzeError(resourceErrorText(code, 'AI 资料分析失败，请稍后重试。', msg));
      }
    } finally {
      if (analyzeAbortRef.current === controller) analyzeAbortRef.current = null;
      setAnalyzing(false);
    }
  }

  function handleLocateCitation(citedResourceId: string, excerpt: string) {
    if (citedResourceId !== resourceId) {
      const snippet = excerpt.replace(/\s+/g, ' ').trim().slice(0, 28);
      navigate(
        `/resource/${encodeURIComponent(citedResourceId)}${
          snippet ? `?locate=${encodeURIComponent(snippet)}` : ''
        }`
      );
      return;
    }
    const clean = excerpt.replace(/\s+/g, ' ').trim().slice(0, 26).toLowerCase();
    const matched =
      (clean
        ? chunks.find((c) => c.text.replace(/\s+/g, ' ').toLowerCase().includes(clean))
        : chunks[0]) ?? chunks[0];
    if (!matched) return;
    if (activePage !== null && matched.page !== activePage) {
      setActivePage(null);
    }
    setReaderFilter('');
    setHighlightedOrdinal(matched.ordinal);
    window.setTimeout(() => {
      chunkRefs.current[matched.ordinal]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }, 80);
  }

  function selectPage(p: number | null) {
    setActivePage(p);
    const next = new URLSearchParams(searchParams);
    if (p === null) next.delete('page');
    else next.set('page', String(p));
    setSearchParams(next, { replace: true });
  }

  if (loading) {
    return (
      <V2Shell statusLeft="加载资料中…">
        <div className={styles.wrap}>
          <p className="v2-state">
            <Spinner />
          </p>
        </div>
      </V2Shell>
    );
  }

  if (notFound) {
    return (
      <V2Shell statusLeft="来源已失效">
        <div className={styles.wrap} data-testid="resource-not-found">
          <div className={styles.stateBanner}>
            <h1 className={styles.stateTitle}>这份资料不存在或已被删除（来源已失效）</h1>
            <p className={styles.stateDesc}>
              原始资料删除后，其正文分段索引与知识网络引用关系会一并清理，不会保留虚假快照。
            </p>
            <div>
              <Link to="/resources" className={styles.ghostBtn}>
                ← 返回个人资料空间
              </Link>
            </div>
          </div>
        </div>
      </V2Shell>
    );
  }

  if (!resource) {
    return (
      <V2Shell statusLeft="加载失败">
        <div className={styles.wrap}>
          <div className={styles.stateBanner} role="alert">
            <h1 className={styles.stateTitle}>无法读取资料</h1>
            <p className={styles.stateDesc}>{error || '请检查登录状态或网络连接后重试。'}</p>
            <div>
              <button type="button" className={styles.ghostBtn} onClick={() => void loadAll()}>
                重试
              </button>
            </div>
          </div>
        </div>
      </V2Shell>
    );
  }

  const aiUnavailable = aiCfg === null || (aiCfg !== undefined && !aiCfg.enabled);
  const canAskAi = resource.extractionStatus === 'completed' && chunks.length > 0;

  return (
    <V2Shell
      rightTitle="来源与关联"
      right={
        <>
          <div>
            <h3 className="v2-groupTitle">资料信息</h3>
            <div className="v2-groupItem">
              类型
              <span>{RESOURCE_TYPE_LABEL[resource.resourceType] ?? resource.resourceType}</span>
            </div>
            <div className="v2-groupItem">
              正文字符
              <span>{resource.charCount.toLocaleString()}</span>
            </div>
            {pages.length > 0 && (
              <div className="v2-groupItem">
                提取页数
                <span>{pages.length} 页</span>
              </div>
            )}
            <div className="v2-groupItem">
              原文段落
              <span>{chunks.length} 段</span>
            </div>
            <div className="v2-groupItem">
              收录于
              <span>{dayLabel(resource.createdAt, timezone, today)}</span>
            </div>
          </div>

          <div>
            <h3 className="v2-groupTitle">关联主题（{linkedTopics.length}）</h3>
            {linkedTopics.length > 0 ? (
              <div className={styles.sideTopicList} data-testid="resource-linked-topics">
                {linkedTopics.map((t) => (
                  <div key={t.relationId} className={styles.sideTopicRow}>
                    <Link to={`/topics/${t.topicId}`} className={styles.sideTopicLink}>
                      {t.title}
                    </Link>
                    <button
                      type="button"
                      className={styles.unlinkBtn}
                      onClick={() => void handleUnlinkTopic(t.relationId, t.revision)}
                      title="解除与该主题的关联"
                    >
                      移除
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <p className="v2-groupNote">尚未关联特定主题，资料可独立存在。</p>
            )}

            {availableTopicsToLink.length > 0 && (
              <div className={styles.sideLinkForm}>
                <select
                  className={styles.select}
                  style={{ fontSize: 12, padding: '5px 8px' }}
                  value={pickTopicId}
                  onChange={(e) => setPickTopicId(e.target.value)}
                  aria-label="选择要关联的主题"
                  data-testid="resource-link-topic-select"
                >
                  <option value="">关联到已有主题…</option>
                  {availableTopicsToLink.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className={styles.ghostBtn}
                  disabled={!pickTopicId || linkingTopic}
                  onClick={() => void handleLinkTopic()}
                  data-testid="resource-link-topic-btn"
                >
                  关联
                </button>
              </div>
            )}
          </div>

          <div>
            <h3 className="v2-groupTitle">探索与联动</h3>
            <div className="v2-sideActions">
              {canAskAi && (
                <Link
                  to={`/?mode=discuss&resourceId=${encodeURIComponent(resource.id)}${
                    linkedTopics[0] ? `&topicId=${encodeURIComponent(linkedTopics[0].topicId)}` : ''
                  }`}
                  className="v2-sideAction"
                  data-testid="resource-send-to-home-chat"
                >
                  <span>带入首页上下文对话 →</span>
                </Link>
              )}
              <Link
                to={`/graph?node=${encodeURIComponent(`resource:${resource.id}`)}`}
                className="v2-sideAction"
              >
                <span>在知识网络中查看关联</span>
              </Link>
            </div>
          </div>

          <div>
            <h3 className="v2-groupTitle">管理</h3>
            <HoldConfirm
              label="长按删除这份资料"
              onConfirm={() => void handleDeleteResource()}
            />
            <p className="v2-groupNote" style={{ marginTop: 6 }}>
              删除后将同步移除原文分段索引与关联关系，不影响已独立保存的个人念头。
            </p>
          </div>
        </>
      }
      statusLeft={`${RESOURCE_TYPE_LABEL[resource.resourceType]} · ${resource.charCount} 字`}
      statusRight={<span>外部参考资料（basis: external）</span>}
    >
      <ReturnBar returnTo={searchParams.get('returnTo')} />
      <div className={styles.wrap} data-testid="resource-detail-page">
        <div className={styles.backRow}>
          <Link to="/resources" className={styles.backLink}>
            ← 个人资料
          </Link>
          <div className={styles.headActions}>
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => setEditing((v) => !v)}
              data-testid="resource-edit-toggle-btn"
            >
              {editing ? '取消编辑' : '编辑标题/备注'}
            </button>
            {canAskAi && (
              <button
                type="button"
                className={styles.primaryBtn}
                onClick={() => setAskOpen((v) => !v)}
                data-testid="resource-toggle-ask-btn"
              >
                {askOpen ? '收起 AI 询问' : '向 AI 询问资料'}
              </button>
            )}
          </div>
        </div>

        {notice && (
          <div className={styles.noticeBar} role="status" data-testid="resource-detail-notice">
            <span>{notice.text}</span>
            {notice.to && (
              <Link to={notice.to} className={styles.originLink}>
                前往查看 →
              </Link>
            )}
          </div>
        )}

        {error && (
          <p className={styles.alertError} role="alert">
            {error}
          </p>
        )}

        <header className={styles.docHeader}>
          <div className={styles.metaBadges}>
            <span className={styles.typeBadge}>
              {RESOURCE_TYPE_LABEL[resource.resourceType] ?? resource.resourceType}
            </span>
            <Pill
              kind={
                resource.extractionStatus === 'completed'
                  ? 'done'
                  : resource.extractionStatus === 'failed'
                    ? 'partial'
                    : 'active'
              }
            >
              {resourceExtractionReasonText(resource.extractionStatus, resource.extractionError)}
            </Pill>
            {resource.sourceMetadata?.filename && (
              <span>原始文件：{resource.sourceMetadata.filename}</span>
            )}
            {resource.sourceMetadata?.author && <span>作者：{resource.sourceMetadata.author}</span>}
          </div>

          {editing ? (
            <div className={styles.editBox}>
              <input
                type="text"
                className={styles.input}
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                placeholder="资料标题"
                data-testid="resource-edit-title-input"
              />
              <textarea
                className={styles.textarea}
                value={descDraft}
                onChange={(e) => setDescDraft(e.target.value)}
                placeholder="补充收藏背景或阅读备注（留空可清除）"
                data-testid="resource-edit-desc-input"
              />
              <div className={styles.editActions}>
                <button
                  type="button"
                  className={styles.ghostBtn}
                  onClick={() => setEditing(false)}
                  disabled={savingEdit}
                >
                  取消
                </button>
                <button
                  type="button"
                  className={styles.primaryBtn}
                  onClick={() => void handleSaveMeta()}
                  disabled={!titleDraft.trim() || savingEdit}
                  data-testid="resource-edit-save-btn"
                >
                  保存修改
                </button>
              </div>
            </div>
          ) : (
            <>
              <h1 className={styles.docTitle} data-testid="resource-detail-title">
                {resource.title}
              </h1>
              {resource.description && <p className={styles.docDesc}>{resource.description}</p>}
            </>
          )}

          {resource.sourceUrl && (
            <div className={styles.originBar}>
              <span>原始来源：</span>
              <a
                href={resource.sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.originLink}
                data-testid="resource-original-source-link"
              >
                {resource.sourceUrl} ↗
              </a>
            </div>
          )}
        </header>

        {/* 向 AI 询问资料 & 多资料联合对比面板 */}
        {askOpen && canAskAi && (
          <section className={styles.askBox} data-testid="resource-ask-panel">
            <div className={styles.askHead}>
              <h2 className={styles.askTitle}>向 AI 询问这份资料</h2>
              <span className={styles.askHint}>
                仅基于所选资料真实原文作答，不混入未授权猜测
              </span>
            </div>

            {aiUnavailable && (
              <div className={styles.noticeBar} data-testid="resource-ai-unconfigured-banner">
                <span>
                  {aiCfg === null
                    ? '尚未配置 AI 模型，你仍可完整阅读原文与页码；配置后即可启用原文问答。'
                    : '当前 AI 模型处于停用状态，启用后即可向 AI 询问资料。'}
                </span>
                <Link to="/settings/ai" className={styles.originLink}>
                  前往 AI 模型设置 →
                </Link>
              </div>
            )}

            <div className={styles.presetRow}>
              {QUICK_QUESTIONS.map((q) => (
                <button
                  key={q}
                  type="button"
                  className={styles.presetBtn}
                  disabled={analyzing || aiUnavailable}
                  onClick={() => void handleAskResource(q)}
                >
                  {q}
                </button>
              ))}
            </div>

            <textarea
              className={styles.textarea}
              placeholder="针对这份资料提出你的问题（留空直接分析将总结核心要点与可用方向）…"
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              disabled={analyzing}
              data-testid="resource-ask-input"
            />

            {allResources.length > 0 && (
              <div className={styles.compareSection}>
                <button
                  type="button"
                  className={styles.compareToggle}
                  onClick={() => setCompareOpen((v) => !v)}
                  data-testid="resource-compare-toggle"
                >
                  {compareOpen
                    ? '▾ 收起联合对比资料'
                    : `▸ 联合其他已解析资料一起对比讨论${
                        compareIds.length > 0 ? `（已选 ${compareIds.length}/3 份）` : ''
                      }`}
                </button>
                {(compareOpen || compareIds.length > 0) && (
                  <div className={styles.compareChips} data-testid="resource-compare-list">
                    {allResources.slice(0, 12).map((other) => {
                      const active = compareIds.includes(other.id);
                      return (
                        <button
                          key={other.id}
                          type="button"
                          className={`${styles.compareChip} ${active ? styles.compareChipActive : ''}`}
                          onClick={() => toggleCompareId(other.id)}
                          data-testid={`resource-compare-item-${other.id}`}
                        >
                          {active ? '✓ ' : '+ '}
                          {other.title.slice(0, 32)}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {analyzeError && (
              <p className={styles.alertError} role="alert" data-testid="resource-analyze-error">
                {analyzeError}{' '}
                {(analyzeErrorCode === 'ai_not_configured' || analyzeErrorCode === 'ai_disabled') && (
                  <Link to="/settings/ai" className={styles.originLink}>
                    去设置模型 →
                  </Link>
                )}
              </p>
            )}

            <div className={styles.askFooter}>
              <span className={styles.askHint}>
                {compareIds.length > 0
                  ? `将同时依据当前资料与另外 ${compareIds.length} 份资料原文进行对比分析`
                  : '分析结果不会自动写入记忆或创建计划'}
              </span>
              <div className={styles.headActions}>
                {analyzing && (
                  <button
                    type="button"
                    className={styles.ghostBtn}
                    onClick={() => analyzeAbortRef.current?.abort()}
                  >
                    取消
                  </button>
                )}
                <button
                  type="button"
                  className={styles.primaryBtn}
                  disabled={analyzing || aiUnavailable}
                  onClick={() => void handleAskResource()}
                  data-testid="resource-ask-submit-btn"
                >
                  {analyzing && <Spinner />}
                  <span>{analyzing ? '正在依据原文分析…' : '开始询问'}</span>
                </button>
              </div>
            </div>

            {answerState && (
              <div className={styles.answerCard} data-testid="resource-ask-answer-card">
                <p className={styles.answerDisclaimer}>
                  AI 依据外部资料原文生成解读，不代表你已经实践或掌握该知识；点击下方引用可定位原文段落。
                </p>
                <div className={styles.answerBody} data-testid="resource-ask-answer-text">
                  {answerState.answer}
                </div>

                <ContextSourcesPanel
                  citations={answerState.citations}
                  defaultOpen={true}
                  memoryUsed={false}
                  authorizationSummary={{
                    longTermMemory: 'disabled_by_scene',
                    sessionContext: 'included',
                    topicInfo: { attached: false },
                    historySearch: 'explicit_only',
                    selectedResourcesCount: 1 + compareIds.length,
                    scene: 'resource_analyze',
                  }}
                  scopeNote="仅发送所选外部资料原文，未读取长期记忆或自动检索个人历史记录。"
                  onLocateResource={handleLocateCitation}
                />

                {answerState.status === 'answered' && (
                  <div className={styles.outcomeBar}>
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      onClick={() => setSaveModal({ open: true, kind: 'thought' })}
                      data-testid="resource-save-as-thought-btn"
                    >
                      保存为念头
                    </button>
                    <button
                      type="button"
                      className={styles.ghostBtn}
                      onClick={() => setSaveModal({ open: true, kind: 'experience' })}
                      data-testid="resource-save-as-experience-btn"
                    >
                      整理为经验笔记
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        )}

        {/* 原文阅读区域（诚实区分已解析、解析中与正文不可用） */}
        {resource.extractionStatus === 'pending' || resource.extractionStatus === 'processing' ? (
          <div className={styles.stateBanner} data-testid="resource-processing-state">
            <h2 className={styles.stateTitle}>
              <Spinner /> 正在解析资料内容…
            </h2>
            <p className={styles.stateDesc}>正在提取可检索的文字分段与页码信息，请稍后刷新查看。</p>
          </div>
        ) : resource.extractionStatus === 'failed' || chunks.length === 0 ? (
          <div className={styles.stateBanner} data-testid="resource-unavailable-state">
            <h2 className={styles.stateTitle}>
              {resource.extractionError === 'body_unavailable'
                ? '网页正文不可用（已保存原始链接）'
                : '未提取到可用的文档文字层'}
            </h2>
            <p className={styles.stateDesc}>
              {resource.extractionError === 'body_unavailable'
                ? '这份链接按仅存书签保存，或目标网页未返回可提取的正文。你可以点击上方原始来源链接直接阅读，或关联到相关主题留存。'
                : '这份 PDF 可能是扫描图片或加密排版，系统不会编造虚假的识别文本，AI 也无法在无正文依据时强行分析。'}
            </p>
            <div className={styles.headActions}>
              {resource.sourceUrl && (
                <a
                  href={resource.sourceUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.ghostBtn}
                >
                  打开原始网页 ↗
                </a>
              )}
              {resource.resourceType === 'pdf' && (
                <button
                  type="button"
                  className={styles.ghostBtn}
                  onClick={() => void handleRetryExtraction()}
                  disabled={retrying}
                  data-testid="resource-retry-btn"
                >
                  {retrying ? '检查中…' : '尝试重新解析'}
                </button>
              )}
              <Link to="/resources?import=1" className={styles.ghostBtn}>
                重新上传文字版文档
              </Link>
            </div>
          </div>
        ) : (
          <section className={styles.readerSection} aria-label="资料原文" data-testid="resource-reader">
            <div className={styles.readerBar}>
              {pages.length > 0 ? (
                <div className={styles.pageNav} role="navigation" aria-label="PDF 页码定位">
                  <button
                    type="button"
                    className={`${styles.pageBtn} ${activePage === null ? styles.pageBtnActive : ''}`}
                    onClick={() => selectPage(null)}
                    data-testid="resource-page-all"
                  >
                    全部页（{pages.length}）
                  </button>
                  {pages.map((p) => (
                    <button
                      key={p}
                      type="button"
                      className={`${styles.pageBtn} ${activePage === p ? styles.pageBtnActive : ''}`}
                      onClick={() => selectPage(p)}
                      data-testid={`resource-page-btn-${p}`}
                    >
                      第 {p} 页
                    </button>
                  ))}
                </div>
              ) : (
                <span className={styles.askHint}>原文分段（共 {chunks.length} 段）</span>
              )}

              <input
                type="search"
                className={styles.inlineSearch}
                placeholder="在原文中筛选词句…"
                value={readerFilter}
                onChange={(e) => setReaderFilter(e.target.value)}
                data-testid="resource-inline-filter"
              />
            </div>

            {visibleChunks.length === 0 ? (
              <p className="v2-state">当前页码或筛选词下没有匹配段落。</p>
            ) : (
              <div className={styles.chunkList}>
                {visibleChunks.map((chunk) => {
                  const isHighlighted = highlightedOrdinal === chunk.ordinal;
                  return (
                    <div
                      key={chunk.ordinal}
                      ref={(el) => {
                        chunkRefs.current[chunk.ordinal] = el;
                      }}
                      className={`${styles.chunkItem} ${
                        isHighlighted ? styles.chunkHighlighted : ''
                      }`}
                      data-testid={`resource-chunk-${chunk.ordinal}`}
                      data-highlighted={isHighlighted ? 'true' : 'false'}
                    >
                      <div className={styles.chunkMeta}>
                        <div className={styles.chunkBadges}>
                          {chunk.page !== null && (
                            <span className={styles.pageTag}>第 {chunk.page} 页</span>
                          )}
                          <span>段落 #{chunk.ordinal + 1}</span>
                          {isHighlighted && <span className={styles.locateTag}>已定位原文</span>}
                        </div>
                        <span>偏移 {chunk.startOffset}</span>
                      </div>
                      <p className={styles.chunkText}>{chunk.text}</p>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        )}

        {answerState && (
          <SaveDiscussionOutcomeModal
            open={saveModal.open}
            initialKind={saveModal.kind}
            question={answerState.question}
            answer={answerState.answer}
            citations={
              answerState.citations.length > 0
                ? answerState.citations
                : [
                    {
                      ref: `resource:${resource.id}`,
                      title: resource.title,
                      excerpt: chunks[0]?.text.slice(0, 200) ?? '',
                      revision: resource.revision,
                      href: `/resource/${resource.id}`,
                      basis: 'external',
                    },
                  ]
            }
            topics={topics}
            defaultTopicId={linkedTopics[0]?.topicId ?? null}
            onClose={() => setSaveModal((s) => ({ ...s, open: false }))}
            onSaved={(saved) => {
              setNotice({
                text:
                  saved.kind === 'thought'
                    ? '已将本次资料讨论保存为个人念头，并建立与资料的关联。'
                    : '已整理保存为经验笔记（标注模型推断整理），并建立与资料的关联。',
                to: saved.href,
              });
            }}
          />
        )}
      </div>
    </V2Shell>
  );
}
