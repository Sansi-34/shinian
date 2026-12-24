/**
 * SHINIAN-ARCH-001I.1.1 · 本机冲突处理单事务原子提交回归套件（Part 1：A01 ~ A12）。
 *
 * 覆盖：
 *   A01 ~ A08  完整迁入独立复查脚本 repro-i1.mjs 的 8 个场景：
 *              pull-control / push-control / pull-copy / push-copy /
 *              pull-record / push-record / pull-delete / push-delete
 *              （含另开只读连接验证已提交持久化状态 + 报错后断开重连 + 两次重试幂等收敛）
 *   A09        远端删父记录（capture）级联未推子实践（attempt）时的副本/冲突写失败回滚与重连恢复
 *   A10        Pull 同页多项（无冲突新记录 + 冲突记录）写入失败时整页原子回滚，无半页提交
 *   A11        冲突登记后游标写入失败（Pull 推进与 Push 推进双方向）整批原子回滚与重试收敛
 *   A12        FTS 增量投影失败仍保持可观测（status='failed'、不泄露正文）且可恢复，不回滚已提交业务/冲突
 *
 * 隔离纪律：严格使用 tests/arch001/_harness.ts 与 os.tmpdir() 合成租户库及本机回环 Fastify，
 * 绝不触碰真实用户库。
 */

import { NOW, closeHarness, testRoot } from '../_harness.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { listenFastifyFixture } from '../../loopbackHttp.ts';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';

const dbMod = await import('../../../src/db/db.ts');
const syncMod = await import('../../../src/server/syncEngineService.ts');
const writer = await import('../../../src/db/attemptWrites.ts');
const tokens = await import('../../../src/server/agentTokenService.ts');
const ftsMod = await import('../../../src/server/ftsSearchService.ts');
const { registerSyncRoutes } = await import('../../../src/server/syncRoutes.ts');

const activeHosts = new Set<FastifyInstance>();

after(async () => {
  for (const host of [...activeHosts]) {
    await host.close();
    activeHosts.delete(host);
  }
  closeHarness();
});

interface PeerPair {
  aPath: string;
  bPath: string;
  a: Database.Database;
  b: Database.Database;
  host: FastifyInstance;
  baseUrl: string;
  token: string;
  requests: Array<{
    op: string;
    baseRevision: number | null;
    hasBaseHash: boolean;
    revision: number | undefined;
    race: boolean;
  }>;
  setPushRace: (fn: (() => void) | null) => void;
  reconnectA: () => Database.Database;
  close: () => Promise<void>;
}

async function createPeerPair(label: string): Promise<PeerPair> {
  const aPath = path.join(testRoot, `i11-atom-${label}-a.sqlite`);
  const bPath = path.join(testRoot, `i11-atom-${label}-b.sqlite`);
  dbMod.closeAllDatabases();
  dbMod.initDatabase({ tenantDbPath: aPath });
  let a = dbMod.openTenant(aPath);
  let b = dbMod.openTenant(bPath);

  const token = dbMod.runWithTenant(
    b,
    () => tokens.createAgentToken({ name: `I.1.1 ${label}`, scopes: ['sync', 'read', 'write', 'delete'] }).secretToken,
  );

  let raceHook: (() => void) | null = null;
  const requests: PeerPair['requests'] = [];
  const host = Fastify({ logger: false });
  host.decorateRequest('agentToken', null);
  host.decorateRequest('session', null);
  host.addHook('onRequest', async (req) => {
    dbMod.enterTenant(b);
    req.agentToken = tokens.authenticateAgentToken(req.headers.authorization?.slice(7));
    assert.ok(req.agentToken);
  });
  host.addHook('preHandler', async (req) => {
    if (req.method !== 'POST' || req.url !== '/api/agent/v1/sync/push') return;
    const body = req.body as { changes?: Array<Record<string, unknown>> } | undefined;
    for (const change of body?.changes ?? []) {
      if (change.entityType === 'attempt' && change.entityId === 'a') {
        requests.push({
          op: String(change.op),
          baseRevision: change.baseRevision === undefined || change.baseRevision === null ? null : Number(change.baseRevision),
          hasBaseHash: Boolean(change.baseHash),
          revision: change.revision === undefined ? undefined : Number(change.revision),
          race: Boolean(raceHook),
        });
      }
    }
    if (raceHook) {
      const fn = raceHook;
      raceHook = null;
      fn();
    }
  });
  registerSyncRoutes(host);
  await listenFastifyFixture(host);
  activeHosts.add(host);
  const addr = host.server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  dbMod.runWithTenant(a, () => {
    syncMod.updateSyncRemoteConfig({
      enabled: true,
      serverUrl: baseUrl,
      token,
      allowLocal: true,
      deviceName: 'A',
      resetCursors: true,
    });
  });

  return {
    aPath,
    bPath,
    get a() {
      return a;
    },
    get b() {
      return b;
    },
    host,
    baseUrl,
    token,
    requests,
    setPushRace: (fn) => {
      raceHook = fn;
    },
    reconnectA: () => {
      dbMod.closeAllDatabases();
      dbMod.initDatabase({ tenantDbPath: aPath });
      a = dbMod.openTenant(aPath);
      b = dbMod.openTenant(bPath);
      return a;
    },
    close: async () => {
      activeHosts.delete(host);
      await host.close();
      dbMod.closeAllDatabases();
    },
  };
}

