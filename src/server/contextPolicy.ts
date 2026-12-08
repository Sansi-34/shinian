/**
 * ContextPolicy：按场景决定「读哪些来源、各占多少预算」。
 *
 * 目标不是让所有场景读同样的数据，而是让日程协调别去翻全部历史、
 * 让普通问答别被一堆无关记忆淹没。
 *
 * 场景判定完全基于确定性规则（既有 mode + 是否给了 topicId/planId），
 * 不额外调用模型（§4：不要为每次输入增加大模型调用）。
 */
export type Scene =
  | 'general'
  | 'discussion'
  | 'planning'
  | 'scheduling'
  | 'recall'
  | 'topic_continue'
  | 'review'
  | 'knowledge_explore';

/**
 * 来源键（DESKTOP-003D §06）。
 *
 * `conversation` 指**当前会话短期上下文**，与 `memory`（跨会话长期记忆）严格区分：
 * 二者预算、授权与失效规则都不同，不得互相顶替。
 * `tools` 指工具返回结果——它是资料，不是用户事实，单独计配额、单独标注。
 */
export type SourceKey = 'conversation' | 'topic_state' | 'memory' | 'records' | 'graph' | 'tools';

export type SourceBudget = { enabled: boolean; maxItems: number; maxChars: number };

export type ContextPolicy = {
  scene: Scene;
  /** 为什么判定成这个场景，便于调试。 */
  reason: string;
  sources: Record<SourceKey, SourceBudget>;
  /** 全局上限（条数与字符）。 */
  total: { maxItems: number; maxChars: number };
  /** 知识网络扩展深度；0 表示不扩展。 */
  graphDepth: 0 | 1 | 2;
};

const off: SourceBudget = { enabled: false, maxItems: 0, maxChars: 0 };
const on = (maxItems: number, maxChars: number): SourceBudget => ({ enabled: true, maxItems, maxChars });

export type PolicyInput = {
  mode?: string;
  topicId?: string | null;
  planId?: string | null;
  /** 调用方显式声明的场景（例如日程协调器），优先于推断。 */
  scene?: Scene;
};

export function resolvePolicy(input: PolicyInput): ContextPolicy {
  const scene = input.scene ?? inferScene(input);
  const reason = input.scene ? '调用方显式指定场景' : whyScene(input, scene);

  switch (scene) {
    case 'recall':
      // 历史信息检索：记录与记忆都要，图谱帮助发现关联记录。
      return {
        scene, reason,
        sources: {
          conversation: on(10, 3600), topic_state: on(2, 1200),
          memory: on(4, 3000), records: on(5, 5000), graph: on(3, 2400),
          tools: on(4, 4000),
        },
        total: { maxItems: 8, maxChars: 14000 },
        graphDepth: 1,
      };
    case 'knowledge_explore':
      // 知识探索：图谱是主角，记忆只做偏好补充。
      return {
        scene, reason,
        sources: {
          conversation: on(8, 2800), topic_state: on(2, 1200),
          memory: on(2, 1200), records: on(4, 3600), graph: on(4, 3600),
          tools: on(4, 4000),
        },
        total: { maxItems: 8, maxChars: 13000 },
        graphDepth: 2,
      };
    case 'planning':
      // 协同规划：以当前主题与计划为主，不翻全库历史。
      return {
        scene, reason,
        sources: {
          conversation: on(12, 4200), topic_state: on(4, 3600),
          memory: on(2, 1200), records: on(2, 1600), graph: off,
          tools: on(2, 2000),
        },
        total: { maxItems: 8, maxChars: 14000 },
        graphDepth: 0,
      };
    case 'scheduling':
      // 日程协调：只关心近期计划与实践，历史知识与图谱一律不读。
      return {
        scene, reason,
        sources: {
          conversation: on(8, 2800), topic_state: on(3, 2400),
          memory: on(1, 600), records: on(2, 1200), graph: off,
          tools: on(2, 1600),
        },
        total: { maxItems: 6, maxChars: 10000 },
        graphDepth: 0,
      };
    case 'review':
      // 阶段回顾：实践与经验为主，图谱无助于复盘，关闭。
      return {
        scene, reason,
        sources: {
          conversation: off, topic_state: on(2, 1200),
          memory: on(2, 1200), records: on(6, 6000), graph: off,
          tools: off,
        },
        total: { maxItems: 8, maxChars: 12000 },
        graphDepth: 0,
      };
    case 'topic_continue':
      // 继续主题：主题真实状态优先，历史记录补充。
      return {
        scene, reason,
        sources: {
          conversation: on(12, 4200), topic_state: on(4, 4800),
          memory: on(3, 1800), records: on(3, 3000), graph: on(2, 1600),
          tools: on(3, 3000),
        },
        total: { maxItems: 8, maxChars: 16000 },
        graphDepth: 1,
      };
    case 'discussion':
      // 自由讨论：记忆与记录都要，图谱轻量。
      return {
        scene, reason,
        sources: {
          conversation: on(12, 4200), topic_state: on(2, 1200),
          memory: on(3, 2400), records: on(4, 4000), graph: on(2, 1600),
          tools: on(2, 2000),
        },
        total: { maxItems: 8, maxChars: 14000 },
        graphDepth: 1,
      };
    case 'general':
    default:
      // 普通问题：不读长期记忆、不扩图谱，只有明确指定主题时才带主题状态。
      return {
        scene: 'general', reason,
        sources: {
          conversation: on(12, 4200),
          topic_state: input.topicId ? on(1, 1200) : off,
          memory: off, records: off, graph: off,
          tools: off,
        },
        total: { maxItems: 4, maxChars: 8000 },
        graphDepth: 0,
      };
  }
}

function inferScene(input: PolicyInput): Scene {
  const mode = (input.mode ?? '').toLowerCase();
  if (mode === 'recall') return 'recall';
  if (mode === 'explore') return input.topicId ? 'topic_continue' : 'knowledge_explore';
  if (mode === 'plan') return 'planning';
  if (mode === 'review') return 'review';
  if (mode === 'discuss') return input.topicId ? 'topic_continue' : 'discussion';
  if (mode === 'general' || mode === 'question') return 'general';
  // 未声明 mode 时，有主题就按继续主题处理，否则按普通讨论。
  if (input.topicId || input.planId) return 'topic_continue';
  return 'discussion';
}

function whyScene(input: PolicyInput, scene: Scene): string {
  if (input.topicId && (scene === 'topic_continue')) return '提供了 topicId，按继续主题处理';
  if (input.mode) return `由 mode=${input.mode} 推断`;
  return '无 mode 与主题，按普通讨论处理';
}
