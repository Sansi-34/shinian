/**
 * MEMORY-001 P0-01 / M-4 —— 静态覆盖测试：`src/server` 里所有模型调用点与出站声明点。
 *
 * 为什么必须静态扫：M-4（无 grant 默认拒绝）无法用运行时验证（本轮不启动服务、不调模型），
 * 「每个通道都显式传了 grant」只能靠对源码做穷举清点来证明。
 *
 * 本测试做四件事：
 *  1. 清点 `src/server/**` 里所有**出站声明构造点**（`declareOutbound` / `attestContext` /
 *     `recordDeclaration` / `toolRoundDeclaration` / `contextDeclaration`），逐点归类为
 *     「显式 grant」「签发时可能为 null（conditional）」「仅声明、grant 由兄弟调用给出」或
 *     「pending（无 grant，已登记在 outboundGuard.GRANTLESS_DECLARATION_ALLOWLIST）」。
 *     出现未登记的新调用点 → 测试失败（新通道不可能悄悄绕过来源授权）。
 *  2. 清点所有**模型调用点**（`callModel` / `streamModelText` 及包装函数），
 *     断言每个真实传输点都带了 `outbound`（未带者必须逐条豁免并写明原因）。
 *  3. 断言 `grant: null` 只出现在 pending 机制里（`workspaceAi.recordDeclaration`），
 *     且 pending 通道集合与 allowlist 集合完全相等（既不能少登记，也不能多登记）。
 *  4. 打印一份可复核的清单（多少个调用点、覆盖多少、剩多少 pending）。
 *
 * 边界：只读源码（`node:fs`），不启动服务、不连数据库、不调模型、不联网。
 *
 * 运行：node --import tsx --experimental-test-module-mocks --test tests/memory001/callSiteCoverage.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GRANTLESS_DECLARATION_ALLOWLIST } from '../../src/server/outboundGuard.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const SERVER_DIR = resolve(HERE, '..', '..', 'src', 'server');

/* ------------------------------------------------------------------ 源码读取 */

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (full.endsWith('.ts') || full.endsWith('.tsx')) out.push(full);
  }
  return out;
}

/** 把注释替换成等长空白（保留换行与偏移），避免把注释里的示例当成真代码。 */
function stripComments(text: string): string {
  let out = '';
  let i = 0;
  let inStr: string | null = null;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (ch === '\\') { out += next ?? ''; i += 2; continue; }
      if (ch === inStr) inStr = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; out += ch; i += 1; continue; }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') { out += ' '; i += 1; }
      continue;
    }
    if (ch === '/' && next === '*') {
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        out += text[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      out += '  ';
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/** 把字符串字面量的内容替换成等长空白（保留引号）：只匹配真代码，不匹配文案里的示例。 */
function maskStrings(text: string): string {
  let out = '';
  let i = 0;
  let inStr: string | null = null;
  while (i < text.length) {
    const ch = text[i]!;
    if (inStr) {
      if (ch === '\\') { out += '  '; i += 2; continue; }
      if (ch === inStr) { inStr = null; out += ch; i += 1; continue; }
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; out += ch; i += 1; continue; }
    out += ch;
    i += 1;
  }
  return out;
}

/** 从 `(` 起把括号配平，返回整段调用文本。 */
function balancedCall(text: string, openParenIndex: number): string {
  let depth = 0;
  let inStr: string | null = null;
  for (let i = openParenIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return text.slice(openParenIndex, i + 1);
    }
  }
  return text.slice(openParenIndex);
}

type Hit = { file: string; line: number; call: string };
type FileSrc = { name: string; code: string; masked: string; consts: Map<string, string> };

function findCalls(file: FileSrc, token: string): Hit[] {
  const hits: Hit[] = [];
  let index = 0;
  for (;;) {
    // 在「字符串内容已空白化」的文本里定位：文案里的示例不算调用点。
    const at = file.masked.indexOf(token, index);
    if (at < 0) break;
    index = at + token.length;
    const lineStart = file.masked.lastIndexOf('\n', at) + 1;
    const prefix = file.masked.slice(lineStart, at);
    if (/\bfunction\s+$/.test(prefix)) continue; // 定义
    if (/\bimport\b/.test(prefix)) continue; // import
    hits.push({
      file: file.name,
      line: file.masked.slice(0, at).split('\n').length,
      // 偏移与 masked 一致，因此在保留字符串的 code 上配平括号。
      call: balancedCall(file.code, at + token.length - 1),
    });
  }
  return hits;
}

const FILES: FileSrc[] = listTsFiles(SERVER_DIR).map((full) => {
  const code = stripComments(readFileSync(full, 'utf8'));
  const consts = new Map<string, string>();
  for (const match of code.matchAll(/export const ([A-Z][A-Z0-9_]*)\s*=\s*'([^']+)'/g)) {
    consts.set(match[1]!, match[2]!);
  }
  return {
    name: relative(SERVER_DIR, full).replaceAll('\\', '/'),
    code,
    masked: maskStrings(code),
    consts,
  };
});

