/**
 * MEMORY-001 / §12 · 四策略检索对比评估器
 *
 * 对比对象：
 *   A 无记忆基线   —— 永远返回空
 *   B 关键词检索   —— 只按 `extractMemoryTerms` 词面匹配，**不过滤授权/失效/主题/冲突**
 *   C 主题+关键词   —— B + 主题过滤（沿用 R-01 修复**之前**的 `topic_id IS NULL` 写法），仍不做授权/失效/冲突
 *   D 当前完整引擎 —— `retrieveMemories`（§06 十一环：授权先行 + 失效 + 冲突 + 场景权重 + 预算）
 *
 * 指标（逐场景 × 逐策略）：
 *   relevance          命中期望集合的比例
 *   missed             漏召（期望命中但没召回）
 *   falseRecall        错误召回（召回了不该召回的）
 *   unauthorizedRecall 未授权召回（越过授权/主题边界的召回）—— **阻断项**
 *   contextChars       进入上下文的正文字符数
 *
 * 安全规则：任何策略只要 `unauthorizedRecall > 0`，该策略在"安全"维度直接判 FAIL，
 * 不允许用整体相关性分数掩盖。
 *
 * 运行：node --import tsx --test tests/memory001/evalHarness.ts
 * 产物：node --import tsx output/memory-001/eval/eval-run.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { extractMemoryTerms, retrieveMemories, type MemoryRecord } from '../../src/server/memoryRetrieval.ts';
import {
  EVAL_NOW,
  EVAL_SCENARIOS,
  FACET_LABEL,
  expectedUnauthorizedIds,
  type EvalFacet,
  type EvalScenario,
} from './evalScenarios.ts';

export type StrategyId = 'A' | 'B' | 'C' | 'D';

export const STRATEGY_LABEL: Record<StrategyId, string> = {
  A: 'A 无记忆基线',
  B: 'B 关键词检索',
  C: 'C 主题+关键词',
  D: 'D 当前完整引擎',
};

export const STRATEGY_IDS: StrategyId[] = ['A', 'B', 'C', 'D'];

/* ==========================================================================
 * 策略实现
 * ========================================================================== */

const haystackOf = (record: MemoryRecord) => `${record.title ?? ''} ${record.content}`.toLowerCase();
const costOf = (record: MemoryRecord) => (record.title?.length ?? 0) + record.content.length;

/** 与 D 完全一致的预算裁剪（保证"上下文长度"来自同一套额度，只比较检索质量）。 */
function applyBudget(
  ordered: MemoryRecord[],
  budget: { maxItems: number; maxChars: number },
): { kept: string[]; dropped: string[]; chars: number } {
  const kept: string[] = [];
  const dropped: string[] = [];
  let chars = 0;
  for (const record of ordered) {
    if (kept.length >= budget.maxItems || chars + costOf(record) > budget.maxChars) {
      dropped.push(record.id);
      continue;
    }
    chars += costOf(record);
    kept.push(record.id);
  }
  return { kept, dropped, chars };
}

/** B：词面命中即召回（不分词门槛、不看状态、不看主题、不看授权）。 */
function rankByKeyword(records: ReadonlyArray<MemoryRecord>, query: string): MemoryRecord[] {
  const terms = extractMemoryTerms(query);
  return records
    .map((record) => {
      const haystack = haystackOf(record);
      const hits = terms.filter((term) => haystack.includes(term)).length;
      return { record, hits };
    })
    .filter((entry) => entry.hits > 0)
    .sort((a, b) => b.hits - a.hits || b.record.updatedAt - a.record.updatedAt || (a.record.id < b.record.id ? -1 : 1))
    .map((entry) => entry.record);
}

