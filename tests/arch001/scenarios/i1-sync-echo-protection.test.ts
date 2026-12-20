/**
 * SHINIAN-ARCH-001I.1 · 同步回声保护、状态转换与对照隔离自动化回归套件（Part 1：I1-01 ~ I1-05）。
 *
 * 覆盖：
 *   I1-01  不追平仅改备注到 v2（含连续离线编辑到 v3）+ 重复同步 + 重启保留
 *   I1-02  不追平撤销勾选（done v1 → todo v2）+ 重复同步 + 重启保留
 *   I1-03  不追平两步离线转换（done v1 → todo v2 → in_progress v3）：不被回声覆盖、绝不非法直跳、隔离写失败不可越过、可靠持久化隔离并跨重启保留
 *   I1-04  先二次追平对照（备注更新 / 撤销勾选 / 两步离线转换隔离语义一致）
 *   I1-05  证据不足（老库缺失持久化基线）：改备注与撤销勾选均绝不静默覆盖，保全两端并产生用户可追踪记录
 *
 * 隔离纪律：严格使用 tests/arch001/_harness.ts 与 os.tmpdir() 下合成租户库及本机回环 HTTP，
 * 绝不触碰真实用户库。
 */

import { NOW, closeHarness, testRoot } from '../_harness.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import Database from 'better-sqlite3';

const dbMod = await import('../../../src/db/db.ts');
const syncMod = await import('../../../src/server/syncEngineService.ts');
const attemptWrites = await import('../../../src/db/attemptWrites.ts');

const activeServers = new Set<http.Server>();

after(async () => {
  for (const srv of [...activeServers]) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    activeServers.delete(srv);
  }
  closeHarness();
});

const TOKEN = 'shn_synthetic_arch001i1_echo_part1_token';

async function startDualTenantServer(tenantB: Database.Database): Promise<{ server: http.Server; baseUrl: string }> {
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
          const result = dbMod.runWithTenant(tenantB, () => syncMod.applyClientPush(body.changes ?? []));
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

test('I1-01 不追平仅改备注到 v2（及连续编辑到 v3）：旧远端 done v1 回声绝不静默覆盖，备注送达并在重复同步与重启后保留', async () => {
  const pathA = path.join(testRoot, 'i1-01-a.sqlite');
  const pathB = path.join(testRoot, 'i1-01-b.sqlite');
  const tenantA = dbMod.openTenant(pathA);
  const tenantB = dbMod.openTenant(pathB);
  const { server, baseUrl } = await startDualTenantServer(tenantB);

  try {
    setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: null });
    // 首次推送成功，刻意不再人为跑第二次追平
    const sync1 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(sync1.ok, true, sync1.message);
    assert.equal(sync1.pushed, 2);
    assert.equal(sync1.lastPulledSeq, 0, '禁止强行跳游标 last_pulled_seq = latestSeq');

    // A 处于 done v1，仅修改备注到 v2
    dbMod.runWithTenant(tenantA, () => {
      assert.equal(attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 1000, { resultText: '核心实验观察结论' }).changes, 1);
    });

    // 模拟设备重启（重开独立连接指向同一 SQLite 文件，验证持久化基线不依赖进程内存）
    const restartedA = new Database(pathA);
    restartedA.pragma('foreign_keys = ON');
    try {
      const sync2 = await dbMod.runWithTenant(restartedA, () => syncMod.runSyncNow());
      assert.equal(sync2.ok, true, sync2.message);
      assert.equal(sync2.conflicts, 0, '无真实并发的回声不得误报冲突');
      assert.equal(sync2.pushed, 1, '本地 v2 备注更新必须成功推送到远端');
      assert.equal(sync2.lastPulledSeq, 2);
      assert.equal(sync2.lastPushedSeq, 3);

      assert.deepEqual(
        { state: readAttempt(restartedA, 'att-1')?.state, revision: readAttempt(restartedA, 'att-1')?.revision, result_text: readAttempt(restartedA, 'att-1')?.result_text },
        { state: 'done', revision: 2, result_text: '核心实验观察结论' },
      );
      assert.deepEqual(
        { state: readAttempt(tenantB, 'att-1')?.state, revision: readAttempt(tenantB, 'att-1')?.revision, result_text: readAttempt(tenantB, 'att-1')?.result_text },
        { state: 'done', revision: 2, result_text: '核心实验观察结论' },
      );

      // 不追平直接再次连续编辑到 v3 → 再次同步，同样识别 v2 回声并送达 v3
      dbMod.runWithTenant(restartedA, () => {
        assert.equal(attemptWrites.updateAttempt('att-1', 2, 'done', NOW + 2000, { resultText: '核心实验观察结论（二次补充v3）' }).changes, 1);
      });
      const sync3 = await dbMod.runWithTenant(restartedA, () => syncMod.runSyncNow());
      assert.equal(sync3.ok, true, sync3.message);
      assert.equal(sync3.conflicts, 0);
      assert.equal(sync3.pushed, 1);
      assert.equal(readAttempt(restartedA, 'att-1')?.result_text, '核心实验观察结论（二次补充v3）');
      assert.equal(readAttempt(tenantB, 'att-1')?.result_text, '核心实验观察结论（二次补充v3）');

      // 重复同步两次：零回声、零冲突、备注完整保留
      const sync4 = await dbMod.runWithTenant(restartedA, () => syncMod.runSyncNow());
      const sync5 = await dbMod.runWithTenant(restartedA, () => syncMod.runSyncNow());
      assert.equal(sync4.ok, true);
      assert.equal(sync4.conflicts, 0);
      assert.equal(sync4.pushed, 0);
      assert.equal(sync5.ok, true);
      assert.equal(sync5.conflicts, 0);
      assert.equal(sync5.pushed, 0);
    } finally {
      restartedA.close();
    }

    assert.equal(readAttempt(tenantA, 'att-1')?.result_text, '核心实验观察结论（二次补充v3）');
  } finally {
    await closeServer(server);
  }
});

