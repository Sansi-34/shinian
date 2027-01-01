/** 同步期间的本机重写、对端重写与切换目标。所有 HTTP 服务仅使用临时库及回环地址。 */
import { NOW, testRoot } from '../_harness.ts';
import { startDualTenantServer, closeServer, configureClient, insertCap, seedAttempt, readAttempt } from './i2-recovery-fixtures.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { openTenant, runWithTenant } from '../../../src/db/db.ts';
import { updateAttempt } from '../../../src/db/attemptWrites.ts';
import { executeSyncQuarantineAction, getSyncRemoteConfigView, runSyncNow } from '../../../src/server/syncEngineService.ts';

function client(prefix: string) {
  const local = openTenant(path.join(testRoot, prefix + '-local.sqlite'));
  const remote = openTenant(path.join(testRoot, prefix + '-remote.sqlite'));
  return {
    local, remote,
    sync: () => runWithTenant(local, () => runSyncNow()),
    status: () => runWithTenant(local, () => getSyncRemoteConfigView()),
  };
}

test('恢复等待远端回包时本地有新编辑，两步拉取应中止且保留本机内容', async () => {
  const { local, remote, sync, status } = client('recover-pull');
  let editDuringRead = false;
  const { server, baseUrl } = await startDualTenantServer(remote, {
    onPull(_cursor, _limit, rows) {
      if (editDuringRead) {
        editDuringRead = false;
        runWithTenant(local, () => updateAttempt('a', 1, 'done', NOW + 3000, { resultText: '本机等待期间写下的内容' }));
      }
      return rows;
    },
  });
  try {
    configureClient(local, baseUrl);
    runWithTenant(remote, () => seedAttempt(remote, 'cap', 'a', 'done', '原始记录'));
    assert.equal((await sync()).ok, true);
    runWithTenant(remote, () => {
      updateAttempt('a', 1, 'todo', NOW + 1000);
      updateAttempt('a', 2, 'in_progress', NOW + 2000, { resultText: '远端多步修改' });
    });
    assert.equal((await sync()).ok, true);
    const q = status().quarantinedItems[0]!;
    assert.equal(q.direction, 'pull');
    editDuringRead = true;
    const result = await runWithTenant(local, () => executeSyncQuarantineAction(q.id, {
      action: 'apply_via_two_step', expectedLocalRevision: 1, expectedRemoteRevision: 3,
    }));
    assert.equal(result.statusCode, 409);
    assert.equal(result.code, 'quarantine_version_changed');
    assert.equal(readAttempt(local, 'a')?.result_text, '本机等待期间写下的内容');
    assert.equal(readAttempt(remote, 'a')?.result_text, '远端多步修改');
    assert.equal(status().quarantinedCount, 1);
  } finally {
    await closeServer(server);
  }
});

test('重新校验不能把已改写的远端当作已确认基线，重复点击也不覆盖', async () => {
  const { local, remote, sync, status } = client('recover-push');
  const { server, baseUrl } = await startDualTenantServer(remote);
  try {
    configureClient(local, baseUrl);
    runWithTenant(local, () => seedAttempt(local, 'cap', 'a', 'done', '基线'));
    assert.equal((await sync()).ok, true);
    assert.equal((await sync()).ok, true);
    runWithTenant(local, () => {
      updateAttempt('a', 1, 'todo', NOW + 1000);
      updateAttempt('a', 2, 'in_progress', NOW + 2000, { resultText: '本机离线修改' });
    });
    assert.equal((await sync()).ok, true);
    const q = status().quarantinedItems[0]!;
    assert.equal(q.direction, 'push');
    runWithTenant(remote, () => updateAttempt('a', 1, 'todo', NOW + 2500, { resultText: '另一台设备的补充记录' }));
    for (let retry = 0; retry < 2; retry++) {
      const result = await runWithTenant(local, () => executeSyncQuarantineAction(q.id, { action: 'revalidate_retry' }));
      assert.equal(result.statusCode, 409);
      assert.equal(result.code, 'quarantine_version_changed');
      assert.equal(readAttempt(remote, 'a')?.result_text, '另一台设备的补充记录');
      assert.equal(readAttempt(local, 'a')?.result_text, '本机离线修改');
      assert.equal(status().quarantinedCount, 1);
    }
  } finally {
    await closeServer(server);
  }
});

test('拉取期间切换目标，旧任务不得写入新游标或继续把新数据推到旧目标', async () => {
  const { local, remote, sync, status } = client('switch');
  const next = openTenant(path.join(testRoot, 'switch-next.sqlite'));
  const target = await startDualTenantServer(next);
  let switched = false;
  const old = await startDualTenantServer(remote, {
    onPull(_cursor, _limit, rows) {
      if (!switched) {
        switched = true;
        configureClient(local, target.baseUrl);
        insertCap(local, 'new-local', '切换后新增的内容');
      }
      return rows;
    },
  });
  const has = (db: typeof local, id: string) => Boolean(db.prepare('SELECT id FROM captures WHERE id=?').get(id));
  try {
    insertCap(remote, 'old-remote', '旧目标内容');
    insertCap(next, 'next-remote', '新目标第一条');
    configureClient(local, old.baseUrl);
    assert.equal((await sync()).ok, false);
    assert.equal(switched, true);
    assert.equal(status().serverUrl, target.baseUrl);
    assert.equal(status().lastPulledSeq, 0);
    assert.equal(status().lastPushedSeq, 0);
    assert.ok(!has(local, 'old-remote'));
    assert.ok(!has(remote, 'new-local'));
    assert.equal((await sync()).ok, true);
    assert.ok(has(local, 'next-remote'));
    assert.ok(has(next, 'new-local'));
    assert.ok(!has(remote, 'new-local'));
  } finally {
    await closeServer(old.server);
    await closeServer(target.server);
  }
});
