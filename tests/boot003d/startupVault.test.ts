import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import {
  confirmStartupVault,
  isKeyRecoveryErrorCode,
  planStartupVault,
  resolveStartupFailureAction,
} from '../../desktop/startupVault.js';
import {
  computeFingerprint,
  generateMasterKey,
  loadVaultMasterKey,
  setSafeStorage,
  type SafeStorageLike,
} from '../../desktop/keyStore.js';
import { importRecoveryEnvelopeFileForVault } from '../../desktop/startupRecovery.js';
import { createRecoveryEnvelope, generateRecoveryPassphrase } from '../../desktop/recoveryKey.js';
import { defaultAppConfig } from '../../desktop/vaultTypes.js';
import type { LoadAppConfigResult } from '../../desktop/vaultTypes.js';
import { cleanupTempRoots, makeTempRoot, writeTextFile } from './helpers.js';

after(cleanupTempRoots);

function workspace(dir: string, vaultId = randomUUID()) {
  writeTextFile(path.join(dir, '.shinian', 'vault.json'), JSON.stringify({
    vaultId, formatVersion: 1, schemaVersion: 1, masterKeyFingerprint: 'mk1:' + 'a'.repeat(64),
    createdAt: '2026-02-01T08:00:00Z',
  }));
  return { vaultId, vaultPath: dir };
}

function inputs() {
  const root = makeTempRoot('拾念 启动选择');
  const paths = {
    mode: 'portable-install-dir' as const,
    fallbackReason: null,
    keyStoreDir: path.join(root, 'app-data', 'keystore'),
    defaultVaultDir: path.join(root, 'data'),
  };
  const loaded: LoadAppConfigResult = { config: defaultAppConfig(), recovered: false };
  return { root, paths, loaded };
}

test('首启仅在空目录或缺失目录自动新建，正常重启直接打开', async () => {
  const { paths, loaded } = inputs();
  const dir = paths.defaultVaultDir;
  for (const exists of [false, true]) {
    if (exists) fs.mkdirSync(dir);
    const plan = planStartupVault(paths, loaded);
    assert.deepEqual(plan.target, { vaultPath: dir, mode: 'create' });
    assert.equal(plan.warning, null);
    assert.equal(await confirmStartupVault(plan, async () => assert.fail(), async () => assert.fail()), plan.target);
    assert.equal(fs.existsSync(dir), exists);
  }
  loaded.config.vaults = [workspace(dir)];
  loaded.config.activeVaultPath = dir;
  assert.deepEqual(planStartupVault(paths, loaded), { target: { vaultPath: dir, mode: 'open' }, warning: null });
});

test('升级后安装器补建了空 data，不能静默替换原工作空间，取消不会写盘', async () => {
  const { paths, loaded } = inputs();
  const dir = paths.defaultVaultDir;
  fs.mkdirSync(dir);
  loaded.config.activeVaultPath = dir;
  loaded.config.vaults = [{ vaultPath: dir, vaultId: randomUUID() }];
  const plan = planStartupVault(paths, loaded);
  assert.ok(plan.warning?.includes(dir));
  assert.equal(plan.target?.mode, 'create');
  for (const answer of [0, -1, 1]) {
    const selected = await confirmStartupVault(plan, async (detail, buttons) => {
      assert.ok(detail.includes(dir));
      assert.deepEqual(buttons, ['退出并检查', '选择已有工作空间', '新建空工作空间']);
      return answer;
    }, async () => null);
    assert.equal(selected, null);
    assert.deepEqual(fs.readdirSync(dir), []);
  }
  assert.equal(await confirmStartupVault(plan, async () => 2, async () => null), plan.target);
});

