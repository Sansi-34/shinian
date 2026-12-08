"""拾念 SHINIAN · Python 统一测试环境隔离契约与可信启动器底座（TASK-INFRA-001）

与 src/db/dataPaths.ts、scripts/lib/testIsolation.mjs 保持一致的路径契约：
  1. 规范化一次 → 严格校验一次 → 所有消费者复用同一组已验证的确定绝对路径；
  2. 拒绝前后空白、路径段前后空白、控制字符、SQLite 伪路径、Windows 驱动器相对路径与设备前缀；
  3. 逐级遍历完整祖先链（直到盘符/文件系统根），拒绝路径自身或任意祖先中的 symlink/junction，
     并核实 realpath(strict=True) 与规范绝对路径一致，禁止 realpath 失败时回退字面路径；
  4. 每次顶层测试运行仅由可信启动器在已验证系统临时目录内创建全新独占目录，
     不支持外部 base_dir 覆写，默认拒绝外部环境变量 SHINIAN_TEST_ROOT 覆盖；
  5. 子进程基于最小 OS 白名单构建纯净环境（测试服务/套件、灾备 CLI、辅助桩服务、系统清理命令各自显式传 env），
     绝不无条件继承宿主的生产数据库、模型密钥、代理或私有配置；
  6. 服务启动前检查目标端口未占用（默认由系统分配空闲端口），启动后基于 /__test/instance 校验全部服务身份条件
     （子进程存活、HTTP 200 JSON、service/instanceId、testRootSha256、进程树 PID 归属、绑定端口一致），
     禁止根据 HTTP 401 判就绪、禁止按端口查杀未知 PID；
  7. 测试结束后的清理严格限制在本次亲手创建的独占目录与自有进程树内。
  8. （SHINIAN-INFRA-002-CI §2）临时基目录只能取自平台批准锚点集合，且校验必须早于任何临时文件探针；
     绝不调用 tempfile.gettempdir()（Python 3.12 会创建/写入/删除探测文件），只用
     tempfile.mkdtemp(prefix=..., dir=<已验证绝对路径>)。
  9. （§3/§7）子进程的 TEMP/TMP/TMPDIR 一律收敛到 <root>/tmp；继承环境中的生产密钥/凭据键
     必须被剥离，并由 assert_no_inherited_production_env() 产出可执行证据 env_isolation_report。

本模块导入时严格零副作用：不建目录、不改环境变量、不删文件、不写日志。
"""
from __future__ import annotations

import ctypes
import dataclasses
import hashlib
import json
import os
import re
import secrets
import shutil
import socket
import stat
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from collections import deque
from typing import Mapping

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

DATA_PATH_ENV_KEYS = (
    "SHINIAN_TEST_ROOT",
    "SHINIAN_CONTROL_DB",
    "SHINIAN_TENANT_DB",
    "DATABASE_URL",
    "SHINIAN_RESOURCE_DIR",
    "SHINIAN_MASTER_KEY_FILE",
    "SHINIAN_BACKUP_DIR",
)

EXTRA_TEST_PATH_KEYS = (
    "SHINIAN_RESTORE_DIR",
    "SHINIAN_TEST_LOG_DIR",
    "SHINIAN_TEST_LOG",
    "SHINIAN_TEST_DB",
)

ALL_ISOLATION_ENV_KEYS = DATA_PATH_ENV_KEYS + EXTRA_TEST_PATH_KEYS

# 最小 OS 运行环境白名单（不含任何 SHINIAN_* / DATABASE_URL / 模型 API Key / 代理配置）
_WINDOWS_OS_WHITELIST = (
    "SYSTEMROOT",
    "COMSPEC",
    "WINDIR",
    "PATH",
    "PATHEXT",
    "TEMP",
    "TMP",
    "LOCALAPPDATA",
    "APPDATA",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "OS",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "COMPUTERNAME",
    "USERNAME",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "COMMONPROGRAMFILES",
    "SYSTEMDRIVE",
    "PSMODULEPATH",
)

_POSIX_OS_WHITELIST = (
    "PATH",
    "HOME",
    "TMPDIR",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "SHELL",
)

_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]")
_WIN_DRIVE_REL_RE = re.compile(r"^[A-Za-z]:(?![\\/])")
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class TestIsolationError(RuntimeError):
    """测试环境路径、端口或启动隔离校验失败（fail-closed，零副作用拒绝）。"""


@dataclasses.dataclass(frozen=True)
class TrustedTestContext:
    """经过校验的本次测试隔离路径集合（全为确定绝对路径）。"""

    root: str
    control_db: str
    tenant_db: str
    master_key: str
    resource_dir: str
    backup_dir: str
    restore_dir: str
    log_dir: str
    server_log: str
    owned_by_launcher: bool = False
    # 子进程 TEMP/TMP/TMPDIR 收敛目录（= <root>/tmp）；放在末尾并给默认值，兼容既有位置参数构造
    tmp_dir: str | None = None


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def generate_instance_id() -> str:
    """生成本次测试服务/桩服务的独占随机实例 ID（48 位 hex，>=16 字符）。"""
    return secrets.token_hex(24)


def strip_win_long_prefix(target: str) -> str:
    if os.name == "nt" and target.startswith("\\\\?\\") and not target.startswith("\\\\?\\UNC\\"):
        return target[4:]
    return target


def normalize_for_compare(target: str) -> str:
    resolved = strip_win_long_prefix(os.path.abspath(target))
    drive, tail = os.path.splitdrive(resolved)
    root = drive + os.sep if os.name == "nt" else os.sep
    trimmed = resolved if resolved == root or tail in ("", os.sep, "/") else resolved.rstrip("\\/")
    return trimmed.lower() if os.name == "nt" else trimmed


def is_inside_path(parent: str, child: str) -> bool:
    p = normalize_for_compare(parent)
    c = normalize_for_compare(child)
    if c == p:
        return True
    try:
        rel = os.path.relpath(c, p)
    except ValueError:
        # Windows 跨盘符
        return False
    return rel not in ("", "..") and not rel.startswith(".." + os.sep) and not os.path.isabs(rel)


def is_symlink_or_junction(path: str) -> bool:
    """识别 POSIX symlink、Windows symlink 及 Windows 目录联接（junction / reparse point）。"""
    if os.path.islink(path):
        return True
    isjunction = getattr(os.path, "isjunction", None)
    if callable(isjunction):
        try:
            if isjunction(path):
                return True
        except OSError:
            pass
    try:
        st = os.lstat(path)
        if stat.S_ISLNK(st.st_mode):
            return True
        reparse_tag = getattr(st, "st_reparse_tag", 0)
        if reparse_tag:
            return True
    except OSError:
        pass
    return False


def _realpath_strict(path: str) -> str:
    real = strip_win_long_prefix(os.path.realpath(path, strict=True))
    # 二次 stat 确认：部分 Windows 环境下对悬空 junction 的 realpath 需配合 os.stat 确认目标可达
    os.stat(real)
    return real


def _resolve_anchor_best_effort(target: str) -> str:
    absolute = os.path.abspath(target)
    current = absolute
    tail: list[str] = []
    while True:
        try:
            real = strip_win_long_prefix(os.path.realpath(current, strict=True))
            return os.path.normpath(os.path.join(real, *tail)) if tail else real
        except OSError:
            parent = os.path.dirname(current)
            if parent == current:
                return absolute
            tail.insert(0, os.path.basename(current))
            current = parent


def forbidden_repo_roots(repo_root: str = REPO_ROOT) -> tuple[tuple[str, str], ...]:
    return (
        ("仓库正式数据库目录 db/", _resolve_anchor_best_effort(os.path.join(repo_root, "db"))),
        ("仓库正式备份目录 backups/", _resolve_anchor_best_effort(os.path.join(repo_root, "backups"))),
    )


