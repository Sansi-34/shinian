import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  approvedTempAnchorPaths, assertSourceCopyClean, createPureSourceCopy, resolveRepoNodeModulesDir, stopChildTree,
} from '../../scripts/lib/isolatedWeb.mjs';
import { createServerProcessGroup } from '../../scripts/lib/isolatedWebProcess.mjs';
import { TestIsolationError, normalizeForCompare } from '../../scripts/lib/testIsolation.mjs';
import { createMockChild, createSyntheticRepo, withTempSandbox } from './isolatedWebTestHelpers.mjs';

function directory(parent, name) {
  const dir = path.join(parent, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('独立的服务进程组先协商退出，再按需强制终止，绝不向 PID 1 发组信号', async () => {
  const child = createMockChild(99001, { exitOnKill: false, exitOnForceKill: false });
  const signals = [];
  const send = (pid, signal) => {
    signals.push([pid, signal]);
    if (signal === 'SIGKILL') child.markExited(null, 'SIGKILL');
    if (signal === 0 && !child.alive) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  };
  assert.equal(createServerProcessGroup(createMockChild(1), send), null);
  const group = createServerProcessGroup(child, send);
  const result = await stopChildTree(child, {
    processGroup: group, env: {}, isPidAliveFn: () => child.alive, gracefulTimeoutMs: 10,
    killTreeFn: (pid, opts) => {
      assert.equal(pid, child.pid);
      assert.equal(opts.processGroup, group);
      opts.processGroup.signal('SIGKILL');
    },
  });
  assert.equal(result.stopped, true);
  assert.deepEqual(signals.filter(([, signal]) => signal), [[-99001, 'SIGTERM'], [-99001, 'SIGKILL']]);
  assert.deepEqual(child.killCalls, []);
});

test('组长已退出但仍有子进程或无法确定时只探测，不清理也不再发送终止信号', async () => {
  const child = createMockChild(99002);
  const signals = [];
  let probeError;
  const group = createServerProcessGroup(child, (pid, signal) => {
    signals.push([pid, signal]);
    if (probeError) throw Object.assign(new Error('probe'), { code: probeError });
  });
  const opts = { processGroup: group, verifyTimeoutMs: 0, isPidAliveFn: () => false };
  child.markExited();
  for (const code of [undefined, 'EPERM', 'EINVAL']) {
    probeError = code;
    await assert.rejects(stopChildTree(child, opts), { code: 'CHILD_STOP_FAILED', groupAlive: true });
    group.signal('SIGKILL');
  }
  probeError = 'ESRCH';
  assert.equal((await stopChildTree(child, opts)).alreadyExited, true);
  assert.ok(signals.length > 0 && signals.every(([pid, signal]) => pid === -99002 && signal === 0));
  assert.deepEqual(child.killCalls, []);
});

test('外部浏览器句柄不会继承服务进程组，即使 PID 数值相同', async () => {
  const child = createMockChild(99003);
  let calls = 0;
  const group = createServerProcessGroup(createMockChild(child.pid), () => { calls += 1; });
  await stopChildTree(child, { processGroup: group, isPidAliveFn: () => false });
  assert.deepEqual(child.killCalls, ['SIGTERM']);
  assert.equal(calls, 0);
});

function withLink(target, link, fn) {
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  try { fn(); } finally { fs.unlinkSync(link); }
}

test('纯源码副本必须从空目录开始，不覆盖已有文件，不向源码树内部复制', () =>
  withTempSandbox('shinian-empty-copy-', (root) => {
    const repo = createSyntheticRepo(root);
    const dest = directory(root, 'existing');
    const sentinel = path.join(dest, 'package.json');
    fs.writeFileSync(sentinel, 'leave this alone');
    assert.throws(() => createPureSourceCopy(repo, dest), TestIsolationError);
    assert.deepEqual(fs.readdirSync(dest), ['package.json']);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'leave this alone');
    const nested = directory(repo, 'copy');
    assert.throws(() => createPureSourceCopy(repo, nested), TestIsolationError);
    assert.deepEqual(fs.readdirSync(nested), []);
  }));

test('验证源码时不放行预置的依赖目录、联接或越界的必需文件', () =>
  withTempSandbox('shinian-copy-anchors-', (root) => {
    const repo = createSyntheticRepo(root);
    const dest = directory(root, 'clean');
    createPureSourceCopy(repo, dest);
    assert.throws(() => assertSourceCopyClean(dest, ['../synthetic-repo/package.json']), TestIsolationError);
    for (const anchor of ['/package.json', '\\package.json', ' package.json', 'package.json/']) {
      assert.throws(() => assertSourceCopyClean(dest, [anchor]), TestIsolationError, anchor);
    }
    const link = path.join(dest, 'node_modules');
    withLink(path.join(repo, 'node_modules'), link, () => {
      assert.throws(() => assertSourceCopyClean(dest), TestIsolationError);
    });
    directory(dest, 'node_modules');
    assert.throws(() => assertSourceCopyClean(dest), TestIsolationError);
  }));

test('仓库和显式依赖路径不能通过联接跳到别处，即使目标名也是 node_modules', () =>
  withTempSandbox('shinian-module-root-', (root) => {
    const repo = directory(root, 'repo');
    const target = directory(root, 'other/node_modules');
    const link = path.join(repo, 'node_modules');
    withLink(target, link, () => {
      assert.throws(() => resolveRepoNodeModulesDir(repo), TestIsolationError);
      assert.throws(() => resolveRepoNodeModulesDir(repo, { nodeModulesDir: link }), TestIsolationError);
    });
    const parent = path.join(root, 'linked-parent');
    withLink(path.dirname(target), parent, () => {
      assert.throws(() => resolveRepoNodeModulesDir(repo, { nodeModulesDir: path.join(parent, 'node_modules') }), TestIsolationError);
    });
    assert.equal(resolveRepoNodeModulesDir(repo, { nodeModulesDir: target }).targetPath, target);
  }));

test('显式依赖目录不能覆盖仓库默认数据、备份或工作树根本身', () =>
  withTempSandbox('shinian-protected-deps-', (root) => {
    const repo = directory(root, 'node_modules/subtree');
    for (const target of [directory(repo, 'db/node_modules'), directory(repo, 'backups/node_modules'), path.dirname(repo)]) {
      assert.throws(() => resolveRepoNodeModulesDir(repo, { nodeModulesDir: target }), TestIsolationError);
    }
  }));

test('仅在 Git 主副工作树能双向对应时解析主目录依赖，支持相对 gitdir', () =>
  withTempSandbox('shinian-worktrees-', (root) => {
    const repo = directory(root, 'feature');
    const target = directory(root, 'main/node_modules');
    const gitdir = directory(root, 'main/.git/worktrees/feature');
    const dot = path.join(repo, '.git');
    const back = path.join(gitdir, 'gitdir');
    fs.writeFileSync(dot, 'gitdir: ' + path.relative(repo, gitdir) + '\n');
    fs.writeFileSync(path.join(gitdir, 'commondir'), '../..\n');
    fs.writeFileSync(back, path.relative(gitdir, dot) + '\n');
    assert.deepEqual(resolveRepoNodeModulesDir(repo), { targetPath: target, sourceKind: 'git-worktree-main' });
    fs.writeFileSync(back, path.join(root, 'foreign', '.git') + '\n');
    assert.throws(() => resolveRepoNodeModulesDir(repo), TestIsolationError);
  }));

test('临时目录批准范围来自宿主账户，传入的子进程身份不能改变范围', () =>
  withTempSandbox('shinian-temp-source-', (root) => {
    const actual = approvedTempAnchorPaths().map(normalizeForCompare);
    const custom = { USERPROFILE: root, LOCALAPPDATA: root, SYSTEMDRIVE: root };
    directory(root, 'Temp');
    directory(root, 'AppData/Local/Temp');
    assert.deepEqual(approvedTempAnchorPaths(custom).map(normalizeForCompare), actual);
    assert.ok(!actual.includes(normalizeForCompare(path.join(root, 'Temp'))));
  }));
