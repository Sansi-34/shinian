import { hashSyncRow, isSameSyncRow, type SyncEntityKind } from '../core/syncEchoPolicy';
import { readEntityBaseline } from './syncBaselines';
import { getQuarantineItemById, type SyncQuarantineRecord } from './syncQuarantine';

export class RecoveryDrift extends Error {}

/**
 * 比较动作开始时的快照，不能用页面提交的版本替代它。
 * 重验可以刷新旧页面，但同样不能越过本次 HTTP 等待期间的新编辑。
 */
export function recoveryGuard(
  item: SyncQuarantineRecord,
  columns: readonly string[],
  localHash: string | null,
  hooks: {
    binding: AbortSignal;
    readRow: (type: SyncEntityKind, id: string) => Record<string, unknown> | null;
  },
) {
  return () => {
    if (hooks.binding.aborted) throw new RecoveryDrift('同步目标或配置已更改，已中止旧操作，请刷新后重新确认。');
    const current = getQuarantineItemById(item.id);
    if (!current || current.status !== 'open' || current.createdAt !== item.createdAt ||
      current.updatedAt !== item.updatedAt || current.localHash !== item.localHash ||
      current.remoteHash !== item.remoteHash || current.coveredSourceSeq !== item.coveredSourceSeq) {
      throw new RecoveryDrift('隔离记录已更改或处理完毕，请刷新后重新确认。');
    }
    const live = hooks.readRow(item.entityType, item.entityId);
    // 同步白名单包含版本、状态及正文；同时识别物理删除、同版本改写。
    if ((live ? hashSyncRow(columns, live) : null) !== localHash) {
      throw new RecoveryDrift('操作期间本机记录已变更，已保留新编辑，请重新校验。');
    }
  };
}

/** 重试只能写入有确认基线的目标。刷新隔离项的快照不意味着用户同意覆盖这份快照。 */
export function canRetryOverDestination(
  item: SyncQuarantineRecord,
  columns: readonly string[],
  destination: Record<string, unknown>,
): boolean {
  const hash = hashSyncRow(columns, destination);
  if (item.baseHash === hash) return true;
  const baseline = readEntityBaseline(item.serverUrl, item.entityType, item.entityId);
  if (baseline?.ackedOp === 'upsert' && baseline.ackedHash === hash) return true;

  // 远端仅撤销完成，相当于补齐了人工两步推送中的第一步。
  // 必须有原始基线快照能证明没有改动其他字段，不能只比较状态和版本。
  const original = item.remoteSnapshot;
  return item.direction === 'push' && destination.state === 'todo' &&
    original?.state === 'done' && hashSyncRow(columns, original) === item.baseHash &&
    Number(destination.revision) === Number(original.revision) + 1 &&
    isSameSyncRow(columns.filter((c) => !['state', 'revision', 'updated_at'].includes(c)), original, destination);
}
