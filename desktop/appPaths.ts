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
 *  - 若安装目录因只读权限（例如管理员装进受保护目录）不可写，自动平滑回退到 OS `userData`，
 *    不让用户因为权限问题打不开软件。
 *  - 开发态（`isPackaged === false`）或显式指定 `--user-data-dir` 时，保持使用指定目录，
 *    避免污染代码仓库工作区；同时自动提供 `<userDataDir>/data` 作为默认工作空间，开箱即用。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { KEYSTORE_DIR_NAME } from './vaultTypes.js';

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

/**
 * 真实探测目录是否可创建且可写入（通过实际写入并删除一个临时探针文件，避免 Windows ACL 下 `accessSync` 误判）。
 */
export function defaultProbeDirectoryWritable(dirPath: string): { ok: boolean; reason?: string } {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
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
    return { ok: false, reason: `${code}: ${message}` };
  }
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
 *     `<installRoot>/app-data` + `<installRoot>/data`，不可写时自动平滑回退到 OS `userData`；
 *  3. 开发态（`isPackaged === false`）→ 使用 OS `userData`（不污染源码仓库），
 *     默认数据目录为 `<userData>/data`。
 */
export function resolveDesktopRuntimePaths(input: DesktopRuntimePathsInput): DesktopRuntimePaths {
  const fallbackUserData = path.resolve(input.fallbackUserDataDir);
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

    const appDataCheck = probe(candidateAppData);
    const vaultCheck = appDataCheck.ok ? probe(candidateVault) : appDataCheck;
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

    const reason = vaultCheck.reason ?? appDataCheck.reason ?? '安装目录不可写';
    return {
      mode: 'fallback-user-data',
      installRoot: null,
      userDataDir: fallbackUserData,
      keyStoreDir: path.join(fallbackUserData, KEYSTORE_DIR_NAME),
      logFilePath: path.join(fallbackUserData, 'logs', 'desktop-main.log'),
      defaultVaultDir: path.join(fallbackUserData, DEFAULT_VAULT_DIR_NAME),
      shouldOverrideElectronUserData: false,
      fallbackReason: `安装目录不可写（${candidateRoot}：${reason}），已自动回退到系统用户数据目录`,
    };
  }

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
