/**
 * SHINIAN-ARCH-001I.2 · 游标越过后本地修改保护、删除级联、隔离生命周期、隐私清洗与真实设置 HTTP 恢复全链路回归套件。
 *
 * 覆盖：
 *   I2-14  本地游标越过后 Pull 识别被隔离本地修改（防旧回声覆盖、遇远端真并发保全副本收敛、遇远端删与父删级联子实践保全副本）
 *   I2-15  隔离生命周期去重与目标隔离（同实体再次不兼容编辑原地刷新、改合法态自动收敛、本地删除推送收敛、切换 serverUrl 与 resetCursors 防串库且保留副本）
 *   I2-16  隐私清洗红线（B2）：已清洗/未确认纯 AI 日记草稿绝不进入隔离队列、保全副本、冲突副本、FTS 索引或跨端同步
 *   I2-17  真实 Fastify 设置 HTTP 接口全链路（权限鉴权 401 + Push/Pull「查看 → 保全副本 → 并发新编辑 409 保护 → 两步恢复 → 重试 → 收敛」，核对另一条独立记录并发新编辑完好同步）
 *   I2-18  真实设置 HTTP 接口其余动作（adopt_remote / keep_local_preserve_remote / revalidate_retry）与设置界面契约校验
 */

import { NOW, diaryRow, testRoot } from '../_harness.ts';
import { startDualTenantServer, closeServer, configureClient, insertCap, seedAttempt, readAttempt } from './i2-recovery-fixtures.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import Database from 'better-sqlite3';

const dbMod = await import('../../../src/db/db.ts');
const syncMod = await import('../../../src/server/syncEngineService.ts');
const syncRoutesMod = await import('../../../src/server/syncRoutes.ts');
const attemptWrites = await import('../../../src/db/attemptWrites.ts');
const quarantineDb = await import('../../../src/db/syncQuarantine.ts');
const quarantinePolicy = await import('../../../src/core/syncQuarantinePolicy.ts');
const ftsMod = await import('../../../src/server/ftsSearchService.ts');

/** 构造挂载真实 registerSyncRoutes 的 Fastify 实例，把请求按 Header 绑定到指定租户与调用身份。 */
async function createSettingsFastifyApp(tenantConn: Database.Database) {
  const app = Fastify({ logger: false });
  app.addHook('onRequest', (req, _reply, done) => {
    const role = String(req.headers['x-test-role'] ?? 'anon');
    if (role === 'owner') {
      (req as unknown as { session?: { accountId: string } }).session = { accountId: 'owner-human-1' };
    } else if (role === 'agent') {
      (req as unknown as { agentToken?: { id: string; name: string; scopes: string[] } }).agentToken = {
        id: 'tok-agent-1',
        name: 'sync-bot',
        scopes: ['read', 'write', 'sync'],
      };
    }
    dbMod.runWithTenant(tenantConn, () => {
      done();
    });
  });
  // 注意：Fastify async route 执行阶段跨异步，使用 AsyncLocalStorage 通过 preHandler 持久化不够时，
  // 改在封装每个路由外包 runWithTenant 更稳妥，因此直接用 onRequest 内 enterWith 或包裹 route：
  // 这里用 AsyncLocalStorage 的 runWithTenant 在每个测试请求回调里通过自定义 hook 包裹处理最稳。
  syncRoutesMod.registerSyncRoutes(app);
  await app.ready();
  return app;
}

