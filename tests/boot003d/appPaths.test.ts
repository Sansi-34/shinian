/**
 * 方案 B（一体式安装文件夹）路径解析单元测试（零 Electron 依赖）。
 *
 * 覆盖：
 *  1. 打包态安装目录可写 → 数据与运行态全部收纳在 `<安装目录>/app-data` 与 `<安装目录>/data`；
 *  2. `keyStoreDir` 与 `defaultVaultDir` 为兄弟目录（互不嵌套，保持密钥与数据分离）；
 *  3. 便携版 `PORTABLE_EXECUTABLE_DIR` → 优先使用便携 exe 所在真实目录；
 *  4. 安装目录只读不可写 → 回退到 OS `userData` 作为候选路径，并探测原目录已有数据与密钥以供启动确认弹窗提示；
 *  5. 显式 `--user-data-dir` 与开发态 → 尊重隔离目录、不污染源码仓库，且自动提供默认 `data/` 目录。
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { cleanupTempRoots, makeTempRoot } from './helpers.ts';
import {
  DEFAULT_VAULT_DIR_NAME,
  PORTABLE_APP_DATA_DIR_NAME,
  defaultProbeDirectoryWritable,
  extractUserDataDirArg,
  resolveDesktopRuntimePaths,
} from '../../desktop/appPaths.ts';

after(() => {
  cleanupTempRoots();
});

test('系统漫游目录不可用时，可写安装目录和显式配置目录不依赖系统回退路径', () => {
  const root = makeTempRoot('拾念 无漫游目录');
  const exePath = path.join(root, 'shinian.exe');
  const profile = path.join(root, '独立配置');
  let reads = 0;
  function unavailable(): string {
    reads++;
    throw new Error('没有系统漫游目录');
  }
  for (const explicitUserDataDir of [profile, null]) {
    const resolved = resolveDesktopRuntimePaths({
      isPackaged: true, exePath, explicitUserDataDir,
      get fallbackUserDataDir() { return unavailable(); },
    });
    assert.equal(resolved.userDataDir, explicitUserDataDir ?? path.join(root, 'app-data'));
    assert.equal(resolved.mode, explicitUserDataDir ? 'explicit-user-data' : 'portable-install-dir');
  }
  assert.equal(reads, 0);
  for (const isPackaged of [true, false]) {
    assert.throws(() => resolveDesktopRuntimePaths({
      isPackaged, exePath, probeWritable: () => ({ ok: false }),
      get fallbackUserDataDir() { return unavailable(); },
    }), /没有系统漫游目录/);
  }
  assert.equal(reads, 2);
});

test('可写性探针拒绝目录联接，且不会在联接指向的位置建立子目录', () => {
  const base = makeTempRoot('拾念联接测试');
  const outside = makeTempRoot('拾念联接外部');
  const link = path.join(base, 'app-data');
  fs.symlinkSync(outside, link, 'junction');
  try {
    assert.equal(defaultProbeDirectoryWritable(path.join(link, 'logs')).ok, false);
    assert.deepEqual(fs.readdirSync(outside), []);
    const result = resolveDesktopRuntimePaths({
      isPackaged: true, exePath: path.join(base, 'shinian.exe'), fallbackUserDataDir: path.join(base, 'fallback'),
    });
    assert.equal(result.mode, 'fallback-user-data');
    assert.ok(result.fallbackReason?.includes(base));
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    fs.unlinkSync(link);
  }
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
  assert.ok(resolved.fallbackReason.includes('密钥目录也将随之一同切换'));
});

test('打包态原目录只读且已有工作空间与密钥时，回退原因必须明确提示原目录已有数据与密钥', () => {
  const installDir = makeTempRoot('shinian-readonly-existing');
  const fallbackDir = makeTempRoot('shinian-readonly-existing-fb');
  fs.mkdirSync(path.join(installDir, 'data', '.shinian'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'data', '.shinian', 'vault.json'), '{"vaultId":"demo"}', 'utf8');
  fs.mkdirSync(path.join(installDir, 'app-data', 'keystore'), { recursive: true });
  fs.writeFileSync(path.join(installDir, 'app-data', 'keystore', 'demo.key.enc'), 'cipher', 'utf8');

  const resolved = resolveDesktopRuntimePaths({
    isPackaged: true,
    exePath: path.join(installDir, 'shinian.exe'),
    fallbackUserDataDir: fallbackDir,
    probeWritable: () => ({ ok: false, reason: 'EACCES: read-only install directory' }),
  });

  assert.equal(resolved.mode, 'fallback-user-data');
  assert.ok(resolved.fallbackReason?.includes('已有工作空间数据（data）与加密密钥（app-data/keystore）'));
  assert.ok(resolved.fallbackReason?.includes('无法自动复用原目录密钥'));
});

test('app-data 正常但 data 为目录联接时，回退前不得在原目录残留新建的空 app-data 目录', () => {
  const base = makeTempRoot('拾念半程残留检查');
  const outside = makeTempRoot('拾念外部联接目标');
  const dataLink = path.join(base, 'data');
  fs.symlinkSync(outside, dataLink, 'junction');
  try {
    const resolved = resolveDesktopRuntimePaths({
      isPackaged: true,
      exePath: path.join(base, 'shinian.exe'),
      fallbackUserDataDir: path.join(base, 'fallback'),
    });
    assert.equal(resolved.mode, 'fallback-user-data');
    assert.equal(fs.existsSync(path.join(base, 'app-data')), false);
    assert.deepEqual(fs.readdirSync(outside), []);
  } finally {
    fs.unlinkSync(dataLink);
  }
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
