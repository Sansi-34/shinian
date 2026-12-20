#!/usr/bin/env node
/**
 * 拾念 SHINIAN · ARCH-001H / ARCH-001H.1 迁移资源事实源与 Git 字节保真只读门禁（`npm run check:migrations`）。
 *
 * 用法：
 *   node scripts/ci/check-migration-fidelity.mjs                      # 工作区预检（A+B+C+D + .gitattributes + 隔离模拟三配置）
 *   node scripts/ci/check-migration-fidelity.mjs --git-tree <oid>     # 提交前只读严检指定暂存树（树内 A+B+C/.gitattributes/blob/三配置检出 + 磁盘一致）
 *   node scripts/ci/check-migration-fidelity.mjs --strict-git-blobs   # 提交后/CI 只读严检 HEAD 树（完整树级检验，绝不自修报绿）
 *   node scripts/ci/check-migration-fidelity.mjs --tree-only --git-tree <oid>  # 仅验目标树自身（不要求当前工作区与该树一致）
 *   node scripts/ci/check-migration-fidelity.mjs --skip-git           # 非 Git 目录（如快照导出）仅校事实源与磁盘
 *   node scripts/ci/check-migration-fidelity.mjs --json               # JSON 输出
 *
 * 退出码：0 通过 / 1 检出不一致或漂移。
 */

import path from 'node:path';
import process from 'node:process';
import {
  DEFAULT_REPO_ROOT,
  isGitWorkTree,
  verifyDerivedManifest,
  verifyGitAttributes,
  verifyGitTreeStrict,
  verifyIsolatedAutocrlfCheckouts,
  verifyMigrationSources,
} from '../arch/lib/migrationRegistry.mjs';

function parseArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    strictGitBlobs: false,
    gitTree: null,
    treeOnly: false,
    skipGit: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      opts.root = path.resolve(argv[++i] ?? '');
    } else if (arg === '--strict-git-blobs') {
      opts.strictGitBlobs = true;
    } else if (arg === '--git-tree') {
      const tree = argv[++i];
      if (!tree || tree.startsWith('-')) {
        throw new Error('--git-tree 必须提供明确的 Git tree OID 或引用');
      }
      opts.gitTree = tree;
      opts.strictGitBlobs = true;
    } else if (arg === '--tree-only') {
      opts.treeOnly = true;
    } else if (arg === '--skip-git') {
      opts.skipGit = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

function summarizeMatrix(matrix) {
  return Object.fromEntries(
    Object.entries(matrix ?? {}).map(([k, v]) => [
      k,
      {
        sql: `${v.sqlMatched}/${v.sqlTotal}`,
        meta: `${v.metaMatched}/${v.metaTotal}`,
        sqlMismatches: v.sqlMismatches.length,
        metaMismatches: v.metaMismatches.length,
      },
    ]),
  );
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const report = {
    ok: true,
    mode: opts.strictGitBlobs ? (opts.gitTree ? 'git-tree-strict' : 'head-strict') : (opts.skipGit ? 'disk-only' : 'workspace-precheck'),
    root: opts.root,
    checks: {},
    errors: [],
  };

  if (opts.strictGitBlobs) {
    if (opts.skipGit) {
      throw new Error('--strict-git-blobs / --git-tree 不可与 --skip-git 同时使用');
    }
    if (!isGitWorkTree(opts.root)) {
      const msg = '指定了 --strict-git-blobs/--git-tree，但当前目录不是 Git 工作树';
      report.ok = false;
      report.errors.push(msg);
      report.checks.git = { ok: false, errors: [msg] };
    } else {
      const treeIsh = opts.gitTree ?? 'HEAD';
      const strict = verifyGitTreeStrict(opts.root, treeIsh, { compareWithDisk: !opts.treeOnly });
      report.treeIsh = treeIsh;
      report.resolvedTreeOid = strict.resolvedTreeOid;
      report.checks.treeSpec = strict.checks.treeSpec;
      report.checks.treeDerivedManifest = strict.checks.treeDerivedManifest;
      report.checks.treeBlobs = strict.checks.treeBlobs;
      report.checks.treeGitAttributes = strict.checks.treeGitAttributes;
      report.checks.treeAutocrlfCheckout = {
        ok: strict.checks.treeAutocrlfCheckout.ok,
        matrix: summarizeMatrix(strict.checks.treeAutocrlfCheckout.matrix),
        errors: strict.checks.treeAutocrlfCheckout.errors,
      };
      report.checks.diskMatch = strict.checks.diskMatch;
      if (!strict.ok) {
        report.ok = false;
        report.errors.push(...strict.errors);
      }
    }
  } else {
    const sources = verifyMigrationSources(opts.root);
    report.checks.sources = {
      ok: sources.ok,
      checkedCount: sources.checkedCount,
      sqlCount: sources.spec ? sources.spec.resources.filter((r) => r.kind === 'sql').length : 0,
      metaCount: sources.spec ? sources.spec.resources.filter((r) => r.kind === 'meta').length : 0,
      errors: sources.errors,
    };
    if (!sources.ok) {
      report.ok = false;
      report.errors.push(...sources.errors);
    }

    const derived = verifyDerivedManifest(opts.root, sources.spec);
    report.checks.derivedManifest = { ok: derived.ok, errors: derived.errors };
    if (!derived.ok) {
      report.ok = false;
      report.errors.push(...derived.errors);
    }

    if (!opts.skipGit) {
      const inGit = isGitWorkTree(opts.root);
      if (!inGit) {
        report.checks.git = { ok: true, skipped: true, reason: 'not-a-git-work-tree' };
      } else {
        const attrs = verifyGitAttributes(opts.root, sources.spec);
        report.checks.gitAttributes = {
          ok: attrs.ok,
          checkedPaths: attrs.checkedPaths ?? 0,
          frozenCrPaths: attrs.frozenCrPaths ?? [],
          errors: attrs.errors,
        };
        if (!attrs.ok) {
          report.ok = false;
          report.errors.push(...attrs.errors);
        }

        const isolated = verifyIsolatedAutocrlfCheckouts(opts.root, { spec: sources.spec });
        report.checks.isolatedAutocrlf = {
          ok: isolated.ok,
          treeOid: isolated.treeOid ?? null,
          matrix: summarizeMatrix(isolated.matrix),
          errors: isolated.errors,
        };
        if (!isolated.ok) {
          report.ok = false;
          report.errors.push(...isolated.errors);
        }
      }
    }
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`=== SHINIAN 迁移资源事实源与 Git 字节保真只读检查（mode=${report.mode}） ===`);
    if (opts.strictGitBlobs && report.checks.treeSpec) {
      console.log(`  目标树对象：${report.treeIsh} -> ${report.resolvedTreeOid ?? '未解析'}`);
      console.log(`  树内权威源（A+B）：${report.checks.treeSpec.ok ? '✓ 通过' : '✗ 失败'}（SQL ${report.checks.treeSpec.sqlCount} + meta ${report.checks.treeSpec.metaCount}）`);
      console.log(`  树内派生清单（C）：${report.checks.treeDerivedManifest.ok ? '✓ 通过' : '✗ 失败'}`);
      console.log(`  树内迁移 blob：${report.checks.treeBlobs.ok ? '✓ 通过' : '✗ 失败'}（检查 ${report.checks.treeBlobs.checked}，异常 ${report.checks.treeBlobs.mismatches}）`);
      console.log(`  树内 .gitattributes：${report.checks.treeGitAttributes.ok ? '✓ 通过' : '✗ 失败'}（检查 ${report.checks.treeGitAttributes.checkedPaths} 路径）`);
      const m = report.checks.treeAutocrlfCheckout.matrix;
      const summary = Object.entries(m).map(([k, v]) => `${k}:sql=${v.sql},meta=${v.meta}`).join(' | ');
      console.log(`  目标树三配置直出检出：${report.checks.treeAutocrlfCheckout.ok ? '✓ 通过' : '✗ 失败'}（${summary}）`);
      if (!report.checks.diskMatch.skipped) {
        console.log(`  目标树与磁盘交叉核对：${report.checks.diskMatch.ok ? '✓ 通过' : '✗ 失败'}`);
      }
    } else if (report.checks.sources) {
      console.log(`  权威源与磁盘校验：${report.checks.sources.ok ? '✓ 通过' : '✗ 失败'}（SQL ${report.checks.sources.sqlCount} + meta ${report.checks.sources.metaCount} = ${report.checks.sources.checkedCount}）`);
      console.log(`  派生清单校验：${report.checks.derivedManifest.ok ? '✓ 通过' : '✗ 失败'}`);
      if (report.checks.gitAttributes) {
        console.log(`  .gitattributes 契约：${report.checks.gitAttributes.ok ? '✓ 通过' : '✗ 失败'}（检查 ${report.checks.gitAttributes.checkedPaths} 路径）`);
      }
      if (report.checks.isolatedAutocrlf) {
        const m = report.checks.isolatedAutocrlf.matrix;
        const summary = Object.entries(m).map(([k, v]) => `${k}:sql=${v.sql},meta=${v.meta}`).join(' | ');
        console.log(`  工作区模拟三配置检出：${report.checks.isolatedAutocrlf.ok ? '✓ 通过' : '✗ 失败'}（${summary}）`);
      }
    }

    if (!report.ok) {
      console.error('');
      for (const err of report.errors) console.error(`  ✗ ${err}`);
      console.error(`\n[check:migrations] 失败：共 ${report.errors.length} 项违规。`);
    } else {
      console.log('\n[check:migrations] 通过：迁移单一事实源与 Git 字节保真约束全部满足。');
    }
  }

  process.exit(report.ok ? 0 : 1);
}

try {
  main();
} catch (error) {
  console.error(`[check:migrations] 执行异常：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
