// 拾念 V2 · 外部探索独立研究笔记详情页（/research/explore/:exploreId）
// 以简洁 Notion 文档式排版呈现已保存或正在进行的探索快照，支持取消、收藏来源、保存报告、关联主题、记念头、继续提问与请求生成规划草案。
import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import api, { ApiError } from '../api';
import {
  EXPLORE_MODE_LABEL,
  EXPLORE_STATUS_LABEL,
  exploreErrorText,
  newOperationId,
  workspacePlanErrorText,
  type ExploreMode,
  type ExplorePublic,
  type PlanDraft,
  type Topic,
} from '../types';
import { dayTimeLabel } from './format';
import { useDisplayTimezone } from '../scheduleTime';
import V2Shell from './V2Shell';
import Button from './ui/Button';
import Spinner from './ui/Spinner';
import ExploreReportView from './explore/ExploreReportView';
import './shared.css';
import './empty-page.css';

export default function ExploreV2DetailPage() {
  const { exploreId } = useParams<{ exploreId: string }>();
  const navigate = useNavigate();
  const [timezone] = useDisplayTimezone();

  const [explore, setExplore] = useState<ExplorePublic | null>(null);
  const [topics, setTopics] = useState<Topic[]>([]);
  const [personalCategories, setPersonalCategories] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);

  // 请求生成规划草案（仅创建 pending 草案供用户审阅确认，绝不自动生成正式计划）
  const [generatingDraft, setGeneratingDraft] = useState(false);
  const [createdDraft, setCreatedDraft] = useState<PlanDraft | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftErrorCode, setDraftErrorCode] = useState<string | null>(null);

  const loadDetail = useCallback(
    async (silent = false) => {
      if (!exploreId) return;
      if (!silent) {
        setLoading(true);
        setError(null);
        setErrorCode(null);
        setNotFound(false);
      }
      try {
        const [exRes, topicRes] = await Promise.all([
          api.getExplore(exploreId),
          api.listTopics({ limit: 50, archived: 'exclude' }).catch(() => ({ topics: [] as Topic[] })),
        ]);
        setExplore(exRes.explore);
        setTopics(topicRes.topics ?? []);
        if (exRes.explore.usePersonalContext) {
          api
            .previewAiContext({
              query: exRes.explore.question,
              mode: 'explore',
              topicId: exRes.explore.topicId ?? undefined,
              useMemory: true,
            })
            .then((ctx) => {
              const cats = new Set<string>();
              for (const s of ctx.sources ?? []) {
                if (s.ref.startsWith('memory:')) cats.add('个人长期记忆');
                else if (s.ref.startsWith('resource:')) cats.add('已收藏个人资料');
                else cats.add('相关个人记录');
              }
              if (ctx.topicState) cats.add('当前主题状态');
              setPersonalCategories([...cats]);
            })
            .catch(() => {});
        } else {
          setPersonalCategories([]);
        }
      } catch (e) {
        const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
        if (e instanceof ApiError && (e.status === 404 || code === 'explore_not_found')) {
          setNotFound(true);
        } else {
          setErrorCode(code || null);
          setError(
            e instanceof ApiError
              ? exploreErrorText(code, undefined, e.body?.message ?? null)
              : '研究笔记加载失败，请检查网络连接后重试。'
          );
        }
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [exploreId]
  );

  useEffect(() => {
    void loadDetail(false);
  }, [loadDetail]);

  // 若任务仍在运行中，轻量轮询真实状态
  useEffect(() => {
    if (!explore || (explore.status !== 'pending' && explore.status !== 'running')) return;
    const timer = window.setInterval(() => {
      void loadDetail(true);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [explore, loadDetail]);

  async function handleCancel() {
    if (!explore) return;
    try {
      const res = await api.cancelExplore(explore.id);
      setExplore(res.explore);
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      setError(exploreErrorText(code, '取消研究任务失败，请重试。'));
    }
  }

  function handleContinueAsk(ex: ExplorePublic, savedReportId: string | null) {
    const params = new URLSearchParams();
    params.set('mode', 'discuss');
    if (ex.topicId) params.set('topicId', ex.topicId);
    if (savedReportId) params.set('resourceId', savedReportId);
    params.set(
      'q',
      `围绕研究笔记《${ex.question.slice(0, 48)}》（共 ${ex.sources.length} 条真实来源），我想继续讨论：`
    );
    navigate('/?' + params.toString());
  }

  async function handleRequestPlanDraft(ex: ExplorePublic) {
    if (generatingDraft) return;
    setGeneratingDraft(true);
    setDraftError(null);
    setDraftErrorCode(null);
    try {
      // 009C-01C §1/§2：严禁将系统/AI 生成的研究综述与核心发现拼入用户 prompt 伪装成普通用户输入！
      // prompt 仅保留用户的原始研究问题（promptSource='user'）；研究摘要（若有）作为独立 assistant history 传入，
      // 交由服务端可信授权机制统一验签/扣留。
      const summaryText = ex.report?.summary?.trim();
      const separatedHistory = summaryText
        ? [{ role: 'assistant' as const, text: summaryText.slice(0, 1200) }]
        : undefined;
      const res = await api.generatePlanDraft({
        prompt: `请围绕我的研究问题「${ex.question.slice(0, 300)}」整理一份可编辑的阶段规划草案（由我确认后再建立正式计划）。`,
        topicId: ex.topicId ?? undefined,
        operationId: newOperationId(),
        promptSource: 'user',
        history: separatedHistory,
      });
      if (!res.draft) {
        setDraftError('AI 暂未产出完整规划草案，请重试或前往规划页手动新建。');
      } else {
        setCreatedDraft(res.draft);
      }
    } catch (e) {
      const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
      setDraftErrorCode(code || null);
      setDraftError(
        e instanceof ApiError
          ? workspacePlanErrorText(code, e.body?.message || '生成规划草案失败，请重试。')
          : '网络异常，未能生成规划草案，请稍后重试。'
      );
    } finally {
      setGeneratingDraft(false);
    }
  }

  const linkedTopic = explore?.topicId ? topics.find((t) => t.id === explore.topicId) ?? null : null;
  const isRunning = Boolean(explore && (explore.status === 'pending' || explore.status === 'running'));

  return (
    <V2Shell
      rightTitle="研究笔记信息"
      right={
        <>
          <div>
            <h3 className="v2-groupTitle">导航</h3>
            <div className="v2-sideActions">
              <Link className="v2-sideAction" to="/research">
                <span>← 返回研究与探索列表</span>
              </Link>
              <Link className="v2-sideAction" to="/?mode=explore">
                <span>+ 在首页发起新的外部探索</span>
              </Link>
            </div>
          </div>

          {explore && (
            <div>
              <h3 className="v2-groupTitle">快照元数据</h3>
              <div className="v2-groupItem">
                研究模式
                <span>{EXPLORE_MODE_LABEL[explore.mode as ExploreMode] ?? explore.mode}</span>
              </div>
              <div className="v2-groupItem">
                当前状态
                <span>{EXPLORE_STATUS_LABEL[explore.status]}</span>
              </div>
              <div className="v2-groupItem">
                原始来源数
                <span>{explore.sources.length}</span>
              </div>
              <div className="v2-groupItem" data-testid="explore-effective-personal-auth">
                实际生效个人授权
                <span>{explore.usePersonalContext ? '已结合个人记忆' : '未结合（纯客观）'}</span>
              </div>
              {explore.durationMs !== null && (
                <div className="v2-groupItem">
                  检索与分析耗时
                  <span>{(explore.durationMs / 1000).toFixed(1)}s</span>
                </div>
              )}
              <div className="v2-groupItem">
                记录时间
                <span>{dayTimeLabel(explore.createdAt, timezone)}</span>
              </div>
              {linkedTopic && (
                <div style={{ padding: '6px 14px' }}>
                  <Link className="v2-ghostLink" to={`/topics/${encodeURIComponent(linkedTopic.id)}`}>
                    关联主题：{linkedTopic.name} →
                  </Link>
                </div>
              )}
            </div>
          )}

          <div>
            <h3 className="v2-groupTitle">真实性边界</h3>
            <p className="v2-groupNote">
              研究笔记仅基于真实公开接口与个人资料库返回结果整理；论文摘要与全文阅读严格区分，未采纳前不会自动成为你的正式计划或个人经验。
            </p>
          </div>
        </>
      }
      statusLeft={
        explore
          ? `外部探索笔记 · ${EXPLORE_STATUS_LABEL[explore.status]} · ${explore.sources.length} 条真实来源`
          : '外部探索笔记'
      }
      statusRight={
        explore ? (
          <span>{EXPLORE_MODE_LABEL[explore.mode as ExploreMode] ?? explore.mode}</span>
        ) : undefined
      }
    >
      <div
        style={{
          maxWidth: 780,
          margin: '0 auto',
          padding: '28px 24px 64px',
        }}
        data-testid="explore-detail-page"
      >
        <div style={{ marginBottom: 16 }}>
          <Link
            to="/research"
            style={{ fontSize: 12.5, color: 'var(--ink-3)', textDecoration: 'none' }}
          >
            ← 研究与外部探索
          </Link>
        </div>

        {loading && (
          <p className="v2-state">
            <Spinner label="正在读取研究笔记…" />
          </p>
        )}

        {!loading && notFound && (
          <div className="v2-empty" data-testid="explore-detail-notfound">
            <div className="v2-empty-mark" aria-hidden="true" />
            <h2 className="v2-empty-title">未找到这条研究笔记</h2>
            <p className="v2-empty-text">
              该外部探索记录不存在或已被清理。你可以返回探索列表查看其他笔记，或在首页用自然语言发起新的探索。
            </p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
              <Link className="v2-ghostLink" to="/research">
                返回探索列表
              </Link>
              <Link className="v2-ghostLink" to="/?mode=explore">
                回首页发起探索 →
              </Link>
            </div>
          </div>
        )}

        {!loading && !notFound && error && !explore && (
          <div className="v2-empty" data-testid="explore-detail-error">
            <h2 className="v2-empty-title">无法加载研究笔记</h2>
            <p className="v2-empty-text">{error}</p>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'center', flexWrap: 'wrap' }}>
              <Button variant="primary" onClick={() => void loadDetail(false)}>
                重试
              </Button>
              {errorCode === 'unauthenticated' && (
                <Link className="v2-ghostLink" to="/login">
                  重新登录 →
                </Link>
              )}
            </div>
          </div>
        )}

        {!loading && explore && (
          <>
            <header style={{ marginBottom: 18, paddingBottom: 14, borderBottom: '1px solid var(--line)' }}>
              <h1
                style={{
                  margin: '0 0 6px',
                  fontSize: 22,
                  fontWeight: 600,
                  lineHeight: 1.4,
                  color: 'var(--ink)',
                  letterSpacing: '-0.01em',
                }}
              >
                {explore.question}
              </h1>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  flexWrap: 'wrap',
                  fontSize: 12,
                  color: 'var(--ink-3)',
                }}
              >
                <span>{dayTimeLabel(explore.createdAt, timezone)}</span>
                <span>·</span>
                <span>{EXPLORE_MODE_LABEL[explore.mode as ExploreMode] ?? explore.mode}</span>
                {linkedTopic && (
                  <>
                    <span>·</span>
                    <Link
                      to={`/topics/${encodeURIComponent(linkedTopic.id)}`}
                      style={{ color: 'var(--accent)', textDecoration: 'none' }}
                    >
                      主题：{linkedTopic.name}
                    </Link>
                  </>
                )}
              </div>
            </header>

            {generatingDraft && (
              <div
                style={{
                  padding: '9px 12px',
                  marginBottom: 14,
                  borderRadius: 'var(--r-1)',
                  background: 'var(--sunk)',
                  fontSize: 12.5,
                }}
                role="status"
              >
                <Spinner size={12} label="正在基于研究笔记请求生成可编辑规划草案（尚未建立正式计划）…" />
              </div>
            )}

            {createdDraft && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                  padding: '9px 12px',
                  marginBottom: 14,
                  borderRadius: 'var(--r-1)',
                  border: '1px solid var(--line)',
                  background: 'var(--sunk)',
                  fontSize: 12.5,
                  color: 'var(--ink)',
                }}
                role="status"
                data-testid="explore-detail-draft-created"
              >
                <span>
                  已生成待确认规划草案《{createdDraft.content.title}》（共 {createdDraft.content.steps.length}{' '}
                  步，尚未自动转为正式计划）。
                </span>
                <Link
                  to={`/plans?draft=${encodeURIComponent(createdDraft.id)}`}
                  style={{ color: 'var(--accent)', textDecoration: 'none', fontWeight: 500 }}
                >
                  前往规划页审阅并确认 →
                </Link>
              </div>
            )}

            {draftError && (
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                  padding: '9px 12px',
                  marginBottom: 14,
                  borderRadius: 'var(--r-1)',
                  background: 'color-mix(in srgb, var(--st-fail) 9%, var(--bg))',
                  fontSize: 12.5,
                  color: 'var(--st-fail)',
                }}
                role="alert"
              >
                <span>{draftError}</span>
                {(draftErrorCode === 'ai_not_configured' || draftErrorCode === 'ai_disabled') && (
                  <Link to="/settings/ai" style={{ color: 'var(--accent)', textDecoration: 'none' }}>
                    前往「AI 模型设置」 →
                  </Link>
                )}
              </div>
            )}

            <ExploreReportView
              explore={explore}
              loading={isRunning}
              loadingStage={explore.status === 'pending' ? 'searching' : 'analyzing'}
              personalCategories={personalCategories}
              topics={topics}
              defaultTopicId={explore.topicId}
              onCancel={handleCancel}
              onContinueAsk={handleContinueAsk}
              onRequestPlanDraft={(ex) => void handleRequestPlanDraft(ex)}
            />
          </>
        )}
      </div>
    </V2Shell>
  );
}
