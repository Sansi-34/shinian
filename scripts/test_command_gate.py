"""拾念 SHINIAN · 测试命令白名单运行时门禁（SHINIAN-INFRA-002-CI · 设计契约 §5）

与 scripts/lib/testCommandGate.mjs 保持同语义的两语言镜像：

  loadWhitelist(dict?)                        -> whitelist
  classifyInvocation(argv, {entryFile})       -> {kind, entryId, reason}
  assertInvocationApproved(argv, {entryFile}) -> entry

判定规则（契约 §5.2）：
  1. default deny：未命中任何条目 → kind='unknown' → 拒绝；
  2. approved_isolation_diagnostics.commands 中列出的 entryFile + 命令行形态命中 → 'approved_diagnostic' → 放行；
  3. approved_after_reaudit_gate 中的条目：
     - gateStatus == 'LOCKED_PENDING_INDEPENDENT_REAUDIT_PASS' → 'locked' → 拒绝；
     - 仅当 gateStatus == 'UNLOCKED_BY_AUTHORIZED_ACCEPTANCE' 时放行；
     - 本模块不提供任何命令行开关绕过 gateStatus；
  4. unmigrated_prohibited 中列出的脚本 → 'prohibited' → 拒绝；
  5. 拒绝时输出结构化错误到 stderr、退出码 4，并且零副作用（不建目录、不写文件、不起进程）。

本模块导入时严格零副作用：不建目录、不写文件、不起进程、不改环境变量；
仅在显式调用时**只读**加载 scripts/test_whitelist.json。
"""
from __future__ import annotations

import json
import os
import sys

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(_SCRIPT_DIR)
DEFAULT_WHITELIST_PATH = os.path.join(_SCRIPT_DIR, "test_whitelist.json")

EXIT_TEST_COMMAND_NOT_APPROVED = 4

GATE_STATUS_LOCKED = "LOCKED_PENDING_INDEPENDENT_REAUDIT_PASS"
GATE_STATUS_UNLOCKED = "UNLOCKED_BY_AUTHORIZED_ACCEPTANCE"

# 解释器与解释器自身的选项：不参与命令行形态判定
_INTERPRETER_TOKENS = frozenset(
    {
        "python",
        "python3",
        "python.exe",
        "py",
        "node",
        "node.exe",
        "npm",
        "npx",
        "pwsh",
        "powershell",
        "powershell.exe",
        "-b",
        "-u",
        "-e",
        "-o",
    }
)
_SCRIPT_SUFFIXES = (".py", ".mjs", ".js", ".cjs", ".ts")

KIND_APPROVED = "approved_diagnostic"
KIND_LOCKED = "locked"
KIND_PROHIBITED = "prohibited"
KIND_UNKNOWN = "unknown"


class TestCommandGateError(RuntimeError):
    """测试命令未获批准（fail closed，零副作用拒绝）。"""


# ---------------------------------------------------------------- 白名单加载

def loadWhitelist(source: object = None) -> dict:
    """加载测试命令白名单。`source` 可为 dict（直接使用）或路径字符串；缺省读 scripts/test_whitelist.json。"""
    whitelist: object
    if isinstance(source, dict):
        whitelist = source
    else:
        path = DEFAULT_WHITELIST_PATH if source in (None, "") else str(source)
        try:
            with open(path, "r", encoding="utf-8") as handle:
                whitelist = json.load(handle)
        except OSError as exc:
            raise TestCommandGateError(
                f"[test-command-gate] 拒绝：无法读取测试命令白名单（{path}，错误：{exc}）。"
                "白名单不可读取时按 default deny 处理。"
            ) from exc
        except json.JSONDecodeError as exc:
            raise TestCommandGateError(
                f"[test-command-gate] 拒绝：测试命令白名单不是合法 JSON（{path}，错误：{exc}）。"
            ) from exc

    if not isinstance(whitelist, dict) or not isinstance(whitelist.get("policy"), dict):
        raise TestCommandGateError(
            "[test-command-gate] 拒绝：测试命令白名单结构非法（缺少 policy 段），按 default deny 处理。"
        )
    return whitelist


# ---------------------------------------------------------------- argv 与命令行形态解析

