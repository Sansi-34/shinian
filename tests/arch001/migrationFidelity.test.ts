/**
 * SHINIAN-ARCH-001H · 迁移资源单一事实源与 Git 字节保真自动化回归测试。
 *
 * 覆盖：
 *   MF-01  A（冻结历史基线）+ B（审核增量）+ C（运行时派生清单）+ D（磁盘原始字节）四者严格一致
 *   MF-02  .gitattributes 精确覆盖 36 份历史 SQL + 4 份历史 meta（-text -eol）、0034/0035 与未来 0036+（text eol=lf）
 *   MF-03  隔离 Git 索引经 core.autocrlf=true 过滤写入并在 false / true / input 下检出，42 份资源零失配
 *   MF-04  负向故障注入：字节漂移、未审核迁移、.gitattributes 缺失、Git blob 篡改、试图覆盖历史基线均必须真实失败
 *   MF-05  CI / 严格 Git 对象层模式下直接核验 HEAD 对象库 blob 字节（防止“本地磁盘对、Git blob 错”漏进仓库）
 */

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APPROVED_REL,
  BASELINE_REL,
  EXPECTED_MANIFEST_REL,
  GITATTRIBUTES_REL,
  inspectHistoricalBlobDrift,
  isGitWorkTree,
  verifyDerivedManifest,
  verifyGitAttributes,
  verifyGitTreeBlobs,
  verifyGitTreeStrict,
  verifyIsolatedAutocrlfCheckouts,
  verifyMigrationSources,
} from '../../scripts/arch/lib/migrationRegistry.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const TEMP_DIRS: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

after(() => {
  for (const dir of TEMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function copyTreeRaw(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyTreeRaw(src, dst);
    } else if (entry.isFile()) {
      fs.writeFileSync(dst, fs.readFileSync(src));
    }
  }
}

/** 复制最小迁移事实源夹具到系统临时目录，绝不修改真实仓库。 */
function cloneFixtureRepo(): string {
  const dir = makeTempDir('shinian-mf-fixture-');
  const filesToCopy = [
    BASELINE_REL,
    APPROVED_REL,
    EXPECTED_MANIFEST_REL,
    GITATTRIBUTES_REL,
    'ci/container/entrypoint.sh',
    'ci/source-snapshot-whitelist.json',
    'src/contracts/attemptTransitions.json',
  ];
  for (const rel of filesToCopy) {
    const src = path.join(REPO_ROOT, ...rel.split('/'));
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, fs.readFileSync(src));
  }
  for (const sub of ['drizzle/migrations', 'drizzle/control-migrations']) {
    const srcDir = path.join(REPO_ROOT, ...sub.split('/'));
    const dstDir = path.join(dir, ...sub.split('/'));
    copyTreeRaw(srcDir, dstDir);
  }
  return dir;
}

test('MF-01 单一事实源：A(冻结历史基线) + B(审核增量) + C(派生运行时清单) + D(磁盘字节) 严格一致', () => {
  const src = verifyMigrationSources(REPO_ROOT);
  assert.equal(src.ok, true, `事实源与磁盘校验失败：\n${src.errors.join('\n')}`);
  assert.ok(src.spec, 'spec 必须加载成功');
  const sqlFiles = src.spec.resources.filter((r: { kind: string }) => r.kind === 'sql');
  const metaFiles = src.spec.resources.filter((r: { kind: string }) => r.kind === 'meta');
  assert.equal(sqlFiles.length, 40, '当前应精确包含 40 份 SQL（39 租户 + 1 控制库）');
  assert.equal(metaFiles.length, 4, '当前应精确包含 4 份历史 meta JSON');

  const derived = verifyDerivedManifest(REPO_ROOT, src.spec);
  assert.equal(derived.ok, true, `派生清单校验失败：\n${derived.errors.join('\n')}`);
});

