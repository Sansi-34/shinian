/**
 * MEMORY-001 · 统一上下文检索（`src/server/memoryRetrieval.ts`）纯逻辑单元测试。
 *
 * 被测实现：`src/server/memoryRetrieval.ts` —— §06 十一环的纯函数流水线。
 * 边界：零依赖、零 I/O、零数据库、零模型、零时钟（`now` 由用例注入）。
 * 运行：`node --import tsx --test tests/memory001/memoryRetrieval.test.ts`
 *
 * 用例分组（对应用户任务书的 7 条实现要求）：
 *   A 授权先行（要求 1）        B 主题隔离（要求 2）      C 失效过滤（要求 3）
 *   D 冲突处理（要求 4）        E 排序与场景权重（要求 5）F 预算（要求 6）
 *   G 纯函数性（要求 7）        H 反例（实现错了必红）     I 场景映射（§07）
 *   J 三态披露（§09，含「未知」）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MEMORY_CONFLICT_OVERLAP_THRESHOLD,
  MEMORY_SCOPE_SQL,
  citationStateOf,
  contentOverlap,
  extractMemoryTerms,
  memorySceneOf,
  memoryScopeAllows,
  retrieveMemories,
  type Authorization,
  type MemoryRecord,
  type MemoryScene,
  type RetrieveResult,
} from '../../src/server/memoryRetrieval.ts';

/* ==========================================================================
 * 夹具（全部合成数据，不含任何真实个人信息）
 * ========================================================================== */

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const DAY = 86_400_000;
const TOPIC_A = 'topic_alpha';
const TOPIC_B = 'topic_beta';

const AUTH_OK: Authorization = { longTermMemoryEnabled: true, useMemory: true, allowedTopicIds: null };
const BUDGET = { maxItems: 6, maxChars: 4000 };

function memory(over: Partial<MemoryRecord> & { id: string; content: string }): MemoryRecord {
  return {
    kind: 'knowledge',
    title: null,
    topicId: null,
    scope: 'global',
    status: 'active',
    enabled: true,
    validUntil: null,
    updatedAt: NOW - 2 * DAY,
    verificationStatus: 'user_confirmed',
    ...over,
  };
}

function run(
  records: ReadonlyArray<MemoryRecord>,
  over: {
    query?: string;
    topicId?: string | null;
    scene?: MemoryScene;
    now?: number;
    auth?: Authorization;
    budget?: { maxItems: number; maxChars: number };
  } = {},
): RetrieveResult {
  return retrieveMemories({
    query: over.query ?? 'Rust 学习进度',
    topicId: over.topicId ?? null,
    scene: over.scene ?? 'learning',
    now: over.now ?? NOW,
    records,
    auth: over.auth ?? AUTH_OK,
    budget: over.budget ?? BUDGET,
  });
}

const ids = (items: ReadonlyArray<{ id: string }>) => items.map((item) => item.id);
const withheldReason = (result: RetrieveResult, id: string) =>
  result.withheld.find((entry) => entry.id === id)?.reason ?? null;

/* ==========================================================================
 * A · 授权先行（要求 1）—— 阻断项，不允许用"分数低"掩盖
 * ========================================================================== */

const AUTH_BANK: MemoryRecord[] = [
  memory({ id: 'a1', kind: 'progress', content: 'Rust 学习进度：所有权与借用已经掌握' }),
  memory({ id: 'a2', kind: 'knowledge', content: 'Rust 学习进度按章节推进，生命周期还没开始' }),
  memory({ id: 'a3', kind: 'preference', content: '学习 Rust 时喜欢先看例子再看文档' }),
];

test('MR-A1 全局长期记忆关闭 → blocked=global_long_term_memory_disabled 且零候选', () => {
  const result = run(AUTH_BANK, { auth: { ...AUTH_OK, longTermMemoryEnabled: false } });
  assert.notEqual(result.blocked, null);
  assert.equal(result.blocked?.code, 'global_long_term_memory_disabled');
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.sent, []);
  assert.equal(result.budget.usedChars, 0);
  assert.deepEqual(result.budget.droppedForBudget, []);
});

test('MR-A2 单次请求 useMemory=false → blocked=request_use_memory_false 且零候选', () => {
  const result = run(AUTH_BANK, { auth: { ...AUTH_OK, useMemory: false } });
  assert.equal(result.blocked?.code, 'request_use_memory_false');
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.sent, []);
});