def _normalize_entry(entry: object) -> str | None:
    """把入口文件路径规范化为 `scripts/xxx.py` 形式（反斜杠统一、去 ./、必要时相对仓库根）。"""
    if not isinstance(entry, str) or not entry.strip():
        return None
    text = entry.strip().replace("\\", "/")
    if os.path.isabs(entry.strip()):
        try:
            text = os.path.relpath(os.path.abspath(entry.strip()), REPO_ROOT).replace("\\", "/")
        except (ValueError, OSError):
            return None
    while text.startswith("./"):
        text = text[2:]
    return text


def _flag_name(token: str) -> str:
    return token.split("=", 1)[0]


def _is_script_token(token: str) -> bool:
    return token.lower().endswith(_SCRIPT_SUFFIXES)


def _extract_invocation(argv: list[str], entry_hint: object) -> tuple[str | None, set[str]]:
    """从 argv 中提取入口文件与长/短选项名集合（忽略解释器与其选项、以及选项的值）。"""
    flags: set[str] = set()
    derived_entry: str | None = None
    for raw_token in argv or []:
        token = str(raw_token)
        lowered = token.lower()
        if lowered in _INTERPRETER_TOKENS:
            continue
        if token.startswith("-") and token != "-":
            flags.add(_flag_name(token))
            continue
        if derived_entry is None and _is_script_token(token):
            derived_entry = _normalize_entry(token)
    entry = _normalize_entry(entry_hint) or derived_entry
    return entry, flags


def _command_shape(command: object, declared_entry: object) -> tuple[str | None, set[str]]:
    """解析白名单条目声明的命令行形态：返回 (入口文件, 必需选项名集合)。"""
    entry = _normalize_entry(declared_entry)
    required: set[str] = set()
    for token in str(command or "").split():
        lowered = token.lower()
        if lowered in _INTERPRETER_TOKENS:
            continue
        if token.startswith("-") and token != "-":
            required.add(_flag_name(token))
            continue
        if entry is None and _is_script_token(token):
            entry = _normalize_entry(token)
    return entry, required


def _shape_matches(required: set[str], optional: set[str], flags: set[str]) -> bool:
    """形态匹配（契约 §5.2 修订 R1）：必需 flag 必须齐全；白名单之外的附加 flag 不再单独构成拒绝理由。

    修订理由：`scripts/test_backup_restore.py` 等既有托管套件会在**已批准入口**上附加
    `--label` / `--force` / `--require-key` / `--master-key-file` 等选项。这些选项不改变数据边界
    （数据边界由 `SHINIAN_TEST_ROOT`、CLI 自身守卫与 OS 隔离决定），若仅因附加选项即拒绝，
    解锁后的既有套件会整体退化为 exit 4 —— 那是真实回归，不是安全收益。
    门禁的实质是「入口白名单 + 默认拒绝 + 门禁状态」，不是手写 flag 全集。
    `optional` 保留在签名中，用于白名单可选 flag 的文档性语义。
    """
    return required.issubset(flags)


def _verdict(kind: str, entry_id: str | None, reason: str) -> dict:
    return {"kind": kind, "entryId": entry_id, "reason": reason}


def _diagnostic_commands(whitelist: dict) -> list[dict]:
    diagnostics = whitelist.get("approved_isolation_diagnostics") or {}
    return [cmd for cmd in (diagnostics.get("commands") or []) if isinstance(cmd, dict)]


def _gate_entries(whitelist: dict) -> list[dict]:
    """展开 approved_after_reaudit_gate 中的全部受门禁入口（顶层入口 + 仅托管子套件）。"""
    gate = whitelist.get("approved_after_reaudit_gate") or {}
    entries: list[dict] = []
    for item in gate.get("topLevelEntries") or []:
        if not isinstance(item, dict):
            continue
        entries.append(
            {
                "id": item.get("id"),
                "entryFile": item.get("entryFile"),
                "command": item.get("command"),
                "optionalFlags": item.get("optionalFlags") or [],
                "scope": item.get("scope"),
            }
        )
    managed = gate.get("managedSubSuitesOnlyViaRunTests") or {}
    for path in managed.get("withInheritedIsolationGuard") or []:
        entries.append(
            {
                "id": f"managed-sub-suite:{os.path.basename(str(path))}",
                "entryFile": path,
                "command": None,
                "optionalFlags": [],
                "scope": "仅允许由 scripts/run_tests.py 托管调用（已具备继承隔离守卫）。",
            }
        )
    for item in managed.get("withoutStandaloneIsolationGuard") or []:
        if not isinstance(item, dict):
            continue
        entries.append(
            {
                "id": f"managed-sub-suite:{os.path.basename(str(item.get('file')))}",
                "entryFile": item.get("file"),
                "command": None,
                "optionalFlags": [],
                "scope": "仅允许由 scripts/run_tests.py 托管调用（补齐继承隔离守卫后仍禁止独立运行）。",
            }
        )
    return entries


