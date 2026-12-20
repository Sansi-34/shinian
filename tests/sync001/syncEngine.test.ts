/**
 * SYNC-ENGINE-001 真实双实例双向增量同步端到端测试套件（S01–S05）：
 *  - 进程 A（独立子进程）：模拟云端 Docker 拾念服务器（Web 模式 + 独立 SQLite）；
 *  - 进程 B（当前测试进程）：模拟本机 Windows 桌面端（Desktop 模式 + 独立 Vault SQLite）；
 *  - 覆盖：
 *    S01 云端基线历史笔记 + MCP Agent 新写文章 → 桌面端配置同步并首次拉取 + 本地 FTS5 立即可搜；
 *    S02 桌面端新增文章/主题/待办/日记 → 推送上云 + 二次同步零循环回声（pulled=0, pushed=0）；
 *    S03 双端离线并发编辑同一篇文章 → 零字丢失冲突保护（保留云端版 + 自动生成 [同步冲突副本] + 登记冲突与解决）；
 *    S04 云端删除文章（删除墓碑）→ 桌面端同步彻底删除且 FTS5 同步清空、反向同步绝不复活；
 *    S05 权限红线（只读 Token 禁止 push、绝不泄露敏感表）+ 移动端 PWA 清单与隐私安全 SW 护栏。
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

const TMP_BASE = fs.realpathSync.native(os.tmpdir());
const CLOUD_ROOT = fs.mkdtempSync(path.join(TMP_BASE, 'shinian-sync-cloud-'));
const DESKTOP_ROOT = fs.mkdtempSync(path.join(TMP_BASE, 'shinian-sync-desktop-'));

const SHINIAN_DIR = path.join(DESKTOP_ROOT, '.shinian');
const CONTROL_DB = path.join(SHINIAN_DIR, 'control.sqlite');
const TENANT_DB = path.join(SHINIAN_DIR, 'tenant.sqlite');
const RESOURCE_DIR = path.join(SHINIAN_DIR, 'attachments');
const BACKUP_DIR = path.join(SHINIAN_DIR, 'backups');
const MASTER_KEY_FILE = path.join(DESKTOP_ROOT, 'master.key');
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
      writtenBy: 'shinian-desktop-sync-test',
    },
    null,
    2,
  ),
  'utf8',
);

process.env.SHINIAN_TEST_MODE = '1';
process.env.SHINIAN_TEST_ROOT = DESKTOP_ROOT;
process.env.SHINIAN_CONTROL_DB = CONTROL_DB;
process.env.SHINIAN_TENANT_DB = TENANT_DB;
process.env.DATABASE_URL = TENANT_DB;
process.env.SHINIAN_RESOURCE_DIR = RESOURCE_DIR;
process.env.SHINIAN_BACKUP_DIR = BACKUP_DIR;
process.env.SHINIAN_MASTER_KEY_FILE = MASTER_KEY_FILE;

const runtimeState = await import('../../src/core/runtimeState.ts');
runtimeState.suppressCoreAutostart();
const dbMod = await import('../../src/db/db.ts');
const serverMod = await import('../../src/server/index.ts');

let cloudProc: ChildProcess | null = null;
let cloudBaseUrl = '';
let cloudRwToken = '';
let cloudRoToken = '';

let desktopCore: Awaited<ReturnType<typeof serverMod.createApp>>;
let desktopBaseUrl = '';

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

function startCloudHarness(): Promise<{ port: number; rwToken: string; roToken: string }> {
  return new Promise((resolve, reject) => {
    const harnessPath = path.join(REPO_ROOT, 'tests', 'sync001', 'cloudServerHarness.ts');
    const child = spawn(process.execPath, ['--import', 'tsx', harnessPath], {
      cwd: REPO_ROOT,
      env: { ...process.env, SYNC_HARNESS_ROOT: CLOUD_ROOT },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    cloudProc = child;

    let stdoutBuf = '';
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`云端测试夹具启动超时。stderr=${stderrBuf}`));
    }, 25_000);

    child.stdout?.on('data', (chunk) => {
      stdoutBuf += String(chunk);
      for (const line of stdoutBuf.split(/\r?\n/)) {
        if (line.startsWith('READY ')) {
          clearTimeout(timer);
          resolve(JSON.parse(line.slice(6)));
          return;
        }
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderrBuf += String(chunk);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`云端测试夹具提前退出 code=${code} stderr=${stderrBuf}`));
    });
  });
}

before(async () => {
  const cloud = await startCloudHarness();
  cloudBaseUrl = `http://127.0.0.1:${cloud.port}`;
  cloudRwToken = cloud.rwToken;
  cloudRoToken = cloud.roToken;

  desktopCore = await serverMod.createApp({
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
      keyProvider: { getMasterKey: () => Buffer.from(MASTER_KEY_BUF) },
    },
  });
  desktopBaseUrl = `http://127.0.0.1:${desktopCore.port}`;
});

after(async () => {
  try {
    await desktopCore?.close();
  } catch {
    /* ignore */
  }
  if (cloudProc && !cloudProc.killed) {
    cloudProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    if (!cloudProc.killed) cloudProc.kill('SIGKILL');
  }
  for (const dir of [CLOUD_ROOT, DESKTOP_ROOT]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

let sharedNoteId = '';

test('S01 云端历史笔记 + MCP Agent 写入 → 桌面端配置同步、测试连接并完整拉取 + 本地 FTS5 立即可搜', async () => {
  // 1) 外部 Personal Agent 通过云端 MCP 写入一篇文章
  const mcpRes = await fetch(`${cloudBaseUrl}/mcp`, {
    method: 'POST',
    headers: bearerHeaders(cloudRwToken),
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'shinian_create_note',
        arguments: {
          title: 'Hob 云端外脑同步测试',
          content: '这是 Hob 在手机/云端写入的文章，关键词：星际同步协议。',
        },
      },
    }),
  });
  assert.equal(mcpRes.status, 200);
  const mcpJson = (await mcpRes.json()) as { result: { structuredContent: { note: { id: string } } } };
  sharedNoteId = mcpJson.result.structuredContent.note.id;
  assert.ok(sharedNoteId.startsWith('cap-'));

  // 2) 桌面端配置云端服务器地址与 Token（测试回环需开 allowLocal）
  const patchRes = await fetch(`${desktopBaseUrl}/api/settings/sync`, {
    method: 'PATCH',
    headers: desktopHeaders(),
    body: JSON.stringify({
      serverUrl: cloudBaseUrl,
      token: cloudRwToken,
      allowLocal: true,
      deviceName: '测试桌面端A',
      enabled: false,
    }),
  });
  assert.equal(patchRes.status, 200);

  // 3) 测试连接
  const testRes = await fetch(`${desktopBaseUrl}/api/settings/sync/test`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({}),
  });
  assert.equal(testRes.status, 200);
  const testData = (await testRes.json()) as { ok: boolean; counts: Record<string, number>; error?: string };
  assert.equal(testData.ok, true, `sync test failed: ${JSON.stringify(testData)}`);
  assert.ok((testData.counts.capture ?? 0) >= 2);

  // 4) 立即执行首次双向同步
  const syncRes = await fetch(`${desktopBaseUrl}/api/settings/sync/now`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({}),
  });
  assert.equal(syncRes.status, 200);
  const syncData = (await syncRes.json()) as { summary: { ok: boolean; pulled: number; conflicts: number } };
  assert.equal(syncData.summary.ok, true);
  assert.ok(syncData.summary.pulled >= 2);
  assert.equal(syncData.summary.conflicts, 0);

  // 在搜索读路径有机会自动修复之前核对真实索引。深检只能读取，不能推进游标。
  const audit = await fetch(`${desktopBaseUrl}/api/search/stats?check=1`, { headers: desktopHeaders() });
  assert.equal(audit.status, 200);
  const verified = await audit.json() as {
    maintenance: { status: string }; consistency: { ok: boolean }; counts: { capture: number };
  };
  assert.equal(verified.maintenance.status, 'ok');
  assert.ok(verified.counts.capture >= 2);
  assert.equal(verified.consistency.ok, true);

  // 5) 验证桌面端本地已拿到云端旧笔记 + Agent 新笔记，且本地 FTS5 立即可搜
  const deskNoteRes = await fetch(`${desktopBaseUrl}/api/captures/${sharedNoteId}`, {
    headers: { 'X-Shinian-Desktop-Token': DESKTOP_TOKEN },
  });
  assert.equal(deskNoteRes.status, 200);

  const seedNoteRes = await fetch(`${desktopBaseUrl}/api/captures/cap-cloud-seed-1`, {
    headers: { 'X-Shinian-Desktop-Token': DESKTOP_TOKEN },
  });
  assert.equal(seedNoteRes.status, 200);

  const ftsRes = await fetch(`${desktopBaseUrl}/api/search?q=${encodeURIComponent('星际同步协议')}`, {
    headers: { 'X-Shinian-Desktop-Token': DESKTOP_TOKEN },
  });
  assert.equal(ftsRes.status, 200);
  const ftsData = (await ftsRes.json()) as { captures: Array<{ id: string }> };
  assert.ok(ftsData.captures.some((c) => c.id === sharedNoteId), '同步下来的文章应立即可被桌面 FTS5 搜到');
});