def assert_unambiguous_raw_path(label: str, raw: object) -> str:
    if not isinstance(raw, str) or len(raw) == 0:
        raise TestIsolationError(f"[test-isolation] 拒绝：{label} 缺失或为空。")
    if _CONTROL_CHAR_RE.search(raw):
        raise TestIsolationError(f"[test-isolation] 拒绝：{label} 包含非法控制字符。")
    if raw != raw.strip():
        raise TestIsolationError(
            f"[test-isolation] 拒绝：{label} 包含前后空白（{raw!r}），存在路径解析歧义。"
        )
    lower = raw.lower()
    if lower == ":memory:" or lower.startswith("file:"):
        raise TestIsolationError(f"[test-isolation] 拒绝：{label} 不允许使用 SQLite 特殊伪路径（{raw!r}）。")
    if os.name == "nt":
        if _WIN_DRIVE_REL_RE.match(raw):
            raise TestIsolationError(f"[test-isolation] 拒绝：{label} 包含歧义的驱动器相对路径（{raw!r}）。")
        if raw.startswith("\\\\.\\") or raw.startswith("\\\\?\\"):
            raise TestIsolationError(f"[test-isolation] 拒绝：{label} 不允许使用 Windows 设备前缀路径（{raw!r}）。")
    for seg in re.split(r"[\\/]", raw):
        if seg and seg != seg.strip():
            raise TestIsolationError(
                f"[test-isolation] 拒绝：{label} 的路径段包含前后空白（{raw!r}），存在路径解析歧义。"
            )
    return raw


def assert_no_link_in_ancestor_chain(label: str, target_path: object) -> str:
    """逐级向上遍历直到盘符/文件系统根，确认路径自身及所有祖先均无 symlink/junction，且 realpath 一致。"""
    checked = assert_unambiguous_raw_path(label, target_path)
    raw_segments = [seg for seg in re.split(r"[\\/]", checked) if seg]
    if ".." in raw_segments:
        raise TestIsolationError(
            f"[test-isolation] 拒绝：{label} 不允许包含父目录穿越段 '..'（{checked!r}）。"
        )

    absolute = strip_win_long_prefix(os.path.abspath(checked))
    current = absolute
    visited: set[str] = set()
    while True:
        norm_cur = normalize_for_compare(current)
        if norm_cur in visited:
            break
        visited.add(norm_cur)

        try:
            os.lstat(current)
        except OSError as exc:
            raise TestIsolationError(
                f"[test-isolation] 拒绝：{label} 路径或祖先不存在/不可访问（{current}，完整路径 {absolute}，错误：{exc}）。"
            ) from exc

        if is_symlink_or_junction(current):
            raise TestIsolationError(
                f"[test-isolation] 拒绝：{label} 自身或祖先包含符号链接/目录联接（命中层级：{current}，完整路径：{absolute}）。"
            )

        parent = os.path.dirname(current)
        if parent == current:
            break
        current = parent

    try:
        real = _realpath_strict(absolute)
    except OSError as exc:
        raise TestIsolationError(
            f"[test-isolation] 拒绝：{label} 无法解析 realpath（{absolute}，错误：{exc}）。"
        ) from exc

    if normalize_for_compare(real) != normalize_for_compare(absolute):
        raise TestIsolationError(
            f"[test-isolation] 拒绝：{label} 解析后的真实路径（{real}）与规范绝对路径（{absolute}）不一致，"
            "可能包含符号链接、目录联接或路径别名重定向。"
        )
    return real


def resolve_canonical_path_strict(label: str, raw_path: object) -> str:
    """用 lstat + 严格 realpath 解析已存在或尚不存在路径的实际位置；失败时拒绝，绝不回退字面路径。"""
    checked = assert_unambiguous_raw_path(label, raw_path)
    absolute = os.path.abspath(checked)
    current = absolute
    tail: list[str] = []

    while True:
        try:
            os.lstat(current)
        except FileNotFoundError:
            parent = os.path.dirname(current)
            if parent == current:
                raise TestIsolationError(
                    f"[test-isolation] 拒绝：{label} 无法确定实际位置（根目录或盘符不存在：{absolute}）。"
                )
            tail.insert(0, os.path.basename(current))
            current = parent
            continue
        except OSError as exc:
            raise TestIsolationError(
                f"[test-isolation] 拒绝：{label} 无法检查路径状态（{current}，错误：{exc}）。"
            ) from exc

        try:
            real_base = _realpath_strict(current)
        except OSError as exc:
            raise TestIsolationError(
                f"[test-isolation] 拒绝：{label} 无法解析 realpath（可能为悬空符号链接、悬空目录联接、循环链接或无权限：{current}，错误：{exc}）。"
            ) from exc

        if tail:
            if not os.path.isdir(real_base):
                raise TestIsolationError(
                    f"[test-isolation] 拒绝：{label} 的已存在祖先不是目录（{real_base}）。"
                )
            canonical = os.path.normpath(os.path.join(real_base, *tail))
        else:
            canonical = os.path.normpath(real_base)

        return strip_win_long_prefix(os.path.abspath(canonical))


def validate_test_root_strict(
    label: str,
    raw_root: object,
    repo_root: str = REPO_ROOT,
) -> str:
    checked = assert_unambiguous_raw_path(label, raw_root)
    real_root = assert_no_link_in_ancestor_chain(label, checked)

    try:
        st = os.lstat(real_root)
    except OSError as exc:
        raise TestIsolationError(
            f"[test-isolation] 拒绝：{label} 不存在或不可访问（{real_root}，错误：{exc}）。"
        ) from exc
    if not stat.S_ISDIR(st.st_mode):
        raise TestIsolationError(f"[test-isolation] 拒绝：{label} 必须是已存在的目录（{real_root}）。")

    if os.path.dirname(real_root) == real_root:
        raise TestIsolationError(f"[test-isolation] 拒绝：{label} 不能是文件系统根目录（{real_root}）。")

    repo_real = _resolve_anchor_best_effort(repo_root)
    if normalize_for_compare(real_root) == normalize_for_compare(repo_real):
        raise TestIsolationError(f"[test-isolation] 拒绝：{label} 不能指向仓库根目录（{real_root}）。")

    for name, forbidden in forbidden_repo_roots(repo_root):
        if is_inside_path(forbidden, real_root):
            raise TestIsolationError(f"[test-isolation] 拒绝：{label} 指向{name}（{real_root}）。")

    return real_root


def validate_test_path_strict(
    label: str,
    raw_value: object,
    test_root: str,
    repo_root: str = REPO_ROOT,
    kind: str = "any",
) -> str:
    canonical = resolve_canonical_path_strict(label, raw_value)
    if not is_inside_path(test_root, canonical):
        raise TestIsolationError(
            f"[test-isolation] 拒绝：{label} 越界，解析后的实际位置 {canonical} 不在测试临时根 {test_root} 内。"
        )
    for name, forbidden in forbidden_repo_roots(repo_root):
        if is_inside_path(forbidden, canonical):
            raise TestIsolationError(
                f"[test-isolation] 拒绝：{label} 指向{name}（{canonical}）。"
            )
    if kind == "file":
        if isinstance(raw_value, str) and raw_value.endswith(("/", "\\")):
            raise TestIsolationError(
                f"[test-isolation] 拒绝：{label} 期望文件路径，但以路径分隔符结尾（{raw_value!r}）。"
            )
        if normalize_for_compare(canonical) == normalize_for_compare(test_root):
            raise TestIsolationError(
                f"[test-isolation] 拒绝：{label} 不能直接等于测试临时根目录本身（{canonical}）。"
            )
        if os.path.exists(canonical) and os.path.isdir(canonical):
            raise TestIsolationError(
                f"[test-isolation] 拒绝：{label} 期望文件路径，但实际指向目录（{canonical}）。"
            )
    elif kind == "dir":
        if os.path.exists(canonical) and not os.path.isdir(canonical):
            raise TestIsolationError(
                f"[test-isolation] 拒绝：{label} 期望目录路径，但实际指向非目录文件（{canonical}）。"
            )
    return canonical


