/**
 * WEB-ACCESS-001 & AGENT-MCP-001 专项测试套件（A01–A08）：
 *  - A01 桌面模式默认放行 L3（修复外部探索/重新检索被拦在 L2），关闭开关即时收紧至 L2，offlineOnly 强制压到 L1；
 *  - A02 网页正文读取 SSRF 防护（拒绝内网/回环 URL）与 URL 提取；
 *  - A03 Agent Token 签发（SHA-256 哈希存储、无明文落库）、启停、吊销与越权 403 阻断；
 *  - A04 桌面模式强隔离：`/mcp` 与 `/api/agent/v1/*` 必须走独立 Bearer Token（绝不可借用桌面 Token 绕过），
 *        Agent Token 亦绝不可越权访问人类主人管理端（`/api/settings/agent-tokens`、`/api/ai/settings`）；
 *  - A05 内置 MCP Server（POST /mcp JSON-RPC 2.0）完整端到端 CRUD：
 *        initialize → tools/list → 新建文章 → FTS5 搜索 → 读取 → 乐观锁冲突 → 更新 → 归档 → 今日待办 → 日记 → 物理删除防误删；
 *  - A06 MCP Resources 读取（today/overview、notes/recent、topics）；
 *  - A07 Personal Agent REST API（/api/agent/v1/*）与 OpenAPI 3.1 文档校验；
 *  - A08 审计日志完整落库与 Docker/Stdio 桥接交付物存在性检查。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

const TEST_ROOT = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-agent-mcp-'));
const SHINIAN_DIR = path.join(TEST_ROOT, '.shinian');
const CONTROL_DB = path.join(SHINIAN_DIR, 'control.sqlite');
const TENANT_DB = path.join(SHINIAN_DIR, 'tenant.sqlite');
const RESOURCE_DIR = path.join(SHINIAN_DIR, 'attachments');
const BACKUP_DIR = path.join(SHINIAN_DIR, 'backups');
const MASTER_KEY_FILE = path.join(TEST_ROOT, 'master.key');
const DESKTOP_TOKEN = randomBytes(32).toString('hex');
const MASTER_KEY_BUF = randomBytes(32);
const MASTER_FINGERPRINT = `mk1:${createHash('sha256').update(MASTER_KEY_BUF).digest('hex')}`;

fs.mkdirSync(RESOURCE_DIR, { recursive: true });
fs.mkdirSync(BACKUP_DIR, { recursive: true });
fs.writeFileSync(MASTER_KEY_FILE, MASTER_KEY_BUF.toString('hex'), 'utf8');
fs.writeFileSync(
  path.join(SHINIAN_DIR, 'vault.json'),
  JSON.stringify(
    {
      vaultId: randomUUID(),
      formatVersion: 1,
      schemaVersion: 1,
      masterKeyFingerprint: MASTER_FINGERPRINT,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isSyncFolder: false,
      writtenBy: 'shinian-desktop-test',
    },
    null,
    2,
  ),
  'utf8',
);

process.env.SHINIAN_TEST_MODE = '1';
process.env.SHINIAN_TEST_ROOT = TEST_ROOT;
process.env.SHINIAN_CONTROL_DB = CONTROL_DB;
process.env.SHINIAN_TENANT_DB = TENANT_DB;
process.env.DATABASE_URL = TENANT_DB;
process.env.SHINIAN_RESOURCE_DIR = RESOURCE_DIR;
process.env.SHINIAN_BACKUP_DIR = BACKUP_DIR;
process.env.SHINIAN_MASTER_KEY_FILE = MASTER_KEY_FILE;

const runtimeState = await import('../../src/core/runtimeState.ts');
runtimeState.suppressCoreAutostart();

const networkPolicy = await import('../../src/core/networkPolicy.ts');
const dbMod = await import('../../src/db/db.ts');
const workspaceSettings = await import('../../src/server/workspaceSettings.ts');
const webAccess = await import('../../src/server/webAccessService.ts');
const agentTokens = await import('../../src/server/agentTokenService.ts');
const serverMod = await import('../../src/server/index.ts');

let core: Awaited<ReturnType<typeof serverMod.createApp>>;
let baseUrl = '';

const withDb = <T>(fn: () => T): T => dbMod.runWithTenant(dbMod.defaultTenant, fn);

function desktopHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    'X-Shinian-Desktop-Token': DESKTOP_TOKEN,
    'Content-Type': 'application/json',
    ...extra,
  };
}

function bearerHeaders(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    ...extra,
  };
}

before(async () => {
  core = await serverMod.createApp({
    runtimeMode: 'desktop',
    desktopToken: DESKTOP_TOKEN,
    offlineOnly: false,
    host: '127.0.0.1',
    port: 0,
    clientDir: null,
    database: {
      controlDbPath: CONTROL_DB,
      tenantDbPath: TENANT_DB,
      resourceDir: RESOURCE_DIR,
      backupDir: BACKUP_DIR,
      migrationsDir: dbMod.tenantMigrationsDir,
      controlMigrationsDir: dbMod.controlMigrationsDir,
      keyProvider: {
        getMasterKey: () => Buffer.from(MASTER_KEY_BUF),
      },
    },
  });
  baseUrl = `http://127.0.0.1:${core.port}`;
});

after(async () => {
  try {
    await core?.close();
  } catch {
    /* ignore */
  }
  runtimeState.setRuntimeMode(null);
  runtimeState.setOfflineOnly(false);
  networkPolicy.setNetworkGrants({ allowLocalModel: true, allowRemoteModel: true, allowResearch: true });
  try {
    fs.rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test('实践 OpenAPI 请求和响应与实际创建的五态契约一致', async () => {
  const spec = await core.app.inject({ method: 'GET', url: '/api/openapi.json', headers: desktopHeaders() });
  assert.equal(spec.statusCode, 200);
  const attempts = spec.json().paths['/api/attempts'];
  const expected = ['todo', 'in_progress', 'done', 'interrupted', 'cancelled'];
  const json = (schema: { content: Record<string, { schema: any }> }) => schema.content['application/json'].schema;
  assert.deepEqual(json(attempts.post.requestBody).properties.state.enum, expected);
  assert.deepEqual(json(attempts.post.responses['201']).properties.attempt.properties.state.enum, expected);
  assert.deepEqual(json(attempts.get.responses['200']).properties.items.items.properties.state.enum, expected);
});

test('Owner PATCH 受五态状态机与归档保护，非法转换不动版本和未来日程', async () => {
  const db = dbMod.defaultTenant;
  db.prepare("INSERT INTO captures(id,raw_text,kind,archived_at) VALUES ('owner-archived','归档','thought',1)").run();
  const insert = db.prepare('INSERT INTO attempts (id, capture_id, step, state) VALUES (?, ?, ?, ?)');
  for (const [id, state] of [['cancel', 'cancelled'], ['done', 'done'], ['resume', 'interrupted'], ['archive', 'todo']]) {
    insert.run('owner-' + id, id === 'archive' ? 'owner-archived' : null, '状态机回归', state);
  }
  const patch = async (id: string, state: string, revision = 1) => {
    const res = await core.app.inject({
      method: 'PATCH', url: '/api/attempts/owner-' + id, headers: desktopHeaders(),
      payload: { revision, state, futureScheduleAction: 'cancel' },
    });
    return { status: res.statusCode, body: res.json() };
  };
  const time = Date.now() + 3600000;
  db.prepare(`INSERT INTO schedule_blocks
    (id,attempt_id,starts_at,ends_at,timezone,status,created_at,updated_at)
    VALUES ('owner-future','owner-cancel',?,?,'UTC','active',?,?)`).run(time, time + 1000, time, time);
  const blocked = await patch('cancel', 'done');
  assert.equal(blocked.status, 409, JSON.stringify(blocked));
  assert.equal(blocked.body.error, 'attempt_state_terminal');
  assert.deepEqual(db.prepare("SELECT state,revision FROM attempts WHERE id='owner-cancel'").get(), { state: 'cancelled', revision: 1 });
  assert.equal((db.prepare("SELECT status FROM schedule_blocks WHERE id='owner-future'").get() as {status:string}).status, 'active');
  assert.equal((await patch('archive', 'done')).body.error, 'attempt_archived');
  assert.equal((await patch('done', 'in_progress')).body.error, 'attempt_state_transition_invalid');
  assert.equal((await patch('done', 'todo')).body.attempt.state, 'todo');
  assert.equal((await patch('resume', 'in_progress')).body.attempt.state, 'in_progress');
  assert.equal((await patch('resume', 'done')).status, 409);
  assert.equal((await patch('resume', 'done', 2)).body.attempt.state, 'done');
  assert.equal((await patch('resume', 'doing', 3)).status, 400);
  const note = await core.app.inject({
    method: 'PATCH', url: '/api/attempts/owner-cancel', headers: desktopHeaders(),
    payload: { revision: 1, resultText: '取消后补记' },
  });
  assert.equal(note.statusCode, 200);
  assert.equal(note.json().attempt.state, 'cancelled');
  assert.equal(note.json().attempt.resultText, '取消后补记');
  assert.equal(note.json().attempt.revision, 2);
});

test('A01 桌面模式默认放行 L3（修复重新检索/外部探索 L2 拦阻），关闭开关立即收紧至 L2，offlineOnly 强制 L1', async () => {
  // 1) 启动默认态：桌面模式非离线应放行 L3（research）
  const initialRes = await fetch(`${baseUrl}/api/settings/network`, {
    headers: { 'X-Shinian-Desktop-Token': DESKTOP_TOKEN },
  });
  assert.equal(initialRes.status, 200);
  const initial = (await initialRes.json()) as {
    webAccessEnabled: boolean;
    effectiveAllowed: boolean;
    maxLevel: number;
  };
  assert.equal(initial.webAccessEnabled, true);
  assert.equal(initial.effectiveAllowed, true);
  assert.equal(initial.maxLevel, 3);

  const researchAllowed = networkPolicy.authorizeOutbound({
    url: 'https://api.github.com/search/repositories?q=shinian',
    capability: 'research',
  });
  assert.equal(researchAllowed.allowed, true);

  // 2) 用户通过设置接口关闭 L3：立即收紧至 L2，阻断 research，但保留远程模型 L2
  const offRes = await fetch(`${baseUrl}/api/settings/network`, {
    method: 'PATCH',
    headers: desktopHeaders(),
    body: JSON.stringify({ webAccessEnabled: false }),
  });
  assert.equal(offRes.status, 200);
  const offView = (await offRes.json()) as { webAccessEnabled: boolean; effectiveAllowed: boolean; maxLevel: number };
  assert.equal(offView.webAccessEnabled, false);
  assert.equal(offView.effectiveAllowed, false);
  assert.equal(offView.maxLevel, 2);

  const researchBlocked = networkPolicy.authorizeOutbound({
    url: 'https://api.github.com/search/repositories?q=shinian',
    capability: 'research',
  });
  assert.equal(researchBlocked.allowed, false);
  const remoteModelStillOk = networkPolicy.authorizeOutbound({
    url: 'https://api.deepseek.com/v1/chat/completions',
    capability: 'remote-model',
  });
  assert.equal(remoteModelStillOk.allowed, true);

  // 3) 重新开启 L3 恢复放行
  const onRes = await fetch(`${baseUrl}/api/settings/network`, {
    method: 'PATCH',
    headers: desktopHeaders(),
    body: JSON.stringify({ webAccessEnabled: true }),
  });
  assert.equal(onRes.status, 200);
  assert.equal(withDb(() => workspaceSettings.webAccessEnabled()), true);
  assert.equal(
    networkPolicy.authorizeOutbound({ url: 'https://www.bing.com/search?q=mcp', capability: 'research' }).allowed,
    true,
  );

  // 4) 严格离线（offlineOnly）优先级最高，强压至 L1
  runtimeState.setOfflineOnly(true);
  try {
    const offlineBlocked = networkPolicy.authorizeOutbound({
      url: 'https://api.github.com/search/repositories?q=test',
      capability: 'research',
    });
    assert.equal(offlineBlocked.allowed, false);
  } finally {
    runtimeState.setOfflineOnly(false);
  }
});

test('A02 网页正文读取强制 SSRF 防护与 URL 提取', async () => {
  const urls = webAccess.extractUrlsFromText('请帮我总结 https://example.com/docs/mcp 和 http://127.0.0.1:9999/admin');
  assert.deepEqual(urls, ['https://example.com/docs/mcp', 'http://127.0.0.1:9999/admin']);

  // ARCH-001B B5：联网开关读取已改为 fail-closed（读不到即拒绝），
  // 因此直接调用需显式进入租户上下文，否则会先被「联网未开启」拦下、遮蔽真正的 SSRF 断言。
  await assert.rejects(
    () => withDb(() => webAccess.fetchWebPageText('http://127.0.0.1:9999/secret')),
    /本机|内网|安全|拒绝|allowed|local/i,
  );
  await assert.rejects(
    () => withDb(() => webAccess.fetchWebPageText('file:///etc/passwd')),
    /仅支持抓取 http/i,
  );
});

test('A03 & A04 Agent Token 哈希存储、双向安全边界隔离与启停吊销', async () => {
  // 1) 未带 Agent Bearer Token（即使带桌面 Token）访问 /mcp 与 /api/agent/v1/* 必须 401
  const bypassMcp = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(bypassMcp.status, 401);

  const bypassRest = await fetch(`${baseUrl}/api/agent/v1/notes`, {
    headers: { 'X-Shinian-Desktop-Token': DESKTOP_TOKEN },
  });
  assert.equal(bypassRest.status, 401);

  // 2) 由桌面主人创建只读 Token（read）
  const createReadRes = await fetch(`${baseUrl}/api/settings/agent-tokens`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({ name: 'Muse 只读测试', scopes: ['read'] }),
  });
  assert.equal(createReadRes.status, 201);
  const createdRead = (await createReadRes.json()) as {
    token: { id: string; tokenPrefix: string; scopes: string[] };
    secretToken: string;
  };
  assert.ok(createdRead.secretToken.startsWith('shn_'));
  assert.deepEqual(createdRead.token.scopes, ['read']);

  // 验证数据库仅存哈希，绝无明文 Token
  const rawRow = withDb(() =>
    dbMod.sqlite
      .prepare('SELECT token_hash FROM agent_api_tokens WHERE id = ?')
      .get(createdRead.token.id) as { token_hash: string },
  );
  assert.notEqual(rawRow.token_hash, createdRead.secretToken);
  assert.equal(rawRow.token_hash, agentTokens.hashAgentToken(createdRead.secretToken));

  // 3) Agent Bearer Token 绝不可访问人类管理端（如读取 AI 设置或签发新 Token）
  const stealTokensRes = await fetch(`${baseUrl}/api/settings/agent-tokens`, {
    headers: bearerHeaders(createdRead.secretToken),
  });
  assert.equal(stealTokensRes.status, 401);

  const stealAiSettingsRes = await fetch(`${baseUrl}/api/ai/settings`, {
    headers: bearerHeaders(createdRead.secretToken),
  });
  assert.equal(stealAiSettingsRes.status, 401);

  // 4) 只读 Token 尝试写文章必须被 403 insufficient_scope 拦截
  const deniedWrite = await fetch(`${baseUrl}/api/agent/v1/notes`, {
    method: 'POST',
    headers: bearerHeaders(createdRead.secretToken),
    body: JSON.stringify({ content: '越权写入测试' }),
  });
  assert.equal(deniedWrite.status, 403);

  // 5) 暂停 Token 后立即 401，吊销后永久失效
  const pauseRes = await fetch(`${baseUrl}/api/settings/agent-tokens/${createdRead.token.id}`, {
    method: 'PATCH',
    headers: desktopHeaders(),
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(pauseRes.status, 200);

  const afterPause = await fetch(`${baseUrl}/api/agent/v1/whoami`, {
    headers: bearerHeaders(createdRead.secretToken),
  });
  assert.equal(afterPause.status, 401);

  const revokeRes = await fetch(`${baseUrl}/api/settings/agent-tokens/${createdRead.token.id}/revoke`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({}),
  });
  assert.equal(revokeRes.status, 200);

  // 吊销后不可再重新启用
  const reopenRevoked = await fetch(`${baseUrl}/api/settings/agent-tokens/${createdRead.token.id}`, {
    method: 'PATCH',
    headers: desktopHeaders(),
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(reopenRevoked.status, 409);
});

test('A05 & A06 内置 MCP Server（POST /mcp）完整文章增删改查、乐观锁、今日待办、日记与 Resources 闭环', async () => {
  // 创建全权限 Token（read + write + delete）模拟 Grok Bot / Hob
  const createRes = await fetch(`${baseUrl}/api/settings/agent-tokens`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({ name: 'Hob 全权外脑', scopes: ['read', 'write', 'delete'] }),
  });
  assert.equal(createRes.status, 201);
  const { secretToken } = (await createRes.json()) as { secretToken: string };

  const rpc = async (id: number, method: string, params?: Record<string, unknown>) => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: bearerHeaders(secretToken),
      body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) }),
    });
    assert.equal(res.status, 200);
    return (await res.json()) as {
      jsonrpc: '2.0';
      id: number;
      result?: any;
      error?: { code: number; message: string };
    };
  };

  // 1) initialize
  const init = await rpc(1, 'initialize', { protocolVersion: '2025-03-26', clientInfo: { name: 'hob', version: '1.0' } });
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.equal(init.result.serverInfo.name, 'shinian-personal-brain');

  // 2) notifications/initialized 返回 202
  const notifRes = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: bearerHeaders(secretToken),
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notifRes.status, 202);

  // 3) tools/list 列出全部 17 个工具（含每日早报、勾选划去今日事项与晚间日记草稿联动）
  const list = await rpc(2, 'tools/list');
  assert.ok(Array.isArray(list.result.tools));
  assert.equal(list.result.tools.length, 17);
  assert.ok(list.result.tools.some((t: any) => t.name === 'shinian_create_note'));
  assert.ok(list.result.tools.some((t: any) => t.name === 'shinian_get_daily_brief'));
  assert.ok(list.result.tools.some((t: any) => t.name === 'shinian_toggle_today_todo'));
  assert.ok(list.result.tools.some((t: any) => t.name === 'shinian_generate_evening_diary'));
  assert.ok(list.result.tools.some((t: any) => t.name === 'shinian_delete_note' && t.annotations.destructiveHint === true));

  // 4) shinian_create_note 创建文章
  const createdCall = await rpc(3, 'tools/call', {
    name: 'shinian_create_note',
    arguments: {
      title: 'Personal Agent 外脑联调笔记',
      content: '测试通过 MCP 写入拾念知识库，关键词：量子番茄钟工作法。',
    },
  });
  assert.equal(createdCall.result.isError, false);
  const noteId = createdCall.result.structuredContent.note.id as string;
  assert.ok(noteId.startsWith('cap-'));
  assert.equal(createdCall.result.structuredContent.note.revision, 1);

  // 5) shinian_search 通过 FTS5 全文搜索精准命中刚创建的文章
  const searchCall = await rpc(4, 'tools/call', {
    name: 'shinian_search',
    arguments: { query: '量子番茄钟' },
  });
  assert.equal(searchCall.result.isError, false);
  assert.ok(searchCall.result.structuredContent.hits.some((h: any) => h.id === noteId));

  // 6) shinian_update_note：错误 expectedRevision 必须冲突拒绝，正确 revision 成功升版
  const badUpdate = await rpc(5, 'tools/call', {
    name: 'shinian_update_note',
    arguments: { id: noteId, content: '冲突写入', expectedRevision: 99 },
  });
  assert.equal(badUpdate.result.isError, true);

  const goodUpdate = await rpc(6, 'tools/call', {
    name: 'shinian_update_note',
    arguments: { id: noteId, content: '# Personal Agent 外脑联调笔记\n\n已由 Hob 修订为第二版内容。', expectedRevision: 1 },
  });
  assert.equal(goodUpdate.result.isError, false);
  assert.equal(goodUpdate.result.structuredContent.note.revision, 2);

  // 7) shinian_archive_note 归档与恢复
  const archived = await rpc(7, 'tools/call', {
    name: 'shinian_archive_note',
    arguments: { id: noteId, archived: true },
  });
  assert.equal(archived.result.structuredContent.note.archived, true);

  const restored = await rpc(8, 'tools/call', {
    name: 'shinian_archive_note',
    arguments: { id: noteId, archived: false },
  });
  assert.equal(restored.result.structuredContent.note.archived, false);

  // 8) shinian_add_today_todo & shinian_get_today_overview
  const addTodo = await rpc(9, 'tools/call', {
    name: 'shinian_add_today_todo',
    arguments: {
      title: '测试 Grok Bot 接入拾念 MCP',
      bucket: 'afternoon',
      priority: 'P0',
      estimatedMinutes: 30,
    },
  });
  assert.equal(addTodo.result.isError, false);

  const todayCall = await rpc(10, 'tools/call', {
    name: 'shinian_get_today_overview',
    arguments: { timezone: 'Asia/Shanghai' },
  });
  assert.equal(todayCall.result.isError, false);
  assert.ok(todayCall.result.structuredContent.counts.todos >= 1);
  const firstTodoId = todayCall.result.structuredContent.todos[0].id as string;

  // 8b) Personal Agent 早晚报与今日事项划去双向联动闭环
  const briefCall = await rpc(101, 'tools/call', {
    name: 'shinian_get_daily_brief',
    arguments: { timezone: 'Asia/Shanghai' },
  });
  assert.equal(briefCall.result.isError, false);
  assert.ok(Array.isArray(briefCall.result.structuredContent.topPriorities));

  const toggleCall = await rpc(102, 'tools/call', {
    name: 'shinian_toggle_today_todo',
    arguments: { id: firstTodoId, completed: true },
  });
  assert.equal(toggleCall.result.isError, false);
  assert.equal(toggleCall.result.structuredContent.completed, true);

  const eveningCall = await rpc(103, 'tools/call', {
    name: 'shinian_generate_evening_diary',
    arguments: {
      dateKey: '2026-12-08',
      timezone: 'Asia/Shanghai',
      agentNote: '今日核心待办已由 Hob 协同核销完成，建议明日继续推进联调。',
      saveDraft: true,
    },
  });
  assert.equal(eveningCall.result.isError, false);
  assert.equal(eveningCall.result.structuredContent.savedToDraft, true);
  assert.ok(String(eveningCall.result.structuredContent.bodyMarkdown).includes('Personal Agent 晚间协同小结'));

  // 9) shinian_upsert_diary 写入日记
  const diaryCall = await rpc(11, 'tools/call', {
    name: 'shinian_upsert_diary',
    arguments: {
      dateKey: '2026-12-09',
      bodyMarkdown: '今天打通了拾念的联网与 MCP Server。',
      confirm: true,
    },
  });
  assert.equal(diaryCall.result.isError, false);

  // 10) resources/list 与 resources/read
  const resList = await rpc(12, 'resources/list');
  assert.equal(resList.result.resources.length, 4);
  const resRead = await rpc(13, 'resources/read', { uri: 'shinian://notes/recent' });
  assert.ok(resRead.result.contents[0].text.includes(noteId));

  // 11) shinian_delete_note 防误删：confirm=false 必须拒绝；confirm=true 彻底删除且 FTS5 同步清除
  const unconfirmedDel = await rpc(14, 'tools/call', {
    name: 'shinian_delete_note',
    arguments: { id: noteId, confirm: false },
  });
  assert.equal(unconfirmedDel.result.isError, true);

  const confirmedDel = await rpc(15, 'tools/call', {
    name: 'shinian_delete_note',
    arguments: { id: noteId, confirm: true },
  });
  assert.equal(confirmedDel.result.isError, false);
  assert.equal(confirmedDel.result.structuredContent.deleted, true);

  const afterDelSearch = await rpc(16, 'tools/call', {
    name: 'shinian_search',
    arguments: { query: 'Hob 修订为第二版' },
  });
  assert.equal(afterDelSearch.result.structuredContent.hits.some((h: any) => h.id === noteId), false);
});

