"""拾念 SHINIAN · 生成候选源码快照（TASK-INFRA-002-CI）

按 ci/source-snapshot-whitelist.json 把候选源码**复制**到一个全新独占目录，
复制后生成快照清单，并逐文件核对“快照清单 == 源工作区清单”。

安全边界（任何一条不满足即拒绝运行）：
  * 目标目录必须不存在或为空（绝不覆盖、绝不复用）；
  * 目标目录不得落在 db/、backups/、.git/、output/ 之外的真实数据区；
  * 目标目录不得是仓库根、不得是仓库根的祖先；
  * 绝不复制 db/、backups/、output/、node_modules/、dist/、.env*、db/master.key、*.log、
    scripts/__pycache__/ 与任何真实附件（由白名单 denyGlobs + 复制后复核双重保证）。

用法：
  python -B scripts/ci/make_source_snapshot.py --root . --out output/infra-002-ci/snapshot

退出码：0 成功 / 2 校验不一致 / 3 环境或参数错误 / 4 安全拒绝。
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

_CI_DIR = Path(__file__).resolve().parent
if str(_CI_DIR) not in sys.path:
    sys.path.insert(0, str(_CI_DIR))

import candidate_manifest as cm  # noqa: E402

EXIT_OK = 0
EXIT_MISMATCH = 2
EXIT_ERROR = 3
EXIT_REFUSED = 4

FORBIDDEN_BASENAMES = {".env", ".env.local", ".env.standalone", "master.key"}
FORBIDDEN_DIR_NAMES = {"db", "backups", "output", "node_modules", "dist", ".git", "__pycache__"}


def _now_iso() -> str:
    return datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")


def _force_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            pass


def _is_relative_to(path: Path, parent: Path) -> bool:
    try:
        path.relative_to(parent)
        return True
    except ValueError:
        return False


def _refuse(reason: str, detail: str) -> int:
    print(
        json.dumps(
            {"status": "REFUSED", "reason": reason, "detail": detail},
            ensure_ascii=False,
            indent=2,
        )
    )
    print(f"[make_source_snapshot] 拒绝：{reason} — {detail}", file=sys.stderr)
    return EXIT_REFUSED


def check_target(root: Path, out: Path) -> str | None:
    """返回拒绝原因（None 表示允许）。"""
    if out == root:
        return "目标目录不能是仓库根本身"
    if _is_relative_to(root, out):
        return "目标目录不能是仓库根的祖先（会覆盖工作区）"
    for name in ("db", "backups", ".git"):
        guard = root / name
        if out == guard or _is_relative_to(out, guard):
            return f"目标目录不得落在 <root>/{name}/ 内"
    if out.exists():
        if not out.is_dir():
            return "目标路径已存在且不是目录"
        if any(out.iterdir()):
            return "目标目录已存在且非空（拒绝复用/覆盖）"
    return None


def smuggle_check(snapshot: Path, rels: list[str]) -> list[str]:
    """复制后复核：任何禁止项出现在快照里都是严重错误。

    注意：只有仓库根的 db/、backups/、output/、node_modules/、dist/、.git/ 是禁止目录；
    src/db/（Drizzle 数据层源码）是合法的被测源码，必须允许。
    """
    problems: list[str] = []
    root_forbidden = {"db", "backups", "output", "node_modules", "dist", ".git"}
    for rel in rels:
        parts = rel.split("/")
        base = parts[-1]
        if base in FORBIDDEN_BASENAMES or base.startswith(".env"):
            problems.append(f"禁止文件进入快照：{rel}")
        if parts[0] in root_forbidden:
            problems.append(f"禁止根目录进入快照：{rel}")
        if any(part == "__pycache__" for part in parts[:-1]):
            problems.append(f"缓存目录进入快照：{rel}")
        if base.endswith(".log"):
            problems.append(f"日志文件进入快照：{rel}")
    # 物理复核：快照根下不得存在这些目录
    for name in ("db", "backups", "node_modules", "dist", ".git", "output"):
        if (snapshot / name).exists():
            problems.append(f"快照根出现禁止目录：{name}/")
    return problems


def copy_snapshot(
    root: Path, out: Path, whitelist_path: Path | None, only: list[str] | None = None
) -> tuple[list[str], int]:
    """复制候选文件到快照目录。

    only 为 None 时按白名单整体复制（首轮）；否则只刷新/补齐指定路径
    （后续轮次用于收敛并行工作流造成的并发编辑）。
    """
    if only is None:
        whitelist = cm.load_whitelist(root, whitelist_path)
        rels = cm.iter_candidate_files(root, whitelist)
    else:
        rels = list(only)
    out.mkdir(parents=True, exist_ok=True)

    total_bytes = 0
    for rel in rels:
        src = root.joinpath(*rel.split("/"))
        if not src.is_file():
            continue
        dst = out.joinpath(*rel.split("/"))
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, dst)  # 内容复制，不保留宿主特定元数据
        total_bytes += dst.stat().st_size
    return rels, total_bytes


def compare(source_files: list[dict], snapshot_files: list[dict]) -> list[dict]:
    differences: list[dict] = []
    src = {item["path"]: item for item in source_files}
    snap = {item["path"]: item for item in snapshot_files}

    for path in sorted(set(src) - set(snap)):
        differences.append({"kind": "missing-in-snapshot", "path": path})
    for path in sorted(set(snap) - set(src)):
        differences.append({"kind": "extra-in-snapshot", "path": path})
    for path in sorted(set(src) & set(snap)):
        if src[path]["sha256"] != snap[path]["sha256"]:
            differences.append(
                {
                    "kind": "sha256",
                    "path": path,
                    "source": src[path]["sha256"],
                    "snapshot": snap[path]["sha256"],
                }
            )
        if src[path]["bytes"] != snap[path]["bytes"]:
            differences.append(
                {
                    "kind": "bytes",
                    "path": path,
                    "source": src[path]["bytes"],
                    "snapshot": snap[path]["bytes"],
                }
            )
    return differences


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="make_source_snapshot.py",
        description="生成候选源码快照并核对逐文件摘要（TASK-INFRA-002-CI）",
    )
    parser.add_argument("--root", required=True, help="仓库根目录")
    parser.add_argument(
        "--out",
        default="output/infra-002-ci/snapshot",
        help="快照输出目录（必须不存在或为空）",
    )
    parser.add_argument("--whitelist", default=None, help="白名单路径，默认 <root>/ci/source-snapshot-whitelist.json")
    parser.add_argument(
        "--evidence",
        default=None,
        help="证据 JSON 路径，默认 <out 的父目录>/evidence/snapshot-verification.json",
    )
    parser.add_argument("--quiet", action="store_true", help="只打印一行摘要")
    args = parser.parse_args(argv)
    _force_utf8_stdio()

    root = Path(args.root).resolve()
    out = (root / args.out).resolve() if not Path(args.out).is_absolute() else Path(args.out).resolve()

    if not root.is_dir():
        print(json.dumps({"status": "ERROR", "detail": f"root 不是目录：{root}"}, ensure_ascii=False, indent=2))
        return EXIT_ERROR

    reason = check_target(root, out)
    if reason:
        code = _refuse("target-directory-guard", reason)
        return code

    whitelist_path = Path(args.whitelist) if args.whitelist else None
    evidence_path = (
        Path(args.evidence)
        if args.evidence
        else (out.parent / "evidence" / "snapshot-verification.json")
    )
    if not evidence_path.is_absolute():
        evidence_path = (root / evidence_path).resolve()
    evidence_path.parent.mkdir(parents=True, exist_ok=True)

    started = _now_iso()
    snapshot_manifest_path = evidence_path.parent / "snapshot-manifest.json"

    rels: list[str] = []
    total_bytes = 0
    problems: list[str] = []
    differences: list[dict] = []
    snapshot_manifest: dict = {}
    manifest_write_ok = False
    attempts = 0
    max_attempts = 3
    only: list[str] | None = None

    # 注意：本仓库存在并行工作流，工作区可能在复制过程中被其他工作流改写。
    # 因此“快照 == 源”的判定必须可收敛：首轮整体复制，后续轮只刷新有差异的文件。
    for attempt in range(1, max_attempts + 1):
        attempts = attempt
        copied_rels, copied_bytes = copy_snapshot(root, out, whitelist_path, only=only)
        total_bytes += copied_bytes
        if only is None:
            rels = copied_rels
            problems = smuggle_check(out, rels)

        # 复制后立即调用 candidate_manifest.py --write 生成快照摘要
        proc = subprocess.run(
            [
                sys.executable,
                "-B",
                str(_CI_DIR / "candidate_manifest.py"),
                "--root",
                str(out),
                "--write",
                str(snapshot_manifest_path),
            ]
            + (["--whitelist", str(Path(args.whitelist).resolve())] if args.whitelist else []),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        manifest_write_ok = proc.returncode == 0
        if not args.quiet:
            print(f"--- candidate_manifest.py --write (snapshot, attempt {attempt}) ---")
            print(proc.stdout.rstrip())
            if proc.stderr.strip():
                print(proc.stderr.rstrip(), file=sys.stderr)

        snapshot_manifest = {}
        if snapshot_manifest_path.is_file():
            snapshot_manifest = json.loads(snapshot_manifest_path.read_text(encoding="utf-8"))

        # 源工作区清单（内存计算，同样依据白名单）
        source_doc = cm.build_manifest(root, whitelist_path)
        differences = compare(source_doc["files"], snapshot_manifest.get("files", []))

        if manifest_write_ok and not differences:
            break
        only = sorted({d["path"] for d in differences if d.get("kind") != "extra-in-snapshot"})
        if not only:
            break

    source_doc = cm.build_manifest(root, whitelist_path)
    differences = compare(source_doc["files"], snapshot_manifest.get("files", []))
    ok = manifest_write_ok and not differences and not problems
    report = {
        "schema": "shinian-source-snapshot-verification/v1",
        "taskId": "SHINIAN-TASK-INFRA-002-CI",
        "generatedAt": _now_iso(),
        "startedAt": started,
        "root": str(root),
        "snapshotDir": str(out),
        "whitelist": str((whitelist_path or (root / cm.WHITELIST_REL)).resolve()),
        "fileCount": len(rels),
        "snapshotFileCount": snapshot_manifest.get("fileCount"),
        "totalBytes": total_bytes,
        "manifestWriteOk": manifest_write_ok,
        "copyAttempts": attempts,
        "concurrentWorkspaceMutation": attempts > 1,
        "sourceManifestSha256": source_doc["manifestSha256"],
        "snapshotManifestSha256": snapshot_manifest.get("manifestSha256"),
        "snapshotManifestFileSha256": snapshot_manifest.get("manifestFileSha256"),
        "snapshotManifestPath": str(snapshot_manifest_path),
        "forbiddenEntriesFound": problems,
        "differences": differences[:100],
        "differenceCount": len(differences),
        "status": "PASS" if ok else "FAIL",
    }
    evidence_path.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    if args.quiet:
        print(
            f"[make_source_snapshot] {report['status']} fileCount={report['fileCount']} "
            f"differences={report['differenceCount']} out={out}"
        )
    else:
        print(json.dumps(report, ensure_ascii=False, indent=2))

    if problems:
        return EXIT_REFUSED
    if not ok:
        return EXIT_MISMATCH
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(main())