# ---------------------------------------------------------------- 批准临时根锚点与临时基目录解析
#
# SHINIAN-INFRA-002-CI 契约 §2：
#   1. 锚点集合由代码常量给出，绝不来自 TEMP / TMP / TMPDIR；
#   2. 候选临时基目录的逐项校验必须**早于任何临时文件探针**（禁止调用 tempfile.gettempdir()，
#      因为 Python 3.12 的该调用会创建 → 写入 → 删除探测文件，构成根外副作用）；
#   3. 任一候选不满足 → 立即 fail closed，且错误信息给出被拒变量名与值、拒绝原因、批准锚点列表，
#      以及"本次未创建任何目录、未写入任何文件"的声明。

# POSIX 批准锚点（仅纳入实际存在的目录）
APPROVED_TEMP_ANCHORS_POSIX = ("/tmp", "/var/tmp")

# 候选临时基目录环境变量（按平台顺序；仅这些变量的**值**参与候选，锚点不来自它们）
TEMP_BASE_CANDIDATE_VARS_WINDOWS = ("TEMP", "TMP")
TEMP_BASE_CANDIDATE_VARS_POSIX = ("TMPDIR", "TEMP", "TMP")

# 锚点派生只允许使用 OS 身份变量（绝不使用 TEMP/TMP/TMPDIR）
TEMP_BASE_ANCHOR_IDENTITY_VARS = ("SYSTEMDRIVE", "USERPROFILE", "LOCALAPPDATA")

# Windows 锚点：%SystemDrive%\Windows\Temp、%USERPROFILE%\AppData\Local\Temp、%LOCALAPPDATA%\Temp
_WINDOWS_ANCHOR_SEGMENTS = (
    (("SYSTEMDRIVE",), ("Windows", "Temp")),
    (("USERPROFILE",), ("AppData", "Local", "Temp")),
    (("LOCALAPPDATA",), ("Temp",)),
)

_LAST_TEMP_BASE_DECISION: dict | None = None


def temp_base_candidate_vars() -> tuple[str, ...]:
    """返回当前平台参与候选判定的临时基目录环境变量名（按优先级顺序）。"""
    return TEMP_BASE_CANDIDATE_VARS_WINDOWS if os.name == "nt" else TEMP_BASE_CANDIDATE_VARS_POSIX


def approved_temp_anchor_paths() -> tuple[str, ...]:
    """返回当前平台批准的系统临时根锚点（绝对、已 best-effort 解析、去重保序）。

    锚点仅从 OS 身份变量（SYSTEMDRIVE / USERPROFILE / LOCALAPPDATA）与平台常量派生，
    **绝不读取** TEMP / TMP / TMPDIR，因此外部注入的临时变量无法扩大锚点集合。
    """
    raw_candidates: list[str] = []
    if os.name == "nt":
        for identity_vars, tail_segments in _WINDOWS_ANCHOR_SEGMENTS:
            raw_identity = ""
            for name in identity_vars:
                value = os.environ.get(name) or os.environ.get(name.title()) or ""
                if value.strip():
                    raw_identity = value.strip()
                    break
            if not raw_identity:
                continue
            drive_root = raw_identity
            if identity_vars == ("SYSTEMDRIVE",) and not drive_root.endswith(("\\", "/")):
                drive_root = drive_root + os.sep
            raw_candidates.append(os.path.join(drive_root, *tail_segments))
    else:
        for anchor in APPROVED_TEMP_ANCHORS_POSIX:
            if os.path.isdir(anchor):
                raw_candidates.append(anchor)

    anchors: list[str] = []
    seen: set[str] = set()
    for raw in raw_candidates:
        try:
            checked = assert_unambiguous_raw_path("批准临时锚点", raw)
        except TestIsolationError:
            continue
        resolved = _resolve_anchor_best_effort(checked)
        normalized = normalize_for_compare(resolved)
        if normalized in seen:
            continue
        seen.add(normalized)
        anchors.append(resolved)
    return tuple(anchors)


def _check_temp_base_candidate(
    var_name: str,
    raw_value: object,
    anchors: tuple[str, ...],
    repo_root: str,
) -> tuple[str | None, str | None]:
    """校验单个候选临时基目录；返回 (已解析绝对路径, 拒绝原因)。纯只读，无任何磁盘副作用。"""
    try:
        resolved = validate_test_root_strict(f"{var_name} 临时基目录", raw_value, repo_root=repo_root)
    except TestIsolationError as exc:
        return None, str(exc)
    if not anchors:
        return None, "当前平台没有可用的批准临时锚点集合（无法判定候选是否在锚点内）"
    if not any(is_inside_path(anchor, resolved) for anchor in anchors):
        return None, (
            f"解析后的实际目录 {resolved} 不在当前平台批准临时锚点内"
            f"（批准锚点：{'；'.join(anchors)}）"
        )
    return resolved, None


def evaluate_temp_base_candidates(
    source_env: Mapping[str, str] | None = None,
    repo_root: str = REPO_ROOT,
) -> dict:
    """收集并逐项校验候选临时基目录，返回可复跑的判定明细（纯只读，绝不创建目录/写文件）。"""
    env = os.environ if source_env is None else source_env
    anchors = approved_temp_anchor_paths()
    candidates: list[dict] = []
    resolved_values: list[tuple[str, str]] = []
    first_failure: dict | None = None

    for var_name in temp_base_candidate_vars():
        raw_value = env.get(var_name)
        if raw_value is None or raw_value == "":
            candidates.append(
                {
                    "name": var_name,
                    "rawValue": raw_value,
                    "accepted": False,
                    "reason": "未设置（跳过，不参与锚点判定）",
                    "resolved": None,
                }
            )
            continue
        resolved, reason = _check_temp_base_candidate(var_name, raw_value, anchors, repo_root)
        candidates.append(
            {
                "name": var_name,
                "rawValue": raw_value,
                "accepted": resolved is not None,
                "reason": reason if resolved is None else f"通过：解析为 {resolved}",
                "resolved": resolved,
            }
        )
        if resolved is None:
            if first_failure is None:
                first_failure = candidates[-1]
        else:
            resolved_values.append((var_name, resolved))

    decision: dict = {
        "platform": "windows" if os.name == "nt" else "posix",
        "candidateVars": list(temp_base_candidate_vars()),
        "approvedAnchors": list(anchors),
        "candidates": candidates,
        "base": resolved_values[0][1] if resolved_values else None,
        "accepted": first_failure is None,
        "rejectedCandidate": first_failure,
        "fallbackUsed": False,
        "declaration": "本次未创建任何目录、未写入任何文件。",
    }

    if not resolved_values and first_failure is None:
        # 规则 1：全部候选为空时回退到与平台对应的首个可用锚点
        for anchor in anchors:
            if os.path.isdir(anchor):
                decision["base"] = anchor
                decision["fallbackUsed"] = True
                break
        if decision["base"] is None:
            decision["accepted"] = False
            decision["rejectedCandidate"] = {
                "name": "（全部候选为空）",
                "rawValue": None,
                "accepted": False,
                "reason": f"全部候选为空且没有可用的批准临时锚点（批准锚点：{'；'.join(anchors) or '无'}）",
                "resolved": None,
            }
    elif first_failure is not None:
        decision["accepted"] = False

    return decision


def resolve_approved_temp_base(
    source_env: Mapping[str, str] | None = None,
    repo_root: str = REPO_ROOT,
) -> str:
    """选取并校验本次可用的临时基目录，返回已验证绝对路径；不通过则 fail closed 抛错。

    该函数是**纯校验函数**：不创建目录、不写文件、不调用 tempfile.gettempdir()。
    只有它返回的路径才允许作为 tempfile.mkdtemp(dir=...) 的 dir 参数。
    """
    global _LAST_TEMP_BASE_DECISION
    decision = evaluate_temp_base_candidates(source_env, repo_root)
    _LAST_TEMP_BASE_DECISION = decision
    if not decision["accepted"] or not decision["base"]:
        rejected = decision.get("rejectedCandidate") or {}
        lines = [
            "[test-isolation] 拒绝启动：临时基目录候选未通过批准锚点校验（fail closed）。",
            f"  - 被拒绝的变量：{rejected.get('name')}",
            f"  - 变量原值：{rejected.get('rawValue')!r}",
            f"  - 拒绝原因：{rejected.get('reason')}",
            f"  - 当前平台批准锚点：{'；'.join(decision.get('approvedAnchors') or []) or '（无可用锚点）'}",
            "  - 本次未创建任何目录、未写入任何文件。",
        ]
        raise TestIsolationError("\n".join(lines))
    return str(decision["base"])