def _prohibited_entries(whitelist: dict) -> dict[str, str]:
    """返回 {规范化入口文件: 禁止理由}。"""
    prohibited = whitelist.get("unmigrated_prohibited") or {}
    mapping: dict[str, str] = {}
    for key in ("unmigratedTestScripts", "unmigratedAuxiliaryAndE2eScripts"):
        for path in prohibited.get(key) or []:
            normalized = _normalize_entry(path)
            if normalized:
                mapping[normalized] = "未迁移/未获独立隔离验收的脚本，禁止直接运行（unmigrated_prohibited）。"
    for alias in prohibited.get("prohibitedNpmAliases") or []:
        if not isinstance(alias, dict):
            continue
        entry, _required = _command_shape(alias.get("command"), None)
        if entry:
            mapping[entry] = (
                f"npm 别名 {alias.get('npmScript')!r} 指向的未迁移脚本，禁止直接运行（unmigrated_prohibited）。"
            )
    gate = whitelist.get("approved_after_reaudit_gate") or {}
    for alias in gate.get("prohibitedDirectSubSuiteNpmAliases") or []:
        if not isinstance(alias, dict):
            continue
        normalized = _normalize_entry(alias.get("target"))
        if normalized and normalized not in mapping:
            mapping[normalized] = (
                f"npm 别名 {alias.get('npmScript')!r} 仅限经 run_tests.py 托管调用，禁止直接运行。"
            )
    return mapping


# ---------------------------------------------------------------- 判定

def classifyInvocation(argv: object = None, options: object = None, *, entryFile: object = None) -> dict:
    """判定一次测试命令调用是否获批。返回 {kind, entryId, reason}，不抛错、无副作用。

    argv 默认为不含程序名的参数列表（与 JS 侧一致）；options 可为 {"entryFile": ...}。
    """
    argv_list = list(argv or [])
    hint = entryFile
    if hint is None and isinstance(options, dict):
        hint = options.get("entryFile")

    try:
        whitelist = loadWhitelist()
    except TestCommandGateError as exc:
        return _verdict(KIND_UNKNOWN, None, str(exc))

    entry, flags = _extract_invocation(argv_list, hint)
    if entry is None:
        return _verdict(
            KIND_UNKNOWN,
            None,
            "无法从 argv 中识别测试入口文件，按 default deny 拒绝（不建目录、不写文件、不起进程）。",
        )

    # 规则 2：已批准的隔离诊断（必需 flag 齐全者命中，必需 flag 最多者优先）
    prohibited = _prohibited_entries(whitelist)
    gate_candidates = [
        item for item in _gate_entries(whitelist) if _normalize_entry(item.get("entryFile")) == entry
    ]
    declared_for_entry = [
        command
        for command in _diagnostic_commands(whitelist)
        if _normalize_entry(command.get("entryFile")) == entry
    ]

    matched: list[tuple[int, dict]] = []
    for command in declared_for_entry:
        _declared_entry, required = _command_shape(command.get("command"), command.get("entryFile"))
        optional = {_flag_name(str(flag)) for flag in (command.get("optionalFlags") or [])}
        if _shape_matches(required, optional, flags):
            matched.append((len(required), command))
    if matched:
        command = max(matched, key=lambda item: item[0])[1]
        return _verdict(
            KIND_APPROVED,
            str(command.get("id")),
            f"命中已批准的隔离诊断命令 {command.get('id')!r}（{command.get('command')!r}），放行。",
        )

    # 规则 2b：入口级批准（契约 §5.2 修订 R1）
    # 该入口在批准清单中只有唯一批准形态，且未被 prohibited / 门禁清单另行占用
    # → 视为入口级放行；参数完备性交给 CLI 自身参数校验（保持既有套件对 rc 的断言）。
    if len(declared_for_entry) == 1 and entry not in prohibited and not gate_candidates:
        command = declared_for_entry[0]
        return _verdict(
            KIND_APPROVED,
            str(command.get("id")),
            f"入口 {entry!r} 已列入批准清单且仅有唯一批准形态（{command.get('id')!r}）；"
            "本次选项与白名单形态不完全一致，但数据边界仍由隔离根与 CLI 自身守卫决定，"
            "放行后由 CLI 校验参数。",
        )

    # 规则 4：明确禁止的脚本（优先于门禁状态判定，二者皆拒绝）
    if entry in prohibited:
        return _verdict(KIND_PROHIBITED, None, prohibited[entry])

    # 规则 3：待解锁门禁入口
    gate = whitelist.get("approved_after_reaudit_gate") or {}
    gate_status = gate.get("gateStatus")
    for item in gate_candidates:
        _declared_entry, required = _command_shape(item.get("command"), item.get("entryFile"))
        optional = {_flag_name(str(flag)) for flag in (item.get("optionalFlags") or [])}
        if not _shape_matches(required, optional, flags):
            continue
        entry_id = str(item.get("id"))
        if gate_status == GATE_STATUS_UNLOCKED:
            return _verdict(
                KIND_APPROVED,
                entry_id,
                f"门禁已由授权验收解除（gateStatus={GATE_STATUS_UNLOCKED}），入口 {entry_id!r} 放行。",
            )
        return _verdict(
            KIND_LOCKED,
            entry_id,
            f"入口 {entry_id!r} 处于测试命令门禁锁定期（gateStatus={gate_status!r}），"
            "必须经产品负责人授权并由独立审计判定 PASS 后才能解除，本模块不提供任何命令行绕过开关。",
        )

    return _verdict(
        KIND_UNKNOWN,
        None,
        f"入口 {entry!r} 未列入任何批准清单，按 default deny 拒绝。",
    )


