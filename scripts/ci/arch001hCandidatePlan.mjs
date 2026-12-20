/**
 * 拾念 SHINIAN · ARCH-001H.1 经审核明确路径提交计划与独立复验工具函数。
 *
 * 严禁使用 git add -A 或泛匹配目录带入未审文件；所有进入最终候选树的路径均在此显式登记。
 */

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { sha256Buffer } from '../arch/lib/migrationAuthority.mjs';

export const IS_WIN = process.platform === 'win32';
export const NPM_BIN = IS_WIN ? 'npm.cmd' : 'npm';

/**
 * 经审核的三笔原子提交明确路径清单（每个中间状态均可独立检出并跑通其适用测试）。
 */
export const APPROVED_COMMIT_PLAN = [
  {
    id: 'commit-1',
    title: 'fix(git,db): 修复历史迁移 Git 字节保真、精确空白规则与证据忽略',
    addOrModify: [
      '.gitattributes',
      '.gitignore',
    ],
    renormalizeHistorical: [
      'drizzle/migrations/0014_workspace_owner.sql',
      'drizzle/migrations/0015_planning.sql',
      'drizzle/migrations/0016_practice.sql',
      'drizzle/migrations/0018_topic_metadata.sql',
    ],
    remove: [],
  },
  {
    id: 'commit-2',
    title: 'feat(db,sync,arch,build): 落地 ARCH-001G/H 迁移与单一事实源门禁、业务治理及构建一致性',
    addOrModify: [
      // 迁移 SQL、审核注册表、运行时派生清单与单一事实源门禁（同单元闭环）
      'drizzle/migrations/0034_attempt_plan_reference.sql',
      'drizzle/migrations/0035_fts_projection.sql',
      'docs/architecture/approved-migrations.json',
      'drizzle/expected-migration-resources.json',
      'scripts/arch/lib/migrationAuthority.mjs',
      'scripts/arch/lib/migrationGitFidelity.mjs',
      'scripts/arch/lib/migrationRegistry.mjs',
      'scripts/arch/migrationsBaseline.mjs',
      'scripts/ci/check-migration-fidelity.mjs',
      'scripts/ci/write-expected-migration-resources.mjs',
      // 架构守卫、构建一致性脚本与 package 入口
      'package.json',
      'scripts/arch/checkArchitecture.mjs',
      'scripts/arch/lib/attemptWrites.mjs',
      'scripts/buildClient.mjs',
      'desktop/coreBuildManifest.ts',
      'desktop/tools/fixEsmSpecifiers.mjs',
      'desktop/tools/verifyCoreBuild.mjs',
      'desktop/tools/writeCoreBuildManifest.mjs',
      // 契约、数据层与服务端/客户端源码（ARCH-001G）
      'src/contracts/attemptTransitions.json',
      'src/core/attemptState.ts',
      'src/db/attemptStateGuard.ts',
      'src/db/attemptWrites.ts',
      'src/db/db.ts',
      'src/db/ftsDocuments.ts',
      'src/db/ftsIndex.ts',
      'src/db/ftsTracking.ts',
      'src/db/schema.ts',
      'src/client/api.ts',
      'src/client/competition/adapter.ts',
      'src/client/competition/data.ts',
      'src/client/standalone/handlers.ts',
      'src/client/standalone/store.ts',
      'src/client/types.ts',
      'src/client/v2/AttemptV2Page.tsx',
      'src/server/aiRoutes.ts',
      'src/server/app.ts',
      'src/server/dailyPlannerService.ts',
      'src/server/domains/attempts/stateMachine.ts',
      'src/server/experienceService.ts',
      'src/server/ftsSearchService.ts',
      'src/server/mcpServerService.ts',
      'src/server/nextActionService.ts',
      'src/server/practiceService.ts',
      'src/server/researchService.ts',
      'src/server/reviewData.ts',
      'src/server/reviewTypes.ts',
      'src/server/sampleSeedService.ts',
      'src/server/sync/apply/assertSyncRow.ts',
      'src/server/sync/apply/pendingRefs.ts',
      'src/server/syncEngineService.ts',
      'src/server/topicExportService.ts',
      'src/server/workspaceRoutes.ts',
      // 对应安全不变量、迁移保真、构建路径与场景回归测试（同单元闭环）
      'tests/agent001/webAndMcpServer.test.ts',
      'tests/arch001/attemptWriteGuard.test.ts',
      'tests/arch001/migrationFidelity.test.ts',
      'tests/arch001/pending/expected-failures.json',
      'tests/arch001/safetyInvariants.test.ts',
      'tests/arch001/scenarios/g-attempt-migration.test.ts',
      'tests/arch001/scenarios/g-attempt-state.test.ts',
      'tests/arch001/scenarios/g-fts-incremental.test.ts',
      'tests/arch001/scenarios/s04-sync-foreign-key-order.test.ts',
      'tests/boot003d/migrationBuildPath.test.ts',
      'tests/sync001/syncEngine.test.ts',
    ],
    renormalizeHistorical: [],
    remove: [
      'tests/arch001/pending/scenarios/s04-sync-foreign-key-order.test.ts',
    ],
  },
  {
    id: 'commit-3',
    title: 'chore(ci,docs): 补齐双平台 CI 门禁、快照白名单、风险复审回归与治理报告',
    addOrModify: [
      '.github/workflows/ci.yml',
      'ci/source-snapshot-whitelist.json',
      'scripts/ci/arch001hCandidatePlan.mjs',
      'scripts/ci/verify-arch001h-clean-checkout.mjs',
      'tests/arch001/scenarios/h-risk-review.test.ts',
      'docs/architecture/reports/ARCH-001G.md',
      'docs/architecture/reports/ARCH-001H.md',
      'docs/architecture/reports/ARCH-001H.1.md',
    ],
    renormalizeHistorical: [],
    remove: [],
  },
];

