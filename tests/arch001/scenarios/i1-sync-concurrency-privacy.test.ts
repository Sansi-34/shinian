/**
 * SHINIAN-ARCH-001I.1 · 真实并发、双端删除、同步中编辑、响应丢失重试与隐私删除语义回归（Part 2：I1-06 ~ I1-12）。
 *
 * 覆盖：
 *   I1-06  真实并发（Pull 阶段同 revision 不同内容：备注并发与撤销勾选并发）
 *   I1-07  真实并发（Push 阶段窗口竞态同 revision 不同内容）
 *   I1-08  远端删除（非脏正常删不复活；本地未推修改与父删级联子实践均保全副本）
 *   I1-09  本地删除（不追平遇自己回声不复活无副本；Pull/Push 遇远端并发更新保留远端新版且不复活旧正文）
 *   I1-10  同步进行中新编辑（Pull 途中新编辑、Push 途中新编辑成功与冲突路径）
 *   I1-11  推送后响应丢失与重试（直接重试、丢失后新编辑再重试、丢失期间远端真并发）
 *   I1-12  隐私删除语义（双向：本地 0032 清洗遇远端旧草稿 Pull + 远端 0032 清洗遇旧设备 Push 均绝不复活已清洗正文）
 */

import { NOW, closeHarness, diaryRow, testRoot } from '../_harness.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import Database from 'better-sqlite3';

const dbMod = await import('../../../src/db/db.ts');
const syncMod = await import('../../../src/server/syncEngineService.ts');
const attemptWrites = await import('../../../src/db/attemptWrites.ts');
const ftsMod = await import('../../../src/server/ftsSearchService.ts');

const activeServers = new Set<http.Server>();

after(async () => {
  for (const srv of [...activeServers]) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    activeServers.delete(srv);
  }
  closeHarness();
});

const TOKEN = 'shn_synthetic_arch001i1_echo_part2_token';

interface SyncServerHooks {
  afterPull?: (cursor: number) => void;
  beforePush?: (changes: Parameters<typeof syncMod.applyClientPush>[0]) => void;
  afterPushBeforeResponse?: (result: ReturnType<typeof syncMod.applyClientPush>) => 'drop-response' | void;
}