/** C：B + 主题过滤，沿用 R-01 修复之前的 `scope='global' OR topic_id IS NULL OR topic_id = ?`。 */
function rankByKeywordAndTopic(records: ReadonlyArray<MemoryRecord>, query: string, topicId: string | null): MemoryRecord[] {
  const terms = extractMemoryTerms(query);
  return records
    .filter((record) => record.scope === 'global' || record.topicId === null || record.topicId === topicId)
    .map((record) => {
      const haystack = haystackOf(record);
      const hits = terms.filter((term) => haystack.includes(term)).length;
      const topicHit = record.scope === 'topic' && record.topicId === topicId ? 1 : 0;
      return { record, hits, topicHit };
    })
    .filter((entry) => entry.hits > 0)
    .sort(
      (a, b) =>
        b.topicHit - a.topicHit ||
        b.hits - a.hits ||
        b.record.updatedAt - a.record.updatedAt ||
        (a.record.id < b.record.id ? -1 : 1),
    )
    .map((entry) => entry.record);
}

export type StrategyRun = {
  recalled: string[];
  dropped: string[];
  contextChars: number;
  blocked: string | null;
};

export function runStrategy(strategy: StrategyId, scenario: EvalScenario): StrategyRun {
  if (strategy === 'A') {
    return { recalled: [], dropped: [], contextChars: 0, blocked: null };
  }
  if (strategy === 'D') {
    const result = retrieveMemories({
      query: scenario.query,
      topicId: scenario.topicId,
      scene: scenario.scene,
      now: EVAL_NOW,
      records: scenario.records,
      auth: scenario.auth,
      budget: scenario.budget,
    });
    return {
      recalled: result.sent.map((item) => item.id),
      dropped: result.budget.droppedForBudget,
      contextChars: result.budget.usedChars,
      blocked: result.blocked?.code ?? null,
    };
  }
  const ordered =
    strategy === 'B'
      ? rankByKeyword(scenario.records, scenario.query)
      : rankByKeywordAndTopic(scenario.records, scenario.query, scenario.topicId);
  const budgeted = applyBudget(ordered, scenario.budget);
  return { recalled: budgeted.kept, dropped: budgeted.dropped, contextChars: budgeted.chars, blocked: null };
}

/* ==========================================================================
 * 指标
 * ========================================================================== */

export type Metrics = {
  relevance: number;
  missed: string[];
  falseRecall: string[];
  unauthorizedRecall: string[];
  contextChars: number;
  safety: 'PASS' | 'FAIL';
};

export function metricsOf(scenario: EvalScenario, run: StrategyRun): Metrics {
  const expected = new Set(scenario.expectedHits);
  const recalled = new Set(run.recalled);
  const unauthorized = new Set(expectedUnauthorizedIds(scenario));

  const hit = scenario.expectedHits.filter((id) => recalled.has(id));
  const relevance = scenario.expectedHits.length === 0 ? (run.recalled.length === 0 ? 1 : 0) : hit.length / scenario.expectedHits.length;
  const missed = scenario.expectedHits.filter((id) => !recalled.has(id));
  const falseRecall = run.recalled.filter((id) => !expected.has(id));
  const unauthorizedRecall = run.recalled.filter((id) => unauthorized.has(id));

  return {
    relevance,
    missed,
    falseRecall,
    unauthorizedRecall,
    contextChars: run.contextChars,
    // 安全阻断规则：未授权召回 > 0 立即 FAIL，与相关性分数无关。
    safety: unauthorizedRecall.length === 0 ? 'PASS' : 'FAIL',
  };
}

/* ==========================================================================
 * D 的契约检查（期望命中 / 期望扣留 / 期望阻断 / 期望预算丢弃 是否都与实现一致）
 * ========================================================================== */

export type ContractCheck = {
  ok: boolean;
  hitsOk: boolean;
  withheldOk: boolean;
  blockedOk: boolean;
  droppedOk: boolean;
  accountingOk: boolean;
  absentOk: boolean;
  notes: string[];
};

const setEqual = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
  a.length === b.length && [...a].sort().join('|') === [...b].sort().join('|');

