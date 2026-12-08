/**
 * MEMORY-001 · 记忆生命周期与分类 —— 纯逻辑单元测试。
 *
 * 被测实现：`src/server/memoryLifecycle.ts`（零 import：不碰 DB / 网络 / 配置）。
 * 边界：本文件不加载 `knowledgeService`（它会碰 `../db/db`），也不需要
 * `--experimental-test-module-mocks`；如果有天 import 链碰到了 `../db/db`，
 * 说明模块耦合被写坏了，应当修模块而不是加 mock。
 *
 * 运行：`node --import tsx --test tests/memory001/memoryLifecycle.test.ts`
 *
 * 覆盖：§03 A–G 七类 ↔ 9 个 kind 的双向映射、5 状态 × 9 动作状态机（正向 + 反向 + 45 格矩阵）、
 * §05 去重归一化与 findDuplicates、§05 六种冲突关系（含两条业务硬要求）、R-02 来源类型前置拒绝。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  MEMORY_ACTIONS,
  MEMORY_DOMAIN_OF_KIND,
  MEMORY_DOMAINS,
  MEMORY_KINDS,
  MEMORY_LIFECYCLE_STATUSES,
  MEMORY_SOURCE_KINDS_SUPPORTED,
  MEMORY_SOURCE_KIND_UNSUPPORTED_CODE,
  MemorySourceKindUnsupportedError,
  assertMemorySourceKindSupported,
  assertMemorySourceRefsSupported,
  dedupeKeyOf,
  detectConflict,
  domainOfKind,
  findDuplicates,
  isMemorySourceKindSupported,
  kindsOfDomain,
  memorySourceKindOf,
  normalizeMemoryText,
  transitionMemory,
} from '../../src/server/memoryLifecycle.ts';
import type { MemoryKind, MemoryLifecycleStatus, MemoryAction } from '../../src/server/memoryLifecycle.ts';

/** §03 A–G 七类的期望顺序（A→G）。 */
const EXPECTED_DOMAINS = [
  'fact', 'preference', 'learning_state', 'knowledge',
  'practice', 'inspiration_goal', 'growth_change',
] as const;

/** `memories.kind` CHECK 的 9 个值（`0022_memory_model.sql:20-23`），逐字抄写用于回归。 */
const EXPECTED_KINDS = [
  'preference', 'interest', 'goal', 'decision', 'progress',
  'experience', 'conclusion', 'knowledge', 'contextual_fact',
] as const;

/** `memory_sources.source_entity_type` CHECK 的 8 个值（`0027_conversations.sql:104-105`），逐字抄写。 */
const EXPECTED_SOURCE_KINDS = [
  'capture', 'experience', 'attempt', 'topic', 'plan', 'schedule', 'memory', 'conversation',
] as const;

/** 迁移表允许出现的全部拒绝码（多一个或少一个都应当红）。 */
const REJECT_CODES = new Set<string>([
  'transition_not_allowed',
  'candidate_already_rejected',
  'superseded_is_terminal',
  'expired_requires_reactivation',
  'edit_requires_active_or_candidate',
  'delete_requires_revision_match',
]);

/* ==========================================================================
 * A. §03 A–G 七类 ↔ 9 个 kind 的映射
 * ========================================================================== */

test('A1 9 类 kind 全覆盖：与 `memories.kind` 的 CHECK 逐字一致且不重复', () => {
  assert.equal(MEMORY_KINDS.length, 9);
  assert.deepEqual([...MEMORY_KINDS].sort(), [...EXPECTED_KINDS].sort());
  assert.equal(new Set(MEMORY_KINDS).size, 9, 'kind 列表不得有重复值');
  // 反向：CHECK 里有、本模块漏掉的，也要被抓出来。
  for (const kind of EXPECTED_KINDS) assert.ok(MEMORY_KINDS.includes(kind), `漏掉 kind=${kind}`);
});

test('A2 §03 七类 A–G 齐全：顺序与数量都对', () => {
  assert.equal(MEMORY_DOMAINS.length, 7);
  assert.deepEqual([...MEMORY_DOMAINS], [...EXPECTED_DOMAINS]);
  assert.equal(new Set(MEMORY_DOMAINS).size, 7);
});

test('A3 每个 kind 都能映射到一个合法 domain（无 undefined、无越界）', () => {
  for (const kind of MEMORY_KINDS) {
    const domain = domainOfKind(kind);
    assert.equal(typeof domain, 'string', `kind=${kind} 映射出非字符串`);
    assert.ok((MEMORY_DOMAINS as readonly string[]).includes(domain), `kind=${kind} 映射到未知 domain=${domain}`);
  }
});

