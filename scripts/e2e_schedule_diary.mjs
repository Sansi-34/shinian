// 已构建的 Web 客户端 + 纯源码临时副本 + 合成账号 + 独占的临时工作区，不读取本机已有记录。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { enforceEntryGate } from './lib/testCommandGate.mjs';

const SCRIPT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 使用仓库统一的测试入口清单，在加载浏览器或创建测试工作区之前检查（显式绑定当前独立工作树）。
const gate = enforceEntryGate({ entryFile: 'scripts/e2e_schedule_diary.mjs', argv: process.argv.slice(2), repoRoot: SCRIPT_REPO_ROOT });
if (gate.exitCode !== 0) process.exit(gate.exitCode);
const { default: puppeteer } = await import('puppeteer-core');
const { mkdirChainSafe } = await import('./lib/testIsolation.mjs');
const {
  DYNAMIC_LOOPBACK_PORT_MAX,
  DYNAMIC_LOOPBACK_PORT_MIN,
  resolveApprovedScreenshotDir,
  startIsolatedWeb,
  stopChildTree,
} = await import('./lib/isolatedWeb.mjs');

const tid = (name) => '[data-testid="' + name + '"]';
const username = 'schedule-test';
const password = randomUUID();
// 仅做只读路径安全校验（必须在批准系统临时锚点内的独立子目录，避开仓库与符号链接），绝不在隔离服务启动前建目录。
const screenshotSpec = resolveApprovedScreenshotDir(process.env.SHINIAN_E2E_SCREENSHOT_DIR, {
  sourceEnv: process.env,
  repoRoot: SCRIPT_REPO_ROOT,
});
let screenshotDir = null;

let server;
let browser;
let page;
let onIntercept = null;
let interceptionEnabled = false;
let mainError = null;
const errors = [];
let expectSimulatedMemoryFailures = 0;
const savedScreenshots = [];
const lifecycleEvidence = {
  testRoot: null,
  sourceDir: null,
  initialServerPid: null,
  restartedServerPid: null,
  browserPid: null,
};

