/**
 * scripts/e2e_desktop_boot_003d_acceptance.mjs
 * SHINIAN DESKTOP-BOOT-003D-UI · 首次创建 Vault + 首页念头录入 + 单进程单 Vault 门禁综合验收脚本
 *
 * 严格纪律（未经授权不得在整改阶段运行；须获得动态测试授权后在隔离合成环境显式执行）：
 *  1. 强制授权闸门：未传 --authorize-dynamic 且未设 SHINIAN_ACCEPTANCE_AUTHORIZED=1 时直接 exit 2；
 *  2. 仅允许连接本地回环地址（127.0.0.1 / localhost），严禁连接任何远程环境；
 *  3. 严禁使用页内 `fetch` 代替 UI 写入操作；所有录入、提交、放回修改、重试、导航均经真实 UI 事件驱动；
 *  4. 首次创建 Vault 必须走真实 Windows 原生欢迎框与系统目录框（人机协同客观对账），
 *     非交互式终端直接退出（code=2）并输出 UNVERIFIED_REQUIRES_HUMAN_NATIVE_DIALOG，绝不伪造通过；
 *  5. 强校验目标 Vault 与隔离 userData 目录均位于仓库之外且祖先链无符号链接 / Junction，绝不读取真实用户数据；
 *  6. 绝不输出任何主密钥或回环令牌。
 *
 * 用法示例（须先获得动态执行授权）：
 *   # 1. 真实首次创建 Vault（原生欢迎框取消测试 + 选中空白隔离目录创建 + 三方客观对账）
 *   node scripts/e2e_desktop_boot_003d_acceptance.mjs `
 *     --authorize-dynamic `
 *     --suite=first-create-vault `
 *     --cdp-url=http://127.0.0.1:9222 `
 *     --target-vault-dir=D:\shinian-boot-004\vault-003d-first `
 *     --user-data-dir=D:\shinian-boot-004\userdata-003d `
 *     --evidence-dir=D:\shinian-boot-004\evidence-003d
 *
 *   # 2A. 首页真实直记念头录入 + 详情对账 + 503 失败反馈/放回输入框/点击重试
 *   node scripts/e2e_desktop_boot_003d_acceptance.mjs `
 *     --authorize-dynamic `
 *     --suite=home-capture --phase=create --verify-settings-failure `
 *     --cdp-url=http://127.0.0.1:9222 `
 *     --evidence-dir=D:\shinian-boot-004\evidence-003d
 *
 *   # 2B. 安全退出并重启同一隔离 Vault 后核验 UI 录入记录持久化
 *   node scripts/e2e_desktop_boot_003d_acceptance.mjs `
 *     --authorize-dynamic `
 *     --suite=home-capture --phase=after-restart `
 *     --cdp-url=http://127.0.0.1:9222 `
 *     --evidence-dir=D:\shinian-boot-004\evidence-003d `
 *     --expect-capture-id=<id> --expect-text="<text>"
 *
 *   # 3. V0.1 单进程单 Vault UI 门禁与既有业务页面（首页/知识大脑）保留核验
 *   node scripts/e2e_desktop_boot_003d_acceptance.mjs `
 *     --authorize-dynamic `
 *     --suite=single-vault-guard `
 *     --cdp-url=http://127.0.0.1:9222 `
 *     --evidence-dir=D:\shinian-boot-004\evidence-003d
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as inputStream, stdout as outputStream } from 'node:process';
import puppeteer from 'puppeteer-core';

/* ==========================================================================
 * 1. 参数解析与安全边界守卫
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
const SUITE = String(args['suite'] || 'home-capture'); // first-create-vault | home-capture | single-vault-guard
const PHASE = String(args['phase'] || 'create'); // create | after-restart
const CDP_URL = String(args['cdp-url'] || process.env.SHINIAN_DESKTOP_CDP_URL || 'http://127.0.0.1:9222');
const EVIDENCE_DIR = args['evidence-dir'] ? path.resolve(String(args['evidence-dir'])) : null;
const TARGET_VAULT_DIR = args['target-vault-dir'] ? path.resolve(String(args['target-vault-dir'])) : null;
const USER_DATA_DIR = args['user-data-dir'] ? path.resolve(String(args['user-data-dir'])) : null;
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
    script: 'e2e_desktop_boot_003d_acceptance.mjs',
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
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const outFile = path.join(EVIDENCE_DIR, `boot003d-${SUITE}-${PHASE}.json`);
    fs.writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
    console.log(`JSON  ${outFile}`);
  }
  return summary;
}

/* ==========================================================================
 * 3. 选择器清单（全部基于真实 DOM data-testid 与可访问性定位）
 * ========================================================================== */