/* ------------------------------------------------- 1) 出站声明构造点清点与归类 */

const BUILDERS = ['declareOutbound(', 'attestContext(', 'recordDeclaration(', 'toolRoundDeclaration(', 'contextDeclaration('];

type Kind =
  | 'grant-explicit'
  | 'grant-conditional'
  | 'grant-via-attestation'
  | 'declaration-only'
  | 'pending';

type DeclarationSite = {
  file: string;
  builder: string;
  /** 静态可解析的通道名；`$` 表示通道是参数/变量，静态不可知。 */
  channel: string;
  kind: Kind;
  reason?: string;
};

const DECLARATION_SITES: DeclarationSite[] = [
  // ---- 已带真实 grant 的通道 ------------------------------------------------
  { file: 'agentLoop.ts', builder: 'declareOutbound', channel: '$', kind: 'grant-explicit' },
  { file: 'agentLoop.ts', builder: 'toolRoundDeclaration', channel: 'agentLoop.toolRound', kind: 'declaration-only' },
  { file: 'aiProvider.ts', builder: 'declareOutbound', channel: 'aiProvider.generateSuggestion', kind: 'grant-explicit' },
  { file: 'aiProvider.ts', builder: 'declareOutbound', channel: '$', kind: 'grant-explicit' },
  { file: 'companion.ts', builder: 'attestContext', channel: 'companion.chat', kind: 'grant-via-attestation' },
  { file: 'contextEngine.ts', builder: 'declareOutbound', channel: '$', kind: 'grant-explicit' },
  { file: 'contextEngine.ts', builder: 'contextDeclaration', channel: '$', kind: 'declaration-only' },
  { file: 'diaryService.ts', builder: 'declareOutbound', channel: 'diaryService.generateDailyDraft', kind: 'grant-explicit' },
  // ---- 签发时 grant 可能为 null（仍在 allowlist 里，属 MEMORY-002 待收紧）----
  {
    file: 'workspaceAi.ts', builder: 'declareOutbound', channel: '$', kind: 'grant-conditional',
    reason: 'generic generate() 透传 options.outbound.grant ?? null；recordDeclaration 的调用者仍为空',
  },
  {
    file: 'workspaceAi.ts', builder: 'contextDeclaration', channel: '$', kind: 'declaration-only',
    reason: 'bundle 路径的声明，grant 由 outbound 对象的 bundle.grant 给出',
  },
  {
    file: 'researchEngine.ts', builder: 'declareOutbound', channel: 'researchEngine.report', kind: 'grant-conditional',
    reason: 'grant 取自 bundle?.grant ?? null：无个人上下文时为空',
  },
  {
    file: 'researchEngine.ts', builder: 'contextDeclaration', channel: '$', kind: 'declaration-only',
    reason: 'bundle 分支的声明，grant 由上方的 bundle?.grant 给出',
  },
  // ---- 真正缺 grant：pending（文件不在本轮可改范围，逐条登记）-----------------
  {
    file: 'workspaceAi.ts', builder: 'recordDeclaration', channel: 'workspaceAi.analyzeResource', kind: 'pending',
    reason: 'recordDeclaration 恒返回空 grant；本轮只允许改 outboundGuard/aiProvider/agentLoop',
  },
  {
    file: 'workspaceAi.ts', builder: 'recordDeclaration', channel: 'workspaceAi.generatePlanDraft', kind: 'pending',
    reason: '同上',
  },
  {
    file: 'workspaceAi.ts', builder: 'recordDeclaration', channel: 'workspaceAi.suggestRelation', kind: 'pending',
    reason: '同上',
  },
  {
    file: 'workspaceAi.ts', builder: 'recordDeclaration', channel: 'workspaceAi.summarizeRecord', kind: 'pending',
    reason: '同上',
  },
  {
    file: 'askAi.ts', builder: 'declareOutbound', channel: 'askAi.generateAskAnswer', kind: 'pending',
    reason: '声明点在 askAi.ts（不可改），需补 grantForScene',
  },
  {
    file: 'reviewAi.ts', builder: 'declareOutbound', channel: '$', kind: 'pending',
    reason: '声明来自 reviewDeclaration()（reviewAi.ts，不可改）；通道 reviewAi.generateReview',
  },
  {
    file: 'researchService.ts', builder: 'declareOutbound', channel: 'researchService.generateComparison', kind: 'pending',
    reason: '声明点在 researchService.ts（不可改），需补 grantForScene',
  },
];