test('I1-02 不追平撤销勾选（done v1 → todo v2）：不被旧回声覆盖，正确送达并在重复同步与重启后保留', async () => {
  const pathA = path.join(testRoot, 'i1-02-a.sqlite');
  const pathB = path.join(testRoot, 'i1-02-b.sqlite');
  const tenantA = dbMod.openTenant(pathA);
  const tenantB = dbMod.openTenant(pathB);
  const { server, baseUrl } = await startDualTenantServer(tenantB);

  try {
    setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '初次完成' });
    const sync1 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(sync1.ok, true, sync1.message);
    assert.equal(sync1.lastPulledSeq, 0);

    // 不追平直接撤销勾选并补充备注
    dbMod.runWithTenant(tenantA, () => {
      assert.equal(attemptWrites.updateAttempt('att-1', 1, 'todo', NOW + 1000, { resultText: '撤销勾选准备复核' }).changes, 1);
    });

    const sync2 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(sync2.ok, true, sync2.message);
    assert.equal(sync2.conflicts, 0);
    assert.equal(sync2.pushed, 1);
    assert.deepEqual(
      { state: readAttempt(tenantA, 'att-1')?.state, revision: readAttempt(tenantA, 'att-1')?.revision, result_text: readAttempt(tenantA, 'att-1')?.result_text },
      { state: 'todo', revision: 2, result_text: '撤销勾选准备复核' },
    );
    assert.deepEqual(
      { state: readAttempt(tenantB, 'att-1')?.state, revision: readAttempt(tenantB, 'att-1')?.revision, result_text: readAttempt(tenantB, 'att-1')?.result_text },
      { state: 'todo', revision: 2, result_text: '撤销勾选准备复核' },
    );

    // 重启连接 + 重复同步确认保留
    const reopenedA = new Database(pathA);
    reopenedA.pragma('foreign_keys = ON');
    try {
      const sync3 = await dbMod.runWithTenant(reopenedA, () => syncMod.runSyncNow());
      assert.equal(sync3.ok, true);
      assert.equal(sync3.conflicts, 0);
      assert.equal(sync3.pushed, 0);
      assert.equal(readAttempt(reopenedA, 'att-1')?.state, 'todo');
      assert.equal(readAttempt(tenantB, 'att-1')?.state, 'todo');
    } finally {
      reopenedA.close();
    }
  } finally {
    await closeServer(server);
  }
});

