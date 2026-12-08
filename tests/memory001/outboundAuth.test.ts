/**
 * MEMORY-001 P0-01（§08 记忆授权整改）—— 出站授权纯逻辑单测。
 *
 * 被测定实现：`src/server/outboundGuard.ts`（零 DB 依赖：只依赖 `node:crypto` 与
 * `src/server/contextPolicy.ts`，因此本文件**不需要任何 mock**；若将来有人往
 * outboundGuard 里加 `../db/db` 依赖，这条 import 会立刻把 DB 拉起来——那就是回归）。
 *
 * 覆盖：
 *  - M-1 发送时授权复检（允许 / 拒绝 / 未注入 / 读不到 / 场景覆盖 / 撤权）
 *  - M-2 扫描器认结构化 `categories`（命中、不命中、文本+结构化同时存在）
 *  - M-3 引用四态（none / unknown / cited / partially_cited）+「候选不得说成已发送」
 *        「已发送不得说成已引用」两条语义断言
 *  - M-4 无 grant 默认拒绝 + 登记表（GRANTLESS_DECLARATION_ALLOWLIST）
 *
 * 运行：node --import tsx --experimental-test-module-mocks --test tests/memory001/outboundAuth.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  GRANTLESS_DECLARATION_ALLOWLIST,
  OUTBOUND_DENIED_MEMORY,
  OUTBOUND_DENIED_MISSING,
  OUTBOUND_DENIED_VIOLATION,
  OutboundDenied,
  assertOutboundGrant,
  citationStateOf,
  declareOutbound,
  disclosureStateOf,
  grantForScene,
  inspectOutboundPayload,
  ledgerFrom,
  recheckGrantAtSend,
  type OutboundDeclaration,
  type OutboundGrant,
  type OutboundLedger,
  type SendTimeAuth,
} from '../../src/server/outboundGuard.ts';

/* ------------------------------------------------------------------ helpers */

/** 断言抛出 `OutboundDenied` 且错误码逐字匹配，返回错误对象供进一步断言。 */
function expectDenied(fn: () => unknown, code: string): OutboundDenied {
  try {
    fn();
  } catch (error: unknown) {
    assert.ok(error instanceof OutboundDenied, `应抛 OutboundDenied，实际：${String(error)}`);
    assert.equal(error.error, code);
    return error;
  }
  assert.fail(`期望抛出 ${code}，但没有抛错`);
}

function declaration(patch: Partial<OutboundDeclaration> = {}): OutboundDeclaration {
  return {
    channel: 'test.channel',
    sources: ['user_input'],
    refs: [],
    memoryDerived: false,
    ...patch,
  };
}

/** 一次「发送」：声明 + 封条（+ 可选 grant / ledger）。 */
function outboundOf(input: {
  prompt: string;
  system?: string;
  declaration: OutboundDeclaration;
  grant?: OutboundGrant | null;
  ledger?: OutboundLedger | null;
}) {
  return declareOutbound({
    ...(input.system === undefined ? {} : { system: input.system }),
    prompt: input.prompt,
    declaration: input.declaration,
    grant: input.grant ?? null,
    ledger: input.ledger ?? null,
  });
}

const toolRoundPayload = JSON.stringify({
  question: 'q',
  previousResults: [{ tool: 'search', trust: 'verified', categories: ['memory'], result: '记忆正文' }],
});

/* ============================================================ M-2 扫描器认 categories */

test('M2-01 categories:["memory"] is detected as memory-derived', () => {
  const evidence = inspectOutboundPayload(toolRoundPayload);
  assert.equal(evidence.memoryDerived, true);
  assert.equal(evidence.personal, true);
  assert.ok(evidence.markers.some((marker) => marker.endsWith('.categories=memory')), evidence.markers.join(','));
});

test('M2-02 categories:["record"] marks payload personal but not memory-derived', () => {
  const evidence = inspectOutboundPayload(JSON.stringify({
    previousResults: [{ categories: ['record'], result: '普通记录正文' }],
  }));
  assert.equal(evidence.personal, true);
  assert.equal(evidence.memoryDerived, false);
  assert.ok(evidence.markers.some((marker) => marker.endsWith('.categories=record')));
});

