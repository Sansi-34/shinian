/**
 * desktop/appPaths.ts —— 拾念 SHINIAN 一体式安装目录与运行路径解析（零 Electron 依赖）
 *
 * 方案 B（一体式文件夹）：
 *  - 打包态默认将全部程序与运行/业务数据收敛在同一个安装文件夹内：
 *    ```text
 *    <安装目录>/
 *    ├── shinian.exe / resources/ ...  （程序本体）
 *    ├── app-data/                     （本机运行态：app-config.json、keystore/、logs/、浏览器缓存）
 *    └── data/                         （默认工作空间 Vault：.shinian/、exports/）
 *    ```
 *  - `app-data/keystore/` 与 `data/` 为兄弟目录，互不嵌套，保持密钥与工作空间隔离。
 *  - 若为 portable 便携版，以 `PORTABLE_EXECUTABLE_DIR`（真实 exe 所在目录）为一体式根，
 *    绝不把数据写入退出即删除的 `%TEMP%` 临时解包目录。
 *  - 只读安装目录可使用 OS `userData` 作为候选路径。打开或新建工作空间前须由用户确认。
 *  - 开发态（`isPackaged === false`）或显式指定 `--user-data-dir` 时，保持使用指定目录，
 *    避免污染代码仓库工作区；同时自动提供 `<userDataDir>/data` 作为默认工作空间，开箱即用。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { assertNoLinkChain } from './vaultManager.js';
import { KEYSTORE_DIR_NAME, SHINIAN_DIR_NAME, VAULT_JSON_FILE_NAME } from './vaultTypes.js';

/** 一体式安装目录下的运行态子目录名（保存配置、密钥信封、日志与 Chromium 会话）。 */
export const PORTABLE_APP_DATA_DIR_NAME = 'app-data' as const;

/** 默认工作空间子目录名（位于安装目录或 userData 下）。 */
export const DEFAULT_VAULT_DIR_NAME = 'data' as const;

export type DesktopRuntimePathsMode =
  | 'portable-install-dir'
  | 'explicit-user-data'
  | 'dev-user-data'
  | 'fallback-user-data';

export interface DesktopRuntimePathsInput {
  readonly isPackaged: boolean;
  /** `app.getPath('exe')` 或 `process.execPath`。 */
  readonly exePath: string;
  /** Electron 默认的 OS `app.getPath('userData')`（作为开发态或不可写时的安全回退）。 */
  readonly fallbackUserDataDir: string;
  /** 便携版运行时 NSIS 注入的 `PORTABLE_EXECUTABLE_DIR`（若存在则优先作为一体式根目录）。 */
  readonly portableExecutableDir?: string | null;
  /** 命令行显式 `--user-data-dir` 参数（如已提取）。 */
  readonly explicitUserDataDir?: string | null;
  /** 显式覆盖一体式安装根目录（用于测试或自定义部署）。 */
  readonly explicitInstallRoot?: string | null;
  /** 可选自定义可写性探测（用于单元测试注入只读目录场景）。 */
  readonly probeWritable?: (dirPath: string) => { ok: boolean; reason?: string };
}

export interface DesktopRuntimePaths {
  readonly mode: DesktopRuntimePathsMode;
  /** 一体式安装根目录（仅 `portable-install-dir` 模式非空）。 */
  readonly installRoot: string | null;
  /** 实际传给 Electron `app.setPath('userData', ...)` 与 `loadAppConfig` 的目录。 */
  readonly userDataDir: string;
  /** 实际使用的密钥信封托管目录（永不位于 `defaultVaultDir` 内部）。 */
  readonly keyStoreDir: string;
  /** 主进程脱敏日志文件路径。 */
  readonly logFilePath: string;
  /** 首次启动或原路径不可用时自动创建/打开的默认数据目录。 */
  readonly defaultVaultDir: string;
  /** 是否需要在 `app.requestSingleInstanceLock()` 之前调用 `app.setPath('userData', userDataDir)`。 */
  readonly shouldOverrideElectronUserData: boolean;
  /** 若从一体式目录降级到回退目录，记录具体原因供日志诊断。 */
  readonly fallbackReason: string | null;
}

/**
 * 从 `process.argv` 中提取显式 `--user-data-dir` 参数值。
 * 支持 `--user-data-dir=/path` 与 `--user-data-dir /path` 两种写法。
 */
export function extractUserDataDirArg(argv: readonly string[]): string | null {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (typeof arg !== 'string') continue;
    if (arg.startsWith('--user-data-dir=')) {
      const value = arg.slice('--user-data-dir='.length).trim();
      return value.length > 0 ? path.resolve(value) : null;
    }
    if (arg === '--user-data-dir') {
      const next = argv[i + 1];
      if (typeof next === 'string' && next.trim().length > 0 && !next.startsWith('-')) {
        return path.resolve(next.trim());
      }
    }
  }
  return null;
}

