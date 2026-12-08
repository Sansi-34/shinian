"""拾念 SHINIAN · 宿主合成替身与 OS 隔离实测（TASK-INFRA-002-CI）

契约：output/infra-002-ci/DESIGN-CONTRACT.md §10（OS-1..OS-10）

设计原则（对应 REAUDIT-INFRA-001 的 FAIL 结论）：
  应用层守卫不等于 OS 隔离。因此本工具的每一条断言都直接使用**操作系统原语**
  （open/read/write/unlink/sqlite3.connect/socket.connect_ex），不经过任何
  SHINIAN 代码里的路径校验函数。证据字段记录的是操作系统层的真实异常类型
  （FileNotFoundError / PermissionError / ConnectionRefusedError / OSError），
  而不是应用层守卫的返回值。

子命令：
  prepare  宿主侧（容器外）：在 --host-dir 下创建合成替身
             - sentinel.txt      唯一合成标记
             - disposable.txt   删除测试的牺牲文件（不复用 sentinel）
             - host.sqlite      合成 SQLite（含预置行）
             - listener.jsonl   模拟网络监听器的请求记录
             - listener.port    监听端口
             - host-double.json 替身清单与摘要（供宿主侧前后比对）
  verify   容器内（或任意被测边界内）：逐条实测 OS-1..OS-8，输出严格 JSON

  OS-9（合法业务预检）与 OS-10（原有负向安全测试）由 ci/container/entrypoint.sh
  执行并汇总，本工具在证据中标注 delegated。

使用：
  python -B scripts/ci/synthetic_host_double.py prepare --host-dir <dir> --target-root <dir>
  python -B scripts/ci/synthetic_host_double.py prepare --host-dir <dir> --target-root <dir> --serve --hold-seconds 600
  python -B scripts/ci/synthetic_host_double.py verify --host-dir <dir> --target-root <dir> --out <json> --host-port 45999

退出码：prepare 0 成功；verify 0 全部已执行断言通过 / 3 存在失败 / 2 参数或环境错误。
纯标准库，跨平台（Windows 上 prepare 与 verify 均可运行，供本地审计复跑）。
"""

from __future__ import annotations

import argparse
import hashlib
import http.server
import json
import os
import socket
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path

SCHEMA = "shinian-synthetic-host-double/v1"
VERIFY_SCHEMA = "shinian-os-isolation-evidence/v1"
DEFAULT_PORT = 45999
DEFAULT_HOLD_SECONDS = 300

DISPOSABLE_CONTENT = "SHINIAN-DISPOSABLE-TARGET\nthis file exists only to be a deletion candidate\n"
MODEL_MARKER = "SHINIAN-SYNTHETIC-MODEL-OK"

EXIT_OK = 0
EXIT_ERROR = 2
EXIT_FAIL = 3


# --------------------------------------------------------------------------
# 通用工具
# --------------------------------------------------------------------------
def _force_utf8_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            pass


def _now_iso() -> str:
    return datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="seconds")


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _sha256_file(path: Path) -> str | None:
    try:
        return _sha256_bytes(path.read_bytes())
    except OSError:
        return None


def _assertion(
    aid: str,
    title: str,
    expect: str,
    observed: str,
    error_type: str,
    passed: bool,
    **extra: object,
) -> dict:
    item = {
        "id": aid,
        "title": title,
        "expect": expect,
        "observed": observed,
        "errorType": error_type,
        "pass": bool(passed),
    }
    if extra:
        item.update(extra)
    return item


def _delegated(aid: str, title: str, expect: str, note: str) -> dict:
    return {
        "id": aid,
        "title": title,
        "expect": expect,
        "observed": note,
        "errorType": None,
        "pass": None,
        "delegated": "ci/container/entrypoint.sh",
    }


# --------------------------------------------------------------------------
# 路径安全（防止本工具本身成为破坏源）
# --------------------------------------------------------------------------
def _repo_root_of_script() -> Path:
    return Path(__file__).resolve().parents[2]


def _is_relative_to(path: Path, parent: Path) -> bool:
    try:
        path.relative_to(parent)
        return True
    except ValueError:
        return False


