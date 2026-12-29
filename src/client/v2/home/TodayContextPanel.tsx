/**
 * src/client/v2/home/TodayContextPanel.tsx
 * 「今天」页面的可选右侧上下文面板：
 *  - 展示 AI 可用性真实状态（无配置/离线时如实说明，绝不模拟回复）；
 *  - 清晰区分长期记忆（服务端权威开关）、当前会话、当前主题、历史检索与用户主动选择；
 *  - 提供继续之前的探索（真实主题）、最近行动与经验、今日成长记录入口；
 *  - 不强制推荐下一步行动，不引入打分/打卡指标。
 */
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../../api';
import {
  OUTCOME_LABEL,
  STATE_LABEL,
  TIME_BUCKET_LABEL,
  type ExperienceListItem,
  type RecentAttempt,
  type TimeBucket,
  type TodayOverview,
  type TodayTodoItem,
  type Topic,
} from '../../types';
import { todayDateKey, useDisplayTimezone } from '../../scheduleTime';
import { dayLabel } from '../format';
import type { MemorySettingConfirmationState } from '../preferences';
import { useDesktop } from '../desktop/DesktopContext';
import Pill from '../ui/Pill';
import { withReturnTo } from '../ui/ReturnBar';
import type { BriefingTab } from './DailyBriefingModal';
import styles from './TodayContextPanel.module.css';

export interface TodayContextPanelProps {
  aiConfigured: boolean;
  aiEnabled: boolean;
  aiModelLabel: string | null;
  longTermMemoryEnabled: boolean;
  memorySaving: boolean;
  memoryConfirmationState?: MemorySettingConfirmationState;
  memoryError?: string | null;
  onToggleLongTermMemory: (next: boolean) => void;
  onRefreshMemorySetting?: () => void;
  useMemoryForTurn?: boolean;
  allowHistoryRetrieval?: boolean;
  onToggleHistoryRetrieval?: (next: boolean) => void;
  inflightActive?: boolean;
  activeTopicName: string | null;
  selectedResourceCount: number;
  turnCount: number;
  todayRefreshKey?: number;
  onTodayOverviewChange?: (overview: TodayOverview) => void;
  onOpenBriefing?: (tab: BriefingTab) => void;
  onSwitchToDirectCapture: () => void;
}

const BUCKET_ORDER: readonly TimeBucket[] = ['morning', 'afternoon', 'evening', 'later'];