function seedSteadyState(pair: PeerPair, step = 'test', resultText = 'original'): void {
  dbMod.runWithTenant(pair.a, () => {
    pair.a
      .prepare("INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES ('c', 'test', 'thought', 1, ?, ?)")
      .run(NOW, NOW);
    writer.insertAttempt({
      id: 'a',
      captureId: 'c',
      step,
      state: 'done',
      resultText,
      revision: 1,
      createdAt: NOW,
      updatedAt: NOW,
    });
  });
}

function readAttempt(conn: Database.Database, id = 'a') {
  return (
    (conn.prepare('SELECT state, revision, result_text FROM attempts WHERE id = ?').get(id) as
      | { state: string; revision: number; result_text: string | null }
      | undefined) ?? null
  );
}

function readConflictCopies(conn: Database.Database, needle = 'local-edit') {
  return conn
    .prepare("SELECT id, instr(raw_text, ?) > 0 AS hasLocal FROM captures WHERE id LIKE 'cap-conflict-%' ORDER BY id")
    .all(needle) as Array<{ id: string; hasLocal: number }>;
}

function readBaseline(conn: Database.Database, entityType = 'attempt', entityId = 'a') {
  return (
    (conn
      .prepare(
        'SELECT acked_op, acked_revision, acked_local_seq, pending_push_revision FROM sync_entity_baselines WHERE entity_type = ? AND entity_id = ?',
      )
      .get(entityType, entityId) as
      | {
          acked_op: string | null;
          acked_revision: number | null;
          acked_local_seq: number | null;
          pending_push_revision: number | null;
        }
      | undefined) ?? null
  );
}

function assertReadonlyCommittedMatch(pair: PeerPair, expectedLocal: ReturnType<typeof readAttempt>, expectedConflicts: number, expectedCopies: ReturnType<typeof readConflictCopies>) {
  const observer = new Database(pair.aPath, { readonly: true, fileMustExist: true });
  try {
    assert.deepEqual(readAttempt(observer), expectedLocal);
    const conflictCount = (observer.prepare('SELECT COUNT(*) AS n FROM sync_conflicts').get() as { n: number }).n;
    assert.equal(conflictCount, expectedConflicts);
    assert.deepEqual(readConflictCopies(observer), expectedCopies);
    const guard = (observer.prepare('SELECT active FROM sync_apply_guard WHERE id = 1').get() as { active: number }).active;
    assert.equal(guard, 0);
  } finally {
    observer.close();
  }
}

const REPRO_CASES: Array<{ id: string; phase: 'pull' | 'push'; fault: 'control' | 'copy' | 'record' | 'delete' }> = [
  { id: 'A01', phase: 'pull', fault: 'control' },
  { id: 'A02', phase: 'push', fault: 'control' },
  { id: 'A03', phase: 'pull', fault: 'copy' },
  { id: 'A04', phase: 'push', fault: 'copy' },
  { id: 'A05', phase: 'pull', fault: 'record' },
  { id: 'A06', phase: 'push', fault: 'record' },
  { id: 'A07', phase: 'pull', fault: 'delete' },
  { id: 'A08', phase: 'push', fault: 'delete' },
];

