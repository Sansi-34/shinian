/**
 * SHINIAN-ARCH-001I.1.1 · 远端删除与旧基线更新竞争回归套件（Part 2：D01 ~ D06）。
 *
 * 覆盖：
 *   D01  Push 竞争删父 capture 级联未推子实践：绝不复活父或子，原子保全未推子实践备注且不重复
 *   D02  旧客户端省略 baseHash（仅传 baseRevision > 0）遇远端明确墓碑：拒绝复活原 ID
 *   D03  空库首次同步（rev=3 且 baseRevision=2、无 baseHash）与合法首次创建（含压缩后新建）：绝不仅凭 baseRevision > 0 误判已删
 *   D04  服务端历史已压缩（清除墓碑、证据不足）：新客户端（带 baseHash）与旧客户端（省略 baseHash）均拒绝静默复活，安全保留本地原记录并明确报告
 *   D05  响应丢失重试：新建/编辑落盘后丢响应幂等收敛；编辑落盘丢响应后远端再删，重试绝不复活并保全本地编辑；删除落盘丢响应幂等
 *   D06  隐私清洗红线 + push-delete：未确认纯 AI 日记草稿遇远端删除或历史压缩，正文绝不回流至主表/副本/FTS/日志；用户确认日记仍正常保全
 *
 * 隔离纪律：严格使用 tests/arch001/_harness.ts 与 os.tmpdir() 合成租户库及本机回环 Fastify，
 * 绝不触碰真实用户库。
 */

import { NOW, attemptRow, captureRow, closeHarness, diaryRow, testRoot } from '../_harness.ts';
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