def last_temp_base_decision() -> dict | None:
    """返回最近一次 resolve_approved_temp_base() 的判定明细（供 --preflight-only 证据输出）。"""
    return _LAST_TEMP_BASE_DECISION


# ---------------------------------------------------------------- 端口分配与探测

def allocate_free_port(host: str = "127.0.0.1") -> int:
    """由操作系统分配一个当前未被占用的本机空闲 TCP 端口。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind((host, 0))
        return int(sock.getsockname()[1])


def is_port_in_use(host: str, port: int) -> bool:
    """只读探测目标本机端口是否已被监听或占用，绝不干扰或终止任何未知进程。"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.settimeout(0.35)
        if probe.connect_ex((host, port)) == 0:
            return True
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as binder:
        try:
            binder.bind((host, port))
            return False
        except OSError:
            return True


def resolve_requested_port(
    env_var: str | None = None,
    *,
    host: str = "127.0.0.1",
    source_env: Mapping[str, str] | None = None,
    forbidden_ports: set[int] | None = None,
) -> int:
    """分配测试服务端口：未显式指定时自动由系统分配空闲端口；显式指定且已被占用时立即安全失败。"""
    env = os.environ if source_env is None else source_env
    forbidden = forbidden_ports or set()
    raw = env.get(env_var) if env_var else None
    if raw is not None and raw != "":
        if not raw.isdigit():
            raise TestIsolationError(f"[test-isolation] 拒绝启动：非法的 {env_var}={raw!r}。")
        port = int(raw)
        if port < 1024 or port > 65535:
            raise TestIsolationError(
                f"[test-isolation] 拒绝启动：{env_var} 超出允许范围（1024-65535）：{port}。"
            )
        if port in forbidden:
            raise TestIsolationError(
                f"[test-isolation] 拒绝启动：{env_var}={port} 属于受保护端口，禁止使用。"
            )
        if is_port_in_use(host, port):
            raise TestIsolationError(
                f"[test-isolation] 拒绝启动：显式指定的 {env_var}={port} 已被占用，"
                "禁止连接、复用或按端口终止未知监听进程。"
            )
        return port

    for _ in range(32):
        candidate = allocate_free_port(host)
        if candidate >= 1024 and candidate not in forbidden and not is_port_in_use(host, candidate):
            return candidate
    raise TestIsolationError("[test-isolation] 无法从操作系统分配可用的本机空闲端口。")


# ---------------------------------------------------------------- 最小安全环境构建

# 契约 §7：测试模式下绝不允许继承的生产密钥/凭据键
_PRODUCTION_ENV_FORBIDDEN_RE = re.compile(
    r"^OPENAI_|^ANTHROPIC_|^DEEPSEEK_|^AZURE_OPENAI_|(^|_)API_KEY$|^HF_TOKEN$|^GITHUB_TOKEN$"
)

# 子进程中被视为"显式注入的隔离键"的 SHINIAN_* 前缀（契约 §7 断言的例外集合）
_ENV_ISOLATION_ALLOWED_SHINIAN_PREFIXES = (
    "SHINIAN_AI_",
    "SHINIAN_RESEARCH_",
    "SHINIAN_GITHUB_",
    "SHINIAN_FAKE_",
    "SHINIAN_TEST_",
    "SHINIAN_OWNER_",
)

# 显式注入的单个非前缀隔离/测试键（例如套件目标地址）
_ENV_ISOLATION_ALLOWED_SHINIAN_KEYS = frozenset(
    {
        "SHINIAN_BASE",
        "SHINIAN_TEST_MODE",
        "SHINIAN_KEEP_TEST_ARTIFACTS",
        "SHINIAN_TEST_MANUAL_ONLY",
        "SHINIAN_ALLOW_MAIN_DB",
    }
)

_LAST_ENV_ISOLATION_REPORT: dict | None = None


def _filter_min_os_env(src: Mapping[str, str]) -> dict[str, str]:
    """按最小 OS 白名单过滤环境（不含任何 SHINIAN_* / DATABASE_URL / 模型 API Key / 代理配置）。"""
    whitelist = _WINDOWS_OS_WHITELIST if os.name == "nt" else _POSIX_OS_WHITELIST
    env: dict[str, str] = {}
    if os.name == "nt":
        # Windows 环境变量名大小写不敏感，按大写匹配白名单并保留原键名风格
        allowed_upper = {k.upper() for k in whitelist}
        for key, value in src.items():
            if key.upper() in allowed_upper:
                env[key] = value
    else:
        for key in whitelist:
            if key in src:
                env[key] = src[key]
    return env


def _is_expected_isolation_key(key: str) -> bool:
    """判断子进程环境中的 SHINIAN_* 键是否属于显式注入的隔离键。"""
    upper = key.upper()
    if not upper.startswith("SHINIAN_"):
        return True
    if upper in _ENV_ISOLATION_ALLOWED_SHINIAN_KEYS:
        return True
    if key in ALL_ISOLATION_ENV_KEYS or upper in {k.upper() for k in ALL_ISOLATION_ENV_KEYS}:
        return True
    return any(upper.startswith(prefix) for prefix in _ENV_ISOLATION_ALLOWED_SHINIAN_PREFIXES)


def assert_no_inherited_production_env(
    env: Mapping[str, str] | None = None,
    *,
    child_env: Mapping[str, str] | None = None,
    test_root: str | None = None,
) -> dict:
    """D6（契约 §7）：检测继承环境中的生产密钥/凭据，并给出 env_isolation_report。

    - 只做检测与报告，绝不创建目录、写入文件、改动环境变量；
    - `env` 默认为当前进程环境（被继承的来源环境）；
    - `child_env` 为计划传给子进程的环境；缺省时按最小 OS 白名单推导（即 build_clean_os_env 的白名单）；
    - 硬性断言（违反即抛 TestIsolationError）：
        1) 继承环境命中禁止模式的键不得出现在子进程环境中；
        2) 子进程环境如含 DATABASE_URL，必须给 test_root 且解析后落在测试根内；
    - 其余信息（如未声明的 SHINIAN_* 键）写入报告，供审计核对。
    """
    src = os.environ if env is None else env
    inherited_forbidden = sorted({key for key in src if _PRODUCTION_ENV_FORBIDDEN_RE.search(str(key).upper())})

    child = dict(_filter_min_os_env(src)) if child_env is None else dict(child_env)
    child_upper_map: dict[str, str] = {}
    for key in child:
        child_upper_map.setdefault(str(key).upper(), str(key))

    leaked = sorted(key for key in inherited_forbidden if str(key).upper() in child_upper_map)
    stripped_from_children = not leaked

    violations: list[str] = []
    if leaked:
        violations.append("继承的生产密钥键仍出现在子进程环境中：" + "、".join(leaked))

    unexpected_shinian = sorted(
        str(key) for key in child if not _is_expected_isolation_key(str(key))
    )

    database_url_key = child_upper_map.get("DATABASE_URL")
    database_url_value = child.get(database_url_key) if database_url_key else None
    if database_url_key is not None:
        if test_root is None:
            violations.append(
                "子进程环境含 DATABASE_URL，但未提供测试根，无法证明其落在测试根内。"
            )
        else:
            try:
                validate_test_path_strict("DATABASE_URL", database_url_value, test_root)
            except TestIsolationError as exc:
                violations.append(f"子进程环境 DATABASE_URL 不在测试根内：{exc}")

    report = {
        "inheritedForbiddenKeys": inherited_forbidden,
        "strippedFromChildren": stripped_from_children,
        "childEnvKeys": sorted(str(key) for key in child),
        "unexpectedChildShinianKeys": unexpected_shinian,
        "childDatabaseUrl": database_url_value,
        "testRoot": test_root,
        "platform": "windows" if os.name == "nt" else "posix",
        "inheritedKeyCount": len(src),
        "childKeyCount": len(child),
        "assertionViolations": violations,
        "assertionsPassed": not violations,
    }

    if violations:
        raise TestIsolationError(
            "[test-isolation] 拒绝：子进程环境未通过生产环境不继承断言。\n  - "
            + "\n  - ".join(violations)
            + "\n  - 本次未创建任何目录、未写入任何文件。"
        )
    return report


