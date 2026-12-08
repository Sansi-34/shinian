/**
 * scripts/e2e_desktop_boot_003b_capture_ui.mjs
 * SHINIAN DESKTOP-BOOT-003B-UI · 任务二（D2）真实 UI 念头输入验收脚本（待授权后执行）
 *
 * 硬约束（依据 REAUDIT-BOOT-003 §4 D2 & AG-BOOT-02）：
 *  1. 严禁使用页内 `fetch` 代替 UI 表单写入操作；所有创建、重试、恢复、导航均经真实键盘/点击事件驱动；
 *  2. 任一关键控件缺失、不可点击或 UI 提交失败直接判 FAIL（退出码 1），绝不回落 API；
 *  3. 仅允许连接本地回环地址（127.0.0.1 / localhost）的已授权隔离合成桌面实例，拒绝任何远程地址；
 *  4. 仅使用合成测试文本，不读取真实用户数据，不输出令牌或主密钥；
 *  5. 本脚本未经授权不得在整改阶段擅自运行；请在 BOOT-004 授权隔离窗口内手动执行。
 *
 * 用法示例（在已授权启动隔离合成桌面实例后）：
 *   node scripts/e2e_desktop_boot_003b_capture_ui.mjs \
 *     --cdp-url=http://127.0.0.1:9222 \
 *     --evidence-dir=D:\shinian-boot-004\evidence-ui \
 *     --phase=create
 *
 * 重启同一隔离 Vault 后核验持久化：
 *   node scripts/e2e_desktop_boot_003b_capture_ui.mjs \
 *     --cdp-url=http://127.0.0.1:9222 \
 *     --evidence-dir=D:\shinian-boot-004\evidence-ui \
 *     --phase=after-restart \
 *     --expect-capture-id=<id> \
 *     --expect-text="<text>"
 */

import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

/* ==========================================================================
 * 1. 参数解析与本地回环安全守卫
 * ========================================================================== */

