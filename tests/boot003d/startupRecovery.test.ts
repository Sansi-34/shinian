import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';
import { computeFingerprint, keyFilePath, loadVaultMasterKey, saveVaultMasterKey, setSafeStorage } from '../../desktop/keyStore.js';
import { createRecoveryEnvelope } from '../../desktop/recoveryKey.js';
import { canRecoverStartupKey, readRecoveryFile, recoverStartupKey, type StartupRecoveryRequest } from '../../desktop/startupRecovery.js';
import { promptStartupFailure } from '../../desktop/startupVault.js';
import { openVault } from '../../desktop/vaultManager.js';
import { cleanupTempRoots, ensureDir, makeTempRoot, writeTextFile } from './helpers.js';

after(cleanupTempRoots);
afterEach(() => setSafeStorage(null));

const passphrase = 'synthetic test recovery phrase';
const storage = {
  isEncryptionAvailable: () => true,
  encryptString: (plain: string) => Buffer.from('mock-system:' + plain),
  decryptString: (data: Buffer) => {
    if (!data.toString().startsWith('mock-system:')) throw new Error('wrong account');
    return data.toString().slice('mock-system:'.length);
  },
};

async function fixture() {
  setSafeStorage(storage);
  const home = makeTempRoot();
  const vaultPath = path.join(home, '移动 工作空间');
  const keyStoreDir = ensureDir(path.join(home, 'app-data', 'keystore'));
  const key = randomBytes(32);
  const id = randomUUID();
  const metadata = {
    vaultId: id, formatVersion: 1, schemaVersion: 1, masterKeyFingerprint: computeFingerprint(key),
    createdAt: '2026-02-01T08:00:00Z',
  };
  const vaultJson = writeTextFile(path.join(vaultPath, '.shinian', 'vault.json'), JSON.stringify(metadata));
  const db = writeTextFile(path.join(vaultPath, '.shinian', 'tenant.sqlite'), 'synthetic-only');
  const live = keyFilePath(id, keyStoreDir);
  const envelope = await createRecoveryEnvelope(id, key, passphrase);
  const file = writeTextFile(path.join(home, '恢复密钥.json'), JSON.stringify(envelope));
  const request: StartupRecoveryRequest = {
    vaultPath, keyStoreDir, chooseFile: async () => file,
    prompt: async () => passphrase, canWrite: () => true,
  };
  return { home, key, id, file, live, request, vaultJson, metadata, db, envelope, vaultPath, keyStoreDir };
}

test('启动失败只在打开既有库且本机密钥不可用时提供导入。取消回到选择框，成功才重试', async () => {
  for (const code of ['vault_key_missing', 'vault_key_corrupt', 'vault_key_unavailable']) {
    assert.equal(canRecoverStartupKey('open', code), true);
    assert.equal(canRecoverStartupKey('create', code), false);
  }
  for (const code of ['vault_locked', 'vault_fingerprint_mismatch', 'vault_path_unsafe', null]) {
    assert.equal(canRecoverStartupKey('open', code), false);
  }
  for (const success of [false, true]) {
    let calls = 0;
    const action = await promptStartupFailure({
      canRetry: false, canReselect: true, choose: async () => assert.fail(),
      ask: async (buttons, cancelId) => {
        assert.deepEqual(buttons, ['导入恢复密钥', '重新选择工作空间', '退出']);
        assert.equal(cancelId, 2);
        return calls++ === 0 ? 0 : cancelId;
      },
      recover: async () => success,
    });
    assert.deepEqual(action, { kind: success ? 'retry' : 'exit' });
    assert.equal(calls, success ? 1 : 2);
  }
});

