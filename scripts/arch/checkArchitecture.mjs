#!/usr/bin/env node
/**
 * SHINIAN-ARCH-001A · 架构约束检查（`npm run check:architecture`）。
 *
 * 六条规则，全部基于 TypeScript AST 的真实依赖图，全部「存量登记、增量阻断」：
 *
 *   AC-01  client 不得直接依赖 server / db / Electron 主进程实现
 *   AC-02  共享协议层不得引入数据库或 Electron 运行时依赖
 *   AC-03  禁止新增运行时循环依赖（type-only 环单列，不计入运行时环）
 *   AC-04  限定 AI SDK 的正式调用入口（白名单 + 理由）
 *   AC-05  检测新增巨石文件与异常跨领域依赖
 *   AC-06  检测已有兼容例外是否被扩大（分层例外 / 领域禁令 / 入口清单）
 *
 * 设计原则：**不为通过检查而修改业务源码**。存量债务写进
 * `docs/architecture/baseline/arch-ratchet.json`，检查只保证「不新增」。
 *
 * 用法：
 *   npm run check:architecture            # 人类可读报告
 *   npm run check:architecture -- --json  # 机器可读
 *   npm run check:architecture -- --write # 刷新棘轮基线（仅在有正当理由收紧时）
 *
 * 退出码：0 通过 / 1 检出倒退 / 2 基线缺失。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  REPO_ROOT,
  AI_SDK_ALLOWLIST,
  ARCH_LAYERS,
  DOMAIN_RULES,
  LAYER_EDGE_EXCEPTIONS,
  buildArchGraph,
  summarizeForRatchet,
} from './lib/archGraph.mjs';
import { scanAttemptWrites } from './lib/attemptWrites.mjs';

const BASELINE_DIR = path.join(REPO_ROOT, 'docs', 'architecture', 'baseline');
const RATCHET_FILE = path.join(BASELINE_DIR, 'arch-ratchet.json');
const MAP_FILE = path.join(BASELINE_DIR, 'arch-map.json');

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const doWrite = args.includes('--write');

const graph = buildArchGraph();
const failures = [];
const notes = [];

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const baseline = readJson(RATCHET_FILE);
if (!baseline && !doWrite) {
  console.error(`[check:architecture] 缺少棘轮基线 ${path.relative(REPO_ROOT, RATCHET_FILE)}`);
  console.error('[check:architecture] 先运行 `npm run check:architecture -- --write` 生成基线。');
  process.exit(2);
}

function fail(rule, message, detail = []) {
  failures.push({ rule, message, detail });
}

/* ==========================================================================
 * AC-01 client 不得直接依赖 server / db / Electron 主进程实现
 * ========================================================================== */
{
  const forbidden = [];
  for (const edge of graph.edges) {
    const [from, to] = edge.split(' -> ');
    if (!from.startsWith('src/client/')) continue;
    if (to.startsWith('src/server/') || to.startsWith('src/db/') || to.startsWith('desktop/')) {
      forbidden.push(edge);
    }
  }
  if (forbidden.length > 0) {
    fail('AC-01', `client 出现对 server / db / Electron 主进程的直接依赖（${forbidden.length} 条）`, forbidden);
  } else {
    notes.push('AC-01 通过：client 对 server / db / desktop 的依赖为 0 条');
  }
}

/* ==========================================================================
 * AC-02 共享协议层不得引入数据库或 Electron 运行时依赖
 *
 * src/contracts/ 存放共享数据契约。共享代码引入 db、server 或 Electron 时拒绝。
 * 同时把 `src/db/schema.ts` 的导出面纳入监控：schema 是数据库真源，
 * 它不得反过来 import 任何服务端/客户端模块。
 * ========================================================================== */
{
  const SHARED_PROTOCOL_PREFIXES = ['src/contracts/', 'src/shared/', 'src/protocol/'];
  const violations = [];
  for (const edge of graph.edges) {
    const [from, to] = edge.split(' -> ');
    const inShared = SHARED_PROTOCOL_PREFIXES.some((prefix) => from.startsWith(prefix));
    if (inShared && (to.startsWith('src/db/') || to.startsWith('desktop/') || to.startsWith('src/server/'))) {
      violations.push(`${edge}（共享协议层不得依赖持久化/Electron/服务端实现）`);
    }
    if (from === 'src/db/schema.ts' && !to.startsWith('src/db/')) {
      violations.push(`${edge}（数据库 schema 只能依赖自身，不得反向依赖上层）`);
    }
  }
  if (violations.length > 0) {
    fail('AC-02', `共享协议层 / 数据库 schema 出现禁止依赖（${violations.length} 条）`, violations);
  } else {
    const hasShared = SHARED_PROTOCOL_PREFIXES.some((prefix) => fs.existsSync(path.join(REPO_ROOT, prefix)));
    notes.push(`AC-02 通过：共享协议层${hasShared ? '已存在且' : '尚未建立（规则已就位，'}无 db/Electron 依赖${hasShared ? '' : '）'}`);
  }
}