async function startDualTenantServer(
  tenantB: Database.Database,
  hooks: SyncServerHooks = {},
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'unauthorized' }));
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/api/agent/v1/sync/pull') {
      const cursor = Number(url.searchParams.get('cursor') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '200');
      const result = dbMod.runWithTenant(tenantB, () => syncMod.pullSyncChanges(cursor, limit));
      hooks.afterPull?.(cursor);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/agent/v1/sync/push') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            changes: Parameters<typeof syncMod.applyClientPush>[0];
          };
          hooks.beforePush?.(body.changes ?? []);
          const result = dbMod.runWithTenant(tenantB, () => syncMod.applyClientPush(body.changes ?? []));
          if (hooks.afterPushBeforeResponse?.(result) === 'drop-response') {
            req.socket.destroy();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(result));
        } catch (err) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  activeServers.add(server);
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function closeServer(server: http.Server): Promise<void> {
  activeServers.delete(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

type AttemptSnap = { id: string; state: string; revision: number; result_text: string | null; step: string };

function readAttempt(conn: Database.Database, id: string): AttemptSnap | null {
  const row = conn
    .prepare('SELECT id, state, revision, result_text, step FROM attempts WHERE id = ?')
    .get(id) as AttemptSnap | undefined;
  return row ?? null;
}

function setupClientAndSeedAttempt(
  tenantA: Database.Database,
  baseUrl: string,
  opts: { capId?: string; attId?: string; state?: 'todo' | 'in_progress' | 'done'; resultText?: string | null } = {},
) {
  const capId = opts.capId ?? 'cap-1';
  const attId = opts.attId ?? 'att-1';
  dbMod.runWithTenant(tenantA, () => {
    syncMod.updateSyncRemoteConfig({
      enabled: true,
      serverUrl: baseUrl,
      token: TOKEN,
      allowLocal: true,
      deviceName: 'Device-A',
      resetCursors: true,
    });
    tenantA
      .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
      .run(capId, '同步测试母念头', 'thought', NOW, NOW);
    attemptWrites.insertAttempt({
      id: attId,
      captureId: capId,
      step: '验证同步实践记录',
      state: opts.state ?? 'done',
      resultText: opts.resultText ?? null,
      origin: 'manual',
      revision: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });
  });
}

test('I1-06 真实并发（Pull 阶段同 revision 不同内容）：双端同改到 v2（含备注并发与撤销勾选并发）必须保全两端并登记冲突', async () => {
  for (const mode of ['note-vs-note', 'uncheck-vs-note'] as const) {
    const tenantA = dbMod.openTenant(path.join(testRoot, `i1-06-${mode}-a.sqlite`));
    const tenantB = dbMod.openTenant(path.join(testRoot, `i1-06-${mode}-b.sqlite`));
    const { server, baseUrl } = await startDualTenantServer(tenantB);

    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '共同基线 v1' });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      const localState = mode === 'uncheck-vs-note' ? 'todo' : 'done';
      const localNote = mode === 'uncheck-vs-note' ? 'A端撤销勾选待复盘' : 'A端并发修改结论';
      dbMod.runWithTenant(tenantA, () => {
        assert.equal(attemptWrites.updateAttempt('att-1', 1, localState, NOW + 1000, { resultText: localNote }).changes, 1);
      });
      dbMod.runWithTenant(tenantB, () => {
        assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 2000, { resultText: 'B端并发修改结论' }).changes, 1);
      });

      const syncRes = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(syncRes.ok, true, syncRes.message);
      assert.equal(syncRes.conflicts, 1, `${mode}: 同 revision 不同内容必须检出 1 处真实并发冲突`);

      const conflicts = dbMod.runWithTenant(tenantA, () => syncMod.listSyncConflicts(true));
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0]!.entityType, 'attempt');
      assert.equal(conflicts[0]!.entityId, 'att-1');
      assert.ok(conflicts[0]!.conflictCopyId);

      assert.equal(readAttempt(tenantA, 'att-1')?.result_text, 'B端并发修改结论');
      assert.equal(readAttempt(tenantB, 'att-1')?.result_text, 'B端并发修改结论');
      const copyA = tenantA
        .prepare('SELECT raw_text FROM captures WHERE id = ?')
        .get(conflicts[0]!.conflictCopyId!) as { raw_text: string } | undefined;
      assert.ok(copyA?.raw_text.includes(localNote));
      const copyB = tenantB
        .prepare('SELECT raw_text FROM captures WHERE id = ?')
        .get(conflicts[0]!.conflictCopyId!) as { raw_text: string } | undefined;
      assert.ok(copyB?.raw_text.includes(localNote));
    } finally {
      await closeServer(server);
    }
  }
});

test('I1-07 真实并发（Push 阶段同 revision 不同内容）：Pull 与 Push 间隙云端并发改到 v2 绝不被推送静默覆盖', async () => {
  const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-07-a.sqlite'));
  const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-07-b.sqlite'));
  let injectRemoteEditOnNextPush = false;
  const { server, baseUrl } = await startDualTenantServer(tenantB, {
    beforePush: () => {
      if (!injectRemoteEditOnNextPush) return;
      injectRemoteEditOnNextPush = false;
      dbMod.runWithTenant(tenantB, () => {
        assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 1500, { resultText: '云端间隙并发修改v2' }).changes, 1);
      });
    },
  });

  try {
    setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '共同基线 v1' });
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

    dbMod.runWithTenant(tenantA, () => {
      assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 2000, { resultText: '本地并发修改v2' }).changes, 1);
    });
    injectRemoteEditOnNextPush = true;

    const syncRes = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(syncRes.ok, true, syncRes.message);
    assert.equal(syncRes.conflicts, 1, 'Push 间隙同 revision 并发必须由服务端检出冲突而非静默覆盖');

    assert.equal(readAttempt(tenantB, 'att-1')?.result_text, '云端间隙并发修改v2');
    assert.equal(readAttempt(tenantA, 'att-1')?.result_text, '云端间隙并发修改v2');

    const conflicts = dbMod.runWithTenant(tenantA, () => syncMod.listSyncConflicts(true));
    assert.equal(conflicts.length, 1);
    assert.ok(conflicts[0]!.conflictCopyId);
    const copyA = tenantA
      .prepare('SELECT raw_text FROM captures WHERE id = ?')
      .get(conflicts[0]!.conflictCopyId!) as { raw_text: string } | undefined;
    assert.ok(copyA?.raw_text.includes('本地并发修改v2'));
  } finally {
    await closeServer(server);
  }
});