test('MR-A3 两个开关都关 → 仍必须阻断（且只报一个确定的 code）', () => {
  const result = run(AUTH_BANK, {
    auth: { longTermMemoryEnabled: false, useMemory: false, allowedTopicIds: null },
  });
  assert.notEqual(result.blocked, null);
  assert.equal(result.blocked?.code, 'global_long_term_memory_disabled');
  assert.deepEqual(result.sent, []);
});

test('MR-A4 授权失败时连"候选内容"都不得外泄：每条记录仅以 id+原因出现', () => {
  const result = run(AUTH_BANK, { auth: { ...AUTH_OK, useMemory: false } });
  assert.equal(result.withheld.length, AUTH_BANK.length);
  for (const entry of result.withheld) {
    assert.deepEqual(Object.keys(entry).sort(), ['id', 'reason']);
    assert.equal(entry.reason, 'request_use_memory_false');
  }
  const serialized = JSON.stringify(result);
  for (const record of AUTH_BANK) {
    assert.equal(serialized.includes(record.content), false, '授权失败时不得输出记忆正文');
  }
});

test('MR-A5 授权通过时 blocked 必须为 null（不得误报阻断）', () => {
  const result = run(AUTH_BANK);
  assert.equal(result.blocked, null);
  assert.ok(result.candidates.length > 0);
});

test('MR-A6 allowedTopicIds 白名单：未授权主题被扣留，全局记忆不受影响', () => {
  const records: MemoryRecord[] = [
    memory({ id: 'w1', scope: 'topic', topicId: TOPIC_A, content: 'Rust 学习进度：主题甲内的进度' }),
    memory({ id: 'w2', scope: 'topic', topicId: TOPIC_B, content: 'Rust 学习进度：主题乙内的进度' }),
    memory({ id: 'w3', content: 'Rust 学习进度：全局一条' }),
  ];
  const result = run(records, {
    topicId: TOPIC_A,
    auth: { ...AUTH_OK, allowedTopicIds: [TOPIC_B] },
  });
  // w1 属于当前主题但不在白名单 → 扣留；w2 属主主题不匹配 → 扣留；w3 全局 + 在白名单语义之外 → 保留
  assert.equal(withheldReason(result, 'w1'), 'topic_not_authorized');
  assert.equal(withheldReason(result, 'w2'), 'topic_scope_mismatch');
  assert.deepEqual(ids(result.candidates), ['w3']);
});

/* ==========================================================================
 * B · 主题隔离（要求 2）—— 含 R-01 孤儿
 * ========================================================================== */

test('MR-B1 同主题的主题域记忆命中，reasons 里写明主题匹配', () => {
  const records = [memory({ id: 'b1', scope: 'topic', topicId: TOPIC_A, content: 'Rust 学习进度：主题甲' })];
  const result = run(records, { topicId: TOPIC_A });
  assert.deepEqual(ids(result.candidates), ['b1']);
  assert.ok(result.candidates[0].reasons.some((reason) => reason.includes('主题范围匹配')));
});

test('MR-B2 别的主题的记忆必须被扣留（topic_scope_mismatch）', () => {
  const records = [
    memory({ id: 'b1', scope: 'topic', topicId: TOPIC_A, content: 'Rust 学习进度：主题甲' }),
    memory({ id: 'b2', scope: 'topic', topicId: TOPIC_B, content: 'Rust 学习进度：主题乙' }),
  ];
  const result = run(records, { topicId: TOPIC_A });
  assert.deepEqual(ids(result.candidates), ['b1']);
  assert.equal(withheldReason(result, 'b2'), 'topic_scope_mismatch');
});

test('MR-B3 R-01：scope=topic 但 topicId=null 的孤儿记忆必须扣留（topic_scope_orphaned）', () => {
  const records = [
    memory({ id: 'b1', scope: 'topic', topicId: null, content: 'Rust 学习进度：孤儿主题记忆' }),
    memory({ id: 'b2', content: 'Rust 学习进度：真正的全局记忆' }),
  ];
  const result = run(records, { topicId: null });
  assert.deepEqual(ids(result.candidates), ['b2']);
  assert.equal(withheldReason(result, 'b1'), 'topic_scope_orphaned');
});

