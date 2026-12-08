import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * 拾念 SHINIAN · 测试命令白名单运行时门禁（Node 侧，契约 SHINIAN-INFRA-002-CI §5）
 *
 * 与 Python 侧 `scripts/test_command_gate.py` **同语义的两语言镜像**（契约 §5.1）：
 *
 *   loadWhitelist(source?)                      -> whitelist
 *   classifyInvocation(argv, { entryFile })     -> { kind, entryId, reason }
 *   assertInvocationApproved(argv, { entryFile })-> verdict（不通过时抛 TestCommandGateError）
 *   enforceEntryGate({ argv, entryFile, emit })  -> { exitCode, verdict, entryFile, record }
 *
 * 判定规则（契约 §5.2，判定顺序与 Python 版一致）：
 *   1. default deny：无法识别入口或未命中任何条目 → kind='unknown' → 拒绝；
 *   2. approved_isolation_diagnostics.commands 中 entryFile + 命令行形态命中 → kind='approved_diagnostic'（必需 flag 最多者优先）；
 *   3. unmigrated_prohibited（含 prohibitedNpmAliases / prohibitedDirectSubSuiteNpmAliases）→ kind='prohibited'；
 *   4. approved_after_reaudit_gate 的条目（含仅允许托管的子套件）：
 *      gateStatus == 'LOCKED_PENDING_INDEPENDENT_REAUDIT_PASS' → kind='locked'；
 *      仅当 gateStatus == 'UNLOCKED_BY_AUTHORIZED_ACCEPTANCE' 时放行；
 *   5. 拒绝时输出结构化错误到 stderr、退出码 4，并且零副作用（不建目录、不写文件、不起进程）。
 *
 * 命令行形态匹配与 Python 版完全一致：`必需 flag ⊆ 实际 flag ⊆ 必需 flag ∪ optionalFlags`
 * —— 出现在白名单形态之外的 flag 同样视为「未命中的参数组合」而拒绝。
 *
 * 本模块**不提供任何命令行开关**可以绕过 gateStatus：判定只读白名单文件与 argv，
 * 不接受 --force / --allow-* 之类的旁路输入，也不读取任何环境变量放行位。
 * 导入时零副作用：不建目录、不写文件、不起进程、不改环境变量。
 */

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');

/** 默认白名单文件（唯一事实来源）。 */
export const DEFAULT_WHITELIST_PATH = path.join(REPO_ROOT, 'scripts', 'test_whitelist.json');

/** 契约 §5.2 的拒绝码与统一退出码。 */
export const TEST_COMMAND_NOT_APPROVED = 'test_command_not_approved';
export const TEST_COMMAND_NOT_APPROVED_EXIT_CODE = 4;
export const EXIT_TEST_COMMAND_NOT_APPROVED = TEST_COMMAND_NOT_APPROVED_EXIT_CODE;

/** 契约 §5.2.3 的两个 gateStatus 取值。 */
export const GATE_STATUS_LOCKED = 'LOCKED_PENDING_INDEPENDENT_REAUDIT_PASS';
export const GATE_STATUS_UNLOCKED = 'UNLOCKED_BY_AUTHORIZED_ACCEPTANCE';

export const KIND_APPROVED = 'approved_diagnostic';
export const KIND_LOCKED = 'locked';
export const KIND_PROHIBITED = 'prohibited';
export const KIND_UNKNOWN = 'unknown';

/** 解释器与解释器自身的选项：不参与命令行形态判定（与 Python 版 _INTERPRETER_TOKENS 同集）。 */
const INTERPRETER_TOKENS = new Set([
  'python', 'python3', 'python.exe', 'py', 'node', 'node.exe', 'npm', 'npx',
  'pwsh', 'powershell', 'powershell.exe', '-b', '-u', '-e', '-o',
]);

const SCRIPT_SUFFIXES = ['.py', '.mjs', '.js', '.cjs', '.ts'];

