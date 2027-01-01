/**
 * 拾念 SHINIAN · 全库 Markdown Vault 一键导出引擎（Local-first 纯文本开放格式）
 *
 * 设计与安全边界：
 *  1. 一次性把当前工作空间的全部用户文本资产导出为 Obsidian / Typora / VS Code 友好的
 *     标准 Markdown 文件夹树 ZIP（含 YAML frontmatter、跨目录相对链接与 manifest.json）；
 *  2. 严格排除所有敏感凭据与内部运行态：绝不触碰 `ai_settings` / `github_settings` /
 *     `mcp_servers` / `sessions` / `accounts` / `workspace_owner` / 主密钥，也不打包二进制附件；
 *  3. 防隐私复活：成长日记来源为 `deleted` 时不回显任何摘录；经验笔记来源已删除时仅标注「已删除」；
 *  4. 路径与容量护栏：复用 `zip.ts` 安全校验（拒绝路径穿越/Windows 保留名/控制字符），
 *     超出 5000 文件或 50 MiB 未压缩上限时明确报错拒绝。
 */
import { createHash } from 'node:crypto';
import { sqlite } from '../db/db';
import { createZip, type ZipFileInput } from './zip';

export const MARKDOWN_VAULT_FORMAT = 'shinian-markdown-vault/v1' as const;
export const MARKDOWN_VAULT_MAX_FILES = 5000;
export const MARKDOWN_VAULT_MAX_BYTES = 50 * 1024 * 1024;

export class MarkdownVaultExportError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'MarkdownVaultExportError';
    this.status = status;
    this.code = code;
  }
}

export interface MarkdownVaultExportResult {
  readonly filename: string;
  readonly zip: Buffer;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly counts: {
    readonly thoughts: number;
    readonly attempts: number;
    readonly experiences: number;
    readonly topics: number;
    readonly diaries: number;
    readonly memories: number;
    readonly plans: number;
    readonly schedules: number;
    readonly resources: number;
    readonly conversations: number;
  };
}

interface CaptureRow {
  id: string;
  rawText: string;
  kind: string;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface AttemptRow {
  id: string;
  captureId: string | null;
  topicId: string | null;
  step: string;
  state: string;
  resultText: string | null;
  outcome: string | null;
  actionDescription: string | null;
  estimatedMinutes: number | null;
  observedAt: number | null;
  problems: string | null;
  openQuestions: string | null;
  followUp: string | null;
  createdAt: number;
  updatedAt: number;
}

interface ExperienceNoteRow {
  captureId: string;
  title: string;
  originKind: string;
  conditionsText: string | null;
  limitationsText: string | null;
  needsRevision: number;
  revisionReason: string | null;
  createdAt: number;
  updatedAt: number;
}

interface ExperienceSourceRow {
  experienceId: string;
  sourceKey: string;
  sourceType: string;
  sourceTitle: string;
  deleted: number;
}

interface TopicRow {
  id: string;
  title: string;
  description: string | null;
  category: string | null;
  exploringQuestion: string | null;
  continueNote: string | null;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface TopicMemberRow {
  topicId: string;
  captureId: string;
  memberKind: string;
}

interface CaptureLinkRow {
  fromCaptureId: string;
  toCaptureId: string;
  note: string | null;
}

interface DiaryRow {
  id: string;
  scopeType: string;
  periodKey: string;
  timezone: string;
  topicId: string | null;
  status: string;
  origin: string;
  bodyMarkdown: string;
  userReflection: string | null;
  revision: number;
  confirmedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface DiarySourceRow {
  diaryId: string;
  sourceRef: string;
  epistemicKind: string;
  excerptSnapshot: string | null;
  sourceStatus: string;
}

interface MemoryRow {
  id: string;
  kind: string;
  title: string | null;
  content: string;
  status: string;
  scope: string;
  topicId: string | null;
  verificationStatus: string;
  sourceRef: string;
  enabled: number;
  createdAt: number;
  updatedAt: number;
}

interface PlanRow {
  id: string;
  topicId: string | null;
  status: string;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

interface PlanVersionRow {
  planId: string;
  revision: number;
  contentJson: string;
}

interface ScheduleRow {
  id: string;
  attemptId: string | null;
  startsAt: number;
  endsAt: number;
  timezone: string;
  note: string | null;
  status: string;
  /**
   * ARCH-001F：独立日程（attempt_id 为 NULL）的完整字段。
   *
   * 旧实现只 SELECT 7 列，于是「用户直接新建的日程」在 Markdown 导出里
   * 只剩时间与状态 —— 标题、描述、分类、全天标记、地点、重复规则全部丢失（SC-10）。
   */
  title: string | null;
  description: string | null;
  category: string | null;
  allDay: number | null;
  location: string | null;
  recurrenceJson: string | null;
  protectedFlag: number | null;
  topicId: string | null;
  planId: string | null;
}

interface ResourceRow {
  id: string;
  title: string;
  sourceType: string;
  sourceUrl: string | null;
  summary: string | null;
  createdAt: number;
}

interface ConversationRow {
  id: string;
  title: string;
  status: string;
  topicId: string | null;
  partnerMode: string;
  createdAt: number;
  updatedAt: number;
}

interface ConversationMessageRow {
  conversationId: string;
  seq: number;
  role: string;
  content: string;
  status: string;
  createdAt: number;
}

const STATE_LABEL: Record<string, string> = {
  todo: '未开始',
  in_progress: '进行中',
  done: '已完成',
  cancelled: '已取消',
};

const OUTCOME_LABEL: Record<string, string> = {
  success: '有效 / 达成',
  failure: '未达预期',
  undetermined: '待观察',
};

const MEMORY_STATUS_LABEL: Record<string, string> = {
  active: '生效中',
  candidate: '待确认候选',
  disabled: '已停用',
  superseded: '已被新记忆取代',
  expired: '已过期',
};

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/iu;

function tableExists(name: string): boolean {
  return Boolean(
    sqlite.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name),
  );
}

function isoDate(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '';
  return new Date(ms).toISOString();
}

function datePrefix(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 'undated';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function shortId(id: string): string {
  const clean = id.replace(/[^A-Za-z0-9_-]/g, '');
  return (clean.slice(-8) || 'item').toLowerCase();
}

function slugTitle(raw: string | null | undefined, fallback: string): string {
  const firstLine = (raw ?? '')
    .replace(/\r?\n+/g, ' ')
    .replace(/^#+\s*/, '')
    .trim();
  const cleaned = firstLine
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 36)
    .replace(/[. ]+$/g, '');
  if (!cleaned || WINDOWS_RESERVED.test(cleaned)) return fallback;
  return cleaned;
}

function yamlStr(value: string | null | undefined): string {
  return JSON.stringify(value ?? '');
}

function frontmatter(fields: Record<string, string | number | boolean | readonly string[] | null | undefined>): string {
  const lines = ['---'];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of value) lines.push(`  - ${yamlStr(String(item))}`);
      }
      continue;
    }
    if (typeof value === 'boolean' || typeof value === 'number') {
      lines.push(`${key}: ${String(value)}`);
      continue;
    }
    lines.push(`${key}: ${yamlStr(String(value))}`);
  }
  lines.push('---', '');
  return lines.join('\n');
}