test('搬家后先确认路径，双副本并存时区分安装目录复制与用户外部工作空间', () => {
  // 1) 找不到原目录时，避免把外盘暂时断开当作整体搬家
  {
    const { paths, root, loaded } = inputs();
    const active = path.join(root, '旧版', 'data');
    const ref = { vaultId: randomUUID(), vaultPath: active };
    loaded.config.activeVaultPath = active;
    loaded.config.vaults = [ref];
    workspace(paths.defaultVaultDir, ref.vaultId);
    const plan = planStartupVault(paths, loaded);
    assert.ok(plan.warning?.includes(active));
    assert.equal(plan.target?.vaultPath, paths.defaultVaultDir);
    workspace(paths.defaultVaultDir);
    const other = planStartupVault(paths, loaded);
    assert.ok(other.warning?.includes(active));
  }

  // 2) 整个安装目录被复制到新位置且旧安装目录仍在磁盘（旧目录含 shinian.exe）：指向随行副本但先请用户确认
  {
    const { paths, root, loaded } = inputs();
    const oldInstallDir = path.join(root, '旧版安装目录');
    writeTextFile(path.join(oldInstallDir, 'shinian.exe'), 'old-exe');
    const active = path.join(oldInstallDir, 'data');
    const ref = workspace(active);
    loaded.config.activeVaultPath = active;
    loaded.config.vaults = [ref];
    workspace(paths.defaultVaultDir, ref.vaultId);
    const plan = planStartupVault(paths, loaded);
    assert.equal(plan.target?.vaultPath, paths.defaultVaultDir);
    assert.match(plan.warning ?? '', /原安装目录/);
  }

  // 3) 用户将默认 data/ 复制到外部目录并显式切换使用（保留了默认 data/ 副本）：
  //    绝不得在 warning===null 下静默劫持回 defaultVaultDir，应保持指向外部目录并提醒存在同身份副本
  {
    const { paths, root, loaded } = inputs();
    const externalVault = path.join(root, 'MyExternalVault');
    const ref = workspace(externalVault);
    loaded.config.activeVaultPath = externalVault;
    loaded.config.vaults = [ref];
    workspace(paths.defaultVaultDir, ref.vaultId);
    const plan = planStartupVault(paths, loaded);
    assert.equal(plan.target?.vaultPath, externalVault, '外部工作空间健康存在时绝不得静默切回默认 data/');
    assert.equal(plan.target?.mode, 'open');
    assert.match(plan.warning ?? '', /默认 data\//);
  }
});

test('已明确切换到外部工作空间时，重启不被同 ID 的旧 data 副本抢占，外盘离线也不能静默切回', async () => {
  const { paths, root, loaded } = inputs();
  const local = workspace(paths.defaultVaultDir);
  const chosen = workspace(path.join(root, '我的外部工作空间'), local.vaultId);
  loaded.config.vaults = [chosen, local];
  loaded.config.activeVaultPath = chosen.vaultPath;
  const initial = structuredClone(loaded);
  assert.deepEqual(planStartupVault(paths, loaded), {
    target: { vaultPath: chosen.vaultPath, mode: 'open' }, warning: null,
  });
  fs.renameSync(chosen.vaultPath, chosen.vaultPath + '-离线');
  const plan = planStartupVault(paths, loaded);
  assert.ok(plan.warning?.includes(chosen.vaultPath));
  assert.equal(plan.target?.vaultPath, local.vaultPath);
  assert.equal(await confirmStartupVault(plan, async () => 0, async () => assert.fail()), null);
  assert.deepEqual(loaded, initial);
});

test('同一路径被另一工作空间占用时先提示，另选的位置只能打开，不能自动新建', async () => {
  const { paths, loaded, root } = inputs();
  const known = workspace(paths.defaultVaultDir);
  loaded.config.activeVaultPath = known.vaultPath;
  loaded.config.vaults = [known];
  workspace(known.vaultPath);
  const plan = planStartupVault(paths, loaded);
  assert.match(plan.warning ?? '', /已更换/);
  const chosen = path.join(root, '手动选择');
  assert.deepEqual(await confirmStartupVault(plan, async () => 1, async () => chosen),
    { vaultPath: chosen, mode: 'open' });
  assert.equal(fs.existsSync(chosen), false);
});

test('历史路径失效时跳过空文件夹和身份不符的最近记录，切换前询问', () => {
  const { paths, loaded, root } = inputs();
  const empty = fs.mkdirSync(path.join(root, '空目录'), { recursive: true })!;
  const mismatch = workspace(path.join(root, '被替换'));
  const valid = workspace(path.join(root, '其他工作空间'));
  loaded.config.activeVaultPath = path.join(root, '已移走');
  loaded.config.vaults = [
    { vaultPath: empty, vaultId: randomUUID() }, { ...mismatch, vaultId: randomUUID() }, valid,
  ];
  const plan = planStartupVault(paths, loaded);
  assert.ok(plan.warning?.includes(loaded.config.activeVaultPath));
  assert.deepEqual(plan.target, { mode: 'open', vaultPath: valid.vaultPath });
});

test('默认目录有孤立数据库、损坏的元数据或其他文件时禁止新建，旧文件不变', async () => {
  for (const name of ['.shinian/tenant.sqlite', '.shinian/vault.json', '用户自己的文件.txt']) {
    const { paths, loaded } = inputs();
    const existing = writeTextFile(path.join(paths.defaultVaultDir, name), 'unchanged');
    const plan = planStartupVault(paths, loaded);
    assert.equal(plan.target, null);
    assert.ok(plan.warning);
    assert.equal(await confirmStartupVault(plan, async (_detail, buttons) => {
      assert.equal(buttons.length, 2);
      return 0;
    }, async () => assert.fail()), null);
    assert.equal(fs.readFileSync(existing, 'utf8'), 'unchanged');
  }
});

test('安装目录只读或配置损坏时，使用候选工作空间前必须提示', () => {
  const { paths, loaded } = inputs();
  workspace(paths.defaultVaultDir);
  const fallback = planStartupVault({ ...paths, mode: 'fallback-user-data', fallbackReason: '安装目录不可写' }, loaded);
  assert.match(fallback.warning ?? '', /安装目录不可写/);
  const recovered = planStartupVault(paths, { ...loaded, recovered: true });
  assert.match(recovered.warning ?? '', /本机配置/);
});

test('丢失配置与默认目录但仍有密钥信封时，不得视为首次安装', () => {
  const { paths, loaded } = inputs();
  const file = writeTextFile(path.join(paths.keyStoreDir, randomUUID() + '.key.enc'), 'synthetic');
  const plan = planStartupVault(paths, loaded);
  assert.match(plan.warning ?? '', /密钥/);
  assert.equal(fs.existsSync(paths.defaultVaultDir), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'synthetic');
});

test('启动失败时支持直接重新选择工作空间，无需退出重启', async () => {
  const { root } = inputs();
  const valid = workspace(path.join(root, '正确的工作空间'));

  // 可重试场景：按钮顺序为 ['重试', '重新选择工作空间', '退出']
  const reselected = await resolveStartupFailureAction({
    canRetry: true,
    canReselect: true,
    ask: async (buttons, cancelId) => {
      assert.deepEqual(buttons, ['重试', '重新选择工作空间', '退出']);
      assert.equal(cancelId, 2);
      return 1;
    },
    choose: async () => valid.vaultPath,
  });
  assert.deepEqual(reselected, { kind: 'reselect', vaultPath: valid.vaultPath });

  // 不可重试（如误选非 Vault 目录或损坏目录）时仍允许直接重新选择工作空间
  const nonRetryReselect = await resolveStartupFailureAction({
    canRetry: false,
    canReselect: true,
    ask: async (buttons, cancelId) => {
      assert.deepEqual(buttons, ['重新选择工作空间', '退出']);
      assert.equal(cancelId, 1);
      return 0;
    },
    choose: async () => valid.vaultPath,
  });
  assert.deepEqual(nonRetryReselect, { kind: 'reselect', vaultPath: valid.vaultPath });

  // 点击重新选择但在文件框取消 → 安全退出
  const cancelled = await resolveStartupFailureAction({
    canRetry: true,
    canReselect: true,
    ask: async () => 1,
    choose: async () => null,
  });
  assert.deepEqual(cancelled, { kind: 'exit' });
});

test('缺密钥或 DPAPI 解密失败时打破启动死锁：提供导入恢复密钥入口并严格校验 vaultId 与指纹', async () => {
  assert.equal(isKeyRecoveryErrorCode('vault_key_missing'), true);
  assert.equal(isKeyRecoveryErrorCode('vault_key_corrupt'), true);
  assert.equal(isKeyRecoveryErrorCode('vault_key_unavailable'), true);
  assert.equal(isKeyRecoveryErrorCode('vault_fingerprint_mismatch'), true);
  assert.equal(isKeyRecoveryErrorCode('vault_locked'), false);
  assert.equal(isKeyRecoveryErrorCode(null), false);

  const pickImport = await resolveStartupFailureAction({
    canRetry: true,
    canReselect: true,
    canImportRecoveryKey: true,
    ask: async (buttons, cancelId) => {
      assert.deepEqual(buttons, ['导入恢复密钥', '重试', '重新选择工作空间', '退出']);
      assert.equal(cancelId, 3);
      return 0;
    },
    choose: async () => null,
  });
  assert.deepEqual(pickImport, { kind: 'import-recovery-key' });

  // 端到端校验启动前恢复密钥导入：匹配时成功重封至本机 keyStoreDir，不匹配时 fail-closed 拒绝
  const { root, paths } = inputs();
  const vaultId = randomUUID();
  const masterKey = generateMasterKey();
  const expectedHex = masterKey.toString('hex');
  const fingerprint = computeFingerprint(masterKey);
  const passphrase = generateRecoveryPassphrase();
  const envelope = await createRecoveryEnvelope(vaultId, masterKey, passphrase);
  const envelopeFile = writeTextFile(path.join(root, 'recovery.json'), JSON.stringify(envelope));

  // 目标工作空间 vault.json 与信封匹配
  writeTextFile(path.join(paths.defaultVaultDir, '.shinian', 'vault.json'), JSON.stringify({
    vaultId, formatVersion: 1, schemaVersion: 1, masterKeyFingerprint: fingerprint,
    createdAt: '2026-02-01T08:00:00Z',
  }));

  // 另一个不同 vaultId 的工作空间必须拒绝导入
  const otherVault = workspace(path.join(root, 'other-vault'));
  await assert.rejects(
    () => importRecoveryEnvelopeFileForVault({
      filePath: envelopeFile,
      passphrase,
      vaultPath: otherVault.vaultPath,
      keyStoreDir: paths.keyStoreDir,
    }),
    /vaultId 不匹配/,
  );
  assert.equal(fs.existsSync(paths.keyStoreDir), false, '拒绝导入时不得写入任何密钥文件');

  // 指纹不一致的 vault.json 必须拒绝导入
  const tamperedDir = path.join(root, 'tampered-fp');
  writeTextFile(path.join(tamperedDir, '.shinian', 'vault.json'), JSON.stringify({
    vaultId, formatVersion: 1, schemaVersion: 1, masterKeyFingerprint: 'mk1:' + 'f'.repeat(64),
    createdAt: '2026-02-01T08:00:00Z',
  }));
  await assert.rejects(
    () => importRecoveryEnvelopeFileForVault({
      filePath: envelopeFile,
      passphrase,
      vaultPath: tamperedDir,
      keyStoreDir: paths.keyStoreDir,
    }),
    /指纹与当前工作空间/,
  );

  const mockSafeStorage: SafeStorageLike = {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`MOCK_DPAPI:${plain}`, 'utf8'),
    decryptString: (buf) => {
      const s = buf.toString('utf8');
      if (!s.startsWith('MOCK_DPAPI:')) throw new Error('corrupt');
      return s.slice('MOCK_DPAPI:'.length);
    },
  };
  setSafeStorage(mockSafeStorage);
  try {
    const imported = await importRecoveryEnvelopeFileForVault({
      filePath: envelopeFile,
      passphrase,
      vaultPath: paths.defaultVaultDir,
      keyStoreDir: paths.keyStoreDir,
    });
    assert.equal(imported.vaultId, vaultId);
    assert.equal(imported.masterKeyFingerprint, fingerprint);
    assert.equal(imported.backend, 'safeStorage');

    const loadedKey = await loadVaultMasterKey(vaultId, paths.keyStoreDir);
    try {
      assert.equal(loadedKey.toString('hex'), expectedHex);
    } finally {
      loadedKey.fill(0);
    }
  } finally {
    setSafeStorage(null);
    masterKey.fill(0);
  }
});