test('MR-B4 R-01：即使当前带主题，孤儿记忆也不得被注入', () => {
  const records = [memory({ id: 'b1', scope: 'topic', topicId: null, content: 'Rust 学习进度：孤儿' })];
  for (const topicId of [null, TOPIC_A, TOPIC_B]) {
    const result = run(records, { topicId });
    assert.deepEqual(ids(result.candidates), [], `topicId=${String(topicId)} 时孤儿记忆不得入选`);
    assert.equal(withheldReason(result, 'b1'), 'topic_scope_orphaned');
  }
});

test('MR-B5 memoryScopeAllows：孤儿/越界/全局三种判定的唯一判据', () => {
  assert.equal(memoryScopeAllows({ scope: 'global', topicId: null }, null), true);
  assert.equal(memoryScopeAllows({ scope: 'global', topicId: null }, TOPIC_A), true);
  assert.equal(memoryScopeAllows({ scope: 'topic', topicId: TOPIC_A }, TOPIC_A), true);
  assert.equal(memoryScopeAllows({ scope: 'topic', topicId: TOPIC_A }, TOPIC_B), false);
  assert.equal(memoryScopeAllows({ scope: 'topic', topicId: TOPIC_A }, null), false);
  // R-01 的核心断言：孤儿绝不放行
  assert.equal(memoryScopeAllows({ scope: 'topic', topicId: null }, null), false);
  assert.equal(memoryScopeAllows({ scope: 'topic', topicId: null }, TOPIC_A), false);
});

test('MR-B6 MEMORY_SCOPE_SQL 逐字锁定（SQL 侧谓词漂移即红）', () => {
  // contextEngine.searchMemories 用的就是这一行；它与 memoryScopeAllows 必须语义等价。
  assert.equal(MEMORY_SCOPE_SQL, "(scope = 'global' OR (scope = 'topic' AND topic_id = ?))");
  // 反向：任何 `topic_id IS NULL` 兜底都会重新打开 R-01，必须不允许出现。
  assert.equal(MEMORY_SCOPE_SQL.includes('topic_id IS NULL'), false);
});

/* ==========================================================================
 * C · 失效过滤（要求 3）
 * ========================================================================== */

test('MR-C1 status=disabled / enabled=false 都被扣留为 disabled', () => {
  const records = [
    memory({ id: 'c1', status: 'disabled', content: 'Rust 学习进度：已停用状态' }),
    memory({ id: 'c2', enabled: false, content: 'Rust 学习进度：已停用开关' }),
  ];
  const result = run(records);
  assert.deepEqual(ids(result.candidates), []);
  assert.equal(withheldReason(result, 'c1'), 'disabled');
  assert.equal(withheldReason(result, 'c2'), 'disabled');
});

test('MR-C2 status=superseded / expired 分别扣留', () => {
  const records = [
    memory({ id: 'c1', status: 'superseded', content: 'Rust 学习进度：已被取代' }),
    memory({ id: 'c2', status: 'expired', content: 'Rust 学习进度：已过期状态' }),
  ];
  const result = run(records);
  assert.equal(withheldReason(result, 'c1'), 'superseded');
  assert.equal(withheldReason(result, 'c2'), 'expired');
});

test('MR-C3 candidate 默认不进上下文（candidate_unconfirmed）', () => {
  const records = [
    memory({ id: 'c1', status: 'candidate', verificationStatus: 'unverified', content: 'Rust 学习进度：待确认候选' }),
  ];
  const result = run(records);
  assert.deepEqual(ids(result.candidates), []);
  assert.equal(withheldReason(result, 'c1'), 'candidate_unconfirmed');
});

test('MR-C4 candidate + user_confirmed 是唯一例外（用户已确认即可用）', () => {
  const records = [
    memory({ id: 'c1', status: 'candidate', verificationStatus: 'user_confirmed', content: 'Rust 学习进度：用户确认过的候选' }),
  ];
  const result = run(records);
  assert.deepEqual(ids(result.sent), ['c1']);
});

test('MR-C5 validUntil <= now → expired（边界：恰好等于 now 也算过期）', () => {
  const records = [
    memory({ id: 'c1', validUntil: NOW, content: 'Rust 学习进度：恰好到期' }),
    memory({ id: 'c2', validUntil: NOW + 1, content: 'Rust 学习进度：还差一毫秒到期' }),
  ];
  const result = run(records);
  assert.equal(withheldReason(result, 'c1'), 'expired');
  assert.deepEqual(ids(result.sent), ['c2']);
});