function parseArgs(argv) {
  const out = {};
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue;
    const eq = raw.indexOf('=');
    if (eq === -1) {
      out[raw.slice(2)] = true;
    } else {
      out[raw.slice(2, eq)] = raw.slice(eq + 1);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const CDP_URL = String(args['cdp-url'] || process.env.SHINIAN_DESKTOP_CDP_URL || 'http://127.0.0.1:9222');
const PHASE = String(args['phase'] || 'create'); // create | after-restart
const EVIDENCE_DIR = args['evidence-dir'] ? path.resolve(String(args['evidence-dir'])) : null;
const VERIFY_SETTINGS_FAILURE = Boolean(args['verify-settings-failure']);
const EXPECT_CAPTURE_ID = args['expect-capture-id'] ? String(args['expect-capture-id']) : null;
const EXPECT_TEXT = args['expect-text'] ? String(args['expect-text']) : null;
const TIMEOUT_MS = Number(args['timeout-ms'] || 15000);

function assertLoopbackUrl(rawUrl, label) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${label} 非法 URL：${rawUrl}`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`${label} 仅允许 http 协议（拒绝 ${parsed.protocol}）`);
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error(`${label} 仅允许本地回环地址（拒绝 ${parsed.hostname}）`);
  }
  return parsed;
}

assertLoopbackUrl(CDP_URL, '--cdp-url');

if (EVIDENCE_DIR) {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
}

/* ==========================================================================
 * 2. 结构化断言与证据采集（脱敏，绝不打印令牌/主密钥）
 * ========================================================================== */

const results = [];
const networkEvents = [];
const pageErrors = [];
let failedCount = 0;

function record(name, ok, detail = '') {
  const entry = {
    at: new Date().toISOString(),
    name,
    status: ok ? 'PASS' : 'FAIL',
    detail,
  };
  results.push(entry);
  if (!ok) failedCount += 1;
  console.log(`${entry.status.padEnd(4)}  ${name}${detail ? ` — ${detail}` : ''}`);
}

function assertStep(name, cond, detail = '') {
  record(name, Boolean(cond), detail);
  if (!cond) {
    throw new Error(`断言失败：${name}${detail ? `（${detail}）` : ''}`);
  }
}

async function saveShot(page, name) {
  if (!EVIDENCE_DIR) return null;
  const target = path.join(EVIDENCE_DIR, name);
  await page.screenshot({ path: target, fullPage: false });
  console.log(`SHOT  ${target}`);
  return target;
}

function writeReport(extra = {}) {
  const summary = {
    generatedAt: new Date().toISOString(),
    phase: PHASE,
    cdpOrigin: new URL(CDP_URL).origin,
    passed: results.filter((r) => r.status === 'PASS').length,
    failed: failedCount,
    pageErrors,
    networkReconcileCount: networkEvents.length,
    networkEvents,
    results,
    ...extra,
  };
  if (EVIDENCE_DIR) {
    const outPath = path.join(EVIDENCE_DIR, `capture-ui-${PHASE}.json`);
    fs.writeFileSync(outPath, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(`JSON  ${outPath}`);
  }
  return summary;
}

/* ==========================================================================
 * 3. 选择器清单（全部基于真实 DOM data-testid 与可访问性属性）
 * ========================================================================== */

const SEL = {
  statusPill: '[data-testid="desktop-runtime-status-pill"]',
  railVaultAlert: '[data-testid="rail-vault-alert"]',
  textarea: '[data-testid="home-composer-textarea"]',
  quickCaptureToggle: '[data-testid="home-quick-capture-toggle"]',
  sendBtn: '[data-testid="home-send-btn"]',
  savedCard: '[data-testid="home-capture-saved-card"]',
  errorCard: '[data-testid="home-capture-error-card"]',
  savedNotice: '[data-testid="home-capture-saved-notice"]',
  captureError: '[data-testid="home-capture-error"]',
  retryBtn: '[data-testid="home-capture-retry-btn"]',
  restoreBtn: '[data-testid="home-capture-restore-btn"]',
  openDetailLink: '[data-testid="home-capture-open-detail"]',
  turnUserText: '[data-testid="home-turn-user-text"]',
  sidebarCaptureItem: '[data-testid="home-sidebar-capture-item"]',
  detailText: '[data-testid="capture-detail-text"]',
};

async function findDesktopAppPage(browser) {
  const pages = await browser.pages();
  for (const page of pages) {
    const url = page.url();
    if (/^http:\/\/127\.0\.0\.1:\d+\//.test(url)) {
      return page;
    }
  }
  throw new Error(`未找到已加载本地 Core 页面（http://127.0.0.1:<port>/）的窗口，当前页面数=${pages.length}`);
}

/* ==========================================================================
 * 4. 阶段前置：D1 顶栏与只读桌面状态契约核验
 * ========================================================================== */

async function verifyDesktopHeaderAndState(page) {
  const stateSnapshot = await page.evaluate(async () => {
    const bridge = window.shinianDesktop;
    if (!bridge || typeof bridge.getDesktopState !== 'function') {
      return { bridgeAvailable: false };
    }
    const state = await bridge.getDesktopState();
    return {
      bridgeAvailable: true,
      runtimeMode: state.runtimeMode,
      offlineOnly: state.offlineOnly,
      generation: state.generation,
      workspaceInitState: state.workspace?.initState ?? null,
      hasVault: Boolean(state.workspace?.vault?.vaultId),
      workspaceError: state.workspace?.error ? state.workspace.error.code : null,
      coreState: state.core?.state ?? null,
      coreHasLastErrorField: Boolean(state.core && 'lastError' in state.core),
      coreLastErrorIsUndefined: Boolean(state.core && state.core.lastError === undefined),
      coreLastErrorCode: state.core?.lastError ? state.core.lastError.code : null,
      coreRecoveredErrorCode: state.core?.lastRecoveredError ? state.core.lastRecoveredError.code : null,
      coreHasInstanceId: typeof state.core?.instanceId === 'string' && state.core.instanceId.length > 0,
      keyDegraded: Boolean(
        state.keyProtection && (state.keyProtection.degraded || state.keyProtection.backend === 'none')
      ),
    };
  });

  assertStep('桌面桥接 getDesktopState 可用', stateSnapshot.bridgeAvailable === true);
  assertStep(
    'DesktopState 处于桌面就绪态',
    stateSnapshot.runtimeMode === 'desktop' &&
      stateSnapshot.workspaceInitState === 'ready' &&
      stateSnapshot.coreState === 'ready' &&
      stateSnapshot.hasVault === true,
    JSON.stringify(stateSnapshot)
  );
  assertStep(
    'core.lastError 字段已按契约对齐（不为 undefined）',
    stateSnapshot.coreHasLastErrorField === true && stateSnapshot.coreLastErrorIsUndefined === false,
    `hasField=${stateSnapshot.coreHasLastErrorField}, isUndefined=${stateSnapshot.coreLastErrorIsUndefined}`
  );

  await page.waitForSelector(SEL.statusPill, { visible: true, timeout: TIMEOUT_MS });
  const headerInfo = await page.evaluate(
    ({ pillSel, railAlertSel }) => {
      const pill = document.querySelector(pillSel);
      const railAlert = document.querySelector(railAlertSel);
      return {
        text: pill?.textContent?.trim() ?? '',
        kind: pill?.getAttribute('data-status-kind') ?? '',
        tone: pill?.getAttribute('data-status-tone') ?? '',
        coreState: pill?.getAttribute('data-core-state') ?? '',
        railAlertVisible: Boolean(railAlert),
      };
    },
    { pillSel: SEL.statusPill, railAlertSel: SEL.railVaultAlert }
  );

  assertStep(
    'D1 顶栏在 ready 态不误报核心异常',
    headerInfo.tone !== 'error' &&
      headerInfo.kind !== 'start_failed' &&
      headerInfo.kind !== 'disconnected' &&
      !headerInfo.text.includes('异常') &&
      !headerInfo.text.includes('失败'),
    JSON.stringify(headerInfo)
  );

  if (!stateSnapshot.keyDegraded) {
    assertStep(
      'D1 Rail 在无故障且密钥未降级时不显示异常告警',
      headerInfo.railAlertVisible === false,
      `railAlertVisible=${headerInfo.railAlertVisible}`
    );
  }

  return { stateSnapshot, headerInfo };
}

/* ==========================================================================
 * 5. 阶段 A：真实 UI 创建念头 + 失败反馈 + 放回修改 + 重试保存
 * ========================================================================== */

async function ensureDirectCaptureMode(page) {
  await page.waitForSelector(SEL.textarea, { visible: true, timeout: TIMEOUT_MS });
  await page.waitForSelector(SEL.quickCaptureToggle, { visible: true, timeout: TIMEOUT_MS });

  const initialPressed = await page.$eval(SEL.quickCaptureToggle, (el) => el.getAttribute('aria-pressed'));
  record('检查初始直记念头模式 aria-pressed', true, `initial aria-pressed=${String(initialPressed)}`);

  if (initialPressed !== 'true') {
    await page.click(SEL.quickCaptureToggle);
    await page.waitForFunction(
      (sel) => document.querySelector(sel)?.getAttribute('aria-pressed') === 'true',
      { timeout: TIMEOUT_MS },
      SEL.quickCaptureToggle
    );
  }

  const finalPressed = await page.$eval(SEL.quickCaptureToggle, (el) => el.getAttribute('aria-pressed'));
  assertStep('已确认处于直记念头模式（aria-pressed=true）', finalPressed === 'true');
  return { initialPressed };
}

async function clearAndTypeTextarea(page, text) {
  await page.click(SEL.textarea);
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  await page.keyboard.type(text, { delay: 12 });

  const actualValue = await page.$eval(SEL.textarea, (el) => el.value);
  assertStep('真实键盘输入已写入首页输入框', actualValue === text, `len=${actualValue.length}`);
}

async function runCreateAndFailureVerification(page) {
  const origin = new URL(page.url()).origin;
  const stamp = Date.now();
  const primaryText = `BOOT-003B 合成直记念头（真实 UI 输入验证 ${stamp}）`;
  const failureText = `BOOT-003B 合成失败重试念头（真实 UI 失败反馈验证 ${stamp}）`;

  // 仅注册只读网络对账监听器（绝不发起页内 fetch）
  let pendingCaptureResponse = null;
  page.on('request', (req) => {
    if (req.url().startsWith(`${origin}/api/captures`) && req.method() === 'POST') {
      networkEvents.push({
        at: new Date().toISOString(),
        phase: 'request',
        method: req.method(),
        url: req.url(),
      });
    }
  });
  page.on('response', async (res) => {
    if (res.url().startsWith(`${origin}/api/captures`) && res.request().method() === 'POST') {
      let captureId = null;
      try {
        const json = await res.json();
        captureId = json?.capture?.id ?? null;
      } catch {
        /* ignore non-json */
      }
      const ev = {
        at: new Date().toISOString(),
        phase: 'response',
        status: res.status(),
        url: res.url(),
        captureId,
      };
      networkEvents.push(ev);
      if (pendingCaptureResponse) {
        const resolve = pendingCaptureResponse;
        pendingCaptureResponse = null;
        resolve(ev);
      }
    }
  });

  // 确保位于首页 `/`
  if (new URL(page.url()).pathname !== '/') {
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  }

  const headerCheck = await verifyDesktopHeaderAndState(page);
  await saveShot(page, '01-home-ready-header.png');

  await ensureDirectCaptureMode(page);

  // ---------- 用例 1：真实键盘输入 + 点击提交按钮 ----------
  const prevSavedCount = (await page.$$(SEL.savedCard)).length;
  await clearAndTypeTextarea(page, primaryText);

  const sendEnabled = await page.$eval(SEL.sendBtn, (el) => !el.disabled);
  assertStep('输入内容后发送按钮可点击', sendEnabled === true);

  const postResponsePromise = new Promise((resolve) => {
    pendingCaptureResponse = resolve;
  });

  await page.click(SEL.sendBtn);

  await page.waitForFunction(
    ({ sel, expectedCount }) => document.querySelectorAll(sel).length > expectedCount,
    { timeout: TIMEOUT_MS },
    { sel: SEL.savedCard, expectedCount: prevSavedCount }
  );

  const netEv = await Promise.race([
    postResponsePromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('等待 POST /api/captures 响应超时')), TIMEOUT_MS)),
  ]);

  assertStep(
    'UI 点击真实触发同源 POST /api/captures 成功',
    (netEv.status === 200 || netEv.status === 201) && Boolean(netEv.captureId),
    JSON.stringify(netEv)
  );

  const savedDom = await page.evaluate(
    ({ cardSel, noticeSel, detailSel }) => {
      const cards = Array.from(document.querySelectorAll(cardSel));
      const latest = cards[cards.length - 1];
      return {
        captureId: latest?.getAttribute('data-capture-id') ?? null,
        status: latest?.getAttribute('data-capture-status') ?? null,
        noticeText: latest?.querySelector(noticeSel)?.textContent?.trim() ?? '',
        hasDetailLink: Boolean(latest?.querySelector(detailSel)),
      };
    },
    { cardSel: SEL.savedCard, noticeSel: SEL.savedNotice, detailSel: SEL.openDetailLink }
  );

  assertStep(
    '首页念头卡片渲染保存成功并与返回 ID 对账一致',
    savedDom.captureId === netEv.captureId &&
      savedDom.status === 'saved' &&
      savedDom.noticeText.includes('已将这条念头保存到本地记录库') &&
      savedDom.hasDetailLink === true,
    JSON.stringify(savedDom)
  );

  const primaryCaptureId = savedDom.captureId;

  // 断言左侧「最近念头」列表显示该记录
  await page.waitForSelector(`${SEL.sidebarCaptureItem}[data-capture-id="${primaryCaptureId}"]`, {
    visible: true,
    timeout: TIMEOUT_MS,
  });
  const sidebarText = await page.$eval(
    `${SEL.sidebarCaptureItem}[data-capture-id="${primaryCaptureId}"]`,
    (el) => el.textContent?.trim() ?? ''
  );
  assertStep('左侧最近念头列表已显示新创建念头', sidebarText.includes(primaryText), sidebarText);
  await saveShot(page, '02-capture-created-via-ui.png');

  // 真实点击「打开念头详情 →」验证详情页显示
  const detailLinks = await page.$$(SEL.openDetailLink);
  assertStep('念头卡片存在可点击详情链接', detailLinks.length > 0);
  await detailLinks[detailLinks.length - 1].click();
  await page.waitForSelector(SEL.detailText, { visible: true, timeout: TIMEOUT_MS });
  const detailBody = await page.$eval(SEL.detailText, (el) => el.textContent?.trim() ?? '');
  assertStep(
    '点击打开详情页后正文与 UI 提交内容完全一致',
    detailBody === primaryText && page.url().includes(`/capture/${primaryCaptureId}`),
    `url=${page.url()}`
  );
  await saveShot(page, '03-capture-detail-via-ui.png');

  // ---------- 用例 2：失败反馈、原文保留、放回输入框与点击重试保存 ----------
  await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  await ensureDirectCaptureMode(page);

  let failOnceArmed = true;
  await page.setRequestInterception(true);
  const interceptHandler = (req) => {
    if (failOnceArmed && req.url().startsWith(`${origin}/api/captures`) && req.method() === 'POST') {
      failOnceArmed = false;
      void req.respond({
        status: 503,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({
          error: 'simulated_capture_write_failure',
          message: '合成验证：模拟本次写入失败（验证 UI 错误反馈与重试链路）',
        }),
      });
      return;
    }
    void req.continue();
  };
  page.on('request', interceptHandler);

  await clearAndTypeTextarea(page, failureText);
  await page.click(SEL.sendBtn);

  await page.waitForSelector(SEL.errorCard, { visible: true, timeout: TIMEOUT_MS });
  const errorDom = await page.evaluate(
    ({ cardSel, errSel, retrySel, restoreSel, userSel }) => {
      const card = document.querySelector(cardSel);
      const err = card?.querySelector(errSel);
      const userBubbles = Array.from(document.querySelectorAll(userSel)).map((n) => n.textContent?.trim() ?? '');
      return {
        status: card?.getAttribute('data-capture-status') ?? '',
        role: err?.getAttribute('role') ?? '',
        errorText: err?.textContent?.trim() ?? '',
        hasRetryBtn: Boolean(card?.querySelector(retrySel)),
        hasRestoreBtn: Boolean(card?.querySelector(restoreSel)),
        lastUserText: userBubbles[userBubbles.length - 1] ?? '',
      };
    },
    {
      cardSel: SEL.errorCard,
      errSel: SEL.captureError,
      retrySel: SEL.retryBtn,
      restoreSel: SEL.restoreBtn,
      userSel: SEL.turnUserText,
    }
  );

  assertStep(
    '写入失败时展示明确错误反馈并保留原文与操作按钮',
    errorDom.status === 'error' &&
      errorDom.role === 'alert' &&
      errorDom.errorText.length > 0 &&
      errorDom.hasRetryBtn &&
      errorDom.hasRestoreBtn &&
      errorDom.lastUserText === failureText,
    JSON.stringify(errorDom)
  );
  await saveShot(page, '04-capture-failure-feedback.png');

  // 验证「放回输入框修改」
  await page.click(SEL.restoreBtn);
  const restoredVal = await page.$eval(SEL.textarea, (el) => el.value);
  assertStep('点击「放回输入框修改」后原文准确回填', restoredVal === failureText);
  await clearAndTypeTextarea(page, '');

  // 关闭请求拦截，验证点击「重试保存」真实写入成功
  page.off('request', interceptHandler);
  await page.setRequestInterception(false);

  const retryResponsePromise = new Promise((resolve) => {
    pendingCaptureResponse = resolve;
  });
  await page.click(SEL.retryBtn);

  const retryEv = await Promise.race([
    retryResponsePromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('等待重试 POST /api/captures 响应超时')), TIMEOUT_MS)),
  ]);
  assertStep(
    '点击「重试保存」真实触发 POST /api/captures 并成功落库',
    (retryEv.status === 200 || retryEv.status === 201) && Boolean(retryEv.captureId),
    JSON.stringify(retryEv)
  );

  await page.waitForSelector(`${SEL.sidebarCaptureItem}[data-capture-id="${retryEv.captureId}"]`, {
    visible: true,
    timeout: TIMEOUT_MS,
  });
  await saveShot(page, '05-capture-retry-succeeded.png');

  // ---------- 用例 3（可选）：设置加载失败时离线首屏仍可直接记录 ----------
  let settingsFailureCaptureId = null;
  if (VERIFY_SETTINGS_FAILURE) {
    await page.setRequestInterception(true);
    const settingsFailHandler = (req) => {
      if (req.url().startsWith(`${origin}/api/ai/settings`) && req.method() === 'GET') {
        void req.respond({
          status: 500,
          contentType: 'application/json; charset=utf-8',
          body: JSON.stringify({ error: 'simulated_settings_unavailable' }),
        });
        return;
      }
      void req.continue();
    };
    page.on('request', settingsFailHandler);
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
    await page.waitForSelector(SEL.quickCaptureToggle, { visible: true, timeout: TIMEOUT_MS });
    const pressedWhenSettingsFailed = await page.$eval(SEL.quickCaptureToggle, (el) =>
      el.getAttribute('aria-pressed')
    );
    assertStep(
      '设置加载失败时离线首屏仍默认落到直记念头模式',
      pressedWhenSettingsFailed === 'true',
      `aria-pressed=${String(pressedWhenSettingsFailed)}`
    );

    const offlineText = `BOOT-003B 设置失败离线直记验证 ${stamp}`;
    await clearAndTypeTextarea(page, offlineText);
    const offlineRespPromise = new Promise((resolve) => {
      pendingCaptureResponse = resolve;
    });
    await page.click(SEL.sendBtn);
    const offlineEv = await Promise.race([
      offlineRespPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('等待离线直记响应超时')), TIMEOUT_MS)),
    ]);
    settingsFailureCaptureId = offlineEv.captureId;
    assertStep('设置接口 500 时首页仍可通过 UI 保存念头', Boolean(settingsFailureCaptureId));
    page.off('request', settingsFailHandler);
    await page.setRequestInterception(false);
    await saveShot(page, '06-capture-settings-fail-offline.png');
  }

  return {
    headerCheck,
    created: {
      primaryCaptureId,
      primaryText,
      retryCaptureId: retryEv.captureId,
      failureText,
      settingsFailureCaptureId,
    },
  };
}