for (const c of REPRO_CASES) {
  test(`${c.id} repro-i1 正式回归：${c.phase}-${c.fault}（含独立只读核验、断开重连与双轮幂等重试）`, async () => {
    const pair = await createPeerPair(`${c.phase}-${c.fault}`);
    try {
      seedSteadyState(pair);
      assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
      assert.deepEqual(readAttempt(pair.a), readAttempt(pair.b));

      const editRemote = () =>
        dbMod.runWithTenant(pair.b, () => {
          if (c.fault === 'delete') {
            assert.equal(pair.b.prepare("DELETE FROM attempts WHERE id = 'a'").run().changes, 1);
          } else {
            assert.equal(writer.updateAttempt('a', 1, undefined, NOW + 1500, { resultText: 'remote-edit' }).changes, 1);
          }
        });

      assert.equal(
        dbMod.runWithTenant(pair.a, () => writer.updateAttempt('a', 1, undefined, NOW + 1000, { resultText: 'local-edit' })).changes,
        1,
      );

      if (c.phase === 'pull') editRemote();
      else pair.setPushRace(editRemote);

      if (c.fault === 'copy') {
        pair.a.exec(
          "CREATE TEMP TRIGGER review_fail BEFORE INSERT ON captures WHEN NEW.id LIKE 'cap-conflict-%' BEGIN SELECT RAISE(ABORT, 'review_copy_fail'); END",
        );
      }
      if (c.fault === 'record') {
        pair.a.exec("CREATE TEMP TRIGGER review_fail BEFORE INSERT ON sync_conflicts BEGIN SELECT RAISE(ABORT, 'review_record_fail'); END");
      }

      const beforeView = dbMod.runWithTenant(pair.a, () => syncMod.getSyncRemoteConfigView());
      const first = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
      const firstLocal = readAttempt(pair.a);
      const firstRemote = readAttempt(pair.b);
      const firstConflicts = dbMod.runWithTenant(pair.a, () => syncMod.listSyncConflicts(true)).length;
      const firstCopies = readConflictCopies(pair.a);
      const firstView = dbMod.runWithTenant(pair.a, () => syncMod.getSyncRemoteConfigView());
      const firstBaseline = readBaseline(pair.a);

      if (c.phase === 'push') {
        assert.equal(pair.requests.some((r) => r.race), true, 'Push 窗口并发竞争必须真实触发');
      }

      assertReadonlyCommittedMatch(pair, firstLocal, firstConflicts, firstCopies);

      if (c.fault === 'copy' || c.fault === 'record') {
        assert.equal(first.ok, false);
        assert.match(first.message, c.fault === 'copy' ? /review_copy_fail/ : /review_record_fail/);
        // 整批回滚：本地未推原文完好、0 孤立副本、0 孤立冲突记录、基线与游标均未提前推进、无无效在途凭证。
        assert.equal(firstLocal?.result_text, 'local-edit');
        assert.equal(firstLocal?.revision, 2);
        assert.equal(firstConflicts, 0);
        assert.equal(firstCopies.length, 0);
        assert.equal(firstView.lastPulledSeq, beforeView.lastPulledSeq);
        assert.equal(firstView.lastPushedSeq, beforeView.lastPushedSeq);
        assert.equal(firstBaseline?.acked_revision, 1);
        assert.equal(firstBaseline?.acked_local_seq, 2);
        assert.equal(firstBaseline?.pending_push_revision, null);
      } else if (c.fault === 'delete') {
        assert.equal(first.ok, true);
        assert.equal(firstRemote, null, '远端删除后绝不能被旧基线更新静默复活');
        assert.equal(firstLocal, null);
        assert.equal(firstConflicts, 1);
        assert.equal(firstCopies.length, 1);
        assert.equal(firstCopies[0]?.hasLocal, 1);
        assert.equal(firstBaseline?.acked_op, 'delete');
      } else {
        assert.equal(first.ok, true);
        assert.equal(firstLocal?.result_text, 'remote-edit');
        assert.equal(firstRemote?.result_text, 'remote-edit');
        assert.equal(firstConflicts, 1);
        assert.equal(firstCopies.length, 1);
        assert.equal(firstCopies[0]?.hasLocal, 1);
      }

      // 报错/首轮完成后模拟断开重连（关闭并重新打开 A 库，同时自动清除 TEMP 触发器），再连续重试两轮。
      pair.reconnectA();

      const retry = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
      const again = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
      for (const [stepName, res] of [
        ['retry', retry],
        ['again', again],
      ] as const) {
        assert.equal(res.ok, true, `${c.phase}-${c.fault} ${stepName} 必须收敛成功`);
      }

      const finalLocal = readAttempt(pair.a);
      const finalRemote = readAttempt(pair.b);
      const finalConflicts = dbMod.runWithTenant(pair.a, () => syncMod.listSyncConflicts(true));
      const finalCopies = readConflictCopies(pair.a);
      const remoteCopies = readConflictCopies(pair.b);
      const finalBaseline = readBaseline(pair.a);

      assert.equal(finalConflicts.length, 1, '重复重试最终只能保留一条关联冲突');
      assert.equal(finalCopies.length, 1, '重复重试最终只能生成一份冲突副本');
      assert.equal(finalCopies[0]?.hasLocal, 1);
      assert.equal(finalConflicts[0]?.conflictCopyId, finalCopies[0]?.id);
      assert.equal(remoteCopies.length, 1, '冲突副本须进入 changelog 并同步到远端');
      assert.equal(remoteCopies[0]?.hasLocal, 1);
      assert.equal(finalBaseline?.pending_push_revision, null);

      if (c.fault === 'delete') {
        assert.equal(finalLocal, null);
        assert.equal(finalRemote, null);
        assert.equal(finalBaseline?.acked_op, 'delete');
      } else {
        assert.equal(finalLocal?.result_text, 'remote-edit');
        assert.equal(finalRemote?.result_text, 'remote-edit');
        assert.equal(finalBaseline?.acked_revision, 2);
      }
    } finally {
      await pair.close();
    }
  });
}