test('M2-03 empty categories array adds nothing (no false positive)', () => {
  const evidence = inspectOutboundPayload(JSON.stringify({ previousResults: [{ categories: [], result: 'x' }] }));
  assert.equal(evidence.personal, false);
  assert.equal(evidence.memoryDerived, false);
  assert.deepEqual(evidence.markers, []);
});

test('M2-04 text-only memory tag is still detected (text path unchanged)', () => {
  const evidence = inspectOutboundPayload('参考：\n- [memory] 我习惯早上跑步');
  assert.equal(evidence.memoryDerived, true);
  assert.ok(evidence.markers.includes('$:tag:[memory]'));
});

test('M2-05 text hit and structured hit coexist: both markers and the ref are kept', () => {
  const evidence = inspectOutboundPayload(JSON.stringify({
    previousResults: [{ categories: ['memory'], result: '[memory:mem_001] 记忆正文' }],
  }));
  assert.equal(evidence.memoryDerived, true);
  assert.ok(evidence.refs.includes('memory:mem_001'));
  assert.ok(evidence.memoryRefs.includes('memory:mem_001'));
  assert.ok(evidence.markers.some((marker) => marker.endsWith('.categories=memory')));
  assert.ok(evidence.markers.some((marker) => marker.includes('tag:[memory:id]')));
});

test('M2-06 non-JSON payload: "categories":["memory"] fragment is detected', () => {
  const evidence = inspectOutboundPayload('previousResults=[{"categories":["memory"],"result":"x"}]');
  assert.equal(evidence.memoryDerived, true);
  assert.ok(evidence.markers.includes('categories:memory'));
});

test('M2-07 nested categories are detected at their real path', () => {
  const evidence = inspectOutboundPayload(JSON.stringify({ a: { b: [{ categories: ['graph', 'memory'] }] } }));
  assert.equal(evidence.memoryDerived, true);
  assert.ok(evidence.markers.includes('$.a.b[0].categories=memory'));
  assert.ok(evidence.markers.includes('$.a.b[0].categories=graph'));
});

test('M2-08 no loosening: unknown section value stays "not personal" (G2 unchanged)', () => {
  // 已知未闭合项（MEMORY-002 / G2）：白名单外的 section 仍不判定为个人来源。
  // 本用例锁定「M-2 只增不减」：我们没有借机放宽任何既有判定。
  const evidence = inspectOutboundPayload(JSON.stringify({ section: 'diary', text: 'x' }));
  assert.equal(evidence.personal, false);
});

test('M2-09 regression: section="memory" still detected', () => {
  const evidence = inspectOutboundPayload(JSON.stringify({ section: 'memory', text: 'x' }));
  assert.equal(evidence.memoryDerived, true);
});

test('M2-10 gate effect: decoy declaration without grant can no longer smuggle memory via categories', () => {
  // 改前：声明里不写 memory、categories 又不被扫描 → 记忆正文随工具结果出站。
  // 改后：扫描器认 categories → 传输层直接以「无记忆授权」拒绝。
  const error = expectDenied(() => assertOutboundGrant({
    prompt: toolRoundPayload,
    outbound: outboundOf({
      prompt: toolRoundPayload,
      declaration: declaration({
        channel: 'agentLoop.toolRound',
        sources: ['user_input', 'tool_result'],
        refs: [],
        memoryDerived: false,
      }),
      grant: null,
    }),
  }), OUTBOUND_DENIED_MEMORY);
  assert.equal((error.details as Record<string, unknown>).decidedBy, 'payload-scan');
});

/* ============================================================ M-1 发送时授权复检 */

const memoryPrompt = JSON.stringify({ note: 'ok', context: { section: 'memory', text: '记忆正文' } });

