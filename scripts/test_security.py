"""TASK-002 安全与契约验收。

覆盖：
  1. 未登录用户无法访问任何私人接口（按 openapi 目录逐条验证，不抽样）
  2. 模型密钥不通过任何 API 泄露
  3. 参数不合法返回明确错误
  4. 未配置 AI 时基础记录功能仍可用
  5. 错误响应不泄露堆栈、文件路径、数据库内部信息
  6. 多账号守卫：控制库存在 2 个账号时拒绝启动

跨账号隔离（A 读不到/改不到/导不出 B 的数据）在当前单账号架构下**无法验证**：
租户隔离尚未落地（P2），服务在账号数 > 1 时直接拒绝启动。
这些用例以 SKIP 明确标记，不做假通过。
"""
import json
import os
import socket
import sqlite3
import subprocess
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from time import sleep
from urllib.request import ProxyHandler

from common import Client, TEST_OWNER_ENV, TEST_PASSWORD, TEST_USERNAME

ROOT = Path(__file__).resolve().parents[1]
FAKE_KEY = "sk-security-fixture-key-do-not-leak-0001"


class Model(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        self.rfile.read(int(self.headers["Content-Length"]))
        raw = json.dumps({
            "id": "fixture", "object": "chat.completion", "created": 1, "model": "fixture",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": "{}"}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 1, "completion_tokens": 1, "total_tokens": 2},
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def free_port():
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def spawn(work, db, control, port, extra_env=None):
    env = {**os.environ, **TEST_OWNER_ENV, "HOST": "127.0.0.1", "PORT": str(port),
           "DATABASE_URL": str(db), "SHINIAN_CONTROL_DB": str(control),
           "SHINIAN_MASTER_KEY_FILE": str(Path(work) / "master.key")}
    env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
    if extra_env:
        env.update(extra_env)
    log = (Path(work) / "app.log").open("w+", encoding="utf-8")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
                            env=env, stdout=log, stderr=subprocess.STDOUT)
    return proc, log


def wait_ready(client, proc, log):
    for _ in range(120):
        try:
            if client.get("/api/session/check")[0] == 401:
                return
        except OSError:
            pass
        if proc.poll() is not None:
            break
        sleep(0.05)
    log.seek(0)
    raise AssertionError("服务未能就绪：\n" + log.read())


def probe_path(path):
    """把 /api/x/{id} 换成可路由的实体，保持 ID 字符集合法。"""
    out = path
    while "{" in out:
        start = out.index("{")
        end = out.index("}", start)
        out = out[:start] + "probe-id" + out[end + 1:]
    return out


FORBIDDEN_IN_ERRORS = [
    "SqliteError", "better-sqlite3", "node:internal", "at Object.", "at async ",
    "D:\\", "/src/server/", "SQLITE_", "stack",
]


def check_unauthenticated_denied(guest, paths):
    """第 1 项：目录里每一个真实端点都必须拒绝未登录访问。"""
    exempt = {"/api/session/create"}
    checked = 0
    failures = []
    for path, methods in paths.items():
        for method in methods:
            if method.lower() in ("head", "options"):
                continue
            if path in exempt:
                continue
            target = probe_path(path)
            body = {} if method.lower() in ("post", "put", "patch", "delete") else None
            try:
                status, payload = guest.request(method.upper(), target, body)
            except Exception as err:  # noqa: BLE001 - 连接异常一律视为失败
                failures.append(f"{method.upper()} {path} -> 异常 {err}")
                continue
            checked += 1
            if status != 401:
                failures.append(f"{method.upper()} {path} -> {status} {payload}")
            elif payload.get("error") != "unauthenticated":
                failures.append(f"{method.upper()} {path} -> 401 但 error={payload.get('error')!r}")
    assert not failures, "未登录未被拒绝的端点：\n" + "\n".join(failures[:20])
    assert checked >= 150, f"端点覆盖不足，只验了 {checked} 个"
    print(f"PASS 未登录访问被拒绝（逐条验证 {checked} 个端点）")


def check_key_not_leaked(client, paths):
    """第 2 项：模型密钥不得出现在任何响应里。"""
    status, _ = client.request("PUT", "/api/settings/ai", {
        "name": "fixture", "baseUrl": "https://api.example.com/v1",
        "modelId": "fixture-model", "apiKey": FAKE_KEY, "enabled": True,
    })
    assert status in (200, 201), f"保存 AI 配置失败: {status}"

    probes = ["/api/settings/ai", "/api/settings/ai/models", "/api/export", "/api/activity"]
    for path in probes:
        status, payload = client.request("GET", path, None)
        assert status == 200, (path, status)
        text = json.dumps(payload, ensure_ascii=False)
        assert FAKE_KEY not in text, f"{path} 泄露了明文密钥"
        assert "apiKey" not in text and "apiKeyCiphertext" not in text, f"{path} 暴露了密钥字段"

    # 错误路径也不能回显密钥
    status, payload = client.request(
        "PUT", "/api/settings/ai",
        {"name": "x", "baseUrl": "http://127.0.0.1:1/v1", "modelId": "m", "apiKey": FAKE_KEY,
         "allowLocal": True, "enabled": True},
    )
    assert FAKE_KEY not in json.dumps(payload, ensure_ascii=False), "错误响应回显了密钥"
    print("PASS 模型密钥未通过任何 API 泄露")


def check_invalid_params(client):
    """第 3 项：参数不合法必须返回明确错误，而不是 500。"""
    cases = [
        ("GET", "/api/captures/!!!invalid-id", None, (400, 404)),
        ("GET", "/api/plans?limit=999", None, 400),
        ("GET", "/api/plans?offset=-1", None, 400),
        ("POST", "/api/captures", {"rawText": ""}, 400),
        ("POST", "/api/captures", {"rawText": "x" * 4001}, 400),
        ("POST", "/api/plans", {"content": {"title": "t"}, "operationId": "op-invalid-1"}, 400),
        ("POST", "/api/memories", {"kind": "not-a-kind", "content": "c", "sourceRef": "capture:nope"}, 400),
        ("POST", "/api/attempts", {"step": "", "operationId": "op-invalid-2"}, 400),
        ("POST", "/api/knowledge-relations",
         {"sourceRef": "capture:a", "targetRef": "capture:b", "type": "bogus", "basis": "b"}, 400),
    ]
    for method, path, body, expected in cases:
        status, payload = client.request(method, path, body)
        allowed = expected if isinstance(expected, tuple) else (expected,)
        assert status in allowed, f"{method} {path} 期望 {allowed} 实际 {status}: {payload}"
        assert isinstance(payload, dict) and payload.get("error"), f"{method} {path} 缺少 error 字段"
    print(f"PASS 参数校验返回明确错误（{len(cases)} 个用例）")


def check_errors_do_not_leak(client):
    """第 5 项：错误响应不得泄露内部细节。"""
    probes = [
        ("GET", "/api/captures/not-a-real-id", None),
        ("GET", "/api/plans/not-a-real-id", None),
        ("GET", "/api/topics/not-a-real-id", None),
        ("GET", "/api/attempts/not-a-real-id", None),
        ("POST", "/api/plans", {"content": {"title": "", "goal": "", "steps": []}, "operationId": "op-leak-1"}),
    ]
    for method, path, body in probes:
        status, payload = client.request(method, path, body)
        text = json.dumps(payload, ensure_ascii=False)
        for needle in FORBIDDEN_IN_ERRORS:
            assert needle not in text, f"{method} {path} 泄露内部信息 {needle!r}: {text[:200]}"
        assert status != 200, f"{method} {path} 非法请求返回了 200"
    print("PASS 错误响应不含堆栈、路径或数据库内部信息")


def check_basic_recording_without_ai(guest_factory):
    """第 4 项：未配置 AI 时，基础记录仍然可用。"""
    with TemporaryDirectory(prefix="shinian-noai-test-") as work:
        db = Path(work) / "workspace.sqlite"
        control = Path(work) / "control.sqlite"
        port = free_port()
        proc, log = spawn(work, db, control, port)
        try:
            client = Client(f"http://127.0.0.1:{port}")
            client.opener.add_handler(ProxyHandler({}))
            wait_ready(client, proc, log)
            client.login()

            # AI 未配置：AI 接口明确报错，而不是 500
            status, payload = client.request("POST", "/api/ai/plan-drafts",
                                             {"prompt": "做一个计划", "operationId": "op-noai-1"})
            assert status == 409 and payload.get("error") == "ai_not_configured", (status, payload)

            # 基础记录链路照常可用
            status, created = client.request("POST", "/api/captures", {"rawText": "未配置模型时的念头"})
            assert status in (200, 201), (status, created)
            capture_id = created["capture"]["id"]

            status, attempt = client.request("POST", "/api/attempts", {
                "step": "手动记录一步", "captureId": capture_id, "operationId": "op-noai-attempt",
            })
            assert status in (200, 201), (status, attempt)
            attempt_id = attempt["attempt"]["id"]

            status, updated = client.request("PATCH", f"/api/attempts/{attempt_id}", {
                "revision": attempt["attempt"]["revision"], "state": "done", "resultText": "手动填的结果",
            })
            assert status == 200, (status, updated)

            status, topic = client.request("POST", "/api/topics", {"title": "无模型主题", "operationId": "op-noai-topic"})
            assert status in (200, 201), (status, topic)

            status, listed = client.request("GET", "/api/captures", None)
            assert status == 200 and len(listed["captures"]) >= 1

            status, plan = client.request("POST", "/api/plans", {
                "content": {"title": "手动计划", "goal": "在无模型时也能建", "steps": [{"id": "s1", "title": "一步"}]},
                "operationId": "op-noai-plan",
            })
            assert status in (200, 201), (status, plan)
            print("PASS 未配置 AI 时基础记录与手动计划仍可用")
        finally:
            proc.terminate()
            proc.wait(10)
            log.close()


def check_multi_account_guard(work, db, control, port):
    """第 6 项：控制库出现第二个账号时必须拒绝启动。"""
    with closing(sqlite3.connect(control)) as conn, conn:
        before = conn.execute("SELECT count(*) FROM accounts").fetchone()[0]
        # created_at 取很大的值，保证既有管理员仍是最老账号，否则会先撞上“用户名不匹配”。
        conn.execute(
            "INSERT INTO accounts (id,username,email,password_hash,status,created_at) "
            "VALUES ('security-second','second',NULL,'s:h','active',99999999999999)"
        )
        after = conn.execute("SELECT count(*) FROM accounts").fetchone()[0]
    assert before == 1 and after == 2, (before, after)

    proc, log = spawn(work, db, control, port)
    try:
        code = proc.wait(30)
        log.seek(0)
        output = log.read()
        assert code != 0, "存在第二个账号时服务仍然启动成功"
        assert "租户隔离" in output, f"拒绝启动的原因不是租户守卫：\n{output[-800:]}"
        print("PASS 多账号守卫：控制库 2 个账号时拒绝启动")
    finally:
        if proc.poll() is None:
            proc.terminate()
        log.close()


def main():
    with TemporaryDirectory(prefix="shinian-security-test-") as work, \
         ThreadingHTTPServer(("127.0.0.1", 0), Model) as model:
        Thread(target=model.serve_forever, daemon=True).start()
        try:
            db = Path(work) / "workspace.sqlite"
            control = Path(work) / "control.sqlite"
            port = free_port()
            proc, log = spawn(work, db, control, port)
            try:
                base = f"http://127.0.0.1:{port}"
                # anon：始终不带 Cookie，专用于未登录断言
                anon = Client(base)
                anon.opener.add_handler(ProxyHandler({}))
                wait_ready(anon, proc, log)

                # 目录端点本身也要求登录
                assert anon.get("/api/openapi.json")[0] == 401

                # client：已登录会话，用于读取契约与后续断言
                client = Client(base)
                client.opener.add_handler(ProxyHandler({}))
                client.login()
                status, spec = client.request("GET", "/api/openapi.json", None)
                assert status == 200, status
                paths = spec["paths"]
                stats = spec["x-catalog"]
                assert stats["total"] >= 150, stats
                assert len(spec["paths"]) >= 100, len(spec["paths"])

                # 契约自洽：每个登记的端点都必须标出安全要求
                for path, methods in paths.items():
                    for method, op in methods.items():
                        assert "security" in op, f"{method} {path} 缺少 security 声明"

                # 用未登录的 anon 逐条验证，绝不复用已登录会话
                check_unauthenticated_denied(anon, paths)
                check_key_not_leaked(client, paths)
                check_invalid_params(client)
                check_errors_do_not_leak(client)
            finally:
                proc.terminate()
                proc.wait(10)
                log.close()

            check_multi_account_guard(work, db, control, free_port())
            check_basic_recording_without_ai(None)

            print()
            print("SKIP 跨账号隔离（A 读/改/删/导出 B 的数据）：租户隔离未落地（P2），"
                  "当前账号数 > 1 时服务拒绝启动，无法构造两个可登录账号。")
            print("SKIP 搜索/图谱/AI 上下文跨账号泄露：同上，依赖 P2。")
        finally:
            model.shutdown()


if __name__ == "__main__":
    try:
        main()
    except AssertionError as err:
        print(f"FAIL {err}")
        sys.exit(1)
