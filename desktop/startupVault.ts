/**
 * 启动前只读判断与恢复密钥引导。安装器可能刚刚补建了空 data/，目录存在并不能证明仍是上次的工作空间。
 * 只有正常首启才静默新建。切换路径、同源双副本、身份变化或本机配置损坏时，让用户先确认。
 */
import fs from 'node:fs';
import path from 'node:path';
import type { DesktopRuntimePaths } from './appPaths.js';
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
  | { kind: 'empty' }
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
    if (probe.kind === 'absent' || probe.kind === 'empty') return { kind: 'empty' };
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

    // 路径失效和移动磁盘暂时离线难以区分。只有上次选择仍可核实时才自动继续。
    if (!isSameAsLocal && previous.kind === 'vault' && here.kind === 'vault' && here.id === previous.id &&
        (!expected || expected === previous.id) &&
        !vaults.some(v => samePath(v.vaultPath, local) && v.vaultId.toLowerCase() === here.id)) {
      // 既有两条记录时，以用户最后一次选择为准。首次发现随行副本时先核实。
      if (paths.mode === 'portable-install-dir' && looksLikeInstallDirDefaultVault(active)) {
        warnings.push('当前安装目录和原安装目录有同一工作空间的两份副本，内容可能不同。请确认要打开的位置。' +
          '\n原安装目录中的工作空间：' + active);
        return open(local);
      }
      warnings.push('发现同一工作空间的两份副本，内容可能不同。请确认是否继续使用上次的目录。' +
        '\n上次使用：' + active + '\n默认 data/ 中的副本：' + local);
      return open(active);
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
  | { readonly kind: 'save-safety-copy' }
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
  readonly canSaveSafetyCopy?: boolean;
  readonly ask: (buttons: string[], cancelId: number) => Promise<number>;
  readonly choose: () => Promise<string | null>;
}): Promise<StartupFailureAction> {
  const buttons: string[] = [];
  if (options.canSaveSafetyCopy) buttons.push('另存安全副本');
  if (options.canImportRecoveryKey) buttons.push('导入恢复密钥');
  if (options.canRetry) buttons.push('重试');
  if (options.canReselect) buttons.push('重新选择工作空间');
  buttons.push('退出');
  const cancelId = buttons.length - 1;
  const choice = await options.ask(buttons, cancelId);
  const label = buttons[choice];
  if (label === '另存安全副本') return { kind: 'save-safety-copy' };
  if (label === '导入恢复密钥') return { kind: 'import-recovery-key' };
  if (label === '重试') return { kind: 'retry' };
  if (label === '重新选择工作空间') {
    const picked = await options.choose();
    if (picked) return { kind: 'reselect', vaultPath: picked };
  }
  return { kind: 'exit' };
}

/** 取消或恢复失败后回到原选择框，不重复启动、不写配置。 */
export async function promptStartupFailure(options: Omit<Parameters<typeof resolveStartupFailureAction>[0], 'canImportRecoveryKey' | 'canSaveSafetyCopy'> & {
  readonly saveCopy?: () => Promise<string | null>;
  readonly recover?: () => Promise<boolean>;
}): Promise<Exclude<StartupFailureAction, { kind: 'import-recovery-key' | 'save-safety-copy' }>> {
  for (;;) {
    const action = await resolveStartupFailureAction({
      ...options, canImportRecoveryKey: Boolean(options.recover), canSaveSafetyCopy: Boolean(options.saveCopy),
    });
    if (action.kind === 'save-safety-copy') {
      const copy = await options.saveCopy?.();
      if (copy) return { kind: 'reselect', vaultPath: copy };
      continue;
    }
    if (action.kind !== 'import-recovery-key') return action;
    if (await options.recover?.()) return { kind: 'retry' };
  }
}
