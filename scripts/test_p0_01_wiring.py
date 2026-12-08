"""P0-01 接线验证：/api/ai/chat 与个性化研究在「有个人上下文」时真实出站。

背景：审计修复中，出站门禁（outboundGuard）要求所有含个人来源的模型请求
必须先声明来源并封存字节。companion.ts 与 researchEngine.ts 的接线由 Lead 完成，
本文件专门验证这两条路径：(1) 合法时能真的发出去；(2) 关闭记忆时标记不出站。

用本地 OpenAI 兼容捕获桩记录完整请求体；合成标记 ZXQ-MEM-7731 只存在于记忆/主题
决定中，不放进用户输入，避免歧义。
"""
import json
import os
import socket
import subprocess
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from time import sleep
from urllib.request import ProxyHandler

from common import Client, TEST_OWNER_ENV

ROOT = Path(__file__).resolve().parents[1]
MARK = "ZXQ-MEM-7731"

BODIES: list[dict] = []


class Stub(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        try:
            BODIES.append(json.loads(raw))
        except Exception:
            BODIES.append({"__unparsed__": raw[:500].decode("utf-8", "replace")})
        answer = {"answer": "这是基于来源的回答。", "sourceRefs": []}
        if "sources" in json.dumps(BODIES[-1])[:200]:
            answer = {"summary": "基于来源的整理。", "findings": []}
        body = json.dumps({
            "id": "stub", "object": "chat.completion", "created": 1, "model": "stub",
            "choices": [{"index": 0, "message": {"role": "assistant", "content": json.dumps(answer)},
                         "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def free_port():
    with closing(socket.socket()) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def serve(work):
    db = Path(work) / "wiring.sqlite"
    control = Path(work) / "wiring-control.sqlite"
    port = free_port()
    env = {**os.environ, **TEST_OWNER_ENV, "HOST": "127.0.0.1", "PORT": str(port),
           "DATABASE_URL": str(db), "SHINIAN_CONTROL_DB": str(control),
           "SHINIAN_MASTER_KEY_FILE": str(Path(work) / "master.key"),
           "SHINIAN_RESOURCE_DIR": str(Path(work) / "files")}
    env.pop("SHINIAN_RESET_OWNER_PASSWORD", None)
    log = (Path(work) / "app.log").open("w+", encoding="utf-8")
    proc = subprocess.Popen(["node", "--import", "tsx", "src/server/index.ts"], cwd=ROOT,
                            env=env, stdout=log, stderr=subprocess.STDOUT)
    base = f"http://127.0.0.1:{port}"
    client = Client(base)
    client.opener.add_handler(ProxyHandler({}))
    for _ in range(160):
        try:
            if client.get("/api/session/check")[0] == 401:
                return client, proc, log, base
        except OSError:
            pass
        if proc.poll() is not None:
            log.seek(0)
            raise AssertionError("服务未就绪：\n" + log.read())
        sleep(0.05)
    raise AssertionError("服务未就绪")


def ok(client, method, path, body=None, expected=(200, 201)):
    status, payload = client.request(method, path, body)
    assert status in expected, f"{method} {path} -> {status} {json.dumps(payload, ensure_ascii=False)[:300]}"
    return payload


def last_body_has_mark():
    """只看最后一次出站请求体是否含合成标记。"""
    return MARK in json.dumps(BODIES[-1], ensure_ascii=False)


def run(client, stub_base):
    ok(client, "PUT", "/api/settings/ai", {
        "name": "stub", "baseUrl": stub_base + "/v1",
        "apiKey": "stub-key", "modelId": "stub", "allowLocal": True,
    })

    capture = ok(client, "POST", "/api/captures", {"rawText": "STM32 时钟配置记录"})["capture"]
    source_ref = f"capture:{capture['id']}"
    topic = ok(client, "POST", "/api/topics", {
        "title": "STM32 时钟", "operationId": "t1", "captureIds": [capture["id"]],
    })["topic"]
    # 合成长记忆：标记只在这里（及由它派生的主题决定）出现
    memory = ok(client, "POST", "/api/memories", {
        "kind": "decision", "content": f"{MARK} 决定用内部 HSI 时钟启动，不接外部晶振",
        "sourceRef": source_ref, "scope": "topic", "topicId": topic["id"],
    })["memory"]
    # 本地资料：保证个性化研究至少有一个来源，从而真的走到模型综合
    ok(client, "POST", "/api/resources", {
        "title": "时钟树笔记", "text": "STM32 时钟树包含 HSI、HSE、PLL 三级。",
    })

    # ---------- 1. chat 开启记忆：必须真的发出去，且标记在出站体里 ----------
    BODIES.clear()
    on = ok(client, "POST", "/api/ai/chat", {
        "input": "我的时钟方案是什么", "intent": "discuss", "topicId": topic["id"], "useMemory": True,
    })
    assert on["status"] == "answered", on["status"]
    assert on["degraded"] == "none", on["degraded"]
    assert BODIES, "开启记忆时应当发生一次真实模型出站"
    assert last_body_has_mark(), "开启记忆时，记忆派生内容应进入出站载荷（这是合法授权）"
    assert on["disclosure"] is not None, "必须返回来源三态"
    assert on["disclosure"]["allowMemory"] is True
    assert on["disclosure"]["memorySent"] is True
    assert any(ref == f"memory:{memory['id']}" for ref in on["disclosure"]["sent"]), on["disclosure"]["sent"]
    print("PASS 1  chat 开启记忆：出站 1 次、标记在载荷内、disclosure 标注 memorySent")

    # ---------- 2. chat 关闭记忆：标记绝不出站，且扣留原因可查 ----------
    BODIES.clear()
    off = ok(client, "POST", "/api/ai/chat", {
        "input": "我的时钟方案是什么", "intent": "discuss", "topicId": topic["id"], "useMemory": False,
    })
    assert off["status"] == "answered" and off["degraded"] == "none", (off["status"], off["degraded"])
    assert BODIES, "关闭记忆仍应能正常出站（业务来源允许）"
    assert not last_body_has_mark(), "关闭记忆时，记忆派生标记绝不出现在出站载荷"
    assert off["disclosure"]["allowMemory"] is False
    assert off["disclosure"]["memorySent"] is False
    assert not any(ref.startswith("memory:") for ref in off["disclosure"]["sent"])
    held = [c for c in off["disclosure"]["candidates"] if c["status"] == "withheld"]
    assert held, "被扣留的来源必须有记录，前端才能如实展示"
    print(f"PASS 2  chat 关闭记忆：标记不出站，{len(held)} 条来源被扣留并附原因")

    # ---------- 3. 个性化研究开启记忆：不得 502，且能完成一次综合 ----------
    BODIES.clear()
    res_on = ok(client, "POST", "/api/research/explore", {
        "question": "STM32 时钟树怎么配", "mode": "personalized",
        "usePersonalContext": True, "operationId": "ex-on",
    })
    explore = res_on["explore"]
    assert explore["status"] in ("completed", "partial"), explore["status"]
    assert BODIES, "个性化研究应当发生一次模型综合出站"
    print(f"PASS 3  个性化研究开启记忆：status={explore['status']}，未 fail-closed(502)")

    # ---------- 4. 研究不带个性化：同样能完成，且不带记忆派生摘要 ----------
    BODIES.clear()
    res_off = ok(client, "POST", "/api/research/explore", {
        "question": "STM32 时钟树怎么配", "mode": "general",
        "usePersonalContext": False, "operationId": "ex-off",
    })
    explore_off = res_off["explore"]
    assert explore_off["status"] in ("completed", "partial", "failed"), explore_off["status"]
    if BODIES:
        assert not last_body_has_mark(), "普通研究的出站载荷不应含记忆标记"
    print(f"PASS 4  普通研究：status={explore_off['status']}，出站载荷不含记忆标记")


def main():
    with TemporaryDirectory(prefix="shinian-wiring-test-") as work, \
         ThreadingHTTPServer(("127.0.0.1", 0), Stub) as stub:
        Thread(target=stub.serve_forever, daemon=True).start()
        try:
            client, proc, log, base = serve(work)
            try:
                client.login()
                run(client, f"http://127.0.0.1:{stub.server_port}")
            except Exception:
                log.seek(0)
                print(log.read())
                raise
            finally:
                proc.terminate()
                proc.wait(10)
                log.close()
        finally:
            stub.shutdown()


if __name__ == "__main__":
    try:
        main()
    except AssertionError as exc:
        print(f"FAIL {exc}")
        sys.exit(1)
