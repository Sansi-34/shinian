// 拾念 V2 · 主题详情
// 主题是一组稳定 ID 的集合：成员可以是念头或经验，成员之间不代表相似或支持。
// 这里能做的事：改标题与探索问题、收/移记录、固定下次继续、归档/恢复、删除。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import api, { ApiError } from '../api';
import type {
  ExternalResource,
  KnowledgeRelation,
  PlanContent,
  PlanDraft,
  PlanStatus,
  PracticeAttempt,
  Topic,
  TopicAttempt,
  TopicCandidate,
  TopicDeletePreview,
  TopicMember,
  WorkspacePlan,
} from '../types';
import {
  newOperationId,
  PLAN_DRAFT_STATUS_LABEL,
  PLAN_STATUS_LABEL,
  RESOURCE_TYPE_LABEL,
  workspacePlanErrorText,
} from '../types';
import { topicAwareHref, topicUrl, type TopicNavContext } from '../components/topicNav';
import TopicExportPanel from '../components/TopicExportPanel';
import { todayDateKey, useDisplayTimezone } from '../scheduleTime';
import { dayLabel } from './format';
import V2Shell from './V2Shell';
import Module from './ui/Module';
import Row from './ui/Row';
import Pill, { type StatusKind } from './ui/Pill';
import Button from './ui/Button';
import Spinner from './ui/Spinner';
import Modal from './ui/Modal';
import HoldConfirm from './ui/HoldConfirm';
import ReturnBar from './ui/ReturnBar';
import { useDesktop } from './desktop/DesktopContext';
import { useUnsavedWarning } from './desktop/draftStore';
import PlanDraftEditor from './plan/PlanDraftEditor';
import PlanConfirmSheet from './plan/PlanConfirmSheet';
import PlanDraftGeneratorModal from './plan/PlanDraftGeneratorModal';
import ResourceQuickImportPanel from './resource/ResourceQuickImportPanel';
import './shared.css';

const newOpId = () => 'v2top-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);

function errText(e: unknown, fallback: string) {
  const anyErr = e as { status?: number; body?: { message?: string }; message?: string };
  if (anyErr?.body?.message) return anyErr.body.message;
  if (anyErr?.status === 401) return '登录状态已失效，请重新登录。';
  if (anyErr?.status === 409) return '这个主题刚被改过（版本冲突），请刷新后再试。';
  if (anyErr?.status === 0 || anyErr?.message === 'Failed to fetch') return '网络连接失败，请检查服务是否在运行。';
  return fallback;
}

function attemptStatus(a: TopicAttempt): { kind: StatusKind; label: string } {
  if (a.state === 'done') {
    if (a.outcome === 'success') return { kind: 'done', label: '已记录结果' };
    if (a.outcome === 'failure') return { kind: 'fail', label: '未达成' };
    return { kind: 'partial', label: '结果待判断' };
  }
  if (a.state === 'cancelled') return { kind: 'idle', label: '已取消' };
  if (a.state === 'in_progress') return { kind: 'active', label: '进行中' };
  return { kind: 'idle', label: '未开始' };
}

function planStatusKind(status: PlanStatus): StatusKind {
  if (status === 'active') return 'active';
  if (status === 'completed') return 'done';
  if (status === 'paused') return 'partial';
  return 'idle';
}

const EMPTY_TOPIC_PLAN: PlanContent = {
  title: '',
  goal: '',
  steps: [{ id: 'step_topic_1', title: '' }],
};

type ModalKind = 'members' | 'next' | 'delete' | null;