def last_env_isolation_report() -> dict | None:
    """返回最近一次 build_clean_os_env() 生成的 env_isolation_report（供证据输出）。"""
    return _LAST_ENV_ISOLATION_REPORT


def build_clean_os_env(
    source_env: Mapping[str, str] | None = None,
    *,
    tmp_dir: str | None = None,
) -> dict[str, str]:
    """基于最小 OS 白名单构造纯净子进程环境，剥离生产数据库、密钥、代理与私有部署变量。

    `tmp_dir` 非空时（契约 §3）把 TEMP / TMP / TMPDIR 全部覆盖为该目录，
    使任何子进程（tsx 缓存、pip/npm 缓存、Python 临时文件）都写入测试根内部。
    """
    global _LAST_ENV_ISOLATION_REPORT
    src = os.environ if source_env is None else source_env
    env = _filter_min_os_env(src)

    if tmp_dir is not None:
        checked_tmp = assert_unambiguous_raw_path("子进程临时目录", tmp_dir)
        env["TEMP"] = checked_tmp
        env["TMP"] = checked_tmp
        env["TMPDIR"] = checked_tmp

    env["NO_PROXY"] = "127.0.0.1,localhost"
    env["no_proxy"] = "127.0.0.1,localhost"
    env["PYTHONIOENCODING"] = "utf-8"
    env["PYTHONUTF8"] = "1"

    # D6/§7：白名单本身已剥离生产密钥，这里再生成可执行证据并断言剥离生效
    _LAST_ENV_ISOLATION_REPORT = assert_no_inherited_production_env(src, child_env=env)
    return env


def create_trusted_test_context(
    prefix: str = "shinian-test-",
    *,
    reject_inherited_test_root: bool = True,
    source_env: Mapping[str, str] | None = None,
    repo_root: str = REPO_ROOT,
) -> TrustedTestContext:
    """在已验证系统临时目录内建立独立、全新的可信测试根（在任何文件创建、日志写入或删除之前执行校验）。

    - 不再提供任意外部 base_dir 覆写参数；
    - 默认（reject_inherited_test_root=True）拒绝外部环境变量 SHINIAN_TEST_ROOT 覆盖，
      检测到外部 SHINIAN_TEST_ROOT 时在任何磁盘副作用之前立即拒绝。
    """
    env = os.environ if source_env is None else source_env
    if reject_inherited_test_root and "SHINIAN_TEST_ROOT" in env:
        raise TestIsolationError(
            "[test-isolation] 拒绝启动：顶层测试启动器不接受外部环境变量 SHINIAN_TEST_ROOT 覆盖"
            f"（收到 {env.get('SHINIAN_TEST_ROOT')!r}）。\n"
            "  - 请取消设置 SHINIAN_TEST_ROOT，由可信启动器每次创建全新独占系统临时目录。\n"
            "  - 本次未创建任何目录、未删除任何文件、未写入任何日志。"
        )

    sys_tmp = resolve_approved_temp_base(env, repo_root=repo_root)

    created_root = tempfile.mkdtemp(prefix=prefix, dir=sys_tmp)
    verified_root = validate_test_root_strict("本次可信测试根", created_root, repo_root=repo_root)

    control_dir = validate_test_path_strict("控制库目录", os.path.join(verified_root, "control"), verified_root, repo_root, "dir")
    tenant_dir = validate_test_path_strict("业务库目录", os.path.join(verified_root, "tenant"), verified_root, repo_root, "dir")
    key_dir = validate_test_path_strict("主密钥目录", os.path.join(verified_root, "keys"), verified_root, repo_root, "dir")
    resource_dir = validate_test_path_strict("SHINIAN_RESOURCE_DIR", os.path.join(verified_root, "resources"), verified_root, repo_root, "dir")
    backup_dir = validate_test_path_strict("SHINIAN_BACKUP_DIR", os.path.join(verified_root, "backups"), verified_root, repo_root, "dir")
    restore_dir = validate_test_path_strict("SHINIAN_RESTORE_DIR", os.path.join(verified_root, "restore"), verified_root, repo_root, "dir")
    log_dir = validate_test_path_strict("SHINIAN_TEST_LOG_DIR", os.path.join(verified_root, "logs"), verified_root, repo_root, "dir")
    tmp_dir = validate_test_path_strict("子进程临时目录", os.path.join(verified_root, "tmp"), verified_root, repo_root, "dir")

    control_db = validate_test_path_strict("SHINIAN_CONTROL_DB", os.path.join(control_dir, "control.sqlite"), verified_root, repo_root, "file")
    tenant_db = validate_test_path_strict("SHINIAN_TENANT_DB", os.path.join(tenant_dir, "tenant.sqlite"), verified_root, repo_root, "file")
    master_key = validate_test_path_strict("SHINIAN_MASTER_KEY_FILE", os.path.join(key_dir, "master.key"), verified_root, repo_root, "file")
    server_log = validate_test_path_strict("SHINIAN_TEST_LOG", os.path.join(log_dir, "server.log"), verified_root, repo_root, "file")

    for subdir in (control_dir, tenant_dir, key_dir, resource_dir, backup_dir, restore_dir, log_dir, tmp_dir):
        os.makedirs(subdir, exist_ok=True)

    return TrustedTestContext(
        root=verified_root,
        control_db=control_db,
        tenant_db=tenant_db,
        master_key=master_key,
        resource_dir=resource_dir,
        backup_dir=backup_dir,
        restore_dir=restore_dir,
        log_dir=log_dir,
        server_log=server_log,
        owned_by_launcher=True,
        tmp_dir=tmp_dir,
    )