const SEL = {
  // 顶栏与导航
  statusPill: '[data-testid="desktop-runtime-status-pill"]',
  railVaultAlert: '[data-testid="rail-vault-alert"]',
  topbarVaultMenu: '[data-testid="topbar-vault-menu"]',
  topbarSingleVaultNote: '[data-testid="topbar-single-vault-note"]',
  topbarRestartGuideBtn: '[data-testid="topbar-restart-switch-guide-btn"]',
  // 首页直记念头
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
  // 003D 工作空间单 Vault 引导与门禁
  wsSelectorCard: '[data-testid="workspace-selector-card"]',
  wsRestartSwitchGuide: '[data-testid="workspace-restart-switch-guide"]',
  wsCreateBtn: '[data-testid="workspace-create-btn"]',
  wsOpenBtn: '[data-testid="workspace-open-btn"]',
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
 * 4. Suite 1：真实首次创建 Vault（原生欢迎框 + 目录框，人机协同三方客观对账）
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
      typeof rawLock.mainInstanceId === 'string' &&
      rawLock.mainInstanceId.length > 0 &&
      rawLock.vaultId === expectedVaultId;
    assertStep(
      '磁盘核验：vault.lock 符合格式 v2（含非空 lockOwnerId、mainInstanceId 与匹配 vaultId）',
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
    // 只核验文件存在与非空字节数，绝不读取信封内容
    assertStep(
      '磁盘核验：隔离 userData/keystore/<vaultId>.key.enc 存在且非空',
      exists && keystoreEnvelopeBytes > 0,
      `bytes=${String(keystoreEnvelopeBytes)}`
    );
  }

  return {
    vaultId: rawVaultJson.vaultId,
    formatVersion: rawVaultJson.formatVersion,
    schemaVersion: rawVaultJson.schemaVersion,
    fingerprintPrefix: `${rawVaultJson.masterKeyFingerprint.slice(0, 16)}…`,
    controlDbBytes: fs.statSync(controlDbPath).size,
    tenantDbBytes: fs.statSync(tenantDbPath).size,
    lockExists: fs.existsSync(lockPath),
    lockMeta,
    keystoreEnvelopeBytes,
  };
}

