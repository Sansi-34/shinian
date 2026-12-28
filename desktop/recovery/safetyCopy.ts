/** 恢复被中断时只从已核准的安全副本另存，不改写原工作空间，也不继承锁、密钥或本机配置。 */
import fs from 'node:fs';
import path from 'node:path';
import { verifyOfflineBackup } from '../offlineBackup.js';
import { isPlainObject } from '../backupInventory.js';
import { readRecoveryBytes, RecoveryInputError } from '../startupRecovery.js';
import { assertNoLinkChain, readVaultJsonDocument, vaultPathsFor } from '../vaultManager.js';
import { isInsidePath } from '../vaultPathComparison.js';
import { SHINIAN_DIR_NAME, VAULT_FORMAT_VERSION, VAULT_SCHEMA_VERSION, type VaultPaths } from '../vaultTypes.js';
import { BackupSources } from '../verifiedFileCopy.js';
import { interruptedRestoreEntries, RESTORE_RECEIPT_NAME, SAFETY_COPY_IN_PROGRESS } from './restoreGuard.js';
import { copyRestoreSet, checkRestoreSet } from './restoreFiles.js';

interface SafetyCopyOptions {
  readonly vaultPath: string;
  readonly keyStoreDir: string;
  readonly active: () => boolean;
  readonly chooseLegacyBackup: (backupsDir: string) => Promise<string | null>;
  readonly chooseParent: () => Promise<string | null>;
  readonly confirm: (summary: {
    readonly source: string;
    readonly parent: string;
    readonly attachments: number;
    readonly fileCount: number;
    readonly bytes: number;
  }) => Promise<boolean>;
}

const safetyName = /^pre-restore-\d{8}-\d{6}(?:-\d{2,})?$/;

function interruptedSource(paths: VaultPaths, sources: BackupSources) {
  const names = interruptedRestoreEntries(paths.shinianDir);
  const ids = new Set(names.map(n => n.split('-').slice(-2).join('-')));
  if (ids.size !== 1) throw new RecoveryInputError('未找到唯一的中断现场。请保留原目录，先核对恢复记录。');
  for (const name of names) {
    const dir = assertNoLinkChain('恢复暂存目录', path.join(paths.shinianDir, name));
    if (!fs.lstatSync(dir).isDirectory()) throw new RecoveryInputError('恢复暂存路径不是目录。');
    sources.watch(dir);
  }
  const stage = names.find(n => n.toLowerCase().startsWith('.restore-staging-'));
  if (!stage) return null;
  const file = path.join(paths.shinianDir, stage, RESTORE_RECEIPT_NAME);
  sources.watch(file);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return null;
  let receipt: unknown;
  try {
    receipt = JSON.parse(readRecoveryBytes(file, '恢复记录').toString('utf8'));
  } catch {
    throw new RecoveryInputError('无法读取中断的恢复记录。请保留原目录和历史备份。');
  }
  if (!isPlainObject(receipt) || receipt.version !== 1 ||
      typeof receipt.safetyBundle !== 'string' || !safetyName.test(receipt.safetyBundle) ||
      typeof receipt.safetySha256 !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.safetySha256)) {
    throw new RecoveryInputError('中断的恢复记录无效，无法确定安全副本。');
  }
  return { name: receipt.safetyBundle, sha256: receipt.safetySha256 };
}

function destinationParent(parent: string, paths: VaultPaths, keyStoreDir: string): string {
  const folder = assertNoLinkChain('另存位置', parent);
  if (!fs.lstatSync(folder).isDirectory() || isInsidePath(paths.vaultRoot, folder) ||
      isInsidePath(assertNoLinkChain('密钥目录', keyStoreDir), folder)) {
    throw new RecoveryInputError('请在原工作空间和密钥目录以外选择另存位置。');
  }
  for (let at = folder; ; at = path.dirname(at)) {
    if ([SHINIAN_DIR_NAME, SAFETY_COPY_IN_PROGRESS].some(name => fs.lstatSync(path.join(at, name), { throwIfNoEntry: false }))) {
      throw new RecoveryInputError('另存位置位于已有工作空间内。请改选其他目录。');
    }
    if (path.dirname(at) === at) break;
  }
  return folder;
}

/** 旧版没有记录摘要时必须手选安全副本，绝不根据修改日期猜测。 */
export async function saveSafetyCopy(options: SafetyCopyOptions): Promise<string | null> {
  if (!options.active()) return null;
  const paths = vaultPathsFor(options.vaultPath);
  const sources = new BackupSources();
  sources.watch(paths.shinianDir);
  sources.watch(paths.vaultJson);
  const source = readVaultJsonDocument(paths.vaultJson);
  const pinned = interruptedSource(paths, sources);
  const selected = pinned ? path.join(paths.backupsDir, pinned.name) : await options.chooseLegacyBackup(paths.backupsDir);
  if (!selected || !options.active()) return null;
  const backup = assertNoLinkChain('恢复前安全副本', selected);
  if (path.relative(paths.backupsDir, path.dirname(backup)) !== '' || !safetyName.test(path.basename(backup))) {
    throw new RecoveryInputError('只能选择原工作空间 .shinian/backups 下的 pre-restore-* 目录。');
  }
  sources.watch(backup);
  sources.watch(path.join(backup, 'manifest.json'));
  const verified = verifyOfflineBackup(backup);
  if (!verified.ok || verified.kind !== 'pre-restore' || (pinned && pinned.sha256 !== verified.manifestSha256)) {
    throw new RecoveryInputError('安全副本不完整、内容已变化或与恢复记录不符，无法另存。');
  }
  if (verified.vaultId.toLowerCase() !== source.vaultId.toLowerCase() ||
      verified.masterKeyFingerprint !== source.masterKeyFingerprint ||
      verified.formatVersion !== VAULT_FORMAT_VERSION || verified.schemaVersion !== VAULT_SCHEMA_VERSION) {
    throw new RecoveryInputError('安全副本的工作空间、密钥指纹或数据版本不匹配。');
  }
  const selectedParent = await options.chooseParent();
  if (!selectedParent || !options.active()) return null;
  const parent = destinationParent(selectedParent, paths, options.keyStoreDir);
  const before = fs.lstatSync(parent, { bigint: true });
  const approved = await options.confirm({
    source: backup, parent, attachments: verified.attachmentCount,
    fileCount: verified.files.length, bytes: verified.totalBytes,
  });
  if (!approved || !options.active()) return null;
  const after = fs.lstatSync(destinationParent(parent, paths, options.keyStoreDir), { bigint: true });
  if (before.ino !== after.ino || before.dev !== after.dev) throw new RecoveryInputError('另存位置已变化，请重新选择。');
  sources.assertUnchanged();
  const copy = fs.mkdtempSync(path.join(parent, '拾念恢复-'));
  const preparing = path.join(copy, SAFETY_COPY_IN_PROGRESS);
  const ready = path.join(copy, SHINIAN_DIR_NAME);
  try {
    fs.mkdirSync(preparing, { mode: 0o700 });
    copyRestoreSet(verified, preparing, path.join(preparing, 'attachments'));
    checkRestoreSet(verified, preparing);
    sources.assertUnchanged();
    if (fs.lstatSync(ready, { throwIfNoEntry: false })) throw new Error('另存目标意外被占用。');
    fs.renameSync(preparing, ready);
  } catch {
    throw new RecoveryInputError('另存未完成，请勿打开以下目录。原工作空间和安全副本未被覆盖。\n' + copy);
  }
  return copy;
}
