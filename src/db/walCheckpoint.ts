/**
 * `PRAGMA wal_checkpoint(TRUNCATE)` 返回值的判定（DESKTOP-BOOT-003D FIX-04）。
 *
 * 为什么单独成文件：审计指出「SQLite checkpoint 必须检查实际返回的 busy 等字段」，
 * 而旧实现只要 pragma 不抛错就记 `ok`。判定逻辑抽成纯函数后可离线单测，
 * `src/db/db.ts` 使用**同一份**实现。
 */

export type WalCheckpointVerdict = {
  /** 汇总结论：只有 busy === 0 才是 `ok`。 */
  readonly state: 'ok' | 'failed' | 'skipped';
  /** 失败原因（非敏感，可直接进日志/回执）。 */
  readonly reason: string | null;
  /** 解析到的 busy 值（无法解析为 null）。 */
  readonly busy: number | null;
};

/**
 * 判定一次 checkpoint 的返回值。
 *
 * better-sqlite3 的 `pragma('wal_checkpoint(TRUNCATE)')` 在成功且有结果时返回
 * `[{ busy, log, checkpointed }]`（字段名在不同版本可能为 `busy`/`busy_flag`）。
 * 任何无法解析、或 bushy !== 0 的情形都按失败处理 —— 宁可报告"未干净关闭"，
 * 也不能把「读者占用导致 checkpoint 没做成」说成成功。
 */
export function judgeWalCheckpointResult(raw: unknown): WalCheckpointVerdict {
  if (raw === undefined || raw === null) {
    return { state: 'failed', reason: 'wal_result_missing', busy: null };
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { state: 'failed', reason: 'wal_result_unparsed', busy: null };
  }
  const row = raw[0];
  if (typeof row !== 'object' || row === null) {
    return { state: 'failed', reason: 'wal_row_unparsed', busy: null };
  }
  const record = row as Record<string, unknown>;
  const candidate = record['busy'] ?? record['busy_flag'];
  if (typeof candidate !== 'number' || !Number.isFinite(candidate)) {
    return { state: 'failed', reason: 'wal_busy_unparsed', busy: null };
  }
  if (candidate !== 0) {
    return { state: 'failed', reason: 'wal_busy', busy: candidate };
  }
  return { state: 'ok', reason: null, busy: 0 };
}
