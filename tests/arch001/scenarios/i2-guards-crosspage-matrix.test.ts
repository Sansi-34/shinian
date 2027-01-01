/**
 * SHINIAN-ARCH-001I.2 · 硬保护边界与跨页矩阵回归套件（I2-12 ~ I2-13）。
 *
 * 覆盖：
 *   I2-12  硬保护边界（终态 cancelled 复活、父归档、非法枚举、单步非法直跳、必填父依赖未满足）绝不误隔离或越过游标
 *   I2-13  跨页矩阵（Push 499/500/501、Pull 199/200/201、超 1000 条混合批、父子依赖跨页更新、重复同步零重复）
 */

import { NOW, closeHarness, testRoot } from '../_harness.ts';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { listenFixture } from '../../loopbackHttp.ts';
import http from 'node:http';
import path from 'node:path';
import Database from 'better-sqlite3';

const dbMod = await import('../../../src/db/db.ts');
const syncMod = await import('../../../src/server/syncEngineService.ts');
const attemptWrites = await import('../../../src/db/attemptWrites.ts');

const TOKEN = 'shn_synthetic_arch001i2_guards_crosspage_token';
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
  await listenFixture(server);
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

test('I2-12 硬保护边界：终态 cancelled 复活、父归档、非法枚举、单步非法直跳与缺必填父依赖均绝不误隔离且不推进游标', async () => {
  // 12A: Push 终态 cancelled 复活（服务端为 cancelled，客户端推 todo/in_progress）
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-12a-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-12a-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantA, () => {
        seedAttempt(tenantA, 'cap-term', 'att-term', 'todo', '初始');
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      dbMod.runWithTenant(tenantB, () => {
        attemptWrites.updateAttempt('att-term', 1, 'cancelled', NOW + 500);
      });
      const resPush = dbMod.runWithTenant(tenantB, () =>
        syncMod.applyClientPush([
          {
            entityType: 'attempt',
            entityId: 'att-term',
            op: 'upsert',
            baseRevision: 2,
            revision: 4,
            updatedAt: NOW + 2000,
            data: {
              id: 'att-term',
              capture_id: 'cap-term',
              step: '试图复活终态',
              state: 'in_progress',
              origin: 'manual',
              revision: 4,
              created_at: NOW,
              updated_at: NOW + 2000,
            },
          },
        ]),
      );
      assert.equal(resPush.rejected.length, 1);
      assert.equal(resPush.rejected[0]?.transitionCode, 'attempt_state_terminal');

      const { server: srvTerm, baseUrl: urlTerm } = await startDualTenantServer(tenantB, {
        onPush: () => ({
          body: {
            applied: 0,
            skipped: 0,
            conflicts: [],
            latestSeq: 10,
            rejected: [
              {
                entityType: 'attempt',
                entityId: 'att-term',
                code: 'sync_row_invalid_transition',
                message: '已取消的实践是终态，不能转为进行中',
                transitionCode: 'attempt_state_terminal',
                remoteState: 'cancelled',
                remoteRevision: 2,
              },
            ],
            itemResults: [
              {
                entityType: 'attempt',
                entityId: 'att-term',
                status: 'rejected',
                code: 'sync_row_invalid_transition',
                message: '已取消的实践是终态，不能转为进行中',
                transitionCode: 'attempt_state_terminal',
                remoteState: 'cancelled',
                remoteRevision: 2,
              },
            ],
          },
        }),
      });
      try {
        dbMod.runWithTenant(tenantA, () => {
          syncMod.updateSyncRemoteConfig({ serverUrl: urlTerm, allowLocal: true, token: TOKEN });
          attemptWrites.updateAttempt('att-term', 1, 'in_progress', NOW + 1000);
          attemptWrites.updateAttempt('att-term', 2, 'done', NOW + 1500);
        });
        const termCursorBefore = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq;
        const termFail = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
        assert.equal(termFail.ok, false, '终态复活必须硬拒绝');
        assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq, termCursorBefore);
        assert.equal((tenantA.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c, 0);
      } finally {
        await closeServer(srvTerm);
      }
    } finally {
      await closeServer(server);
    }
  }

  // 12B: Pull 方向硬保护（父归档、非法枚举、单步非法直跳 done v1 -> in_progress v2、缺必填父依赖）均整页回滚且 0 隔离
  for (const kind of ['archived', 'invalid-enum', 'single-step-jump', 'missing-parent'] as const) {
    const tenantA = dbMod.openTenant(path.join(testRoot, `i2-12b-${kind}-a.sqlite`));
    const tenantB = dbMod.openTenant(path.join(testRoot, `i2-12b-${kind}-b.sqlite`));
    let injectPull = false;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      onPull: (_cursor, _limit, real) => {
        if (!injectPull) return real;
        const baseSeq = real.nextCursor + 10;
        if (kind === 'archived') {
          return {
            changes: [
              {
                seq: baseSeq,
                coveredSeq: baseSeq,
                entityType: 'attempt',
                entityId: 'att-guard',
                op: 'upsert',
                revision: 3,
                updatedAt: NOW + 5000,
                data: {
                  id: 'att-guard',
                  capture_id: 'cap-guard',
                  step: '父归档',
                  state: 'todo',
                  origin: 'manual',
                  revision: 3,
                  created_at: NOW,
                  updated_at: NOW + 5000,
                },
              },
            ],
            nextCursor: baseSeq,
            latestSeq: baseSeq,
            hasMore: false,
          };
        }
        if (kind === 'invalid-enum') {
          return {
            changes: [
              {
                seq: baseSeq,
                coveredSeq: baseSeq,
                entityType: 'attempt',
                entityId: 'att-guard',
                op: 'upsert',
                revision: 3,
                updatedAt: NOW + 5000,
                data: {
                  id: 'att-guard',
                  capture_id: 'cap-guard',
                  step: '非法枚举',
                  state: 'bogus_state',
                  origin: 'manual',
                  revision: 3,
                  created_at: NOW,
                  updated_at: NOW + 5000,
                },
              },
            ],
            nextCursor: baseSeq,
            latestSeq: baseSeq,
            hasMore: false,
          };
        }
        if (kind === 'single-step-jump') {
          return {
            changes: [
              {
                seq: baseSeq,
                coveredSeq: baseSeq,
                entityType: 'attempt',
                entityId: 'att-guard',
                op: 'upsert',
                revision: 2,
                updatedAt: NOW + 5000,
                data: {
                  id: 'att-guard',
                  capture_id: 'cap-guard',
                  step: '伪造单步直跳',
                  state: 'in_progress',
                  origin: 'manual',
                  revision: 2,
                  created_at: NOW,
                  updated_at: NOW + 5000,
                },
              },
            ],
            nextCursor: baseSeq,
            latestSeq: baseSeq,
            hasMore: false,
          };
        }
        return {
          changes: [
            {
              seq: baseSeq,
              coveredSeq: baseSeq,
              entityType: 'attempt',
              entityId: 'att-orphan',
              op: 'upsert',
              revision: 1,
              updatedAt: NOW + 5000,
              data: {
                id: 'att-orphan',
                capture_id: 'cap-nonexistent-parent',
                step: '缺少必填父念头',
                state: 'todo',
                origin: 'manual',
                revision: 1,
                created_at: NOW,
                updated_at: NOW + 5000,
              },
            },
          ],
          nextCursor: baseSeq,
          latestSeq: baseSeq,
          hasMore: false,
        };
      },
    });
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantB, () => {
        seedAttempt(tenantB, 'cap-guard', 'att-guard', 'done', 'v1');
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      if (kind === 'archived') {
        tenantA.prepare('UPDATE captures SET archived_at = ? WHERE id = ?').run(NOW + 100, 'cap-guard');
      }
      const pulledBefore = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPulledSeq;
      injectPull = true;

      const failRes = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(failRes.ok, false, `${kind}: 必须硬拒绝并整页回滚`);
      assert.equal(
        dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPulledSeq,
        pulledBefore,
        `${kind}: 拉取游标不得推进`,
      );
      assert.equal((tenantA.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c, 0);
      assert.equal(readGuard(tenantA), 0);
    } finally {
      await closeServer(server);
    }
  }

  // 12C: Push 方向服务端回报 skipped_dependency（必填父依赖未满足）-> 必须保留游标不越过、不标 acked
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-12c-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-12c-b.sqlite'));
    let returnDepSkip = false;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      onPush: (changes, runReal) => {
        if (!returnDepSkip) return { body: runReal() };
        return {
          body: {
            applied: 0,
            skipped: changes.length,
            conflicts: [],
            rejected: [],
            latestSeq: 5,
            itemResults: changes.map((c) => ({
              entityType: c.entityType,
              entityId: c.entityId,
              status: 'skipped_dependency',
              code: 'missing_required_parent',
              message: '缺少必填父记录',
            })),
          },
        };
      },
    });
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantA, () => insertCap(tenantA, 'cap-dep-base', '基线', 1, NOW));
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      const pushedBefore = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq;
      dbMod.runWithTenant(tenantA, () => insertCap(tenantA, 'cap-dep-wait', '等待依赖', 1, NOW + 1000));
      returnDepSkip = true;

      const depFail = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(depFail.ok, false, 'skipped_dependency 必须阻止推进游标');
      assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).lastPushedSeq, pushedBefore);
      assert.equal((tenantA.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c, 0);
    } finally {
      await closeServer(server);
    }
  }
});