/* ==========================================================================
 * AC-03 禁止新增运行时循环依赖
 * ========================================================================== */
{
  const registeredAll = new Set(baseline?.cycles ?? []);
  const registeredRuntime = new Set(baseline?.runtimeCycles ?? []);
  const addedAll = graph.cycles.filter((cycle) => !registeredAll.has(cycle));
  const addedRuntime = graph.runtimeCycles.filter((cycle) => !registeredRuntime.has(cycle));
  if (addedRuntime.length > 0) {
    fail('AC-03', `新增运行时循环依赖 ${addedRuntime.length} 组（编译后仍然成环，会导致初始化顺序陷阱）`,
      addedRuntime.map((cycle) => `  runtime: ${cycle}`));
  } else if (addedAll.length > 0) {
    fail('AC-03', `新增循环依赖 ${addedAll.length} 组（含 type-only 边）`,
      addedAll.map((cycle) => `  all: ${cycle}`));
  } else {
    notes.push(`AC-03 通过：循环依赖 ${graph.runtimeCycles.length} 组运行时 / ${graph.cycles.length} 组合计，均在基线内`);
  }
}

/* ==========================================================================
 * AC-04 限定 AI SDK 的正式调用入口
 * ========================================================================== */
{
  const allowed = new Set(AI_SDK_ALLOWLIST.map((item) => item.file));
  const offenders = graph.aiSdkImports.filter((row) => !allowed.has(row.path));
  if (offenders.length > 0) {
    fail('AC-04', `AI SDK 出现白名单外的导入点（${offenders.length} 处）`,
      offenders.map((row) => `  ${row.path}:${row.line} <- ${row.spec} [${row.kind}]`
        + '（必须改为调用 aiProvider 的 callModel/streamModelText，否则绕过 outboundGuard）'));
  } else {
    const allowlistStale = AI_SDK_ALLOWLIST
      .filter((item) => !graph.aiSdkImports.some((row) => row.path === item.file))
      .map((item) => `  白名单登记了但已不再导入 AI SDK：${item.file}`);
    if (allowlistStale.length > 0) {
      fail('AC-04', 'AI SDK 白名单已过期（登记的文件不再导入）', allowlistStale);
    } else {
      notes.push(`AC-04 通过：AI SDK 导入点 ${graph.aiSdkImports.length} 处，全部在白名单内`);
    }
  }
}

/* ==========================================================================
 * AC-05 检测新增巨石文件与异常跨领域依赖
 * ========================================================================== */
{
  const GOD_THRESHOLD = 1000;
  const baselineGod = new Map(
    (baseline?.godFiles ?? []).map((row) => {
      const [file, loc] = row.split('\t');
      return [file, Number(loc)];
    }),
  );
  const grown = [];
  for (const file of graph.godFiles) {
    const before = baselineGod.get(file.path);
    if (before === undefined) {
      if (file.loc >= GOD_THRESHOLD) grown.push(`  ${file.path}: 新增大文件 ${file.loc} 行（基线未登记）`);
      continue;
    }
    if (file.loc > before) grown.push(`  ${file.path}: ${before} → ${file.loc} 行（+${file.loc - before}）`);
  }
  if (grown.length > 0) {
    fail('AC-05a', `上帝文件膨胀（阈值 ${GOD_THRESHOLD} 行，只允许下降）`, grown);
  } else {
    notes.push(`AC-05a 通过：${graph.godFiles.length} 个 ≥${GOD_THRESHOLD} 行文件均未增长`);
  }

  // 跨领域：领域级依赖边只允许减少，不允许新增（层内耦合才是真正的风险面）
  const addedDomain = [];
  for (const scope of ['server', 'client']) {
    const registered = new Set((baseline?.domainEdges?.[scope] ?? []));
    for (const edge of graph.domainEdges[scope]) {
      if (!registered.has(edge)) addedDomain.push(`  [${scope}] ${edge}`);
    }
  }
  if (addedDomain.length > 0) {
    fail('AC-05b', `新增异常跨领域依赖 ${addedDomain.length} 条`, addedDomain);
  } else {
    notes.push(`AC-05b 通过：领域级依赖边 server=${graph.domainEdges.server.length} / client=${graph.domainEdges.client.length}，无新增`);
  }

  // 方向性禁令：领域服务不得反向依赖通道层；AI 基础设施不得依赖业务领域
  if (graph.domainViolations.length > 0) {
    fail('AC-05c', `违反领域反向依赖禁令（${graph.domainViolations.length} 条）`,
      graph.domainViolations.map((item) => `  ${item}`));
  } else {
    notes.push(`AC-05c 通过：${DOMAIN_RULES.length} 条领域方向禁令均未被违反`);
  }

  const bypasses = scanAttemptWrites();
  if (bypasses.length) {
    fail('AC-05d', '实践状态写入绕过状态机或无法静态证明', bypasses.map(
      ({ file, line, reason }) => `  ${file}:${line} ${reason}`));
  } else {
    notes.push('AC-05d 通过：SQLite 与 Drizzle 实践状态写入均经过状态机');
  }
}