for (const state of ['missing', 'corrupt', 'other-account'] as const) {
  test('换机恢复 ' + state + '，主密钥读回一致，保留原密文，不修改工作空间', async () => {
    const { key, id, live, request, vaultJson, metadata, db, vaultPath, keyStoreDir } = await fixture();
    if (state === 'corrupt') fs.writeFileSync(live, 'invalid-envelope');
    if (state === 'other-account') {
      setSafeStorage({ ...storage, encryptString: () => Buffer.from('old-account') });
      await saveVaultMasterKey(id, keyStoreDir, key);
      setSafeStorage(storage);
    }
    const original = fs.existsSync(live) ? fs.readFileSync(live) : null;
    await assert.rejects(openVault(vaultPath, { keyStoreDir }),
      { code: state === 'missing' ? 'vault_key_missing' : 'vault_key_corrupt' });
    assert.equal(await recoverStartupKey(request), true);
    const info = await openVault(vaultPath, { keyStoreDir });
    assert.equal(info.vaultId, id);
    assert.deepEqual(await loadVaultMasterKey(id, keyStoreDir), key);
    assert.equal(fs.readFileSync(vaultJson, 'utf8'), JSON.stringify(metadata));
    assert.equal(fs.readFileSync(db, 'utf8'), 'synthetic-only');
    assert.equal(fs.existsSync(path.join(path.dirname(keyStoreDir), 'app-config.json')), false);
    const rest = fs.readdirSync(keyStoreDir).filter(name => name !== path.basename(live));
    assert.equal(rest.length, original === null ? 0 : 1);
    if (original) {
      assert.match(rest[0], /before-recovery-/);
      assert.deepEqual(fs.readFileSync(path.join(keyStoreDir, rest[0])), original);
    }
  });
}

test('取消、错误口令、错误工作空间或指纹、损坏的信封均不覆盖本机原件', async () => {
  const { live, file, request, keyStoreDir, envelope } = await fixture();
  fs.writeFileSync(live, 'prior');
  assert.equal(await recoverStartupKey({ ...request, chooseFile: async () => null }), false);
  assert.equal(await recoverStartupKey({ ...request, prompt: async () => null }), false);
  assert.equal(await recoverStartupKey({ ...request, canWrite: () => false }), false);
  await assert.rejects(recoverStartupKey({ ...request, prompt: async () => passphrase + 'x' }), /口令错误/);
  let asked = false;
  const prompt = async () => { asked = true; return passphrase; };
  for (const [text, expected] of [
    [JSON.stringify({ ...envelope, vaultId: randomUUID() }), /另一个工作空间/],
    [JSON.stringify({ ...envelope, masterKeyFingerprint: 'mk1:' + 'f'.repeat(64) }), /指纹/],
    ['x'.repeat(65_537), /64 KB/], ['{', /JSON/],
  ] as const) {
    fs.writeFileSync(file, text);
    await assert.rejects(recoverStartupKey({ ...request, prompt }), expected);
    assert.equal(asked, false);
  }
  assert.equal(fs.readFileSync(live, 'utf8'), 'prior');
  assert.deepEqual(fs.readdirSync(keyStoreDir), [path.basename(live)]);
});

test('密钥可解开但与工作空间不匹配，必须保留并停止，禁止覆盖另一把有效密钥', async () => {
  const { request, id, keyStoreDir, live } = await fixture();
  await saveVaultMasterKey(id, keyStoreDir, randomBytes(32));
  const before = fs.readFileSync(live);
  await assert.rejects(recoverStartupKey({ ...request, chooseFile: async () => assert.fail() }), /现有密钥/);
  assert.deepEqual(fs.readFileSync(live), before);
});

test('导入期间工作空间或本机密钥发生变化、系统无法读回时拒绝提交，清理临时目录', async () => {
  const { live, vaultJson, metadata, request, keyStoreDir } = await fixture();
  await assert.rejects(recoverStartupKey({ ...request, prompt: async () => {
    fs.writeFileSync(vaultJson, JSON.stringify({ ...metadata, vaultId: randomUUID() }));
    return passphrase;
  } }), /另一个工作空间/);
  assert.equal(fs.existsSync(live), false);
  fs.writeFileSync(vaultJson, JSON.stringify(metadata));
  await assert.rejects(recoverStartupKey({ ...request, prompt: async () => {
    fs.writeFileSync(live, 'external');
    return passphrase;
  } }), /发生了变化/);
  setSafeStorage({ ...storage, decryptString: () => { throw new Error('mock failure'); } });
  await assert.rejects(recoverStartupKey(request), { code: 'vault_key_corrupt' });
  assert.equal(fs.readFileSync(live, 'utf8'), 'external');
  assert.deepEqual(fs.readdirSync(keyStoreDir), [path.basename(live)]);
});