def validate_isolated_env(
    env: Mapping[str, str],
    *,
    expected_root: str | None = None,
    repo_root: str = REPO_ROOT,
) -> TrustedTestContext:
    """校验传入的隔离环境变量集合完整、一致且全在已存在真实测试根内。"""
    if "SHINIAN_TEST_ROOT" not in env:
        raise TestIsolationError(
            "[test-isolation] 拒绝运行：缺少必要隔离上下文 SHINIAN_TEST_ROOT（绝不回退默认生产配置）。"
        )
    test_root = validate_test_root_strict("SHINIAN_TEST_ROOT", env["SHINIAN_TEST_ROOT"], repo_root=repo_root)
    if expected_root is not None and normalize_for_compare(test_root) != normalize_for_compare(expected_root):
        raise TestIsolationError(
            f"[test-isolation] 拒绝运行：SHINIAN_TEST_ROOT（{test_root}）与可信启动器范围（{expected_root}）不一致。"
        )

    missing = [
        key
        for key in (
            "SHINIAN_CONTROL_DB",
            "SHINIAN_TENANT_DB",
            "DATABASE_URL",
            "SHINIAN_RESOURCE_DIR",
            "SHINIAN_MASTER_KEY_FILE",
            "SHINIAN_BACKUP_DIR",
        )
        if key not in env
    ]
    if missing:
        raise TestIsolationError(
            "[test-isolation] 拒绝运行：子进程隔离配置缺失：" + "、".join(missing)
        )

    control_db = validate_test_path_strict("SHINIAN_CONTROL_DB", env["SHINIAN_CONTROL_DB"], test_root, repo_root, "file")
    tenant_db = validate_test_path_strict("SHINIAN_TENANT_DB", env["SHINIAN_TENANT_DB"], test_root, repo_root, "file")
    database_url = validate_test_path_strict("DATABASE_URL", env["DATABASE_URL"], test_root, repo_root, "file")
    if normalize_for_compare(tenant_db) != normalize_for_compare(database_url):
        raise TestIsolationError(
            f"[test-isolation] 拒绝运行：SHINIAN_TENANT_DB（{tenant_db}）与 DATABASE_URL（{database_url}）必须指向同一测试库。"
        )
    if normalize_for_compare(control_db) == normalize_for_compare(tenant_db):
        raise TestIsolationError(
            f"[test-isolation] 拒绝运行：SHINIAN_CONTROL_DB 与 SHINIAN_TENANT_DB 不能指向同一文件（{control_db}）。"
        )

    resource_dir = validate_test_path_strict("SHINIAN_RESOURCE_DIR", env["SHINIAN_RESOURCE_DIR"], test_root, repo_root, "dir")
    master_key = validate_test_path_strict("SHINIAN_MASTER_KEY_FILE", env["SHINIAN_MASTER_KEY_FILE"], test_root, repo_root, "file")
    backup_dir = validate_test_path_strict("SHINIAN_BACKUP_DIR", env["SHINIAN_BACKUP_DIR"], test_root, repo_root, "dir")

    restore_raw = env.get("SHINIAN_RESTORE_DIR")
    restore_dir = (
        validate_test_path_strict("SHINIAN_RESTORE_DIR", restore_raw, test_root, repo_root, "dir")
        if restore_raw is not None
        else validate_test_path_strict("SHINIAN_RESTORE_DIR", os.path.join(test_root, "restore"), test_root, repo_root, "dir")
    )

    log_dir_raw = env.get("SHINIAN_TEST_LOG_DIR")
    log_dir = (
        validate_test_path_strict("SHINIAN_TEST_LOG_DIR", log_dir_raw, test_root, repo_root, "dir")
        if log_dir_raw is not None
        else validate_test_path_strict("SHINIAN_TEST_LOG_DIR", os.path.join(test_root, "logs"), test_root, repo_root, "dir")
    )

    server_log_raw = env.get("SHINIAN_TEST_LOG")
    server_log = (
        validate_test_path_strict("SHINIAN_TEST_LOG", server_log_raw, test_root, repo_root, "file")
        if server_log_raw is not None
        else validate_test_path_strict("SHINIAN_TEST_LOG", os.path.join(log_dir, "server.log"), test_root, repo_root, "file")
    )

    if "SHINIAN_TEST_DB" in env:
        test_db = validate_test_path_strict("SHINIAN_TEST_DB", env["SHINIAN_TEST_DB"], test_root, repo_root, "file")
        if normalize_for_compare(test_db) != normalize_for_compare(tenant_db):
            raise TestIsolationError(
                f"[test-isolation] 拒绝运行：SHINIAN_TEST_DB（{test_db}）与 SHINIAN_TENANT_DB（{tenant_db}）不一致。"
            )

    tmp_dir = validate_test_path_strict("子进程临时目录", os.path.join(test_root, "tmp"), test_root, repo_root, "dir")

    return TrustedTestContext(
        root=test_root,
        control_db=control_db,
        tenant_db=tenant_db,
        master_key=master_key,
        resource_dir=resource_dir,
        backup_dir=backup_dir,
        restore_dir=restore_dir,
        log_dir=log_dir,
        server_log=server_log,
        owned_by_launcher=False,
        tmp_dir=tmp_dir,
    )


def resolve_context_tmp_dir(ctx: TrustedTestContext) -> str | None:
    """返回上下文的子进程临时目录：优先使用显式字段 tmp_dir，否则回退到已存在的 <root>/tmp。"""
    if ctx.tmp_dir:
        return ctx.tmp_dir
    candidate = os.path.join(ctx.root, "tmp")
    return candidate if os.path.isdir(candidate) else None


def build_isolated_env(
    ctx: TrustedTestContext,
    *,
    extra: Mapping[str, str] | None = None,
    source_env: Mapping[str, str] | None = None,
    repo_root: str = REPO_ROOT,
) -> dict[str, str]:
    """构建并复核子进程（Node 服务、业务测试套件）使用的统一纯净隔离环境（全部 11 项隔离路径变量齐备）。"""
    env = build_clean_os_env(source_env, tmp_dir=resolve_context_tmp_dir(ctx))
    env.update(
        {
            "NODE_ENV": "test",
            "SHINIAN_TEST_ROOT": ctx.root,
            "SHINIAN_CONTROL_DB": ctx.control_db,
            "SHINIAN_TENANT_DB": ctx.tenant_db,
            "DATABASE_URL": ctx.tenant_db,
            "SHINIAN_TEST_DB": ctx.tenant_db,
            "SHINIAN_RESOURCE_DIR": ctx.resource_dir,
            "SHINIAN_MASTER_KEY_FILE": ctx.master_key,
            "SHINIAN_BACKUP_DIR": ctx.backup_dir,
            "SHINIAN_RESTORE_DIR": ctx.restore_dir,
            "SHINIAN_TEST_LOG_DIR": ctx.log_dir,
            "SHINIAN_TEST_LOG": ctx.server_log,
        }
    )
    if extra:
        for key, value in extra.items():
            env[key] = str(value)

    validate_isolated_env(env, expected_root=ctx.root, repo_root=repo_root)
    return env


def build_disaster_cli_env(
    ctx: TrustedTestContext | str,
    *,
    extra: Mapping[str, str] | None = None,
    source_env: Mapping[str, str] | None = None,
    repo_root: str = REPO_ROOT,
) -> dict[str, str]:
    """灾备 CLI 最小安全环境契约：最小 OS 白名单 + NODE_ENV=test + SHINIAN_TEST_ROOT。

    故意不注入默认数据路径环境变量（SHINIAN_CONTROL_DB / SHINIAN_TENANT_DB / DATABASE_URL /
    SHINIAN_RESOURCE_DIR / SHINIAN_MASTER_KEY_FILE / SHINIAN_BACKUP_DIR），确保灾备脚本
    必须显式传参，缺参时立即由 testIsolation.mjs 拒绝，绝不回退仓库默认库或生产密钥。
    """
    raw_root = ctx.root if isinstance(ctx, TrustedTestContext) else ctx
    verified_root = validate_test_root_strict("SHINIAN_TEST_ROOT", raw_root, repo_root=repo_root)

    ctx_tmp_dir = resolve_context_tmp_dir(ctx) if isinstance(ctx, TrustedTestContext) else None
    env = build_clean_os_env(source_env, tmp_dir=ctx_tmp_dir)
    env["NODE_ENV"] = "test"
    env["SHINIAN_TEST_ROOT"] = verified_root

    if extra:
        for key, value in extra.items():
            str_val = str(value)
            if key == "SHINIAN_TEST_ROOT":
                checked_extra_root = validate_test_root_strict("SHINIAN_TEST_ROOT", str_val, repo_root=repo_root)
                if normalize_for_compare(checked_extra_root) != normalize_for_compare(verified_root):
                    raise TestIsolationError(
                        f"[test-isolation] 拒绝：灾备 CLI 不允许篡改 SHINIAN_TEST_ROOT（{checked_extra_root} != {verified_root}）。"
                    )
                env[key] = checked_extra_root
            elif key in DATA_PATH_ENV_KEYS or key in EXTRA_TEST_PATH_KEYS:
                env[key] = validate_test_path_strict(key, str_val, verified_root, repo_root=repo_root)
            else:
                env[key] = str_val
    return env