function memoryAttestation(grant: OutboundGrant) {
  return outboundOf({
    prompt: memoryPrompt,
    declaration: declaration({
      channel: 'companion.chat',
      sources: ['user_input', 'memory'],
      refs: [],
      memoryDerived: true,
    }),
    grant,
    ledger: ledgerFrom({ grant, sentRefs: [] }),
  });
}

const allowedGrant = (): OutboundGrant => grantForScene({ scene: 'discussion', useMemory: true });

test('M1-01 not injected: memory-bearing payload is denied (fail-closed, MEMORY-002 closed)', () => {
  const attestation = memoryAttestation(allowedGrant());
  const error = expectDenied(
    () => recheckGrantAtSend({ prompt: memoryPrompt, outbound: attestation }),
    OUTBOUND_DENIED_MEMORY,
  );
  const details = error.details as Record<string, unknown>;
  assert.equal(details.decidedBy, 'send-time-recheck');
  assert.equal(details.readable, false);
  assert.equal(details.rechecked, false);
});

test('M1-02 injected provider returning null: memory-bearing payload is also denied (fail-closed)', () => {
  const error = expectDenied(
    () => recheckGrantAtSend({
      prompt: memoryPrompt,
      outbound: memoryAttestation(allowedGrant()),
      currentAuth: () => null,
    }),
    OUTBOUND_DENIED_MEMORY,
  );
  const details = error.details as Record<string, unknown>;
  assert.equal(details.decidedBy, 'send-time-recheck');
  assert.equal(details.readable, false);
  assert.equal(details.rechecked, false);
});

test('M1-02b not injected: memory-free payload with non-memory grant still passes with allowMemory=false', () => {
  const clean = JSON.stringify({ note: 'ok' });
  const grant = grantForScene({ scene: 'discussion', useMemory: false });
  const recheck = recheckGrantAtSend({
    prompt: clean,
    outbound: outboundOf({
      prompt: clean,
      declaration: declaration({ channel: 'x', sources: ['user_input'] }),
      grant,
      ledger: ledgerFrom({ grant, sentRefs: [] }),
    }),
  });
  assert.equal(recheck.rechecked, false);
  assert.equal(recheck.current.allowMemory, false);
  assert.equal(recheck.current.readable, false);
});

test('M1-02c not injected: memory-granted attestation is denied fail-closed even when prompt looks clean', () => {
  const clean = JSON.stringify({ note: 'ok' });
  const grant = allowedGrant();
  expectDenied(
    () => recheckGrantAtSend({
      prompt: clean,
      outbound: outboundOf({
        prompt: clean,
        declaration: declaration({ channel: 'x', sources: ['user_input'] }),
        grant,
        ledger: ledgerFrom({ grant, sentRefs: [] }),
      }),
    }),
    OUTBOUND_DENIED_MEMORY,
  );
});

test('M1-03 allow path: current auth still allows memory -> no throw', () => {
  const recheck = recheckGrantAtSend({
    prompt: memoryPrompt,
    outbound: memoryAttestation(allowedGrant()),
    currentAuth: () => ({ longTermMemoryEnabled: true, readable: true }) satisfies SendTimeAuth,
  });
  assert.equal(recheck.rechecked, true);
  assert.equal(recheck.current.allowMemory, true);
  assert.equal(recheck.current.scene, 'discussion');
});

test('M1-04 deny path: global memory switched off after assembly -> memory_denied', () => {
  const error = expectDenied(() => recheckGrantAtSend({
    prompt: memoryPrompt,
    outbound: memoryAttestation(allowedGrant()),
    currentAuth: () => ({ longTermMemoryEnabled: false, readable: true }),
  }), OUTBOUND_DENIED_MEMORY);
  const details = error.details as Record<string, unknown>;
  assert.equal(details.decidedBy, 'send-time-recheck');
  assert.equal(details.readable, true);
  assert.ok(Array.isArray(details.memoryRefs));
});