async function injectAsTenant(
  app: Awaited<ReturnType<typeof createSettingsFastifyApp>>,
  tenantConn: Database.Database,
  opts: { method: 'GET' | 'POST' | 'PATCH'; url: string; role: 'owner' | 'agent' | 'anon'; payload?: unknown },
) {
  return dbMod.runWithTenant(tenantConn, () =>
    app.inject({
      method: opts.method,
      url: opts.url,
      headers: {
        'x-test-role': opts.role,
        ...(opts.payload !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(opts.payload !== undefined ? { payload: JSON.stringify(opts.payload) } : {}),
    }),
  );
}

test('I2-14 本地游标越过后 Pull 仍识别被隔离本地修改：防旧回声覆盖、遇远端并发保全副本、遇远端删与父删级联子实践保全本地副本', async () => {
  // 14A: 本地游标越过后，即使拉取游标滞后再次拉到远端旧 done v1 回声，绝不覆盖本地被隔离的 in_progress v3；
  //      紧接着远端真实并发改备注到 done v2 -> 保全本地 in_progress v3 为冲突副本并自动收敛关闭隔离。
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-14a-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-14a-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantA, () => {
        seedAttempt(tenantA, 'cap-14a', 'att-14a', 'done', '基线v1');
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      // 本地离线两步 -> 推送隔离（last_pushed_seq 越过 att-14a）
      dbMod.runWithTenant(tenantA, () => {
        attemptWrites.updateAttempt('att-14a', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-14a', 2, 'in_progress', NOW + 2000, { resultText: '本地隔离珍贵备注v3' });
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      const viewQ = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
      assert.equal(viewQ.quarantinedCount, 1);
      assert.ok(viewQ.lastPushedSeq >= 4, '本地推送游标已越过 att-14a');

      // 模拟拉取游标回退到 0 再次遇到远端旧 done v1 回声（本地 last_pushed_seq 已经越过它）
      tenantA.prepare("UPDATE sync_remote_state SET last_pulled_seq = 0 WHERE id = 'default'").run();
      const echoRun = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(echoRun.ok, true, echoRun.message);
      assert.equal(readAttempt(tenantA, 'att-14a')?.state, 'in_progress', '旧回声绝不可覆盖已被游标越过的隔离本地修改');
      assert.equal(readAttempt(tenantA, 'att-14a')?.result_text, '本地隔离珍贵备注v3');
      assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).quarantinedCount, 1);

      // 远端发生真实并发编辑（done v1 -> done v2 修改备注）
      dbMod.runWithTenant(tenantB, () => {
        attemptWrites.updateAttempt('att-14a', 1, 'done', NOW + 5000, { resultText: '远端并发新版备注v2' });
      });
      const concRun = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(concRun.ok, true, concRun.message);
      assert.equal(concRun.conflicts, 1, '远端真实并发必须识别为冲突并保全本地被隔离修改');
      assert.equal(readAttempt(tenantA, 'att-14a')?.result_text, '远端并发新版备注v2');
      assert.ok(
        tenantA.prepare("SELECT 1 FROM captures WHERE raw_text LIKE '%本地隔离珍贵备注v3%'").get(),
        '本地被隔离版本内容必须另存为冲突副本零丢失',
      );
      assert.equal(
        dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).quarantinedCount,
        0,
        '冲突已对齐并保全副本后，原隔离记录应自动关闭',
      );
    } finally {
      await closeServer(server);
    }
  }

  // 14B: 本地游标越过后，远端删除所属父念头（级联删除子实践）-> 仍须先保全被隔离的本地子实践副本并关闭隔离
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-14b-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-14b-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantA, () => {
        seedAttempt(tenantA, 'cap-14b', 'att-14b', 'done', '基线v1');
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      dbMod.runWithTenant(tenantA, () => {
        attemptWrites.updateAttempt('att-14b', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-14b', 2, 'in_progress', NOW + 2000, { resultText: '父删前必须保全的子实践v3' });
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).quarantinedCount, 1);

      // 远端删除父念头 cap-14b（触发外键级联删除 att-14b）
      dbMod.runWithTenant(tenantB, () => {
        tenantB.prepare('DELETE FROM captures WHERE id = ?').run('cap-14b');
      });
      const delRun = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
      assert.equal(delRun.ok, true, delRun.message);
      assert.equal(readAttempt(tenantA, 'att-14b'), null, '遵循删除墓碑语义清理主记录');
      assert.ok(
        tenantA.prepare("SELECT 1 FROM captures WHERE raw_text LIKE '%父删前必须保全的子实践v3%'").get(),
        '父删级联子实践前必须完整保全被隔离的本地子实践副本',
      );
      assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).quarantinedCount, 0);
    } finally {
      await closeServer(server);
    }
  }
});