test('I1-08 远端删除：非脏正常删不复活；本地有未推编辑（含父删级联子实践）必须保全本地未推内容', async () => {
  const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-08-a.sqlite'));
  const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-08-b.sqlite'));
  const { server, baseUrl } = await startDualTenantServer(tenantB);

  try {
    setupClientAndSeedAttempt(tenantA, baseUrl, { capId: 'cap-clean', attId: 'att-clean', state: 'done', resultText: '干净记录' });
    dbMod.runWithTenant(tenantA, () => {
      tenantA
        .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
        .run('cap-parent', '会被远端删除的父念头', 'thought', NOW, NOW);
      attemptWrites.insertAttempt({
        id: 'att-dirty-direct',
        captureId: 'cap-clean',
        step: '直接被远端删除的脏实践',
        state: 'done',
        resultText: '初始值',
        origin: 'manual',
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW,
      });
      attemptWrites.insertAttempt({
        id: 'att-dirty-cascade',
        captureId: 'cap-parent',
        step: '随父念头级联删除的脏实践',
        state: 'done',
        resultText: '初始子实践',
        origin: 'manual',
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW,
      });
    });

    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

    dbMod.runWithTenant(tenantA, () => {
      assert.equal(attemptWrites.updateAttempt('att-dirty-direct', 1, 'done', NOW + 1000, { resultText: '绝不能丢的直接修改备注' }).changes, 1);
      assert.equal(attemptWrites.updateAttempt('att-dirty-cascade', 1, 'done', NOW + 1000, { resultText: '绝不能丢的子实践备注' }).changes, 1);
    });

    dbMod.runWithTenant(tenantB, () => {
      tenantB.prepare('DELETE FROM attempts WHERE id = ?').run('att-clean');
      tenantB.prepare('DELETE FROM attempts WHERE id = ?').run('att-dirty-direct');
      tenantB.prepare('DELETE FROM captures WHERE id = ?').run('cap-parent');
    });

    const syncRes = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(syncRes.ok, true, syncRes.message);
    assert.equal(syncRes.conflicts, 2, '仅 2 条含本地未推修改的实践应产生删除冲突副本，非脏记录不得建副本');

    assert.equal(readAttempt(tenantA, 'att-clean'), null);
    assert.equal(readAttempt(tenantA, 'att-dirty-direct'), null);
    assert.equal(readAttempt(tenantA, 'att-dirty-cascade'), null);

    const conflicts = dbMod.runWithTenant(tenantA, () => syncMod.listSyncConflicts(true));
    assert.deepEqual(new Set(conflicts.map((c) => c.entityId)), new Set(['att-dirty-direct', 'att-dirty-cascade']));
    const copyTexts = conflicts.map((c) => {
      assert.ok(c.conflictCopyId);
      return (tenantA.prepare('SELECT raw_text FROM captures WHERE id = ?').get(c.conflictCopyId) as { raw_text: string }).raw_text;
    });
    assert.ok(copyTexts.some((t) => t.includes('绝不能丢的直接修改备注')));
    assert.ok(copyTexts.some((t) => t.includes('绝不能丢的子实践备注')));
    assert.equal(copyTexts.some((t) => t.includes('干净记录')), false);

    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    assert.equal(readAttempt(tenantB, 'att-clean'), null);
    assert.equal(readAttempt(tenantB, 'att-dirty-direct'), null);
    assert.equal(readAttempt(tenantB, 'att-dirty-cascade'), null);
  } finally {
    await closeServer(server);
  }
});