test('M1-05 deny by declaration alone (payload shows no marker) still denies', () => {
  const clean = JSON.stringify({ note: 'ok' });
  const grant = allowedGrant();
  expectDenied(() => recheckGrantAtSend({
    prompt: clean,
    outbound: outboundOf({
      prompt: clean,
      declaration: declaration({ channel: 'x', sources: ['user_input', 'memory'], memoryDerived: true }),
      grant,
      ledger: ledgerFrom({ grant, sentRefs: [] }),
    }),
    currentAuth: () => ({ longTermMemoryEnabled: false, readable: true }),
  }), OUTBOUND_DENIED_MEMORY);
});

test('M1-06 revocation of a memory-granted authorisation denies even a memory-free payload', () => {
  const clean = JSON.stringify({ note: 'ok' });
  const grant = allowedGrant();
  expectDenied(() => recheckGrantAtSend({
    prompt: clean,
    outbound: outboundOf({
      prompt: clean,
      declaration: declaration({ channel: 'x', sources: ['user_input'] }),
      grant,
      ledger: ledgerFrom({ grant, sentRefs: [] }),
    }),
    currentAuth: () => ({ longTermMemoryEnabled: false, readable: true }),
  }), OUTBOUND_DENIED_MEMORY);
});

test('M1-07 no memory anywhere + current denies: nothing to withhold -> no throw', () => {
  const clean = JSON.stringify({ note: 'ok' });
  const grant = grantForScene({ scene: 'discussion', useMemory: false });
  const recheck = recheckGrantAtSend({
    prompt: clean,
    outbound: outboundOf({
      prompt: clean,
      declaration: declaration({ channel: 'x', sources: ['user_input'] }),
      grant,
      ledger: ledgerFrom({ grant, sentRefs: [] }),
    }),
    currentAuth: () => ({ longTermMemoryEnabled: false, readable: true }),
  });
  assert.equal(recheck.rechecked, true);
  assert.equal(recheck.current.allowMemory, false);
});

test('M1-08 current useMemory=false revokes a memory-granted send', () => {
  expectDenied(() => recheckGrantAtSend({
    prompt: memoryPrompt,
    outbound: memoryAttestation(allowedGrant()),
    currentAuth: () => ({ longTermMemoryEnabled: true, useMemory: false, readable: true }),
  }), OUTBOUND_DENIED_MEMORY);
});

test('M1-09 current scene policy closes memory (general) -> denies', () => {
  expectDenied(() => recheckGrantAtSend({
    prompt: memoryPrompt,
    outbound: memoryAttestation(allowedGrant()),
    currentAuth: () => ({ longTermMemoryEnabled: true, scene: 'general', readable: true }),
  }), OUTBOUND_DENIED_MEMORY);
});

test('M1-10 unreadable current settings: memory-bearing payload is denied (fail-closed)', () => {
  const error = expectDenied(() => recheckGrantAtSend({
    prompt: memoryPrompt,
    outbound: memoryAttestation(allowedGrant()),
    currentAuth: () => ({ longTermMemoryEnabled: false, readable: false }),
  }), OUTBOUND_DENIED_MEMORY);
  assert.equal((error.details as Record<string, unknown>).readable, false);
});

test('M1-11 unreadable current settings: memory-free payload is not broken (no false 500)', () => {
  const clean = JSON.stringify({ note: 'ok' });
  const grant = allowedGrant();
  const recheck = recheckGrantAtSend({
    prompt: clean,
    outbound: outboundOf({
      prompt: clean,
      declaration: declaration({ channel: 'x', sources: ['user_input'] }),
      grant,
      ledger: ledgerFrom({ grant, sentRefs: [] }),
    }),
    currentAuth: () => ({ longTermMemoryEnabled: false, readable: false }),
  });
  assert.equal(recheck.rechecked, true);
  assert.equal(recheck.current.readable, false);
});

test('M1-12 system string is re-checked too (memory tag only in system)', () => {
  const cleanPrompt = JSON.stringify({ note: 'ok' });
  const grant = allowedGrant();
  expectDenied(() => recheckGrantAtSend({
    system: '规则：\n[memory] 用户偏好早上运动',
    prompt: cleanPrompt,
    outbound: outboundOf({
      system: '规则：\n[memory] 用户偏好早上运动',
      prompt: cleanPrompt,
      declaration: declaration({ channel: 'x', sources: ['user_input', 'memory'], memoryDerived: true }),
      grant,
      ledger: ledgerFrom({ grant, sentRefs: [] }),
    }),
    currentAuth: () => ({ longTermMemoryEnabled: false, readable: true }),
  }), OUTBOUND_DENIED_MEMORY);
});

