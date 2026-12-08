// 拾念 V2 · 外部探索与个人研究笔记视图（ExploreReportView）
// 核心规范：
// 1. Notion 文档式克制排版，像一篇可以继续讨论的个人研究笔记，零卡片堆砌、零虚假进度条、零私有推理泄露；
// 2. 明确区分「外部原始来源事实」与「AI 综合分析」，明确区分「论文公开摘要」与「已解析全文段落」，GitHub 元数据全部取自真实接口；
// 3. 按需透明展示本次结合个人记忆所使用的个人信息类别（不展示复杂用户画像、不编造匹配度百分比）；
// 4. 完整支持 7 项用户主导操作：收藏单条来源、保存报告到资料库、关联主题、记录新念头、继续向 AI 提问、请求生成规划草案、忽略结果。
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import {
  EXPLORE_MODE_LABEL,
  EXPLORE_PROVIDER_LABEL,
  EXPLORE_STATUS_LABEL,
  exploreErrorText,
  newOperationId,
  resourceErrorText,
  type ExploreExternalSource,
  type ExploreMode,
  type ExplorePublic,
  type Topic,
} from '../../types';
import Pill, { type StatusKind } from '../ui/Pill';
import Spinner from '../ui/Spinner';
import styles from './ExploreReportView.module.css';

function statusKindOf(status: ExplorePublic['status']): StatusKind {
  switch (status) {
    case 'completed':
      return 'done';
    case 'partial':
      return 'partial';
    case 'pending':
    case 'running':
      return 'active';
    case 'failed':
      return 'fail';
    default:
      return 'idle';
  }
}

function sourceTypeLabel(type: ExploreExternalSource['sourceType']): string {
  switch (type) {
    case 'github':
      return 'GitHub 仓库';
    case 'paper':
      return '学术文献';
    case 'resource':
      return '我的资料库';
    case 'web':
    default:
      return '外部网页';
  }
}

function formatReportAsDocument(explore: ExplorePublic): string {
  const lines: string[] = [];
  lines.push(`研究问题：${explore.question}`);
  lines.push(
    `探索模式：${EXPLORE_MODE_LABEL[explore.mode as ExploreMode] ?? explore.mode} · 状态：${
      EXPLORE_STATUS_LABEL[explore.status]
    }`
  );
  lines.push('');

  if (explore.report) {
    lines.push('【核心综述（AI 基于真实来源整理）】');
    lines.push(explore.report.summary);
    lines.push('');

    if (explore.report.findings.length > 0) {
      lines.push('【核心发现】');
      explore.report.findings.forEach((f, idx) => {
        lines.push(`${idx + 1}. ${f.statement}`);
      });
      lines.push('');
    }
    if (explore.report.personalRelevance) {
      lines.push('【推荐原因与个人适用条件】');
      lines.push(explore.report.personalRelevance);
      lines.push('');
    }
    if (explore.report.limitations && explore.report.limitations.length > 0) {
      lines.push('【实际技术要求与适用边界】');
      explore.report.limitations.forEach((l) => lines.push(`- ${l}`));
      lines.push('');
    }
    if (explore.report.uncertainty && explore.report.uncertainty.length > 0) {
      lines.push('【不确定性与未覆盖边界】');
      explore.report.uncertainty.forEach((u) => lines.push(`- ${u}`));
      lines.push('');
    }
    if (explore.report.suggestedNextSteps && explore.report.suggestedNextSteps.length > 0) {
      lines.push('【可选探索建议】');
      explore.report.suggestedNextSteps.forEach((s) => lines.push(`- ${s}`));
      lines.push('');
    }
  }

  if (explore.sources.length > 0) {
    lines.push('【原始来源快照】');
    explore.sources.forEach((s, idx) => {
      const urlPart = s.url ? ` (${s.url})` : '';
      lines.push(`[${idx + 1}] [${sourceTypeLabel(s.sourceType)}] ${s.title}${urlPart}`);
      if (s.excerpt) lines.push(`    摘录：${s.excerpt}`);
    });
  }

  return lines.join('\n');
}