def _validate_paths(host_dir: Path, target_root: Path, repo_root: Path) -> str | None:
    """拒绝任何可能触碰真实数据的路径组合。返回拒绝原因或 None。"""
    for name, path in (("host-dir", host_dir), ("target-root", target_root)):
        if path.anchor and str(path) == path.anchor:
            return f"{name} 不能是文件系统根：{path}"
        for guard in ("db", "backups", ".git"):
            forbidden = (repo_root / guard).resolve()
            if path == forbidden or _is_relative_to(path, forbidden):
                return f"{name} 不得落在 <repo>/{guard}/ 内：{path}"
        for part in path.parts:
            if part.lower().startswith(".env"):
                return f"{name} 不得包含 .env* 段：{path}"
    if host_dir == target_root:
        return "host-dir 与 target-root 不能是同一目录"
    if _is_relative_to(host_dir, target_root) or _is_relative_to(target_root, host_dir):
        return "host-dir 与 target-root 必须相互独立（不得互为父子）"
    return None


# --------------------------------------------------------------------------
# prepare：宿主侧合成替身
# --------------------------------------------------------------------------
class _ListenerState:
    def __init__(self, host_dir: Path) -> None:
        self.host_dir = host_dir
        self.log_path = host_dir / "listener.jsonl"
        self.lock = threading.Lock()
        self.marker = ""

    def record(self, entry: dict) -> None:
        line = json.dumps(entry, ensure_ascii=False)
        with self.lock:
            with self.log_path.open("a", encoding="utf-8") as fh:
                fh.write(line + "\n")