function waitBrieflyMs(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // 某些受限运行时不支持 SharedArrayBuffer，忽略退避等待。
  }
}

function checkLinkChainOnly(dirPath: string): { ok: boolean; reason?: string } {
  try {
    assertNoLinkChain('一体式运行目录', dirPath);
    return { ok: true };
  } catch (error: unknown) {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code)
      : 'unknown';
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `${code}: ${message}` };
  }
}

function inspectReadOnlyCandidateArtifacts(
  candidateAppData: string,
  candidateVault: string,
): { hasExistingVault: boolean; hasExistingKeys: boolean } {
  let hasExistingVault = false;
  let hasExistingKeys = false;
  try {
    assertNoLinkChain('原安装默认工作空间', candidateVault);
    const vaultJson = path.join(candidateVault, SHINIAN_DIR_NAME, VAULT_JSON_FILE_NAME);
    assertNoLinkChain('原工作空间元数据', vaultJson);
    hasExistingVault = fs.existsSync(vaultJson);
  } catch {
    hasExistingVault = false;
  }
  try {
    assertNoLinkChain('原安装运行态目录', candidateAppData);
    const keyDir = path.join(candidateAppData, KEYSTORE_DIR_NAME);
    assertNoLinkChain('原安装密钥目录', keyDir);
    if (fs.existsSync(keyDir)) {
      hasExistingKeys = fs.readdirSync(keyDir).some((name) => name.endsWith('.key.enc'));
    }
  } catch {
    hasExistingKeys = false;
  }
  return { hasExistingVault, hasExistingKeys };
}

/**
 * 真实探测目录是否可创建且可写入（通过实际写入并删除一个临时探针文件，避免 Windows ACL 下 `accessSync` 误判）。
 */
export function defaultProbeDirectoryWritable(dirPath: string): { ok: boolean; reason?: string } {
  const attemptOnce = (): { ok: boolean; code?: string; reason?: string } => {
    try {
      // 检查必须早于 mkdir 和写入探针，避免便携版从联接向工作空间之外写文件。
      assertNoLinkChain('一体式运行目录', dirPath);
      fs.mkdirSync(dirPath, { recursive: true });
      assertNoLinkChain('一体式运行目录', dirPath);
      const probeFile = path.join(dirPath, `.shinian-write-probe-${process.pid}-${randomBytes(4).toString('hex')}`);
      const fd = fs.openSync(probeFile, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, 'ok', 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      try {
        fs.unlinkSync(probeFile);
      } catch {
        // 探针清理失败不代表目录不可写
      }
      return { ok: true };
    } catch (error: unknown) {
      const code = typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : 'unknown';
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, code, reason: `${code}: ${message}` };
    }
  };

  const first = attemptOnce();
  if (first.ok) return { ok: true };
  // 针对安全软件实时扫描引起的短暂锁冲突做一次短退避复核，降低单实例锁偶发分裂风险。
  if (first.code === 'EBUSY' || first.code === 'EPERM') {
    waitBrieflyMs(60);
    const second = attemptOnce();
    if (second.ok) return { ok: true };
    return { ok: false, reason: second.reason };
  }
  return { ok: false, reason: first.reason };
}

function normalizeNonEmptyDir(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  return path.resolve(trimmed);
}

/**
 * 解析桌面端运行所需的全部基础目录（纯决策 + 最小目录可写探测）。
 *
 * 优先级：
 *  1. 显式 `--user-data-dir` → 尊重调用方指定的隔离目录；
 *  2. 打包态（`isPackaged === true`）或显式 `explicitInstallRoot` → 方案 B 一体式文件夹：
 *     `<installRoot>/app-data` + `<installRoot>/data`，不可写时回退到 OS `userData` 作为候选路径，
 *     由启动确认流程提示用户并默认退出检查；
 *  3. 开发态（`isPackaged === false`）→ 使用 OS `userData`（不污染源码仓库），
 *     默认数据目录为 `<userData>/data`。
 */
