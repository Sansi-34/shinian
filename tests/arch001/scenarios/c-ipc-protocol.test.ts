/**
 * SHINIAN-ARCH-001C · IPC 协议规范化验证（requirement 四）。
 *
 * 覆盖：
 *  - 协议版本常量存在且为整数；
 *  - 旧 preload（未声明版本）只能通过只读通道，写通道必须显式声明；
 *  - 版本越界/畸形必须明确拒绝（不得放行后返回畸形数据）；
 *  - preload 桥仍然是**具名通道白名单**，不存在通用 ipcRenderer.invoke 透传；
 *  - 沙箱与来源校验仍然开启（contextIsolation / sandbox / 来源白名单）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ipc = await import('../../../desktop/ipc/protocolVersion.ts');

const REPO_ROOT = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

test('C19 协议版本常量必须是正整数（供 preload 与主进程共读）', () => {
  assert.equal(Number.isInteger(ipc.IPC_PROTOCOL_VERSION), true);
  assert.ok(ipc.IPC_PROTOCOL_VERSION >= 1);
  assert.equal(ipc.IPC_PROTOCOL_MIN_ACCEPTED, 0);
});

test('C20 版本一致放行；旧 preload 只读通道放行，写通道拒绝', () => {
  const exact = ipc.checkIpcProtocolVersion({ actual: ipc.IPC_PROTOCOL_VERSION, requiresProtocolVersion: true });
  assert.equal(exact.ok, true);

  const legacyRead = ipc.checkIpcProtocolVersion({ actual: undefined, requiresProtocolVersion: false });
  assert.equal(legacyRead.ok, true, '旧 preload 的只读调用必须继续可用（不破坏既有客户端）');

  const legacyWrite = ipc.checkIpcProtocolVersion({ actual: undefined, requiresProtocolVersion: true });
  assert.equal(legacyWrite.ok, false, '旧 preload 不得执行写操作');
  assert.equal(legacyWrite.code, 'ipc_protocol_missing');
});

test('C21 版本越界或畸形必须明确拒绝，并给出可执行指引', () => {
  const tooNew = ipc.checkIpcProtocolVersion({ actual: ipc.IPC_PROTOCOL_VERSION + 1, requiresProtocolVersion: false });
  assert.equal(tooNew.ok, false);
  assert.equal(tooNew.code, 'ipc_protocol_mismatch');
  assert.match(tooNew.detail, /重新启动|重新安装/);

  const negative = ipc.checkIpcProtocolVersion({ actual: -1, requiresProtocolVersion: false });
  assert.equal(negative.ok, false);

  const nan = ipc.checkIpcProtocolVersion({ actual: Number.NaN, requiresProtocolVersion: false });
  assert.equal(nan.ok, false);

  const fractional = ipc.checkIpcProtocolVersion({ actual: 1.5, requiresProtocolVersion: false });
  assert.equal(fractional.ok, false);
});

test('C22 preload 桥必须是具名白名单，不得暴露通用 IPC 调用能力', () => {
  const preloadSrc = fs.readFileSync(path.join(REPO_ROOT, 'desktop/preload.cts'), 'utf8');
  // 必须存在具名桥
  assert.match(preloadSrc, /contextBridge\.exposeInMainWorld/);
  // 不得把 ipcRenderer 本体暴露出去
  assert.equal(
    /exposeInMainWorld\([^)]*,\s*ipcRenderer\s*\)/.test(preloadSrc),
    false,
    '绝不能把 ipcRenderer 整个暴露给渲染进程',
  );
  // 不得提供任意 channel 的透传封装
  assert.equal(
    /invoke:\s*\(\s*channel\s*[,)]/.test(preloadSrc),
    false,
    '不得提供 invoke(channel, ...) 这类通用透传',
  );
  // 不得暴露 sendSync / postMessage 到主进程的通用口
  assert.equal(/exposeInMainWorld\([^)]*ipcRenderer\.sendSync/.test(preloadSrc), false);
});

test('C23 Electron 沙箱与上下文隔离不得被关闭', () => {
  const raw = fs.readFileSync(path.join(REPO_ROOT, 'desktop/main.ts'), 'utf8');
  // 只看**代码行**：文件头注释里本来就写着「不使用 nodeIntegration: true」这类说明文字，
  // 直接对全文做正则会被注释误伤。
  const mainSrc = raw
    .split('\n')
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed.startsWith('*') && !trimmed.startsWith('//') && !trimmed.startsWith('/*');
    })
    .join('\n');
  assert.equal(
    /sandbox:\s*false/.test(mainSrc),
    false,
    'webPreferences.sandbox 不得被设为 false',
  );
  assert.equal(
    /contextIsolation:\s*false/.test(mainSrc),
    false,
    'webPreferences.contextIsolation 不得被设为 false',
  );
  assert.equal(
    /nodeIntegration:\s*true/.test(mainSrc),
    false,
    '不得开启 nodeIntegration',
  );
  // 并且必须**显式**开启这三项（不能只是"没写错"）
  assert.match(mainSrc, /contextIsolation:\s*true/, '必须显式开启 contextIsolation');
  assert.match(mainSrc, /sandbox:\s*true/, '必须显式开启 sandbox');
  assert.match(mainSrc, /nodeIntegration:\s*false/, '必须显式关闭 nodeIntegration');
  // 来源校验仍在使用
  assert.match(raw, /isTrustedWebContents/);
  assert.match(raw, /getVaultGeneration/);
});

test('C24 应用级单实例锁与 Vault 级排他锁都必须保留', () => {
  const mainSrc = fs.readFileSync(path.join(REPO_ROOT, 'desktop/main.ts'), 'utf8');
  assert.match(mainSrc, /requestSingleInstanceLock/, '必须保留应用级单实例锁');
  const vaultSrc = fs.readFileSync(path.join(REPO_ROOT, 'desktop/vaultManager.ts'), 'utf8');
  assert.match(vaultSrc, /acquireVaultLock/, '必须保留 Vault 级排他锁');
  assert.match(vaultSrc, /lockOwnerId/, '锁必须有不可预测的所有者标识');
  // 失锁必须上报（本轮新增的通道）
  assert.match(vaultSrc, /onOwnershipLost/, '失锁必须能向上通报');
});

test('C25 失锁后绝不删除他人锁（只停心跳 + 通报），源级断言', () => {
  const vaultSrc = fs.readFileSync(path.join(REPO_ROOT, 'desktop/vaultManager.ts'), 'utf8');
  // 取失锁通报那一段，确认其中没有 unlink/delete 锁文件的动作
  const idx = vaultSrc.indexOf('const notifyOwnershipLost');
  assert.ok(idx > 0, '必须存在 notifyOwnershipLost');
  const window = vaultSrc.slice(idx, idx + 900);
  assert.equal(
    /unlink|rmSync|rm\(/.test(window),
    false,
    '失锁通报路径中不得包含任何删除文件操作',
  );
});
