// 已构建的 Web 客户端 + 合成账号 + 独占的临时工作区，不读取本机已有记录。
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { enforceEntryGate } from './lib/testCommandGate.mjs';

// 使用仓库统一的测试入口清单，在加载浏览器或创建测试工作区之前检查。
const gate = enforceEntryGate({ entryFile: 'scripts/e2e_schedule_diary.mjs', argv: process.argv.slice(2) });
if (gate.exitCode !== 0) process.exit(gate.exitCode);
const { default: puppeteer } = await import('puppeteer-core');
const { startIsolatedWeb } = await import('./lib/isolatedWeb.mjs');

const tid = (name) => '[data-testid="' + name + '"]';
const username = 'schedule-test';
const password = randomUUID();
const server = await startIsolatedWeb(Number(process.env.SHINIAN_SCHEDULE_TEST_PORT || '3592'), {
  SHINIAN_REQUIRE_LOGIN: '1', SHINIAN_OWNER_USERNAME: username, SHINIAN_OWNER_PASSWORD: password,
});
let browser, page;
const errors = [];
try {
  browser = await puppeteer.launch({
    executablePath: process.env.SHINIAN_CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    headless: true,
    args: ['--disable-background-networking'],
  });
  page = await browser.newPage();
  page.setDefaultTimeout(9000);
  await page.setViewport({ width: 1360, height: 900 });
  await page.emulateTimezone('Asia/Shanghai');
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('response', (r) => { if (r.status() >= 500) errors.push([r.status(), r.url()]); });
  const go = (path) => page.goto(server.base + path, { waitUntil: 'networkidle2' });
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
  async function read(path) {
    const result = await page.evaluate(async (path) => {
      const res = await fetch('/api' + path);
      return { status: res.status, data: await res.json() };
    }, path);
    assert.equal(result.status, 200, path);
    return result.data;
  }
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
  console.log('✓ 受保护的工作区拒绝错误口令，正确口令可进入');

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
  console.log('✓ 念头加入今日待办后跨午夜排期，沿用同一条行动');

  await scheduleAt('23:40');
  await text('仍然按此时段保存', panel);
  await press('取消', panel);
  assert.equal((await attempts()).length, 1);
  await scheduleAt('23:40');
  await press('仍然按此时段保存', panel);
  await text('次日 00:40', receipt);
  assert.equal((await attempts()).length, 2);
  console.log('✓ 从念头直接排期可取消冲突，也可确认重叠');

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
  console.log('✓ 日程页取消无残留，确认后刷新仍可找到安排');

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
  console.log('✓ 修改跨午夜日程备注会提示冲突并保留原有时长');

  await go('/attempt/' + todo.id);
  await press('已完成', '[aria-label="行动状态"]');
  await set('textarea[aria-label="结果文本"]', '完成第一章的阅读笔记');
  await press('达成');
  await press('保存');
  await page.waitForFunction(() => document.querySelector('[data-testid="attempt-future-schedules"]') ||
    document.querySelector('[data-testid="attempt-save-status"]')?.innerText.includes('已保存'));
  if (await page.$(tid('attempt-future-schedules'))) await press('保留安排并保存', tid('attempt-future-schedules'));
  await text('已保存', tid('attempt-save-status'));
  assert.equal((await read('/attempts/' + todo.id)).attempt.state, 'done');

  await go('/diary');
  await press('打开今日日记');
  const reflection = '把每章拆成短任务更容易坚持';
  const diary = '[aria-label="每日手写正文与个人反思"]';
  await set(diary + ' textarea[rows="7"]', '完成跨夜阅读笔记，复查了结果。');
  await set(diary + ' textarea[rows="4"]', reflection);
  await press('确认此篇日记', diary);
  await text('已确认 · v1');
  await text('已确认保存为正式版本');
  await page.reload({ waitUntil: 'networkidle2' });
  await text(reflection, diary);
  console.log('✓ 完成行动并确认日记，刷新后保留个人反思');

  await go('/memories');
  await click(tid('memory-new-btn'));
  const source = 'attempt:' + todo.id;
  await find(tid('memory-create-source'));
  await page.waitForFunction((s, v) => [...document.querySelector(s).options].some((o) => o.value === v),
    {}, tid('memory-create-source'), source);
  await page.select(tid('memory-create-source'), source);
  await set(tid('memory-create-title'), '我的阅读习惯');
  await set(tid('memory-create-content'), reflection);
  await click(tid('memory-create-submit'));
  await text('已由服务端确认保存', tid('memory-notice'));
  await page.reload({ waitUntil: 'networkidle2' });
  await text('我的阅读习惯');
  await click(tid('memory-item-toggle'));
  await text(reflection);
  await find(tid('memory-item-detail') + ' a[href="/attempt/' + todo.id + '"]');
  console.log('✓ 将反思作为个人记忆保存，刷新后能追溯到原行动');

  const signedOut = await page.evaluate(async () => (await fetch('/api/session/destroy', { method: 'POST' })).status);
  assert.equal(signedOut, 200);
  await page.reload({ waitUntil: 'networkidle2' });
  await find('.login-card');
  assert.deepEqual(errors, []);
  console.log('✓ 注销后私有页面再次要求登录，全程无脚本或服务端异常');
} catch (err) {
  if (page && !page.isClosed()) console.error(await page.evaluate(() => document.body.innerText.slice(-950)).catch(() => ''));
  throw err;
} finally {
  await browser?.close();
  await server.close();
}