test('MF-02 Git 属性契约：历史迁移与 meta 为 -text -eol，新增与未来 0036+ 迁移及脚本契约为 text eol=lf', () => {
  if (!isGitWorkTree(REPO_ROOT)) return;
  const attrs = verifyGitAttributes(REPO_ROOT);
  assert.equal(attrs.ok, true, `.gitattributes 契约不满足：\n${attrs.errors.join('\n')}`);
});

test('MF-03 隔离 Git 索引三配置检出矩阵：core.autocrlf=false/true/input 下 40 份 SQL + 4 份 meta 零失配', () => {
  const res = verifyIsolatedAutocrlfCheckouts(REPO_ROOT);
  assert.equal(res.ok, true, `隔离 Git 检出存在字节漂移：\n${res.errors.join('\n')}`);
  for (const mode of ['false', 'true', 'input'] as const) {
    const entry = (res.matrix as Record<string, { sqlTotal: number; sqlMatched: number; metaTotal: number; metaMatched: number }>)[mode];
    assert.ok(entry, `缺少 ${mode} 检出结果`);
    assert.equal(entry.sqlMatched, 40, `autocrlf=${mode} 下 40 份 SQL 必须全部匹配`);
    assert.equal(entry.metaMatched, 4, `autocrlf=${mode} 下 4 份 meta JSON 必须全部匹配`);
  }
});

test('MF-04 负向门禁验证：字节漂移、未审核迁移、缺少 -text、Git blob 篡改及覆盖历史基线均必须真实失败', () => {
  // 1) 故意制造一次历史迁移 CRLF->LF 1 字节漂移
  const driftDir = cloneFixtureRepo();
  const target0014 = path.join(driftDir, 'drizzle/migrations/0014_workspace_owner.sql');
  const orig = fs.readFileSync(target0014);
  const stripped = Buffer.from(orig.toString('binary').replace(/\r\n/g, '\n'), 'binary');
  assert.notEqual(stripped.length, orig.length, '0014 原始字节应包含 CRLF');
  fs.writeFileSync(target0014, stripped);
  const driftRes = verifyMigrationSources(driftDir);
  assert.equal(driftRes.ok, false, '历史迁移 1 字节漂移必须被拦截');
  assert.ok(driftRes.errors.some((e: string) => e.includes('0014_workspace_owner.sql')));

  // 2) 故意在未经过 approved-migrations.json 审核时新增 0038，派生脚本必须拒绝生成
  const unapprovedDir = cloneFixtureRepo();
  fs.writeFileSync(
    path.join(unapprovedDir, 'drizzle/migrations/0038_unapproved.sql'),
    'CREATE TABLE rogue (id TEXT PRIMARY KEY);\n',
    'utf8',
  );
  const unapprovedSrc = verifyMigrationSources(unapprovedDir);
  assert.equal(unapprovedSrc.ok, false, '未审核的新增迁移必须被拦截');
  assert.ok(unapprovedSrc.errors.some((e: string) => e.includes('0038_unapproved.sql')));

  const genRes = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/ci/write-expected-migration-resources.mjs'), '--root', unapprovedDir],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(genRes.status, 0, '未审核迁移存在时 write-expected-migration-resources 必须非零退出');

  // 3) 故意去掉 .gitattributes 的历史 -text 规则，隔离 autocrlf 检出与属性校验都必须失败
  const badAttrDir = cloneFixtureRepo();
  fs.writeFileSync(
    path.join(badAttrDir, GITATTRIBUTES_REL),
    'drizzle/migrations/0034_attempt_plan_reference.sql text eol=lf\ndrizzle/migrations/0035_fts_projection.sql text eol=lf\n',
    'utf8',
  );
  execFileSync('git', ['init', '-q'], { cwd: badAttrDir });
  const badAttrCheck = verifyGitAttributes(badAttrDir);
  assert.equal(badAttrCheck.ok, false, '缺少历史 -text 规则时属性校验必须失败');
  const badIsoCheck = verifyIsolatedAutocrlfCheckouts(badAttrDir);
  assert.equal(badIsoCheck.ok, false, '缺少历史 -text 规则时隔离检出必须失败');

  // 4) 故意往隔离 Git tree 写入 1 字节被洗掉 CR 的历史 blob，verifyGitTreeBlobs 必须直接失败
  const badBlobDir = cloneFixtureRepo();
  execFileSync('git', ['init', '-q'], { cwd: badBlobDir });
  fs.writeFileSync(path.join(badBlobDir, 'drizzle/migrations/0014_workspace_owner.sql'), stripped);
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', 'drizzle'], { cwd: badBlobDir });
  const badTree = execFileSync('git', ['write-tree'], { cwd: badBlobDir, encoding: 'utf8' }).trim();
  const blobCheck = verifyGitTreeBlobs(badBlobDir, badTree);
  assert.equal(blobCheck.ok, false, 'Git blob 漂移必须被 verifyGitTreeBlobs 直接拦截');
  assert.ok(blobCheck.errors.some((e: string) => e.includes('0014_workspace_owner.sql')));

  // 5) 故意尝试运行 migrationsBaseline.mjs 覆盖历史基线，必须默认拒绝
  const baseGuard = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/arch/migrationsBaseline.mjs'), '--root', driftDir],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(baseGuard.status, 0, '历史基线被篡改时 migrationsBaseline.mjs 必须拒绝静默覆写');
});

