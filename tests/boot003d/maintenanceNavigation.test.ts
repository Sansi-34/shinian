/** 停机备份与恢复后的窗口导航，纯逻辑，不访问用户工作空间。 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMaintenanceReload, maintenanceDestination } from '../../desktop/recovery/maintenanceNavigation.ts';

test('B30 停机结束只沿用原本机核心的页面和参数，导航目标必须是新核心', () => {
  const route = '/settings?section=backup&view=all#history';
  assert.equal(maintenanceDestination('http://127.0.0.1:51870' + route, 51870, 58901), 'http://127.0.0.1:58901' + route);
  for (const url of ['about:blank', 'invalid', 'https://example.com/settings', 'http://127.0.0.1:51871/settings',
    'http://untrusted@127.0.0.1:51870/private', 'file:///test', 'blob:http://127.0.0.1:51870/not-a-page']) {
    assert.equal(maintenanceDestination(url, 51870, 58901), 'http://127.0.0.1:58901/');
  }
  const unusual = maintenanceDestination('http://127.0.0.1:51870//elsewhere.invalid/test', 51870, 58901);
  assert.equal(new URL(unusual).origin, 'http://127.0.0.1:58901');
});

test('B31 同一轮维护重复调度只导航一次，加载完毕才向新页面宣布就绪', async () => {
  const calls: string[] = [];
  const go = createMaintenanceReload({
    target: '/settings?section=backup',
    isCurrent: () => true,
    load: async url => { calls.push(url); await Promise.resolve(); calls.push('loaded'); },
    onReady: () => calls.push('ready'),
    onFailure: () => calls.push('failed'),
  });
  await Promise.all([go(), go()]);
  await go();
  assert.deepEqual(calls, ['/settings?section=backup', 'loaded', 'ready']);
});

test('B32 连续维护时上一轮定时任务过期，不能跳回已经停止的本机端口', async () => {
  const calls: string[] = [];
  let current = 1;
  const plan = (id: number) => createMaintenanceReload({
    target: String(id),
    isCurrent: () => current === id,
    load: async url => { calls.push(url); },
    onReady: () => calls.push('ready-' + id),
    onFailure: () => calls.push('error-' + id),
  });
  const first = plan(current);
  const second = plan(++current);
  await first();
  await second();
  assert.deepEqual(calls, ['2', 'ready-2']);
});

test('B33 加载期间切换、退出或失锁时，不把上个工作空间的就绪或失败发给新页面', async () => {
  for (const rejected of [false, true]) {
    let current = true;
    const calls: string[] = [];
    const go = createMaintenanceReload({
      target: '/settings',
      isCurrent: () => current,
      load: async () => {
        calls.push('load');
        current = false;
        if (rejected) throw new Error('旧页面结束');
      },
      onReady: () => calls.push('ready'),
      onFailure: () => calls.push('failed'),
    });
    await go();
    assert.deepEqual(calls, ['load']);
  }
});

test('B34 新页面实际加载失败时不发就绪通知，错误只上报一次', async () => {
  const fault = new Error('页面加载失败');
  const calls: unknown[] = [];
  const go = createMaintenanceReload({
    target: '/settings', isCurrent: () => true,
    load: async () => { throw fault; },
    onReady: () => calls.push('ready'), onFailure: e => calls.push(e),
  });
  await go();
  await go();
  assert.deepEqual(calls, [fault]);
});