test('I2-15 隔离生命周期与去重：同实体再编辑更新/改合法态收敛/本地删收敛，以及切换 serverUrl 与 resetCursors 防串库不删副本', async () => {
  const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-15-a.sqlite'));
  const tenantB1 = dbMod.openTenant(path.join(testRoot, 'i2-15-b1.sqlite'));
  const tenantB2 = dbMod.openTenant(path.join(testRoot, 'i2-15-b2.sqlite'));
  const srv1 = await startDualTenantServer(tenantB1);
  const srv2 = await startDualTenantServer(tenantB2);

  try {
    configureClient(tenantA, srv1.baseUrl);
    dbMod.runWithTenant(tenantA, () => {
      seedAttempt(tenantA, 'cap-life-1', 'att-life-1', 'done', '基线1');
      seedAttempt(tenantA, 'cap-life-2', 'att-life-2', 'done', '基线2');
    });
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

    // 两条实践均做离线两步隔离
    dbMod.runWithTenant(tenantA, () => {
      attemptWrites.updateAttempt('att-life-1', 1, 'todo', NOW + 1000);
      attemptWrites.updateAttempt('att-life-1', 2, 'in_progress', NOW + 1500, { resultText: 'v3备注' });
      attemptWrites.updateAttempt('att-life-2', 1, 'todo', NOW + 1000);
      attemptWrites.updateAttempt('att-life-2', 2, 'in_progress', NOW + 1500, { resultText: '待删v3' });
    });
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).quarantinedCount, 2);

    // 1) att-life-1 再次本地编辑（仍为 in_progress，升至 v4）：必须重新评估并原地去重更新隔离记录到 v4（绝不重复建行，绝不丢新编辑）
    dbMod.runWithTenant(tenantA, () => {
      attemptWrites.updateAttempt('att-life-1', 3, 'in_progress', NOW + 2000, { resultText: 'v4新编辑' });
    });
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    const vAfterV4 = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
    assert.equal(vAfterV4.quarantinedCount, 2, '同实体再次不兼容编辑必须原地去重');
    const q1 = vAfterV4.quarantinedItems.find((q) => q.entityId === 'att-life-1');
    assert.equal(q1?.localRevision, 4, '隔离记录应刷新至最新本地版本 v4');

    // 先手动保全 att-life-1 副本，稍后检验切换 serverUrl/resetCursors 不得误删已有保全副本
    const preserved = await dbMod.runWithTenant(tenantA, () =>
      syncMod.executeSyncQuarantineAction(q1!.id, {
        action: 'preserve_copy',
        expectedLocalRevision: q1!.localRevision,
        expectedLocalHash: q1!.localHash,
      }),
    );
    assert.equal(preserved.ok, true);
    assert.ok(preserved.preservedCopyId);
    const preservedCopyId = preserved.preservedCopyId!;

    // 2) att-life-1 改回合法单步可转态 todo (v5) -> 再次同步应直接推送成功并自动关闭隔离
    dbMod.runWithTenant(tenantA, () => {
      attemptWrites.updateAttempt('att-life-1', 4, 'todo', NOW + 3000, { resultText: 'v5回到todo' });
    });
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    assert.equal(readAttempt(tenantB1, 'att-life-1')?.state, 'todo');
    assert.equal(readAttempt(tenantB1, 'att-life-1')?.result_text, 'v5回到todo');
    assert.equal(dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView()).quarantinedCount, 1);

    // 3) att-life-2 本地删除 -> 推送删除成功并自动关闭隔离
    dbMod.runWithTenant(tenantA, () => {
      tenantA.prepare('DELETE FROM attempts WHERE id = ?').run('att-life-2');
    });
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    assert.equal(readAttempt(tenantB1, 'att-life-2'), null);
    const afterAllClosed = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
    assert.equal(afterAllClosed.quarantinedCount, 0);
    assert.equal(afterAllClosed.lastSyncStatus, 'ok');

    // 4) 制造新隔离后切换 serverUrl 与 resetCursors：旧目标队列不串入新目标，且已有保全副本完好保留
    dbMod.runWithTenant(tenantA, () => {
      seedAttempt(tenantA, 'cap-srv-iso', 'att-srv-iso', 'done', '目标1基线');
    });
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    dbMod.runWithTenant(tenantA, () => {
      attemptWrites.updateAttempt('att-srv-iso', 1, 'todo', NOW + 4000);
      attemptWrites.updateAttempt('att-srv-iso', 2, 'in_progress', NOW + 4500);
    });
    assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
    const viewSrv1BeforeSwitch = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
    assert.equal(viewSrv1BeforeSwitch.quarantinedCount, 1);
    const oldSrv1QuarantineId = viewSrv1BeforeSwitch.quarantinedItems[0]!.id;

    // 切换到目标服务器 B2 并重置游标
    configureClient(tenantA, srv2.baseUrl, true);
    const viewSrv2 = dbMod.runWithTenant(tenantA, () => syncMod.getSyncRemoteConfigView());
    assert.equal(viewSrv2.quarantinedCount, 0, '切换同步目标后绝不可串库显示旧目标隔离项');
    assert.ok(
      tenantA.prepare('SELECT 1 FROM captures WHERE id = ?').get(preservedCopyId),
      '切换目标与重置游标绝不得删除用户既有保全副本',
    );
    // 切换目标后拿着旧目标隔离 ID 发起动作必须被拒绝，绝不得把旧操作发往 B2
    const staleCrossServerAct = await dbMod.runWithTenant(tenantA, () =>
      syncMod.executeSyncQuarantineAction(oldSrv1QuarantineId, { action: 'apply_via_two_step' }),
    );
    assert.equal(staleCrossServerAct.ok, false, '旧同步目标隔离动作绝不可跨目标执行');
    assert.ok(staleCrossServerAct.statusCode === 404 || staleCrossServerAct.statusCode === 409);
    assert.equal(
      (tenantB2.prepare('SELECT COUNT(*) AS c FROM attempts').get() as { c: number }).c,
      0,
      '目标服务器 B2 不得收到任何来自旧目标的动作写入',
    );

    // 返回原地址后，已清除令牌也能离线保全原文，仍不可执行远端写入。
    const restored = dbMod.runWithTenant(tenantA, () =>
      syncMod.updateSyncRemoteConfig({ serverUrl: srv1.baseUrl, clearToken: true, resetCursors: true }),
    );
    assert.equal(restored.hasToken, false);
    assert.equal(restored.enabled, false);
    assert.ok(restored.quarantinedItems.some((item) => item.id === oldSrv1QuarantineId));
    const offline = await dbMod.runWithTenant(tenantA, () =>
      syncMod.executeSyncQuarantineAction(oldSrv1QuarantineId, { action: 'preserve_copy' }),
    );
    assert.ok(offline.preservedCopyId);
    assert.equal(offline.status.quarantinedCount, 1);
    const retry = await dbMod.runWithTenant(tenantA, () =>
      syncMod.executeSyncQuarantineAction(oldSrv1QuarantineId, { action: 'revalidate_retry' }),
    );
    assert.equal(retry.code, 'sync_not_configured');
  } finally {
    await closeServer(srv1.server);
    await closeServer(srv2.server);
  }
});