export const FORBIDDEN_PATH_PATTERNS = [
  /^output\//,
  /^db\//,
  /^backups\//,
  /^node_modules\//,
  /^dist\//,
  /^desktop\/dist\//,
  /^release\//,
  /^\.git\//,
  /^\.env(?:\.local|\.development|\.production|\.standalone)?$/,
  /(?:^|\/)__pycache__\//,
  /\.pyc$/,
  /\.log$/,
  /\.sqlite(?:-wal|-shm)?$/,
  /(?:^|\/).*master\.key$/,
];

export function isForbiddenPath(rel) {
  return FORBIDDEN_PATH_PATTERNS.some((rx) => rx.test(rel));
}

export function runCmd(command, args, options = {}) {
  const startedAt = Date.now();
  const isCmdShim = IS_WIN && /\.(?:cmd|bat)$/i.test(command);
  const res = isCmdShim
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', command, ...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 50 * 1024 * 1024,
      timeout: options.timeout ?? 600_000,
    })
    : spawnSync(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 50 * 1024 * 1024,
      timeout: options.timeout ?? 600_000,
    });
  return {
    command: [command, ...args].join(' '),
    status: res.status ?? 1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    elapsedMs: Date.now() - startedAt,
  };
}

function hashDirectoryTree(rootDir) {
  const files = {};
  if (!fs.existsSync(rootDir)) return files;
  const walk = (absDir, relDir) => {
    const entries = fs.readdirSync(absDir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const full = path.join(absDir, entry.name);
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) {
        const buf = fs.readFileSync(full);
        files[rel] = { bytes: buf.length, sha256: sha256Buffer(buf) };
      }
    }
  };
  walk(rootDir, '');
  return files;
}

function diffJsonFields(aObj, bObj, prefix = '') {
  const diffs = [];
  const keys = new Set([...Object.keys(aObj ?? {}), ...Object.keys(bObj ?? {})]);
  for (const key of [...keys].sort()) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    const va = aObj?.[key];
    const vb = bObj?.[key];
    if (JSON.stringify(va) === JSON.stringify(vb)) continue;
    if (va && vb && typeof va === 'object' && typeof vb === 'object' && !Array.isArray(va) && !Array.isArray(vb)) {
      diffs.push(...diffJsonFields(va, vb, fullKey));
    } else {
      diffs.push({ field: fullKey, workspace: va, isolated: vb });
    }
  }
  return diffs;
}