async function runFirstCreateVaultSuite() {
  if (!inputStream.isTTY) {
    console.error(
      'UNVERIFIED_REQUIRES_HUMAN_NATIVE_DIALOG：首次创建 Vault 依赖真实 Windows 原生欢迎框与目录框，无法无头自动化，本脚本拒绝伪造通过证据。'
    );
    process.exitCode = 2;
    return { status: 'UNVERIFIED_REQUIRES_HUMAN_NATIVE_DIALOG' };
  }
  if (!TARGET_VAULT_DIR) {
    throw new Error('--suite=first-create-vault 必须传入仓外空白隔离目录 --target-vault-dir=<abs-path>');
  }
  const safeTargetDir = assertIsolatedSyntheticDir(TARGET_VAULT_DIR, '--target-vault-dir');
  const safeUserDataDir = USER_DATA_DIR ? assertIsolatedSyntheticDir(USER_DATA_DIR, '--user-data-dir') : null;

  fs.mkdirSync(safeTargetDir, { recursive: true });
  const beforeSnapshot = listDirSnapshot(safeTargetDir);
  assertStep(
    '前置核验：目标首次创建目录为仓外空白目录（0 既有文件）',
    beforeSnapshot.exists && beforeSnapshot.entries.length === 0,
    JSON.stringify(beforeSnapshot)
  );

  const rl = readline.createInterface({ input: inputStream, output: outputStream });
  try {
    console.log(
      `\n[BOOT-003D 首次创建 Vault · 步骤 1/2：取消选择核验]\n` +
        `请使用专属空白隔离 userData 启动同批批准候选拾念桌面端（附 --remote-debugging-port=9222）：\n` +
        `  1) 在原生欢迎框点击「创建新的工作空间」；\n` +
        `  2) 在 Windows 原生目录框中点击「取消」，确认回到原生欢迎框且无异常退出；`
    );
    await rl.question('确认在原生目录框点击「取消」并回到欢迎框后，按 Enter 执行目录零写入核验… ');

    const afterCancel = listDirSnapshot(safeTargetDir);
    assertStep(
      '原生目录选择取消后：目标目录零写入（entries=0）',
      afterCancel.entries.length === 0,
      JSON.stringify(afterCancel)
    );

    console.log(
      `\n[BOOT-003D 首次创建 Vault · 步骤 2/2：选中空白目录完成首次创建]\n` +
        `请在原生欢迎框再次点击「创建新的工作空间」，选择目标空白合成目录：\n` +
        `  ${safeTargetDir}\n` +
        `确认创建并等待主窗口进入首页后按 Enter 执行 CDP + 磁盘三方客观对账：`
    );
    await rl.question('主窗口已进入首页后，按 Enter 开始机器客观对账… ');

    const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null });
    try {
      const page = await findDesktopAppPage(browser);
      page.on('pageerror', (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));

      const headerCheck = await verifyReadyHeaderAndContract(page);
      assertStep(
        'IPC 对账：创建后的 vaultPath 与目标合成目录完全一致',
        Boolean(headerCheck.state.vaultPath) &&
          normalizePathKey(headerCheck.state.vaultPath) === normalizePathKey(safeTargetDir),
        `actual=${String(headerCheck.state.vaultPath)}`
      );
      assertStep('IPC 对账：锁所有权视图 lockOwner.known === true', headerCheck.state.lockOwnerKnown === true);
      assertStep('路由核验：创建后未跳转到 /login，直接进入桌面主界面', !new URL(page.url()).pathname.startsWith('/login'));

      const diskEvidence = verifyCreatedVaultOnDisk(safeTargetDir, safeUserDataDir, headerCheck.state.vaultId);
      const countdownCount = (await page.$$(SEL.wsLockCountdownForbidden)).length;
      assertStep('界面无未经退出证明支持的自动恢复倒计时元素', countdownCount === 0);
      await saveShot(page, 'boot003d-first-create-home-ready.png');

      return {
        nativeDialogInteraction: 'human-executed',
        headerCheck,
        diskEvidence,
      };
    } finally {
      await browser.disconnect();
    }
  } finally {
    rl.close();
  }
}