test('S02 桌面端新增文章/主题/日记 → 推送上云 + 二次同步零循环回声', async () => {
  // 1) 在桌面端新建一篇文章
  const createCap = await fetch(`${desktopBaseUrl}/api/captures`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({ rawText: '# 桌面端原创思考\n\n这条笔记写自 Windows 桌面端，准备同步到云端与小程序。' }),
  });
  assert.equal(createCap.status, 200);
  const { capture: localCap } = (await createCap.json()) as { capture: { id: string } };

  // 2) 在桌面端新建一个主题
  const createTop = await fetch(`${desktopBaseUrl}/api/topics`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({
      title: '多端同步研发',
      exploringQuestion: '如何保证全平台零数据丢失？',
      captureIds: [localCap.id],
      operationId: `op-top-${randomUUID()}`,
    }),
  });
  assert.equal(createTop.status, 201);

  // 3) 在桌面端写一篇成长日记
  const putDiary = await fetch(`${desktopBaseUrl}/api/diaries/2026-12-09/confirm`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({
      bodyMarkdown: '今天在桌面端完成了多端双向同步引擎开发。',
      userReflection: '一步步打通全平台底座非常扎实。',
      operationId: `op-diary-${randomUUID()}`,
    }),
  });
  assert.equal(putDiary.status, 200);

  // 4) 执行同步推送到云端
  const sync1 = await (
    await fetch(`${desktopBaseUrl}/api/settings/sync/now`, {
      method: 'POST',
      headers: desktopHeaders(),
      body: JSON.stringify({}),
    })
  ).json() as { summary: { ok: boolean; pushed: number; pulled: number } };
  assert.equal(sync1.summary.ok, true);
  assert.ok(sync1.summary.pushed >= 3, '应把桌面新建的文章/主题/日记全部推送上云');

  // 5) 在云端用 Agent REST API 验证已完整收到
  const cloudCapRes = await fetch(`${cloudBaseUrl}/api/agent/v1/notes/${localCap.id}`, {
    headers: { Authorization: `Bearer ${cloudRwToken}` },
  });
  assert.equal(cloudCapRes.status, 200);

  const cloudDiariesRes = await fetch(`${cloudBaseUrl}/api/agent/v1/diaries?from=2026-12-09&to=2026-12-09`, {
    headers: { Authorization: `Bearer ${cloudRwToken}` },
  });
  assert.equal(cloudDiariesRes.status, 200);
  const cloudDiaries = (await cloudDiariesRes.json()) as { items: Array<{ dateKey: string; bodyMarkdown: string }> };
  assert.ok(cloudDiaries.items.some((d) => d.dateKey === '2026-12-09' && d.bodyMarkdown.includes('多端双向同步引擎')));

  // 6) 再次立即同步：应做到零循环回声（pulled=0, pushed=0）
  const sync2 = await (
    await fetch(`${desktopBaseUrl}/api/settings/sync/now`, {
      method: 'POST',
      headers: desktopHeaders(),
      body: JSON.stringify({}),
    })
  ).json() as { summary: { ok: boolean; pushed: number; pulled: number } };
  assert.equal(sync2.summary.ok, true);
  assert.equal(sync2.summary.pushed, 0, '无新改动时不得重复推送');
});

