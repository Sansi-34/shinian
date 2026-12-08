/**
 * 方案 B（一体式安装文件夹）路径解析单元测试（零 Electron 依赖）。
 *
 * 覆盖：
 *  1. 打包态安装目录可写 → 数据与运行态全部收纳在 `<安装目录>/app-data` 与 `<安装目录>/data`；
 *  2. `keyStoreDir` 与 `defaultVaultDir` 为兄弟目录（互不嵌套，保持密钥与数据分离）；
 *  3. 便携版 `PORTABLE_EXECUTABLE_DIR` → 优先使用便携 exe 所在真实目录；
 *  4. 安装目录只读不可写 → 自动平滑回退到 OS `userData` 并记录诊断原因；
 *  5. 显式 `--user-data-dir` 与开发态 → 尊重隔离目录、不污染源码仓库，且自动提供默认 `data/` 目录。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { cleanupTempRoots, makeTempRoot } from './helpers.ts';
import {
  DEFAULT_VAULT_DIR_NAME,
  PORTABLE_APP_DATA_DIR_NAME,
  extractUserDataDirArg,
  resolveDesktopRuntimePaths,
} from '../../desktop/appPaths.ts';

after(() => {
  cleanupTempRoots();
});

test('打包态可写安装目录：进入一体式模式，app-data 与 data 共存且互不嵌套', () => {
  const installDir = makeTempRoot('shinian-install-folder');
  const fallbackDir = makeTempRoot('shinian-fallback-appdata');
  const exePath = path.join(installDir, 'shinian.exe');

  const resolved = resolveDesktopRuntimePaths({
    isPackaged: true,
    exePath,
    fallbackUserDataDir: fallbackDir,
  });

  assert.equal(resolved.mode, 'portable-install-dir');
  assert.equal(resolved.installRoot, path.resolve(installDir));
  assert.equal(resolved.userDataDir, path.join(path.resolve(installDir), PORTABLE_APP_DATA_DIR_NAME));
  assert.equal(resolved.defaultVaultDir, path.join(path.resolve(installDir), DEFAULT_VAULT_DIR_NAME));
  assert.equal(resolved.keyStoreDir, path.join(resolved.userDataDir, 'keystore'));
  assert.equal(resolved.shouldOverrideElectronUserData, true);
  assert.equal(resolved.fallbackReason, null);

  // 安全不变量：keystore 绝不能位于 defaultVaultDir 内部
  const rel = path.relative(resolved.defaultVaultDir, resolved.keyStoreDir);
  assert.ok(rel.startsWith('..'), `keyStoreDir 不得嵌套在 defaultVaultDir 内（rel=${rel}）`);
});

test('便携版运行：优先使用 PORTABLE_EXECUTABLE_DIR，绝不落盘到临时目录', () => {
  const tempExtractDir = makeTempRoot('shinian-temp-extract');
  const portableDir = makeTempRoot('shinian-portable-usb');
  const fallbackDir = makeTempRoot('shinian-portable-fallback');

  const resolved = resolveDesktopRuntimePaths({
    isPackaged: true,
    exePath: path.join(tempExtractDir, 'shinian.exe'),
    portableExecutableDir: portableDir,
    fallbackUserDataDir: fallbackDir,
  });

  assert.equal(resolved.mode, 'portable-install-dir');
  assert.equal(resolved.installRoot, path.resolve(portableDir));
  assert.equal(resolved.defaultVaultDir, path.join(path.resolve(portableDir), DEFAULT_VAULT_DIR_NAME));
  assert.equal(resolved.shouldOverrideElectronUserData, true);
});

test('打包态安装目录不可写：自动回退 OS userData 且给出可读原因', () => {
  const installDir = makeTempRoot('shinian-readonly-install');
  const fallbackDir = makeTempRoot('shinian-readonly-fallback');

  const resolved = resolveDesktopRuntimePaths({
    isPackaged: true,
    exePath: path.join(installDir, 'shinian.exe'),
    fallbackUserDataDir: fallbackDir,
    probeWritable: () => ({ ok: false, reason: 'EACCES: permission denied' }),
  });

  assert.equal(resolved.mode, 'fallback-user-data');
  assert.equal(resolved.installRoot, null);
  assert.equal(resolved.userDataDir, path.resolve(fallbackDir));
  assert.equal(resolved.defaultVaultDir, path.join(path.resolve(fallbackDir), DEFAULT_VAULT_DIR_NAME));
  assert.equal(resolved.shouldOverrideElectronUserData, false);
  assert.ok(resolved.fallbackReason !== null && resolved.fallbackReason.includes('EACCES'));
});

test('开发态：不把数据写入源码仓库目录，自动提供 userData/data 开箱即用', () => {
  const repoDir = makeTempRoot('shinian-dev-repo');
  const userDataDir = makeTempRoot('shinian-dev-userdata');

  const resolved = resolveDesktopRuntimePaths({
    isPackaged: false,
    exePath: path.join(repoDir, 'node_modules', 'electron', 'dist', 'electron.exe'),
    fallbackUserDataDir: userDataDir,
  });

  assert.equal(resolved.mode, 'dev-user-data');
  assert.equal(resolved.installRoot, null);
  assert.equal(resolved.userDataDir, path.resolve(userDataDir));
  assert.equal(resolved.defaultVaultDir, path.join(path.resolve(userDataDir), DEFAULT_VAULT_DIR_NAME));
  assert.equal(resolved.shouldOverrideElectronUserData, false);
});

test('命令行 --user-data-dir 参数提取与显式隔离模式', () => {
  const isolated = makeTempRoot('shinian-explicit-ud');
  assert.equal(extractUserDataDirArg(['electron', '.', `--user-data-dir=${isolated}`]), path.resolve(isolated));
  assert.equal(extractUserDataDirArg(['electron', '.', '--user-data-dir', isolated]), path.resolve(isolated));
  assert.equal(extractUserDataDirArg(['electron', '.']), null);

  const resolved = resolveDesktopRuntimePaths({
    isPackaged: true,
    exePath: path.join(makeTempRoot('shinian-ignored-exe'), 'shinian.exe'),
    fallbackUserDataDir: makeTempRoot('shinian-ignored-fb'),
    explicitUserDataDir: isolated,
  });

  assert.equal(resolved.mode, 'explicit-user-data');
  assert.equal(resolved.userDataDir, path.resolve(isolated));
  assert.equal(resolved.defaultVaultDir, path.join(path.resolve(isolated), DEFAULT_VAULT_DIR_NAME));
  assert.equal(resolved.shouldOverrideElectronUserData, false);
});