test('安装启动保护严审回归：外部盘缺失/原目录损坏绝不静默切回旧副本，恢复导入缺失 vault.json/联接/UNC 与 window-all-closed 全防护', async () => {
  // 1) 外部工作空间目录暂时缺失（如移动盘拔出）或原目录 blocked 时，绝不静默切回本地旧 data/ 副本
  const { root, paths, loaded } = inputs();
  const local = workspace(paths.defaultVaultDir);
  const missingExternal = path.join(root, 'MyExternalVault'); // 目录不存在且非 data/
  const extMissingPlan = planStartupVault(paths, {
    ...loaded,
    config: { ...loaded.config, activeVaultPath: missingExternal, vaults: [{ vaultId: local.vaultId, vaultPath: missingExternal }] },
  });
  assert.equal(extMissingPlan.target?.vaultPath, local.vaultPath);
  assert.match(extMissingPlan.warning ?? '', /上次使用的工作空间无法打开/);
  assert.ok(extMissingPlan.warning?.includes(missingExternal));

  // 原目录存在但损坏（blocked），绝不静默切回本地旧 data/
  const blockedPrev = path.join(root, 'prev-install', 'data');
  writeTextFile(path.join(blockedPrev, '.shinian', 'vault.json'), '{broken-json');
  const blockedPlan = planStartupVault(paths, {
    ...loaded,
    config: { ...loaded.config, activeVaultPath: blockedPrev, vaults: [{ vaultId: local.vaultId, vaultPath: blockedPrev }] },
  });
  assert.match(blockedPlan.warning ?? '', /无法打开|请先核对/);

  // 原目录被替换为另一 vaultId，绝不静默打开也不误报同身份
  const swappedPrev = workspace(path.join(root, 'swapped-prev'));
  const swappedPlan = planStartupVault(paths, {
    ...loaded,
    config: { ...loaded.config, activeVaultPath: swappedPrev.vaultPath, vaults: [{ vaultId: local.vaultId, vaultPath: swappedPrev.vaultPath }] },
  });
  assert.match(swappedPlan.warning ?? '', /原目录里的工作空间已更换/);
  assert.ok(swappedPlan.warning?.includes(swappedPrev.vaultPath));

  // 2) importRecoveryEnvelopeFileForVault：缺失 vault.json、字段缺失、祖先目录联接、UNC 与 keyStoreDir 落入 vaultPath 全部 fail-closed
  const vaultId = randomUUID();
  const masterKey = generateMasterKey();
  const passphrase = generateRecoveryPassphrase();
  try {
    const envelope = await createRecoveryEnvelope(vaultId, masterKey, passphrase);
    const envelopeFile = writeTextFile(path.join(root, 'strict-recovery.json'), JSON.stringify(envelope));

    // 缺失 vault.json 必须拒绝（绝不 Fail-Open）
    const emptyVaultDir = path.join(root, 'empty-vault-no-json');
    fs.mkdirSync(emptyVaultDir, { recursive: true });
    await assert.rejects(
      () => importRecoveryEnvelopeFileForVault({
        filePath: envelopeFile,
        passphrase,
        vaultPath: emptyVaultDir,
        keyStoreDir: paths.keyStoreDir,
      }),
      /vault\.json/,
    );

    // vault.json 为空对象 {} 必须拒绝
    const blankMetaDir = path.join(root, 'blank-meta-vault');
    writeTextFile(path.join(blankMetaDir, '.shinian', 'vault.json'), '{}');
    await assert.rejects(
      () => importRecoveryEnvelopeFileForVault({
        filePath: envelopeFile,
        passphrase,
        vaultPath: blankMetaDir,
        keyStoreDir: paths.keyStoreDir,
      }),
      { code: 'vault_corrupt', message: /vaultId 缺失/ },
    );

    // keyStoreDir 位于 vaultPath 内部必须拒绝
    const validVaultDir = path.join(root, 'valid-for-ks-check');
    writeTextFile(path.join(validVaultDir, '.shinian', 'vault.json'), JSON.stringify({
      vaultId, formatVersion: 1, schemaVersion: 1, masterKeyFingerprint: computeFingerprint(masterKey),
      createdAt: '2026-02-01T08:00:00Z',
    }));
    await assert.rejects(
      () => importRecoveryEnvelopeFileForVault({
        filePath: envelopeFile,
        passphrase,
        vaultPath: validVaultDir,
        keyStoreDir: path.join(validVaultDir, 'nested-keys'),
      }),
      { code: 'vault_path_unsafe', message: /密钥托管目录不能位于 Vault 目录内部/ },
    );

    // 祖先目录联接必须拒绝
    const realEnvDir = path.join(root, 'real-env-dir');
    writeTextFile(path.join(realEnvDir, 'env.json'), JSON.stringify(envelope));
    const linkedEnvDir = path.join(root, 'linked-env-dir');
    fs.symlinkSync(realEnvDir, linkedEnvDir, process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(
      () => importRecoveryEnvelopeFileForVault({
        filePath: path.join(linkedEnvDir, 'env.json'),
        passphrase,
        vaultPath: validVaultDir,
        keyStoreDir: paths.keyStoreDir,
      }),
      /符号链接|目录联接|重解析点/,
    );

    // Windows 下拒绝 UNC 共享路径
    if (process.platform === 'win32') {
      await assert.rejects(
        () => importRecoveryEnvelopeFileForVault({
          filePath: '\\\\server\\share\\recovery.json',
          passphrase,
          vaultPath: validVaultDir,
          keyStoreDir: paths.keyStoreDir,
        }),
        /网络共享路径|UNC/,
      );
    }
  } finally {
    masterKey.fill(0);
  }

  // 3) 静态护栏：验证 desktop/main.ts 抑制恢复口令弹窗关闭触发 window-all-closed，且 startupRecoveryPrompt 使用内存 partition 与 closed 后 resolve
  const mainSrc = fs.readFileSync(path.resolve('desktop/main.ts'), 'utf8');
  const promptSrc = fs.readFileSync(path.resolve('desktop/window/recoveryPrompt.ts'), 'utf8');
  assert.match(mainSrc, /app\.on\('window-all-closed', \(\) => \{\s*if \(hasRecoveryPrompt\(\)\) return;/);
  assert.match(promptSrc, /activePrompt = win;[\s\S]*finally \{[\s\S]*win\.destroy\(\);[\s\S]*setImmediate\(resolve\)[\s\S]*activePrompt = null;/);
  assert.match(promptSrc, /session\.fromPartition\('shinian-startup-recovery', \{ cache: false \}\)/);
  assert.match(promptSrc, /session: isolated, contextIsolation: true, sandbox: true, webSecurity: true/);
  assert.match(promptSrc, /setPermissionRequestHandler/);
  assert.match(promptSrc, /render-process-gone/);
  assert.match(promptSrc, /win\.once\('closed', \(\) => resolve\(null\)\)/);
  assert.match(promptSrc, /Promise\.race\(\[response, cancelled\]\)/);
});