/* ==========================================================================
 * 5. Suite 2：首页真实直记念头录入 + 失败反馈 + 重试 + 重启持久化（零页内 fetch）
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

async function runHomeCaptureSuite(page) {
  const origin = new URL(page.url()).origin;
  if (new URL(page.url()).pathname !== '/') {
    await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  }

  if (PHASE === 'after-restart') {
    assertStep('重启持久化核验参数齐全（--expect-capture-id & --expect-text）', Boolean(EXPECT_CAPTURE_ID && EXPECT_TEXT));
    const headerCheck = await verifyReadyHeaderAndContract(page);
    const itemSel = `${SEL.sidebarCaptureItem}[data-capture-id="${EXPECT_CAPTURE_ID}"]`;
    await page.waitForSelector(itemSel, { visible: true, timeout: TIMEOUT_MS });
    const itemText = await page.$eval(itemSel, (el) => el.textContent?.trim() ?? '');
    assertStep('安全退出并重启后首页侧栏仍展示 UI 录入的念头', itemText.includes(EXPECT_TEXT), itemText);
    await saveShot(page, 'boot003d-capture-after-restart-home.png');

    await page.click(itemSel);
    await page.waitForSelector(SEL.detailText, { visible: true, timeout: TIMEOUT_MS });
    const detail = await page.$eval(SEL.detailText, (el) => el.textContent?.trim() ?? '');
    assertStep('重启后点击详情页正文与第一阶段输入完全一致', detail === EXPECT_TEXT);
    await saveShot(page, 'boot003d-capture-after-restart-detail.png');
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
  await saveShot(page, 'boot003d-capture-01-home-ready.png');
  await ensureDirectCaptureMode(page);

  const stamp = Date.now();
  const primaryText = `BOOT-003D 合成直记念头（真实首页 UI 录入 ${stamp}）`;
  const failureText = `BOOT-003D 合成失败重试念头（失败反馈验证 ${stamp}）`;

  // 1) 真实键盘输入 + 点击发送按钮提交
  const prevCount = (await page.$$(SEL.savedCard)).length;
  await clearAndType(page, SEL.textarea, primaryText);
  const btnEnabled = await page.$eval(SEL.sendBtn, (el) => !el.disabled);
  assertStep('输入念头文本后发送按钮可用', btnEnabled === true);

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
    '首页保存卡 DOM 与后端响应 ID 对账一致',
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
  await saveShot(page, 'boot003d-capture-02-created-via-ui.png');

  const links = await page.$$(SEL.openDetailLink);
  await links[links.length - 1].click();
  await page.waitForSelector(SEL.detailText, { visible: true, timeout: TIMEOUT_MS });
  const detailText = await page.$eval(SEL.detailText, (el) => el.textContent?.trim() ?? '');
  assertStep('点击详情链接进入详情页正文与输入完全一致', detailText === primaryText);
  await saveShot(page, 'boot003d-capture-03-detail.png');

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
    '写入失败时展示 alert 错误反馈、保留原文并提供重试与放回修改按钮',
    errDom.status === 'error' &&
      errDom.role === 'alert' &&
      errDom.text.length > 0 &&
      errDom.hasRetry &&
      errDom.hasRestore &&
      errDom.lastUser === failureText,
    JSON.stringify(errDom)
  );
  await saveShot(page, 'boot003d-capture-04-failure-feedback.png');

  await page.click(SEL.restoreBtn);
  const restored = await page.$eval(SEL.textarea, (el) => el.value);
  assertStep('点击「放回输入框修改」准确回填原文', restored === failureText);
  await clearAndType(page, SEL.textarea, '');

  page.off('request', failHandler);
  await page.setRequestInterception(false);

  const retryPromise = new Promise((r) => {
    pendingCaptureResolve = r;
  });
  await page.click(SEL.retryBtn);
  const retryEv = await Promise.race([
    retryPromise,
    new Promise((_, rej) => setTimeout(() => rej(new Error('等待重试保存超时')), TIMEOUT_MS)),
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
  await saveShot(page, 'boot003d-capture-05-retry-ok.png');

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
    assertStep('设置 500 时离线首屏仍默认直记模式', pressed === 'true');
    const offlineText = `BOOT-003D 设置失败离线直记 ${stamp}`;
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
    await saveShot(page, 'boot003d-capture-06-settings-fail-offline.png');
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
 * 6. Suite 3：V0.1 单进程单 Vault UI 门禁与核心业务页面保留核验
 * ========================================================================== */

