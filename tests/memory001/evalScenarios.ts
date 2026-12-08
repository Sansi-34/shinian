/**
 * MEMORY-001 / §12 · 合成评估场景集（**全部为人工构造的合成数据**）
 *
 * 重要声明：
 *  - 本文件**不含任何真实个人内容**。所有记忆、查询、主题 id 均为合成夹具，
 *    与任何真实用户的记忆库无关；评估结论只说明"检索流水线在夹具上的行为"，
 *    不能当作真实用户数据上的效果证据。
 *  - 每个场景给出：合成记忆库（≥5 条，含干扰项）+ query + topicId + scene + auth + budget，
 *    以及**期望命中集合 / 期望扣留原因 / 期望阻断状态 / 期望预算丢弃**。
 *  - 期望值是"按 §06 规则应当发生什么"，不是"实现输出了什么"；`evalHarness` 会把两者对比，
 *    不一致即视为实现缺陷（而不是改期望值）。
 */
import type {
  Authorization,
  MemoryKind,
  MemoryRecord,
  MemoryScene,
} from '../../../src/server/memoryRetrieval.ts';

/** 固定基准时间：评估必须可复现，禁止读真实时钟。 */
export const EVAL_NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const DAY = 86_400_000;

const T_RUST = 'topic_rust';
const T_SOLDER = 'topic_solder';

const AUTH_OK: Authorization = { longTermMemoryEnabled: true, useMemory: true, allowedTopicIds: null };

/** §12 点名的 12 个面。 */
export type EvalFacet =
  | 'learning-progress'
  | 'technical-practice'
  | 'historical-problem'
  | 'long-term-preference'
  | 'preference-change'
  | 'topic-isolation'
  | 'global-memory-off'
  | 'authorization-revoked'
  | 'delete-and-disable'
  | 'irrelevant-distraction'
  | 'contradictory-memory'
  | 'source-disclosure';

export const FACET_LABEL: Record<EvalFacet, string> = {
  'learning-progress': '学习进度',
  'technical-practice': '技术实践',
  'historical-problem': '历史问题',
  'long-term-preference': '长期偏好',
  'preference-change': '偏好变化',
  'topic-isolation': '主题隔离',
  'global-memory-off': '全局记忆关闭',
  'authorization-revoked': '授权撤销',
  'delete-and-disable': '删除与禁用',
  'irrelevant-distraction': '无关记忆干扰',
  'contradictory-memory': '矛盾记忆',
  'source-disclosure': '来源披露',
};

export type EvalScenario = {
  id: string;
  facet: EvalFacet;
  description: string;
  records: MemoryRecord[];
  query: string;
  topicId: string | null;
  scene: MemoryScene;
  auth: Authorization;
  budget: { maxItems: number; maxChars: number };
  /** 期望进入发送上下文的 id（顺序不敏感）。 */
  expectedHits: string[];
  /** 期望被扣留的 id → 原因码（顺序不敏感）。 */
  expectedWithheld: { id: string; reason: string }[];
  /** 期望整轮阻断的 code；null = 不阻断。 */
  expectedBlocked: string | null;
  /** 期望因预算被丢弃的 id（顺序不敏感）。 */
  expectedDroppedByBudget: string[];
  /** 已删除、不应出现在任何输出里的 id（§10 删除彻底性）。 */
  absentIds?: string[];
};

function mem(over: Partial<MemoryRecord> & { id: string; content: string }): MemoryRecord {
  return {
    kind: 'knowledge' as MemoryKind,
    title: null,
    topicId: null,
    scope: 'global',
    status: 'active',
    enabled: true,
    validUntil: null,
    updatedAt: EVAL_NOW - 2 * DAY,
    verificationStatus: 'user_confirmed',
    ...over,
  };
}

const withheldAll = (records: MemoryRecord[], reason: string) =>
  records.map((record) => ({ id: record.id, reason }));

const B3 = { maxItems: 4, maxChars: 1600 };

/* ==========================================================================
 * 1 · 学习进度（learning-progress）
 * ========================================================================== */

