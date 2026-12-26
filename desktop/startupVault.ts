/**
 * 启动前只读判断与恢复密钥引导。安装器可能刚刚补建了空 data/，目录存在并不能证明仍是上次的工作空间。
 * 只有正常首启才静默新建。切换路径、同源双副本、身份变化或本机配置损坏时，让用户先确认。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DesktopRuntimePaths } from './appPaths.js';
import { saveVaultMasterKey } from './keyStore.js';
import { isRecoveryKeyError, parseRecoveryEnvelopeJson, unlockWithRecoveryKey } from './recoveryKey.js';
import { assertNoLinkChain, probeVaultDirectory } from './vaultManager.js';
import { APP_CONFIG_FILE_NAME, SHINIAN_DIR_NAME, VAULT_JSON_FILE_NAME } from './vaultTypes.js';
import type { LoadAppConfigResult } from './vaultTypes.js';

export interface StartupTarget {
  readonly vaultPath: string;
  readonly mode: 'open' | 'create';
}
export interface StartupPlan {
  readonly target: StartupTarget | null;
  readonly warning: string | null;
}

type Inspection =
  | { kind: 'vault'; id: string }
  | { kind: 'empty'; exists?: boolean }
  | { kind: 'blocked'; reason: string };

const KEY_RECOVERY_ERROR_CODES = new Set([
  'vault_key_missing',
  'vault_key_corrupt',
  'vault_key_unavailable',
  'vault_fingerprint_mismatch',
]);

export function isKeyRecoveryErrorCode(code: string | null | undefined): boolean {
  return typeof code === 'string' && KEY_RECOVERY_ERROR_CODES.has(code);
}

function inspect(dir: string): Inspection {
  try {
    const probe = probeVaultDirectory(dir);
    if (probe.kind === 'absent') return { kind: 'empty', exists: false };
    if (probe.kind === 'empty') return { kind: 'empty', exists: true };
    if (probe.kind !== 'existing-vault' || probe.formatVersion === null) {
      return { kind: 'blocked', reason: probe.reason };
    }
    const file = path.join(dir, SHINIAN_DIR_NAME, VAULT_JSON_FILE_NAME);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8')) as { vaultId: string };
    return { kind: 'vault', id: doc.vaultId.toLowerCase() };
  } catch {
    return { kind: 'blocked', reason: '无法安全读取该目录。请检查磁盘、权限和目录链接。' };
  }
}

function samePath(a: string, b: string): boolean {
  const normalize = (p: string) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  return normalize(a) === normalize(b);
}

/** 判断某路径是否像是另一份拾念安装目录下的默认 data/（同级存在主程序或 app-data/app-config.json）。 */
function looksLikeInstallDirDefaultVault(vaultDir: string): boolean {
  if (path.basename(vaultDir).toLowerCase() !== 'data') return false;
  const parent = path.dirname(vaultDir);
  if (!parent || samePath(parent, vaultDir)) return false;
  try {
    return fs.existsSync(path.join(parent, 'shinian.exe'))
      || fs.existsSync(path.join(parent, 'app-data', APP_CONFIG_FILE_NAME));
  } catch {
    return false;
  }
}

