/** 一次恢复的暂存目录同时是持久的未完成标志。不能通过猜测两个 SQLite 库的时间戳判断恢复是否完整。 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { VAULT_ERROR_CODES, VaultError } from '../vaultTypes.js';
import { sha256File, writeVerifiedManifest } from '../verifiedFileCopy.js';

export const RESTORE_RECEIPT_NAME = 'restore.json';
export const SAFETY_COPY_IN_PROGRESS = '.shinian-copying';

/** 兼容原先以相同进程号和随机数在 .shinian 下分别暂存两个附件目录的版本。 */
export function interruptedRestoreEntries(shinianDir: string): string[] {
  try {
    const stat = fs.lstatSync(shinianDir, { throwIfNoEntry: false });
    if (!stat) return [];
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('数据目录异常');
    return fs.readdirSync(shinianDir).filter(name =>
      /^\.(?:restore-staging|attachments-restoring|attachments-previous)-\d+-[a-f0-9]{12}$/i.test(name));
  } catch {
    throw new VaultError(VAULT_ERROR_CODES.vault_io_error, '无法确认上次恢复是否完成，已暂停打开工作空间。');
  }
}

export function assertRestoreSettled(shinianDir: string): void {
  if (!fs.lstatSync(shinianDir, { throwIfNoEntry: false }) &&
      fs.lstatSync(path.join(path.dirname(shinianDir), SAFETY_COPY_IN_PROGRESS), { throwIfNoEntry: false })) {
    throw new VaultError(VAULT_ERROR_CODES.vault_already_exists,
      '该目录有未完成的安全副本。请保留此目录，从原工作空间重新另存，不能把它当作空工作空间。');
  }
  if (interruptedRestoreEntries(shinianDir).length !== 0) {
    throw new VaultError(
      VAULT_ERROR_CODES.vault_restore_interrupted,
      '发现未完成的恢复。为避免混用不同时间点的数据库和附件，已暂停打开此工作空间。',
      ['请保留原目录和所有暂存文件。若其他拾念进程正在恢复，请等待它完成。',
        '确认已停止恢复后，可将恢复前的安全副本另存到其他目录，核对记录和附件。请勿手动删除恢复标志。'],
    );
  }
}

/** 只记录备份名与确认摘要。记录不授予读写其他路径的权限。 */
export function beginRestoreStage(shinianDir: string, safety: { bundlePath: string; manifestSha256: string }) {
  assertRestoreSettled(shinianDir);
  const id = process.pid + '-' + randomBytes(6).toString('hex');
  const dir = path.join(shinianDir, '.restore-staging-' + id);
  const retired = path.join(shinianDir, '.restore-finished-' + id);
  fs.mkdirSync(dir, { mode: 0o700 });
  const receipt = path.join(dir, RESTORE_RECEIPT_NAME);
  let digest: string;
  try {
    digest = writeVerifiedManifest(receipt, {
      version: 1, safetyBundle: path.basename(safety.bundlePath), safetySha256: safety.manifestSha256,
    });
  } catch (error) {
    // 只可能创建了本次独占的空目录或未完成的回执，此时没有换入任何原件。
    try { fs.rmdirSync(dir); } catch { /* 留待下次启动识别 */ }
    throw error;
  }
  function check(): void {
    const pending = interruptedRestoreEntries(shinianDir);
    if (pending.length !== 1 || pending[0] !== path.basename(dir) ||
        fs.lstatSync(dir).isSymbolicLink() || sha256File(receipt) !== digest) {
      throw new Error('恢复暂存目录或安全副本回执已变化。');
    }
  }
  return {
    dir,
    incoming: path.join(dir, '.attachments-restoring-' + id),
    previous: path.join(dir, '.attachments-previous-' + id),
    check,
    finish(): void {
      // 只允许在未换入、已完整提交或已完整回滚后撤下标志。先原子改名，避免清理中断导致误判。
      check();
      fs.renameSync(dir, retired);
      try { fs.rmSync(retired, { recursive: true, force: true }); } catch { /* 遗留物不影响已完成的提交 */ }
    },
  };
}