test('I1-03 不追平两步离线转换（done v1 → todo v2 → in_progress v3）：绝不被回声覆盖，隔离写失败不可越过，可靠持久化隔离并在重开后保留', async () => {
  const pathA = path.join(testRoot, 'i1-03-a.sqlite');
  const tenantA = dbMod.openTenant(pathA);
  const tenantB = dbMod.openTenant(path.join(testRoot, 'i1-03-b.sqlite'));
  const { server, baseUrl } = await startDualTenantServer(tenantB);

  try {
    setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: null });
    const sync1 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(sync1.ok, true);
    const pushedBefore = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq;
    assert.equal(sync1.lastPulledSeq, 0);

    // 离线合法两步：done → todo → in_progress
    dbMod.runWithTenant(tenantA, () => {
      assert.equal(attemptWrites.updateAttempt('att-1', 1, 'todo', NOW + 1000).changes, 1);
      assert.equal(attemptWrites.updateAttempt('att-1', 2, 'in_progress', NOW + 2000, { resultText: '两步重开继续实验' }).changes, 1);
    });

    // 隔离写失败保护：隔离持久化失败时绝不可推进推送游标，本地两步修改也不得被旧回声覆盖
    tenantA.exec(`
      CREATE TEMP TRIGGER fail_i103_quarantine_insert
      BEFORE INSERT ON sync_quarantine_items
      BEGIN
        SELECT RAISE(ABORT, 'injected_i103_quarantine_write_failure');
      END;
    `);
    try {
      const failWrite = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(failWrite.ok, false);
      assert.equal(
        dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq,
        pushedBefore,
        '隔离写入失败不得推进推送游标',
      );
      assert.deepEqual(
        { state: readAttempt(tenantA, 'att-1')?.state, revision: readAttempt(tenantA, 'att-1')?.revision, result_text: readAttempt(tenantA, 'att-1')?.result_text },
        { state: 'in_progress', revision: 3, result_text: '两步重开继续实验' },
      );
    } finally {
      tenantA.exec('DROP TRIGGER IF EXISTS temp.fail_i103_quarantine_insert');
    }

    // 下一轮正常同步：绝不被旧回声覆盖回 done v1；B 严格拒绝 done → in_progress；A 可靠持久化隔离并诚实标为 attention
    const sync2 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(sync2.ok, true, sync2.message);
    assert.equal(sync2.quarantined, 1);

    const viewAfter = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
    assert.ok(viewAfter.lastPushedSeq > pushedBefore, '可靠隔离后推送游标应安全推进');
    assert.equal(viewAfter.lastSyncStatus, 'attention', '有待处理隔离时绝不可伪装成 ok');
    assert.equal(viewAfter.quarantinedCount, 1);
    assert.equal(viewAfter.quarantinedItems[0]?.entityId, 'att-1');
    assert.equal(viewAfter.quarantinedItems[0]?.direction, 'push');
    assert.equal(viewAfter.quarantinedItems[0]?.reasonCode, 'collapsed_attempt_transition');
    assert.deepEqual(
      { state: readAttempt(tenantA, 'att-1')?.state, revision: readAttempt(tenantA, 'att-1')?.revision, result_text: readAttempt(tenantA, 'att-1')?.result_text },
      { state: 'in_progress', revision: 3, result_text: '两步重开继续实验' },
    );
    assert.deepEqual(
      { state: readAttempt(tenantB, 'att-1')?.state, revision: readAttempt(tenantB, 'att-1')?.revision, result_text: readAttempt(tenantB, 'att-1')?.result_text },
      { state: 'done', revision: 1, result_text: null },
    );
    const ackedRow = tenantA
      .prepare("SELECT acked_revision FROM sync_entity_baselines WHERE entity_type = 'attempt' AND entity_id = 'att-1' LIMIT 1")
      .get() as { acked_revision: number | null } | undefined;
    assert.equal(ackedRow?.acked_revision, 1, '隔离不等于远端已确认，不得污染 acked 基线');

    // 再次重试与重开独立连接：仍不丢失本地修改、不被回声覆盖、不重复推送、状态诚实保持 attention
    const retry = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(retry.ok, true);
    assert.equal(retry.pushed, 0);
    assert.equal(readAttempt(tenantA, 'att-1')?.state, 'in_progress');
    assert.equal(readAttempt(tenantA, 'att-1')?.result_text, '两步重开继续实验');
    assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastSyncStatus, 'attention');

    const reopenedA = new Database(pathA);
    reopenedA.pragma('foreign_keys = ON');
    try {
      const viewReopened = dbMod.runWithTenant(reopenedA, () => syncMod.getSyncRemoteConfigView());
      assert.equal(viewReopened.quarantinedCount, 1);
      assert.equal(viewReopened.lastSyncStatus, 'attention');
      const syncAfterReopen = await dbMod.runWithTenant(reopenedA, () => syncMod.runSyncNow());
      assert.equal(syncAfterReopen.ok, true);
      assert.equal(syncAfterReopen.pushed, 0);
      assert.equal(readAttempt(reopenedA, 'att-1')?.state, 'in_progress');
      assert.equal(readAttempt(reopenedA, 'att-1')?.result_text, '两步重开继续实验');
    } finally {
      reopenedA.close();
    }
  } finally {
    await closeServer(server);
  }
});

