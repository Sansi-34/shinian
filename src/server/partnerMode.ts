/**
 * AI 伙伴行为策略（DESKTOP-003C §05）。
 *
 * 设计前提：这**不是**四个独立 Agent 服务，而是一个统一伙伴下的四种行为策略。
 * 意图（intent）回答「用户在做什么」，伙伴模式（partner mode）回答「此刻我应该怎么陪」。
 * 二者正交：同一个 discuss 意图，可以是学习导师，也可以是自由交流伙伴。
 *
 * 硬约束（与 behaviorPolicy 一致，只收紧不放宽）：
 *  - 模式只能**收紧**主动性上限与行为集合，不能越权写入或创建任务；
 *  - 「学习导师」不得代替用户完成学习（不直接给成品作业答案）；
 *  - 「实践助手」不得把旧经验无条件套用到新环境（必须先确认环境条件）；
 *  - 「思考伙伴」不强制产出计划；
 *  - 「自由交流伙伴」不把闲聊转成效率任务。
 */
import type { Behavior, CompanionPolicy, Tone } from './behaviorPolicy';
import type { Intent } from './intentRouter';

export const PARTNER_MODES = ['auto', 'tutor', 'practice', 'thinking', 'free'] as const;
export type PartnerMode = (typeof PARTNER_MODES)[number];

/** 推断结果里实际生效的具体模式（auto 只是「让服务端推断」）。 */
export type ResolvedPartnerMode = Exclude<PartnerMode, 'auto'>;

export type PartnerProfile = {
  mode: ResolvedPartnerMode;
  /** 模式来源：用户显式指定 / 由意图确定性推断。 */
  source: 'user' | 'auto';
  /** 为什么是这个模式（可追溯，便于用户纠正）。 */
  reason: string;
  label: string;
  tone: Tone;
  /** 模式允许的行为集合；与实际策略取交集。 */
  behaviors: Behavior[];
  /** 模式下的主动性上限；与实际策略取较小值。 */
  maxInitiative: 0 | 1 | 2 | 3;
  /** 追加进系统提示的行为纪律（一条一句，便于审计）。 */
  rules: string[];
  /** 用户可读的模式说明。 */
  description: string;
};

const PROFILES: Record<ResolvedPartnerMode, Omit<PartnerProfile, 'mode' | 'source' | 'reason'>> = {
  tutor: {
    label: '学习导师',
    tone: 'technical',
    behaviors: ['answer', 'discuss', 'retrieve', 'options', 'state_limits'],
    maxInitiative: 1,
    description: '基于你已有的知识背景与允许使用的学习记录解释原理。',
    rules: [
      '先讲清原理与推理路径，再给结论；必要时用你已有的记录作为例子。',
      '不要替用户完成学习任务：不直接给出作业/练习的成品答案，改为提示思路、拆解步骤、反问关键点。',
      '区分「记录里写过的」「你推断的」「教科书常识」，不要把推断说成用户已经掌握。',
      '用户只是读了你的回答 ≠ 已掌握；不要宣称用户学会了什么。',
    ],
  },
  practice: {
    label: '实践与规划参谋',
    tone: 'supportive',
    behaviors: ['answer', 'discuss', 'retrieve', 'read_tools', 'options', 'propose', 'request_approval', 'state_limits'],
    maxInitiative: 2,
    description: '帮你拆解需求、理清轻重缓急、按时段排优先级，并结合实践条件给可执行方案。',
    rules: [
      '面对杂乱的需求或任务，直接帮你提炼核心目标、拆成 2–5 个具体可执行动作，并区分 P0 必做 / P1 推进 / P2 暂缓。',
      '安排时间优先按「上午必做 / 下午推进 / 晚上收尾 / 暂缓备选」给清单建议，留出缓冲，不强行卡死每一分钟。',
      '引用过去经验前确认当前条件异同；失败与卡点只分析原因与可行解法，不评价人。',
      '给出的方案属于建议草案，用户确认后才会真正写入日程或待办。',
    ],
  },
  thinking: {
    label: '思考伙伴',
    tone: 'open',
    behaviors: ['discuss', 'answer', 'options', 'retrieve', 'propose'],
    maxInitiative: 2,
    description: '帮你梳理想法、分析利弊、发现盲点与可执行方向。',
    rules: [
      '先直面核心问题给出清晰观点与结构化拆解，再用 1–2 个关键追问帮用户看清取舍。',
      '对比不同选项时明确写出各自代价与适用前提，不打太极、不套话。',
      '提出联想或建议时自然说明这是参考视角，最终由用户决定。',
    ],
  },
  free: {
    label: '自由交流伙伴',
    tone: 'neutral',
    behaviors: ['answer', 'discuss'],
    maxInitiative: 0,
    description: '陪你说说生活、兴趣、感受与日常，不必产出成果。',
    rules: [
      '不要把所有交流解释为效率、学习或成长任务。',
      '不主动提议计划、复盘或目标；用户没要求就不派任务。',
      '只做回应与陪伴；用户可以随时自己转向任何话题。',
    ],
  },
};

