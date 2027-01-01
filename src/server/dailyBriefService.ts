/**
 * 每日早报 & 晚间自动汇总成长日记草稿服务（BRIEFING-001）
 *
 * 严格遵循拾念核心原则：
 *  1. 绝不编造记录、绝不臆测用户主观情绪、绝不出现打分/效率评级/打卡催促；
 *  2. 每日早报 100% 本地确定性秒出（离线可用），汇总今日日程、优先推进项、昨日遗留与近 24 小时念头；
 *  3. 晚间日记草稿聚合当日真实念头、实践、经验、日程与外部资料，支持纯本地确定性汇总或复用 P0-01 授权的
 *     `diaryService.generateDailyAiDraft` 润色；**只生成草稿预览，绝不静默覆盖或自动确认正式日记**。
 */
import { sqlite } from '../db/db';
import { getDailyDiary, generateDailyAiDraft, type DiarySourceRef } from './diaryService';
import { listSchedulesInRange } from './scheduleService';
import {
  getTodayOverview,
  type PlanPriority,
  type TimeBucket,
  type TodayOverview,
  type TodayScheduleItem,
  type TodayTodoItem,
} from './todaySnapshotService';
import {
  DEFAULT_TIMEZONE,
  addLocalDays,
  getZonedParts,
  normalizeTimezone,
  zonedDayStart,
  type LocalDate,
} from './timezone';

export interface MorningBriefCaptureItem {
  id: string;
  kind: string;
  excerpt: string;
  createdAt: number;
}

export interface MorningBriefReport {
  dateKey: string;
  weekday: string;
  localTime: string;
  currentBucket: Exclude<TimeBucket, 'later'>;
  timezone: string;
  greeting: string;
  recommendedTab: 'morning' | 'evening';
  focusHeadline: string;
  topPriorities: TodayTodoItem[];
  schedules: TodayScheduleItem[];
  buckets: TodayOverview['buckets'];
  recentCaptures: MorningBriefCaptureItem[];
  yesterdayOpenCount: number;
  todayDiaryStatus: 'none' | 'draft_generated' | 'user_editing' | 'user_confirmed' | 'dismissed';
  counts: {
    schedules: number;
    todos: number;
    p0Todos: number;
    recentCaptures: number;
  };
}

export interface EveningDiaryDraftCounts {
  captures: number;
  completedAttempts: number;
  activeAttempts: number;
  experiences: number;
  schedules: number;
  resources: number;
  totalMaterials: number;
}

export interface EveningDiaryDraftResult {
  dateKey: string;
  timezone: string;
  generatedBy: 'ai_assisted' | 'local_deterministic';
  aiModelLabel: string | null;
  aiFallbackReason: string | null;
  bodyMarkdown: string;
  counts: EveningDiaryDraftCounts;
  sources: Array<{
    sourceRef: string;
    title: string;
    excerptSnapshot: string;
    href: string | null;
    epistemicKind: 'fact' | 'user_feeling' | 'ai_inference' | 'ai_suggestion';
  }>;
  existingDiary: {
    id: string;
    status: string;
    revision: number;
    lockVersion: number;
    bodyMarkdown: string;
  } | null;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function localDateFromKey(dateKey: string): LocalDate {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey.trim());
  if (!m) {
    throw new Error('日期格式无效，请使用 YYYY-MM-DD');
  }
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    text: dateKey.trim(),
  };
}

function todayLocalDate(timezone: string, nowMs = Date.now()): { date: LocalDate; hour: number } {
  const parts = getZonedParts(nowMs, timezone);
  return {
    date: {
      year: parts.year,
      month: parts.month,
      day: parts.day,
      text: `${String(parts.year).padStart(4, '0')}-${pad2(parts.month)}-${pad2(parts.day)}`,
    },
    hour: parts.hour,
  };
}