test('M1-13 recheck reports the refs actually present in the payload', () => {
  const prompt = JSON.stringify({ item: { ref: 'memory:mem_9' } });
  const grant = allowedGrant();
  const recheck = recheckGrantAtSend({
    prompt,
    outbound: outboundOf({
      prompt,
      declaration: declaration({ channel: 'x', sources: ['user_input', 'memory'], refs: ['memory:mem_9'], memoryDerived: true }),
      grant,
      ledger: ledgerFrom({ grant, sentRefs: ['memory:mem_9'] }),
    }),
    currentAuth: () => ({ longTermMemoryEnabled: true, readable: true }),
  });
  assert.deepEqual(recheck.evidence.memoryRefs, ['memory:mem_9']);
  assert.equal(recheck.current.allowMemory, true);
});

test('M1-14 scene falls back to grant.scene when no scene is injected', () => {
  const grant = grantForScene({ scene: 'review', useMemory: true });
  const recheck = recheckGrantAtSend({
    prompt: JSON.stringify({ note: 'ok' }),
    outbound: outboundOf({
      prompt: JSON.stringify({ note: 'ok' }),
      declaration: declaration({ channel: 'x', sources: ['user_input'] }),
      grant,
      ledger: ledgerFrom({ grant, sentRefs: [] }),
    }),
    currentAuth: () => ({ longTermMemoryEnabled: true, readable: true }),
  });
  assert.equal(recheck.current.scene, 'review');
  assert.equal(recheck.current.allowMemory, true);
});

/* ============================================================ M-3 引用四态 + 三态语义 */

test('M3-01 citedRefs === null -> unknown (NOT "no citation")', () => {
  const judgement = citationStateOf({ sentRefs: ['memory:mem_1'], citedRefs: null });
  assert.equal(judgement.state, 'unknown');
  assert.deepEqual(judgement.cited, []);
  assert.deepEqual(judgement.sent, ['memory:mem_1']);
  assert.equal(judgement.reason, 'model_did_not_report_citations');
});

test('M3-02 citedRefs === undefined -> unknown as well', () => {
  assert.equal(citationStateOf({ sentRefs: ['attempt:a1'] }).state, 'unknown');
});

test('M3-03 citedRefs === [] -> none (real "cited nothing")', () => {
  const judgement = citationStateOf({ sentRefs: ['attempt:a1'], citedRefs: [] });
  assert.equal(judgement.state, 'none');
  assert.deepEqual(judgement.cited, []);
});

test('M3-04 all claimed refs were sent -> cited', () => {
  const judgement = citationStateOf({ sentRefs: ['attempt:a1', 'attempt:a2'], citedRefs: ['attempt:a2'] });
  assert.equal(judgement.state, 'cited');
  assert.deepEqual(judgement.cited, ['attempt:a2']);
  assert.deepEqual(judgement.rejected, []);
});

test('M3-05 part of the claimed refs were sent -> partially_cited', () => {
  const judgement = citationStateOf({
    sentRefs: ['attempt:a1'],
    citedRefs: ['attempt:a1', 'attempt:b2'],
  });
  assert.equal(judgement.state, 'partially_cited');
  assert.deepEqual(judgement.cited, ['attempt:a1']);
  assert.deepEqual(judgement.rejected, ['attempt:b2']);
});

test('M3-06 every claimed ref was NOT sent -> none + rejected list (never shown as a source)', () => {
  const judgement = citationStateOf({ sentRefs: ['attempt:a1'], citedRefs: ['attempt:zzz'] });
  assert.equal(judgement.state, 'none');
  assert.deepEqual(judgement.cited, []);
  assert.deepEqual(judgement.rejected, ['attempt:zzz']);
});