test('A09 远端删父记录级联未推子实践：副本/冲突写入失败整页回滚，断开重连重试精确保全子实践备注', async () => {
  for (const fault of ['copy', 'record'] as const) {
    const pair = await createPeerPair(`cascade-${fault}`);
    try {
      seedSteadyState(pair, '父删级联子实践测试', 'original-child');
      assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

      assert.equal(
        dbMod.runWithTenant(pair.a, () => writer.updateAttempt('a', 1, undefined, NOW + 1000, { resultText: 'local-child-edit' })).changes,
        1,
      );
      // B 侧删除父 capture，同时级联清理子 attempt
      dbMod.runWithTenant(pair.b, () => {
        pair.b.prepare("DELETE FROM attempts WHERE capture_id = 'c'").run();
        pair.b.prepare("DELETE FROM captures WHERE id = 'c'").run();
      });

      if (fault === 'copy') {
        pair.a.exec(
          "CREATE TEMP TRIGGER fail_cascade BEFORE INSERT ON captures WHEN NEW.id LIKE 'cap-conflict-%' BEGIN SELECT RAISE(ABORT, 'cascade_copy_fail'); END",
        );
      } else {
        pair.a.exec("CREATE TEMP TRIGGER fail_cascade BEFORE INSERT ON sync_conflicts BEGIN SELECT RAISE(ABORT, 'cascade_record_fail'); END");
      }

      const beforeView = dbMod.runWithTenant(pair.a, () => syncMod.getSyncRemoteConfigView());
      const first = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
      assert.equal(first.ok, false);
      assert.match(first.message, fault === 'copy' ? /cascade_copy_fail/ : /cascade_record_fail/);

      // 整页回滚：父 capture 与脏子 attempt 均完好存在，0 孤立副本/冲突，游标未推
      assert.ok(pair.a.prepare("SELECT id FROM captures WHERE id = 'c'").get(), '回滚后父 capture 必须完好');
      assert.equal(readAttempt(pair.a)?.result_text, 'local-child-edit');
      assert.equal(readConflictCopies(pair.a, 'local-child-edit').length, 0);
      assert.equal(dbMod.runWithTenant(pair.a, () => syncMod.listSyncConflicts(true)).length, 0);
      assert.equal(dbMod.runWithTenant(pair.a, () => syncMod.getSyncRemoteConfigView()).lastPulledSeq, beforeView.lastPulledSeq);

      pair.reconnectA();
      assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

      assert.equal(pair.a.prepare("SELECT id FROM captures WHERE id = 'c'").get() ?? null, null);
      assert.equal(readAttempt(pair.a), null);
      assert.equal(pair.b.prepare("SELECT id FROM captures WHERE id = 'c'").get() ?? null, null);
      assert.equal(readAttempt(pair.b), null);
      const copies = readConflictCopies(pair.a, 'local-child-edit');
      const conflicts = dbMod.runWithTenant(pair.a, () => syncMod.listSyncConflicts(true));
      assert.equal(copies.length, 1);
      assert.equal(copies[0]?.hasLocal, 1);
      assert.equal(conflicts.length, 1);
      assert.equal(readConflictCopies(pair.b, 'local-child-edit').length, 1);
    } finally {
      await pair.close();
    }
  }
});

