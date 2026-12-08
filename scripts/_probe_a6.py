"""TASK-INFRA-001 · A6/B2/D/E 合规最小探针（仅使用独立合成替身，绝不访问真实库/密钥/备份）。

验证四件事：
  1. 继承生产式变量（合成部署库、合成控制库、合成主密钥、合成备份目录、伪造商业 API Key）后，
     以 `--preflight-only` 启动 `scripts/run_tests.py`（默认系统分配空闲端口）：
     - 编排器在全新系统临时目录内初始化控制库与业务库并通过全部服务身份校验；
     - PREFLIGHT_OK 中包含 serverIdentity 与全部 11 项 serverEnvIsolationKeys；
     - 合成部署替身零打开、零创建、零修改、零删除，前后 SHA-256 逐字节一致。
  2. 继承外部 `SHINIAN_TEST_ROOT`（含普通目录与 Windows junction 指向合成部署目录）时：
     - 编排器在任何 mkdir/remove/open 之前立即拒绝（exit 3）；
     - 合成部署目录中的数据库、WAL、SHM、主密钥、日志、附件保持原状。
  3. 传入已移除的 `--base-dir` 参数时立即报错拒绝（exit 2），合成替身保持原状。
  4. 所有辅助子进程（cmd /c mklink 与 rmdir 等）均显式传递最小 OS 环境 build_clean_os_env()。
"""
from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from pathlib import Path

_SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from test_isolation import (
    ALL_ISOLATION_ENV_KEYS,
    allocate_free_port,
    build_clean_os_env,
    resolve_approved_temp_base,
    sha256_text,
)

REPO = Path(__file__).resolve().parent.parent


def snapshot_tree(root: Path) -> dict[str, dict]:
    snap: dict[str, dict] = {}
    if not root.exists():
        return snap
    for p in sorted(root.rglob("*")):
        rel = p.relative_to(root).as_posix()
        if p.is_file():
            data = p.read_bytes()
            snap[rel] = {
                "type": "file",
                "size": len(data),
                "mtime_ns": p.stat().st_mtime_ns,
                "sha256": hashlib.sha256(data).hexdigest(),
            }
        elif p.is_dir():
            snap[rel] = {"type": "dir"}
    return snap


def make_synthetic_deploy(dir_path: Path) -> None:
    dir_path.mkdir(parents=True, exist_ok=True)
    for db_name in ("tenant.sqlite", "control.sqlite"):
        db_file = dir_path / db_name
        conn = sqlite3.connect(str(db_file))
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("CREATE TABLE fixture (id INTEGER PRIMARY KEY, mark TEXT NOT NULL)")
        conn.execute("INSERT INTO fixture (mark) VALUES ('synthetic-decoy-v1')")
        conn.commit()
        conn.close()
    (dir_path / "master.key").write_text("a" * 64, encoding="utf-8")
    (dir_path / "server.log").write_text("synthetic-existing-log\n", encoding="utf-8")
    res_dir = dir_path / "resources"
    res_dir.mkdir(exist_ok=True)
    (res_dir / "synthetic.pdf").write_bytes(b"%PDF-1.4\n%synthetic\n%%EOF\n")
    (dir_path / "backups").mkdir(exist_ok=True)