test('M3-07 no ledger refs: nothing can be called sent or cited', () => {
  const judgement = citationStateOf({ sentRefs: null, citedRefs: ['memory:mem_1'] });
  assert.deepEqual(judgement.sent, []);
  assert.deepEqual(judgement.cited, []);
  assert.deepEqual(judgement.rejected, ['memory:mem_1']);
  assert.equal(judgement.state, 'none');
});

test('M3-08 semantic: candidates must not be reported as sent', () => {
  const state = disclosureStateOf({ candidateRefs: ['attempt:a1', 'memory:mem_1'], ledger: null });
  assert.equal(state.delivery, 'uncertain');
  assert.deepEqual(state.sent, []);
  assert.deepEqual(state.candidates, ['attempt:a1', 'memory:mem_1']);
  assert.equal(state.citation, 'unknown');
});

test('M3-09 semantic: denied send is not_attempted and sent stays empty', () => {
  const state = disclosureStateOf({ candidateRefs: ['attempt:a1'], denied: true, citedRefs: ['attempt:a1'] });
  assert.equal(state.delivery, 'not_attempted');
  assert.deepEqual(state.sent, []);
  assert.deepEqual(state.cited, []);
  assert.deepEqual(state.rejectedCitations, []);
});

test('M3-10 semantic: sent must not be reported as cited', () => {
  const ledger: OutboundLedger = {
    sentRefs: ['attempt:a1'], withheld: [], memorySent: false, scene: 'discussion', allowMemory: false,
  };
  const state = disclosureStateOf({ ledger, citedRefs: [] });
  assert.equal(state.delivery, 'sent');
  assert.deepEqual(state.sent, ['attempt:a1']);
  assert.deepEqual(state.cited, []);
  assert.equal(state.citation, 'none');
});

test('M3-11 semantic: sent + no citation info -> cited unknown, never "0 citations"', () => {
  const ledger: OutboundLedger = {
    sentRefs: ['attempt:a1'], withheld: [], memorySent: false, scene: 'discussion', allowMemory: false,
  };
  const state = disclosureStateOf({ ledger });
  assert.equal(state.delivery, 'sent');
  assert.equal(state.citation, 'unknown');
  assert.deepEqual(state.cited, []);
});

test('M3-12 candidates that were not sent never appear in sent (ledger is the only source)', () => {
  const ledger: OutboundLedger = {
    sentRefs: ['attempt:a1'], withheld: [], memorySent: false, scene: 'discussion', allowMemory: false,
  };
  const state = disclosureStateOf({ candidateRefs: ['attempt:a1', 'attempt:a2'], ledger, citedRefs: ['attempt:a1'] });
  assert.deepEqual(state.sent, ['attempt:a1']);
  assert.equal(state.citation, 'cited');
});

/* ============================================================ M-4 无 grant 默认拒绝 */

test('M4-01 unregistered channel without grant: declared record source is denied', () => {
  const prompt = JSON.stringify({ note: 'ok' });
  const error = expectDenied(() => assertOutboundGrant({
    prompt,
    outbound: outboundOf({
      prompt,
      declaration: declaration({ channel: 'some.new.channel', sources: ['user_input', 'record'] }),
      grant: null,
    }),
  }), OUTBOUND_DENIED_VIOLATION);
  const details = error.details as Record<string, unknown>;
  assert.equal(details.source, 'record');
  assert.equal(details.grant, 'missing');
});

test('M4-02 former legacy channel without grant is now denied (MEMORY-002 closed)', () => {
  const prompt = JSON.stringify({ note: 'ok' });
  const error = expectDenied(() => assertOutboundGrant({
    prompt,
    outbound: outboundOf({
      prompt,
      declaration: declaration({ channel: 'askAi.generateAskAnswer', sources: ['user_input', 'record', 'explicit'] }),
      grant: null,
    }),
  }), OUTBOUND_DENIED_VIOLATION);
  assert.equal((error.details as Record<string, unknown>).grant, 'missing');
});

