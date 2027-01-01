/**
 * 统一意图路由（TASK-009A §07）。
 *
 * 原则：确定性优先。
 *  1. 用户显式指定 intent → 直接采用（confidence='explicit'）
 *  2. 当前页面/主题/计划等场景信号 → 加权
 *  3. 自然语言关键词 → 加权
 *  4. 多个意图并存时保留全部，主意图按优先级
 *  5. 无法唯一确定且涉及"改什么"时 → needsConfirmation，**不猜**
 *
 * 不调用模型。**不用意图分类错误去触发业务写入**——写入权限另有服务端校验。
 */
import { sqlite } from '../db/db';

export const INTENTS = [
  'chat', 'capture', 'discuss', 'explore', 'plan', 'schedule',
  'recall', 'practice', 'reflect', 'research', 'knowledge', 'memory',
] as const;
export type Intent = (typeof INTENTS)[number];

/** 与既有 conversationInput.mode 的兼容映射。 */
export const LEGACY_MODES = ['capture', 'discuss', 'explore', 'plan', 'recall', 'review'] as const;
export type LegacyMode = (typeof LEGACY_MODES)[number];

export type IntentCandidate = { intent: Intent; score: number; signals: string[] };

export type IntentResolution = {
  intent: Intent;
  /** 本次识别到的其他意图（同一请求可能同时包含多个）。 */
  others: IntentCandidate[];
  confidence: 'explicit' | 'high' | 'low';
  needsConfirmation: boolean;
  /** 需要确认时要问的问题。 */
  question: string | null;
  /** 歧义时可选的真实对象（只查当前账号自己的数据）。 */
  candidates: Array<{ kind: 'topic' | 'plan' | 'conversation'; id: string; title: string }>;
  signals: string[];
};

type Rule = { intent: Intent; pattern: RegExp; weight: number };

// 关键词规则：覆盖常见自然表达（含日常需求拆解、优先级清单与时段规划）。
const RULES: Rule[] = [
  { intent: 'capture', pattern: /^(记下|记录一下|帮我记|存一下)/, weight: 60 },
  { intent: 'plan', pattern: /(计划|规划|需求|拆解|拆一下|优先级|待办|清单|拆分步骤|怎么安排|怎么做|思路|方案|路线图|今天干嘛|今天做什么|安排一下今天)/, weight: 55 },
  { intent: 'schedule', pattern: /(日程|排期|时段|上午|下午|晚上|什么时候有空|安排时间|规划时间|时间规划|调一下时间|改到.*点)/, weight: 55 },
  { intent: 'recall', pattern: /(我上次|之前那次|以前试过|我说过|我记录过|翻一下.*记录)/, weight: 55 },
  { intent: 'practice', pattern: /(实验|调试|没成功|失败|跑不通|报错|效果不好|做不出来)/, weight: 45 },
  { intent: 'reflect', pattern: /(复盘|回顾|总结一下|这段时间|学到了什么)/, weight: 50 },
  { intent: 'research', pattern: /(查一下|找.*资料|有哪些.*项目|搜一下|文献|论文|开源项目)/, weight: 50 },
  { intent: 'knowledge', pattern: /(有什么关系|关联|之间的联系|串起来)/, weight: 45 },
  { intent: 'memory', pattern: /(记住|我的偏好|长期目标|以后都)/, weight: 50 },
  { intent: 'explore', pattern: /(探索|随便聊聊.*方向|还有哪些可能)/, weight: 35 },
  { intent: 'discuss', pattern: /(你觉得|你怎么看|帮我想|一起想想|帮我分析|帮我看|帮我整理|理一下|头绪|怎么办|建议|对比|选哪个|优化|改进|梳理)/, weight: 30 },
];

/** 页面 → 意图的确定性映射（前端给的 page 只作提示，不作权限）。 */
const PAGE_HINTS: Record<string, { intent: Intent; weight: number }> = {
  topic: { intent: 'discuss', weight: 25 },
  plan: { intent: 'plan', weight: 35 },
  schedule: { intent: 'schedule', weight: 35 },
  attempt: { intent: 'practice', weight: 35 },
  review: { intent: 'reflect', weight: 35 },
  resource: { intent: 'research', weight: 25 },
  memory: { intent: 'memory', weight: 35 },
  ask: { intent: 'recall', weight: 30 },
};