function firstLine(text: string, maxLen = 90): string {
  const clean = text
    .split(/\r?\n/)
    .map((ln) => ln.trim())
    .find(Boolean) ?? '';
  if (!clean) return '未命名记录';
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

function cleanExcerpt(text: string, maxLen = 220): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}…` : oneLine;
}

function formatTimeHm(ms: number, timezone: string): string {
  const p = getZonedParts(ms, timezone);
  return `${pad2(p.hour)}:${pad2(p.minute)}`;
}

/**
 * 构建「每日早报」结构化快照（100% 本地确定性，离线毫秒级可用）。
 */
export function buildMorningBrief(options: { timezone?: string | null; nowMs?: number } = {}): MorningBriefReport {
  const timezone = normalizeTimezone(options.timezone) ?? DEFAULT_TIMEZONE;
  const nowMs = options.nowMs ?? Date.now();
  const overview = getTodayOverview({ timezone, nowMs });
  const { date: localDate, hour } = todayLocalDate(timezone, nowMs);
  const dayStart = zonedDayStart(localDate, timezone);
  const since24h = nowMs - 24 * 60 * 60 * 1000;

  const greeting =
    hour < 6 ? '夜深了' : hour < 12 ? '早安' : hour < 18 ? '午安' : '晚上好';
  const recommendedTab: 'morning' | 'evening' = hour >= 18 ? 'evening' : 'morning';

  const priorityRank: Record<PlanPriority, number> = { P0: 0, P1: 1, P2: 2 };
  const bucketRank: Record<TimeBucket, number> = { morning: 0, afternoon: 1, evening: 2, later: 3 };
  const topPriorities = [...overview.todos]
    .sort(
      (a, b) =>
        priorityRank[a.priority] - priorityRank[b.priority]
        || bucketRank[a.bucket] - bucketRank[b.bucket]
        || (a.scheduledStartTime ?? '99:99').localeCompare(b.scheduledStartTime ?? '99:99')
        || b.updatedAt - a.updatedAt,
    )
    .slice(0, 6);

  // 近 24 小时新记念头
  let recentCaptures: MorningBriefCaptureItem[] = [];
  try {
    const rows = sqlite
      .prepare(
        `SELECT id, kind, raw_text AS rawText, created_at AS createdAt
           FROM captures
          WHERE archived_at IS NULL AND created_at >= ?
          ORDER BY created_at DESC
          LIMIT 6`,
      )
      .all(since24h) as Array<{ id: string; kind: string; rawText: string; createdAt: number }>;
    recentCaptures = rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      excerpt: firstLine(r.rawText, 110),
      createdAt: r.createdAt,
    }));
  } catch {
    recentCaptures = [];
  }

  // 今日之前创建的未完待办数
  let yesterdayOpenCount = 0;
  try {
    const row = sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt
           FROM attempts a
           LEFT JOIN captures c ON c.id = a.capture_id
          WHERE a.state = 'todo'
            AND (c.id IS NULL OR c.archived_at IS NULL)
            AND a.created_at < ?`,
      )
      .get(dayStart) as { cnt: number } | undefined;
    yesterdayOpenCount = Number(row?.cnt ?? 0);
  } catch {
    yesterdayOpenCount = 0;
  }

  const todayDiary = getDailyDiary(overview.dateKey);
  const todayDiaryStatus = todayDiary ? todayDiary.status : 'none';

  const headlineParts: string[] = [];
  if (overview.counts.schedules > 0) headlineParts.push(`${overview.counts.schedules} 项已排日程`);
  if (overview.counts.p0Todos > 0) headlineParts.push(`${overview.counts.p0Todos} 项 P0 优先推进`);
  if (overview.counts.todos > 0) headlineParts.push(`共 ${overview.counts.todos} 项待推进`);
  if (recentCaptures.length > 0) headlineParts.push(`近 24 小时记下 ${recentCaptures.length} 条念头`);

  const focusHeadline =
    headlineParts.length > 0
      ? `今日实况：${headlineParts.join(' · ')}。`
      : '今日清单还很清爽，可以先和 AI 伙伴聊聊今天最想推进的 1~2 件事。';

  return {
    dateKey: overview.dateKey,
    weekday: overview.weekday,
    localTime: overview.localTime,
    currentBucket: overview.currentBucket,
    timezone: overview.timezone,
    greeting,
    recommendedTab,
    focusHeadline,
    topPriorities,
    schedules: overview.schedules,
    buckets: overview.buckets,
    recentCaptures,
    yesterdayOpenCount,
    todayDiaryStatus,
    counts: {
      schedules: overview.counts.schedules,
      todos: overview.counts.todos,
      p0Todos: overview.counts.p0Todos,
      recentCaptures: recentCaptures.length,
    },
  };
}

