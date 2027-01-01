/**
 * SHINIAN-ARCH-001A · 架构守卫测试（棘轮）。
 *
 * 目的：把「分层单向依赖 / 无新增循环 / 上帝文件只减不增」这三条架构纪律
 * 变成每次 `npm run test:arch001` 都会真实执行的断言，而不是写在文档里靠人记。
 *
 * 棘轮（ratchet）语义：
 *  - 基线 `docs/architecture/baseline/arch-ratchet.json` 记录**当前**已登记的架构债；
 *  - 测试只允许「债变少」，任何新增跨层违规 / 新增循环 / 上帝文件变长都会失败；
 *  - 某阶段真的消除了债之后，运行 `npm run arch:map` 收紧基线（这会让棘轮继续往前走）。
 *
 * 为什么用「新增即失败」而不是「必须为零」：本轮治理是渐进式的，
 * 存量债要在 001B–001F 分阶段偿还；如果一开始就要求零违规，只能靠放宽规则来自欺。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_DIR = path.join(REPO_ROOT, 'docs', 'architecture', 'baseline');
const RATCHET_FILE = path.join(BASELINE_DIR, 'arch-ratchet.json');
const MAP_FILE = path.join(BASELINE_DIR, 'arch-map.json');

const { buildArchGraph, ARCH_LAYERS, LAYER_EDGE_EXCEPTIONS } = await import('../../scripts/arch/lib/archGraph.mjs');

type GodFileRow = { path: string; loc: number; layer: string };

const graph = buildArchGraph({ repoRoot: REPO_ROOT });
const baseline = JSON.parse(fs.readFileSync(RATCHET_FILE, 'utf8')) as {
  schemaVersion: number;
  totals: { modules: number; edges: number; violations: number; cycles: number; loc: number };
  violations: string[];
  cycles: string[];
  runtimeCycles: string[];
  godFiles: string[];
  candidateEntries: string[];
};

function readBaselineGodFiles(): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of baseline.godFiles) {
    const [file, loc] = row.split('\t');
    out.set(file, Number(loc));
  }
  return out;
}

test('AG-01 跨层依赖不得新增（分层方向只能收紧，不能放宽）', () => {
  const registered = new Set(baseline.violations);
  const current = new Set(graph.violations as string[]);
  const added = [...current].filter((edge) => !registered.has(edge));
  assert.deepEqual(
    added,
    [],
    `出现新的跨层违规边：\n${added.join('\n')}\n`
      + '修复方式：把依赖改到允许的方向（见 scripts/arch/lib/archGraph.mjs 的 ARCH_LAYERS），'
      + '或在 LAYER_EDGE_EXCEPTIONS 中登记带理由的例外。',
  );
});

test('AG-02 循环依赖不得新增', () => {
  const registered = new Set(baseline.cycles);
  const current = new Set(graph.cycles as string[]);
  const added = [...current].filter((cycle) => !registered.has(cycle));
  assert.deepEqual(added, [], `出现新的循环依赖：\n${added.join('\n')}`);
});

test('AG-02b 运行时循环依赖不得新增（type-only 环单列）', () => {
  const registered = new Set(baseline.runtimeCycles);
  const current = new Set(graph.runtimeCycles as string[]);
  const added = [...current].filter((cycle) => !registered.has(cycle));
  assert.deepEqual(
    added,
    [],
    `出现新的运行时循环依赖（编译后仍然成环）：\n${added.join('\n')}`,
  );
});

test('AG-03 上帝文件行数只允许下降（棘轮）', () => {
  const baselineLoc = readBaselineGodFiles();
  const regressions: string[] = [];
  for (const file of graph.godFiles as GodFileRow[]) {
    const before = baselineLoc.get(file.path);
    if (before === undefined) {
      regressions.push(`${file.path} 是基线未登记的新增大文件（${file.loc} 行 ≥ 1000）`);
      continue;
    }
    if (file.loc > before) {
      regressions.push(`${file.path}: ${before} → ${file.loc} 行（+${file.loc - before}）`);
    }
  }
  assert.deepEqual(
    regressions,
    [],
    `上帝文件出现膨胀：\n${regressions.join('\n')}\n`
      + '若确属业务需要，必须同步在阶段报告中说明理由并执行 `npm run arch:map` 显式刷新基线。',
  );
});

test('AG-04 绝对红线：客户端不得依赖服务端/数据库/桌面外壳', () => {
  const forbidden = (graph.edges as string[]).filter((edge) => {
    const [from, to] = edge.split(' -> ');
    return from.startsWith('src/client/')
      && (to.startsWith('src/server/') || to.startsWith('src/db/') || to.startsWith('desktop/'));
  });
  assert.deepEqual(forbidden, [], `客户端出现对服务端/数据库/桌面外壳的直接依赖：\n${forbidden.join('\n')}`);
});

test('AG-05 绝对红线：服务端不得依赖客户端或桌面外壳', () => {
  const forbidden = (graph.edges as string[]).filter((edge) => {
    const [from, to] = edge.split(' -> ');
    return from.startsWith('src/server/') && (to.startsWith('src/client/') || to.startsWith('desktop/'));
  });
  assert.deepEqual(forbidden, [], `服务端出现对客户端/桌面外壳的直接依赖：\n${forbidden.join('\n')}`);
});

test('AG-06 绝对红线：数据层不得依赖服务端/客户端/桌面外壳', () => {
  const forbidden = (graph.edges as string[]).filter((edge) => {
    const [from, to] = edge.split(' -> ');
    return from.startsWith('src/db/')
      && (to.startsWith('src/server/') || to.startsWith('src/client/') || to.startsWith('desktop/'));
  });
  assert.deepEqual(forbidden, [], `数据层出现反向依赖：\n${forbidden.join('\n')}`);
});

test('AG-07 分层例外必须逐条登记且带理由', () => {
  for (const exception of LAYER_EDGE_EXCEPTIONS as { from: string; to: string; reason: string }[]) {
    assert.ok(exception.from.includes('/'), `例外 from 必须是仓库内相对路径：${exception.from}`);
    assert.ok(exception.to.includes('/'), `例外 to 必须是仓库内相对路径：${exception.to}`);
    assert.ok(exception.reason.length >= 20, `例外必须写明理由（≥20 字）：${exception.from} -> ${exception.to}`);
  }
  // 例外只能覆盖真实存在的边：登记一条不存在的例外等于悄悄放宽规则。
  const edges = new Set(graph.edges as string[]);
  for (const exception of LAYER_EDGE_EXCEPTIONS as { from: string; to: string }[]) {
    assert.ok(edges.has(`${exception.from} -> ${exception.to}`), `登记的例外在代码中不存在，应删除：${exception.from} -> ${exception.to}`);
  }
});

test('AG-08 分层规则自身自洽（不得出现自我允许的伪规则）', () => {
  for (const layer of ARCH_LAYERS as { id: string; may: string[] }[]) {
    if (layer.may.includes('*')) continue; // 不受限层（test / tool）无需声明自身
    assert.ok(layer.may.includes(layer.id), `层 ${layer.id} 必须允许依赖自身（同层模块互相引用是正常的）`);
  }
  const ids = new Set((ARCH_LAYERS as { id: string }[]).map((layer) => layer.id));
  for (const layer of ARCH_LAYERS as { id: string; may: string[] }[]) {
    for (const target of layer.may) {
      if (target === '*') continue;
      assert.ok(ids.has(target), `层 ${layer.id} 声明了不存在的目标层 ${target}`);
    }
  }
});

test('AG-09 基线文件必须存在且与本仓库同源', () => {
  assert.ok(fs.existsSync(MAP_FILE), `缺少全量图谱基线：${path.relative(REPO_ROOT, MAP_FILE)}`);
  const map = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')) as { schemaVersion: number; generatedBy: string };
  assert.equal(map.schemaVersion, 2);
  assert.equal(map.generatedBy, 'scripts/arch/lib/archGraph.mjs');
  assert.equal(baseline.schemaVersion, 2);
});

test('AG-10 未声明入口候选不得新增（独立构建入口必须显式登记）', () => {
  const registered = new Set(baseline.candidateEntries ?? []);
  const added = (graph.reachability.candidateEntries as string[]).filter((file) => !registered.has(file));
  assert.deepEqual(
    added,
    [],
    `出现「看起来是入口但无人声明」的新文件：\n${added.join('\n')}\n`
      + '若它确实是新的独立构建入口，请写进 package.json / vite 配置，并刷新基线。',
  );
});