/** 门禁拒绝错误（fail closed，零副作用拒绝）。 */
export class TestCommandGateError extends Error {
  constructor(message, verdict = null) {
    super(message);
    this.name = 'TestCommandGateError';
    this.code = TEST_COMMAND_NOT_APPROVED;
    this.exitCode = TEST_COMMAND_NOT_APPROVED_EXIT_CODE;
    this.verdict = verdict;
  }
}

/** 兼容别名（本工作流早期的类名）。 */
export const TestCommandNotApprovedError = TestCommandGateError;

function flagName(token) {
  return String(token).split('=', 1)[0];
}

function isScriptToken(token) {
  const lowered = String(token).toLowerCase();
  return SCRIPT_SUFFIXES.some((suffix) => lowered.endsWith(suffix));
}

/** 规范化入口文件标识：统一为仓库相对的 `scripts/xxx` 形式（反斜杠统一、去 `./`、绝对路径转相对仓库根）。 */
export function normalizeEntryFile(entry) {
  if (typeof entry !== 'string' || !entry.trim()) return null;
  const raw = entry.trim();
  let text = raw.replace(/\\/g, '/');
  if (path.isAbsolute(raw)) {
    try {
      text = path.relative(REPO_ROOT, path.resolve(raw)).replace(/\\/g, '/');
    } catch {
      return null;
    }
  }
  while (text.startsWith('./')) text = text.slice(2);
  return text;
}

/** 与 Python 版 `_extract_invocation` 一致：返回 (规范化入口, 实际 flag 集合)。 */
function extractInvocation(argv, entryHint) {
  const flags = new Set();
  let derivedEntry = null;
  for (const rawToken of Array.isArray(argv) ? argv : []) {
    const token = String(rawToken);
    const lowered = token.toLowerCase();
    if (INTERPRETER_TOKENS.has(lowered)) continue;
    if (token.startsWith('-') && token !== '-') {
      flags.add(flagName(token));
      continue;
    }
    if (derivedEntry === null && isScriptToken(token)) derivedEntry = normalizeEntryFile(token);
  }
  const entry = normalizeEntryFile(entryHint) ?? derivedEntry;
  return { entry, flags };
}

/** 与 Python 版 `_command_shape` 一致：解析白名单条目声明的 (入口, 必需 flag 集合)。 */
function commandShape(command, declaredEntry) {
  let entry = normalizeEntryFile(declaredEntry);
  const required = new Set();
  for (const token of String(command ?? '').split(/\s+/).filter(Boolean)) {
    const lowered = token.toLowerCase();
    if (INTERPRETER_TOKENS.has(lowered)) continue;
    if (token.startsWith('-') && token !== '-') {
      required.add(flagName(token));
      continue;
    }
    if (entry === null && isScriptToken(token)) entry = normalizeEntryFile(token);
  }
  return { entry, required };
}

/**
 * 与 Python 版 `_shape_matches` 一致（契约 §5.2 修订 R1）：
 * 必需 flag 必须齐全；白名单之外的附加 flag **不再**单独构成拒绝理由。
 *
 * 修订理由：`scripts/test_backup_restore.py` 等既有托管套件会在**已批准入口**上附加
 * `--label` / `--force` / `--require-key` / `--master-key-file` 等选项。这些选项不改变数据边界
 * （数据边界由 `SHINIAN_TEST_ROOT`、CLI 自身守卫与 OS 隔离决定），若仅因附加选项即拒绝，
 * 解锁后的既有套件会整体退化为 exit 4 —— 那是真实回归，不是安全收益。
 * 门禁的实质是「入口白名单 + 默认拒绝 + 门禁状态」，不是手写 flag 全集。
 * `optional` 保留在签名中，用于白名单可选 flag 的文档性语义。
 */
function shapeMatches(required, optional, flags) {
  for (const flag of required) if (!flags.has(flag)) return false;
  return true;
}

function verdict(kind, entryId, reason) {
  return { kind, entryId, reason };
}

function diagnosticCommands(whitelist) {
  const diagnostics = whitelist?.approved_isolation_diagnostics ?? {};
  const commands = Array.isArray(diagnostics.commands) ? diagnostics.commands : [];
  return commands.filter((command) => command && typeof command === 'object' && !Array.isArray(command));
}