/* ==========================================================================
 * AC-06 检测已有兼容例外是否被扩大
 * ========================================================================== */
{
  const problems = [];

  // 6.1 分层例外：只能减少，不能增加；且必须仍在代码中真实存在
  const edgeSet = new Set(graph.edges);
  const baselineExceptions = baseline?.layerEdgeExceptions ?? null;
  if (Array.isArray(baselineExceptions)) {
    const registered = new Set(baselineExceptions.map((item) => `${item.from} -> ${item.to}`));
    for (const exception of LAYER_EDGE_EXCEPTIONS) {
      const key = `${exception.from} -> ${exception.to}`;
      if (!registered.has(key)) problems.push(`  新增分层例外未在基线登记：${key}`);
      if (!edgeSet.has(key)) problems.push(`  分层例外在代码中已不存在，应删除：${key}`);
    }
    for (const key of registered) {
      if (!edgeSet.has(key)) problems.push(`  基线登记的分层例外已失效（代码中已无此边）：${key}`);
    }
  }
  for (const exception of LAYER_EDGE_EXCEPTIONS) {
    if (!exception.reason || exception.reason.length < 20) {
      problems.push(`  分层例外缺少足够理由（≥20 字）：${exception.from} -> ${exception.to}`);
    }
  }

  // 6.2 领域禁令：新增 from/to 领域组合视为扩大
  const baselineDomainRules = baseline?.domainRules ?? null;
  if (Array.isArray(baselineDomainRules)) {
    const registered = new Set(baselineDomainRules.map((rule) => rule.id));
    for (const rule of DOMAIN_RULES) {
      if (!registered.has(rule.id)) problems.push(`  新增领域禁令 ${rule.id}（会改变既有放行集合，需评审）`);
    }
  }

  // 6.3 入口清单：入口只能显式增加（新增入口会扩大构建面，必须登记）
  const baselineEntries = baseline?.entries ?? null;
  if (baselineEntries) {
    const registered = new Set((baselineEntries.build ?? []).map((item) => item.file));
    for (const entry of graph.entries.build) {
      if (!registered.has(entry.file)) problems.push(`  新增产品构建入口未登记：${entry.file}（来自 ${entry.via}）`);
    }
  }

  // 6.4 白名单过期（AI SDK）
  const allowedAi = new Set(AI_SDK_ALLOWLIST.map((item) => item.file));
  for (const item of AI_SDK_ALLOWLIST) {
    if (!allowedAi.has(item.file)) problems.push(`  AI SDK 白名单条目异常：${item.file}`);
  }

  // 6.5 孤立模块与未声明入口：只报告不阻断（存量），但新增候选入口必须解释
  const baselineCandidates = new Set(baseline?.candidateEntries ?? []);
  const newCandidates = graph.reachability.candidateEntries.filter((file) => !baselineCandidates.has(file));
  if (newCandidates.length > 0) {
    problems.push(...newCandidates.map((file) => `  新增「看似入口但无人声明」的文件：${file}`));
  }

  if (problems.length > 0) {
    fail('AC-06', `兼容例外 / 入口清单出现扩大或失效（${problems.length} 项）`, problems);
  } else {
    notes.push(`AC-06 通过：分层例外 ${LAYER_EDGE_EXCEPTIONS.length} 条、领域禁令 ${DOMAIN_RULES.length} 条、`
      + `产品入口 ${graph.entries.build.length} 个，均未扩大`);
  }
}