/* ==========================================================================
 * 6. 阶段 B：重启后持久化核验（纯 UI 导航，不走页内 fetch）
 * ========================================================================== */

async function runAfterRestartVerification(page) {
  assertStep(
    '已传入重启核验目标参数 --expect-capture-id 与 --expect-text',
    Boolean(EXPECT_CAPTURE_ID && EXPECT_TEXT),
    `id=${String(EXPECT_CAPTURE_ID)}`
  );

  const origin = new URL(page.url()).origin;
  if (new URL(page.url()).pathname !== '/') {
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  }

  const headerCheck = await verifyDesktopHeaderAndState(page);
  const itemSel = `${SEL.sidebarCaptureItem}[data-capture-id="${EXPECT_CAPTURE_ID}"]`;
  await page.waitForSelector(itemSel, { visible: true, timeout: TIMEOUT_MS });
  const sidebarItemText = await page.$eval(itemSel, (el) => el.textContent?.trim() ?? '');
  assertStep('重启后首页侧栏仍显示该 UI 创建念头', sidebarItemText.includes(EXPECT_TEXT), sidebarItemText);
  await saveShot(page, '07-after-restart-home.png');

  await page.click(itemSel);
  await page.waitForSelector(SEL.detailText, { visible: true, timeout: TIMEOUT_MS });
  const detailBody = await page.$eval(SEL.detailText, (el) => el.textContent?.trim() ?? '');
  assertStep('重启后点击进入详情页正文完全一致', detailBody === EXPECT_TEXT);
  await saveShot(page, '08-after-restart-detail.png');

  return { headerCheck, verifiedCaptureId: EXPECT_CAPTURE_ID };
}

/* ==========================================================================
 * 7. 主入口
 * ========================================================================== */

async function main() {
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null });
  try {
    const page = await findDesktopAppPage(browser);
    page.on('pageerror', (err) => {
      pageErrors.push(err instanceof Error ? err.message : String(err));
    });

    let extra = {};
    if (PHASE === 'create') {
      extra = await runCreateAndFailureVerification(page);
    } else if (PHASE === 'after-restart') {
      extra = await runAfterRestartVerification(page);
    } else {
      throw new Error(`不支持的 --phase=${PHASE}（允许值：create | after-restart）`);
    }

    assertStep('全过程无未捕获前端页面异常（pageerror=0）', pageErrors.length === 0, pageErrors.join(' | '));
    writeReport(extra);

    if (failedCount > 0) {
      process.exitCode = 1;
    }
  } catch (err) {
    record('执行过程异常终止', false, err instanceof Error ? err.message : String(err));
    writeReport();
    process.exitCode = 1;
  } finally {
    await browser.disconnect();
  }
}

void main();