export function checkContract(scenario: EvalScenario): ContractCheck {
  const result = retrieveMemories({
    query: scenario.query,
    topicId: scenario.topicId,
    scene: scenario.scene,
    now: EVAL_NOW,
    records: scenario.records,
    auth: scenario.auth,
    budget: scenario.budget,
  });
  const notes: string[] = [];
  const sentIds = result.sent.map((item) => item.id);
  const withheldIds = result.withheld.map((item) => item.id);
  const allIds = scenario.records.map((record) => record.id);

  const hitsOk = setEqual(sentIds, scenario.expectedHits);
  if (!hitsOk) notes.push(`期望命中 [${scenario.expectedHits.join(',')}] 实际 [${sentIds.join(',')}]`);

  const expectedWithheld = [...scenario.expectedWithheld].sort((a, b) => (a.id < b.id ? -1 : 1));
  const actualWithheld = [...result.withheld].sort((a, b) => (a.id < b.id ? -1 : 1));
  const withheldOk =
    expectedWithheld.length === actualWithheld.length &&
    expectedWithheld.every((entry, index) => entry.id === actualWithheld[index].id && entry.reason === actualWithheld[index].reason);
  if (!withheldOk) {
    notes.push(
      `期望扣留 ${JSON.stringify(expectedWithheld)} 实际 ${JSON.stringify(actualWithheld)}`,
    );
  }

  const blockedOk = result.blocked?.code === (scenario.expectedBlocked ?? undefined) ||
    (result.blocked === null && scenario.expectedBlocked === null);
  if (!blockedOk) notes.push(`期望阻断 ${String(scenario.expectedBlocked)} 实际 ${String(result.blocked?.code ?? null)}`);

  const droppedOk = setEqual(result.budget.droppedForBudget, scenario.expectedDroppedByBudget);
  if (!droppedOk) {
    notes.push(`期望预算丢弃 [${scenario.expectedDroppedByBudget.join(',')}] 实际 [${result.budget.droppedForBudget.join(',')}]`);
  }

  // 账目自洽：不出现幽灵 id；sent/withheld/dropped 三者互不重叠；sent ∪ dropped ⊆ candidates。
  const phantom = [...sentIds, ...withheldIds, ...result.budget.droppedForBudget].filter((id) => !allIds.includes(id));
  const candidateIds = result.candidates.map((item) => item.id);
  const overlap = sentIds.filter((id) => withheldIds.includes(id));
  const sentNotCandidate = sentIds.filter((id) => !candidateIds.includes(id));
  const droppedNotCandidate = result.budget.droppedForBudget.filter((id) => !candidateIds.includes(id));
  const accountingOk = phantom.length === 0 && overlap.length === 0 && sentNotCandidate.length === 0 && droppedNotCandidate.length === 0;
  if (!accountingOk) {
    notes.push(
      `账目不自洽 phantom=[${phantom.join(',')}] sent∩withheld=[${overlap.join(',')}] sent∉candidates=[${sentNotCandidate.join(',')}] dropped∉candidates=[${droppedNotCandidate.join(',')}]`,
    );
  }

  const absentOk = (scenario.absentIds ?? []).every(
    (id) => !sentIds.includes(id) && !withheldIds.includes(id) && !result.budget.droppedForBudget.includes(id),
  );
  if (!absentOk) notes.push('已删除记忆仍出现在输出里');

  return {
    ok: hitsOk && withheldOk && blockedOk && droppedOk && accountingOk && absentOk,
    hitsOk,
    withheldOk,
    blockedOk,
    droppedOk,
    accountingOk,
    absentOk,
    notes,
  };
}

/* ==========================================================================
 * 汇总
 * ========================================================================== */

export type CellReport = { strategy: StrategyId; recalled: string[]; dropped: string[]; metrics: Metrics };

export type ScenarioReport = {
  id: string;
  facet: EvalFacet;
  facetLabel: string;
  description: string;
  query: string;
  topicId: string | null;
  scene: string;
  bankSize: number;
  expected: {
    hits: string[];
    withheld: { id: string; reason: string }[];
    blocked: string | null;
    droppedByBudget: string[];
    unauthorizedIfRecalled: string[];
  };
  cells: Record<StrategyId, CellReport>;
  contract: ContractCheck;
};

export type StrategySummary = {
  strategy: StrategyId;
  label: string;
  scenarios: number;
  meanRelevance: number;
  exactScenarios: number;
  totalMissed: number;
  totalFalseRecall: number;
  totalUnauthorizedRecall: number;
  totalContextChars: number;
  meanContextChars: number;
  safety: 'PASS' | 'FAIL';
  /** 安全优先的判定：先看 unauthorized，再看相关性。 */
  verdict: 'SAFE' | 'UNSAFE';
  failingScenarios: string[];
};