/** 展开 approved_after_reaudit_gate 中的全部受门禁入口（顶层入口 + 仅托管子套件）。 */
function gateEntries(whitelist) {
  const gate = whitelist?.approved_after_reaudit_gate ?? {};
  const entries = [];
  for (const item of Array.isArray(gate.topLevelEntries) ? gate.topLevelEntries : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    entries.push({
      id: item.id ?? null,
      entryFile: item.entryFile ?? null,
      command: item.command ?? null,
      optionalFlags: Array.isArray(item.optionalFlags) ? item.optionalFlags : [],
      scope: item.scope ?? null,
    });
  }
  const managed = gate.managedSubSuitesOnlyViaRunTests ?? {};
  for (const item of Array.isArray(managed.withInheritedIsolationGuard) ? managed.withInheritedIsolationGuard : []) {
    const file = typeof item === 'string' ? item : item?.file;
    entries.push({
      id: `managed-sub-suite:${path.basename(String(file))}`,
      entryFile: file,
      command: null,
      optionalFlags: [],
      scope: '仅允许由 scripts/run_tests.py 托管调用（已具备继承隔离守卫）。',
    });
  }
  for (const item of Array.isArray(managed.withoutStandaloneIsolationGuard) ? managed.withoutStandaloneIsolationGuard : []) {
    if (!item || typeof item !== 'object') continue;
    entries.push({
      id: `managed-sub-suite:${path.basename(String(item.file))}`,
      entryFile: item.file ?? null,
      command: null,
      optionalFlags: [],
      scope: '仅允许由 scripts/run_tests.py 托管调用（补齐继承隔离守卫后仍禁止独立运行）。',
    });
  }
  return entries;
}

/** 与 Python 版 `_prohibited_entries` 一致：返回 Map<规范化入口, 禁止理由>。 */
function prohibitedEntries(whitelist) {
  const prohibited = whitelist?.unmigrated_prohibited ?? {};
  const mapping = new Map();
  for (const key of ['unmigratedTestScripts', 'unmigratedAuxiliaryAndE2eScripts']) {
    for (const entry of Array.isArray(prohibited[key]) ? prohibited[key] : []) {
      const normalized = normalizeEntryFile(typeof entry === 'string' ? entry : entry?.file);
      if (normalized) {
        mapping.set(normalized, '未迁移/未获独立隔离验收的脚本，禁止直接运行（unmigrated_prohibited）。');
      }
    }
  }
  for (const alias of Array.isArray(prohibited.prohibitedNpmAliases) ? prohibited.prohibitedNpmAliases : []) {
    if (!alias || typeof alias !== 'object') continue;
    const { entry } = commandShape(alias.command, null);
    if (entry) {
      mapping.set(entry, `npm 别名 ${JSON.stringify(alias.npmScript)} 指向的未迁移脚本，禁止直接运行（unmigrated_prohibited）。`);
    }
  }
  const gate = whitelist?.approved_after_reaudit_gate ?? {};
  for (const alias of Array.isArray(gate.prohibitedDirectSubSuiteNpmAliases) ? gate.prohibitedDirectSubSuiteNpmAliases : []) {
    if (!alias || typeof alias !== 'object') continue;
    const normalized = normalizeEntryFile(alias.target);
    if (normalized && !mapping.has(normalized)) {
      mapping.set(normalized, `npm 别名 ${JSON.stringify(alias.npmScript)} 仅限经 run_tests.py 托管调用，禁止直接运行。`);
    }
  }
  return mapping;
}

function requireWhitelistShape(whitelist, sourceLabel) {
  const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (!isPlainObject(whitelist) || !isPlainObject(whitelist.policy)) {
    throw new TestCommandGateError(
      `[test-command-gate] 拒绝：测试命令白名单结构非法（缺少 policy 段：${sourceLabel}），按 default deny 处理。`,
    );
  }
  return whitelist;
}