test('打开恢复文件时被替换或变大必须停止，不能按新文件的长度继续读取', async (t) => {
  const { file } = await fixture();
  const open = fs.openSync;
  const saved = file + '.saved';
  const initial = fs.readFileSync(file);
  let growth = false;
  t.mock.method(fs, 'openSync', (name: fs.PathLike, flags: string | number, mode?: fs.Mode | null) => {
    if (name === file && (flags === 'r' || typeof flags === 'number')) {
      if (growth) fs.appendFileSync(file, Buffer.alloc(65537));
      else {
        fs.renameSync(file, saved);
        fs.writeFileSync(file, initial);
      }
    }
    return open(name, flags, mode);
  });
  assert.throws(() => readRecoveryFile(file), /文件已变化/);
  growth = true;
  assert.throws(() => readRecoveryFile(file), /64 KB/);
  assert.deepEqual(fs.readFileSync(saved), initial);
});

test('恢复文件不能穿越目录联接，拒绝在工作空间内部托管密钥', async () => {
  const { request, home, file, vaultPath } = await fixture();
  const alias = path.join(makeTempRoot(), 'link');
  fs.symlinkSync(home, alias, 'junction');
  try {
    assert.throws(() => readRecoveryFile(path.join(alias, path.basename(file))), { code: 'vault_path_unsafe' });
  } finally { fs.unlinkSync(alias); }
  const unsafe = path.join(vaultPath, 'keys');
  await assert.rejects(recoverStartupKey({ ...request, keyStoreDir: unsafe }), { code: 'vault_path_unsafe' });
  assert.equal(fs.existsSync(unsafe), false);
});

test('标题栏关闭恢复口令窗口是取消，渲染帧先释放也不应报告导入错误或写入密钥', async (t) => {
  const { file, vaultPath, keyStoreDir, live } = await fixture();
  let mode: 'loading' | 'input' | 'failure' = 'loading';
  const notices: string[] = [];
  const channel = {
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {},
    webRequest: { onBeforeRequest() {} },
  };
  class Prompt extends EventEmitter {
    disposed = false;
    pending = Promise.withResolvers<string>();
    webContents = Object.assign(new EventEmitter(), {
      setWindowOpenHandler() {},
      executeJavaScriptInIsolatedWorld: () => this.pending.promise,
    });
    setMenu() {}
    isDestroyed() { return this.disposed; }
    destroy() { this.disposed = true; this.emit('closed'); }
    async loadURL() {
      if (mode === 'loading') {
        this.emit('close');
        throw new Error('frame disposed before load');
      }
    }
    show() {
      queueMicrotask(() => {
        if (mode === 'input') this.emit('close');
        this.pending.reject(new Error('frame disposed before closed'));
      });
    }
  }
  t.mock.module('electron', { namedExports: {
    BrowserWindow: Prompt,
    session: { fromPartition: () => channel },
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [file] }),
      showMessageBox: async ({ message }: { message: string }) => { notices.push(message); },
    },
  } });
  const { offerStartupRecovery, hasRecoveryPrompt } = await import('../../desktop/window/recoveryPrompt.js');
  for (mode of ['loading', 'input', 'failure'] as const) {
    assert.equal(await offerStartupRecovery(vaultPath, keyStoreDir, () => true), false);
    assert.equal(hasRecoveryPrompt(), false);
    assert.equal(fs.existsSync(live), false);
    assert.deepEqual(notices, mode === 'failure' ? ['未能导入恢复密钥'] : []);
  }
});

test('禁止的继承环境变量必须先于路径、配置和工作空间初始化被拒绝', () => {
  const source = fs.readFileSync('desktop/main.ts', 'utf8');
  const entry = source.slice(source.indexOf('function main(): void {'));
  assert.ok(entry.indexOf('assertNoInheritedProductionEnv();') > 0);
  for (const action of ['initRuntimePathsBeforeSingleInstanceLock();', 'app.requestSingleInstanceLock()', '.then(bootstrap)']) {
    assert.ok(entry.indexOf('assertNoInheritedProductionEnv();') < entry.indexOf(action));
  }
});