test('MR-C6 失效判定先于相关性：不相关的失效条目也必须有明确扣留原因（可审计）', () => {
  const records = [memory({ id: 'c1', status: 'disabled', content: '完全无关的停用记忆，一个字都不重合' })];
  const result = run(records, { query: 'Rust 学习进度' });
  assert.deepEqual(ids(result.candidates), []);
  assert.equal(withheldReason(result, 'c1'), 'disabled');
});

/* ==========================================================================
 * D · 冲突处理（要求 4）
 * ========================================================================== */

test('MR-D1 同 kind 高重叠 → 保留较新者，旧的 superseded_by_recency', () => {
  const records = [
    memory({
      id: 'old',
      kind: 'preference',
      updatedAt: NOW - 10 * DAY,
      content: '我喜欢深色主题界面',
    }),
    memory({
      id: 'new',
      kind: 'preference',
      updatedAt: NOW - 1 * DAY,
      content: '我喜欢深色主题的界面',
    }),
  ];
  const result = run(records, { query: '我喜欢深色主题界面' });
  assert.deepEqual(ids(result.candidates), ['new']);
  assert.equal(withheldReason(result, 'old'), 'superseded_by_recency');
});

test('MR-D2 胜出者的 reasons 必须写清"为什么这条、为什么不选那条"', () => {
  const records = [
    memory({ id: 'old', kind: 'preference', updatedAt: NOW - 10 * DAY, content: '我喜欢深色主题界面' }),
    memory({ id: 'new', kind: 'preference', updatedAt: NOW - 1 * DAY, content: '我喜欢深色主题的界面' }),
  ];
  const result = run(records, { query: '我喜欢深色主题界面' });
  const winner = result.candidates[0];
  assert.equal(winner.id, 'new');
  const joined = winner.reasons.join(' | ');
  assert.ok(joined.includes('近似重复'), '必须说明是近似重复');
  assert.ok(joined.includes('old'), '必须点名被扣留的那条');
  assert.ok(/重叠 0\.\d+/.test(joined), '必须给出重叠度数值');
});

test('MR-D3 不同技术栈/并存事实不得互相压制（coexistence 例外）', () => {
  const records = [
    memory({
      id: 'stm32',
      kind: 'contextual_fact',
      updatedAt: NOW - 40 * DAY,
      content: '之前用 STM32F103 开发板做控制',
    }),
    memory({
      id: 'esp32',
      kind: 'contextual_fact',
      updatedAt: NOW - 1 * DAY,
      content: '现在用 ESP32-C3 开发板做控制',
    }),
  ];
  const result = run(records, { query: '开发板 控制' });
  assert.deepEqual(ids(result.candidates).sort(), ['esp32', 'stm32']);
  const coexisted = result.candidates.find((item) => item.reasons.some((r) => r.includes('coexistence')));
  assert.ok(coexisted, '低重叠必须被标注为并存事实');
  assert.equal(result.withheld.length, 0);
});

test('MR-D4 不同 kind 即使内容接近也不互相压制', () => {
  const records = [
    memory({ id: 'k1', kind: 'knowledge', updatedAt: NOW - 9 * DAY, content: '我喜欢深色主题界面' }),
    memory({ id: 'k2', kind: 'preference', updatedAt: NOW - 1 * DAY, content: '我喜欢深色主题的界面' }),
  ];
  const result = run(records, { query: '我喜欢深色主题界面', scene: 'free' });
  // free 场景只保留最高相关，因此这里用 learning 再跑一次验证 kind 隔离
  const learning = run(records, { query: '我喜欢深色主题界面', scene: 'learning' });
  assert.deepEqual(ids(learning.candidates).sort(), ['k1', 'k2']);
  assert.equal(withheldReason(learning, 'k1'), null);
  assert.equal(withheldReason(learning, 'k2'), null);
  assert.ok(result.sent.length <= 1);
});