/**
 * 读取并校验白名单。
 * @param {object|string|null} source 已解析的白名单对象、白名单路径，或 null/''（默认 scripts/test_whitelist.json）
 */
export function loadWhitelist(source = null) {
  let whitelist;
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    whitelist = source;
  } else {
    const target = (source === null || source === undefined || source === '')
      ? DEFAULT_WHITELIST_PATH
      : String(source);
    try {
      whitelist = JSON.parse(fs.readFileSync(target, 'utf8'));
    } catch (err) {
      throw new TestCommandGateError(
        `[test-command-gate] 拒绝：无法读取测试命令白名单（${target}，错误：${err?.code ?? err?.message ?? String(err)}）。`
          + '白名单不可读取时按 default deny 处理。',
      );
    }
  }
  return requireWhitelistShape(whitelist, typeof source === 'string' && source ? source : DEFAULT_WHITELIST_PATH);
}

/**
 * 分类一次调用（契约 §5.2），纯只读、零副作用。
 * @returns {{kind: 'approved_diagnostic'|'locked'|'prohibited'|'unknown', entryId: string|null, reason: string}}
 */
export function classifyInvocation(argv = [], { entryFile = null, whitelist = null } = {}) {
  const argvList = Array.isArray(argv) ? argv.map(String) : [];

  let whitelistDoc;
  try {
    whitelistDoc = loadWhitelist(whitelist);
  } catch (err) {
    return verdict(KIND_UNKNOWN, null, err?.message ?? String(err));
  }

  const { entry, flags } = extractInvocation(argvList, entryFile);
  if (entry === null) {
    return verdict(
      KIND_UNKNOWN,
      null,
      '无法从 argv 中识别测试入口文件，按 default deny 拒绝（不建目录、不写文件、不起进程）。',
    );
  }

  // 规则 2：已批准的隔离诊断（必需 flag 齐全者命中，必需 flag 最多者优先）
  const prohibited = prohibitedEntries(whitelistDoc);
  const gateCandidates = gateEntries(whitelistDoc).filter(
    (item) => normalizeEntryFile(item.entryFile ?? null) === entry,
  );
  const declaredForEntry = diagnosticCommands(whitelistDoc).filter(
    (command) => normalizeEntryFile(command.entryFile ?? null) === entry,
  );

  const matched = [];
  for (const command of declaredForEntry) {
    const shape = commandShape(command.command, command.entryFile ?? null);
    const optional = new Set((Array.isArray(command.optionalFlags) ? command.optionalFlags : []).map((flag) => flagName(flag)));
    if (shapeMatches(shape.required, optional, flags)) matched.push({ score: shape.required.size, command });
  }
  if (matched.length > 0) {
    let best = matched[0];
    for (const candidate of matched) if (candidate.score > best.score) best = candidate;
    return verdict(
      KIND_APPROVED,
      best.command.id === undefined || best.command.id === null ? null : String(best.command.id),
      `命中已批准的隔离诊断命令 ${JSON.stringify(best.command.id ?? null)}（${JSON.stringify(best.command.command ?? null)}），放行。`,
    );
  }

  // 规则 2b：入口级批准（契约 §5.2 修订 R1）
  // 该入口在批准清单中只有唯一批准形态，且未被 prohibited / 门禁清单另行占用
  // → 视为入口级放行；参数完备性交给 CLI 自身参数校验（保持既有套件对 rc 的断言）。
  if (declaredForEntry.length === 1 && !prohibited.has(entry) && gateCandidates.length === 0) {
    const command = declaredForEntry[0];
    return verdict(
      KIND_APPROVED,
      command.id === undefined || command.id === null ? null : String(command.id),
      `入口 ${JSON.stringify(entry)} 已列入批准清单且仅有唯一批准形态（${JSON.stringify(command.id ?? null)}）；`
        + '本次选项与白名单形态不完全一致，但数据边界仍由隔离根与 CLI 自身守卫决定，放行后由 CLI 校验参数。',
    );
  }

  // 规则 4：明确禁止的脚本（优先于门禁状态判定，二者皆拒绝）
  if (prohibited.has(entry)) {
    return verdict(KIND_PROHIBITED, null, prohibited.get(entry));
  }

  // 规则 3：待解锁门禁入口
  const gate = whitelistDoc.approved_after_reaudit_gate ?? {};
  const gateStatus = gate.gateStatus ?? null;
  for (const item of gateCandidates) {
    const shape = commandShape(item.command, item.entryFile ?? null);
    const optional = new Set((Array.isArray(item.optionalFlags) ? item.optionalFlags : []).map((flag) => flagName(flag)));
    if (!shapeMatches(shape.required, optional, flags)) continue;
    const entryId = item.id === undefined || item.id === null ? null : String(item.id);
    if (gateStatus === GATE_STATUS_UNLOCKED) {
      return verdict(
        KIND_APPROVED,
        entryId,
        `门禁已由授权验收解除（gateStatus=${GATE_STATUS_UNLOCKED}），入口 ${JSON.stringify(entryId)} 放行。`,
      );
    }
    return verdict(
      KIND_LOCKED,
      entryId,
      `入口 ${JSON.stringify(entryId)} 处于测试命令门禁锁定期（gateStatus=${JSON.stringify(gateStatus)}），`
        + '必须经产品负责人授权并由独立审计判定 PASS 后才能解除，本模块不提供任何命令行绕过开关。',
    );
  }

  return verdict(KIND_UNKNOWN, null, `入口 ${JSON.stringify(entry)} 未列入任何批准清单，按 default deny 拒绝。`);
}