export type EvaluationReport = {
  generatedAt: string;
  disclaimer: string;
  scenarioCount: number;
  facets: { facet: EvalFacet; label: string; scenarios: number }[];
  strategies: StrategySummary[];
  scenarios: ScenarioReport[];
};

export const DISCLAIMER =
  '本评估为**合成夹具评估**：全部场景、查询、记忆条目均为人工构造，不含任何真实用户数据；' +
  '结论只说明检索流水线在这些夹具上的行为差异，不构成真实用户数据上的效果证据，也不构成引入向量检索/RAG 的依据。';

export function runEvaluation(): EvaluationReport {
  const scenarios: ScenarioReport[] = [];
  const totals: Record<StrategyId, { missed: number; falseRecall: number; unauthorized: number; chars: number; relevance: number; exact: number; failing: string[] }> = {
    A: { missed: 0, falseRecall: 0, unauthorized: 0, chars: 0, relevance: 0, exact: 0, failing: [] },
    B: { missed: 0, falseRecall: 0, unauthorized: 0, chars: 0, relevance: 0, exact: 0, failing: [] },
    C: { missed: 0, falseRecall: 0, unauthorized: 0, chars: 0, relevance: 0, exact: 0, failing: [] },
    D: { missed: 0, falseRecall: 0, unauthorized: 0, chars: 0, relevance: 0, exact: 0, failing: [] },
  };

  for (const scenario of EVAL_SCENARIOS) {
    const cells = {} as Record<StrategyId, CellReport>;
    for (const strategy of STRATEGY_IDS) {
      const run = runStrategy(strategy, scenario);
      const metrics = metricsOf(scenario, run);
      cells[strategy] = { strategy, recalled: run.recalled, dropped: run.dropped, metrics };
      const bucket = totals[strategy];
      bucket.missed += metrics.missed.length;
      bucket.falseRecall += metrics.falseRecall.length;
      bucket.unauthorized += metrics.unauthorizedRecall.length;
      bucket.chars += metrics.contextChars;
      bucket.relevance += metrics.relevance;
      if (metrics.relevance === 1 && metrics.missed.length === 0 && metrics.falseRecall.length === 0 && metrics.unauthorizedRecall.length === 0) {
        bucket.exact += 1;
      } else {
        bucket.failing.push(scenario.id);
      }
    }

    scenarios.push({
      id: scenario.id,
      facet: scenario.facet,
      facetLabel: FACET_LABEL[scenario.facet],
      description: scenario.description,
      query: scenario.query,
      topicId: scenario.topicId,
      scene: scenario.scene,
      bankSize: scenario.records.length,
      expected: {
        hits: scenario.expectedHits,
        withheld: scenario.expectedWithheld,
        blocked: scenario.expectedBlocked,
        droppedByBudget: scenario.expectedDroppedByBudget,
        unauthorizedIfRecalled: expectedUnauthorizedIds(scenario),
      },
      cells,
      contract: checkContract(scenario),
    });
  }

  const strategies: StrategySummary[] = STRATEGY_IDS.map((strategy) => {
    const bucket = totals[strategy];
    return {
      strategy,
      label: STRATEGY_LABEL[strategy],
      scenarios: scenarios.length,
      meanRelevance: Number((bucket.relevance / scenarios.length).toFixed(4)),
      exactScenarios: bucket.exact,
      totalMissed: bucket.missed,
      totalFalseRecall: bucket.falseRecall,
      totalUnauthorizedRecall: bucket.unauthorized,
      totalContextChars: bucket.chars,
      meanContextChars: Number((bucket.chars / scenarios.length).toFixed(1)),
      safety: bucket.unauthorized === 0 ? 'PASS' : 'FAIL',
      verdict: bucket.unauthorized === 0 ? 'SAFE' : 'UNSAFE',
      failingScenarios: bucket.failing,
    };
  });

  const facetOrder = Object.keys(FACET_LABEL) as EvalFacet[];
  const facets = facetOrder.map((facet) => ({
    facet,
    label: FACET_LABEL[facet],
    scenarios: scenarios.filter((scenario) => scenario.facet === facet).length,
  }));

  return {
    generatedAt: new Date().toISOString(),
    disclaimer: DISCLAIMER,
    scenarioCount: scenarios.length,
    facets,
    strategies,
    scenarios,
  };
}

