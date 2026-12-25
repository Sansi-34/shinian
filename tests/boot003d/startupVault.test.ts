import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { confirmStartupVault, planStartupVault, resolveStartupFailureAction } from '../../desktop/startupVault.js';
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

test('复制或移动后同一工作空间有两份路径时，保留上次选择，切换副本须先确认', () => {
  for (const moved of [false, true]) {
    const { paths, root, loaded } = inputs();
    const active = path.join(root, '旧版', 'data');
    const ref = moved ? { vaultId: randomUUID(), vaultPath: active } : workspace(active);
    loaded.config.activeVaultPath = active;
    loaded.config.vaults = [ref];
    workspace(paths.defaultVaultDir, ref.vaultId);
    const plan = planStartupVault(paths, loaded);
    assert.ok(plan.warning?.includes(active));
    assert.equal(plan.target?.vaultPath, moved ? paths.defaultVaultDir : active);
    workspace(paths.defaultVaultDir);
    const other = planStartupVault(paths, loaded);
    if (moved) assert.ok(other.warning?.includes(active));
    else assert.deepEqual(other, { target: { vaultPath: active, mode: 'open' }, warning: null });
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
