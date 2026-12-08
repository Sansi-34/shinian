/**
 * 历史指代识别（DESKTOP-003A §03）。
 *
 * 用户说「继续昨天的实验」「上次那个问题」「我们接着学习」时，服务端要能：
 *  1. 在**允许访问**的历史里找候选（会话 / 主题），关记忆时不读记忆派生内容；
 *  2. 判断当前主题与未解决问题；
 *  3. 识别可能的指代，并在存在多个合理候选时**主动确认**；
 *  4. 证据充分时给出可恢复对象；
 *  5. 绝不编造不曾发生的对话，也不自动恢复用户已经明确放弃的目标。
 *
 * 全部确定性规则，不调用模型（避免为一句「继续」多付一次调用）。
 */
import { sqlite } from '../db/db';
import { conversationSnippet } from './conversationService';
import { extractTerms } from './contextEngine';

/** 指代表达：命中才进入候选检索，避免每条普通消息都去扫历史。 */
const REFERENCE_PATTERN = /(继续|接着|接上|上次|上回|上一回|昨天|前天|刚才|刚刚|之前那个|之前那次|那个问题|我们聊过|我们学过|学到哪|讲到哪)/;

export type HistoryReferenceKind = 'conversation' | 'topic';

export type HistoryReferenceCandidate = {
  kind: HistoryReferenceKind;
  id: string;
  title: string;
  lastAt: number;
  score: number;
  snippet: string;
  reasons: string[];
  /**
   * open：还有未解决的问题 / 仍在进行，可以继续；
   * abandoned：用户已归档或明确放弃，**不自动恢复**。
   */
  state: 'open' | 'abandoned';
};

export type HistoryReferenceResult = {
  status: 'none' | 'resolved' | 'needs_confirmation' | 'abandoned_only';
  question: string | null;
  candidates: HistoryReferenceCandidate[];
  chosen: HistoryReferenceCandidate | null;
  /** 判定依据（可读，便于用户纠正）。 */
  evidence: string[];
  terms: string[];
};

/** 本地「昨天」的时间窗，用于给「昨天」这类词加权（不依赖服务器时区假设）。 */
function dayWindow(offsetDays: number): { from: number; to: number } {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offsetDays);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offsetDays + 1);
  return { from: start.getTime(), to: end.getTime() };
}

/** 是否触发了「指代历史」的语义。 */
export function mentionsHistory(query: string): boolean {
  return REFERENCE_PATTERN.test(query);
}

/**
 * 解析历史指代。
 *
 * @param allowMemory false 时：不读取任何记忆派生内容（会话摘要里的历史回答会被扣留）。
 */