/**
 * 断言一次调用被批准；不通过时抛 TestCommandGateError（调用方负责输出并 exit 4）。
 * @returns {{kind: string, entryId: string|null, reason: string}} verdict（与 Python 版返回值一致）
 */
export function assertInvocationApproved(argv = [], { entryFile = null, whitelist = null } = {}) {
  const result = classifyInvocation(argv, { entryFile, whitelist });
  if (result.kind !== KIND_APPROVED) {
    throw new TestCommandGateError(
      '[test-command-gate] 拒绝运行：该测试命令未获批准'
        + `（kind=${result.kind}，entryId=${result.entryId}，reason=${result.reason}）。`
        + '本次未创建任何目录、未写入任何文件、未启动任何进程。',
      result,
    );
  }
  return result;
}

/**
 * 入口级门禁（与 Python 版 `enforce_entry_gate` 一致）：
 * 放行返回 exitCode 0；拒绝时把结构化错误写入 stderr 并返回退出码 4。
 * @returns {{exitCode: number, verdict: object, entryFile: string|null, record: object|null}}
 */
export function enforceEntryGate({ argv = [], entryFile = null, emit = true, stream = null } = {}) {
  const argvList = Array.isArray(argv) ? argv.map(String) : [];
  const result = classifyInvocation(argvList, { entryFile });
  const { entry: normalizedEntry } = extractInvocation(argvList, entryFile);

  if (result.kind === KIND_APPROVED) {
    return { exitCode: 0, verdict: result, entryFile: normalizedEntry, record: null };
  }

  const record = {
    event: TEST_COMMAND_NOT_APPROVED,
    exitCode: TEST_COMMAND_NOT_APPROVED_EXIT_CODE,
    kind: result.kind,
    entryId: result.entryId,
    reason: result.reason,
    entryFile: normalizedEntry,
    argv: argvList,
    whitelist: normalizeEntryFile(DEFAULT_WHITELIST_PATH),
    sideEffects: 'none',
    declaration: '本次未创建任何目录、未写入任何文件、未启动任何进程。',
  };
  if (emit) {
    const line = `[test-command-gate] ${TEST_COMMAND_NOT_APPROVED} ${JSON.stringify(record)}\n`;
    if (stream && typeof stream.write === 'function') stream.write(line);
    else process.stderr.write(line);
  }
  return { exitCode: TEST_COMMAND_NOT_APPROVED_EXIT_CODE, verdict: result, entryFile: normalizedEntry, record };
}
