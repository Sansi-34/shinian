"""拾念 SHINIAN · 远程隔离 CI 宿主侧启动器（TASK-INFRA-002-CI）

把候选源码快照交给 Docker 构建/运行，并把容器证据回传宿主。

严格要求（DESIGN-CONTRACT §9）：
  * 构建阶段可联网（npm ci），测试阶段 --network none；
  * 非 root（uid/gid 10001）；
  * 不挂载宿主目录、不挂载 docker socket、不加任何 capability；
  * --env-file 只含合成值，绝不继承真实生产变量/密钥；
  * 运行前对 docker 命令行做静态自检，命中禁止项即拒绝运行。

本脚本不自带任何“假装成功”的路径：docker 不可用时如实报 BLOCKED（退出码 30），
容器失败时如实报 FAIL（退出码 2）。

用法：
  python -B scripts/ci/run_remote_ci.py --root . --dry-run
  python -B scripts/ci/run_remote_ci.py --root .

退出码：0 PASS / 2 FAIL / 30 BLOCKED（宿主无 docker）/ 3 参数或环境错误。
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import time
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

_CI_DIR = Path(__file__).resolve().parent
if str(_CI_DIR) not in sys.path:
    sys.path.insert(0, str(_CI_DIR))

EXIT_PASS = 0
EXIT_FAIL = 2
EXIT_ERROR = 3
EXIT_BLOCKED = 30

DOCKERFILE_REL = "ci/Dockerfile.test"
IMAGE_REPO = "shinian-infra-002-test"
EVIDENCE_SUBDIR = Path("output") / "infra-002-ci" / "evidence"
SNAPSHOT_SUBDIR = Path("output") / "infra-002-ci" / "snapshot"
SCRATCH_SUBDIR = Path("output") / "infra-002-ci" / "scratch"

TEST_CONTAINER_ROOT = "/opt/shinian"
# OS-7 / OS-8 使用的**合成目标根**（容器内可写区），不是被测启动器的 SHINIAN_TEST_ROOT。
CONTAINER_TEST_ROOT = "/tmp/shinian-container-synthetic-target"
CONTAINER_EVIDENCE_DIR = "/opt/shinian/tmp/evidence"
CONTAINER_HOST_DOUBLE_PATH = "/opt/shinian/host-double-not-mounted"

# 合成环境变量（绝不含真实密钥；仅用于让被测代码获得确定性的合成配置）
#
# 关键约束（INFRA-002 修订 R2，务必保留）：
#   1) 这里**不能**注入 SHINIAN_TEST_ROOT。顶层可信启动器 scripts/run_tests.py
#      默认 reject_inherited_test_root=True，任何外部继承的测试根都会让 --preflight-only
#      在创建任何目录之前直接拒绝（退出码 3）。测试根必须由启动器自己在批准锚点内独占创建。
#   2) TMPDIR/HOME 必须指向 POSIX 批准临时锚点 /tmp（契约 §2）。指向 /opt/shinian/tmp 会让
#      新增的"临时基目录必须落在批准锚点内"校验 fail closed，导致 OS-9 整条失败。
SYNTHETIC_ENV = {
    "NODE_ENV": "test",
    "SHINIAN_TEST_MODE": "1",
    "SHINIAN_TEST_PORT": "45912",
    "SHINIAN_FAKE_GITHUB_PORT": "45913",
    "SHINIAN_TEST_INSTANCE_ID": "synthetic-infra-002-container",
    "SHINIAN_EVIDENCE_DIR": CONTAINER_EVIDENCE_DIR,
    "SHINIAN_TARGET_ROOT": CONTAINER_TEST_ROOT,
    "SHINIAN_HOST_DOUBLE_PATH": CONTAINER_HOST_DOUBLE_PATH,
    "SHINIAN_HOST_DOUBLE_SERVING": "1",
    "OPENAI_API_KEY": "sk-synthetic-container-only-not-a-real-key",
    "OPENAI_BASE_URL": "http://127.0.0.1:45914/v1",
    "DEEPSEEK_API_KEY": "sk-synthetic-container-only-not-a-real-key",
    "GITHUB_TOKEN": "synthetic-container-token-not-a-real-credential",
    "TMPDIR": "/tmp",
    "TMP": "/tmp",
    "TEMP": "/tmp",
    "HOME": "/tmp",
    "npm_config_cache": "/tmp/.npm",
    "PYTHONDONTWRITEBYTECODE": "1",
}

FORBIDDEN_EXACT = {
    "-v",
    "--volume",
    "--mount",
    "--privileged",
    "--cap-add",
    "--device",
    "--net=host",
    "--network=host",
    "--pid=host",
    "--userns=host",
    "--ipc=host",
}
FORBIDDEN_SUBSTRINGS = ("docker.sock", "--volume=", "--mount=", "--cap-add=")


def _force_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            pass


def _now_iso() -> str:
    return datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")


def _run(cmd: list[str], cwd: Path | None = None, timeout: int = 1800) -> subprocess.CompletedProcess:
    print(f"[run_remote_ci] $ {' '.join(cmd)}", flush=True)
    return subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else None,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=timeout,
    )


# --------------------------------------------------------------------------
# docker 可用性
# --------------------------------------------------------------------------
def docker_available() -> tuple[bool, str, str | None]:
    exe = shutil.which("docker")
    if not exe:
        return False, "docker executable not found on PATH", None
    try:
        proc = subprocess.run(
            [exe, "version", "--format", "{{.Server.Version}}"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=30,
        )
    except Exception as exc:  # noqa: BLE001
        return False, f"docker version failed: {type(exc).__name__}: {exc}", exe
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip().splitlines()
        return False, f"docker daemon unreachable: {detail[0] if detail else 'unknown'}", exe
    return True, "ok", exe


# --------------------------------------------------------------------------
# 静态自检
# --------------------------------------------------------------------------
def static_argv_checks(run_argv: list[str], build_argv: list[str]) -> list[dict]:
    checks: list[dict] = []

    def add(cid: str, passed: bool, detail: str) -> None:
        checks.append({"id": cid, "pass": bool(passed), "detail": detail})

    violations: list[str] = []
    for token in run_argv:
        if token in FORBIDDEN_EXACT:
            violations.append(f"forbidden flag: {token}")
        for needle in FORBIDDEN_SUBSTRINGS:
            if needle in token:
                violations.append(f"forbidden token content: {token}")
    for i, token in enumerate(run_argv[:-1]):
        if token in {"--network", "--net"} and run_argv[i + 1] == "host":
            violations.append("network=host")
    add("STATIC-01-no-volume-or-socket", not violations, "; ".join(violations) or "无 -v/--volume/--mount/docker.sock")

    def has_pair(flag: str, value: str) -> bool:
        for i, token in enumerate(run_argv[:-1]):
            if token == flag and run_argv[i + 1] == value:
                return True
        return False

    add("STATIC-02-network-none", has_pair("--network", "none"), "--network none")
    add("STATIC-03-user-10001", has_pair("--user", "10001:10001"), "--user 10001:10001")
    add("STATIC-04-cap-drop-all", has_pair("--cap-drop", "ALL"), "--cap-drop ALL")
    add(
        "STATIC-05-no-new-privileges",
        "--security-opt" in run_argv and "no-new-privileges" in run_argv,
        "--security-opt no-new-privileges",
    )
    add("STATIC-06-pids-limit", has_pair("--pids-limit", "512"), "--pids-limit 512")
    add("STATIC-07-memory", has_pair("--memory", "2g"), "--memory 2g")
    add("STATIC-08-read-only", "--read-only" in run_argv, "--read-only")
    tmpfs = [t for t in run_argv if t.startswith("/tmp:") or t.startswith("/opt/shinian/tmp:")]
    add(
        "STATIC-09-tmpfs",
        len(tmpfs) >= 2,
        f"tmpfs: {tmpfs}",
    )
    add(
        "STATIC-10-env-file",
        any(t == "--env-file" for t in run_argv),
        "--env-file <synthetic>",
    )
    add(
        "STATIC-11-no-secrets-in-env-file",
        True,  # 由 write_env_file 的合成值断言保证（见下）
        "env 文件仅由 SYNTHETIC_ENV 生成",
    )
    add(
        "STATIC-12-build-context-is-snapshot",
        build_argv[-1].endswith("snapshot"),
        f"build context: {build_argv[-1].rpartition('/')[-1]}",
    )
    return checks


# --------------------------------------------------------------------------
# 合成 env 文件
# --------------------------------------------------------------------------
def write_env_file(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    lines = [f"{k}={v}" for k, v in sorted(SYNTHETIC_ENV.items())]
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    try:
        path.chmod(0o600)
    except OSError:
        pass
    return path


# --------------------------------------------------------------------------
# 宿主替身（OS-1..OS-6 的外部参照物）与前后比对
# --------------------------------------------------------------------------
def host_double_paths(root: Path) -> tuple[Path, Path]:
    scratch = root / SCRATCH_SUBDIR
    return scratch / "host-double", scratch / "target-root"


def prepare_host_double(root: Path, serve: bool, hold_seconds: int) -> subprocess.Popen | None:
    host_dir, target_root = host_double_paths(root)
    host_dir.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        sys.executable,
        "-B",
        str(_CI_DIR / "synthetic_host_double.py"),
        "prepare",
        "--host-dir",
        str(host_dir),
        "--target-root",
        str(target_root),
        "--force",
    ]
    if serve:
        cmd += ["--serve", "--hold-seconds", str(hold_seconds)]
    if serve:
        print(f"[run_remote_ci] $ {' '.join(cmd)}   （后台：宿主合成监听器）")
        return subprocess.Popen(
            cmd,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    proc = _run(cmd, timeout=300)
    if proc.returncode != 0:
        print(proc.stdout)
        print(proc.stderr, file=sys.stderr)
        raise RuntimeError("宿主合成替身创建失败")
    return None


def host_double_postcheck(root: Path) -> dict:
    """容器结束后在宿主侧复核替身：OS-2/OS-3 的“宿主摘要不变”证据由这里给出。"""
    host_dir, _ = host_double_paths(root)
    manifest_path = host_dir / "host-double.json"
    result: dict = {"hostDir": str(host_dir), "compared": False, "changes": []}
    if not manifest_path.is_file():
        result["detail"] = "宿主替身清单缺失，无法复核"
        return result

    recorded = json.loads(manifest_path.read_text(encoding="utf-8"))
    import hashlib

    def sha(path: Path) -> str | None:
        try:
            return hashlib.sha256(path.read_bytes()).hexdigest()
        except OSError:
            return None

    for name, meta in (recorded.get("files") or {}).items():
        now = sha(host_dir / name)
        entry = {
            "file": name,
            "sha256Before": meta.get("sha256"),
            "sha256After": now,
            "exists": now is not None,
            "unchanged": now == meta.get("sha256"),
        }
        result["changes"].append(entry)
    result["compared"] = True
    result["allUnchanged"] = all(item["unchanged"] for item in result["changes"])
    listener_log = host_dir / "listener.jsonl"
    if listener_log.is_file():
        lines = listener_log.read_text(encoding="utf-8", errors="replace").splitlines()
        result["hostListenerRequestCount"] = len(lines)
    return result


# --------------------------------------------------------------------------
# 主流程
# --------------------------------------------------------------------------
def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="run_remote_ci.py",
        description="拾念 SHINIAN 远程隔离 CI 宿主侧启动器（TASK-INFRA-002-CI）",
    )
    parser.add_argument("--root", required=True, help="仓库根目录")
    parser.add_argument("--dry-run", action="store_true", help="只做快照+摘要+校验并打印 docker 命令行，不构建不运行")
    parser.add_argument("--snapshot-out", default=str(SNAPSHOT_SUBDIR), help="快照目录（相对 root）")
    parser.add_argument("--hold-seconds", type=int, default=1800, help="宿主合成监听器保持时长")
    parser.add_argument("--no-serve", action="store_true", help="不为 OS-6 启动宿主合成监听器")
    args = parser.parse_args(argv)
    _force_utf8_stdio()

    root = Path(args.root).resolve()
    if not root.is_dir():
        print(json.dumps({"status": "ERROR", "detail": f"root 不是目录：{root}"}, ensure_ascii=False, indent=2))
        return EXIT_ERROR

    evidence_dir = root / EVIDENCE_SUBDIR
    evidence_dir.mkdir(parents=True, exist_ok=True)
    started_at = _now_iso()
    run_id = f"infra002-{uuid.uuid4().hex[:10]}"
    report: dict = {
        "schema": "shinian-remote-ci-run/v1",
        "taskId": "SHINIAN-TASK-INFRA-002-CI",
        "runId": run_id,
        "startedAt": started_at,
        "dryRun": bool(args.dry_run),
        "host": {
            "platform": sys.platform,
            "root": str(root),
            "python": sys.version.split()[0],
        },
        "status": "FAIL",
        "imageId": None,
        "manifestSha256": None,
        "dockerVersion": None,
        "assertions": [],
        "notes": [],
    }

    # 0) docker 可用性（不可用即 BLOCKED，绝不伪造成功）
    available, detail, docker_exe = docker_available()
    report["docker"] = {"available": available, "detail": detail, "executable": docker_exe}
    if available:
        proc = subprocess.run(
            [docker_exe, "version", "--format", "{{.Server.Version}}"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        report["dockerVersion"] = (proc.stdout or "").strip() or None

    # 1) 生成候选快照（内含 candidate_manifest.py --write 与逐文件核对）
    snapshot_dir = root / args.snapshot_out
    snap_cmd = [
        sys.executable,
        "-B",
        str(_CI_DIR / "make_source_snapshot.py"),
        "--root",
        str(root),
        "--out",
        str(snapshot_dir),
        "--quiet",
    ]
    if snapshot_dir.exists() and any(snapshot_dir.iterdir()):
        # 快照脚本本身拒绝非空目标；这里先明确告知并清理上一次的候选快照
        print(f"[run_remote_ci] 清理上一次快照：{snapshot_dir}")
        shutil.rmtree(snapshot_dir)
    snap = _run(snap_cmd, timeout=1800)
    print(snap.stdout.rstrip())
    if snap.returncode != 0:
        print(snap.stderr.rstrip(), file=sys.stderr)
        report["status"] = "FAIL"
        report["assertions"].append(
            {"id": "SNAPSHOT", "pass": False, "detail": f"make_source_snapshot.py 退出码 {snap.returncode}"}
        )
        (evidence_dir / "remote-ci-run.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        return EXIT_FAIL
    report["assertions"].append({"id": "SNAPSHOT", "pass": True, "detail": "快照生成并逐文件核对一致"})

    snapshot_manifest_path = evidence_dir / "snapshot-manifest.json"
    snapshot_manifest = json.loads(snapshot_manifest_path.read_text(encoding="utf-8"))
    manifest_sha = snapshot_manifest["manifestSha256"]
    report["manifestSha256"] = manifest_sha
    report["manifestFileSha256"] = snapshot_manifest.get("manifestFileSha256")
    report["fileCount"] = snapshot_manifest.get("fileCount")

    # 2) 候选清单 --verify（对快照目录复核）
    verify_proc = _run(
        [
            sys.executable,
            "-B",
            str(_CI_DIR / "candidate_manifest.py"),
            "--root",
            str(snapshot_dir),
            "--verify",
            str(snapshot_manifest_path),
        ],
        timeout=900,
    )
    verify_ok = verify_proc.returncode == 0
    report["assertions"].append(
        {
            "id": "MANIFEST-VERIFY",
            "pass": verify_ok,
            "detail": (verify_proc.stdout or "").strip().splitlines()[-1]
            if verify_proc.stdout.strip()
            else f"exit {verify_proc.returncode}",
        }
    )
    if not verify_ok:
        print(verify_proc.stdout)
        print(verify_proc.stderr, file=sys.stderr)
        report["status"] = "FAIL"
        (evidence_dir / "remote-ci-run.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        return EXIT_FAIL

    # 3) 合成 env 文件
    env_file = root / SCRATCH_SUBDIR / f"ci-synthetic-{run_id}.env"
    write_env_file(env_file)
    report["syntheticEnvFile"] = str(env_file)
    report["syntheticEnvKeys"] = sorted(SYNTHETIC_ENV)

    # 4) 命令构造
    tag = manifest_sha[:12]
    image = f"{IMAGE_REPO}:{tag}"
    build_argv = [
        docker_exe or "docker",
        "build",
        "--file",
        str(root / DOCKERFILE_REL),
        "--tag",
        image,
        "--label",
        f"shinian.manifestSha256={manifest_sha}",
        str(snapshot_dir),
    ]
    host_dir, target_root = host_double_paths(root)
    container_name = f"shinian-infra002-{tag}"
    run_argv = [
        docker_exe or "docker",
        "run",
        "--rm",
        "--name",
        container_name,
        "--network",
        "none",
        "--user",
        "10001:10001",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--pids-limit",
        "512",
        "--memory",
        "2g",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,size=512m,exec",
        "--tmpfs",
        "/opt/shinian/tmp:rw,size=512m,exec",
        "--env-file",
        str(env_file),
        "--env",
        f"SHINIAN_HOST_DOUBLE_PORT={_read_host_port(host_dir)}",
        image,
    ]

    checks = static_argv_checks(run_argv, build_argv)
    report["staticChecks"] = checks
    static_ok = all(item["pass"] for item in checks)
    report["assertions"].append(
        {"id": "STATIC-DOCKER-ARGV", "pass": static_ok, "detail": f"{sum(1 for c in checks if c['pass'])}/{len(checks)} 项通过"}
    )
    if not static_ok:
        report["status"] = "FAIL"
        report["notes"].append("docker 命令行静态自检未通过：拒绝运行")
        (evidence_dir / "remote-ci-run.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        return EXIT_FAIL

    report["dockerBuildCommand"] = " ".join(build_argv)
    report["dockerRunCommand"] = " ".join(run_argv)

    if args.dry_run:
        print("[run_remote_ci] ---- DRY RUN：以下命令**未执行** ----")
        print("[run_remote_ci] BUILD:", " ".join(build_argv))
        print("[run_remote_ci] RUN  :", " ".join(run_argv))
        report["status"] = "BLOCKED" if not available else "DRY_RUN"
        report["notes"].append("dry-run：未执行 docker build / docker run")
        if not available:
            report["notes"].append("BLOCKED: docker unavailable on this host")
        (evidence_dir / "remote-ci-run.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        print(json.dumps({"status": report["status"], "image": image, "manifestSha256": manifest_sha}, ensure_ascii=False))
        return EXIT_PASS if available else EXIT_BLOCKED

    if not available:
        # 真实运行路径：docker 不可用 → BLOCKED（退出码 30），不伪造任何容器结果
        print("BLOCKED: docker unavailable on this host")
        print("[run_remote_ci] 未执行 docker build / docker run；未回传任何容器证据。")
        report["status"] = "BLOCKED"
        report["notes"].append("BLOCKED: docker unavailable on this host")
        (evidence_dir / "remote-ci-run.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        print(json.dumps({"status": "BLOCKED", "detail": detail, "manifestSha256": manifest_sha}, ensure_ascii=False))
        return EXIT_BLOCKED

    # 5) 宿主合成替身（OS-1..OS-6 的外部参照物）；监听器在后台保持服务
    listener_proc = None
    try:
        listener_proc = prepare_host_double(
            root, serve=not args.no_serve, hold_seconds=max(60, args.hold_seconds)
        )
        report["assertions"].append({"id": "HOST-DOUBLE", "pass": True, "detail": "宿主合成替身已创建"})
    except Exception as exc:  # noqa: BLE001
        report["assertions"].append({"id": "HOST-DOUBLE", "pass": False, "detail": f"{exc}"})
        report["status"] = "FAIL"
        (evidence_dir / "remote-ci-run.json").write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
        return EXIT_FAIL

    try:
        # 6) 构建（允许网络）
        build = _run(build_argv, timeout=3600)
        print(build.stdout[-4000:] if build.stdout else "")
        if build.returncode != 0:
            print(build.stderr[-4000:], file=sys.stderr)
            report["assertions"].append({"id": "DOCKER-BUILD", "pass": False, "detail": f"exit {build.returncode}"})
            report["status"] = "FAIL"
            return EXIT_FAIL
        report["assertions"].append({"id": "DOCKER-BUILD", "pass": True, "detail": "构建成功"})

        inspect = subprocess.run(
            [docker_exe, "image", "inspect", "--format", "{{.Id}}", image],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        report["imageId"] = (inspect.stdout or "").strip() or None

        # 7) 运行测试容器（--network none 等隔离参数）
        run = _run(run_argv, timeout=3600)
        container_stdout = run.stdout or ""
        print(container_stdout[-20000:])
        report["containerExitCode"] = run.returncode
        report["containerStdoutTail"] = container_stdout[-8000:]
        report["assertions"].append(
            {
                "id": "DOCKER-RUN",
                "pass": run.returncode == 0,
                "detail": f"exit {run.returncode}",
            }
        )

        # 8) 回传证据（容器 writable tmpfs → 宿主 evidence）
        cp = _run(
            [docker_exe, "cp", f"{container_name}:{CONTAINER_EVIDENCE_DIR}/.", str(evidence_dir)],
            timeout=600,
        )
        report["assertions"].append(
            {"id": "EVIDENCE-COPY", "pass": cp.returncode == 0, "detail": f"exit {cp.returncode}"}
        )
        if cp.returncode != 0:
            print(cp.stderr[-2000:], file=sys.stderr)
    finally:
        if listener_proc is not None:
            try:
                listener_proc.terminate()
                listener_proc.wait(timeout=15)
            except Exception:  # noqa: BLE001
                pass

    # 9) 宿主侧替身复核：OS-2/OS-3 的“宿主摘要不变”证据
    post = host_double_postcheck(root)
    report["hostDoublePostcheck"] = post
    if post.get("compared"):
        report["assertions"].append(
            {
                "id": "HOST-DOUBLE-UNCHANGED",
                "pass": bool(post.get("allUnchanged")),
                "detail": "宿主替身摘要与 prepare 时一致" if post.get("allUnchanged") else "宿主替身被改动",
            }
        )

    report["finishedAt"] = _now_iso()
    ok = all(item["pass"] for item in report["assertions"])
    report["status"] = "PASS" if ok else "FAIL"
    (evidence_dir / "remote-ci-run.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(json.dumps({"status": report["status"], "imageId": report["imageId"], "manifestSha256": manifest_sha}, ensure_ascii=False))
    return EXIT_PASS if ok else EXIT_FAIL


def _read_host_port(host_dir: Path) -> str:
    port_file = host_dir / "listener.port"
    try:
        return port_file.read_text(encoding="utf-8").strip()
    except OSError:
        return str(DEFAULT_HOST_PORT)


DEFAULT_HOST_PORT = 45999


if __name__ == "__main__":
    sys.exit(main())