test('M4-03 former legacy channel with explicit grant passes for authorized sources and rejects unauthorized ones', () => {
  const prompt = JSON.stringify({ note: 'ok' });
  const grant = grantForScene({ scene: 'recall', useMemory: false });
  const ledger = assertOutboundGrant({
    prompt,
    outbound: outboundOf({
      prompt,
      declaration: declaration({ channel: 'askAi.generateAskAnswer', sources: ['user_input', 'record', 'explicit'] }),
      grant,
      ledger: ledgerFrom({ grant, sentRefs: [] }),
    }),
  });
  assert.ok(ledger);
  assert.equal(ledger?.allowMemory, false);

  expectDenied(() => assertOutboundGrant({
    prompt,
    outbound: outboundOf({
      prompt,
      declaration: declaration({ channel: 'askAi.generateAskAnswer', sources: ['user_input', 'graph'] }),
      grant: null,
    }),
  }), OUTBOUND_DENIED_VIOLATION);
});

test('M4-04 user_input alone needs no grant', () => {
  const prompt = JSON.stringify({ note: 'ok' });
  const ledger = assertOutboundGrant({
    prompt,
    outbound: outboundOf({
      prompt,
      declaration: declaration({ channel: 'anything', sources: ['user_input'] }),
      grant: null,
    }),
  });
  assert.ok(ledger);
});

test('M4-05 generateSuggestion-style: real grant + record/explicit declaration passes', () => {
  const prompt = JSON.stringify({ ref: 'attempt:a1', text: '旧经验' });
  const grant = grantForScene({ scene: 'discussion', useMemory: false });
  assert.equal(grant.allowMemory, false);
  const ledger = assertOutboundGrant({
    prompt,
    outbound: outboundOf({
      prompt,
      declaration: declaration({
        channel: 'aiProvider.generateSuggestion',
        sources: ['user_input', 'record', 'explicit'],
        refs: ['attempt:a1'],
      }),
      grant,
    }),
  });
  assert.deepEqual(ledger?.sentRefs, ['attempt:a1']);
});

test('M4-06 grant present but scene forbids the declared source -> still denied (no loosening)', () => {
  const prompt = JSON.stringify({ note: 'ok' });
  const grant = grantForScene({ scene: 'review', useMemory: false });
  assert.equal(grant.allowedSources.includes('graph'), false);
  expectDenied(() => assertOutboundGrant({
    prompt,
    outbound: outboundOf({
      prompt,
      declaration: declaration({ channel: 'x', sources: ['user_input', 'graph'] }),
      grant,
    }),
  }), OUTBOUND_DENIED_VIOLATION);
});

test('M4-07 declaration with memory source and no memory grant is still memory_denied', () => {
  const prompt = JSON.stringify({ note: 'ok' });
  const grant = grantForScene({ scene: 'review', useMemory: false });
  expectDenied(() => assertOutboundGrant({
    prompt,
    outbound: outboundOf({
      prompt,
      declaration: declaration({ channel: 'x', sources: ['user_input', 'memory'] }),
      grant,
    }),
  }), OUTBOUND_DENIED_MEMORY);
});

test('M4-08 allowlist is frozen and empty (no channel may ever bypass grant)', () => {
  assert.equal(Object.isFrozen(GRANTLESS_DECLARATION_ALLOWLIST), true);
  assert.deepEqual(Object.keys(GRANTLESS_DECLARATION_ALLOWLIST), []);
});

test('M4-09 allowlisted channel declaring memory is still denied', () => {
  const prompt = JSON.stringify({ note: 'ok' });
  expectDenied(() => assertOutboundGrant({
    prompt,
    outbound: outboundOf({
      prompt,
      declaration: declaration({ channel: 'reviewAi.generateReview', sources: ['user_input', 'record', 'memory'] }),
      grant: null,
    }),
  }), OUTBOUND_DENIED_MEMORY);
});