test('A4 映射表 key 恰好是 9 个 kind（漏一个或多一个都红）', () => {
  const keys = Object.keys(MEMORY_DOMAIN_OF_KIND).sort();
  assert.deepEqual(keys, [...EXPECTED_KINDS].sort());
  assert.equal(keys.length, 9);
});

test('A5 双向一致性（kind → domain → kinds 必含该 kind）', () => {
  for (const kind of MEMORY_KINDS) {
    const domain = domainOfKind(kind);
    assert.ok(kindsOfDomain(domain).includes(kind), `domain=${domain} 的 kind 列表漏了 ${kind}`);
  }
});

test('A6 双向一致性（domain → kinds → kind 必映射回该 domain）', () => {
  for (const domain of MEMORY_DOMAINS) {
    for (const kind of kindsOfDomain(domain)) {
      assert.equal(domainOfKind(kind), domain, `kind=${kind} 在 ${domain} 列表里，却映射到 ${domainOfKind(kind)}`);
    }
  }
});

test('A7 每个 domain（G 除外）至少一个 kind；G 按设计为空', () => {
  for (const domain of MEMORY_DOMAINS) {
    const kinds = kindsOfDomain(domain);
    if (domain === 'growth_change') {
      // G 的落点说明：G 不是"某条记忆的类型"，而是"两条记忆之间的关系（从 X 变成 Y）"，
      // 由 supersedes_id 链 + knowledge_relations 表达，所以刻意不分配任何 kind。
      assert.equal(kinds.length, 0, 'growth_change 必须没有 kind 落点（关系不靠类型表达）');
      continue;
    }
    assert.ok(kinds.length >= 1, `domain=${domain} 没有任何 kind 落点`);
  }
});

test('A8 全部 kind 恰好被分配一次：各 domain 的 kind 数之和 = 9', () => {
  const all = MEMORY_DOMAINS.flatMap((domain) => kindsOfDomain(domain));
  assert.equal(all.length, 9, '有 kind 被重复分配或被丢弃');
  assert.deepEqual(all.sort(), [...EXPECTED_KINDS].sort());
});

test('A9 没有任何 kind 映射到 growth_change（G 只能由关系表达）', () => {
  const mapped = Object.values(MEMORY_DOMAIN_OF_KIND);
  assert.equal(mapped.filter((domain) => domain === 'growth_change').length, 0);
});

test('A10 逐条落点断言（A–G 每个具体 kind）', () => {
  assert.equal(domainOfKind('contextual_fact'), 'fact');        // A 个人事实（有时效）
  assert.equal(domainOfKind('decision'), 'fact');               // A 已做决定（§03 无独立类别）
  assert.equal(domainOfKind('preference'), 'preference');       // B 长期偏好
  assert.equal(domainOfKind('interest'), 'preference');         // B 长期兴趣
  assert.equal(domainOfKind('progress'), 'learning_state');     // C 学习状态
  assert.equal(domainOfKind('knowledge'), 'knowledge');         // D 知识理解
  assert.equal(domainOfKind('conclusion'), 'knowledge');        // D 个人结论
  assert.equal(domainOfKind('experience'), 'practice');         // E 实践经历
  assert.equal(domainOfKind('goal'), 'inspiration_goal');       // F 灵感与目标
});

test('A11 kindsOfDomain 返回副本：外部修改不污染内部表', () => {
  const first = kindsOfDomain('fact');
  first.push('goal');
  first.length = 0;
  assert.deepEqual(kindsOfDomain('fact').sort(), ['contextual_fact', 'decision'].sort());
});

/* ==========================================================================
 * B. 生命周期状态机：5 状态 × 9 动作
 * ========================================================================== */

test('B1 45 格矩阵每一格都有确定结果，且字段自洽', () => {
  let ok = 0;
  let rejected = 0;
  for (const status of MEMORY_LIFECYCLE_STATUSES) {
    for (const action of MEMORY_ACTIONS) {
      const result = transitionMemory({ status, action });
      if (result.ok) {
        ok += 1;
        assert.equal(result.code, null, `${status}+${action} 成功时 code 必须为 null`);
        assert.ok(MEMORY_LIFECYCLE_STATUSES.includes(result.status), `${status}+${action} 落到未知状态`);
        assert.equal(typeof result.revisionBump, 'boolean');
        assert.equal(typeof result.removed, 'boolean');
      } else {
        rejected += 1;
        assert.ok(REJECT_CODES.has(result.code), `${status}+${action} 返回了不在允许集合里的拒绝码 ${result.code}`);
        assert.equal(result.status, status, '被拒绝时状态不得改变');
        assert.equal(result.revisionBump, false, '被拒绝时不得 bump revision');
        assert.equal(result.removed, false, '被拒绝时不得删除');
      }
    }
  }
  assert.equal(ok + rejected, 45, '矩阵必须覆盖全部 5×9 组合');
  assert.equal(ok, 19, '允许格数变化说明迁移表被改动过（需重新评审）');
  assert.equal(rejected, 26, '拒绝格数变化说明迁移表被改动过（需重新评审）');
});

