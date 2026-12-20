/**
 * SHINIAN-ARCH-001H · ARCH-001G 剩余风险独立复审与实证回归。
 *
 * 本套件不放宽既有状态机或任何安全机制，用于实证记录 ARCH-001G 后的边界与 ARCH-001I.2 的隔离恢复保障：
 *   R1-Push  离线中间态丢失（done → todo → in_progress）在 Push 方向：隔离写失败时游标不可越过；
 *            正常同步时绝不非法直跳、可靠持久化隔离、状态明确为 attention、游标安全推进且超 500 合法记录不再队头阻塞、重开库仍保留隔离；
 *   R1-Pull  离线中间态丢失在 Pull 方向：隔离写失败时整页原子回滚；
 *            正常同步时绝不非法直跳、可靠持久化隔离、同页合法兄弟笔记与反向推送畅通、重开库仍保留隔离；
 *   R2-FTS   FTS 增量追踪完整性边界：外部直连修改本地表穿透聚合签名（仅深检可见）与
 *            外部直连 DELETE FROM captures 外键级联删除 attempts 的索引残留；
 *   R3-Guard attemptStateGuard TEMP 触发器对应用连接生效、对外部独立 SQLite 连接不生效。
 */

import { NOW, attemptRow, captureRow, closeHarness, testRoot } from '../_harness.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import Database from 'better-sqlite3';

const dbMod = await import('../../../src/db/db.ts');
const syncMod = await import('../../../src/server/syncEngineService.ts');
const attemptWrites = await import('../../../src/db/attemptWrites.ts');
const ftsMod = await import('../../../src/server/ftsSearchService.ts');

let syncServer: http.Server | null = null;

after(async () => {
  if (syncServer) {
    await new Promise<void>((resolve) => syncServer!.close(() => resolve()));
    syncServer = null;
  }
  closeHarness();
});