function observeDeclarationSites(): Map<string, { count: number; hits: Hit[] }> {
  const observed = new Map<string, { count: number; hits: Hit[] }>();
  for (const file of FILES) {
    for (const builder of BUILDERS) {
      for (const hit of findCalls(file, builder)) {
        const name = builder.replace('(', '');
        const literal = /channel:\s*'([^']+)'/.exec(hit.call)?.[1];
        const positional = /^\(\s*'([^']+)'/.exec(hit.call)?.[1];
        // `toolRoundDeclaration(TOOL_ROUND_CHANNEL, ...)`：解析同文件 export const 字符串。
        const constName = /^\(\s*([A-Z][A-Z0-9_]*)\s*,/.exec(hit.call)?.[1];
        const resolved = constName ? file.consts.get(constName) : undefined;
        const channel = literal ?? positional ?? resolved ?? '$';
        const key = `${file.name}|${name}|${channel}`;
        const bucket = observed.get(key) ?? { count: 0, hits: [] };
        bucket.count += 1;
        bucket.hits.push({ file: file.name, line: hit.line, call: hit.call });
        observed.set(key, bucket);
      }
    }
  }
  return observed;
}

const OBSERVED = observeDeclarationSites();

function classify(site: DeclarationSite, call: string): Kind {
  const declaresGrant = /\bgrant\s*[:,]/.test(call);
  const nullable = /\bgrant\s*:[^,}]*\?\?\s*null/.test(call);
  if (site.kind === 'pending') return declaresGrant ? 'grant-explicit' : 'pending';
  if (site.kind === 'declaration-only' || site.kind === 'grant-via-attestation') {
    return declaresGrant && !nullable ? 'grant-explicit' : site.kind;
  }
  if (!declaresGrant) return 'pending';
  return nullable ? 'grant-conditional' : 'grant-explicit';
}

test('COV-01 every declaration construction site is enumerated (new call sites must be classified)', () => {
  const expectedKeys = new Set(DECLARATION_SITES.map((site) => `${site.file}|${site.builder}|${site.channel}`));
  const unknown = [...OBSERVED.keys()].filter((key) => !expectedKeys.has(key));
  assert.deepEqual(unknown, [], `发现未登记的出站声明调用点，请先归类再提交：${unknown.join(', ')}`);
});

test('COV-02 every enumerated site still exists (the inventory cannot go stale)', () => {
  const missing = DECLARATION_SITES
    .map((site) => `${site.file}|${site.builder}|${site.channel}`)
    .filter((key) => !OBSERVED.has(key));
  assert.deepEqual(missing, [], `清单里有、源码里找不到（可能已被改名/删除）：${missing.join(', ')}`);
});