test('B2 每个 (status, action) 组合都恰好命中一次（无 undefined 格）', () => {
  for (const status of MEMORY_LIFECYCLE_STATUSES) {
    for (const action of MEMORY_ACTIONS) {
      const result = transitionMemory({ status, action });
      assert.ok(result !== undefined && result !== null, `${status}+${action} 无结果`);
      assert.equal(typeof result.ok, 'boolean');
    }
  }
  assert.equal(MEMORY_LIFECYCLE_STATUSES.length, 5);
  assert.equal(MEMORY_ACTIONS.length, 9);
});

test('B3 5 个状态都可达（矩阵里有入边）', () => {
  const reachable = new Set<MemoryLifecycleStatus>();
  for (const status of MEMORY_LIFECYCLE_STATUSES) {
    for (const action of MEMORY_ACTIONS) {
      const result = transitionMemory({ status, action });
      if (result.ok && !result.removed) reachable.add(result.status);
    }
  }
  for (const status of MEMORY_LIFECYCLE_STATUSES) {
    assert.ok(reachable.has(status), `状态 ${status} 不可达，说明迁移表断链`);
  }
});

test('B4 正向：candidate + confirm → active，且 revision+1', () => {
  const result = transitionMemory({ status: 'candidate', action: 'confirm' });
  assert.deepEqual(result, { ok: true, status: 'active', revisionBump: true, removed: false, code: null });
});

test('B5 反向：candidate 不得 enable（不能跳过用户确认直接生效）', () => {
  const result = transitionMemory({ status: 'candidate', action: 'enable' });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, 'transition_not_allowed');
});

test('B6 反向：candidate+reject_candidate → disabled；再次拒绝必须报 candidate_already_rejected', () => {
  const rejected = transitionMemory({ status: 'candidate', action: 'reject_candidate' });
  assert.deepEqual(rejected, { ok: true, status: 'disabled', revisionBump: true, removed: false, code: null });
  const again = transitionMemory({ status: 'disabled', action: 'reject_candidate' });
  assert.equal(again.ok, false);
  assert.equal(again.ok === false && again.code, 'candidate_already_rejected');
});

test('B7 反向：active 不得再次 confirm，也不得 enable（幂等不冒充成功）', () => {
  assert.equal(transitionMemory({ status: 'active', action: 'confirm' }).ok, false);
  assert.equal(transitionMemory({ status: 'active', action: 'enable' }).ok, false);
  assert.equal(transitionMemory({ status: 'active', action: 'reject_candidate' }).ok, false);
});

test('B8 停用可逆：active→disabled→active，每次都 bump revision', () => {
  const off = transitionMemory({ status: 'active', action: 'disable' });
  assert.deepEqual(off, { ok: true, status: 'disabled', revisionBump: true, removed: false, code: null });
  const on = transitionMemory({ status: 'disabled', action: 'enable' });
  assert.deepEqual(on, { ok: true, status: 'active', revisionBump: true, removed: false, code: null });
});

test('B9 终态 superseded：除物理删除外一律 superseded_is_terminal', () => {
  for (const action of MEMORY_ACTIONS) {
    const result = transitionMemory({ status: 'superseded', action });
    if (action === 'delete') {
      assert.equal(result.ok, true, 'superseded 允许历史清理（物理删除）');
      continue;
    }
    assert.equal(result.ok, false, `superseded + ${action} 不得成功`);
    assert.equal(result.ok === false && result.code, 'superseded_is_terminal');
  }
});

test('B10 终态 expired：除物理删除外一律 expired_requires_reactivation', () => {
  for (const action of MEMORY_ACTIONS) {
    const result = transitionMemory({ status: 'expired', action });
    if (action === 'delete') {
      assert.equal(result.ok, true);
      continue;
    }
    assert.equal(result.ok, false, `expired + ${action} 不得成功`);
    assert.equal(result.ok === false && result.code, 'expired_requires_reactivation');
  }
});

test('B11 反向：expired 不得 enable（过期 ≠ 停用，复议要新建一条）', () => {
  const result = transitionMemory({ status: 'expired', action: 'enable' });
  assert.equal(result.ok, false);
  assert.equal(result.ok === false && result.code, 'expired_requires_reactivation');
});

