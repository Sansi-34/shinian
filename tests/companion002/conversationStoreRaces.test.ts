import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import api from '../../src/client/api.ts';
import { consumeSseEventStream } from '../../src/client/api/transport/index.ts';
import {
  getVaultConversationSnapshot, hydrateVaultConversations, loadOlderConversationMessages,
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