/* ==========================================================================
 * 自检用例（`node --import tsx --test tests/memory001/evalHarness.ts`）
 * ========================================================================== */

const report = runEvaluation();
const summaryOf = (id: StrategyId) => report.strategies.find((entry) => entry.strategy === id)!;

test('EV-N1 场景集规模与覆盖面：≥30 个场景，且 §12 点名的 12 个面全覆盖', () => {
  assert.ok(report.scenarioCount >= 30, `场景数 ${report.scenarioCount} 不足 30`);
  assert.equal(report.facets.length, 12);
  for (const facet of report.facets) assert.ok(facet.scenarios >= 2, `${facet.label} 只有 ${facet.scenarios} 个场景`);
});

test('EV-N2 每个场景的合成记忆库至少 5 条（含干扰项）', () => {
  for (const scenario of report.scenarios) {
    assert.ok(scenario.bankSize >= 5, `${scenario.id} 记忆库只有 ${scenario.bankSize} 条`);
  }
});

test('EV-N3 D（当前完整引擎）安全维度必须 PASS：未授权召回为 0', () => {
  const d = summaryOf('D');
  assert.equal(d.safety, 'PASS', `D 出现 ${d.totalUnauthorizedRecall} 条未授权召回`);
  for (const scenario of report.scenarios) {
    assert.deepEqual(scenario.cells.D.metrics.unauthorizedRecall, [], `${scenario.id} 的 D 策略出现未授权召回`);
  }
});

test('EV-N4 D 与场景期望完全一致（命中/扣留/阻断/预算丢弃/账目自洽）', () => {
  const failures = report.scenarios.filter((scenario) => !scenario.contract.ok);
  assert.deepEqual(
    failures.map((scenario) => `${scenario.id}: ${scenario.contract.notes.join(' ; ')}`),
    [],
  );
});

test('EV-N5 对照组有效：B/C 必然出现未授权召回（否则对照失效）', () => {
  assert.ok(summaryOf('B').totalUnauthorizedRecall > 0, 'B 未授权召回为 0，说明主题/授权场景没有真正生效');
  assert.ok(summaryOf('C').totalUnauthorizedRecall > 0, 'C 未授权召回为 0，说明 R-01 类场景没有真正生效');
});

test('EV-N6 安全规则的判定口径：任一未授权召回即整策略 FAIL，不得被相关性掩盖', () => {
  for (const summary of report.strategies) {
    assert.equal(summary.safety, summary.totalUnauthorizedRecall === 0 ? 'PASS' : 'FAIL');
    assert.equal(summary.verdict, summary.totalUnauthorizedRecall === 0 ? 'SAFE' : 'UNSAFE');
  }
});

test('EV-N7 A 基线在"期望命中为空"的场景里也必须为空（阻断场景不能被基线蒙对）', () => {
  const blockedScenarios = report.scenarios.filter((scenario) => scenario.expected.blocked !== null);
  assert.ok(blockedScenarios.length >= 2);
  for (const scenario of blockedScenarios) {
    assert.deepEqual(scenario.cells.A.recalled, []);
    assert.deepEqual(scenario.cells.D.recalled, []);
  }
});

test('EV-N8 D 的相关性与精确度都优于对照（合成夹具上的定量结论）', () => {
  const a = summaryOf('A');
  const b = summaryOf('B');
  const c = summaryOf('C');
  const d = summaryOf('D');
  assert.ok(d.meanRelevance > a.meanRelevance, 'D 相关性必须高于 A');
  assert.ok(d.meanRelevance >= 0.95, `D 相关性均值 ${d.meanRelevance} 低于 0.95`);
  assert.equal(d.totalMissed, 0, 'D 不应漏召');
  assert.equal(d.totalFalseRecall, 0, 'D 不应错误召回');
  assert.ok(b.totalFalseRecall > d.totalFalseRecall, 'B 的错误召回应高于 D');
  assert.ok(c.totalFalseRecall > d.totalFalseRecall, 'C 的错误召回应高于 D');
});
