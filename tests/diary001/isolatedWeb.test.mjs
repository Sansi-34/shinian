/**
 * isolatedWeb.mjs 源码副本隔离、最小环境白名单、node_modules 联接边界、焦点竞态与入口门禁验证套件。
 * 进程生命周期与并发竞态测试见同目录 isolatedWebLifecycle.test.mjs。
 *
 * 严格无副作用：仅操作平台批准临时锚点内新建的合成目录与模拟子进程，绝不读写仓库真实数据库。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  ALLOWED_EXTRA_ENV_KEYS,
  DEFAULT_REQUIRED_SOURCE_ANCHORS,
  NODE_MODULES_LINK_BOUNDARY,
  approvedTempAnchorPaths,
  assertNoInheritedExternalTestRoot,
  assertSourceCopyClean,
  buildIsolatedBrowserEnv,
  buildIsolatedCleanupEnv,
  buildIsolatedServerEnv,
  classifySourceCopyEntry,
  createPureSourceCopy,
  resolveApprovedTempBase,
  resolveRepoNodeModulesDir,
  startIsolatedWeb,
  validateExtraEnv,
} from '../../scripts/lib/isolatedWeb.mjs';
import { TestIsolationError, isInsidePath, normalizeForCompare } from '../../scripts/lib/testIsolation.mjs';
import {
  GATE_STATUS_LOCKED,
  GATE_STATUS_UNLOCKED,
  KIND_APPROVED,
  KIND_LOCKED,
  KIND_PROHIBITED,
  KIND_UNKNOWN,
  TEST_COMMAND_NOT_APPROVED,
  TEST_COMMAND_NOT_APPROVED_EXIT_CODE,
  TestCommandGateError,
  assertInvocationApproved,
  classifyInvocation,
} from '../../scripts/lib/testCommandGate.mjs';
import {
  WORKTREE_ROOT,
  createMockChild,
  createSyntheticRepo,
  makeMatchingFetch,
  makePoisonedSourceEnv,
  withTempSandbox,
} from './isolatedWebTestHelpers.mjs';

// ============================================================================
// 问题 1：按相对路径及文件类型过滤纯源码副本，完整保留 src/db/ 全部 TS 源码并校验完整祖先路径
// ============================================================================

test('P1-1 classifySourceCopyEntry 精确保留 src/db 源码并排除顶层 db 与任意层级敏感/数据库文件', () => {
  // 允许项
  assert.equal(classifySourceCopyEntry('src/db', 'dir').allowed, true);
  assert.equal(classifySourceCopyEntry('src/db/db.ts', 'file').allowed, true);
  assert.equal(classifySourceCopyEntry('src/db/dataPaths.ts', 'file').allowed, true);
  assert.equal(classifySourceCopyEntry('src/db/schema.ts', 'file').allowed, true);
  assert.equal(classifySourceCopyEntry('src/server/index.ts', 'file').allowed, true);
  assert.equal(classifySourceCopyEntry('drizzle/migrations/0001.sql', 'file').allowed, true);
  assert.equal(classifySourceCopyEntry('dist/client/index.html', 'file').allowed, true);
  assert.equal(classifySourceCopyEntry('dist/client/manifest.webmanifest', 'file').allowed, true);
  assert.equal(classifySourceCopyEntry('package.json', 'file').allowed, true);
  assert.equal(classifySourceCopyEntry('tsconfig.json', 'file').allowed, true);

  // 顶层敏感目录/文件必须排除
  assert.equal(classifySourceCopyEntry('db', 'dir').allowed, false);
  assert.equal(classifySourceCopyEntry('db/shinian.sqlite', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('backups', 'dir').allowed, false);
  assert.equal(classifySourceCopyEntry('backups/snap.sqlite', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('output', 'dir').allowed, false);
  assert.equal(classifySourceCopyEntry('release', 'dir').allowed, false);
  assert.equal(classifySourceCopyEntry('.git', 'dir').allowed, false);
  assert.equal(classifySourceCopyEntry('node_modules', 'dir').allowed, false);
  assert.equal(classifySourceCopyEntry('.env', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('.env.local', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('master.key', 'file').allowed, false);

  // 任意层级数据库、密钥、.env、日志与未知类型必须排除
  assert.equal(classifySourceCopyEntry('src/db/test.sqlite', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('src/db/test.sqlite-wal', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('src/db/test.sqlite-shm', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('src/db/prod.db', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('src/db/master.key', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('src/db/.env.local', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('src/db/app.log', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('src/db/raw.bin', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('src/server/priv.pem', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('src/node_modules/pkg/index.js', 'file').allowed, false);
  assert.equal(classifySourceCopyEntry('desktop/main.ts', 'file').allowed, false);
});

test('P1-2 对当前独立工作树只读创建纯源码副本时完整保留 src/db/ 全部 TS 源码且零敏感文件', async () => {
  await withTempSandbox('shinian-test-p1-worktree-', (sandboxDir) => {
    const srcDbRealFiles = fs
      .readdirSync(path.join(WORKTREE_ROOT, 'src', 'db'))
      .filter((name) => name.endsWith('.ts'))
      .sort();
    assert.ok(srcDbRealFiles.length > 0, '工作树 src/db 下应存在 TS 源码文件');
    for (const coreFile of ['db.ts', 'schema.ts', 'dataPaths.ts']) {
      assert.equal(srcDbRealFiles.includes(coreFile), true, `工作树 src/db 应包含核心文件 ${coreFile}`);
    }

    // 兼容全新 CI 检出（test:unit 早于前端构建时 dist/client 尚未产出）与已构建本地工作树
    const hasBuiltClient = fs.existsSync(path.join(WORKTREE_ROOT, 'dist', 'client', 'index.html'));
    const copyOptions = hasBuiltClient
      ? {}
      : {
          requiredDirs: ['src', 'drizzle'],
          requiredSourceAnchors: DEFAULT_REQUIRED_SOURCE_ANCHORS.filter((a) => !a.startsWith('dist/client/')),
        };

    const copyDir = path.join(sandboxDir, 'pure-copy');
    fs.mkdirSync(copyDir, { recursive: true });
    createPureSourceCopy(WORKTREE_ROOT, copyDir, copyOptions);

    const copiedSrcDbFiles = fs
      .readdirSync(path.join(copyDir, 'src', 'db'))
      .filter((name) => name.endsWith('.ts'))
      .sort();
    assert.deepEqual(copiedSrcDbFiles, srcDbRealFiles);

    // 确认顶层不含真实 db/backups/output/release/.git/.env*
    const topEntries = fs.readdirSync(copyDir);
    for (const forbidden of ['db', 'backups', 'output', 'release', '.git', '.env', '.env.local', 'master.key']) {
      assert.equal(topEntries.includes(forbidden), false, `副本顶层不应出现 ${forbidden}`);
    }

    // 递归核验整个副本不含任何数据库或敏感扩展名
    assertSourceCopyClean(copyDir, copyOptions.requiredSourceAnchors ?? DEFAULT_REQUIRED_SOURCE_ANCHORS);
  });
});

test('P1-3 合成污染仓库复制时保留数据库源码、滤除全部真实库与嵌套敏感文件，并拒绝源码中的符号链接', async () => {
  await withTempSandbox('shinian-test-p1-synth-', (sandboxDir) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: true });
    const copyDir = path.join(sandboxDir, 'copy-clean');
    fs.mkdirSync(copyDir, { recursive: true });
    createPureSourceCopy(synthRepo, copyDir);

    // 合法程序源码全部保留
    assert.equal(fs.existsSync(path.join(copyDir, 'src', 'db', 'db.ts')), true);
    assert.equal(fs.existsSync(path.join(copyDir, 'src', 'db', 'schema.ts')), true);
    assert.equal(fs.existsSync(path.join(copyDir, 'src', 'db', 'dataPaths.ts')), true);
    assert.equal(fs.existsSync(path.join(copyDir, 'src', 'server', 'index.ts')), true);

    // 顶层与嵌套脏文件全部排除
    const mustNotExist = [
      'db',
      'backups',
      'output',
      'release',
      '.env',
      '.env.local',
      'master.key',
      'src/db/rogue.sqlite',
      'src/db/rogue.sqlite-wal',
      'src/db/rogue.sqlite-shm',
      'src/db/legacy.db',
      'src/db/master.key',
      'src/db/.env.local',
      'src/db/debug.log',
      'src/db/payload.bin',
      'src/server/private.pem',
      'drizzle/leak.sqlite',
      'dist/client/leak.key',
    ];
    for (const rel of mustNotExist) {
      assert.equal(fs.existsSync(path.join(copyDir, ...rel.split('/'))), false, `不应复制敏感文件：${rel}`);
    }

    // 若删去必需锚点 src/db/db.ts，assertSourceCopyClean 必须报错拦截
    fs.rmSync(path.join(copyDir, 'src', 'db', 'db.ts'));
    assert.throws(
      () => assertSourceCopyClean(copyDir, DEFAULT_REQUIRED_SOURCE_ANCHORS),
      (err) => err instanceof TestIsolationError && /src\/db\/db\.ts/.test(err.message),
    );
  });

  // 源目录中藏有符号链接/目录联接时必须 fail closed 拒绝
  await withTempSandbox('shinian-test-p1-symlink-', (sandboxDir) => {
    const synthRepo = createSyntheticRepo(sandboxDir, {
      includeDirtyFiles: false,
      includeSymlinkInSrc: true,
    });
    const copyDir = path.join(sandboxDir, 'copy-reject');
    fs.mkdirSync(copyDir, { recursive: true });
    assert.throws(
      () => createPureSourceCopy(synthRepo, copyDir),
      (err) => err instanceof TestIsolationError && /符号链接|目录联接|重解析点/.test(err.message),
    );
  });

  // 上级祖先目录联接防护：dist 为联接（即使 dist/client 是普通目录）、src/drizzle 为联接、或 repoRoot 位于联接父目录下均必须拒绝
  await withTempSandbox('shinian-test-p1-ancestor-link-', async (sandboxDir) => {
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const outsideDist = path.join(sandboxDir, 'outside-dist');
    fs.mkdirSync(path.join(outsideDist, 'client'), { recursive: true });
    fs.writeFileSync(path.join(outsideDist, 'client', 'index.html'), '<!doctype html><html>evil</html>\n', 'utf8');

    // 1) dist 为目录联接，dist/client 为其下普通目录 -> 完整祖先链校验必须拦截
    const repoWithLinkedDist = createSyntheticRepo(path.join(sandboxDir, 'case-dist'), { includeDirtyFiles: false });
    fs.rmSync(path.join(repoWithLinkedDist, 'dist'), { recursive: true, force: true });
    fs.symlinkSync(outsideDist, path.join(repoWithLinkedDist, 'dist'), linkType);
    const copyDist = path.join(sandboxDir, 'copy-dist-reject');
    fs.mkdirSync(copyDist, { recursive: true });
    assert.throws(
      () => createPureSourceCopy(repoWithLinkedDist, copyDist),
      (err) => err instanceof TestIsolationError && /符号链接|目录联接|重解析点/.test(err.message),
    );

    // 2) src 与 drizzle 自身为目录联接 -> 必须拦截
    for (const dirName of ['src', 'drizzle']) {
      const repoCase = createSyntheticRepo(path.join(sandboxDir, `case-${dirName}`), { includeDirtyFiles: false });
      const relocated = path.join(sandboxDir, `outside-${dirName}`);
      fs.renameSync(path.join(repoCase, dirName), relocated);
      fs.symlinkSync(relocated, path.join(repoCase, dirName), linkType);
      const copyOut = path.join(sandboxDir, `copy-${dirName}-reject`);
      fs.mkdirSync(copyOut, { recursive: true });
      assert.throws(
        () => createPureSourceCopy(repoCase, copyOut),
        (err) => err instanceof TestIsolationError && /符号链接|目录联接|重解析点/.test(err.message),
      );
    }

    // 3) repoRoot 的上级目录本身为联接 -> createPureSourceCopy 与 startIsolatedWeb 均须零副作用拒绝
    const realParent = path.join(sandboxDir, 'real-parent');
    const realRepo = createSyntheticRepo(realParent, { includeDirtyFiles: false });
    const linkedParent = path.join(sandboxDir, 'linked-parent');
    fs.symlinkSync(realParent, linkedParent, linkType);
    const repoViaLinkedParent = path.join(linkedParent, path.basename(realRepo));

    const copyParent = path.join(sandboxDir, 'copy-parent-reject');
    fs.mkdirSync(copyParent, { recursive: true });
    assert.throws(
      () => createPureSourceCopy(repoViaLinkedParent, copyParent),
      (err) => err instanceof TestIsolationError && /符号链接|目录联接|重解析点/.test(err.message),
    );

    const exclusiveTempDir = path.join(sandboxDir, 'exclusive-temp-parent');
    fs.mkdirSync(exclusiveTempDir, { recursive: true });
    await assert.rejects(
      () => startIsolatedWeb(0, {}, {
        repoRoot: repoViaLinkedParent,
        sourceEnv: makePoisonedSourceEnv({ TEMP: exclusiveTempDir, TMP: exclusiveTempDir, TMPDIR: exclusiveTempDir }),
      }),
      (err) => err instanceof TestIsolationError && /符号链接|目录联接|重解析点/.test(err.message),
    );
    assert.deepEqual(fs.readdirSync(exclusiveTempDir), []);
  });
});

// ============================================================================
// 问题 2：复用 testIsolation.mjs，三类子进程最小环境白名单、可信临时基目录与外部测试根拒绝
// ============================================================================

test('P2-1 拒绝外部 SHINIAN_TEST_ROOT 与不可信临时基目录，且零目录创建副作用', async () => {
  await withTempSandbox('shinian-test-p2-reject-', async (sandboxDir, approvedBase) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: false });
    const exclusiveTempDir = path.join(sandboxDir, 'exclusive-temp-p2');
    fs.mkdirSync(exclusiveTempDir, { recursive: true });
    const exclusiveEnv = (extra = {}) => makePoisonedSourceEnv({
      TEMP: exclusiveTempDir,
      TMP: exclusiveTempDir,
      TMPDIR: exclusiveTempDir,
      ...extra,
    });

    // 1. 外部 SHINIAN_TEST_ROOT（含小写变体与空串）全部零副作用拒绝
    assert.throws(
      () => assertNoInheritedExternalTestRoot({ SHINIAN_TEST_ROOT: sandboxDir }),
      (err) => err instanceof TestIsolationError && /SHINIAN_TEST_ROOT/.test(err.message),
    );
    assert.throws(
      () => assertNoInheritedExternalTestRoot({ shinian_test_root: '' }),
      (err) => err instanceof TestIsolationError && /shinian_test_root/i.test(err.message),
    );
    await assert.rejects(
      () => startIsolatedWeb(0, {}, {
        repoRoot: synthRepo,
        sourceEnv: exclusiveEnv({ SHINIAN_TEST_ROOT: sandboxDir }),
      }),
      (err) => err instanceof TestIsolationError && /SHINIAN_TEST_ROOT/.test(err.message),
    );

    // 2. 临时基目录指向仓库根、指向锚点外目录、指向符号链接/目录联接、含前后空白 -> 全部拒绝
    const anchors = approvedTempAnchorPaths(exclusiveEnv());
    assert.ok(anchors.length > 0, '当前平台应存在至少一个批准临时锚点');

    const tempVar = process.platform === 'win32' ? 'TEMP' : 'TMPDIR';

    assert.throws(
      () => resolveApprovedTempBase({
        sourceEnv: exclusiveEnv({ [tempVar]: synthRepo }),
        repoRoot: synthRepo,
      }),
      (err) => err instanceof TestIsolationError,
    );

    assert.throws(
      () => resolveApprovedTempBase({
        sourceEnv: exclusiveEnv({ [tempVar]: WORKTREE_ROOT }),
        repoRoot: WORKTREE_ROOT,
      }),
      (err) => err instanceof TestIsolationError,
    );

    assert.throws(
      () => resolveApprovedTempBase({
        sourceEnv: exclusiveEnv({ [tempVar]: ` ${approvedBase} ` }),
        repoRoot: synthRepo,
      }),
      (err) => err instanceof TestIsolationError,
    );

    // 即使联接位于批准锚点内，指向外部目录也必须被 assertNoSymlinkOrJunctionInChain 拒绝
    const tempJunction = path.join(sandboxDir, 'evil-temp-link');
    fs.symlinkSync(synthRepo, tempJunction, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(
      () => resolveApprovedTempBase({
        sourceEnv: exclusiveEnv({ [tempVar]: tempJunction }),
        repoRoot: synthRepo,
      }),
      (err) => err instanceof TestIsolationError && /符号链接|目录联接/.test(err.message),
    );

    // 3. validateExtraEnv 明确白名单校验：拒绝 NODE_OPTIONS/NODE_PATH/外部配置/保留键/代理/凭据，零副作用
    assert.equal(ALLOWED_EXTRA_ENV_KEYS.includes('NODE_OPTIONS'), false);
    assert.equal(ALLOWED_EXTRA_ENV_KEYS.includes('NODE_PATH'), false);
    assert.deepEqual(
      validateExtraEnv({
        SHINIAN_REQUIRE_LOGIN: '1',
        SHINIAN_OWNER_USERNAME: 'synth-user',
        SHINIAN_OWNER_PASSWORD: 'synth-password',
        SHINIAN_AI_TIMEOUT_MS: '5000',
      }),
      {
        SHINIAN_REQUIRE_LOGIN: '1',
        SHINIAN_OWNER_USERNAME: 'synth-user',
        SHINIAN_OWNER_PASSWORD: 'synth-password',
        SHINIAN_AI_TIMEOUT_MS: '5000',
      },
    );

    for (const badExtra of [
      { NODE_OPTIONS: '--require ./evil.cjs' },
      { node_options: '--inspect' },
      { NODE_PATH: sandboxDir },
      { NODE_EXTRA_CA_CERTS: path.join(sandboxDir, 'ca.pem') },
      { SHINIAN_GITHUB_API_BASE: 'https://evil.example' },
      { SHINIAN_WEB_SEARCH_URL: 'https://evil.example/search' },
      { SHINIAN_ALLOWED_HOSTS: 'evil.example' },
      { SHINIAN_MCP_ALLOW_LOCAL: '1' },
      { CUSTOM_EXTERNAL_CONFIG: 'arbitrary-value' },
      { shinian_owner_username: 'lowercase-bypass' },
      { TEMP: sandboxDir },
      { HTTP_PROXY: 'http://127.0.0.1:8888' },
      { OPENAI_API_KEY: 'sk-injected' },
      { SHINIAN_TEST_ROOT: sandboxDir },
    ]) {
      assert.throws(() => validateExtraEnv(badExtra), TestIsolationError);
      await assert.rejects(
        () => startIsolatedWeb(0, badExtra, {
          repoRoot: synthRepo,
          sourceEnv: exclusiveEnv(),
        }),
        (err) => err instanceof TestIsolationError,
      );
    }

    // 确认上述全部拒绝均未在独占临时基目录中留下任何新目录
    assert.deepEqual(fs.readdirSync(exclusiveTempDir), []);
  });
});

test('P2-2 测试服务、浏览器与清理子进程三类子进程均实施最小环境白名单并隔离 TEMP/TMP/TMPDIR', async () => {
  await withTempSandbox('shinian-test-p2-env-', async (sandboxDir) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: true });
    const poisonedEnv = makePoisonedSourceEnv();

    let latestSpawn = null;
    const capturedCleanupEnvs = [];
    const alivePids = new Set();

    const server = await startIsolatedWeb(
      0,
      { SHINIAN_REQUIRE_LOGIN: '1', SHINIAN_OWNER_USERNAME: 'synth-user' },
      {
        repoRoot: synthRepo,
        sourceEnv: poisonedEnv,
        _hooks: {
          allocatePortFn: async () => 45123,
          spawnFn(cmd, args, opts) {
            // 故意让优雅 kill 不立即退出，以触发清理子进程 killTreeFn 并捕获其 env
            const child = createMockChild(71001, { exitOnKill: false, exitOnForceKill: true });
            alivePids.add(child.pid);
            latestSpawn = { cmd, args, options: opts, child };
            return child;
          },
          fetchFn: makeMatchingFetch(() => latestSpawn),
          isPidAliveFn: (pid) => alivePids.has(pid),
          killTreeFn(pid, opts) {
            capturedCleanupEnvs.push({ pid, env: opts.env });
            alivePids.delete(pid);
            latestSpawn?.child?.markExited(null, 'SIGKILL');
          },
          gracefulTimeoutMs: 40,
          forceTimeoutMs: 200,
          verifyTimeoutMs: 100,
        },
      },
    );

    try {
      const forbiddenKeys = [
        'OPENAI_API_KEY',
        'ANTHROPIC_API_KEY',
        'DEEPSEEK_API_KEY',
        'AZURE_OPENAI_KEY',
        'MY_SERVICE_API_KEY',
        'HF_TOKEN',
        'GITHUB_TOKEN',
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'ALL_PROXY',
        'FTP_PROXY',
        'http_proxy',
        'https_proxy',
        'CUSTOM_PRIVATE_VAR',
        'SHINIAN_CHROME',
      ];

      // 1) 校验测试服务子进程环境
      const serverEnv = latestSpawn.options.env;
      for (const k of forbiddenKeys) {
        assert.equal(k in serverEnv, false, `测试服务不应继承 ${k}`);
      }
      assert.equal(serverEnv.NO_PROXY, '127.0.0.1,localhost');
      assert.equal(serverEnv.no_proxy, '127.0.0.1,localhost');
      assert.equal(normalizeForCompare(serverEnv.TEMP), normalizeForCompare(server.tmpDir));
      assert.equal(normalizeForCompare(serverEnv.TMP), normalizeForCompare(server.tmpDir));
      assert.equal(normalizeForCompare(serverEnv.TMPDIR), normalizeForCompare(server.tmpDir));
      assert.equal(isInsidePath(server.testRoot, server.tmpDir), true);
      assert.equal(serverEnv.SHINIAN_TEST_ROOT, server.testRoot);
      assert.equal(isInsidePath(server.testRoot, serverEnv.DATABASE_URL), true);
      assert.equal(server.envIsolationReport?.strippedFromChildren, true);
      assert.ok(server.envIsolationReport?.inheritedForbiddenKeys.includes('OPENAI_API_KEY'));

      // 2) 校验浏览器子进程启动配置与环境
      const browserOpts = server.getBrowserLaunchOptions({
        executablePath: 'C:/Synthetic/chrome.exe',
        headless: true,
      });
      for (const k of [...forbiddenKeys, 'DATABASE_URL', 'SHINIAN_TENANT_DB', 'SHINIAN_TEST_ROOT']) {
        assert.equal(k in browserOpts.env, false, `浏览器子进程不应继承 ${k}`);
      }
      assert.equal(browserOpts.env.NO_PROXY, '127.0.0.1,localhost');
      assert.equal(browserOpts.env.no_proxy, '127.0.0.1,localhost');
      assert.equal(normalizeForCompare(browserOpts.env.TEMP), normalizeForCompare(server.browserTmpDir));
      assert.equal(normalizeForCompare(browserOpts.env.TMP), normalizeForCompare(server.browserTmpDir));
      assert.equal(normalizeForCompare(browserOpts.env.TMPDIR), normalizeForCompare(server.browserTmpDir));
      assert.equal(isInsidePath(server.testRoot, server.browserTmpDir), true);
      assert.equal(normalizeForCompare(browserOpts.userDataDir), normalizeForCompare(server.browserUserDataDir));
      assert.equal(isInsidePath(server.testRoot, server.browserUserDataDir), true);
      assert.ok(browserOpts.args.includes('--disable-background-networking'));
      assert.ok(browserOpts.args.includes('--no-proxy-server'));

      // 拒绝外部覆写浏览器隔离 env / userDataDir
      assert.throws(() => server.getBrowserLaunchOptions({ env: { OPENAI_API_KEY: 'x' } }), TestIsolationError);
      assert.throws(() => server.getBrowserLaunchOptions({ userDataDir: sandboxDir }), TestIsolationError);
      for (const args of [
        ['--proxy-server=127.0.0.1:1234'], ['--USER-DATA-DIR', sandboxDir],
        ['--proxy-pac-url=file:///fake'], ['--host-resolver-rules=MAP * localhost'],
        ['--load-extension=' + sandboxDir], ['--'], ['--no-sandbox'], ['file:///fake'],
      ]) {
        assert.throws(() => server.getBrowserLaunchOptions({ args }), TestIsolationError);
      }
      assert.throws(() => server.getBrowserLaunchOptions({ args: '--user-data-dir' }), TestIsolationError);
      for (const overrides of [
        { ignoreDefaultArgs: true }, { debuggingPort: 9222 }, { enableExtensions: [sandboxDir] },
        { extraPrefsFirefox: { 'network.proxy.type': 1 } },
      ]) {
        assert.throws(() => server.getBrowserLaunchOptions(overrides), TestIsolationError);
      }
      assert.deepEqual(server.getBrowserLaunchOptions({ args: ['--no-proxy-server'] }).args, browserOpts.args);

      // 直接验证导出构造函数 buildIsolatedBrowserEnv / buildIsolatedCleanupEnv / buildIsolatedServerEnv
      const directCleanup = buildIsolatedCleanupEnv({
        sourceEnv: poisonedEnv,
        tmpDir: server.tmpDir,
        testRoot: server.testRoot,
      });
      assert.equal(directCleanup.report.strippedFromChildren, true);
      assert.equal('OPENAI_API_KEY' in directCleanup.env, false);

      const directBrowser = buildIsolatedBrowserEnv({
        sourceEnv: poisonedEnv,
        tmpDir: server.browserTmpDir,
        testRoot: server.testRoot,
      });
      assert.equal(directBrowser.report.strippedFromChildren, true);
      assert.equal('HTTP_PROXY' in directBrowser.env, false);

      const directServer = buildIsolatedServerEnv({
        sourceEnv: poisonedEnv,
        extraEnv: { SHINIAN_REQUIRE_LOGIN: '1' },
        tmpDir: server.tmpDir,
        dataRoot: server.testRoot,
        port: 45124,
        instanceId: 'synth-instance-id-123456',
        dbPath: path.join(server.testRoot, 'tenant.sqlite'),
        controlDbPath: path.join(server.testRoot, 'control.sqlite'),
        resourceDir: path.join(server.testRoot, 'resources'),
        backupDir: path.join(server.testRoot, 'backups'),
        keyPath: path.join(server.testRoot, 'master.key'),
      });
      assert.equal(directServer.report.strippedFromChildren, true);
      assert.equal('HTTPS_PROXY' in directServer.env, false);
    } finally {
      await server.close();
    }

    // 3) 校验清理子进程（killTreeFn）收到的最小白名单环境
    assert.equal(capturedCleanupEnvs.length, 1, '预期触发一次清理子进程强杀');
    const cleanupEnv = capturedCleanupEnvs[0].env;
    for (const k of [
      'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN',
      'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
      'SHINIAN_TENANT_DB', 'SHINIAN_TEST_ROOT', 'DATABASE_URL', 'CUSTOM_PRIVATE_VAR',
    ]) {
      assert.equal(k in cleanupEnv, false, `清理子进程不应继承 ${k}`);
    }
    assert.equal(cleanupEnv.NO_PROXY, '127.0.0.1,localhost');
    assert.equal(cleanupEnv.no_proxy, '127.0.0.1,localhost');
    assert.ok(cleanupEnv.TEMP && cleanupEnv.TMP && cleanupEnv.TMPDIR);
    assert.equal(cleanupEnv.TEMP, cleanupEnv.TMP);
    assert.equal(cleanupEnv.TEMP, cleanupEnv.TMPDIR);
  });
});

// ============================================================================
// 问题 4：node_modules 联接权限边界准确声明 + 防清理逃逸 + worktree 依赖解析
// ============================================================================

test('P4-1 准确声明 node_modules 普通目录联接不具备 OS 级只读保护，且防清理逃逸有效', async () => {
  assert.equal(NODE_MODULES_LINK_BOUNDARY.mode, 'shared-link-not-os-readonly');
  assert.equal(NODE_MODULES_LINK_BOUNDARY.osReadonlyProtected, false);
  assert.equal(NODE_MODULES_LINK_BOUNDARY.cleanupEscapeProtected, true);
  assert.match(NODE_MODULES_LINK_BOUNDARY.description, /不具备操作系统级只读保护/);

  for (const file of ['isolatedWeb.mjs', 'isolatedWebSourceCopy.mjs']) {
    const src = fs.readFileSync(path.join(WORKTREE_ROOT, 'scripts', 'lib', file), 'utf8');
    assert.equal(
      src.includes('attachReadonlyNodeModulesLink'),
      false,
      `${file} 不应保留误导性的 attachReadonlyNodeModulesLink 命名`,
    );
  }

  // 验证当前独立 git worktree 能够自动解析到合法的 node_modules 目录
  const resolvedWorktreeNm = resolveRepoNodeModulesDir(WORKTREE_ROOT);
  assert.equal(path.basename(resolvedWorktreeNm.targetPath).toLowerCase(), 'node_modules');
  assert.equal(fs.statSync(resolvedWorktreeNm.targetPath).isDirectory(), true);

  // 在合成仓库验证挂接联接元数据及清理绝不删除原 node_modules
  await withTempSandbox('shinian-test-p4-nm-', async (sandboxDir) => {
    const synthRepo = createSyntheticRepo(sandboxDir, { includeDirtyFiles: false });
    let latestSpawn = null;
    const alivePids = new Set();

    const server = await startIsolatedWeb(0, {}, {
      repoRoot: synthRepo,
      sourceEnv: makePoisonedSourceEnv(),
      _hooks: {
        allocatePortFn: async () => 46401,
        spawnFn(cmd, args, opts) {
          const child = createMockChild(86001, { exitOnKill: true });
          alivePids.add(child.pid);
          child.once('exit', () => alivePids.delete(child.pid));
          latestSpawn = { cmd, args, options: opts, child };
          return child;
        },
        fetchFn: makeMatchingFetch(() => latestSpawn),
        isPidAliveFn: (pid) => alivePids.has(pid),
        killTreeFn: () => {},
      },
    });

    assert.equal(server.nodeModulesBoundary?.osReadonlyProtected, false);
    assert.equal(server.nodeModulesBoundary?.cleanupEscapeProtected, true);
    assert.equal(server.nodeModulesBoundary?.mode, 'shared-link-not-os-readonly');
    assert.equal(fs.lstatSync(path.join(server.sourceDir, 'node_modules')).isSymbolicLink(), true);

    const savedSourceDir = server.sourceDir;
    await server.close();

    assert.equal(fs.existsSync(savedSourceDir), false);
    const sentinelPath = path.join(synthRepo, 'node_modules', 'sentinel-pkg', 'index.js');
    assert.equal(fs.existsSync(sentinelPath), true, '摘除联接并清理后宿主 node_modules 必须完好无损');
    assert.match(fs.readFileSync(sentinelPath, 'utf8'), /MUST_SURVIVE/);
  });
});

// ============================================================================
// 问题 5：无来源引导按钮异步焦点等待与关闭返还焦点竞态消除
// ============================================================================

test('P5-1 E2E 与前端组件均消除无来源引导按钮异步焦点竞态，且异步等待稳定通过', async () => {
  const e2eSource = fs.readFileSync(
    path.join(WORKTREE_ROOT, 'scripts', 'e2e_schedule_diary.mjs'),
    'utf8',
  );
  const modalSource = fs.readFileSync(
    path.join(WORKTREE_ROOT, 'src', 'client', 'v2', 'diary', 'SaveReflectionMemoryModal.tsx'),
    'utf8',
  );
  const diaryViewSource = fs.readFileSync(
    path.join(WORKTREE_ROOT, 'src', 'client', 'v2', 'diary', 'DailyDiaryView.tsx'),
    'utf8',
  );

  // 1. E2E 脚本必须使用 server.getBrowserLaunchOptions 隔离浏览器环境
  assert.match(e2eSource, /server\.getBrowserLaunchOptions\(/);

  // 2. E2E 脚本在点击无来源引导按钮后必须使用 waitForFunction 异步等待焦点落到 diary-sync-capture-btn
  const guideIdx = e2eSource.indexOf("tid('save-reflection-memory-guide-sync')");
  assert.ok(guideIdx > 0, '应包含无来源引导按钮点击步骤');
  const afterGuideSnippet = e2eSource.slice(guideIdx, guideIdx + 420);
  assert.match(afterGuideSnippet, /waitForFunction[\s\S]*document\.activeElement === el[\s\S]*tid\('diary-sync-capture-btn'\)/);
  assert.equal(
    afterGuideSnippet.includes('page.evaluate('),
    false,
    '无来源引导按钮焦点验证不得使用易竞态失败的同步 page.evaluate 快照',
  );

  // 3. 前端弹窗在点击引导按钮时应抑制 cleanup 中 opener.focus() 覆盖外部引导焦点
  assert.match(modalSource, /suppressRestoreFocusRef\.current = true/);
  assert.match(modalSource, /!suppressRestoreFocusRef\.current && opener && opener\.isConnected/);
  assert.match(diaryViewSource, /guideFocusTimerRef/);

  // 4. 无副作用异步时序模拟：验证同步快照在延迟聚焦时会误失败，而异步等待稳定成功
  const openerBtn = { id: 'diary-save-memory-open' };
  const syncBtn = { id: 'diary-sync-capture-btn' };
  const mockDoc = { activeElement: openerBtn };
  let modalOpen = true;
  let suppressRestoreFocus = false;

  // 模拟点击无来源引导按钮：抑制 opener 返还焦点 + 关闭弹窗 + 延迟宏任务将焦点移到 syncBtn
  function simulateClickGuideSync() {
    suppressRestoreFocus = true;
    modalOpen = false;
    // 模拟 React passive effect cleanup 晚于 DOM 卸载执行
    setTimeout(() => {
      if (!suppressRestoreFocus) {
        mockDoc.activeElement = openerBtn;
      }
      suppressRestoreFocus = false;
    }, 10).unref?.();
    // 模拟 DailyDiaryView 异步聚焦 syncCaptureBtn
    setTimeout(() => {
      mockDoc.activeElement = syncBtn;
    }, 25).unref?.();
  }

  simulateClickGuideSync();
  assert.equal(modalOpen, false);
  // 弹窗刚卸载的瞬间，同步检查仍是 openerBtn（旧实现必然竞态失败）
  assert.notEqual(mockDoc.activeElement, syncBtn);

  // 模拟 page.waitForFunction 异步轮询等待焦点落到 syncBtn
  async function waitForFocus(target, timeoutMs = 500) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (mockDoc.activeElement === target) return true;
      await new Promise((r) => setTimeout(r, 5));
    }
    return false;
  }

  const focused = await waitForFocus(syncBtn, 500);
  assert.equal(focused, true, '异步焦点等待应稳定等到焦点落至引导目标按钮');
  // 再等待一小段时间确认未被 React effect cleanup 抢回 openerBtn
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(mockDoc.activeElement, syncBtn, '焦点不应被弹窗卸载 cleanup 抢回原触发按钮');
});

// ============================================================================
// 附加安全核验：使用纯门禁判定接口与合成白名单验证入口门禁（绝不直接启动真实 E2E 入口）
// ============================================================================

test('GUARD-1 使用纯门禁判定接口与合成白名单校验 e2e_schedule_diary.mjs 入口门禁（零进程、零副作用）', () => {
  // 1. 静态核验 e2e_schedule_diary.mjs 在加载 puppeteer/isolatedWeb 之前接入 enforceEntryGate 并在非 0 时立即退出
  const e2eSource = fs.readFileSync(
    path.join(WORKTREE_ROOT, 'scripts', 'e2e_schedule_diary.mjs'),
    'utf8',
  );
  const gateIdx = e2eSource.indexOf("enforceEntryGate({ entryFile: 'scripts/e2e_schedule_diary.mjs'");
  const puppeteerIdx = e2eSource.indexOf("import('puppeteer-core')");
  const isolatedIdx = e2eSource.indexOf("import('./lib/isolatedWeb.mjs')");
  assert.ok(gateIdx > 0, 'e2e_schedule_diary.mjs 必须接入 enforceEntryGate');
  assert.ok(puppeteerIdx > gateIdx && isolatedIdx > gateIdx, '入口门禁必须在加载 puppeteer 与 isolatedWeb 之前执行');
  assert.match(e2eSource.slice(gateIdx, puppeteerIdx), /if\s*\(\s*gate\.exitCode\s*!==\s*0\s*\)\s*process\.exit\(\s*gate\.exitCode\s*\)/);

  const entryFile = 'scripts/e2e_schedule_diary.mjs';
  const basePolicy = { policy: { defaultDeny: true } };

  // 2. 合成白名单：未列入时 default deny -> unknown，assertInvocationApproved 抛 exitCode=4
  const defaultDenyWhitelist = {
    ...basePolicy,
    approved_isolation_diagnostics: { commands: [] },
    approved_after_reaudit_gate: { gateStatus: GATE_STATUS_LOCKED, topLevelEntries: [] },
    unmigrated_prohibited: { unmigratedTestScripts: [], unmigratedAuxiliaryAndE2eScripts: [] },
  };
  const unknownVerdict = classifyInvocation([], { entryFile, whitelist: defaultDenyWhitelist });
  assert.equal(unknownVerdict.kind, KIND_UNKNOWN);
  assert.throws(
    () => assertInvocationApproved([], { entryFile, whitelist: defaultDenyWhitelist }),
    (err) => err instanceof TestCommandGateError
      && err.code === TEST_COMMAND_NOT_APPROVED
      && err.exitCode === TEST_COMMAND_NOT_APPROVED_EXIT_CODE
      && err.verdict?.kind === KIND_UNKNOWN,
  );

  // 3. 合成白名单：列入 unmigrated_prohibited -> prohibited，拒绝且 exitCode=4
  const prohibitedWhitelist = {
    ...defaultDenyWhitelist,
    unmigrated_prohibited: {
      unmigratedTestScripts: [],
      unmigratedAuxiliaryAndE2eScripts: [entryFile],
    },
  };
  const prohibitedVerdict = classifyInvocation([], { entryFile, whitelist: prohibitedWhitelist });
  assert.equal(prohibitedVerdict.kind, KIND_PROHIBITED);
  assert.throws(
    () => assertInvocationApproved([], { entryFile, whitelist: prohibitedWhitelist }),
    (err) => err instanceof TestCommandGateError
      && err.exitCode === 4
      && err.verdict?.kind === KIND_PROHIBITED,
  );

  // 4. 合成白名单：列入待解锁门禁但仍为 LOCKED -> locked，拒绝且 exitCode=4
  const lockedWhitelist = {
    ...defaultDenyWhitelist,
    approved_after_reaudit_gate: {
      gateStatus: GATE_STATUS_LOCKED,
      topLevelEntries: [
        { id: 'synth-e2e-diary', entryFile, command: `node ${entryFile}` },
      ],
    },
  };
  const lockedVerdict = classifyInvocation([], { entryFile, whitelist: lockedWhitelist });
  assert.equal(lockedVerdict.kind, KIND_LOCKED);
  assert.equal(lockedVerdict.entryId, 'synth-e2e-diary');
  assert.throws(
    () => assertInvocationApproved([], { entryFile, whitelist: lockedWhitelist }),
    (err) => err instanceof TestCommandGateError
      && err.exitCode === 4
      && err.verdict?.kind === KIND_LOCKED,
  );

  // 5. 合成白名单：仅在门禁显式解锁（UNLOCKED_BY_AUTHORIZED_ACCEPTANCE）时才放行，绝不依赖真实白名单或启动真实 E2E
  const unlockedWhitelist = {
    ...lockedWhitelist,
    approved_after_reaudit_gate: {
      ...lockedWhitelist.approved_after_reaudit_gate,
      gateStatus: GATE_STATUS_UNLOCKED,
    },
  };
  const approvedVerdict = assertInvocationApproved([], { entryFile, whitelist: unlockedWhitelist });
  assert.equal(approvedVerdict.kind, KIND_APPROVED);
  assert.equal(approvedVerdict.entryId, 'synth-e2e-diary');
});
