/**
 * SHINIAN-ARCH-001I.2 · 离线多步实践状态变化同步隔离、跨页一致性与人工恢复回归套件（Part 1）。
 *
 * 覆盖：
 *   I2-01 ~ I2-08  完整迁入独立基线 8 个场景（2 单步对照 + 6 多步阻塞/跨页/混合批），
 *                  外加持久化隔离登记、不污染 acked 基线、重开库恢复与零非法直跳核验。
 *
 * 隔离纪律：严格使用 tests/arch001/_harness.ts 与 os.tmpdir() 下合成租户库及本机回环 Fastify，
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
const writes = await import('../../../src/db/attemptWrites.ts');
const tokens = await import('../../../src/server/agentTokenService.ts');
const { registerSyncRoutes } = await import('../../../src/server/syncRoutes.ts');

const activeHosts = new Set<FastifyInstance>();
const openDbs = new Set<Database.Database>();

after(async () => {
  for (const host of [...activeHosts]) {
    await host.close();
    activeHosts.delete(host);
  }
  for (const conn of [...openDbs]) {
    try {
      conn.close();
    } catch {
      /* ignore */
    }
    openDbs.delete(conn);
  }
  closeHarness();
});

function selectAttempt(conn: Database.Database, id: string) {
  return (
    (conn.prepare('SELECT state, revision, result_text FROM attempts WHERE id = ?').get(id) as
      | { state: string; revision: number; result_text: string | null }
      | undefined) ?? null
  );
}

