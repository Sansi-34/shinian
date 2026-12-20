/**
 * SHINIAN-ARCH-001I.2 · 混合批核对、原子故障注入与旧端兼容回归套件（I2-09 ~ I2-11）。
 *
 * 覆盖：
 *   I2-09  同批 applied + conflicts + rejected(可隔离) 逐项核对 + 推送响应丢失重推幂等收敛
 *   I2-10  Push/Pull 隔离/冲突/游标写故障原子回滚 + 独立只读连接复核 + 重开库恢复 + FTS 失败可查与后续修复
 *   I2-11  旧服务端缺 itemResults/诊断字段兼容 + 无证据回包（缺件/未知 skipped）禁止推定已确认与越过游标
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
const quarantinePolicy = await import('../../../src/core/syncQuarantinePolicy.ts');
const echoPolicy = await import('../../../src/core/syncEchoPolicy.ts');
const quarantineDb = await import('../../../src/db/syncQuarantine.ts');
const baselinesDb = await import('../../../src/db/syncBaselines.ts');
const ftsMod = await import('../../../src/server/ftsSearchService.ts');

const TOKEN = 'shn_synthetic_arch001i2_atomicity_compat_token';
const activeServers = new Set<http.Server>();

after(async () => {
  for (const srv of [...activeServers]) {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    activeServers.delete(srv);
  }
  closeHarness();
});

interface MockSyncServerHooks {
  onPull?: (
    cursor: number,
    limit: number,
    realResult: ReturnType<typeof syncMod.pullSyncChanges>,
  ) => unknown;
  onPush?: (
    changes: Parameters<typeof syncMod.applyClientPush>[0],
    runReal: () => ReturnType<typeof syncMod.applyClientPush>,
  ) => { drop?: boolean; body?: unknown; statusCode?: number };
}

async function startDualTenantServer(
  tenantB: Database.Database,
  hooks: MockSyncServerHooks = {},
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
      const real = dbMod.runWithTenant(tenantB, () => syncMod.pullSyncChanges(cursor, limit));
      const payload = hooks.onPull ? hooks.onPull(cursor, limit, real) : real;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/agent/v1/sync/push') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            changes: Parameters<typeof syncMod.applyClientPush>[0];
          };
          const runReal = () => dbMod.runWithTenant(tenantB, () => syncMod.applyClientPush(parsed.changes ?? []));
          if (hooks.onPush) {
            const out = hooks.onPush(parsed.changes ?? [], runReal);
            if (out.drop) {
              req.socket.destroy();
              return;
            }
            res.writeHead(out.statusCode ?? 200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(out.body ?? {}));
            return;
          }
          const result = runReal();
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

function configureClient(conn: Database.Database, baseUrl: string, deviceName = 'Device-A'): void {
  dbMod.runWithTenant(conn, () => {
    syncMod.updateSyncRemoteConfig({
      enabled: true,
      serverUrl: baseUrl,
      token: TOKEN,
      allowLocal: true,
      deviceName,
      resetCursors: true,
    });
  });
}

function insertCap(conn: Database.Database, id: string, rawText: string, rev = 1, ts = NOW): void {
  conn
    .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, rawText, 'thought', rev, ts, ts);
}

function seedAttempt(
  conn: Database.Database,
  capId: string,
  attId: string,
  state: 'todo' | 'in_progress' | 'done' | 'interrupted' | 'cancelled' = 'done',
  resultText: string | null = null,
): void {
  insertCap(conn, capId, `母念头 ${capId}`, 1, NOW);
  attemptWrites.insertAttempt({
    id: attId,
    captureId: capId,
    step: `实践步骤 ${attId}`,
    state,
    resultText,
    origin: 'manual',
    revision: 1,
    createdAt: NOW,
    updatedAt: NOW,
  });
}

function readGuard(conn: Database.Database): number {
  return (conn.prepare('SELECT active FROM sync_apply_guard WHERE id = 1').get() as { active: number }).active;
}

test('I2-09 同批 applied + conflicts + rejected(可隔离) 逐项核对，以及混合批推送响应丢失后重试幂等收敛', async () => {
  const pathA = path.join(testRoot, 'i2-09-a.sqlite');
  const pathB = path.join(testRoot, 'i2-09-b.sqlite');
  const tenantA = dbMod.openTenant(pathA);
  const tenantB = dbMod.openTenant(pathB);

  let dropFirstMixedPush = false;
  let injectGapConflict = false;
  const { server, baseUrl } = await startDualTenantServer(tenantB, {
    onPush: (_changes, runReal) => {
      if (injectGapConflict) {
        // 仅在包含 att-q 推送时在 Pull 与 Push 间隙注入 cap-conflict 的云端并发编辑，制造同批 applied+conflict+rejected
        if (_changes.some((c) => c.entityId === 'att-q')) {
          injectGapConflict = false;
          dbMod.runWithTenant(tenantB, () => {
            tenantB
              .prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?')
              .run('云端间隙并发修改v2', NOW + 5000, 'cap-conflict');
          });
        }
      }
      const real = runReal();
      if (dropFirstMixedPush && _changes.some((c) => c.entityId === 'att-q')) {
        dropFirstMixedPush = false;
        return { drop: true };
      }
      return { body: real };
    },
  });

  try {
    configureClient(tenantA, baseUrl);
    dbMod.runWithTenant(tenantA, () => {
      seedAttempt(tenantA, 'cap-q', 'att-q', 'done', '基线v1');
      insertCap(tenantA, 'cap-conflict', '共同基线笔记v1', 1, NOW);
    });
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

    // A 离线同时制造：1) 两步实践状态转换(会被拒并隔离)；2) 并发编辑 cap-conflict(会触发 conflict)；3) 合法新笔记 cap-ok(会被 applied)
    dbMod.runWithTenant(tenantA, () => {
      assert.equal(attemptWrites.updateAttempt('att-q', 1, 'todo', NOW + 1000).changes, 1);
      assert.equal(attemptWrites.updateAttempt('att-q', 2, 'in_progress', NOW + 2000, { resultText: '两步重开内容' }).changes, 1);
      tenantA
        .prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?')
        .run('本地并发修改v2', NOW + 3000, 'cap-conflict');
      insertCap(tenantA, 'cap-ok', '同批合法新笔记', 1, NOW + 4000);
    });
    injectGapConflict = true;
    dropFirstMixedPush = true;

    // 第一次推送：服务端已把 cap-ok 落盘、检测到 cap-conflict 冲突并拒绝 att-q，但响应在网络层丢失
    const dropped = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(dropped.ok, false, '响应丢失时本地不得误判成功');
    assert.ok(tenantB.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-ok'), '服务端已实际落盘 cap-ok');
    assert.equal(
      (tenantA.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c,
      0,
      '响应丢失时尚未收到回包，不应产生半成品隔离',
    );

    // 重试同步：Pull 拉到云端 cap-conflict v2 触发并发冲突副本、cap-ok 走 pending_push 晋升为 self-echo 零假冲突；
    // Push 重推 att-q 精确隔离、不丢失冲突、不污染 att-q 的 acked 基线
    const recovered = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(recovered.ok, true, recovered.message);
    const view = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
    assert.equal(view.quarantinedCount, 1);
    assert.equal(view.quarantinedItems[0]?.entityId, 'att-q');
    assert.equal(view.unresolvedConflicts.length, 1, '绝不可因同批 rejected 丢失并发冲突');
    assert.equal(view.lastSyncStatus, 'conflict');
    assert.equal(
      (tenantA.prepare('SELECT raw_text FROM captures WHERE id = ?').get('cap-conflict') as { raw_text: string }).raw_text,
      '云端间隙并发修改v2',
    );
    const copies = tenantA
      .prepare("SELECT raw_text FROM captures WHERE raw_text LIKE '%本地并发修改v2%'")
      .all() as Array<{ raw_text: string }>;
    assert.equal(copies.length, 1, '本地并发修改必须被完整保全为冲突副本，且 cap-ok 不产生假冲突');
    assert.equal(
      (tenantA.prepare("SELECT COUNT(*) AS c FROM captures WHERE raw_text LIKE '%同批合法新笔记%'").get() as { c: number }).c,
      1,
      '响应丢失重推后 cap-ok 零重复零假冲突',
    );
    const attAck = tenantA
      .prepare("SELECT acked_revision FROM sync_entity_baselines WHERE entity_type = 'attempt' AND entity_id = 'att-q'")
      .get() as { acked_revision: number | null } | undefined;
    assert.equal(attAck?.acked_revision, 1, '被隔离实体 acked 基线保持 v1 未被污染');

    // 9B: 单次 POST /push 同批直接返回 applied + conflicts + rejected(可隔离)（非丢包路径）
    const tenantA2 = dbMod.openTenant(path.join(testRoot, 'i2-09b-a.sqlite'));
    const tenantB2 = dbMod.openTenant(path.join(testRoot, 'i2-09b-b.sqlite'));
    let injectSingleBatchConflict = false;
    let observedMixedResponse = false;
    const { server: srv2, baseUrl: url2 } = await startDualTenantServer(tenantB2, {
      onPush: (changes, runReal) => {
        if (injectSingleBatchConflict && changes.some((c) => c.entityId === 'att-mix-2')) {
          injectSingleBatchConflict = false;
          dbMod.runWithTenant(tenantB2, () => {
            tenantB2
              .prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?')
              .run('远端同批冲突v2', NOW + 8000, 'cap-mix-2');
          });
        }
        const real = runReal();
        if (real.applied >= 1 && real.conflicts.length === 1 && real.rejected.length === 1) {
          observedMixedResponse = true;
        }
        return { body: real };
      },
    });
    try {
      configureClient(tenantA2, url2);
      dbMod.runWithTenant(tenantA2, () => {
        seedAttempt(tenantA2, 'cap-q2', 'att-mix-2', 'done', '基线2');
        insertCap(tenantA2, 'cap-mix-2', '同批冲突基线v1', 1, NOW);
      });
      assert.equal((await dbMod.runWithTenant(tenantA2, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA2, () => syncMod.runSyncNow())).ok, true);

      dbMod.runWithTenant(tenantA2, () => {
        attemptWrites.updateAttempt('att-mix-2', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-mix-2', 2, 'in_progress', NOW + 2000, { resultText: '单批两步隔离内容' });
        tenantA2
          .prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?')
          .run('本地同批冲突v2', NOW + 3000, 'cap-mix-2');
        insertCap(tenantA2, 'cap-mix-ok', '单批合法新笔记', 1, NOW + 4000);
      });
      injectSingleBatchConflict = true;

      const singleBatch = await dbMod.runWithTenant(tenantA2, () => syncMod.runSyncNow());
      assert.equal(singleBatch.ok, true, singleBatch.message);
      assert.equal(observedMixedResponse, true, '必须真实触发单次 POST /push 同时返回 applied + conflicts + rejected');
      const view2 = dbMod.runWithTenant(tenantA2, () => syncMod.getSyncRemoteConfigView());
      assert.equal(view2.quarantinedCount, 1);
      assert.equal(view2.unresolvedConflicts.length, 1, '绝不可因同批 rejected 丢弃 conflicts');
      assert.equal(view2.lastSyncStatus, 'conflict');
      assert.ok(tenantB2.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-mix-ok'));
      assert.ok(tenantA2.prepare("SELECT 1 FROM captures WHERE raw_text LIKE '%本地同批冲突v2%'").get());
      assert.equal(
        (tenantA2.prepare('SELECT raw_text FROM captures WHERE id = ?').get('cap-mix-2') as { raw_text: string }).raw_text,
        '远端同批冲突v2',
      );
      const ackOk = tenantA2
        .prepare("SELECT acked_revision FROM sync_entity_baselines WHERE entity_id = 'cap-mix-ok'")
        .get() as { acked_revision: number | null } | undefined;
      assert.equal(ackOk?.acked_revision, 1, '同批有逐项证据的合法项必须写入 acked 基线');
    } finally {
      await closeServer(srv2);
    }
  } finally {
    await closeServer(server);
  }
});

test('I2-10 Push/Pull 隔离/冲突/游标写故障原子回滚 + 独立只读核验 + 重开库恢复 + FTS 失败可查与修复', async () => {
  // 10A: Push 方向依次注入 sync_quarantine_items / sync_conflicts / sync_remote_state 写失败
  {
    const pathA = path.join(testRoot, 'i2-10a-a.sqlite');
    const pathB = path.join(testRoot, 'i2-10a-b.sqlite');
    const tenantA = dbMod.openTenant(pathA);
    const tenantB = dbMod.openTenant(pathB);
    let injectConflictBeforePush = false;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      onPush: (changes, runReal) => {
        if (injectConflictBeforePush && changes.some((c) => c.entityId === 'att-pfail')) {
          injectConflictBeforePush = false;
          dbMod.runWithTenant(tenantB, () => {
            tenantB
              .prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?')
              .run('远端冲突版v2', NOW + 2000, 'cap-c1');
          });
        }
        return { body: runReal() };
      },
    });

    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantA, () => {
        seedAttempt(tenantA, 'cap-pfail', 'att-pfail', 'done', 'v1');
        insertCap(tenantA, 'cap-c1', '冲突基线v1', 1, NOW);
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      const pushedBefore = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq;

      dbMod.runWithTenant(tenantA, () => {
        attemptWrites.updateAttempt('att-pfail', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-pfail', 2, 'in_progress', NOW + 1500, { resultText: '本地两步v3' });
        tenantA
          .prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?')
          .run('本地冲突版v2', NOW + 1800, 'cap-c1');
        insertCap(tenantA, 'cap-p-ok', '同批合法记录', 1, NOW + 1900);
      });
      injectConflictBeforePush = true;

      // 故障 1：sync_conflicts 写失败 -> 整批回滚（0 隔离、0 冲突、0 副本、游标不变、guard=0）
      tenantA.exec(`
        CREATE TEMP TRIGGER fail_push_conflicts_insert
        BEFORE INSERT ON sync_conflicts
        BEGIN
          SELECT RAISE(ABORT, 'injected_push_conflicts_failure');
        END;
      `);
      try {
        const resFail1 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
        assert.equal(resFail1.ok, false);
        assert.equal(readGuard(tenantA), 0, '故障回滚后 sync_apply_guard 必须归零');
        assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq, pushedBefore);
        assert.equal((tenantA.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c, 0);
        assert.equal((tenantA.prepare('SELECT COUNT(*) AS c FROM sync_conflicts').get() as { c: number }).c, 0);
        assert.equal(
          (tenantA.prepare("SELECT COUNT(*) AS c FROM captures WHERE raw_text LIKE '%[同步冲突副本]%'").get() as { c: number }).c,
          0,
          '整批回滚后不得遗留孤立冲突副本',
        );
        // 独立只读连接核验磁盘提交一致性
        const ro = new Database(pathA, { readonly: true });
        try {
          assert.equal((ro.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c, 0);
          assert.equal(
            (ro.prepare("SELECT last_pushed_seq FROM sync_remote_state WHERE id = 'default'").get() as { last_pushed_seq: number }).last_pushed_seq,
            pushedBefore,
          );
        } finally {
          ro.close();
        }
      } finally {
        tenantA.exec('DROP TRIGGER IF EXISTS temp.fail_push_conflicts_insert');
      }

      // 故障 2：sync_remote_state 游标更新失败 -> 同样整批回滚（含冲突副本与隔离全部回滚）
      tenantA.exec(`
        CREATE TEMP TRIGGER fail_push_cursor_update
        BEFORE UPDATE OF last_pushed_seq ON sync_remote_state
        WHEN NEW.last_pushed_seq > OLD.last_pushed_seq
        BEGIN
          SELECT RAISE(ABORT, 'injected_push_cursor_failure');
        END;
      `);
      try {
        const resFail2 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
        assert.equal(resFail2.ok, false);
        assert.equal(readGuard(tenantA), 0);
        assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq, pushedBefore);
        assert.equal((tenantA.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c, 0);
      } finally {
        tenantA.exec('DROP TRIGGER IF EXISTS temp.fail_push_cursor_update');
      }

      // 故障 3（同批含成功行 + 并发副本 + 竞争删除 + 拒绝行）：让第二个冲突副本写入报错 -> 整批原子回滚（不留第 1 个副本），随后重开库恢复收敛
      const pathA3 = path.join(testRoot, 'i2-10c-a.sqlite');
      const pathB3 = path.join(testRoot, 'i2-10c-b.sqlite');
      const tenantA3 = dbMod.openTenant(pathA3);
      const tenantB3 = dbMod.openTenant(pathB3);
      let injectFourWay = false;
      const srv3 = await startDualTenantServer(tenantB3, {
        onPush: (changes, runReal) => {
          if (injectFourWay && changes.some((c) => c.entityId === 'att-4w')) {
            injectFourWay = false;
            dbMod.runWithTenant(tenantB3, () => {
              tenantB3
                .prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?')
                .run('云端并发编辑v2', NOW + 2500, 'cap-4w-conc');
              tenantB3.prepare('DELETE FROM captures WHERE id = ?').run('cap-4w-del');
            });
          }
          return { body: runReal() };
        },
      });
      try {
        configureClient(tenantA3, srv3.baseUrl);
        dbMod.runWithTenant(tenantA3, () => {
          seedAttempt(tenantA3, 'cap-4w-att', 'att-4w', 'done', '基线v1');
          insertCap(tenantA3, 'cap-4w-conc', '并发基线v1', 1, NOW);
          insertCap(tenantA3, 'cap-4w-del', '竞争删除基线v1', 1, NOW);
        });
        assert.equal((await dbMod.runWithTenant(tenantA3, () => syncMod.runSyncNow())).ok, true);
        assert.equal((await dbMod.runWithTenant(tenantA3, () => syncMod.runSyncNow())).ok, true);
        const pushed4wBefore = dbMod.runWithTenant(tenantA3, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq;

        dbMod.runWithTenant(tenantA3, () => {
          attemptWrites.updateAttempt('att-4w', 1, 'todo', NOW + 1000);
          attemptWrites.updateAttempt('att-4w', 2, 'in_progress', NOW + 1100, { resultText: '四路两步v3' });
          tenantA3.prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?').run('本地并发修改v2', NOW + 1200, 'cap-4w-conc');
          tenantA3.prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?').run('本地未推编辑撞远端删除v2', NOW + 1300, 'cap-4w-del');
          insertCap(tenantA3, 'cap-4w-ok', '四路同批成功记录', 1, NOW + 1400);
        });
        injectFourWay = true;

        // 拦截第二条冲突副本写入（当表里已存在 >= 1 条 cap-conflict-% 副本时拒绝插入第二条）
        tenantA3.exec(`
          CREATE TEMP TRIGGER fail_second_conflict_copy
          BEFORE INSERT ON captures
          WHEN NEW.id LIKE 'cap-conflict-%'
           AND (SELECT COUNT(*) FROM captures WHERE id LIKE 'cap-conflict-%') >= 1
          BEGIN
            SELECT RAISE(ABORT, 'injected_second_copy_failure');
          END;
        `);
        try {
          const failSecond = await dbMod.runWithTenant(tenantA3, () => syncMod.runSyncNow());
          assert.equal(failSecond.ok, false, '第二条冲突副本写入失败必须回滚整个提交事务');
          assert.equal(readGuard(tenantA3), 0);
          assert.equal(dbMod.runWithTenant(tenantA3, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq, pushed4wBefore);
          assert.equal(
            (tenantA3.prepare("SELECT COUNT(*) AS c FROM captures WHERE id LIKE 'cap-conflict-%'").get() as { c: number }).c,
            0,
            '不得遗留第一条孤立冲突副本',
          );
          assert.equal((tenantA3.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c, 0);
          assert.equal((tenantA3.prepare('SELECT COUNT(*) AS c FROM sync_conflicts').get() as { c: number }).c, 0);
          assert.equal(
            (tenantA3.prepare('SELECT raw_text FROM captures WHERE id = ?').get('cap-4w-conc') as { raw_text: string }).raw_text,
            '本地并发修改v2',
            '业务行必须回滚到提交前状态',
          );
          assert.ok(
            tenantA3.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-4w-del'),
            '被远端删除的行在回滚后必须完好还原',
          );
          // 独立只读连接核验已提交状态完全干净
          const ro3 = new Database(pathA3, { readonly: true });
          try {
            assert.equal((ro3.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c, 0);
            assert.equal((ro3.prepare("SELECT COUNT(*) AS c FROM captures WHERE id LIKE 'cap-conflict-%'").get() as { c: number }).c, 0);
          } finally {
            ro3.close();
          }
        } finally {
          tenantA3.exec('DROP TRIGGER IF EXISTS temp.fail_second_conflict_copy');
        }

        // 重开库恢复重试：成功行零重复零假冲突、两个冲突副本齐备、拒绝行可靠隔离、FTS 一致
        const reopenedA3 = new Database(pathA3);
        reopenedA3.pragma('foreign_keys = ON');
        try {
          const ok4w = await dbMod.runWithTenant(reopenedA3, () => syncMod.runSyncNow());
          assert.equal(ok4w.ok, true, ok4w.message);
          const v4w = dbMod.runWithTenant(reopenedA3, () => syncMod.getSyncRemoteConfigView());
          assert.equal(v4w.quarantinedCount, 1);
          assert.equal(v4w.unresolvedConflicts.length, 2);
          assert.equal(
            (reopenedA3.prepare("SELECT COUNT(*) AS c FROM captures WHERE raw_text LIKE '%本地并发修改v2%'").get() as { c: number }).c,
            1,
          );
          assert.equal(
            (reopenedA3.prepare("SELECT COUNT(*) AS c FROM captures WHERE raw_text LIKE '%本地未推编辑撞远端删除v2%'").get() as { c: number }).c,
            1,
          );
          assert.equal(
            (reopenedA3.prepare("SELECT COUNT(*) AS c FROM captures WHERE raw_text LIKE '%四路同批成功记录%'").get() as { c: number }).c,
            1,
          );
          assert.equal(reopenedA3.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-4w-del'), undefined);
          assert.ok(tenantB3.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-4w-ok'));
          dbMod.runWithTenant(reopenedA3, () => {
            assert.equal(ftsMod.checkFtsConsistency().ok, true);
          });
        } finally {
          reopenedA3.close();
        }
      } finally {
        await closeServer(srv3.server);
      }

      // 故障消除 + 重开库再同步：幂等收敛，精确得到 1 条冲突与 1 条隔离，cap-p-ok 完好
      const reopenedA = new Database(pathA);
      reopenedA.pragma('foreign_keys = ON');
      try {
        const okAfter = await dbMod.runWithTenant(reopenedA, () => syncMod.runSyncNow());
        assert.equal(okAfter.ok, true, okAfter.message);
        const view = dbMod.runWithTenant(reopenedA, () => syncMod.getSyncRemoteConfigView());
        assert.equal(view.quarantinedCount, 1);
        assert.equal(view.unresolvedConflicts.length, 1);
        assert.ok(view.lastPushedSeq > pushedBefore);
        assert.ok(tenantB.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-p-ok'));
      } finally {
        reopenedA.close();
      }
    } finally {
      await closeServer(server);
    }
  }

  // 10B: Pull 方向游标故障整页回滚 + FTS 写入失败可查（不泄露正文）且不破坏同步/隔离提交与后续修复
  {
    const pathA = path.join(testRoot, 'i2-10b-a.sqlite');
    const pathB = path.join(testRoot, 'i2-10b-b.sqlite');
    const tenantA = dbMod.openTenant(pathA);
    const tenantB = dbMod.openTenant(pathB);
    const { server, baseUrl } = await startDualTenantServer(tenantB);

    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantB, () => {
        seedAttempt(tenantB, 'cap-pull-f', 'att-pull-f', 'done', '远端v1');
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      const pulledBefore = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPulledSeq;

      dbMod.runWithTenant(tenantB, () => {
        attemptWrites.updateAttempt('att-pull-f', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-pull-f', 2, 'in_progress', NOW + 2000, { resultText: '远端两步v3' });
        insertCap(tenantB, 'cap-pull-sib-fts', '绝密敏感FTS故障回归词条alpha99', 1, NOW + 3000);
      });

      // Pull 游标更新失败 -> 整页回滚（0 隔离、无兄弟笔记、游标不变、guard=0）
      tenantA.exec(`
        CREATE TEMP TRIGGER fail_pull_cursor_update
        BEFORE UPDATE OF last_pulled_seq ON sync_remote_state
        WHEN NEW.last_pulled_seq > OLD.last_pulled_seq
        BEGIN
          SELECT RAISE(ABORT, 'injected_pull_cursor_failure');
        END;
      `);
      try {
        const pullFail = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
        assert.equal(pullFail.ok, false);
        assert.equal(readGuard(tenantA), 0);
        assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPulledSeq, pulledBefore);
        assert.equal(tenantA.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-pull-sib-fts'), undefined);
        assert.equal((tenantA.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c, 0);
      } finally {
        tenantA.exec('DROP TRIGGER IF EXISTS temp.fail_pull_cursor_update');
      }

      // FTS 写入故障：同步与隔离仍须原子成功，但 search_fts_progress 诚实记录 failed 且错误码绝不泄露笔记正文
      tenantA.exec(`
        CREATE TEMP TRIGGER fail_fts_insert
        BEFORE INSERT ON search_fts_docs
        BEGIN
          SELECT RAISE(ABORT, 'injected_fts_disk_error_绝密敏感FTS故障回归词条alpha99');
        END;
      `);
      try {
        const syncWithFtsFail = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
        assert.equal(syncWithFtsFail.ok, true, 'FTS 投影失败不得破坏同步与隔离的原子提交');
        assert.ok(tenantA.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-pull-sib-fts'));
        const view = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
        assert.equal(view.quarantinedCount, 1);
        assert.equal(view.lastSyncStatus, 'attention');
        const ftsStats = dbMod.runWithTenant(tenantA, () => ftsMod.getFtsIndexStats());
        assert.equal(ftsStats.maintenance?.status, 'failed', 'FTS 失败状态必须可查');
        assert.equal(
          String(ftsStats.maintenance?.errorCode ?? '').includes('alpha99'),
          false,
          'FTS 诊断错误码严禁泄露正文',
        );
      } finally {
        tenantA.exec('DROP TRIGGER IF EXISTS temp.fail_fts_insert');
      }

      // 故障消除后修复 FTS 索引并核验一致性恢复
      dbMod.runWithTenant(tenantA, () => {
        ftsMod.refreshChangedFtsDocuments();
        assert.equal(ftsMod.getFtsIndexStats().maintenance?.status, 'ok');
        assert.equal(ftsMod.checkFtsConsistency().ok, true);
      });
    } finally {
      await closeServer(server);
    }
  }
});

test('I2-11 旧端缺字段兼容（无 itemResults/诊断字段）与无证据回包禁止推定已确认及越过游标', async () => {
  // 11A: 旧服务端完全不返回 itemResults，且 rejected 不含 transitionCode/remoteState/remoteRevision
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-11a-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-11a-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      onPush: (_changes, runReal) => {
        const real = runReal();
        // 模拟老版本服务端：抹掉 itemResults 以及 rejected 的扩展诊断字段
        return {
          body: {
            applied: real.applied,
            skipped: real.skipped,
            conflicts: real.conflicts,
            latestSeq: real.latestSeq,
            rejected: real.rejected.map((r) => ({
              entityType: r.entityType,
              entityId: r.entityId,
              code: r.code,
              message: r.message,
            })),
          },
        };
      },
    });
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantA, () => {
        seedAttempt(tenantA, 'cap-old-1', 'att-old-1', 'done', '旧端基线');
      });
      // 全 applied 时旧服务端兼容正常推进
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      // 两步离线转换 + 同批新笔记 -> 旧服务端返回无扩展字段的 rejected
      dbMod.runWithTenant(tenantA, () => {
        attemptWrites.updateAttempt('att-old-1', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-old-1', 2, 'in_progress', NOW + 2000, { resultText: '旧端两步内容' });
        insertCap(tenantA, 'cap-old-sibling', '旧端同批合法笔记', 1, NOW + 3000);
      });
      const res = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(res.ok, true, res.message);
      const view = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
      assert.equal(view.quarantinedCount, 1, '旧端返回可识别 done→in_progress 拒绝时应精准隔离');
      assert.equal(view.quarantinedItems[0]?.entityId, 'att-old-1');
      assert.equal(view.lastSyncStatus, 'attention');
      assert.ok(tenantB.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-old-sibling'));
    } finally {
      await closeServer(server);
    }
  }

  // 11B: 无证据回包（缺 itemResults 且汇总计数缺口 / 归属不明 skipped > 0）严禁当作已确认、严禁推进游标
  for (const mode of ['count-mismatch', 'ambiguous-skipped', 'missing-rejected-field'] as const) {
    const tenantA = dbMod.openTenant(path.join(testRoot, `i2-11b-${mode}-a.sqlite`));
    const tenantB = dbMod.openTenant(path.join(testRoot, `i2-11b-${mode}-b.sqlite`));
    let intercept = false;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      onPush: (_changes, runReal) => {
        if (!intercept) return { body: runReal() };
        if (mode === 'count-mismatch') {
          return { body: { applied: 1, skipped: 0, conflicts: [], rejected: [], latestSeq: 99 } };
        }
        if (mode === 'ambiguous-skipped') {
          return { body: { applied: 1, skipped: 1, conflicts: [], rejected: [], latestSeq: 99 } };
        }
        return { body: { applied: 1, skipped: 0, conflicts: [], latestSeq: 99 } };
      },
    });
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantA, () => {
        insertCap(tenantA, 'cap-seed', '初始化基线', 1, NOW);
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      const pushedBefore = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq;

      dbMod.runWithTenant(tenantA, () => {
        insertCap(tenantA, 'cap-u1', '待发笔记1', 1, NOW + 1000);
        insertCap(tenantA, 'cap-u2', '待发笔记2', 1, NOW + 2000);
      });
      intercept = true;
      const bad = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(bad.ok, false, `${mode}: 无逐项证据回包必须拒绝视为成功`);
      assert.equal(
        dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq,
        pushedBefore,
        `${mode}: 游标绝不可越过无证据实体`,
      );
      const ackU1 = tenantA
        .prepare("SELECT acked_revision FROM sync_entity_baselines WHERE entity_id = 'cap-u1'")
        .get() as { acked_revision: number | null } | undefined;
      const ackU2 = tenantA
        .prepare("SELECT acked_revision FROM sync_entity_baselines WHERE entity_id = 'cap-u2'")
        .get() as { acked_revision: number | null } | undefined;
      assert.equal(ackU1?.acked_revision ?? null, null, `${mode}: 无证据实体 cap-u1 不得标为 acked`);
      assert.equal(ackU2?.acked_revision ?? null, null, `${mode}: 无证据实体 cap-u2 不得标为 acked`);
    } finally {
      await closeServer(server);
    }
  }
});

test('I2-12 逐项回包核对 CE8：itemResults 重复且矛盾的 key 必须归入 unconfirmedKeys，相同状态重复仍幂等接受', () => {
  const makeEntry = (entityId: string) => ({
    entityType: 'capture' as const,
    entityId,
    op: 'upsert' as const,
    revision: 1,
    hash: `h-${entityId}`,
    windowSeq: 1,
    coveredSeq: 1,
    baseRevision: 0,
    baseHash: null,
    dirtyLogCount: 1,
    localState: null,
  });

  const sentEntries = new Map([
    ['capture:c1', makeEntry('c1')],
    ['capture:c2', makeEntry('c2')],
    ['capture:c3', makeEntry('c3')],
    ['capture:c4', makeEntry('c4')],
    ['capture:c5', makeEntry('c5')],
    ['capture:c6', makeEntry('c6')],
    ['capture:c7', makeEntry('c7')],
  ]);

  const res = quarantinePolicy.reconcilePushBatchResponse({
    sentEntries,
    applied: 4,
    skipped: 3,
    conflicts: [],
    rejected: [],
    itemResults: [
      // c1: applied -> skipped_dependency 矛盾
      { entityType: 'capture', entityId: 'c1', status: 'applied' },
      { entityType: 'capture', entityId: 'c1', status: 'skipped_dependency' },
      // c2: skipped_dependency -> applied 矛盾
      { entityType: 'capture', entityId: 'c2', status: 'skipped_dependency' },
      { entityType: 'capture', entityId: 'c2', status: 'applied' },
      // c3: rejected -> applied 矛盾
      { entityType: 'capture', entityId: 'c3', status: 'rejected' },
      { entityType: 'capture', entityId: 'c3', status: 'applied' },
      // c4: conflict -> applied 矛盾
      { entityType: 'capture', entityId: 'c4', status: 'conflict' },
      { entityType: 'capture', entityId: 'c4', status: 'applied' },
      // c5: 同状态 applied 重复 -> 幂等接受
      { entityType: 'capture', entityId: 'c5', status: 'applied' },
      { entityType: 'capture', entityId: 'c5', status: 'applied' },
      // c6: 同状态 skipped_dependency 重复 -> 幂等归入 unmetDependencyKeys
      { entityType: 'capture', entityId: 'c6', status: 'skipped_dependency' },
      { entityType: 'capture', entityId: 'c6', status: 'skipped_dependency' },
      // c7: 同状态但 remoteRevision 矛盾 -> 归入 unconfirmedKeys
      { entityType: 'capture', entityId: 'c7', status: 'applied', remoteRevision: 1 },
      { entityType: 'capture', entityId: 'c7', status: 'applied', remoteRevision: 2 },
    ],
    baselineOf: () => null,
  });

  assert.deepEqual(res.ackedKeys, ['capture:c5']);
  assert.deepEqual(res.unmetDependencyKeys, ['capture:c6']);
  assert.deepEqual(res.unconfirmedKeys, ['capture:c1', 'capture:c2', 'capture:c3', 'capture:c4', 'capture:c7']);
});

test('I2-13 CE4/CE5/CE6 回归：step2 断连 502 不错写与真实 localSeq、step1/keep_local 失败前零改本地零副本', async () => {
  const cols = syncMod.getSyncTableColumns('attempt');
  const revOf = (c: Database.Database, id: string) => (c.prepare('SELECT revision FROM attempts WHERE id = ?').get(id) as { revision: number }).revision;
  const logCnt = (c: Database.Database) => (c.prepare('SELECT COUNT(*) AS c FROM sync_changelog').get() as { c: number }).c;
  const qCopyCnt = (c: Database.Database) => (c.prepare("SELECT COUNT(*) AS c FROM captures WHERE id LIKE 'cap-quarantine-%'").get() as { c: number }).c;
  const payloadOf = (action: 'apply_via_two_step' | 'keep_local_preserve_remote', q: ReturnType<typeof syncMod.getSyncRemoteConfigView>['quarantinedItems'][number]) => ({
    action, expectedLocalRevision: q.localRevision, expectedRemoteRevision: q.remoteRevision, expectedLocalHash: q.localHash, expectedRemoteHash: q.remoteHash,
  });
  const bumpPushQ = (tA: Database.Database, tB: Database.Database, baseUrl: string, id: string, q0: ReturnType<typeof syncMod.getSyncRemoteConfigView>['quarantinedItems'][number]) => {
    const lRow = dbMod.runWithTenant(tA, () => syncMod.readSyncEntityRow('attempt', id)!);
    const rRow = dbMod.runWithTenant(tB, () => syncMod.readSyncEntityRow('attempt', id)!);
    dbMod.runWithTenant(tA, () => quarantineDb.upsertQuarantineItemInTx({
      serverUrl: baseUrl, direction: 'push', entityType: 'attempt', entityId: id, reasonCode: 'collapsed_attempt_transition', reason: 'remote=2 local=3',
      localRevision: Number(lRow.revision), localState: String(lRow.state), localHash: echoPolicy.hashSyncRow(cols, lRow),
      remoteRevision: Number(rRow.revision), remoteState: String(rRow.state), remoteHash: echoPolicy.hashSyncRow(cols, rRow), remoteSnapshot: rRow,
      baseRevision: q0.baseRevision, baseHash: q0.baseHash, windowSeq: q0.windowSeq, coveredSourceSeq: q0.coveredSourceSeq,
    }));
    return dbMod.runWithTenant(tA, () => syncMod.getSyncRemoteConfigView()).quarantinedItems[0]!;
  };

  // CE4-A + CE4-B: step2 断连 502 不覆写远端快照且 localSeq 为真实 seq；明确 409 拒绝则更新为 step1Rev/'todo'
  for (const mode of ['drop', 'reject409'] as const) {
    const tA = dbMod.openTenant(path.join(testRoot, `i2-13-ce4-${mode}-a.sqlite`));
    const tB = dbMod.openTenant(path.join(testRoot, `i2-13-ce4-${mode}-b.sqlite`));
    let armed = false;
    const { server, baseUrl } = await startDualTenantServer(tB, {
      onPush: (changes, runReal) => {
        if (armed && changes.some((c) => c.entityId === 'att-ce4' && c.data?.state === 'in_progress')) {
          armed = false;
          if (mode === 'drop') { runReal(); return { drop: true }; }
          return { statusCode: 409, body: { error: 'step2_rejected' } };
        }
        return { body: runReal() };
      },
    });
    try {
      configureClient(tA, baseUrl);
      dbMod.runWithTenant(tA, () => seedAttempt(tA, 'cap-ce4', 'att-ce4', 'done', '基线'));
      assert.equal((await dbMod.runWithTenant(tA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tA, () => syncMod.runSyncNow())).ok, true);
      dbMod.runWithTenant(tA, () => {
        attemptWrites.updateAttempt('att-ce4', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-ce4', 2, 'in_progress', NOW + 2000, { resultText: '本地v3' });
      });
      assert.equal((await dbMod.runWithTenant(tA, () => syncMod.runSyncNow())).ok, true);
      const q = dbMod.runWithTenant(tA, () => syncMod.getSyncRemoteConfigView()).quarantinedItems[0]!;
      const seqBefore = dbMod.runWithTenant(tA, () => baselinesDb.getLatestLocalSeqForEntity('attempt', 'att-ce4'));
      const logBefore = logCnt(tA);
      armed = true;
      const res = await dbMod.runWithTenant(tA, () => syncMod.executeSyncQuarantineAction(q.id, payloadOf('apply_via_two_step', q)));
      assert.equal(revOf(tA, 'att-ce4'), 3);
      assert.equal(logCnt(tA), logBefore);
      const baseRow = tA.prepare("SELECT acked_revision, acked_local_seq FROM sync_entity_baselines WHERE entity_type='attempt' AND entity_id='att-ce4'").get() as { acked_revision: number; acked_local_seq: number };
      assert.equal(baseRow.acked_revision, 2);
      assert.equal(baseRow.acked_local_seq, seqBefore);
      assert.notEqual(baseRow.acked_local_seq, q.baseRevision);
      const qAfter = res.status.quarantinedItems[0]!;
      if (mode === 'drop') {
        assert.equal(res.statusCode, 502);
        assert.equal(res.code, 'two_step_push_step2_network_error');
        assert.equal(qAfter.remoteRevision, 1, 'step2 断连绝不可覆写 remote_revision 为旧 step1Rev');
        assert.equal(qAfter.remoteState, 'done', 'step2 断连绝不可覆写 remote_state 为 todo');
        assert.match(qAfter.lastResult ?? '', /第二步网络中断或回包丢失.*重新校验并重试/);
      } else {
        assert.equal(res.statusCode, 409);
        assert.equal(res.code, 'two_step_push_step2_failed');
        assert.equal(qAfter.remoteRevision, 2);
        assert.equal(qAfter.remoteState, 'todo');
      }
    } finally {
      await closeServer(server);
    }
  }

  // CE5: localRev(3) <= remoteRev(2)+1 时 step1 失败不改本地 rev/changelog；原 expectedLocalRevision 重试收敛且双端哈希一致
  {
    const tA = dbMod.openTenant(path.join(testRoot, 'i2-13-ce5-a.sqlite'));
    const tB = dbMod.openTenant(path.join(testRoot, 'i2-13-ce5-b.sqlite'));
    let rejectStep1 = false;
    const { server, baseUrl } = await startDualTenantServer(tB, {
      onPush: (changes, runReal) => (rejectStep1 && changes.some((c) => c.entityId === 'att-ce5' && c.data?.state === 'todo')
        ? (rejectStep1 = false, { statusCode: 409, body: { error: 'step1_fail' } })
        : { body: runReal() }),
    });
    try {
      configureClient(tA, baseUrl);
      dbMod.runWithTenant(tA, () => seedAttempt(tA, 'cap-ce5', 'att-ce5', 'done', '基线'));
      assert.equal((await dbMod.runWithTenant(tA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tA, () => syncMod.runSyncNow())).ok, true);
      dbMod.runWithTenant(tA, () => {
        attemptWrites.updateAttempt('att-ce5', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-ce5', 2, 'in_progress', NOW + 2000, { resultText: 'ce5v3' });
      });
      assert.equal((await dbMod.runWithTenant(tA, () => syncMod.runSyncNow())).ok, true);
      dbMod.runWithTenant(tB, () => attemptWrites.updateAttempt('att-ce5', 1, 'done', NOW + 2500, { resultText: 'ce5远端v2' }));
      const q = bumpPushQ(tA, tB, baseUrl, 'att-ce5', dbMod.runWithTenant(tA, () => syncMod.getSyncRemoteConfigView()).quarantinedItems[0]!);
      const logBefore = logCnt(tA);
      rejectStep1 = true;
      const failRes = await dbMod.runWithTenant(tA, () => syncMod.executeSyncQuarantineAction(q.id, payloadOf('apply_via_two_step', q)));
      assert.equal(failRes.statusCode, 409);
      assert.equal(failRes.code, 'two_step_push_step1_failed');
      assert.equal(revOf(tA, 'att-ce5'), 3, 'step1 失败后本地 revision 绝不可提前递增');
      assert.equal(logCnt(tA), logBefore);

      const okRes = await dbMod.runWithTenant(tA, () => syncMod.executeSyncQuarantineAction(q.id, payloadOf('apply_via_two_step', q)));
      assert.equal(okRes.statusCode, 200, okRes.message);
      const rowA = dbMod.runWithTenant(tA, () => syncMod.readSyncEntityRow('attempt', 'att-ce5')!);
      const rowB = dbMod.runWithTenant(tB, () => syncMod.readSyncEntityRow('attempt', 'att-ce5')!);
      assert.equal(rowA.revision, 4);
      assert.equal(rowB.revision, 4);
      assert.equal(rowA.updated_at, rowB.updated_at);
      assert.equal(echoPolicy.hashSyncRow(cols, rowA), echoPolicy.hashSyncRow(cols, rowB));
      assert.equal(okRes.status.quarantinedCount, 0);
    } finally {
      await closeServer(server);
    }
  }

  // CE6: keep_local_preserve_remote 失败（409 与 502 断连）零副本零改本地；恢复后原子收敛且双端哈希一致
  {
    const tA = dbMod.openTenant(path.join(testRoot, 'i2-13-ce6-a.sqlite'));
    const tB = dbMod.openTenant(path.join(testRoot, 'i2-13-ce6-b.sqlite'));
    let pushMode: 'normal' | 'reject409' | 'drop' = 'normal';
    const { server, baseUrl } = await startDualTenantServer(tB, {
      onPush: (changes, runReal) => {
        if (changes.some((c) => c.entityId === 'att-ce6')) {
          if (pushMode === 'reject409') return { statusCode: 409, body: { error: 'ce6_reject' } };
          if (pushMode === 'drop') return { drop: true };
        }
        return { body: runReal() };
      },
    });
    try {
      configureClient(tA, baseUrl);
      dbMod.runWithTenant(tB, () => seedAttempt(tB, 'cap-ce6', 'att-ce6', 'done', '保留本地'));
      assert.equal((await dbMod.runWithTenant(tA, () => syncMod.runSyncNow())).ok, true);
      dbMod.runWithTenant(tB, () => {
        attemptWrites.updateAttempt('att-ce6', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-ce6', 2, 'in_progress', NOW + 2000, { resultText: '远端备注' });
      });
      assert.equal((await dbMod.runWithTenant(tA, () => syncMod.runSyncNow())).ok, true);
      const q = dbMod.runWithTenant(tA, () => syncMod.getSyncRemoteConfigView()).quarantinedItems[0]!;
      const revBefore = revOf(tA, 'att-ce6');
      const logBefore = logCnt(tA);

      for (const [mode, status, code] of [['reject409', 409, 'keep_local_push_failed'], ['drop', 502, 'keep_local_push_network_error']] as const) {
        pushMode = mode;
        const r = await dbMod.runWithTenant(tA, () => syncMod.executeSyncQuarantineAction(q.id, payloadOf('keep_local_preserve_remote', q)));
        assert.equal(r.statusCode, status);
        assert.equal(r.code, code);
        assert.equal(revOf(tA, 'att-ce6'), revBefore);
        assert.equal(logCnt(tA), logBefore);
        assert.equal(qCopyCnt(tA), 0);
        assert.equal(r.status.quarantinedItems[0]!.preservedCopyId, null);
      }

      pushMode = 'normal';
      const okRes = await dbMod.runWithTenant(tA, () => syncMod.executeSyncQuarantineAction(q.id, payloadOf('keep_local_preserve_remote', q)));
      assert.equal(okRes.statusCode, 200, okRes.message);
      assert.ok(okRes.preservedCopyId);
      assert.equal(qCopyCnt(tA), 1);
      assert.equal(okRes.status.quarantinedCount, 0);
      const rowA = dbMod.runWithTenant(tA, () => syncMod.readSyncEntityRow('attempt', 'att-ce6')!);
      const rowB = dbMod.runWithTenant(tB, () => syncMod.readSyncEntityRow('attempt', 'att-ce6')!);
      assert.equal(rowA.revision, rowB.revision);
      assert.equal(rowA.updated_at, rowB.updated_at);
      assert.equal(echoPolicy.hashSyncRow(cols, rowA), echoPolicy.hashSyncRow(cols, rowB));
    } finally {
      await closeServer(server);
    }
  }
});