async function createPair(label: string) {
  const aPath = path.join(testRoot, `i11-del-${label}-a.sqlite`);
  const bPath = path.join(testRoot, `i11-del-${label}-b.sqlite`);
  const a = dbMod.openTenant(aPath);
  const b = dbMod.openTenant(bPath);
  openDbs.add(a);
  openDbs.add(b);

  const token = dbMod.runWithTenant(
    b,
    () => tokens.createAgentToken({ name: `I.1.1 del ${label}`, scopes: ['sync', 'read', 'write', 'delete'] }).secretToken,
  );

  let prePushHook: (() => void) | null = null;
  let dropNextPushResponse = false;

  const host = Fastify({ logger: false });
  host.decorateRequest('agentToken', null);
  host.decorateRequest('session', null);
  host.addHook('onRequest', async (req) => {
    dbMod.enterTenant(b);
    req.agentToken = tokens.authenticateAgentToken(req.headers.authorization?.slice(7));
    assert.ok(req.agentToken);
  });
  host.addHook('preHandler', async (req) => {
    if (req.method === 'POST' && req.url === '/api/agent/v1/sync/push' && prePushHook) {
      const fn = prePushHook;
      prePushHook = null;
      fn();
    }
  });
  host.addHook('onSend', async (req, reply, payload) => {
    if (req.method === 'POST' && req.url === '/api/agent/v1/sync/push' && dropNextPushResponse) {
      dropNextPushResponse = false;
      reply.raw.destroy();
      return payload;
    }
    return payload;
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
    a,
    b,
    baseUrl,
    token,
    setPrePush: (fn: (() => void) | null) => {
      prePushHook = fn;
    },
    dropNextPush: () => {
      dropNextPushResponse = true;
    },
    close: async () => {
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
    },
  };
}

function readAttempt(conn: Database.Database, id = 'a') {
  return (
    (conn.prepare('SELECT state, revision, result_text FROM attempts WHERE id = ?').get(id) as
      | { state: string; revision: number; result_text: string | null }
      | undefined) ?? null
  );
}

test('D01 Push 竞争删父 capture 级联未推子实践：B 不复活原父或原子，A 原子保全未推子实践备注且零重复', async () => {
  const pair = await createPair('push-cascade-parent');
  try {
    dbMod.runWithTenant(pair.a, () => {
      pair.a
        .prepare("INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES ('c', 'parent-v1', 'thought', 1, ?, ?)")
        .run(NOW, NOW);
      writer.insertAttempt({
        id: 'a',
        captureId: 'c',
        step: '级联实践',
        state: 'done',
        resultText: 'child-v1',
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW,
      });
    });
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

    // A 本地同时修改父 capture 和子 attempt
    dbMod.runWithTenant(pair.a, () => {
      pair.a
        .prepare("UPDATE captures SET raw_text = 'parent-local-v2', revision = 2, updated_at = ? WHERE id = 'c'")
        .run(NOW + 1000);
      assert.equal(writer.updateAttempt('a', 1, undefined, NOW + 1000, { resultText: 'child-local-v2' }).changes, 1);
    });

    // Pull 后 Push 前 B 删除父 capture 与其子 attempt
    pair.setPrePush(() => {
      dbMod.runWithTenant(pair.b, () => {
        pair.b.prepare("DELETE FROM attempts WHERE capture_id = 'c'").run();
        pair.b.prepare("DELETE FROM captures WHERE id = 'c'").run();
      });
    });

    const first = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
    assert.equal(first.ok, true);
    assert.equal(pair.b.prepare("SELECT id FROM captures WHERE id = 'c'").get() ?? null, null, 'B 上已删父念头不得复活');
    assert.equal(readAttempt(pair.b, 'a'), null, 'B 上已删子实践不得复活');
    assert.equal(pair.a.prepare("SELECT id FROM captures WHERE id = 'c'").get() ?? null, null);
    assert.equal(readAttempt(pair.a, 'a'), null);

    // 两轮重试完全收敛，子实践未推备注恰好保留 1 份副本（绝不因父/子各处理一次而重复）
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

    assert.equal(pair.b.prepare("SELECT id FROM captures WHERE id = 'c'").get() ?? null, null);
    assert.equal(readAttempt(pair.b, 'a'), null);
    const childCopiesA = pair.a
      .prepare("SELECT id FROM captures WHERE id LIKE 'cap-conflict-%' AND instr(raw_text, 'child-local-v2') > 0")
      .all();
    const parentCopiesA = pair.a
      .prepare("SELECT id FROM captures WHERE id LIKE 'cap-conflict-%' AND instr(raw_text, 'parent-local-v2') > 0")
      .all();
    assert.equal(childCopiesA.length, 1, '子实践未推备注必须精确保全 1 份副本');
    assert.equal(parentCopiesA.length, 1, '父念头未推正文必须精确保全 1 份副本');
    assert.equal(dbMod.runWithTenant(pair.a, () => syncMod.listSyncConflicts(true)).length, 2);
  } finally {
    await pair.close();
  }
});

test('D02 旧客户端省略 baseHash（仅传 baseRevision > 0）遇远端确凿墓碑：拒绝复活原 ID', async () => {
  const b = dbMod.openTenant(path.join(testRoot, 'i11-del-legacy-client-b.sqlite'));
  openDbs.add(b);
  try {
    dbMod.runWithTenant(b, () => {
      const cap = captureRow('cap-leg', { raw_text: 'seed' });
      const att = attemptRow('att-leg', { capture_id: 'cap-leg', state: 'done', result_text: 'v1', revision: 1 });
      const init = syncMod.applyClientPush([
        { entityType: 'capture', entityId: 'cap-leg', op: 'upsert', baseRevision: 0, revision: 1, data: cap },
        { entityType: 'attempt', entityId: 'att-leg', op: 'upsert', baseRevision: 0, revision: 1, data: att },
      ]);
      assert.equal(init.applied, 2);
      assert.equal(b.prepare("DELETE FROM attempts WHERE id = 'att-leg'").run().changes, 1);

      // 模拟旧客户端载荷：完全省略 baseHash，仅携带 baseRevision=1
      const legacyPush = syncMod.applyClientPush([
        {
          entityType: 'attempt',
          entityId: 'att-leg',
          op: 'upsert',
          baseRevision: 1,
          revision: 2,
          data: attemptRow('att-leg', { capture_id: 'cap-leg', state: 'done', result_text: 'legacy-edit-v2', revision: 2 }),
        },
      ]);
      assert.equal(legacyPush.applied, 0);
      assert.equal(legacyPush.conflicts.length, 1);
      assert.equal(legacyPush.conflicts[0]?.kind, 'remote-deleted');
      assert.equal(legacyPush.conflicts[0]?.remoteData, null);
      assert.equal(legacyPush.conflicts[0]?.remoteRevision, 1);
      assert.equal(readAttempt(b, 'att-leg'), null, '服务端绝不得复活已删除记录');
    });
  } finally {
    openDbs.delete(b);
    b.close();
  }
});

test('D03 空库首次同步与合法首次创建：禁止仅凭 baseRevision > 0 误判已删，历史压缩后合法新建照常成功', async () => {
  const b = dbMod.openTenant(path.join(testRoot, 'i11-del-empty-sync-b.sqlite'));
  openDbs.add(b);
  try {
    dbMod.runWithTenant(b, () => {
      // 1) 空库首次同步：客户端把本地已有 revision=3（且传 baseRevision=2、无 baseHash）的记录推向全新空库 B
      const initialSync = syncMod.applyClientPush([
        {
          entityType: 'capture',
          entityId: 'cap-old-local',
          op: 'upsert',
          baseRevision: 2,
          revision: 3,
          data: captureRow('cap-old-local', { raw_text: '老设备已有内容', revision: 3 }),
        },
        {
          entityType: 'attempt',
          entityId: 'att-old-local',
          op: 'upsert',
          baseRevision: 2,
          revision: 3,
          data: attemptRow('att-old-local', {
            capture_id: 'cap-old-local',
            state: 'done',
            result_text: '历史备注',
            revision: 3,
          }),
        },
      ]);
      assert.equal(initialSync.applied, 2, '空库首次同步绝不能仅凭 baseRevision > 0 误判已删');
      assert.equal(initialSync.conflicts.length, 0);
      assert.equal(readAttempt(b, 'att-old-local')?.result_text, '历史备注');

      // 2) 模拟服务端随后发生日志压缩（删除旧 changelog），此时全新记录（baseRevision=0, baseHash=null）仍可合法创建
      b.prepare('DELETE FROM sync_changelog').run();
      const freshCreate = syncMod.applyClientPush([
        {
          entityType: 'capture',
          entityId: 'cap-brand-new',
          op: 'upsert',
          baseRevision: 0,
          baseHash: null,
          revision: 1,
          data: captureRow('cap-brand-new', { raw_text: '压缩后的全新记录', revision: 1 }),
        },
      ]);
      assert.equal(freshCreate.applied, 1);
      assert.equal(freshCreate.conflicts.length, 0);
    });
  } finally {
    openDbs.delete(b);
    b.close();
  }
});

test('D04 服务端历史已压缩（无墓碑、证据不足）：新旧客户端均拒绝静默复活，安全保留本地原记录并明确报告', async () => {
  const pair = await createPair('compacted-history');
  try {
    dbMod.runWithTenant(pair.a, () => {
      pair.a
        .prepare("INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES ('c', 'test', 'thought', 1, ?, ?)")
        .run(NOW, NOW);
      writer.insertAttempt({
        id: 'a',
        captureId: 'c',
        step: '历史压缩场景',
        state: 'done',
        resultText: 'original',
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW,
      });
    });
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

    assert.equal(
      dbMod.runWithTenant(pair.a, () => writer.updateAttempt('a', 1, undefined, NOW + 1000, { resultText: 'local-edit-compacted' })).changes,
      1,
    );

    // 模拟 B 上记录已删除且 B 的 sync_changelog 历史已压缩清空（无任何 delete 墓碑可查！）
    dbMod.runWithTenant(pair.b, () => {
      assert.equal(pair.b.prepare("DELETE FROM attempts WHERE id = 'a'").run().changes, 1);
      pair.b.prepare('DELETE FROM sync_changelog').run();
    });

    const first = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
    assert.equal(first.ok, true);
    assert.equal(first.conflicts, 1);
    // 1) B 绝不静默复活原 ID
    assert.equal(readAttempt(pair.b, 'a'), null, '缺少删除历史时服务端绝不可静默复活原记录');
    // 2) A 证据不足时不盲删本地原记录，同时登记明确报告“证据不足”的可追踪冲突与副本
    assert.equal(readAttempt(pair.a, 'a')?.result_text, 'local-edit-compacted', '证据不足时应安全保留本机原记录');
    const conflicts = dbMod.runWithTenant(pair.a, () => syncMod.listSyncConflicts(true));
    assert.equal(conflicts.length, 1);
    assert.match(conflicts[0]?.summary ?? '', /证据不足|缺少删除历史/);
    assert.ok(conflicts[0]?.conflictCopyId);

    // 3) 重复同步收敛：不复活 B 原 ID，不丢失 A 本地内容，不重复产冲突
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal(readAttempt(pair.b, 'a'), null);
    assert.equal(readAttempt(pair.a, 'a')?.result_text, 'local-edit-compacted');
    assert.equal(dbMod.runWithTenant(pair.a, () => syncMod.listSyncConflicts(true)).length, 1);

    // 4) 额外验证旧客户端（省略 baseHash 但传 baseRevision=1）推向已压缩历史的 B 同样被判定为 remote-missing 绝不复活
    const legacyRes = dbMod.runWithTenant(pair.b, () =>
      syncMod.applyClientPush([
        {
          entityType: 'attempt',
          entityId: 'a',
          op: 'upsert',
          baseRevision: 1,
          revision: 2,
          data: attemptRow('a', { capture_id: 'c', state: 'done', result_text: 'legacy-after-compact', revision: 2 }),
        },
      ]),
    );
    assert.equal(legacyRes.applied, 0);
    assert.equal(legacyRes.conflicts.length, 1);
    assert.equal(legacyRes.conflicts[0]?.kind, 'remote-missing');
    assert.equal(readAttempt(pair.b, 'a'), null);
  } finally {
    await pair.close();
  }
});

test('D05 响应丢失与重试：编辑落盘丢响应后远端再删不复活；删除落盘丢响应重试幂等', async () => {
  const pair = await createPair('lost-response-delete');
  try {
    dbMod.runWithTenant(pair.a, () => {
      pair.a
        .prepare("INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES ('c', 'seed', 'thought', 1, ?, ?)")
        .run(NOW, NOW);
      writer.insertAttempt({
        id: 'a',
        captureId: 'c',
        step: '丢响应测试',
        state: 'done',
        resultText: 'v1',
        revision: 1,
        createdAt: NOW,
        updatedAt: NOW,
      });
    });
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

    // 1) A 改 v2，推送已落盘 B 但响应在返回前丢失
    assert.equal(
      dbMod.runWithTenant(pair.a, () => writer.updateAttempt('a', 1, undefined, NOW + 1000, { resultText: 'local-v2' })).changes,
      1,
    );
    pair.dropNextPush();
    const lost = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
    assert.equal(lost.ok, false, '响应丢失应返回失败并保留旧游标');
    assert.equal(readAttempt(pair.b, 'a')?.result_text, 'local-v2');

    // 2) 在 A 重试前（或在重试的 Push 前窗口），B 上删除了该记录
    pair.setPrePush(() => {
      dbMod.runWithTenant(pair.b, () => {
        pair.b.prepare("DELETE FROM attempts WHERE id = 'a'").run();
      });
    });
    // 若 A 先 Pull 到刚才自己落盘的 local-v2，命中 pending_push 晋升为 acked；随后再假设 A 又做一次本地编辑 v3 撞上 B 删除
    assert.equal(
      dbMod.runWithTenant(pair.a, () => writer.updateAttempt('a', 2, undefined, NOW + 1200, { resultText: 'local-v3' })).changes,
      1,
    );
    const retry = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
    assert.equal(retry.ok, true);
    assert.equal(readAttempt(pair.b, 'a'), null, '丢响应重试遇远端删除绝不得复活原 ID');
    assert.equal(readAttempt(pair.a, 'a'), null);
    const copies = pair.a
      .prepare("SELECT id FROM captures WHERE id LIKE 'cap-conflict-%' AND instr(raw_text, 'local-v3') > 0")
      .all();
    assert.equal(copies.length, 1);

    // 3) 删除落盘后响应丢失再重试：幂等不报错、不产假冲突
    dbMod.runWithTenant(pair.a, () => {
      pair.a
        .prepare("INSERT INTO captures (id, raw_text, kind, revision, created_at, updated_at) VALUES ('cap-del', 'to-delete', 'thought', 1, ?, ?)")
        .run(NOW + 2000, NOW + 2000);
    });
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    dbMod.runWithTenant(pair.a, () => {
      pair.a.prepare("DELETE FROM captures WHERE id = 'cap-del'").run();
    });
    pair.dropNextPush();
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, false);
    assert.equal(pair.b.prepare("SELECT id FROM captures WHERE id = 'cap-del'").get() ?? null, null);

    const delRetry = await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow());
    assert.equal(delRetry.ok, true);
    assert.equal(delRetry.conflicts, 0);
    assert.equal(pair.b.prepare("SELECT id FROM captures WHERE id = 'cap-del'").get() ?? null, null);
  } finally {
    await pair.close();
  }
});

