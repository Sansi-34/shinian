// V2 外壳回归。默认启动独占测试实例，也可用 BASE 指向已运行的本机测试实例。
import assert from 'node:assert/strict';
import { enforceEntryGate } from './lib/testCommandGate.mjs';

// 使用仓库统一的测试入口清单，在加载浏览器或创建测试工作区之前检查。
const gate = enforceEntryGate({ entryFile: 'scripts/check_v2_shell.mjs', argv: process.argv.slice(2) });
if (gate.exitCode !== 0) process.exit(gate.exitCode);
const { default: puppeteer } = await import('puppeteer-core');
const { startIsolatedWeb } = await import('./lib/isolatedWeb.mjs');

const local = process.env.BASE ? null : await startIsolatedWeb(Number(process.env.SHINIAN_SHELL_TEST_PORT || '3593'));
let browser;
try {
  const origin = new URL(local?.base ?? process.env.BASE);
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname), 'BASE 必须指向本机测试实例');
  browser = await puppeteer.launch({
    executablePath: process.env.SHINIAN_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    args: ['--disable-background-networking'],
  });
  const page = await browser.newPage();
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.setDefaultTimeout(9000);
  const nav = 'aside[aria-label="主导航"]';
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    const mobile = width < 600;
    await page.setViewport({ width, height });
    const wallpapers = new Set();
    for (const theme of ['paper', 'dark']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: theme === 'paper' ? 'light' : 'dark' }]);
      await page.goto(origin.href, { waitUntil: 'networkidle2' });
      await page.waitForSelector('.v2-root[data-v2-theme="' + theme + '"] #v2-main-content');
      const geo = await page.evaluate((nav) => {
        const root = document.querySelector('.v2-root');
        const rail = root.querySelector(nav);
        const main = root.querySelector('main');
        const bounds = (element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return [x, y, width, height].map(Math.round);
        };
        // 背景取主题里的真实渐变与回退色，检测旧外壳覆盖、透明露底等问题。
        const probe = document.createElement('div');
        probe.style.background = 'var(--mac-wallpaper, var(--bg))';
        probe.style.display = 'none';
        root.appendChild(probe);
        const paint = (el) => [getComputedStyle(el).backgroundImage, getComputedStyle(el).backgroundColor].join(' ');
        const token = paint(probe);
        probe.remove();
        const visible = [...rail.querySelectorAll('a,button')].filter((el) =>
          el.checkVisibility({ checkVisibilityCSS: true }) && el.offsetWidth > 0 && el.offsetHeight > 0);
        const blocked = visible.filter((el) => {
          const r = el.getBoundingClientRect();
          return !el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
        }).map((el) => el.getAttribute('aria-label') || el.innerText);
        return {
          root: bounds(root), rail: bounds(rail), main: bounds(main),
          overflow: root.scrollWidth - root.clientWidth, paint: paint(root), token,
          hits: visible.length, blocked,
        };
      }, nav);
      const label = width + ' ' + theme;
      assert.deepEqual(geo.root, [0, 0, width, height], label + ' 根节点应铺满视口');
      assert.equal(geo.paint, geo.token, label + ' 背景必须使用当前主题');
      assert.ok(geo.overflow <= 1, label + ' 不应有整页横向滚动条');
      wallpapers.add(geo.paint);
      const [x, y, w, h] = geo.rail;
      assert.equal(x, 0);
      assert.equal(y + h, height);
      if (mobile) {
        assert.equal(w, width);
        assert.ok(h >= 44 && h < height / 4, label + ' 手机底栏尺寸异常');
        assert.equal(geo.hits, 5);
        await page.locator(nav + ' button[aria-label="更多"]').click();
        await page.waitForSelector('[data-testid="rail-more-panel"]', { visible: true });
        await page.keyboard.press('Escape');
        await page.waitForSelector('[data-testid="rail-more-panel"]', { hidden: true });
      } else {
        assert.equal(y, 0);
        assert.ok(geo.hits >= 5 && geo.main[0] >= w - 1, label + ' 侧栏不得覆盖工作区');
      }
      assert.deepEqual(geo.blocked, [], label + ' 导航控件不得被遮挡');
      console.log('✓', label, '全屏背景、导航位置与', geo.hits, '个控件命中通过');
    }
    assert.equal(wallpapers.size, 2, '切换主题应实际改变渲染背景');
  }
  assert.deepEqual(pageErrors, []);
} finally {
  await browser?.close();
  await local?.close();
}