test('A10 同页多项混合（无冲突新记录 + 冲突记录）：写冲突失败时整页原子回滚，无半页提交', async () => {
  const pair = await createPeerPair('multi-item-page');
  try {
    seedSteadyState(pair);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

    assert.equal(
      dbMod.runWithTenant(pair.a, () => writer.updateAttempt('a', 1, undefined, NOW + 1000, { resultText: 'local-edit' })).changes,
      1,
    );
    // B 同页产生一条无冲突新笔记 + 一条冲突实践修改
    dbMod.runWithTenant(pair.b, () => {
      pair.b
        .prepare("INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES ('cap-peer-new', 'peer-sibling', 'thought', 1, ?, ?)")
        .run(NOW + 1200, NOW + 1200);
      assert.equal(writer.updateAttempt('a', 1, undefined, NOW + 1500, { resultText: 'remote-edit' }).changes, 1);
    });

    pair.a.exec("CREATE TEMP TRIGGER fail_page BEFORE INSERT ON sync_conflicts BEGIN SELECT RAISE(ABORT, 'multi_page_record_fail'); END");
    const beforePulled = dbMod.runWithTenant(pair.a, () => syncMod.getSyncRemoteConfigView()).lastPulledSeq;

    const first = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
    assert.equal(first.ok, false);
    assert.match(first.message, /multi_page_record_fail/);

    // 关键原子性断言：同页无冲突的 cap-peer-new 也必须随整页一起回滚，绝不能出现半页提交
    assert.equal(pair.a.prepare("SELECT id FROM captures WHERE id = 'cap-peer-new'").get() ?? null, null);
    assert.equal(readAttempt(pair.a)?.result_text, 'local-edit');
    assert.equal(readConflictCopies(pair.a).length, 0);
    assert.equal(dbMod.runWithTenant(pair.a, () => syncMod.listSyncConflicts(true)).length, 0);
    assert.equal(dbMod.runWithTenant(pair.a, () => syncMod.getSyncRemoteConfigView()).lastPulledSeq, beforePulled);

    pair.reconnectA();
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

    assert.ok(pair.a.prepare("SELECT id FROM captures WHERE id = 'cap-peer-new'").get(), '重试后同页兄弟记录应完整落库');
    assert.equal(readAttempt(pair.a)?.result_text, 'remote-edit');
    assert.equal(readConflictCopies(pair.a).length, 1);
    assert.equal(dbMod.runWithTenant(pair.a, () => syncMod.listSyncConflicts(true)).length, 1);
  } finally {
    await pair.close();
  }
});