export function compareArtifactDirs(workspaceRoot, isolatedRoot, relDirs) {
  const summary = {};
  for (const relDir of relDirs) {
    const wsDir = path.join(workspaceRoot, ...relDir.split('/'));
    const isoDir = path.join(isolatedRoot, ...relDir.split('/'));
    const wsFiles = hashDirectoryTree(wsDir);
    const isoFiles = hashDirectoryTree(isoDir);
    const allPaths = [...new Set([...Object.keys(wsFiles), ...Object.keys(isoFiles)])].sort();
    const identical = [];
    const onlyInWorkspace = [];
    const onlyInIsolated = [];
    const different = [];

    for (const rel of allPaths) {
      const a = wsFiles[rel];
      const b = isoFiles[rel];
      if (!b) onlyInWorkspace.push(rel);
      else if (!a) onlyInIsolated.push(rel);
      else if (a.sha256 === b.sha256 && a.bytes === b.bytes) identical.push(rel);
      else {
        const entry = {
          path: rel,
          workspaceBytes: a.bytes,
          isolatedBytes: b.bytes,
          workspaceSha256: a.sha256,
          isolatedSha256: b.sha256,
        };
        if (rel.endsWith('.json')) {
          try {
            const aJson = JSON.parse(fs.readFileSync(path.join(wsDir, ...rel.split('/')), 'utf8'));
            const bJson = JSON.parse(fs.readFileSync(path.join(isoDir, ...rel.split('/')), 'utf8'));
            entry.jsonFieldDiffs = diffJsonFields(aJson, bJson);
          } catch {
            entry.jsonParseError = true;
          }
        }
        different.push(entry);
      }
    }

    summary[relDir] = {
      workspaceFileCount: Object.keys(wsFiles).length,
      isolatedFileCount: Object.keys(isoFiles).length,
      identicalCount: identical.length,
      onlyInWorkspace,
      onlyInIsolated,
      different,
    };
  }
  return summary;
}

export function listFilesRecursive(dir, relBase = '') {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const full = path.join(dir, entry.name);
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFilesRecursive(full, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export function parseUnitSummary(output) {
  const passes = [...output.matchAll(/^ℹ pass (\d+)$/gm)].map((m) => Number(m[1]));
  const fails = [...output.matchAll(/^ℹ fail (\d+)$/gm)].map((m) => Number(m[1]));
  const skips = [...output.matchAll(/^ℹ skipped (\d+)$/gm)].map((m) => Number(m[1]));
  return {
    groups: passes.length,
    perGroupPass: passes,
    totalPass: passes.reduce((a, b) => a + b, 0),
    totalFail: fails.reduce((a, b) => a + b, 0),
    totalSkip: skips.reduce((a, b) => a + b, 0),
  };
}

export function exportTreeToDir(repoRoot, treeOid, mode, outDir, idxFile, env) {
  fs.mkdirSync(outDir, { recursive: true });
  const modeEnv = { ...env, GIT_INDEX_FILE: idxFile };
  execFileSync('git', ['-c', `core.autocrlf=${mode}`, 'read-tree', treeOid], {
    cwd: repoRoot,
    env: modeEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  execFileSync('git', ['-c', `core.autocrlf=${mode}`, '--work-tree', outDir, 'checkout-index', '-a', '-f'], {
    cwd: repoRoot,
    env: modeEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

export function copyDirFilesIfMissing(srcDir, dstDir) {
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(d, { recursive: true });
      copyDirFilesIfMissing(s, d);
    } else if (entry.isFile() && !fs.existsSync(d)) {
      fs.writeFileSync(d, fs.readFileSync(s));
    }
  }
}