test('I2-16 隐私清洗红线（B2）：已清洗/未确认纯 AI 日记草稿绝不进入隔离队列、保全副本、冲突副本、FTS 索引或跨端同步', async () => {
  const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-16-a.sqlite'));
  const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-16-b.sqlite'));
  const { server, baseUrl } = await startDualTenantServer(tenantB);

  try {
    // 1) 策略与数据库层红线断言：拒绝把已清洗或未确认纯 AI 日记写入隔离队列或保全副本
    const unconfirmedAiDiary = {
      id: 'diary-scrubbed-1',
      period_type: 'day',
      period_key: '2026-12-10',
      title: '未确认AI草稿',
      origin: 'ai_draft',
      status: 'draft_generated',
      has_stale_sources: 0,
      body_markdown: '绝密未确认AI敏感正文XYZ999',
      user_reflection: '',
      lock_version: 2,
    };
    const scrubbedAiDiary = {
      ...unconfirmedAiDiary,
      has_stale_sources: 1,
      body_markdown: '',
    };
    assert.equal(quarantinePolicy.isPrivacyRestrictedForQuarantine('diary', unconfirmedAiDiary), true);
    assert.equal(quarantinePolicy.isPrivacyRestrictedForQuarantine('diary', scrubbedAiDiary), true);
    assert.equal(
      quarantinePolicy.buildQuarantinePreservedCopy({
        entityType: 'diary',
        entityId: 'diary-scrubbed-1',
        snapshot: unconfirmedAiDiary,
        localRevision: 1,
        remoteRevision: 2,
        reason: '测试红线',
      }).copyBody,
      null,
      '严禁为未确认纯 AI 日记生成保全副本',
    );
    dbMod.runWithTenant(tenantA, () => {
      assert.throws(
        () =>
          quarantineDb.upsertQuarantineItemInTx({
            serverUrl: baseUrl,
            direction: 'pull',
            entityType: 'diary',
            entityId: 'diary-scrubbed-1',
            reasonCode: 'collapsed_attempt_transition',
            reason: '非法尝试写入隔离队列',
            localRevision: 1,
            localState: null,
            localHash: 'h1',
            remoteRevision: 2,
            remoteState: null,
            remoteHash: 'h2',
            remoteSnapshot: unconfirmedAiDiary,
            baseRevision: 1,
            baseHash: 'h1',
            windowSeq: 1,
            coveredSourceSeq: 1,
          }),
        /隐私保护红线/,
        '隐私受限日记严禁落入 sync_quarantine_items',
      );
    });

    // 2) 双向同步实测：本机已清洗的纯 AI 日记遇远端旧草稿，绝不恢复正文、绝不入队列/副本/FTS
    configureClient(tenantA, baseUrl);
    dbMod.runWithTenant(tenantA, () => {
      const dA = diaryRow('diary-b2', {
        period_key: '2026-12-11',
        origin: 'ai_draft',
        status: 'draft_generated',
        has_stale_sources: 1,
        body_markdown: '',
        user_reflection: '',
        lock_version: 2,
      });
      const cols = Object.keys(dA);
      tenantA
        .prepare(`INSERT INTO growth_diaries (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(...cols.map((k) => dA[k] as never));
    });
    dbMod.runWithTenant(tenantB, () => {
      const dB = diaryRow('diary-b2', {
        period_key: '2026-12-11',
        origin: 'ai_draft',
        status: 'draft_generated',
        has_stale_sources: 0,
        body_markdown: '绝密未确认AI敏感正文XYZ999',
        user_reflection: '',
        lock_version: 1,
      });
      const cols = Object.keys(dB);
      tenantB
        .prepare(`INSERT INTO growth_diaries (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
        .run(...cols.map((k) => dB[k] as never));
    });

    const syncRes = await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow());
    assert.equal(syncRes.ok, true, syncRes.message);
    const localDiary = tenantA
      .prepare('SELECT body_markdown, user_reflection FROM growth_diaries WHERE id = ?')
      .get('diary-b2') as { body_markdown: string; user_reflection: string };
    assert.equal(localDiary.body_markdown, '', '已清洗正文绝不可被远端草稿恢复');
    assert.equal((tenantA.prepare('SELECT COUNT(*) AS c FROM sync_quarantine_items').get() as { c: number }).c, 0);
    assert.equal((tenantA.prepare('SELECT COUNT(*) AS c FROM sync_conflicts').get() as { c: number }).c, 0);
    assert.equal(
      (tenantA.prepare("SELECT COUNT(*) AS c FROM captures WHERE raw_text LIKE '%绝密未确认AI敏感正文XYZ999%'").get() as { c: number }).c,
      0,
    );
    dbMod.runWithTenant(tenantA, () => {
      const ftsHits = ftsMod.runFullTextSearch('XYZ999');
      assert.equal(ftsHits.totalHits, 0, '已清洗正文绝不可进入 FTS 索引');
    });
  } finally {
    await closeServer(server);
  }
});

test('I2-17 真实设置 HTTP 接口全链路（鉴权 + Push/Pull「查看 → 保全 → 并发新编辑 409 保护 → 两步处理 → 重试 → 收敛」且另一条并发新编辑完好送达）', async () => {
  // 17A: Push 方向全链路
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-17a-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-17a-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    const app = await createSettingsFastifyApp(tenantA);

    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantA, () => {
        seedAttempt(tenantA, 'cap-http-push', 'att-http-push', 'done', '基线v1');
        insertCap(tenantA, 'cap-other-concurrent', '另一条独立记录初始内容', 1, NOW);
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      // 离线两步转换进入隔离
      dbMod.runWithTenant(tenantA, () => {
        attemptWrites.updateAttempt('att-http-push', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-http-push', 2, 'in_progress', NOW + 2000, { resultText: '两步重开v3' });
      });
      const firstSyncRes = await injectAsTenant(app, tenantA, { method: 'POST', url: '/api/settings/sync/now', role: 'owner' });
      assert.equal(firstSyncRes.statusCode, 200);

      // 1) 查看 GET /api/settings/sync
      const viewRes = await injectAsTenant(app, tenantA, { method: 'GET', url: '/api/settings/sync', role: 'owner' });
      assert.equal(viewRes.statusCode, 200);
      const viewBody = viewRes.json() as ReturnType<typeof syncMod.getSyncRemoteConfigView>;
      assert.equal(viewBody.lastSyncStatus, 'attention');
      assert.equal(viewBody.quarantinedCount, 1);
      const qItem = viewBody.quarantinedItems[0]!;
      assert.equal(qItem.entityId, 'att-http-push');
      assert.equal(qItem.direction, 'push');
      assert.equal(qItem.localRevision, 3);
      assert.equal(qItem.remoteRevision, 1);

      // 2) 鉴权红线：未登录与 Agent Token 调用恢复接口必须被拒绝（401）
      for (const role of ['anon', 'agent'] as const) {
        const denied = await injectAsTenant(app, tenantA, {
          method: 'POST',
          url: `/api/settings/sync/quarantine/${qItem.id}/action`,
          role,
          payload: { action: 'preserve_copy' },
        });
        assert.equal(denied.statusCode, 401, `${role} 不允许调用人工隔离恢复动作`);
      }

      // 3) 人类所有者先执行 preserve_copy：保全原文副本且保持 open（绝不假装解决）
      const preserveRes = await injectAsTenant(app, tenantA, {
        method: 'POST',
        url: `/api/settings/sync/quarantine/${qItem.id}/action`,
        role: 'owner',
        payload: {
          action: 'preserve_copy',
          expectedLocalRevision: qItem.localRevision,
          expectedRemoteRevision: qItem.remoteRevision,
          expectedLocalHash: qItem.localHash,
          expectedRemoteHash: qItem.remoteHash,
        },
      });
      assert.equal(preserveRes.statusCode, 200);
      const preserveBody = preserveRes.json() as { ok: boolean; preservedCopyId: string; status: typeof viewBody };
      assert.equal(preserveBody.ok, true);
      assert.ok(preserveBody.preservedCopyId);
      assert.equal(preserveBody.status.quarantinedCount, 1, '仅保全副本不得将隔离标为已解决');
      assert.ok(
        (tenantA.prepare('SELECT raw_text FROM captures WHERE id = ?').get(preserveBody.preservedCopyId) as { raw_text: string }).raw_text.includes('两步重开v3'),
      );

      // 4) 并发编辑验证：
      //    (a) 用户修改另一条独立记录 cap-other-concurrent
      //    (b) 用户同时对隔离中的 att-http-push 追加新编辑到 v4
      dbMod.runWithTenant(tenantA, () => {
        tenantA
          .prepare('UPDATE captures SET raw_text = ?, revision = 2, updated_at = ? WHERE id = ?')
          .run('另一条独立记录的并发新编辑v2', NOW + 3500, 'cap-other-concurrent');
        attemptWrites.updateAttempt('att-http-push', 3, 'in_progress', NOW + 3600, { resultText: '并发新编辑v4绝不可被旧操作抹掉' });
      });

      // 拿着旧页面快照（expectedLocalRevision=3）发起处理 -> 必须返回 409 拒绝且保留 v4 新编辑
      const staleRes = await injectAsTenant(app, tenantA, {
        method: 'POST',
        url: `/api/settings/sync/quarantine/${qItem.id}/action`,
        role: 'owner',
        payload: {
          action: 'apply_via_two_step',
          expectedLocalRevision: qItem.localRevision,
          expectedRemoteRevision: qItem.remoteRevision,
          expectedLocalHash: qItem.localHash,
          expectedRemoteHash: qItem.remoteHash,
        },
      });
      assert.equal(staleRes.statusCode, 409, '过期的恢复请求必须被 409 拒绝');
      assert.equal(readAttempt(tenantA, 'att-http-push')?.revision, 4);
      assert.equal(readAttempt(tenantA, 'att-http-push')?.result_text, '并发新编辑v4绝不可被旧操作抹掉');

      // 5) 即使携带旧页面快照（expectedLocalRevision=3）点击 revalidate_retry，也必须放行刷新隔离快照到 v4（仍保持 open），绝不被 409 误拒
      const revalRes = await injectAsTenant(app, tenantA, {
        method: 'POST',
        url: `/api/settings/sync/quarantine/${qItem.id}/action`,
        role: 'owner',
        payload: {
          action: 'revalidate_retry',
          expectedLocalRevision: qItem.localRevision,
          expectedRemoteRevision: qItem.remoteRevision,
          expectedLocalHash: qItem.localHash,
          expectedRemoteHash: qItem.remoteHash,
        },
      });
      assert.equal(revalRes.statusCode, 200, 'revalidate_retry 必须允许在版本漂移后刷新最新快照');
      const refreshedView = (revalRes.json() as { status: typeof viewBody }).status;
      assert.equal(refreshedView.quarantinedCount, 1);
      const qLatest = refreshedView.quarantinedItems[0]!;
      assert.equal(qLatest.localRevision, 4);

      const twoStepRes = await injectAsTenant(app, tenantA, {
        method: 'POST',
        url: `/api/settings/sync/quarantine/${qLatest.id}/action`,
        role: 'owner',
        payload: {
          action: 'apply_via_two_step',
          expectedLocalRevision: qLatest.localRevision,
          expectedRemoteRevision: qLatest.remoteRevision,
          expectedLocalHash: qLatest.localHash,
          expectedRemoteHash: qLatest.remoteHash,
        },
      });
      assert.equal(twoStepRes.statusCode, 200, twoStepRes.body);

      // 6) 再调 POST /api/settings/sync/now 复验彻底收敛，且另一条并发新编辑完整到达对端
      const finalSync = await injectAsTenant(app, tenantA, { method: 'POST', url: '/api/settings/sync/now', role: 'owner' });
      assert.equal(finalSync.statusCode, 200);
      const finalBody = finalSync.json() as { summary: { ok: boolean }; status: typeof viewBody };
      assert.equal(finalBody.summary.ok, true);
      assert.equal(finalBody.status.quarantinedCount, 0);
      assert.equal(finalBody.status.lastSyncStatus, 'ok');
      assert.deepEqual(
        { state: readAttempt(tenantB, 'att-http-push')?.state, result_text: readAttempt(tenantB, 'att-http-push')?.result_text },
        { state: 'in_progress', result_text: '并发新编辑v4绝不可被旧操作抹掉' },
      );
      assert.equal(
        (tenantB.prepare('SELECT raw_text FROM captures WHERE id = ?').get('cap-other-concurrent') as { raw_text: string }).raw_text,
        '另一条独立记录的并发新编辑v2',
        '另一条独立记录的并发新编辑必须完整同步到达对端',
      );
    } finally {
      await app.close();
      await closeServer(server);
    }
  }

  // 17B: Pull 方向全链路（查看 -> 远端并发漂移 409 保护 -> 刷新后两步合法应用 -> 收敛 + 另一条独立记录并发编辑送达）
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-17b-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-17b-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    const app = await createSettingsFastifyApp(tenantA);

    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantB, () => {
        seedAttempt(tenantB, 'cap-http-pull', 'att-http-pull', 'done', '远端基线v1');
      });
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);

      // 远端离线两步 -> A 拉取进入 Pull 隔离
      dbMod.runWithTenant(tenantB, () => {
        attemptWrites.updateAttempt('att-http-pull', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-http-pull', 2, 'in_progress', NOW + 2000, { resultText: '远端两步v3' });
      });
      const pullSync = await injectAsTenant(app, tenantA, { method: 'POST', url: '/api/settings/sync/now', role: 'owner' });
      assert.equal(pullSync.statusCode, 200);
      const qPull = (pullSync.json() as { status: ReturnType<typeof syncMod.getSyncRemoteConfigView> }).status.quarantinedItems[0]!;
      assert.equal(qPull.direction, 'pull');
      assert.equal(qPull.remoteRevision, 3);

      // 远端又并发更新到 v4，且本地新增一条独立记录 cap-local-parallel
      dbMod.runWithTenant(tenantB, () => {
        attemptWrites.updateAttempt('att-http-pull', 3, 'in_progress', NOW + 3000, { resultText: '远端最新并发v4' });
      });
      dbMod.runWithTenant(tenantA, () => {
        insertCap(tenantA, 'cap-local-parallel', '本机独立记录并发新编辑', 1, NOW + 3100);
      });

      // 旧远程预期版本被 409 拦截并自动刷新远端快照
      const stalePull = await injectAsTenant(app, tenantA, {
        method: 'POST',
        url: `/api/settings/sync/quarantine/${qPull.id}/action`,
        role: 'owner',
        payload: {
          action: 'apply_via_two_step',
          expectedLocalRevision: qPull.localRevision,
          expectedRemoteRevision: qPull.remoteRevision,
          expectedLocalHash: qPull.localHash,
          expectedRemoteHash: qPull.remoteHash,
        },
      });
      assert.equal(stalePull.statusCode, 409);
      const refreshedPullQ = (stalePull.json() as { status: ReturnType<typeof syncMod.getSyncRemoteConfigView> }).status.quarantinedItems[0]!;
      assert.equal(refreshedPullQ.remoteRevision, 4);

      // 用刷新后的版本执行两步合法应用 -> 双端收敛且本地独立新记录同步到 B
      const applyPull = await injectAsTenant(app, tenantA, {
        method: 'POST',
        url: `/api/settings/sync/quarantine/${refreshedPullQ.id}/action`,
        role: 'owner',
        payload: {
          action: 'apply_via_two_step',
          expectedLocalRevision: refreshedPullQ.localRevision,
          expectedRemoteRevision: refreshedPullQ.remoteRevision,
          expectedLocalHash: refreshedPullQ.localHash,
          expectedRemoteHash: refreshedPullQ.remoteHash,
        },
      });
      assert.equal(applyPull.statusCode, 200, applyPull.body);
      const endView = (applyPull.json() as { status: ReturnType<typeof syncMod.getSyncRemoteConfigView> }).status;
      assert.equal(endView.quarantinedCount, 0);
      assert.equal(endView.lastSyncStatus, 'ok');
      assert.deepEqual(
        { state: readAttempt(tenantA, 'att-http-pull')?.state, result_text: readAttempt(tenantA, 'att-http-pull')?.result_text },
        { state: 'in_progress', result_text: '远端最新并发v4' },
      );
      assert.ok(tenantB.prepare('SELECT 1 FROM captures WHERE id = ?').get('cap-local-parallel'));
    } finally {
      await app.close();
      await closeServer(server);
    }
  }
});

