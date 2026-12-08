/**
 * DESKTOP-BOOT-003D · A 项纯逻辑单元测试 —— 停机回执判定与 SQLite checkpoint 结果判定。
 *
 * 被测实现：`desktop/stopReceipt.ts`（FIX-04）与 `src/db/walCheckpoint.ts`（FIX-04）。
 * 边界：纯函数，零 I/O；**不打开任何真实数据库**（只判定 pragma 返回值）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  chooseReceipt,
  decideExitCode,
  isEmptyReceipt,
  isCleanShutdown,
} from '../../desktop/stopReceipt.ts';
import { judgeWalCheckpointResult } from '../../src/db/walCheckpoint.ts';

/* ==========================================================================
 * T07 停机回执不可覆盖
 * ========================================================================== */

const realReceipt = { graceful: true, dbClose: 'ok' as const, walCheckpoint: 'ok' as const };
const emptyReceipt = { graceful: true, dbClose: 'not-initialized' as const, walCheckpoint: 'not-initialized' as const };
const failedReceipt = { graceful: true, dbClose: 'failed' as const, walCheckpoint: 'failed' as const };

test('T07-3 空实例回执识别：只有两侧都是 not-initialized 才算空实例（正向 + 反向）', () => {
  assert.equal(isEmptyReceipt(emptyReceipt), true);
  assert.equal(isEmptyReceipt(realReceipt), false);
  // 反向：一侧有真实结论就不是空实例（否则会丢掉真实的关闭结果）。
  assert.equal(isEmptyReceipt({ graceful: true, dbClose: 'ok', walCheckpoint: 'not-initialized' }), false);
  assert.equal(isEmptyReceipt({ graceful: true, dbClose: 'not-initialized', walCheckpoint: 'failed' }), false);
  assert.equal(isEmptyReceipt(null), false);
});

test('T07-4 回执选择：后到的空实例回执不得覆盖先前的真实结论（反向回归）', () => {
  const chosen = chooseReceipt(realReceipt, emptyReceipt);
  assert.equal(chosen.ignored, true);
  assert.deepEqual(chosen.receipt, realReceipt);
});

test('T07-4b 回执选择：真实结论可以被更晚的真实结论替换（正向）', () => {
  const later = { graceful: true, dbClose: 'failed' as const, walCheckpoint: 'ok' as const };
  const chosen = chooseReceipt(realReceipt, later);
  assert.equal(chosen.ignored, false);
  assert.deepEqual(chosen.receipt, later);

  // 空实例 → 真实结论属于"信息量提升"，必须采纳。
  const upgraded = chooseReceipt(emptyReceipt, realReceipt);
  assert.equal(upgraded.ignored, false);
  assert.deepEqual(upgraded.receipt, realReceipt);
});

test('T07-4c 回执选择：null 边界（未收到 / 后到 null 不抹掉已有结论）', () => {
  assert.deepEqual(chooseReceipt(null, null), { receipt: null, ignored: false });
  assert.deepEqual(chooseReceipt(null, realReceipt), { receipt: realReceipt, ignored: false });
  assert.deepEqual(chooseReceipt(realReceipt, null), { receipt: realReceipt, ignored: false });
});

test('T07-5 干净停机判定：可信 exit + graceful + dbClose=ok 缺一不可（正向 + 反向）', () => {
  const clean = { confirmed: true, trustedEvidence: true, receipt: realReceipt };
  assert.equal(isCleanShutdown(clean), true);

  // 反向：任一条件缺失都不得判为干净停机。
  assert.equal(isCleanShutdown({ ...clean, confirmed: false }), false);
  assert.equal(isCleanShutdown({ ...clean, trustedEvidence: false }), false);
  assert.equal(isCleanShutdown({ ...clean, receipt: null }), false);
  assert.equal(isCleanShutdown({ ...clean, receipt: failedReceipt }), false);
  assert.equal(isCleanShutdown({ ...clean, receipt: { ...realReceipt, graceful: false } }), false);
});

test('T07-6 退出码：未干净停机或未释放锁不得以 0 退出（反向）', () => {
  assert.equal(decideExitCode({ requestedCode: 0, cleanShutdown: true, lockReleased: true }), 0);
  assert.equal(decideExitCode({ requestedCode: 0, cleanShutdown: false, lockReleased: true }), 1);
  assert.equal(decideExitCode({ requestedCode: 0, cleanShutdown: true, lockReleased: false }), 1);
  // 正向：调用方已给出非 0 退出码时如实保留。
  assert.equal(decideExitCode({ requestedCode: 3, cleanShutdown: true, lockReleased: true }), 3);
  assert.equal(decideExitCode({ requestedCode: 3, cleanShutdown: false, lockReleased: false }), 3);
});

/* ==========================================================================
 * T08 SQLite checkpoint 结果判断
 * ========================================================================== */

test('T08-1 checkpoint：busy=0 才算成功（正向）', () => {
  const verdict = judgeWalCheckpointResult([{ busy: 0, log: 12, checkpointed: 12 }]);
  assert.deepEqual(verdict, { state: 'ok', reason: null, busy: 0 });
});

test('T08-2 checkpoint：busy_flag 别名同样被识别（正向）', () => {
  const verdict = judgeWalCheckpointResult([{ busy_flag: 0, log: 4, checkpointed: 4 }]);
  assert.equal(verdict.state, 'ok');
  assert.equal(verdict.busy, 0);
});

test('T08-3 checkpoint：busy≠0 必须判失败并如实带出 busy（反向）', () => {
  const verdict = judgeWalCheckpointResult([{ busy: 3, log: 9, checkpointed: 6 }]);
  assert.equal(verdict.state, 'failed');
  assert.equal(verdict.reason, 'wal_busy');
  assert.equal(verdict.busy, 3);
});

test('T08-4 checkpoint：缺失/不可解析的返回值一律失败（反向矩阵）', () => {
  assert.deepEqual(judgeWalCheckpointResult(undefined), { state: 'failed', reason: 'wal_result_missing', busy: null });
  assert.deepEqual(judgeWalCheckpointResult(null), { state: 'failed', reason: 'wal_result_missing', busy: null });
  assert.equal(judgeWalCheckpointResult([]).reason, 'wal_result_unparsed');
  assert.equal(judgeWalCheckpointResult(['busy']).reason, 'wal_row_unparsed');
  // 空数组行是"对象但没有 busy 字段"，与"整行不是对象"分开归因。
  assert.equal(judgeWalCheckpointResult([[]]).reason, 'wal_busy_unparsed');
  assert.equal(judgeWalCheckpointResult([{ log: 0 }]).reason, 'wal_busy_unparsed');
  assert.equal(judgeWalCheckpointResult([{ busy: '0' }]).reason, 'wal_busy_unparsed');
  assert.equal(judgeWalCheckpointResult([{ busy: Number.NaN }]).reason, 'wal_busy_unparsed');
  assert.equal(judgeWalCheckpointResult({ busy: 0 }).reason, 'wal_result_unparsed', '非数组不得被当成结果行');
});