test('MF-05 CI / 严格对象层模式：直接核验 Git HEAD 树对象、.gitattributes 与三配置检出零漂移', () => {
  const strict = process.env.GITHUB_ACTIONS === 'true' || process.env.SHINIAN_STRICT_GIT_BLOBS === '1';
  if (!strict || !isGitWorkTree(REPO_ROOT)) return;
  const strictRes = verifyGitTreeStrict(REPO_ROOT, 'HEAD');
  assert.equal(strictRes.ok, true, `Git HEAD 树存在迁移保真违规：\n${strictRes.errors.join('\n')}`);
});

test('MF-06 迁移基线防误写回归：--allow-append-release 必须被禁用，防止 A/B 重复登记破坏或误吞未审核 0036', () => {
  // 夹具 1：正常审核集合（36 历史 + 0034/0035 在 approved-migrations.json）
  // 若允许旧版单方面扫盘写入，会把 0034/0035 写入 baseline 却不清理 approved，导致 A/B 重复登记立刻破坏 SSOT。
  const approvedFixture = cloneFixtureRepo();
  const baselinePath1 = path.join(approvedFixture, ...BASELINE_REL.split('/'));
  const beforeBytes1 = fs.readFileSync(baselinePath1);
  const res1 = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/arch/migrationsBaseline.mjs'), '--root', approvedFixture, '--allow-append-release'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(res1.status, 0, '未实现原子归档前，--allow-append-release 必须非零退出以防止破坏 A/B 权威源');
  assert.deepEqual(fs.readFileSync(baselinePath1), beforeBytes1, '拒绝执行后冻结基线字节必须保持完全不变');
  const afterCheck1 = verifyMigrationSources(approvedFixture);
  assert.equal(afterCheck1.ok, true, `拒绝归档后原有审核集合仍应通过校验：\n${afterCheck1.errors.join('\n')}`);

  // 夹具 2：包含未审核模拟迁移 0038_unapproved_mock.sql
  // 若允许扫盘写入，会绕过人工审核门禁直接将未审核 0038 吞入冻结基线。
  const unapprovedFixture = cloneFixtureRepo();
  const baselinePath2 = path.join(unapprovedFixture, ...BASELINE_REL.split('/'));
  const beforeBytes2 = fs.readFileSync(baselinePath2);
  fs.writeFileSync(
    path.join(unapprovedFixture, 'drizzle/migrations/0038_unapproved_mock.sql'),
    'CREATE TABLE mock_unapproved_0038 (id TEXT PRIMARY KEY);\n',
    'utf8',
  );
  const res2 = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/arch/migrationsBaseline.mjs'), '--root', unapprovedFixture, '--allow-append-release'],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(res2.status, 0, '存在未审核 0038 时 --allow-append-release 必须非零退出');
  assert.deepEqual(fs.readFileSync(baselinePath2), beforeBytes2, '未审核 0038 绝不可被写入冻结基线');
  assert.equal(fs.readFileSync(baselinePath2, 'utf8').includes('0038_unapproved_mock.sql'), false);

  // 保留默认只读核验：正常夹具退出 0
  const readOnlyOk = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/arch/migrationsBaseline.mjs'), '--root', approvedFixture],
    { encoding: 'utf8', windowsHide: true },
  );
  assert.equal(readOnlyOk.status, 0, `默认只读核验必须保持可用：${readOnlyOk.stderr}`);
});

