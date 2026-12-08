/**
 * scripts/e2e_desktop_boot_003c_acceptance.mjs
 * SHINIAN DESKTOP-BOOT-003C-UI · 综合验收脚本（首页真实录入 + 失败反馈 + 原生目录选择 + 创建 Vault）
 *
 * 严格纪律（未经授权不得在整改阶段运行；须在授权隔离合成环境内显式执行）：
 *  1. 仅允许连接本地回环地址（127.0.0.1 / localhost），严禁连接任何远程环境；
 *  2. 严禁使用页内 `fetch` 代替 UI 表单写入操作；所有输入、点击、重试、导航均经真实 UI 事件驱动；
 *  3. 原生系统目录选择对话框（Windows IFileDialog / Electron showOpenDialog）不可伪造自动化：
 *     `--suite=native-vault` 采用「交互式人工点击原生对话框 + 机器前后磁盘/IPC/DOM 客观对账」模式；
 *     若在非交互终端调用则主动退出（code=2）并标明 `UNVERIFIED_REQUIRES_HUMAN_NATIVE_DIALOG`；
 *  4. 强制校验合成目标目录与隔离 userData 目录均位于仓库之外，且无符号链接/Junction，严禁读取真实用户数据；
 *  5. 绝不输出任何主密钥或回环令牌。
 *
 * 用法示例（须先获明确动态执行授权，并显式传入 --authorize-dynamic 或设置 SHINIAN_ACCEPTANCE_AUTHORIZED=1）：
 *   # 1. 首页真实录入 + 失败反馈 + 原文保留/放回输入框/点击重试 + 顶栏状态核验
 *   node scripts/e2e_desktop_boot_003c_acceptance.mjs `
 *     --authorize-dynamic `
 *     --suite=capture `
 *     --cdp-url=http://127.0.0.1:9222 `
 *     --evidence-dir=D:\shinian-boot-004\evidence-003c
 *
 *   # 2. 重启同一隔离 Vault 后核验 UI 录入记录持久化
 *   node scripts/e2e_desktop_boot_003c_acceptance.mjs `
 *     --authorize-dynamic `
 *     --suite=capture --phase=after-restart `
 *     --cdp-url=http://127.0.0.1:9222 `
 *     --evidence-dir=D:\shinian-boot-004\evidence-003c `
 *     --expect-capture-id=<id> --expect-text="<text>"
 *
 *   # 3. 原生目录选择（取消选择 + 创建新 Vault）人机协同客观取证（需交互式终端）
 *   node scripts/e2e_desktop_boot_003c_acceptance.mjs `
 *     --authorize-dynamic `
 *     --suite=native-vault `
 *     --cdp-url=http://127.0.0.1:9222 `
 *     --target-vault-dir=D:\shinian-boot-004\vault-native-new `
 *     --user-data-dir=D:\shinian-boot-004\userdata `
 *     --evidence-dir=D:\shinian-boot-004\evidence-003c `
 *     --trigger=in-app
 *
 *   # 4. 工作空间生命周期 UI 安全门禁核验（零倒计时、零强制解锁、安全返回选择入口）
 *   node scripts/e2e_desktop_boot_003c_acceptance.mjs `
 *     --authorize-dynamic `
 *     --suite=lifecycle-ui `
 *     --cdp-url=http://127.0.0.1:9222 `
 *     --evidence-dir=D:\shinian-boot-004\evidence-003c
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as inputStream, stdout as outputStream } from 'node:process';
import puppeteer from 'puppeteer-core';

/* ==========================================================================
 * 1. 参数与安全边界守卫（仅回环、隔离合成目录、零远程访问）
 * ========================================================================== */

