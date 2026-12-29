/** 启动时只恢复用户明确选中的工作空间，不打开数据库，也不改写 app-config。 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { computeFingerprint, ensureKeyStoreDir, keyFilePath, loadVaultMasterKey, saveVaultMasterKey } from './keyStore.js';
import { parseRecoveryEnvelopeJson, unlockWithRecoveryKey, type RecoveryKeyEnvelope } from './recoveryKey.js';
import { assertNoLinkChain, inspectVaultForOpen } from './vaultManager.js';

const MAX_BYTES = 64 * 1024;

export function canRecoverStartupKey(mode: 'open' | 'create', code: string | null): boolean {
  return mode === 'open' && (code === 'vault_key_missing' || code === 'vault_key_corrupt' || code === 'vault_key_unavailable');
}

/** 只展示本模块主动提供的提示。底层异常可能带有路径或系统信息。 */
export class RecoveryInputError extends Error {}

/** 在同一文件句柄上校验身份并限量读取。预检之后发生替换或增长时不使用任何内容。 */
export function readRecoveryBytes(file: string, label: string): Buffer {
  const selected = assertNoLinkChain(label, file);
  const before = fs.lstatSync(selected, { bigint: true });
  const changed = () => new RecoveryInputError(label + '已变化，请重新选择。');
  const check = (stat: fs.BigIntStats) => {
    if (stat.isSymbolicLink() || !stat.isFile()) throw new RecoveryInputError(label + '必须是常规文件。');
    if (stat.size > BigInt(MAX_BYTES)) throw new RecoveryInputError(label + '不能超过 64 KB。');
    if (stat.dev !== before.dev || stat.ino !== before.ino ||
        stat.size !== before.size || stat.mtimeNs !== before.mtimeNs || stat.ctimeNs !== before.ctimeNs) throw changed();
  };
  check(before);
  const fd = fs.openSync(selected, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    check(fs.fstatSync(fd, { bigint: true }));
    const bytes = Buffer.alloc(Number(before.size) + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = fs.readSync(fd, bytes, count, bytes.length - count, count);
      if (read === 0) break;
      count += read;
    }
    check(fs.fstatSync(fd, { bigint: true }));
    check(fs.lstatSync(assertNoLinkChain(label, selected), { bigint: true }));
    if (count !== Number(before.size)) throw changed();
    return bytes.subarray(0, count);
  } finally {
    fs.closeSync(fd);
  }
}

export function readRecoveryFile(file: string): RecoveryKeyEnvelope {
  const data = readRecoveryBytes(file, '恢复密钥文件');
  const parsed = parseRecoveryEnvelopeJson(data.toString('utf8'));
  if (!parsed.ok) throw new RecoveryInputError(parsed.message);
  return parsed.envelope;
}