async function runSingleVaultGuardSuite(page) {
  const origin = new URL(page.url()).origin;
  const headerCheck = await verifyReadyHeaderAndContract(page);

  // 1) 核验工作空间页：取消运行中热切换，展示安全退出后重启引导，零倒计时、零强制解锁
  await page.goto(`${origin}/workspace`, { waitUntil: 'networkidle' });
  await page.waitForSelector(SEL.wsSelectorCard, { visible: true, timeout: TIMEOUT_MS });

  const wsAudit = await page.evaluate(
    ({ guideSel, countdownSel, createSel, openSel }) => {
      const buttons = Array.from(document.querySelectorAll('button')).map((b) => ({
        text: b.textContent?.trim() ?? '',
        disabled: b.disabled,
      }));
      const forbiddenBtns = buttons.filter((b) =>
        /强制解锁|删除锁|绕过锁|忽略锁|强行打开|自动恢复|自动重启/.test(b.text)
      );
      const hotSwitchRecentBtns = buttons.filter((b) => !b.disabled && /^切换$/.test(b.text));
      return {
        hasRestartGuide: Boolean(document.querySelector(guideSel)),
        countdownCount: document.querySelectorAll(countdownSel).length,
        hasHotCreateBtn: Boolean(document.querySelector(createSel)),
        hasHotOpenBtn: Boolean(document.querySelector(openSel)),
        forbiddenBtns,
        hotSwitchRecentBtns,
      };
    },
    {
      guideSel: SEL.wsRestartSwitchGuide,
      countdownSel: SEL.wsLockCountdownForbidden,
      createSel: SEL.wsCreateBtn,
      openSel: SEL.wsOpenBtn,
    }
  );

  assertStep('活动 Vault 运行中工作空间页展示「安全退出后重启引导」', wsAudit.hasRestartGuide === true, JSON.stringify(wsAudit));
  assertStep(
    '活动 Vault 运行中工作空间页不暴露可点击的热切换 / 热创建 / 热打开按钮',
    !wsAudit.hasHotCreateBtn && !wsAudit.hasHotOpenBtn && wsAudit.hotSwitchRecentBtns.length === 0,
    JSON.stringify(wsAudit)
  );
  assertStep('工作空间页不存在自动恢复倒计时控件', wsAudit.countdownCount === 0);
  assertStep('工作空间页不存在强制解锁/自动恢复/自动重启按钮', wsAudit.forbiddenBtns.length === 0, JSON.stringify(wsAudit));
  await saveShot(page, 'boot003d-guard-01-workspace.png');

  // 2) 核验已有业务页面：知识大脑（/graph）与首页（/）完整保留并可正常渲染
  await page.goto(`${origin}/graph`, { waitUntil: 'networkidle' });
  const graphHasContent = await page.evaluate(() => document.body.innerText.trim().length > 0);
  assertStep('知识大脑页面（/graph）保留且正常渲染', graphHasContent === true);
  await saveShot(page, 'boot003d-guard-02-graph.png');

  await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  await page.waitForSelector(SEL.textarea, { visible: true, timeout: TIMEOUT_MS });
  assertStep('首页直记念头输入区完整保留', true);
  await saveShot(page, 'boot003d-guard-03-home.png');

  return { headerCheck, wsAudit };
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

  assertLoopbackUrl(CDP_URL, '--cdp-url');

  let extra = {};
  if (SUITE === 'first-create-vault') {
    extra = await runFirstCreateVaultSuite();
    if (process.exitCode === 2) {
      writeSummary(extra);
      return;
    }
  } else if (SUITE === 'home-capture' || SUITE === 'single-vault-guard') {
    const browser = await puppeteer.connect({ browserURL: CDP_URL, defaultViewport: null });
    try {
      const page = await findDesktopAppPage(browser);
      page.on('pageerror', (err) => pageErrors.push(err instanceof Error ? err.message : String(err)));
      extra = SUITE === 'home-capture' ? await runHomeCaptureSuite(page) : await runSingleVaultGuardSuite(page);
    } finally {
      await browser.disconnect();
    }
  } else {
    throw new Error(`不支持的 --suite=${SUITE}（允许值：first-create-vault | home-capture | single-vault-guard）`);
  }

  if (pageErrors.length > 0) {
    record('运行期间页面零未捕获异常', false, pageErrors.join(' | '));
  } else {
    record('运行期间页面零未捕获异常', true);
  }
  const summary = writeSummary(extra);
  if (summary.failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error('FATAL', err instanceof Error ? err.stack || err.message : String(err));
  record('脚本执行未发生致命异常', false, err instanceof Error ? err.message : String(err));
  writeSummary({ fatalError: err instanceof Error ? err.message : String(err) });
  process.exitCode = 1;
});