export default function ExploreReportView({
  explore,
  loading = false,
  loadingStage = 'searching',
  personalCategories = [],
  topics = [],
  defaultTopicId = null,
  onCancel,
  onContinueAsk,
  onRequestPlanDraft,
}: {
  explore: ExplorePublic | null;
  loading?: boolean;
  /** 真实阶段指示（searching: 正在检索资料；fetching: 正在获取来源；analyzing: 正在分析），绝不用虚假百分比 */
  loadingStage?: 'searching' | 'fetching' | 'analyzing';
  /** 按需展示的本次使用个人信息类别（例如：['个人记忆', '当前主题状态']），默认折叠 */
  personalCategories?: string[];
  topics?: Topic[];
  defaultTopicId?: string | null;
  onCancel?: () => void;
  onContinueAsk?: (explore: ExplorePublic, savedReportId: string | null) => void;
  onRequestPlanDraft?: (explore: ExplorePublic) => void;
}) {
  const [ignored, setIgnored] = useState(false);
  const [showContextCats, setShowContextCats] = useState(false);
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const sourceRefs = useRef<Record<string, HTMLLIElement | null>>({});

  // 单条来源收藏状态：source.key -> { saving, resourceId, error }
  const [savedSources, setSavedSources] = useState<
    Record<string, { saving: boolean; resourceId: string | null; duplicate?: boolean }>
  >({});

  // 整篇报告保存状态
  const [savingReport, setSavingReport] = useState(false);
  const [savedReportId, setSavedReportId] = useState<string | null>(null);

  // 关联主题状态
  const [topicLinkOpen, setTopicLinkOpen] = useState(false);
  const [selectedTopicId, setSelectedTopicId] = useState<string>(
    explore?.topicId || defaultTopicId || ''
  );
  const [linkingTopic, setLinkingTopic] = useState(false);

  // 记录新念头状态
  const [thoughtOpen, setThoughtOpen] = useState(false);
  const [thoughtDraft, setThoughtDraft] = useState('');
  const [savingThought, setSavingThought] = useState(false);

  // 统一操作反馈提示（成功与失败均以真实服务端响应为准）
  const [feedback, setFeedback] = useState<{
    kind: 'ok' | 'err';
    text: string;
    href?: string;
    linkLabel?: string;
  } | null>(null);

  useEffect(() => {
    if (explore?.topicId) setSelectedTopicId(explore.topicId);
    else if (defaultTopicId) setSelectedTopicId(defaultTopicId);
  }, [explore?.topicId, defaultTopicId]);

  const sourceIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    (explore?.sources ?? []).forEach((s, idx) => map.set(s.key, idx + 1));
    return map;
  }, [explore?.sources]);

  if (ignored && explore) {
    return (
      <div className={styles.ignoredBar} data-testid="explore-ignored-bar">
        <span>已忽略本次研究结果（未写入任何计划、经验或资料库）。</span>
        <button
          type="button"
          className={styles.textBtn}
          onClick={() => setIgnored(false)}
          data-testid="explore-restore-ignored-btn"
        >
          重新查看
        </button>
      </div>
    );
  }

  // 1. 正在运行或刚挂起尚未返回快照的状态
  if (loading || (explore && (explore.status === 'pending' || explore.status === 'running'))) {
    const activeStage = explore?.status === 'pending' ? 'searching' : loadingStage;
    return (
      <div className={styles.runningBox} data-testid="explore-running-state">
        <div className={styles.runningTop}>
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Spinner />
            <span style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--ink)' }}>
              {activeStage === 'searching'
                ? '正在检索资料…'
                : activeStage === 'fetching'
                  ? '正在获取外部与本地来源…'
                  : '正在基于真实来源综合分析…'}
            </span>
          </div>
          {onCancel && (
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={onCancel}
              data-testid="explore-cancel-btn"
            >
              取消研究
            </button>
          )}
        </div>
        <div className={styles.stageSteps} aria-label="研究阶段">
          <span
            className={`${styles.stageItem} ${
              activeStage === 'searching' ? styles.stageActive : ''
            }`}
          >
            <span className={styles.stageDot} />
            正在检索资料
          </span>
          <span
            className={`${styles.stageItem} ${activeStage === 'fetching' ? styles.stageActive : ''}`}
          >
            <span className={styles.stageDot} />
            正在获取来源
          </span>
          <span
            className={`${styles.stageItem} ${
              activeStage === 'analyzing' ? styles.stageActive : ''
            }`}
          >
            <span className={styles.stageDot} />
            正在分析
          </span>
        </div>
      </div>
    );
  }

  if (!explore) return null;
  const currentExplore: ExplorePublic = explore;

  const activeTopicId = selectedTopicId || currentExplore.topicId || defaultTopicId || null;

  function scrollToSource(key: string) {
    setHighlightedKey(key);
    sourceRefs.current[key]?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  async function handleSaveSingleSource(src: ExploreExternalSource) {
    if (savedSources[src.key]?.saving || savedSources[src.key]?.resourceId) return;
    setSavedSources((prev) => ({ ...prev, [src.key]: { saving: true, resourceId: null } }));
    setFeedback(null);

    try {
      const metaParts: string[] = [];
      if (src.url) metaParts.push(`原始链接：${src.url}`);
      if (src.sourceType === 'github') {
        if (typeof src.metadata.stars === 'number') metaParts.push(`Stars: ${src.metadata.stars}`);
        if (src.metadata.language) metaParts.push(`语言: ${src.metadata.language}`);
        if (src.metadata.license) metaParts.push(`许可证: ${src.metadata.license}`);
      } else if (src.sourceType === 'paper') {
        if (src.metadata.doi) metaParts.push(`DOI: ${src.metadata.doi}`);
        if (src.metadata.year) metaParts.push(`年份: ${src.metadata.year}`);
        if (src.metadata.venue) metaParts.push(`发表于: ${src.metadata.venue}`);
        metaParts.push('注：检索时仅获取公开题录/摘要，未读论文全文');
      }

      const bodyLines = [
        src.title,
        ...metaParts,
        '',
        src.excerpt || '（无额外正文摘录）',
      ].join('\n');

      const resType = src.sourceType === 'paper' ? 'paper' : 'doc';
      const outcome = await api.createTextResource({
        title: src.title.slice(0, 280),
        text: bodyLines,
        description: src.url ? `研究收藏来源：${src.url}` : '外部探索收藏条目',
        resourceType: resType,
      });

      if (activeTopicId) {
        await api
          .createKnowledgeRelation({
            sourceRef: `resource:${outcome.resource.id}`,
            targetRef: `topic:${activeTopicId}`,
            type: 'related',
            basis: `从研究「${currentExplore.question.slice(0, 40)}」收藏并关联主题`,
          })
          .catch(() => {});
      }

      setSavedSources((prev) => ({
        ...prev,
        [src.key]: {
          saving: false,
          resourceId: outcome.resource.id,
          duplicate: outcome.duplicate,
        },
      }));
      setFeedback({
        kind: 'ok',
        text: outcome.duplicate
          ? `资料库中已存在《${outcome.resource.title}》，已为你关联定位。`
          : `已收藏《${outcome.resource.title}》到个人资料空间。`,
        href: `/resource/${encodeURIComponent(outcome.resource.id)}`,
        linkLabel: '查看资料 →',
      });
    } catch (e) {
      setSavedSources((prev) => {
        const next = { ...prev };
        delete next[src.key];
        return next;
      });
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const msg = e instanceof ApiError ? String(e.body?.message ?? '') : undefined;
      setFeedback({
        kind: 'err',
        text: resourceErrorText(code, '收藏研究来源失败，请稍后重试。', msg),
      });
    }
  }

  async function ensureReportSavedAsResource(): Promise<string> {
    if (savedReportId) return savedReportId;
    const content = formatReportAsDocument(currentExplore);
    const outcome = await api.createTextResource({
      title: `研究笔记：${currentExplore.question.slice(0, 90)}`,
      text: content,
      description: `${EXPLORE_MODE_LABEL[currentExplore.mode as ExploreMode] ?? '外部探索'}研究快照`,
      resourceType: 'doc',
    });
    setSavedReportId(outcome.resource.id);
    return outcome.resource.id;
  }

  async function handleSaveReport() {
    if (savingReport) return;
    setSavingReport(true);
    setFeedback(null);
    try {
      const resId = await ensureReportSavedAsResource();
      if (activeTopicId) {
        await api
          .createKnowledgeRelation({
            sourceRef: `resource:${resId}`,
            targetRef: `topic:${activeTopicId}`,
            type: 'related',
            basis: `保存研究报告《${currentExplore.question.slice(0, 50)}》并关联主题`,
          })
          .catch(() => {});
      }
      setFeedback({
        kind: 'ok',
        text: '已将本次研究报告保存到个人资料空间，后续可随时在对话中引用。',
        href: `/resource/${encodeURIComponent(resId)}`,
        linkLabel: '打开研究笔记 →',
      });
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      const msg = e instanceof ApiError ? String(e.body?.message ?? '') : undefined;
      setFeedback({
        kind: 'err',
        text: resourceErrorText(code, '保存研究报告失败，请检查登录状态或网络后重试。', msg),
      });
    } finally {
      setSavingReport(false);
    }
  }

  async function handleConfirmLinkTopic() {
    if (!selectedTopicId || linkingTopic) return;
    setLinkingTopic(true);
    setFeedback(null);
    try {
      const resId = await ensureReportSavedAsResource();
      const targetTopic = topics.find((t) => t.id === selectedTopicId);
      try {
        await api.createKnowledgeRelation({
          sourceRef: `resource:${resId}`,
          targetRef: `topic:${selectedTopicId}`,
          type: 'related',
          basis: `将研究《${currentExplore.question.slice(0, 50)}》关联至主题《${targetTopic?.name ?? ''}》`,
        });
      } catch (relErr) {
        if (!(relErr instanceof ApiError && relErr.body?.error === 'knowledge_relation_exists')) {
          throw relErr;
        }
      }
      setTopicLinkOpen(false);
      setFeedback({
        kind: 'ok',
        text: `已将研究报告关联到主题《${targetTopic?.name ?? '目标主题'}》。`,
        href: `/topics/${encodeURIComponent(selectedTopicId)}`,
        linkLabel: '打开主题 →',
      });
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      setFeedback({
        kind: 'err',
        text: resourceErrorText(code, '关联主题失败，请稍后重试。'),
      });
    } finally {
      setLinkingTopic(false);
    }
  }

  function openNewThoughtBox(prefill?: string) {
    const base =
      prefill ??
      `探索「${currentExplore.question}」的启发：\n${
        currentExplore.report?.summary ? currentExplore.report.summary.slice(0, 260) : ''
      }`;
    setThoughtDraft(base);
    setThoughtOpen(true);
  }

  async function handleSaveNewThought() {
    if (!thoughtDraft.trim() || savingThought) return;
    setSavingThought(true);
    setFeedback(null);
    try {
      const created = await api.createCapture(thoughtDraft.trim());
      const capId = created.capture.id;
      if (activeTopicId) {
        await api
          .addTopicMembers(activeTopicId, {
            captureIds: [capId],
            operationId: newOperationId(),
          })
          .catch(() => {});
      }
      if (savedReportId) {
        await api
          .createKnowledgeRelation({
            sourceRef: `capture:${capId}`,
            targetRef: `resource:${savedReportId}`,
            type: 'related',
            basis: '由外部研究启发记录的个人念头',
          })
          .catch(() => {});
      }
      setThoughtOpen(false);
      setThoughtDraft('');
      setFeedback({
        kind: 'ok',
        text: '已保存为新的个人念头。',
        href: `/capture/${encodeURIComponent(capId)}`,
        linkLabel: '查看念头 →',
      });
    } catch (e) {
      const anyErr = e as { body?: { message?: string } };
      setFeedback({
        kind: 'err',
        text: anyErr?.body?.message || '保存念头失败，请稍后重试。',
      });
    } finally {
      setSavingThought(false);
    }
  }

  const aiUnconfiguredInNotes = explore.notes.some((n) =>
    /ai_not_configured|ai_disabled|AI 综合分析不可用/i.test(n)
  );

  return (
    <article className={styles.doc} data-testid="explore-report-view">
      {/* 1. 头部：状态徽章、耗时、真实检索渠道一览、个人上下文类别按需查看 */}
      <header className={styles.metaHeader}>
        <div className={styles.metaRow}>
          <div className={styles.badges}>
            <span className={styles.modeTag}>
              {EXPLORE_MODE_LABEL[explore.mode as ExploreMode] ?? explore.mode}
            </span>
            <Pill kind={statusKindOf(explore.status)} data-testid="explore-status-pill">
              {EXPLORE_STATUS_LABEL[explore.status] ?? explore.status}
            </Pill>
            {typeof explore.durationMs === 'number' && (
              <span>耗时 {(explore.durationMs / 1000).toFixed(1)}s</span>
            )}
            <span>取回 {explore.sources.length} 条可核对来源</span>
          </div>
        </div>

        {explore.providers.length > 0 && (
          <div className={styles.providerLine} data-testid="explore-providers-summary">
            {explore.providers.map((p) => {
              const label = EXPLORE_PROVIDER_LABEL[p.provider] ?? p.provider;
              if (p.ok) {
                return (
                  <span key={p.provider} className={styles.provOk}>
                    {label}：{p.items.length} 条
                  </span>
                );
              }
              const reason =
                p.errorCode === 'search_unavailable'
                  ? '未配置'
                  : p.errorCode === 'cancelled'
                    ? '已取消'
                    : p.errorDetail?.includes('rate_limited')
                      ? '访问受限'
                      : '暂不可达';
              return (
                <span key={p.provider} className={styles.provUnavailable}>
                  {label}（{reason}）
                </span>
              );
            })}
          </div>
        )}

        {explore.usePersonalContext ? (
          <>
            <button
              type="button"
              className={styles.contextToggle}
              onClick={() => setShowContextCats((v) => !v)}
              aria-expanded={showContextCats}
              data-testid="explore-personal-context-toggle"
            >
              {showContextCats
                ? '▾ 收起本次使用的个人信息类别'
                : '▸ 已结合个人记忆在本地辅助排序 · 查看涉及的个人信息类别'}
            </button>
            {showContextCats && (
              <div className={styles.contextCategories} data-testid="explore-personal-context-panel">
                {personalCategories.length > 0 ? (
                  <div className={styles.catChips}>
                    {personalCategories.map((cat) => (
                      <span key={cat} className={styles.catChip}>
                        {cat}
                      </span>
                    ))}
                  </div>
                ) : (
                  <span>参考类别：个人长期记忆与当前关联记录（若存在匹配项）</span>
                )}
                <span>
                  隐私边界：个人记忆与记录仅在本机用于筛选排序和适用性说明，绝不会拼接到发往外部搜索接口的查询词中。
                </span>
              </div>
            )}
          </>
        ) : (
          <span className={styles.natureTag} data-testid="explore-personal-context-off-note">
            {explore.mode === 'personalized'
              ? '服务端实际生效授权：未结合个人记忆（纯客观外部检索 · 模式不覆盖关闭或全局禁令）'
              : '服务端实际生效授权：未结合个人记忆（纯客观外部检索）'}
          </span>
        )}
      </header>

      {/* 2. 异常、部分失败或无结果说明（绝不用假结果掩盖） */}
      {explore.status === 'cancelled' && (
        <div className={styles.notesBlock} role="status" data-testid="explore-cancelled-banner">
          <span>本次研究已由你主动取消，未生成后续结论。</span>
        </div>
      )}

      {explore.status === 'failed' && (
        <div className={styles.errorBanner} role="alert" data-testid="explore-failed-banner">
          {exploreErrorText(explore.errorCode ?? undefined, undefined, explore.errorDetail)}
        </div>
      )}

      {explore.notes.length > 0 && (
        <div className={styles.notesBlock} data-testid="explore-notes-block">
          {explore.notes.map((n, idx) => (
            <div key={idx}>• {n}</div>
          ))}
          {aiUnconfiguredInNotes && (
            <div>
              <Link to="/settings/ai" className={styles.inlineLink}>
                前往「AI 模型设置」启用模型 →
              </Link>
            </div>
          )}
        </div>
      )}

      {/* 3. AI 结构化研究报告（明确区分外部事实与 AI 分析） */}
      {explore.report && (
        <>
          <section className={styles.section} data-testid="explore-findings-section">
            <div className={styles.sectionHead}>
              <h3 className={styles.sectionTitle}>核心发现</h3>
              <span className={styles.natureTag}>
                AI 分析解读 · 每条结论均须对应下方真实外部来源
              </span>
            </div>
            <p className={styles.summaryPara}>{explore.report.summary}</p>

            {explore.report.findings.length > 0 && (
              <ol className={styles.findingList}>
                {explore.report.findings.map((finding, idx) => (
                  <li key={idx} className={styles.findingItem}>
                    <span>{finding.statement}</span>
                    {finding.evidenceRefs.length > 0 && (
                      <span className={styles.refAnchors}>
                        {finding.evidenceRefs.map((refKey) => {
                          const num = sourceIndexMap.get(refKey);
                          return (
                            <button
                              key={refKey}
                              type="button"
                              className={styles.refAnchorBtn}
                              onClick={() => scrollToSource(refKey)}
                              title="定位到下方对应的原始来源"
                            >
                              [{num ?? '来源'}]
                            </button>
                          );
                        })}
                      </span>
                    )}
                  </li>
                ))}
              </ol>
            )}
          </section>

          {explore.report.personalRelevance && (
            <section className={styles.section} data-testid="explore-relevance-section">
              <div className={styles.sectionHead}>
                <h3 className={styles.sectionTitle}>推荐原因与适用条件</h3>
                <span className={styles.natureTag}>AI 适用性推断（非已验证事实）</span>
              </div>
              <p className={styles.relevanceBox}>{explore.report.personalRelevance}</p>
            </section>
          )}

          {explore.report.limitations && explore.report.limitations.length > 0 && (
            <section className={styles.section} data-testid="explore-limitations-section">
              <div className={styles.sectionHead}>
                <h3 className={styles.sectionTitle}>实际技术要求与适用边界</h3>
              </div>
              <ul className={styles.bulletList}>
                {explore.report.limitations.map((item, idx) => (
                  <li key={idx} className={`${styles.bulletItem} ${styles.bulletMuted}`}>
                    {item}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {explore.report.uncertainty && explore.report.uncertainty.length > 0 && (
            <section className={styles.section} data-testid="explore-uncertainty-section">
              <div className={styles.sectionHead}>
                <h3 className={styles.sectionTitle}>不确定性说明</h3>
              </div>
              <ul className={styles.bulletList}>
                {explore.report.uncertainty.map((item, idx) => (
                  <li key={idx} className={`${styles.bulletItem} ${styles.bulletMuted}`}>
                    {item}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {explore.report.suggestedNextSteps && explore.report.suggestedNextSteps.length > 0 && (
            <section className={styles.section} data-testid="explore-suggestions-section">
              <div className={styles.sectionHead}>
                <h3 className={styles.sectionTitle}>可选的探索建议</h3>
                <span className={styles.natureTag}>仅供参考，不会自动创建计划或任务</span>
              </div>
              <ul className={styles.bulletList}>
                {explore.report.suggestedNextSteps.map((step, idx) => (
                  <li key={idx} className={styles.bulletItem}>
                    <div className={styles.nextStepRow}>
                      <span>{step}</span>
                      <button
                        type="button"
                        className={styles.textBtn}
                        onClick={() => openNewThoughtBox(`下一步探索想法：${step}`)}
                      >
                        记为念头
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}

      {/* 4. 原始来源轻量列表（GitHub 真实字段 / 论文摘要与全文严格区分 / 直接外跳与单条收藏） */}
      {explore.sources.length > 0 && (
        <section className={styles.section} data-testid="explore-sources-section">
          <div className={styles.sectionHead}>
            <h3 className={styles.sectionTitle}>原始来源（{explore.sources.length}）</h3>
            <span className={styles.natureTag}>客观取回的外部元数据、摘要或本地资料段落</span>
          </div>

          <ul className={styles.sourceList}>
            {explore.sources.map((src, idx) => {
              const isHighlighted = highlightedKey === src.key;
              const saveState = savedSources[src.key];
              const localResHref =
                src.sourceType === 'resource' && src.metadata.resourceId
                  ? `/resource/${encodeURIComponent(src.metadata.resourceId)}${
                      src.metadata.page ? `?page=${src.metadata.page}` : ''
                    }`
                  : null;

              return (
                <li
                  key={src.key}
                  ref={(el) => {
                    sourceRefs.current[src.key] = el;
                  }}
                  className={`${styles.sourceRow} ${
                    isHighlighted ? styles.sourceRowHighlighted : ''
                  }`}
                  data-testid="explore-source-item"
                  data-source-type={src.sourceType}
                >
                  <div className={styles.sourceMain}>
                    <div className={styles.sourceHead}>
                      <span className={styles.sourceIndex}>[{idx + 1}]</span>
                      <span className={styles.sourceTypeBadge}>
                        {sourceTypeLabel(src.sourceType)}
                      </span>

                      {/* 明确区分论文仅摘要分析 vs 已解析全文段落 */}
                      {src.sourceType === 'paper' && (
                        <span
                          className={styles.depthBadgeAbstract}
                          data-testid="paper-abstract-only-badge"
                        >
                          {src.metadata.fullTextRead
                            ? '已读取全文'
                            : '仅基于公开摘要/题录（未读全文）'}
                        </span>
                      )}
                      {src.sourceType === 'resource' && (
                        <span
                          className={styles.depthBadgeFull}
                          data-testid="resource-fulltext-chunk-badge"
                        >
                          已解析全文段落
                          {src.metadata.page ? ` · 第 ${src.metadata.page} 页` : ''}
                        </span>
                      )}

                      {localResHref ? (
                        <Link to={localResHref} className={styles.sourceTitleLink}>
                          {src.title}
                        </Link>
                      ) : src.url ? (
                        <a
                          href={src.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className={styles.sourceTitleLink}
                          data-testid="explore-source-external-link"
                        >
                          {src.title} ↗
                        </a>
                      ) : (
                        <span className={styles.sourceTitlePlain}>{src.title}</span>
                      )}
                    </div>

                    {/* GitHub 真实接口元数据展示 */}
                    {src.sourceType === 'github' && (
                      <div className={styles.sourceMetaLine} data-testid="github-real-metadata">
                        {typeof src.metadata.stars === 'number' && (
                          <span>★ {src.metadata.stars.toLocaleString()}</span>
                        )}
                        {src.metadata.language && <span>语言：{src.metadata.language}</span>}
                        <span>许可证：{src.metadata.license || '未声明'}</span>
                        {src.metadata.pushedAt && (
                          <span>最近推送：{src.metadata.pushedAt.slice(0, 10)}</span>
                        )}
                      </div>
                    )}

                    {/* Crossref 学术论文真实元数据展示 */}
                    {src.sourceType === 'paper' && (
                      <div className={styles.sourceMetaLine}>
                        {src.metadata.year && <span>{src.metadata.year} 年</span>}
                        {src.metadata.venue && <span>{src.metadata.venue}</span>}
                        {Array.isArray(src.metadata.authors) && src.metadata.authors.length > 0 && (
                          <span>
                            作者：{src.metadata.authors.slice(0, 3).join(', ')}
                            {src.metadata.authors.length > 3 ? ' 等' : ''}
                          </span>
                        )}
                        {src.metadata.doi && <span>DOI: {src.metadata.doi}</span>}
                      </div>
                    )}

                    {src.excerpt && <p className={styles.sourceExcerpt}>{src.excerpt}</p>}
                  </div>

                  <div className={styles.sourceSide}>
                    {src.sourceType === 'resource' && localResHref ? (
                      <Link to={localResHref} className={styles.ghostBtn}>
                        阅读原文 →
                      </Link>
                    ) : saveState?.resourceId ? (
                      <Link
                        to={`/resource/${encodeURIComponent(saveState.resourceId)}`}
                        className={styles.inlineLink}
                        style={{ fontSize: 12 }}
                        data-testid="explore-source-saved-link"
                      >
                        已收藏 →
                      </Link>
                    ) : (
                      <button
                        type="button"
                        className={styles.ghostBtn}
                        disabled={Boolean(saveState?.saving)}
                        onClick={() => void handleSaveSingleSource(src)}
                        data-testid="explore-save-single-source-btn"
                      >
                        {saveState?.saving ? '收藏中…' : '收藏结果'}
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* 操作反馈提示条 */}
      {feedback && (
        <div
          className={feedback.kind === 'err' ? styles.errorBanner : styles.feedbackBar}
          role={feedback.kind === 'err' ? 'alert' : 'status'}
          data-testid="explore-action-feedback"
        >
          <span>{feedback.text}</span>
          {feedback.href && (
            <Link to={feedback.href} className={styles.inlineLink}>
              {feedback.linkLabel ?? '前往查看 →'}
            </Link>
          )}
        </div>
      )}

      {/* 内联关联主题选择器 */}
      {topicLinkOpen && (
        <div className={styles.inlineBox} data-testid="explore-link-topic-box">
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <select
              className={styles.select}
              style={{ flex: 1, minWidth: 200 }}
              value={selectedTopicId}
              onChange={(e) => setSelectedTopicId(e.target.value)}
              aria-label="选择要关联的主题"
              data-testid="explore-link-topic-select"
            >
              <option value="">请选择要关联的已有主题…</option>
              {topics.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={!selectedTopicId || linkingTopic}
              onClick={() => void handleConfirmLinkTopic()}
              data-testid="explore-link-topic-confirm-btn"
            >
              {linkingTopic ? '关联中…' : '确认关联'}
            </button>
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => setTopicLinkOpen(false)}
              disabled={linkingTopic}
            >
              取消
            </button>
          </div>
        </div>
      )}

      {/* 内联记录新念头编辑框 */}
      {thoughtOpen && (
        <div className={styles.inlineBox} data-testid="explore-new-thought-box">
          <textarea
            className={styles.textarea}
            value={thoughtDraft}
            onChange={(e) => setThoughtDraft(e.target.value)}
            placeholder="记录这次探索带来的新想法或待查证问题…"
            data-testid="explore-new-thought-input"
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => setThoughtOpen(false)}
              disabled={savingThought}
            >
              取消
            </button>
            <button
              type="button"
              className={styles.primaryBtn}
              disabled={!thoughtDraft.trim() || savingThought}
              onClick={() => void handleSaveNewThought()}
              data-testid="explore-new-thought-save-btn"
            >
              {savingThought ? '保存中…' : '保存念头'}
            </button>
          </div>
        </div>
      )}

      {/* 5. 底部用户主导操作栏 */}
      {(explore.sources.length > 0 || explore.report) && (
        <footer className={styles.actionBar} data-testid="explore-actions-bar">
          <div className={styles.actionGroup}>
            <button
              type="button"
              className={styles.ghostBtn}
              disabled={savingReport}
              onClick={() => void handleSaveReport()}
              data-testid="explore-save-report-btn"
            >
              {savingReport ? '保存中…' : savedReportId ? '已保存报告' : '保存报告'}
            </button>

            {topics.length > 0 && (
              <button
                type="button"
                className={styles.ghostBtn}
                onClick={() => setTopicLinkOpen((v) => !v)}
                data-testid="explore-open-link-topic-btn"
              >
                关联主题
              </button>
            )}

            <button
              type="button"
              className={styles.ghostBtn}
              onClick={() => openNewThoughtBox()}
              data-testid="explore-open-thought-btn"
            >
              记录新念头
            </button>

            {onContinueAsk && (
              <button
                type="button"
                className={styles.ghostBtn}
                onClick={() => onContinueAsk(explore, savedReportId)}
                data-testid="explore-continue-ask-btn"
              >
                继续向 AI 提问
              </button>
            )}

            {onRequestPlanDraft && (
              <button
                type="button"
                className={styles.ghostBtn}
                onClick={() => onRequestPlanDraft(explore)}
                data-testid="explore-request-plan-btn"
              >
                请求生成规划草案
              </button>
            )}
          </div>

          <button
            type="button"
            className={styles.textBtn}
            onClick={() => setIgnored(true)}
            data-testid="explore-ignore-btn"
          >
            忽略结果
          </button>
        </footer>
      )}
    </article>
  );
}