function snapshot(file: string): Buffer | null {
  try {
    return readRecoveryBytes(file, '本机密钥文件');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertUnchanged(file: string, expected: Buffer | null) {
  const now = snapshot(file);
  if (expected === null ? now !== null : !now?.equals(expected)) {
    throw new RecoveryInputError('本机密钥文件在操作期间发生了变化。请重新核对工作空间。');
  }
}

function matchIdentity(target: { vaultId: string; masterKeyFingerprint: string }, envelope: RecoveryKeyEnvelope) {
  if (target.vaultId.toLowerCase() !== envelope.vaultId.toLowerCase()) {
    throw new RecoveryInputError('该恢复密钥属于另一个工作空间（vaultId 不匹配），请选择当前工作空间导出的文件。');
  }
  if (target.masterKeyFingerprint !== envelope.masterKeyFingerprint) {
    throw new RecoveryInputError('恢复密钥的指纹与当前工作空间不符，请核对导出文件和原工作空间。');
  }
}

export interface StartupRecoveryRequest {
  vaultPath: string;
  keyStoreDir: string;
  chooseFile: () => Promise<string | null>;
  prompt: () => Promise<string | null>;
  canWrite: () => boolean;
}

interface StartupRecoveryImportResult {
  vaultId: string;
  masterKeyFingerprint: string;
  backend: 'safeStorage' | 'passphrase';
}

export async function importRecoveryEnvelopeFileForVault(options: {
  filePath: string;
  passphrase: string;
  vaultPath: string;
  keyStoreDir: string;
}): Promise<StartupRecoveryImportResult> {
  const result = await restoreFromEnvelope({
    ...options, chooseFile: async () => options.filePath, prompt: async () => options.passphrase, canWrite: () => true,
  });
  if (!result || result === 'already-openable') throw new RecoveryInputError('未执行导入，请先核对当前密钥和恢复文件。');
  return result;
}

/** 返回 true 后调用方仍须走正常的 openVault、锁、Core 和启动校验。 */
export async function recoverStartupKey(request: StartupRecoveryRequest): Promise<boolean> {
  return (await restoreFromEnvelope(request)) !== false;
}

async function restoreFromEnvelope(request: StartupRecoveryRequest): Promise<StartupRecoveryImportResult | 'already-openable' | false> {
  const { vaultPath, keyStoreDir } = request;
  const target = await inspectVaultForOpen(vaultPath, { keyStoreDir });
  const { vaultId } = target.document;
  const live = keyFilePath(vaultId, target.keyStoreDir);
  const original = snapshot(live);
  if (original !== null) {
    // 目录/账户可能已经被修复。能解开的本机密钥不应在失败界面被另一把密钥覆盖。
    let current: Buffer | undefined;
    try {
      current = await loadVaultMasterKey(vaultId, target.keyStoreDir);
      if (computeFingerprint(current) !== target.document.masterKeyFingerprint) {
        throw new RecoveryInputError('现有密钥可以解密，但与当前工作空间不匹配。请核对工作空间，保留原密钥。');
      }
      return 'already-openable';
    } catch (error) {
      if (!canRecoverStartupKey('open', (error as { code?: string }).code ?? null)) throw error;
    } finally {
      current?.fill(0);
    }
  }
  const selected = await request.chooseFile();
  if (!selected || !request.canWrite()) return false;
  const envelope = readRecoveryFile(selected);
  matchIdentity(target.document, envelope);
  const passphrase = await request.prompt();
  if (passphrase === null || !request.canWrite()) return false;

  const unlocked = await unlockWithRecoveryKey(envelope, passphrase);
  let stage: string | undefined;
  try {
    if (!request.canWrite()) return false;
    // 在同一卷中试写本机信封。无法解封时不要替换旧文件。
    const checked = await inspectVaultForOpen(vaultPath, { keyStoreDir });
    matchIdentity(checked.document, envelope);
    assertUnchanged(live, original);
    const dir = ensureKeyStoreDir('密钥托管目录', checked.keyStoreDir);
    stage = fs.mkdtempSync(path.join(dir, '.recovery-'));
    const { backend } = await saveVaultMasterKey(vaultId, stage, unlocked);
    const verified = await loadVaultMasterKey(vaultId, stage);
    try {
      if (computeFingerprint(verified) !== envelope.masterKeyFingerprint) {
        throw new RecoveryInputError('本机密钥未通过读回校验，已停止导入。');
      }
    } finally {
      verified.fill(0);
    }

    const latest = await inspectVaultForOpen(vaultPath, { keyStoreDir });
    matchIdentity(latest.document, envelope);
    if (!request.canWrite()) return false;
    const staged = assertNoLinkChain('临时密钥文件', keyFilePath(vaultId, stage));
    assertUnchanged(live, original);
    if (original !== null) {
      // 单独保留以前账户的加密信封。即使替换时中断，也不丢弃旧密文。
      const backup = live + '.before-recovery-' + randomUUID();
      fs.writeFileSync(backup, original, { flag: 'wx', mode: 0o600, flush: true });
      assertUnchanged(backup, original);
      assertUnchanged(live, original);
    }
    fs.renameSync(staged, live);
    return { vaultId, masterKeyFingerprint: envelope.masterKeyFingerprint, backend };
  } finally {
    unlocked.fill(0);
    if (stage) {
      // 不递归删除。仅清理本次生成的信封，保留意外出现的文件。
      try { fs.unlinkSync(assertNoLinkChain('临时密钥文件', keyFilePath(vaultId, stage))); } catch { /* 已移动 */ }
      try { fs.rmdirSync(assertNoLinkChain('临时密钥目录', stage)); } catch { /* 非空时保留 */ }
    }
  }
}
