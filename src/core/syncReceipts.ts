import type { SyncEntityKind } from './syncEchoPolicy';
import type { SyncPushItemOutcome, SyncPushRejectionDetail } from './syncQuarantinePolicy';

type Key = { entityType: SyncEntityKind; entityId: string };
const keyOf = (entry: Key) => entry.entityType + ':' + entry.entityId;
const isCounter = (n: number) => Number.isSafeInteger(n) && n >= 0;
const isRecord = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value);

type PullPage = {
  changes: Array<Key & {
    seq: number; coveredSeq?: number; op: 'upsert' | 'delete'; data: Record<string, unknown> | null;
  }>;
  nextCursor: number;
  latestSeq: number;
  hasMore: boolean;
};

/** 同一页会按依赖重排、同一实体多次变更会折叠。允许序号有间隙，拒绝空跳和重复。 */
export function assertPullPage(page: PullPage, cursor: number, allowed: readonly string[]) {
  const invalid = () => { throw new Error('远端同步分页不完整或游标异常，本页未应用。请核对云端数据并重试。'); };
  if (!page || !Array.isArray(page.changes) || page.changes.length > 200
      || !isCounter(page.nextCursor) || !isCounter(page.latestSeq)
      || page.nextCursor < cursor || page.latestSeq < page.nextCursor
      || page.hasMore !== (page.nextCursor < page.latestSeq)
      || (page.hasMore && page.nextCursor === cursor)) invalid();
  const seen = new Set<string>();
  const sequences = new Set<number>();
  let max = cursor;
  for (const row of page.changes) {
    if (!row || !allowed.includes(row.entityType) || typeof row.entityId !== 'string' || !row.entityId.trim()
        || !isCounter(row.seq) || row.seq <= cursor || row.seq > page.nextCursor
        || (row.coveredSeq !== undefined && (!isCounter(row.coveredSeq) || row.coveredSeq < row.seq || row.coveredSeq > page.latestSeq))
        || seen.has(keyOf(row)) || sequences.has(row.seq)
        || (row.op === 'delete' ? row.data !== null : row.op !== 'upsert' || !isRecord(row.data))) invalid();
    seen.add(keyOf(row));
    sequences.add(row.seq);
    max = Math.max(max, row.seq);
  }
  if (max !== page.nextCursor) invalid();
}

type Receipt = {
  applied: number;
  skipped: number;
  conflicts: Array<Key & { kind?: string; remoteData: Record<string, unknown> | null }>;
  rejected?: SyncPushRejectionDetail[];
  itemResults?: SyncPushItemOutcome[];
};

/** 支持工作空间绑定的服务端必须给每一条发送快照提供唯一且一致的回执。 */
export function assertPushReceipt(
  sent: ReadonlyMap<string, { op: 'delete' | 'upsert' }>,
  result: Receipt,
) {
  function invalid(): never {
    throw new Error('云端未完整确认本批变更，待上传记录已保留。请检查服务版本后重试。');
  }
  if (!result || !Array.isArray(result.itemResults) || result.itemResults.length !== sent.size
      || !Array.isArray(result.conflicts) || !Array.isArray(result.rejected)) invalid();

  const conflicts = new Map(result.conflicts.map((c) => [keyOf(c), c]));
  const rejected = new Map(result.rejected.map((r) => [keyOf(r), r]));
  if (conflicts.size !== result.conflicts.length || rejected.size !== result.rejected.length) invalid();
  const seen = new Set<string>();
  let applied = 0;
  let skipped = 0;
  for (const outcome of result.itemResults) {
    const key = keyOf(outcome);
    const entry = sent.get(key);
    if (!entry || seen.has(key)) invalid();
    seen.add(key);
    const conflict = conflicts.get(key);
    const rejection = rejected.get(key);
    if (Boolean(conflict) !== (outcome.status === 'conflict')
        || Boolean(rejection) !== (outcome.status === 'rejected')) invalid();
    switch (outcome.status) {
      case 'applied':
        applied++;
        break;
      case 'skipped_deleted':
        if (entry.op !== 'delete') invalid();
        skipped++;
        break;
      case 'skipped_identical':
      case 'skipped_dependency':
        if (entry.op !== 'upsert') invalid();
        skipped++;
        break;
      case 'conflict':
        if (!conflict) invalid();
        if (conflict.kind === 'remote-deleted' || conflict.kind === 'remote-missing') {
          if (conflict.remoteData !== null) invalid();
        } else if (conflict.kind === 'business-key') {
          if (conflict.entityType !== 'diary' || !isRecord(conflict.remoteData)) invalid();
          skipped++;
        } else if ((conflict.kind && conflict.kind !== 'content') || !isRecord(conflict.remoteData)) {
          invalid();
        }
        conflicts.delete(key);
        break;
      case 'rejected':
        if (!rejection || !rejection.code || rejection.code !== outcome.code) invalid();
        rejected.delete(key);
        skipped++;
        break;
      default:
        invalid();
    }
  }
  if (conflicts.size || rejected.size || result.applied !== applied || result.skipped !== skipped) invalid();
}