def build_helper_service_env(
    ctx: TrustedTestContext,
    *,
    port: int,
    instance_id: str,
    state_subdir: str = "fake-model",
    extra: Mapping[str, str] | None = None,
    source_env: Mapping[str, str] | None = None,
    repo_root: str = REPO_ROOT,
) -> dict[str, str]:
    """供 fake_model_server.py / fake_github_server.py 使用的最小安全环境。

    组成：最小 OS 白名单 + SHINIAN_TEST_ROOT + SHINIAN_FAKE_STATE_DIR（落在本次测试根 logs/ 下）
    + SHINIAN_FAKE_INSTANCE_ID + 对应桩服务端口环境变量。
    """
    verified_root = validate_test_root_strict("SHINIAN_TEST_ROOT", ctx.root, repo_root=repo_root)
    verified_log_dir = validate_test_path_strict("SHINIAN_TEST_LOG_DIR", ctx.log_dir, verified_root, repo_root, "dir")

    if not isinstance(port, int) or port < 1024 or port > 65535:
        raise TestIsolationError(f"[test-isolation] 拒绝：辅助服务端口非法（{port!r}）。")
    if (
        not isinstance(instance_id, str)
        or len(instance_id) < 16
        or instance_id != instance_id.strip()
        or _CONTROL_CHAR_RE.search(instance_id)
    ):
        raise TestIsolationError(f"[test-isolation] 拒绝：SHINIAN_FAKE_INSTANCE_ID 非法（至少 16 字符且无空白/控制符）。")

    subdir_checked = assert_unambiguous_raw_path("state_subdir", state_subdir)
    if os.path.isabs(subdir_checked) or subdir_checked.startswith(("/", "\\")):
        raise TestIsolationError(f"[test-isolation] 拒绝：state_subdir 必须是相对路径（{subdir_checked!r}）。")
    if ".." in [seg for seg in re.split(r"[\\/]", subdir_checked) if seg]:
        raise TestIsolationError(f"[test-isolation] 拒绝：state_subdir 不允许包含 '..'（{subdir_checked!r}）。")

    state_dir = validate_test_path_strict(
        "SHINIAN_FAKE_STATE_DIR",
        os.path.join(verified_log_dir, subdir_checked),
        verified_root,
        repo_root=repo_root,
        kind="dir",
    )

    env = build_clean_os_env(source_env, tmp_dir=resolve_context_tmp_dir(ctx))
    env["SHINIAN_TEST_ROOT"] = verified_root
    env["SHINIAN_FAKE_STATE_DIR"] = state_dir
    env["SHINIAN_FAKE_INSTANCE_ID"] = instance_id
    if "github" in subdir_checked.lower():
        env["SHINIAN_FAKE_GITHUB_PORT"] = str(port)
    else:
        env["SHINIAN_FAKE_PORT"] = str(port)

    if extra:
        for key, value in extra.items():
            str_val = str(value)
            if key in ("SHINIAN_TEST_ROOT", "SHINIAN_FAKE_STATE_DIR", "SHINIAN_FAKE_INSTANCE_ID"):
                if str_val != env[key]:
                    raise TestIsolationError(f"[test-isolation] 拒绝：辅助服务 extra 不允许篡改受保护键 {key}。")
                continue
            env[key] = str_val
    return env


def require_inherited_isolated_context(
    env: Mapping[str, str] | None = None,
    repo_root: str = REPO_ROOT,
) -> TrustedTestContext:
    """供子测试脚本在入口处调用：缺少完整合法隔离上下文时立即拒绝，绝不进入生产默认配置。"""
    return validate_isolated_env(os.environ if env is None else env, repo_root=repo_root)


# ---------------------------------------------------------------- 进程树归属校验与安全终止

def _snapshot_windows_parent_map() -> dict[int, list[int]]:
    """通过 kernel32.CreateToolhelp32Snapshot 枚举 Windows 进程父子关系（纯内存调用，无外部命令）。"""
    from ctypes import wintypes

    TH32CS_SNAPPROCESS = 0x00000002
    INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value

    class PROCESSENTRY32W(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ProcessID", wintypes.DWORD),
            ("th32DefaultHeapID", ctypes.c_void_p),
            ("th32ModuleID", wintypes.DWORD),
            ("cntThreads", wintypes.DWORD),
            ("th32ParentProcessID", wintypes.DWORD),
            ("pcPriClassBase", wintypes.LONG),
            ("dwFlags", wintypes.DWORD),
            ("szExeFile", wintypes.WCHAR * 260),
        ]

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    kernel32.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    kernel32.Process32FirstW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    kernel32.Process32FirstW.restype = wintypes.BOOL
    kernel32.Process32NextW.argtypes = [wintypes.HANDLE, ctypes.POINTER(PROCESSENTRY32W)]
    kernel32.Process32NextW.restype = wintypes.BOOL
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL

    snap = kernel32.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == INVALID_HANDLE_VALUE or not snap:
        return {}
    children: dict[int, list[int]] = {}
    try:
        entry = PROCESSENTRY32W()
        entry.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        if kernel32.Process32FirstW(snap, ctypes.byref(entry)):
            while True:
                pid = int(entry.th32ProcessID)
                ppid = int(entry.th32ParentProcessID)
                children.setdefault(ppid, []).append(pid)
                if not kernel32.Process32NextW(snap, ctypes.byref(entry)):
                    break
    finally:
        kernel32.CloseHandle(snap)
    return children


def _snapshot_posix_parent_map() -> dict[int, list[int]]:
    children: dict[int, list[int]] = {}
    proc_dir = "/proc"
    if not os.path.isdir(proc_dir):
        return children
    for entry in os.listdir(proc_dir):
        if not entry.isdigit():
            continue
        pid = int(entry)
        try:
            with open(os.path.join(proc_dir, entry, "stat"), "r", encoding="utf-8", errors="replace") as fh:
                raw = fh.read()
            rparen = raw.rfind(")")
            if rparen < 0:
                continue
            fields = raw[rparen + 2 :].split()
            if len(fields) >= 2 and fields[1].isdigit():
                ppid = int(fields[1])
                children.setdefault(ppid, []).append(pid)
        except OSError:
            continue
    return children


def get_process_tree_pids(root_pid: int) -> set[int]:
    """返回以 root_pid 为根（包含自身及全部后代进程）的 PID 集合。"""
    if not isinstance(root_pid, int) or root_pid <= 0:
        return set()
    children_map = _snapshot_windows_parent_map() if os.name == "nt" else _snapshot_posix_parent_map()
    tree: set[int] = {root_pid}
    queue: deque[int] = deque([root_pid])
    while queue:
        cur = queue.popleft()
        for child in children_map.get(cur, ()):
            if child not in tree:
                tree.add(child)
                queue.append(child)
    return tree


def _all_live_pids() -> set[int]:
    children_map = _snapshot_windows_parent_map() if os.name == "nt" else _snapshot_posix_parent_map()
    live: set[int] = set()
    for kids in children_map.values():
        live.update(kids)
    return live


