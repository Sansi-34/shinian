"""拾念 SHINIAN · 候选源码清单与摘要（TASK-INFRA-002-CI，修复 D7）

契约来源：output/infra-002-ci/DESIGN-CONTRACT.md §8

背景（D7）：上一轮交付报告引用的清单总摘要（79ed1bba…）与实际落盘字节的
SHA-256（9dda047d…）不一致。根因是“报告里的数字不是文件字节算出来的”。
本脚本把摘要语义写死为机器可复核的形式：

  manifestSha256      = sha256( 按 path 升序的 "path\\0sha256\\n" 串联 )
  manifestFileSha256  = 对“写出文件字节”的 sha256

`manifestFileSha256` 的自引用问题（文件里装着自己的哈希是不可能的定值问题）
用**掩码语义**解决：落盘文件里该字段先写 64 个 '0' 渲染一次，对这个字节串取
sha256，再把结果写回同长度字段。因此只要把落盘字节里的这 64 个字符替换回
'0'×64，任何第三方都能逐字节复算并得到与字段完全相同的值。真正的“落盘字节
实际摘要”（可用 sha256sum / Get-FileHash 直接复核）由同目录 <清单>.sha256
边车文件给出，并作为交付报告唯一允许引用的人读值。

用法：
  python -B scripts/ci/candidate_manifest.py --root <repo> --write <out.json>
  python -B scripts/ci/candidate_manifest.py --root <repo> --verify <in.json>

退出码：0 一致 / 2 不一致或无法核验 / 3 用法与环境错误。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone, timedelta
from pathlib import Path

SCHEMA = "shinian-candidate-manifest/v2"
WHITELIST_REL = "ci/source-snapshot-whitelist.json"
MASK64 = "0" * 64

# 任何深度都必须剪掉的目录（绝不进入候选）
PRUNE_ANY_DEPTH = {"node_modules", "__pycache__", ".git"}
# 仅仓库根出现时剪掉的目录（避免无谓遍历真实数据/派生产物）
PRUNE_AT_ROOT = {"db", "backups", "output", "dist", "release", "recon", ".playwright-cli", "shots"}

EXIT_OK = 0
EXIT_MISMATCH = 2
EXIT_ERROR = 3


# --------------------------------------------------------------------------
# 基础工具
# --------------------------------------------------------------------------
def _force_utf8_stdio() -> None:
    """Windows 控制台默认 GBK；统一为 UTF-8，避免中文/证据文本输出失败。"""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            pass


def _utc_now_iso() -> str:
    tz = timezone(timedelta(hours=8))
    return datetime.now(tz).isoformat(timespec="seconds")


def glob_to_regex(pattern: str) -> "re.Pattern[str]":
    """把 include/deny 模式转为正则。

    支持：
      **  跨目录任意层（`a/**` 匹配 `a/b/c.py`；`**/x.py` 匹配根下与任意深度的 x.py）
      *   单个路径段内任意字符（不跨 /）
      ?   单个非 / 字符
    其余字符按字面量。路径统一为相对 root 的 POSIX 形式。
    """
    i = 0
    out: list[str] = []
    n = len(pattern)
    while i < n:
        ch = pattern[i]
        if ch == "*":
            if pattern[i : i + 2] == "**":
                if pattern[i + 2 : i + 3] == "/":
                    out.append("(?:[^/]+/)*")
                    i += 3
                else:
                    out.append(".*")
                    i += 2
                continue
            out.append("[^/]*")
            i += 1
            continue
        if ch == "?":
            out.append("[^/]")
            i += 1
            continue
        out.append(re.escape(ch))
        i += 1
    return re.compile("^" + "".join(out) + "$")


def _rel_posix(path: Path, root: Path) -> str:
    return path.relative_to(root).as_posix()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# --------------------------------------------------------------------------
# 白名单
# --------------------------------------------------------------------------
def load_whitelist(root: Path, whitelist_path: Path | None = None) -> dict:
    path = whitelist_path or (root / WHITELIST_REL)
    if not path.is_file():
        raise FileNotFoundError(f"白名单不存在：{path}")
    with path.open("r", encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError("白名单根节点必须是对象")
    if "includeRules" not in data or not isinstance(data["includeRules"], list):
        raise ValueError("白名单缺少 includeRules 数组")
    if "denyGlobs" not in data or not isinstance(data["denyGlobs"], list):
        raise ValueError("白名单缺少 denyGlobs 数组")
    return data


def _flatten_include(data: dict) -> list[str]:
    patterns: list[str] = []
    for rule in data["includeRules"]:
        for pat in rule.get("include", []):
            if isinstance(pat, str) and pat:
                patterns.append(pat)
    return patterns


def _flatten_deny(data: dict) -> list[str]:
    patterns: list[str] = []
    for entry in data["denyGlobs"]:
        glob = entry.get("glob") if isinstance(entry, dict) else entry
        if isinstance(glob, str) and glob:
            patterns.append(glob)
    return patterns


# --------------------------------------------------------------------------
# 文件枚举
# --------------------------------------------------------------------------
def iter_candidate_files(root: Path, whitelist: dict) -> list[str]:
    """返回候选文件的相对 POSIX 路径列表（升序、去重、不跟随符号链接）。"""
    root = root.resolve()
    include = [glob_to_regex(p) for p in _flatten_include(whitelist)]
    deny = [glob_to_regex(p) for p in _flatten_deny(whitelist)]

    def denied(rel: str) -> bool:
        return any(rx.match(rel) for rx in deny)

    collected: list[str] = []
    for dirpath, dirnames, filenames in os.walk(root, topdown=True, followlinks=False):
        cur = Path(dirpath)
        if cur == root:
            depth = 0
        else:
            depth = cur.relative_to(root).as_posix().count("/") + 1

        kept: list[str] = []
        for name in sorted(dirnames):
            if name in PRUNE_ANY_DEPTH:
                continue
            if depth == 0 and name in PRUNE_AT_ROOT:
                continue
            child = cur / name
            if child.is_symlink():
                # 不跟随任何符号链接/目录联接
                continue
            kept.append(name)
        dirnames[:] = kept

        for name in sorted(filenames):
            full = cur / name
            if full.is_symlink():
                continue
            try:
                rel = _rel_posix(full, root)
            except ValueError:
                continue
            if denied(rel):
                continue
            if not any(rx.match(rel) for rx in include):
                continue
            if not full.is_file():
                continue
            collected.append(rel)

    return sorted(set(collected))


# --------------------------------------------------------------------------
# 清单构建
# --------------------------------------------------------------------------
def compute_manifest_sha256(files: list[dict]) -> str:
    """manifestSha256 = sha256( 按 path 升序的 'path\\0sha256\\n' 串联 )。"""
    ordered = sorted(files, key=lambda item: item["path"])
    h = hashlib.sha256()
    for item in ordered:
        h.update(item["path"].encode("utf-8"))
        h.update(b"\0")
        h.update(item["sha256"].encode("ascii"))
        h.update(b"\n")
    return h.hexdigest()


def build_manifest(root: Path, whitelist_path: Path | None = None) -> dict:
    root = root.resolve()
    whitelist = load_whitelist(root, whitelist_path)
    rels = iter_candidate_files(root, whitelist)

    files: list[dict] = []
    for rel in rels:
        full = root.joinpath(*rel.split("/"))
        files.append(
            {
                "path": rel,
                "sha256": sha256_file(full),
                "bytes": full.stat().st_size,
            }
        )
    files.sort(key=lambda item: item["path"])

    return {
        "schema": SCHEMA,
        "generatedAt": _utc_now_iso(),
        "root": str(root),
        "fileCount": len(files),
        "files": files,
        "manifestSha256": compute_manifest_sha256(files),
        "manifestFileSha256": MASK64,
    }


def render_manifest(doc: dict) -> bytes:
    text = json.dumps(doc, ensure_ascii=False, indent=2) + "\n"
    return text.encode("utf-8")


def mask_file_sha_field(raw: bytes) -> bytes:
    """把落盘字节中 manifestFileSha256 的 64 位值替换为掩码，用于自摘要复算。"""
    pattern = re.compile(rb'("manifestFileSha256"\s*:\s*")[0-9a-f]{64}(")')
    if pattern.search(raw):
        return pattern.sub(lambda m: m.group(1) + MASK64.encode("ascii") + m.group(2), raw, count=1)
    return raw


def write_manifest(root: Path, out_path: Path, whitelist_path: Path | None = None) -> dict:
    doc = build_manifest(root, whitelist_path)
    masked_bytes = render_manifest(doc)  # manifestFileSha256 == MASK64 时的字节
    file_digest = sha256_bytes(masked_bytes)

    doc["manifestFileSha256"] = file_digest
    final_bytes = render_manifest(doc)
    # 自校验：掩码后必须回到 masked_bytes（只差 64 个字符，长度一致）
    if mask_file_sha_field(final_bytes) != masked_bytes:
        raise RuntimeError("自摘要掩码复算不一致：序列化不稳定")

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(final_bytes)

    actual_bytes_digest = sha256_bytes(final_bytes)
    sidecar = out_path.with_name(out_path.name + ".sha256")
    sidecar.write_text(f"{actual_bytes_digest}  {out_path.name}\n", encoding="utf-8")

    return {
        "path": str(out_path),
        "fileCount": doc["fileCount"],
        "manifestSha256": doc["manifestSha256"],
        "manifestFileSha256": doc["manifestFileSha256"],
        "manifestFileBytesSha256": actual_bytes_digest,
        "bytes": len(final_bytes),
        "sidecar": str(sidecar),
    }


# --------------------------------------------------------------------------
# 校验
# --------------------------------------------------------------------------
def verify_manifest(root: Path, manifest_path: Path, whitelist_path: Path | None = None) -> dict:
    raw = manifest_path.read_bytes()
    try:
        doc = json.loads(raw.decode("utf-8"))
    except Exception as exc:  # noqa: BLE001
        return {
            "ok": False,
            "errors": [{"kind": "unreadable-manifest", "detail": f"{type(exc).__name__}: {exc}"}],
        }

    errors: list[dict] = []

    if doc.get("schema") != SCHEMA:
        errors.append(
            {"kind": "schema", "expected": SCHEMA, "actual": doc.get("schema")}
        )

    recorded_files = doc.get("files")
    if not isinstance(recorded_files, list):
        return {
            "ok": False,
            "errors": errors
            + [{"kind": "missing-files", "detail": "清单缺少 files 数组"}],
        }

    fresh = build_manifest(root, whitelist_path)
    recorded_by_path = {item["path"]: item for item in recorded_files if isinstance(item, dict) and "path" in item}
    fresh_by_path = {item["path"]: item for item in fresh["files"]}

    missing = sorted(set(fresh_by_path) - set(recorded_by_path))
    extra = sorted(set(recorded_by_path) - set(fresh_by_path))
    if missing:
        errors.append(
            {
                "kind": "files-missing-from-manifest",
                "count": len(missing),
                "paths": missing[:50],
            }
        )
    if extra:
        errors.append(
            {
                "kind": "files-absent-on-disk",
                "count": len(extra),
                "paths": extra[:50],
            }
        )

    changed_sha: list[dict] = []
    changed_bytes: list[dict] = []
    for path in sorted(set(recorded_by_path) & set(fresh_by_path)):
        rec = recorded_by_path[path]
        cur = fresh_by_path[path]
        if rec.get("sha256") != cur["sha256"]:
            changed_sha.append(
                {"path": path, "recorded": rec.get("sha256"), "actual": cur["sha256"]}
            )
        if rec.get("bytes") != cur["bytes"]:
            changed_bytes.append(
                {"path": path, "recorded": rec.get("bytes"), "actual": cur["bytes"]}
            )
    if changed_sha:
        errors.append({"kind": "content-sha256-mismatch", "count": len(changed_sha), "items": changed_sha[:50]})
    if changed_bytes:
        errors.append({"kind": "byte-length-mismatch", "count": len(changed_bytes), "items": changed_bytes[:50]})

    if doc.get("fileCount") != fresh["fileCount"] or doc.get("fileCount") != len(recorded_files):
        errors.append(
            {
                "kind": "fileCount",
                "recorded": doc.get("fileCount"),
                "manifestEntries": len(recorded_files),
                "actual": fresh["fileCount"],
            }
        )

    # manifestSha256：对“清单内 files 数组”复算（不依赖本次磁盘扫描，验证清单自身自洽）
    recomputed_manifest_sha = compute_manifest_sha256(
        [{"path": i["path"], "sha256": i.get("sha256", "")} for i in recorded_files if isinstance(i, dict) and "path" in i]
    )
    if doc.get("manifestSha256") != recomputed_manifest_sha:
        errors.append(
            {
                "kind": "manifestSha256",
                "recorded": doc.get("manifestSha256"),
                "recomputedFromManifestEntries": recomputed_manifest_sha,
            }
        )
    if doc.get("manifestSha256") != fresh["manifestSha256"]:
        errors.append(
            {
                "kind": "manifestSha256-vs-disk",
                "recorded": doc.get("manifestSha256"),
                "recomputedFromDisk": fresh["manifestSha256"],
            }
        )

    # manifestFileSha256：掩码复算落盘字节
    masked = mask_file_sha_field(raw)
    recomputed_file_sha = sha256_bytes(masked)
    if doc.get("manifestFileSha256") != recomputed_file_sha:
        errors.append(
            {
                "kind": "manifestFileSha256",
                "recorded": doc.get("manifestFileSha256"),
                "recomputedFromMaskedBytes": recomputed_file_sha,
            }
        )

    # 边车（真实落盘字节摘要）
    actual_bytes_digest = sha256_bytes(raw)
    sidecar = manifest_path.with_name(manifest_path.name + ".sha256")
    if sidecar.is_file():
        declared = sidecar.read_text(encoding="utf-8").split()[0].strip().lower()
        if declared != actual_bytes_digest:
            errors.append(
                {
                    "kind": "sidecar-sha256",
                    "recorded": declared,
                    "actualFileBytes": actual_bytes_digest,
                }
            )

    return {
        "ok": not errors,
        "errors": errors,
        "manifestFileSha256": doc.get("manifestFileSha256"),
        "manifestFileBytesSha256": actual_bytes_digest,
        "manifestSha256": doc.get("manifestSha256"),
        "fileCount": doc.get("fileCount"),
        "diskFileCount": fresh["fileCount"],
    }


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------
def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="candidate_manifest.py",
        description="拾念 SHINIAN 候选源码清单与摘要（契约 §8 / D7）",
    )
    parser.add_argument("--root", required=True, help="仓库根目录（工作区语义）")
    parser.add_argument("--whitelist", default=None, help="白名单路径，默认 <root>/ci/source-snapshot-whitelist.json")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--write", metavar="OUT_JSON", help="生成清单并写出")
    group.add_argument("--verify", metavar="IN_JSON", help="校验已有清单")
    args = parser.parse_args(argv)
    _force_utf8_stdio()

    root = Path(args.root)
    if not root.is_dir():
        print(json.dumps({"status": "ERROR", "detail": f"root 不是目录：{root}"}, ensure_ascii=False, indent=2))
        return EXIT_ERROR
    whitelist = Path(args.whitelist) if args.whitelist else None

    try:
        if args.write:
            summary = write_manifest(root, Path(args.write), whitelist)
            print(
                json.dumps(
                    {"status": "OK", "action": "write", **summary},
                    ensure_ascii=False,
                    indent=2,
                )
            )
            print(
                f"[candidate_manifest] fileCount={summary['fileCount']} "
                f"manifestSha256={summary['manifestSha256']} "
                f"manifestFileSha256={summary['manifestFileSha256']} "
                f"manifestFileBytesSha256={summary['manifestFileBytesSha256']}"
            )
            return EXIT_OK

        result = verify_manifest(root, Path(args.verify), whitelist)
        if result["ok"]:
            print(json.dumps({"status": "OK", "action": "verify", **result}, ensure_ascii=False, indent=2))
            print(
                f"[candidate_manifest] VERIFY OK fileCount={result['fileCount']} "
                f"manifestSha256={result['manifestSha256']} "
                f"manifestFileSha256={result['manifestFileSha256']} "
                f"manifestFileBytesSha256={result['manifestFileBytesSha256']}"
            )
            return EXIT_OK

        print(json.dumps({"status": "MISMATCH", "action": "verify", **result}, ensure_ascii=False, indent=2))
        for err in result["errors"]:
            print(f"[candidate_manifest] DIFF {err.get('kind')}: {json.dumps(err, ensure_ascii=False)}", file=sys.stderr)
        print("[candidate_manifest] VERIFY FAILED（退出码 2）", file=sys.stderr)
        return EXIT_MISMATCH
    except FileNotFoundError as exc:
        print(json.dumps({"status": "ERROR", "detail": str(exc)}, ensure_ascii=False, indent=2))
        return EXIT_ERROR
    except Exception as exc:  # noqa: BLE001
        print(
            json.dumps(
                {"status": "ERROR", "detail": f"{type(exc).__name__}: {exc}"},
                ensure_ascii=False,
                indent=2,
            )
        )
        return EXIT_ERROR


if __name__ == "__main__":
    sys.exit(main())