test('I1-09 本地删除：不追平遇回声不复活无副本；Pull 与 Push 间隙遇远端并发新版均保留远端且不复活旧正文', async () => {
  // 9a: 不追平本地删除遇自己回声
  {
    const pathA = path.join(testRoot, 'i1-09a-a.sqlite');
    const tenantA = dbMod.openTenant(pathA);
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-09a-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '敏感待删实践文字' });
      const sync1 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(sync1.ok, true);
      assert.equal(sync1.lastPulledSeq, 0);

      dbMod.runWithTenant(tenantA, () => {
        tenantA.prepare('DELETE FROM attempts WHERE id = ?').run('att-1');
      });

      const sync2 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(sync2.ok, true, sync2.message);
      assert.equal(sync2.conflicts, 0);
      assert.equal(readAttempt(tenantA, 'att-1'), null);
      assert.equal(readAttempt(tenantB, 'att-1'), null);

      const allCapsA = tenantA.prepare('SELECT raw_text FROM captures').all() as Array<{ raw_text: string }>;
      assert.equal(allCapsA.some((c) => c.raw_text.includes('敏感待删实践文字')), false);

      const reopened = new Database(pathA);
      reopened.pragma('foreign_keys = ON');
      try {
        const sync3 = await dbMod.runWithTenant(reopened, () => syncMod.runSyncNow());
        assert.equal(sync3.ok, true);
        assert.equal(readAttempt(reopened, 'att-1'), null);
        assert.equal(readAttempt(tenantB, 'att-1'), null);
      } finally {
        reopened.close();
      }
    } finally {
      await closeServer(server);
    }
  }

  // 9b: 本地删除 vs Pull 阶段远端真实并发更新
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-09b-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-09b-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '旧敏感内容v1' });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      dbMod.runWithTenant(tenantA, () => {
        tenantA.prepare('DELETE FROM attempts WHERE id = ?').run('att-1');
      });
      dbMod.runWithTenant(tenantB, () => {
        assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 2000, { resultText: '远端并发新内容v2' }).changes, 1);
      });

      const syncRes = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(syncRes.ok, true, syncRes.message);
      assert.equal(syncRes.conflicts, 1);
      assert.equal(readAttempt(tenantA, 'att-1')?.result_text, '远端并发新内容v2');
      assert.equal(readAttempt(tenantB, 'att-1')?.result_text, '远端并发新内容v2');
      const conflicts = dbMod.runWithTenant(tenantA, () => syncMod.listSyncConflicts(true));
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0]!.conflictCopyId, null, '本地已删旧内容不得以冲突副本复活');
    } finally {
      await closeServer(server);
    }
  }

  // 9c: 本地删除 vs Push 间隙远端真实并发更新
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-09c-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-09c-b.sqlite'));
    let mutateRemoteBeforeDeletePush = false;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      beforePush: () => {
        if (!mutateRemoteBeforeDeletePush) return;
        mutateRemoteBeforeDeletePush = false;
        dbMod.runWithTenant(tenantB, () => {
          assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 2000, { resultText: '云端间隙新内容v2' }).changes, 1);
        });
      },
    });
    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '旧敏感内容v1' });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      dbMod.runWithTenant(tenantA, () => {
        tenantA.prepare('DELETE FROM attempts WHERE id = ?').run('att-1');
      });
      mutateRemoteBeforeDeletePush = true;

      const syncRes = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(syncRes.ok, true, syncRes.message);
      assert.equal(syncRes.conflicts, 1);
      assert.equal(readAttempt(tenantB, 'att-1')?.result_text, '云端间隙新内容v2');
      assert.equal(readAttempt(tenantA, 'att-1')?.result_text, '云端间隙新内容v2');
      const conflicts = dbMod.runWithTenant(tenantA, () => syncMod.listSyncConflicts(true));
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0]!.conflictCopyId, null);
    } finally {
      await closeServer(server);
    }
  }
});

