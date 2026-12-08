// 拾念 V2 · 外部探索与研究空间（复用已有 /research 入口：支持自然语言外部探索笔记 + 原有念头 GitHub 对比调研）
import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api, { ApiError } from '../api';
import {
  EXPLORE_MODE_LABEL,
  EXPLORE_STATUS_LABEL,
  exploreErrorText,
  inferExploreModeFromText,
  newOperationId,
  type Capture,
  type ExploreMode,
  type ExplorePublic,
  type ResearchListItem,
} from '../types';
import ResearchStarter from '../components/ResearchStarter';
import V2Shell from './V2Shell';
import Module from './ui/Module';
import Row from './ui/Row';
import Pill, { type StatusKind } from './ui/Pill';
import Button from './ui/Button';
import Modal from './ui/Modal';
import Spinner from './ui/Spinner';
import { dayLabel } from './format';
import { todayDateKey, useDisplayTimezone } from '../scheduleTime';
import { useLongTermMemoryEnabled } from './preferences';
import './shared.css';
import './empty-page.css';

function errText(e: unknown, fallback: string) {
  const anyErr = e as { status?: number; body?: { message?: string }; message?: string };
  if (anyErr?.body?.message) return anyErr.body.message;
  if (anyErr?.status === 0 || anyErr?.message === 'Failed to fetch') {
    return '网络连接失败，请检查网络或服务是否在运行，然后重试。';
  }
  return fallback;
}

const LEGACY_STATUS: Record<string, { kind: StatusKind; label: string }> = {
  searching: { kind: 'active', label: '检索中' },
  candidates: { kind: 'active', label: '待选仓库' },
  fetching: { kind: 'active', label: '读取资料' },
  generating: { kind: 'active', label: '生成对比' },
  succeeded: { kind: 'done', label: '已完成' },
  failed: { kind: 'fail', label: '失败' },
  cancelled: { kind: 'idle', label: '已取消' },
  interrupted: { kind: 'partial', label: '已中断' },
};