test('B12 supersede 只能从 active/disabled 进入，候选不参与版本链', () => {
  for (const status of ['active', 'disabled'] as const) {
    const result = transitionMemory({ status, action: 'supersede' });
    assert.deepEqual(result, { ok: true, status: 'superseded', revisionBump: true, removed: false, code: null });
  }
  const fromCandidate = transitionMemory({ status: 'candidate', action: 'supersede' });
  assert.equal(fromCandidate.ok, false);
  assert.equal(fromCandidate.ok === false && fromCandidate.code, 'transition_not_allowed');
});

test('B13 expire 与 sweepExpiredMemories 对齐：active 与 candidate 都会落成 expired', () => {
  for (const status of ['active', 'candidate'] as const) {
    const result = transitionMemory({ status, action: 'expire' });
    assert.deepEqual(result, { ok: true, status: 'expired', revisionBump: true, removed: false, code: null });
  }
});

test('B14 edit / correct 只允许 active 或 candidate；disabled 上必须报 edit_requires_active_or_candidate', () => {
  for (const action of ['edit', 'correct'] as const) {
    for (const status of ['active', 'candidate'] as const) {
      const result = transitionMemory({ status, action });
      assert.equal(result.ok, true, `${status}+${action} 应当允许`);
      assert.equal(result.ok === true && result.status, status, 'edit/correct 不改变状态');
      assert.equal(result.ok === true && result.revisionBump, true, 'edit/correct 必须 bump revision');
    }
    const denied = transitionMemory({ status: 'disabled', action });
    assert.equal(denied.ok, false);
    assert.equal(denied.ok === false && denied.code, 'edit_requires_active_or_candidate');
  }
});

test('B15 delete 从 5 个状态都允许，且只标记 removed、不 bump revision', () => {
  for (const status of MEMORY_LIFECYCLE_STATUSES) {
    const result = transitionMemory({ status, action: 'delete' });
    assert.equal(result.ok, true, `${status}+delete 应当允许`);
    assert.equal(result.ok === true && result.removed, true);
    assert.equal(result.ok === true && result.revisionBump, false, '删除不需要 bump revision');
  }
});

test('B16 revisionBump 语义不变量：除 delete 外所有成功格都必须 bump', () => {
  for (const status of MEMORY_LIFECYCLE_STATUSES) {
    for (const action of MEMORY_ACTIONS) {
      const result = transitionMemory({ status, action });
      if (!result.ok) continue;
      if (action === 'delete') {
        assert.equal(result.revisionBump, false);
        assert.equal(result.removed, true);
      } else {
        assert.equal(result.revisionBump, true, `${status}+${action} 改了状态或内容却没 bump revision`);
        assert.equal(result.removed, false);
      }
    }
  }
});

test('B17 delete_requires_revision_match 不由状态机返回（版本匹配是调用方 assertRevision 的职责）', () => {
  const codes = new Set<string>();
  for (const status of MEMORY_LIFECYCLE_STATUSES) {
    for (const action of MEMORY_ACTIONS) {
      const result = transitionMemory({ status, action });
      if (!result.ok) codes.add(result.code);
    }
  }
  assert.equal(codes.has('delete_requires_revision_match'), false);
  assert.deepEqual([...codes].sort(), [
    'candidate_already_rejected', 'edit_requires_active_or_candidate',
    'expired_requires_reactivation', 'superseded_is_terminal', 'transition_not_allowed',
  ].sort());
});

test('B18 拒绝码全集固定 6 个（新增/删除码必须同步评审）', () => {
  assert.equal(REJECT_CODES.size, 6);
});

/* ==========================================================================
 * C. §05 去重归一化 / 去重键 / findDuplicates
 * ========================================================================== */

test('C1 归一化：全角字母数字 → 半角小写（ＡＢＣ１２３ ≡ abc123）', () => {
  assert.equal(normalizeMemoryText('ＡＢＣ１２３'), 'abc123');
  assert.equal(normalizeMemoryText('ＡＢＣ１２３'), normalizeMemoryText('abc123'));
});

test('C2 归一化：大小写差异抹平（ESP32-C3 ≡ esp32 c3）', () => {
  assert.equal(normalizeMemoryText('ESP32-C3'), 'esp32c3');
  assert.equal(normalizeMemoryText('ESP32-C3'), normalizeMemoryText('esp32 c3'));
});

test('C3 归一化：空白（空格/制表/换行）全部抹掉', () => {
  assert.equal(normalizeMemoryText('  我 喜欢\n深色\t主题  '), '我喜欢深色主题');
  assert.equal(normalizeMemoryText('我 喜欢\n深色\t主题'), normalizeMemoryText('我喜欢深色主题'));
});

