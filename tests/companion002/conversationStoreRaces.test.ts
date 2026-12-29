import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { type TestContext } from 'node:test';
import api from '../../src/client/api.ts';
import { consumeSseEventStream } from '../../src/client/api/transport/index.ts';
import {
  deleteVaultConversation, getVaultConversationSnapshot, hydrateVaultConversations, loadOlderConversationMessages,
  refreshConversationList, selectVaultConversation, startNewBlankConversation, getVaultSelectionSeq, sendPersistedTurn,
} from '../../src/client/v2/home/conversationStore.ts';

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

function detail(id: string, nextBeforeSeq: number | null = null) {
  return {
    conversation: { id, title: id, status: 'active', topicId: null, modelId: null },
    messages: { items: [], nextBeforeSeq },
    summary: null,
    status: { generating: false, status: 'idle', conversationId: id },
  };
}

function prepare(t: TestContext) {
  const vault = 'client-' + t.name;
  const snapshot = () => getVaultConversationSnapshot(vault);
  t.mock.method(api, 'setActiveConversation', async (id: string) => ({ conversation: id ? detail(id).conversation : null }));
  t.mock.method(api, 'listConversations', async () => ({ items: [], total: 0 }));
  return { vault, snapshot };
}

test('首页恢复请求晚于用户选择时，不切回旧对话', async t => {
  const { vault, snapshot } = prepare(t);
  const late = deferred<ReturnType<typeof detail>>();
  t.mock.method(api, 'getActiveConversation', () => late.promise);
  t.mock.method(api, 'getConversation', async (id: string) => detail(id));
  const boot = hydrateVaultConversations(vault);
  await selectVaultConversation(vault, 'selected');
  late.resolve(detail('old'));
  await boot;
  assert.equal(snapshot().activeConversationId, 'selected');
  assert.equal(snapshot().activeConversation?.id, 'selected');
  assert.equal(snapshot().hydrating, false);
  assert.equal(snapshot().loadingThread, false);
});

test('切换到另一会话后，之前请求的更早消息和分页位置不会混入当前页', async t => {
  const { vault, snapshot } = prepare(t);
  t.mock.method(api, 'getConversation', async (id: string) => detail(id, id === 'a' ? 12 : 7));
  const older = deferred<{ items: object[]; nextBeforeSeq: number }>();
  t.mock.method(api, 'listConversationMessages', () => older.promise);
  await selectVaultConversation(vault, 'a');
  const first = loadOlderConversationMessages(vault);
  assert.equal(snapshot().loadingOlder, true);
  await selectVaultConversation(vault, 'b');
  older.resolve({ items: [{ id: 'stale', seq: 1, conversationId: 'a', role: 'user', content: '来自旧会话的消息' }], nextBeforeSeq: 2 });
  await first;
  assert.equal(snapshot().nextBeforeSeq, 7);
  assert.equal(snapshot().turns.length, 0);
  assert.equal(snapshot().loadingOlder, false);
});

test('打开新会话期间不展示上次内容，读取失败时不把旧对象和新编号拼在一起', async t => {
  const { vault, snapshot } = prepare(t);
  t.mock.method(api, 'getConversation', async (id: string) => {
    if (id === 'missing') throw new Error('已移除');
    return detail(id, 12);
  });
  await selectVaultConversation(vault, 'a');
  const selecting = selectVaultConversation(vault, 'missing');
  assert.equal(snapshot().activeConversation, null);
  assert.equal(snapshot().nextBeforeSeq, null);
  await selecting;
  assert.equal(snapshot().activeConversationId, null);
  assert.equal(snapshot().activeConversation, null);
  assert.equal(snapshot().loadingThread, false);
  assert.ok(snapshot().lastError);
});

test('新建空白对话后，旧请求不会恢复历史或让加载状态一直停留', async t => {
  const { vault, snapshot } = prepare(t);
  const late = deferred<ReturnType<typeof detail>>();
  t.mock.method(api, 'getConversation', () => late.promise);
  const selecting = selectVaultConversation(vault, 'a');
  await Promise.resolve();
  await startNewBlankConversation(vault);
  late.resolve(detail('a', 12));
  await selecting;
  assert.equal(snapshot().activeConversationId, null);
  assert.equal(snapshot().loadingThread, false);
  assert.equal(snapshot().loadingOlder, false);
  assert.equal(snapshot().turns.length, 0);
});