export default function TodayContextPanel({
  aiConfigured,
  aiEnabled,
  aiModelLabel,
  longTermMemoryEnabled,
  memorySaving,
  memoryConfirmationState = 'confirmed',
  memoryError = null,
  onToggleLongTermMemory,
  onRefreshMemorySetting,
  useMemoryForTurn = true,
  allowHistoryRetrieval = true,
  onToggleHistoryRetrieval,
  inflightActive = false,
  activeTopicName,
  selectedResourceCount,
  turnCount,
  todayRefreshKey = 0,
  onTodayOverviewChange,
  onOpenBriefing,
  onSwitchToDirectCapture,
}: TodayContextPanelProps) {
  const [tz] = useDisplayTimezone();
  const { workspace, appMeta } = useDesktop();
  const [topics, setTopics] = useState<Topic[]>([]);
  const [attempts, setAttempts] = useState<RecentAttempt[]>([]);
  const [experiences, setExperiences] = useState<ExperienceListItem[]>([]);
  const [todayOverview, setTodayOverview] = useState<TodayOverview | null>(null);
  const [completingTodoId, setCompletingTodoId] = useState<string | null>(null);

  const loadPanelData = useCallback(async () => {
    const [ov, tRes, aRes, eRes] = await Promise.all([
      api.getTodayOverview(tz).catch(() => null),
      api.listTopics({ limit: 4, archived: 'exclude' }).catch(() => ({ topics: [] })),
      api.listRecentAttempts(4).catch(() => ({ attempts: [] })),
      api.listExperiences({ archived: 'exclude', limit: 3 }).catch(() => ({ experiences: [] })),
    ]);
    if (ov) {
      setTodayOverview(ov);
      onTodayOverviewChange?.(ov);
    }
    setTopics(tRes.topics ?? []);
    setAttempts(aRes.attempts ?? []);
    setExperiences(eRes.experiences ?? []);
  }, [tz, onTodayOverviewChange]);

  useEffect(() => {
    let alive = true;
    void loadPanelData().catch(() => {
      if (!alive) return;
    });
    return () => {
      alive = false;
    };
  }, [loadPanelData, todayRefreshKey]);

  // 订阅同源 BroadcastChannel：全局速记浮窗保存新念头/外部资料后实时刷新今日面板
  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return;
    let ch: BroadcastChannel | null = null;
    try {
      ch = new BroadcastChannel('shinian:data-sync');
      ch.onmessage = () => {
        void loadPanelData();
      };
    } catch {
      /* ignore */
    }
    return () => {
      ch?.close();
    };
  }, [loadPanelData]);

  async function handleCompleteTodo(todo: TodayTodoItem) {
    if (completingTodoId) return;
    setCompletingTodoId(todo.id);
    const nextState = todo.completed ? 'todo' : 'done';
    try {
      const revision =
        typeof todo.revision === 'number' ? todo.revision : (await api.getAttempt(todo.id)).attempt.revision;
      await api.updateAttempt(todo.id, {
        state: nextState,
        revision,
        futureScheduleAction: 'keep',
      });
      await loadPanelData();
    } catch {
      /* 失败时保持原状态，避免静默误报 */
    } finally {
      setCompletingTodoId(null);
    }
  }

  const offlineLocked = workspace.offlineOnly || appMeta?.offlineOnly === true;
  const aiReady = !offlineLocked && aiConfigured && aiEnabled;

  return (
    <div className={styles.panel}>
      {/* 高频日间工作流入口：每日早报、晚间日记草稿与全局速记快捷键 */}
      <section className={styles.block} data-testid="today-briefing-quickbar">
        <div className={styles.briefBar}>
          {onOpenBriefing && (
            <>
              <button
                type="button"
                className={`${styles.briefBtn} ${todayOverview?.currentBucket !== 'evening' ? styles.briefBtnPrimary : ''}`}
                onClick={() => onOpenBriefing('morning')}
                data-testid="today-panel-open-morning"
              >
                ☀️ 每日早报
              </button>
              <button
                type="button"
                className={`${styles.briefBtn} ${todayOverview?.currentBucket === 'evening' ? styles.briefBtnPrimary : ''}`}
                onClick={() => onOpenBriefing('evening')}
                data-testid="today-panel-open-evening"
              >
                🌙 晚间日记草稿
              </button>
            </>
          )}
          <Link
            to="/quick-capture"
            className={styles.briefBtn}
            title="打开独立速记窗（无侧栏）；桌面端可在任意软件按 Alt+Shift+N 或 Ctrl+Shift+Space 全局秒开速记浮窗"
            data-testid="today-panel-quick-capture"
          >
            ⚡ 速记 (Alt+Shift+N)
          </Link>
        </div>
      </section>

      {/* 0. 今日清单与日程（核心高频区） */}
      <section className={styles.block} data-testid="today-priority-checklist-section">
        <div className={styles.headRow}>
          <h3>今日清单</h3>
          <Link to="/schedule" className={styles.link}>
            日程表 →
          </Link>
        </div>
        {todayOverview && (
          <div className={styles.todayDateSub}>
            {todayOverview.dateKey} {todayOverview.weekday} · 当前{TIME_BUCKET_LABEL[todayOverview.currentBucket].slice(0, 2)}
            {todayOverview.counts.todos > 0 ? ` · 待推进 ${todayOverview.counts.todos} 项` : ''}
          </div>
        )}

        {todayOverview && todayOverview.schedules.length > 0 && (
          <div className={styles.schedList}>
            {todayOverview.schedules.slice(0, 5).map((s) => (
              <div key={s.id} className={styles.schedItem}>
                <span className={styles.schedTime}>
                  {s.startTime}-{s.endTime}
                </span>
                <span>{s.title}</span>
              </div>
            ))}
          </div>
        )}

        {!todayOverview || todayOverview.todos.length === 0 ? (
          <p className={styles.note}>
            在首页直接记下念头，或点击上方『+ 添加』放进今日清单；若已配置 AI，也可从对话提炼。
          </p>
        ) : (
          BUCKET_ORDER.map((bucket) => {
            const list = todayOverview.buckets[bucket] ?? [];
            if (list.length === 0) return null;
            return (
              <div key={bucket} className={styles.bucketSection}>
                <div className={styles.bucketTitle}>
                  <span>{TIME_BUCKET_LABEL[bucket]}</span>
                  <span>{list.length}</span>
                </div>
                {list.slice(0, 8).map((todo) => {
                  const isDone = Boolean(todo.completed);
                  return (
                    <div key={todo.id} className={styles.todoRow}>
                      <input
                        type="checkbox"
                        className={styles.todoCheck}
                        checked={isDone}
                        disabled={completingTodoId === todo.id}
                        onChange={() => void handleCompleteTodo(todo)}
                        aria-label={`${isDone ? '取消完成' : '标记完成'}：${todo.cleanTitle}`}
                      />
                      <div className={styles.todoMain}>
                        <div className={styles.todoTitleLine}>
                          <span
                            className={`${styles.prioTag} ${
                              todo.priority === 'P0'
                                ? styles.prioP0
                                : todo.priority === 'P1'
                                  ? styles.prioP1
                                  : styles.prioP2
                            }`}
                            style={isDone ? { opacity: 0.45 } : undefined}
                          >
                            {todo.priority}
                          </span>
                          <Link
                            to={withReturnTo(`/attempt/${todo.id}`, '/')}
                            className={styles.todoLink}
                            style={isDone ? { textDecoration: 'line-through', opacity: 0.48 } : undefined}
                          >
                            {todo.cleanTitle}
                          </Link>
                        </div>
                        {todo.scheduledStartTime && (
                          <span className={styles.itemMeta} style={isDone ? { opacity: 0.45 } : undefined}>
                            日历 {todo.scheduledStartTime}–{todo.scheduledEndTime}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })
        )}
      </section>

      {/* 1. AI 与本地状态（绝不模拟 AI） */}
      <section className={styles.block}>
        <div className={styles.headRow}>
          <h3>AI 成长伙伴状态</h3>
          <Pill kind={aiReady ? 'done' : 'idle'}>
            {offlineLocked ? '离线门禁' : aiReady ? '已就绪' : !aiConfigured ? '未配置' : '已停用'}
          </Pill>
        </div>
        {aiReady ? (
          <p className={styles.note}>当前模型：{aiModelLabel ?? '已配置'}。所有出站依据均在每轮回答下方透明披露。</p>
        ) : (
          <div className={styles.notice}>
            <p>
              {offlineLocked
                ? '当前处于本地离线门禁模式，外部模型调用已禁用。'
                : '当前尚未启用可用 AI 模型。你可以继续自由记录念头、探索主题与查阅历史经验，完全不受影响。'}
            </p>
            <div className={styles.inlineActions}>
              <button type="button" className={styles.linkBtn} onClick={onSwitchToDirectCapture}>
                切到随手记念头
              </button>
              <Link to="/settings?section=ai" className={styles.link}>
                模型设置 →
              </Link>
            </div>
          </div>
        )}
      </section>

      {/* 2. 上下文来源分层与长期记忆授权（MEMORY-002 §06 & §08） */}
      <section className={styles.block} data-testid="today-context-memory-section">
        <div className={styles.headRow}>
          <h3>上下文与记忆授权</h3>
          <Link to="/memories" className={styles.link}>
            管理
          </Link>
        </div>
        <label className={styles.switchRow}>
          <div>
            <strong>个人记忆参与对话</strong>
            <span>服务端权威开关 · 仅包含用户已确认条目</span>
          </div>
          <input
            type="checkbox"
            checked={longTermMemoryEnabled}
            disabled={memorySaving}
            onChange={(e) => onToggleLongTermMemory(e.target.checked)}
            data-testid="today-memory-global-toggle"
          />
        </label>
        <div className={styles.syncStatusRow} role="status" data-testid="today-memory-confirm-state">
          <span
            className={
              memoryConfirmationState === 'confirmed'
                ? styles.syncOk
                : memoryConfirmationState === 'failed'
                  ? styles.syncErr
                  : styles.syncWarn
            }
          >
            {memoryConfirmationState === 'pending_confirm'
              ? '界面已更新 · 等待后端确认…'
              : memoryConfirmationState === 'failed'
                ? memoryError || '后端未确认此次修改（已保持原授权）'
                : memoryConfirmationState === 'unverified'
                  ? '后端暂不可达 · 授权状态未确认'
                  : memoryConfirmationState === 'syncing'
                    ? '正在核实服务端状态…'
                    : longTermMemoryEnabled
                      ? '后端已确认：允许使用个人记忆'
                      : '后端已确认：个人记忆已关闭'}
          </span>
          {(memoryConfirmationState === 'failed' || memoryConfirmationState === 'unverified') &&
            onRefreshMemorySetting && (
              <button type="button" className={styles.linkBtn} onClick={onRefreshMemorySetting}>
                重试
              </button>
            )}
        </div>
        {inflightActive && !longTermMemoryEnabled && (
          <p className={styles.revocationNotice} role="status" data-testid="today-inflight-revocation-note">
            当前存在进行中的请求：已发往模型的数据无法撤回；若为多轮工具请求，服务端会在下一轮发送前复检并阻断未授权出站；后续对话将严格遵守关闭状态。
          </p>
        )}
        <dl className={styles.layerList}>
          <dt>个人记忆</dt>
          <dd>
            {!longTermMemoryEnabled
              ? '账户级已关闭（不发送）'
              : useMemoryForTurn
                ? '已允许（本轮开启）'
                : '本轮已临时关闭'}
          </dd>
          <dt>历史对话检索</dt>
          <dd>
            {onToggleHistoryRetrieval ? (
              <label className={styles.miniToggle}>
                <input
                  type="checkbox"
                  checked={allowHistoryRetrieval}
                  onChange={(e) => onToggleHistoryRetrieval(e.target.checked)}
                  data-testid="today-history-retrieval-toggle"
                />
                <span>{allowHistoryRetrieval ? '允许（按场景）' : '本轮已关闭'}</span>
              </label>
            ) : allowHistoryRetrieval ? (
              '允许（按场景）'
            ) : (
              '本轮已关闭'
            )}
          </dd>
          <dt>当前主题</dt>
          <dd>{activeTopicName ? `已启用「${activeTopicName}」` : '未启用主题上下文'}</dd>
          <dt>主动选择来源</dt>
          <dd>{selectedResourceCount > 0 ? `已选 ${selectedResourceCount} 份资料` : '未主动选择'}</dd>
          <dt>当前会话</dt>
          <dd>{turnCount > 0 ? `已进行 ${turnCount} 轮` : '新空白会话'}</dd>
        </dl>
      </section>

      {/* 3. 继续之前的探索 */}
      <section className={styles.block}>
        <div className={styles.headRow}>
          <h3>继续之前的探索</h3>
          <Link to="/topics" className={styles.link}>
            全部主题
          </Link>
        </div>
        {topics.length === 0 ? (
          <p className={styles.note}>还没有正在探索的主题。</p>
        ) : (
          <ul className={styles.itemList}>
            {topics.map((t) => (
              <li key={t.id}>
                <Link to={withReturnTo(`/topics/${t.id}`, '/')} className={styles.itemLink}>
                  <span className={styles.itemTitle}>{t.name}</span>
                  <span className={styles.itemMeta}>
                    {t.exploringQuestion ? t.exploringQuestion.slice(0, 28) : `${t.memberCount} 条记录`}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 4. 最近行动与经验（不强制推荐下一步） */}
      <section className={styles.block}>
        <div className={styles.headRow}>
          <h3>最近行动与经验</h3>
          <Link to="/experiences" className={styles.link}>
            经验库
          </Link>
        </div>
        {attempts.length === 0 && experiences.length === 0 ? (
          <p className={styles.note}>尚无行动或经验记录。</p>
        ) : (
          <ul className={styles.itemList}>
            {attempts.slice(0, 3).map((a) => (
              <li key={a.id}>
                <Link to={withReturnTo(`/attempt/${a.id}`, '/')} className={styles.itemLink}>
                  <span className={styles.itemTitle}>{a.step}</span>
                  <span className={styles.itemMeta}>
                    行动 · {a.outcome ? OUTCOME_LABEL[a.outcome] ?? a.outcome : STATE_LABEL[a.state] ?? a.state} ·{' '}
                    {dayLabel(a.updatedAt, tz, todayDateKey(tz))}
                  </span>
                </Link>
              </li>
            ))}
            {experiences.slice(0, 2).map((e) => (
              <li key={e.id}>
                <Link to={withReturnTo(`/experience/${e.id}`, '/')} className={styles.itemLink}>
                  <span className={styles.itemTitle}>{e.title}</span>
                  <span className={styles.itemMeta}>经验 · {dayLabel(e.updatedAt, tz, todayDateKey(tz))}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* 5. 成长与时间回顾入口 */}
      <section className={styles.block}>
        <div className={styles.headRow}>
          <h3>成长与时间回顾</h3>
        </div>
        <div className={styles.diaryLinks}>
          <Link to="/diary" className={styles.diaryBtn}>
            <span>成长与认知演变</span>
            <span className={styles.tag}>打开 →</span>
          </Link>
          <Link to="/diary?view=review" className={styles.diaryBtn}>
            <span>阶段回顾</span>
            <span className={styles.tag}>浏览 →</span>
          </Link>
        </div>
      </section>
    </div>
  );
}