test('I1-10 同步进行中新编辑：Pull 途中新编辑与 Push 途中新编辑（成功与冲突路径）均零丢失', async () => {
  // 10a: Pull HTTP 在途期间本地新增备注编辑
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-10a-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-10a-b.sqlite'));
    let editDuringPull = false;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      afterPull: () => {
        if (!editDuringPull) return;
        editDuringPull = false;
        dbMod.runWithTenant(tenantA, () => {
          assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 1000, { resultText: 'Pull途中实时写入备注' }).changes, 1);
        });
      },
    });
    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: null });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      editDuringPull = true;

      const sync2 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(sync2.ok, true, sync2.message);
      assert.equal(sync2.conflicts, 0);
      assert.equal(readAttempt(tenantA, 'att-1')?.result_text, 'Pull途中实时写入备注');
      assert.equal(readAttempt(tenantB, 'att-1')?.result_text, 'Pull途中实时写入备注');
    } finally {
      await closeServer(server);
    }
  }

  // 10b: Push HTTP 在途期间本地再次编辑（成功路径）
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-10b-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-10b-b.sqlite'));
    let editDuringPush = false;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      afterPushBeforeResponse: () => {
        if (!editDuringPush) return;
        editDuringPush = false;
        dbMod.runWithTenant(tenantA, () => {
          assert.equal(attemptWrites.updateAttempt('att-1', 2, 'done', NOW + 2000, { resultText: 'Push途中追加的v3备注' }).changes, 1);
        });
      },
    });
    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '基线v1' });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      dbMod.runWithTenant(tenantA, () => {
        assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 1000, { resultText: '待推v2备注' }).changes, 1);
      });
      editDuringPush = true;

      const sync2 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(sync2.ok, true, sync2.message);
      assert.equal(readAttempt(tenantA, 'att-1')?.revision, 3);
      assert.equal(readAttempt(tenantA, 'att-1')?.result_text, 'Push途中追加的v3备注');
      assert.equal(readAttempt(tenantB, 'att-1')?.revision, 2);

      const sync3 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(sync3.ok, true, sync3.message);
      assert.equal(sync3.conflicts, 0);
      assert.equal(readAttempt(tenantA, 'att-1')?.result_text, 'Push途中追加的v3备注');
      assert.equal(readAttempt(tenantB, 'att-1')?.result_text, 'Push途中追加的v3备注');
      assert.equal(readAttempt(tenantB, 'att-1')?.revision, 3);
    } finally {
      await closeServer(server);
    }
  }

  // 10c: Push HTTP 在途期间本地再次编辑（冲突路径：保全最新 v3）
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-10c-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-10c-b.sqlite'));
    let injectConflictAndInFlightEdit = false;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      beforePush: () => {
        if (!injectConflictAndInFlightEdit) return;
        dbMod.runWithTenant(tenantB, () => {
          assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 1500, { resultText: '云端并发v2' }).changes, 1);
        });
      },
      afterPushBeforeResponse: () => {
        if (!injectConflictAndInFlightEdit) return;
        injectConflictAndInFlightEdit = false;
        dbMod.runWithTenant(tenantA, () => {
          assert.equal(attemptWrites.updateAttempt('att-1', 2, 'done', NOW + 2500, { resultText: 'Push冲突途中最新v3文字' }).changes, 1);
        });
      },
    });
    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '基线v1' });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      dbMod.runWithTenant(tenantA, () => {
        assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 1000, { resultText: '旧本地v2' }).changes, 1);
      });
      injectConflictAndInFlightEdit = true;

      const syncRes = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(syncRes.ok, true, syncRes.message);
      assert.equal(syncRes.conflicts, 1);
      assert.equal(readAttempt(tenantA, 'att-1')?.result_text, '云端并发v2');

      const conflicts = dbMod.runWithTenant(tenantA, () => syncMod.listSyncConflicts(true));
      assert.equal(conflicts.length, 1);
      assert.ok(conflicts[0]!.conflictCopyId);
      const copy = tenantA
        .prepare('SELECT raw_text FROM captures WHERE id = ?')
        .get(conflicts[0]!.conflictCopyId!) as { raw_text: string } | undefined;
      assert.ok(copy?.raw_text.includes('Push冲突途中最新v3文字'));
    } finally {
      await closeServer(server);
    }
  }
});