test('C4 归一化：中文标点差异抹平', () => {
  const canonical = normalizeMemoryText('我喜欢深色主题');
  assert.equal(normalizeMemoryText('我喜欢深色主题！'), canonical);
  assert.equal(normalizeMemoryText('「我喜欢深色主题。」'), canonical);
  assert.equal(normalizeMemoryText('我喜欢，深色、主题？'), canonical);
  assert.equal(normalizeMemoryText('我喜欢——深色……主题'), canonical);
});

test('C5 归一化：英文/全角标点与符号差异抹平', () => {
  const canonical = normalizeMemoryText('我喜欢深色主题');
  assert.equal(normalizeMemoryText('我喜欢深色主题!'), canonical);
  assert.equal(normalizeMemoryText('我喜欢(深色)主题'), canonical);
  assert.equal(normalizeMemoryText('我喜欢＋深色＆主题'), canonical);
});

test('C6 归一化是幂等的（再归一化一次结果不变）', () => {
  const once = normalizeMemoryText('我喜欢 深色主题！！');
  assert.equal(normalizeMemoryText(once), once);
});

test('C7 归一化不吞掉语义差异（反向：浅色 ≠ 深色）', () => {
  assert.notEqual(normalizeMemoryText('我喜欢深色主题'), normalizeMemoryText('我喜欢浅色主题'));
  assert.notEqual(dedupeKeyOf({ kind: 'preference', content: '我喜欢深色主题', topicId: null }),
    dedupeKeyOf({ kind: 'preference', content: '我喜欢浅色主题', topicId: null }));
});

test('C8 dedupeKey：同 kind + 同主题 + 归一化后同文本 → 同键（标点/空格/大小写/全角都不影响）', () => {
  const a = dedupeKeyOf({ kind: 'preference', content: '我喜欢深色主题', topicId: 'topic-1' });
  const b = dedupeKeyOf({ kind: 'preference', content: '我喜欢 深色主题！', topicId: 'topic-1' });
  const c = dedupeKeyOf({ kind: 'preference', content: '我喜欢深色主题', topicId: 'topic-1' });
  assert.equal(a, b);
  assert.equal(a, c);
});

test('C9 dedupeKey：kind / 主题域 / 全局域 任一不同都要分开（反向）', () => {
  const base = dedupeKeyOf({ kind: 'preference', content: '我喜欢深色主题', topicId: 'topic-1' });
  assert.notEqual(base, dedupeKeyOf({ kind: 'interest', content: '我喜欢深色主题', topicId: 'topic-1' }));
  assert.notEqual(base, dedupeKeyOf({ kind: 'preference', content: '我喜欢深色主题', topicId: 'topic-2' }));
  assert.notEqual(base, dedupeKeyOf({ kind: 'preference', content: '我喜欢深色主题', topicId: null }));
});

test('C10 dedupeKey：内容里带分隔符也不会撞键', () => {
  const a = dedupeKeyOf({ kind: 'preference', content: 'a|b:c', topicId: null });
  const b = dedupeKeyOf({ kind: 'preference', content: 'a', topicId: null });
  assert.notEqual(a, b);
});

test('C11 findDuplicates：命中同 kind 同主题的等价记忆', () => {
  const ids = findDuplicates({
    candidate: { kind: 'preference', content: '我喜欢深色主题', topicId: 'topic-1' },
    existing: [
      { id: 'm1', kind: 'preference', content: '我喜欢 深色主题！', topicId: 'topic-1' },
      { id: 'm2', kind: 'preference', content: '我喜欢浅色主题', topicId: 'topic-1' },
    ],
  });
  assert.deepEqual(ids, ['m1']);
});

test('C12 findDuplicates：kind 不同不算重复（反向）', () => {
  const ids = findDuplicates({
    candidate: { kind: 'preference', content: '我喜欢深色主题', topicId: 'topic-1' },
    existing: [{ id: 'm1', kind: 'interest', content: '我喜欢深色主题', topicId: 'topic-1' }],
  });
  assert.deepEqual(ids, []);
});

test('C13 findDuplicates：主题域不同不算重复（反向）', () => {
  const ids = findDuplicates({
    candidate: { kind: 'preference', content: '我喜欢深色主题', topicId: 'topic-1' },
    existing: [
      { id: 'm1', kind: 'preference', content: '我喜欢深色主题', topicId: 'topic-2' },
      { id: 'm2', kind: 'preference', content: '我喜欢深色主题', topicId: null },
    ],
  });
  assert.deepEqual(ids, []);
});