function mdLink(label: string, fromDir: string, targetPath: string): string {
  const safeLabel = label.replace(/[\[\]\r\n]/g, ' ').trim() || targetPath;
  const rel = fromDir === '' ? targetPath : `../${targetPath}`;
  const encoded = rel
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
  return `[${safeLabel}](${encoded})`;
}

function exportZipFileName(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `shinian-markdown-vault-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(
    date.getHours(),
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}.zip`;
}

/**
 * 同步只读事务内收集当前工作空间全部非敏感用户资产并打包为 Markdown Vault ZIP。
 */
export function generateMarkdownVaultExport(now = new Date()): MarkdownVaultExportResult {
  const snapshot = sqlite.transaction(() => {
    const captures = sqlite
      .prepare(
        `SELECT id, raw_text AS rawText, kind, archived_at AS archivedAt,
                created_at AS createdAt, updated_at AS updatedAt
         FROM captures ORDER BY created_at ASC, id ASC`,
      )
      .all() as CaptureRow[];

    const attempts = sqlite
      .prepare(
        `SELECT id, capture_id AS captureId, topic_id AS topicId, step, state,
                result_text AS resultText, outcome, action_description AS actionDescription,
                estimated_minutes AS estimatedMinutes, observed_at AS observedAt,
                problems, open_questions AS openQuestions, follow_up AS followUp,
                created_at AS createdAt, updated_at AS updatedAt
         FROM attempts ORDER BY created_at ASC, id ASC`,
      )
      .all() as AttemptRow[];

    const experienceNotes = tableExists('experience_notes')
      ? (sqlite
        .prepare(
          `SELECT capture_id AS captureId, title, origin_kind AS originKind,
                  conditions_text AS conditionsText, limitations_text AS limitationsText,
                  needs_revision AS needsRevision, revision_reason AS revisionReason,
                  created_at AS createdAt, updated_at AS updatedAt
           FROM experience_notes ORDER BY created_at ASC, capture_id ASC`,
        )
        .all() as ExperienceNoteRow[])
      : [];

    const experienceSources = tableExists('experience_sources')
      ? (sqlite
        .prepare(
          `SELECT experience_id AS experienceId, source_key AS sourceKey, source_type AS sourceType,
                  source_title AS sourceTitle, deleted
           FROM experience_sources ORDER BY experience_id ASC, created_at ASC, id ASC`,
        )
        .all() as ExperienceSourceRow[])
      : [];

    const topics = tableExists('topics')
      ? (sqlite
        .prepare(
          `SELECT id, title, description, category, exploring_question AS exploringQuestion,
                  continue_note AS continueNote, archived_at AS archivedAt,
                  created_at AS createdAt, updated_at AS updatedAt
           FROM topics ORDER BY created_at ASC, id ASC`,
        )
        .all() as TopicRow[])
      : [];

    const topicMembers = tableExists('topic_members')
      ? (sqlite
        .prepare(
          `SELECT topic_id AS topicId, capture_id AS captureId, member_kind AS memberKind
           FROM topic_members ORDER BY created_at ASC, id ASC`,
        )
        .all() as TopicMemberRow[])
      : [];

    const captureLinks = tableExists('capture_links')
      ? (sqlite
        .prepare(
          `SELECT from_capture_id AS fromCaptureId, to_capture_id AS toCaptureId, note
           FROM capture_links ORDER BY created_at ASC, id ASC`,
        )
        .all() as CaptureLinkRow[])
      : [];

    const diaries = tableExists('growth_diaries')
      ? (sqlite
        .prepare(
          `SELECT id, scope_type AS scopeType, period_key AS periodKey, timezone,
                  topic_id AS topicId, status, origin, body_markdown AS bodyMarkdown,
                  user_reflection AS userReflection, revision, confirmed_at AS confirmedAt,
                  created_at AS createdAt, updated_at AS updatedAt
           FROM growth_diaries
           WHERE status != 'dismissed'
           ORDER BY period_key DESC, id ASC`,
        )
        .all() as DiaryRow[])
      : [];

    const diarySources = tableExists('growth_diary_sources')
      ? (sqlite
        .prepare(
          `SELECT diary_id AS diaryId, source_ref AS sourceRef, epistemic_kind AS epistemicKind,
                  CASE WHEN source_status = 'deleted' THEN NULL ELSE excerpt_snapshot END AS excerptSnapshot,
                  source_status AS sourceStatus
           FROM growth_diary_sources ORDER BY diary_id ASC, created_at ASC, id ASC`,
        )
        .all() as DiarySourceRow[])
      : [];

    const memories = tableExists('memories')
      ? (sqlite
        .prepare(
          `SELECT id, kind, title, content, status, scope, topic_id AS topicId,
                  verification_status AS verificationStatus, source_ref AS sourceRef,
                  enabled, created_at AS createdAt, updated_at AS updatedAt
           FROM memories ORDER BY created_at ASC, id ASC`,
        )
        .all() as MemoryRow[])
      : [];

    const plans = tableExists('plans')
      ? (sqlite
        .prepare(
          `SELECT id, topic_id AS topicId, status, revision,
                  created_at AS createdAt, updated_at AS updatedAt
           FROM plans ORDER BY created_at ASC, id ASC`,
        )
        .all() as PlanRow[])
      : [];

    const planVersions = tableExists('plan_versions')
      ? (sqlite
        .prepare(
          `SELECT plan_id AS planId, revision, content_json AS contentJson
           FROM plan_versions ORDER BY plan_id ASC, revision ASC`,
        )
        .all() as PlanVersionRow[])
      : [];

    const schedules = tableExists('schedule_blocks')
      ? (sqlite
        .prepare(
          `SELECT id, attempt_id AS attemptId, starts_at AS startsAt, ends_at AS endsAt,
                  timezone, note, status,
                  title, description, category, all_day AS allDay, location,
                  recurrence_json AS recurrenceJson, protected AS protectedFlag,
                  topic_id AS topicId, plan_id AS planId
           FROM schedule_blocks ORDER BY starts_at ASC, id ASC`,
        )
        .all() as ScheduleRow[])
      : [];

    const resources = tableExists('resources')
      ? (sqlite
        .prepare(
          `SELECT id, title, resource_type AS sourceType, source_url AS sourceUrl,
                  description AS summary, created_at AS createdAt
           FROM resources ORDER BY created_at ASC, id ASC`,
        )
        .all() as ResourceRow[])
      : [];

    const conversations = tableExists('conversations')
      ? (sqlite
        .prepare(
          `SELECT id, title, status, topic_id AS topicId, partner_mode AS partnerMode,
                  created_at AS createdAt, updated_at AS updatedAt
           FROM conversations ORDER BY created_at ASC, id ASC`,
        )
        .all() as ConversationRow[])
      : [];

    const conversationMessages = tableExists('conversation_messages')
      ? (sqlite
        .prepare(
          `SELECT conversation_id AS conversationId, seq, role, content, status,
                  created_at AS createdAt
           FROM conversation_messages ORDER BY conversation_id ASC, seq ASC`,
        )
        .all() as ConversationMessageRow[])
      : [];

    return {
      captures,
      attempts,
      experienceNotes,
      experienceSources,
      topics,
      topicMembers,
      captureLinks,
      diaries,
      diarySources,
      memories,
      plans,
      planVersions,
      schedules,
      resources,
      conversations,
      conversationMessages,
    };
  })();

  const thoughts = snapshot.captures.filter((c) => c.kind !== 'experience');
  const experienceCaptures = snapshot.captures.filter((c) => c.kind === 'experience');
  const experienceNoteMap = new Map(snapshot.experienceNotes.map((n) => [n.captureId, n]));
  const topicMap = new Map(snapshot.topics.map((t) => [t.id, t]));

  // 预先为每类实体分配唯一、稳定的 POSIX 相对路径，确保跨文件相对链接 100% 精准
  const usedPaths = new Set<string>();
  const allocPath = (dir: string, stem: string, ext = '.md'): string => {
    let candidate = `${dir}/${stem}${ext}`;
    let seq = 2;
    while (usedPaths.has(candidate.toLowerCase())) {
      candidate = `${dir}/${stem}-${seq}${ext}`;
      seq += 1;
    }
    usedPaths.add(candidate.toLowerCase());
    return candidate;
  };

  const thoughtPath = new Map<string, string>();
  const thoughtTitle = new Map<string, string>();
  for (const row of thoughts) {
    const title = slugTitle(row.rawText, '未命名念头');
    thoughtTitle.set(row.id, title);
    thoughtPath.set(row.id, allocPath('01-念头', `${datePrefix(row.createdAt)}-${title}-${shortId(row.id)}`));
  }

  const attemptPath = new Map<string, string>();
  for (const row of snapshot.attempts) {
    const title = slugTitle(row.step, '实践步骤');
    attemptPath.set(row.id, allocPath('02-实践', `${datePrefix(row.createdAt)}-${title}-${shortId(row.id)}`));
  }

  const experiencePath = new Map<string, string>();
  const experienceTitle = new Map<string, string>();
  for (const row of experienceCaptures) {
    const note = experienceNoteMap.get(row.id);
    const title = slugTitle(note?.title ?? row.rawText, '经验笔记');
    experienceTitle.set(row.id, title);
    experiencePath.set(row.id, allocPath('03-经验', `${title}-${shortId(row.id)}`));
  }

  const topicPath = new Map<string, string>();
  for (const row of snapshot.topics) {
    const title = slugTitle(row.title, '未命名主题');
    topicPath.set(row.id, allocPath('04-主题', `${title}-${shortId(row.id)}`));
  }

  const diaryPath = new Map<string, string>();
  for (const row of snapshot.diaries) {
    const stem = row.scopeType === 'daily' ? `${row.periodKey}` : `${row.scopeType}-${row.periodKey}-${shortId(row.id)}`;
    diaryPath.set(row.id, allocPath('05-成长日记', stem));
  }

  const planPath = new Map<string, string>();
  const latestPlanContent = new Map<string, Record<string, unknown>>();
  for (const ver of snapshot.planVersions) {
    try {
      latestPlanContent.set(ver.planId, JSON.parse(ver.contentJson) as Record<string, unknown>);
    } catch {
      /* ignore */
    }
  }
  for (const row of snapshot.plans) {
    const content = latestPlanContent.get(row.id);
    const title = slugTitle(typeof content?.title === 'string' ? content.title : null, '成长计划');
    planPath.set(row.id, allocPath('07-计划', `${title}-${shortId(row.id)}`));
  }

  const convPath = new Map<string, string>();
  for (const row of snapshot.conversations) {
    const title = slugTitle(row.title, '伙伴对话');
    convPath.set(row.id, allocPath('09-伙伴对话', `${datePrefix(row.createdAt)}-${title}-${shortId(row.id)}`));
  }

  // 构建索引映射
  const attemptsByCapture = new Map<string, AttemptRow[]>();
  for (const a of snapshot.attempts) {
    if (!a.captureId) continue;
    const list = attemptsByCapture.get(a.captureId) ?? [];
    list.push(a);
    attemptsByCapture.set(a.captureId, list);
  }

  const topicsByCapture = new Map<string, TopicRow[]>();
  const capturesByTopic = new Map<string, TopicMemberRow[]>();
  for (const m of snapshot.topicMembers) {
    const t = topicMap.get(m.topicId);
    if (t) {
      const list = topicsByCapture.get(m.captureId) ?? [];
      list.push(t);
      topicsByCapture.set(m.captureId, list);
    }
    const members = capturesByTopic.get(m.topicId) ?? [];
    members.push(m);
    capturesByTopic.set(m.topicId, members);
  }

  const linksByCapture = new Map<string, Array<{ otherId: string; direction: 'outgoing' | 'incoming'; note: string | null }>>();
  for (const l of snapshot.captureLinks) {
    const outList = linksByCapture.get(l.fromCaptureId) ?? [];
    outList.push({ otherId: l.toCaptureId, direction: 'outgoing', note: l.note });
    linksByCapture.set(l.fromCaptureId, outList);

    const inList = linksByCapture.get(l.toCaptureId) ?? [];
    inList.push({ otherId: l.fromCaptureId, direction: 'incoming', note: l.note });
    linksByCapture.set(l.toCaptureId, inList);
  }

  const expSourcesById = new Map<string, ExperienceSourceRow[]>();
  for (const s of snapshot.experienceSources) {
    const list = expSourcesById.get(s.experienceId) ?? [];
    list.push(s);
    expSourcesById.set(s.experienceId, list);
  }

  const diarySourcesById = new Map<string, DiarySourceRow[]>();
  for (const s of snapshot.diarySources) {
    const list = diarySourcesById.get(s.diaryId) ?? [];
    list.push(s);
    diarySourcesById.set(s.diaryId, list);
  }

  const msgsByConv = new Map<string, ConversationMessageRow[]>();
  for (const m of snapshot.conversationMessages) {
    const list = msgsByConv.get(m.conversationId) ?? [];
    list.push(m);
    msgsByConv.set(m.conversationId, list);
  }

  const files: ZipFileInput[] = [];
  let totalBytes = 0;

  const pushFile = (filePath: string, content: string) => {
    const buf = Buffer.from(content, 'utf8');
    if (files.length + 1 > MARKDOWN_VAULT_MAX_FILES) {
      throw new MarkdownVaultExportError(
        409,
        'export_too_many_files',
        `全库 Markdown 导出条目数超过安全上限（${MARKDOWN_VAULT_MAX_FILES} 个文件），请改用单主题导出或停机灾备。`,
      );
    }
    if (totalBytes + buf.length > MARKDOWN_VAULT_MAX_BYTES) {
      throw new MarkdownVaultExportError(
        409,
        'export_too_large',
        `全库 Markdown 导出体积超过安全上限（${Math.round(MARKDOWN_VAULT_MAX_BYTES / (1024 * 1024))} MiB）。`,
      );
    }
    totalBytes += buf.length;
    files.push({ path: filePath, data: buf, mtime: now });
  };

  // 1) 念头
  for (const row of thoughts) {
    const file = thoughtPath.get(row.id)!;
    const relatedTopics = topicsByCapture.get(row.id) ?? [];
    const relatedAttempts = attemptsByCapture.get(row.id) ?? [];
    const links = linksByCapture.get(row.id) ?? [];
    const lines: string[] = [
      frontmatter({
        id: row.id,
        type: 'thought',
        created_at: isoDate(row.createdAt),
        updated_at: isoDate(row.updatedAt),
        archived: row.archivedAt !== null,
        topics: relatedTopics.map((t) => t.title),
      }),
      `# ${thoughtTitle.get(row.id) ?? '念头'}`,
      '',
      row.rawText.trim(),
      '',
    ];
    if (relatedTopics.length > 0) {
      lines.push('## 所属主题', '');
      for (const t of relatedTopics) {
        const tp = topicPath.get(t.id);
        lines.push(`- ${tp ? mdLink(t.title, '01-念头', tp) : t.title}`);
      }
      lines.push('');
    }
    if (relatedAttempts.length > 0) {
      lines.push('## 相关实践', '');
      for (const a of relatedAttempts) {
        const ap = attemptPath.get(a.id);
        const stateText = STATE_LABEL[a.state] ?? a.state;
        lines.push(`- [${stateText}] ${ap ? mdLink(a.step, '01-念头', ap) : a.step}`);
      }
      lines.push('');
    }
    if (links.length > 0) {
      lines.push('## 手动关联', '');
      for (const l of links) {
        const target = thoughtPath.get(l.otherId) ?? experiencePath.get(l.otherId);
        const label = thoughtTitle.get(l.otherId) ?? experienceTitle.get(l.otherId) ?? l.otherId;
        const dirTag = l.direction === 'outgoing' ? '→' : '←';
        lines.push(`- ${dirTag} ${target ? mdLink(label, '01-念头', target) : label}${l.note ? `（${l.note}）` : ''}`);
      }
      lines.push('');
    }
    pushFile(file, lines.join('\n'));
  }

  // 2) 实践
  for (const row of snapshot.attempts) {
    const file = attemptPath.get(row.id)!;
    const topic = row.topicId ? topicMap.get(row.topicId) : null;
    const parentPath = row.captureId ? (thoughtPath.get(row.captureId) ?? experiencePath.get(row.captureId)) : undefined;
    const parentLabel = row.captureId
      ? (thoughtTitle.get(row.captureId) ?? experienceTitle.get(row.captureId) ?? row.captureId)
      : null;

    const lines: string[] = [
      frontmatter({
        id: row.id,
        type: 'attempt',
        state: row.state,
        outcome: row.outcome,
        estimated_minutes: row.estimatedMinutes,
        observed_at: row.observedAt ? isoDate(row.observedAt) : undefined,
        created_at: isoDate(row.createdAt),
        updated_at: isoDate(row.updatedAt),
      }),
      `# ${row.step}`,
      '',
      `- **状态**：${STATE_LABEL[row.state] ?? row.state}`,
      `- **结果评价**：${row.outcome ? (OUTCOME_LABEL[row.outcome] ?? row.outcome) : '尚未填写（未填结果不代表失败）'}`,
    ];
    if (parentPath && parentLabel) lines.push(`- **来源记录**：${mdLink(parentLabel, '02-实践', parentPath)}`);
    if (topic) {
      const tp = topicPath.get(topic.id);
      lines.push(`- **所属主题**：${tp ? mdLink(topic.title, '02-实践', tp) : topic.title}`);
    }
    lines.push('');
    if (row.actionDescription?.trim()) {
      lines.push('## 行动说明', '', row.actionDescription.trim(), '');
    }
    lines.push('## 真实观察结果', '', row.resultText?.trim() || '（暂未填写观察结果）', '');
    if (row.problems?.trim()) lines.push('## 遇到的问题', '', row.problems.trim(), '');
    if (row.openQuestions?.trim()) lines.push('## 待解问题', '', row.openQuestions.trim(), '');
    if (row.followUp?.trim()) lines.push('## 后续想法', '', row.followUp.trim(), '');
    pushFile(file, lines.join('\n'));
  }

  // 3) 经验
  for (const row of experienceCaptures) {
    const file = experiencePath.get(row.id)!;
    const note = experienceNoteMap.get(row.id);
    const sources = expSourcesById.get(row.id) ?? [];
    const lines: string[] = [
      frontmatter({
        id: row.id,
        type: 'experience',
        origin: note?.originKind ?? 'manual',
        needs_revision: note?.needsRevision === 1,
        created_at: isoDate(row.createdAt),
        updated_at: isoDate(row.updatedAt),
      }),
      `# ${experienceTitle.get(row.id) ?? '经验笔记'}`,
      '',
      row.rawText.trim(),
      '',
    ];
    if (note?.conditionsText?.trim()) lines.push('## 适用条件', '', note.conditionsText.trim(), '');
    if (note?.limitationsText?.trim()) lines.push('## 边界与限制', '', note.limitationsText.trim(), '');
    if (sources.length > 0) {
      lines.push('## 依据来源', '');
      for (const s of sources) {
        lines.push(
          s.deleted === 1
            ? `- \`${s.sourceKey}\`（原记录已删除，不回显原文）`
            : `- \`${s.sourceKey}\` · ${s.sourceTitle}`,
        );
      }
      lines.push('');
    }
    pushFile(file, lines.join('\n'));
  }

  // 4) 主题
  for (const row of snapshot.topics) {
    const file = topicPath.get(row.id)!;
    const members = capturesByTopic.get(row.id) ?? [];
    const lines: string[] = [
      frontmatter({
        id: row.id,
        type: 'topic',
        category: row.category,
        archived: row.archivedAt !== null,
        created_at: isoDate(row.createdAt),
        updated_at: isoDate(row.updatedAt),
      }),
      `# ${row.title}`,
      '',
    ];
    if (row.description?.trim()) lines.push(row.description.trim(), '');
    if (row.exploringQuestion?.trim()) lines.push('## 正在探索的问题', '', row.exploringQuestion.trim(), '');
    if (row.continueNote?.trim()) lines.push('## 推进备忘', '', row.continueNote.trim(), '');
    if (members.length > 0) {
      lines.push('## 主题内记录', '');
      for (const m of members) {
        const target = thoughtPath.get(m.captureId) ?? experiencePath.get(m.captureId);
        const label = thoughtTitle.get(m.captureId) ?? experienceTitle.get(m.captureId) ?? m.captureId;
        lines.push(`- ${target ? mdLink(label, '04-主题', target) : label}`);
      }
      lines.push('');
    }
    pushFile(file, lines.join('\n'));
  }

  // 5) 成长日记（严格执行已删来源零复活）
  for (const row of snapshot.diaries) {
    const file = diaryPath.get(row.id)!;
    const sources = diarySourcesById.get(row.id) ?? [];
    const lines: string[] = [
      frontmatter({
        id: row.id,
        type: 'diary',
        scope: row.scopeType,
        date_key: row.periodKey,
        timezone: row.timezone,
        status: row.status,
        origin: row.origin,
        revision: row.revision,
        confirmed_at: row.confirmedAt ? isoDate(row.confirmedAt) : undefined,
        created_at: isoDate(row.createdAt),
        updated_at: isoDate(row.updatedAt),
      }),
      `# 成长日记 · ${row.periodKey}`,
      '',
      row.bodyMarkdown.trim(),
      '',
    ];
    if (row.userReflection?.trim()) {
      lines.push('## 我的补充感悟', '', row.userReflection.trim(), '');
    }
    if (sources.length > 0) {
      lines.push('## 当日关联来源', '');
      for (const s of sources) {
        if (s.sourceStatus === 'deleted') {
          lines.push(`- \`${s.sourceRef}\`（原始记录已删除，摘录已清除）`);
        } else {
          lines.push(`- \`${s.sourceRef}\` [${s.epistemicKind}]${s.excerptSnapshot ? `：${s.excerptSnapshot}` : ''}`);
        }
      }
      lines.push('');
    }
    pushFile(file, lines.join('\n'));
  }

  // 6) 长期记忆汇总
  if (snapshot.memories.length > 0) {
    const lines: string[] = [
      frontmatter({ type: 'memory_index', count: snapshot.memories.length, exported_at: now.toISOString() }),
      '# 个人长期记忆索引',
      '',
      '> 说明：`candidate` 为尚未经用户确认的建议候选，不代表已生效长期记忆。',
      '',
    ];
    for (const status of ['active', 'candidate', 'disabled', 'superseded', 'expired']) {
      const group = snapshot.memories.filter((m) => m.status === status);
      if (group.length === 0) continue;
      lines.push(`## ${MEMORY_STATUS_LABEL[status] ?? status}（${group.length}）`, '');
      for (const m of group) {
        const heading = m.title ? `**${m.title}**：` : '';
        lines.push(`- \`[${m.kind}]\` ${heading}${m.content}（来源：\`${m.sourceRef}\`，确认态：${m.verificationStatus}）`);
      }
      lines.push('');
    }
    pushFile('06-长期记忆/INDEX.md', lines.join('\n'));
  }

  // 7) 正式计划
  for (const row of snapshot.plans) {
    const file = planPath.get(row.id)!;
    const content = latestPlanContent.get(row.id) ?? {};
    const title = typeof content.title === 'string' && content.title.trim() ? content.title.trim() : '成长计划';
    const goal = typeof content.goal === 'string' ? content.goal.trim() : '';
    const steps = Array.isArray(content.steps) ? content.steps : [];
    const lines: string[] = [
      frontmatter({
        id: row.id,
        type: 'plan',
        status: row.status,
        revision: row.revision,
        created_at: isoDate(row.createdAt),
        updated_at: isoDate(row.updatedAt),
      }),
      `# ${title}`,
      '',
    ];
    if (goal) lines.push('## 目标', '', goal, '');
    if (steps.length > 0) {
      lines.push('## 计划步骤', '');
      for (const step of steps) {
        if (step && typeof step === 'object') {
          const rec = step as Record<string, unknown>;
          const done = rec.status === 'done' || rec.status === 'completed';
          const text = typeof rec.title === 'string' ? rec.title : (typeof rec.text === 'string' ? rec.text : JSON.stringify(rec));
          lines.push(`- [${done ? 'x' : ' '}] ${text}`);
        }
      }
      lines.push('');
    }
    pushFile(file, lines.join('\n'));
  }

  // 8) 日程与个人资料索引
  if (snapshot.schedules.length > 0) {
    const lines: string[] = [
      frontmatter({ type: 'schedule_index', count: snapshot.schedules.length }),
      '# 日程清单',
      '',
      '| 标题 | 描述 | 开始时间 | 结束时间 | 状态 | 分类 | 全天 | 地点 | 备注 | 关联实践 | 关联主题 |',
      '|---|---|---|---|---|---|---|---|---|---|---|',
    ];
    for (const s of snapshot.schedules) {
      const ap = s.attemptId ? attemptPath.get(s.attemptId) : undefined;
      const attemptCol = ap ? mdLink(s.attemptId!, '08-日程与资料', ap) : (s.attemptId ?? '-');
      const cell = (v: string | null | undefined): string => (v ?? '').replace(/\|/g, '\\|');
      // 独立日程没有 attempt 归属，标题就是它唯一的可读标识，必须导出。
      const title = s.title?.trim() || (s.attemptId === null ? '（未命名日程）' : '-');
      lines.push(
        `| ${cell(title)} | ${cell(s.description)} | ${isoDate(s.startsAt)} | ${isoDate(s.endsAt)} | ${s.status} | ${cell(s.category)} | ${s.allDay === 1 ? '是' : '否'} | ${cell(s.location)} | ${cell(s.note)} | ${attemptCol} | ${s.topicId ?? '-'} |`,
      );
    }
    lines.push('');
    pushFile('08-日程与资料/日程清单.md', lines.join('\n'));
  }

  if (snapshot.resources.length > 0) {
    const lines: string[] = [
      frontmatter({ type: 'resource_index', count: snapshot.resources.length }),
      '# 个人资料索引',
      '',
      '> 注：为保持纯文本轻量化，本 Markdown Vault 仅导出资料标题、摘要与链接索引，不含 PDF 原件二进制；完整附件请使用「设置 → 备份与恢复 → 停机完整备份」。',
      '',
    ];
    for (const r of snapshot.resources) {
      lines.push(`## ${r.title}`, '');
      lines.push(`- **类型**：${r.sourceType}`);
      if (r.sourceUrl) lines.push(`- **来源地址**：${r.sourceUrl}`);
      lines.push(`- **收录时间**：${isoDate(r.createdAt)}`);
      if (r.summary?.trim()) lines.push('', r.summary.trim());
      lines.push('');
    }
    pushFile('08-日程与资料/个人资料索引.md', lines.join('\n'));
  }

  // 9) 持久化伙伴对话
  for (const row of snapshot.conversations) {
    const file = convPath.get(row.id)!;
    const msgs = msgsByConv.get(row.id) ?? [];
    const lines: string[] = [
      frontmatter({
        id: row.id,
        type: 'conversation',
        status: row.status,
        partner_mode: row.partnerMode,
        message_count: msgs.length,
        created_at: isoDate(row.createdAt),
        updated_at: isoDate(row.updatedAt),
      }),
      `# ${row.title}`,
      '',
    ];
    for (const m of msgs) {
      const roleLabel = m.role === 'user' ? '我' : '拾念伙伴';
      const statusSuffix = m.status !== 'complete' ? `（${m.status}）` : '';
      lines.push(`### #${m.seq} ${roleLabel}${statusSuffix} · ${isoDate(m.createdAt)}`, '', m.content.trim(), '');
    }
    pushFile(file, lines.join('\n'));
  }

  const counts = {
    thoughts: thoughts.length,
    attempts: snapshot.attempts.length,
    experiences: experienceCaptures.length,
    topics: snapshot.topics.length,
    diaries: snapshot.diaries.length,
    memories: snapshot.memories.length,
    plans: snapshot.plans.length,
    schedules: snapshot.schedules.length,
    resources: snapshot.resources.length,
    conversations: snapshot.conversations.length,
  };

  // 总览 README.md
  const readmeLines: string[] = [
    '# 拾念 SHINIAN · 全库 Markdown Vault 导出',
    '',
    `- **导出时间**：${now.toISOString()}`,
    `- **格式版本**：\`${MARKDOWN_VAULT_FORMAT}\``,
    '- **兼容性**：标准 UTF-8 Markdown + YAML Frontmatter + 相对路径链接（可直接用 Obsidian / Typora / VS Code 打开）',
    '',
    '## 内容统计',
    '',
    '| 目录 | 类别 | 条目数 |',
    '|---|---|---|',
    `| \`01-念头/\` | 念头 | ${counts.thoughts} |`,
    `| \`02-实践/\` | 实践尝试 | ${counts.attempts} |`,
    `| \`03-经验/\` | 经验笔记 | ${counts.experiences} |`,
    `| \`04-主题/\` | 主题 | ${counts.topics} |`,
    `| \`05-成长日记/\` | 成长日记 | ${counts.diaries} |`,
    `| \`06-长期记忆/\` | 长期记忆 | ${counts.memories} |`,
    `| \`07-计划/\` | 正式计划 | ${counts.plans} |`,
    `| \`08-日程与资料/\` | 日程 / 资料索引 | ${counts.schedules} / ${counts.resources} |`,
    `| \`09-伙伴对话/\` | 持久化对话 | ${counts.conversations} |`,
    '',
    '## 安全与范围声明',
    '',
    '- 本导出**绝不包含**主密钥、AI / GitHub / MCP 凭据、会话令牌或未采纳的临时草稿。',
    '- 已删除的原始记录在成长日记与经验依据中均已清洗，不回显已删原文。',
    '- 本导出为纯文本开放副本，不含 PDF 原件，不替代「停机完整灾备」。',
    '',
  ];
  pushFile('README.md', readmeLines.join('\n'));

  // 生成 manifest.json（带逐文件 SHA-256 方便外部核验）
  const manifestFiles = files
    .map((f) => {
      const buf = Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data, 'utf8');
      return {
        path: f.path,
        bytes: buf.length,
        sha256: createHash('sha256').update(buf).digest('hex'),
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  const manifestJson = JSON.stringify(
    {
      format: MARKDOWN_VAULT_FORMAT,
      exportedAt: now.toISOString(),
      counts,
      excluded: ['master_key', 'ai_settings', 'github_settings', 'mcp_servers', 'sessions', 'binary_attachments'],
      fileCount: manifestFiles.length,
      files: manifestFiles,
    },
    null,
    2,
  );
  pushFile('manifest.json', `${manifestJson}\n`);

  const zip = createZip(files, { mtime: now });
  return {
    filename: exportZipFileName(now),
    zip,
    fileCount: files.length,
    totalBytes,
    counts,
  };
}