test('I1-11 推送后响应丢失与重试：直接重试零假冲突；丢失后新编辑再重试不丢备注；丢失期间远端真并发保全两端', async () => {
  // 11a: 响应丢失后直接重试
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-11a-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-11a-b.sqlite'));
    let dropOnce = true;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      afterPushBeforeResponse: () => {
        if (!dropOnce) return;
        dropOnce = false;
        return 'drop-response';
      },
    });
    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '首次推送内容' });
      const failed = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(failed.ok, false);
      assert.equal(readAttempt(tenantB, 'att-1')?.result_text, '首次推送内容');
      assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq, 0);

      const retried = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(retried.ok, true, retried.message);
      assert.equal(retried.conflicts, 0);
      assert.equal(readAttempt(tenantA, 'att-1')?.result_text, '首次推送内容');
      assert.equal(readAttempt(tenantB, 'att-1')?.result_text, '首次推送内容');
      assert.ok(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq >= 2);
    } finally {
      await closeServer(server);
    }
  }

  // 11b: 响应丢失后，重试前用户又修改备注到 v2
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-11b-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-11b-b.sqlite'));
    let dropOnce = true;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      afterPushBeforeResponse: () => {
        if (!dropOnce) return;
        dropOnce = false;
        return 'drop-response';
      },
    });
    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '首次推送内容' });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, false);

      dbMod.runWithTenant(tenantA, () => {
        assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 1000, { resultText: '断网后新改的备注v2' }).changes, 1);
      });

      const retried = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(retried.ok, true, retried.message);
      assert.equal(retried.conflicts, 0);
      assert.equal(readAttempt(tenantA, 'att-1')?.result_text, '断网后新改的备注v2');
      assert.equal(readAttempt(tenantB, 'att-1')?.result_text, '断网后新改的备注v2');
      assert.equal(readAttempt(tenantB, 'att-1')?.revision, 2);
    } finally {
      await closeServer(server);
    }
  }

  // 11c: 响应丢失期间远端被另一设备并发改写
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-11c-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-11c-b.sqlite'));
    let dropOnce = true;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      afterPushBeforeResponse: () => {
        if (!dropOnce) return;
        dropOnce = false;
        return 'drop-response';
      },
    });
    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '首次推送内容' });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, false);

      dbMod.runWithTenant(tenantB, () => {
        assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 1500, { resultText: '远端另端改写v2' }).changes, 1);
      });
      dbMod.runWithTenant(tenantA, () => {
        assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 2000, { resultText: '本地改写v2' }).changes, 1);
      });

      const retried = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(retried.ok, true, retried.message);
      assert.equal(retried.conflicts, 1);
      assert.equal(readAttempt(tenantA, 'att-1')?.result_text, '远端另端改写v2');
      const conflicts = dbMod.runWithTenant(tenantA, () => syncMod.listSyncConflicts(true));
      assert.equal(conflicts.length, 1);
      const copy = tenantA
        .prepare('SELECT raw_text FROM captures WHERE id = ?')
        .get(conflicts[0]!.conflictCopyId!) as { raw_text: string } | undefined;
      assert.ok(copy?.raw_text.includes('本地改写v2'));
    } finally {
      await closeServer(server);
    }
  }
});