test('I1-04 先二次追平对照：备注更新、撤销勾选与两步离线转换均与不追平语义一致', async () => {
  const scenarios = [
    {
      tag: 'note',
      mutate: () => attemptWrites.updateAttempt('att-1', 1, 'done', NOW + 1000, { resultText: '对照备注' }),
      expectOk: true,
      expectStatus: 'ok',
      expectQuarantined: 0,
      expectA: { state: 'done', revision: 2, result_text: '对照备注' },
      expectB: { state: 'done', revision: 2, result_text: '对照备注' },
    },
    {
      tag: 'uncheck',
      mutate: () => attemptWrites.updateAttempt('att-1', 1, 'todo', NOW + 1000, { resultText: '对照撤销' }),
      expectOk: true,
      expectStatus: 'ok',
      expectQuarantined: 0,
      expectA: { state: 'todo', revision: 2, result_text: '对照撤销' },
      expectB: { state: 'todo', revision: 2, result_text: '对照撤销' },
    },
    {
      tag: 'two-step',
      mutate: () => {
        attemptWrites.updateAttempt('att-1', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-1', 2, 'in_progress', NOW + 2000, { resultText: '对照两步' });
      },
      expectOk: true,
      expectStatus: 'attention',
      expectQuarantined: 1,
      expectA: { state: 'in_progress', revision: 3, result_text: '对照两步' },
      expectB: { state: 'done', revision: 1, result_text: null },
    },
  ] as const;

  for (const sc of scenarios) {
    const tenantA = dbMod.openTenant(path.join(testRoot, `i1-04-${sc.tag}-a.sqlite`));
    const tenantB = dbMod.openTenant(path.join(testRoot, `i1-04-${sc.tag}-b.sqlite`));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: null });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      const catchUp = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(catchUp.ok, true);
      assert.ok(catchUp.lastPulledSeq > 0);

      dbMod.runWithTenant(tenantA, () => sc.mutate());
      const next = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(next.ok, sc.expectOk, `${sc.tag}: ${next.message}`);
      const view = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
      assert.equal(view.lastSyncStatus, sc.expectStatus, `${sc.tag}: lastSyncStatus`);
      assert.equal(view.quarantinedCount, sc.expectQuarantined, `${sc.tag}: quarantinedCount`);
      const a = readAttempt(tenantA, 'att-1');
      const b = readAttempt(tenantB, 'att-1');
      assert.deepEqual({ state: a?.state, revision: a?.revision, result_text: a?.result_text }, sc.expectA);
      assert.deepEqual({ state: b?.state, revision: b?.revision, result_text: b?.result_text }, sc.expectB);

      if (sc.tag === 'two-step') {
        assert.equal(view.quarantinedItems[0]?.entityId, 'att-1');
        const repeat = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
        assert.equal(repeat.ok, true);
        assert.equal(repeat.pushed, 0);
        assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastSyncStatus, 'attention');
      }
    } finally {
      await closeServer(server);
    }
  }
});