function parseArgs(argv) {
  const out = {};
  for (const raw of argv) {
    if (!raw.startsWith('--')) continue;
    const eq = raw.indexOf('=');
    if (eq === -1) out[raw.slice(2)] = true;
    else out[raw.slice(2, eq)] = raw.slice(eq + 1);
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
const AUTHORIZED_DYNAMIC =
  Boolean(args['authorize-dynamic']) || process.env.SHINIAN_ACCEPTANCE_AUTHORIZED === '1';
const SUITE = String(args['suite'] || 'capture'); // capture | native-vault | lifecycle-ui
const PHASE = String(args['phase'] || 'create'); // create | after-restart
const TRIGGER_MODE = String(args['trigger'] || 'in-app'); // in-app | first-run
const CDP_URL = String(args['cdp-url'] || process.env.SHINIAN_DESKTOP_CDP_URL || 'http://127.0.0.1:9222');
const EVIDENCE_DIR = args['evidence-dir'] ? path.resolve(String(args['evidence-dir'])) : null;
const TARGET_VAULT_DIR = args['target-vault-dir'] ? path.resolve(String(args['target-vault-dir'])) : null;
const USER_DATA_DIR = args['user-data-dir'] ? path.resolve(String(args['user-data-dir'])) : null;
const VAULT_LABEL = args['vault-label'] ? String(args['vault-label']) : `BOOT-003C 合成工作空间 ${Date.now()}`;
const EXPECT_CAPTURE_ID = args['expect-capture-id'] ? String(args['expect-capture-id']) : null;
const EXPECT_TEXT = args['expect-text'] ? String(args['expect-text']) : null;
const VERIFY_SETTINGS_FAILURE = Boolean(args['verify-settings-failure']);
const TIMEOUT_MS = Number(args['timeout-ms'] || 15000);
const REPO_ROOT = path.resolve(process.cwd());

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

function normalizePathKey(p) {
  const abs = path.resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function assertIsolatedSyntheticDir(dirPath, label) {
  const abs = path.resolve(dirPath);
  const normAbs = normalizePathKey(abs);
  const normRepo = normalizePathKey(REPO_ROOT);
  if (normAbs === normRepo || normAbs.startsWith(normRepo + path.sep)) {
    throw new Error(`${label} 必须位于仓库目录之外（拒绝：${abs}）`);
  }
  // 逐级检查已存在的祖先目录，拒绝符号链接 / Junction
  let cur = abs;
  for (;;) {
    if (fs.existsSync(cur)) {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        throw new Error(`${label} 祖先链包含符号链接/联接，已拒绝：${cur}`);
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return abs;
}

assertLoopbackUrl(CDP_URL, '--cdp-url');
if (EVIDENCE_DIR) {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
}

/* ==========================================================================
 * 2. 断言记录与脱敏证据输出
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

async function saveShot(page, filename) {
  if (!EVIDENCE_DIR) return null;
  const target = path.join(EVIDENCE_DIR, filename);
  await page.screenshot({ path: target, fullPage: false });
  console.log(`SHOT  ${target}`);
  return target;
}

function writeSummary(extra = {}) {
  const summary = {
    generatedAt: new Date().toISOString(),
    suite: SUITE,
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
    const outFile = path.join(EVIDENCE_DIR, `boot003c-${SUITE}-${PHASE}.json`);
    fs.writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(`JSON  ${outFile}`);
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
  // 工作空间页选择器
  wsSelectorCard: '[data-testid="workspace-selector-card"]',
  wsLabelInput: '[data-testid="workspace-label-input"]',
  wsCreateBtn: '[data-testid="workspace-create-btn"]',
  wsOpenBtn: '[data-testid="workspace-open-btn"]',
  wsCancelNotice: '[data-testid="workspace-cancel-notice"]',
  wsLockCountdownForbidden: '[data-testid="vault-lock-countdown"]',
};

async function findDesktopAppPage(browser) {
  const pages = await browser.pages();
  for (const page of pages) {
    if (/^http:\/\/127\.0\.0\.1:\d+\//.test(page.url())) return page;
  }
  throw new Error(`未找到已加载本地 Core 页面（http://127.0.0.1:<port>/）的窗口，当前页面数=${pages.length}`);
}

async function readSafeDesktopState(page) {
  return page.evaluate(async () => {
    const bridge = window.shinianDesktop;
    if (!bridge || typeof bridge.getDesktopState !== 'function') {
      return { bridgeAvailable: false };
    }
    const s = await bridge.getDesktopState();
    return {
      bridgeAvailable: true,
      runtimeMode: s.runtimeMode,
      offlineOnly: s.offlineOnly,
      generation: s.generation,
      workspaceInitState: s.workspace?.initState ?? null,
      vaultId: s.workspace?.vault?.vaultId ?? null,
      vaultPath: s.workspace?.vault?.vaultPath ?? null,
      vaultLabel: s.workspace?.vault?.label ?? null,
      workspaceErrorCode: s.workspace?.error ? s.workspace.error.code : null,
      workspaceCanRetry: typeof s.workspace?.canRetry === 'boolean' ? s.workspace.canRetry : null,
      rejectionCode: s.workspace?.rejection?.code ?? null,
      rejectionRetryable:
        typeof s.workspace?.rejection?.retryable === 'boolean' ? s.workspace.rejection.retryable : null,
      rejectionDetailCount: Array.isArray(s.workspace?.rejection?.detail) ? s.workspace.rejection.detail.length : 0,
      coreState: s.core?.state ?? null,
      coreGeneration: typeof s.core?.generation === 'number' ? s.core.generation : null,
      coreHasLastErrorField: Boolean(s.core && 'lastError' in s.core),
      coreLastErrorIsUndefined: Boolean(s.core && s.core.lastError === undefined),
      coreLastErrorCode: s.core?.lastError ? s.core.lastError.code : null,
      coreRecoveredErrorCode: s.core?.lastRecoveredError ? s.core.lastRecoveredError.code : null,
      coreHasInstanceId: typeof s.core?.instanceId === 'string' && s.core.instanceId.length > 0,
      exitConfirmed: typeof s.core?.exitStatus?.confirmed === 'boolean' ? s.core.exitStatus.confirmed : null,
      exitEvidence: s.core?.exitStatus?.evidence ?? null,
      dbClose: s.core?.lastStop?.dbClose ?? null,
      walCheckpoint: s.core?.lastStop?.walCheckpoint ?? null,
      lockReleased: typeof s.core?.lastStop?.lockReleased === 'boolean' ? s.core.lastStop.lockReleased : null,
      lockOwnerKnown: typeof s.core?.lockOwner?.known === 'boolean' ? s.core.lockOwner.known : null,
      keyDegraded: Boolean(s.keyProtection && (s.keyProtection.degraded || s.keyProtection.backend === 'none')),
    };
  });
}

async function verifyReadyHeaderAndContract(page) {
  const state = await readSafeDesktopState(page);
  assertStep('桌面桥 getDesktopState 可用', state.bridgeAvailable === true);
  assertStep(
    'DesktopState 处于桌面就绪态且无活跃故障',
    state.runtimeMode === 'desktop' &&
      state.workspaceInitState === 'ready' &&
      state.coreState === 'ready' &&
      Boolean(state.vaultId) &&
      state.coreLastErrorCode === null &&
      state.workspaceErrorCode === null,
    JSON.stringify(state)
  );
  assertStep(
    'core.lastError 字段已按契约对齐（不为 undefined）',
    state.coreHasLastErrorField === true && state.coreLastErrorIsUndefined === false
  );

  await page.waitForSelector(SEL.statusPill, { visible: true, timeout: TIMEOUT_MS });
  const header = await page.evaluate(
    ({ pillSel, railSel }) => {
      const pill = document.querySelector(pillSel);
      return {
        text: pill?.textContent?.trim() ?? '',
        kind: pill?.getAttribute('data-status-kind') ?? '',
        tone: pill?.getAttribute('data-status-tone') ?? '',
        coreState: pill?.getAttribute('data-core-state') ?? '',
        localServiceStopped: pill?.getAttribute('data-local-service-stopped') ?? '',
        railAlertVisible: Boolean(document.querySelector(railSel)),
      };
    },
    { pillSel: SEL.statusPill, railSel: SEL.railVaultAlert }
  );

  assertStep(
    '顶栏在 ready 态不误报异常且 localServiceStopped=false',
    header.tone !== 'error' &&
      header.localServiceStopped === 'false' &&
      !header.text.includes('停止') &&
      !header.text.includes('异常') &&
      !header.text.includes('失败'),
    JSON.stringify(header)
  );
  if (!state.keyDegraded) {
    assertStep('无故障且密钥未降级时 Rail 不显示异常告警', header.railAlertVisible === false);
  }
  return { state, header };
}

/* ==========================================================================
 * 4. Suite 1：首页真实录入 + 失败反馈 + 重试 + 重启持久化（零页内 fetch）
 * ========================================================================== */

async function ensureDirectCaptureMode(page) {
  await page.waitForSelector(SEL.textarea, { visible: true, timeout: TIMEOUT_MS });
  await page.waitForSelector(SEL.quickCaptureToggle, { visible: true, timeout: TIMEOUT_MS });
  const initialPressed = await page.$eval(SEL.quickCaptureToggle, (el) => el.getAttribute('aria-pressed'));
  record('检查初始直记念头模式 aria-pressed', true, `initial=${String(initialPressed)}`);
  if (initialPressed !== 'true') {
    await page.click(SEL.quickCaptureToggle);
    await page.waitForFunction(
      (sel) => document.querySelector(sel)?.getAttribute('aria-pressed') === 'true',
      { timeout: TIMEOUT_MS },
      SEL.quickCaptureToggle
    );
  }
  const finalPressed = await page.$eval(SEL.quickCaptureToggle, (el) => el.getAttribute('aria-pressed'));
  assertStep('已处于直记念头模式（aria-pressed=true）', finalPressed === 'true');
}

async function clearAndType(page, selector, text) {
  await page.click(selector);
  await page.keyboard.down('Control');
  await page.keyboard.press('KeyA');
  await page.keyboard.up('Control');
  await page.keyboard.press('Backspace');
  if (text.length > 0) {
    await page.keyboard.type(text, { delay: 12 });
  }
  const val = await page.$eval(selector, (el) => el.value);
  assertStep(`真实键盘输入写入 ${selector}`, val === text, `len=${val.length}`);
}

async function runCaptureSuite(page) {
  const origin = new URL(page.url()).origin;
  if (new URL(page.url()).pathname !== '/') {
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  }

  if (PHASE === 'after-restart') {
    assertStep('重启核验参数齐全', Boolean(EXPECT_CAPTURE_ID && EXPECT_TEXT));
    const headerCheck = await verifyReadyHeaderAndContract(page);
    const itemSel = `${SEL.sidebarCaptureItem}[data-capture-id="${EXPECT_CAPTURE_ID}"]`;
    await page.waitForSelector(itemSel, { visible: true, timeout: TIMEOUT_MS });
    const itemText = await page.$eval(itemSel, (el) => el.textContent?.trim() ?? '');
    assertStep('重启后首页侧栏仍展示 UI 创建的念头', itemText.includes(EXPECT_TEXT), itemText);
    await saveShot(page, 'capture-after-restart-home.png');

    await page.click(itemSel);
    await page.waitForSelector(SEL.detailText, { visible: true, timeout: TIMEOUT_MS });
    const detail = await page.$eval(SEL.detailText, (el) => el.textContent?.trim() ?? '');
    assertStep('重启后点击详情正文完全一致', detail === EXPECT_TEXT);
    await saveShot(page, 'capture-after-restart-detail.png');
    return { headerCheck, verifiedCaptureId: EXPECT_CAPTURE_ID };
  }

  let pendingCaptureResolve = null;
  page.on('request', (req) => {
    if (req.url().startsWith(`${origin}/api/captures`) && req.method() === 'POST') {
      networkEvents.push({ at: new Date().toISOString(), phase: 'request', method: req.method(), url: req.url() });
    }
  });
  page.on('response', async (res) => {
    if (res.url().startsWith(`${origin}/api/captures`) && res.request().method() === 'POST') {
      let captureId = null;
      try {
        const body = await res.json();
        captureId = body?.capture?.id ?? null;
      } catch {
        /* ignore */
      }
      const ev = { at: new Date().toISOString(), phase: 'response', status: res.status(), url: res.url(), captureId };
      networkEvents.push(ev);
      if (pendingCaptureResolve) {
        const fn = pendingCaptureResolve;
        pendingCaptureResolve = null;
        fn(ev);
      }
    }
  });

  const headerCheck = await verifyReadyHeaderAndContract(page);
  await saveShot(page, 'capture-01-home-ready.png');
  await ensureDirectCaptureMode(page);

  const stamp = Date.now();
  const primaryText = `BOOT-003C 合成直记念头（真实 UI 输入验证 ${stamp}）`;
  const failureText = `BOOT-003C 合成失败重试念头（失败反馈验证 ${stamp}）`;

  // 1) 真实键盘输入 + 点击提交
  const prevCount = (await page.$$(SEL.savedCard)).length;
  await clearAndType(page, SEL.textarea, primaryText);
  const btnEnabled = await page.$eval(SEL.sendBtn, (el) => !el.disabled);
  assertStep('输入内容后发送按钮可用', btnEnabled === true);

  const postPromise = new Promise((r) => {
    pendingCaptureResolve = r;
  });
  await page.click(SEL.sendBtn);
  await page.waitForFunction(
    ({ sel, count }) => document.querySelectorAll(sel).length > count,
    { timeout: TIMEOUT_MS },
    { sel: SEL.savedCard, count: prevCount }
  );
  const netEv = await Promise.race([
    postPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('等待 POST /api/captures 响应超时')), TIMEOUT_MS)),
  ]);
  assertStep(
    'UI 点击真实触发同源 POST /api/captures 成功',
    (netEv.status === 200 || netEv.status === 201) && Boolean(netEv.captureId),
    JSON.stringify(netEv)
  );

  const savedDom = await page.evaluate(
    ({ cardSel, noticeSel, detailSel }) => {
      const cards = Array.from(document.querySelectorAll(cardSel));
      const last = cards[cards.length - 1];
      return {
        captureId: last?.getAttribute('data-capture-id') ?? null,
        status: last?.getAttribute('data-capture-status') ?? null,
        notice: last?.querySelector(noticeSel)?.textContent?.trim() ?? '',
        hasDetail: Boolean(last?.querySelector(detailSel)),
      };
    },
    { cardSel: SEL.savedCard, noticeSel: SEL.savedNotice, detailSel: SEL.openDetailLink }
  );
  assertStep(
    '首页念头保存卡 DOM 与返回 ID 对账一致',
    savedDom.captureId === netEv.captureId &&
      savedDom.status === 'saved' &&
      savedDom.notice.includes('已将这条念头保存到本地记录库') &&
      savedDom.hasDetail,
    JSON.stringify(savedDom)
  );

  const primaryCaptureId = savedDom.captureId;
  await page.waitForSelector(`${SEL.sidebarCaptureItem}[data-capture-id="${primaryCaptureId}"]`, {
    visible: true,
    timeout: TIMEOUT_MS,
  });
  await saveShot(page, 'capture-02-created-via-ui.png');

  const links = await page.$$(SEL.openDetailLink);
  await links[links.length - 1].click();
  await page.waitForSelector(SEL.detailText, { visible: true, timeout: TIMEOUT_MS });
  const detailText = await page.$eval(SEL.detailText, (el) => el.textContent?.trim() ?? '');
  assertStep('点击进入详情页正文与录入一致', detailText === primaryText);
  await saveShot(page, 'capture-03-detail.png');

  // 2) 失败反馈 + 原文保留 + 放回输入框 + 点击重试保存
  await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  await ensureDirectCaptureMode(page);

  let armFailOnce = true;
  await page.setRequestInterception(true);
  const failHandler = (req) => {
    if (armFailOnce && req.url().startsWith(`${origin}/api/captures`) && req.method() === 'POST') {
      armFailOnce = false;
      void req.respond({
        status: 503,
        contentType: 'application/json; charset=utf-8',
        body: JSON.stringify({ error: 'simulated_write_error', message: '合成验证：模拟写入失败（503）' }),
      });
      return;
    }
    void req.continue();
  };
  page.on('request', failHandler);

  await clearAndType(page, SEL.textarea, failureText);
  await page.click(SEL.sendBtn);
  await page.waitForSelector(SEL.errorCard, { visible: true, timeout: TIMEOUT_MS });
  const errDom = await page.evaluate(
    ({ cardSel, errSel, retrySel, restoreSel, userSel }) => {
      const card = document.querySelector(cardSel);
      const err = card?.querySelector(errSel);
      const bubbles = Array.from(document.querySelectorAll(userSel)).map((n) => n.textContent?.trim() ?? '');
      return {
        status: card?.getAttribute('data-capture-status') ?? '',
        role: err?.getAttribute('role') ?? '',
        text: err?.textContent?.trim() ?? '',
        hasRetry: Boolean(card?.querySelector(retrySel)),
        hasRestore: Boolean(card?.querySelector(restoreSel)),
        lastUser: bubbles[bubbles.length - 1] ?? '',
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
    '写入失败时呈现 alert 错误反馈、保留原文并提供重试与放回按钮',
    errDom.status === 'error' &&
      errDom.role === 'alert' &&
      errDom.text.length > 0 &&
      errDom.hasRetry &&
      errDom.hasRestore &&
      errDom.lastUser === failureText,
    JSON.stringify(errDom)
  );
  await saveShot(page, 'capture-04-failure-feedback.png');

  await page.click(SEL.restoreBtn);
  const restored = await page.$eval(SEL.textarea, (el) => el.value);
  assertStep('点击「放回输入框修改」后原文准确回填', restored === failureText);
  await clearAndType(page, SEL.textarea, '');

  page.off('request', failHandler);
  await page.setRequestInterception(false);

  const retryPromise = new Promise((r) => {
    pendingCaptureResolve = r;
  });
  await page.click(SEL.retryBtn);
  const retryEv = await Promise.race([
    retryPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('等待重试写入超时')), TIMEOUT_MS)),
  ]);
  assertStep(
    '点击「重试保存」真实成功落库',
    (retryEv.status === 200 || retryEv.status === 201) && Boolean(retryEv.captureId),
    JSON.stringify(retryEv)
  );
  await page.waitForSelector(`${SEL.sidebarCaptureItem}[data-capture-id="${retryEv.captureId}"]`, {
    visible: true,
    timeout: TIMEOUT_MS,
  });
  await saveShot(page, 'capture-05-retry-ok.png');

  // 3) 可选：设置接口 500 时离线首屏仍可直接记录
  let settingsFailCaptureId = null;
  if (VERIFY_SETTINGS_FAILURE) {
    await page.setRequestInterception(true);
    const settingsHandler = (req) => {
      if (req.url().startsWith(`${origin}/api/ai/settings`) && req.method() === 'GET') {
        void req.respond({ status: 500, contentType: 'application/json', body: '{"error":"simulated_settings_500"}' });
        return;
      }
      void req.continue();
    };
    page.on('request', settingsHandler);
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
    await page.waitForSelector(SEL.quickCaptureToggle, { visible: true, timeout: TIMEOUT_MS });
    const pressed = await page.$eval(SEL.quickCaptureToggle, (el) => el.getAttribute('aria-pressed'));
    assertStep('设置加载 500 时离线首屏仍默认落到直记模式', pressed === 'true');
    const offlineText = `BOOT-003C 设置失败离线直记 ${stamp}`;
    await clearAndType(page, SEL.textarea, offlineText);
    const p = new Promise((r) => {
      pendingCaptureResolve = r;
    });
    await page.click(SEL.sendBtn);
    const ev = await Promise.race([
      p,
      new Promise((_, rej) => setTimeout(() => rej(new Error('等待离线直记响应超时')), TIMEOUT_MS)),
    ]);
    settingsFailCaptureId = ev.captureId;
    assertStep('设置 500 时首页仍可通过真实 UI 保存念头', Boolean(settingsFailCaptureId));
    page.off('request', settingsHandler);
    await page.setRequestInterception(false);
    await saveShot(page, 'capture-06-settings-fail-offline.png');
  }

  return {
    headerCheck,
    created: {
      primaryCaptureId,
      primaryText,
      retryCaptureId: retryEv.captureId,
      failureText,
      settingsFailCaptureId,
    },
  };
}

/* ==========================================================================
 * 5. Suite 2：原生目录选择 + 取消选择 + 创建 Vault（人机协同客观对账，绝不伪造）
 * ========================================================================== */

function listDirSnapshot(dirPath) {
  if (!fs.existsSync(dirPath)) return { exists: false, entries: [] };
  return { exists: true, entries: fs.readdirSync(dirPath).sort() };
}

function verifyCreatedVaultOnDisk(vaultDir, userDataDir, expectedVaultId) {
  const shinianDir = path.join(vaultDir, '.shinian');
  const vaultJsonPath = path.join(shinianDir, 'vault.json');
  const controlDbPath = path.join(shinianDir, 'control.sqlite');
  const tenantDbPath = path.join(shinianDir, 'tenant.sqlite');
  const lockPath = path.join(shinianDir, 'locks', 'vault.lock');
  const attachmentsDir = path.join(shinianDir, 'attachments');
  const cacheDir = path.join(shinianDir, 'cache');
  const backupsDir = path.join(shinianDir, 'backups');

  assertStep('磁盘核验：.shinian/vault.json 存在', fs.existsSync(vaultJsonPath));
  const rawVaultJson = JSON.parse(fs.readFileSync(vaultJsonPath, 'utf8'));
  assertStep(
    '磁盘核验：vault.json 元数据与 vaultId/版本/指纹格式一致',
    rawVaultJson.vaultId === expectedVaultId &&
      rawVaultJson.formatVersion === 1 &&
      rawVaultJson.schemaVersion === 1 &&
      typeof rawVaultJson.masterKeyFingerprint === 'string' &&
      /^mk1:[0-9a-f]{64}$/.test(rawVaultJson.masterKeyFingerprint) &&
      rawVaultJson.writtenBy === 'shinian-desktop',
    `vaultId=${rawVaultJson.vaultId}, format=${rawVaultJson.formatVersion}, schema=${rawVaultJson.schemaVersion}`
  );
  assertStep('磁盘核验：control.sqlite 与 tenant.sqlite 存在', fs.existsSync(controlDbPath) && fs.existsSync(tenantDbPath));
  assertStep(
    '磁盘核验：attachments / cache / backups 目录存在',
    fs.existsSync(attachmentsDir) && fs.existsSync(cacheDir) && fs.existsSync(backupsDir)
  );
  assertStep('磁盘核验：运行态排他锁 vault.lock 存在', fs.existsSync(lockPath));
  let lockMeta = null;
  if (fs.existsSync(lockPath)) {
    const rawLock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    const lockOk =
      rawLock &&
      typeof rawLock === 'object' &&
      rawLock.lockFormatVersion === 2 &&
      typeof rawLock.lockOwnerId === 'string' &&
      rawLock.lockOwnerId.length > 0 &&
      rawLock.vaultId === expectedVaultId;
    assertStep(
      '磁盘核验：vault.lock 符合 BOOT-003C 格式 v2（含非空 lockOwnerId 与匹配 vaultId）',
      lockOk,
      `formatVersion=${String(rawLock?.lockFormatVersion)}, hasOwnerId=${String(Boolean(rawLock?.lockOwnerId))}`
    );
    lockMeta = {
      lockFormatVersion: rawLock?.lockFormatVersion ?? null,
      lockOwnerIdPrefix: typeof rawLock?.lockOwnerId === 'string' ? `${rawLock.lockOwnerId.slice(0, 8)}…` : null,
      generation: rawLock?.generation ?? null,
    };
  }

  let keystoreEnvelopeBytes = null;
  if (userDataDir) {
    const encPath = path.join(userDataDir, 'keystore', `${expectedVaultId}.key.enc`);
    const exists = fs.existsSync(encPath);
    if (exists) keystoreEnvelopeBytes = fs.statSync(encPath).size;
    // 只核验文件存在与大小，绝不读取信封内容
    assertStep(
      '磁盘核验：隔离 userData/keystore/<vaultId>.key.enc 信封存在',
      exists && keystoreEnvelopeBytes > 0,
      `bytes=${String(keystoreEnvelopeBytes)}`
    );
  }

  return {
    vaultId: rawVaultJson.vaultId,
    formatVersion: rawVaultJson.formatVersion,
    schemaVersion: rawVaultJson.schemaVersion,
    fingerprintPrefix: rawVaultJson.masterKeyFingerprint.slice(0, 16) + '…',
    controlDbBytes: fs.statSync(controlDbPath).size,
    tenantDbBytes: fs.statSync(tenantDbPath).size,
    lockExists: fs.existsSync(lockPath),
    lockMeta,
    keystoreEnvelopeBytes,
  };
}

async function runNativeVaultSuite(browser) {
  if (!inputStream.isTTY) {
    console.error(
      'UNVERIFIED_REQUIRES_HUMAN_NATIVE_DIALOG：原生系统目录选择对话框无法无头自动化，本脚本拒绝伪造通过证据，请在交互式终端执行。'
    );
    process.exitCode = 2;
    return { status: 'UNVERIFIED_REQUIRES_HUMAN_NATIVE_DIALOG' };
  }
  if (!TARGET_VAULT_DIR) {
    throw new Error('--suite=native-vault 必须传入隔离空白目录 --target-vault-dir=<abs-path>');
  }
  const safeTargetDir = assertIsolatedSyntheticDir(TARGET_VAULT_DIR, '--target-vault-dir');
  const safeUserDataDir = USER_DATA_DIR ? assertIsolatedSyntheticDir(USER_DATA_DIR, '--user-data-dir') : null;

  fs.mkdirSync(safeTargetDir, { recursive: true });
  const beforeSnapshot = listDirSnapshot(safeTargetDir);
  assertStep(
    '前置核验：目标合成 Vault 目录为空白目录（零既有文件）',
    beforeSnapshot.exists && beforeSnapshot.entries.length === 0,
    JSON.stringify(beforeSnapshot)
  );

  const rl = readline.createInterface({ input: inputStream, output: outputStream });
  try {
    let page = null;
    if (TRIGGER_MODE === 'in-app') {
      page = await findDesktopAppPage(browser);
      const origin = new URL(page.url()).origin;
      await page.goto(`${origin}/workspace`, { waitUntil: 'networkidle' });
      await page.waitForSelector(SEL.wsCreateBtn, { visible: true, timeout: TIMEOUT_MS });

      // 步骤 A：真实点击创建按钮弹出原生目录框 → 人工点取消 → 核验无错误且目录仍为空
      console.log('\n[人机协同 · 步骤 1/2] 即将点击「创建本地工作空间…」，请在弹出的 Windows 原生目录对话框中点击「取消」：');
      await page.click(SEL.wsCreateBtn);
      await rl.question('在原生对话框点击「取消」后，请按 Enter 继续客观核验… ');

      await page.waitForSelector(SEL.wsCancelNotice, { visible: true, timeout: TIMEOUT_MS });
      const afterCancelDir = listDirSnapshot(safeTargetDir);
      assertStep(
        '原生目录选择取消后：页面展示温和取消提示且目标目录零写入',
        afterCancelDir.entries.length === 0,
        JSON.stringify(afterCancelDir)
      );
      await saveShot(page, 'native-vault-01-after-cancel.png');

      // 步骤 B：真实填入工作空间名称并触发原生目录框 → 人工选中目标空白目录创建
      const labelInput = await page.$(SEL.wsLabelInput);
      if (labelInput) {
        await clearAndType(page, SEL.wsLabelInput, VAULT_LABEL);
      }
      console.log(`\n[人机协同 · 步骤 2/2] 即将再次弹出原生目录对话框，请选中空白合成目录：\n  ${safeTargetDir}\n并点击确认创建：`);
      await page.click(SEL.wsCreateBtn);
      await rl.question('待工作空间创建完成并主窗口刷新后，请按 Enter 继续三方客观对账… ');
      page = await findDesktopAppPage(browser);
    } else if (TRIGGER_MODE === 'first-run') {
      console.log(
        `\n[人机协同 · 首次启动原生流程] 请在真实原生欢迎框中：\n` +
          `  1) 先点「创建新的工作空间」→ 在原生目录框点「取消」确认回到欢迎框；\n` +
          `  2) 再点「创建新的工作空间」→ 选中空白合成目录：${safeTargetDir} 并确认创建；\n` +
          `  3) 等待主窗口打开首页后按 Enter 执行机器客观对账。`
      );
      await rl.question('完成上述首次启动原生创建后，请按 Enter 开始对账… ');
      page = await findDesktopAppPage(browser);
    } else {
      throw new Error(`不支持的 --trigger=${TRIGGER_MODE}（允许值：in-app | first-run）`);
    }

    const headerCheck = await verifyReadyHeaderAndContract(page);
    assertStep(
      '创建 Vault 后 IPC 返回 vaultPath 与目标合成目录完全一致',
      Boolean(headerCheck.state.vaultPath) &&
        normalizePathKey(headerCheck.state.vaultPath) === normalizePathKey(safeTargetDir),
      `actual=${String(headerCheck.state.vaultPath)}`
    );
    assertStep('创建后未跳转到 /login，直接进入桌面工作空间', !new URL(page.url()).pathname.startsWith('/login'));

    const diskEvidence = verifyCreatedVaultOnDisk(safeTargetDir, safeUserDataDir, headerCheck.state.vaultId);
    const countdownCount = (await page.$$(SEL.wsLockCountdownForbidden)).length;
    assertStep('界面无未经退出证明支持的自动恢复倒计时元素', countdownCount === 0);
    await saveShot(page, 'native-vault-02-created-ready.png');

    return {
      nativeDialogInteraction: 'human-executed',
      triggerMode: TRIGGER_MODE,
      headerCheck,
      diskEvidence,
    };
  } finally {
    rl.close();
  }
}

/* ==========================================================================
 * 6. Suite 3：工作空间生命周期 UI 门禁只读核验
 * ========================================================================== */

async function runLifecycleUiSuite(page) {
  const origin = new URL(page.url()).origin;
  await page.goto(`${origin}/workspace`, { waitUntil: 'networkidle' });
  await page.waitForSelector(SEL.wsSelectorCard, { visible: true, timeout: TIMEOUT_MS });

  const audit = await page.evaluate(
    ({ countdownSel, createSel, openSel, selectorSel }) => {
      const buttons = Array.from(document.querySelectorAll('button')).map((b) => b.textContent?.trim() ?? '');
      const forbiddenUnlockBtns = buttons.filter((t) => /强制解锁|删除锁|绕过锁|忽略锁|强行打开/.test(t));
      return {
        countdownCount: document.querySelectorAll(countdownSel).length,
        hasSelectorCard: Boolean(document.querySelector(selectorSel)),
        hasCreateBtn: Boolean(document.querySelector(createSel)),
        hasOpenBtn: Boolean(document.querySelector(openSel)),
        forbiddenUnlockBtns,
      };
    },
    {
      countdownSel: SEL.wsLockCountdownForbidden,
      createSel: SEL.wsCreateBtn,
      openSel: SEL.wsOpenBtn,
      selectorSel: SEL.wsSelectorCard,
    }
  );

  assertStep('工作空间页不存在自动恢复倒计时控件', audit.countdownCount === 0, JSON.stringify(audit));
  assertStep('工作空间页不存在任何强制解锁/绕过安全门禁按钮', audit.forbiddenUnlockBtns.length === 0, JSON.stringify(audit));
  assertStep(
    '工作空间页保留安全的创建/打开/工作空间选择入口',
    audit.hasSelectorCard && audit.hasCreateBtn && audit.hasOpenBtn,
    JSON.stringify(audit)
  );
  await saveShot(page, 'lifecycle-ui-workspace.png');
  return { audit };
}

/* ==========================================================================
 * 7. 主入口
 * ========================================================================== */

async function main() {
  if (!AUTHORIZED_DYNAMIC) {
    console.error(
      'BLOCKED_UNAUTHORIZED_DYNAMIC_TEST：未经显式授权拒绝连接 Electron/Core 执行动态业务测试。' +
        '获得授权后请传入 --authorize-dynamic 或设置 SHINIAN_ACCEPTANCE_AUTHORIZED=1。'
    );
    process.exitCode = 2;
    return;
  }
  const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null });
  try {
    let extra = {};
    if (SUITE === 'capture') {
      const page = await findDesktopAppPage(browser);
      page.on('pageerror', (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      extra = await runCaptureSuite(page);
    } else if (SUITE === 'native-vault') {
      extra = await runNativeVaultSuite(browser);
      if (process.exitCode === 2) {
        writeSummary(extra);
        return;
      }
    } else if (SUITE === 'lifecycle-ui') {
      const page = await findDesktopAppPage(browser);
      page.on('pageerror', (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      extra = await runLifecycleUiSuite(page);
    } else {
      throw new Error(`不支持的 --suite=${SUITE}（允许值：capture | native-vault | lifecycle-ui）`);
    }

    assertStep('全过程无未捕获前端页面异常（pageerror=0）', pageErrors.length === 0, pageErrors.join(' | '));
    writeSummary(extra);
    if (failedCount > 0) process.exitCode = 1;
  } catch (err) {
    record('验收执行异常终止', false, err instanceof Error ? err.message : String(err));
    writeSummary();
    process.exitCode = 1;
  } finally {
    await browser.disconnect();
  }
}

void main();