/** 卸载重装后若只剩密钥信封，配置丢失也不能把它当成从未使用过的安装。 */
function hasPreviousKeys(dir: string): boolean {
  try {
    return fs.readdirSync(assertNoLinkChain('密钥目录', dir)).some(name => name.endsWith('.key.enc'));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

export function planStartupVault(
  paths: Pick<DesktopRuntimePaths, 'mode' | 'defaultVaultDir' | 'fallbackReason' | 'keyStoreDir'>,
  loaded: LoadAppConfigResult,
  probe: (dir: string) => Inspection = inspect,
): StartupPlan {
  const { activeVaultPath: active, vaults } = loaded.config;
  const local = paths.defaultVaultDir;
  const warnings: string[] = [];
  const result = (target: StartupTarget | null): StartupPlan => ({
    target,
    warning: warnings.length ? warnings.join('\n\n') : null,
  });
  const open = (vaultPath: string) => result({ vaultPath, mode: 'open' });
  if (paths.fallbackReason) warnings.push(paths.fallbackReason);
  if (loaded.recovered) warnings.push('上次的本机配置未能完整读取，继续前请核对工作空间。');

  const here = probe(local);
  if (active) {
    const isSameAsLocal = samePath(active, local);
    const previous = isSameAsLocal ? here : probe(active);
    const expected = vaults.find(v => samePath(v.vaultPath, active))?.vaultId.toLowerCase();
    const expectedId = expected ?? (previous.kind === 'vault' ? previous.id : null);

    if (paths.mode === 'portable-install-dir' && here.kind === 'vault' && expectedId && here.id === expectedId) {
      if (isSameAsLocal) {
        return open(local);
      }
      if (previous.kind === 'empty' && previous.exists === false && path.basename(active).toLowerCase() === 'data') {
        // 整个安装目录已搬家（原安装目录默认 data/ 路径已不存在）：无缝打开随行副本。
        return open(local);
      }
      if (previous.kind === 'vault') {
        if (previous.id !== here.id) {
          warnings.push(
            '原目录里的工作空间已更换为其他身份，同时当前默认 data/ 存在原身份副本，请核对要打开的位置。\n'
              + `原目录：${active}`,
          );
          return open(local);
        }
        if (looksLikeInstallDirDefaultVault(active)) {
          // 整个安装目录被复制到新位置且旧安装目录仍存在：优先指向随行副本，但先请用户确认避免写错副本。
          warnings.push(
            '检测到当前安装目录与原安装目录均存在同一身份的工作空间副本，请核对要打开的位置。\n'
              + `原位置：${active}`,
          );
          return open(local);
        }
        // 上次显式使用的外部工作空间仍然健康存在：绝不静默切回默认 data/ 劫持最新数据，提示存在旧副本并保持指向原外部目录。
        warnings.push(
          '上次使用的外部工作空间仍然可用，但当前安装目录的默认 data/ 也存在同一身份的副本。'
            + '为避免误打开旧副本导致数据分叉，默认保持打开外部工作空间。\n'
            + `默认目录副本：${local}`,
        );
        return open(active);
      }
      if (previous.kind === 'blocked') {
        warnings.push(
          `上次使用的工作空间无法打开（${previous.reason}），当前默认 data/ 存在同一身份副本，继续前请先核对。\n`
            + `原位置：${active}`,
        );
        return open(local);
      }
      // 外部工作空间暂时缺失（如移动盘未挂载）或原目录变空：绝不静默切回可能过期的默认 data/ 副本，先请用户确认。
      warnings.push(
        '上次使用的工作空间当前不可用或为空，但当前安装目录的默认 data/ 存在同一身份副本。'
          + '为避免误写旧副本造成数据分叉，继续前请先核对。\n'
          + `原位置：${active}`,
      );
      return open(local);
    }
    if (previous.kind === 'vault') {
      if (expected && previous.id !== expected) warnings.push('原目录里的工作空间已更换。\n' + active);
      return open(active);
    }
    warnings.push('上次使用的工作空间无法打开。\n' + active +
      (previous.kind === 'blocked' ? '\n' + previous.reason : ''));
  }

  if (here.kind === 'vault') {
    const known = vaults.find(v => samePath(v.vaultPath, local));
    if (known && known.vaultId.toLowerCase() !== here.id) warnings.push('默认目录里的工作空间已更换。');
    return open(local);
  }
  if (here.kind === 'blocked' && (!active || !samePath(active, local))) {
    warnings.push('默认工作空间无法打开。\n' + local + '\n' + here.reason);
  }
  for (const ref of vaults) {
    if (samePath(ref.vaultPath, local) || (active && samePath(ref.vaultPath, active))) continue;
    const other = probe(ref.vaultPath);
    if (other.kind === 'vault' && other.id === ref.vaultId.toLowerCase()) {
      if (!active) warnings.push('默认目录没有可打开的工作空间，请核对最近使用的目录。');
      return open(ref.vaultPath);
    }
  }
  if (here.kind === 'blocked') return result(null);
  if (!active && vaults.length) warnings.push('最近使用的工作空间均不可用。');
  if (!active && !vaults.length && hasPreviousKeys(paths.keyStoreDir)) {
    warnings.push('本机可能仍有以前的工作空间密钥，但默认目录没有找到对应的数据。请先检查原工作空间的位置。');
  }
  return result({ vaultPath: local, mode: 'create' });
}

/** 原生对话框默认退出。取消和关闭不触发创建、打开、密钥生成或配置写回。 */
export async function confirmStartupVault(
  plan: StartupPlan,
  ask: (detail: string, buttons: string[]) => Promise<number>,
  choose: () => Promise<string | null>,
): Promise<StartupTarget | null> {
  const { target, warning } = plan;
  if (!warning) return target;
  const buttons = ['退出并检查', '选择已有工作空间'];
  const details = [warning];
  if (target) {
    const create = target.mode === 'create';
    buttons.push(create ? '新建空工作空间' : '打开此工作空间');
    details.push((create ? '如需新建空工作空间，将使用' : '可打开的工作空间') + '\n' + target.vaultPath);
  }
  details.push('退出后可以先检查原目录和备份。选择其他工作空间不会迁移原数据。');
  const choice = await ask(details.join('\n\n'), buttons);
  if (choice === 2) return target;
  if (choice !== 1) return null;
  const selected = await choose();
  return selected ? { vaultPath: selected, mode: 'open' } : null;
}

export type StartupFailureAction =
  | { readonly kind: 'retry' }
  | { readonly kind: 'import-recovery-key' }
  | { readonly kind: 'reselect'; readonly vaultPath: string }
  | { readonly kind: 'exit' };

/**
 * 启动打开工作空间失败时的交互决策：
 * - 密钥缺失/无法解封时提供「导入恢复密钥」入口，打破启动死锁；
 * - 误选非工作空间目录或不可用目录时支持直接重新选择工作空间，无需退出重启。
 */
export async function resolveStartupFailureAction(options: {
  readonly canRetry: boolean;
  readonly canReselect: boolean;
  readonly canImportRecoveryKey?: boolean;
  readonly ask: (buttons: string[], cancelId: number) => Promise<number>;
  readonly choose: () => Promise<string | null>;
}): Promise<StartupFailureAction> {
  const buttons: string[] = [];
  if (options.canImportRecoveryKey) buttons.push('导入恢复密钥');
  if (options.canRetry) buttons.push('重试');
  if (options.canReselect) buttons.push('重新选择工作空间');
  buttons.push('退出');
  const cancelId = buttons.length - 1;
  const choice = await options.ask(buttons, cancelId);
  const label = buttons[choice];
  if (label === '导入恢复密钥') return { kind: 'import-recovery-key' };
  if (label === '重试') return { kind: 'retry' };
  if (label === '重新选择工作空间') {
    const picked = await options.choose();
    if (picked) return { kind: 'reselect', vaultPath: picked };
  }
  return { kind: 'exit' };
}

export interface StartupRecoveryImportResult {
  readonly vaultId: string;
  readonly masterKeyFingerprint: string;
  readonly backend: string;
}

function isInsideOrEqualPath(parentDir: string, candidateDir: string): boolean {
  const norm = (p: string) => process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);
  const p = norm(parentDir);
  const c = norm(candidateDir);
  if (p === c) return true;
  const rel = path.relative(p, c);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * 启动前阶段将恢复密钥信封解封并重封写入本机 keyStoreDir。
 * 强制校验常规非链接文件（≤64 KB，经句柄读取消除 TOCTOU）、拒绝 UNC/祖先目录联接、
 * 强制要求目标工作空间 vault.json 存在且 vaultId / 主密钥指纹完整匹配，绝不 Fail-Open 或覆盖其他工作空间密钥。
 */
export async function importRecoveryEnvelopeFileForVault(options: {
  readonly filePath: string;
  readonly passphrase: string;
  readonly vaultPath: string;
  readonly keyStoreDir: string;
}): Promise<StartupRecoveryImportResult> {
  if (process.platform === 'win32' && (/^\\\\/.test(options.filePath) || /^\/\//.test(options.filePath))) {
    throw new Error('拒绝从网络共享路径（UNC）读取恢复密钥文件，请先复制到本机目录。');
  }
  const safeFilePath = assertNoLinkChain('恢复密钥文件', options.filePath);
  const maxBytes = 64 * 1024;
  let rawText: string;
  const fh = await fs.promises.open(safeFilePath, 'r');
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error('所选路径不是有效的常规文件。');
    }
    if (st.size > maxBytes) {
      throw new Error('所选文件过大，不是合法的恢复密钥信封（上限 64 KB）。');
    }
    const buf = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await fh.read(buf, offset, buf.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) {
      throw new Error('所选文件过大，不是合法的恢复密钥信封（上限 64 KB）。');
    }
    rawText = buf.subarray(0, offset).toString('utf8');
  } finally {
    await fh.close();
  }

  const parsed = parseRecoveryEnvelopeJson(rawText);
  if (!parsed.ok) {
    throw new Error(parsed.message);
  }
  const envelope = parsed.envelope;

  const safeVaultPath = assertNoLinkChain('工作空间目录', options.vaultPath);
  const safeKeyStoreDir = assertNoLinkChain('密钥目录', options.keyStoreDir);
  if (isInsideOrEqualPath(safeVaultPath, safeKeyStoreDir)) {
    throw new Error('本机密钥目录不得位于工作空间目录内部，已拒绝写入。');
  }
  const vaultJsonFile = assertNoLinkChain(
    '目标工作空间元数据',
    path.join(safeVaultPath, SHINIAN_DIR_NAME, VAULT_JSON_FILE_NAME),
  );
  let metaRaw: unknown;
  try {
    const metaStat = await fs.promises.lstat(vaultJsonFile);
    if (metaStat.isSymbolicLink() || !metaStat.isFile() || metaStat.size > 64 * 1024) {
      throw new Error('目标工作空间缺少有效的 .shinian/vault.json 元数据文件，已拒绝导入恢复密钥。');
    }
    metaRaw = JSON.parse(await fs.promises.readFile(vaultJsonFile, 'utf8')) as unknown;
  } catch (err: unknown) {
    if (err instanceof Error && err.message.includes('vault.json')) throw err;
    throw new Error('目标工作空间缺少或无法读取合法的 .shinian/vault.json，无法校验工作空间身份，已拒绝写入密钥。');
  }
  const meta = (metaRaw && typeof metaRaw === 'object' && !Array.isArray(metaRaw))
    ? metaRaw as { vaultId?: unknown; masterKeyFingerprint?: unknown }
    : null;
  if (
    !meta
    || typeof meta.vaultId !== 'string'
    || !meta.vaultId.trim()
    || typeof meta.masterKeyFingerprint !== 'string'
    || !meta.masterKeyFingerprint.trim()
  ) {
    throw new Error('目标工作空间 vault.json 缺少有效的 vaultId 或 masterKeyFingerprint，已拒绝写入密钥。');
  }
  if (meta.vaultId.trim().toLowerCase() !== envelope.vaultId.toLowerCase()) {
    throw new Error('所选恢复密钥信封属于另一个工作空间（vaultId 不匹配），已拒绝写入。');
  }
  if (meta.masterKeyFingerprint.trim() !== envelope.masterKeyFingerprint) {
    throw new Error('所选恢复密钥信封的指纹与当前工作空间 vault.json 记录不一致，已拒绝写入。');
  }

  let unlocked: Buffer | null = null;
  try {
    unlocked = await unlockWithRecoveryKey(envelope, options.passphrase);
    const saved = await saveVaultMasterKey(envelope.vaultId, safeKeyStoreDir, unlocked);
    return {
      vaultId: envelope.vaultId,
      masterKeyFingerprint: envelope.masterKeyFingerprint,
      backend: saved.backend,
    };
  } catch (error: unknown) {
    if (isRecoveryKeyError(error)) {
      throw new Error(error.message);
    }
    throw error;
  } finally {
    if (unlocked !== null) unlocked.fill(0);
  }
}