test('搜索列表只接受最近一次请求的结果，迟到的旧列表不能替换新筛选', async t => {
  const vault = 'search-' + t.name;
  const old = deferred<{ items: object[] }>();
  t.mock.method(api, 'listConversations', ({ q }: { q: string }) =>
    q === '旧' ? old.promise : Promise.resolve({ items: [detail('b').conversation] }));
  const first = refreshConversationList(vault, { q: '旧' });
  await refreshConversationList(vault, { q: '新' });
  old.resolve({ items: [detail('a').conversation] });
  await first;
  const snapshot = getVaultConversationSnapshot(vault);
  assert.equal(snapshot.searchQuery, '新');
  assert.deepEqual(snapshot.conversations.map(c => c.id), ['b']);
  assert.equal(snapshot.loadingList, false);
});

test('跨多行 data 的 SSE 事件仍作为单条 JSON 解析', async () => {
  const enc = new TextEncoder();
  const multiEvents: Array<{ event: string; data: Record<string, unknown> }> = [];
  const multiStream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(enc.encode('event: delta\ndata: {"a":\ndata: 1,\ndata: "b":"ok"}\n\n'));
      ctrl.close();
    },
  });
  await consumeSseEventStream(multiStream, (event, data) => multiEvents.push({ event, data }));
  assert.equal(multiEvents.length, 1);
  assert.deepEqual(multiEvents[0], { event: 'delta', data: { a: 1, b: 'ok' } });
});

test('更换会话和返回同一个会话后，拒收切换前的预览，后台生成不阻塞新会话', async t => {
  const { vault, snapshot } = prepare(t);
  t.mock.method(api, 'getConversation', async (id: string) => detail(id));
  const sent: string[] = [];
  const waitA = deferred<void>();
  t.mock.method(api, 'streamConversationMessage', async (id: string) => {
    sent.push(id);
    if (id === 'a') await waitA.promise;
  });
  await selectVaultConversation(vault, 'a');
  const origin = getVaultSelectionSeq(vault);
  const send = (id: string, seq: number) => sendPersistedTurn(vault, {
    turnId: 'turn-' + id, input: { input: '本地消息' },
    topicId: null, topicTitle: null, modelId: 'test',
    longTermMemoryEnabled: false, allowLongTermMemory: false, allowHistoryRetrieval: false,
    selectedResourceCount: 0, targetConversationId: id, expectedSelectionSeq: seq,
  });
  await selectVaultConversation(vault, 'b');
  assert.equal(await send('a', origin), null);
  await selectVaultConversation(vault, 'a');
  assert.equal(await send('a', origin), null);
  assert.deepEqual(sent, []);
  const active = send('a', getVaultSelectionSeq(vault));
  assert.equal(snapshot().generating, true);
  await selectVaultConversation(vault, 'b');
  assert.equal(snapshot().generating, false);
  await send('b', getVaultSelectionSeq(vault));
  assert.deepEqual(sent, ['a', 'b']);
  waitA.resolve();
  await active;
  assert.equal(snapshot().activeConversationId, 'b');
  assert.equal(snapshot().generating, false);
});

function submit(vault: string, id: string) {
  return sendPersistedTurn(vault, {
    turnId: 'msg-' + id, input: { input: '离线测试' },
    topicId: null, topicTitle: null, modelId: null,
    longTermMemoryEnabled: false, allowLongTermMemory: false, allowHistoryRetrieval: false,
    selectedResourceCount: 0, targetConversationId: id, expectedSelectionSeq: getVaultSelectionSeq(vault),
  });
}

test('旧会话流失败后的补读也失败，不能让新对话的生成状态变成空闲', async t => {
  const { vault, snapshot } = prepare(t);
  const reading = deferred<void>();
  const finishRead = deferred<void>();
  const finishB = deferred<void>();
  let failed = false;
  t.mock.method(api, 'getConversation', async (id: string) => {
    if (id === 'a' && failed) {
      reading.resolve();
      await finishRead.promise;
      throw new Error('读取失败');
    }
    return detail(id);
  });
  t.mock.method(api, 'streamConversationMessage', async (id: string) => {
    if (id === 'b') return finishB.promise;
    failed = true;
    throw new Error('流失败');
  });
  await selectVaultConversation(vault, 'a');
  const first = assert.rejects(submit(vault, 'a'), /流失败/);
  await reading.promise;
  await selectVaultConversation(vault, 'b');
  const second = submit(vault, 'b');
  try {
    finishRead.resolve();
    await first;
    assert.equal(snapshot().activeConversationId, 'b');
    assert.equal(snapshot().generating, true);
    assert.equal(snapshot().turns[0].loading, true);
  } finally {
    finishB.resolve();
    await second;
  }
});