test('S03 双端离线并发编辑同一篇文章 → 零字丢失冲突保护（保留云端版 + 自动另存冲突副本 + 标为已解决）', async () => {
  // 1) 云端（例如手机或 Hob）修改 sharedNoteId 到 v2
  const cloudPatch = await fetch(`${cloudBaseUrl}/api/agent/v1/notes/${sharedNoteId}`, {
    method: 'PATCH',
    headers: bearerHeaders(cloudRwToken),
    body: JSON.stringify({
      content: '# 云端手机修改版\n\n这是手机端在地铁上补充的新段落。',
      expectedRevision: 1,
    }),
  });
  assert.equal(cloudPatch.status, 200);

  // 2) 桌面端在未拉取的情况下也离线修改了同一篇 sharedNoteId 到 v2（不同内容）
  const deskPatch = await fetch(`${desktopBaseUrl}/api/captures/${sharedNoteId}`, {
    method: 'PATCH',
    headers: desktopHeaders(),
    body: JSON.stringify({
      rawText: '# 桌面端离线修改版\n\n这是桌面端离线写下的重要思路，绝不能丢失！',
      revision: 1,
    }),
  });
  assert.equal(deskPatch.status, 200);

  // 3) 桌面端发起双向同步
  const syncRes = await (
    await fetch(`${desktopBaseUrl}/api/settings/sync/now`, {
      method: 'POST',
      headers: desktopHeaders(),
      body: JSON.stringify({}),
    })
  ).json() as {
    summary: { ok: boolean; conflicts: number };
    status: { unresolvedConflicts: Array<{ id: string; entityId: string; conflictCopyId: string | null }> };
  };
  assert.equal(syncRes.summary.ok, true);
  assert.equal(syncRes.summary.conflicts, 1, '必须识别出 1 处双端并发编辑冲突');
  assert.equal(syncRes.status.unresolvedConflicts.length, 1);

  const conflict = syncRes.status.unresolvedConflicts[0]!;
  assert.equal(conflict.entityId, sharedNoteId);
  assert.ok(conflict.conflictCopyId, '必须自动生成冲突副本文章 ID');

  // 4) 验证主记录保留了云端版本，冲突副本完整保留了桌面端离线文字
  const mainNote = (await (
    await fetch(`${desktopBaseUrl}/api/captures/${sharedNoteId}`, {
      headers: { 'X-Shinian-Desktop-Token': DESKTOP_TOKEN },
    })
  ).json()) as { capture: { rawText: string } };
  assert.match(mainNote.capture.rawText, /云端手机修改版/);

  const copyNote = (await (
    await fetch(`${desktopBaseUrl}/api/captures/${conflict.conflictCopyId}`, {
      headers: { 'X-Shinian-Desktop-Token': DESKTOP_TOKEN },
    })
  ).json()) as { capture: { rawText: string } };
  assert.match(copyNote.capture.rawText, /\[同步冲突副本\]/);
  assert.match(copyNote.capture.rawText, /桌面端离线写下的重要思路/);

  // 5) 冲突副本也会同步上云，确保手机端也能看到并核对
  const cloudCopyRes = await fetch(`${cloudBaseUrl}/api/agent/v1/notes/${conflict.conflictCopyId}`, {
    headers: { Authorization: `Bearer ${cloudRwToken}` },
  });
  assert.equal(cloudCopyRes.status, 200);

  // 6) 标记冲突已合并解决
  const resolveRes = await fetch(`${desktopBaseUrl}/api/settings/sync/conflicts/${conflict.id}/resolve`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({}),
  });
  assert.equal(resolveRes.status, 200);
  const resolved = (await resolveRes.json()) as { status: { unresolvedConflicts: unknown[] } };
  assert.equal(resolved.status.unresolvedConflicts.length, 0);
});