export function resolveHistoryReference(input: {
  query: string;
  allowMemory: boolean;
  /** 当前已选中的对象，避免把「继续」问回它自己。 */
  excludeConversationId?: string | null;
  excludeTopicId?: string | null;
  limit?: number;
}): HistoryReferenceResult {
  const query = input.query.trim();
  const terms = extractTerms(query);
  const limit = input.limit ?? 5;
  const evidence: string[] = [];

  if (!mentionsHistory(query)) {
    return { status: 'none', question: null, candidates: [], chosen: null, evidence: ['未出现「继续/上次/昨天」这类指代表达'], terms };
  }
  evidence.push('命中历史指代表达');

  const wantsYesterday = /(昨天|前天)/.test(query);
  const yesterday = dayWindow(1);
  const candidates: HistoryReferenceCandidate[] = [];

  // ---- 会话候选 -------------------------------------------------------------
  const conversations = sqlite.prepare(`SELECT id, title, status, last_message_at AS lastAt, archived_at AS archivedAt
    FROM conversations
    WHERE last_message_at IS NOT NULL
    ORDER BY last_message_at DESC LIMIT 20`).all() as Array<{
      id: string; title: string; status: string; lastAt: number; archivedAt: number | null;
    }>;
  for (const conversation of conversations) {
    if (input.excludeConversationId && conversation.id === input.excludeConversationId) continue;
    const snippet = conversationSnippet(conversation.id, { allowMemory: input.allowMemory, maxChars: 240 });
    const haystack = `${conversation.title}\n${snippet}`.toLowerCase();
    const hits = terms.filter((term) => haystack.includes(term));
    const reasons: string[] = [];
    let score = 0;
    if (hits.length > 0) {
      score += Math.min(60, hits.length * 20);
      reasons.push(`命中检索词：${hits.slice(0, 4).join('、')}`);
    }
    if (wantsYesterday && conversation.lastAt >= yesterday.from && conversation.lastAt < yesterday.to) {
      score += 40;
      reasons.push('会话时间落在「昨天」');
    }
    if (Date.now() - conversation.lastAt < 86_400_000) {
      score += 10;
      reasons.push('最近 24 小时内聊过');
    }
    if (score === 0) continue;
    candidates.push({
      kind: 'conversation',
      id: conversation.id,
      title: conversation.title,
      lastAt: conversation.lastAt,
      score,
      snippet: snippet.slice(0, 200),
      reasons,
      state: conversation.status === 'archived' ? 'abandoned' : 'open',
    });
  }

  // ---- 主题候选（未解决问题所在处） ------------------------------------------
  const topics = sqlite.prepare(`SELECT id, title, exploring_question AS exploringQuestion,
      updated_at AS lastAt, archived_at AS archivedAt
    FROM topics ORDER BY updated_at DESC LIMIT 20`).all() as Array<{
      id: string; title: string; exploringQuestion: string | null; lastAt: number; archivedAt: number | null;
    }>;
  for (const topic of topics) {
    if (input.excludeTopicId && topic.id === input.excludeTopicId) continue;
    const haystack = `${topic.title}\n${topic.exploringQuestion ?? ''}`.toLowerCase();
    const hits = terms.filter((term) => haystack.includes(term));
    const reasons: string[] = [];
    let score = 0;
    if (hits.length > 0) {
      score += Math.min(60, hits.length * 20);
      reasons.push(`命中检索词：${hits.slice(0, 4).join('、')}`);
    }
    if (wantsYesterday && topic.lastAt >= yesterday.from && topic.lastAt < yesterday.to) {
      score += 30;
      reasons.push('主题昨天有更新');
    }
    if (topic.exploringQuestion) {
      score += 15;
      reasons.push('仍有未解决的问题');
    }
    if (score === 0) continue;
    candidates.push({
      kind: 'topic',
      id: topic.id,
      title: topic.title,
      lastAt: topic.lastAt,
      score,
      snippet: (topic.exploringQuestion ?? '').slice(0, 200),
      reasons,
      state: topic.archivedAt !== null ? 'abandoned' : 'open',
    });
  }

  candidates.sort((a, b) => b.score - a.score || b.lastAt - a.lastAt);
  const ranked = candidates.slice(0, limit);
  const open = ranked.filter((candidate) => candidate.state === 'open');
  const abandoned = ranked.filter((candidate) => candidate.state === 'abandoned');

  if (ranked.length === 0) {
    evidence.push('检索了会话与主题，没有找到任何可对应的历史');
    return { status: 'none', question: null, candidates: [], chosen: null, evidence, terms };
  }
  if (open.length === 0) {
    evidence.push('找到的对象都已被归档/放弃，按规则不自动恢复');
    return {
      status: 'abandoned_only',
      question: `这些历史对象你已经归档或放弃了：${abandoned.map((item) => `「${item.title}」`).join('、')}。`
        + '我不会自动接着做；如果你想重新开始，请明确说一句。',
      candidates: abandoned,
      chosen: null,
      evidence,
      terms,
    };
  }

  const top = open[0]!;
  const second = open[1];
  // 只有当首选明显领先（≥20 分差）时才自动恢复；否则问用户。
  const decisive = top.score >= 40 && (!second || top.score - second.score >= 20);
  if (decisive && open.length === 1) {
    evidence.push(`唯一候选「${top.title}」分数 ${top.score}，可直接恢复`);
    return { status: 'resolved', question: null, candidates: ranked, chosen: top, evidence, terms };
  }
  if (decisive) {
    evidence.push(`首选「${top.title}」领先足够（${top.score} vs ${second.score}），可恢复`);
    return { status: 'resolved', question: null, candidates: ranked, chosen: top, evidence, terms };
  }
  const labels = open.slice(0, 4).map((item) => `「${item.title}」`).join('、');
  evidence.push('存在多个合理候选或证据不足，需用户确认');
  return {
    status: 'needs_confirmation',
    question: `你说的「继续/上次」可能指：${labels}。你指的是哪一个？（我不会替你猜。）`,
    candidates: ranked,
    chosen: null,
    evidence,
    terms,
  };
}
