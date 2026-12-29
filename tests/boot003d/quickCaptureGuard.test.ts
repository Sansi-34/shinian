import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkQuickCaptureBeforeReload,
  confirmQuickCaptureQuit,
} from '../../desktop/window/quickCaptureGuard.ts';

const port = 61123;
const page = 'http://127.0.0.1:' + port + '/quick-capture';
const session = (result: unknown, route = page + '?floating=1') => {
  const actions: string[] = [];
  const win = {
    isVisible: () => true,
    isDestroyed: () => false,
    hide: () => actions.push('hide'),
    show: () => actions.push('show'),
    focus: () => actions.push('focus'),
    webContents: {
      getURL: () => route,
      async executeJavaScriptInIsolatedWorld(world: number, scripts: { code: string }[]) {
        actions.push('inspect');
        assert.equal(world, 1002);
        assert.equal(scripts.length, 1);
        assert.ok(scripts[0]);
        assert.match(scripts[0].code, /data-quick-capture-state/);
        assert.doesNotMatch(scripts[0].code, /\.value|innerText|textContent|localStorage|fetch/);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
  return { win, actions };
};

test('速记在空状态下允许停机，主页不执行草稿检查脚本', async () => {
  const popup = session('empty');
  const main = session('draft', 'http://127.0.0.1:' + port + '/');
  assert.equal(await checkQuickCaptureBeforeReload(popup.win, main.win, port), null);
  assert.deepEqual(popup.actions, ['hide', 'inspect']);
  assert.deepEqual(main.actions, []);
  assert.equal(await checkQuickCaptureBeforeReload(null, null, port), null);
});

test('主窗口速记在编辑或保存中阻止重载，不隐藏主窗口', async () => {
  for (const [state, expected] of [['draft', '未保存'], ['saving', '正在保存']] as const) {
    const main = session(state, page);
    const error = await checkQuickCaptureBeforeReload(null, main.win, port);
    assert.ok(error?.includes(expected));
    assert.deepEqual(main.actions, ['inspect', 'show', 'focus']);
  }
});

test('只检查当前本机核心的速记，错误端口或不同页面不执行读取', async () => {
  for (const url of [page.replace(String(port), '61124'), page + '-other', 'about:blank']) {
    const popup = session('empty', url);
    assert.ok(await checkQuickCaptureBeforeReload(popup.win, null, port));
    assert.ok(!popup.actions.includes('inspect'));
  }
});

test('失去本机核心时仍保护速记，不在旧页面运行检查脚本', async () => {
  for (const isPopup of [true, false]) {
    const { win, actions } = session('draft');
    const warning = await checkQuickCaptureBeforeReload(isPopup ? win : null, isPopup ? null : win, null);
    assert.match(warning ?? '', /复制/);
    assert.deepEqual(actions, ['show', 'focus']);
  }
  const main = session('empty', 'http://127.0.0.1:' + port + '/');
  assert.equal(await checkQuickCaptureBeforeReload(null, main.win, null), null);
  assert.deepEqual(main.actions, []);
});

test('速记状态未知、响应失败或超时时保留窗口，不泄漏错误详情', async () => {
  for (const state of [undefined, new Error('仅供测试的原文'), new Promise(() => {})]) {
    const popup = session(state);
    const error = await checkQuickCaptureBeforeReload(popup.win, null, port, 12);
    assert.match(error ?? '', /无法确认/);
    assert.doesNotMatch(error ?? '', /仅供测试/);
    assert.deepEqual(popup.actions, ['hide', 'inspect', 'show', 'focus']);
  }
});

test('有草稿时退出默认回到速记，只有明确选择直接退出才放行', async () => {
  for (const response of [-1, 0, 1]) {
    const { win, actions } = session('draft');
    const accepted = await confirmQuickCaptureQuit(win, null, port, async (owner, options) => {
      assert.equal(owner, win);
      assert.equal(options.defaultId, 0);
      assert.equal(options.cancelId, 0);
      assert.deepEqual(options.buttons, ['返回速记', '直接退出']);
      assert.match(options.detail ?? '', /未保存.*[\s\S]*主窗口和速记浮窗/);
      return { response };
    });
    assert.equal(accepted, response === 1);
    assert.deepEqual(actions, ['hide', 'inspect', 'show', 'focus']);
  }
});

test('空白速记不触发退出确认，主窗口有草稿时在主窗口确认', async () => {
  const popup = session('empty');
  const main = session('draft', page);
  popup.win.isVisible = () => false;
  const empty = await confirmQuickCaptureQuit(popup.win, null, port, async () => {
    assert.fail('空白速记不应提示放弃草稿');
  });
  assert.equal(empty, true);
  const quit = await confirmQuickCaptureQuit(popup.win, main.win, port, async (owner) => {
    assert.equal(owner, main.win);
    return { response: 0 };
  });
  assert.equal(quit, false);
  assert.deepEqual(main.actions, ['inspect', 'show', 'focus']);
});