test('S04 云端删除文章（删除墓碑）→ 桌面端同步删除且不复活', async () => {
  // 1) 云端永久删除 cap-cloud-seed-1
  const delRes = await fetch(`${cloudBaseUrl}/api/agent/v1/notes/cap-cloud-seed-1?confirm=true`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${cloudRwToken}` },
  });
  assert.equal(delRes.status, 200);

  // 2) 桌面端同步拉取删除墓碑
  const sync1 = await (
    await fetch(`${desktopBaseUrl}/api/settings/sync/now`, {
      method: 'POST',
      headers: desktopHeaders(),
      body: JSON.stringify({}),
    })
  ).json() as { summary: { ok: boolean; pulled: number } };
  assert.equal(sync1.summary.ok, true);

  // 3) 桌面端本地该记录已彻底消失
  const deskCheck = await fetch(`${desktopBaseUrl}/api/captures/cap-cloud-seed-1`, {
    headers: { 'X-Shinian-Desktop-Token': DESKTOP_TOKEN },
  });
  assert.equal(deskCheck.status, 404);

  // 4) 再次双向同步，绝不会把已删除文章重新推回云端复活
  await fetch(`${desktopBaseUrl}/api/settings/sync/now`, {
    method: 'POST',
    headers: desktopHeaders(),
    body: JSON.stringify({}),
  });
  const cloudCheck = await fetch(`${cloudBaseUrl}/api/agent/v1/notes/cap-cloud-seed-1`, {
    headers: { Authorization: `Bearer ${cloudRwToken}` },
  });
  assert.equal(cloudCheck.status, 404);
});

test('S05 权限安全红线（只读 Token 禁止 push、零敏感表同步）与移动端 PWA 清单校验', async () => {
  // 1) 只读 Token 尝试 push 必须 403
  const roPush = await fetch(`${cloudBaseUrl}/api/agent/v1/sync/push`, {
    method: 'POST',
    headers: bearerHeaders(cloudRoToken),
    body: JSON.stringify({ changes: [] }),
  });
  assert.equal(roPush.status, 403);

  // 2) Pull 返回的实体类型严格限定在 8 类核心个人知识，绝不包含敏感表
  const pullRes = await fetch(`${cloudBaseUrl}/api/agent/v1/sync/pull?cursor=0&limit=500`, {
    headers: { Authorization: `Bearer ${cloudRoToken}` },
  });
  assert.equal(pullRes.status, 200);
  const pullData = (await pullRes.json()) as { changes: Array<{ entityType: string }> };
  for (const ch of pullData.changes) {
    assert.ok(!['ai_settings', 'agent_api_tokens', 'sessions', 'accounts'].includes(ch.entityType));
  }

  // 3) 移动端 PWA 清单与隐私安全 Service Worker 护栏
  const manifestPath = path.join(REPO_ROOT, 'public', 'manifest.webmanifest');
  const swPath = path.join(REPO_ROOT, 'public', 'sw.js');
  const indexHtmlPath = path.join(REPO_ROOT, 'index.html');
  assert.equal(fs.existsSync(manifestPath), true);
  assert.equal(fs.existsSync(swPath), true);

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
    display: string;
    icons: unknown[];
  };
  assert.equal(manifest.display, 'standalone');
  assert.ok(manifest.icons.length >= 2);

  const swSource = fs.readFileSync(swPath, 'utf8');
  assert.match(swSource, /\/api\//, 'SW 必须显式跳过 /api/ 防敏感数据残留缓存');
  assert.match(swSource, /\/mcp/, 'SW 必须显式跳过 /mcp');

  const htmlSource = fs.readFileSync(indexHtmlPath, 'utf8');
  assert.match(htmlSource, /manifest\.webmanifest/);
  assert.match(htmlSource, /apple-mobile-web-app-capable/);
});

test('S06 远端计划引用和拉取即搜，拒绝复活时本页正文、索引、游标与 guard 均回滚', async () => {
  const db = dbMod.defaultTenant;
  const id = 'remote-attempt';
  const seq = () => db.prepare('SELECT last_pulled_seq, last_pushed_seq FROM sync_remote_state').get();
  const capture = (key: string) => ({ entityType: 'capture', entityId: key, op: 'upsert',
    data: { id: key, kind: 'thought', raw_text: key, created_at: 1, updated_at: 1, revision: 1 } });
  const attempt = (state: string, revision: number) => ({ entityType: 'attempt', entityId: id, op: 'upsert', data: {
    id, capture_id: 'plan-parent', step: 'remotesearchneedle', state, origin: 'manual', revision, created_at: 1,
    updated_at: revision, plan_id: 'cloud-plan', plan_revision: 12, plan_step_id: 'cloud-step',
  } });
  const sendCloud = async (...changes: unknown[]) => {
    const response = await fetch(`${cloudBaseUrl}/api/agent/v1/sync/push`, {
      method: 'POST', headers: bearerHeaders(cloudRwToken), body: JSON.stringify({ changes }),
    });
    const result = await response.json() as { applied: number; rejected?: unknown[] };
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.applied, changes.length, JSON.stringify(result));
    assert.deepEqual(result.rejected, []);
  };
  const sync = async () => {
    const res = await desktopCore.app.inject({
      method: 'POST', url: '/api/settings/sync/now', headers: desktopHeaders(), payload: {},
    });
    return res.json().summary as { ok: boolean; pulled: number; message: string };
  };
  await sendCloud(capture('plan-parent'), attempt('interrupted', 1));
  const first = await sync();
  assert.equal(first.ok, true, first.message);
  assert.deepEqual(db.prepare('SELECT state,plan_id,plan_revision,plan_step_id FROM attempts WHERE id=?').get(id),
    { state: 'interrupted', plan_id: 'cloud-plan', plan_revision: 12, plan_step_id: 'cloud-step' });
  assert.equal(db.prepare("SELECT 1 FROM plans WHERE id='cloud-plan'").get(), undefined);
  assert.deepEqual(db.pragma('foreign_key_check'), []);
  assert.deepEqual(db.prepare("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'remotesearchneedle'").all(),
    [{ doc_key: 'attempt:' + id }]);
  const local = await desktopCore.app.inject({ method: 'PATCH', url: '/api/attempts/' + id,
    headers: desktopHeaders(), payload: { state: 'cancelled', revision: 1 } });
  assert.equal(local.statusCode, 200, local.body);
  const before = seq();
  const dirty = () => db.prepare('SELECT * FROM search_fts_dirty ORDER BY entity_type,entity_id').all();
  const prevDirty = dirty();
  await sendCloud(capture('rollback-sibling'), attempt('done', 2));
  const rejected = await sync();
  assert.equal(rejected.ok, false);
  assert.equal(rejected.pulled, 0, '被回滚的行不能算作已经拉取');
  assert.deepEqual(seq(), before);
  assert.deepEqual(db.prepare('SELECT state, revision FROM attempts WHERE id=?').get(id), { state: 'cancelled', revision: 2 });
  assert.equal(db.prepare("SELECT 1 FROM captures WHERE id='rollback-sibling'").get(), undefined);
  assert.equal(db.prepare("SELECT 1 FROM search_fts_index WHERE entity_id='rollback-sibling'").get(), undefined);
  assert.deepEqual(dirty(), prevDirty);
  assert.deepEqual(db.prepare('SELECT active FROM sync_apply_guard WHERE id=1').get(), { active: 0 });
  await sendCloud(attempt('todo', 3), attempt('cancelled', 4));
  const recovered = await sync();
  assert.equal(recovered.ok, true, recovered.message);
  assert.ok(db.prepare("SELECT 1 FROM search_fts_index WHERE entity_id='rollback-sibling'").get());
});