/* ==========================================================================
 * 输出
 * ========================================================================== */
const summary = {
  schemaVersion: 2,
  generatedBy: 'scripts/arch/checkArchitecture.mjs',
  ok: failures.length === 0,
  rules: [
    { id: 'AC-01', title: 'client 不得依赖 server / db / Electron 主进程' },
    { id: 'AC-02', title: '共享协议层不得引入数据库或 Electron 运行时依赖' },
    { id: 'AC-03', title: '禁止新增运行时循环依赖' },
    { id: 'AC-04', title: '限定 AI SDK 正式调用入口' },
    { id: 'AC-05', title: '检测新增巨石文件与异常跨领域依赖' },
    { id: 'AC-06', title: '检测兼容例外是否被扩大' },
  ],
  totals: graph.totals,
  failures,
  notes,
};

if (doWrite) {
  fs.mkdirSync(BASELINE_DIR, { recursive: true });
  const ratchet = {
    ...summarizeForRatchet(graph),
    layerEdgeExceptions: LAYER_EDGE_EXCEPTIONS,
    domainRules: DOMAIN_RULES.map((rule) => ({ id: rule.id, reason: rule.reason })),
  };
  fs.writeFileSync(RATCHET_FILE, `${JSON.stringify(ratchet, null, 2)}\n`, 'utf8');
  fs.writeFileSync(MAP_FILE, `${JSON.stringify(graph, null, 2)}\n`, 'utf8');
  console.log(`[check:architecture] 已写入基线：${path.relative(REPO_ROOT, RATCHET_FILE)}`);
  console.log(`[check:architecture] 已写入图谱：${path.relative(REPO_ROOT, MAP_FILE)}`);
  console.log(`[check:architecture] 模块 ${graph.totals.modules} / 边 ${graph.totals.edges} / `
    + `违规 ${graph.totals.violations} / 循环 ${graph.totals.runtimeCycles}(runtime)`);
  if (failures.length > 0) {
    console.log('[check:architecture] 注意：刷新基线时仍有以下失败项，它们会被登记为存量债务：');
    for (const item of failures) console.log(`  - [${item.rule}] ${item.message}`);
  }
  process.exit(0);
}

if (asJson) {
  console.log(JSON.stringify(summary, null, 2));
  process.exit(summary.ok ? 0 : 1);
}

const lines = [];
lines.push('=== SHINIAN 架构约束检查 ===');
lines.push(`模块 ${graph.totals.modules} / 依赖边 ${graph.totals.edges} 条（唯一模块对 ${graph.totals.uniqueEdgePairs}：`
  + `运行时 ${graph.totals.runtimeEdgePairs} + 纯类型 ${graph.totals.typeOnlyEdgePairs} + 混合 ${graph.totals.mixedPairs}）`);
lines.push(`  静态 ${graph.totals.edgeKinds.static} / 动态 ${graph.totals.edgeKinds.dynamic} / require ${graph.totals.edgeKinds.require} / type-only ${graph.totals.edgeKinds['type-only']}`);
lines.push(`跨层违规 ${graph.totals.violations} / 领域违规 ${graph.totals.domainViolations} / 循环 ${graph.totals.cycles}（运行时 ${graph.totals.runtimeCycles}）`);
lines.push(`入口 产品 ${graph.entries.build.length} / 工具 ${graph.entries.tool.length}；`
  + `可达 ${graph.reachability.reachableFromBuildEntries} 模块，孤立 ${graph.reachability.orphanModules.length}，`
  + `未声明入口候选 ${graph.reachability.candidateEntries.length}`);
lines.push('');
for (const note of notes) lines.push(`  ✓ ${note}`);
if (failures.length > 0) {
  lines.push('');
  for (const item of failures) {
    lines.push(`  ✗ [${item.rule}] ${item.message}`);
    for (const detail of item.detail) lines.push(`      ${detail}`);
  }
}
lines.push('');
lines.push(failures.length === 0
  ? '[check:architecture] 通过：六条规则全部满足，且未扩大任何存量例外。'
  : `[check:architecture] 失败：${failures.length} 条规则被违反。`);
console.log(lines.join('\n'));
process.exit(failures.length === 0 ? 0 : 1);