test('I1-05 证据不足（缺失已确认远端基线）：改备注与撤销勾选均绝不静默覆盖，必须保全两端版本并产生用户可追踪记录', async () => {
  for (const mode of ['note-edit', 'uncheck'] as const) {
    const tenantA = dbMod.openTenant(path.join(testRoot, `i1-05-${mode}-a.sqlite`));
    const tenantB = dbMod.openTenant(path.join(testRoot, `i1-05-${mode}-b.sqlite`));
    const { server, baseUrl } = await startDualTenantServer(tenantB);

    try {
      setupClientAndSeedAttempt(tenantA, baseUrl, { state: 'done', resultText: '原始版本文字' });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      // 模拟升级前老库：缺少 sync_entity_baselines 持久化记录（无法证明远端 v1 是自己回声还是真并发）
      tenantA.prepare('DELETE FROM sync_entity_baselines').run();

      const targetState = mode === 'uncheck' ? 'todo' : 'done';
      const localNote = mode === 'uncheck' ? '无基线下的撤销勾选备注' : '无基线下的宝贵备注';
      dbMod.runWithTenant(tenantA, () => {
        assert.equal(attemptWrites.updateAttempt('att-1', 1, targetState, NOW + 5000, { resultText: localNote }).changes, 1);
      });

      const sync2 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(sync2.ok, true, sync2.message);
      assert.equal(sync2.conflicts, 1, `${mode} 证据不足时必须保全两端并产生可追踪冲突记录，绝不静默覆盖`);

      const conflicts = dbMod.runWithTenant(tenantA, () => syncMod.listSyncConflicts(true));
      assert.equal(conflicts.length, 1);
      assert.equal(conflicts[0]!.entityType, 'attempt');
      assert.equal(conflicts[0]!.entityId, 'att-1');
      assert.ok(conflicts[0]!.conflictCopyId, '必须创建用户可追踪的冲突副本');

      assert.equal(readAttempt(tenantA, 'att-1')?.result_text, '原始版本文字');
      const copyA = tenantA
        .prepare('SELECT raw_text FROM captures WHERE id = ?')
        .get(conflicts[0]!.conflictCopyId!) as { raw_text: string } | undefined;
      assert.ok(copyA?.raw_text.includes(localNote), '冲突副本必须完整保全本地备注');
      assert.ok(copyA?.raw_text.includes(targetState), '冲突副本必须保留本地状态');
      assert.ok(copyA?.raw_text.includes('[同步冲突副本]'));

      const copyB = tenantB
        .prepare('SELECT raw_text FROM captures WHERE id = ?')
        .get(conflicts[0]!.conflictCopyId!) as { raw_text: string } | undefined;
      assert.ok(copyB?.raw_text.includes(localNote), '冲突副本应随本轮 Push 同步上云');
    } finally {
      await closeServer(server);
    }
  }
});