test('I2-18 真实设置 HTTP 动作矩阵（adopt_remote / keep_local_preserve_remote / revalidate_retry 收敛）与设置界面契约验证', async () => {
  // 18A: Push 隔离 -> adopt_remote（保全本地副本 + 合法采纳远端 done 并收敛）
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-18a-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-18a-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    const app = await createSettingsFastifyApp(tenantA);
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantA, () => seedAttempt(tenantA, 'cap-18a', 'att-18a', 'done', '远端标准版'));
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      dbMod.runWithTenant(tenantA, () => {
        attemptWrites.updateAttempt('att-18a', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-18a', 2, 'in_progress', NOW + 2000, { resultText: '待保全的本地实验备注' });
      });
      await injectAsTenant(app, tenantA, { method: 'POST', url: '/api/settings/sync/now', role: 'owner' });
      const q = (await injectAsTenant(app, tenantA, { method: 'GET', url: '/api/settings/sync', role: 'owner' })).json().quarantinedItems[0];

      const res = await injectAsTenant(app, tenantA, {
        method: 'POST',
        url: `/api/settings/sync/quarantine/${q.id}/action`,
        role: 'owner',
        payload: {
          action: 'adopt_remote',
          expectedLocalRevision: q.localRevision,
          expectedRemoteRevision: q.remoteRevision,
          expectedLocalHash: q.localHash,
          expectedRemoteHash: q.remoteHash,
        },
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json() as { preservedCopyId: string; status: ReturnType<typeof syncMod.getSyncRemoteConfigView> };
      assert.ok(body.preservedCopyId);
      assert.equal(body.status.quarantinedCount, 0);
      assert.equal(body.status.lastSyncStatus, 'ok');
      assert.equal(readAttempt(tenantA, 'att-18a')?.state, 'done');
      assert.ok(
        (tenantA.prepare('SELECT raw_text FROM captures WHERE id = ?').get(body.preservedCopyId) as { raw_text: string }).raw_text.includes('待保全的本地实验备注'),
      );
    } finally {
      await app.close();
      await closeServer(server);
    }
  }

  // 18B: Pull 隔离 -> keep_local_preserve_remote（保全远端副本 + 保留本机 done 提版推向远端收敛）
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-18b-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-18b-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    const app = await createSettingsFastifyApp(tenantA);
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantB, () => seedAttempt(tenantB, 'cap-18b', 'att-18b', 'done', '本地想保留的完成态'));
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      dbMod.runWithTenant(tenantB, () => {
        attemptWrites.updateAttempt('att-18b', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-18b', 2, 'in_progress', NOW + 2000, { resultText: '远端需保全的进行中备注' });
      });
      await injectAsTenant(app, tenantA, { method: 'POST', url: '/api/settings/sync/now', role: 'owner' });
      const q = (await injectAsTenant(app, tenantA, { method: 'GET', url: '/api/settings/sync', role: 'owner' })).json().quarantinedItems[0];

      const res = await injectAsTenant(app, tenantA, {
        method: 'POST',
        url: `/api/settings/sync/quarantine/${q.id}/action`,
        role: 'owner',
        payload: {
          action: 'keep_local_preserve_remote',
          expectedLocalRevision: q.localRevision,
          expectedRemoteRevision: q.remoteRevision,
          expectedLocalHash: q.localHash,
          expectedRemoteHash: q.remoteHash,
        },
      });
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json() as { preservedCopyId: string; status: ReturnType<typeof syncMod.getSyncRemoteConfigView> };
      assert.ok(body.preservedCopyId);
      assert.equal(body.status.quarantinedCount, 0);
      assert.equal(body.status.lastSyncStatus, 'ok');
      assert.equal(readAttempt(tenantA, 'att-18b')?.state, 'done');
      assert.equal(readAttempt(tenantB, 'att-18b')?.state, 'done');
      assert.ok(
        (tenantA.prepare('SELECT raw_text FROM captures WHERE id = ?').get(body.preservedCopyId) as { raw_text: string }).raw_text.includes('远端需保全的进行中备注'),
      );
    } finally {
      await app.close();
      await closeServer(server);
    }
  }

  // 18C: revalidate_retry（远端先仍不兼容保持 open -> 远端合法切回 todo 后 revalidate_retry 自动收敛）
  {
    const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-18c-a.sqlite'));
    const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-18c-b.sqlite'));
    const { server, baseUrl } = await startDualTenantServer(tenantB);
    const app = await createSettingsFastifyApp(tenantA);
    try {
      configureClient(tenantA, baseUrl);
      dbMod.runWithTenant(tenantA, () => seedAttempt(tenantA, 'cap-18c', 'att-18c', 'done', '基线'));
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      assert.equal((await dbMod.runWithTenant(tenantA, () => syncMod.runSyncNow())).ok, true);
      dbMod.runWithTenant(tenantA, () => {
        attemptWrites.updateAttempt('att-18c', 1, 'todo', NOW + 1000);
        attemptWrites.updateAttempt('att-18c', 2, 'in_progress', NOW + 2000, { resultText: '等待重校验收敛' });
      });
      await injectAsTenant(app, tenantA, { method: 'POST', url: '/api/settings/sync/now', role: 'owner' });
      const q = (await injectAsTenant(app, tenantA, { method: 'GET', url: '/api/settings/sync', role: 'owner' })).json().quarantinedItems[0];

      const stillOpen = await injectAsTenant(app, tenantA, {
        method: 'POST',
        url: `/api/settings/sync/quarantine/${q.id}/action`,
        role: 'owner',
        payload: { action: 'revalidate_retry' },
      });
      assert.equal(stillOpen.statusCode, 200);
      assert.equal(stillOpen.json().code, 'still_open');
      assert.equal(stillOpen.json().status.quarantinedCount, 1);

      // 远端主动把实践切回 todo（done -> todo 合法单步），随后再调 revalidate_retry 应自动推送并收敛
      dbMod.runWithTenant(tenantB, () => {
        attemptWrites.updateAttempt('att-18c', 1, 'todo', NOW + 3000);
      });
      const converged = await injectAsTenant(app, tenantA, {
        method: 'POST',
        url: `/api/settings/sync/quarantine/${q.id}/action`,
        role: 'owner',
        payload: { action: 'revalidate_retry' },
      });
      assert.equal(converged.statusCode, 200, converged.body);
      assert.equal(converged.json().status.quarantinedCount, 0);
      assert.equal(converged.json().status.lastSyncStatus, 'ok');
      assert.equal(readAttempt(tenantB, 'att-18c')?.state, 'in_progress');
    } finally {
      await app.close();
      await closeServer(server);
    }
  }

  // 18D: 前端设置组件与 API 契约核验（确认渲染路径暴露待处理数、对象、原因、双方版本、全部动作与上次结果，并透传版本重验字段）
  {
    const uiSrc = fs.readFileSync(
      path.resolve('src/client/v2/settings/SyncSettingsSection.tsx'),
      'utf8',
    );
    const apiSrc = fs.readFileSync(path.resolve('src/client/api.ts'), 'utf8');
    assert.match(uiSrc, /quarantinedCount/);
    assert.match(uiSrc, /quarantinedItems/);
    assert.match(uiSrc, /expectedLocalRevision/);
    assert.match(uiSrc, /expectedRemoteRevision/);
    assert.match(uiSrc, /expectedLocalHash/);
    assert.match(uiSrc, /expectedRemoteHash/);
    assert.match(uiSrc, /lastResult/);
    assert.match(uiSrc, /lastAction/);
    assert.match(uiSrc, /preservedCopyId/);
    assert.match(uiSrc, /apply_via_two_step/);
    assert.match(uiSrc, /preserve_copy/);
    assert.match(uiSrc, /availableActions/);
    assert.match(uiSrc, /重新校验并重试/);
    assert.match(apiSrc, /\/settings\/sync\/quarantine\/\$\{encodeURIComponent\(id\)\}\/action/);
  }
});

