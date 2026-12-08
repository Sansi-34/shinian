"""拾念 SHINIAN v0.2 —— 备份 / 恢复完整演练

覆盖：
1. 独立临时库 + 3401 端口启动应用，写入念头、尝试、结果、引用，归档一条，修改来源制造旧快照。
2. 写入已保存阶段回顾与 1 active + 1 cancelled 日程安排。
3. 运行 scripts/backup.mjs，校验文件、integrity_check、核心表、回顾表、schedule_blocks、迁移记录。
4. 运行 scripts/restore.mjs 恢复到新路径，用 3402 端口启动恢复库并逐项核对；
   恢复库中读取日程、修改备注、新增安排成功。
5. 旧库（仅 0000–0004）恢复后启动迁移自动补建 stage_reviews / schedule_blocks，
   并可在旧尝试上新增/修改日程（旧备份缺新表不判损坏）。
6. 失败情况：缺失备份、损坏备份、目标已存在、空库备份；失败后原库仍可读写。
7. 备份期间并发写入，校验快照一致性（integrity、引用 from/to、日程 attempt 外键、记录数区间）。

隔离约定（P2-02 修复 + 009C-01 §12 路径隔离）：
  - 每个演练实例（main / restored / empty_* / old_restored / p0-02 前后两套）都拿到**自己的**
    控制库、业务库、资料目录与主密钥（临时工作目录下），绝不共用仓库里真实的 db/control.sqlite。
    旧版复用默认控制库，导致旧库场景启动时抛「SHINIAN_OWNER_USERNAME 与现有工作区管理员不匹配」，
    后续用例全部无法执行（AUDIT-009B P2-02）。
  - 工作目录统一经 create_trusted_test_context() 在已验证系统临时目录下**新建独占根**
    （失败时保留现场），拒绝 SHINIAN_TEST_WORKDIR / SHINIAN_TEST_ROOT 外部覆盖。
  - **路径白名单**：控制库、业务库、资料目录、备份目录、恢复目录、测试密钥全部必须落在
    本次唯一临时根内。判定按 os.path.realpath 之后的**实际位置**，因此符号链接与
    Windows 目录联接（junction）指向仓库时同样被拒绝；落在仓库默认 db/、db/shinian.sqlite、
    db/control.sqlite、db/resources、backups/ 里 → 立即失败（IsolationError），不继续演练。
  - 子进程环境采用 build_disaster_cli_env()（最小 OS 白名单 + NODE_ENV=test + SHINIAN_TEST_ROOT），
    彻底剥离默认路径与生产密钥，让 CLI（backup-all.mjs / restore-backup.mjs）再做一次隔离校验。
  - 绝不读写仓库里真实的 db/、backups/、资料目录与生产主密钥。
全部服务端口由系统动态分配空闲端口，通过 /__test/instance 校验身份，绝不按端口强杀未知 PID。
"""
import argparse
import base64
import datetime
import hashlib
import json
import os
import shutil
import socket
import sqlite3
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from contextlib import closing

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from common import Client, Checker, TEST_OWNER_ENV
from test_isolation import (
    TestIsolationError,
    TrustedTestContext,
    allocate_free_port,
    build_clean_os_env,
    build_disaster_cli_env,
    build_isolated_env,
    cleanup_trusted_context,
    create_trusted_test_context,
    generate_instance_id,
    is_port_in_use,
    resolve_approved_temp_base,
    resolve_canonical_path_strict,
    terminate_owned_process_tree,
    validate_test_path_strict,
    validate_test_root_strict,
    verify_test_server_ready,
)

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NODE = shutil.which("node") or "node"
TSX = os.path.join(ROOT, "node_modules", "tsx", "dist", "cli.mjs")
FORBIDDEN_PORTS = {3000, 3100, 3200}

# 真实库位置：只用来做「演练绝不碰它们」的断言，本套件从不读写。
MAIN_DB = os.path.join(ROOT, "db", "shinian.sqlite")
MAIN_CONTROL_DB = os.path.join(ROOT, "db", "control.sqlite")
MAIN_RESOURCE_DIR = os.path.join(ROOT, "db", "resources")
MAIN_MASTER_KEY = os.path.join(ROOT, "db", "master.key")

# 动态分配空闲端口（在 init_workdir() 初始化，彻底杜绝固定端口 3401-3404 冲突与按端口误杀）
PORT_MAIN = 0
PORT_RESTORED = 0
PORT_BUNDLE_SRC = 0
PORT_BUNDLE_RESTORED = 0
BASE_MAIN = ""
BASE_RESTORED = ""
BASE_BUNDLE_SRC = ""
BASE_BUNDLE_RESTORED = ""

STAMP = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
# 模块导入阶段严格零副作用：所有临时目录路径占位，在 init_workdir() 统一经 create_trusted_test_context() 建立。
_TRUSTED_CTX: TrustedTestContext | None = None
WORK_ROOT = ""
WORK_ROOT_REAL = ""
DB_DIR = ""
KEY_DIR = ""
RES_DIR = ""
BACKUP_DIR = ""
RESTORE_DIR = ""
LOG_DIR = ""

SRC_DB = ""
RESTORED_DB = ""
EMPTY_SRC_DB = ""
EMPTY_RESTORED_DB = ""
TARGET_EXISTS_DB = ""
BAD_BACKUP_DB = ""
SCHEMA_LESS_DB = ""
MISSING_BACKUP_DB = ""
OLD_DB = ""
OLD_RESTORED_DB = ""
TEST_OUT = ""
BUNDLE_WORK = ""
TEST_DBS = []

CORE_TABLES = ["captures", "attempts", "attempt_references", "accounts", "mutation_receipts"]
# 本轮新增表：备份/恢复必须保留；旧库（0000–0005）允许缺失，由启动迁移补建。
SCHEDULE_TABLE = "schedule_blocks"
REVIEW_TABLE = "stage_reviews"
RESEARCH_TABLES = ["research_runs", "research_sources", "github_settings"]

c = Checker()
servers = {}
# 每个实例各自的控制库（P2-02）：name -> 路径，start_server 负责写入环境变量。
INSTANCE_CONTROLS = {}


# ---------------------------------------------------------------- 路径隔离（TASK-INFRA-001）
class IsolationError(TestIsolationError):
    """测试数据路径或端口隔离失败：立即失败，不继续演练、不写入任何文件。"""


def real_location(path):
    """解析符号链接 / Windows 目录联接（junction）后的严格实际位置（不回退字面路径）。"""
    try:
        return resolve_canonical_path_strict("演练路径", path)
    except TestIsolationError as exc:
        raise IsolationError(str(exc)) from exc


REPO_ROOT_REAL = os.path.realpath(os.path.abspath(ROOT))

# 仓库里真实的默认数据位置：测试路径一个都不许落进去。
REAL_DATA_GUARDS = (
    ("仓库业务主库 db/shinian.sqlite", MAIN_DB),
    ("仓库控制库 db/control.sqlite", MAIN_CONTROL_DB),
    ("仓库资料目录 db/resources", MAIN_RESOURCE_DIR),
    ("仓库主密钥 db/master.key", MAIN_MASTER_KEY),
    ("仓库备份目录 backups/", os.path.join(ROOT, "backups")),
    ("仓库数据库目录 db/", os.path.join(ROOT, "db")),
)


def _allocate_distinct_ports(count: int) -> list[int]:
    ports: list[int] = []
    used = set(FORBIDDEN_PORTS)
    while len(ports) < count:
        candidate = allocate_free_port("127.0.0.1")
        if candidate >= 1024 and candidate not in used and not is_port_in_use("127.0.0.1", candidate):
            used.add(candidate)
            ports.append(candidate)
    return ports


def init_workdir() -> TrustedTestContext:
    """在任何文件创建或服务启动之前建立独占测试根并分配 4 个互不冲突的空闲端口。"""
    global _TRUSTED_CTX, WORK_ROOT, WORK_ROOT_REAL
    global DB_DIR, KEY_DIR, RES_DIR, BACKUP_DIR, RESTORE_DIR, LOG_DIR
    global SRC_DB, RESTORED_DB, EMPTY_SRC_DB, EMPTY_RESTORED_DB, TARGET_EXISTS_DB
    global BAD_BACKUP_DB, SCHEMA_LESS_DB, MISSING_BACKUP_DB, OLD_DB, OLD_RESTORED_DB
    global TEST_OUT, BUNDLE_WORK, TEST_DBS
    global PORT_MAIN, PORT_RESTORED, PORT_BUNDLE_SRC, PORT_BUNDLE_RESTORED
    global BASE_MAIN, BASE_RESTORED, BASE_BUNDLE_SRC, BASE_BUNDLE_RESTORED

    if _TRUSTED_CTX is not None:
        return _TRUSTED_CTX

    for forbidden_env in ("SHINIAN_TEST_WORKDIR", "SHINIAN_TEST_ROOT"):
        if forbidden_env in os.environ:
            raise IsolationError(
                f"[test-isolation] 拒绝启动：备份恢复演练不允许外部环境变量 {forbidden_env} 覆盖工作根"
                f"（收到 {os.environ.get(forbidden_env)!r}）。本次未创建任何目录、未启动任何服务。"
            )

    try:
        ctx = create_trusted_test_context(
            prefix=f"shinian-backup-restore-{STAMP}-",
            reject_inherited_test_root=True,
            repo_root=ROOT,
        )
    except TestIsolationError as exc:
        raise IsolationError(str(exc)) from exc

    _TRUSTED_CTX = ctx
    WORK_ROOT = ctx.root
    WORK_ROOT_REAL = ctx.root
    DB_DIR = os.path.join(WORK_ROOT_REAL, "db")
    KEY_DIR = ctx.master_key and os.path.dirname(ctx.master_key) or os.path.join(WORK_ROOT_REAL, "keys")
    RES_DIR = ctx.resource_dir
    BACKUP_DIR = ctx.backup_dir
    RESTORE_DIR = ctx.restore_dir
    LOG_DIR = ctx.log_dir

    SRC_DB = os.path.join(DB_DIR, "backup-src.sqlite")
    RESTORED_DB = os.path.join(DB_DIR, "backup-restored.sqlite")
    EMPTY_SRC_DB = os.path.join(DB_DIR, "backup-empty-src.sqlite")
    EMPTY_RESTORED_DB = os.path.join(DB_DIR, "backup-empty-restored.sqlite")
    TARGET_EXISTS_DB = os.path.join(DB_DIR, "backup-target-exists.sqlite")
    BAD_BACKUP_DB = os.path.join(DB_DIR, "backup-bad.sqlite")
    SCHEMA_LESS_DB = os.path.join(DB_DIR, "backup-schema-less.sqlite")
    MISSING_BACKUP_DB = os.path.join(DB_DIR, "backup-missing.sqlite")
    OLD_DB = os.path.join(DB_DIR, "backup-old-0004.sqlite")
    OLD_RESTORED_DB = os.path.join(DB_DIR, "backup-old-restored.sqlite")
    TEST_OUT = os.path.join(BACKUP_DIR, f"_test_backup_restore_{STAMP}")
    BUNDLE_WORK = os.path.join(WORK_ROOT_REAL, "p0-02")
    TEST_DBS[:] = [
        SRC_DB,
        RESTORED_DB,
        EMPTY_SRC_DB,
        EMPTY_RESTORED_DB,
        TARGET_EXISTS_DB,
        BAD_BACKUP_DB,
        SCHEMA_LESS_DB,
        MISSING_BACKUP_DB,
        OLD_DB,
        OLD_RESTORED_DB,
    ]

    p_main, p_restored, p_bsrc, p_brest = _allocate_distinct_ports(4)
    PORT_MAIN = p_main
    PORT_RESTORED = p_restored
    PORT_BUNDLE_SRC = p_bsrc
    PORT_BUNDLE_RESTORED = p_brest
    BASE_MAIN = f"http://127.0.0.1:{PORT_MAIN}"
    BASE_RESTORED = f"http://127.0.0.1:{PORT_RESTORED}"
    BASE_BUNDLE_SRC = f"http://127.0.0.1:{PORT_BUNDLE_SRC}"
    BASE_BUNDLE_RESTORED = f"http://127.0.0.1:{PORT_BUNDLE_RESTORED}"
    return ctx


def _require_ctx() -> TrustedTestContext:
    if _TRUSTED_CTX is None:
        raise IsolationError("[test-isolation] 备份恢复演练隔离工作根尚未初始化（请先调用 init_workdir()）")
    return _TRUSTED_CTX


def assert_isolated(path, label):
    """所有测试数据路径必须落在本次唯一临时根内，且不得指向仓库真实数据位置。"""
    ctx = _require_ctx()
    try:
        return validate_test_path_strict(label, path, ctx.root, repo_root=ROOT)
    except TestIsolationError as exc:
        raise IsolationError(str(exc)) from exc


def assert_not_real_data(path):
    """演练路径绝不能落在仓库真实的 db/ 或资料目录里（保留旧名，语义已加固为全路径白名单）。"""
    assert_isolated(path, "演练路径")


def assert_test_isolation_selftest():
    """演练开始前先自检守卫本身：越界样例必须被拦住，临时根内必须放行。"""
    _require_ctx()
    for sample, label in (
        (os.path.join(ROOT, "db", "shinian.sqlite"), "自检：仓库业务库"),
        (os.path.join(ROOT, "db", "control.sqlite"), "自检：仓库控制库"),
        (os.path.join(ROOT, "backups", "x.sqlite"), "自检：仓库备份目录"),
        (resolve_approved_temp_base(repo_root=ROOT), "自检：临时根之外"),
        (os.path.join(resolve_approved_temp_base(repo_root=ROOT), "shinian-outside-root-selftest.sqlite"), "自检：临时根之外文件"),
    ):
        try:
            assert_isolated(sample, label)
        except IsolationError:
            continue
        raise IsolationError(f"{label} 的路径没有被隔离守卫拦住：{sample}")
    assert_isolated(os.path.join(WORK_ROOT_REAL, "db", "selftest-ok.sqlite"), "自检：临时根内")


def child_env(extra=None):
    """灾备 CLI 最小安全环境契约：最小 OS 白名单 + NODE_ENV=test + SHINIAN_TEST_ROOT，剥离生产配置/密钥。"""
    ctx = _require_ctx()
    return build_disaster_cli_env(ctx, extra=extra, repo_root=ROOT)


def ensure_work_dirs():
    _require_ctx()
    for folder in (DB_DIR, KEY_DIR, RES_DIR, BACKUP_DIR, RESTORE_DIR, LOG_DIR, BUNDLE_WORK):
        assert_isolated(folder, f"工作目录 {os.path.basename(folder)}")
        os.makedirs(folder, exist_ok=True)


def instance_paths(name):
    """每个隔离实例自己的控制库 / 资料目录 / 主密钥（P2-02 的核心修复）。"""
    return {
        "control": os.path.join(DB_DIR, f"control-{name}.sqlite"),
        "resources": os.path.join(RES_DIR, name),
        "master_key": os.path.join(KEY_DIR, f"master-{name}.key"),
    }


def write_master_key(path, seed):
    """写一把确定的主密钥（64 位 hex），便于恢复时核对指纹。"""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(hashlib.sha256(seed.encode("utf-8")).hexdigest())


def remove_db(path):
    """只删除明确的演练库路径（调用方保证不传主库）。"""
    assert_not_real_data(path)
    for suffix in ("", "-wal", "-shm"):
        target = path + suffix
        for attempt in range(12):
            try:
                os.remove(target)
                break
            except FileNotFoundError:
                break
            except PermissionError:
                # 服务刚退出时 Windows 可能短暂占用文件句柄
                if attempt == 11:
                    raise
                time.sleep(0.25)


def connect(path, timeout=15):
    if not str(path).startswith(":"):
        assert_isolated(path, "演练数据库连接")
    conn = sqlite3.connect(path, timeout=timeout)
    conn.row_factory = sqlite3.Row
    return conn


def table_names(path):
    with closing(connect(path)) as conn:
        return {r["name"] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}


def integrity_check(path):
    try:
        with closing(connect(path)) as conn:
            return conn.execute("PRAGMA integrity_check").fetchone()[0]
    except sqlite3.DatabaseError as err:
        return f"ERROR: {err}"


def scalar(path, sql, params=()):
    with closing(connect(path)) as conn:
        row = conn.execute(sql, params).fetchone()
        return row[0] if row else None