test('删除请求未成功前客户端保留对话和流，失败后仍可收到本轮结果', async t => {
  const { vault, snapshot } = prepare(t);
  const finish = deferred<void>();
  let signal: AbortSignal | undefined;
  t.mock.method(api, 'getConversation', async (id: string) => detail(id));
  t.mock.method(api, 'streamConversationMessage', async (_id: string, _input: object, _hooks: object, s: AbortSignal) => {
    signal = s;
    await finish.promise;
  });
  t.mock.method(api, 'deleteConversation', async () => { throw new Error('revision_conflict'); });
  const conv = await selectVaultConversation(vault, 'a');
  assert.ok(conv);
  const sending = submit(vault, 'a');
  try {
    await assert.rejects(deleteVaultConversation(vault, conv), /revision_conflict/);
    assert.equal(signal?.aborted, false);
    assert.equal(snapshot().generating, true);
    assert.equal(snapshot().activeConversationId, 'a');
  } finally {
    finish.resolve();
    await sending;
  }
});

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

test('C15 严审回归：停止按钮同步中止 SSE + 切会话零串台 + 跨分片 CRLF SSE + QuickCapture IME/同步锁护栏', async () => {
  const { consumeSseEventStream } = await import('../../src/client/api/transport/index.ts');
  const apiMod = (await import('../../src/client/api.ts')).default;
  const convStore = await import('../../src/client/v2/home/conversationStore.ts');

  // 1) consumeSseEventStream 跨 chunk 拆分 \r 与 \n 仍正确派发事件
  const enc = new TextEncoder();
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  const stream = new ReadableStream<Uint8Array>({
    start(ctrl) {
      ctrl.enqueue(enc.encode('event: delta\r'));
      ctrl.enqueue(enc.encode('\ndata: {"text":"你好"}\r'));
      ctrl.enqueue(enc.encode('\n\r'));
      ctrl.enqueue(enc.encode('\nevent: done\r\ndata: {"ok":true}\r\n\r\n'));
      ctrl.close();
    },
  });
  await consumeSseEventStream(stream, (event, data) => events.push({ event, data }));
  assert.equal(events.length, 2);
  assert.equal(events[0]?.event, 'delta');
  assert.equal(events[0]?.data.text, '你好');
  assert.equal(events[1]?.event, 'done');

  // 2) cancelPersistedTurn 同步中止前端 SSE AbortSignal 并立即复位 generating=false，切会话不串台
  const vault = `vault-c15-${Date.now()}`;
  const makeConv = (id: string) => ({
    id, title: id, titleSource: 'auto' as const, status: 'active' as const, topicId: null,
    partnerMode: 'auto' as const, modelId: 'test', messageCount: 0, lastMessageAt: Date.now(),
    archivedAt: null, revision: 1, createdAt: Date.now(), updatedAt: Date.now(),
  });
  const origSetActive = apiMod.setActiveConversation;
  const origGetConv = apiMod.getConversation;
  const origStreamMsg = apiMod.streamConversationMessage;
  const origCancel = apiMod.cancelConversationTurn;
  const origList = apiMod.listConversations;
  let capturedSignal: AbortSignal | undefined;
  let requestOp: string | undefined;
  let cancelledOp: string | undefined;
  let resolveCancelReq!: () => void;
  let pushLateDelta: ((text: string) => void) | null = null;
  try {
    apiMod.setActiveConversation = async () => ({ activeConversationId: 'conv-a' });
    apiMod.listConversations = async () => ({ conversations: [makeConv('conv-a'), makeConv('conv-b')] });
    apiMod.getConversation = async (id: string) => ({
      conversation: makeConv(id),
      messages: { items: [], nextBeforeSeq: null },
      summary: null,
      status: {
        conversationId: id,
        generating: id === 'conv-a', // 模拟服务端尚未落完库仍报 generating=true
        activeMessageId: null, userMessageId: null, status: id === 'conv-a' ? 'streaming' : 'idle',
        content: '', startedAt: null, errorCode: null, degraded: null, lastMessage: null, summary: null,
      },
    });
    apiMod.streamConversationMessage = async (_id, _input, handlers, signal) => {
      capturedSignal = signal;
      requestOp = _input.operationId;
      pushLateDelta = handlers.onDelta ?? null;
      await new Promise<void>((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        void resolve;
      });
    };
    apiMod.cancelConversationTurn = async (_id, _signal, operationId) => {
      cancelledOp = operationId;
      await new Promise<void>((r) => { resolveCancelReq = r; });
      return { cancelled: true, messageId: 'm1' };
    };

    await convStore.selectVaultConversation(vault, 'conv-a');
    const sendPromise = convStore.sendPersistedTurn(vault, {
      turnId: 'turn-c15',
      input: { input: '测试停止' },
      topicId: null, topicTitle: null, modelId: 'test',
      longTermMemoryEnabled: false, allowLongTermMemory: false, allowHistoryRetrieval: false,
      selectedResourceCount: 0,
    });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(convStore.getVaultConversationSnapshot(vault).generating, true);
    assert.equal(capturedSignal?.aborted, false);

    // 点击停止：在 /cancel 尚未返回前就已同步中止 SSE 并复位 generating=false
    const cancelPromise = convStore.cancelPersistedTurn(vault, 'conv-a');
    assert.ok(requestOp);
    assert.equal(cancelledOp, requestOp);
    assert.equal(capturedSignal?.aborted, true, '停止按钮必须立即中止前端 SSE AbortController');
    assert.equal(convStore.getVaultConversationSnapshot(vault).generating, false, '停止按钮必须同步乐观复位 generating=false');
    // 迟到的 delta 帧绝不可把已停止轮次重新写回 loading=true
    pushLateDelta?.('迟到的残片');
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(convStore.getVaultConversationSnapshot(vault).turns.some((t) => t.loading), false);

    resolveCancelReq();
    await Promise.allSettled([cancelPromise, sendPromise]);
    // 即使后端对账仍短暂报 generating=true，已取消会话绝不被反向拉回生成态
    assert.equal(convStore.getVaultConversationSnapshot(vault).generating, false);
  } finally {
    apiMod.setActiveConversation = origSetActive;
    apiMod.getConversation = origGetConv;
    apiMod.streamConversationMessage = origStreamMsg;
    apiMod.cancelConversationTurn = origCancel;
    apiMod.listConversations = origList;
  }

  // 3) QuickCapturePage 中文 IME、同步锁与定时关窗清理 + HomeV2Page 前置取消护栏
  const qcSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'client', 'v2', 'QuickCapturePage.tsx'), 'utf8');
  assert.match(qcSrc, /e\.isComposing \|\| e\.keyCode === 229/);
  assert.match(qcSrc, /e\.nativeEvent\.isComposing \|\| e\.keyCode === 229/);
  assert.match(qcSrc, /savingRef\.current = true/);
  assert.match(qcSrc, /closeTimerRef\.current/);

  const homeSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'client', 'v2', 'HomeV2Page.tsx'), 'utf8');
  assert.match(homeSrc, /preStreamAbortRef\.current\?\.abort\(\)/);
  assert.match(homeSrc, /preStreamSignal:\s*preStreamController\.signal/);
});

test('删除返回不完整时不能自行移除会话，收到确认才清理当前视图', async t => {
  const { vault, snapshot } = prepare(t);
  t.mock.method(api, 'getConversation', async (id: string) => detail(id));
  let confirmed = false;
  t.mock.method(api, 'deleteConversation', async () => confirmed ? { ok: true } : {});
  const conv = await selectVaultConversation(vault, 'a');
  assert.ok(conv);
  await assert.rejects(deleteVaultConversation(vault, conv), /未收到删除确认/);
  assert.equal(snapshot().activeConversationId, 'a');
  confirmed = true;
  await deleteVaultConversation(vault, conv);
  assert.equal(snapshot().activeConversationId, null);
  assert.equal(snapshot().turns.length, 0);
});

test('服务返回的会话编号不一致时不展示内容并结束加载', async t => {
  const { vault, snapshot } = prepare(t);
  t.mock.method(api, 'getConversation', async () => detail('wrong'));
  assert.equal(await selectVaultConversation(vault, 'expected'), null);
  assert.equal(snapshot().loadingThread, false);
  assert.equal(snapshot().activeConversationId, null);
  assert.ok(snapshot().lastError);
});