function exploreStatusKind(status: ExplorePublic['status']): StatusKind {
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

export default function ResearchV2Page() {
  const navigate = useNavigate();
  const [timezone] = useDisplayTimezone();
  const [longTermMemoryEnabled] = useLongTermMemoryEnabled();

  const [explores, setExplores] = useState<ExplorePublic[]>([]);
  const [items, setItems] = useState<ResearchListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // 顶部轻量自然语言外部探索输入（不强制复杂表单）
  const [question, setQuestion] = useState('');
  const [focusMode, setFocusMode] = useState<'auto' | ExploreMode>('auto');
  const [usePersonal, setUsePersonal] = useState(true);
  const [runningExplore, setRunningExplore] = useState(false);
  const [runningStage, setRunningStage] = useState<'searching' | 'fetching' | 'analyzing'>('searching');
  const [runningExploreId, setRunningExploreId] = useState<string | null>(null);
  const [exploreError, setExploreError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // 原有：从念头发起 GitHub 深度对比研究
  const [pickerOpen, setPickerOpen] = useState(false);
  const [captures, setCaptures] = useState<Capture[]>([]);
  const [capturesLoading, setCapturesLoading] = useState(false);
  const [activeCapture, setActiveCapture] = useState<Capture | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [exRes, legacyRes] = await Promise.all([
        api.listExplores({ limit: 30 }),
        api.listSavedResearch(20),
      ]);
      setExplores(exRes.items ?? []);
      setItems(legacyRes.research ?? []);
    } catch (e) {
      setError(errText(e, '研究列表加载失败，请重试。'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    return () => {
      abortRef.current?.abort();
    };
  }, [load]);

  async function handleStartExplore() {
    const q = question.trim();
    if (!q || runningExplore) return;
    setRunningExplore(true);
    setRunningStage('searching');
    setRunningExploreId(null);
    setExploreError(null);

    const controller = new AbortController();
    abortRef.current = controller;
    const effectivePersonal = longTermMemoryEnabled && usePersonal;
    const chosenMode: ExploreMode =
      focusMode === 'auto' ? inferExploreModeFromText(q, effectivePersonal) : focusMode;

    const t1 = window.setTimeout(() => {
      setRunningStage('fetching');
      api
        .listExplores({ limit: 3 }, controller.signal)
        .then((res) => {
          const hit = (res.items ?? []).find(
            (x) => (x.status === 'running' || x.status === 'pending') && x.question === q
          );
          if (hit) setRunningExploreId(hit.id);
        })
        .catch(() => {});
    }, 320);

    const t2 = window.setTimeout(() => {
      setRunningStage('analyzing');
    }, 1050);

    try {
      const res = await api.createExplore(
        {
          question: q,
          mode: chosenMode,
          usePersonalContext: effectivePersonal,
          operationId: newOperationId(),
        },
        controller.signal
      );
      setQuestion('');
      navigate(`/research/explore/${encodeURIComponent(res.explore.id)}`);
    } catch (e) {
      const aborted = controller.signal.aborted || (e as { name?: string })?.name === 'AbortError';
      if (!aborted) {
        const code = e instanceof ApiError ? String(e.body?.error ?? '') : '';
        setExploreError(
          e instanceof ApiError
            ? exploreErrorText(code, undefined, e.body?.message ?? null)
            : errText(e, '发起外部探索失败，请重试。')
        );
      }
      void load();
    } finally {
      window.clearTimeout(t1);
      window.clearTimeout(t2);
      abortRef.current = null;
      setRunningExplore(false);
    }
  }

  async function handleCancelRunningExplore() {
    abortRef.current?.abort();
    let targetId = runningExploreId;
    if (!targetId) {
      const recent = await api.listExplores({ limit: 3 }).catch(() => null);
      targetId =
        recent?.items?.find((x) => x.status === 'running' || x.status === 'pending')?.id ?? null;
    }
    if (targetId) {
      await api.cancelExplore(targetId).catch(() => {});
    }
    setRunningExplore(false);
    void load();
  }

  async function openNewResearch() {
    setPickerOpen(true);
    setActiveCapture(null);
    setCapturesLoading(true);
    try {
      const res = await api.listCaptures(false);
      const thoughts = (res.captures ?? []).filter((c) => c.kind !== 'experience');
      setCaptures(thoughts);
    } catch {
      setCaptures([]);
    } finally {
      setCapturesLoading(false);
    }
  }

  const completedExplores = explores.filter(
    (e) => e.status === 'completed' || e.status === 'partial'
  ).length;
  const doneLegacy = items.filter((r) => r.status === 'succeeded').length;
  const isEmpty = !loading && !error && explores.length === 0 && items.length === 0;

  return (
    <V2Shell
      rightTitle="概览"
      right={
        <>
          <div>
            <h3 className="v2-groupTitle">操作</h3>
            <div className="v2-sideActions">
              <Link className="v2-sideAction" to="/?mode=explore">
                <span>在首页对话中探索 →</span>
              </Link>
              <button
                type="button"
                className="v2-sideAction"
                onClick={() => void openNewResearch()}
                data-testid="research-new-btn"
              >
                <span>+ 从念头发起仓库对比</span>
              </button>
            </div>
          </div>
          <div>
            <h3 className="v2-groupTitle">探索与研究</h3>
            <div className="v2-groupItem">
              外部探索笔记
              <span>{explores.length}</span>
            </div>
            <div className="v2-groupItem">
              有效探索结果
              <span>{completedExplores}</span>
            </div>
            <div className="v2-groupItem">
              念头仓库对比
              <span>{items.length}</span>
            </div>
          </div>
          <div>
            <h3 className="v2-groupTitle">探索边界</h3>
            <p className="v2-groupNote">
              外部探索支持公开开源仓库、Crossref 学术题录摘要与已保存个人资料分段，明确区分外部事实与 AI 分析，不自动创建正式计划或个人经验。
            </p>
          </div>
        </>
      }
      statusLeft={`外部探索 ${explores.length} · 仓库对比 ${items.length}（已完成 ${completedExplores + doneLegacy}）`}
      statusRight={<span>真实外部来源探索</span>}
    >
      <div
        style={{
          margin: '16px 20px 8px',
          padding: '14px 16px',
          borderRadius: 'var(--r-2)',
          border: '1px solid var(--line)',
          background: 'var(--raise)',
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
        }}
        data-testid="research-quick-explore-box"
      >
        <div style={{ display: 'flex', width: '100%', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <input
            type="text"
            style={{
              flex: '1 1 320px',
              minWidth: 0,
              height: 36,
              padding: '0 12px',
              border: '1px solid var(--line-2)',
              borderRadius: 'var(--r-1)',
              background: 'var(--bg)',
              color: 'var(--ink)',
              fontFamily: 'inherit',
              fontSize: 13.5,
            }}
            value={question}
            disabled={runningExplore}
            maxLength={1000}
            placeholder="输入自然语言问题，例如：帮我寻找本地知识管理开源项目 / 查找间隔重复相关论文…"
            aria-label="外部探索问题输入框"
            data-testid="research-explore-input"
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => {
              const composing = e.nativeEvent.isComposing || e.keyCode === 229;
              if (e.key === 'Enter' && !composing) {
                e.preventDefault();
                void handleStartExplore();
              }
            }}
          />
          {!runningExplore ? (
            <Button
              variant="primary"
              disabled={!question.trim()}
              onClick={() => void handleStartExplore()}
              data-testid="research-explore-submit"
            >
              开始探索
            </Button>
          ) : (
            <Button onClick={() => void handleCancelRunningExplore()} data-testid="research-explore-cancel">
              取消研究
            </Button>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
            fontSize: 12,
            color: 'var(--ink-3)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span>模式：</span>
            {(
              [
                { value: 'auto', label: '自动识别' },
                { value: 'general', label: EXPLORE_MODE_LABEL.general },
                { value: 'github', label: EXPLORE_MODE_LABEL.github },
                { value: 'academic', label: EXPLORE_MODE_LABEL.academic },
                { value: 'personalized', label: EXPLORE_MODE_LABEL.personalized },
              ] as const
            ).map((opt) => {
              const active = focusMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  data-testid={`research-focus-${opt.value}`}
                  aria-pressed={active}
                  onClick={() => {
                    // P0-01C：研究模式与个人上下文开关保持独立，绝不因选择「个性化推荐」而静默勾选个人上下文
                    setFocusMode(opt.value);
                  }}
                  style={{
                    height: 24,
                    padding: '0 9px',
                    borderRadius: 'var(--r-pill)',
                    border: `1px solid ${active ? 'var(--accent)' : 'var(--line)'}`,
                    background: active ? 'var(--accent-soft)' : 'transparent',
                    color: active ? 'var(--ink)' : 'var(--ink-2)',
                    fontSize: 11.5,
                    cursor: 'pointer',
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {longTermMemoryEnabled ? (
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={usePersonal}
                onChange={(e) => setUsePersonal(e.target.checked)}
                data-testid="research-use-personal-checkbox"
              />
              <span>结合个人记忆与上下文</span>
            </label>
          ) : (
            <Link to="/memories" className="v2-ghostLink" style={{ fontSize: 12 }} data-testid="research-memory-global-off">
              账户级长期记忆已全局关闭
            </Link>
          )}
        </div>

        {focusMode === 'personalized' && (!longTermMemoryEnabled || !usePersonal) && (
          <p
            className="v2-groupNote"
            style={{ margin: 0, fontSize: 12 }}
            role="status"
            data-testid="research-personalized-privacy-note"
          >
            {!longTermMemoryEnabled
              ? '账户级长期记忆已在服务端全局关闭：即使选择个性化研究侧重，也不会发送任何个人记忆，实际授权以服务端裁决为准。'
              : '你已关闭个人上下文开关：选择个性化研究侧重不会静默重新开启个人上下文，本次不会发送个人记忆，实际授权以服务端裁决为准。'}
          </p>
        )}

        {runningExplore && (
          <div style={{ fontSize: 12.5, color: 'var(--ink-2)' }} role="status">
            <Spinner
              size={12}
              label={
                runningStage === 'searching'
                  ? '正在检索资料…'
                  : runningStage === 'fetching'
                    ? '正在获取来源…'
                    : '正在分析…'
              }
            />
          </div>
        )}

        {exploreError && (
          <div style={{ fontSize: 12.5, color: 'var(--st-fail)' }} role="alert">
            {exploreError}
          </div>
        )}
      </div>

      {isEmpty ? (
        <div className="v2-empty">
          <div className="v2-empty-mark" aria-hidden="true" />
          <h2 className="v2-empty-title">还没有外部探索或研究记录</h2>
          <p className="v2-empty-text">
            你可以直接在上方或首页用自然语言寻找相关开源项目、研究某项技术、查找相关论文，或结合个人情况推荐探索方向。
          </p>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'center' }}>
            <Link className="v2-ghostLink" to="/?mode=explore">
              在首页对话中探索 →
            </Link>
            <Button onClick={() => void openNewResearch()} data-testid="research-empty-start">
              从已有念头对比 GitHub 仓库
            </Button>
          </div>
        </div>
      ) : (
        <>
          {loading && (
            <p className="v2-state">
              <Spinner />
            </p>
          )}
          {!loading && error && (
            <p className="v2-state">
              {error}
              <button type="button" className="v2-linkBtn" onClick={() => void load()}>
                重试
              </button>
            </p>
          )}

          {explores.length > 0 && (
            <Module title="外部探索笔记" count={explores.length}>
              {explores.map((ex, i) => (
                <Row
                  key={ex.id}
                  index={i}
                  time={dayLabel(ex.createdAt, timezone, todayDateKey(timezone))}
                  to={`/research/explore/${encodeURIComponent(ex.id)}`}
                  title={ex.question}
                  sub={
                    ex.report?.summary
                      ? `${EXPLORE_MODE_LABEL[ex.mode as ExploreMode] ?? ex.mode} · ${ex.sources.length} 条真实来源 · ${ex.report.summary}`
                      : ex.errorDetail || ex.errorCode
                        ? `${EXPLORE_MODE_LABEL[ex.mode as ExploreMode] ?? ex.mode} · ${exploreErrorText(ex.errorCode ?? undefined, undefined, ex.errorDetail)}`
                        : `${EXPLORE_MODE_LABEL[ex.mode as ExploreMode] ?? ex.mode} · ${ex.sources.length} 条真实来源`
                  }
                  side={
                    <Pill kind={exploreStatusKind(ex.status)}>
                      {EXPLORE_STATUS_LABEL[ex.status]}
                    </Pill>
                  }
                />
              ))}
            </Module>
          )}

          {items.length > 0 && (
            <Module title="念头 GitHub 仓库对比" count={items.length}>
              {items.map((r, i) => {
                const st = LEGACY_STATUS[r.status] ?? { kind: 'idle' as StatusKind, label: r.status };
                return (
                  <Row
                    key={r.id}
                    index={i}
                    time={dayLabel(r.createdAt, timezone, todayDateKey(timezone))}
                    to={'/research/' + r.id}
                    title={r.question}
                    sub={r.summary || (r.errorCode ? '错误：' + r.errorCode : '未生成结论')}
                    side={<Pill kind={st.kind}>{st.label}</Pill>}
                  />
                );
              })}
            </Module>
          )}
        </>
      )}

      <Modal
        open={pickerOpen}
        title={activeCapture ? '确认研究问题与范围' : '选择一条念头发起 GitHub 研究'}
        onClose={() => {
          setPickerOpen(false);
          setActiveCapture(null);
        }}
        width={680}
      >
        {!activeCapture ? (
          <>
            <p className="v2-groupNote">
              研究需要挂在一条已有念头上，之后采纳的小实验会存成这条念头的尝试。
            </p>
            {capturesLoading && <Spinner label="加载念头中…" />}
            {!capturesLoading && captures.length === 0 && (
              <p className="v2-groupNote">
                还没有念头，请先回 <Link to="/">首页</Link> 记一条念头。
              </p>
            )}
            {captures.slice(0, 30).map((c) => (
              <div key={c.id} className="v2-candRow">
                <span className="v2-candText">{c.rawText.slice(0, 72)}</span>
                <Button onClick={() => setActiveCapture(c)}>选这条</Button>
              </div>
            ))}
          </>
        ) : (
          <ResearchStarter
            capture={activeCapture}
            onClose={() => {
              setPickerOpen(false);
              setActiveCapture(null);
            }}
            onStarted={(researchId) => {
              setPickerOpen(false);
              setActiveCapture(null);
              navigate('/research/' + researchId);
            }}
          />
        )}
      </Modal>
    </V2Shell>
  );
}