test('I1-12 隐私删除语义（双向）：已清洗的纯 AI 日记草稿绝不借冲突恢复重新公开正文或进入索引', async () => {
  const SECRET = '私密敏感摘录_ARCH001I1_绝不可复活';

  function seedSecretDiary(conn: Database.Database, baseUrl?: string) {
    dbMod.runWithTenant(conn, () => {
      if (baseUrl) {
        syncMod.updateSyncRemoteConfig({
          enabled: true,
          serverUrl: baseUrl,
          token: TOKEN,
          allowLocal: true,
          deviceName: 'Device-Privacy',
          resetCursors: true,
        });
      }
      conn
        .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
        .run('cap-secret', SECRET, 'thought', NOW, NOW);
      const d = diaryRow('diary-ai-scrub', {
        period_key: '2026-12-16',
        status: 'draft_generated',
        origin: 'ai_draft',
        body_markdown: `AI 草稿摘要：${SECRET}`,
        user_reflection: '',
        ai_draft_json: JSON.stringify({
          sourceRefs: [{
            sourceRef: 'capture:cap-secret',
            sourceRevision: 1,
            epistemicKind: 'fact',
            excerptSnapshot: SECRET,
            sourceStatus: 'active',
            title: '私密标题',
            href: '/captures/cap-secret',
          }],
          summaryText: SECRET,
          bullets: [SECRET],
          uncertainties: [],
          invalidated: false,
          invalidReason: null,
        }),
        has_stale_sources: 0,
      });
      const cols = Object.keys(d);
      conn
        .prepare(`INSERT INTO growth_diaries (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(...cols.map((k) => d[k] as never));
      conn
        .prepare(
          `INSERT INTO growth_diary_sources
             (id, diary_id, source_ref, source_revision, epistemic_kind, excerpt_snapshot, source_status, created_at, updated_at)
           VALUES ('gds-secret', 'diary-ai-scrub', 'capture:cap-secret', 1, 'fact', ?, 'active', ?, ?)`,
        )
        .run(SECRET, NOW, NOW);
    });
  }

  // 12a: 本地 0032 清洗后，即使缺失基线，Pull 遇远端旧未清洗 AI 草稿绝不恢复正文也不建副本
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-12a-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-12a-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    try {
      seedSecretDiary(tenantA, baseUrl);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      dbMod.runWithTenant(tenantA, () => {
        tenantA.prepare('DELETE FROM captures WHERE id = ?').run('cap-secret');
        ftsMod.refreshChangedFtsDocuments();
      });
      tenantA.prepare("DELETE FROM sync_entity_baselines WHERE entity_id = 'diary-ai-scrub'").run();

      const sync2 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(sync2.ok, true, sync2.message);

      for (const conn of [tenantA, tenantB]) {
        const diary = conn
          .prepare('SELECT body_markdown, ai_draft_json FROM growth_diaries WHERE id = ?')
          .get('diary-ai-scrub') as { body_markdown: string; ai_draft_json: string | null };
        assert.equal(diary.body_markdown, '', '已清洗 AI 日记正文绝不能被恢复');
        assert.equal(String(diary.ai_draft_json ?? '').includes(SECRET), false);
        const caps = conn.prepare('SELECT raw_text FROM captures').all() as Array<{ raw_text: string }>;
        assert.equal(caps.some((c) => c.raw_text.includes(SECRET)), false, '绝不能借冲突副本重新公开已清洗正文');
        const hits = conn.prepare("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'ARCH001I1'").all();
        assert.equal(hits.length, 0, '已清洗正文绝不能重新进入 FTS5');
      }
    } finally {
      await closeServer(server);
    }
  }

  // 12b: 反向 —— 远端 B 已执行 0032 清洗，旧设备 A 推送未清洗纯 AI 草稿正文到 B：B 拒绝并洗净双端，零敏感副本
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i1-12b-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-12b-b.sqlite'));
    let scrubRemoteBeforePush = false;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      beforePush: () => {
        if (!scrubRemoteBeforePush) return;
        scrubRemoteBeforePush = false;
        dbMod.runWithTenant(tenantB, () => {
          tenantB.prepare('DELETE FROM captures WHERE id = ?').run('cap-secret');
          ftsMod.refreshChangedFtsDocuments();
        });
      },
    });
    try {
      seedSecretDiary(tenantB);
      dbMod.runWithTenant(tenantA, () => {
        syncMod.updateSyncRemoteConfig({
          enabled: true,
          serverUrl: baseUrl,
          token: TOKEN,
          allowLocal: true,
          deviceName: 'Device-A-Stale',
          resetCursors: true,
        });
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      // A 仍带着未清洗纯 AI 草稿正文并触发修改，间隙中 B 删除来源清洗日记
      dbMod.runWithTenant(tenantA, () => {
        tenantA
          .prepare("UPDATE growth_diaries SET body_markdown = ?, updated_at = ? WHERE id = 'diary-ai-scrub'")
          .run(`AI 再次改写草稿：${SECRET}`, NOW + 3000);
      });
      scrubRemoteBeforePush = true;

      const sync2 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(sync2.ok, true, sync2.message);
      assert.equal(sync2.conflicts, 1, '远端已清洗态必须拦住未清洗 AI 草稿覆盖');

      // 双端日记正文均已洗空，且双端均无包含 SECRET 的冲突副本或 FTS 命中
      const dA = tenantA.prepare("SELECT body_markdown FROM growth_diaries WHERE id = 'diary-ai-scrub'").get() as { body_markdown: string };
      const dB = tenantB.prepare("SELECT body_markdown FROM growth_diaries WHERE id = 'diary-ai-scrub'").get() as { body_markdown: string };
      assert.equal(dA.body_markdown, '');
      assert.equal(dB.body_markdown, '');

      const conflictsA = dbMod.runWithTenant(tenantA, () => syncMod.listSyncConflicts(true));
      assert.equal(conflictsA.every((c) => c.conflictCopyId === null), true, '未确认纯 AI 清洗草稿冲突绝不得建包含正文的副本');
      const capsA = tenantA.prepare("SELECT id, raw_text FROM captures WHERE id LIKE 'cap-conflict-%'").all() as Array<{ raw_text: string }>;
      assert.equal(capsA.length, 0);
      const capsB = tenantB.prepare('SELECT raw_text FROM captures').all() as Array<{ raw_text: string }>;
      assert.equal(capsB.some((c) => c.raw_text.includes(SECRET)), false);
    } finally {
      await closeServer(server);
    }
  }
});