/**
 * 构建「晚间自动汇总成长日记草稿」：
 *  - 聚合指定日期全部真实念头、实践、经验、日程与外部资料；
 *  - 若 `useAi !== false` 且当日有记录，优先复用 `diaryService.generateDailyAiDraft`（P0-01 已授权通道）润色；
 *  - 离线/未配模型/AI 失败时无损回退为高质量纯本地确定性 Markdown 汇总草稿；
 *  - 严禁覆盖用户已确认的正式成长日记，必须交由用户在前端审阅修改后点击确认才入库。
 */
export async function buildEveningDiaryDraft(options: {
  accountId: string;
  dateKey?: string | null;
  timezone?: string | null;
  useAi?: boolean;
  useMemory?: boolean;
  signal?: AbortSignal;
}): Promise<EveningDiaryDraftResult> {
  const timezone = normalizeTimezone(options.timezone) ?? DEFAULT_TIMEZONE;
  const dateKey = options.dateKey?.trim() || todayLocalDate(timezone).date.text;
  const localDate = localDateFromKey(dateKey);
  const dayStart = zonedDayStart(localDate, timezone);
  const dayEnd = zonedDayStart(addLocalDays(localDate, 1), timezone);

  // 1) 当日念头与经验
  type CapRow = {
    id: string;
    kind: string;
    rawText: string;
    createdAt: number;
    expTitle: string | null;
  };
  const capRows = sqlite
    .prepare(
      `SELECT c.id, c.kind, c.raw_text AS rawText, c.created_at AS createdAt, e.title AS expTitle
         FROM captures c
         LEFT JOIN experience_notes e ON e.capture_id = c.id
        WHERE c.archived_at IS NULL AND c.created_at >= ? AND c.created_at < ?
        ORDER BY c.created_at ASC
        LIMIT 30`,
    )
    .all(dayStart, dayEnd) as CapRow[];

  const thoughtRows = capRows.filter((r) => r.kind !== 'experience');
  const experienceRows = capRows.filter((r) => r.kind === 'experience');

  // 2) 当日实践尝试（发生于今日或今日标记完成）
  type AttRow = {
    id: string;
    step: string;
    state: string;
    outcome: string | null;
    resultText: string | null;
    problems: string | null;
    occurredAt: number;
  };
  const attRows = sqlite
    .prepare(
      `SELECT id, step, state, outcome, result_text AS resultText, problems,
              COALESCE(observed_at, updated_at, created_at) AS occurredAt
         FROM attempts
        WHERE (COALESCE(observed_at, created_at) >= ? AND COALESCE(observed_at, created_at) < ?)
           OR (state = 'done' AND updated_at >= ? AND updated_at < ?)
        ORDER BY occurredAt ASC
        LIMIT 30`,
    )
    .all(dayStart, dayEnd, dayStart, dayEnd) as AttRow[];

  const completedAttempts = attRows.filter((a) => a.state === 'done');
  const activeAttempts = attRows.filter((a) => a.state !== 'done');

  // 3) 当日日程
  const daySchedules = (() => {
    try {
      return listSchedulesInRange(dayStart, dayEnd);
    } catch {
      return [];
    }
  })();

  // 4) 当日收入的外部资料
  type ResRow = { id: string; title: string; sourceUrl: string | null; description: string | null; createdAt: number };
  const resRows = sqlite
    .prepare(
      `SELECT id, title, source_url AS sourceUrl, description, created_at AS createdAt
         FROM resources
        WHERE created_at >= ? AND created_at < ?
        ORDER BY created_at ASC
        LIMIT 20`,
    )
    .all(dayStart, dayEnd) as ResRow[];

  // 5) 留待明日的开放待办（最多 4 条）
  type NextRow = { id: string; step: string };
  const nextTodos = sqlite
    .prepare(
      `SELECT a.id, a.step
         FROM attempts a
         LEFT JOIN captures c ON c.id = a.capture_id
        WHERE a.state = 'todo' AND (c.id IS NULL OR c.archived_at IS NULL)
        ORDER BY a.updated_at DESC
        LIMIT 4`,
    )
    .all() as NextRow[];

  // 汇总可溯源来源（供确认写入 growth_diaries 时自动挂接）
  const sources: EveningDiaryDraftResult['sources'] = [];
  const seenRef = new Set<string>();
  const addSource = (item: EveningDiaryDraftResult['sources'][number]) => {
    if (seenRef.has(item.sourceRef)) return;
    seenRef.add(item.sourceRef);
    sources.push(item);
  };

  for (const a of attRows) {
    addSource({
      sourceRef: `attempt:${a.id}`,
      title: firstLine(a.step, 80),
      excerptSnapshot: cleanExcerpt([a.step, a.resultText ?? ''].filter(Boolean).join(' · '), 200),
      href: `/attempt/${a.id}`,
      epistemicKind: 'fact',
    });
  }
  for (const c of thoughtRows) {
    addSource({
      sourceRef: `capture:${c.id}`,
      title: firstLine(c.rawText, 80),
      excerptSnapshot: cleanExcerpt(c.rawText, 200),
      href: `/capture/${c.id}`,
      epistemicKind: 'fact',
    });
  }
  for (const e of experienceRows) {
    addSource({
      sourceRef: `experience:${e.id}`,
      title: e.expTitle?.trim() || firstLine(e.rawText, 80),
      excerptSnapshot: cleanExcerpt(e.rawText, 200),
      href: `/experience/${e.id}`,
      epistemicKind: 'fact',
    });
  }
  for (const r of resRows) {
    addSource({
      sourceRef: `resource:${r.id}`,
      title: firstLine(r.title, 80),
      excerptSnapshot: cleanExcerpt(r.description || r.sourceUrl || r.title, 200),
      href: `/resource/${r.id}`,
      epistemicKind: 'fact',
    });
  }

  const counts: EveningDiaryDraftCounts = {
    captures: thoughtRows.length,
    completedAttempts: completedAttempts.length,
    activeAttempts: activeAttempts.length,
    experiences: experienceRows.length,
    schedules: daySchedules.length,
    resources: resRows.length,
    totalMaterials: thoughtRows.length + attRows.length + experienceRows.length + daySchedules.length + resRows.length,
  };

  // 先查询当日已有日记（如实返回，绝不静默覆盖）
  const existing = getDailyDiary(dateKey);
  const existingDiary = existing
    ? {
        id: existing.id,
        status: existing.status,
        revision: existing.revision,
        lockVersion: existing.lockVersion,
        bodyMarkdown: existing.bodyMarkdown,
      }
    : null;

  // 若启用 AI 且今日存在可依据记录，尝试复用 P0-01 已授权通道 generateDailyAiDraft
  let aiSummaryBlock = '';
  let generatedBy: 'ai_assisted' | 'local_deterministic' = 'local_deterministic';
  let aiModelLabel: string | null = null;
  let aiFallbackReason: string | null = null;

  if (options.useAi !== false && counts.totalMaterials > 0) {
    try {
      const aiRes = await generateDailyAiDraft(
        options.accountId,
        dateKey,
        {
          timezone,
          useMemory: options.useMemory !== false,
        },
        options.signal,
      );
      const aiDraft = aiRes.diary.aiDraft;
      if (aiDraft && (aiDraft.summaryText.trim() || aiDraft.bullets.length > 0)) {
        generatedBy = 'ai_assisted';
        aiModelLabel = aiDraft.modelLabel || null;
        const lines: string[] = ['## 今日客观概览（AI 整理，可自由修改）'];
        if (aiDraft.summaryText.trim()) {
          lines.push('', aiDraft.summaryText.trim());
        }
        if (aiDraft.bullets.length > 0) {
          lines.push('');
          for (const b of aiDraft.bullets) {
            const tag = b.basis === 'inference' ? '（推测）' : '';
            lines.push(`- ${b.text}${tag}`);
          }
        }
        if (aiDraft.uncertainties.length > 0) {
          lines.push('', '> 尚无定论 / 待补充：' + aiDraft.uncertainties.join('；'));
        }
        aiSummaryBlock = lines.join('\n');
        // 同步纳入 AI 草稿中的来源 ref（如果有额外来源）
        for (const s of aiRes.diary.sources as DiarySourceRef[]) {
          addSource({
            sourceRef: s.sourceRef,
            title: s.title?.trim() || s.sourceRef,
            excerptSnapshot: s.excerptSnapshot ?? '',
            href: s.href ?? null,
            epistemicKind: s.epistemicKind,
          });
        }
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : 'AI 暂不可用';
      aiFallbackReason = raw.includes('ai_not_configured')
        ? '未配置模型接口，已使用纯本地确定性汇总'
        : raw.includes('ai_disabled')
          ? 'AI 功能已关闭，已使用纯本地确定性汇总'
          : `已回退为纯本地确定性汇总（${raw.slice(0, 60)}）`;
    }
  } else if (options.useAi === false) {
    aiFallbackReason = '已按纯本地模式生成汇总草稿';
  }

  // 拼装清晰可读的 Markdown 晚间日记草稿（全基于真实记录，零虚构）
  const sections: string[] = [`# ${dateKey} 成长日记`];

  if (aiSummaryBlock) {
    sections.push(aiSummaryBlock);
  }

  if (counts.totalMaterials === 0) {
    sections.push(
      [
        '## 今日记录',
        '这一天在本地库里还没有记录念头、实践、日程或外部资料。你可以在下方自由写下今天最值得留住的 1~3 件事与真实感受：',
        '',
        '- 今天完成或推进了什么：',
        '- 今天最有启发的一个观察：',
        '- 明天最想先做的一小步：',
      ].join('\n'),
    );
  } else {
    if (completedAttempts.length > 0 || activeAttempts.length > 0 || daySchedules.length > 0) {
      const lines: string[] = ['## 今日推进与日程'];
      for (const a of completedAttempts) {
        const res = a.resultText ? ` — ${cleanExcerpt(a.resultText, 120)}` : '';
        lines.push(`- [x] ${firstLine(a.step, 100)}${res}`);
      }
      for (const a of activeAttempts) {
        const note = a.problems ? `（卡点：${cleanExcerpt(a.problems, 90)}）` : '';
        lines.push(`- [ ] ${firstLine(a.step, 100)}${note}`);
      }
      for (const s of daySchedules) {
        const t = `${formatTimeHm(s.startsAt, timezone)}-${formatTimeHm(s.endsAt, timezone)}`;
        const title = firstLine(s.attempt?.step || s.capture?.rawText || s.note || '已安排日程', 90);
        lines.push(`- 日程 ${t}：${title}`);
      }
      sections.push(lines.join('\n'));
    }

    if (thoughtRows.length > 0) {
      const lines: string[] = ['## 今日念头与随记'];
      for (const c of thoughtRows) {
        lines.push(`- [${formatTimeHm(c.createdAt, timezone)}] ${cleanExcerpt(c.rawText, 180)}`);
      }
      sections.push(lines.join('\n'));
    }

    if (experienceRows.length > 0 || resRows.length > 0) {
      const lines: string[] = ['## 新沉淀的经验与外部资料'];
      for (const e of experienceRows) {
        lines.push(`- 经验：${e.expTitle?.trim() || firstLine(e.rawText, 100)}`);
      }
      for (const r of resRows) {
        const linkPart = r.sourceUrl ? `（${r.sourceUrl}）` : '';
        lines.push(`- 资料：${firstLine(r.title, 100)}${linkPart}`);
      }
      sections.push(lines.join('\n'));
    }

    if (nextTodos.length > 0) {
      const lines: string[] = ['## 明日待续（可选）'];
      for (const t of nextTodos) {
        lines.push(`- ${firstLine(t.step, 100)}`);
      }
      sections.push(lines.join('\n'));
    }

    sections.push('## 我的个人感受与补充\n（在这里写下你今天真实的想法、卡点或给明天的一句话）');
  }

  return {
    dateKey,
    timezone,
    generatedBy,
    aiModelLabel,
    aiFallbackReason,
    bodyMarkdown: sections.join('\n\n'),
    counts,
    sources,
    existingDiary,
  };
}
