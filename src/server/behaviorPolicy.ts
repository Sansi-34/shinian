/**
 * 行为策略（TASK-009A §10/§11）。
 *
 * 把「意图」翻译成「本次 AI 可以做什么」，并且**写死主动性上限**：
 *  - 普通交流只能到 Level 1（联想过去记录），不得主动派任务；
 *  - 只有明确要求规划时才允许 Level 2（提草案）；
 *  - Level 3（正式写入）永远需要服务端确认流程，不在本模块授予。
 */
import type { Scene } from './contextPolicy';
import type { Intent } from './intentRouter';

/** §10 的行为集合。 */
export const BEHAVIORS = [
  'answer',           // A 直接回答
  'discuss',          // B 继续讨论
  'retrieve',         // C 检索历史记录
  'read_tools',       // D 调用只读工具
  'options',          // E 提供多个可选方案
  'propose',          // F 生成结构化建议草案
  'request_approval', // G 请求用户确认正式操作
  'state_limits',     // H 说明能力限制
  'ask',              // I 询问必要信息
] as const;
export type Behavior = (typeof BEHAVIORS)[number];

export type Tone = 'neutral' | 'technical' | 'open' | 'collaborative' | 'supportive';

export type CompanionPolicy = {
  intent: Intent;
  behaviors: Behavior[];
  /** 主动性上限：0 被动 / 1 联想 / 2 主动建议 / 3 确认后执行（本轮最高 2）。 */
  maxInitiative: 0 | 1 | 2 | 3;
  /** 交给 ContextEngine 的场景。 */
  scene: Scene;
  /** 是否注入长期记忆。 */
  allowMemory: boolean;
  /** 允许使用的工具 id 前缀（真实清单仍由 toolExecutor 决定）。 */
  toolScopes: string[];
  tone: Tone;
  /** 是否走有界工具循环（TASK-008C）而不是纯对话。 */
  useTools: boolean;
  notes: string[];
};

const base = {
  maxInitiative: 1 as const,
  allowMemory: true,
  toolScopes: [] as string[],
  useTools: false,
  notes: [] as string[],
};

export function policyFor(intent: Intent, options: { useMemory?: boolean } = {}): CompanionPolicy {
  const memoryAllowed = options.useMemory !== false;
  switch (intent) {
    case 'chat':
      // 普通交流：不读历史、不扩图谱、不拍任务。
      return {
        ...base, intent, behaviors: ['answer', 'discuss'], maxInitiative: 0,
        scene: 'general', allowMemory: false, tone: 'neutral',
        notes: ['普通交流不注入个人历史，也不派任务'],
      };
    case 'capture':
      // 记念头：确定性直记入口，不经过模型判断。
      return {
        ...base, intent, behaviors: ['answer', 'state_limits'], maxInitiative: 0,
        scene: 'general', allowMemory: false, tone: 'neutral',
        notes: ['直记由确定性接口完成，不需要 AI 重复判断'],
      };
    case 'discuss':
      return {
        ...base, intent, behaviors: ['discuss', 'answer', 'retrieve'], maxInitiative: 1,
        scene: 'discussion', allowMemory: memoryAllowed, tone: 'open',
      };
    case 'explore':
      return {
        ...base, intent, behaviors: ['discuss', 'options'], maxInitiative: 1,
        scene: 'knowledge_explore', allowMemory: memoryAllowed, tone: 'open',
      };
    case 'plan':
      // 只有明确要求规划，才允许提草案（Level 2）。
      return {
        ...base, intent, behaviors: ['options', 'propose', 'request_approval'],
        maxInitiative: 2, scene: 'planning', allowMemory: memoryAllowed, tone: 'collaborative',
        notes: ['只生成草案，正式计划必须由用户确认'],
      };
    case 'schedule':
      return {
        ...base, intent, behaviors: ['options', 'propose', 'request_approval'],
        maxInitiative: 2, scene: 'scheduling', allowMemory: memoryAllowed, tone: 'collaborative',
        toolScopes: ['internal.list_schedules'],
        notes: ['日程修改必须走授权确认，AI 不能直接改'],
      };
    case 'recall':
      // 已原生接入 SQLite FTS5 + 长期记忆 + 图谱检索，走流式上下文路径更精准且支持实时输出。
      return {
        ...base, intent, behaviors: ['retrieve', 'answer'], maxInitiative: 1,
        scene: 'recall', allowMemory: memoryAllowed, tone: 'neutral',
        toolScopes: ['internal.search_'], useTools: false,
      };
    case 'practice':
      // 实践与排查：走流式对话 + FTS5 召回与主题状态，避免被脆弱工具轮卡死。
      return {
        ...base, intent, behaviors: ['discuss', 'retrieve', 'options', 'propose'], maxInitiative: 2,
        scene: 'topic_continue', allowMemory: memoryAllowed, tone: 'supportive',
        toolScopes: ['internal.search_', 'internal.list_'], useTools: false,
        notes: ['失败分析针对过程与条件，不评价用户能力'],
      };
    case 'reflect':
      return {
        ...base, intent, behaviors: ['retrieve', 'options', 'propose'], maxInitiative: 2,
        scene: 'review', allowMemory: memoryAllowed, tone: 'neutral',
        toolScopes: ['internal.search_'], useTools: false,
        notes: ['回顾与复盘基于真实记录整理，由用户决定是否采纳'],
      };
    case 'research':
      return {
        ...base, intent, behaviors: ['read_tools', 'options', 'state_limits'],
        maxInitiative: 1, scene: 'knowledge_explore', allowMemory: memoryAllowed,
        tone: 'technical', toolScopes: ['internal.search_', 'mcp.'], useTools: true,
        notes: ['检索不可用时必须说明限制，不得编造来源'],
      };
    case 'knowledge':
      return {
        ...base, intent, behaviors: ['retrieve', 'read_tools', 'options'], maxInitiative: 1,
        scene: 'knowledge_explore', allowMemory: memoryAllowed, tone: 'technical',
        toolScopes: ['internal.search_knowledge', 'internal.get_related_knowledge'],
        useTools: true,
      };
    case 'memory':
      return {
        ...base, intent, behaviors: ['propose', 'request_approval', 'answer'],
        maxInitiative: 2, scene: 'general', allowMemory: memoryAllowed, tone: 'neutral',
        notes: ['记忆只能作为候选，用户确认后才生效'],
      };
    default:
      return { ...base, intent, behaviors: ['answer'], scene: 'general', tone: 'neutral' };
  }
}

/**
 * 主动性硬上限：本轮最高 Level 2。
 * Level 3 由服务端确认流程承担，不通过 AI 授予。
 */
export function clampInitiative(policy: CompanionPolicy): CompanionPolicy {
  if (policy.maxInitiative <= 2) return policy;
  return { ...policy, maxInitiative: 2, notes: [...policy.notes, '本轮主动性上限为 Level 2'] };
}