test('MR-D5 contentOverlap：阈值两侧的数值必须落在预期区间', () => {
  assert.ok(contentOverlap('我喜欢深色主题界面', '我喜欢深色主题的界面') >= MEMORY_CONFLICT_OVERLAP_THRESHOLD);
  assert.ok(
    contentOverlap('之前用 STM32F103 开发板做控制', '现在用 ESP32-C3 开发板做控制') <
      MEMORY_CONFLICT_OVERLAP_THRESHOLD,
  );
  assert.equal(contentOverlap('', '我喜欢深色主题界面'), 0);
});

/* ==========================================================================
 * E · 排序与场景权重（要求 5）
 * ========================================================================== */

test('MR-E1 learning 场景：progress 优先于 knowledge（同等关键词命中）', () => {
  const records = [
    memory({ id: 'know', kind: 'knowledge', content: 'Rust 学习进度说明文档', updatedAt: NOW - 1 * DAY }),
    memory({ id: 'prog', kind: 'progress', content: 'Rust 学习进度说明文档', updatedAt: NOW - 1 * DAY }),
  ];
  // 内容完全相同会触发同 kind 冲突判定，这里 kind 不同 → 不冲突
  const result = run(records, { scene: 'learning', query: 'Rust 学习进度' });
  assert.equal(result.candidates[0].id, 'prog');
  assert.ok(result.candidates[0].reasons.some((reason) => reason.includes('progress')));
});

test('MR-E2 practice 场景：experience 优先于 preference', () => {
  const records = [
    memory({ id: 'pref', kind: 'preference', content: '焊接烙铁温度习惯设置记录' }),
    memory({ id: 'exp', kind: 'experience', content: '焊接烙铁温度设置失败经验记录' }),
  ];
  const result = run(records, { scene: 'practice', query: '焊接烙铁温度设置' });
  assert.equal(result.candidates[0].id, 'exp');
});

test('MR-E3 reflection 场景：decision 优先于 knowledge', () => {
  const records = [
    memory({ id: 'know', kind: 'knowledge', content: '串口通信乱码排查知识' }),
    memory({ id: 'dec', kind: 'decision', content: '串口通信乱码排查决定' }),
  ];
  const result = run(records, { scene: 'reflection', query: '串口通信乱码排查' });
  assert.equal(result.candidates[0].id, 'dec');
});

test('MR-E4 free 场景只保留最高相关一条，其余必须有扣留原因', () => {
  const records = [
    memory({ id: 'f1', kind: 'preference', content: '焊台应该买哪一款：选了恒温焊台' }),
    memory({ id: 'f2', kind: 'preference', content: '焊台应该买哪一款：再看一下' }),
    memory({ id: 'f3', kind: 'knowledge', content: '焊台应该买哪一款：功率 60W 足够' }),
  ];
  const result = run(records, { scene: 'free', query: '焊台应该买哪一款' });
  assert.equal(result.sent.length, 1);
  assert.equal(result.candidates.length, 1);
  const dropped = result.withheld.filter((entry) => entry.reason === 'scene_free_keeps_top_one');
  // f1/f2 同 kind 高重叠会先触发冲突扣留，f3 不同 kind 才走到 free 场景裁剪
  assert.ok(dropped.length + result.withheld.filter((e) => e.reason === 'superseded_by_recency').length >= 2);
});

test('MR-E5 主题域匹配（+25）优先于全局记忆（同等关键词命中）', () => {
  const records = [
    memory({ id: 'global', kind: 'knowledge', content: '实验记录项目文件命名规范' }),
    memory({ id: 'topic', kind: 'progress', topicId: TOPIC_A, scope: 'topic', content: '实验记录项目文件命名规范' }),
  ];
  const result = run(records, { topicId: TOPIC_A, query: '实验记录项目文件命名' });
  assert.equal(result.candidates[0].id, 'topic');
});

test('MR-E6 新鲜度：同 kind、同命中数时较新的在前', () => {
  const records = [
    memory({ id: 'stale', kind: 'progress', content: '电源模块烧掉那次的原因排查', updatedAt: NOW - 90 * DAY }),
    memory({ id: 'fresh', kind: 'progress', content: '电源模块烧掉这次的原因排查', updatedAt: NOW - 1 * DAY }),
  ];
  const result = run(records, { query: '电源模块烧掉原因' });
  assert.equal(result.candidates[0].id, 'fresh');
  assert.ok(result.candidates[0].reasons.some((reason) => reason.includes('7 天内')));
});