test('I2-19 CE7a 与重验分页上限：open 隔离超 100 条总数不截断，拉取超过 100 页显式返回 502', async () => {
  const tenantA = dbMod.openTenant(path.join(testRoot, 'i2-19-a.sqlite'));
  const tenantB = dbMod.openTenant(path.join(testRoot, 'i2-19-b.sqlite'));
  let pullCalls = 0;
  const { server, baseUrl } = await startDualTenantServer(tenantB, {
    onPull: (cursor) => { pullCalls += 1; return { changes: [], nextCursor: cursor + 1, latestSeq: cursor + 9999, hasMore: true }; },
  });
  const app = await createSettingsFastifyApp(tenantA);
  try {
    configureClient(tenantA, baseUrl);
    let lastId = '';
    dbMod.runWithTenant(tenantA, () => {
      for (let i = 0; i < 105; i++) {
        lastId = quarantineDb.upsertQuarantineItemInTx({
          serverUrl: baseUrl, direction: 'push', entityType: 'attempt', entityId: `att-ce7a-${i}`,
          reasonCode: 'collapsed_attempt_transition', reason: `超百条 ${i}`,
          localRevision: 3, localState: 'in_progress', localHash: `lh-${i}`,
          remoteRevision: 1, remoteState: 'done', remoteHash: `rh-${i}`,
          remoteSnapshot: null, baseRevision: 1, baseHash: null, windowSeq: i + 1, coveredSourceSeq: i + 1,
        }).id;
      }
    });
    const viewRes = await injectAsTenant(app, tenantA, { method: 'GET', url: '/api/settings/sync', role: 'owner' });
    assert.equal(viewRes.statusCode, 200);
    const viewBody = viewRes.json() as ReturnType<typeof syncMod.getSyncRemoteConfigView>;
    assert.equal(viewBody.quarantinedCount, 105, 'quarantinedCount 不得被 LIMIT 100 截断');
    assert.equal(viewBody.quarantinedItems.length, 100, 'quarantinedItems 列表仍限制最多 100 条');

    const res = await injectAsTenant(app, tenantA, {
      method: 'POST', url: `/api/settings/sync/quarantine/${lastId}/action`, role: 'owner',
      payload: { action: 'revalidate_retry' },
    });
    assert.equal(pullCalls, 100);
    assert.equal(res.statusCode, 502);
    const body = res.json() as { ok: boolean; code: string; message: string; status: ReturnType<typeof syncMod.getSyncRemoteConfigView> };
    assert.equal(body.ok, false);
    assert.equal(body.code, 'remote_revalidation_failed');
    assert.match(body.message, /远端变更数量超过单次重验分页上限/);
    assert.equal(body.status.quarantinedCount, 105, '分页超限绝不可误判远端已删除或收敛');
  } finally {
    await app.close();
    await closeServer(server);
  }
});