def counts(path):
    with closing(connect(path)) as conn:
        tables = {
            r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        result = {
            "captures": conn.execute("SELECT COUNT(*) FROM captures").fetchone()[0],
            "attempts": conn.execute("SELECT COUNT(*) FROM attempts").fetchone()[0],
            "references": conn.execute("SELECT COUNT(*) FROM attempt_references").fetchone()[0],
            "accounts": conn.execute("SELECT COUNT(*) FROM accounts").fetchone()[0],
            "receipts": conn.execute("SELECT COUNT(*) FROM mutation_receipts").fetchone()[0],
        }
        # 旧库没有该表时返回 None，避免把「旧备份缺新表」误判为损坏。
        result["schedules"] = (
            conn.execute("SELECT COUNT(*) FROM schedule_blocks").fetchone()[0]
            if "schedule_blocks" in tables
            else None
        )
        return result


def dump_table(path, table):
    with closing(connect(path)) as conn:
        columns = [r["name"] for r in conn.execute(f"PRAGMA table_info({table})")]
        order = columns[0]
        rows = conn.execute(f"SELECT * FROM {table} ORDER BY {order}").fetchall()
        return columns, [tuple(r) for r in rows]


def file_sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def port_in_use(port):
    return is_port_in_use("127.0.0.1", port)


def rmtree_strict(path, label):
    """删除演练目录；Windows 上文件句柄可能短暂占用，重试后仍失败就明确报错。"""
    if not os.path.exists(path):
        return
    assert_not_real_data(path)
    for attempt in range(10):
        try:
            shutil.rmtree(path)
            return
        except OSError as err:
            if attempt == 9:
                raise RuntimeError(f"无法清理演练目录 {label}: {path}（{err}）。可能有残留演练服务占用文件。")
            time.sleep(0.5)


def start_server(name, port, db_path, paths=None, extra_env=None, log_name=None):
    """启动一个隔离实例并通过 /__test/instance 验证全部 6 项服务身份条件。

    绝不按固定端口查杀未知 PID，绝不凭 HTTP 401 判定就绪。
    """
    ctx = _require_ctx()
    assert os.path.abspath(db_path) != os.path.abspath(MAIN_DB)
    assert_isolated(db_path, "实例业务库")
    owned = paths or instance_paths(name)
    control_db = owned["control"]
    resource_dir = owned["resources"]
    key_file = owned["master_key"]
    assert_isolated(control_db, "实例控制库")
    assert_isolated(resource_dir, "实例资料目录")
    assert_isolated(key_file, "实例主密钥")

    if is_port_in_use("127.0.0.1", port):
        raise RuntimeError(f"端口 {port} 已被占用，拒绝启动或复用未知进程（绝不按端口强杀未知 PID）")

    previous_owner = INSTANCE_CONTROLS.get(control_db)
    if previous_owner is not None and previous_owner != name and previous_owner in servers:
        raise RuntimeError(f"控制库被两个实例并发复用: {control_db} ({previous_owner} / {name})")
    INSTANCE_CONTROLS[control_db] = name
    os.makedirs(resource_dir, exist_ok=True)
    os.makedirs(os.path.dirname(key_file), exist_ok=True)
    os.makedirs(LOG_DIR, exist_ok=True)
    os.makedirs(RESTORE_DIR, exist_ok=True)

    verified_db = assert_isolated(db_path, "实例业务库")
    verified_ctrl = assert_isolated(control_db, "实例控制库")
    verified_res = assert_isolated(resource_dir, "实例资料目录")
    verified_key = assert_isolated(key_file, "实例主密钥")
    verified_backup = assert_isolated(BACKUP_DIR, "实例备份目录")
    verified_restore = assert_isolated(RESTORE_DIR, "实例恢复目录")
    verified_log_dir = assert_isolated(LOG_DIR, "实例日志目录")
    log_path = assert_isolated(os.path.join(verified_log_dir, f"server-{log_name or name}.log"), "实例服务日志")

    inst_ctx = TrustedTestContext(
        root=ctx.root,
        control_db=verified_ctrl,
        tenant_db=verified_db,
        master_key=verified_key,
        resource_dir=verified_res,
        backup_dir=verified_backup,
        restore_dir=verified_restore,
        log_dir=verified_log_dir,
        server_log=log_path,
        owned_by_launcher=False,
    )
    instance_id = generate_instance_id()
    extra = {
        **TEST_OWNER_ENV,
        "PORT": str(port),
        "HOST": "127.0.0.1",
        "SHINIAN_TEST_INSTANCE_ID": instance_id,
    }
    if name == "old_restored":
        extra["SHINIAN_OWNER_USERNAME"] = "旧库升级用户"
    if extra_env:
        extra.update(extra_env)

    env = build_isolated_env(inst_ctx, extra=extra, repo_root=ROOT)
    log_handle = open(log_path, "wb")
    proc = subprocess.Popen(
        [NODE, TSX, os.path.join(ROOT, "src", "server", "index.ts")],
        cwd=ROOT,
        env=env,
        stdout=log_handle,
        stderr=subprocess.STDOUT,
    )
    try:
        identity = verify_test_server_ready(
            proc,
            host="127.0.0.1",
            port=port,
            expected_instance_id=instance_id,
            expected_test_root=ctx.root,
            timeout=40.0,
        )
    except Exception:
        terminate_owned_process_tree(proc, timeout=8.0)
        log_handle.close()
        dump_server_log(log_path)
        raise
    servers[name] = {
        "proc": proc,
        "port": port,
        "log": log_path,
        "handle": log_handle,
        "instance_id": instance_id,
        "identity": identity,
    }
    return proc


def dump_server_log(log_path, tail=30):
    try:
        with open(log_path, "r", encoding="utf-8", errors="replace") as handle:
            lines = handle.read().splitlines()
        print(f"  --- 服务日志 {log_path}（最后 {min(tail, len(lines))} 行）---")
        for line in lines[-tail:]:
            print(f"  | {line}")
        print("  --- 日志结束 ---")
    except OSError as err:
        print(f"  （服务日志不可读: {err!r}）")


def stop_server(name):
    entry = servers.pop(name, None)
    if not entry:
        return
    proc = entry["proc"]
    port = entry["port"]
    terminate_owned_process_tree(proc, timeout=8.0)
    # 只等待自有进程释放端口，绝不按端口查杀未知 PID
    for _ in range(80):
        if not is_port_in_use("127.0.0.1", port):
            break
        time.sleep(0.1)
    handle = entry.get("handle")
    if handle:
        try:
            handle.close()
        except OSError:
            pass


def run_node(args, timeout=180, env_extra=None):
    """跑 node 子进程。环境已剥离回退变量并声明 SHINIAN_TEST_ROOT（双层隔离的第二层）。"""
    p = subprocess.run(
        [NODE] + args,
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
        env=child_env(env_extra),
    )
    return p.returncode, p.stdout, p.stderr


def node_check(script_relative, timeout=120):
    """语法检查只用 node --check。绝不用 node -e "import(...)"：
    正是它让模块末尾无条件的 main() 在没有参数时回退到仓库真实 db/（REAUDIT-009C-01 §7）。"""
    return run_node(["--check", script_relative], timeout=timeout)


def run_backup(db_path, out_dir):
    assert_isolated(db_path, "旧整库备份源库")
    assert_isolated(out_dir, "旧整库备份输出目录")
    return run_node(["scripts/backup.mjs", "--db", db_path, "--out", out_dir])


def run_restore(backup_path, target_path=None):
    assert_isolated(backup_path, "旧整库备份文件")
    args = ["scripts/restore.mjs", "--backup", backup_path]
    if target_path is not None:
        assert_isolated(target_path, "旧整库恢复目标")
        args += ["--target", target_path]
    return run_node(args)


def run_backup_all(out_dir, control_db, tenant_db, resource_dir, key_file, timeout=300, extra=()):
    """P0-02 全量备份：显式传参，绝不依赖进程环境里的默认路径。

    每个路径先过白名单（必须在本次临时根内、不得是仓库默认位置），
    缺参或越界会在起进程之前就抛 IsolationError。
    """
    assert_isolated(out_dir, "备份输出目录 --out")
    assert_isolated(control_db, "控制库 --control")
    assert_isolated(tenant_db, "业务库 --tenant")
    assert_isolated(resource_dir, "资料目录 --resource-dir")
    assert_isolated(key_file, "主密钥 --key-file")
    args = [
        "scripts/backup-all.mjs",
        "--out", out_dir,
        "--control", control_db,
        "--tenant", tenant_db,
        "--resource-dir", resource_dir,
        "--key-file", key_file,
        "--label", "p0-02-drill",
    ]
    args += list(extra)
    return run_node(args, timeout=timeout)


def load_manifest(bundle_dir):
    """读备份清单；不存在或坏掉时返回 {}（让断言自己报错，而不是抛异常打断演练）。"""
    path = os.path.join(bundle_dir, "manifest.json")
    if not os.path.isfile(path):
        return {}
    try:
        with open(path, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, json.JSONDecodeError):
        return {}


def run_restore_bundle(bundle_dir, target_dir, key_file=None, extra=(), timeout=300):
    assert_isolated(bundle_dir, "恢复源备份目录 --bundle")
    assert_isolated(target_dir, "恢复目标目录 --target")
    args = ["scripts/restore-backup.mjs", "--bundle", bundle_dir, "--target", target_dir]
    if key_file:
        assert_isolated(key_file, "恢复主密钥 --master-key-file")
        args += ["--master-key-file", key_file]
    args += list(extra)
    return run_node(args, timeout=timeout)


def single_stdout_line(stdout):
    lines = [ln for ln in stdout.splitlines() if ln.strip()]
    return lines[0] if len(lines) == 1 else None


def migration_names():
    folder = os.path.join(ROOT, "drizzle", "migrations")
    return sorted(f for f in os.listdir(folder) if f.endswith(".sql"))


def insert_saved_stage_review(db_path, capture, attempt, reference):
    """在源库插入一条合法的已保存阶段回顾，供备份/恢复核对。"""
    review_id = f"rev-backup-{STAMP}"
    range_from = int(capture["createdAt"]) - 86400000
    range_to = int(capture["createdAt"]) + 86400000
    saved_at = int(capture["createdAt"]) + 2000
    stats = {
        "capturesCreated": 1,
        "capturesModified": 0,
        "attemptsStarted": 1,
        "attemptsModified": 0,
        "attemptsCurrentlyEnded": 1,
        "resultsRecorded": 1,
        "resultsMissingObservedAt": 0,
        "referencesCreated": 1,
        "totalRecords": 3,
    }
    coverage = {
        "totalRecords": 3,
        "selectedRecords": 3,
        "excludedRecords": 0,
        "selectedChars": 180,
        "maxRecords": 80,
        "maxChars": 16000,
        "withinLimit": True,
        "truncated": False,
        "sectionCounts": {"captures": 1, "attempts": 1, "results": 1, "references": 1, "modifications": 0},
    }
    content = {
        "overview": "备份恢复测试概览：一条念头、一次尝试和一条引用。",
        "attempts": [{"text": "你实际比较了两种 PWM 频率。", "basis": "observation", "sourceIds": [f"attempt:{attempt['id']}"]}],
        "observations": [{"text": "500 Hz 时仍有可见闪烁。", "basis": "observation", "sourceIds": [f"attempt:{attempt['id']}"]}],
        "connections": [{"text": "引用把旧结果带到了新尝试。", "basis": "inference", "sourceIds": [f"reference:{reference['id']}"]}],
        "experiences": [{"text": "下次可先固定其他条件。", "basis": "inference", "sourceIds": [f"attempt:{attempt['id']}"]}],
        "uncertainties": ["只有一次记录。"],
        "insufficientData": False,
        "dataNotes": None,
    }
    sources = [
        {
            "key": f"capture:{capture['id']}",
            "type": "capture",
            "sourceId": capture["id"],
            "captureId": capture["id"],
            "attemptId": None,
            "relatedAttemptId": None,
            "title": capture["rawText"][:60],
            "text": capture["rawText"],
            "resultText": None,
            "outcome": None,
            "state": None,
            "observedAt": None,
            "revision": capture["revision"],
            "captureRevision": capture["revision"],
            "relatedRevision": None,
            "createdAt": capture["createdAt"],
            "updatedAt": capture["updatedAt"],
        },
        {
            "key": f"attempt:{attempt['id']}",
            "type": "attempt",
            "sourceId": attempt["id"],
            "captureId": capture["id"],
            "attemptId": attempt["id"],
            "relatedAttemptId": None,
            "title": attempt["step"][:60],
            "text": attempt["step"],
            "resultText": attempt["resultText"],
            "outcome": attempt["outcome"],
            "state": attempt["state"],
            "observedAt": attempt.get("observedAt"),
            "revision": attempt["revision"],
            "captureRevision": capture["revision"],
            "relatedRevision": None,
            "createdAt": attempt["createdAt"],
            "updatedAt": attempt["updatedAt"],
        },
        {
            "key": f"reference:{reference['id']}",
            "type": "reference",
            "sourceId": reference["id"],
            "captureId": capture["id"],
            "attemptId": reference["fromAttemptId"],
            "relatedAttemptId": reference["toAttemptId"],
            "title": "引用旧结果",
            "text": reference.get("note") or "",
            "resultText": reference.get("snapshotResultText"),
            "outcome": None,
            "state": None,
            "observedAt": None,
            "revision": reference["revision"],
            "captureRevision": capture["revision"],
            "relatedRevision": attempt["revision"],
            "createdAt": reference["createdAt"],
            "updatedAt": reference["createdAt"],
        },
    ]
    with closing(connect(db_path)) as conn:
        conn.execute(
            "INSERT INTO stage_reviews (id, status, range_from, range_to, timezone, range_preset, "
            "stats_json, coverage_json, content_json, sources_json, config_id, config_version, config_name, "
            "model_id, saved_at, created_at, updated_at, finished_at) "
            "VALUES (?, 'succeeded', ?, ?, 'Asia/Shanghai', 'custom', ?, ?, ?, ?, 'default', 1, '备份验证模型', "
            "'fake-backup', ?, ?, ?, ?)",
            (
                review_id,
                range_from,
                range_to,
                json.dumps(stats, ensure_ascii=False),
                json.dumps(coverage, ensure_ascii=False),
                json.dumps(content, ensure_ascii=False),
                json.dumps(sources, ensure_ascii=False),
                saved_at,
                saved_at - 1000,
                saved_at - 1000,
                saved_at,
            ),
        )
        conn.commit()
    return review_id, stats, coverage, content, sources, saved_at


def create_legacy_0004_database(path):
    """创建一个只应用 0000–0004 迁移、含旧业务数据的备份库（模拟旧版本备份）。"""
    remove_db(path)
    folder = os.path.join(ROOT, "drizzle", "migrations")
    files = [f for f in migration_names() if f < "0005"]
    with closing(sqlite3.connect(path)) as conn:
        conn.execute(
            "CREATE TABLE _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)"
        )
        for name in files:
            with open(os.path.join(folder, name), "r", encoding="utf-8") as fh:
                sql = fh.read()
            for stmt in sql.split("--> statement-breakpoint"):
                stmt = stmt.strip()
                if stmt:
                    conn.execute(stmt)
            conn.execute(
                "INSERT INTO _migrations (name, applied_at) VALUES (?, ?)",
                (name, 1700000000000 + len(files)),
            )
        now_ms = 1700000000000
        conn.execute(
            "INSERT INTO accounts (id, username, created_at) VALUES ('user-old-backup', '旧库升级用户', ?)",
            (now_ms,),
        )
        conn.execute(
            "INSERT INTO captures (id, raw_text, revision, created_at, updated_at, archived_at) "
            "VALUES ('cap-old-backup', '旧库里的念头：PWM 低占空比时 LED 会闪', 1, ?, ?, NULL)",
            (now_ms, now_ms),
        )
        conn.execute(
            "INSERT INTO attempts (id, capture_id, step, state, result_text, outcome, source_url, "
            "observed_at, revision, created_at, updated_at) "
            "VALUES ('att-old-backup', 'cap-old-backup', '旧库里的尝试：比较频率', 'done', "
            "'旧库里的结果：500 Hz 仍闪烁', 'failure', NULL, ?, 1, ?, ?)",
            (now_ms + 1000, now_ms + 1000, now_ms + 1000),
        )
        conn.execute(
            "INSERT INTO attempt_references (id, from_attempt_id, to_attempt_id, revision, note, "
            "snapshot_result_text, snapshot_revision, created_at) "
            "VALUES ('ref-old-backup', 'att-old-backup', 'att-old-backup', 1, NULL, NULL, 1, ?)",
            (now_ms + 2000,),
        )
        conn.commit()


# ---------------------------------------------------------------- 并发写线程
class Writer(threading.Thread):
    """持续通过 HTTP 写入 念头→尝试→尝试→引用，仅供备份并发演练。"""

    def __init__(self, base, tag):
        super().__init__(daemon=True)
        self.base = base
        self.tag = tag
        self.stop_event = threading.Event()
        self.intervals = []
        self.errors = []
        self.iterations = 0
        self.client = Client(base)
        self.client.login()

    def run(self):
        i = 0
        while not self.stop_event.is_set():
            t0 = time.monotonic()
            try:
                status, res = self.client.post(
                    "/api/captures", {"rawText": f"并发写入 {i} [{self.tag}]"}
                )
                if status != 200:
                    raise RuntimeError(f"capture {status} {res}")
                cap = res["capture"]
                status, res = self.client.post(
                    f"/api/captures/{cap['id']}/attempts",
                    {
                        "step": f"并发尝试 A {i} [{self.tag}]",
                        "state": "done",
                        "resultText": f"并发结果 A {i} [{self.tag}]",
                        "operationId": f"conc-a-{self.tag}-{i}",
                    },
                )
                if status != 200:
                    raise RuntimeError(f"attemptA {status} {res}")
                a1 = res["attempt"]
                status, res = self.client.post(
                    f"/api/captures/{cap['id']}/attempts",
                    {
                        "step": f"并发尝试 B {i} [{self.tag}]",
                        "state": "todo",
                        "operationId": f"conc-b-{self.tag}-{i}",
                    },
                )
                if status != 200:
                    raise RuntimeError(f"attemptB {status} {res}")
                a2 = res["attempt"]
                status, res = self.client.post(
                    f"/api/attempts/{a2['id']}/references",
                    {
                        "toId": a1["id"],
                        "note": f"并发引用 {i} [{self.tag}]",
                        "operationId": f"conc-r-{self.tag}-{i}",
                    },
                )
                if status != 200:
                    raise RuntimeError(f"reference {status} {res}")
                self.intervals.append((t0, time.monotonic()))
                self.iterations += 1
                i += 1
            except Exception as err:  # 终止瞬间的请求失败记录但不阻断
                self.errors.append(repr(err))
                time.sleep(0.02)


class ResourceWriter(threading.Thread):
    """备份并发演练用：持续创建文本资料（无本地原件 → 清单里应为 no_attachment）。

    说明：上传 PDF 会按 content_hash 去重，同样的字节不会产生新行，所以并发新增资料用
    「文本资料」这条真实产品路径；PDF 原件的哈希一致性另有专项断言。
    """

    def __init__(self, base, tag):
        super().__init__(daemon=True)
        self.base = base
        self.tag = tag
        self.stop_event = threading.Event()
        self.errors = []
        self.iterations = 0
        self.client = Client(base)
        self.client.login()

    def run(self):
        i = 0
        while not self.stop_event.is_set():
            try:
                status, res = self.client.post(
                    "/api/resources",
                    {
                        "title": f"并发资料 {i} [{self.tag}]",
                        "text": f"并发期间写入的资料正文 {i} [{self.tag}]，用于检验备份是否是一致恢复点。",
                        "resourceType": "text",
                    },
                )
                if status not in (200, 201):
                    raise RuntimeError(f"resource {status} {res}")
                self.iterations += 1
                i += 1
            except Exception as err:  # 终止瞬间的失败记录但不阻断
                self.errors.append(repr(err))
                time.sleep(0.02)


# ---------------------------------------------------------------- 主流程
def run_legacy_suite():
    c.check(
        "演练库均不是主库 db/shinian.sqlite",
        all(os.path.abspath(p) != os.path.abspath(MAIN_DB) for p in TEST_DBS),
    )
    c.check(
        "演练路径全部位于临时工作目录，且不在仓库真实 db/ 与 backups/ 下",
        all(os.path.abspath(p).startswith(os.path.abspath(WORK_ROOT) + os.sep) for p in TEST_DBS)
        and all(
            not os.path.abspath(p).startswith(os.path.abspath(os.path.join(ROOT, "db")) + os.sep)
            for p in TEST_DBS
        ),
        WORK_ROOT,
    )

    for port in (PORT_MAIN, PORT_RESTORED):
        if is_port_in_use("127.0.0.1", port):
            print(f"FAIL  端口 {port} 已被占用；演练绝不按端口终止未知进程，终止。")
            return 2

    ensure_work_dirs()
    for path in TEST_DBS:
        remove_db(path)
    rmtree_strict(TEST_OUT, "旧套件备份目录")

    # =========================================================== 1. 造数据
    print("\n### 1. 启动 3401 演练服务并写入数据")
    start_server("main", PORT_MAIN, SRC_DB)
    client = Client(BASE_MAIN)
    body = client.login()
    c.check("3401 服务就绪并可登录", body.get("ok") is True, str(body))

    status, res = client.post("/api/captures", {"rawText": "PWM 低占空比时 LED 会闪 [backup-test]"})
    c.check("创建念头 A", status == 200, str(res))
    cap_a = res["capture"]

    status, res = client.post(
        f"/api/captures/{cap_a['id']}/attempts",
        {
            "step": "比较两种 PWM 频率 [backup-test]",
            "state": "done",
            "resultText": "500 Hz 时仍有可见闪烁，2 kHz 时肉眼未见闪烁 [snap-v1]",
            "outcome": "failure",
            "operationId": f"bt-att-a-{STAMP}",
        },
    )
    c.check("创建尝试 A1", status == 200, str(res))
    att_a1 = res["attempt"]
    observed_at = 1700000000123
    status, res = client.patch(
        f"/api/attempts/{att_a1['id']}",
        {
            "state": "done",
            "resultText": "500 Hz 时仍有可见闪烁，2 kHz 时肉眼未见闪烁 [snap-v1]",
            "outcome": "failure",
            "observedAt": observed_at,
            "revision": att_a1["revision"],
        },
    )
    c.check("记录 A1 结果与固定 observedAt", status == 200, str(res))
    c.check("A1 observedAt 精确写入", res["attempt"]["observedAt"] == observed_at)
    att_a1 = res["attempt"]
    c.check("A1 revision 递增到 2", att_a1["revision"] == 2)

    status, res = client.post("/api/captures", {"rawText": "调光时想避免肉眼可见闪烁 [backup-test]"})
    c.check("创建念头 B", status == 200)
    cap_b = res["capture"]

    status, res = client.post(
        f"/api/captures/{cap_a['id']}/links",
        {
            "toCaptureId": cap_b["id"],
            "note": "同一个闪烁问题的前后记录 [backup-test]",
            "operationId": f"bt-link-{STAMP}",
        },
    )
    c.check("创建念头关联 A→B", status == 200, str(res))
    cap_link = (res or {}).get("link") or {}
    c.check("关联使用稳定 ID", bool(cap_link.get("id")), str(cap_link))

    status, res = client.post(
        f"/api/captures/{cap_b['id']}/attempts",
        {"step": "按旧结论选 2 kHz 试调光 [backup-test]", "state": "in_progress", "operationId": f"bt-att-b-{STAMP}"},
    )
    c.check("创建尝试 B1", status == 200)
    att_b1 = res["attempt"]

    status, res = client.post(
        f"/api/attempts/{att_b1['id']}/references",
        {
            "toId": att_a1["id"],
            "note": "先按 2 kHz 继续验证调光 [backup-test]",
            "operationId": f"bt-ref-{STAMP}",
        },
    )
    c.check("创建引用 B1 → A1", status == 200, str(res))
    ref = res["reference"]
    c.check("引用快照版本 = 2", ref["snapshotRevision"] == 2)
    c.check(
        "引用快照文本 = v1",
        ref["snapshotResultText"] == "500 Hz 时仍有可见闪烁，2 kHz 时肉眼未见闪烁 [snap-v1]",
        str(ref),
    )

    status, res = client.patch(
        f"/api/attempts/{att_a1['id']}",
        {
            "resultText": "500 Hz 时仍有可见闪烁，2 kHz 时肉眼未见闪烁 [snap-v1]（复测确认）[snap-v2]",
            "outcome": "success",
            "revision": att_a1["revision"],
        },
    )
    c.check("修改来源结果制造旧快照", status == 200, str(res))
    att_a1 = res["attempt"]
    c.check("A1 revision 递增到 3", att_a1["revision"] == 3)

    status, res = client.get(f"/api/attempts/{att_b1['id']}/references")
    live_ref = res["fromRefs"][0]
    c.check("备份前 updatedSinceSnapshot = true", live_ref["source"]["updatedSinceSnapshot"] is True)

    status, res = client.post(f"/api/captures/{cap_a['id']}/archive", {})
    c.check("归档念头 A", status == 200 and res["capture"]["archivedAt"] is not None, str(res))

    status, res = client.get("/api/captures")
    c.check("默认列表不含已归档 A", all(x["id"] != cap_a["id"] for x in res["captures"]))
    status, res = client.get("/api/captures?archived=1")
    c.check("archived=1 列表含 A", any(x["id"] == cap_a["id"] for x in res["captures"]))

    # ---------- 阶段回顾：直接写入一条合法已保存记录（不依赖假模型） ----------
    review_id, review_stats, review_coverage, review_content, review_sources, review_saved_at = insert_saved_stage_review(
        SRC_DB, cap_a, att_a1, ref
    )
    c.check("源库 stage_reviews 表已创建", "stage_reviews" in table_names(SRC_DB))
    c.check(
        "源库已写入 1 条已保存回顾",
        scalar(SRC_DB, "SELECT COUNT(*) FROM stage_reviews WHERE saved_at IS NOT NULL") == 1,
        str(scalar(SRC_DB, "SELECT COUNT(*) FROM stage_reviews")),
    )

    # ---------- 日程安排：通过 API 创建 1 条 active + 1 条 cancelled ----------
    status, res = client.post(
        f"/api/attempts/{att_b1['id']}/schedules",
        {
            "date": "2027-06-20",
            "startTime": "10:00",
            "endTime": "11:00",
            "timezone": "Asia/Shanghai",
            "note": "备份演练：未来安排",
            "operationId": f"bt-sch-a-{STAMP}",
        },
    )
    c.check("源库创建日程 A（active）", status in (200, 201), f"{status} {res}")
    backup_schedule_a = (res or {}).get("schedule") or {}
    status, res = client.post(
        f"/api/attempts/{att_b1['id']}/schedules",
        {
            "date": "2027-06-21",
            "startTime": "14:00",
            "endTime": "15:00",
            "timezone": "Asia/Shanghai",
            "note": "备份演练：待取消安排",
            "operationId": f"bt-sch-b-{STAMP}",
        },
    )
    c.check("源库创建日程 B", status in (200, 201), f"{status} {res}")
    backup_schedule_b = (res or {}).get("schedule") or {}
    status, res = client.post(
        f"/api/schedules/{backup_schedule_b['id']}/cancel",
        {"revision": backup_schedule_b.get("revision")},
    )
    c.check(
        "源库取消日程 B",
        status == 200 and ((res or {}).get("schedule") or {}).get("status") == "cancelled",
        f"{status} {res}",
    )
    backup_schedule_b = (res or {}).get("schedule") or backup_schedule_b
    c.check("源库 schedule_blocks 表已创建", SCHEDULE_TABLE in table_names(SRC_DB), str(sorted(table_names(SRC_DB))))
    c.check(
        "源库有 2 条日程（1 active + 1 cancelled）",
        scalar(SRC_DB, "SELECT COUNT(*) FROM schedule_blocks") == 2
        and scalar(SRC_DB, "SELECT COUNT(*) FROM schedule_blocks WHERE status='active'") == 1,
        str(scalar(SRC_DB, "SELECT COUNT(*) FROM schedule_blocks")),
    )

    live_counts = counts(SRC_DB)
    c.check(
        "源库业务计数符合预期",
        live_counts["captures"] == 2 and live_counts["attempts"] == 2 and live_counts["references"] == 1,
        str(live_counts),
    )

    # ---------- 完整下一步行动：attempt + reference + schedule ----------
    status, res = client.get(f"/api/reviews/{review_id}/next-action-preview?experienceIndex=0")
    c.check("源库已保存回顾可预览下一步行动", status == 200, f"{status} {str(res)[:400]}")
    next_preview = res or {}
    next_defaults = next_preview.get("defaults") or {}
    next_capture = next(
        (x for x in next_preview.get("captures") or [] if x.get("id") == next_defaults.get("captureId")),
        None,
    )
    next_action_schedule_day = "2027-06-23"
    status, res = client.post(
        f"/api/reviews/{review_id}/next-actions",
        {
            "captureId": next_defaults.get("captureId"),
            "captureRevision": (next_capture or {}).get("revision"),
            "experienceIndex": 0,
            "title": "备份演练：按回顾经验复测 2 kHz",
            "description": "固定其他条件，只改变频率。",
            "estimatedMinutes": 20,
            "contextToken": next_preview.get("contextToken"),
            "operationId": f"bt-next-action-{STAMP}",
            "schedule": {
                "date": next_action_schedule_day,
                "endDate": next_action_schedule_day,
                "startTime": "09:00",
                "endTime": "09:30",
                "timezone": "Asia/Shanghai",
                "note": "备份演练：下一步行动日程",
            },
        },
    )
    c.check("源库创建完整下一步行动（201）", status == 201, f"{status} {str(res)[:500]}")
    next_action = (res or {}).get("nextAction") or {}
    next_action_id = next_action.get("id")
    next_action_schedule = (next_action.get("schedules") or [{}])[0]
    c.check(
        "下一步行动字段/来源/日程正确",
        next_action.get("origin") == "review_next_action"
        and next_action.get("sourceReviewId") == review_id
        and next_action.get("sourceExperienceIndex") == 0
        and next_action.get("sourceAttemptId") == att_a1["id"]
        and next_action.get("sourceAttemptRevision") == att_a1["revision"]
        and next_action.get("description") == "固定其他条件，只改变频率。"
        and next_action.get("estimatedMinutes") == 20
        and len(next_action.get("schedules") or []) == 1,
        str(next_action)[:500],
    )
    live_counts = counts(SRC_DB)
    c.check(
        "源库业务计数含下一步行动（attempt+reference+schedule）",
        live_counts["captures"] == 2
        and live_counts["attempts"] == 3
        and live_counts["references"] == 2
        and live_counts["schedules"] == 3,
        str(live_counts),
    )
    c.check(
        "源库下一步行动来源引用已建立",
        scalar(
            SRC_DB,
            "SELECT COUNT(*) FROM attempt_references WHERE from_attempt_id = ? AND to_attempt_id = ? "
            "AND snapshot_revision = ?",
            (next_action_id, att_a1["id"], att_a1["revision"]),
        )
        == 1,
        str(next_action_id),
    )
    c.check(
        "源库下一步行动日程已建立",
        scalar(
            SRC_DB,
            "SELECT COUNT(*) FROM schedule_blocks WHERE id = ? AND attempt_id = ? AND status = 'active'",
            (next_action_schedule.get("id"), next_action_id),
        )
        == 1,
        str(next_action_schedule),
    )

    # =========================================================== 2. 备份
    print("\n### 2. 在线备份（3401 服务保持运行，WAL 未 checkpoint）")
    rc, stdout, stderr = run_backup(SRC_DB, TEST_OUT)
    c.check("backup.mjs 退出码 0", rc == 0, stderr[-800:])
    backup_path = single_stdout_line(stdout)
    c.check("stdout 只有一行且为备份路径", backup_path is not None, repr(stdout))
    if backup_path is None:
        backup_path = os.path.join(TEST_OUT, "missing.sqlite")
    c.check("stdout 路径为绝对路径", os.path.isabs(backup_path), backup_path)
    c.check("备份文件存在", os.path.isfile(backup_path))
    name = os.path.basename(backup_path)
    pattern_ok = (
        name.startswith("shinian-backup-")
        and name.endswith(".sqlite")
        and len(name) == len("shinian-backup-YYYYMMDD-HHmmss.sqlite")
    )
    c.check("文件名含时间戳（shinian-backup-YYYYMMDD-HHmmss.sqlite）", pattern_ok, name)
    c.check("备份文件非空", os.path.getsize(backup_path) > 0)
    c.check("备份 integrity_check = ok", integrity_check(backup_path) == "ok")
    backup_tables = table_names(backup_path)
    c.check("备份含全部核心表", all(t in backup_tables for t in CORE_TABLES), str(sorted(backup_tables)))
    c.check("备份含 _migrations 表", "_migrations" in backup_tables)
    c.check("备份含 stage_reviews 表", "stage_reviews" in backup_tables, str(sorted(backup_tables)))
    c.check("备份含 schedule_blocks 表", SCHEDULE_TABLE in backup_tables, str(sorted(backup_tables)))
    c.check("备份含 GitHub 研究表", all(t in backup_tables for t in RESEARCH_TABLES), str(sorted(backup_tables)))
    c.check(
        "备份包含已保存阶段回顾",
        scalar(backup_path, "SELECT COUNT(*) FROM stage_reviews WHERE id = ? AND saved_at IS NOT NULL", (review_id,)) == 1,
    )
    c.check(
        "备份包含 3 条日程且时间/状态正确",
        scalar(backup_path, "SELECT COUNT(*) FROM schedule_blocks") == 3
        and scalar(
            backup_path,
            "SELECT COUNT(*) FROM schedule_blocks WHERE id = ? AND starts_at = ? AND ends_at = ? AND status = 'active'",
            (backup_schedule_a.get("id"), backup_schedule_a.get("startsAt"), backup_schedule_a.get("endsAt")),
        )
        == 1
        and scalar(
            backup_path,
            "SELECT COUNT(*) FROM schedule_blocks WHERE id = ? AND status = 'cancelled' AND cancelled_at IS NOT NULL",
            (backup_schedule_b.get("id"),),
        )
        == 1,
        str(scalar(backup_path, "SELECT COUNT(*) FROM schedule_blocks")),
    )
    backup_attempt_columns = {
        r[1] for r in connect(backup_path).execute("PRAGMA table_info(attempts)").fetchall()
    }
    c.check(
        "备份 attempts 含下一步行动 7 个新增列",
        {
            "origin",
            "action_description",
            "estimated_minutes",
            "source_review_id",
            "source_experience_index",
            "source_attempt_id",
            "source_attempt_revision",
        }
        <= backup_attempt_columns,
        str(sorted(backup_attempt_columns)),
    )
    c.check(
        "备份保留下一步行动 attempt 字段",
        scalar(
            backup_path,
            "SELECT COUNT(*) FROM attempts WHERE id = ? AND origin = 'review_next_action' "
            "AND action_description = '固定其他条件，只改变频率。' AND estimated_minutes = 20 "
            "AND source_review_id = ? AND source_experience_index = 0 "
            "AND source_attempt_id = ? AND source_attempt_revision = ?",
            (next_action_id, review_id, att_a1["id"], att_a1["revision"]),
        )
        == 1,
        str(next_action_id),
    )
    c.check(
        "备份保留下一步行动来源引用与日程",
        scalar(
            backup_path,
            "SELECT COUNT(*) FROM attempt_references WHERE from_attempt_id = ? AND to_attempt_id = ?",
            (next_action_id, att_a1["id"]),
        )
        == 1
        and scalar(
            backup_path,
            "SELECT COUNT(*) FROM schedule_blocks WHERE id = ? AND attempt_id = ? AND status = 'active'",
            (next_action_schedule.get("id"), next_action_id),
        )
        == 1,
        f"{next_action_id} / {next_action_schedule.get('id')}",
    )
    stored_migrations = [
        r[0] for r in connect(backup_path).execute("SELECT name FROM _migrations ORDER BY name").fetchall()
    ]
    c.check(
        "备份迁移记录齐全且可识别",
        len(stored_migrations) >= 3 and all(m in migration_names() for m in stored_migrations),
        str(stored_migrations),
    )
    c.check(
        "备份迁移记录含 0008_research",
        any("0008_research" in name for name in stored_migrations),
        str(stored_migrations),
    )
    backup_counts = counts(backup_path)
    c.check("备份记录数与源库一致", backup_counts == live_counts, f"{backup_counts} vs {live_counts}")
    print(f"  备份文件: {backup_path} ({os.path.getsize(backup_path)} 字节)")
    print(f"  备份计数: {backup_counts}")

    # =========================================================== 3. 同秒命名
    print("\n### 3. 同秒冲突追加 -1，且不覆盖已有文件")
    collision_dir = os.path.join(TEST_OUT, "collision")
    os.makedirs(collision_dir, exist_ok=True)
    collision_ok = False
    collision_detail = ""
    for _ in range(8):
        stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
        placeholder = os.path.join(collision_dir, f"shinian-backup-{stamp}.sqlite")
        if os.path.exists(placeholder):
            time.sleep(0.05)
            continue
        with open(placeholder, "wb") as f:
            f.write(b"PLACEHOLDER-DO-NOT-OVERWRITE")
        try:
            rc2, stdout2, stderr2 = run_backup(SRC_DB, collision_dir)
            produced = single_stdout_line(stdout2)
            if rc2 == 0 and produced and os.path.basename(produced) == f"shinian-backup-{stamp}-1.sqlite":
                with open(placeholder, "rb") as f:
                    untouched = f.read() == b"PLACEHOLDER-DO-NOT-OVERWRITE"
                collision_ok = untouched and os.path.isfile(produced)
                collision_detail = os.path.basename(produced)
                break
            collision_detail = f"rc={rc2} out={produced!r} err={stderr2[-300:]!r}"
        finally:
            if not collision_ok:
                try:
                    os.remove(placeholder)
                except FileNotFoundError:
                    pass
            # 清理跨秒产生的额外备份
            for f in os.listdir(collision_dir):
                if f != os.path.basename(placeholder) and f.startswith("shinian-backup-"):
                    try:
                        os.remove(os.path.join(collision_dir, f))
                    except OSError:
                        pass
        if collision_ok:
            break
    c.check("同秒备份生成 -1 后缀且占位文件未被覆盖", collision_ok, collision_detail)

    # =========================================================== 4. 恢复并比对
    print("\n### 4. 恢复到一个全新路径，并逐表比对")
    rc, stdout, stderr = run_restore(backup_path, RESTORED_DB)
    c.check("restore.mjs 退出码 0", rc == 0, stderr[-1200:])
    restored_path = single_stdout_line(stdout)
    c.check("restore stdout 只有目标绝对路径", restored_path == os.path.abspath(RESTORED_DB), repr(stdout))
    c.check("恢复目标文件存在", os.path.isfile(RESTORED_DB))
    c.check("恢复目标 integrity_check = ok", integrity_check(RESTORED_DB) == "ok")
    restored_tables = table_names(RESTORED_DB)
    c.check("恢复目标含全部核心表", all(t in restored_tables for t in CORE_TABLES))
    c.check("恢复目标含 _migrations 表", "_migrations" in restored_tables)
    c.check("恢复目标含 stage_reviews 表", "stage_reviews" in restored_tables, str(sorted(restored_tables)))
    c.check("恢复目标含 schedule_blocks 表", SCHEDULE_TABLE in restored_tables, str(sorted(restored_tables)))
    c.check("恢复目标含 GitHub 研究表", all(t in restored_tables for t in RESEARCH_TABLES), str(sorted(restored_tables)))
    c.check(
        "恢复目标包含已保存阶段回顾",
        scalar(RESTORED_DB, "SELECT COUNT(*) FROM stage_reviews WHERE id = ? AND saved_at IS NOT NULL", (review_id,)) == 1,
    )
    c.check(
        "恢复目标包含 3 条日程（2 active + 1 cancelled）",
        scalar(RESTORED_DB, "SELECT COUNT(*) FROM schedule_blocks") == 3
        and scalar(RESTORED_DB, "SELECT COUNT(*) FROM schedule_blocks WHERE status = 'active'") == 2
        and scalar(RESTORED_DB, "SELECT COUNT(*) FROM schedule_blocks WHERE status = 'cancelled'") == 1,
        str(scalar(RESTORED_DB, "SELECT COUNT(*) FROM schedule_blocks")),
    )
    tables_identical = True
    diff_detail = ""
    compare_tables = CORE_TABLES + ["_migrations"]
    if "stage_reviews" in restored_tables:
        compare_tables.append("stage_reviews")
    if SCHEDULE_TABLE in restored_tables:
        compare_tables.append(SCHEDULE_TABLE)
    for table in compare_tables:
        if dump_table(backup_path, table) != dump_table(RESTORED_DB, table):
            tables_identical = False
            diff_detail = table
            break
    c.check("备份与恢复库业务表 + 迁移表 + 回顾表 + 日程表逐行一致", tables_identical, diff_detail)
    print(f"  恢复文件: {RESTORED_DB} ({os.path.getsize(RESTORED_DB)} 字节)")

    # =========================================================== 5. 恢复库 API 核对
    print("\n### 5. 启动 3402 恢复库，核对原文/状态/结果/observedAt/归档/引用快照")
    start_server("restored", PORT_RESTORED, RESTORED_DB)
    rc_client = Client(BASE_RESTORED)
    body = rc_client.login()
    c.check("3402 恢复库可登录（accounts 已恢复）", body.get("ok") is True, str(body))

    status, res = rc_client.get(f"/api/reviews/{review_id}")
    restored_review = (res or {}).get("review") or {}
    c.check("恢复后阶段回顾详情可读", status == 200 and restored_review.get("id") == review_id, f"{status} {res}")
    c.check(
        "恢复后回顾 range/content/savedAt 保留",
        restored_review.get("status") == "succeeded"
        and restored_review.get("savedAt") == review_saved_at
        and restored_review.get("range", {}).get("from") == review_saved_at - 2000 - 86400000
        and restored_review.get("range", {}).get("to") == review_saved_at - 2000 + 86400000
        and (restored_review.get("content") or {}).get("overview") == review_content["overview"],
        str(restored_review)[:500],
    )
    c.check(
        "恢复后回顾 sources 完整且来源存在",
        len(restored_review.get("sources") or []) == len(review_sources)
        and all(s.get("exists") is True and s.get("deleted") is False for s in restored_review.get("sources") or []),
        str(restored_review.get("sources"))[:400],
    )
    status, listing = rc_client.get("/api/reviews?limit=50")
    c.check(
        "恢复后已保存回顾出现在列表",
        status == 200 and any(x.get("id") == review_id for x in (listing or {}).get("reviews") or []),
        f"{status} {listing}",
    )

    # ---------- 恢复后下一步行动 / 来源 / 日程 / 导出 ----------
    status, res = rc_client.get(f"/api/next-actions/{next_action_id}")
    restored_action = (res or {}).get("action") or {}
    c.check(
        "恢复后下一步行动详情可读",
        status == 200 and restored_action.get("id") == next_action_id,
        f"{status} {str(res)[:500]}",
    )
    c.check(
        "恢复后行动标题/说明/耗时/来源字段保留",
        restored_action.get("title") == "备份演练：按回顾经验复测 2 kHz"
        and restored_action.get("description") == "固定其他条件，只改变频率。"
        and restored_action.get("estimatedMinutes") == 20
        and restored_action.get("origin") == "review_next_action"
        and restored_action.get("sourceReviewId") == review_id
        and restored_action.get("sourceExperienceIndex") == 0
        and restored_action.get("sourceAttemptId") == att_a1["id"]
        and restored_action.get("sourceAttemptRevision") == att_a1["revision"],
        str(restored_action)[:600],
    )
    c.check(
        "恢复后行动来源尝试仍存在且未删除",
        len(restored_action.get("sources") or []) == 1
        and (restored_action.get("sources") or [{}])[0].get("attemptId") == att_a1["id"]
        and (restored_action.get("sources") or [{}])[0].get("deleted") is False
        and (restored_action.get("sources") or [{}])[0].get("changed") is False,
        str(restored_action.get("sources"))[:400],
    )
    status, res = rc_client.get(f"/api/reviews/{review_id}/next-actions")
    c.check(
        "恢复后回顾行动列表包含下一步行动",
        status == 200 and any(x.get("id") == next_action_id for x in (res or {}).get("actions") or []),
        f"{status} {str(res)[:400]}",
    )
    status, res = rc_client.get(f"/api/attempts/{next_action_id}/references")
    restored_action_refs = (res or {}).get("fromRefs") or []
    c.check(
        "恢复后行动来源引用与快照版本保留",
        status == 200
        and len(restored_action_refs) == 1
        and restored_action_refs[0].get("toAttemptId") == att_a1["id"]
        and restored_action_refs[0].get("snapshotRevision") == att_a1["revision"],
        f"{status} {str(res)[:500]}",
    )
    status, res = rc_client.get(f"/api/attempts/{next_action_id}/schedules")
    restored_action_schedules = (res or {}).get("schedules") or []
    c.check(
        "恢复后行动日程保留（active 且时间一致）",
        status == 200
        and len(restored_action_schedules) == 1
        and restored_action_schedules[0].get("id") == next_action_schedule.get("id")
        and restored_action_schedules[0].get("startsAt") == next_action_schedule.get("startsAt")
        and restored_action_schedules[0].get("endsAt") == next_action_schedule.get("endsAt")
        and restored_action_schedules[0].get("status") == "active"
        and restored_action_schedules[0].get("timezone") == "Asia/Shanghai",
        f"{status} {str(res)[:500]}",
    )
    status, res = rc_client.get(f"/api/captures/{cap_a['id']}/links")
    restored_links = (res or {}).get("out") or []
    c.check(
        "恢复后念头关联 A→B 完整保留（稳定 ID / 方向 / 说明）",
        status == 200
        and any(
            x.get("id") == cap_link.get("id")
            and x.get("toCaptureId") == cap_b["id"]
            and x.get("note") == "同一个闪烁问题的前后记录 [backup-test]"
            for x in restored_links
        ),
        f"{status} {str(res)[:500]}",
    )
    status, res = rc_client.get(f"/api/captures/{cap_b['id']}/links")
    restored_backlinks = (res or {}).get("in") or []
    c.check(
        "恢复后反链 A→B 仍从同一关系读取",
        status == 200 and any(x.get("id") == cap_link.get("id") for x in restored_backlinks),
        f"{status} {str(res)[:500]}",
    )
    status, export_res = rc_client.get("/api/export")
    restored_export = export_res or {}
    restored_attempts = {
        x.get("id"): x for x in ((restored_export.get("data") or {}).get("attempts") or [])
    }
    restored_export_action = restored_attempts.get(next_action_id) or {}
    c.check(
        "恢复库导出 schemaVersion>=6、行动字段完整且经验三表存在",
        status == 200
        and restored_export.get("schemaVersion") in (6, 7, 8)
        and isinstance((restored_export.get("data") or {}).get("experienceNotes"), list)
        and isinstance((restored_export.get("data") or {}).get("experienceSources"), list)
        and isinstance((restored_export.get("data") or {}).get("experienceAttempts"), list)
        and restored_export_action.get("origin") == "review_next_action"
        and restored_export_action.get("actionDescription") == "固定其他条件，只改变频率。"
        and restored_export_action.get("estimatedMinutes") == 20
        and restored_export_action.get("sourceReviewId") == review_id
        and restored_export_action.get("sourceExperienceIndex") == 0
        and restored_export_action.get("sourceAttemptId") == att_a1["id"]
        and restored_export_action.get("sourceAttemptRevision") == att_a1["revision"],
        f"{status} {str(restored_export_action)[:600]}",
    )
    exported_links = (restored_export.get("data") or {}).get("captureLinks") or []
    c.check(
        "恢复库导出的 captureLinks 含 A→B 关联",
        any(
            x.get("id") == cap_link.get("id")
            and x.get("fromCaptureId") == cap_a["id"]
            and x.get("toCaptureId") == cap_b["id"]
            for x in exported_links
        ),
        str(exported_links)[:500],
    )

    # ---------- 恢复后日程读取 / 改备注 / 新增安排 ----------
    status, res = rc_client.get(f"/api/attempts/{att_b1['id']}/schedules")
    restored_schedules = (res or {}).get("schedules") or []
    c.check(
        "恢复后日程列表可读且含 2 条（含 cancelled 历史）",
        status == 200 and len(restored_schedules) == 2,
        f"{status} {res}",
    )
    restored_a = next((x for x in restored_schedules if x.get("id") == backup_schedule_a.get("id")), None)
    restored_b = next((x for x in restored_schedules if x.get("id") == backup_schedule_b.get("id")), None)
    c.check(
        "恢复后日程时间/时区/关联保持不变",
        bool(restored_a)
        and restored_a.get("startsAt") == backup_schedule_a.get("startsAt")
        and restored_a.get("endsAt") == backup_schedule_a.get("endsAt")
        and restored_a.get("timezone") == "Asia/Shanghai"
        and (restored_a.get("attempt") or {}).get("id") == att_b1["id"]
        and (restored_a.get("capture") or {}).get("id") == cap_b["id"],
        str(restored_a),
    )
    c.check(
        "恢复后 cancelled 日程状态保留",
        bool(restored_b) and restored_b.get("status") == "cancelled" and isinstance(restored_b.get("cancelledAt"), int),
        str(restored_b),
    )
    status, res = rc_client.patch(
        f"/api/schedules/{backup_schedule_a['id']}",
        {
            "date": "2027-06-20",
            "startTime": "10:00",
            "endTime": "11:00",
            "timezone": "Asia/Shanghai",
            "note": "恢复库修改备注成功",
            "revision": (restored_a or {}).get("revision"),
        },
    )
    c.check(
        "恢复库可修改日程备注且 revision 递增",
        status == 200
        and ((res or {}).get("schedule") or {}).get("note") == "恢复库修改备注成功"
        and ((res or {}).get("schedule") or {}).get("revision") == (restored_a or {}).get("revision", 0) + 1,
        f"{status} {res}",
    )
    status, res = rc_client.post(
        f"/api/attempts/{att_b1['id']}/schedules",
        {
            "date": "2027-06-22",
            "startTime": "09:00",
            "endTime": "10:00",
            "timezone": "Asia/Shanghai",
            "note": "恢复库新增安排",
            "operationId": f"bt-sch-restored-{STAMP}",
        },
    )
    c.check("恢复库可新增日程安排", status in (200, 201), f"{status} {res}")
    status, res = rc_client.get(f"/api/attempts/{att_b1['id']}/schedules")
    c.check(
        "恢复库新增后日程共 3 条",
        status == 200 and len((res or {}).get("schedules") or []) == 3,
        f"{status} {(res or {}).get('schedules')}",
    )

    status, res = rc_client.get(f"/api/captures/{cap_a['id']}")
    c.check("恢复后念头 A 存在", status == 200, str(res))
    c.check("念头 A 原文一致", res["capture"]["rawText"] == "PWM 低占空比时 LED 会闪 [backup-test]")
    c.check("念头 A 归档状态保留", res["capture"]["archivedAt"] is not None)

    status, res = rc_client.get(f"/api/captures/{cap_b['id']}")
    c.check("恢复后念头 B 原文一致", status == 200 and res["capture"]["rawText"] == "调光时想避免肉眼可见闪烁 [backup-test]")

    status, res = rc_client.get(f"/api/attempts/{att_a1['id']}")
    c.check("恢复后尝试 A1 存在", status == 200, str(res))
    a1 = res["attempt"]
    c.check(
        "A1 结果文本为修改后的 v2",
        a1["resultText"] == "500 Hz 时仍有可见闪烁，2 kHz 时肉眼未见闪烁 [snap-v1]（复测确认）[snap-v2]",
        a1["resultText"],
    )
    c.check("A1 状态 done 保留", a1["state"] == "done")
    c.check("A1 评价 success 保留", a1["outcome"] == "success")
    c.check("A1 observedAt 精确保留", a1["observedAt"] == observed_at)
    c.check("A1 revision = 3 保留", a1["revision"] == 3)

    status, res = rc_client.get(f"/api/attempts/{att_b1['id']}")
    c.check("恢复后尝试 B1 状态 in_progress 保留", status == 200 and res["attempt"]["state"] == "in_progress")

    status, res = rc_client.get(f"/api/attempts/{att_b1['id']}/references")
    c.check("恢复后 B1 的 fromRefs 有 1 条", status == 200 and len(res["fromRefs"]) == 1, str(res))
    r = res["fromRefs"][0] if res["fromRefs"] else {}
    c.check("引用方向 from/to 正确", r.get("fromAttemptId") == att_b1["id"] and r.get("toAttemptId") == att_a1["id"], str(r))
    c.check(
        "引用 snapshotResultText 保持旧快照 v1",
        r.get("snapshotResultText") == "500 Hz 时仍有可见闪烁，2 kHz 时肉眼未见闪烁 [snap-v1]",
        str(r.get("snapshotResultText")),
    )
    c.check("引用 snapshotRevision = 2", r.get("snapshotRevision") == 2)
    c.check("引用 note 保留", r.get("note") == "先按 2 kHz 继续验证调光 [backup-test]")
    c.check("引用提示 updatedSinceSnapshot = true", r.get("source", {}).get("updatedSinceSnapshot") is True)
    c.check("引用 source.revision = 3", r.get("source", {}).get("revision") == 3)
    c.check(
        "引用 source.resultText 为最新 v2",
        str(r.get("source", {}).get("resultText", "")).endswith("[snap-v2]"),
    )

    status, res = rc_client.get(f"/api/attempts/{att_a1['id']}/references")
    c.check(
        "反向引用可查（A1 的 toRefs 含 B1）",
        status == 200 and any(x["fromAttemptId"] == att_b1["id"] for x in res["toRefs"]),
    )

    status, res = rc_client.get("/api/captures")
    c.check("恢复后默认列表不含归档 A", all(x["id"] != cap_a["id"] for x in res["captures"]))
    status, res = rc_client.get("/api/captures?archived=1")
    c.check("恢复后 archived=1 列表含 A", any(x["id"] == cap_a["id"] for x in res["captures"]))

    # 恢复库继续使用：新念头 → 新尝试 → 引用旧结果 → 修改结果
    status, res = rc_client.post("/api/captures", {"rawText": "恢复后新增念头 [backup-test]"})
    c.check("恢复库可创建新念头", status == 200, str(res))
    cap_new = res["capture"]
    status, res = rc_client.post(
        f"/api/captures/{cap_new['id']}/attempts",
        {"step": "恢复后新增尝试 [backup-test]", "state": "todo", "operationId": f"bt-new-att-{STAMP}"},
    )
    c.check("恢复库可创建新尝试", status == 200, str(res))
    att_new = res["attempt"]
    status, res = rc_client.post(
        f"/api/attempts/{att_new['id']}/references",
        {"toId": att_a1["id"], "note": "恢复后复用旧结果", "operationId": f"bt-new-ref-{STAMP}"},
    )
    c.check("恢复库可引用旧结果", status == 200, str(res))
    c.check("恢复库新引用快照 revision = 3", res["reference"]["snapshotRevision"] == 3)
    status, res = rc_client.patch(
        f"/api/attempts/{att_new['id']}",
        {"state": "done", "resultText": "恢复后写入结果 [backup-test]", "outcome": "success", "revision": att_new["revision"]},
    )
    c.check("恢复库可写结果", status == 200 and res["attempt"]["revision"] == att_new["revision"] + 1, str(res))
    status, res = rc_client.get(f"/api/attempts/{att_new['id']}")
    c.check("恢复库新结果可读回", status == 200 and res["attempt"]["resultText"] == "恢复后写入结果 [backup-test]")
    status, res = rc_client.get("/api/search?q=%E5%A4%8D%E6%B5%8B%E7%A1%AE%E8%AE%A4")  # 复测确认
    c.check(
        "恢复库搜索命中 A1（索引/数据可用）",
        status == 200 and any(x["id"] == att_a1["id"] for x in res["attempts"]),
        str(res)[:300],
    )
    stop_server("restored")

    # =========================================================== 6. 失败情况
    print("\n### 6. 失败情况：缺失/损坏/目标已存在/空库")
    rc, stdout, stderr = run_restore(MISSING_BACKUP_DB, os.path.join(DB_DIR, "backup-missing-target.sqlite"))
    c.check("缺失备份 -> 非零退出", rc != 0, f"rc={rc}")
    c.check("缺失备份 -> 明确报错", "不存在" in stderr or "not found" in stderr.lower(), stderr[-400:])
    c.check(
        "缺失备份 -> 未创建目标",
        not os.path.exists(os.path.join(DB_DIR, "backup-missing-target.sqlite")),
    )

    rc, stdout, stderr = run_node(["scripts/restore.mjs"])
    c.check("缺少 --backup 参数 -> 非零退出并提示用法", rc != 0 and "--backup" in stderr, stderr[-300:])

    with open(BAD_BACKUP_DB, "wb") as f:
        f.write(b"THIS IS NOT A SQLITE DATABASE\n" * 256)
    rc, stdout, stderr = run_restore(BAD_BACKUP_DB, os.path.join(DB_DIR, "backup-bad-target.sqlite"))
    c.check("损坏备份 -> 非零退出", rc != 0, f"rc={rc}")
    c.check(
        "损坏备份 -> 报错包含校验/无法打开",
        "校验失败" in stderr or "无法作为 SQLite" in stderr or "not a database" in stderr,
        stderr[-400:],
    )
    c.check(
        "损坏备份 -> 未留下目标文件",
        not os.path.exists(os.path.join(DB_DIR, "backup-bad-target.sqlite")),
    )

    with closing(sqlite3.connect(SCHEMA_LESS_DB)) as conn:
        conn.execute("CREATE TABLE only_one (id INTEGER PRIMARY KEY)")
        conn.commit()
    rc, stdout, stderr = run_restore(SCHEMA_LESS_DB, os.path.join(DB_DIR, "backup-schema-less-target.sqlite"))
    c.check("缺少核心表的 SQLite 备份 -> 非零退出", rc != 0 and "核心业务表" in stderr, stderr[-400:])

    with open(TARGET_EXISTS_DB, "wb") as f:
        f.write(b"KEEP-ORIGINAL-CONTENT")
    before_hash = file_sha256(TARGET_EXISTS_DB)
    rc, stdout, stderr = run_restore(backup_path, TARGET_EXISTS_DB)
    c.check("目标已存在 -> 非零退出", rc != 0, f"rc={rc}")
    c.check("目标已存在 -> 明确提示不覆盖", "已存在" in stderr and "拒绝覆盖" in stderr, stderr[-500:])
    c.check(
        "目标已存在 -> 提示换路径/先移动或删除",
        "请换一个新路径，或先移动/删除已有文件后重试" in stderr,
        stderr[-500:],
    )
    c.check("目标已存在 -> 原文件内容完全未变", file_sha256(TARGET_EXISTS_DB) == before_hash)
    c.check("目标已存在 -> 未产生 -wal/-shm", not os.path.exists(TARGET_EXISTS_DB + "-wal"))

    # 空库：启动一次让迁移建表，不写业务数据
    start_server("empty_src", PORT_RESTORED, EMPTY_SRC_DB)
    stop_server("empty_src")
    empty_counts = counts(EMPTY_SRC_DB)
    c.check(
        "空库（仅迁移建表）无业务记录",
        empty_counts["captures"] == 0 and empty_counts["attempts"] == 0 and empty_counts["references"] == 0,
        str(empty_counts),
    )
    empty_out = os.path.join(TEST_OUT, "empty")
    rc, stdout, stderr = run_backup(EMPTY_SRC_DB, empty_out)
    empty_backup = single_stdout_line(stdout)
    c.check("空数据库备份成功", rc == 0 and empty_backup and os.path.isfile(empty_backup), stderr[-400:])
    c.check("空数据库备份 integrity ok", bool(empty_backup) and integrity_check(empty_backup) == "ok")
    c.check("空数据库备份含核心表与迁移", bool(empty_backup) and set(CORE_TABLES) <= table_names(empty_backup))
    c.check(
        "空数据库备份含 schedule_blocks 空表",
        bool(empty_backup)
        and SCHEDULE_TABLE in table_names(empty_backup)
        and scalar(empty_backup, "SELECT COUNT(*) FROM schedule_blocks") == 0,
        str(table_names(empty_backup) if empty_backup else None),
    )
    c.check(
        "空数据库备份记录数为 0",
        bool(empty_backup) and counts(empty_backup)["captures"] == 0 and counts(empty_backup)["attempts"] == 0,
    )
    rc, stdout, stderr = run_restore(empty_backup, EMPTY_RESTORED_DB)
    c.check("空数据库备份可恢复", rc == 0 and os.path.isfile(EMPTY_RESTORED_DB), stderr[-500:])
    start_server("empty_restored", PORT_RESTORED, EMPTY_RESTORED_DB)
    empty_client = Client(BASE_RESTORED)
    body = empty_client.login()
    c.check("空库恢复后可登录", body.get("ok") is True, str(body))
    status, res = empty_client.get("/api/captures")
    c.check("空库恢复后无记录", status == 200 and res["captures"] == [], str(res))
    status, res = empty_client.post("/api/captures", {"rawText": "空库恢复后新建 [backup-test]"})
    c.check("空库恢复后可继续写入", status == 200, str(res))
    stop_server("empty_restored")

    # =========================================================== 旧库（仅 0000–0004）升级兼容
    print("\n### 旧库（仅 0000–0004）恢复后启动迁移自动加表")
    create_legacy_0004_database(OLD_DB)
    c.check("旧库备份不含 stage_reviews 表", "stage_reviews" not in table_names(OLD_DB), str(sorted(table_names(OLD_DB))))
    c.check("旧库备份不含 schedule_blocks 表", SCHEDULE_TABLE not in table_names(OLD_DB), str(sorted(table_names(OLD_DB))))
    c.check(
        "旧库备份含 0000–0004 迁移记录",
        len([r[0] for r in connect(OLD_DB).execute("SELECT name FROM _migrations ORDER BY name").fetchall()]) == 5,
        str([r[0] for r in connect(OLD_DB).execute("SELECT name FROM _migrations ORDER BY name").fetchall()]),
    )
    rc, stdout, stderr = run_restore(OLD_DB, OLD_RESTORED_DB)
    c.check("旧库备份可被 restore.mjs 恢复", rc == 0 and os.path.isfile(OLD_RESTORED_DB), stderr[-600:])
    start_server("old_restored", PORT_RESTORED, OLD_RESTORED_DB)
    old_client = Client(BASE_RESTORED)
    body = old_client.login("旧库升级用户")
    c.check("旧库恢复后原账号可登录", body.get("ok") is True, str(body))
    c.check("旧库恢复启动后自动创建 stage_reviews 表", "stage_reviews" in table_names(OLD_RESTORED_DB), str(sorted(table_names(OLD_RESTORED_DB))))
    old_attempt_columns = {
        r[1] for r in connect(OLD_RESTORED_DB).execute("PRAGMA table_info(attempts)").fetchall()
    }
    c.check(
        "旧库迁移 0007 后 attempts 新增 7 列均存在",
        {
            "origin",
            "action_description",
            "estimated_minutes",
            "source_review_id",
            "source_experience_index",
            "source_attempt_id",
            "source_attempt_revision",
        }
        <= old_attempt_columns,
        str(sorted(old_attempt_columns)),
    )
    c.check(
        "旧库迁移记录包含 0007_next_actions.sql",
        any(
            "0007_next_actions" in str(r[0])
            for r in connect(OLD_RESTORED_DB)
            .execute("SELECT name FROM _migrations ORDER BY name")
            .fetchall()
        ),
        str(
            [
                r[0]
                for r in connect(OLD_RESTORED_DB)
                .execute("SELECT name FROM _migrations ORDER BY name")
                .fetchall()
            ]
        ),
    )
    old_attempt_row = connect(OLD_RESTORED_DB).execute(
        "SELECT origin, action_description, estimated_minutes, source_review_id, "
        "source_experience_index, source_attempt_id, source_attempt_revision "
        "FROM attempts WHERE id = 'att-old-backup'"
    ).fetchone()
    c.check(
        "旧库既有尝试迁移后 origin=manual 且新增字段为 null",
        bool(old_attempt_row)
        and old_attempt_row["origin"] == "manual"
        and old_attempt_row["action_description"] is None
        and old_attempt_row["estimated_minutes"] is None
        and old_attempt_row["source_review_id"] is None
        and old_attempt_row["source_experience_index"] is None
        and old_attempt_row["source_attempt_id"] is None
        and old_attempt_row["source_attempt_revision"] is None,
        str(dict(old_attempt_row) if old_attempt_row else None),
    )
    c.check(
        "旧备份缺失 schedule_blocks 不被判损坏，启动后迁移补建空表",
        SCHEDULE_TABLE in table_names(OLD_RESTORED_DB)
        and scalar(OLD_RESTORED_DB, "SELECT COUNT(*) FROM schedule_blocks") == 0,
        str(sorted(table_names(OLD_RESTORED_DB))),
    )
    c.check(
        "旧库新表为空（不影响旧数据）",
        scalar(OLD_RESTORED_DB, "SELECT COUNT(*) FROM stage_reviews") == 0,
        str(scalar(OLD_RESTORED_DB, "SELECT COUNT(*) FROM stage_reviews")),
    )
    status, res = old_client.get("/api/captures/cap-old-backup")
    c.check("旧库升级后旧念头完整", status == 200 and res.get("capture", {}).get("rawText") == "旧库里的念头：PWM 低占空比时 LED 会闪", f"{status} {res}")
    status, res = old_client.get("/api/attempts/att-old-backup")
    c.check(
        "旧库升级后旧尝试与结果完整",
        status == 200
        and res.get("attempt", {}).get("resultText") == "旧库里的结果：500 Hz 仍闪烁"
        and res.get("attempt", {}).get("outcome") == "failure",
        f"{status} {res}",
    )
    status, res = old_client.post(
        "/api/attempts/att-old-backup/schedules",
        {
            "date": "2027-06-25",
            "startTime": "09:00",
            "endTime": "10:00",
            "timezone": "Asia/Shanghai",
            "note": "旧库升级后新增日程",
            "operationId": f"bt-old-sch-{STAMP}",
        },
    )
    c.check("旧库升级后可新增日程安排", status in (200, 201), f"{status} {res}")
    old_schedule = (res or {}).get("schedule") or {}
    status, res = old_client.patch(
        f"/api/schedules/{old_schedule.get('id')}",
        {
            "date": "2027-06-25",
            "startTime": "09:00",
            "endTime": "10:00",
            "timezone": "Asia/Shanghai",
            "note": "旧库升级后修改备注",
            "revision": old_schedule.get("revision"),
        },
    )
    c.check(
        "旧库升级后可修改日程备注",
        status == 200 and ((res or {}).get("schedule") or {}).get("note") == "旧库升级后修改备注",
        f"{status} {res}",
    )
    status, res = old_client.get("/api/attempts/att-old-backup/schedules")
    c.check(
        "旧库升级后日程列表可读",
        status == 200 and any(x.get("id") == old_schedule.get("id") for x in (res or {}).get("schedules") or []),
        f"{status} {res}",
    )
    status, res = old_client.get("/api/reviews?limit=50")
    c.check("旧库升级后回顾列表可用且为空", status == 200 and res.get("total") == 0 and res.get("reviews") == [], f"{status} {res}")
    stop_server("old_restored")

    # 失败操作后原库仍可读写
    status, res = client.post("/api/captures", {"rawText": "失败用例后仍可写 [backup-test]"})
    c.check("失败用例后原库仍可新建念头", status == 200, str(res))
    cap_after_fail = res["capture"]
    status, res = client.post(
        f"/api/captures/{cap_after_fail['id']}/attempts",
        {"step": "失败用例后仍可写尝试 [backup-test]", "operationId": f"bt-after-fail-{STAMP}"},
    )
    c.check("失败用例后原库仍可新建尝试", status == 200, str(res))
    status, res = client.get(f"/api/captures/{cap_after_fail['id']}")
    c.check("失败用例后原库仍可读回", status == 200 and res["capture"]["rawText"] == "失败用例后仍可写 [backup-test]")

    # =========================================================== 7. 备份期间并发写入
    print("\n### 7. 备份期间并发写入，验证一致快照")
    status, res = client.post("/api/captures", {"rawText": "并发备份压力数据 [backup-test]"})
    pressure_cap = res["capture"]
    bulk_rows = 1500
    payload = "压力数据" * 2000  # 约 8000 字符 / 行，撑大页面数，让备份持续足够久
    now_ms = int(time.time() * 1000)
    with closing(sqlite3.connect(SRC_DB, timeout=20)) as conn:
        conn.execute("PRAGMA journal_mode=WAL")
        conn.executemany(
            "INSERT INTO attempts (id, capture_id, step, state, result_text, outcome, source_url, "
            "observed_at, revision, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            [
                (
                    f"bulk-{STAMP}-{i}",
                    pressure_cap["id"],
                    f"压力步骤 {i}",
                    "done",
                    payload,
                    "undetermined",
                    None,
                    now_ms,
                    1,
                    now_ms,
                    now_ms,
                )
                for i in range(bulk_rows)
            ],
        )
        conn.commit()
    c.check("并发演练前已写入大批量数据", counts(SRC_DB)["attempts"] >= bulk_rows, str(counts(SRC_DB)))

    writer = Writer(BASE_MAIN, f"w{STAMP}")
    writer.start()
    time.sleep(0.4)
    pre_counts = counts(SRC_DB)
    concurrent_out = os.path.join(TEST_OUT, "concurrent")
    backup_start = time.monotonic()
    rc, stdout, stderr = run_backup(SRC_DB, concurrent_out)
    backup_end = time.monotonic()
    writer.stop_event.set()
    writer.join(timeout=30)
    post_counts = counts(SRC_DB)
    concurrent_backup = single_stdout_line(stdout)

    c.check("并发写入线程完成了写入", writer.iterations > 0, f"iterations={writer.iterations} errors={writer.errors[:2]}")
    c.check("备份期间确有写入发生（时间窗重叠）", any(iv[0] < backup_end and iv[1] > backup_start for iv in writer.intervals),
            f"backup=[{backup_start:.3f},{backup_end:.3f}] first={writer.intervals[:1]}")
    c.check("并发备份退出码 0", rc == 0, stderr[-800:])
    c.check("并发备份文件存在", bool(concurrent_backup) and os.path.isfile(concurrent_backup))
    c.check("并发备份 integrity_check = ok", bool(concurrent_backup) and integrity_check(concurrent_backup) == "ok")
    c.check(
        "并发备份核心表齐全",
        bool(concurrent_backup) and set(CORE_TABLES) <= table_names(concurrent_backup),
    )
    c.check(
        "并发备份含 schedule_blocks 且日程仍在",
        bool(concurrent_backup)
        and SCHEDULE_TABLE in table_names(concurrent_backup)
        and scalar(concurrent_backup, "SELECT COUNT(*) FROM schedule_blocks") >= 2,
        str(table_names(concurrent_backup) if concurrent_backup else None),
    )

    if concurrent_backup and os.path.isfile(concurrent_backup):
        conc_counts = counts(concurrent_backup)
        c.check(
            "并发备份记录数位于备份前/后之间（某一时刻快照）",
            pre_counts["captures"] <= conc_counts["captures"] <= post_counts["captures"]
            and pre_counts["attempts"] <= conc_counts["attempts"] <= post_counts["attempts"]
            and pre_counts["references"] <= conc_counts["references"] <= post_counts["references"],
            f"pre={pre_counts} backup={conc_counts} post={post_counts}",
        )
        with closing(connect(concurrent_backup)) as conn:
            fk_errors = conn.execute("PRAGMA foreign_key_check").fetchall()
            orphan_from = conn.execute(
                "SELECT COUNT(*) FROM attempt_references r "
                "LEFT JOIN attempts a ON a.id = r.from_attempt_id WHERE a.id IS NULL"
            ).fetchone()[0]
            orphan_to = conn.execute(
                "SELECT COUNT(*) FROM attempt_references r "
                "LEFT JOIN attempts a ON a.id = r.to_attempt_id WHERE a.id IS NULL"
            ).fetchone()[0]
            orphan_schedules = conn.execute(
                "SELECT COUNT(*) FROM schedule_blocks s "
                "LEFT JOIN attempts a ON a.id = s.attempt_id WHERE a.id IS NULL"
            ).fetchone()[0]
            ref_total = conn.execute("SELECT COUNT(*) FROM attempt_references").fetchone()[0]
        c.check("并发备份 foreign_key_check 无错误", len(fk_errors) == 0, str(fk_errors[:3]))
        c.check("并发备份引用 from 均存在", orphan_from == 0, f"orphan_from={orphan_from}")
        c.check("并发备份引用 to 均存在", orphan_to == 0, f"orphan_to={orphan_to}")
        c.check("并发备份日程 attempt 均存在", orphan_schedules == 0, f"orphan_schedules={orphan_schedules}")
        c.check("并发备份包含引用记录", ref_total >= 1, f"refs={ref_total}")
        c.check(
            "并发写入使记录数增长",
            post_counts["captures"] > pre_counts["captures"] and post_counts["attempts"] > pre_counts["attempts"],
            f"pre={pre_counts} post={post_counts}",
        )
        print(
            f"  并发备份: {concurrent_backup} ({os.path.getsize(concurrent_backup)} 字节, "
            f"耗时 {backup_end - backup_start:.2f}s, 写入迭代 {writer.iterations})"
        )
        print(f"  计数 pre={pre_counts} backup={conc_counts} post={post_counts}")

    # 并发备份后原库仍可读写
    status, res = client.post("/api/captures", {"rawText": "并发备份后原库可写 [backup-test]"})
    c.check("并发备份后原库仍可写", status == 200, str(res))
    status, res = client.get("/api/captures")
    c.check("并发备份后原库仍可读", status == 200 and len(res["captures"]) > 0)

    # =========================================================== 统计
    print("\n" + "-" * 60)
    print(f"演练产物目录: {TEST_OUT}")
    print(f"演练源库: {SRC_DB}")
    print(f"恢复库: {RESTORED_DB}")
    ok = c.report("旧套件：单库备份 + 旧库迁移兼容")
    return 0 if ok else 1