def terminate_owned_process_tree(proc: subprocess.Popen | None, timeout: float = 8.0) -> None:
    """安全终止本次启动器拥有的子进程树。

    - Windows 上使用 taskkill /PID <pid> /T /F 并显式传 env=build_clean_os_env()；
    - 绝不继承父环境，绝不按固定端口查询或杀未知 PID；
    - 如 tsx 派生的已确认后代 PID 在父进程结束后短暂残留，仅清理此前已确认归属该进程树的后代 PID。
    """
    if proc is None:
        return
    clean_env = build_clean_os_env()
    known_descendants = get_process_tree_pids(proc.pid) - {proc.pid}

    if proc.poll() is None:
        if os.name == "nt":
            try:
                subprocess.run(
                    ["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                    env=clean_env,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=max(5.0, float(timeout)),
                )
            except Exception:
                pass
        else:
            try:
                proc.terminate()
            except OSError:
                pass
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            try:
                proc.kill()
                proc.wait(timeout=5)
            except Exception:
                pass

    if os.name == "nt" and known_descendants:
        still_alive = known_descendants & _all_live_pids()
        for child_pid in sorted(still_alive):
            try:
                subprocess.run(
                    ["taskkill", "/PID", str(child_pid), "/T", "/F"],
                    env=clean_env,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=5.0,
                )
            except Exception:
                pass


# ---------------------------------------------------------------- 服务与桩服务身份校验

def verify_test_server_ready(
    proc: subprocess.Popen,
    host: str,
    port: int,
    expected_instance_id: str,
    expected_test_root: str,
    timeout: float = 30.0,
) -> dict:
    """校验本次启动的测试服务已就绪且身份完全归属本次运行（绝不凭 401 判就绪）。

    必须同时满足全部 6 项：
      1) proc.poll() is None（本次启动的子进程依然存活）；
      2) GET http://<host>:<port>/__test/instance 返回 HTTP 200 且可解析为 JSON 对象；
      3) payload["ok"] is True、payload["service"] == "shinian-test-server" 且 payload["instanceId"] == expected_instance_id；
      4) payload["testRootSha256"] == sha256(expected_test_root)；
      5) payload["pid"] 属于本次启动器创建的进程树（proc.pid 或其后代进程）；
      6) payload["port"] == port。
    """
    verified_root = validate_test_root_strict("期望测试根", expected_test_root)
    expected_root_hash = sha256_text(verified_root)
    url = f"http://{host}:{port}/__test/instance"
    deadline = time.time() + timeout
    last_reason = "尚未收到有效响应"
    foreign_http_hits = 0

    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(
                f"测试服务进程已提前退出（code={proc.returncode}，pid={proc.pid}，port={port}，最后探测：{last_reason}）"
            )
        try:
            req = urllib.request.Request(url, method="GET", headers={"Accept": "application/json"})
            with _NO_PROXY_OPENER.open(req, timeout=1.5) as res:
                status = getattr(res, "status", 200)
                raw = res.read().decode("utf-8", errors="replace")
            if status != 200:
                last_reason = f"/__test/instance 返回非 200 状态码：{status}"
                foreign_http_hits += 1
            else:
                try:
                    payload = json.loads(raw)
                except json.JSONDecodeError as exc:
                    payload = None
                    last_reason = f"/__test/instance 返回非 JSON 响应：{exc}"
                    foreign_http_hits += 1
                if isinstance(payload, dict):
                    tree_pids = get_process_tree_pids(proc.pid)
                    checks = (
                        (proc.poll() is None, "子进程已退出"),
                        (payload.get("ok") is True, f"ok 字段非 True：{payload.get('ok')!r}"),
                        (
                            payload.get("service") == "shinian-test-server",
                            f"service 不匹配：{payload.get('service')!r}",
                        ),
                        (
                            payload.get("instanceId") == expected_instance_id,
                            f"instanceId 不匹配（收到 {payload.get('instanceId')!r}）",
                        ),
                        (
                            payload.get("testRootSha256") == expected_root_hash,
                            f"testRootSha256 不匹配（收到 {payload.get('testRootSha256')!r}，期望 {expected_root_hash!r}）",
                        ),
                        (
                            isinstance(payload.get("pid"), int) and payload["pid"] in tree_pids,
                            f"pid {payload.get('pid')!r} 不属于本次启动进程树 {sorted(tree_pids)}",
                        ),
                        (
                            payload.get("port") == port,
                            f"port 不匹配（收到 {payload.get('port')!r}，期望 {port}）",
                        ),
                    )
                    failures = [msg for ok, msg in checks if not ok]
                    if not failures:
                        return payload
                    last_reason = "；".join(failures)
                    foreign_http_hits += 1
                elif payload is not None:
                    last_reason = f"/__test/instance 响应不是 JSON 对象：{type(payload).__name__}"
                    foreign_http_hits += 1
        except urllib.error.HTTPError as exc:
            # 严禁根据 401/403/404 等 HTTP 错误判定服务就绪！
            last_reason = f"/__test/instance 返回 HTTP {exc.code}（拒绝将非 200 误判为就绪）"
            foreign_http_hits += 1
        except Exception as exc:
            last_reason = f"连接探测等待中：{exc}"

        if foreign_http_hits >= 4:
            raise RuntimeError(
                f"端口 {host}:{port} 存在无法通过测试服务身份校验的响应，拒绝连接或复用：{last_reason}"
            )
        time.sleep(0.2)

    raise RuntimeError(
        f"测试服务在 {timeout:.1f}s 内未能通过全部身份校验（{host}:{port}，最后原因：{last_reason}）"
    )


def verify_helper_service_ready(
    proc: subprocess.Popen,
    host: str,
    port: int,
    expected_service: str,
    expected_instance_id: str,
    timeout: float = 20.0,
) -> dict:
    """校验本次启动的辅助桩服务（fake_model_server / fake_github_server）就绪与实例归属。"""
    url = f"http://{host}:{port}/__health"
    deadline = time.time() + timeout
    last_reason = "尚未收到有效响应"
    foreign_http_hits = 0

    while time.time() < deadline:
        if proc.poll() is not None:
            raise RuntimeError(
                f"辅助桩服务 {expected_service} 提前退出（code={proc.returncode}，pid={proc.pid}，port={port}）"
            )
        try:
            req = urllib.request.Request(url, method="GET", headers={"Accept": "application/json"})
            with _NO_PROXY_OPENER.open(req, timeout=1.5) as res:
                status = getattr(res, "status", 200)
                raw = res.read().decode("utf-8", errors="replace")
            if status != 200:
                last_reason = f"/__health 返回非 200 状态码：{status}"
                foreign_http_hits += 1
            else:
                payload = json.loads(raw)
                if isinstance(payload, dict):
                    tree_pids = get_process_tree_pids(proc.pid)
                    checks = (
                        (proc.poll() is None, "桩进程已退出"),
                        (payload.get("ok") is True, f"ok 非 True：{payload.get('ok')!r}"),
                        (payload.get("service") == expected_service, f"service 不匹配：{payload.get('service')!r}"),
                        (payload.get("port") == port, f"port 不匹配：{payload.get('port')!r} != {port}"),
                        (
                            payload.get("instanceId") == expected_instance_id,
                            f"instanceId 不匹配（收到 {payload.get('instanceId')!r}）",
                        ),
                        (
                            isinstance(payload.get("pid"), int) and payload["pid"] in tree_pids,
                            f"pid {payload.get('pid')!r} 不属于本次桩进程树 {sorted(tree_pids)}",
                        ),
                    )
                    failures = [msg for ok, msg in checks if not ok]
                    if not failures:
                        return payload
                    last_reason = "；".join(failures)
                    foreign_http_hits += 1
                else:
                    last_reason = f"/__health 响应非 JSON 对象"
                    foreign_http_hits += 1
        except urllib.error.HTTPError as exc:
            last_reason = f"/__health 返回 HTTP {exc.code}"
            foreign_http_hits += 1
        except Exception as exc:
            last_reason = f"连接探测等待中：{exc}"

        if foreign_http_hits >= 4:
            raise RuntimeError(
                f"辅助桩端口 {host}:{port} 返回非本次实例身份响应，拒绝复用：{last_reason}"
            )
        time.sleep(0.15)

    raise RuntimeError(
        f"辅助桩服务 {expected_service} 在 {timeout:.1f}s 内未通过身份校验（{host}:{port}，最后原因：{last_reason}）"
    )


def cleanup_trusted_context(ctx: TrustedTestContext, repo_root: str = REPO_ROOT) -> None:
    """严格限定在本次亲手创建的独占目录内执行清理；清理前二次验证非链接且非仓库/系统根。"""
    if not ctx.owned_by_launcher:
        raise TestIsolationError(
            f"[test-isolation] 拒绝清理：目录 {ctx.root} 不是由本次可信启动器新建，禁止删除。"
        )
    if not os.path.exists(ctx.root):
        return
    verified = validate_test_root_strict("待清理测试根", ctx.root, repo_root=repo_root)
    if normalize_for_compare(verified) != normalize_for_compare(ctx.root):
        raise TestIsolationError(
            f"[test-isolation] 拒绝清理：待清理目录实际位置发生变化（期望 {ctx.root}，实际 {verified}）。"
        )
    # 禁止调用 tempfile.gettempdir()（Python 3.12 会创建/写入/删除探测文件）；
    # 改用批准锚点集合判定：既不得删除锚点本身，也不得删除锚点之外的任何路径。
    anchors = approved_temp_anchor_paths()
    if any(normalize_for_compare(anchor) == normalize_for_compare(verified) for anchor in anchors):
        raise TestIsolationError(f"[test-isolation] 拒绝清理：禁止删除系统临时目录锚点本身（{verified}）。")
    if not any(is_inside_path(anchor, verified) for anchor in anchors):
        raise TestIsolationError(
            f"[test-isolation] 拒绝清理：待清理目录 {verified} 不在当前平台批准临时锚点内"
            f"（批准锚点：{'；'.join(anchors) or '无'}）。"
        )
    for attempt in range(12):
        try:
            shutil.rmtree(verified)
            return
        except FileNotFoundError:
            return
        except OSError:
            if attempt == 11:
                raise
            time.sleep(0.25)