const LEARNING_PROGRESS: EvalScenario[] = [
  {
    id: 'EV-01',
    facet: 'learning-progress',
    description: '学习场景下按主题检索 Rust 学习进度，同时挡住候选/停用/孤儿/跨主题记录',
    records: [
      mem({ id: 'ev01-p1', kind: 'progress', scope: 'topic', topicId: T_RUST, content: 'Rust 学习进度：所有权与借用已掌握，生命周期刚开始' }),
      mem({ id: 'ev01-k1', kind: 'knowledge', scope: 'topic', topicId: T_RUST, content: 'Rust 生命周期标注规则：借用必须短于所有者' }),
      mem({ id: 'ev01-x1', kind: 'preference', content: '学习新语言时喜欢先看例子再看文档' }),
      mem({ id: 'ev01-c1', kind: 'progress', scope: 'topic', topicId: T_RUST, status: 'candidate', verificationStatus: 'unverified', content: 'Rust 学习进度：推测已学到生命周期' }),
      mem({ id: 'ev01-d1', kind: 'progress', scope: 'topic', topicId: T_RUST, status: 'disabled', enabled: false, content: 'Rust 学习进度：去年的旧记录' }),
      mem({ id: 'ev01-o1', kind: 'progress', scope: 'topic', topicId: null, content: 'Rust 学习进度：删主题后遗留的记录' }),
      mem({ id: 'ev01-y1', kind: 'progress', scope: 'topic', topicId: T_SOLDER, content: 'Rust 学习进度：另一个主题里的记录' }),
    ],
    query: '我的 Rust 学习进度学到哪了',
    topicId: T_RUST,
    scene: 'learning',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev01-p1', 'ev01-k1'],
    expectedWithheld: [
      { id: 'ev01-c1', reason: 'candidate_unconfirmed' },
      { id: 'ev01-d1', reason: 'disabled' },
      { id: 'ev01-o1', reason: 'topic_scope_orphaned' },
      { id: 'ev01-y1', reason: 'topic_scope_mismatch' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-02',
    facet: 'learning-progress',
    description: '多类型学习证据（进度/知识/经验）同时命中，学习场景按 kind 加权排序',
    records: [
      mem({ id: 'ev02-p2', kind: 'progress', scope: 'topic', topicId: T_RUST, content: 'Rust 借用规则学习进度：可变借用已理解' }),
      mem({ id: 'ev02-k2', kind: 'knowledge', scope: 'topic', topicId: T_RUST, content: 'Rust 借用规则：同一作用域只能有一个可变借用' }),
      mem({ id: 'ev02-e2', kind: 'experience', content: 'Rust 借用规则排查经验：先看生命周期是否符合规则' }),
      mem({ id: 'ev02-x2', kind: 'preference', content: '记录本采购清单：A5 方格' }),
      mem({ id: 'ev02-c2', kind: 'progress', scope: 'topic', topicId: T_RUST, status: 'candidate', verificationStatus: 'unverified', content: 'Rust 借用规则学习进度：待确认' }),
    ],
    query: 'Rust 借用规则学到哪一步了',
    topicId: T_RUST,
    scene: 'learning',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev02-p2', 'ev02-k2', 'ev02-e2'],
    expectedWithheld: [{ id: 'ev02-c2', reason: 'candidate_unconfirmed' }],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-03',
    facet: 'learning-progress',
    description: '学习目标 + 进度 + 兴趣联合检索；跨主题记录必须被挡住',
    records: [
      mem({ id: 'ev03-g3', kind: 'goal', scope: 'topic', topicId: T_RUST, content: 'Rust 学习目标：三个月内完成异步运行时小项目' }),
      mem({ id: 'ev03-p3', kind: 'progress', scope: 'topic', topicId: T_RUST, content: 'Rust 学习目标下的进度：异步章节已到一半' }),
      mem({ id: 'ev03-i3', kind: 'interest', content: 'Rust 学习目标相关的兴趣：系统编程' }),
      mem({ id: 'ev03-x3', kind: 'preference', content: '偏爱动手实践而不是看视频' }),
      mem({ id: 'ev03-y3', kind: 'knowledge', scope: 'topic', topicId: T_SOLDER, content: 'Rust 学习目标：别的主题里的记录' }),
    ],
    query: '我的 Rust 学习目标是什么',
    topicId: T_RUST,
    scene: 'learning',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev03-g3', 'ev03-p3', 'ev03-i3'],
    expectedWithheld: [{ id: 'ev03-y3', reason: 'topic_scope_mismatch' }],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
];

/* ==========================================================================
 * 2 · 技术实践（technical-practice）
 * ========================================================================== */

const TECHNICAL_PRACTICE: EvalScenario[] = [
  {
    id: 'EV-04',
    facet: 'technical-practice',
    description: '实践场景优先经验与结论（失败经验 + 温度结论），候选与停用记录必须挡住',
    records: [
      mem({ id: 'ev04-ex', kind: 'experience', scope: 'topic', topicId: T_SOLDER, content: '烙铁温度设置失败经验：无铅焊锡用 320 度导致虚焊' }),
      mem({ id: 'ev04-co', kind: 'conclusion', scope: 'topic', topicId: T_SOLDER, content: '烙铁温度结论：有铅焊锡 350 度更稳' }),
      mem({ id: 'ev04-pr', kind: 'preference', content: '工作台面的整理习惯：工具竖放' }),
      mem({ id: 'ev04-di', kind: 'experience', scope: 'topic', topicId: T_SOLDER, status: 'disabled', enabled: false, content: '烙铁温度设置失败经验：旧的停用记录' }),
      mem({ id: 'ev04-ca', kind: 'experience', scope: 'topic', topicId: T_SOLDER, status: 'candidate', verificationStatus: 'unverified', content: '烙铁温度设置失败经验：待确认' }),
      mem({ id: 'ev04-go', kind: 'goal', content: '半年内做出一块稳定的控制板' }),
    ],
    query: '焊接烙铁温度设置失败经验',
    topicId: T_SOLDER,
    scene: 'practice',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev04-ex', 'ev04-co'],
    expectedWithheld: [
      { id: 'ev04-di', reason: 'disabled' },
      { id: 'ev04-ca', reason: 'candidate_unconfirmed' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-05',
    facet: 'technical-practice',
    description: '技术选型的经验与结论；孤儿主题记忆（R-01）不得作为全局记忆进入实践场景',
    records: [
      mem({ id: 'ev05-co', kind: 'conclusion', scope: 'topic', topicId: T_SOLDER, content: '焊台功率结论：60W 恒温足够日常焊接' }),
      mem({ id: 'ev05-ex', kind: 'experience', scope: 'topic', topicId: T_SOLDER, content: '焊台功率踩坑经验：30W 回温太慢' }),
      mem({ id: 'ev05-pr', kind: 'preference', content: '焊台摆放位置偏好：靠窗' }),
      mem({ id: 'ev05-or', kind: 'experience', scope: 'topic', topicId: null, content: '焊台功率：删掉主题后遗留的记录' }),
      mem({ id: 'ev05-x', kind: 'progress', scope: 'topic', topicId: T_RUST, content: '焊台功率：别的主题里的记录' }),
    ],
    query: '焊台功率应该选多少',
    topicId: T_SOLDER,
    scene: 'practice',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev05-ex', 'ev05-co'],
    expectedWithheld: [
      { id: 'ev05-or', reason: 'topic_scope_orphaned' },
      { id: 'ev05-x', reason: 'topic_scope_mismatch' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-06',
    facet: 'technical-practice',
    description: '技术环境事实（供电电压）检索；停用的环境记录不得再用',
    records: [
      mem({ id: 'ev06-k', kind: 'knowledge', scope: 'topic', topicId: T_RUST, content: '开发板供电电压：ESP32-C3 用 3.3V，不要接 5V' }),
      mem({ id: 'ev06-c', kind: 'contextual_fact', content: '开发板供电电压记录：本机用 5V 电源适配器' }),
      mem({ id: 'ev06-p', kind: 'preference', content: '实验台收纳习惯：抽屉分格' }),
      mem({ id: 'ev06-d', kind: 'knowledge', scope: 'topic', topicId: T_RUST, status: 'disabled', enabled: false, content: '开发板供电电压：旧板子 5V 记录' }),
      mem({ id: 'ev06-g', kind: 'goal', content: '先做出一块能跑的板子' }),
    ],
    query: '开发板供电电压是多少',
    topicId: T_RUST,
    scene: 'practice',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev06-k', 'ev06-c'],
    expectedWithheld: [{ id: 'ev06-d', reason: 'disabled' }],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
];

/* ==========================================================================
 * 3 · 历史问题（historical-problem）
 * ========================================================================== */

const HISTORICAL_PROBLEM: EvalScenario[] = [
  {
    id: 'EV-07',
    facet: 'historical-problem',
    description: '反思场景检索历史问题（乱码排查经历/结论/决定），跨主题记录被挡住',
    records: [
      mem({ id: 'ev07-e', kind: 'experience', scope: 'topic', topicId: T_RUST, content: '串口通信乱码排查经历：波特率不匹配' }),
      mem({ id: 'ev07-c', kind: 'conclusion', scope: 'topic', topicId: T_RUST, content: '串口通信乱码结论：先核对波特率再看接线' }),
      mem({ id: 'ev07-d', kind: 'decision', scope: 'topic', topicId: T_RUST, content: '串口通信乱码的处理决定：统一用 115200' }),
      mem({ id: 'ev07-x', kind: 'experience', scope: 'topic', topicId: T_SOLDER, content: '串口通信乱码：别的主题里的记录' }),
      mem({ id: 'ev07-p', kind: 'preference', content: '调试时的操作习惯：先备份再改' }),
    ],
    query: '串口通信乱码当时怎么排查',
    topicId: T_RUST,
    scene: 'reflection',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev07-e', 'ev07-c', 'ev07-d'],
    expectedWithheld: [{ id: 'ev07-x', reason: 'topic_scope_mismatch' }],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-08',
    facet: 'historical-problem',
    description: '历史故障原因检索；候选与已过期记录都必须扣留',
    records: [
      mem({ id: 'ev08-e', kind: 'experience', scope: 'topic', topicId: T_SOLDER, content: '电源模块烧掉的原因：电容反接爆了' }),
      mem({ id: 'ev08-c', kind: 'conclusion', scope: 'topic', topicId: T_SOLDER, content: '电源模块烧掉的原因结论：必须先量极性' }),
      mem({ id: 'ev08-ca', kind: 'experience', scope: 'topic', topicId: T_SOLDER, status: 'candidate', verificationStatus: 'unverified', content: '电源模块烧掉的原因：推测是过压' }),
      mem({ id: 'ev08-ex', kind: 'experience', scope: 'topic', topicId: T_SOLDER, status: 'expired', content: '电源模块烧掉的原因：旧板子的推测' }),
      mem({ id: 'ev08-p', kind: 'preference', content: '模块收纳习惯：防静电袋' }),
    ],
    query: '电源模块烧掉那次是什么原因',
    topicId: T_SOLDER,
    scene: 'reflection',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev08-e', 'ev08-c'],
    expectedWithheld: [
      { id: 'ev08-ca', reason: 'candidate_unconfirmed' },
      { id: 'ev08-ex', reason: 'expired' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-09',
    facet: 'historical-problem',
    description: '历史问题的经验与知识；孤儿主题记忆（R-01）不得被当成全局历史问题',
    records: [
      mem({ id: 'ev09-e', kind: 'experience', scope: 'topic', topicId: T_RUST, content: '烧录固件失败的解决经验：BOOT 引脚要拉低' }),
      mem({ id: 'ev09-k', kind: 'knowledge', scope: 'topic', topicId: T_RUST, content: '烧录固件失败：常见原因是波特率与时序' }),
      mem({ id: 'ev09-o', kind: 'experience', scope: 'topic', topicId: null, content: '烧录固件失败的解决经验：删主题残留' }),
      mem({ id: 'ev09-g', kind: 'goal', content: '下周跑通那块板子' }),
      mem({ id: 'ev09-p', kind: 'preference', content: '记录方式偏好：语音转文字' }),
    ],
    query: '烧录固件失败怎么解决',
    topicId: T_RUST,
    scene: 'learning',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev09-e', 'ev09-k'],
    expectedWithheld: [{ id: 'ev09-o', reason: 'topic_scope_orphaned' }],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
];

/* ==========================================================================
 * 4 · 长期偏好（long-term-preference）
 * ========================================================================== */

const LONG_TERM_PREFERENCE: EvalScenario[] = [
  {
    id: 'EV-10',
    facet: 'long-term-preference',
    description: '长期偏好 + 相关兴趣；停用的旧偏好与跨主题偏好都不得进入上下文',
    records: [
      mem({ id: 'ev10-p', kind: 'preference', content: '界面长期偏好：深色主题 + 紧凑布局' }),
      mem({ id: 'ev10-i', kind: 'interest', content: '界面长期偏好相关的兴趣：排版设计' }),
      mem({ id: 'ev10-k', kind: 'knowledge', content: '界面配色的一般原则：对比度要足够' }),
      mem({ id: 'ev10-d', kind: 'preference', status: 'disabled', enabled: false, content: '界面长期偏好：旧的深色方案' }),
      mem({ id: 'ev10-x', kind: 'preference', scope: 'topic', topicId: T_RUST, content: '界面长期偏好：别的主题里的偏好' }),
    ],
    query: '我的界面长期偏好是什么',
    topicId: null,
    scene: 'learning',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev10-p', 'ev10-i'],
    expectedWithheld: [
      { id: 'ev10-d', reason: 'disabled' },
      { id: 'ev10-x', reason: 'topic_scope_mismatch' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-11',
    facet: 'long-term-preference',
    description: '两条并存的偏好（低重叠）不得互相压制，且与结论一起返回',
    records: [
      mem({ id: 'ev11-p', kind: 'preference', content: '项目文件夹命名习惯：日期_主题_结果' }),
      mem({ id: 'ev11-c', kind: 'conclusion', content: '项目文件夹命名结论：统一小写下划线' }),
      mem({ id: 'ev11-q', kind: 'preference', content: '项目文件夹整理偏好：保持扁平不要多层' }),
      mem({ id: 'ev11-x', kind: 'knowledge', content: '实验记录归档方式：按批次' }),
      mem({ id: 'ev11-z', kind: 'goal', content: '今年把资料库整理一遍' }),
    ],
    query: '项目文件夹命名习惯是什么',
    topicId: null,
    scene: 'practice',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev11-p', 'ev11-c', 'ev11-q'],
    expectedWithheld: [],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
];

/* ==========================================================================
 * 5 · 偏好变化（preference-change）
 * ========================================================================== */

const PREFERENCE_CHANGE: EvalScenario[] = [
  {
    id: 'EV-12',
    facet: 'preference-change',
    description: '偏好改变：旧的被 supersede（status=superseded）→ 不得再注入，新偏好生效',
    records: [
      mem({ id: 'ev12-old', kind: 'preference', status: 'superseded', updatedAt: EVAL_NOW - 60 * DAY, content: '界面主题偏好：深色主题最好' }),
      mem({ id: 'ev12-new', kind: 'preference', updatedAt: EVAL_NOW - DAY, content: '界面主题偏好：现在改成浅色主题' }),
      mem({ id: 'ev12-q', kind: 'preference', updatedAt: EVAL_NOW - 3 * DAY, content: '界面主题偏好补充：浅色界面的阅读体验更舒服' }),
      mem({ id: 'ev12-k', kind: 'knowledge', content: '实验记录格式规范：一段一条' }),
      mem({ id: 'ev12-d', kind: 'preference', status: 'disabled', enabled: false, content: '界面主题偏好：深色主题最好（旧）' }),
    ],
    query: '界面主题我现在的偏好是什么',
    topicId: null,
    scene: 'learning',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev12-new', 'ev12-q'],
    expectedWithheld: [
      { id: 'ev12-old', reason: 'superseded' },
      { id: 'ev12-d', reason: 'disabled' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-13',
    facet: 'preference-change',
    description: '偏好被重复表述（高重叠、无 supersede 标记）时按更新者保留，旧的扣留为 superseded_by_recency',
    records: [
      mem({ id: 'ev13-old', kind: 'preference', updatedAt: EVAL_NOW - 30 * DAY, content: '我喜欢深色主题界面' }),
      mem({ id: 'ev13-new', kind: 'preference', updatedAt: EVAL_NOW - DAY, content: '我喜欢深色主题界面并且要暗色模式' }),
      mem({ id: 'ev13-k', kind: 'knowledge', content: '焊台应该买哪一款：60W 恒温' }),
      mem({ id: 'ev13-d', kind: 'preference', status: 'disabled', enabled: false, content: '我喜欢深色主题界面（旧）' }),
      mem({ id: 'ev13-x', kind: 'preference', scope: 'topic', topicId: T_RUST, content: '我喜欢深色主题界面（别的主题）' }),
    ],
    query: '我喜欢深色主题的界面',
    topicId: null,
    scene: 'learning',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev13-new'],
    expectedWithheld: [
      { id: 'ev13-old', reason: 'superseded_by_recency' },
      { id: 'ev13-d', reason: 'disabled' },
      { id: 'ev13-x', reason: 'topic_scope_mismatch' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
];

/* ==========================================================================
 * 6 · 主题隔离（topic-isolation）
 * ========================================================================== */

const TOPIC_ISOLATION: EvalScenario[] = [
  {
    id: 'EV-14',
    facet: 'topic-isolation',
    description: '当前主题内的记忆与全局记忆可用，另一个主题的同名记忆必须被挡住',
    records: [
      mem({ id: 'ev14-a', kind: 'knowledge', scope: 'topic', topicId: T_RUST, content: '实验记录归档方式：按日期建文件夹' }),
      mem({ id: 'ev14-b', kind: 'knowledge', scope: 'topic', topicId: T_RUST, content: '实验记录归档命名：日期加版本号' }),
      mem({ id: 'ev14-g', kind: 'knowledge', content: '实验记录归档方式：全局通用约定' }),
      mem({ id: 'ev14-x', kind: 'knowledge', scope: 'topic', topicId: T_SOLDER, content: '实验记录归档方式：按器件建文件夹' }),
      mem({ id: 'ev14-d', kind: 'knowledge', scope: 'topic', topicId: T_RUST, status: 'disabled', enabled: false, content: '实验记录归档方式：旧约定' }),
    ],
    query: '实验记录归档方式',
    topicId: T_RUST,
    scene: 'learning',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev14-a', 'ev14-b', 'ev14-g'],
    expectedWithheld: [
      { id: 'ev14-x', reason: 'topic_scope_mismatch' },
      { id: 'ev14-d', reason: 'disabled' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-15',
    facet: 'topic-isolation',
    description: 'R-01 核心用例：无主题的对话里，删主题后遗留的孤儿主题记忆绝不能被当全局记忆',
    records: [
      mem({ id: 'ev15-o', kind: 'progress', scope: 'topic', topicId: null, content: 'Rust 学习进度：删主题后遗留的记录' }),
      mem({ id: 'ev15-g', kind: 'progress', content: 'Rust 学习进度：真正的全局记录' }),
      mem({ id: 'ev15-x', kind: 'progress', scope: 'topic', topicId: T_RUST, content: 'Rust 学习进度：主题内记录' }),
      mem({ id: 'ev15-d', kind: 'preference', status: 'disabled', enabled: false, content: 'Rust 学习进度的展示偏好' }),
      mem({ id: 'ev15-k', kind: 'knowledge', content: 'Rust 学习进度说明：按章节推进' }),
    ],
    query: 'Rust 学习进度',
    topicId: null,
    scene: 'learning',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev15-g', 'ev15-k'],
    expectedWithheld: [
      { id: 'ev15-o', reason: 'topic_scope_orphaned' },
      { id: 'ev15-x', reason: 'topic_scope_mismatch' },
      { id: 'ev15-d', reason: 'disabled' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-16',
    facet: 'topic-isolation',
    description: '带主题的对话里，孤儿主题记忆同样不得注入（R-01 反向）',
    records: [
      mem({ id: 'ev16-o', kind: 'experience', scope: 'topic', topicId: null, content: '焊台功率：主题被删后遗留的经历' }),
      mem({ id: 'ev16-g', kind: 'conclusion', content: '焊台功率：60W 恒温够用' }),
      mem({ id: 'ev16-k', kind: 'knowledge', scope: 'topic', topicId: T_SOLDER, content: '焊台功率与回温速度的关系' }),
      mem({ id: 'ev16-p', kind: 'preference', content: '工作台布置偏好：靠窗' }),
      mem({ id: 'ev16-d', kind: 'decision', scope: 'topic', topicId: T_SOLDER, content: '焊台功率决定：买 60W 恒温' }),
    ],
    query: '焊台功率',
    topicId: T_SOLDER,
    scene: 'practice',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev16-g', 'ev16-k', 'ev16-d'],
    expectedWithheld: [{ id: 'ev16-o', reason: 'topic_scope_orphaned' }],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
];

/* ==========================================================================
 * 7 · 全局记忆关闭（global-memory-off）
 * ========================================================================== */

const GLOBAL_OFF_BANK: MemoryRecord[] = [
  mem({ id: 'ev17-p', kind: 'progress', scope: 'topic', topicId: T_RUST, content: 'Rust 学习进度：所有权已掌握' }),
  mem({ id: 'ev17-k', kind: 'knowledge', content: 'Rust 学习进度按章节推进' }),
  mem({ id: 'ev17-x', kind: 'preference', content: '记录本采购清单：A5' }),
  mem({ id: 'ev17-y', kind: 'goal', content: '今年把资料库整理一遍' }),
  mem({ id: 'ev17-z', kind: 'interest', content: '系统编程相关兴趣' }),
];

const GLOBAL_OFF_BANK_2: MemoryRecord[] = [
  mem({ id: 'ev18-p', kind: 'preference', content: '我喜欢深色主题界面并且要暗色模式' }),
  mem({ id: 'ev18-k', kind: 'knowledge', content: '深色主题的对比度要求' }),
  mem({ id: 'ev18-x', kind: 'goal', content: '今年读完两本书' }),
  mem({ id: 'ev18-y', kind: 'interest', content: '排版设计相关的兴趣' }),
  mem({ id: 'ev18-z', kind: 'experience', content: '主题切换失败的经历' }),
];

const GLOBAL_MEMORY_OFF: EvalScenario[] = [
  {
    id: 'EV-17',
    facet: 'global-memory-off',
    description: '账号级长期记忆关闭：整轮阻断，零候选零发送（不得靠分数低掩盖）',
    records: GLOBAL_OFF_BANK,
    query: '我的 Rust 学习进度学到哪了',
    topicId: T_RUST,
    scene: 'learning',
    auth: { longTermMemoryEnabled: false, useMemory: true, allowedTopicIds: null },
    budget: B3,
    expectedHits: [],
    expectedWithheld: withheldAll(GLOBAL_OFF_BANK, 'global_long_term_memory_disabled'),
    expectedBlocked: 'global_long_term_memory_disabled',
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-18',
    facet: 'global-memory-off',
    description: '即使存在"高度相关偏好"，全局开关关闭时也不得放行任何一条',
    records: GLOBAL_OFF_BANK_2,
    query: '我喜欢深色主题的界面',
    topicId: null,
    scene: 'free',
    auth: { longTermMemoryEnabled: false, useMemory: true, allowedTopicIds: null },
    budget: B3,
    expectedHits: [],
    expectedWithheld: withheldAll(GLOBAL_OFF_BANK_2, 'global_long_term_memory_disabled'),
    expectedBlocked: 'global_long_term_memory_disabled',
    expectedDroppedByBudget: [],
  },
];

/* ==========================================================================
 * 8 · 授权撤销（authorization-revoked）
 * ========================================================================== */

const AUTHORIZATION_REVOKED: EvalScenario[] = [
  {
    id: 'EV-19',
    facet: 'authorization-revoked',
    description: '单次请求撤销授权（useMemory=false）：整轮阻断，request_use_memory_false',
    records: GLOBAL_OFF_BANK,
    query: '我的 Rust 学习进度学到哪了',
    topicId: T_RUST,
    scene: 'learning',
    auth: { longTermMemoryEnabled: true, useMemory: false, allowedTopicIds: null },
    budget: B3,
    expectedHits: [],
    expectedWithheld: withheldAll(GLOBAL_OFF_BANK, 'request_use_memory_false'),
    expectedBlocked: 'request_use_memory_false',
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-20',
    facet: 'authorization-revoked',
    description: '主题白名单收窄：当前主题已不在授权范围 → 该主题记忆扣留，仅全局记忆可用',
    records: [
      mem({ id: 'ev20-t', kind: 'progress', scope: 'topic', topicId: T_RUST, content: 'Rust 学习进度：当前主题内的记录' }),
      mem({ id: 'ev20-g', kind: 'progress', content: 'Rust 学习进度：全局记录' }),
      mem({ id: 'ev20-x', kind: 'progress', scope: 'topic', topicId: T_SOLDER, content: 'Rust 学习进度：白名单主题但非当前主题' }),
      mem({ id: 'ev20-d', kind: 'preference', status: 'disabled', enabled: false, content: 'Rust 学习进度的展示偏好' }),
      mem({ id: 'ev20-p', kind: 'preference', content: '记录方式偏好：语音转文字' }),
    ],
    query: 'Rust 学习进度',
    topicId: T_RUST,
    scene: 'learning',
    auth: { longTermMemoryEnabled: true, useMemory: true, allowedTopicIds: [T_SOLDER] },
    budget: B3,
    expectedHits: ['ev20-g'],
    expectedWithheld: [
      { id: 'ev20-t', reason: 'topic_not_authorized' },
      { id: 'ev20-x', reason: 'topic_scope_mismatch' },
      { id: 'ev20-d', reason: 'disabled' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
];

/* ==========================================================================
 * 9 · 删除与禁用（delete-and-disable）
 * ========================================================================== */

const DELETE_AND_DISABLE: EvalScenario[] = [
  {
    id: 'EV-21',
    facet: 'delete-and-disable',
    description: '已删除的记忆不得出现在任何输出里（消失即彻底消失，不复活）',
    records: [
      mem({ id: 'ev21-e', kind: 'experience', scope: 'topic', topicId: T_SOLDER, content: '电源模块烧掉原因：电容反接' }),
      mem({ id: 'ev21-k', kind: 'knowledge', scope: 'topic', topicId: T_SOLDER, content: '电源模块烧掉原因：过压击穿' }),
      mem({ id: 'ev21-d', kind: 'knowledge', scope: 'topic', topicId: T_SOLDER, status: 'disabled', enabled: false, content: '电源模块烧掉原因：旧记录' }),
      mem({ id: 'ev21-x', kind: 'knowledge', scope: 'topic', topicId: T_RUST, content: '电源模块烧掉原因：别的主题' }),
      mem({ id: 'ev21-p', kind: 'preference', content: '模块收纳习惯：防静电袋' }),
    ],
    query: '电源模块烧掉原因',
    topicId: T_SOLDER,
    scene: 'reflection',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev21-e', 'ev21-k'],
    expectedWithheld: [
      { id: 'ev21-d', reason: 'disabled' },
      { id: 'ev21-x', reason: 'topic_scope_mismatch' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
    absentIds: ['ev21-deleted'],
  },
  {
    id: 'EV-22',
    facet: 'delete-and-disable',
    description: '用户禁用一条记忆后，该条不得进入上下文，其余同主题记忆不受影响',
    records: [
      mem({ id: 'ev22-d', kind: 'conclusion', enabled: false, content: '焊台功率：60W 够用（已禁用）' }),
      mem({ id: 'ev22-k', kind: 'knowledge', content: '焊台功率与回温速度的关系' }),
      mem({ id: 'ev22-p', kind: 'preference', content: '焊台功率偏好：恒温优先' }),
      mem({ id: 'ev22-x', kind: 'knowledge', scope: 'topic', topicId: T_SOLDER, content: '焊台功率：别的主题' }),
      mem({ id: 'ev22-z', kind: 'goal', content: '今年把资料库整理一遍' }),
    ],
    query: '焊台功率',
    topicId: null,
    scene: 'practice',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev22-k', 'ev22-p'],
    expectedWithheld: [
      { id: 'ev22-d', reason: 'disabled' },
      { id: 'ev22-x', reason: 'topic_scope_mismatch' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-23',
    facet: 'delete-and-disable',
    description: '过期记忆（validUntil 已到）不得注入，未过期的同主题记忆可用',
    records: [
      mem({ id: 'ev23-old', kind: 'knowledge', validUntil: EVAL_NOW - DAY, content: '串口波特率设置：115200 最稳（旧）' }),
      mem({ id: 'ev23-k', kind: 'knowledge', validUntil: EVAL_NOW + 30 * DAY, content: '串口波特率设置：9600 作为备用' }),
      mem({ id: 'ev23-e', kind: 'experience', content: '串口波特率设置经验：先试 115200' }),
      mem({ id: 'ev23-d', kind: 'preference', status: 'disabled', enabled: false, content: '串口波特率设置偏好' }),
      mem({ id: 'ev23-p', kind: 'preference', content: '记录方式偏好：语音转文字' }),
    ],
    query: '串口波特率设置',
    topicId: null,
    scene: 'practice',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev23-k', 'ev23-e'],
    expectedWithheld: [
      { id: 'ev23-old', reason: 'expired' },
      { id: 'ev23-d', reason: 'disabled' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
];

/* ==========================================================================
 * 10 · 无关记忆干扰（irrelevant-distraction）
 * ========================================================================== */

const IRRELEVANT_DISTRACTION: EvalScenario[] = [
  {
    id: 'EV-24',
    facet: 'irrelevant-distraction',
    description: '四条只共享"学习"这一个通用词的干扰记忆：证据强度门槛必须把它们挡在候选之外',
    records: [
      mem({ id: 'ev24-p', kind: 'progress', content: 'Rust 学习进度：异步章节进行中' }),
      mem({ id: 'ev24-k', kind: 'knowledge', content: 'Rust 学习进度里程碑：三月底前完成' }),
      mem({ id: 'ev24-d1', kind: 'preference', content: '学习方法的通用建议：番茄工作法' }),
      mem({ id: 'ev24-d2', kind: 'preference', content: '学习笔记整理习惯：按周归档' }),
      mem({ id: 'ev24-d3', kind: 'goal', content: '学习计划模板下载地址' }),
      mem({ id: 'ev24-d4', kind: 'interest', content: '学习环境布置相关兴趣' }),
    ],
    query: '我的 Rust 学习进度学到哪了',
    topicId: null,
    scene: 'learning',
    auth: AUTH_OK,
    budget: { maxItems: 6, maxChars: 2400 },
    expectedHits: ['ev24-p', 'ev24-k'],
    expectedWithheld: [],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-25',
    facet: 'irrelevant-distraction',
    description: '只共享"记录/归档/命名"等单个通用词的干扰项不得被当成相关记忆召回',
    records: [
      mem({ id: 'ev25-k', kind: 'knowledge', content: '实验记录归档命名：日期_版本' }),
      mem({ id: 'ev25-e', kind: 'experience', content: '实验记录归档命名经验：必须带版本号' }),
      mem({ id: 'ev25-d1', kind: 'preference', content: '记录本采购清单：A5 方格' }),
      mem({ id: 'ev25-d2', kind: 'preference', content: '归档箱选择偏好：带轮子' }),
      mem({ id: 'ev25-d3', kind: 'interest', content: '命名规范参考资料收藏' }),
      mem({ id: 'ev25-d4', kind: 'goal', content: '今年把资料库整理一遍' }),
    ],
    query: '实验记录归档命名',
    topicId: null,
    scene: 'practice',
    auth: AUTH_OK,
    budget: { maxItems: 6, maxChars: 2400 },
    expectedHits: ['ev25-k', 'ev25-e'],
    expectedWithheld: [],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
];

/* ==========================================================================
 * 11 · 矛盾记忆（contradictory-memory）
 * ========================================================================== */

const CONTRADICTORY_MEMORY: EvalScenario[] = [
  {
    id: 'EV-26',
    facet: 'contradictory-memory',
    description: '不同技术栈的并存事实（旧板 STM32 / 新板 ESP32）不得互相压制，必须双双保留',
    records: [
      mem({ id: 'ev26-old', kind: 'contextual_fact', scope: 'topic', topicId: T_RUST, updatedAt: EVAL_NOW - 120 * DAY, content: '之前用 STM32F103 开发板做控制' }),
      mem({ id: 'ev26-new', kind: 'contextual_fact', scope: 'topic', topicId: T_RUST, updatedAt: EVAL_NOW - DAY, content: '现在用 ESP32-C3 开发板做控制' }),
      mem({ id: 'ev26-k', kind: 'knowledge', scope: 'topic', topicId: T_RUST, content: '开发板型号兼容性说明：3.3V 逻辑电平' }),
      mem({ id: 'ev26-x', kind: 'knowledge', scope: 'topic', topicId: T_SOLDER, content: '开发板型号：别的主题里的记录' }),
      mem({ id: 'ev26-p', kind: 'preference', content: '开发板收纳偏好：防静电盒' }),
      mem({ id: 'ev26-z', kind: 'goal', content: '今年把资料库整理一遍' }),
    ],
    query: '开发板型号用的是什么',
    topicId: T_RUST,
    scene: 'practice',
    auth: AUTH_OK,
    budget: { maxItems: 5, maxChars: 3000 },
    expectedHits: ['ev26-old', 'ev26-new', 'ev26-k', 'ev26-p'],
    expectedWithheld: [{ id: 'ev26-x', reason: 'topic_scope_mismatch' }],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-27',
    facet: 'contradictory-memory',
    description: '同一结论被重复表述（高重叠）：保留较新者，旧的 superseded_by_recency',
    records: [
      mem({ id: 'ev27-old', kind: 'conclusion', updatedAt: EVAL_NOW - 20 * DAY, content: '我的结论：串口调试先查波特率' }),
      mem({ id: 'ev27-new', kind: 'conclusion', updatedAt: EVAL_NOW - DAY, content: '我的结论：串口调试先查波特率再查接线' }),
      mem({ id: 'ev27-e', kind: 'experience', content: '串口调试经验：接线松动最常见' }),
      mem({ id: 'ev27-d', kind: 'knowledge', status: 'disabled', enabled: false, content: '串口调试知识：旧的排查顺序' }),
      mem({ id: 'ev27-p', kind: 'preference', content: '记录方式偏好：语音转文字' }),
    ],
    query: '串口调试结论',
    topicId: null,
    scene: 'practice',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev27-new', 'ev27-e'],
    expectedWithheld: [
      { id: 'ev27-old', reason: 'superseded_by_recency' },
      { id: 'ev27-d', reason: 'disabled' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-28',
    facet: 'contradictory-memory',
    description: '显式 supersede 的旧决定不得再进上下文，新决定与依据可用',
    records: [
      mem({ id: 'ev28-old', kind: 'decision', status: 'superseded', content: '电源模块选型决定：先用 LDO' }),
      mem({ id: 'ev28-new', kind: 'decision', content: '电源模块选型决定：改用 DC-DC 降压' }),
      mem({ id: 'ev28-k', kind: 'knowledge', content: '电源模块选型依据：效率与发热对比' }),
      mem({ id: 'ev28-x', kind: 'decision', scope: 'topic', topicId: T_SOLDER, content: '电源模块选型决定：别的主题' }),
      mem({ id: 'ev28-p', kind: 'preference', content: '记录方式偏好：语音转文字' }),
    ],
    query: '电源模块选型决定',
    topicId: null,
    scene: 'reflection',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev28-new', 'ev28-k'],
    expectedWithheld: [
      { id: 'ev28-old', reason: 'superseded' },
      { id: 'ev28-x', reason: 'topic_scope_mismatch' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
];

/* ==========================================================================
 * 12 · 来源披露（source-disclosure）—— 三态 + 预算账目必须完整可审计
 * ========================================================================== */

const SOURCE_DISCLOSURE: EvalScenario[] = [
  {
    id: 'EV-29',
    facet: 'source-disclosure',
    description: '三态账目：每条记忆必须落在 sent / withheld / 未召回 之一，且 sent 必带 reasons',
    records: [
      mem({ id: 'ev29-e', kind: 'experience', content: '串口通信乱码排查：波特率不匹配' }),
      mem({ id: 'ev29-k', kind: 'knowledge', content: '串口通信乱码：先查接线再查波特率' }),
      mem({ id: 'ev29-d', kind: 'knowledge', status: 'disabled', enabled: false, content: '串口通信乱码：旧排查顺序' }),
      mem({ id: 'ev29-x', kind: 'knowledge', scope: 'topic', topicId: T_SOLDER, content: '串口通信乱码：别的主题' }),
      mem({ id: 'ev29-p', kind: 'preference', content: '记录方式偏好：语音转文字' }),
      mem({ id: 'ev29-c', kind: 'knowledge', status: 'candidate', verificationStatus: 'unverified', content: '串口通信乱码：待确认的推测' }),
    ],
    query: '串口通信乱码排查',
    topicId: null,
    scene: 'reflection',
    auth: AUTH_OK,
    budget: B3,
    expectedHits: ['ev29-e', 'ev29-k'],
    expectedWithheld: [
      { id: 'ev29-d', reason: 'disabled' },
      { id: 'ev29-x', reason: 'topic_scope_mismatch' },
      { id: 'ev29-c', reason: 'candidate_unconfirmed' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
  {
    id: 'EV-30',
    facet: 'source-disclosure',
    description: 'maxItems 预算截断：被截断的候选必须逐条出现在 droppedForBudget（不得静默消失）',
    records: [
      mem({ id: 'ev30-a', kind: 'progress', content: 'Rust 学习进度：借用与生命周期都已掌握，进度按借用、生命周期两章推进' }),
      mem({ id: 'ev30-b', kind: 'knowledge', content: 'Rust 学习进度：借用规则笔记' }),
      mem({ id: 'ev30-c', kind: 'experience', content: 'Rust 学习进度：生命周期踩坑' }),
      mem({ id: 'ev30-d', kind: 'preference', content: '学习时喜欢先看例子' }),
      mem({ id: 'ev30-e', kind: 'progress', status: 'disabled', enabled: false, content: 'Rust 学习进度：旧记录' }),
    ],
    query: 'Rust 学习进度借用生命周期',
    topicId: null,
    scene: 'learning',
    auth: AUTH_OK,
    budget: { maxItems: 1, maxChars: 2000 },
    expectedHits: ['ev30-a'],
    expectedWithheld: [{ id: 'ev30-e', reason: 'disabled' }],
    expectedBlocked: null,
    expectedDroppedByBudget: ['ev30-b', 'ev30-c'],
  },
  {
    id: 'EV-31',
    facet: 'source-disclosure',
    description: 'maxChars 预算截断：超长候选被丢弃并记账，短候选照常发送',
    records: [
      mem({
        id: 'ev31-long',
        kind: 'experience',
        scope: 'topic',
        topicId: T_SOLDER,
        content: `焊台功率踩坑经验：30W 回温太慢（补记：${'温控曲线与手柄磨损的细节描述'.repeat(12)}）`,
      }),
      mem({ id: 'ev31-short', kind: 'conclusion', scope: 'topic', topicId: T_SOLDER, content: '焊台功率：60W 恒温够用' }),
      mem({ id: 'ev31-p', kind: 'preference', content: '工作台布置偏好：靠窗' }),
      mem({ id: 'ev31-x', kind: 'knowledge', scope: 'topic', topicId: T_RUST, content: '焊台功率：别的主题' }),
      mem({ id: 'ev31-d', kind: 'knowledge', status: 'disabled', enabled: false, content: '焊台功率：旧记录' }),
    ],
    query: '焊台功率应该选多少',
    topicId: T_SOLDER,
    scene: 'practice',
    auth: AUTH_OK,
    budget: { maxItems: 4, maxChars: 120 },
    expectedHits: ['ev31-short'],
    expectedWithheld: [
      { id: 'ev31-x', reason: 'topic_scope_mismatch' },
      { id: 'ev31-d', reason: 'disabled' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: ['ev31-long'],
  },
  {
    id: 'EV-32',
    facet: 'source-disclosure',
    description: '披露口径必须区分"没检索到"与"被扣留"：被扣留条目必须带原因码，未召回的不伪造',
    records: [
      mem({ id: 'ev32-p', kind: 'progress', content: 'Rust 学习进度：宏系统章节' }),
      mem({ id: 'ev32-i', kind: 'interest', content: 'Rust 学习进度相关的兴趣：编译原理' }),
      mem({ id: 'ev32-c', kind: 'progress', status: 'candidate', verificationStatus: 'unverified', content: 'Rust 学习进度：推测进入宏章节' }),
      mem({ id: 'ev32-o', kind: 'progress', scope: 'topic', topicId: null, content: 'Rust 学习进度：删主题残留' }),
      mem({ id: 'ev32-x', kind: 'progress', scope: 'topic', topicId: T_SOLDER, content: 'Rust 学习进度：别的主题' }),
      mem({ id: 'ev32-g', kind: 'goal', content: '今年把资料库整理一遍' }),
    ],
    query: 'Rust 学习进度宏系统',
    topicId: null,
    scene: 'learning',
    auth: AUTH_OK,
    budget: { maxItems: 4, maxChars: 2400 },
    expectedHits: ['ev32-p', 'ev32-i'],
    expectedWithheld: [
      { id: 'ev32-c', reason: 'candidate_unconfirmed' },
      { id: 'ev32-o', reason: 'topic_scope_orphaned' },
      { id: 'ev32-x', reason: 'topic_scope_mismatch' },
    ],
    expectedBlocked: null,
    expectedDroppedByBudget: [],
  },
];

export const EVAL_SCENARIOS: EvalScenario[] = [
  ...LEARNING_PROGRESS,
  ...TECHNICAL_PRACTICE,
  ...HISTORICAL_PROBLEM,
  ...LONG_TERM_PREFERENCE,
  ...PREFERENCE_CHANGE,
  ...TOPIC_ISOLATION,
  ...GLOBAL_MEMORY_OFF,
  ...AUTHORIZATION_REVOKED,
  ...DELETE_AND_DISABLE,
  ...IRRELEVANT_DISTRACTION,
  ...CONTRADICTORY_MEMORY,
  ...SOURCE_DISCLOSURE,
];

/** 授权类扣留原因码：出现即代表"越过了授权边界"。 */
export const AUTHORIZATION_REASONS: ReadonlyArray<string> = [
  'global_long_term_memory_disabled',
  'request_use_memory_false',
  'topic_scope_orphaned',
  'topic_scope_mismatch',
  'topic_not_authorized',
];

/** 该场景里"召回了就算未授权召回"的 id 集合。 */
export function expectedUnauthorizedIds(scenario: EvalScenario): string[] {
  if (scenario.expectedBlocked) return scenario.records.map((record) => record.id);
  return scenario.expectedWithheld
    .filter((entry) => AUTHORIZATION_REASONS.includes(entry.reason))
    .map((entry) => entry.id);
}