test('COV-03 each site kind matches the source (a deleted or nulled grant is caught)', () => {
  const problems: string[] = [];
  for (const site of DECLARATION_SITES) {
    const key = `${site.file}|${site.builder}|${site.channel}`;
    const bucket = OBSERVED.get(key);
    if (!bucket) continue; // COV-02 已覆盖
    for (const hit of bucket.hits) {
      const kind = classify(site, hit.call);
      if (kind !== site.kind) {
        problems.push(`${hit.file}:${hit.line} ${site.channel} 期望 ${site.kind}，实际 ${kind}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});

test('COV-04 pending channels are exactly the allowlist keys', () => {
  // reviewAi 的通道名写在 reviewDeclaration() 里，仍是静态字面量（不是手填）。
  const reviewChannel = /channel:\s*'(reviewAi\.[A-Za-z0-9_.]+)'/.exec(
    FILES.find((file) => file.name === 'reviewAi.ts')?.code ?? '',
  )?.[1];
  assert.equal(reviewChannel, 'reviewAi.generateReview');

  const expected = new Set([
    'workspaceAi.analyzeResource',
    'workspaceAi.generatePlanDraft',
    'workspaceAi.suggestRelation',
    'workspaceAi.summarizeRecord',
    'askAi.generateAskAnswer',
    'researchService.generateComparison',
    'researchEngine.report',
    reviewChannel,
  ]);
  const allowlisted = new Set(Object.keys(GRANTLESS_DECLARATION_ALLOWLIST));
  assert.deepEqual([...allowlisted].sort(), [...expected].sort());

  const pendingChannels = DECLARATION_SITES
    .filter((site) => site.kind === 'pending' || site.kind === 'grant-conditional')
    .map((site) => site.channel);
  for (const channel of pendingChannels) {
    if (channel === '$') continue; // 静态不可知（reviewAi 已在上面的字面量里核对）
    assert.ok(expected.has(channel), `${channel} 未登记到 allowlist`);
  }
});

test('COV-05 pending channels are still present in the source (no silent removal)', () => {
  const allCode = FILES.map((file) => file.code).join('\n');
  for (const channel of Object.keys(GRANTLESS_DECLARATION_ALLOWLIST)) {
    assert.ok(allCode.includes(`'${channel}'`), `allowlist 里的 ${channel} 在源码里找不到，登记项已过期`);
  }
});

test('COV-06 the only empty grant left is the pending mechanism in workspaceAi.recordDeclaration', () => {
  const offenders: string[] = [];
  for (const file of FILES) {
    file.code.split('\n').forEach((line, index) => {
      if (!/grant\s*:\s*null/.test(line)) return;
      if (file.name === 'workspaceAi.ts') return; // recordDeclaration 的 pending 机制（见 allowlist）
      offenders.push(`${file.name}:${index + 1} ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, []);
});

/* ------------------------------------------------------- 2) 模型调用点清点 */

const TRANSPORT = ['callModel(', 'streamModelText('];
const WRAPPERS = ['generateSuggestion(', 'assistCaptureWithAi(', 'streamAssistCaptureWithAi(', 'runAgent('];

/**
 * 不带 `outbound` 的真实传输点：逐条豁免，必须写明理由。
 * 新增一条豁免 = 新增一个「无法证明授权」的通道，必须同时进 MEMORY-002。
 */
const UNATTESTED_TRANSPORT: Array<{ file: string; reason: string }> = [
  {
    file: 'aiProvider.ts',
    reason: 'testConnection()：固定常量提示词（TEST_SYSTEM_PROMPT / TEST_USER_PROMPT），不含任何个人数据',
  },
  {
    file: 'askKeywordSuggestions.ts',
    reason: '无 attestation（原 MINOR-3 未修）：只靠「无声明=仅允许用户输入」的整包扫描 fail-closed；'
      + '一旦载荷出现个人结构标记即被拒。仍需补声明（MEMORY-002）',
  },
];

test('COV-07 every real transport call site passes an outbound attestation (except listed)', () => {
  const problems: string[] = [];
  let total = 0;
  let attested = 0;
  let exempted = 0;
  for (const file of FILES) {
    for (const token of TRANSPORT) {
      for (const hit of findCalls(file, token)) {
        total += 1;
        if (/\boutbound\b/.test(hit.call)) {
          attested += 1;
          continue;
        }
        const exempt = UNATTESTED_TRANSPORT.find((entry) => entry.file === file.name);
        if (exempt) { exempted += 1; continue; }
        problems.push(`${file.name}:${hit.line} ${token.replace('(', '')} 未传 outbound：${exempt?.reason ?? ''}`);
      }
    }
  }
  console.log(`[coverage] 真实传输调用点 ${total} 个：带 outbound ${attested} 个、豁免 ${exempted} 个`);
  assert.deepEqual(problems, []);
  assert.equal(attested + exempted, total);
  assert.ok(total >= 10, `传输调用点数量异常偏少（${total}），清点可能失效`);
});

test('COV-08 wrapper call sites are enumerated (their grant is decided inside the callee)', () => {
  const perToken = new Map<string, number>();
  for (const file of FILES) {
    for (const token of WRAPPERS) {
      for (const _hit of findCalls(file, token)) {
        const name = token.replace('(', '');
        perToken.set(name, (perToken.get(name) ?? 0) + 1);
      }
    }
  }
  console.log(`[coverage] 包装调用点：${[...perToken.entries()].map(([key, value]) => `${key}x${value}`).join(', ')}`);
  assert.deepEqual(
    [...perToken.keys()].sort(),
    ['assistCaptureWithAi', 'generateSuggestion', 'runAgent', 'streamAssistCaptureWithAi'],
  );
});

test('COV-09 summary: how much of M-4 is actually covered', () => {
  const granted = DECLARATION_SITES.filter((site) => site.kind === 'grant-explicit' || site.kind === 'grant-via-attestation');
  const pending = DECLARATION_SITES.filter((site) => site.kind === 'pending');
  const conditional = DECLARATION_SITES.filter((site) => site.kind === 'grant-conditional');
  const declarationOnly = DECLARATION_SITES.length - granted.length - pending.length - conditional.length;
  console.log(
    `[coverage] 声明构造点 ${DECLARATION_SITES.length} 个 = 已带 grant ${granted.length}`
    + ` + 可能为空 ${conditional.length} + 无 grant(pending) ${pending.length} + 仅声明 ${declarationOnly}`,
  );
  console.log(`[coverage] 仍未携带 grant 的通道：${pending.map((site) => site.channel).join(', ')}`);
  // M-4 未闭合：pending 非空是事实，不允许为了让测试全绿而清空。
  assert.equal(pending.length, 7, 'pending 通道数量变化：请同步更新本清单与 allowlist（并计入报告）');
});
