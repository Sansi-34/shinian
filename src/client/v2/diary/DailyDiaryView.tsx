/**
 * src/client/v2/diary/DailyDiaryView.tsx
 * 模块 2：每日成长日记（GROWTH-DIARY-001 · SQLite 持久化与专用 P0-01 AI 草稿闭环）
 *  - 当日客观真实事件自然投影（只读引用，按用户时区归日）
 *  - 纯净稿纸式手写正文与独立「用户反思」区，直连 /api/diaries 持久化、确认不可变版本（v1/v2…）、乐观锁防冲突与删除
 *  - 按需直连 /api/diaries/:dateKey/ai-draft 起草当日 AI 草稿（P0-01 显式 grant + 三态来源披露），绝不擅自写情绪或覆盖正文
 *  - 来源被删除后服务端触发器与实时核验自动清洗并撤下已失效 AI 派生摘录，严禁继续展示
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import api, { ApiError } from '../../api';
import { timeInTimezone } from '../../scheduleTime';
import {
  newOperationId,
  type DiaryDraftDisclosureApi,
  type GrowthDiarySourceInput,
} from '../../types';
import { dayTimeLabel } from '../format';
import { useLongTermMemoryEnabled } from '../preferences';
import Button from '../ui/Button';
import Pill from '../ui/Pill';
import Spinner from '../ui/Spinner';
import { withReturnTo } from '../ui/ReturnBar';
import { useUnsavedWarning } from '../desktop/draftStore';
import type {
  DailyDiaryRecord,
  DailyDiaryRevisionSnapshot,
  GrowthDiarySourceRef,
  GrowthTimelineEvent,
  LiveSourceIndexEntry,
} from './contracts';
import {
  DIMENSION_LABEL,
  ENTITY_KIND_LABEL,
  formatDateHeading,
  OUTCOME_TEXT,
  shiftDateKey,
} from './diaryProjection';
import styles from '../GrowthDiaryV2Page.module.css';

interface DailyDiaryViewProps {
  dateKey: string;
  todayKey: string;
  timezone: string;
  dayEvents: GrowthTimelineEvent[];
  diary: DailyDiaryRecord | null;
  liveIndex: Map<string, LiveSourceIndexEntry>;
  previewRevision: DailyDiaryRevisionSnapshot | null;
  onExitRevisionPreview: () => void;
  onChangeDate: (nextDateKey: string) => void;
  onDiaryUpdated: (record: DailyDiaryRecord) => void;
  onDiaryDeleted: (dateKey: string) => void;
  onReloadWorkspace: () => Promise<void>;
  onOpenSourcesPanel: () => void;
  onSyncCaptureCreated?: () => void;
  aiReady?: boolean;
}

function describeDiaryApiError(err: unknown, fallback: string): string {
  if (!(err instanceof ApiError)) return fallback;
  const code = err.body?.error;
  const msg = err.body?.message;
  switch (code) {
    case 'revision_conflict':
      return '这篇日记在其他标签页或操作中已被更新，请刷新后核对最新版本再保存。';
    case 'diary_empty':
      return msg || '正文与个人反思不能同时为空。';
    case 'diary_no_day_sources':
      return msg || '这一天在本地库中还没有可依据的念头、行动、资料或计划记录，AI 不会凭空编造经历。';
    case 'ai_not_configured':
      return '尚未配置 AI 模型。你仍可纯手动书写日记，或在「设置 → AI 模型」中按需配置。';
    case 'ai_disabled':
      return '当前 AI 模型配置已停用，未发起生成请求。';
    case 'desktop_offline_remote_blocked':
      return '当前处于严格离线模式，已阻止连接远程模型；你仍可纯手动书写日记。';
    case 'network_level_not_granted':
      return '当前联网级别未授权连接外部模型，未发起任何外部请求。';
    case 'outbound_memory_denied':
    case 'outbound_grant_violation':
    case 'outbound_grant_missing':
      return '出站安全门禁已拦截本次请求（0 字节外发），请检查个人记忆授权设置后重试。';
    case 'cancelled':
      return '已中止本次 AI 草稿生成。';
    default:
      return msg || fallback;
  }
}

function buildSourceInputsFromDayEvents(
  events: GrowthTimelineEvent[],
  existingSources: readonly GrowthDiarySourceRef[]
): GrowthDiarySourceInput[] {
  const byRef = new Map<string, GrowthDiarySourceInput>();
  for (const s of existingSources) {
    if (s.sourceStatus === 'deleted') continue;
    byRef.set(s.sourceRef, {
      sourceRef: s.sourceRef,
      sourceRevision: s.sourceRevision,
      epistemicKind: s.epistemicKind,
      excerptSnapshot: s.excerptSnapshot,
      ...(s.title ? { title: s.title } : {}),
      href: s.href ?? null,
    });
  }
  for (const evt of events) {
    if (evt.entityKind === 'diary_reflection') continue;
    byRef.set(evt.sourceRef, {
      sourceRef: evt.sourceRef,
      sourceRevision: evt.sourceRevision,
      epistemicKind: evt.epistemicKind,
      excerptSnapshot: evt.factContent.slice(0, 180),
      title: evt.title,
      href: evt.href,
    });
  }
  return [...byRef.values()];
}

export default function DailyDiaryView({
  dateKey,
  todayKey,
  timezone,
  dayEvents,
  diary,
  liveIndex,
  previewRevision,
  onExitRevisionPreview,
  onChangeDate,
  onDiaryUpdated,
  onDiaryDeleted,
  onReloadWorkspace,
  onOpenSourcesPanel,
  onSyncCaptureCreated,
  aiReady,
}: DailyDiaryViewProps) {
  const heading = useMemo(() => formatDateHeading(dateKey, todayKey), [dateKey, todayKey]);
  const [longTermMemoryEnabled] = useLongTermMemoryEnabled();
  const factEvents = useMemo(
    () =>
      [...dayEvents]
        .filter((e) => e.entityKind !== 'diary_reflection')
        .sort((a, b) => a.occurredAt - b.occurredAt),
    [dayEvents]
  );

  const [editing, setEditing] = useState(false);
  const [bodyDraft, setBodyDraft] = useState('');
  const [reflectionDraft, setReflectionDraft] = useState('');
  const [revisionNote, setRevisionNote] = useState('');
  const [originDraft, setOriginDraft] = useState<'manual' | 'ai_assisted_edited'>('manual');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'ok' | 'warn' | 'error'; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshingSources, setRefreshingSources] = useState(false);

  // 按需 AI 日记草稿生成状态（直连 POST /api/diaries/:dateKey/ai-draft）
  const [aiBusy, setAiBusy] = useState(false);
  const [lastDisclosure, setLastDisclosure] = useState<DiaryDraftDisclosureApi | null>(null);
  const [syncingCapture, setSyncingCapture] = useState(false);
  const aiAbortRef = useRef<AbortController | null>(null);

  const diaryReturnTo = `/diary?view=daily&date=${encodeURIComponent(dateKey)}`;
  const hasUnsavedDiary =
    editing &&
    (bodyDraft !== (diary?.bodyMarkdown ?? '') ||
      reflectionDraft !== (diary?.userReflection ?? ''));
  useUnsavedWarning(hasUnsavedDiary);

  // 换日时清掉上一天的提示。同一天提交成功后，版本变化不能清掉刚返回的反馈。
  useEffect(() => { setNotice(null); }, [dateKey]);

  useEffect(() => {
    setBodyDraft(diary?.bodyMarkdown ?? '');
    setReflectionDraft(diary?.userReflection ?? '');
    setOriginDraft(diary?.origin === 'ai_assisted_edited' ? 'ai_assisted_edited' : 'manual');
    setRevisionNote('');
    setConfirmDelete(false);
    setLastDisclosure(null);
    setEditing(!diary || diary.status === 'user_editing');
  }, [dateKey, diary?.id, diary?.revision, diary?.status]);

  useEffect(() => {
    return () => {
      if (aiAbortRef.current) {
        aiAbortRef.current.abort();
        aiAbortRef.current = null;
      }
    };
  }, []);

  const updatedSourceCount = useMemo(
    () => (diary?.sources ?? []).filter((s) => s.sourceStatus === 'updated').length,
    [diary?.sources]
  );
  const deletedSourceCount = useMemo(
    () => (diary?.sources ?? []).filter((s) => s.sourceStatus === 'deleted').length,
    [diary?.sources]
  );

  // 暂存草稿至 SQLite（不新增正式修订版本）
  async function handleSaveDraft() {
    if (saving) return;
    if (!bodyDraft.trim() && !reflectionDraft.trim()) {
      setNotice({ tone: 'warn', text: '正文与个人反思都为空，暂不需要保存草稿。' });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const sources = buildSourceInputsFromDayEvents(factEvents, diary?.sources ?? []);
      const res = await api.saveDiaryDraft(dateKey, {
        timezone,
        bodyMarkdown: bodyDraft,
        userReflection: reflectionDraft,
        origin: originDraft,
        sources,
        ...(diary?.lockVersion !== undefined ? { expectedLockVersion: diary.lockVersion } : {}),
        operationId: newOperationId(),
      });
      onDiaryUpdated(res.diary);
      setNotice({ tone: 'ok', text: '已暂存草稿到本地数据库，确认后将生成不可变修订版本。' });
    } catch (err) {
      setNotice({ tone: 'error', text: describeDiaryApiError(err, '暂存草稿失败，请稍后重试。') });
      if (err instanceof ApiError && err.body?.error === 'revision_conflict') {
        void onReloadWorkspace();
      }
    } finally {
      setSaving(false);
    }
  }

  // 用户显式确认日记（写入 SQLite 不可变修订快照 v1, v2...）
  async function handleConfirmDiary() {
    if (saving) return;
    if (!bodyDraft.trim() && !reflectionDraft.trim()) {
      setNotice({ tone: 'warn', text: '请至少写下一些日记正文或个人反思后再确认。' });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      const sources = buildSourceInputsFromDayEvents(factEvents, diary?.sources ?? []);
      const res = await api.confirmDiary(dateKey, {
        timezone,
        bodyMarkdown: bodyDraft.trim(),
        userReflection: reflectionDraft.trim(),
        origin: originDraft,
        sources,
        note: revisionNote.trim() || null,
        ...(diary?.lockVersion !== undefined ? { expectedLockVersion: diary.lockVersion } : {}),
        operationId: newOperationId(),
      });
      onDiaryUpdated(res.diary);
      setEditing(false);
      setRevisionNote('');
      setNotice({
        tone: 'ok',
        text: `已确认保存为正式版本（v${res.diary.revision}）至本地 SQLite 数据库，历史修订可在右侧面板回溯。`,
      });
    } catch (err) {
      setNotice({ tone: 'error', text: describeDiaryApiError(err, '确认保存失败，请稍后重试。') });
      if (err instanceof ApiError && err.body?.error === 'revision_conflict') {
        void onReloadWorkspace();
      }
    } finally {
      setSaving(false);
    }
  }

  // 刷新来源版本号与摘录（绝不改写用户正文）
  async function handleRefreshSources() {
    if (!diary || refreshingSources) return;
    setRefreshingSources(true);
    setNotice(null);
    try {
      const res = await api.refreshDiarySources(dateKey);
      onDiaryUpdated(res.diary);
      setNotice({
        tone: 'ok',
        text: '已按最新原记录刷新来源版本号与摘录，你的手写正文与个人反思保持原样。',
      });
    } catch (err) {
      setNotice({ tone: 'error', text: describeDiaryApiError(err, '刷新来源状态失败，请稍后重试。') });
    } finally {
      setRefreshingSources(false);
    }
  }

  // 删除当前日期日记（只删日记表，绝不影响原始业务记录）
  async function handleDeleteDiaryClick() {
    if (!diary || saving) return;
    setSaving(true);
    setNotice(null);
    try {
      await api.deleteDiary(dateKey, diary.lockVersion);
      onDiaryDeleted(dateKey);
      setConfirmDelete(false);
      setBodyDraft('');
      setReflectionDraft('');
      setLastDisclosure(null);
      setEditing(true);
      setNotice({ tone: 'ok', text: '已删除此篇成长日记（关联的原始念头、行动与资料均原样保留）。' });
    } catch (err) {
      setNotice({ tone: 'error', text: describeDiaryApiError(err, '删除日记失败，请稍后重试。') });
    } finally {
      setSaving(false);
    }
  }

  // 按需将今日日记正文另存为一条后端权威念头（真实 POST /api/captures + 回链 syncedCaptureId）
  async function handleSyncToCapture() {
    const content = [
      `【成长日记 · ${dateKey}】`,
      diary?.bodyMarkdown?.trim() || bodyDraft.trim(),
      (diary?.userReflection?.trim() || reflectionDraft.trim())
        ? `\n个人反思：${diary?.userReflection?.trim() || reflectionDraft.trim()}`
        : '',
    ]
      .filter(Boolean)
      .join('\n');
    if (!content.trim() || syncingCapture) return;
    setSyncingCapture(true);
    setNotice(null);
    try {
      const res = await api.createCapture(content);
      if (diary) {
        const linked = await api.linkDiarySyncedCapture(dateKey, res.capture.id);
        onDiaryUpdated(linked.diary);
      }
      onSyncCaptureCreated?.();
      setNotice({
        tone: 'ok',
        text: '已作为一条真实念头写入本地权威库，可在念头库与知识大脑中长期检索。',
      });
    } catch (e) {
      const msg = e instanceof ApiError ? e.body?.message || '保存失败' : '同步为念头失败，请重试。';
      setNotice({ tone: 'error', text: msg });
    } finally {
      setSyncingCapture(false);
    }
  }

  // 按需调用专用后端接口 POST /api/diaries/:dateKey/ai-draft 生成当日 AI 草稿（P0-01 显式 grant）
  async function handleGenerateAiDraft() {
    if (aiBusy || aiReady === false) return;
    const controller = new AbortController();
    aiAbortRef.current = controller;
    setAiBusy(true);
    setNotice(null);
    try {
      const res = await api.generateDiaryAiDraft(
        dateKey,
        {
          timezone,
          useMemory: longTermMemoryEnabled,
          operationId: newOperationId(),
        },
        controller.signal
      );
      onDiaryUpdated(res.diary);
      setLastDisclosure(res.disclosure);
      const sentCount = res.disclosure.sent.length;
      const citedCount = res.disclosure.cited.length;
      const withheldCount = res.disclosure.withheld.length;
      const withheldText = withheldCount > 0 ? `，另有 ${withheldCount} 条未授权记忆已按权限扣留` : '';
      setNotice({
        tone: 'ok',
        text: `已基于当日 ${sentCount} 条真实记录生成 AI 草稿（直接引用 ${citedCount} 条${withheldText}）。草稿与你的正文严格分离，请核对后再决定是否采用。`,
      });
    } catch (err) {
      if (controller.signal.aborted) {
        setNotice({ tone: 'warn', text: '已中止本次 AI 草稿生成。' });
      } else {
        setNotice({
          tone: err instanceof ApiError && err.status === 409 ? 'warn' : 'error',
          text: describeDiaryApiError(err, '生成当日 AI 草稿失败，你仍可自由手写日记。'),
        });
      }
    } finally {
      if (aiAbortRef.current === controller) {
        aiAbortRef.current = null;
      }
      setAiBusy(false);
    }
  }

  function handleCancelAiDraft() {
    if (aiAbortRef.current) {
      aiAbortRef.current.abort();
      aiAbortRef.current = null;
    }
    setAiBusy(false);
    setNotice({ tone: 'warn', text: '已中止本次 AI 草稿生成。' });
  }

  function handleAdoptAiDraftToEditor() {
    if (!diary?.aiDraft || diary.aiDraft.invalidated) return;
    const parts: string[] = [];
    if (diary.aiDraft.summaryText.trim()) parts.push(diary.aiDraft.summaryText.trim());
    for (const b of diary.aiDraft.bullets) {
      parts.push(`- [${b.basis === 'observation' ? '观察' : 'AI 推断'}] ${b.text}`);
    }
    const drafted = parts.join('\n');
    setBodyDraft((prev) => (prev.trim() ? `${prev.trim()}\n\n${drafted}` : drafted));
    setOriginDraft('ai_assisted_edited');
    setEditing(true);
    setNotice({
      tone: 'ok',
      text: '已将 AI 草稿填入正文编辑框，请结合你的真实想法修改并点击「确认保存」。',
    });
  }

  async function handleDismissAiDraft() {
    if (!diary?.aiDraft || saving) return;
    setSaving(true);
    try {
      const res = await api.dismissDiaryAiDraft(dateKey);
      onDiaryUpdated(res.diary);
      setNotice({ tone: 'ok', text: '已忽略此份 AI 草稿，未改动你的任何手写正文与原始记录。' });
    } catch (err) {
      setNotice({ tone: 'error', text: describeDiaryApiError(err, '忽略草稿失败，请稍后重试。') });
    } finally {
      setSaving(false);
    }
  }

  // 当在右侧点击某个历史修订版本时，在顶部展示只读历史版本对照视图
  const activeBody = previewRevision ? previewRevision.bodyMarkdown : diary?.bodyMarkdown ?? '';
  const activeReflection = previewRevision
    ? previewRevision.userReflection
    : diary?.userReflection ?? '';

  return (
    <article className={styles.paperStage}>
      {/* 日期页眉与克制翻页栏 */}
      <header className={styles.dateHeader}>
        <div className={styles.dateTitleBlock}>
          <div className={styles.dateEyebrow}>
            <span>每日成长日记</span>
            {heading.relative && <span className={styles.eyebrowTag}>{heading.relative}</span>}
            {diary?.status === 'user_confirmed' && (
              <Pill kind="done">已确认 · v{diary.revision}</Pill>
            )}
            {diary?.status === 'user_editing' && <Pill kind="partial">草稿未确认</Pill>}
            {diary?.status === 'draft_generated' && <Pill kind="partial">AI 草稿待审</Pill>}
          </div>
          <h1 className={styles.serifHeading}>
            {heading.main}
            <span className={styles.weekdaySub}>{heading.weekday}</span>
          </h1>
        </div>

        <div className={styles.dateNavBar} aria-label="日期导航">
          <button
            type="button"
            className={styles.quietBtn}
            onClick={() => onChangeDate(shiftDateKey(dateKey, -1))}
          >
            ← 前一天
          </button>
          <input
            type="date"
            className={styles.datePicker}
            value={dateKey}
            aria-label="选择日期"
            onChange={(e) => {
              if (e.target.value) onChangeDate(e.target.value);
            }}
          />
          <button
            type="button"
            className={styles.quietBtn}
            onClick={() => onChangeDate(shiftDateKey(dateKey, 1))}
            disabled={dateKey >= todayKey}
          >
            后一天 →
          </button>
          {dateKey !== todayKey && (
            <button
              type="button"
              className={styles.quietBtn}
              onClick={() => onChangeDate(todayKey)}
            >
              回到今天
            </button>
          )}
        </div>
      </header>

      {/* 历史修订回看横幅 */}
      {previewRevision && (
        <div className={styles.revisionPreviewBar} role="status">
          <div>
            <strong>正在回看历史修订版本 v{previewRevision.revision}</strong>
            <span>
              {' '}
              · 确认于 {dayTimeLabel(previewRevision.confirmedAt, timezone)}
              {previewRevision.note ? ` · 备注：${previewRevision.note}` : ''}
            </span>
          </div>
          <button type="button" className={styles.textAction} onClick={onExitRevisionPreview}>
            返回当前版本
          </button>
        </div>
      )}

      {/* 来源变更 / 删除提醒条（绝不静默篡改已确认正文） */}
      {(deletedSourceCount > 0 || updatedSourceCount > 0) && (
        <div
          className={styles.sourceAlertBar}
          data-severity={deletedSourceCount > 0 ? 'deleted' : 'updated'}
          role="status"
        >
          <span>
            {deletedSourceCount > 0
              ? `本篇日记关联的 ${deletedSourceCount} 条原始来源已被删除，相关摘录已按隐私原则清洗置空；已失效的 AI 派生内容不再展示。`
              : `本篇日记引用的 ${updatedSourceCount} 条原始记录在确认后有新修订，你的历史手写正文已原样保留。`}
          </span>
          <div className={styles.inlineBtnRow}>
            {updatedSourceCount > 0 && diary && (
              <button
                type="button"
                className={styles.textAction}
                disabled={refreshingSources}
                onClick={() => void handleRefreshSources()}
              >
                {refreshingSources ? '刷新中…' : '刷新来源摘录'}
              </button>
            )}
            <button type="button" className={styles.textAction} onClick={onOpenSourcesPanel}>
              查看来源状态
            </button>
          </div>
        </div>
      )}

      {notice && (
        <div className={styles.inlineNotice} data-tone={notice.tone} role="status">
          {notice.text}
        </div>
      )}

      {/* ===================== 一、当日真实事件（客观事实投影） ===================== */}
      <section className={styles.flowSection} aria-label="当日实际事件">
        <div className={styles.sectionRuleHead}>
          <div className={styles.sectionTitleGroup}>
            <span className={`${styles.epBar} ${styles.epBarFact}`} aria-hidden="true" />
            <h2>当日实际事件</h2>
            <span className={styles.epBadgeFact}>客观事实</span>
          </div>
          <span className={styles.mutedCount}>
            {factEvents.length > 0 ? `${factEvents.length} 条真实记录` : '无自动沉淀记录'}
          </span>
        </div>

        {factEvents.length === 0 ? (
          <p className={styles.quietEmpty}>
            这一天没有自动沉淀的念头、行动或学习资料。拾念不强制每日打卡——你可以保持留白，也可以在下方安静写下想记录的任何事。
          </p>
        ) : (
          <ol className={styles.factTimeline}>
            {factEvents.map((evt) => (
              <li key={evt.eventId} className={styles.factRow}>
                <time className={styles.factTime}>{timeInTimezone(evt.occurredAt, timezone)}</time>
                <div className={styles.factBody}>
                  <div className={styles.factMeta}>
                    <span className={styles.kindTag}>{ENTITY_KIND_LABEL[evt.entityKind]}</span>
                    <span className={styles.dimTag}>{DIMENSION_LABEL[evt.dimension]}</span>
                    {evt.outcome && OUTCOME_TEXT[evt.outcome] && (
                      <span className={styles.outcomeTag} data-outcome={evt.outcome}>
                        {OUTCOME_TEXT[evt.outcome]}
                      </span>
                    )}
                    {evt.href && (
                      <Link to={withReturnTo(evt.href, diaryReturnTo)} className={styles.sourceAnchor}>
                        查看原记录 →
                      </Link>
                    )}
                  </div>
                  <p className={styles.factText}>{evt.factContent}</p>
                  {evt.detail && <p className={styles.factDetail}>{evt.detail}</p>}
                </div>
              </li>
            ))}
          </ol>
        )}
      </section>

      {/* ===================== 二、手写日记正文与用户反思 ===================== */}
      <section className={styles.flowSection} aria-label="每日手写正文与个人反思">
        <div className={styles.sectionRuleHead}>
          <div className={styles.sectionTitleGroup}>
            <span className={`${styles.epBar} ${styles.epBarFeeling}`} aria-hidden="true" />
            <h2>{previewRevision ? `日记正文（v${previewRevision.revision}）` : '日记与个人反思'}</h2>
            <span className={styles.epBadgeFeeling}>用户书写</span>
          </div>
          {!previewRevision && diary && !editing && (
            <div className={styles.inlineBtnRow}>
              <button
                type="button"
                className={styles.textAction}
                onClick={() => setEditing(true)}
              >
                编辑修订
              </button>
              <button
                type="button"
                className={styles.textAction}
                onClick={onOpenSourcesPanel}
              >
                来源与版本（{diary.revisions.length}）
              </button>
              {diary.syncedCaptureId ? (
                <Link to={withReturnTo(`/capture/${diary.syncedCaptureId}`, diaryReturnTo)} className={styles.textAction}>
                  已存为念头 →
                </Link>
              ) : (
                <button
                  type="button"
                  className={styles.textAction}
                  disabled={syncingCapture}
                  onClick={() => void handleSyncToCapture()}
                >
                  {syncingCapture ? '保存中…' : '另存为念头'}
                </button>
              )}
              {confirmDelete ? (
                <>
                  <button
                    type="button"
                    className={styles.dangerAction}
                    disabled={saving}
                    onClick={() => void handleDeleteDiaryClick()}
                  >
                    {saving ? '删除中…' : '确认删除此篇日记'}
                  </button>
                  <button
                    type="button"
                    className={styles.textAction}
                    onClick={() => setConfirmDelete(false)}
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={styles.mutedAction}
                  onClick={() => setConfirmDelete(true)}
                >
                  删除
                </button>
              )}
            </div>
          )}
        </div>

        {previewRevision || (!editing && diary) ? (
          <div className={styles.readingSheet}>
            {activeBody ? (
              <div className={styles.proseBody}>{activeBody}</div>
            ) : (
              <p className={styles.quietEmpty}>这一天没有撰写日记正文。</p>
            )}

            {activeReflection && (
              <div className={styles.reflectionBlock}>
                <div className={styles.reflectionLabel}>个人感受与反思</div>
                <div className={styles.proseBody}>{activeReflection}</div>
              </div>
            )}

            {!previewRevision && diary?.confirmedAt && (
              <p className={styles.sheetFootMeta}>
                已由用户确认（v{diary.revision} · {dayTimeLabel(diary.confirmedAt, timezone)}）
                {diary.origin === 'ai_assisted_edited' ? ' · 含经人工改写的 AI 草稿素材' : ' · 纯手动书写'}
              </p>
            )}
          </div>
        ) : (
          <div className={styles.writingSheet}>
            <label className={styles.sheetField}>
              <span className={styles.fieldLabel}>今日经历与文字整理</span>
              <textarea
                className={styles.paperTextarea}
                rows={7}
                value={bodyDraft}
                onChange={(e) => setBodyDraft(e.target.value)}
                placeholder="顺着今天的真实发生写下来即可，不必工整，也不用向谁汇报…"
              />
            </label>

            <label className={styles.sheetField}>
              <span className={styles.fieldLabel}>
                个人感受与反思
                <span className={styles.fieldHint}>仅由你本人书写，AI 永远不会自动代填情绪</span>
              </span>
              <textarea
                className={styles.reflectionTextarea}
                rows={4}
                value={reflectionDraft}
                onChange={(e) => setReflectionDraft(e.target.value)}
                placeholder="此刻的真实感受、困惑、犹疑，或一件想记住的小事…"
              />
            </label>

            {diary && diary.revision > 0 && (
              <label className={styles.sheetField}>
                <span className={styles.fieldLabel}>本次修订说明（可选）</span>
                <input
                  type="text"
                  className={styles.revisionNoteInput}
                  value={revisionNote}
                  onChange={(e) => setRevisionNote(e.target.value)}
                  placeholder="例如：补充了晚间实验后的新理解"
                  maxLength={120}
                />
              </label>
            )}

            <div className={styles.editorActions}>
              <Button variant="primary" disabled={saving} onClick={() => void handleConfirmDiary()}>
                {saving
                  ? '保存中…'
                  : diary && diary.revision > 0
                    ? `确认保存为 v${diary.revision + 1}`
                    : '确认此篇日记'}
              </Button>
              <Button disabled={saving} onClick={() => void handleSaveDraft()}>
                {saving ? '暂存中…' : '暂存草稿'}
              </Button>
              {diary && diary.status === 'user_confirmed' && (
                <Button
                  onClick={() => {
                    setBodyDraft(diary.bodyMarkdown);
                    setReflectionDraft(diary.userReflection);
                    setEditing(false);
                  }}
                >
                  取消编辑
                </Button>
              )}
              {diary && !confirmDelete && (
                <button
                  type="button"
                  className={styles.mutedAction}
                  style={{ marginLeft: 'auto' }}
                  onClick={() => setConfirmDelete(true)}
                >
                  删除此篇日记
                </button>
              )}
              {diary && confirmDelete && (
                <div className={styles.inlineBtnRow} style={{ marginLeft: 'auto' }}>
                  <span className={styles.fieldHint}>只删日记，不影响原始记录</span>
                  <button
                    type="button"
                    className={styles.dangerAction}
                    disabled={saving}
                    onClick={() => void handleDeleteDiaryClick()}
                  >
                    {saving ? '删除中…' : '确认删除'}
                  </button>
                  <button
                    type="button"
                    className={styles.textAction}
                    onClick={() => setConfirmDelete(false)}
                  >
                    取消
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* ===================== 三、按需 AI 日记草稿区（强制明确标注与删除清洗） ===================== */}
      <section className={styles.aiDraftSection} aria-label="按需 AI 日记草稿">
        <div className={styles.sectionRuleHead}>
          <div className={styles.sectionTitleGroup}>
            <span className={`${styles.epBar} ${styles.epBarAi}`} aria-hidden="true" />
            <h2>AI 辅助草稿</h2>
            <span className={styles.epBadgeAi}>AI 草稿 · 可选</span>
          </div>
          <div className={styles.inlineBtnRow}>
            {aiBusy ? (
              <button type="button" className={styles.textAction} onClick={() => void handleCancelAiDraft()}>
                取消生成
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className={styles.quietBtn}
                  disabled={factEvents.length === 0 || aiReady === false}
                  onClick={() => void handleGenerateAiDraft()}
                  title={
                    aiReady === false
                      ? '尚未配置或启用 AI 模型，或当前处于离线模式'
                      : factEvents.length === 0
                        ? '当天没有真实记录，AI 不会凭空起草'
                        : '基于当天真实记录按需生成可溯源草稿'
                  }
                >
                  {diary?.aiDraft && !diary.aiDraft.dismissed ? '重新起草 AI 草稿' : '基于当日记录起草 AI 草稿'}
                </button>
                {aiReady === false && (
                  <span className={styles.mutedCount}>
                    未配置 AI · <Link to="/settings?section=ai" className={styles.textAction}>去设置</Link>
                  </span>
                )}
              </>
            )}
          </div>
        </div>

        {aiBusy && (
          <div className={styles.loadingInline}>
            <Spinner />
            <span>正在依据当日真实记录起草（不会自动改写你的正文）…</span>
          </div>
        )}

        {!aiBusy && diary?.aiDraft?.invalidated && (
          <div className={styles.invalidatedBox} role="alert">
            <strong>AI 派生草稿已失效并撤下</strong>
            <p>
              {diary.aiDraft.invalidReason ||
                '所依据的原始记录已被删除，已失效的 AI 派生摘录不再展示。'}
            </p>
          </div>
        )}

        {!aiBusy &&
          diary?.aiDraft &&
          !diary.aiDraft.invalidated &&
          !diary.aiDraft.dismissed && (
            <div className={styles.aiDraftBody}>
              <div className={styles.aiDraftMeta}>
                <span>
                  明确标注：以下内容为 <strong>AI 基于 {diary.aiDraft.sourceRefs.length} 条真实来源生成的草稿</strong>
                  （{diary.aiDraft.modelLabel} · {dayTimeLabel(diary.aiDraft.generatedAt, timezone)}），未经你编辑确认前不属于正式日记。
                  {lastDisclosure && (
                    <>
                      {' '}· 实际发送 {lastDisclosure.sent.length} 条、直接引用 {lastDisclosure.cited.length} 条
                      {lastDisclosure.withheld.length > 0 ? `、扣留 ${lastDisclosure.withheld.length} 条未授权记忆` : ''}
                      {lastDisclosure.dropped.length > 0 ? `、预算裁剪 ${lastDisclosure.dropped.length} 条` : ''}
                    </>
                  )}
                </span>
              </div>

              {diary.aiDraft.summaryText && (
                <p className={styles.aiDraftOverview}>{diary.aiDraft.summaryText}</p>
              )}

              {diary.aiDraft.bullets.length > 0 && (
                <ul className={styles.aiBulletList}>
                  {diary.aiDraft.bullets.map((b, idx) => (
                    <li key={idx}>
                      <span className={styles.aiBasisTag} data-basis={b.basis}>
                        {b.basis === 'observation' ? '来源观察' : 'AI 推断'}
                      </span>
                      <span>{b.text}</span>
                    </li>
                  ))}
                </ul>
              )}

              {diary.aiDraft.uncertainties.length > 0 && (
                <div className={styles.aiUncertaintyBox}>
                  <span>记录不足或待你亲自判断：</span>
                  {diary.aiDraft.uncertainties.join('；')}
                </div>
              )}

              <div className={styles.aiDraftActions}>
                <Button onClick={handleAdoptAiDraftToEditor}>载入正文并由我修改</Button>
                <button
                  type="button"
                  className={styles.mutedAction}
                  disabled={saving}
                  onClick={() => void handleDismissAiDraft()}
                >
                  忽略此草稿
                </button>
                {diary.aiDraft.reviewId && (
                  <Link to={`/review/${diary.aiDraft.reviewId}`} className={styles.sourceAnchor}>
                    查看完整回顾来源 →
                  </Link>
                )}
              </div>
            </div>
          )}

        {!aiBusy && (!diary?.aiDraft || diary.aiDraft.dismissed) && (
          <p className={styles.quietEmpty}>
            默认不自动生成 AI 草稿。你可以只浏览当日真实事件或完全手写；需要整理线索时，再手动点击右上角起草。
          </p>
        )}
      </section>

      <footer className={styles.honestFoot}>
        <span>
          说明：当日客观事件、手写成长日记正文、来源关联与不可变历史修订均已持久化至当前工作空间的本地 SQLite 数据库（`/api/diaries`），自动纳入停机完整灾备与全量文本导出；任一关联原记录被删除时，对应派生摘录与 AI 草稿会自动清洗撤下。
          {liveIndex.size > 0 ? ` 当前已联接 ${liveIndex.size} 条后端来源索引。` : ''}
        </span>
      </footer>
    </article>
  );
}