test('A07 & A08 REST API、OpenAPI 3.1 Schema、审计日志与部署文件完备性', async () => {
  // 1) OpenAPI 3.1 公开可读
  const oaRes = await fetch(`${baseUrl}/api/agent/v1/openapi.json`);
  assert.equal(oaRes.status, 200);
  const oa = (await oaRes.json()) as { openapi: string; paths: Record<string, unknown> };
  assert.equal(oa.openapi, '3.1.0');
  assert.ok(oa.paths['/api/agent/v1/notes']);
  assert.ok(oa.paths['/api/agent/v1/search']);

  // 2) REST 读写删端到端
  const tokRes = await fetch(`${baseUrl}/api/settings/agent-tokens`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({ name: 'Grok Bot REST', scopes: ['read', 'write', 'delete'] }),
  });
  const { secretToken } = (await tokRes.json()) as { secretToken: string };

  const postNote = await fetch(`${baseUrl}/api/agent/v1/notes`, {
    method: 'POST',
    headers: bearerHeaders(secretToken),
    body: JSON.stringify({ title: 'REST 外脑文章', content: '通过 OpenAPI REST 创建成功。' }),
  });
  assert.equal(postNote.status, 201);
  const { note } = (await postNote.json()) as { note: { id: string; revision: number } };

  const getNote = await fetch(`${baseUrl}/api/agent/v1/notes/${note.id}`, {
    headers: bearerHeaders(secretToken),
  });
  assert.equal(getNote.status, 200);

  const delWithoutConfirm = await fetch(`${baseUrl}/api/agent/v1/notes/${note.id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${secretToken}` },
  });
  assert.equal(delWithoutConfirm.status, 400);

  const delWithConfirm = await fetch(`${baseUrl}/api/agent/v1/notes/${note.id}?confirm=true`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${secretToken}` },
  });
  assert.equal(delWithConfirm.status, 200);

  // 3) 审计日志真实落库并可由人类主人查看
  const auditRes = await fetch(`${baseUrl}/api/settings/agent-audit?limit=30`, {
    headers: { 'X-Shinian-Desktop-Token': DESKTOP_TOKEN },
  });
  assert.equal(auditRes.status, 200);
  const auditData = (await auditRes.json()) as { items: Array<{ action: string; status: string }> };
  assert.ok(auditData.items.some((a) => a.action === 'shinian_create_note' && a.status === 'ok'));
  assert.ok(auditData.items.some((a) => a.action === 'shinian_delete_note' && a.status === 'denied'));
  assert.ok(auditData.items.some((a) => a.action === 'shinian_delete_note' && a.status === 'ok'));

  // 4) Docker 一键部署文件与 Stdio 桥接脚本完备
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'Dockerfile')), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'docker-compose.yml')), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'scripts/shinian-mcp-stdio.mjs')), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'docs/deploy-docker-mcp.md')), true);
});

test('A09 GitHub 公开仓库搜索词提炼与 useWeb 全链路透传防回归护栏', async () => {
  // 1) 口语提问“GitHub有一个项目是hob”必须提炼出精确仓库名搜索 `hob in:name`
  const hobPlan = webAccess.extractGithubSearchQuery('GitHub有一个项目是hob');
  assert.equal(hobPlan.shouldSearch, true);
  assert.equal(hobPlan.preferGithub, true);
  assert.equal(hobPlan.searchQuery, 'hob in:name');
  assert.equal(hobPlan.exactRepoName, 'hob');

  // 2) owner/repo 精确写法直接保留
  const slugPlan = webAccess.extractGithubSearchQuery('帮我看看 github 上 FFatTiger/hob 是干嘛的');
  assert.equal(slugPlan.shouldSearch, true);
  assert.equal(slugPlan.preferGithub, true);
  assert.equal(slugPlan.searchQuery, 'FFatTiger/hob');
  assert.equal(slugPlan.exactRepoName, 'hob');

  // 3) 多词开源技术搜索不强制 in:name
  const rosPlan = webAccess.extractGithubSearchQuery('帮我找一下开源的 ros2 小车导航框架');
  assert.equal(rosPlan.shouldSearch, true);
  assert.match(rosPlan.searchQuery, /ros2/i);
  assert.equal(rosPlan.searchQuery.includes('in:name'), false);

  // 4) 普通生活提问不触发 GitHub 搜索（节省匿名限额）
  const weatherPlan = webAccess.extractGithubSearchQuery('今天北京天气怎么样');
  assert.equal(weatherPlan.shouldSearch, false);

  // 5) 回归护栏：确保 api.ts 全部 5 处对话/重试方法与 conversationTurn.ts retryTurn 均透传 useWeb
  const apiSource = fs.readFileSync(path.join(REPO_ROOT, 'src/client/api.ts'), 'utf8');
  const useWebForwardMatches = apiSource.match(/if \(typeof input\.useWeb === 'boolean'\) body\.useWeb = input\.useWeb;/g) ?? [];
  assert.ok(
    useWebForwardMatches.length >= 5,
    `src/client/api.ts 应有至少 5 处 useWeb 透传（实际 ${useWebForwardMatches.length} 处）`,
  );
  const turnSource = fs.readFileSync(path.join(REPO_ROOT, 'src/server/conversationTurn.ts'), 'utf8');
  assert.ok(
    turnSource.includes("typeof options.useWeb === 'boolean' ? { useWeb: options.useWeb }"),
    'conversationTurn.ts retryTurn 必须透传 useWeb',
  );
});

test('A10 Markdown 解析器：GFM 表格、粗体嵌套行内代码、外链安全与引用块/分割线', async () => {
  const md = await import('../../src/client/v2/ui/markdownParser.ts');

  const sample = [
    '先说清楚一件事：**我这边没法联网，GitHub 上叫 `hob` 的仓库我确认不了是哪一个。** 详见 **[FFatTiger/hob](https://github.com/FFatTiger/hob)**。',
    '',
    '你先花 10 分钟自己核这 5 项',
    '| 看什么 | 合格线 | 不合格意味着 |',
    '|:---|:---:|---:|',
    '| README 有没有 `Quickstart` | 5 分钟内跑起来 | 本周别接 |',
    '| License | MIT \\| Apache | GPL 要注意 |',
    '',
    '> 优先核对仓库最近一次 commit 时间。',
    '',
    '---',
    '',
    '不可信链接应降级：[点我](javascript:alert(1))',
  ].join('\n');

  const blocks = md.parseMarkdownBlocks(sample);
  assert.equal(blocks[0]?.type, 'paragraph');
  assert.equal(blocks[1]?.type, 'paragraph');
  assert.equal(blocks[2]?.type, 'table');
  assert.equal(blocks[3]?.type, 'blockquote');
  assert.equal(blocks[4]?.type, 'hr');
  assert.equal(blocks[5]?.type, 'paragraph');

  // 校验表格结构、列对齐与转义竖线
  if (blocks[2]?.type !== 'table') throw new Error('expected table block');
  assert.deepEqual(blocks[2].headers, ['看什么', '合格线', '不合格意味着']);
  assert.deepEqual(blocks[2].alignments, ['left', 'center', 'right']);
  assert.equal(blocks[2].rows.length, 2);
  assert.equal(blocks[2].rows[0]?.[0], 'README 有没有 `Quickstart`');
  assert.equal(blocks[2].rows[1]?.[1], 'MIT | Apache');

  // 校验粗体内部嵌套行内代码 `hob` 与嵌套外链
  const inlineTokens = md.parseInlineTokens(blocks[0]!.type === 'paragraph' ? blocks[0]!.text : '');
  const strongTokens = inlineTokens.filter((t) => t.type === 'strong');
  assert.equal(strongTokens.length, 2);
  const firstStrong = strongTokens[0]!;
  if (firstStrong.type !== 'strong') throw new Error('expected strong');
  assert.equal(
    firstStrong.children.some((c) => c.type === 'code' && c.content === 'hob'),
    true,
    '粗体内的 `hob` 必须被解析为行内代码而非裸反引号',
  );
  const secondStrong = strongTokens[1]!;
  if (secondStrong.type !== 'strong') throw new Error('expected strong');
  assert.equal(
    secondStrong.children.some((c) => c.type === 'link' && c.href === 'https://github.com/FFatTiger/hob'),
    true,
    '粗体内的安全外链必须被正确解析',
  );

  // 校验危险协议绝不生成 link token
  const xssTokens = md.parseInlineTokens('[点我](javascript:alert(1))');
  assert.equal(xssTokens.some((t) => t.type === 'link'), false);
});

test('A11 每日早报（GET /api/briefing/morning）与晚间自动汇总日记草稿（确认前绝不静默落正式日记）', async () => {
  // 1) 创建今日 1 条念头与 1 条待办实践
  const capRes = await fetch(`${baseUrl}/api/captures`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({ rawText: '今天把速记浮窗和每日早报打通了，体验流畅很多。' }),
  });
  assert.ok(capRes.status === 200 || capRes.status === 201, `expected 200/201, got ${capRes.status}`);
  const capPayload = (await capRes.json()) as { capture?: { id: string }; id?: string };
  const capId = capPayload.capture?.id ?? capPayload.id ?? '';
  assert.ok(capId.length > 0);

  const attRes = await fetch(`${baseUrl}/api/captures/${capId}/attempts`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({
      step: '[上午 · P0] 联调 Hob MCP 与全局速记浮窗',
      operationId: 'test-a11-attempt-1',
    }),
  });
  assert.ok(attRes.status === 200 || attRes.status === 201, `expected 200/201, got ${attRes.status}`);

  // 2) 拉取每日早报
  const morningRes = await fetch(`${baseUrl}/api/briefing/morning?timezone=Asia%2FShanghai`, {
    headers: { 'X-Shinian-Desktop-Token': DESKTOP_TOKEN },
  });
  assert.equal(morningRes.status, 200);
  const morning = (await morningRes.json()) as {
    dateKey: string;
    greeting: string;
    focusHeadline: string;
    topPriorities: Array<{ cleanTitle: string; priority: string }>;
    recentCaptures: Array<{ id: string; excerpt: string }>;
  };
  assert.match(morning.dateKey, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(morning.greeting.length > 0);
  assert.ok(morning.recentCaptures.some((c) => c.id === capId));
  assert.ok(morning.topPriorities.some((t) => t.cleanTitle.includes('联调 Hob MCP') && t.priority === 'P0'));

  // 3) 生成晚间日记草稿（纯本地确定性模式）：绝不静默写入正式成长日记
  const eveningRes = await fetch(`${baseUrl}/api/briefing/evening-draft`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({ dateKey: morning.dateKey, timezone: 'Asia/Shanghai', useAi: false }),
  });
  assert.equal(eveningRes.status, 200);
  const evening = (await eveningRes.json()) as {
    dateKey: string;
    generatedBy: string;
    bodyMarkdown: string;
    counts: { captures: number; totalMaterials: number };
    sources: Array<{ sourceRef: string }>;
    existingDiary: { status: string } | null;
  };
  assert.equal(evening.dateKey, morning.dateKey);
  assert.equal(evening.generatedBy, 'local_deterministic');
  assert.ok(evening.counts.captures >= 1);
  assert.ok(evening.bodyMarkdown.includes('速记浮窗'));
  assert.ok(evening.sources.some((s) => s.sourceRef === `capture:${capId}`));
  assert.equal(evening.existingDiary, null);

  // 校验此时服务端仍无已确认日记（严禁未确认静默入库）
  const beforeConfirm = await fetch(`${baseUrl}/api/diaries/${morning.dateKey}`, {
    headers: { 'X-Shinian-Desktop-Token': DESKTOP_TOKEN },
  });
  assert.equal(beforeConfirm.status, 200);
  const beforeData = (await beforeConfirm.json()) as { diary: unknown };
  assert.equal(beforeData.diary, null);

  // 4) 用户显式确认入库后，再次拉取晚间草稿应如实回报 existingDiary=user_confirmed 且绝不覆盖原正文
  const confirmRes = await fetch(`${baseUrl}/api/diaries/${morning.dateKey}/confirm`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({
      bodyMarkdown: evening.bodyMarkdown + '\n\n手写补充：今天节奏很好。',
      timezone: 'Asia/Shanghai',
      origin: 'manual',
      sources: evening.sources,
      note: '测试晚间汇总确认',
    }),
  });
  assert.equal(confirmRes.status, 200);

  const afterEveningRes = await fetch(`${baseUrl}/api/briefing/evening-draft`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({ dateKey: morning.dateKey, timezone: 'Asia/Shanghai', useAi: false }),
  });
  assert.equal(afterEveningRes.status, 200);
  const afterEvening = (await afterEveningRes.json()) as {
    existingDiary: { status: string; bodyMarkdown: string } | null;
  };
  assert.equal(afterEvening.existingDiary?.status, 'user_confirmed');
  assert.ok(afterEvening.existingDiary?.bodyMarkdown.includes('手写补充：今天节奏很好'));
});

test('A12 联网来源卡片透传与 Electron 全局快捷键速记浮窗生命周期护栏', () => {
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'desktop/main.ts'), 'utf8');
  assert.ok(mainSrc.includes('globalShortcut.register'), 'desktop/main.ts 必须注册全局速记快捷键');
  assert.ok(mainSrc.includes('Alt+Shift+N'), 'desktop/main.ts 必须包含 Alt+Shift+N 快捷键');
  assert.ok(mainSrc.includes('destroyQuickCaptureWindow()'), '主窗关闭与停机必须销毁速记浮窗防残留进程');
  assert.ok(mainSrc.includes('unregisterQuickCaptureShortcuts()'), '停机必须注销全局快捷键');

  const appSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/client/App.tsx'), 'utf8');
  assert.ok(appSrc.includes('path="/quick-capture"'), 'App.tsx 必须注册 /quick-capture 速记浮窗路由');
  const page = fs.readFileSync(path.join(REPO_ROOT, 'src/client/v2/QuickCapturePage.tsx'), 'utf8');
  const popup = mainSrc.slice(mainSrc.indexOf('function toggleQuickCaptureWindow('), mainSrc.indexOf('function registerQuickCaptureShortcuts('));
  assert.doesNotMatch(page, /window\.close\s*\(/, '速记不得直接销毁窗口或退出主程序');
  assert.match(popup, /quick-capture\?floating=1/);
  assert.match(popup, /will-navigate[\s\S]*?event\.preventDefault\(\)[\s\S]*?win\.hide\(\)[\s\S]*?focusMainWindow\(\)/);
  assert.ok(page.includes('/quick-capture?dismiss=1') && popup.includes('/quick-capture?dismiss=1'));
  assert.ok(page.includes('draftRevision.current !== revision') && page.includes('onCompositionStart'));

  const turnViewSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/client/v2/companion/CompanionTurnView.tsx'), 'utf8');
  assert.ok(turnViewSrc.includes('WebSourcesCards'), 'CompanionTurnView 必须挂载联网来源卡片组件');

  const companionSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/server/companion.ts'), 'utf8');
  assert.ok(companionSrc.includes('webSources'), 'companion.ts 必须返回并持久化 webSources');
});

test('A13 Hob 原生插件包完整性与 MCP Stdio 桥接子进程真实握手（2025-11-25）+ 工具调用', async () => {
  const { spawn } = await import('node:child_process');
  const pluginDir = path.join(REPO_ROOT, 'integrations', 'hob-plugin');
  const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8')) as {
    name: string;
    userConfig: Record<string, unknown>;
  };
  const mcpCfg = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp.json'), 'utf8')) as {
    mcpServers: Record<string, { command: string; args: string[] }>;
  };
  assert.equal(manifest.name, 'shinian');
  assert.ok(manifest.userConfig.SHINIAN_AGENT_TOKEN);
  assert.ok(manifest.userConfig.SHINIAN_MCP_URL);
  assert.equal(mcpCfg.mcpServers.shinian?.command, 'node');
  assert.equal(fs.existsSync(path.join(pluginDir, 'bridge.mjs')), true);
  assert.equal(fs.existsSync(path.join(pluginDir, 'icon.svg')), true);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'install-hob-plugin.mjs')), true);

  // 签发令牌并通过真实 Stdio 桥接子进程握手（模拟 Hob pi-mcp 行为）
  const tokRes = await fetch(`${baseUrl}/api/settings/agent-tokens`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({ name: 'Hob Stdio Bridge Test', scopes: ['read', 'write'] }),
  });
  assert.equal(tokRes.status, 201);
  const { secretToken } = (await tokRes.json()) as { secretToken: string };

  const child = spawn(process.execPath, [path.join(pluginDir, 'bridge.mjs')], {
    env: {
      ...process.env,
      SHINIAN_MCP_URL: `${baseUrl}/mcp`,
      SHINIAN_AGENT_TOKEN: secretToken,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses: Array<Record<string, unknown>> = [];
  let buf = '';
  const waiters: Array<() => void> = [];
  child.stdout.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl = buf.indexOf('\n');
    while (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        responses.push(JSON.parse(line) as Record<string, unknown>);
        while (waiters.length > 0) waiters.shift()?.();
      }
      nl = buf.indexOf('\n');
    }
  });

  const waitForCount = async (n: number) => {
    const deadline = Date.now() + 8000;
    while (responses.length < n) {
      if (Date.now() > deadline) throw new Error(`等待 Stdio 桥接响应超时（期望 ${n}，实际 ${responses.length}）`);
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  };

  try {
    child.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'hob-test', version: '1.0' } },
      }) + '\n',
    );
    await waitForCount(1);
    const initResp = responses[0] as { id: number; result: { protocolVersion: string } };
    assert.equal(initResp.id, 1);
    assert.equal(initResp.result.protocolVersion, '2025-11-25');

    // 发送无 id 的 notifications/initialized 不得产生错误回包
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    await waitForCount(2);
    const toolsResp = responses[1] as { id: number; result: { tools: Array<{ name: string }> } };
    assert.equal(toolsResp.id, 2);
    /**
     * 精确数量断言（原为 `>= 14`，是宽松形态：工具被悄悄删到 14 个也不会报警）。
     * 与同文件上方 `assert.equal(list.result.tools.length, 17)` 保持同一口径：
     * 工具清单变化必须显式改这里，并在阶段报告中说明。
     */
    assert.equal(
      toolsResp.result.tools.length,
      17,
      `Stdio 桥暴露的 MCP 工具数量必须精确为 17（当前 ${toolsResp.result.tools.length}）`,
    );
    assert.ok(toolsResp.result.tools.some((t) => t.name === 'shinian_search'));
  } finally {
    child.kill();
  }
});
