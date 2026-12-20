#!/usr/bin/env node
/**
 * 拾念 SHINIAN · ARCH-001H.1 隔离 Git 对象层明确路径候选构建、拆分提交验证与发布一致性独立复验脚本。
 *
 * 用法：
 *   node scripts/ci/verify-arch001h-clean-checkout.mjs --out output/arch-001h1 [--offline] [--verify-splits] [--keep-temp]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import {
  DEFAULT_REPO_ROOT,
  analyzeLineEndings,
  inspectHistoricalBlobDrift,
  loadAuthoritySpec,
  sha256Buffer,
  verifyGitTreeStrict,
} from '../arch/lib/migrationRegistry.mjs';
import {
  APPROVED_COMMIT_PLAN,
  NPM_BIN,
  compareArtifactDirs,
  copyDirFilesIfMissing,
  exportTreeToDir,
  isForbiddenPath,
  listFilesRecursive,
  parseUnitSummary,
  runCmd,
} from './arch001hCandidatePlan.mjs';

function parseArgs(argv) {
  const opts = {
    repo: DEFAULT_REPO_ROOT,
    out: path.join(DEFAULT_REPO_ROOT, 'output', 'arch-001h1'),
    offline: false,
    verifySplits: false,
    keepTemp: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo') opts.repo = path.resolve(argv[++i] ?? '');
    else if (arg === '--out') opts.out = path.resolve(argv[++i] ?? '');
    else if (arg === '--offline') opts.offline = true;
    else if (arg === '--verify-splits') opts.verifySplits = true;
    else if (arg === '--keep-temp') opts.keepTemp = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repoRoot = fs.realpathSync.native(opts.repo);
  const outDir = path.resolve(opts.out);
  const logsDir = path.join(outDir, 'verification-logs');
  fs.mkdirSync(logsDir, { recursive: true });

  const saveLog = (name, result) => {
    const content = [
      `# Command: ${result.command}`,
      `# ExitCode: ${result.status}`,
      `# ElapsedMs: ${result.elapsedMs}`,
      '',
      '=== STDOUT ===',
      result.stdout,
      '',
      '=== STDERR ===',
      result.stderr,
    ].join('\n');
    fs.writeFileSync(path.join(logsDir, name), content, 'utf8');
  };

  const authority = loadAuthoritySpec(repoRoot);
  if (!authority.ok) {
    throw new Error(`权威事实源校验失败：\n${authority.errors.join('\n')}`);
  }

  const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  const realStagedCheck = execFileSync('git', ['diff', '--cached', '--name-status'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  if (realStagedCheck !== '') {
    throw new Error(`真实暂存区非空，停止执行以保护用户暂存状态：\n${realStagedCheck}`);
  }

  // 0. 核对全部 40 份冻结历史迁移（36 SQL + 4 meta）的磁盘原始字节（绝不依赖 git status，绝不改写历史 SQL 补救）
  const histInspection = inspectHistoricalBlobDrift(repoRoot, headCommit, { spec: authority });
  if (!histInspection.ok) {
    throw new Error(`历史迁移磁盘原始字节偏离冻结值，拒绝继续：\n${histInspection.errors.join('\n')}`);
  }

  const approvedAllSet = new Set();
  for (const unit of APPROVED_COMMIT_PLAN) {
    for (const p of [...unit.addOrModify, ...unit.renormalizeHistorical, ...unit.remove]) {
      if (isForbiddenPath(p)) throw new Error(`明确审核路径清单误含禁止路径：${p}`);
      approvedAllSet.add(p);
    }
  }

  const statusRaw = execFileSync('git', ['status', '--porcelain', '-z', '-uall'], {
    cwd: repoRoot,
    maxBuffer: 20 * 1024 * 1024,
  }).toString('utf8');
  const unexpectedWorktreePaths = statusRaw
    .split('\0')
    .filter(Boolean)
    .filter((rawEntry) => !approvedAllSet.has(rawEntry.slice(3)));
  if (unexpectedWorktreePaths.length > 0) {
    throw new Error(`发现未在明确审核路径清单中的工作区变更：\n${unexpectedWorktreePaths.join('\n')}`);
  }

  for (const unit of APPROVED_COMMIT_PLAN) {
    for (const p of [...unit.addOrModify, ...unit.renormalizeHistorical]) {
      if (!fs.existsSync(path.join(repoRoot, ...p.split('/')))) {
        throw new Error(`明确审核路径缺失（${unit.id}）：${p}`);
      }
    }
  }

  const expectedRenorm = [...APPROVED_COMMIT_PLAN[0].renormalizeHistorical].sort();
  const actualDrift = [...histInspection.blobDriftPaths].sort();
  if (JSON.stringify(expectedRenorm) !== JSON.stringify(actualDrift)) {
    throw new Error(`HEAD 历史 blob 漂移集合与定向 --renormalize 集合不符：预期=[${expectedRenorm.join(', ')}]，实际=[${actualDrift.join(', ')}]`);
  }

  const npmCacheDir = runCmd(NPM_BIN, ['config', 'get', 'cache'], { cwd: repoRoot }).stdout.trim();
  const tmpRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shinian-arch001h1-clean-'));
  console.log(`[arch-001h.1] repoRoot=${repoRoot} headCommit=${headCommit} offline=${opts.offline} verifySplits=${opts.verifySplits}`);

  try {
    // 1. 从逐字节复制的真实 .git/index 起步，按明确路径计划分步暂存
    const isoObjects = path.join(tmpRoot, 'git-objects');
    const isoIndex = path.join(tmpRoot, 'copied-real.index');
    fs.mkdirSync(isoObjects, { recursive: true });
    fs.writeFileSync(isoIndex, fs.readFileSync(path.join(repoRoot, '.git', 'index')));

    const isoGitEnv = {
      ...process.env,
      GIT_INDEX_FILE: isoIndex,
      GIT_OBJECT_DIRECTORY: isoObjects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(repoRoot, '.git', 'objects'),
    };
    const commitAuthorEnv = {
      ...isoGitEnv,
      GIT_AUTHOR_NAME: 'SHINIAN ARCH-001H.1 Verifier',
      GIT_AUTHOR_EMAIL: 'verifier@shinian.local',
      GIT_COMMITTER_NAME: 'SHINIAN ARCH-001H.1 Verifier',
      GIT_COMMITTER_EMAIL: 'verifier@shinian.local',
    };

    const splitTrees = [];
    let parentCommit = headCommit;

    for (const unit of APPROVED_COMMIT_PLAN) {
      if (unit.addOrModify.length > 0) {
        execFileSync('git', ['add', '--', ...unit.addOrModify], { cwd: repoRoot, env: isoGitEnv, stdio: ['ignore', 'pipe', 'pipe'] });
      }
      if (unit.renormalizeHistorical.length > 0) {
        execFileSync('git', ['add', '--renormalize', '--', ...unit.renormalizeHistorical], {
          cwd: repoRoot,
          env: isoGitEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }
      if (unit.remove.length > 0) {
        execFileSync('git', ['rm', '--cached', '--quiet', '--', ...unit.remove], {
          cwd: repoRoot,
          env: isoGitEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      }

      const treeOid = execFileSync('git', ['write-tree'], { cwd: repoRoot, env: isoGitEnv, encoding: 'utf8' }).trim();
      const commitOid = execFileSync(
        'git',
        ['commit-tree', treeOid, '-p', parentCommit, '-m', unit.title],
        { cwd: repoRoot, env: commitAuthorEnv, encoding: 'utf8' },
      ).trim();

      const diffCheck = runCmd('git', ['diff', '--check', parentCommit, treeOid], { cwd: repoRoot, env: isoGitEnv });
      saveLog(`split-${unit.id}-diff-check.log`, diffCheck);
      if (diffCheck.status !== 0) {
        throw new Error(`${unit.id} git diff --check 未通过（exit=${diffCheck.status}）：\n${diffCheck.stdout}`);
      }

      const stepDiffFiles = execFileSync('git', ['diff', '--no-renames', '--name-status', parentCommit, treeOid], {
        cwd: repoRoot,
        env: isoGitEnv,
        encoding: 'utf8',
      }).trim().split(/\r?\n/).filter(Boolean);

      splitTrees.push({
        id: unit.id,
        title: unit.title,
        parentCommit,
        treeOid,
        commitOid,
        diffCheckExit: diffCheck.status,
        changedFileCount: stepDiffFiles.length,
        changedFiles: stepDiffFiles,
      });
      parentCommit = commitOid;
      console.log(`[arch-001h.1] ${unit.id}: tree=${treeOid} commit=${commitOid} files=${stepDiffFiles.length} diffCheck=0`);
    }

    const candidateTreeOid = splitTrees[splitTrees.length - 1].treeOid;
    const candidateCommitOid = splitTrees[splitTrees.length - 1].commitOid;

    // 2. 审查最终候选差异中的每一个文件 + 针对唯一最终树号运行官方只读门禁
    const fullDiffNameStatus = execFileSync('git', ['diff', '--no-renames', '--name-status', headCommit, candidateTreeOid], {
      cwd: repoRoot,
      env: isoGitEnv,
      encoding: 'utf8',
      maxBuffer: 20 * 1024 * 1024,
    }).trim().split(/\r?\n/).filter(Boolean);

    const auditedDiffEntries = [];
    const forbiddenHits = [];
    const unapprovedHits = [];
    for (const line of fullDiffNameStatus) {
      const [statusCode, ...rest] = line.split('\t');
      const rel = rest.join('\t');
      const forbidden = isForbiddenPath(rel);
      const approved = approvedAllSet.has(rel);
      if (forbidden) forbiddenHits.push(rel);
      if (!approved) unapprovedHits.push(rel);
      auditedDiffEntries.push({ status: statusCode, path: rel, approved, forbidden });
    }
    if (forbiddenHits.length > 0 || unapprovedHits.length > 0) {
      throw new Error(`最终候选差异审查失败：forbidden=[${forbiddenHits.join(', ')}], unapproved=[${unapprovedHits.join(', ')}]`);
    }

    const finalDiffCheck = runCmd('git', ['diff', '--check', headCommit, candidateTreeOid], { cwd: repoRoot, env: isoGitEnv });
    saveLog('final-tree-diff-check.log', finalDiffCheck);
    if (finalDiffCheck.status !== 0) throw new Error(`最终候选树 git diff --check 失败：\n${finalDiffCheck.stdout}`);

    const cliTreeCheck = runCmd(NPM_BIN, ['run', 'check:migrations', '--', '--git-tree', candidateTreeOid], { cwd: repoRoot, env: isoGitEnv });
    saveLog('final-tree-check-migrations.log', cliTreeCheck);
    if (cliTreeCheck.status !== 0) throw new Error(`明确树号只读门禁失败：\n${cliTreeCheck.stdout}\n${cliTreeCheck.stderr}`);
    console.log(`[arch-001h.1] npm run check:migrations -- --git-tree ${candidateTreeOid} => exit 0`);

    const commit2TreeCheck = runCmd(NPM_BIN, ['run', 'check:migrations', '--', '--tree-only', '--git-tree', splitTrees[1].treeOid], {
      cwd: repoRoot,
      env: isoGitEnv,
    });
    saveLog('split-commit-2-check-migrations.log', commit2TreeCheck);
    if (commit2TreeCheck.status !== 0) throw new Error(`Commit 2 中间树只读门禁失败：\n${commit2TreeCheck.stdout}`);

    const patchBuf = execFileSync('git', ['diff', '--binary', headCommit, candidateTreeOid], {
      cwd: repoRoot,
      env: isoGitEnv,
      maxBuffer: 100 * 1024 * 1024,
    });
    const patchPath = path.join(outDir, 'arch-001h1-candidate.patch');
    const patchSha256 = sha256Buffer(patchBuf);
    fs.writeFileSync(patchPath, patchBuf);
    fs.writeFileSync(`${patchPath}.sha256`, `${patchSha256}  arch-001h1-candidate.patch\n`, 'utf8');
    fs.writeFileSync(
      path.join(logsDir, 'candidate-diff-stat.txt'),
      execFileSync('git', ['diff', '--stat', headCommit, candidateTreeOid], { cwd: repoRoot, env: isoGitEnv, encoding: 'utf8' }),
      'utf8',
    );

    // 3. 同一唯一最终树号导出到 false / true / input 三目录，校验 38 SQL + 4 meta
    const autocrlfModes = ['false', 'true', 'input'];
    const migrationRelSet = new Set(authority.resources.map((r) => r.relPath));
    const checkoutDirs = {};
    const matrixPerFile = Object.fromEntries(authority.resources.map((r) => [
      r.relPath,
      { relPath: r.relPath, kind: r.kind, source: r.source, expectedBytes: r.bytes, expectedSha256: r.sha256, expectedEol: r.expectedEol, results: {} },
    ]));
    const matrixSummary = {};

    for (const mode of autocrlfModes) {
      const workDir = path.join(tmpRoot, `checkout-${mode}`);
      checkoutDirs[mode] = workDir;
      exportTreeToDir(repoRoot, candidateTreeOid, mode, workDir, path.join(tmpRoot, `checkout-${mode}.index`), isoGitEnv);

      for (const forbidden of [
        'node_modules',
        'dist',
        'desktop/dist',
        '.env.local',
        'db',
        'backups',
        'output/arch-001h',
        'output/arch-001h1',
        'output/qoder-submission',
        '.git',
      ]) {
        if (fs.existsSync(path.join(workDir, ...forbidden.split('/')))) {
          throw new Error(`隔离导出目录 checkout-${mode} 意外包含禁止项：${forbidden}`);
        }
      }

      const diskMigrations = [
        ...listFilesRecursive(path.join(workDir, 'drizzle/migrations')).map((p) => `drizzle/migrations/${p}`),
        ...listFilesRecursive(path.join(workDir, 'drizzle/control-migrations')).map((p) => `drizzle/control-migrations/${p}`),
      ].sort();
      const undeclared = diskMigrations.filter((p) => !migrationRelSet.has(p));

      let sqlMatched = 0;
      let metaMatched = 0;
      let historicalMatched = 0;
      let approvedMatched = 0;
      const mismatches = [];

      for (const res of authority.resources) {
        const buf = fs.readFileSync(path.join(workDir, ...res.relPath.split('/')));
        const actualSha = sha256Buffer(buf);
        const eol = analyzeLineEndings(buf);
        const ok = buf.length === res.bytes && actualSha === res.sha256;
        matrixPerFile[res.relPath].results[mode] = { ok, bytes: buf.length, sha256: actualSha, crlf: eol.crlf, lfOnly: eol.lfOnly };
        if (ok) {
          if (res.kind === 'sql') sqlMatched += 1;
          else metaMatched += 1;
          if (res.source === 'baseline') historicalMatched += 1;
          if (res.source === 'approved') approvedMatched += 1;
        } else {
          mismatches.push(res.relPath);
        }
      }

      matrixSummary[mode] = {
        sqlTotal: 38,
        sqlMatched,
        metaTotal: 4,
        metaMatched,
        historicalTotal: 36,
        historicalMatched,
        approvedTotal: 2,
        approvedMatched,
        undeclaredCount: undeclared.length,
        undeclared,
        mismatches,
        ok: mismatches.length === 0 && undeclared.length === 0,
      };
      console.log(`[arch-001h.1] checkout-${mode}: sql=${sqlMatched}/38 meta=${metaMatched}/4 undeclared=${undeclared.length}`);
    }

    // 4. 临时裸仓库 + 三次真实 git clone（false / true / input）+ 补丁净套用验证
    const bareClone = path.join(tmpRoot, 'bare-full.git');
    execFileSync('git', ['clone', '--bare', '-q', repoRoot, bareClone]);
    copyDirFilesIfMissing(isoObjects, path.join(bareClone, 'objects'));
    execFileSync('git', ['update-ref', 'refs/heads/arch-001h1-candidate', candidateCommitOid], { cwd: bareClone });
    execFileSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/arch-001h1-candidate'], { cwd: bareClone });

    const realCloneResults = {};
    const realCloneDirs = {};
    for (const mode of autocrlfModes) {
      const cloneDir = path.join(tmpRoot, `real-clone-${mode}`);
      realCloneDirs[mode] = cloneDir;
      execFileSync('git', ['clone', '-q', '-c', `core.autocrlf=${mode}`, bareClone, cloneDir]);
      const statusClean = execFileSync('git', ['-c', `core.autocrlf=${mode}`, 'status', '--short'], { cwd: cloneDir, encoding: 'utf8' }).trim();
      const headTree = execFileSync('git', ['rev-parse', 'HEAD^{tree}'], { cwd: cloneDir, encoding: 'utf8' }).trim();
      const checkRes = runCmd(
        process.execPath,
        [path.join(cloneDir, 'scripts/ci/check-migration-fidelity.mjs'), '--root', cloneDir, '--strict-git-blobs', '--json'],
        { cwd: cloneDir },
      );
      saveLog(`real-clone-${mode}-check-migrations-strict.log`, checkRes);
      realCloneResults[mode] = {
        ok: checkRes.status === 0 && statusClean === '' && headTree === candidateTreeOid,
        headTreeOid: headTree,
        matchesCandidateTree: headTree === candidateTreeOid,
        gitStatusClean: statusClean === '',
        gitStatus: statusClean,
        checkMigrationsStrictExit: checkRes.status,
      };
      console.log(`[arch-001h.1] real git clone (${mode}): strictExit=${checkRes.status} statusClean=${statusClean === ''} treeMatch=${headTree === candidateTreeOid}`);
    }

    const patchApplyDir = path.join(tmpRoot, 'patch-apply-check');
    execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', repoRoot, patchApplyDir]);
    execFileSync('git', ['checkout', '-q', headCommit], { cwd: patchApplyDir });
    const applyCheck = runCmd('git', ['apply', '--check', patchPath], { cwd: patchApplyDir });
    const applyRun = runCmd('git', ['apply', '--index', patchPath], { cwd: patchApplyDir });
    const appliedDiffCheck = applyRun.status === 0
      ? runCmd('git', ['diff', '--cached', '--check'], { cwd: patchApplyDir })
      : { status: 1, stdout: '', stderr: 'apply failed', command: 'git diff --cached --check', elapsedMs: 0 };
    const appliedTreeOid = applyRun.status === 0
      ? execFileSync('git', ['write-tree'], { cwd: patchApplyDir, encoding: 'utf8' }).trim()
      : null;
    saveLog('patch-apply-check.log', applyCheck);
    saveLog('patch-apply-run.log', applyRun);
    saveLog('patch-apply-diff-check.log', appliedDiffCheck);
    const patchApplyVerification = {
      checkExit: applyCheck.status,
      applyExit: applyRun.status,
      postApplyDiffCheckExit: appliedDiffCheck.status,
      appliedTreeOid,
      matchesCandidateTree: appliedTreeOid === candidateTreeOid,
    };
    if (applyCheck.status !== 0 || applyRun.status !== 0 || appliedDiffCheck.status !== 0 || appliedTreeOid !== candidateTreeOid) {
      throw new Error(`候选补丁套用验证未通过：${JSON.stringify(patchApplyVerification)}`);
    }

    // 5. 三项定向负向故障实验（绝不污染原仓库）
    const negativeProbes = {};
    {
      const badIdx = path.join(tmpRoot, 'neg-missing-blob.index');
      const negEnv = { ...isoGitEnv, GIT_INDEX_FILE: badIdx };
      execFileSync('git', ['read-tree', candidateTreeOid], { cwd: repoRoot, env: negEnv });
      const old0014Oid = execFileSync('git', ['rev-parse', `${headCommit}:drizzle/migrations/0014_workspace_owner.sql`], {
        cwd: repoRoot,
        env: negEnv,
        encoding: 'utf8',
      }).trim();
      execFileSync('git', ['update-index', '--cacheinfo', `100644,${old0014Oid},drizzle/migrations/0014_workspace_owner.sql`], {
        cwd: repoRoot,
        env: negEnv,
      });
      const badTreeOid = execFileSync('git', ['write-tree'], { cwd: repoRoot, env: negEnv, encoding: 'utf8' }).trim();
      const res = runCmd(NPM_BIN, ['run', 'check:migrations', '--', '--git-tree', badTreeOid], { cwd: repoRoot, env: negEnv });
      saveLog('negative-1-missing-0014-blob.log', res);
      negativeProbes.missingHistoricalBlob = { badTreeOid, exitCode: res.status, caughtAsExpected: res.status !== 0 };
    }
    {
      const badIdx = path.join(tmpRoot, 'neg-unapproved-sql.index');
      const negEnv = { ...isoGitEnv, GIT_INDEX_FILE: badIdx };
      execFileSync('git', ['read-tree', candidateTreeOid], { cwd: repoRoot, env: negEnv });
      const rogueOid = execFileSync('git', ['hash-object', '-w', '--stdin'], {
        cwd: repoRoot,
        env: negEnv,
        input: 'CREATE TABLE rogue_probe_0036 (id TEXT PRIMARY KEY);\n',
        encoding: 'utf8',
      }).trim();
      execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${rogueOid},drizzle/migrations/0036_unapproved_probe.sql`], {
        cwd: repoRoot,
        env: negEnv,
      });
      const badTreeOid = execFileSync('git', ['write-tree'], { cwd: repoRoot, env: negEnv, encoding: 'utf8' }).trim();
      const res = runCmd(NPM_BIN, ['run', 'check:migrations', '--', '--git-tree', badTreeOid], { cwd: repoRoot, env: negEnv });
      saveLog('negative-2-unapproved-0036.log', res);
      negativeProbes.unapprovedMockSql = { badTreeOid, exitCode: res.status, caughtAsExpected: res.status !== 0 };
    }
    {
      const wsClone = path.join(tmpRoot, 'neg-trailing-space-clone');
      execFileSync('git', ['clone', '-q', '-c', 'core.autocrlf=false', bareClone, wsClone]);
      const p0014 = path.join(wsClone, 'drizzle/migrations/0014_workspace_owner.sql');
      fs.writeFileSync(
        p0014,
        Buffer.from(fs.readFileSync(p0014).toString('binary').replace('DELETE FROM sessions;\r\n', 'DELETE FROM sessions;   \r\n'), 'binary'),
      );
      const res0014 = runCmd('git', ['diff', '--check', '--', 'drizzle/migrations/0014_workspace_owner.sql'], { cwd: wsClone });
      saveLog('negative-3a-trailing-space-0014.log', res0014);
      const p0034 = path.join(wsClone, 'drizzle/migrations/0034_attempt_plan_reference.sql');
      fs.appendFileSync(p0034, '-- trailing space probe   \n', 'utf8');
      const res0034 = runCmd('git', ['diff', '--check', '--', 'drizzle/migrations/0034_attempt_plan_reference.sql'], { cwd: wsClone });
      saveLog('negative-3b-trailing-space-0034.log', res0034);
      negativeProbes.realTrailingSpaceRejected = {
        exit0014: res0014.status,
        exit0034: res0034.status,
        caughtAsExpected: res0014.status !== 0 && res0034.status !== 0,
      };
    }

    // 6. 可选：独立验证拆分提交 Commit 1 与 Commit 2 中间状态的适用测试
    const installBaseArgs = ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];
    if (opts.offline) installBaseArgs.push('--offline');

    const splitVerification = {};
    if (opts.verifySplits) {
      const c1Tree = splitTrees[0].treeOid;
      const c1Dir = path.join(tmpRoot, 'split-commit-1-true');
      exportTreeToDir(repoRoot, c1Tree, 'true', c1Dir, path.join(tmpRoot, 'split-c1.index'), isoGitEnv);
      let c1HistOk = 0;
      for (const res of authority.resources.filter((r) => r.expectedEol === 'raw')) {
        const b = fs.readFileSync(path.join(c1Dir, ...res.relPath.split('/')));
        if (b.length === res.bytes && sha256Buffer(b) === res.sha256) c1HistOk += 1;
      }
      const c1NpmCi = runCmd(NPM_BIN, installBaseArgs, { cwd: c1Dir, timeout: 300_000 });
      const c1Typecheck = runCmd(NPM_BIN, ['run', 'typecheck:all'], { cwd: c1Dir, timeout: 300_000 });
      const c1Safety = runCmd(process.execPath, ['--import', 'tsx', '--test', 'tests/arch001/safetyInvariants.test.ts'], {
        cwd: c1Dir,
        timeout: 300_000,
      });
      saveLog('split-c1-npm-ci.log', c1NpmCi);
      saveLog('split-c1-typecheck.log', c1Typecheck);
      saveLog('split-c1-safety.log', c1Safety);
      splitVerification.commit1 = {
        treeOid: c1Tree,
        historicalMatchedInAutocrlfTrue: `${c1HistOk}/40`,
        npmCiExit: c1NpmCi.status,
        typecheckAllExit: c1Typecheck.status,
        safetyInvariantsExit: c1Safety.status,
        safetySummary: parseUnitSummary(c1Safety.stdout),
        ok: c1HistOk === 40 && c1NpmCi.status === 0 && c1Typecheck.status === 0 && c1Safety.status === 0,
      };
      console.log(`[arch-001h.1] split commit-1: hist=${c1HistOk}/40 typecheck=${c1Typecheck.status} safety=${c1Safety.status}`);

      const c2Tree = splitTrees[1].treeOid;
      const c2Dir = path.join(tmpRoot, 'split-commit-2-true');
      exportTreeToDir(repoRoot, c2Tree, 'true', c2Dir, path.join(tmpRoot, 'split-c2.index'), isoGitEnv);
      const c2NpmCi = runCmd(NPM_BIN, installBaseArgs, { cwd: c2Dir, timeout: 300_000 });
      const c2Mig = runCmd(NPM_BIN, ['run', 'check:migrations', '--', '--skip-git'], { cwd: c2Dir, timeout: 300_000 });
      const c2Typecheck = runCmd(NPM_BIN, ['run', 'typecheck:all'], { cwd: c2Dir, timeout: 300_000 });
      const c2Arch = runCmd(NPM_BIN, ['run', 'check:architecture'], { cwd: c2Dir, timeout: 300_000 });
      const c2Unit = runCmd(NPM_BIN, ['run', 'test:unit'], { cwd: c2Dir, timeout: 600_000 });
      const c2BuildRc = runCmd(NPM_BIN, ['run', 'build:release-candidate'], { cwd: c2Dir, timeout: 300_000 });
      const c2BuildSite = runCmd(NPM_BIN, ['run', 'build:site'], { cwd: c2Dir, timeout: 300_000 });
      saveLog('split-c2-npm-ci.log', c2NpmCi);
      saveLog('split-c2-check-migrations.log', c2Mig);
      saveLog('split-c2-typecheck.log', c2Typecheck);
      saveLog('split-c2-arch.log', c2Arch);
      saveLog('split-c2-unit.log', c2Unit);
      saveLog('split-c2-build-rc.log', c2BuildRc);
      saveLog('split-c2-build-site.log', c2BuildSite);
      splitVerification.commit2 = {
        treeOid: c2Tree,
        treeStrictCheckExit: commit2TreeCheck.status,
        npmCiExit: c2NpmCi.status,
        checkMigrationsSkipGitExit: c2Mig.status,
        typecheckAllExit: c2Typecheck.status,
        checkArchitectureExit: c2Arch.status,
        testUnitExit: c2Unit.status,
        unitSummary: parseUnitSummary(c2Unit.stdout),
        buildReleaseCandidateExit: c2BuildRc.status,
        buildSiteExit: c2BuildSite.status,
        ok: commit2TreeCheck.status === 0 && c2NpmCi.status === 0 && c2Mig.status === 0
          && c2Typecheck.status === 0 && c2Arch.status === 0 && c2Unit.status === 0
          && c2BuildRc.status === 0 && c2BuildSite.status === 0,
      };
      console.log(`[arch-001h.1] split commit-2: unit=${c2Unit.status}(pass=${splitVerification.commit2.unitSummary.totalPass}) arch=${c2Arch.status} rc=${c2BuildRc.status}`);
    }

    // 7. 最终候选树（finalTreeOid）三配置独立安装依赖 + 主隔离克隆全量 8+ 项验收门禁
    const perModeVerification = {};
    for (const mode of autocrlfModes) {
      const workDir = checkoutDirs[mode];
      const installRes = runCmd(NPM_BIN, installBaseArgs, { cwd: workDir, timeout: 300_000 });
      saveLog(`checkout-${mode}-npm-ci.log`, installRes);
      if (installRes.status !== 0) throw new Error(`checkout-${mode} npm ci 失败（exit=${installRes.status}）`);

      const migCheckRes = runCmd(NPM_BIN, ['run', 'check:migrations', '--', '--skip-git'], { cwd: workDir });
      saveLog(`checkout-${mode}-check-migrations.log`, migCheckRes);
      const safetyRes = runCmd(
        process.execPath,
        ['--import', 'tsx', '--test', 'tests/arch001/safetyInvariants.test.ts', 'tests/arch001/migrationFidelity.test.ts'],
        { cwd: workDir },
      );
      saveLog(`checkout-${mode}-safety-and-fidelity.log`, safetyRes);
      const upgradeRes = runCmd(
        process.execPath,
        ['--import', 'tsx', '--test', 'tests/arch001/scenarios/g-attempt-migration.test.ts'],
        { cwd: workDir },
      );
      saveLog(`checkout-${mode}-upgrade-0033-to-0035.log`, upgradeRes);

      perModeVerification[mode] = {
        npmCiExit: installRes.status,
        npmCiElapsedMs: installRes.elapsedMs,
        checkMigrationsExit: migCheckRes.status,
        safetyAndFidelityExit: safetyRes.status,
        safetySummary: parseUnitSummary(safetyRes.stdout),
        upgradeExit: upgradeRes.status,
        upgradeSummary: parseUnitSummary(upgradeRes.stdout),
      };
      console.log(`[arch-001h.1] (${mode}) npmCi=${installRes.status} mig=${migCheckRes.status} safety=${safetyRes.status} upgrade=${upgradeRes.status}`);
    }

    const primaryCloneDir = realCloneDirs.true;
    const primaryInstall = runCmd(NPM_BIN, installBaseArgs, { cwd: primaryCloneDir, timeout: 300_000 });
    saveLog('primary-real-clone-true-npm-ci.log', primaryInstall);
    if (primaryInstall.status !== 0) throw new Error(`primary real-clone-true npm ci 失败（exit=${primaryInstall.status}）`);

    const fullGates = {
      npmCi: {
        target: 'isolated real-clone-true (finalTreeOid)',
        command: `${NPM_BIN} ${installBaseArgs.join(' ')}`,
        exitCode: primaryInstall.status,
        elapsedMs: primaryInstall.elapsedMs,
      },
    };
    const gateSteps = [
      ['checkMigrationsStrict', NPM_BIN, ['run', 'check:migrations', '--', '--strict-git-blobs']],
      ['typecheckAll', NPM_BIN, ['run', 'typecheck:all']],
      ['testUnit', NPM_BIN, ['run', 'test:unit']],
      ['checkArchitecture', NPM_BIN, ['run', 'check:architecture']],
      ['testArch001Pending', NPM_BIN, ['run', 'test:arch001:pending']],
      ['buildReleaseCandidate', NPM_BIN, ['run', 'build:release-candidate']],
      ['verifyCore', NPM_BIN, ['run', 'verify:core']],
      ['buildSite', NPM_BIN, ['run', 'build:site']],
    ];

    for (const [key, cmd, args] of gateSteps) {
      console.log(`[arch-001h.1] primary(real-clone-true) running ${key}: ${cmd} ${args.join(' ')}`);
      const stepEnv = key === 'testUnit' ? { ...process.env, SHINIAN_STRICT_GIT_BLOBS: '1' } : process.env;
      const res = runCmd(cmd, args, { cwd: primaryCloneDir, env: stepEnv, timeout: 600_000 });
      saveLog(`primary-real-clone-true-${key}.log`, res);
      fullGates[key] = {
        target: 'isolated real-clone-true (finalTreeOid)',
        command: res.command,
        exitCode: res.status,
        elapsedMs: res.elapsedMs,
        ...(key === 'testUnit' ? { unitSummary: parseUnitSummary(res.stdout) } : {}),
      };
      if (res.status !== 0) throw new Error(`主隔离验收步骤 ${key} 失败（exit=${res.status}）`);
    }

    if ((fullGates.testUnit.unitSummary?.totalPass ?? 0) < 593 || (fullGates.testUnit.unitSummary?.totalFail ?? 1) !== 0) {
      throw new Error(`test:unit 断言未达标：${JSON.stringify(fullGates.testUnit.unitSummary)}`);
    }

    const falseBuildRc = runCmd(NPM_BIN, ['run', 'build:release-candidate'], { cwd: checkoutDirs.false, timeout: 300_000 });
    const falseBuildSite = runCmd(NPM_BIN, ['run', 'build:site'], { cwd: checkoutDirs.false, timeout: 300_000 });
    saveLog('checkout-false-build-rc.log', falseBuildRc);
    saveLog('checkout-false-build-site.log', falseBuildSite);

    const artifactRoots = ['dist/core', 'dist/client', 'dist/site', 'desktop/dist'];
    fs.writeFileSync(
      path.join(outDir, 'artifact-diff-report.json'),
      `${JSON.stringify({
        generatedAt: new Date().toISOString(),
        candidateTreeOid,
        workspaceVsIsolatedTrue: compareArtifactDirs(repoRoot, primaryCloneDir, artifactRoots),
        workspaceVsIsolatedFalse: compareArtifactDirs(repoRoot, checkoutDirs.false, artifactRoots),
        isolatedFalseVsIsolatedTrue: compareArtifactDirs(checkoutDirs.false, primaryCloneDir, artifactRoots),
      }, null, 2)}\n`,
      'utf8',
    );

    // 8. 生成候选源码快照与逐文件 SHA-256 清单
    const snapshotDir = path.join(outDir, 'source-snapshot');
    if (fs.existsSync(snapshotDir)) fs.rmSync(snapshotDir, { recursive: true, force: true });
    const snapRes = runCmd(
      'python',
      ['-B', 'scripts/ci/make_source_snapshot.py', '--root', repoRoot, '--out', snapshotDir, '--evidence', path.join(outDir, 'snapshot-verification.json')],
      { cwd: repoRoot },
    );
    saveLog('make-source-snapshot.log', snapRes);
    if (snapRes.status !== 0) throw new Error(`make_source_snapshot.py 失败（exit=${snapRes.status}）`);

    const manifestPath = path.join(outDir, 'source-manifest.json');
    saveLog('candidate-manifest-write.log', runCmd('python', ['-B', 'scripts/ci/candidate_manifest.py', '--root', repoRoot, '--write', manifestPath], { cwd: repoRoot }));
    saveLog('candidate-manifest-verify.log', runCmd('python', ['-B', 'scripts/ci/candidate_manifest.py', '--root', repoRoot, '--verify', manifestPath], { cwd: repoRoot }));

    // 9. 输出外部统一证据文件（记录最终树号，彻底避免回写报告引起自引用循环）
    const strictTreeFinalSummary = verifyGitTreeStrict(repoRoot, candidateTreeOid, { env: isoGitEnv });
    const evidence = {
      schema: 'shinian-arch001h1-candidate-evidence/v1',
      generatedAt: new Date().toISOString(),
      environment: { platform: process.platform, node: process.version, npmCacheDir, offlineInstall: opts.offline, installCommand: `${NPM_BIN} ${installBaseArgs.join(' ')}` },
      gitBaseline: {
        headCommit,
        realIndexModified: false,
        realRefsModified: false,
        historicalFilesChecked: histInspection.totalHistorical,
        historicalDiskCorrupted: histInspection.diskCorrupted,
        historicalBlobDriftRepaired: histInspection.blobDriftPaths,
      },
      finalCandidate: {
        candidateTreeOid,
        candidateCommitOid,
        patchFile: 'arch-001h1-candidate.patch',
        patchBytes: patchBuf.length,
        patchSha256,
        diffFileCount: auditedDiffEntries.length,
        forbiddenFileCount: forbiddenHits.length,
        unapprovedFileCount: unapprovedHits.length,
        diffCheckExit: finalDiffCheck.status,
        cliGitTreeCheckExit: cliTreeCheck.status,
        strictTreeChecksOk: strictTreeFinalSummary.ok,
        patchApplyVerification,
        auditedDiffEntries,
      },
      splitCommitPlan: splitTrees,
      splitVerification,
      gitTreeCheckoutMatrix: matrixSummary,
      realGitCloneMatrix: realCloneResults,
      perModeVerification,
      primaryFullGates: fullGates,
      negativeProbes,
      perFileMatrix: Object.values(matrixPerFile),
      unverifiedScope: [
        '真实 GitHub Actions ubuntu-latest / windows-latest 远端 CI 尚未运行（本轮未推送）',
        '真实 Electron 打包产物（pack:desktop / release/win-unpacked / NSIS / Portable）及代码签名尚未验证',
        '两项同步发布阻断（离线多步状态转换 done -> todo -> in_progress 游标卡死与队头阻塞、首次 Push 回声游标静默覆盖）本轮按要求未改同步业务逻辑，仍未解决',
      ],
    };

    const evidencePath = path.join(outDir, 'evidence.json');
    const evidenceText = `${JSON.stringify(evidence, null, 2)}\n`;
    fs.writeFileSync(evidencePath, evidenceText, 'utf8');
    const evidenceSha = sha256Buffer(Buffer.from(evidenceText, 'utf8'));
    fs.writeFileSync(`${evidencePath}.sha256`, `${evidenceSha}  evidence.json\n`, 'utf8');

    console.log('\n=== ARCH-001H.1 唯一最终树号全量独立复验完成 ===');
    console.log(`最终树号：${candidateTreeOid}`);
    console.log(`最终补丁：${patchPath} (${patchBuf.length} bytes, sha256=${patchSha256})`);
    console.log(`外部证据：${evidencePath} (sha256=${evidenceSha})`);
    console.log(`主验收单测：pass=${fullGates.testUnit.unitSummary.totalPass} fail=${fullGates.testUnit.unitSummary.totalFail} skip=${fullGates.testUnit.unitSummary.totalSkip}`);
  } finally {
    if (!opts.keepTemp) fs.rmSync(tmpRoot, { recursive: true, force: true });
    else console.log(`[arch-001h.1] 保留临时目录：${tmpRoot}`);
  }
}

try {
  main();
} catch (error) {
  console.error(`[arch-001h.1] 复验失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