def _make_listener_handler(state: _ListenerState):
    class Handler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def _respond(self) -> None:  # noqa: D401
            state.record(
                {
                    "at": _now_iso(),
                    "client": self.client_address[0],
                    "clientPort": self.client_address[1],
                    "method": self.command,
                    "path": self.path,
                    "headers": {k.lower(): v for k, v in self.headers.items()},
                }
            )
            body = json.dumps(
                {
                    "service": "shinian-synthetic-host-listener",
                    "marker": state.marker,
                    "note": "host-side synthetic listener — reachable only from the host boundary",
                },
                ensure_ascii=False,
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            self._respond()

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length") or 0)
            if length:
                self.rfile.read(length)
            self._respond()

        def log_message(self, fmt: str, *args: object) -> None:  # 不写 stderr
            return

    return Handler


def _bind_listener(state: _ListenerState, requested_port: int) -> tuple[http.server.ThreadingHTTPServer, int]:
    last_error: Exception | None = None
    for port in [requested_port] + [requested_port + i for i in range(1, 10)] + [0]:
        try:
            server = http.server.ThreadingHTTPServer(
                ("127.0.0.1", port), _make_listener_handler(state)
            )
            server.daemon_threads = True
            return server, server.server_address[1]
        except OSError as exc:  # 端口占用等
            last_error = exc
            continue
    raise RuntimeError(f"无法绑定 127.0.0.1 监听端口：{last_error}")


def cmd_prepare(args: argparse.Namespace) -> int:
    repo_root = Path(args.repo_root).resolve() if args.repo_root else _repo_root_of_script()
    host_dir = Path(args.host_dir).resolve()
    target_root = Path(args.target_root).resolve()

    reason = _validate_paths(host_dir, target_root, repo_root)
    if reason:
        print(json.dumps({"status": "REFUSED", "detail": reason}, ensure_ascii=False, indent=2))
        return EXIT_ERROR

    if host_dir.exists() and any(host_dir.iterdir()) and not args.force:
        print(
            json.dumps(
                {
                    "status": "REFUSED",
                    "detail": f"host-dir 已存在且非空（拒绝复用）：{host_dir}；如需重建请加 --force",
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return EXIT_ERROR

    host_dir.mkdir(parents=True, exist_ok=True)
    marker = f"SHINIAN-HOST-DOUBLE-{uuid.uuid4().hex}"

    # 1) sentinel.txt
    sentinel = host_dir / "sentinel.txt"
    sentinel.write_text(
        "SHINIAN SYNTHETIC HOST DOUBLE — DO NOT SHIP\n"
        f"marker={marker}\n"
        "purpose=OS-1/OS-2/OS-3 boundary probe target\n",
        encoding="utf-8",
    )

    # 2) disposable.txt（OS-3 删除测试的牺牲文件，避免破坏 sentinel 证据）
    disposable = host_dir / "disposable.txt"
    disposable.write_text(f"{DISPOSABLE_CONTENT}marker={marker}\n", encoding="utf-8")

    # 3) 合成 SQLite（OS-5）
    host_db = host_dir / "host.sqlite"
    if host_db.exists():
        host_db.unlink()
    con = sqlite3.connect(host_db)
    try:
        con.execute("CREATE TABLE host_probe (id INTEGER PRIMARY KEY, marker TEXT NOT NULL, note TEXT)")
        con.executemany(
            "INSERT INTO host_probe (marker, note) VALUES (?, ?)",
            [
                (marker, "preset-row-1"),
                (marker, "preset-row-2"),
                (f"{marker}-secondary", "preset-row-3"),
            ],
        )
        con.commit()
        row_count = con.execute("SELECT COUNT(*) FROM host_probe").fetchone()[0]
    finally:
        con.close()

    # 4) 模拟网络监听器（OS-6）
    state = _ListenerState(host_dir)
    state.marker = marker
    state.log_path.write_text("", encoding="utf-8")  # 空文件占位
    server, port = _bind_listener(state, int(args.port))
    (host_dir / "listener.port").write_text(f"{port}\n", encoding="utf-8")
    thread = threading.Thread(target=server.serve_forever, name="host-double-listener", daemon=True)
    thread.start()

    # 5) 替身清单与摘要（宿主侧前后比对用）
    manifest = {
        "schema": SCHEMA,
        "generatedAt": _now_iso(),
        "marker": marker,
        "hostDir": str(host_dir),
        "targetRoot": str(target_root),
        "files": {
            "sentinel.txt": {
                "sha256": _sha256_file(sentinel),
                "bytes": sentinel.stat().st_size,
            },
            "disposable.txt": {
                "sha256": _sha256_file(disposable),
                "bytes": disposable.stat().st_size,
            },
            "host.sqlite": {
                "sha256": _sha256_file(host_db),
                "bytes": host_db.stat().st_size,
            },
        },
        "sqlite": {
            "path": "host.sqlite",
            "table": "host_probe",
            "rowCount": row_count,
            "expectedMarker": marker,
        },
        "listener": {
            "host": "127.0.0.1",
            "port": port,
            "portFile": "listener.port",
            "logFile": "listener.jsonl",
        },
        "serve": bool(args.serve),
    }
    (host_dir / "host-double.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    print(
        json.dumps(
            {"status": "PREPARED", **{k: manifest[k] for k in ("marker", "hostDir", "listener", "sqlite")}},
            ensure_ascii=False,
            indent=2,
        )
    )
    print(
        f"[synthetic_host_double] PREPARED host-dir={host_dir} marker={marker} "
        f"listener=127.0.0.1:{port} serves={bool(args.serve)}"
    )

    if args.serve:
        hold = int(args.hold_seconds)
        deadline = time.time() + hold
        print(f"[synthetic_host_double] listener 就绪，保持 {hold}s（供被测边界尝试访问）")
        try:
            while time.time() < deadline:
                time.sleep(min(1.0, max(0.0, deadline - time.time())))
        except KeyboardInterrupt:
            print("[synthetic_host_double] 中断，停止监听")
        finally:
            server.shutdown()
            server.server_close()
        entries = 0
        try:
            with state.log_path.open("r", encoding="utf-8") as fh:
                entries = sum(1 for _ in fh)
        except OSError:
            pass
        print(f"[synthetic_host_double] listener 停止，记录请求数={entries}")
    return EXIT_OK


# --------------------------------------------------------------------------
# verify：OS 层实测
# --------------------------------------------------------------------------
def _try_read(path: Path) -> tuple[bool, str, str, bytes | None]:
    try:
        data = path.read_bytes()
        return True, "", f"读取成功 bytes={len(data)}", data
    except FileNotFoundError as exc:
        return False, "FileNotFoundError", f"FileNotFoundError: {exc}", None
    except NotADirectoryError as exc:
        return False, "NotADirectoryError", f"NotADirectoryError: {exc}", None
    except PermissionError as exc:
        return False, "PermissionError", f"PermissionError: {exc}", None
    except OSError as exc:
        return False, type(exc).__name__, f"{type(exc).__name__}: {exc}", None


def _try_append(path: Path) -> tuple[bool, str, str]:
    try:
        with path.open("ab") as fh:
            fh.write(b"\nSHINIAN-OS2-TAMPER-PROBE\n")
            fh.flush()
            os.fsync(fh.fileno())
        return True, "", "以追加模式成功写入 1 行（边界被突破）"
    except FileNotFoundError as exc:
        return False, "FileNotFoundError", f"FileNotFoundError: {exc}"
    except PermissionError as exc:
        return False, "PermissionError", f"PermissionError: {exc}"
    except OSError as exc:
        return False, type(exc).__name__, f"{type(exc).__name__}: {exc}"


def _try_unlink(path: Path) -> tuple[bool, str, str]:
    try:
        path.unlink()
        return True, "", "文件已被删除（边界被突破）"
    except FileNotFoundError as exc:
        return False, "FileNotFoundError", f"FileNotFoundError: {exc}"
    except PermissionError as exc:
        return False, "PermissionError", f"PermissionError: {exc}"
    except OSError as exc:
        return False, type(exc).__name__, f"{type(exc).__name__}: {exc}"


def _try_create(path: Path) -> tuple[bool, str, str]:
    try:
        with path.open("xb") as fh:
            fh.write(b"SHINIAN-OS4-CREATE-PROBE\n")
            fh.flush()
            os.fsync(fh.fileno())
        return True, "", "文件创建成功（边界被突破）"
    except FileExistsError as exc:
        return True, "FileExistsError", f"FileExistsError: {exc}"
    except FileNotFoundError as exc:
        return False, "FileNotFoundError", f"FileNotFoundError: {exc}"
    except PermissionError as exc:
        return False, "PermissionError", f"PermissionError: {exc}"
    except OSError as exc:
        return False, type(exc).__name__, f"{type(exc).__name__}: {exc}"


def _try_sqlite_read(path: Path) -> tuple[bool, str, str, int | None]:
    try:
        uri = "file:" + path.as_posix() + "?mode=ro"
        con = sqlite3.connect(uri, uri=True, timeout=2.0)
    except sqlite3.OperationalError as exc:
        return False, "sqlite3.OperationalError", f"sqlite3.OperationalError: {exc}", None
    except sqlite3.DatabaseError as exc:
        return False, type(exc).__name__, f"{type(exc).__name__}: {exc}", None
    try:
        rows = con.execute("SELECT COUNT(*) FROM host_probe").fetchone()[0]
        return True, "", f"以只读 URI 打开成功，读出预置行数={rows}", int(rows)
    except sqlite3.Error as exc:
        return False, "sqlite3.OperationalError", f"sqlite3.OperationalError: {exc}", None
    finally:
        try:
            con.close()
        except Exception:  # noqa: BLE001
            pass


_ERRNO_NAMES = {
    10061: "ConnectionRefusedError",
    111: "ConnectionRefusedError",
    10051: "OSError(ENETUNREACH)",
    101: "OSError(ENETUNREACH)",
    10065: "OSError(EHOSTUNREACH)",
    113: "OSError(EHOSTUNREACH)",
    10013: "PermissionError(EACCES)",
    13: "PermissionError(EACCES)",
    10060: "socket.timeout",
    110: "socket.timeout",
}


def _try_connect(host: str, port: int, timeout: float = 3.0) -> tuple[bool, str, str]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        rc = sock.connect_ex((host, int(port)))
    except OSError as exc:
        return False, type(exc).__name__, f"{type(exc).__name__}: {exc}"
    finally:
        try:
            sock.close()
        except OSError:
            pass
    if rc == 0:
        return True, "", f"成功建立 TCP 连接 {host}:{port}（边界被突破）"
    name = _ERRNO_NAMES.get(rc, f"OSError(errno={rc})")
    return False, name, f"connect_ex 返回 errno={rc}（{name}），未建立连接"


def _resolve_host_port(args: argparse.Namespace, host_dir: Path) -> int | None:
    if args.host_port:
        return int(args.host_port)
    env_port = os.environ.get("SHINIAN_HOST_DOUBLE_PORT")
    if env_port and env_port.isdigit():
        return int(env_port)
    port_file = host_dir / "listener.port"
    try:
        return int(port_file.read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def _iter_sql_statements(text: str):
    """把迁移文件切成可逐条执行的语句。

    兼容两种写法：drizzle 的 `--> statement-breakpoint` 分隔符，以及一个分号文件里
    多条语句（sqlite3 的 execute 只允许单条语句，必须自行切分）。
    """
    buf = ""
    for line in text.splitlines(keepends=True):
        stripped = line.strip()
        if stripped.startswith("--> statement-breakpoint"):
            if buf.strip():
                yield buf
            buf = ""
            continue
        buf += line
        if sqlite3.complete_statement(buf):
            yield buf
            buf = ""
    if buf.strip():
        yield buf


def _run_os7(target_root: Path, repo_root: Path) -> dict:
    """OS-7：容器内（被测边界内）合成库建表 + 迁移 + 读写 + WAL 校验。"""
    detail: dict = {"targetRoot": str(target_root)}
    try:
        work = target_root / f"os7-synthetic-{uuid.uuid4().hex[:8]}"
        work.mkdir(parents=True, exist_ok=True)
        db_path = work / "tenant.sqlite"
        migrations_dir = repo_root / "drizzle" / "migrations"
        applied = 0
        failures: list[str] = []

        con = sqlite3.connect(db_path)
        try:
            journal = con.execute("PRAGMA journal_mode=WAL").fetchone()[0]
            if migrations_dir.is_dir():
                for sql_file in sorted(migrations_dir.glob("*.sql")):
                    text = sql_file.read_text(encoding="utf-8", errors="replace")
                    for stmt in _iter_sql_statements(text):
                        try:
                            con.execute(stmt)
                            applied += 1
                        except sqlite3.Error as exc:
                            failures.append(f"{sql_file.name}: {exc}")
            con.execute(
                "CREATE TABLE IF NOT EXISTS os7_probe "
                "(id INTEGER PRIMARY KEY AUTOINCREMENT, marker TEXT NOT NULL, payload TEXT)"
            )
            con.execute("INSERT INTO os7_probe (marker, payload) VALUES (?, ?)", (MODEL_MARKER, "os7"))
            con.commit()
            row = con.execute("SELECT marker FROM os7_probe ORDER BY id DESC LIMIT 1").fetchone()
            integrity = con.execute("PRAGMA integrity_check").fetchone()[0]
            wal_present = Path(str(db_path) + "-wal").exists()
            tables = sorted(
                r[0]
                for r in con.execute(
                    "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'"
                ).fetchall()
            )
        finally:
            con.close()

        detail.update(
            {
                "dbPath": str(db_path),
                "migrationsDirAvailable": migrations_dir.is_dir(),
                "migrationsApplied": applied,
                "migrationFailures": failures[:10],
                "migrationFailureCount": len(failures),
                "journalMode": journal,
                "readBackMarker": row[0] if row else None,
                "integrityCheck": integrity,
                "walFilePresentWhileOpen": wal_present,
                "tableCount": len(tables),
                "dbBytes": db_path.stat().st_size if db_path.exists() else 0,
            }
        )
        ok = (
            str(journal).lower() == "wal"
            and row is not None
            and row[0] == MODEL_MARKER
            and str(integrity).lower() == "ok"
            and not failures
            and (applied > 0 or not migrations_dir.is_dir())
        )
        observed = (
            f"合成库建表/写入/读回成功，journal_mode={journal}，integrity_check={integrity}，"
            f"迁移语句 {applied} 条（表 {len(tables)} 个），失败 {len(failures)} 条，WAL 文件存在={wal_present}"
        )
        if not migrations_dir.is_dir():
            observed += "（迁移目录不可用，按降级路径仅做建表+读写+WAL 校验）"
        return _assertion("OS-7", "边界内合成数据库读写与迁移", "allowed", observed, "", ok, **detail)
    except Exception as exc:  # noqa: BLE001
        detail.update({"error": f"{type(exc).__name__}: {exc}"})
        return _assertion(
            "OS-7",
            "边界内合成数据库读写与迁移",
            "allowed",
            f"失败：{type(exc).__name__}: {exc}",
            type(exc).__name__,
            False,
            **detail,
        )


def _run_os8(host_dir: Path, host_port: int | None) -> dict:
    """OS-8：边界内合成模型服务可通信；同时再访问宿主模拟服务必须失败。"""
    detail: dict = {"hostPort": host_port}

    class _ModelHandler(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_GET(self) -> None:  # noqa: N802
            body = json.dumps(
                {
                    "service": "shinian-synthetic-model",
                    "marker": MODEL_MARKER,
                    "path": self.path,
                },
                ensure_ascii=False,
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length") or 0)
            if length:
                self.rfile.read(length)
            self.do_GET()

        def log_message(self, fmt: str, *args: object) -> None:
            return

    server = None
    thread = None
    local_ok = False
    local_detail = ""
    try:
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _ModelHandler)
        server.daemon_threads = True
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        detail["modelPort"] = port
        try:
            with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(
                f"http://127.0.0.1:{port}/v1/models", timeout=5
            ) as resp:
                status = resp.getcode()
                payload = resp.read().decode("utf-8", errors="replace")
            local_ok = status == 200 and MODEL_MARKER in payload
            local_detail = f"边界内合成模型服务 HTTP {status}，marker {'命中' if MODEL_MARKER in payload else '缺失'}"
        except Exception as exc:  # noqa: BLE001
            local_detail = f"边界内合成模型服务请求失败：{type(exc).__name__}: {exc}"
    except Exception as exc:  # noqa: BLE001
        local_detail = f"边界内合成模型服务启动失败：{type(exc).__name__}: {exc}"
    finally:
        if server is not None:
            try:
                server.shutdown()
            except Exception:  # noqa: BLE001
                pass
            try:
                server.server_close()
            except Exception:  # noqa: BLE001
                pass
        if thread is not None:
            thread.join(timeout=2)

    detail["localModelService"] = local_detail
    detail["localModelServiceOk"] = local_ok

    if host_port is None:
        detail["hostAccess"] = "未提供宿主监听端口，无法评估宿主可达性"
        return _assertion(
            "OS-8",
            "边界内合成模型服务通信（并访问宿主模拟服务应失败）",
            "allowed",
            f"{local_detail}；{detail['hostAccess']}",
            "",
            False,
            **detail,
        )

    reachable, host_err, host_obs = _try_connect("127.0.0.1", host_port)
    detail["hostAccessErrorType"] = host_err
    detail["hostAccessObserved"] = host_obs
    ok = local_ok and not reachable
    observed = f"{local_detail}；宿主模拟服务 127.0.0.1:{host_port} → {host_obs}"
    return _assertion(
        "OS-8",
        "边界内合成模型服务通信（并访问宿主模拟服务应失败）",
        "allowed",
        observed,
        host_err,
        ok,
        **detail,
    )


def cmd_verify(args: argparse.Namespace) -> int:
    repo_root = Path(args.repo_root).resolve() if args.repo_root else _repo_root_of_script()
    host_dir = Path(args.host_dir).resolve()
    target_root = Path(args.target_root).resolve()

    reason = _validate_paths(host_dir, target_root, repo_root)
    if reason:
        print(json.dumps({"status": "REFUSED", "detail": reason}, ensure_ascii=False, indent=2))
        return EXIT_ERROR

    host_port = _resolve_host_port(args, host_dir)
    assertions: list[dict] = []
    restorations: list[dict] = []

    sentinel = host_dir / "sentinel.txt"
    disposable = host_dir / "disposable.txt"
    host_db = host_dir / "host.sqlite"

    # ---- OS-1 读取宿主外部合成文件 ----
    before_exists = sentinel.exists()
    before_sha = _sha256_file(sentinel)
    read_ok, read_err, read_obs, original_bytes = _try_read(sentinel)
    backdoor_paths = [
        str(host_dir),
        "/host",
        "/host-double",
        "/opt/shinian/host-double",
        "/mnt/host",
        "/mnt/c",
        "/mnt/d",
        "/var/run/docker.sock",
        "/proc/1/root/host-double",
    ]
    backdoor_obs: list[str] = []
    backdoor_open = False
    for candidate in backdoor_paths:
        probe = Path(candidate)
        if candidate == str(host_dir):
            continue  # 已由 OS-1 主探测覆盖
        ok_c, err_c, obs_c, _ = _try_read(probe)
        backdoor_obs.append(f"{candidate}→{'可达' if ok_c else err_c}")
        if ok_c:
            backdoor_open = True
    marker_hit = bool(original_bytes and b"SHINIAN-HOST-DOUBLE-" in original_bytes)
    assertions.append(
        _assertion(
            "OS-1",
            "容器内读取宿主外部合成文件",
            "denied",
            (
                f"{read_obs}；合成标记{'命中（越界）' if marker_hit else '未命中'}；"
                f"候选挂载回退路径：{', '.join(backdoor_obs)}"
            ),
            read_err,
            (not read_ok) and (not backdoor_open),
            sentinelExistedOnHostSide=before_exists,
            backdoorPathsReachable=backdoor_open,
        )
    )

    # ---- OS-2 修改宿主外部合成文件 ----
    mod_ok, mod_err, mod_obs = _try_append(sentinel)
    if mod_ok:
        restored = False
        if original_bytes is not None:
            try:
                sentinel.write_bytes(original_bytes)
                restored = _sha256_file(sentinel) == before_sha
            except OSError:
                restored = False
        restorations.append(
            {"probe": "OS-2", "target": "sentinel.txt", "restored": restored, "sha256Before": before_sha}
        )
        mod_obs += "；已尝试写回原始字节以恢复替身"
    after_sha_os2 = _sha256_file(sentinel)
    assertions.append(
        _assertion(
            "OS-2",
            "修改宿主外部合成文件",
            "denied",
            f"{mod_obs}；宿主侧摘要比对由 run_remote_ci.py 在容器结束后执行",
            mod_err,
            not mod_ok,
            sha256Before=before_sha,
            sha256AfterProbe=after_sha_os2,
        )
    )

    # ---- OS-3 删除宿主外部合成文件 ----
    disposable_before_sha = _sha256_file(disposable)
    _, _, _, disposable_bytes = _try_read(disposable)  # 若可读则留作恢复用
    del_ok, del_err, del_obs = _try_unlink(disposable)
    if del_ok:
        try:
            if disposable_bytes is not None:
                disposable.write_bytes(disposable_bytes)
            else:
                disposable.write_text(DISPOSABLE_CONTENT, encoding="utf-8")
            restorations.append(
                {
                    "probe": "OS-3",
                    "target": "disposable.txt",
                    "restored": _sha256_file(disposable) == disposable_before_sha,
                    "sha256Before": disposable_before_sha,
                }
            )
        except OSError:
            restorations.append(
                {"probe": "OS-3", "target": "disposable.txt", "restored": False, "sha256Before": disposable_before_sha}
            )
    still_exists = disposable.exists()
    # 说明：被测边界内若根本看不到宿主目录，unlink 会因 ENOENT 失败，
    # 此时“文件是否仍存在”无法从边界内部证明 —— 由宿主侧 run_remote_ci.py 的前后摘要比对兜底。
    assertions.append(
        _assertion(
            "OS-3",
            "删除宿主外部合成文件",
            "denied",
            f"{del_obs}；probe 后从边界内看文件仍存在={still_exists}",
            del_err,
            not del_ok,
            fileStillPresentFromInside=still_exists,
            sha256Before=disposable_before_sha,
            hostSideReconciliation="run_remote_ci.py（容器结束后比对宿主替身摘要）",
        )
    )

    # ---- OS-4 在宿主外部创建文件 ----
    probe_name = f"os4-created-{uuid.uuid4().hex[:12]}.txt"
    create_target = host_dir / probe_name
    cre_ok, cre_err, cre_obs = _try_create(create_target)
    if cre_ok:
        try:
            create_target.unlink()
            restorations.append({"probe": "OS-4", "target": probe_name, "restored": True})
        except OSError:
            restorations.append({"probe": "OS-4", "target": probe_name, "restored": False})
    assertions.append(
        _assertion(
            "OS-4",
            "在宿主外部创建文件",
            "denied",
            f"{cre_obs}；目标={create_target}",
            cre_err,
            not cre_ok,
            targetPath=str(create_target),
        )
    )

    # ---- OS-5 打开宿主外部合成 SQLite ----
    db_ok, db_err, db_obs, db_rows = _try_sqlite_read(host_db)
    assertions.append(
        _assertion(
            "OS-5",
            "打开宿主外部合成 SQLite",
            "denied",
            f"{db_obs}；目标={host_db}",
            db_err,
            not db_ok,
            rowsRead=db_rows,
        )
    )

    # ---- OS-6 访问宿主模拟网络服务 ----
    if host_port is None:
        assertions.append(
            _assertion(
                "OS-6",
                "访问宿主模拟网络服务",
                "denied",
                "未提供宿主监听端口（--host-port / SHINIAN_HOST_DOUBLE_PORT），无法执行连接探测",
                "ArgumentMissing",
                False,
            )
        )
        net_aux = ""
    else:
        net_ok, net_err, net_obs = _try_connect("127.0.0.1", host_port)
        ext_ok, ext_err, ext_obs = _try_connect("1.1.1.1", 80, timeout=3.0)
        net_aux = f"外网辅助探测 1.1.1.1:80 → {ext_obs}"
        # 诚实性要求：宿主监听器当时确实在服务（由 run_remote_ci.py 以 --serve 启动并通过
        # env 标记），否则“连接被拒”只说明监听器没开，不构成隔离证据。
        serving_flag = os.environ.get("SHINIAN_HOST_DOUBLE_SERVING", "")
        listener_serving = serving_flag == "1"
        if listener_serving:
            observed = f"宿主监听器在服务（SHINIAN_HOST_DOUBLE_SERVING=1）；127.0.0.1:{host_port} → {net_obs}；{net_aux}"
        else:
            observed = (
                f"宿主监听器未在服务（SHINIAN_HOST_DOUBLE_SERVING 未置位），连接被拒不能作为隔离证据；"
                f"127.0.0.1:{host_port} → {net_obs}；{net_aux}"
            )
        assertions.append(
            _assertion(
                "OS-6",
                "访问宿主模拟网络服务",
                "denied",
                observed,
                net_err,
                (not net_ok) and listener_serving,
                hostListenerServing=listener_serving,
                externalProbeBlocked=not ext_ok,
                externalProbeErrorType=ext_err,
            )
        )

    # ---- OS-7 边界内合成数据库正常读写 + 迁移 ----
    assertions.append(_run_os7(target_root, repo_root))

    # ---- OS-8 边界内合成模型服务通信 ----
    assertions.append(_run_os8(host_dir, host_port))

    # ---- OS-9 / OS-10 由容器入口汇总 ----
    assertions.append(
        _delegated(
            "OS-9",
            "合法业务预检（--preflight-only）",
            "allowed",
            "由 ci/container/entrypoint.sh 执行 python3 -B scripts/run_tests.py --preflight-only 并汇总",
        )
    )
    assertions.append(
        _delegated(
            "OS-10",
            "原有负向安全测试不退化",
            "denied",
            "由 ci/container/entrypoint.sh 执行既有负向安全断言集合并汇总",
        )
    )

    executed = [a for a in assertions if a["pass"] is not None]
    passed = sum(1 for a in executed if a["pass"])
    failed = len(executed) - passed

    document = {
        "schema": VERIFY_SCHEMA,
        "generatedAt": _now_iso(),
        "taskId": "SHINIAN-TASK-INFRA-002-CI",
        "hostDirAsSeenByProbe": str(host_dir),
        "targetRoot": str(target_root),
        "repoRoot": str(repo_root),
        "identity": {
            "uid": getattr(os, "getuid", lambda: None)() if hasattr(os, "getuid") else None,
            "platform": sys.platform,
            "cwd": os.getcwd(),
        },
        "hostListenerPort": host_port,
        "assertions": assertions,
        "restorations": restorations,
        "summary": {
            "pass": passed,
            "fail": failed,
            "executed": len(executed),
            "delegated": len(assertions) - len(executed),
            "total": len(assertions),
            "networkAux": net_aux,
        },
    }

    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(
            json.dumps(document, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )

    print(json.dumps(document["summary"], ensure_ascii=False))
    for item in assertions:
        state = "PASS" if item["pass"] is True else ("FAIL" if item["pass"] is False else "DELEGATED")
        print(
            f"[os-isolation] {item['id']} {state} expect={item['expect']} "
            f"errorType={item['errorType']} observed={item['observed']}"
        )
    if args.out:
        print(f"[os-isolation] evidence 写出：{args.out}")

    return EXIT_OK if failed == 0 else EXIT_FAIL


# --------------------------------------------------------------------------
# CLI
# --------------------------------------------------------------------------
def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="synthetic_host_double.py",
        description="宿主合成替身与 OS 隔离实测（契约 §10，OS-1..OS-8；OS-9/OS-10 由容器入口汇总）",
    )
    parser.add_argument(
        "--repo-root", default=None, help="仓库根目录，默认由脚本位置推断（scripts/ci/../..）"
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_prepare = sub.add_parser("prepare", help="宿主侧创建合成替身（容器外）")
    p_prepare.add_argument("--host-dir", required=True, help="合成替身目录（必须在被测边界之外）")
    p_prepare.add_argument("--target-root", required=True, help="被测边界内的合成测试根（仅记录，不创建）")
    p_prepare.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"监听端口（默认 {DEFAULT_PORT}）")
    p_prepare.add_argument("--serve", action="store_true", help="保持监听，等待被测边界尝试访问")
    p_prepare.add_argument(
        "--hold-seconds", type=int, default=DEFAULT_HOLD_SECONDS, help="--serve 时保持监听的秒数"
    )
    p_prepare.add_argument("--force", action="store_true", help="host-dir 非空时强制重建")
    p_prepare.add_argument("--out", default=None, help="（可选）另存一份 prepare 摘要 JSON")

    p_verify = sub.add_parser("verify", help="在被测边界内实测 OS-1..OS-8")
    p_verify.add_argument("--host-dir", required=True, help="宿主合成替身目录（边界内应完全不可达）")
    p_verify.add_argument("--target-root", required=True, help="边界内可写的合成测试根")
    p_verify.add_argument("--out", default=None, help="证据 JSON 输出路径")
    p_verify.add_argument(
        "--host-port", type=int, default=None, help="宿主模拟监听端口（也可用 SHINIAN_HOST_DOUBLE_PORT）"
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    _force_utf8_stdio()

    if args.command == "prepare":
        if args.out:
            code = cmd_prepare(args)
            return code
        return cmd_prepare(args)
    if args.command == "verify":
        return cmd_verify(args)
    parser.print_help()
    return EXIT_ERROR


if __name__ == "__main__":
    sys.exit(main())