try {
  // 动态分配本地回环端口（服务端内部在 IANA [49152, 65535] 直接绑定，零 TOCTOU），
  // 并使用纯源码临时副本、独占临时目录、合成数据库与独立密钥。
  server = await startIsolatedWeb(
    0,
    {
      SHINIAN_REQUIRE_LOGIN: '1',
      SHINIAN_OWNER_USERNAME: username,
      SHINIAN_OWNER_PASSWORD: password,
    },
    { repoRoot: SCRIPT_REPO_ROOT }
  );
  assert.equal(server.port >= DYNAMIC_LOOPBACK_PORT_MIN && server.port <= DYNAMIC_LOOPBACK_PORT_MAX, true);
  assert.equal(typeof server.instanceId === 'string' && server.instanceId.length >= 16, true);
  assert.equal(Number.isInteger(server.pid) && server.pid > 0, true);
  if (screenshotSpec) {
    screenshotDir = mkdirChainSafe('E2E 截图输出目录', screenshotSpec.dir, {
      testRoot: screenshotSpec.anchor,
      repoRoot: SCRIPT_REPO_ROOT,
    });
  }
  lifecycleEvidence.testRoot = server.testRoot;
  lifecycleEvidence.sourceDir = server.sourceDir;
  lifecycleEvidence.initialServerPid = server.pid;

  browser = await puppeteer.launch(
    server.getBrowserLaunchOptions({
      executablePath: process.env.SHINIAN_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
      headless: true,
    })
  );
  server.trackExternalChild?.(browser.process?.());
  lifecycleEvidence.browserPid = browser.process?.()?.pid ?? null;
  page = await browser.newPage();
  page.setDefaultTimeout(9000);
  await page.setViewport({ width: 1360, height: 900 });
  await page.emulateTimezone('Asia/Shanghai');

  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (r) => {
    try {
      const pathname = new URL(r.url()).pathname;
      if (expectSimulatedMemoryFailures > 0 && pathname === '/api/memories' && r.status() === 500) {
        expectSimulatedMemoryFailures -= 1;
        return;
      }
    } catch {
      /* 非标准 URL 仍继续检查状态码 */
    }
    if (r.status() >= 500) errors.push([r.status(), r.url()]);
  });

  const go = (routePath) => page.goto(server.base + routePath, { waitUntil: 'networkidle2' });
  const find = (selector) => page.waitForSelector(selector, { visible: true });
  const text = (value, scope = 'body') => page.waitForFunction((s, v) =>
    document.querySelector(s)?.innerText.includes(v), {}, scope, value);

  async function set(selector, value) {
    await find(selector);
    await page.$eval(selector, (el, v) => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
  }
  async function click(selector) {
    await find(selector);
    await page.locator(selector).click();
  }
  async function press(label, scope = 'body') {
    await text(label, scope);
    const handle = await page.waitForFunction((s, name) =>
      [...document.querySelector(s).querySelectorAll('button')].find((b) =>
        !b.disabled && b.innerText.trim() === name && b.getClientRects().length), {}, scope, label);
    await handle.asElement().click();
    await handle.dispose();
  }
  async function read(apiPath) {
    const result = await page.evaluate(async (p) => {
      const res = await fetch('/api' + p);
      return { status: res.status, data: await res.json() };
    }, apiPath);
    assert.equal(result.status, 200, apiPath);
    return result.data;
  }
  async function apiRequest(method, apiPath, body = undefined) {
    return page.evaluate(async (m, p, payload) => {
      const res = await fetch('/api' + p, {
        method: m,
        headers: payload !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: payload !== undefined ? JSON.stringify(payload) : undefined,
      });
      const data = await res.json().catch(() => null);
      return { status: res.status, data };
    }, method, apiPath, body);
  }
  async function switchTheme(theme) {
    await page.evaluate((t) => {
      localStorage.setItem('shinian.v2-theme', t);
      window.dispatchEvent(new Event('shinian:v2-theme'));
    }, theme);
    await page.waitForFunction((t) => {
      const root = document.documentElement;
      const v2Root = document.querySelector('.v2-root');
      return (
        root.dataset.v2Theme === t &&
        v2Root?.getAttribute('data-v2-theme') === t &&
        !root.dataset.themeSwitching
      );
    }, {}, theme);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  }
  async function assertButtonInteractive(selector, label, minTouchSize = 40) {
    const result = await page.evaluate((sel, minSize) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false, reason: 'missing' };
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      const rect = el.getBoundingClientRect();
      const inViewport =
        rect.width > 0 &&
        rect.height > 0 &&
        rect.left >= -1 &&
        rect.top >= -1 &&
        rect.right <= window.innerWidth + 1 &&
        rect.bottom <= window.innerHeight + 1;
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      const unobstructed = Boolean(hit && (hit === el || el.contains(hit)));
      const style = getComputedStyle(el);
      const visible = style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0;
      return {
        ok: inViewport && unobstructed && visible && !el.disabled && rect.width >= minSize - 0.5 && rect.height >= minSize - 0.5,
        inViewport,
        unobstructed,
        visible,
        disabled: Boolean(el.disabled),
        width: rect.width,
        height: rect.height,
        hitTag: hit?.tagName ?? null,
        hitTestId: hit?.getAttribute?.('data-testid') ?? null,
      };
    }, selector, minTouchSize);
    assert.equal(result.ok, true, `${label}: ${JSON.stringify(result)}`);
  }

  /** 在真实浏览器中检查弹窗层级、遮罩、滚动、横向溢出与 WCAG 文字对比度。 */
  async function inspectModalVisuals(theme, width, height) {
    return page.evaluate((t, expectedW, expectedH) => {
      const parseRgba = (str) => {
        const m = String(str || '').match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)/i);
        if (!m) return null;
        return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
      };
      const blendOver = (fg, bg) => {
        const a = fg.a;
        return {
          r: fg.r * a + bg.r * (1 - a),
          g: fg.g * a + bg.g * (1 - a),
          b: fg.b * a + bg.b * (1 - a),
          a: 1,
        };
      };
      const effectiveBg = (el) => {
        const layers = [];
        let cur = el;
        while (cur) {
          const c = parseRgba(getComputedStyle(cur).backgroundColor);
          if (c && c.a > 0) layers.push(c);
          cur = cur.parentElement;
        }
        let acc = t === 'dark' ? { r: 21, g: 23, b: 29, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
        for (let i = layers.length - 1; i >= 0; i -= 1) {
          acc = blendOver(layers[i], acc);
        }
        return acc;
      };
      const luminance = (rgb) => {
        const chan = [rgb.r, rgb.g, rgb.b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * chan[0] + 0.7152 * chan[1] + 0.0722 * chan[2];
      };
      const contrastRatio = (el) => {
        if (!el) return null;
        const bg = effectiveBg(el);
        const fgRaw = parseRgba(getComputedStyle(el).color);
        if (!fgRaw) return null;
        const fg = blendOver(fgRaw, bg);
        const l1 = luminance(fg);
        const l2 = luminance(bg);
        return Number(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)).toFixed(2));
      };

      const overlay = document.querySelector('[data-testid="save-reflection-memory-overlay"]');
      const panel = document.querySelector('[data-testid="save-reflection-memory-modal"]');
      const v2Root = document.querySelector('.v2-root');
      const form = panel?.querySelector('form');
      const bodyEl = form?.firstElementChild;
      const footEl = form?.lastElementChild;
      const headingEl = panel?.querySelector('h2');
      const leadEl = panel?.querySelector('form p');
      const titleInput = document.querySelector('[data-testid="save-reflection-memory-title"]');
      const contentInput = document.querySelector('[data-testid="save-reflection-memory-content"]');
      const submitBtn = document.querySelector('[data-testid="save-reflection-memory-submit"]');
      const cancelBtn = document.querySelector('[data-testid="save-reflection-memory-cancel"]');
      const closeBtn = document.querySelector('[data-testid="save-reflection-memory-close"]');
      const firstLabel = panel?.querySelector('label');

      const os = getComputedStyle(overlay);
      const ps = getComputedStyle(panel);
      const vs = getComputedStyle(v2Root);
      const bs = bodyEl ? getComputedStyle(bodyEl) : null;
      const overlayRect = overlay.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      const footRect = footEl.getBoundingClientRect();
      const panelCenterHit = document.elementFromPoint(
        panelRect.left + panelRect.width / 2,
        panelRect.top + panelRect.height / 2
      );

      // 核验页面侧栏/导航 z-index 不高于弹窗遮罩
      const navEl = document.querySelector('aside[aria-label="主导航"]');
      const navZ = navEl ? Number.parseInt(getComputedStyle(navEl).zIndex, 10) || 0 : 0;
      const overlayZ = Number.parseInt(os.zIndex, 10) || 0;

      // 若 bodyEl 存在可滚动内容，实际滚动并还原以验证滚动可用
      let scrollVerified = false;
      let canScrollBody = false;
      if (bodyEl) {
        canScrollBody = bodyEl.scrollHeight > bodyEl.clientHeight + 2;
        if (canScrollBody) {
          const before = bodyEl.scrollTop;
          bodyEl.scrollTop = Math.min(80, bodyEl.scrollHeight - bodyEl.clientHeight);
          scrollVerified = bodyEl.scrollTop > before;
          bodyEl.scrollTop = before;
        }
      }

      return {
        theme: t,
        viewport: `${expectedW}x${expectedH}`,
        htmlTheme: document.documentElement.dataset.v2Theme,
        v2RootTheme: v2Root?.getAttribute('data-v2-theme'),
        colorScheme: vs.colorScheme,
        panelBg: ps.backgroundColor,
        panelColor: ps.color,
        overlayBg: os.backgroundColor,
        overlayPosition: os.position,
        overlayCoversViewport:
          overlayRect.left <= 1 &&
          overlayRect.top <= 1 &&
          overlayRect.width >= window.innerWidth - 1 &&
          overlayRect.height >= window.innerHeight - 1,
        overlayZ,
        navZ,
        zOrderValid: overlayZ > navZ && overlayZ >= 100,
        panelNotCoveredAtCenter: Boolean(panelCenterHit && panel.contains(panelCenterHit)),
        rootOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        panelHorizontalOverflow: panel.scrollWidth > panel.clientWidth + 1,
        bodyOverflowY: bs?.overflowY ?? null,
        canScrollBody,
        scrollVerified,
        panelRect: {
          left: Math.round(panelRect.left * 10) / 10,
          top: Math.round(panelRect.top * 10) / 10,
          right: Math.round(panelRect.right * 10) / 10,
          bottom: Math.round(panelRect.bottom * 10) / 10,
          width: Math.round(panelRect.width * 10) / 10,
          height: Math.round(panelRect.height * 10) / 10,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
        },
        panelFits:
          panelRect.left >= -1 &&
          panelRect.top >= -1 &&
          panelRect.right <= window.innerWidth + 1 &&
          panelRect.bottom <= window.innerHeight + 1,
        footInViewport: footRect.top >= 0 && footRect.bottom <= window.innerHeight + 1,
        contrasts: {
          heading: contrastRatio(headingEl),
          lead: contrastRatio(leadEl),
          label: contrastRatio(firstLabel),
          titleInput: contrastRatio(titleInput),
          contentInput: contrastRatio(contentInput),
          submitBtn: contrastRatio(submitBtn),
          cancelBtn: contrastRatio(cancelBtn),
          closeBtn: contrastRatio(closeBtn),
        },
      };
    }, theme, width, height);
  }

  // ==================== 1. 登录与工作区隔离 ====================
  await go('/');
  await set('.login-card [type=text]', username);
  await set('.login-card [type=password]', 'incorrect-test-password');
  await click('.login-submit');
  await find('.login-card [role=alert]');
  await set('.login-card [type=password]', password);
  await click('.login-submit');
  const editor = 'textarea[aria-label="直记念头输入框"]';
  await find(editor);
  assert.equal((await read('/session/check')).username, username);
  console.log(`✓ [1/12] 动态回环端口实例身份核验通过 (port=${server.port}, pid=${server.pid}, testRoot=${server.testRoot})，受保护工作区拒绝错误口令并允许正确口令进入`);

  // ==================== 2. 念头、行动、跨夜日程及冲突处理 ====================
  const thought = '整理跨夜阅读笔记';
  await set(editor, thought);
  await click('button[aria-label*="发送"]');
  await text('已将这条念头保存到本地记录库');
  const captures = (await read('/captures')).captures;
  assert.equal(captures.length, 1);
  const id = captures[0].id;
  const attempts = async () => (await read('/captures/' + id + '/attempts')).attempts;
  const day = await page.evaluate(() => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date()));
  const panel = tid('capture-schedule-panel');
  const receipt = tid('capture-action-receipt');
  await go('/capture/' + id);
  await click(tid('capture-add-today'));
  await text('已加入今日待办', receipt);
  const [todo] = await attempts();
  assert.equal(todo.state, 'todo');
  assert.equal(await page.$eval(tid('capture-add-today'), (e) => e.disabled), true);
  async function scheduleAt(start) {
    await click(tid('capture-schedule-toggle'));
    await set(panel + ' [aria-label="排期日期"]', day);
    await set(panel + ' [aria-label="开始时间"]', start);
    await text('次日', panel);
    await press('确认排期', panel);
  }
  await scheduleAt('23:30');
  await text('次日 00:30', receipt);
  const schedules = (await read('/attempts/' + todo.id + '/schedules')).schedules;
  assert.equal(schedules.length, 1);
  assert.equal(schedules[0].endsAt - schedules[0].startsAt, 3600000);
  assert.equal((await attempts()).length, 1);

  await scheduleAt('23:40');
  await text('仍然按此时段保存', panel);
  await press('取消', panel);
  assert.equal((await attempts()).length, 1);
  await scheduleAt('23:40');
  await press('仍然按此时段保存', panel);
  await text('次日 00:40', receipt);
  assert.equal((await attempts()).length, 2);

  await click(receipt + ' a[href="/schedule"]');
  await find(tid('schedule-week-grid'));
  await text(thought, tid('schedule-week-grid'));
  const practiceCount = async () => (await read('/attempts?limit=20')).items.length;
  const initialCount = await practiceCount();
  async function manual() {
    await click(tid('schedule-create-open'));
    await set(tid('schedule-create-title'), '手动安排夜读');
    await set(tid('schedule-create-start'), '23:50');
    await text('次日', '[role=dialog]');
    await click(tid('schedule-create-submit'));
    await find(tid('schedule-create-conflict-box'));
  }
  await manual();
  await press('取消', '[role=dialog]');
  assert.equal(await practiceCount(), initialCount);
  await manual();
  await click(tid('schedule-create-confirm-overlap'));
  await text('已保存日程', tid('schedule-notice'));
  assert.equal(await practiceCount(), initialCount + 1);
  await page.reload({ waitUntil: 'networkidle2' });
  await text('手动安排夜读', tid('schedule-week-grid'));

  const manualAttempt = (await read('/attempts?limit=20')).items.find((a) => a.step === '手动安排夜读');
  const event = tid('schedule-event-item') + ':has(a[href="/attempt/' + manualAttempt.id + '"])';
  await click(event + ' ' + tid('schedule-event-adjust'));
  await text('与 2 条现有安排重叠', tid('schedule-adjust-impact'));
  await click(tid('schedule-adjust-reason'));
  await page.keyboard.type('memo', { delay: 35 });
  assert.equal(await page.$eval(tid('schedule-adjust-reason'), (e) => e.value), 'memo');
  await set(tid('schedule-adjust-reason'), '只改备注，保留跨夜时段');
  await click(tid('schedule-adjust-submit'));
  await click(tid('schedule-adjust-confirm-overlap'));
  await text('已确认并更新', tid('schedule-notice'));
  const [updated] = (await read('/attempts/' + manualAttempt.id + '/schedules')).schedules;
  assert.equal(updated.note, '只改备注，保留跨夜时段');
  assert.equal(updated.endsAt - updated.startsAt, 45 * 60000);
  console.log('✓ [2/12] 念头、行动、跨夜日程排期、冲突取消/覆盖及改备注保留时长全部验证通过');

  // 完成主行动 todo，并额外创建一条待删除的敏感念头用于验证「已删除来源不可绑定且不回显摘要」
  const expectedResultText = '完成第一章的阅读笔记';
  await go('/attempt/' + todo.id);
  await press('已完成', '[aria-label="行动状态"]');
  await set('textarea[aria-label="结果文本"]', expectedResultText);
  await press('达成');
  await press('保存');
  await page.waitForFunction(() => document.querySelector('[data-testid="attempt-future-schedules"]') ||
    document.querySelector('[data-testid="attempt-save-status"]')?.innerText.includes('已保存'));
  if (await page.$(tid('attempt-future-schedules'))) await press('保留安排并保存', tid('attempt-future-schedules'));
  await text('已保存', tid('attempt-save-status'));
  assert.equal((await read('/attempts/' + todo.id)).attempt.state, 'done');

  const deletedSecretSnippet = '待删私密念头摘要_DO_NOT_ECHO_94827';
  const tempCapRes = await apiRequest('POST', '/captures', { rawText: deletedSecretSnippet });
  assert.equal(tempCapRes.status === 200 || tempCapRes.status === 201, true, `创建待删除念头失败: ${JSON.stringify(tempCapRes)}`);
  assert.ok(tempCapRes.data?.capture?.id, '创建待删除念头应返回 capture.id');
  const deletedCaptureId = tempCapRes.data.capture.id;
  const deletedSourceRef = 'capture:' + deletedCaptureId;

  // ==================== 3 & 4. 日记确认、编辑修订、历史版本回看 + 仅已确认且反思非空时显示入口 ====================
  await go('/diary');
  await press('打开今日日记');
  const reflection = '把每章拆成短任务更容易坚持';
  const diary = '[aria-label="每日手写正文与个人反思"]';
  const openSaveMemoryBtn = tid('diary-save-memory-open');
  const memoryModal = tid('save-reflection-memory-modal');

  // (a) 草稿态（反思非空但未确认）不得显示入口
  await set(diary + ' textarea[rows="7"]', 'v1 正文：完成跨夜阅读笔记，初稿先不写个人反思。');
  await set(diary + ' textarea[rows="4"]', '暂存草稿反思，确认前绝不出现保存入口');
  assert.equal(await page.$(openSaveMemoryBtn), null, '草稿态不应显示保存为个人记忆入口');
  await press('暂存草稿', diary);
  await text('已暂存草稿到本地数据库');
  assert.equal(await page.$(openSaveMemoryBtn), null, '已暂存草稿态不应显示保存为个人记忆入口');

  // (b) 已确认但反思为空（仅正文非空）→ 确认生成 v1，不得显示保存为个人记忆入口
  await set(diary + ' textarea[rows="4"]', '');
  await press('确认此篇日记', diary);
  await text('已确认 · v1');
  await text('已确认保存为正式版本');
  assert.equal(await page.$(openSaveMemoryBtn), null, '已确认但反思为空时绝不应显示保存为个人记忆入口');

  // (c) 编辑态修订补充反思并确认生成 v2 → 编辑态隐藏入口，确认 v2 后入口出现
  await press('编辑修订', diary);
  assert.equal(await page.$(openSaveMemoryBtn), null, '编辑态不应显示保存为个人记忆入口');
  await set(diary + ' textarea[rows="7"]', 'v2 正文：完成跨夜阅读笔记，复查了行动结果并补充反思。');
  await set(diary + ' textarea[rows="4"]', reflection);
  await set(diary + ' input[type="text"]', '补充晚间阅读复盘反思');
  await press('确认保存为 v2', diary);
  await text('已确认 · v2');
  await find(openSaveMemoryBtn);

  // (d) 再次进入编辑态验证隐藏，取消编辑恢复
  await press('编辑修订', diary);
  assert.equal(await page.$(openSaveMemoryBtn), null, '再次编辑态不应显示保存为个人记忆入口');
  await press('取消编辑', diary);
  await find(openSaveMemoryBtn);

  // (e) 打开右侧来源与版本面板回看历史版本 v1（与 v2 差异对比），回看态隐藏保存入口，返回 v2 恢复
  await press('来源与版本（2）', diary);
  const rev1Btn = await page.waitForFunction(() =>
    [...document.querySelectorAll('button')].find((b) =>
      b.innerText.includes('v1') && !b.innerText.includes('当前确认') && b.getClientRects().length
    )
  );
  await rev1Btn.asElement().click();
  await rev1Btn.dispose();
  await text('正在回看历史修订版本 v1');
  await text('v1 正文：完成跨夜阅读笔记，初稿先不写个人反思。', diary);
  assert.equal(await page.$(openSaveMemoryBtn), null, '历史修订回看态不应显示保存为个人记忆入口');
  await press('返回当前版本');
  await text('v2 正文：完成跨夜阅读笔记，复查了行动结果并补充反思。', diary);
  await find(openSaveMemoryBtn);

  await page.reload({ waitUntil: 'networkidle2' });
  await text(reflection, diary);
  await find(openSaveMemoryBtn);
  console.log('✓ [3&4/12] 日记草稿、v1(反思空)/v2(反思非空)编辑确认、历史版本回看通过；仅已确认且反思非空/非编辑/非回看态显示入口');

  // ==================== 12. 已删除来源不可绑定，不回显已删除的摘要 ====================
  const delRes = await apiRequest('DELETE', '/captures/' + deletedCaptureId);
  assert.equal(delRes.status, 200, '删除待测念头失败');
  await page.reload({ waitUntil: 'networkidle2' });
  await text('原始来源已被删除');
  await find(openSaveMemoryBtn);

  // 打开右侧来源面板核验页面整体与来源面板绝不回显已删除摘要
  await press('来源与版本（2）', diary);
  await text('原始来源已删除');
  const pageTextAfterDelete = await page.evaluate(() => document.body.innerText);
  assert.equal(
    pageTextAfterDelete.includes(deletedSecretSnippet),
    false,
    '日记页面或右侧来源面板泄露了已删除来源的原始摘要'
  );

  // 打开弹窗验证：默认优先选中已完成行动 + 已删除来源不在下拉框 + 排除折叠项展开后也不回显原摘要
  const source = 'attempt:' + todo.id;
  await page.focus(openSaveMemoryBtn);
  await page.keyboard.press('Enter');
  await find(memoryModal);
  assert.equal(await page.$eval(tid('save-reflection-memory-source'), (e) => e.value), source);
  await text('已完成', tid('save-reflection-memory-source-preview'));

  const deletedSourceCheck = await page.evaluate((delRef, secret) => {
    const select = document.querySelector('[data-testid="save-reflection-memory-source"]');
    const optionValues = [...select.querySelectorAll('option')].map((o) => o.value);
    const details = [...document.querySelectorAll('[data-testid="save-reflection-memory-modal"] details')]
      .find((d) => d.innerText.includes('已排除'));
    if (details) details.open = true;
    const modalText = document.querySelector('[data-testid="save-reflection-memory-modal"]')?.innerText || '';
    const bodyText = document.body.innerText || '';
    return {
      optionValues,
      hasDeletedOption: optionValues.includes(delRef),
      hasExcludedSection: Boolean(details),
      excludedExplained: modalText.includes('原始记录已删除，不能再作为个人记忆来源'),
      leakedInModal: modalText.includes(secret),
      leakedInBody: bodyText.includes(secret),
    };
  }, deletedSourceRef, deletedSecretSnippet);
  assert.equal(deletedSourceCheck.hasDeletedOption, false, '已删除来源不得出现在可绑定下拉框');
  assert.equal(deletedSourceCheck.hasExcludedSection, true, '应展示已排除不可绑定来源提示');
  assert.equal(deletedSourceCheck.excludedExplained, true, '应说明已删除来源不可绑定原因');
  assert.equal(deletedSourceCheck.leakedInModal, false, '弹窗 DOM 绝不可回显已删除来源摘要');
  assert.equal(deletedSourceCheck.leakedInBody, false, '页面 DOM 绝不可回显已删除来源摘要');
  console.log('✓ [5&12/12] 默认优先绑定真实已完成行动；已删除来源已从下拉排除并在展开排除说明后零摘要回显');

  // ==================== 11. Esc、Tab、Shift+Tab、焦点返还及中文输入法兼容 ====================
  // (a) 模拟中文输入法（IME）组合输入期间：Esc 不关闭弹窗、Enter 不提前提交、Ctrl+Enter 不提交
  const cdp = await page.createCDPSession();
  await page.focus(tid('save-reflection-memory-title'));
  await cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 });
  const imeBlockedTitle = await page.evaluate(() => {
    const titleEl = document.querySelector('[data-testid="save-reflection-memory-title"]');
    titleEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true, cancelable: true }));
    titleEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    return Boolean(document.querySelector('[data-testid="save-reflection-memory-modal"]'));
  });
  assert.equal(imeBlockedTitle, true, '中文 IME 组合态下按 Esc 或 Enter 不得关闭或误提交弹窗');
  await cdp.send('Input.insertText', { text: '中文输入测试' });
  const imeTitleValue = await page.$eval(tid('save-reflection-memory-title'), (e) => e.value);
  assert.equal(imeTitleValue.includes('中文输入测试'), true, `中文输入法上屏失败: ${imeTitleValue}`);

  // 内容区 IME 组合态按 Ctrl+Enter 不得触发保存请求
  let imeSpuriousPosts = 0;
  const countImePost = (req) => {
    try {
      if (new URL(req.url()).pathname === '/api/memories' && req.method() === 'POST') imeSpuriousPosts += 1;
    } catch { /* ignore */ }
  };
  page.on('request', countImePost);
  await page.focus(tid('save-reflection-memory-content'));
  await page.evaluate(() => {
    const ta = document.querySelector('[data-testid="save-reflection-memory-content"]');
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }));
  });
  await new Promise((r) => setTimeout(r, 150));
  page.off('request', countImePost);
  assert.equal(imeSpuriousPosts, 0, 'IME 组合态按 Ctrl+Enter 不得触发 POST /api/memories');
  assert.notEqual(await page.$(memoryModal), null, 'IME 组合态按 Ctrl+Enter 后弹窗应保持打开');
  await cdp.detach();

  // (b) 反向 Shift+Tab 与正向 Tab 完整焦点陷阱循环校验
  await page.focus(tid('save-reflection-memory-close'));
  await page.keyboard.down('Shift');
  await page.keyboard.press('Tab');
  await page.keyboard.up('Shift');
  const shiftTabTarget = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null);
  assert.equal(shiftTabTarget, 'save-reflection-memory-submit', 'Shift+Tab 从首个可聚焦元素应循环到最后一个提交按钮');

  await page.keyboard.press('Tab');
  const forwardTabTarget = await page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null);
  assert.equal(forwardTabTarget, 'save-reflection-memory-close', '正向 Tab 从最后一个可聚焦元素应循环回第一个关闭按钮');

  // (c) 非组合态 Esc 关闭弹窗并把焦点返还给原触发按钮
  await page.keyboard.press('Escape');
  await page.waitForFunction((s) => !document.querySelector(s), {}, memoryModal);
  await page.waitForFunction(
    (s) => {
      const el = document.querySelector(s);
      return Boolean(el && document.activeElement === el);
    },
    {},
    openSaveMemoryBtn
  );
  console.log('✓ [11/12] Esc、正向 Tab、反向 Shift+Tab 焦点循环、关闭后焦点返还及中文 IME 组合输入保护全部通过');

  // ==================== 四组主题与尺寸视觉及交互验收 + 真实 PNG 截图 ====================
  await click(openSaveMemoryBtn);
  await find(memoryModal);
  const themeSamples = {};
  const visualReport = [];
  for (const theme of ['dark', 'paper']) {
    await switchTheme(theme);
    for (const [width, height, modeLabel] of [[1360, 900, 'desktop'], [390, 844, 'mobile']]) {
      await page.setViewport({ width, height });
      await page.evaluate(async () => {
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const targets = [
          document.querySelector('[data-testid="save-reflection-memory-overlay"]'),
          document.querySelector('[data-testid="save-reflection-memory-modal"]'),
        ].filter(Boolean);
        const anims = targets.flatMap((el) => el.getAnimations?.() ?? []);
        await Promise.allSettled(anims.map((a) => a.finished));
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      });

      const metrics = await inspectModalVisuals(theme, width, height);
      visualReport.push(metrics);

      assert.equal(metrics.htmlTheme, theme);
      assert.equal(metrics.v2RootTheme, theme);
      assert.equal(metrics.colorScheme, theme === 'dark' ? 'dark' : 'light');
      assert.equal(metrics.overlayPosition, 'fixed');
      assert.equal(metrics.overlayCoversViewport, true, `${modeLabel} overlayCoversViewport ${theme}: ${JSON.stringify(metrics)}`);
      assert.equal(metrics.zOrderValid, true, `${modeLabel} zOrderValid ${theme}: overlayZ=${metrics.overlayZ}, navZ=${metrics.navZ}`);
      assert.equal(metrics.panelNotCoveredAtCenter, true, `${modeLabel} panelNotCoveredAtCenter ${theme}`);
      assert.equal(metrics.rootOverflow, false, `${modeLabel} rootOverflow ${theme}: ${JSON.stringify(metrics.panelRect)}`);
      assert.equal(metrics.panelHorizontalOverflow, false, `${modeLabel} panelHorizontalOverflow ${theme}: ${JSON.stringify(metrics.panelRect)}`);
      assert.equal(metrics.panelFits, true, `${modeLabel} panelFits ${theme}: ${JSON.stringify(metrics.panelRect)}`);
      assert.equal(metrics.footInViewport, true, `${modeLabel} footInViewport ${theme}: ${JSON.stringify(metrics.panelRect)}`);
      assert.equal(metrics.bodyOverflowY === 'auto' || metrics.bodyOverflowY === 'scroll', true, `${modeLabel} bodyOverflowY ${theme}`);
      if (metrics.canScrollBody) {
        assert.equal(metrics.scrollVerified, true, `${modeLabel} body scrollVerified ${theme}`);
      }
      // 关键文字 WCAG AA 对比度校验 (>= 4.5)
      for (const key of ['heading', 'lead', 'label', 'titleInput', 'contentInput', 'submitBtn', 'cancelBtn']) {
        assert.ok(
          metrics.contrasts[key] >= 4.5,
          `${modeLabel} ${theme} ${key} 对比度不足 4.5:1 (实测 ${metrics.contrasts[key]})`
        );
      }

      if (modeLabel === 'desktop') {
        themeSamples[theme] = metrics;
        await assertButtonInteractive(tid('save-reflection-memory-submit'), `desktop submit ${theme}`, 32);
        await assertButtonInteractive(tid('save-reflection-memory-cancel'), `desktop cancel ${theme}`, 32);
        await assertButtonInteractive(tid('save-reflection-memory-close'), `desktop close ${theme}`, 30);
      } else {
        await assertButtonInteractive(tid('save-reflection-memory-submit'), `mobile submit ${theme}`, 40);
        await assertButtonInteractive(tid('save-reflection-memory-cancel'), `mobile cancel ${theme}`, 40);
        await assertButtonInteractive(tid('save-reflection-memory-close'), `mobile close ${theme}`, 40);
      }

      if (screenshotDir) {
        const filePath = path.join(screenshotDir, `modal-${width}x${height}-${theme}.png`);
        await page.screenshot({ path: filePath, fullPage: false });
        savedScreenshots.push(filePath);
      }
    }
  }
  assert.notEqual(themeSamples.dark.panelBg, themeSamples.paper.panelBg, '深浅主题面板背景色未区分');
  assert.notEqual(themeSamples.dark.panelColor, themeSamples.paper.panelColor, '深浅主题面板文字色未区分');
  assert.notEqual(themeSamples.dark.overlayBg, themeSamples.paper.overlayBg, '深浅主题遮罩背景色未区分');

  // 在 390px 手机端实际点击「取消」验证按钮真实可操作
  await click(tid('save-reflection-memory-cancel'));
  await page.waitForFunction((s) => !document.querySelector(s), {}, memoryModal);
  await page.setViewport({ width: 1360, height: 900 });
  await switchTheme('dark');
  console.log('✓ [视觉验收] 四组主题与尺寸（1360×900 & 390×844 · dark/paper）排版/层级/遮罩/滚动/对比度/可达性全部达标');
  console.log('  视觉指标摘要:', JSON.stringify(visualReport.map((m) => ({
    viewport: m.viewport,
    theme: m.theme,
    z: `${m.overlayZ}>${m.navZ}`,
    scroll: m.canScrollBody ? `scrollable:${m.scrollVerified}` : 'fits',
    contrasts: m.contrasts,
  }))));
  if (savedScreenshots.length > 0) {
    console.log('  已保留真实浏览器截图:', JSON.stringify(savedScreenshots));
  }

  // ==================== 8 & 9. 模拟保存失败保留全部输入 + Ctrl+Enter 与连击防重复提交 ====================
  await click(openSaveMemoryBtn);
  await find(memoryModal);
  await set(tid('save-reflection-memory-title'), '我的阅读习惯');
  await set(tid('save-reflection-memory-content'), reflection);
  let interceptedCount = 0;
  let mode = 'fail';
  onIntercept = async (req) => {
    try {
      const pathname = new URL(req.url()).pathname;
      if (pathname === '/api/memories' && req.method() === 'POST') {
        interceptedCount += 1;
        if (mode === 'fail') {
          await req.respond({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'internal_error', message: '模拟保存失败以验证保留输入' }),
          });
          return;
        }
        if (mode === 'delay') {
          await new Promise((r) => setTimeout(r, 350));
          await req.continue();
          return;
        }
      }
      await req.continue();
    } catch {
      // 页面跳转或关闭时忽略已失效请求
    }
  };
  await page.setRequestInterception(true);
  interceptionEnabled = true;
  page.on('request', onIntercept);

  expectSimulatedMemoryFailures = 1;
  await click(tid('save-reflection-memory-submit'));
  await text('模拟保存失败以验证保留输入', tid('save-reflection-memory-error'));
  assert.equal(expectSimulatedMemoryFailures, 0, '预期应恰好收到 1 次模拟 500 响应');
  assert.equal(await page.$eval(tid('save-reflection-memory-title'), (e) => e.value), '我的阅读习惯');
  assert.equal(await page.$eval(tid('save-reflection-memory-content'), (e) => e.value), reflection);
  assert.equal(await page.$eval(tid('save-reflection-memory-source'), (e) => e.value), source);
  console.log('✓ [8/12] 模拟保存失败后弹窗完整保留标题、内容与来源并展示可读错误');

  interceptedCount = 0;
  mode = 'delay';
  await page.focus(tid('save-reflection-memory-content'));
  await page.keyboard.down('Control');
  await page.keyboard.press('Enter');
  await page.keyboard.up('Control');
  await page.evaluate(() => {
    const btn = document.querySelector('[data-testid="save-reflection-memory-submit"]');
    btn?.click();
    btn?.click();
  });
  await find(tid('diary-view-saved-memory-link'));
  assert.equal(interceptedCount, 1);

  page.off('request', onIntercept);
  onIntercept = null;
  await page.setRequestInterception(false);
  interceptionEnabled = false;

  const memoriesAfterSave = (await read('/memories?limit=20')).items;
  const matchedMemories = memoriesAfterSave.filter((m) => m.title === '我的阅读习惯');
  assert.equal(matchedMemories.length, 1, '后端数据库应恰好写入 1 条个人记忆');
  const savedMemoryId = matchedMemories[0].id;
  console.log(`✓ [9/12] Ctrl+Enter + 连续点击防重复提交通过（interceptedCount=1, memoryId=${savedMemoryId}）`);

  // ==================== 6 & 7. 手动保存跳详情 + 后端重启持久化与回溯同一行动 ====================
  await click(tid('diary-view-saved-memory-link'));
  await text('我的阅读习惯');
  await find(tid('memory-item-detail') + ' a[href="/attempt/' + todo.id + '"]');
  const urlBeforeRestart = page.url();
  assert.equal(urlBeforeRestart.includes(savedMemoryId), true, `应跳转到对应记忆详情 focus=${savedMemoryId}`);

  const beforeRestart = { pid: server.pid, instanceId: server.instanceId, port: server.port };
  await server.restart();
  lifecycleEvidence.restartedServerPid = server.pid;
  assert.notEqual(server.pid, beforeRestart.pid);
  assert.notEqual(server.instanceId, beforeRestart.instanceId);
  assert.equal(server.port >= DYNAMIC_LOOPBACK_PORT_MIN && server.port <= DYNAMIC_LOOPBACK_PORT_MAX, true);

  await go('/memories');
  await page.waitForFunction(() => Boolean(
    document.querySelector('.login-card') || document.querySelector('[data-testid="memory-stats-strip"]')
  ));
  if (await page.$('.login-card')) {
    await set('.login-card [type=text]', username);
    await set('.login-card [type=password]', password);
    await click('.login-submit');
  }
  await find(tid('memory-stats-strip'));
  const memoriesAfterRestart = (await read('/memories?limit=20')).items;
  const persisted = memoriesAfterRestart.find((m) => m.id === savedMemoryId);
  assert.ok(persisted, '重启后后端应仍持久化原 memoryId');
  assert.equal(persisted.content, reflection);
  await text('我的阅读习惯');
  await click(tid('memory-item-toggle'));
  await text(reflection);
  await click(tid('memory-item-detail') + ' a[href="/attempt/' + todo.id + '"]');
  const resultSelector = 'textarea[aria-label="结果文本"]';
  await find(resultSelector);
  await page.waitForFunction(
    (sel, expected) => document.querySelector(sel)?.value === expected,
    {},
    resultSelector,
    expectedResultText
  );
  console.log(
    `✓ [6&7/12] 持久化与回溯通过：memoryId=${savedMemoryId}, sourceRef=${source}, `
    + `beforeRestart(pid=${beforeRestart.pid}, port=${beforeRestart.port}) -> afterRestart(pid=${server.pid}, port=${server.port})，成功跳回同一行动并读取结果文本`
  );

  // ==================== 10. 无来源时正确引导，绝不自动创建念头或记忆 ====================
  const emptyDate = await page.evaluate(() => {
    const d = new Date(Date.now() - 86400_000 * 3);
    return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(d);
  });
  const beforeCaptureCount = (await read('/captures')).captures.length;
  const beforeMemoryCount = (await read('/memories?limit=50')).items.length;
  await go('/diary?view=daily&date=' + encodeURIComponent(emptyDate));
  await set(diary + ' textarea[rows="4"]', '空日期的独立反思');
  await press('确认此篇日记', diary);
  await find(openSaveMemoryBtn);
  await click(openSaveMemoryBtn);
  await find(tid('save-reflection-memory-no-source'));
  assert.equal(await page.$eval(tid('save-reflection-memory-submit'), (e) => e.disabled), true);
  await click(tid('save-reflection-memory-guide-sync'));
  await page.waitForFunction((s) => !document.querySelector(s), {}, memoryModal);
  await page.waitForFunction(
    (s) => {
      const el = document.querySelector(s);
      return Boolean(el && document.activeElement === el);
    },
    {},
    tid('diary-sync-capture-btn')
  );
  assert.equal((await read('/captures')).captures.length, beforeCaptureCount, '无来源引导绝不得自动创建念头');
  assert.equal((await read('/memories?limit=50')).items.length, beforeMemoryCount, '无来源引导绝不得自动创建记忆');
  console.log('✓ [10/12] 无可用来源时禁用提交并引导手动另存为念头，异步焦点稳定落至引导按钮，念头与记忆计数零新增');

  const signedOut = await page.evaluate(async () => (await fetch('/api/session/destroy', { method: 'POST' })).status);
  assert.equal(signedOut, 200);
  await page.reload({ waitUntil: 'networkidle2' });
  await find('.login-card');
  assert.deepEqual(errors, []);
  console.log('✓ 注销后私有页面再次要求登录，全程无脚本或服务端 5xx 异常');
} catch (err) {
  mainError = err;
  if (page && !page.isClosed()) {
    console.error(await page.evaluate(() => document.body.innerText.slice(-950)).catch(() => ''));
  }
} finally {
  const cleanupErrors = [];
  if (page && !page.isClosed()) {
    if (onIntercept) {
      try { page.off('request', onIntercept); } catch (err) { cleanupErrors.push(err); }
      onIntercept = null;
    }
    if (interceptionEnabled) {
      try { await page.setRequestInterception(false); } catch (err) { cleanupErrors.push(err); }
      interceptionEnabled = false;
    }
  }
  let browserStillActive = false;
  const browserProc = browser?.process?.() ?? null;
  try {
    await browser?.close();
  } catch (err) {
    cleanupErrors.push(new Error('关闭浏览器失败: ' + (err?.message ?? String(err)), { cause: err }));
  }
  // 无论 browser.close() 是否抛出异常，均显式确认 Chrome 进程树已经退出，防止残留句柄锁死临时目录
  if (browserProc) {
    try {
      await stopChildTree(browserProc, {
        tmpDir: server?.tmpDir ?? null,
        testRoot: server?.testRoot ?? null,
      });
    } catch (stopErr) {
      browserStillActive = true;
      cleanupErrors.push(
        new Error('确认浏览器进程树退出失败，已禁止删除仍在使用的临时目录: ' + (stopErr?.message ?? String(stopErr)), {
          cause: stopErr,
        })
      );
    }
  }
  try {
    await server?.close({ preserveDirs: browserStillActive });
  } catch (err) {
    cleanupErrors.push(new Error('关闭隔离测试服务失败: ' + (err?.message ?? String(err)), { cause: err }));
  }

  const testRootExists = lifecycleEvidence.testRoot ? fs.existsSync(lifecycleEvidence.testRoot) : false;
  const sourceDirExists = lifecycleEvidence.sourceDir ? fs.existsSync(lifecycleEvidence.sourceDir) : false;
  console.log(
    '[e2e_schedule_diary] 清理核验:',
    JSON.stringify({
      ...lifecycleEvidence,
      testRootCleaned: !testRootExists,
      sourceDirCleaned: !sourceDirExists,
      cleanupErrorCount: cleanupErrors.length,
    })
  );

  if (mainError) {
    if (cleanupErrors.length > 0) {
      console.error('[e2e_schedule_diary] 资源清理亦出现异常：', cleanupErrors);
    }
    throw mainError;
  }
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, 'E2E 资源清理失败');
  }
}