function maxSeq(conn: Database.Database): number {
  return (conn.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM sync_changelog').get() as { n: number }).n;
}

function fillLegalCaptures(conn: Database.Database, from: number, count: number): void {
  const add = conn.prepare(
    "INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, 'thought', 1, ?, ?)",
  );
  conn.transaction(() => {
    for (let i = from; i < from + count; i += 1) {
      add.run(`legal-${i}`, `fixture-${i}`, NOW + i, NOW + i);
    }
  })();
}

function installStateObserver(conn: Database.Database): void {
  conn.exec(
    'CREATE TEMP TABLE observed_state(seq INTEGER PRIMARY KEY, prior TEXT, next TEXT);'
      + "CREATE TEMP TRIGGER observe_i2 AFTER UPDATE OF state ON attempts WHEN OLD.id = 'a' AND OLD.state <> NEW.state "
      + 'BEGIN INSERT INTO observed_state(prior, next) VALUES (OLD.state, NEW.state); END;',
  );
}

function readObservedTransitions(conn: Database.Database): Array<{ prior: string; next: string }> {
  return conn.prepare('SELECT prior, next FROM observed_state ORDER BY seq').all() as Array<{
    prior: string;
    next: string;
  }>;
}

interface MatrixCase {
  id: string;
  label: string;
  direction: 'push' | 'pull';
  gap?: number;
  total: number;
  catchUp?: boolean;
  mixed?: boolean;
  twoStep?: boolean;
}

const MATRIX_CASES: readonly MatrixCase[] = [
  { id: 'I2-01', label: 'push-one-step', direction: 'push', total: 505, twoStep: false },
  { id: 'I2-02', label: 'pull-one-step', direction: 'pull', total: 205, twoStep: false },
  { id: 'I2-03', label: 'push-first-echo', direction: 'push', total: 505, catchUp: false },
  { id: 'I2-04', label: 'push-steady', direction: 'push', total: 1005 },
  { id: 'I2-05', label: 'push-500-501', direction: 'push', gap: 499, total: 505 },
  { id: 'I2-06', label: 'pull-steady', direction: 'pull', total: 405 },
  { id: 'I2-07', label: 'pull-200-201', direction: 'pull', gap: 199, total: 205 },
  { id: 'I2-08', label: 'push-mixed', direction: 'push', total: 505, mixed: true },
];

for (const sc of MATRIX_CASES) {
  test(`${sc.id} 核心同步闭环：${sc.label}`, async () => {
    const pushing = sc.direction === 'push';
    const gap = sc.gap ?? 0;
    const catchUp = sc.catchUp ?? true;
    const mixed = sc.mixed ?? false;
    const twoStep = sc.twoStep ?? true;

    const aPath = path.join(testRoot, `i2-${sc.label}-a.sqlite`);
    const bPath = path.join(testRoot, `i2-${sc.label}-b.sqlite`);
    const a = dbMod.openTenant(aPath);
    const b = dbMod.openTenant(bPath);
    openDbs.add(a);
    openDbs.add(b);

    const src = pushing ? a : b;
    const dst = pushing ? b : a;
    const home = <T,>(fn: () => T) => dbMod.runWithTenant(a, fn);
    const peer = <T,>(fn: () => T) => dbMod.runWithTenant(b, fn);
    const key = peer(
      () => tokens.createAgentToken({ name: `I.2 ${sc.label}`, scopes: ['read', 'write', 'delete', 'sync'] }).secretToken,
    );

    const host = Fastify({ logger: false });
    let race = false;
    let active = false;
    let round = 0;
    const wire: Array<{ round: number; dir: string; count: number; hasA: boolean }> = [];

    host.decorateRequest('agentToken', null);
    host.decorateRequest('session', null);
    host.addHook('onRequest', async (req) => {
      dbMod.enterTenant(b);
      req.agentToken = tokens.authenticateAgentToken(req.headers.authorization?.slice(7));
      assert.ok(req.agentToken);
    });
    host.addHook('preHandler', async (req) => {
      if (!active || req.method !== 'POST' || req.url !== '/api/agent/v1/sync/push') return;
      const body = req.body as { changes?: Array<{ entityType: string; entityId: string }> };
      const changes = body.changes ?? [];
      if (race && changes.some((c) => c.entityType === 'attempt' && c.entityId === 'b')) {
        race = false;
        assert.equal(peer(() => writes.updateAttempt('b', 1, undefined, NOW + 6200, { resultText: 'remote-mixed' })).changes, 1);
      }
      wire.push({
        round,
        dir: 'push',
        count: changes.length,
        hasA: changes.some((c) => c.entityType === 'attempt' && c.entityId === 'a'),
      });
    });

    registerSyncRoutes(host);
    await listenFastifyFixture(host);
    activeHosts.add(host);
    const addr = host.server.address();
    assert.ok(addr && typeof addr === 'object');
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      home(() => {
        syncMod.updateSyncRemoteConfig({
          enabled: true,
          serverUrl: baseUrl,
          token: key,
          allowLocal: true,
          deviceName: 'I2-A',
          resetCursors: true,
        });
        a.prepare("INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES ('parent', 'seed', 'thought', 1, ?, ?)").run(
          NOW,
          NOW,
        );
        for (const id of mixed ? ['a', 'b'] : ['a']) {
          writes.insertAttempt({
            id,
            captureId: 'parent',
            step: `seed-${id}`,
            state: 'done',
            resultText: 'original',
            revision: 1,
            createdAt: NOW,
            updatedAt: NOW,
          });
        }
      });

      assert.equal((await home(() => syncMod.runSyncNow())).ok, true);
      if (catchUp) assert.equal((await home(() => syncMod.runSyncNow())).ok, true);
      assert.deepEqual(selectAttempt(a, 'a'), selectAttempt(b, 'a'));

      const beforeSeq = maxSeq(src);
      installStateObserver(dst);
      fillLegalCaptures(src, 0, gap);
      const logFirst = maxSeq(src) + 1;

      (pushing ? home : peer)(() => {
        assert.equal(writes.updateAttempt('a', 1, 'todo', NOW + 5000, { resultText: 'undo' }).changes, 1);
        if (twoStep) {
          assert.equal(writes.updateAttempt('a', 2, 'in_progress', NOW + 6000, { resultText: 'offline-final' }).changes, 1);
        }
        if (mixed) {
          assert.equal(writes.updateAttempt('b', 1, undefined, NOW + 6100, { resultText: 'local-mixed' }).changes, 1);
        }
      });

      const logged = src
        .prepare("SELECT seq, entity_revision FROM sync_changelog WHERE entity_id = 'a' AND entity_type = 'attempt' AND seq >= ? ORDER BY seq")
        .all(logFirst) as Array<{ seq: number; entity_revision: number }>;
      assert.equal(logged.length, twoStep ? 2 : 1);
      assert.equal(logged[0]!.seq - beforeSeq, gap + 1);

      fillLegalCaptures(src, gap, sc.total - gap);
      if (!pushing) fillLegalCaptures(a, 9000, 1);
      const watermark = maxSeq(src);

      active = true;
      race = mixed;
      let lastView = home(() => syncMod.getSyncRemoteConfigView());
      for (round = 1; round <= 5; round += 1) {
        const res = await home(() => syncMod.runSyncNow());
        assert.equal(res.ok, true, `${sc.label} round ${round} failed: ${res.message}`);
        lastView = home(() => syncMod.getSyncRemoteConfigView());
        const srcRow = selectAttempt(src, 'a');
        assert.equal(srcRow?.state, twoStep ? 'in_progress' : 'todo', '源端实践状态不得被擅自篡改');
        assert.equal(srcRow?.result_text, twoStep ? 'offline-final' : 'undo', '源端实践备注不得丢失');
      }

      const byId = new Map(
        (dst.prepare("SELECT id, raw_text FROM captures WHERE id LIKE 'legal-%'").all() as Array<{ id: string; raw_text: string }>).map(
          (r) => [r.id, r.raw_text],
        ),
      );
      let delivered = 0;
      for (let i = 0; i < sc.total; i += 1) {
        if (byId.get(`legal-${i}`) === `fixture-${i}`) delivered += 1;
      }
      assert.equal(delivered, sc.total, `普通笔记必须全量送达（${delivered}/${sc.total}）`);
      if (!pushing) {
        assert.ok(b.prepare("SELECT 1 FROM captures WHERE id = 'legal-9000'").get(), '独立反向写入必须正常送达');
      }
      assert.ok((pushing ? lastView.lastPushedSeq : lastView.lastPulledSeq) >= watermark, '游标必须安全覆盖源窗口');

      const transitions = readObservedTransitions(dst);
      assert.equal(
        transitions.some((t) => t.prior === 'done' && t.next === 'in_progress'),
        false,
        '绝不允许放宽状态机出现 done → in_progress 非法直跳',
      );
      assert.equal(
        wire.some((m) => m.dir === 'push' && m.count > 500),
        false,
        '不得扩大单批 500 协议上限',
      );
      assert.ok(
        wire.filter((m) => m.dir === 'push' && m.round >= 4 && m.hasA).length < 2,
        '已隔离实践不得在尾轮持续无限重推',
      );

      if (!twoStep) {
        assert.deepEqual(selectAttempt(dst, 'a'), { state: 'todo', revision: 2, result_text: 'undo' });
        assert.equal(lastView.lastSyncStatus, 'ok');
      } else {
        assert.deepEqual(selectAttempt(dst, 'a'), { state: 'done', revision: 1, result_text: 'original' });
        assert.notEqual(lastView.lastSyncStatus, 'ok', '存在未解决隔离项时严禁伪装为干净 ok');
        // 确认 acked 基线未被污染（仍为 done v1）
        const baseline = a
          .prepare("SELECT acked_op, acked_revision FROM sync_entity_baselines WHERE entity_type = 'attempt' AND entity_id = 'a'")
          .get() as { acked_op: string | null; acked_revision: number | null } | undefined;
        assert.equal(baseline?.acked_op, 'upsert');
        assert.equal(baseline?.acked_revision, 1, '隔离不等于远端已确认，绝不能污染 acked 基线');
        // 重开独立 SQLite 连接验证持久化隔离不依赖进程内存
        const reopened = new Database(aPath);
        reopened.pragma('foreign_keys = ON');
        try {
          const reopenedView = dbMod.runWithTenant(reopened, () => syncMod.getSyncRemoteConfigView()) as {
            quarantinedCount?: number;
            quarantinedItems?: Array<{ entityType: string; entityId: string; status: string; direction: string }>;
          };
          assert.equal(reopenedView.quarantinedCount, 1);
          assert.equal(reopenedView.quarantinedItems?.[0]?.entityId, 'a');
          assert.equal(reopenedView.quarantinedItems?.[0]?.direction, sc.direction);
          assert.equal(reopenedView.quarantinedItems?.[0]?.status, 'open');
        } finally {
          reopened.close();
        }
      }

      if (mixed) {
        assert.equal(race, false, '混合批并发编辑必须真实触发');
        assert.equal(selectAttempt(a, 'b')?.result_text, 'remote-mixed');
        assert.equal(selectAttempt(b, 'b')?.result_text, 'remote-mixed');
        const linked = (
          a
            .prepare(
              "SELECT COUNT(*) AS n FROM sync_conflicts s JOIN captures c ON c.id = s.conflict_copy_id WHERE s.entity_type = 'attempt' AND s.entity_id = 'b' AND instr(c.raw_text, 'local-mixed') > 0",
            )
            .get() as { n: number }
        ).n;
        assert.equal(linked, 1, '混合批并发冲突必须精确保全 1 份关联副本');
      }

      assert.equal((a.prepare('SELECT active FROM sync_apply_guard WHERE id = 1').get() as { active: number }).active, 0);
      assert.deepEqual(a.pragma('foreign_key_check'), []);
      assert.deepEqual(b.pragma('foreign_key_check'), []);
    } finally {
      activeHosts.delete(host);
      await host.close();
      for (const conn of [a, b]) {
        openDbs.delete(conn);
        try {
          conn.close();
        } catch {
          /* ignore */
        }
      }
    }
  });
}