test('A11 冲突登记后游标写入失败（Pull 与 Push 双方向）：整批原子回滚且重试收敛', async () => {
  for (const phase of ['pull', 'push'] as const) {
    const pair = await createPeerPair(`cursor-fail-${phase}`);
    try {
      seedSteadyState(pair);
      assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

      assert.equal(
        dbMod.runWithTenant(pair.a, () => writer.updateAttempt('a', 1, undefined, NOW + 1000, { resultText: 'local-edit' })).changes,
        1,
      );
      const editRemote = () =>
        dbMod.runWithTenant(pair.b, () => {
          assert.equal(writer.updateAttempt('a', 1, undefined, NOW + 1500, { resultText: 'remote-edit' }).changes, 1);
        });
      if (phase === 'pull') editRemote();
      else pair.setPushRace(editRemote);

      const beforeView = dbMod.runWithTenant(pair.a, () => syncMod.getSyncRemoteConfigView());
      if (phase === 'pull') {
        pair.a.exec(
          "CREATE TEMP TRIGGER fail_cursor BEFORE UPDATE ON sync_remote_state WHEN NEW.last_pulled_seq > OLD.last_pulled_seq BEGIN SELECT RAISE(ABORT, 'cursor_pull_write_fail'); END",
        );
      } else {
        pair.a.exec(
          "CREATE TEMP TRIGGER fail_cursor BEFORE UPDATE ON sync_remote_state WHEN NEW.last_pushed_seq > OLD.last_pushed_seq BEGIN SELECT RAISE(ABORT, 'cursor_push_write_fail'); END",
        );
      }

      const first = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
      assert.equal(first.ok, false);
      assert.match(first.message, phase === 'pull' ? /cursor_pull_write_fail/ : /cursor_push_write_fail/);

      // 冲突副本和 sync_conflicts 在游标写之前已插入，游标失败必须把它们和主行覆盖、基线一起整批回滚！
      assertReadonlyCommittedMatch(pair, readAttempt(pair.a), 0, []);
      assert.equal(readAttempt(pair.a)?.result_text, 'local-edit');
      const afterFailView = dbMod.runWithTenant(pair.a, () => syncMod.getSyncRemoteConfigView());
      assert.equal(afterFailView.lastPulledSeq, beforeView.lastPulledSeq);
      assert.equal(afterFailView.lastPushedSeq, beforeView.lastPushedSeq);
      assert.equal(afterFailView.lastSyncStatus, 'error');
      assert.equal(readBaseline(pair.a)?.acked_revision, 1);
      assert.equal(readBaseline(pair.a)?.pending_push_revision, null);

      pair.reconnectA();
      assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

      assert.equal(readAttempt(pair.a)?.result_text, 'remote-edit');
      assert.equal(readAttempt(pair.b)?.result_text, 'remote-edit');
      assert.equal(readConflictCopies(pair.a).length, 1);
      assert.equal(dbMod.runWithTenant(pair.a, () => syncMod.listSyncConflicts(true)).length, 1);
    } finally {
      await pair.close();
    }
  }
});

test('A12 FTS 投影失败仍可观测且不泄露正文，不破坏业务/冲突原子提交，恢复后与全量重建一致', async () => {
  const pair = await createPeerPair('fts-observable');
  try {
    seedSteadyState(pair);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

    assert.equal(
      dbMod.runWithTenant(pair.a, () => writer.updateAttempt('a', 1, undefined, NOW + 1000, { resultText: 'local-edit-secret-fts' })).changes,
      1,
    );
    dbMod.runWithTenant(pair.b, () => {
      assert.equal(writer.updateAttempt('a', 1, undefined, NOW + 1500, { resultText: 'remote-edit' }).changes, 1);
    });

    pair.a.exec(
      "CREATE TEMP TRIGGER fail_fts BEFORE INSERT ON search_fts_docs WHEN NEW.doc_key LIKE 'capture:cap-conflict-%' BEGIN SELECT RAISE(ABORT, 'secret_fts_leak'); END",
    );

    const first = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
    assert.equal(first.ok, true, 'FTS 内层 SAVEPOINT 失败不应回滚已合法提交的同步业务与冲突保全');
    assert.equal(readAttempt(pair.a)?.result_text, 'remote-edit');
    assert.equal(readConflictCopies(pair.a, 'local-edit-secret-fts').length, 1);
    assert.equal(dbMod.runWithTenant(pair.a, () => syncMod.listSyncConflicts(true)).length, 1);

    const failedStats = dbMod.runWithTenant(pair.a, () => ftsMod.getFtsIndexStats());
    assert.equal(failedStats.maintenance?.status, 'failed');
    assert.ok(failedStats.maintenance?.errorCode);
    assert.doesNotMatch(JSON.stringify(failedStats), /secret_fts_leak/);

    pair.reconnectA();
    assert.equal(dbMod.runWithTenant(pair.a, () => ftsMod.getFtsIndexStats()).maintenance?.status, 'failed');
    const refreshed = dbMod.runWithTenant(pair.a, () => ftsMod.refreshChangedFtsDocuments());
    assert.ok(refreshed >= 0);
    assert.equal(dbMod.runWithTenant(pair.a, () => ftsMod.getFtsIndexStats()).maintenance?.status, 'ok');
    assert.equal(dbMod.runWithTenant(pair.a, () => ftsMod.checkFtsConsistency()).ok, true);
  } finally {
    await pair.close();
  }
});