test('M4-10 seal mismatch is still rejected', () => {
  const prompt = JSON.stringify({ note: 'ok' });
  const attestation = outboundOf({ prompt, declaration: declaration({ sources: ['user_input'] }) });
  attestation.seal = 'deadbeef';
  expectDenied(() => assertOutboundGrant({ prompt, outbound: attestation }), OUTBOUND_DENIED_VIOLATION);
});

test('M4-11 payload without attestation containing memory is still "missing"', () => {
  expectDenied(() => assertOutboundGrant({ prompt: memoryPrompt }), OUTBOUND_DENIED_MISSING);
});

test('M4-12 payload refs not covered by the declaration are still violations', () => {
  const prompt = JSON.stringify({ item: { ref: 'attempt:a9' } });
  expectDenied(() => assertOutboundGrant({
    prompt,
    outbound: outboundOf({
      prompt,
      declaration: declaration({ channel: 'x', sources: ['user_input'] }),
    }),
  }), OUTBOUND_DENIED_VIOLATION);
});

/* ---- M-4 MEMORY-002 收口回归：9 个通道无 grant 均被拒，带显式 grant 全部放行 ---- */

const CLOSED_MEMORY002_CHANNELS: Array<{
  channel: string;
  scene: 'knowledge_explore' | 'planning' | 'discussion' | 'recall' | 'review' | 'general';
  sources: Array<'user_input' | 'explicit' | 'record' | 'resource' | 'topic_state'>;
  requiresGrant: boolean;
}> = [
  { channel: 'workspaceAi.analyzeResource', scene: 'knowledge_explore', sources: ['user_input', 'explicit', 'resource'], requiresGrant: true },
  { channel: 'workspaceAi.generatePlanDraft', scene: 'planning', sources: ['user_input', 'explicit', 'record', 'topic_state'], requiresGrant: true },
  { channel: 'workspaceAi.suggestRelation', scene: 'knowledge_explore', sources: ['user_input', 'explicit'], requiresGrant: true },
  { channel: 'workspaceAi.summarizeRecord', scene: 'discussion', sources: ['user_input', 'explicit'], requiresGrant: true },
  { channel: 'askAi.generateAskAnswer', scene: 'recall', sources: ['user_input', 'record', 'explicit'], requiresGrant: true },
  { channel: 'reviewAi.generateReview', scene: 'review', sources: ['user_input', 'record', 'explicit'], requiresGrant: true },
  { channel: 'researchService.generateComparison', scene: 'knowledge_explore', sources: ['user_input', 'resource', 'explicit'], requiresGrant: true },
  { channel: 'researchEngine.report', scene: 'knowledge_explore', sources: ['user_input', 'resource'], requiresGrant: true },
  { channel: 'askKeywordSuggestions.generateKeywordSuggestions', scene: 'general', sources: ['user_input'], requiresGrant: false },
];

for (const job of CLOSED_MEMORY002_CHANNELS) {
  test(`M4-13 ${job.channel} requires explicit grant and passes cleanly with grantForScene(${job.scene}, useMemory:false)`, () => {
    const prompt = JSON.stringify({ note: 'ok' });
    if (job.requiresGrant) {
      expectDenied(() => assertOutboundGrant({
        prompt,
        outbound: outboundOf({
          prompt,
          declaration: declaration({ channel: job.channel, sources: job.sources }),
          grant: null,
        }),
      }), OUTBOUND_DENIED_VIOLATION);
    }
    const grant = grantForScene({ scene: job.scene, useMemory: false });
    const ledger = assertOutboundGrant({
      prompt,
      outbound: outboundOf({
        prompt,
        declaration: declaration({ channel: job.channel, sources: job.sources }),
        grant,
        ledger: ledgerFrom({ grant, sentRefs: [] }),
      }),
    });
    assert.ok(ledger, '携带显式 grant 时应放行并返回账本');
    assert.equal(ledger?.allowMemory, false);
    assert.equal(ledger?.scene, job.scene);
  });
}

test('M4-14 the allowlist is permanently empty (zero grantless channels allowed)', () => {
  assert.deepEqual(Object.keys(GRANTLESS_DECLARATION_ALLOWLIST), []);
});