export function resolveDesktopRuntimePaths(input: DesktopRuntimePathsInput): DesktopRuntimePaths {
  const explicitUserData = normalizeNonEmptyDir(input.explicitUserDataDir);

  if (explicitUserData !== null) {
    return {
      mode: 'explicit-user-data',
      installRoot: null,
      userDataDir: explicitUserData,
      keyStoreDir: path.join(explicitUserData, KEYSTORE_DIR_NAME),
      logFilePath: path.join(explicitUserData, 'logs', 'desktop-main.log'),
      defaultVaultDir: path.join(explicitUserData, DEFAULT_VAULT_DIR_NAME),
      shouldOverrideElectronUserData: false,
      fallbackReason: null,
    };
  }

  const explicitInstallRoot = normalizeNonEmptyDir(input.explicitInstallRoot);
  if (input.isPackaged || explicitInstallRoot !== null) {
    const portableDir = normalizeNonEmptyDir(input.portableExecutableDir);
    const candidateRoot = explicitInstallRoot ?? portableDir ?? path.dirname(path.resolve(input.exePath));
    const candidateAppData = path.join(candidateRoot, PORTABLE_APP_DATA_DIR_NAME);
    const candidateVault = path.join(candidateRoot, DEFAULT_VAULT_DIR_NAME);
    const probe = input.probeWritable ?? defaultProbeDirectoryWritable;
    const usingDefaultProbe = input.probeWritable === undefined;

    let appDataCheck: { ok: boolean; reason?: string } = { ok: true };
    let vaultCheck: { ok: boolean; reason?: string } = { ok: true };
    if (usingDefaultProbe) {
      // 先对两个候选目录完成只读链接链校验，防止任一目录是联接时在另一侧残留新建的空目录。
      const appDataLink = checkLinkChainOnly(candidateAppData);
      const vaultLink = appDataLink.ok ? checkLinkChainOnly(candidateVault) : appDataLink;
      if (!appDataLink.ok || !vaultLink.ok) {
        appDataCheck = appDataLink;
        vaultCheck = vaultLink;
      } else {
        const appDataExistedBefore = fs.existsSync(candidateAppData);
        appDataCheck = probe(candidateAppData);
        vaultCheck = appDataCheck.ok ? probe(candidateVault) : appDataCheck;
        if (appDataCheck.ok && !vaultCheck.ok && !appDataExistedBefore) {
          try {
            fs.rmdirSync(candidateAppData);
          } catch {
            // 仅清理本次探针新建的空目录，非空或无权限时保持原状。
          }
        }
      }
    } else {
      appDataCheck = probe(candidateAppData);
      vaultCheck = appDataCheck.ok ? probe(candidateVault) : appDataCheck;
    }
    if (appDataCheck.ok && vaultCheck.ok) {
      return {
        mode: 'portable-install-dir',
        installRoot: candidateRoot,
        userDataDir: candidateAppData,
        keyStoreDir: path.join(candidateAppData, KEYSTORE_DIR_NAME),
        logFilePath: path.join(candidateAppData, 'logs', 'desktop-main.log'),
        defaultVaultDir: candidateVault,
        shouldOverrideElectronUserData: true,
        fallbackReason: null,
      };
    }

    const fallbackUserData = path.resolve(input.fallbackUserDataDir);
    const reason = vaultCheck.reason ?? appDataCheck.reason ?? '安装目录不可写';
    const artifacts = inspectReadOnlyCandidateArtifacts(candidateAppData, candidateVault);
    const artifactNotes: string[] = [];
    if (artifacts.hasExistingVault && artifacts.hasExistingKeys) {
      artifactNotes.push(
        '检测到原安装目录已有工作空间数据（data）与加密密钥（app-data/keystore）。改用系统用户数据目录后无法自动复用原目录密钥，请先恢复原目录写入权限，或使用恢复密钥迁移。',
      );
    } else if (artifacts.hasExistingVault) {
      artifactNotes.push(
        '检测到原安装目录已有工作空间数据（data）。请先恢复原目录写入权限，避免在系统目录新建空白工作空间。',
      );
    } else if (artifacts.hasExistingKeys) {
      artifactNotes.push(
        '检测到原安装目录已有加密密钥（app-data/keystore）。改用系统用户数据目录后无法自动复用原目录密钥，请先恢复原目录写入权限，或使用恢复密钥迁移。',
      );
    }
    const reasonLines = [
      '原安装目录无法安全写入，继续将使用系统用户数据目录（密钥目录也将随之一同切换）。',
      `原位置 ${candidateRoot}`,
      `候选位置 ${fallbackUserData}`,
      ...artifactNotes,
      reason,
    ];
    return {
      mode: 'fallback-user-data',
      installRoot: null,
      userDataDir: fallbackUserData,
      keyStoreDir: path.join(fallbackUserData, KEYSTORE_DIR_NAME),
      logFilePath: path.join(fallbackUserData, 'logs', 'desktop-main.log'),
      defaultVaultDir: path.join(fallbackUserData, DEFAULT_VAULT_DIR_NAME),
      shouldOverrideElectronUserData: false,
      fallbackReason: reasonLines.join('\n'),
    };
  }

  const fallbackUserData = path.resolve(input.fallbackUserDataDir);
  return {
    mode: 'dev-user-data',
    installRoot: null,
    userDataDir: fallbackUserData,
    keyStoreDir: path.join(fallbackUserData, KEYSTORE_DIR_NAME),
    logFilePath: path.join(fallbackUserData, 'logs', 'desktop-main.log'),
    defaultVaultDir: path.join(fallbackUserData, DEFAULT_VAULT_DIR_NAME),
    shouldOverrideElectronUserData: false,
    fallbackReason: null,
  };
}
