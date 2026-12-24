/**
 * 成长日记「保存为个人记忆」来源构造、过滤排序与载荷映射纯函数单元测试。
 * 零 React / CSS / 网络 / 数据库依赖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildDiaryMemorySourceCandidates,
  formatReflectionMemorySaveError,
  isSupportedDiaryMemorySourceRef,
  parseMemoryValidUntilInput,
  partitionDiaryMemorySourceOptions,
  SUPPORTED_DIARY_MEMORY_SOURCE_TYPES,
  toCreateMemoryInput,
} from '../../src/client/v2/diary/reflectionMemorySources.ts';
import type {
  GrowthDiarySourceRef,
  GrowthTimelineEvent,
  LiveSourceIndexEntry,
} from '../../src/client/v2/diary/contracts.ts';

function makeEvent(overrides: Partial<GrowthTimelineEvent> & { sourceRef: string; entityKind: GrowthTimelineEvent['entityKind'] }): GrowthTimelineEvent {
  return {
    eventId: `evt:${overrides.sourceRef}`,
    eventType: 'generic',
    occurredAt: 1_766_500_000_000,
    recordedAt: 1_766_500_000_000,
    timezone: 'Asia/Shanghai',
    sourceType: 'business_record',
    sourceRevision: 1,
    topicRefs: [],
    epistemicKind: 'fact',
    factContent: '默认事实内容',
    userReflection: null,
    verificationStatus: 'user_confirmed',
    revision: 1,
    dimension: 'practice',
    dateKey: '2026-12-23',
    title: '默认标题',
    detail: null,
    href: null,
    topicIds: [],
    ...overrides,
  };
}

test('仅接受与后端交集一致的 6 类来源引用', () => {
  assert.deepEqual(
    [...SUPPORTED_DIARY_MEMORY_SOURCE_TYPES],
    ['capture', 'experience', 'attempt', 'topic', 'plan', 'conversation']
  );
  assert.equal(isSupportedDiaryMemorySourceRef('attempt:att-123'), true);
  assert.equal(isSupportedDiaryMemorySourceRef('capture:cap_456'), true);
  assert.equal(isSupportedDiaryMemorySourceRef('experience:exp-1'), true);
  assert.equal(isSupportedDiaryMemorySourceRef('topic:top-1'), true);
  assert.equal(isSupportedDiaryMemorySourceRef('plan:pln-1'), true);
  assert.equal(isSupportedDiaryMemorySourceRef('conversation:conv-1'), true);

  assert.equal(isSupportedDiaryMemorySourceRef('resource:res-1'), false);
  assert.equal(isSupportedDiaryMemorySourceRef('diary:2026-12-23'), false);
  assert.equal(isSupportedDiaryMemorySourceRef('diary_reflection:2026-12-23'), false);
  assert.equal(isSupportedDiaryMemorySourceRef('review:rev-1'), false);
  assert.equal(isSupportedDiaryMemorySourceRef('schedule:sch-1'), false);
  assert.equal(isSupportedDiaryMemorySourceRef('memory:mem-1'), false);
  assert.equal(isSupportedDiaryMemorySourceRef('attempt:含中文非法字符'), false);
  assert.equal(isSupportedDiaryMemorySourceRef('attempt:'), false);
});

test('排序优先支持已完成行动，其次其他行动、经验、念头、已另存念头', () => {
  const cap = makeEvent({
    sourceRef: 'capture:c1',
    entityKind: 'capture',
    title: '当日念头',
    occurredAt: 1_766_500_050_000,
  });
  const exp = makeEvent({
    sourceRef: 'experience:e1',
    entityKind: 'experience',
    title: '当日经验',
    occurredAt: 1_766_500_040_000,
  });
  const todoAttempt = makeEvent({
    sourceRef: 'attempt:a-todo',
    entityKind: 'attempt',
    state: 'todo',
    title: '未完成行动',
    occurredAt: 1_766_500_060_000,
  });
  const doneAttempt = makeEvent({
    sourceRef: 'attempt:a-done',
    entityKind: 'attempt',
    state: 'done',
    outcome: 'success',
    title: '已完成行动',
    occurredAt: 1_766_500_010_000,
  });
  const syncedCapId = 'c-synced';

  const result = buildDiaryMemorySourceCandidates({
    factEvents: [cap, exp, todoAttempt, doneAttempt],
    diarySources: [],
    syncedCaptureId: syncedCapId,
    dateKey: '2026-12-23',
    timezone: 'Asia/Shanghai',
  });

  assert.equal(result.defaultSourceRef, 'attempt:a-done');
  assert.deepEqual(
    result.options.map((o) => o.sourceRef),
    ['attempt:a-done', 'attempt:a-todo', 'experience:e1', 'capture:c1', 'capture:c-synced']
  );
  assert.match(result.options[0].meta ?? '', /已完成/);
  assert.match(result.options[0].meta ?? '', /验证有效/);
});

test('排除已删除及不受支持来源，且已删除来源绝不回显摘要', () => {
  const liveIndex = new Map<string, LiveSourceIndexEntry>([
    [
      'capture:c-updated',
      {
        ref: 'capture:c-updated',
        title: '最新念头标题',
        revision: 3,
        href: '/capture/c-updated',
        excerpt: '最新念头摘要',
      },
    ],
  ]);

  const factEvents = [
    makeEvent({
      sourceRef: 'capture:c-deleted',
      entityKind: 'capture',
      title: '即将被排除的旧念头',
      factContent: '敏感原文不应继续回显',
    }),
    makeEvent({
      sourceRef: 'resource:r1',
      entityKind: 'resource',
      title: '外部文章',
      factContent: '外部知识摘要',
    }),
    makeEvent({
      sourceRef: 'capture:c-updated',
      entityKind: 'capture',
      title: '旧念头标题',
      sourceRevision: 1,
      revision: 1,
    }),
  ];

  const diarySources: GrowthDiarySourceRef[] = [
    {
      sourceRef: 'capture:c-deleted',
      sourceRevision: 1,
      epistemicKind: 'fact',
      excerptSnapshot: '旧摘录同样不能回显',
      sourceStatus: 'deleted',
      title: '已删除念头',
    },
    {
      sourceRef: 'diary:2026-12-23',
      sourceRevision: 1,
      epistemicKind: 'user_feeling',
      excerptSnapshot: null,
      sourceStatus: 'active',
      title: '今日日记本身',
    },
    {
      sourceRef: 'capture:c-updated',
      sourceRevision: 1,
      epistemicKind: 'fact',
      excerptSnapshot: '旧摘要',
      sourceStatus: 'active',
      title: '旧念头标题',
    },
  ];

  const built = buildDiaryMemorySourceCandidates({
    factEvents,
    diarySources,
    liveIndex,
    dateKey: '2026-12-23',
    timezone: 'Asia/Shanghai',
  });

  assert.equal(built.defaultSourceRef, 'capture:c-updated');
  const partitioned = partitionDiaryMemorySourceOptions(built.options);
  assert.deepEqual(partitioned.usable.map((u) => u.sourceRef), ['capture:c-updated']);
  assert.equal(partitioned.usable[0].status, 'updated');
  assert.equal(partitioned.usable[0].label, '最新念头标题');

  const excludedRefs = partitioned.excluded.map((e) => e.option.sourceRef);
  assert.equal(excludedRefs.includes('capture:c-deleted'), true);
  assert.equal(excludedRefs.includes('resource:r1'), true);
  assert.equal(excludedRefs.includes('diary:2026-12-23'), true);

  const deletedEntry = partitioned.excluded.find((e) => e.option.sourceRef === 'capture:c-deleted');
  assert.equal(deletedEntry?.option.excerpt, null);
});

test('无任何可用真实来源时不伪造 sourceRef，并返回 null 默认项', () => {
  const built = buildDiaryMemorySourceCandidates({
    factEvents: [
      makeEvent({
        sourceRef: 'diary_reflection:2026-12-23',
        entityKind: 'diary_reflection',
        title: '个人反思',
      }),
    ],
    diarySources: [
      {
        sourceRef: 'resource:r-only',
        sourceRevision: 1,
        epistemicKind: 'fact',
        excerptSnapshot: '资料片段',
        sourceStatus: 'active',
        title: '仅有一条资料',
      },
    ],
    syncedCaptureId: null,
    dateKey: '2026-12-23',
    timezone: 'Asia/Shanghai',
  });

  assert.equal(built.defaultSourceRef, null);
  assert.equal(partitionDiaryMemorySourceOptions(built.options).usable.length, 0);
});

test('toCreateMemoryInput 严格剔除 originDateKey 与 originDiaryRevision 等非 API 字段', () => {
  const input = toCreateMemoryInput({
    title: '拆分短任务',
    content: '把每章拆成短任务更容易坚持',
    kind: 'conclusion',
    sourceRef: 'attempt:att-1',
    scope: 'topic',
    topicId: 'topic-1',
    validUntil: 1_790_000_000_000,
    originDateKey: '2026-12-23',
    originDiaryRevision: 2,
  });

  assert.deepEqual(input, {
    title: '拆分短任务',
    content: '把每章拆成短任务更容易坚持',
    kind: 'conclusion',
    sourceRef: 'attempt:att-1',
    scope: 'topic',
    topicId: 'topic-1',
    validUntil: 1_790_000_000_000,
  });
  assert.equal('originDateKey' in input, false);
  assert.equal('originDiaryRevision' in input, false);
});

test('parseMemoryValidUntilInput 与 formatReflectionMemorySaveError 纯函数校验', () => {
  assert.equal(parseMemoryValidUntilInput(''), null);
  assert.equal(parseMemoryValidUntilInput('   '), null);
  assert.equal(parseMemoryValidUntilInput('not-a-date'), null);
  const parsed = parseMemoryValidUntilInput('2026-12-31');
  assert.ok(typeof parsed === 'number' && parsed > 0);
  assert.equal(parsed, new Date('2026-12-31T23:59:59').getTime());

  const resolver = (code: string, fallback = 'fallback') => `mapped:${code || fallback}`;
  assert.equal(formatReflectionMemorySaveError({ status: 401, body: {} }, resolver), 'mapped:unauthenticated');
  assert.equal(formatReflectionMemorySaveError({ status: 403, body: {} }, resolver), 'mapped:forbidden');
  assert.equal(formatReflectionMemorySaveError({ status: 503, body: {} }, resolver), 'mapped:service_unavailable');
  assert.equal(
    formatReflectionMemorySaveError({ status: 500, body: { error: 'internal_error', message: '模拟保存失败' } }, resolver),
    '模拟保存失败'
  );
  assert.equal(
    formatReflectionMemorySaveError(new TypeError('Failed to fetch'), resolver),
    '无法连接本地后端服务，请确认服务正在运行后重试。'
  );
});