const CONTINUE = /^(继续|接着|往下|然后呢|继续说|go on|continue)/i;

export type ResolveInput = {
  input: string;
  /** 用户显式指定。 */
  intent?: Intent;
  /** 兼容旧字段。 */
  mode?: string;
  page?: string;
  topicId?: string | null;
  planId?: string | null;
};

const MODE_TO_INTENT: Record<string, Intent> = {
  capture: 'capture', discuss: 'discuss', explore: 'explore',
  plan: 'plan', recall: 'recall', review: 'reflect',
};

export function resolveIntent(input: ResolveInput): IntentResolution {
  const text = input.input.trim();
  const signals: string[] = [];

  // 1. 显式指定最高优先
  const explicit = input.intent ?? (input.mode ? MODE_TO_INTENT[input.mode] : undefined);
  if (explicit) {
    return {
      intent: explicit, others: [], confidence: 'explicit', needsConfirmation: false,
      question: null, candidates: [], signals: [`用户显式指定：${explicit}`],
    };
  }

  const scores = new Map<Intent, IntentCandidate>();
  const add = (intent: Intent, weight: number, signal: string) => {
    const existing = scores.get(intent);
    if (existing) {
      existing.score += weight;
      existing.signals.push(signal);
    } else {
      scores.set(intent, { intent, score: weight, signals: [signal] });
    }
  };

  for (const rule of RULES) {
    if (rule.pattern.test(text)) add(rule.intent, rule.weight, `关键词命中 ${rule.pattern.source.slice(0, 24)}`);
  }

  if (input.page && PAGE_HINTS[input.page]) {
    const hint = PAGE_HINTS[input.page]!;
    add(hint.intent, hint.weight, `当前页面 ${input.page}`);
  }

  if (input.topicId) add('discuss', 20, '已指定主题');

  // 2. 主题内说「继续」→ 恢复该主题，这是最确定的一类
  if (CONTINUE.test(text) && input.topicId) {
    signals.push('主题内继续指令');
    return {
      intent: 'discuss', others: [], confidence: 'high', needsConfirmation: false,
      question: null, candidates: [], signals: [...signals, '恢复指定主题的真实状态'],
    };
  }

  // 3. 仅在用户输入很短的纯「继续」口令且未指定对象时才追问，避免截胡带具体新需求的长句
  if (CONTINUE.test(text) && text.length <= 16 && !/[：:\n]/.test(text) && !input.topicId && !input.planId) {
    const topics = sqlite.prepare(`SELECT id, title FROM topics
      WHERE archived_at IS NULL ORDER BY updated_at DESC LIMIT 5`)
      .all() as Array<{ id: string; title: string }>;
    if (topics.length >= 1) {
      return {
        intent: 'discuss', others: [], confidence: 'low', needsConfirmation: true,
        question: topics.length === 1
          ? `你是想接着「${topics[0]!.title}」继续吗？`
          : `你想接着哪个继续？我看到：${topics.map((topic) => `「${topic.title}」`).join('、')}`,
        candidates: topics.map((topic) => ({ kind: 'topic' as const, id: topic.id, title: topic.title })),
        signals: [...signals, '存在多个可能主题，不擅自选择'],
      };
    }
  }

  const ranked = [...scores.values()].sort((a, b) => b.score - a.score || a.intent.localeCompare(b.intent));
  const top = ranked[0];
  if (!top || top.score < 25) {
    return {
      intent: 'chat', others: ranked.slice(0, 3), confidence: 'low', needsConfirmation: false,
      question: null, candidates: [], signals: [...signals, '未命中明确意图，按普通交流处理'],
    };
  }

  // 分数接近且涉及不同能力 → 低置信，但**不阻塞**，只做提示（不猜业务对象）
  const second = ranked[1];
  const close = second !== undefined && top.score - second.score <= 5;
  return {
    intent: top.intent,
    others: ranked.slice(1, 4),
    confidence: close ? 'low' : 'high',
    needsConfirmation: false,
    question: null,
    candidates: [],
    signals: [...signals, ...top.signals],
  };
}

export function toLegacyMode(intent: Intent): LegacyMode {
  switch (intent) {
    case 'capture': return 'capture';
    case 'plan': return 'plan';
    case 'recall': return 'recall';
    case 'reflect': return 'review';
    case 'explore': return 'explore';
    case 'chat': return 'discuss';
    default: return 'discuss';
  }
}
