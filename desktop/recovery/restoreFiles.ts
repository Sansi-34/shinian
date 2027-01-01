import fs from 'node:fs';
import path from 'node:path';
import type { VerifyOfflineBackupOutcome } from '../backupInventory.js';
import { assertNoLinkChain } from '../vaultManager.js';
import { BackupSources, copyRegularFileWithSha256, sha256File } from '../verifiedFileCopy.js';
import { CONTROL_DB_FILE_NAME, TENANT_DB_FILE_NAME } from '../vaultTypes.js';

type CheckedBackup = Extract<VerifyOfflineBackupOutcome, { ok: true }>;

/** 只消费完整校验后的文件记录。源在验包后还可能变化，故逐项对照之前核准的摘要。 */
export function copyRestoreSet(backup: CheckedBackup, coreDir: string, attachmentsDir: string): void {
  fs.mkdirSync(attachmentsDir, { mode: 0o700 });
  for (const item of backup.files) {
    const from = assertNoLinkChain('备份源文件', path.join(backup.bundlePath, item.path));
    const target = item.path.startsWith('attachments/')
      ? path.join(attachmentsDir, item.path.slice('attachments/'.length))
      : path.join(coreDir, item.path);
    assertNoLinkChain('恢复目标文件', target);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    const copied = copyRegularFileWithSha256(from, target);
    if (copied.bytes !== item.bytes || copied.sha256 !== item.sha256) {
      throw new Error('恢复暂存文件与选定的备份不一致。');
    }
  }
}

/** 以最终落点为准。回滚也必须核对，不能仅凭 rename 的返回值宣布恢复完成。 */
export function checkRestoreSet(backup: CheckedBackup, shinianDir: string): void {
  const sources = new BackupSources();
  for (const name of [CONTROL_DB_FILE_NAME, TENANT_DB_FILE_NAME]) {
    for (const suffix of ['-wal', '-shm']) {
      const file = path.join(shinianDir, name + suffix);
      sources.watch(file);
      if (fs.lstatSync(file, { throwIfNoEntry: false })) throw new Error('核对恢复结果时发现新的数据库日志。');
    }
  }
  const attachments = path.join(shinianDir, 'attachments');
  sources.watch(attachments);
  function count(dir: string): number {
    let total = 0;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) throw new Error('恢复后的附件目录含异常文件。');
      const file = path.join(dir, entry.name);
      sources.watch(file);
      total += entry.isDirectory() ? count(file) : 1;
    }
    return total;
  }
  if ((fs.existsSync(attachments) ? count(attachments) : 0) !== backup.attachmentCount) {
    throw new Error('恢复后的附件数量与清单不一致。');
  }
  for (const item of backup.files) {
    const file = path.join(shinianDir, item.path);
    sources.watch(file);
    if (sha256File(file) !== item.sha256) throw new Error('恢复后的文件内容与清单不一致。');
  }
  sources.assertUnchanged();
}