# ============================================================ P0-02：全量备份包 + 完整恢复
PDF_PAGE_ONE = "SHINIAN BACKUP DRILL PAGE ONE synthetic pdf page one exact words"
PDF_PAGE_TWO = "SHINIAN BACKUP DRILL PAGE TWO restored text must match these words"

# 主密钥指纹算法必须与 scripts/backup-all.mjs / scripts/restore-backup.mjs 一致。
MASTER_KEY_FP_PREFIX = "shinian:master-key:v1:"


def build_drill_pdf():
    """内容与字节都确定的 2 页合成 PDF（无压缩文字层，产品自带 extractPdfText 能解析）。"""
    def page_body(text):
        return f"BT /F1 12 Tf 72 720 Td ({text}) Tj ET".encode("latin-1")

    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>",
    ]
    body_one = page_body(PDF_PAGE_ONE)
    body_two = page_body(PDF_PAGE_TWO)
    objects.append(b"<< /Length " + str(len(body_one)).encode() + b" >>\nstream\n" + body_one + b"\nendstream")
    objects.append(
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>"
    )
    objects.append(b"<< /Length " + str(len(body_two)).encode() + b" >>\nstream\n" + body_two + b"\nendstream")
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")

    pdf = bytearray(b"%PDF-1.4\n")
    offsets = []
    for index, obj in enumerate(objects, start=1):
        offsets.append(len(pdf))
        pdf += f"{index} 0 obj\n".encode("latin-1") + obj + b"\nendobj\n"
    xref_at = len(pdf)
    pdf += f"xref\n0 {len(objects) + 1}\n".encode("latin-1")
    pdf += b"0000000000 65535 f \n"
    for offset in offsets:
        pdf += f"{offset:010d} 00000 n \n".encode("latin-1")
    pdf += (
        b"trailer\n<< /Size " + str(len(objects) + 1).encode("latin-1") + b" /Root 1 0 R >>\n"
        b"startxref\n" + str(xref_at).encode("latin-1") + b"\n%%EOF\n"
    )
    return bytes(pdf)