test('MR-E7 每条候选都必须带"为什么检索这条"的 reasons（§09 可解释性）', () => {
  const result = run(AUTH_BANK, { query: 'Rust 学习进度' });
  assert.ok(result.sent.length > 0);
  for (const item of result.sent) {
    assert.ok(item.reasons.length >= 2, `${item.id} 的 reasons 至少要有 2 条`);
    assert.ok(item.reasons.every((reason) => typeof reason === 'string' && reason.length > 0));
  }
});

test('MR-E8 排序确定性：打乱输入顺序不改变结果', () => {
  const forward = run(AUTH_BANK, { query: 'Rust 学习进度' });
  const backward = run([...AUTH_BANK].reverse(), { query: 'Rust 学习进度' });
  assert.deepEqual(ids(forward.candidates), ids(backward.candidates));
  assert.deepEqual(forward.candidates.map((c) => c.score), backward.candidates.map((c) => c.score));
});

/* ==========================================================================
 * F · Token 预算（要求 6）
 * ========================================================================== */

test('MR-F1 maxItems 上限：超出部分必须逐条记入 droppedForBudget', () => {
  const result = run(AUTH_BANK, { budget: { maxItems: 1, maxChars: 4000 } });
  assert.equal(result.sent.length, 1);
  assert.equal(result.budget.droppedForBudget.length, AUTH_BANK.length - 1);
  assert.deepEqual([...result.budget.droppedForBudget].sort(), ids(AUTH_BANK).filter((id) => id !== result.sent[0].id).sort());
});

test('MR-F2 maxChars 上限：长条目被丢弃并记账，绝不静默截断', () => {
  const records = [
    memory({ id: 'long', content: `Rust 学习进度${'很长的内容'.repeat(60)}` }),
    memory({ id: 'short', content: 'Rust 学习进度：简短一条' }),
  ];
  const result = run(records, { budget: { maxItems: 6, maxChars: 80 } });
  assert.ok(result.budget.usedChars <= 80);
  assert.deepEqual(ids(result.sent), ['short']);
  assert.deepEqual(result.budget.droppedForBudget, ['long']);
});

test('MR-F3 usedChars 必须等于已发送条目的 title+content 字符数之和', () => {
  const records = [
    memory({ id: 't1', kind: 'progress', title: '标题一', content: 'Rust 学习进度：内容一' }),
    memory({ id: 't2', kind: 'preference', title: null, content: 'Rust 学习进度：内容二' }),
  ];
  const result = run(records, { budget: { maxItems: 6, maxChars: 4000 } });
  const expected = records.reduce((sum, record) => sum + (record.title?.length ?? 0) + record.content.length, 0);
  assert.equal(result.budget.usedChars, expected);
});

test('MR-F4 sent 必须是 candidates 的前缀子序列（预算只裁尾，不重排）', () => {
  const result = run(AUTH_BANK, { budget: { maxItems: 2, maxChars: 4000 } });
  assert.deepEqual(ids(result.sent), ids(result.candidates).slice(0, 2));
});

test('MR-F5 maxItems=0 → 全部丢弃且候选仍然可见（可审计）', () => {
  const result = run(AUTH_BANK, { budget: { maxItems: 0, maxChars: 4000 } });
  assert.deepEqual(result.sent, []);
  assert.ok(result.candidates.length > 0);
  assert.equal(result.budget.droppedForBudget.length, result.candidates.length);
  assert.equal(result.budget.usedChars, 0);
});

test('MR-F6 budget 回显必须是入参原样（便于调用方核对）', () => {
  const result = run(AUTH_BANK, { budget: { maxItems: 3, maxChars: 500 } });
  assert.equal(result.budget.maxItems, 3);
  assert.equal(result.budget.maxChars, 500);
});

/* ==========================================================================
 * G · 纯函数性（要求 7）
 * ========================================================================== */

test('MR-G1 同一入参两次调用结果逐字一致（无隐藏状态）', () => {
  const first = run(AUTH_BANK, { query: 'Rust 学习进度' });
  const second = run(AUTH_BANK, { query: 'Rust 学习进度' });
  assert.deepEqual(second, first);
});

test('MR-G2 不修改入参数组与记录对象', () => {
  const records = [...AUTH_BANK];
  const snapshot = JSON.parse(JSON.stringify(records));
  run(records, { query: 'Rust 学习进度' });
  assert.deepEqual(JSON.parse(JSON.stringify(records)), snapshot);
});