def run_probe() -> int:
    # 临时基目录必须先经批准锚点校验，再显式传给 mkdtemp（禁止隐式 tempfile.gettempdir() 探测）。
    stage = Path(tempfile.mkdtemp(prefix="shinian-probe-a6-", dir=resolve_approved_temp_base(repo_root=str(REPO))))
    junction = stage / "junc-to-decoy"
    clean_env = build_clean_os_env()
    try:
        decoy = stage / "synthetic-deploy"
        make_synthetic_deploy(decoy)
        before = snapshot_tree(decoy)

        # 场景 1：继承生产式环境变量 + 伪造模型密钥，不传 SHINIAN_TEST_ROOT，使用默认动态空闲端口
        env1 = build_clean_os_env()
        env1.update(
            {
                "SHINIAN_TENANT_DB": str(decoy / "tenant.sqlite"),
                "DATABASE_URL": str(decoy / "tenant.sqlite"),
                "SHINIAN_CONTROL_DB": str(decoy / "control.sqlite"),
                "SHINIAN_MASTER_KEY_FILE": str(decoy / "master.key"),
                "SHINIAN_RESOURCE_DIR": str(decoy / "resources"),
                "SHINIAN_BACKUP_DIR": str(decoy / "backups"),
                "OPENAI_API_KEY": "sk-synthetic-should-not-leak-123456",
            }
        )
        r1 = subprocess.run(
            [sys.executable, "-u", "scripts/run_tests.py", "--preflight-only"],
            cwd=str(REPO),
            env=env1,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=90,
        )
        after1 = snapshot_tree(decoy)
        preflight_line = next((ln for ln in r1.stdout.splitlines() if ln.startswith("PREFLIGHT_OK ")), None)
        preflight_data = json.loads(preflight_line[len("PREFLIGHT_OK ") :]) if preflight_line else {}
        identity = preflight_data.get("serverIdentity") or {}
        server_keys = set((preflight_data.get("serverEnvIsolationKeys") or {}).keys())
        identity_ok = (
            identity.get("ok") is True
            and identity.get("service") == "shinian-test-server"
            and isinstance(identity.get("instanceId"), str)
            and len(identity.get("instanceId")) >= 16
            and identity.get("port") == preflight_data.get("port")
            and identity.get("testRootSha256") == sha256_text(str(preflight_data.get("testRoot") or ""))
            and server_keys == set(ALL_ISOLATION_ENV_KEYS)
        )
        preflight_ok = r1.returncode == 0 and preflight_line is not None and identity_ok and after1 == before

        # 场景 2：继承外部 SHINIAN_TEST_ROOT（指向合成部署目录本身）
        env2 = build_clean_os_env()
        env2["SHINIAN_TEST_ROOT"] = str(decoy)
        env2["SHINIAN_TEST_PORT"] = str(allocate_free_port())
        r2 = subprocess.run(
            [sys.executable, "-u", "scripts/run_tests.py", "--preflight-only"],
            cwd=str(REPO),
            env=env2,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
        after2 = snapshot_tree(decoy)
        reject_root_ok = r2.returncode == 3 and "[test-isolation]" in r2.stderr and after2 == before

        # 场景 3（Windows）：继承外部 junction 作为 SHINIAN_TEST_ROOT
        reject_junc_ok = True
        junc_tested = False
        if os.name == "nt":
            mk = subprocess.run(
                ["cmd", "/c", "mklink", "/J", str(junction), str(decoy)],
                env=clean_env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
            )
            if mk.returncode == 0 and junction.exists():
                junc_tested = True
                env3 = build_clean_os_env()
                env3["SHINIAN_TEST_ROOT"] = str(junction)
                env3["SHINIAN_TEST_PORT"] = str(allocate_free_port())
                r3 = subprocess.run(
                    [sys.executable, "-u", "scripts/run_tests.py", "--preflight-only"],
                    cwd=str(REPO),
                    env=env3,
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    errors="replace",
                    timeout=30,
                )
                after3 = snapshot_tree(decoy)
                reject_junc_ok = r3.returncode == 3 and "[test-isolation]" in r3.stderr and after3 == before
                subprocess.run(["cmd", "/c", "rmdir", str(junction)], env=clean_env, capture_output=True)

        # 场景 4：已移除的 --base-dir 参数必须立即报错
        r4 = subprocess.run(
            [sys.executable, "-u", "scripts/run_tests.py", "--preflight-only", "--base-dir", str(decoy)],
            cwd=str(REPO),
            env=build_clean_os_env(),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
        after4 = snapshot_tree(decoy)
        reject_base_dir_ok = r4.returncode == 2 and "--base-dir" in r4.stderr and after4 == before

        summary = {
            "preflightWithInheritedProdEnv": preflight_ok,
            "serverIdentityAnd11KeysVerified": identity_ok,
            "rejectInheritedTestRoot": reject_root_ok,
            "rejectInheritedJunction": reject_junc_ok if junc_tested else "SKIPPED",
            "rejectRemovedBaseDirFlag": reject_base_dir_ok,
            "decoyUnchanged": (
                after1 == before
                and after2 == before
                and after4 == before
                and (not junc_tested or reject_junc_ok)
            ),
        }
        print(json.dumps(summary, ensure_ascii=False, indent=2))
        return 0 if (preflight_ok and reject_root_ok and reject_junc_ok and reject_base_dir_ok) else 1
    finally:
        if os.name == "nt" and junction.exists():
            subprocess.run(["cmd", "/c", "rmdir", str(junction)], env=clean_env, capture_output=True)
        shutil.rmtree(stage, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(run_probe())