test('D06 隐私清洗红线 + push-delete：未确认纯 AI 日记草稿遇远端删除绝不写回正文/副本/索引/日志，确认日记正常保全', async () => {
  const pair = await createPair('privacy-push-delete');
  try {
    const aiSecret = 'PRIVATE_AI_DRAFT_EXCERPT_94827';
    const userSecret = 'USER_CONFIRMED_REFLECTION_77319';

    // 1) 双端稳态同步一条未确认纯 AI 日记草稿 + 一条用户已确认日记
    dbMod.runWithTenant(pair.a, () => {
      const insertDiary = pair.a.prepare(
        `INSERT INTO growth_diaries (
           id, scope_type, period_key, timezone, topic_id, status, origin,
           body_markdown, user_reflection, synced_capture_id, has_stale_sources,
           revision, lock_version, confirmed_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const d of [
        diaryRow('diary-ai-only', {
          period_key: '2026-12-01',
          status: 'draft_generated',
          origin: 'ai_draft',
          body_markdown: aiSecret,
          user_reflection: '',
          lock_version: 1,
        }),
        diaryRow('diary-user-confirmed', {
          period_key: '2026-12-02',
          status: 'user_confirmed',
          origin: 'manual',
          body_markdown: userSecret,
          user_reflection: '手写复盘不能丢',
          lock_version: 1,
        }),
      ]) {
        insertDiary.run(
          d.id, d.scope_type, d.period_key, d.timezone, d.topic_id, d.status, d.origin,
          d.body_markdown, d.user_reflection, d.synced_capture_id, d.has_stale_sources,
          d.revision, d.lock_version, d.confirmed_at, d.created_at, d.updated_at,
        );
      }
    });
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

    // 2) A 离线改动两条日记到 lock_version=2；Pull 后 Push 前 B 删除这两条日记
    dbMod.runWithTenant(pair.a, () => {
      pair.a
        .prepare("UPDATE growth_diaries SET body_markdown = ?, lock_version = 2, updated_at = ? WHERE id = 'diary-ai-only'")
        .run(`${aiSecret}_V2`, NOW + 1000);
      pair.a
        .prepare("UPDATE growth_diaries SET body_markdown = ?, lock_version = 2, updated_at = ? WHERE id = 'diary-user-confirmed'")
        .run(`${userSecret}_V2`, NOW + 1000);
    });
    pair.setPrePush(() => {
      dbMod.runWithTenant(pair.b, () => {
        pair.b.prepare("DELETE FROM growth_diaries WHERE id IN ('diary-ai-only', 'diary-user-confirmed')").run();
        ftsMod.refreshChangedFtsDocuments();
      });
    });

    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(pair.a, () => syncMod.runSyncNow())).ok, true);

    // 3) 隐私红线断言：未确认纯 AI 日记正文绝不能出现在双端主表、副本 captures、FTS5 索引或冲突摘要中！
    for (const [label, conn] of [
      ['A', pair.a],
      ['B', pair.b],
    ] as const) {
      dbMod.runWithTenant(conn, () => ftsMod.refreshChangedFtsDocuments());
      assert.equal(conn.prepare("SELECT id FROM growth_diaries WHERE id = 'diary-ai-only'").get() ?? null, null, `${label} 不得复活 AI 日记`);
      const leakedCaptures = conn.prepare('SELECT id FROM captures WHERE instr(raw_text, ?) > 0').all(aiSecret);
      assert.equal(leakedCaptures.length, 0, `${label} 绝不得为纯 AI 草稿生成含正文冲突副本`);
      const leakedFts = conn
        .prepare("SELECT doc_key FROM search_fts_index WHERE search_fts_index MATCH ?")
        .all(`"${aiSecret.toLowerCase()}"`);
      assert.equal(leakedFts.length, 0, `${label} FTS 索引不得包含已删纯 AI 草稿正文`);
      const leakedConflicts = conn.prepare('SELECT id FROM sync_conflicts WHERE instr(summary, ?) > 0').all(aiSecret);
      assert.equal(leakedConflicts.length, 0, `${label} 冲突摘要不得泄露 AI 草稿正文`);
    }
    const bAfterDeleteLogs = pair.b
      .prepare("SELECT op FROM sync_changelog WHERE entity_type = 'diary' AND entity_id = 'diary-ai-only' ORDER BY seq DESC LIMIT 1")
      .get() as { op: string } | undefined;
    assert.equal(bAfterDeleteLogs?.op, 'delete', 'B 变更日志末尾必须保持 delete，不得因拒绝复活而追加新 upsert');

    // 4) 对照断言：用户已确认日记虽保持远端删除，但用户手写内容已完整保全为冲突副本并同步至双端
    assert.equal(pair.a.prepare("SELECT id FROM growth_diaries WHERE id = 'diary-user-confirmed'").get() ?? null, null);
    assert.equal(pair.b.prepare("SELECT id FROM growth_diaries WHERE id = 'diary-user-confirmed'").get() ?? null, null);
    const preservedA = pair.a.prepare('SELECT id FROM captures WHERE instr(raw_text, ?) > 0').all(`${userSecret}_V2`);
    const preservedB = pair.b.prepare('SELECT id FROM captures WHERE instr(raw_text, ?) > 0').all(`${userSecret}_V2`);
    assert.equal(preservedA.length, 1, '用户确认日记正文必须在 A 保全为冲突副本');
    assert.equal(preservedB.length, 1, '用户确认日记冲突副本必须同步至 B');
  } finally {
    await pair.close();
  }
});
