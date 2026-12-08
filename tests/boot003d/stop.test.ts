/**
 * DESKTOP-BOOT-003D FIX-04 · 停机结论判定的纯逻辑测试。
 *
 * 覆盖：停机回执不可被"空实例回执"覆盖、干净停机判据、退出码、checkpoint busy 判定。
 * 纯内存对象，不开数据库、不起进程。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  chooseReceipt,
  decideExitCode,
  isEmptyReceipt,
  isCleanShutdown,
} from '../../desktop/stopReceipt.ts';
import { judgeWalCheckpointResult } from '../../src/db/walCheckpoint.ts';

const realReceipt = { graceful: true, dbClose: 'ok' as const, walCheckpoint: 'ok' as const };
const emptyReceipt = { graceful: true, dbClose: 'not-initialized' as const, walCheckpoint: 'not-initialized' as const };

test('空实例回执不得覆盖真实关闭结论', () => {
  const chosen = chooseReceipt(realReceipt, emptyReceipt);
  assert.equal(chosen.ignored, true);
  assert.equal(chosen.receipt, realReceipt);
  assert.equal(isEmptyReceipt(emptyReceipt), true);
  assert.equal(isEmptyReceipt(realReceipt), false);
});

test('真实回执可以替换旧结论，空回执也可以作为首份回执', () => {
  const failedReceipt = { graceful: false, dbClose: 'failed' as const, walCheckpoint: 'failed' as const };
  assert.equal(chooseReceipt(realReceipt, failedReceipt).ignored, false);
  assert.equal(chooseReceipt(realReceipt, failedReceipt).receipt, failedReceipt);
  assert.equal(chooseReceipt(null, emptyReceipt).receipt, emptyReceipt);
  assert.equal(chooseReceipt(realReceipt, null).receipt, realReceipt);
});

test('干净停机必须同时满足：可信退出 + 回执 graceful + dbClose=ok', () => {
  assert.equal(isCleanShutdown({ confirmed: true, trustedEvidence: true, receipt: realReceipt }), true);
  assert.equal(isCleanShutdown({ confirmed: false, trustedEvidence: false, receipt: realReceipt }), false);
  assert.equal(isCleanShutdown({ confirmed: true, trustedEvidence: false, receipt: realReceipt }), false);
  assert.equal(isCleanShutdown({ confirmed: true, trustedEvidence: true, receipt: null }), false);
  assert.equal(
    isCleanShutdown({
      confirmed: true,
      trustedEvidence: true,
      receipt: { graceful: true, dbClose: 'failed', walCheckpoint: 'failed' },
    }),
    false,
  );
});

test('退出码：异常关闭或释锁失败不得为 0', () => {
  assert.equal(decideExitCode({ requestedCode: 0, cleanShutdown: true, lockReleased: true }), 0);
  assert.equal(decideExitCode({ requestedCode: 0, cleanShutdown: false, lockReleased: true }), 1);
  assert.equal(decideExitCode({ requestedCode: 0, cleanShutdown: true, lockReleased: false }), 1);
  assert.equal(decideExitCode({ requestedCode: 3, cleanShutdown: false, lockReleased: false }), 3);
});

test('WAL checkpoint：必须检查 busy，不许"没抛错就算 ok"', () => {
  assert.equal(judgeWalCheckpointResult([{ busy: 0, log: 12, checkpointed: 12 }]).state, 'ok');
  const busy = judgeWalCheckpointResult([{ busy: 1, log: 12, checkpointed: 0 }]);
  assert.equal(busy.state, 'failed');
  assert.equal(busy.reason, 'wal_busy');
  assert.equal(busy.busy, 1);
  assert.equal(judgeWalCheckpointResult(undefined).state, 'failed');
  assert.equal(judgeWalCheckpointResult([]).state, 'failed');
  assert.equal(judgeWalCheckpointResult([{ busy: 'zero' }]).state, 'failed');
  assert.equal(judgeWalCheckpointResult([{ busy_flag: 2 }]).state, 'failed');
});