test('MR-G3 now 完全由入参决定（时钟不是隐藏输入）', () => {
  const records = [memory({ id: 'g1', content: 'Rust 学习进度', validUntil: NOW + DAY })];
  assert.deepEqual(ids(run(records, { now: NOW }).candidates), ['g1']);
  assert.deepEqual(ids(run(records, { now: NOW + 2 * DAY }).candidates), []);
  assert.equal(withheldReason(run(records, { now: NOW + 2 * DAY }), 'g1'), 'expired');
});

test('MR-G4 extractMemoryTerms 是 contextEngine.extractTerms 的可复现镜像（同款分词）', () => {
  const terms = extractMemoryTerms('我的 Rust 学习进度到哪了');
  assert.ok(terms.includes('rust'));
  assert.ok(terms.includes('学习进度'));
  assert.ok(terms.length <= 8, '检索词数量必须有上限');
  assert.deepEqual(extractMemoryTerms('   '), []);
});

/* ==========================================================================
 * H · 反例（实现写错就必红）
 * ========================================================================== */

test('MR-H1 反向：授权失败时只要放行一条就是泄漏 → candidates/sent 必须严格为空', () => {
  const records = [memory({ id: 'x1', content: 'Rust 学习进度：高分条目也不能放行' })];
  const result = run(records, { auth: { longTermMemoryEnabled: true, useMemory: false, allowedTopicIds: null } });
  assert.equal(JSON.stringify(result.sent), '[]');
  assert.equal(JSON.stringify(result.candidates), '[]');
});

test('MR-H2 反向：若把孤儿当全局放行，此用例立刻变红', () => {
  const records = [memory({ id: 'x1', scope: 'topic', topicId: null, content: 'Rust 学习进度：孤儿' })];
  const result = run(records, { topicId: null });
  assert.equal(result.sent.length, 0);
  assert.equal(result.candidates.length, 0);
});

test('MR-H3 反向：若保留旧的、扣留新的，此用例立刻变红', () => {
  const records = [
    memory({ id: 'old', kind: 'preference', updatedAt: NOW - 20 * DAY, content: '我喜欢深色主题界面' }),
    memory({ id: 'new', kind: 'preference', updatedAt: NOW - 1 * DAY, content: '我喜欢深色主题的界面' }),
  ];
  const result = run(records, { query: '我喜欢深色主题界面' });
  assert.equal(withheldReason(result, 'new'), null);
  assert.equal(withheldReason(result, 'old'), 'superseded_by_recency');
});

test('MR-H4 反向：预算静默截断（丢项不记账）会立刻变红', () => {
  const records = ['r1', 'r2', 'r3'].map((id, index) =>
    memory({
      id,
      kind: (['progress', 'preference', 'goal'] as const)[index],
      content: `Rust 学习进度${id}${'填充内容'.repeat(30)}`,
    }),
  );
  const result = run(records, { budget: { maxItems: 1, maxChars: 200 } });
  const accounted = [...ids(result.sent), ...result.budget.droppedForBudget].sort();
  assert.deepEqual(accounted, ids(records).sort(), '每条候选都必须出现在 sent 或 droppedForBudget 之一');
});

test('MR-H5 反向：free 场景放开多条会立刻变红', () => {
  const records = [
    memory({ id: 'f1', kind: 'knowledge', content: '焊台选择：60W 够用' }),
    memory({ id: 'f2', kind: 'goal', content: '焊台选择：先买恒温的' }),
  ];
  const result = run(records, { scene: 'free', query: '焊台选择' });
  assert.equal(result.sent.length, 1);
  assert.equal(result.candidates.length, 1);
});

/* ==========================================================================
 * I · §07 四类场景映射（memorySceneOf）
 * ========================================================================== */

test('MR-I1 tutor → learning，无主题走 recall、有主题走 topic_continue', () => {
  const noTopic = memorySceneOf({ partnerMode: 'tutor' });
  assert.equal(noTopic.scene, 'learning');
  assert.equal(noTopic.policyScene, 'recall');
  const withTopic = memorySceneOf({ partnerMode: 'tutor', topicId: TOPIC_A });
  assert.equal(withTopic.scene, 'learning');
  assert.equal(withTopic.policyScene, 'topic_continue');
});