def master_key_fingerprint(key_hex):
    return "mk1:" + hashlib.sha256(
        (MASTER_KEY_FP_PREFIX + key_hex.strip().lower()).encode("utf-8")
    ).hexdigest()[:32]


def extract_pdf_with_product(pdf_path):
    """用产品自己的 pdfText.ts 真实打开 PDF 并取文本（不是看数据库里的旧分段）。"""
    code = (
        "import { extractPdfText } from './src/server/pdfText.ts';"
        "import fs from 'node:fs';"
        f"const r = extractPdfText(fs.readFileSync({json.dumps(pdf_path)}));"
        "console.log(JSON.stringify(r));"
    )
    return run_node(["--import", "tsx", "-e", code], timeout=120)


def run_bundle_suite():
    """P0-02 验收演练：全量备份包 → 逐文件校验 → 全新目录恢复 → 逐项核对 → 负例。"""
    suite = Checker()
    print("\n" + "=" * 72)
    print("P0-02 全量备份 / 完整恢复演练（隔离控制库 + 业务库 + 资料目录 + 主密钥）")
    print("=" * 72)

    for port in (PORT_BUNDLE_SRC, PORT_BUNDLE_RESTORED):
        if is_port_in_use("127.0.0.1", port):
            print(f"FAIL  端口 {port} 已被占用；演练绝不按端口终止未知进程，终止。")
            return 1

    ensure_work_dirs()
    rmtree_strict(BUNDLE_WORK, "P0-02 演练目录")
    base = BUNDLE_WORK
    src_dir = os.path.join(base, "src")
    control_db = os.path.join(src_dir, "db", "control.sqlite")
    tenant_db = os.path.join(src_dir, "db", "shinian.sqlite")
    resource_dir = os.path.join(src_dir, "resources")
    key_file = os.path.join(src_dir, "master.key")
    for folder in (os.path.join(src_dir, "db"), resource_dir):
        os.makedirs(folder, exist_ok=True)
    write_master_key(key_file, f"p0-02-drill-{STAMP}")
    with open(key_file, "r", encoding="utf-8") as handle:
        key_hex = handle.read().strip()
    expected_fp = master_key_fingerprint(key_hex)
    src_paths = {"control": control_db, "resources": resource_dir, "master_key": key_file}

    pdf_bytes = build_drill_pdf()
    pdf_sha = hashlib.sha256(pdf_bytes).hexdigest()
    suite.check("合成 PDF 内容确定（2 页、含两段可解析文字）",
                pdf_bytes.startswith(b"%PDF-") and PDF_PAGE_ONE.encode() in pdf_bytes
                and PDF_PAGE_TWO.encode() in pdf_bytes, f"sha256={pdf_sha}")

    # ---------------- 1. 造数据 ----------------
    print("\n### P0-02 1) 在隔离实例里造合成数据")
    start_server("p0src", PORT_BUNDLE_SRC, tenant_db, paths=src_paths, log_name="p0-02-source")
    client = Client(BASE_BUNDLE_SRC)
    body = client.login()
    suite.check("3403 源实例可登录（独立控制库，未共用默认真实控制库）",
                body.get("ok") is True, str(body))

    status, res = client.post("/api/captures", {"rawText": "P0-02 演练念头 A：PWM 调光在低亮度下仍有闪烁 [p0-02]"})
    suite.check("创建念头 A", status == 200, str(res))
    cap_a = res["capture"]
    status, res = client.post("/api/captures", {"rawText": "P0-02 演练念头 B：改用 2 kHz 复测 [p0-02]"})
    suite.check("创建念头 B", status == 200, str(res))

    status, res = client.post(
        "/api/topics",
        {"title": "P0-02 演练主题：低亮度调光", "captureIds": [cap_a["id"]],
         "operationId": f"p002-topic-{STAMP}"},
    )
    suite.check("创建主题并纳入念头 A", status in (200, 201), f"{status} {res}")

    plan_content_v1 = {
        "title": "P0-02 演练计划：稳定调光",
        "goal": "让 LED 在低亮度下肉眼不可见闪烁",
        "analysis": "先固定电源与占空比，只改频率",
        "steps": [
            {"id": "step-1", "title": "复现 500 Hz 闪烁", "estimatedMinutes": 20},
            {"id": "step-2", "title": "改用 2 kHz 复测", "estimatedMinutes": 30, "dependsOn": ["step-1"]},
        ],
        "rationale": "先固定其它条件，避免多因素同时变化",
    }
    status, res = client.post(
        "/api/plans",
        {"content": plan_content_v1, "operationId": f"p002-plan-{STAMP}"},
    )
    suite.check("创建正式计划 v1", status in (200, 201), f"{status} {str(res)[:400]}")
    plan_id = (res or {}).get("plan", {}).get("id")

    plan_content_v2 = dict(plan_content_v1)
    plan_content_v2["steps"] = plan_content_v1["steps"] + [
        {"id": "step-3", "title": "记录最终示波器波形", "estimatedMinutes": 15, "dependsOn": ["step-2"]},
    ]
    plan_content_v2["adjustments"] = "第二轮加入波形留证"
    if plan_id:
        status, res = client.patch(
            f"/api/plans/{plan_id}",
            {"revision": 1, "content": plan_content_v2, "operationId": f"p002-plan-v2-{STAMP}"},
        )
        suite.check("保存计划 v2（形成历史版本）", status == 200, f"{status} {str(res)[:300]}")
        status, versions = client.get(f"/api/plans/{plan_id}/versions?limit=10")
        suite.check("计划历史版本可读且为 2 条",
                    status == 200 and len((versions or {}).get("items") or []) == 2,
                    f"{status} {str(versions)[:300]}")

    status, res = client.post(
        "/api/attempts",
        {
            "captureId": cap_a["id"],
            "step": "P0-02 演练实践：把频率从 500 Hz 提到 2 kHz [p0-02]",
            "state": "done",
            "resultText": "500 Hz 仍有可见闪烁，2 kHz 肉眼未见闪烁 [p0-02-fail]",
            "outcome": "failure",
            "operationId": f"p002-practice-{STAMP}",
        },
    )
    suite.check("记录一次失败实践", status in (200, 201), f"{status} {str(res)[:300]}")
    attempt_id = (res or {}).get("attempt", {}).get("id")

    if attempt_id:
        status, res = client.post(
            f"/api/attempts/{attempt_id}/schedules",
            {"date": "2027-07-01", "startTime": "09:00", "endTime": "10:00",
             "timezone": "Asia/Shanghai", "note": "P0-02 演练日程",
             "operationId": f"p002-sch-{STAMP}"},
        )
        suite.check("创建日程", status in (200, 201), f"{status} {str(res)[:300]}")

        status, res = client.post(
            "/api/experiences",
            {
                "title": "P0-02 演练经验：先固定占空比再改频率",
                "understanding": "频率低于 1 kHz 时人眼仍能察觉闪烁，改到 2 kHz 后肉眼不可见。",
                "conditions": "室内弱光、无滤光片、同一颗 LED",
                "limitations": "只测了一个亮度档位",
                "sourceKeys": [f"attempt:{attempt_id}"],
                "originKind": "manual",
                "operationId": f"p002-exp-{STAMP}",
            },
        )
        suite.check("记录经验并关联来源实践", status in (200, 201), f"{status} {str(res)[:400]}")

        status, res = client.post(
            "/api/memories",
            {
                "kind": "conclusion",
                "content": "2 kHz 以上肉眼看不到 LED 闪烁 [p0-02]",
                "title": "P0-02 演练记忆",
                "sourceRef": f"attempt:{attempt_id}",
                "scope": "global",
            },
        )
        suite.check("记录一条记忆", status in (200, 201), f"{status} {str(res)[:300]}")

    status, res = client.post(
        "/api/resources/upload",
        {
            "filename": "p0-02-drill.pdf",
            "contentBase64": base64.b64encode(pdf_bytes).decode("ascii"),
            "title": "P0-02 合成 PDF",
            "description": "备份恢复演练用，内容与哈希都确定",
        },
    )
    suite.check("上传合成 PDF（产品真实解析分段）", status in (200, 201), f"{status} {str(res)[:400]}")
    resource_id = ((res or {}).get("resource") or {}).get("id")
    if resource_id:
        status, res = client.get(f"/api/resources/{resource_id}")
        chunks = ((res or {}).get("resource") or {}).get("chunks") or []
        suite.check("源实例 PDF 已解析出文字分段（page/offset 保留）",
                    status == 200 and len(chunks) >= 1
                    and all(c.get("page") in (1, 2) for c in chunks),
                    f"{status} chunks={len(chunks)} {str(chunks)[:300]}")

    status, res = client.request(
        "PUT",
        "/api/settings/ai",
        {
            "name": "P0-02 演练模型配置",
            "modelId": "drill-model",
            "baseUrl": "https://api.shinian-drill.invalid/v1",
            "apiKey": "sk-p0-02-drill-secret-key",
            "enabled": True,
            "allowLocal": False,
        },
    )
    suite.check("写入 BYOK 配置（密钥加密存库）", status == 200, f"{status} {str(res)[:300]}")
    suite.check("响应不回传明文 API Key",
                "sk-p0-02-drill-secret-key" not in json.dumps(res, ensure_ascii=False), "响应里没有明文密钥")

    status, res = client.post(
        "/api/mcp/servers",
        {
            "name": "p0-02-drill-mcp",
            "endpoint": "https://mcp.shinian-drill.invalid/rpc",
            "token": "mcp-p0-02-drill-token",
        },
    )
    suite.check("写入 MCP 服务器与其 token（加密存库）", status == 201, f"{status} {str(res)[:300]}")
    suite.check("MCP 响应不回传明文 token",
                "mcp-p0-02-drill-token" not in json.dumps(res, ensure_ascii=False), "响应里没有明文 token")

    stop_server("p0src")

    # 从库里取真实 ID/计数（不依赖响应形状），作为「恢复后必须一致」的基线。
    # 经验在本项目里是 kind='experience' 的念头 + experience_notes/experience_sources。
    with closing(connect(tenant_db)) as conn:
        resource_row = conn.execute(
            "SELECT id, file_ref, content_hash FROM resources WHERE resource_type='pdf'"
        ).fetchone()
        experience_row = conn.execute(
            "SELECT id FROM captures WHERE kind='experience' ORDER BY created_at DESC LIMIT 1"
        ).fetchone()
        experience_source_count = conn.execute(
            "SELECT COUNT(*) FROM experience_sources WHERE deleted = 0"
        ).fetchone()[0]
        plan_row = conn.execute("SELECT id, revision FROM plans ORDER BY created_at DESC LIMIT 1").fetchone()
        attempt_row = conn.execute("SELECT id FROM attempts ORDER BY created_at DESC LIMIT 1").fetchone()
        cap_row = conn.execute(
            "SELECT id FROM captures WHERE raw_text LIKE 'P0-02 演练念头 A%' LIMIT 1"
        ).fetchone()
        chunk_count = conn.execute("SELECT COUNT(*) FROM resource_chunks").fetchone()[0]
        relation_count = conn.execute("SELECT COUNT(*) FROM knowledge_relations").fetchone()[0]
        cipher_row = conn.execute("SELECT api_key_ciphertext FROM ai_settings LIMIT 1").fetchone()
        mcp_cipher_row = conn.execute(
            "SELECT auth_token_ciphertext FROM mcp_servers WHERE auth_token_ciphertext IS NOT NULL LIMIT 1"
        ).fetchone()

    resource_id = resource_row["id"] if resource_row else None
    file_ref = resource_row["file_ref"] if resource_row else None
    content_hash = resource_row["content_hash"] if resource_row else None
    experience_id = experience_row["id"] if experience_row else None
    plan_id = plan_row["id"] if plan_row else plan_id
    attempt_id = attempt_row["id"] if attempt_row else attempt_id
    cap_a_id = cap_row["id"] if cap_row else cap_a["id"]

    suite.check("源库 PDF 行记录了 file_ref 且 content_hash = 上传字节哈希",
                bool(file_ref) and content_hash == pdf_sha,
                f"fileRef={file_ref} content_hash={content_hash}")
    suite.check("源实例资料目录里真实存在该 PDF 原件",
                bool(file_ref) and os.path.isfile(os.path.join(resource_dir, file_ref or "")),
                os.path.join(resource_dir, file_ref or ""))
    suite.check("源库 byok / mcp 凭据是密文（v1.iv.tag.data）",
                bool(cipher_row) and str(cipher_row[0]).startswith("v1.")
                and bool(mcp_cipher_row) and str(mcp_cipher_row[0]).startswith("v1."),
                f"ai={str(cipher_row[0])[:16] if cipher_row else None}…")

    # 知识关系：经验 supports 念头（用 API 建，确保是产品认可的关系）
    relation_id = None
    if experience_id and cap_a_id:
        start_server("p0rel", PORT_BUNDLE_SRC, tenant_db, paths=src_paths, log_name="p0-02-relations")
        rel_client = Client(BASE_BUNDLE_SRC)
        rel_client.login()
        status, res = rel_client.post(
            "/api/knowledge-relations",
            {"sourceRef": f"experience:{experience_id}", "targetRef": f"capture:{cap_a_id}",
             "type": "supports", "basis": "同一次实践得出的结论"},
        )
        suite.check("创建知识关系（经验 → 念头）", status == 201, f"{status} {str(res)[:300]}")
        relation_id = ((res or {}).get("relation") or {}).get("id")
        status, res = rel_client.get("/api/graph?archived=1")
        suite.check("图谱可读到节点/边", status == 200, f"{status}")
        stop_server("p0rel")
        with closing(connect(tenant_db)) as conn:
            relation_count = conn.execute("SELECT COUNT(*) FROM knowledge_relations").fetchone()[0]
    suite.check("源库知识关系数量 >= 1", relation_count >= 1, str(relation_count))
    suite.check("源库经验有来源快照（experience_sources >= 1）", experience_source_count >= 1,
                str(experience_source_count))

    # ---------------- 2. 全量备份（官方停机口径：源实例已停止，无并发写入者） ----------------
    print("\n### P0-02 2) 执行全量备份（已停机的正式口径 --offline：SQLite 快照 + 附件 + 清单）")
    bundle_dir = os.path.join(base, "bundle")
    rc, stdout, stderr = run_backup_all(
        bundle_dir, control_db, tenant_db, resource_dir, key_file, extra=["--offline"]
    )
    print(f"  backup-all 退出码={rc}")
    for line in [ln for ln in stderr.splitlines() if ln.strip()][-6:]:
        print(f"  | {line}")
    suite.check("backup-all.mjs 退出码 0（清单标记完整）", rc == 0, stderr[-1200:])
    produced = single_stdout_line(stdout)
    suite.check("stdout 只有一行且为备份目录绝对路径",
                produced is not None and os.path.isabs(produced or ""), repr(stdout))
    if produced:
        bundle_dir = produced

    manifest_path = os.path.join(bundle_dir, "manifest.json")
    manifest = {}
    if os.path.isfile(manifest_path):
        with open(manifest_path, "r", encoding="utf-8") as handle:
            manifest = json.load(handle)
    suite.check("生成 manifest.json", bool(manifest), manifest_path)
    suite.check("清单含格式版本/应用版本/库版本/创建时间",
                manifest.get("manifestFormat") == 2
                and bool((manifest.get("app") or {}).get("version"))
                and bool((manifest.get("dbSchema") or {}).get("tenant"))
                and bool(manifest.get("createdAt")),
                f"format={manifest.get('manifestFormat')} app={(manifest.get('app') or {}).get('version')}")
    suite.check("清单 integrity.status = complete", (manifest.get("integrity") or {}).get("status") == "complete",
                str((manifest.get("integrity") or {}).get("failures")))
    consistency = manifest.get("consistency") or {}
    suite.check("停机口径：清单 consistency.status = stop-the-world-verified",
                consistency.get("status") == "stop-the-world-verified",
                f"status={consistency.get('status')} mode={consistency.get('freezeMode')}")
    suite.check("停机口径：清单 sameRestorePointGuaranteed = true 且未被拒绝",
                consistency.get("sameRestorePointGuaranteed") is True
                and consistency.get("restorePointAccepted") is True,
                f"{consistency.get('sameRestorePointGuaranteed')} / {consistency.get('restorePointAccepted')}")
    suite.check("停机口径：清单写明正式前置条件与「文件完整性≠跨数据库一致性」",
                "停止应用服务" in str(consistency.get("requiredPrecondition"))
                and "跨数据库一致性" in str(consistency.get("fileIntegrityVsCrossDatabase"))
                and "docs/backup-restore.md" == consistency.get("documentedIn"),
                str(consistency.get("requiredPrecondition"))[:120])
    suite.check("停机口径：写入活动探针记入清单且未观察到写入",
                (consistency.get("detection") or {}).get("observedWriteActivity") is False
                and bool((consistency.get("detection") or {}).get("probes")),
                str((consistency.get("detection") or {}).get("evidence"))[:200])
    suite.check("清单含逐文件 bytes + sha256 与 bundleDigest",
                len(manifest.get("files") or []) >= 3
                and all("sha256" in f and "bytes" in f for f in manifest.get("files") or [])
                and bool((manifest.get("integrity") or {}).get("bundleDigest")),
                f"files={len(manifest.get('files') or [])}")

    # ---------------- 3. 备份包内真实存在 PDF 原件 ----------------
    print("\n### P0-02 3) 验证备份包里真实存在 PDF 原件并逐文件校验哈希")
    pdf_entry = next(
        (item for item in manifest.get("resources") or [] if item.get("id") == resource_id), None,
    )
    suite.check("清单记录了该资料 → 附件的对应关系",
                bool(pdf_entry) and pdf_entry.get("fileRef") == file_ref
                and bool(pdf_entry.get("bundlePath")),
                str(pdf_entry)[:300] if pdf_entry else "缺失")
    pdf_in_bundle = os.path.join(bundle_dir, (pdf_entry or {}).get("bundlePath") or "resources/__missing__.pdf")
    suite.check("备份包内真实存在 PDF 原件文件", os.path.isfile(pdf_in_bundle), pdf_in_bundle)
    bundle_pdf_sha = None
    if os.path.isfile(pdf_in_bundle):
        with open(pdf_in_bundle, "rb") as handle:
            bundle_pdf_bytes = handle.read()
        bundle_pdf_sha = hashlib.sha256(bundle_pdf_bytes).hexdigest()
        suite.check("备份包内 PDF 字节数 = 源文件字节数",
                    len(bundle_pdf_bytes) == len(pdf_bytes), f"{len(bundle_pdf_bytes)} vs {len(pdf_bytes)}")
        suite.check("备份包内 PDF sha256 = 源文件 sha256 = 库内 content_hash",
                    bundle_pdf_sha == pdf_sha == content_hash,
                    f"bundle={bundle_pdf_sha} src={pdf_sha} db={content_hash}")

    file_failures = []
    for entry in manifest.get("files") or []:
        full = os.path.join(bundle_dir, entry["path"])
        if not os.path.isfile(full):
            file_failures.append(f"{entry['path']}: 缺失")
            continue
        with open(full, "rb") as handle:
            digest = hashlib.sha256(handle.read()).hexdigest()
        if digest != entry.get("sha256"):
            file_failures.append(f"{entry['path']}: sha256 不符")
        if os.path.getsize(full) != entry.get("bytes"):
            file_failures.append(f"{entry['path']}: 字节数不符")
    suite.check("清单里每个文件的字节数与 sha256 全部复核通过（python 侧独立计算）",
                not file_failures, str(file_failures[:3]))
    print(f"  清单文件数={len(manifest.get('files') or [])}, "
          f"bundleDigest={(manifest.get('integrity') or {}).get('bundleDigest')}")
    for entry in manifest.get("files") or []:
        print(f"    {entry['path']}  bytes={entry['bytes']}  sha256={entry['sha256']}")
    for item in manifest.get("resources") or []:
        print(f"    资料 {item['id']} → {item.get('bundlePath')} sha256={item.get('sha256')} "
              f"contentHashMatches={item.get('contentHashMatches')}")

    # 清单、包内业务库、附件文件：三方交叉校验（python 侧独立做，不复用脚本自己的结论）
    bundle_tenant_rel = next(
        (db.get("restorePath") for db in manifest.get("databases") or [] if db.get("role") != "control"),
        "db/shinian.sqlite",
    )
    bundle_tenant_path = os.path.join(bundle_dir, bundle_tenant_rel)
    with closing(connect(bundle_tenant_path)) as conn:
        db_resources = conn.execute("SELECT id, file_ref, content_hash FROM resources ORDER BY id").fetchall()
        db_chunk_count = conn.execute("SELECT COUNT(*) FROM resource_chunks").fetchone()[0]
    manifest_resources = {item.get("id"): item for item in manifest.get("resources") or []}
    cross_problems = []
    if set(manifest_resources) != {row["id"] for row in db_resources}:
        cross_problems.append(
            f"清单资料条目 {len(manifest_resources)} 条 vs 库内 {len(db_resources)} 行"
        )
    for row in db_resources:
        item = manifest_resources.get(row["id"])
        if not item:
            cross_problems.append(f"资料 {row['id']} 在包里但清单没有它")
            continue
        if (item.get("fileRef") or None) != row["file_ref"]:
            cross_problems.append(f"资料 {row['id']} fileRef 与库不一致")
        if not row["file_ref"]:
            if item.get("status") != "no_attachment":
                cross_problems.append(f"资料 {row['id']} 无原件却没有 no_attachment 标记")
            continue
        in_bundle = os.path.join(bundle_dir, item.get("bundlePath") or "")
        if not os.path.isfile(in_bundle):
            cross_problems.append(f"资料 {row['id']} 附件不在包里")
            continue
        with open(in_bundle, "rb") as handle:
            file_digest = hashlib.sha256(handle.read()).hexdigest()
        if file_digest != row["content_hash"]:
            cross_problems.append(f"资料 {row['id']} 文件哈希 ≠ 库内 content_hash")
        if item.get("sha256") != file_digest:
            cross_problems.append(f"资料 {row['id']} 清单 sha256 与包内文件不符")
    suite.check("清单、包内业务库、附件文件三方一致（python 独立校验）",
                not cross_problems, str(cross_problems[:4]))
    suite.check("清单记录的解析分段数与包内业务库一致（分段随库快照恢复）",
                (manifest.get("summary") or {}).get("resourceChunkCount") == db_chunk_count
                and db_chunk_count >= 1,
                f"manifest={(manifest.get('summary') or {}).get('resourceChunkCount')} db={db_chunk_count}")

    # ---------------- 4. 主密钥安全 ----------------
    print("\n### P0-02 4) 主密钥：清单只写指纹，不写明文")
    key_info = manifest.get("masterKey") or {}
    key_copy = os.path.join(bundle_dir, "key", "master.key")
    suite.check("清单记录主密钥指纹且 = 演练密钥指纹",
                key_info.get("fingerprint") == expected_fp, f"{key_info.get('fingerprint')} vs {expected_fp}")
    suite.check("主密钥本体默认不在备份包内",
                not os.path.exists(key_copy) and key_info.get("includedInBackup") is False, key_copy)
    plain_secrets = []
    for root, _dirs, names in os.walk(bundle_dir):
        for name in names:
            if name == "manifest.json":
                continue
            full = os.path.join(root, name)
            try:
                with open(full, "rb") as handle:
                    blob = handle.read()
            except OSError:
                continue
            if key_hex.encode() in blob or b"sk-p0-02-drill-secret-key" in blob or b"mcp-p0-02-drill-token" in blob:
                plain_secrets.append(full)
    suite.check("备份包里没有任何明文主密钥 / API Key / MCP token",
                not plain_secrets, str(plain_secrets[:3]))

    # ---------------- 5. 全新目录恢复 ----------------
    print("\n### P0-02 5) 恢复到全新隔离目录")
    restored_dir = os.path.join(base, "restored")
    suite.check("恢复前目标目录不存在", not os.path.exists(restored_dir), restored_dir)
    rc, stdout, stderr = run_restore_bundle(bundle_dir, restored_dir, key_file)
    print(f"  restore-backup 退出码={rc}")
    for line in [ln for ln in stderr.splitlines() if ln.strip()]:
        print(f"  | {line}")
    suite.check("restore-backup.mjs 退出码 0（含主密钥指纹与解密校验）", rc == 0, stderr[-1500:])
    suite.check("stdout 只有恢复目录绝对路径",
                single_stdout_line(stdout) == os.path.abspath(restored_dir), repr(stdout))
    restore_report = {}
    report_path = os.path.join(restored_dir, "RESTORE-REPORT.json")
    if os.path.isfile(report_path):
        with open(report_path, "r", encoding="utf-8") as handle:
            restore_report = json.load(handle)
    suite.check("恢复报告 configRestored = true",
                restore_report.get("configRestored") is True,
                json.dumps(restore_report.get("masterKey"), ensure_ascii=False))
    suite.check("恢复报告记录凭据真实解密成功（ai_settings / mcp_servers 均为 ok）",
                ((restore_report.get("masterKey") or {}).get("decrypt") or {}) ==
                {"aiSettings": "ok", "mcpServer": "ok"},
                json.dumps((restore_report.get("masterKey") or {}).get("decrypt")))
    restored_pdf = os.path.join(restored_dir, "resources", file_ref or "missing.pdf")
    suite.check("恢复目录里存在 PDF 原件", os.path.isfile(restored_pdf), restored_pdf)
    restored_control = os.path.join(restored_dir, "db", "control.sqlite")
    restored_tenant = os.path.join(restored_dir, "db", "shinian.sqlite")
    suite.check("恢复目录含控制库与业务库",
                os.path.isfile(restored_control) and os.path.isfile(restored_tenant),
                f"{restored_control} / {restored_tenant}")
    if rc != 0:
        # 恢复没成功就不要继续：否则空目录会被服务自动迁移成新库，造出「假通过」。
        suite.check("恢复失败 → 后续核对整体跳过（不产生假成功）", False, f"restore rc={rc}")
        suite.report("P0-02 全量备份/完整恢复演练（恢复失败，后续核对跳过）")
        return 1

    # ---------------- 6. 用恢复后的账号登录并核对业务数据 ----------------
    print("\n### P0-02 6) 用恢复后的测试账号登录，逐项核对")
    restored_paths = {
        "control": restored_control,
        "resources": os.path.join(restored_dir, "resources"),
        "master_key": key_file,
    }
    suite.check("恢复失败时不启动任何实例（避免空库自动迁移造成假成功）",
                os.path.isdir(restored_dir) and os.path.isfile(restored_tenant), restored_dir)
    start_server("p0restored", PORT_BUNDLE_RESTORED, restored_tenant, paths=restored_paths,
                 log_name="p0-02-restored")
    rc_client = Client(BASE_BUNDLE_RESTORED)
    body = rc_client.login()
    suite.check("恢复实例可登录（控制库账号已恢复）", body.get("ok") is True, str(body))

    status, res = rc_client.get(f"/api/captures/{cap_a_id}")
    suite.check("恢复后念头 A 可读且原文一致",
                status == 200 and res["capture"]["rawText"].startswith("P0-02 演练念头 A"),
                f"{status} {str(res)[:200]}")

    status, res = rc_client.get(f"/api/plans/{plan_id}")
    restored_plan = (res or {}).get("plan") or {}
    suite.check("恢复后计划内容一致（含 v2 的第三步）",
                status == 200 and restored_plan.get("revision") == 2
                and len(restored_plan.get("content", {}).get("steps") or []) == 3,
                f"{status} revision={restored_plan.get('revision')}")
    status, res = rc_client.get(f"/api/plans/{plan_id}/versions?limit=10")
    suite.check("恢复后计划历史版本 2 条",
                status == 200 and len((res or {}).get("items") or []) == 2, f"{status}")

    status, res = rc_client.get(f"/api/attempts/{attempt_id}")
    restored_attempt = (res or {}).get("attempt") or {}
    suite.check("恢复后失败实践的结论与 outcome 保留",
                status == 200 and restored_attempt.get("outcome") == "failure"
                and "[p0-02-fail]" in str(restored_attempt.get("resultText")),
                f"{status} {str(restored_attempt)[:200]}")

    status, res = rc_client.get(f"/api/experiences/{experience_id}")
    restored_experience = (res or {}).get("experience") or (res or {}).get("capture") or {}
    suite.check("恢复后经验详情可读且标题一致",
                status == 200 and "P0-02 演练经验" in str(restored_experience.get("title") or ""),
                f"{status} {str(restored_experience)[:200]}")

    status, res = rc_client.get("/api/memories?limit=20")
    mem_items = (res or {}).get("items") or (res or {}).get("memories") or []
    suite.check("恢复后记忆列表含该条记忆",
                status == 200 and bool(mem_items), f"{status} {str(mem_items)[:200]}")

    status, res = rc_client.get(f"/api/knowledge-relations?node=experience:{experience_id}")
    rel_items = (res or {}).get("items") or []
    suite.check("恢复后知识关系（经验 → 念头）保留",
                status == 200 and bool(relation_id) and any(x.get("id") == relation_id for x in rel_items),
                f"{status} {str(rel_items)[:300]}")

    status, res = rc_client.get(f"/api/resources/{resource_id}")
    restored_resource = (res or {}).get("resource") or {}
    restored_chunks = restored_resource.get("chunks") or []
    suite.check("恢复后资料解析分段完整（段数一致、页码保留）",
                status == 200 and len(restored_chunks) == chunk_count and chunk_count >= 1
                and all(c.get("page") in (1, 2) for c in restored_chunks),
                f"{status} chunks={len(restored_chunks)} 期望 {chunk_count}")

    # ---------------- 7. 实际打开恢复后的 PDF ----------------
    print("\n### P0-02 7) 实际打开恢复后的 PDF 并读出内容")
    rc, stdout, stderr = extract_pdf_with_product(restored_pdf)
    extracted = {}
    if rc == 0 and stdout.strip():
        try:
            extracted = json.loads(stdout.strip().splitlines()[-1])
        except json.JSONDecodeError:
            extracted = {}
    pages = extracted.get("pages") or []
    joined = " ".join(page.get("text", "") for page in pages)
    suite.check("用产品代码 extractPdfText 打开恢复后的 PDF 成功（exit 0）", rc == 0,
                (stderr or stdout)[-400:])
    suite.check("恢复后的 PDF 能读出两页原文",
                len(pages) == 2 and PDF_PAGE_ONE in joined and PDF_PAGE_TWO in joined,
                f"pages={len(pages)} text={joined[:160]}")
    print(f"  PDF 提取结果: pages={len(pages)} pageUnknown={extracted.get('pageUnknown')}")
    for page in pages:
        print(f"    page {page.get('page')}: {page.get('text')}")

    restored_pdf_sha = None
    if os.path.isfile(restored_pdf):
        with open(restored_pdf, "rb") as handle:
            restored_pdf_sha = hashlib.sha256(handle.read()).hexdigest()
    suite.check("恢复前后 PDF 哈希一致（源 = 包内 = 恢复后）",
                restored_pdf_sha == bundle_pdf_sha == pdf_sha,
                f"restored={restored_pdf_sha} bundle={bundle_pdf_sha} src={pdf_sha}")

    # ---------------- 8. 配置可用性（密钥正确） ----------------
    print("\n### P0-02 8) 用正确主密钥时配置可用")
    status, res = rc_client.get("/api/settings/ai")
    suite.check("恢复后 AI 配置存在且标记已保存密钥",
                status == 200 and ((res or {}).get("config") or {}).get("hasApiKey") is True,
                f"{status} {str(res)[:300]}")
    status, res = rc_client.post("/api/settings/ai/test", {})
    ai_test = ((res or {}).get("test") or {})
    suite.check("恢复后服务端能用该主密钥解开已保存 API Key（错误码不是 ai_not_configured）",
                status == 200 and ai_test.get("errorCode") != "ai_not_configured",
                f"{status} errorCode={ai_test.get('errorCode')} detail={str(ai_test.get('errorDetail'))[:120]}")
    status, res = rc_client.get("/api/mcp/servers")
    servers_list = (res or {}).get("servers") or []
    suite.check("恢复后 MCP 服务器配置存在",
                status == 200 and any(s.get("name") == "p0-02-drill-mcp" for s in servers_list),
                f"{status} {str(servers_list)[:200]}")

    status, res = rc_client.post("/api/captures", {"rawText": "P0-02 恢复后新增念头 [p0-02]"})
    suite.check("恢复实例可继续写入新数据", status == 200, f"{status} {str(res)[:200]}")
    stop_server("p0restored")

    # ---------------- 9. 负例 ----------------
    print("\n### P0-02 9) 负例：缺件 / 篡改 / 缺密钥 / 错密钥 / 旧格式 / 不破坏原数据")

    broken = os.path.join(base, "bundle-missing-attachment")
    shutil.copytree(bundle_dir, broken)
    os.remove(os.path.join(broken, (pdf_entry or {}).get("bundlePath") or "resources/missing.pdf"))
    target_missing = os.path.join(base, "restore-missing")
    rc, stdout, stderr = run_restore_bundle(broken, target_missing, key_file)
    suite.check("删掉一个附件后恢复退出码非 0", rc != 0, f"rc={rc}")
    suite.check("缺件报错指明具体文件与原因",
                "resources/" in stderr and ("缺失" in stderr or "sha256" in stderr), stderr[-500:])
    suite.check("缺件时未创建目标目录", not os.path.exists(target_missing), target_missing)

    tampered = os.path.join(base, "bundle-tampered")
    shutil.copytree(bundle_dir, tampered)
    target_tampered = os.path.join(base, "restore-tampered")
    tampered_pdf = os.path.join(tampered, (pdf_entry or {}).get("bundlePath") or "resources/missing.pdf")
    with open(tampered_pdf, "r+b") as handle:
        blob = bytearray(handle.read())
        flip_at = len(blob) // 2          # 原地改一个字节：字节数不变，只有 sha256 会变
        blob[flip_at] = blob[flip_at] ^ 0xFF
        handle.seek(0)
        handle.write(bytes(blob))
        handle.truncate()
    rc, stdout, stderr = run_restore_bundle(tampered, target_tampered, key_file)
    suite.check("篡改附件一个字节后恢复退出码非 0", rc != 0, f"rc={rc}")
    suite.check("篡改报错包含 sha256 不一致",
                "sha256" in stderr and (pdf_entry or {}).get("bundlePath", "") in stderr, stderr[-500:])
    suite.check("篡改时未创建目标目录", not os.path.exists(target_tampered), target_tampered)

    target_nokey = os.path.join(base, "restore-nokey")
    rc, stdout, stderr = run_restore_bundle(bundle_dir, target_nokey, None)
    suite.check("不给主密钥时退出码 3（数据恢复，但配置不可恢复）", rc == 3, f"rc={rc}")
    suite.check("缺密钥时明确列出不可恢复的配置项",
                "ai_settings.api_key_ciphertext" in stderr and "mcp_servers.auth_token_ciphertext" in stderr,
                stderr[-600:])
    nokey_report_path = os.path.join(target_nokey, "RESTORE-REPORT.json")
    if os.path.isfile(nokey_report_path):
        with open(nokey_report_path, "r", encoding="utf-8") as handle:
            nokey_report = json.load(handle)
        suite.check("缺密钥报告 configRestored=false 且数据仍已恢复",
                    nokey_report.get("configRestored") is False
                    and nokey_report.get("status") == "restored-without-config",
                    json.dumps(nokey_report.get("status")))
    else:
        suite.check("缺密钥报告 configRestored=false 且数据仍已恢复", False, nokey_report_path)

    wrong_key = os.path.join(base, "wrong-master.key")
    write_master_key(wrong_key, f"p0-02-wrong-key-{STAMP}")
    target_wrong = os.path.join(base, "restore-wrongkey")
    rc, stdout, stderr = run_restore_bundle(bundle_dir, target_wrong, wrong_key)
    suite.check("错误主密钥时退出码 3（不是 0，不谎报成功）", rc == 3, f"rc={rc}")
    suite.check("错密钥报错指出指纹不匹配且说明配置不可恢复",
                "不匹配" in stderr and expected_fp in stderr, stderr[-600:])
    require_target = os.path.join(base, "restore-requirekey")
    rc, stdout, stderr = run_restore_bundle(bundle_dir, require_target, wrong_key, extra=["--require-key"])
    suite.check("--require-key + 错密钥 → 退出码 1 且目标未被创建",
                rc == 1 and not os.path.exists(require_target), f"rc={rc}")

    legacy = os.path.join(base, "bundle-legacy-single-db")
    os.makedirs(legacy, exist_ok=True)
    shutil.copyfile(tenant_db, os.path.join(legacy, "shinian-backup-legacy.sqlite"))
    rc, stdout, stderr = run_restore_bundle(legacy, os.path.join(base, "restore-legacy"))
    suite.check("无 manifest.json 的旧单库备份 → 拒绝并说明缺清单",
                rc == 1 and "manifest.json" in stderr, stderr[-400:])
    old_format = os.path.join(base, "bundle-format-1")
    shutil.copytree(bundle_dir, old_format)
    with open(os.path.join(old_format, "manifest.json"), "r", encoding="utf-8") as handle:
        old_manifest = json.load(handle)
    old_manifest["manifestFormat"] = 1
    with open(os.path.join(old_format, "manifest.json"), "w", encoding="utf-8") as handle:
        json.dump(old_manifest, handle, ensure_ascii=False)
    rc, stdout, stderr = run_restore_bundle(old_format, os.path.join(base, "restore-format-1"))
    suite.check("manifestFormat=1 的旧清单 → 拒绝并说明支持的格式",
                rc == 1 and "manifestFormat" in stderr, stderr[-400:])

    keep_dir = os.path.join(base, "keep-target")
    os.makedirs(keep_dir, exist_ok=True)
    keep_file = os.path.join(keep_dir, "KEEP.txt")
    keep_text = "原有数据，恢复失败时不许动"
    with open(keep_file, "w", encoding="utf-8") as handle:
        handle.write(keep_text)
    keep_hash = hashlib.sha256(keep_text.encode("utf-8")).hexdigest()
    rc, stdout, stderr = run_restore_bundle(tampered, keep_dir, key_file, extra=["--force"])
    with open(keep_file, "r", encoding="utf-8") as handle:
        keep_after = handle.read()
    suite.check("失败恢复（--force）后原目录内容完全未变",
                rc != 0 and hashlib.sha256(keep_after.encode("utf-8")).hexdigest() == keep_hash
                and os.listdir(keep_dir) == ["KEEP.txt"],
                f"rc={rc} files={os.listdir(keep_dir)}")
    rc, stdout, stderr = run_restore_bundle(bundle_dir, keep_dir, key_file)
    suite.check("目标非空且未加 --force → 拒绝覆盖并提示原目录保留方式",
                rc == 1 and "拒绝覆盖" in stderr and "pre-restore" in stderr, stderr[-500:])
    suite.check("拒绝覆盖后目标目录仍只有原文件", os.listdir(keep_dir) == ["KEEP.txt"], str(os.listdir(keep_dir)))

    force_target = os.path.join(base, "force-target")
    os.makedirs(force_target, exist_ok=True)
    with open(os.path.join(force_target, "OLD.txt"), "w", encoding="utf-8") as handle:
        handle.write("旧数据")
    rc, stdout, stderr = run_restore_bundle(bundle_dir, force_target, key_file, extra=["--force"])
    preserved = [n for n in os.listdir(base) if n.startswith("force-target.pre-restore-")]
    suite.check("--force 覆盖成功且旧目录被改名保留（未删除）",
                rc == 0 and bool(preserved)
                and os.path.isfile(os.path.join(base, preserved[0], "OLD.txt")),
                f"rc={rc} preserved={preserved}")

    traversal = os.path.join(base, "bundle-traversal")
    shutil.copytree(bundle_dir, traversal)
    with open(os.path.join(traversal, "manifest.json"), "r", encoding="utf-8") as handle:
        trav_manifest = json.load(handle)
    trav_manifest["files"].append(
        {"path": "../../evil.txt", "role": "resource", "bytes": 1, "sha256": "0" * 64}
    )
    with open(os.path.join(traversal, "manifest.json"), "w", encoding="utf-8") as handle:
        json.dump(trav_manifest, handle, ensure_ascii=False)
    rc, stdout, stderr = run_restore_bundle(traversal, os.path.join(base, "restore-traversal"))
    suite.check("清单含 .. 穿越路径 → 拒绝（unsafe_path）",
                rc == 1 and "不安全路径" in stderr, stderr[-400:])

    # ---------------- 10) 备份端负例 ----------------
    print("\n### P0-02 10) 备份端负例：缺原件 / 原件被改 / 无主密钥 / --verify-only 都不许假成功")
    neg_dir = os.path.join(base, "backup-negatives")
    neg_db_dir = os.path.join(neg_dir, "db")
    neg_res_dir = os.path.join(neg_dir, "resources")
    os.makedirs(neg_db_dir, exist_ok=True)
    os.makedirs(neg_res_dir, exist_ok=True)
    neg_control = os.path.join(neg_db_dir, "control.sqlite")
    neg_tenant = os.path.join(neg_db_dir, "shinian.sqlite")
    shutil.copyfile(control_db, neg_control)
    shutil.copyfile(tenant_db, neg_tenant)
    neg_pdf = os.path.join(neg_res_dir, file_ref or "missing.pdf")

    # 10a) 库里有记录、原件不在目录里（AUDIT-009B 的原始缺陷形态）
    rc, stdout, stderr = run_backup_all(
        os.path.join(base, "bundle-neg-missing"), neg_control, neg_tenant, neg_res_dir, key_file
    )
    neg_manifest = load_manifest(os.path.join(base, "bundle-neg-missing"))
    neg_failures = (neg_manifest.get("integrity") or {}).get("failures") or []
    suite.check("10a 库内有资料行但原件缺失 → backup-all 退出码非 0（不再表面成功）",
                rc != 0, f"rc={rc}")
    suite.check("10a 失败时不向 stdout 输出备份目录（不给成功信号）", stdout.strip() == "", repr(stdout))
    suite.check("10a 清单 integrity.status = incomplete 且留下失败原因",
                (neg_manifest.get("integrity") or {}).get("status") == "incomplete"
                and any("缺少资料原件" in str(x) for x in neg_failures),
                str(neg_failures)[:300])
    suite.check("10a 失败原因点名具体 file_ref 与资料 id",
                (file_ref or "") in stderr and (resource_id or "") in stderr, stderr[-500:])
    suite.check("10a 清单摘要 missingAttachments >= 1",
                ((neg_manifest.get("summary") or {}).get("missingAttachments") or 0) >= 1,
                str((neg_manifest.get("summary") or {}).get("missingAttachments")))
    neg_restore_target = os.path.join(base, "restore-neg-missing")
    rc, stdout, stderr = run_restore_bundle(os.path.join(base, "bundle-neg-missing"), neg_restore_target, key_file)
    suite.check("10a 不完整的包 → 恢复端拒绝且不创建目标目录",
                rc == 1 and not os.path.exists(neg_restore_target) and "incomplete" in stderr,
                f"rc={rc} {stderr[-300:]}")

    # 10b) 原件存在但与库内 content_hash 不符（字节数不变，只有哈希变了）
    with open(neg_pdf, "wb") as handle:
        blob = bytearray(pdf_bytes)
        blob[len(blob) // 2] ^= 0xFF
        handle.write(bytes(blob))
    rc, stdout, stderr = run_backup_all(
        os.path.join(base, "bundle-neg-hash"), neg_control, neg_tenant, neg_res_dir, key_file
    )
    neg_hash_manifest = load_manifest(os.path.join(base, "bundle-neg-hash"))
    suite.check("10b 原件与库内 content_hash 不一致 → 退出码非 0", rc != 0, f"rc={rc}")
    suite.check("10b 报错指出 content_hash 不一致并给出两个哈希",
                "content_hash 不一致" in stderr and (file_ref or "") in stderr, stderr[-500:])
    suite.check("10b 清单标记 incomplete 且 mismatchedAttachments >= 1",
                (neg_hash_manifest.get("integrity") or {}).get("status") == "incomplete"
                and ((neg_hash_manifest.get("summary") or {}).get("mismatchedAttachments") or 0) >= 1,
                str((neg_hash_manifest.get("summary") or {}).get("mismatchedAttachments")))

    # 10c) 主密钥不在：不能假装「加密配置也能恢复」
    with open(neg_pdf, "wb") as handle:
        handle.write(pdf_bytes)
    missing_key = os.path.join(base, "no-such-master.key")
    rc, stdout, stderr = run_backup_all(
        os.path.join(base, "bundle-neg-nokey"), neg_control, neg_tenant, neg_res_dir, missing_key
    )
    neg_nokey_manifest = load_manifest(os.path.join(base, "bundle-neg-nokey"))
    neg_key_info = neg_nokey_manifest.get("masterKey") or {}
    suite.check("10c 主密钥文件不存在 → backup-all 退出码非 0（配置恢复不了要说出来）",
                rc != 0 and "主密钥文件不存在" in stderr, f"rc={rc} {stderr[-300:]}")
    suite.check("10c 清单 masterKey.filePresent=false 且没有指纹",
                neg_key_info.get("filePresent") is False and not neg_key_info.get("fingerprint"),
                str(neg_key_info)[:300])

    # 10d) --verify-only 承诺「不动任何文件」：备份包目录内容必须完全不变
    bundle_listing_before = sorted(os.listdir(bundle_dir))
    verify_only_target = os.path.join(base, "verify-only-target")
    verify_report = os.path.join(base, "verify-only-report.json")
    rc, stdout, stderr = run_restore_bundle(
        bundle_dir, verify_only_target, key_file, extra=["--verify-only", "--verify-report", verify_report]
    )
    suite.check("10d --verify-only 退出码 0 且不创建目标目录",
                rc == 0 and not os.path.exists(verify_only_target), f"rc={rc} {stderr[-300:]}")
    suite.check("10d --verify-only 未改动备份包目录（没有写进包里的报告文件）",
                sorted(os.listdir(bundle_dir)) == bundle_listing_before,
                str(sorted(os.listdir(bundle_dir))[:6]))
    verify_payload = {}
    if os.path.isfile(verify_report):
        with open(verify_report, "r", encoding="utf-8") as handle:
            verify_payload = json.load(handle)
    suite.check("10d --verify-only 的校验报告写到指定路径且状态正确",
                verify_payload.get("status") in ("verified", "verified-without-config"),
                f"{verify_report} status={verify_payload.get('status')}")

    # ---------------- 11) 备份期间并发写入，仍必须是一致恢复点 ----------------
    print("\n### P0-02 11) 备份期间并发写入：包必须是一致恢复点，不是「表面成功」")
    conc_dir = os.path.join(base, "concurrent")
    conc_db_dir = os.path.join(conc_dir, "db")
    conc_res_dir = os.path.join(conc_dir, "resources")
    os.makedirs(conc_db_dir, exist_ok=True)
    os.makedirs(conc_res_dir, exist_ok=True)
    conc_control = os.path.join(conc_db_dir, "control.sqlite")
    conc_tenant = os.path.join(conc_db_dir, "shinian.sqlite")
    conc_key = os.path.join(conc_dir, "master.key")
    write_master_key(conc_key, f"p0-02-concurrent-{STAMP}")
    start_server(
        "p0conc", PORT_BUNDLE_SRC, conc_tenant,
        paths={"control": conc_control, "resources": conc_res_dir, "master_key": conc_key},
        log_name="p0-02-concurrent",
    )
    conc_client = Client(BASE_BUNDLE_SRC)
    conc_client.login()
    status, res = conc_client.post(
        "/api/resources/upload",
        {
            "filename": "p0-02-concurrent.pdf",
            "contentBase64": base64.b64encode(pdf_bytes).decode("ascii"),
            "title": "P0-02 并发演练 PDF",
        },
    )
    suite.check("11 并发实例先上传一份 PDF 原件", status in (200, 201), f"{status} {str(res)[:200]}")
    status, res = conc_client.post(
        "/api/resources",
        {"title": "并发前文本资料", "text": "并发前的文本资料正文", "resourceType": "text"},
    )
    suite.check("11 并发实例先写入一条无原件资料（文本）", status in (200, 201), f"{status} {str(res)[:200]}")
    with closing(connect(conc_tenant)) as conn:
        conc_pre = {
            "captures": conn.execute("SELECT COUNT(*) FROM captures").fetchone()[0],
            "attempts": conn.execute("SELECT COUNT(*) FROM attempts").fetchone()[0],
            "resources": conn.execute("SELECT COUNT(*) FROM resources").fetchone()[0],
        }
    writers = [Writer(BASE_BUNDLE_SRC, f"p002c-{STAMP}"), ResourceWriter(BASE_BUNDLE_SRC, f"p002c-{STAMP}")]
    for w in writers:
        w.start()
    time.sleep(0.4)
    # 11a) 有运行中的写入者 + 没有显式接受在线快照 → 正式入口必须拒绝，且不写入任何目录。
    refused_dir = os.path.join(base, "bundle-concurrent-refused")
    rc_ref, out_ref, err_ref = run_backup_all(
        refused_dir, conc_control, conc_tenant, conc_res_dir, conc_key
    )
    suite.check("11a 检测到运行中写入者时默认入口拒绝（退出码 2）", rc_ref == 2,
                f"rc={rc_ref} {err_ref[-500:]}")
    suite.check("11a 拒绝时不给出成功信号（stdout 为空）且未创建备份目录",
                out_ref.strip() == "" and not os.path.exists(refused_dir),
                f"stdout={out_ref!r} exists={os.path.exists(refused_dir)}")
    suite.check("11a 拒绝信息写明停机前提、--offline / --online 两条出路与写入证据",
                "拒绝" in err_ref and "停机" in err_ref and "--offline" in err_ref and "--online" in err_ref
                and ("data_version" in err_ref or "WAL" in err_ref),
                err_ref[-700:])
    # 11b) 显式 --online：允许在线快照，但清单必须如实标注混合时点。
    conc_bundle = os.path.join(base, "bundle-concurrent")
    rc, stdout, stderr = run_backup_all(
        conc_bundle, conc_control, conc_tenant, conc_res_dir, conc_key, extra=["--online"]
    )
    for w in writers:
        w.stop_event.set()
    for w in writers:
        w.join(timeout=30)
    with closing(connect(conc_tenant)) as conn:
        conc_post = {
            "captures": conn.execute("SELECT COUNT(*) FROM captures").fetchone()[0],
            "attempts": conn.execute("SELECT COUNT(*) FROM attempts").fetchone()[0],
            "resources": conn.execute("SELECT COUNT(*) FROM resources").fetchone()[0],
        }
    stop_server("p0conc")
    writer_errors = [e for w in writers for e in w.errors]
    suite.check("11 备份期间确有并发写入发生（写入次数 > 0）",
                sum(w.iterations for w in writers) > 0,
                f"captures/attempts={writers[0].iterations} resources={writers[1].iterations} errors={writer_errors[:2]}")
    suite.check("11 并发写入下 backup-all 仍然退出码 0", rc == 0, f"rc={rc} {stderr[-400:]}")
    conc_manifest = load_manifest(conc_bundle)
    suite.check("11 并发写入下清单标记 complete",
                (conc_manifest.get("integrity") or {}).get("status") == "complete",
                str((conc_manifest.get("integrity") or {}).get("failures"))[:300])
    conc_consistency = conc_manifest.get("consistency") or {}
    suite.check("11 在线备份清单如实标注 mixed-point-in-time-*（不谎报同一恢复点）",
                str(conc_consistency.get("status", "")).startswith("mixed-point-in-time-")
                and conc_consistency.get("sameRestorePointGuaranteed") is False
                and conc_consistency.get("freezeMode") == "explicit-online",
                f"status={conc_consistency.get('status')} "
                f"guaranteed={conc_consistency.get('sameRestorePointGuaranteed')} "
                f"mode={conc_consistency.get('freezeMode')}")
    suite.check("11 在线备份清单记录了写入证据（探针实际观察到提交）",
                (conc_consistency.get("detection") or {}).get("observedWriteActivity") is True
                and bool((conc_consistency.get("detection") or {}).get("evidence")),
                str((conc_consistency.get("detection") or {}).get("evidence"))[:300])
    conc_tenant_copy = os.path.join(conc_bundle, "db", "shinian.sqlite")
    with closing(connect(conc_tenant_copy)) as conn:
        integrity = conn.execute("PRAGMA integrity_check").fetchone()[0]
        fk_rows = conn.execute("PRAGMA foreign_key_check").fetchall()
        torn_attempts = conn.execute(
            "SELECT COUNT(*) FROM attempts a LEFT JOIN captures c ON c.id = a.capture_id WHERE c.id IS NULL"
        ).fetchone()[0]
        torn_refs = conn.execute(
            "SELECT COUNT(*) FROM attempt_references r "
            "LEFT JOIN attempts a1 ON a1.id = r.from_attempt_id "
            "LEFT JOIN attempts a2 ON a2.id = r.to_attempt_id "
            "WHERE a1.id IS NULL OR a2.id IS NULL"
        ).fetchone()[0]
        snap_counts = {
            "captures": conn.execute("SELECT COUNT(*) FROM captures").fetchone()[0],
            "attempts": conn.execute("SELECT COUNT(*) FROM attempts").fetchone()[0],
            "resources": conn.execute("SELECT COUNT(*) FROM resources").fetchone()[0],
        }
        snap_rows = conn.execute(
            "SELECT id, file_ref, content_hash FROM resources ORDER BY id"
        ).fetchall()
    suite.check("11 并发快照 integrity_check = ok 且 foreign_key_check 无错误",
                integrity == "ok" and not fk_rows, f"{integrity} fk={len(fk_rows)}")
    suite.check("11 并发快照没有撕裂：尝试都挂在存在的念头上、引用两端都存在",
                torn_attempts == 0 and torn_refs == 0, f"torn_attempts={torn_attempts} torn_refs={torn_refs}")
    suite.check("11 并发快照记录数落在备份前后区间（是某一时刻的一致点，不是拼装）",
                all(conc_pre[k] <= snap_counts[k] <= conc_post[k] for k in snap_counts),
                f"pre={conc_pre} snap={snap_counts} post={conc_post}")
    conc_manifest_resources = {item.get("id"): item for item in conc_manifest.get("resources") or []}
    conc_problems = []
    if set(conc_manifest_resources) != {row["id"] for row in snap_rows}:
        conc_problems.append("清单资料条目与并发快照里的 resources 行不一致")
    for row in snap_rows:
        item = conc_manifest_resources.get(row["id"]) or {}
        if (item.get("fileRef") or None) != row["file_ref"]:
            conc_problems.append(f"资料 {row['id']} fileRef 与快照不一致")
        if not row["file_ref"]:
            continue
        target_file = os.path.join(conc_bundle, item.get("bundlePath") or "")
        if not os.path.isfile(target_file):
            conc_problems.append(f"资料 {row['id']} 附件不在包里")
            continue
        with open(target_file, "rb") as handle:
            digest = hashlib.sha256(handle.read()).hexdigest()
        if digest != row["content_hash"]:
            conc_problems.append(f"资料 {row['id']} 附件哈希 ≠ 快照内 content_hash")
    suite.check("11 并发包内每条资料都有原件且哈希与该快照一致（资料与附件对齐）",
                not conc_problems, str(conc_problems[:4]))
    suite.check("11 并发包里的无原件资料被标为 no_attachment（不被当成缺件）",
                all(
                    (item.get("status") == "no_attachment")
                    for item in conc_manifest.get("resources") or []
                    if not item.get("fileRef")
                ),
                str([(i.get("status"), i.get("fileRef")) for i in (conc_manifest.get("resources") or [])][:4]))
    conc_restored = os.path.join(base, "restore-concurrent")
    rc, stdout, stderr = run_restore_bundle(conc_bundle, conc_restored, conc_key)
    suite.check("11 并发包可恢复到全新目录（退出码 0）", rc == 0, f"rc={rc} {stderr[-400:]}")
    conc_pdf_row = next((row for row in snap_rows if row["file_ref"]), None)
    if conc_pdf_row:
        restored_pdf_path = os.path.join(conc_restored, "resources", conc_pdf_row["file_ref"])
        suite.check("11 并发包恢复后的 PDF 哈希 = 源 PDF 哈希",
                    os.path.isfile(restored_pdf_path)
                    and file_sha256(restored_pdf_path) == pdf_sha,
                    restored_pdf_path)

    # ---------------- 12) --include-master-key：显式选项才行 ----------------
    print("\n### P0-02 12) --include-master-key 显式选项：默认不含密钥，显式才含")
    withkey_bundle = os.path.join(base, "bundle-withkey")
    rc, stdout, stderr = run_backup_all(
        withkey_bundle, control_db, tenant_db, resource_dir, key_file, extra=["--include-master-key"]
    )
    withkey_manifest = load_manifest(withkey_bundle)
    withkey_info = withkey_manifest.get("masterKey") or {}
    withkey_file = os.path.join(withkey_bundle, "key", "master.key")
    suite.check("12 显式 --include-master-key 时密钥进包且清单标注 includedInBackup=true",
                rc == 0 and os.path.isfile(withkey_file) and withkey_info.get("includedInBackup") is True,
                f"rc={rc} {str(withkey_info)[:200]}")
    suite.check("12 包内密钥文件哈希 = 源密钥文件哈希（不是被改过的副本）",
                os.path.isfile(withkey_file) and file_sha256(withkey_file) == file_sha256(key_file))
    suite.check("12 包内密钥指纹仍与演练密钥一致",
                withkey_info.get("fingerprint") == expected_fp,
                f"{withkey_info.get('fingerprint')} vs {expected_fp}")
    suite.check("12 对照组：不带该选项的包里没有 key/master.key",
                not os.path.exists(os.path.join(bundle_dir, "key", "master.key")))
    rc, stdout, stderr = run_restore_bundle(withkey_bundle, os.path.join(base, "restore-withkey"), withkey_file)
    withkey_report = {}
    withkey_report_path = os.path.join(base, "restore-withkey", "RESTORE-REPORT.json")
    if os.path.isfile(withkey_report_path):
        with open(withkey_report_path, "r", encoding="utf-8") as handle:
            withkey_report = json.load(handle)
    suite.check("12 用包内密钥恢复：退出码 0 且 configRestored=true",
                rc == 0 and withkey_report.get("configRestored") is True,
                f"rc={rc} status={withkey_report.get('status')}")

    # ---------------- 13) 模拟停机：官方灾备口径的完整备份 → 恢复闭环 ----------------
    print("\n### P0-02 13) 模拟停机（无并发写入者）复验官方 --offline 灾备口径")
    stop_server("p0src")  # 幂等：已经停过也不报错
    stopped_bundle = os.path.join(base, "bundle-stopped-drill")
    rc, stdout, stderr = run_backup_all(
        stopped_bundle, control_db, tenant_db, resource_dir, key_file, extra=["--offline"]
    )
    stopped_manifest = load_manifest(stopped_bundle)
    stopped_consistency = stopped_manifest.get("consistency") or {}
    suite.check("13 停机后 --offline 备份退出码 0（没有因为加了限制而破坏停机备份能力）",
                rc == 0, f"rc={rc} {stderr[-500:]}")
    suite.check("13 停机备份清单 consistency.status = stop-the-world-verified",
                stopped_consistency.get("status") == "stop-the-world-verified",
                f"status={stopped_consistency.get('status')}")
    suite.check("13 停机备份未观察到写入且承诺同一恢复点",
                (stopped_consistency.get("detection") or {}).get("observedWriteActivity") is False
                and stopped_consistency.get("sameRestorePointGuaranteed") is True
                and stopped_consistency.get("restorePointAccepted") is True,
                str(stopped_consistency.get("detection", {}).get("evidence"))[:200])
    stopped_target = os.path.join(base, "restore-stopped-drill")
    rc, stdout, stderr = run_restore_bundle(stopped_bundle, stopped_target, key_file)
    stopped_report = {}
    stopped_report_path = os.path.join(stopped_target, "RESTORE-REPORT.json")
    if os.path.isfile(stopped_report_path):
        with open(stopped_report_path, "r", encoding="utf-8") as handle:
            stopped_report = json.load(handle)
    suite.check("13 停机备份可恢复（退出码 0 且 configRestored=true）",
                rc == 0 and stopped_report.get("configRestored") is True,
                f"rc={rc} status={stopped_report.get('status')} {stderr[-300:]}")
    suite.check("13 恢复报告原样记录备份一致性口径（恢复不会谎称补回时间点）",
                (stopped_report.get("bundleConsistency") or {}).get("status") == "stop-the-world-verified"
                and (stopped_report.get("bundleConsistency") or {}).get("sameRestorePointGuaranteed") is True,
                str(stopped_report.get("bundleConsistency"))[:200])

    # ---------------- 14) 测试环境路径隔离 / 语法检查 / import 安全 ----------------
    print("\n### P0-02 14) 测试环境路径隔离、node --check 语法验证与 import 安全")

    def _blocked(sample, label):
        try:
            assert_isolated(sample, label)
        except IsolationError:
            return True
        return False

    suite.check("14 隔离守卫自检：仓库真实库/备份路径被拦住、临时根内放行",
                _blocked(os.path.join(ROOT, "db", "shinian.sqlite"), "仓库业务库")
                and _blocked(os.path.join(ROOT, "db", "control.sqlite"), "仓库控制库")
                and _blocked(os.path.join(ROOT, "backups", "x.sqlite"), "仓库备份目录")
                and assert_isolated(os.path.join(base, "selftest-ok.sqlite"), "临时根内") is not None)
    suite.check("14 全部测试数据路径位于本次唯一临时根内",
                all(assert_isolated(path, "临时根自检") is not None
                    for path in (control_db, tenant_db, resource_dir, key_file, base)),
                WORK_ROOT_REAL)
    # 语法检查必须用 node --check（不能用 node -e "import(...)"：会让 main() 真跑起来）
    for script in ("scripts/backup-all.mjs", "scripts/restore-backup.mjs"):
        rc_check, out_check, err_check = node_check(script)
        suite.check(f"14 node --check 语法通过：{script}", rc_check == 0,
                    f"rc={rc_check} {(err_check or out_check)[-300:]}")
    # 普通 import 只加载定义，不执行 main()：这正是 §7 真实库误触的根因
    import_probe = os.path.join(base, "import-probe")
    os.makedirs(import_probe, exist_ok=True)
    probe_script = os.path.join(import_probe, "probe.mjs")
    with open(probe_script, "w", encoding="utf-8") as handle:
        handle.write(
            "import { pathToFileURL } from 'node:url';\n"
            "for (const spec of ['scripts/backup-all.mjs', 'scripts/restore-backup.mjs']) {\n"
            "  const m = await import(pathToFileURL(spec).href);\n"
            "  console.log(spec + ' isDirectRun=' + m.isDirectRun());\n"
            "}\n"
            "console.log('no-side-effects');\n"
        )
    probe_backup_dir = os.path.join(base, "backups-should-not-appear")
    rc_imp, out_imp, err_imp = run_node([probe_script], timeout=120)
    repo_backups_before = sorted(os.listdir(os.path.join(ROOT, "backups"))) if os.path.isdir(os.path.join(ROOT, "backups")) else []
    suite.check("14 普通 import 不执行 main()（isDirectRun=false，无任何备份副作用）",
                rc_imp == 0 and out_imp.count("isDirectRun=false") == 2
                and "no-side-effects" in out_imp
                and not os.path.exists(probe_backup_dir),
                f"rc={rc_imp} out={out_imp[-200:]!r} err={err_imp[-300:]!r}")
    suite.check("14 import 前后仓库 backups/ 目录条目未变（没有回退到默认备份目录）",
                sorted(os.listdir(os.path.join(ROOT, "backups"))) == repo_backups_before if os.path.isdir(os.path.join(ROOT, "backups")) else True,
                f"{repo_backups_before[-4:]}")

    # 14a) 目标指向仓库 db/ → 必须在创建目录前立即失败（退出码 3），且真实目录不留痕迹
    repo_db = os.path.join(ROOT, "db")
    forbidden_out = os.path.join(repo_db, "p0-02-forbidden-bundle")
    repo_db_before = sorted(os.listdir(repo_db))
    rc_bad, out_bad, err_bad = run_node([
        "scripts/backup-all.mjs", "--offline",
        "--out", forbidden_out,
        "--control", control_db,
        "--tenant", tenant_db,
        "--resource-dir", resource_dir,
        "--key-file", key_file,
    ], timeout=120)
    suite.check("14a 目标指向仓库 db/ → 立即失败（退出码 3，非 0/非 2）",
                rc_bad == 3, f"rc={rc_bad} {err_bad[-500:]}")
    suite.check("14a 越界被拒绝且不写入：仓库 db/ 没有多出任何条目、stdout 为空",
                out_bad.strip() == "" and sorted(os.listdir(repo_db)) == repo_db_before
                and not os.path.exists(forbidden_out),
                f"stdout={out_bad!r} created={os.path.exists(forbidden_out)} "
                f"diff={sorted(set(os.listdir(repo_db)) - set(repo_db_before))}")
    suite.check("14a 越界报错指出「实际位置」与「测试临时根」，并说明目录联接按 realpath 判定",
                "越界" in err_bad and WORK_ROOT_REAL in err_bad
                and ("目录联接" in err_bad or "符号链接" in err_bad),
                err_bad[-600:])

    # 14b) 目录联接（junction）指向仓库 db/ → 按解析后的实际位置拒绝
    junction = os.path.join(base, "junction-to-repo-db")
    made_junction = False
    if os.name == "nt":
        try:
            subprocess.run(["cmd", "/c", "mklink", "/J", junction, repo_db],
                           env=build_clean_os_env(),
                           capture_output=True, text=True, timeout=30)
            made_junction = os.path.isdir(junction)
        except Exception:
            made_junction = False
    if made_junction:
        rc_j, out_j, err_j = run_node([
            "scripts/backup-all.mjs", "--offline",
            "--out", os.path.join(junction, "junction-bundle"),
            "--control", control_db,
            "--tenant", tenant_db,
            "--resource-dir", resource_dir,
            "--key-file", key_file,
        ], timeout=120)
        real_out = real_location(os.path.join(junction, "junction-bundle"))
        suite.check("14b 目录联接指向仓库 db/ → 按实际位置拒绝（退出码 3，未写入）",
                    rc_j == 3 and "越界" in err_j
                    and not os.path.exists(os.path.join(repo_db, "junction-bundle"))
                    and real_location(repo_db) in real_out,
                    f"rc={rc_j} real={real_out} err={err_j[-400:]}")
        try:
            subprocess.run(["cmd", "/c", "rmdir", junction], env=build_clean_os_env(), capture_output=True, text=True, timeout=30)
        except Exception:
            pass
    else:
        suite.check("14b 目录联接用例跳过（当前平台/权限不支持 mklink /J）", True)

    # 14c) 测试模式参数缺失 → 立即失败，不回退到仓库默认路径
    rc_miss, out_miss, err_miss = run_node(
        ["scripts/backup-all.mjs", "--out", os.path.join(base, "backups-partial")], timeout=120
    )
    suite.check("14c 测试模式参数缺失 → 立即失败（退出码 3）且不创建目录",
                rc_miss == 3 and out_miss.strip() == ""
                and not os.path.exists(os.path.join(base, "backups-partial"))
                and "--control" in err_miss,
                f"rc={rc_miss} {err_miss[-400:]}")

    # 14d) 恢复 CLI 同样受隔离约束：目标指向仓库 backups/ 立即失败
    rc_res, out_res, err_res = run_node([
        "scripts/restore-backup.mjs",
        "--bundle", bundle_dir,
        "--target", os.path.join(ROOT, "backups", "p0-02-forbidden-restore"),
        "--master-key-file", key_file,
    ], timeout=120)
    suite.check("14d 恢复目标指向仓库 backups/ → 立即失败且不创建目录",
                rc_res != 0 and out_res.strip() == ""
                and not os.path.exists(os.path.join(ROOT, "backups", "p0-02-forbidden-restore"))
                and "越界" in err_res,
                f"rc={rc_res} {err_res[-400:]}")

    ok = suite.report("P0-02 全量备份/完整恢复演练")
    print(f"备份包: {bundle_dir}")
    print(f"恢复目录: {restored_dir}")
    return 0 if ok else 1


def main():
    parser = argparse.ArgumentParser(description="拾念备份/恢复演练")
    parser.add_argument("--only", choices=["all", "legacy", "bundle"], default="all",
                        help="all=旧单库套件 + P0-02 全量备份包套件（默认）")
    args, _unknown = parser.parse_known_args()

    # 先建立独占工作根并自检隔离守卫，再建子目录：任何越界都在创建/写入任何文件之前失败。
    init_workdir()
    assert_test_isolation_selftest()
    print(f"测试临时根（唯一）: {WORK_ROOT_REAL}")
    print(f"动态空闲端口: main={PORT_MAIN}, restored={PORT_RESTORED}, bundle_src={PORT_BUNDLE_SRC}, bundle_restored={PORT_BUNDLE_RESTORED}")
    ensure_work_dirs()
    results = {}
    if args.only in ("all", "legacy"):
        results["legacy"] = run_legacy_suite()
    if args.only in ("all", "bundle"):
        results["bundle"] = run_bundle_suite()
    print(f"\n工作目录: {WORK_ROOT}")
    for name, code in results.items():
        print(f"  {name}: {'PASS' if code == 0 else 'FAIL'} (exit {code})")
    return 0 if all(code == 0 for code in results.values()) else 1


if __name__ == "__main__":
    exit_code = 1
    try:
        exit_code = main()
    except IsolationError as exc:  # 路径越界：立即失败，不继续演练
        print(f"FAIL  测试环境路径隔离失败（演练未开始/已中止）: {exc}", file=sys.stderr)
        exit_code = 3
    except Exception as exc:  # 未预期异常也要保证服务停止
        print(f"FAIL  演练异常终止: {exc!r}")
        import traceback

        traceback.print_exc()
        exit_code = 1
    finally:
        for name in list(servers):
            try:
                stop_server(name)
            except Exception:
                pass
        if exit_code == 0 and not os.environ.get("SHINIAN_KEEP_TEST_ARTIFACTS") and _TRUSTED_CTX is not None:
            try:
                cleanup_trusted_context(_TRUSTED_CTX, repo_root=ROOT)
                print("演练库与临时备份已清理（设置 SHINIAN_KEEP_TEST_ARTIFACTS=1 可保留）。")
            except Exception as err:
                print(f"警告: 演练通过，但清理临时文件失败: {err!r}")
        elif exit_code != 0 and WORK_ROOT:
            print("演练失败，已保留临时库与备份以便排查。")
    sys.exit(exit_code)
