// 拾念 V2 · 主题空间列表（支持搜索、进行中/已归档切换、带探索问题新建）
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../api';
import type { Topic } from '../types';
import V2Shell from './V2Shell';
import Module from './ui/Module';
import Row from './ui/Row';
import Pill from './ui/Pill';
import Spinner from './ui/Spinner';
import Button from './ui/Button';
import GhostChip from './ui/GhostChip';
import Segment from './ui/Segment';
import { dayLabel } from './format';
import { todayDateKey, useDisplayTimezone } from '../scheduleTime';
import './shared.css';

function errText(e: unknown, fallback: string) {
  const anyErr = e as { status?: number; body?: { message?: string }; message?: string };
  if (anyErr?.body?.message) return anyErr.body.message;
  if (anyErr?.status === 0 || anyErr?.message === 'Failed to fetch') {
    return '网络连接失败，请检查网络或服务是否在运行，然后重试。';
  }
  return fallback;
}

const newOpId = () => 'v2-topic-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);

export default function TopicsV2Page() {
  const [timezone] = useDisplayTimezone();
  const [topics, setTopics] = useState<Topic[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [archiveMode, setArchiveMode] = useState<'exclude' | 'only'>('exclude');
  const [filterQ, setFilterQ] = useState('');

  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [question, setQuestion] = useState('');
  const [busy, setBusy] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listTopics({ limit: 50, archived: archiveMode });
      setTopics(res.topics ?? []);
    } catch (e) {
      setError(errText(e, '主题加载失败，请重试。'));
    } finally {
      setLoading(false);
    }
  }, [archiveMode]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submitCreate() {
    const title = name.trim();
    if (!title || busy) return;
    setBusy(true);
    setCreateError(null);
    try {
      await api.createTopic({
        name: title,
        exploringQuestion: question.trim() || null,
        operationId: newOpId(),
      });
      setName('');
      setQuestion('');
      setCreating(false);
      if (archiveMode !== 'exclude') setArchiveMode('exclude');
      else await load();
    } catch (e) {
      setCreateError(errText(e, '新建主题失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  const visibleTopics = useMemo(() => {
    const q = filterQ.trim().toLowerCase();
    if (!q) return topics;
    return topics.filter((t) =>
      `${t.name} ${t.exploringQuestion ?? ''} ${t.continueNote ?? ''} ${t.category ?? ''}`
        .toLowerCase()
        .includes(q)
    );
  }, [filterQ, topics]);

  const members = topics.reduce((n, t) => n + (t.memberCount ?? 0), 0);
  const withQuestion = topics.filter((t) => (t.exploringQuestion ?? '').trim()).length;

  return (
    <V2Shell
      rightTitle="主题概览"
      right={
        <>
          <div>
            <h3 className="v2-groupTitle">当前视图</h3>
            <div className="v2-groupItem">
              {archiveMode === 'exclude' ? '探索中主题' : '已归档主题'}
              <span>{topics.length}</span>
            </div>
            <div className="v2-groupItem">
              关联记录总数
              <span>{members}</span>
            </div>
            <div className="v2-groupItem">
              写有探索问题
              <span>{withQuestion}</span>
            </div>
          </div>
          <div>
            <h3 className="v2-groupTitle">自由探索原则</h3>
            <p className="v2-groupNote">
              主题是一组稳定 ID 的集合，不复制正文，也不强求把每个念头转成任务。你可以随时归档或重新拾起一个兴趣主题。
            </p>
          </div>
        </>
      }
      statusLeft={`主题 ${topics.length} · 关联记录 ${members}`}
      statusRight={<span>本地库</span>}
    >
      <Module
        title={archiveMode === 'exclude' ? '我的主题' : '已归档的主题'}
        count={visibleTopics.length}
        action={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Segment
              ariaLabel="主题归档筛选"
              items={[
                { value: 'exclude' as const, label: '探索中' },
                { value: 'only' as const, label: '已归档' },
              ]}
              value={archiveMode}
              onChange={setArchiveMode}
            />
            {!creating && <GhostChip onClick={() => setCreating(true)}>新建主题</GhostChip>}
          </div>
        }
      >
        <div style={{ padding: 'var(--sp-2) var(--sp-4)', borderBottom: '1px solid var(--line)' }}>
          <input
            className="v2-input"
            style={{ maxWidth: 360, width: '100%' }}
            value={filterQ}
            onChange={(e) => setFilterQ(e.target.value)}
            placeholder="筛选主题名称、探索问题或分类…"
            aria-label="筛选主题"
          />
        </div>

        {creating && (
          <div className="v2-writer">
            <input
              className="v2-input"
              style={{ maxWidth: 'none', width: '100%' }}
              value={name}
              placeholder="主题名，例如：Local-first 个人知识系统思考"
              aria-label="新主题名称"
              maxLength={120}
              autoFocus
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                const composing = e.nativeEvent.isComposing || e.keyCode === 229;
                if (e.key === 'Enter' && !composing) void submitCreate();
              }}
            />
            <input
              className="v2-input"
              style={{ maxWidth: 'none', width: '100%', marginTop: 8 }}
              value={question}
              placeholder="可选：写下你此刻想探索的问题（不需要立刻定死目标）"
              aria-label="探索问题"
              maxLength={300}
              onChange={(e) => setQuestion(e.target.value)}
            />
            {createError && (
              <p className="v2-state" style={{ color: 'var(--st-fail)' }}>
                {createError}
              </p>
            )}
            <div className="v2-captureActions" style={{ marginTop: 'var(--sp-3)' }}>
              <Button variant="primary" onClick={() => void submitCreate()} disabled={busy || !name.trim()}>
                {busy ? '创建中…' : '创建主题'}
              </Button>
              <Button
                onClick={() => {
                  setCreating(false);
                  setName('');
                  setQuestion('');
                  setCreateError(null);
                }}
              >
                取消
              </Button>
            </div>
          </div>
        )}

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
        {!loading && !error && visibleTopics.length === 0 && !creating && (
          <p className="v2-state">
            {filterQ.trim()
              ? '没有符合筛选条件的主题。'
              : archiveMode === 'only'
                ? '还没有已归档的主题。'
                : '还没有主题。主题用来把围绕同一个问题的一组记录收在一起——点右上角「新建主题」开始。'}
          </p>
        )}
        {visibleTopics.map((t, i) => (
          <Row
            key={t.id}
            index={i}
            time={t.updatedAt ? dayLabel(t.updatedAt, timezone, todayDateKey(timezone)) : '—'}
            to={'/topics/' + t.id}
            title={t.name}
            sub={t.exploringQuestion || t.continueNote || '未写探索问题'}
            side={
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                {archiveMode === 'exclude' && (
                  <Link
                    to={`/?mode=discuss&topicId=${encodeURIComponent(t.id)}`}
                    className="v2-miniBtn"
                    onClick={(e) => e.stopPropagation()}
                    data-testid={`topic-row-discuss-${t.id}`}
                  >
                    继续讨论
                  </Link>
                )}
                <Pill kind="idle">{t.memberCount} 条</Pill>
              </span>
            }
          />
        ))}
      </Module>
    </V2Shell>
  );
}
