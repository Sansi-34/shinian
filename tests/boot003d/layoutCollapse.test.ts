/**
 * tests/boot003d/layoutCollapse.test.ts
 * 防止折叠导航时 --sidebar-w 继承被 .v2-root / .v2-chrome 遮蔽的回归测试，
 * 并校验 V2Shell、Rail、StatusBar 在折叠/展开时的联动适配声明。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(process.cwd());

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('tokens.css 仅在 :root 上声明 --sidebar-w，不在 .v2-root / .v2-chrome 中遮蔽继承', () => {
  const css = readWorkspaceFile('src/client/v2/tokens.css');

  // 逐块解析非注释的 CSS 规则，确保任何包含 .v2-root 或 .v2-chrome 的选择器都不声明 --sidebar-w
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const ruleRegex = /([^{}]+)\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  let foundRootDefault = false;
  let foundRootCollapsed = false;

  while ((match = ruleRegex.exec(stripped)) !== null) {
    const selector = match[1].trim();
    const body = match[2];
    const setsSidebarW = /--sidebar-w\s*:/.test(body);
    if (!setsSidebarW) continue;

    assert.equal(
      selector.includes('.v2-root') || selector.includes('.v2-chrome'),
      false,
      `选择器 "${selector}" 不应声明 --sidebar-w，否则会遮蔽 document.documentElement 上的动态宽度`
    );

    if (selector === ':root') {
      foundRootDefault = true;
    }
    if (selector.includes(":root[data-sidebar-collapsed='true']")) {
      foundRootCollapsed = true;
    }
  }

  assert.equal(foundRootDefault, true, 'tokens.css 应在 :root 上声明默认 --sidebar-w');
  assert.equal(
    foundRootCollapsed,
    true,
    "tokens.css 应在 :root[data-sidebar-collapsed='true'] 上声明折叠态 --sidebar-w"
  );
});

test('V2Shell、StatusBar 与 Rail 具备完整的折叠导航联动与过渡适配', () => {
  const shellTsx = readWorkspaceFile('src/client/v2/V2Shell.tsx');
  const shellCss = readWorkspaceFile('src/client/v2/V2Shell.module.css');
  const statusCss = readWorkspaceFile('src/client/v2/ui/StatusBar.module.css');
  const railCss = readWorkspaceFile('src/client/v2/ui/Rail.module.css');

  assert.match(shellTsx, /data-sidebar-collapsed=/);
  assert.match(shellTsx, /styles\.shellSidebarCollapsed/);
  assert.match(shellCss, /\.shellSidebarCollapsed\s*\{[\s\S]*margin-left:\s*var\(--rail,\s*56px\)/);
  assert.match(
    shellCss,
    /\.shell\.shellSidebarCollapsed:not\(:has\(\.left\)\):not\(:has\(\.right\)\)/
  );
  assert.match(statusCss, /transition:\s*padding-left\s+180ms/);
  assert.match(railCss, /\.collapsed\s+\.scrollArea\s*\{[\s\S]*overflow:\s*visible/);
});

test('工业级原生纯净风与 60fps 性能护栏：双主题零闪预涂、memo 隔离、rAF 合帧、隐藏菜单与托盘常驻', () => {
  const tokensCss = readWorkspaceFile('src/client/v2/tokens.css');
  const themeTs = readWorkspaceFile('src/client/v2/theme.ts');
  const indexHtml = readWorkspaceFile('index.html');
  const richReply = readWorkspaceFile('src/client/v2/ui/RichReplyText.tsx');
  const turnView = readWorkspaceFile('src/client/v2/companion/CompanionTurnView.tsx');
  const convStore = readWorkspaceFile('src/client/v2/home/conversationStore.ts');
  const homeTsx = readWorkspaceFile('src/client/v2/HomeV2Page.tsx');
  const railTsx = readWorkspaceFile('src/client/v2/ui/Rail.tsx');
  const mainTs = readWorkspaceFile('desktop/main.ts');

  // 1) Apple Notes × Bear 微阴影与 150-180ms 物理缓动 + 跟随系统零闪预涂
  assert.match(tokensCss, /--shadow-card\s*:/);
  assert.match(tokensCss, /--shadow-composer\s*:/);
  assert.match(tokensCss, /--ease-native\s*:/);
  assert.match(themeTs, /prefers-color-scheme:\s*dark/);
  assert.match(indexHtml, /document\.documentElement\.dataset\.v2Theme/);

  // 2) 60fps 渲染隔离、rAF 流式合帧、智能贴底与路由 Hover 预加载
  assert.match(richReply, /memo\(RichReplyTextInner\)/);
  assert.match(turnView, /memo\(CompanionTurnViewInner/);
  assert.match(convStore, /createDeltaFrameCoalescer/);
  assert.match(homeTsx, /home-context-privacy-pill/);
  assert.match(homeTsx, /home-scroll-to-bottom/);
  assert.match(railTsx, /preloadRouteChunk/);

  // 3) Electron 桌面自动隐藏菜单栏、动态初始底色与系统托盘常驻
  assert.match(mainTs, /autoHideMenuBar:\s*true/);
  assert.match(mainTs, /resolveInitialWindowBg\(\)/);
  assert.match(mainTs, /ensureSystemTray\(\)/);
  assert.match(mainTs, /destroySystemTray\(\)/);
});