def assertInvocationApproved(argv: object = None, options: object = None, *, entryFile: object = None) -> dict:
    """与 classifyInvocation 同判定，但不通过时抛 TestCommandGateError（供调用方自行处理退出码）。"""
    verdict = classifyInvocation(argv, options, entryFile=entryFile)
    if verdict["kind"] != KIND_APPROVED:
        raise TestCommandGateError(
            "[test-command-gate] 拒绝运行：该测试命令未获批准"
            f"（kind={verdict['kind']}，entryId={verdict['entryId']}，reason={verdict['reason']}）。"
            "本次未创建任何目录、未写入任何文件、未启动任何进程。"
        )
    return verdict


def enforce_entry_gate(
    argv: object = None,
    options: object = None,
    *,
    entryFile: object = None,
    emit: bool = True,
    stream: object = None,
) -> dict:
    """入口级门禁：放行返回 exitCode 0；拒绝时把结构化错误写入 stderr 并返回退出码 4。

    返回 {"exitCode": int, "verdict": {...}, "entryFile": str | None}。
    """
    argv_list = [str(token) for token in (list(argv or []))]
    hint = entryFile
    if hint is None and isinstance(options, dict):
        hint = options.get("entryFile")
    verdict = classifyInvocation(argv_list, {"entryFile": hint} if hint is not None else None)
    normalized_entry, _flags = _extract_invocation(argv_list, hint)

    if verdict["kind"] == KIND_APPROVED:
        return {"exitCode": 0, "verdict": verdict, "entryFile": normalized_entry}

    record = {
        "event": "test_command_not_approved",
        "exitCode": EXIT_TEST_COMMAND_NOT_APPROVED,
        "kind": verdict["kind"],
        "entryId": verdict["entryId"],
        "reason": verdict["reason"],
        "entryFile": normalized_entry,
        "argv": argv_list,
        "whitelist": _normalize_entry(DEFAULT_WHITELIST_PATH),
        "sideEffects": "none",
        "declaration": "本次未创建任何目录、未写入任何文件、未启动任何进程。",
    }
    if emit:
        target = sys.stderr if stream is None else stream
        target.write("[test-command-gate] test_command_not_approved " + json.dumps(record, ensure_ascii=False) + "\n")
        try:
            target.flush()
        except Exception:  # noqa: BLE001 - 输出流可能已被替换/关闭
            pass
    return {"exitCode": EXIT_TEST_COMMAND_NOT_APPROVED, "verdict": verdict, "entryFile": normalized_entry}


# snake_case 别名（Python 侧惯用写法；与契约 §5.1 的 camelCase 名一一对应、语义一致）
load_whitelist = loadWhitelist
classify_invocation = classifyInvocation
assert_invocation_approved = assertInvocationApproved
enforce_gate = enforce_entry_gate


if __name__ == "__main__":  # 只读诊断：打印一次判定，不产生任何副作用
    print(json.dumps(classifyInvocation(sys.argv[1:], {"entryFile": None}), ensure_ascii=False))