test('C14 findDuplicates：多个等价记忆全部返回，并保持输入顺序；空列表返回空数组', () => {
  const ids = findDuplicates({
    candidate: { kind: 'contextual_fact', content: '我的常用编辑器是 VS Code', topicId: null },
    existing: [
      { id: 'b', kind: 'contextual_fact', content: '我的常用编辑器是  ＶＳ ＣＯＤＥ', topicId: null },
      { id: 'x', kind: 'contextual_fact', content: '我的常用编辑器是 Vim', topicId: null },
      { id: 'a', kind: 'contextual_fact', content: '我的常用编辑器是 VS Code。', topicId: null },
    ],
  });
  assert.deepEqual(ids, ['b', 'a']);
  assert.deepEqual(findDuplicates({
    candidate: { kind: 'goal', content: '三个月内学会 Go', topicId: null },
    existing: [],
  }), []);
});

/* ==========================================================================
 * D. §05 冲突识别（六种关系 + 两条业务硬要求）
 * ========================================================================== */

test('D1 duplicate：写法不同但归一化后完全一致 → 不取代', () => {
  const verdict = detectConflict({
    prev: { kind: 'preference', content: '我喜欢深色主题。' },
    next: { kind: 'preference', content: '我喜欢 深色主题！' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'duplicate');
  assert.equal(verdict.supersedes, false);
  assert.ok(verdict.rationale.length > 0);
});

test('D2 【§05 举例① 硬要求】之前用 STM32F103、之后用 ESP32-C3 → coexistence，supersedes=false', () => {
  const verdict = detectConflict({
    prev: { kind: 'contextual_fact', content: '之前用 STM32F103 做控制板' },
    next: { kind: 'contextual_fact', content: '之后用 ESP32-C3 做控制板' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'coexistence', '两个事实可同时有效，不能简单覆盖');
  assert.equal(verdict.supersedes, false);
  assert.match(verdict.rationale, /STM32F103/);
});

test('D3 【§05 举例① 同一判定的另一半】不带时间词、纯型号更换 → 仍然 coexistence', () => {
  const verdict = detectConflict({
    prev: { kind: 'contextual_fact', content: '我使用 STM32F103' },
    next: { kind: 'contextual_fact', content: '我使用 ESP32-C3' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'coexistence');
  assert.equal(verdict.supersedes, false);
});

test('D4 【§05 举例② 硬要求】偏好 A 改成偏好 B → preference_change，supersedes=true', () => {
  const verdict = detectConflict({
    prev: { kind: 'preference', content: '我喜欢深色主题' },
    next: { kind: 'preference', content: '我喜欢浅色主题' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'preference_change', '偏好是单值取向，必须记录变化');
  assert.equal(verdict.supersedes, true, '旧偏好必须失效，不能让 AI 继续用旧的');
  assert.match(verdict.rationale, /偏好/);
});

test('D5 preference_change：措辞完全不同的偏好改变也判为改变', () => {
  const verdict = detectConflict({
    prev: { kind: 'preference', content: '偏好深色模式' },
    next: { kind: 'preference', content: '更喜欢亮色模式' },
    prevUpdatedAt: 100,
    nextUpdatedAt: 200,
  });
  assert.equal(verdict.kind, 'preference_change');
  assert.equal(verdict.supersedes, true);
});

test('D6 乱序保护：新条目 updated_at 更早时，即使判定为变化也不得取代', () => {
  const verdict = detectConflict({
    prev: { kind: 'preference', content: '我喜欢深色主题' },
    next: { kind: 'preference', content: '我喜欢浅色主题' },
    prevUpdatedAt: 5000,
    nextUpdatedAt: 4000,
  });
  assert.equal(verdict.kind, 'preference_change');
  assert.equal(verdict.supersedes, false);
  assert.match(verdict.rationale, /乱序/);
});

test('D7 refinement：新内容包含旧内容的全部信息 → 补充而非冲突', () => {
  const verdict = detectConflict({
    prev: { kind: 'knowledge', content: '我负责后端接口' },
    next: { kind: 'knowledge', content: '我负责后端接口和数据库迁移' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'refinement');
  assert.equal(verdict.supersedes, false);
});

test('D8 correction：用户明确纠错 → 取代旧条目并留痕', () => {
  const verdict = detectConflict({
    prev: { kind: 'contextual_fact', content: '我的常驻城市是杭州' },
    next: { kind: 'contextual_fact', content: '其实是上海，我说错了' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'correction');
  assert.equal(verdict.supersedes, true);
});

test('D9 contradiction：同一属性互斥取值且无时间跨度 → 交给用户裁决，不自动覆盖', () => {
  const verdict = detectConflict({
    prev: { kind: 'contextual_fact', content: '我的生日是3月5日' },
    next: { kind: 'contextual_fact', content: '我的生日是4月6日' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'contradiction');
  assert.equal(verdict.supersedes, false);
});

test('D10 coexistence：两个并列兴趣不互相取代', () => {
  const verdict = detectConflict({
    prev: { kind: 'interest', content: '我喜欢摄影' },
    next: { kind: 'interest', content: '我喜欢徒步' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'coexistence');
  assert.equal(verdict.supersedes, false);
});

test('D11 preference_change：兴趣被否定/更替措辞时按变化处理', () => {
  const verdict = detectConflict({
    prev: { kind: 'interest', content: '我喜欢摄影' },
    next: { kind: 'interest', content: '我以前喜欢摄影，现在更喜欢徒步' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'preference_change');
  assert.equal(verdict.supersedes, true);
});

test('D12 coexistence：不同 kind 之间一律不互相取代', () => {
  const verdict = detectConflict({
    prev: { kind: 'goal', content: '三个月内学会 Go 语言' },
    next: { kind: 'progress', content: '已经学到第 3 章' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'coexistence');
  assert.equal(verdict.supersedes, false);
});

test('D13 coexistence：学习进度是时间序列快照，旧进度不因新进度失效', () => {
  const verdict = detectConflict({
    prev: { kind: 'progress', content: '学到第 3 章' },
    next: { kind: 'progress', content: '学到第 5 章' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'coexistence');
  assert.equal(verdict.supersedes, false);
});

test('D14 coexistence：实践经验可累积并存', () => {
  const verdict = detectConflict({
    prev: { kind: 'experience', content: '这次失败是因为内存不足' },
    next: { kind: 'experience', content: '这次成功是因为换了查询方案' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  });
  assert.equal(verdict.kind, 'coexistence');
  assert.equal(verdict.supersedes, false);
});

test('D15 六种关系都能被产出（每种至少一个真实用例）', () => {
  const cases: Array<{ prev: { kind: MemoryKind; content: string }; next: { kind: MemoryKind; content: string }; expected: string }> = [
    { prev: { kind: 'preference', content: '我喜欢深色主题' }, next: { kind: 'preference', content: '我喜欢深色主题！' }, expected: 'duplicate' },
    { prev: { kind: 'knowledge', content: '我负责后端接口' }, next: { kind: 'knowledge', content: '我负责后端接口与数据库迁移' }, expected: 'refinement' },
    { prev: { kind: 'contextual_fact', content: '我的常驻城市是杭州' }, next: { kind: 'contextual_fact', content: '其实不是杭州，而是上海' }, expected: 'correction' },
    { prev: { kind: 'preference', content: '我喜欢深色主题' }, next: { kind: 'preference', content: '我喜欢浅色主题' }, expected: 'preference_change' },
    { prev: { kind: 'contextual_fact', content: '我的生日是3月5日' }, next: { kind: 'contextual_fact', content: '我的生日是4月6日' }, expected: 'contradiction' },
    { prev: { kind: 'contextual_fact', content: '之前用 STM32F103' }, next: { kind: 'contextual_fact', content: '之后用 ESP32-C3' }, expected: 'coexistence' },
  ];
  for (const item of cases) {
    const verdict = detectConflict({ ...item, prevUpdatedAt: 1000, nextUpdatedAt: 2000 });
    assert.equal(verdict.kind, item.expected, `${item.prev.content} → ${item.next.content}`);
    assert.ok(verdict.rationale.trim().length > 0, '每种判定都必须给出理由');
  }
  assert.equal(new Set(cases.map((item) => item.expected)).size, 6, '六种关系都要有覆盖');
});

test('D16 supersedes 不变量：只有 preference_change / correction 且新条目不更早时才为 true', () => {
  const pairs: Array<{ prev: { kind: MemoryKind; content: string }; next: { kind: MemoryKind; content: string } }> = [
    { prev: { kind: 'preference', content: '我喜欢深色主题' }, next: { kind: 'preference', content: '我喜欢浅色主题' } },
    { prev: { kind: 'preference', content: '我喜欢深色主题' }, next: { kind: 'preference', content: '我喜欢深色主题！' } },
    { prev: { kind: 'knowledge', content: '我负责后端接口' }, next: { kind: 'knowledge', content: '我负责后端接口与数据库迁移' } },
    { prev: { kind: 'contextual_fact', content: '我的常驻城市是杭州' }, next: { kind: 'contextual_fact', content: '其实是上海' } },
    { prev: { kind: 'contextual_fact', content: '之前用 STM32F103' }, next: { kind: 'contextual_fact', content: '后来用 ESP32-C3' } },
    { prev: { kind: 'interest', content: '我喜欢摄影' }, next: { kind: 'interest', content: '我喜欢徒步' } },
  ];
  for (const pair of pairs) {
    for (const [prevUpdatedAt, nextUpdatedAt] of [[1000, 2000], [2000, 1000], [1000, 1000]] as const) {
      const verdict = detectConflict({ ...pair, prevUpdatedAt, nextUpdatedAt });
      if (!verdict.supersedes) continue;
      assert.ok(
        verdict.kind === 'preference_change' || verdict.kind === 'correction',
        `只有偏好变化与纠正允许取代，${verdict.kind} 不得取代`,
      );
      assert.ok(nextUpdatedAt >= prevUpdatedAt, '新条目更早时不得取代');
    }
  }
});

test('D17 判定确定性：同输入重复调用结果完全一致', () => {
  const input = {
    prev: { kind: 'contextual_fact' as const, content: '之前用 STM32F103 做控制板' },
    next: { kind: 'contextual_fact' as const, content: '之后用 ESP32-C3 做控制板' },
    prevUpdatedAt: 1000,
    nextUpdatedAt: 2000,
  };
  const first = detectConflict(input);
  const second = detectConflict(input);
  assert.deepEqual(first, second);
});

/* ==========================================================================
 * E. R-02：memory_sources 来源类型前置拒绝
 * ========================================================================== */

test('E1 支持集逐字等于 memory_sources 的 CHECK 8 值（不得私自加 resource）', () => {
  assert.equal(MEMORY_SOURCE_KINDS_SUPPORTED.length, 8);
  assert.deepEqual([...MEMORY_SOURCE_KINDS_SUPPORTED].sort(), [...EXPECTED_SOURCE_KINDS].sort());
  assert.equal((MEMORY_SOURCE_KINDS_SUPPORTED as readonly string[]).includes('resource'), false);
});

test('E2 正向：8 个支持的类型全部放行（不抛）', () => {
  for (const kind of EXPECTED_SOURCE_KINDS) {
    assert.doesNotThrow(() => assertMemorySourceKindSupported(kind), `type=${kind} 应当放行`);
    assert.equal(isMemorySourceKindSupported(kind), true);
  }
});

test('E3 反向：resource 必须被拒绝，错误码与提示语义固定', () => {
  assert.equal(isMemorySourceKindSupported('resource'), false);
  assert.throws(
    () => assertMemorySourceKindSupported('resource'),
    (error: unknown) => {
      assert.ok(error instanceof MemorySourceKindUnsupportedError, '必须是本模块的可归因错误类型');
      assert.equal(error.code, 'memory_source_kind_unsupported');
      assert.equal(error.code, MEMORY_SOURCE_KIND_UNSUPPORTED_CODE);
      assert.equal(error.sourceKind, 'resource');
      assert.match(error.message, /resource/);
      assert.match(error.message, /MEMORY-002/, '必须说明 resource 来源要等 MEMORY-002 迁移后才支持');
      return true;
    },
  );
});

test('E4 反向：未知类型一律 fail closed（同样报 memory_source_kind_unsupported）', () => {
  for (const kind of ['', 'growth_event', 'RESOURCE', 'Resource']) {
    assert.throws(
      () => assertMemorySourceKindSupported(kind),
      (error: unknown) => {
        assert.ok(error instanceof MemorySourceKindUnsupportedError);
        assert.equal(error.code, 'memory_source_kind_unsupported');
        return true;
      },
      `type=${kind} 应当被拒绝`,
    );
  }
});

test('E5 引用解析 + 批量校验：合法的多来源放行，含 resource 的整批拒绝', () => {
  assert.equal(memorySourceKindOf('capture:cap-1'), 'capture');
  assert.equal(memorySourceKindOf('conversation:cnv-1'), 'conversation');
  assert.equal(memorySourceKindOf('resource:res-1'), 'resource');
  assert.equal(memorySourceKindOf('没有冒号'), '');
  assert.doesNotThrow(() => assertMemorySourceRefsSupported(['capture:cap-1', 'topic:topic-1', 'conversation:cnv-1']));
  assert.throws(
    () => assertMemorySourceRefsSupported(['capture:cap-1', 'resource:res-1']),
    (error: unknown) => {
      assert.ok(error instanceof MemorySourceKindUnsupportedError);
      assert.equal(error.sourceKind, 'resource');
      return true;
    },
  );
});