/** 意图 → 默认模式（确定性映射，不调用模型）。 */
const INTENT_MODE: Record<Intent, ResolvedPartnerMode> = {
  chat: 'free',
  capture: 'free',
  discuss: 'thinking',
  explore: 'thinking',
  reflect: 'thinking',
  plan: 'practice',
  schedule: 'practice',
  practice: 'practice',
  recall: 'tutor',
  research: 'tutor',
  knowledge: 'tutor',
  memory: 'thinking',
};

const LABELS: Record<PartnerMode, string> = {
  auto: '自动',
  tutor: '学习导师',
  practice: '实践助手',
  thinking: '思考伙伴',
  free: '自由交流伙伴',
};

/**
 * 解析本轮伙伴模式。
 * 用户显式指定永远优先（§05「用户可以主动指定或纠正当前模式」）；
 * 未指定时按意图确定性推断，并在响应里如实说明来源是 auto。
 */
export function resolvePartnerMode(input: {
  requested?: PartnerMode | null;
  intent: Intent;
  conversationMode?: PartnerMode | null;
}): PartnerProfile {
  const requested = input.requested && input.requested !== 'auto' ? input.requested : null;
  const inherited = input.conversationMode && input.conversationMode !== 'auto' ? input.conversationMode : null;
  if (requested) {
    return { ...PROFILES[requested], mode: requested, source: 'user', reason: '用户本轮显式指定' };
  }
  if (inherited) {
    return { ...PROFILES[inherited], mode: inherited, source: 'user', reason: '沿用本会话已选的伙伴模式' };
  }
  const mode = INTENT_MODE[input.intent];
  return { ...PROFILES[mode], mode, source: 'auto', reason: `按意图 ${input.intent} 推断` };
}

export function partnerModeLabel(mode: PartnerMode): string {
  return LABELS[mode];
}

/**
 * 把模式叠加到既有行为策略上：只做**交集与收紧**，绝不放宽。
 * 返回新对象，不修改入参（策略是共享的不可变数据）。
 */
export function applyPartnerMode(policy: CompanionPolicy, profile: PartnerProfile): CompanionPolicy {
  const behaviors = policy.behaviors.filter((behavior) => profile.behaviors.includes(behavior));
  const merged: Behavior[] = behaviors.length > 0 ? behaviors : policy.behaviors;
  return {
    ...policy,
    behaviors: merged,
    maxInitiative: Math.min(policy.maxInitiative, profile.maxInitiative) as CompanionPolicy['maxInitiative'],
    tone: profile.tone,
    notes: [...policy.notes, `伙伴模式：${profile.label}（${profile.source === 'user' ? '用户指定' : '自动推断'}）`],
  };
}

/** 系统提示里的一层：模式纪律（与六层提示词的第三层并列）。 */
export function partnerPromptLayer(profile: PartnerProfile): string {
  return [
    `当前伙伴模式：${profile.label}（${profile.description}）`,
    ...profile.rules.map((rule) => `- ${rule}`),
    '模式不是任务书：无论哪种模式，你都不得创建任务、修改用户目标或写入正式记忆。',
  ].join('\n');
}