async function startDualTenantSyncServer(
  tenantB: Database.Database,
  expectedToken: string,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${expectedToken}`) {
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
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

test('R1-Push 双租户真实同步：离线 done → todo → in_progress 绝不非法直跳，隔离写失败不可越过，成功隔离后解除超 500 队头阻塞并在重开库后保留', async () => {
  const pathA = path.join(testRoot, 'r1-push-device-a.sqlite');
  const tenantA = dbMod.openTenant(pathA);
  const tenantB = dbMod.openTenant(path.join(testRoot, 'r1-push-device-b.sqlite'));
  const token = 'shn_synthetic_arch001h_dual_tenant_sync_token';
  const started = await startDualTenantSyncServer(tenantB, token);
  syncServer = started.server;

  try {
    // 1) 配置设备 A 指向设备 B，同步创建初始 capture + attempt(done, rev=1)
    dbMod.runWithTenant(tenantA, () => {
      syncMod.updateSyncRemoteConfig({
        enabled: true,
        serverUrl: started.baseUrl,
        token,
        allowLocal: true,
        deviceName: 'Device-A',
        resetCursors: true,
      });
      tenantA
        .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
        .run('cap-r1', '离线状态机测试母念头', 'thought', NOW, NOW);
      attemptWrites.insertAttempt({
        id: 'att-r1',
        captureId: 'cap-r1',
        step: '验证双端同步状态机',
        state: 'done',
        origin: 'manual',
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW,
      });
    });

    const initialSync = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(initialSync.ok, true, initialSync.message);
    // 二次稳态同步：追平设备 A 的 last_pulled_seq，避免阶段一 Pull 拉回自己刚推送到云端的旧 done 回声
    const steadySync = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(steadySync.ok, true, steadySync.message);
    assert.equal(
      (tenantB.prepare('SELECT state FROM attempts WHERE id = ?').get('att-r1') as { state: string } | undefined)?.state,
      'done',
      '同步基线后设备 B 应处于 done',
    );
    const cursorBeforeOffline = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq;
    assert.ok(cursorBeforeOffline > 0);

    // 2) 设备 A 离线依次执行合法两步转换：done → todo (rev 2) → in_progress (rev 3)
    dbMod.runWithTenant(tenantA, () => {
      const r1 = attemptWrites.updateAttempt('att-r1', 1, 'todo', NOW + 1000);
      assert.equal(r1.changes, 1);
      const r2 = attemptWrites.updateAttempt('att-r1', 2, 'in_progress', NOW + 2000);
      assert.equal(r2.changes, 1);
    });
    assert.equal(
      (tenantA.prepare('SELECT state, revision FROM attempts WHERE id = ?').get('att-r1') as { state: string }).state,
      'in_progress',
    );

    // 2.5) 隔离写失败保护：若 sync_quarantine_items 落盘失败，整批提交回滚，游标绝不可越过
    tenantA.exec(`
      CREATE TEMP TRIGGER fail_r1_push_quarantine_insert
      BEFORE INSERT ON sync_quarantine_items
      BEGIN
        SELECT RAISE(ABORT, 'injected_r1_push_quarantine_write_failure');
      END;
    `);
    try {
      const writeFail = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(writeFail.ok, false, '隔离写入失败必须中止本次推送提交');
      assert.equal(
        dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq,
        cursorBeforeOffline,
        '隔离写入失败时推送游标严禁推进',
      );
      assert.equal(
        (tenantA.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c,
        0,
        '失败事务必须完整回滚，不留脏隔离行',
      );
    } finally {
      tenantA.exec('DROP TRIGGER IF EXISTS temp.fail_r1_push_quarantine_insert');
    }

    // 3) 设备 A 正常联网同步：设备 B 仍拒绝 done → in_progress；设备 A 可靠持久化隔离并推进游标，状态为 attention
    const quarantinedRun = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(quarantinedRun.ok, true, quarantinedRun.message);
    assert.equal(quarantinedRun.quarantined, 1);
    const viewAfterQ = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
    assert.ok(viewAfterQ.lastPushedSeq > cursorBeforeOffline, '可靠隔离后推送游标应安全推进');
    assert.equal(viewAfterQ.lastSyncStatus, 'attention', '存在待处理隔离项时严禁伪装成 ok');
    assert.equal(viewAfterQ.quarantinedCount, 1);
    assert.equal(viewAfterQ.quarantinedItems[0]?.entityId, 'att-r1');
    assert.equal(viewAfterQ.quarantinedItems[0]?.direction, 'push');
    assert.equal(viewAfterQ.quarantinedItems[0]?.reasonCode, 'collapsed_attempt_transition');
    assert.equal(viewAfterQ.quarantinedItems[0]?.localState, 'in_progress');
    assert.equal(viewAfterQ.quarantinedItems[0]?.remoteState, 'done');
    assert.equal(
      (tenantB.prepare('SELECT state, revision FROM attempts WHERE id = ?').get('att-r1') as { state: string; revision: number }).state,
      'done',
      '设备 B 状态机未被放宽，仍停留在 done',
    );
    assert.equal(
      (tenantA.prepare('SELECT state, revision FROM attempts WHERE id = ?').get('att-r1') as { state: string; revision: number }).state,
      'in_progress',
      '设备 A 本地版本完整保留',
    );
    const baselineAtt = tenantA
      .prepare("SELECT acked_revision FROM sync_entity_baselines WHERE entity_type = 'attempt' AND entity_id = 'att-r1' LIMIT 1")
      .get() as { acked_revision: number | null } | undefined;
    assert.equal(baselineAtt?.acked_revision, 1, '隔离记录绝不可污染 acked 基线');

    // 4) 后续新增合法记录（窗口 ≤ 500 内）：设备 B 正常写入，游标继续推进且不再无限重推被隔离项
    dbMod.runWithTenant(tenantA, () => {
      tenantA
        .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
        .run('cap-within-500', '窗口内的合法新笔记', 'thought', NOW + 3000, NOW + 3000);
    });
    const afterWithin = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(afterWithin.ok, true, afterWithin.message);
    assert.equal(afterWithin.pushed, 1, '仅推送新增合法笔记，不重推已隔离项');
    assert.ok(
      dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq > viewAfterQ.lastPushedSeq,
    );
    assert.ok(tenantB.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-within-500'));

    // 连续再次同步：零重复推送、隔离保持 1 条且状态不冲刷为 ok
    const idleRepeat = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(idleRepeat.ok, true, idleRepeat.message);
    assert.equal(idleRepeat.pushed, 0);
    assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastSyncStatus, 'attention');
    assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).quarantinedCount, 1);

    // 5) 超过 LIMIT 500 的合法记录全部畅通送达设备 B（彻底解除队头阻塞）
    dbMod.runWithTenant(tenantA, () => {
      const stmt = tenantA.prepare(
        'INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
      );
      tenantA.transaction(() => {
        for (let i = 0; i < 505; i += 1) {
          stmt.run(`cap-fill-${i}`, `填充记录 ${i}`, 'thought', NOW + 4000 + i, NOW + 4000 + i);
        }
        stmt.run('cap-beyond-500', '第 500 条之后的合法记录', 'thought', NOW + 9999, NOW + 9999);
      })();
    });
    const over500 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(over500.ok, true, over500.message);
    assert.equal(over500.pushed, 506);
    assert.ok(
      tenantB.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-beyond-500'),
      '超过 LIMIT 500 之后的全部合法记录均必须顺利送达设备 B',
    );
    assert.equal(
      (tenantB.prepare("SELECT COUNT(*) AS c FROM captures WHERE id LIKE 'cap-fill-%'").get() as { c: number }).c,
      505,
    );

    // 6) 重开独立连接验证隔离记录持久保留、不丢不重、状态诚实保持 attention
    const reopenedA = new Database(pathA);
    reopenedA.pragma('foreign_keys = ON');
    try {
      const viewReopened = dbMod.runWithTenant(reopenedA, () => syncMod.getSyncRemoteConfigView());
      assert.equal(viewReopened.quarantinedCount, 1);
      assert.equal(viewReopened.quarantinedItems[0]?.entityId, 'att-r1');
      assert.equal(viewReopened.lastSyncStatus, 'attention');
      const syncReopened = await dbMod.runWithTenant(reopenedA, () => syncMod.runSyncNow());
      assert.equal(syncReopened.ok, true);
      assert.equal(syncReopened.pushed, 0);
      assert.equal(
        (reopenedA.prepare('SELECT state, revision FROM attempts WHERE id = ?').get('att-r1') as { state: string; revision: number }).state,
        'in_progress',
      );
    } finally {
      reopenedA.close();
    }
  } finally {
    await new Promise<void>((resolve) => started.server.close(() => resolve()));
    syncServer = null;
  }
});

test('R1-Pull 双租户真实同步：云端离线 done → todo → in_progress 绝不非法直跳，隔离写失败整页回滚，成功隔离后同页兄弟与反向推送畅通并跨重启保留', async () => {
  const pathA = path.join(testRoot, 'r1-pull-device-a.sqlite');
  const tenantA = dbMod.openTenant(pathA);
  const tenantB = dbMod.openTenant(path.join(testRoot, 'r1-pull-device-b.sqlite'));
  const token = 'shn_synthetic_arch001h_dual_tenant_pull_token';
  const started = await startDualTenantSyncServer(tenantB, token);
  syncServer = started.server;

  try {
    dbMod.runWithTenant(tenantB, () => {
      tenantB
        .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
        .run('cap-pull-r1', '云端母念头', 'thought', NOW, NOW);
      attemptWrites.insertAttempt({
        id: 'att-pull-r1',
        captureId: 'cap-pull-r1',
        step: '云端先完成再重开',
        state: 'done',
        origin: 'manual',
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW,
      });
    });

    dbMod.runWithTenant(tenantA, () => {
      syncMod.updateSyncRemoteConfig({
        enabled: true,
        serverUrl: started.baseUrl,
        token,
        allowLocal: true,
        deviceName: 'Device-A-Pull',
        resetCursors: true,
      });
    });
    const first = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(first.ok, true, first.message);
    const pulledBefore = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPulledSeq;

    // 设备 B 执行合法两步：done → todo → in_progress，并顺带新建一条合法笔记
    dbMod.runWithTenant(tenantB, () => {
      attemptWrites.updateAttempt('att-pull-r1', 1, 'todo', NOW + 1000);
      attemptWrites.updateAttempt('att-pull-r1', 2, 'in_progress', NOW + 2000);
      tenantB
        .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
        .run('cap-pull-sibling', '同页合法兄弟笔记', 'thought', NOW + 3000, NOW + 3000);
    });

    // 1) 隔离写失败保护：写 sync_quarantine_items 失败必须整页原子回滚，游标和兄弟笔记均不提交
    tenantA.exec(`
      CREATE TEMP TRIGGER fail_r1_pull_quarantine_insert
      BEFORE INSERT ON sync_quarantine_items
      BEGIN
        SELECT RAISE(ABORT, 'injected_r1_pull_quarantine_write_failure');
      END;
    `);
    try {
      const pullWriteFail = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(pullWriteFail.ok, false, 'Pull 隔离写失败必须触发整页原子回滚');
      assert.equal(
        dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPulledSeq,
        pulledBefore,
        '回滚后 Pull 游标必须保持原值',
      );
      assert.equal(
        tenantA.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-pull-sibling'),
        undefined,
        '整页回滚后同页兄弟笔记不得半提交',
      );
      assert.equal(
        (tenantA.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c,
        0,
      );
    } finally {
      tenantA.exec('DROP TRIGGER IF EXISTS temp.fail_r1_pull_quarantine_insert');
    }

    // 2) 正常拉取：att-pull-r1 仍停留在 done（未非法直跳），可靠持久化隔离，同页兄弟笔记正常送达
    const pullOk = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(pullOk.ok, true, pullOk.message);
    assert.equal(pullOk.quarantined, 1);
    const viewAfter = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
    assert.ok(viewAfter.lastPulledSeq > pulledBefore, '可靠隔离后拉取游标应安全推进');
    assert.equal(viewAfter.lastSyncStatus, 'attention');
    assert.equal(viewAfter.quarantinedCount, 1);
    assert.equal(viewAfter.quarantinedItems[0]?.entityId, 'att-pull-r1');
    assert.equal(viewAfter.quarantinedItems[0]?.direction, 'pull');
    assert.equal(viewAfter.quarantinedItems[0]?.reasonCode, 'collapsed_attempt_transition');
    assert.equal(
      (tenantA.prepare('SELECT state, revision FROM attempts WHERE id = ?').get('att-pull-r1') as { state: string; revision: number }).state,
      'done',
      '设备 A 状态机未被放宽，仍保持 done v1',
    );
    assert.ok(
      tenantA.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-pull-sibling'),
      '同页无依赖合法兄弟笔记必须顺利到达设备 A',
    );

    // 3) 重开独立连接并反向推送一条本地新笔记：确认隔离持久化且反向推送畅通
    const reopenedA = new Database(pathA);
    reopenedA.pragma('foreign_keys = ON');
    try {
      dbMod.runWithTenant(reopenedA, () => {
        reopenedA
          .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
          .run('cap-reverse-from-a', '隔离后从设备 A 反向推送的笔记', 'thought', NOW + 5000, NOW + 5000);
      });
      const reverseSync = await dbMod.runWithTenant(reopenedA, () => syncMod.runSyncNow());
      assert.equal(reverseSync.ok, true, reverseSync.message);
      assert.equal(reverseSync.pushed, 1);
      assert.ok(tenantB.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-reverse-from-a'));
      const viewReopened = dbMod.runWithTenant(reopenedA, () => syncMod.getSyncRemoteConfigView());
      assert.equal(viewReopened.quarantinedCount, 1);
      assert.equal(viewReopened.lastSyncStatus, 'attention');
    } finally {
      reopenedA.close();
    }
  } finally {
    await new Promise<void>((resolve) => started.server.close(() => resolve()));
    syncServer = null;
  }
});

test('R2-FTS 增量追踪完整性边界：验证结构性保障 vs 仅依赖签名兜底/深检路径', () => {
  const dbPath = path.join(testRoot, 'r2-fts-boundary.sqlite');
  const appConn = dbMod.openTenant(dbPath);

  dbMod.runWithTenant(appConn, () => {
    appConn
      .prepare('INSERT INTO resources (id, title, resource_type, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
      .run('res-1', '资料标题', 'text', NOW, NOW);
    appConn
      .prepare('INSERT INTO resource_chunks (id, resource_id, ordinal, text, created_at) VALUES (?, ?, 0, ?, ?)')
      .run('chk-1', 'res-1', '原始切片词条alpha', NOW);
    appConn
      .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
      .run('cap-cascade', '级联删除母念头', 'thought', NOW, NOW);
    attemptWrites.insertAttempt({
      id: 'att-cascade',
      captureId: 'cap-cascade',
      step: '子实践独有关键词zebra',
      state: 'todo',
      origin: 'manual',
      revision: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });
    appConn
      .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
      .run('cap-pk-old', '换键测试词条quasar', 'thought', NOW, NOW);
    ftsMod.refreshChangedFtsDocuments();
    assert.equal(ftsMod.checkFtsConsistency().ok, true);
  });

  // 外部独立 SQLite 连接（不经过 openTenantConn，无 TEMP 触发器）
  const external = new Database(dbPath);
  try {
    external.pragma('foreign_keys = ON');
    // 场景 A：原地更新 resource_chunks.text（不改 chunk 行数，不改父表 updated_at/revision）
    external.prepare('UPDATE resource_chunks SET text = ? WHERE id = ?').run('外部修改词条omega', 'chk-1');
    // 场景 B：开启外键下直接 DELETE FROM captures，验证 SQLite 3.54 外键级联是否触发 0029 持久清理触发器
    external.prepare('DELETE FROM captures WHERE id = ?').run('cap-cascade');
    // 场景 C：外部连接原地修改 captures 主键 ID（无 TEMP 触发器登记旧键，0031 仅记 NEW.id）
    external.prepare('UPDATE captures SET id = ? WHERE id = ?').run('cap-pk-new', 'cap-pk-old');
  } finally {
    external.close();
  }

  dbMod.runWithTenant(appConn, () => {
    ftsMod.refreshChangedFtsDocuments();
    assert.equal(ftsMod.getFtsIndexStats().maintenance?.status, 'ok');

    // 场景 B 结论：开启外键时 SQLite 3.54 的 ON DELETE CASCADE 触发了持久 fts_cleanup_on_attempts_delete（结构性保障）
    assert.equal(appConn.prepare('SELECT 1 FROM attempts WHERE id = ?').get('att-cascade'), undefined);
    assert.equal(
      appConn.prepare("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'zebra'").all().length,
      0,
      '外键开启时 0029 持久触发器随 ON DELETE CASCADE 原子清理子实践索引',
    );

    // 场景 A 结论：外部连接原地改 resource_chunks.text 穿透增量队列和聚合签名（仅深检可见）
    const sigChangedResource = ftsMod.ensureFtsSynced(['resource']);
    assert.equal(sigChangedResource, 0, '原地更新 resource_chunks.text 穿透 resource 聚合签名');
    assert.equal(
      appConn.prepare("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'omega'").all().length,
      0,
      '新词 omega 在未全量重建前不可搜',
    );

    // 场景 C 结论：外部连接换主键未触发 TEMP 触发器，仅靠增量刷新后旧键 capture:cap-pk-old 仍残留
    assert.equal(
      appConn.prepare("SELECT doc_key FROM search_fts_docs WHERE doc_key = 'capture:cap-pk-old'").all().length,
      1,
      '外部连接换键仅增量刷新会残留旧键',
    );

    // 只读深检 checkFtsConsistency() 精准检出全部 2 处不一致（resource:res-1 词项漂移 + capture:cap-pk-old 残留键）
    const deepCheck = ftsMod.checkFtsConsistency();
    assert.equal(deepCheck.ok, false);
    assert.equal(deepCheck.mismatched, 2);

    // 全量重建恢复完全一致
    ftsMod.rebuildFtsIndex();
    assert.equal(ftsMod.checkFtsConsistency().ok, true);
    assert.equal(
      appConn.prepare("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH 'omega'").all().length,
      1,
    );
    assert.equal(
      appConn.prepare("SELECT doc_key FROM search_fts_docs WHERE doc_key = 'capture:cap-pk-old'").all().length,
      0,
    );
  });
});

test('R3-Guard attemptStateGuard TEMP 触发器保护应用连接，但无法约束外部独立 SQLite 连接', () => {
  const dbPath = path.join(testRoot, 'r3-temp-guard-boundary.sqlite');
  const appConn = dbMod.openTenant(dbPath);

  dbMod.runWithTenant(appConn, () => {
    appConn
      .prepare('INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
      .run('cap-g', '守卫边界测试', 'thought', NOW, NOW);
    attemptWrites.insertAttempt({
      id: 'att-g',
      captureId: 'cap-g',
      step: '测试连接级触发器边界',
      state: 'done',
      origin: 'manual',
      revision: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });

    // 应用连接内：原生非法状态转换立即被 TEMP 触发器拦截
    assert.throws(
      () => appConn.prepare("UPDATE attempts SET state = 'in_progress' WHERE id = ?").run('att-g'),
      /attempt_state_invalid/,
      '应用租户连接内 TEMP 触发器必须拦住 done → in_progress',
    );
  });

  // 外部独立 SQLite 连接：无 TEMP 触发器，SQLite 自身不会拦截
  const external = new Database(dbPath);
  try {
    external.prepare("UPDATE attempts SET state = 'in_progress' WHERE id = ?").run('att-g');
    const row = external.prepare('SELECT state FROM attempts WHERE id = ?').get('att-g') as { state: string };
    assert.equal(row.state, 'in_progress', '外部独立连接未加载 TEMP 触发器，属已知边界');
  } finally {
    external.close();
  }
});
