"""拾念 SHINIAN · 证据汇总（TASK-INFRA-002-CI）

把 output/infra-002-ci/evidence/*.json 汇总成机器索引 index.json 与人读索引
EVIDENCE-INDEX.md：每个文件的 sha256、字节数、生成时间、断言统计。

用法：
  python -B scripts/ci/collect_evidence.py --root .
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

EVIDENCE_SUBDIR = Path("output") / "infra-002-ci" / "evidence"
INDEX_NAME = "index.json"
MD_NAME = "EVIDENCE-INDEX.md"
SELF_EXCLUDE = {INDEX_NAME, MD_NAME}


def _force_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            pass


def _now_iso() -> str:
    return datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _assertion_stats(doc: object) -> dict | None:
    """尽量从各类证据里抽取断言统计；抽不到就返回 None（不编造）。"""
    if not isinstance(doc, dict):
        return None

    # 形态一：synthetic_host_double verify 证据
    if isinstance(doc.get("assertions"), list) and isinstance(doc.get("summary"), dict):
        summary = doc["summary"]
        return {
            "kind": "os-isolation",
            "pass": summary.get("pass"),
            "fail": summary.get("fail"),
            "delegated": summary.get("delegated"),
            "total": summary.get("total"),
        }

    # 形态二：run_remote_ci 证据（assertions 为 {id, pass, detail}）
    if isinstance(doc.get("assertions"), list):
        items = [a for a in doc["assertions"] if isinstance(a, dict) and isinstance(a.get("pass"), bool)]
        return {
            "kind": "remote-run",
            "pass": sum(1 for a in items if a["pass"]),
            "fail": sum(1 for a in items if not a["pass"]),
            "total": len(items),
            "status": doc.get("status"),
        }

    # 形态三：候选清单
    if doc.get("schema") == "shinian-candidate-manifest/v2":
        return {
            "kind": "candidate-manifest",
            "fileCount": doc.get("fileCount"),
            "manifestSha256": doc.get("manifestSha256"),
            "manifestFileSha256": doc.get("manifestFileSha256"),
        }

    # 形态四：快照核对
    if isinstance(doc.get("differenceCount"), int):
        return {
            "kind": "snapshot-verification",
            "status": doc.get("status"),
            "fileCount": doc.get("fileCount"),
            "differenceCount": doc.get("differenceCount"),
        }

    if "status" in doc:
        return {"kind": "status-only", "status": doc.get("status")}
    return None


def build_index(evidence_dir: Path) -> dict:
    entries: list[dict] = []
    for path in sorted(evidence_dir.rglob("*")):
        if not path.is_file():
            continue
        if path.parent == evidence_dir and path.name in SELF_EXCLUDE:
            continue
        rel = path.relative_to(evidence_dir).as_posix()
        entry: dict = {
            "file": rel,
            "bytes": path.stat().st_size,
            "sha256": _sha256_file(path),
            "generatedAt": _now_iso(),
            "modifiedAt": datetime.fromtimestamp(
                path.stat().st_mtime, timezone(timedelta(hours=8))
            ).isoformat(timespec="seconds"),
            "kind": path.suffix.lstrip(".") or "none",
        }
        if path.suffix.lower() == ".json":
            try:
                doc = json.loads(path.read_text(encoding="utf-8"))
                stats = _assertion_stats(doc)
                if stats:
                    entry["assertions"] = stats
                if isinstance(doc, dict) and isinstance(doc.get("schema"), str):
                    entry["schema"] = doc["schema"]
            except Exception as exc:  # noqa: BLE001
                entry["parseError"] = f"{type(exc).__name__}: {exc}"
        entries.append(entry)

    json_count = sum(1 for e in entries if e["kind"].lower() == "json")
    return {
        "schema": "shinian-evidence-index/v1",
        "taskId": "SHINIAN-TASK-INFRA-002-CI",
        "generatedAt": _now_iso(),
        "evidenceDir": str(evidence_dir),
        "fileCount": len(entries),
        "jsonCount": json_count,
        "files": entries,
    }


def render_markdown(index: dict) -> str:
    lines = [
        "# 拾念 SHINIAN · INFRA-002-CI 证据索引",
        "",
        f"- 生成时间：{index['generatedAt']}",
        f"- 证据目录：`{index['evidenceDir']}`",
        f"- 文件总数：{index['fileCount']}（其中 JSON {index['jsonCount']}）",
        "",
        "> 本索引由 `scripts/ci/collect_evidence.py` 生成，摘要为文件字节的真实 SHA-256，",
        "> 可直接用 `Get-FileHash` / `sha256sum` 复核。",
        "",
        "| 文件 | 字节 | 生成时间 | 断言/状态 | SHA-256 |",
        "| --- | --- | --- | --- | --- |",
    ]
    for entry in index["files"]:
        stats = entry.get("assertions") or {}
        if "pass" in stats and "fail" in stats:
            summary = f"pass={stats['pass']} fail={stats['fail']}"
            if stats.get("delegated") is not None:
                summary += f" delegated={stats['delegated']}"
        elif stats.get("status"):
            summary = f"status={stats['status']}"
        elif "fileCount" in stats:
            summary = f"fileCount={stats['fileCount']}"
        else:
            summary = "—"
        lines.append(
            f"| `{entry['file']}` | {entry['bytes']} | {entry['modifiedAt']} | {summary} | `{entry['sha256']}` |"
        )
    lines.append("")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="collect_evidence.py", description="汇总 INFRA-002-CI 证据")
    parser.add_argument("--root", required=True, help="仓库根目录")
    parser.add_argument("--dir", default=str(EVIDENCE_SUBDIR), help="证据目录（相对 root）")
    args = parser.parse_args(argv)
    _force_utf8_stdio()

    root = Path(args.root).resolve()
    evidence_dir = Path(args.dir)
    if not evidence_dir.is_absolute():
        evidence_dir = root / evidence_dir
    if not evidence_dir.is_dir():
        print(json.dumps({"status": "ERROR", "detail": f"证据目录不存在：{evidence_dir}"}, ensure_ascii=False, indent=2))
        return 3

    index = build_index(evidence_dir)
    index_path = evidence_dir / INDEX_NAME
    index_path.write_text(json.dumps(index, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    md_path = evidence_dir / MD_NAME
    md_path.write_text(render_markdown(index) + "\n", encoding="utf-8")

    print(
        json.dumps(
            {
                "status": "OK",
                "fileCount": index["fileCount"],
                "jsonCount": index["jsonCount"],
                "index": str(index_path),
                "markdown": str(md_path),
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