export default function TopicV2Page() {
  const { topicId = '' } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const returnTo = searchParams.get('returnTo');
  const [tz] = useDisplayTimezone();
  const { pushNotice } = useDesktop();

  const [topic, setTopic] = useState<Topic | null>(null);
  const [attempts, setAttempts] = useState<TopicAttempt[]>([]);
  const [topicPractices, setTopicPractices] = useState<PracticeAttempt[]>([]);
  const [plans, setPlans] = useState<WorkspacePlan[]>([]);
  const [drafts, setDrafts] = useState<PlanDraft[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [planNotice, setPlanNotice] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<string | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const [aiPlanOpen, setAiPlanOpen] = useState(false);
  const [manualPlanOpen, setManualPlanOpen] = useState(false);
  const [activeDraft, setActiveDraft] = useState<PlanDraft | null>(null);
  const [confirmPlanState, setConfirmPlanState] = useState<{
    draft: PlanDraft | null;
    content: PlanContent;
    excludedCount: number;
  } | null>(null);

  const currentTopicNav: TopicNavContext = useMemo(
    () => ({ fromTopic: true, topicId, returnTo: topicUrl(topicId) }),
    [topicId]
  );

  const [editing, setEditing] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const [questionDraft, setQuestionDraft] = useState('');
  const [categoryDraft, setCategoryDraft] = useState('');
  const [descDraft, setDescDraft] = useState('');
  useUnsavedWarning(editing && !busy);

  const [modal, setModal] = useState<ModalKind>(null);
  const [modalError, setModalError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<TopicCandidate[]>([]);
  const [candQuery, setCandQuery] = useState('');
  const [picked, setPicked] = useState<string[]>([]);
  const [deletePreview, setDeletePreview] = useState<TopicDeletePreview | null>(null);
  const [topicRelations, setTopicRelations] = useState<KnowledgeRelation[]>([]);
  const [allResources, setAllResources] = useState<ExternalResource[]>([]);
  const [importResourceOpen, setImportResourceOpen] = useState(false);
  const [topicView, setTopicView] = useState<'all' | 'practice' | 'plan' | 'knowledge'>('all');

  const load = useCallback(async () => {
    if (!topicId) return;
    setLoading(true);
    setError(null);
    try {
      const [topicRes, attemptRes, pracRes, planRes, draftRes, relRes, resList] = await Promise.all([
        api.getTopic(topicId),
        api.listTopicAttempts(topicId, { limit: 30 }).catch(() => ({ attempts: [] as TopicAttempt[] })),
        api.listPractices({ topicId, limit: 50 }).catch(() => ({ items: [] as PracticeAttempt[] })),
        api.listPlans({ topicId, limit: 50 }).catch(() => ({ items: [] as WorkspacePlan[] })),
        api.listPlanDrafts({ limit: 50 }).catch(() => ({ items: [] as PlanDraft[] })),
        api
          .listKnowledgeRelations({ node: `topic:${topicId}`, status: 'confirmed', limit: 60 })
          .catch(() => ({ items: [] as KnowledgeRelation[] })),
        api.listResources({ limit: 60 }).catch(() => ({ items: [] as ExternalResource[] })),
      ]);
      setTopic(topicRes.topic);
      setNameDraft(topicRes.topic.name);
      setQuestionDraft(topicRes.topic.exploringQuestion ?? '');
      setCategoryDraft(topicRes.topic.category ?? '');
      setDescDraft(topicRes.topic.description ?? '');
      setAttempts(attemptRes.attempts ?? []);
      setTopicPractices(pracRes.items ?? []);
      setPlans(planRes.items ?? []);
      setTopicRelations(relRes.items ?? []);
      setAllResources(resList.items ?? []);
      setDrafts(
        (draftRes.items ?? []).filter(
          (d) =>
            d.topicId === topicId &&
            (d.status === 'pending' || d.status === 'deferred')
        )
      );
    } catch (e) {
      const anyErr = e as { status?: number };
      setError(anyErr?.status === 404 ? '这个主题不存在，可能已被删除。' : errText(e, '主题加载失败，请重试。'));
    } finally {
      setLoading(false);
    }
  }, [topicId]);

  useEffect(() => {
    setEditing(false);
    setModal(null);
    setModalError(null);
    setActionError(null);
    setPlanNotice(null);
    setActiveDraft(null);
    setManualPlanOpen(false);
    setConfirmPlanState(null);
    setPicked([]);
    setCandQuery('');
    setDeletePreview(null);
    void load();
  }, [load]);

  const members: TopicMember[] = topic?.members ?? [];
  const experienceMembers = useMemo(
    () => members.filter((m) => m.type === 'experience'),
    [members]
  );
  const openQuestionItems = useMemo(
    () =>
      topicPractices
        .filter((p) => Boolean(p.openQuestions?.trim() || p.problems?.trim()))
        .map((p) => ({
          id: p.id,
          step: p.step,
          question: p.openQuestions?.trim() || p.problems?.trim() || '',
          kind: p.openQuestions?.trim() ? '尚未解决的问题' : '实践遇到的问题',
          updatedAt: p.updatedAt,
        })),
    [topicPractices]
  );
  // 合并独立实践（无 captureId 挂在主题下）与成员尝试，避免漏显首页快速记录的主题实践
  const mergedPracticeHistory = useMemo(() => {
    const seen = new Set(attempts.map((a) => a.id));
    const extras = topicPractices.filter((p) => !seen.has(p.id));
    return extras;
  }, [attempts, topicPractices]);
  const openAttempts = useMemo(() => attempts.filter((a) => a.state === 'todo' || a.state === 'in_progress'), [attempts]);
  const doneAttempts = useMemo(() => attempts.filter((a) => Boolean(a.resultText?.trim()) || a.state === 'done'), [attempts]);
  // 契约规定：「下次继续」只能固定已有的未完成尝试（todo / in_progress）
  const selectableAttempts = useMemo(
    () => attempts.filter((a) => a.state === 'todo' || a.state === 'in_progress'),
    [attempts]
  );

  // 关联到本主题的外部参考资料（通过已确认的 knowledge_relations 绑定）
  const linkedResources = useMemo(() => {
    const map = new Map(allResources.map((r) => [r.id, r]));
    const items: Array<{ relationId: string; revision: number; resource: ExternalResource }> = [];
    for (const rel of topicRelations) {
      const otherRef = rel.sourceRef === `topic:${topicId}` ? rel.targetRef : rel.sourceRef;
      if (!otherRef.startsWith('resource:')) continue;
      const rid = otherRef.slice('resource:'.length);
      const resObj = map.get(rid);
      if (resObj) {
        items.push({ relationId: rel.id, revision: rel.revision, resource: resObj });
      }
    }
    return items;
  }, [allResources, topicRelations, topicId]);

  const availableResourcesToLink = useMemo(() => {
    const linkedSet = new Set(linkedResources.map((x) => x.resource.id));
    return allResources.filter((r) => !linkedSet.has(r.id));
  }, [allResources, linkedResources]);

  async function linkExistingResource(resourceIdToLink: string) {
    if (!topic || !resourceIdToLink) return;
    const resObj = allResources.find((r) => r.id === resourceIdToLink);
    try {
      await api.createKnowledgeRelation({
        sourceRef: `resource:${resourceIdToLink}`,
        targetRef: `topic:${topic.id}`,
        type: 'related',
        basis: `关联外部资料《${resObj?.title.slice(0, 60) ?? ''}》到主题《${topic.name}》`,
      });
      await load();
      setPlanNotice(`已关联外部资料《${resObj?.title ?? '资料'}》。`);
    } catch (e) {
      setActionError(errText(e, '关联资料失败，请稍后重试。'));
    }
  }

  async function unlinkResourceFromTopic(relationId: string, revision: number) {
    try {
      await api.deleteKnowledgeRelation(relationId, revision);
      setTopicRelations((prev) => prev.filter((r) => r.id !== relationId));
      setPlanNotice('已解除该资料与当前主题的关联。');
    } catch (e) {
      setActionError(errText(e, '解除资料关联失败，请刷新重试。'));
    }
  }

  async function saveMeta() {
    if (!topic || busy) return;
    const name = nameDraft.trim();
    if (!name) {
      setActionError('主题标题不能为空。');
      return;
    }
    setBusy(true);
    setActionError(null);
    try {
      const res = await api.updateTopic(topic.id, {
        name,
        exploringQuestion: questionDraft.trim() || null,
        category: categoryDraft.trim() || null,
        description: descDraft.trim() || null,
        continueNote: topic.continueNote,
        revision: topic.revision,
        operationId: newOpId(),
      });
      if (res.topic) setTopic(res.topic);
      setEditing(false);
      await load();
    } catch (e) {
      setActionError(errText(e, '保存失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveTopicDraft(content: PlanContent) {
    if (!activeDraft || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      const res = await api.editPlanDraft(activeDraft.id, {
        content,
        revision: activeDraft.revision,
      });
      setActiveDraft(res.draft);
      setDrafts((prev) => prev.map((d) => (d.id === res.draft.id ? res.draft : d)));
      setPlanNotice('已保存规划草案的修改。');
    } catch (e) {
      setActionError(
        e instanceof ApiError
          ? workspacePlanErrorText(e.body?.error, e.body?.message || '保存草案失败。')
          : errText(e, '保存草案失败。')
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleDeferTopicDraft(content: PlanContent, dirty: boolean) {
    if (!activeDraft || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      let current = activeDraft;
      if (dirty) {
        const edited = await api.editPlanDraft(current.id, {
          content,
          revision: current.revision,
        });
        current = edited.draft;
      }
      const res = await api.deferPlanDraft(current.id, {
        revision: current.revision,
        operationId: newOperationId(),
      });
      setDrafts((prev) => prev.map((d) => (d.id === res.draft.id ? res.draft : d)));
      setActiveDraft(null);
      setPlanNotice('草案已暂存，7 天内随时可在主题里继续修改或确认。');
    } catch (e) {
      setActionError(
        e instanceof ApiError
          ? workspacePlanErrorText(e.body?.error, e.body?.message || '暂存草案失败。')
          : errText(e, '暂存草案失败。')
      );
    } finally {
      setBusy(false);
    }
  }

  async function handleRejectTopicDraft() {
    if (!activeDraft || busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.rejectPlanDraft(activeDraft.id, {
        revision: activeDraft.revision,
        operationId: newOperationId(),
      });
      setDrafts((prev) => prev.filter((d) => d.id !== activeDraft.id));
      setActiveDraft(null);
      setPlanNotice('已拒绝这份规划草案。');
    } catch (e) {
      setActionError(
        e instanceof ApiError
          ? workspacePlanErrorText(e.body?.error, e.body?.message || '拒绝草案失败。')
          : errText(e, '拒绝草案失败。')
      );
    } finally {
      setBusy(false);
    }
  }

  async function toggleArchive() {
    if (!topic || busy) return;
    const wasArchived = Boolean(topic.archivedAt);
    const id = topic.id;
    setBusy(true);
    setActionError(null);
    try {
      const res = wasArchived
        ? await api.restoreTopic(id, topic.revision, newOpId())
        : await api.archiveTopic(id, topic.revision, newOpId());
      const nextRev = res.topic?.revision ?? topic.revision + 1;
      if (res.topic) setTopic(res.topic);
      await load();
      pushNotice('ok', wasArchived ? '已恢复该主题。' : '已归档该主题。', {
        actionLabel: '撤销',
        onAction: async () => {
          try {
            const reverted = wasArchived
              ? await api.archiveTopic(id, nextRev, newOpId())
              : await api.restoreTopic(id, nextRev, newOpId());
            if (reverted.topic) setTopic(reverted.topic);
            await load();
            pushNotice('info', wasArchived ? '已重新归档该主题。' : '已撤销归档，主题恢复为探索中。');
          } catch (err) {
            pushNotice('error', errText(err, '撤销操作失败，请刷新后重试。'));
          }
        },
      });
    } catch (e) {
      setActionError(errText(e, '归档操作失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function openMembers() {
    setModal('members');
    setModalError(null);
    setPicked([]);
    setCandQuery('');
    try {
      const res = await api.listTopicMemberCandidates(topicId, { limit: 30 });
      setCandidates(res.candidates ?? []);
    } catch (e) {
      setModalError(errText(e, '候选记录加载失败。'));
    }
  }

  async function searchCandidates(q: string) {
    setCandQuery(q);
    try {
      const res = await api.listTopicMemberCandidates(topicId, { q, limit: 30 });
      setCandidates(res.candidates ?? []);
    } catch (e) {
      setModalError(errText(e, '候选记录加载失败。'));
    }
  }

  async function confirmMembers() {
    if (picked.length === 0) return;
    setBusy(true);
    setModalError(null);
    try {
      await api.addTopicMembers(topicId, { captureIds: picked, operationId: newOpId() });
      setModal(null);
      await load();
    } catch (e) {
      setModalError(errText(e, '加入成员失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function removeMember(captureId: string) {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await api.removeTopicMember(topicId, captureId);
      await load();
    } catch (e) {
      setActionError(errText(e, '移出成员失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function setNext(attemptId: string | null) {
    if (!topic) return;
    setBusy(true);
    setModalError(null);
    try {
      await api.setTopicNextAttempt(topic.id, {
        attemptId,
        expectedRevision: topic.revision,
        operationId: newOpId(),
      });
      setModal(null);
      await load();
    } catch (e) {
      setModalError(errText(e, '设置失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function openDelete() {
    setModal('delete');
    setDeletePreview(null);
    setModalError(null);
    try {
      const preview = await api.getTopicDeletePreview(topicId);
      setDeletePreview(preview);
    } catch (e) {
      setModalError(errText(e, '删除预览加载失败。'));
    }
  }

  async function confirmDelete() {
    setBusy(true);
    setModalError(null);
    try {
      await api.deleteTopic(topicId);
      setModal(null);
      navigate('/topics');
    } catch (e) {
      setModalError(errText(e, '删除失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  const next = topic?.nextAttempt ?? null;

  return (
    <V2Shell
      leftTitle="主题里的记录"
      leftCount={members.length}
      left={
        <>
          {loading && (
            <p className="v2-state">
              <Spinner />
            </p>
          )}
          {!loading && members.length === 0 && <p className="v2-state">还没有记录。用右栏「收一条记录」把围绕这个问题的记录放进来。</p>}
          {members.map((m, i) => (
            <div key={m.captureId} className="v2-leftRow" style={{ '--i': i } as React.CSSProperties}>
              <Link
                className="v2-leftItem"
                to={topicAwareHref(
                  m.type === 'experience' && m.experienceId
                    ? '/experience/' + m.experienceId
                    : '/capture/' + m.captureId,
                  currentTopicNav
                )}
              >
                <span className="v2-leftTitle">{m.title}</span>
                <span className="v2-leftMeta">
                  {m.type === 'experience' ? '经验' : '念头'}
                  {m.archived ? ' · 已归档' : ''}
                  {m.needsRevision ? ' · 待核对' : ''}
                </span>
              </Link>
              <button type="button" className="v2-miniBtn" onClick={() => void removeMember(m.captureId)} disabled={busy}>
                移出
              </button>
            </div>
          ))}
        </>
      }
      rightTitle="这个主题"
      right={
        <>
          <div>
            <h3 className="v2-groupTitle">操作</h3>
            <div className="v2-sideActions">
              <Link
                className="v2-sideAction"
                to={`/?mode=discuss&topicId=${encodeURIComponent(topicId)}`}
                data-testid="topic-side-continue-discuss"
              >
                <span>进入 AI 对话继续讨论 →</span>
              </Link>
              <button type="button" className="v2-sideAction" onClick={() => setAiPlanOpen(true)} data-testid="topic-ai-plan-open">
                <span>+ 与 AI 共同规划</span>
              </button>
              <button
                type="button"
                className="v2-sideAction"
                onClick={() => {
                  setActiveDraft(null);
                  setManualPlanOpen(true);
                }}
              >
                <span>+ 手动新建计划</span>
              </button>
              <button type="button" className="v2-sideAction" onClick={() => void openMembers()}>
                <span>+ 收一条记录</span>
              </button>
              <button
                type="button"
                className="v2-sideAction"
                onClick={() => {
                  setModal('next');
                  setModalError(null);
                }}
              >
                <span>固定下次继续</span>
              </button>
              <button
                type="button"
                className="v2-sideAction"
                onClick={() => {
                  setExportNotice(null);
                  setExportOpen(true);
                }}
                disabled={!topic}
                data-testid="topic-export-open"
              >
                <span>导出 Markdown（ZIP）</span>
              </button>
              <Link
                className="v2-sideAction"
                to={
                  topic
                    ? `/graph?topic=${encodeURIComponent(topic.id)}&fromTopic=${encodeURIComponent(topic.id)}&returnTo=${encodeURIComponent(`/topics/${topic.id}`)}`
                    : '/graph'
                }
              >
                <span>在知识网络中查看 →</span>
              </Link>
              <button type="button" className="v2-sideAction" onClick={() => void toggleArchive()} disabled={busy}>
                <span>{topic?.archivedAt ? '恢复主题' : '归档主题'}</span>
              </button>
              <button type="button" className="v2-sideAction danger" onClick={() => void openDelete()} disabled={busy}>
                <span>删除主题…</span>
              </button>
            </div>
          </div>
          <div>
            <h3 className="v2-groupTitle">说明</h3>
            <p className="v2-groupNote">成员只是「属于这个主题」，不代表它们互相支持或相似，也不会增加图谱连线。</p>
          </div>
        </>
      }
      statusLeft={
        topic
          ? `${members.length} 条记录 · ${plans.length} 份计划 · ${attempts.length} 次尝试${topic.lastAttemptAt ? ' · 上次 ' + dayLabel(topic.lastAttemptAt, tz, todayDateKey(tz)) : ''}`
          : '加载中'
      }
      statusRight={<span>{topic?.archivedAt ? '已归档' : '进行中'}</span>}
    >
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

      {topic && (
        <>
          <ReturnBar returnTo={returnTo} />
          <div className="v2-captureHead">
            {!editing ? (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <p className="v2-captureText" style={{ margin: 0 }}>{topic.name}</p>
                  {topic.category && <Pill kind="idle">{topic.category}</Pill>}
                </div>
                {topic.exploringQuestion && <p className="v2-captureSub">在探索：{topic.exploringQuestion}</p>}
                {topic.description && <p className="v2-captureSub" style={{ opacity: 0.85 }}>{topic.description}</p>}
                <div className="v2-captureActions">
                  <Link
                    className="v2-ghostLink"
                    style={{ fontWeight: 500, color: 'var(--ink)' }}
                    data-testid="topic-continue-ai-chat"
                    to={`/?mode=discuss&topicId=${encodeURIComponent(topic.id)}`}
                  >
                    进入 AI 对话继续讨论 →
                  </Link>
                  <Button variant="primary" onClick={() => setAiPlanOpen(true)} data-testid="topic-head-ai-plan">
                    与 AI 共同规划
                  </Button>
                  <Button onClick={() => setEditing(true)}>改标题 / 问题</Button>
                  <Link
                    className="v2-ghostLink"
                    data-testid="topic-ask-link"
                    to={topicAwareHref(
                      `/ask?topic=${encodeURIComponent(topic.id)}&q=${encodeURIComponent(
                        topic.exploringQuestion || topic.name
                      )}`,
                      currentTopicNav
                    )}
                  >
                    就这个主题提问 →
                  </Link>
                </div>
                {exportNotice && (
                  <p className="v2-state" style={{ paddingLeft: 0, color: 'var(--st-done)' }} role="status">
                    {exportNotice}
                  </p>
                )}
                {planNotice && (
                  <p className="v2-state" style={{ paddingLeft: 0, color: 'var(--ink-2)' }} role="status">
                    {planNotice}
                  </p>
                )}
              </>
            ) : (
              <>
                <div className="v2-form" style={{ width: '100%', padding: 0, marginBottom: 'var(--sp-3)' }}>
                  <div className="v2-field">
                    <span className="v2-fieldLabel">标题</span>
                    <input
                      className="v2-input"
                      style={{ maxWidth: 'none', width: '100%' }}
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      maxLength={120}
                      aria-label="主题标题"
                    />
                  </div>
                  <div className="v2-field">
                    <span className="v2-fieldLabel">分类（可选，例如学习、项目、生活、兴趣）</span>
                    <input
                      className="v2-input"
                      style={{ maxWidth: 'none', width: '100%' }}
                      value={categoryDraft}
                      onChange={(e) => setCategoryDraft(e.target.value)}
                      maxLength={100}
                      aria-label="主题分类"
                    />
                  </div>
                  <div className="v2-field">
                    <span className="v2-fieldLabel">在探索的问题（可留空）</span>
                    <input
                      className="v2-input"
                      style={{ maxWidth: 'none', width: '100%' }}
                      value={questionDraft}
                      onChange={(e) => setQuestionDraft(e.target.value)}
                      maxLength={200}
                      aria-label="探索问题"
                    />
                  </div>
                  <div className="v2-field">
                    <span className="v2-fieldLabel">主题简介（可留空）</span>
                    <textarea
                      className="v2-textarea"
                      rows={3}
                      value={descDraft}
                      onChange={(e) => setDescDraft(e.target.value)}
                      maxLength={1000}
                      aria-label="主题简介"
                    />
                  </div>
                </div>
                <div className="v2-captureActions">
                  <Button variant="primary" onClick={() => void saveMeta()} disabled={busy}>
                    {busy ? '保存中…' : '保存'}
                  </Button>
                  <Button
                    onClick={() => {
                      setEditing(false);
                      setNameDraft(topic.name);
                      setQuestionDraft(topic.exploringQuestion ?? '');
                      setCategoryDraft(topic.category ?? '');
                      setDescDraft(topic.description ?? '');
                      setActionError(null);
                    }}
                  >
                    取消
                  </Button>
                </div>
              </>
            )}
            {actionError && (
              <p className="v2-state" style={{ color: 'var(--st-fail)', paddingLeft: 0, paddingBottom: 0 }}>
                {actionError}
              </p>
            )}
          </div>

          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              padding: '8px var(--sp-4)',
              borderBottom: '1px solid var(--line)',
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }} role="tablist" aria-label="主题工作区分组">
              {(
                [
                  ['all', '全部视图'],
                  ['practice', `实践与成败 (${openAttempts.length + doneAttempts.length + mergedPracticeHistory.length})`],
                  ['plan', `规划与下一步 (${plans.length + drafts.length})`],
                  ['knowledge', `经验、问题与资料 (${experienceMembers.length + openQuestionItems.length + linkedResources.length})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={topicView === key}
                  className="v2-miniBtn"
                  style={
                    topicView === key
                      ? { background: 'var(--hover)', color: 'var(--ink)', borderColor: 'var(--line-2)', fontWeight: 500 }
                      : undefined
                  }
                  onClick={() => setTopicView(key)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {/* 本主题规划区：草案审阅 + 正式计划 + 手动/AI 入口 */}
          {(topicView === 'all' || topicView === 'plan') && (
          <Module
            title="主题规划"
            count={plans.length + drafts.length}
            action={
              <div style={{ display: 'flex', gap: 6 }}>
                <button
                  type="button"
                  className="v2-miniBtn"
                  onClick={() => {
                    setActiveDraft(null);
                    setManualPlanOpen((v) => !v);
                  }}
                >
                  {manualPlanOpen ? '收起表单' : '+ 手动建计划'}
                </button>
                <button
                  type="button"
                  className="v2-miniBtn"
                  onClick={() => setAiPlanOpen(true)}
                >
                  AI 共同规划
                </button>
              </div>
            }
          >
            {activeDraft && (
              <div style={{ padding: 'var(--sp-3) var(--sp-4)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                  <span className="v2-muted" style={{ fontSize: 12 }}>
                    正在审阅本主题的 AI 规划草案
                  </span>
                  <button type="button" className="v2-miniBtn" onClick={() => setActiveDraft(null)}>
                    收起草案
                  </button>
                </div>
                <PlanDraftEditor
                  mode="draft"
                  draft={activeDraft}
                  initialContent={activeDraft.content}
                  busy={busy}
                  error={actionError}
                  onSaveDraft={handleSaveTopicDraft}
                  onDeferDraft={handleDeferTopicDraft}
                  onRejectDraft={handleRejectTopicDraft}
                  onContinueDiscuss={() => setAiPlanOpen(true)}
                  onProceedConfirm={(acceptedContent, excludedCount) =>
                    setConfirmPlanState({
                      draft: activeDraft,
                      content: acceptedContent,
                      excludedCount,
                    })
                  }
                />
              </div>
            )}

            {manualPlanOpen && !activeDraft && (
              <div style={{ padding: 'var(--sp-3) var(--sp-4)' }}>
                <PlanDraftEditor
                  mode="manual"
                  initialContent={EMPTY_TOPIC_PLAN}
                  initialTopicId={topic.id}
                  busy={busy}
                  error={actionError}
                  onSubmitPlan={(content) =>
                    setConfirmPlanState({
                      draft: null,
                      content,
                      excludedCount: 0,
                    })
                  }
                  onCancel={() => setManualPlanOpen(false)}
                />
              </div>
            )}

            {!activeDraft && !manualPlanOpen && drafts.length === 0 && plans.length === 0 && (
              <p className="v2-state">
                这个主题还没有规划。可以点「AI 共同规划」生成可编辑草案，或直接「+ 手动建计划」。
              </p>
            )}

            {drafts.map((d, i) => (
              <Row
                key={d.id}
                index={i}
                time={dayLabel(d.updatedAt, tz, todayDateKey(tz))}
                title={d.content.title}
                sub={`草案 · ${d.content.steps.length} 步 · ${PLAN_DRAFT_STATUS_LABEL[d.status]}`}
                side={
                  <button
                    type="button"
                    className="v2-miniBtn"
                    onClick={() => {
                      setManualPlanOpen(false);
                      setActiveDraft(d);
                    }}
                  >
                    {activeDraft?.id === d.id ? '编辑中' : '审阅草案'}
                  </button>
                }
              />
            ))}

            {plans.map((p, i) => (
              <Row
                key={p.id}
                index={drafts.length + i}
                time={dayLabel(p.updatedAt, tz, todayDateKey(tz))}
                to={`/plans/${p.id}`}
                title={p.content.title}
                sub={`${p.content.steps.length} 步 · v${p.revision}`}
                side={<Pill kind={planStatusKind(p.status)}>{PLAN_STATUS_LABEL[p.status]}</Pill>}
              />
            ))}
          </Module>
          )}

          {(topicView === 'all' || topicView === 'plan') && (
          <Module title="下一步" count={next ? 1 : 0}>
            {!next && (
              <p className="v2-state">
                还没有固定下一步。{topic.nextAttemptClearedReason ? `上一次被自动清除了（${topic.nextAttemptClearedReason}）。` : ''}
              </p>
            )}
            {next && (
              <Row
                index={0}
                time="固定"
                to={topicAwareHref('/attempt/' + next.id, currentTopicNav)}
                title={next.step}
                sub={next.resultText ? next.resultText.slice(0, 56) : '结果待记录'}
                side={<Pill kind={attemptStatus(next).kind}>{attemptStatus(next).label}</Pill>}
              />
            )}
            <div className="v2-captureActions" style={{ padding: 'var(--sp-2) var(--sp-4) var(--sp-3)' }}>
              <Button
                onClick={() => {
                  setModal('next');
                  setModalError(null);
                }}
              >
                换一个 / 取消固定
              </Button>
            </div>
          </Module>
          )}

          {(topicView === 'all' || topicView === 'practice') && (
          <Module title="进行中的尝试" count={openAttempts.length}>
            {openAttempts.length === 0 && <p className="v2-state">主题成员下没有进行中的尝试。</p>}
            {openAttempts.map((a, i) => (
              <Row
                key={a.id}
                index={i}
                time={dayLabel(a.updatedAt, tz, todayDateKey(tz))}
                to={topicAwareHref('/attempt/' + a.id, currentTopicNav)}
                title={a.step}
                sub={a.captureText ? '来自「' + a.captureText.slice(0, 18) + '」' : undefined}
                side={<Pill kind={attemptStatus(a).kind}>{attemptStatus(a).label}</Pill>}
              />
            ))}
          </Module>
          )}

          {(topicView === 'all' || topicView === 'practice') && (
          <Module title="有结果的尝试" count={doneAttempts.length + mergedPracticeHistory.length} defaultOpen={doneAttempts.length + mergedPracticeHistory.length > 0}>
            {doneAttempts.length === 0 && mergedPracticeHistory.length === 0 && (
              <p className="v2-state">还没有记录结果的实践。在首页「记录实践」关联此主题，或推进计划步骤即可自然沉淀。</p>
            )}
            {mergedPracticeHistory.map((p, i) => (
              <Row
                key={p.id}
                index={i}
                time={dayLabel(p.updatedAt, tz, todayDateKey(tz))}
                to={topicAwareHref('/attempt/' + p.id, currentTopicNav)}
                title={p.resultText || p.step}
                sub={`实践：${p.step.slice(0, 36)}`}
                side={<Pill kind="done">已记录实践</Pill>}
              />
            ))}
            {doneAttempts.map((a, i) => (
              <Row
                key={a.id}
                index={mergedPracticeHistory.length + i}
                time={a.observedAt ? dayLabel(a.observedAt, tz, todayDateKey(tz)) : '—'}
                to={topicAwareHref('/attempt/' + a.id, currentTopicNav)}
                title={a.resultText || a.step}
                sub={'尝试：' + a.step.slice(0, 36)}
                side={<Pill kind={attemptStatus(a).kind}>{attemptStatus(a).label}</Pill>}
              />
            ))}
          </Module>
          )}

          {(topicView === 'all' || topicView === 'knowledge') && (
          <Module title="已沉淀经验" count={experienceMembers.length} defaultOpen={experienceMembers.length > 0}>
            {experienceMembers.length === 0 ? (
              <p className="v2-state">还没有归入本主题的经验笔记。可从实践详情整理经验，或用右栏「+ 收一条记录」归入。</p>
            ) : (
              experienceMembers.map((m, i) => (
                <Row
                  key={m.captureId}
                  index={i}
                  time={dayLabel(m.updatedAt ?? m.createdAt, tz, todayDateKey(tz))}
                  to={topicAwareHref('/experience/' + (m.experienceId ?? m.captureId), currentTopicNav)}
                  title={m.title}
                  sub={m.summary ? m.summary.slice(0, 56) : undefined}
                  side={<Pill kind={m.needsRevision ? 'partial' : 'done'}>{m.needsRevision ? '待核对' : '经验'}</Pill>}
                />
              ))
            )}
          </Module>
          )}

          {(topicView === 'all' || topicView === 'knowledge') && (
          <Module title="尚未解决的问题" count={openQuestionItems.length} defaultOpen={openQuestionItems.length > 0}>
            {openQuestionItems.length === 0 ? (
              <p className="v2-state">当前没有挂起的未解问题。</p>
            ) : (
              openQuestionItems.map((item, i) => (
                <Row
                  key={item.id}
                  index={i}
                  time={dayLabel(item.updatedAt, tz, todayDateKey(tz))}
                  to={topicAwareHref('/attempt/' + item.id, currentTopicNav)}
                  title={item.question}
                  sub={`${item.kind} · 来自「${item.step.slice(0, 28)}」`}
                  side={<Pill kind="partial">待探索</Pill>}
                />
              ))
            )}
          </Module>
          )}

          {(topicView === 'all' || topicView === 'knowledge') && (
          <Module
            title="参考资料"
            count={linkedResources.length}
            defaultOpen={true}
            action={
              <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                {availableResourcesToLink.length > 0 && (
                  <select
                    className="v2-input"
                    style={{ fontSize: 12, padding: '2px 22px 2px 7px', maxWidth: 180 }}
                    value=""
                    aria-label="关联已有外部资料"
                    data-testid="topic-link-existing-resource-select"
                    onChange={(e) => {
                      if (e.target.value) void linkExistingResource(e.target.value);
                    }}
                  >
                    <option value="">+ 关联已有资料…</option>
                    {availableResourcesToLink.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.title}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className="v2-miniBtn"
                  onClick={() => setImportResourceOpen((v) => !v)}
                  data-testid="topic-toggle-import-resource-btn"
                >
                  {importResourceOpen ? '收起导入' : '+ 收藏新资料'}
                </button>
              </div>
            }
          >
            {importResourceOpen && (
              <div style={{ padding: 'var(--sp-3) var(--sp-4)' }}>
                <ResourceQuickImportPanel
                  compact
                  defaultTopicId={topic.id}
                  onClose={() => setImportResourceOpen(false)}
                  onImported={({ resource }) => {
                    setImportResourceOpen(false);
                    setPlanNotice(`已收藏并关联资料《${resource.title}》。`);
                    void load();
                  }}
                />
              </div>
            )}

            {linkedResources.length === 0 && !importResourceOpen ? (
              <p className="v2-state" data-testid="topic-resources-empty">
                尚未关联外部参考资料。你可以把相关的 PDF 手册、网页文章或论文摘录关联到这里，随时带入主题对话。
              </p>
            ) : (
              linkedResources.map(({ relationId, revision, resource: res }, i) => (
                <Row
                  key={res.id}
                  index={i}
                  time={dayLabel(res.updatedAt, tz, todayDateKey(tz))}
                  to={`/resource/${encodeURIComponent(res.id)}`}
                  title={res.title}
                  sub={`${RESOURCE_TYPE_LABEL[res.resourceType]} · ${
                    res.extractionStatus === 'completed'
                      ? `${res.charCount} 字可检索原文`
                      : '仅保存链接 / 无文字层'
                  }`}
                  side={
                    <div style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                      {res.extractionStatus === 'completed' && (
                        <Link
                          to={`/?mode=discuss&topicId=${encodeURIComponent(
                            topic.id
                          )}&resourceId=${encodeURIComponent(res.id)}`}
                          className="v2-miniBtn"
                          style={{ textDecoration: 'none' }}
                          onClick={(e) => e.stopPropagation()}
                          data-testid={`topic-resource-chat-${res.id}`}
                        >
                          带入对话
                        </Link>
                      )}
                      <button
                        type="button"
                        className="v2-miniBtn"
                        onClick={(e) => {
                          e.preventDefault();
                          e.stopPropagation();
                          void unlinkResourceFromTopic(relationId, revision);
                        }}
                        data-testid={`topic-resource-unlink-${res.id}`}
                      >
                        移除关联
                      </button>
                    </div>
                  }
                />
              ))
            )}
          </Module>
          )}
        </>
      )}

      {/* 收一条记录 */}
      <Modal
        open={modal === 'members'}
        title="收一条记录到这个主题"
        onClose={() => setModal(null)}
        width={560}
        footer={
          <>
            <Button onClick={() => setModal(null)}>取消</Button>
            <Button variant="primary" onClick={() => void confirmMembers()} disabled={busy || picked.length === 0}>
              加入{picked.length > 0 ? ` ${picked.length} 条` : ''}
            </Button>
          </>
        }
      >
        <input
          className="v2-input"
          style={{ maxWidth: 'none', width: '100%' }}
          value={candQuery}
          onChange={(e) => void searchCandidates(e.target.value)}
          placeholder="搜记录标题或正文"
          aria-label="搜索候选记录"
        />
        {modalError && (
          <p className="v2-groupNote" style={{ color: 'var(--st-fail)' }}>
            {modalError}
          </p>
        )}
        {candidates.length === 0 && <p className="v2-groupNote">没有可加入的记录（可能都已经在这个主题里）。</p>}
        {candidates.map((c) => (
          <label key={c.captureId} className="v2-check">
            <input
              type="checkbox"
              checked={picked.includes(c.captureId)}
              onChange={(e) =>
                setPicked((prev) => (e.target.checked ? [...prev, c.captureId] : prev.filter((x) => x !== c.captureId)))
              }
            />
            <span>{c.title}</span>
            <span className="v2-hint">{c.type === 'experience' ? '经验' : '念头'}</span>
          </label>
        ))}
      </Modal>

      {/* 固定下次继续 */}
      <Modal
        open={modal === 'next'}
        title="固定下次继续的尝试"
        onClose={() => setModal(null)}
        width={560}
      >
        {modalError && (
          <p className="v2-groupNote" style={{ color: 'var(--st-fail)' }}>
            {modalError}
          </p>
        )}
        <p className="v2-groupNote">固定的尝试会显示在主题顶部和首页；它被取消或删除时会自动清空。</p>
        <Button onClick={() => void setNext(null)} disabled={busy || !next}>
          取消固定
        </Button>
        {selectableAttempts.length === 0 && <p className="v2-groupNote">这个主题下还没有可选的尝试。</p>}
        {selectableAttempts.map((a) => (
          <div key={a.id} className="v2-candRow">
            <span className="v2-candText">
              {a.step}
              <span className="v2-hint"> · {attemptStatus(a).label}</span>
            </span>
            <Button onClick={() => void setNext(a.id)} disabled={busy || next?.id === a.id}>
              {next?.id === a.id ? '已固定' : '固定'}
            </Button>
          </div>
        ))}
      </Modal>

      {/* 删除主题 */}
      <Modal
        open={modal === 'delete'}
        title="删除这个主题？"
        onClose={() => setModal(null)}
        footer={
          <>
            <Button onClick={() => setModal(null)}>取消</Button>
            <HoldConfirm label={busy ? '删除中…' : '按住确认删除'} onConfirm={() => void confirmDelete()} disabled={busy} />
          </>
        }
      >
        {modalError && (
          <p className="v2-groupNote" style={{ color: 'var(--st-fail)' }}>
            {modalError}
          </p>
        )}
        <p>删除主题只删除这层归类，里面的记录和尝试都会保留。</p>
        <ul className="v2-conflictList">
          <li>成员记录 {deletePreview?.memberCount ?? '…'} 条</li>
          <li>念头 {deletePreview?.thoughtCount ?? '…'} 条</li>
          <li>经验 {deletePreview?.experienceCount ?? '…'} 份</li>
          <li>这些成员的尝试 {deletePreview?.attemptCount ?? '…'} 次</li>
        </ul>
      </Modal>

      {exportOpen && topic && (
        <TopicExportPanel
          topicId={topic.id}
          topicName={topic.name}
          onClose={() => setExportOpen(false)}
          onDownloaded={(msg) => setExportNotice(msg)}
        />
      )}

      {topic && (
        <PlanDraftGeneratorModal
          open={aiPlanOpen}
          onClose={() => setAiPlanOpen(false)}
          topicId={topic.id}
          topicName={topic.name}
          defaultPrompt={topic.exploringQuestion ? `围绕「${topic.name}」（${topic.exploringQuestion}）制定一份可执行计划` : ''}
          onDraftGenerated={(draft) => {
            setAiPlanOpen(false);
            setManualPlanOpen(false);
            setDrafts((prev) => [draft, ...prev.filter((d) => d.id !== draft.id)]);
            setActiveDraft(draft);
          }}
          onSwitchManual={() => {
            setActiveDraft(null);
            setManualPlanOpen(true);
          }}
        />
      )}

      {confirmPlanState && topic && (
        <PlanConfirmSheet
          open
          onClose={() => setConfirmPlanState(null)}
          draft={confirmPlanState.draft}
          content={confirmPlanState.content}
          excludedCount={confirmPlanState.excludedCount}
          topicId={topic.id}
          topicName={topic.name}
          onCompleted={(plan, scheduledCount) => {
            const confirmedDraftId = confirmPlanState.draft?.id ?? null;
            setConfirmPlanState(null);
            setActiveDraft(null);
            setManualPlanOpen(false);
            setPlans((prev) => [plan, ...prev.filter((p) => p.id !== plan.id)]);
            if (confirmedDraftId) {
              setDrafts((prev) => prev.filter((d) => d.id !== confirmedDraftId));
            }
            setPlanNotice(
              scheduledCount > 0
                ? `已创建正式计划《${plan.content.title}》并排入 ${scheduledCount} 条日程。`
                : `已创建正式计划《${plan.content.title}》。`
            );
            void load();
          }}
        />
      )}
    </V2Shell>
  );
}
