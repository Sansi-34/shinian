"""TASK-002 安全与契约验收（已适配 Web 模式免密单用户直入语义）。

覆盖：
  1. Web 模式免密单用户直入：无 Cookie 访问 /api/session/check 与普通 Web GET 端点返回非 401（自动绑定本地单用户）
  2. 独立安全边界不放宽：
     - Agent / MCP 接口（/api/agent/v1/* 与 /mcp，除 /api/agent/v1/openapi.json）缺 Bearer 返回 401 agent_token_required，伪造 Bearer 返回 401 invalid_agent_token
     - 伪造 Host 返回 403 host rejected
     - 跨站 Origin / Sec-Fetch-Site: cross-site 写请求返回 403 origin rejected
  3. 模型密钥不通过任何 API 泄露
  4. 参数不合法返回明确错误
  5. 未配置 AI 时基础记录功能仍可用
  6. 错误响应不泄露堆栈、文件路径、数据库内部信息
  7. 多账号守卫：控制库存在 2 个账号时拒绝启动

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
from urllib.error import HTTPError
from urllib.parse import quote
from urllib.request import ProxyHandler, Request

if __name__ == "__main__":
    # 在载入测试环境和创建临时工作区前执行统一检查。
    sys.dont_write_bytecode = True
    from test_command_gate import enforce_entry_gate

    gate = enforce_entry_gate(sys.argv[1:], entryFile="scripts/test_security.py")
    if gate["exitCode"] != 0:
        sys.exit(gate["exitCode"])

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
    env.update({"SHINIAN_TENANT_DB": str(db), "SHINIAN_RESOURCE_DIR": str(Path(work) / "resources"),
                "SHINIAN_BACKUP_DIR": str(Path(work) / "backups"), "SHINIAN_TEST_ROOT": str(work)})
    for key in ("SHINIAN_RESET_OWNER_PASSWORD", "SHINIAN_REQUIRE_LOGIN", "SHINIAN_ALLOWED_HOSTS", "SHINIAN_SECURE_COOKIE"):
        env.pop(key, None)
    if extra_env:
        env.update(extra_env)
    log = (Path(work) / "app.log").open("w+", encoding="utf-8")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
                            env=env, stdout=log, stderr=subprocess.STDOUT)
    return proc, log


def wait_ready(client, proc, log):
    for _ in range(120):
        try:
            status, payload = client.get("/api/session/check")
            if status == 200 and isinstance(payload, dict) and payload.get("ok") is True:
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


def raw_request(client, method, path, body=None, headers=None):
    """发送可自定义请求头（Host/Origin/Authorization）并容忍非 JSON 响应体的请求。"""
    url = client.base + quote(path, safe="/?=&%")
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req_headers = {"Accept": "application/json"}
    if body is not None:
        req_headers["Content-Type"] = "application/json"
    if headers:
        req_headers.update(headers)
    req = Request(url, data=data, headers=req_headers, method=method)
    try:
        with client.opener.open(req, timeout=20) as res:
            raw = res.read().decode("utf-8", errors="replace")
            try:
                payload = json.loads(raw) if raw else None
            except json.JSONDecodeError:
                payload = raw
            return res.status, payload
    except HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            payload = json.loads(raw) if raw else None
        except json.JSONDecodeError:
            payload = raw
        return err.code, payload


def check_passwordless_and_security_guards(guest, paths):
    """第 1/2 项：适配 Web 免密单用户直入，同时严守 Agent Bearer、Host 与 Origin/CSRF 边界。"""
    status, session = guest.get("/api/session/check")
    assert status == 200 and isinstance(session, dict) and session.get("ok") is True, (status, session)
    assert session.get("accountId") and session.get("username"), session

    agent_checked = 0
    web_get_checked = 0
    failures = []
    for path, methods in paths.items():
        is_agent = path == "/api/agent/v1" or path.startswith("/api/agent/v1/")
        for method in methods:
            upper = method.upper()
            if upper in ("HEAD", "OPTIONS"):
                continue
            target = probe_path(path)
            if path == "/api/agent/v1/openapi.json" and upper == "GET":
                st, _ = raw_request(guest, "GET", target)
                if st != 200:
                    failures.append(f"GET {path}（公开 Agent OpenAPI）-> {st}")
                continue
            if is_agent:
                # Agent 独立通道：onRequest 拦截所有方法，安全无副作用，必须严格返回 401 agent_token_required
                body = {} if upper in ("POST", "PUT", "PATCH", "DELETE") else None
                try:
                    st, payload = raw_request(guest, upper, target, body)
                except Exception as err:  # noqa: BLE001 - 连接异常一律视为失败
                    failures.append(f"{upper} {path} -> 异常 {err}")
                    continue
                agent_checked += 1
                if st != 401:
                    failures.append(f"{upper} {path}（无 Bearer）-> {st} {payload}")
                elif not isinstance(payload, dict) or payload.get("error") != "agent_token_required":
                    failures.append(f"{upper} {path} -> 401 但 error={payload!r}")
                continue

            # 普通 Web 写端点不盲发请求以免产生副作用；逐条检查全部普通 Web GET 端点已免密直入
            if upper != "GET":
                continue
            try:
                st, payload = raw_request(guest, "GET", target)
            except Exception as err:  # noqa: BLE001 - 连接异常一律视为失败
                failures.append(f"GET {path} -> 异常 {err}")
                continue
            web_get_checked += 1
            if st == 401:
                failures.append(f"GET {path} 在免密模式下仍返回 401: {payload}")
            elif st >= 500:
                failures.append(f"GET {path} 返回 5xx: {st} {payload}")

    assert not failures, "免密/Agent 端点检查失败：\n" + "\n".join(failures[:20])
    assert agent_checked >= 10, f"Agent 端点覆盖不足，只验了 {agent_checked} 个"
    assert web_get_checked >= 50, f"Web GET 端点覆盖不足，只验了 {web_get_checked} 个"

    # 显式验证 /mcp 与 /api/agent/v1/whoami 的缺令牌与伪造令牌阻断（绝不因 Web 免密放行）
    st, payload = raw_request(guest, "POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "initialize"})
    assert st == 401 and isinstance(payload, dict) and payload.get("error") == "agent_token_required", (st, payload)
    fake_auth = {"Authorization": "Bearer shn_invalid_security_probe_0000"}
    st, payload = raw_request(guest, "POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "initialize"}, fake_auth)
    assert st == 401 and isinstance(payload, dict) and payload.get("error") == "invalid_agent_token", (st, payload)
    st, payload = raw_request(guest, "GET", "/api/agent/v1/whoami", None, fake_auth)
    assert st == 401 and isinstance(payload, dict) and payload.get("error") == "invalid_agent_token", (st, payload)

    # Host 伪造阻断（403）
    st, payload = raw_request(guest, "GET", "/api/captures", None, {"Host": "evil.example.com"})
    assert st == 403 and isinstance(payload, dict) and payload.get("error") == "host rejected", (st, payload)
    st, payload = raw_request(guest, "POST", "/mcp", {"jsonrpc": "2.0", "id": 1, "method": "initialize"}, {"Host": "evil.example.com"})
    assert st == 403 and isinstance(payload, dict) and payload.get("error") == "host rejected", (st, payload)

    # 跨站 Origin 与 Sec-Fetch-Site CSRF 阻断（403）
    st, payload = raw_request(guest, "POST", "/api/captures", {"rawText": "csrf"}, {"Origin": "https://evil.example.com"})
    assert st == 403 and isinstance(payload, dict) and payload.get("error") == "origin rejected", (st, payload)
    st, payload = raw_request(guest, "POST", "/api/captures", {"rawText": "csrf"}, {"Sec-Fetch-Site": "cross-site"})
    assert st == 403 and isinstance(payload, dict) and payload.get("error") == "origin rejected", (st, payload)

    print(
        f"PASS Web 免密单用户直入（检查 {web_get_checked} 个 GET 端点）且安全边界未放宽"
        f"（{agent_checked} 个 Agent 端点 + /mcp 401、Host/Origin CSRF 403）"
    )


def check_protected_web(work, db, control):
    # 仅绑定环回，用正式登录策略验证自部署模式，不在测试时暴露端口。
    port = free_port()
    proc, log = spawn(work, db, control, port, {"SHINIAN_REQUIRE_LOGIN": "1"})
    try:
        guest = Client(f"http://127.0.0.1:{port}")
        guest.opener.add_handler(ProxyHandler({}))
        for _ in range(150):
            try:
                assert guest.get("/api/session/check")[0] == 401
                break
            except OSError:
                sleep(0.08)
        else:
            raise AssertionError("受保护服务未能就绪")
        assert guest.get("/api/captures")[0] == 401
        assert guest.post("/api/captures", {"rawText": "blocked"})[0] == 401
        assert guest.post("/api/session/create", {})[0] == 400
        assert guest.post("/api/session/create", {"username": TEST_USERNAME, "password": "incorrect-secret"})[0] == 401
        guest.login()
        assert guest.get("/api/captures")[0] == 200
        assert guest.post("/api/session/destroy", {})[0] == 200
        assert guest.get("/api/captures")[0] == 401
        print("PASS 受保护 Web 登录、读写限制与注销")
    finally:
        proc.terminate()
        proc.wait(10)
        log.close()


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
                # anon：始终不带 Cookie，验证免密单用户直入与安全边界
                anon = Client(base)
                anon.opener.add_handler(ProxyHandler({}))
                wait_ready(anon, proc, log)

                # Web 免密模式下目录端点与会话检查可直接返回 200
                status_check, session_check = anon.get("/api/session/check")
                assert status_check == 200 and session_check.get("ok") is True and session_check.get("accountId"), (status_check, session_check)
                assert anon.get("/api/openapi.json")[0] == 200

                assert raw_request(anon, "GET", "/api/captures", headers={"X-Forwarded-Proto": "https"})[0] == 401
                # 本机直入不签发可用于受保护部署的密码会话。
                client = Client(base)
                client.opener.add_handler(ProxyHandler({}))
                client.login()
                assert not list(client.jar)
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

                # 用无 Cookie 的 anon 核验免密单用户直入、Agent Bearer 401 与 Host/Origin 403
                check_passwordless_and_security_guards(anon, paths)
                check_key_not_leaked(client, paths)
                check_invalid_params(client)
                check_errors_do_not_leak(client)
            finally:
                proc.terminate()
                proc.wait(10)
                log.close()

            check_protected_web(work, db, control)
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