test('I2-13 跨页边界矩阵：Push 499/500/501、Pull 199/200/201、超 1000 条混合批、父子依赖跨页与重复同步零重复', async () => {
  // 13A: Push 499 / 500 / 501 精确边界 + 超过 1000 条（1050 条含 1 条两步隔离 + 跨页父子依赖）
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-13a-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-13a-b.sqlite'));
    let maxPushBatchLen = 0;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      onPush: (changes, runReal) => {
        if (changes.length > maxPushBatchLen) maxPushBatchLen = changes.length;
        return { body: runReal() };
      },
    });
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantA, () => {
        seedAttempt(tenantA, 'cap-base-13', 'att-base-13', 'done', '基线');
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      dbMod.runWithTenant(tenantA, () => {
        tenantA.transaction(() => {
          insertCap(tenantA, 'cap-parent-xp', '跨页父念头v1', 1, NOW + 10);
          attemptWrites.insertAttempt({
            id: 'att-child-xp',
            captureId: 'cap-parent-xp',
            step: '跨页子实践',
            state: 'todo',
            origin: 'manual',
            revision: 1,
            createdAt: NOW + 11,
            updatedAt: NOW + 11,
          });
          const stmt = tenantA.prepare(
            'INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
          );
          for (let i = 0; i < 497; i++) {
            stmt.run(`cap-p1-${i}`, `第一页填充 ${i}`, 'thought', NOW + 100 + i, NOW + 100 + i);
          }
          attemptWrites.updateAttempt('att-base-13', 1, 'todo', NOW + 1000);
          attemptWrites.updateAttempt('att-base-13', 2, 'in_progress', NOW + 1001, { resultText: '跨500-501两步内容' });
          for (let i = 0; i < 550; i++) {
            stmt.run(`cap-p2-${i}`, `超千条第二三页 ${i}`, 'thought', NOW + 2000 + i, NOW + 2000 + i);
          }
          tenantA
            .prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?')
            .run('跨页父念头最终v2', NOW + 9000, 'cap-parent-xp');
        })();
      });

      const syncRes = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(syncRes.ok, true, syncRes.message);
      assert.ok(maxPushBatchLen <= 500, `严禁扩大 Push LIMIT 500，实测最大批长度 ${maxPushBatchLen}`);
      assert.equal(
        (tenantB.prepare("SELECT COUNT(*) AS c FROM captures WHERE id LIKE 'cap-p1-%'").get() as { c: number }).c,
        497,
      );
      assert.equal(
        (tenantB.prepare("SELECT COUNT(*) AS c FROM captures WHERE id LIKE 'cap-p2-%'").get() as { c: number }).c,
        550,
      );
      assert.equal(
        (tenantB.prepare('SELECT raw_text, revision FROM captures WHERE id = ?').get('cap-parent-xp') as { raw_text: string; revision: number }).raw_text,
        '跨页父念头最终v2',
        '页外更新的父念头 v2 必须完整同步到对端',
      );
      assert.ok(tenantB.prepare('SELECT 1 FROM attempts WHERE id = ?').get('att-child-xp'), '跨页子实践必须完整送达');
      assert.equal(
        (tenantB.prepare('SELECT state, revision FROM attempts WHERE id = ?').get('att-base-13') as { state: string }).state,
        'done',
        '跨 500/501 的两步状态变更绝不非法直跳',
      );
      const view = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
      assert.equal(view.quarantinedCount, 1);
      assert.equal(view.quarantinedItems[0]?.localRevision, 3);
      assert.equal(view.lastSyncStatus, 'attention');

      const rep1 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      const rep2 = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(rep1.ok, true);
      assert.equal(rep1.pushed, 0);
      assert.equal(rep2.ok, true);
      assert.equal(rep2.pushed, 0);
      assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).quarantinedCount, 1);
    } finally {
      await closeServer(server);
    }
  }

  // 13B: Pull 199 / 200 / 201 精确边界 + 父子依赖跨页更新 + 重复拉取零重复
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-13b-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-13b-b.sqlite'));
    let maxPullLimit = 0;
    const { server, baseUrl } = await startDualTenantServer(tenantB, {
      onPull: (_cursor, limit, real) => {
        if (limit > maxPullLimit) maxPullLimit = limit;
        return real;
      },
    });
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantB, () => {
        seedAttempt(tenantB, 'cap-pull-xp-base', 'att-pull-xp-base', 'done', '基线');
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      dbMod.runWithTenant(tenantB, () => {
        tenantB.transaction(() => {
          insertCap(tenantB, 'cap-pull-parent', '远端跨页父v1', 1, NOW + 10);
          attemptWrites.insertAttempt({
            id: 'att-pull-child',
            captureId: 'cap-pull-parent',
            step: '远端跨页子实践',
            state: 'todo',
            origin: 'manual',
            revision: 1,
            createdAt: NOW + 11,
            updatedAt: NOW + 11,
          });
          const stmt = tenantB.prepare(
            'INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)',
          );
          for (let i = 0; i < 197; i++) {
            stmt.run(`cap-r1-${i}`, `远端第1页 ${i}`, 'thought', NOW + 100 + i, NOW + 100 + i);
          }
          attemptWrites.updateAttempt('att-pull-xp-base', 1, 'todo', NOW + 1000);
          attemptWrites.updateAttempt('att-pull-xp-base', 2, 'in_progress', NOW + 1001, { resultText: '跨200-201远端两步' });
          for (let i = 0; i < 220; i++) {
            stmt.run(`cap-r2-${i}`, `远端第2-3页 ${i}`, 'thought', NOW + 2000 + i, NOW + 2000 + i);
          }
          tenantB
            .prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?')
            .run('远端跨页父最终v2', NOW + 9000, 'cap-pull-parent');
        })();
      });

      const pullRes = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(pullRes.ok, true, pullRes.message);
      assert.ok(maxPullLimit <= 200, `严禁扩大 Pull LIMIT 200，实测最大请求 limit ${maxPullLimit}`);
      assert.equal(
        (tenantA.prepare("SELECT COUNT(*) AS c FROM captures WHERE id LIKE 'cap-r1-%'").get() as { c: number }).c,
        197,
      );
      assert.equal(
        (tenantA.prepare("SELECT COUNT(*) AS c FROM captures WHERE id LIKE 'cap-r2-%'").get() as { c: number }).c,
        220,
      );
      assert.equal(
        (tenantA.prepare('SELECT raw_text FROM captures WHERE id = ?').get('cap-pull-parent') as { raw_text: string }).raw_text,
        '远端跨页父最终v2',
      );
      assert.ok(tenantA.prepare('SELECT 1 FROM attempts WHERE id = ?').get('att-pull-child'));
      assert.equal(
        (tenantA.prepare('SELECT state FROM attempts WHERE id = ?').get('att-pull-xp-base') as { state: string }).state,
        'done',
      );
      const viewA = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
      assert.equal(viewA.quarantinedCount, 1);
      assert.equal(viewA.quarantinedItems[0]?.direction, 'pull');
      assert.equal(viewA.lastSyncStatus, 'attention');

      const repeat = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(repeat.ok, true);
      assert.equal(repeat.pulled, 0);
      assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).quarantinedCount, 1);
    } finally {
      await closeServer(server);
    }
  }
});