test('MF-07 精确空白规则：四份历史 CR 迁移通过 git diff --check，且普通 trailing-space 检查仍被严格保留', () => {
  const dir = cloneFixtureRepo();
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const histFour = [
    'drizzle/migrations/0014_workspace_owner.sql',
    'drizzle/migrations/0015_planning.sql',
    'drizzle/migrations/0016_practice.sql',
    'drizzle/migrations/0018_topic_metadata.sql',
  ];

  // 先在没有 .gitattributes 时把四份历史 SQL 按纯 LF 写入旧基线提交，模拟 HEAD 498d53e 历史状态
  const attrsAbs = path.join(dir, GITATTRIBUTES_REL);
  const attrsContent = fs.readFileSync(attrsAbs);
  fs.unlinkSync(attrsAbs);
  const originals = new Map<string, Buffer>();
  for (const rel of histFour) {
    const abs = path.join(dir, ...rel.split('/'));
    const raw = fs.readFileSync(abs);
    originals.set(rel, raw);
    fs.writeFileSync(abs, Buffer.from(raw.toString('binary').replace(/\r\n/g, '\n'), 'binary'));
  }
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '--', ...histFour], { cwd: dir });
  execFileSync(
    'git',
    ['-c', 'user.name=test', '-c', 'user.email=test@shinian.local', 'commit', '-q', '-m', 'simulate historical LF blobs'],
    { cwd: dir },
  );

  // 恢复冻结磁盘字节与正式 .gitattributes，按正确顺序先 add .gitattributes 再定向 --renormalize 四份路径
  fs.writeFileSync(attrsAbs, attrsContent);
  for (const [rel, raw] of originals.entries()) {
    fs.writeFileSync(path.join(dir, ...rel.split('/')), raw);
  }
  execFileSync('git', ['add', '--', GITATTRIBUTES_REL], { cwd: dir });
  execFileSync('git', ['add', '--renormalize', '--', ...histFour], { cwd: dir });

  // 正例：仅修复冻结行尾 CR，git diff --cached --check 必须 0 告警通过
  const cleanCheck = spawnSync('git', ['diff', '--cached', '--check'], { cwd: dir, encoding: 'utf8', windowsHide: true });
  assert.equal(cleanCheck.status, 0, `精确 cr-at-eol 规则下合法历史 CR 修复不应报空白错误：\n${cleanCheck.stdout}`);

  // 反例 A：在受 cr-at-eol 保护的 0014 某行人为加入真实尾随空格，git diff --check 必须拦截（非零退出）
  const path0014 = path.join(dir, 'drizzle/migrations/0014_workspace_owner.sql');
  const orig0014 = originals.get('drizzle/migrations/0014_workspace_owner.sql')!;
  const withTrailingSpace = Buffer.from(orig0014.toString('binary').replace('DELETE FROM sessions;\r\n', 'DELETE FROM sessions;   \r\n'), 'binary');
  fs.writeFileSync(path0014, withTrailingSpace);
  const badCheck0014 = spawnSync('git', ['diff', '--check', '--', 'drizzle/migrations/0014_workspace_owner.sql'], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.notEqual(badCheck0014.status, 0, '0014 引入真实尾随空格时 git diff --check 必须失败（禁止关闭 trailing-space）');
  assert.ok(badCheck0014.stdout.includes('trailing whitespace'), `应明确提示 trailing whitespace：${badCheck0014.stdout}`);

  // 反例 B：在普通非 CR 历史迁移（如 0034）引入真实尾随空格，git diff --check 同样必须拦截
  const path0034 = path.join(dir, 'drizzle/migrations/0034_attempt_plan_reference.sql');
  execFileSync('git', ['add', '--', 'drizzle/migrations/0034_attempt_plan_reference.sql'], { cwd: dir });
  fs.appendFileSync(path0034, '-- trailing space probe   \n', 'utf8');
  const badCheck0034 = spawnSync('git', ['diff', '--check', '--', 'drizzle/migrations/0034_attempt_plan_reference.sql'], {
    cwd: dir,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.notEqual(badCheck0034.status, 0, '普通迁移引入真实尾随空格时 git diff --check 必须失败');
});

test('MF-08 --git-tree 纯只读严检：绝不借工作区自修报绿，精确拦截遗漏历史 blob、未审 SQL、树内缺 .gitattributes 及清单漂移', () => {
  const dir = cloneFixtureRepo();
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const histFour = [
    'drizzle/migrations/0014_workspace_owner.sql',
    'drizzle/migrations/0015_planning.sql',
    'drizzle/migrations/0016_practice.sql',
    'drizzle/migrations/0018_topic_metadata.sql',
  ];

  // 1) 构造初始健康基线提交（先暂存 .gitattributes，再暂存全部受管文件）
  execFileSync('git', ['-c', 'core.autocrlf=true', 'add', '--', GITATTRIBUTES_REL], { cwd: dir });
  execFileSync(
    'git',
    ['-c', 'core.autocrlf=true', 'add', '--', BASELINE_REL, APPROVED_REL, EXPECTED_MANIFEST_REL, 'drizzle'],
    { cwd: dir },
  );
  const goodTree = execFileSync('git', ['write-tree'], { cwd: dir, encoding: 'utf8' }).trim();

  // 正例：健康暂存树运行 check-migration-fidelity --git-tree <goodTree> 必须退出 0 且三配置全 38/38 + 4/4
  const goodCli = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/ci/check-migration-fidelity.mjs'), '--root', dir, '--git-tree', goodTree, '--json'],
    { cwd: dir, encoding: 'utf8', windowsHide: true },
  );
  assert.equal(goodCli.status, 0, `健康暂存树校验应通过：\n${goodCli.stdout}\n${goodCli.stderr}`);
  const goodJson = JSON.parse(goodCli.stdout);
  assert.equal(goodJson.ok, true);
  assert.equal(goodJson.resolvedTreeOid, goodTree);
  for (const mode of ['false', 'true', 'input']) {
    assert.equal(goodJson.checks.treeAutocrlfCheckout.matrix[mode].sql, '40/40');
    assert.equal(goodJson.checks.treeAutocrlfCheckout.matrix[mode].meta, '4/4');
  }

  // 反例 1：故意遗漏 0014 blob（仍为旧 LF blob），即使工作区磁盘 0014 是正确的，--git-tree 必须失败
  const idxDir = makeTempDir('shinian-mf08-idx-');
  const buildMutatedTree = (name: string, mutator: (env: NodeJS.ProcessEnv) => void): string => {
    const idxFile = path.join(idxDir, `${name}.index`);
    const env = { ...process.env, GIT_INDEX_FILE: idxFile };
    execFileSync('git', ['read-tree', goodTree], { cwd: dir, env });
    mutator(env);
    return execFileSync('git', ['write-tree'], { cwd: dir, env, encoding: 'utf8' }).trim();
  };

  const orig0014 = fs.readFileSync(path.join(dir, 'drizzle/migrations/0014_workspace_owner.sql'));
  const lf0014 = Buffer.from(orig0014.toString('binary').replace(/\r\n/g, '\n'), 'binary');
  const lf0014Oid = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: dir, input: lf0014, encoding: 'utf8' }).trim();
  const missingBlobTree = buildMutatedTree('missing-0014-cr', (env) => {
    execFileSync(
      'git',
      ['update-index', '--cacheinfo', `100644,${lf0014Oid},drizzle/migrations/0014_workspace_owner.sql`],
      { cwd: dir, env },
    );
  });
  const badBlobCli = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/ci/check-migration-fidelity.mjs'), '--root', dir, '--git-tree', missingBlobTree],
    { cwd: dir, encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(badBlobCli.status, 0, '遗漏 0014 历史 CR blob 的树必须失败，绝不可因工作区正常而报绿');

  // 反例 2：树内添加未审核模拟 SQL（工作区磁盘并没有它），--git-tree 必须失败
  const rogueSqlOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: dir,
    input: 'CREATE TABLE rogue_0038 (id TEXT PRIMARY KEY);\n',
    encoding: 'utf8',
  }).trim();
  const rogueSqlTree = buildMutatedTree('rogue-0038', (env) => {
    execFileSync(
      'git',
      ['update-index', '--add', '--cacheinfo', `100644,${rogueSqlOid},drizzle/migrations/0038_unapproved.sql`],
      { cwd: dir, env },
    );
  });
  const rogueCli = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/ci/check-migration-fidelity.mjs'), '--root', dir, '--git-tree', rogueSqlTree],
    { cwd: dir, encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(rogueCli.status, 0, '树内包含未审核模拟 SQL 必须失败');

  // 反例 3：树内缺失 .gitattributes（工作区磁盘 .gitattributes 仍健康），--git-tree 必须失败
  const noAttrsTree = buildMutatedTree('no-gitattributes', (env) => {
    execFileSync('git', ['update-index', '--force-remove', '--', GITATTRIBUTES_REL], { cwd: dir, env });
  });
  const noAttrsCli = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/ci/check-migration-fidelity.mjs'), '--root', dir, '--git-tree', noAttrsTree],
    { cwd: dir, encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(noAttrsCli.status, 0, '树内缺少 .gitattributes 必须失败，绝不可偷读工作区 .gitattributes 报绿');

  // 反例 4：树内 expected-migration-resources.json 漂移（工作区清单仍健康），--git-tree 必须失败
  const staleManifestOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
    cwd: dir,
    input: JSON.stringify({ manifestVersion: 1, kind: 'shinian.migration-resources', dirs: { tenant: [], control: [] } }),
    encoding: 'utf8',
  }).trim();
  const staleManifestTree = buildMutatedTree('stale-manifest', (env) => {
    execFileSync(
      'git',
      ['update-index', '--cacheinfo', `100644,${staleManifestOid},${EXPECTED_MANIFEST_REL}`],
      { cwd: dir, env },
    );
  });
  const staleManifestCli = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts/ci/check-migration-fidelity.mjs'), '--root', dir, '--git-tree', staleManifestTree],
    { cwd: dir, encoding: 'utf8', windowsHide: true },
  );
  assert.notEqual(staleManifestCli.status, 0, '树内派生清单漂移必须失败，绝不可偷读工作区清单报绿');

  // 反例 5：inspectHistoricalBlobDrift 在磁盘历史字节损坏时必须硬拒绝（绝不自动补救）
  const corruptedDir = cloneFixtureRepo();
  execFileSync('git', ['init', '-q'], { cwd: corruptedDir });
  execFileSync('git', ['-c', 'core.autocrlf=false', 'add', '--', GITATTRIBUTES_REL, BASELINE_REL, APPROVED_REL, 'drizzle'], { cwd: corruptedDir });
  const corruptedTree = execFileSync('git', ['write-tree'], { cwd: corruptedDir, encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(corruptedDir, histFour[0]), lf0014);
  const inspectRes = inspectHistoricalBlobDrift(corruptedDir, corruptedTree);
  assert.equal(inspectRes.ok, false, '历史迁移磁盘字节偏离冻结值时 inspectHistoricalBlobDrift 必须拒绝');
  assert.deepEqual(inspectRes.diskCorrupted, [histFour[0]]);
});
