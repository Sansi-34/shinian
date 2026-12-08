/**
 * DESKTOP-BOOT-003D · A 项纯逻辑单元测试 —— CoreRunner（初始化/停单单飞、旧实例消息隔离、
 * 停机回执不可覆盖、主密钥副本独立性、单写入者）。
 *
 * 做法：用 `node:test` 的模块 Mock 把 `electron` 的 `utilityProcess.fork` 换成**内存假子进程**，
 * 真实执行 `desktop/coreRunner.ts` 的握手 / 停机 / 回执 / 身份核验逻辑。
 * 边界：**不启动 Electron、不 fork 任何真实进程、不打开任何数据库、不访问网络**。
 *
 * 运行方式（必须带模块 Mock 开关，`npm run test:boot003d` 已内置）：
 *   node --import tsx --experimental-test-module-mocks --test tests/boot003d/*.test.ts
 */
import { after, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { cleanupTempRoots, makeTempRoot, writeTextFile } from './helpers.ts';

/* ==========================================================================
 * 假子进程（只模拟 UtilityProcess 的最小接口）
 * ========================================================================== */

interface FakeMessage {
  readonly type?: string;
  readonly payload?: Record<string, unknown>;
}

interface FakeChild {
  readonly pid: number;
  readonly sent: FakeMessage[];
  killed: boolean;
  on(event: string, listener: (arg?: unknown) => void): void;
  emit(event: string, arg?: unknown): void;
  postMessage(message: FakeMessage): void;
  kill(): void;
  /** 收到 shutdown 后的行为由各用例注入（用于模拟优雅退出 / 僵尸）。 */
  onShutdown: (() => void) | null;
}

const forkedChildren: FakeChild[] = [];
let nextPid = 5000;

/** 被 Mock 的 `electron.utilityProcess`。 */
const fakeUtilityProcess = {
  fork(entryPath: string, args: readonly string[], options: Record<string, unknown>): FakeChild {
    const listeners = new Map<string, Array<(arg?: unknown) => void>>();
    const child: FakeChild = {
      pid: (nextPid += 1),
      sent: [],
      killed: false,
      onShutdown: null,
      on(event, listener) {
        const bucket = listeners.get(event) ?? [];
        bucket.push(listener);
        listeners.set(event, bucket);
      },
      emit(event, arg) {
        for (const listener of [...(listeners.get(event) ?? [])]) listener(arg);
      },
      postMessage(message) {
        child.sent.push(message);
        if (message.type === 'shinian:core:shutdown' && child.onShutdown !== null) child.onShutdown();
      },
      kill() {
        child.killed = true;
      },
    };
    assert.equal(typeof entryPath, 'string');
    assert.deepEqual(args, []);
    assert.ok(options !== null && typeof options === 'object');
    forkedChildren.push(child);
    return child;
  },
};

// 必须在 import coreRunner 之前替换 `electron`：coreRunner 在模块加载期就会取 `utilityProcess`。
mock.module('electron', { namedExports: { utilityProcess: fakeUtilityProcess } });

const { forkCore } = await import('../../desktop/coreRunner.ts');
const { computeFingerprint, generateMasterKey } = await import('../../desktop/keyStore.ts');

/* ==========================================================================
 * 用例脚手架
 * ========================================================================== */

const tempRoot = makeTempRoot();
/** 入口路径故意放在**带中文与空格**的目录里（顺带覆盖非 ASCII 路径下的存在性检查）。 */
const entryPath = writeTextFile(path.join(tempRoot, '构建 产物 dir', 'desktopCoreEntry.js'), '// fake core entry\n');

after(() => {
  cleanupTempRoots();
});

interface RunnerFixture {
  readonly handle: Awaited<ReturnType<typeof forkCore>>;
  readonly child: FakeChild;
  readonly masterKey: Buffer;
  readonly instanceId: string;
  readonly initMessages: FakeMessage[];
}

function makeRunner(overrides: {
  readonly masterKey?: Buffer;
  readonly canSendInit?: () => boolean;
  readonly onOwnershipLost?: (detail: string) => void;
  readonly onReady?: (ready: { port: number; instanceId: string }) => void;
} = {}): RunnerFixture {
  const masterKey = overrides.masterKey ?? generateMasterKey();
  const instanceId = `inst-${Math.random().toString(16).slice(2, 10)}`;
  const handle = forkCore({
    coreEntryPath: entryPath,
    runtimeConfig: {
      runtimeMode: 'desktop',
      host: '127.0.0.1',
      port: 0,
      clientDir: null,
      offlineOnly: true,
      instanceId,
      desktopToken: 'token-for-unit-test',
      database: {
        controlDbPath: path.join(tempRoot, 'vault', '.shinian', 'control.sqlite'),
        tenantDbPath: path.join(tempRoot, 'vault', '.shinian', 'tenant.sqlite'),
        resourceDir: path.join(tempRoot, 'resources'),
        backupDir: path.join(tempRoot, 'backups'),
        migrationsDir: path.join(tempRoot, 'drizzle', 'migrations'),
        controlMigrationsDir: path.join(tempRoot, 'drizzle', 'control-migrations'),
      },
    },
    masterKey,
    masterKeyFingerprint: computeFingerprint(masterKey),
    readyTimeoutMs: 500,
    canSendInit: overrides.canSendInit ?? (() => true),
    ...(overrides.onOwnershipLost === undefined ? {} : { onOwnershipLost: overrides.onOwnershipLost }),
    ...(overrides.onReady === undefined ? {} : { onReady: overrides.onReady }),
    logger: () => {},
  });
  const child = forkedChildren[forkedChildren.length - 1];
  assert.ok(child !== undefined, '应当已 fork 出一个假子进程');
  return { handle, child, masterKey, instanceId, initMessages: child.sent };
}

/** 断言 Promise 以指定错误码拒绝。 */
async function expectReject(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (error: unknown) {
    const actual = (error as { code?: unknown }).code;
    assert.equal(actual, code, `期望拒绝码 ${code}，实际 ${String(actual)}`);
    return;
  }
  assert.fail(`期望拒绝（${code}），但 Promise 成功完成`);
}

/* ==========================================================================
 * T03 初始化单飞 / T05 密钥副本与指纹（同一条 init 消息上同时验证）
 * ========================================================================== */

test('T03-7 初始化：spawn 后只下发一份 init，且身份/协议/密钥指纹逐字正确（正向）', async () => {
  const fixture = makeRunner();
  fixture.child.emit('spawn');

  const initMessages = fixture.initMessages.filter((m) => m.type === 'shinian:core:init');
  assert.equal(initMessages.length, 1, 'spawn 之后只能下发一份 init');

  const payload = initMessages[0]?.payload as Record<string, unknown>;
  assert.equal((initMessages[0] as { protocolVersion?: unknown }).protocolVersion, 2);
  assert.equal(payload.instanceId, fixture.instanceId);

  const startIdentity = payload.startIdentity as Record<string, unknown>;
  assert.equal(startIdentity.coreStartId, fixture.handle.coreStartId);
  assert.equal(startIdentity.instanceId, fixture.instanceId);
  assert.equal(startIdentity.vaultId, '');

  const keyMaterial = payload.keyMaterial as Record<string, unknown>;
  // 实际指纹校验：init 里携带的指纹必须正好等于 init 里那把密钥的指纹。
  const sentKey = Buffer.from(String(keyMaterial.masterKeyBase64), 'base64');
  assert.deepEqual(sentKey, fixture.masterKey);
  assert.equal(keyMaterial.fingerprint, computeFingerprint(sentKey));
  assert.match(String(keyMaterial.fingerprint), /^mk1:[0-9a-f]{64}$/);

  // 收尾：让停机走简化路径，避免留下挂起定时器。
  fixture.child.onShutdown = () => { fixture.child.emit('exit', 0); };
  fixture.child.emit('message', {
    type: 'shinian:core:ready',
    payload: { port: 43210, instanceId: fixture.instanceId, coreStartId: fixture.handle.coreStartId },
  });
  await fixture.handle.waitForReady();
  await fixture.handle.stop('test-cleanup');
});

test('T03-8 停机单飞：并发两次 stop() 只下发一份 shutdown，结论一致（正向）', async () => {
  const fixture = makeRunner();
  fixture.child.emit('spawn');
  fixture.child.emit('message', {
    type: 'shinian:core:ready',
    payload: { port: 43211, instanceId: fixture.instanceId, coreStartId: fixture.handle.coreStartId },
  });
  await fixture.handle.waitForReady();

  let shutdowns = 0;
  fixture.child.onShutdown = () => {
    shutdowns += 1;
    fixture.child.emit('exit', 0);
  };

  const [first, second] = await Promise.all([
    fixture.handle.stop('first'),
    fixture.handle.stop('second'),
  ]);

  assert.equal(shutdowns, 1, '单飞：并发的两次 stop() 只能下发一份 shutdown');
  assert.equal(first.confirmed, true);
  assert.equal(second.confirmed, true);
  assert.equal(first.layer, second.layer);
  assert.equal(first.attempt, second.attempt);
});

/* ==========================================================================
 * T06 旧实例消息隔离
 * ========================================================================== */

test('T06-1 旧实例 ready 隔离：coreStartId 不属于本次 fork 的 ready 必须被拒（反向）', async () => {
  const fixture = makeRunner();
  fixture.child.emit('spawn');
  const pending = fixture.handle.waitForReady();

  fixture.child.emit('message', {
    type: 'shinian:core:ready',
    payload: { port: 43212, instanceId: fixture.instanceId, coreStartId: 'old-instance-start-id' },
  });

  await expectReject(pending, 'core_ready_rejected');
  assert.equal(fixture.handle.state, 'crashed');
  assert.equal(fixture.handle.canStartWriter(), false);
  assert.equal(fixture.handle.port, null, '被拒的 ready 不得写回端口');
});

test('T06-2 旧实例 ready 隔离：instanceId 不匹配的 ready 必须被拒（反向）', async () => {
  const fixture = makeRunner();
  fixture.child.emit('spawn');
  const pending = fixture.handle.waitForReady();

  fixture.child.emit('message', {
    type: 'shinian:core:ready',
    payload: { port: 43213, instanceId: 'another-main-instance', coreStartId: fixture.handle.coreStartId },
  });

  await expectReject(pending, 'core_ready_rejected');
  assert.equal(fixture.handle.state, 'crashed');
  assert.equal(fixture.handle.instanceId, null);
});

test('T06-3 旧实例停机回执隔离：coreStartId 不匹配的回执被丢弃（反向）', async () => {
  const fixture = makeRunner();
  fixture.child.emit('spawn');

  // 旧实例的迟到回执：声称数据库已干净关闭，但身份不属于本次 fork。
  fixture.child.emit('message', {
    type: 'shinian:core:stopped',
    payload: { graceful: true, coreStartId: 'old-instance-start-id', dbClose: 'ok', walCheckpoint: 'ok' },
  });

  fixture.child.onShutdown = () => { fixture.child.emit('exit', 0); };
  const result = await fixture.handle.stop('isolation');

  assert.equal(result.receipt, null, '不属于本次 fork 的回执不得被采信');
  assert.equal(result.cleanShutdown, false, '没有可信回执时不得判为干净停机');
});

test('T06-4 身份核验正向：本实例 ready 通过，端口与实例标识如实记录', async () => {
  const fixture = makeRunner();
  fixture.child.emit('spawn');
  const pending = fixture.handle.waitForReady();
  fixture.child.emit('message', {
    type: 'shinian:core:ready',
    payload: { port: 43214, instanceId: fixture.instanceId, coreStartId: fixture.handle.coreStartId },
  });

  const ready = await pending;
  assert.equal(ready.port, 43214);
  assert.equal(ready.instanceId, fixture.instanceId);
  assert.equal(fixture.handle.port, 43214);
  assert.equal(fixture.handle.state, 'ready');

  fixture.child.onShutdown = () => { fixture.child.emit('exit', 0); };
  await fixture.handle.stop('test-cleanup');
});

/* ==========================================================================
 * T07 停机回执不可覆盖
 * ========================================================================== */

test('T07-1 停机回执：真实关闭结论不被后续"空实例"回执覆盖（反向）', async () => {
  const fixture = makeRunner();
  fixture.child.emit('spawn');
  fixture.child.emit('message', {
    type: 'shinian:core:ready',
    payload: { port: 43215, instanceId: fixture.instanceId, coreStartId: fixture.handle.coreStartId },
  });
  await fixture.handle.waitForReady();

  fixture.child.onShutdown = () => {
    // ① 先回真实关闭结论
    fixture.child.emit('message', {
      type: 'shinian:core:stopped',
      payload: { graceful: true, coreStartId: fixture.handle.coreStartId, dbClose: 'ok', walCheckpoint: 'ok' },
    });
    // ② 随后回一份空实例回执（旧实现会用它覆盖真实结论）
    fixture.child.emit('message', {
      type: 'shinian:core:stopped',
      payload: { graceful: true, coreStartId: fixture.handle.coreStartId, dbClose: 'not-initialized', walCheckpoint: 'not-initialized' },
    });
    fixture.child.emit('exit', 0);
  };

  const result = await fixture.handle.stop('receipt');
  assert.equal(result.receipt?.dbClose, 'ok', '空实例回执不得覆盖先前的 dbClose=ok');
  assert.equal(result.receipt?.walCheckpoint, 'ok');
  assert.equal(result.cleanShutdown, true);
  assert.equal(result.confirmed, true);
  assert.equal(result.evidence, 'exit-event');
});

test('T07-2 停机回执：只有进程退出但数据库关闭失败时不得判为干净停机（反向）', async () => {
  const fixture = makeRunner();
  fixture.child.emit('spawn');
  fixture.child.emit('message', {
    type: 'shinian:core:ready',
    payload: { port: 43216, instanceId: fixture.instanceId, coreStartId: fixture.handle.coreStartId },
  });
  await fixture.handle.waitForReady();

  fixture.child.onShutdown = () => {
    fixture.child.emit('message', {
      type: 'shinian:core:stopped',
      payload: { graceful: true, coreStartId: fixture.handle.coreStartId, dbClose: 'failed', walCheckpoint: 'failed' },
    });
    fixture.child.emit('exit', 0);
  };

  const result = await fixture.handle.stop('receipt-failed');
  assert.equal(result.confirmed, true, '进程退出本身仍是可信证据');
  assert.equal(result.receipt?.dbClose, 'failed');
  assert.equal(result.cleanShutdown, false, '数据库未确认关闭时不得显示为干净停机');
});

/* ==========================================================================
 * T05 主密钥副本独立性
 * ========================================================================== */

test('T05-3 密钥副本独立性：停机只清零 Runner 自己的副本，调用方 Buffer 保持可用（反向回归）', async () => {
  const masterKey = generateMasterKey();
  const original = Buffer.from(masterKey);
  const fixture = makeRunner({ masterKey });
  fixture.child.emit('spawn');
  fixture.child.emit('message', {
    type: 'shinian:core:ready',
    payload: { port: 43217, instanceId: fixture.instanceId, coreStartId: fixture.handle.coreStartId },
  });
  await fixture.handle.waitForReady();
  fixture.child.onShutdown = () => { fixture.child.emit('exit', 0); };
  await fixture.handle.stop('zero-key');

  // 旧实现在这里会把调用方（Vault 会话）的 Buffer 清零成 32 个 0。
  assert.deepEqual(masterKey, original, '停机不得清零调用方 Buffer');
  assert.notDeepEqual(masterKey, Buffer.alloc(32, 0));

  // 正向：同一把会话密钥仍可交给新的 Runner，且 init 里的密钥与指纹依然配对。
  const second = makeRunner({ masterKey });
  second.child.emit('spawn');
  const initPayload = second.initMessages.find((m) => m.type === 'shinian:core:init')?.payload as Record<string, unknown>;
  const keyMaterial = initPayload.keyMaterial as Record<string, unknown>;
  assert.deepEqual(Buffer.from(String(keyMaterial.masterKeyBase64), 'base64'), original);
  assert.equal(keyMaterial.fingerprint, computeFingerprint(original));
  second.child.onShutdown = () => { second.child.emit('exit', 0); };
  await second.handle.stop('test-cleanup');
});

/* ==========================================================================
 * T02 单 Core / T03 启动期异常
 * ========================================================================== */

test('T02-d 单 Core：forking / ready 期间 canStartWriter() 恒 false，确认停机后才为 true', async () => {
  const fixture = makeRunner();
  assert.equal(fixture.handle.canStartWriter(), false, 'forks 之后（forking）不得放行新的写入者');
  fixture.child.emit('spawn');
  fixture.child.emit('message', {
    type: 'shinian:core:ready',
    payload: { port: 43218, instanceId: fixture.instanceId, coreStartId: fixture.handle.coreStartId },
  });
  await fixture.handle.waitForReady();
  assert.equal(fixture.handle.canStartWriter(), false, 'ready 之后已有活跃写入者');

  fixture.child.onShutdown = () => { fixture.child.emit('exit', 0); };
  const result = await fixture.handle.stop('single-core');
  assert.equal(result.confirmed, true);
  assert.equal(fixture.handle.canStartWriter(), true, '确认停机后释放写入者名额');
});

test('T03-9 启动期异常退出：ready 之前 exit 必须失败并进入 error（反向）', async () => {
  const fixture = makeRunner();
  fixture.child.emit('spawn');
  const pending = fixture.handle.waitForReady();
  fixture.child.emit('exit', 1);

  await expectReject(pending, 'core_exited_before_ready');
  assert.equal(fixture.handle.state, 'crashed');
  assert.equal(fixture.handle.canStartWriter(), false);
  assert.equal(fixture.handle.getLifecycleSnapshot().lastError?.code, 'core_exited_before_ready');
});

test('T03-10 写授权前置：canSendInit() 为 false 时不得下发 init，并通知所有权丢失（反向）', async () => {
  let ownershipLostDetail: string | null = null;
  const fixture = makeRunner({
    canSendInit: () => false,
    onOwnershipLost: (detail: string) => { ownershipLostDetail = detail; },
  });
  fixture.child.emit('spawn');

  assert.equal(fixture.initMessages.filter((m) => m.type === 'shinian:core:init').length, 0);
  assert.equal(fixture.handle.ownershipValid, false);
  assert.ok(ownershipLostDetail !== null && ownershipLostDetail.length > 0);

  await expectReject(fixture.handle.waitForReady(), 'core_writer_conflict');
  assert.equal(fixture.handle.canStartWriter(), false);
});

test('T03-11 写授权前置（正向）：canSendInit() 为 true 时正常下发 init', async () => {
  const fixture = makeRunner({ canSendInit: () => true });
  fixture.child.emit('spawn');
  assert.equal(fixture.initMessages.filter((m) => m.type === 'shinian:core:init').length, 1);
  assert.equal(fixture.handle.ownershipValid, true);

  fixture.child.onShutdown = () => { fixture.child.emit('exit', 0); };
  await fixture.handle.stop('test-cleanup');
});

test('T02-f 入口缺失时 fail closed：不 fork 任何子进程（反向）', () => {
  const missing = path.join(tempRoot, '不存在的 入口', 'desktopCoreEntry.js');
  assert.equal(fs.existsSync(missing), false);
  const before = forkedChildren.length;
  assert.throws(
    () => forkCore({
      coreEntryPath: missing,
      runtimeConfig: {
        runtimeMode: 'desktop',
        host: '127.0.0.1',
        port: 0,
        clientDir: null,
        offlineOnly: true,
        instanceId: 'inst-missing-entry',
        desktopToken: 'token',
        database: {
          controlDbPath: path.join(tempRoot, 'vault', '.shinian', 'control.sqlite'),
          tenantDbPath: path.join(tempRoot, 'vault', '.shinian', 'tenant.sqlite'),
          resourceDir: path.join(tempRoot, 'resources'),
          backupDir: path.join(tempRoot, 'backups'),
          migrationsDir: path.join(tempRoot, 'drizzle', 'migrations'),
          controlMigrationsDir: path.join(tempRoot, 'drizzle', 'control-migrations'),
        },
      },
      masterKey: generateMasterKey(),
      masterKeyFingerprint: `mk1:${'0'.repeat(64)}`,
      logger: () => {},
    }),
    (error: unknown) => (error as { code?: string }).code === 'core_entry_missing',
  );
  assert.equal(forkedChildren.length, before, '入口缺失时不得调用 utilityProcess.fork');
});