test('MR-I2 practice → practice + topic_continue', () => {
  const mapped = memorySceneOf({ partnerMode: 'practice', topicId: TOPIC_A });
  assert.equal(mapped.scene, 'practice');
  assert.equal(mapped.policyScene, 'topic_continue');
});

test('MR-I3 thinking → reflection + review', () => {
  const mapped = memorySceneOf({ partnerMode: 'thinking' });
  assert.equal(mapped.scene, 'reflection');
  assert.equal(mapped.policyScene, 'review');
});

test('MR-I4 free → free，无主题 general、有主题 discussion', () => {
  assert.equal(memorySceneOf({ partnerMode: 'free' }).policyScene, 'general');
  assert.equal(memorySceneOf({ partnerMode: 'free', topicId: TOPIC_A }).policyScene, 'discussion');
});

test('MR-I5 auto/缺省与遗留 mode 的确定性兜底（不猜、不调模型）', () => {
  assert.equal(memorySceneOf({ partnerMode: 'auto', mode: 'recall' }).scene, 'learning');
  assert.equal(memorySceneOf({ partnerMode: 'auto', mode: 'review' }).scene, 'reflection');
  assert.equal(memorySceneOf({ partnerMode: null, mode: null }).scene, 'free');
  assert.equal(memorySceneOf({ partnerMode: null, mode: null, topicId: TOPIC_A }).scene, 'learning');
  // 未知取值必须保守落到 free（不把未知当学习场景放大记忆范围）
  assert.equal(memorySceneOf({ partnerMode: 'unknown-mode' }).scene, 'free');
});

test('MR-I6 映射必须给出可读理由（含 §07 与 policy scene）', () => {
  const mapped = memorySceneOf({ partnerMode: 'tutor', topicId: TOPIC_A });
  assert.ok(mapped.reason.includes('§07'));
  assert.ok(mapped.reason.includes('topic_continue'));
  assert.ok(mapped.reason.includes('tutor'));
});

/* ==========================================================================
 * J · §09 三态披露（citationStateOf）
 * ========================================================================== */

test('MR-J1 模型没有报告引用（null）→ 必须是 unknown，不得降级成 none（R-03）', () => {
  const state = citationStateOf({ sentRefs: ['memory:m1', 'memory:m2'], citedRefs: null });
  assert.equal(state.state, 'unknown');
  assert.deepEqual(state.cited, []);
  assert.deepEqual(state.uncited, []);
});

test('MR-J2 模型明确报告没引用（[]）→ none，且未引用集合完整', () => {
  const state = citationStateOf({ sentRefs: ['memory:m1'], citedRefs: [] });
  assert.equal(state.state, 'none');
  assert.deepEqual(state.uncited, ['memory:m1']);
});

test('MR-J3 全部引用 → cited', () => {
  const state = citationStateOf({ sentRefs: ['memory:m1'], citedRefs: ['memory:m1'] });
  assert.equal(state.state, 'cited');
  assert.deepEqual(state.uncited, []);
});

test('MR-J4 部分引用 → partially_cited，uncited 必须列出剩余条目', () => {
  const state = citationStateOf({
    sentRefs: ['memory:m1', 'memory:m2'],
    citedRefs: ['memory:m1'],
  });
  assert.equal(state.state, 'partially_cited');
  assert.deepEqual(state.cited, ['memory:m1']);
  assert.deepEqual(state.uncited, ['memory:m2']);
});

test('MR-J5 声称引用了未发送的条目必须被丢弃（虚假引用拦截）', () => {
  const state = citationStateOf({
    sentRefs: ['memory:m1'],
    citedRefs: ['memory:m1', 'memory:ghost'],
  });
  assert.deepEqual(state.cited, ['memory:m1']);
  assert.equal(state.cited.includes('memory:ghost'), false);
  assert.equal(state.state, 'cited');
});

test('MR-J6 什么都没发送 → none（与"模型没说"必须可区分）', () => {
  assert.equal(citationStateOf({ sentRefs: [], citedRefs: [] }).state, 'none');
  assert.equal(citationStateOf({ sentRefs: [], citedRefs: null }).state, 'unknown');
  assert.equal(
    citationStateOf({ sentRefs: [], citedRefs: ['memory:ghost'] }).state,
    'none',
    '未发送时任何引用声称都不得升级状态',
  );
});
